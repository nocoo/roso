import {
	Badge,
	Button,
	Checkbox,
	Combobox,
	DescriptionList,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
	Field,
	Input,
	LayerCard,
	SegmentControl,
	Switch,
	Text,
	Textarea,
	toast,
} from '@nocoo/basalt'
import { Code } from '@nocoo/basalt/components/code'
import { ConfirmDialog } from '@nocoo/basalt/components/confirm-dialog'
import { Empty } from '@nocoo/basalt/components/empty'
import { FilterBar } from '@nocoo/basalt/components/filter-bar'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { TAG_COLORS as BASALT_TAG_COLORS, TagBadge } from '@nocoo/basalt/components/tag-badge'
import { Toggle } from '@nocoo/basalt/components/toggle'
import {
	ArrowRight,
	AudioLines,
	BookPlus,
	Check,
	ChevronDown,
	Clock,
	Cloud,
	CloudOff,
	CloudUpload,
	FileText,
	FolderKanban,
	Laptop,
	Layers,
	ListChecks,
	Mail,
	Mic,
	Pencil,
	Plus,
	Presentation,
	Radio,
	Search,
	Sparkles,
	Trash2,
	X,
} from '@nocoo/basalt/icons'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import {
	MEETING_SCENES,
	type MeetingDetail,
	type MeetingScene,
	type MeetingSeries,
	type MeetingSummary,
	type PersonProfile,
	type PluginRunRecord,
	type PluginScope,
	type RecordingMode,
	type UiLocale,
	type WorkspaceTag,
} from '../../shared/types.ts'
import { formatDefaultMeetingTitle } from '../../shared/workspaceMarkdown.ts'
import { PersonAvatar, PersonHoverCard } from '../components/PersonAvatar.tsx'
import { type BuiltinPluginId, PluginRunModal } from '../components/PluginWidgets.tsx'
import {
	AudioLevelMeter,
	recordingModeShortLabel,
	SeriesFilterCombobox,
	SeriesPicker,
	TagPicker,
} from '../components/ui.tsx'
import { useI18n } from '../i18n.tsx'
import { toResolvedPersonCard } from '../viewmodels/peopleState.ts'
import {
	type AppViewTab,
	filterMeetingsForView,
	filterUpNextMeetings,
	formatCompactDuration,
	formatDurationClock,
	formatScheduledWindow,
	partitionUpcomingMeetings,
	sceneAccentColor,
	summarizeVaultMetrics,
} from '../viewmodels/sessionState.ts'
import type { CreateMeetingFormInput } from '../viewmodels/useMeetingSessionViewModel.ts'

function formatDayGroup(iso: string, locale: UiLocale = 'zh'): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return locale === 'en' ? 'Recent' : '近期'
	const now = new Date()
	const sameDay =
		d.getFullYear() === now.getFullYear() &&
		d.getMonth() === now.getMonth() &&
		d.getDate() === now.getDate()
	if (locale === 'en') {
		const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
		return sameDay ? `${label} · Today` : label
	}
	const label = `${d.getMonth() + 1} 月 ${d.getDate()} 日`
	return sameDay ? `${label} · 今天` : label
}

