import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import type {
	MeetingSeries,
	MeetingSummary,
	StatsRange,
	UiLocale,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	WorkspaceTag,
} from '../../shared/types.ts'

export const EMPTY_VAULT_AI_SCOPE: VaultAiScope = {
	range: 'all',
	scene: null,
	seriesId: null,
	tagIds: [],
	meetingIds: [],
}

export interface VaultAiStarterPrompt {
	id: string
	title: string
	description: string
	prompt: string
	mode: VaultAiMode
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

export function filterMeetingsByScope(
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
			const schedMs = m.scheduledStartAt ? Date.parse(m.scheduledStartAt) : Number.NaN
			const effectiveMs = Number.isFinite(schedMs) ? schedMs : Date.parse(m.createdAt)
			if (Number.isFinite(effectiveMs) && effectiveMs < cutoff) return false
		}
		if (scope.scene && m.scene !== scope.scene) return false
		if (scope.seriesId && m.seriesId !== scope.seriesId) return false
		if (tagSet && !m.tagIds.some((tid) => tagSet.has(tid))) return false
		return true
	})
}

export function isVaultAiScopeFiltered(scope: VaultAiScope): boolean {
	return (
		scope.range !== 'all' ||
		scope.scene !== null ||
		scope.seriesId !== null ||
		scope.tagIds.length > 0 ||
		scope.meetingIds.length > 0
	)
}

