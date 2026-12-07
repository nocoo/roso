<h1 align="center">Rosō</h1>
<p align="center">AI 时代的本地个人会议管理系统，支持实时转录、按需翻译与结构化时间线 Workspace。</p>
<p align="center"><a href="docs/README.en.md">English</a></p>

## 这是什么

`roso` 是一款运行在个人电脑上的本地优先（Local-First）会议管理系统，采用「macOS 音频采集助手 + 本地 Node/SQLite Daemon + 本地网页界面」三层架构：

- **非侵入收音**：不接入任何会议软件内部 API，计划通过 macOS 系统音频与麦克风双轨采集。
- **目录主权**：所有会议音频（`audio/`）与 Markdown 产物（`context.md`、`transcript.md`、`workspace.md`、`notes.md`）直接存放在用户指定目录中，v1 统一输出标准 `.md`。
- **模型无关**：通过统一 `SttProvider` 与 `LlmProvider` 接口解耦语音转录与大模型能力。

> 当前仓库处于 **System1 工程骨架与架构设计阶段**：已完成 Daemon、Workspace Vault、Markdown 序列化、MVVM ViewModel 与 Basalt Web 骨架及 12 槽位质量门禁；macOS 双轨采集助手与自动回放评测流水线正按 `docs/` 规划推进。

## 功能

- **已落地骨架能力**：
  - 本地 `WorkspaceVault` 目录初始化与 `.roso/index.sqlite`（SQLite FTS5）索引存储。
  - `WorkspaceDocument` 到标准 `workspace.md` 的双向结构化序列化（支持段落、列表、清单、Mermaid 图表与线框图 DSL）。
  - 模型无关 `SttProvider` / `LlmProvider` 接口与离线测试 Mock 实现。
  - 基于 `@nocoo/basalt` 的 MVVM Web 壳与本地 Daemon（`/api/live`、`/api/meetings`）及 `roso` CLI。
- **规划中核心能力（见架构文档）**：
  - macOS MyGo 双轨采集（麦克风「我」+ 系统音频「对方」）。
  - 会中实时分轨转录、默认关闭的按需实时翻译、AI Tool Call 增量维护时间线 Workspace、Copilot 问答与人工重点标记。
  - 自举测试会议音频生成与回放评测闭环。

## 使用

```sh
# 1. 安装依赖并启用本地 Git 门禁
pnpm install --frozen-lockfile
pnpm run hooks:install

# 2. 启动本地 Daemon（终端 1）与开发网页（终端 2）
pnpm run daemon
pnpm run dev

# 3. 使用 CLI 查询运行状态
pnpm run roso -- live
```

## 开发

需要 **Node.js >= 26** 与 **pnpm 12+**。本地环境变量示例见 `.env.example`（不提交任何真实 API Key）：

```sh
pnpm run check        # Biome 代码规范（0 warning）与 TypeScript 类型检查
pnpm run build        # 构建 Vite 前端生产产物到 dist/
```

## 测试

测试分层与质量门禁规则见 [AGENTS.md](AGENTS.md) 与 [03-quality-and-self-eval.md](docs/03-quality-and-self-eval.md)：

```sh
pnpm run test:unit         # L1 单元测试（含覆盖率校验）
pnpm run test:integration  # L3 集成测试（真实 Daemon + 临时 SQLite Vault + CLI）
pnpm run test:e2e          # L4 浏览器冒烟测试（需先运行 pnpm run build）
```

## 技术栈

- **前端（MVVM）**：React 19、Vite 8、`@nocoo/basalt`、纯 TypeScript ViewModel 状态机
- **本地 Daemon 与存储**：Node.js 26、原生 `node:sqlite`（FTS5）、`zod`、`ws`、Markdown 文件目录
- **质量与工程化**：Biome、TypeScript、Node 原生测试与 `v8` 覆盖率、Playwright、System1 `base-ci` 12 槽位

## 文档

- [系统总体架构与领域设计](docs/01-architecture.md)
- [音频采集、实时转录与 AI Workspace 编排](docs/02-audio-and-ai-pipeline.md)
- [质量门禁、`base-ci` 槽位与自举评测体系](docs/03-quality-and-self-eval.md)
- [English Documentation](docs/README.en.md)
- [AGENTS.md](AGENTS.md) · [Retrospective.md](Retrospective.md)

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
