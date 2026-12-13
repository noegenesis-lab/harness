# Changelog

<!-- semifold:release version=0.2.1 -->
## v0.2.1

### Refactors

- [`384efdc`](https://github.com/noegenesis-lab/harness/commit/384efdc5259e3b1ffeb4f069c99913208da02c57): Switch MCP server and Pi extension tool registration to static `harnessToolMetadata` from `@noegenesis/harness-core`, removing dummy `null as unknown as WakeupService` casts.
<!-- semifold:release:end -->

<!-- semifold:release version=0.2.0 -->
## v0.2.0

### New Features

- [`5bc01e7`](https://github.com/noegenesis-lab/harness/commit/5bc01e7f70c95cfeec6e672975f10d0d29dfe588): Add persistent, multi-turn cross-harness subagent delegation (`delegate_spawn`, `delegate_send`, `delegate_manage`) across DSH, Pi, and Antigravity with built-in bidirectional stdio drivers (`pi --mode rpc`, `agy acp --stdio`, `dsh --profile headless --patch <noema-dsh-rpc>`, and `custom` `jsonl`/`oneshot`), zero-subprocess built-in `delegation_notify` rules (`on_turn`, `on_group_settled`, `manual`), automatic output spilling, and cold-resume via `remoteSessionId`. ([#14](https://github.com/noegenesis-lab/harness/pull/14) by @fu050409)
<!-- semifold:release:end -->

<!-- semifold:release version=0.1.3 -->
## v0.1.3

### Bug Fixes

- [`2cb02c4`](https://github.com/noegenesis-lab/harness/commit/2cb02c4af4f558bdddc258275080b4ebee08d671): Auto-resolve `agentapi` binary across Antigravity install directories, add actionable diagnostics when `ANTIGRAVITY_LS_ADDRESS` is unavailable, track the active conversation ID from Hooks for default MCP rule targeting, respect `USER_CANCELED` stop hooks, and document the Antigravity App vs `agy` CLI capability matrix. ([#12](https://github.com/noegenesis-lab/harness/pull/12) by @fu050409)
<!-- semifold:release:end -->

<!-- semifold:release version=0.1.2 -->
## v0.1.2

### New Features

- [`9352d01`](https://github.com/noegenesis-lab/harness/commit/9352d0197cbe5d1a020b7bd35d63539371adb25a): Automatically start an embedded wakeup daemon (`WakeupService` + `wakeup.sock`) inside the MCP server when no external Antigravity Sidecar is running—enabling timers, managed CLI streams, `PreInvocation`/`Stop` hooks, and `agentapi` wakeups out of the box in `agy` CLI—and update `README*.md` to match the official per-sidecar `config.json` schema. ([#10](https://github.com/noegenesis-lab/harness/pull/10) by @fu050409)
<!-- semifold:release:end -->

<!-- semifold:release version=0.1.1 -->
## v0.1.1

### Bug Fixes

- [`16fdb64`](https://github.com/noegenesis-lab/harness/commit/16fdb6444e348a7a6cea5255a8e1361d8ef64ad5): Add `version` and `logo` (`assets/logo.svg`) to `packages/agy/plugin.json` and include `assets/` in the published package so `agy plugin validate --strict` passes with zero warnings. ([#8](https://github.com/noegenesis-lab/harness/pull/8) by @fu050409)
<!-- semifold:release:end -->

<!-- semifold:release version=0.1.0 -->
## v0.1.0

### Bug Fixes

- [`bb23105`](https://github.com/noegenesis-lab/harness/commit/bb23105974007709c93c2877f916507d5acb4157): Harden core wakeup orchestration, atomic storage, and DSH/Pi/Antigravity host adapters: - Prevent 0ms infinite retry loops on dispatch failures by recording evaluation errors and advancing `nextRunAt`. - Preserve wakeup timestamps across `cooldownMs > 1h`, validate `limits`/`cron`/`once` schemas upfront, serialize `StreamSourceManager.sync` per stream, cap child-process stderr/stream line buffers, and commit `JsonFileWakeupRepository` state only after atomic rename. - Declare `storageDomain` in DSH Cordis `inject`, fix disposal races during async `storageDomain.open()`, deduplicate same-tick `turn/end` events, and handle startup rejections cleanly. - Track Pi `session_start`/`session_switch` events and prevent cross-session dispatch or unsupported `target.kind === 'new'` routing. - Fix Antigravity `Stop` hook `continuationActive` bypass and 12s IPC timeout with disconnect fallback, restrict MCP offline fallback strictly to IPC transport errors, add `agentapi` execution timeouts, merge idle `inject` items into followups, and use `${PLUGIN_ROOT}` in `mcp_config.json`. ([#4](https://github.com/noegenesis-lab/harness/pull/4) by @fu050409)

### Chores

- [`7397b92`](https://github.com/noegenesis-lab/harness/commit/7397b928b9f9d2a0d52ae50c6a0b356503f35e38): Add official Pi package manifest (`pi.extensions` and `pi-package` keyword) for one-line `pi install npm:@noegenesis/harness-pi`, standardize `author`/`engines`/`LICENSE` metadata across all packages, and configure Semifold CD for tokenless npm OIDC Trusted Publishing on Node 24 / npm 11.5.1+. ([#5](https://github.com/noegenesis-lab/harness/pull/5) by @fu050409)

### New Features

- [`58b2a17`](https://github.com/noegenesis-lab/harness/commit/58b2a17f1e8bd48644b07a0a2bb7c4bd38d973b5): Add @noegenesis/harness-agy for Google Antigravity (Sidecar daemon, Unix socket IPC, stdio MCP server, PreInvocation/Stop hooks, and agentapi dispatcher) and add MIT license metadata across all packages. ([#3](https://github.com/noegenesis-lab/harness/pull/3) by @fu050409)
<!-- semifold:release:end -->
