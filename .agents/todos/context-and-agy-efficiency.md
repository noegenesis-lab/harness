# 上下文管理、调度延迟与 AGY CLI 唤醒待办

关联规范：[autonomous-wakeup.md](../specs/autonomous-wakeup.md) ｜ 委派设计：[002-cross-harness-delegation.md](../proposals/002-cross-harness-delegation.md) ｜ 运行时实测：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

## P0：全宿主工具返回瘦身与上下文治理（`packages/core` + 全部宿主适配器）

- [ ] **`delegate_manage(action: "list")` 摘要化与默认作用域收敛**：默认返回轻量摘要（不含 `turns[]` 正文预览，仅保留 `id`/`name`/`groupId`/`harness`/`status`/`turnCount`/`lastTurnOk`/`updatedAt`/`lastError`），默认仅返回活跃态或当前 `sessionId` 记录，提供 `includeClosed` / `allSessions` / `limit` 参数按需展开。
- [ ] **`wakeup_rule_list` 状态过滤与摘要模式**：支持 `status` / `includeCompleted` / `limit` 过滤，默认收敛掉历史 `completed` 的 `delegate-notify-*` 规则，避免几十 KB 历史记录反复注入上下文。
- [ ] **`delegate_manage` 写回执瘦身与批量/清理原语**：`close` / `cancel` / `abort` 仅返回轻量状态回执；支持按 `groupId` / `delegationIds` 批量关闭，以及 `prune` 清理终态历史记录与磁盘残留输出。
- [ ] **`read_output` 分页读取与 `wakeup_rule_test` 去重**：为 `read_output` 增加 `offset` / `maxChars` / `tail` 有界读取；精简 `wakeup_rule_test` 中 `decision.context`、`contextBlocks` 与 `composedPreview` 的三份重复输出。
- [ ] **子 Agent 回传信封轻量化与去重**：缩小 `delegation_notify` 默认内联预览（改为轻量状态信封 + 短摘要 + `outputFilePath` 按需分段读取，避免 `on_group_settled` 一次性灌入 `N × 4 KiB` 及在 `followup` / `list` / `get` / `close` / `read_output` 间重复灌入同一输出）。
- [ ] **紧凑序列化**：`dsh` / `pi` / `codex` / `agy` 工具结果统一使用紧凑 `JSON.stringify(result)`（去掉 `null, 2` 缩进冗余）。

## P1：锁粒度、关闭延迟与存储放大优化（`packages/core`）

- [ ] **拆分 `DelegationService` 组锁粒度**：仅在状态机与仓储元数据提交时持锁，将 `launchDriverHandle`、`handle.close()`、`handle.abort()` 等慢 I/O 移出 `group:<parentSessionId>\0<groupId>` 锁，消除同组任务相互阻塞。
- [ ] **非阻塞/快速 `close` 路径**：缩短协议 `close` RPC 与 `gracefulClose` 的同步等待，或改为同步提交终态后异步回收子进程，避免单个 `close` 阻塞 4–6 秒。
- [ ] **`JsonFileWakeupRepository` 写盘优化**：评估去缩进落盘或高频状态更新节流/增量归档，降低单次写盘全量深拷贝与序列化开销。

## P2：AGY 适配器稳定性与 `agy CLI` 唤醒卡点

- **已核查的环境事实与阻塞点**：
  - `agy CLI` 不启动 `sidecars/wakeup-daemon/sidecar.json`，MCP 子进程托管 Embedded Daemon，但 Antigravity 不向 stdio MCP 子进程注入 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`，导致后台 `timer` / `stream` / `delegation_notify` 触发 `agentapi send-message` 报 `ANTIGRAVITY_LS_ADDRESS is not set`。
  - `run_command` 默认沙盒阻止访问本地回环 HTTP 端口与 `$PLUGIN_DATA/wakeup.sock`（实测 `connect EPERM`），且 `Stop` Hook 在 `continuationActive: true` 时强制放行单步上限。
  - **最新实测突破**：`agy CLI` 的 `SessionStart` / `PreInvocation` / `Stop` 命令 Hook **均完整继承 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_AGENTAPI_EXE` 等全套环境变量**，且不受终端沙盒限制、可直接连通 `wakeup.sock`。
- **下一步**：
  - [x] 实测 `agy CLI` 的 `SessionStart` / `PreInvocation` / `Stop` Hook 进程是否继承 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`（已实测：均完整继承且可直连 `wakeup.sock`）。
  - [ ] **利用 Hook 向 Daemon 同步 LS 凭据并实测端到端唤醒**：在 `SessionStart`/`PreInvocation`/`Stop` Hook 上报 `(conversationId, lsAddress, csrfToken, agentApiExe)` 到 daemon 内存态（不落盘明文 token），`CliAgentApiClient` 按目标会话注入对应环境并实测 `agy CLI` 空闲后台 `followup`。
  - [ ] 修复 `AgyMcpHandler`：当外部/其他会话托管的 `wakeup.sock` 退出失效后自动重建 Embedded Daemon，避免永久退化为离线全量读盘；缓存 `WakeupIpcServer` 的 tool specs；`CliAgentApiClient` 在无可用 `ANTIGRAVITY_LS_ADDRESS` 时 fast-fail（不空起 `agentapi` 子进程）。
  - [ ] 为无可用 LS 凭据的兜底场景补充降级机制：后台 `followup` 失败时将唤醒载荷自动保留/降级进 `PreInvocation` 注入队列；并评估在 `delegate_manage` 中增加有界 `wait` 原语以消除高频轮询。
  - [ ] **父子双向通信演进评估**：评估是否通过标准 `ContextEvent` 通道为子 Agent 提供可选的主动汇报原语（类似 `send_message` 语义，但仍严守“只写 `ContextEvent`、由父规则决定是否 `followup`”的注意力控制权反转红线），以支持子 Agent 在运行中途向主 Agent 发送结构化短消息而不必等待整轮结束。
