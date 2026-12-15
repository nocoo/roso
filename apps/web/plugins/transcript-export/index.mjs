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
	let version = '0.2.1'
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

function normalizeTranscriptText(text) {
	return String(text ?? '')
		.replace(
			/(?<=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])[ \t]+(?=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])/g,
			'',
		)
		.replace(/[ \t]+(?=[，。！？、；：）》」』】])/g, '')
		.replace(/(?<=[，。！？、；：（《「『【])[ \t]+/g, '')
		.replace(/[ \t]{2,}/g, ' ')
		.trim()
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

export function preMergeTurns(rawTurns) {
	const merged = []
	for (const turn of rawTurns ?? []) {
		if (turn?.final === false) continue
		const text = normalizeTranscriptText(turn?.text)
		if (!text) continue
		const speaker = String(turn?.speaker ?? '').trim() || (turn?.track === 'mic' ? '我' : '远端')
		const track = turn?.track === 'mic' ? 'mic' : 'remote'
		const at = String(turn?.at ?? '').trim() || '00:00:00'
		const startMs = Number(turn?.startMs ?? 0)
		const endMs = Math.max(startMs, Number(turn?.endMs ?? startMs))
		const existingTranslation = String(turn?.translation ?? '').trim()

		const prev = merged[merged.length - 1]
		if (
			prev &&
			prev.speaker === speaker &&
			prev.track === track &&
			startMs - prev.endMs <= 2500 &&
			prev.text.length + text.length <= 320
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

function batchItems(items, getLen, maxCount = 30, maxChars = 4200) {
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

	// Merge notes.chapters and workspace.timelineNodes cleanly
	const chapters = []
	const seenChapterLabels = new Set()
	for (const ch of Array.isArray(notes.chapters) ? notes.chapters : []) {
		const label = String(ch?.label ?? '').trim()
		if (!label) continue
		seenChapterLabels.add(label)
		chapters.push({
			time: formatChapterClock(ch?.at ?? 0),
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
			chapters.push({
				time: String(node?.time ?? '').trim() || '00:00',
				label: title,
				summary,
				translation: '',
			})
		}
	}

	// Analytics + Emotion Highlights (exact parity with ReviewView summarizeMeetingReview)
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

async function polishTurnsWithLlm(ctx, mergedTurns, title, polishMode) {
	if (polishMode === 'verbatim' || mergedTurns.length === 0) {
		return mergedTurns
	}

	const systemPrompt =
		polishMode === 'structured'
			? [
					'你是专业会议记录编辑。请对输入的会议逐字稿进行忠实顺句整理：',
					'1. 去除冗余语气词、结巴重复与明显语音识别错别字，补全标点并理顺病句；',
					'2. 绝对禁止删减核心信息、不得篡改原意、不得杜撰原文未提及的事实或总结性套话；',
					'3. 请在不打乱发言顺序的前提下，为话题切换段落添加简短的 "section" 小节标题（同主题后续条目 section 留空即可）；',
					'4. 严格输出 JSON：{"entries":[{"section":"可选议题标题","speaker":"发言人","at":"00:00:00","text":"整理后正文"}]}。',
				].join('\n')
			: [
					'你是专业会议记录编辑。请对输入的会议逐字稿进行忠实顺句整理：',
					'1. 去除冗余语气词、结巴重复与明显语音识别错别字，补全标点并理顺语序；',
					'2. 绝对禁止删减核心信息、不得改变发言人归属、不得压缩成摘要或添加原文没有的内容；',
					'3. 严格输出 JSON：{"entries":[{"speaker":"发言人","at":"00:00:00","text":"整理后正文"}]}。',
				].join('\n')

	const batches = batchItems(mergedTurns, (item) => item.text.length + 40, 35, 4500)
	const output = []

	for (const batch of batches) {
		const userPayload = {
			meetingTitle: title,
			turns: batch.map((item) => ({
				speaker: item.speaker,
				at: item.at,
				text: item.text,
			})),
		}

		let parsed = null
		try {
			const raw = await ctx.invokeLlm({
				systemPrompt,
				userPrompt: JSON.stringify(userPayload),
			})
			parsed = extractJsonObject(raw)
		} catch {
			parsed = null
		}

		const entries = Array.isArray(parsed?.entries) ? parsed.entries : null
		const valid =
			entries &&
			entries.length >= Math.max(1, Math.floor(batch.length * 0.4)) &&
			entries.every((e) => e && typeof e.text === 'string' && e.text.trim().length > 0)

		if (!valid) {
			output.push(...batch)
			continue
		}

		for (let i = 0; i < entries.length; i++) {
			const item = entries[i]
			const source = batch[i] ?? batch[batch.length - 1]
			output.push({
				speaker: String(item.speaker ?? '').trim() || source.speaker,
				track: source.track,
				at: String(item.at ?? '').trim() || source.at,
				startMs: source.startMs,
				endMs: source.endMs,
				text: String(item.text).trim(),
				section: polishMode === 'structured' ? String(item.section ?? '').trim() : '',
				sectionTranslation: '',
				existingTranslation: entries.length === batch.length ? source.existingTranslation : '',
				translation: '',
			})
		}
	}

	return output
}

function sampleTranscriptExcerpt(turns, maxChars = 4200) {
	if (!turns || turns.length === 0) return []
	let picked = turns
	if (turns.length > 30) {
		const head = turns.slice(0, 12)
		const midStart = Math.max(12, Math.floor(turns.length / 2) - 4)
		const mid = turns.slice(midStart, midStart + 8)
		const tail = turns.slice(-10)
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
			.slice(0, 260)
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

async function generateAiSummary(ctx, { meta, reviewData, turns }) {
	const excerpt = sampleTranscriptExcerpt(turns)
	if (
		!reviewData.overview &&
		reviewData.decisions.length === 0 &&
		reviewData.actions.length === 0 &&
		excerpt.length === 0
	) {
		return null
	}

	const systemPrompt = [
		'你是资深会议文档主编。请基于提供的会议元数据、纪要要点与逐字稿摘录，撰写一段适合放在正式会议文档开头的执行摘要：',
		'1. 保持客观克制、信息密度高，忠实于会议原始内容，不编造未提及的数据或结论；',
		'2. 输出语言与会议主要语言保持一致；',
		'3. 严格输出 JSON：{"headline":"一句话核心结论（15-45字）","summary":"2-4句精炼总览","highlights":["核心要点1","核心要点2","核心要点3"]}。',
	].join('\n')

	const payload = {
		title: meta.title,
		scene: meta.sceneLabel,
		duration: meta.durationLabel,
		speakers: meta.speakers.map((s) => s.name),
		overview: reviewData.overview,
		decisions: reviewData.decisions.map((d) => d.text).slice(0, 10),
		actions: reviewData.actions
			.map((a) => `${a.done ? '[已完成]' : '[待办]'} ${a.text}${a.owner ? ` (@${a.owner})` : ''}`)
			.slice(0, 10),
		risks: reviewData.risks.map((r) => r.text).slice(0, 6),
		transcriptExcerpt: excerpt,
	}

	try {
		const raw = await ctx.invokeLlm({
			systemPrompt,
			userPrompt: JSON.stringify(payload),
		})
		const parsed = extractJsonObject(raw)
		const headline = String(parsed?.headline ?? '').trim()
		const summary = String(parsed?.summary ?? '').trim()
		const highlights = Array.isArray(parsed?.highlights)
			? parsed.highlights
					.map((h) => String(h ?? '').trim())
					.filter(Boolean)
					.slice(0, 5)
			: []
		if (summary || highlights.length > 0) {
			return {
				headline,
				summary,
				highlights,
				headlineTranslation: '',
				summaryTranslation: '',
				highlightsTranslation: [],
			}
		}
	} catch {
		// Fall through to deterministic summary
	}

	return buildFallbackAiSummary(meta, reviewData, turns)
}

async function translateStringsBatch(ctx, items, targetLangSpec) {
	if (items.length === 0) return []
	const systemPrompt = [
		`You are a professional conference translator. Translate each string in "items" faithfully into ${targetLangSpec.promptName}.`,
		'Rules:',
		'1. Preserve technical terms, product names, metrics, and speaker names naturally.',
		'2. Keep exact 1-to-1 array order and exact same array length as input.',
		'3. Return STRICT JSON only: {"translations":["..."]}.',
	].join('\n')

	try {
		const raw = await ctx.invokeLlm({
			systemPrompt,
			userPrompt: JSON.stringify({ items }),
		})
		const parsed = extractJsonObject(raw)
		const translations = Array.isArray(parsed?.translations) ? parsed.translations : null
		if (translations && translations.length === items.length) {
			return translations.map((item) => String(item ?? '').trim())
		}
	} catch {
		// Fallback handled by caller
	}
	return null
}

async function applyExportTranslation(
	ctx,
	{ targetLang, snapshot, aiSummary, reviewData, entries, sections },
) {
	const langSpec = TRANSLATION_LANGUAGES[targetLang]
	if (!langSpec) return

	// 1. Collect all enabled structured non-transcript strings into a single compact request
	const slots = []
	const pushSlot = (text, setter) => {
		const clean = String(text ?? '').trim()
		if (!clean) return
		slots.push({ text: clean, setter })
	}

	if (aiSummary) {
		pushSlot(aiSummary.headline, (val) => {
			aiSummary.headlineTranslation = val
		})
		pushSlot(aiSummary.summary, (val) => {
			aiSummary.summaryTranslation = val
		})
		aiSummary.highlightsTranslation = new Array(aiSummary.highlights.length).fill('')
		aiSummary.highlights.forEach((h, idx) => {
			pushSlot(h, (val) => {
				aiSummary.highlightsTranslation[idx] = val
			})
		})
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

	// Collect unique transcript section headings if structured mode added them
	const sectionHeadingMap = new Map()
	if (sections.transcript) {
		for (const entry of entries) {
			const sec = String(entry.section ?? '').trim()
			if (sec && !sectionHeadingMap.has(sec)) {
				sectionHeadingMap.set(sec, '')
				pushSlot(sec, (val) => {
					sectionHeadingMap.set(sec, val)
				})
			}
		}
	}

	if (slots.length > 0) {
		const slotBatches = batchItems(slots, (s) => s.text.length + 12, 40, 4200)
		for (const batch of slotBatches) {
			const translated = await translateStringsBatch(
				ctx,
				batch.map((s) => s.text),
				langSpec,
			)
			if (translated) {
				for (let i = 0; i < batch.length; i++) {
					batch[i].setter(translated[i] ?? '')
				}
			}
		}
	}

	if (sections.transcript && entries.length > 0) {
		for (const entry of entries) {
			if (entry.section && sectionHeadingMap.has(entry.section)) {
				entry.sectionTranslation = sectionHeadingMap.get(entry.section) || ''
			}
		}

		const liveTargetMatches =
			snapshot?.meta?.translation?.enabled && snapshot?.meta?.translation?.targetLang === targetLang

		const entryBatches = batchItems(entries, (e) => e.text.length + 24, 25, 3600)
		for (const batch of entryBatches) {
			const translated = await translateStringsBatch(
				ctx,
				batch.map((e) => e.text),
				langSpec,
			)
			if (translated) {
				for (let i = 0; i < batch.length; i++) {
					batch[i].translation = translated[i] ?? ''
				}
			} else if (liveTargetMatches) {
				for (const item of batch) {
					if (item.existingTranslation) {
						item.translation = item.existingTranslation
					}
				}
			}
		}
	}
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
	const sections = normalizeSectionsInput(ctx.inputs?.sections)

	const rawTurns = snapshot?.transcript?.turns ?? []
	const mergedTurns = preMergeTurns(rawTurns)
	const reviewData = extractReviewData(snapshot)
	const title = String(snapshot?.meta?.title ?? '').trim() || '未命名会议'
	const brand = loadBrandMeta()

	await ctx.reportProgress(
		1,
		sections.transcript
			? polishMode === 'verbatim'
				? '整理会议内容与相邻发言段落'
				: '整理会议逐字稿并保持上下文连贯'
			: '组装选定的会议复盘模块',
	)
	const entries = sections.transcript
		? await polishTurnsWithLlm(ctx, mergedTurns, title, polishMode)
		: []

	const meta = normalizeDocumentMeta(snapshot, entries.length > 0 ? entries : mergedTurns, {
		brand,
		translationLang,
	})

	let aiSummary = null
	if (includeAiSummary) {
		await ctx.reportProgress(2, '生成开头 AI 摘要')
		aiSummary = await generateAiSummary(ctx, {
			meta,
			reviewData,
			turns: entries.length > 0 ? entries : mergedTurns,
		})
	}

	if (translationLang !== 'none') {
		const langLabel = TRANSLATION_LANGUAGES[translationLang]?.label ?? translationLang
		await ctx.reportProgress(2, `正在翻译导出内容（目标语言：${langLabel}）`)
		await applyExportTranslation(ctx, {
			targetLang: translationLang,
			snapshot,
			aiSummary,
			reviewData,
			entries,
			sections,
		})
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

	// For PDF-only exports, save an internal preview HTML file so the modal displays the exact Rosō-styled layout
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
