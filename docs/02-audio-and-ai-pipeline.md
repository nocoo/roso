# 02 · 音频采集、MAI 实时转录与 AI Workspace 编排

> 本文档定义 `roso` 从 macOS 双轨采集、Daemon 后台常驻保活、Azure AI Foundry `MAI-Transcribe-2.5` 实时转录，到按需翻译、Magpie `group/workflow` 驱动的周期性 Workspace 演进与**「用户划选写 Note → AI 定向修订」**完整技术流水线。

---

## 1. 非侵入式双轨采集与后台常驻生命周期

### 1.1 `apps/macos` 双轨采集与耳机热插拔（参考 `mico`）

复用 `mico/apps/macos` 已验证的 **MyGo（Go + Swift `ScreenCaptureKit` & `CoreAudio`）** 底座，针对会议场景落地三项核心策略：

| 维度           | 设计规范                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **全局系统音** | 默认采集全局 macOS 系统音频（`SCStream` `.audio`），零选窗/零选进程交互负担，打开任何会议软件即开即录；同时支持切换为「纯麦克风单轨模式」适配线下面对面沟通。                         |
| **耳机热插拔** | 监听 `CoreAudio` 默认输入设备变更事件（如会中戴上/摘下 AirPods 或切换外接麦）：自动重绑麦克风输入流，并由 `LinearResampler` 动态适配新采样率重采样至 `16kHz`，不中断 WebSocket 连接。 |
| **双轨独立流** | `mic`（我）与 `remote`（系统音频）不再混成单声道，各自独立输出 `16kHz / Mono / Int16LE` 帧，通过二进制帧头标识轨道（`0x01 mic` \| `0x02 remote`）经 Loopback WS 推给本地 Daemon。     |

### 1.2 Daemon 托管状态机与断流兜底

会议录制生命周期完全托管在 **本地 Daemon**，浏览器 Web UI 只是观察与控制视图：

```mermaid
stateDiagram-v2
    [*] --> pre: 创建会议 (SQLite + 目录初始化)
    pre --> live: 开始录制 (Daemon 直连 Helper 与 MAI)
    live --> paused: 点击暂停 (挂起音频推流，记录暂停时间锚点)
    paused --> live: 继续录制 (无缝追加同一 WAV 与时间线)
    live --> completed: 结束会议 (封口音频 + 终版 notes.md 成稿)
    paused --> completed: 结束会议
    completed --> [*]: 音频封存只读 (续聊通过 parentMeetingId 新建关联会议)
```

- **关网页不断录**：录制期间若用户误关或刷新浏览器标签页，Daemon 与 `apps/macos` 及上游 STT 的连接持续运行；重新打开页面通过 `GET /api/meetings/:id` + WS 订阅立即恢复实时字幕与 Workspace 现场。
- **音频优先落盘**：Daemon 收到双轨 PCM 帧后优先顺序追加写入 `audio/mic.wav` 与 `audio/remote.wav`（周期刷新 WAV Header 长度），并维护内存环形缓冲，上游 STT 网络抖动重连时自动补发缓冲帧，确保原声零丢失。

---

## 2. 实时转录：Azure AI Foundry `MAI-Transcribe-2.5` 与抽象适配

### 2.1 首期主力接入（`AzureMaiSttProvider`，参考 `mico`）

`SttProvider` 接口保持厂商无关，首期内置并默认启用基于 **Azure AI Foundry** 的 **MAI-Transcribe-2.5** 流式适配器：

1. **连接与安全校验**：
   - Daemon 读取 `~/.roso/app.sqlite` 中的 STT 配置（未配置时回退 `.env` 默认值），校验 `maiHost` 必须属于合法 Azure AI 域名后缀（`.services.ai.azure.com`、`.openai.azure.com`、`.cognitiveservices.azure.com`），禁止 HTTP 重定向以防凭据泄露。
   - 由 Daemon 在服务端发起 WebSocket 连接：`wss://<maiHost>/mai/v1/realtime?intent=transcription`（本地默认 `api-key` Header 鉴权；托管环境兼容 `@azure/identity` `https://ai.azure.com/.default` Bearer Token），API Key 永不暴露给前端浏览器。
