# 统一中心 Daemon、多级递归委派与 Agent 大盘规范

> **当前实现状态**：`packages/core` 契约、`packages/daemon`（单实例 `noema daemon`、可配置 `sqlite`/`turso` 存储、`trace_events`、Unix Socket `0600`、本地 `127.0.0.1` HTTP + SSE API、`noema mcp` 代理、零构建大盘 UI）与四套宿主的可选薄客户端/反向 RPC 接入均已落地并完成单测及本机 `import-state` / HTTP / MCP 冒烟验证；真实模型子进程 `L0 → L1 → L2` 联调、真实 Turso 连接实测与默认切换策略待收口（进度见 [todos/central-daemon.md](../todos/central-daemon.md)，设计取舍见 [003-central-daemon-and-dashboard.md](../proposals/003-central-daemon-and-dashboard.md)）。

## 目标

以单一中心常驻进程 `noema daemon`（`@noegenesis/harness-daemon` / `packages/daemon`）统一承载跨宿主唤醒调度、多级递归委派（`L0 → L1 → L2`）、持久化事件流与遥测采集，消除各宿主各自抢占 socket、独立重写 `state.json` 与版本漂移的问题。

## 核心约束

1. **严守注意力控制权反转**：外部平台与被委派子 Agent 仍只能向 `ingestContextEvent` 写入 `ContextEvent`；任何 `followup` / `steer`（包括对 `L1` 子 Agent 的内部唤醒）均在且仅在对应规则评估命中时触发。
2. **依赖方向不变**：`packages/daemon` 仅单向依赖 `@noegenesis/harness-core`；`packages/core` 仍禁止引入宿主 SDK、SQLite 驱动或 HTTP 框架。
3. **人机双视图分离**：大盘 UI 面向人类提供全局拓扑、指标与落盘长输出；MCP 工具面面向各层 Agent 维持轻量摘要与有界分页输出（见 [autonomous-wakeup.md](autonomous-wakeup.md)），防止多层委派结果逐级撑爆上下文。

## 1. 中心 Daemon 进程与双接口

- **单实例常驻 CLI**：`noema daemon` 提供启停、状态健康检查与统一升级重启入口，基于 `WakeupService` 与 `DelegationService` 托管全局运行态。
- **双协议暴露**：
  - **本地 Unix Socket（`0600`）**：供各宿主无状态 MCP 代理、Hooks 与长连接插件接入。
  - **本地 HTTP + SSE API**：仅绑定 `127.0.0.1`（默认端口 `43120`），供 Agent 大盘 UI 实时订阅全景状态、拓扑图、事件流与报表，并执行人工干预（`steer` / `abort` / 级联 `cancel` / 发起托管 L0）。
- **双 L0 入口共存**：
  - **Daemon 托管 L0**：直接通过内置 Driver（`agy acp` / `pi rpc` / `dsh rpc` / `codex app-server`）拉起并托管 L0 会话，全宿主统一支持空闲唤醒与多级委派。
  - **外部 CLI / App 接入 L0**：
    - `agy` / `codex`：无状态 MCP 代理与 Hooks 透传请求至中心 Daemon，不再各自起嵌入式 daemon。
    - `dsh` / `pi`：薄插件维持与中心 Daemon 的长连接，使 Daemon 可反向调用宿主原生的 `agent.followup()` / `pi.sendUserMessage()`。
    - **外部终端启动的 `agy CLI` 已知限制**：Hook/MCP 进程无法拿到 `ANTIGRAVITY_LS_ADDRESS` / `CSRF`（见 [cross-harness-runtime.md](../evidence/cross-harness-runtime.md)），该入口下维持 `Stop`（`turn_end`）与 `PreInvocation` 降级注入；App Sidecar 环境下仍使用 `agentapi`。

## 2. 内部委派路由与多级递归（L0 → L1 → L2）

- **`RuleTarget` 扩展**：在 `{ kind: 'session', host?, sessionId }` 与 `{ kind: 'new' }` 之外新增：
  ```ts
  { kind: 'delegation', delegationId: string }
  ```
  当唤醒目标本身是中心 Daemon 托管的子 Agent 时，直接通过内存 `DelegationSessionHandle.send()` 投递，绕过外部 CLI 异步唤醒限制。
