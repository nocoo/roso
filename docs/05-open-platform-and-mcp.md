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

    subgraph Roso["Rosō Local Daemon (:37068)"]
        MCP["Embedded MCP Endpoint<br/>(POST /mcp · Streamable HTTP JSON-RPC 2.0)"]
        HTTP["Daemon HTTP API<br/>(/api/meetings/upsert, /api/actions, /api/glossary/terms ...)"]
        Core["单写者生命周期内核<br/>Pre (Up Next) → Live → Post"]
        Vault["本地存储双核<br/>roso.sqlite (Schema v8) + .md / audio/"]
        MCP -->|"Allowlisted Loopback HTTP Only"| HTTP
        HTTP <--> Core <--> Vault
    end

    subgraph PostAgents["会后外部 Agent / 工作流"]
        DigestAgent["日报 / 周报 / 归档 Agent<br/>(拉取决策与纪要)"]
        TaskAgent["待办执行 Bot<br/>(同步任务并回写 done)"]
    end

    CalSync -->|"upsert_meeting"| MCP
    PrepAgent -->|"append_meeting_context"| MCP
    MCP <--|"list_meetings / get_meeting / list_actions"| DigestAgent
    MCP <-->|"list_actions / set_action_status"| TaskAgent
    MCP -.->|"patch_meeting_metadata"| PostAgents
```

### 与既有插件系统的边界分工

- **仓内插件系统（[04-plugin-system.md](./04-plugin-system.md)）**：面向由用户在 `roso` UI 内部触发的**确定性产物生成**（如 `.pptx` 幻灯片、PDF 报告、格式化导出），受 `PluginHost` 沙箱与声明式 UI 渲染协议托管。
- **MCP 开放接口（本文档）**：面向外部独立运行的 **Bot、定时任务与通用 Agent 宿主**，使 `roso` 成为外部智能体可直接读写的「会议记忆与执行底座」。

---

## 3. 克制的数据模型扩展（Schema v7 → v8，0 张新表）

对照当前生产基线 `apps/web/src/server/vaultSchema.ts`（`VAULT_SCHEMA_VERSION = 7`，包含 `meetings`、`meeting_documents`、`tags`、`meeting_tags`、`meeting_series`、`transcript_turns`、`annotations`、`plugin_runs`、`plugin_run_meetings`、`meetings_fts`、`vault_ai_threads`、`vault_ai_messages`、`vault_ai_fts`、`usage_events`、`sync_meta`、`sync_entities`、`sync_blobs`），Schema v8 **不新增任何业务表**，仅在 `meetings` 表增补 **5 个正交字段** 与 **2 个部分索引**：

| 新增列名（`meetings`） | SQLite 类型与默认值          | API / TS 字段名                      | 用途与克制边界                                                                                                              |
| ---------------------- | ---------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `scheduled_start_at`   | `TEXT`（可空 UTC ISO 8601）  | `scheduledStartAt?: string`          | 外部日历或手动排期开始时间，写入时统一标准化为 UTC ISO 8601，用于「待开 / Up Next」按字典序准确排序与时间窗过滤             |
| `scheduled_end_at`     | `TEXT`（可空 UTC ISO 8601）  | `scheduledEndAt?: string`            | 计划结束时间（可选），标准化为 UTC ISO 8601；校验 `scheduledEndAt >= scheduledStartAt`                                      |
| `external_key`         | `TEXT`（可空）               | `externalKey?: string`               | 外部幂等键（`trim()` 后非空且区分大小写，如 `cal:<uid>` 或周期实例 `cal:<seriesUid>:<occurrenceIso>`），禁止空串/纯空白写入 |
| `attendees_json`       | `TEXT NOT NULL DEFAULT '[]'` | `attendees?: MeetingAttendee[]`      | 轻量数组 `Array<{ name, role?, email? }>`：单场上限 200 人，`name` 非空 `<= 120` 字符、`role`/`email` `<= 256` 字符         |
| `metadata_json`        | `TEXT NOT NULL DEFAULT '{}'` | `metadata?: Record<string, unknown>` | **通用可扩展槽**：会议链接、外部来源 ID、归档回执等；**严禁存入凭据/Token**（该列会明文落入 `meta.json` 与同步 Bundle）     |

### 3.1 索引、迁移与跨端唯一键契约

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_meetings_external_key
    ON meetings (external_key)
    WHERE external_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_meetings_scheduled
    ON meetings (scheduled_start_at ASC)
    WHERE status = 'pre' AND scheduled_start_at IS NOT NULL;
```

