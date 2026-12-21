export type MarkdownInlineToken =
	| { type: 'text'; text: string }
	| { type: 'code'; code: string }
	| { type: 'strong'; children: MarkdownInlineToken[] }
	| { type: 'em'; children: MarkdownInlineToken[] }
	| { type: 'del'; children: MarkdownInlineToken[] }
	| { type: 'link'; href: string; children: MarkdownInlineToken[] }

export interface MarkdownListItem {
	tokens: MarkdownInlineToken[]
	checked?: boolean
}

export type MarkdownBlock =
	| { type: 'heading'; level: 1 | 2 | 3 | 4; tokens: MarkdownInlineToken[] }
	| { type: 'paragraph'; lines: MarkdownInlineToken[][] }
	| { type: 'code'; lang: string; code: string }
	| { type: 'blockquote'; lines: MarkdownInlineToken[][] }
	| { type: 'list'; ordered: boolean; start: number; items: MarkdownListItem[] }
	| {
			type: 'table'
			headers: MarkdownInlineToken[][]
			alignments: Array<'left' | 'center' | 'right'>
			rows: MarkdownInlineToken[][][]
	  }
	| { type: 'hr' }

const SAFE_URL_RE = /^(?:https?:\/\/|mailto:)/i
const HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/
const FENCE_RE = /^```([A-Za-z0-9_+-]*)\s*$/
const HR_RE = /^(?:\s*[-*_]\s*){3,}$/
const UL_RE = /^\s*[-*+]\s+(.*)$/
const OL_RE = /^\s*(\d+)\.\s+(.*)$/
const TASK_RE = /^\[([ xX])\]\s+(.*)$/
const BLOCKQUOTE_RE = /^>\s?(.*)$/
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/

export function isSafeMarkdownHref(href: string): boolean {
	return SAFE_URL_RE.test(href.trim())
}

function splitTableRow(line: string): string[] {
	let trimmed = line.trim()
	if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
	if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
	return trimmed.split('|').map((cell) => cell.trim())
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'> {
	return splitTableRow(line).map((cell) => {
		const left = cell.startsWith(':')
		const right = cell.endsWith(':')
		if (left && right) return 'center'
		if (right) return 'right'
		return 'left'
	})
}

export function parseMarkdownInline(input: string, depth = 0): MarkdownInlineToken[] {
	if (!input) return []
	if (depth > 4) return [{ type: 'text', text: input }]

	const tokens: MarkdownInlineToken[] = []
	let textBuf = ''
	const flushText = () => {
		if (textBuf) {
			tokens.push({ type: 'text', text: textBuf })
			textBuf = ''
		}
	}

	let noBacktick = false
	let noRightBracket = false
	let noTripleStar = false
	let noDoubleStar = false
	let noDoubleUnder = false
	let noTilde = false
	let noSingleStar = false

	let i = 0
	while (i < input.length) {
		const ch = input[i] ?? ''

		// Escaped punctuation
		if (ch === '\\' && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!~|]/.test(input[i + 1] ?? '')) {
			textBuf += input[i + 1]
			i += 2
			continue
		}

		// Inline code: `code`
		if (ch === '`' && !noBacktick) {
			const closeIdx = input.indexOf('`', i + 1)
			if (closeIdx < 0) {
				noBacktick = true
			} else if (closeIdx > i + 1) {
				flushText()
				tokens.push({ type: 'code', code: input.slice(i + 1, closeIdx) })
				i = closeIdx + 1
				continue
			}
		}

		// Link: [label](href)
		if (ch === '[' && !noRightBracket) {
			const closeBracket = input.indexOf(']', i + 1)
			if (closeBracket < 0) {
				noRightBracket = true
			} else if (closeBracket > i + 1 && input[closeBracket + 1] === '(') {
				const closeParen = input.indexOf(')', closeBracket + 2)
				if (closeParen > closeBracket + 2) {
					const label = input.slice(i + 1, closeBracket)
					const href = input.slice(closeBracket + 2, closeParen).trim()
					if (isSafeMarkdownHref(href)) {
						flushText()
						tokens.push({
							type: 'link',
							href,
							children: parseMarkdownInline(label, depth + 1),
						})
						i = closeParen + 1
						continue
					}
				}
			}
		}

		// Bold + italic: ***text***
		if (!noTripleStar && input.startsWith('***', i)) {
			const closeIdx = input.indexOf('***', i + 3)
			if (closeIdx < 0) {
				noTripleStar = true
			} else if (closeIdx > i + 3) {
				flushText()
				tokens.push({
					type: 'strong',
					children: [
						{ type: 'em', children: parseMarkdownInline(input.slice(i + 3, closeIdx), depth + 1) },
					],
				})
				i = closeIdx + 3
				continue
			}
		}

		// Bold: **text** or __text__
		if (
			(!noDoubleStar && input.startsWith('**', i)) ||
			(!noDoubleUnder && input.startsWith('__', i))
		) {
			const marker = input.slice(i, i + 2)
			const closeIdx = input.indexOf(marker, i + 2)
			if (closeIdx < 0) {
				if (marker === '**') noDoubleStar = true
				else noDoubleUnder = true
			} else if (closeIdx > i + 2) {
				flushText()
				tokens.push({
					type: 'strong',
					children: parseMarkdownInline(input.slice(i + 2, closeIdx), depth + 1),
				})
				i = closeIdx + 2
				continue
			}
		}

		// Strikethrough: ~~text~~
		if (!noTilde && input.startsWith('~~', i)) {
			const closeIdx = input.indexOf('~~', i + 2)
			if (closeIdx < 0) {
				noTilde = true
			} else if (closeIdx > i + 2) {
				flushText()
				tokens.push({
					type: 'del',
					children: parseMarkdownInline(input.slice(i + 2, closeIdx), depth + 1),
				})
				i = closeIdx + 2
				continue
			}
		}

		// Italic: *text* (avoid matching mid-word underscores)
		if (!noSingleStar && ch === '*' && input[i + 1] !== ' ' && input[i + 1] !== '*') {
			const closeIdx = input.indexOf('*', i + 1)
			if (closeIdx < 0) {
				noSingleStar = true
			} else if (closeIdx > i + 1 && input[closeIdx - 1] !== ' ') {
				flushText()
				tokens.push({
					type: 'em',
					children: parseMarkdownInline(input.slice(i + 1, closeIdx), depth + 1),
				})
				i = closeIdx + 1
				continue
			}
		}

		textBuf += ch
		i += 1
	}

	flushText()
	return tokens
}

