---
"@noegenesis/harness-core": "minor:feat"
"@noegenesis/harness-daemon": "minor:feat"
"@noegenesis/harness-dsh": "minor:feat"
"@noegenesis/harness-pi": "minor:feat"
"@noegenesis/harness-agy": "minor:feat"
"@noegenesis/harness-codex": "minor:feat"
---

Add the central `@noegenesis/harness-daemon` (`noema daemon` CLI, stateless `noema mcp` proxy, configurable `sqlite` via built-in `node:sqlite` or optional `turso` via `@libsql/client`, append-only `trace_events`, idempotent `state.json` import, Unix socket `0600` IPC with reverse host dispatch, localhost HTTP/SSE API, and built-in zero-build dashboard UI). Extend `@noegenesis/harness-core` with `{ kind: 'delegation', delegationId }` targets, lineage (`rootRunId`, `parentDelegationId`, `callerHost`, explicit `callerDelegationId`), optional `maxActiveAgents` and leaves-first `cancelSubtree`, `TurnMetrics` extraction across built-in drivers, and `DaemonHostConnection`/`requestDaemon` with opt-in central daemon client modes across `dsh`, `pi`, `agy`, and `codex`.
