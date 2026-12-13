# @noegenesis/harness-dsh

[English](README.md) | 中文

**面向 DeepSeek Harness (DSH) 的自主持久化唤醒、上下文注入与跨 Harness 多轮子 Agent 委派插件。**

不同于传统事件驱动模式（每条外部消息都直接打断智能体），`@noegenesis/harness-dsh` 将**注意力的控制权交还给智能体**：QQ、邮件、飞书等外部平台与本地 CLI 只能提供或注入上下文，**在且仅在智能体自己预设的可复用、持久化规则脚本判定满足时，才触发 Followup 唤醒**。

![自主持久化唤醒架构示意](docs/preview.svg)

## 核心特性

- **智能体主导的注意力门控**：外部群聊、邮件或文件变更绝不会绕过规则直接唤醒模型。规则脚本可按需静默跳过（`noop`）、暂存上下文（`stage`）或无唤醒注入（`inject`），仅在条件满足时触发 `followup` 或 `steer`。
- **可复用、路径完全自主的脚本资产**：不限制脚本语言（JavaScript/TypeScript、Python、Shell 或任意可执行命令），脚本存放位置由智能体自由指定（省略路径时自动落盘插件默认目录）；同一份脚本可通过不同参数绑定到多条规则，各自维护独立持久化状态。
- **泛化接管任意本地基建 CLI**：插件零平台专属耦合，统一覆盖两类工具：
  - **拉取 / 自调度型 CLI**（如 `himalaya` 邮件 CLI、`gh`、`git` 等）：支持 `interval`、`cron`、`once`、脚本动态返回 `nextRunAfterMs` 以及 `turn_end` 会话轮次钩子。
  - **前台流式 CLI**（如 `qq-cli event watch --continuous`、`lark-cli event consume`、`fswatch`、`tail -f` 等）：支持通用托管流源（`ndjson` / `line` 解析）、可选 `batchWindowMs` 高频事件合批、断线退避重启与卸载 `SIGINT` 优雅退出。
- **延迟物化与上下文合并**：支持将轻量的「触发判定」与较重的「上下文抓取」拆分复用（例如先用 `himalaya` 查信封列表，仅在决定唤醒时再拉取命中邮件的正文），唤醒时自动合并此前暂存的上下文。
- **跨重启持久化与休眠恢复**：规则、脚本索引、流源、委派记录、脚本自持状态（游标、checkpoint、防抖时间戳）与暂存上下文均持久化保存；重启后自动续跑，触发唤醒时自动恢复已休眠/卸载的目标 Session（也支持路由到指定 Session 或新建 Session）。
- **跨 Harness 多轮双向子 Agent 委派**：可从 DSH 异步调度 `agy`（`agy acp --stdio`）、`pi`（`pi --mode rpc`）、`dsh`（`dsh --profile headless --patch`）、`codex`（`codex app-server`）或任意 `custom` CLI（`jsonl` / `oneshot`）。子端每轮收敛、失败或退出统一转为 `ContextEvent`（`source: "delegation:<id>"`），经内置零子进程规则（`on_turn` / `on_group_settled`）或自定义 `manual` 脚本路由，严守注意力控制权反转。
- **最大自由度**：不自造受限 DSL，不默认施加硬性冷却或唤醒配额限制；冷却、小时预算、TTL 与连续错误自动暂停均作为可选配置按需开启。

## 安装

在 DeepSeek Harness 中安装 `@noegenesis/harness-dsh`：

1. 打开 **DeepSeek Harness**，进入 **Plugins（插件）** 页面。
2. 安装插件包 `@noegenesis/harness-dsh`（或通过 DSH 插件管理工具安装）。
3. 启用 **自主持久化唤醒（Autonomous wakeup）**，开启新对话即可让智能体使用全部工具。

## 快速上手

启用插件后，直接用自然语言向智能体提出持续工作或监听需求即可。智能体会自行编写可复用脚本，先通过 `wakeup_rule_test` 试跑验证，再注册为持久化规则。

### 示例 1：配合 `qq-cli` 过滤 QQ 消息

> “通过 `qq-cli event watch --continuous` 持续监听 QQ 消息。普通闲聊先静默暂存不唤醒我；只有在群里提到线上故障或直接向我提问时，才把相关消息和暂存背景一并注入并触发 Followup 唤醒我。”

### 示例 2：配合 `himalaya` 做两阶段邮件过滤

> “每 5 分钟用 `himalaya` 检查一次未读邮件信封。推广邮件直接忽略，普通通知先暂存等晚上汇总；如果发件人是运维团队且主题包含告警，再调用正文读取脚本把该封邮件正文拉出来并立刻唤醒我。”

### 示例 3：无外部平台的自主多轮推进

> “建一条 `turn_end` 规则：每轮结束后自动跑一次测试检查脚本，如果还有失败用例就把失败日志注入下一轮继续修，全部通过后自动停用该规则。”

### 示例 4：跨 Harness 并行委派与多轮协作（`dsh → agy + pi`）

