import { deflateSync } from 'node:zlib'

const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
const MARGIN_X = 48
const MARGIN_TOP = 54
const MARGIN_BOTTOM = 52
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2

function utf16BeHex(str) {
	let hex = ''
	for (let i = 0; i < str.length; i++) {
		hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
	}
	return `<${hex}>`
}

function stripInlineMarkdown(text) {
	return String(text ?? '')
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/__([^_]+)__/g, '$1')
		.replace(/~~([^~]+)~~/g, '$1')
		.replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,!?;:，。！？])/g, '$1$2')
		.replace(/\\([\\`*_{}[\]()#+\-.!~|])/g, '$1')
		.trim()
}

function charWidth(ch, fontSize) {
	const code = ch.charCodeAt(0)
	if (code >= 0x20 && code <= 0x7e) {
		return fontSize * 0.52
	}
	return fontSize
}

function wrapText(text, maxWidth, fontSize) {
	const clean = String(text ?? '')
		.replace(/\r?\n/g, ' ')
		.trim()
	if (!clean) return ['']
	const lines = []
	let cur = ''
	let curW = 0
	for (let i = 0; i < clean.length; i++) {
		const ch = clean[i]
		const w = charWidth(ch, fontSize)
		if (curW + w > maxWidth && cur.length > 0) {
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
	return lines.length > 0 ? lines : ['']
}

function splitTableCells(line) {
	let trimmed = line.trim()
	if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
	if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
	return trimmed.split('|').map((cell) => stripInlineMarkdown(cell))
}

function parseMarkdownForPdf(markdown) {
	const lines = String(markdown ?? '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
	const blocks = []
	const tableSepRe = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/

	let i = 0
	while (i < lines.length) {
		const raw = lines[i] ?? ''
		const trimmed = raw.trim()
		if (!trimmed) {
			i++
			continue
		}

		// Fenced code block
		if (trimmed.startsWith('```')) {
			i++
			const codeLines = []
			while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
				codeLines.push(lines[i] ?? '')
				i++
			}
			if (i < lines.length) i++
			blocks.push({ type: 'code', lines: codeLines })
			continue
		}

		// Horizontal rule
		if (/^(?:\s*[-*_]\s*){3,}$/.test(trimmed)) {
			blocks.push({ type: 'hr' })
			i++
			continue
		}

		// Heading
		const hm = /^(#{1,4})\s+(.+?)\s*#*$/.exec(trimmed)
		if (hm) {
			blocks.push({
				type: 'heading',
				level: Math.min(4, hm[1].length),
				text: stripInlineMarkdown(hm[2]),
			})
			i++
			continue
		}

		// Pipe table
		if (raw.includes('|') && i + 1 < lines.length && tableSepRe.test(lines[i + 1] ?? '')) {
			const headers = splitTableCells(raw)
			i += 2
			const rows = []
			while (i < lines.length) {
				const rl = lines[i] ?? ''
				if (!rl.trim() || !rl.includes('|')) break
				rows.push(splitTableCells(rl))
				i++
			}
			blocks.push({ type: 'table', headers, rows })
			continue
		}

		// Blockquote
		if (/^>\s?/.test(trimmed)) {
			const qLines = []
			while (i < lines.length && /^>\s?/.test((lines[i] ?? '').trim())) {
				qLines.push(stripInlineMarkdown((lines[i] ?? '').trim().replace(/^>\s?/, '')))
				i++
			}
			blocks.push({ type: 'blockquote', text: qLines.join(' ') })
			continue
		}

		// Unordered list or checklist
		const ulm = /^\s*[-*+]\s+(.*)$/.exec(raw)
		if (ulm) {
			const items = []
			while (i < lines.length) {
				const m = /^\s*[-*+]\s+(.*)$/.exec(lines[i] ?? '')
				if (!m) break
				const body = m[1].trim()
				const task = /^\[([ xX])\]\s+(.*)$/.exec(body)
				if (task) {
					items.push({
						prefix: task[1].toLowerCase() === 'x' ? '[x]' : '[ ]',
						text: stripInlineMarkdown(task[2]),
					})
				} else {
					items.push({ prefix: '•', text: stripInlineMarkdown(body) })
				}
				i++
			}
			blocks.push({ type: 'list', items })
			continue
		}

		// Ordered list
		const olm = /^\s*(\d+)\.\s+(.*)$/.exec(raw)
		if (olm) {
			const items = []
			while (i < lines.length) {
				const m = /^\s*(\d+)\.\s+(.*)$/.exec(lines[i] ?? '')
				if (!m) break
				items.push({ prefix: `${m[1]}.`, text: stripInlineMarkdown(m[2]) })
				i++
			}
			blocks.push({ type: 'list', items })
			continue
		}

		// Paragraph
		const pLines = []
		while (i < lines.length) {
			const l = lines[i] ?? ''
			const lt = l.trim()
			if (
				!lt ||
				lt.startsWith('```') ||
				/^(#{1,4})\s+/.test(lt) ||
				/^(?:\s*[-*_]\s*){3,}$/.test(lt) ||
				/^>\s?/.test(lt) ||
				/^\s*[-*+]\s+/.test(l) ||
				/^\s*\d+\.\s+/.test(l)
			) {
				break
			}
			pLines.push(stripInlineMarkdown(lt))
			i++
		}
		if (pLines.length > 0) {
			blocks.push({ type: 'paragraph', text: pLines.join(' ') })
		}
	}

	return blocks
}

export function buildMeetingPdf({ title, subtitle = '', markdown = '' }) {
	const pages = []
	let ops = []
	let cursorY = PAGE_HEIGHT - MARGIN_TOP

	const pushPage = () => {
		if (ops.length > 0) {
			pages.push(ops)
		}
		ops = []
		cursorY = PAGE_HEIGHT - MARGIN_TOP
	}

	const ensureSpace = (neededPt) => {
		if (cursorY - neededPt < MARGIN_BOTTOM) {
			pushPage()
		}
	}

	const drawText = (x, y, text, fontSize, rgb = '0.12 0.14 0.18') => {
		if (!text) return
		ops.push(
			`${rgb} rg BT /F1 ${fontSize.toFixed(2)} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${utf16BeHex(text)} Tj ET`,
		)
	}

	const drawRect = (x, y, w, h, rgb) => {
		ops.push(`${rgb} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`)
	}

	const drawRule = (x1, y, x2, width = 0.6, rgb = '0.84 0.86 0.90') => {
		ops.push(
			`${rgb} RG ${width.toFixed(2)} w ${x1.toFixed(2)} ${y.toFixed(2)} m ${x2.toFixed(2)} ${y.toFixed(2)} l S`,
		)
	}

	// Cover header bar & document title
	drawRect(MARGIN_X, PAGE_HEIGHT - 36, CONTENT_WIDTH, 3.5, '0.88 0.11 0.28')
	const titleLines = wrapText(title || 'Rosō 会议报告', CONTENT_WIDTH, 18)
	for (const tl of titleLines) {
		ensureSpace(24)
		drawText(MARGIN_X, cursorY, tl, 18, '0.09 0.11 0.15')
		cursorY -= 24
	}
	if (subtitle) {
		for (const sl of wrapText(subtitle, CONTENT_WIDTH, 9.5)) {
			ensureSpace(14)
			drawText(MARGIN_X, cursorY, sl, 9.5, '0.42 0.45 0.52')
			cursorY -= 14
		}
	}
	cursorY -= 4
	drawRule(MARGIN_X, cursorY, PAGE_WIDTH - MARGIN_X, 0.75, '0.84 0.86 0.90')
	cursorY -= 16

	const blocks = parseMarkdownForPdf(markdown)
	for (const block of blocks) {
		if (block.type === 'hr') {
			ensureSpace(14)
			cursorY -= 4
			drawRule(MARGIN_X, cursorY, PAGE_WIDTH - MARGIN_X, 0.5, '0.86 0.88 0.92')
			cursorY -= 10
			continue
		}

		if (block.type === 'heading') {
			const fontSize = block.level === 1 ? 15 : block.level === 2 ? 13 : 11.5
			const lineH = fontSize + 6
			const wrapped = wrapText(block.text, CONTENT_WIDTH - 10, fontSize)
			ensureSpace(wrapped.length * lineH + 10)
			cursorY -= 6
			if (block.level <= 2) {
				drawRect(
					MARGIN_X,
					cursorY - (wrapped.length - 1) * lineH - 2,
					2.5,
					fontSize + (wrapped.length - 1) * lineH,
					'0.88 0.11 0.28',
				)
			}
			for (const line of wrapped) {
				drawText(MARGIN_X + (block.level <= 2 ? 9 : 0), cursorY, line, fontSize, '0.09 0.11 0.15')
				cursorY -= lineH
			}
			cursorY -= 3
			continue
		}

		if (block.type === 'paragraph') {
			const fontSize = 10.5
			const lineH = 16
			for (const line of wrapText(block.text, CONTENT_WIDTH, fontSize)) {
				ensureSpace(lineH)
				drawText(MARGIN_X, cursorY, line, fontSize, '0.16 0.18 0.23')
				cursorY -= lineH
			}
			cursorY -= 6
			continue
		}

		if (block.type === 'list') {
			const fontSize = 10.5
			const lineH = 16
			const indent = 16
			for (const item of block.items) {
				const wrapped = wrapText(item.text, CONTENT_WIDTH - indent, fontSize)
				ensureSpace(wrapped.length * lineH)
				drawText(MARGIN_X + 2, cursorY, item.prefix, fontSize, '0.88 0.11 0.28')
				for (const line of wrapped) {
					drawText(MARGIN_X + indent, cursorY, line, fontSize, '0.16 0.18 0.23')
					cursorY -= lineH
				}
				cursorY -= 2
			}
			cursorY -= 5
			continue
		}

		if (block.type === 'blockquote') {
			const fontSize = 10
			const lineH = 15
			const wrapped = wrapText(block.text, CONTENT_WIDTH - 18, fontSize)
			const boxH = wrapped.length * lineH + 8
			ensureSpace(boxH)
			drawRect(MARGIN_X, cursorY - boxH + 12, CONTENT_WIDTH, boxH, '0.96 0.97 0.98')
			drawRect(MARGIN_X, cursorY - boxH + 12, 2.5, boxH, '0.45 0.50 0.60')
			for (const line of wrapped) {
				drawText(MARGIN_X + 12, cursorY, line, fontSize, '0.32 0.36 0.44')
				cursorY -= lineH
			}
			cursorY -= 8
			continue
		}

		if (block.type === 'code') {
			const fontSize = 9.5
			const lineH = 14
			const wrappedLines = []
			for (const rawLine of block.lines) {
				wrappedLines.push(...wrapText(rawLine, CONTENT_WIDTH - 20, fontSize))
			}
			if (wrappedLines.length === 0) wrappedLines.push('')
			const boxH = wrappedLines.length * lineH + 10
			ensureSpace(Math.min(boxH, 160))
			for (const line of wrappedLines) {
				ensureSpace(lineH + 6)
				drawRect(MARGIN_X, cursorY - 3, CONTENT_WIDTH, lineH, '0.95 0.96 0.97')
				drawText(MARGIN_X + 10, cursorY, line, fontSize, '0.18 0.22 0.29')
				cursorY -= lineH
			}
			cursorY -= 8
			continue
		}

		if (block.type === 'table') {
			const fontSize = 9.5
			const lineH = 15
			const formatRow = (cells) => cells.join('  |  ')
			const headerWrapped = wrapText(formatRow(block.headers), CONTENT_WIDTH - 12, fontSize)
			ensureSpace(headerWrapped.length * lineH + 8)
			drawRect(
				MARGIN_X,
				cursorY - (headerWrapped.length - 1) * lineH - 4,
				CONTENT_WIDTH,
				headerWrapped.length * lineH + 4,
				'0.93 0.95 0.97',
			)
			for (const hl of headerWrapped) {
				drawText(MARGIN_X + 6, cursorY, hl, fontSize, '0.10 0.12 0.18')
				cursorY -= lineH
			}
			for (const row of block.rows) {
				const rw = wrapText(formatRow(row), CONTENT_WIDTH - 12, fontSize)
				ensureSpace(rw.length * lineH + 4)
				for (const rl of rw) {
					drawText(MARGIN_X + 6, cursorY, rl, fontSize, '0.20 0.24 0.30')
					cursorY -= lineH
				}
				drawRule(MARGIN_X, cursorY + 11, PAGE_WIDTH - MARGIN_X, 0.35, '0.90 0.92 0.95')
			}
			cursorY -= 6
		}
	}

	pushPage()

	// Add page footers to every page
	const totalPages = pages.length
	const pageStreamBytes = pages.map((pageOps, idx) => {
		const footerOps = [
			`0.88 0.90 0.93 RG 0.5 w ${MARGIN_X.toFixed(2)} 34.00 m ${(PAGE_WIDTH - MARGIN_X).toFixed(2)} 34.00 l S`,
			`0.48 0.52 0.58 rg BT /F1 8.50 Tf ${MARGIN_X.toFixed(2)} 20.00 Td ${utf16BeHex(`Rosō Meeting Report · Page ${idx + 1} / ${totalPages}`)} Tj ET`,
		]
		const content = [...pageOps, ...footerOps].join('\n')
		return deflateSync(Buffer.from(content, 'ascii'))
	})

	// Assemble PDF objects
	const objects = []
	const pageObjIds = []
	// 1: Catalog, 2: Pages, 3: Type0 CIDFont (STSong-Light), 4: Descendant CIDFontType0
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
