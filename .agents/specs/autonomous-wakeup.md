# 自主唤醒与上下文注入规范

## 目标与核心理念

让各宿主（`dsh`、`pi`、`agy`、`codex`）中的 Agent 能够通过**可复用、可持久化的脚本**持续推进长程工作，同时彻底扭转传统事件驱动的中断模型：

1. **唯一硬约束**：外部通讯平台（如 QQ 等，由 `qq-cli` 等本地基建 CLI 接入）只能提供或注入上下文，**绝不能直接触发 Agent Followup**。Followup 在且仅在 Agent 自己预设的规则判定满足时触发。
2. **最大自由度**：
   - 不限制脚本语言、内部逻辑或外部命令调用（JS/TS、Python、Shell、可执行文件均可，自由调用 `qq-cli`、git、curl、文件系统等）。
   - 不强制把逻辑拆成僵硬的 DSL 或固定模板：既支持把「上下文构造脚本」与「触发判定规则脚本」拆开多对多复用，也允许单脚本合一完成采集、判断和上下文组装。
   - 不默认施加不可绕过的硬配额/强冷却去限制 Agent 的工作节奏；超时、冷却、频率上限等均作为**可选配置**暴露。

## 核心概念与持久化资产

### 1. 脚本资产（Reusable Scripts）

脚本以透明文件持久化落盘，**存放路径完全由 Agent 自主决定**（项目内目录、个人长期脚本库或任意合法路径均可）；仅当 Agent 通过工具保存脚本且省略路径时，才写入各宿主插件默认数据目录（如 DSH `$DSH_PROFILE_DIR`、AGY `$PLUGIN_DATA` / `~/.gemini/noema-wakeup`、Pi `~/.pi/agent/noema-wakeup`、Codex `~/.noema-wakeup/codex` 下的 `scripts/`）。插件只在运行态仓储（DSH `ctx.storageDomain`；Pi / AGY / Codex `JsonFileWakeupRepository`）中保存轻量元数据注册表（`scriptId` → `path` / `command`、描述、标签、参数说明），不锁死脚本源码位置：

- **规则脚本（Trigger Script）**：决定是否唤醒、执行什么动作（`noop` / `stage` / `inject` / `followup` / `steer`）、更新哪些持久化状态，以及何时再次运行。
- **上下文脚本（Context Script）**：负责采集并构造拟注入给 Agent 的上下文（例如调用 `qq-cli` 拉取群聊片段、`himalaya message read` 读取命中的邮件正文、或读取项目状态）。可独立注册并在多条规则间复用。
- **合一脚本**：当逻辑简单时，单份脚本可直接同时完成数据拉取、规则判定与上下文输出，无需强制拆分。
- **直接引用**：规则也可直接引用任意文件路径或命令行，不强制先在注册表中登记。

### 2. 通用外部通道（External Context Channel）

插件不包含任何平台专属代码，通过两类完全泛化的原语接管所有本地基建 CLI（如 `qq-cli`、`himalaya`、`lark-cli`、`gh`、`fswatch` 等）：

- **唯一只写上下文入口（`ingestContextEvent`）**：挂载在插件服务（`ctx.wakeup`）上，接收标准化 `ContextEvent`（`{ source, type?, payload, dedupeKey?, occurredAt? }`）。调用该入口**绝不直接触发 `agent.followup()` / `agent.steer()`**，仅匹配订阅该 `source` 的规则并驱动对应规则脚本评估。
- **通用托管流源（Managed Stream Source）**：持久化配置的前台持续输出命令或自定义包装脚本（如 `qq-cli event watch --continuous`、`lark-cli event consume`、`fswatch`、`tail -f`），支持 `parseMode: 'ndjson' | 'line'`、可选退避重启及插件卸载时 `SIGINT` 优雅退出。插件仅负责进程托管并把每条输出转为 `ContextEvent` 喂给 `ingestContextEvent()`。

### 3. 规则实例（Persistent Rule Binding）

每条持久化规则记录保存在宿主仓储中（DSH `ctx.storageDomain`；Pi / AGY / Codex `JsonFileWakeupRepository`），进程重启后自动恢复：