- **顺序迁移契约（`vaultSchema.ts` v7 → v8）**：
  - 新建库直接在 `meetings` 建表声明包含上述 5 列与 2 个部分索引，并写入 `PRAGMA user_version = 8`；
  - 既有 `v7` 工作区在同一事务内依次执行：`ALTER TABLE meetings ADD COLUMN ...` 补齐 5 列 → 创建 2 个部分索引 → 更新 `user_version = 8`；既有历史会议的排期与 `external_key` 默认为 `NULL`，`attendees_json = '[]'`、`metadata_json = '{}'`。
- **部分唯一索引与多端冲突处理（`externalKey`）**：
  - 本地手动直接新建的会议 `external_key` 为 `NULL`，互不冲突；入口统一 `trim()`，空串或纯空白直接返回 `400`。
  - **幂等作用域与多 Mac 离线同步兜底**：`external_key` 幂等写入面向单一活跃日历写入端（或同步已完成的工作区）。若两台离线 Mac 对同一 `external_key` 分别创建了不同的 `meeting.id`，`applyRemoteMeetingBundle()` 在落库 `INSERT ... ON CONFLICT(id)` 前必须先检测同 `external_key` 异 `id` 碰撞并确定胜出方（优先保留非 `pre` / 已录音会议，同级按更早 `created_at` 与更小 `id`），按两条分支分别消解（不静默覆盖任何内容，也不阻塞同步队列）：
    - **本地落败（远端胜出）**：先将本地冲突行的 `external_key` 置为 `NULL` 再执行远端 `upsert`；仅在合并后 `metadata_json` 不超过 `65,536 bytes` 时补充 `metadata.conflictExternalKey`（若追加该诊断字段会超限，则跳过写入诊断字段并记录告警日志，避免违反整笔拒绝原则或阻塞后续同步）；
    - **远端落败（本地胜出）**：保留本地冲突行的 `external_key` 不变，在内存克隆并清除待导入远端副本的 `externalKey` 后再按 `meeting.id` 落库（同样仅在 `<= 65,536 bytes` 预算内附带 `metadata.conflictExternalKey`，超限则跳过并记告警）。
- **`metadata` 容量与安全守卫（HTTP / MCP / Sync 一致）**：
  - 更新 `metadata` 采用**顶层 key 浅合并**（传 `null` 删除对应 key，未提及的 key 保留）；
  - 浅合并完成后的完整 JSON 按 UTF-8 编码计字节数上限为 `65,536 bytes`（`64 KiB`）；任一写入或远端同步超出上限时**整笔拒绝**（返回 `400` / `413`），绝不做部分写入；
  - 外部 `joinUrl` 等字段不得携带签名凭证、Bearer Token 或带密码的直登 URL。

### 3.2 复用既有载体与 `context.md` / `Sync` 持久化契约

