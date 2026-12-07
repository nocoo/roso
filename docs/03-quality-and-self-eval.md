# 03 · 质量门禁、`base-ci` 槽位与自举评测体系

> 本文档定义 `roso` 的分层测试边界、`system1-quality` / `base-ci` 12 槽位集成方案、本地 Git 门禁，以及参考 `mico` 构建的**“测试会议生成 → 音频回放自测 → 自我完善”**全自举闭环。

---

## 1. MVVM 可测性分层与测试隔离铁律

遵循测试金字塔，让缺陷在成本最低的一层暴露：

| 测试层级           | 覆盖范围                                                                                                                                                                                                                                                                                           | 隔离与约束                                                                                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1 Unit**        | • `src/shared/` 契约校验、Markdown 序列化/反序列化<br>• `src/web/viewmodels/` 纯 TS 状态机与合并逻辑（字幕并轨、Workspace Patch 应用、锁定冲突校验、周期调度状态）<br>• `src/server/` 纯业务逻辑、Provider 适配器解析与 Mock 测试<br>• `apps/macos` Go 纯逻辑单测（可选拆分为 `L1: Unit (macOS)`） | • **严禁**在 L1 中引入 DOM / `jsdom` / `@testing-library/react` 对 `.tsx` 做 `render()` 测试<br>• 禁止写 `*.coverage.test.ts` 等刷分支补丁测试<br>• 覆盖率工具用 `v8`，门槛 `statements / lines / functions >= 90%`、`branches >= 85%` |
| **L3 Integration** | • 真实本地 Daemon（HTTP + WebSocket）<br>• `node:sqlite` FTS5 索引与临时 Vault 文件系统（`audio/*.wav`、`transcript.md`、`workspace.md`、`notes.md`）<br>• `roso` CLI 与内部自测脚本契约                                                                                                           | • 必须使用 `mkdtempSync` 创建临时工作区目录，端口固定用 `0` 动态分配<br>• 严禁读写用户日常配置或日常 Vault 目录                                                                                                                        |
| **L4 E2E**         | • 单一 **Desktop Chromium** 核心冒烟旅程（3–8 个核心 spec）：工作区引导、会前创建、模拟双轨开会与 Workspace 实时更新、按需翻译切换、会后纪要生成与检索                                                                                                                                             | • 通过 `ROSO_AI_MOCK=1` 使用确定性 `MockSttProvider` + `MockLlmProvider`，严禁在 CI 中调用真实付费 AI 网关<br>• 消费 `B1` 构建产物启动隔离服务，严禁在 L4 重复 `build`                                                                 |

---

## 2. `system1-quality` / `base-ci` 12 槽位映射

所有 CI 检查严格归入 `system1-quality` 定义的 12 个固定槽位（使用 `nocoo/base-ci` pinned 40 位 commit SHA 的复合动作），不保留槽位外的无归属作业，受保护分支仅要求 `quality / Z1: Gate`：

| 槽位                | 状态       | 执行内容与约束                                                                                                                                                                                             |
| ------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1 Types**        | `enforced` | `pnpm typecheck`（`tsc --noEmit`），仅做类型检查，不夹带构建                                                                                                                                               |
| **S2 Lint**         | `enforced` | `pnpm lint`（`biome check --error-on-warnings`），0 error / 0 warning；可按需要拆出 `S2: Lint (macOS)` 校验 Go/Swift 代码                                                                                  |
| **S3 Workflow**     | `enforced` | `nocoo/base-ci/.github/actions/lint-workflows`（`actionlint` + 外部 `uses:` 40 位 SHA 钉死校验）                                                                                                           |
| **G1 Secrets**      | `enforced` | `nocoo/base-ci/.github/actions/scan-secrets`（`gitleaks` 脱敏扫描）                                                                                                                                        |
| **G2 Dependencies** | `enforced` | `nocoo/base-ci/.github/actions/scan-dependencies` + 根目录 `osv-scanner.toml`（扫描 `pnpm-lock.yaml` 与 `apps/macos/go.sum`）                                                                              |
| **B1 Build**        | `enforced` | `pnpm build`（单次构建 Web `dist/` 与 Daemon 产物，并通过 `actions/upload-artifact` 向下游传递）                                                                                                           |
| **L1 Unit**         | `enforced` | `pnpm test:unit`（`vitest` 开启 `allowOnly: false`、`passWithNoTests: false` + `90/85` 覆盖率，排除 `views/`、`components/`、`*.tsx`、`types.ts`、barrel `index.ts`）；macOS 侧拆子作业 `L1: Unit (macOS)` |
| **L2 Runtime**      | `na`       | 纯 Node.js 本地运行时，无 `workerd`/`miniflare` 等特殊绑定需求                                                                                                                                             |
| **L3 Integration**  | `enforced` | `needs: [b1-build]` 复用构建产物，执行 `pnpm test:integration`（Daemon + SQLite + Vault + CLI）                                                                                                            |
| **L4 E2E**          | `enforced` | `needs: [b1-build]` 复用构建产物，Desktop Chromium 运行核心冒烟 spec（`ROSO_AI_MOCK=1`）                                                                                                                   |
| **P1 Package**      | `enforced` | `needs: [b1-build]` 验证打包交付物（如 CLI/Daemon 启动冒烟或容器/归档完整性检查，严禁启动浏览器）                                                                                                          |
| **Z1 Gate**         | `enforced` | 汇总全部必需槽位及其子作业在同一 `tested-sha` 的结果，任一必需检查失败或意外跳过即阻断                                                                                                                     |

