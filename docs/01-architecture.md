# 01 · Rosō 总体架构与领域设计

> 本文档定义 `roso` 的产品定位、系统总体拓扑、MVVM 分层架构、模型无关抽象与默认接入（Magpie + Gemini / Larky Gateway MAI）、SQLite 与用户目录协同存储模型、只读划选批注交互范式及全生命周期流程。配套细则见 [02-audio-and-ai-pipeline.md](./02-audio-and-ai-pipeline.md)、[03-quality-and-self-eval.md](./03-quality-and-self-eval.md)、[04-plugin-system.md](./04-plugin-system.md) 与 [05-open-platform-and-mcp.md](./05-open-platform-and-mcp.md)。

---

## 1. 产品定位与设计原则

`roso` 是一个面向 AI 时代的**开放式本地会议智能基座（Open Meeting Intelligence Substrate）**。每个用户在自己的 Mac 上启动并独占使用，严格围绕**会前（Pre-meeting）→ 会中（In-meeting）→ 会后（Post-meeting）**全生命周期组织体验，覆盖工作（技术评审、1v1、周会、跨语言沟通、客户交流）与生活（问诊、家庭决策、学习讲座、线下对话）等全部会议场景。

### 核心设计原则

1. **非侵入式全局收音**：不与 Zoom、Teams、飞书、腾讯会议、微信语音等任何会议软件耦合；由 `apps/macos` 直接抓取全局系统音频与默认麦克风双轨声音（自动适配耳机/外接麦热插拔）。
2. **本地网页运行，Daemon 后台托管**：采用「macOS 音频助手 + 本地 Node/SQLite Daemon + 本地浏览器 Web UI」三层架构；录制与转录生命周期由 Daemon 托管，刷新或误关网页不断录，重开即接回现场。
3. **阅读为主，划选批注驱动 AI 修改**：用户在会中与会后无需手动编辑排版或改源码；**界面以清晰阅读为主，用户只需选中任意文字或块写一句短批注（Note），由 AI 助手精准执行修订**，彻底消除人机并发写冲突。
4. **模型接口抽象，开箱对接双擎转录与 Magpie**：通过 `SttProvider` 与 `LlmProvider` 解耦模型厂商；内置 Gemini Transcribe 与经 **Larky Gateway 鉴权转发的双擎 MAI 转录（`MAI-Transcribe-2-Streaming` 实时流 + `MAI-Transcribe-2.5` 高精快转校准）** 及 **Magpie `group/workflow`** 大模型，配置通过 **Web 设置页可视化管理**（`.env` 与 `~/.config/larky/keys/roso.env` 提供初始回退值）。
5. **SQLite 结构化存储 + 用户目录文件落盘**：用 SQLite 统一管理应用设置、会议结构化状态与全文检索；同时将原始音频（`.wav`）、Markdown 文档（`.md`）与插件产物（`artifacts/`）持久化在用户指定文件夹中。
6. **开放平台与多语言插件双轮驱动**：对内提供 Node ESM 与 `stdio` JSON-RPC 2.0 声明式插件基座；对外通过 **Daemon 内置 Streamable HTTP MCP（`http://127.0.0.1:37068/mcp`，随 Daemon 自动启停）+ 薄 HTTP API + CLI** 向外部 Bot、定时任务与 Agent 充分开放会前写入与会后消费能力，且坚持字段克制、通用 `metadata` 扩展（详见 [05-open-platform-and-mcp.md](./05-open-platform-and-mcp.md)）。
7. **MVVM 严格分离与自举完善**：前端逻辑与视图彻底解耦，内置测试会议生成与音频回放评测闭环。

---

## 2. 系统总体拓扑

