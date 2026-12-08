# 01 · Rosō 总体架构与领域设计

> 本文档定义 `roso` 的产品定位、系统总体拓扑、MVVM 分层架构、模型无关抽象、用户工作区（Workspace Vault）数据模型与会前/会中/会后核心流程。配套细则见 [02-audio-and-ai-pipeline.md](./02-audio-and-ai-pipeline.md)、[03-quality-and-self-eval.md](./03-quality-and-self-eval.md) 与 [04-plugin-system.md](./04-plugin-system.md)。

---

## 1. 产品定位与设计原则

`roso` 是一个面向 AI 时代的**个人本地会议管理系统**。每个用户在自己的 Mac 上启动并独占使用，覆盖工作（技术评审、1v1、周会、跨语言沟通、客户交流）与生活（问诊、家庭决策、学习讲座、线下对话）等全部会议场景。

### 核心设计原则

1. **非侵入式采集**：不与 Zoom、Teams、飞书、腾讯会议、微信语音等任何会议软件耦合或注入插件；直接通过 macOS 系统音频与麦克风接口采集声音。
2. **本地网页启动与运行**：参考 `mico` 架构，采用「macOS 音频助手 + 本地 Node Daemon + 本地浏览器 Web UI」三层架构，打开网页即可开会。
3. **会中为核心，结构化共创**：打开 `roso` 即进入实时转录、按需实时翻译、周期总结、随时问答、人工标记，以及**AI 驱动的实时结构化 Workspace 时间线**。
4. **模型完全解耦**：STT（语音转文字）与 LLM（翻译、周期整理、Workspace Tool Call、Copilot、会后成稿）均通过抽象接口接入，支持任意云端或本机模型。
5. **目录主权与 Markdown 一等公民**：所有会议音频、逐字稿、结构化 Workspace 与纪要均保存在用户指定的本地目录中；v1 统一输出标准 `.md` 文件，后续再拓展外部格式导出。
6. **MVVM 严格分离与自举完善**：前端逻辑与视图彻底解耦，并内置测试会议生成与回放评测闭环，实现自我测试与持续调优。
7. **智能基座与天然插件化**：`roso` 作为本地会议智能基座，通过标准化生命周期数据流、受控权限宿主与声明式 UI 槽位原生支持会前/会中/会后插件扩展（见 [04-plugin-system.md](./04-plugin-system.md)）。

---

## 2. 系统总体拓扑

```mermaid
flowchart LR
    subgraph OS["macOS 系统与外部会议软件"]
        MeetingApp["Zoom / Teams / 飞书 / 浏览器 / 线下麦"]
        SCK["ScreenCaptureKit + CoreAudio"]
    end

    subgraph Helper["macOS Audio Helper (apps/macos, MyGo + Swift)"]
        AudioCap["双轨音频采集 (Mic + System)"]
        Bridge["Loopback HTTP/WS Bridge (127.0.0.1)"]
    end

    subgraph Daemon["本地 Daemon (apps/web/src/server, Node.js)"]
        Vault["Workspace Vault (Audio + .md + Artifacts + SQLite)"]
        Orchestrator["会中实时编排器 (转录 / 翻译 / Workspace / Copilot)"]
        Providers["Provider 抽象层 (SttProvider / LlmProvider)"]
        PluginHost["Plugin Host (pre/live/post 钩子与权限裁剪)"]
    end

    subgraph Web["本地 Web UI (apps/web/src/web, React + Vite + @nocoo/basalt)"]
        VM["ViewModels (纯 TS 状态机与 Hooks)"]
        View["Views (纯展示 .tsx 组件 + 声明式插件槽位)"]
    end

    MeetingApp --> SCK --> AudioCap --> Bridge
    Bridge -->|"WS PCM 双轨流"| Orchestrator
    Orchestrator <-->|"HTTP / WS 实时状态推送"| VM
    VM <--> View
    Orchestrator <--> Vault
    Orchestrator <--> Providers
    Orchestrator <-->|"Lifecycle Events"| PluginHost
    PluginHost -->|"artifacts/<plugin-id>/"| Vault
    PluginHost -->|"PluginResult / 进度"| VM
    PluginHost -.->|"复用模型路由"| Providers
```

### 进程与访问入口约定

