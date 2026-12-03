![External context streams and timers flow through reusable agent rule scripts, separating non-waking context staging from rule-gated autonomous followups](preview.svg)

Exposes nine agent tools—six `wakeup_*` tools (`wakeup_script_manage`, `wakeup_source_manage`, `wakeup_rule_put`, `wakeup_rule_list`, `wakeup_rule_control`, `wakeup_rule_test`) for scheduled polling (`interval`, `cron`, `once`), `turn_end` loops, and foreground CLI streams (`ndjson` / `line`), plus three `delegate_*` tools (`delegate_spawn`, `delegate_send`, `delegate_manage`) for persistent multi-turn cross-harness subagent delegation (`pi`, `agy`, `dsh`, `custom`) with rule-gated result delivery.

Scripts, stream commands, and delegated subagents execute locally on the host. Set `config.paused: true` or disable the plugin in **Plugins** to stop all timers, managed streams, and active subagent processes without deleting stored rules, delegations, or script files.
