import {
	Badge,
	Button,
	Checkbox,
	Input,
	LayerCard,
	SegmentControl,
	Spinner,
	Text,
	toast,
} from '@nocoo/basalt'
import { Empty } from '@nocoo/basalt/components/empty'
import { FilterBar } from '@nocoo/basalt/components/filter-bar'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import {
	ArrowRight,
	CheckCheck,
	CheckCircle2,
	EyeOff,
	ListChecks,
	RefreshCw,
	RotateCcw,
	Search,
} from '@nocoo/basalt/icons'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
	applyActionStatusTarget,
	isActionOpen,
	normalizeActionStatusTarget,
} from '../../shared/actionStatus.ts'
import type {
	ActionStatusFilter,
	ActionStatusPatch,
	AggregatedActionItem,
	BatchActionStatusPatch,
	MeetingSeries,
	PersonProfile,
} from '../../shared/types.ts'
import { InlinePersonTag } from '../components/PersonAvatar.tsx'
import { SeriesFilterCombobox } from '../components/ui.tsx'
import { useI18n } from '../i18n.tsx'
import { resolveSpeakerDisplay } from '../viewmodels/peopleState.ts'
import type { AppViewTab } from '../viewmodels/sessionState.ts'

interface MeetingActionGroup {
	meetingId: string
	meetingTitle: string
	seriesName?: string
	items: AggregatedActionItem[]
}

function matchesStatusFilter(
	action: AggregatedActionItem['action'],
	filter: ActionStatusFilter,
): boolean {
	const isDismissed = Boolean(action.dismissed)
	const isDone = !isDismissed && Boolean(action.done)
	if (filter === 'open') return !isDone && !isDismissed
	if (filter === 'done') return isDone
	if (filter === 'dismissed') return isDismissed
	return true
}

