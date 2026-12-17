# 05 · 开放会议平台、MCP 协议与全周期演进设计

> 本文档定义 `roso` 作为**开放 AI-Native 会议基座（Open Meeting Substrate）**的产品演进方向与工程契约：围绕**会前（Pre-meeting）→ 会中（In-meeting）→ 会后（Post-meeting）**全生命周期组织能力，通过 **MCP（Model Context Protocol）** 与轻量 HTTP/CLI 接口向外部 Agent 与自动化脚本双向开放，并坚持**克制字段、高可扩展（YAGNI）**的演进原则。配套总览见 [01-architecture.md](./01-architecture.md)、[02-audio-and-ai-pipeline.md](./02-audio-and-ai-pipeline.md) 与 [04-plugin-system.md](./04-plugin-system.md)。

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

    subgraph Roso["Rosō Open Meeting Substrate (Daemon :37068)"]
        MCP["MCP Server<br/>(roso mcp serve, stdio JSON-RPC 2.0)"]
        HTTP["Daemon HTTP API<br/>(/api/meetings/upsert, /api/actions ...)"]
        Core["单写者生命周期内核<br/>Pre (Up Next) → Live → Post"]
        Vault["本地存储双核<br/>roso.sqlite (Schema v8) + .md / audio/"]
        MCP -->|"转发至 Loopback HTTP"| HTTP
        HTTP <--> Core <--> Vault
    end

    subgraph PostAgents["会后外部 Agent / 工作流"]
        DigestAgent["日报 / 周报 / 归档 Agent<br/>(拉取决策与纪要)"]
        TaskAgent["待办执行 Bot<br/>(同步任务并回写 done)"]
    end

    CalSync -->|"upsert_meeting"| MCP
    PrepAgent -->|"append_meeting_context"| MCP
    DigestAgent -->|"list_meetings / get_meeting"| MCP
    TaskAgent <-->|"list_actions / set_action_status"| MCP
    PostAgents -.->|"patch_meeting_metadata"| MCP
```

### 与既有插件系统的边界分工

- **仓内插件系统（[04-plugin-system.md](./04-plugin-system.md)）**：面向由用户在 `roso` UI 内部触发的**确定性产物生成**（如 `.pptx` 幻灯片、PDF 报告、格式化导出），受 `PluginHost` 沙箱与声明式 UI 渲染协议托管。
- **MCP 开放接口（本文档）**：面向外部独立运行的 **Bot、定时任务与通用 Agent 宿主**，使 `roso` 成为外部智能体可直接读写的「会议记忆与执行底座」。

---

## 3. 克制的数据模型扩展（Schema v7 → v8，0 张新表）

对照当前生产基线 `apps/web/src/server/vaultSchema.ts`（`VAULT_SCHEMA_VERSION = 7`，包含 `meetings`、`meeting_documents`、`tags`、`meeting_tags`、`meeting_series`、`transcript_turns`、`annotations`、`plugin_runs`、`plugin_run_meetings`、`meetings_fts`、`vault_ai_threads`、`vault_ai_messages`、`vault_ai_fts`、`usage_events`、`sync_meta`、`sync_entities`、`sync_blobs`），Schema v8 **不新增任何业务表**，仅在 `meetings` 表增补 **5 个正交字段** 与 **2 个部分索引**：

| 新增列名（`meetings`） | SQLite 类型与默认值          | API / TS 字段名                      | 用途与克制边界                                                                                          |
| ---------------------- | ---------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `scheduled_start_at`   | `TEXT`（可空 ISO 8601）      | `scheduledStartAt?: string`          | 外部日历同步或手动排期的计划开始时间，用于「待开 / Up Next」排序与时间窗过滤                            |
| `scheduled_end_at`     | `TEXT`（可空 ISO 8601）      | `scheduledEndAt?: string`            | 计划结束时间（可选），供前端展示时长或会中提醒参考                                                      |
| `external_key`         | `TEXT`（可空）               | `externalKey?: string`               | 外部系统幂等键（建议 `<source>:<id>`，如 `cal:20261218-abc`），确保定时任务重复同步不重复建会           |
| `attendees_json`       | `TEXT NOT NULL DEFAULT '[]'` | `attendees?: MeetingAttendee[]`      | 轻量 JSON 数组 `Array<{ name: string; role?: string; email?: string }>`，用于会前识人与开录热词自动预热 |
| `metadata_json`        | `TEXT NOT NULL DEFAULT '{}'` | `metadata?: Record<string, unknown>` | **通用可扩展槽**：会议链接 `joinUrl`、来源标识、项目编号、外部笔记链接、Agent 归档回执等全量放于此列    |

### 3.1 索引与约束

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_meetings_external_key
    ON meetings (external_key)
    WHERE external_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_meetings_scheduled
    ON meetings (scheduled_start_at ASC)
    WHERE status = 'pre' AND scheduled_start_at IS NOT NULL;
```

