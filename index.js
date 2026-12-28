/**
 * dsh-model-rotation — model rotation fallback after the retry budget is spent.
 *
 * Host half (v0.19.0, DSH 0.4.0-rc.1):
 *   - listens on the `agent/request-finish` waterfall (0.4.0-rc.1 removed the
 *     old `agent/request-error` event that v0.17.x used; a listener on the old
 *     name is simply never called any more).
 *   - registered with { prepend: true } so it is the OUTERMOST listener: the
 *     built-in dsh-llm-retry is a plain push, and workbuddy's cascade listener
 *     (prepended at plugin load) returns without calling next() on its own
 *     [wb-cn-cooldown] failures when autoWaitForReset is off. Sitting inside
 *     either of them would lose the failure silently.
 *   - being outermost still means the retry mechanism goes FIRST: we
 *     immediately delegate with one `await next()` and pass a downstream
 *     `{ kind: 'retry' }` straight through untouched. dsh-llm-retry reads the
 *     retryPolicy configured by dsh-retry-policy (20 attempts / 10 s) and
 *     answers { kind: 'retry' } while its budget lasts; it answers undefined
 *     when the budget is spent, the code is not retryable, or the provider's
 *     retry-after exceeds maxDelayMs (its normal-mode zero-retry rule).
 *   - only that downstream `undefined` escalates: one optional WorkBuddy
 *     account-pool retry (never for a local [wb-cn-cooldown] pause), then model
 *     rotation through the configured order. A rotation persists the new
 *     route via agent.model.select(), mutates the step-frozen selection object
 *     in place (captured from agent/pre-step) and returns { kind: 'retry' }, so
 *     the kernel re-prepares and re-runs the SAME step on the new model. An
 *     exhausted cycle budget or no installable candidate records a visible
 *     stop and surfaces the failure instead.
 *   - the v0.17.1 "same-route retry governor" was REMOVED: it cut the retry
 *     budget short before the retry mechanism had finished. Retry policy alone
 *     decides how long a route is retried; rotation only acts after it declines.
 *   - listens on `agent/error` (emit) as a fallback for failures that never
 *     reach the waterfall: adapter preflight rejections (account quota,
 *     sign-in, bad request) and pre-step compaction refusals. An emit carries
 *     no recovery decision, so the lost turn cannot be retried there; the
 *     durable selection is rotated and the failed turn is re-dispatched
 *     (bounded); v0.18.1 only rotated the durable route for the next request. A short
 *     per-session dedupe prevents the same failure from being rotated twice.
 *   - v0.18.1 failure coverage: EVERY runtime failure that reaches the
 *     waterfall is rotated once the retry mechanism declines. The classifier
 *     no longer falls back to "ignore" on unknown codes/wording — its default
 *     for a failure object is ROTATE; only user cancellation, kernel
 *     invariants and structural "not a request failure" codes stay ignored.
 *     PI_AI_ERROR (pi-ai's catch-all for upstream refusal bodies, terminal
 *     pending/deferred states, ...), STREAM_CLOSED, MALFORMED_RESPONSE,
 *     INVALID_TOOL_ARGUMENTS, CONTENT_REFUSED and the quota/auth/model-route
 *     codes are recognised explicitly. Upstream refusal / moderation text is
 *     no longer treated as "user intent": those failures rotate like any other
 *     model-side outage. Same-route retries still come first — dsh-retry-policy
 *     v0.4.0 defaults to the full runtime code list, so dsh-llm-retry answers
 *     { kind: 'retry' } for 20 attempts before this plugin is asked.
 *   - compaction switch refusals ("Cannot switch to X/Y: context compaction
 *     failed: ..."): destinations whose own window cannot hold the history
 *     are remembered as blocked for the session (30 min TTL) so rotation
 *     steps over them; failures of the summariser route do not block the
 *     destination.
 *   - compatibility layers on ctx.llm (no other plugin / kernel edits):
 *       * resolveModelInfo fallback contextWindow for adapters that declare
 *         no context metadata (e.g. orcaterm-model-proxy): makes switching TO
 *         such a model priceable and switchable again;
 *       * ctx.llm.stream wrapper for purpose === "compaction": when the
 *         summariser route (normally the route that last answered) fails with
 *         rate limit / quota / cooldown / missing model, the summary call is
 *         retried on the current selection (the switch destination) and then
 *         on the rotation list. Bidirectional switches keep working after the
 *         previous model goes on cooldown.
 *   - reasoning-effort hygiene in `agent/pre-step`: an unsupported stored
 *     effort is corrected in place before the step freezes it.
 *   - exposes get/set/reset/pickNative over a plugin RPC route for the
 *     composer control; the composer seat reflects rotated models because
 *     every switch goes through agent.model.select() (durable
 *     `model/selection`, the same event the /model picker writes).
 *
 * Rotation guard: each switch appends to a ring of timestamps per session.
 * Once `maxCycles` complete cycles (maxCycles × list length switches) have
 * happened inside `cycleWindowMs` (default 30 min) and failures persist, the
 * chain stops and records the reason; a new turn clears that terminal record.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export const name = 'dsh-model-rotation';
export const inject = ['llm', 'agents', 'sessionProjections', 'settings'];

const RPC_PATH = '/api/plugin-rpc/model-rotation';
const RPC_METHOD = 'plugin-rpc/model-rotation';
const CONFIG_FILE = path.join(
  process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'),
  'model-rotation.json',
);

/**
 * Failure codes the loop surfaces for model-request problems (kernel
 * LLM_FAILURE_CODES + adapter custom codes). v0.18.1: the pi-ai / stream /
 * refusal / quota / model-route codes are listed explicitly as well; together
 * with the default ROTATE verdict in classifyFailure this means an unlisted
 * code is never silently dropped either.
 */
const MODEL_SIDE_CODES = new Set([
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'PROTOCOL',
  'NETWORK',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
  'EMPTY_RESPONSE',
  'STREAM_CLOSED',
  'MALFORMED_RESPONSE',
  'INVALID_TOOL_ARGUMENTS',
  'PI_AI_ERROR',
  'CONTENT_REFUSED',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'QUOTA_EXCEEDED',
  'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'UNSUPPORTED_REASONING_EFFORT',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'INVALID_CONFIG',
  'INVALID_RESPONSE',
  'NO_ADAPTER',
  'MODEL_UNSUPPORTED',
  'UNKNOWN_MODEL',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  'MODEL_SWITCH_COMPACTION_FAILED',
  'UNKNOWN',
  // INVALID_REQUEST / CONTEXT_WINDOW_EXCEEDED are handled by explicit branches
  // in classifyFailure (both rotate).
]);

/**
 * Failure classes that deserve a SAME-ROUTE retry before any model switch.
 *
 * The user-facing contract is "有异常重试，重试超过次数下一个" — every anomaly
 * gets a bounded number of attempts on the CURRENT route first. These codes
 * are transient-by-nature (a proxy hiccup, a channel hiccup, a gateway that
 * answered 400 for a body it will accept on the next try), so retrying them
 * in place is cheaper and safer than burning a rotation slot.
 *
 * A request-shaping 400 is deliberately NOT here: a payload the provider
 * rejected will be rejected identically on the next try, so retrying it in
 * place only delays the switch. Such failures go straight to the next model.
 */
const SAME_ROUTE_RETRY_CODES = new Set([
  'TRANSPORT',
  'SERVER',
  'TIMEOUT',
  'PROTOCOL',
  'NETWORK',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
]);

/**
 * Message wording that marks a transient envelope worth a SAME-ROUTE retry.
 * Kept narrow on purpose: the patterns here must describe something that can
 * plausibly succeed on the next identical attempt.
 */
const SAME_ROUTE_RETRY_TEXT = [
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|ENOTFOUND/,
  /socket hang up/i,
  /connection (reset|refused|timed? ?out|closed)/i,
  /failed to (fetch|connect)/i,
  /network (error|failure)/i,
  /网络(请求)?失败/,
  /网络失败/,
  /代理连通/,
  /渠道网络/,
  /bad gateway/i,
  /service unavailable/i,
  /gateway timeout/i,
  /temporarily (unavailable|overloaded)/i,
  /server (is )?(busy|error|overloaded)/i,
  /internal server error/i,
];

/** Message wording that marks a model-side outage even under an odd code. */
const MODEL_SIDE_TEXT = [
  /429\b/,
  /\bsoft_rate\b/,
  /rate[_ -]?limit/i,
  /额度已用尽/,
  /额度不足/,
  /余额不足/,
  /配额/,
  /quota/i,
  /temporarily set aside/,
  /soonest returns in/i,
  // "upstream" ONLY with a failure noun — bare /upstream/i matched informational
  // envelopes that merely mention an upstream and rotated away working models.
  /上游(失败|异常|不可用|拒绝|故障|错误|超时)/,
  /upstream (error|failure|failed|unavailable|rejected|busy|overloaded|timeout)/i,
  /temporarily (unavailable|overloaded)/i,
  /no available channel/i,
  /无可用渠道/,
  /server (is )?(busy|error|overloaded)/i,
  /bad gateway/i,
  /service unavailable/i,
  /internal server error/i,
  /connection (reset|refused|timed? ?out)/i,
  /socket hang up/i,
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN/,
  /failed to (fetch|connect)/i,
  /empty response/i,
  /account (is )?(suspended|disabled|expired)/i,
  // Provider-envelope compatibility failures: the model (or its adapter route)
  // cannot serve THIS request shape — another model in the list usually can.
  /does not support reasoning effort/i,
  /unsupported (reasoning )?effort/i,
  /reasoning effort .* (is )?(not )?support/i,
  /does not support (tool|function|vision|image|json|structured)/i,
  // Context-window overruns surface under provider-specific envelopes
  // ("prompt is too long", 上游 11115, 上游拒绝超限请求) — a model with a
  // larger window in the rotation list can still serve the same turn.
  /prompt is too long/i,
  /prompt too long/i,
  /context length|context window|maximum context/i,
  /输入.*超过.*(上限|限制)/,
  /超过了模型上限/,
  /请求被上游拒绝/,
  /http 400.*上游|上游.*http 400/,
  // DNS / proxy / channel-network failures reported by channel wrappers.
  /ENOTFOUND/,
  /getaddrinfo/i,
  /网络请求失败/,
  /网络失败/,
  /代理连通/,
  /渠道网络/,
  // Account state and credentials. A disabled/banned/expired account cannot
  // serve the request from THIS route, but another provider (or another
  // account behind it) in the rotation list usually can — the same reason the
  // GUI reports "本轮运行失败账号已被禁用".
  /账号.{0,8}(已被?)?(禁用|封禁|停用|冻结|注销|锁定)/,
  /(已被?)?(禁用|封禁|冻结)的?账号/,
  /账号.{0,6}(异常|不可用|失效|过期|掉线|欠费)/,
  /(登录|登陆|凭据|凭证|令牌|授权|token|session).{0,8}(已)?(失效|过期|无效|被拒|被撤销|被吊销)/i,
  /(需要?|请)重新(登录|登陆|授权|认证)/,
  // preflight sign-in prompts thrown BEFORE dispatch (account adapter path)
  /请先(登录|登陆|授权|认证)/,
  /(登录|授权).{0,12}(并确认|后重试)/,
  /sign[ _]?in (to|required)/i,
  /未授权|无权限|无访问权限|鉴权失败|认证失败|授权失败|身份验证失败/,
  /(api[ _-]?key|密钥|key).{0,10}(无效|失效|错误|不合法|被拒)/i,
  /(invalid|expired|revoked|malformed).{0,16}(api[ _-]?key|token|credential|account|session)/i,
  /(account|user).{0,16}(has been |was |is )?(disabled|suspended|banned|blocked|locked|deactivated)/i,
  // bare "forbidden" is usually content-policy 403, not an outage: require 401/403 context
  /unauthori[sz]ed|permission denied|access denied|401|403.{0,20}(key|token|account|access|forbidden)/i,
  // Model/route availability: the route itself cannot serve any request.
  /模型.{0,6}(不可用|不存在|已下线|未找到|无权访问|已停用)/,
  /(model|deployment).{0,12}(not found|does not exist|unavailable|decommissioned|retired)/i,
  /(渠道|上游服务|服务|接口|响应).{0,4}(不可用|异常|故障|中断)/,
  /并发(限制|超限)|请求(过于|太)频繁|频率(限制|超限)|too many requests/i,
];

