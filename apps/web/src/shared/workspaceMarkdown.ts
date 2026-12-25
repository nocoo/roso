import type {
	PostMeetingNotes,
	TranscriptTurn,
	UserAnnotation,
	WorkspaceBlock,
	WorkspaceDocument,
} from './types.ts'

export const MEETING_DESCRIPTION_MAX_UNITS = 64

const WIDE_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE10-\uFE6F\uFF00-\uFFEF\u3000-\u303F]/

function charVisualUnits(char: string): number {
	return WIDE_CHAR_RE.test(char) ? 2 : 1
}

export function normalizeMeetingDescription(
	raw: string,
	maxUnits = MEETING_DESCRIPTION_MAX_UNITS,
): string {
	const cleaned = raw.replace(/\s+/g, ' ').trim()
	if (!cleaned) return ''

	const chars = Array.from(cleaned)
	let units = 0
	let cutIndex = chars.length
	let sentenceEnd = -1
	const minSentenceUnits = Math.floor(maxUnits * 0.4)

	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i] ?? ''
		const nextUnits = units + charVisualUnits(ch)
		if (nextUnits > maxUnits) {
			cutIndex = i
			break
		}
		units = nextUnits
		if (units >= minSentenceUnits && '。！？.!?；;'.includes(ch)) {
			const nextChar = chars[i + 1]
			if (!nextChar || nextChar === ' ' || WIDE_CHAR_RE.test(ch)) {
				sentenceEnd = i + 1
			}
		}
	}

	if (cutIndex === chars.length) return cleaned

	if (sentenceEnd > 0) {
		return chars
			.slice(0, sentenceEnd)
			.join('')
			.replace(/[；;]+$/, '')
			.trim()
	}

	let limit = cutIndex
	while (limit > 0 && units > maxUnits - 1) {
		limit--
		units -= charVisualUnits(chars[limit] ?? '')
	}
	if (
		limit > 0 &&
		/[A-Za-z0-9]/.test(chars[limit - 1] ?? '') &&
		/[A-Za-z0-9]/.test(chars[limit] ?? '')
	) {
		const lastSpace = chars.slice(0, limit).lastIndexOf(' ')
		if (lastSpace > Math.floor(limit * 0.5)) {
			limit = lastSpace
		}
	}

	const truncated = chars
		.slice(0, limit)
		.join('')
		.replace(/[，,、；;：:\-—\s]+$/, '')
		.trim()
	return truncated ? `${truncated}…` : ''
}

export function formatDefaultMeetingTitle(date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} 会议`
}

export function formatClock(totalSeconds: number): string {
	const safe = Math.max(0, Math.floor(totalSeconds))
	const h = Math.floor(safe / 3600)
	const m = Math.floor((safe % 3600) / 60)
	const s = safe % 60
	return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':')
}

export function formatDuration(seconds: number): string {
	if (seconds <= 0) return '0 分钟'
	const mins = Math.max(1, Math.round(seconds / 60))
	return `${mins} 分钟`
}

function serializeBlock(block: WorkspaceBlock): string {
	const anchors = block.anchors.length > 0 ? block.anchors.join(',') : 'none'
	const header = `<!-- roso:block id=${block.id} type=${block.type} rev=${block.revision} anchors=${anchors} -->`

	if (block.type === 'markdown') {
		return `${header}\n${block.content.trim()}`
	}

	if (block.type === 'list') {
		const lines = block.items.map((item, idx) => {
			if (block.style === 'checklist') {
				return `- [${item.checked ? 'x' : ' '}] ${item.text}`
			}
			if (block.style === 'ordered') {
				return `${idx + 1}. ${item.text}`
			}
			return `- ${item.text}`
		})
		return `${header}\n${lines.join('\n')}`
	}

	if (block.type === 'diagram') {
		const code =
			block.code.trim() ||
			`flowchart LR\n  ${block.steps.map((s, i) => `S${i}["${s.replaceAll('"', "'")}"]`).join(' --> ')}`
		const caption = block.caption ? `\n_${block.caption}_` : ''
		return `${header}\n\`\`\`mermaid\n${code}\n\`\`\`${caption}`
	}

	const payload = JSON.stringify(block.layout, null, 2)
	return `${header}\n**${block.title}**\n\n\`\`\`wireframe\n${payload}\n\`\`\``
}