| 业务需求                      | 复用的既有载体                                        | 明确契约（可信源、重写保留、FTS 与同步）                                                                                                                                        |
| ----------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **会前议程**                  | `meetings.agenda` + `context.md`                      | 无需单独建 `agenda_items` 表                                                                                                                                                    |
| **会前长背景 / 外部资料**     | `meetings/<dir>/context.md`（受控尾区）               | 外部注入段落集中保存在 `context.md` 尾部受控区 `<!-- roso:external-sections -->` 内（见 4.2）；Daemon 触发 `writeMeetingMetaAndContext()` 时先读取并保留该尾区，并同步写入 FTS5 |
| **会后纪要 / 决策 / 待办**    | `meeting_documents` (`notes_json` / `workspace_json`) | 通过标准工具与接口读取或回写 `actions[].done`，保留既有双文档内稳定 ID；不拆分独立 `actions` 表                                                                                 |
| **个人词汇与人名热词**        | `<WorkspaceRoot>/glossary.md`                         | 通过原子追加接口去重沉淀（见 4.1）；格式遵循 Rosō 标准 Markdown 词表序列化                                                                                                      |
| **多端云同步（`apps/sync`）** | `SyncedMeetingBundle` + `meta.json`                   | **R2 Bundle 显式扩展、D1/R2 零新表**（详见下文 4 层契约）                                                                                                                       |

#### 多端同步 4 层精确契约（`apps/web/src/server/vault.ts` & `apps/sync`）

1. **Bundle 导出/导入**：`SyncedMeetingBundle.meeting` 显式序列化/映射新增 5 字段，并新增可选字段 `externalContextSections?: ExternalContextSection[]`（从 `context.md` 受控尾区解析）；导入旧版 Bundle 时缺失字段安全回落为 `undefined` / `[]` / `{}`。
2. **字段约束一致性**：`applyRemoteMeetingBundle()` 执行与 HTTP/MCP 相同的 5 字段边界校验及同 `external_key` 异 `id` 碰撞消解。
3. **冲突合并语义**：当同一 `meeting.id` 在双端同时更新，除按既有 revision/时间戳选择标量基准行外，对 `metadata` 执行确定性键级合并（同 key 取胜出方），对 `externalContextSections` 按 `(sectionId, updatedAt)` 分段合并后随 `writeMeetingMetaAndContext()` 一并落盘。
4. **Cloudflare Worker D1（`apps/sync`）**：Worker 侧 `SyncMeetingMeta` 与 D1 表结构保持不变，5 字段与外部上下文仅作为加密/完整 R2 `SyncedMeetingBundle` JSON 在多台 Mac 间还原。

---

## 4. Daemon 薄 HTTP 支撑契约

**核心不变量**：所有外部脚本、CLI 与 MCP Server **一律通过本地 Loopback Daemon HTTP API（默认 `http://127.0.0.1:37068`）读写数据，严禁外部进程直接打开 `roso.sqlite`**，以确保单写者编排队列、`.md` 双写同步、FTS5 全文索引及云同步脏标记的一致性。

### 4.1 最小增量接口

1. **`PUT /api/meetings/upsert`（按 `externalKey` 幂等建会/更新，仅处理结构化元信息）**
   - **未命中 `externalKey`**：创建 `status = 'pre'` 的新会议（若传入 `seriesName` 可自动按名称匹配或创建 `meeting_series`），落盘 `meta.json` 与 `context.md`，返回 `201 { created: true, changed: true, meeting }`。
   - **命中且 `status === 'pre'` 且未进入启动窗口**：安全更新可编辑字段（`title`、`scene`、`mode`、`scheduledStartAt`、`scheduledEndAt`、`agenda`、`description`、`seriesId`/`seriesName`、`tagIds`、`attendees`），对 `metadata` 执行顶层浅合并，并按需刷新 `context.md`（保留已有外部段落）与 `meetings_fts`；**若规范化比较后无实质字段变化，返回 `200 { created: false, changed: false, meeting }`，且不刷新 `updatedAt`、不标记同步脏状态**。
   - **命中且已启动/已开录/已完成（含启动窗口）**：严格保护状态——仅对 `metadata` 执行顶层浅合并，其余核心字段（`status`、`mode`、`title`、`agenda`、`scheduledStartAt`、`attendees` 等）一律跳过并列入响应 `skippedFields`；无变化同样不刷新 `updatedAt`。
   - **职责边界**：`PUT /api/meetings/upsert` 不接受非幂等的文本 `context` 追加；外部背景资料统一通过下方 `PATCH /api/meetings/:id`（或 MCP `append_meeting_context`）按 `sectionId` 幂等写入。

