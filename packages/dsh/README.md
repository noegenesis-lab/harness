# @noegenesis/harness-dsh

English | [中文](README.zh.md)

**Autonomous persistent wakeup, script-gated context injection, and cross-harness multi-turn delegation for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai).**

Unlike traditional event-driven setups where every incoming message interrupts your agent, `@noegenesis/harness-dsh` inverts control of attention: external platforms and local CLIs can only supply context, while **Followup turns fire if and only if your agent's own reusable, persistent rule scripts decide to wake up**.

![Autonomous wakeup overview](docs/preview.svg)

## Why @noegenesis/harness-dsh

- **Attention owned by the agent**: Noisy chat groups, inbox floods, or file events never directly wake the LLM. Rules silently drop (`noop`), accumulate (`stage`), or inject (`inject`) context until a rule explicitly returns `followup` or `steer`.
- **Reusable, agent-located scripts**: Agents can write scripts in any language (JavaScript/TypeScript, Python, Shell, or any executable command), store them at any path they choose (or omit the path to use the default plugin directory), and reuse the same script across multiple rules with different parameters and independent persisted state.
- **Platform-agnostic external channels**: Works out of the box with any local CLI without platform-specific connectors:
  - **Pull / scheduled CLIs** (such as `himalaya` for email, `gh`, `git`, or bounded history queries) via `interval`, `cron`, `once`, dynamic `nextRunAfterMs`, and `turn_end` drivers.
  - **Streaming foreground CLIs** (such as `qq-cli event watch --continuous`, `lark-cli event consume`, `fswatch`, or `tail -f`) via managed `ndjson` / `line` stream sources with optional `batchWindowMs` event coalescing and graceful `SIGINT` shutdown.
- **Lazy context materialization**: Separate lightweight trigger checks from heavyweight context extraction (for example, scan email envelopes first and read full email bodies only when a rule decides to wake up).
- **Persistent across restarts**: Rules, script metadata, stream sources, delegations, per-rule JSON state (cursors, checkpoints, debounce timers), and staged context persist in DSH storage and resume automatically after restarts. Sleeping or unloaded sessions are restored automatically when a followup fires.
- **Cross-harness multi-turn delegation**: Delegate asynchronous multi-turn work from DSH to `agy` (`agy acp --stdio`), `pi` (`pi --mode rpc`), `dsh` (`dsh --profile headless --patch`), `codex` (`codex app-server`), or any `custom` CLI (`jsonl`/`oneshot`). Child settlements arrive as `ContextEvent`s (`source: "delegation:<id>"`), routed through built-in zero-subprocess `delegation_notify` rules (`on_turn`, `on_group_settled`) or custom `manual` scripts—preserving attention inversion.
- **Maximum agent freedom**: No restrictive DSL and no mandatory throttling walls. Limits such as cooldowns, hourly budgets, TTLs, and consecutive-error pauses are strictly opt-in.

## Installation

Install `@noegenesis/harness-dsh` in your DeepSeek Harness profile:

1. Open **DeepSeek Harness** and navigate to **Plugins**.
2. Add the package `@noegenesis/harness-dsh` (or install it through your DSH plugin manager).
3. Enable **Autonomous wakeup** and start a new session to make its tools available to your agent.

## Getting Started

Once enabled, simply describe what you want your agent to monitor or work on persistently. Your agent will write reusable scripts, dry-run them with `wakeup_rule_test`, and register persistent rules on its own.

### Example 1: Filter QQ messages with `qq-cli`

> "Watch QQ messages continuously via `qq-cli event watch --continuous`. Stage casual chat silently without waking me, and only trigger a followup with recent context when someone mentions a production incident or asks me directly."

### Example 2: Two-stage email filtering with `himalaya`

> "Every 5 minutes, check unread email envelopes with `himalaya`. Ignore newsletters, stage routine notifications for my evening summary, and wake me immediately—reading the full message body only for matched emails—when an urgent message arrives from the ops team."

### Example 3: Continuous multi-turn work

> "Create a `turn_end` rule that checks CI status after each turn and wakes this session with the next failing test log until all checks pass, then deactivates itself."

### Example 4: Cross-harness parallel delegation (`dsh → agy + pi`)

> "Delegate architecture research to `agy` and refactoring tests to `pi` under the same `groupId` with `notify: "on_group_settled"`. Wait until both settle before waking me with their combined outputs, then follow up with `delegate_send` if any follow-up questions remain."

