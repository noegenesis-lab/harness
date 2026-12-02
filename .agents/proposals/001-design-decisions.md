# 提案 001：自主唤醒插件关键设计权衡

- **状态**：已采纳（全部 4 项已落盘至 [autonomous-wakeup.md](../specs/autonomous-wakeup.md)）
- **关联规范**：[autonomous-wakeup.md](../specs/autonomous-wakeup.md)
- **约束前提**：设计理念优先给 Agent 最大自由；同时保持外部平台绝不能绕过规则直接触发 Followup。

---

## 议题 1：可复用脚本的持久化作用域与路径自主权（已采纳）

- **结论**：采纳 **Agent 自主指定路径 + 缺省默认目录 + 轻量元数据注册表**。
- **理由**：将脚本路径权完全交给 Agent（项目目录、个人目录或任意路径），仅在省略路径时落盘到插件默认目录；`storageDomain` 仅存轻量别名索引（`id` → `path`/`command` + 元数据），兼顾 100% 自由度与跨会话复用。

---

## 议题 2：泛化通用外部通道形态（已采纳）

- **结论**：采纳 **拉取/自调度执行 + 通用托管流源（`ndjson`/`line`）+ `ingestContextEvent` 统一入口 + 可选 `batchWindowMs` 合批**；本地 HTTP 端点留作二期按需扩展。
- **理由**：以零平台专属代码的方式同时完整覆盖查询拉取型 CLI（如 `himalaya`、`gh`）、前台持续 NDJSON 流 CLI（如 `qq-cli event watch --continuous`、`lark-cli event consume`）及纯文本行流工具（如 `fswatch`、`tail -f`）。

---

## 议题 3：防失控护栏的默认严格度（已采纳）

- **结论**：采纳 **方案 B（仅设底线 + 其余全可选）**，已写入 [autonomous-wakeup.md](../specs/autonomous-wakeup.md)。
- **生效行为**：仅保留单次脚本超时兜底（默认 30s，规则可覆写）与人类全局暂停开关（Plugin Config `paused`）；`cooldownMs`、`maxWakeupsPerHour`、`ttlAt`、`maxConsecutiveErrors` 默认不限制，由 Agent 或用户按需配置。

---

## 议题 4：规则唤醒的目标 Session 范围（已采纳）

- **结论**：采纳 **方案 B（默认当前 Session + 支持显式路由与新建）**，已写入 [autonomous-wakeup.md](../specs/autonomous-wakeup.md)。
- **生效行为**：`target` 默认为创建该规则的当前 Session，同时支持显式指定其他已有 Session ID 或 `{ kind: 'new' }`。
