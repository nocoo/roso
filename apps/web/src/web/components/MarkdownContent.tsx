import { Code, CodeBlock } from '@nocoo/basalt/components/code'
import { Link } from '@nocoo/basalt/components/link'
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@nocoo/basalt/components/table'
import { Fragment, memo, type ReactNode, useMemo } from 'react'
import {
	type MarkdownBlock,
	type MarkdownInlineToken,
	parseMarkdownBlocks,
} from '../../shared/markdown.ts'

function renderInline(tokens: readonly MarkdownInlineToken[], keyPrefix: string): ReactNode[] {
	return tokens.map((token, idx) => {
		const key = `${keyPrefix}-${String(idx)}`
		switch (token.type) {
			case 'text':
				return <Fragment key={key}>{token.text}</Fragment>
			case 'code':
				return (
					<Code key={key} className="text-basalt-md">
						{token.code}
					</Code>
				)
			case 'strong':
				return <strong key={key}>{renderInline(token.children, key)}</strong>
			case 'em':
				return <em key={key}>{renderInline(token.children, key)}</em>
			case 'del':
				return <del key={key}>{renderInline(token.children, key)}</del>
			case 'link':
				return (
					<Link key={key} href={token.href} target="_blank" rel="noopener noreferrer">
						{renderInline(token.children, key)}
					</Link>
				)
			default:
				return null
		}
	})
}

function renderLines(lines: readonly MarkdownInlineToken[][], keyPrefix: string): ReactNode[] {
	return lines.map((line, idx) => (
		<Fragment key={`${keyPrefix}-l${String(idx)}`}>
			{idx > 0 ? <br /> : null}
			{renderInline(line, `${keyPrefix}-l${String(idx)}`)}
		</Fragment>
	))
}

const COMPACT_CELL_RE = /^[\d:/.-]{2,16}$/

function isCompactTableCell(tokens: readonly MarkdownInlineToken[]): boolean {
	if (tokens.length !== 1) return false
	const first = tokens[0]
	return first?.type === 'text' && COMPACT_CELL_RE.test(first.text.trim())
}

function renderBlock(block: MarkdownBlock, idx: number): ReactNode {
	const key = `md-b${String(idx)}`
	switch (block.type) {
		case 'heading': {
			const children = renderInline(block.tokens, key)
			if (block.level === 1) {
				return (
					<h2 key={key} data-md-level="1">
						{children}
					</h2>
				)
			}
			if (block.level === 2) {
				return (
					<h3 key={key} data-md-level="2">
						{children}
					</h3>
				)
			}
			if (block.level === 3) {
				return (
					<h4 key={key} data-md-level="3">
						{children}
					</h4>
				)
			}
			return <h5 key={key}>{children}</h5>
		}
		case 'paragraph':
			return <p key={key}>{renderLines(block.lines, key)}</p>
		case 'code':
			return (
				<CodeBlock key={key} title={block.lang || undefined} className="my-2">
					{block.code}
				</CodeBlock>
			)
		case 'blockquote':
			return <blockquote key={key}>{renderLines(block.lines, key)}</blockquote>
		case 'hr':
			return <hr key={key} />
		case 'list': {
			const items = block.items.map((item, itemIdx) => {
				const itemKey = `${key}-i${String(itemIdx)}`
				return (
					<li key={itemKey} className={item.checked !== undefined ? 'roso-md-task' : undefined}>
						{item.checked !== undefined ? (
							<span className="roso-md-task-box" aria-hidden="true">
								{item.checked ? '✓' : '○'}
							</span>
						) : null}
						<span
							className={item.checked ? 'text-basalt-muted-foreground line-through' : undefined}
						>
							{renderInline(item.tokens, itemKey)}
						</span>
					</li>
				)
			})
			if (block.ordered) {
				return (
					<ol key={key} start={block.start}>
						{items}
					</ol>
				)
			}
			return <ul key={key}>{items}</ul>
		}
		case 'table':
			return (
				<div key={key} className="roso-md-table-wrap">
					<Table density="compact">
						<TableHeader>
							<TableRow>
								{block.headers.map((cell, cIdx) => (
									<TableHead
										key={`${key}-h${String(cIdx)}`}
										className="whitespace-nowrap"
										style={{ textAlign: block.alignments[cIdx] ?? 'left' }}
									>
										{renderInline(cell, `${key}-h${String(cIdx)}`)}
									</TableHead>
								))}
							</TableRow>
						</TableHeader>
						<TableBody>
							{block.rows.map((row, rIdx) => (
								<TableRow key={`${key}-r${String(rIdx)}`}>
									{row.map((cell, cIdx) => (
										<TableCell
											key={`${key}-r${String(rIdx)}-c${String(cIdx)}`}
											className={
												isCompactTableCell(cell) ? 'whitespace-nowrap tabular-nums' : undefined
											}
											style={{ textAlign: block.alignments[cIdx] ?? 'left' }}
										>
											{renderInline(cell, `${key}-r${String(rIdx)}-c${String(cIdx)}`)}
										</TableCell>
									))}
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			)
	}
}

export const MarkdownContent = memo(function MarkdownContent({
	content,
	className,
}: {
	content: string
	className?: string
}) {
	const blocks = useMemo(() => parseMarkdownBlocks(content), [content])
	if (blocks.length === 0) return null
	return (
		<div className={className ? `roso-markdown ${className}` : 'roso-markdown'}>
			{blocks.map((block, idx) => renderBlock(block, idx))}
		</div>
	)
})
