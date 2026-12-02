# @noegenesis/harness-agy

English | [中文](README.zh.md)

**Autonomous persistent wakeup and script-gated context injection plugin for Google Antigravity (`agy` / Antigravity 2.0).**

Built strictly on Antigravity's official customization primitives—**Sidecar**, **MCP Server**, **Hooks**, and **`agentapi`**—so external platforms and local CLIs (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, `gh`, etc.) only supply context, while followups fire **if and only if** your agent's own reusable, persistent rule scripts decide to wake up.

## How It Works in Antigravity

- **Sidecar daemon** (`sidecars/wakeup-daemon/sidecar.json`): In **Antigravity App**, runs persistently alongside Antigravity, hosting the rule scheduler, managed foreground CLI streams (`ndjson`/`line`), atomic JSON state (`$PLUGIN_DATA/state.json`), and a local Unix socket (`$PLUGIN_DATA/wakeup.sock`).
- **MCP Server with Embedded Fallback** (`mcp_config.json`): Exposes the six `wakeup_*` tools over stdio and forwards calls to the external Sidecar over local IPC. In **`agy` CLI** (where Antigravity does not auto-launch plugin Sidecars), the MCP server automatically detects that no external Sidecar is running and hosts the embedded wakeup daemon + `wakeup.sock` in-process so timers, managed streams, Hooks, and `agentapi` wakeups work out of the box.
- **Hooks** (`hooks.json`):
  - `PreInvocation`: Drains non-waking `inject` context queued by the daemon and injects it as `injectSteps` before the next model step.
  - `Stop`: Notifies the daemon of `turn_end`; if a `turn_end` rule decides to continue, returns `{ "decision": "continue", "reason": "..." }` inline.
- **Background Followups (`agentapi`)**: When a timer or stream rule triggers `followup` / `steer`, the daemon wakes the target conversation via `agentapi send-message` or opens a fresh conversation via `agentapi new-conversation`.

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

3. Restart Antigravity or reload plugins to activate the MCP tools, Hooks, and daemon.

## Agent Tools

Exposes the same six tools as the DSH and Pi packages via MCP:

- `wakeup_script_manage`
- `wakeup_source_manage`
- `wakeup_rule_put`
- `wakeup_rule_list`
- `wakeup_rule_control`
- `wakeup_rule_test`

## Environment Variables (Optional)

| Variable | Default | Purpose |
| --- | --- | --- |
| `NOEMA_WAKEUP_DATA_DIR` | `$PLUGIN_DATA` or `~/.gemini/noema-wakeup` | Directory holding `state.json`, `wakeup.sock`, and default scripts. |
| `NOEMA_WAKEUP_PAUSED` | `false` | Set to `1` or `true` to pause all automatic timers and streams in the daemon. |
| `NOEMA_WAKEUP_EMBEDDED_SIDECAR` | `true` | Set to `0` or `false` to prevent the MCP server from starting an embedded daemon when no external Sidecar is running. |
| `AGENTAPI_BIN` | `agentapi` | Override path to Antigravity's `agentapi` executable. |

## Notes on Antigravity Semantics

- **`inject`** is delivered immediately before the next model invocation via the `PreInvocation` hook (or merged into the next followup if the conversation is idle).
- **`steer`** queues through `agentapi send-message` (Antigravity does not expose a mid-step asynchronous steer API).
- Hooks fail open within 2 seconds if the Sidecar is offline so normal Antigravity sessions are never blocked.
