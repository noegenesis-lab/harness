# @noegenesis/harness-agy

English | [中文](README.zh.md)

**Autonomous persistent wakeup, script-gated context injection, and cross-harness multi-turn delegation plugin for Google Antigravity (`agy` / Antigravity 2.0).**

Built strictly on Antigravity's official customization primitives—**Sidecar**, **MCP Server**, **Hooks**, and **`agentapi`**—so external platforms and local CLIs (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, `gh`, etc.) only supply context, while followups fire **if and only if** your agent's own reusable, persistent rule scripts decide to wake up.

## How It Works in Antigravity

- **Sidecar daemon** (`sidecars/wakeup-daemon/sidecar.json`): In **Antigravity App**, runs persistently alongside Antigravity, hosting the rule scheduler, managed foreground CLI streams (`ndjson`/`line`), atomic JSON state (`$PLUGIN_DATA/state.json`), and a local Unix socket (`$PLUGIN_DATA/wakeup.sock`).
- **MCP Server with Embedded Fallback** (`mcp_config.json`, exposed as `noema-harness_mcp/*`): Exposes all nine tools (six `wakeup_*` + three `delegate_*`) over stdio and forwards calls to the external Sidecar over local IPC. In **`agy` CLI** (where Antigravity does not auto-launch plugin Sidecars), the MCP server automatically detects that no external Sidecar is running and hosts the embedded wakeup + delegation daemon and `wakeup.sock` in-process so timers, managed streams, delegated subagents, and Hooks work out of the box.
- **Hooks** (`hooks.json`):
  - `PreInvocation`: Tracks the active conversation ID automatically, drains non-waking `inject` context (and any unconsumed queued wakeups when no waiter is active), and injects them as `injectSteps` before the next model step.
  - `Stop`: Notifies the daemon of `turn_end` and drains any unconsumed queued wakeups; if a rule decides to continue (and the turn was not user-canceled or already in a continuation), returns `{ "decision": "continue", "reason": "..." }` inline.
- **Background Followups (`agentapi` + Reactive Background Waiter)**:
  - In **Antigravity App Sidecars** (where `ANTIGRAVITY_LS_ADDRESS` is provided by the host), the daemon wakes the target conversation directly via `agentapi send-message` or opens a fresh conversation via `agentapi new-conversation`.
  - In **`agy` CLI** (where `ANTIGRAVITY_LS_ADDRESS` is isolated from MCP subprocesses), the daemon atomically enqueues wakeups into a per-user sandbox-readable queue (`$TMPDIR/noema-harness-<uid>/wakeups/<conversationId>/`). Launching `noema-agy-wait` (`node ~/.gemini/config/plugins/noema-harness/dist/cli/wait.js`) as a standard-sandbox background `run_command` task blocks with zero polling until a wakeup arrives, prints the wakeup payload, and exits `0`—triggering Antigravity's native background-task reactive wakeup (the same reactive wakeup channel used by `schedule`). If no waiter is armed, queued wakeups are still retained and delivered on the next `Stop` or `PreInvocation` hook.

## Antigravity App vs `agy` CLI Capabilities

| Capability | Antigravity App (with Sidecar enabled) | `agy` CLI (embedded daemon in MCP) |
| --- | --- | --- |
| All 9 MCP tools (`noema-harness_mcp/*`) & `wakeup_rule_test` | Supported | Supported |
| Cross-harness multi-turn delegation (`pi`, `dsh`, `agy`, `custom`) | Supported (idle `agentapi` wakeups) | Supported (idle reactive wakeup via `noema-agy-wait` background task + `Stop`/`PreInvocation` hooks) |
| Timers, cron, managed CLI streams (`noop` / `stage` / `inject`) | Supported | Supported (while CLI session is open) |
| Non-waking `inject` (`PreInvocation` Hook) | Supported | Supported |
| Autonomous `turn_end` continuation (`Stop` Hook) | Supported | Supported |
| Idle background `followup` / `steer` | Direct via `agentapi` | Reactive background task via `noema-agy-wait` (standard sandbox, no `ANTIGRAVITY_LS_ADDRESS` needed) |

