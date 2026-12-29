# 提案 002：跨 Harness 多轮子 Agent 委派架构

- **状态**：已采纳（已实现）
- **关联规范**：[autonomous-wakeup.md](../specs/autonomous-wakeup.md)
- **实测依据**：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)
- **核心目标**：让任意挂载 `noema-harness` 的主宿主（`dsh`、`agy`、`pi`、`codex`），都能以统一原语调度同宿主或其他 Harness（如 `dsh → agy`、`agy → pi`、`dsh → codex`、`pi → dsh/agy` 以及任意外部 CLI Agent），支持**异步、持久化、父子多轮双向交互**，同时严守**注意力控制权反转**红线。

---

## 1. 架构取舍：为什么一期不做 Mesh IPC？

| 方案 | 能力与收益 | 复杂度与代价 | 结论 |
| --- | --- | --- | --- |
| **A. 跨进程 Mesh IPC**（节点注册表 + 双向 Unix Socket 联邦） | 可把子会话挂到恰好已打开的另一个桌面 App UI 侧边栏里。 | 需维护节点发现/心跳/僵尸 Socket 清理、多实例路由歧义、断连重连；目标 App 未开时仍需另写冷启动逻辑。 | **一期不做**（保留 `DelegationDriver` 扩展点供未来按需接入）。 |
| **B. 统一 stdio 双向子进程 Driver（+ 可选同宿主原生）** | `pi`（`--mode rpc`）、`agy`（`stream-json` / `acp`）、`dsh`（`--profile headless --patch`）及自定义 CLI 全部通过父进程直持 `stdin/stdout` 管道实现常驻多轮交互。 | 零端口、零 Socket、零服务发现，不要求目标 App 预先打开；子进程退出由 `onExit` 即时感知，语义简洁可靠。 | **一期采纳**。 |

---

## 2. 核心设计原则（与现有红线对齐）

1. **严格遵守注意力控制权反转**：
   - 子 Agent 的任何输出（本轮完成、主动提问、进度摘要、报错或进程退出）**绝不直接触发父 Agent 的 `followup()` / `steer()`**。
   - 所有子端事件统一通过 `WakeupService.ingestContextEvent()` 注入标准 `ContextEvent`（`source: "delegation:<delegationId>"`），由父 Agent 预设（或委派时自动绑定的可编辑）规则脚本决定 `noop` / `stage` / `inject` / `followup` / `steer`。
2. **区分“本轮收敛”与“委派结案”**：
   - 子 Agent 跑完一轮进入 `idle`（保持进程存活与上下文，等待父 Agent 决定继续追问还是结束），而不是自动销毁；仅当父 Agent 显式关闭（`close`）、取消（`cancel`）或进程异常终止时进入终态。
3. **最大自由度与最小护栏**：
   - 内置 `pi`、`agy`、`dsh`、`codex` 四个开箱即用的 Harness Driver，同时提供通用 `custom` Driver（支持常驻 JSONL 或按轮 resume 命令模板），允许接入任意本地 Agent CLI（如自定义 `claude` 或自写脚本）。
   - 护栏默认保持轻量/可选（如透传 `NOEMA_DELEGATION_DEPTH` 供可选 `maxDepth` 检查、可选每轮超时），不硬编码“保姆式”限制。
4. **宿主无关核心边界**：
   - `DelegationService`、持久化模型、`DelegationDriver` 接口、内置 stdio Driver 与工具定义全部放在 `packages/core`；各宿主包（`dsh`、`agy`、`pi`、`codex`）只负责注册新增工具、透传 `sessionId`（以及 `packages/core` 内置零依赖的 `dsh-rpc-plugin`）。

---

## 3. 领域模型与持久化状态机

复用现有 `WakeupRepository` 仓储边界（DSH 走 `ctx.storageDomain` 新增 `delegations` 表，Pi / AGY 走原子 `JsonFileWakeupRepository` 新增 `delegations` 集合）。

### 状态流转

```text
starting ──▶ running ⇄ idle ──▶ closed
                │        │
                ▼        ▼
             failed / cancelled
```

- `starting`：正在拉起子进程并等待就绪（如读取初始 `sessionId`）。
- `running`：子 Agent 正在处理当前轮次（期间父 Agent 仍可按需 `steer` / `follow_up` 或 `abort`）。
- `idle`：当前轮次已收敛（如 Pi 收到 `agent_settled`、AGY 收到 `result`、DSH 收到 `turn/end`），子进程常驻保活，等待父 Agent 下一轮指令或结案。
- `closed`：父 Agent 主动结案并优雅关闭子进程（保留 `remoteSessionId` 以便必要时查阅或后续显式恢复）。
- `cancelled` / `failed`：被父 Agent 强制中止或子进程异常退出。

