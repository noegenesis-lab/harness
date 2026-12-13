---
"@noegenesis/harness-core": "patch:refactor"
---

Harden concurrency and lifecycle ownership across `WakeupService`, `RuleScheduler`, `RuleEvaluator`, and `DelegationService` (shared `KeyedQueue`, serialized rule writes with generation invalidation, event-preserving deferred turn-end replay, per-`scopeKey` dispatch serialization, serialized group delegation settlement, and `StdioChildSession` exit handling), extract shared stdio primitives (`runtime/stdio/`) and static tool metadata (`wakeupToolMetadata`, `delegationToolMetadata`, `harnessToolMetadata`), reorganize `runtime/`/`services/`/`domain/`, and replace wildcard exports with explicit named exports.
