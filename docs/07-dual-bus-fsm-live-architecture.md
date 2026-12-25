# 07 · 实时录制双总线与多路状态机解耦架构（Dual-Bus Multi-FSM Live Recording Architecture）

> 本文档定义 `roso` 实时录制子系统的模块化解耦重构规范，作为 [06-buffer-to-batch-timeline.md](./06-buffer-to-batch-timeline.md) 在工程架构层的彻底落地：
> - **问题根源**：[06](./06-buffer-to-batch-timeline.md) 确立了「实时 Take 0 + 后台 B1 精校」的数据流，但在代码组织上仍将 12+ 个子域堆叠在 `orchestrator.ts`（~11,000 行）、`liveBatchCommitter.ts`（~4,100 行）与遗留的 `trackCapture.ts`（1,268 行）中，缺乏显式状态机与总线隔离边界，导致接缝重转、跨轨语序上浮、Batch 连锁触发、重复副语言分析、底噪假缺口与状态灯漂移等问题反复出现；
> - **核心重构方向**：按**「2 条严格隔离的事件总线（`RealtimeBus` 实时总线 + `PipelineBus` 非实时异步总线）+ 13 路职责单一的显式有限状态机（Multi-FSM）+ 1 路无阻塞纯投影器（`LiveStageProjection`）+ 单一持久化写边界（`TimelineStore`）」**重组实时录制模块，模块间仅通过强类型事件订阅与广播轻耦合协作；
> - **四层可测性契约（T1–T4）**：每个 FSM 采用纯函数状态迁移 `(state, event, nowMs) => { state, effects }` 支持零 I/O、确定性 `FakeClock` 独立单测；总线层提供编译期 + 运行期 DAG 拓扑与契约闭合门禁；拼装层提供基于 `FakeClock` + 真实临时 SQLite 的双轨集成仿真器（`LiveSessionHarness`）分时点校验 5 大全局不变量与 11 组极端交错场景，并衔接合成音频离线回放与 Chromium E2E。
>
> 配套文档：[01-architecture.md](./01-architecture.md) · [02-audio-and-ai-pipeline.md](./02-audio-and-ai-pipeline.md) · [03-quality-and-self-eval.md](./03-quality-and-self-eval.md) · [05-open-platform-and-mcp.md](./05-open-platform-and-mcp.md) · [06-buffer-to-batch-timeline.md](./06-buffer-to-batch-timeline.md)

---

## 1. 现状架构盘点与 6 大耦合病根

### 1.1 现状模块体量与职责混杂度

| 现有文件 | 行数 | 当前承载的混合职责 | 结构性缺陷 |
| :--- | ---: | :--- | :--- |
| `apps/web/src/server/orchestrator.ts` | `~11,000` | `ActiveSession`（50+ 可变字段、11 个定时器）、Helper WS、WAV 写入、双路流式 STT 重连、Kiwy Diarization WS、同传、自动散会、翻译队列、副语言队列、Workspace LLM、终版纪要、停录缺口恢复、Copilot、Vault AI | 单体上帝类；生命周期切换（`pause` / `resume` / `setRecordingMode` / `endMeeting`）必须按精密时序手工修改 9 个子系统的内部字段 |
| `apps/web/src/server/liveBatchCommitter.ts` | `~4,100` | `TrackWatermarkBuffer`、`LiveStageBuffer`、`FallbackStreamBuffer`、`TimelinePublisher`（跨轨 Barrier）、Workflow A 实时 Take 0 准入、流式断流 Batch 回填、Workflow B1 后台精校调度、Decision 2 切分、`group/fast` 口糊清洗 | `< 5ms` 实时热路径与 `10–18s` 云端异步批处理共享同一个类的可变游标与 9 个反向回调 |
| `apps/web/src/server/trackCapture.ts` | `1,268` | 旧版流式切分控制器 `TrackCaptureController` | 虽已被 `MeetingBatchCoordinator` 取代，但仍在 `startMeetingInner` 中为每场会议实例化，迫使所有生命周期维护 `if (batchCoordinator) ... else captures` 双路径 |
| `apps/web/src/server/compute/*.ts` | `~4,850` | `batchWindowPlanner.ts`、`authoritativeWindowPlanner.ts`、`decision2Client.ts`、`literalCleanup.ts`、`acousticSilence.ts`、`wavSlice.ts`、`localizedAsr.ts` | 纯算法层本身边界较清晰，但被单体协调器在多处重复拼装调用 |

### 1.2 六大架构级耦合根因（与真实线上故障的一一对应）

1. **实时与非实时状态混居同一协调器**：
   - `ingestPcmFrame` 在单函数内同步直推 WAV、BatchCoordinator、双路 STT、Kiwy Diarizer、同传与自动散会检测；
   - `MeetingBatchCoordinator` 内非 Take 0 窗口与 `realtime_take0` 精校若无有序连续前沿约束，极易产生两极端事故：要么未同步水位回溯重转整段音频，要么乱序前推水位越过待校草稿。
2. **多头隐式状态机（无单一状态真源）**：
   - 会话状态同时散落在 `activeCaptures.phase`、`session.paused` 与 SQLite `meetings.status`；
   - 单条发言（Turn）的精校/翻译状态不是显式状态机，而是靠 `resolveLiveTurnCalibrationStatus` 在广播时反向查询协调器内存 `Set` 临时拼凑。
3. **命令式多点触发下游副作用**：
   - 翻译（`enqueueTranslation`）与副语言语调（`maybeEnqueueLiveParalinguistics`）在 `orchestrator.ts` 的 4 个不同回调位置被命令式调用，缺少统一领域事件订阅边界与状态三态（`queued / inFlight / persisted`）协调。
4. **多写者直改存储，缺乏单一写边界守卫**：
   - `TimelinePublisher`、B1 `runCalibrationBatch`、停录 `recoverUnresolvedCaptureGaps`、人工修订、Copilot 与 Workspace 工具循环各自调用 `WorkspaceVault` 的不同入口，若不统一走同一全局时序归并与事务内围栏/CAS 引擎，极易导致跨轨 M→N 序号冲突、迟到多段失序或 Sync v3 投影偏离。
5. **遗留双引擎并存翻倍状态面**：
   - `ActiveSession.captures`（`TrackCaptureController`）与 `ActiveSession.batchCoordinator` 并存，每次改动音频或 diarization 生命周期都要同步维护两套状态。
6. **可测性受限于重型集成组装与真实定时器**：
   - 调度定时器（`6.5s` idle settle、`18s` maxWait、`2.5s` barrier、`60s` workspace tick、`20s` auto-end）直接硬编码原生 `setTimeout` 且埋在巨型私有方法内，单测难以瞬时确定性穷举并发交错与崩溃边界。

---

## 2. 已拍板的核心架构决策（D1–D4）与交接边界

以下 4 项关键取舍已确认锁定，连同它们之间的精确实施边界一并固化为架构硬约束：

| 编号 | 决策主题 | 锁定方案 | 精确交接契约与特例边界 |
| :--- | :--- | :--- | :--- |
| **D1** | **实时期 Streaming 断流（`> 22s`）策略** | **仅标记 `unresolved` 缺口，断流恢复后立即切回 Take 0，缺口留到停录（`Draining`）统一补录** | • **`cloud_allowed` 模式（会中零云端 Batch 回填）**：当某轨累积有声未结算跨度 `writtenThrough - W >= 22s` 且 `[W, writtenThrough)` 内无任何流式 `stt.delta`（或收到 `stt.outage`）时，`TrackAdmissionFSM` 进入 `OutageGap`：<br>  1) 若持续无 delta 达 `35s` 分块上限，在末尾最低能量谷值 `cut` 处将 `[W, cut)` 本地原子封存为 `outcome='unresolved'`（`destination_policy='cloud_allowed'`）并推进 `W = cut`；<br>  2) 一旦流式重连返回首个新 `stt.delta(audioSample = s_first)`，将该 delta 的估算起音点 `gapEnd = clamp(W, s_first - estDeltaDur, writtenThrough)` 之前的区间（若 `gapEnd - W >= 1.0s` 且非验证静音则记 `unresolved`，若为验证静音则记 `silence`；若 `< 1.0s` 短尾则直接并入当前恢复的 Take 0 首窗口）原子结算，首条恢复 delta 完整归属新 `StreamingTake0` 窗口；<br>  3) `Sealing`（暂停/切轨/停录）封口时，残留未覆写有声尾段同样本地封存为 `unresolved`（验证静音封存为 `silence`），停录进入 `Draining` 后由 `StopGapRecoveryFSM` 统一补录并逐段按全局时间序归并。<br>• **`local_only` 特例（独立本地回环路径）**：云端流式 STT、云端 MAI-2.5、云端 Decision 2 与同传全部硬关闭；仅当 Kiwy 端点通过严格回环校验（`127.0.0.1` / `::1` / `localhost`）时，在静音停顿/切人/上限/`Paused`/`Draining` 切出本地窗口，经 `PipelineBus` 交本地 Kiwy Worker 转写；若 Kiwy 离线，窗口保持持久化 `outcome='unresolved'`（`destination_policy='local_only'`），绝不回退云端。 |
| **D2** | **非实时总线（`PipelineBus`）持久化粒度** | **轻量内存强类型事件总线 + 复用现有 SQLite Schema v14 做持久化真相源** | **不新增 `pipeline_jobs` 表**，保持 Schema v14 与 Cloud Sync v3 零改动。正常期由内存 `PipelineBus` 驱动；启动恢复与有界邮箱溢出补扫统一由唯一所有者 **`PipelineSupervisor.rehydrate(meetingId)`** 按 **4.4 节五域重水化契约表**执行（同时移除 `WorkspaceVault` 构造函数中无条件将 `revising` 标为 `failed` 的抢跑逻辑，消除双所有者冲突）。 |
| **D3** | **遗留 `trackCapture.ts` 处理** | **彻底删除 `apps/web/src/server/trackCapture.ts`（1,268 行）及 `orchestrator.ts` 全部 `captures` 双路径** | 1) 纯流式场景（`ROSO_AI_MOCK=1` 或未配置可用 Batch Provider）：统一走 `TrackAdmissionFSM -> TimelineStore`，Take 0 落盘时 `calibration_status='done'`，`TimelineStore` 同步发出 `turns.calibration_skipped(reason: 'no_batch_provider')`，无缝驱动下游翻译与绿勾收敛；<br>2) 完整继承 `trackCapture.ts` 中 **`diarCoveredSpans` 区间集合（Interval Set）**、乱序/未来 `seq` 拒绝与 `assignment-only` 当前 epoch 前沿限制，杜绝仅凭最大样本点把前向声纹空洞误判为已覆盖；<br>3) 删除前先将 `trackCapture.test.ts` 的声纹覆盖、包分片无关性与流式滞后补偿不变量迁移至 `diarizerFsm.test.ts` / `trackAdmissionFsm.test.ts`。 |
| **D4** | **重构落地节奏** | **按 4 个 Phase 渐进拆分原子化提交（含显式过渡适配器接缝）** | 见第 9 节：Phase 1 先引入 `ClockPort`、最小 `TimelineStore` 接口与单向 `LegacyCoordinatorEventBridge`，Phase 2 先完成测试迁移与写入适配器再删 `trackCapture.ts`，确保每一步 100% 单测 + E2E 全绿。 |

