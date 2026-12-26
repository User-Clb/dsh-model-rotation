# dsh-model-rotation

[中文](#中文说明) | [English](#english)

---

## 中文说明

**DSH（DeepSeek Harness）模型轮换兜底插件**：模型请求在**重试次数超过最大次数后**，或遇到**模型侧故障**（额度用尽、429、soft_rate、限流、超时、上游不可用等）时，按预设的**跨平台模型顺序**循环轮流切换继续运行，直到成功，或短时间内所有模型都不可用为止。

### 功能特性

- **精确的重试边界协作**：与官方 `@deepseek-ai/dsh-llm-retry` 无缝配合——重试预算内不打扰（由官方重试器自行结算），**预算耗尽或故障码不可重试时才接管**，切换模型后在同一 turn 内重跑失败的 step。
- **全码路故障捕获**：按稳定故障码路由（`QUOTA` / `ACCOUNT_QUOTA` / `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT` / `AUTH` / `MISSING_CREDENTIAL` / `INVALID_CREDENTIAL` / `EMPTY_RESPONSE` / `NO_ADAPTER` …），并叠加措辞兜底识别：
  - `429`、`soft_rate`、`额度已用尽`、`额度不足`、`余额不足`、`配额`
  - `temporarily set aside`、`soonest returns in`、`upstream`、`no available channel`、`无可用渠道`
  - 连接重置 / 拒绝 / 超时、`socket hang up`、`bad gateway`、空响应等
  - `CONTEXT_WINDOW_EXCEEDED`（上下文超限，归 compaction 管）与用户取消**不触发**轮换
- **切换兼容层（v0.17.0）**：
  - **缺省上下文容量兜底**：某些适配器不声明 `contextWindow`（如 orcaterm-model-proxy），切到它们时内核 compaction 会以 `no context capacity` 直接拒绝。本插件在 `ctx.llm.resolveModelInfo` 外层为「未声明 context」的模型补上保守的 `contextWindow`（1,000,000 token），使 **切到该模型** 与 **从该模型切出** 都能被正确计价；
  - **摘要路由自适应回退**：切换时若旧「最后回答的模型」处于限流/冷却/额度耗尽/已从目录移除，内核摘要调用会失败并报 `MODEL_SWITCH_COMPACTION_FAILED`。本插件只包装 `purpose === "compaction"` 的 `ctx.llm.stream`：先在**目标模型**上重试同一次摘要，再依次尝试轮换列表中的候选（每次调用有界），首个成功结果原样回放；全部失败才回放原错误，其他用途的 LLM 调用完全不受影响；
  - **不再误封目标**：只有目标自身容量不足（`no context capacity` / `summary is not smaller`）才记为 blocked；摘要路由故障不再污染候选列表；轮换候选耗尽时会写入停止原因而不是静默退出；
  - **双通道去重**：同一失败先经 `agent/request-error` 瀑布处理，再由 `agent/error` 上报时只轮换一次（防止一次 429 连写两个 `model/selection`）；本地池冷却 `[wb-cn-cooldown]` 不再空转一次「换账号重试」。
- **同路由重试限流（v0.17.1）**：重试策略（dsh-retry-policy 默认 20 次×10s）仍在预算内时先由它重试；本插件在 `agent/request-error` 瀑布最外层前置「重试调速器」，同一 turn/step/路由/错误码的失败超过允许次数后不再等满 20 次：`TIMEOUT`（含流空闲 300s 超时）只给 1 次重试，`SERVER`/`TRANSPORT`/`RATE_LIMIT` 等给 2 次，随后**立即切到下一个模型并继续当前 step**；WorkBuddy 本地池冷却且 `providerRetryAfterMs` 很长时 0 次重试直接轮换。换新路由、新 step 或新 turn 后预算重新计算。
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
dsh plugin --profile desktop add "https://github.com/User-Clb/dsh-model-rotation/archive/refs/heads/main.tar.gz"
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

**逐行推理等级**：轮换列表每一行都可单独设置推理等级，面板下拉直接选。选择随该行模型一起持久化，轮换到它时作为请求的推理等级发出——以模型实际支持为准：切换时先解析该模型能力，支持就按设置发，不支持就退化为适配器默认值（完全不支持推理的模型则不带 effort），不会因为无效的 effort id 让请求失败。

### 工作原理

```
模型请求失败
   │
   ▼
agent/request-error 瀑布
   │
   ├─ dsh-llm-retry（上游）：预算内 → 自行结算 {kind:'retry'}，本插件收不到事件
   │                          （重试次数内不轮换）
   ▼
预算耗尽 / 不可重试码 / 无策略 → next() 委托下游
   │
   ▼
dsh-model-rotation（下游，本地 patch 层天然在其后）
   ├─ 故障分类（码路由 + 措辞兜底）→ 非模型侧故障 → 继续委托（原样上报）
   ├─ 读取当前生效模型（四层解析链）→ 定位列表下标 → 取下一行
   ├─ 循环预算检查（窗口内完整轮数 < maxCycles？）
   └─ 写入官方同款 model/selection 持久化事件 → 返回 {kind:'retry'}
        │
        ▼
   循环重建请求（agent/request 监听器钉住新路由）→ 用新模型重跑该 step
```

### 许可证

MIT

---

## English

**Model rotation fallback plugin for DSH (DeepSeek Harness)**: when a model request exhausts its retry budget, or fails with a model-side problem (quota exhausted, 429, soft_rate, rate limiting, timeouts, upstream outages), it rotates through a preset **cross-platform model list** in order, re-running the failed step until one model succeeds — or until every model has been tried within the window.

### Highlights

- **Exact retry-boundary cooperation**: sits downstream of the official `@deepseek-ai/dsh-llm-retry` on the `agent/request-error` waterfall. In-budget retries are settled upstream and never reach this plugin; only exhausted budgets / ineligible codes take the rotation path.
- **Full failure coverage**: stable code routing (`QUOTA`, `ACCOUNT_QUOTA`, `RATE_LIMIT`, `SERVER`, `TIMEOUT`, `TRANSPORT`, `AUTH`, …) plus message-wording fallback (`429`, `soft_rate`, quota/balance wording in English and Chinese, connection resets, empty responses…). Context-window overruns and user cancellation do not rotate.
- **Switch compatibility layer (v0.17.0)**:
  - missing `contextWindow` metadata (e.g. orcaterm-model-proxy) is filled with a fallback window on `ctx.llm.resolveModelInfo`, so switching to/from such a model can be priced by compaction;
  - for `purpose === "compaction"` only, `ctx.llm.stream` is wrapped: a failed summary on the dead "last answered" route is retried on the destination model and then on bounded rotation-list fallbacks; the first healthy summary is replayed, otherwise the original failure is preserved;
  - only destination-side compaction refusals block a route; summariser-route failures no longer poison candidates; an exhausted candidate list records a visible stop reason;
  - one failure rotates once across the waterfall and emit channels (dedupe), and a local pool cooldown skips the pointless account-pool retry.
- **Same-route retry governor (v0.17.1)**: a prepended `agent/request-error` governor caps how long one dead route may hold a step. TIMEOUT (including the 300 s stream idle timeout) gets 1 delegated retry, SERVER/TRANSPORT/RATE_LIMIT 2, then the plugin rotates immediately and continues the step; a WorkBuddy local pool cooldown with a long retry-after rotates with zero retries. Fresh route/step/turn resets the budget.
- **Cross-platform catalog**: reads every configured provider through `ctx.llm.listProviders()` / `listModels()`; freely mix DeepSeek, WorkBuddy, NVIDIA NIM, AMD, OpenRouter, Zhipu, iFlytek and more in one ordered list.
- **Cycle budget**: one round = every model tried once. After `maxCycles` (default 3) complete rounds within `cycleWindowMs` (default 30 min), rotation stops and the failure surfaces normally. A reset button clears the record.
- **In-composer panel**: enable switch, cycle settings, drag-sortable list with add/remove, and the reset button — all inside the composer's activity area.
- **Inline "use" button (start model)**: any row in the rotation list can be set as the session's active model in one click — synced to the composer model picker; the next rotation continues from the row AFTER it, effectively choosing the rotation start point.
- **Synced with the model picker**: rotation writes the same durable `model/selection` event as the official `session.selectModel` RPC, so the composer model seat, `/model` popup and session projections follow automatically; the currently effective model is marked with a green dot in the list.

### Install / Configure

See the Chinese section above — the layout is identical; config lives in `~/.dsh/model-rotation.json` and the profile patch needs the two insert rows (`dsh-model-rotation` host row + client row).

### License

MIT