2. **扩展 `PATCH /api/meetings/:id`**
   - 在现有 `title`、`seriesId`、`tagIds` 基础上，支持更新 `agenda`、`description`、`attendees`、`scheduledStartAt`、`scheduledEndAt`、`metadata`（顶层浅合并，支持传 `externalKey` 解析等价目标）以及受控 `context` 写入：
     - `context`: `{ content: string, mode?: 'upsert_section' | 'append' | 'replace', sectionId?: string, title?: string }`（默认 `upsert_section`）；
     - 启动窗口、录制中（`live`/`paused`）或已完成（`completed`）的会议，允许更新 `title`、`seriesId`、`tagIds`、`metadata` 与受控 `context` 段落，但拒绝修改 `mode`、排期时间与 `attendees`（记录 `skippedFields` 或返回冲突提示）。
   - 支持 **`POST /api/glossary/terms`**：入参 `{ terms: string[] }`（单次最多 100 条、每条 `trim()` 后非空且 `<= 120` 字符），在 Daemon 内以原子方式与现有 `glossary.md` 去重追加合并（已有词条永不删除/覆盖，输出按 Rosō 标准词表序列化），返回 `{ added: string[], terms: string[] }`，避免并发 `GET + PUT` 互相覆盖。

3. **扩展 `GET /api/meetings` 与 `GET /api/meetings/:id`（生命周期就绪语义 + 增量游标 + 按需裁剪）**
   - **生命周期就绪字段**：不增加持久化 `status` 枚举或新增数据库列，由 `Orchestrator` 内存状态与既有 `meeting_documents.roso_progress_json`（复用 `RosoProgressState`，随 `SyncedMeetingBundle.rosoProgress` 同步）及 `notes_json` 联合派生只读字段：
     - `lifecycle`: `{ starting: boolean, finalizing: boolean, notesReady: boolean, editableForPreSync: boolean }`；
     - `starting = true`（`sessions.has(id) && status === 'pre'`）表示 STT 正在初始化，会前同步 Bot 应视为已进入录制准备窗口、`editableForPreSync = false`；
     - `finalizing = true`（`finalizing.has(id)`）表示刚结束录制，说话人校准、Workspace 整理或终版 `notes.md` 合成尚未完成；
     - **持久化 `notesStale` 状态流转**（在 `RosoProgressState` 扩展可选字段 `notesStale?: boolean`，未设置或旧数据默认 `false`）：
       - **写入**：仅当录制实际进入 `status = 'live'` 时（含对既有 `completed` 会议追加录音）在同一状态转换中写入 `roso_progress_json.notesStale = true`（保留既有旧版 `notes_json` 可读不清空；若开录 STT 初始化失败回滚，则不污染原有已完成会议）；`endMeeting()` 早封口将 `status` 置为 `completed` 时保持 `notesStale = true`；若定稿失败或 Daemon 重启，`notesStale = true` 持续保留；
       - **清除**：仅当新一轮终版纪要（`saveNotes()`）或手动重新生成纪要成功落盘时，在同一持久事务内清除 `notesStale = false`。
     - **`notesReady` 可执行判定条件**：仅当同时满足 `(1) status === 'completed'`、`(2) !sessions.has(id) && !finalizing.has(id)`、`(3) !rosoProgress?.notesStale`、且 `(4) meeting_documents.notes_json` 存在非空合成内容（`overview.trim().length > 0` 或 `decisions`/`actions`/`risks`/`chapters` 任一非空，排除建会时的全空初始占位）时为 `true`。据此约束：
       - **定稿失败**：`endMeeting()` 合成阶段抛错并在 `finally` 清理 `finalizing` 后，因 `notesStale` 仍为 `true`（即使在失败后重启），`notesReady` 恒为 `false`；
       - **早封口崩溃重启**：若进程在 `endMeeting()` 提前写入 `completed` 后、新纪要落盘前崩溃重启，`finalizing` 清空但持久化的 `notesStale = true` 仍在，`notesReady` 仍为 `false`；
       - **追加录音与重启**：对已完成会议追加录音后，`notesStale = true` 与 `status = 'live'` 立即使 `notesReady = false`；即便停止后早封口未完成合成即发生崩溃重启，旧 `notes_json` 虽非空，仍因持久化 `notesStale = true` 被可靠判定为 `notesReady = false`，直至新一轮 `saveNotes()` 成功清除标记。
     - **会后归档 Bot 必须同时满足 `status === 'completed' && !lifecycle.finalizing && lifecycle.notesReady` 才可执行归档**。
   - **`GET /api/meetings` 过滤与稳定游标**：在既有参数外增补 `updatedSince`、`cursor`、`scheduledFrom`、`scheduledTo`、`externalKey`。
     - 启用 `updatedSince` 增量轮询时，采用 `(updated_at ASC, id ASC)` 稳定排序与 `(updatedAt, id)` 严格大于边界的复合游标（`nextCursor`），确保同毫秒内的多条变更不漏不重；Phase 1 不必为此再增第三个数据库索引。
     - 启用 `scheduledFrom` / `scheduledTo` 时按 `(scheduled_start_at ASC, id ASC)` 排序。
   - **`GET /api/meetings/:id` 按需裁剪**：新增可选查询参数 `include`（逗号分隔：`meta,context,notes,actions,entities,transcript`）与 `transcriptOffset` / `transcriptLimit`；未请求 `transcript` 或 `workspace` 全文时不从 `SQLite` 拉取全部逐字稿，控制 Daemon 与 MCP 负载。

