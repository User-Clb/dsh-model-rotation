/**
 * Regression tests for the v0.18.0 recovery channel: agent/request-finish
 * waterfall on DSH 0.4.0-rc.1.
 *
 * Runs the REAL registerRecovery() source text with stubbed collaborators:
 *   - listener must be prepended (outermost), so workbuddy's cascade listener
 *     and dsh-llm-retry can never hide a failure from it;
 *   - it must await next() exactly once and pass a downstream {kind:'retry'}
 *     straight through (the retry mechanism goes FIRST);
 *   - only a downstream undefined escalates: account-pool retry (once per
 *     step, never for a local [wb-cn-cooldown] pause), then model rotation
 *     with an in-place step selection swap returning {kind:'retry'};
 *   - ignores, cancellations, disabled sessions, exhausted cycle budget and
 *     missing candidates never rotate (or rotate with a visible stop).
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
  verdict: 'retry', enabled: true, budget: true, rotateResult: 'ok', swap: true,
  headroom: false, nextCalls: 0, nextValue: undefined, rotated: [], stops: [], switches: 0,
  cleared: 0, marks: [], logs: [], swaps: [], aborted: false,
};
const current = { row: { provider: 'p0', model: 'm0' } };
let api;

const driver = new Function(
  'config', 'state', 'current', 'ctx', 'FAILURE_IGNORE', 'FAILURE_RETRY', 'classifyFailure',
  'sessionEnabledFor', 'durableSelection', 'findInOrder', 'cycleBudgetAvailable', 'recordStop',
  'markRecoveryHandled', 'rotateToNext', 'blockedRoutesOf', 'recordSwitch', 'clearStop',
  'applyStepRouteSwap', 'workbuddyPoolHasHeadroom', 'workbuddyPoolPrefs', 'prunePoolRetries',
  `
  ${lineConst('poolRetried')}
  ${extract('registerRecovery')}
  return { registerRecovery, poolRetried };
`,
);

const ctx = {
  logger: { warn: (m) => state.logs.push(String(m)) },
  on(name, handler, options) { ctx.handlers.push({ name, handler, options }); },
  handlers: [],
};
api = driver(
  config, state, current, ctx, 'ignore', 'retry',
  () => state.verdict,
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
function reset() {
  current.row = { provider: 'p0', model: 'm0' };
  Object.assign(state, {
    verdict: 'retry', enabled: true, budget: true, rotateResult: 'ok', swap: true, headroom: false,
    nextCalls: 0, nextValue: undefined, rotated: [], stops: [], switches: 0, cleared: 0,
    marks: [], logs: [], swaps: [], aborted: false,
  });
  api.poolRetried.clear();
}
const failure = (code, extra = {}) => ({ code, message: extra.message ?? `${code} boom`, ...extra });
const signalOf = () => ({ get aborted() { return state.aborted; } });
async function fire(code, turn, step, extra = {}, opts = {}) {
  if (opts.route) current.row = opts.route;
  const signal = opts.signal ?? signalOf();
  const next = async () => { state.nextCalls += 1; return opts.next ? await opts.next() : state.nextValue; };
  const payload = opts.payload ?? {
    agent: { id: 's1' }, turn, step, signal, reason: { kind: opts.reasonKind ?? 'error', failure: failure(code, extra) },
  };
  return reg.handler(payload, next);
}

// ── registration ────────────────────────────────────────────────────────────
const reg = ctx.handlers[0];
expect('registered exactly once', ctx.handlers.length, 1);
expect('listens on agent/request-finish', reg.name, 'agent/request-finish');
expect('prepended (outermost) listener', reg.options?.prepend, true);
expect('handler is async function', typeof reg.handler, 'function');

// ── pass-through cases (never rotate, still consult next exactly once) ──────
reset();
expect('non-error reason (completed) passes next value', await fire('X', 1, 1, {}, { payload: { agent: { id: 's1' }, turn: 1, step: 1, reason: { kind: 'completed' } } }), undefined);
expect('completed: next called once, no rotation', [state.nextCalls, state.rotated.length], [1, 0]);

reset();
expect('reason without failure object passes through', await fire('X', 1, 1, {}, { payload: { agent: { id: 's1' }, turn: 1, step: 1, reason: { kind: 'error' } } }), undefined);
expect('missing failure: next called once, no rotation', [state.nextCalls, state.rotated.length], [1, 0]);

reset();
expect('disabled session passes through', await (async () => { state.enabled = false; state.nextValue = 'DOWNSTREAM'; return fire('RATE_LIMIT', 1, 1); })(), 'DOWNSTREAM');
expect('disabled session: next called once, no rotation', [state.nextCalls, state.rotated.length], [1, 0]);

reset();
state.verdict = 'ignore';
expect('ignored verdict passes through', await (async () => { state.nextValue = 'DOWNSTREAM'; return fire('RATE_LIMIT', 1, 1); })(), 'DOWNSTREAM');
expect('ignored verdict: next called once, no rotation', [state.nextCalls, state.rotated.length, state.marks.length], [1, 0, 0]);

reset();
state.aborted = true;
expect('aborted signal passes through', await (async () => { state.nextValue = 'DOWNSTREAM'; return fire('RATE_LIMIT', 1, 1); })(), 'DOWNSTREAM');
expect('aborted signal: no rotation', [state.nextCalls, state.rotated.length], [1, 0]);

reset();
expect('code ABORTED passes through', await (async () => { state.nextValue = 'DOWNSTREAM'; return fire('ABORTED', 1, 1); })(), 'DOWNSTREAM');
expect('code ABORTED: no rotation', [state.nextCalls, state.rotated.length], [1, 0]);

reset();
expect('reason.kind aborted passes through', await (async () => { state.nextValue = 'DOWNSTREAM'; return fire('RATE_LIMIT', 1, 1, {}, { reasonKind: 'aborted' }); })(), 'DOWNSTREAM');
expect('reason.kind aborted: no rotation', [state.nextCalls, state.rotated.length], [1, 0]);

// ── retry mechanism FIRST ───────────────────────────────────────────────────
reset();
{
  const decision = { kind: 'retry' };
  const got = await fire('RATE_LIMIT', 2, 1, { message: '429 [wb-cn-cooldown]', providerRetryAfterMs: 5000 }, { next: async () => decision });
  expect('downstream retry decision returned by identity', got === decision, true);
  expect('downstream retry: no rotation, no switch, no mark, no swap', [state.rotated.length, state.switches, state.marks.length, state.swaps.length], [0, 0, 0, 0]);
  expect('downstream retry: next called exactly once', state.nextCalls, 1);
}

reset();
{
  const decision = { kind: 'retry' };
  const got = await fire('TIMEOUT', 2, 2, {}, { next: async () => decision });
  expect('TIMEOUT in retry budget: passthrough, no rotation', [got === decision, state.rotated.length, state.nextCalls], [true, 0, 1]);
}

reset();
state.nextValue = undefined;
expect('TIMEOUT after budget spent: rotates and returns retry', await fire('TIMEOUT', 2, 3), { kind: 'retry' });
expect('TIMEOUT rotation: next once, rotated from index 0, swap called with p1', [state.nextCalls, state.rotated, state.swaps.length, state.swaps[0].selection.provider, state.swaps[0].selection.model], [1, [0], 1, 'p1', 'm1']);
expect('TIMEOUT rotation: switch recorded, recovery marked, durable row updated', [state.switches, state.marks.length, state.marks[0].code, current.row.provider], [1, 1, 'TIMEOUT', 'p1']);
expect('TIMEOUT rotation: warns transient declined', state.logs.some((l) => l.includes('retry mechanism declined')), true);

reset();
{
  // Mirror Cordis waterfall: hooks array is outermost-first. Our listener is
  // prepended at index 0; workbuddy's cascade listener (also prepended, at
  // plugin load) sits behind it; dsh-llm-retry is a plain push (innermost).
  let budget = 2;
  let innerCalls = 0;
  const compose = (hooks) => (payload) => {
    const dispatch = (i) => {
      const hook = hooks[i];
      if (!hook) return Promise.resolve(undefined);
      let called = false;
      const next = () => { if (called) throw new Error('next() called multiple times'); called = true; return dispatch(i + 1); };
      return hook(payload, next);
    };
    return dispatch(0);
  };
  const workbuddyVeto = async (p, next) => {
    // 5.43.8: for its own CN cooldown, when it will not wait it returns
    // undefined WITHOUT calling next() — the reason we must be outermost.
    if (p.reason?.failure?.message?.includes('[wb-cn-cooldown]')) return undefined;
    return next();
  };
  const llmRetry = async (p, next) => {
    innerCalls += 1;
    if (p.reason.failure.code === 'TIMEOUT' && budget > 0) { budget -= 1; return { kind: 'retry' }; }
    return next(); // budget spent or non-retryable → downstream undefined
  };
  const chain = compose([reg.handler, workbuddyVeto, llmRetry, async () => undefined]);

  // (a) plain transient failure: retry mechanism answers first, rotation waits.
  const timeout = { agent: { id: 's1' }, turn: 4, step: 1, signal: signalOf(), reason: { kind: 'error', failure: failure('TIMEOUT') } };
  expect('waterfall(TIMEOUT): llm-retry budget answers retry → rotation deferred', [await chain(timeout), state.rotated.length, innerCalls], [{ kind: 'retry' }, 0, 1]);
  expect('waterfall(TIMEOUT): second retry still deferred', [await chain(timeout), state.rotated.length, innerCalls], [{ kind: 'retry' }, 0, 2]);
  expect('waterfall(TIMEOUT): budget spent → outer rotates to next model', [await chain(timeout), state.rotated.length, current.row.provider], [{ kind: 'retry' }, 1, 'p1']);

  // (b) WorkBuddy local cooldown with a >5h wait: workbuddy vetoes inside our
  // next() without calling it; the outer listener rotates in the same step.
  reset();
  innerCalls = 0; budget = 2;
  const cooldown = { agent: { id: 's1' }, turn: 4, step: 2, signal: signalOf(), reason: { kind: 'error', failure: failure('RATE_LIMIT', { message: '429: [wb-cn-cooldown] 本地已暂停发送，未向上游重试。', providerRetryAfterMs: 80529000 }) } };
  expect('waterfall(cooldown): inner workbuddy veto cannot hide the failure from the outer listener', [await chain(cooldown), state.rotated.length, current.row.provider], [{ kind: 'retry' }, 1, 'p1']);
}

// ── abort during the retry wait ─────────────────────────────────────────────
reset();
{
  const got = await fire('TIMEOUT', 3, 1, {}, { next: async () => { state.aborted = true; return undefined; } });
  expect('aborted while waiting for retry: undefined, no rotation, no swap', [got, state.rotated.length, state.swaps.length, state.nextCalls], [undefined, 0, 0, 1]);
}

// ── workbuddy account pool ──────────────────────────────────────────────────
reset();
state.headroom = true;
state.verdict = 'rotate';
{
  const first = await fire('RATE_LIMIT', 5, 1, { message: '429: model_busy', providerRetryAfterMs: 1000 });
  expect('pool headroom: first failure retries on another account (route unchanged)', [first, state.rotated.length, state.swaps.length, current.row.provider, state.nextCalls], [{ kind: 'retry' }, 0, 0, 'p0', 1]);
  const second = await fire('RATE_LIMIT', 5, 1, { message: '429: model_busy', providerRetryAfterMs: 1000 });
  expect('pool headroom: same turn:step second failure falls through to model rotation', [second, state.rotated.length, current.row.provider], [{ kind: 'retry' }, 1, 'p1']);
  expect('pool retry: logs account retry then exhaustion', [state.logs.some((l) => l.includes('account pool has headroom')), state.logs.some((l) => l.includes('already retried'))], [true, true]);
  const fresh = await fire('RATE_LIMIT', 5, 2, { message: '429: model_busy', providerRetryAfterMs: 1000 });
  expect('pool retry: new step gets its own single pool retry', [fresh, state.rotated.length, current.row.provider], [{ kind: 'retry' }, 1, 'p1']);
}

reset();
state.headroom = true;
state.verdict = 'rotate';
{
  const got = await fire('RATE_LIMIT', 6, 1, { message: '429: [wb-cn-cooldown] 本地已暂停发送，未向上游重试。', providerRetryAfterMs: 80529000 });
  expect('local pool cooldown never spends a pool retry: rotates immediately', [got, state.rotated.length, current.row.provider, api.poolRetried.size], [{ kind: 'retry' }, 1, 'p1', 0]);
}

reset();
state.headroom = false;
{
  const got = await fire('RATE_LIMIT', 7, 1, { message: '429: model_busy' });
  expect('no pool headroom: rotates directly', [got, state.rotated.length, state.swaps.length], [{ kind: 'retry' }, 1, 1]);
  expect('no pool headroom: rotated from p0 to p1', current.row.provider, 'p1');
}

// ── budget / candidate / capture failures ───────────────────────────────────
reset();
state.budget = false;
{
  const got = await fire('RATE_LIMIT', 8, 1);
  expect('cycle budget exhausted: undefined, no rotation, stop recorded, next once', [got, state.rotated.length, state.stops.length, state.nextCalls], [undefined, 0, 1, 1]);
  expect('budget stop: marked handled with the failure, reason mentions limit', [state.marks.length, state.marks[0].code, /轮次上限已用尽/.test(state.stops[0].reason)], [1, 'RATE_LIMIT', true]);
  expect('budget stop: cleared stale stop first', state.cleared, 1);
}

reset();
state.rotateResult = 'fail';
{
  const got = await fire('RATE_LIMIT', 9, 1);
  expect('no installable candidate: undefined, no switch, stop with reason', [got, state.switches, state.stops.length, state.stops[0].reason.includes('已无可用候选')], [undefined, 0, 1, true]);
  expect('no candidate: marked handled', [state.marks.length, state.nextCalls], [1, 1]);
}

reset();
state.swap = false;
{
  const got = await fire('RATE_LIMIT', 10, 1);
  expect('missing step capture: durable rotation still recorded, failure surfaced', [got, state.rotated.length, state.switches, current.row.provider, state.marks.length], [undefined, 1, 1, 'p1', 1]);
  expect('missing step capture: warns about surfacing', state.logs.some((l) => l.includes('no step-scoped selection capture')), true);
}

reset();
{
  const got = await fire('RATE_LIMIT', 11, 2, {}, { route: { provider: 'p2', model: 'm2' } });
  expect('rotation from p2: rotates to next in order p3, returns retry, next once', [got, state.rotated, state.swaps[0].selection.provider, state.nextCalls], [{ kind: 'retry' }, [2], 'p3', 1]);
}

// ── small order list / early stop clearing ──────────────────────────────────
{
  const saved = config.order.slice();
  config.order.length = 0;
  reset();
  const got0 = await fire('RATE_LIMIT', 12, 1);
  expect('empty rotation order: delegates decision (undefined) without rotating', [got0, state.rotated.length, state.nextCalls], [undefined, 0, 1]);
  config.order.push(saved[0]);
  reset();
  const got1 = await fire('RATE_LIMIT', 12, 1);
  expect('single-entry rotation order: no rotation attempted', [got1, state.rotated.length, state.nextCalls], [undefined, 0, 1]);
  config.order.length = 0;
  config.order.push(...saved);
}

if (failures.length > 0) {
  console.error(`FAILED ${failures.length} / ${passed + failures.length}`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`PASSED ${passed} assertions (request-finish recovery)`);
