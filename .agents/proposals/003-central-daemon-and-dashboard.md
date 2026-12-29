# 提案 003：统一中心 Daemon、多级递归委派与 Agent 大盘

- **状态**：待定（架构方向已讨论，待确认落地优先级）
- **关联规范**：[autonomous-wakeup.md](../specs/autonomous-wakeup.md)
- **前置提案**：[002-cross-harness-delegation.md](002-cross-harness-delegation.md)
- **实测依据**：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)
- **关联待办**：[context-and-agy-efficiency.md](../todos/context-and-agy-efficiency.md)

---

## 1. 背景与要解决的问题

当前 `noema-harness` 的四套宿主适配包（`dsh` / `pi` / `agy` / `codex`）各自独立维护持久化状态文件（`state.json`）与子进程生命周期，存在三类局限：

1. **跨宿主全局视图割裂**：无法在一个统一入口观测各宿主发起的任务树、运行态与汇总报表。
2. **AGY CLI 运行模型脆弱**：多会话下 MCP Embedded Daemon 存在 `wakeup.sock` 抢占与旧会话退出 `unlink` 退化问题；且 stdio MCP 进程被隔离无法拿到 `ANTIGRAVITY_LS_ADDRESS`（详见 [cross-harness-runtime.md](../evidence/cross-harness-runtime.md)）。
3. **缺少多级递归与遥测底座**：现有 `depth` 依赖 `process.env.NOEMA_DELEGATION_DEPTH`，记录模型缺少 `rootRunId` / `parentDelegationId` 血缘与 token/耗时指标，无法直接支撑 `L0 → L1 → L2` 多级协作与大盘报表。

---

## 2. 核心设计

### 2.1 单一中心 `noema daemon` CLI

基于 `@noegenesis/harness-core` 提供单实例常驻守护进程（如 `@noegenesis/harness-daemon` / `noema daemon`）：

- **双接口暴露**：对外监听统一本地 Unix Socket（供各宿主 MCP / Hooks 接入）与本地 HTTP + SSE/WS API（供 Agent 大盘 UI 实时订阅全景状态、拓扑与报表）。
- **宿主包降级为薄接入壳**：
  - **AGY / Codex**：无状态 MCP 代理 + CLI Hooks 透传请求至中心 Daemon，不再各自起嵌入式服务。
  - **DSH / Pi**：薄插件维持与中心 Daemon 的长连接，使中心 Daemon 能反向调用宿主原生的 `agent.followup()` / `pi.sendUserMessage()`。
- **AGY CLI 凭据同步路径**：依据 [cross-harness-runtime.md](../evidence/cross-harness-runtime.md) 实测结果，AGY CLI 的 `SessionStart` / `PreInvocation` / `Stop` 命令 Hook 完整继承 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE` 且可直连 `wakeup.sock`。`@noegenesis/harness-agy` 现已在嵌入式/Sidecar daemon 中实现该纯内存路由表注册（不落盘明文 token），中心 `noema daemon` 可沿用同一机制统一纳管。
- **统一内部委派目标**：`RuleTarget` 在 `{ kind: 'session', host?, sessionId }` 与 `{ kind: 'new' }` 之外，新增 **`{ kind: 'delegation', delegationId }`**——当唤醒目标本身是中心 Daemon 托管的子 Agent 时，直接调用其内存 `DelegationSessionHandle.send()`，绕过各宿主 CLI 异步唤醒差异。

### 2.2 多级递归委派（L0 → L1 → L2）与安全护栏

- **血缘与身份显式透传**：`DelegationRecord` 补充 `rootRunId`、`parentDelegationId` 与 `callerHost`。中心 Daemon 拉起 L1 时为其挂载携带自身身份（如 `NOEMA_CALLER_DELEGATION_ID=<L1_id>`）的 MCP 接入参数；每次 `tools/call` 显式透传调用者身份给 Daemon，彻底替代读取 Daemon 自身进程环境变量的做法。
- **L1 唤醒闭环**：L1 调用 `delegate_spawn` 派发 L2 时，自动绑定 `target: { kind: 'delegation', delegationId: L1_id }`；L2 收敛后 Daemon 直接唤醒 L1（即使 L1 运行在 `agy acp` 等无外部 push 能力的 Driver 上也能完整往复）。
- **级联与防失控护栏**：在保留 `maxDepth` 可选配置基础上，补充可选 `maxActiveAgents` 与按 `rootRunId`/子树级联 `cancel`，防止递归失控或孤儿进程泄漏。

### 2.3 存储升级、遥测采集与双视图大盘

- **SQLite + Append-Only 事件流**：通过 `WakeupRepository` 端口在中心 Daemon 接入 SQLite（替代全量重写 `state.json`），并新增 `trace_events` 表记录 `spawn` / `send` / `message` / `turn_settled` / `wakeup` / `error` 时序，支撑工作关系图回放与聚合查询。
- **全 Driver 遥测落地**：`DelegationTurnRecord` 落地 `TurnMetrics`（`durationMs`、`inputTokens`、`outputTokens`、`cacheTokens`、`costUsd`、`toolCallCount`、`model`），由 `PiRpcDriver`、`DshRpcDriver`、`AgyAcpDriver`、`CodexAppServerDriver` 在结算时提取写入。
- **人机双视图分离**：
  - **大盘 UI（给人类）**：展示全局 DAG 工作关系图、多维统计报表与实时流日志，支持点击节点按需查看完整落盘输出，并支持直接由 Daemon 托管 L0 总控会话（与外部 CLI/App 发起 L0 两种入口并存）。
  - **MCP 工具面（给各层 Agent）**：严格维持轻量化摘要、有界输出与按需分段读取（核心工具瘦身已在 [autonomous-wakeup.md](../specs/autonomous-wakeup.md) 落地），防止 L2 → L1 → L0 逐级放大撑爆上下文。

---

## 3. 建议分阶段落地顺序

1. **Phase 1 — 核心止血与契约补全**：工具输出瘦身、拆锁快关闭及 `packages/agy` Hook LS 凭据内存注册已落地；剩余需补齐血缘与遥测字段预留（`rootRunId`、`parentDelegationId`、`TurnMetrics`）并完成空闲 `agy CLI` 真机唤醒复核（见 [context-and-agy-efficiency.md](../todos/context-and-agy-efficiency.md)）。
2. **Phase 2 — 中心 Daemon 与多级递归**：新增 `packages/daemon`（单实例 CLI + SQLite + HTTP/SSE + `{ kind: 'delegation' }` 路由），迁移薄宿主接入并实测 `L0 → L1 → L2` 树形协作。
3. **Phase 3 — Agent 大盘前端**：挂载基于 HTTP + SSE/WS 的 DAG 工作关系图与数据报表视图，支持人工干预（`steer` / `abort` / 级联 `cancel`）。
