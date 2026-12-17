import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	formatDocumentHtml,
	formatDocumentMarkdown,
	normalizeDocumentMeta,
	TRANSLATION_LANGUAGES,
} from './formatters.mjs'
import { buildDocumentPdf } from './pdfBuilder.mjs'

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const MAX_PARALLEL_LLM = 12

export const OPTIONAL_SECTION_KEYS = [
	'overview',
	'analytics',
	'entities',
	'decisions',
	'actions',
	'risks',
	'chapters',
	'emotionHighlights',
	'transcript',
]

let cachedBrand = null

function loadBrandMeta() {
	if (cachedBrand) return cachedBrand
	let version = '0.3.0'
	let logoDataUri = ''
	try {
		const pkgPath = resolve(PLUGIN_DIR, '../../package.json')
		if (existsSync(pkgPath)) {
			const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
			if (typeof pkg?.version === 'string' && pkg.version.trim()) {
				version = pkg.version.trim()
			}
		}
	} catch {
		// Fall back to default version
	}
	try {
		const logoPath = resolve(PLUGIN_DIR, '../../public/logo-48.png')
		if (existsSync(logoPath)) {
			logoDataUri = `data:image/png;base64,${readFileSync(logoPath).toString('base64')}`
		}
	} catch {
		// Optional logo data URI
	}
	cachedBrand = { name: 'Rosō', version, logoDataUri }
	return cachedBrand
}

function joinUtterance(prevText, nextText) {
	const a = prevText.trim()
	const b = nextText.trim()
	if (!a) return b
	if (!b) return a
	const lastChar = a[a.length - 1] ?? ''
	const firstChar = b[0] ?? ''
	const needsSpace = !CJK_RE.test(lastChar) && !CJK_RE.test(firstChar)
	return needsSpace ? `${a} ${b}` : `${a}${b}`
}

export function normalizeTranscriptText(text) {
	// Collapse blank lines and internal line breaks into continuous prose
	const lines = String(text ?? '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
	const joined = lines.reduce((acc, line) => joinUtterance(acc, line), '')
	return joined
		.replace(
			/(?<=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])[ \t]+(?=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])/g,
			'',
		)
		.replace(/[ \t]+(?=[，。！？、；：）》」』】])/g, '')
		.replace(/(?<=[，。！？、；：（《「『【])[ \t]+/g, '')
		.replace(/[ \t]{2,}/g, ' ')
		.trim()
}

const CJK_STUTTER_RE = /(就是|然后|我们|这个|那个|可以|其实|所以|但是|因为)\1+/g
const CJK_LEADING_FILLER_RE =
	/^(?:(?:嗯+|啊+|呃+|额+|哦+)[，,、\s]*|(?:那个|就是说|然后呢)[，,、\s]+)+/g
const CJK_INLINE_FILLER_RE =
	/([，。！？；、])(?:(?:嗯+|啊+|呃+|额+|哦+)[，,、\s]+|(?:就是说|然后呢)[，,、]+)/g
const EN_FILLER_RE = /\b(?:uh+|um+|erm+)\b[,.\s]*/gi
const EN_STUTTER_RE = /\b(the|a|an|we|i|to|is|are|and|that|it|in|for|of)\s+\1\b/gi

export function cleanTranscriptTextLocally(text) {
	const base = normalizeTranscriptText(text)
	if (!base) return ''

	let cleaned = base
		.replace(CJK_STUTTER_RE, '$1')
		.replace(CJK_LEADING_FILLER_RE, '')
		.replace(CJK_INLINE_FILLER_RE, '$1')
		.replace(EN_FILLER_RE, '')
		.replace(EN_STUTTER_RE, '$1')
		.replace(/[，,]{2,}/g, '，')
		.replace(/[。]{2,}/g, '。')
		.replace(/[、]{2,}/g, '、')
		.replace(/[，,、]+([。！？.!?])/g, '$1')
		.replace(/^[，,、；;：\s]+/, '')
		.replace(/[ \t]{2,}/g, ' ')
		.trim()

	if (!cleaned) return base

	// Restore clean terminal punctuation when missing
	const lastChar = cleaned[cleaned.length - 1] ?? ''
	if (CJK_RE.test(lastChar)) {
		cleaned += '。'
	} else if (/[A-Za-z0-9]/.test(lastChar)) {
		cleaned += '.'
	}
	return cleaned
}