4. **跨会议待办接口（`GET /api/actions` 与幂等 `PATCH`）**
   - **稳定身份与聚合去重**：同一场会议内 `ActionItem.id` 在 `notes_json.actions` 与 `workspace_json.executiveSummary.actions` 间保持稳定映射；AI 合成/重生成终版纪要时按 `id` 或归一化 `(text, owner)` 继承既有 `done` 状态，防止重生成抹除外部回写结果。`GET /api/actions`（支持 `status=open|done|all`、`seriesId`、`owner`、`updatedSince`、`limit`）以已就绪 `notes.actions` 为先、`workspace` 补充，按 `(meetingId, actionId)` 去重并附带 `source`（`'notes' | 'workspace' | 'both'`）。
   - **`PATCH /api/meetings/:id/actions/:actionId`**（入参 `{ done: boolean }`，保留 Web UI 使用的既有 `POST .../toggle`）：
     - 进入该会议的 `Orchestrator` 串行队列执行（与 AI 修订互斥）；
     - 行为矩阵：目标 `actionId` 在两份文档均不存在 → `404`；两份文档均包含同 ID 但文案语义明显不一致 → `409 Conflict`；**所有包含该 ID 的文档均已等于目标 `done` → 直接返回 `200 { changed: false }`，不递增 `workspace.revision`、不改 `updatedAt`、不标脏**；确实存在状态变更时在同一事务内同步更新包含该 ID 的文档（仅更新实际命中的文档），并统一刷新 `.md` 与单次同步脏标记。

### 4.2 `context.md` 受控尾部区块协议与 FTS5 联动

为保证 `writeMeetingMetaAndContext()` 重建 `context.md`、跨会议检索与多端同步均不丢失外部注入上下文，规定严格边界：

- **文件分区**：`context.md` 上半部分由 `serializeContextToMarkdown()` 根据数据库字段与批注全量生成；尾部若存在外部注入内容，固定置于全局标记对之间：

  ```markdown
  <!-- roso:external-sections -->
  <!-- roso:section id="prep-brief" title="会前背景" updatedAt="2026-12-18T08:30:00.000Z" -->
  ### 会前背景
  ...
  <!-- /roso:section -->
  <!-- /roso:external-sections -->
  ```