| 组件             | 技术栈                                                      | 职责边界                                                                                                                        | 本地入口约定                                         |
| ---------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **macOS Helper** | `apps/macos`（Go + Swift `ScreenCaptureKit` / `CoreAudio`） | 菜单栏常驻、TCC 权限引导、采集双轨 PCM、向本机推流                                                                              | Loopback HTTP/WS（默认端口可配置，避开 `mico` 端口） |
| **本地 Daemon**  | `apps/web`（Node.js + TS + `node:sqlite` + `ws`）           | 音频持久化、STT/LLM 路由、周期性 AI 编排、Vault 读写、FTS5 检索                                                                 | Loopback HTTP/WS API；同时提供 `roso` CLI 入口       |
| **本地 Web UI**  | `apps/web`（React 19 + Vite + `@nocoo/basalt`）             | 用户交互界面，由浏览器通过 Caddy 本地 HTTPS 域名打开（如 `https://roso.dev.hexly.ai`，具体端口在 `system0-machine-caddy` 登记） | 浏览器直接访问                                       |

> 注：与 `mico` 一致，自动化测试必须使用 `mkdtempSync` 临时工作区与随机端口 `0`，严禁读写用户日常 Workspace 目录或日常运行端口。

---

## 3. MVVM 严格分层规范

`roso` 在源码组织上强制执行 **Model – ViewModel – View** 三层隔离，保证核心状态逻辑 100% 脱离浏览器 DOM 运行和单测：

| 层级          | 目录归属                                                  | 职责与硬性约束                                                                                                                                                                                                                                                                                      | 测试归属                                                        |
| ------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| **Model**     | `apps/web/src/shared/`、`apps/web/src/server/`            | 领域实体与校验 Schema（`zod`）、SQLite 索引库、Vault 文件读写、STT/LLM Provider 实现、AI 编排引擎。禁止引入任何 React / 浏览器 DOM API。                                                                                                                                                            | `L1 Unit` + `L3 Integration`                                    |
| **ViewModel** | `apps/web/src/web/viewmodels/`                            | 封装全部前端状态、异步流合并与交互动作：<br>1. 纯 TypeScript 状态内核（`*.state.ts` / `*.store.ts`）：管理实时字幕并轨、临时/定稿替换、Workspace 时间线增量 patch 应用、周期任务状态、连接断流状态。<br>2. 薄 React Hook 适配层（`use*ViewModel.ts`）：仅做状态订阅与回调绑定，不包含复杂条件分支。 | `L1 Unit`（无 DOM 直接验证状态机与合并逻辑，计入 90/85 覆盖率） |
| **View**      | `apps/web/src/web/views/`、`apps/web/src/web/components/` | 纯展示型 `.tsx` 组件，基于 `@nocoo/basalt` Design Token 与控件构建。只读取 ViewModel 输出的状态并派发声明式事件，**禁止在 `.tsx` 中直接发起 `fetch` / `WebSocket` 或操作持久化逻辑**。                                                                                                              | `L4 E2E`（Playwright Desktop Chromium 核心旅程冒烟）            |

### 前端核心 ViewModel 划分

1. `useWorkspaceVaultViewModel`：管理工作区选择/初始化、历史会议列表、FTS5 全文检索、全局设置（模型配置、默认翻译策略、热词表）。
2. `useMeetingSessionViewModel`：管理单场会议从「会前准备 → 会中录制/转录/重连 → 会后停录收尾」的完整生命周期状态机。
3. `useTranscriptStreamViewModel`：处理分轨（`me` / `remote`）实时 interim 与 committed 片段合并、说话人名称映射、按需译文挂接、人工重点标记与音文时间戳定位。
4. `useLiveWorkspaceViewModel`：维护右侧核心 **实时结构化 Workspace**（全局总览卡 + 时间线节点树），应用 Daemon 下发的 AI Tool Call 增量 patch，并管理用户手改锁定（Lock）与行内编辑。
5. `useCopilotViewModel`：管理会中随问随答上下文、流式回答与“一键写入 Workspace 节点”动作。
6. `usePluginViewModel`：发现各阶段（会前/会中/会后）可用插件命令、提交 `PluginJob`、接收 WS 进度，并将声明式结果交给 Basalt 结果渲染器。

---

## 4. 模型无关抽象层（Model-Agnostic Providers）

`roso` 不绑定任何模型厂商，所有 AI 能力在 `apps/web/src/server/providers.ts` 下通过最小接口契约解耦：

