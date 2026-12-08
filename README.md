<h1 align="center">Rosō</h1>
<p align="center">AI 时代的本地个人会议管理系统（Monorepo：`apps/web` + `apps/macos`），支持实时转录、按需翻译与结构化时间线 Workspace。</p>
<p align="center"><a href="docs/README.en.md">English</a></p>

## 这是什么

`roso` 是一款运行在个人电脑上的本地优先（Local-First）会议管理系统，采用 **`apps/macos`（macOS 原生音频助手）与 `apps/web`（本地 Node/SQLite Daemon + Vite/React 网页 + `roso` CLI）** 独立解耦的 Monorepo 架构：

- **非侵入收音**：不接入任何会议软件内部 API，由独立 `apps/macos` 通过系统音频与麦克风双轨采集。
- **目录主权**：所有会议音频（`audio/`）与 Markdown 产物（`context.md`、`transcript.md`、`workspace.md`、`notes.md`）直接存放在用户指定目录中，v1 统一输出标准 `.md`。
- **模型无关与插件化基座**：通过统一 `SttProvider` 与 `LlmProvider` 接口解耦语音转录与大模型能力；基于标准化会前/会中/会后数据流与声明式 UI 槽位，支持轻松扩展插件（如会后自动生成 PPTX 演示文稿）。

> 当前仓库处于 **System1 Monorepo 骨架与架构设计阶段**：已完成 `apps/web`（Daemon、Workspace Vault、Markdown 序列化、MVVM ViewModel 与 Basalt Web 壳）、`apps/macos`（独立 Go 模块与 loopback `/health` 桥接单测）及 12 槽位质量门禁；双轨 `ScreenCaptureKit` 采集与自举回放评测流水线正按 `docs/` 规划推进。

## 功能

- **已落地骨架能力**：
  - `apps/web`：本地 `WorkspaceVault` 目录初始化与 `.roso/index.sqlite`（SQLite FTS5）索引、`WorkspaceDocument` 到 `workspace.md` 序列化、模型无关 `SttProvider` / `LlmProvider` 接口与 Mock 实现、基于 `@nocoo/basalt` 的 MVVM 网页壳及 `roso` CLI。
  - `apps/macos`：独立 Go `1.27` 模块，提供带浏览器 `Origin` 白名单校验的 `/health` loopback 桥接及单元测试。
- **规划中核心能力（见架构文档）**：
  - `apps/macos` 基于 MyGo + Swift `ScreenCaptureKit` 的双轨独立推流（麦克风「我」+ 系统音频「对方」）。
  - 会中实时分轨转录、默认关闭的按需实时翻译、AI Tool Call 增量维护时间线 Workspace、Copilot 问答与人工重点标记。
  - 自举测试会议音频生成与回放评测闭环。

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

需要 **Node.js >= 26**、**pnpm 12+** 与 **Go 1.27+**。本地环境变量示例见 `.env.example`（不提交任何真实 API Key）：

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
- **macOS 助手（`apps/macos`）**：Go 1.27（规划通过 MyGo 接入 Swift `ScreenCaptureKit` & `CoreAudio`）
- **质量与工程化**：pnpm workspace、Biome、Node 原生测试与 `v8` 覆盖率、Playwright、System1 `base-ci` 12 槽位

## 文档

- [系统总体架构与领域设计](docs/01-architecture.md)
- [音频采集、实时转录与 AI Workspace 编排](docs/02-audio-and-ai-pipeline.md)
- [质量门禁、`base-ci` 槽位与自举评测体系](docs/03-quality-and-self-eval.md)
- [插件化基座、生命周期数据流与结果呈现协议](docs/04-plugin-system.md)
- [English Documentation](docs/README.en.md)
- [AGENTS.md](AGENTS.md) · [apps/macos/AGENTS.md](apps/macos/AGENTS.md) · [Retrospective.md](Retrospective.md)

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
