# 02 · 音频采集、MAI 实时转录与 AI Workspace 编排

> 本文档定义 `roso` 从 macOS 双轨采集、Daemon 后台常驻保活、经 Larky Gateway 转发的 `MAI-Transcribe-2 / 2.5` Buffer-to-Batch 双轨转录与上屏，到按需翻译、Magpie `group/workflow` 驱动的周期性 Workspace 演进与**「用户划选写 Note → AI 定向修订」**完整技术流水线。Buffer-to-Batch 实时时间线架构详设见 [06-buffer-to-batch-timeline.md](./06-buffer-to-batch-timeline.md)。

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

## 2. 实时转录与高精校准：Larky Gateway MAI 双擎架构

### 2.1 Larky Gateway 鉴权与安全边界

所有 Azure MAI 流量统一经 **Larky Gateway** 转发（由 Larky 网关使用云端 Managed Identity 向 Azure 换签 Entra 令牌），`roso` 服务端不再直连 Azure 资源或调用本机 `az` CLI：

- **凭证解析链**：优先读取 `~/.roso/app.sqlite` 用户配置，其次读取环境变量 `LARKY_MAI_BASE_URL` / `LARKY_API_KEY`，两者均为空时自动回退读取 `~/.config/larky/keys/roso.env`（`0600` 权限，仅驻留本机，不入 Git）。
- **URL 校验与重定向防护**：严格校验网关 Base URL 仅允许 `https://` 或本机回环 `http://127.0.0.1` / `http://localhost`，拒绝 URL 内嵌凭证（userinfo）及云元数据地址（如 `169.254.0.0/16`）；批处理请求强制 `redirect: 'manual'` 拒绝 3xx 重定向；`api-key` 仅驻留 Daemon 服务端，接口仅向前端暴露 `hasMaiApiKey` 与来源标记。

### 2.2 双擎协同链路（`MAI-Transcribe-2-Streaming` + `MAI-Transcribe-2.5`）

由于 `MAI-Transcribe-2.5` 当前仅提供高速文件/分片接口（尚未开放 Streaming 部署），`roso` 经 Larky Gateway 组合两代模型实现「毫秒级实时看 + 高精度说话人区分与热词校准」：

1. **实时流式引擎（`MAI-Transcribe-2-Streaming`）**：
   - 连接 `${maiBaseUrl -> wss/ws}/mai/v1/realtime?intent=transcription`（Header：`api-key: <apiKey>`），为 `mic` 与 `remote` 分别建流。
   - `onopen` 发送 `session.update`（`type: 'transcription'`，`format: { type: 'audio/pcm', rate: 16000 }`，`transcription: { model: streamingDeployment }`，`turn_detection: null`），收到 `session.updated` 后持续推送 `input_audio_buffer.append`，由本地 VAD 静音检测触发 `input_audio_buffer.commit`（静默忽略 `input_audio_buffer_commit_empty`）。
   - 实时消费 `*.intermediate` / `*.delta`（草稿流动）与 `*.completed`（句末初稿），第一时间驱动前端展示、按需翻译与周期 Workspace 演进。
2. **高精校准与多人分离引擎（`MAI-Transcribe-2.5` Fast Transcription）**：
   - 调用 `${maiBaseUrl}/speechtotext/transcriptions:transcribe?api-version=2025-10-15`（POST `multipart/form-data`，Header：`api-key: <apiKey>`，`redirect: 'manual'`），在阶段检查点或会后收口时上传 `audio/remote.wav`（及 `mic.wav`）精修定稿。
   - **实测验证通过的 `definition` 参数契约与硬性避坑约束**：

     ```json
     {
       "diarization": { "enabled": true },
       "phraseList": { "phrases": ["Rosō", "Magpie", "MAI-Transcribe-2.5"] },
       "enhancedMode": { "enabled": true, "model": "MAI-Transcribe-2.5" }
     }
     ```

     - **严禁传 `diarization.maxSpeakers`**：MAI 接口目前会直接返回 HTTP 400 `"maxSpeakers is not supported for MAI transcription yet."`，只传 `{"enabled": true}` 即可自动精准区分 `speaker: 0, 1, ...`。
     - **不传多语种 `locales` 数组**：`enhancedMode` 指定模型时传超过 1 个 locale 会返回 HTTP 400 `"Enhanced mode with model requires at most one locale."`；**直接省略 `locales` 字段**即可原生激活 65 语种自动识别（LID）与中英混说（Code-Switching），自动为每句标注 `"locale": "zh"` / `"en"` 与毫秒级 `offsetMilliseconds`。
     - **热词注入字段为 `phraseList.phrases`**：将工作区 `glossary.md` 热词表直接映射进 `phraseList.phrases`（最高支持 10,000 词），实测对专有名词拼写与连字符格式纠偏立竿见影。

