/**
 * Regression tests for the v0.17 compatibility layers:
 *  - resolveModelInfo fallback contextWindow for metadata-less adapters
 *  - compaction summary-stream fallback when the summariser route is dead
 *  - context-fallback route ordering
 * Runs the REAL functions extracted from index.js.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, '..', 'index.js'), 'utf8');

function extract(name) {
  const re = new RegExp(`(async\\s+)?function\\s*\\*?\\s*${name}\\(`);
  const m = re.exec(source);
  if (m === null) throw new Error(`function ${name} not found in index.js`);
  const start = m.index;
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
function extractConstLine(name) {
  const m = new RegExp(`^const ${name} = .*;$`, 'm').exec(source);
  if (m === null) throw new Error(`const ${name} not found`);
  return m[0];
}

const config = { order: [] };
const driver = new Function('config', `
  ${extractConstLine('FALLBACK_CONTEXT_WINDOW')}
  ${extractConstLine('SUMMARIZER_MAX_FALLBACKS')}
  ${extract('routeKeyOf')}
  ${extract('findInOrder')}
  ${extract('installModelInfoFallback')}
  ${extract('summarizerFailureText')}
  ${extract('isSummarizerAttemptFailure')}
  ${extract('summarizerFallbackRoutes')}
  ${extract('compactionStreamWithFallback')}
  ${extract('installCompactionResilience')}
  return { FALLBACK_CONTEXT_WINDOW, SUMMARIZER_MAX_FALLBACKS, installModelInfoFallback, summarizerFailureText, isSummarizerAttemptFailure, summarizerFallbackRoutes, compactionStreamWithFallback, installCompactionResilience };
`);
const api = driver(config);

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

const noLog = { warn: () => {} };

// ── 1. resolveModelInfo fallback ────────────────────────────────────────────
{
  let calls = 0;
  const llm = {
    async resolveModelInfo(provider, model) {
      calls += 1;
      if (model === 'no-meta') return { provider, id: model, name: model, defaultMaxTokens: 8192 };
      return { provider, id: model, name: model, context: { contextWindow: 200000 }, defaultMaxTokens: 4096 };
    },
  };
  const ctx = { llm, logger: noLog };
  api.installModelInfoFallback(ctx);
  const a = await llm.resolveModelInfo('orcaterm', 'no-meta');
  expect('fallback: missing context gets the fallback window', a.context, { contextWindow: api.FALLBACK_CONTEXT_WINDOW });
  expect('fallback: defaultMaxTokens and identity survive', [a.provider, a.id, a.defaultMaxTokens], ['orcaterm', 'no-meta', 8192]);
  const b = await llm.resolveModelInfo('nvapi', 'has-meta');
  expect('fallback: declared context is untouched', b.context, { contextWindow: 200000 });
  expect('fallback: original function called once per lookup', calls, 2);
  api.installModelInfoFallback(ctx);
  await llm.resolveModelInfo('nvapi', 'has-meta');
  expect('fallback: installing twice does not double-wrap', calls, 3);
}

// ── 2. summarizer failure classification ────────────────────────────────────
{
  ok('classify: 429 cooldown is retryable', api.isSummarizerAttemptFailure(api.summarizerFailureText({ code: 'RATE_LIMIT', message: '429 [wb-cn-cooldown] 本地已暂停发送，未向上游重试' })));
  ok('classify: free usage limit is retryable', api.isSummarizerAttemptFailure('Free usage limit reached. Free models work in OpenCode'));
  ok('classify: local lane shut is retryable', api.isSummarizerAttemptFailure('our free model is holding this lane shut locally: a quota 429 recorded at ...'));
  ok('classify: missing configured model is retryable', api.isSummarizerAttemptFailure('pi-ai provider "workbuddy-global" has no configured model "deepseek-v4.1-flash"'));
  ok('classify: ABORTED is not retried', !api.isSummarizerAttemptFailure('ABORTED user cancelled'));
  ok('classify: corrupt tool-pairing is not a summariser-route failure', !api.isSummarizerAttemptFailure('tool-pairing balance: tool/result at surface seq 2132 has no matching tool-call (corrupt surface)'));
  ok('classify: summary-not-smaller is not a route failure', !api.isSummarizerAttemptFailure('summary is not smaller than the shadowed content (2196 estimated framed tokens >= 2196)'));
  expect('text: code and message joined', api.summarizerFailureText({ code: 'QUOTA', message: '跑了' }), 'QUOTA 跑了');
}

// ── 3. fallback route ordering ──────────────────────────────────────────────
{
  config.order.length = 0;
  config.order.push(
    { provider: 'p0', model: 'm0' }, { provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' },
    { provider: 'p3', model: 'm3' }, { provider: 'p4', model: 'm4' },
  );
  let current = { provider: 'p2', model: 'm2' };
  const ctx = { agents: { get: () => ({ model: { current: () => current } }) }, logger: noLog };
  const options = { provider: 'p0', model: 'm0', sessionId: 's1' };
  expect(
    'routes: destination first, then rotation order from there, capped',
    api.summarizerFallbackRoutes(ctx, options).map((r) => `${r.provider}/${r.model}`),
    ['p2/m2', 'p3/m3', 'p4/m4', 'p1/m1'],
  );
  current = { provider: 'p0', model: 'm0' };
  expect(
    'routes: summariser equals current → start after it',
    api.summarizerFallbackRoutes(ctx, options).map((r) => `${r.provider}/${r.model}`),
    ['p1/m1', 'p2/m2', 'p3/m3', 'p4/m4'],
  );
  current = { provider: 'foreign', model: 'fm' };
  expect(
    'routes: destination outside the rotation list is still first, then list head',
    api.summarizerFallbackRoutes(ctx, options).map((r) => `${r.provider}/${r.model}`),
    ['foreign/fm', 'p1/m1', 'p2/m2', 'p3/m3'],
  );
  expect('routes: no agent → list order only', api.summarizerFallbackRoutes({ logger: noLog }, options).map((r) => `${r.provider}/${r.model}`), ['p1/m1', 'p2/m2', 'p3/m3', 'p4/m4']);
}

// ── 4. summary stream fallback ──────────────────────────────────────────────
function makeStream(behaviour) {
  const calls = [];
  async function* originalStream(options) {
    calls.push(options);
    const plan = behaviour(options.provider, options.model, calls.length);
    for (const chunk of plan) {
      if (chunk && chunk.__throw) throw new Error(chunk.__throw);
      yield chunk;
    }
  }
  return { originalStream, calls };
}
{
  // dead answered route first, destination healthy
  const { originalStream, calls } = makeStream((provider) => provider === 'p0'
    ? [{ type: 'text', text: 'partial' }, { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 cooldown' } } }]
    : [{ type: 'text', text: 'SUMMARY' }, { type: 'finish', reason: { kind: 'stop' } }]);
  config.order.length = 0;
  config.order.push({ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' });
  const agent = { model: { current: () => ({ provider: 'p1', model: 'm1' }) } };
  const ctx = { agents: { get: () => agent }, logger: noLog };
  const signal = new AbortController().signal;
  const options = { provider: 'p0', model: 'm0', messages: [{ role: 'user' }], tools: ['t'], maxTokens: 1600, sessionId: 's1', purpose: 'compaction', signal };
  const out = [];
  for await (const chunk of api.compactionStreamWithFallback(ctx, originalStream, options)) out.push(chunk);
  expect('stream: destination summary replayed', out.map((c) => c.text ?? c.type), ['SUMMARY', 'finish']);
  expect('stream: dead route then destination', calls.map((c) => c.provider), ['p0', 'p1']);
  expect('stream: transcript and controls carried over', [calls[1].messages, calls[1].tools, calls[1].maxTokens, calls[1].sessionId, calls[1].purpose, calls[1].signal === signal], [options.messages, options.tools, 1600, 's1', 'compaction', true]);
}
{
  // every candidate fails → first attempt's terminal failure is replayed
  const { originalStream, calls } = makeStream((provider) => [
    { type: 'text', text: `partial-${provider}` },
    { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: `${provider} 429 quota` } } },
  ]);
  config.order.length = 0;
  for (let i = 1; i <= 8; i += 1) config.order.push({ provider: `p${i}`, model: 'm' });
  const ctx = { agents: { get: () => ({ model: { current: () => ({ provider: 'p1', model: 'm' }) } }) }, logger: noLog };
  const out = [];
  for await (const chunk of api.compactionStreamWithFallback(ctx, originalStream, { provider: 'p0', model: 'm0', purpose: 'compaction', sessionId: 's1' })) out.push(chunk);
  expect('stream: bounded attempts (1 original + cap fallbacks)', calls.length, 1 + api.SUMMARIZER_MAX_FALLBACKS);
  expect('stream: original failure replayed last', [out[0].text, out.at(-1).reason.failure.message], ['partial-p0', 'p0 429 quota']);
  expect('stream: candidates never repeated', new Set(calls.map((c) => c.provider)).size, calls.length);
}
{
  // non-retryable failure: no fallback attempted
  const { originalStream, calls } = makeStream(() => [
    { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'tool-pairing balance corrupt surface' } } },
  ]);
  const ctx = { agents: { get: () => undefined }, logger: noLog };
  const out = [];
  for await (const chunk of api.compactionStreamWithFallback(ctx, originalStream, { provider: 'p0', model: 'm0', purpose: 'compaction' })) out.push(chunk);
  expect('stream: corruption failure not retried on another summariser', calls.length, 1);
  expect('stream: original chunk yielded', out[0].reason.failure.message, 'tool-pairing balance corrupt surface');
}
{
  // thrown first attempt (no chunk) → still falls back
  const { originalStream, calls } = makeStream((provider) => provider === 'p0'
    ? [{ __throw: 'connect ECONNRESET during summarisation' }]
    : [{ type: 'text', text: 'OK' }, { type: 'finish', reason: { kind: 'stop' } }]);
  config.order.length = 0;
  config.order.push({ provider: 'p1', model: 'm1' });
  const ctx = { agents: { get: () => undefined }, logger: noLog };
  const out = [];
  for await (const chunk of api.compactionStreamWithFallback(ctx, originalStream, { provider: 'p0', model: 'm0', purpose: 'compaction' })) out.push(chunk);
  expect('stream: thrown route failure falls back', out.map((c) => c.text ?? c.type), ['OK', 'finish']);
  expect('stream: thrown attempt called twice', calls.length, 2);
}
{
  // aborted first stream → no fallback
  const { originalStream, calls } = makeStream(() => [{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'user cancelled' } } }]);
  const ctx = { agents: { get: () => undefined }, logger: noLog };
  const out = [];
  for await (const chunk of api.compactionStreamWithFallback(ctx, originalStream, { provider: 'p0', model: 'm0', purpose: 'compaction' })) out.push(chunk);
  expect('stream: aborted is replayed untouched, no fallback', [calls.length, out[0].reason.kind], [1, 'aborted']);
}

// ── 5. installation only affects compaction purpose ─────────────────────────
{
  const passedThrough = { marker: 'plain-stream' };
  let calls = 0;
  const llm = {
    stream(options) {
      calls += 1;
      if (options.purpose === 'compaction') {
        return (async function* () {
          if (options.provider === 'p0') {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 cooldown' } } };
          } else {
            yield { type: 'text', text: 'OK' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          }
        })();
      }
      return passedThrough;
    },
  };
  config.order.length = 0;
  config.order.push({ provider: 'p1', model: 'm1' });
  const ctx = { llm, logger: noLog };
  api.installCompactionResilience(ctx);
  expect('install: non-compaction calls pass straight through', llm.stream({ purpose: 'agent' }), passedThrough);
  const out = [];
  for await (const chunk of llm.stream({ provider: 'p0', model: 'm0', purpose: 'compaction' })) out.push(chunk);
  expect('install: compaction stream falls back', out.at(-1).reason.kind, 'stop');
  expect('install: original called for both routes', calls, 3);
  api.installCompactionResilience(ctx);
  for await (const _chunk of llm.stream({ provider: 'p0', model: 'm0', purpose: 'compaction' })) { /* drain */ }
  expect('install: installing twice does not double-wrap', calls, 5);
}

if (failures.length > 0) {
  console.error(`FAILED ${failures.length} / ${passed + failures.length}`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`PASSED ${passed} assertions (compaction resilience + context fallback)`);
