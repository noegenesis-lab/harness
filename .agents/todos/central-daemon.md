# 中心 Daemon、多级递归与大盘待办

关联规范：[central-daemon.md](../specs/central-daemon.md) ｜ 提案：[003-central-daemon-and-dashboard.md](../proposals/003-central-daemon-and-dashboard.md) ｜ 实测记录：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

## Phase 1：核心契约补全（`packages/core`）

- [ ] 扩展 `RuleTarget` 支持 `{ kind: 'delegation', delegationId }`，并在 `WakeupService` / `DelegationService` 之间打通内存 `DelegationSessionHandle.send()` 派发接口（严守注意力控制权反转，仅由规则评估触发）。
- [ ] 在 `DelegationRecord` 补充 `rootRunId`、`parentDelegationId`、`callerHost`，支持从单次 `tools/call` 显式传入调用者身份（替代读取 Daemon 自身环境变量 `NOEMA_DELEGATION_DEPTH`）。
- [ ] 在 `DelegationTurnRecord` 新增可选 `TurnMetrics`，并在 `PiRpcDriver`、`DshRpcDriver`、`AgyAcpDriver`、`CodexAppServerDriver` 结算时尽力提取写入。
- [ ] 补充可选 `maxActiveAgents` 护栏及按 `rootRunId`/子树级联 `cancel`（含单测验证无孤儿进程与状态一致）。

## Phase 2：中心 Daemon MVP（`packages/daemon`）

- [ ] 确定 SQLite 实现选型（优先评估 Node.js 内建 `node:sqlite` 与原生驱动兼容性，确保 `tsrs` 类型检查与跨平台运行无负担）。
- [ ] 新建 `packages/daemon`（`@noegenesis/harness-daemon`，`noema daemon` CLI），实现单实例 Unix Socket（`0600`）与本地 HTTP + SSE/WS API。
- [ ] 实现基于 `WakeupRepository` 端口的 SQLite 仓储与 Append-Only `trace_events` 表（记录 `spawn` / `send` / `message` / `turn_settled` / `wakeup` / `error`），并提供可选 `state.json` 迁移脚本。
- [ ] 实现 `L1` 启动参数注入 `NOEMA_CALLER_DELEGATION_ID`，并端到端实测 `L0 → L1 → L2` 递归委派（包含 `agy acp` 作为无外部 push 的 `L1`）。

## Phase 3：薄宿主迁移

- [ ] `packages/agy`、`packages/codex`：迁移为无状态 MCP 代理 + Hooks 透传至中心 Daemon，逐步退休各会话自起的嵌入式 daemon。
- [ ] `packages/dsh`、`packages/pi`：迁移为维持长连接的薄插件，支持中心 Daemon 反向调用宿主原生 `agent.followup()` / `pi.sendUserMessage()`。
- [ ] 评估中心 Daemon 接管后的 `state.json` 遗留路径与 `.changes` 发版策略。

## Phase 4：Agent 大盘 UI

- [ ] 基于 HTTP + SSE/WS 实现全局 DAG 工作关系图、多维统计报表与实时事件流日志，支持点击节点按需查看完整落盘输出。
- [ ] 支持人工干预（`steer` / `abort` / 级联 `cancel`）与直接由 Daemon 托管 L0 会话的启动入口。

## 延后评估项（按需开启，不阻塞 MVP）

- [ ] **子 Agent 运行中主动汇报原语**：在中心 Daemon 与 `NOEMA_CALLER_DELEGATION_ID` 身份绑定就绪后，评估是否增加仅写 `ContextEvent`、由父规则判定是否 `followup` 的可选 `delegation_report` 工具。
- [ ] **外部终端 `agy CLI` 增强唤醒**：仅当 Daemon 托管 L0 无法覆盖全部场景时，再评估为外部终端 `agy CLI` 增加通用 `noema await`（事件长连接订阅或沙盒可读 `/tmp` 信号文件）或显式 `sync-session`。
