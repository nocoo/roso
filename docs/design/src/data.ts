export type Track = 'mic' | 'remote'

export interface Turn {
	id: string
	at: string
	track: Track
	speaker: string
	text: string
	translation?: string
}

export type Block =
	| { id: string; type: 'markdown'; content: string; revision: number }
	| {
			id: string
			type: 'list'
			style: 'bullet' | 'checklist'
			items: Array<{ text: string; checked?: boolean }>
			revision: number
	  }
	| { id: string; type: 'diagram'; caption: string; steps: string[]; revision: number }
	| { id: string; type: 'wireframe'; title: string; revision: number }

export interface TimelineNode {
	id: string
	time: string
	title: string
	blocks: Block[]
}

export interface ActionItem {
	id: string
	text: string
	owner?: string
	done: boolean
}

export interface Summary {
	overview: string
	decisions: string[]
	actions: ActionItem[]
}

export type Scene = '技术评审' | '1v1' | '周会' | '客户交流' | '医疗问诊' | '家庭讨论' | '讲座'

export interface Meeting {
	id: string
	day: string
	time: string
	title: string
	scene: Scene
	duration: string
	status: 'live' | 'completed'
	mode: '双轨' | '纯麦'
	languages: string
	artifacts: number
	snippet: string
	overview: string
	decisions: string[]
	parent?: string
}

export const liveMeeting = {
	id: 'm-1208-1400',
	title: 'Rosō 存储与配置架构评审',
	scene: '技术评审' as Scene,
	startedAt: '14:00',
	folder: 'meetings/2026-12-08_1400_arch-review',
	parent: '12-01 · Rosō 架构初审',
}

export const seedTurns: Turn[] = [
	{
		id: 'turn-001',
		at: '00:00:12',
		track: 'mic',
		speaker: '我',
		text: '今天先对齐存储选型，再看实时转录怎么接 MAI，最后过一下会后插件。',
	},
	{
		id: 'turn-002',
		at: '00:00:31',
		track: 'remote',
		speaker: '远端-1 · 张三',
		text: '配置到底放页面还是放 env？上次讨论没有结论。',
	},
	{
		id: 'turn-003',
		at: '00:00:52',
		track: 'mic',
		speaker: '我',
		text: 'env 只给默认值。页面上配置的东西都存进 ~/.roso/app.sqlite，权限 0600，不跟会议目录一起同步。',
	},
	{
		id: 'turn-004',
		at: '00:01:20',
		track: 'remote',
		speaker: '远端-2 · Lena',
		text: 'Then the meeting vault stays portable. Markdown files are the contract, SQLite is just the index.',
		translation: '这样会议目录可以随便搬走。Markdown 是契约，SQLite 只是索引。',
	},
	{
		id: 'turn-005',
		at: '00:01:46',
		track: 'remote',
		speaker: '远端-1 · 张三',
		text: '那 LLM 默认走 Magpy 的 group/workflow？周期整理和批注修订共用一个前缀吗？',
	},
	{
		id: 'turn-006',
		at: '00:02:10',
		track: 'mic',
		speaker: '我',
		text: '对，系统提示词和工具 Schema 保持字节级稳定，动态的纲要和新增转录放在尾部，这样能吃满前缀缓存。',
	},
	{
		id: 'turn-007',
		at: '00:02:44',
		track: 'remote',
		speaker: '远端-2 · Lena',
		text: 'What happens if someone closes the browser tab in the middle of a meeting?',
		translation: '如果有人在开会途中把浏览器标签页关了会怎样？',
	},
	{
		id: 'turn-008',
		at: '00:03:02',
		track: 'mic',
		speaker: '我',
		text: '录制由 Daemon 托管，关网页不断录。重新打开页面，通过 WS 订阅马上接回字幕和 Workspace。',
	},
]

