# 04 · 插件化基座、多语言运行时与跨会议协议

> 本文档定义 `roso` 作为**会议智能基座（Meeting Intelligence Substrate）**的插件化架构：覆盖**多语言插件运行时（Node ESM + `stdio` JSON-RPC 2.0）**、**单场会议与跨会议（Workspace-level）双作用域**、统一数据流与最小权限模型、声明式界面结果槽位，并以「会后 / 跨会议生成 PPTX 插件」说明完整链路。

---

## 1. 设计目标：多语言、跨会议的本地智能基座

`roso` 内核专注做好三件事：**可靠采集与存储会议数据（SQLite + 音频/Markdown 目录）**、**统一管理模型路由（默认 Magpie `group/workflow` + Gemini / Larky Gateway `MAI-Transcribe-2.5`）**、**提供一致的 `@nocoo/basalt` 阅读与审阅界面**。

在此基座之上，任何语言编写的插件都能轻松接入：

- 可以用 **TypeScript / Node** 写轻量同进程插件；
- 也可以用 **Python（如 `python-pptx` / `pandas`）、Go、Rust 或 Shell 脚本** 通过标准输入输出（`stdio` JSON-RPC）写独立子进程插件；
- 既能针对**单场会议**（会前准备、会中辅助、会后生成单场 PPTX），也能针对**跨会议集合**（勾选本周多场会议一键生成周报或汇报 PPTX）。

---

## 2. 双作用域与生命周期数据流转协议

```mermaid
flowchart LR
    subgraph MeetingScope["单场会议作用域 (scope: meeting)"]
        P1["pre:prepare (会前)"]
        L1["live:transcript-turn / workspace-tick / ai-tool (会中)"]
        O1["post:completed / post:action (会后)"]
    end

    subgraph WorkspaceScope["跨会议全局作用域 (scope: workspace)"]
        W1["workspace:action<br/>(勾选多场会议 / 时间范围触发)"]
    end

    subgraph Host["Daemon PluginHost (Node ESM & stdio JSON-RPC)"]
        Snap["权限裁剪快照<br/>MeetingSnapshot / MeetingSnapshot[]"]
        LLM["基座模型代理<br/>Magpie group/workflow"]
        Art["产物持久化<br/>meetings/*/artifacts/ 或 root/artifacts/"]
        UI["声明式结果渲染<br/>markdown / slides / file / note-suggestion"]
    end

    P1 & L1 & O1 --> Snap
    W1 --> Snap
    Snap <--> Host
    Host <--> LLM
    Host --> Art --> UI
```

### 2.1 单场与跨会议数据快照（`MeetingSnapshot`）

插件不直接耦合内部 SQLite 表结构，统一通过宿主 API 获取按 `permissions` 裁剪后的结构化快照：

- **单场会议插件**：获取单个 `MeetingSnapshot`（包含 `meta`、`preContext`、`transcript`、`workspace`、`notes`、`annotations`、以及授权时的 `audio` 路径）。
- **跨会议插件（`scope: "workspace"`）**：用户在工作区列表多选若干场会议（或按日期/场景过滤）触发插件时，插件接收所选 `meetingIds: string[]`，可批量或按需拉取 `MeetingSnapshot[]`（例如先拉全部会议的 `meta + workspace.executiveSummary + notes` 汇总主线，再按需读取某场细节）。

### 2.2 生命周期钩子与触发点一览

| 作用域          | Hook / Trigger         | 触发方式                         | 典型插件能力                                                |
| --------------- | ---------------------- | -------------------------------- | ----------------------------------------------------------- |
| **`meeting`**   | `pre:prepare`          | 建会后自动或会前点击按钮         | 拉取日历议程、汇总 `parentMeetingId` 历史前情写入 `context` |
| **`meeting`**   | `live:transcript-turn` | 每条字幕定稿自动派发             | 实时领域术语卡片、关键指标提取                              |
| **`meeting`**   | `live:workspace-tick`  | 每次周期整理后自动派发           | 定制领域结构化视图或实时行动项草案                          |
| **`meeting`**   | `live:ai-tool`         | 注册为 `group/workflow` 可调工具 | 会中查询本地代码库或知识库供 AI 引用                        |
| **`meeting`**   | `post:completed`       | 会议结束成稿后自动触发           | 自动归档摘要、推送本机通知                                  |
| **`meeting`**   | `post:action`          | **用户在单场会议页手动触发**     | **根据本场会议生成 PPTX**、生成客户跟进邮件、导出飞书文档   |
| **`workspace`** | `workspace:action`     | **用户在会议列表多选后手动触发** | **跨多场会议生成周报 / 项目复盘 PPTX**、跨会待办汇总表      |

---

## 3. 多语言插件运行时协议（Node ESM + `stdio` JSON-RPC 2.0）

每个插件目录下包含一份 `plugin.json` 清单。`runtime` 字段决定加载方式，两种运行时拥有完全对等的宿主能力与权限约束：

### 3.1 清单示例（以 Python 编写的跨会议/单会议通用 PPTX 插件为例）

```json
{
	"id": "pptx-deck",
	"name": "PPTX 演示文稿生成器",
	"version": "0.1.0",
	"description": "基于单场或多场会议结构化内容自动排版生成 .pptx 演示文稿",
	"runtime": {
		"kind": "stdio",
		"command": "python3",
		"args": ["main.py"]
	},
	"scopes": ["meeting", "workspace"],
	"stages": ["post"],
	"permissions": ["meta:read", "workspace:read", "notes:read", "llm:invoke", "artifacts:write"],
	"commands": [
		{
			"id": "generate-meeting-pptx",
			"scope": "meeting",
			"stage": "post",
			"label": "生成本场 PPTX",
			"inputSchema": {
				"audience": {
					"type": "select",
					"label": "汇报对象",
					"options": ["团队同步", "管理层汇报", "客户方案"],
					"default": "团队同步"
				},
				"maxSlides": { "type": "number", "label": "页数上限", "default": 12 }
			}
		},
		{
			"id": "generate-multi-pptx",
			"scope": "workspace",
			"label": "合并所选会议生成汇报 PPTX",
			"inputSchema": {
				"deckTitle": { "type": "text", "label": "汇报标题", "default": "阶段性会议复盘" }
			}
		}
	]
}
```