- **血缘与身份显式透传**：
  - `DelegationRecord` 新增可选字段：`rootRunId`、`parentDelegationId`、`callerHost`。
  - Daemon 拉起 `L1` 时为其注入携带自身身份（如 `NOEMA_CALLER_DELEGATION_ID=<L1_id>`）的 MCP 接入参数；每次 `tools/call` 显式透传调用者身份给 Daemon，替代读取 Daemon 自身进程环境变量 `NOEMA_DELEGATION_DEPTH`。
  - `L1` 调 `delegate_spawn` 派发 `L2` 时自动绑定 `target: { kind: 'delegation', delegationId: L1_id }`；`L2` 收敛后经 `delegation_notify` 规则直接唤醒 `L1`（即使 `L1` 运行在 `agy acp` 等无外部 push 的 Driver 上也能完成多轮往复）。
- **可选护栏与级联取消**：
  - 保留现有可选 `maxDepth`，新增可选 `maxActiveAgents` 全局/子树并发上限（默认不施加僵硬硬阻断，按需配置）。
  - 支持按 `rootRunId` 或任意节点 `delegationId` 递归级联 `cancel`，确保子进程与托管流干净退出、不留孤儿进程。

## 3. 存储、事件流与遥测契约

- **可配置持久化后端（SQLite / Turso）+ Append-Only `trace_events`**：在中心 Daemon 中通过 `DaemonStore`（扩展 `WakeupRepository`）支持 `NOEMA_DAEMON_STORAGE=sqlite`（默认，零外部依赖 Node 内建 `node:sqlite` WAL）与 `turso`（按需动态加载 `@libsql/client`，支持本地 `file:` 或远端 Turso Cloud），替代全量重写 `state.json`；同时维护 `trace_events` 表记录时序事件：
  - `spawn` / `send` / `message` / `turn_settled` / `wakeup` / `error`
  - 支撑 DAG 工作关系图回放、耗时分析与多维聚合查询。
- **全 Driver 遥测（`TurnMetrics`）**：`DelegationTurnRecord` 新增可选 `metrics` 字段：
  ```ts
  interface TurnMetrics {
    readonly durationMs?: number
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly cacheTokens?: number
    readonly costUsd?: number
    readonly toolCallCount?: number
    readonly model?: string
  }
  ```
  由 `PiRpcDriver`、`DshRpcDriver`、`AgyAcpDriver`、`CodexAppServerDriver` 在结算时尽力提取写入；宿主未提供的字段保持省略，不伪造零值。

## 4. 验收标准

1. **单实例与版本收敛**：同时打开多个宿主终端（如多个 `agy` / `codex` 会话）时，仅存在单一中心 `noema daemon` 进程持有 Unix Socket，无嵌入式 daemon 抢占与旧构建驻留问题。
2. **多级递归闭环**：实测 `L0 → L1 → L2` 委派树（含至少一种无外部 push 能力的 Driver 如 `agy acp` 作为 `L1`），`L2` 收敛后能经 `delegation_notify` 自动唤醒 `L1`，`L1` 总结后经 `delegation_notify` 唤醒 `L0`，血缘 `rootRunId` / `parentDelegationId` 完整准确。
3. **级联取消无泄漏**：对 `L0` 或 `L1` 执行级联 `cancel` 后，其全部后代子进程均被中止并收敛为终止态。
4. **遥测与事件流落盘**：`trace_events` 完整记录 `spawn` → `send` → `turn_settled` → `wakeup` 时序，至少 `pi`/`codex` 等提供 token 统计的 Driver 在结算记录中写入 `TurnMetrics`。
5. **上下文隔离**：多层委派回传经 MCP 工具面时仍保持短预览与按需分页读取，大盘 UI 通过 HTTP/SSE 可查看完整拓扑与落盘输出。
6. **红线回归**：未配置/未命中规则时，任何子 Agent 事件或外部 `ContextEvent` 均不会绕过规则直接唤醒父层。