> “用同一个 `groupId` 和 `notify: "on_group_settled"`，并行委派 `agy` 做方案调研、`pi` 跑代码重构；等两者全部收敛后再一次性合并结果唤醒我，必要时我再用 `delegate_send` 继续多轮追问。”

## 智能体工具一览

插件向智能体提供 9 个工具：

| 工具名 | 用途 |
| --- | --- |
| `wakeup_script_manage` | 保存、列出、读取或移除可复用脚本（支持指定任意路径、省略路径存默认目录，或直接登记命令行）。 |
| `wakeup_source_manage` | 创建、启停、查看或删除通用托管前台 CLI 流源（`ndjson` 或 `line` 输出）。 |
| `wakeup_rule_put` | 创建或更新持久化唤醒规则（触发脚本、可选延迟上下文脚本、驱动方式、持久化状态、目标 Session 与可选限制）。 |
| `wakeup_rule_list` | 查看全部持久化规则，或查询单条规则的当前状态、暂存上下文条数与最近一次评估摘要。 |
| `wakeup_rule_control` | 暂停、恢复、删除规则，或立即手动触发一次评估（`run_now`）。 |
| `wakeup_rule_test` | **Dry-run 试跑**：真实执行规则脚本与延迟上下文脚本并返回决策与消息预览，但不改写持久化状态、不唤醒任何会话。 |
| `delegate_spawn` | 在 `pi`、`agy`、`dsh`、`codex` 或 `custom` 上异步启动持久化多轮子 Agent，支持 `on_turn`（每轮唤醒）、`on_group_settled`（同组聚合后一次性唤醒）或 `manual`（仅发事件）。 |
| `delegate_send` | 向已有委派发送后续追问或 `steer` 指令实现多轮交互（宿主重启后若保留了 `remoteSessionId` 则自动冷恢复续聊）。 |
| `delegate_manage` | 列出/查看委派状态、读取落盘的完整长输出（`read_output`）、`abort` 中止当前轮但保留会话，或 `close`/`cancel` 结案并自动停用专属通知规则。 |

## 脚本 I/O 契约

规则脚本从 `stdin` 读取单个 JSON 对象，向 `stdout` 输出单个 JSON 决策对象（退出码为 `0` 且 `stdout` 为空视为 `noop`；非零退出绝不唤醒智能体）：

```json
{
  "action": "followup",
  "prompt": "命中高优先级规则，请立即处理",
  "context": [
    { "title": "命中消息", "content": "..." }
  ],
  "invokeContexts": [
    { "script": "mail-body-reader", "params": { "ids": ["42"] } }
  ],
  "nextState": { "cursor": "evt_9012" },
  "flushStagedContext": true,
  "nextRunAfterMs": 30000,
  "deactivate": false
}
```

### 支持的动作（`action`）

| 动作 | 是否唤醒智能体 | 行为说明 |
| --- | --- | --- |
| `noop` | 否 | 仅更新持久化 `nextState` 与调度时间，零 Token 消耗。 |
| `stage` | 否 | 将上下文写入持久化暂存区，留待后续某次唤醒时一并合并注入。 |
| `inject` | 否 | 向在线智能体静默注入上下文（不开新 turn）；目标会话未加载时自动降级为 `stage`。 |
| `followup` | **是** | 延迟执行关联上下文脚本、合并暂存上下文，必要时恢复休眠会话或新建会话，发起新一轮 Followup。 |
| `steer` | **是** | 同 `followup` 组装上下文，以高优引导方式注入或唤醒。 |

上下文脚本（Context Script）同时支持输出结构化 JSON（字符串、`{ title?, content }`、`{ context }` 或数组）与纯文本。

## 插件配置

所有配置项均可选，可在 DSH 插件配置（`cordis.patch.yml`）中按需调整：

```yaml
config:
  paused: false
  defaultTimeoutMs: 30000
  defaultScriptsDir: ""
  maxStdoutBytes: 1048576
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `paused` | `false` | 人类一键全局暂停开关；设为 `true` 时暂停所有自动定时、流源与事件评估，不删除已保存规则。 |
| `defaultTimeoutMs` | `30000` | 规则未自定 `limits.timeoutMs` 时的单次脚本执行超时兜底（毫秒）。 |
| `defaultScriptsDir` | Profile 默认目录 | 仅当 `wakeup_script_manage` 保存脚本内容且未指定 `path` 时使用的默认目录。 |
| `maxStdoutBytes` | `1048576` | 单次脚本执行从 `stdout` 捕获的最大字节数。 |

## 安全与生命周期说明

- 规则脚本与托管流命令在本地宿主进程权限下运行；启用外部来源脚本前建议先审阅内容并使用 `wakeup_rule_test` 试跑验证。
- 在插件页停用或卸载本插件时，插件会立即停止全部定时器并向托管流进程发送 `SIGINT` 优雅退出；已持久化的规则、状态与磁盘上的脚本文件均会保留。