export function ActionsView({
	series,
	people = [],
	onFetchActions,
	onSetActionStatus,
	onBatchSetActionsStatus,
	onSelectMeeting,
	onOpenPerson,
	notify,
}: {
	series: readonly MeetingSeries[]
	people?: readonly PersonProfile[]
	onFetchActions: (options?: {
		status?: ActionStatusFilter
		seriesId?: string
		owner?: string
	}) => Promise<AggregatedActionItem[]>
	onSetActionStatus: (
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	) => Promise<void>
	onBatchSetActionsStatus: (
		meetingId: string,
		patch: BatchActionStatusPatch,
		openDeltaHint?: number,
	) => Promise<{ updatedCount: number }>
	onSelectMeeting: (meetingId: string, switchView?: AppViewTab) => Promise<void>
	onOpenPerson?: (personId: string) => void
	notify: (text: string) => void
}) {
	const { t } = useI18n()
	const [status, setStatus] = useState<ActionStatusFilter>('open')
	const [seriesId, setSeriesId] = useState<string | null>(null)
	const [ownerQuery, setOwnerQuery] = useState('')
	const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null)
	const [items, setItems] = useState<AggregatedActionItem[]>([])
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [savingKeys, setSavingKeys] = useState<Record<string, boolean>>({})
	const [busyMeetings, setBusyMeetings] = useState<
		Record<string, 'complete' | 'dismiss' | 'restore'>
	>({})

	const load = useCallback(async () => {
		setLoading(true)
		setError(null)
		try {
			const data = await onFetchActions({
				status,
				seriesId: seriesId ?? undefined,
				owner: ownerQuery.trim() || undefined,
			})
			setItems(data)
		} catch (err) {
			setError(err instanceof Error ? err.message : t('加载行动待办失败', 'Failed to load actions'))
		} finally {
			setLoading(false)
		}
	}, [onFetchActions, status, seriesId, ownerQuery, t])

	useEffect(() => {
		const timer = window.setTimeout(() => {
			void load()
		}, 120)
		return () => window.clearTimeout(timer)
	}, [load])

	const groups = useMemo<MeetingActionGroup[]>(() => {
		const map = new Map<string, MeetingActionGroup>()
		for (const item of items) {
			const existing = map.get(item.meetingId)
			if (existing) {
				existing.items.push(item)
			} else {
				map.set(item.meetingId, {
					meetingId: item.meetingId,
					meetingTitle: item.meetingTitle,
					seriesName: item.seriesName,
					items: [item],
				})
			}
		}
		return [...map.values()]
	}, [items])

	useEffect(() => {
		if (selectedMeetingId && !groups.some((g) => g.meetingId === selectedMeetingId)) {
			setSelectedMeetingId(null)
		}
	}, [groups, selectedMeetingId])

	const visibleGroups = useMemo(
		() => (selectedMeetingId ? groups.filter((g) => g.meetingId === selectedMeetingId) : groups),
		[groups, selectedMeetingId],
	)

	const handlePatchItem = async (
		item: AggregatedActionItem,
		patch: ActionStatusPatch,
		successMessage: string,
	) => {
		const key = `${item.meetingId}:${item.action.id}`
		if (savingKeys[key] || busyMeetings[item.meetingId]) return
		const target = normalizeActionStatusTarget(patch)
		setSavingKeys((prev) => ({ ...prev, [key]: true }))
		setItems((prev) => {
			const updated = prev.map((entry) =>
				entry.meetingId === item.meetingId && entry.action.id === item.action.id
					? { ...entry, action: applyActionStatusTarget(entry.action, target).next }
					: entry,
			)
			return updated.filter((entry) => matchesStatusFilter(entry.action, status))
		})
		try {
			await onSetActionStatus(item.meetingId, item.action.id, patch)
			notify(successMessage)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('更新待办状态失败', 'Failed to update action'),
			)
			await load()
		} finally {
			setSavingKeys((prev) => {
				const copy = { ...prev }
				delete copy[key]
				return copy
			})
		}
	}

	const handleToggle = (item: AggregatedActionItem) => {
		const nextDone = !item.action.done
		return handlePatchItem(
			item,
			{ done: nextDone, dismissed: false },
			nextDone
				? t('已标记为完成', 'Marked action as done')
				: t('已重新打开待办', 'Reopened action item'),
		)
	}

	const handleBatchMeetingActions = async (
		group: MeetingActionGroup,
		mode: 'complete' | 'dismiss' | 'restore',
	) => {
		if (busyMeetings[group.meetingId]) return
		const targetItems =
			mode === 'restore'
				? group.items.filter((i) => Boolean(i.action.dismissed))
				: group.items.filter((i) => isActionOpen(i.action))
		if (targetItems.length === 0) return

		const targetIds = targetItems.map((i) => i.action.id)
		const targetIdSet = new Set(targetIds)
		const patch: BatchActionStatusPatch =
			mode === 'complete'
				? { done: true, actionIds: targetIds }
				: mode === 'dismiss'
					? { dismissed: true, actionIds: targetIds }
					: { dismissed: false, done: false, actionIds: targetIds }
		const targetState = normalizeActionStatusTarget(patch)
		const openDeltaHint = mode === 'restore' ? targetItems.length : -targetItems.length

		setBusyMeetings((prev) => ({ ...prev, [group.meetingId]: mode }))
		setItems((prev) => {
			const updated = prev.map((entry) =>
				entry.meetingId === group.meetingId && targetIdSet.has(entry.action.id)
					? { ...entry, action: applyActionStatusTarget(entry.action, targetState).next }
					: entry,
			)
			return updated.filter((entry) => matchesStatusFilter(entry.action, status))
		})

		try {
			await onBatchSetActionsStatus(group.meetingId, patch, openDeltaHint)
			if (mode === 'complete') {
				notify(
					t(
						`已完成「${group.meetingTitle}」的 ${targetItems.length} 项待办`,
						`Completed ${targetItems.length} actions in "${group.meetingTitle}"`,
					),
				)
			} else if (mode === 'dismiss') {
				notify(
					t(
						`已忽略「${group.meetingTitle}」的 ${targetItems.length} 项待办`,
						`Dismissed ${targetItems.length} actions in "${group.meetingTitle}"`,
					),
				)
			} else {
				notify(
					t(
						`已恢复「${group.meetingTitle}」的 ${targetItems.length} 项待办`,
						`Restored ${targetItems.length} actions in "${group.meetingTitle}"`,
					),
				)
			}
		} catch (err) {
			toast.danger(
				err instanceof Error
					? err.message
					: t('批量更新待办失败', 'Failed to batch update actions'),
			)
			await load()
		} finally {
			setBusyMeetings((prev) => {
				const copy = { ...prev }
				delete copy[group.meetingId]
				return copy
			})
		}
	}

	const sourceBadgeLabel = (source: AggregatedActionItem['source']) => {
		switch (source) {
			case 'notes':
				return t('纪要', 'Notes')
			case 'workspace':
				return 'Workspace'
			case 'both':
				return t('双源同步', 'Synced')
		}
	}

	const hasActiveFilters = Boolean(seriesId || ownerQuery.trim() || status !== 'open')

	return (
		<div className="roso-view-split" data-testid="actions-view">
			<PageHeader
				title={t('行动待办', 'Actions')}
				description={
					groups.length > 0
						? t(
								`${items.length} 项 · 来自 ${groups.length} 场会议 · 自动汇总自纪要与 Workspace`,
								`${items.length} items across ${groups.length} meetings · Aggregated from notes and workspaces`,
							)
						: t(
								`${items.length} 项 · 自动汇总自各场会议纪要与 Workspace`,
								`${items.length} items · Aggregated across meeting notes and workspaces`,
							)
				}
				actions={
					<Button
						variant="outline"
						icon={<RefreshCw />}
						loading={loading}
						className="shrink-0 whitespace-nowrap"
						onClick={() => void load()}
					>
						{t('刷新', 'Refresh')}
					</Button>
				}
				filters={
					<FilterBar
						label={t('筛选行动待办', 'Filter actions')}
						active={hasActiveFilters}
						clearLabel={t('重置筛选', 'Reset')}
						onClear={() => {
							setStatus('open')
							setSeriesId(null)
							setOwnerQuery('')
							setSelectedMeetingId(null)
						}}
					>
						<SegmentControl
							aria-label={t('待办状态', 'Action status')}
							value={status}
							onValueChange={(v) => setStatus(v as ActionStatusFilter)}
							options={[
								{ value: 'open', label: t('未完成', 'Open') },
								{ value: 'done', label: t('已完成', 'Done') },
								{ value: 'dismissed', label: t('已忽略', 'Dismissed') },
								{ value: 'all', label: t('全部', 'All') },
							]}
						/>

						<div className="relative min-w-44 max-w-64 flex-1">
							<Input
								aria-label={t('按负责人筛选', 'Filter by owner')}
								placeholder={t('按负责人筛选…', 'Filter by owner…')}
								value={ownerQuery}
								onChange={(e) => setOwnerQuery(e.target.value)}
							/>
						</div>

						{series.length > 0 ? (
							<SeriesFilterCombobox
								series={series}
								value={seriesId}
								onChange={setSeriesId}
								aria-label={t('按系列筛选', 'Filter by series')}
								className="w-52 shrink-0"
							/>
						) : null}
					</FilterBar>
				}
			/>

			{error ? (
				<LayerCard className="flex min-h-56 items-center justify-center">
					<Empty
						icon={<ListChecks />}
						title={t('加载行动待办失败', 'Failed to load actions')}
						description={error}
						action={
							<Button variant="outline" icon={<RefreshCw />} onClick={() => void load()}>
								{t('重试', 'Retry')}
							</Button>
						}
					/>
				</LayerCard>
			) : loading && items.length === 0 ? (
				<LayerCard className="flex min-h-56 items-center justify-center">
					<div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-muted-foreground">
						<Spinner size="sm" />
						<span>{t('正在汇总跨会议待办…', 'Loading cross-meeting actions…')}</span>
					</div>
				</LayerCard>
			) : groups.length === 0 ? (
				<LayerCard className="flex min-h-56 items-center justify-center">
					<Empty
						icon={ownerQuery.trim() || seriesId ? <Search /> : <CheckCircle2 />}
						title={
							ownerQuery.trim() || seriesId
								? t('没有匹配的行动待办', 'No matching action items')
								: status === 'open'
									? t('暂无未完成的行动待办', 'All caught up — no open actions')
									: status === 'done'
										? t('暂无已完成的行动待办', 'No completed actions yet')
										: status === 'dismissed'
											? t('暂无已忽略的行动待办', 'No dismissed actions')
											: t('还没有任何行动待办', 'No action items yet')
						}
						description={
							ownerQuery.trim() || seriesId
								? t(
										'尝试清除负责人或系列筛选条件查看全部待办。',
										'Clear the owner or series filter to see all action items.',
									)
								: status === 'dismissed'
									? t(
											'在待办中忽略的条目会保留在这里，随时可以恢复。',
											'Dismissed actions stay here and can be restored anytime.',
										)
									: t(
											'会议结束后，AI 自动提炼的行动项会自动汇总到这里，勾选状态与会议纪要双向同步。',
											'Action items extracted from meetings appear here automatically and stay synced with each meeting note.',
										)
						}
						action={
							hasActiveFilters ? (
								<Button
									variant="outline"
									onClick={() => {
										setStatus('open')
										setSeriesId(null)
										setOwnerQuery('')
										setSelectedMeetingId(null)
									}}
								>
									{t('查看未完成待办', 'Show Open Actions')}
								</Button>
							) : undefined
						}
					/>
				</LayerCard>
			) : (
				<div className="roso-split-grid" data-split="actions" data-testid="actions-split-grid">
					<LayerCard
						className="roso-split-pane roso-split-pane-list flex flex-col"
						data-testid="actions-meeting-index"
					>
						<LayerCard.Header divided className="py-basalt-space-md">
							<LayerCard.Title className="text-basalt-base">
								{t('按会议分组', 'By Meeting')}
							</LayerCard.Title>
							<Badge tone="neutral">{t(`${groups.length} 场`, `${groups.length}`)}</Badge>
						</LayerCard.Header>
						<LayerCard.Body className="roso-split-scroll p-basalt-card-sm">
							<div className="space-y-1">
								<button
									type="button"
									data-testid="actions-index-all"
									aria-pressed={selectedMeetingId === null}
									onClick={() => setSelectedMeetingId(null)}
									className={`basalt-focus flex w-full items-center justify-between gap-2 rounded-basalt-md px-2.5 py-2 text-left transition-colors ${
										selectedMeetingId === null
											? 'bg-basalt-accent/15 text-basalt-foreground ring-1 ring-basalt-accent/35'
											: 'text-basalt-muted-foreground hover:bg-basalt-muted/40 hover:text-basalt-foreground'
									}`}
								>
									<span className="truncate text-basalt-sm font-medium">
										{t('全部会议', 'All Meetings')}
									</span>
									<Badge tone={selectedMeetingId === null ? 'info' : 'neutral'}>
										{items.length}
									</Badge>
								</button>

								{groups.map((group) => {
									const isSelected = selectedMeetingId === group.meetingId
									return (
										<button
											key={group.meetingId}
											type="button"
											data-testid="actions-index-item"
											data-meeting-id={group.meetingId}
											aria-pressed={isSelected}
											onClick={() =>
												setSelectedMeetingId((prev) =>
													prev === group.meetingId ? null : group.meetingId,
												)
											}
											className={`basalt-focus flex w-full items-center justify-between gap-2 rounded-basalt-md px-2.5 py-2 text-left transition-colors ${
												isSelected
													? 'bg-basalt-accent/15 text-basalt-foreground ring-1 ring-basalt-accent/35'
													: 'text-basalt-foreground hover:bg-basalt-muted/40'
											}`}
										>
											<div className="min-w-0 flex-1 space-y-0.5">
												<div className="truncate text-basalt-sm font-medium leading-snug">
													{group.meetingTitle}
												</div>
												{group.seriesName ? (
													<div className="truncate text-basalt-xs text-basalt-muted-foreground">
														{group.seriesName}
													</div>
												) : null}
											</div>
											<Badge
												tone={isSelected ? 'info' : 'neutral'}
												className="shrink-0 tabular-nums"
											>
												{group.items.length}
											</Badge>
										</button>
									)
								})}
							</div>
						</LayerCard.Body>
					</LayerCard>

					<div className="roso-split-pane flex min-h-0 flex-col" data-testid="actions-list-pane">
						<div className="roso-split-scroll -mx-3 -mt-1.5 px-3 pt-1.5 pb-basalt-layout">
							<div className="w-full space-y-basalt-layout">
								{visibleGroups.map((group) => {
									const openItems = group.items.filter((i) => isActionOpen(i.action))
									const dismissedItems = group.items.filter((i) => Boolean(i.action.dismissed))
									const groupBusy = busyMeetings[group.meetingId]
									return (
										<LayerCard
											key={group.meetingId}
											data-testid="action-meeting-group"
											data-meeting-id={group.meetingId}
										>
											<LayerCard.Header
												divided
												className="flex-wrap gap-y-basalt-space-sm py-basalt-space-md"
											>
												<div className="flex min-w-0 flex-1 flex-wrap items-center gap-basalt-space-sm">
													<LayerCard.Title className="truncate">
														{group.meetingTitle}
													</LayerCard.Title>
													{group.seriesName ? (
														<Badge tone="neutral">{group.seriesName}</Badge>
													) : null}
													<Badge
														tone={status === 'dismissed' ? 'neutral' : 'info'}
														className="tabular-nums"
													>
														{group.items.length}
													</Badge>
												</div>
												<div className="flex shrink-0 flex-wrap items-center gap-basalt-space-xs">
													{openItems.length > 0 ? (
														<>
															<Button
																size="sm"
																variant="outline"
																icon={<CheckCheck />}
																data-testid="meeting-actions-complete-all"
																loading={groupBusy === 'complete'}
																disabled={Boolean(groupBusy)}
																className="shrink-0 whitespace-nowrap"
																onClick={() => void handleBatchMeetingActions(group, 'complete')}
															>
																{t('全部完成', 'Complete All')}
															</Button>
															<Button
																size="sm"
																variant="ghost"
																icon={<EyeOff />}
																data-testid="meeting-actions-dismiss-all"
																loading={groupBusy === 'dismiss'}
																disabled={Boolean(groupBusy)}
																className="shrink-0 whitespace-nowrap text-basalt-muted-foreground hover:text-basalt-foreground"
																onClick={() => void handleBatchMeetingActions(group, 'dismiss')}
															>
																{t('全部忽略', 'Dismiss All')}
															</Button>
														</>
													) : dismissedItems.length > 0 ? (
														<Button
															size="sm"
															variant="outline"
															icon={<RotateCcw />}
															data-testid="meeting-actions-restore-all"
															loading={groupBusy === 'restore'}
															disabled={Boolean(groupBusy)}
															className="shrink-0 whitespace-nowrap"
															onClick={() => void handleBatchMeetingActions(group, 'restore')}
														>
															{t('全部恢复', 'Restore All')}
														</Button>
													) : null}
													<Button
														size="sm"
														variant="ghost"
														icon={<ArrowRight />}
														className="-mr-basalt-space-sm shrink-0 whitespace-nowrap"
														onClick={() => void onSelectMeeting(group.meetingId, 'review')}
													>
														{t('查看复盘', 'Open Review')}
													</Button>
												</div>
											</LayerCard.Header>
											<LayerCard.Body className="p-0">
												<ul className="divide-y divide-basalt-border/70">
													{group.items.map((item, idx) => {
														const key = `${item.meetingId}:${item.action.id}`
														const busy = Boolean(savingKeys[key]) || Boolean(groupBusy)
														const isDismissed = Boolean(item.action.dismissed)
														const isDone = !isDismissed && Boolean(item.action.done)
														return (
															<li
																key={`${key}:${idx}`}
																data-testid="action-row"
																data-action-id={item.action.id}
																className="flex flex-col gap-1.5 px-basalt-card py-basalt-space-sm sm:flex-row sm:items-center sm:justify-between sm:gap-basalt-space-md"
															>
																<div className="flex min-w-0 flex-1 items-start gap-basalt-space-md">
																	<div className="pt-0.5">
																		<Checkbox
																			aria-label={item.action.text}
																			checked={isDone}
																			disabled={busy}
																			onCheckedChange={() => void handleToggle(item)}
																		/>
																	</div>
																	<Text
																		size="sm"
																		className={
																			isDone || isDismissed
																				? 'min-w-0 flex-1 leading-relaxed text-basalt-muted-foreground line-through'
																				: 'min-w-0 flex-1 leading-relaxed text-basalt-foreground'
																		}
																	>
																		{item.action.text}
																	</Text>
																</div>
																<div className="flex shrink-0 flex-wrap items-center gap-basalt-space-xs pl-7 sm:pl-0">
																	{item.action.owner ? (
																		<InlinePersonTag
																			person={
																				resolveSpeakerDisplay(item.action.owner, [], people).person
																			}
																			fallbackLabel={item.action.owner}
																			onOpenPerson={onOpenPerson}
																		/>
																	) : null}
																	<Badge tone="neutral">{sourceBadgeLabel(item.source)}</Badge>
																	{isDismissed ? (
																		<Badge tone="neutral">{t('已忽略', 'Dismissed')}</Badge>
																	) : null}
																	{isDismissed ? (
																		<Button
																			size="icon-sm"
																			variant="ghost"
																			icon={<RotateCcw />}
																			data-testid="action-restore-btn"
																			aria-label={t('恢复此待办', 'Restore action')}
																			title={t('恢复此待办', 'Restore action')}
																			disabled={busy}
																			onClick={() =>
																				void handlePatchItem(
																					item,
																					{ dismissed: false, done: false },
																					t('已恢复待办', 'Restored action item'),
																				)
																			}
																		/>
																	) : !isDone ? (
																		<Button
																			size="icon-sm"
																			variant="ghost"
																			icon={<EyeOff />}
																			data-testid="action-dismiss-btn"
																			aria-label={t('忽略此待办', 'Dismiss action')}
																			title={t('忽略此待办', 'Dismiss action')}
																			disabled={busy}
																			className="text-basalt-muted-foreground hover:text-basalt-foreground"
																			onClick={() =>
																				void handlePatchItem(
																					item,
																					{ dismissed: true },
																					t('已忽略待办', 'Dismissed action item'),
																				)
																			}
																		/>
																	) : null}
																</div>
															</li>
														)
													})}
												</ul>
											</LayerCard.Body>
										</LayerCard>
									)
								})}
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	)
}