## Agent Tools

The plugin registers nine tools for your agent:

| Tool | Purpose |
| --- | --- |
| `wakeup_script_manage` | Save, list, read, or unregister reusable trigger/context scripts at any chosen file path (or the default directory) or as direct commands. |
| `wakeup_source_manage` | Create, start, stop, list, or delete managed foreground CLI stream sources (`ndjson` or `line` stdout). |
| `wakeup_rule_put` | Create or update a persistent wakeup rule binding a trigger script, optional lazy context scripts, drivers (`interval`, `cron`, `once`, `turn_end`, `event`), persisted state, target session (`session` or `new`), and optional limits. |
| `wakeup_rule_list` | List all persistent rules or inspect a single rule's state, staged context count, and latest evaluation summary. |
| `wakeup_rule_control` | Pause, resume, delete, or manually evaluate a rule (`run_now`). |
| `wakeup_rule_test` | Dry-run a rule and its lazy context scripts against live data or sample events without modifying persisted state or waking any session. |
| `delegate_spawn` | Spawn a persistent, asynchronous multi-turn subagent on `pi`, `agy`, `dsh`, `codex`, or `custom` (`jsonl`/`oneshot`), optionally binding an `on_turn` or `on_group_settled` notification rule (`manual` emits events only). |
| `delegate_send` | Send a follow-up prompt or steering message to an existing delegation (automatically cold-resumes idle sessions via `remoteSessionId` after host restarts). |
| `delegate_manage` | List/inspect delegations, read spilled full turn outputs (`read_output`), `abort` an active turn without closing the session, or `close`/`cancel` and clean up auto-bound rules. |

## Script I/O Contract

Rule scripts receive a single JSON object on `stdin` and emit a single JSON object on `stdout` (empty `stdout` with exit code `0` is treated as `noop`; non-zero exits never wake the agent):

```json
{
  "action": "followup",
  "prompt": "Urgent alert matched rule criteria",
  "context": [
    { "title": "Matched Messages", "content": "..." }
  ],
  "invokeContexts": [
    { "script": "mail-body-reader", "params": { "ids": ["42"] } }
  ],
  "nextState": { "cursor": "evt_9012" },
  "flushStagedContext": true,
  "nextRunAfterMs": 30000,
  "deactivate": false
}
```

### Supported Actions

| Action | Wakes Agent? | Behavior |
| --- | --- | --- |
| `noop` | No | Persists `nextState` and schedule adjustments only. Zero token cost. |
| `stage` | No | Stores context in the persistent staged buffer to be merged into a future followup. |
| `inject` | No | Injects context into the live agent's inbox without opening a new turn (automatically degrades to `stage` if the session is unloaded). |
| `followup` | **Yes** | Materializes lazy context scripts, merges staged context, restores the target session if unloaded (or creates a new session), and triggers a followup turn. |
| `steer` | **Yes** | Same context assembly as `followup`, delivered as high-priority steering input. |

Context scripts may output either structured JSON (`string`, `{ title?, content }`, `{ context }`, or an array of blocks) or plain text.

## Configuration

All plugin configuration fields are optional and can be adjusted in your DSH plugin settings (`cordis.patch.yml`):

```yaml
config:
  paused: false
  defaultTimeoutMs: 30000
  defaultScriptsDir: ""
  maxStdoutBytes: 1048576
```

| Field | Default | Description |
| --- | --- | --- |
| `paused` | `false` | Global kill switch. When `true`, automatic timers, stream sources, and event evaluations are paused without deleting rules or state. |
| `defaultTimeoutMs` | `30000` | Fallback timeout (ms) for a single script execution when a rule does not set its own `limits.timeoutMs`. |
| `defaultScriptsDir` | Profile default | Default directory used only when `wakeup_script_manage` saves script content without an explicit `path`. |
| `maxStdoutBytes` | `1048576` | Maximum bytes captured from a script's `stdout` per run. |

## Safety & Lifecycle Notes

- Scripts and managed stream commands execute locally in the host environment with the host process's permissions. Review rules or use `wakeup_rule_test` before enabling untrusted scripts.
- Turning off or unloading the plugin immediately stops all timers and sends `SIGINT` to gracefully shut down managed stream processes, while preserving all stored rules, persisted states, and script files on disk.
