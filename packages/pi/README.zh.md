# @noegenesis/harness-pi

[English](README.md) | 中文

**面向 Pi Coding Agent 的自主持久化唤醒与上下文注入扩展。**

外部平台与本地 CLI（`qq-cli`、`himalaya`、`lark-cli`、`fswatch`、`gh` 等）只能提供或注入上下文，**在且仅在智能体自己预设的可复用、持久化规则脚本判定满足时，才触发 Followup 或 Steer 唤醒**。

## 安装与启用

安装扩展包：

```bash
npm install @noegenesis/harness-pi
```

在 Pi 扩展配置中启用 `@noegenesis/harness-pi`，或在 `~/.pi/agent/extensions/` 下放置一层薄入口：

```ts
export { default } from '@noegenesis/harness-pi'
```

如需自定义配置，可使用 `createPiWakeupExtension`：

```ts
import { createPiWakeupExtension } from '@noegenesis/harness-pi'

export default createPiWakeupExtension({
  defaultTimeoutMs: 30_000,
  paused: false,
})
```

## 与 Pi 原语的映射

- **`noop` / `stage`**：零 Token 消耗，静默跳过或写入持久化暂存区（默认 `~/.pi/agent/noema-wakeup/state.json`）。
- **`inject`**：调用 `pi.sendMessage(..., { triggerTurn: false })`，只注入上下文、不触发新轮次。
- **`followup`**：延迟执行关联上下文脚本、合并暂存上下文，调用 `pi.sendUserMessage(text, { deliverAs: 'followUp' })` 唤醒。
- **`steer`**：同上组装上下文，调用 `pi.sendUserMessage(text, { deliverAs: 'steer' })` 介入。
- **`turn_end` 与清理**：监听 `agent_end` 驱动自主续跑，并在 `session_shutdown` 时停止全部定时器且向托管流进程发送 `SIGINT` 优雅退出。

## 提供给智能体的 6 个工具

- `wakeup_script_manage`：在任意自定义路径（或默认目录）保存/登记可复用脚本
- `wakeup_source_manage`：托管通用前台 CLI 流源（`ndjson` / `line`）
- `wakeup_rule_put`：创建或更新持久化规则（触发脚本、延迟上下文脚本、驱动与持久化状态）
- `wakeup_rule_list`：查看规则状态、暂存上下文条数与最近评估摘要
- `wakeup_rule_control`：暂停、恢复、删除或立即手动评估规则
- `wakeup_rule_test`：Dry-run 试跑，预览决策与组装消息但不改状态、不唤醒智能体
