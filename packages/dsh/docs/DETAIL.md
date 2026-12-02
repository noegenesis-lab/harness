![External context streams and timers flow through reusable agent rule scripts, separating non-waking context staging from rule-gated autonomous followups](preview.svg)

Exposes six agent tools (`wakeup_script_manage`, `wakeup_source_manage`, `wakeup_rule_put`, `wakeup_rule_list`, `wakeup_rule_control`, `wakeup_rule_test`) supporting scheduled polling (`interval`, `cron`, `once`), dynamic next-run delays, `turn_end` loops, and foreground CLI event streams (`ndjson` / `line`).

Scripts and stream commands execute locally on the host. Set `config.paused: true` or disable the plugin in **Plugins** to stop all timers and managed streams without deleting stored rules or script files.