export function stripMarkdownPreview(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
		.replace(/^[ \t]*\|?[-:|\s]{3,}\|?[ \t]*$/gm, ' ')
		.replace(/\|/g, ' ')
		.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
		.replace(/^[ \t]*[-*+>][ \t]+/gm, '')
		.replace(/[*_`~]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
}

export function sortAndFilterVaultAiThreads(
	threads: readonly VaultAiThreadSummary[],
	query: string,
): VaultAiThreadSummary[] {
	const q = query.trim().toLowerCase()
	const filtered = q
		? threads.filter(
				(th) =>
					th.title.toLowerCase().includes(q) || th.lastMessagePreview.toLowerCase().includes(q),
			)
		: [...threads]
	return filtered.sort((a, b) => {
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
		return b.updatedAt.localeCompare(a.updatedAt)
	})
}

export function getVaultAiModeLabel(mode: VaultAiMode, locale: UiLocale): string {
	const en = locale === 'en'
	switch (mode) {
		case 'qa':
			return en ? 'Synthesis Q&A' : '综合问答'
		case 'compare':
			return en ? 'Compare' : '跨会对比'
		case 'actions':
			return en ? 'Actions & Decisions' : '待办追踪'
		case 'timeline':
			return en ? 'Evolution' : '演进脉络'
	}
}

export function getVaultAiRangeLabel(range: StatsRange, locale: UiLocale): string {
	const en = locale === 'en'
	switch (range) {
		case '7d':
			return en ? 'Last 7d' : '近 7 天'
		case '30d':
			return en ? 'Last 30d' : '近 30 天'
		case '90d':
			return en ? 'Last 90d' : '近 90 天'
		default:
			return en ? 'All time' : '全部时间'
	}
}

export function formatVaultAiScopeSummary(
	scope: VaultAiScope,
	context: {
		tags: readonly WorkspaceTag[]
		series: readonly MeetingSeries[]
	},
	locale: UiLocale,
): string {
	const en = locale === 'en'
	const parts: string[] = []
	if (scope.meetingIds.length > 0) {
		parts.push(en ? `${scope.meetingIds.length} pinned` : `指定 ${scope.meetingIds.length} 场`)
	}
	if (scope.range !== 'all') {
		parts.push(getVaultAiRangeLabel(scope.range, locale))
	}
	if (scope.scene) {
		parts.push(getSceneLabel(scope.scene, locale))
	}
	if (scope.seriesId) {
		const ser = context.series.find((s) => s.id === scope.seriesId)
		if (ser) parts.push(ser.name)
	}
	if (scope.tagIds.length > 0) {
		const names = scope.tagIds
			.map((id) => context.tags.find((t) => t.id === id)?.name)
			.filter((n): n is string => Boolean(n))
		if (names.length > 0) {
			parts.push(names.length <= 2 ? names.join(' / ') : `${names[0]} +${names.length - 1}`)
		}
	}
	if (parts.length === 0) {
		return en ? 'All meetings in vault' : '全部会议'
	}
	return parts.join(' · ')
}

export function buildVaultAiStarterPrompts(
	mode: VaultAiMode,
	locale: UiLocale,
): VaultAiStarterPrompt[] {
	const en = locale === 'en'
	if (mode === 'compare') {
		return [
			{
				id: 'cmp-decisions',
				title: en ? 'Compare key decisions' : '对比核心方案与决议',
				description: en
					? 'Side-by-side table of proposals, pros/cons, and final decisions'
					: '横向对比不同会议中的候选方案、分歧点与最终拍板结论',
				prompt: en
					? 'Compare the main proposals, disagreements, and final decisions across the meetings in scope using a structured comparison table.'
					: '请用对比表格梳理范围内各场会议的核心方案、主要分歧点与最终拍板结论。',
				mode: 'compare',
			},
			{
				id: 'cmp-stances',
				title: en ? 'Track stance shifts' : '梳理观点与立场变化',
				description: en
					? 'Identify how priorities or technical direction changed across sessions'
					: '识别关键议题在多次讨论中优先级与技术方向的变化',
				prompt: en
					? 'What priorities, assumptions, or technical positions shifted across these meetings? Cite each meeting and quote key evidence.'
					: '这些会议中，哪些优先级、前置假设或技术立场发生了变化？请标明来源会议与关键依据。',
				mode: 'compare',
			},
		]
	}

	if (mode === 'actions') {
		return [
			{
				id: 'act-open',
				title: en ? 'Audit open action items' : '汇总全部未完成待办',
				description: en
					? 'Group open actions by owner with source meeting and potential blockers'
					: '按负责人归类跨会议未完成行动项、来源会议与阻塞风险',
				prompt: en
					? 'Aggregate all open action items across scoped meetings into a table grouped by owner, highlighting any repeated or blocked items.'
					: '请汇总范围内所有未完成行动项，按负责人整理成表格，并标出重复提及或存在阻塞的事项。',
				mode: 'actions',
			},
			{
				id: 'act-decisions',
				title: en ? 'Verify binding decisions' : '盘点已拍板决议与遗留问题',
				description: en
					? 'List finalized decisions vs unresolved open questions'
					: '区分已达成共识的结论与仍待拍板的悬而未决问题',
				prompt: en
					? 'List all finalized decisions and separate them from unresolved open questions or risks that still need follow-up.'
					: '请盘点范围内已明确拍板的决议，并与仍未落定、需要后续跟进的遗留问题和风险分开列出。',
				mode: 'actions',
			},
		]
	}

	if (mode === 'timeline') {
		return [
			{
				id: 'tl-evolution',
				title: en ? 'Trace topic evolution' : '梳理核心议题演进时间线',
				description: en
					? 'Chronological milestones from initial proposal to latest status'
					: '按时间线还原核心项目或方案从提出、调整到落地的全过程',
				prompt: en
					? 'Build a chronological timeline showing how the main topics, architecture decisions, and deliverables evolved across these meetings.'
					: '请按时间先后梳理范围内核心议题、架构决策与交付目标的演进脉络与关键里程碑。',
				mode: 'timeline',
			},
			{
				id: 'tl-risks',
				title: en ? 'Track recurring risks' : '追踪反复出现的风险项',
				description: en
					? 'Spot risks raised across multiple meetings and whether they were mitigated'
					: '识别在多场会议中反复浮现的风险点及当前缓解状态',
				prompt: en
					? 'Trace every risk or concern mentioned across meetings chronologically, noting whether later meetings resolved or escalated it.'
					: '请按时间顺序追踪各场会议中提及的风险与隐忧，说明哪些已在后续会议中被缓解、哪些仍在升级。',
				mode: 'timeline',
			},
		]
	}

	return [
		{
			id: 'qa-schedule',
			title: en ? 'Brief upcoming schedule & prep' : '梳理近期日程与会前准备',
			description: en
				? 'Query your calendar by date, attendees, and pre-meeting materials'
				: '按日程时间、参会人与会前资料快速盘点近期安排与准备要点',
			prompt: en
				? 'Query my upcoming schedule for today and this week, list key attendees and agendas, and highlight what I should prepare.'
				: '请查询我今天与本周的待开日程，列出关键参会人、议程与需要提前准备的重点。',
			mode: 'qa',
		},
		{
			id: 'qa-consensus',
			title: en ? 'Recent consensus & takeaways' : '总结近期核心共识与结论',
			description: en
				? 'Distill the highest-signal conclusions across your recent meetings'
				: '跨会议提炼最近最重要的共识、架构拍板与推进重点',
			prompt: en
				? 'Summarize the most important consensus points, key decisions, and open priorities across the meetings in scope.'
				: '请综合范围内各场会议，提炼最近最重要的核心共识、关键决议与接下来最优先的推进事项。',
			mode: 'qa',
		},
		{
			id: 'qa-actions',
			title: en ? 'Cross-meeting open actions' : '检查跨会议未完成行动项',
			description: en
				? 'Pull open tasks, owners, and deadlines across sessions'
				: '一键汇总所有待办、负责人与来源会议，避免遗漏跟进',
			prompt: en
				? 'List all open action items and owners across scoped meetings, grouped clearly with source meeting titles.'
				: '请汇总范围内所有未完成行动项与负责人，并标明各自出自哪场会议。',
			mode: 'actions',
		},
		{
			id: 'qa-compare',
			title: en ? 'Compare options & tradeoffs' : '跨会议对比方案与权衡',
			description: en
				? 'Compare approaches discussed across different sessions'
				: '对比不同会议中讨论过的技术方案、利弊与最终取舍',
			prompt: en
				? 'Compare the technical or product tradeoffs discussed across these meetings and summarize what was chosen and why.'
				: '请对比范围内多场会议讨论过的关键方案与利弊权衡，说明最终选型及理由。',
			mode: 'compare',
		},
		{
			id: 'qa-risks',
			title: en ? 'Surface hidden risks & blockers' : '挖掘跨会议风险与阻塞点',
			description: en
				? 'Identify recurring dependencies, concerns, and follow-up gaps'
				: '发现跨会议反复提及的依赖风险、分歧与待解决阻塞',
			prompt: en
				? 'What risks, dependencies, or unresolved concerns appear across these meetings? Cite specific meetings and verbatim quotes where possible.'
				: '范围内各场会议暴露出哪些关键风险、外部依赖或未解分歧？尽量引用具体会议与原话。',
			mode: 'timeline',
		},
	]
}

export function exportVaultAiThreadToMarkdown(
	thread: VaultAiThreadDetail,
	locale: UiLocale,
): string {
	const en = locale === 'en'
	const lines: string[] = [
		`# ${thread.title}`,
		'',
		`- ${en ? 'Mode' : '分析模式'}: ${getVaultAiModeLabel(thread.mode, locale)}`,
		`- ${en ? 'Updated' : '更新时间'}: ${thread.updatedAt.slice(0, 19).replace('T', ' ')}`,
		`- ${en ? 'Messages' : '消息数'}: ${thread.messages.length}`,
		'',
		'---',
		'',
	]
	for (const msg of thread.messages) {
		const roleLabel =
			msg.role === 'user' ? (en ? 'User' : '提问') : en ? 'Rosō Vault AI' : 'Rosō 知识库 AI'
		const timeStr = msg.createdAt.slice(0, 16).replace('T', ' ')
		lines.push(`## ${roleLabel} · ${timeStr}`)
		lines.push('')
		lines.push(msg.content.trim())
		lines.push('')
		if (msg.role === 'assistant' && msg.citations.length > 0) {
			lines.push(`### ${en ? 'Sources' : '引用来源'}`)
			for (const c of msg.citations) {
				const date = c.createdAt.slice(0, 10)
				const turnTag = c.turnAt ? ` @ ${c.turnAt}` : ''
				lines.push(`- **${c.title}** (${date} · ${c.scene}${turnTag})`)
			}
			lines.push('')
		}
	}
	return lines.join('\n').trim()
}