```mermaid
flowchart LR
    subgraph OS["macOS 系统与外部会议软件"]
        MeetingApp["任意会议软件 / 浏览器 / 线下麦"]
        SCK["ScreenCaptureKit (全局系统音) + CoreAudio (热插拔麦)"]
    end

    subgraph Helper["macOS Audio Helper (apps/macos, Go + Swift)"]
        AudioCap["双轨独立采集 (Mic + System)"]
        Bridge["Loopback HTTP/WS Bridge (127.0.0.1)"]
    end

    subgraph Daemon["本地常驻 Daemon (apps/web/src/server, Node.js)"]
        AppDB["本机配置库 (~/.roso/app.sqlite: 设置与凭据)"]
        Vault["用户工作区 (roso.sqlite 会议库 + Audio + .md + Artifacts)"]
        Orchestrator["会话与 AI 编排器 (常驻录制 / 转录 / Workspace / 批注修订)"]
        Providers["Provider 抽象层 (默认 MAI-Transcribe-2.5 + Magpie group/workflow)"]
        PluginHost["多语言插件宿主 (Node ESM + stdio JSON-RPC, 单会 & 跨会)"]
        OpenAPI["Daemon HTTP API (:37068, 含开放同步/待办/上下文接口)"]
        MCP["内置 MCP 端点 (apps/web/src/mcp · POST /mcp)"]
    end

    subgraph ExternalAgents["外部开放接入 (Streamable HTTP MCP + 外部 Bot / Agent)"]
        ExtBot["日程同步 Bot / 个人整理 Agent"]
    end

    subgraph Web["本地 Web UI (apps/web/src/web, React + Vite + @nocoo/basalt)"]
        VM["ViewModels (纯 TS 状态机与 Hooks)"]
        View["Views (阅读视图 + 划选写 Note + 设置页 + 声明式插件槽位)"]
    end

    MeetingApp --> SCK --> AudioCap --> Bridge
    Bridge -->|"WS 双轨 PCM (Daemon 直连不断流)"| Orchestrator
    Orchestrator <-->|"HTTP / WS 状态同步"| VM
    VM <--> View
    Orchestrator <--> AppDB
    Orchestrator <--> Vault
    Orchestrator <--> Providers
    Orchestrator <-->|"Lifecycle & Cross-Meeting"| PluginHost
    PluginHost -->|"artifacts/"| Vault
    PluginHost -->|"PluginResult / 进度"| VM
    PluginHost -.->|"复用模型路由"| Providers
    ExtBot <-->|"MCP (Streamable HTTP JSON-RPC 2.0)"| MCP
    MCP -->|"Allowlisted Loopback HTTP Only"| OpenAPI
    ExtBot -.->|"Loopback HTTP / CLI"| OpenAPI
    OpenAPI <--> Orchestrator
```

### 进程职责与入口约定

| 组件                     | 技术栈                                                      | 职责边界                                                                                                                                                                                                                          | 本地入口约定                                         |
| ------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **macOS Helper**         | `apps/macos`（Go + Swift `ScreenCaptureKit` / `CoreAudio`） | 菜单栏常驻、TCC 权限引导、全局系统音 + 默认麦热插拔跟踪、采集双轨 `16kHz PCM`                                                                                                                                                     | Loopback HTTP/WS（默认 `127.0.0.1:47068`）           |
| **本地 Daemon**          | `apps/web`（Node.js 26 + TS + `node:sqlite` + `ws`）        | **直连 Helper 与 STT 保活录制**、SQLite 设置与会议管理、AI 周期与批注编排、多语言插件宿主、Vault 文件输出、开放 HTTP 接口                                                                                                         | Loopback HTTP/WS（默认 `127.0.0.1:37068`）+ CLI      |
| **内置 MCP 端点**        | `apps/web/src/mcp`（Daemon 内置 `/mcp`）                    | 随 Daemon 自动启停的无状态 Streamable HTTP MCP Server，向外部 Agent 暴露会前幂等写入与会后读取/回写工具及只读 Markdown 资源；**严格校验 Loopback Host/Origin 并经路由白名单调用 Daemon**                                          | `http://127.0.0.1:37068/mcp`（Streamable HTTP）      |
| **本地 Web UI**          | `apps/web`（React 19 + Vite 8 + `@nocoo/basalt`）           | 阅读与审阅界面、划选文字提 Note、可视化模型/工作区设置页、插件触发与结果查看（通过 Caddy `https://roso.dev.hexly.ai`）                                                                                                            | 浏览器直接访问（关闭页面不中断 Daemon 正在录的会议） |
| **本地语音网关（外部）** | **Kiwy**（`~/workspace/personal/kiwy`，仓外独立进程）       | 统一托管本地 MLX 权重与隔离 `uv` worker，为 Rosō 提供离线批量 STT（`stt/default`）、实时说话人分离（`diarization/default`）、实时 ATD 声学轮次检测（`turn-detection/default`）与 Audio-Jev 副语言决策（`audio-decision/default`） | Loopback HTTP/WS（默认 `127.0.0.1:37070/v1`）        |