const DEFAULTS = Object.freeze({
  enabled: false,
  order: [],
  // One "round" = every model in the list has been tried once. Stop after
  // `maxCycles` complete cycles within `cycleWindowMs` (default: 3 rounds in
  // 30 minutes), meaning short-term all models are unavailable.
  maxCycles: 3,
  cycleWindowMs: 30 * 60 * 1000,
  catalog: [],
});

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** The durable switch record: provider/model pairs in rotation order. */
function normalizeOrder(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object') continue;
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
    const model = typeof entry.model === 'string' ? entry.model.trim() : '';
    if (provider.length === 0 || model.length === 0) continue;
    const key = `${provider}\u0000${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const row = { provider, model };
    if (typeof entry.reasoningEffort === 'string' && entry.reasoningEffort.trim().length > 0) {
      row.reasoningEffort = entry.reasoningEffort.trim();
    }
    out.push(row);
  }
  return out;
}

/** Display-only catalog snapshot (provider groups, names) for the composer UI. */
function normalizeCatalog(input) {
  if (!Array.isArray(input)) return [];
  const groups = [];
  for (const group of input) {
    if (group === null || typeof group !== 'object') continue;
    const id = typeof group.id === 'string' ? group.id.trim() : '';
    if (id.length === 0) continue;
    const models = Array.isArray(group.models)
      ? group.models
          .map((m) => (m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim().length > 0
            ? {
                id: m.id,
                name: typeof m.name === 'string' && m.name.trim().length > 0 ? m.name : m.id,
                ...(Array.isArray(m.badges) && m.badges.length > 0
                  ? { badges: m.badges.filter((b) => typeof b === 'string' && b.length > 0) }
                  : {}),
              }
            : null))
          .filter(Boolean)
      : [];
    groups.push({ id, name: typeof group.name === 'string' && group.name.trim().length > 0 ? group.name : id, models });
  }
  return groups;
}

/** Per-session enablement overrides: sessionId → true/false. */
function normalizeSessionOverrides(input) {
  if (input === null || typeof input !== 'object') return {};
  const out = {};
  for (const [sessionId, enabled] of Object.entries(input)) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) continue;
    if (typeof enabled === 'boolean') out[sessionId] = enabled;
  }
  return out;
}

function normalize(input = {}) {
  return {
    enabled: input.enabled === true,
    sessionOverrides: normalizeSessionOverrides(input.sessionOverrides),
    order: normalizeOrder(input.order),
    maxCycles: clampInt(input.maxCycles, 1, 20, DEFAULTS.maxCycles),
    cycleWindowMs: clampInt(input.cycleWindowMs, 60_000, 24 * 60 * 60 * 1000, DEFAULTS.cycleWindowMs),
    catalog: normalizeCatalog(input.catalog),
  };
}

function loadConfig() {
  try {
    if (!existsSync(CONFIG_FILE)) return { ...DEFAULTS };
    const raw = readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/u, '');
    return normalize(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

function persistConfig(next) {
  try {
    mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    const temporary = `${CONFIG_FILE}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temporary, serialized, 'utf8');
    try {
      renameSync(temporary, CONFIG_FILE);
    } catch {
      try {
        rmSync(CONFIG_FILE, { force: true });
      } catch {
        /* ignore */
      }
      try {
        renameSync(temporary, CONFIG_FILE);
      } catch {
        writeFileSync(CONFIG_FILE, serialized, 'utf8');
      }
    }
  } catch {
    /* configuration is best-effort; the in-memory value still applies */
  }
}

/** The live configuration read by every recovery decision. */
let config = loadConfig();

/**
 * Ring of switch timestamps per SESSION, one entry per rotation step. Sessions
 * have independent cycle budgets — one session exhausting its window must not
 * stop another session's rotation. Trimmed to keep memory flat.
 */
const switchLogs = new Map(); // sessionId → number[]

function sessionSwitchLog(sessionId) {
  let log = switchLogs.get(sessionId);
  if (log === undefined) {
    log = [];
    switchLogs.set(sessionId, log);
  }
  return log;
}

function resetSwitchLog(sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') {
    switchLogs.clear();
    return;
  }
  switchLogs.delete(sessionId);
}

/**
 * Whether one more full cycle is allowed FOR THIS SESSION. A full cycle =
 * `order.length` consecutive switches. We count completed cycles inside the
 * window; if the number of complete cycles already at or above `maxCycles`
 * within the window, stop rotating.
 */
function cycleBudgetAvailable(sessionId, orderLength) {
  if (orderLength <= 0) return false;
  const windowStart = Date.now() - config.cycleWindowMs;
  const recent = sessionSwitchLog(sessionId).filter((t) => t >= windowStart);
  const completedCycles = Math.floor(recent.length / orderLength);
  return completedCycles < config.maxCycles;
}

function recordSwitch(sessionId) {
  const now = Date.now();
  const log = sessionSwitchLog(sessionId);
  log.push(now);
  const keep = Math.max(config.order.length * (config.maxCycles + 1), 64);
  if (log.length > keep) switchLogs.set(sessionId, log.slice(-keep));
}

/**
 * Terminal state of the rotation chain for a session.
 *
 * The user contract ends with "超过设置轮次且还是失败异常则停止" — once the
 * cycle budget is spent and the failure persists, the chain must STOP, not
 * keep failing over. This record makes that stop explicit and observable:
 *  - `reason` : why it stopped, in the user's language;
 *  - `at`     : when it happened;
 *  - `turn`   : the turn it happened in.
 *
 * The stop is scoped to the CURRENT turn: a fresh user message starts a new
 * turn and the chain resumes, because "this window's models are all
 * unavailable" is a short-term condition, not a permanent one.
 */
const stopStates = new Map(); // sessionId → { reason, at, turn }

/** Read the terminal record of a session, if any. */
function stopStateOf(sessionId) {
  return stopStates.get(sessionId);
}

/** Record that the rotation chain stopped for this session/turn. */
function recordStop(sessionId, reason, turn) {
  stopStates.set(sessionId, { reason, at: Date.now(), turn });
}

/**
 * Clear the terminal record when a new turn starts (the chain may resume).
 */
function clearStop(sessionId, turn) {
  const state = stopStates.get(sessionId);
  if (state === undefined) return;
  if (turn === undefined || state.turn === undefined) return;
  if (Number(turn) > Number(state.turn)) stopStates.delete(sessionId);
}

/** Cycle count for display — per session when known, aggregate otherwise. */
function cycleCountFor(sessionId) {
  const windowStart = Date.now() - config.cycleWindowMs;
  const logs = sessionId !== undefined && sessionId !== null && sessionId !== ''
    ? [sessionSwitchLog(sessionId)]
    : [...switchLogs.values()];
  const recent = logs.reduce((sum, log) => sum + log.filter((t) => t >= windowStart).length, 0);
  return Math.floor(recent / Math.max(config.order.length, 1));
}

/**
 * Per-session enablement. The rotation list is shared, but whether rotation is
 * ON — and how far it has cycled — belongs to each conversation. Overrides
 * persist in the config file under `sessionOverrides`; absent entry falls
 * back to the global `enabled` (default off).
 */
function sessionEnabledFor(sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') return config.enabled;
  return config.sessionOverrides?.[sessionId] ?? config.enabled;
}

function setSessionEnabled(sessionId, enabled) {
  const overrides = { ...(config.sessionOverrides ?? {}) };
  if (typeof sessionId !== 'string' || sessionId.length === 0) return config;
  if (enabled === null || enabled === undefined) delete overrides[sessionId];
  else overrides[sessionId] = enabled === true;
  return { ...config, sessionOverrides: overrides };
}

/**
 * Read the latest durable selection for the agent — the composer's effective
 * route. Resolution order matches the session-controller's own selection
 * object: pending projection → lastUsed projection → folded request header →
 * deployment default. `stateOf` returns the raw projected state
 * {lastUsed, pending} (the wire view's `next` is derived only for the client
 * transport), so read pending ?? lastUsed here.
 */