> 若为 JS/TS 插件，则声明 `"runtime": { "kind": "node", "entry": "index.mjs" }`，直接导出异步处理函数并接收 `RosoPluginContext` 对象。

### 3.2 `stdio` JSON-RPC 2.0 双向通信协议（多语言通用）

对于 `"kind": "stdio"` 插件，Daemon 按需拉起子进程（设置工作目录、超时时间与洁净环境变量，不泄露宿主全部 `process.env` 密钥），通过按行分隔（NDJSON）的 **JSON-RPC 2.0** 双向通信：

- **宿主 → 插件（请求执行）**：
  - `plugin.execute`：传入 `{ runId, commandId, scope, meetingIds, inputs, artifactDir }`。
- **插件 → 宿主（回调基座能力）**：
  - `roso.getMeetingSnapshots`：按 `meetingIds` 获取经权限裁剪的 `MeetingSnapshot[]`。
  - `roso.invokeLlm`：复用基座配置好的 **Magpie `group/workflow`** 生成文本或结构化 JSON（Python/Go 插件无需自己接 OpenAI SDK 或管 Key）。
  - `roso.reportProgress`：上报 `{ percent, message }`，宿主实时通过 WebSocket 推给前端进度条。
- **插件 → 宿主（返回结果）**：
  - 插件直接将生成的二进制产物（如 `deck.pptx`）写入宿主分配的受控 `artifactDir`，并在 `plugin.execute` 响应中返回声明式 `PluginResult[]`。

---

## 4. 最小权限分级与安全隔离

插件启停与权限授予均在 **Web 设置页 → 插件管理** 中可视化展示与控制（状态存入 `~/.roso/app.sqlite`）：

| 权限标识                                                                           | 授予能力                                                                                         | 安全边界                                                   |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `meta:read` / `context:read` / `transcript:read` / `workspace:read` / `notes:read` | 读取授权范围内单场或所选多场会议的对应数据                                                       | 未声明的字段在快照中恒为 `undefined`                       |
| `audio:read`                                                                       | 只读访问 `audio/*.wav` 文件路径                                                                  | 默认关闭，仅声学/语音类插件显式申请                        |
| `llm:invoke`                                                                       | 通过宿主 `LlmProvider` 调用大模型                                                                | 走基座统一配额与路由，插件进程永远拿不到明文 API Key       |
| `artifacts:write`                                                                  | 写入专属产物目录（单会 `meetings/<dir>/artifacts/<id>/`，跨会 `<Root>/artifacts/<id>/<runId>/`） | 严格校验相对路径，拒绝 `..` 越界与符号链接逃逸             |
| `note:suggest`                                                                     | 向会议编排队列建议一条修订 Note                                                                  | 经用户点击确认后才交由 AI 修改 Workspace，插件不可直接改库 |
| `network:external`                                                                 | 允许插件访问外部网络服务（如推送到飞书/Notion）                                                  | 默认关闭，需用户在设置页显式确认开启                       |

每次运行完成后，宿主将声明式结果清单写入对应 `artifactDir/result.json` 并登记到工作区 `.roso/roso.sqlite` 的 `plugin_runs` 表，确保历史记录与产物在页面刷新或索引重建后持久可查。

---

## 5. 声明式界面结果呈现协议（Basalt UI 渲染）

插件无需编写前端打包代码，只需返回以下标准 `PluginResult` 数组，由前端 `usePluginViewModel` 与统一 `@nocoo/basalt` 结果组件直接渲染在会议页或工作区抽屉中：

| 结果类型 (`kind`)     | 数据载荷                                                                           | 前端渲染形态（Basalt UI）                                                |
| --------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **`markdown`**        | `{ title, content }`                                                               | 在 `LayerCard` 内渲染 Markdown + Mermaid 图表（带一键复制）              |
| **`slides`**          | `{ title, slides: Array<{ index, title, bullets, speakerNotes?, diagramCode? }> }` | 幻灯片结构化翻页预览器：直接在界面浏览每一页标题、要点与演讲备注         |
| **`file`**            | `{ title, fileName, mimeType, sizeBytes, artifactRelPath }`                        | 文件产物卡片：展示类型与大小，提供「下载」与「在 Finder 中显示」快捷操作 |
| **`note-suggestion`** | `{ title, targetId, suggestedNote }`                                               | 修订建议卡片：用户点「交由 AI 修改」后即转入标准划选 Note 修订队列       |

---

## 6. 质量与测试覆盖

- **L1 Unit**：校验 `plugin.json` 清单与跨会议权限裁剪器、JSON-RPC 消息编解码与超时回收、`artifactDir` 路径防逃逸、`usePluginViewModel` 状态机。
- **L3 Integration**：在临时 Vault 中同时运行一个 `node` 插件与一个 `stdio` 子进程测试插件（基于 `MockLlmProvider`），验证单会议与跨多会议快照读取、产物落盘 `result.json` 与 WebSocket 进度流。
- **L4 E2E**：Desktop Chromium 冒烟覆盖从界面触发插件命令到渲染 `slides` / `file` 结果卡片的完整闭环。