---

## 3. MVVM 严格分层规范

`roso` 在 `apps/web` 中强制执行 **Model – ViewModel – View** 三层隔离，保证核心状态逻辑 100% 脱离浏览器 DOM 运行和单测：

| 层级          | 目录归属                                                  | 职责与硬性约束                                                                                                                                                                                                                                                   | 测试归属                                              |
| ------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Model**     | `apps/web/src/shared/`、`apps/web/src/server/`            | 领域实体与校验 Schema（`zod`）、SQLite 设置与会议库、Vault 文件读写、STT/LLM Provider 实现、AI 编排与插件宿主。禁止引入任何 React / 浏览器 DOM API。                                                                                                             | `L1 Unit` + `L3 Integration`                          |
| **ViewModel** | `apps/web/src/web/viewmodels/`                            | 封装全部前端状态、异步流合并与交互动作：<br>1. 纯 TypeScript 状态内核（`*.state.ts`）：管理分轨字幕合并、Workspace 增量 Patch、用户划选批注状态、插件任务与设置表单校验。<br>2. 薄 React Hook 适配层（`use*ViewModel.ts`）：仅做状态订阅与动作绑定，零 DOM API。 | `L1 Unit`（无 DOM 直接验证状态机，计入 90/85 覆盖率） |
| **View**      | `apps/web/src/web/views/`、`apps/web/src/web/components/` | 纯展示型 `.tsx` 组件，基于 `@nocoo/basalt` Design Token 与控件构建。只读取 ViewModel 状态并派发事件，**禁止在 `.tsx` 中直接发起 `fetch` / `WebSocket` 或持久化逻辑**。                                                                                           | `L4 E2E`（Playwright Desktop Chromium 核心旅程冒烟）  |

### 前端核心 ViewModel 划分

1. `useSettingsViewModel`：管理 Web 设置页表单（工作区目录路径、LLM 与 STT 端点/模型/密钥配置、默认翻译开关、全局热词表、插件启停），对接 `/api/settings`。
2. `useMeetingSessionViewModel`：管理会议列表、跨会议筛选，以及单场会议 `pre → live ⇄ paused → completed` 生命周期与重连恢复。
3. `useTranscriptStreamViewModel`：处理分轨（`mic` / `remote`）实时 interim 与 committed 字幕合并、说话人映射、按需译文挂接与点击跳播音频时间戳。
4. `useLiveWorkspaceViewModel`：维护只读结构化时间线 Workspace（全局总览卡 + 时间线节点树），实时应用 AI Tool Call 下发的增量 Patch，并驱动新变更块高亮过渡。
5. `useSelectionNoteViewModel`：管理用户在转录区或 Workspace 区**划选文本 / 选中块写 Note** 的浮层状态、待处理批注队列（`pending → revising → applied`）与修订定位。
6. `useCopilotViewModel`：管理会中随问随答流，以及将问答结论委托 AI 写入 Workspace 的动作。
7. `usePluginViewModel`：统一管理**单场会议级**与**跨会议工作区级**插件命令、表单参数、运行进度与声明式结果展示。

