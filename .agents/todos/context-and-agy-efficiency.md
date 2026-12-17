# 上下文管理、调度延迟与 AGY CLI 唤醒待办

关联规范：[autonomous-wakeup.md](../specs/autonomous-wakeup.md) ｜ 委派设计：[002-cross-harness-delegation.md](../proposals/002-cross-harness-delegation.md) ｜ 运行时实测：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

## P0：全宿主工具返回瘦身与上下文治理（`packages/core` + 全部宿主适配器）

- [x] **`delegate_manage(action: "list")` 摘要化与默认作用域收敛**：默认返回轻量摘要（不含 `turns[]` 正文预览，仅保留 `id`/`name`/`groupId`/`harness`/`status`/`turnCount`/`lastTurnOk`/`updatedAt`/`lastError`），默认仅返回活跃态或当前 `sessionId` 记录，提供 `includeClosed` / `allSessions` / `limit` 参数按需展开。
- [x] **`wakeup_rule_list` 状态过滤与摘要模式**：支持 `status` / `includeCompleted` / `limit` / `full` 过滤与摘要模式，默认收敛掉历史 `completed` 的 `delegate-notify-*` 规则，避免几十 KB 历史记录反复注入上下文。
- [x] **`delegate_manage` 写回执瘦身与批量/清理原语**：`close` / `cancel` / `abort` 仅返回轻量状态回执；支持按 `groupId` / `delegationIds` 批量关闭，以及 `prune` 清理终态历史记录与磁盘残留输出（含 `baseDir` 路径防越界校验）。
- [x] **`read_output` 分页读取与 `wakeup_rule_test` 去重**：为 `read_output` 增加 `offset` / `maxChars` / `tail` 有界读取；精简 `wakeup_rule_test` 中 `decision.context`、`contextBlocks` 与 `composedPreview` 的三份重复输出。
- [x] **子 Agent 回传信封轻量化与去重**：缩小 `delegation_notify` 默认内联预览（单任务 600 字符、组聚合每成员 400 字符 + `fullOutputPath` + `read_output` 分段提示，避免 `on_group_settled` 一次性灌入 `N × 4 KiB` 及在 `followup` / `list` / `get` / `close` / `read_output` 间重复灌入同一输出）。
- [x] **紧凑序列化**：`dsh` / `pi` / `codex` / `agy` 工具结果统一使用紧凑 `JSON.stringify(result)`（去掉 `null, 2` 缩进冗余）。

## P1：锁粒度、关闭延迟与存储放大优化（`packages/core`）

- [x] **拆分 `DelegationService` 组锁粒度**：严格保持 `group -> delegation` 锁序仅用于轻量状态机与元数据提交，将 `launchDriverHandle`、`handle.close()`、`handle.abort()` 及按 `delegationId` 串行的 `sendQueue` 移出组锁，消除同组任务相互阻塞。
- [x] **非阻塞/快速 `close` 路径**：缩短协议 `close` RPC（500ms）与 `gracefulClose`（1000ms/500ms）等待，并在 `DelegationService.close` 中同步提交终态后异步追踪回收子进程（`dispose()` 完整排空 `pendingReaps`），消除单个 `close` 阻塞 4–6 秒。
- [x] **`JsonFileWakeupRepository` 写盘优化**：改为紧凑 JSON 落盘与单集合增量克隆 + 集合级序列化缓存，保持 `rename` 成功后提交的原子回滚语义。

## P2：AGY 适配器稳定性与 `agy CLI` 唤醒卡点

- **已核查的环境事实与阻塞点**：
  - `agy CLI` 不启动 `sidecars/wakeup-daemon/sidecar.json`，MCP 子进程托管 Embedded Daemon，但 Antigravity 不向 stdio MCP 子进程注入 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`，导致后台 `timer` / `stream` / `delegation_notify` 触发 `agentapi send-message` 报 `ANTIGRAVITY_LS_ADDRESS is not set`。
  - `run_command` 默认沙盒阻止访问本地回环 HTTP 端口与 `$PLUGIN_DATA/wakeup.sock`（实测 `connect EPERM`），且 `Stop` Hook 在 `continuationActive: true` 时强制放行单步上限。
  - **最新实测突破**：`agy CLI` 的 `SessionStart` / `PreInvocation` / `Stop` 命令 Hook **均完整继承 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE` 等全套环境变量**，且不受终端沙盒限制、可直接连通 `wakeup.sock`。
- **下一步**：
  - [x] 实测 `agy CLI` 的 `SessionStart` / `PreInvocation` / `Stop` Hook 进程是否继承 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`（已实测：均完整继承且可直连 `wakeup.sock`）。
  - [x] **利用 Hook 向 Daemon 同步 LS 凭据（代码与集成测试落地）**：在 `SessionStart`/`PreInvocation`/`Stop` Hook 上报 `(conversationId, lsAddress, csrfToken, agentApiExe, projectId, appDataDir)` 到 daemon 纯内存路由表（不落盘/不打印明文 token，严格按会话隔离并校验回环 `lsAddress` 与可信 `agentapi` 路径，错误输出自动脱敏），`CliAgentApiClient` 按目标会话注入独立环境；*本机真实空闲 `agy CLI` 会话的端到端后台 `followup` 仍待非沙盒真机实测复核*。
  - [x] 修复 `AgyMcpHandler`：当外部/其他会话托管的 `wakeup.sock` 退出失效后自动重建 Embedded Daemon（含多进程 lockfile 选主、inode 校验防误删与并发调用无缝切流），避免永久退化为离线全量读盘；缓存 `WakeupIpcServer` 的 tool specs；`CliAgentApiClient` 在无可用 `ANTIGRAVITY_LS_ADDRESS` 时 fast-fail（不空起 `agentapi` 子进程）。
  - [x] 为无可用 LS 凭据的兜底场景补充降级机制：后台 `followup` 确定性失败时将唤醒载荷按 `ruleId` 去重合并降级进 `PreInvocation` 注入队列（超时不确定态不重复入队）；并在 `delegate_manage` 中增加事件驱动、无轮询的有界 `wait` 原语（默认 10s、上限 30s，AGY IPC 超时裕量 40s）。
  - [ ] **父子双向通信演进评估**：评估是否通过标准 `ContextEvent` 通道为子 Agent 提供可选的主动汇报原语（类似 `send_message` 语义，但仍严守“只写 `ContextEvent`、由父规则决定是否 `followup`”的注意力控制权反转红线），以支持子 Agent 在运行中途向主 Agent 发送结构化短消息而不必等待整轮结束。
