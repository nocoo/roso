# 04 · 插件化基座、生命周期数据流与结果呈现协议

> 本文档定义 `roso` 作为**会议智能基座（Meeting Intelligence Substrate）**的插件化架构：覆盖会前/会中/会后统一数据流转协议、受控权限模型、Daemon 插件宿主 SDK、声明式界面结果槽位，并以「会后生成 PPTX 插件」为例说明完整端到端链路。

---

## 1. 设计目标：从单一应用到会议智能基座

`roso` 的核心职责是**无侵入采集音频、高质量沉淀结构化会议资产（`context` / `transcript` / `workspace` / `notes`）、并调度模型能力**。在此之上，所有垂直场景与衍生生产力功能（例如会前日历同步、会中术语查词、会后生成 PPTX 演示文稿、导出 Notion/飞书、起草跟进邮件）都应当作为**可插拔扩展（Plugins）**接入，而不是硬编码进核心链路。

### 插件化四项核心原则

1. **核心资产只读共享，衍生写入严格隔离**：核心 `.md` 与 `audio/` 资产由内核维护；插件默认只读获取会议数据，输出产物写入独立 `artifacts/<plugin-id>/` 目录；如需修改 `context.md` 或 `workspace.md`，必须以「建议（Proposal）」形式经用户确认或走受控 Tool Call 通道。
2. **复用基座 AI 与配置**：插件无需自建模型客户端或单独配置 API Key，直接通过宿主提供的 `LlmProvider` / `SttProvider` 能力路由调用模型。
3. **声明式 UI 呈现，不破坏 MVVM 与 Basalt 一致性**：插件不向宿主前端注入任意执行脚本，而是返回标准化的声明式结果块（Markdown、幻灯片大纲预览、文件产物卡、采纳建议卡），由宿主 `@nocoo/basalt` View 层统一渲染。
4. **生命周期原生贯通**：同一套数据信封与事件协议贯穿会前（`pre`）、会中（`live`）、会后（`post`）三阶段。

---

## 2. 会前 / 会中 / 会后统一数据流转与事件协议

```mermaid
flowchart LR
    subgraph Pre["会前 Pre-meeting"]
        P1["pre:prepare<br/>(议程/背景/历史召回)"]
        P2["context.md + meta.json"]
    end

    subgraph Live["会中 Live-meeting"]
        L1["live:transcript-turn<br/>(定稿字幕事件)"]
        L2["live:workspace-tick<br/>(周期时间线整理后)"]
        L3["live:ai-tool<br/>(注册给 AI 的扩展工具)"]
    end

    subgraph Post["会后 Post-meeting"]
        O1["post:completed<br/>(停录成稿后自动触发)"]
        O2["post:action<br/>(用户手动点击执行, 如做 PPTX)"]
    end

    subgraph Host["Plugin Host & Vault"]
        Snap["MeetingSnapshot (按权限裁剪)"]
        Job["PluginJob (异步队列 + WS 进度)"]
        Art["artifacts/<plugin-id>/ + SQLite 记录"]
        UI["Declarative PluginResultView (Basalt UI)"]
    end

    P1 --> P2 --> L1 --> L2 --> O1
    P1 --> Snap
    L1 --> Snap
    L2 --> Snap
    O1 --> Snap
    O2 --> Snap
    Snap --> Job --> Art --> UI
```

### 2.1 标准化会议数据快照（`MeetingSnapshot`）

插件通过宿主读取数据时，Daemon 根据插件声明的 `permissions` 组装只读快照，避免插件直接解析内部 SQLite 表结构：

```ts
interface MeetingSnapshot {
	meta: MeetingMetadata // 标题、场景、状态、时间、说话人别名
	preContext?: {
		agendaAndNotesMarkdown: string // context.md 内容
		hotwords: string[]
	}
	transcript?: {
		turns: TranscriptTurn[] // 带 track / speakerLabel / 时间戳 / 可选译文 / 人工标记
		markdown: string // transcript.md 全文
	}
	workspace?: {
		document: WorkspaceDocument // 结构化时间线节点、列表、Mermaid 与线框图
		markdown: string // workspace.md 全文
	}
	notes?: {
		markdown: string // notes.md 会后纪要全文
	}
	audio?: {
		tracks: Array<{ track: 'mic' | 'remote'; filePath: string; durationMs: number }>
	}
}
```