---

## 3. 目标总体架构：双总线隔离 + `13 FSM + 1 Projection` + 单一写边界

### 3.1 拓扑总览

系统固定由 **13 路显式有限状态机（2 控制面 + 5 实时面 + 6 非实时面）+ 1 路无状态实时投影器（`LiveStageProjection`）+ 1 个唯一持久化写边界（`TimelineStore`）+ 1 个只读观测网关（`TelemetryAndWsGateway`）** 组成：

```mermaid
flowchart TB
    subgraph SRC["外部输入源与确定性时钟"]
        Helper["macOS Helper WS / HTTP PCM"]
        Clock["ClockPort (SystemClock | FakeClock)"]
    end

    subgraph CTRL["控制面（2 路 FSM）"]
        LifeFSM["1. SessionLifecycleFSM (单例)\nsessionEpoch / captureGeneration / phase / mode"]
        AutoEnd["2. AutoEndGuardFSM (单例)\n静默预警 + 告别语义 + 20s 倒计时语音打断"]
    end

    subgraph RT["平面 1 · 实时感知平面（RealtimeBus · 单次同步栈帧 < 5ms · 零云端等待）"]
        RTBus[["RealtimeBus\n外层循环广度优先因果 FIFO + 瞬态节流 + 异常隔离"]]
        Ingest["3. AudioIngestFSM (单例)\nHelper WS + 静音写零 + WAV 单写者 + 底噪基线"]
        StreamSTT["4. StreamSttFSM (每轨: mic/remote)\n实时首帧授权 + 流式连接 + streamEpoch 重连缓冲"]
        Diar["5. DiarizerFSM (单例)\nKiwy Nemotron WS + diarCoveredSpans 区间集 + 远端-N"]
        Admit["6. TrackAdmissionFSM (每轨: mic/remote)\n底噪静音跳过 + 3–13s Take 0 + D1 >22s 断流标缺口"]
        LiveTr["7. LiveTranslateFSM (单例)\n实时首帧授权 + Gemini 同传独立会话"]
        Stage["P1. LiveStageProjection (纯投影器 · 每轨)\n按 watermark.advanced 剥离已提交前缀 + 呼吸空格"]
    end

    subgraph STORE["唯一持久化、时序归并与围栏/CAS 写边界"]
        TStore[("TimelineStore (封装 WorkspaceVault)\n异步双轨 2.5s 屏障 · 逐段全局时序归并 · 事务内人工围栏 · 跨资产 CAS")]
    end

    subgraph ASYNC["平面 2 · 非实时异步加工平面（PipelineBus · 有界邮箱 · 协作让出 · SQLite 重水化）"]
        PBus[["PipelineBus\n分片异步排空 + sessionEpoch 过滤 + Supervisor 重水化"]]
        TurnTrk["8. TurnLifecycleTracker (单例)\nDraft → Calibrating → Calibrated → Translating → Ready / Fenced"]
        Calib["9. CalibrationWorkerFSM (每轨: mic/remote)\n连续完成前沿 + 20–28s 打包 + 6.5s debounce + MAI/D2/口糊"]
        GapRec["10. StopGapRecoveryFSM (单例)\n互斥认领窗口 + Draining 补录 unresolved + local_only Kiwy"]
        Trans["11. TranslationWorkerFSM (单例)\n仅订定稿事件 · 原文 CAS · 并发<=2 + 退避重试"]
        Para["12. ParalinguisticsWorkerFSM (单例)\n出口区间复核 + queued/inFlight/persisted 三态去重"]
        WsAgent["13. WorkspaceAgentFSM (单例)\n6–8m 章节整理 + 批注单一恢复所有者 + 完整性门禁签发纪要"]
    end

    subgraph GW["只读观测与对外网关层"]
        ObsGW["TelemetryAndWsGateway (单例)\nLiveWsEvent 权威推送 · 3 节点 API 时序遥测 · usage_events"]
    end

    Helper --> Ingest
    Clock -.-> RT & ASYNC & CTRL
    LifeFSM ==>|"session.phase_changed / mode_changed / translation.toggled"| RTBus & PBus
    AutoEnd -->|"session.stop_requested"| PBus
    PBus --> LifeFSM

    Ingest -->|"audio.pcm_written / audio.level"| RTBus
    RTBus --> StreamSTT & Diar & Admit & LiveTr
    StreamSTT -->|"stt.hypothesis / stt.delta / stt.outage"| RTBus
    Diar -->|"diar.batch / diar.speaker_switch"| RTBus
    RTBus --> Stage & Admit

    Admit -->|"enqueueRealtimeProposal() (非阻塞)"| TStore
    TStore -.->|"watermark.advanced / hotwords.updated (白名单控制通知)"| RTBus
    TStore ==>|"window.settled / gap.recorded / turns.* / workspace.updated / notes.ready"| PBus

    PBus --> TurnTrk & Calib & GapRec & Trans & Para & WsAgent & AutoEnd
    Calib & GapRec & Trans & Para & WsAgent -->|"意图与 CAS 原子提交"| TStore
    GapRec -->|"recovery.converged"| PBus

    RTBus -.->|"节流电平 / 舞台临时字幕"| ObsGW
    PBus -.->|"全量持久化领域事件 / API 生命周期"| ObsGW
```

### 3.2 四条架构铁律（Invariants）

1. **单向跨平面依赖与非阻塞提案（Zero Reverse Backpressure）**：
   - `RealtimeBus` 上的任何订阅者**严禁 `await` 网络请求、LLM 或跨轨 `2.5s` 屏障**！`TrackAdmissionFSM` 调用 `TimelineStore.enqueueRealtimeProposal(proposal)` 在 `< 0.2ms` 内同步登记提案并立即释放调用栈；`TimelineStore` 在后台异步执行最多 `2.5s` 的双轨重排屏障与 SQLite WAL 写入。
   - `PipelineBus` 到 `RealtimeBus` 严格禁止数据回流，**全局仅允许 2 类源自 `TimelineStore` 的轻量内存控制通知**（白名单）：`watermark.advanced`（推进 `LiveStageProjection` 舞台前缀裁剪水位）与 `hotwords.updated`（刷新后续流式重连热词快照）。
2. **单一写者原则（Single-Writer Ownership）**：
   - **WAV 物理音频**：每轨仅 `AudioIngestFSM` 唯一顺序写入（静音期写全零 PCM，处理短写/磁盘错误并维护精确已刷盘样本上界 `publishedSamples`）；其他模块一律通过 `readOpenWavSampleSliceAsync` 只读访问 `[0, publishedSamples)`。
   - **全部持久化会议资产与领域结果事件**：仅 `TimelineStore` 唯一写入 SQLite 并唯一发布持久化结果事件（`window.settled`、`turns.calibrated`、`turns.calibration_skipped` 等）；包括实时准入、B1 精校、缺口补录、人工改说话人/改字、局部重转、批注修订、Workspace 整理与 Copilot 跨资产修订，全部统一收口经过 `TimelineStore` 的事务内围栏与 CAS 守卫。
