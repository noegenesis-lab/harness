# 子 Agent 双向通信演进待办

关联规范：[autonomous-wakeup.md](../specs/autonomous-wakeup.md) ｜ 委派设计：[002-cross-harness-delegation.md](../proposals/002-cross-harness-delegation.md) ｜ 运行时实测：[cross-harness-runtime.md](../evidence/cross-harness-runtime.md)

全宿主工具瘦身、拆锁快关闭、`JsonFileWakeupRepository` 增量序列化缓存，以及 AGY Hook 内存 LS 凭据同步、`AgyMcpHandler` 自动重建、失败 `followup` 降级与空闲 `agy CLI` 真机唤醒复核均已落地并通过验证；当前仅保留以下演进评估项：

- [ ] **父子双向通信演进评估**：评估是否通过标准 `ContextEvent` 通道为子 Agent 提供可选的主动汇报原语（类似 `send_message` 语义，但仍严守“只写 `ContextEvent`、由父规则决定是否 `followup`”的注意力控制权反转红线），以支持子 Agent 在运行中途向主 Agent 发送结构化短消息而不必等待整轮结束。