### 2.3 Buffer-to-Batch 时间线与非破坏式多轨模型（Schema v13）

完整架构设计、水位规划、隐私边界与退化矩阵见 [06-buffer-to-batch-timeline.md](./06-buffer-to-batch-timeline.md)。核心职责分层如下：

1. **四层职责与非破坏式多轨模型（Schema v13）**：
   - **采集与原声层**：`mic`（我）与 `remote`（远端）独立落盘 `16kHz / Mono / Int16LE` WAV，打开期支持基于 `pread` 的开放态原声切片与授权区间追踪（`muted` 静音/闭麦区间以零块写回 `meeting_capture_journal`，绝不越过闭麦边界拼接）。
   - **缓冲与批量上屏层（Buffer-to-Batch）**：实时流式 STT 仅驱动顶部非持久化实时字幕舞台（`LiveStageBuffer`），并为 `TrackWatermarkBuffer` 提供句末标点与静默信号；触发点到达时，`MeetingBatchCoordinator` 从开放 WAV 精确截取带左上下文的授权片段，提交至 `MAI-Transcribe-2.5`（或 `local_only` 隐私下的本机 `Kiwy` Batch STT），经 `TimelinePublisher` 原子写入不可变 **Take 0 块（`meeting_media_blocks`）**、多轨车道与 `meeting_capture_journal`，实现标点、说话人分离与专词一步到位。已彻底移除常驻本地 ATD（`turn-detection/default`）、ForcedAligner（`alignment/default`）与停录 10s 返工引擎。
   - **Kiwy 本地声学层（`diarization/default`）**：Daemon 通过 `[uint64 LE startSample][Int16LE PCM]` 二进制帧流式推送至 `WS ws://127.0.0.1:37070/v1/audio/diarization/realtime`（Nemotron 约 `142 MB` 常驻显存，较移除 ATD 前下降 ~97%），提供轻量级换人边界线索与声纹匹配；并支持通过 `POST /v1/audio/decisions`（`audio-decision/default`）按需异步补充语气/冲突标签。Rosō 仓内零 Python ML 代码与权重。
   - **纯函数合成器与按需局部重转录**：所有编辑与推演以独立轨道落库（`asset` / `acoustic.diar` / `cut.auto` / `cut.ai` / `cut.user` / `timing.align` / `take.asr` / `take.external` / `text.user`），由纯函数 `composeTimeline()` 投影到只读物化表 `transcript_turns` 与 `transcript.md`；内部诊断分（`confidence` / `flags`）严格留在后端。用户仍可在复盘时通过 `compute/localizedAsr.ts` 对任意受保护外单段（支持 ≤ 120s 分片）按需发起局部 `take.asr` 重转录。
2. **物化持久化与派生刷新**：实时阶段优先单事务写入 `meeting_media_blocks` + `meeting_timeline_lanes` + `transcript_turns`，将全量 `transcript.md` 与 FTS 派生刷新延后至封口或显式导出：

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
- **独立并行翻译通道与增量回填**：句末 `committed` 后投递至独立 `translationLanes` 并发队列（默认上限 3，与主 LLM 的串行 Workspace/批注队列完全解耦并行），调用专用 `translationLlm`（默认本机 Magpie `group/coding`，`reasoningEffort: low`）并携带 `glossary.md` 热词表完成翻译；回写前按最新 `turnId` 合并，避免覆盖主模型并发执行的说话人/术语修正，切换目标语言或关闭翻译时立即递世代数丢弃过期结果。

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
