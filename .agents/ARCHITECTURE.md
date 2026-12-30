# 架构与技术栈

## 技术栈选型

以下选型依据工程默认规范与多宿主（`dsh` / `pi` / `agy` / `codex`）运行时约束确定：

| 层次 | 选型 | 驱动需求与取舍原因 |
| --- | --- | --- |
| 插件语言与运行时 | **TypeScript + Node.js (ESM)** | DSH Host 基于 TypeScript / Node.js（Electron 运行时 + Cordis 插件框架），Host Bundle 需以 ESM 形式被 DSH Loader 直接加载并与 `@deepseek-ai/dsh-*` 强类型交互；核心工作是轻量调度、状态编排与子进程拉起，无 CPU 密集瓶颈，引入 Rust / `napi-rs` 会增加跨平台 Electron ABI 与安装构建审批成本，收益远低于开销。 |
| 包管理 | **pnpm** | 与 DSH 插件打包/安装链路及前端工程约定保持一致。 |
| 代码规范与格式化 | **Biome** | 单工具同时负责 lint 与 format，配置统一；采用 2 空格缩进、单引号，`.ts`/`.tsx` 文件名使用 `kebab-case`。 |
| 类型检查与构建 | **`tsrs`** | 统一使用 `tsrs`（Oxc 生态的 Rust 移植版 TypeScript 编译器）承担类型检查（`tsrs --noEmit -p tsconfig.json`）与严格模式 ESM 构建输出（`tsrs -p tsconfig.json`，输出 `.js` + `.d.ts` + `.js.map`），不保留冗余 `typescript`/`tsc` 依赖，保证 DSH Desktop / CLI 零运行时转译即可加载。 |
| 单元测试 | **Vitest** | 原生支持 TS + ESM，适合对 `domain/` 纯逻辑与存储适配做快速回归验证。全仓 lint / build / typecheck / test 统一通过 [package.json](../package.json) 中的 `pnpm run check` 执行。 |
| 结构化运行态持久化 | **DSH `ctx.storageDomain` / `JsonFileWakeupRepository` / `DaemonStore`（SQLite 或 Turso）** | 独立模式下：DSH 走官方 `ctx.storageDomain`，Pi / AGY / Codex 走 `JsonFileWakeupRepository`（内存同步读 + 原子 rename 落盘）。中心 Daemon 模式下走 `DaemonStore`：默认零依赖 Node 内建 `node:sqlite`（`DatabaseSync` + WAL），并支持通过 `NOEMA_DAEMON_STORAGE=turso` 动态加载可选依赖 `@libsql/client`（本地 `file:` 或远端 Turso Cloud），附带 Append-Only `trace_events`。 |
| 可复用脚本资产持久化 | **本地文件系统（透明文件）** | 脚本源码以普通文件落盘，Agent 可直接用常规读写、编辑与 Shell 工具编写、复用、组合与调试，不锁死在黑盒数据库里。 |
| 规则脚本执行器 | **通用子进程运行器** | 规则脚本需要自由调用 `qq-cli` 等本地基建 CLI 或任意工具，且不限定脚本语言（JS/TS/Python/Shell/可执行文件）。JS/TS 默认复用当前 Node/Electron 运行时（`ELECTRON_RUN_AS_NODE=1`）执行，避免额外环境依赖。 |
| Web 管理 UI | **原生 ESM 零构建大盘（`packages/daemon/public/`）** | 中心 Daemon 内置模块化静态大盘（DAG SVG、KPI/报表、实时 SSE、节点干预、托管 L0 入口），零打包依赖并由 `dashboard-assets.ts` 做路径防穿越校验；后续如需嵌入 DSH 界面，可按需通过 DSH Client Slot 扩展（禁止 iframe）。 |

## Monorepo 包结构与依赖方向

依赖严格单向流动：宿主适配包（`packages/dsh`、`packages/pi`、`packages/agy`、`packages/codex`）与中心守护包（`packages/daemon`）→ 核心包（`packages/core`）；在 `packages/core` 内部同样遵循 `runtime/` & `tools/` → `services/` → `domain/`。

