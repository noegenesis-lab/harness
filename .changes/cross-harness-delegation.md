---
"@noegenesis/harness-core": "minor:feat"
"@noegenesis/harness-dsh": "minor:feat"
"@noegenesis/harness-pi": "minor:feat"
"@noegenesis/harness-agy": "minor:feat"
---

Add persistent, multi-turn cross-harness subagent delegation (`delegate_spawn`, `delegate_send`, `delegate_manage`) across DSH, Pi, and Antigravity with built-in bidirectional stdio drivers (`pi --mode rpc`, `agy acp --stdio`, `dsh --profile headless --patch <noema-dsh-rpc>`, and `custom` `jsonl`/`oneshot`), zero-subprocess built-in `delegation_notify` rules (`on_turn`, `on_group_settled`, `manual`), automatic output spilling, and cold-resume via `remoteSessionId`.
