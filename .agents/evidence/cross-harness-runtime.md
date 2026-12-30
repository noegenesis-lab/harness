# 跨 Harness 运行时与协议核对记录

本文件记录从本机已安装的 Harness（`pi`、`agy`、`dsh`、`codex`）CLI 与包源码中核对的双向交互协议、会话续聊机制与限制，作为跨 Harness 委派与宿主适配设计的上游事实依据。

## 核对环境与来源

- **Pi Coding Agent**：`@earendil-works/pi-coding-agent` `1.7.0`（`PATH` 中的 `pi`）
  - 核对文件：`pi --help`、`docs/rpc.md`、`docs/rpc-commands.md`、`docs/json.md`
- **Google Antigravity CLI (`agy`)**：`~/.local/bin/agy`
  - 核对来源：`agy --help`、`agy acp --help`、内建 `conversations` / `agy-customizations`（`hooks.md` / `mcp_servers.md` / `plugins.md`）skill 与本机 `agy CLI` 运行时环境实测
- **DeepSeek Harness (`dsh`)**：`~/.bun/bin/dsh`
  - 核对源码：`@deepseek-ai/dsh-headless`（`README.md`、`cordis.patch.yml`、`lib/index.js`、`lib/startup.js`）、`@deepseek-ai/dsh-agent`（`README.md`）、`@deepseek-ai/dsh-subagent`（`README.md`）、`@deepseek-ai/dsh`（`lib/profile-boot-*.js`）
- **OpenAI Codex CLI (`codex`)**：`0.177.3`（使用隔离 `CODEX_HOME` 与本地模拟 Responses 服务实测）
  - 核对来源：`codex app-server` stdio RPC 实测、stdio MCP 握手与 `tools/call` 实测、`codex queue --help` 及实测入队、`UserPromptSubmit` / `Stop` Hook 协议核对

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
- **作为主宿主的运行环境与隔离事实（本机实测与官方文档核对）**：
  - **Sidecar 生命周期**：`agy CLI` 不会自动拉起插件 `sidecars/*/sidecar.json`（该机制仅 Antigravity App 支持）；因此 `@noegenesis/harness-agy` 在无外部 Sidecar 时，会在 stdio MCP Server 子进程内自动启动 Embedded Daemon 托管 `wakeup.sock`。
  - **环境变量隔离（按执行域区分）**：
    - **`run_command`（Agent 执行的 Shell 命令）**：**包含** `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_CONVERSATION_ID`、`ANTIGRAVITY_AGENTAPI_EXE`、`ANTIGRAVITY_PROJECT_ID`；但默认运行在终端沙盒内，阻止访问本地回环 HTTP 端口与工作区 / `/tmp` 之外的 Unix Socket（如 `$PLUGIN_DATA/wakeup.sock`，实测 `connect EPERM`），需 `BypassSandbox` 经用户审批才能直连。
    - **stdio MCP Server 子进程（Embedded Daemon 所在进程）**：**不包含** `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`（仅收到 `PLUGIN_ROOT`、`PLUGIN_DATA` 及 `mcp_config.json` 显式声明的 `env`），因此由它拉起的 `agentapi` 与 `delegate_spawn` 子 Agent 进程也均无这些变量，调用 `agentapi send-message` 时必然报错 `ANTIGRAVITY_LS_ADDRESS is not set`。
    - **命令 Hook 进程（`SessionStart` / `PreInvocation` / `Stop`）**：在 `agy 1.6.5` 中通过**外层用户终端直接启动的交互式会话**与**内层 `run_command` 嵌套启动的 `agy -p` 会话**同场对照实测（插件 `hooks.json` 与临时工作区 `.agents/hooks.json` 均仅记录变量名与格式）：
      - **外层真实交互式 `agy` 会话**（父 Shell 无 `ANTIGRAVITY_*`）：插件 Hook 连续抓包仅收到 **`ANTIGRAVITY_CONVERSATION_ID`、`PLUGIN_DATA`、`PLUGIN_ROOT`** 3 个变量（`ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE` 全部缺失）；`PreInvocation` 与 `Stop` 后 daemon 的 `agentApiAvailable` 均保持 `false`。
      - **内层嵌套 `agy -p`（自 `run_command` 启动，父进程已带 11 个 `ANTIGRAVITY_*` 变量）**：插件 `hooks.json` 与工作区 `.agents/hooks.json` 的 `SessionStart` / `PreInvocation` / `Stop` **均收到全部 11 个 `ANTIGRAVITY_*` 变量**（插件 Hook 另含 `PLUGIN_DATA` / `PLUGIN_ROOT`）。
      - **结论**：`agy` CLI **不会向 Hook 主动注入 LS 凭据**，只会透传 `agy` 启动时父进程的环境变量（并注入 `ANTIGRAVITY_CONVERSATION_ID`，插件 Hook 另注入 `PLUGIN_DATA` / `PLUGIN_ROOT`）。此前在 `agy 1.6.4` 上于 `run_command` 内嵌套拉起 `agy --input-format stream-json` 测得的“Hook 自动同步凭据并唤醒空闲会话”属于**嵌套继承假阳性**。
      - **沙盒补充实测（`agy 1.6.5`）**：标准终端沙盒阻止访问 `$PLUGIN_DATA/wakeup.sock`（需 `BypassSandbox`），但允许读写 `/tmp` 与读取 `$TMPDIR`。
      - **可执行路径事实**：`agy 1.6.4` / `1.6.5` 中 `ANTIGRAVITY_AGENTAPI_EXE` 指向 `agy` 主二进制本身（basename 为 `agy` 而非 `agentapi`），而 `~/.gemini/antigravity-cli/bin/agentapi` 为包装 `exec ".../agy" agentapi "$@"` 的 shell shim；`CliAgentApiClient` 仍保留对 `agy`/`agy.exe` 的信任及自动前置 `agentapi` 子命令逻辑（供 App Sidecar、显式注入或未来宿主支持时复用）。
      - **待重验时机**：`agy` CLI 升级或上游新增 Hook/MCP LS 凭据注入时，需**在用户终端直接启动的非嵌套 `agy` 会话**下重新核对 Hook 环境变量清单。
  - **Hooks 契约约束**：`PreInvocation` Hook 在**每次模型调用前**同步冷启执行（一轮多次工具调用会触发多次，`invocationNum` 为 `0, 1, 2...`）；`Stop` Hook 在由 `Stop` 强制续跑后的下一次停止时会携带 `continuationActive: true`（直至下一条用户消息才重置），且所有 Hook 均同步阻塞 Agent 主循环。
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

