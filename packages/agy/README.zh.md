# @noegenesis/harness-agy

[English](README.md) | 中文

**面向 Google Antigravity（`agy` / Antigravity 2.0）的自主持久化唤醒与上下文注入插件。**

完全基于 Antigravity 官方公开扩展机制——**Sidecar**、**MCP Server**、**Hooks** 与 **`agentapi`** 构建：外部平台与本地 CLI（`qq-cli`、`himalaya`、`lark-cli`、`fswatch`、`gh` 等）只能提供上下文，**在且仅在智能体自己预设的可复用、持久化规则脚本判定满足时，才触发 Followup 唤醒**。

## 在 Antigravity 中的协作架构

- **Sidecar 守护进程**（`sidecars/wakeup-daemon/sidecar.json`）：由 Antigravity 自动拉起并维护生命周期，承载规则调度器、托管前台流源（`ndjson`/`line`）、原子 JSON 持久化状态（`$PLUGIN_DATA/state.json`）及本地 Unix Socket（`$PLUGIN_DATA/wakeup.sock`）。
- **MCP Server**（`mcp_config.json`）：通过 stdio 向智能体暴露统一的 6 个 `wakeup_*` 工具，优先经本地 IPC 转发给 Sidecar（若 Sidecar 未开启则自动降级为直接读写共享状态文件）。
- **Hooks**（`hooks.json`）：
  - `PreInvocation`：在下次模型推理前拉取 Sidecar 中排队的非唤醒 `inject` 上下文，通过 `injectSteps` 注入。
  - `Stop`：在回合结束前触发 `turn_end` 规则评估，命中时直接返回 `{ "decision": "continue", "reason": "..." }` 实现同轮续跑。
- **后台唤醒（`agentapi`）**：当定时或流源规则触发 `followup` / `steer` 时，Sidecar 调用 `agentapi send-message` 唤醒指定会话，或调用 `agentapi new-conversation` 新建会话处理。

## 安装与启用

1. 安装 `@noegenesis/harness-agy`（确保其依赖 `@noegenesis/harness-core` 一并安装），并将包目录链接或放置到 Antigravity 插件目录（例如 `~/.gemini/config/plugins/noema-harness` 或工作区 `.agents/plugins/noema-harness`）：

```bash
npm install --prefix ~/.gemini/noema-harness-pkg @noegenesis/harness-agy
ln -s ~/.gemini/noema-harness-pkg/node_modules/@noegenesis/harness-agy ~/.gemini/config/plugins/noema-harness
```

2. 在 `~/.gemini/config/config.json` 中启用 Sidecars：

```json
{
  "sidecars": {
    "enabled": true
  }
}
```

3. 重启 Antigravity 或重载插件，即可同时激活 Sidecar、MCP 工具与 Hooks。

## 智能体工具

通过 MCP 暴露与 DSH、Pi 完全一致的 6 个工具：

- `wakeup_script_manage`
- `wakeup_source_manage`
- `wakeup_rule_put`
- `wakeup_rule_list`
- `wakeup_rule_control`
- `wakeup_rule_test`

## 可选环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NOEMA_WAKEUP_DATA_DIR` | `$PLUGIN_DATA` 或 `~/.gemini/noema-wakeup` | 存放 `state.json`、`wakeup.sock` 与缺省脚本目录。 |
| `NOEMA_WAKEUP_PAUSED` | `false` | 设为 `1` 或 `true` 时暂停 Sidecar 内全部自动定时与流源。 |
| `AGENTAPI_BIN` | `agentapi` | 覆盖 `agentapi` 可执行文件路径。 |

## Antigravity 平台语义说明

- **`inject`**：由 `PreInvocation` Hook 在下一次模型调用前注入（若会话空闲，则在下次唤醒时自动一并带出）。
- **`steer`**：统一经 `agentapi send-message` 排队投递（Antigravity 暂无运行中异步插队原语）。
- Sidecar 未启动时，`PreInvocation` 与 `Stop` Hook 会在毫秒级 fail-open 放行，绝不阻塞正常对话。
