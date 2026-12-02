# 架构与技术栈

## 技术栈选型

以下选型依据工程默认规范与 DSH 宿主运行时约束确定：

| 层次 | 选型 | 驱动需求与取舍原因 |
| --- | --- | --- |
| 插件语言与运行时 | **TypeScript + Node.js (ESM)** | DSH Host 基于 TypeScript / Node.js（Electron 运行时 + Cordis 插件框架），Host Bundle 需以 ESM 形式被 DSH Loader 直接加载并与 `@deepseek-ai/dsh-*` 强类型交互；核心工作是轻量调度、状态编排与子进程拉起，无 CPU 密集瓶颈，引入 Rust / `napi-rs` 会增加跨平台 Electron ABI 与安装构建审批成本，收益远低于开销。 |
| 包管理 | **pnpm** | 与 DSH 插件打包/安装链路及前端工程约定保持一致。 |
| 代码规范与格式化 | **Biome** | 单工具同时负责 lint 与 format，配置统一；采用 2 空格缩进、单引号，`.ts`/`.tsx` 文件名使用 `kebab-case`。 |
| 类型检查与构建 | **`tsrs`（类型检查）+ `tsc`（或 `tsrs` 构建输出）** | 类型检查采用实验性的 `tsrs`（Oxc 生态的 Rust 移植版 TypeScript 类型检查器，`tsrs --noEmit -p tsconfig.json`）以获得极致检查速度；`strict: true` 编译输出纯 ESM `.js` + `.d.ts`，保证 DSH Desktop / CLI 零运行时转译即可加载（如 `tsrs` 产物与 DSH 存在边缘兼容差异，构建 emit 可回退 `tsc`，类型检查继续由 `tsrs` 承担）。 |
| 单元测试 | **Vitest** | 原生支持 TS + ESM，适合对 `domain/` 纯逻辑与存储适配做快速回归验证。 |
| 结构化运行态持久化 | **DSH `ctx.storageDomain`**（`@deepseek-ai/dsh-storage-domain`） | DSH 官方持久化方案，Zod Schema 校验、内存同步读、写入即落盘 SQLite/JSON、原生跟随插件卸载与热重载；无需在 DSH 插件内额外引入独立数据库引擎（如未来抽离为脱离 DSH 的独立本地守护进程，再优先评估嵌入式 Turso Database）。 |
| 可复用脚本资产持久化 | **本地文件系统（透明文件）** | 脚本源码以普通文件落盘，Agent 可直接用常规读写、编辑与 Shell 工具编写、复用、组合与调试，不锁死在黑盒数据库里。 |
| 规则脚本执行器 | **通用子进程运行器** | 规则脚本需要自由调用 `qq-cli` 等本地基建 CLI 或任意工具，且不限定脚本语言（JS/TS/Python/Shell/可执行文件）。JS/TS 默认复用当前 Node/Electron 运行时（`ELECTRON_RUN_AS_NODE=1`）执行，避免额外环境依赖。 |
| Web 管理 UI（后续阶段） | **React + TypeScript（DSH Client Slots）** | 一期先交付 Host 插件与 Agent 工具面；后续按需通过 DSH Client Slot 扩展，使用宿主 `--dsw-alias-*` 主题 token，禁止 iframe。 |

## 模块边界与依赖方向

依赖严格单向流动：`adapters/` → `services/` → `domain/`。

```text
adapters/ (DSH Cordis 入口、Tools、storageDomain、Session 唤醒、子进程执行、可选本地 Ingress)
    │
    ▼
services/ (脚本库管理、规则生命周期、调度器、上下文暂存与合并、Followup 派发编排)
    │
    ▼
domain/   (纯类型与业务判定：规则状态转换、脚本契约解析、触发/合并/预算计算)
```

- **`domain/`（纯业务逻辑）**：
  - 定义领域模型（请求/响应、运行态记录、存储记录彼此分离，允许独立演进）与纯判定函数（脚本 stdout 契约解析、上下文合并裁剪、下次运行时间计算、可选护栏校验）。
  - **可完全脱离 DSH 宿主与文件系统独立单测**。
- **`services/`（用例编排）**：
  - 编排脚本读写、规则 CRUD、Dry-run 试跑、定时与事件驱动触发、防重入执行槽位、上下文暂存与 Followup 组装；通过抽象端口（Port 接口）访问存储、脚本执行器与 Session 派发器。
- **`adapters/`（宿主与外部边界）**：
  - `cordis` 插件入口：注册 Host 服务、暴露 Agent Tools、监听 DSH 生命周期事件（如 `turn/end`）并用 `ctx.effect()` 归属清理。
  - `storage-domain` 适配：声明 `defineDomain`（Zod Schema）并完成记录编解码。
  - `session-dispatcher` 适配：封装 `agent.inject()`、`agent.followup()`、`agent.steer()` 以及通过 `sessionController.resolveAgent()` 唤醒已卸载 Session。
  - `process-runner` 适配：通过受控子进程执行任意脚本并返回结构化结果。

## 代码禁区

1. **禁止外部通道直连唤醒**：任何外部事件/平台适配代码都不得直接调用 `agent.followup()` 或 `agent.steer()`，只能写入上下文或触发规则评估服务。
2. **禁止污染 Session log**：禁止通过 `Session.append()` 写入未注册的自定义事件类型（会导致 Session 无法重开，详见 [.agents/evidence/dsh-host-api.md](evidence/dsh-host-api.md)）。
3. **禁止 `domain/` 产生外部耦合**：`domain/` 禁止导入 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-*` 运行时、`node:fs` 或 `node:child_process`。
4. **禁止轮询 Agent 状态**：等待执行槽位释放必须订阅 DSH durable 事件（如 `turn/end`），不轮询 `agent/status`。
