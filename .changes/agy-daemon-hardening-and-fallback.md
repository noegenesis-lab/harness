---
"@noegenesis/harness-agy": "minor:feat"
---

Add in-memory per-conversation LS credential registration from Hooks when `ANTIGRAVITY_LS_ADDRESS` is present (with loopback/executable validation and secret redaction), fast-fail `CliAgentApiClient` when `ANTIGRAVITY_LS_ADDRESS` is absent, degrade deterministic background `followup` failures into the `PreInvocation` queue with per-`ruleId` coalescing, add lockfile/inode socket election with `AgyMcpHandler` embedded daemon auto-recovery and cached tool specs, and emit compact JSON tool outputs.