- `id`：规则唯一标识。
- `name` / `description`：人类与 Agent 可读的用途说明。
- `enabled`：启用状态（`active` / `paused` / `completed`）。
- `target`：目标 Session 策略。默认绑定创建该规则的当前 Session（`{ kind: 'session', sessionId }`），同时支持显式指定其他已有 Session ID 或 `{ kind: 'new' }`（每次唤醒新建 Session；DSH 走 `sessionController`，AGY App Sidecar 走 `agentapi new-conversation`，Pi / Codex 单会话扩展暂不支持 `kind: 'new'`）。
- `trigger`：指向可复用规则脚本的引用（脚本 ID、路径或直接命令）及该实例绑定的 `params`（任意 JSON，便于同一份脚本以不同参数复用，如不同 QQ 群号、邮箱账号或关键词）。
- `contextProviders`（可选）：一组可复用上下文脚本引用及参数；仅在规则决定注入或唤醒时按需延迟执行（Lazy Materialization），`noop` 时零开销。
- `drivers`：允许触发该规则脚本评估的驱动集合（可组合）：
  - `interval` / `cron` / `once`：定时或延迟驱动（天然覆盖 `himalaya`、`gh` 等拉取型 CLI）；脚本也可通过返回 `nextRunAfterMs` 动态覆盖下次调度时间（实现防抖、退避、自适应巡检）。
  - `turn_end`：目标 Session 结束一轮后触发评估，支持无外部平台依赖的自主续跑。
  - `event`：监听指定 `source`（支持精确匹配或通配前缀）的 `ContextEvent` 到达后触发评估；支持可选 `batchWindowMs`（默认 `0` 立即评估；设为正毫秒数时将窗口内高频事件合批放进 `incomingEvents[]` 一次性评估）。
- `state`：脚本自持的任意 JSON 持久化状态（如 `qq-cli` 消费游标、`himalaya` 已读信封 ID、防抖窗口时间戳、任务阶段标记），由插件在每次评估后原子写回。
- `limits`（可选护栏策略）：
  - 插件层仅保留两项底线保护：**单次脚本执行超时兜底**（默认 `30_000ms`，允许单条规则显式覆写调大或调小）与**人类全局暂停开关**（Plugin Config `paused`）。
  - `cooldownMs`、`maxWakeupsPerHour`、`ttlAt`、`maxConsecutiveErrors` 默认**不限制**，完全由 Agent 在规则中按需自声明或用户在插件配置中按需启用。

## 脚本 I/O 契约

插件通过子进程执行脚本：向 `stdin` 传入单个 JSON 对象，从 `stdout` 读取单个 JSON 对象（`stderr` 记录到最近执行日志供调试，不污染决策输出）。

### 输入（stdin）

```ts
interface WakeupScriptInput {
  ruleId: string
  sessionId: string
  now: string
  triggerKind: 'timer' | 'turn_end' | 'event' | 'manual' | 'dry_run'
  params: Record<string, unknown>
  state: Record<string, unknown>
  stagedContextCount: number
  incomingEvents?: unknown[]
}
```

### 输出（stdout）

```ts
interface WakeupScriptDecision {
  /** 默认 noop */
  action: 'noop' | 'stage' | 'inject' | 'followup' | 'steer'
  /** 若提供则整体替换规则持久化 state；省略则保持原 state 不变 */
  nextState?: Record<string, unknown>
  /** 本次直接输出的上下文内容（文本或带标题的结构化块） */
  context?: string | Array<{ title: string; content: string }>
  /** 可选：动态指定本次需要额外调用哪些可复用 Context Script 及参数 */
  invokeContexts?: Array<{ script: string; params?: Record<string, unknown> }>
  /** action 为 followup / steer 时的主消息或唤醒说明 */
  prompt?: string
  /** 是否在本次 followup 时一并消费并注入该 Session/规则暂存的 staged 上下文，默认 true */
  flushStagedContext?: boolean
  /** 动态覆盖下次调度延迟（毫秒），便于防抖或指数退避 */
  nextRunAfterMs?: number
  /** 为 true 时将规则置为 completed，不再继续调度 */
  deactivate?: boolean
}
```

> **宽松容错**：若脚本返回空 stdout 且退出码为 0，视为 `{ action: 'noop' }`；退出码非 0 或 JSON 解析失败时记录错误详情（含 stderr 截断片段），**不触发 Followup**，且不破坏原有 `state`。

## 动作语义与上下文注入流程

| `action` | 是否唤醒 Agent | 宿主动作语义 |
| --- | --- | --- |
| `noop` | 否 | 仅持久化 `nextState` 与动态调度时间，零 Token 消耗。 |
| `stage` | 否 | 将本次构造的上下文写入持久化暂存区（Staged Context Buffer），不打扰运行中或休眠中的 Agent；待后续某条规则触发 `followup` 时一并折叠注入。 |
| `inject` | 否 | 若目标会话支持非唤醒注入（DSH `agent.inject()`、Pi `sendMessage({ triggerTurn: false })`、AGY `PreInvocation` Hook、Codex `UserPromptSubmit` Hook），供下一推理步或下一轮参考；若目标 Agent 未激活或不支持直注，自动降级为 `stage` 暂存（避免为不唤醒的上下文强行加载 Session）。 |
| `followup` | **是** | 1) 按需执行关联的 Context Scripts 延迟物化上下文；2) 合并本次上下文与待消费的 `staged` 上下文；3) 附带唤醒元信息（`ruleId`、`triggerKind`、原因）；4) 目标 Session 若未激活则按宿主能力恢复并唤醒开启新 turn。 |
| `steer` | **是** | 同 `followup` 组装上下文与恢复逻辑，调用宿主 `steer` 原语（运行中在下一 step 边界介入，休眠时直接唤醒；不支持异步 mid-step steer 的宿主如 AGY / Codex 退化为排队唤醒）。 |

