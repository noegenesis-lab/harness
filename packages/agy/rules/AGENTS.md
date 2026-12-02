# Autonomous Wakeup (`noema-harness`)

Use the `wakeup_*` MCP tools (`wakeup_script_manage`, `wakeup_source_manage`, `wakeup_rule_put`, `wakeup_rule_list`, `wakeup_rule_control`, `wakeup_rule_test`) to set up persistent, reusable scripts and foreground CLI streams (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, etc.).

- External sources only supply context; followups fire only when your own rule scripts return `action: "followup"` or `"steer"`.
- Always dry-run new rules with `wakeup_rule_test` before relying on them for ongoing autonomous monitoring.
- `target` defaults to the active conversation (tracked automatically via Antigravity Hooks) or can be set explicitly (`{ kind: "session", sessionId }` / `{ kind: "new" }`).
- In `agy` CLI, `turn_end` continuations (`Stop` hook) and non-waking `inject` (`PreInvocation` hook) work natively; idle background `followup` / `steer` wakeups via `agentapi` require an Antigravity App Sidecar environment.
