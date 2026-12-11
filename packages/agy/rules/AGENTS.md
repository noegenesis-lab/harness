# Autonomous Persistent Harness (`noema-harness`)

Use the `noema-harness_mcp` MCP tools (`wakeup_script_manage`, `wakeup_source_manage`, `wakeup_rule_put`, `wakeup_rule_list`, `wakeup_rule_control`, `wakeup_rule_test`) to set up persistent, reusable scripts and foreground CLI streams (`qq-cli`, `himalaya`, `lark-cli`, `fswatch`, etc.), and `delegate_*` (`delegate_spawn`, `delegate_send`, `delegate_manage`) for persistent, multi-turn cross-harness subagent delegation (`pi`, `agy`, `dsh`, `custom`).

- External sources and delegated subagents only supply context (`ContextEvent`); followups fire only when your own rules (or auto-bound `delegation_notify` rules) return `action: "followup"` or `"steer"`.
- Always dry-run new rules with `wakeup_rule_test` before relying on them for ongoing autonomous monitoring.
- `target` defaults to the active conversation (tracked automatically via Antigravity Hooks) or can be set explicitly (`{ kind: "session", sessionId }` / `{ kind: "new" }`).
- In `agy` CLI (where MCP subprocesses do not receive `ANTIGRAVITY_LS_ADDRESS`):
  - `turn_end` continuations (`Stop` hook) and non-waking `inject` (`PreInvocation` hook) work automatically.
  - For idle reactive wakeups (waiting on `delegate_spawn`, timers, or stream rules after ending your turn — the same native background-task reactive wakeup mechanism used by `schedule`), launch a single background `run_command` (`WaitMsBeforeAsync: 500`, `IsDaemon: false`) running `node ~/.gemini/config/plugins/noema-harness/dist/cli/wait.js` (or `noema-agy-wait` if on `PATH`) before ending your turn; it runs inside the standard sandbox, reads `$ANTIGRAVITY_CONVERSATION_ID`, exits `0` with the wakeup payload as soon as a rule fires, and automatically resumes your conversation.
  - Even without an armed waiter, queued wakeups are retained and delivered on the next `Stop` or `PreInvocation` hook instead of being dropped.