3. **纯状态机内核 + 薄副作用执行壳（Functional Core, Imperative Shell）**：
   - 13 路 FSM 全部拆分为纯转移函数 `step(state, event, nowMs) => { state, effects }` 与薄适配器 `EffectRunner`；模块内严禁直接调用全局 `Date.now()`、`setTimeout`、`setInterval`、`queueMicrotask`，统一经 `ClockPort` 驱动。
4. **双层世代、分层提交围栏与封口排空顺序（Multi-Dimensional Fencing & Sealing Drain Order）**：
   - 区分**会话纪元 `sessionEpoch`**（`startMeeting` 创建，跨同场会议的 `pause -> resume` **保持不变**）与**采集世代 `captureGeneration`**（隔离单段连续实时采集腿，外加连接级 `streamEpoch` 与 `diarEpoch`）；
   - **按写者分层校验围栏**：
     - **实时提案写者**（`TrackAdmissionFSM -> TimelineStore.enqueueRealtimeProposal`）：校验完整七元组 `{ sessionEpoch, captureGeneration, track, region, allowedPhases: ['recording', 'sealing'], expectedWatermark, requestId }`；
     - **持久化后台写者**（`CalibrationWorkerFSM`、`StopGapRecoveryFSM`、`TranslationWorkerFSM`、`ParalinguisticsWorkerFSM`、`WorkspaceAgentFSM`）：**仅校验 `{ sessionEpoch, region, requestId }` + SQLite 事务内持久化快照/人工围栏 CAS（不校验 `captureGeneration`）**，确保暂停前已落盘草稿在 `resume` 后继续无缝完成 B1 精校与翻译；
   - **`Sealing` 严格五步封口顺序**（杜绝屏障内合法提案被世代递增误杀）：① 进入 `Sealing` 先冻结当前 `region` 输入上界 `frozenWavSamples` 并停止向该 `region` 注入新外部 PCM（**此时保持当前 `captureGeneration` 不变**）；② `TrackAdmissionFSM` 将 `[settledThrough, frozenWavSamples)` 内的尾段提案送入 `TimelineStore`；③ `TimelineStore` 立即 `0ms` flush 双轨 `2.5s` 屏障，使当前 `captureGeneration` 下所有已入队合法提案全部落盘；④ 双轨确认 `Sealed`；⑤ **最后才递增 `captureGeneration`（并在切轨/恢复时打开 `region + 1`）**，彻底废止旧采集腿任何残余迟到回调。

---

## 4. 双总线契约、完整事件字典与 D2 重水化规范

### 4.1 `RealtimeBus`（实时感知总线）

- **投递语义**：**外层循环广度优先因果队列（Breadth-First Causal FIFO）**。事件 $E_1$ 的所有订阅者全部执行完毕后，才按序排空回调期间派生的事件 $E_2$，彻底消除递归重入导致的水位竞态。
- **瞬态合并 vs 持久保序**：
  - `audio.level`（限频 `15 Hz`）、`stt.hypothesis`、`stage.caption_updated` 标记为 `ephemeral: true`（允许最新快照覆盖）；
  - `audio.pcm_written`、`stt.delta`、`stt.outage`、`diar.batch`、`diar.speaker_switch`、`watermark.advanced`、`session.*` 标记为 `durable: true`（100% 逐条保序不丢包）。
- **分级故障隔离（Tiered Fault Handling）**：
  - 旁路消费者（`LiveTranslateFSM`、`LiveStageProjection`、`ObsGW`）抛错：独立捕获并向 `PipelineBus` 发 `telemetry.fault`，该旁路模块进入 `Error/Degraded`，零影响主录音；
  - 关键路径消费者（`AudioIngestFSM` WAV 写失败或 `TrackAdmissionFSM` 异常）：立即向 `PipelineBus` 发高优 `telemetry.fault(critical: true)`，并将受影响音频区间降级保护为 `unresolved`（或触发会话安全封口），绝不静默吞掉音频。

### 4.2 `PipelineBus`（非实时异步加工总线）、有界邮箱与公平调度

- **协作式分片排空（Cooperative Slice Draining）**：
  - `publish(event)` `< 0.05ms` 入队返回；排空循环每连续处理 **最多 8 条事件或累计耗时 `>= 2ms`** 即主动通过宏任务（`ClockPort.yieldToMacrotask`，生产环境为 `setImmediate` / `setTimeout(0)`）让出 Node 事件循环，确保高频 PCM 写入、Helper WS 心跳与流式 STT 回调永不被微任务饿死。
- **有界邮箱溢出语义（Zero Silent Loss on Overflow）**：
  - **持久化支撑型 Worker**（`CalibrationWorkerFSM`、`StopGapRecoveryFSM`、`TranslationWorkerFSM`、`WorkspaceAgentFSM`）：邮箱上限 `64`；当第 65 条通知到达时，**绝不丢弃持久化工作**——直接置 `mailboxOverflowDirty = true`（因为真实待办状态已落盘在 SQLite `meeting_capture_journal` / `transcript_turns` / `annotations` 中），待当前批次排空至水位 `< 32` 时自动触发一次 `rehydrateFromStore(meetingId)` 幂等补扫！
  - **游标合并型任务**（Workspace 增量整理）：单槽合并最新 `transcriptRevision` 脏标记；翻译队列对同一 `turnId` 仅保留最新 `sourceText` 快照。
  - **纯最佳努力富化型 Worker**（`ParalinguisticsWorkerFSM`，上限 `64`）：满载时仅淘汰队首最老未启动项，不影响任何核心逐字稿或纪要收敛。
- **丢弃硬取消**：收到 `session.phase_changed(phase === 'discarded')` 时，立即清空该 `meetingId` 全部待派发邮箱并触发该会议所有活跃 `AbortController.abort()`。

### 4.3 完整事件字典与唯一所有者 DAG 矩阵（100% 闭合）

> **T2 拓扑门禁硬约束**：除通用基础设施观测事件 `api_call.lifecycle` 与 `telemetry.fault` 外，**每一个领域事件有且仅有唯一授权发布模块**；所有持久化结果事件均由 `TimelineStore` 独占发布。

