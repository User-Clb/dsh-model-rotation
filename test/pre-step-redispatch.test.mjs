/**
 * v0.19.0 回归：准备阶段失败（MODEL_SWITCH_COMPACTION_FAILED / 预检拒绝）
 * 轮换路由之后重新派发失败的 turn，不再直接丢掉本轮；并钉住次数上限与
 * 工具重复执行保护。
 *
 *   node test/pre-step-redispatch.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, '..', 'index.js'), 'utf8');

function extract(name) {
  let start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  let i = source.indexOf('{', start);
  let depth = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

function extractConst(name) {
  const start = source.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found`);
  let inStr = false, quote = '';
  for (let j = source.indexOf('=', start); j < source.length; j += 1) {
    const ch = source[j];
    if (inStr) { if (ch === quote && source[j - 1] !== '\\') inStr = false; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = true; quote = ch; continue; }
    if (ch === ';') return source.slice(start, j + 1);
  }
  throw new Error(`unterminated const ${name}`);
}

const config = { order: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }], maxCycles: 3, cycleWindowMs: 1800000 };
const stubs = {
  sessionEnabledFor: () => true,
  durableSelection: () => ({ provider: 'p1', model: 'm1' }),
  findInOrder: () => 0,
  cycleBudgetAvailable: () => true,
  recordSwitch: () => {},
  isDuplicateRecovery: () => false,
  isInternalInvariant: () => false,
  classifyFailure: () => 'rotate',
  parseSwitchBlockedTarget: () => undefined,
  isSwitchBlockedFailure: (f) => f?.code === 'MODEL_SWITCH_COMPACTION_FAILED',
  recordBlockedRoute: () => {},
  blockedRoutesOf: () => new Set(),
  recordStop: () => {},
  stopStateOf: () => undefined,
  clearStop: () => {},
  rotateToNext: async () => ({ selection: { provider: 'p2', model: 'm2' } }),
  failureSignature: () => 'sig',
  RECOVERY_DEDUPE_MS: 1000,
  recentRecoveries: new Map(),
};

const driver = new Function(
  'config', 'stubs',
  `const {
    sessionEnabledFor, durableSelection, findInOrder, cycleBudgetAvailable,
    recordSwitch, isDuplicateRecovery, isInternalInvariant, classifyFailure,
    parseSwitchBlockedTarget, isSwitchBlockedFailure, recordBlockedRoute,
    blockedRoutesOf, recordStop, stopStateOf, clearStop, rotateToNext,
    failureSignature, RECOVERY_DEDUPE_MS, recentRecoveries,
  } = stubs;
  ${extractConst('REDISPATCH_MAX')}
  ${extractConst('redispatchState')}
  ${extract('redispatchBudgetAvailable')}
  ${extract('recordRedispatch')}
  ${extract('resetRedispatch')}
  ${extract('freshRecoveryMessageId')}
  ${extract('messageText')}
  ${extract('buildRedispatchMessage')}
  ${extract('redispatchTurnAfterRotation')}
  ${extract('registerErrorWatch')}
  return {
    REDISPATCH_MAX, redispatchState, redispatchBudgetAvailable, recordRedispatch,
    resetRedispatch, freshRecoveryMessageId, messageText, buildRedispatchMessage,
    redispatchTurnAfterRotation, registerErrorWatch,
  };`,
)(config, stubs);

function makeAgent(events) {
  const queued = [];
  let wakes = 0;
  return {
    id: 'session-redispatch',
    session: { snapshotEvents: () => events },
    inbox: { prepend: (target, msg) => queued.push({ target, msg }) },
    wake: () => { wakes += 1; },
    get queued() { return queued; },
    get wakes() { return wakes; },
  };
}

const ev = (type, seq, data) => ({ type, seq, time: Date.now(), data });
const userMsg = (seq, id, text, rpcId) => ev('user/message', seq, {
  id, role: 'user', source: { kind: 'user', ...(rpcId ? { rpcId } : {}) },
  content: [{ type: 'text', text }],
});
const failure = {
  code: 'MODEL_SWITCH_COMPACTION_FAILED',
  message: 'Cannot switch to p2/m2: context compaction failed: tool-pairing balance: tool/result at surface seq 2132 has no matching tool-call (corrupt surface).',
};

function makeCtx(warnings) {
  return {
    logger: {
      warn: (...args) => warnings.push(args.join(' ')),
      info: () => {},
      error: () => {},
    },
    on: (name, listener) => { if (name === 'agent/error') driver.registerErrorWatch.listener = listener; },
  };
}
let passed = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  passed += 1;
}

// 1) 真实 turn 43 形状：turn/start → step/start → user/message → step/end → turn/end(error)
//    无 tool/call 的 turn 重派发原用户消息（新 id、剥离 rpcId）。
{
  const agent = makeAgent([
    ev('turn/start', 1, { turn: 43 }),
    ev('step/start', 2, { turn: 43, step: 1 }),
    userMsg(3, 'u-43', '功能有异常问题', 'rpc-43'),
    ev('step/end', 4, { turn: 43, step: 1 }),
  ]);
  const msg = driver.buildRedispatchMessage(agent, 43);
  ok(msg !== undefined, 'recovers the user prompt');
  ok(msg.id !== 'u-43' && msg.id.startsWith('model-rotation-retry-'), 'mints a fresh message id');
  ok(msg.source.rpcId === undefined, 'strips stale rpcId');
  ok(driver.messageText(msg) === '功能有异常问题', 'preserves prompt text');
}

// 2) turn 内已执行工具：重派发最小「继续」，避免重复副作用。
{
  const agent = makeAgent([
    ev('turn/start', 1, { turn: 43 }),
    ev('step/start', 2, { turn: 43, step: 1 }),
    userMsg(3, 'u-43', '撤销的消息不对且不生效'),
    ev('assistant/message', 4, { turn: 43, step: 1, message: { id: 'a1', content: [{ type: 'tool-call', id: 'c1' }] } }),
    ev('tool/call', 5, { turn: 43, step: 1, callId: 'c1', name: 'ops_bash', arguments: '{}' }),
    ev('tool/result', 6, { turn: 43, step: 1, message: { toolCallId: 'c1' } }),
    ev('step/end', 7, { turn: 43, step: 1 }),
  ]);
  const msg = driver.buildRedispatchMessage(agent, 43);
  ok(driver.messageText(msg) === '继续', 'uses continuation when tools already ran');
  ok(msg.source.kind === 'user' && msg.id.startsWith('model-rotation-retry-'), 'continuation is a clean user message');
}

// 3) registerErrorWatch 真链路：切持久路由 + 重派发 + wake。
{
  driver.resetRedispatch('session-redispatch');
  const warnings = [];
  let listener;
  const ctx = {
    logger: {
      warn: (...args) => warnings.push(args.join(' ')),
      info: () => {}, error: () => {},
    },
    on: (name, fn) => { if (name === 'agent/error') listener = fn; },
  };
  stubs.rotateToNext = async () => ({ selection: { provider: 'p2', model: 'm2' } });
  driver.registerErrorWatch(ctx);
  ok(typeof listener === 'function', 'registers agent/error watch');

  const agent = makeAgent([
    ev('turn/start', 1, { turn: 43 }),
    ev('step/start', 2, { turn: 43, step: 1 }),
    userMsg(3, 'u-43', '继续'),
    ev('step/end', 4, { turn: 43, step: 1 }),
  ]);
  await listener({ agent, turn: 43, step: 1, error: { failure } });
  ok(agent.queued.length === 1 && agent.queued[0].target === 'next-turn', 're-enqueues on next-turn');
  ok(agent.wakes === 1, 'wakes the driver');
  ok(warnings.some((w) => w.includes('re-dispatched turn 43')), 'logs the re-dispatch');

  // 连续失败达到上限后停止重派发
  for (let i = 1; i < driver.REDISPATCH_MAX; i += 1) {
    await listener({ agent, turn: 43, step: 1, error: { failure } });
  }
  ok(agent.queued.length === driver.REDISPATCH_MAX, `capped at ${driver.REDISPATCH_MAX} re-dispatches`);
  await listener({ agent, turn: 43, step: 1, error: { failure } });
  ok(agent.queued.length === driver.REDISPATCH_MAX, 'no re-dispatch past the cap');
  ok(warnings.some((w) => w.includes('轮换停止')), 'records explicit stop');
}

console.log(`PASSED ${passed} assertions (pre-step re-dispatch)`);
