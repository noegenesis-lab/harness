# AGENTS.md

`noema-harness` 是多宿主自主持久化唤醒插件套件（pnpm Monorepo）：让智能体在 DeepSeek Harness (`@noegenesis/harness-dsh`)、Pi Coding Agent (`@noegenesis/harness-pi`)、Google Antigravity (`@noegenesis/harness-agy`)、Codex CLI (`@noegenesis/harness-codex`) 及中心守护进程 (`@noegenesis/harness-daemon`) 中通过可复用、可持久化的脚本自主决定何时触发 Followup 以及注入哪些上下文，实现持续自主工作。

## 主题导航

| 主题 | 文档 | 说明 |
| --- | --- | --- |
| 架构与技术栈 | [.agents/ARCHITECTURE.md](.agents/ARCHITECTURE.md) | 技术栈选型依据、模块边界、依赖方向与代码禁区 |
| 自主唤醒与上下文注入规范 | [.agents/specs/autonomous-wakeup.md](.agents/specs/autonomous-wakeup.md) | 资产模型、脚本 I/O 契约、触发驱动、Agent 工具面与验收标准 |
| 中心 Daemon 与大盘规范 | [.agents/specs/central-daemon.md](.agents/specs/central-daemon.md) | 单一中心 `noema daemon`、可配置 SQLite/Turso、`trace_events`、`L0 → L1 → L2` 递归委派与遥测契约 |
| 设计权衡（001，已采纳） | [.agents/proposals/001-design-decisions.md](.agents/proposals/001-design-decisions.md) | 脚本作用域、推送通道、可选护栏与多 Session 路由方案权衡 |
| 跨 Harness 委派（002，已采纳） | [.agents/proposals/002-cross-harness-delegation.md](.agents/proposals/002-cross-harness-delegation.md) | 跨 Harness 多轮子 Agent 委派架构、stdio 双向 Driver（`pi`/`agy`/`dsh`/`codex`/`custom`）与工具面 |
| 中心 Daemon 与大盘提案（003，已采纳） | [.agents/proposals/003-central-daemon-and-dashboard.md](.agents/proposals/003-central-daemon-and-dashboard.md) | 统一中心 `noema daemon`、多级递归委派、遥测与大盘方案取舍结论 |
| DSH 宿主 API 核对记录 | [.agents/evidence/dsh-host-api.md](.agents/evidence/dsh-host-api.md) | 本机 DSH 安装包实测核对的 Agent、Schedule、Storage 与 Bundle 事实 |
| 跨 Harness 运行时核对记录 | [.agents/evidence/cross-harness-runtime.md](.agents/evidence/cross-harness-runtime.md) | 本机 `pi --mode rpc`、`agy`（含主宿主环境/沙盒/Hook 隔离实测）、`dsh` 与 `codex` 协议核对记录 |
| 待办事项 | [.agents/todos/](.agents/todos/) | 各专题当前未完成项、阻塞点与下一步 |

## 全仓硬规则

- **核心红线（注意力的控制权反转）**：外部平台（如 QQ 等，由 `qq-cli` 等基建 CLI 接入）只能提供或注入上下文，**严禁绕过 Agent 预设规则直接触发 `agent.followup()` / `agent.steer()`**；Followup 在且仅在 Agent 自己预设的持久化规则满足时触发。
- **最大自由度原则**：优先赋予 Agent 最大的表达与自治自由。不自造受限 DSL，不限制脚本语言与外部 CLI 调用，不强加不可关闭的“保姆式”硬限流；所有限制性策略默认保持轻量或可选配置。
- **模块与宿主边界**：`packages/core` 内部严格保持单向依赖（`domain/` → `services/` → `runtime/` & `tools/`），禁止引入任何宿主 SDK；各适配与守护包（`packages/{dsh,pi,agy,codex,daemon}`）仅单向依赖 `packages/core`；严禁向 DSH Session log 写入自定义事件类型，DSH 持久化运行态统一走 `ctx.storageDomain`。
- **工程约定**：TypeScript（ESM）+ pnpm + Biome（2 空格缩进、单引号）+ `tsrs`（类型检查与 ESM 构建）+ Vitest；`.ts`/`.tsx` 文件名使用 `kebab-case`；提交前需通过 lint、format、typecheck 与测试。
