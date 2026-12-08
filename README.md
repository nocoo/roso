<h1 align="center">Rosō</h1>
<p align="center">AI 时代的本地个人会议智能基座（Monorepo：`apps/web` + `apps/macos`），支持实时转录、按需翻译、结构化时间线 Workspace 与多语言跨会议插件。</p>
<p align="center"><a href="docs/README.en.md">English</a></p>

## 这是什么

`roso` 是一款运行在个人电脑上的本地优先（Local-First）会议智能基座，采用 **`apps/macos`（macOS 原生双轨音频助手）与 `apps/web`（本地常驻 Node/SQLite Daemon + Vite/React 网页 + `roso` CLI）** 独立解耦的 Monorepo 架构：

- **非侵入常驻收音**：不接入任何会议软件内部 API，由 `apps/macos` 全局采集系统音频与麦克风双轨声音（支持耳机热插拔）；录制由 Daemon 后台托管，关掉网页也不中断。
- **SQLite 存储 + 用户目录落盘**：Web 设置页可视化管理配置并存入 `~/.roso/app.sqlite`（`.env` 仅作初始默认值）；会议状态、检索索引存入工作区 SQLite，同时将音频（`audio/`）、Markdown（`context.md`、`transcript.md`、`workspace.md`、`notes.md`）与插件产物落盘在用户文件夹。
- **只读阅读 + 划选写 Note 驱动 AI 修改**：用户开会与复盘专注阅读，选中任意文字或块写一句短 Note，即可指挥 AI 助手精准修订时间线结构、图表或线框图。
- **模型解耦与多语言跨会议插件**：抽象 `SttProvider` / `LlmProvider`（默认接入 Azure AI Foundry `MAI-Transcribe-2.5` 与本机 Magpie `group/workflow`）；支持 Node 与多语言（`stdio` JSON-RPC）插件在单场或跨多场会议上扩展功能（如生成 PPTX 并直接在界面预览）。

> 当前仓库处于 **System1 Monorepo 骨架与完整架构设计阶段**：已完成 `apps/web` 与 `apps/macos` 独立工程骨架及 12 槽位质量门禁；核心实时流水线、多语言插件宿主与自举回放评测按 `docs/01~04` 推进实施。

## 功能

- **已落地骨架能力**：
  - `apps/web`：本地 `WorkspaceVault` 目录与 SQLite FTS5 索引、`WorkspaceDocument` 到 `workspace.md` 结构化序列化、`SttProvider` / `LlmProvider` 抽象与 Mock、基于 `@nocoo/basalt` 的 MVVM 网页壳及 `roso` CLI。
  - `apps/macos`：独立 Go `1.27` 模块，提供带浏览器 `Origin` 白名单校验的 `/health` loopback 桥接及单元测试。
- **规划中核心能力（见架构文档 `01`–`04`）**：
  - `apps/macos` 基于 MyGo + Swift `ScreenCaptureKit` & `CoreAudio` 的双轨独立推流与麦克风热插拔切换。
  - Web 设置页管理配置、Azure AI Foundry `MAI-Transcribe-2.5` 实时分轨转录、默认关闭的按需翻译、Magpie `group/workflow` 周期性 Tool Call 梳理时间线 Workspace，以及用户划选文字写 Note 驱动 AI 局部修订。
  - 支持 Node ESM 与多语言 `stdio` JSON-RPC 的单会议 / 跨会议插件系统及自举音频回放评测闭环。

## 使用

```sh
# 1. 安装依赖并启用本地 Git 门禁
pnpm install --frozen-lockfile
pnpm run hooks:install

# 2. 分别启动本地 Daemon、开发网页与 macOS 助手（独立终端）
pnpm run daemon
pnpm run dev
pnpm run macos:dev

# 3. 使用 CLI 查询运行状态
pnpm run roso -- live
```

## 开发

需要 **Node.js >= 26**、**pnpm 12+** 与 **Go 1.27+**。初始环境变量种子见 `.env.example`（日常配置通过 Web 设置页完成，不提交真实 API Key）：

```sh
pnpm run check        # Biome 代码规范（0 warning）与 TypeScript 类型检查
pnpm run build        # 构建 apps/web Vite 前端生产产物到 apps/web/dist/
pnpm run macos:build  # 编译独立的 apps/macos Go 助手
```

## 测试

测试分层与质量门禁规则见 [AGENTS.md](AGENTS.md) 与 [03-quality-and-self-eval.md](docs/03-quality-and-self-eval.md)：

```sh
pnpm run test:unit         # L1 Web 单元测试（含覆盖率校验）
pnpm run macos:test        # L1 macOS Go 单元测试
pnpm run test:integration  # L3 集成测试（真实 Daemon + 临时 SQLite Vault + CLI）
pnpm run test:e2e          # L4 浏览器冒烟测试（需先运行 pnpm run build）
```

## 技术栈

- **Web 与 Daemon（`apps/web`）**：TypeScript 7、Vite 8、React 19、`@nocoo/basalt`、Node.js 26 原生 `node:sqlite`（FTS5）、`zod`、`ws`
- **默认接入模型**：Azure AI Foundry 无密钥双擎（`MAI-Transcribe-2-Streaming` 实时流 + `MAI-Transcribe-2.5` 高精快转与说话人分离，经 Entra ID / `az` 认证）、Magpie `group/workflow`（LLM）
- **macOS 助手（`apps/macos`）**：Go 1.27（规划通过 MyGo 接入 Swift `ScreenCaptureKit` & `CoreAudio`）
- **质量与工程化**：pnpm workspace、Biome、Node 原生测试与 `v8` 覆盖率、Playwright、System1 `base-ci` 12 槽位

## 文档

- [01 · 系统总体架构与领域设计](docs/01-architecture.md)
- [02 · 音频采集、MAI 实时转录与 AI Workspace 编排](docs/02-audio-and-ai-pipeline.md)
- [03 · 质量门禁、`base-ci` 槽位与自举评测体系](docs/03-quality-and-self-eval.md)
- [04 · 插件化基座、多语言运行时与跨会议协议](docs/04-plugin-system.md)
- [交互设计稿](docs/design/index.html)（单文件静态 HTML，源码 `docs/design/src`，`pnpm run design:build` 重新生成）
- [English Documentation](docs/README.en.md)
- [AGENTS.md](AGENTS.md) · [apps/macos/AGENTS.md](apps/macos/AGENTS.md) · [Retrospective.md](Retrospective.md)

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