- **部分唯一索引**：本地手动直接新建的会议 `external_key` 为 `NULL`，互不冲突；仅当传入非空 `externalKey` 时强制唯一。
- **`metadata` 合并与容量守卫**：更新 `metadata` 时采用**顶层 key 浅合并**（传 `null` 删除对应 key，未提及的 key 保留），单场会议 `metadata_json` 序列化体积上限设为 `64 KB`，避免外部 Bot 误写入超大二进制或长文本。

### 3.2 复用既有载体（拒绝重复造概念）

| 业务需求                      | 复用的既有载体                                        | 说明                                                                                                                                                            |
| ----------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **会前议程**                  | `meetings.agenda` + `context.md`                      | 无需单独建 `agenda_items` 表                                                                                                                                    |
| **会前长背景 / 外部资料**     | `meetings/<dir>/context.md`                           | 外部 Bot 追加的参考资料直接写入 `context.md` 中的受控区块（如 `<!-- roso:section id=... -->`），Daemon 重写元信息时不覆盖外部注入区块，并同步触发 FTS5 索引更新 |
| **会后纪要 / 决策 / 待办**    | `meeting_documents` (`notes_json` / `workspace_json`) | 通过标准工具与接口读取或回写 `actions[].done`，不额外拆分独立 `actions` 表                                                                                      |
| **个人词汇与人名热词**        | `<WorkspaceRoot>/glossary.md`                         | 会前开录自动合并全局 `glossary.md` 与本场 `attendees[].name`，零额外配置                                                                                        |
| **多端云同步（`apps/sync`）** | `SyncedMeetingBundle.meeting` + `meta.json`           | 上述 5 个字段随既有 `SyncedMeetingBundle` JSON 透传同步，D1/R2 表结构无需额外拆表                                                                               |

---

## 4. Daemon 薄 HTTP 支撑契约

**核心不变量**：所有外部脚本、CLI 与 MCP Server **一律通过本地 Loopback Daemon HTTP API（默认 `http://127.0.0.1:37068`）读写数据，严禁外部进程直接打开 `roso.sqlite`**，以确保单写者编排队列、`.md` 双写同步、FTS5 全文索引及云同步脏标记的一致性。

### 4.1 最小增量接口

1. **`PUT /api/meetings/upsert`（按 `externalKey` 幂等建会/更新）**
   - **未命中 `externalKey`**：创建 `status = 'pre'` 的新会议（若传入 `seriesName` 可自动按名称匹配或创建 `meeting_series`），落盘 `meta.json` 与 `context.md`，返回 `201 { created: true, meeting }`。
   - **命中且 `status === 'pre'`**：安全更新可编辑字段（`title`、`scene`、`mode`、`scheduledStartAt`、`scheduledEndAt`、`agenda`、`description`、`seriesId`/`seriesName`、`tagIds`、`attendees`），对 `metadata` 执行顶层浅合并；若传入 `context` / `contextSection`，同步写入 `context.md` 并更新 FTS5。返回 `200 { created: false, meeting }`。
   - **命中且 `status IN ('live', 'paused', 'completed')`**：**严格保护已进入录制或已完成的历史数据**——禁止修改 `status`、`mode`、`title`、`agenda`、`scheduledStartAt` 等核心字段，仅允许安全浅合并 `metadata`（以及在未破坏正文的受控区块内按需追加备注）；响应中返回 `skippedFields` 与当前 `status`，保证外部日程 Cron 反复重跑绝对安全。