| 流向 / 总线 | 事件类型 (`type`) | 唯一授权发布者 | 订阅消费者 | 关键载荷 (`payload`) |
| :--- | :--- | :--- | :--- | :--- |
| **Control → 双总线** | `session.phase_changed` | `SessionLifecycleFSM` | 全部 RT / Pipeline 模块、`ObsGW` | `{ phase: 'starting' \| 'recording' \| 'sealing' \| 'paused' \| 'draining' \| 'finalizing' \| 'completed' \| 'discarded', prevPhase, sessionEpoch, captureGeneration, sealTarget?, mode, destinationPolicy }` |
| **Control → 双总线** | `session.mode_changed` | `SessionLifecycleFSM` | `Ingest`、`StreamSTT`、`Diar`、`Admit`、`LiveTr`、`ObsGW` | `{ mode, prevMode, diarTrack, sessionEpoch, captureGeneration }` |
| **Control → Pipeline** | `translation.toggled` | `SessionLifecycleFSM` | `TurnTrk`、`Trans`、`ObsGW` | `{ settings: TranslationSettings, sessionEpoch }` |
| **Pipeline → Control** | `session.stop_requested` | `AutoEndGuardFSM` | `SessionLifecycleFSM`、`ObsGW` | `{ reason: 'idle_timeout' \| 'ai_farewell', summaryReason?, sessionEpoch }` |
| **Store → RT (白名单)** | `watermark.advanced` | `TimelineStore` | `Stage`、`Admit` | `{ track, region, settledThrough, committedSuffix }` |
| **Store → 双总线 (白名单)** | `hotwords.updated` | `TimelineStore` | `StreamSTT`、`LiveTr`、`Calib` | `{ hotwords }` |
| **RealtimeBus** | `audio.pcm_written` | `AudioIngestFSM` | `StreamSTT`、`Diar`、`Admit`、`LiveTr`、`AutoEnd` | `{ track, pcm16, loSample, hiSample, rms, peak, speechFrame, muted, ambientFloorRms, liveEgressAllowed }` |
| **RealtimeBus** | `audio.level` *(ephemeral)* | `AudioIngestFSM` | `ObsGW` | `{ mic, remote }` |
| **RealtimeBus** | `stt.hypothesis` *(ephemeral)* | `StreamSttFSM` | `Stage` | `{ track, streamEpoch, text, speakerLabel? }` |
| **RealtimeBus** | `stt.delta` | `StreamSttFSM` | `Stage`、`Admit` | `{ track, streamEpoch, text, audioSample }` |
| **RealtimeBus** | `stt.outage` | `StreamSttFSM` | `Admit`、`ObsGW` | `{ track, streamEpoch, reason, reconnecting }` |
| **RealtimeBus** | `diar.batch` | `DiarizerFSM` | `Admit`、`Stage` | `{ track, diarEpoch, seq, lo, hi, coveredSpan, activity, assignments, speakerHint }` |
| **RealtimeBus** | `diar.speaker_switch` | `DiarizerFSM` | `Admit` | `{ track, diarEpoch, switchSample, prevVoice, nextVoice }` |
| **RealtimeBus** | `stage.caption_updated` *(ephemeral)* | `LiveStageProjection` | `ObsGW` | `{ track, caption }` |
| **RealtimeBus** | `live_translate.event` | `LiveTranslateFSM` | `ObsGW` | `{ statusPatch, audioChunk? }` |
| **PipelineBus** | `window.settled` | `TimelineStore` | `TurnTrk`、`Calib`、`GapRec`、`ObsGW` | `{ track, region, loSample, hiSample, owner, outcome: 'committed' \| 'silence' \| 'muted', calibrationStatus, admittedRows, committedTurns, committedSuffix }` |
| **PipelineBus** | `gap.recorded` | `TimelineStore` | `Calib`、`GapRec`、`ObsGW` | `{ track, region, loSample, hiSample, destinationPolicy }` |
| **PipelineBus** | `turn.fenced` | `TimelineStore` | `TurnTrk`、`Calib`、`Trans`、`ObsGW` | `{ turnIds, reason: 'user_edit' \| 'speaker_override' \| 'annotation' \| 'copilot' }` |
| **PipelineBus** | `calibration.state_changed` | `CalibrationWorkerFSM` | `TurnTrk`、`ObsGW` | `{ track, turnIds, state: 'calibrating' \| 'draft' }` |
| **PipelineBus** | `turns.calibrated` | `TimelineStore` | `TurnTrk`、`Trans`、`Para`、`WsAgent`、`AutoEnd`、`ObsGW` | `{ track, updatedTurns, removedTurnIds, skippedTurnIds, allTurns }` |
| **PipelineBus** | `turns.calibration_skipped` | `TimelineStore` | `TurnTrk`、`Trans`、`ObsGW` | `{ track, turnIds, reason: 'fenced' \| 'no_batch_provider' \| 'exhausted' \| 'muted' }` |
| **PipelineBus** | `turns.backfilled` | `TimelineStore` | `TurnTrk`、`Calib`、`Trans`、`Para`、`WsAgent`、`ObsGW` | `{ track, region, loSample, hiSample, committedTurns, allTurns }` |
| **PipelineBus** | `recovery.converged` | `StopGapRecoveryFSM` | `LifeFSM`、`WsAgent`、`ObsGW` | `{ hasRemainingGaps: boolean, reason?: 'all_clear' \| 'provider_unavailable' \| 'exhausted' }` |
| **PipelineBus** | `turn.translated` | `TimelineStore` | `TurnTrk`、`ObsGW` | `{ turn }` |
| **PipelineBus** | `turn.translation_failed` | `TranslationWorkerFSM` | `TurnTrk`、`ObsGW` | `{ turnId, error }` |
| **PipelineBus** | `turn.tone_analyzed` | `TimelineStore` | `WsAgent`、`ObsGW` | `{ turn, tensionAlert? }` |
| **PipelineBus** | `annotation.submitted` | `TimelineStore` | `TurnTrk`、`WsAgent`、`ObsGW` | `{ annotation }` |
| **PipelineBus** | `annotation.resolved` | `TimelineStore` | `WsAgent`、`ObsGW` | `{ annotation, status: 'resolved' \| 'failed' }` |
| **PipelineBus** | `workspace.updated` | `TimelineStore` | `AutoEnd`、`ObsGW` | `{ workspace, notes?, metaPatch?, farewellSuggestion? }` |
| **PipelineBus** | `notes.ready` | `TimelineStore` | `LifeFSM`、`ObsGW` | `{ notes, notesReady: boolean, pendingRecovery: boolean }` |
| **PipelineBus** | `api_call.lifecycle` | 调用装饰器 *(共享观测)* | `ObsGW` | `{ callId, lane: 'llm' \| 'decision' \| 'batch' \| 'translation', phase: 'start' \| 'end', status, model, latencyMs?, usage? }` |
| **PipelineBus** | `telemetry.fault` | 总线异常隔离层 *(共享观测)* | `LifeFSM`、`ObsGW` | `{ module, bus, critical: boolean, error }` |

### 4.4 D2 五域持久化重水化契约表（Schema v14 零改表）

`PipelineSupervisor.rehydrate(meetingId, trigger: 'boot' | 'draining' | 'mailbox_overflow')` 是恢复未决异步任务的**唯一所有者**（Phase 3 起移除 `WorkspaceVault` 构造函数中的 `failStaleRevisingAnnotations()`，交由 Supervisor 统一裁决）：

| 异步工作域 | 持久化真相依据（Schema v14） | 幂等键 | 重建与过滤规则（区分关闭/人工清空/待重试） | 合法失败终态 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 缺口补录**<br>(`StopGapRecoveryFSM`) | `meeting_capture_journal` 中 `outcome = 'unresolved'` 行 | `(meeting_id, track, region, lo_sample, hi_sample)` | 核验磁盘真实 WAV 样本长度 `actualSamples = readWavSampleCount(path)`，裁剪 `[lo_sample, min(hi_sample, actualSamples))`；按 `destination_policy` 选择本地回环 Kiwy 或正向授权云端 Batch。 | Provider 不可用或连续 3 次失败：保持 `outcome='unresolved'`（进入 `pending_recovery`，阻止签发权威 `notesReady`）。 |
| **2. B1 精校**<br>(`CalibrationWorkerFSM` / `StopGapRecoveryFSM`) | `meeting_capture_journal` 中 `owner='realtime_take0' AND outcome='committed' AND calibration_status IN ('pending','retrying') AND retry_count < 3` 及 `turn_ids_json` | `windowKey` 五元组 | 关联查询当前存活 `transcript_turns` 与 `meeting_media_blocks` 重建有效草稿行；先执行事务级人工围栏检查（若已被人工改字/改说话人/批注引用则直接记 `skipped_fenced`）。 | `retry_count >= 3`：记 `calibration_status='failed'`，原样保留完整 Take 0 文本并触发 `turns.calibration_skipped(reason: 'exhausted')`。 |
| **3. 文本翻译**<br>(`TranslationWorkerFSM`) | 会议当前激活的 `TranslationSettings(enabled === true)` + 已定稿 Turn（对应窗口 `calibration_status IN ('done','skipped_fenced','failed')` 或 `refined = 1`）且 `translation IS NULL` | `${turnId}:${sha1(text)}:${targetLang}` | • 翻译开关关闭时**零扫描**；<br>• 仅当 `matchesScope(turn, scope)` 且 `shouldTranslateText(turn.text, targetLang)` 为真时入队；<br>• 若某行已有人工编辑译文或原文本身即为目标语种，绝不覆盖重翻。 | 指数退避重试 3 次耗尽：发 `turn.translation_failed`（保留原文可读，用户再次切换翻译开关时可重试）。 |
| **4. 副语言语调**<br>(`ParalinguisticsWorkerFSM`) | `transcript_turns.paralinguistics_json IS NULL`（仅限会中与 `Draining` 实时产生事件） | `track:round(startMs/500):round(endMs/500)` | **Daemon 重启不做历史会议全量回扫**（避免重启突发云端账单）；仅在活跃会话与 `Draining` 期对满足时长/字数门槛且区间正向云端授权的定稿发言执行。 | 请求失败或 CAS 不匹配：静默放弃（可选富化项，不阻塞任何生命周期或绿勾）。 |
| **5. 批注与终版纪要**<br>(`WorkspaceAgentFSM`) | • 批注：`annotations.status = 'revising'`<br>• 纪要：`meetings.status = 'completed'` 且 `rosoProgress.notesStale === true` | • 批注：`annotation.id`<br>• 纪要：`${meetingId}:${transcriptRevision}` | • **批注启动恢复**：仅在 `trigger === 'boot'` 时对残留 `revising` 批注尝试最多 1 次重跑（重跑前若核验目标资产已包含修订则直接标 `resolved`；无 LLM 或重试失败则标终态 `failed`）；<br>• **终版纪要签发**：必须先通过完整性门禁 `!journal.hasUnresolved && !journal.hasPendingCalibration`。 | • 批注：数据库 `status='failed'`；<br>• 纪要：若存在未恢复缺口或 LLM 失败，保持 `notesStale = true`（`notesReady = false`），绝不把残缺逐字稿固化为权威终版纪要。 |

---

## 5. 单一写边界 `TimelineStore` 与双层隐私出口门禁

`TimelineStore`（`apps/web/src/server/live/pipeline/timelineStore.ts`）是所有时间线、NLE 轨道与跨资产修订的**唯一状态闸门**，集中收口以下 5 条硬不变量：

### 5.1 异步双轨屏障与唯一全局时序归并（SQL ≡ NLE ≡ Sync v3）

1. **非阻塞双轨重排屏障**：
   - `enqueueRealtimeProposal` 将实时提案放入内存待提交槽并立即返回；若对轨存在更早 `loSample` 正在准入，由 `TimelineStore` 内部 `ClockPort` 定时器异步持有最多 `2.5s`（在单轨模式或进入 `Sealing` 时 `0ms` 立即 flush），绝不占用 `RealtimeBus` 同步预算。
