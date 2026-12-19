# 03 · 质量门禁、`base-ci` 槽位与自举评测体系

> 本文档定义 `roso` 的分层测试边界、`system1-quality` / `base-ci` 12 槽位集成方案、本地 Git 门禁，以及参考 `mico` 构建的**“测试会议生成 → 双轨音频回放自测 → 自我完善”**全自举闭环。

---

## 1. MVVM 可测性分层与测试隔离铁律

遵循测试金字塔，让缺陷在成本最低的一层暴露：

| 测试层级           | 覆盖范围                                                                                                                                                                                                                                                                                                                        | 隔离与约束                                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1 Unit**        | • `apps/web/src/shared/` 契约校验、Markdown 序列化<br>• `apps/web/src/web/viewmodels/` 纯 TS 状态机（字幕并轨、Workspace Patch 应用、划选 Note 状态流转、设置校验、插件任务状态）<br>• `apps/web/src/server/` SQLite 设置/会议逻辑、MAI / Magpie Provider 协议解析与 Mock<br>• `apps/macos` Go 纯逻辑单测（`L1: Unit (macOS)`） | • **严禁**在 L1 中引入 DOM / `jsdom` / `@testing-library/react` 对 `.tsx` 做 `render()` 测试<br>• 禁止写 `*.coverage.test.ts` 等刷分支补丁测试<br>• Node 原生测试与 `v8` 覆盖率，门槛 `lines / functions >= 90%`、`branches >= 85%` |
| **L3 Integration** | • 真实本地 Daemon（HTTP + WebSocket）<br>• SQLite 双库（临时 `app.sqlite` 设置库 + `roso.sqlite` 会议/FTS5 库）与临时 Vault 目录<br>• 多语言插件宿主（Node ESM + `stdio` JSON-RPC 子进程）与 `roso` CLI                                                                                                                         | • 必须使用 `mkdtempSync` 创建临时设置库与工作区目录，端口固定用 `0` 动态分配<br>• 严禁读写用户日常 `~/.roso/app.sqlite` 或日常 Vault 目录                                                                                           |
| **L4 E2E**         | • 单一 **Desktop Chromium** 核心冒烟旅程（3–8 个核心 spec）：Web 设置页保存配置、模拟双轨开会与后台重连、划选文字写 Note 触发 AI 修改 Workspace、按需翻译切换、单会与跨会议插件触发与结果预览                                                                                                                                   | • 通过 `ROSO_AI_MOCK=1` 使用确定性 `MockSttProvider` + `MockLlmProvider`，严禁在 CI 中调用真实付费 AI 网关<br>• 消费 `B1` 构建产物启动隔离服务，严禁在 L4 重复 `build`                                                              |

---

## 2. `system1-quality` / `base-ci` 12 槽位映射

所有 CI 检查严格归入 `system1-quality` 定义的 12 个固定槽位（使用 `nocoo/base-ci` pinned 40 位 commit SHA 的复合动作），不保留槽位外的无归属作业，受保护分支仅要求 `quality / Z1: Gate`：