- **语法与异常保护**：
  - `upsert_section` 模式要求非空 `sectionId`，匹配 `^[a-z0-9][a-z0-9_-]{0,63}$`；未传 `sectionId` 仅可在显式 `mode: 'append'`（生成唯一时间戳 ID）下使用；
  - 解析器仅识别位于行首且不在 Markdown 围栏代码块（` ``` `）内的 `<!-- roso:... -->` 标记；禁止写入 `content` 或 `title` 中包含保留标记字面量（直接返回 `400`）；
  - `mode: 'replace'` **仅替换 `<!-- roso:external-sections -->` 尾区内部**，绝不允许覆盖上方自动生成的标题、议程与用户批注记录；
  - **损坏与重复 ID 保护**：若磁盘 `context.md` 尾区存在未闭合、嵌套损坏或**同一 `sectionId` 重复出现**，`writeMeetingMetaAndContext()` 保留原尾区原文不截断，`append_meeting_context` 与同步解析一律返回 `409 Conflict` / 显式冲突错误并拒绝盲写或隐式消歧；
  - **体积与 FTS5 联动**：单次写入 `<= 32,768 bytes`（`32 KiB`），单场会议外区累计上限 `131,072 bytes`（`128 KiB`）；`refreshFtsForMeeting()` 同步提取合法外部段落纯文本并入 `meetings_fts.body_text`。

---

## 5. MCP Server 协议设计（Daemon 内置 `/mcp`）

### 5.1 运行时架构与安全边界

- **实现形态**：位于 `apps/web/src/mcp/`，以无状态 **Streamable HTTP JSON-RPC 2.0** 端点直接挂载在本地 Rosō Daemon 的 `POST /mcp`（默认 `http://127.0.0.1:37068/mcp`），**随 Daemon 自动启停，无需单独运行 CLI 启动命令或维护子进程**；内部继续通过受控 Loopback HTTP 客户端复用 Daemon 路由白名单与单写者队列。
- **Loopback 隔离、路由白名单与凭据边界**：
  - `POST /mcp` 严格校验 `Host` 与 `Origin` 请求头仅限 Loopback（`127.0.0.1`、`::1`、`localhost`），防止 DNS Rebinding 与跨站浏览器调用；单次请求体上限 `1 MiB`，内部客户端禁用 HTTP 重定向（`redirect: 'manual'` / 拒绝 `3xx` 跳转）；开发期 Vite `/api` 代理仅服务浏览器 UI，不暴露 `/mcp`。
  - **MCP 允许路由白名单**：MCP 进程仅调用 `/api/meetings*`、`/api/series*`、`/api/actions*`、`/api/search` 与 `/api/glossary*`，严禁代理访问 `/api/settings*`、`/api/sync*`、`/api/providers*` 或实时录制控制接口；作用域严格限定于当前激活工作区；
  - **永不读取或暴露 `~/.roso/app.sqlite` 中的模型 API Key、云同步认证信息或第三方网关凭据**；
  - 所有写操作经 `zod` 严格校验结构、字节上限与标记语法，拒绝路径越界与超限载荷。

### 5.2 核心 Tools（15 个：覆盖系列 CRUD、会前 Ingress、参会意向与会后 Egress）

设计坚持**正交、克制、防上下文溢出**：