2. **逐段全局时序归并与引用同步**：
   - 迟到窗口或停录缺口补录可能包含多个跨越既有对轨发言的片段（例如已有对轨 `12s`，补录窗口含 `10s` 与 `16s` 两段）：`TimelineStore` **逐个 Plan** 在同 `region` 按 `lo_sample` 定位精确 `meeting_media_blocks.seq` 插入点，使用稳定不冲突的 `b-f${firstPiece}` clip key，并在同一 SQLite 事务内同步平移后续 `meeting_media_blocks.seq`、`meeting_capture_journal.{seq_start, seq_end}` 以及既有 `take.asr` / `take.external` 多段剪辑中的 `tt.pubSeq`；
   - B1 精校对多条草稿执行 `M → N` 替换时，若草稿区间 `[minDraftSeq, maxDraftSeq]` 内夹有对轨插话（如 `mic(1) → remote(2) → mic(3)`），按各新段 `startMs` 相对交错对轨行的时序桶精确插值写入 `tt.pubSeq`；
   - 凡发生跨轨插入或交错 `M → N` 替换，事务末尾统一由 `composeTimeline(blocks, clips, { enrichments })` 权威重投影生成 `transcript_turns`（连续 `seq = 1..K`），从构造上 100% 保证 `SQL transcript_turns === composeTimeline(blocks, clips) === Sync v3`。

### 5.2 防跨轨上浮与统一时长阈值

- `appendToPrev` 在 Planner 与 `TimelineStore` 事务内共享同一组导出常量（零阈值漂移）：
  - **零对轨穿插**：`prevRow.seq` 与 `minDraftSeq` 之间不存在任何 `track != input.track` 的发言；
  - **间隔与总跨度上限**：首词距 `prevRow.end_ms` 间隔 **`<= 8,000ms`**（`AUTH_PREV_STITCH_MAX_GAP_MS`），且合并后单段总跨度 **`<= 45,000ms`**（`AUTH_DEFAULT_MAX_SEGMENT_MS`）；越界一律降级为当前窗口首段新 Turn。

### 5.3 事务内人工围栏与主动/后台授权分级

- **两级写者授权模型**：
  - **后台自治 AI（`source: 'ai'`）**：包括 B1 精校、自动说话人归并、周期增量 Workspace 整理。严格受人工围栏与引用围栏约束——凡命中 `cut.user`、`text.user`、`take.external`、批注引用或时间线锚点的 Turn 一律硬拒绝覆盖；若 B1 飞行途中后半段草稿新增人工围栏，**必须废除跨越围栏边界 `commitHi` 的原规划结果，仅基于 `< commitHi` 的词重新纯函数规划**，并在 SQLite 事务内二次核验剩余草稿完整存在且 `base` 区间未变，绝不复制被保护段的后半句。
  - **用户显式驱动修订（`source: 'user'`）**：包括 UI 手动改说话人/改字、用户提交批注触发的目标修订、用户在 Copilot 对话中显式下达的纠错指令（如 `replace_term_globally` / `update_transcript_turn`）。允许修改已引用发言并建立新人工围栏，但**必须在 `TimelineStore` 单一 `BEGIN IMMEDIATE` 事务内先完成全部涉及资产（逐字稿原文与译文快照、标题/简介/系列/标签快照、扩展文档 `revision`、`workspace.revision`、`notesRevision`）的全量前置 CAS 校验**（保留 `translation: null` 显式清空语义），任一结构资产 CAS 冲突则整批原子放弃，杜绝“逐字稿已改、文档未改”的半成品状态，且所有 WS 广播仅在事务 `COMMIT` 成功后发出。

### 5.4 双层隐私与云端音频出口门禁（Fail-Closed）

所有可能向进程外发送音频的路径按所依据的物理事实严格分为两层，**在每个实际出口适配器的最后一步强制核验**：

1. **第一层 · 实时帧流式出口授权（Live Frame Egress Gate）**——适用于 Take 0 尚未落盘前的 `StreamSttFSM` 首帧/后续帧与 `LiveTranslateFSM`：
   - 逐帧在 `AudioIngestFSM` 出口计算布尔凭证 `liveEgressAllowed`，必须**同时满足 6 项条件**：① `captureToken` 等于当前活跃会话令牌；② 会话启动/当前冻结 `destinationPolicy === 'cloud_allowed'`；③ `!vault.hasMeetingLocalOnlyPolicy(meetingId)`（该会议历史无任何 `local_only` 锚点）；④ `phase === 'recording'`；⑤ 当前 `mode` 启用该 `track`；⑥ `!trackInputMuted`（静音轨在进入总线前已物理覆写为全零 PCM，且绝不送往同传）。
   - 一旦发生静音、暂停、切轨或隐私路由切为 `local_only`，立即吊销旧 `captureToken` 并同步关闭/冲洗外发流。
2. **第二层 · 持久化音频切片与同步出口授权（Persisted Audio Egress Gate）**——适用于 B1 云端 Batch STT、**Decision 2 主窗口 + `prevTailWav` 前文尾部 + 左右上下文**、**副语言 12s 裁剪片段**、重试请求以及 CloudSync `.m4a` 整文件上传：
   - 每次从 WAV 读取真实字节区间 `[actualLo, actualHi)` 发送云端前，必须保证 `actualHi <= settledThrough`（即使前置 Batch 使用了本地 Kiwy，后续云端 Decision 2 也严禁越过 `settledThrough` 读取未结算右尾），并对**每一个实际发送子区间**（主窗口与 `prevTailWav` 分别独立核验！）调用 `isCloudAudioAllowedForMeeting(meetingId, { track, loSample: actualLo, hiSample: actualHi, requirePositiveJournal: true })`；任一子区间缺少连续 `cloud_allowed` journal 正向覆盖，立即拒绝发送该子区间（零字节出境）。
   - **唯一受控例外**：仅 `StopGapRecoveryFSM` 在停录补录一个自身 journal 已明确记录 `destination_policy = 'cloud_allowed'` 且整场会议零 `local_only` 历史的 `unresolved` 窗口时，允许传 `allowUnresolvedRecovery: true`。
   - **`local_only` 回环硬约束**：`local_only` 模式下仅允许请求主机名为 `127.0.0.1`、`::1` 或 `localhost` 的已验证本地 Kiwy 端点；云端 Decision 2（切分与语调）、云端 STT 与同传一律硬禁用。

---

## 6. `13 FSM + 1 Projection` 模块职责与关键边界契约

所有 13 路 FSM 统一遵循纯函数签名 `(state, event, nowMs) => { state, effects }`：

### 6.1 控制面（2 路 FSM）

1. **`SessionLifecycleFSM`（单例）**：
   - 状态：`Idle` → `Starting` → `Recording` → `Sealing(target: 'paused' | 'mode_switch' | 'draining')` → `Paused` | `Recording(region+1)` | `Draining` → `Finalizing` → `Completed` | `Discarded`。
   - 关键契约：串行化全部外部生命周期命令并对并发重复 `stop` 幂等去重；进入 `Sealing` 时**先保持当前 `captureGeneration` 有效**以冻结 `region`、排空 `TrackAdmissionFSM` 尾段并驱动 `TimelineStore` 立即 flush 2.5s 屏障（当前 `mode` 未启用的轨道立即视为 `Sealed`）；待双轨与屏障全部确认 `Sealed` 后，**在退出 `Sealing` 转入 `Paused`、`Recording(region+1)` 或 `Draining` 的瞬间递增 `captureGeneration`** 废止旧采集腿迟到请求（跨 `pause/resume` 保持同一 `sessionEpoch`）；`Draining` 下等待 `CalibrationWorkerFSM` 排空与 `StopGapRecoveryFSM` 发出 `recovery.converged` 后，移交 `WorkspaceAgentFSM` 进入 `Finalizing`。
2. **`AutoEndGuardFSM`（单例）**：
   - 状态：`Monitoring` → `IdleWarning` | `FarewellPending` → `PromptOpen(20s)` → `Cooldown` | `StopRequested`。
   - 关键契约：直接消费未节流的 `audio.pcm_written.speechFrame`（连续 `>= 4` 帧真实人声立即打断 `PromptOpen` 回退 `Monitoring`，避免被 15Hz 节流信号漏检）；收到 `session.phase_changed(phase !== 'recording')`（如暂停）立即清理一切预警与倒计时；倒计时归零时发出 `session.stop_requested` 交 `SessionLifecycleFSM` 统一执行停录。

### 6.2 实时感知平面（5 路 FSM + 1 路纯投影器，挂载于 `RealtimeBus`）

3. **`AudioIngestFSM`（单例）**：
   - 状态：`Disconnected` → `Connecting` → `Streaming` → `Reconnecting(attempt<=8)` → `Faulted` | `Stopped`。
   - 关键契约：管理 Helper WS、静音物理写零、`IncrementalWavWriter` 唯一追加写（校验每次实际落盘字节数，短写或 I/O 损坏立即转 `Faulted` 并锁死 `publishedSamples` 防止下游读到半截脏帧）、100ms 能量分箱、自适应环境底噪基线（稳态底噪 `RMS <= 0.014` 建模，`< 200ms` 瞬态脉冲容忍，保护 `>= 200ms` 短促回应词如“好/对/嗯”不被预判跳过）以及第一层 `liveEgressAllowed` 逐帧计算。
4. **`StreamSttFSM`（每轨实例：`mic` / `remote`）**：
   - 状态：`Off` → `Connecting` → `Open(streamEpoch)` → `Reconnecting(pendingFrames<=60)` → `Closed`。
   - 关键契约：仅在 `liveEgressAllowed === true` 时建连并发送 PCM；每次重连或切轨递增 `streamEpoch`，旧 `streamEpoch` 迟到回调直接丢弃；重连缓冲超 60 帧（~6s）时丢弃最早帧并立标 `stt.outage`（由 `TrackAdmissionFSM` 本地记缺口兜底，内存永不无界增长）。
