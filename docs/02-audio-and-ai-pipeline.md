# 02 · 音频采集、实时转录与 AI Workspace 编排

> 本文档定义 `roso` 从 macOS 音频采集、音频落盘与 STT 转录，到按需翻译、周期性 AI Workspace Tool Call 编排与 Markdown 增量落盘的端到端技术流水线。

---

## 1. 非侵入式双轨音频采集（参考 `mico`）

### 1.1 macOS Helper 架构演进

复用 `mico/apps/macos` 已验证的 **MyGo（Go + Swift `ScreenCaptureKit` & `CoreAudio`）** 架构，并在音频输出层做针对会议场景的关键升级：

| 维度           | `mico` 现有实现                                                      | `roso` 架构升级                                                                                                                                                      |
| -------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **系统采集层** | `SCStream` 同时订阅 `.audio` 与 `.microphone`                        | 保持非侵入 `SCStream` 双输入采集；支持切换「双轨模式（线上会议）」与「单轨纯麦模式（线下面对面）」                                                                   |
| **混音与推流** | `DualStreamPcmMixer` 混成单声道 `16kHz Int16LE`                      | **保留分轨独立推流**：`mic`（我）与 `remote`（系统音频）各自独立重采样为 `16kHz / Mono / Int16LE`（每帧 20ms~100ms），通过轻量二进制帧头区分轨道 (`trackId: 0x01 mic | 0x02 remote`) 推送 |
| **本地桥接**   | Loopback HTTP/WS Bridge（`/health`, `/open-permissions`, `/stream`） | 同款 Loopback Bridge + Origin 白名单校验，同时保留可配置端口与权限引导窗口（`permissionflow.Guide`）                                                                 |

### 1.2 音频落盘与断流兜底机制

```
macOS Helper ──(WS 双轨 PCM)──▶ Daemon AudioIngest
                                  ├──▶ 1. 增量写入 Vault: audio/mic.wav & audio/remote.wav
                                  ├──▶ 2. 实时电平计算 → 推送 Web UI 波形状态
                                  └──▶ 3. 按轨道送入 SttSession（含环形缓冲）
```

- **音频优先落盘**：只要录制处于开启状态，Daemon 收到 PCM 帧即刻顺序写入对应 WAV 文件（周期更新 RIFF Header 长度，防止异常退出导致文件损坏）。
- **网络/STT 断流兜底**：当外部 `SttProvider` 短暂断连或限流时，Daemon 将未发送的音频切片缓存在内存/临时环形队列中，UI 显式提示「转录重连中，本地录音正常保存」；重连成功后自动补发缓冲窗口，彻底保障会议录音零丢失。

---

## 2. 实时转录与说话人区分策略

### 2.1 物理分轨 + 按 STT 能力分级区分说话人

`roso` 结合**双轨物理隔离**与 **`SttProvider` 原生能力探测**实现说话人区分（Diarization），不在 v1 强行引入高延迟本地声纹聚类：

1. **第一级区分（100% 物理确定）**：
   - `track = mic` → 固定标注为 **「我（Me）」**。
   - `track = remote` → 标注为 **「远端（Remote）」**。
   - 两路音频分别维护独立的 STT 会话或独立通道，彻底消除双方插话时的声学串扰。
2. **第二级区分（视 `SttProvider.capabilities.supportsDiarization` 而定）**：
   - **支持说话人区分的 STT**：透传其返回的说话人标签，渲染为 `远端-1`、`远端-2`……并支持用户在会中/会后一键重命名为真实人名（持久化在 `meta.json` 的 `speakerAliases` 中，同步更新 `transcript.md`）。
   - **不支持说话人区分的 STT**：统一显示为 `远端`，仅通过 VAD 停顿与语义换段拆分发言块，不伪造不准确的说话人 ID。

### 2.2 字幕状态机与 `transcript.md` 增量持久化

每条发言（`TranscriptTurn`）经历以下生命周期：

1. **`interim`（流式草稿）**：STT 实时吐出的中间字词，通过 WS 推送到 Web UI 底部流动展示，不写入磁盘。
2. **`committed`（句末定稿）**：由 STT Endpointing / VAD 静音阈值触发定稿，分配全局单调递增 `turnId` 与精确音频偏移量（`startMs`, `endMs`）。
3. **落盘与索引**：定稿后立即追加写入会议目录 `transcript.md`，并同步写入 `.roso/index.sqlite` 的 FTS5 全文表。