| 阶段     | Tool 名称                | 关键参数                                                                                                                                                                                          | 幂等性                             | 返回与边界设计                                                                                                                                                                          |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **人物** | `list_people`            | `query?`                                                                                                                                                                                          | 是（只读）                         | 列出或搜索统一人物目录（含 `id`、`name`、`aliases`、`avatar`、`title`、`background`、`email`、`color`、`meetingCount`）                                                                 |
| **人物** | `upsert_person`          | `name`, `personId?`, `aliases?`, `avatar?`, `avatarBase64?`, `avatarMimeType?`, `title?`, `background?`, `email?`, `color?`                                                                       | 是（按 `personId`/`email`/`name`） | 幂等写入或更新统一人物目录，支持 URL / `data:image/*` / Base64 头像注入（自动落盘 `<Workspace>/.roso/avatars/` 并在多场会议间复用）                                                     |
| **人物** | `update_person`          | `personId`, `name?`, `aliases?`, `avatar?`, `avatarBase64?`, `avatarMimeType?`, `title?`, `background?`, `email?`, `color?`                                                                       | 是                                 | 修改已有目录人物（传 `avatar: null` 清头像，`color: null` 恢复自动糖果哈希色），自动同步更新关联会议                                                                                    |
| **人物** | `delete_person`          | `personId`                                                                                                                                                                                        | 是                                 | 删除目录人物并清理本地头像文件；已关联会议保留历史姓名并清空 `personId`                                                                                                                 |
| **系列** | `list_series`            | _(无)_                                                                                                                                                                                            | 是（只读）                         | 列出全部会议系列（含 `id`、`name`、`color`、`description`、`createdAt`、`updatedAt`）                                                                                                   |
| **系列** | `create_series`          | `name`, `color?`, `description?`                                                                                                                                                                  | 是（按名称大小写不敏感）           | 创建会议系列；省略 `color` 时自动分配最少使用的区分色，用于日历视图按系列分色展示                                                                                                       |
| **系列** | `update_series`          | `seriesId`, `name?`, `color?`, `description?`                                                                                                                                                     | 是                                 | 修改已有会议系列的名称、色彩或说明（不存在返回 `404`，重名冲突返回 `409`）                                                                                                              |
| **系列** | `delete_series`          | `seriesId`                                                                                                                                                                                        | 是                                 | 删除会议系列；关联会议保持不变并清空 `seriesId`                                                                                                                                         |
| **会前** | `upsert_meeting`         | `externalKey`, `title`, `scene?`, `mode?`, `scheduledStartAt?`, `scheduledEndAt?`, `attendance?`, `seriesId?`, `seriesName?`, `tagIds?`, `agenda?`, `attendees?`, `metadata?`                     | 是（按 `externalKey`）             | 创建或更新 `pre` 会议（支持结构化参会人 `{ name, avatar?, title?, background?, email? }` 与参会意向 `attending\|tentative\|declined`）；锁定会议仍更新 `attendance` 与浅合并 `metadata` |
| **通用** | `update_meeting`         | `meetingId`（或 `externalKey`）, `title?`, `scene?`, `mode?`, `seriesId?`, `tagIds?`, `scheduledStartAt?`, `scheduledEndAt?`, `attendance?`, `agenda?`, `description?`, `attendees?`, `metadata?` | 是                                 | 修改已有会议的排期、系列归属、参会意向、参会人或说明（传 `null` 可清空 `seriesId` 或排期时间）                                                                                          |
| **会前** | `append_meeting_context` | `meetingId`（或 `externalKey`）, `content`, `sectionId?`, `title?`, `mode?`                                                                                                                       | `upsert_section` 时完全幂等        | 按 4.2 协议写入/替换 `context.md` 受控尾区并更新 `meetings_fts`（单次 `<= 32 KiB`，累计 `<= 128 KiB`）                                                                                  |
| **会前** | `list_upcoming_meetings` | `from?`, `to?`, `limit?`                                                                                                                                                                          | 是（只读）                         | 返回按 `(scheduledStartAt ASC, id ASC)` 排列的 `pre` 会议摘要、参会人与议程预览                                                                                                         |
| **通用** | `update_glossary`        | `terms?: string[]`, `action?: 'get' \| 'add'`                                                                                                                                                     | 是（原子去重）                     | `get` 返回词表；`add` 调用 `POST /api/glossary/terms` 原子去重追加，保留既有词条不丢失                                                                                                  |
| **会后** | `list_meetings`          | `status?`, `seriesId?`, `tagId?`, `updatedSince?`, `cursor?`, `limit?`, `offset?`                                                                                                                 | 是（只读）                         | 带 `lifecycle`（含 `finalizing` / `notesReady`）；`updatedSince` 模式返回 `nextCursor` 稳定游标，供会后 Bot 安全增量拉取                                                                |
| **会后** | `search_meetings`        | `query`, `scope?`, `limit?`                                                                                                                                                                       | 是（只读）                         | 复用 SQLite Trigram FTS5（配合标签/系列过滤）跨会议全文检索，返回命中摘要与可选时间戳（仅逐字稿命中含时间戳）                                                                           |
| **会后** | `get_meeting`            | `meetingId`（或 `externalKey`）, `include?`, `transcriptOffset?`, `transcriptLimit?`                                                                                                              | 是（只读）                         | 通过 Daemon `include` 参数裁剪，默认 `['meta','context','notes','actions','entities']` 不读完整逐字稿；显式请求 `transcript` 时分页（默认最多 100 轮）                                  |
| **会后** | `list_actions`           | `status?` (`open\|done\|all`), `owner?`, `seriesId?`, `updatedSince?`, `limit?`                                                                                                                   | 是（只读）                         | 从 `notes` 与 `workspace` 聚合去重待办（`notes` 优先，标注 `source`），含所属会议与完成状态                                                                                             |
| **会后** | `set_action_status`      | `meetingId`, `actionId`, `done`                                                                                                                                                                   | 是                                 | 经 Orchestrator 串行队列执行幂等 `PATCH`；已同态则返回 `changed: false` 且零 revision/脏标变动；缺失返回 `404`、语义冲突返回 `409`                                                      |
| **会后** | `patch_meeting_metadata` | `meetingId`（或 `externalKey`）, `patch`                                                                                                                                                          | 是（同 key 幂等）                  | 浅合并外部 Bot 写回的关联地址或归档标记（传 `null` 删除 key）；合并超 `64 KiB` 整笔拒绝，无变更不刷新 `updatedAt`；会后 Bot 据 `metadata` 字段防重循环触发                              |