2. **扩展 `PATCH /api/meetings/:id`**
   - 在现有 `title`、`seriesId`、`tagIds` 基础上，支持更新 `agenda`、`description`、`attendees`、`scheduledStartAt`、`scheduledEndAt`、`metadata`（顶层浅合并）以及 `context`：
     - `context`: `{ content: string, mode?: 'append' | 'replace' | 'upsert_section', sectionId?: string, title?: string }`；
     - `upsert_section` 模式通过 `<!-- roso:section id="<id>" --> ... <!-- /roso:section -->` 标记实现段落级幂等替换，防止定时任务每小时重复追加相同内容。
   - 若会议已处于 `live` / `paused` / `completed`，除 `title`、`seriesId`、`tagIds`、`metadata` 与受控 `context` 段落外，其余排期字段拒绝覆盖或明确忽略。

3. **扩展 `GET /api/meetings`**
   - 在既有 `q`、`tag`、`series`、`status`、`scene`、`syncStatus`、`limit`、`offset` 基础上，增补查询参数：
     - `updatedSince`（ISO 时间戳，用于会后 Bot 增量拉取）；
     - `scheduledFrom` / `scheduledTo`（ISO 时间戳，用于查询今日或未来日程窗）；
     - `externalKey`（精确反查单场会议）。

4. **新增跨会议待办接口**
   - `GET /api/actions`：从有效会议的 `notes_json` / `workspace_json` 聚合待办（复用现有 `ActionItem` 结构），支持 `status=open|done|all`（默认 `open`）、`seriesId`、`owner`、`updatedSince`、`limit`。
   - `PATCH /api/meetings/:id/actions/:actionId`：入参 `{ done: boolean }`，实现**幂等**状态设置（保留既有 Web UI 使用的 `POST .../toggle`，对外暴露幂等 `PATCH`）。

---

## 5. MCP Server 协议设计（`roso mcp serve`）

### 5.1 运行时架构与安全边界

- **实现形态**：位于 `apps/web/src/mcp/`，采用零重型外部依赖的纯 TypeScript `stdio` JSON-RPC 2.0 实现，通过 `pnpm run roso -- mcp serve`（或全局安装后的 `roso mcp serve [--url <daemonUrl>]`）启动，并将所有操作转发至本地 Daemon HTTP API。
- **鉴权与隐私隔离**：
  - 仅在本地 Loopback 通道工作，访问作用域严格限定于当前激活工作区的会议数据与 `glossary.md`；
  - **永不读取或暴露 `~/.roso/app.sqlite` 中的模型 API Key 与第三方网关凭据**；
  - 所有写操作经 `zod` 严格校验大小与结构边界，拒绝路径越界与超限载荷。

### 5.2 首批 10 个核心 Tools（覆盖会前 Ingress 与会后 Egress）

设计坚持**正交、克制、防上下文溢出**：

