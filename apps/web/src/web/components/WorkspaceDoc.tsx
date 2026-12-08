import { Badge, Button, Checkbox, LayerCard, Text } from '@nocoo/basalt'
import { Code } from '@nocoo/basalt/components/code'
import {
	Building2,
	ChevronRight,
	FolderKanban,
	MessageSquarePlus,
	Tag,
	User,
} from '@nocoo/basalt/icons'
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
		<Button
			variant="ghost"
			size="icon-sm"
			icon={<MessageSquarePlus />}
			aria-label="写 Note"
			title="写 Note"
			onClick={(event) => onNote(targetId, quote, event.currentTarget)}
		/>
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
	if (block.type === 'markdown') {
		return <Text className="leading-basalt-relaxed">{block.content}</Text>
	}
	if (block.type === 'list') {
		return (
			<ul className="m-0 space-y-basalt-space-xs pl-basalt-space-lg text-basalt-md">
				{block.items.map((item, idx) => (
					<li
						key={`${item.text}-${String(idx)}`}
						className={
							item.checked ? 'text-basalt-muted-foreground line-through' : 'text-basalt-foreground'
						}
					>
						{block.style === 'checklist' ? (item.checked ? '✓ ' : '○ ') : '• '}
						<span>{item.text}</span>
					</li>
				))}
			</ul>
		)
	}
	if (block.type === 'diagram') {
		const steps = block.steps.length > 0 ? block.steps : [block.caption]
		return (
			<figure className="m-0 space-y-basalt-space-sm">
				<div className="flex flex-wrap items-center gap-basalt-space-sm">
					{steps.map((step, index) => (
						<span
							key={`${step}-${String(index)}`}
							className="inline-flex items-center gap-basalt-space-xs"
						>
							{index > 0 ? (
								<ChevronRight className="size-basalt-icon-sm text-basalt-muted-foreground" />
							) : null}
							<Badge tone="info">{step}</Badge>
						</span>
					))}
				</div>
				<figcaption className="text-basalt-sm text-basalt-muted-foreground">
					Mermaid · {block.caption}
				</figcaption>
			</figure>
		)
	}
	return (
		<figure className="m-0 space-y-basalt-space-sm">
			<LayerCard
				padding="sm"
				outlined
				className="grid grid-cols-[64px_1fr_48px] gap-basalt-space-md"
			>
				<div className="space-y-basalt-space-xs">
					<div className="h-2 rounded-full bg-basalt-muted" />
					<div className="h-2 rounded-full bg-basalt-muted" />
					<div className="h-2 w-2/3 rounded-full bg-basalt-muted" />
				</div>
				<div className="space-y-basalt-space-xs">
					<div className="h-2.5 w-1/2 rounded-full bg-basalt-primary/40" />
					<div className="h-2 rounded-full bg-basalt-muted" />
					<div className="h-2 w-4/5 rounded-full bg-basalt-muted" />
				</div>
				<div className="flex items-center justify-center rounded-basalt-sm border border-basalt-border text-basalt-xs font-mono text-basalt-muted-foreground">
					UI
				</div>
			</LayerCard>
			<figcaption className="text-basalt-sm text-basalt-muted-foreground">
				线框图 · {block.title}
			</figcaption>
		</figure>
	)
}