| 包 | 职责 |
| --- | --- |
| `@noegenesis/harness-core`（`packages/core`） | 宿主无关核心：`domain/` 纯业务逻辑与内置 `delegation_notify` 判定器、`services/` 唤醒编排（`WakeupService`）、流源托管与跨 Harness 委派编排（`DelegationService`，含 `rootRunId`/`parentDelegationId`/`callerHost`、`maxActiveAgents`、级联 `cancelSubtree`）、`tools/` 6 个 `wakeup_*` + 3 个 `delegate_*` 规范工具定义、`runtime/` 通用子进程脚本/流执行器、五大内置 stdio 双向 Driver（`PiRpcDriver`、`AgyAcpDriver`、`DshRpcDriver` + 零依赖 `dsh-rpc-plugin`、`CodexAppServerDriver`、`CustomCliDriver`，均尽力提取 `TurnMetrics`）、中心 Daemon Unix Socket 双向客户端（`runtime/ipc/daemon-client.ts`）与原子 `JsonFileWakeupRepository`。 |
| `@noegenesis/harness-dsh`（`packages/dsh`） | DeepSeek Harness Bundle：薄 Cordis 适配、`ctx.storageDomain` 仓储（含 `delegations` 表）、`agent.inject`/`followup`/`steer` + `sessionController` 派发、暴露全部 9 个工具与 DSH 插件展示元数据；支持 `NOEMA_DAEMON_SOCKET` / `daemonSocketPath` 长连接薄客户端模式。 |
| `@noegenesis/harness-pi`（`packages/pi`） | Pi Coding Agent Extension：薄 Pi 扩展入口、`pi.sendMessage({ triggerTurn: false })` / `pi.sendUserMessage({ deliverAs })` 派发、`agent_end` & `session_shutdown` 生命周期挂接、暴露全部 9 个工具与原子 JSON 文件持久化；支持 `NOEMA_DAEMON_SOCKET` / `daemonSocketPath` 长连接薄客户端模式。 |
| `@noegenesis/harness-agy`（`packages/agy`） | Google Antigravity Plugin：Sidecar 常驻守护（`sidecars/wakeup-daemon/sidecar.json`）+ 本地 Unix Socket IPC + 零依赖 Stdio MCP Server（`mcp_config.json`，含内嵌守护回退，暴露全部 9 个工具）+ `PreInvocation`/`Stop` Hooks（`hooks.json`）+ 官方 `agentapi` 派发器；支持通过 `NOEMA_DAEMON_SOCKET` 切换为中心 Daemon 无状态代理。 |
| `@noegenesis/harness-codex`（`packages/codex`） | Codex CLI Adapter：私有 Unix Socket 常驻守护进程（`noema-codex daemon`，含 stale socket 清理）+ Stdio MCP 代理（`noema-codex mcp`，按请求 `_meta` 线程路由，暴露全部 9 个工具）+ fail-open `UserPromptSubmit`/`Stop` Hooks（`noema-codex hook`）+ `codex queue --resume` 派发器；支持通过 `NOEMA_DAEMON_SOCKET` 切换为中心 Daemon 代理。 |
| `@noegenesis/harness-daemon`（`packages/daemon`） | Central Daemon & Dashboard：单实例 `noema daemon` CLI、无状态 `noema mcp` 代理、可配置 `sqlite`（内建 `node:sqlite` WAL）/ `turso`（可选 `@libsql/client`）仓储与 Append-Only `trace_events`、Unix Socket `0600` 双向反向 RPC 桥接、仅绑定 `127.0.0.1` 的 HTTP + SSE API 与零构建模块化大盘 UI（`public/`）。 |

## 代码禁区

1. **禁止外部通道直连唤醒**：任何外部事件/平台适配代码都不得直接调用宿主的 `followup` / `steer`（如 DSH `agent.followup()` 或 Pi `pi.sendUserMessage()`），只能写入上下文或触发规则评估服务。
2. **禁止污染 DSH Session log**：禁止通过 `Session.append()` 写入未注册的自定义事件类型（会导致 Session 无法重开，详见 [.agents/evidence/dsh-host-api.md](evidence/dsh-host-api.md)）。
3. **禁止 `packages/core` 引入宿主依赖**：`packages/core` 禁止依赖 DSH、Pi 或任何特定宿主 SDK；`domain/` 禁止依赖文件系统或 `node:child_process`。
4. **禁止轮询 Agent 状态**：等待执行槽位释放必须订阅宿主 durable/生命周期事件（DSH `turn/end`、Pi `agent_end`、AGY / Codex `Stop` Hook），不轮询状态。
