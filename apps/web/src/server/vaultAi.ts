import { formatPreMeetingBriefForAi } from '../shared/meetingBrief.ts'
import { matchPersonInDirectory, normalizePersonLookupKey } from '../shared/peopleMatch.ts'
import {
	type MeetingSummary,
	type PostMeetingNotes,
	type ReasoningEffort,
	SERIES_COLORS,
	type StatsRange,
	TAG_COLORS,
	type TagColor,
	type UiLocale,
	type VaultAiCitation,
	type VaultAiMessage,
	type VaultAiMode,
	type VaultAiScope,
	type VaultAiToolTrace,
	type WorkspaceDocument,
} from '../shared/types.ts'
import type { LlmProvider, LlmToolCall, LlmToolDefinition } from './providers.ts'
import type { LlmTokenUsage } from './usageStats.ts'
import type { WorkspaceVault } from './vault.ts'

export const DEFAULT_VAULT_AI_SCOPE: VaultAiScope = {
	range: 'all',
	scene: null,
	seriesId: null,
	tagIds: [],
	meetingIds: [],
}

export const VAULT_AI_TOOLS: readonly LlmToolDefinition[] = [
	{
		name: 'query_schedule',
		description:
			'Query meetings by calendar schedule and metadata (date/time window, status, attendance intent, attendee/person name or alias, series, or scene) without relying on full-text keywords. Use this whenever the user asks about today/tomorrow/this week/last week, upcoming meetings, meetings with a specific person, or a recurring series.',
		parameters: {
			type: 'object',
			properties: {
				from: {
					type: 'string',
					description:
						'Inclusive start date or ISO timestamp (e.g. "2026-12-18" or "2026-12-18T00:00:00+08:00"). Matches scheduledStartAt when present, else createdAt.',
				},
				to: {
					type: 'string',
					description:
						'Inclusive end date or ISO timestamp (e.g. "2026-12-20"). Plain YYYY-MM-DD dates include the entire local day.',
				},
				status: {
					type: 'string',
					enum: ['all', 'pre', 'live', 'paused', 'completed'],
					description:
						'Filter by meeting lifecycle status (default "all"; use "pre" for upcoming scheduled meetings).',
				},
				attendance: {
					type: 'string',
					enum: ['all', 'attending', 'tentative', 'declined'],
					description: 'Filter by user attendance intent (default "all").',
				},
				attendee: {
					type: 'string',
					description:
						'Filter by attendee/participant name, alias, or email (resolved against the People Directory, attendees, titles, and person entities).',
				},
				series: {
					type: 'string',
					description: 'Optional meeting series name substring filter (e.g. "EM Weekly", "1:1").',
				},
				tag: {
					type: 'string',
					description: 'Optional label/tag name filter (e.g. "One-One", "SOX", "Teams", "Scrum").',
				},
				scene: {
					type: 'string',
					description: 'Optional scene filter (e.g. "周会", "1:1", "技术评审").',
				},
				order: {
					type: 'string',
					enum: ['asc', 'desc'],
					description:
						'Sort order by schedule/meeting time (defaults to "asc" for upcoming or date-windowed queries, "desc" otherwise).',
				},
				limit: { type: 'number', description: 'Max meetings to return (1-30, default 20)' },
			},
		},
	},
	{
		name: 'search_meetings',
		description:
			'Full-text search across scoped meetings (titles, notes, workspace, transcripts, annotations). Returns ranked matches with meetingId, excerpt, and optional matchedTurn.',
		parameters: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Search keywords or phrase' },
				limit: { type: 'number', description: 'Max hits (1-15, default 8)' },
			},
			required: ['query'],
		},
	},
	{
		name: 'read_meeting_detail',
		description:
			'Read structured post-meeting notes (overview, decisions, actions, risks), pre-meeting context/attendees/agenda, workspace timeline highlights, entities, annotations, and optional transcript turns for one scoped meeting.',
		parameters: {
			type: 'object',
			properties: {
				meetingId: { type: 'string', description: 'Target meeting ID from scoped catalog' },
				includeTurns: { type: 'boolean', description: 'Include transcript turns (default false)' },
				turnKeyword: {
					type: 'string',
					description: 'Optional keyword to filter transcript turns with timestamps',
				},
			},
			required: ['meetingId'],
		},
	},
	{
		name: 'list_action_items',
		description:
			'Aggregate action items across all scoped meetings, optionally filtered by completion status or owner.',
		parameters: {
			type: 'object',
			properties: {
				status: {
					type: 'string',
					enum: ['open', 'done', 'all'],
					description: 'Filter by completion status (default open)',
				},
				owner: { type: 'string', description: 'Optional owner substring filter' },
				limit: { type: 'number', description: 'Max items (1-60, default 30)' },
			},
		},
	},
	{
		name: 'list_decisions_and_risks',
		description:
			'Aggregate recorded decisions and risks chronologically across scoped meetings, optionally filtered by keyword.',
		parameters: {
			type: 'object',
			properties: {
				keyword: { type: 'string', description: 'Optional keyword filter' },
				limit: { type: 'number', description: 'Max meetings to include (1-30, default 15)' },
			},
		},
	},
	{
		name: 'search_transcript_quotes',
		description:
			'Search verbatim transcript turns across scoped meetings (or one specific meetingId) to extract exact speaker quotes and timestamps.',
		parameters: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Phrase or keyword to locate in transcripts' },
				meetingId: { type: 'string', description: 'Optional single meetingId restriction' },
				limit: { type: 'number', description: 'Max quotes (1-20, default 10)' },
			},
			required: ['query'],
		},
	},
]

export const TAXONOMY_MANAGEMENT_TOOLS: readonly LlmToolDefinition[] = [
	{
		name: 'list_tags_and_series',
		description:
			'List all existing workspace labels/tags and meeting series with their IDs, colors, descriptions, and meeting counts. Always inspect before creating or reorganizing labels/series.',
		parameters: { type: 'object', properties: {} },
	},
	{
		name: 'manage_tag',
		description:
			'Create, rename/recolor, or delete a workspace label/tag (cross-cutting facets such as One-One, SOX, Teams, OPG, Scrum, AI Native).',
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['create', 'update', 'delete'] },
				tagId: {
					type: 'string',
					description: 'Target tag ID (required for update/delete unless name resolves it)',
				},
				name: {
					type: 'string',
					description: 'Tag name (for create, or new name for update, or lookup name for delete)',
				},
				color: { type: 'string', enum: [...TAG_COLORS] },
			},
			required: ['action'],
		},
	},
	{
		name: 'manage_series',
		description:
			'Create, update, delete, or merge a meeting series (concise recurring cadences such as "EM Weekly" or "Ronnie\'s One One"). Use action="merge" with seriesId (source) and targetSeriesId to eliminate duplicate/sprawling series.',
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['create', 'update', 'delete', 'merge'] },
				seriesId: {
					type: 'string',
					description: 'Target or source series ID (for update/delete/merge)',
				},
				targetSeriesId: {
					type: 'string',
					description: 'Destination series ID (required for action="merge")',
				},
				name: { type: 'string', description: 'Series name (for create or update)' },
				color: { type: 'string', enum: [...SERIES_COLORS] },
				description: { type: 'string', description: 'Short series description' },
			},
			required: ['action'],
		},
	},
	{
		name: 'update_meeting_taxonomy',
		description:
			'Assign or update series and labels/tags on one or multiple meetings (works for upcoming and completed meetings). Prefer concise recurring series + orthogonal labels instead of sprawling series.',
		parameters: {
			type: 'object',
			properties: {
				meetingIds: {
					type: 'array',
					items: { type: 'string' },
					description:
						'Target meeting IDs to update (omit in single-meeting Rosō AI chat to update the current meeting)',
				},
				seriesId: {
					type: ['string', 'null'],
					description: 'Explicit series ID, or null to clear the series',
				},
				seriesName: {
					type: ['string', 'null'],
					description: 'Series name to reuse or create (or null/"" to clear)',
				},
				setTagNames: {
					type: 'array',
					items: { type: 'string' },
					description:
						'Replace all tags on the meeting(s) with these label names (auto-creates missing labels)',
				},
				addTagNames: {
					type: 'array',
					items: { type: 'string' },
					description: 'Add these label names to existing tags (auto-creates missing labels)',
				},
				removeTagNames: {
					type: 'array',
					items: { type: 'string' },
					description: 'Remove these label names from the meeting(s)',
				},
			},
		},
	},
]