function durableSelection(ctx, agent) {
  try {
    // Kernel 0.2.x: AgentModel.current() IS the canonical read (recorded
    // pending ?? lastUsed, else live route options). Prefer it over poking
    // the projection directly.
    const modelApi = agent.model;
    if (typeof modelApi?.current === 'function') {
      const current = modelApi.current();
      if (current !== undefined && current !== null && current.provider && current.model) return current;
    }
    const state = ctx.sessionProjections.stateOf(agent.session, 'modelSelection');
    const projected = state?.pending ?? state?.lastUsed;
    if (projected !== undefined && projected !== null) return projected;
    const header = agent.session.requestHeader?.();
    if (header?.config?.provider && header.config.model) {
      return {
        provider: header.config.provider,
        model: header.config.model,
        ...(header.config.reasoningEffort === undefined || header.adapterDefaults?.reasoningEffort === true
          ? {}
          : { reasoningEffort: header.config.reasoningEffort }),
      };
    }
    const defaultModel = ctx.get?.('agentDefaultModel');
    const selection = defaultModel?.currentSelection?.();
    return selection?.provider ? selection : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classify a model-request failure as worth rotating on. Codes route first
 * (never parse message text when a stable code exists); wording catches
 * provider-specific envelopes like 429 soft_rate bodies.
 */
/**
 * Kernel/internal invariant failures: a structural contract violation inside
 * the loop (frozen-route mismatch, a missing symbol, no route configured).
 * These are NEVER a model outage — rotating cannot fix them and only burns
 * the cycle budget re-throwing on the same broken route. Checked FIRST, before
 * any code or wording rule, so an invariant message that happens to name a
 * model or say "upstream" cannot accidentally trigger a rotation. Surfaced
 * (next()) so the user sees the real cause instead of a silent model shuffle.
 */
const INTERNAL_INVARIANT_TEXT = [
  /after step preparation fixed/i,
  /use agent\.model\.select\(\) before step preparation/i,
  /agent\/request proposed .* after step/i,
  /is not defined\b.*rotateToNext|rotateToNext is not defined/i,
  /has no provider\/model: set AgentOptions/i,
  /\bReferenceError\b|\bTypeError\b.*agent\/request|step outside running phase|pre-step outside running phase/,
];

function isInternalInvariant(failure) {
  if (failure === null || typeof failure !== 'object') return false;
  const text = typeof failure.message === 'string' ? failure.message : '';
  return INTERNAL_INVARIANT_TEXT.some((re) => re.test(text));
}

function isModelSideFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false;
  // Internal invariant errors are a distinct class: never model-side.
  if (isInternalInvariant(failure)) return false;
  const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : 'UNKNOWN';
  if (code === 'ABORTED') return false;
  if (code === 'IMAGE_OFFLOAD_REQUIRED') return false;
  // CONTEXT_WINDOW_EXCEEDED: compaction tries first (its listener precedes
  // this one), so reaching us means the prompt still does not fit. Rotate in
  // plain list order like any other failure — no capacity comparison. Provider
  // envelopes that wrap the same overflow in an odd code (workbuddy 11115 ->
  // code "client") arrive through the wording rules below.
  if (code === 'CONTEXT_WINDOW_EXCEEDED') return true;
  if (MODEL_SIDE_CODES.has(code)) {
    // QUOTA/ACCOUNT_QUOTA and AUTH are always model-side. TRANSPORT/SERVER/etc
    // route by code; UNKNOWN only counts when the wording agrees.
    if (code !== 'UNKNOWN') return true;
  }
  const text = typeof failure.message === 'string' ? failure.message : '';
  // A user cancellation is not a model outage, even when the envelope also
  // mentions an account or a model. (v0.18.1: upstream refusal / moderation
  // wording is NOT in this list any more — it is a failure like any other.)
  if (NOT_MODEL_SIDE_TEXT.some((re) => re.test(text))) return false;
  return MODEL_SIDE_TEXT.some((re) => re.test(text));
}

/**
 * The outcome class of one failure, in the order the user-facing contract
 * demands: "有异常重试，重试超过次数下一个，超过设置轮次且还是失败异常则停止".
 *
 *  - 'ignore'  : not an anomaly at all (user cancel, structural "not a request
 *                 failure" code like IMAGE_OFFLOAD_REQUIRED, kernel
 *                 invariant). Nothing is retried and no model is switched.
 *  - 'retry'   : transient envelope that deserves a bounded SAME-ROUTE retry
 *                 even when the retry plugin above declined.
 *  - 'rotate'  : the route itself is at fault — switch to the next model.
 *                 v0.18.1: this is the DEFAULT for any failure that is not
 *                 explicitly ignored; an unknown code or wording never stops
 *                 the chain on its own.
 */
const FAILURE_IGNORE = 'ignore';
const FAILURE_RETRY = 'retry';
const FAILURE_ROTATE = 'rotate';

/**
 * Classify a failure into ignore / retry / rotate.
 *
 * The precedence matters:
 *  1. kernel invariants and user cancellations never consume the budget;
 *  2. a request-shaping 400 ("请求有误") rotates immediately — the payload
 *     will be rejected identically, so retrying in place only wastes time;
 *  3. transient envelopes retry in place first;
 *  4. everything that is model-side rotates;
 *  5. anything else is still a failed request whose retry budget is spent →
 *     rotate (v0.18.1; previously returned 'ignore').
 */
function classifyFailure(failure) {
  if (failure === null || typeof failure !== 'object') return FAILURE_IGNORE;
  if (isInternalInvariant(failure)) return FAILURE_IGNORE;

  const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : 'UNKNOWN';
  if (code === 'ABORTED') return FAILURE_IGNORE;
  if (code === 'IMAGE_OFFLOAD_REQUIRED') return FAILURE_IGNORE;

  const text = typeof failure.message === 'string' ? failure.message : '';
  // Only a real user cancellation is left alone, even when the envelope also
  // mentions an account or a model. Upstream refusal / moderation text is a
  // failure to recover from like any other (v0.18.1).
  if (NOT_MODEL_SIDE_TEXT.some((re) => re.test(text))) return FAILURE_IGNORE;

  // Request-shaping rejections: the SAME body will fail again. Switching
  // models is the only useful move (a different adapter may accept it).
  if (code === 'INVALID_REQUEST') return FAILURE_ROTATE;
  if (/请求有误|请求无效|bad request/i.test(text)) return FAILURE_ROTATE;

  if (SAME_ROUTE_RETRY_CODES.has(code)) return FAILURE_RETRY;
  if (SAME_ROUTE_RETRY_TEXT.some((re) => re.test(text))) return FAILURE_RETRY;

  if (code === 'CONTEXT_WINDOW_EXCEEDED') return FAILURE_ROTATE;
  if (isModelSideFailure(failure)) return FAILURE_ROTATE;
  // v0.18.1: an unrecognised failure that still carries a failure object is
  // an anomaly the retry mechanism already declined — rotate instead of
  // surfacing it as if it were a deliberate stop.
  return FAILURE_ROTATE;
}

/**
 * Wording that must NOT rotate even though it mentions an account/model:
 * the user asked for the stop. These are checked BEFORE the account/model
 * rules so a legitimate cancellation never burns the cycle budget.
 * v0.18.1 removed the content-policy / moderation pattern: an upstream
 * refusal or safety-filter message is a failed request, not a user stop —
 * it rotates to the next model like any other model-side failure.
 */
const NOT_MODEL_SIDE_TEXT = [
  /用户(取消|中断|中止)/,
  /(取消|停止)了?(本轮|请求|生成)/,
  /you (cancelled|stopped|aborted)|request (was )?(cancelled|aborted)/i,
  /上下文(压缩|整理)中/,
];

function findInOrder(selection) {
  if (selection === null || typeof selection !== 'object') return -1;
  return config.order.findIndex(
    (row) => row.provider === selection.provider && row.model === selection.model,
  );
}


/**
 * Install one model selection through the kernel's official path
 * (agent.model.select(), 0.2.x): it appends the durable `model/selection`
 * event, which the projection folds and every later step preparation reads
 * back through model.current().
 *
 * History of why the switch must go through the official durable path, never
 * a raw append alone or an agent/request rewrite: (a) a raw append advanced
 * the projection but left the OLD kernel's controller-side picked stale, so
 * the next assembly reverted to the failed model ("rotated model doesn't
 * actually work"); (b) an agent/request provider/model rewrite violated the
 * 0.2.x per-step frozen-selection invariant and threw
 * "agent/request proposed X after step preparation fixed Y". select() is the
 * documented entry point and avoids both.
 *
 * NO liveness precheck here, by design: every candidate must go through the
 * complete failure-detection flow on its own — the official dsh-llm-retry
 * budget (all retries with exponential backoff up to the 10 s cap, 429 /
 * quota / rate-limit envelopes included) runs per provider BEFORE the failure
 * ever reaches this plugin, and only a budget-exhausted model-side failure
 * rotates onward. Catalog-based pre-skipping (the previous lenient check)
 * judged models without a single real request and skipped actually-working
 * ones; a candidate is now judged dead only by its own request outcome.
 *
 * The one silent adjustment: an unsupported stored reasoningEffort is degraded
 * to the adapter default when capabilities are resolvable — retrying an
 * effort-id mismatch is never a model outage.
 */
async function applySelection(ctx, agent, row) {
  let effort = row.reasoningEffort;
  if (effort !== undefined) {
    try {
      const info = await ctx.llm.resolveModelInfo(row.provider, row.model);
      const reasoning = info?.reasoning;
      // reasoning === undefined → the model takes no effort at all: the stored
      // effort cannot be honoured, so it is dropped rather than sent.
      if (reasoning === undefined) {
        effort = undefined;
      } else {
        const offered = Array.isArray(reasoning.efforts)
          ? reasoning.efforts.map((candidate) => candidate?.id).filter((id) => typeof id === 'string')
          : [];
        if (!offered.includes(effort)) {
          effort = typeof reasoning.defaultEffort === 'string' ? reasoning.defaultEffort : undefined;
        }
      }
    } catch {
      // Unknown capabilities — keep the stored effort; the request decides.
    }
  }
  const selection = {
    provider: row.provider,
    model: row.model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  };
  // Kernel 0.2.x contract: the official switch API is agent.model.select()
  // (AgentModel in @deepseek-ai/dsh-agent): it dedups against the recorded
  // selection and appends the same durable `model/selection` event. The
  // session-controller's selectForNextRequest/consumeSelection facade existed
  // only in the previous kernel and is GONE — calling it silently fell into
  // the append fallback while nothing updated the step-fixed route, and the
  // old agent/request pin then fought the kernel's new per-step frozen
  // selection invariant ("agent/request proposed X after step preparation
  // fixed Y; use agent.model.select() before step preparation"). Use the
  // documented entry point so the NEXT step prepares on the new route.
  if (typeof agent.model?.select === 'function') {
    agent.model.select(selection);
  } else {
    // Fallback (older kernel without AgentModel): the raw durable event.
    agent.session.append('model/selection', selection);
  }
  // The new route starts with a FULL retry budget: the official llm-retry
  // counter is keyed by [provider, policyKey], so a same-provider switch can
  // inherit the OLD model's exhausted count. We deliberately DO NOT reset it
  // by appending a synthetic llm/retry event: the replay validator for that
  // event type requires coordinates matching the currently open turn/step,
  // contiguous chain numbering, and a stable retryId — a fabricated retry:0
  // event passes the runtime projection (which does not check coordinates)
  // but corrupts the durable log so the WHOLE session history fails to load
  // (observed in the field: 41 poisoned records, session unopenable).
  // There is no legal event-driven budget reset under current kernel
  // semantics. The kernel's own step/start event zeroes the retry state at
  // the next step boundary, which is the correct (and only) reset path.
  return selection;
}

/**
 * Rotate to the next model in list order. No candidate filtering: every model
 * gets the full request + retry flow; a candidate that exhausts its own retry
 * budget rotates past on its next failure.
 */
async function rotateToNext(ctx, agent, currentIndex, skip) {
  const orderLength = config.order.length;
  let skipped = 0;
  for (let offset = 1; offset <= orderLength; offset += 1) {
    const row = config.order[(currentIndex + offset) % orderLength];
    const isSameRoute = currentIndex >= 0
      && row.provider === config.order[currentIndex].provider
      && row.model === config.order[currentIndex].model;
    if (isSameRoute) continue;
    // A route already proven unusable in this session (its switch was blocked
    // by compaction, or it has no declared context capacity) must not be
    // re-entered: retrying it reproduces the exact same failure and burns the
    // cycle budget without ever producing an answer.
    if (skip !== undefined && skip.has(`${row.provider}/\u0000/${row.model}`)) {
      skipped += 1;
      continue;
    }
    try {
      const selection = await applySelection(ctx, agent, row);
      return { row, selection };
    } catch (error) {
      ctx.logger?.warn?.(
        `[model-rotation] candidate ${row.provider}/${row.model} failed to install: ${String(error instanceof Error ? error.message : error).slice(0, 160)}`,
      );
    }
  }
  if (skipped > 0) {
    ctx.logger?.warn?.(`[model-rotation] ${skipped} candidate(s) skipped: their previous switch was blocked`);
  }
  return undefined;
}

/**
 * WorkBuddy account-pool cooperation.
 *
 * dsh-connect-workbuddy keeps a per-region ACCOUNT pool that fails a request
 * over to another account *inside its own adapter* — but only for kinds its
 * `isFailoverWorthy` accepts. Everything else (client, model_busy,
 * channel_reject, model_queue, gateway_auth) escapes the pool and reaches
 * this plugin as a plain model failure, so rotating the MODEL here would skip
 * the pool entirely: "pool enabled, yet one account failing jumps straight to
 * the next model".
 *
 * Before rotating a workbuddy route we therefore ask the pool whether it still
 * has an untried, usable member. If it does, the right recovery is an ACCOUNT
 * switch (the adapter's prepareAccount re-ranks before every request, so a
 * retry lands on a different account), not a model switch.
 *
 * The pool's preferences live in the workbuddy settings namespace:
 *   workbuddy.regions.<cn|global>.pool = { enabled, memberAccountIds, ... }
 * A missing settings service or an unreadable namespace degrades to "no pool",
 * i.e. rotation proceeds exactly as before.
 */
const WORKBUDDY_PROVIDER_PATTERN = /^workbuddy/i;

/**
 * Steps whose account-pool retry has already been spent ("turn:step").
 *
 * One retry per step is the contract: the adapter re-ranks accounts on every
 * request, so a single retry IS "try another account". Without this guard a
 * pool whose every member fails would retry forever and never reach the model
 * rotation that exists for exactly that case. Bounded per process; a fresh
 * process starts empty, which is correct (new turn, new budget).
 */
const poolRetried = new Set();

/**
 * Routes whose model SWITCH was rejected by pre-step context compaction
 * ("Cannot switch to <provider>/<model>: context compaction failed: ..."),
 * per session, with a timestamp so the memory expires.
 *
 * This is a distinct failure family from a model outage: the switch is refused
 * BEFORE any request is sent, because compaction could not run — either the
 * target adapter declares no contextWindow ("no context capacity"), or the
 * summarizer call landed on a route that is itself dead (rate-limited, or a
 * model removed from its provider's catalog). Rotating into the same target
 * again reproduces the identical refusal, which is what produced the repeated
 * MODEL_SWITCH_COMPACTION_FAILED loop observed in the field. Remembering the
 * refused target lets rotation step over it instead of hammering it.
 */
const blockedRoutes = new Map(); // sessionId -> Map<key, atMs>
const BLOCKED_ROUTE_TTL_MS = 30 * 60 * 1000;

/** "provider<NUL>model" key, matching the skip set used by rotateToNext. */
function routeKeyOf(provider, model) {
  return `${provider}/\u0000/${model}`;
}

/**
 * Read the refused target out of a MODEL_SWITCH_COMPACTION_FAILED message:
 * "Cannot switch to <provider>/<model>: context compaction failed: ...".
 * Returns undefined when the message does not name one.
 */
function parseSwitchBlockedTarget(failure) {
  const text = typeof failure?.message === 'string' ? failure.message : '';
  const match = /Cannot switch to ([^\s/]+)\/([^\s:，。]+)/.exec(text);
  if (match === null) return undefined;
  return { provider: match[1], model: match[2] };
}

/** Whether this failure is a switched-route refusal by compaction. */
function isSwitchBlockedFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false;
  const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : '';
  if (code === 'MODEL_SWITCH_COMPACTION_FAILED') return true;
  const text = typeof failure.message === 'string' ? failure.message : '';
  return /context compaction failed/i.test(text) && /Cannot switch to/i.test(text);
}

