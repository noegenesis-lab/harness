# @noegenesis/harness-core

Host-agnostic core engine for autonomous, persistent, script-gated wakeup, context injection, and cross-harness multi-turn subagent delegation.

Provides:

- **Domain contracts & pure evaluators**: JSON stdin/stdout script decision parsing, built-in zero-subprocess trigger evaluators (`delegation_notify` for `on_turn` and `on_group_settled`), cron/interval/dynamic scheduling, event-source wildcard matching, optional guardrails, and context message composition.
- **Orchestration services**:
  - `WakeupService` and `StreamSourceManager` supporting pull/scheduled CLI checks, foreground `ndjson`/`line` streams with `batchWindowMs` coalescing, lazy context materialization, and staged context flushing.
  - `DelegationService` managing persistent multi-turn child lifecycles (`starting` → `running` ⇄ `idle` → `closed`), output spilling to disk, restart reconciliation, cold-resume via `remoteSessionId`, and `ContextEvent`-gated parent notifications.
- **Canonical tool definitions**: `createWakeupToolSpecs(wakeupService)` (6 `wakeup_*` tools), `createDelegationToolSpecs(delegationService)` (3 `delegate_*` tools), and `createHarnessToolSpecs(wakeupService, delegationService)` (all 9 tools) shared across host adapters.
- **Built-in Node.js runtime adapters**:
  - Generic child-process script/stream runners, strict LF-only JSONL splitter (`LfLineSplitter`), local filesystem port, in-memory repository, and crash-safe atomic `JsonFileWakeupRepository`.
  - Bidirectional stdio delegation drivers (`createDefaultDelegationDrivers()`): `PiRpcDriver` (`pi --mode rpc`), `AgyAcpDriver` (`agy acp --stdio`), `DshRpcDriver` (plus zero-dependency `dsh-rpc-plugin` Cordis overlay), `CodexAppServerDriver` (`codex app-server`), and `CustomCliDriver` (`jsonl` and `oneshot` templates).

For ready-to-use host integrations, see:

- [`@noegenesis/harness-dsh`](../dsh/README.md) for DeepSeek Harness
- [`@noegenesis/harness-pi`](../pi/README.md) for Pi Coding Agent
- [`@noegenesis/harness-agy`](../agy/README.md) for Google Antigravity
- [`@noegenesis/harness-codex`](../codex/README.md) for Codex CLI