---

## 4. 模型无关抽象与首期默认接入（参考 `mico`）

接口层保持完全厂商无关（`apps/web/src/server/providers.ts`），同时在首版内置与 `mico` 对齐的高质量默认实现。**所有配置均可在 Web 设置页修改并持久化到 SQLite，环境变量 `.env` 仅作为首次未配置时的默认值种子（优先级：`SQLite 用户保存设置 > 环境变量 > 代码内置默认值`）**。

### 4.1 `SttProvider` 与 Larky Gateway MAI 双擎（`2-Streaming` + `2.5`）

- **抽象契约**：支持流式 PCM16 会话（`createStreamSession`）、高速文件/分片精修（`transcribeFile`）及能力声明（`supportsStreaming`、`supportsDiarization`、`supportsHotwords`）。
- **Larky Gateway 统一鉴权与凭证加载**：
  - 所有 Azure MAI 流量全部经 **Larky Gateway** 转发（客户端仅持 `api-key: lky_...`，由 Larky 服务端负责云端 Managed Identity 身份换签，本机无需安装或登录 `az` CLI）。
  - 凭证解析优先级：`~/.roso/app.sqlite`（Web 设置页自定义保存） → 环境变量（`LARKY_MAI_BASE_URL` / `LARKY_API_KEY`） → 本机配置文件 `~/.config/larky/keys/roso.env`（`0600` 权限，位于仓库外）。
- **双擎协同（应对 `MAI-Transcribe-2.5` 暂无 Streaming 的最优解）**：
  1. **会中实时层（`MAI-Transcribe-2-Streaming`）**：Daemon 服务端连接 `wss://<larkyHost>/mai/mai/v1/realtime?intent=transcription`（Header：`api-key: <apiKey>`），输出 `<300ms` 级实时草稿与初稿，驱动会中实时阅读与周期 Workspace 更新。
  2. **分段/会后高精校准层（`MAI-Transcribe-2.5` Fast Transcription）**：调用同一网关前缀下的 `POST https://<larkyHost>/mai/speechtotext/transcriptions:transcribe?api-version=2025-10-15`（Header：`api-key: <apiKey>`，强制 `redirect: 'manual'`），利用其 1 小时音频 < 6 秒的吞吐，注入个人 `glossary.md`（最高 10,000 热词）对已落盘音频做中英混说纠偏与**远端多说话人精准区分（Diarization）**。
  - 待未来 `MAI-Transcribe-2.5-Streaming` 上线，直接在 Web 设置页修改 `streamingDeployment` 即可无缝切换。

### 4.2 `LlmProvider` 与默认 Magpie `group/workflow`

- **抽象契约**：统一暴露流式文本（`streamText`）、结构化 JSON（`generateJson`）与多步工具调用（`generateWithTools`）。
- **首期默认实现（`OpenAiCompatibleLlmProvider` → 本机 Magpie 网关）**：
  - 默认 Base URL：`http://127.0.0.1:3425/v1`
  - 默认模型：**`group/workflow`**（默认 API Key `magpie`，均可在 Web 设置页随时切换为其他网关、云端 API 或本地 Ollama 模型）。
  - **KV Cache 亲和与独立翻译通道**：周期性 Workspace 梳理、用户划选 Note 定向修订、会中 Copilot 与会后纪要共享主模型 `group/workflow` 与稳定系统前缀，最大化命中网关 Prompt Prefix Cache；实时翻译通过独立 `translationLlm` 配置（默认本机 Magpie `group/coding`，`reasoningEffort: low`）在独立并发通道中与主模型并行运行，互不阻塞。

---

## 5. SQLite 双库分工与用户目录（Workspace Vault）模型

为兼顾**结构化高频读写/设置管理**、**密钥安全隔离**与**用户文件夹便携透明**，`roso` 采用清晰的「本机配置库 + 工作区会议库与文件目录」双层存储：

