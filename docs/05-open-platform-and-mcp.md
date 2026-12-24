# 05 · 开放会议平台、MCP 协议与全周期演进设计

> 本文档定义 `roso` 作为**开放 AI-Native 会议基座（Open Meeting Substrate）**的产品演进方向与工程契约：围绕**会前（Pre-meeting）→ 会中（In-meeting）→ 会后（Post-meeting）**全生命周期组织能力，通过 **MCP（Model Context Protocol）** 与轻量 HTTP/CLI 接口向外部 Agent 与自动化脚本双向开放，并坚持**克制字段、高可扩展（YAGNI）**的演进原则。配套总览见 [01-architecture.md](./01-architecture.md)、[02-audio-and-ai-pipeline.md](./02-audio-and-ai-pipeline.md)、[04-plugin-system.md](./04-plugin-system.md) 与 [06-buffer-to-batch-timeline.md](./06-buffer-to-batch-timeline.md)。

---

## 1. 产品定位与核心设计原则

`roso` 定位为公开领域的**下一代个人与开放会议智能平台**，聚焦「在 AI 能力全面就绪的环境下，会议从会前准备、会中协同到会后执行应如何被原生重构」。

### 四项基本原则

1. **全周期原生（Pre → Live → Post）**：会议不再始于按下录制、止于生成摘要。
   - **会前**：零摩擦预装认知——日程排期、参会人背景、关联议题与个人热词在开会前自动就绪；
   - **会中**：AI 单写者 + 低打扰增幅——实时双轨转录、跨语种同传与结构化时间线推进，人通过划选批注（Note）掌舵；
   - **会后**：资产复用与执行闭环——结构化纪要、决策演化、跨会议检索与外部工作流自动流转。
2. **开放会议基座（Open Meeting Substrate）**：`roso` 不把用户锁死在封闭生态内，也不硬编码绑定特定的日历、邮箱或任务软件。`roso` 专注做好**高可靠双轨音频采集、本地 AI 单写者状态机、结构化存储与 Markdown/SQLite 知识库**；上下游生态通过**标准 MCP Server + 薄 REST API + CLI** 与用户自有的外部 Bot、定时任务和 Agent 无缝互联。
3. **先打通接入，再叠加体验（MCP First）**：优先通过 MCP 开放会前写入（Ingress）与会后读取/回写（Egress），让外部定时同步 Bot 与个人整理 Agent 先跑起来；真实使用闭环跑通后，再按实际痛点渐进深化 AI 体验。
4. **字段极度克制，通用槽位扩展（YAGNI）**：拒绝在早期一次性堆砌大量难以维护的业务表与孤立字段。仅新增最刚需的少量索引列，其余扩展属性一律收口到通用 `metadata` 扩展槽与既有 Markdown 载体（`context.md`、`notes.md`、`workspace.md`）。

---

## 2. 全周期开放拓扑

```mermaid
flowchart LR
    subgraph PreAgents["会前外部 Bot / Cron / Agent"]
        CalSync["日程同步脚本<br/>(每日写入今日排期/参会人)"]
        PrepAgent["会前研究 Agent<br/>(注入项目近况/历史资料)"]
    end

    subgraph Roso["Rosō Local Daemon (:37068)"]
        MCP["Embedded MCP Endpoint<br/>(POST /mcp · Streamable HTTP JSON-RPC 2.0)"]
        HTTP["Stateless Substrate REST API<br/>(/api/meetings/*, /audio, /compute/transcribe, /transcript, /notes, /documents/*)"]
        Core["单写者状态与无状态计算内核<br/>Stage-Free CRUD + Capture Lock + Bounded Compute"]
        Vault["本地存储双核<br/>roso.sqlite (Schema v13 NLE + Journal) + .md / audio/"]
        MCP -->|"Allowlisted Loopback HTTP Only"| HTTP
        HTTP <--> Core <--> Vault
    end

    subgraph PostAgents["会后外部 Agent / 工作流 (含外部 WorkIQ / KB)"]
        DigestAgent["日报 / 晚间复盘 Agent<br/>(二次 ASR + 融合 + 外部核实深报写回)"]
        TaskAgent["待办执行 Bot<br/>(同步任务并回写 done)"]
    end

    CalSync -->|"upsert_meeting"| MCP
    PrepAgent -->|"put_meeting_doc(kind=context)"| MCP
    MCP <--|"list_meetings / get_meeting_audio / compute_transcribe"| DigestAgent
    DigestAgent -->|"put_transcript / put_notes / put_meeting_doc(kind=report)"| MCP
    MCP <-->|"list_actions / set_action_status"| TaskAgent
    MCP -.->|"patch_meeting_metadata"| PostAgents
```

