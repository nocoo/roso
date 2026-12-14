import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isSafeMarkdownHref, parseMarkdownBlocks, parseMarkdownInline } from './markdown.ts'

describe('markdown parser (shared)', () => {
	it('parses inline formatting, code, links, escapes, and rejects unsafe hrefs', () => {
		assert.equal(isSafeMarkdownHref('https://hexly.ai'), true)
		assert.equal(isSafeMarkdownHref('http://example.com'), true)
		assert.equal(isSafeMarkdownHref('mailto:hi@hexly.ai'), true)
		assert.equal(isSafeMarkdownHref('javascript:alert(1)'), false)
		assert.equal(isSafeMarkdownHref('data:text/html,<h1>x</h1>'), false)

		assert.deepEqual(parseMarkdownInline(''), [])

		const tokens = parseMarkdownInline(
			'结论：**核心**、*重点*、***强调***、~~旧方案~~、`npm test`、[文档](https://hexly.ai) 和 [坏链接](javascript:alert(1)) \\*转义\\*',
		)
		assert.ok(tokens.some((t) => t.type === 'strong' && t.children[0]?.type === 'text'))
		assert.ok(tokens.some((t) => t.type === 'em'))
		assert.ok(tokens.some((t) => t.type === 'strong' && t.children[0]?.type === 'em'))
		assert.ok(tokens.some((t) => t.type === 'del'))
		assert.ok(tokens.some((t) => t.type === 'code' && t.code === 'npm test'))
		assert.ok(tokens.some((t) => t.type === 'link' && t.href === 'https://hexly.ai'))
		assert.equal(
			tokens.some((t) => t.type === 'link' && t.href.startsWith('javascript:')),
			false,
		)
		assert.ok(tokens.some((t) => t.type === 'text' && t.text.includes('*转义*')))

		// Depth guard returns plain text without stack overflow
		assert.deepEqual(parseMarkdownInline('**deep**', 5), [{ type: 'text', text: '**deep**' }])
	})

	it('parses headings, lists, checklists, tables, blockquotes, code fences, hr, and paragraphs', () => {
		assert.deepEqual(parseMarkdownBlocks('   \n  '), [])

		const md = [
			'## 关键结论',
			'',
			'第一行内容',
			'第二行补充',
			'',
			'- 普通条目',
			'- [x] 已完成任务',
			'- [ ] 待办任务',
			'',
			'2. 第二步',
			'3. 第三步',
			'',
			'> 引用第一行',
			'> 引用第二行',
			'',
			'| 模块 | 状态 | 耗时 |',
			'| :--- | :---: | ---: |',
			'| STT | 正常 | 120ms |',
			'',
			'```ts',
			'const ok = true',
			'```',
			'',
			'---',
		].join('\r\n')

		const blocks = parseMarkdownBlocks(md)
		assert.deepEqual(
			blocks.map((b) => b.type),
			['heading', 'paragraph', 'list', 'list', 'blockquote', 'table', 'code', 'hr'],
		)

		const heading = blocks[0]
		assert.equal(heading?.type, 'heading')
		if (heading?.type === 'heading') assert.equal(heading.level, 2)

		const para = blocks[1]
		assert.equal(para?.type, 'paragraph')
		if (para?.type === 'paragraph') assert.equal(para.lines.length, 2)

		const ul = blocks[2]
		assert.equal(ul?.type, 'list')
		if (ul?.type === 'list') {
			assert.equal(ul.ordered, false)
			assert.equal(ul.items[0]?.checked, undefined)
			assert.equal(ul.items[1]?.checked, true)
			assert.equal(ul.items[2]?.checked, false)
		}

		const ol = blocks[3]
		assert.equal(ol?.type, 'list')
		if (ol?.type === 'list') {
			assert.equal(ol.ordered, true)
			assert.equal(ol.start, 2)
			assert.equal(ol.items.length, 2)
		}

		const quote = blocks[4]
		assert.equal(quote?.type, 'blockquote')
		if (quote?.type === 'blockquote') assert.equal(quote.lines.length, 2)

		const table = blocks[5]
		assert.equal(table?.type, 'table')
		if (table?.type === 'table') {
			assert.deepEqual(table.alignments, ['left', 'center', 'right'])
			assert.equal(table.headers.length, 3)
			assert.equal(table.rows.length, 1)
		}

		const code = blocks[6]
		assert.equal(code?.type, 'code')
		if (code?.type === 'code') {
			assert.equal(code.lang, 'ts')
			assert.equal(code.code, 'const ok = true')
		}

		// Tight block transitions without blank lines + unclosed markers & unclosed code fence
		const tight = [
			'段落文本 `未闭合 **未闭合 ~~未闭合 * 未闭合 [label](https://ok.test',
			'### 紧跟标题',
			'段落二',
			'---',
			'段落三',
			'> 紧跟引用',
			'段落四',
			'- 紧跟列表',
			'段落五',
			'1. 紧跟有序',
			'段落六',
			'| A | B |',
			'| - - - | --- |',
			'段落七',
			'| H1 | H2 |',
			'| --- | --- |',
			'| v1 | v2 |',
			'段落八',
			'```',
			'unclosed code',
		].join('\n')
		const tightBlocks = parseMarkdownBlocks(tight)
		assert.ok(tightBlocks.some((b) => b.type === 'code' && b.code === 'unclosed code'))
		assert.ok(tightBlocks.some((b) => b.type === 'table' && b.rows.length === 1))
	})
})