### 5.1 本机应用设置库（`~/.roso/app.sqlite`，文件权限 `0600`）

存放**机器级设置与敏感凭据**（不放进用户可同步/分享的会议目录，彻底杜绝网盘或 Git 同步泄露 API Key）：

- `settings` 表：当前激活的 `workspaceRootDir`、主 LLM 配置（`llm`：`baseUrl`、`model`、`reasoningEffort`、本机网关令牌）、独立翻译 LLM 配置（`translationLlm`：默认本机 Magpie `group/coding` + `reasoningEffort: low`）、STT 配置（`provider`、Gemini 端点/Key/模型、Larky Gateway `maiBaseUrl` / `maiApiKey` / `maiStreamingDeployment` / `maiFastModel`）、默认翻译策略（默认 `enabled = false`）、已启用插件开关。
- Web UI 通过 `GET / PUT /api/settings` 读写配置；接口向前端返回脱敏视图（仅返回 `hasApiKey: true/false`，不回传明文密钥），支持一键「测试连接（Test Connection）」。

### 5.2 用户工作区目录（`<UserWorkspaceRoot>/`）

用户在 Web 设置页指定任意本地路径（如 `~/Documents/Roso`）存放在该空间产生的一切会议数据：

```text
<UserWorkspaceRoot>/
├── .roso/
│   └── roso.sqlite           # 会议元数据、转录片段、Workspace 树、用户批注(Notes)、插件运行记录、FTS5 全文检索表
├── glossary.md               # 全局个人术语与人名热词表
├── profiles/                 # 场景预设模板（技术评审 / 1v1 / 周会 / 医疗问诊 / 家庭讨论等）
├── plugins/                  # 用户级多语言扩展插件目录
├── artifacts/                # 跨会议全局插件输出目录（如周报 PPTX：artifacts/weekly-pptx/2026-W49.pptx）
└── meetings/
    └── 2026-12-08_1400_arch-review/
        ├── meta.json         # 会议元信息快照（含 parentMeetingId 关联前序会议）
        ├── audio/
        │   ├── mic.wav       # 麦克风轨（我）
        │   └── remote.wav    # 系统音频轨（对方，双轨模式）
        ├── context.md        # 会前议程、背景资料、以及会中/会后用户划选批注记录
        ├── transcript.md     # 实时增量导出的逐字稿（带时间戳、说话人、可选双语译文）
        ├── workspace.md      # AI 实时梳理的时间线结构化工作区（文字、列表、Mermaid/线框图）
        ├── notes.md          # 会后成稿的结构化会议纪要与 Action Items
        └── artifacts/        # 单场会议插件输出目录（如 artifacts/pptx-deck/presentation.pptx）
```

> `roso.sqlite`（当前生产基线为 Schema v7，`PRAGMA journal_mode=WAL` + `foreign_keys=ON`）提供事务级并发安全与毫秒级跨会议查询；同时每次结构化状态变更均同步刷新对应的 `.md` 文件，保证用户随时用外部阅读器或外部 Agent 直接消费标准 Markdown。面向开放平台的 **Schema v8** 坚持零新表、仅在 `meetings` 增补 5 个克制字段（详见 [05-open-platform-and-mcp.md](./05-open-platform-and-mcp.md)）。

### `roso.sqlite` Schema v7 基线（与 v8 克制扩展）

