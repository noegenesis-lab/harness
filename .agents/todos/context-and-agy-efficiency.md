# AGY CLI 唤醒实测与子 Agent 汇报演进待办

关联规范：[autonomous-wakeup.md](../specs/autonomous-wakeup.md) ｜ 委派设计：[002-cross-harness-delegation.md](../proposals/002-cross-harness-delegation.md) ｜ 运行时实测：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

全宿主工具瘦身、拆锁快关闭、`JsonFileWakeupRepository` 增量序列化缓存，以及 AGY Hook 内存 LS 凭据同步、`AgyMcpHandler` 自动重建与失败 `followup` 降级均已落地并通过验证；当前仅保留以下待办与复核项：

- [ ] **真机复核空闲 `agy CLI` 后台唤醒**：在非沙盒真实 `agy CLI` 会话中，验证 `SessionStart`/`PreInvocation`/`Stop` Hook 将 LS 凭据同步至 daemon 内存路由表后，后台 `agentapi send-message` 对空闲会话的端到端 `followup` 表现（若失败则核查错误脱敏与 `PreInvocation` 降级合并行为），并将结论回写 [cross-harness-runtime.md](../evidence/cross-harness-runtime.md)。
- [ ] **父子双向通信演进评估**：评估是否通过标准 `ContextEvent` 通道为子 Agent 提供可选的主动汇报原语（类似 `send_message` 语义，但仍严守“只写 `ContextEvent`、由父规则决定是否 `followup`”的注意力控制权反转红线），以支持子 Agent 在运行中途向主 Agent 发送结构化短消息而不必等待整轮结束。
