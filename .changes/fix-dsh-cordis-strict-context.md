---
"@noegenesis/harness-dsh": "patch:fix"
---

Fix strict Cordis context activation errors in `@noegenesis/harness-dsh`: avoid direct reads of un-injected `ctx.sessionController` (use `ctx.get('sessionController')` + reactive `ctx.inject(['sessionController'], ...)`), register `wakeup` via `ctx.provide('wakeup', service)` instead of direct property assignment, and await initialization inside `apply()`.