```markdown
### [00:03:12] 远端-1 (张三) {#turn-014}

First let's align on the directory layout for raw audio files.

> 译：我们先对齐一下原始音频文件落盘的目录结构。
<!-- roso:turn id=turn-014 track=remote startMs=192000 endMs=197400 -->
```

> 注：未开启实时翻译时省略 `> 译：` 引用行。

---

## 3. 按需实时翻译流水线

- **默认关闭**：新建会议默认 `translation.enabled = false`，仅当用户在会前配置或会中顶部栏显式开启时才激活翻译链路，节省延迟与 Token 成本。
- **用户可配策略**：
  - `targetLang`：目标语言（如 `zh-CN`、`en`、`ja` 等）。
  - `scope`：翻译范围——「仅翻译远端」或「翻译全部说话人」。
  - `skipSameLanguage`：自动跳过源语种已等于目标语种的发言（例如目标中文时，纯中文发言不重复翻译）。
- **执行时机与上下文纠偏**：
  - 仅对到达 `committed` 状态且符合翻译策略的发言，异步提交给 `LlmProvider`（`translator` 快模型角色），附带本场 `glossary`（术语热词表）与最近 2–3 句发言作为指代上下文。
  - 译文通过 `turnId` 回填绑定到原发言下方，UI 呈现双语对照流，同时更新 `transcript.md` 对应段落。

---

## 4. 会中核心：AI 实时结构化 Workspace 与 Tool Call 编排

### 4.1 数据模型（`WorkspaceDocument`）

不同于自由像素坐标系，Workspace 是一棵**以时间线为骨架的强结构化文档树**：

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
		title: string // 阶段/议题标题
		lockedByUser: boolean // 用户锁定时 AI 不可修改该节点
		blocks: WorkspaceBlock[]
	}>
}

type WorkspaceBlock =
	| {
			blockId: string
			type: 'markdown'
			content: string
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }
	| {
			blockId: string
			type: 'list'
			style: 'bullet' | 'ordered' | 'checklist'
			items: Array<{ text: string; checked?: boolean }>
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }
	| {
			blockId: string
			type: 'diagram'
			syntax: 'mermaid'
			code: string
			caption?: string
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }
	| {
			blockId: string
			type: 'wireframe'
			title: string
			layout: WireframeNode
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }
```

> **线框图（Wireframe DSL）设计说明**：采用轻量的声明式组件树（`row` / `col` / `card` / `header` / `list` / `button` / `input`），前端即可渲染成清晰的低保真灰色线框图；落盘到 `workspace.md` 时直接序列化为 ` ```wireframe ` JSON/YAML 围栏，兼顾「可视化表达」与「v1 纯 Markdown 输出」。

### 4.2 AI 助手的 Workspace Tool Call 权限集

在每次周期性整理任务中，Daemon 向 `LlmProvider`（`workspaceOrganizer` 角色）暴露一组受控 Tool：

| Tool 名称                  | 权限与行为                                                                            | 关键约束                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `append_timeline_node`     | 当讨论进入新议题或明显时间阶段时，新增时间线节点                                      | 需给出简洁 `title` 与 `timeLabel`                                                                                   |
| `add_block`                | 向指定 `nodeId` 追加文字、列表、Mermaid 图表或线框图块                                | 必须附带来源发言 `anchors`（`turnId` 列表）                                                                         |
| `update_block`             | **回到此前节点修改/丰富既有块**（补充细节、纠正结论、将零散要点升级为流程图或线框图） | 校验 `lockedByUser === false` 与乐观锁 `expectedRevision`；锁定块被调用时返回明确拒绝提示，由 AI 改在旁侧新增补充块 |
| `read_block`               | 按 `blockId` 按需读取某个历史块的完整正文或 DSL                                       | 只读无副作用；配合紧凑 Workspace 纲要避免每轮全量传输大块内容                                                       |
| `update_executive_summary` | 滚动刷新顶部全局总览、关键决策与实时 Action Items                                     | 增量合并，不丢失已确认条目                                                                                          |
| `mark_turns_processed`     | 标记本次已消化的转录 `turnId` 区间                                                    | 保证断点续跑不漏句也不重复提取                                                                                      |

### 4.3 周期性调度、并发控制与 KV Cache 稳定

```mermaid
sequenceDiagram
    participant T as Transcript Stream
    participant S as Periodic Scheduler
    participant AI as LlmProvider (Organizer)
    participant WS as Workspace Store & MD

    T->>S: 新定稿发言累积 (字数/轮次)
    Note over S: 触发条件：到达周期窗口 (如 90~180s)<br/>或增量字数达阈值，且存在未消化发言
    S->>S: 串行锁：若上轮仍在跑，新发言合批排队
    S->>WS: 读取固定前缀 + Workspace Outline + 未消化增量转录
    S->>AI: 调用 generateWithTools (允许连续多步 Tool Call)
    AI-->>S: 返回 append_timeline_node / add_block / update_block
    S->>WS: 校验 lockedByUser 与 revision → 提交 Patch
    WS-->>T: WebSocket 增量推送到前端 ViewModel + 节流写入 workspace.md
```

