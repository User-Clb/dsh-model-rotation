/**
 * v0.18.1 integration regression: REAL classifier + REAL registerRecovery()
 * text from index.js, driven through the agent/request-finish waterfall with
 * stubbed kernel collaborators.
 *
 * Pins the two contracts that failed in production on 2026-12-28 18:52
 * (turn 228 step 13: pi-ai surfaced an upstream refusal body as PI_AI_ERROR,
 * no retry happened and no rotation happened):
 *   1. the retry mechanism answers FIRST: while a downstream listener returns
 *      { kind: 'retry' } the recovery handler passes it through untouched and
 *      never rotates (20 in-budget attempts → 1 rotation on attempt 21);
 *   2. once downstream declines, ANY runtime failure — PI_AI_ERROR refusal
 *      body, PI_AI_ERROR pending/deferred, STREAM_CLOSED, CONTENT_REFUSED,
 *      completely unknown codes — rotates to the next model and asks the
 *      kernel to re-run the same step ({ kind: 'retry' }) on the new route.
 *   3. only real user cancellation / kernel invariants stay untouched.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, '..', 'index.js'), 'utf8');

function extract(name) {
  const re = new RegExp(`(async\\s+)?function\\s*\\*?\\s*${name}\\(`);
  const m = re.exec(source);
  if (m === null) throw new Error(`function ${name} not found`);
  const start = m.index;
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
  let inStr = false;
  let quote = '';
  let i = source.indexOf('=', start);
  for (let j = i; j < source.length; j += 1) {
    const ch = source[j];
    if (inStr) {
      if (ch === quote && source[j - 1] !== '\\') inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = true; quote = ch; continue; }
    if (ch === ';') { i = j; break; }
  }
  return source.slice(start, i + 1);
}
function lineConst(name) {
  const m = new RegExp(`^const ${name} = .*$`, 'm').exec(source);
  if (m === null) throw new Error(`const ${name} not found`);
  return m[0];
}

const config = { order: [], maxCycles: 3, cycleWindowMs: 1800000 };
config.order.push(
  { provider: 'p0', model: 'm0' },
  { provider: 'p1', model: 'm1' },
  { provider: 'p2', model: 'm2' },
  { provider: 'p3', model: 'm3' },
);
const state = {
  enabled: true, budget: true, rotateResult: 'ok', swap: true,
  headroom: false, nextCalls: 0, nextValue: undefined, rotated: [], stops: [], switches: 0,
  cleared: 0, marks: [], logs: [], swaps: [], aborted: false,
};
const current = { row: { provider: 'p0', model: 'm0' } };
let api;

const driver = new Function(
  'config', 'state', 'current', 'ctx',
  'sessionEnabledFor', 'durableSelection', 'findInOrder', 'cycleBudgetAvailable', 'recordStop',
  'markRecoveryHandled', 'rotateToNext', 'blockedRoutesOf', 'recordSwitch', 'clearStop',
  'applyStepRouteSwap', 'workbuddyPoolHasHeadroom', 'workbuddyPoolPrefs', 'prunePoolRetries',
  `
  ${extractConst('INTERNAL_INVARIANT_TEXT')}
  ${extract('isInternalInvariant')}
  ${extractConst('MODEL_SIDE_CODES')}
  ${extractConst('SAME_ROUTE_RETRY_CODES')}
  ${extractConst('SAME_ROUTE_RETRY_TEXT')}
  ${extractConst('MODEL_SIDE_TEXT')}
  ${extractConst('NOT_MODEL_SIDE_TEXT')}
  ${extract('isModelSideFailure')}
  ${extractConst('FAILURE_IGNORE')}
  ${extractConst('FAILURE_RETRY')}
  ${extractConst('FAILURE_ROTATE')}
  ${extract('classifyFailure')}
  ${lineConst('poolRetried')}
  ${extract('registerRecovery')}
  return { registerRecovery, poolRetried, classifyFailure };
`,
);

const ctx = {
  logger: { warn: (m) => state.logs.push(String(m)) },
  on(name, handler, options) { ctx.handlers.push({ name, handler, options }); },
  handlers: [],
};
api = driver(
  config, state, current, ctx,
  () => state.enabled,
  () => current.row,
  (sel) => config.order.findIndex((r) => r.provider === sel.provider && r.model === sel.model),
  () => state.budget,
  (sessionId, reason, turn) => state.stops.push({ sessionId, reason, turn }),
  (sessionId, turn, step, failure) => state.marks.push({ turn, step, code: failure?.code }),
  async (c, agent, index) => {
    state.rotated.push(index);
    if (state.rotateResult === 'fail') return undefined;
    const nextRow = config.order[(index + 1) % config.order.length];
    current.row = nextRow;
    return { row: nextRow, selection: { ...nextRow } };
  },
  () => new Set(),
  () => { state.switches += 1; },
  () => { state.cleared += 1; },
  (agent, turn, step, selection) => { state.swaps.push({ turn, step, selection }); return state.swap; },
  () => state.headroom,
  () => ({ enabled: true, members: [{ id: 'a' }, { id: 'b' }] }),
  (turn) => { for (const k of api.poolRetried) if (!String(k).startsWith(`${turn}:`)) api.poolRetried.delete(k); },
  ctx,
);
api.registerRecovery(ctx);

let passed = 0;
const failures = [];
function expect(label, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) passed += 1;
  else failures.push(`${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
}
function ok(label, cond) {
  if (cond) passed += 1;
  else failures.push(label);
}
function reset() {
  current.row = { provider: 'p0', model: 'm0' };
  Object.assign(state, {
    enabled: true, budget: true, rotateResult: 'ok', swap: true, headroom: false,
    nextCalls: 0, nextValue: undefined, rotated: [], stops: [], switches: 0, cleared: 0,
    marks: [], logs: [], swaps: [], aborted: false,
  });
  api.poolRetried.clear();
}
const signalOf = () => ({ get aborted() { return state.aborted; } });
async function fire(code, turn, step, message, opts = {}) {
  const next = async () => { state.nextCalls += 1; return opts.next ? await opts.next(state.nextCalls) : undefined; };
  const payload = {
    agent: { id: 's1' }, turn, step, signal: signalOf(),
    reason: { kind: 'error', failure: { code, message } },
  };
  return reg.handler(payload, next);
}
const reg = ctx.handlers[0];

// ── 1. the production failure, now retried-then-rotated ─────────────────────
const REFUSAL = '抱歉，我无法提供关于您提问内容的建议。作为 AI 编程助手，我更擅长协助您处理代码编写、代码调试、架构设计或技术实现……技术方案吧。';

reset();
{
  // 20 in-budget retry decisions from the retry mechanism (as dsh-llm-retry
  // would answer with maxRetries=20), then undefined on attempt 21.
  let retriesAnswered = 0;
  let firstRotationAt = 0;
  let lastDecision;
  for (let attempt = 1; attempt <= 21; attempt += 1) {
    lastDecision = await fire('PI_AI_ERROR', 228, 13, REFUSAL, {
      next: async () => {
        if (retriesAnswered < 20) { retriesAnswered += 1; return { kind: 'retry' }; }
        return undefined;
      },
    });
    if (state.rotated.length === 1 && firstRotationAt === 0) firstRotationAt = attempt;
  }
  expect('PI_AI_ERROR refusal: 20 retries passed through, rotation only on attempt 21', [retriesAnswered, firstRotationAt], [20, 21]);
  expect('PI_AI_ERROR refusal: exactly one rotation, next() called on every failure', [state.rotated.length, state.switches, state.nextCalls], [1, 1, 21]);
  expect('PI_AI_ERROR refusal: same-step retry returned after rotation, swap targets p1', [lastDecision, state.swaps[0].turn, state.swaps[0].step, state.swaps[0].selection.provider, state.swaps[0].selection.model], [{ kind: 'retry' }, 228, 13, 'p1', 'm1']);
  expect('PI_AI_ERROR refusal: recovery marked with the real code', [state.marks.length, state.marks[0]?.code, state.marks[0]?.turn], [1, 'PI_AI_ERROR', 228]);
  ok('PI_AI_ERROR refusal: log names the failure and the rotated route', state.logs.some((l) => l.includes('model failure (PI_AI_ERROR:') && l.includes('rotated to p1/m1 (step 228/13)')));
}

// ── 2. classifier + recovery agree on every runtime failure family ──────────
reset();
const realVerdicts = api.classifyFailure({ code: 'PI_AI_ERROR', message: REFUSAL });
expect('real classifyFailure(PI_AI_ERROR refusal) === rotate', realVerdicts, 'rotate');

const rotateCases = [
  ['PI_AI_ERROR', REFUSAL],
  ['PI_AI_ERROR', 'pi-ai stream for model "x" ended pending'],
  ['PI_AI_ERROR', 'pi-ai deferred response for model "x" is not supported'],
  ['STREAM_CLOSED', 'stream ended before a finish frame'],
  ['MALFORMED_RESPONSE', 'malformed chunk'],
  ['INVALID_TOOL_ARGUMENTS', 'tool arguments are not valid JSON'],
  ['CONTENT_REFUSED', 'the upstream model refused the request'],
  ['CONTENT_REFUSED', '内容审核未通过'],
  ['UNKNOWN', 'content policy violation'],
  ['QUOTA', 'quota'],
  ['QUOTA_EXCEEDED', 'quota exceeded'],
  ['RATE_LIMIT', '429'],
  ['UNKNOWN_MODEL', 'pi-ai provider "p" has no configured model "m"'],
  ['AUTH', '401 unauthorized'],
  ['SOMETHING_COMPLETELY_NEW', 'an upstream envelope nobody has seen before'],
  [undefined, 'code-less failure object'],
];
for (const [code, message] of rotateCases) {
  reset();
  const got = await fire(code, 1, 1, message);
  ok(`waterfall rotates on ${code ?? '(no code)'} / ${String(message).slice(0, 28)}`,
    got?.kind === 'retry' && state.rotated.length === 1 && state.swaps.length === 1 && state.swaps[0].selection.provider === 'p1');
}

// ── 3. the retry mechanism still decides first for those failures ────────────
for (const [code, message] of [['PI_AI_ERROR', REFUSAL], ['SOMETHING_COMPLETELY_NEW', 'mystery'], ['RATE_LIMIT', '429']]) {
  reset();
  const decision = { kind: 'retry' };
  const got = await fire(code, 2, 1, message, { next: async () => decision });
  expect(`downstream {kind:'retry'} passed through by identity for ${code}`, [got === decision, state.nextCalls, state.rotated.length, state.swaps.length], [true, 1, 0, 0]);
}

// ── 4. real cancellations stay untouched ─────────────────────────────────────
for (const [code, message] of [
  ['PI_AI_ERROR', '用户取消了本轮'],
  ['UNKNOWN', 'request was aborted by user'],
  ['UNKNOWN', 'agent/request proposed X after step preparation fixed Y'],
  ['ABORTED', 'aborted'],
]) {
  reset();
  const got = await fire(code, 3, 1, message);
  expect(`ignored: ${code} / ${message.slice(0, 30)}`, [got, state.rotated.length, state.swaps.length, state.nextCalls], [undefined, 0, 0, 1]);
  ok(`ignored log is empty: ${message.slice(0, 24)}`, state.logs.length === 0);
}

// ── 5. cancellation during a downstream retry wait ───────────────────────────
reset();
{
  const got = await fire('PI_AI_ERROR', 4, 1, REFUSAL, { next: async () => { state.aborted = true; return undefined; } });
  expect('aborted while waiting: undefined, no rotation, no swap, one next()', [got, state.rotated.length, state.swaps.length, state.nextCalls], [undefined, 0, 0, 1]);
}

if (failures.length > 0) {
  console.error(`FAILED ${failures.length} / ${passed + failures.length}`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`PASSED ${passed} assertions (retry-then-rotate integration)`);
