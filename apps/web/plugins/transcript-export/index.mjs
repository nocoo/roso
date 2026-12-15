import {
	formatTranscriptHtml,
	formatTranscriptMarkdown,
	normalizeMeetingMeta,
} from './formatters.mjs'
import { buildTranscriptPdf } from './pdfBuilder.mjs'

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/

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
		const translation = String(turn?.translation ?? '').trim()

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
			if (translation) {
				prev.translation = joinUtterance(prev.translation, translation)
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
			translation,
			section: '',
		})
	}
	return merged
}

function extractPolishJson(rawText) {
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

function batchMergedTurns(turns, maxTurns = 35, maxChars = 4500) {
	const batches = []
	let current = []
	let chars = 0
	for (const turn of turns) {
		const len = turn.text.length + 40
		if (current.length > 0 && (current.length >= maxTurns || chars + len > maxChars)) {
			batches.push(current)
			current = []
			chars = 0
		}
		current.push(turn)
		chars += len
	}
	if (current.length > 0) batches.push(current)
	return batches
}

async function polishTurnsWithLlm(ctx, mergedTurns, title, polishMode) {
	if (polishMode === 'verbatim' || mergedTurns.length === 0) {
		return mergedTurns
	}

	const systemPrompt =
		polishMode === 'structured'
			? [
					'你是专业会议记录编辑。请对输入的会议逐字稿进行忠实顺句整理：',
					'1. 去除口癖词（如"嗯"、"啊"、"那个"、"就是说"、"uh"、"um"）、结巴重复与明显语音识别错别字，补全标点并理顺病句；',
					'2. 绝对禁止删减核心信息、不得篡改原意、不得杜撰原文未提及的事实或总结性套话；',
					'3. 请在不打乱发言顺序的前提下，为话题切换段落添加简短的 "section" 小节标题（同主题后续条目 section 留空即可）；',
					'4. 严格输出 JSON：{"entries":[{"section":"可选议题标题","speaker":"发言人","at":"00:00:00","text":"整理后正文"}]}。',
				].join('\n')
			: [
					'你是专业会议记录编辑。请对输入的会议逐字稿进行忠实顺句整理：',
					'1. 去除口癖词（如"嗯"、"啊"、"那个"、"就是说"、"uh"、"um"）、结巴重复与明显语音识别错别字，补全标点并理顺语序；',
					'2. 绝对禁止删减核心信息、不得改变发言人归属、不得压缩成摘要或添加原文没有的内容；',
					'3. 严格输出 JSON：{"entries":[{"speaker":"发言人","at":"00:00:00","text":"整理后正文"}]}。',
				].join('\n')

	const batches = batchMergedTurns(mergedTurns)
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
			parsed = extractPolishJson(raw)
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
				at: String(item.at ?? '').trim() || source.at,
				text: String(item.text).trim(),
				section: polishMode === 'structured' ? String(item.section ?? '').trim() : '',
				translation: entries.length === batch.length ? source.translation : '',
			})
		}
	}

	return output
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
	await ctx.reportProgress(1, '读取会议元数据与原始逐字稿')
	const snapshots = await ctx.getMeetingSnapshots(ctx.meetingIds)
	const snapshot = snapshots[0] ?? {}

	const rawFormat = String(ctx.inputs?.format ?? 'pdf').toLowerCase()
	const format = ['pdf', 'html', 'md', 'all'].includes(rawFormat) ? rawFormat : 'pdf'
	const rawMode = String(ctx.inputs?.polishMode ?? 'clean').toLowerCase()
	const polishMode = ['clean', 'structured', 'verbatim'].includes(rawMode) ? rawMode : 'clean'
	const includeTimestamps = ctx.inputs?.includeTimestamps !== false

	const rawTurns = snapshot?.transcript?.turns ?? []
	const mergedTurns = preMergeTurns(rawTurns)

	await ctx.reportProgress(
		2,
		polishMode === 'verbatim' ? '整理并合并相邻发言段落' : '调用 Roso 顺句去口癖并整理逐字稿',
	)
	const title = String(snapshot?.meta?.title ?? '').trim() || '未命名会议'
	const entries = await polishTurnsWithLlm(ctx, mergedTurns, title, polishMode)
	const meta = normalizeMeetingMeta(snapshot, entries, polishMode)

	await ctx.reportProgress(3, '生成专业版式导出文件')
	const slug = buildSafeSlug(meta.title)
	const markdown = formatTranscriptMarkdown({ meta, entries, includeTimestamps })
	const needHtml = format === 'pdf' || format === 'html' || format === 'all'
	const html = needHtml ? formatTranscriptHtml({ meta, entries, includeTimestamps }) : ''
	const fileResults = []

	if (format === 'pdf' || format === 'all') {
		const pdfBytes = await buildTranscriptPdf({ html, meta, entries, includeTimestamps })
		const pdfName = `${slug}-transcript.pdf`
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
		const htmlName = `${slug}-transcript.html`
		const written = await ctx.writeArtifact(htmlName, html)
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
		const mdName = `${slug}-transcript.md`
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

	await ctx.reportProgress(4, '写入产物与预览摘要')
	return {
		results: [
			...fileResults,
			{
				kind: 'markdown',
				title: `${meta.title} · 会议逐字稿`,
				content: markdown,
			},
		],
	}
}
