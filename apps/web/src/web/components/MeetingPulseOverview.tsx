import { Badge, Button, Input, Text } from '@nocoo/basalt'
import { Empty } from '@nocoo/basalt/components/empty'
import {
	ArrowUp,
	Check,
	ChevronDown,
	Pause,
	Play,
	ScrollText,
	Search,
	Sparkles,
	Users,
	X,
} from '@nocoo/basalt/icons'
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import type { AudioTrack, MeetingDetail, PersonProfile } from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	buildMeetingPulseModel,
	filterPulseRows,
	type PulseOpinionItem,
	type PulseSpeakerLane,
	type PulseTimelineRow,
} from '../mvvm/meetingPulseViewModel.ts'
import { formatDurationClock } from '../viewmodels/sessionState.ts'
import { PersonAvatar, PersonHoverCard } from './PersonAvatar.tsx'

const LANE_WIDTH_PX = 30

interface MeetingPulseOverviewProps {
	meeting: MeetingDetail
	people: readonly PersonProfile[]
	speakerOrderMap: ReadonlyMap<string, number>
	currentSec: number
	playing: boolean
	hasAudio: boolean
	onSeekAndPlay: (startMs: number, track: AudioTrack) => void
	onTogglePlay: () => void
	onJumpToTurn: (turnId: string | null, startMs: number, track: AudioTrack) => void
	onOpenPerson?: (personId: string) => void
}

interface PulseRowViewProps {
	row: PulseTimelineRow
	lanes: readonly PulseSpeakerLane[]
	laneToneById: ReadonlyMap<string, string>
	laneById: ReadonlyMap<string, PulseSpeakerLane>
	focusedLaneId: string | null
	hoveredLaneId: string | null
	isExpanded: boolean
	isPlayingHere: boolean
	hasAudio: boolean
	onToggleExpand: (rowId: string) => void
	onSelectLane: (laneId: string) => void
	onSeekAndPlay: (startMs: number, track: AudioTrack) => void
	onJumpToTurn: (turnId: string | null, startMs: number, track: AudioTrack) => void
}