/** Record one refused target for a session, pruning expired entries. */
function recordBlockedRoute(sessionId, provider, model) {
  if (sessionId === undefined || provider === undefined || model === undefined) return;
  const now = Date.now();
  let routes = blockedRoutes.get(sessionId);
  if (routes === undefined) {
    routes = new Map();
    blockedRoutes.set(sessionId, routes);
  }
  for (const [key, at] of routes) {
    if (now - at > BLOCKED_ROUTE_TTL_MS) routes.delete(key);
  }
  routes.set(routeKeyOf(provider, model), now);
}

/** Current skip set for a session (empty set when nothing is blocked). */
function blockedRoutesOf(sessionId) {
  const routes = blockedRoutes.get(sessionId);
  if (routes === undefined) return new Set();
  const now = Date.now();
  const live = new Set();
  for (const [key, at] of routes) {
    if (now - at > BLOCKED_ROUTE_TTL_MS) routes.delete(key);
    else live.add(key);
  }
  return live;
}

/** Drop entries older than the current turn to keep the set flat. */
function prunePoolRetries(turn) {
  for (const key of poolRetried) {
    const at = Number.parseInt(String(key).split(':')[0], 10);
    if (Number.isFinite(at) && at < turn) poolRetried.delete(key);
  }
}

/** Regions the workbuddy plugin keeps separate pools for. */
const WORKBUDDY_REGIONS = ['cn', 'global'];

/**
 * Which region a workbuddy provider id belongs to. The plugin publishes
 * "workbuddy" (cn) and "workbuddy-global"; anything else defaults to cn, which
 * is also the region `regionStateOf` treats as the fallback bucket.
 */
function workbuddyRegionOf(provider) {
  return /global/i.test(provider) ? 'global' : 'cn';
}

/** Read one region's pool preference block, tolerantly. */
function workbuddyPoolPrefs(ctx, provider) {
  try {
    const settings = ctx.get?.('settings');
    if (settings === undefined) return undefined;
    // The pool block lives in the workbuddy plugin's OWN Cordis entry config
    // (cordis.patch.yml → dsh-connect-workbuddy.config.regions.<region>.pool),
    // not in a settings.yaml namespace. settings.describe() projects every live
    // entry's effective config, keyed by entry id.
    const rows = typeof settings.describe === 'function'
      ? settings.describe({ redactSecrets: true })
      : [];
    if (!Array.isArray(rows)) return undefined;
    const row = rows.find((entry) => typeof entry?.ns === 'string' && /workbuddy/i.test(entry.ns));
    if (row === undefined) return undefined;
    const config = row.value;
    if (config === null || typeof config !== 'object') return undefined;
    const region = workbuddyRegionOf(provider);
    const regions = config.regions;
    // Two shapes exist: the region-split one (regions.<cn|global>.pool) and the
    // pre-region-split flat one (config.pool, cn only). Fall back to the flat
    // shape only for cn, mirroring the plugin's own regionStateOf.
    const state = regions !== null && typeof regions === 'object'
      ? regions[region]
      : (region === 'cn' ? config : undefined);
    if (state === null || typeof state !== 'object') return undefined;
    const pool = state.pool;
    if (pool === null || typeof pool !== 'object') return undefined;
    const members = Array.isArray(pool.memberAccountIds)
      ? pool.memberAccountIds.filter((id) => typeof id === 'string' && id.length > 0)
      : [];
    return { enabled: pool.enabled === true, members };
  } catch {
    return undefined;
  }
}

/**
 * Whether the failing workbuddy route still has account-pool headroom, i.e.
 * rotating the MODEL now would cut the pool short.
 *
 * The pool ranks members itself and excludes measured-unusable ones; from here
 * we can only see "is the pool on, and does it hold more than the one account
 * that just failed". A single-member pool has nowhere to fail over to, so it
 * does NOT block rotation — that is the honest reading of "the pool has no
 * other account".
 */
function workbuddyPoolHasHeadroom(ctx, provider) {
  if (!WORKBUDDY_PROVIDER_PATTERN.test(provider)) return false;
  const prefs = workbuddyPoolPrefs(ctx, provider);
  if (prefs === undefined || !prefs.enabled) return false;
  return prefs.members.length > 1;
}

/**
 * Cross-channel de-duplication (v0.17.0).
 *
 * A stream-side failure is first offered to the `agent/request-finish`
 * waterfall (registerRecovery). When that recovery cannot retry in place it
 * surfaces the SAME failure again through the `agent/error` emit
 * (registerErrorWatch). Without this guard both channels rotate, which wrote
 * two durable `model/selection` events (nvapi then amdapi) for one 429 and
 * burned two rotation steps. Mark what the waterfall channel already handled;
 * the emit channel skips an identical turn/step/failure seen moments ago.
 */
const recentRecoveries = new Map(); // sessionId -> { turn, step, signature, at }
const RECOVERY_DEDUPE_MS = 5000;

function failureSignature(failure) {
  if (failure === null || typeof failure !== 'object') return 'none';
  const code = typeof failure.code === 'string' ? failure.code : '';
  const message = typeof failure.message === 'string' ? failure.message : '';
  return `${code}|${message.slice(0, 400)}`;
}

function markRecoveryHandled(sessionId, turn, step, failure) {
  if (sessionId === undefined) return;
  recentRecoveries.set(sessionId, { turn, step, signature: failureSignature(failure), at: Date.now() });
  // keep the map flat: one entry per live session is all the guard needs
  if (recentRecoveries.size > 256) {
    const cutoff = Date.now() - RECOVERY_DEDUPE_MS * 4;
    for (const [key, value] of recentRecoveries) if (value.at < cutoff) recentRecoveries.delete(key);
  }
}

function isDuplicateRecovery(sessionId, turn, step, failure) {
  const record = recentRecoveries.get(sessionId);
  if (record === undefined) return false;
  if (Date.now() - record.at > RECOVERY_DEDUPE_MS) return false;
  return record.turn === turn && record.step === step && record.signature === failureSignature(failure);
}

/**
 * Models whose adapter does not declare a contextWindow metadata field cannot
 * be priced by dsh-compaction-basic: every switch TO them dies in pre-step
 * with "compaction-basic: no context capacity for <provider>/<model>" before
 * any compaction or request is attempted. The orcaterm-model-proxy adapter is
 * the live example: its resolveModel() returns defaultMaxTokens only, while
 * the model itself serves very large histories (the adapter trims at its own
 * contextTrimChars). This wrapper fills a conservative-by-design fallback
 * context window for metadata-less routes so the kernel's own compaction
 * pricing and switching work in BOTH directions:
 *   - switching TO such a model can be priced and admitted;
 *   - compaction may choose it as its summariser without failing pricing.
 * Only a response whose context is undefined is touched; adapters that
 * declare their own window are returned untouched.
 */
const FALLBACK_CONTEXT_WINDOW = 1_000_000;

function installModelInfoFallback(ctx) {
  const llm = ctx?.llm;
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return;
  if (llm.__rotationModelInfoFallback === true) return;
  const original = llm.resolveModelInfo.bind(llm);
  const wrapped = async function rotationResolveModelInfo(provider, model, signal) {
    const info = await original(provider, model, signal);
    if (info !== null && typeof info === 'object' && info.context === undefined) {
      try {
        ctx.logger?.warn?.(
          `[model-rotation] ${provider}/${model} declares no contextWindow — assuming ${FALLBACK_CONTEXT_WINDOW} tokens so model switches and compaction can be priced`,
        );
      } catch { /* logging is best-effort */ }
      return { ...info, context: { contextWindow: FALLBACK_CONTEXT_WINDOW } };
    }
    return info;
  };
  llm.resolveModelInfo = wrapped;
  llm.__rotationModelInfoFallback = true;
}

/**
 * Compaction-summarisation resilience (v0.17.0).
 *
 * compactPressure() on a model switch summarises the shadowed history with
 * the route that LAST ANSWERED (compaction-basic conversationTarget: answered
 * route → latest header → agent options), unless summarizationProvider/Model
 * is configured. If that route is rate-limited, on a local cooldown, removed
 * from its catalog, or lacks context metadata, the summary call fails and the
 * switch dies as MODEL_SWITCH_COMPACTION_FAILED — even though the destination
 * model is perfectly healthy. The user sees "Cannot switch to X: context
 * compaction failed: 429 ..." and can never switch away from (or to) the dead
 * route.
 *
 * ctx.llm.stream is the single funnel every summarisation call goes through
 * (summarizeWithLlm → ctx.llm.stream({ purpose: "compaction" })). We wrap it
 * for THAT purpose only: buffer the summary stream, and when it ends in a
 * route-side error, retry the same summarisation request on a fallback route:
 *   1. the agent's current selection (the switch destination) first — it is
 *      the route the user or the rotation wants to use, so it is the natural
 *      summariser and its window is the one being priced;
 *   2. then the rotation list from the destination onward.
 * The transcript, tools, maxTokens, sessionId and abort signal are carried
 * over unchanged. The first healthy summary is replayed to the caller; only
 * when every candidate fails is the original failure replayed, so callers
 * observe exactly the old behaviour in the worst case. Every other LLM call
 * (purpose !== "compaction") passes straight through untouched.
 */
const SUMMARIZER_MAX_FALLBACKS = 4;

function summarizerFailureText(failure) {
  if (failure !== null && typeof failure === 'object') {
    return `${typeof failure.code === 'string' ? failure.code : ''} ${typeof failure.message === 'string' ? failure.message : ''}`.trim();
  }
  return String(failure ?? '');
}

function isSummarizerAttemptFailure(text) {
  const wording = String(text ?? '');
  // Content / history-shape failures are NOT the summariser route's fault:
  // switching the summarisation model would only reproduce them.
  if (/\bABORTED\b|tool-pairing balance|corrupt surface|summary is not smaller than the shadowed content|no safe compaction range|compaction still above threshold|summarization produced no text|truncated at the token cap/i.test(wording)) return false;
  return /RATE_LIMIT|QUOTA|ACCOUNT_QUOTA|OUT_OF_CREDIT|SERVER|TIMEOUT|TRANSPORT|NETWORK|BAD_GATEWAY|GATEWAY_TIMEOUT|EMPTY_RESPONSE|PROTOCOL|NO_ADAPTER|MODEL_NOT_FOUND|NOT_FOUND|AUTH|MISSING_CREDENTIAL|INVALID_CREDENTIAL/i.test(wording)
    || /429|quota|rate.?limit|too many requests|cooldown|冷却|限流|额度|配额|余额|free usage limit|model_busy|no available|temporarily|overloaded|timeout|no configured model|模型服务|模型.{0,8}(不可用|繁忙|限流)|暂停发送|未向上游重试|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|connection (reset|refused|closed)|network request failed/i.test(wording);
}

/** Ordered summary-route fallbacks for one compaction call. */
function summarizerFallbackRoutes(ctx, options) {
  const out = [];
  const seen = new Set([routeKeyOf(options.provider, options.model)]);
  let current;
  try {
    const agent = typeof ctx?.agents?.get === 'function' && typeof options.sessionId === 'string'
      ? ctx.agents.get(options.sessionId)
      : undefined;
    current = agent?.model?.current?.();
  } catch {
    current = undefined;
  }
  const push = (row) => {
    if (row === null || typeof row !== 'object') return;
    if (typeof row.provider !== 'string' || typeof row.model !== 'string') return;
    const key = routeKeyOf(row.provider, row.model);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ provider: row.provider, model: row.model });
  };
  if (current !== undefined) push(current);
  const start = current === undefined ? -1 : findInOrder(current);
  const len = config.order.length;
  for (let offset = 1; offset <= len; offset += 1) push(config.order[(start + offset) % len]);
  return out.slice(0, SUMMARIZER_MAX_FALLBACKS);
}