### 持久化资产：`DelegationRecord`

```ts
export type DelegationHarness = 'pi' | 'agy' | 'dsh' | 'codex' | 'custom'
export type DelegationStatus = 'starting' | 'running' | 'idle' | 'closed' | 'cancelled' | 'failed'

export interface DelegationTurnRecord {
  readonly turnIndex: number
  readonly sentAt: string
  readonly promptPreview: string
  readonly settledAt?: string
  readonly ok?: boolean
  readonly outputPreview?: string
  readonly outputFilePath?: string // 长输出自动落盘避免撑爆状态文件与上下文
  readonly error?: string
}

export interface DelegationRecord {
  readonly id: string
  readonly groupId?: string              // 用于并行 fan-out 批量委派聚合
  readonly parentSessionId: string
  readonly harness: DelegationHarness
  readonly name?: string                 // 人类/Agent 可读角色或任务名
  readonly cwd: string
  readonly model?: string
  readonly extraArgs?: readonly string[] // 透传给目标 Harness 的自定义参数
  readonly customCommand?: readonly string[] // harness === 'custom' 时使用
  readonly status: DelegationStatus
  readonly remoteSessionId?: string      // Pi sessionId / AGY conversation_id / DSH sessionId
  readonly depth: number                 // 递归深度（来自 env NOEMA_DELEGATION_DEPTH + 1）
  readonly notifyRuleId?: string         // 委派时可选自动绑定的唤醒规则 ID
  readonly turns: readonly DelegationTurnRecord[]
  readonly lastError?: string
  readonly createdAt: string
  readonly updatedAt: string
}
```

> **进程重启恢复策略**：宿主重启后，内存中不再持有之前的子进程管道。凡此前记录为 `starting` / `running` 的委派，启动恢复时统一标记为 `failed`（原因 `host_restarted`）并写入一条 `ContextEvent` 通知父规则；凡保留了 `remoteSessionId` 且之前处于 `idle` 的委派，父 Agent 再次对其调用 `send` 时，Driver 自动以目标 Harness 的 resume 参数（`pi --mode rpc --session <id>`、`agy --resume <id>`、`dsh` `agents.resume()`）冷恢复子会话继续多轮对话。

---

## 4. 统一驱动接口与内置 Driver 映射

### `DelegationDriver` 接口（`packages/core`）

```ts
export interface DelegationTurnResult {
  readonly ok: boolean
  readonly text: string
  readonly aborted?: boolean
  readonly error?: string
  readonly remoteSessionId?: string
  readonly usage?: Record<string, unknown>
}

export interface DelegationSessionHandle {
  readonly remoteSessionId?: string
  send(message: string, mode?: 'prompt' | 'steer' | 'followup'): Promise<void>
  abort(): Promise<void>
  close(): Promise<void>
}

export interface DelegationDriver {
  readonly harness: DelegationHarness
  spawn(request: {
    readonly delegationId: string
    readonly cwd: string
    readonly model?: string
    readonly resumeSessionId?: string
    readonly extraArgs?: readonly string[]
    readonly customCommand?: readonly string[]
    readonly env?: Readonly<Record<string, string>>
    readonly onSessionId: (remoteSessionId: string) => void
    readonly onTurnSettled: (result: DelegationTurnResult) => void
    readonly onProgress?: (summary: string) => void
    readonly onExit: (code: number | null, signal: string | null, stderrTail: string) => void
  }): Promise<DelegationSessionHandle>
}
```

### 五个内置 Driver

1. **`PiRpcDriver`（`harness: 'pi'`）**
   - 命令：`pi --mode rpc`（按需追加 `--session-id <id>` / `--session <resumeSessionId>`、`--model`、`extraArgs`），`cwd` 设为任务工作目录。
   - 帧解析：严格按 `\n` 切分 UTF-8 字节流（避开 `readline` 对 `U+2028/U+2029` 的误切）。
   - 初始化后发 `get_state` 获取权威 `sessionId`；父→子映射为 `prompt` / `steer` / `follow_up` / `abort`；缓存最新 `message_end` 文本并在收到 **`agent_settled`** 时回调 `onTurnSettled`。
2. **`AgyAcpDriver`（`harness: 'agy'`）**
   - 默认命令：`agy acp --stdio`（基于已实机握手核实的标准 ACP JSON-RPC 2.0 协议，`Antigravity ACP Server 1.5.22`，`protocolVersion: 1`）。
   - 支持 `initialize`、`session/new`、`session/resume`（含 `session/load` 回退）、`session/prompt`、`session/update`（流式文本与工具进度）、`session/request_permission`（默认 fail-closed 防无人值守阻塞）、`session/cancel` 与 `session/close`。