export function normalizeSectionsInput(rawSections) {
	const result = Object.fromEntries(OPTIONAL_SECTION_KEYS.map((key) => [key, true]))
	if (Array.isArray(rawSections)) {
		const allowed = new Set(rawSections.map((item) => String(item ?? '').trim()))
		for (const key of OPTIONAL_SECTION_KEYS) {
			result[key] = allowed.has(key)
		}
		return result
	}
	if (rawSections && typeof rawSections === 'object') {
		for (const key of OPTIONAL_SECTION_KEYS) {
			if (key in rawSections) {
				result[key] = Boolean(rawSections[key])
			}
		}
	}
	return result
}

export function preMergeTurns(rawTurns, polishMode = 'clean') {
	const merged = []
	const maxGapMs = polishMode === 'verbatim' ? 2500 : 5000
	const maxChars = polishMode === 'verbatim' ? 320 : 440

	for (const turn of rawTurns ?? []) {
		if (turn?.final === false) continue
		const text = normalizeTranscriptText(turn?.text)
		if (!text) continue
		const speaker = String(turn?.speaker ?? '').trim() || (turn?.track === 'mic' ? '我' : '远端')
		const track = turn?.track === 'mic' ? 'mic' : 'remote'
		const at = String(turn?.at ?? '').trim() || '00:00:00'
		const startMs = Number(turn?.startMs ?? 0)
		const endMs = Math.max(startMs, Number(turn?.endMs ?? startMs))
		const existingTranslation = normalizeTranscriptText(turn?.translation)

		const prev = merged[merged.length - 1]
		if (
			prev &&
			prev.speaker === speaker &&
			prev.track === track &&
			startMs - prev.endMs <= maxGapMs &&
			prev.text.length + text.length <= maxChars
		) {
			prev.text = joinUtterance(prev.text, text)
			prev.endMs = Math.max(prev.endMs, endMs)
			if (existingTranslation) {
				prev.existingTranslation = joinUtterance(prev.existingTranslation, existingTranslation)
			}
			continue
		}

		merged.push({
			speaker,
			track,
			at,
			startMs,
			endMs,
			text,
			existingTranslation,
			translation: '',
			section: '',
			sectionTranslation: '',
		})
	}

	if (polishMode !== 'verbatim') {
		for (const entry of merged) {
			entry.text = cleanTranscriptTextLocally(entry.text)
		}
	}
	return merged
}

function extractJsonObject(rawText) {
	const trimmed = String(rawText ?? '').trim()
	if (!trimmed) return null
	const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
	const candidate = fenceMatch?.[1]?.trim() || trimmed
	const start = candidate.indexOf('{')
	const end = candidate.lastIndexOf('}')
	if (start < 0 || end <= start) return null
	try {
		return JSON.parse(candidate.slice(start, end + 1))
	} catch {
		return null
	}
}

function batchItems(items, getLen, maxCount = 8, maxChars = 950) {
	const batches = []
	let current = []
	let chars = 0
	for (const item of items) {
		const len = getLen(item)
		if (current.length > 0 && (current.length >= maxCount || chars + len > maxChars)) {
			batches.push(current)
			current = []
			chars = 0
		}
		current.push(item)
		chars += len
	}
	if (current.length > 0) batches.push(current)
	return batches
}

async function runWithConcurrency(tasks, limit = MAX_PARALLEL_LLM) {
	if (tasks.length === 0) return []
	const results = new Array(tasks.length)
	let cursor = 0
	const workerCount = Math.min(limit, tasks.length)
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (cursor < tasks.length) {
				const idx = cursor
				cursor += 1
				results[idx] = await tasks[idx]()
			}
		}),
	)
	return results
}