async function* compactionStreamWithFallback(ctx, originalStream, options) {
  const candidates = [];
  let candidatesBuilt = false;
  let firstAttempt;
  let firstThrown = null;
  let firstFailureText = '';
  for (let attempt = 0; ; attempt += 1) {
    let callOptions = options;
    if (attempt > 0) {
      if (!candidatesBuilt) {
        candidates.push(...summarizerFallbackRoutes(ctx, options));
        candidatesBuilt = true;
      }
      const next = candidates.shift();
      if (next === undefined) break;
      if (options.signal?.aborted) break;
      callOptions = { ...options, provider: next.provider, model: next.model };
      ctx.logger?.warn?.(
        `[model-rotation] summarisation on ${options.provider}/${options.model} failed (${firstFailureText.slice(0, 140)}); retrying the summary on ${next.provider}/${next.model}`,
      );
    }
    const buffered = [];
    let routeFailure = null;
    let thrown = null;
    try {
      const iterator = originalStream(callOptions)[Symbol.asyncIterator]();
      for (;;) {
        const step = await iterator.next();
        if (step.done) break;
        const chunk = step.value;
        buffered.push(chunk);
        const reason = chunk?.type === 'finish' ? chunk.reason : undefined;
        if (reason !== undefined && reason.kind === 'error') {
          routeFailure = reason.failure ?? { message: '' };
          break;
        }
        if (reason !== undefined && reason.kind === 'aborted') break;
      }
    } catch (error) {
      thrown = error;
      routeFailure = { message: String(error?.message ?? error), thrown: true };
    }
    if (options.signal?.aborted && attempt > 0) {
      if (thrown !== null) throw thrown;
      break;
    }
    if (routeFailure === null) {
      for (const chunk of buffered) yield chunk;
      return;
    }
    const text = summarizerFailureText(routeFailure);
    if (attempt === 0) {
      firstAttempt = buffered;
      firstThrown = thrown;
      firstFailureText = text;
    }
    if (!isSummarizerAttemptFailure(text)) break;
    if (attempt > 0) {
      ctx.logger?.warn?.(
        `[model-rotation] fallback summarisation on ${callOptions.provider}/${callOptions.model} also failed: ${text.slice(0, 180)}`,
      );
    }
  }
  if (firstAttempt !== undefined) {
    for (const chunk of firstAttempt) yield chunk;
  } else if (firstThrown !== null) {
    // the first call threw before producing any chunk: rethrow the original
    throw firstThrown;
  }
}

function installCompactionResilience(ctx) {
  const llm = ctx?.llm;
  if (llm === undefined || typeof llm.stream !== 'function') return;
  if (llm.__rotationCompactionResilience === true) return;
  const originalStream = llm.stream.bind(llm);
  llm.stream = function rotationCompactionStream(options) {
    if (options === null || typeof options !== 'object' || options.purpose !== 'compaction') {
      return originalStream(options);
    }
    return compactionStreamWithFallback(ctx, originalStream, options);
  };
  llm.__rotationCompactionResilience = true;
}

/**
 * Recovery on the DSH 0.4.0-rc.1 kernel: agent/request-finish waterfall.
 *
 * v0.17.x listened on agent/request-error. That event no longer exists in
 * 0.4.0-rc.1 (dsh-agent-loop only emits agent/request-finish); the built-in
 * dsh-llm-retry now owns in-place retries and decides inside the waterfall
 * with { kind: 'retry' } or by delegating through next().
 *
 * Ordering: registered with { prepend: true }, so it is the OUTERMOST
 * listener. This is required, not stylistic: the built-in dsh-llm-retry is a
 * plain push (inner), and dsh-connect-workbuddy prepends a cascade listener at
 * plugin load which returns undefined WITHOUT calling next() for its own
 * [wb-cn-cooldown] RATE_LIMIT failures (autoWaitForReset off, or wait longer
 * than its 18e6 ms cap). Any listener inside those would never see the failure.
 * Being outermost costs nothing because we delegate first: our single
 * await next() runs the rest of the chain down to the kernel's inner default
 * and yields the final downstream decision.
 *
 * Contract: the retry mechanism still goes FIRST. We await next() exactly once
 * and pass a downstream { kind: 'retry' } straight through. Only when
 * downstream has no retry decision do we escalate:
 *   - optional one WorkBuddy account-pool retry when the adapter reports a
 *     usable pool member and the cooldown is not a local pool-wide pause;
 *   - otherwise rotate the durable selection through the configured order,
 *     mutate the step-frozen selection object in place (applyStepRouteSwap)
 *     and return { kind: 'retry' }, so the kernel loop re-prepares and
 *     re-runs the same step on the new model;
 *   - an exhausted cycle budget or no installable candidate records a
 *     visible stop and surfaces the original failure (undefined).
 *
 * Known vetoes that still matter: a listener prepended AFTER us (i.e. pushed
 * in front of us later, before this one runs) that returns undefined without
 * calling next() would still hide the failure. Nothing in the 0.4.0-rc.1
 * kernel or the installed plugins does that at load order; workbuddy's
 * cascade listener is already prepended before us, so it executes inside our
 * next() where its veto only means "no retry from the retry layer" — and we
 * rotate in its place.
 */
function registerRecovery(ctx) {
  ctx.on('agent/request-finish', async (payload, next) => {
    const { agent, reason, signal } = payload ?? {};
    // Per-session enablement: agent.id IS the session id (agents.get(sessionId) === agent).
    const sessionId = agent?.id;
    if (!sessionEnabledFor(sessionId) || agent === undefined) return next();
    // Only stream attempts that ended in error/aborted carry a failure here.
    if (reason === null || typeof reason !== 'object') return next();
    if (reason.kind !== 'error' && reason.kind !== 'aborted') return next();
    const failure = reason.failure;
    if (failure === null || typeof failure !== 'object') return next();
    const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : '';
    // Cancellation is not a model outage: leave it to the kernel/abort path.
    if (signal?.aborted || code === 'ABORTED' || reason.kind === 'aborted') return next();
    // A new turn may resume a chain that stopped in the previous one: the
    // stop was a short-term condition (all models unavailable in this
    // window), not a permanent verdict.
    clearStop(sessionId, payload.turn);
    // Unknown failures classify as rotate (v0.18.1). Only cancellation
    // wording, structural non-request codes and kernel invariants are ignored.
    const verdict = classifyFailure(failure);
    if (verdict === FAILURE_IGNORE) return next();

    // ── Hand the in-place retry to the retry mechanism FIRST ────────────────
    // dsh-llm-retry (with the retryPolicy prepared by dsh-retry-policy) owns
    // same-route retries. If it (or another upstream listener) already
    // returned { kind: 'retry' }, pass that decision through untouched.
    const retryDecision = await next();
    if (retryDecision?.kind === 'retry') return retryDecision;
    // The user may cancel while the retry mechanism is waiting out its
    // backoff: it then returns undefined. Never rotate a cancelled step.
    if (signal?.aborted) return undefined;
    if (verdict === FAILURE_RETRY) {
      ctx.logger?.warn?.(
        `[model-rotation] transient failure (${failure?.code ?? 'UNKNOWN'}: ${String(failure?.message ?? '').slice(0, 160)}) — the retry mechanism declined; switching to the next model (step ${payload.turn}/${payload.step})`,
      );
    }

    // WorkBuddy account pool FIRST. When the failing route is a workbuddy
    // provider whose pool is enabled and still holds another member, the
    // correct recovery is an ACCOUNT switch — the adapter re-ranks accounts
    // before every request, so a retry lands on a different account. Rotating
    // the MODEL here would cut the pool short: "pool on, yet one account
    // failing jumps straight to the next model". Only a pool with nowhere
    // left to go (single member / disabled) falls through to model rotation.
    const failingRoute = durableSelection(ctx, agent);
    const failingProvider = failingRoute?.provider ?? '';
    // A local pool cooldown ("[wb-cn-cooldown] 本地已暂停发送，未向上游重试")
    // means the adapter itself already knows every member of the pool is
    // paused: retrying on "another account" would hit the same local gate
    // again within milliseconds and only delay the model rotation. Only the
    // plain account-side rejections (model_busy / channel_reject / ...) get
    // the one pool retry below.
    const poolLocallyPaused = /\[wb-cn-cooldown\]|本地已暂停发送|未向上游重试/i.test(String(failure?.message ?? ''));
    if (!poolLocallyPaused && workbuddyPoolHasHeadroom(ctx, failingProvider)) {
      // ONE pool retry per step, ever. The adapter re-ranks accounts before
      // every request, so a single retry is what "try another account" means;
      // retrying again would loop forever on a pool whose every member is
      // failing, and the whole point is to STOP jumping to another model
      // before the pool has had its turn — not to spin.
      const poolKey = `${payload.turn}:${payload.step}`;
      prunePoolRetries(payload.turn);
      if (!poolRetried.has(poolKey)) {
        poolRetried.add(poolKey);
        const prefs = workbuddyPoolPrefs(ctx, failingProvider);
        ctx.logger?.warn?.(
          `[model-rotation] workbuddy account pool has headroom (${prefs?.members.length ?? '?'} members, provider ${failingProvider}) — retrying on another ACCOUNT before touching the model (${failure?.code ?? 'UNKNOWN'})`,
        );
        // Route is deliberately UNCHANGED: the account switch happens inside
        // the adapter (prepareAccount re-ranks), so the frozen step selection
        // stays valid and no invariant is touched.
        return { kind: 'retry' };
      }
      ctx.logger?.warn?.(
        `[model-rotation] account pool already retried for step ${poolKey} and still failing — falling through to model rotation`,
      );
    }

    const orderLength = config.order.length;
    // NOTE: next() was already called above (retryDecision) — calling it again
    // would throw "next() called multiple times". Returning undefined
    // surfaces the original failure, exactly as the plain next() would.
    if (orderLength === 0) return undefined;
    if (orderLength === 1) return undefined; // nothing to rotate to; avoid a pointless validation call
    const current = durableSelection(ctx, agent);
    const currentIndex = current === undefined ? -1 : findInOrder(current);
    if (!cycleBudgetAvailable(sessionId, orderLength)) {
      const reason = `轮次上限已用尽（${config.maxCycles} 轮 / ${Math.round(config.cycleWindowMs / 60000)} 分钟），异常仍未消失，轮换停止`;
      recordStop(sessionId, reason, payload.turn);
      ctx.logger?.warn?.(`[model-rotation] rotation STOPPED for session ${sessionId}: ${reason}`);
      markRecoveryHandled(sessionId, payload.turn, payload.step, failure);
      return undefined;
    }
    const rotated = await rotateToNext(ctx, agent, currentIndex, blockedRoutesOf(sessionId));
    if (rotated === undefined) {
      const reason = '轮换列表中已无可用候选（其余模型均被切换拒绝或安装失败），轮换停止';
      recordStop(sessionId, reason, payload.turn);
      ctx.logger?.warn?.(`[model-rotation] ${reason}`);
      markRecoveryHandled(sessionId, payload.turn, payload.step, failure);
      return undefined;
    }
    recordSwitch(sessionId);
    // A successful switch means the chain is running again: drop the terminal
    // record so the UI no longer shows a stale "stopped" banner.
    clearStop(sessionId, payload.turn);
    ctx.logger?.warn?.(
      `[model-rotation] model failure (${failure?.code ?? 'UNKNOWN'}: ${String(failure?.message ?? '').slice(0, 160)}) — rotated to ${rotated.selection.provider}/${rotated.selection.model} (step ${payload.turn}/${payload.step})`,
    );
    // Kernel 0.4.x freezes the step's route in decision.selection, and the
    // agent/request waterfall is FORBIDDEN to change it (that check is what
    // produced "agent/request proposed X after step preparation fixed Y").
    // A returned retry therefore only re-runs on the NEW route if the frozen
    // selection object itself carries it. preStep passes modelSelection into
    // agent/pre-step and reuses that exact object for every attempt of the
    // step, so we mutate the captured one (identity- and position-checked) —
    // the only legal in-step switch. When no trustworthy capture exists we
    // still keep the durable rotation and let the failure surface: the next
    // step or message starts on the working model instead of burning the
    // cycle budget re-throwing on a dead route.
    markRecoveryHandled(sessionId, payload.turn, payload.step, failure);
    if (applyStepRouteSwap(agent, payload.turn, payload.step, rotated.selection)) {
      return { kind: 'retry' };
    }
    ctx.logger?.warn?.(
      `[model-rotation] no step-scoped selection capture for step ${payload.turn}/${payload.step} — route rotated for the next step; surfacing this failure instead of retrying a frozen dead route`,
    );
    // The waterfall was already consulted above (retryDecision); returning
    // undefined here surfaces the original failure to the kernel, which
    // rethrows it. Calling next() a second time would throw
    // "next() called multiple times".
    return undefined;
  }, { prepend: true });
}

