# Autonomous Persistent Harness (`noema-harness`)

Use the `wakeup_*` MCP tools (`wakeup_script_manage`, `wakeup_source_manage`, `wakeup_rule_put`, `wakeup_rule_list`, `wakeup_rule_control`, `wakeup_rule_test`) to set up persistent, reusable scripts and foreground CLI streams (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, etc.), and `delegate_*` (`delegate_spawn`, `delegate_send`, `delegate_manage`) for persistent, multi-turn cross-harness subagent delegation (`pi`, `agy`, `dsh`, `custom`).

- External sources and delegated subagents only supply context (`ContextEvent`); followups fire only when your own rules (or auto-bound `delegation_notify` rules) return `action: "followup"` or `"steer"`.
- Always dry-run new rules with `wakeup_rule_test` before relying on them for ongoing autonomous monitoring.
- `target` defaults to the active conversation (tracked automatically via Antigravity Hooks) or can be set explicitly (`{ kind: "session", sessionId }` / `{ kind: "new" }`).
- In `agy` CLI, `turn_end` continuations (`Stop` hook), non-waking `inject` (`PreInvocation` hook), and idle background `followup` / `steer` wakeups via in-memory Hook-synced LS credentials (`SessionStart`/`PreInvocation`/`Stop` → `agentapi`) all work natively while the CLI session is alive; if no LS credentials are available or `agentapi` fails deterministically, the wakeup degrades into the `PreInvocation` queue.
