---
"@noegenesis/harness-agy": "patch:fix"
---

Add `version` and `logo` (`assets/logo.svg`) to `packages/agy/plugin.json` and include `assets/` in the published package so `agy plugin validate --strict` passes with zero warnings.
