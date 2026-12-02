# MVP 脚手架与闭环落地待办

关联规范：[.agents/specs/autonomous-wakeup.md](../specs/autonomous-wakeup.md) ｜ 架构：[.agents/ARCHITECTURE.md](../ARCHITECTURE.md) ｜ 提案（已采纳）：[.agents/proposals/001-design-decisions.md](../proposals/001-design-decisions.md)

## 已完成

- [x] 定案全部 4 项设计权衡并回写至规范（[001-design-decisions.md](../proposals/001-design-decisions.md)）。
- [x] 初始化仓库工程脚手架与 DSH Bundle 清单（`package.json`、`tsconfig.json`、`biome.json`、`vitest.config.ts`、`cordis.patch.yml`、`locale/{en,zh}.json`、`icon.svg`）。
- [x] 实现 `domain/` 纯模块及单元测试。
- [x] 实现 `services/` 编排层、通用 Managed Stream Source 与 `WakeupService` 集成测试。
- [x] 实现 `adapters/` 宿主接入层（Cordis 插件、`ctx.storageDomain`、`sessionController`、子进程脚本与流源运行器、6 个 Agent Tools）并通过 `biome`、`tsrs`、`vitest` 与 `tsc` 全量校验。

## 下一步（真机联调）

- [ ] 在本机 DSH Desktop Profile 中通过 **Plugins > Add plugin**（或 `plugin_manager` `install_bundle`）安装本仓库目录，确认插件行、中英文元数据、图标与 6 个 Agent 工具正常加载。
- [ ] 使用真实 `qq-cli event watch --continuous` 与 `himalaya` 脚本验证端到端链路（静默 `noop`/`stage` 零唤醒、条件触发 `followup` 唤醒、DSH 重启后规则与 `state` 持久化恢复）。
- [ ] 核验本机活跃 Profile 中 `sessionController` 的真实挂载与休眠 Session 恢复表现，并更新 [.agents/evidence/dsh-host-api.md](../evidence/dsh-host-api.md)。
