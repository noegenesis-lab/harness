# @noegenesis/harness

[English](README.md) | 中文

**面向多智能体宿主的自主持久化唤醒与上下文注入套件。**

不同于传统事件驱动模式（外部消息一来就打断智能体），Noegenesis Harness 将**注意力的控制权交还给智能体**：QQ、邮件、飞书等外部平台与本地 CLI（`qq-cli`、`himalaya`、`lark-cli`、`fswatch`、`gh` 等）只能提供或注入上下文，**在且仅在智能体自己预设的可复用、持久化规则脚本判定满足时，才触发 Followup 或 Steer 唤醒**。

![自主持久化唤醒架构示意](packages/dsh/docs/preview.svg)

## 插件包一览

| 包名 | 目标宿主 | 说明 |
| --- | --- | --- |
| [`@noegenesis/harness-dsh`](packages/dsh/README.zh.md) | **DeepSeek Harness (DSH)** | 原生 DSH 插件 Bundle，对接 `storageDomain`、`agent.inject()` / `followup()` / `steer()` 与休眠 Session 恢复。 |
| [`@noegenesis/harness-pi`](packages/pi/README.zh.md) | **Pi Coding Agent** | 原生 Pi 扩展，对接 `pi.sendMessage({ triggerTurn: false })`、`pi.sendUserMessage({ deliverAs })`、`agent_end` 与原子本地持久化。 |
| [`@noegenesis/harness-agy`](packages/agy/README.zh.md) | **Google Antigravity (`agy`)** | 原生 Antigravity 插件，由常驻 Sidecar 守护进程、stdio MCP Server、`PreInvocation`/`Stop` Hooks 与 `agentapi` 唤醒组成。 |
| [`@noegenesis/harness-core`](packages/core/README.md) | **宿主无关核心引擎** | 共享规则引擎、脚本 I/O 契约、通用 `ndjson`/`line` 流源托管、延迟上下文物化与统一工具定义。 |

## 核心设计

- **智能体主导注意力门控**：所有外部输入均由智能体自己的持久化脚本过滤，按需选择 `noop`、`stage`、`inject`、`followup` 或 `steer`。
- **可复用、路径完全自主的脚本**：不限语言（JS/TS、Python、Shell 或任意命令行），存放路径由智能体自由决定，同一脚本可通过不同参数在多条规则间复用并保持独立持久化状态。
- **平台无关接管任意本地基建 CLI**：
  - **拉取 / 自调度型 CLI**（`himalaya`、`gh`、`git`）：支持 `interval`、`cron`、`once`、动态 `nextRunAfterMs` 与 `turn_end` 续跑。
  - **前台流式 CLI**（`qq-cli event watch --continuous`、`lark-cli event consume`、`fswatch`、`tail -f`）：支持通用托管 `ndjson`/`line` 流源、可选 `batchWindowMs` 合批与 `SIGINT` 优雅退出。
- **最大自由度**：不自造受限 DSL，不默认施加硬冷却或配额墙，所有护栏均可由智能体或用户按需开启。

请按你使用的宿主查看对应安装与上手指南：

- [DeepSeek Harness 使用指南（`@noegenesis/harness-dsh`）](packages/dsh/README.zh.md)
- [Pi Coding Agent 使用指南（`@noegenesis/harness-pi`）](packages/pi/README.zh.md)
- [Google Antigravity 使用指南（`@noegenesis/harness-agy`）](packages/agy/README.zh.md)