### 与既有插件系统的边界分工

- **仓内插件系统（[04-plugin-system.md](./04-plugin-system.md)）**：面向由用户在 `roso` UI 内部触发的**确定性产物生成**（如 `.pptx` 幻灯片、PDF 报告、格式化导出），受 `PluginHost` 沙箱与声明式 UI 渲染协议托管。
- **无状态会议基座与 MCP/CLI（本文档）**：面向外部独立运行的 **Bot、定时任务、Shell 脚本与通用 Agent 宿主**。`roso` 保持为纯净的本地会议基座，**不内置 WorkIQ CLI 或外部知识库表**；外部 Agent 负责二次转录融合、WorkIQ/外部知识库实体核实，再通过版本化 REST / MCP / CLI 将结果与深度报告（`kind="report"`）写回 `roso`。

---

## 3. 无阶段版本化数据模型（Schema v11）

在 Schema v8–v10（排期、`external_key`、结构化 `attendees`、`people` 人物目录、`metadata`）基础上，Schema v11 引入**无阶段乐观并发（CAS）版本号**与**类型化会议文档（`meeting_docs`）**：

- **`meetings` 新增列**：`meta_revision`、`transcript_revision`、`doc_generation`（用于采集定稿与并发写隔离）、`base_hashes_json`（三方云同步脏区基线）。
- **`meeting_documents` 新增列**：`notes_revision`、`workspace_revision`。
- **新增表 `meeting_docs` 与 `meeting_doc_tombstones`**：
  - 统一承载 `context`（会前背景，投影回 `context.md` 并喂入 live STT 热词）、`report`（外部核实深报，如 WorkIQ 报告）、`asr-diff`（多模型二次 ASR 对比摘要）、`note`（补充复盘笔记与简报）；
  - 每份文档按 `(meeting_id, slug)` 唯一标识，具备单调递增 `revision`（删除时在 `meeting_doc_tombstones` 记录 `last_revision` 防云同步复活）；
  - 体积上限：单份 `<= 128 KiB`，单场会议合计 `<= 512 KiB`；内容直接写入 `meetings_fts` 全文索引并随 `SyncedMeetingBundle` v2 按 slug 细粒度同步。
- **阶段自由写语义（Stage-Free）**：
  - 会前（`pre`）/ 会中（`live`/`paused`）/ 会后（`completed`）仅作为产品呈现阶段，代码层不再以 `status === 'pre'` 锁死元数据或文档编辑；
  - 只要 `!lifecycle.recordingActive`（非实时录制采集窗口），元信息、`status`（`pre`↔`completed`）、逐字稿、结构化纪要与 `meeting_docs` 均可自由读写；实时采集生命周期命令（`start`/`pause`/`resume`/`end`/`discard`）仍由 `MeetingOrchestrator` 独占。

---

## 4. 无状态计算与版本化 REST 子资源契约

**核心不变量**：所有外部脚本、CLI 与 MCP Server **一律通过本地 Loopback Daemon HTTP API（默认 `http://127.0.0.1:37068`）读写数据，严禁外部进程直接打开 `roso.sqlite`**。

### 4.1 关键接口分组

1. **安全键解析与列表**：
   - `GET /api/meetings/by-external-key?key=<key>`：通过 Query 参数安全解析含 `/`、`:`、`%` 的外部幂等键；
   - `GET /api/meetings`：支持 `q`、`status`、`series`、`tag`、`scheduledFrom`/`scheduledTo`、`createdFrom`/`createdTo`、`updatedSince` + 稳定游标 `cursor`、`sort`；响应含 `lifecycle`（`recordingActive`、`starting`、`finalizing`、`notesReady`）与各子资源版本号。