export function serializeWorkspaceToMarkdown(doc: WorkspaceDocument): string {
	const lines: string[] = []
	lines.push('# 全局总览')
	lines.push(doc.executiveSummary.overview.trim() || '_暂无总览_')
	lines.push('')

	if (doc.executiveSummary.decisions.length > 0) {
		lines.push('## 关键决策')
		for (const decision of doc.executiveSummary.decisions) {
			lines.push(`- ${decision}`)
		}
		lines.push('')
	}

	lines.push('## 实时待办')
	if (doc.executiveSummary.actions.length === 0) {
		lines.push('- _暂无待办_')
	} else {
		for (const item of doc.executiveSummary.actions) {
			const owner = item.owner ? ` (@${item.owner})` : ''
			if (item.dismissed) {
				lines.push(`- [-] ~~${item.text}~~${owner}`)
			} else {
				lines.push(`- [${item.done ? 'x' : ' '}] ${item.text}${owner}`)
			}
		}
	}

	if (doc.entities.length > 0) {
		lines.push('')
		lines.push('## 人物与名称')
		for (const entity of doc.entities) {
			const meta: string[] = [entity.kind]
			if (entity.speakerLabel) meta.push(`说话人: ${entity.speakerLabel}`)
			if (entity.aliases.length > 0) meta.push(`别名: ${entity.aliases.join(' / ')}`)
			const rel = entity.relation ? ` — ${entity.relation}` : ''
			lines.push(`- **${entity.name}** (${meta.join(' · ')})${rel}`)
		}
	}

	lines.push('')
	lines.push('---')
	lines.push('')
	lines.push('## 时间线')

	if (doc.timelineNodes.length === 0) {
		lines.push('')
		lines.push('_等待 AI 周期性梳理结构..._')
	}

	for (const node of doc.timelineNodes) {
		lines.push('')
		lines.push(`### ${node.time} · ${node.title} {#${node.id}}`)
		lines.push(`<!-- roso:node id=${node.id} -->`)
		for (const block of node.blocks) {
			lines.push('')
			lines.push(serializeBlock(block))
		}
	}

	return `${lines.join('\n').trimEnd()}\n`
}

export function serializeTranscriptToMarkdown(
	title: string,
	turns: readonly TranscriptTurn[],
): string {
	const lines: string[] = [`# 实时逐字稿：${title}`, '']
	for (const turn of turns) {
		lines.push(`### [${turn.at}] ${turn.speaker} {#${turn.id}}`)
		lines.push('')
		lines.push(turn.text.trim())
		if (turn.translation) {
			lines.push('')
			lines.push(`> 译：${turn.translation.trim()}`)
		}
		const paraParts: string[] = []
		if (turn.paralinguistics) {
			paraParts.push(
				`emotion=${turn.paralinguistics.emotion}`,
				`conflict=${turn.paralinguistics.conflictScore.toFixed(2)}`,
			)
			if ((turn.paralinguistics.hesitationScore ?? 0) >= 0.55) {
				paraParts.push(`hesitation=${(turn.paralinguistics.hesitationScore ?? 0).toFixed(2)}`)
			}
			if ((turn.paralinguistics.urgencyScore ?? 0) >= 0.55) {
				paraParts.push(`urgency=${(turn.paralinguistics.urgencyScore ?? 0).toFixed(2)}`)
			}
		}
		const paraMeta = paraParts.length > 0 ? ` ${paraParts.join(' ')}` : ''
		lines.push(
			`<!-- roso:turn id=${turn.id} track=${turn.track} startMs=${turn.startMs} endMs=${turn.endMs}${paraMeta} -->`,
		)
		lines.push('')
	}
	return `${lines.join('\n').trimEnd()}\n`
}