function EntityKindIcon({ kind }: { kind: WorkspaceEntityKind }) {
	if (kind === 'person') return <User className="size-basalt-icon-sm shrink-0" />
	if (kind === 'project') return <FolderKanban className="size-basalt-icon-sm shrink-0" />
	if (kind === 'org') return <Building2 className="size-basalt-icon-sm shrink-0" />
	return <Tag className="size-basalt-icon-sm shrink-0" />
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
		<LayerCard
			className={focus === 'entities' ? 'roso-flash' : undefined}
			data-target="workspace:entities"
		>
			<LayerCard.Header divided>
				<div className="flex items-center gap-basalt-space-sm">
					<h3 className="text-basalt-base font-semibold text-basalt-foreground">人物与名称</h3>
					{entities.length > 0 ? <Badge tone="neutral">{entities.length}</Badge> : null}
				</div>
				<Button
					variant="outline"
					size="sm"
					icon={<MessageSquarePlus />}
					aria-label="批注或补充名称"
					onClick={(event) => onNote('entities', '人物与名称', event.currentTarget)}
				>
					批注名称
				</Button>
			</LayerCard.Header>
			<LayerCard.Body>
				{entities.length === 0 ? (
					<Text tone="muted" size="sm">
						AI 自动记录会议中提到的人名、项目与专有名词；点击任意名称可批注改名或关联，AI
						将联动修正全文。
					</Text>
				) : (
					<div className="flex flex-wrap gap-basalt-space-sm">
						{entities.map((entity) => (
							<Button
								key={entity.id}
								variant="outline"
								size="sm"
								className={`entity-chip h-auto flex-wrap gap-basalt-space-xs py-1 ${focus === entity.id ? 'roso-flash' : ''}`}
								data-target={`workspace:${entity.id}`}
								title={
									entity.aliases.length > 0
										? `点击批注改名或关联 · 别名：${entity.aliases.join('、')}`
										: '点击批注改名或关联'
								}
								onClick={(event) => onNote(entity.id, entityQuote(entity), event.currentTarget)}
							>
								<EntityKindIcon kind={entity.kind} />
								<span className="font-semibold">{entity.name}</span>
								{entity.speakerLabel ? <Badge tone="info">{entity.speakerLabel}</Badge> : null}
								{entity.relation ? (
									<span className="text-basalt-sm text-basalt-muted-foreground">
										{entity.relation}
									</span>
								) : null}
								{entity.aliases.length > 0 ? (
									<span className="text-basalt-xs text-basalt-muted-foreground">
										≈ {entity.aliases[0]}
										{entity.aliases.length > 1 ? ` +${entity.aliases.length - 1}` : ''}
									</span>
								) : null}
							</Button>
						))}
					</div>
				)}
			</LayerCard.Body>
		</LayerCard>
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
		<div className="space-y-basalt-layout">
			<LayerCard
				className={focus === 'summary' ? 'roso-flash' : undefined}
				data-target="workspace:summary"
			>
				<LayerCard.Header divided>
					<LayerCard.Title>全局总览</LayerCard.Title>
					<NoteButton targetId="summary" quote={summary.overview || '全局总览'} onNote={onNote} />
				</LayerCard.Header>
				<LayerCard.Body className="space-y-basalt-layout">
					<Text className="leading-basalt-relaxed">
						{summary.overview ||
							'正在监听双轨转录，AI 将随讨论演进自动提炼总览、关键决策与待办事项…'}
					</Text>
					<div className="grid gap-basalt-layout sm:grid-cols-2">
						<div className="space-y-basalt-space-sm">
							<h4 className="text-basalt-sm font-semibold text-basalt-muted-foreground">
								关键决策
							</h4>
							<ol className="m-0 list-decimal space-y-basalt-space-xs pl-basalt-space-lg text-basalt-md">
								{summary.decisions.length === 0 ? (
									<li className="list-none text-basalt-muted-foreground">等待识别明确结论…</li>
								) : (
									summary.decisions.map((decision) => <li key={decision}>{decision}</li>)
								)}
							</ol>
						</div>
						<div className="space-y-basalt-space-sm">
							<h4 className="text-basalt-sm font-semibold text-basalt-muted-foreground">
								Action Items
							</h4>
							<ul className="m-0 list-none space-y-basalt-space-xs p-0 text-basalt-md">
								{summary.actions.length === 0 ? (
									<li className="text-basalt-muted-foreground">暂无待办项</li>
								) : (
									summary.actions.map((item) => (
										<li
											key={item.id}
											className="flex items-start justify-between gap-basalt-space-sm"
										>
											<div className="flex items-start gap-basalt-space-sm">
												<Checkbox
													aria-label={item.text}
													checked={item.done}
													onCheckedChange={() => onToggle(item.id)}
												/>
												<span
													className={
														item.done
															? 'text-basalt-muted-foreground line-through'
															: 'text-basalt-foreground'
													}
												>
													{item.text}
												</span>
											</div>
											{item.owner ? (
												<span className="shrink-0 text-basalt-sm text-basalt-muted-foreground">
													@{item.owner}
												</span>
											) : null}
										</li>
									))
								)}
							</ul>
						</div>
					</div>
				</LayerCard.Body>
			</LayerCard>

			<EntitiesSection entities={entities} focus={focus} onNote={onNote} />

			<ol className="m-0 list-none space-y-basalt-layout p-0">
				{nodes.map((node) => (
					<li key={node.id}>
						<LayerCard className={focus === node.id ? 'roso-flash' : undefined}>
							<LayerCard.Header divided data-target={`workspace:${node.id}`}>
								<div className="flex min-w-0 items-center gap-basalt-space-sm">
									<Badge variant="outline" className="font-mono tabular-nums">
										{node.time}
									</Badge>
									<LayerCard.Title className="truncate">{node.title}</LayerCard.Title>
								</div>
								<NoteButton targetId={node.id} quote={node.title} onNote={onNote} />
							</LayerCard.Header>
							<LayerCard.Body className="space-y-basalt-space-sm">
								{node.blocks.map((block) => (
									<LayerCard
										key={block.id}
										padding="sm"
										outlined
										className={`space-y-basalt-space-sm ${focus === block.id ? 'roso-flash' : ''}`}
										data-target={`workspace:${block.id}`}
									>
										<div className="flex items-start justify-between gap-basalt-space-md">
											<div className="min-w-0 flex-1">
												<BlockView block={block} />
											</div>
											<div className="flex shrink-0 items-center gap-basalt-space-xs">
												<Code>rev {block.revision}</Code>
												<NoteButton targetId={block.id} quote={blockQuote(block)} onNote={onNote} />
											</div>
										</div>
									</LayerCard>
								))}
							</LayerCard.Body>
						</LayerCard>
					</li>
				))}
			</ol>
		</div>
	)
}
