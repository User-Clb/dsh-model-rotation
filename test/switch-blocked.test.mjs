/**
 * Regression tests for the "switch blocked by pre-step compaction" handling.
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

const piece = (name) => extract(name);

const driver = new Function(
  'config',
  'applySelection',
  'ctx',
  `return (async () => {
  ${source.slice(source.indexOf('const blockedRoutes = new Map();'), source.indexOf('const BLOCKED_ROUTE_TTL_MS = 30 * 60 * 1000;') + 'const BLOCKED_ROUTE_TTL_MS = 30 * 60 * 1000;'.length)}
  ${piece('routeKeyOf')}
  ${piece('parseSwitchBlockedTarget')}
  ${piece('isSwitchBlockedFailure')}
  ${piece('recordBlockedRoute')}
  ${piece('blockedRoutesOf')}
  ${piece('rotateToNext')}
  return { routeKeyOf, parseSwitchBlockedTarget, isSwitchBlockedFailure, recordBlockedRoute, blockedRoutesOf, rotateToNext, blockedRoutes, BLOCKED_ROUTE_TTL_MS };
  })();`,
);

let order = [];
let installs = [];
const applySelection = async (ctx, agent, row) => {
  if (row.fail === true) throw new Error('install failed');
  installs.push(`${row.provider}/${row.model}`);
  return { provider: row.provider, model: row.model };
};
const config = { order };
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

// ── 2. failure classification ───────────────────────────────────────────────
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

// ── 4. rotateToNext honours the skip set ────────────────────────────────────
order.length = 0;
order.push({ provider: 'p0', model: 'm0' }, { provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' });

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

order.length = 0;
order.push({ provider: 'p0', model: 'm0' }, { provider: 'px', model: 'mx', fail: true }, { provider: 'p2', model: 'm2' });
installs = [];
out = await api.rotateToNext(ctx, {}, 0);
expect('rotate: install failure falls through to the next row', out.row.provider + '/' + out.row.model, 'p2/m2');

order.length = 0;
order.push({ provider: 'p0', model: 'm0' });
out = await api.rotateToNext(ctx, {}, 0);
expect('rotate: single-entry list has nowhere to go', out, undefined);

// ── report ──────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`FAILED ${failures.length} / ${passed + failures.length}`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`PASSED ${passed} assertions (switch-blocked)`);
