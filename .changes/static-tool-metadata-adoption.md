---
"@noegenesis/harness-agy": "patch:refactor"
"@noegenesis/harness-pi": "patch:refactor"
---

Switch MCP server and Pi extension tool registration to static `harnessToolMetadata` from `@noegenesis/harness-core`, removing dummy `null as unknown as WakeupService` casts.