5. **`DiarizerFSM`（单例）**：
   - 状态：`Off` → `Connecting` → `Active(diarEpoch)` → `Degraded` → `Closed`。
   - 关键契约：完整维护 **`diarCoveredSpans: SampleSpan[]` 归并区间集**（而非仅记最大样本点，保留前向空洞语义）；严格拒绝乱序/重放 `seq` 与超出 `writtenThrough` 的未来样本区间；`assignment-only` 声纹归属更新严格限制在当前 `diarEpoch` 前沿内，并用 `o${diarEpoch}:${run}` 隔离重连前后的局部说话人 ID，对外单调映射为干净的 `远端-1, 远端-2...`。
6. **`TrackAdmissionFSM`（每轨实例：`mic` / `remote`，彻底取代 `trackCapture.ts`）**：
   - 状态：`Quiet` ⇄ `StreamingTake0` → `OutageGap` → `Sealing` → `Sealed`。
   - 关键契约：唯一持有本轨实时水位 `W`：
     - 静音门禁前同时核验**无流式残余文本且 `diarCoveredSpans` 无 `>= 200ms` 活跃人声**，任一存在即否决预判静音；
     - `StreamingTake0` 按声纹覆盖就绪的换人点（`>= 2s`，或 `5s` 声纹超时兜底）、句末标点（`>= 6s` 或 `>= 3s & >= 24 字`）、换气停顿（`>= 7s & 450ms`）、硬上限（`13s` 能量谷值）切出 Take 0；接缝去重**同时要求首块时间紧邻接缝（`<= lastSuffix.hiSample + 0.8s`）且匹配已提交尾部后缀（`endsWith`）**，绝不误吞后续真实的重复短确认（如“可以的”）；无可用 Batch Provider 时直标 `calibrationStatus: 'done'`；
     - `OutageGap` 严格执行第 2 节 **D1** 的 `22s` 触发、`35s` 分块上限、恢复首词切点与短尾归属规则。
7. **`LiveTranslateFSM`（单例）**：
   - 状态：`Off` → `Connecting` → `Active` → `Paused` → `Error`。
   - 关键契约：仅转发 `liveEgressAllowed === true` 的目标轨 PCM；一旦静音、暂停、切轨或隐私切换为 `local_only`，立即发 `endAudioStream` / 关闭连接并清空待播队列。
- **`P1. LiveStageProjection`（纯投影器，每轨实例）**：
  - 无状态机副作用：纯消费 `RealtimeBus` 上的 `stt.hypothesis`、`stt.delta`、`diar.batch` 与 `TimelineStore` 发来的 `watermark.advanced`，精确剥离 `<= settledThrough` 的已落盘前缀，拼接 `>= 450ms` 呼吸空格并输出平滑增量的 `stage.caption_updated`。

### 6.3 非实时加工平面（6 路 FSM，挂载于 `PipelineBus`）

8. **`TurnLifecycleTracker`（单例）**：
   - 单条 Turn 状态：`Draft` → `Calibrating` → `Calibrated` → `Translating` → `Ready`（分支：`Fenced` → `Translating | Ready`；翻译失败：`TranslationFailed`；`M → N` 被合并淘汰的旧草稿 ID 进入 `Removed` 并清理内存）。
   - 关键契约：当翻译未开启或该语种无需翻译时，`Calibrated` / `turns.calibration_skipped`（含无 Batch Provider、围栏跳过、重试耗尽）直接一步收敛至 `Ready`（前端绿勾），彻底消除悬空 `pending`。
9. **`CalibrationWorkerFSM`（每轨实例：`mic` / `remote`）**：
   - 状态：`Idle` → `Accumulating(debounce 6.5s, maxWait 18s)` → `RunningBatch(requestId)` → `Cooldown(retryAfterMs)`。
   - 关键契约：
     - **有序连续完成前沿（Contiguous Calibration Frontier）**：收到 `window.settled(owner !== 'realtime_take0')`、`gap.recorded` 或 `turns.backfilled` 时，将其推入有序边界队列 `nonTake0Frontiers`，**仅当该边界之前的所有待校/飞行中 Take 0 草稿全部完成后**才前推 `authWatermark` 并清空 `prevTurn` / `heldHead`（在此之前仅作为打包分组边界），**严禁越过未完成草稿提前拉高水位误删有效逐字稿**；
     - **空提取删除保护**：若 ASR 返回后提取出 0 个新句，仅在 `[authW, batchHi)` 通过 `post_empty_asr` 声学静音验证或 `authW >= batchHi` 已被前窗右上下文覆盖时才允许消隐重复草稿，否则走重试（最多 3 次后保留原 Take 0 草稿）；
     - **防连锁风暴**：`RunningBatch` 结束后回到 `Accumulating` 绝不传播 `force=true`；飞行请求绑定唯一 `requestId` + `sessionEpoch` + `region`，超时或被取消的旧请求迟到返回一律丢弃；
     - **Decision 2 全出口独立授权**：主切片（裁剪至 `<= settledThrough`）与 `prevTailWav` 分别独立通过 `isCloudAudioAllowedForMeeting` 核验后才允许发往 Gemini。
10. **`StopGapRecoveryFSM`（单例）**：
    - 状态：`Idle` → `RecoveringLocalLive`（仅 `local_only` 会中/暂停）| `RecoveringStopGaps`（`Draining` 停录收口）→ `Converged`。
    - 关键契约：通过 `TimelineStore.tryClaimJournalWindow(windowKey, owner)` 与 `CalibrationWorkerFSM` 对残留 `pending/retrying` 窗口实施**原子互斥认领**（同一窗口绝不被 B1 与 StopGap 同时重转）；全部可恢复窗口处理完毕后发出 `recovery.converged({ hasRemainingGaps })`。
11. **`TranslationWorkerFSM`（单例）**：
    - 状态：`Idle` → `Running(active<=2)` → `Retrying(attempt<=3)`。
    - 关键契约：仅订阅定稿事件（`turns.calibrated`、`turns.backfilled`、`turns.calibration_skipped`、`translation.toggled`）；写回时通过 `TimelineStore` 校验 `expectedText === sourceText` 原文 CAS（若飞行途中原文已被人工或批注修改则丢弃旧译文并按新原文重排）；关闭翻译开关时立即中止在途请求并清空待翻队列。
12. **`ParalinguisticsWorkerFSM`（单例）**：
    - 状态：`Idle` → `Running(active<=2)`。
    - 关键契约：仅订阅 `turns.calibrated` 与 `turns.backfilled`（不订阅 `turns.calibration_skipped`）；严格区分 **`queued`、`inFlightSignatures`、`persistedSignatures` 三态**——飞行期间同签名不重复占并发槽，飞行途中若同一 Turn 被拼接拉长则允许更新排队并在旧请求结束后核验，且**唯有当实际音频出口授权通过且 `TimelineStore` CAS 落盘成功后**才将签名记入 `persistedSignatures`。
13. **`WorkspaceAgentFSM`（单例）**：
    - 状态：`Idle` → `WaitingTick` → `RunningIncremental` | `RunningConsolidation` | `RunningAnnotation` | `FinalizingNotes`。
    - 关键契约：独占批注启动恢复与运行期执行（严格以数据库 `annotationPersisted` 事务提交成功作为 `resolved` 判据）；跨资产修订走 `TimelineStore` 统一快照 CAS；签发终版纪要前强制核验 `recovery.converged` 完整性门禁，未通过时保持 `notesStale = true` 并报 `notes.ready({ notesReady: false, pendingRecovery: true })`。

---

## 7. 目标目录与文件拆分结构

