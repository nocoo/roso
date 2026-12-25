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
import { memo, useMemo, useState } from 'react'
import { getSceneTemplate } from '../../shared/sceneTemplates.ts'
import type {
	ExecutiveSummary,
	MeetingAttendee,
	MeetingScene,
	PersonProfile,
	TimelineNode,
	WorkspaceBlock,
	WorkspaceEntity,
	WorkspaceEntityKind,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	DEFAULT_VISIBLE_TIMELINE_NODES,
	selectVisibleTimelineNodes,
} from '../mvvm/timelineRailViewModel.ts'
import {
	isGenericSpeakerSlot,
	resolvePersonForEntity,
	resolveSpeakerDisplay,
} from '../viewmodels/peopleState.ts'
import { parseTimelineNodeStartMs } from '../viewmodels/sessionState.ts'
import { MarkdownContent } from './MarkdownContent.tsx'
import { InlinePersonTag, PersonAvatar, PersonHoverCard } from './PersonAvatar.tsx'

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
	const { t } = useI18n()
	const label = t('写 Note', 'Add note')
	return (
		<Button
			variant="ghost"
			size="icon-sm"
			icon={<MessageSquarePlus />}
			aria-label={label}
			title={label}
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

const EMPTY_ATTENDEES: readonly MeetingAttendee[] = []
const EMPTY_PEOPLE: readonly PersonProfile[] = []

const BlockView = memo(function BlockView({ block }: { block: WorkspaceBlock }) {
	if (block.type === 'markdown') {
		return <MarkdownContent content={block.content} />
	}
	if (block.type === 'list') {
		return (
			<ul className="list-disc space-y-basalt-space-sm pl-5 text-basalt-sm leading-relaxed">
				{block.items.map((item, idx) => (
					<li
						key={`${item.text}-${String(idx)}`}
						className={
							item.checked ? 'text-basalt-muted-foreground line-through' : 'text-basalt-foreground'
						}
					>
						{block.style === 'checklist' ? (item.checked ? '✓ ' : '○ ') : ''}
						<span>{item.text}</span>
					</li>
				))}
			</ul>
		)
	}
	if (block.type === 'diagram') {
		const steps = block.steps.length > 0 ? block.steps : [block.caption]
		return (
			<figure className="space-y-basalt-space-sm">
				<div className="flex flex-wrap items-center gap-basalt-space-sm">
					{steps.map((step, index) => (
						<span
							key={`${step}-${String(index)}`}
							className="inline-flex items-center gap-basalt-space-md"
						>
							{index > 0 ? (
								<ChevronRight className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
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
		<figure className="space-y-basalt-space-sm">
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
				<div className="flex items-center justify-center rounded-basalt-sm border border-basalt-border font-basalt-mono text-basalt-xs text-basalt-muted-foreground">
					UI
				</div>
			</LayerCard>
			<figcaption className="text-basalt-sm text-basalt-muted-foreground">
				线框图 · {block.title}
			</figcaption>
		</figure>
	)
})

function EntityKindIcon({ kind }: { kind: WorkspaceEntityKind }) {
	if (kind === 'person') return <User />
	if (kind === 'project') return <FolderKanban />
	if (kind === 'org') return <Building2 />
	return <Tag />
}

function entityQuote(entity: WorkspaceEntity): string {
	const parts = [entity.name]
	if (entity.speakerLabel) parts.push(`(${entity.speakerLabel})`)
	if (entity.relation) parts.push(`· ${entity.relation}`)
	return parts.join(' ')
}

const DEFAULT_VISIBLE_ENTITIES = 16

export const EntitiesSection = memo(function EntitiesSection({
	entities,
	attendees = EMPTY_ATTENDEES,
	people = EMPTY_PEOPLE,
	focus,
	title,
	onNote,
	onOpenPerson,
}: {
	entities: WorkspaceEntity[]
	attendees?: readonly MeetingAttendee[]
	people?: readonly PersonProfile[]
	focus: string | null
	title?: string
	onNote: NoteHandler
	onOpenPerson?: (personId: string) => void
}) {
	const { t } = useI18n()
	const [expanded, setExpanded] = useState(false)
	const resolvedTitle = title ?? t('人物与名称', 'People & Terms')
	const visibleEntities = useMemo(() => {
		if (expanded || entities.length <= DEFAULT_VISIBLE_ENTITIES) return entities
		const head = entities.slice(0, DEFAULT_VISIBLE_ENTITIES)
		if (focus && !head.some((e) => e.id === focus)) {
			const focusedEntity = entities.find((e) => e.id === focus)
			if (focusedEntity) {
				return [...head.slice(0, DEFAULT_VISIBLE_ENTITIES - 1), focusedEntity]
			}
		}
		return head
	}, [entities, expanded, focus])
	const hiddenCount = Math.max(0, entities.length - visibleEntities.length)
	return (
		<LayerCard
			className={focus === 'entities' ? 'roso-flash' : undefined}
			data-target="workspace:entities"
		>
			<LayerCard.Header>
				<div className="flex items-center gap-basalt-space-sm">
					<LayerCard.Title>{resolvedTitle}</LayerCard.Title>
					{entities.length > 0 ? <Badge tone="neutral">{entities.length}</Badge> : null}
				</div>
				<Button
					variant="outline"
					size="sm"
					icon={<MessageSquarePlus />}
					aria-label={t('批注或补充名称', 'Annotate or add entity')}
					className="shrink-0 whitespace-nowrap"
					onClick={(event) => onNote('entities', resolvedTitle, event.currentTarget)}
				>
					{t('批注名称', 'Edit Terms')}
				</Button>
			</LayerCard.Header>
			<LayerCard.Body>
				{entities.length === 0 ? (
					<Text tone="muted" size="sm">
						{t(
							'AI 自动记录会议中提到的人名、项目与专有名词；点击任意名称可批注改名或关联，AI 将联动修正全文。',
							'AI tracks people, projects, and key terms automatically. Click any chip to rename or link globally.',
						)}
					</Text>
				) : (
					<div className="space-y-basalt-space-sm">
						<div className="roso-entity-grid">
							{visibleEntities.map((entity) => {
								const resolvedPerson = resolvePersonForEntity(entity, attendees, people)
								const displayName = resolvedPerson?.name ?? entity.name
								const visibleAliases = resolvedPerson
									? entity.aliases.filter(
											(a) =>
												!isGenericSpeakerSlot(a) &&
												a.trim().toLowerCase() !== displayName.trim().toLowerCase(),
										)
									: entity.aliases
								const aliasText =
									visibleAliases.length > 0
										? `≈ ${visibleAliases[0]}${visibleAliases.length > 1 ? ` +${visibleAliases.length - 1}` : ''}`
										: ''
								const secondary = [entity.relation, aliasText].filter(Boolean).join(' · ')
								const showSpeakerBadge =
									Boolean(entity.speakerLabel) &&
									!resolvedPerson &&
									entity.speakerLabel?.trim().toLowerCase() !== entity.name.trim().toLowerCase()
								const buttonEl = (
									<button
										key={entity.id}
										type="button"
										className={`entity-chip roso-entity-item basalt-focus ${
											focus === entity.id ? 'roso-flash' : ''
										}`}
										data-target={`workspace:${entity.id}`}
										data-entity-kind={entity.kind}
										title={
											visibleAliases.length > 0
												? t(
														`点击批注改名或关联 · 别名：${visibleAliases.join('、')}`,
														`Click to annotate or link · Also: ${visibleAliases.join(', ')}`,
													)
												: t('点击批注改名或关联', 'Click to annotate or link')
										}
										onClick={(event) => onNote(entity.id, entityQuote(entity), event.currentTarget)}
									>
										<div
											className={`flex min-w-0 gap-basalt-space-md ${
												secondary ? 'items-start' : 'items-center'
											}`}
										>
											{resolvedPerson ? (
												<PersonAvatar
													name={resolvedPerson.name}
													avatar={resolvedPerson.avatar}
													personId={resolvedPerson.personId}
													email={resolvedPerson.email}
													color={resolvedPerson.color}
													size="sm"
													className={secondary ? 'mt-0.5' : ''}
												/>
											) : (
												<span
													className={`shrink-0 text-basalt-muted-foreground [&>svg]:size-basalt-icon ${
														secondary ? 'mt-0.5' : ''
													}`}
												>
													<EntityKindIcon kind={entity.kind} />
												</span>
											)}
											<div className="min-w-0 flex-1">
												<div className="flex min-w-0 items-center gap-basalt-space-sm">
													<span className="min-w-0 flex-1 truncate text-basalt-sm font-medium text-basalt-foreground">
														{displayName}
													</span>
													{showSpeakerBadge ? (
														<Badge tone="info" className="shrink-0 whitespace-nowrap">
															{entity.speakerLabel}
														</Badge>
													) : null}
												</div>
												{secondary ? (
													<div className="mt-0.5 truncate text-basalt-xs text-basalt-muted-foreground">
														{secondary}
													</div>
												) : null}
											</div>
										</div>
									</button>
								)
								return resolvedPerson ? (
									<PersonHoverCard
										key={entity.id}
										person={resolvedPerson}
										onOpenPerson={onOpenPerson}
										side="top"
									>
										{buttonEl}
									</PersonHoverCard>
								) : (
									buttonEl
								)
							})}
						</div>
						{entities.length > DEFAULT_VISIBLE_ENTITIES ? (
							<Button
								variant="ghost"
								size="sm"
								data-testid="entities-expand-toggle"
								onClick={() => setExpanded((prev) => !prev)}
							>
								{expanded
									? t('收起名称列表', 'Collapse list')
									: t(`展开其余 ${hiddenCount} 项`, `Show ${hiddenCount} more`)}
							</Button>
						) : null}
					</div>
				)}
			</LayerCard.Body>
		</LayerCard>
	)
})

const TimelineNodeCard = memo(function TimelineNodeCard({
	node,
	startMs,
	focusedId,
	isSynced,
	onNote,
	onSelectNode,
}: {
	node: TimelineNode
	startMs: number | null
	focusedId: string | null
	isSynced: boolean
	onNote: NoteHandler
	onSelectNode?: (node: TimelineNode, startMs: number | null) => void
}) {
	const { t } = useI18n()
	return (
		<li
			data-node-id={node.id}
			data-start-ms={startMs !== null ? String(startMs) : undefined}
			className={`roso-node ${focusedId === node.id ? 'roso-flash' : ''} ${isSynced ? 'is-synced' : ''}`}
		>
			<div className="roso-node-head" data-target={`workspace:${node.id}`}>
				<h3 className="min-w-0 break-words text-basalt-base font-semibold leading-snug text-basalt-foreground">
					{node.title}
				</h3>
				{onSelectNode ? (
					<button
						type="button"
						title={t('点击跳转到对应时间点的实时转录', 'Jump to this timestamp in transcript')}
						className="shrink-0 whitespace-nowrap rounded-basalt-sm px-1.5 py-0.5 font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums transition-colors hover:bg-basalt-muted hover:text-basalt-foreground"
						onClick={() => onSelectNode(node, startMs)}
					>
						{node.time}
					</button>
				) : (
					<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
						{node.time}
					</span>
				)}
				<span className="roso-reveal ml-auto">
					<NoteButton targetId={node.id} quote={node.title} onNote={onNote} />
				</span>
			</div>
			{node.blocks.map((block) => (
				<div
					key={block.id}
					className={`roso-block ${focusedId === block.id ? 'roso-flash' : ''}`}
					data-target={`workspace:${block.id}`}
				>
					<div className="min-w-0">
						<BlockView block={block} />
					</div>
					<div className="roso-reveal roso-block-actions">
						<Code className="shrink-0 whitespace-nowrap">rev {block.revision}</Code>
						<NoteButton targetId={block.id} quote={blockQuote(block)} onNote={onNote} />
					</div>
				</div>
			))}
		</li>
	)
})

export const WorkspaceDoc = memo(function WorkspaceDoc({
	nodes,
	summary,
	entities,
	attendees = EMPTY_ATTENDEES,
	people = EMPTY_PEOPLE,
	focus,
	activeNodeId = null,
	scene = '技术评审',
	onToggle,
	onNote,
	onSelectNode,
	onOpenPerson,
}: {
	nodes: TimelineNode[]
	summary: ExecutiveSummary
	entities: WorkspaceEntity[]
	attendees?: readonly MeetingAttendee[]
	people?: readonly PersonProfile[]
	focus: string | null
	activeNodeId?: string | null
	scene?: MeetingScene
	onToggle: (id: string) => void
	onNote: NoteHandler
	onSelectNode?: (node: TimelineNode, startMs: number | null) => void
	onOpenPerson?: (personId: string) => void
}) {
	const { locale, t } = useI18n()
	const [nodesExpanded, setNodesExpanded] = useState(false)
	const template = getSceneTemplate(scene, locale)
	const renderActionsSection = template.showActions || summary.actions.length > 0
	const { visible: visibleNodes, hiddenCount: hiddenNodeCount } = useMemo(
		() =>
			selectVisibleTimelineNodes(nodes, {
				expanded: nodesExpanded,
				limit: DEFAULT_VISIBLE_TIMELINE_NODES,
				focusId: focus,
				activeNodeId,
			}),
		[nodes, nodesExpanded, focus, activeNodeId],
	)
	const showNodeToggle =
		nodes.length > DEFAULT_VISIBLE_TIMELINE_NODES && (nodesExpanded || hiddenNodeCount > 0)
	return (
		<div className="roso-workspace-doc space-y-basalt-layout">
			<LayerCard
				className={focus === 'summary' ? 'roso-flash' : undefined}
				data-target="workspace:summary"
			>
				<LayerCard.Header>
					<LayerCard.Title>{template.overviewTitle}</LayerCard.Title>
					<NoteButton
						targetId="summary"
						quote={summary.overview || template.overviewTitle}
						onNote={onNote}
					/>
				</LayerCard.Header>
				<LayerCard.Body className="space-y-basalt-layout">
					<Text size="sm" className="leading-relaxed">
						{summary.overview || template.overviewEmpty}
					</Text>
					<div className={renderActionsSection ? 'roso-summary-grid' : 'space-y-basalt-space-sm'}>
						<div className="min-w-0 space-y-basalt-space-sm">
							<h4 className="text-basalt-xs font-semibold text-basalt-muted-foreground">
								{template.decisionsTitle}
							</h4>
							<ol className="roso-decisions">
								{summary.decisions.length === 0 ? (
									<li className="roso-decision-empty">{template.decisionsEmpty}</li>
								) : (
									summary.decisions.map((decision) => <li key={decision}>{decision}</li>)
								)}
							</ol>
						</div>
						{renderActionsSection ? (
							<div className="min-w-0 space-y-basalt-space-sm">
								<h4 className="text-basalt-xs font-semibold text-basalt-muted-foreground">
									{template.actionsTitle}
								</h4>
								<ul className="space-y-basalt-space-xs text-basalt-sm leading-relaxed">
									{summary.actions.length === 0 ? (
										<li className="text-basalt-muted-foreground">{template.actionsEmpty}</li>
									) : (
										summary.actions.map((item) => (
											<li
												key={item.id}
												className="flex items-start justify-between gap-basalt-space-sm"
											>
												<div className="flex items-start gap-basalt-space-lg">
													<Checkbox
														aria-label={item.text}
														checked={item.done && !item.dismissed}
														className="mt-0.5 shrink-0"
														onCheckedChange={() => onToggle(item.id)}
													/>
													<span
														className={
															item.done || item.dismissed
																? 'text-basalt-muted-foreground line-through'
																: 'text-basalt-foreground'
														}
													>
														{item.text}
													</span>
													{item.dismissed ? (
														<Badge tone="neutral" className="shrink-0">
															{t('已忽略', 'Dismissed')}
														</Badge>
													) : null}
												</div>
												{item.owner ? (
													<InlinePersonTag
														person={
															resolveSpeakerDisplay(item.owner, attendees, people, entities).person
														}
														fallbackLabel={`@${item.owner}`}
														onOpenPerson={onOpenPerson}
													/>
												) : null}
											</li>
										))
									)}
								</ul>
							</div>
						) : null}
					</div>
				</LayerCard.Body>
			</LayerCard>

			<EntitiesSection
				entities={entities}
				attendees={attendees}
				people={people}
				focus={focus}
				title={template.entitiesTitle}
				onNote={onNote}
				onOpenPerson={onOpenPerson}
			/>

			{showNodeToggle ? (
				<Button
					variant="ghost"
					size="sm"
					data-testid="timeline-nodes-expand-toggle"
					onClick={() => setNodesExpanded((prev) => !prev)}
				>
					{nodesExpanded
						? t('收起较早议题', 'Collapse earlier topics')
						: t(`展开更早的 ${hiddenNodeCount} 个议题`, `Show ${hiddenNodeCount} earlier topics`)}
				</Button>
			) : null}

			<ol className="roso-timeline">
				{visibleNodes.map((node) => {
					const startMs = parseTimelineNodeStartMs(node.time)
					const nodeFocusedId =
						focus !== null && (focus === node.id || node.blocks.some((b) => b.id === focus))
							? focus
							: null
					return (
						<TimelineNodeCard
							key={node.id}
							node={node}
							startMs={startMs}
							focusedId={nodeFocusedId}
							isSynced={activeNodeId === node.id}
							onNote={onNote}
							onSelectNode={onSelectNode}
						/>
					)
				})}
			</ol>
		</div>
	)
})