> **各宿主唤醒派发差异**：DSH 与 Pi 支持同进程内直调 `agent.followup()` / `pi.sendUserMessage()`；Codex 走独立常驻 daemon + `codex queue --resume` 及 `Stop` Hook；AGY App Sidecar 直接使用 `agentapi`，而在用户终端直接启动的 `agy CLI` 中，MCP 子进程与 Hooks 均无法拿到 `ANTIGRAVITY_LS_ADDRESS` / `CSRF`，空闲后台 `followup` 自动降级进 `PreInvocation` 队列、`turn_end` 走 `Stop` Hook（详见 [cross-harness-runtime.md](../evidence/cross-harness-runtime.md)）。后续由单一中心 `noema daemon` 统一纳管跨宿主调度与托管 L0 会话，见 [central-daemon.md](central-daemon.md)。

**防重入约定**：同一目标 Session 上，若该规则触发的上一轮尚未结束（以宿主 turn 结束信号为准：DSH `turn/end`、Pi `agent_end`、AGY / Codex `Stop` Hook），默认等待其收敛后再派发新的 `followup`，避免同一规则在 Agent 处理中重复堆叠唤醒（`steer` 除外）。

## Agent 工具面（最小必要原语）

遵循「最小上下文、行为导向、有界输出、支持试跑」设计原则，核心暴露 6 个唤醒工具（另配合 3 个跨 Harness 委派工具 `delegate_spawn` / `delegate_send` / `delegate_manage`，详见 [002-cross-harness-delegation.md](../proposals/002-cross-harness-delegation.md)）：

- `wakeup_script_manage`：注册/保存（支持自定义任意路径或省略路径落盘默认目录）、列出、读取或删除可复用脚本资产元数据。
- `wakeup_source_manage`：创建、更新、列出、启停或删除通用托管流源（Managed Stream Source，`ndjson`/`line`）。
- `wakeup_rule_put`：创建或更新持久化规则绑定（驱动、脚本引用、参数、初始 state、目标 Session、可选限制）。
- `wakeup_rule_list`：列出全部规则，或传入可选 `id` 查看单条规则详情（含持久化 `state`、暂存上下文条数及最近一次评估结果）。
- `wakeup_rule_control`：暂停、恢复、删除规则，或手动触发一次评估。
- `wakeup_rule_test`：**Dry-run 试跑**——真实执行一次规则脚本与关联上下文脚本，返回解析后的 `decision`、拟注入上下文预览、耗时与 `stderr`，但**不发送 `followup`/`inject`、不覆盖真实 `state`**。

> **最小上下文与有界输出**：`delegate_manage(action: "list")` 与 `wakeup_rule_list` 默认返回轻量摘要并收敛作用域/已结束记录；`close`/`cancel`/`abort` 返回轻量回执并支持批量关闭与 `prune` 清理；`read_output` 支持 `offset`/`maxChars`/`tail` 有界分页；`wakeup_rule_test` 去除了上下文重复输出；`delegation_notify` 默认裁剪短预览并提示按需分段读取；四套宿主适配器统一使用紧凑 `JSON.stringify`。后续演进见 [todos/central-daemon.md](../todos/central-daemon.md)。

## 验收标准

1. **只注入不唤醒隔离**：通过 `stage` 或 `inject` 注入任意量级外部上下文（如 `qq-cli` 拉取的群消息），在无规则返回 `followup`/`steer` 时，目标 Agent 的 turn 数严格为 0。
2. **规则复用**：同一份脚本文件（如 QQ 群消息监听脚本）可通过不同 `params` 绑定到多条规则实例，且各自的持久化 `state`（如各自群游标）互不干扰。
3. **重启持久化**：创建规则并产生游标 `state` 后重启 DSH 宿主，规则定义、持久化 `state`、暂存上下文与下次调度均自动恢复，不丢失、不回退游标。
4. **休眠/卸载 Session 唤醒**：目标 Session 处于 idle 或已从内存卸载时，规则返回 `followup` 可成功恢复 Session 并将组装后的上下文注入新一轮对话。
5. **自主持续工作闭环**：Agent 能在对话中自行编写脚本、用 `wakeup_rule_test` 验证、注册规则并结束当前轮；后续条件满足时自动被唤醒并携带预设上下文继续推进，完成后可自行停用或修改该规则。
6. **自由度验证**：支持至少两种不同语言的脚本（如 Node JS/ESM 与 Shell/Python 脚本调用本地 CLI）按同一 I/O 契约运行。