```text
apps/web/src/server/
├── live/                                  # 实时录制双总线与 13 FSM + 1 Projection 核心域
│   ├── bus/
│   │   ├── clock.ts                       # ClockPort + SystemClock + FakeClock (含微任务/完成队列/崩溃注入钩子)
│   │   ├── events.ts                      # RealtimeEvent / PipelineEvent 联合契约与模块静态拓扑声明
│   │   ├── realtimeBus.ts                 # 广度优先因果 FIFO + 瞬态合并 + 分级异常隔离
│   │   └── pipelineBus.ts                 # 协作分片异步排空 + sessionEpoch 过滤 + 有界邮箱溢出补扫标记
│   ├── control/
│   │   ├── sessionLifecycleFsm.ts         # 会话主状态机 (含 Sealing 子阶段与双层世代)
│   │   └── autoEndGuardFsm.ts             # 未节流人声打断 + 暂停清理 + 告别散会纯 FSM
│   ├── realtime/
│   │   ├── audioIngestFsm.ts              # Helper WS + 静音写零 + WAV 短写保护 + 底噪 + liveEgressAllowed
│   │   ├── streamSttFsm.ts                # 每轨流式 STT + streamEpoch + 60 帧有界重连缓冲
│   │   ├── diarizerFsm.ts                 # Kiwy WS + diarCoveredSpans 区间集 + diarEpoch 隔离
│   │   ├── liveStageProjection.ts         # 纯投影器 (消费 watermark.advanced 裁剪前缀)
│   │   ├── trackAdmissionFsm.ts           # 每轨静音跳过 / Take 0 / D1 >22s 断流标缺口 (取代 trackCapture.ts)
│   │   └── liveTranslateFsm.ts            # Gemini 同传独立状态机与静音/切轨即时熔断
│   ├── pipeline/
│   │   ├── timelineStore.ts               # 唯一写边界 (异步 2.5s 屏障 + 逐段全局时序归并 + 事务围栏 + 跨资产 CAS + 双层授权)
│   │   ├── pipelineSupervisor.ts          # D2 五域持久化重水化唯一所有者 (启动恢复 + 溢出补扫)
│   │   ├── turnLifecycleTracker.ts        # 单条发言 Draft -> Ready / Fenced / Removed 状态真源
│   │   ├── calibrationWorkerFsm.ts        # B1 有序连续前沿 + 防连锁打包 + MAI/D2/口糊精修
│   │   ├── stopGapRecoveryFsm.ts          # 窗口互斥认领 + Draining 补录 unresolved + local_only Kiwy
│   │   ├── translationWorkerFsm.ts        # 定稿翻译 + 原文 CAS + 关闭取消 + 3 次退避重试
│   │   ├── paralinguisticsWorkerFsm.ts    # 出口复核 + queued/inFlight/persisted 三态去重 + Decision 2 语调
│   │   └── workspaceAgentFsm.ts           # 6–8m 章节整理 + 批注修订 + 完整性门禁签发终版纪要
│   ├── gateway/
│   │   └── telemetryWsGateway.ts          # 双总线只读订阅 -> LiveWsEvent 权威顺序推送 + 3 节点 API 时序遥测
│   └── testing/
│       ├── topologyCheck.ts               # 静态清单 vs 真实订阅一致性 + 唯一发布者 + 跨总线白名单 DAG 校验器
│       └── liveSessionHarness.ts          # 确定性双轨仿真台 (FakeClock + 真实 SQLite + 分时点 5 大不变量 + 崩溃模拟)
├── compute/                               # 既有零 I/O 纯算法层 (完整复用)
├── orchestrator.ts                        # 瘦身为 <800 行薄门面：装配 live/ 图、HTTP/MCP 路由、Copilot 与 VaultAI
├── (DELETED in Phase 2) trackCapture.ts
└── (DELETED in Phase 3) liveBatchCommitter.ts
```

---

## 8. 模块化、双总线与事件拆分后的四层测试体系（T1–T4）

为确保**「每个模块拆开能零依赖独立测，拼起来在并发交错、断网、限流与崩溃重启下 100% 确定性工作」**，建立 T1–T4 四层严密门禁（注：单测 `< 1ms/例` 与 45 分钟仿真 `< 150ms` 作为固定基准环境下的独立性能目标度量，功能门禁仅断言确定性逻辑不变量，避免 CI 机器负载抖动误报）：

```mermaid
flowchart LR
    T1["T1 · 纯 FSM 转移表单测\n状态×事件穷举 · 旧世代/取消后返回\n空结果保护 · 围栏截断 · 重试耗尽"] --> T2["T2 · 总线语义与拓扑契约门禁\n静态声明===真实订阅 · 唯一发布者\n跨总线白名单 DAG · 65+ 溢出补扫"]
    T2 --> T3["T3 · LiveSessionHarness 拼装仿真\n确定性 FakeClock + 真实临时 SQLite\n跑通 11 组必测交错/崩溃剧本\n分时点校验 5 大全局不变量"]
    T3 --> T4["T4 · 合成回放预算与 Chromium E2E\neval:pipeline 量化门禁 + Mock/纯流式路径\nWS 权威顺序与最终刷新一致性"]
```

### 8.1 T1 · 单模块孤立纯单测（Pure FSM & Isolated Shell Tests）

每个 FSM 配套独立 `*.test.ts`，零 SQLite、零网络、零真实定时器，覆盖全部正常与异常分支：
- **状态 × 事件完备转移表**：覆盖旧 `sessionEpoch / captureGeneration / streamEpoch / diarEpoch` 迟到丢弃、`AbortController.abort()` 后请求仍返回成功值时的幂等忽略、重试耗尽（`retryCount === 3`）终态转换。
- **关键回归专项断言**：
  - `calibrationWorkerFsm.test.ts`：**`6s` Take 0 草稿尚未精校时后方 `[6s, 18s)` 结算为静音，`authWatermark` 绝不越过 `[0, 6s)`，原草稿 100% 保留并被正常精校**；强制批次飞行期间新到 `4s` 草稿在批次完成后回到 `Accumulating` 绝不连锁立即重发；飞行途中后半段新增人工围栏时仅对 `< commitHi` 重新规划。
  - `diarizerFsm.test.ts` & `trackAdmissionFsm.test.ts`：完整覆盖原 `trackCapture.test.ts` 的 `diarCoveredSpans` 前向空洞保留、PCM 任意分片等价性、`> 22s / 35s` 断流切点与恢复首词归属、接缝保留真实重复确认词（“可以的”）、无 Batch Provider 直达 `done`。
  - `paralinguisticsWorkerFsm.test.ts` & `translationWorkerFsm.test.ts`：覆盖 `queued / inFlight / persisted` 三态去重、CAS 失败不污染完成集、原文变更丢弃旧译文、关闭开关立即取消。

### 8.2 T2 · 双总线语义与静态/运行期拓扑一致性门禁（`topologyCheck.test.ts`）

1. **真实订阅与静态清单双向锁定**：装配器注册 `bus.subscribe(type, handler, ownerModule)` 时自动记录运行期真实边，测试强制断言 `runtimeSubscriptions === moduleManifest.consumes` 且运行期每次 `publish` 的调用方恒等于 `eventDictionary[event.type].owner`（越权发布立即抛错）。
2. **跨总线 DAG 无环门禁**：图遍历强制验证 `PipelineBus -> RealtimeBus` 除 `TimelineStore` 发出的 `watermark.advanced` 与 `hotwords.updated` 两条白名单控制通知外，零反向边、零环路。
3. **因果顺序、故障隔离与 65+ 溢出补扫门禁**：验证 `RealtimeBus` 广度优先因果序、旁路抛错隔离、关键路径抛错转 `unresolved` 保护、以及 `PipelineBus` 连续灌入 `>= 65` 条事件时协作分片让出事件循环且通过 `mailboxOverflowDirty` 补扫零漏单。

### 8.3 T3 · 确定性拼装仿真台（`LiveSessionHarness`）：可控异步调度、分时点五大不变量与 11 组必测组合剧本

1. **确定性 `FakeClock` 完整能力契约**：
   - 不仅接管 `now()` 与 `setTimeout/clearTimeout`，还统一接管**微任务队列排空、Fake Provider Promise completion 释放顺序、`AbortController` 取消回执时序、协作式宏任务让出（`yieldToMacrotask`）以及指定副作用边界的模拟崩溃钩子（`injectCrashAfter('sqlite_commit_before_bus_publish')`）**；
   - `runToIdle(maxSteps = 10_000)` 内置最大步数死循环熔断，超限时输出完整未决队列、定时器与各 FSM 当前状态快照便于秒级诊断。
2. **分时点限定的五大全局不变量（`assertSessionInvariants(checkpoint)`）**：
   - **不变量 1（样本区间守恒）**：`Recording / Paused` 期断言每轨 `[0, settledThrough)` 被 journal 无缝无重叠覆盖、且未结算活跃尾部 `0 <= writtenThrough - settledThrough <= 48s`；`Draining` 封口完成后断言 `[0, frozenWavSamples)` 被 journal 100% 完整无缝分区。
   - **不变量 2（三方投影等价）**：任意事务提交点，对 Sync v3 权威同步字段集（`id, track, speaker, text, startMs, endMs, overlap, refined`）断言 `SQL transcript_turns === composeTimeline(blocks, clips) === normalizeIncomingBundleToV3(exportMeetingBundle)` 逐行严格相等，同时核验本地富化字段（`translation, paralinguistics`）与原文/区间 CAS 一致。
   - **不变量 3（全局严格时序与围栏铁律）**：包括跨轨 `M → N`、迟到多段穿插、飞行途中半截加围栏在内，不存在任何跨对轨插话或 `> 8,000ms` 间隔的向上拼接，任何已加围栏行的文字、说话人与样本范围零回退、零被前段复制。
   - **不变量 4（全链路云端音频授权）**：拦截全部 Fake Cloud Providers（流式 STT、云端 Batch、Decision 2 主窗与 `prevTailWav`、副语言、同传、CloudSync），逐次核验每个出境字节区间均满足实时首帧授权或持久 journal 正向连续授权；`local_only` 会议及排队后切 `local_only` 的区间向云端发送字节数恒为 **`0`**。
   - **不变量 5（停录合法终态收敛）**：`endMeeting()` + `runToIdle()` 后无任何悬空中间态（`revising === 0`、`Calibrating === 0`、`Translating === 0`）：
     - 当可用 Provider 正常响应时：`unresolved === 0`、`pending/retrying === 0`、全部发言为 `Ready`、`notesStale === false`（`notesReady === true`）；
     - 当 Provider 持续报错耗尽或 `local_only` 下 Kiwy 不可用时：允许窗口稳定停在合法持久化失败/待恢复终态（`unresolved` 或 `calibration_status='failed'`），此时**必须保持 `notesStale === true`（`notesReady === false`，标记 `pending_recovery`）**，严禁在缺口未消解时误签权威纪要。