### 4. OpenAI Codex CLI (`codex app-server` & 宿主接入)

- **作为被委派子端（`codex app-server` stdio JSON-RPC 2.0）**：
  - **握手与线程生命周期**：发送 `initialize`（`{ clientInfo: { name, version } }`）与通知 `initialized` 后，通过 `thread/start`（`{ cwd, model? }`）新建线程并返回 `{ thread: { id } }`；进程重启后只要共享同一 `CODEX_HOME`，可通过 `thread/resume`（`{ threadId, cwd, model? }`）冷恢复同一线程 ID 并继续多轮交互。
  - **轮次控制命令**：
    - `turn/start`：`{ threadId, input: [{ type: "text", text, text_elements: [] }] }`，同步返回 `{ turn: { id, status } }`（需注意 `turn/completed` 可能与 `turn/start` 响应位于同一个 stdout 分块中）。
    - `turn/steer`：`{ threadId, expectedTurnId, input: [{ type: "text", text, text_elements: [] }] }`（仅在当前轮运行中且无本地积压队列时使用）。
    - `turn/interrupt`：`{ threadId, turnId }`（触发中断，收敛状态为 `interrupted`）。
  - **流式通知与收敛信号**：
    - `item/completed`：`params: { threadId, turnId, item: { type: "agentMessage", phase?: "commentary" | "final_answer", text } }`；`phase === "commentary"` 映射为进度回调 `onProgress`，其余 `agentMessage` 聚合为回复正文（需按 `threadId` 和 `turnId` 过滤）。
    - `turn/completed`：`params: { threadId, turn: { id, status: "completed" | "interrupted" | "failed", items?, error?: { message } } }` 为真正收敛信号。
  - **服务端反向审批请求（无人值守 fail-closed）**：
    - `item/commandExecution/requestApproval` / `item/fileChange/requestApproval` → `{ decision: "decline" }`；
    - `item/permissions/requestApproval` → `{ permissions: {}, scope: "turn" }`；
    - `mcpServer/elicitation/request` → `{ action: "decline", content: null, _meta: null }`；
    - 其余未知服务端请求返回 JSON-RPC `-32601`。
- **作为主宿主（MCP + Hooks + `codex queue`）**：
  - **MCP 握手与线程路由**：stdio MCP 子进程**不会**收到 `CODEX_THREAD_ID` 环境变量；Codex 客户端会先探测 `server/discover`，收到 `-32601` 后走标准 `initialize` / `tools/list` / `tools/call`。单次 `tools/call` 的 `params._meta.threadId` 与 `params._meta["x-codex-turn-metadata"].thread_id` 均携带发起调用的线程 ID，必须按单次调用元数据路由而非进程级全局变量。
  - **Hooks 契约**（`${CODEX_HOME:-$HOME/.codex}/hooks.json`）：
    - `UserPromptSubmit`：stdin 传入 `{ hook_event_name, session_id }`，返回 `{ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "..." } }` 注入非唤醒上下文。
    - `Stop`：stdin 传入 `{ hook_event_name, session_id, stop_hook_active? }`，返回 `{ decision: "block", reason: "..." }` 触发同轮续跑；当 `stop_hook_active === true` 时仅释放重入锁并返回 `{}` 防止无限递归。
  - **后台入队唤醒**：`codex queue --thread <id> --message <text> --resume` 可为目标线程入队。根据 `codex queue --help`，`--resume` 恢复失败时仅打印警告而不会回滚入队，因此客户端严禁在收到警告时自动重试（否则造成重复消息）。

---

## 适用条件与重验时机

- `pi` RPC 契约适用于 `@earendil-works/pi-coding-agent 1.7.0`。
- `dsh` headless/agent 契约适用于 `@deepseek-ai/dsh-headless` 与 `@deepseek-ai/dsh-agent` 当前全局安装版本；首次联调 `dsh --profile headless --patch <noema-dsh-rpc.yml>` 时需实测模块解析路径与 `ctx.agents.resume()` 的实际行为。
- `agy` `stream-json` 与 `acp` 的 wire schema 需在首次 live 联调时实测抓包定稿并回写本文件。
- `codex` `app-server`、MCP `_meta`、Hooks 与 `codex queue --resume` 契约基于 Codex CLI `0.177.3` 实测；Codex CLI 升级后需复核 `turn/start` 输入结构、`_meta` 线程字段及 `codex queue --resume` 的恢复行为。
