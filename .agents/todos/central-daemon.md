# 中心 Daemon 联调与收口待办

关联规范：[central-daemon.md](../specs/central-daemon.md) ｜ 提案：[003-central-daemon-and-dashboard.md](../proposals/003-central-daemon-and-dashboard.md) ｜ 实测记录：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

主干实现（核心契约、`packages/daemon` 可配置 `sqlite`/`turso` + `trace_events` + Unix Socket + HTTP/SSE + 零构建大盘、四套宿主可选薄客户端/反向 RPC 接入）以及本机 `import-state` / `daemon status` / HTTP / `noema mcp` 冒烟均已落地；当前仅保留以下未完成项：

## 真机验证与默认切换

- [ ] **真实子进程 `L0 → L1 → L2` 联调**：用真实 `agy acp` / `pi` / `codex` 子进程通过 `noema mcp` 跑一轮端到端递归委派，核验真实 CLI 输出的 `usage`/`cost`/`model` 字段与 `TurnMetrics` 提取器对齐，并确认大盘实时 DAG 与 `trace_events` 显示正常。
- [ ] **真实 Turso 连接实测**：在安装 `@libsql/client` 的环境下验证 `NOEMA_DAEMON_STORAGE=turso`（本地 `file:` 与远端 Turso Cloud）的读写、重连与 `trace_events` 刷盘。
- [ ] **默认接入切换策略**：决定四套宿主（`dsh` / `pi` / `agy` / `codex`）何时从独立/嵌入式模式默认切换到中心 Daemon（`NOEMA_DAEMON_SOCKET`）以及遗留 `state.json` 的引导迁移方案。

## 延后评估项（按需开启）

- [ ] **子 Agent 运行中主动汇报原语**：评估是否基于 `NOEMA_CALLER_DELEGATION_ID` 增加仅写 `ContextEvent`、由父规则判定是否 `followup` 的可选 `delegation_report` 工具。
- [ ] **外部终端 `agy CLI` 增强唤醒**：仅当 Daemon 托管 L0 无法覆盖全部场景时，再评估为外部终端 `agy CLI` 增加通用 `noema await`（事件长连接订阅或沙盒可读 `/tmp` 信号文件）或显式 `sync-session`。