function isBlockBoundary(lines: readonly string[], index: number): boolean {
	const line = lines[index] ?? ''
	const trimmed = line.trim()
	if (!trimmed) return true
	if (FENCE_RE.test(trimmed)) return true
	if (HEADING_RE.test(trimmed)) return true
	if (HR_RE.test(trimmed)) return true
	if (BLOCKQUOTE_RE.test(trimmed)) return true
	if (UL_RE.test(line) || OL_RE.test(line)) return true
	if (line.includes('|') && index + 1 < lines.length && TABLE_SEP_RE.test(lines[index + 1] ?? '')) {
		return true
	}
	return false
}

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
	const normalized = input.replace(/\r\n?/g, '\n')
	if (!normalized.trim()) return []
	const lines = normalized.split('\n')
	const blocks: MarkdownBlock[] = []

	let i = 0
	while (i < lines.length) {
		const raw = lines[i] ?? ''
		const trimmed = raw.trim()
		if (!trimmed) {
			i += 1
			continue
		}

		// Fenced code block
		const fenceMatch = FENCE_RE.exec(trimmed)
		if (fenceMatch) {
			const lang = fenceMatch[1] ?? ''
			const codeLines: string[] = []
			i += 1
			while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
				codeLines.push(lines[i] ?? '')
				i += 1
			}
			if (i < lines.length) i += 1
			blocks.push({ type: 'code', lang, code: codeLines.join('\n') })
			continue
		}

		// Heading
		const headingMatch = HEADING_RE.exec(trimmed)
		if (headingMatch) {
			const level = Math.min(4, Math.max(1, (headingMatch[1] ?? '#').length)) as 1 | 2 | 3 | 4
			blocks.push({
				type: 'heading',
				level,
				tokens: parseMarkdownInline(headingMatch[2] ?? ''),
			})
			i += 1
			continue
		}

		// Horizontal rule
		if (HR_RE.test(trimmed)) {
			blocks.push({ type: 'hr' })
			i += 1
			continue
		}

		// GFM pipe table
		if (raw.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1] ?? '')) {
			const headers = splitTableRow(raw).map((cell) => parseMarkdownInline(cell))
			const alignments = parseTableAlignments(lines[i + 1] ?? '')
			i += 2
			const rows: MarkdownInlineToken[][][] = []
			while (i < lines.length) {
				const rowLine = lines[i] ?? ''
				if (!rowLine.trim() || !rowLine.includes('|')) break
				rows.push(splitTableRow(rowLine).map((cell) => parseMarkdownInline(cell)))
				i += 1
			}
			blocks.push({ type: 'table', headers, alignments, rows })
			continue
		}

		// Blockquote
		if (BLOCKQUOTE_RE.test(trimmed)) {
			const quoteLines: MarkdownInlineToken[][] = []
			while (i < lines.length) {
				const m = BLOCKQUOTE_RE.exec((lines[i] ?? '').trim())
				if (!m) break
				quoteLines.push(parseMarkdownInline(m[1] ?? ''))
				i += 1
			}
			blocks.push({ type: 'blockquote', lines: quoteLines })
			continue
		}

		// Unordered list
		if (UL_RE.test(raw)) {
			const items: MarkdownListItem[] = []
			while (i < lines.length) {
				const m = UL_RE.exec(lines[i] ?? '')
				if (!m) break
				const body = (m[1] ?? '').trim()
				const task = TASK_RE.exec(body)
				if (task) {
					items.push({
						checked: (task[1] ?? '').toLowerCase() === 'x',
						tokens: parseMarkdownInline(task[2] ?? ''),
					})
				} else {
					items.push({ tokens: parseMarkdownInline(body) })
				}
				i += 1
			}
			blocks.push({ type: 'list', ordered: false, start: 1, items })
			continue
		}

		// Ordered list
		const olStart = OL_RE.exec(raw)
		if (olStart) {
			const start = Math.max(1, Number(olStart[1] ?? 1))
			const items: MarkdownListItem[] = []
			while (i < lines.length) {
				const m = OL_RE.exec(lines[i] ?? '')
				if (!m) break
				items.push({ tokens: parseMarkdownInline((m[2] ?? '').trim()) })
				i += 1
			}
			blocks.push({ type: 'list', ordered: true, start, items })
			continue
		}

		// Paragraph (collect consecutive non-boundary lines)
		const paraLines: MarkdownInlineToken[][] = []
		while (i < lines.length && !isBlockBoundary(lines, i)) {
			paraLines.push(parseMarkdownInline((lines[i] ?? '').trim()))
			i += 1
		}
		if (paraLines.length > 0) {
			blocks.push({ type: 'paragraph', lines: paraLines })
		}
	}

	return blocks
}