export const streamingTurns: Turn[] = [
	{
		id: 'turn-009',
		at: '00:03:40',
		track: 'remote',
		speaker: '远端-1 · 张三',
		text: '耳机热插拔呢？会中摘下 AirPods 会不会断？',
	},
	{
		id: 'turn-010',
		at: '00:03:58',
		track: 'mic',
		speaker: '我',
		text: 'Helper 监听默认输入设备变化，自动重绑麦克风并重采样到 16k，WebSocket 不断开。',
	},
	{
		id: 'turn-011',
		at: '00:04:31',
		track: 'remote',
		speaker: '远端-2 · Lena',
		text: 'For the post-meeting plugins, can a Python script generate the PPTX directly?',
		translation: '会后插件这块，Python 脚本能直接生成 PPTX 吗？',
	},
	{
		id: 'turn-012',
		at: '00:04:52',
		track: 'mic',
		speaker: '我',
		text: '可以，走 stdio JSON-RPC。插件通过宿主拿快照、调模型，自己拿不到 API Key，产物写进受控的 artifacts 目录。',
	},
	{
		id: 'turn-013',
		at: '00:05:30',
		track: 'remote',
		speaker: '远端-1 · 张三',
		text: '跨会议也能跑吧？比如勾选这周五场会一起出周报。',
	},
	{
		id: 'turn-014',
		at: '00:05:47',
		track: 'mic',
		speaker: '我',
		text: '能，scope 是 workspace 的插件会收到 meetingIds，按权限裁剪后批量拉快照。',
	},
]

export const seedSummary: Summary = {
	overview:
		'设置与凭据存本机 app.sqlite，会议数据落用户目录；LLM 默认 Magpie group/workflow，STT 默认 MAI-Transcribe-2.5，录制由 Daemon 托管。',
	decisions: [
		'env 只作首次默认值，Web 设置页写入 ~/.roso/app.sqlite（0600）',
		'Markdown 是对外契约，roso.sqlite 负责索引与事务',
	],
	actions: [
		{ id: 'a1', text: '接入 MAI-Transcribe-2.5 双轨流式会话', owner: '我', done: false },
		{ id: 'a2', text: '设置页增加「测试连接」与密钥脱敏', owner: '张三', done: false },
		{ id: 'a3', text: '整理 Prefix Cache 稳定前缀规范', owner: 'Lena', done: true },
	],
}

export const seedNodes: TimelineNode[] = [
	{
		id: 'node-01',
		time: '14:00 – 14:02',
		title: '存储与配置决策',
		blocks: [
			{
				id: 'blk-01',
				type: 'markdown',
				revision: 2,
				content:
					'配置分两层：机器级设置与密钥进 ~/.roso/app.sqlite，会议内容进用户工作区。优先级为「页面保存 > 环境变量 > 内置默认」。',
			},
			{
				id: 'blk-02',
				type: 'list',
				style: 'bullet',
				revision: 1,
				items: [
					{ text: 'app.sqlite 权限 0600，不进入可同步的会议目录' },
					{ text: '工作区 roso.sqlite 存会议元数据、转录、Workspace 树与 FTS5 索引' },
					{ text: '每次结构化变更同步刷新 workspace.md / transcript.md' },
				],
			},
		],
	},
	{
		id: 'node-02',
		time: '14:02 – 14:04',
		title: '模型路由与录制保活',
		blocks: [
			{
				id: 'blk-03',
				type: 'diagram',
				revision: 1,
				caption: '会中数据流',
				steps: [
					'macOS Helper',
					'Daemon',
					'MAI-Transcribe-2.5',
					'Magpie group/workflow',
					'Workspace',
				],
			},
			{
				id: 'blk-04',
				type: 'list',
				style: 'checklist',
				revision: 1,
				items: [
					{ text: '稳定前缀：系统提示词 + Tool Schema 字节级不变', checked: true },
					{ text: '关网页不断录，重开后经 WS 恢复现场', checked: true },
					{ text: 'STT 抖动时用环形缓冲补发音频帧', checked: false },
				],
			},
		],
	},
]

export interface ScriptedPatch {
	label: string
	tool: string
	apply: (
		nodes: TimelineNode[],
		summary: Summary,
	) => { nodes: TimelineNode[]; summary: Summary; focus: string }
}