2. **双轨会话与协议交互**：
   - 双轨模式下为 `mic` 与 `remote` 分别建立流式转录通道（纯麦模式仅建 `mic` 通道）。
   - 连接建立后发送 `session.update`（指定 `session.audio.input.transcription.model` 为配置的 `mai-transcribe-2.5` 部署名、输入格式 `16kHz PCM16` 及语言/热词上下文），等待 `session.updated` 就绪后流式推送 `input_audio_buffer.append`（设置发送队列背压上限）。
   - 收到流式增量事件时向前端广播 `interim` 草稿；在 VAD 静音停顿或阶段收尾时提交 `input_audio_buffer.commit`（自动识别并忽略空缓冲返回码 `input_audio_buffer_commit_empty`）。

### 2.2 说话人区分与持久化（SQLite + `transcript.md`）

1. **两级说话人区分**：
   - 第一级由双轨物理保证：`track = mic` 恒为 **「我（Me）」**，`track = remote` 为 **「远端（Remote）」**，双方同时说话绝不串词。
   - 第二级按 STT 能力透传：若当前 `SttProvider` 返回原生 Diarization 说话人 ID，则展示为 `远端-1`、`远端-2`，支持会中/会后映射人名别名并存入 `roso.sqlite` 与 `meta.json`。
2. **双写持久化**：每条发言到达 `committed` 定稿态后，先写入工作区 `.roso/roso.sqlite` 的 `transcript_turns` 表与 FTS5 索引，随后增量追加到 `transcript.md`：

```markdown
### [00:03:12] 远端-1 (张三) {#turn-014}

First let's align on storing settings and meetings in SQLite.

> 译：我们先对齐把设置和会议数据存入 SQLite 的方案。
<!-- roso:turn id=turn-014 track=remote startMs=192000 endMs=197400 -->
```

> 注：实时翻译默认关闭（`translation.enabled = false`），未开启时省略 `> 译：` 行。

---

## 3. 按需实时翻译流水线

- **默认不翻译**：新建会议默认关闭翻译；用户可在 Web 设置页配置全局偏好，或在会中顶部栏随时开启并选择 `targetLang`（目标语言）与翻译范围（仅远端 / 全部说话人 / 自动跳过同语种）。
- **增量翻译回填**：仅在句末 `committed` 后异步调用 `LlmProvider`（默认走 Magpie 或用户在设置页指定的轻量翻译模型），携带 `glossary.md` 热词表与前 2 句上下文完成翻译，按 `turnId` 写入 `roso.sqlite`、推送前端双语流并更新 `transcript.md`。

---

## 4. 会中核心：单写者 Workspace 与「划选写 Note → AI 修改」

### 4.1 单写者架构（AI Single-Writer）与数据模型

`roso` 采用**「用户只读审阅 + 划选写 Note 指挥 AI 修改」**的单写者模型：所有对 `WorkspaceDocument` 的增删改统一由 AI 编排器通过 Tool Call 完成。因此无需复杂的富文本协同冲突合并或锁机制，界面始终整洁稳定。

```ts
interface WorkspaceDocument {
	meetingId: string
	revision: number
	executiveSummary: {
		overview: string
		decisions: string[]
		actionItems: Array<{ id: string; text: string; owner?: string; done: boolean }>
	}
	timelineNodes: Array<{
		nodeId: string // 如 "node-01"
		timeLabel: string // 如 "14:00 - 14:08"
		title: string
		blocks: WorkspaceBlock[]
	}>
}

type WorkspaceBlock =
	| { blockId: string; type: 'markdown'; content: string; anchors: string[]; revision: number }
	| {
			blockId: string
			type: 'list'
			style: 'bullet' | 'ordered' | 'checklist'
			items: Array<{ text: string; checked?: boolean }>
			anchors: string[]
			revision: number
	  }
	| {
			blockId: string
			type: 'diagram'
			syntax: 'mermaid'
			code: string
			caption?: string
			anchors: string[]
			revision: number
	  }
	| {
			blockId: string
			type: 'wireframe'
			title: string
			layout: WireframeNode
			anchors: string[]
			revision: number
	  }

interface UserAnnotation {
	id: string
	meetingId: string
	targetScope: 'transcript' | 'workspace'
	targetId: string // turnId 或 blockId / nodeId
	selectedText: string // 用户划选的原文片段
	note: string // 用户填写的修改指令或补充批注
	status: 'pending' | 'revising' | 'applied'
	createdAt: string
}
```

### 4.2 Magpie `group/workflow` 的 Workspace Tool Call 集合

