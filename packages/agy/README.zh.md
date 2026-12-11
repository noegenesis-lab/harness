# @noegenesis/harness-agy

[English](README.md) | 中文

**面向 Google Antigravity（`agy` / Antigravity 2.0）的自主持久化唤醒、上下文注入与跨 Harness 多轮子 Agent 委派插件。**

完全基于 Antigravity 官方公开扩展机制——**Sidecar**、**MCP Server**、**Hooks** 与 **`agentapi`** 构建：外部平台与本地 CLI（`qq-cli`、`himalaya`、`lark-cli`、`fswatch`、`gh` 等）只能提供上下文，**在且仅在智能体自己预设的可复用、持久化规则脚本判定满足时，才触发 Followup 唤醒**。

## 在 Antigravity 中的协作架构

- **Sidecar 守护进程**（`sidecars/wakeup-daemon/sidecar.json`）：在 **Antigravity App** 中由宿主自动拉起并维护生命周期，承载规则调度器、托管前台流源（`ndjson`/`line`）、原子 JSON 持久化状态（`$PLUGIN_DATA/state.json`）及本地 Unix Socket（`$PLUGIN_DATA/wakeup.sock`）。
- **MCP Server + 内嵌守护回退**（`mcp_config.json`，暴露为 `noema-harness_mcp/*`）：通过 stdio 向智能体暴露全部 9 个工具（6 个 `wakeup_*` + 3 个 `delegate_*`），优先经本地 IPC 转发给外部 Sidecar。在 **`agy` CLI**（不自动托管插件 Sidecar）中，MCP Server 启动后检测到无外部 Sidecar 时会自动在进程内拉起常驻守护与 `wakeup.sock`，让定时巡检、托管流源、跨 Harness 子 Agent 委派与 Hooks 开箱即用。
- **Hooks**（`hooks.json`）：
  - `PreInvocation`：自动记录当前活跃会话 ID，拉取守护进程中排队的非唤醒 `inject` 上下文（以及在无活跃 waiter 时滞留的后台唤醒），通过 `injectSteps` 在下次模型推理前注入。
  - `Stop`：在回合结束前排空未消费的后台唤醒并触发 `turn_end` 规则评估，命中且非用户主动取消时直接返回 `{ "decision": "continue", "reason": "..." }` 实现同轮续跑。
- **后台唤醒（`agentapi` + 原生后台任务响应唤醒）**：
  - 在 **Antigravity App Sidecar** 环境中（由宿主注入 `ANTIGRAVITY_LS_ADDRESS`），直接调用 `agentapi send-message` / `agentapi new-conversation` 唤醒会话。
  - 在 **`agy` CLI** 中（MCP 子进程无法获得 `ANTIGRAVITY_LS_ADDRESS`），守护进程会将唤醒原子写入沙盒可读的按用户隔离队列（`$TMPDIR/noema-harness-<uid>/wakeups/<conversationId>/`）。智能体在结束回合前通过标准沙盒后台 `run_command` 启动 `noema-agy-wait`（`node ~/.gemini/config/plugins/noema-harness/dist/cli/wait.js`），零轮询监听该队列并在规则触发时打印唤醒内容并退出 `0`，从而借由 Antigravity 与 `schedule` 相同的原生后台任务 Reactive Wakeup 机制自动唤醒空闲会话；即使未启动 waiter，唤醒也会保留并在下次 `Stop` / `PreInvocation` Hook 自动送达，不会静默丢失。

## Antigravity App 与 `agy` CLI 能力对照

| 能力 | Antigravity App（启用 Sidecar） | `agy` CLI（MCP 内嵌守护） |
| --- | --- | --- |
| 全部 9 个 MCP 工具（`noema-harness_mcp/*`）与 `wakeup_rule_test` | 支持 | 支持 |
| 跨 Harness 多轮委派（`pi` / `dsh` / `agy` / `custom`） | 支持（`agentapi` 后台唤醒） | 支持（`noema-agy-wait` 后台任务响应唤醒 + `Stop`/`PreInvocation` Hooks） |
| 定时、Cron 与托管流源（`noop` / `stage` / `inject`） | 支持 | 支持（CLI 会话存活期间） |
| 非唤醒上下文注入（`PreInvocation` Hook） | 支持 | 支持 |
| 回合结束自主续跑（`turn_end` + `Stop` Hook） | 支持 | 支持 |
| 空闲态后台主动唤醒（`followup` / `steer`） | 直接经 `agentapi` | 经 `noema-agy-wait` 后台任务原生响应唤醒（标准沙盒内即可，无需 `ANTIGRAVITY_LS_ADDRESS`） |

