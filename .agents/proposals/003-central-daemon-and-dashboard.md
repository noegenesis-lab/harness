# 提案 003：统一中心 Daemon、多级递归委派与 Agent 大盘

- **状态**：已采纳（生效规范见 [central-daemon.md](../specs/central-daemon.md)，待办见 [central-daemon.md](../todos/central-daemon.md)）
- **关联规范**：[autonomous-wakeup.md](../specs/autonomous-wakeup.md)、[central-daemon.md](../specs/central-daemon.md)
- **前置提案**：[002-cross-harness-delegation.md](002-cross-harness-delegation.md)
- **实测依据**：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

---

## 1. 背景与要解决的问题

当前 `noema-harness` 的四套宿主适配包（`dsh` / `pi` / `agy` / `codex`）各自独立维护持久化状态文件（`state.json`）与子进程生命周期，存在三类局限：

1. **跨宿主全局视图割裂**：无法在一个统一入口观测各宿主发起的任务树、运行态与汇总报表。
2. **AGY CLI 运行模型脆弱**：多会话下各 `mcp-server.js` 竞争 `wakeup.sock`（本机实测多终端并存时旧构建进程可长期霸占 socket，重启构建或新开会话无法生效）；且在用户终端直接启动的 `agy CLI` 中，MCP 子进程与 Hooks 均拿不到 `ANTIGRAVITY_LS_ADDRESS` / `CSRF`（详见 [cross-harness-runtime.md](../evidence/cross-harness-runtime.md)）。
3. **缺少多级递归与遥测底座**：现有 `depth` 依赖 `process.env.NOEMA_DELEGATION_DEPTH`，记录模型缺少 `rootRunId` / `parentDelegationId` 血缘与 token/耗时指标，无法直接支撑 `L0 → L1 → L2` 多级协作与大盘报表。

---

## 2. 方案结论与核心取舍

1. **采纳单一中心 `noema daemon`（`packages/daemon`），不继续在 `agy` 上叠加临时补丁**：
   - 与其为嵌入式抢锁和终端 `agy CLI` 凭据隔离单独维护 `sync-session` / 信号文件等过渡方案，不如直接落定单一中心 Daemon 作为统一运行时底座，降低长期复杂度。
2. **明确双 L0 入口，不强行绕过外部 `agy CLI` 的安全隔离**：
   - **Daemon 托管 L0（首选无痛路径）**：由中心 Daemon 直接通过 `agy acp` / `pi rpc` / `dsh rpc` / `codex app-server` 托管 L0 会话，彻底避开外部 CLI 唤醒与凭据隔离限制。
   - **外部终端启动 `agy CLI` 接入**：中心 Daemon 自身不改变 `agy` Hook/MCP 的环境变量隔离边界；该入口保留 `Stop` Hook（`turn_end`）与 `PreInvocation` Hook 降级注入。仅在未来确有强需求时，再评估给中心 Daemon 增加跨宿主通用的 `noema await`（事件长连接等待）或可选的 `run_command` 显式同步。
3. **存储升级与双视图分离**：
   - 采用可配置的 SQLite（默认内建 `node:sqlite` WAL）/ Turso（可选 `@libsql/client`）+ Append-Only `trace_events` 替代全量重写 `state.json`；
   - 大盘 UI（面向人类）提供拓扑图、遥测报表与人工干预，MCP 工具面（面向各层 Agent）维持轻量摘要与有界分页输出。
4. **血缘、唤醒路由与遥测契约**：
   - `RuleTarget` 新增 `{ kind: 'delegation', delegationId }`；
   - `DelegationRecord` 补充 `rootRunId`、`parentDelegationId`、`callerHost`，通过 `NOEMA_CALLER_DELEGATION_ID` 在 `tools/call` 显式透传调用者身份；
   - `DelegationTurnRecord` 落地 `TurnMetrics`，由各内置 Driver 结算时提取写入；
   - 保留可选 `maxDepth`，补充可选 `maxActiveAgents` 与按 `rootRunId`/子树级联 `cancel`。

---

## 3. 落地阶段

详细行为与验收标准见 [central-daemon.md](../specs/central-daemon.md)，执行清单见 [todos/central-daemon.md](../todos/central-daemon.md)：

1. **核心契约补全**：在 `packages/core` 补齐血缘、`{ kind: 'delegation' }`、`TurnMetrics`、级联取消与 `maxActiveAgents`。
2. **中心 Daemon MVP**：新增 `packages/daemon`（单实例 CLI + SQLite/`trace_events` + Unix Socket & HTTP/SSE + `L0 → L1 → L2` 实测）。
3. **薄宿主迁移**：迁移 `agy` / `codex`（无状态代理）与 `dsh` / `pi`（长连接反向派发）。
4. **Agent 大盘 UI**：基于 HTTP + SSE/WS 挂载 DAG 工作关系图、统计报表与 Daemon 托管 L0 入口。