function formatClockHm(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return '00:00'
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const HISTORY_INITIAL_LIMIT = 60
const HISTORY_PAGE_SIZE = 60

function highlight(text: string, query: string) {
	if (!query) return text
	const index = text.toLowerCase().indexOf(query.toLowerCase())
	if (index < 0) return text
	return (
		<>
			{text.slice(0, index)}
			<mark className="rounded-basalt-sm bg-basalt-warning-tint px-0.5 text-basalt-foreground">
				{text.slice(index, index + query.length)}
			</mark>
			{text.slice(index + query.length)}
		</>
	)
}

const UpcomingMeetingRow = memo(function UpcomingMeetingRow({
	meeting,
	isCurrent,
	isChecked,
	selectMode,
	searchQuery,
	tagById,
	busyAction,
	sttConfigured,
	onToggleSelect,
	onSelectMeeting,
	onResumeMeeting,
}: {
	meeting: MeetingSummary
	isCurrent: boolean
	isChecked: boolean
	selectMode: boolean
	searchQuery: string
	tagById: ReadonlyMap<string, WorkspaceTag>
	busyAction: boolean
	sttConfigured: boolean
	onToggleSelect: (id: string) => void
	onSelectMeeting: (id: string) => void
	onResumeMeeting: (id: string) => void
}) {
	const { t } = useI18n()
	const firstTagColor = meeting.tagIds.map((tid) => tagById.get(tid)?.color).find(Boolean)
	const rowAccent = meeting.seriesColor ?? firstTagColor ?? sceneAccentColor(meeting.scene)
	const schedLabel =
		formatScheduledWindow(meeting.scheduledStartAt, meeting.scheduledEndAt) ||
		formatClockHm(meeting.createdAt)
	const attendeeCount = meeting.attendees?.length ?? 0
	return (
		<div
			data-accent={rowAccent}
			className={`roso-meeting-row ${isCurrent && !selectMode ? 'active' : ''} ${isChecked ? 'checked' : ''}`}
		>
			{selectMode ? (
				<div className="flex shrink-0 items-center pt-0.5">
					<Checkbox
						aria-label={t(`选择 ${meeting.title}`, `Select ${meeting.title}`)}
						checked={isChecked}
						onCheckedChange={() => onToggleSelect(meeting.id)}
					/>
				</div>
			) : null}
			<button
				type="button"
				className="roso-meeting-trigger basalt-focus"
				aria-current={isCurrent && !selectMode ? 'true' : undefined}
				onClick={() => {
					if (selectMode) {
						onToggleSelect(meeting.id)
					} else {
						onSelectMeeting(meeting.id)
					}
				}}
			>
				<span className="roso-meeting-time shrink-0 whitespace-nowrap font-basalt-mono tabular-nums">
					{schedLabel}
				</span>
				<span className="roso-meeting-body">
					<span className="roso-meeting-top">
						<span className="roso-meeting-title" title={meeting.title}>
							{highlight(meeting.title, searchQuery)}
						</span>
						<span className="roso-meeting-aside">
							{attendeeCount > 0 ? (
								<Badge tone="info" className="shrink-0 whitespace-nowrap">
									{t(`${attendeeCount} 人`, `${attendeeCount}`)}
								</Badge>
							) : null}
						</span>
					</span>
					{meeting.seriesName || meeting.agenda ? (
						<span className="roso-meeting-subrow">
							{meeting.seriesName ? (
								<span
									className="roso-series-pill shrink-0"
									data-series-color={meeting.seriesColor ?? 'neutral'}
								>
									<span className="roso-series-dot" />
									<span>{meeting.seriesName}</span>
								</span>
							) : null}
							{meeting.agenda ? (
								<span className="roso-meeting-snippet">{meeting.agenda}</span>
							) : null}
						</span>
					) : null}
				</span>
			</button>
			{!selectMode ? (
				<div className="flex shrink-0 items-center pl-basalt-space-sm">
					<Button
						size="sm"
						variant="outline"
						icon={<Radio />}
						className="shrink-0 whitespace-nowrap"
						disabled={busyAction || !sttConfigured}
						onClick={() => onResumeMeeting(meeting.id)}
					>
						{t('开始录制', 'Start')}
					</Button>
				</div>
			) : null}
		</div>
	)
})

const MeetingLibraryRow = memo(function MeetingLibraryRow({
	meeting,
	isCurrent,
	isChecked,
	selectMode,
	searchQuery,
	tagById,
	localDeviceName,
	locale,
	onToggleSelect,
	onSelectMeeting,
}: {
	meeting: MeetingSummary
	isCurrent: boolean
	isChecked: boolean
	selectMode: boolean
	searchQuery: string
	tagById: ReadonlyMap<string, WorkspaceTag>
	localDeviceName: string
	locale: UiLocale
	onToggleSelect: (id: string) => void
	onSelectMeeting: (id: string) => void
}) {
	const { t } = useI18n()
	const firstTagColor = meeting.tagIds.map((tid) => tagById.get(tid)?.color).find(Boolean)
	const rowAccent = meeting.seriesColor ?? firstTagColor ?? sceneAccentColor(meeting.scene)
	const showRemoteDevice = Boolean(
		meeting.sourceDeviceName && localDeviceName && meeting.sourceDeviceName !== localDeviceName,
	)
	const resolvedTags = meeting.tagIds
		.map((tid) => tagById.get(tid))
		.filter((tag): tag is WorkspaceTag => Boolean(tag))
	const visibleTags = resolvedTags.slice(0, 3)
	const extraTagCount = Math.max(0, resolvedTags.length - visibleTags.length)
	const hasMetaBadges = Boolean(meeting.seriesName || showRemoteDevice || visibleTags.length > 0)
	const hasSubrow = Boolean(meeting.snippet || hasMetaBadges)
	return (
		<div
			data-accent={rowAccent}
			className={`roso-meeting-row ${isCurrent && !selectMode ? 'active' : ''} ${isChecked ? 'checked' : ''}`}
		>
			{selectMode ? (
				<div className="flex shrink-0 items-center pt-0.5">
					<Checkbox
						aria-label={t(`选择 ${meeting.title}`, `Select ${meeting.title}`)}
						checked={isChecked}
						onCheckedChange={() => onToggleSelect(meeting.id)}
					/>
				</div>
			) : null}
			<button
				type="button"
				className="roso-meeting-trigger basalt-focus"
				aria-current={isCurrent && !selectMode ? 'true' : undefined}
				onClick={() => {
					if (selectMode) {
						onToggleSelect(meeting.id)
					} else {
						onSelectMeeting(meeting.id)
					}
				}}
			>
				<span className="roso-meeting-time shrink-0 whitespace-nowrap font-basalt-mono tabular-nums">
					{formatClockHm(meeting.createdAt)}
				</span>
				<span className="roso-meeting-body">
					<span className="roso-meeting-top">
						<span className="roso-meeting-title" title={meeting.title}>
							{highlight(meeting.title, searchQuery)}
						</span>
						<span className="roso-meeting-aside">
							{meeting.status === 'live' || meeting.status === 'paused' ? (
								<Badge
									tone={meeting.status === 'paused' ? 'warning' : 'danger'}
									dot
									className="shrink-0 whitespace-nowrap"
								>
									{meeting.status === 'paused' ? t('已暂停', 'Paused') : t('录制中', 'Live')}
								</Badge>
							) : (
								<span className="roso-meeting-duration shrink-0 whitespace-nowrap font-basalt-mono tabular-nums">
									{formatDurationClock(meeting.durationSec)}
								</span>
							)}
							{meeting.status !== 'live' && meeting.status !== 'paused' ? (
								meeting.syncStatus === 'synced' ? (
									<Badge
										tone="success"
										className="shrink-0 whitespace-nowrap"
										data-testid="meeting-sync-badge"
										data-sync-status="synced"
									>
										<Cloud className="size-basalt-icon-sm shrink-0" />
										{t('已同步', 'Synced')}
									</Badge>
								) : meeting.syncStatus === 'pending' ? (
									<Badge
										tone="warning"
										className="shrink-0 whitespace-nowrap"
										data-testid="meeting-sync-badge"
										data-sync-status="pending"
									>
										<CloudUpload className="size-basalt-icon-sm shrink-0" />
										{t('待同步', 'Pending')}
									</Badge>
								) : (
									<Badge
										tone="neutral"
										className="shrink-0 whitespace-nowrap"
										data-testid="meeting-sync-badge"
										data-sync-status="local"
									>
										<CloudOff className="size-basalt-icon-sm shrink-0" />
										{t('未同步', 'Local')}
									</Badge>
								)
							) : null}
							<TagBadge
								name={getSceneLabel(meeting.scene, locale)}
								color={sceneAccentColor(meeting.scene)}
								size="sm"
							/>
						</span>
					</span>
					{hasSubrow ? (
						<span className="roso-meeting-subrow">
							{meeting.snippet ? (
								<span className="roso-meeting-snippet">
									{highlight(meeting.snippet, searchQuery)}
								</span>
							) : null}
							{hasMetaBadges ? (
								<span className="roso-meeting-meta">
									{meeting.seriesName ? (
										<span
											className="roso-series-pill shrink-0 whitespace-nowrap"
											data-series-color={meeting.seriesColor ?? 'neutral'}
										>
											<span className="roso-series-dot" />
											<span>{meeting.seriesName}</span>
										</span>
									) : null}
									{showRemoteDevice ? (
										<Badge tone="info" className="shrink-0 whitespace-nowrap">
											<Laptop className="size-basalt-icon-sm shrink-0" />
											{meeting.sourceDeviceName}
										</Badge>
									) : null}
									{visibleTags.map((tag) => (
										<TagBadge key={tag.id} name={tag.name} color={tag.color} size="sm" />
									))}
									{extraTagCount > 0 ? (
										<Badge tone="neutral" className="shrink-0 whitespace-nowrap">
											+{extraTagCount}
										</Badge>
									) : null}
								</span>
							) : null}
						</span>
					) : null}
				</span>
			</button>
		</div>
	)
})

export function MeetingsView({
	meetings,
	tags,
	series,
	people = [],
	selectedTagId,
	onSelectTag,
	selectedSeriesId: controlledSeriesId,
	onSelectSeries,
	searchQuery,
	matchedMeetingIds,
	onSearchQueryChange,
	onOpenSearch,
	activeMeetingId,
	cloudSyncConnected = false,
	localDeviceName = '',
	helperReachable,
	sttConfigured = true,
	liveRuns,
	busyAction,
	onSelectMeeting,
	onOpenView,
	onCreateAndStart,
	onResumeMeeting,
	onDeleteMeeting,
	onRenameMeeting,
	onUpdateMeetingMeta,
	onCreateSeries,
	onRunPlugin,
	onOpenVaultAi,
	onOpenPerson,
	onReveal,
	notify,
}: {
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	people?: readonly PersonProfile[]
	selectedTagId: string | null
	onSelectTag: (tagId: string | null) => void
	selectedSeriesId?: string | null
	onSelectSeries?: (seriesId: string | null) => void
	searchQuery: string
	matchedMeetingIds?: string[] | null
	onSearchQueryChange: (query: string) => void
	onOpenSearch: () => void
	activeMeetingId: string | null
	cloudSyncConnected?: boolean
	localDeviceName?: string
	helperReachable: boolean
	sttConfigured?: boolean
	liveRuns: PluginRunRecord[]
	busyAction: boolean
	onSelectMeeting: (id: string, switchView?: AppViewTab) => Promise<void>
	onOpenView: (view: AppViewTab) => void
	onCreateAndStart: (input: CreateMeetingFormInput) => Promise<MeetingDetail>
	onResumeMeeting: (id: string) => Promise<MeetingDetail>
	onDeleteMeeting: (id: string) => Promise<void>
	onRenameMeeting: (id: string, title: string) => Promise<MeetingDetail>
	onUpdateMeetingMeta: (
		id: string,
		patch: { seriesId?: string | null; tagIds?: string[] },
	) => Promise<MeetingDetail>
	onCreateSeries: (name: string) => Promise<MeetingSeries>
	onRunPlugin: (input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
	}) => Promise<PluginRunRecord>
	onOpenVaultAi?: (meetingIds?: string[]) => void
	onOpenPerson?: (personId: string) => void
	onReveal?: (relPath: string) => Promise<{ fullPath: string }>
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const [selectMode, setSelectMode] = useState(false)
	const [selected, setSelected] = useState<string[]>([])
	const [internalSeriesId, setInternalSeriesId] = useState<string | null>(null)
	const selectedSeriesId = controlledSeriesId !== undefined ? controlledSeriesId : internalSeriesId
	const setSelectedSeriesId = onSelectSeries ?? setInternalSeriesId
	const [syncFilter, setSyncFilter] = useState<'all' | 'synced' | 'unsynced'>('all')
	const [creating, setCreating] = useState(false)
	const [presetParentId, setPresetParentId] = useState<string | undefined>(undefined)
	const [runningPlugin, setRunningPlugin] = useState<BuiltinPluginId | null>(null)
	const [editingTitleId, setEditingTitleId] = useState<string | null>(null)
	const [titleDraft, setTitleDraft] = useState('')
	const [deleteTargets, setDeleteTargets] = useState<MeetingSummary[]>([])
	const [deleting, setDeleting] = useState(false)
	const [historyLimit, setHistoryLimit] = useState(HISTORY_INITIAL_LIMIT)

	const trimmedSearchQuery = searchQuery.trim()

	useEffect(() => {
		setHistoryLimit(HISTORY_INITIAL_LIMIT)
	}, [selectedTagId, selectedSeriesId, syncFilter, trimmedSearchQuery])

	const tagById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags])
	const peopleById = useMemo(() => new Map(people.map((p) => [p.id, p])), [people])

	const visible = useMemo(() => {
		if (trimmedSearchQuery && matchedMeetingIds !== null && matchedMeetingIds !== undefined) {
			const matchSet = new Set(matchedMeetingIds)
			return filterMeetingsForView(meetings, {
				tagId: selectedTagId,
				seriesId: selectedSeriesId,
				syncFilter,
			}).filter((m) => matchSet.has(m.id))
		}
		return filterMeetingsForView(meetings, {
			query: searchQuery,
			tagId: selectedTagId,
			seriesId: selectedSeriesId,
			syncFilter,
		})
	}, [
		meetings,
		selectedTagId,
		selectedSeriesId,
		syncFilter,
		searchQuery,
		trimmedSearchQuery,
		matchedMeetingIds,
	])

	const syncedCount = useMemo(
		() => meetings.filter((m) => m.syncStatus === 'synced').length,
		[meetings],
	)
	const unsyncedCount = meetings.length - syncedCount

	const vaultMetrics = useMemo(
		() => summarizeVaultMetrics(meetings, series.length),
		[meetings, series.length],
	)

	const [nowMs, setNowMs] = useState(() => Date.now())
	useEffect(() => {
		const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
		return () => window.clearInterval(timer)
	}, [])

	const { upcoming, history } = useMemo(() => partitionUpcomingMeetings(visible), [visible])
	const upNext = useMemo(() => filterUpNextMeetings(upcoming, nowMs), [upcoming, nowMs])
	const displayedMeetings = useMemo(() => [...upNext, ...history], [upNext, history])

	const selectedSet = useMemo(() => new Set(selected), [selected])

	const active = useMemo(
		() => displayedMeetings.find((m) => m.id === activeMeetingId) ?? displayedMeetings[0],
		[displayedMeetings, activeMeetingId],
	)

	const displayedHistory = useMemo(() => history.slice(0, historyLimit), [history, historyLimit])
	const remainingHistoryCount = Math.max(0, history.length - displayedHistory.length)
	const pinnedActiveHistory = useMemo(() => {
		if (!active || remainingHistoryCount === 0) return null
		const idx = history.findIndex((m) => m.id === active.id)
		return idx >= historyLimit ? (history[idx] ?? null) : null
	}, [active, history, historyLimit, remainingHistoryCount])

	const dayGroups = useMemo(() => {
		const grouped = new Map<string, MeetingSummary[]>()
		for (const m of displayedHistory) {
			const day = formatDayGroup(m.createdAt, locale)
			const bucket = grouped.get(day)
			if (bucket) {
				bucket.push(m)
			} else {
				grouped.set(day, [m])
			}
		}
		return [...grouped.entries()]
	}, [displayedHistory, locale])

	const allVisibleSelected = useMemo(
		() =>
			displayedMeetings.length > 0 &&
			displayedMeetings.every((meeting) => selectedSet.has(meeting.id)),
		[displayedMeetings, selectedSet],
	)

	const selectedMeetingTitles = useMemo(
		() =>
			runningPlugin === null
				? []
				: meetings.filter((m) => selectedSet.has(m.id)).map((m) => m.title),
		[runningPlugin, meetings, selectedSet],
	)

	const toggleSelect = useCallback((id: string) => {
		setSelected((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]))
	}, [])

	const handleSelectMeetingRow = useCallback(
		(id: string) => {
			void onSelectMeeting(id)
		},
		[onSelectMeeting],
	)

	const handleResumeMeetingRow = useCallback(
		(id: string) => {
			void onResumeMeeting(id).catch((err) =>
				toast.danger(
					err instanceof Error ? err.message : t('开始录制失败', 'Failed to start recording'),
				),
			)
		},
		[onResumeMeeting, t],
	)

	const toggleSelectMode = () => {
		setSelectMode((prev) => {
			if (prev) setSelected([])
			return !prev
		})
	}

	const openNewModal = (parentId?: string) => {
		setPresetParentId(parentId)
		setCreating(true)
	}

	const showFilterBar =
		tags.length > 0 || series.length > 0 || Boolean(searchQuery) || meetings.length > 0

	return (
		<div className="roso-view-split">
			<PageHeader
				title={t('会议记录', 'Meetings')}
				description={t(
					`${meetings.length} 场 · 告别会后繁琐整理，每一场讨论自动沉淀`,
					`${meetings.length} meetings · Zero post-meeting chore — every conversation preserved`,
				)}
				actions={
					<>
						{meetings.length > 0 && onOpenVaultAi ? (
							<Button
								variant="outline"
								data-testid="meetings-open-vault-ai"
								icon={<Sparkles />}
								className="shrink-0 whitespace-nowrap"
								onClick={() =>
									onOpenVaultAi(selectMode && selected.length > 0 ? selected : undefined)
								}
							>
								{t('知识库 AI', 'Vault AI')}
							</Button>
						) : null}
						{meetings.length > 0 ? (
							<Button
								variant={selectMode ? 'secondary' : 'outline'}
								aria-pressed={selectMode}
								icon={selectMode ? <X /> : <ListChecks />}
								className="shrink-0 whitespace-nowrap"
								onClick={toggleSelectMode}
							>
								{selectMode ? t('退出多选', 'Exit Select') : t('批量选择', 'Select')}
							</Button>
						) : null}
						<Button
							icon={<Plus />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => openNewModal()}
						>
							{t('新建会议', 'New Meeting')}
						</Button>
					</>
				}
				filters={
					showFilterBar ? (
						<FilterBar
							label={t('按标签与关键词筛选', 'Filter by tags and query')}
							active={Boolean(
								searchQuery || selectedTagId || selectedSeriesId || syncFilter !== 'all',
							)}
							clearLabel={t('清除筛选', 'Clear')}
							onClear={() => {
								onSearchQueryChange('')
								onSelectTag(null)
								setSelectedSeriesId(null)
								setSyncFilter('all')
							}}
						>
							{searchQuery ? (
								<Badge
									tone="info"
									dismissLabel={t('清除搜索条件', 'Clear search')}
									onDismiss={() => onSearchQueryChange('')}
								>
									<Search className="size-basalt-icon-sm shrink-0" />
									{t('搜索：', 'Search: ')}
									{searchQuery}
								</Badge>
							) : null}

							{tags.length > 0 ? (
								<div className="tag-filter-bar flex flex-wrap items-center gap-basalt-space-md">
									<Toggle
										variant="outline"
										pressed={selectedTagId === null}
										className="shrink-0 whitespace-nowrap"
										onPressedChange={() => onSelectTag(null)}
									>
										{t('全部', 'All')}
									</Toggle>
									{tags.map((tag) => {
										const activeTag = selectedTagId === tag.id
										return (
											<Toggle
												key={tag.id}
												variant="outline"
												pressed={activeTag}
												onPressedChange={() => onSelectTag(activeTag ? null : tag.id)}
												className="shrink-0 gap-basalt-control-gap whitespace-nowrap"
											>
												<span
													aria-hidden="true"
													className={`size-2 shrink-0 rounded-full border ${BASALT_TAG_COLORS[tag.color].className}`}
												/>
												<span>{tag.name}</span>
											</Toggle>
										)
									})}
								</div>
							) : null}

							{series.length > 0 ? (
								<SeriesFilterCombobox
									size="sm"
									series={series}
									value={selectedSeriesId}
									onChange={setSelectedSeriesId}
									aria-label={t('按系列筛选', 'Filter by series')}
									className="w-52 shrink-0"
								/>
							) : null}

							{meetings.length > 0 ? (
								<div className="sync-filter-bar flex flex-wrap items-center gap-basalt-space-md">
									<Toggle
										variant="outline"
										pressed={syncFilter === 'synced'}
										onPressedChange={() =>
											setSyncFilter((prev) => (prev === 'synced' ? 'all' : 'synced'))
										}
										className="shrink-0 gap-basalt-control-gap whitespace-nowrap"
									>
										<Cloud className="size-basalt-icon-sm shrink-0 text-basalt-success" />
										<span>{t(`已同步 (${syncedCount})`, `Synced (${syncedCount})`)}</span>
									</Toggle>
									<Toggle
										variant="outline"
										pressed={syncFilter === 'unsynced'}
										onPressedChange={() =>
											setSyncFilter((prev) => (prev === 'unsynced' ? 'all' : 'unsynced'))
										}
										className="shrink-0 gap-basalt-control-gap whitespace-nowrap"
									>
										<CloudOff className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
										<span>{t(`未同步 (${unsyncedCount})`, `Unsynced (${unsyncedCount})`)}</span>
									</Toggle>
								</div>
							) : null}
						</FilterBar>
					) : undefined
				}
			/>

			{meetings.length > 0 ? (
				<div className="roso-kpi-strip flex-none" data-testid="vault-kpi-strip">
					<div className="roso-kpi-tile is-indigo">
						<span className="roso-kpi-icon" aria-hidden="true">
							<Radio />
						</span>
						<div className="min-w-0 flex-1 space-y-basalt-space-xs">
							<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
								{t('会议总数', 'Meetings')}
							</div>
							<div className="flex items-baseline gap-basalt-space-md">
								<span className="font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
									{vaultMetrics.totalMeetings}
								</span>
								{vaultMetrics.liveCount > 0 ? (
									<Badge tone="danger" dot>
										{t(`${vaultMetrics.liveCount} 场进行中`, `${vaultMetrics.liveCount} live`)}
									</Badge>
								) : (
									<span className="truncate text-basalt-xs text-basalt-muted-foreground">
										{t(
											`${vaultMetrics.completedCount} 已归档`,
											`${vaultMetrics.completedCount} archived`,
										)}
									</span>
								)}
							</div>
						</div>
					</div>

					<div className="roso-kpi-tile is-teal">
						<span className="roso-kpi-icon" aria-hidden="true">
							<Clock />
						</span>
						<div className="min-w-0 flex-1 space-y-basalt-space-xs">
							<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
								{t('累计录音时长', 'Recorded Time')}
							</div>
							<div className="truncate font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
								{formatCompactDuration(vaultMetrics.totalDurationSec, locale)}
							</div>
						</div>
					</div>

					<div className="roso-kpi-tile is-amber">
						<span className="roso-kpi-icon" aria-hidden="true">
							<Sparkles />
						</span>
						<div className="min-w-0 flex-1 space-y-basalt-space-xs">
							<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
								{t('已沉淀决策', 'Decisions')}
							</div>
							<div className="flex items-baseline gap-basalt-space-md">
								<span className="font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
									{vaultMetrics.totalDecisions}
								</span>
								<span className="truncate text-basalt-xs text-basalt-muted-foreground">
									{t('跨场可检索', 'searchable')}
								</span>
							</div>
						</div>
					</div>

					<div className="roso-kpi-tile is-rose">
						<span className="roso-kpi-icon" aria-hidden="true">
							<FolderKanban />
						</span>
						<div className="min-w-0 flex-1 space-y-basalt-space-xs">
							<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
								{t('系列与交付产物', 'Series & Artifacts')}
							</div>
							<div className="flex items-baseline gap-basalt-space-md">
								<span className="font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
									{vaultMetrics.seriesCount}
								</span>
								<span className="truncate text-basalt-xs text-basalt-muted-foreground">
									{t(
										`系列 · ${vaultMetrics.totalArtifacts} 个产物`,
										`series · ${vaultMetrics.totalArtifacts} files`,
									)}
								</span>
							</div>
						</div>
					</div>
				</div>
			) : null}

			{meetings.length === 0 ? (
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={<Radio />}
						title={t('还没有会议记录', 'No meetings yet')}
						description={t(
							'从容赴会，专注现场，拥有走神的自由 —— 开启第一场录制，散会后纪要、待办与知识沉淀自动就绪。',
							'Arrive prepared, stay present, keep the freedom to drift — start your first session and let AI handle post-meeting notes.',
						)}
						action={
							<Button icon={<Plus />} onClick={() => openNewModal()}>
								{t('新建会议', 'New Meeting')}
							</Button>
						}
					/>
				</LayerCard>
			) : displayedMeetings.length === 0 ? (
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={visible.length > 0 ? <Clock /> : <Search />}
						title={
							visible.length > 0
								? t('近 12 小时内暂无待开或已录会议', 'No recent or upcoming meetings within 12h')
								: searchQuery
									? t(`没有匹配「${searchQuery}」的会议`, `No meetings matching "${searchQuery}"`)
									: t('该标签下暂无匹配会议', 'No meetings with this tag')
						}
						description={
							visible.length > 0
								? t(
										'已过时或 12 小时后的待开排期可在「待开日程」中查看与筹备。',
										'Earlier or further-out scheduled meetings remain available in Schedule.',
									)
								: t(
										'可以清除当前筛选，或使用左上角搜索（⌘K）在全部会议中检索。',
										'Clear filters or press ⌘K to search across all meetings.',
									)
						}
						action={
							visible.length > 0 ? (
								<>
									<Button
										variant="outline"
										icon={<ArrowRight />}
										className="shrink-0 whitespace-nowrap"
										onClick={() => onOpenView('upcoming')}
									>
										{t('查看全部待开日程', 'Open Schedule')}
									</Button>
									<Button
										icon={<Plus />}
										className="shrink-0 whitespace-nowrap"
										onClick={() => openNewModal()}
									>
										{t('新建会议', 'New Meeting')}
									</Button>
								</>
							) : (
								<>
									<Button
										variant="outline"
										className="shrink-0 whitespace-nowrap"
										onClick={() => {
											onSearchQueryChange('')
											onSelectTag(null)
											setSelectedSeriesId(null)
											setSyncFilter('all')
										}}
									>
										{t('清除筛选', 'Clear Filters')}
									</Button>
									<Button
										variant="outline"
										icon={<Search />}
										className="shrink-0 whitespace-nowrap"
										onClick={onOpenSearch}
									>
										{t('重新搜索', 'Search Again')}
									</Button>
								</>
							)
						}
					/>
				</LayerCard>
			) : (
				<div className="roso-split-grid" data-split="meetings">
					<LayerCard className="roso-split-pane roso-split-pane-list">
						<LayerCard.Body className="roso-split-scroll space-y-basalt-layout">
							{upNext.length > 0 ? (
								<SectionRule
									title={t('即将开始 · 待开日程', 'Up Next')}
									actions={
										<Button
											size="sm"
											variant="ghost"
											icon={<ArrowRight />}
											className="shrink-0 whitespace-nowrap"
											onClick={() => onOpenView('upcoming')}
										>
											{t('筹备管理', 'Prepare')}
										</Button>
									}
								>
									<div className="flex flex-col gap-0.5" data-testid="up-next-list">
										{upNext.map((meeting) => (
											<UpcomingMeetingRow
												key={meeting.id}
												meeting={meeting}
												isCurrent={meeting.id === active?.id}
												isChecked={selectedSet.has(meeting.id)}
												selectMode={selectMode}
												searchQuery={trimmedSearchQuery}
												tagById={tagById}
												busyAction={busyAction}
												sttConfigured={sttConfigured}
												onToggleSelect={toggleSelect}
												onSelectMeeting={handleSelectMeetingRow}
												onResumeMeeting={handleResumeMeetingRow}
											/>
										))}
									</div>
								</SectionRule>
							) : null}

							{pinnedActiveHistory ? (
								<SectionRule title={t('当前选中会议', 'Selected Meeting')}>
									<div className="flex flex-col gap-0.5">
										<MeetingLibraryRow
											meeting={pinnedActiveHistory}
											isCurrent
											isChecked={selectedSet.has(pinnedActiveHistory.id)}
											selectMode={selectMode}
											searchQuery={trimmedSearchQuery}
											tagById={tagById}
											localDeviceName={localDeviceName}
											locale={locale}
											onToggleSelect={toggleSelect}
											onSelectMeeting={handleSelectMeetingRow}
										/>
									</div>
								</SectionRule>
							) : null}

							{dayGroups.map(([day, dayMeetings]) => (
								<SectionRule key={day} title={day}>
									<div className="flex flex-col gap-0.5">
										{dayMeetings.map((meeting) => (
											<MeetingLibraryRow
												key={meeting.id}
												meeting={meeting}
												isCurrent={meeting.id === active?.id}
												isChecked={selectedSet.has(meeting.id)}
												selectMode={selectMode}
												searchQuery={trimmedSearchQuery}
												tagById={tagById}
												localDeviceName={localDeviceName}
												locale={locale}
												onToggleSelect={toggleSelect}
												onSelectMeeting={handleSelectMeetingRow}
											/>
										))}
									</div>
								</SectionRule>
							))}

							{remainingHistoryCount > 0 ? (
								<div className="pt-basalt-space-xs">
									<Button
										variant="outline"
										size="sm"
										data-testid="meetings-show-more-btn"
										className="w-full"
										onClick={() => setHistoryLimit((n) => n + HISTORY_PAGE_SIZE)}
									>
										{t(
											`显示更多（剩余 ${remainingHistoryCount} 场）`,
											`Show more (${remainingHistoryCount} remaining)`,
										)}
									</Button>
								</div>
							) : null}
						</LayerCard.Body>
					</LayerCard>

					{active ? (
						<LayerCard className="roso-split-pane">
							<LayerCard.Header>
								{editingTitleId === active.id ? (
									<form
										className="relative flex min-w-0 flex-1 items-center"
										onSubmit={(event) => {
											event.preventDefault()
											const clean = titleDraft.trim()
											if (!clean) return
											void onRenameMeeting(active.id, clean).then(() => {
												setEditingTitleId(null)
												notify(t('会议标题已更新', 'Meeting title updated'))
											})
										}}
									>
										<Input
											size="sm"
											aria-label={t('编辑会议标题', 'Edit meeting title')}
											value={titleDraft}
											className="w-full pr-14"
											onChange={(e) => setTitleDraft(e.target.value)}
											onKeyDown={(event) => {
												if (event.key === 'Escape') setEditingTitleId(null)
											}}
										/>
										<div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
											<Button
												size="icon-sm"
												icon={<Check />}
												aria-label={t('保存标题', 'Save title')}
												type="submit"
												disabled={!titleDraft.trim()}
												className="size-6"
											/>
											<Button
												size="icon-sm"
												variant="ghost"
												icon={<X />}
												aria-label={t('取消编辑标题', 'Cancel edit')}
												className="size-6 text-basalt-muted-foreground hover:text-basalt-foreground"
												onClick={() => setEditingTitleId(null)}
											/>
										</div>
									</form>
								) : (
									<>
										<div className="min-w-0 flex-1 space-y-basalt-space-xs">
											<LayerCard.Title className="wrap-break-word">{active.title}</LayerCard.Title>
											<LayerCard.Description className="tabular-nums">
												{`${formatClockHm(active.createdAt)} · ${getSceneLabel(active.scene, locale)} · ${recordingModeShortLabel(active.mode)}`}
											</LayerCard.Description>
										</div>
										{active.status === 'completed' ? (
											<Button
												size="icon-sm"
												variant="ghost"
												icon={<Pencil />}
												aria-label={t('修改会议标题', 'Rename meeting')}
												onClick={() => {
													setTitleDraft(active.title)
													setEditingTitleId(active.id)
												}}
											/>
										) : null}
									</>
								)}
							</LayerCard.Header>

							<LayerCard.Well className="flex-none">
								<DescriptionList columns={1}>
									<DescriptionList.Item term={t('系列', 'Series')}>
										<SeriesPicker
											size="sm"
											aria-label={t('详情所属系列', 'Meeting series')}
											value={active.seriesId}
											series={series}
											onCreateSeries={onCreateSeries}
											onChange={(nextSeriesId) =>
												void onUpdateMeetingMeta(active.id, { seriesId: nextSeriesId }).then(() =>
													notify(
														nextSeriesId
															? t('已关联到系列', 'Linked to series')
															: t('已取消系列关联', 'Unlinked from series'),
													),
												)
											}
										/>
									</DescriptionList.Item>
									<DescriptionList.Item term={t('标签', 'Tags')}>
										<TagPicker
											tags={tags}
											selectedIds={active.tagIds}
											onChange={(nextTagIds) =>
												void onUpdateMeetingMeta(active.id, { tagIds: nextTagIds })
											}
										/>
									</DescriptionList.Item>
									<DescriptionList.Item term={t('云端同步', 'Cloud Sync')}>
										<div className="flex flex-wrap items-center gap-basalt-space-md">
											{active.syncStatus === 'synced' ? (
												<Badge tone="success">
													<Cloud className="size-basalt-icon-sm shrink-0" />
													{t(
														`已同步${active.syncVersion ? ` v${active.syncVersion}` : ''}`,
														`Synced${active.syncVersion ? ` v${active.syncVersion}` : ''}`,
													)}
												</Badge>
											) : active.syncStatus === 'pending' ? (
												<Badge tone="warning">
													<CloudUpload className="size-basalt-icon-sm shrink-0" />
													{t('待同步', 'Pending')}
												</Badge>
											) : active.syncStatus === 'live' ? (
												<Badge tone="danger" dot>
													{t('录制结束后同步', 'Syncs after stop')}
												</Badge>
											) : (
												<Badge tone="neutral">
													<CloudOff className="size-basalt-icon-sm shrink-0" />
													{t('未同步（仅本地）', 'Local only')}
												</Badge>
											)}
											<Button
												size="sm"
												variant="ghost"
												className="h-6 px-2 text-basalt-xs"
												onClick={() => onOpenView('sync')}
											>
												{t('同步详情', 'Details')}
											</Button>
										</div>
									</DescriptionList.Item>
									<DescriptionList.Item term={t('来源设备', 'Recorded On')}>
										<div className="inline-flex items-center gap-basalt-space-md text-basalt-sm text-basalt-foreground">
											<Laptop className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
											<span className="truncate">
												{active.sourceDeviceName || localDeviceName || t('本机', 'This Mac')}
											</span>
										</div>
									</DescriptionList.Item>
									{active.scheduledStartAt ? (
										<DescriptionList.Item term={t('排期时间', 'Scheduled')}>
											<div className="inline-flex items-center gap-basalt-space-md font-basalt-mono text-basalt-sm text-basalt-foreground tabular-nums">
												<Clock className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
												<span>
													{formatScheduledWindow(active.scheduledStartAt, active.scheduledEndAt) ||
														formatClockHm(active.scheduledStartAt)}
												</span>
											</div>
										</DescriptionList.Item>
									) : null}
									{active.attendees && active.attendees.length > 0 ? (
										<DescriptionList.Item term={t('参会人', 'Attendees')}>
											<div className="flex flex-wrap gap-1.5">
												{active.attendees.map((a, idx) => {
													const resolved = toResolvedPersonCard(a, peopleById)
													return (
														<PersonHoverCard
															key={`${resolved.personId ?? resolved.name}-${idx}`}
															person={resolved}
															onOpenPerson={onOpenPerson}
															side="top"
														>
															<span className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-full border border-basalt-border/75 bg-basalt-muted/40 py-0.5 pr-2 pl-0.5 text-basalt-xs font-medium text-basalt-foreground">
																<PersonAvatar
																	name={resolved.name}
																	avatar={resolved.avatar}
																	personId={resolved.personId}
																	email={resolved.email}
																	color={resolved.color}
																	size="xs"
																/>
																<span className="truncate">{resolved.name}</span>
															</span>
														</PersonHoverCard>
													)
												})}
											</div>
										</DescriptionList.Item>
									) : null}
								</DescriptionList>
							</LayerCard.Well>

							<LayerCard.Body className="roso-split-scroll space-y-basalt-layout">
								{active.parentTitle ? (
									<div className="flex items-center gap-basalt-space-md text-basalt-sm text-basalt-muted-foreground">
										<Layers className="size-basalt-icon-sm shrink-0" />
										<span>{t('关联前序会议', 'Follow-up to')}</span>
										<strong className="font-semibold text-basalt-foreground">
											{active.parentTitle}
										</strong>
									</div>
								) : null}

								<SectionRule title={t('总览', 'Overview')}>
									<Text>
										{active.description ||
											active.overview ||
											active.agenda ||
											t(
												'尚未生成会议总览，进入现场或复盘查看详情。',
												'No summary yet. Open Live or Review for details.',
											)}
									</Text>
								</SectionRule>

								<SectionRule title={t('关键决策', 'Key Decisions')}>
									<ol className="roso-decisions">
										{active.decisions.length === 0 ? (
											<li className="roso-decision-empty">
												{t('暂无已归档决策', 'No archived decisions yet')}
											</li>
										) : (
											active.decisions.map((decision) => <li key={decision}>{decision}</li>)
										)}
									</ol>
								</SectionRule>

								<SectionRule title={t('文件', 'Files')} hint={active.dirName}>
									<div className="roso-file-tree">
										<p className="break-all">
											<Code>{active.dirName}/</Code>
										</p>
										<ul className="space-y-basalt-space-xs pt-basalt-space-sm font-basalt-mono text-basalt-xs text-basalt-muted-foreground">
											<li>meta.json · context.md</li>
											<li>transcript.md</li>
											<li>workspace.md</li>
											{active.status === 'completed' ? <li>notes.md</li> : null}
											<li>
												audio/{' '}
												{active.mode === 'dual'
													? 'mic.wav · remote.wav'
													: active.mode === 'mic'
														? 'mic.wav'
														: 'remote.wav'}
											</li>
											{active.artifactCount > 0 ? (
												<li>
													artifacts/{' '}
													{t(`${active.artifactCount} 个产物`, `${active.artifactCount} files`)}
												</li>
											) : null}
										</ul>
									</div>
								</SectionRule>
							</LayerCard.Body>

							<LayerCard.Footer>
								<Button
									variant="outline"
									size="icon"
									icon={<Trash2 />}
									aria-label={t('删除', 'Delete')}
									title={t('删除会议', 'Delete meeting')}
									className="mr-auto shrink-0 text-basalt-danger hover:text-basalt-danger"
									disabled={busyAction || deleting}
									onClick={() => setDeleteTargets([active])}
								/>
								{active.status === 'live' || active.status === 'paused' ? (
									<Button
										icon={<Radio />}
										className="shrink-0 whitespace-nowrap"
										onClick={() => {
											void onSelectMeeting(active.id, 'live')
											onOpenView('live')
										}}
									>
										{t('回到现场', 'Return to Live')}
									</Button>
								) : active.status === 'pre' ? (
									<Button
										icon={<Radio />}
										className="shrink-0 whitespace-nowrap"
										disabled={busyAction || !sttConfigured}
										onClick={() =>
											void onResumeMeeting(active.id).then(
												() => notify(t('已开始录制会议', 'Started recording')),
												(err) =>
													toast.danger(
														err instanceof Error
															? err.message
															: t('开始录制失败', 'Failed to start recording'),
													),
											)
										}
									>
										{t('开始录制', 'Start Recording')}
									</Button>
								) : (
									<>
										<Button
											variant="outline"
											size="icon"
											icon={<BookPlus />}
											aria-label={t('新建关联会议', 'New follow-up meeting')}
											title={t('新建关联会议', 'New follow-up meeting')}
											className="shrink-0"
											onClick={() => openNewModal(active.id)}
										/>
										<Button
											variant="outline"
											icon={<Mic />}
											className="shrink-0 whitespace-nowrap"
											disabled={busyAction || !sttConfigured}
											title={
												!sttConfigured
													? t('请先在设置中配置语音转录 Key', 'Configure STT in Settings first')
													: t('继续录制此会议', 'Resume recording this meeting')
											}
											onClick={() =>
												void onResumeMeeting(active.id).then(
													() => notify(t('已恢复会议录制', 'Resumed recording')),
													(err) =>
														toast.danger(
															err instanceof Error
																? err.message
																: t('恢复录制失败', 'Failed to resume recording'),
														),
												)
											}
										>
											{t('继续录制', 'Resume')}
										</Button>
										<Button
											icon={<ArrowRight />}
											className="shrink-0 whitespace-nowrap"
											onClick={() => void onSelectMeeting(active.id, 'review')}
										>
											{t('打开复盘', 'Open Review')}
										</Button>
									</>
								)}
							</LayerCard.Footer>
						</LayerCard>
					) : null}
				</div>
			)}

			{selectMode ? (
				<LayerCard padding="sm" outlined className="flex-none">
					<div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
						<div className="flex flex-wrap items-center gap-basalt-space-md">
							<Badge tone={selected.length > 0 ? 'info' : 'neutral'}>
								{selected.length > 0
									? t(`已选 ${selected.length} 场`, `${selected.length} selected`)
									: t('批量选择', 'Select')}
							</Badge>
							<Text size="sm" tone="muted">
								{selected.length > 0
									? t('跨会议插件 · 工作区范围', 'Cross-meeting plugins · Workspace scope')
									: t(
											'点击列表中的会议以勾选，合并生成汇报 PPTX 或待办汇总',
											'Pick meetings to generate a combined PPTX deck or digest',
										)}
							</Text>
						</div>
						<div className="flex flex-wrap items-center gap-basalt-space-md">
							<Button
								size="sm"
								variant="ghost"
								className="shrink-0 whitespace-nowrap"
								onClick={() =>
									setSelected(
										allVisibleSelected ? [] : displayedMeetings.map((meeting) => meeting.id),
									)
								}
							>
								{allVisibleSelected ? t('取消全选', 'Deselect All') : t('全选', 'Select All')}
							</Button>
							{selected.length > 0 ? (
								<>
									{onOpenVaultAi ? (
										<Button
											size="sm"
											variant="outline"
											icon={<Sparkles />}
											data-testid="batch-vault-ai-btn"
											className="shrink-0 whitespace-nowrap"
											onClick={() => {
												const picked = [...selected]
												setSelectMode(false)
												setSelected([])
												onOpenVaultAi(picked)
											}}
										>
											{t('知识库 AI 分析', 'Analyze in Vault AI')}
										</Button>
									) : null}
									<DropdownMenu>
										<DropdownMenuTrigger asChild>
											<Button
												size="sm"
												icon={<Sparkles />}
												data-testid="batch-deliverables-menu"
												className="shrink-0 whitespace-nowrap"
											>
												{t('生成交付物', 'Deliverables')}
												<ChevronDown className="size-basalt-icon-sm shrink-0 opacity-80" />
											</Button>
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end" className="w-56">
											<DropdownMenuLabel>
												{t('跨会议 AI 插件', 'Cross-Meeting Plugins')}
											</DropdownMenuLabel>
											<DropdownMenuItem onSelect={() => setRunningPlugin('pptx-deck')}>
												<Presentation className="size-basalt-icon-lg shrink-0 text-amber-500" />
												{t('合并汇报 PPTX', 'Combined PPTX Deck')}
											</DropdownMenuItem>
											<DropdownMenuItem onSelect={() => setRunningPlugin('pdf-report')}>
												<FileText className="size-basalt-icon-lg shrink-0 text-rose-500" />
												{t('合并 PDF 报告', 'Combined PDF Report')}
											</DropdownMenuItem>
											<DropdownMenuItem onSelect={() => setRunningPlugin('weekly-report')}>
												<Mail className="size-basalt-icon-lg shrink-0 text-basalt-link" />
												{t('汇总待办周报', 'Weekly Action Digest')}
											</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
									<Button
										size="sm"
										variant="destructive"
										icon={<Trash2 />}
										className="shrink-0 whitespace-nowrap"
										disabled={busyAction || deleting}
										onClick={() =>
											setDeleteTargets(meetings.filter((meeting) => selectedSet.has(meeting.id)))
										}
									>
										{t('删除所选', 'Delete Selected')}
									</Button>
								</>
							) : null}
							<Button
								size="icon-sm"
								variant="ghost"
								icon={<X />}
								className="shrink-0"
								aria-label={t('退出批量选择', 'Exit selection')}
								onClick={() => {
									setSelectMode(false)
									setSelected([])
								}}
							/>
						</div>
					</div>
				</LayerCard>
			) : null}

			<NewMeetingModal
				open={creating}
				onOpenChange={setCreating}
				meetings={meetings}
				tags={tags}
				series={series}
				onCreateSeries={onCreateSeries}
				presetParentId={presetParentId}
				helperReachable={helperReachable}
				sttConfigured={sttConfigured}
				onOpenSettings={() => {
					setCreating(false)
					onOpenView('settings')
				}}
				loading={busyAction}
				notify={notify}
				onStart={async (form) => {
					const started = await onCreateAndStart(form)
					setCreating(false)
					notify(`${t('已开始录制', 'Recording started')} · ${started.title}`)
				}}
			/>

			<PluginRunModal
				open={runningPlugin !== null}
				onOpenChange={(open) => {
					if (!open) setRunningPlugin(null)
				}}
				scope="workspace"
				defaultPluginId={runningPlugin ?? 'pptx-deck'}
				meetingIds={selected}
				meetingTitles={selectedMeetingTitles}
				liveRuns={liveRuns}
				onRunPlugin={onRunPlugin}
				onReveal={onReveal}
				notify={notify}
			/>

			<ConfirmDialog
				open={deleteTargets.length > 0}
				onOpenChange={(open) => {
					if (!open && !deleting) setDeleteTargets([])
				}}
				variant="destructive"
				loading={deleting}
				cancelLabel={t('取消', 'Cancel')}
				confirmLabel={
					deleteTargets.length > 1
						? t(`确认删除 (${deleteTargets.length})`, `Delete (${deleteTargets.length})`)
						: t('确认删除', 'Delete')
				}
				title={
					deleteTargets.length === 1
						? t(
								`删除「${deleteTargets[0]?.title ?? ''}」？`,
								`Delete "${deleteTargets[0]?.title ?? ''}"?`,
							)
						: t(
								`删除已选的 ${deleteTargets.length} 场会议？`,
								`Delete ${deleteTargets.length} selected meetings?`,
							)
				}
				description={
					deleteTargets.some((m) => m.status === 'live' || m.status === 'paused')
						? cloudSyncConnected
							? t(
									'将立即停止进行中的录制，并同时永久删除本机与云端（含 R2 录音文件及其他已同步设备）中的全部记录。云端删除默认执行且不可取消，无法恢复。',
									'This will stop active recording and permanently delete local and cloud copies (including R2 audio and synced devices). Cloud deletion is mandatory and cannot be undone.',
								)
							: t(
									'将立即停止进行中的录制，并永久删除对应的 SQLite 记录及本地文件（audio/、transcript.md、workspace.md、notes.md）；若已关联云端同步，云端副本也将同步删除且不可取消，此操作不可恢复。',
									'This will stop active recording and permanently delete SQLite rows and local files (and cloud copies if synced). This cannot be undone.',
								)
						: cloudSyncConnected
							? t(
									'将同时永久删除本机与云端（含 R2 录音文件及其他已同步设备）中的全部会议数据与文件。云端删除默认执行且不可取消，无法恢复。',
									'This will permanently delete local and cloud copies (including R2 audio and synced devices). Cloud deletion is mandatory and cannot be undone.',
								)
							: t(
									'将永久删除对应的 SQLite 索引记录及本地文件（audio/、transcript.md、workspace.md、notes.md）；若曾同步至云端，云端副本也会一并永久删除且不可取消，此操作不可恢复。',
									'This will permanently delete SQLite records and local files (and any synced cloud copies). This cannot be undone.',
								)
				}
				onConfirm={async () => {
					const targets = [...deleteTargets]
					if (targets.length === 0) return
					const batchDelete = targets.length > 1 || selectMode
					setDeleting(true)
					try {
						for (const target of targets) {
							await onDeleteMeeting(target.id)
						}
						const deletedIds = new Set(targets.map((target) => target.id))
						setSelected((prev) => prev.filter((id) => !deletedIds.has(id)))
						if (batchDelete) setSelectMode(false)
						setDeleteTargets([])
						notify(
							targets.length === 1
								? t(
										`已删除会议「${targets[0]?.title ?? ''}」`,
										`Deleted "${targets[0]?.title ?? ''}"`,
									)
								: t(`已删除 ${targets.length} 场会议`, `Deleted ${targets.length} meetings`),
						)
					} catch (err) {
						notify(
							`${t('删除失败：', 'Delete failed: ')}${err instanceof Error ? err.message : t('未知错误', 'Unknown error')}`,
						)
					} finally {
						setDeleting(false)
					}
				}}
			/>
		</div>
	)
}