2. **音频描述与无状态纯计算二次 ASR**：
   - `GET /api/meetings/:id/audio`：零副作用检查 `mic`/`remote` 轨道是否具备本地可计算的 PCM16 16kHz WAV（区分 `local_wav` / `local_m4a` / `remote_blob` / `missing`，绝不触发云端懒下载），返回 `durationMs`、`audioEtag` 与 `configuredEngines`；
   - `POST /api/meetings/:id/compute/transcribe`：**100% 无状态纯计算**（零会议/逐字稿/同步写操作，仅记录 `usage_events`）。支持 `track`（`mic`\|`remote`）、`engine`（`mai`\|`kiwy`\|`gemini`）、`fromMs`/`toMs`（单次上限 30 分钟）、`hotwords`、`language`。按静音窗口切分 `<= 10 MiB` 临时 WAV 片（`0600`，`finally` 必清理），受有界信号量保护（并发 2、排队 6，超限返回 `429 COMPUTE_BUSY`），客户端断连即刻 `AbortSignal` 取消。
   - **数据驻留透明与隐私守卫**：`kiwy` 仅走本机 Loopback（`:37070/v1`）；`mai` 与 `gemini` 会将切片发送至用户已配置的外部云端网关。对 `privacyMode === 'local_only'` 的会议，云端引擎请求一律 fail-closed 返回 `403 AUDIO_CLOUD_FORBIDDEN`，且云端同步引擎禁止上传其音频文件（`0` 字节出境，见 [06-buffer-to-batch-timeline.md](./06-buffer-to-batch-timeline.md)）。
3. **版本化子资源（CAS 乐观锁，冲突返回 `409` 含 `currentRevision`）**：
   - `GET / PUT / PATCH /api/meetings/:id/transcript`：`PUT` 强制 `ifMatchRevision` + `completeSnapshot: true`（默认防误删音轨，需显式 `allowTrackDrop: true`）；`PATCH` 支持 `update_turn` / `delete_turn` / `insert_turn` / `replace_window`（`1..500` ops）；实时录制中一律返回 `409 RECORDING_ACTIVE`；
   - `GET / PUT /api/meetings/:id/notes`：`PUT` 强制 `ifMatchRevision`，原子同步 `notes` 与 `workspace.executiveSummary`、继承历史待办 `done` 状态并清除 `notesStale`；
   - `GET /api/meetings/:id/documents`（轻量摘要列表，可按 `kind` 过滤）与 `GET / PUT / DELETE /api/meetings/:id/documents/:slug`（`DELETE` 强制 `ifMatchRevision` 并写 tombstone）。
4. **元信息、待办、人物目录、分类与词表**：
   - `PUT /api/meetings/upsert`、`PATCH /api/meetings/:id`（支持 `status: 'pre'|'completed'` 与可选 `ifMatchRevision`）、`GET /api/actions`、`PATCH /api/meetings/:id/actions/:actionId`、`POST /api/glossary/terms`、`/api/people*`、`/api/tags*`、`/api/series*`、`/api/search`。

---

## 5. MCP Server 与 100% 对等脚本化 CLI

### 5.1 运行时架构与安全边界

- **实现形态**：位于 `apps/web/src/mcp/`，以无状态 **Streamable HTTP JSON-RPC 2.0** 端点直接挂载在本地 Rosō Daemon 的 `POST /mcp`（默认 `http://127.0.0.1:37068/mcp`），**随 Daemon 自动启停**。
- **Loopback 隔离与路由白名单**：
  - `POST /mcp` 严格校验 `Host` 与 `Origin` 仅限 Loopback，请求体上限 `4 MiB`，内部客户端禁用 HTTP `3xx` 重定向；
  - 路由白名单仅开放 `/api/meetings*`（含 `/by-external-key`、`/audio` 描述符、`/compute/transcribe`、`/transcript`、`/notes`、`/documents*`、`/markdown/*`、`/actions/*`）、`/api/tags*`、`/api/series*`、`/api/people*`、`/api/actions*`、`/api/search` 与 `/api/glossary*`；**严禁暴露原始 `/audio/:track` 二进制下载、`/api/settings*`、`/api/sync*`、`/api/providers*`、录制启停控制或 `~/.roso/app.sqlite` 凭据**；
  - 业务错误与 CAS 冲突统一通过 `isError: true` 返回结构化 JSON `{ error, message, status, currentRevision?, details? }`。