export function serializeNotesToMarkdown(title: string, notes: PostMeetingNotes): string {
	const lines: string[] = [
		`# 会议纪要：${title}`,
		'',
		'## 总览',
		notes.overview.trim() || '_暂无总览_',
		'',
	]
	lines.push('## 关键决策')
	if (notes.decisions.length === 0) {
		lines.push('- _暂无决策_')
	} else {
		notes.decisions.forEach((d, idx) => {
			lines.push(`${idx + 1}. ${d}`)
		})
	}
	lines.push('', '## Action Items')
	if (notes.actions.length === 0) {
		lines.push('- _暂无待办_')
	} else {
		for (const item of notes.actions) {
			const owner = item.owner ? ` (@${item.owner})` : ''
			if (item.dismissed) {
				lines.push(`- [-] ~~${item.text}~~${owner}`)
			} else {
				lines.push(`- [${item.done ? 'x' : ' '}] ${item.text}${owner}`)
			}
		}
	}
	if (notes.risks.length > 0) {
		lines.push('', '## 风险与待确认')
		for (const risk of notes.risks) {
			lines.push(`- ${risk}`)
		}
	}
	return `${lines.join('\n').trimEnd()}\n`
}

export function serializeContextToMarkdown(options: {
	title: string
	scene: string
	agenda: string
	description?: string
	parentTitle?: string
	seriesName?: string
	tagNames?: readonly string[]
	annotations: readonly UserAnnotation[]
	externalTail?: string
	externalTailVerbatim?: boolean
}): string {
	const lines: string[] = [
		`# 会前上下文：${options.title}`,
		'',
		`- 场景：${options.scene}`,
		...(options.description?.trim() ? [`- 简介：${options.description.trim()}`] : []),
		...(options.seriesName ? [`- 所属系列：${options.seriesName}`] : []),
		...(options.tagNames && options.tagNames.length > 0
			? [`- 标签：${options.tagNames.join('、')}`]
			: []),
		...(options.parentTitle ? [`- 关联前序会议：${options.parentTitle}`] : []),
		'',
		'## 议程与背景',
		'',
		options.agenda.trim() || '_暂未填写_',
	]
	if (options.annotations.length > 0) {
		lines.push('', '## 用户划选批注记录', '')
		for (const ann of options.annotations) {
			lines.push(
				`- [${ann.createdAt}] (${ann.scope}:${ann.targetId} · ${ann.status}) 「${ann.quote}」 → ${ann.note}${ann.result ? ` (${ann.result})` : ''}`,
			)
		}
	}
	const base = `${lines.join('\n').trimEnd()}\n`
	if (!options.externalTail) return base
	if (options.externalTailVerbatim) {
		return `${base}\n${options.externalTail}`
	}
	const tail = options.externalTail.trim()
	return tail ? `${base}\n${tail}\n` : base
}

export function isPostMeetingNotesPopulated(
	notes:
		| {
				overview?: string
				decisions?: readonly unknown[]
				actions?: readonly unknown[]
				risks?: readonly unknown[]
				chapters?: readonly unknown[]
		  }
		| undefined,
): boolean {
	if (!notes) return false
	return Boolean(
		(notes.overview && notes.overview.trim().length > 0) ||
		(notes.decisions && notes.decisions.length > 0) ||
		(notes.actions && notes.actions.length > 0) ||
		(notes.risks && notes.risks.length > 0) ||
		(notes.chapters && notes.chapters.length > 0),
	)
}

export function parseGlossaryMarkdown(markdown: string): string[] {
	const terms: string[] = []
	for (const line of markdown.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('<!--')) continue
		const item = trimmed.replace(/^[-*+]\s+/, '').trim()
		if (item && !terms.includes(item)) terms.push(item)
	}
	return terms
}

export function serializeGlossaryMarkdown(terms: readonly string[]): string {
	const unique = [...new Set(terms.map((t) => t.trim()).filter(Boolean))]
	const body = unique.map((t) => `- ${t}`).join('\n')
	return `# 个人热词与术语表\n\n${body ? `${body}\n` : ''}`
}
