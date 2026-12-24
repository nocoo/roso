# 06 · 实时与非实时双管线架构（Realtime Admission + Async Precision Calibration）

> 本文档定义 `roso` 新一代音频转写、实时分段与非实时异步精校的双管线架构：
> - **实时管线（Workflow A · Realtime Lane）**：唯一职责为「**谁在说话（Kiwy 142 MB Nemotron）+ 在说什么（Streaming STT）+ 6–12s 轻量精确分段 → 本地 `< 5ms` 原子落盘 `Take 0`**」，彻底脱离云端 Batch HTTP 阻塞，永不假死、永不懒惰、永不静默丢字；
> - **非实时后台管线（Workflow B · Async Lane）**：基于已落盘的 WAV 物理底片与 `Take 0` 时间线，由独立后台调度器按精密节拍自发推进 **B1 Batch 精密校准（`MAI-2.5` / 本地 `Kiwy` → NLE `take.asr` 无损升级）**、**B2 实时翻译**、**B3 Workspace 整理（锁外推理 + 短锁 CAS）**、**B4 Audio-Jev 副语言（20.4 GB 重模型移出实时主干，会后异步批量执行）** 与 **B5 会后收口自愈（停录自动补校未完成窗后再签发终版 `notes.md`）**；
> - **前端呈现与可观测层**：顶部 `LiveCaptionStage` 采用 LCP 公共前缀稳定锚定 + 停顿视觉分隔 + 平滑增量 Refine 动效（禁止逐字左砍重排）；内部纪元隔离绝不泄露到用户侧 `speaker`/头像；左下角 `LAT` 严格区分实时流延迟与异步 Batch 耗时阈值。
>
> 本架构 100% 保留既有 NLE v12 轨道读写、单行 `take.asr` 围栏语义与 Cloud Sync v3 同步契约（本地独占记账表 `meeting_capture_journal` 与逐窗校准状态列，Schema v14），淘汰常驻重型 ATD（4.86 GB）与 ForcedAligner（1.84 GB）。
>
> 配套文档：[01-architecture.md](./01-architecture.md) · [02-audio-and-ai-pipeline.md](./02-audio-and-ai-pipeline.md) · [03-quality-and-self-eval.md](./03-quality-and-self-eval.md) · [05-open-platform-and-mcp.md](./05-open-platform-and-mcp.md)

---

## 1. 背景、第一性原理与目标

### 1.1 现有流水线的复杂度根源

现有流水线让实时流式 STT 直接承担持久化时间线写入职责，产生了四层叠加复杂度：

1. **流式文本质量与时序补偿**：流式 STT 缺乏后文前瞻，在中文会议中几乎无句末标点且偶发丢字，导致 [trackCapture.ts](../apps/web/src/server/trackCapture.ts)（1,312 行）与 [timeline.ts](../apps/web/src/server/timeline.ts)（2,162 行）堆积了延迟估算、CJK 软边界启发式、微岛平滑与断尾恢复等复杂逻辑；
2. **重型本地辅助模型**：为弥补无标点切分与时间戳误差，常驻加载 `realtime1-mini-atd-8bit`（本机实测常驻显存 `4,855.7 MB`、每 320ms 推理约 27ms），并在停录首关条件性加载 `qwen3-forced-aligner-0.6b`（权重 `1.84 GB`）配合 [timelineRepair.ts](../apps/web/src/server/timelineRepair.ts)（2,082 行，10s 预算上限）局部返工；
3. **会中 LLM 逐段润色消耗**：[orchestrator.ts](../apps/web/src/server/orchestrator.ts) 的 Workspace AI 每轮对未润色长段调用 `refine_transcript_turn` 手工补标点改错字（生产库单场 69m 中文会观测到 `incremental` 均值 `94.9s`/轮、累计 `52,919` output tokens），且纯文本 LLM 无法听回原声找回丢字；
4. **单轨模式与隐私边界耦连**：需要严格区分 `dual`（专属人声 `mic` + 系统 `remote`）、`mic`-only（线下会议室多人声纹）与 `local_only`（零云端音频外发）三类音频路由。

### 1.2 第一性原理拆分：实时管线 vs 非实时异步管线 vs 前端呈现

| 维度 | 实时管线（Workflow A · Realtime） | 非实时管线（Workflow B · Async） | 前端呈现与监控（Frontend / MVVM） |
| :--- | :--- | :--- | :--- |
| **唯一职责** | 谁在说话 + 在说什么 + 6–12s 轻量分段本地秒级落盘 `Take 0` | 基于 WAV 底片按精密节拍自发执行：B1 Batch 精校（`take.asr`）、B2 翻译、B3 Workspace 整理、B4 会后 Audio-Jev、B5 停录补漏成稿 | 顶部平滑增量 Refine 预览（无左砍重排）、干净说话人/头像（零内部后缀）、实时与异步分桶 `LAT` 监控 |
| **阻塞与资源 SLA** | **零云端 Batch HTTP 阻塞**；本地 `< 5ms` 落盘；Kiwy 常驻仅 `~142 MB`（Nemotron） | 独立后台并发与退避重试；绝不阻塞录制与上屏；失败保留待校队列并在停录自动补全；20 GB Jev 退居会后不争抢 GPU | 60 FPS GPU-only `opacity/color` 过渡；LCP 稳定前缀 + 240ms 防闪空消抖；Batch 1–3s 正常耗时不触发实时红灯预警 |
| **数据与 Sync 边界** | 写入不可变 `Take 0` (`meeting_media_blocks` + `cut.auto` + `acoustic.diar`)；`local_only` 零音频出境 | B1 通过 `applyTimelineClipEdits` 写入标准单行 `take.asr`（受 `cut.user`/`text.user`/批注围栏保护，原地保持 `turnId` 与 DOM 挂载，100% 兼容 Sync v3） | 展示层兜底清洗残留 `@e\d+` 内部后缀；Batch 遥测复用 `telemetryId` 杜绝僵尸 `running` |

### 1.3 两场真实会议离线回放观测（私有样本，供架构选型参考）

在 10am（53m 英文双轨）与 2pm（69m 中文单轨）两场历史会议的 15 分钟切片与 53 分钟 `mic` 实录上，对比了 6 套策略的实测表现（注：所有指标均来自上述两场样本回放，落地后以自动化离线回放门禁作为长期验收标准）：