### 4.1 `SttProvider`（语音转文字接口）

- **流式能力（`createStreamSession`）**：接收双轨或单轨 `16kHz Int16LE PCM` 音频帧，输出标准事件流（`interim`、`final`、`error`、`closed`）。
- **离线重转能力（`transcribeFile`）**：接收本地 `.wav` 文件与热词提示，用于会后高精度重转或评测。
- **能力声明（`SttCapabilities`）**：
  - `supportsStreaming: boolean`
  - `supportsDiarization: boolean`（是否原生支持单轨内多说话人区分）
  - `supportsHotwords: boolean`
  - `supportedLanguages: string[]`
- **默认适配路线**：通过统一协议适配 OpenAI/Azure Realtime Transcription、Deepgram、兼容 WebSocket/HTTP 流式服务、本地推理端点（如 Whisper / MLX / SenseVoice 本地服务），以及测试专用 `MockSttProvider`。

### 4.2 `LlmProvider`（大语言模型接口）

- **文本流式生成（`streamText`）**：用于实时按需翻译、会中 Copilot 问答。
- **结构化工具调用（`generateWithTools`）**：用于周期性整理 **Live Workspace**（通过标准 Tool Call 增改节点与图表）及会后生成 `notes.md`。
- **任务角色路由（Model Routing Profiles）**：允许用户按场景分别指定模型：
  - `translator`：低延迟、高性价比快模型（仅在开启翻译时调用）
  - `workspaceOrganizer`：强结构化与 Tool Call 稳定模型（驱动周期性 Workspace 更新）
  - `copilot` / `summarizer`：高推理模型（会中深度问答与会后成稿）
  - 测试专用 `MockLlmProvider`（完全离线、确定性返回）。

---

## 5. 用户目录（Workspace Vault）与 Markdown 存储模型

用户首次启动时指定一个本地目录作为个人会议空间（例如 `~/Documents/Roso`）。**文件目录即一等真相源**，任何 Markdown 工具（Obsidian、VS Code）或外部 AI Agent 均可直接读取：

```text
<UserWorkspaceRoot>/
├── .roso/
│   ├── index.sqlite          # FTS5 全文检索索引、会议状态缓存、本地索引（可从目录重建）
│   └── config.json           # 非敏感偏好（默认场景、翻译开关、模型路由配置引用）
├── glossary.md               # 全局个人术语与人名热词表
├── profiles/                 # 场景预设模板（技术评审 / 1v1 / 周会 / 医疗问诊 / 家庭讨论等）
├── plugins/                  # 用户安装或自定义插件（含 plugin.json 清单与入口脚本）
└── meetings/
    └── 2026-12-08_1400_arch-review/
        ├── meta.json         # 会议元信息（id、时间、场景、语言、说话人映射、音频轨道清单）
        ├── audio/
        │   ├── mic.wav       # 麦克风轨（我）
        │   └── remote.wav    # 系统音频轨（对方，双轨模式）
        ├── context.md        # 会前议程、背景资料、本场热词、会中人工批注/星标索引
        ├── transcript.md     # 实时增量落盘的逐字稿（带时间戳、说话人、可选双语译文）
        ├── workspace.md      # AI 实时梳理的时间线结构化工作区（文字、列表、Mermaid/线框图）
        ├── notes.md          # 会后生成的最终结构化会议纪要与 Action Items
        └── artifacts/        # 插件衍生输出目录（如 artifacts/pptx-deck/presentation.pptx）
```

> 敏感凭证（API Keys）通过环境变量或本地受保护配置读取，严禁写入可同步的 `meetings/` 目录或提交至 Git。v1 内核输出统一以 `.md` + `.wav` 为标准；插件可向 `artifacts/<plugin-id>/` 写入二进制或结构化衍生文件（如 `.pptx`），并通过声明式 UI 在前端展示。

---

## 6. 会中核心界面：实时结构化 Workspace

区别于 `mico` 完全自由坐标的二维画布，`roso` 会中核心区是一个**格式化、按时间线递进的实时结构化 Workspace**。既避免自由画布在高速会议中排版重叠失控，又保留远超纯文本摘要的结构化表达力。

