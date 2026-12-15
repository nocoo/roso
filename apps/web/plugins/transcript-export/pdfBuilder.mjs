import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'

const execFileAsync = promisify(execFile)

export function discoverChromiumBinary() {
	const custom = String(process.env.ROSO_PDF_CHROMIUM_PATH ?? '').trim()
	if (custom) {
		if (!existsSync(custom)) return null
		return {
			binPath: custom,
			isHeadlessShell: custom.includes('headless-shell') || custom.includes('headless_shell'),
		}
	}

	const pwDirs = [
		join(homedir(), 'Library', 'Caches', 'ms-playwright'),
		join(homedir(), '.cache', 'ms-playwright'),
	]
	for (const pwDir of pwDirs) {
		if (!existsSync(pwDir)) continue
		let entries = []
		try {
			entries = readdirSync(pwDir)
				.filter((name) => name.startsWith('chromium_headless_shell-'))
				.sort()
				.reverse()
		} catch {
			entries = []
		}
		for (const dirName of entries) {
			const candidates = [
				join(pwDir, dirName, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
				join(pwDir, dirName, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
				join(pwDir, dirName, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
				join(pwDir, dirName, 'chrome-linux', 'headless_shell'),
			]
			for (const binPath of candidates) {
				if (existsSync(binPath)) {
					return { binPath, isHeadlessShell: true }
				}
			}
		}
	}

	const systemBrowsers = [
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
		'/Applications/Chromium.app/Contents/MacOS/Chromium',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser',
		'/usr/bin/google-chrome',
	]
	for (const binPath of systemBrowsers) {
		if (existsSync(binPath)) {
			return { binPath, isHeadlessShell: false }
		}
	}
	return null
}

export async function renderHtmlToPdf(html) {
	const browser = discoverChromiumBinary()
	if (!browser || !html) return null

	const tempDir = mkdtempSync(join(tmpdir(), 'roso-doc-pdf-'))
	const htmlPath = join(tempDir, 'document.html')
	const pdfPath = join(tempDir, 'document.pdf')

	try {
		writeFileSync(htmlPath, html, 'utf8')
		const args = browser.isHeadlessShell
			? [
					'--disable-gpu',
					'--no-pdf-header-footer',
					`--print-to-pdf=${pdfPath}`,
					pathToFileURL(htmlPath).href,
				]
			: [
					'--headless=new',
					'--disable-gpu',
					'--no-first-run',
					'--no-default-browser-check',
					'--disable-extensions',
					`--user-data-dir=${join(tempDir, 'profile')}`,
					'--no-pdf-header-footer',
					`--print-to-pdf=${pdfPath}`,
					pathToFileURL(htmlPath).href,
				]

		await execFileAsync(browser.binPath, args, { timeout: 20_000 })
		if (!existsSync(pdfPath)) return null
		const buf = readFileSync(pdfPath)
		if (buf.byteLength < 100 || !buf.subarray(0, 5).toString('ascii').startsWith('%PDF-')) {
			return null
		}
		return new Uint8Array(buf)
	} catch {
		return null
	} finally {
		rmSync(tempDir, { recursive: true, force: true })
	}
}

const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
const MARGIN_X = 44
const MARGIN_TOP = 50
const MARGIN_BOTTOM = 48
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2
const LEFT_COL_W = 108
const COL_GUTTER = 12
const RIGHT_COL_X = MARGIN_X + LEFT_COL_W + COL_GUTTER
const RIGHT_COL_W = CONTENT_WIDTH - LEFT_COL_W - COL_GUTTER

const NO_LINE_START_PUNCT = new Set([
	'。',
	'，',
	'！',
	'？',
	'、',
	'；',
	'：',
	'）',
	'》',
	'」',
	'』',
	'】',
	'”',
	'’',
	'.',
	',',
	'!',
	'?',
	';',
	':',
	')',
	']',
])

function utf16BeHex(str) {
	let hex = ''
	for (let i = 0; i < str.length; i++) {
		hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
	}
	return `<${hex}>`
}

function charWidth(ch, fontSize) {
	const code = ch.charCodeAt(0)
	if (code >= 0x20 && code <= 0x7e) {
		return fontSize * 0.52
	}
	return fontSize
}

function wrapEditorialText(text, maxWidth, fontSize) {
	const paragraphs = String(text ?? '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((p) => p.trim())
		.filter((p, _idx, arr) => p.length > 0 || arr.length === 1)

	const lines = []
	for (const para of paragraphs) {
		if (!para) {
			lines.push('')
			continue
		}
		let cur = ''
		let curW = 0
		for (let i = 0; i < para.length; i++) {
			const ch = para[i]
			const w = charWidth(ch, fontSize)
			if (curW + w > maxWidth && cur.length > 0) {
				if (NO_LINE_START_PUNCT.has(ch) && curW + w <= maxWidth + fontSize * 0.65) {
					cur += ch
					lines.push(cur.trimEnd())
					cur = ''
					curW = 0
					continue
				}
				if (/[A-Za-z0-9]/.test(ch)) {
					const m = /([A-Za-z0-9._-]+)$/.exec(cur)
					if (m?.[1] && m[1].length < cur.length && m[1].length <= 24) {
						const kept = cur.slice(0, cur.length - m[1].length).trimEnd()
						if (kept) {
							lines.push(kept)
							cur = `${m[1]}${ch}`
							curW = [...cur].reduce((acc, c) => acc + charWidth(c, fontSize), 0)
							continue
						}
					}
				}
				lines.push(cur.trimEnd())
				cur = ch === ' ' ? '' : ch
				curW = ch === ' ' ? 0 : w
			} else {
				cur += ch
				curW += w
			}
		}
		if (cur.length > 0) {
			lines.push(cur.trimEnd())
		}
	}
	return lines.length > 0 ? lines : ['']
}

function buildFallbackDocumentPdf({
	meta,
	aiSummary = null,
	reviewData = {},
	entries = [],
	sections = {},
	includeTimestamps = true,
}) {
	const pages = []
	let ops = []
	let cursorY = PAGE_HEIGHT - MARGIN_TOP
	const brandTag = `${meta.brand?.name || 'Rosō'} v${meta.brand?.version || '0.2.1'}`

	const drawText = (x, y, text, fontSize, rgb = '0.10 0.10 0.10') => {
		if (!text) return
		ops.push(
			`${rgb} rg BT /F1 ${fontSize.toFixed(2)} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${utf16BeHex(text)} Tj ET`,
		)
	}

	const drawRect = (x, y, w, h, rgb) => {
		ops.push(`${rgb} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`)
	}

	const strokeRect = (x, y, w, h, width = 0.6, rgb = '0.88 0.88 0.90') => {
		ops.push(
			`${rgb} RG ${width.toFixed(2)} w ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`,
		)
	}

	const drawRule = (x1, y, x2, width = 0.5, rgb = '0.88 0.88 0.90') => {
		ops.push(
			`${rgb} RG ${width.toFixed(2)} w ${x1.toFixed(2)} ${y.toFixed(2)} m ${x2.toFixed(2)} ${y.toFixed(2)} l S`,
		)
	}

	const startRunningPage = () => {
		if (ops.length > 0) pages.push(ops)
		ops = []
		const headerY = PAGE_HEIGHT - 30
		drawText(MARGIN_X, headerY, meta.title || '未命名会议', 8.2, '0.45 0.45 0.48')
		drawRule(MARGIN_X, headerY - 7, PAGE_WIDTH - MARGIN_X, 0.45, '0.89 0.89 0.92')
		cursorY = PAGE_HEIGHT - MARGIN_TOP - 8
	}

	const ensureSpace = (neededPt) => {
		if (cursorY - neededPt < MARGIN_BOTTOM) {
			startRunningPage()
		}
	}

	const drawSectionHeader = (title) => {
		ensureSpace(34)
		cursorY -= 6
		drawText(MARGIN_X, cursorY, title, 11, '0.10 0.10 0.12')
		cursorY -= 7
		drawRule(MARGIN_X, cursorY, PAGE_WIDTH - MARGIN_X, 0.6, '0.88 0.88 0.91')
		cursorY -= 14
	}

	const drawParagraphs = (text, fontSize = 9.8, rgb = '0.16 0.16 0.18', indent = 0) => {
		const lines = wrapEditorialText(text, CONTENT_WIDTH - indent, fontSize)
		const lineH = fontSize * 1.55
		for (const line of lines) {
			ensureSpace(lineH + 4)
			drawText(MARGIN_X + indent, cursorY, line, fontSize, rgb)
			cursorY -= lineH
		}
	}

	// Low-key brand line + Title
	drawText(
		MARGIN_X,
		PAGE_HEIGHT - 38,
		`${brandTag} · ${meta.dateTime.slice(0, 10)}`,
		8.2,
		'0.45 0.45 0.48',
	)
	cursorY = PAGE_HEIGHT - 62

	const titleLines = wrapEditorialText(meta.title || '未命名会议', CONTENT_WIDTH, 17)
	for (const tl of titleLines) {
		ensureSpace(22)
		drawText(MARGIN_X, cursorY, tl, 17, '0.10 0.10 0.10')
		cursorY -= 22
	}
	cursorY -= 4

	// Metadata card (Rosō cool-mist well surface)
	const speakerLine =
		meta.speakers.length > 0 ? meta.speakers.map((s) => `${s.name} (${s.count})`).join('、') : '—'
	const wrappedSpeakers = wrapEditorialText(`参会发言人：${speakerLine}`, CONTENT_WIDTH - 24, 9)
	const wrappedTags =
		meta.tags.length > 0
			? wrapEditorialText(`标签：${meta.tags.join(' / ')}`, CONTENT_WIDTH - 24, 8.8)
			: []
	const cardHeight = 28 + 32 + (wrappedSpeakers.length + wrappedTags.length) * 14 + 4
	const cardBottomY = cursorY - cardHeight
	drawRect(MARGIN_X, cardBottomY, CONTENT_WIDTH, cardHeight, '0.96 0.96 0.98')
	strokeRect(MARGIN_X, cardBottomY, CONTENT_WIDTH, cardHeight, 0.6, '0.88 0.88 0.91')

	let metaY = cursorY - 16
	const col2X = MARGIN_X + Math.round(CONTENT_WIDTH * 0.5)
	drawText(MARGIN_X + 12, metaY, `日期时间：${meta.dateTime}`, 9, '0.22 0.22 0.25')
	drawText(col2X, metaY, `会议时长：${meta.durationLabel}`, 9, '0.22 0.22 0.25')
	metaY -= 16
	drawText(MARGIN_X + 12, metaY, `会议场景：${meta.sceneLabel}`, 9, '0.22 0.22 0.25')
	drawText(
		col2X,
		metaY,
		`发言统计：${meta.turnCount} 段 · ${meta.charCount} 字`,
		9,
		'0.22 0.22 0.25',
	)
	metaY -= 18
	drawRule(MARGIN_X + 12, metaY + 10, PAGE_WIDTH - MARGIN_X - 12, 0.4, '0.88 0.88 0.91')
	for (const sl of wrappedSpeakers) {
		drawText(MARGIN_X + 12, metaY, sl, 9, '0.16 0.16 0.20')
		metaY -= 14
	}
	for (const tl of wrappedTags) {
		drawText(MARGIN_X + 12, metaY, tl, 8.8, '0.40 0.40 0.45')
		metaY -= 14
	}
	cursorY = cardBottomY - 16

	if (aiSummary && (aiSummary.summary || (aiSummary.highlights?.length ?? 0) > 0)) {
		drawSectionHeader('AI 摘要')
		if (aiSummary.headline) drawParagraphs(aiSummary.headline, 10.2, '0.40 0.28 0.90')
		if (aiSummary.summary) drawParagraphs(aiSummary.summary)
		if (aiSummary.summaryTranslation)
			drawParagraphs(aiSummary.summaryTranslation, 9, '0.40 0.42 0.48', 8)
		for (const item of aiSummary.highlights ?? []) {
			drawParagraphs(`• ${item}`, 9.4, '0.16 0.16 0.18', 6)
		}
		cursorY -= 6
	}

	if (sections.overview && reviewData.overview) {
		drawSectionHeader(meta.sectionTitles?.overview || '会议总览')
		drawParagraphs(reviewData.overview)
		if (reviewData.overviewTranslation)
			drawParagraphs(reviewData.overviewTranslation, 9, '0.40 0.42 0.48', 8)
		cursorY -= 6
	}

	if (sections.decisions && reviewData.decisions?.length > 0) {
		drawSectionHeader(meta.sectionTitles?.decisions || '关键决策')
		reviewData.decisions.forEach((d, idx) => {
			drawParagraphs(`${String(idx + 1).padStart(2, '0')}. ${d.text}`, 9.6)
			if (d.translation) drawParagraphs(d.translation, 8.8, '0.40 0.42 0.48', 14)
		})
		cursorY -= 6
	}

	if (sections.actions && reviewData.actions?.length > 0) {
		drawSectionHeader(meta.sectionTitles?.actions || '行动项')
		for (const a of reviewData.actions) {
			const owner = a.owner ? ` (@${a.owner})` : ''
			drawParagraphs(`${a.done ? '[x]' : '[ ]'} ${a.text}${owner}`, 9.6)
			if (a.translation) drawParagraphs(a.translation, 8.8, '0.40 0.42 0.48', 14)
		}
		cursorY -= 6
	}

	if (sections.risks && reviewData.risks?.length > 0) {
		drawSectionHeader(meta.sectionTitles?.risks || '风险与待确认')
		for (const r of reviewData.risks) {
			drawParagraphs(`• ${r.text}`, 9.6)
			if (r.translation) drawParagraphs(r.translation, 8.8, '0.40 0.42 0.48', 10)
		}
		cursorY -= 6
	}

	if (sections.transcript) {
		drawSectionHeader('会议逐字稿')
		const speakerColorMap = new Map(meta.speakers.map((s) => [s.name, s.colorRgb]))

		if (entries.length === 0) {
			drawParagraphs('暂无可导出的已完成发言逐字稿。', 9.6, '0.45 0.45 0.48')
		}

		let currentSection = ''
		for (let idx = 0; idx < entries.length; idx++) {
			const entry = entries[idx]
			const section = String(entry.section ?? '').trim()
			if (section && section !== currentSection) {
				currentSection = section
				const secLines = wrapEditorialText(currentSection, CONTENT_WIDTH - 14, 11)
				ensureSpace(secLines.length * 16 + 22)
				cursorY -= 4
				drawRect(
					MARGIN_X,
					cursorY - (secLines.length - 1) * 16 - 2,
					2.6,
					11 + (secLines.length - 1) * 16,
					'0.40 0.28 0.90',
				)
				for (const sl of secLines) {
					drawText(MARGIN_X + 10, cursorY, sl, 11, '0.10 0.10 0.12')
					cursorY -= 16
				}
				cursorY -= 4
			}

			const speaker = String(entry.speaker ?? '').trim() || '未知发言人'
			const colorRgb = speakerColorMap.get(speaker) ?? '0.40 0.28 0.90'
			const at = includeTimestamps ? String(entry.at ?? '').trim() : ''

			const speakerLines = wrapEditorialText(speaker, LEFT_COL_W - 10, 9.2)
			const textLines = wrapEditorialText(String(entry.text ?? '').trim(), RIGHT_COL_W, 9.8)
			const transLines =
				entry.translation && String(entry.translation).trim()
					? wrapEditorialText(String(entry.translation).trim(), RIGHT_COL_W - 10, 8.8)
					: []

			const textLineH = 15
			const transLineH = 13.5
			const leftMinH = speakerLines.length * 13 + (at ? 12 : 0)
			const minStartH = Math.max(leftMinH, Math.min(2, textLines.length) * textLineH + 10)
			ensureSpace(minStartH)

			let leftY = cursorY
			drawRect(MARGIN_X, leftY + 1, 3, 8, colorRgb)
			for (const spLine of speakerLines) {
				drawText(MARGIN_X + 7, leftY, spLine, 9.2, '0.10 0.10 0.12')
				leftY -= 13
			}
			if (at) {
				drawText(MARGIN_X + 7, leftY, at, 8, '0.45 0.45 0.48')
				leftY -= 12
			}

			let rightY = cursorY
			let continuedAcrossPage = false
			for (const line of textLines) {
				if (rightY - textLineH < MARGIN_BOTTOM) {
					startRunningPage()
					rightY = cursorY
					continuedAcrossPage = true
					drawText(MARGIN_X + 7, rightY, `${speaker}（续）`, 8.2, '0.45 0.45 0.48')
				}
				drawText(RIGHT_COL_X, rightY, line, 9.8, '0.14 0.14 0.16')
				rightY -= textLineH
			}

			if (transLines.length > 0) {
				rightY -= 3
				for (const tl of transLines) {
					if (rightY - transLineH < MARGIN_BOTTOM) {
						startRunningPage()
						rightY = cursorY
						continuedAcrossPage = true
					}
					drawRect(RIGHT_COL_X, rightY - 2, 1.8, 10, '0.68 0.78 0.86')
					drawText(RIGHT_COL_X + 8, rightY, tl, 8.8, '0.40 0.42 0.48')
					rightY -= transLineH
				}
			}

			cursorY = continuedAcrossPage ? rightY - 8 : Math.min(leftY, rightY) - 8
			if (idx < entries.length - 1) {
				drawRule(MARGIN_X, cursorY + 4, PAGE_WIDTH - MARGIN_X, 0.35, '0.90 0.90 0.92')
				cursorY -= 8
			}
		}
	}

	if (ops.length > 0) pages.push(ops)

	const totalPages = pages.length
	const pageStreamBytes = pages.map((pageOps, idx) => {
		const footerOps = [
			`0.89 0.89 0.92 RG 0.45 w ${MARGIN_X.toFixed(2)} 34.00 m ${(PAGE_WIDTH - MARGIN_X).toFixed(2)} 34.00 l S`,
			`0.45 0.45 0.48 rg BT /F1 8.00 Tf ${MARGIN_X.toFixed(2)} 20.00 Td ${utf16BeHex(`${brandTag} · Page ${idx + 1} / ${totalPages}`)} Tj ET`,
		]
		return deflateSync(Buffer.from([...pageOps, ...footerOps].join('\n'), 'ascii'))
	})

	const objects = []
	const pageObjIds = []
	objects.push('<< /Type /Catalog /Pages 2 0 R >>')
	objects.push('PAGES_PLACEHOLDER')
	objects.push(
		'<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [4 0 R] >>',
	)
	objects.push(
		'<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 /W [1 [500] 2 95 500] /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -143 1000 889] /ItalicAngle 0 /Ascent 889 /Descent -143 /CapHeight 700 /StemV 80 >> >>',
	)

	for (let p = 0; p < pageStreamBytes.length; p++) {
		const pageId = objects.length + 1
		const contentId = objects.length + 2
		pageObjIds.push(`${pageId} 0 R`)
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
		)
		objects.push({ stream: pageStreamBytes[p] })
	}

	objects[1] = `<< /Type /Pages /Kids [${pageObjIds.join(' ')}] /Count ${pageObjIds.length} >>`

	const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')]
	const offsets = [0]
	let cursorBytes = chunks[0].length

	for (let i = 0; i < objects.length; i++) {
		offsets.push(cursorBytes)
		const obj = objects[i]
		const id = i + 1
		let part
		if (typeof obj === 'string') {
			part = Buffer.from(`${id} 0 obj\n${obj}\nendobj\n`, 'latin1')
		} else {
			const header = Buffer.from(
				`${id} 0 obj\n<< /Length ${obj.stream.length} /Filter /FlateDecode >>\nstream\n`,
				'latin1',
			)
			const footer = Buffer.from('\nendstream\nendobj\n', 'latin1')
			part = Buffer.concat([header, obj.stream, footer])
		}
		chunks.push(part)
		cursorBytes += part.length
	}

	const xrefOffset = cursorBytes
	const xrefLines = [`xref\n0 ${objects.length + 1}`, '0000000000 65535 f ']
	for (let i = 1; i < offsets.length; i++) {
		xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `)
	}
	xrefLines.push(
		`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
	)
	chunks.push(Buffer.from(xrefLines.join('\n'), 'latin1'))

	return new Uint8Array(Buffer.concat(chunks))
}

export async function buildDocumentPdf({
	html = '',
	meta,
	aiSummary = null,
	reviewData = {},
	entries = [],
	sections = {},
	includeTimestamps = true,
}) {
	if (html) {
		const rendered = await renderHtmlToPdf(html)
		if (rendered) return rendered
	}
	return buildFallbackDocumentPdf({
		meta,
		aiSummary,
		reviewData,
		entries,
		sections,
		includeTimestamps,
	})
}