export const scriptedPatches: ScriptedPatch[] = [
	{
		label: '补充耳机热插拔策略',
		tool: 'add_block',
		apply: (nodes, summary) => {
			const block: Block = {
				id: 'blk-05',
				type: 'markdown',
				revision: 1,
				content:
					'Helper 监听 CoreAudio 默认输入变更，戴上或摘下耳机时自动重绑麦克风，经 LinearResampler 重采样到 16kHz，连接不中断。',
			}
			return {
				nodes: nodes.map((node) =>
					node.id === 'node-02' ? { ...node, blocks: [...node.blocks, block] } : node,
				),
				summary,
				focus: 'blk-05',
			}
		},
	},
	{
		label: '新议题：会后插件与 PPTX',
		tool: 'append_timeline_node',
		apply: (nodes, summary) => ({
			nodes: [
				...nodes,
				{
					id: 'node-03',
					time: '14:04 – 进行中',
					title: '会后插件与跨会议汇报',
					blocks: [
						{
							id: 'blk-06',
							type: 'list',
							style: 'bullet',
							revision: 1,
							items: [
								{ text: 'Python 插件经 stdio JSON-RPC 调用宿主，拿不到明文 API Key' },
								{ text: '产物写入受控 artifactDir，结果以 slides / file 卡片声明式渲染' },
							],
						},
						{ id: 'blk-07', type: 'wireframe', title: 'PPTX 结果预览', revision: 1 },
					],
				},
			],
			summary,
			focus: 'node-03',
		}),
	},
	{
		label: '更新总览与待办',
		tool: 'update_executive_summary',
		apply: (nodes, summary) => ({
			nodes,
			summary: {
				...summary,
				decisions: [...summary.decisions, '插件支持单会与跨会议两种作用域，产物统一落 artifacts/'],
				actions: [
					...summary.actions,
					{ id: 'a4', text: '实现 pptx-deck 插件的 slides 结果预览', owner: 'Lena', done: false },
				],
			},
			focus: 'summary',
		}),
	},
]

