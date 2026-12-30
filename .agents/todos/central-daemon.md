# 中心 Daemon、多级递归与大盘待办

关联规范：[central-daemon.md](../specs/central-daemon.md) ｜ 提案：[003-central-daemon-and-dashboard.md](../proposals/003-central-daemon-and-dashboard.md) ｜ 实测记录：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

## Phase 1：核心契约补全（`packages/core`）

- [x] 扩展 `RuleTarget` 支持 `{ kind: 'delegation', delegationId }`，并在 `WakeupService` / `DelegationService` 之间打通内存 `DelegationSessionHandle.send()` 派发接口（严守注意力控制权反转，仅由规则评估触发）。
- [x] 在 `DelegationRecord` 补充 `rootRunId`、`parentDelegationId`、`callerHost`，支持从单次 `tools/call` 显式传入调用者身份（替代读取 Daemon 自身环境变量 `NOEMA_DELEGATION_DEPTH`）。
- [x] 在 `DelegationTurnRecord` 新增可选 `TurnMetrics`，并在 `PiRpcDriver`、`DshRpcDriver`、`AgyAcpDriver`、`CodexAppServerDriver` 结算时尽力提取写入。
- [x] 补充可选 `maxActiveAgents` 护栏及按 `rootRunId`/子树级联 `cancel`（含单测验证无孤儿进程与状态一致）。

## Phase 2：中心 Daemon MVP（`packages/daemon`）

- [x] 确定存储选型：做成可配置后端——默认零依赖 Node 内建 `node:sqlite`（`DatabaseSync` + WAL），并支持通过 `NOEMA_DAEMON_STORAGE=turso` 动态加载可选依赖 `@libsql/client`（本地 `file:` 或远端 Turso Cloud）。
- [x] 新建 `packages/daemon`（`@noegenesis/harness-daemon`，`noema daemon` CLI 与无状态 `noema mcp` 代理），实现单实例 Unix Socket（`0600`）与本地 `127.0.0.1` HTTP + SSE API。
- [x] 实现基于 `WakeupRepository` 端口的可插拔仓储与 Append-Only `trace_events` 表（记录 `spawn` / `send` / `message` / `turn_settled` / `wakeup` / `error`），并提供幂等 `import-state` 迁移命令。
- [x] 端到端单测验证 `L0 → L1 → L2` 递归委派（含无外部 push 的 fake `agy acp` 作为 `L1`）、单实例抢锁、HTTP/SSE、遥测汇总与级联取消。
- [ ] 使用真实 `agy acp` / `pi` / `codex` 子进程通过 `noema mcp` 跑一轮真机 `L0 → L1 → L2` 联调复核（建议结合 Phase 3 薄宿主迁移完成）。

## Phase 3：薄宿主迁移

- [x] `packages/core` 新增 `DaemonHostConnection` / `requestDaemon` 双向 Unix Socket 协议客户端，`packages/daemon` 支持 `host/register` 与反向 `host/dispatch`（断连自动注销）。
- [x] `packages/agy`、`packages/codex`：支持通过 `NOEMA_DAEMON_SOCKET` 切换为无状态 MCP 代理 + Hook 透传至中心 Daemon（兼容保留原独立/嵌入式模式）。
- [x] `packages/dsh`、`packages/pi`：新增 `mountDshDaemonClient` / `mountPiDaemonClient` 长连接薄客户端（通过 `NOEMA_DAEMON_SOCKET` 或 `daemonSocketPath` 启用），支持中心 Daemon 反向调用宿主原生 `agent.followup()` / `pi.sendUserMessage()`。
- [ ] 评估中心 Daemon 接管后的 `state.json` 遗留路径、正式默认切换策略与 `.changes` 发版计划。

## Phase 4：Agent 大盘 UI

- [x] 基于 HTTP + SSE 实现模块化零构建大盘（`packages/daemon/public/` + `dashboard-assets.ts`），展示全局 DAG 工作关系图、KPI 与按 Harness 汇总报表、实时 `trace_events` 事件流日志，并支持按需查看完整落盘输出。
- [x] 支持人工干预（`steer` / `abort` / `cancel` / 级联子树取消 / 取消整棵 Run）与直接由 Daemon 托管 L0 会话的启动入口。

## 延后评估项（按需开启，不阻塞 MVP）

- [ ] **子 Agent 运行中主动汇报原语**：在中心 Daemon 与 `NOEMA_CALLER_DELEGATION_ID` 身份绑定就绪后，评估是否增加仅写 `ContextEvent`、由父规则判定是否 `followup` 的可选 `delegation_report` 工具。
- [ ] **外部终端 `agy CLI` 增强唤醒**：仅当 Daemon 托管 L0 无法覆盖全部场景时，再评估为外部终端 `agy CLI` 增加通用 `noema await`（事件长连接订阅或沙盒可读 `/tmp` 信号文件）或显式 `sync-session`。