默认通过本机/配置网关 **Magpie** 调用 **`group/workflow`** 模型，暴露以下结构化工具：

| Tool 名称                  | 作用与行为                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `append_timeline_node`     | 当会议推进到新议题或新时间段时，在时间线末尾创建新节点（`title`、`timeLabel`）                          |
| `add_block`                | 在指定 `nodeId` 下追加文字、列表、Mermaid 图表或线框图（`Wireframe DSL`）块，附带 `anchors`（`turnId`） |
| `update_block`             | **回溯丰富或按用户 Note 修改既有块**（补充细节、纠正结论、将零散列表升格为流程图或线框图）              |
| `remove_block`             | 合并冗余内容或根据用户 Note 删除错误块                                                                  |
| `read_block`               | 按 `blockId` 读取历史块完整内容（配合紧凑纲要节省上下文 Token）                                         |
| `update_executive_summary` | 更新顶部全局总览、关键决策与实时 Action Items                                                           |
| `correct_transcript_term`  | 根据用户对转录文字写的 Note，批量修正专有名词/说话人显示并可选加入 `glossary.md`                        |
| `resolve_annotation`       | 标记某条 `UserAnnotation` 已处理完毕（`status = 'applied'`），附带简短修订说明反馈给 UI                 |
| `mark_turns_processed`     | 推进已消化转录游标，保证周期任务断点续跑不漏句                                                          |

### 4.3 周期任务与用户 Note 任务的统一串行队列

```mermaid
sequenceDiagram
    participant U as 用户界面 (划选写 Note)
    participant T as MAI 转录定稿流
    participant Q as 单会议串行编排队列
    participant M as Magpie (group/workflow)
    participant DB as roso.sqlite + workspace.md

    T->>Q: 定稿字幕持续累积 (达到周期窗口 90~180s 或字数阈值)
    U->>Q: 选中文字提交 Note (高优先级插队到下一执行槽)
    Note over Q: 同一场会议始终单并发执行，杜绝 revision 踩踏
    Q->>DB: 组装稳定前缀 + Workspace 紧凑纲要 + 待处理 Notes + 增量转录
    Q->>M: generateWithTools (多步 Tool Call)
    M-->>Q: update_block / add_block / resolve_annotation ...
    Q->>DB: 事务写入 roso.sqlite + 节流刷新 workspace.md / context.md
    DB-->>U: WS 推送增量 Patch 与批注已完成状态 (块高亮提示)
```

1. **高优响应用户 Note，零并发冲突**：周期性自动整理（Periodic Tick）与用户划选批注（Note Revision）共用同一场会议的**单并发串行队列**。用户提交 Note 后立即排入队首（若当前正好有一轮推理在跑，等该轮结束后立刻执行 Note 修订），既响应迅速又绝不发生并发覆盖。
2. **Magpie Prefix KV Cache 稳定设计**：
   - 系统提示词、Tool Schema 与会前基础背景保持字节级静态，置于消息最前端；
   - 动态变化的 `# Current Workspace Outline`、`# Pending User Notes` 与 `# New Transcript Turns` 仅附在尾部用户消息中；
   - 超长会议（120+ 轮）通过滚动归档窗口裁剪已消化的早期逐字稿，保证 2 小时以上会议延迟平稳、上下文不溢出。

---

## 5. 会中 Copilot 问答与会后成稿广播

- **会中 Copilot**：独立只读问答通道（调用 Magpie `group/workflow`），读取当前 `Workspace Outline`、相关转录与 `context.md` 流式回答；用户可在某条回答上一键点击「让 AI 加入时间线」，自动生成一条 `UserAnnotation` 交由编排队列落入 Workspace。
- **会后收尾与生命周期事件广播**：
  1. 点击「结束会议」后，Daemon 停止 Helper 推流并封口 `audio/*.wav`。
  2. 执行最后一次尾部转录与未决 Note 收口，随后调用 `group/workflow` 生成结构清晰的终版 `notes.md`，将会议状态置为 `completed`。
  3. 会后用户在复盘阅读时，**依然可以在 `workspace` 或 `notes` 上选中文字写 Note 让 AI 继续精修纪要**。
  4. 编排器在 `pre:prepare`、`live:transcript-turn`、`live:workspace-tick`、`post:completed` 等节点向 `PluginHost` 广播事件，无缝衔接单会议与跨会议插件生态（见 [04-plugin-system.md](./04-plugin-system.md)）。
