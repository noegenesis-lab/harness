---
"@noegenesis/harness-agy": "patch:feat"
---

Automatically start an embedded wakeup daemon (`WakeupService` + `wakeup.sock`) inside the MCP server when no external Antigravity Sidecar is running—enabling timers, managed CLI streams, `PreInvocation`/`Stop` hooks, and `agentapi` wakeups out of the box in `agy` CLI—and update `README*.md` to match the official per-sidecar `config.json` schema.
