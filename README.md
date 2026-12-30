# @noegenesis/harness

English | [中文](README.zh.md)

**Autonomous persistent wakeup, script-gated context injection, and cross-harness multi-turn subagent delegation across AI agent harnesses.**

Instead of letting noisy chats, inboxes, or webhooks interrupt your agent on every event, Noegenesis Harness inverts control of attention: external platforms and local CLIs (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, `gh`, etc.) can only supply context, while **Followup and steering turns fire if and only if your agent's own reusable, persistent rule scripts decide to wake up**.

![Autonomous wakeup overview](packages/dsh/docs/preview.svg)

## Packages

| Package | Target Harness | Description |
| --- | --- | --- |
| [`@noegenesis/harness-dsh`](packages/dsh/README.md) | **DeepSeek Harness (DSH)** | Native DSH plugin bundle backed by `storageDomain`, `agent.inject()` / `followup()` / `steer()`, and unloaded session recovery. |
| [`@noegenesis/harness-pi`](packages/pi/README.md) | **Pi Coding Agent** | Native Pi extension backed by `pi.sendMessage({ triggerTurn: false })`, `pi.sendUserMessage({ deliverAs })`, `agent_end`, and atomic local persistence. |
| [`@noegenesis/harness-agy`](packages/agy/README.md) | **Google Antigravity (`agy`)** | Native Antigravity plugin combining a persistent Sidecar daemon, stdio MCP server, `PreInvocation`/`Stop` hooks, and `agentapi` followups. |
| [`@noegenesis/harness-codex`](packages/codex/README.md) | **Codex CLI** | Local daemon over private Unix socket combining stdio MCP tools, `UserPromptSubmit`/`Stop` hooks, and `codex queue` followups. |
| [`@noegenesis/harness-daemon`](packages/daemon/README.md) | **Central Daemon & Dashboard** | Single-instance `noema daemon` CLI, stateless `noema mcp` proxy, configurable `sqlite`/`turso` storage, append-only `trace_events`, reverse-RPC host bridge, localhost HTTP/SSE API, and built-in dashboard UI. |
| [`@noegenesis/harness-core`](packages/core/README.md) | **Host-agnostic Core** | Shared rule engine, script I/O contract, managed `ndjson`/`line` stream supervisor, cross-harness `DelegationService` (`pi`/`agy`/`dsh`/`codex`/`custom` stdio drivers), and canonical tool definitions. |

## Core Model

- **Agent-owned attention**: Every external input is filtered by persistent scripts owned by the agent (`noop`, `stage`, `inject`, `followup`, `steer`).
- **Reusable, agent-located scripts**: Any language (JavaScript/TypeScript, Python, Shell, or executable command), stored at any path chosen by the agent, reused across rules with per-rule parameters and independent persisted state.
- **Universal external CLI support**:
  - **Pull / scheduled CLIs** (`himalaya`, `gh`, `git`) via `interval`, `cron`, `once`, dynamic `nextRunAfterMs`, and `turn_end` loops.
  - **Foreground streaming CLIs** (`qq-cli event watch --continuous`, `lark-cli event consume`, `fswatch`, `tail -f`) via managed `ndjson` / `line` stream sources with optional `batchWindowMs` coalescing and graceful `SIGINT` shutdown.
- **Cross-harness multi-turn subagent delegation**:
  - Any host (`dsh`, `pi`, `agy`, `codex`) can delegate persistent, asynchronous multi-turn work to any other harness via `delegate_spawn`, `delegate_send`, and `delegate_manage`.
  - Built-in bidirectional stdio drivers: **`pi`** (`pi --mode rpc`), **`agy`** (`agy acp --stdio`), **`dsh`** (`dsh --profile headless --patch <noema-dsh-rpc>`), **`codex`** (`codex app-server`), and **`custom`** (`jsonl` or `oneshot` CLI templates).
  - Strictly preserves attention inversion: child turn settlements, failures, and exits arrive as `ContextEvent`s (`source: "delegation:<id>"`), routed via built-in zero-subprocess `delegation_notify` rules (`on_turn`, `on_group_settled` fan-out aggregation) or custom `manual` rules—with automatic cold-resume across restarts via `remoteSessionId`.
- **Maximum agent freedom**: No restrictive DSL and no mandatory throttling walls—cooldowns, hourly budgets, TTLs, and error-pause thresholds are strictly opt-in.

See each package's README for installation and usage instructions:

- [DeepSeek Harness Guide (`@noegenesis/harness-dsh`)](packages/dsh/README.md)
- [Pi Coding Agent Guide (`@noegenesis/harness-pi`)](packages/pi/README.md)
- [Google Antigravity Guide (`@noegenesis/harness-agy`)](packages/agy/README.md)
- [Codex CLI Guide (`@noegenesis/harness-codex`)](packages/codex/README.md)
- [Central Daemon & Dashboard Guide (`@noegenesis/harness-daemon`)](packages/daemon/README.md)
