<p align="center">
  <img src="assets/brand/icon-rounded.png" alt="Rosō" width="128" height="128" />
</p>
<h1 align="center">Rosō</h1>
<p align="center">让每一场会议从焦虑变成期待 —— AI 时代的本地个人会议智能基座（<code>apps/web</code> + <code>apps/macos</code>）。</p>
<p align="center"><a href="docs/README.en.md">English</a></p>

## 为什么做 Rosō

很多人对开会本能地感到抗拒：会前临时补课、会中生怕漏掉重点而不敢分神、散会后还要面对漫长繁琐的整理工作。Rosō 的核心产品诉求很简单——**让你重新期待下一场会议**：

- **更充分的准备（Prepared）**：多天日历排期、会议系列上下文与结构化参会人背景提前就位，入场前已胸有成竹。
- **真正的现场感（Present）**：无感双轨收音、实时声纹分离与 AI 单写者时间线在后台运转，告别低头狂记，安心投入对话与思考。
- **走神的自由（Freedom to Drift）**：思绪飘走、切屏处理消息或短暂离席都无妨——时间轴密度轨、实时逐字稿与 Rosō AI 随时帮你一键接回现场。
- **告别会后整理重负（Zero Chore）**：结束录制即自动完成纪要精修、行动待办提取与文档/PPTX 交付，不必再被会后整理消耗精力。

## 这是什么

`roso` 是一款运行在个人电脑上的本地优先（Local-First）会议智能基座，采用 **`apps/macos`（macOS 原生双轨音频助手）与 `apps/web`（本地常驻 Node/SQLite Daemon + `@nocoo/basalt` / React 网页 + `roso` CLI）** 独立解耦的 Monorepo 架构：

- **非侵入常驻收音**：不接入任何会议软件内部 API，由 `apps/macos` 全局采集系统音频与麦克风双轨声音（支持默认输入设备热插拔与 `16 kHz` 重采样）；录制由 Daemon 后台托管，关掉网页也不中断。
- **双 SQLite 存储 + 用户目录落盘**：Web 设置页可视化管理配置并存入 `~/.roso/app.sqlite`（`0600` 权限，`.env` 仅作初始默认值）；会议状态与 FTS5 全文检索索引存入 `<Workspace>/.roso/roso.sqlite`，同时将音频（`audio/mic.wav`、`audio/remote.wav`）、Markdown（`context.md`、`transcript.md`、`workspace.md`、`notes.md`）与插件产物落盘在用户文件夹。
- **只读阅读 + 划选写 Note 驱动 AI 修改**：用户开会与复盘专注阅读，选中任意文字或点击块右上角批注按钮写一句短 Note，即可高优插队指挥 AI 助手通过 Tool Call 精准修订时间线结构、图表、线框图或修正热词。
- **双擎转录、本地音频智能与多语言插件**：支持 Gemini Transcribe 与经 Larky Gateway 鉴权转发的 Azure `MAI-Transcribe-2-Streaming` + `MAI-Transcribe-2.5`，搭配本机 Magpie `group/workflow`；本地离线批量 STT、Nemotron 实时说话人分离与 Audio-Jev 语调分析全部经本机 **Kiwy** 回环网关（`http://127.0.0.1:37070/v1`）按逻辑别名调用，仓内零 Python ML sidecar 或模型权重；支持 Node ESM 与 `stdio` JSON-RPC 2.0 单会/跨会插件。

## 功能

- **会前准备与会议库（`MeetingsView`）**：基于 `roso.sqlite` FTS5 跨会议检索、工作/生活场景过滤、前序关联会议（`parentMeetingId`）、双轨/纯麦收音切换及多选跨会议插件批处理。
- **会中实时工作台（`LiveView`）**：双轨独立 `IncrementalWavWriter` 边录边刷盘、实时转录与热词高亮、默认关闭的按需多语种翻译、共享前缀缓存的 AI 单写者时间线演进、划选批注插队修订与只读 Rosō AI 问答。
- **会后复盘与多语言插件（`ReviewView`）**：支持 HTTP `Range` 拖动的双轨音频回听与章节联动、`MAI-Transcribe-2.5` 远端说话人分离校准、终版 `notes.md` 精修、Python `stdio` `pptx-deck` 幻灯片在线预览与下载、Node `weekly-report` 跟进邮件生成。
- **可视化设置与自举评测（`SettingsView` & `scripts/`）**：Web 页面配置实时落盘 `app.sqlite` 并支持一键连接探活；内置离线确定性评测（`Eval L1–L5`）与真实历史双轨会议音频回放自举验证脚本。

