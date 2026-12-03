# 跨 Harness 运行时与协议核对记录

本文件记录从本机已安装的三大 Harness（`pi`、`agy`、`dsh`）CLI 与包源码中核对的双向交互协议、会话续聊机制与限制，作为跨 Harness 委派设计的上游事实依据。

## 核对环境与来源

- **Pi Coding Agent**：`@earendil-works/pi-coding-agent` `1.7.0`（`/Users/fu050409/Library/pnpm/bin/pi`）
  - 核对文件：`pi --help`、`docs/rpc.md`、`docs/rpc-commands.md`、`docs/json.md`
- **Google Antigravity CLI (`agy`)**：`/Users/fu050409/.local/bin/agy`
  - 核对来源：`agy --help`、`agy acp --help`、内建 `conversations` skill
- **DeepSeek Harness (`dsh`)**：`/Users/fu050409/.bun/bin/dsh`
  - 核对源码：`@deepseek-ai/dsh-headless`（`README.md`、`cordis.patch.yml`、`lib/index.js`、`lib/startup.js`）、`@deepseek-ai/dsh-agent`（`README.md`）、`@deepseek-ai/dsh-subagent`（`README.md`）、`@deepseek-ai/dsh`（`lib/profile-boot-*.js`）

---

## 已核实事实

### 1. Pi Coding Agent (`pi --mode rpc`)

- **启动方式**：`pi --mode rpc`（可配合 `--session-id <id>` / `--session <path|id>` / `--session-dir <dir>` / `--model` / `--provider` / `--thinking` / `--no-session`）。
- **传输帧格式**：
  - 严格 JSONL（以 `\n` 分隔，允许前导 `\r`）；`stdout` 专用于协议记录，诊断日志走 `stderr`。
  - **重要边界**：不得使用 Node.js `readline` 按行切分，因为 `readline` 会把 JSON 字符串内合法的 Unicode 行分隔符 `U+2028` / `U+2029` 当作换行符；必须使用字节/UTF-8 流并仅按 `\n` 拆分。
  - 必须持续消费 `stdout`，否则管道缓冲区满会导致 Pi 阻塞。
- **核心 stdin 命令（均支持可选 `id` 用于响应关联）**：
  - `prompt`：`{ "id": "req-1", "type": "prompt", "message": "...", "streamingBehavior"?: "steer" | "followUp" }`。当 Agent 正在流式输出时，省略 `streamingBehavior` 会返回错误。
  - `steer`：`{ "type": "steer", "message": "..." }`（当前工具调用结束后、下一次 LLM 请求前介入）。
  - `follow_up`：`{ "type": "follow_up", "message": "..." }`（当前轮彻底完成后再投递）。
  - `abort`：`{ "type": "abort" }`（中止当前执行并等待空闲后返回；若要同时清空队列，需先发 `clear_queue`）。
  - `get_state`：`{ "type": "get_state" }`（返回 `isStreaming`、`sessionId`、`sessionFile`、`messageCount` 等；RPC 模式启动时不像 `--mode json` 那样输出 `session` header，需通过 `get_state` 读取 `sessionId`）。
- **核心 stdout 事件与收敛边界**：
  - `response`：同步确认命令受理（`success: true/false`、`data.disposition: "started" | "queued" | "handled"`），**不代表模型执行结束**。
  - `message_end`：单条消息完成（携带权威完整 `message`）。
  - `turn_end`：单次 assistant 响应及其工具调用完成。
  - `agent_end`：单次底层 run 结束（可能随后发生自动重试、压缩恢复或队列续跑）。
  - **`agent_settled`**：**真正收敛信号**（`{ "type": "agent_settled", "aborted": boolean }`），表示 Pi 不会再自动继续执行。

### 2. Google Antigravity CLI (`agy`)