### 5.2 34 个 MCP Tools 与 7 个只读 Resources

已正式下线旧版 `append_meeting_context`（由类型化 `list_meeting_docs` / `get_meeting_doc` / `put_meeting_doc` / `delete_meeting_doc` 取代），完整 34 个 Tool 清单与参数契约以仓内对外技能文档 [skills/roso-mcp/SKILL.md](../skills/roso-mcp/SKILL.md)（同时作为 `roso://guide.md` 实时对外暴露）为准：

- **只读 Resources（单次上限 `256 KiB` UTF-8）**：
  - `roso://guide.md`、`roso://glossary.md`
  - `roso://meetings/{id}/context.md`、`notes.md`、`workspace.md`、`transcript.md`
  - `roso://meetings/{id}/docs/{slug}.md`（直接读取任意类型化 `meeting_doc`）

### 5.3 100% 对等脚本化 CLI（[apps/web/src/cli/index.ts](../apps/web/src/cli/index.ts)）

所有 REST / MCP 能力均提供对等 CLI 子命令，统一支持 `--json`、`--file`、`--stdin`、`--if-rev <n>`、`--url <daemonUrl>`，且 HTTP `409` 统一返回 **退出码 `2`** 便于脚本确定性重试：

- `roso meetings list|resolve|show|create|upsert|update|start|pause|resume|end`
- `roso audio inspect <idOrKey>`
- `roso compute transcribe <idOrKey> --track mic|remote --engine mai|kiwy|gemini`
- `roso transcript get|put|patch`、`roso notes get|put`、`roso docs list|get|put|rm`
- `roso actions list|set`、`roso people list|upsert|delete`、`roso tags ...`、`roso series ...`、`roso glossary get|add`、`roso search`、`roso plugins list|run`

配套晚间复盘参考脚本见 [skills/roso-mcp/scripts/evening-recap-workflow.sh](../skills/roso-mcp/scripts/evening-recap-workflow.sh)。

---

## 6. 端到端外部 Agent 协作流

```mermaid
sequenceDiagram
    participant Cron as 会前日程/研究 Bot
    participant MCP as Daemon /mcp (Streamable HTTP)
    participant Daemon as Rosō Daemon + Vault
    participant User as 用户 (Web UI)
    participant PostBot as 会后整理 Agent

    Note over Cron,Daemon: 会前准备 (Pre-meeting)
    Cron->>MCP: upsert_meeting(externalKey="cal:101", title, scheduledStartAt, attendees, agenda)
    MCP->>Daemon: PUT /api/meetings/upsert
    Cron->>MCP: append_meeting_context(sectionId="prep-brief", content="历史背景与关联文档摘要")
    MCP->>Daemon: PATCH /api/meetings/:id (写入 context.md)

    Note over User,Daemon: 会中录制 (In-meeting)
    User->>Daemon: 在「待开 / Up Next」卡片点击「开始录制」
    Daemon->>Daemon: 自动合并 glossary.md + attendees 姓名作为本场 STT 热词
    Daemon->>Daemon: 双轨转录 + 单写者 Workspace 实时演进 + 划选 Note 修订

    Note over Daemon,PostBot: 会后闭环 (Post-meeting)
    User->>Daemon: 结束会议（status=completed，异步合成 notes.md）
    Daemon-->>Daemon: 校准与合成完成 → lifecycle.finalizing=false, notesReady=true
    PostBot->>MCP: list_meetings(status="completed", updatedSince=lastCursor)
    MCP-->>PostBot: 仅归档 lifecycle.notesReady && !metadata.archivedAt 的会议
    PostBot->>MCP: get_meeting(id, include=["meta","notes","actions"])
    PostBot->>PostBot: 汇总生成外部文档 / 推送外部任务系统
    PostBot->>MCP: set_action_status(id, actionId, done=true) & patch_meeting_metadata(archivedAt)
```

---

## 7. 三阶段演进路线与明确搁置项

### Phase 1：MCP 优先与会前/会后开放闭环（当前焦点）