## 使用

```sh
# 1. 安装依赖并启用本地 Git 门禁
bun install --frozen-lockfile --ignore-scripts
bun run hooks:install

# 2. 一键启动（日常低内存：单 Node 托管 Web + Daemon/MCP + macOS 音频桥）
bun run start

#    或开发热重载一键启动（Vite HMR + node --watch + macOS 音频桥）
bun run dev:all

#    也可按需分终端单启：bun run daemon / bun run dev / bun run macos:dev

# 3. 使用 CLI 查询运行状态与会议列表
bun run roso -- live
bun run roso -- meetings list
```

## 开发

需要 **Node.js >= 26**、**Bun 1.5+** 与 **Go 1.27+**（macOS 原生音频采集另需 Swift 6 / macOS 15+）。初始环境变量种子见 `.env.example`（日常配置通过 Web 设置页完成，Larky MAI 凭证默认自动读取 `~/.config/larky/keys/roso.env`，不提交真实凭证或网关域名）：

```sh
bun run check        # Bun 格式校验、Lint（0 warning）与类型检查
bun run build        # 构建 apps/web Vite 前端生产产物到 apps/web/dist/
bun run macos:build  # 编译独立的 apps/macos Go 音频桥
```

## 测试

测试分层、自举评测与质量门禁规则见 [AGENTS.md](AGENTS.md) 与 [03-quality-and-self-eval.md](docs/03-quality-and-self-eval.md)：

```sh
bun run test:unit                     # L1 Web 单元测试（>= 90% 行/函数覆盖率）
bun run macos:test                    # L1 macOS Go 单元测试
bun run test:integration              # L3 集成测试（真实 Daemon + 双 SQLite + Python/Node 插件 + CLI）
bun run test:e2e                      # L4 Desktop Chromium 全链路测试（需先运行 bun run build）
bun run eval:pipeline                 # 离线确定性流水线自评（Eval L1-L5）
bun run verify:replay -- --mock       # 端到端双轨音频回放自测（传入 --confirm-provider-usage 跑真实网关）
```

## 技术栈

- **Web 与 Daemon（`apps/web`）**：TypeScript 7、Vite 8、React 19、`@nocoo/basalt`、Tailwind CSS v4、Node.js 26 原生 `node:sqlite`（FTS5）、`zod`、`ws`
- **默认接入模型**：Gemini Transcribe / Larky Gateway MAI 双擎（`MAI-Transcribe-2-Streaming` 实时流 + `MAI-Transcribe-2.5` 高精快转与说话人分离）、Magpie `group/workflow`（LLM）、可选本机 **Kiwy** 网关（`stt/default` 离线校准、`diarization/default` 实时声纹分离、`audio-decision/default` 副语言分析）
- **macOS 音频助手（`apps/macos`）**：Go 1.27（纯标准库 RFC 6455 WebSocket 桥接与重采样）+ Swift 6 `ScreenCaptureKit` & `CoreAudio`
- **内置插件与工程质量**：Python 3 标准库 OOXML `.pptx` 插件、Node ESM 周报插件、Biome、Playwright、System1 `base-ci` 12 槽位

## 文档

- [01 · 系统总体架构与领域设计](docs/01-architecture.md)
- [02 · 音频采集、MAI 实时转录与 AI Workspace 编排](docs/02-audio-and-ai-pipeline.md)
- [03 · 质量门禁、`base-ci` 槽位与自举评测体系](docs/03-quality-and-self-eval.md)
- [04 · 插件化基座、多语言运行时与跨会议协议](docs/04-plugin-system.md)
- [05 · 开放会议平台、MCP 协议与全周期演进设计](docs/05-open-platform-and-mcp.md)
- [English Documentation](docs/README.en.md)
- [AGENTS.md](AGENTS.md) · [apps/macos/AGENTS.md](apps/macos/AGENTS.md) · [Retrospective.md](Retrospective.md)

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
