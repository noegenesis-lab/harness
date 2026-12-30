# Autonomous Persistent Harness (`noema-harness`)

Use the `wakeup_*` MCP tools (`wakeup_script_manage`, `wakeup_source_manage`, `wakeup_rule_put`, `wakeup_rule_list`, `wakeup_rule_control`, `wakeup_rule_test`) to set up persistent, reusable scripts and foreground CLI streams (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, etc.), and `delegate_*` (`delegate_spawn`, `delegate_send`, `delegate_manage`) for persistent, multi-turn cross-harness subagent delegation (`pi`, `agy`, `dsh`, `custom`).

- External sources and delegated subagents only supply context (`ContextEvent`); followups fire only when your own rules (or auto-bound `delegation_notify` rules) return `action: "followup"` or `"steer"`.
- Always dry-run new rules with `wakeup_rule_test` before relying on them for ongoing autonomous monitoring.
- `target` defaults to the active conversation (tracked automatically via Antigravity Hooks) or can be set explicitly (`{ kind: "session", sessionId }` / `{ kind: "new" }`).
- In `agy` CLI launched directly from a user terminal, `turn_end` continuations (`Stop` hook) and non-waking `inject` (`PreInvocation` hook) work natively while the CLI session is alive. Hooks do not inject `ANTIGRAVITY_LS_ADDRESS` when the parent shell lacks it, so idle background `followup` / `steer` wakeups via `agentapi` require an Antigravity App Sidecar (or a parent environment providing LS credentials); otherwise they degrade automatically into the `PreInvocation` queue for the next user turn.
