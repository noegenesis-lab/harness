---
"@noegenesis/harness-core": "patch:fix"
"@noegenesis/harness-dsh": "patch:fix"
"@noegenesis/harness-pi": "patch:fix"
"@noegenesis/harness-agy": "patch:fix"
---

Harden core wakeup orchestration, atomic storage, and DSH/Pi/Antigravity host adapters:
- Prevent 0ms infinite retry loops on dispatch failures by recording evaluation errors and advancing `nextRunAt`.
- Preserve wakeup timestamps across `cooldownMs > 1h`, validate `limits`/`cron`/`once` schemas upfront, serialize `StreamSourceManager.sync` per stream, cap child-process stderr/stream line buffers, and commit `JsonFileWakeupRepository` state only after atomic rename.
- Declare `storageDomain` in DSH Cordis `inject`, fix disposal races during async `storageDomain.open()`, deduplicate same-tick `turn/end` events, and handle startup rejections cleanly.
- Track Pi `session_start`/`session_switch` events and prevent cross-session dispatch or unsupported `target.kind === 'new'` routing.
- Fix Antigravity `Stop` hook `continuationActive` bypass and 12s IPC timeout with disconnect fallback, restrict MCP offline fallback strictly to IPC transport errors, add `agentapi` execution timeouts, merge idle `inject` items into followups, and use `${PLUGIN_ROOT}` in `mcp_config.json`.
