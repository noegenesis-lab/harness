# @noegenesis/harness-codex

English | [中文](README.zh.md)

**Autonomous persistent wakeup, script-gated context injection, and cross-harness multi-turn subagent delegation for OpenAI Codex CLI.**

Built on Codex CLI's **MCP**, **Hooks**, and **`codex queue`** primitives: external platforms and local CLIs (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, `gh`, etc.) can only supply context, while **Followup turns fire if and only if your agent's own reusable, persistent rule scripts decide to wake up**.

*If you only want to delegate tasks to Codex from another Noema host (DSH, Pi, Antigravity), you do not need to install this package or run its daemon—skip to [Delegating to Codex from Any Host](#delegating-to-codex-from-any-host).*

## How It Fits Together in Codex CLI

- **Persistent Daemon** (`noema-codex daemon`): One daemon per private data directory (default `~/.noema-wakeup/codex`, mode `0700`) listens on a Unix socket (`host.sock`, automatically detecting and cleaning stale sockets after crashes) and owns timers, managed foreground CLI streams (`ndjson`/`line`), delegated subagent processes, and crash-safe atomic JSON state (`state.json`).
- **Stdio MCP Server** (`noema-codex mcp`): Proxies all 9 canonical tools (6 `wakeup_*` + 3 `delegate_*`) over the daemon socket and routes each call to its originating thread via `_meta.threadId` or `_meta["x-codex-turn-metadata"].thread_id`.
- **Hooks** (`noema-codex hook`):
  - `UserPromptSubmit`: Drains persisted non-waking `inject` context for the thread and attaches it via `hookSpecificOutput.additionalContext` on the next prompt submission.
  - `Stop`: Evaluates `turn_end` (and deferred timer) rules at turn completion. When a rule wakes, returns `{ "decision": "block", "reason": "..." }` for inline continuation; when `stop_hook_active === true`, releases reentry locks without recursively continuing. If the hook client times out and disconnects while a continuation is captured, the daemon falls back to `codex queue --resume` so wakeups are never dropped.
  - Both hooks **fail open** in milliseconds (`{}` with exit code `0`) whenever the daemon is offline, never blocking interactive Codex usage.
- **Background Wakeups** (`codex queue --thread <id> --message <text> --resume`): Timer, cron, stream-event, and delegation notifications materialize lazy context scripts, merge staged and undrained idle `inject` context, and enqueue the wakeup onto the target Codex thread.

## Installation & Setup

Requirements: macOS or Linux, Node.js `>= 22.0.0`, and a configured Codex CLI supporting MCP, Hooks, and `codex queue --resume`.

### 1. Install and Register the MCP Server

```bash
npm install -g @noegenesis/harness-codex
codex mcp add noema -- noema-codex mcp
```

If Codex cannot locate `noema-codex` on its `PATH`, run `command -v noema-codex` and use the returned absolute path in both `codex mcp add` and `hooks.json` below.

### 2. Configure Codex Hooks

Merge the following entries into `${CODEX_HOME:-$HOME/.codex}/hooks.json` (preserving any existing hooks), then review and trust the command when Codex starts:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "noema-codex hook", "timeout": 60 }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "noema-codex hook", "timeout": 60 }
        ]
      }
    ]
  }
}
```

### 3. Start the Daemon and Verify

Open a dedicated terminal in your default project working directory and keep it running:

```bash
noema-codex daemon
```

Restart Codex and ask it to call `wakeup_rule_list` (an empty list confirms connectivity). To verify `Stop` hook continuation end-to-end, ask Codex to call `wakeup_rule_put` with a one-shot `turn_end` rule that replies once and deactivates:

```json
{
  "name": "noema-demo",
  "enabled": true,
  "drivers": [{ "kind": "turn_end" }],
  "trigger": {
    "ref": {
      "kind": "command",
      "command": [
        "node",
        "-e",
        "console.log(JSON.stringify({action:'followup',prompt:'Reply with Noema connected',deactivate:true}))"
      ]
    }
  }
}
```

## Mapping to Codex Primitives

- **`noop` / `stage`**: Zero tokens consumed; silently skipped or stored in `state.json` until a later wakeup flushes staged context.
- **`inject`**: Persisted to the thread's non-waking injection queue without starting a turn; delivered via `UserPromptSubmit`'s `additionalContext` (or merged into the next idle `followup`/`steer` wakeup, and restored if queueing fails).
- **`followup` / `steer`**:
  - Inside a `Stop` hook capture window: returns `{ "decision": "block", "reason": "..." }` for seamless inline continuation.
  - From timers, streams, or delegation settlements: enqueues via `codex queue --thread <id> --message <text> --resume` (Codex CLI cannot interrupt an in-progress step from outside, so `steer` also queues).
- **`turn_end`**: Driven by the `Stop` hook; `stop_hook_active: true` releases reentry locks without recursive continuation.

## Agent Tools

Exposes the same 9 canonical tools as DSH, Pi, and Antigravity via MCP:

| Tool | Purpose |
| --- | --- |
| `wakeup_script_manage` | Save, list, read, or delete reusable scripts (at any custom path, the default scripts directory, or as direct commands). |
| `wakeup_source_manage` | Create, start/stop, inspect, or delete managed foreground CLI streams (`ndjson` / `line` with backoff restarts). |
| `wakeup_rule_put` | Create or update persistent wakeup rules (trigger script, lazy context providers, drivers, persisted state, optional guardrails). |
| `wakeup_rule_list` | List all rules or inspect a rule's state, staged context count, and latest evaluation summary. |
| `wakeup_rule_control` | Pause, resume, delete, or evaluate a rule immediately (`run_now`). |
| `wakeup_rule_test` | **Dry-run**: execute trigger and lazy context scripts and preview the composed message without mutating state or waking Codex. |
| `delegate_spawn` | Spawn a persistent multi-turn subagent on `pi`, `agy`, `dsh`, `codex`, or `custom` (`on_turn`, `on_group_settled`, or `manual`). |
| `delegate_send` | Send follow-up prompts or steering messages to an existing delegation (cold-resuming via `remoteSessionId` after restarts). |
| `delegate_manage` | List/inspect delegations, read full spilled outputs (`read_output`), `abort` an active turn, or `close`/`cancel`. |

## Delegating to Codex from Any Host

`@noegenesis/harness-core` ships with `CodexAppServerDriver` (`codex app-server` over stdio JSON-RPC 2.0). As long as a configured `codex` binary is on the host's `PATH`, any Noema host can call `delegate_spawn` directly—**no `@noegenesis/harness-codex` install or daemon required**:

```json
{
  "harness": "codex",
  "prompt": "Review the test suite and list missing edge cases.",
  "notify": "on_turn"
}
```

- **Multi-turn & cold-resume**: Uses `thread/start` and persists the returned `threadId` as `remoteSessionId`. Keeping the same `CODEX_HOME` lets `delegate_send` cold-resume idle threads via `thread/resume` across host restarts.
- **Queueing, steering & abort**: Regular prompts execute FIFO; while a turn is active with an empty queue, `mode: "steer"` invokes `turn/steer`; `delegate_manage(action: "abort")` sends `turn/interrupt`.
- **Unattended safety**: Interactive approval requests (command execution, file changes, permissions, MCP elicitations) fail closed (`decline`) so background workers never hang. Child settlements enter the parent's rule engine as `ContextEvent`s.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `NOEMA_CODEX_DIR` | `~/.noema-wakeup/codex` | Private directory (`0700`, owned by current user) holding `host.sock`, `state.json`, and default `scripts/`. Must match across daemon, MCP, and hooks. |
| `CODEX_BIN` | `codex` | Override the `codex` executable invoked by `codex queue --resume`. |
| `CODEX_HOME` | `~/.codex` | Codex state directory; must match between the daemon and Codex CLI to share threads. |
| `NOEMA_WAKEUP_PAUSED` | `false` | Set to `1` or `true` to globally pause timers, streams, and automatic event evaluation without deleting rules. |
| `NOEMA_CODEX_DEBUG` | `false` | Set to `1` or `true` to log hook fail-open diagnostics to `stderr`. |

## Platform Semantics & Security Notes

- **Trust boundary & working directory**: Rule scripts, managed streams, and delegated subagents run with the daemon user's privileges outside the Codex tool sandbox—enable only in trusted environments. Relative paths resolve from the daemon's working directory; use absolute paths or explicit `cwd` across projects.
- **Existing threads only**: Codex does not support creating empty threads from a plugin, so `target: { kind: "new" }` is rejected on `wakeup_rule_put`. Clients that omit thread metadata must pass `target: { kind: "session", sessionId: "<threadId>" }` or `parentSessionId` explicitly.
- **`codex queue --resume` warnings**: If the target thread cannot be resumed automatically, `codex queue --resume` may still enqueue the message and print a warning to `stderr`. The daemon forwards that warning and **does not retry** (avoiding duplicate messages); resume the thread manually to process queued wakeups.
- **Skipping the `Stop` hook**: Without the `Stop` hook configured, repeated `followup` wakeups from the same rule remain gated waiting for turn-end lock release.
