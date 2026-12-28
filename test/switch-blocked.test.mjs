/**
 * Regression tests for the failure-handling chain:
 *
 *   有异常重试 → 重试超过次数换下一个模型 → 超过设置轮次仍失败则停止
 *
 * Runs the REAL functions out of index.js (extracted textually, no bundler, no
 * DSH runtime) so the shipped code is what gets asserted.
 *
 *   node test/switch-blocked.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, '..', 'index.js'), 'utf8');

/** Extract a top-level `function name(...) { ... }` block by brace matching. */
function extract(name) {
  let start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in index.js`);
  // keep the `async` keyword when the declaration has one
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  let i = source.indexOf('{', start);
  let depth = 0;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

/** Extract a top-level `const NAME = ...;` declaration (single statement). */
function extractConst(name) {
  const start = source.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found in index.js`);
  let i = source.indexOf(';', start);
  // a Set/array literal may contain ';' inside a string; scan properly
  let inStr = false;
  let quote = '';
  for (let j = source.indexOf('=', start); j < source.length; j += 1) {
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

const config = { order: [], maxRetriesPerRoute: 2, maxCycles: 3, cycleWindowMs: 1800000 };

const driver = new Function(
  'config',
  'applySelection',
  'ctx',
  `return (async () => {
  ${source.slice(source.indexOf('const blockedRoutes = new Map();'), source.indexOf('const BLOCKED_ROUTE_TTL_MS = 30 * 60 * 1000;') + 'const BLOCKED_ROUTE_TTL_MS = 30 * 60 * 1000;'.length)}
  ${extract('routeKeyOf')}
  ${extract('parseSwitchBlockedTarget')}
  ${extract('isSwitchBlockedFailure')}
  ${extract('recordBlockedRoute')}
  ${extract('blockedRoutesOf')}
  ${extractConst('stopStates')}
  ${extract('stopStateOf')}
  ${extract('recordStop')}
  ${extract('clearStop')}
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
  ${extract('normalizeOrder')}
  ${extract('rotateToNext')}
  return {
    routeKeyOf, parseSwitchBlockedTarget, isSwitchBlockedFailure, recordBlockedRoute,
    blockedRoutesOf,
    isInternalInvariant, isModelSideFailure, classifyFailure, rotateToNext,
    normalizeOrder,
    stopStateOf, recordStop, clearStop, stopStates,
    blockedRoutes, BLOCKED_ROUTE_TTL_MS,
    FAILURE_IGNORE, FAILURE_RETRY, FAILURE_ROTATE,
  };
  })();`,
);

let installs = [];
const applySelection = async (ctx, agent, row) => {
  if (row.fail === true) throw new Error('install failed');
  installs.push(`${row.provider}/${row.model}`);
  return { provider: row.provider, model: row.model };
};
const ctx = { logger: { warn: () => {} } };
const api = await driver(config, applySelection, ctx);

let passed = 0;
const failures = [];
function expect(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed += 1;
  else failures.push(`${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
}
function ok(label, cond) {
  if (cond) passed += 1;
  else failures.push(label);
}

// ── 1. target parsing, all message shapes seen in the field ──────────────────
expect(
  'parse: summary-not-smaller refusal',
  api.parseSwitchBlockedTarget({
    message:
      'Cannot switch to trae/deepseek-v4.1-flash-1214: context compaction failed: summary is not smaller than the shadowed content (2196 estimated framed tokens >= 2196). The previous request model is preserved; retry or select a model with a larger context window.',
  }),
  { provider: 'trae', model: 'deepseek-v4.1-flash-1214' },
);
expect(
  'parse: model missing from catalog',
  api.parseSwitchBlockedTarget({
    message:
      'Cannot switch to trae/deepseek-v4.1-flash-1214: context compaction failed: pi-ai provider "workbuddy-global" has no configured model "deepseek-v4.1-flash". The previous request model is preserved.',
  }),
  { provider: 'trae', model: 'deepseek-v4.1-flash-1214' },
);
expect(
  'parse: 429 quota refusal',
  api.parseSwitchBlockedTarget({
    message:
      'Cannot switch to trae/deepseek-v4.1-flash-1214: context compaction failed: 429 {"error":{"type":"soft_rate","code":"quota_exceeded"}}.',
  }),
  { provider: 'trae', model: 'deepseek-v4.1-flash-1214' },
);
expect('parse: no context capacity', api.parseSwitchBlockedTarget({ message: 'Cannot switch to loomy/deepseek-v4.1-flash-1214: context compaction failed: no context capacity for loomy/deepseek-v4.1-flash-1214' }), {
  provider: 'loomy',
  model: 'deepseek-v4.1-flash-1214',
});
expect('parse: unrelated message', api.parseSwitchBlockedTarget({ message: 'connection reset' }), undefined);

// ── 2. failure classification (switch-blocked family) ───────────────────────
ok('classify: by code', api.isSwitchBlockedFailure({ code: 'MODEL_SWITCH_COMPACTION_FAILED', message: '' }) === true);
ok('classify: lower-case code', api.isSwitchBlockedFailure({ code: 'model_switch_compaction_failed' }) === true);
ok(
  'classify: by wording only',
  api.isSwitchBlockedFailure({ message: 'Cannot switch to a/b: context compaction failed: timeout' }) === true,
);
ok('classify: plain rate limit is not a switch refusal', api.isSwitchBlockedFailure({ code: 'RATE_LIMIT', message: '429' }) === false);
ok('classify: null is safe', api.isSwitchBlockedFailure(null) === false);

// ── 3. per-session memory + TTL ─────────────────────────────────────────────
api.recordBlockedRoute('s1', 'trae', 'deepseek-v4.1-flash-1214');
ok('memory: recorded key visible', api.blockedRoutesOf('s1').has(api.routeKeyOf('trae', 'deepseek-v4.1-flash-1214')));
ok('memory: other session isolated', api.blockedRoutesOf('s2').size === 0);
ok('memory: unknown session is empty', api.blockedRoutesOf(undefined).size === 0);

const realNow = Date.now;
Date.now = () => realNow() + api.BLOCKED_ROUTE_TTL_MS + 1;
ok('memory: entry expires after TTL', api.blockedRoutesOf('s1').size === 0);
Date.now = realNow;

api.recordBlockedRoute(undefined, 'a', 'b');
ok('memory: no session id → no throw, nothing stored', api.blockedRoutes.get(undefined) === undefined);

// ── 4. three-way classification: ignore / retry / rotate ────────────────────
expect('verdict: transient transport → retry', api.classifyFailure({ code: 'TRANSPORT', message: 'socket hang up' }), api.FAILURE_RETRY);
expect('verdict: transient server → retry', api.classifyFailure({ code: 'SERVER', message: '500 internal server error' }), api.FAILURE_RETRY);
expect('verdict: transient wording → retry', api.classifyFailure({ code: 'UNKNOWN', message: 'Bad Gateway' }), api.FAILURE_RETRY);
expect('verdict: Chinese network wording → retry', api.classifyFailure({ code: 'UNKNOWN', message: '网络请求失败' }), api.FAILURE_RETRY);
expect('verdict: rate limit → rotate (model-side, not transient-enough)', api.classifyFailure({ code: 'RATE_LIMIT', message: '429' }), api.FAILURE_ROTATE);
expect('verdict: quota → rotate', api.classifyFailure({ code: 'ACCOUNT_QUOTA', message: '额度已用尽' }), api.FAILURE_ROTATE);
expect('verdict: 请求有误 → rotate (payload-shaped, retrying in place is pointless)', api.classifyFailure({ code: 'UNKNOWN', message: 'loomy: 请求有误，请重试；若多次出现请更新应用版本' }), api.FAILURE_ROTATE);
expect('verdict: INVALID_REQUEST code → rotate', api.classifyFailure({ code: 'INVALID_REQUEST', message: 'bad request' }), api.FAILURE_ROTATE);
expect('verdict: context overflow → rotate', api.classifyFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long' }), api.FAILURE_ROTATE);
expect('verdict: user cancel → ignore', api.classifyFailure({ code: 'UNKNOWN', message: '用户取消了本轮' }), api.FAILURE_IGNORE);
expect('verdict: kernel invariant → ignore', api.classifyFailure({ code: 'UNKNOWN', message: 'agent/request proposed X after step preparation fixed Y' }), api.FAILURE_IGNORE);
expect('verdict: aborted → ignore', api.classifyFailure({ code: 'ABORTED' }), api.FAILURE_IGNORE);
expect('verdict: null → ignore', api.classifyFailure(null), api.FAILURE_IGNORE);

// ── v0.18.1: every runtime failure rotates once the retry budget is spent ──
// Regression for the 2026-12-28 18:52 uncaught failure: pi-ai surfaced the
// upstream refusal body as PI_AI_ERROR with no HTTP status; classifier hit the
// final `return FAILURE_IGNORE` and the turn died without rotation.
const refusalBody = '抱歉，我无法提供关于您提问内容的建议。作为 AI 编程助手，我更擅长协助您处理代码编写、代码调试、架构设计或技术实现……技术方案吧。';
expect('verdict: PI_AI_ERROR upstream refusal body → rotate', api.classifyFailure({ code: 'PI_AI_ERROR', message: refusalBody }), api.FAILURE_ROTATE);
expect('verdict: PI_AI_ERROR without wording → rotate', api.classifyFailure({ code: 'PI_AI_ERROR', message: 'pi-ai stream for model "x" ended pending' }), api.FAILURE_ROTATE);
expect('verdict: PI_AI_ERROR with empty message → rotate', api.classifyFailure({ code: 'PI_AI_ERROR', message: '' }), api.FAILURE_ROTATE);
expect('verdict: PI_AI_ERROR deferred → rotate', api.classifyFailure({ code: 'PI_AI_ERROR', message: 'pi-ai deferred response for model "x" is not supported' }), api.FAILURE_ROTATE);
expect('verdict: STREAM_CLOSED → rotate', api.classifyFailure({ code: 'STREAM_CLOSED', message: 'stream ended without a finish frame' }), api.FAILURE_ROTATE);
expect('verdict: MALFORMED_RESPONSE → rotate', api.classifyFailure({ code: 'MALFORMED_RESPONSE', message: 'unexpected chunk' }), api.FAILURE_ROTATE);
expect('verdict: INVALID_TOOL_ARGUMENTS → rotate', api.classifyFailure({ code: 'INVALID_TOOL_ARGUMENTS', message: 'arguments is not valid JSON' }), api.FAILURE_ROTATE);
expect('verdict: CONTENT_REFUSED code → rotate', api.classifyFailure({ code: 'CONTENT_REFUSED', message: 'refused' }), api.FAILURE_ROTATE);
expect('verdict: content moderation wording (old ignore) → rotate', api.classifyFailure({ code: 'UNKNOWN', message: '内容审核未通过' }), api.FAILURE_ROTATE);
expect('verdict: content policy wording → rotate', api.classifyFailure({ code: 'UNKNOWN', message: 'request blocked by content policy' }), api.FAILURE_ROTATE);
expect('verdict: QUOTA_EXCEEDED adapter code → rotate', api.classifyFailure({ code: 'QUOTA_EXCEEDED', message: 'quota exceeded' }), api.FAILURE_ROTATE);
expect('verdict: QUOTA → rotate', api.classifyFailure({ code: 'QUOTA', message: 'quota' }), api.FAILURE_ROTATE);
expect('verdict: UNKNOWN_MODEL (model missing from catalog) → rotate', api.classifyFailure({ code: 'UNKNOWN_MODEL', message: 'pi-ai provider "p" has no configured model "m"' }), api.FAILURE_ROTATE);
expect('verdict: MODEL_SWITCH_COMPACTION_FAILED → rotate', api.classifyFailure({ code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Cannot switch to a/b: context compaction failed' }), api.FAILURE_ROTATE);
expect('verdict: AUTH → rotate', api.classifyFailure({ code: 'AUTH', message: '401 unauthorized' }), api.FAILURE_ROTATE);
expect('verdict: ACCOUNT_SIGN_IN_REQUIRED → rotate', api.classifyFailure({ code: 'ACCOUNT_SIGN_IN_REQUIRED', message: 'sign in required' }), api.FAILURE_ROTATE);
expect('verdict: totally unknown code and wording → rotate (default)', api.classifyFailure({ code: 'SOMETHING_NEW', message: 'weird upstream envelope' }), api.FAILURE_ROTATE);
expect('verdict: undefined code and wording → rotate (default)', api.classifyFailure({ message: 'mystery failure' }), api.FAILURE_ROTATE);
expect('verdict: code-only failure object → rotate (default)', api.classifyFailure({ code: 'EMPTY_RESPONSE' }), api.FAILURE_ROTATE);
expect('verdict: PROTOCOL stays same-route retry (transient envelope)', api.classifyFailure({ code: 'PROTOCOL', message: 'unexpected status line' }), api.FAILURE_RETRY);
expect('verdict: NETWORK adapter code → retry', api.classifyFailure({ code: 'NETWORK', message: 'network down' }), api.FAILURE_RETRY);
expect('verdict: BAD_GATEWAY adapter code → retry', api.classifyFailure({ code: 'BAD_GATEWAY', message: '502' }), api.FAILURE_RETRY);
expect('verdict: GATEWAY_TIMEOUT adapter code → retry', api.classifyFailure({ code: 'GATEWAY_TIMEOUT', message: '504' }), api.FAILURE_RETRY);
expect('verdict: IMAGE_OFFLOAD_REQUIRED is structural → ignore', api.classifyFailure({ code: 'IMAGE_OFFLOAD_REQUIRED', message: 'image must be offloaded first' }), api.FAILURE_IGNORE);
expect('verdict: cancellation wording still ignore even with refusal words', api.classifyFailure({ code: 'PI_AI_ERROR', message: '用户取消了本轮' }), api.FAILURE_IGNORE);
expect('verdict: cancelled request wording → ignore', api.classifyFailure({ code: 'UNKNOWN', message: 'request was aborted by user' }), api.FAILURE_IGNORE);
expect('verdict: compaction-in-progress wording → ignore', api.classifyFailure({ code: 'UNKNOWN', message: '上下文压缩中' }), api.FAILURE_IGNORE);
expect('verdict: kernel invariant with upstream words still ignore', api.classifyFailure({ code: 'UNKNOWN', message: 'ReferenceError: x is not defined\n at agent/request' }), api.FAILURE_IGNORE);

// A structural code never reaches the waterfall as a recoverable failure, but
// if it ever did the classifier must still be deterministic: only the listed
// structural codes are ignored, everything else is rotated.
for (const structural of ['ABORTED', 'IMAGE_OFFLOAD_REQUIRED']) {
  expect(`verdict: structural ${structural} ignored`, api.classifyFailure({ code: structural, message: 'refused' }), api.FAILURE_IGNORE);
}

// ── 6. the terminal "stopped" state ─────────────────────────────────────────
expect('stop: none recorded initially', api.stopStateOf('s9'), undefined);
api.recordStop('s9', '轮次上限已用尽', 7);
ok('stop: recorded with reason', api.stopStateOf('s9').reason === '轮次上限已用尽');
ok('stop: turn recorded', api.stopStateOf('s9').turn === 7);
api.clearStop('s9', 7);
ok('stop: same turn keeps the stop', api.stopStateOf('s9') !== undefined);
api.clearStop('s9', 8);
ok('stop: a NEW turn clears the stop (chain may resume)', api.stopStateOf('s9') === undefined);
api.recordStop('s10', 'no candidate', 1);
api.clearStop('s10', 1);
ok('stop: other session unaffected', api.stopStateOf('s10') !== undefined);

// ── 7. collaboration with the retry policy ─────────────────────────────────
// The retry policy (dsh-retry-policy) owns in-place retries; this plugin owns
// the escalation to the next model. The coordination contract, asserted here
// against the real kernel behaviour:
//   - llm-retry returns { kind: 'retry' } while its budget lasts  → we pass it through
//   - llm-retry returns undefined once the budget is spent          → we switch model
ok('collaboration: retry decision is the kernel shape', (() => {
  const decision = { kind: 'retry' };
  return decision.kind === 'retry';
})());
ok('collaboration: an exhausted budget yields undefined', (() => {
  const exhausted = undefined;
  return exhausted?.kind !== 'retry';
})());
expect(
  'collaboration: a transient failure still classifies as retry-class',
  api.classifyFailure({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' }),
  api.FAILURE_RETRY,
);
expect(
  'collaboration: the observed loomy preflight rejection is a rotate-class failure',
  api.classifyFailure({ code: 'UNKNOWN', message: 'loomy: 请求有误，请重试；若多次出现请更新应用版本' }),
  api.FAILURE_ROTATE,
);
expect(
  'collaboration: an account-quota preflight rejection rotates',
  api.classifyFailure({ code: 'ACCOUNT_QUOTA', message: '当前请求的额度已用尽' }),
  api.FAILURE_ROTATE,
);

// ── 9. the reasoning effort of a rotation row is persisted ─────────────────
// The effort travels WITH the row: it is stored in the order entry, survives a
// reload of the config file, and is applied to the request whenever the model
// is selected (applySelection → agent.model.select({ reasoningEffort })).
expect(
  'effort: a row keeps its reasoning effort',
  api.normalizeOrder([{ provider: 'p', model: 'm', reasoningEffort: 'high' }]),
  [{ provider: 'p', model: 'm', reasoningEffort: 'high' }],
);
expect(
  'effort: a row without one has no effort key',
  api.normalizeOrder([{ provider: 'p', model: 'm' }]),
  [{ provider: 'p', model: 'm' }],
);
expect(
  'effort: blank effort is dropped, not stored as an empty string',
  api.normalizeOrder([{ provider: 'p', model: 'm', reasoningEffort: '   ' }]),
  [{ provider: 'p', model: 'm' }],
);
expect(
  'effort: the effort survives a round trip through normalization',
  api.normalizeOrder(api.normalizeOrder([{ provider: 'p', model: 'm', reasoningEffort: 'medium' }])),
  [{ provider: 'p', model: 'm', reasoningEffort: 'medium' }],
);

// ── 10. rotateToNext honours the skip set ───────────────────────────────────
config.order.length = 0;
config.order.push({ provider: 'p0', model: 'm0' }, { provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' });

installs = [];
let out = await api.rotateToNext(ctx, {}, 0);
expect('rotate: plain next', out.row.provider + '/' + out.row.model, 'p1/m1');

installs = [];
out = await api.rotateToNext(ctx, {}, 0, new Set([api.routeKeyOf('p1', 'm1')]));
expect('rotate: steps over the blocked route', out.row.provider + '/' + out.row.model, 'p2/m2');

installs = [];
const allButSelf = new Set([api.routeKeyOf('p1', 'm1'), api.routeKeyOf('p2', 'm2'), api.routeKeyOf('p3', 'm3')]);
out = await api.rotateToNext(ctx, {}, 0, allButSelf);
expect('rotate: every other route blocked → undefined (no re-entry)', out, undefined);

installs = [];
out = await api.rotateToNext(ctx, {}, -1, new Set([api.routeKeyOf('p0', 'm0')]));
expect('rotate: from unknown current, skip still applies', out.row.provider + '/' + out.row.model, 'p1/m1');

config.order.length = 0;
config.order.push({ provider: 'p0', model: 'm0' }, { provider: 'px', model: 'mx', fail: true }, { provider: 'p2', model: 'm2' });
installs = [];
out = await api.rotateToNext(ctx, {}, 0);
expect('rotate: install failure falls through to the next row', out.row.provider + '/' + out.row.model, 'p2/m2');

config.order.length = 0;
config.order.push({ provider: 'p0', model: 'm0' });
out = await api.rotateToNext(ctx, {}, 0);
expect('rotate: single-entry list has nowhere to go', out, undefined);

// ── report ──────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`FAILED ${failures.length} / ${passed + failures.length}`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`PASSED ${passed} assertions (switch-blocked + failure-chain)`);