| 维度 | Baseline（流式直出） | 真实 ATD 硬切 | 轻信号硬切 | **本方案 S2+（水位回退）** |
| :--- | :---: | :---: | :---: | :---: |
| **常驻本地音频模型显存** | Diar `142 MB` + ATD `4,856 MB`（+ 可选 Align/Jev） | Diar `142 MB` + ATD `4,856 MB` | 仅 Diar `142 MB` | **仅 Diar `142 MB`**（按需 Audio-Jev） |
| **句中硬切率（EN / ZH 独白 / ZH 4 人）** | `0.0%` / `100.0%` / `100.0%` | `19.0%` / `40.0%` / `18.5%` | `54.5%` / `33.3%` / `27.3%` | **`4.5%` / `0.0%` / `9.4%`** |
| **严格同窗词级召回 vs 整场 Oracle** | `92.8%` / `85.5%` / `95.2%` | `98.8%` / `97.3%` / `95.0%` | `97.4%` / `96.9%` / `94.7%` | **`97.7%` / `97.3%` / `95.5%`** |
| **Batch 请求频率 / 音频倍率** | — | `2.4–3.0 RPM` / `1.00x` | `2.6–3.8 RPM` / `1.00x` | **`2.4–3.0 RPM` / `1.10–1.32x`** |
| **端到端时延拆解** | 首字 `<0.3s`；落盘 `2–13s`（脏稿） | 首字 `<0.3s`；落盘 P50 `2.0–3.4s` / P95 `16–26s` | 首字 `<0.3s`；落盘 P50 `1.1–3.1s` / P95 `12–26s` | **首字 `<0.3s`；落盘 P50 `3.8–10.3s` / P95 `19–32s`（强切上限 `48s`）；停录瞬时确认 + 尾窗刷尾 ~1–3s + 纪要就绪** |

---

## 2. 端到端架构与模块职责

```mermaid
flowchart TB
    Helper["apps/macos Helper (:47068)\n双轨 16kHz Mono PCM16"] --> Policy["AudioRouter & Authorization Gate\n按 (mode, privacyRoute, inputMute) 裁定授权区间 [authLo, authHi)"]

    subgraph RT["Workflow A · 实时管线（零云端 Batch 阻塞 · <5ms 落盘 · 常驻 142MB）"]
        Policy --> Wav["IncrementalWavWriter\n写满字节发布 writtenThrough\n(静音区写入零值 PCM)"]
        Policy -->|"仅授权且云端允许"| Stream["Streaming STT\n(MAI-2-Streaming / Gemini Live)"]
        Policy -->|"dual/remote→remote · mic-only→mic"| Diar["Kiwy Nemotron Diarization (141.9 MB)\n内部 o{epoch}:{run} 隔离 · 对外干净 远端-N"]
        Stream --> StageBuf["LiveStageBuffer\n停顿呼吸分隔 + 中英空格 + 禁止逐字左砍\n→ LiveCaptionStage (LCP 稳定 + 平滑 Refine)"]
        Stream --> Admitter["RealtimeSegmentAdmitter (每轨独立)\n换人≥0.8s · 句末标点≥6s · 换气停顿≥450ms(≥7s) · 兜底13s"]
        Diar --> Admitter
        Admitter -->|"<5ms 本地提交 Take 0"| Pub["Single Meeting TimelinePublisher\n跨轨重排屏障 + 原子写 Take 0/cut.auto/journal"]
    end

    subgraph ASYNC["Workflow B · 非实时后台管线（精密节拍 · 失败自愈 · 零阻塞实时）"]
        Pub --> NLE["SQLite NLE v12/v13\nTake 0 blocks + cut.auto + take.asr + journal"]
        Wav --> Slice["Safe Open-WAV pread\n(复用 wavSlice.ts · 授权区间裁剪)"]
        NLE -->|"未校准 Take 0 队列 / 缺口补录"| B1["B1 · AsyncBatchCalibrator (单轨串行)\n12–28s 上下文窗 · 18s 超时 + 重试 · 停录自动补全\n→ 写入单行 take.asr (原地保 turnId · 守围栏)"]
        Slice --> B1
        B1 --> NLE
        NLE --> B2["B2 · Translation Lane (并发≤2 · 默认关)"]
        NLE --> B3["B3 · Workspace AI (60s 周期 + 批注插队 · 锁外推理 CAS)"]
        NLE -->|"停录封口后异步低优"| B4["B4 · Audio-Jev (20.4 GB · 会后异步批跑 · 不争抢会中 GPU)"]
    end
```

### 2.1 分层原则（实时主干、异步精校与纯计算彻底解耦）

1. **实时主干（Workflow A · Realtime Capture & Admission）**：
   - 只负责「听见（WAV + Streaming STT）、辨人（142 MB Nemotron）、快切上屏（6–13s 本地 Take 0 落盘）」；
   - **唯一连续区间所有权**：由实时管线每轨单调分配连续、互斥的 `[lo, hi)` 窗口并推进 `settledThrough`，每段明确归属 `realtime_take0`、`batch_backfill`、`silence` 或 `muted`；迟到流式 delta（`< W`）严禁重复发布；SQLite 事务校验禁止区间重叠；崩溃重启仅按从 `0` 起的连续已覆盖前缀重建水位，WAV 未记账尾部登记 `unresolved`；
   - **严禁任何云端 Batch HTTP 阻塞实时上屏**；即使云端 Batch 慢 12s、429 限流或短暂断网，下方实时转录照常每 6–13s 稳健落字；
   - **说话人命名契约**：`diarObserverEpoch` 仅用于内部 `o${epoch}:${run}` 防重放/防跨重连混淆；仅 `reconnect === true` 或 `reset_ok` 递增 epoch；以 `(track, epoch, rawVoice)` 分配会议内单调递增的干净展示名（`远端-1`、`远端-2`、重连后 `远端-3`…），**严禁将 `@e1` 等内部后缀写入 `voice`/UI/头像**；前端展示/匹配/头像层统一兜底清洗历史 `@e\d+` 后缀并保留真实姓名；
   - **`local_only` 与流式断流补位**：当 `local_only`（无云端流式 STT）或流式断流造成有声区间无 Take 0 覆盖时，由 A 明确划出连续缺口窗口交 B1 原子认领（`local_only` 仅走本机 Kiwy `stt/default`，零音频出境）。