| 槽位                | 状态       | 执行内容与约束                                                                                                                                            |
| ------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1 Types**        | `enforced` | `bun run typecheck`（`bun check --no-script -p apps/web/tsconfig.json && bun check --no-script -p apps/sync/tsconfig.json`），仅做类型检查，不夹带构建                                    |
| **S2 Lint**         | `enforced` | `bun fmt --check --no-script && bun lint --no-script --max-warnings=0`（0 error / 0 warning）+ `gofmt` / `go vet`（`apps/macos`）                                                       |
| **S3 Workflow**     | `enforced` | `nocoo/base-ci/.github/actions/lint-workflows`（`actionlint` + 外部 `uses:` 40 位 SHA 钉死校验）                                                          |
| **G1 Secrets**      | `enforced` | `nocoo/base-ci/.github/actions/scan-secrets`（`gitleaks` 脱敏扫描）                                                                                       |
| **G2 Dependencies** | `enforced` | `nocoo/base-ci/.github/actions/scan-dependencies` + 根目录 `osv-scanner.toml`（扫描 `bun.lock`；`apps/macos` 引入外部依赖生成 `go.sum` 后一并纳入）                                    |
| **B1 Build**        | `enforced` | `bun run build`（单次构建 `apps/web/dist/` 生产包，并通过 `actions/upload-artifact` 向下游 `L4` / `P1` 传递）                                                                           |
| **L1 Unit**         | `enforced` | `L1: Unit (Web)` 运行 `bun run test:unit` + `lcov_gate.ts`（`>= 90%` 行/函数 + `source-globs` 未导入拦截；Bun LCOV 无 `BRF/BRH`）；`L1: Unit (macOS)` 运行 `bun run macos:test`          |
| **L2 Runtime**      | `na`       | 纯 Node.js 本地运行时，无 `workerd`/`miniflare` 等特殊绑定需求                                                                                            |
| **L3 Integration**  | `enforced` | 执行 `bun run test:integration`（真实 Daemon HTTP/WS + SQLite 双库 + 临时 Vault + 插件宿主 + CLI）                                                                                      |
| **L4 E2E**          | `enforced` | `needs: [b1-build]` 复用 `apps/web/dist/` 构建产物，Desktop Chromium 运行核心冒烟 spec（`ROSO_AI_MOCK=1`）                                                |
| **P1 Package**      | `enforced` | `needs: [b1-build]` 复用构建产物，验证 Daemon 静态托管、CLI 探活与 `apps/macos` Go 编译冒烟（严禁启动浏览器）                                             |
| **Z1 Gate**         | `enforced` | 汇总全部必需槽位及其子作业在同一 `tested-sha` 的结果，任一必需检查失败或意外跳过即阻断                                                                    |

### 本地 Git Hooks（`.githooks/`）

克隆仓库后执行 `bun run hooks:install` 启用，不修改工作区或暂存区：

- **`pre-commit`**（目标 ≤ 30s）：导出 Git 暂存区 index 快照（`git checkout-index` 到临时目录并软链 `node_modules`），运行 **S2（Biome + `gofmt`）+ S1 + L1（Web + macOS）**，随后对 staged 变更执行 **G1**（`gitleaks git --staged`）。
- **`pre-push`**（目标 ≤ 2.5m）：按 `stdin` 逐个推送 OID 创建 detached worktree，校验锁文件匹配后执行 **B1 + L3 + macOS 编译测试 + G2**（删除分支跳过源码检查）。

---

## 3. 完全自举的自动测试与自我完善机制（参考 `mico`）

针对「Larky Gateway `MAI-Transcribe-2 / 2.5`（或 Gemini）实时转录、按需翻译、Magpie `group/workflow` 周期性 Workspace Tool Call、用户划选 Note 修订与长会稳定性」，`roso` 建立与 `mico` 同款的**自举合成语料 → 真实音频回放评测 → 指标对比与自我调优**闭环。

```mermaid
flowchart TB
    Cases["1. 测试会议剧本与真值库<br/>(evals/cases/*.json + rubric.json)"]
    Synth["2. 双轨测试音频生成器<br/>(apps/web/scripts/eval-generate-audio.ts → mic.wav + remote.wav)"]
    Offline["3a. 离线确定性评测 L1-L5<br/>(apps/web/scripts/eval-pipeline.ts, 零 API 成本)"]
    Replay["3b. 真实音频回放自测<br/>(apps/web/scripts/verify-meeting-replay.ts → MAI 2.5 + Magpie + Chromium)"]
    Report["4. 量化报告与截图落盘<br/>(evals/runs/<timestamp>/report.json + *.png)"]
    Improve["5. 自我完善闭环<br/>(Agent 诊断短板 → 改 Prompt/VAD/代码 → Paired 复跑对比)"]

    Cases --> Synth
    Cases --> Offline
    Synth --> Replay
    Offline --> Report
    Replay --> Report
    Report --> Improve
    Improve -->|"回归验证"| Offline
    Improve -->|"回归验证"| Replay
```

### 3.1 测试会议语料与双轨音频生成

在 `evals/cases/` 维护可复现的测试会议基准集，覆盖典型复杂场景：