- **两种常驻 stdio 多轮模式**：
  1. **Stream-JSON 模式**：`agy --input-format stream-json --output-format stream-json --print=""`
     - `agy --help` 明确声明：`--input-format stream-json` 从 `stdin` 逐行读取 NDJSON 消息并逐轮执行，且要求搭配 `--output-format stream-json`。
     - 支持 `--conversation` / `-r` / `--resume <id>` 续聊、`--model`、`--effort`、`--mode`（`accept-edits` / `auto` / `plan`）、`--add-dir`、`--sandbox`、`--dangerously-skip-permissions`、`--print-timeout`。
     - **已踩坑提示（实测验证）**：`--print` 会把紧跟其后的参数当作 prompt 文本（例如 `agy --print --input-format stream-json` 会报错 `--print took "--input-format" as its prompt`）；因此 `--input-format` / `--output-format` 必须放在 `--print=""` 之前或将空 prompt 显式附着在 `--print=""` 上。
  2. **ACP 模式（首选标准协议，已实机握手核实）**：`agy acp --stdio`
     - 实机握手 `initialize`（`protocolVersion: 1`）返回 `agentInfo: { name: "Antigravity ACP Server", version: "1.5.22" }`。
     - 实测声明的能力：`loadSession: true`、`promptCapabilities: { image: true, audio: false, embeddedContext: true }`、`sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} }`。
     - 通过标准 JSON-RPC 2.0 `session/new`（`{ cwd, mcpServers: [] }`）、`session/resume` / `session/load`、`session/prompt`、`session/update` 通知、`session/cancel` 与 `session/close` 实现完整多轮双向交互与断点续聊。
     - **已踩坑提示（实测验证）**：`--app-data-dir` 必须为相对目录名（不能传绝对路径，否则报 `must not be absolute`）；默认启动 `agy acp --stdio` 不应传入该参数。
- **待联调重验项**：
  - `agy acp --stdio` 已完成 `initialize` 与 `session/new` 路由核对；真实模型调用下的 `session/update` 细粒度事件与 `session/request_permission` 需在非沙盒 live 联调时复核。

### 3. DeepSeek Harness (`dsh`)

- **原生 `dsh --profile headless` 的局限**：
  - `@deepseek-ai/dsh-headless`（`lib/index.js`）仅支持 **one-shot 单轮执行**：通过 `ctx.agents.create()` 创建单次 Agent、发送 1 条 `agent.followup()`、`await agent.whenIdle()`、`sessions.flush()`、向 `stdout` 输出最终文本后立即调用 `ctx.appExit()` 退出，不支持多轮交互。
- **通过 `--patch` 构建常驻 stdio RPC 模式的可行性（已核实）**：
  - `dsh` 启动器（`@deepseek-ai/dsh` `profile-boot`）原生支持 `dsh --profile headless --patch <overlay.yml>`，在 profile 补丁栈之上叠加自定义 Cordis patch。
  - 在 overlay patch 中可 `disabled: true` 禁用 `headless-startup` 和 `headless-runner`，并 `insert` 一个由 `@noegenesis/harness-dsh` 提供的轻量 `noema-dsh-rpc` Cordis 插件。
  - 该插件可直接复用已核实的 DSH 核心 API：
    - `ctx.agents.create({ sessionId, meta: { cwd }, agentOptions, setup })` 与 `ctx.agents.resume({ sessionId, setup })`（用于新建或按 `sessionId` 冷恢复）；
    - `agent.followup()` / `agent.steer()` / `agent.cancel(cause, { keepInbox })` / `agent.whenIdle()`；
    - `ctx.sessions.flush(agent.session)` 与折叠 `agent.session.events`（`turn/start`、`assistant/message`、`turn/end`）提取权威回复文本与结束原因；
    - `ctx.get('appExit')` 在 `stdin` 关闭或收到 `close` 命令时优雅退出。
- **DSH 内建 `ctx.subagents` 的定位差异**：
  - 本机已安装 `@deepseek-ai/dsh-subagent`（提供同进程 `one-shot` 与 `continuable` 子 Agent），其特点是 **Settlement / Report 会直接唤醒父 Agent（`followup` / `steer`）**，且仅限同进程 DSH 内部。
  - `noema-harness` 的委派能力定位于**跨 Harness 调度**与**遵守注意力控制权反转**（所有子端回报统一经 `ContextEvent` 进入规则引擎），不替代、不冲突于 DSH 原生 `ctx.subagents`。

---

## 适用条件与重验时机

- `pi` RPC 契约适用于 `@earendil-works/pi-coding-agent 1.7.0`。
- `dsh` headless/agent 契约适用于 `@deepseek-ai/dsh-headless` 与 `@deepseek-ai/dsh-agent` 当前全局安装版本；首次联调 `dsh --profile headless --patch <noema-dsh-rpc.yml>` 时需实测模块解析路径与 `ctx.agents.resume()` 的实际行为。
- `agy` `stream-json` 与 `acp` 的 wire schema 需在首次 live 联调时实测抓包定稿并回写本文件。
