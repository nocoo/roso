import { formatPreMeetingBriefForAi } from '../shared/meetingBrief.ts'
import type {
	MeetingSummary,
	PostMeetingNotes,
	ReasoningEffort,
	StatsRange,
	UiLocale,
	VaultAiCitation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiToolTrace,
	WorkspaceDocument,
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
			const createdMs = Date.parse(m.createdAt)
			if (Number.isFinite(createdMs) && createdMs < cutoff) return false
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
			'VAULT_AI_AGENT: You are Rosō Vault AI, an agentic cross-meeting knowledge analyst.',
			modeGuide,
			'Rules:',
			'1. Use the provided tools (search_meetings, read_meeting_detail, list_action_items, list_decisions_and_risks, search_transcript_quotes) whenever you need deeper details, verbatim quotes, or cross-meeting verification.',
			'2. Ground every factual claim in meeting records. Explicitly cite meeting titles and dates (YYYY-MM-DD), and include speaker + timestamp (MM:SS) when quoting transcripts.',
			'3. Never fabricate decisions, owners, dates, or quotes. If information is missing or uncertain, state that clearly.',
			'4. Respond in clean Markdown in English, concise and scannable (headings, bullets, tables where helpful).',
			glossaryBlock,
		]
			.filter(Boolean)
			.join('\n')
	}

	return [
		'VAULT_AI_AGENT：你是 Rosō 跨会议知识库 AI 分析师，擅长跨多场会议检索、归纳、对比与追溯证据。',
		modeGuide,
		'工作准则：',
		'1. 当概览信息不足以完整回答时，主动调用工具（search_meetings / read_meeting_detail / list_action_items / list_decisions_and_risks / search_transcript_quotes）查证细节与逐字稿原话。',
		'2. 所有结论必须有据可查：明确标注来源会议标题与日期（YYYY-MM-DD），引用原话时尽量附带发言人与时间戳（MM:SS）。',
		'3. 严禁编造不存在的结论、负责人或数据；如知识库中无相关记录，如实说明并指出信息缺口。',
		'4. 使用简洁专业的中文 Markdown 输出（善用小标题、要点列表、对比/追踪表格），直奔结论。',
		glossaryBlock,
	]
		.filter(Boolean)
		.join('\n')
}

function summarizeMeetingDigest(
	summary: MeetingSummary,
	doc?: { notes: PostMeetingNotes; workspace: WorkspaceDocument },
): string {
	const date = summary.createdAt.slice(0, 10)
	const overview = doc?.notes.overview || summary.overview || summary.snippet || '暂无摘要'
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
	return [
		`### [${summary.id}] ${summary.title} (${date} · ${summary.scene}${summary.seriesName ? ` · ${summary.seriesName}` : ''})`,
		attendees ? `参会人: ${attendees}` : '',
		`摘要: ${overview}`,
		decisions ? `决议: ${decisions}` : '',
		openActions ? `待办: ${openActions}` : '',
		risks ? `风险: ${risks}` : '',
		entities ? `实体: ${entities}` : '',
	]
		.filter(Boolean)
		.join('\n')
}

export function buildVaultAiUserPrompt(options: {
	vault: WorkspaceVault
	scopedMeetings: readonly MeetingSummary[]
	tagNameById: ReadonlyMap<string, string>
	mode: VaultAiMode
	scope: VaultAiScope
	history: readonly VaultAiMessage[]
	question: string
}): string {
	const { vault, scopedMeetings, tagNameById, mode, scope, history, question } = options

	const catalogLines = scopedMeetings.slice(0, 40).map((m) => {
		const date = m.createdAt.slice(0, 10)
		const tagLabels = m.tagIds
			.map((id) => tagNameById.get(id))
			.filter(Boolean)
			.join(',')
		const brief = (m.overview || m.snippet || '').replace(/\s+/g, ' ').slice(0, 100)
		return `- [${m.id}] ${date} | ${m.scene} | ${m.title}${m.seriesName ? ` | series:${m.seriesName}` : ''}${tagLabels ? ` | tags:${tagLabels}` : ''} | decisions:${m.decisions.length} | ${brief}`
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
			for (const m of scopedMeetings) {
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

	return [
		`MODE: ${mode}`,
		`SCOPED_MEETINGS_COUNT: ${scopedMeetings.length}`,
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

export function executeVaultAiTool(options: {
	vault: WorkspaceVault
	scopedMeetings: readonly MeetingSummary[]
	call: LlmToolCall
	citations: Map<string, VaultAiCitation>
	toolTrace: VaultAiToolTrace[]
	locale: UiLocale
}): unknown {
	const { vault, scopedMeetings, call, citations, toolTrace, locale } = options
	const scopedById = new Map(scopedMeetings.map((m) => [m.id, m]))
	const args = call.arguments ?? {}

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
		return {
			meetingId: detail.id,
			title: detail.title,
			date: detail.createdAt.slice(0, 10),
			scene: detail.scene,
			seriesName: detail.seriesName ?? '',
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
		const status = args.status === 'done' || args.status === 'all' ? args.status : 'open'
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
		}> = []
		const docsById = vault.getMeetingDocumentsByIds(scopedMeetings.map((m) => m.id))
		for (const summary of scopedMeetings) {
			if (items.length >= limit) break
			const doc = docsById.get(summary.id)
			if (!doc) continue
			for (const act of doc.notes.actions) {
				if (status === 'open' && act.done) continue
				if (status === 'done' && !act.done) continue
				if (ownerFilter && !(act.owner ?? '').toLowerCase().includes(ownerFilter)) continue
				items.push({
					meetingId: summary.id,
					title: summary.title,
					date: summary.createdAt.slice(0, 10),
					text: act.text,
					owner: act.owner ?? '',
					done: act.done,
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
					: `汇总 ${items.length} 条行动项（${status === 'open' ? '未完成' : status === 'done' ? '已完成' : '全部'}）`,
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

	let answer = ''
	let toolCallCount = 0

	try {
		const res = await llm.generateWithTools({
			systemPrompt,
			userPrompt,
			tools: VAULT_AI_TOOLS,
			reasoningEffort,
			maxSteps: 6,
			executeTool: async (call) => {
				toolCallCount += 1
				return executeVaultAiTool({
					vault,
					scopedMeetings,
					call,
					citations: citationMap,
					toolTrace,
					locale,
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