- **数据层**：`vaultSchema.ts` 顺序迁移升级至 Schema v8（仅 `meetings` 表 5 字段 + 2 部分索引，0 新表）、`SyncedMeetingBundle` 显式扩展与冲突消解，以及 `context.md` 受控尾区持久化与 FTS5 同步。
- **服务层**：Daemon 补齐 `PUT /api/meetings/upsert`（幂等结构化建会/更新）、`PATCH /api/meetings/:id`（扩展排期/参会人/`metadata`/受控段落写入）、`POST /api/glossary/terms`（原子去重追加）、`GET /api/meetings`（`lifecycle` 就绪态与稳定游标）、`GET /api/meetings/:id`（按需裁剪）、`GET /api/actions` 与队列化的幂等 `PATCH /api/meetings/:id/actions/:actionId`。
- **开放层**：实现 Daemon 内置 `apps/web/src/mcp/`（随 Daemon 自动启停的 Streamable HTTP `/mcp` 端点，10 个核心 Tool + 6 个受限 Markdown Resource + `initialize.instructions` 自描述，强制 Loopback Host/Origin 与路由白名单）及高频自动化 CLI 子命令；对外分发技能位于 `skills/roso-mcp/SKILL.md`。
- **界面与热词联动**：`MeetingsView` 顶部新增紧凑的「待开会议 / Up Next」分区展示外部写入的 `pre` 会议；开录时自动将 `attendees` 姓名并入本场 STT/翻译热词。

### Phase 2：会前 / 会中 / 会后 AI 原生体验深化（纯音频 + 文本）

在外部 Agent 接入闭环验证稳定后，聚焦纯音频与文本主干的 AI 体验提升：

- **会前**：
  - 一键生成 **30 秒会前简报（Precap）**：基于同系列历史结论、未闭环待办与 `context.md` 提炼 3–4 条要点；
  - **无痕隐私模式（Ephemeral）**：会中正常实时辅助，会后仅保留终版 `notes.md` 并自动清理原始音频与完整逐字稿。
- **会中**：
  - **Live Interpret 2.0**：语音同传与左栏双语字幕同源输出（消除眼耳不一致）、支持 `Live / Accurate / Concise` 风格与播报倍速、原声自动压低（Ducking）、右栏「发言辅助 + 回译预览」以及紧凑悬浮字幕条；
  - **活议程追踪与决策表达块**：基于 `agenda` 在中央 Workspace 自动追踪议程进展，扩展 `comparison`（对比表）与 `decision`（决策卡）单写者块；
  - **Off-the-Record 一键私密暂停 / 抹除最近 N 分钟**；
  - **副语言信号融入编排器**：将 Kiwy 本地情绪/冲突/犹豫高分信号传入编排器上下文与时间轴高光点，配合 AI 主动性档位（静默/克制/积极）。
- **会后**：
  - **可定制纪要模板（支持绑定周期系列）** 与 **全局一键语言切换**；
  - **跨会议决策演化状态机**：重构 `Vault AI` 跨会推理，显式输出演化链与状态分级（`已确认 / 倾向 / 未决 / 证据缺口`）；
  - **低置信度/高分歧片段内联核对高亮**（一键回听原声并修正沉淀至 `glossary.md`）与 **外发脱敏自审**。

### Phase 3：按需验证后演进

- **本地 Audio Recap**：支持单场或跨会议生成可定制风格与时长的播客式通勤音频回听；
- **Outbound Webhooks**：当外部 Bot 从定时拉取演进为事件实时驱动时，按需补充 `meeting.completed` / `action.created` 签名推送；
- **系列级活文档**：为 `MeetingSeries` 维护持续增量更新的主账本 Markdown。

### 明确搁置（Deferred / Non-Goals）

- **会中视觉多模态（屏幕关键帧捕获 / 幻灯片 OCR / 画面理解）**：当前采集与多模态成本/链路条件尚不成熟，本轮路线图正式搁置，集中精力把音频 + 文本 + 开放 MCP 链路做透。
- **多人自由协同画板**：坚持 AI 单写者 + 划选批注范式，避免富文本多人并发编辑冲突。
- **重型企业治理面板**：保持个人与小团队本地优先的轻量安全模型。