2. **非实时后台管线（Workflow B · Async Background Scheduler）**：
   - **B1 · `AsyncBatchCalibrator`（专用有界 O(1) 校准写入）**：
     - 持久化逐窗校准状态（Schema v14 本地独占列 `calibration_status`: `pending | retrying | done | skipped_fenced | failed` + `retry_count`，不改 Cloud Sync v3）；
     - 独立校验全链路正向 `cloud_allowed` 授权（覆盖请求区间、左右上下文、重试、恢复与整文件 Sync 上传；`local_only` 锚点存在或覆盖缺失一律 Fail-Closed 拒绝云端外发）；
     - 对新落盘的未校准 Take 0 段落按 1–2 段（12–28s）合窗发起 `MAI-2.5`（`timestamps: 'word'`、`transcribeStyle: 'clean'`），经专用事务方法 `vault.applyBatchCalibrationEdits`（仅允许首次写入精确匹配行 `base` 的 `take.asr` + 同事务可选 `cut.ai` 说话人修正并重算 `speakerOverride`，保留 `cut.user`/`text.user`/既有 Take/回声墓碑/批注/Workspace 引用全部围栏，按目标行版本 CAS 且**仅原地 SQL 更新受影响行，严禁全量重投影阻塞实时主干**）；
     - 跨行词界微调（`±2.5s`）仅允许在同轨、同 region、同说话人且相邻两行均未受围栏保护时原子执行，保持非空、时间单调与 `id`/`base` 稳定；
   - **失败自愈与停录收口顺序**：B1 单次预算 `18s` + `1` 次短退避重试；失败保留 `retrying`/`pending` 状态（屏幕已有 Take 0 保底），绝不跳过丢段；`endMeeting` 按序执行「停录排空 Take 0 → 封口 WAV → 自动收敛全部 B1 待校/缺口窗 → 刷新 B2/B3 → 签发终版 `notes.md` → 启动低优 B4 Audio-Jev」；
   - **B2 Translation / B3 Workspace AI**：独立解耦通道，B1 校准后若正文实质修订则标记 `dirtyTurnIds` 与按需刷新译文；
   - **B4 Audio-Jev（20.4 GB）**：移除全部两条会中实时入口（`commitAdmittedBatches` 与 `handlePublishedBatchWindow`），仅在停录 WAV 封口且 B1 收敛后以低优先级异步批跑（新录音启动时立即取消/让出 GPU），会中常驻显存稳守 **~142 MB**。
3. **无状态纯规划层（`apps/web/src/server/compute/batchWindowPlanner.ts`）**：
   - 零 I/O 纯函数，同时承载窗口级规划（`planBatchWindowCommit`）与 Take 0 异步精校映射（`planBatchCalibrationForTurns`）；
   - **有声尾段防吞字与真实静音校验**：注入基于 RMS + 峰值的 `isAcousticSilence(lo, hi)`——`phrases` 为空仅在完整静音证据成立时才认证 `silence`（否则 `hold`/`unresolved`）；`lastWordHi < probeEnd` 且尾段非静音时，水位回退至 `lastWordHi` 绝不越过有声尾段；
   - **前导闭标点与短句合并**：归一化时拆离词元前导闭标点（如 `。Today`、`，OpenAI`）并回挂合法前驱（逐字符校验无损重建）；短句仅在发布前合并（要求同可靠身份、无重叠、时间单调且非真实插话），已发布行禁止合并 ID。
4. **前端呈现与可观测层**：
   - `LiveStageBuffer` 按会议/轨道/流世代维护离散片段队列（按完整停顿块淘汰，绝不逐字左砍），按音频样本时间间隔（`>= 450ms`）插入视觉停顿空格与中英间距；Take 0 落盘时按音频样本游标精确裁剪（禁止脆弱的 `includes` 子串匹配误伤重复词）；
   - `LiveStageStore` 按轨道独立维护字素级 LCP（仅对变化后缀播放 220ms GPU-only 淡入）与 240ms 试探尾防闪空（显式提交清空、暂停、重置立即生效；B1 后台更新省略 `tails` 不打扰顶框）；
   - `sidebarConsoleViewModel.ts` 分桶维护最近有效实时样本（`stt`/`diarization`/`live_translate`，`500/1500ms`）与异步 Batch 样本（`6/12s`）及各自量程；每次 Batch 请求复用单条 `telemetryId`，取消/超时/围栏失效必收敛终态。

---

## 3. 核心契约与算法规范

### 3.1 录音模式、隐私路由与 `mic` 授权边界

必须严格区分四种场景（修复旧草稿将 `mic` 恒等价为 `我` 的错误）：

| 场景 | Diarization 归属 | Batch `diarization` | 说话人归属 | 触发策略 |
| :--- | :--- | :---: | :--- | :--- |
| **`dual` → `remote`** | Kiwy `remote`（142 MB） | `true`（防重叠字序交错） | Kiwy 连续声纹 + 实名绑定 | S2+ 触发 |
| **`dual` → `mic`** | 无 | `false`（提速 ~28%） | 专属本地发言人（`我`） | 发言突发门控（降低无效上传与提升召回，**不宣称等同隐私开关**） |
| **`mic`-only（线下多人会议室）** | **Kiwy `mic`（142 MB）** | **`true`** | **多人声纹（`远端-k` / 实名绑定）** | **与 `remote` 完全一致的 S2+ 触发** |
| **`remote`-only** | Kiwy `remote`（142 MB） | `true` | Kiwy 连续声纹 + 实名绑定 | S2+ 触发 |

