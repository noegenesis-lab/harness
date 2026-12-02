# DSH 宿主 API 核对记录

本文件记录从本机 DeepSeek Harness 安装包源码中实测核对的宿主接口与约束（离线单测无法覆盖的上游事实）。

## 核对环境与来源

- **宿主版本**：`@deepseek-ai/dsh-desktop-runtime` `0.2.2-rc.5`（macOS Desktop 安装包 `app.asar`）
- **查证方式**：使用 DSH 自带 Electron 以 `ELECTRON_RUN_AS_NODE=1` 读取 `app.asar` 内建文档与包源码（不解压安装包）
- **核对包与文档**：
  - `@deepseek-ai/dsh-agent-preset/skills/dsh-doc`（`SKILL.md`、`references/plugin-development.md`、`references/host-plugin.md`、`references/practices.md`、`references/tool-design.md`、`references/packages.md`）
  - `@deepseek-ai/dsh-agent`（`README.md`、`src/index.ts`、`src/types.ts`、`src/runtime-types.ts`）
  - `@deepseek-ai/dsh-schedule`（`README.md`、`src/index.ts`、`src/runtime.ts`）
  - `@deepseek-ai/dsh-storage-domain`（`README.md`、`src/index.ts`）

## 已核实事实

### 1. Agent 注入与唤醒原语（`@deepseek-ai/dsh-agent`）

- `agent.inject(message)`：等价于 `send(message, 'next-step', false)`。
  - 将上下文写入 Session 日志（`agent/inbox/spliced`，`target: 'next-step'`），**不唤醒 driver**。
  - 运行中在下一 step 边界消费；idle 时停留在 inbox 等待后续唤醒。
  - **重要边界**：`agent.cancel()`（未传 `keepInbox: true` 时）或 disposal 可能丢弃尚未消费的 `next-step` 项；因此高价值待注入上下文不应只依赖 idle 期间反复调 `agent.inject()`，应由插件持久化暂存并在真正唤醒时统一组装。
- `agent.followup(message)`：往 `next-turn` 入队并**唤醒 driver**，作为独立新 turn 执行。
- `agent.steer(message)`：往 `next-step` 入队并**唤醒 driver**（idle 时开新 turn，运行中在下一 step 边界介入）。
- `createUserMessage({ content, source })` 来自 `@deepseek-ai/dsh-llm`，用于构造标准 `UserMessage`。

### 2. 唤醒已卸载 Session 的官方模式（`@deepseek-ai/dsh-schedule`）

- 核心服务注入：`static inject = ['agents', 'sessions', 'storageDomain', 'sessionPersistence']`。
- 对可能已从内存卸载的历史 Session，通过可选注入 `ctx.inject(['sessionController'], ...)` 调用 `sessionController.resolveAgent(sessionId)` 恢复目标 Agent 后再投递 `followup`。
- 防止重复叠发：`dsh-schedule` 在运行时维护每条任务的执行槽位（`executing`），在目标 Session 回归 idle 前不重复投递同一轮。

### 3. 插件持久化与 Session log 约束（`@deepseek-ai/dsh-storage-domain` & `practices.md`）

- **禁止通过 `Session.append()` 写未注册的自定义事件类型**：否则重新打开 Session 时读取器会因缺少 `ignorable: true` 而拒绝加载。
- 宿主侧持久化应通过 `defineDomain`（Zod Schema）声明并在 `ctx.storageDomain.open(spec)` 打开：内存同步读取、写入串行化且落盘后才 resolve、支持 `domain/changed` 事件，卸载时通过 `ctx.effect` 调用 `domain.close()` 清理。
- 监听任务收敛应订阅 durable 事件（如 `turn/end`、`assistant/message`、`tool/result`），禁止轮询 `agent/status`。

### 4. Host Bundle 规范（`references/host-plugin.md`）

- Bundle `package.json` 需声明 `"type": "module"`、`dsh.bundle.patch`（指向 `./cordis.patch.yml`）、`exports`（含主入口、`./locale/*.json`、`./icon`）与 `files`。
- Host 插件导出形态二选一（不可混用）：`export function apply(ctx, config)`（配可选 `export const inject`、`export const Config`）或默认导出 `Service` 类。
- 安装前需补齐多语言 `meta.title` / `meta.description`（至少 `locale/en.json`、`locale/zh.json`）与合法图标（SVG/PNG/JPEG/WebP，≤ 256 KiB）。
- 通过 DSH 的 `plugin_manager`（`action: install_bundle`）或 UI **Plugins > Add plugin** 安装，禁止手动改写 `$DSH_PROFILE_DIR` 下的 `package.json` 或 `cordis.patch.yml`。

## 适用条件与重验时机

- 上述签名与服务名适用于 `@deepseek-ai/dsh-desktop-runtime 0.2.2-rc.5`；尚未通过 live `cordis_inspect_query` 验证当前用户活跃 profile 挂载的实际服务实例（如 `sessionController` 是否启用）。
- 升级 DSH 版本、切换非 Desktop profile（如 headless / ACP）或首次执行真实 `install_bundle` 联调时，需重验 `sessionController` 与 `ctx.storageDomain` 的实际可用性。
