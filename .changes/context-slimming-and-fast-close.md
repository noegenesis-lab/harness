---
"@noegenesis/harness-core": "minor:feat"
"@noegenesis/harness-dsh": "patch:perf"
"@noegenesis/harness-pi": "patch:perf"
"@noegenesis/harness-codex": "patch:perf"
---

Slim tool outputs and harden delegation concurrency across `@noegenesis/harness-core` and host adapters: default `delegate_manage(action: "list")` and `wakeup_rule_list` to lightweight scoped summaries, slim `close`/`cancel`/`abort` receipts, add batch `close`/`cancel`, `prune` (with `baseDir`-contained output cleanup), paginated `read_output`, and event-driven bounded `wait`, clip `delegation_notify` inline previews with `fullOutputPath` hints, deduplicate `wakeup_rule_test` output, emit compact JSON across `dsh`/`pi`/`codex`, narrow `DelegationService` group locking with faster close/async reaping, and add incremental per-collection caching to `JsonFileWakeupRepository`.