const PulseRowView = memo(function PulseRowView({
	row,
	lanes,
	laneToneById,
	laneById,
	focusedLaneId,
	hoveredLaneId,
	isExpanded,
	isPlayingHere,
	hasAudio,
	onToggleExpand,
	onSelectLane,
	onSeekAndPlay,
	onJumpToTurn,
}: PulseRowViewProps) {
	const { t } = useI18n()
	const activeHighlightLane = hoveredLaneId ?? focusedLaneId
	const rowMatchesFocus =
		!focusedLaneId || row.cells.some((c) => c.laneId === focusedLaneId && c.active)

	const connectorLeftPx =
		row.firstActiveLaneIndex >= 0
			? row.firstActiveLaneIndex * LANE_WIDTH_PX + LANE_WIDTH_PX / 2
			: -1

	const renderOpinionPill = (op: PulseOpinionItem) => {
		const primaryLaneId = op.laneIds[0]
		const primaryTone = primaryLaneId ? (laneToneById.get(primaryLaneId) ?? 'remote-1') : 'remote-1'
		const opMatchesFocus = !activeHighlightLane || op.laneIds.includes(activeHighlightLane)
		const dots = op.laneIds.length > 0 ? op.laneIds.slice(0, 3) : [primaryLaneId ?? '']

		return (
			<button
				key={op.id}
				type="button"
				data-testid="pulse-opinion-pill"
				className={`roso-pulse-pill roso-pulse-tone ${primaryTone} ${
					isExpanded ? 'is-expanded' : ''
				} ${!opMatchesFocus ? 'is-dimmed' : ''}`}
				title={`${op.primarySpeakerName ? `${op.primarySpeakerName} · ` : ''}${op.detail}`}
				onClick={() => onToggleExpand(row.id)}
			>
				<span className="roso-pulse-pill-dots" aria-hidden="true">
					{dots.map((lid, idx) => (
						<span
							key={`${lid || 'x'}-${idx}`}
							className={`roso-pulse-mini-dot roso-pulse-tone ${laneToneById.get(lid) ?? primaryTone}`}
						/>
					))}
				</span>
				{op.primarySpeakerName && lanes.length > 1 ? (
					<span className="roso-pulse-pill-speaker">{op.primarySpeakerName}</span>
				) : null}
				<span className="roso-pulse-pill-text">{op.summary}</span>
				<span className="roso-pulse-pill-time">{op.timeLabel}</span>
			</button>
		)
	}

	return (
		<div
			data-testid="pulse-timeline-row"
			data-row-id={row.id}
			className={`roso-pulse-row ${isExpanded ? 'is-expanded' : ''} ${
				!rowMatchesFocus ? 'is-dimmed' : ''
			} ${isPlayingHere ? 'is-playing' : ''}`}
		>
			{/* Left Time Axis */}
			<button
				type="button"
				className="roso-pulse-time"
				title={t(`点击从 ${row.timeLabel} 开始播放或定位`, `Jump to ${row.timeLabel}`)}
				onClick={() =>
					hasAudio
						? onSeekAndPlay(row.startMs, row.track)
						: onJumpToTurn(row.primaryTurnId, row.startMs, row.track)
				}
			>
				{row.timeLabel}
			</button>

			{/* Middle Multi-Speaker Subway Tracks */}
			<div
				className="roso-pulse-rails"
				style={{ width: `${lanes.length * LANE_WIDTH_PX}px` }}
				aria-hidden={lanes.length === 0}
			>
				{connectorLeftPx >= 0 ? (
					<span
						className="roso-pulse-connector"
						style={{ left: `${connectorLeftPx}px` }}
						aria-hidden="true"
					/>
				) : null}

				{row.cells.map((cell, lIdx) => {
					const lane = lanes[lIdx]!
					const isDimmedLane = Boolean(activeHighlightLane && activeHighlightLane !== lane.id)
					const isFocusedLane = Boolean(activeHighlightLane && activeHighlightLane === lane.id)
					const capsuleVisible = cell.capsule !== 'none'
					const expandedCapsule =
						isExpanded && (cell.capsule === 'single' || cell.capsule === 'end')
							? cell.capsule
							: cell.capsule

					return (
						<div
							key={lane.id}
							className={`roso-pulse-cell roso-pulse-tone ${lane.tone} ${
								isDimmedLane ? 'is-dimmed' : ''
							} ${isFocusedLane ? 'is-highlighted' : ''}`}
						>
							{capsuleVisible ? (
								<span
									className="roso-pulse-capsule"
									data-part={expandedCapsule}
									aria-hidden="true"
								/>
							) : null}
							{cell.active ? (
								<button
									type="button"
									className={`roso-pulse-dot ${cell.primary ? 'is-primary' : ''}`}
									title={`${lane.displayName} · ${row.timeLabel}${
										cell.turnCount > 0
											? ` (${t(`${cell.turnCount} 段发言`, `${cell.turnCount} turns`)})`
											: ''
									}`}
									aria-label={`${lane.displayName} ${row.timeLabel}`}
									onClick={() => {
										onSelectLane(lane.id)
										onToggleExpand(row.id)
									}}
								/>
							) : null}
						</div>
					)
				})}
			</div>

			{/* Right Horizontal Opinion Stream + Expandable Detail Drawer */}
			<div className="roso-pulse-right">
				<div className="roso-pulse-stream">
					{row.inlineOpinions.length > 0 ? (
						row.inlineOpinions.map(renderOpinionPill)
					) : (
						<button
							type="button"
							className="roso-pulse-pill"
							onClick={() => onToggleExpand(row.id)}
						>
							<span className="roso-pulse-pill-text">{row.topicTitle}</span>
							<span className="roso-pulse-pill-time">{row.timeLabel}</span>
						</button>
					)}

					{row.overflowCount > 0 ? (
						<button
							type="button"
							data-testid="pulse-overflow-pill"
							className="roso-pulse-overflow"
							title={t(
								`展开本时段全部 ${row.opinions.length} 条观点`,
								`Show all ${row.opinions.length} viewpoints`,
							)}
							onClick={() => onToggleExpand(row.id)}
						>
							+{row.overflowCount}
						</button>
					) : null}

					{row.linkedDecisions.length > 0 ? (
						<Badge tone="info" className="shrink-0">
							{t('决策', 'Decision')}
						</Badge>
					) : null}
					{row.linkedActions.length > 0 ? (
						<Badge tone="success" className="shrink-0">
							{t('待办', 'Action')}
						</Badge>
					) : null}

					<button
						type="button"
						className={`roso-pulse-expand-btn ${isExpanded ? 'is-open' : ''}`}
						aria-label={isExpanded ? t('收起详情', 'Collapse') : t('展开详情', 'Expand')}
						aria-expanded={isExpanded}
						onClick={() => onToggleExpand(row.id)}
					>
						<ChevronDown className="size-3.5" />
					</button>
				</div>

				{isExpanded ? (
					<div className="roso-pulse-detail" data-testid="pulse-row-detail">
						<div className="roso-pulse-detail-head">
							<div className="min-w-0 flex-1">
								<Text size="sm" bold className="block truncate">
									{row.topicTitle}
								</Text>
								<Text size="xs" tone="muted" className="font-basalt-mono tabular-nums">
									{row.timeLabel} – {row.endTimeLabel}
									{row.turnCount > 0
										? ` · ${t(`${row.turnCount} 段发言`, `${row.turnCount} turns`)}`
										: ''}
									{row.chapterLabel && row.chapterLabel !== row.topicTitle
										? ` · ${row.chapterLabel}`
										: ''}
								</Text>
							</div>
							<div className="flex shrink-0 items-center gap-1.5">
								{hasAudio ? (
									<Button
										size="sm"
										variant="outline"
										icon={<Play />}
										onClick={() => onSeekAndPlay(row.startMs, row.track)}
									>
										{t('播放', 'Play')}
									</Button>
								) : null}
								<Button
									size="sm"
									variant="ghost"
									icon={<ScrollText />}
									onClick={() => onJumpToTurn(row.primaryTurnId, row.startMs, row.track)}
								>
									{t('逐字稿', 'Transcript')}
								</Button>
							</div>
						</div>

						{row.opinions.length > 0 ? (
							<ul className="roso-pulse-detail-list">
								{row.opinions.map((op) => {
									const primaryLane = op.laneIds[0] ? laneById.get(op.laneIds[0]) : undefined
									const tone = primaryLane?.tone ?? 'remote-1'
									return (
										<li key={op.id} className={`roso-pulse-detail-item roso-pulse-tone ${tone}`}>
											<div className="roso-pulse-detail-meta">
												<span className="inline-flex min-w-0 items-center gap-1.5">
													{primaryLane?.person ? (
														<PersonAvatar
															name={primaryLane.person.name}
															avatar={primaryLane.person.avatar}
															personId={primaryLane.person.personId}
															email={primaryLane.person.email}
															color={primaryLane.person.color}
															size="xs"
														/>
													) : (
														<span
															className={`roso-pulse-mini-dot roso-pulse-tone ${tone}`}
															aria-hidden="true"
														/>
													)}
													<span className="truncate font-medium text-basalt-foreground">
														{primaryLane?.displayName ||
															op.primarySpeakerName ||
															t('发言人', 'Speaker')}
													</span>
													<span className="font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
														{op.timeLabel}
													</span>
													{op.source === 'transcript' ? (
														<Badge tone="neutral">{t('原话摘录', 'Quote')}</Badge>
													) : null}
												</span>
												<span className="flex shrink-0 items-center gap-1">
													{hasAudio ? (
														<Button
															size="icon-sm"
															variant="ghost"
															icon={<Play />}
															aria-label={t(`播放 ${op.timeLabel}`, `Play ${op.timeLabel}`)}
															onClick={() => onSeekAndPlay(op.startMs, op.track)}
														/>
													) : null}
													<Button
														size="icon-sm"
														variant="ghost"
														icon={<ScrollText />}
														aria-label={t(`跳到逐字稿 ${op.timeLabel}`, `Jump to ${op.timeLabel}`)}
														onClick={() => onJumpToTurn(op.turnId, op.startMs, op.track)}
													/>
												</span>
											</div>
											<Text size="xs" className="block leading-relaxed text-basalt-foreground/90">
												{op.detail}
											</Text>
										</li>
									)
								})}
							</ul>
						) : null}

						{row.linkedDecisions.length > 0 || row.linkedActions.length > 0 ? (
							<div className="roso-pulse-outcomes">
								{row.linkedDecisions.map((dec, idx) => (
									<div key={`dec-${idx}`} className="roso-pulse-outcome">
										<Badge tone="info" className="shrink-0">
											{t('决策', 'Decision')}
										</Badge>
										<Text size="xs" className="min-w-0 flex-1 leading-relaxed">
											{dec}
										</Text>
									</div>
								))}
								{row.linkedActions.map((act) => (
									<div key={act.id} className="roso-pulse-outcome">
										<Badge tone="success" className="shrink-0">
											{act.done ? <Check className="mr-0.5 inline size-3" /> : null}
											{t('待办', 'Action')}
										</Badge>
										<Text size="xs" className="min-w-0 flex-1 leading-relaxed">
											{act.owner ? `${act.owner} · ` : ''}
											{act.text}
										</Text>
									</div>
								))}
							</div>
						) : null}
					</div>
				) : null}
			</div>
		</div>
	)
})