```
+-----------------------------------------------------------------------------------+
| 顶部状态栏: [录制中 00:24:15]  场景: 技术评审  收音: 双轨(Mic+Sys)  翻译: 关 / [设置]  |
+---------------------------+---------------------------------------+---------------+
| 左栏：实时转录与标记        | 中央核心：实时结构化 Workspace         | 右栏：AI 辅助  |
|                           |                                       |               |
| [14:02] 我:               | ## 全局总览 (滚动更新)                 | [周期洞察]     |
|   今天先对齐存储选型...     | - 核心结论: 确定目录优先 + SQLite 索引  | - 本轮共识...  |
|   [☆ 标记] [回听]          | - 待办: [ ] 完成双轨 Mixer 原型 (@我)  | - 风险提示...  |
|                           |                                       |               |
| [14:03] 远端-1:           | ## 时间线结构 (AI Tool Call 增量维护)   | [会中 Copilot] |
|   如果音频落盘很大怎么办？  |                                       | > 刚才提到的   |
|   (可选译文区: 默认关闭)    | ### 14:00 · 背景与边界                |   方案对比？   |
|                           | - 列表要点...                          |               |
| [14:05] 我:               |                                       | [提问输入框]   |
|   我们可以按会议分目录...   | ### 14:03 · 存储结构与线框设计          |               |
|                           | - [文字/列表块]                        |               |
| (底部: 实时草稿流动中...)   | - [Mermaid 流程图 / 结构化线框图]      |               |
+---------------------------+---------------------------------------+---------------+
```

### Workspace 支持的格式化块类型

1. **Markdown 段落与引用块**：提炼观点、结论、关键数字与原话引用。
2. **结构化列表与清单**：要点列表、对比表、带状态复选框的 Action Items。
3. **图表块（Mermaid）**：随着讨论生成并演进架构图、流程图、时序图、状态机。
4. **线框图块（Wireframe DSL）**：使用轻量声明式线框块（如页面分区/组件树/表单布局描述）在前端渲染为整洁的灰度低保真线框视图，并在落盘 `.md` 时序列化为标准代码块。

AI 助手并非每次全量重写全文，而是通过 **Tool Call 权限**，根据新发言对时间线执行**追加节点（Append）**或**回溯丰富既有节点（Update/Enrich）**，逐步将口语化的零散讨论沉淀为清晰结构。

---

## 7. 全生命周期能力与演进路线

| 阶段                     | v1 首期范围（重点围绕会中）                                                                                                                                                                                                                                                                                                                                                               | Phase 2+ 演进方向                                                                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **会前<br>Pre-meeting**  | • 零摩擦「一键闪录」直接开会<br>• 场景模板选择（工作/生活预设 Prompt）<br>• 粘贴议程/背景材料至 `context.md`<br>• 配置个人热词表与语言/翻译开关<br>• 双轨 / 纯麦模式切换与 Helper 状态预检                                                                                                                                                                                                | • 系统日历集成与会前自动提醒<br>• 自动召回历史关联会议生成前情简报                                                                                              |
| **会中<br>In-meeting**   | • 双轨/单轨实时流式转录（按 STT 能力显示说话人）<br>• 默认关闭翻译，支持用户按需开启自动翻译与目标语言<br>• 周期性 AI 总结与 **Live Workspace 时间线 Tool Call 实时梳理**（文字、列表、图表、线框图）<br>• 用户手工编辑与节点锁定（防 AI 覆写）<br>• 会中 Copilot 随时提问（基于当前转录+`context.md`）<br>• 一键打重点星标/短批注（绑定音频时间戳）<br>• 音频持续写盘 + 网络断流缓冲重连 | • 议程进度追踪与偏题/超时提示<br>• 极简桌面悬浮提词小窗<br>• 外部端/离线小模型实时切换                                                                          |
| **会后<br>Post-meeting** | • 自动整合会前/会中数据生成终版 `notes.md`<br>• 音文同步回听（点击转录跳播 `audio/` 原声）<br>• 手动纠错、热词反哺与局部/全量切换模型重跑<br>• 基于 SQLite FTS5 的本地会议全文检索<br>• 全部资产以标准 `.md` 落于用户目录                                                                                                                                                                 | • 跨会议全局 RAG 问答与待办看板<br>• 远端声纹聚类（独立于 STT 的 Speaker ID）<br>• 多格式导出器（Notion/飞书/PDF）<br>• 暴露 MCP Server / API 供外部 Agent 调用 |