export function NewMeetingModal({
	open,
	onOpenChange,
	meetings,
	tags = [],
	series = [],
	onCreateSeries,
	presetParentId,
	helperReachable,
	sttConfigured = true,
	onOpenSettings,
	loading,
	notify,
	onStart,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	meetings: MeetingSummary[]
	tags?: WorkspaceTag[]
	series?: MeetingSeries[]
	onCreateSeries?: (name: string) => Promise<MeetingSeries>
	presetParentId?: string
	helperReachable: boolean
	sttConfigured?: boolean
	onOpenSettings?: () => void
	loading: boolean
	notify?: (text: string) => void
	onStart: (input: CreateMeetingFormInput) => Promise<void>
}) {
	const { locale, t } = useI18n()
	const [title, setTitle] = useState('')
	const [defaultTitlePreview, setDefaultTitlePreview] = useState(() => formatDefaultMeetingTitle())
	const [scene, setScene] = useState<MeetingScene>('技术评审')
	const [seriesId, setSeriesId] = useState<string>('')
	const [tagIds, setTagIds] = useState<string[]>([])
	const [parentMeetingId, setParentMeetingId] = useState<string>('')
	const [mode, setMode] = useState<RecordingMode>('dual')
	const [translate, setTranslate] = useState(false)
	const [agenda, setAgenda] = useState('')
	const [startError, setStartError] = useState<string | null>(null)

	const followUpOptions = useMemo(
		() => (open ? meetings.map((m) => ({ value: m.id, label: m.title })) : []),
		[open, meetings],
	)

	useEffect(() => {
		if (open) {
			setTitle('')
			setAgenda('')
			setSeriesId('')
			setTagIds([])
			setDefaultTitlePreview(formatDefaultMeetingTitle())
			setParentMeetingId(presetParentId ?? '')
			setStartError(null)
		}
	}, [open, presetParentId])

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="lg" closeLabel={t('关闭', 'Close')}>
				<DialogHeader>
					<DialogTitle>{t('新建会议', 'New Meeting')}</DialogTitle>
					<DialogDescription>
						{t(
							'配置录音轨道、所属系列与会议议程；标题默认按开始时间生成并在录制过程中自动演进。',
							'Configure audio tracks, series, and agenda. The title auto-evolves as the meeting unfolds.',
						)}
					</DialogDescription>
				</DialogHeader>

				<div className="mt-basalt-layout space-y-basalt-layout">
					<Field label={t('标题', 'Title')}>
						<Input
							aria-label={t('标题', 'Title')}
							placeholder={t(
								`默认 ${defaultTitlePreview} · 录制时 Rosō 自动更新`,
								`Default ${defaultTitlePreview} · auto-updated by Rosō`,
							)}
							value={title}
							onChange={(e) => setTitle(e.target.value)}
						/>
					</Field>

					<div className="grid gap-basalt-layout sm:grid-cols-2">
						<Field label={t('场景模板', 'Scene')}>
							<Select value={scene} onValueChange={(v) => setScene(v as MeetingScene)}>
								<SelectTrigger aria-label={t('场景模板', 'Scene')}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{MEETING_SCENES.map((s) => (
										<SelectItem key={s} value={s}>
											{getSceneLabel(s, locale)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>

						<Field label={t('收音', 'Audio')}>
							<SegmentControl
								aria-label={t('收音模式', 'Audio mode')}
								value={mode}
								onValueChange={(v) => setMode(v as RecordingMode)}
								options={[
									{ value: 'dual', label: 'Mix' },
									{ value: 'mic', label: 'Mic' },
									{ value: 'remote', label: 'Speaker' },
								]}
							/>
						</Field>
					</div>

					{onCreateSeries ? (
						<Field label={t('所属系列', 'Series')}>
							<SeriesPicker
								aria-label={t('所属系列', 'Series')}
								value={seriesId || undefined}
								series={series}
								onChange={(next) => setSeriesId(next ?? '')}
								onCreateSeries={onCreateSeries}
							/>
						</Field>
					) : null}

					{tags.length > 0 ? (
						<Field label={t('标签', 'Tags')}>
							<TagPicker tags={tags} selectedIds={tagIds} onChange={setTagIds} />
						</Field>
					) : null}

					<Field label={t('关联前序', 'Follow-up')}>
						<Combobox
							label={t('关联前序会议', 'Previous meeting')}
							placeholder={t('可选 · 选择前序会议', 'Optional · link previous meeting')}
							searchPlaceholder={t('搜索前序会议…', 'Search meetings…')}
							clearable
							value={parentMeetingId}
							onValueChange={(v) => setParentMeetingId(typeof v === 'string' ? v : '')}
							options={followUpOptions}
						/>
					</Field>

					<Field label={t('实时翻译', 'Live Translation')}>
						<div className="flex items-center gap-basalt-space-md">
							<Switch
								aria-label={t('实时翻译', 'Live Translation')}
								checked={translate}
								onCheckedChange={setTranslate}
							/>
							<Text size="sm" tone="muted">
								{translate
									? t('远端自动翻译 · 同语种智能跳过', 'Auto-translate · skips same language')
									: t('默认关闭，录制时可随时开启', 'Off by default, toggle anytime while live')}
							</Text>
						</div>
					</Field>

					<Field label={t('议程', 'Agenda')}>
						<Textarea
							aria-label={t('议程', 'Agenda')}
							rows={4}
							placeholder={t(
								'可选 · 填写讨论议程或背景要点',
								'Optional · agenda or background notes',
							)}
							value={agenda}
							onChange={(e) => setAgenda(e.target.value)}
						/>
					</Field>

					<LayerCard padding="sm" className="space-y-basalt-space-xs">
						{mode === 'dual' || mode === 'mic' ? (
							<div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-foreground">
								<AudioLines className="size-basalt-icon-sm shrink-0 text-basalt-link" />
								<span>{t('麦克风 · 默认输入设备', 'Microphone · Default Input')}</span>
								<AudioLevelMeter active label={t('麦克风电平', 'Mic level')} />
							</div>
						) : null}
						{mode === 'dual' || mode === 'remote' ? (
							<div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-foreground">
								<AudioLines className="size-basalt-icon-sm shrink-0 text-basalt-link" />
								<span>{t('扬声器 · ScreenCaptureKit', 'Speaker · ScreenCaptureKit')}</span>
								<AudioLevelMeter active label={t('系统音频电平', 'System audio level')} />
							</div>
						) : null}
						<div className="flex items-center gap-basalt-space-sm pt-0.5">
							<Badge tone={helperReachable ? 'success' : 'neutral'} dot>
								{helperReachable
									? t('macOS 音频桥已就绪', 'macOS Audio Helper Ready')
									: t('Daemon 托管就绪', 'Daemon Ready')}
							</Badge>
							<Code>
								{helperReachable
									? mode === 'dual'
										? '16kHz Mix PCM'
										: mode === 'mic'
											? '16kHz Mic PCM'
											: '16kHz Speaker PCM'
									: t('支持回放注入与重连', 'Replay & auto-reconnect')}
							</Code>
						</div>
					</LayerCard>

					{!sttConfigured || startError ? (
						<LayerCard padding="sm" className="space-y-basalt-space-xs">
							<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
								<div className="flex items-center gap-basalt-space-sm">
									<Badge tone={startError ? 'danger' : 'warning'} dot>
										{startError
											? t('无法开始录制', 'Cannot Start')
											: t('未配置语音转录', 'STT Not Configured')}
									</Badge>
									<Text size="sm" tone="muted">
										{startError ??
											t(
												'尚未配置语音转录，请先前往「设置 → 语音转录」完成配置后再开始会议。',
												'Speech-to-text is not configured yet. Open Settings → Speech-to-Text first.',
											)}
									</Text>
								</div>
								{onOpenSettings ? (
									<Button
										variant="outline"
										size="sm"
										className="shrink-0 whitespace-nowrap"
										onClick={onOpenSettings}
									>
										{t('前往设置', 'Open Settings')}
									</Button>
								) : null}
							</div>
						</LayerCard>
					) : null}
				</div>

				<DialogFooter className="sm:flex-nowrap">
					<DialogClose asChild>
						<Button variant="outline" className="shrink-0 whitespace-nowrap">
							{t('取消', 'Cancel')}
						</Button>
					</DialogClose>
					<Button
						icon={<Radio />}
						loading={loading}
						className="shrink-0 whitespace-nowrap"
						onClick={() => {
							if (!sttConfigured) {
								const msg = t(
									'尚未配置语音转录，请先前往「设置 → 语音转录」完成配置后再开始会议。',
									'Speech-to-text is not configured yet. Open Settings first.',
								)
								setStartError(msg)
								notify?.(msg)
								return
							}
							setStartError(null)
							void onStart({
								title,
								scene,
								mode,
								seriesId: seriesId || undefined,
								tagIds,
								parentMeetingId: parentMeetingId || undefined,
								agenda,
								translationEnabled: translate,
							}).catch((err: unknown) => {
								const msg =
									err instanceof Error
										? err.message
										: t('开始录制失败，请检查语音转录配置', 'Failed to start recording')
								setStartError(msg)
								notify?.(msg)
							})
						}}
					>
						{t('开始录制', 'Start Recording')}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