export const MeetingPulseOverview = memo(function MeetingPulseOverview({
	meeting,
	people,
	speakerOrderMap,
	currentSec,
	playing,
	hasAudio,
	onSeekAndPlay,
	onTogglePlay,
	onJumpToTurn,
	onOpenPerson,
}: MeetingPulseOverviewProps) {
	const { locale, t } = useI18n()
	const scrollRef = useRef<HTMLDivElement>(null)
	const [focusedLaneId, setFocusedLaneId] = useState<string | null>(null)
	const [isolateFocused, setIsolateFocused] = useState(false)
	const [hoveredLaneId, setHoveredLaneId] = useState<string | null>(null)
	const [onlyKeyMoments, setOnlyKeyMoments] = useState(false)
	const [query, setQuery] = useState('')
	const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())

	const model = useMemo(
		() => buildMeetingPulseModel(meeting, people, speakerOrderMap, locale),
		[meeting, people, speakerOrderMap, locale],
	)

	const laneById = useMemo(() => new Map(model.lanes.map((l) => [l.id, l])), [model.lanes])
	const laneToneById = useMemo(() => new Map(model.lanes.map((l) => [l.id, l.tone])), [model.lanes])

	const visibleRows = useMemo(
		() =>
			filterPulseRows(model.rows, {
				focusedLaneId,
				isolateFocused,
				onlyKeyMoments,
				query,
			}),
		[model.rows, focusedLaneId, isolateFocused, onlyKeyMoments, query],
	)

	const focusedLane = focusedLaneId ? (laneById.get(focusedLaneId) ?? null) : null
	const allExpanded = visibleRows.length > 0 && visibleRows.every((r) => expandedIds.has(r.id))

	const handleToggleExpand = useCallback((rowId: string) => {
		setExpandedIds((prev) => {
			const next = new Set(prev)
			if (next.has(rowId)) next.delete(rowId)
			else next.add(rowId)
			return next
		})
	}, [])

	const handleToggleAllExpand = useCallback(() => {
		setExpandedIds((prev) => {
			if (visibleRows.length > 0 && visibleRows.every((r) => prev.has(r.id))) {
				return new Set()
			}
			return new Set(visibleRows.map((r) => r.id))
		})
	}, [visibleRows])

	const handleToggleLaneFocus = useCallback((laneId: string) => {
		setFocusedLaneId((prev) => {
			if (prev === laneId) {
				setIsolateFocused(false)
				return null
			}
			return laneId
		})
	}, [])

	const handleSelectLaneFromDot = useCallback((laneId: string) => {
		setFocusedLaneId(laneId)
	}, [])

	const scrollToTop = useCallback(() => {
		scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
	}, [])

	if (model.rows.length === 0) {
		return (
			<div
				className="flex flex-1 items-center justify-center p-basalt-layout"
				data-testid="review-overview-empty"
			>
				<Empty
					icon={<Users />}
					title={t('暂无会议脉络数据', 'No meeting pulse yet')}
					description={t(
						'录完会议或导入逐字稿后，这里会自动按时间与说话人生成地铁线式进程总览。',
						'Once a meeting has turns or workspace topics, Rosō renders a multi-speaker pulse timeline here.',
					)}
				/>
			</div>
		)
	}

	const currentMs = currentSec * 1000

	return (
		<div className="roso-pulse" data-testid="review-overview-pulse">
			{/* Top Sticky Matrix Header (Vertical Speaker Subway Rails + Controls) */}
			<div className="roso-pulse-head">
				<div className="roso-pulse-head-time">{t('时间', 'TIME')}</div>

				<div
					className="roso-pulse-head-rails"
					style={{ width: `${model.lanes.length * LANE_WIDTH_PX}px` }}
					role="group"
					aria-label={t('说话人轨道筛选', 'Speaker track filter')}
				>
					{model.lanes.map((lane) => {
						const isFocused = focusedLaneId === lane.id
						const isDimmed = Boolean(
							(hoveredLaneId ?? focusedLaneId) && (hoveredLaneId ?? focusedLaneId) !== lane.id,
						)
						const headerBtn = (
							<button
								key={lane.id}
								type="button"
								data-testid="pulse-lane-header"
								data-lane-id={lane.id}
								aria-pressed={isFocused}
								title={`${lane.displayName} · ${lane.sharePct}% (${t(
									`${lane.turnCount} 段发言`,
									`${lane.turnCount} turns`,
								)})`}
								className={`roso-pulse-lane-btn roso-pulse-tone ${lane.tone} ${
									isFocused ? 'is-focused' : ''
								} ${isDimmed ? 'is-dimmed' : ''}`}
								onClick={() => handleToggleLaneFocus(lane.id)}
								onMouseEnter={() => setHoveredLaneId(lane.id)}
								onMouseLeave={() => setHoveredLaneId((prev) => (prev === lane.id ? null : prev))}
							>
								<span className="roso-pulse-lane-label">{lane.shortName}</span>
								<span className="roso-pulse-lane-anchor">
									{lane.person ? (
										<PersonAvatar
											name={lane.person.name}
											avatar={lane.person.avatar}
											personId={lane.person.personId}
											email={lane.person.email}
											color={lane.person.color}
											size="xs"
										/>
									) : (
										<span className="roso-pulse-lane-pip" aria-hidden="true" />
									)}
								</span>
							</button>
						)

						return lane.person ? (
							<PersonHoverCard
								key={lane.id}
								person={lane.person}
								onOpenPerson={onOpenPerson}
								side="bottom"
							>
								{headerBtn}
							</PersonHoverCard>
						) : (
							headerBtn
						)
					})}
				</div>

				<div className="roso-pulse-toolbar">
					<div className="roso-pulse-toolbar-top">
						<div className="min-w-0 flex-1">
							<Text size="sm" bold className="truncate">
								{t('会议进程与观点脉络', 'Meeting Pulse & Viewpoints')}
							</Text>
							<Text size="xs" tone="muted" className="block truncate">
								{t(
									'点击左侧说话人轨道聚焦 TA 的观点轨迹 · 点击任意节点展开完整意见',
									'Click a speaker rail to trace their viewpoints · Click any row to inspect',
								)}
							</Text>
						</div>

						<div className="flex shrink-0 flex-wrap items-center gap-1.5">
							{model.hasDecisionOrActionRows ? (
								<Button
									size="sm"
									variant={onlyKeyMoments ? 'secondary' : 'outline'}
									icon={<Sparkles />}
									data-testid="pulse-filter-key"
									onClick={() => setOnlyKeyMoments((prev) => !prev)}
								>
									{t('决策与待办', 'Key Outcomes')}
								</Button>
							) : null}
							<Button
								size="sm"
								variant="ghost"
								onClick={handleToggleAllExpand}
								data-testid="pulse-toggle-all"
							>
								{allExpanded ? t('全部收起', 'Collapse All') : t('展开观点', 'Expand All')}
							</Button>
							<Button size="sm" variant="ghost" icon={<ArrowUp />} onClick={scrollToTop}>
								{t('顶部', 'Top')}
							</Button>
						</div>
					</div>

					<div className="roso-pulse-toolbar-bottom">
						<div className="relative min-w-0 max-w-xs flex-1">
							<Input
								size="sm"
								value={query}
								onChange={(e) => setQuery(e.target.value)}
								placeholder={t('过滤观点、议题或人物…', 'Filter viewpoints, topics, speakers…')}
								aria-label={t('过滤会议概览', 'Filter meeting overview')}
							/>
							{query ? (
								<button
									type="button"
									aria-label={t('清空过滤', 'Clear filter')}
									className="absolute top-1/2 right-2 -translate-y-1/2 text-basalt-muted-foreground hover:text-basalt-foreground"
									onClick={() => setQuery('')}
								>
									<X className="size-3.5" />
								</button>
							) : null}
						</div>

						{focusedLane ? (
							<div
								className={`roso-pulse-focus-pill roso-pulse-tone ${focusedLane.tone}`}
								data-testid="pulse-focused-pill"
							>
								<span className="roso-pulse-mini-dot" aria-hidden="true" />
								<span className="max-w-32 truncate font-medium">{focusedLane.displayName}</span>
								<span className="font-basalt-mono text-basalt-xs opacity-75 tabular-nums">
									{focusedLane.sharePct}%
								</span>
								<Button
									size="sm"
									variant={isolateFocused ? 'secondary' : 'ghost'}
									className="h-5 px-1.5 text-basalt-xs"
									data-testid="pulse-isolate-btn"
									onClick={() => setIsolateFocused((prev) => !prev)}
								>
									{isolateFocused ? t('显示全部行', 'Show All') : t('仅看 TA', 'Only')}
								</Button>
								<button
									type="button"
									aria-label={t('取消聚焦说话人', 'Clear speaker focus')}
									className="inline-flex size-4 items-center justify-center rounded-full opacity-75 hover:opacity-100"
									onClick={() => {
										setFocusedLaneId(null)
										setIsolateFocused(false)
									}}
								>
									<X className="size-3" />
								</button>
							</div>
						) : null}
					</div>
				</div>
			</div>

			{/* Scrollable Multi-Lane Timeline Body */}
			<div className="roso-pulse-scroll" ref={scrollRef}>
				{visibleRows.length === 0 ? (
					<div className="flex flex-1 items-center justify-center py-12">
						<Empty
							icon={<Search />}
							title={t('没有匹配的讨论节点', 'No matching discussion moments')}
							description={t(
								'试试清空筛选词或切换回全部节点。',
								'Clear filters to view the full timeline.',
							)}
							action={
								<Button
									size="sm"
									variant="outline"
									onClick={() => {
										setQuery('')
										setOnlyKeyMoments(false)
										setIsolateFocused(false)
										setFocusedLaneId(null)
									}}
								>
									{t('重置筛选', 'Reset Filters')}
								</Button>
							}
						/>
					</div>
				) : (
					<div className="roso-pulse-rows">
						{visibleRows.map((row) => {
							const isPlayingHere =
								playing &&
								currentMs >= row.startMs &&
								currentMs <= Math.max(row.endMs, row.startMs + 2000)
							return (
								<PulseRowView
									key={row.id}
									row={row}
									lanes={model.lanes}
									laneToneById={laneToneById}
									laneById={laneById}
									focusedLaneId={focusedLaneId}
									hoveredLaneId={hoveredLaneId}
									isExpanded={expandedIds.has(row.id)}
									isPlayingHere={isPlayingHere}
									hasAudio={hasAudio}
									onToggleExpand={handleToggleExpand}
									onSelectLane={handleSelectLaneFromDot}
									onSeekAndPlay={onSeekAndPlay}
									onJumpToTurn={onJumpToTurn}
								/>
							)
						})}
					</div>
				)}
			</div>

			{/* Compact Bottom Pulse Meta Strip */}
			<div className="roso-pulse-foot">
				<div className="flex min-w-0 items-center gap-2">
					<span className="roso-pulse-brand">Rosō Pulse</span>
					<Text size="xs" tone="muted" className="truncate font-basalt-mono tabular-nums">
						{t(
							`${model.lanes.length} 条声道轨 · ${visibleRows.length}/${model.rows.length} 个讨论节点 · ${model.totalTurns} 段发言 · ${formatDurationClock(Math.floor(model.totalDurationMs / 1000))}`,
							`${model.lanes.length} speaker rails · ${visibleRows.length}/${model.rows.length} moments · ${model.totalTurns} turns · ${formatDurationClock(Math.floor(model.totalDurationMs / 1000))}`,
						)}
					</Text>
				</div>

				<div className="flex shrink-0 items-center gap-2">
					{hasAudio && (playing || currentSec > 0) ? (
						<Button
							size="sm"
							variant="outline"
							icon={playing ? <Pause /> : <Play />}
							className="h-6 px-2 font-basalt-mono text-basalt-xs tabular-nums"
							onClick={onTogglePlay}
						>
							{formatDurationClock(currentSec)}
						</Button>
					) : null}
				</div>
			</div>
		</div>
	)
})