## Installation

1. Install `@noegenesis/harness-agy` (together with its `@noegenesis/harness-core` dependency) and link or place the installed package directory into your Antigravity plugins folder (for example `~/.gemini/config/plugins/noema-harness` or `.agents/plugins/noema-harness`):

```bash
npm install --prefix ~/.gemini/noema-harness-pkg @noegenesis/harness-agy
ln -s ~/.gemini/noema-harness-pkg/node_modules/@noegenesis/harness-agy ~/.gemini/config/plugins/noema-harness
```

2. **(Antigravity App only)** Enable the plugin Sidecar in `~/.gemini/config/config.json`:

```json
{
  "sidecars": {
    "noema-harness/wakeup-daemon": {
      "enabled": true
    }
  }
}
```

*(In **`agy` CLI**, no `config.json` change is required—the MCP server automatically runs an embedded wakeup daemon when no external Sidecar is active.)*

3. Restart Antigravity or reload plugins to activate the MCP tools (`noema-harness_mcp/*`), Hooks, and daemon.

4. **(Optional, `agy` CLI)** To approve all 9 plugin MCP tools at once without per-tool prompts, add a server-level allow rule to `~/.gemini/antigravity-cli/settings.json` (ensure `permissions.ask` has no broader conflicting rule such as `mcp(*)`):

```json
{
  "permissions": {
    "allow": [
      "mcp(noema-harness_mcp/*)"
    ]
  }
}
```

## Agent Tools

Exposes the same nine tools as the DSH and Pi packages via MCP:

- `wakeup_script_manage`
- `wakeup_source_manage`
- `wakeup_rule_put`
- `wakeup_rule_list`
- `wakeup_rule_control`
- `wakeup_rule_test`
- `delegate_spawn` — spawn persistent multi-turn subagents on `pi` (`pi --mode rpc`), `dsh` (`dsh --profile headless --patch`), `agy` (`agy acp --stdio`), or `custom` (`jsonl`/`oneshot`)
- `delegate_send` — send follow-up prompts or steering instructions (with automatic cold-resume via `remoteSessionId`)
- `delegate_manage` — list/inspect delegations, read full spilled outputs (`read_output`), `abort`, or `close`/`cancel`

## Environment Variables (Optional)

| Variable | Default | Purpose |
| --- | --- | --- |
| `NOEMA_WAKEUP_DATA_DIR` | `$PLUGIN_DATA` or `~/.gemini/noema-wakeup` | Directory holding `state.json`, `wakeup.sock`, and default scripts. |
| `NOEMA_WAKEUP_QUEUE_DIR` | `$TMPDIR/noema-harness-<uid>/wakeups` | Per-user sandbox-accessible wakeup queue directory used by `noema-agy-wait` in `agy` CLI. |
| `NOEMA_WAKEUP_PAUSED` | `false` | Set to `1` or `true` to pause all automatic timers and streams in the daemon. |
| `NOEMA_WAKEUP_EMBEDDED_SIDECAR` | `true` | Set to `0` or `false` to prevent the MCP server from starting an embedded daemon when no external Sidecar is running. |
| `AGENTAPI_BIN` | Auto-resolved (`ANTIGRAVITY_AGENTAPI_EXE`, `~/.gemini/antigravity*/bin/agentapi`, or `PATH`) | Override path to Antigravity's `agentapi` executable. |

## Notes on Antigravity Semantics

- **`inject`** is delivered immediately before the next model invocation via the `PreInvocation` hook (or merged into the next followup if the conversation is idle).
- **`steer`** queues through `agentapi send-message` (Antigravity does not expose a mid-step asynchronous steer API).
- Hooks fail open within 2 seconds if the Sidecar is offline so normal Antigravity sessions are never blocked.