export const ALL_VAULT_AI_TOOLS: readonly LlmToolDefinition[] = [
	...VAULT_AI_TOOLS,
	...TAXONOMY_MANAGEMENT_TOOLS,
]

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

function pad2(n: number): string {
	return String(n).padStart(2, '0')
}

function formatLocalIsoDate(ms: number): string {
	const d = new Date(ms)
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function formatLocalHm(ms: number): string {
	const d = new Date(ms)
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function formatCurrentTimeLine(nowMs: number): string {
	const d = new Date(nowMs)
	const offsetMin = -d.getTimezoneOffset()
	const sign = offsetMin >= 0 ? '+' : '-'
	const absMin = Math.abs(offsetMin)
	const tz = `UTC${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`
	const day = WEEKDAY_NAMES[d.getDay()] ?? 'Sun'
	return `${formatLocalIsoDate(nowMs)} ${formatLocalHm(nowMs)} (${day}, ${tz})`
}

function effectiveMeetingMs(m: Pick<MeetingSummary, 'scheduledStartAt' | 'createdAt'>): number {
	const schedMs = m.scheduledStartAt ? Date.parse(m.scheduledStartAt) : Number.NaN
	if (Number.isFinite(schedMs)) return schedMs
	const createdMs = Date.parse(m.createdAt)
	return Number.isFinite(createdMs) ? createdMs : 0
}

function effectiveMeetingDate(m: Pick<MeetingSummary, 'scheduledStartAt' | 'createdAt'>): string {
	const ms = effectiveMeetingMs(m)
	return ms > 0 ? formatLocalIsoDate(ms) : m.createdAt.slice(0, 10)
}

function formatLocalScheduleWindow(
	m: Pick<MeetingSummary, 'scheduledStartAt' | 'scheduledEndAt'>,
): string | undefined {
	if (!m.scheduledStartAt) return undefined
	const startMs = Date.parse(m.scheduledStartAt)
	if (!Number.isFinite(startMs)) return undefined
	const datePart = formatLocalIsoDate(startMs)
	const startHm = formatLocalHm(startMs)
	if (!m.scheduledEndAt) return `${datePart} ${startHm}`
	const endMs = Date.parse(m.scheduledEndAt)
	if (!Number.isFinite(endMs) || endMs <= startMs) return `${datePart} ${startHm}`
	const endDate = formatLocalIsoDate(endMs)
	return endDate === datePart
		? `${datePart} ${startHm}-${formatLocalHm(endMs)}`
		: `${datePart} ${startHm} ~ ${endDate} ${formatLocalHm(endMs)}`
}

export function parseScheduleBound(raw: unknown, bound: 'from' | 'to'): number | null {
	if (typeof raw !== 'string') return null
	const trimmed = raw.trim()
	if (!trimmed) return null
	const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/)
	if (dateOnly) {
		const year = Number(dateOnly[1])
		const month = Number(dateOnly[2])
		const day = Number(dateOnly[3])
		const d =
			bound === 'from'
				? new Date(year, month - 1, day, 0, 0, 0, 0)
				: new Date(year, month - 1, day, 23, 59, 59, 999)
		return Number.isFinite(d.getTime()) ? d.getTime() : null
	}
	const parsed = Date.parse(trimmed)
	return Number.isFinite(parsed) ? parsed : null
}

function rangeCutoffMs(range: StatsRange, nowMs: number): number | null {
	const dayMs = 24 * 60 * 60 * 1000
	switch (range) {
		case '7d':
			return nowMs - 7 * dayMs
		case '30d':
			return nowMs - 30 * dayMs
		case '90d':
			return nowMs - 90 * dayMs
		default:
			return null
	}
}

export function filterMeetingsByVaultAiScope(
	meetings: readonly MeetingSummary[],
	scope: VaultAiScope,
	nowMs = Date.now(),
): MeetingSummary[] {
	const idSet = scope.meetingIds.length > 0 ? new Set(scope.meetingIds) : null
	const cutoff = rangeCutoffMs(scope.range, nowMs)
	const tagSet = scope.tagIds.length > 0 ? new Set(scope.tagIds) : null
	return meetings.filter((m) => {
		if (idSet && !idSet.has(m.id)) return false
		if (cutoff !== null) {
			const effectiveMs = effectiveMeetingMs(m)
			if (effectiveMs > 0 && effectiveMs < cutoff) return false
		}
		if (scope.scene && m.scene !== scope.scene) return false
		if (scope.seriesId && m.seriesId !== scope.seriesId) return false
		if (tagSet && !m.tagIds.some((tid) => tagSet.has(tid))) return false
		return true
	})
}

export function deriveVaultAiThreadTitle(question: string, locale: UiLocale = 'zh'): string {
	const cleaned = question
		.replace(/[`*_#>[\]()]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
	if (!cleaned) {
		return locale === 'en' ? 'New Vault AI Chat' : '新知识库对话'
	}
	return cleaned.length > 38 ? `${cleaned.slice(0, 38)}…` : cleaned
}

export function buildVaultAiSystemPrompt(
	mode: VaultAiMode,
	locale: UiLocale,
	glossary: readonly string[],
): string {
	const modeGuide =
		locale === 'en'
			? {
					qa: 'Mode: Cross-Meeting Synthesis Q&A. Give a direct, well-structured answer grounded across relevant meetings.',
					compare:
						'Mode: Cross-Meeting Comparison. Compare viewpoints, decisions, metrics, or plans across meetings using a clear Markdown comparison table plus key deltas.',
					actions:
						'Mode: Decision & Action Tracker. Audit open/completed actions, owners, blockers, and binding decisions across meetings using a Markdown table grouped by priority or status.',
					timeline:
						'Mode: Topic & Risk Evolution Timeline. Trace chronologically how topics, architecture choices, commitments, or risks evolved across meetings with dated milestones.',
				}[mode]
			: {
					qa: '分析模式：跨会议综合问答。结合多场会议给出结构清晰、直击结论的综合回答。',
					compare:
						'分析模式：跨会对比分析。使用 Markdown 对比表格清晰列出不同会议在方案、立场、指标或决策上的异同与变化。',
					actions:
						'分析模式：待办与决议追踪。汇总跨会议未完成/已完成行动项、负责人、阻塞点与关键决议，优先用 Markdown 表格呈现。',
					timeline:
						'分析模式：议题演进脉络。按时间先后梳理核心议题、方案变更、风险演化与阶段性里程碑。',
				}[mode]

	const glossaryBlock =
		glossary.length > 0 ? `\nCanonical Glossary Terms: ${glossary.slice(0, 40).join(', ')}` : ''

	if (locale === 'en') {
		return [
			'VAULT_AI_AGENT: You are Rosō Vault AI, an agentic cross-meeting knowledge & schedule analyst.',
			modeGuide,
			'Rules:',
			'1. Use the provided tools actively—do NOT rely only on keyword search! Call `query_schedule` to locate meetings by date/time window (today, tomorrow, this week, last week), upcoming/completed status, attendance intent, attendee/person name (resolved against the People Directory), series, tag/label, or scene; then call `read_meeting_detail` for full pre-meeting briefs, notes, or transcripts. Combine with `search_meetings`, `list_action_items`, `list_decisions_and_risks`, and `search_transcript_quotes` when needed.',
			'2. Taxonomy management: When the user asks to organize, tag, classify, rename, clean up, or merge labels/tags or meeting series, inspect via `list_tags_and_series` and execute cleanly via `manage_tag`, `manage_series`, and `update_meeting_taxonomy`. Always pair concise recurring Series (e.g. "EM Weekly", "Ronnie\'s One One") with cross-cutting Labels/Tags (e.g. "SOX", "Teams", "One-One", "Scrum") instead of letting series sprawl.',
			'3. Use CURRENT_TIME as ground truth for relative dates ("today", "tomorrow", "this week", "yesterday", "last Friday"). Explicitly cite meeting titles, dates (YYYY-MM-DD), and schedule times when relevant, and include speaker + timestamp (MM:SS) when quoting transcripts.',
			'4. Never fabricate decisions, owners, dates, attendance, or quotes. Distinguish clearly between upcoming scheduled meetings (status: pre, pre-meeting brief/agenda) and completed meetings (recorded notes/transcript). If information is missing, state that clearly.',
			'5. Respond in clean Markdown in English, concise and scannable (headings, bullets, tables where helpful).',
			glossaryBlock,
		]
			.filter(Boolean)
			.join('\n')
	}

	return [
		'VAULT_AI_AGENT：你是 Rosō 跨会议知识库与日程 AI 分析师，擅长结合日历日程、参会人、系列与会议内容进行检索、归纳、对比与证据追溯。',
		modeGuide,
		'工作准则：',
		'1. 不要只依赖关键词检索！当用户按日期/相对时间（今天、明天、本周、上周等）、待开日程/已完成状态、参会意向、参会人/人物、标签或会议系列提问时，优先调用 `query_schedule` 精准定位会议，再结合 `read_meeting_detail` 读取会前资料/纪要/逐字稿，并按需配合 `search_meetings`、`list_action_items`、`list_decisions_and_risks`、`search_transcript_quotes` 查证细节。',
		"2. 标签与系列管理：当用户要求整理、归类、重命名、合并或打标会议系列与标签时，先调用 `list_tags_and_series` 查看现状，再用 `manage_tag`、`manage_series`、`update_meeting_taxonomy` 执行修改。坚持「精简固定的周期系列（如 EM Weekly、Ronnie's One One）+ 横切多维标签（如 One-One、SOX、Teams、Scrum）」原则，避免系列无序膨胀。",
		'3. 以 CURRENT_TIME 为基准换算相对日期。所有结论必须有据可查：明确标注来源会议标题与日期（YYYY-MM-DD，待开会议注明日程时段），引用原话时附带发言人与时间戳（MM:SS）。',
		'4. 严禁编造不存在的结论、日程、负责人或数据；清晰区分待开会议的会前议程/背景与已结束会议的实际讨论结论；如无相关记录，如实说明信息缺口。',
		'5. 使用简洁专业的中文 Markdown 输出（善用小标题、要点列表、对比/追踪表格），直奔结论。',
		glossaryBlock,
	]
		.filter(Boolean)
		.join('\n')
}

function summarizeMeetingDigest(
	summary: MeetingSummary,
	doc?: { notes: PostMeetingNotes; workspace: WorkspaceDocument },
): string {
	const date = effectiveMeetingDate(summary)
	const localWindow = formatLocalScheduleWindow(summary)
	const overview =
		doc?.notes.overview || summary.overview || summary.agenda || summary.snippet || '暂无摘要'
	const decisions = (doc?.notes.decisions.length ? doc.notes.decisions : summary.decisions)
		.slice(0, 6)
		.join('；')
	const openActions = (doc?.notes.actions ?? [])
		.filter((a) => !a.done)
		.slice(0, 6)
		.map((a) => `${a.text}${a.owner ? `(${a.owner})` : ''}`)
		.join('；')
	const risks = (doc?.notes.risks ?? []).slice(0, 4).join('；')
	const entities = (doc?.workspace.entities ?? [])
		.slice(0, 8)
		.map((e) => `${e.name}${e.relation ? `:${e.relation}` : ''}`)
		.join('、')
	const attendees = (summary.attendees ?? [])
		.slice(0, 10)
		.map((a) => `${a.name}${a.title ? `(${a.title})` : ''}`)
		.join('、')
	const statusTag =
		summary.status === 'pre'
			? `待开${summary.attendance && summary.attendance !== 'attending' ? `/${summary.attendance}` : ''}`
			: summary.status === 'live' || summary.status === 'paused'
				? '进行中'
				: ''
	return [
		`### [${summary.id}] ${summary.title} (${localWindow ?? date} · ${summary.scene}${statusTag ? ` · ${statusTag}` : ''}${summary.seriesName ? ` · ${summary.seriesName}` : ''})`,
		attendees ? `参会人: ${attendees}` : '',
		summary.agenda && summary.agenda !== overview ? `议程: ${summary.agenda.slice(0, 180)}` : '',
		`摘要: ${overview}`,
		decisions ? `决议: ${decisions}` : '',
		openActions ? `待办: ${openActions}` : '',
		risks ? `风险: ${risks}` : '',
		entities ? `实体: ${entities}` : '',
	]
		.filter(Boolean)
		.join('\n')
}

function selectCatalogMeetings(
	scopedMeetings: readonly MeetingSummary[],
	nowMs: number,
	maxTotal = 50,
): MeetingSummary[] {
	if (scopedMeetings.length <= maxTotal) return [...scopedMeetings]
	const dayMs = 24 * 60 * 60 * 1000
	const upcoming = scopedMeetings
		.filter((m) => {
			if (m.status === 'live' || m.status === 'paused') return true
			if (m.status !== 'pre') return false
			const ms = effectiveMeetingMs(m)
			return ms >= nowMs - dayMs && ms <= nowMs + 14 * dayMs
		})
		.sort((a, b) => effectiveMeetingMs(a) - effectiveMeetingMs(b))
		.slice(0, 18)
	const pickedIds = new Set(upcoming.map((m) => m.id))
	const rest = [...scopedMeetings]
		.filter((m) => !pickedIds.has(m.id))
		.sort((a, b) => effectiveMeetingMs(b) - effectiveMeetingMs(a))
		.slice(0, Math.max(0, maxTotal - upcoming.length))
	return [...upcoming, ...rest]
}

export function buildVaultAiUserPrompt(options: {
	vault: WorkspaceVault
	scopedMeetings: readonly MeetingSummary[]
	tagNameById: ReadonlyMap<string, string>
	mode: VaultAiMode
	scope: VaultAiScope
	history: readonly VaultAiMessage[]
	question: string
	nowMs?: number
}): string {
	const {
		vault,
		scopedMeetings,
		tagNameById,
		mode,
		scope,
		history,
		question,
		nowMs = Date.now(),
	} = options

	const catalogMeetings = selectCatalogMeetings(scopedMeetings, nowMs, 50)
	const catalogLines = catalogMeetings.map((m) => {
		const date = effectiveMeetingDate(m)
		const localWindow = formatLocalScheduleWindow(m)
		const timePart = localWindow ? localWindow.slice(date.length).trim() : ''
		const tagLabels = m.tagIds
			.map((id) => tagNameById.get(id))
			.filter(Boolean)
			.join(',')
		const attendeeLabels = (m.attendees ?? [])
			.slice(0, 4)
			.map((a) => a.name)
			.filter(Boolean)
			.join(',')
		const brief = (m.overview || m.agenda || m.snippet || '').replace(/\s+/g, ' ').slice(0, 100)
		return `- [${m.id}] ${date} | ${m.scene} | ${m.title}${timePart ? ` | ${timePart}` : ''} | status:${m.status}${m.attendance && m.attendance !== 'attending' ? `(${m.attendance})` : ''}${m.seriesName ? ` | series:${m.seriesName}` : ''}${attendeeLabels ? ` | attendees:${attendeeLabels}` : ''}${tagLabels ? ` | tags:${tagLabels}` : ''} | decisions:${m.decisions.length} | ${brief}`
	})

	// Pre-load concise digests for small scopes or top keyword hits so simple queries resolve rapidly
	const scopedIdSet = new Set(scopedMeetings.map((m) => m.id))
	const preloadedIds: string[] = []
	if (scopedMeetings.length <= 6) {
		for (const m of scopedMeetings) preloadedIds.push(m.id)
	} else {
		const searchHits = vault
			.searchVault(question, { scope: 'all', limit: 12 })
			.filter((h) => scopedIdSet.has(h.meeting.id))
		for (const hit of searchHits.slice(0, 4)) {
			preloadedIds.push(hit.meeting.id)
		}
		if (preloadedIds.length < 3) {
			for (const m of catalogMeetings) {
				if (preloadedIds.length >= 4) break
				if (!preloadedIds.includes(m.id)) preloadedIds.push(m.id)
			}
		}
	}
	const meetingById = new Map(scopedMeetings.map((m) => [m.id, m]))
	const preloadedDocs = vault.getMeetingDocumentsByIds(preloadedIds)
	const preloadedDigests = preloadedIds
		.map((id) => meetingById.get(id))
		.filter((m): m is MeetingSummary => Boolean(m))
		.map((m) => summarizeMeetingDigest(m, preloadedDocs.get(m.id)))

	const recentHistory = history.slice(-8).map((msg) => {
		const content = msg.content.length > 1200 ? `${msg.content.slice(0, 1200)}…` : msg.content
		return `${msg.role === 'user' ? 'User' : 'Assistant'}: ${content}`
	})

	const upcomingCount = scopedMeetings.filter((m) => m.status === 'pre').length

	return [
		`CURRENT_TIME: ${formatCurrentTimeLine(nowMs)}`,
		`MODE: ${mode}`,
		`SCOPED_MEETINGS_COUNT: ${scopedMeetings.length} (upcoming_pre=${upcomingCount})`,
		`ACTIVE_SCOPE: ${JSON.stringify(scope)}`,
		'',
		`SCOPED_CATALOG (${catalogLines.length}/${scopedMeetings.length}):`,
		catalogLines.join('\n') || '(none)',
		'',
		preloadedDigests.length > 0 ? `PRELOADED_DIGESTS:\n${preloadedDigests.join('\n\n')}` : '',
		recentHistory.length > 0 ? `\nCONVERSATION_HISTORY:\n${recentHistory.join('\n\n')}` : '',
		'',
		`CURRENT_QUESTION:\n${question}`,
	]
		.filter((part) => part !== '')
		.join('\n')
}

function recordCitation(
	map: Map<string, VaultAiCitation>,
	meeting: MeetingSummary,
	extra?: { excerpt?: string; turnAt?: string; turnStartSec?: number },
): void {
	const existing = map.get(meeting.id)
	if (!existing) {
		map.set(meeting.id, {
			meetingId: meeting.id,
			title: meeting.title,
			scene: meeting.scene,
			createdAt: meeting.createdAt,
			...(extra?.excerpt ? { excerpt: extra.excerpt.slice(0, 180) } : {}),
			...(extra?.turnAt ? { turnAt: extra.turnAt } : {}),
			...(typeof extra?.turnStartSec === 'number' ? { turnStartSec: extra.turnStartSec } : {}),
		})
		return
	}
	// Upgrade citation with transcript jump info if newly discovered
	if (!existing.turnAt && extra?.turnAt) {
		existing.turnAt = extra.turnAt
		if (typeof extra.turnStartSec === 'number') existing.turnStartSec = extra.turnStartSec
	}
	if (!existing.excerpt && extra?.excerpt) {
		existing.excerpt = extra.excerpt.slice(0, 180)
	}
}

export interface TaxonomyChangeSignal {
	tagsChanged?: boolean
	seriesChanged?: boolean
	updatedMeetingIds?: string[]
}

export function executeTaxonomyTool(options: {
	vault: WorkspaceVault
	call: LlmToolCall
	locale: UiLocale
	allowedMeetingIds?: ReadonlySet<string>
	defaultMeetingId?: string
	citations?: Map<string, VaultAiCitation>
	toolTrace?: VaultAiToolTrace[]
	onTaxonomyChanged?: (signal: TaxonomyChangeSignal) => void
}): { handled: true; result: unknown } | { handled: false } {
	const {
		vault,
		call,
		locale,
		allowedMeetingIds,
		defaultMeetingId,
		citations,
		toolTrace,
		onTaxonomyChanged,
	} = options
	const args = call.arguments ?? {}

	if (call.name === 'list_tags_and_series') {
		const tags = vault.listTagsWithCounts()
		const series = vault.listSeriesWithCounts()
		toolTrace?.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Listed ${tags.length} tag(s) and ${series.length} series`
					: `查看标签（${tags.length} 个）与会议系列（${series.length} 个）`,
		})
		return {
			handled: true,
			result: {
				tags: tags.map((t) => ({
					id: t.id,
					name: t.name,
					color: t.color,
					meetingCount: t.meetingCount,
				})),
				series: series.map((s) => ({
					id: s.id,
					name: s.name,
					color: s.color,
					description: s.description,
					meetingCount: s.meetingCount,
				})),
			},
		}
	}

	if (call.name === 'manage_tag') {
		const action = String(args.action ?? '').trim()
		const rawTagId = typeof args.tagId === 'string' ? args.tagId.trim() : ''
		const rawName = typeof args.name === 'string' ? args.name.trim() : ''
		const rawColor =
			typeof args.color === 'string' && TAG_COLORS.includes(args.color as TagColor)
				? (args.color as TagColor)
				: undefined
		const findTagByName = (name: string) =>
			vault.listTags().find((t) => t.name.toLowerCase() === name.toLowerCase())

		if (action === 'create') {
			if (!rawName) return { handled: true, result: { ok: false, error: 'TAG_NAME_REQUIRED' } }
			const tag = vault.createTag({ name: rawName, ...(rawColor ? { color: rawColor } : {}) })
			onTaxonomyChanged?.({ tagsChanged: true })
			toolTrace?.push({
				name: call.name,
				summary:
					locale === 'en' ? `Created/reused tag "${tag.name}"` : `创建/复用标签「${tag.name}」`,
			})
			return { handled: true, result: { ok: true, tag } }
		}
		if (action === 'update') {
			const targetId = rawTagId || (rawName ? (findTagByName(rawName)?.id ?? '') : '')
			if (!targetId) return { handled: true, result: { ok: false, error: 'TAG_NOT_FOUND' } }
			const updated = vault.updateTag(targetId, {
				...(rawName && rawTagId ? { name: rawName } : {}),
				...(rawColor ? { color: rawColor } : {}),
			})
			if (!updated) return { handled: true, result: { ok: false, error: 'TAG_NOT_FOUND' } }
			onTaxonomyChanged?.({ tagsChanged: true })
			toolTrace?.push({
				name: call.name,
				summary: locale === 'en' ? `Updated tag "${updated.name}"` : `更新标签「${updated.name}」`,
			})
			return { handled: true, result: { ok: true, tag: updated } }
		}
		if (action === 'delete') {
			const targetId = rawTagId || (rawName ? (findTagByName(rawName)?.id ?? '') : '')
			if (!targetId) return { handled: true, result: { ok: false, error: 'TAG_NOT_FOUND' } }
			const deleted = vault.deleteTag(targetId)
			if (deleted) onTaxonomyChanged?.({ tagsChanged: true })
			toolTrace?.push({
				name: call.name,
				summary: locale === 'en' ? `Deleted tag ${targetId}` : `删除标签 ${rawName || targetId}`,
			})
			return { handled: true, result: { ok: deleted, tagId: targetId } }
		}
		return { handled: true, result: { ok: false, error: `INVALID_ACTION:${action}` } }
	}

	if (call.name === 'manage_series') {
		const action = String(args.action ?? '').trim()
		const rawSeriesId = typeof args.seriesId === 'string' ? args.seriesId.trim() : ''
		const rawTargetId = typeof args.targetSeriesId === 'string' ? args.targetSeriesId.trim() : ''
		const rawName = typeof args.name === 'string' ? args.name.trim() : ''
		const rawColor =
			typeof args.color === 'string' && SERIES_COLORS.includes(args.color as TagColor)
				? (args.color as TagColor)
				: undefined
		const rawDesc = typeof args.description === 'string' ? args.description : undefined
		const resolveSeriesId = (idOrName: string) => {
			if (!idOrName) return ''
			const all = vault.listSeries()
			return (
				all.find((s) => s.id === idOrName)?.id ??
				all.find((s) => s.name.toLowerCase() === idOrName.toLowerCase())?.id ??
				''
			)
		}

		if (action === 'create') {
			if (!rawName) return { handled: true, result: { ok: false, error: 'SERIES_NAME_REQUIRED' } }
			const series = vault.createSeries({
				name: rawName,
				...(rawColor ? { color: rawColor } : {}),
				...(rawDesc !== undefined ? { description: rawDesc } : {}),
			})
			onTaxonomyChanged?.({ seriesChanged: true })
			toolTrace?.push({
				name: call.name,
				summary:
					locale === 'en'
						? `Created/reused series "${series.name}"`
						: `创建/复用系列「${series.name}」`,
			})
			return { handled: true, result: { ok: true, series } }
		}
		if (action === 'update') {
			const sid = resolveSeriesId(rawSeriesId)
			if (!sid) return { handled: true, result: { ok: false, error: 'SERIES_NOT_FOUND' } }
			const updated = vault.updateSeries(sid, {
				...(rawName ? { name: rawName } : {}),
				...(rawColor ? { color: rawColor } : {}),
				...(rawDesc !== undefined ? { description: rawDesc } : {}),
			})
			if (!updated) return { handled: true, result: { ok: false, error: 'SERIES_NOT_FOUND' } }
			onTaxonomyChanged?.({ seriesChanged: true })
			toolTrace?.push({
				name: call.name,
				summary:
					locale === 'en' ? `Updated series "${updated.name}"` : `更新系列「${updated.name}」`,
			})
			return { handled: true, result: { ok: true, series: updated } }
		}
		if (action === 'delete') {
			const sid = resolveSeriesId(rawSeriesId || rawName)
			if (!sid) return { handled: true, result: { ok: false, error: 'SERIES_NOT_FOUND' } }
			const affected = vault
				.listMeetings({ limit: 1000 })
				.filter((m) => m.seriesId === sid)
				.map((m) => m.id)
			const deleted = vault.deleteSeries(sid)
			if (deleted) {
				onTaxonomyChanged?.({ seriesChanged: true, updatedMeetingIds: affected })
			}
			toolTrace?.push({
				name: call.name,
				summary: locale === 'en' ? `Deleted series ${sid}` : `删除系列 ${rawName || sid}`,
			})
			return { handled: true, result: { ok: deleted, seriesId: sid } }
		}
		if (action === 'merge') {
			const srcId = resolveSeriesId(rawSeriesId)
			const dstId = resolveSeriesId(rawTargetId)
			if (!srcId || !dstId) {
				return { handled: true, result: { ok: false, error: 'SERIES_NOT_FOUND' } }
			}
			const merged = vault.mergeSeries(srcId, dstId)
			onTaxonomyChanged?.({ seriesChanged: true, updatedMeetingIds: merged.movedMeetingIds })
			toolTrace?.push({
				name: call.name,
				summary:
					locale === 'en'
						? `Merged series into "${merged.target.name}" (${merged.movedMeetingIds.length} meetings)`
						: `合并系列至「${merged.target.name}」（迁移 ${merged.movedMeetingIds.length} 场会议）`,
			})
			return {
				handled: true,
				result: {
					ok: true,
					target: merged.target,
					movedCount: merged.movedMeetingIds.length,
					movedMeetingIds: merged.movedMeetingIds,
				},
			}
		}
		return { handled: true, result: { ok: false, error: `INVALID_ACTION:${action}` } }
	}

	if (call.name === 'update_meeting_taxonomy') {
		const rawIds = Array.isArray(args.meetingIds)
			? args.meetingIds.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
			: typeof args.meetingId === 'string' && args.meetingId.trim()
				? [args.meetingId.trim()]
				: defaultMeetingId
					? [defaultMeetingId]
					: []
		if (rawIds.length === 0) {
			return { handled: true, result: { ok: false, error: 'MEETING_IDS_REQUIRED' } }
		}

		const prevTagCount = vault.listTags().length
		const prevSeriesCount = vault.listSeries().length

		const setTagNames = Array.isArray(args.setTagNames)
			? args.setTagNames.filter((v): v is string => typeof v === 'string')
			: undefined
		const addTagNames = Array.isArray(args.addTagNames)
			? args.addTagNames.filter((v): v is string => typeof v === 'string')
			: undefined
		const removeTagNames = Array.isArray(args.removeTagNames)
			? args.removeTagNames.filter((v): v is string => typeof v === 'string')
			: undefined

		let resolvedSeriesId: string | null | undefined
		if (args.seriesId === null || args.seriesName === null || args.seriesName === '') {
			resolvedSeriesId = null
		} else if (typeof args.seriesId === 'string' && args.seriesId.trim()) {
			resolvedSeriesId = args.seriesId.trim()
		} else if (typeof args.seriesName === 'string' && args.seriesName.trim()) {
			resolvedSeriesId = vault.createSeries(args.seriesName.trim()).id
		}

		const setIds = setTagNames !== undefined ? vault.resolveOrCreateTagIds(setTagNames) : undefined
		const addIds = addTagNames?.length ? vault.resolveOrCreateTagIds(addTagNames) : []
		const removeSet = new Set(
			(removeTagNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean),
		)

		const updatedMeetings: Array<{
			meetingId: string
			title: string
			seriesName: string
			tags: string[]
		}> = []
		const skippedIds: string[] = []
		const tagListNow = vault.listTags()
		const tagById = new Map(tagListNow.map((t) => [t.id, t]))

		for (const mid of [...new Set(rawIds)].slice(0, 40)) {
			if (allowedMeetingIds && !allowedMeetingIds.has(mid)) {
				skippedIds.push(mid)
				continue
			}
			const summary = vault.getMeetingSummary(mid)
			if (!summary) {
				skippedIds.push(mid)
				continue
			}

			let nextTagIds: string[] | undefined
			if (setIds !== undefined) {
				nextTagIds = [...setIds]
			} else if (addIds.length > 0 || removeSet.size > 0) {
				const kept = summary.tagIds.filter((tid) => {
					const t = tagById.get(tid)
					return !removeSet.has(tid.toLowerCase()) && (!t || !removeSet.has(t.name.toLowerCase()))
				})
				nextTagIds = [...new Set([...kept, ...addIds])]
			}

			const patchRes = vault.updateMeetingOpenMeta(mid, {
				...(resolvedSeriesId !== undefined ? { seriesId: resolvedSeriesId } : {}),
				...(nextTagIds !== undefined ? { tagIds: nextTagIds } : {}),
			})
			const after = vault.getMeetingSummary(mid) ?? patchRes.meeting
			const freshTags = new Map(vault.listTags().map((t) => [t.id, t.name]))
			updatedMeetings.push({
				meetingId: after.id,
				title: after.title,
				seriesName: after.seriesName ?? '',
				tags: after.tagIds.map((tid) => freshTags.get(tid) ?? tid),
			})
			if (citations) {
				recordCitation(citations, after, {
					excerpt: after.overview || after.agenda || after.snippet,
				})
			}
		}

		const tagsChanged = vault.listTags().length !== prevTagCount
		const seriesChanged = vault.listSeries().length !== prevSeriesCount
		const updatedIds = updatedMeetings.map((u) => u.meetingId)
		if (tagsChanged || seriesChanged || updatedIds.length > 0) {
			onTaxonomyChanged?.({
				tagsChanged,
				seriesChanged,
				updatedMeetingIds: updatedIds,
			})
		}

		toolTrace?.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Updated tags/series on ${updatedMeetings.length} meeting(s)`
					: `已更新 ${updatedMeetings.length} 场会议的标签与系列`,
		})

		return {
			handled: true,
			result: {
				ok: true,
				updatedCount: updatedMeetings.length,
				updated: updatedMeetings,
				...(skippedIds.length > 0 ? { skippedIds } : {}),
			},
		}
	}

	return { handled: false }
}