| 表名                                                      | 职责与隔离边界                                                                                                                          | 核心索引 / 约束                                                                                                                     |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `meetings`                                                | 轻量摘要行（不含大 JSON 文档），供列表、筛选、分页与 SQL 聚合扫描（v8 新增排期时间、`external_key`、`attendees_json`、`metadata_json`） | `(created_at DESC)`, `(series_id, created_at DESC)`, `(status, created_at DESC)`, `(scene, created_at DESC)`, `(parent_meeting_id)` |
| `meeting_documents`                                       | 1:1 存放重型文档（`workspace_json`、`notes_json`、`roso_progress_json`），与列表查询物理隔离                                            | `PRIMARY KEY (meeting_id)` `ON DELETE CASCADE`                                                                                      |
| `tags` / `meeting_tags`                                   | 全局共享标签及 M:N 关联表；重排仅更新 `tags.sort_order`，删标签级联清理                                                                 | `idx_tags_order (sort_order, created_at)`, `idx_meeting_tags_tag (tag_id, meeting_id)`                                              |
| `meeting_series`                                          | 会议系列主表，删除系列时会议外键自动置空                                                                                                | `UNIQUE COLLATE NOCASE (name)`, `(created_at DESC)`                                                                                 |
| `transcript_turns`                                        | 结构化逐字稿表（`track`, `speaker`, `start_ms`, `end_ms`, `text`, `translation`, `overlap`, `paralinguistics_json`）                    | `(meeting_id, seq ASC)`, `(meeting_id, start_ms ASC)`, `(meeting_id, speaker)`                                                      |
| `annotations`                                             | 结构化批注表（`scope`, `target_id`, `quote`, `note`, `status`, `result`）                                                               | `(meeting_id, seq DESC)`, `(meeting_id, status)`                                                                                    |
| `plugin_runs` / `plugin_run_meetings`                     | 插件运行记录及 M:N 会议关联表，精确重算 `artifact_count`                                                                                | `(created_at DESC)`, `(meeting_id, run_id)`                                                                                         |
| `meetings_fts`                                            | `trigram` FTS5 全文检索虚表，覆盖标题、摘要、外部注入上下文（v8）、实体、逐字稿、批注与纪要；检索时配合标签及系列 SQL 关联过滤          | `FTS5 (meeting_id UNINDEXED, title, body_text, tokenize='trigram')`                                                                 |
| `vault_ai_threads` / `vault_ai_messages` / `vault_ai_fts` | 跨会议 Vault AI 对话线程、工具轨迹与 `trigram` 全文检索                                                                                 | `(pinned DESC, updated_at DESC)`, `(thread_id, seq)`                                                                                |
| `usage_events`                                            | 会话级与工作区级 AI/音频请求、Token、延迟与字节计量事件                                                                                 | `(meeting_id, created_at DESC)`, `(category, created_at DESC)`                                                                      |
| `sync_meta` / `sync_entities` / `sync_blobs`              | 多 Mac 云端增量同步游标、脏标记与媒体/产物分片索引                                                                                      | `idx_sync_entities_dirty_pending (WHERE dirty = 1)`, `(sha256)`                                                                     |

---

## 6. 会中核心界面与「划选写 Note → AI 修改」交互

`roso` 会中与会后界面坚持**单写者（AI Single-Writer）原则**：用户无需在开会时分心排版或直接改 Markdown，所有修订通过**划选写 Note** 驱动。

```
+-----------------------------------------------------------------------------------+
| 顶部栏: [● 录制中 00:24:15] [暂停] [结束]  场景: 技术评审  翻译: 关  [插件] [设置]   |
+---------------------------+---------------------------------------+---------------+
| 左栏：实时转录流 (只读+选注)| 中央核心：实时结构化 Workspace (只读+选注)| 右栏：AI 辅助  |
|                           |                                       |               |
| [14:02] 我:               | ## 全局总览 (AI 滚动更新)              | [待处理批注 1] |
|   今天先对齐存储选型...     | - 核心结论: SQLite 存设置与会议状态     | > "把架构补一张|
|                           | - 待办: [ ] 接入 MAI 2.5 (@我)         |   时序图..."   |
| [14:03] 远端-1:           |                                       |   (AI 修订中…) |
|   配置放页面还是放 env？    | ## 时间线结构 (AI Tool Call 演进)      |               |
|                           |                                       | [会中 Copilot] |
| [14:05] 我:               | ### 14:00 · 存储与配置决策             | > 刚才提到的   |
|   env 只给默认值，页面配... | - [文字/列表块]  <-- 划选弹出 [写 Note] |   方案对比？   |
|                           | - [Mermaid 图表 / 结构化线框图]        |               |
| (底部: 实时草稿流动中...)   |                                       | [提问输入框]   |
+---------------------------+---------------------------------------+---------------+
```

