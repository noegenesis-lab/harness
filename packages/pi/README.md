# @noegenesis/harness-pi

English | [中文](README.zh.md)

**Autonomous persistent wakeup and script-gated context injection extension for Pi Coding Agent.**

External platforms and local CLIs (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, `gh`, etc.) can only supply context; Followup and steering turns fire **if and only if** your agent's own reusable, persistent rule scripts decide to wake up.

## Installation

Install the extension package in your Pi environment:

```bash
npm install @noegenesis/harness-pi
```

Then register `@noegenesis/harness-pi` in your Pi extensions configuration, or create a thin wrapper in `~/.pi/agent/extensions/`:

```ts
export { default } from '@noegenesis/harness-pi'
```

Or pass custom options via `createPiWakeupExtension`:

```ts
import { createPiWakeupExtension } from '@noegenesis/harness-pi'

export default createPiWakeupExtension({
  defaultTimeoutMs: 30_000,
  paused: false,
})
```

## How It Maps to Pi

- **`noop` / `stage`**: Zero tokens. Context is ignored or persisted in `~/.pi/agent/noema-wakeup/state.json` until a future wakeup.
- **`inject`**: Calls `pi.sendMessage(..., { triggerTurn: false })` — injects context without starting a turn.
- **`followup`**: Materializes lazy context scripts, flushes staged context, and calls `pi.sendUserMessage(text, { deliverAs: 'followUp' })`.
- **`steer`**: Same context assembly, delivered via `pi.sendUserMessage(text, { deliverAs: 'steer' })`.
- **`turn_end` & Cleanup**: Hooks into Pi's `agent_end` lifecycle event and gracefully shuts down timers and managed CLI streams (`SIGINT`) on `session_shutdown`.

## Agent Tools

Registers six tools on Pi:

- `wakeup_script_manage` — save/register reusable scripts at any path (or default `~/.pi/agent/noema-wakeup/scripts`)
- `wakeup_source_manage` — manage foreground CLI stream sources (`ndjson` or `line`)
- `wakeup_rule_put` — bind trigger scripts, lazy context scripts, drivers (`interval`, `cron`, `once`, `turn_end`, `event`), and persisted state
- `wakeup_rule_list` — inspect rules, state, staged context count, and latest evaluation
- `wakeup_rule_control` — pause, resume, delete, or run a rule immediately
- `wakeup_rule_test` — dry-run a rule and preview the composed message without mutating state or waking Pi
