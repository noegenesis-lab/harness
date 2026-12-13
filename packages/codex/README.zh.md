# @noegenesis/harness-codex

[English](README.md) | 中文

**面向 OpenAI Codex CLI 的自主持久化唤醒、上下文注入与跨 Harness 多轮子 Agent 委派适配器。**

基于 Codex CLI 的 **MCP**、**Hooks** 与 **`codex queue`** 机制构建：QQ、邮件、飞书等外部平台与本地 CLI（`qq-cli`、`himalaya`、`lark-cli`、`fswatch`、`gh` 等）只能提供或注入上下文，**在且仅在智能体自己预设的可复用、持久化规则脚本判定满足时，才触发 Followup 唤醒**。

*如果只需要从其他宿主（DSH、Pi、Antigravity 等）把任务委派给 Codex，无需安装本包或启动守护进程，直接查看下方「[跨 Harness 委派到 Codex](#跨-harness-委派到-codex)」。*

## 在 Codex CLI 中的协作架构

- **常驻守护进程**（`noema-codex daemon`）：每个私有数据目录（默认 `~/.noema-wakeup/codex`，权限 `0700`）运行唯一守护进程，监听本地 Unix Socket（`host.sock`，启动时自动检测并清理崩溃残留的失效 socket），统一承载规则调度器、托管前台流源（`ndjson`/`line`）、跨 Harness 子 Agent 进程以及原子 JSON 持久化状态（`state.json`）。
- **Stdio MCP Server**（`noema-codex mcp`）：通过 Unix Socket 代理向 Codex 暴露全部 9 个工具（6 个 `wakeup_*` + 3 个 `delegate_*`），自动读取每次 `tools/call` 请求元数据中的线程 ID（`_meta.threadId` / `_meta["x-codex-turn-metadata"].thread_id`）完成按线程路由。
- **Hooks**（`noema-codex hook`）：
  - `UserPromptSubmit`：在目标线程下次提交提示时，提取持久化队列中尚未送达的非唤醒 `inject` 上下文，通过 `hookSpecificOutput.additionalContext` 附加上下文。
  - `Stop`：在回合结束前触发 `turn_end`（及等待回合结束的延迟定时）规则评估；命中唤醒时直接返回 `{ "decision": "block", "reason": "..." }` 实现同轮续跑；当 `stop_hook_active === true` 时仅释放重入锁而不递归续跑。若 `Stop` Hook 客户端超时断连，守护进程会自动回退到 `codex queue --resume` 以防唤醒丢失。
  - 守护进程未运行时，两个 Hook 均会毫秒级 **fail-open**（输出 `{}` 并以状态码 `0` 退出），绝不阻塞正常对话。
- **后台主动唤醒**（`codex queue --thread <id> --message <text> --resume`）：定时、Cron、流源事件与子 Agent 委派回报触发 `followup` / `steer` 时，守护进程自动合并暂存上下文与未消费的空闲 `inject` 上下文，通过 `codex queue --resume` 投递到对应线程。

## 安装与配置

前置要求：macOS 或 Linux、Node.js `>= 22.0.0`，以及已完成模型配置且支持 MCP、Hooks 与 `codex queue --resume` 的 Codex CLI。

### 1. 安装并注册 MCP Server

```bash
npm install -g @noegenesis/harness-codex
codex mcp add noema -- noema-codex mcp
```

若 Codex 找不到全局命令，可先运行 `command -v noema-codex`，并在上面的 MCP 注册命令及下方 `hooks.json` 中使用返回的绝对路径。

### 2. 配置 Codex Hooks

将以下条目合并进 `${CODEX_HOME:-$HOME/.codex}/hooks.json`（保留已有配置），启动 Codex 后审查并信任该命令：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "noema-codex hook", "timeout": 60 }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "noema-codex hook", "timeout": 60 }
        ]
      }
    ]
  }
}
```

### 3. 启动守护进程并验证连接

在希望作为默认工作目录的项目中打开一个独立终端并保持运行：

```bash
noema-codex daemon
```

重启 Codex 后让它调用 `wakeup_rule_list`（首次为空列表即表示连通）。也可以做一次一次性 `turn_end` 续跑验证——让 Codex 用以下参数调用 `wakeup_rule_put`，本轮结束时它会自动续跑回复一次「Noema 已连接」并停用该规则：

```json
{
  "name": "noema-demo",
  "enabled": true,
  "drivers": [{ "kind": "turn_end" }],
  "trigger": {
    "ref": {
      "kind": "command",
      "command": [
        "node",
        "-e",
        "console.log(JSON.stringify({action:'followup',prompt:'请回复 Noema 已连接',deactivate:true}))"
      ]
    }
  }
}
```

## 与 Codex 原语的映射

- **`noop` / `stage`**：零 Token 消耗，静默跳过或写入 `state.json` 暂存区，留待后续唤醒合并。
- **`inject`**：持久化到目标线程的非唤醒注入队列，不启动新回合；在下一次 `UserPromptSubmit` Hook 中通过 `additionalContext` 注入（若在此之前线程被 `followup`/`steer` 唤醒，则自动一并带出并在排队失败时回滚保留）。
- **`followup` / `steer`**：
  - 在 `Stop` Hook 捕获窗口内：合并上下文后直接返回 `{ "decision": "block", "reason": "..." }` 同轮续跑；
  - 在定时、流源事件或子 Agent 回报等后台触发时：调用 `codex queue --thread <id> --message <text> --resume` 排队投递（Codex 暂不支持在回合执行中打断当前步骤，`steer` 同样通过队列投递）。
- **`turn_end`**：由 `Stop` Hook 驱动，遇到 `stop_hook_active: true` 时仅释放重入锁防止无限递归。

## 提供给智能体的 9 个工具

通过 MCP 暴露与 DSH、Pi、Antigravity 完全一致的 9 个工具：

| 工具名 | 用途 |
| --- | --- |
| `wakeup_script_manage` | 保存、列出、读取或删除可复用脚本（支持自定义任意路径、默认脚本目录或直接登记命令行）。 |
| `wakeup_source_manage` | 创建、启停、查看或删除通用托管前台 CLI 流源（`ndjson` / `line` 解析与断线退避重启）。 |
| `wakeup_rule_put` | 创建或更新持久化规则（触发脚本、延迟上下文脚本、驱动方式、持久化状态与可选护栏）。 |
| `wakeup_rule_list` | 查看全部规则，或检查单条规则的当前状态、暂存上下文条数与最近评估摘要。 |
| `wakeup_rule_control` | 暂停、恢复、删除规则，或立即手动评估（`run_now`）。 |
| `wakeup_rule_test` | **Dry-run 试跑**：真实执行规则与延迟上下文脚本并返回预览，不修改持久化状态、不唤醒线程。 |
| `delegate_spawn` | 在 `pi`、`agy`、`dsh`、`codex` 或 `custom` 上异步启动持久化多轮子 Agent（支持 `on_turn` / `on_group_settled` / `manual`）。 |
| `delegate_send` | 向已有委派发送多轮追问或 `steer` 指令（宿主重启后凭 `remoteSessionId` 自动冷恢复续聊）。 |
| `delegate_manage` | 查看委派列表/详情、读取落盘长输出（`read_output`）、`abort` 中止当前轮或 `close`/`cancel` 结案。 |

## 跨 Harness 委派到 Codex

`@noegenesis/harness-core` 已内置 `CodexAppServerDriver`（基于 `codex app-server` stdio JSON-RPC 2.0）。只要主宿主所在账号的 `PATH` 中可执行已配置模型的 `codex`，就可以在任意 Noema 宿主上直接调用 `delegate_spawn`，**无需安装 `@noegenesis/harness-codex` 或运行守护进程**：

```json
{
  "harness": "codex",
  "prompt": "检查当前项目的测试覆盖，列出遗漏的边界条件。",
  "notify": "on_turn"
}
```

- **多轮交互与冷恢复**：驱动通过 `thread/start` 启动线程并将 `threadId` 存为 `remoteSessionId`；宿主重启后只要保留相同的 `CODEX_HOME`，下次 `delegate_send` 会自动通过 `thread/resume` 冷恢复继续对话。
- **排队、引导与中止**：普通追问按 FIFO 顺序串行执行；当前轮运行中且无排队积压时，`mode: "steer"` 会直接发送 `turn/steer`；`delegate_manage(action: "abort")` 调用 `turn/interrupt`。
- **无人值守安全策略**：子进程发出的交互式命令/文件修改/权限审批与 MCP elicitation 请求均默认 fail-closed（返回 `decline`），避免后台挂死；所有子端结果统一转成 `ContextEvent` 进入父宿主的通知规则。

## 环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NOEMA_CODEX_DIR` | `~/.noema-wakeup/codex` | 存放 `host.sock`、`state.json` 与默认 `scripts/` 的私有目录（必须归属当前用户且权限为 `0700`）；守护进程、MCP 与 Hook 需使用相同值。 |
| `CODEX_BIN` | `codex` | 覆盖守护进程调用 `codex queue` 时使用的 Codex 可执行文件路径。 |
| `CODEX_HOME` | `~/.codex` | Codex 数据目录；守护进程与 Codex CLI 必须共享同一 `CODEX_HOME` 才能正常读写线程。 |
| `NOEMA_WAKEUP_PAUSED` | `false` | 设为 `1` 或 `true` 时全局暂停定时、流源与事件自动评估，不删除已保存规则。 |
| `NOEMA_CODEX_DEBUG` | `false` | 设为 `1` 或 `true` 时在 Hook 离线/超时 fail-open 时向 `stderr` 输出诊断日志。 |

## 平台语义与安全边界

- **执行权限与工作目录**：规则脚本、托管流源与子 Agent 均以守护进程账号权限运行，不继承 Codex 工具沙箱，请仅在可信环境启用；相对路径默认基于启动 `noema-codex daemon` 时的工作目录，跨项目使用时请传绝对路径或显式 `cwd`。
- **仅支持已有线程路由**：Codex 不支持通过插件主动创建空会话，因此 `wakeup_rule_put` 禁止 `target: { kind: "new" }`；若旧版客户端未透传线程元数据，需显式传入 `target: { kind: "session", sessionId: "<threadId>" }` 或 `parentSessionId`。
- **关于 `codex queue --resume` 的恢复告警**：若目标线程未处于活跃进程中，`codex queue --resume` 可能在成功入队后打印恢复失败告警。守护进程会将该告警透传到 `stderr` 且**不会自动重试**（防止消息重复入队）；遇到此告警时请手动恢复该线程处理已入队消息。
- **未配置 `Stop` Hook 的影响**：如果未启用 `Stop` Hook，同一条规则的连续 `followup` 会一直等待回合结束释放重入锁。