### 「选中文字写 Note → AI 修改」工作流

1. **划选或点块**：用户在「左栏转录」或「中央 Workspace」选中任意一段文字（或点击某个图表/线框图块右上角的批注图标），弹出轻量输入框。
2. **写一句自然语言 Note**：例如 _"这里专有名词错了，是 Magpie 不是 Magpy"_、_"结论改一下：已结束会议不续录，改为新建关联会议"_、_"根据这三点补一个流程图"_。
3. **AI 定向执行 Tool Call**：Daemon 将该 `UserAnnotation` 推入会议编排队列（高优先级），AI 调用 `update_block` / `add_block` / `correct_transcript_term` 等工具完成局部修改，自动更新 SQLite 与 `.md` 文件，并将该批注状态标为 `applied`。

---

## 7. 全生命周期能力与演进路线（MCP First）

当前已具备双轨采集、双擎转录、语音同传、单写者时间线、划选批注、跨会议 `Vault AI`、用量统计、多语言插件与可选云同步（`v0.3.0`）。后续严格按 **MCP 优先打通开放接入 → 纯音频+文本三阶段 AI 深化 → 按需扩展** 推进（详细契约见 [05-open-platform-and-mcp.md](./05-open-platform-and-mcp.md)）：

| 阶段                     | 已落地基线（`v0.3.0`）                                                                                                                                               | Phase 1（优先：MCP 与开放接入）                                                                                                                                                                                       | Phase 2 / 3（三阶段体验深化与按需演进）                                                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **会前<br>Pre-meeting**  | • 场景模板、`MeetingSeries` 与 `parentMeetingId`<br>• `context.md` 议程与 `glossary.md` 热词<br>• 双轨/纯麦切换与 Helper 连通性检查                                  | • Schema v8 5 字段（排期、`externalKey`、`attendees`、`metadata`）<br>• MCP `upsert_meeting` / `append_meeting_context` / `list_upcoming_meetings`<br>• `MeetingsView`「待开 / Up Next」区 + `attendees` 自动热词预热 | • Phase 2：一键 30 秒 Precap 简报卡、无痕隐私模式（会后仅留纪要）                                                                                                                                                |
| **会中<br>In-meeting**   | • Daemon 常驻双轨录制与 WebRTC AEC3<br>• 实时转录、Gemini 4 实时语音同传与 Kiwy 声纹/ATD/副语言<br>• AI 单写者 Workspace + 划选批注插队修订 + Copilot + 告别自动结束 | • 保持现有稳定主干，允许外部辅助工具经统一接口读取状态与提交安全批注                                                                                                                                                  | • Phase 2：Live Interpret 2.0（眼耳同源/模式与倍速/发言回译预览/悬浮字幕条）、活议程追踪与对比/决策块、Off-the-Record 盾牌、副语言信号融入编排器与 AI 主动性档位<br>• _明确搁置_：会中视觉多模态（屏幕截帧/OCR） |
| **会后<br>Post-meeting** | • 音文同步回听与高精校准<br>• 跨会议 `Vault AI`（4 模式 + 5 工具）与 Trigram FTS5 检索<br>• PPTX / Document / PDF / 周报插件与 Cloudflare 多端同步                   | • MCP `list_meetings` / `search_meetings` / `get_meeting`（按需裁剪）/ `list_actions` / `set_action_status` / `patch_meeting_metadata`<br>• 5 个只读 Markdown Resources 与对齐 CLI 子命令                             | • Phase 2：可定制系列纪要模板、决策演化状态机、全局语言切换、低置信度核对高亮、外发脱敏自审<br>• Phase 3（按需）：本地 Audio Recap 播客回听、Outbound Webhooks、系列级活文档                                     |