3. **`DshRpcDriver`（`harness: 'dsh'`）**
   - 在 `@noegenesis/harness-core` 内置零宿主 SDK 依赖的 `noema-dsh-rpc` Cordis 插件（[dsh-rpc-plugin.ts](../../packages/core/src/runtime/drivers/dsh/dsh-rpc-plugin.ts)），由 `DshRpcDriver` 自动生成临时 overlay patch 指向其 `file://` URL，无需提前安装到目标 DSH profile。
   - 命令：`dsh --profile headless --patch <auto-generated-overlay.yml>`（通过环境变量透传 `NOEMA_DSH_RPC_CWD`、`NOEMA_DSH_RPC_RESUME_SESSION_ID`、`NOEMA_DSH_RPC_MODEL`）。
4. **`CodexAppServerDriver`（`harness: 'codex'`）**
   - 基于 `codex app-server` stdio JSON-RPC 2.0 协议（见 [cross-harness-runtime.md](../evidence/cross-harness-runtime.md)），支持 `thread/start`、`thread/resume` 冷恢复、`turn/start`、`turn/steer`、`turn/interrupt` 与无人值守 fail-closed 审批回复。
5. **`CustomCliDriver`（`harness: 'custom'`）**
   - 支持两种轻量协议模式：
     - `jsonl`：常驻子进程，stdin 写入 `{"type":"prompt","message":"..."}`，stdout 读取 `{"type":"result","text":"...","ok":true}`；
     - `oneshot`：按轮拉起命令模板（支持占位符如 `{{prompt}}`、`{{sessionId}}`），轻松接入 `codex`、`claude -p` 或任意自写 Agent 脚本。

---

## 5. 上行事件契约与注意力控制权反转

子 Agent 的生命周期节点统一调用 `wakeupService.ingestContextEvent()`：

```ts
{
  source: `delegation:${record.id}`,
  type: 'turn_settled' | 'failed' | 'exited' | 'progress',
  payload: {
    delegationId: record.id,
    groupId: record.groupId,
    harness: record.harness,
    name: record.name,
    status: record.status,
    turnIndex,
    ok,
    outputPreview,     // 有界预览（如 ≤ 4 KiB）
    outputFilePath,    // 完整输出落盘路径（超出预览阈值时）
    error,
    groupSummary?: {   // 当存在 groupId 时附带同组统计，便于规则脚本一行判断 fan-out 收敛
      total: number
      idle: number
      running: number
      failed: number
      closed: number
    },
  },
}
```

### 便捷唤醒策略（内置纯函数规则判定器）

在 `delegate_spawn` 时支持可选 `notify` 参数：

| `notify` 值 | 底层行为 | 适用场景 |
| --- | --- | --- |
| `'on_turn'`（默认） | 自动为父 Session 创建一条 `trigger.ref = { kind: 'builtin', builtin: 'delegation_notify' }` 的标准持久化规则（监听 `source: "delegation:<id>"`）：子 Agent 每轮 `turn_settled` / `failed` / `exited` 时进程内纯函数直接返回 `followup` 携带回复预览唤醒父 Agent；委派 `close` 后自动将规则置为 `completed`。 | **父子多轮双向交互**（开箱即用，零额外子进程开销）。 |
| `'on_group_settled'` | 自动创建/复用同 `groupId` 的标准持久化内置规则（监听 `source: "delegation:*"`）：单个完成先 `stage` 暂存，待 `groupSummary.running + groupSummary.starting === 0` 时一次性汇总并 `followup` 唤醒父 Agent。 | **跨 Harness 并行 Fan-out**（如同时派 1 个 `agy` + 2 个 `pi`，全部跑完再唤醒父 Agent）。 |
| `'manual'` | 不自动建规则，仅发射 `ContextEvent`；完全由父 Agent 自己通过 `wakeup_rule_put` 编写自定义规则脚本接管。 | 复杂自定义编排、防抖、条件过滤。 |

> **关键不变量**：即便是 `'on_turn'` / `'on_group_settled'`，也是通过 `WakeupService` 的标准 `RuleRecord` 链路派发（可在 `wakeup_rule_list` 查看、被 `wakeup_rule_control` 暂停/删除、被 `wakeup_rule_put` 覆写为自定义脚本，受全局 `paused` 开关与防重入槽位约束），绝不绕过规则直调 `dispatcher.wakeup()`。

### 当前交互边界与上下文现状