### 2.2 生命周期钩子与触发模式

| 阶段     | Hook / Trigger         | 触发方式                                              | 典型插件能力                                           |
| -------- | ---------------------- | ----------------------------------------------------- | ------------------------------------------------------ |
| **会前** | `pre:prepare`          | 自动（建会后/开录前）或手动按钮                       | 日历议程抓取、关联历史会议简报注入 `context.md`        |
| **会中** | `live:transcript-turn` | 自动（每条字幕定稿事件）                              | 术语解释卡片、合规/敏感词提醒、特定领域指标抽取        |
| **会中** | `live:workspace-tick`  | 自动（每次周期整理完成）                              | 按行业模板抽取衍生卡片、实时待办同步草稿               |
| **会中** | `live:ai-tool`         | 由 `workspaceOrganizer` / Copilot 主动 Tool Call 调用 | 查询外部知识库/代码库并在时间线中引用                  |
| **会后** | `post:completed`       | 自动（停录并生成 `notes.md` 后）                      | 自动归档摘要、待办汇总提醒                             |
| **会后** | `post:action`          | **手动（用户在会后界面点击插件命令）**                | **根据会议内容生成 PPTX**、生成周报/邮件、导出外部系统 |

---

## 3. 插件清单（Manifest）与最小权限模型

每个插件通过一份声明式 `plugin.json` 注册到 Daemon（内置插件位于 `apps/web/plugins/`，用户扩展插件位于 `<UserWorkspaceRoot>/plugins/<plugin-id>/`）：

```json
{
	"id": "pptx-deck",
	"name": "PPTX 演示文稿生成器",
	"version": "0.1.0",
	"description": "基于会议 Workspace 时间线与纪要自动结构化并导出 .pptx 演示文稿",
	"stages": ["post"],
	"entry": "index.mjs",
	"permissions": ["meta:read", "workspace:read", "notes:read", "llm:invoke", "artifacts:write"],
	"commands": [
		{
			"id": "generate-pptx",
			"stage": "post",
			"label": "生成 PPTX 演示文稿",
			"inputSchema": {
				"audience": {
					"type": "select",
					"label": "目标受众",
					"options": ["团队对齐", "管理层汇报", "客户方案"],
					"default": "团队对齐"
				},
				"maxSlides": { "type": "number", "label": "页数上限", "default": 12 }
			}
		}
	]
}
```

### 权限分级表

| 权限标识                                                                           | 授予能力                                        | 安全边界                                                                |
| ---------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| `meta:read` / `context:read` / `transcript:read` / `workspace:read` / `notes:read` | 读取对应阶段的快照数据                          | 仅限当场或显式授权会议；未声明字段在 `MeetingSnapshot` 中为 `undefined` |
| `audio:read`                                                                       | 只读访问 `audio/*.wav` 路径                     | 默认关闭，仅音频处理类插件显式申请                                      |
| `llm:invoke`                                                                       | 通过宿主 `LlmProvider` 发起文本/结构化生成      | 遵循用户配置的模型路由与预算上限，不接触原始 API Key                    |
| `artifacts:write`                                                                  | 写入 `meetings/<dir>/artifacts/<plugin-id>/`    | 路径限制在插件专属子目录，禁止路径穿越（`..`）                          |
| `proposal:emit`                                                                    | 向会前/会中界面发出「建议修改」卡片             | 不直接覆写 `context.md` / `workspace.md`，需用户点击采纳                |
| `network:external`                                                                 | 插件自行发起外部 HTTP 请求（如飞书/Notion API） | 默认禁用，启用前在插件设置页明确提示用户确认                            |

---

## 4. Daemon 插件宿主 SDK 与任务流转

Daemon 在 `apps/web/src/server/plugins/` 提供轻量宿主（`PluginHost`）与任务执行器：

1. **宿主上下文（`RosoPluginContext`）**：
   - `meeting.getSnapshot(meetingId)`：按 Manifest 权限裁剪返回 `MeetingSnapshot`。
   - `llm.generateText(request)` / `llm.generateJson(schema, request)`：走统一 `LlmProvider` 抽象（支持 `MockLlmProvider` 在测试中离线回放）。
   - `artifacts.write(meetingId, relPath, content)`：写入用户目录 `meetings/<dir>/artifacts/<pluginId>/<relPath>` 并登记元数据。
   - `progress.update(percent, message)`：通过现有 WebSocket 通道向前端推送实时进度（如「提炼大纲 → 排版页面 → 打包 `.pptx`」）。