| 用例类型                                | 考察重点                                                                                        |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **技术架构评审（中文+英文术语混说）**   | 热词纠偏、**AI 通过 `update_block` 回溯丰富先前方案**、自动产出 `Mermaid` 架构图与线框图        |
| **跨国 1v1 同步（英文为主，开启译中）** | 按需实时翻译对齐、双轨物理分轨、说话人归因准确度                                                |
| **用户划选写 Note 干预场景**            | 模拟用户在会中选中某段错误数字或粗略要点写 Note，验证 AI 高优响应精准修改对应块并标记 `applied` |
| **暂停/继续与网页刷新重连压力场**       | 录制中途暂停再恢复、关闭 Chromium 标签页后重连，验证 Daemon 后台零丢帧与状态完整恢复            |
| **超长会议压力场（120+ 轮对话）**       | 上下文滚动压缩、Magpie Prefix KV Cache 命中率、Workspace Outline 膨胀控制                       |

每条用例配套：

- `script.json`：按时间轴编排的 `mic` / `remote` 双轨台词、停顿与插话、以及定时触发的「模拟用户划选写 Note」事件。
- `rubric.json`：期望时间线节点数区间、必含关键事实（`keyFacts`）、必检待办项（`expectedActionItems`）、期望图表/线框图类型与批注修订验收点（`expectedNoteRevisions`）。
- **`apps/web/scripts/eval-generate-audio.ts`**：调用可配置 TTS 按时间轴生成双轨 `mic.wav` 与 `remote.wav`，输出毫秒级时间戳真值 `ground-truth.json`。

### 3.2 离线确定性评测（`L1–L5`，零 Token 消耗）

参考 `mico/scripts/ai-pipeline-eval.ts`，可在每次改 Prompt 或编排逻辑后秒级执行：

- **Eval-L1（Tool & Schema 预算）**：校验 Workspace Tool Schema 字节预算、多步 Tool Call 执行、`UserAnnotation` 高优插队串行调度。
- **Eval-L2（Magpie KV Cache 与 Outline 稳定性）**：验证连续多轮周期与批注调用时 System Prompt 静态前缀字节完全一致；Workspace 达 50+ 块时 Outline 摘要体积不超限。
- **Eval-L3（长会压缩与存储一致性）**：模拟 120 轮以上发言触发滚动窗口压缩，验证 SQLite 状态与导出 `workspace.md` 一致且不超上下文窗口。
- **Eval-L4（音频分段、MAI 空提交容错与背压追赶）**：回放静音切分与高并发帧注入，验证 `input_audio_buffer_commit_empty` 容错、队列最大深度、P95 追赶滞后时间及断线补发。
- **Eval-L5（Prompt 约束不变量）**：校验 Prompt 包含“支持回溯 `update_block`”、“优先落实用户划选 Note 并调用 `resolve_annotation`”、“输出合法 Mermaid/线框语法”等不变量。

### 3.3 真实音频回放端到端自测（`apps/web/scripts/verify-meeting-replay.ts`）

参考 `mico/scripts/verify-real-audio.ts`，在显式传入 `--confirm-provider-usage` 授权调用真实 STT（Gemini 或 Larky Gateway `MAI-Transcribe-2 / 2.5`）与本机 Magpie `group/workflow` 时执行全链路回放：

1. 启动完全隔离的临时 Daemon（独立临时 `app.sqlite` 与 `roso.sqlite`）、临时 Vault、静态包与 Headless Chromium。
2. 通过虚拟音频回放源模拟 `apps/macos` 推送双轨 `mic.wav` + `remote.wav` PCM 流，并在剧本指定时刻自动模拟用户划选文字提交 Note 与触发会后插件。
3. 自动评估并写入 `evals/runs/<timestamp>/report.json`（不入 Git）：
   - 转录字错率（WER / CER）、首字延迟与分轨准确率；
   - 生成的 `Mermaid` 与 `Wireframe` 块渲染零报错；
   - `rubric.json` 关键事实召回率、Action Items 完整度、以及用户划选 Note 修订命中率。

### 3.4 自我完善双闭环

1. **研发态自举调优闭环**：每次调整 VAD 分段、热词提示、周期触发窗口或 Magpie `group/workflow` 提示词后，跑成对评测（`Baseline` vs `After`），依据 `report.json` 失分归因持续迭代，并将发现的新边界案例沉淀入 `evals/cases/`。
2. **使用态热词沉淀闭环**：用户通过「划选转录文字写 Note」纠正的专有名词或人名映射，经 AI 调用 `correct_transcript_term` 后自动沉淀进工作区 `glossary.md`，后续会议开箱生效。
