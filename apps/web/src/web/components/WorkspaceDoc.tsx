import { Checkbox } from 'glisse'
import { ChevronRight, MessageSquarePlus } from 'lucide-react'
import type { ExecutiveSummary, TimelineNode, WorkspaceBlock } from '../../shared/types.ts'

export type NoteHandler = (targetId: string, quote: string, element: HTMLElement) => void

function NoteButton({
	targetId,
	quote,
	onNote,
}: {
	targetId: string
	quote: string
	onNote: NoteHandler
}) {
	return (
		<button
			type="button"
			className="block-note"
			aria-label="写 Note"
			title="写 Note"
			onClick={(event) => onNote(targetId, quote, event.currentTarget)}
		>
			<MessageSquarePlus strokeWidth={1.75} />
		</button>
	)
}

function blockQuote(block: WorkspaceBlock): string {
	if (block.type === 'markdown') return block.content.slice(0, 60)
	if (block.type === 'list') {
		return block.items
			.map((item) => item.text)
			.join('；')
			.slice(0, 60)
	}
	if (block.type === 'diagram') return `图表：${block.caption}`
	return `线框图：${block.title}`
}

function BlockView({ block }: { block: WorkspaceBlock }) {
	if (block.type === 'markdown') return <p>{block.content}</p>
	if (block.type === 'list') {
		return (
			<ul className={`doc-list ${block.style}`}>
				{block.items.map((item, idx) => (
					<li key={`${item.text}-${String(idx)}`} className={item.checked ? 'checked' : ''}>
						{block.style === 'checklist' ? <span className="tick" aria-hidden="true" /> : null}
						<span>{item.text}</span>
					</li>
				))}
			</ul>
		)
	}
	if (block.type === 'diagram') {
		const steps = block.steps.length > 0 ? block.steps : [block.caption]
		return (
			<figure className="flow">
				<div className="flow-track">
					{steps.map((step, index) => (
						<span key={`${step}-${String(index)}`} className="flow-step-wrap">
							{index > 0 ? <ChevronRight className="flow-arrow" strokeWidth={1.75} /> : null}
							<span className="flow-step">{step}</span>
						</span>
					))}
				</div>
				<figcaption>Mermaid · {block.caption}</figcaption>
			</figure>
		)
	}
	return (
		<figure className="wire">
			<div className="wire-frame">
				<div className="wire-side">
					<i />
					<i />
					<i />
				</div>
				<div className="wire-main">
					<b />
					<i />
					<i />
					<i className="short" />
				</div>
				<div className="wire-file">
					<span>UI</span>
				</div>
			</div>
			<figcaption>线框图 · {block.title}</figcaption>
		</figure>
	)
}

export function WorkspaceDoc({
	nodes,
	summary,
	focus,
	onToggle,
	onNote,
}: {
	nodes: TimelineNode[]
	summary: ExecutiveSummary
	focus: string | null
	onToggle: (id: string) => void
	onNote: NoteHandler
}) {
	return (
		<div className="doc">
			<section
				className={`summary ${focus === 'summary' ? 'flash' : ''}`}
				data-target="workspace:summary"
			>
				<NoteButton targetId="summary" quote={summary.overview || '全局总览'} onNote={onNote} />
				<h3 className="eyebrow">全局总览</h3>
				<p className="summary-lede">
					{summary.overview || '正在监听双轨转录，AI 将随讨论演进自动提炼总览、关键决策与待办事项…'}
				</p>
				<div className="summary-cols">
					<div>
						<h4>关键决策</h4>
						<ol className="decisions">
							{summary.decisions.length === 0 ? (
								<li className="dim">等待识别明确结论…</li>
							) : (
								summary.decisions.map((decision) => <li key={decision}>{decision}</li>)
							)}
						</ol>
					</div>
					<div>
						<h4>Action Items</h4>
						<ul className="actions">
							{summary.actions.length === 0 ? (
								<li className="dim">暂无待办项</li>
							) : (
								summary.actions.map((item) => (
									<li key={item.id} className={item.done ? 'done' : ''}>
										<div className="action-label">
											<Checkbox
												aria-label={item.text}
												checked={item.done}
												onCheckedChange={() => onToggle(item.id)}
											/>
											<span>{item.text}</span>
										</div>
										{item.owner ? <span className="owner">@{item.owner}</span> : null}
									</li>
								))
							)}
						</ul>
					</div>
				</div>
			</section>

			<ol className="timeline">
				{nodes.map((node) => (
					<li key={node.id} className={`node ${focus === node.id ? 'flash' : ''}`}>
						<div className="node-head" data-target={`workspace:${node.id}`}>
							<span className="node-time mono">{node.time}</span>
							<h3>{node.title}</h3>
							<NoteButton targetId={node.id} quote={node.title} onNote={onNote} />
						</div>
						{node.blocks.map((block) => (
							<div
								key={block.id}
								className={`block ${block.type} ${focus === block.id ? 'flash' : ''}`}
								data-target={`workspace:${block.id}`}
							>
								<BlockView block={block} />
								<span className="block-rev mono">rev {block.revision}</span>
								<NoteButton targetId={block.id} quote={blockQuote(block)} onNote={onNote} />
							</div>
						))}
					</li>
				))}
			</ol>
		</div>
	)
}