- **提取范围（非子 Agent 全量上下文）**：内置 Driver 仅提取子 Agent **当轮 assistant 最终回复文本**（`pi` / `dsh` 取当轮最后一条 assistant 文本，`agy` / `codex` 拼接当轮非 commentary assistant 文本，`custom oneshot` 取命令 stdout），**不包含**子 Agent 内部工具调用明细与历史轮次轨迹；超过 `4096 chars` 截断为 `outputPreview` 并落盘全文。
- **与 `send_message` 模式的核心差异**：子 Agent 暂无可主动调用的 `send_message` 工具，只能在每轮收敛（`turn_settled` / `failed` / `exited`）时被动通过最终回复触发父端规则（运行中 `progress` 事件会被内置 `delegation_notify` 忽略）。父端展示已收敛为轻量摘要与有界内联预览：`delegation_notify` 默认裁剪为单任务 `600` 字符、组聚合每成员 `400` 字符，并附带 `fullOutputPath` 与 `read_output` 分段读取提示；`delegate_manage(list)` 默认仅返回活跃态或当前会话的轻量摘要。是否补充子 Agent 运行中主动汇报原语见 [context-and-agy-efficiency.md](../todos/context-and-agy-efficiency.md)。

---

## 6. Agent 工具面（新增 3 个独立正交原语）

面向 `noema-harness` 作为通用持久化自主 Harness 的定位，新增 3 个独立 `delegate_*` 工具（经 `createDelegationToolSpecs` 统一暴露给 DSH、Pi、AGY MCP）：

1. **`delegate_spawn`**
   - 发起新的跨 Harness 委派并投递首条任务指令（立即异步返回 `delegationId`、`status`、`notifyRuleId`，**不阻塞父 Agent**）。
   - 主要参数：`harness`（`'pi' | 'agy' | 'dsh' | 'codex' | 'custom'`）、`prompt`、`name?`、`groupId?`、`cwd?`、`model?`、`extraArgs?`、`customCommand?`、`customProtocol?: 'jsonl' | 'oneshot'`、`notify?: 'on_turn' | 'on_group_settled' | 'manual'`、`resumeSessionId?`。
2. **`delegate_send`**
   - 向已有委派发送后续消息，实现多轮双向交互（若子进程因宿主重启已退出但保留了 `remoteSessionId`，自动按 resume 冷恢复）。
   - 主要参数：`delegationId`、`message`、`mode?: 'prompt' | 'steer' | 'followup'`。
3. **`delegate_manage`**
   - 管理与观测委派任务：`action: 'list' | 'get' | 'read_output' | 'wait' | 'abort' | 'close' | 'cancel' | 'prune'`。
   - `list` 默认返回当前会话/活跃态的轻量摘要（支持 `includeClosed` / `allSessions` / `limit`）；`get` 返回状态、轮次摘要与 `remoteSessionId`；`read_output` 支持 `offset` / `maxChars` / `tail` 有界分段读取完整落盘输出；`wait` 提供事件驱动的有界等待；`abort` 中止当前轮但保留会话可继续发消息；`close`/`cancel` 支持单条或按 `groupId` / `delegationIds` 批量结案、返回轻量回执并停用关联的自动通知规则；`prune` 清理终态历史记录与磁盘残留输出。

---

## 7. 推荐分阶段落地计划

1. **Phase 1 — `packages/core` 核心引擎 + `PiRpcDriver` + `CustomCliDriver`**
   - 扩展 `WakeupRepository`（新增 `delegations` 读写）与 `JsonFileWakeupRepository` / `InMemoryWakeupRepository`。
   - 实现 `DelegationService`、内置规则桥接（`on_turn` / `on_group_settled`）、`PiRpcDriver`、`CustomCliDriver`、3 个工具定义与完整 Vitest 单测（含 mock 子进程多轮双向交互、fan-out 聚合、重启恢复）。
2. **Phase 2 — `packages/dsh` RPC overlay + `DshRpcDriver` + 宿主集成**
   - 为 `packages/dsh` 增加 `storageDomain` `delegations` 表、注册 3 个委派工具，并实现 `noema-dsh-rpc` Cordis 插件与 `cordis.rpc.patch.yml`。
   - 实测打通 `dsh → pi` 与 `pi → dsh` 多轮交互。
3. **Phase 3 — `AgyAcpDriver`（`agy acp --stdio`）+ `packages/agy` / `packages/pi` / `packages/codex` 集成**
   - 实现标准 ACP JSON-RPC 2.0 `AgyAcpDriver`，并在 `packages/agy`、`packages/pi` 与后续新增的 `packages/codex` 中统一暴露 `delegate_*` 工具与 `CodexAppServerDriver`。

---

## 已确认决策

1. **快捷通知策略载体**：采纳**内置纯函数规则判定器**（`ScriptRef` 新增 `{ kind: 'builtin', builtin: 'delegation_notify' }`），零额外子进程开销，同时保留标准 `RuleRecord` 可观测性与替换为自定义脚本的能力。
2. **工具命名**：采用独立前缀 `delegate_spawn` / `delegate_send` / `delegate_manage`。