export const meetings: Meeting[] = [
	{
		id: 'm-1208-1400',
		day: '今天 · 12月8日 周二',
		time: '14:00',
		title: 'Rosō 存储与配置架构评审',
		scene: '技术评审',
		duration: '录制中',
		status: 'live',
		mode: '双轨',
		languages: '中 / EN',
		artifacts: 0,
		snippet: '配置分两层：机器级设置与密钥进 app.sqlite，会议内容进用户工作区。',
		overview: seedSummary.overview,
		decisions: seedSummary.decisions,
		parent: '12-01 · Rosō 架构初审',
	},
	{
		id: 'm-1208-1030',
		day: '今天 · 12月8日 周二',
		time: '10:30',
		title: '和 Lena 的 1v1',
		scene: '1v1',
		duration: '32 分钟',
		status: 'completed',
		mode: '双轨',
		languages: 'EN',
		artifacts: 1,
		snippet: '她希望下个季度主导插件生态，先从 PPTX 与周报两个官方插件开始。',
		overview: '讨论 Lena 下季度职责，确定先做两个官方插件并每两周同步一次进展。',
		decisions: ['Lena 负责插件宿主与官方插件', '双周 1v1 改为周四上午'],
	},
	{
		id: 'm-1207-2030',
		day: '昨天 · 12月7日 周一',
		time: '20:30',
		title: '家里装修预算讨论',
		scene: '家庭讨论',
		duration: '41 分钟',
		status: 'completed',
		mode: '纯麦',
		languages: '中',
		artifacts: 0,
		snippet: '厨房先不动，预算优先给儿童房和卫生间防水。',
		overview: '总预算控制在 18 万以内，厨房延后，儿童房与卫生间防水优先。',
		decisions: ['总预算 18 万', '厨房改造延后到明年'],
	},
	{
		id: 'm-1207-1500',
		day: '昨天 · 12月7日 周一',
		time: '15:00',
		title: 'Northwind 客户方案沟通',
		scene: '客户交流',
		duration: '52 分钟',
		status: 'completed',
		mode: '双轨',
		languages: 'EN / 中',
		artifacts: 2,
		snippet: 'They need on-prem transcription and want the summary in Chinese and English.',
		overview: '客户要求私有化转录与中英双语纪要，下周提交 PoC 方案与报价。',
		decisions: ['PoC 范围：私有化 STT + 双语纪要', '12月15日前提交报价'],
	},
	{
		id: 'm-1207-1000',
		day: '昨天 · 12月7日 周一',
		time: '10:00',
		title: '平台组周会 W50',
		scene: '周会',
		duration: '46 分钟',
		status: 'completed',
		mode: '双轨',
		languages: '中',
		artifacts: 1,
		snippet: '本周重点是 MAI 2.5 接入与设置页，发布节奏不变。',
		overview: '对齐 W50 目标：MAI 2.5 接入、设置页、插件宿主骨架，发布节奏不变。',
		decisions: ['W50 发布 0.2.0', 'CI 增加 L4 冒烟'],
	},
	{
		id: 'm-1205-0930',
		day: '12月5日 周六',
		time: '09:30',
		title: '体检复诊 · 李医生',
		scene: '医疗问诊',
		duration: '18 分钟',
		status: 'completed',
		mode: '纯麦',
		languages: '中',
		artifacts: 0,
		snippet: '血脂偏高，先调整饮食三个月再复查，不需要用药。',
		overview: '血脂轻度偏高，饮食调整三个月后复查，暂不用药。',
		decisions: ['3 月 5 日复查血脂', '每周运动 3 次'],
	},
	{
		id: 'm-1204-1900',
		day: '12月4日 周五',
		time: '19:00',
		title: 'Local-first 软件讲座',
		scene: '讲座',
		duration: '1 小时 12 分钟',
		status: 'completed',
		mode: '双轨',
		languages: 'EN',
		artifacts: 1,
		snippet: 'CRDTs are not required if you have a single writer.',
		overview: '单写者模型能绕开 CRDT 复杂度；本地优先的关键是数据格式开放。',
		decisions: ['参考讲座结论验证单写者 Workspace'],
	},
]

export const scenes: Scene[] = [
	'技术评审',
	'1v1',
	'周会',
	'客户交流',
	'医疗问诊',
	'家庭讨论',
	'讲座',
]

export const glossary = [
	'Magpie',
	'MAI-Transcribe-2.5',
	'Rosō',
	'ScreenCaptureKit',
	'Northwind',
	'group/workflow',
]

export interface PluginInfo {
	id: string
	name: string
	runtime: 'node' | 'stdio'
	command?: string
	scopes: Array<'meeting' | 'workspace'>
	hooks: string[]
	permissions: string[]
	enabled: boolean
	description: string
}

export const plugins: PluginInfo[] = [
	{
		id: 'pptx-deck',
		name: 'PPTX 演示文稿生成器',
		runtime: 'stdio',
		command: 'python3 main.py',
		scopes: ['meeting', 'workspace'],
		hooks: ['post:action', 'workspace:action'],
		permissions: ['meta:read', 'workspace:read', 'notes:read', 'llm:invoke', 'artifacts:write'],
		enabled: true,
		description: '基于单场或多场会议的结构化内容排版生成 .pptx',
	},
	{
		id: 'weekly-report',
		name: '跨会议周报',
		runtime: 'node',
		scopes: ['workspace'],
		hooks: ['workspace:action'],
		permissions: ['meta:read', 'notes:read', 'llm:invoke', 'artifacts:write'],
		enabled: true,
		description: '汇总所选会议的决策与待办，输出 Markdown 周报',
	},
	{
		id: 'term-cards',
		name: '实时术语卡片',
		runtime: 'node',
		scopes: ['meeting'],
		hooks: ['live:transcript-turn'],
		permissions: ['transcript:read', 'note:suggest'],
		enabled: true,
		description: '识别专有名词并建议沉淀到 glossary.md',
	},
	{
		id: 'calendar-prep',
		name: '日历会前准备',
		runtime: 'stdio',
		command: './calendar-prep',
		scopes: ['meeting'],
		hooks: ['pre:prepare'],
		permissions: ['meta:read', 'context:read', 'network:external'],
		enabled: false,
		description: '从日历拉取议程与参会人，写入 context.md',
	},
]

