# Changelog

<!-- semifold:release version=0.3.0 -->
## v0.3.0

### New Features

- [`9637dfa`](https://github.com/noegenesis-lab/harness/commit/9637dfa4c852d8a4d80511b762f220e8f3c3a941): Add `@noegenesis/harness-codex` for Codex CLI (persistent daemon over private Unix socket, stdio MCP server exposing all 9 tools, and `UserPromptSubmit`/`Stop` hooks) and built-in `CodexAppServerDriver` (`codex app-server`) in `@noegenesis/harness-core` for cross-harness multi-turn delegation with thread cold-resume. ([#17](https://github.com/noegenesis-lab/harness/pull/17) by @fu050409)

### Refactors

- [`384efdc`](https://github.com/noegenesis-lab/harness/commit/384efdc5259e3b1ffeb4f069c99913208da02c57): Harden concurrency and lifecycle ownership across `WakeupService`, `RuleScheduler`, `RuleEvaluator`, and `DelegationService` (shared `KeyedQueue`, serialized rule writes with generation invalidation, event-preserving deferred turn-end replay, per-`scopeKey` dispatch serialization, serialized group delegation settlement, and `StdioChildSession` exit handling), extract shared stdio primitives (`runtime/stdio/`) and static tool metadata (`wakeupToolMetadata`, `delegationToolMetadata`, `harnessToolMetadata`), reorganize `runtime/`/`services/`/`domain/`, and replace wildcard exports with explicit named exports.
<!-- semifold:release:end -->

<!-- semifold:release version=0.2.0 -->
## v0.2.0

### Bug Fixes

- [`8b402a8`](https://github.com/noegenesis-lab/harness/commit/8b402a8b29d31942de953daf0cdc61e70278c47e): Harden cross-harness delegation drivers and orchestration: guard `child.stdin` against unhandled `EPIPE`, fix FIFO queued-turn settlement and `running` state inversion races in `PiRpcDriver`/`DshRpcDriver`/`AgyAcpDriver`, lock `DelegationService.spawn()` and prevent orphan child leaks on concurrent `dispose()`, isolate `on_group_settled` rules and summaries by `parentSessionId`, atomically write DSH overlay patch files with shorter `close` timeouts, add `SIGKILL` escalation on handshake failure and oneshot shutdown, and allow empty-string CLI arguments in persisted `extraArgs`. ([#16](https://github.com/noegenesis-lab/harness/pull/16) by @fu050409)

### New Features

- [`5bc01e7`](https://github.com/noegenesis-lab/harness/commit/5bc01e7f70c95cfeec6e672975f10d0d29dfe588): Add persistent, multi-turn cross-harness subagent delegation (`delegate_spawn`, `delegate_send`, `delegate_manage`) across DSH, Pi, and Antigravity with built-in bidirectional stdio drivers (`pi --mode rpc`, `agy acp --stdio`, `dsh --profile headless --patch <noema-dsh-rpc>`, and `custom` `jsonl`/`oneshot`), zero-subprocess built-in `delegation_notify` rules (`on_turn`, `on_group_settled`, `manual`), automatic output spilling, and cold-resume via `remoteSessionId`. ([#14](https://github.com/noegenesis-lab/harness/pull/14) by @fu050409)
<!-- semifold:release:end -->

<!-- semifold:release version=0.1.0 -->
## v0.1.0

### Bug Fixes

- [`bb23105`](https://github.com/noegenesis-lab/harness/commit/bb23105974007709c93c2877f916507d5acb4157): Harden core wakeup orchestration, atomic storage, and DSH/Pi/Antigravity host adapters: - Prevent 0ms infinite retry loops on dispatch failures by recording evaluation errors and advancing `nextRunAt`. - Preserve wakeup timestamps across `cooldownMs > 1h`, validate `limits`/`cron`/`once` schemas upfront, serialize `StreamSourceManager.sync` per stream, cap child-process stderr/stream line buffers, and commit `JsonFileWakeupRepository` state only after atomic rename. - Declare `storageDomain` in DSH Cordis `inject`, fix disposal races during async `storageDomain.open()`, deduplicate same-tick `turn/end` events, and handle startup rejections cleanly. - Track Pi `session_start`/`session_switch` events and prevent cross-session dispatch or unsupported `target.kind === 'new'` routing. - Fix Antigravity `Stop` hook `continuationActive` bypass and 12s IPC timeout with disconnect fallback, restrict MCP offline fallback strictly to IPC transport errors, add `agentapi` execution timeouts, merge idle `inject` items into followups, and use `${PLUGIN_ROOT}` in `mcp_config.json`. ([#4](https://github.com/noegenesis-lab/harness/pull/4) by @fu050409)

### Chores

- [`7397b92`](https://github.com/noegenesis-lab/harness/commit/7397b928b9f9d2a0d52ae50c6a0b356503f35e38): Add official Pi package manifest (`pi.extensions` and `pi-package` keyword) for one-line `pi install npm:@noegenesis/harness-pi`, standardize `author`/`engines`/`LICENSE` metadata across all packages, and configure Semifold CD for tokenless npm OIDC Trusted Publishing on Node 24 / npm 11.5.1+. ([#5](https://github.com/noegenesis-lab/harness/pull/5) by @fu050409)

### New Features

- [`58b2a17`](https://github.com/noegenesis-lab/harness/commit/58b2a17f1e8bd48644b07a0a2bb7c4bd38d973b5): Add @noegenesis/harness-agy for Google Antigravity (Sidecar daemon, Unix socket IPC, stdio MCP server, PreInvocation/Stop hooks, and agentapi dispatcher) and add MIT license metadata across all packages. ([#3](https://github.com/noegenesis-lab/harness/pull/3) by @fu050409)
- [`8623544`](https://github.com/noegenesis-lab/harness/commit/86235443c5caa086848e693b9e23f815e04262a4): Launch the multi-host Noegenesis Harness monorepo with @noegenesis/harness-core (rule engine, reusable scripts, managed NDJSON/line streams, atomic JSON repo), @noegenesis/harness-dsh (DeepSeek Harness plugin bundle), and @noegenesis/harness-pi (Pi Coding Agent extension). ([#2](https://github.com/noegenesis-lab/harness/pull/2) by @fu050409)
<!-- semifold:release:end -->