### 本地 Git Hooks（`.githooks/`）

参考 `mico` 的只读快照门禁机制，克隆仓库后执行 `pnpm hooks:install` 启用，不修改工作区或暂存区：

- **`pre-commit`**（目标 ≤ 30s）：导出 Git 暂存区 index 快照（`git checkout-index` 到临时目录并软链 `node_modules`），运行 **S2 + S1 + L1**，随后对 staged 变更执行 **G1**（`gitleaks git --staged`）。确保未暂存修改不会掩盖待提交缺陷。
- **`pre-push`**（目标 ≤ 2.5m）：按 `stdin` 逐个推送 OID 创建 detached worktree，校验锁文件匹配后执行 **B1 + L3 + G2**（删除分支跳过源码检查）。

---

## 3. 完全自举的自动测试与自我完善机制（参考 `mico`）

针对「实时转录、按需翻译、周期性 Workspace Tool Call、长会稳定性」这类传统单元测试难以衡量效果的 AI 流水线，`roso` 建立与 `mico` 同款的**自举合成语料 → 真实音频回放评测 → 指标对比与自我调优**闭环。

```mermaid
flowchart TB
    Cases["1. 测试会议剧本与真值库<br/>(evals/cases/*.json + rubric.json)"]
    Synth["2. 双轨测试音频生成器<br/>(scripts/eval-generate-audio.ts → mic.wav + remote.wav)"]
    Offline["3a. 离线确定性评测 L1-L5<br/>(scripts/eval-pipeline.ts, 零 API 成本)"]
    Replay["3b. 真实音频回放自测<br/>(scripts/verify-meeting-replay.ts → Daemon + Chromium)"]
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

在 `evals/cases/` 维护一套可复现的测试会议基准集，覆盖工作与生活典型难题：

| 用例类型                                | 考察重点                                                                                 |
| --------------------------------------- | ---------------------------------------------------------------------------------------- |
| **技术架构评审（中文+英文术语混说）**   | 热词纠偏、**AI 通过 `update_block` 回溯丰富先前方案**、自动产出 `Mermaid` 架构图与线框图 |
| **跨国 1v1 同步（英文为主，开启译中）** | 按需实时翻译对齐、双轨物理分轨、说话人归因准确度                                         |
| **多议题周会 + 突发插话打断**           | 双轨同时发声不串词、议题切换时 `append_timeline_node` 分段清晰、Action Items 责任人提取  |
| **生活/问诊/家庭决策（纯麦单轨模式）**  | 单轨降级采集、非技术场景模板适应性、敏感生活事实零遗漏                                   |
| **超长会议压力场（120+ 轮对话）**       | 上下文滚动压缩、KV Cache 前缀稳定、Workspace Outline 膨胀控制                            |

每条用例配套：

- `script.json`：按时间轴编排的 `me` / `remote` 双轨台词、刻意设置的停顿与重叠插话、用户手动标记节点以及「用户锁住某块测试不覆盖」指令。
- `rubric.json`：期望时间线节点数区间、必含关键事实（`keyFacts`）、必检待办项（`expectedActionItems`）、期望图表/线框图类型与回改验证点（`expectedBlockUpdates`）。
- **`scripts/eval-generate-audio.ts`**：调用可配置 TTS（或本地系统语音合成）按时间轴生成真实 `mic.wav` 与 `remote.wav` 音频文件，并输出精确到毫秒的 `ground-truth.json`（用于校验 WER/CER 与端到端延迟）。

### 3.2 离线确定性评测（`L1–L5`，零 Token 消耗）

参考 `mico/scripts/ai-pipeline-eval.ts`，可在每次改 Prompt 或编排逻辑后秒级执行（无需外部 API Key）：

- **Eval-L1（Tool & Schema 预算）**：检查 Workspace Tool Schema 总字节数、多步并行/串行 Tool Call 解析、`MockLlmProvider` 驱动下的 `append` / `update` / `lock` 拒绝行为。
- **Eval-L2（KV Cache 与 Outline 稳定性）**：验证连续多轮周期调用时 System Prompt 固定前缀哈希一致；Workspace 膨胀至 50+ 块时 Outline 摘要字节数控制在预算上限内。
- **Eval-L3（长会压缩与 Markdown 往返一致）**：模拟 120 轮以上发言触发历史窗口压缩，校验不发生上下文溢出，且 `WorkspaceDocument → workspace.md → 解析校验` 零信息丢失。
- **Eval-L4（音频分段与背压追赶）**：回放静音切分与高并发帧注入，测量周期队列最大深度与 P95 处理滞后时间（Catch-up Lag），验证 STT 断线重连后音频补发不丢句。
- **Eval-L5（Prompt 约束不变量）**：静态与 mock 校验 Prompt 明确包含“允许回溯 `update_block`”、“尊重 `lockedByUser`”、“按需生成合法 Mermaid/线框图”等核心指令。

### 3.3 真实音频回放端到端自测（`scripts/verify-meeting-replay.ts`）

参考 `mico/scripts/verify-real-audio.ts`，在显式授权使用真实模型（如传入 `--confirm-provider-usage`）时，执行全真回放闭环：

1. 启动完全隔离的临时 Daemon、临时 Workspace Vault、Vite 与 Headless Chromium。
2. 通过测试专用音频注入通道（虚拟音频回放源，模拟 macOS Helper 推送双轨 PCM 流），按 `1x` 实时或倍速节拍播放 `evals/cases/*/audio/` 中的 `mic.wav` + `remote.wav`。
3. 浏览器打开真实会中界面，实时录制网络请求状态、首字上屏延迟、周期性 Tool Call 执行次数与成功/锁冲突率、最终生成的 `transcript.md` / `workspace.md` / `notes.md`。
4. **自动评估与落盘**：
   - 计算**转录字错率（WER / CER）**与分轨归属准确率；
   - 校验所有生成的 `Mermaid` 与 `Wireframe` 块语法可无报错渲染；
   - 基于 `rubric.json` 评估时间线节点结构、关键事实召回率、Action Items 完整度及「话题回溯更新」是否发生；
   - 将完整指标 `report.json` 与浏览器核心截图保存到 `evals/runs/<timestamp>/`。

### 3.4 自我完善双闭环

1. **研发态自举调优闭环**：
   - 当修改了 STT 分段阈值、热词注入策略、周期触发频率、Workspace Tool Prompt 或前端渲染逻辑后，运行成对评测（`Baseline` vs `After`）。
   - Agent 或开发者直接读取 `evals/runs/` 中的失分归因（例如某类术语识别错、AI 忘了用 `update_block` 回填旧节点而重复建新节点、线框图 DSL 语法出错）进行针对性修正，再复跑全量回放确认得分提升且无回归，并将新发现的典型失误固化进 `evals/cases/` 作为永久回归用例。
2. **使用态个人自适应闭环（v1 轻量起步）**：
   - 用户在日常会后修正了逐字稿中的专有名词或说话人别名，或调整了工作区时间线表述，系统提供一键沉淀至工作区 `glossary.md` 与场景 `profiles/`，让个人热词识别与总结风格随使用次数持续变准。
