# dsh-model-rotation

[中文](#中文说明) | [English](#english)

---

## 中文说明

**DSH（DeepSeek Harness）模型轮换兜底插件**：模型请求失败后**先把同一路由的重试预算跑完（默认 20 次 × 10s）**，预算耗尽（或内核按 `retryAfter` 规则放弃重试）后按预设的**跨平台模型顺序**循环轮流切换继续运行，直到成功，或短时间内所有模型都不可用为止。v0.19.0 起准备阶段失败（如 `MODEL_SWITCH_COMPACTION_FAILED`）也在轮换路由后重新派发失败的 turn（上限 4 次，已执行工具的 turn 用「继续」续跑）；v0.18.1 起捕获**全部运行期失败**：不再只认固定的模型侧码/文案，任何没有被显式忽略的失败（含 `PI_AI_ERROR` 拒答正文、`STREAM_CLOSED`、`MALFORMED_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`CONTENT_REFUSED`、额度/鉴权/模型不可用、未知的自定义码与文案）在重试耗尽后都会轮换。

> **v0.18.1 · 适配 DSH 0.4.0-rc.1 内核**：0.4.0-rc.1 删除了旧的 `agent/request-error` 事件，恢复入口改为 `agent/request-finish` waterfall。本插件恢复监听以 `{ prepend: true }` 注册在最外层，但**先 `await next()` 把同一路由的重试交给 `dsh-llm-retry`（重试策略由 `dsh-retry-policy` v0.4.0 配置：默认 20 次 / 10s，码表覆盖全部 42 个运行期失败码）**，下游返回 `{ kind: 'retry' }` 就原样放行；只有下游放弃（预算耗尽、码表外、或 `providerRetryAfterMs > maxDelayMs` 被内核按设计零重试跳过）才轮换，并原地改写本 step 冻结的 selection 后返回 `{ kind: 'retry' }`，内核在同一 step 内直接换模型续跑。v0.18.1 把分类器从「白名单才轮换、其余 ignore」改为「**未知运行期失败默认 ROTATE**」，并补齐 `PI_AI_ERROR`、`STREAM_CLOSED`、`MALFORMED_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`CONTENT_REFUSED`、`QUOTA_EXCEEDED`、`UNKNOWN_MODEL` 等码；上游拒答/内容审核文案不再被当成用户取消而忽略。v0.17.1 的「同路由重试调速器」保持移除。

### 功能特性

- **先重试、后轮换（v0.18.0，v0.18.1 延续）**：与官方 `@deepseek-ai/dsh-llm-retry` 的配合在 `agent/request-finish` waterfall 上完成——本插件在**最外层**接收失败，立即 `await next()` 让重试机制（`dsh-llm-retry` + `dsh-retry-policy`，默认 20 次 / 10s，码表覆盖全部 42 个运行期失败码）先跑；它回答 `{ kind: 'retry' }`（预算内）就直接透传、不轮换；它回答 `undefined`（预算耗尽、故障码不在自定义码表内、或 429 冷却时长超过 `maxDelayMs` 被 normal 模式零重试跳过）才接管：可选的一次 WorkBuddy 账号池重试，然后切到轮换列表下一项，同一 turn/step 立即用新模型续跑。
- **为什么必须 prepend（最外层）**：`dsh-connect-workbuddy` 也在该事件上用 `prepend` 注册了冷却等待监听器；遇到它自己的 `[wb-cn-cooldown]` 且选择不等（`autoWaitForReset` 关闭，或等待超过其 18e6 ms 上限）时它直接 `return`、**不调用 `next()`**。如果本插件用普通 push 注册在内层，这类失败根本到不了轮换。放在最外层并主动把决定权交给下游，既不会被任何内层否决挡住，也不抢重试插件的活。
- **全码路故障捕获（v0.18.1 全量）**：显式识别 `RATE_LIMIT` / `QUOTA` / `ACCOUNT_QUOTA` / `QUOTA_EXCEEDED` / `SERVER` / `TIMEOUT` / `TRANSPORT` / `PROTOCOL` / `NETWORK` / `BAD_GATEWAY` / `GATEWAY_TIMEOUT` / `AUTH` / `ACCOUNT_SIGN_IN_REQUIRED` / `ACCOUNT_TOKEN_INVALID` / `MISSING_CREDENTIAL` / `INVALID_CREDENTIAL` / `EMPTY_RESPONSE` / `STREAM_CLOSED` / `MALFORMED_RESPONSE` / `INVALID_TOOL_ARGUMENTS` / `PI_AI_ERROR` / `CONTENT_REFUSED` / `UNSUPPORTED_REASONING_EFFORT` / `UNSUPPORTED_CONTENT` / `UNSUPPORTED_OPTION` / `INVALID_CONFIG` / `INVALID_RESPONSE` / `NO_ADAPTER` / `MODEL_UNSUPPORTED` / `UNKNOWN_MODEL` / `INVALID_MODEL_*` / `MODEL_SWITCH_COMPACTION_FAILED` / `INVALID_REQUEST` / `CONTEXT_WINDOW_EXCEEDED` / `UNKNOWN`，并叠加措辞兜底识别：
  - `429`、`soft_rate`、`额度已用尽`、`额度不足`、`余额不足`、`配额`
  - `temporarily set aside`、`soonest returns in`、`upstream`、`no available channel`、`无可用渠道`
  - 连接重置 / 拒绝 / 超时、`socket hang up`、`bad gateway`、空响应等
  - **未知运行期失败默认轮换（v0.18.1）**：任何带 failure 对象的失败，只要不是显式忽略的，`classifyFailure` 一律返回 `ROTATE`——包括没见过的码、没见过的文案、`PI_AI_ERROR` 的拒答正文（如「抱歉，我无法提供关于您提问内容的建议……」）与 `pending`/`deferred` 终态；上游内容审核/拒答不再被当成用户取消
  - 只有**真正的取消与结构性失败**不触发轮换：`ABORTED`、`IMAGE_OFFLOAD_REQUIRED`、用户取消/停止类文案（「用户取消」「request was aborted」「上下文压缩中」）、内核不变量（`agent/request proposed X after step preparation fixed Y` 等，见 `INTERNAL_INVARIANT_TEXT`）；等待下游重试期间用户取消同样不轮换
- **切换兼容层（v0.17.0）**：
  - **缺省上下文容量兜底**：某些适配器不声明 `contextWindow`（如 orcaterm-model-proxy），切到它们时内核 compaction 会以 `no context capacity` 直接拒绝。本插件在 `ctx.llm.resolveModelInfo` 外层为「未声明 context」的模型补上保守的 `contextWindow`（1,000,000 token），使 **切到该模型** 与 **从该模型切出** 都能被正确计价；
  - **摘要路由自适应回退**：切换时若旧「最后回答的模型」处于限流/冷却/额度耗尽/已从目录移除，内核摘要调用会失败并报 `MODEL_SWITCH_COMPACTION_FAILED`。本插件只包装 `purpose === "compaction"` 的 `ctx.llm.stream`：先在**目标模型**上重试同一次摘要，再依次尝试轮换列表中的候选（每次调用有界），首个成功结果原样回放；全部失败才回放原错误，其他用途的 LLM 调用完全不受影响；
  - **不再误封目标**：只有目标自身容量不足（`no context capacity` / `summary is not smaller`）才记为 blocked；摘要路由故障不再污染候选列表；轮换候选耗尽时会写入停止原因而不是静默退出；
  - **双通道去重**：同一失败先经 `agent/request-finish` waterfall 处理，再由 `agent/error` 上报时只轮换一次（防止一次 429 连写两个 `model/selection`）；本地池冷却 `[wb-cn-cooldown]` 不空转一次「换账号重试」。
- **`agent/error` 兜底通道**：适配器预检抛错（账号额度、登录失效、凭证被拒，以及 step 准备阶段/请求流开始前的失败）不经过 `agent/request-finish` waterfall，只会以 `agent/error` emit 上报。emit 不携带重试决定、当轮已丢，所以这条通道只负责把持久化路由切到下一个可用模型（下一次请求/下一条消息生效），不消耗轮换预算去重抛。分类与新规则一致：非忽略即轮换；前置 `prepareRequest` 的校验抛错（`agent/request` waterfall 或 `prepareCall` 抛出，如 `UNKNOWN_MODEL`、`MODEL_SWITCH_COMPACTION_FAILED`、`UNSUPPORTED_REASONING_EFFORT`）属于内核在 waterfall 之外直接 `throwError` 的路径，当前无法原地续跑，只能切下一次请求使用的路由。
- **移除 v0.17.1 governor**：重试的次数与节奏只由重试策略决定；本插件不再在预算中途插队截断，只在重试机制放弃后接手。
- **跨平台模型目录**：从 `ctx.llm.listProviders()` + `listModels()` 读取所有已配置平台的全部模型（DeepSeek 官方 / WorkBuddy / NVIDIA NIM / AMD / OpenRouter / 智谱 / 讯飞 / 硅基流动……），一个列表自由混排。
- **循环兜底机制**：一轮 = 列表里每个模型都试过一次；默认 **30 分钟窗口内完成 3 轮完整循环**即停止继续轮换（= 短期内所有模型都不可用），失败按原样上报。「重置循环记录」一键清零恢复预算。
- **输入框内组件**：面板直接挂在 composer 活动区——总开关、循环上限/窗口设置、模型列表、添加/移除、拖动排序、重置按钮，全部就地完成。
- **与模型选择列表联动**：
  - 轮换切换走官方 `session.selectModel` 同一条持久化路径（`model/selection` 事件 + modelSelection 投影），composer 模型座位、`/model` 弹窗、会话投影**自动跟随显示新模型**；
  - 列表内当前实际生效的模型以**绿色圆点**实时标识，轮换到哪行圆点跟到哪行；
  - 当前模型解析链与 session-controller 一致：投影 pending → lastUsed → 请求头 → 部署默认模型，全新会话也能正确显示。
- **行内「使用」按钮（起始模型）**：把轮换列表中的任一行直接设为当前使用模型——自动同步到 composer 的模型下拉选择；下一次故障轮换从该行的**下一个**继续，等于手动指定轮换起点。

### 安装

#### 方式一：从本仓库（本地 link）

```powershell
# 1. 克隆到本地
git clone https://github.com/User-Clb/dsh-model-rotation.git "$env:USERPROFILE\.dsh\local-plugins\dsh-model-rotation"

# 2. 建 junction 进 desktop profile 的 node_modules
cmd /c mklink /J "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-model-rotation" "$env:USERPROFILE\.dsh\local-plugins\dsh-model-rotation"
```

#### 方式二：作为 profile 依赖安装

```powershell
# 固定到某个发布 tag（推荐，便于回滚）
dsh plugin --profile desktop add "github:User-Clb/dsh-model-rotation#v0.19.0"
# 或跟 main
dsh plugin --profile desktop add "github:User-Clb/dsh-model-rotation"
```

然后在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾追加：

```yaml
- insert:
    - id: dsh-model-rotation
      name: dsh-model-rotation
      inject: [llm, agents, sessionProjections]
    - id: dsh-model-rotation-client
      name: dsh-model-rotation
```

重启 DSH。输入框右侧出现「模型轮换」开关即安装成功。

### 配置

配置持久化在 `~/.dsh/model-rotation.json`（面板修改自动保存）：

```json
{
  "enabled": true,
  "order": [
    { "provider": "workbuddy", "model": "deepseek-v4.1-flash" },
    { "provider": "nvapi", "model": "z-ai/glm-5.3-flash", "reasoningEffort": "high" },
    { "provider": "bigmodel", "model": "glm-4.7-flash" }
  ],
  "maxCycles": 3,
  "cycleWindowMs": 1800000,
  "catalog": []
}
```

| 字段 | 含义 |
|---|---|
| `enabled` | 总开关；关闭时使用模型选择列表单选的模型 |
| `order` | 轮换顺序（跨平台 provider/model 对，可含 reasoningEffort） |
| `maxCycles` | 窗口内允许的完整循环轮数上限（默认 3） |
| `cycleWindowMs` | 循环窗口时长（默认 30 分钟） |
| `catalog` | 面板展示用的目录快照（自动维护） |

**逐行推理等级**：轮换列表每一行都可单独设置推理等级，面板下拉直接选。选择随该行模型一起持久化，轮换到它时作为请求的推理等级发出——以模型实际支持为准：切换时先解析该模型能力，支持就按设置发，不支持就退化为适配器默认值（完全不支持推理的模型则不带 effort），不会因为无效的推理等级导致请求失败。

### 工作原理

```
模型请求失败
   │
   ▼
agent/request-finish waterfall（0.4.0-rc.1 的恢复入口；hooks 最外层先执行）
   │
   ├─ dsh-model-rotation（prepend，最外层）
   │     1) 过滤：非 error/aborted、用户取消、结构性码、内核不变量 → 直接 next()
   │     2) await next() ──► 把决定权先交给下游重试链
   │          ├─ workbuddy cascade（prepend，较晚注册故在内层）
   │          │     仅 [wb-cn-cooldown] 且允许等待时处理；否则直接 return（不调 next）
   │          ├─ dsh-llm-retry（普通 push，最内层）
   │          │     读取 preparedCall.retryPolicy ← dsh-retry-policy v0.4.0（20 次 / 10s，42 个运行期码）
   │          │     预算内：等待后返回 { kind: 'retry' }  ──────────────┐
   │          │     预算耗尽 / 非 retryableCodes / Retry-After>maxDelayMs │
   │          │     → next() → 内核默认 undefined                        │
   │          └──────────────────────────────────────────────────────────┤
   │     3) 下游返回 { kind: 'retry' } → 原样透传，不轮换 ◄──────────────┘
   │        （取消发生在等待期间 → 返回 undefined）
   │     4) 下游 undefined → 故障分类：未显式忽略的失败默认 ROTATE（含 PI_AI_ERROR / 未知码）
   │          ├─ WorkBuddy 账号池有余额且非本地冷却且本 step 未试过 → { kind: 'retry' }（路由不变，适配器换账号）
   │          ├─ 循环预算检查（窗口内完整轮数 < maxCycles）→ 否则 recordStop 并上报
   │          ├─ 定位当前模型下标 → rotateToNext（写入 model/selection 持久化）
   │          └─ applyStepRouteSwap 原地改写本 step 冻结的 decision.selection
   │                成功 → { kind: 'retry' } → 内核 continue，同一 step 用新模型重新 prepareRequest
   │                失败 → 保留持久化轮换，返回 undefined 上报原错误
   │
   └─ 另一条路：preflight / prepareRequest 抛错 → agent/error emit（无重试决定）
         → registerErrorWatch：只切持久化 model/selection，供下一次请求/消息使用（带去重）
```

### 许可证

MIT

---

## English

**Model rotation fallback plugin for DSH (DeepSeek Harness)**: when a model request exhausts its same-route retry budget (default 20 attempts × 10 s), it rotates through a preset **cross-platform model list** in order, re-running the failed step until one model succeeds — or until every model has been tried within the window. Since v0.18.1 it captures **every runtime failure**: not only a fixed list of model-side codes/wording — any failure object that is not explicitly ignored, including `PI_AI_ERROR` refusal bodies, `STREAM_CLOSED`, `MALFORMED_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `CONTENT_REFUSED`, quota/auth/model-availability errors and unknown custom codes or wording, rotates once the retry mechanism declines.

> **v0.18.1 · DSH 0.4.0-rc.1 kernel**: 0.4.0-rc.1 removed the old `agent/request-error` event; recovery now lives on the `agent/request-finish` waterfall. The listener is registered with `{ prepend: true }` (outermost) so no inner listener can silently veto a failure away — but it still delegates FIRST: one `await next()` lets `dsh-llm-retry` (retryPolicy configured by `dsh-retry-policy` v0.4.0, default 20 attempts / 10 s, a code list covering all 42 runtime failure codes) run same-route retries. A downstream `{ kind: 'retry' }` is passed straight through; only a downstream `undefined` — budget exhausted, a code outside a custom list, or a long cooldown above `maxDelayMs` that normal mode deliberately skips — escalates to rotation, which mutates this step's frozen selection in place and returns `{ kind: 'retry' }` so the kernel re-runs the SAME step on the new model. v0.18.1 changes the classifier from a whitelist to **default ROTATE for any unrecognised runtime failure**, adds `PI_AI_ERROR`, `STREAM_CLOSED`, `MALFORMED_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `CONTENT_REFUSED`, `QUOTA_EXCEEDED`, `UNKNOWN_MODEL` and more, and stops treating upstream refusal / moderation wording as a user stop. The v0.17.1 early-cut retry governor stays removed.

### Highlights

- **Retry first, rotate only after (v0.18.0, continued in v0.18.1)**: cooperation happens on the `agent/request-finish` waterfall. This plugin sits outermost, immediately `await next()`s and lets the retry mechanism (`dsh-llm-retry` + `dsh-retry-policy`, default 20 attempts / 10 s with all 42 runtime codes) decide first. A downstream `{ kind: 'retry' }` is passed through untouched; only a downstream `undefined` — budget exhausted, code outside `retryableCodes`, or a long 429 cooldown above `maxDelayMs` that normal mode deliberately does not wait for — escalates: an optional single WorkBuddy account-pool retry, then the next model in the rotation list, continuing the same turn/step immediately.
- **Why prepend (outermost)**: `dsh-connect-workbuddy` also prepends a listener on this event. For its own `[wb-cn-cooldown]` failures, when it will not wait (`autoWaitForReset` off, or delay above its 18e6 ms cap) it returns without calling `next()`. A listener registered with a plain push inside it would never see those failures. Sitting outermost and delegating through `next()` keeps the retry mechanism first while making sure every failure reaches rotation.
- **Full failure coverage (v0.18.1)**: explicit routing for `RATE_LIMIT`, `QUOTA`, `ACCOUNT_QUOTA`, `QUOTA_EXCEEDED`, `SERVER`, `TIMEOUT`, `TRANSPORT`, `PROTOCOL`, `NETWORK`, `BAD_GATEWAY`, `GATEWAY_TIMEOUT`, `AUTH`, `ACCOUNT_SIGN_IN_REQUIRED`, `ACCOUNT_TOKEN_INVALID`, `MISSING_CREDENTIAL`, `INVALID_CREDENTIAL`, `EMPTY_RESPONSE`, `STREAM_CLOSED`, `MALFORMED_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `PI_AI_ERROR`, `CONTENT_REFUSED`, `UNSUPPORTED_REASONING_EFFORT`, `UNSUPPORTED_CONTENT`, `UNSUPPORTED_OPTION`, `INVALID_CONFIG`, `INVALID_RESPONSE`, `NO_ADAPTER`, `MODEL_UNSUPPORTED`, `UNKNOWN_MODEL`, `INVALID_MODEL_*`, `MODEL_SWITCH_COMPACTION_FAILED`, `INVALID_REQUEST`, `CONTEXT_WINDOW_EXCEEDED`, `UNKNOWN`, plus message-wording fallback (`429`, `soft_rate`, quota/balance wording in English and Chinese, connection resets, empty responses…). **Any unrecognised runtime failure defaults to ROTATE**: an unknown code or wording, a `PI_AI_ERROR` upstream refusal body, and `pending`/`deferred` terminal states all rotate. Moderation / refusal text is no longer treated as a user stop. Only real cancellation (`ABORTED`, user-cancel wording, abort while waiting for a downstream retry), the structural `IMAGE_OFFLOAD_REQUIRED` code and kernel invariants are left untouched.
- **Switch compatibility layer (v0.17.0)**:
  - missing `contextWindow` metadata (e.g. orcaterm-model-proxy) is filled with a fallback window on `ctx.llm.resolveModelInfo`, so switching to/from such a model can be priced by compaction;
  - for `purpose === "compaction"` only, `ctx.llm.stream` is wrapped: a failed summary on the dead "last answered" route is retried on the destination model and then on bounded rotation-list fallbacks; the first healthy summary is replayed, otherwise the original failure is preserved;
  - only destination-side compaction refusals block a route; summariser-route failures no longer poison candidates; an exhausted candidate list records a visible stop reason;
  - one failure rotates once across the finish waterfall and emit channels (dedupe), and a local pool cooldown skips the pointless account-pool retry.
- **`agent/error` emit fallback (v0.19.0 re-dispatch)**: adapter preflight rejections and failures thrown before a request enters the waterfall (`prepareRequest` / pre-step, e.g. `UNKNOWN_MODEL`, `MODEL_SWITCH_COMPACTION_FAILED`, `UNSUPPORTED_REASONING_EFFORT`) reach this emit channel. It rotates the durable `model/selection`, then re-enqueues one message on `next-turn` and calls `agent.wake()` so the kernel driver loop re-runs the failed turn on the new route — bounded to 4 attempts per session; if the turn already executed tools, a minimal "继续" continuation is enqueued instead of the original prompt so side effects are not repeated. The same classifier applies (everything not explicitly ignored rotates).
- **Cross-platform catalog**: reads every configured provider through `ctx.llm.listProviders()` / `listModels()`; freely mix DeepSeek, WorkBuddy, NVIDIA NIM, AMD, OpenRouter, Zhipu, iFlytek and more in one ordered list.
- **Cycle budget**: one round = every model tried once. After `maxCycles` (default 3) complete rounds within `cycleWindowMs` (default 30 min), rotation stops and the failure surfaces normally. A reset button clears the record.
- **In-composer panel**: enable switch, cycle settings, drag-sortable list with add/remove, and the reset button — all inside the composer's activity area.
- **Inline "use" button (start model)**: any row in the rotation list can be set as the session's active model in one click — synced to the composer model picker; the next rotation continues from the row AFTER it, effectively choosing the rotation start point.
- **Synced with the model picker**: rotation writes the same durable `model/selection` event as the official `session.selectModel` RPC, so the composer model seat, `/model` popup and session projections follow automatically; the currently effective model is marked with a green dot in the list.

### Install / Configure

See the Chinese section above — the layout is identical; config lives in `~/.dsh/model-rotation.json` and the profile patch needs the two insert rows (`dsh-model-rotation` host row + client row).

### How it works

```
request fails
   │
   ▼
agent/request-finish waterfall (recovery entry in 0.4.0-rc.1; outermost hook first)
   │
   ├─ dsh-model-rotation (prepend, outermost)
   │     1) filter: not error/aborted, cancelled, structural codes, kernel invariant → plain next()
   │     2) await next() ──► give the retry chain the first say
   │          ├─ workbuddy cascade (prepend, registered later → inner)
   │          │     handles only its own [wb-cn-cooldown] when allowed to wait; otherwise returns WITHOUT next()
   │          ├─ dsh-llm-retry (plain push, innermost)
   │          │     reads preparedCall.retryPolicy ← dsh-retry-policy v0.4.0 (20 attempts / 10 s, 42 runtime codes)
   │          │     in budget: waits, returns { kind: 'retry' } ───────────┐
   │          │     budget spent / code not retryable / Retry-After > maxDelayMs
   │          │     → next() → kernel default undefined                    │
   │          └───────────────────────────────────────────────────────────┤
   │     3) downstream { kind: 'retry' } → passed straight through, no rotation ◄─┘
   │        (aborted while waiting → returns undefined)
   │     4) downstream undefined → escalate; any failure not explicitly ignored classifies as ROTATE (incl. PI_AI_ERROR / unknown codes)
   │          ├─ WorkBuddy pool has headroom, not a local cooldown, not yet tried for this step → { kind: 'retry' } (route unchanged; adapter re-ranks accounts)
   │          ├─ cycle budget (complete rounds in window < maxCycles) → else recordStop and surface
   │          ├─ locate current model → rotateToNext (durable model/selection)
   │          └─ applyStepRouteSwap mutates this step's frozen decision.selection in place
   │                success → { kind: 'retry' } → kernel continues, same step re-prepared on the new model
   │                failure → durable rotation kept, original failure surfaced (undefined)
   │
   └─ other path: preflight / prepareRequest throws → agent/error emit (no retry decision)
         → registerErrorWatch: rotate model/selection + re-dispatch failed turn (max 4, deduped)
```

### License

MIT