| 阶段     | Tool 名称                | 关键参数                                                                                                                                          | 幂等性                  | 返回与边界设计                                                                                                                               |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **会前** | `upsert_meeting`         | `externalKey`, `title`, `scene?`, `mode?`, `scheduledStartAt?`, `scheduledEndAt?`, `seriesName?`, `tagIds?`, `agenda?`, `attendees?`, `metadata?` | 是（按 `externalKey`）  | 创建或更新 `pre` 会议；已开录/已完成会议仅浅合并 `metadata` 并返回 `skippedFields`                                                           |
| **会前** | `append_meeting_context` | `meetingId`（或 `externalKey`）, `content`, `sectionId?`, `title?`, `mode?`                                                                       | `upsert_section` 时幂等 | 写入/更新 `context.md` 受控段落并刷新 FTS5，单次限制 `<= 32 KB`                                                                              |
| **会前** | `list_upcoming_meetings` | `from?`, `to?`, `limit?`                                                                                                                          | 是（只读）              | 返回按 `scheduledStartAt` 升序排列的 `pre` 会议摘要、参会人与议程预览                                                                        |
| **通用** | `update_glossary`        | `terms?: string[]`, `action?: 'get' \| 'add'`                                                                                                     | 是（去重追加）          | `get` 返回当前热词；`add` 仅做去重追加写入 `glossary.md`，**不覆盖或删除既有词条**                                                           |
| **会后** | `list_meetings`          | `status?`, `seriesId?`, `tagId?`, `updatedSince?`, `limit?`, `offset?`                                                                            | 是（只读）              | 支持会后 Bot 增量轮询新结束或新修订的会议摘要                                                                                                |
| **会后** | `search_meetings`        | `query`, `scope?`, `limit?`                                                                                                                       | 是（只读）              | 复用 SQLite Trigram FTS5 跨会议全文检索，返回命中摘要与时间戳                                                                                |
| **会后** | `get_meeting`            | `meetingId`（或 `externalKey`）, `include?`, `transcriptOffset?`, `transcriptLimit?`                                                              | 是（只读）              | **按需裁剪**：`include` 默认 `['meta','context','notes','actions','entities']`，`transcript` 仅在显式请求时返回且强制分页（默认最多 100 轮） |
| **会后** | `list_actions`           | `status?` (`open\|done\|all`), `owner?`, `seriesId?`, `updatedSince?`, `limit?`                                                                   | 是（只读）              | 跨会议聚合拉取待办列表（含所属会议 ID、标题、责任人、完成状态）                                                                              |
| **会后** | `set_action_status`      | `meetingId`, `actionId`, `done`                                                                                                                   | 是                      | 幂等回写某条待办的完成状态，同步刷新 `notes.md` / `workspace.md`                                                                             |
| **会后** | `patch_meeting_metadata` | `meetingId`（或 `externalKey`）, `patch`                                                                                                          | 是（同 key 幂等）       | 浅合并外部 Bot 写回的关联地址、归档状态或自定义键值（传 `null` 删除 key）                                                                    |

> 注：后续如有需要，可平滑增补只读工具 `ask_vault_ai`，直接复用服务端 `runVaultAiTurn` 进行跨会议深度问答。

### 5.3 MCP Resources（5 个只读 Markdown 资源）

直接暴露标准人类可读文本供外部 Agent 引用：

- `roso://meetings/{id}/context.md`
- `roso://meetings/{id}/notes.md`
- `roso://meetings/{id}/workspace.md`
- `roso://meetings/{id}/transcript.md`
- `roso://glossary.md`

### 5.4 CLI 对齐扩展（[apps/web/src/cli/index.ts](file:///Users/nocoo/workspace/personal/roso/apps/web/src/cli/index.ts)）

为便于纯 Shell 脚本与 Cron 定时任务调用，CLI 同步补充与 MCP 对等的命令：

- `roso mcp serve [--url <daemonUrl>]`
- `roso meetings upsert --external-key <key> --title <title> [--start <iso>] [--end <iso>] [--series <name>] [--attendees-json <json>] [--agenda-file <path>]`
- `roso meetings attach <meetingId> (--text <str> | --file <path>) [--section <id>]`
- `roso actions list [--status open|done|all] [--series <id>]`

---

## 6. 端到端外部 Agent 协作流

```mermaid
sequenceDiagram
    participant Cron as 会前日程/研究 Bot
    participant MCP as roso mcp serve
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
    User->>Daemon: 结束会议，生成终版 notes.md
    PostBot->>MCP: list_meetings(status="completed", updatedSince=lastCursor)
    PostBot->>MCP: get_meeting(id, include=["meta","notes","actions"])
    PostBot->>PostBot: 汇总生成外部文档 / 推送外部任务系统
    PostBot->>MCP: set_action_status(id, actionId, done=true) & patch_meeting_metadata(patch)
```

---

## 7. 三阶段演进路线与明确搁置项

### Phase 1：MCP 优先与会前/会后开放闭环（当前焦点）

- **数据层**：`vaultSchema.ts` 升级至 Schema v8（仅 `meetings` 表 5 字段 + 2 索引，0 新表）及 `SyncedMeetingBundle` 透传兼容。
- **服务层**：Daemon 补齐 `PUT /api/meetings/upsert`、`PATCH /api/meetings/:id`（扩展排期/参会人/`metadata`/分段 `context.md`）、`GET /api/meetings` 过滤参数、`GET /api/actions` 与幂等 `PATCH /api/meetings/:id/actions/:actionId`。
- **开放层**：实现 `apps/web/src/mcp/`（`roso mcp serve` 10 个核心 Tool + 5 个 Markdown Resource）及对应 CLI 子命令。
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