**严格隐私与输入授权契约（全链路持久化防绕过）**：
1. **按会议/按区间持久化音频目的地权限（独立于后续全局设置变更）**：在本地独占表 `meeting_capture_journal` 中持久化每场会议/每个 region 的 `audioDestinationPolicy`（`cloud_allowed` | `local_only`），**不受后续全局设置切换或重启影响**；任何缺少或无法校验授权策略的音频区间一律 **Fail-Closed（拒绝云端外发）**。
2. **全链路统一出口门禁（覆盖录制后所有路径）**：以下所有音频出口执行前必须强制核查该会议/区间的持久化目的地权限，只要所涉音频文件内包含任意禁止云端外发的区间，即拒绝整文件外发且禁止复用陈旧压缩缓存（`.m4a`）：
   - 实时 Streaming STT、实时云端音频翻译、实时 Batch STT 与断点恢复；
   - **停录后 Cloud Sync 音频 Blob 准备与上传**（[syncEngine.ts](../apps/web/src/server/syncEngine.ts#L701-L769)、`prepareAndUploadMeetingBlobs`：即使全局 `audioPolicy: 'compressed'` 开启，对 `local_only` 会议或含禁止区间的音频一律禁止上传音频 Blob，也禁止压缩失败后回落上传 WAV）；
   - 现有 `compute_transcribe`（[substrate/routes.ts](../apps/web/src/server/substrate/routes.ts#L148-L163)）、局部重转录（`retranscribe/preview|apply`）与 Phase 4 整场校准——均拒绝为 `local_only` 会议选用云端引擎；策略变更时同步重检并取消已排队任务。
3. **`local_only`（仅本地模式）**：路由初始化即关闭全部云端音频链路，允许无 Streaming STT 直接录制，Batch 路由至已验证的本地 Kiwy（`stt/default`），本地 Batch 亦不可用时纯录音并登记 `unresolved`。
4. **输入静音 / 禁用区间**：在音频进入 Streaming、Batch **与 WAV 存储**之前即刻截断——在 Rosō 内静音/禁用期间，**写入 `audio/*.wav` 的对应样本显式清零（全零静音 PCM）**并排除出 `authorizedSpans`，确保无论是实时切片还是事后整文件导出/同步，均绝不携带静音期未授权音频；`dual-mic` 的 ±0.5s padding、1.0s 左上下文、重试与刷尾一律裁剪在 `authorizedSpans` 内。
5. **`dual-mic` 突发门控实现**：基于**未缩放的原始 Int16 归一化 RMS**（`sqrt(mean((s / 32768)^2))`，严禁复用乘以 `3.2` 的 [computePcmRmsLevel](../apps/web/src/server/wavWriter.ts#L44-L53)），搭配滞回双阈值（起音/保持阈值）、有界 pre-roll（`<= 0.5s`）、轻声补充证据与现有回声抑制掩码；仅作为降本与召回调优机制，不替代显式静音与授权门禁；长发言超 `35s` 时复用统一水位回退分段。

### 3.2 Provider 统一契约与 MAI-Transcribe-2.5 参数规范

升级 [providers.ts](../apps/web/src/server/providers.ts) 而不破坏现有路径式 [compute/transcribeCompute.ts](../apps/web/src/server/compute/transcribeCompute.ts)：

1. **配置优先于密钥探测**：显式尊重用户在设置页选定的 `stt` / `batchStt` / `privacyRoute`，不再因检测到某密钥存在而悄悄切走路由。
2. **统一归一化输入结构（`BatchWindowProposal`）**：所有引擎统一映射为同一结构，并携带明确时序可信度标签：
   - `timingMode: 'exact_word'`（MAI-2.5 `timestamps: "word"`、Kiwy `whisper-large-v3-turbo`）
   - `timingMode: 'estimated_phrase'`（Gemini Batch 或缺失/非法词时间戳时的降级，复用 `estimatePieceSpans`）
   - `timingMode: 'stable_stream'`（Streaming 降级兜底）
   - `timingMode: 'unavailable'`（彻底失败，转入待恢复区间）
3. **MAI-2.5 内存 WAV 直传适配器**：
   - 会中窗口直接以 `Buffer` 内存直传（零临时文件 I/O），请求体严格使用已验证的白名单参数：
     ```json
     {
       "diarization": { "enabled": true },
       "enhancedMode": {
         "enabled": true,
         "model": "MAI-Transcribe-2.5",
         "modelOptions": { "timestamps": "word", "transcribeStyle": "clean" }
       },
       "phraseList": { "phrases": ["..."] }
     }
     ```
   - `mic` 在 `dual` 模式下设 `diarization.enabled: false`；`remote` 与 `mic`-only 模式下**必设 `true`**（避免重叠抢话逐字交错）；
   - **省略 `locales`**（传多语种数组会报 HTTP 400），且**禁止将缺失 `locale` 默认标为 `zh`**；
   - **禁止传 `diarization.maxSpeakers` / `minSpeakers`、`enhancedMode.prompt`、顶层 `context` 或顶层 `modelOptions`**；
   - 统一超时契约：会中短窗统一预算 **`12s`**（覆盖队列+读盘+HTTP+解析），整场 M4A 离线上报（按需 opt-in）预算 **`90s`**；
   - 结构化错误分类：`auth`、`invalid_input`、`rate_limited`（保留 `Retry-After`）、`aborted`、`empty`、`transient`，触发 Provider 级冷却与单次恢复探测。
4. **双语热词治理**：
   - 前两个窗口采用中性热词（仅确切专有名词/产品缩写，不注入普通高频词如 `Teams`/`code`）；
   - 依据已确认文本的实际字符分布（而非缺失的 `locale` 字段）动态判断会议主语种，中文会优先注入参会人中文名/别名并避免无中文名时单放英文拼音名；同时作用于初始热词与会中更新热词。
5. **Mock 与离线测试契约**：`ROSO_AI_MOCK=1` 保持确定性合成流式 finals，并增加可脚本化的 Mock Batch 窗口响应，确保现有离线 E2E 零波动。

### 3.3 三进度游标、触发优先级与防活锁保证

为彻底杜绝静默丢稿与活锁，每条音轨维护三个严格单调递增的样本游标：
- **`writtenThrough`**：已完整 `writeSync` 落盘到 WAV（循环写满所有字节或标记轨道失败）的对齐样本上限；
- **`attemptedThrough`**：当前已发起或正在请求的最高样本边界；
- **`settledThrough`（`W`）**：已通过数据库事务持久化为 Take 0 块，或已明确核验为静音/已登记为待恢复区间的最高样本边界。

**触发调度契约**（每条触发事件带单调 `triggerId`，单次消费，要求 `probeEnd > W`，队列合并均以最新 `W` 重算）：
1. **最高优先级 — 生命周期收口 / 积压排空**：`pause`/`modeSwitch`/`end` 收口或积压 `writtenThrough - W >= 48s` 时，立即以 `<= 35s` 有界块分批排空，**严格抢占一切普通信号**；
2. **声纹稳态换人**：Kiwy 确认新说话人持续 `>= 1.0s` 且稳定滞后 `1.2s`，`switchSample - W >= 5s`；
3. **流式句末标点**：Streaming 产出终结标点且后续 `>= 1.2s` 有新内容，`punctSample - W >= 12s`；
4. **声学长静音谷**：连续静音 `>= 800ms`，`bufSec >= 22s`，距上次探测 `>= 10s`；
5. **常规兜底上限**：`bufSec >= 35s`，对齐最近 4s 最低能量点。

**确定性防活锁强切规则（覆盖「`W+2s` 有句号 + 后续 55s 无句号」与 `<4s` 尾段反例）**：
定义保证最小正向推进量 `minAdvance = min(4.0s, probeEnd - W)`（且恒满足 `C <= probeEnd`）。当 `probeEnd - W >= 48s` 或处于排空/收口强切模式时，无论窗口内早期是否存在 `< 4s` 句号，**强制至少推进 `minAdvance`**，按优先级依次选取安全切点 `C <= probeEnd`：
1. 最晚且满足 `C >= W + minAdvance` 的跨说话人共同句末标点；
2. 最晚且满足 `C >= W + minAdvance` 的子句标点（`,;，；、`）且不截断活跃词；
3. 最晚且满足 `C >= W + min(12.0s, probeEnd - W)` 的词边界（优先能量低谷）；
4. 直接推进至 `probeEnd`（标记 `forcedCut: true`）。

### 3.4 重叠语音下的共同安全水位 `[W, C)`、双侧重解码对齐与降级边界

解决多说话人重叠发言、跨窗重解码时间抖动（±20ms）与 Batch→Streaming 切换时的重复/丢字问题：

1. **逐 Phrase 独立无损归一化**：
   - 将每个 MAI phrase 的 `words[]` 转换为严格遵循 [timeline.ts](../apps/web/src/server/timeline.ts#L186) 无损拼接语义的 `pieces[]`（保留英文词间空格，将 `durationMilliseconds === 0` 的孤立标点与闭合引号归宿到前驱词元，校验拼接后文本与 `phrase.text` 一致性；若词时间戳缺失、倒退或严重偏离 `phrase.text`，自动回退至 `phrase.text` + `estimated_phrase` 计时）。
   - 所有样本偏移显式按 `sendLo + Math.round(ms * 16)` 还原并钳位至 `[sendLo, probeEnd]`。
2. **水位 `W` 双侧有序 1-to-1 对齐（先对齐、后应用 `[W, C)`，消除 ±20ms 抖动丢字/重字）**：
   - 内存中同时保留跨越水位 `W` 的两份有界边界证据：**已提交后缀**（`committedSuffix`，`W` 之前最近 ~8s 的词序）与**上次留存未提交前缀**（`heldHead`，上次 Probe 保留在 `>= W` 的词序，如 `[10.020, 10.300)`）；
   - 新窗口解码返回后，**先**对左上下文与跨越 `W` 附近的词元，与 `committedSuffix` 和 `heldHead` 按出现顺序执行**单调 1-to-1 序列匹配**（综合 `track`、声纹/说话人证据、归一化文本与时间邻近度）：
     - 与 `committedSuffix` 1-to-1 匹配上的重解码词（哪怕本次时间戳右移越过 `W`）判为已提交并跳过，未匹配上的第二次出现（如真实连说“对对”）完整保留；
     - 与 `heldHead` 匹配上（哪怕本次时间戳左移到 `9.980 < W`）或未匹配到 `committedSuffix` 的跨界词，**保留其原始归属证据并纳入本次待提交序列**，绝不因 `lo < W` 静默丢弃；
   - 完成双侧边界对齐后，再按半开归属区间 `[W, C)` 提交本窗内容，并刷新下一轮的 `committedSuffix` 与 `heldHead`。
3. **跨说话人共同安全切点 `C`（Common Safe Cut）**：
   - 严禁仅看数组最后一个 phrase 的末尾来判断整窗是否闭合；
   - 候选水位 `C` 成为安全切点须同时满足：**① 没有任何活跃 phrase 的词跨越 `C`；② 所有延伸至 `C` 附近的活跃 phrase 均已以终结标点收束**。
   - 若 A 在 `[0, 12s)` 未说完而 B 在 `[8, 9s)` 插入 `"Yes."`：连接在同一重叠图内的 `{A, B}` 共同回退至 A 之前的安全句末（或共同留在缓冲中等待 A 说完），绝不因 B 的句号硬切 A，也不因回退切碎 B。
   - 当触达防活锁强切上限被迫在 `C` 处切开重叠组时：对所有跨越 `C` 的 phrase 按时间精确一分为二，每个跨界词只归属一次，将切点两侧词身份分别记入 `committedSuffix` 与 `heldHead` 并标记 `forcedCut: true`。
4. **`stable_stream` 降级路径复用同一规划器与边界校验**：
   - `FallbackStreamBuffer` **不绕过规划器直连发布器**；降级时将其稳定流式片段送入同一套归一化与 `committedSuffix` 有序对齐流程；
   - `receiptSample` 仅作为粗略时间提示（因 Streaming 回调可能滞后 1–2s，如 `t=9s` 语音在 `t=11s` 才回调）；若降级流式片段与已提交 Batch 前缀的重叠无法明确消歧，**宁可将该模糊区间登记为 `unresolved` 待恢复，也绝不将其错误认证为已定稿语音**。

### 3.5 Kiwy 覆盖集合 `D` 门控、房间未知说话人与重叠段投影

1. **完整保留覆盖集合与观察者协议**：沿用 [trackCapture.ts](../apps/web/src/server/trackCapture.ts#L509-L670) 的 `diarCoveredSpans`（区间集合，而非单一标量 `maxHi`）、`observerEpoch` 与区间快照裁剪逻辑（[trackCapture.ts](../apps/web/src/server/trackCapture.ts#L1283-L1306)）——严格保持其既有行为：**拒绝乱序 `seq` 与重叠重放、允许前向空洞（forward gaps）、并将仅更新映射（assignment-only）约束在前沿范围内**，同时正确处理 Kiwy 断线重置。
2. **并行等待 + 有界门控 + `mic`-only 未知说话人安全兜底**：
   - Batch HTTP 可立即发起，但身份投影门控等待 `diarCoveredSpans` 实际覆盖 `[W, C)`（若全窗用于映射则覆盖至 `probeEnd`）且声纹分配稳定，设有限墙钟等待上限（`<= 2.5s`，排空/收口时直接放行）；
   - 超时不猜测、不伪造身份，诚实标记 `uncovered`/`ambiguous` 发布；**特别针对 `mic`-only（线下多人会议室）模式**：因 [timeline.ts](../apps/web/src/server/timeline.ts#L1706-L1715) 的 `defaultResolveSpeaker` 会将 `track === 'mic' && voice === null` 渲染为 `我`，当 `mic`-only 出现未覆盖/未知声纹时，必须在冻结的 `cut.auto` 中**显式写入中性 `speakerOverride`（如 `未识别`）**，将 `我` 严格保留给 `dual` 专属 `mic`，避免多人会议室发言在 SQL 与 Cloud Sync 重组后被误归为自己。
3. **重叠语音的单调块与投影语义**：
   - **每个单调 phrase 产出独立 `MediaBlock` 与强制 `cut.auto` 起点**（若单 phrase 内部时间戳回退则拆分或降级）；允许相邻重叠 phrase 的 `MediaBlock.pcm` 包络重叠，并显式校验每条 `est[i]` 合法且落在父区间内；
   - 声纹投影按 phrase 独立重置声学扫描游标（修复 [timeline.ts](../apps/web/src/server/timeline.ts#L1120-L1147) 前向扫描在重叠回退时漏扫的问题）；
   - 利用非重叠（独占语音）子区间将 MAI 窗内局部 speaker 映射至 Kiwy 持久 `voice`；对真实同时发声的两条重叠 phrase 均显式标 `overlap: true`，**禁止跨同时说话人做平滑合并**，保留真实短插话，严禁把时间回退的两个 phrase 合并进同一 `TranscriptTurn`（避免 `lo/hi` 反转）；已发布的 `cut.auto` 一旦落盘即冻结。

### 3.6 实时安全读取开放 WAV（Published Length Contract）

1. 加固 [IncrementalWavWriter.appendPcm16](../apps/web/src/server/wavWriter.ts#L116-L120)：循环调用 `writeSync` 直至全部字节写完（遇短写/异常则置错并拒绝推进 `writtenThrough`），确保存储边界严格可信。
2. 切片读取严格复用到 [compute/wavSlice.ts](../apps/web/src/server/compute/wavSlice.ts) 的 `readExact` 与 WAV 头生成原语：在 `writtenThrough` 范围内快照 `(filePath, fileIdentity, [lo, hi])`，以独立只读 `FileHandle` 按固定偏移 `44 + lo * 2` 做位置读并在 `finally` 关闭，正确兼容 `0xffffffff` 流式占位头；遇短读/截断直接中止本次提交，绝不拿残片推进水位。

---

## 4. 单一发布器、生命周期并发与 NLE Schema v12 一致性

### 4.1 单一会议发布器（`TimelinePublisher`）与跨轨重排屏障

修复双轨独立异步队列导致 `SQL`、`composeTimeline()` 与 `Sync v3` 投影不一致的隐患：

1. **唯一发布入口**：`mic` 与 `remote` 各自在锁外完成 WAV 读取、Batch HTTP 与纯函数规划，产出 `TrackCommitProposal` 提交给会议唯一的 `TimelinePublisher`；
2. **有界跨轨重排屏障**：每 region 维护统一展示时钟；当某轨提案就绪而另一轨存在更早时间段的在途提案时，屏障最多短暂缓冲 `<= 2.5s` 等待较早段落先发布（同刻平局 `remote < mic`）；超时后按到达顺序放行并记录延迟规则，**确保任何时刻 SQL 写入顺序与 `composeTimeline()` 按 `blockSeq` 重排顺序 100% 严格一致**；
3. **发布事务内现场分配序号与稳定窗口幂等**：在极短的同步 SQLite `BEGIN IMMEDIATE` 事务内，按**稳定窗口身份 `windowKey = (meeting_id, track, region, lo_sample, hi_sample)`**（独立于 `requestId` 与新分配的 `seq`）先查询本地表 `meeting_capture_journal`：
   - 若该 `windowKey` 已记录 `committed`/`silence` 且内容哈希一致，直接幂等返回已记录的 `(seqRange, turnIds, C)`，绝不重复分配新 `seq`；若同一 `windowKey` 出现内容冲突，抛出冲突错误（Fail-Closed）；
   - 首次落盘时，现场分配会议全局递增 `seq`、轨道稠密 `first`（从当前轨道末尾接续）与全局唯一 `turnId`；冻结 `speakerOverrides`，通过 `composeTimeline()` 派生并写入 `transcript_turns`，严格保持 `b-SEQ` 键与既有 `{seq, base}` / `{seq, pcm}` `basis` 输入格式；
4. **增强 `admitLiveBlocksBatch`**：在**同一 SQLite `BEGIN IMMEDIATE` 事务**中原子写入所有 phrase 块、`cut.auto`、`acoustic.diar`、per-block `suppressedEcho` 掩码以及 `meeting_capture_journal` 进度记录；仅在事务提交成功后推进内存 `settledThrough` 并经既有 **WebSocket** 事件（`transcript_committed.tail` / `transcript_updated.tails`，保持元信息/富化更新省略 `tail` 的语义）广播与触发下游副作用（回声统计、活跃/空闲计时、用量、实时翻译、Audio-Jev、dirty turns、告别检测与早触发 tick）。

### 4.2 生命周期序列化与写锁解耦（Zero Race）

1. **每场会议串行状态机**：`start`、`pause`、`resume`、`setRecordingMode`、`end`、`discard` 进入单一串行生命周期队列，绝不并发交错；`endMeeting` 共享单一 `endPromise` 去重。
2. **关闭区域冻结与七元组发布围栏**：
   - 发生 `pause`、模式切换、重连或 `stop` 时：先冻结待关闭 region 的 `(endSample, mode)` 并停止新帧进入该 region → 在统一截止时间内排空 Streaming 与 Kiwy Diar 世代 → 通过 per-region `AbortController` 取消或汇合旧 Batch 请求 → 执行一次有界排空操作（按 `<= 35s` 分批提交所需的全部短事务，直至整段闭环结算，绝不遗漏超长积压）；
   - 任何提交（含 Batch 成功、超时与降级）在进入发布事务前必须同时校验 **7 项围栏**：`(captureToken, track, region, requestId, expectedW, allowedPhase, !discarded)`，彻底杜绝超时旧回调污染新录音或与降级双写。
3. **写锁瘦身与工具回调暂存（Slow I/O 全部移出 `runWithWriteLock`）**：
   - Batch HTTP、Kiwy 请求、Workspace LLM `generateWithTools` 与终版纪要生成**全部在写锁外基于只读快照 `(transcriptRevision, cursor)` 执行**；
   - **`executeTool` 回调同样严格只读暂存**：包括保留的 `replace_term_globally`（[orchestrator.ts](../apps/web/src/server/orchestrator.ts#L6572-L6619)）在内，工具执行期间**禁止直接写库或发出 WebSocket 广播**，改为将变更暂存至内存草稿，待生成完成后进入短写锁统一 CAS 校验相关修订号与游标再原子提交并一次性广播（CAS 失败则零副作用丢弃）。
4. **停录体验与纪要门禁**：`endMeeting` 保留捕获所有权直至双轨排空、派生状态刷新与 `asset` 封口完成，允许 UI 立即切入复盘页并明确显示 `finalizing` 状态；随后检查 `meeting_capture_journal`：仅当**无未解决 `unresolved` 缺口**（或经用户显式确认）时才签发权威终版纪要，否则保持 `pending_recovery` 提示并暂缓终版定稿。

### 4.3 同库原子检查点与崩溃重启（Zero Split-Brain & Zero Silent Loss）

为根治“SQLite 与外部 JSON 侧车文件双写分裂”导致的崩溃重插/丢稿风险，引入**本地独占 SQLite 表（Schema v13，不纳入 Cloud Sync v3 同步包，零改动 Sync 协议与旧客户端兼容）**：

- **`meeting_capture_journal`（主键 `(meeting_id, track, region, lo_sample, hi_sample)` 原子记账）**：记录 `(window_hash, outcome, settled_to_sample, seq_start, seq_end, turn_ids_json, destination_policy, created_at, updated_at)`；
  - `outcome` 枚举与单向状态迁移：`committed`（终态，已转写落盘）、`silence`（终态，经多帧峰值 + 归一化 RMS 双核验的无人声静音，零块落盘）、`muted`（终态，已静音/禁用清零区间）、`unresolved`（可恢复态，双引擎失效或边界不可消歧的待恢复缺口，仅允许通过单次原子事务按自身主键迁移至 `committed` 或 `silence`，并禁止与已终态区间重叠）；
  - 与 `meeting_media_blocks` / `transcript_turns` 在**同一 `BEGIN IMMEDIATE` 事务**内原子提交，彻底消除跨存储崩溃窗口。
- **区分「已核算进度（`accountedThrough`）」与「转写完整度（`completeness`）」**：
  - 严禁通过 `MAX(hi_sample)` 推算水位（强切跨界词可能超出 `C`，静音无块，且后续成功块会掩盖前序缺口）；
  - 崩溃重启或 `resumeMeeting` 仅从 `meeting_capture_journal` 重建每轨 `settledThrough`、缺口列表与持久化目的地权限；无法校验历史区间时 Fail-Closed 标记为 `unresolved`；
  - 恢复任意 `unresolved` 缺口时按其自身 `(lo_sample, hi_sample)` 独立恢复与落盘，绝不重放已提交前缀。
- **双引擎同时失效**：绝不插入空块、绝不静默跳过——原子写入一条 `outcome = 'unresolved'` 记录，并在 UI 温和展示待恢复状态。
- **内存有界**：所有积压均落盘于开放 WAV 文件，内存仅保留有界 RMS 环、已提交 8s 边界后缀与受限流式降级块（超出上限即刻释放并落盘为 `unresolved` 待盘面恢复）。

### 4.4 `LiveCaptionStage` 展示缓冲与降级缓冲分离

Streaming 回调时间戳仅为最新音频到达点，无法精确对应 `W` 处的词边界，因此将两个职责彻底拆开：
1. **`LiveStageBuffer`（前端实时广播台）**：每轨仅保留有界近期尾串（如按字素数与存活时长上限约束在约 2 行可视内容），每次覆盖 `hypothesisText`、追加稳定 `delta`；当发布器推进 `settledThrough` 时，通过保守后缀匹配裁剪已提交部分，经既有 WebSocket `transcript_committed.tail` / `transcript_updated.tails`（追平/静音推进/重置/暂停时显式 `null`，富化/元信息更新省略 `tail`）同步给 `LiveCaptionStage`，保留较新未确认文本直至过期；
2. **`FallbackStreamBuffer`（降级持久化源）**：独立保存带 `(streamEpoch, receiptSample)` 的稳定流式片段，仅在 Batch 退化时送入 `BatchWindowPlanner` 做统一归一化与双侧边界去重（见 §3.4.4）。

### 4.5 NLE Schema v12 与多 Turn `take.asr` 的清晰边界

- **Phase 1–3 严格保持既有 NLE v12 轨道语义 + 单行 `take.asr` + Cloud Sync v3 协议**：
  - 实时 Batch 产出直接作为干净的 Take 0（`meeting_media_blocks`）+ `cut.auto` + `acoustic.diar` 落盘，**100% 兼容现有 `PATCH` / `PUT` / `cut.user` / `text.user` / Workspace 锚点 / Annotation 围栏以及所有版本 Cloud Sync v3 客户端**（注：本地 SQLite 升级至 v13 新增本地独占表后，仅影响旧版二进制直接打开同一本地数据库文件——[vaultSchema.ts](../apps/web/src/server/vaultSchema.ts#L1708) 将按既有版本守卫拒绝，不影响跨端 Cloud Sync v3 同步）；
  - 既有单行局部重转录（`/api/meetings/:id/turns/:turnId/retranscribe/preview|apply`）保留并通过显式原子替换策略处理对活跃单行 `take.asr` 的后续人工编辑。
- **多 Turn 整轨 `take.asr`（复盘按需「整场深度精校」）明确延后至独立设计的 Phase 4**：
  - 必须先补齐独立评审契约：整行扣减所有受保护区（`cut.user`、`text.user`、既有 `take.*`、回声墓碑、Workspace/Annotation 围栏，拒绝部分覆盖并原样保留受保护 `turnId`）、跨轨交错 `pubSeq`、单 subturn 编辑/删除/改人/术语替换语义、`notesStale` 与条件回退（保留期间新增人工编辑）、编码器可用性与 M4A 预检/分片兜底，以及 Sync 客户端版本能力协商（防止旧客户端按旧投影逻辑拒收新包）。

---

## 5. 代码精简与依赖迁移清单（精确影响面）

为确保零静默破坏，每一处删除/替换均须先完成全部调用方、测试与 E2E 迁移：

| 影响面 | 现有依赖点 | 迁移与处置策略 |
| :--- | :--- | :--- |
| **局部重转录（Localized ASR）** | `orchestrator.ts:113–121, 5305–5456`、`index.ts:2310–2356`、`nle-timeline.spec.ts:172–265`、`index.test.ts:1929–1975` | 删除 `timelineRepair.ts` 前，先将 `buildLocalizedAsrTake`、WAV 身份校验、受保护区间与 preview/apply 守卫抽离至独立小模块；将 15s 单段硬限制放宽或改为分片支持以匹配 8–30s 新段落 |
| **MCP / CLI / Compute** | `mcp/server.ts:785–836, 1381–1411`、`cli/index.ts:196–199, 346–380`、`compute/transcribeCompute.ts`、`compute/fuseTranscript.ts` | 100% 保持现有无状态 `compute_transcribe`、`put_transcript`、`patch_transcript` 与修订号守卫不变；新纯规划器置于 `compute/batchWindowPlanner.ts` 并复用 `compute/wavSlice.ts`，避免重复实现 |
| **Workspace AI 工具** | `orchestrator.ts:146–164, 303, 342, 1069–1116, 4980, 6259–6393, 6572–6634, 6981`、`providers.ts:2182, 2279` | 成套移除 `refine_transcript_turn`、`choose_transcript_edit`、对应提示词/菜单/进度回退特判与 Mock 调用、以及 `olderUnrefined` 重入与停录判定；**保留**批注修正能力；将 `replace_term_globally` 明确收敛为用户显式指令或完整受围栏保护的策略（覆盖 `text.user` 与活跃 `take.asr`），同步更新 `orchestrator.test.ts` |
| **捕获副作用与辅助函数** | `orchestrator.ts:3967–4130`、`timeline.ts:2083`、`trackCapture.ts:702` | 完整保留回声掩码、说话人绑定、活跃/空闲计时、用量、翻译、Audio-Jev、dirty turns、告别检测与早触发 tick（停录排空期间不再重武装录制计时器）；用轻量时长/RMS/重叠规则替代原 ATD 门控来驱动 Audio-Jev；**保留** `estimatePieceSpans` 供历史合成、Mock、空稿恢复与局部重转录使用 |
| **ATD 与 ForcedAligner 清理** | `audioIntel.ts:455, 811, 933, 1030`、`index.ts:917–925, 979, 1263`、`appSettings.ts:41, 304, 497, 771`、`.env.example:46`、`orchestrator.ts:2690, 3409–3510`、`shared/types.ts:707, 721, 903, 1175`、`offlineTransport.ts:567, 734` | 成套移除客户端注入、健康探测、会话、写入与设置项；**保留**对历史 `timing.align`/`cut.ai` 轨道与历史 `turn_detection` 用量记录的只读兼容，以及 MAI 协议线上必需的 `turn_detection: null` |
| **前端 UI 与 E2E** | `SettingsView.tsx`、`sessionState.ts`、`usageStatsState.ts`、`sidebarConsoleViewModel.ts`、`liveStageViewModel.ts`、`LiveCaptionStage.tsx`、`styles.css`、`perfGate.test.ts`、`live-recording.spec.ts`、`navigation-and-search.spec.ts` | 同步清理 ATD 状态块（改为 Batch 状态或精简监控格）与设置页 ATD 模型项，同步更新对应单测与 Playwright E2E 断言 |
| **离线评测脚本** | `apps/web/scripts/eval-pipeline.ts`、`verify-meeting-replay.ts` | 将 `eval-pipeline.ts` 的 L4 迁移为确定性 Buffer→Batch 回放夹具（保留 Gemini 空提交覆盖与 L1/L2/L5 不变量）；在 `verify-meeting-replay.ts` 增加接缝、延迟、覆盖率与隐私零越界断言 |

---

## 6. 分阶段实施路线与验收门禁

### Phase 1 · 契约冻结与纯规划器（离线验证闭环）
- 加固 `IncrementalWavWriter` 完整写保障与基于 `compute/wavSlice.ts` 的安全开放 WAV 读取；
- 升级 `LarkyMaiSttProvider` 内存 WAV 适配器（`enhancedMode.modelOptions: { timestamps: 'word', transcribeStyle: 'clean' }`、按模式 `diarization`、结构化错误与 `Retry-After`、双语中性热词）；
- 实现零 I/O 纯规划器 `compute/batchWindowPlanner.ts`（逐 phrase 无损归一化、跨说话人共同安全水位 `[W, C)`、后缀去重、强制最小推进防活锁、重叠单调分块与 Kiwy 覆盖集合投影），使用 `composeTimeline()` 作为投影预言机，通过脚本化 Provider 轨迹与真实会议离线夹具验证全部对抗用例（重叠交错、0ms 标点、20ms 首词、`W+2s` 句号+55s 无标点、真实重复词、静音/噪声、延迟/缺口 Kiwy）。

### Phase 2 · 单一发布器与会中主链路接入
- 拆分 `LiveStageBuffer`（有界 2 行展示）与 `FallbackStreamBuffer`；
- 实现 `TrackWatermarkBuffer`、`TimelinePublisher`（跨轨有界重排屏障 + 增强 `admitLiveBlocksBatch` 幂等与 echo 掩码）与本地独占表 `meeting_capture_journal`（Schema v13，不改动 Sync v3 同步包）；
- 将 `orchestrator.ts` 接入序列化生命周期转换、七元组发布围栏、锁外慢 I/O（含 `executeTool` 暂存与 CAS 提交）、持久化音频目的地门禁（覆盖录制、Cloud Sync Blob 上传与 `compute_transcribe`/局部重转录）；
- 停录改为有界排空尾窗 + 刷新派生状态 + 仅在无未决 `unresolved` 缺口（或用户显式确认）时签发权威终版纪要。

### Phase 3 · parity 验证后整体瘦身与清理
- 从 `timelineRepair.ts` 抽离局部重转录与共享 WAV 校验并补齐 >15s 分段支持；
- 移除 `runFirstCloseTimelineRepair`、`choose_transcript_edit`、`refine_transcript_turn`、ATD 与 ForcedAligner 全链路、流式 CJK 切分启发式；
- 同步更新 Web UI、设置页、E2E 与 `eval-pipeline.ts`，更新 [02-audio-and-ai-pipeline.md](./02-audio-and-ai-pipeline.md) 与 [05-open-platform-and-mcp.md](./05-open-platform-and-mcp.md)。

### Phase 4 · 按需整场深度精校（独立设计评审门禁）
- 在 Phase 1–3 线上稳态运行后，单独评审多 Turn `take.asr` 与 Sync 客户端能力协商、全围栏整行扣减与条件回退协议，再开放 `POST /api/meetings/:id/calibrate`（`dryRun` / `revert`）与 MCP/CLI 集成。

### 强制验收门禁（每阶段合并前必过，以下为拟实施测试计划）
1. **数据一致性与崩溃幂等**：任意对抗编辑、双轨乱序返回、±20ms 重解码抖动、真重复词、Batch→Stream 滞后 delta 切换、事务内外崩溃重启、静音/缺口交错、`sub-4s` 尾窗、回声掩码、`mic`-only 未知说话人、以及 Cloud Sync v3 导入导出后，SQL `transcript_turns` === `composeTimeline()` === Sync 往返校验 100% 严格相等；
2. **全链路隐私与无损底线**：实测 `local_only` + Cloud Sync 开启、压缩失败回落、修改全局设置后重启、混合路由、静音区间与 `compute_transcribe` 云端调用下，出境云端音频字节严格为 `0`；零重复归属词；双引擎失效时零静默吞稿且门禁终版纪要；
3. **标准仓库质量门禁**：`bun fmt --check --no-script`、`bun check --no-script`、`bun lint --no-script --max-warnings=0`、`bun test`（`>= 90%` 行/函数覆盖率）、`bun run eval:pipeline`、`bun run build` 后执行 `bun run test:e2e`（隔离端口 + `ROSO_AI_MOCK=1`）；
4. **回放指标报表**（隔离私有录音，不入 Git）：按语种、录音模式与重叠区间分别报告召回、重复率、句中切分率、声纹归属准确率、P50/P95 上屏延迟与外发音频倍率。
