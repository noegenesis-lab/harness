# @noegenesis/harness-core

Host-agnostic core engine for autonomous, persistent, script-gated wakeup and context injection.

Provides:

- **Domain contracts & pure evaluators**: JSON stdin/stdout script decision parsing, cron/interval/dynamic scheduling, event-source wildcard matching, optional guardrails, and context message composition.
- **Orchestration services**: `WakeupService` and `StreamSourceManager` supporting pull/scheduled CLI checks, foreground `ndjson`/`line` streams with `batchWindowMs` coalescing, lazy context materialization, and staged context flushing.
- **Canonical tool definitions**: `createWakeupToolSpecs(service)` shared across host adapters.
- **Built-in Node.js runtime adapters**: generic child-process script/stream runners, local filesystem port, in-memory repository, and crash-safe atomic `JsonFileWakeupRepository`.

For ready-to-use host integrations, see:

- [`@noegenesis/harness-dsh`](../dsh/README.md) for DeepSeek Harness
- [`@noegenesis/harness-pi`](../pi/README.md) for Pi Coding Agent
- [`@noegenesis/harness-agy`](../agy/README.md) for Google Antigravity
