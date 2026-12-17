# DSH 宿主真机联调待办

关联规范：[autonomous-wakeup.md](../specs/autonomous-wakeup.md) ｜ 架构：[ARCHITECTURE.md](../ARCHITECTURE.md) ｜ 实测记录：[dsh-host-api.md](../evidence/dsh-host-api.md)

- [ ] 在本机 DSH Desktop Profile 中通过 **Plugins > Add plugin**（或 `plugin_manager` `install_bundle`）安装 `@noegenesis/harness-dsh`（`packages/dsh`），确认插件行、中英文元数据、图标与全部 9 个 Agent 工具正常加载。
- [ ] 使用真实 `qq-cli event watch --continuous` 与 `himalaya` 脚本验证端到端链路（静默 `noop`/`stage` 零唤醒、条件触发 `followup` 唤醒、DSH 重启后规则与 `state` 持久化恢复）。
- [ ] 核验本机活跃 Profile 中 `sessionController` 的真实挂载与休眠 Session 恢复表现，并更新 [dsh-host-api.md](../evidence/dsh-host-api.md)。
