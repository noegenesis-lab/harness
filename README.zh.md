# @noegenesis/harness

[English](README.md) | 中文

**面向多智能体宿主的自主持久化唤醒、上下文注入与跨 Harness 多轮子 Agent 委派套件。**

不同于传统事件驱动模式（外部消息一来就打断智能体），Noegenesis Harness 将**注意力的控制权交还给智能体**：QQ、邮件、飞书等外部平台与本地 CLI（`qq-cli`、`himalaya`、`lark-cli`、`fswatch`、`gh` 等）只能提供或注入上下文，**在且仅在智能体自己预设的可复用、持久化规则脚本判定满足时，才触发 Followup 或 Steer 唤醒**。

![自主持久化唤醒架构示意](packages/dsh/docs/preview.svg)

## 插件包一览

| 包名 | 目标宿主 | 说明 |
| --- | --- | --- |
| [`@noegenesis/harness-dsh`](packages/dsh/README.zh.md) | **DeepSeek Harness (DSH)** | 原生 DSH 插件 Bundle，对接 `storageDomain`、`agent.inject()` / `followup()` / `steer()` 与休眠 Session 恢复。 |
| [`@noegenesis/harness-pi`](packages/pi/README.zh.md) | **Pi Coding Agent** | 原生 Pi 扩展，对接 `pi.sendMessage({ triggerTurn: false })`、`pi.sendUserMessage({ deliverAs })`、`agent_end` 与原子本地持久化。 |
| [`@noegenesis/harness-agy`](packages/agy/README.zh.md) | **Google Antigravity (`agy`)** | 原生 Antigravity 插件，由常驻 Sidecar 守护进程、stdio MCP Server、`PreInvocation`/`Stop` Hooks 与 `agentapi` 唤醒组成。 |
| [`@noegenesis/harness-codex`](packages/codex/README.zh.md) | **Codex CLI** | 基于私有 Unix Socket 的本地常驻守护进程，整合 stdio MCP 工具、`UserPromptSubmit`/`Stop` Hooks 与 `codex queue` 唤醒。 |
| [`@noegenesis/harness-daemon`](packages/daemon/README.md) | **中心 Daemon 与大盘** | 单实例 `noema daemon` CLI、无状态 `noema mcp` 代理、可配置 `sqlite`/`turso` 存储、Append-Only `trace_events`、宿主反向 RPC 桥接、本地 HTTP/SSE API 与内置大盘 UI。 |
| [`@noegenesis/harness-core`](packages/core/README.md) | **宿主无关核心引擎** | 共享规则引擎、脚本 I/O 契约、通用 `ndjson`/`line` 流源托管、跨 Harness 多轮委派引擎（`pi`/`agy`/`dsh`/`codex`/`custom` stdio Driver）与统一工具定义。 |

## 核心设计

- **智能体主导注意力门控**：所有外部输入均由智能体自己的持久化脚本过滤，按需选择 `noop`、`stage`、`inject`、`followup` 或 `steer`。
- **可复用、路径完全自主的脚本**：不限语言（JS/TS、Python、Shell 或任意命令行），存放路径由智能体自由决定，同一脚本可通过不同参数在多条规则间复用并保持独立持久化状态。
- **平台无关接管任意本地基建 CLI**：
  - **拉取 / 自调度型 CLI**（`himalaya`、`gh`、`git`）：支持 `interval`、`cron`、`once`、动态 `nextRunAfterMs` 与 `turn_end` 续跑。
  - **前台流式 CLI**（`qq-cli event watch --continuous`、`lark-cli event consume`、`fswatch`、`tail -f`）：支持通用托管 `ndjson`/`line` 流源、可选 `batchWindowMs` 合批与 `SIGINT` 优雅退出。
- **跨 Harness 多轮双向子 Agent 委派**：
  - 任意主宿主（`dsh`、`pi`、`agy`、`codex`）均可通过 `delegate_spawn`、`delegate_send`、`delegate_manage` 异步调度同宿主或其他 Harness 并进行多轮双向交互。
  - 内置 5 个零 Socket / 纯 stdio 双向 Driver：**`pi`**（`pi --mode rpc`）、**`agy`**（`agy acp --stdio`）、**`dsh`**（`dsh --profile headless --patch <noema-dsh-rpc>`，零前置安装）、**`codex`**（`codex app-server`）与 **`custom`**（`jsonl` 常驻流或 `oneshot` 模板）。
  - 严格遵守注意力控制权反转：子 Agent 每轮收敛、报错或退出统一转成 `ContextEvent`（`source: "delegation:<id>"`）进入规则引擎，内置零子进程开销的 `on_turn`（单任务每轮唤醒）、`on_group_settled`（跨 Harness 并行 Fan-out 聚合后一次性唤醒）与 `manual`（全自定义脚本）三档策略，且支持宿主重启后凭 `remoteSessionId` 自动冷恢复续聊。
- **最大自由度**：不自造受限 DSL，不默认施加硬冷却或配额墙，所有护栏均可由智能体或用户按需开启。

请按你使用的宿主查看对应安装与上手指南：

- [DeepSeek Harness 使用指南（`@noegenesis/harness-dsh`）](packages/dsh/README.zh.md)
- [Pi Coding Agent 使用指南（`@noegenesis/harness-pi`）](packages/pi/README.zh.md)
- [Google Antigravity 使用指南（`@noegenesis/harness-agy`）](packages/agy/README.zh.md)
- [Codex CLI 使用指南（`@noegenesis/harness-codex`）](packages/codex/README.zh.md)
- [中心 Daemon 与大盘使用指南（`@noegenesis/harness-daemon`）](packages/daemon/README.md)