2. **异步任务持久化（`PluginJob`）与目录可重建性**：
   - 长耗时插件（如生成 PPTX、导出视频/PDF）作为异步 `PluginJob` 运行；每次成功执行的声明式结果清单同时落盘为 `meetings/<dir>/artifacts/<plugin-id>/result.json`，并同步索引到 `.roso/index.sqlite` 的 `plugin_runs` 表。
   - 刷新页面、重新打开历史会议或重建 `.roso/index.sqlite` 索引时，均可从 `artifacts/` 目录完整恢复插件运行结果。

---

## 5. 界面结果呈现协议（Declarative Result Surfaces）

为保持严格 MVVM 分离与 `@nocoo/basalt` 视觉统一，前端新增 `usePluginViewModel` 消费 `PluginJob` 状态，并由统一结果渲染器支持四类标准界面结果块：

| 结果类型 (`kind`) | 数据载荷                                                                           | 前端渲染形态（Basalt UI）                                                                           |
| ----------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **`markdown`**    | `{ title, content }`                                                               | 使用内置 Markdown + Mermaid 渲染器在 `LayerCard` 中直接展示（如汇报正文、跟进邮件草稿，带一键复制） |
| **`slides`**      | `{ title, slides: Array<{ index, title, bullets, speakerNotes?, diagramCode? }> }` | 幻灯片结构化预览器：支持左右翻页/缩略目录查看每页布局与演讲备注                                     |
| **`file`**        | `{ title, fileName, mimeType, sizeBytes, artifactPath }`                           | 产物下载/打开卡片：显示文件大小与类型，提供「下载文件」与「在 Finder 中打开」按钮                   |
| **`proposal`**    | `{ title, target: 'context' \| 'workspace', summary, patch }`                      | 审阅采纳卡：展示变更摘要，用户点击「采纳」后才提交到核心 `context.md` 或 `workspace.md`             |

> 若后续 Phase 3 需要交互式定制仪表盘，可再按需扩展受 CSP 沙箱隔离的 `html-panel` 槽位，v1/v2 优先以声明式结果块覆盖 95% 插件场景。

---

## 6. 端到端示例：会后生成 PPTX 插件链路

1. **触发与参数收集**：会后用户在界面点击「插件扩展 → 生成 PPTX 演示文稿」，基于 `manifest.commands[].inputSchema` 动态渲染 Basalt 表单（受众「管理层汇报」、页数上限 `12`）。
2. **数据读取与 AI 编排**：`pptx-deck` 插件收到 `post:action`，通过 `ctx.meeting.getSnapshot()` 读取 `workspace.md`（时间线节点与 Mermaid 架构图）和 `notes.md`（核心结论与待办）；调用 `ctx.llm.generateJson()` 生成 10 页结构化 `SlideDeck` 大纲。
3. **产物生成与落盘**：插件通过轻量生成库（如 `pptxgenjs`）渲染生成二进制 `.pptx`，调用 `ctx.artifacts.write(meetingId, 'presentation.pptx', buffer)` 写入用户目录 `meetings/<dir>/artifacts/pptx-deck/presentation.pptx`。
4. **界面展示与复盘复用**：插件返回 `[ { kind: 'slides', ... }, { kind: 'file', fileName: 'presentation.pptx', ... } ]`；Web UI 立即在侧栏/结果抽屉中渲染可翻页的幻灯片大纲预览，并提供一键下载与 Finder 定位；整个 `.pptx` 文件归属用户本地文件夹，不锁死在私有数据库内。

---

## 7. 插件系统的质量与自测策略

- **L1 Unit**：校验 Manifest Schema 解析、权限裁剪过滤器（未申请 `audio:read` / `transcript:read` 必须返回 `undefined`）、`artifacts:write` 路径防穿越校验、`usePluginViewModel` 状态流转。
- **L3 Integration**：使用临时 Vault + `MockLlmProvider` 运行一个端到端测试插件，验证任务入队、WS 进度事件、产物落盘至 `artifacts/<plugin-id>/` 及历史记录重载。
- **L4 E2E**：Desktop Chromium 冒烟覆盖「触发插件动作 → 展示声明式结果卡片 → 下载/查看产物」。