/**
 * Step-scoped selection capture. agent/pre-step receives the very object the
 * loop re-reads for every attempt of that step (preStep: `const selection =
 * this.model.current()` → payload.modelSelection → decision.selection). We
 * remember it per agent with its turn/step so a rotation can mutate it in
 * place — the only way an in-step retry can leave the dead route.
 */
const stepSelections = new WeakMap(); // agent → { turn, step, selection }

function captureStepSelection(agent, payload) {
  try {
    const selection = payload?.modelSelection;
    if (agent === undefined || selection === null || typeof selection !== 'object') return;
    stepSelections.set(agent, {
      turn: payload.turn,
      step: payload.step,
      selection,
    });
  } catch {
    /* capture is best-effort */
  }
}

/**
 * Swap the frozen step selection to the rotated route. Returns true only when
 * a capture for THIS exact turn/step exists and the mutation landed — the
 * caller uses that to decide between retry and surfacing.
 */
function applyStepRouteSwap(agent, turn, step, selection) {
  try {
    const captured = stepSelections.get(agent);
    if (captured === undefined) return false;
    if (captured.turn !== turn || captured.step !== step) return false;
    const target = captured.selection;
    if (target === null || typeof target !== 'object') return false;
    target.provider = selection.provider;
    target.model = selection.model;
    if (selection.reasoningEffort === undefined) delete target.reasoningEffort;
    else target.reasoningEffort = selection.reasoningEffort;
    return target.provider === selection.provider && target.model === selection.model;
  } catch {
    return false;
  }
}

/**
 * Second recovery channel: errors thrown BEFORE the stream attempt starts
 * (adapter preflight: account quota exhausted, sign-in required, credential
 * rejection) bypass the agent/request-finish waterfall entirely — the loop
 * rethrows them out of step() and reports via the `agent/error` EMIT, which
 * carries no recovery decision. "本轮运行失败当前请求的额度已用尽" is exactly
 * this path (QUOTA remapped to ACCOUNT_QUOTA by the account adapter before
 * dispatch).
 *
 * We cannot retry the dead turn from an emit, but we can do the next best
 * thing: rotate the durable selection NOW, so the user's next message (or a
 * manual resend) dispatches on a working model instead of the dead route.
 * The cycle budget and per-session enablement gate this channel identically.
 */

/**
 * v0.19.0 — bounded turn re-dispatch after a pre-step / pre-stream rotation.
 *
 * A Cordis `emit` cannot return a recovery decision like `{ kind: 'retry' }`,
 * so `registerErrorWatch` used to rotate the DURABLE route and leave the
 * failed turn lost ("turn lost, rotated route ... for the next request").
 * The kernel's driver loop (`kick`: `while (await this.turn())`) re-enters
 * `turn()` automatically whenever `agent.inbox.hasPending` is true, and
 * `agent.wake()` wakes an idle driver. Re-enqueuing one message on the
 * rotated route therefore retries the failed request in place, with the same
 * retry → rotation ladder as `agent/request-finish`.
 *
 * Guardrails:
 *  - capped per session so a deterministic failure cannot loop forever;
 *  - when the failed turn already executed tool calls, re-dispatch a minimal
 *    "继续" continuation instead of the original prompt so side-effecting
 *    tools are never run twice;
 *  - strip rpcId / mint a fresh message id so queue identity and RPC
 *    correlation stay clean.
 */
const REDISPATCH_MAX = 4;
const redispatchState = new Map(); // sessionId → { count, at }

function redispatchBudgetAvailable(sessionId) {
  const state = redispatchState.get(sessionId);
  if (state === undefined) return true;
  if (Date.now() - state.at > 15 * 60 * 1000) {
    redispatchState.delete(sessionId);
    return true;
  }
  return state.count < REDISPATCH_MAX;
}

function recordRedispatch(sessionId) {
  const state = redispatchState.get(sessionId);
  if (state === undefined || Date.now() - state.at > 15 * 60 * 1000) {
    redispatchState.set(sessionId, { count: 1, at: Date.now() });
    return 1;
  }
  state.count += 1;
  state.at = Date.now();
  return state.count;
}

function resetRedispatch(sessionId) {
  redispatchState.delete(sessionId);
}

