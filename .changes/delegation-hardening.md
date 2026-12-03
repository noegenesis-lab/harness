---
"@noegenesis/harness-core": "patch:fix"
---

Harden cross-harness delegation drivers and orchestration: guard `child.stdin` against unhandled `EPIPE`, fix FIFO queued-turn settlement and `running` state inversion races in `PiRpcDriver`/`DshRpcDriver`/`AgyAcpDriver`, lock `DelegationService.spawn()` and prevent orphan child leaks on concurrent `dispose()`, isolate `on_group_settled` rules and summaries by `parentSessionId`, atomically write DSH overlay patch files with shorter `close` timeouts, add `SIGKILL` escalation on handshake failure and oneshot shutdown, and allow empty-string CLI arguments in persisted `extraArgs`.