## 安装与启用

1. 安装 `@noegenesis/harness-agy`（确保其依赖 `@noegenesis/harness-core` 一并安装），并将包目录链接或放置到 Antigravity 插件目录（例如 `~/.gemini/config/plugins/noema-harness` 或工作区 `.agents/plugins/noema-harness`）：

```bash
npm install --prefix ~/.gemini/noema-harness-pkg @noegenesis/harness-agy
ln -s ~/.gemini/noema-harness-pkg/node_modules/@noegenesis/harness-agy ~/.gemini/config/plugins/noema-harness
```

2. **（仅 Antigravity App 需要）** 在 `~/.gemini/config/config.json` 中按 Sidecar ID 启用：

```json
{
  "sidecars": {
    "noema-harness/wakeup-daemon": {
      "enabled": true
    }
  }
}
```

*（在 **`agy` CLI** 中无需修改 `config.json`，MCP Server 会在未检测到外部 Sidecar 时自动内嵌启动守护进程。）*

3. 重启 Antigravity 或重载插件，即可同时激活 MCP 工具（`noema-harness_mcp/*`）、Hooks 与常驻守护。

4. **（可选，`agy` CLI）** 若希望一次性放行本插件的全部 9 个 MCP 工具而不逐个弹窗，可在 `~/.gemini/antigravity-cli/settings.json` 中添加整服放行规则（同时确认 `permissions.ask` 中无 `mcp(*)` 等更宽泛的覆盖规则）：

```json
{
  "permissions": {
    "allow": [
      "mcp(noema-harness_mcp/*)"
    ]
  }
}
```

## 智能体工具

通过 MCP 暴露与 DSH、Pi 完全一致的 9 个工具：

- `wakeup_script_manage`
- `wakeup_source_manage`
- `wakeup_rule_put`
- `wakeup_rule_list`
- `wakeup_rule_control`
- `wakeup_rule_test`
- `delegate_spawn`：在 `pi`（`pi --mode rpc`）、`dsh`（`dsh --profile headless --patch`）、`agy`（`agy acp --stdio`）或 `custom`（`jsonl`/`oneshot`）上异步启动持久化多轮子 Agent
- `delegate_send`：向已有委派发送多轮追问或 `steer` 指令（支持凭 `remoteSessionId` 自动冷恢复）
- `delegate_manage`：列出/查看委派状态、读取落盘长输出（`read_output`）、`abort` 中止当前轮或 `close`/`cancel` 结案

## 可选环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NOEMA_WAKEUP_DATA_DIR` | `$PLUGIN_DATA` 或 `~/.gemini/noema-wakeup` | 存放 `state.json`、`wakeup.sock` 与缺省脚本目录。 |
| `NOEMA_WAKEUP_QUEUE_DIR` | `$TMPDIR/noema-harness-<uid>/wakeups` | `agy` CLI 下供 `noema-agy-wait` 监听的按用户隔离唤醒队列目录（沙盒内可读写）。 |
| `NOEMA_WAKEUP_PAUSED` | `false` | 设为 `1` 或 `true` 时暂停守护进程内全部自动定时与流源。 |
| `NOEMA_WAKEUP_EMBEDDED_SIDECAR` | `true` | 设为 `0` 或 `false` 时禁止 MCP Server 在无外部 Sidecar 时自动内嵌启动守护进程。 |
| `AGENTAPI_BIN` | 自动探测（`ANTIGRAVITY_AGENTAPI_EXE`、`~/.gemini/antigravity*/bin/agentapi` 或 `PATH`） | 覆盖 `agentapi` 可执行文件路径。 |

## Antigravity 平台语义说明

- **`inject`**：由 `PreInvocation` Hook 在下一次模型调用前注入（若会话空闲，则在下次唤醒时自动一并带出）。
- **`steer`**：统一经 `agentapi send-message` 排队投递（Antigravity 暂无运行中异步插队原语）。
- Sidecar 未启动时，`PreInvocation` 与 `Stop` Hook 会在毫秒级 fail-open 放行，绝不阻塞正常对话。