export function executeVaultAiTool(options: {
	vault: WorkspaceVault
	scopedMeetings: readonly MeetingSummary[]
	call: LlmToolCall
	citations: Map<string, VaultAiCitation>
	toolTrace: VaultAiToolTrace[]
	locale: UiLocale
	onTaxonomyChanged?: (signal: TaxonomyChangeSignal) => void
}): unknown {
	const { vault, scopedMeetings, call, citations, toolTrace, locale, onTaxonomyChanged } = options
	const scopedById = new Map(scopedMeetings.map((m) => [m.id, m]))
	const args = call.arguments ?? {}

	const taxonomyHandled = executeTaxonomyTool({
		vault,
		call,
		locale,
		allowedMeetingIds: new Set(scopedMeetings.map((m) => m.id)),
		citations,
		toolTrace,
		onTaxonomyChanged,
	})
	if (taxonomyHandled.handled) {
		return taxonomyHandled.result
	}

	if (call.name === 'query_schedule') {
		const fromMs = parseScheduleBound(args.from, 'from')
		const toMs = parseScheduleBound(args.to, 'to')
		const statusFilter =
			args.status === 'pre' ||
			args.status === 'live' ||
			args.status === 'paused' ||
			args.status === 'completed'
				? args.status
				: 'all'
		const attendanceFilter =
			args.attendance === 'attending' ||
			args.attendance === 'tentative' ||
			args.attendance === 'declined'
				? args.attendance
				: 'all'
		const attendeeQuery = String(args.attendee ?? '').trim()
		const seriesFilter = String(args.series ?? '')
			.trim()
			.toLowerCase()
		const tagFilter = String(args.tag ?? '')
			.trim()
			.toLowerCase()
		const sceneFilter = String(args.scene ?? '')
			.trim()
			.toLowerCase()
		const tagNameById = new Map(vault.listTags().map((t) => [t.id, t.name]))
		const limit = Math.max(1, Math.min(30, Number(args.limit ?? 20) || 20))
		const defaultAsc = statusFilter === 'pre' || fromMs !== null || toMs !== null
		const order: 'asc' | 'desc' =
			args.order === 'asc' || args.order === 'desc' ? args.order : defaultAsc ? 'asc' : 'desc'

		const attendeeProbes = new Set<string>()
		const matchedPersonIds = new Set<string>()
		if (attendeeQuery) {
			const normQ = normalizePersonLookupKey(attendeeQuery)
			if (normQ) attendeeProbes.add(normQ)
			const allPeople = vault.listPeople()
			const exactPerson = matchPersonInDirectory(attendeeQuery, allPeople)
			const dirMatches = exactPerson
				? [exactPerson]
				: allPeople.filter((p) => {
						const haystack = [p.name, ...p.aliases, p.email ?? ''].join(' ').toLowerCase()
						return haystack.includes(normQ)
					})
			for (const p of dirMatches) {
				matchedPersonIds.add(p.id)
				for (const name of [p.name, ...p.aliases, p.email ?? '']) {
					const k = normalizePersonLookupKey(name)
					if (k && k.length >= 2) attendeeProbes.add(k)
				}
			}
		}

		const docsById = attendeeQuery
			? vault.getMeetingDocumentsByIds(scopedMeetings.map((m) => m.id))
			: null

		const matchesAttendee = (m: MeetingSummary): boolean => {
			if (!attendeeQuery) return true
			for (const att of m.attendees ?? []) {
				if (att.personId && matchedPersonIds.has(att.personId)) return true
				const attKeys = [att.name, att.email ?? ''].map(normalizePersonLookupKey).filter(Boolean)
				for (const probe of attendeeProbes) {
					if (attKeys.some((k) => k === probe || k.includes(probe))) return true
				}
			}
			const titleNorm = normalizePersonLookupKey(m.title)
			for (const probe of attendeeProbes) {
				if (probe.length >= 2 && titleNorm.includes(probe)) return true
			}
			const doc = docsById?.get(m.id)
			if (doc) {
				for (const ent of doc.workspace.entities) {
					if (ent.kind !== 'person') continue
					const entKeys = [ent.name, ...ent.aliases].map(normalizePersonLookupKey).filter(Boolean)
					for (const probe of attendeeProbes) {
						if (entKeys.some((k) => k === probe || k.includes(probe))) return true
					}
				}
				for (const act of doc.notes.actions) {
					const ownerNorm = normalizePersonLookupKey(act.owner ?? '')
					if (!ownerNorm) continue
					for (const probe of attendeeProbes) {
						if (ownerNorm === probe || ownerNorm.includes(probe)) return true
					}
				}
			}
			return false
		}

		const matched = scopedMeetings
			.filter((m) => {
				if (statusFilter !== 'all' && m.status !== statusFilter) return false
				if (attendanceFilter !== 'all' && (m.attendance ?? 'attending') !== attendanceFilter) {
					return false
				}
				if (seriesFilter && !(m.seriesName ?? '').toLowerCase().includes(seriesFilter)) {
					return false
				}
				if (tagFilter) {
					const mTagNames = m.tagIds
						.map((tid) => (tagNameById.get(tid) ?? '').toLowerCase())
						.filter(Boolean)
					if (!mTagNames.some((n) => n === tagFilter || n.includes(tagFilter))) {
						return false
					}
				}
				if (sceneFilter && !m.scene.toLowerCase().includes(sceneFilter)) return false
				if (fromMs !== null || toMs !== null) {
					const startMs = effectiveMeetingMs(m)
					const parsedEnd = m.scheduledEndAt ? Date.parse(m.scheduledEndAt) : Number.NaN
					const endMs = Number.isFinite(parsedEnd) && parsedEnd >= startMs ? parsedEnd : startMs
					if (fromMs !== null && endMs < fromMs) return false
					if (toMs !== null && startMs > toMs) return false
				}
				return matchesAttendee(m)
			})
			.sort((a, b) => {
				const diff = effectiveMeetingMs(a) - effectiveMeetingMs(b)
				return order === 'asc' ? diff : -diff
			})
			.slice(0, limit)

		for (const m of matched) {
			recordCitation(citations, m, {
				excerpt: m.overview || m.agenda || m.snippet || formatLocalScheduleWindow(m),
			})
		}

		const filterParts: string[] = []
		if (typeof args.from === 'string' && args.from.trim()) {
			const toLabel = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : '…'
			filterParts.push(`${args.from.trim()}~${toLabel}`)
		} else if (typeof args.to === 'string' && args.to.trim()) {
			filterParts.push(`<= ${args.to.trim()}`)
		}
		if (statusFilter !== 'all') filterParts.push(statusFilter)
		if (attendanceFilter !== 'all') filterParts.push(attendanceFilter)
		if (attendeeQuery) {
			filterParts.push(locale === 'en' ? `attendee:${attendeeQuery}` : `参会人:${attendeeQuery}`)
		}
		if (seriesFilter) {
			filterParts.push(
				locale === 'en' ? `series:${String(args.series)}` : `系列:${String(args.series)}`,
			)
		}
		if (tagFilter) {
			filterParts.push(locale === 'en' ? `tag:${String(args.tag)}` : `标签:${String(args.tag)}`)
		}
		const filterSummary = filterParts.length > 0 ? ` (${filterParts.join(' · ')})` : ''
		toolTrace.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Queried schedule${filterSummary} -> ${matched.length} meeting(s)`
					: `查询日程${filterSummary}命中 ${matched.length} 场会议`,
		})

		return {
			total: matched.length,
			meetings: matched.map((m) => ({
				meetingId: m.id,
				title: m.title,
				status: m.status,
				date: effectiveMeetingDate(m),
				...(m.scheduledStartAt ? { scheduledStartAt: m.scheduledStartAt } : {}),
				...(m.scheduledEndAt ? { scheduledEndAt: m.scheduledEndAt } : {}),
				...(formatLocalScheduleWindow(m) ? { localWindow: formatLocalScheduleWindow(m) } : {}),
				attendance: m.attendance ?? 'attending',
				scene: m.scene,
				seriesName: m.seriesName ?? '',
				tags: m.tagIds.map((tid) => tagNameById.get(tid)).filter((v): v is string => Boolean(v)),
				durationSec: m.durationSec,
				attendees: (m.attendees ?? []).slice(0, 12).map((a) => ({
					name: a.name,
					...(a.title ? { title: a.title } : {}),
				})),
				...(m.agenda ? { agenda: m.agenda.slice(0, 240) } : {}),
				overview: (m.overview || m.snippet || '').slice(0, 200),
				decisionsCount: m.decisions.length,
			})),
		}
	}

	if (call.name === 'search_meetings') {
		const query = String(args.query ?? '').trim()
		const limit = Math.max(1, Math.min(15, Number(args.limit ?? 8) || 8))
		if (!query) return { hits: [] }
		const rawHits = vault
			.searchVault(query, { scope: 'all', limit: 30 })
			.filter((h) => scopedById.has(h.meeting.id))
			.slice(0, limit)
		for (const hit of rawHits) {
			recordCitation(citations, hit.meeting, {
				excerpt: hit.excerpt,
				turnAt: hit.matchedTurn?.at,
				turnStartSec: hit.matchedTurn ? Math.floor(hit.matchedTurn.startMs / 1000) : undefined,
			})
		}
		toolTrace.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Searched "${query}" -> ${rawHits.length} meeting hits`
					: `检索「${query}」命中 ${rawHits.length} 场会议`,
		})
		return {
			hits: rawHits.map((h) => ({
				meetingId: h.meeting.id,
				title: h.meeting.title,
				date: h.meeting.createdAt.slice(0, 10),
				scene: h.meeting.scene,
				matchedSources: h.matchedSources,
				excerpt: h.excerpt,
				...(h.matchedTurn
					? {
							matchedTurn: {
								speaker: h.matchedTurn.speaker,
								at: h.matchedTurn.at,
								startSec: Math.floor(h.matchedTurn.startMs / 1000),
							},
						}
					: {}),
			})),
		}
	}

	if (call.name === 'read_meeting_detail') {
		const meetingId = String(args.meetingId ?? '').trim()
		const summary = scopedById.get(meetingId)
		if (!summary) {
			return { error: 'MEETING_NOT_IN_SCOPE' }
		}
		const detail = vault.getMeeting(meetingId)
		if (!detail) {
			return { error: 'MEETING_NOT_FOUND' }
		}
		const includeTurns = Boolean(args.includeTurns)
		const turnKeyword = String(args.turnKeyword ?? '')
			.trim()
			.toLowerCase()
		let turnsOut: Array<{ speaker: string; at: string; startSec: number; text: string }> = []
		if (includeTurns || turnKeyword) {
			const matched = turnKeyword
				? detail.turns.filter(
						(t) =>
							t.text.toLowerCase().includes(turnKeyword) ||
							(t.translation ?? '').toLowerCase().includes(turnKeyword) ||
							t.speaker.toLowerCase().includes(turnKeyword),
					)
				: detail.turns
			turnsOut = matched.slice(0, 25).map((t) => ({
				speaker: t.speaker,
				at: t.at,
				startSec: Math.floor(t.startMs / 1000),
				text: t.text.slice(0, 320),
			}))
		}
		const firstTurn = turnsOut[0]
		recordCitation(citations, summary, {
			excerpt: firstTurn?.text || detail.notes.overview || detail.snippet,
			turnAt: firstTurn?.at,
			turnStartSec: firstTurn?.startSec,
		})
		toolTrace.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Read "${detail.title}"${turnsOut.length > 0 ? ` (${turnsOut.length} turns)` : ''}`
					: `读取「${detail.title}」${turnsOut.length > 0 ? `（含 ${turnsOut.length} 条逐字稿）` : ''}`,
		})
		const contextDoc = vault.readMeetingMarkdown(detail.id, 'context.md', { maxBytes: 12_000 })
		const preBrief = formatPreMeetingBriefForAi({
			title: detail.title,
			agenda: detail.agenda,
			description: detail.description,
			attendees: detail.attendees,
			people: detail.attendees?.length ? vault.listPeople() : [],
			contextMarkdown: contextDoc?.content ?? '',
			maxContextChars: 1600,
		})
		const tagNameMap = new Map(vault.listTags().map((t) => [t.id, t.name]))
		return {
			meetingId: detail.id,
			title: detail.title,
			status: detail.status,
			date: effectiveMeetingDate(detail),
			...(detail.scheduledStartAt ? { scheduledStartAt: detail.scheduledStartAt } : {}),
			...(detail.scheduledEndAt ? { scheduledEndAt: detail.scheduledEndAt } : {}),
			...(formatLocalScheduleWindow(detail)
				? { localWindow: formatLocalScheduleWindow(detail) }
				: {}),
			attendance: detail.attendance ?? 'attending',
			scene: detail.scene,
			seriesName: detail.seriesName ?? '',
			tags: detail.tagIds.map((tid) => tagNameMap.get(tid)).filter((v): v is string => Boolean(v)),
			durationSec: detail.durationSec,
			...(detail.agenda ? { agenda: detail.agenda } : {}),
			...(preBrief.attendeesBlock ? { attendees: preBrief.attendeesBlock } : {}),
			...(preBrief.contextBlock ? { preMeetingContext: preBrief.contextBlock } : {}),
			overview: detail.notes.overview || detail.workspace.executiveSummary.overview,
			decisions: detail.notes.decisions,
			actions: detail.notes.actions,
			risks: detail.notes.risks,
			entities: detail.workspace.entities.slice(0, 20).map((e) => ({
				name: e.name,
				kind: e.kind,
				relation: e.relation,
				speakerLabel: e.speakerLabel,
			})),
			timelineHeadings: detail.workspace.timelineNodes.slice(0, 15).map((n) => ({
				time: n.time,
				title: n.title,
			})),
			annotations: detail.annotations.slice(0, 10).map((a) => ({
				quote: a.quote,
				note: a.note,
				status: a.status,
			})),
			...(turnsOut.length > 0 ? { turns: turnsOut } : {}),
		}
	}

	if (call.name === 'list_action_items') {
		const status =
			args.status === 'done' || args.status === 'dismissed' || args.status === 'all'
				? args.status
				: 'open'
		const ownerFilter = String(args.owner ?? '')
			.trim()
			.toLowerCase()
		const limit = Math.max(1, Math.min(60, Number(args.limit ?? 30) || 30))
		const items: Array<{
			meetingId: string
			title: string
			date: string
			text: string
			owner: string
			done: boolean
			dismissed?: boolean
		}> = []
		const docsById = vault.getMeetingDocumentsByIds(scopedMeetings.map((m) => m.id))
		for (const summary of scopedMeetings) {
			if (items.length >= limit) break
			const doc = docsById.get(summary.id)
			if (!doc) continue
			for (const act of doc.notes.actions) {
				const isDismissed = Boolean(act.dismissed)
				const isDone = !isDismissed && Boolean(act.done)
				if (status === 'open' && (isDone || isDismissed)) continue
				if (status === 'done' && !isDone) continue
				if (status === 'dismissed' && !isDismissed) continue
				if (ownerFilter && !(act.owner ?? '').toLowerCase().includes(ownerFilter)) continue
				items.push({
					meetingId: summary.id,
					title: summary.title,
					date: summary.createdAt.slice(0, 10),
					text: act.text,
					owner: act.owner ?? '',
					done: isDone,
					...(isDismissed ? { dismissed: true } : {}),
				})
				recordCitation(citations, summary, { excerpt: act.text })
				if (items.length >= limit) break
			}
		}
		toolTrace.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Aggregated ${items.length} action items (${status})`
					: `汇总 ${items.length} 条行动项（${status === 'open' ? '未完成' : status === 'done' ? '已完成' : status === 'dismissed' ? '已忽略' : '全部'}）`,
		})
		return { total: items.length, items }
	}

	if (call.name === 'list_decisions_and_risks') {
		const keyword = String(args.keyword ?? '')
			.trim()
			.toLowerCase()
		const limit = Math.max(1, Math.min(30, Number(args.limit ?? 15) || 15))
		const chronological = [...scopedMeetings].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		const entries: Array<{
			meetingId: string
			title: string
			date: string
			scene: string
			decisions: string[]
			risks: string[]
		}> = []
		const docsById = vault.getMeetingDocumentsByIds(chronological.map((m) => m.id))
		for (const summary of chronological) {
			if (entries.length >= limit) break
			const doc = docsById.get(summary.id)
			if (!doc) continue
			const decisions = keyword
				? doc.notes.decisions.filter((d) => d.toLowerCase().includes(keyword))
				: doc.notes.decisions
			const risks = keyword
				? doc.notes.risks.filter((r) => r.toLowerCase().includes(keyword))
				: doc.notes.risks
			if (decisions.length === 0 && risks.length === 0) continue
			entries.push({
				meetingId: summary.id,
				title: summary.title,
				date: summary.createdAt.slice(0, 10),
				scene: summary.scene,
				decisions: decisions.slice(0, 8),
				risks: risks.slice(0, 6),
			})
			recordCitation(citations, summary, {
				excerpt: decisions[0] || risks[0] || summary.overview,
			})
		}
		toolTrace.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Collected decisions & risks from ${entries.length} meetings`
					: `提取 ${entries.length} 场会议的决议与风险`,
		})
		return { entries }
	}

	if (call.name === 'search_transcript_quotes') {
		const rawQuery = String(args.query ?? '').trim()
		const targetMeetingId = String(args.meetingId ?? '').trim()
		const limit = Math.max(1, Math.min(20, Number(args.limit ?? 10) || 10))
		if (!rawQuery) return { quotes: [] }
		const pool = targetMeetingId
			? scopedMeetings.filter((m) => m.id === targetMeetingId)
			: scopedMeetings
		const turnHits = vault.searchTranscriptTurns({
			query: rawQuery,
			meetingIds: pool.map((m) => m.id),
			limit,
		})
		const quotes: Array<{
			meetingId: string
			title: string
			date: string
			speaker: string
			at: string
			startSec: number
			text: string
		}> = []
		for (const hit of turnHits) {
			const summary = scopedById.get(hit.meetingId)
			if (!summary) continue
			const startSec = Math.floor(hit.turn.startMs / 1000)
			quotes.push({
				meetingId: summary.id,
				title: summary.title,
				date: summary.createdAt.slice(0, 10),
				speaker: hit.turn.speaker,
				at: hit.turn.at,
				startSec,
				text: hit.turn.text.slice(0, 300),
			})
			recordCitation(citations, summary, {
				excerpt: `${hit.turn.speaker}: ${hit.turn.text}`,
				turnAt: hit.turn.at,
				turnStartSec: startSec,
			})
		}
		toolTrace.push({
			name: call.name,
			summary:
				locale === 'en'
					? `Found ${quotes.length} transcript quotes for "${rawQuery}"`
					: `检索原话「${rawQuery}」命中 ${quotes.length} 条`,
		})
		return { quotes }
	}

	return { error: `UNKNOWN_TOOL:${call.name}` }
}

export async function runVaultAiTurn(options: {
	vault: WorkspaceVault
	llm: LlmProvider
	scopedMeetings: readonly MeetingSummary[]
	mode: VaultAiMode
	reasoningEffort: ReasoningEffort
	scope: VaultAiScope
	history: readonly VaultAiMessage[]
	question: string
	locale: UiLocale
	glossary: readonly string[]
	nowMs?: number
	onTaxonomyChanged?: (signal: TaxonomyChangeSignal) => void
}): Promise<{
	answer: string
	citations: VaultAiCitation[]
	toolTrace: VaultAiToolTrace[]
	model: string
	latencyMs: number
	usage: LlmTokenUsage
	toolCallCount: number
	scopeMeetingCount: number
}> {
	const {
		vault,
		llm,
		scopedMeetings,
		mode,
		reasoningEffort,
		scope,
		history,
		question,
		locale,
		glossary,
		nowMs,
		onTaxonomyChanged,
	} = options

	const t0 = performance.now()
	if (scopedMeetings.length === 0) {
		return {
			answer:
				locale === 'en'
					? 'No meetings match the current scope filters. Adjust the time range, scene, series, tags, or selected meetings and try again.'
					: '当前筛选范围内暂无匹配的会议记录。请放宽时间范围、场景、系列或标签条件后再提问。',
			citations: [],
			toolTrace: [],
			model: llm.modelName || llm.id,
			latencyMs: Math.round(performance.now() - t0),
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cachedTokens: 0,
				estimated: true,
				httpRequests: 0,
			},
			toolCallCount: 0,
			scopeMeetingCount: 0,
		}
	}

	const tagNameById = new Map(vault.listTags().map((t) => [t.id, t.name]))
	const systemPrompt = buildVaultAiSystemPrompt(mode, locale, glossary)
	const userPrompt = buildVaultAiUserPrompt({
		vault,
		scopedMeetings,
		tagNameById,
		mode,
		scope,
		history,
		question,
		nowMs,
	})

	const citationMap = new Map<string, VaultAiCitation>()
	const toolTrace: VaultAiToolTrace[] = []
	const usageTotals: LlmTokenUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cachedTokens: 0,
		estimated: false,
		httpRequests: 0,
	}
	const accumulateUsage = (u: LlmTokenUsage) => {
		usageTotals.inputTokens += u.inputTokens
		usageTotals.outputTokens += u.outputTokens
		usageTotals.cachedTokens += u.cachedTokens
		usageTotals.httpRequests += u.httpRequests
		if (u.estimated) usageTotals.estimated = true
	}

	let answer: string
	let toolCallCount = 0

	try {
		const res = await llm.generateWithTools({
			systemPrompt,
			userPrompt,
			tools: ALL_VAULT_AI_TOOLS,
			reasoningEffort,
			maxSteps: 10,
			executeTool: async (call) => {
				toolCallCount += 1
				return executeVaultAiTool({
					vault,
					scopedMeetings,
					call,
					citations: citationMap,
					toolTrace,
					locale,
					onTaxonomyChanged,
				})
			},
			onUsage: accumulateUsage,
		})
		answer = res.text.trim()
	} catch {
		answer = ''
	}

	if (!answer) {
		const fallbackPrompt =
			toolTrace.length > 0
				? `${userPrompt}\n\nRETRIEVED_SIGNALS:\n${toolTrace.map((t) => `- ${t.summary}`).join('\n')}`
				: userPrompt
		const text = await llm.generateText({
			systemPrompt,
			userPrompt: fallbackPrompt,
			reasoningEffort,
			onUsage: accumulateUsage,
		})
		answer = text.trim()
	}

	// Ensure any meeting directly named or ID-cited in the final Markdown answer appears in citations
	for (const m of scopedMeetings) {
		if ((m.title.length >= 2 && answer.includes(m.title)) || answer.includes(m.id)) {
			recordCitation(citationMap, m, { excerpt: m.overview || m.snippet })
		}
	}

	if (citationMap.size === 0) {
		for (const m of scopedMeetings.slice(0, Math.min(4, scopedMeetings.length))) {
			recordCitation(citationMap, m, { excerpt: m.overview || m.snippet })
		}
	}

	const latencyMs = Math.max(1, Math.round(performance.now() - t0))
	return {
		answer,
		citations: [...citationMap.values()].slice(0, 12),
		toolTrace,
		model: llm.modelName || llm.id,
		latencyMs,
		usage: usageTotals,
		toolCallCount,
		scopeMeetingCount: scopedMeetings.length,
	}
}