function formatChapterClock(totalSec) {
	const safe = Math.max(0, Math.floor(Number(totalSec) || 0))
	const hrs = Math.floor(safe / 3600)
	const mins = Math.floor((safe % 3600) / 60)
	const secs = safe % 60
	if (hrs > 0) {
		return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
	}
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function parseClockToSec(clock) {
	const parts = String(clock ?? '')
		.trim()
		.split(':')
		.map((n) => Number.parseInt(n, 10))
	if (parts.some((n) => Number.isNaN(n))) return 0
	if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
	if (parts.length === 2) return parts[0] * 60 + parts[1]
	return parts[0] || 0
}

function summarizeTimelineBlock(block) {
	if (!block || typeof block !== 'object') return ''
	if (block.type === 'markdown') {
		return String(block.content ?? '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 180)
	}
	if (block.type === 'list' && Array.isArray(block.items)) {
		return block.items
			.map((item) => String(item?.text ?? '').trim())
			.filter(Boolean)
			.slice(0, 4)
			.join('；')
	}
	if (block.type === 'diagram') {
		const steps = Array.isArray(block.steps) ? block.steps.filter(Boolean) : []
		return steps.length > 0 ? steps.join(' → ') : String(block.caption ?? '').trim()
	}
	if (block.type === 'wireframe') {
		return String(block.title ?? '').trim()
	}
	return ''
}

export function extractReviewData(snapshot) {
	const notes = snapshot?.notes?.structured ?? {}
	const workspaceDoc = snapshot?.workspace?.document ?? {}
	const execSummary = workspaceDoc?.executiveSummary ?? {}
	const rawMeta = snapshot?.meta ?? {}
	const rawTurns = Array.isArray(snapshot?.transcript?.turns) ? snapshot.transcript.turns : []

	const overview =
		String(notes.overview ?? '').trim() ||
		String(execSummary.overview ?? '').trim() ||
		String(rawMeta.overview ?? '').trim()

	const rawDecisions =
		Array.isArray(notes.decisions) && notes.decisions.length > 0
			? notes.decisions
			: Array.isArray(execSummary.decisions)
				? execSummary.decisions
				: Array.isArray(rawMeta.decisions)
					? rawMeta.decisions
					: []
	const decisions = rawDecisions.map((item) => String(item ?? '').trim()).filter(Boolean)

	const rawActions =
		Array.isArray(notes.actions) && notes.actions.length > 0
			? notes.actions
			: Array.isArray(execSummary.actions)
				? execSummary.actions
				: []
	const actions = rawActions
		.map((item) => ({
			id: String(item?.id ?? ''),
			text: String(item?.text ?? '').trim(),
			owner: String(item?.owner ?? '').trim(),
			done: Boolean(item?.done),
			translation: '',
		}))
		.filter((item) => item.text.length > 0)

	const risks = (Array.isArray(notes.risks) ? notes.risks : [])
		.map((item) => String(item ?? '').trim())
		.filter(Boolean)

	const entities = (Array.isArray(workspaceDoc.entities) ? workspaceDoc.entities : [])
		.map((entity) => ({
			name: String(entity?.name ?? '').trim(),
			kind: String(entity?.kind ?? 'term').trim() || 'term',
			speakerLabel: String(entity?.speakerLabel ?? '').trim(),
			relation: String(entity?.relation ?? '').trim(),
			aliases: Array.isArray(entity?.aliases)
				? entity.aliases.map((a) => String(a ?? '').trim()).filter(Boolean)
				: [],
		}))
		.filter((entity) => entity.name.length > 0)

	const chapters = []
	const seenChapterLabels = new Set()
	for (const ch of Array.isArray(notes.chapters) ? notes.chapters : []) {
		const label = String(ch?.label ?? '').trim()
		if (!label) continue
		seenChapterLabels.add(label)
		const atSec = Math.max(0, Math.floor(Number(ch?.at ?? 0)))
		chapters.push({
			atSec,
			time: formatChapterClock(atSec),
			label,
			summary: '',
			translation: '',
		})
	}
	for (const node of Array.isArray(workspaceDoc.timelineNodes) ? workspaceDoc.timelineNodes : []) {
		const title = String(node?.title ?? '').trim()
		if (!title) continue
		const summary = (Array.isArray(node?.blocks) ? node.blocks : [])
			.map((b) => summarizeTimelineBlock(b))
			.filter(Boolean)
			.slice(0, 2)
			.join(' · ')
		const existing = chapters.find((ch) => ch.label === title)
		if (existing) {
			if (!existing.summary && summary) existing.summary = summary
		} else if (!seenChapterLabels.has(title)) {
			seenChapterLabels.add(title)
			const timeStr = String(node?.time ?? '').trim() || '00:00'
			chapters.push({
				atSec: parseClockToSec(timeStr),
				time: timeStr,
				label: title,
				summary,
				translation: '',
			})
		}
	}

	const speakerMap = new Map()
	let totalWeight = 0
	let overlapCount = 0
	const emotionHighlights = []

	for (const turn of rawTurns) {
		if (turn?.final === false) continue
		const speaker = String(turn?.speaker ?? '').trim() || (turn?.track === 'mic' ? '我' : '远端')
		const track = turn?.track === 'mic' ? 'mic' : 'remote'
		const startMs = Number(turn?.startMs ?? 0)
		const endMs = Math.max(startMs, Number(turn?.endMs ?? startMs))
		const durMs = Math.max(1200, endMs - startMs)
		const existing = speakerMap.get(speaker)
		if (existing) {
			existing.turnCount += 1
			existing.durationMs += durMs
		} else {
			speakerMap.set(speaker, { speaker, track, turnCount: 1, durationMs: durMs })
		}
		totalWeight += durMs
		if (turn?.overlap) overlapCount += 1

		const p = turn?.paralinguistics
		if (p && (p.emotion !== 'calm' || Number(p.conflictScore ?? 0) >= 0.6)) {
			emotionHighlights.push({
				at: String(turn?.at ?? '').trim() || '00:00:00',
				speaker,
				track,
				emotion: String(p.emotion ?? 'anxious'),
				label: String(p.emotionLabel || p.emotion || '重点语气'),
				excerpt: normalizeTranscriptText(turn?.text).slice(0, 96),
			})
		}
	}

	const speakerShares = [...speakerMap.values()]
		.sort((a, b) => b.durationMs - a.durationMs)
		.map((s) => ({
			...s,
			sharePct: totalWeight > 0 ? Math.max(1, Math.round((s.durationMs / totalWeight) * 100)) : 0,
		}))

	const actionsDone = actions.filter((a) => a.done).length
	const actionsTotal = actions.length
	const actionsPct = actionsTotal > 0 ? Math.round((actionsDone / actionsTotal) * 100) : 0

	return {
		overview,
		overviewTranslation: '',
		decisions: decisions.map((text) => ({ text, translation: '' })),
		actions,
		risks: risks.map((text) => ({ text, translation: '' })),
		entities,
		chapters,
		emotionHighlights: emotionHighlights.slice(0, 10),
		analytics: {
			speakers: speakerShares,
			actionStats: { total: actionsTotal, done: actionsDone, pct: actionsPct },
			overlapCount,
			entityCount: entities.length,
			decisionCount: decisions.length,
			riskCount: risks.length,
			turnCount: rawTurns.filter((t) => t?.final !== false).length,
		},
	}
}

// Fast template sectioning: map existing chapters directly onto transcript turns by timestamp (0ms, 0 LLM calls)
function applyChaptersToEntries(entries, chapters) {
	if (!entries.length || !chapters || chapters.length === 0) return 0
	const sorted = [...chapters].sort((a, b) => (a.atSec ?? 0) - (b.atSec ?? 0))
	let assigned = 0
	let lastIdx = -1
	for (const ch of sorted) {
		const targetMs = (ch.atSec ?? 0) * 1000
		let idx = entries.findIndex((e, i) => i > lastIdx && e.startMs >= targetMs)
		if (idx < 0 && lastIdx < entries.length - 1) {
			idx = lastIdx + 1
		}
		if (idx >= 0 && idx < entries.length && !entries[idx].section) {
			entries[idx].section = ch.label
			lastIdx = idx
			assigned += 1
		}
	}
	return assigned
}

// Lightweight outline-only LLM fallback (~80 output tokens, ~1.5s) ONLY when structured mode has no chapters
async function assignOutlineSectionsWithLlm(ctx, entries, title, targetLangSpec) {
	if (entries.length < 2) return
	const step = Math.max(1, Math.ceil(entries.length / 36))
	const skeleton = []
	for (let i = 0; i < entries.length; i += step) {
		const e = entries[i]
		skeleton.push(`${i}: [${e.speaker}] ${e.text.slice(0, 48)}`)
	}

	const schemaHint = targetLangSpec
		? `{"sections":[{"index":0,"title":"议题标题","titleTranslation":"${targetLangSpec.label} translation"}]}`
		: '{"sections":[{"index":0,"title":"议题标题"}]}'

	const systemPrompt = [
		'你是会议文档编辑。根据以下逐字稿索引大纲，划分 2–6 个自然议题小节。',
		`严格输出 JSON（不要复述正文）：${schemaHint}。`,
	].join('\n')

	try {
		const raw = await ctx.invokeLlm({
			systemPrompt,
			userPrompt: `会议主题：${title}\n${skeleton.join('\n')}`,
			fast: true,
			reasoningEffort: 'low',
		})
		const parsed = extractJsonObject(raw)
		const list = Array.isArray(parsed?.sections) ? parsed.sections : []
		for (const item of list) {
			const idx = Number(item?.index)
			const heading = String(item?.title ?? '').trim()
			if (!Number.isInteger(idx) || idx < 0 || idx >= entries.length || !heading) continue
			entries[idx].section = heading
			if (targetLangSpec && item?.titleTranslation) {
				entries[idx].sectionTranslation = String(item.titleTranslation).trim()
			}
		}
	} catch {
		// Keep entries without extra headings on fallback
	}
}

function sampleTranscriptExcerpt(turns, maxChars = 2400) {
	if (!turns || turns.length === 0) return []
	let picked = turns
	if (turns.length > 20) {
		const head = turns.slice(0, 8)
		const midStart = Math.max(8, Math.floor(turns.length / 2) - 3)
		const mid = turns.slice(midStart, midStart + 6)
		const tail = turns.slice(-6)
		picked = [...head, ...mid, ...tail]
	}
	const lines = []
	let used = 0
	for (const t of picked) {
		const line = `[${t.at}] ${t.speaker}: ${t.text}`
		if (used + line.length > maxChars && lines.length > 0) break
		lines.push(line)
		used += line.length
	}
	return lines
}

function buildFallbackAiSummary(meta, reviewData, turns) {
	const summary =
		reviewData.overview ||
		turns
			.slice(0, 3)
			.map((t) => `${t.speaker}：${t.text}`)
			.join(' ')
			.slice(0, 240)
	const highlights = []
	for (const d of reviewData.decisions.slice(0, 3)) {
		highlights.push(d.text)
	}
	if (highlights.length < 3) {
		for (const a of reviewData.actions.slice(0, 3 - highlights.length)) {
			highlights.push(a.owner ? `${a.text}（@${a.owner}）` : a.text)
		}
	}
	if (!summary && highlights.length === 0) return null
	return {
		headline: `${meta.title} · 核心要点概览`,
		summary,
		highlights,
		headlineTranslation: '',
		summaryTranslation: '',
		highlightsTranslation: [],
	}
}

async function generateAiSummary(ctx, { meta, reviewData, turns, targetLangSpec }) {
	const hasRichNotes = Boolean(reviewData.overview) && reviewData.decisions.length > 0
	const excerpt = sampleTranscriptExcerpt(turns, hasRichNotes ? 800 : 2000)
	if (
		!reviewData.overview &&
		reviewData.decisions.length === 0 &&
		reviewData.actions.length === 0 &&
		excerpt.length === 0
	) {
		return null
	}

	const jsonContract = targetLangSpec
		? `{"headline":"一句话核心结论（15-40字）","summary":"2-3句精炼总览","highlights":["要点1","要点2","要点3"],"headlineTranslation":"${targetLangSpec.promptName} translation","summaryTranslation":"${targetLangSpec.promptName} translation","highlightsTranslation":["...","...","..."]}`
		: '{"headline":"一句话核心结论（15-40字）","summary":"2-3句精炼总览","highlights":["要点1","要点2","要点3"]}'

	const systemPrompt = [
		'你是资深会议文档主编。请基于提供的会议要点与逐字稿摘录，撰写放在文档开头的简明执行摘要：',
		'1. 保持客观克制、信息密度高，忠实于会议原始内容，不编造事实；',
		'2. 输出语言与会议主要语言保持一致；',
		`3. 严格输出 JSON：${jsonContract}。`,
	].join('\n')

	const payload = {
		title: meta.title,
		scene: meta.sceneLabel,
		duration: meta.durationLabel,
		speakers: meta.speakers.map((s) => s.name),
		overview: reviewData.overview,
		decisions: reviewData.decisions.map((d) => d.text).slice(0, 8),
		actions: reviewData.actions
			.map((a) => `${a.done ? '[已完成]' : '[待办]'} ${a.text}${a.owner ? ` (@${a.owner})` : ''}`)
			.slice(0, 8),
		risks: reviewData.risks.map((r) => r.text).slice(0, 5),
		transcriptExcerpt: excerpt,
	}

	try {
		const raw = await ctx.invokeLlm({
			systemPrompt,
			userPrompt: JSON.stringify(payload),
			fast: true,
			reasoningEffort: 'low',
		})
		const parsed = extractJsonObject(raw)
		const headline = String(parsed?.headline ?? '').trim()
		const summary = String(parsed?.summary ?? '').trim()
		const highlights = Array.isArray(parsed?.highlights)
			? parsed.highlights
					.map((h) => String(h ?? '').trim())
					.filter(Boolean)
					.slice(0, 4)
			: []
		if (summary || highlights.length > 0) {
			return {
				headline,
				summary,
				highlights,
				headlineTranslation: String(parsed?.headlineTranslation ?? '').trim(),
				summaryTranslation: String(parsed?.summaryTranslation ?? '').trim(),
				highlightsTranslation: Array.isArray(parsed?.highlightsTranslation)
					? parsed.highlightsTranslation.map((h) => String(h ?? '').trim())
					: [],
			}
		}
	} catch {
		// Fall through to deterministic summary
	}

	return buildFallbackAiSummary(meta, reviewData, turns)
}

function parseNumberedTranslations(rawText, expectedCount) {
	// Support JSON fallback first if mock/provider returns {"translations":[...]}
	const parsedJson = extractJsonObject(rawText)
	if (Array.isArray(parsedJson?.translations) && parsedJson.translations.length === expectedCount) {
		return parsedJson.translations.map((item) => normalizeTranscriptText(item))
	}

	const lines = String(rawText ?? '')
		.replace(/```[^\n]*\n?/g, '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean)

	const out = new Array(expectedCount).fill('')
	let matched = 0
	for (const line of lines) {
		const m = /^(\d+)\s*[:：.)]\s*(.+)$/.exec(line)
		if (!m?.[1] || !m[2]) continue
		const idx = Number.parseInt(m[1], 10) - 1
		if (idx >= 0 && idx < expectedCount && !out[idx]) {
			out[idx] = normalizeTranscriptText(m[2])
			matched += 1
		}
	}
	if (matched === expectedCount) return out
	return null
}

async function translateStringsBatch(ctx, items, targetLangSpec) {
	if (items.length === 0) return []
	const systemPrompt = [
		`Translate each numbered line faithfully into ${targetLangSpec.promptName}.`,
		'Rules: preserve technical terms, product names, and metrics; keep exact numbering "1: ..."; output ONLY the translated numbered lines with no extra prose.',
	].join('\n')
	const userPrompt = items
		.map((text, idx) => `${idx + 1}: ${normalizeTranscriptText(text)}`)
		.join('\n')

	try {
		const raw = await ctx.invokeLlm({
			systemPrompt,
			userPrompt,
			fast: true,
			reasoningEffort: 'low',
		})
		return parseNumberedTranslations(raw, items.length)
	} catch {
		return null
	}
}

function collectStructuredTranslationSlots({ reviewData, entries, sections }) {
	const slots = []
	const pushSlot = (text, setter) => {
		const clean = normalizeTranscriptText(text)
		if (!clean) return
		slots.push({ text: clean, setter })
	}

	if (sections.overview && reviewData.overview) {
		pushSlot(reviewData.overview, (val) => {
			reviewData.overviewTranslation = val
		})
	}
	if (sections.decisions) {
		for (const item of reviewData.decisions) {
			pushSlot(item.text, (val) => {
				item.translation = val
			})
		}
	}
	if (sections.actions) {
		for (const item of reviewData.actions) {
			pushSlot(item.text, (val) => {
				item.translation = val
			})
		}
	}
	if (sections.risks) {
		for (const item of reviewData.risks) {
			pushSlot(item.text, (val) => {
				item.translation = val
			})
		}
	}
	if (sections.chapters) {
		for (const ch of reviewData.chapters) {
			pushSlot(ch.label, (val) => {
				ch.translation = val
			})
		}
	}

	// Unique section headings already mapped from chapters
	const sectionHeadingTargets = new Map()
	if (sections.transcript) {
		for (const entry of entries) {
			const sec = String(entry.section ?? '').trim()
			if (!sec || entry.sectionTranslation) continue
			if (!sectionHeadingTargets.has(sec)) {
				sectionHeadingTargets.set(sec, [])
			}
			sectionHeadingTargets.get(sec).push(entry)
		}
		for (const [sec, targetEntries] of sectionHeadingTargets.entries()) {
			pushSlot(sec, (val) => {
				for (const entry of targetEntries) {
					entry.sectionTranslation = val
				}
			})
		}
	}

	return slots
}

function buildSafeSlug(title) {
	return (
		String(title ?? '')
			.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 32) || 'meeting'
	)
}

export async function execute(ctx) {
	await ctx.reportProgress(0, '读取会议元数据、复盘内容与逐字稿')
	const snapshots = await ctx.getMeetingSnapshots(ctx.meetingIds)
	const snapshot = snapshots[0] ?? {}

	const rawFormat = String(ctx.inputs?.format ?? 'pdf').toLowerCase()
	const format = ['pdf', 'html', 'md', 'all'].includes(rawFormat) ? rawFormat : 'pdf'
	const rawMode = String(ctx.inputs?.polishMode ?? 'clean').toLowerCase()
	const polishMode = ['clean', 'structured', 'verbatim'].includes(rawMode) ? rawMode : 'clean'
	const includeTimestamps = ctx.inputs?.includeTimestamps !== false
	const includeAiSummary = ctx.inputs?.includeAiSummary !== false
	const rawTranslationLang = String(ctx.inputs?.translationLang ?? 'none').trim()
	const translationLang =
		rawTranslationLang !== 'none' && rawTranslationLang in TRANSLATION_LANGUAGES
			? rawTranslationLang
			: 'none'
	const targetLangSpec = translationLang !== 'none' ? TRANSLATION_LANGUAGES[translationLang] : null
	const sections = normalizeSectionsInput(ctx.inputs?.sections)

	// Stage 1: Instant template-based normalization, filler/stutter cleanup, and paragraph merging (<5ms)
	const rawTurns = snapshot?.transcript?.turns ?? []
	const reviewData = extractReviewData(snapshot)
	const mergedAll = preMergeTurns(rawTurns, polishMode)
	const entries = sections.transcript ? mergedAll : []
	const title = String(snapshot?.meta?.title ?? '').trim() || '未命名会议'
	const brand = loadBrandMeta()

	await ctx.reportProgress(1, '模板化整理段落与复盘模块')

	// Fast template chapter mapping for structured mode (0ms when chapters exist)
	let needsOutlineLlm = false
	if (sections.transcript && polishMode === 'structured' && entries.length > 0) {
		const mapped = applyChaptersToEntries(entries, reviewData.chapters)
		if (mapped < 2 && entries.length >= 2) {
			needsOutlineLlm = true
		}
	}

	const meta = normalizeDocumentMeta(snapshot, entries.length > 0 ? entries : mergedAll, {
		brand,
		translationLang,
	})

	// Stage 2: Single parallel wave for AI summary, optional lightweight outline, and parallel translation
	const parallelTasks = []
	let aiSummary = null

	if (includeAiSummary) {
		parallelTasks.push(async () => {
			aiSummary = await generateAiSummary(ctx, {
				meta,
				reviewData,
				turns: entries.length > 0 ? entries : mergedAll,
				targetLangSpec,
			})
		})
	}

	if (needsOutlineLlm) {
		parallelTasks.push(async () => {
			await assignOutlineSectionsWithLlm(ctx, entries, title, targetLangSpec)
		})
	}

	if (targetLangSpec) {
		const slots = collectStructuredTranslationSlots({ reviewData, entries, sections })
		for (const batch of batchItems(slots, (s) => s.text.length + 12, 10, 1100)) {
			parallelTasks.push(async () => {
				const translated = await translateStringsBatch(
					ctx,
					batch.map((s) => s.text),
					targetLangSpec,
				)
				if (translated) {
					for (let i = 0; i < batch.length; i++) {
						batch[i].setter(translated[i] ?? '')
					}
				}
			})
		}

		if (sections.transcript && entries.length > 0) {
			const liveTargetMatches =
				snapshot?.meta?.translation?.enabled &&
				snapshot?.meta?.translation?.targetLang === translationLang

			const toTranslate = []
			for (const entry of entries) {
				if (liveTargetMatches && entry.existingTranslation) {
					entry.translation = entry.existingTranslation
				} else {
					toTranslate.push(entry)
				}
			}

			for (const batch of batchItems(toTranslate, (e) => e.text.length + 12, 8, 950)) {
				parallelTasks.push(async () => {
					const translated = await translateStringsBatch(
						ctx,
						batch.map((e) => e.text),
						targetLangSpec,
					)
					if (translated) {
						for (let i = 0; i < batch.length; i++) {
							batch[i].translation = translated[i] ?? ''
						}
					}
				})
			}
		}
	}

	if (parallelTasks.length > 0) {
		const label = targetLangSpec
			? `并发生成摘要与 ${targetLangSpec.label} 翻译`
			: includeAiSummary
				? '生成开头 AI 摘要'
				: '生成议题小节索引'
		await ctx.reportProgress(2, label)
		await runWithConcurrency(parallelTasks, MAX_PARALLEL_LLM)
	}

	await ctx.reportProgress(3, '渲染 Rosō 统一版式文档并写入产物')
	const slug = buildSafeSlug(meta.title)
	const docInput = {
		meta,
		aiSummary,
		reviewData,
		entries,
		sections,
		includeTimestamps,
		translationLang,
	}

	const markdown = formatDocumentMarkdown(docInput)
	const html = formatDocumentHtml(docInput)
	const fileResults = []
	let htmlPreviewRelPath = ''

	if (format === 'pdf' || format === 'all') {
		const pdfBytes = await buildDocumentPdf({ html, ...docInput })
		const pdfName = `${slug}-document.pdf`
		const written = await ctx.writeArtifact(pdfName, pdfBytes)
		fileResults.push({
			kind: 'file',
			title: pdfName,
			fileName: pdfName,
			mimeType: 'application/pdf',
			sizeBytes: written.sizeBytes,
			artifactRelPath: written.artifactRelPath,
		})
	}

	if (format === 'html' || format === 'all') {
		const htmlName = `${slug}-document.html`
		const written = await ctx.writeArtifact(htmlName, html)
		htmlPreviewRelPath = written.artifactRelPath
		fileResults.push({
			kind: 'file',
			title: htmlName,
			fileName: htmlName,
			mimeType: 'text/html; charset=utf-8',
			sizeBytes: written.sizeBytes,
			artifactRelPath: written.artifactRelPath,
		})
	}

	if (format === 'md' || format === 'all') {
		const mdName = `${slug}-document.md`
		const written = await ctx.writeArtifact(mdName, markdown)
		fileResults.push({
			kind: 'file',
			title: mdName,
			fileName: mdName,
			mimeType: 'text/markdown; charset=utf-8',
			sizeBytes: written.sizeBytes,
			artifactRelPath: written.artifactRelPath,
		})
	}

	if (!htmlPreviewRelPath && format === 'pdf') {
		const previewWritten = await ctx.writeArtifact('_preview.html', html)
		htmlPreviewRelPath = previewWritten.artifactRelPath
	}

	const results = [...fileResults]
	if (htmlPreviewRelPath) {
		results.push({
			kind: 'html-preview',
			title: `${meta.title} · 文档预览`,
			artifactRelPath: htmlPreviewRelPath,
		})
	}
	results.push({
		kind: 'markdown',
		title: `${meta.title} · 导出文档`,
		content: markdown,
	})

	return { results }
}