3. **T3 必须 100% 通过的 11 组核心组合验收场景**：

| # | 组合交错场景 | 核心强制断言 |
| :-: | :--- | :--- |
| 1 | `6s` Take 0 草稿 → `12s` 静音结算 → B1 返回 | `authWatermark` 未越过草稿，原草稿被有效精校保留，**零误删**，随后水位平滑推过 `18s` |
| 2 | `10s`、`16s` 双段迟到补录 → 穿插既有 `12s` 对轨插话 | SQL `transcript_turns`、NLE `composeTimeline`、Sync v3 与前端增量状态顺序全部严格为 `10s → 12s → 16s` |
| 3 | `mic(1) → remote(2) → mic(3)` 交错草稿执行 `M → N` 精校 | 对轨 `remote` 保持居中，新行 `pubSeq` 与 SQL `seq` 零冲突，Sync v3 导入校验 100% 通过 |
| 4 | B1 飞行途中用户修改后半段草稿说话人 | 被保护草稿完整保留，前半段重规划在 `commitHi` 精确截断，**零重复文字、零覆盖** |
| 5 | 2.5s 跨轨屏障正持有合法提案时立即执行 `pause → setMode → resume`，且旧 region 请求迟到返回 | `Sealing` 先 flush 落盘屏障内合法提案再递增 `captureGeneration`（合法提案**零丢失**），随后旧 `captureGeneration / region / streamEpoch` 迟到结果**零写入**，暂停前已落盘草稿在同一 `sessionEpoch` 下继续完成 B1 |
| 6 | `cloud_allowed` 下流式断流 `23s` 后恢复出字 | 会中云端 Batch 回填调用次数 `=== 0`，断流段记 `unresolved`，恢复首词完整归属新 Take 0，停录 `Draining` 统一补录归位 |
| 7 | `local_only` + `pause` + 本地 Kiwy 不可用 | 云端出境音频恒为 `0` 字节，缺口持久化保留 `unresolved`，停录后纪要严格保持 `notesReady === false`（待恢复） |
| 8 | 连续灌入 `>= 65` 条异步事件打满 `64` 条有界邮箱 | 协作分片让出事件循环，实时 PCM 零丢帧，`mailboxOverflowDirty` 自动补扫使全部持久化任务 100% 收敛 |
| 9 | `TimelineStore` SQLite `COMMIT` 成功后、事件发布到 `PipelineBus` 前模拟崩溃重启 | 新实例通过 `PipelineSupervisor.rehydrate('boot')` 幂等恢复后续精校/翻译/批注，**零重复 Turn、零卡死状态** |
| 10 | 批注工具成功落盘后 LLM 尾步返回 `502` vs 工具未落盘即 `502` | 已落盘批注按数据库真实状态收敛为 `resolved`；未落盘批注在重启恢复失败后收敛为 `failed` |
| 11 | 无 Batch Provider（纯流式 / `ROSO_AI_MOCK=1`）录音全流程 | Take 0 直接落盘 `calibration_status='done'` 并触发 `no_batch_provider` 事件，翻译与前端绿勾 100% 正常收敛 |

### 8.4 T4 · 合成回放预算门禁与浏览器 E2E

1. **离线管道评测升级（`bun run eval:pipeline`）**：
   - 使用脱敏合成双轨音频与脚本化流式帧（45 分钟：`mic` `0.009 RMS` 稳态底噪 + 短插话“好/可以的”、`remote` 长发言 + 2 次 >22s 断流），钉死明确分母的量化预算门禁：
     - `mic` 稳态底噪段假 `unresolved` 缺口数 `=== 0`，且 `>= 200ms` 短插话召回率 `100%`；
     - 非停录尾冲刷的 `live_batch_calibrate` 请求平均覆盖音频跨度 `>= 18s`；
     - `audio_jev` 实际请求数 `<= 满足 shouldAnalyzeTurnAudio 门槛的最终定稿 Turn 数 × 1.0`；
     - 跨轨逆序上浮次数 `=== 0`。
2. **全量既有契约、前端权威顺序与 Chromium E2E 零回归**：
   - 前端增量消费 `transcript_committed` / `turns_calibrated` / `turns_backfilled` 与最终重刷 `GET /api/meetings/:id` 的发言顺序 100% 一致；监控时间线覆盖 `NOW` 右边界防溢出与三重并发重叠槽位测试；`perfGate.test.ts` 与 `apps/web/tests/browser/*.spec.ts` 全绿。

---

## 9. 四阶段无断层渐进落地路线（Phase 1 – Phase 4）

> 为保证每一阶段提交后既有 300+ 单测与 Chromium E2E **零空窗全绿**，按以下显式迁移接缝推进；每阶段独立完成「实现 → T1/T2/T3 单测 → 全量单测 + `bun run build` + E2E → `hc` 代码审查 → 原子化 Commit」：

| 阶段 | 必须先具备的过渡接缝（Migration Seams） | 核心交付范围 | 阶段准出标准 |
| :--- | :--- | :--- | :--- |
| **Phase 1**<br>**双总线底座 + 过渡事件桥 + 外围 Worker 剥离** | • `ClockPort`（`SystemClock` / `FakeClock`）<br>• 最小 `TimelineStore` 只读/富化写接口<br>• **`LegacyCoordinatorEventBridge`**：将现有 `MeetingBatchCoordinator` 的 `onPublished / onCalibrated / onCalibrationSkipped`（补齐无 Batch Provider 时的 `no_batch_provider` 事件）单向桥接为权威 `PipelineBus` 事件 | 1. 上线 `RealtimeBus`、`PipelineBus` 与 `topologyCheck.ts`；<br>2. 抽出 `SessionLifecycleFSM`、`AutoEndGuardFSM`、`TurnLifecycleTracker`；<br>3. 剥离 `LiveTranslateFSM`、`TranslationWorkerFSM`、`ParalinguisticsWorkerFSM` 接入总线。 | • 翻译、副语言、同传、自动散会在全局各自**有且仅有一个实际执行者**（彻底清除 `orchestrator.ts` 中 4 处手工散落调用）；<br>• T1 + T2 拓扑门禁全绿，纯流式/Mock 与全量既有单测 + E2E 全绿。 |
| **Phase 2**<br>**实时感知平面拆分 + 测试迁移 + 删除 `trackCapture.ts`** | • **`LegacyTimelineStoreAdapter`**：封装现有 `TimelinePublisher` 异步屏障与 `WorkspaceVault` 落盘接口并向 `RealtimeBus` 发 `watermark.advanced`<br>• 将 `trackCapture.test.ts` 全部有效不变量（含 `diarCoveredSpans` 区间集）迁入新实时模块单测，并将 `liveBatchCommitter.test.ts` 中旧会中云端回填抢占用例更新为 D1 断流记缺口契约 | 1. 抽出 `AudioIngestFSM`、`StreamSttFSM`、`DiarizerFSM`、`LiveStageProjection`、`TrackAdmissionFSM` 接入 `RealtimeBus`；<br>2. 落地 **D1**（`cloud_allowed` 会中零云端回填，`local_only` 走回环 Kiwy）与 **D3**（物理删除 `trackCapture.ts` 及 `ActiveSession.captures` 全部双路径）。 | • D1 两种隐私模式、无 Batch Provider、Mock E2E 全部通过；<br>• `trackCapture.ts`（1,268 行）彻底删除，实时热路径 `< 5ms` 零云端等待。 |
| **Phase 3**<br>**完整 `TimelineStore` + B1 / 补录 / D2 重水化 + Workspace 收口** | • 完整 `TimelineStore` 统一接管实时准入、B1、缺口补录、人工改字/说话人、局部重转、批注与 Copilot 写入<br>• `PipelineSupervisor` 接管五域重水化（同步移除 `WorkspaceVault` 构造函数 `failStaleRevisingAnnotations`） | 1. 抽出 `CalibrationWorkerFSM`（连续完成前沿）与 `StopGapRecoveryFSM`（窗口互斥认领），物理删除巨型 `liveBatchCommitter.ts`；<br>2. 抽出 `WorkspaceAgentFSM`；<br>3. 上线 `LiveSessionHarness`（T3）。 | • `liveBatchCommitter.ts`（~4,100 行）彻底拆解移除；<br>• T3 仿真台在真实临时 SQLite 下 100% 跑通 **8.3 节全部 11 组交错/崩溃恢复场景**并通过 5 大不变量门禁。 |
| **Phase 4**<br>**观测网关收口 + `orchestrator.ts` 瘦身 + 回放预算门禁** | • 稳定冻结的双总线全量事件字典与 `api_call.lifecycle` 装饰器 | 1. 上线 `TelemetryAndWsGateway` 统一驱动 WS 权威顺序推送、左下角 3 节点 API 调用时间线与 `usage_events`；<br>2. `orchestrator.ts` 瘦身至 `< 800` 行薄门面；<br>3. `eval:pipeline` 接入 T4 合成长会回放预算门禁。 | • `orchestrator.ts < 800` 行，每个 `live/` 模块职责单一；<br>• `bun run check`、L1/L3 单测（覆盖率 `>= 90%`）、`eval:pipeline` 与全量 Desktop Chromium E2E 100% 全绿。 |
