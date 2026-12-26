/**
 * Regression tests for the v0.17.0 same-route retry governor: bounded
 * delegation to the retry policy, early rotation, cooldown shortcut.
 * Runs the REAL registerRetryGovernor / rotateWithoutRetry / allowance code.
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
  let inStr = false, quote = '';
  for (let j = source.indexOf('=', start); j < source.length; j += 1) {
    const ch = source[j];
    if (inStr) { if (ch === quote && source[j - 1] !== '\\') inStr = false; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = true; quote = ch; continue; }
    if (ch === ';') return source.slice(start, j + 1);
  }
  throw new Error(`unterminated const ${name}`);
}
function lineConst(name) {
  const m = new RegExp(`^const ${name} = .*$`, 'm').exec(source);
  if (m === null) throw new Error(`const ${name} not found`);
  return m[0];
}

const config = { order: [], maxCycles: 3, cycleWindowMs: 1800000 };
config.order.push({ provider: 'p0', model: 'm0' }, { provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' });
const state = {
  verdict: 'retry', enabled: true, budget: true, rotateResult: 'ok', swap: true,
  nextCalls: 0, nextValue: 'NEXT', rotated: [], stops: [], switches: 0, cleared: 0, marks: [], logs: [],
};
const current = { row: { provider: 'p0', model: 'm0' } };

const driver = new Function(
  'config', 'state', 'current', 'FAILURE_IGNORE', 'classifyFailure', 'sessionEnabledFor', 'durableSelection',
  'findInOrder', 'cycleBudgetAvailable', 'recordStop', 'markRecoveryHandled', 'rotateToNext', 'blockedRoutesOf',
  'recordSwitch', 'clearStop', 'applyStepRouteSwap', 'ctx',
  `
  ${lineConst('retryGovernorBySession')}
  ${lineConst('RETRY_GOVERNOR_DEFAULT_RETRIES')}
  ${extractConst('SAME_ROUTE_RETRIES_BY_CODE')}
  ${extract('sameRouteRetryAllowance')}
  ${extract('rotateWithoutRetry')}
  ${extract('registerRetryGovernor')}
  return { registerRetryGovernor, sameRouteRetryAllowance, retryGovernorBySession };
`,
);

const ctx = {
  logger: { warn: (m) => state.logs.push(String(m)) },
  on(name, handler, options) {
    ctx.handlers.push({ name, handler, options });
  },
  handlers: [],
};
const api = driver(
  config, state, current,
  'ignore',
  (failure) => {
    const code = failure?.code;
    if (code === 'ABORTED') return 'ignore';
    if (code === 'INVALID_REQUEST') return 'rotate';
    return state.verdict;
  },
  () => state.enabled,
  () => current.row,
  (sel) => config.order.findIndex((r) => r.provider === sel.provider && r.model === sel.model),
  () => state.budget,
  (sessionId, reason, turn) => state.stops.push({ reason, turn }),
  (sessionId, turn, step, failure) => state.marks.push({ turn, step, code: failure?.code }),
  async (c, agent, index, skip) => {
    state.rotated.push(index);
    if (state.rotateResult === 'fail') return undefined;
    state.rotateCount = (state.rotateCount ?? 0) + 1;
    const nextRow = config.order[(index + 1) % config.order.length];
    current.row = nextRow;
    return { row: nextRow, selection: nextRow };
  },
  () => new Set(),
  () => { state.switches += 1; },
  () => { state.cleared += 1; },
  () => state.swap,
  ctx,
);
api.registerRetryGovernor(ctx);

let passed = 0;
const failures = [];
function expect(label, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) passed += 1;
  else failures.push(`${label}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
}
function reset() {
  current.row = { provider: 'p0', model: 'm0' };
  Object.assign(state, { budget: true, rotateResult: 'ok', swap: true, nextCalls: 0, nextValue: 'NEXT', rotated: [], stops: [], switches: 0, cleared: 0, marks: [], logs: [], verdict: 'retry' });
  api.retryGovernorBySession.clear();
}
const reg = ctx.handlers[0];
const failure = (code, extra = {}) => ({ code, message: extra.message ?? `${code} boom`, ...extra });
async function fire(code, turn, step, extra = {}, route) {
  if (route) current.row = route;
  const next = async () => { state.nextCalls += 1; return state.nextValue; };
  return reg.handler({ agent: { id: 's1' }, turn, step, failure: failure(code, extra) }, next);
}

expect('registered prepended on agent/request-error', [reg.name, reg.options?.prepend], ['agent/request-error', true]);

// TIMEOUT: one delegated retry, then early rotation in the same step
reset();
expect('timeout #1 delegates to retry policy', await fire('TIMEOUT', 5, 1), 'NEXT');
expect('timeout #1 next called once', [state.nextCalls, state.rotated.length], [1, 0]);
expect('timeout #2 cuts retries and rotates (retry decision)', await fire('TIMEOUT', 5, 1), { kind: 'retry' });
expect('timeout #2 bypassed retry policy, rotated once from current index', [state.nextCalls, state.rotated, current.row.provider, state.switches], [1, [0], 'p1', 1]);
expect('timeout #2 marked handled so emit channel skips', [state.marks.length, state.marks[0].code], [1, 'TIMEOUT']);
expect('timeout on the NEW route gets a fresh budget', await fire('TIMEOUT', 5, 1), 'NEXT');
expect('fresh route delegated again', [state.nextCalls, state.rotated.length], [2, 1]);

// SERVER: two delegated retries, rotation on the third failure
reset();
state.verdict = 'retry';
expect('server #1 delegates', await fire('SERVER', 6, 2), 'NEXT');
expect('server #2 delegates', await fire('SERVER', 6, 2), 'NEXT');
expect('server #3 rotates', await fire('SERVER', 6, 2), { kind: 'retry' });
expect('server delegated twice then rotated once', [state.nextCalls, state.rotated.length, state.switches], [2, 1, 1]);

// RATE_LIMIT (model-side rotate verdict): retry policy still gets two tries first
reset();
failureDefault: {
  expect('rate limit #1 delegates', await fire('RATE_LIMIT', 7, 1), 'NEXT');
  expect('rate limit #2 delegates', await fire('RATE_LIMIT', 7, 1), 'NEXT');
  expect('rate limit #3 rotates', await fire('RATE_LIMIT', 7, 1), { kind: 'retry' });
  expect('rate limit delegated twice then rotated', [state.nextCalls, state.rotated.length], [2, 1]);
}

// Local cooldown with long retry-after: no delegation at all
reset();
const paused = await fire('RATE_LIMIT', 8, 1, { message: '429: [wb-cn-cooldown] 本地已暂停发送，未向上游重试。', providerRetryAfterMs: 24859000 });
expect('long local cooldown rotates immediately', [paused, state.nextCalls, state.rotated.length], [{ kind: 'retry' }, 0, 1]);

// Different failure code on the same route is counted separately
reset();
await fire('TIMEOUT', 9, 1);
expect('switching code resets count (SERVER #1 delegates)', await fire('SERVER', 9, 1), 'NEXT');
expect('SERVER still has its own second retry', await fire('SERVER', 9, 1), 'NEXT');
expect('SERVER third failure rotates', await fire('SERVER', 9, 1), { kind: 'retry' });

// Fresh step resets budget
reset();
await fire('TIMEOUT', 10, 1);
await fire('TIMEOUT', 10, 1);
expect('new step gets fresh TIMEOUT allowance', await fire('TIMEOUT', 10, 2), 'NEXT');

// Ignored failures never rotate or consume budget
reset();
state.verdict = 'ignore';
for (let i = 0; i < 4; i += 1) await fire('ABORTED', 11, 1);
expect('ignored failures always delegate', [state.nextCalls, state.rotated.length], [4, 0]);

// No capture for in-place swap → rotate durable but surface (undefined)
reset();
await fire('TIMEOUT', 12, 1);
state.swap = false;
expect('missing swap capture returns undefined', await fire('TIMEOUT', 12, 1), undefined);
expect('durable rotation still happened', [state.rotated.length, state.switches, current.row.provider], [1, 1, 'p1']);

// Exhausted cycle budget: stop recorded, no rotation
reset();
state.budget = false;
await fire('TIMEOUT', 13, 1); // first failure still delegates one retry
expect('budget exhausted returns undefined', await fire('TIMEOUT', 13, 1), undefined);
expect('budget exhausted records stop, no rotation', [state.stops.length, state.rotated.length], [1, 0]);

// No installable candidate: stop recorded
reset();
await fire('TIMEOUT', 14, 1);
state.rotateResult = 'fail';
expect('no candidate returns undefined', await fire('TIMEOUT', 14, 1), undefined);
expect('no candidate records stop', [state.stops.length, state.stops[0].reason.includes('已无可用候选')], [1, true]);

// Disabled session: always delegates
reset();
state.enabled = false;
await fire('TIMEOUT', 15, 1);
expect('disabled session delegates every time', [state.nextCalls, state.rotated.length], [1, 0]);

if (failures.length > 0) {
  console.error(`FAILED ${failures.length} / ${passed + failures.length}`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`PASSED ${passed} assertions (retry governor)`);