> 注：后续如有需要，可平滑增补只读工具 `ask_vault_ai`，直接复用服务端 `runVaultAiTurn` 进行跨会议深度问答。

### 5.3 MCP Resources（6 个只读 Markdown 资源）

直接暴露标准人类可读文本供外部 Agent 引用，单次读取上限 `256 KiB`（UTF-8）；同时 `initialize` 响应自带精简 `instructions` 字段，让外部 Bot 零配置自描述接入：

- `roso://guide.md`（直接由仓根对外分发技能 [skills/roso-mcp/SKILL.md](../skills/roso-mcp/SKILL.md) 提供）
- `roso://meetings/{id}/context.md`（通过 Daemon 读接口返回，包含 `<!-- roso:external-sections -->` 尾区）
- `roso://meetings/{id}/notes.md`
- `roso://meetings/{id}/workspace.md`
- `roso://meetings/{id}/transcript.md`（按上限最多读取前 500 轮且不超过 `256 KiB`；超出时在末尾附截断提示并引导使用 `get_meeting` 的 `transcriptOffset` / `transcriptLimit` 分页获取完整内容）
- `roso://glossary.md`

### 5.4 CLI 高频自动化子集（[apps/web/src/cli/index.ts](../apps/web/src/cli/index.ts)）

为便于 Shell 脚本与定时任务调用，CLI 提供高频自动化子集（MCP 已随 Daemon 自动挂载在 `http://127.0.0.1:37068/mcp`，无需 CLI 启动命令）：

- `roso meetings upsert --external-key <key> --title <title> [--start <iso>] [--end <iso>] [--series <name>] [--attendees-json <json>] [--agenda-file <path>]`
- `roso meetings attach <meetingId> (--text <str> | --file <path>) [--section <id>]`
- `roso actions list [--status open|done|all] [--series <id>]`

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
