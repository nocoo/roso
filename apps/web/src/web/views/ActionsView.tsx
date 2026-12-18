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
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { ArrowRight, CheckCircle2, ListChecks, RefreshCw, Search } from '@nocoo/basalt/icons'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AggregatedActionItem, MeetingSeries, PersonProfile } from '../../shared/types.ts'
import { InlinePersonTag } from '../components/PersonAvatar.tsx'
import { useI18n } from '../i18n.tsx'
import { resolveSpeakerDisplay } from '../viewmodels/peopleState.ts'
import type { AppViewTab } from '../viewmodels/sessionState.ts'

type ActionFilterStatus = 'open' | 'done' | 'all'

const ALL_SERIES = '__all__'

interface MeetingActionGroup {
	meetingId: string
	meetingTitle: string
	seriesName?: string
	items: AggregatedActionItem[]
}

export function ActionsView({
	series,
	people = [],
	onFetchActions,
	onSetActionStatus,
	onSelectMeeting,
	onOpenPerson,
	notify,
}: {
	series: readonly MeetingSeries[]
	people?: readonly PersonProfile[]
	onFetchActions: (options?: {
		status?: ActionFilterStatus
		seriesId?: string
		owner?: string
	}) => Promise<AggregatedActionItem[]>
	onSetActionStatus: (meetingId: string, actionId: string, done: boolean) => Promise<void>
	onSelectMeeting: (meetingId: string, switchView?: AppViewTab) => Promise<void>
	onOpenPerson?: (personId: string) => void
	notify: (text: string) => void
}) {
	const { t } = useI18n()
	const [status, setStatus] = useState<ActionFilterStatus>('open')
	const [seriesId, setSeriesId] = useState<string | null>(null)
	const [ownerQuery, setOwnerQuery] = useState('')
	const [items, setItems] = useState<AggregatedActionItem[]>([])
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [savingKeys, setSavingKeys] = useState<Record<string, boolean>>({})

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

	const handleToggle = async (item: AggregatedActionItem) => {
		const key = `${item.meetingId}:${item.action.id}`
		if (savingKeys[key]) return
		const nextDone = !item.action.done
		setSavingKeys((prev) => ({ ...prev, [key]: true }))
		setItems((prev) => {
			const updated = prev.map((entry) =>
				entry.meetingId === item.meetingId && entry.action.id === item.action.id
					? { ...entry, action: { ...entry.action, done: nextDone } }
					: entry,
			)
			if (status === 'open' && nextDone) {
				return updated.filter(
					(entry) => !(entry.meetingId === item.meetingId && entry.action.id === item.action.id),
				)
			}
			if (status === 'done' && !nextDone) {
				return updated.filter(
					(entry) => !(entry.meetingId === item.meetingId && entry.action.id === item.action.id),
				)
			}
			return updated
		})
		try {
			await onSetActionStatus(item.meetingId, item.action.id, nextDone)
			notify(
				nextDone
					? t('已标记为完成', 'Marked action as done')
					: t('已重新打开待办', 'Reopened action item'),
			)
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
		<div className="flex min-h-0 flex-1 flex-col gap-basalt-layout" data-testid="actions-view">
			<PageHeader
				title={t('行动待办', 'Actions')}
				description={t(
					`${items.length} 项 · 自动汇总自各场会议纪要与 Workspace`,
					`${items.length} items · Aggregated across meeting notes and workspaces`,
				)}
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
						}}
					>
						<SegmentControl
							aria-label={t('待办状态', 'Action status')}
							value={status}
							onValueChange={(v) => setStatus(v as ActionFilterStatus)}
							options={[
								{ value: 'open', label: t('未完成', 'Open') },
								{ value: 'done', label: t('已完成', 'Done') },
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
							<Select
								value={seriesId ?? ALL_SERIES}
								onValueChange={(v) => setSeriesId(v === ALL_SERIES ? null : v)}
							>
								<SelectTrigger aria-label={t('按系列筛选', 'Filter by series')} className="w-44">
									<SelectValue placeholder={t('全部系列', 'All series')} />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={ALL_SERIES}>{t('全部系列', 'All series')}</SelectItem>
									{series.map((s) => (
										<SelectItem key={s.id} value={s.id}>
											{s.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : null}
					</FilterBar>
				}
			/>

			<div className="relative -mx-3 min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-1 pb-2">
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
											: t('还没有任何行动待办', 'No action items yet')
							}
							description={
								ownerQuery.trim() || seriesId
									? t(
											'尝试清除负责人或系列筛选条件查看全部待办。',
											'Clear the owner or series filter to see all action items.',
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
										}}
									>
										{t('查看未完成待办', 'Show Open Actions')}
									</Button>
								) : undefined
							}
						/>
					</LayerCard>
				) : (
					<div className="w-full max-w-4xl space-y-basalt-layout pb-basalt-layout">
						{groups.map((group) => (
							<LayerCard key={group.meetingId}>
								<LayerCard.Header divided className="py-basalt-space-lg">
									<div className="flex min-w-0 flex-1 flex-wrap items-center gap-basalt-space-sm">
										<LayerCard.Title className="truncate">{group.meetingTitle}</LayerCard.Title>
										{group.seriesName ? <Badge tone="neutral">{group.seriesName}</Badge> : null}
										<Badge tone="info">{group.items.length}</Badge>
									</div>
									<Button
										size="sm"
										variant="ghost"
										icon={<ArrowRight />}
										className="-my-basalt-space-sm -mr-basalt-space-sm shrink-0 whitespace-nowrap"
										onClick={() => void onSelectMeeting(group.meetingId, 'review')}
									>
										{t('查看复盘', 'Open Review')}
									</Button>
								</LayerCard.Header>
								<LayerCard.Body className="p-0">
									<ul className="divide-y divide-basalt-border/70">
										{group.items.map((item, idx) => {
											const key = `${item.meetingId}:${item.action.id}`
											const busy = Boolean(savingKeys[key])
											return (
												<li
													key={`${key}:${idx}`}
													data-testid="action-row"
													className="flex items-start gap-basalt-space-md px-basalt-card py-basalt-space-md"
												>
													<div className="pt-0.5">
														<Checkbox
															aria-label={item.action.text}
															checked={item.action.done}
															disabled={busy}
															onCheckedChange={() => void handleToggle(item)}
														/>
													</div>
													<div className="min-w-0 flex-1 space-y-1">
														<Text
															size="sm"
															className={
																item.action.done
																	? 'leading-relaxed text-basalt-muted-foreground line-through'
																	: 'leading-relaxed text-basalt-foreground'
															}
														>
															{item.action.text}
														</Text>
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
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
														</div>
													</div>
												</li>
											)
										})}
									</ul>
								</LayerCard.Body>
							</LayerCard>
						))}
					</div>
				)}
			</div>
		</div>
	)
}