export const reviewMeeting = {
	id: 'm-1207-1500',
	title: 'Northwind 客户方案沟通',
	scene: '客户交流' as Scene,
	date: '12月7日 周一 15:00',
	durationSec: 52 * 60 + 14,
	chapters: [
		{ at: 0, label: '开场与背景' },
		{ at: 9 * 60, label: '私有化转录需求' },
		{ at: 24 * 60, label: '双语纪要' },
		{ at: 38 * 60, label: 'PoC 范围与报价' },
	],
	notes: {
		overview:
			'Northwind 需要在内网部署转录，纪要同时提供中文与英文。双方同意先做两周 PoC，Rosō 侧在 12 月 15 日前提交方案与报价。',
		decisions: [
			'PoC 范围限定为私有化 STT + 双语纪要，不含日历集成',
			'客户提供 20 小时脱敏会议音频用于评测',
			'报价按席位 + 私有化部署两部分拆分',
		],
		actions: [
			{ id: 'r1', text: '12月15日前提交 PoC 方案与报价', owner: '我', done: false },
			{ id: 'r2', text: '发送脱敏音频上传说明', owner: 'Jordan', done: true },
			{ id: 'r3', text: '确认内网 GPU 规格', owner: 'Jordan', done: false },
		],
		risks: ['客户内网无法访问 Azure，需要评估本地离线 STT', '双语纪要的术语一致性依赖 glossary.md'],
	},
	transcript: [
		{
			id: 'r-turn-031',
			at: '00:09:12',
			track: 'remote' as Track,
			speaker: '远端-1 · Jordan',
			text: 'Our legal team will not allow audio to leave the building.',
			translation: '我们的法务不允许音频离开公司。',
		},
		{
			id: 'r-turn-032',
			at: '00:09:30',
			track: 'mic' as Track,
			speaker: '我',
			text: '理解。STT 在 Rosō 里是可替换的 Provider，内网可以接本地离线模型。',
		},
		{
			id: 'r-turn-033',
			at: '00:10:05',
			track: 'remote' as Track,
			speaker: '远端-1 · Jordan',
			text: 'And the summary has to be bilingual, our board reads English.',
			translation: '纪要必须双语，我们董事会看英文。',
		},
		{
			id: 'r-turn-034',
			at: '00:10:21',
			track: 'mic' as Track,
			speaker: '我',
			text: '纪要会同时生成中英文，术语统一从 glossary.md 读取。',
		},
	],
}

export interface Slide {
	title: string
	bullets: string[]
	notes: string
}

export const deckSlides: Slide[] = [
	{
		title: 'Northwind 私有化转录 PoC',
		bullets: ['两周 PoC · 12 月 15 日提交方案', '私有化 STT + 中英双语纪要'],
		notes: '开场说明背景与目标，强调数据不出内网。',
	},
	{
		title: '客户诉求',
		bullets: ['音频不得离开公司网络', '董事会阅读英文纪要', '术语统一、可审计'],
		notes: '引用 Jordan 原话：legal team will not allow audio to leave the building。',
	},
	{
		title: '方案架构',
		bullets: [
			'macOS Helper 双轨采集',
			'本地 Daemon + 可替换 SttProvider',
			'双语纪要统一读取 glossary.md',
		],
		notes: '讲清 Provider 抽象，离线模型只需替换实现。',
	},
	{
		title: 'PoC 范围与里程碑',
		bullets: ['第 1 周：离线 STT 评测（20 小时脱敏音频）', '第 2 周：双语纪要与验收'],
		notes: '日历集成不在本期范围。',
	},
	{
		title: '下一步',
		bullets: ['确认内网 GPU 规格', '提交席位 + 部署报价'],
		notes: '收尾，约定下次同步时间。',
	},
]