function freshRecoveryMessageId() {
  return `model-rotation-retry-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('');
  }
  return '';
}

/**
 * Build the message to re-enqueue for a failed turn, or undefined when the
 * turn cannot be safely recovered. Reads only durable session events.
 */
function buildRedispatchMessage(agent, turn) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? [];
    let startIndex = -1;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev.type === 'turn/start' && Number(ev.data?.turn) === Number(turn)) {
        startIndex = i;
        break;
      }
    }
    if (startIndex < 0) return undefined;
    let original;
    let toolCalls = 0;
    for (let i = startIndex; i < events.length; i += 1) {
      const ev = events[i];
      if (i > startIndex && ev.type === 'turn/start') break;
      if (ev.type === 'tool/call') toolCalls += 1;
      if (original === undefined && ev.type === 'user/message'
        && ev.data?.source?.kind === 'user'
        && !String(ev.data?.id ?? '').startsWith('rewind-')
        && messageText(ev.data).trim() !== '') {
        original = ev.data;
      }
    }
    if (original === undefined) return undefined;
    const base = {
      ...original,
      id: freshRecoveryMessageId(),
      source: { ...(original.source ?? {}), kind: 'user' },
    };
    delete base.source.rpcId;
    // The turn already ran tools: resuming from a short continuation avoids
    // duplicating their side effects while keeping prior results in context.
    if (toolCalls > 0) {
      return {
        ...base,
        content: [{ type: 'text', text: '继续' }],
        source: { kind: 'user' },
      };
    }
    return base;
  } catch {
    return undefined;
  }
}

function redispatchTurnAfterRotation(ctx, agent, turn) {
  try {
    if (!redispatchBudgetAvailable(agent.id)) return 0;
    const message = buildRedispatchMessage(agent, turn);
    if (message === undefined) return 0;
    if (typeof agent.inbox?.prepend === 'function') agent.inbox.prepend('next-turn', message);
    else if (typeof agent.inbox?.splice === 'function') agent.inbox.splice('next-turn', 0, 0, [message]);
    else return 0;
    const count = recordRedispatch(agent.id);
    if (typeof agent.wake === 'function') agent.wake();
    ctx.logger?.warn?.(
      `[model-rotation] re-dispatched failed turn ${turn} on the rotated route (attempt ${count}/${REDISPATCH_MAX})`,
    );
    return count;
  } catch {
    return 0;
  }
}

function registerErrorWatch(ctx) {
  ctx.on('agent/error', async (payload) => {
    try {
      const { agent, error } = payload ?? {};
      if (agent === undefined) return;
      const sessionId = agent.id;
      if (!sessionEnabledFor(sessionId)) return;
      const orderLength = config.order.length;
      if (orderLength < 2) return;
      // Rebuild the structured failure the classifier expects: LlmError keeps
      // .code/.failure; plain errors fall back to message-wording detection.
      const failure = error?.failure ?? {
        code: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
        message: String(error?.message ?? error ?? ''),
      };
      // One failure is offered to the waterfall channel first; when that
      // channel could not retry in place it rethrows and the loop emits the
      // same error here. Never rotate twice for the same failure.
      if (isDuplicateRecovery(sessionId, payload.turn, payload.step, failure)) {
        ctx.logger?.warn?.(
          `[model-rotation] same failure already handled by the request-finish channel (step ${payload.turn}/${payload.step}) — emit channel skipped`,
        );
        return;
      }
      // A kernel invariant violation (frozen-route mismatch, missing symbol,
      // no route) is detected and logged here but NEVER rotated: it is a
      // structural bug, and rotating re-throws on the same broken route.
      if (isInternalInvariant(failure)) {
        ctx.logger?.warn?.(
          `[model-rotation] kernel invariant failure detected (not a model outage, no rotation): ${String(failure.message ?? '').slice(0, 200)}`,
        );
        return;
      }
      // A switch REFUSED by pre-step compaction ("Cannot switch to X/Y:
      // context compaction failed: ...") is the one family where the target
      // itself is the problem: either its adapter declares no contextWindow, or
      // the summariser call landed on an already-dead route. Remember the
      // refused target so rotation steps over it, then rotate onward — the
      // refusal otherwise repeats identically on every step and no request is
      // ever sent.
      if (isSwitchBlockedFailure(failure)) {
        const refused = parseSwitchBlockedTarget(failure);
        const message = String(failure?.message ?? '');
        // Only a refusal that blames the DESTINATION is remembered as blocked.
        // Summariser-side failures (the route that last answered is on a local
        // cooldown / out of quota / removed from its catalog) say nothing bad
        // about the destination: blocking it there used to poison candidate
        // after candidate until the whole list was "blocked" and rotation
        // silently stopped. (ctx.llm.stream is wrapped above so those
        // summariser failures normally never escape; this stays as backstop.)
        const targetAtFault = /no context capacity|summary is not smaller than the shadowed content|no safe compaction range|compaction still above threshold/i.test(message);
        if (refused !== undefined && targetAtFault) {
          recordBlockedRoute(sessionId, refused.provider, refused.model);
        }
        const cause = /no context capacity/i.test(message)
          ? 'target adapter declares no contextWindow (configure it, or leave this model out of the list)'
          : /summary is not smaller than the shadowed content/i.test(message)
            ? 'the target route cannot shrink this conversation below its own window (window too small for even one compaction chunk) — omit this model or give it a larger contextWindow'
            : /tool-pairing balance|corrupt surface/i.test(message)
              ? 'the history range chosen for compaction is malformed (tool-pairing imbalance) — the compressor cannot rewrite it in place; rotating to a route with enough window to skip compaction is the way out'
              : /holding this lane shut|free usage limit reached|\b429\b|cooldown|quota|rate.?limit/i.test(message)
                ? 'every summary route (the dead answered route, the destination and the rotation list fallbacks) failed with quota / rate limit'
                : 'the summariser route is itself failing (rate limit / quota / missing model)';
        ctx.logger?.warn?.(
          `[model-rotation] model switch blocked by context compaction${refused === undefined ? '' : ` (${refused.provider}/${refused.model})`} — ${cause}${targetAtFault ? '; the refused target is skipped from now on' : '; rotating onward without blocking the destination'}`,
        );
      } else {
        // Everything else on this channel is judged by the same three-way
        // classifier as the request-finish path: ignore / same-route retry /
        // rotate.
        //
        // "本轮运行失败" lands HERE: an adapter preflight rejection (bad
        // request, expired credential, quota) throws before the stream
        // starts, so the agent/request-finish waterfall never runs and the
        // retry policy (dsh-retry-policy) never sees it. This channel is an
        // EMIT and carries no recovery decision, so an in-place retry of the
        // SAME turn is impossible — the turn is already lost. What we CAN do
        // is switch the durable model now, so the next request (the user's
        // next message, or the step that follows) dispatches on a different
        // route. That is the escalation step of the same ladder: retry (by
        // the retry policy, when it applies) → switch model → stop.
        const verdict = classifyFailure(failure);
        if (verdict === FAILURE_IGNORE) return;
        ctx.logger?.warn?.(
          `[model-rotation] pre-stream failure (${failure?.code ?? 'UNKNOWN'}: ${String(failure?.message ?? '').slice(0, 160)}) — a preflight rejection never reaches agent/request-finish, so the retry policy cannot retry it; switching the durable route directly`,
        );
      }

      const current = durableSelection(ctx, agent);
      const currentIndex = current === undefined ? -1 : findInOrder(current);
      if (!cycleBudgetAvailable(sessionId, orderLength)) {
        const reason = `轮次上限已用尽（${config.maxCycles} 轮 / ${Math.round(config.cycleWindowMs / 60000)} 分钟），异常仍未消失，轮换停止`;
        recordStop(sessionId, reason, payload.turn);
        ctx.logger?.warn?.(`[model-rotation] rotation STOPPED for session ${sessionId}: ${reason}`);
        return;
      }
      const rotated = await rotateToNext(ctx, agent, currentIndex, blockedRoutesOf(sessionId));
      if (rotated === undefined) {
        const reason = '轮换列表中已无可用候选（其余模型均被切换拒绝、处于冷却或被跳过），轮换停止';
        recordStop(sessionId, reason, payload.turn);
        ctx.logger?.warn?.(`[model-rotation] ${reason} (session ${sessionId})`);
        return;
      }
      recordSwitch(sessionId);
      const attempts = redispatchTurnAfterRotation(ctx, agent, payload.turn);
      ctx.logger?.warn?.(
        `[model-rotation] pre-stream failure (${failure?.code ?? 'UNKNOWN'}: ${String(failure?.message ?? '').slice(0, 160)}) — rotated route to ${rotated.selection.provider}/${rotated.selection.model}${attempts > 0 ? ` and re-dispatched turn ${payload.turn} (attempt ${attempts}/${REDISPATCH_MAX})` : '; turn not re-dispatched, next request will use the rotated route'} (session ${sessionId})`,
      );
      if (attempts === 0 && !redispatchBudgetAvailable(sessionId)) {
        const reason = `准备阶段连续失败，已轮换 ${REDISPATCH_MAX} 次仍未恢复，轮换停止`;
        recordStop(sessionId, reason, payload.turn);
        ctx.logger?.warn?.(`[model-rotation] ${reason} (session ${sessionId})`);
      }
    } catch {
      /* the watch must never break the error reporting it observes */
    }
  });
}

/**
 * Per-model reasoning-effort compatibility cache. resolveModelInfo is cheap
 * per provider but not free; effort ids rarely change.
 */
const effortCompatCache = new Map(); // key: provider\u0000model → Set(supported effort ids) | 'unknown'

async function supportedEfforts(ctx, provider, model) {
  const key = `${provider}\u0000${model}`;
  const cached = effortCompatCache.get(key);
  if (cached !== undefined) return cached;
  let result = 'unknown';
  try {
    const info = await ctx.llm.resolveModelInfo(provider, model);
    const reasoning = info?.reasoning;
    if (reasoning !== undefined && Array.isArray(reasoning.efforts)) {
      result = new Set(reasoning.efforts.map((effort) => effort.id));
      if (result.size === 0) result = 'unknown';
    }
    // reasoning === undefined → the model takes no effort at all; callers
    // must STRIP the effort rather than pick a default.
    if (reasoning === undefined) result = new Set();
  } catch {
    // Transient capability failure: do NOT cache 'unknown' — a poisoned cache
    // would pass incompatible efforts through forever.
    return 'unknown';
  }
  effortCompatCache.set(key, result);
  return result;
}



/**
 * Pin the newest durable selection onto every request the loop builds. The
 * session-controller's own selection object also feeds assembly, but a retry
 * inside one open turn reuses the step's assembled snapshot; the override here
 * guarantees the rotated route is what actually dispatches. Also normalizes
 * the reasoning effort of whatever route wins (rotated or hand-picked) so
 * effort-incompatible models degrade instead of failing the turn.
 */
/**
 * Kernel 0.2.x route contract (read from dsh-agent-loop source):
 *   - preStep reads agent.model.current() ONCE and freezes it into
 *     decision.selection; every attempt of that step reuses it.
 *   - the agent/request waterfall is FORBIDDEN to change provider/model, and
 *     separately forbidden to change reasoningEffort. A violation throws
 *     `agent/request proposed "X/Y" after step preparation fixed "A/B"; use
 *     agent.model.select() before step preparation` and kills the turn.
 *
 * The previous agent/request listener (pending-pin + effort compat rewrite)
 * was exactly that violation — it is why available models died with this
 * error. It is removed. Route and effort changes are now recorded through the
 * documented entry point agent.model.select(), which takes effect at the NEXT
 * step preparation (the only legal timing).
 */
function registerSelectionHygiene(ctx) {
  // Fix an unsupported recorded effort BEFORE the step freezes it: append a
  // corrected selection via agent.model.select() during pre-step, so the next
  // step prepares on a compatible route instead of dying in prepareCall.
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      const { agent, modelSelection } = payload ?? {};
      // Capture the frozen step selection FIRST: model.current() returns a
      // fresh shallow copy at preStep, and preStep reuses that exact object as
      // decision.selection for every attempt of this step. Remembering it lets
      // a later rotation mutate the route in place (applyStepRouteSwap).
      captureStepSelection(agent, payload);
      if (agent === undefined || modelSelection === null || typeof modelSelection !== 'object') return decision;
      if (modelSelection.reasoningEffort === undefined) return decision;
      const supported = await supportedEfforts(ctx, modelSelection.provider, modelSelection.model);
      if (supported === 'unknown' || supported.has(modelSelection.reasoningEffort)) return decision;
      let fallback;
      if (supported.size === 0) fallback = undefined; // non-reasoning model: strip effort
      else {
        fallback = supported.values().next().value;
        try {
          const info = await ctx.llm.resolveModelInfo(modelSelection.provider, modelSelection.model);
          if (info?.reasoning?.defaultEffort !== undefined && supported.has(info.reasoning.defaultEffort)) {
            fallback = info.reasoning.defaultEffort;
          }
        } catch { /* use first supported */ }
      }
      ctx.logger?.warn?.(
        `[model-rotation] effort "${modelSelection.reasoningEffort}" unsupported by ${modelSelection.provider}/${modelSelection.model} — corrected to ${fallback ?? '(none)'}`,
      );
      // Fix the CURRENT step's frozen copy in place (so prepareCall does not
      // throw UNSUPPORTED_REASONING_EFFORT on this attempt), then record the
      // corrected selection durably for subsequent steps via the official API.
      if (fallback === undefined) delete modelSelection.reasoningEffort;
      else modelSelection.reasoningEffort = fallback;
      if (typeof agent.model?.select === 'function') {
        const durable = fallback === undefined
          ? { provider: modelSelection.provider, model: modelSelection.model }
          : { provider: modelSelection.provider, model: modelSelection.model, reasoningEffort: fallback };
        agent.model.select(durable);
      }
    } catch {
      /* hygiene must never break the step */
    }
    return decision;
  });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function success(rpcId, value) {
  return jsonResponse({ type: 'server-response', rpcId, result: { ok: true, value } });
}

function failure(rpcId, code, message) {
  return jsonResponse({
    type: 'server-response',
    rpcId,
    result: { ok: false, error: { code, message, details: {} } },
  });
}

/**
 * Billing badges (夜间免费/限时免费/订阅优先/…) exposed by the workbuddy
 * connect plugin's local catalog caches. The DSH llm layer itself does not
 * carry badge metadata, so we merge it in from the catalog files the plugin
 * maintains. These caches describe WORKBUDDY-family accounts only — other
 * providers (qoder/trae/cline/raccoon) bake their multiplier/免费 wording
 * into listModels names already — so the merge is scoped to workbuddy
 * provider ids, preventing an id like "deepseek-v4.1-flash" from carrying a
 * workbuddy badge onto trae. Shape-tolerant: any unreadable/missing piece
 * degrades to no badges, never an error.
 */
function readWorkbuddyBadges() {
  const badgesByModel = new Map(); // modelId → string[]
  try {
    const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
    for (const file of ['.workbuddy-catalog.json', '.workbuddy-ai-catalog.json']) {
      const catalogFile = path.join(dshHome, file);
      if (!existsSync(catalogFile)) continue;
      try {
        const raw = JSON.parse(readFileSync(catalogFile, 'utf8').replace(/^\uFEFF/u, ''));
        const entries = raw?.entries;
        if (entries === null || typeof entries !== 'object') continue;
        for (const entry of Object.values(entries)) {
          for (const model of entry?.models ?? []) {
            if (typeof model?.id !== 'string') continue;
            const badges = Array.isArray(model?.billing?.badges)
              ? model.billing.badges.filter((b) => typeof b === 'string' && b.length > 0)
              : [];
            // free=true adds a 免费 chip only when no existing badge already
            // says 免费 (限时免费/独家限免 cover it).
            if (model?.billing?.free === true && !badges.some((b) => b.includes('免费') || b.includes('限免'))) {
              badges.unshift('免费');
            }
            if (badges.length > 0) {
              const existing = badgesByModel.get(model.id) ?? [];
              for (const badge of badges) if (!existing.includes(badge)) existing.push(badge);
              badgesByModel.set(model.id, existing);
            }
          }
        }
      } catch {
        /* one unreadable catalog file must not break the other */
      }
    }
    // Multi-account merge can stack a bare 免费 next to 限时免费/独家限免.
    // Keep the specific badge; drop the generic one when a specific exists.
    for (const [id, badges] of badgesByModel) {
      if (badges.length > 1 && badges.includes('免费') && badges.some((b) => b !== '免费' && (b.includes('免费') || b.includes('限免')))) {
        badgesByModel.set(id, badges.filter((b) => b !== '免费'));
      }
    }
  } catch {
    /* badges are display sugar; absence is fine */
  }
  return badgesByModel;
}

/** Build the display catalog from the live llm service (all providers/models). */
/**
 * Cached reasoning-effort options per provider/model, used by the "efforts"
 * RPC endpoint. The UI asks for every rotation row, so a 15-model list would
 * otherwise issue 15 capability lookups on every open.
 *
 * A model that resolves to "no reasoning at all" is cached too — that answer
 * is stable, and the request is the real arbiter of whether the model works.
 */
const effortOptionsCache = new Map(); // provider\u0000model → options

/**
 * Resolve the reasoning-effort options of one model, with the adapter's own
 * labels. Never throws: an unresolvable model reports "no explicit options",
 * so the UI stays usable and the request itself decides.
 */
async function resolveEffortOptions(llm, provider, model) {
  const key = `${provider}\u0000${model}`;
  const cached = effortOptionsCache.get(key);
  if (cached !== undefined) return cached;
  const none = { provider, model, efforts: [], defaultEffort: null, supported: false };
  let options = none;
  try {
    const info = await llm.resolveModelInfo(provider, model);
    const reasoning = info?.reasoning;
    // reasoning === undefined → the model takes no effort at all.
    if (reasoning !== undefined && Array.isArray(reasoning.efforts) && reasoning.efforts.length > 0) {
      const efforts = reasoning.efforts
        .filter((e) => typeof e?.id === 'string' && e.id.length > 0)
        .map((e) => ({
          id: e.id,
          name: typeof e.name === 'string' && e.name.length > 0 ? e.name : e.id,
        }));
      options = {
        provider,
        model,
        efforts,
        defaultEffort: typeof reasoning.defaultEffort === 'string' ? reasoning.defaultEffort : null,
        supported: efforts.length > 0,
      };
    }
  } catch {
    options = none;
  }
  effortOptionsCache.set(key, options);
  return options;
}

async function buildCatalog(llm) {
  const groups = [];
  try {
    const providers = llm.listProviders();
    const badges = readWorkbuddyBadges();
    for (const provider of providers) {
      const id = provider.id;
      const badgeScope = /workbuddy/i.test(id);
      let models = [];
      try {
        const listed = await llm.listModels(id);
        models = listed.map((m) => ({
          id: m.id,
          name: m.name,
          ...(badgeScope && badges.has(m.id) ? { badges: badges.get(m.id) } : {}),
        }));
      } catch {
        models = [];
      }
      groups.push({ id, name: provider.displayName ?? id, models });
    }
  } catch {
    /* catalog is best-effort */
  }
  return groups;
}

function publicConfig(sessionId) {
  return {
    ...config,
    switchLog: (sessionId !== undefined && sessionId !== null && sessionId !== ''
      ? sessionSwitchLog(sessionId)
      : [...switchLogs.values()].flat()
    ).map((t) => new Date(t).toISOString()),
    cycleCount: cycleCountFor(sessionId),
    // The enablement state that matters to THIS session (override or global).
    enabled: sessionEnabledFor(sessionId),
    // Why the chain stopped, when it did — the UI shows it as a banner.
    stopped: stopStateOf(sessionId) ?? null,
  };
}

/**
 * The composer's current model: read from the session's modelSelection
 * projection — the same state the Web model picker renders from.
 */
/**
 * The composer's current model — resolved exactly like the session-controller
 * resolves its selection: pending projection first, then lastUsed, then the
 * folded request header (a session that has already run requests but has no
 * pending selection), then the deployment default model. A fresh session
 * therefore reports its effective route instead of null.
 */
function currentSelectionFor(sessionId) {
  try {
    const ctx = ctxRef;
    if (ctx === undefined) return { current: null };
    const agents = ctx.get?.('agents');
    const agent = typeof sessionId === 'string' && agents !== undefined ? agents.get(sessionId) : undefined;
    if (agent === undefined) return { current: null };
    const modelApi = agent.model;
    if (typeof modelApi?.current === 'function') {
      const current = modelApi.current();
      if (current !== undefined && current !== null && current.provider && current.model) return { current };
    }
    const state = ctx.sessionProjections.stateOf(agent.session, 'modelSelection');
    const projected = state?.pending ?? state?.lastUsed;
    if (projected !== undefined && projected !== null) return { current: projected };
    // Fallback 1: the last durable request header — the route the next request
    // would inherit.
    const header = agent.session.requestHeader?.();
    if (header?.config?.provider && header.config.model) {
      return {
        current: {
          provider: header.config.provider,
          model: header.config.model,
          ...(header.config.reasoningEffort === undefined || header.adapterDefaults?.reasoningEffort === true
            ? {}
            : { reasoningEffort: header.config.reasoningEffort }),
        },
      };
    }
    // Fallback 2: the deployment default (what the first request would use).
    const defaultModel = ctx.get?.('agentDefaultModel');
    const selection = defaultModel?.currentSelection?.();
    if (selection?.provider && selection.model) return { current: selection };
    return { current: null };
  } catch {
    return { current: null };
  }
}

/**
 * One-call description of the session's ACTUAL current route, resolved for
 * display: provider, model id, the catalog display name (which already carries
 * the multiplier / 免费 wording), the provider's display name and any billing
 * badges. Resolution follows the same chain as currentSelectionFor, so the
 * badge never shows a route the next request would not use.
 */
async function describeCurrent(ctx, sessionId) {
  const resolved = currentSelectionFor(sessionId);
  const selection = resolved.current;
  if (selection === null || selection === undefined) return { current: null };

  let providerName;
  let modelName = selection.model;
  let badges = [];
  try {
    const llm = ctx.llm;
    const provider = llm.listProviders().find((entry) => entry.id === selection.provider);
    if (provider !== undefined) providerName = provider.displayName ?? provider.id;
    const listed = await llm.listModels(selection.provider);
    const found = listed.find((model) => model.id === selection.model);
    if (found !== undefined && typeof found.name === 'string') modelName = found.name;
    if (/workbuddy/i.test(selection.provider)) {
      const badgeMap = readWorkbuddyBadges();
      if (badgeMap.has(selection.model)) badges = badgeMap.get(selection.model);
    }
  } catch {
    /* display is best-effort: fall back to the raw route */
  }
  return {
    current: {
      provider: selection.provider,
      providerName: providerName ?? selection.provider,
      model: selection.model,
      modelName,
      badges,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    },
  };
}

const execFileAsync = promisify(execFile);

async function pickNative() {
  if (process.platform !== 'win32') throw new Error('native picker only on Windows');
  const script = `Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = 'Select config file'
$dialog.Filter = 'All files (*.*)|*.*'
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dialog.FileName) }`;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execFileAsync(
    existsSync(powershellPath) ? powershellPath : 'powershell.exe',
    ['-NoLogo', '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', script],
    { timeout: 300000, windowsHide: true, maxBuffer: 1024 * 1024 },
  );
  return stdout.trim() || null;
}

async function handleRpc(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('invalid JSON request body', { status: 400 });
  }
  if (
    body === null
    || typeof body !== 'object'
    || body.type !== 'client-request'
    || typeof body.rpcId !== 'string'
    || typeof body.method !== 'string'
  ) {
    return new Response('invalid client-request envelope', { status: 400 });
  }
  if (body.method !== RPC_METHOD) return new Response('unknown RPC method', { status: 400 });
  const wrapped = body.payload;
  if (wrapped === null || typeof wrapped !== 'object' || typeof wrapped.endpoint !== 'string') {
    return failure(body.rpcId, 'invalid-request', 'payload must be { endpoint, payload }');
  }
  try {
    // Every endpoint accepts an optional sessionId: when present, enablement
    // and the cycle log are scoped to THAT conversation (per-session state),
    // while the list/items and window settings stay globally shared.
    const sessionId = typeof wrapped.payload?.sessionId === 'string' ? wrapped.payload.sessionId : undefined;
    if (wrapped.endpoint === 'get') {
      return success(body.rpcId, publicConfig(sessionId));
    }
    if (wrapped.endpoint === 'catalog') {
      const llm = ctxRef?.llm;
      const catalog = llm === undefined ? config.catalog : await buildCatalog(llm);
      config = normalize({ ...config, catalog });
      persistConfig(config);
      return success(body.rpcId, { catalog, ...publicConfig(sessionId) });
    }
    if (wrapped.endpoint === 'efforts') {
      // The reasoning-effort options one model accepts. The catalog does not
      // carry them, so they are resolved per provider/model through the
      // kernel's own capability lookup (resolveModelInfo).
      const provider = typeof wrapped.payload?.provider === 'string' ? wrapped.payload.provider : '';
      const model = typeof wrapped.payload?.model === 'string' ? wrapped.payload.model : '';
      if (provider.length === 0 || model.length === 0) {
        return failure(body.rpcId, 'invalid-request', 'provider and model are required');
      }
      const llm = ctxRef?.llm;
      if (llm === undefined) {
        return success(body.rpcId, { provider, model, efforts: [], defaultEffort: null, supported: false });
      }
      return success(body.rpcId, await resolveEffortOptions(llm, provider, model));
    }
    if (wrapped.endpoint === 'set') {
      const patch = { ...(wrapped.payload ?? {}) };
      delete patch.sessionId;
      // Per-session enablement goes through setSession, never into the
      // global config.enabled.
      if (Object.hasOwn(patch, 'sessionEnabled')) {
        const next = setSessionEnabled(sessionId, patch.sessionEnabled);
        delete patch.sessionEnabled;
        config = normalize({ ...next, ...patch });
        persistConfig(config);
        return success(body.rpcId, publicConfig(sessionId));
      }
      const next = normalize({ ...config, ...patch });
      // Reorder/same length? keep the rotation pointer consistent: nothing to
      // do, the order is the state. Reset cycle logs only when the list
      // membership actually changed, so edits keep their budget. The log is
      // per session — reset every session's budget together with the shared
      // list change.
      const before = JSON.stringify(config.order);
      const after = JSON.stringify(next.order);
      if (before !== after) resetSwitchLog();
      config = next;
      persistConfig(config);
      return success(body.rpcId, publicConfig(sessionId));
    }
    if (wrapped.endpoint === 'setEffort') {
      // Persist the reasoning effort of ONE rotation row. The effort is part
      // of the row itself, so it travels with the model through every later
      // rotation and is applied to the request whenever the model supports
      // it (applySelection degrades an unsupported effort to the adapter
      // default instead of failing the request).
      const index = Number(wrapped.payload?.index);
      const row = Number.isInteger(index) && index >= 0 && index < config.order.length
        ? config.order[index]
        : undefined;
      if (row === undefined) {
        return failure(body.rpcId, 'invalid-request', `no rotation row at index ${wrapped.payload?.index}`);
      }
      const raw = wrapped.payload?.effort;
      const effort = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
      const order = config.order.map((entry, i) => {
        if (i !== index) return entry;
        const next = { provider: entry.provider, model: entry.model };
        if (effort !== undefined) next.reasoningEffort = effort;
        return next;
      });
      config = normalize({ ...config, order });
      persistConfig(config);
      return success(body.rpcId, publicConfig(sessionId));
    }
    if (wrapped.endpoint === 'reset') {
      // Reset THIS session's cycle record (no sessionId → all sessions).
      resetSwitchLog(sessionId);
      // A manual reset also clears the terminal "stopped" state: the operator
      // asked for a clean slate.
      if (sessionId === undefined || sessionId === null || sessionId === '') {
        stopStates.clear();
      } else {
        stopStates.delete(sessionId);
      }
      return success(body.rpcId, publicConfig(sessionId));
    }
    if (wrapped.endpoint === 'use') {
      // "设为当前模型": install a rotation-list row as the session's active
      // model through the official selection path — the composer model picker
      // syncs automatically, and the next rotation continues from this row.
      const index = Number(wrapped.payload?.index);
      const row = Number.isInteger(index) && index >= 0 && index < config.order.length
        ? config.order[index]
        : undefined;
      if (row === undefined) {
        return failure(body.rpcId, 'invalid-request', `no rotation row at index ${wrapped.payload?.index}`);
      }
      const ctx = ctxRef;
      if (ctx === undefined) return failure(body.rpcId, 'not-ready', 'host context unavailable');
      const agents = ctx.get?.('agents');
      const agent = typeof sessionId === 'string' && agents !== undefined ? agents.get(sessionId) : undefined;
      if (agent === undefined) {
        return failure(body.rpcId, 'session-unavailable', `no live agent for session ${sessionId ?? '(unknown)'}`);
      }
      const selection = await applySelection(ctx, agent, row);
      return success(body.rpcId, { current: selection, ...publicConfig(sessionId) });
    }
    if (wrapped.endpoint === 'current') {
      return success(body.rpcId, currentSelectionFor(wrapped.payload?.sessionId));
    }
    if (wrapped.endpoint === 'describe') {
      const ctx = ctxRef;
      if (ctx === undefined) return failure(body.rpcId, 'not-ready', 'host context unavailable');
      return success(body.rpcId, await describeCurrent(ctx, sessionId));
    }
    if (wrapped.endpoint === 'pickFile') {
      return success(body.rpcId, await pickNative());
    }
    return failure(body.rpcId, 'unknown-endpoint', `unknown endpoint ${wrapped.endpoint}`);
  } catch (error) {
    return failure(body.rpcId, 'model-rotation-failed', String(error?.message ?? error));
  }
}

let ctxRef = undefined;

export function apply(ctx) {
  ctxRef = ctx;
  persistConfig(config);
  ctx.logger?.info?.(`[model-rotation] config: ${JSON.stringify({ enabled: config.enabled, order: config.order.length, maxCycles: config.maxCycles })}`);
  registerRecovery(ctx);
  registerErrorWatch(ctx);
  registerSelectionHygiene(ctx);
  // Compatibility layers (v0.17.0), both on the injected llm service only:
  //  - metadata-less adapters (e.g. orcaterm) get a fallback contextWindow so
  //    switches TO them and compaction pricing work;
  //  - compaction summary streams fall back to the destination / rotation
  //    routes when the previous answering route is dead.
  installModelInfoFallback(ctx);
  installCompactionResilience(ctx);

  ctx.inject(['connection'], (scope) => {
    scope.effect(() => {
      const dispose = scope.connection.fetch.register({
        path: RPC_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handleRpc(request),
      });
      ctx.logger?.info?.(`[model-rotation] RPC registered: ${RPC_PATH}`);
      return () => dispose();
    }, 'model-rotation: RPC route');
  });
}
