import { Checkbox } from 'glisse'
import { Building2, ChevronRight, FolderKanban, MessageSquarePlus, Tag, User } from 'lucide-react'
import type {
	ExecutiveSummary,
	TimelineNode,
	WorkspaceBlock,
	WorkspaceEntity,
	WorkspaceEntityKind,
} from '../../shared/types.ts'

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

function EntityKindIcon({ kind }: { kind: WorkspaceEntityKind }) {
	if (kind === 'person') return <User strokeWidth={1.85} />
	if (kind === 'project') return <FolderKanban strokeWidth={1.85} />
	if (kind === 'org') return <Building2 strokeWidth={1.85} />
	return <Tag strokeWidth={1.85} />
}

function entityQuote(entity: WorkspaceEntity): string {
	const parts = [entity.name]
	if (entity.speakerLabel) parts.push(`(${entity.speakerLabel})`)
	if (entity.relation) parts.push(`· ${entity.relation}`)
	return parts.join(' ')
}

export function EntitiesSection({
	entities,
	focus,
	onNote,
}: {
	entities: WorkspaceEntity[]
	focus: string | null
	onNote: NoteHandler
}) {
	return (
		<section
			className={`entities-card ${focus === 'entities' ? 'flash' : ''}`}
			data-target="workspace:entities"
		>
			<div className="entities-head">
				<div className="entities-title">
					<h3 className="eyebrow">人物与名称</h3>
					{entities.length > 0 ? (
						<span className="entity-count mono">{entities.length}</span>
					) : null}
				</div>
				<button
					type="button"
					className="entity-add"
					aria-label="批注或补充名称"
					onClick={(event) => onNote('entities', '人物与名称', event.currentTarget)}
				>
					<MessageSquarePlus strokeWidth={1.75} />
					<span>批注名称</span>
				</button>
			</div>
			{entities.length === 0 ? (
				<p className="entities-empty">
					AI 自动记录会议中提到的人名、项目与专有名词；点击任意名称可批注改名或关联，AI
					将联动修正全文。
				</p>
			) : (
				<div className="entity-grid">
					{entities.map((entity) => (
						<button
							key={entity.id}
							type="button"
							className={`entity-chip ${entity.kind} ${focus === entity.id ? 'flash' : ''}`}
							data-target={`workspace:${entity.id}`}
							title={
								entity.aliases.length > 0
									? `点击批注改名或关联 · 别名：${entity.aliases.join('、')}`
									: '点击批注改名或关联'
							}
							onClick={(event) => onNote(entity.id, entityQuote(entity), event.currentTarget)}
						>
							<span className={`entity-icon ${entity.kind}`} aria-hidden="true">
								<EntityKindIcon kind={entity.kind} />
							</span>
							<b className="entity-name">{entity.name}</b>
							{entity.speakerLabel ? (
								<span className="entity-speaker">{entity.speakerLabel}</span>
							) : null}
							{entity.relation ? <span className="entity-rel">{entity.relation}</span> : null}
							{entity.aliases.length > 0 ? (
								<span className="entity-alias">
									≈ {entity.aliases[0]}
									{entity.aliases.length > 1 ? ` +${entity.aliases.length - 1}` : ''}
								</span>
							) : null}
						</button>
					))}
				</div>
			)}
		</section>
	)
}

export function WorkspaceDoc({
	nodes,
	summary,
	entities,
	focus,
	onToggle,
	onNote,
}: {
	nodes: TimelineNode[]
	summary: ExecutiveSummary
	entities: WorkspaceEntity[]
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

			<EntitiesSection entities={entities} focus={focus} onNote={onNote} />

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