1. **串行执行与背压合批**：同一场会议同一时间只允许 1 个周期整理任务在执行。若会议语速极快导致前序推理尚未结束，后续到达的转录自动合批到下一轮窗口，绝不并发踩踏 `revision`。
2. **KV Cache 友好的上下文组装**：
   - **固定前缀**（可命中模型厂商 Prompt Cache）：系统规范 + Tool Schema + 会前 `context.md`（议程与热词）。
   - **紧凑 Workspace 纲要**：仅传当前各 `nodeId` / `blockId` 的标题、类型、锁状态与前 120 字摘要；只有 AI 需要深度改写某个旧块时才通过只读 Tool `read_block` 拉取全文，避免长会后半程 Prompt 线性膨胀。
   - **滚动转录窗口**：已整理的旧发言只保留最近边界几句作为上下文衔接，新产生的未消化发言全量附带，保证 2 小时以上的长会依然稳定不超时。

### 4.4 `workspace.md` 序列化格式

每次 Patch 提交后，Daemon 节流（例如 1s 防抖）将当前 `WorkspaceDocument` 序列化写入会议目录下的 `workspace.md`：

````markdown
# 全局总览

本场围绕 Rosō 实时架构展开，已确定目录主权与双轨收音方案。

## 实时待办

- [ ] 完成双轨音频混流验证 (@我)

---

## 时间线

### 14:00 - 14:08 · 背景与产品边界 {#node-01}

<!-- roso:node id=node-01 locked=false -->

<!-- roso:block id=blk-01 type=list authored=ai rev=2 anchors=turn-001..turn-006 -->
- 明确本地优先运行，不接入任何会议软件内部 API
- 第一版统一输出标准 Markdown

<!-- roso:block id=blk-02 type=diagram authored=ai rev=1 anchors=turn-007..turn-012 -->
```mermaid
flowchart LR
  Helper --> Daemon --> Workspace
```
````

---

## 5. 会中 Copilot 问答与人工标记联动

- **人工即时标记（Highlight / Bookmark）**：用户在左栏点击某条转录打星或输入批注时，瞬间生成带音频时间戳的标记并追加到 `context.md`；在下一轮周期整理中作为「用户显式高权重信号」注入 Prompt，确保重点必然进入 Workspace 节点与终版纪要。
- **会中 Copilot**：独立并发通道（不阻塞周期 Workspace 队列），只读加载 `context.md` + `Workspace Outline` + 相关转录片段进行流式问答；支持用户点击「采纳到 Workspace」，将回答作为 `authoredBy: 'user'` 块插入指定时间线节点。

---

## 6. 会后收尾成稿（`notes.md`）与生命周期事件广播

点击结束会议后，Daemon 执行收尾流水线：

1. 优雅关闭 macOS Helper 采集流，刷新并封口 `audio/*.wav` 文件头。
2. 对剩余未消化的尾部转录触发一次最终 `Workspace` 收口整理。
3. 调用 `summarizer` 模型，融合 `context.md`（议程与人工批注）+ `workspace.md`（结构化时间线）+ 全局待办，生成面向阅读与分享的最终版 `notes.md`。
4. 更新 `.roso/index.sqlite` 状态为 `completed`，全程保留所有 `.wav` 与 `.md` 可回溯编辑、音文跳播或换模型重跑。

### 6.1 面向插件基座的生命周期事件派发点

为了让外部扩展天然融入会前/会中/会后数据流，编排器在关键节点向 `PluginHost` 广播标准化内部事件（细节见 [04-plugin-system.md](./04-plugin-system.md)）：

- **会前创建/开录前**：派发 `pre:prepare`，允许插件将补充议程或历史前情以受控建议方式注入 `context.md`。
- **会中字幕定稿**：派发 `live:transcript-turn`（携带 `TranscriptTurn`）。
- **会中周期整理完成**：派发 `live:workspace-tick`（携带增量 Patch 与最新 `WorkspaceDocument`）。
- **会后成稿完成**：派发 `post:completed`，并开放所有已注册 `post:action` 命令（如「生成 PPTX 演示文稿」）读取全量 `MeetingSnapshot`。
