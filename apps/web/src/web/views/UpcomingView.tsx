import {
	Badge,
	Button,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Field,
	Input,
	LayerCard,
	SegmentControl,
	Separator,
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
	Spinner,
	Switch,
	Text,
	Textarea,
	toast,
} from '@nocoo/basalt'
import { ConfirmDialog } from '@nocoo/basalt/components/confirm-dialog'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import {
	ArrowUpRight,
	BookOpen,
	CalendarDays,
	CalendarPlus,
	Check,
	ChevronLeft,
	ChevronRight,
	Clock,
	FileText,
	Pencil,
	Plug,
	Plus,
	Radio,
	Trash2,
	UserPlus,
	Users,
	X,
} from '@nocoo/basalt/icons'
import { type CSSProperties, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import {
	MEETING_SCENES,
	type MeetingAttendance,
	type MeetingAttendee,
	type MeetingDetail,
	type MeetingScene,
	type MeetingSeries,
	type MeetingSummary,
	type PersonProfile,
	type RecordingMode,
	type TagColor,
	type UiLocale,
	type WorkspaceTag,
} from '../../shared/types.ts'
import { MarkdownContent } from '../components/MarkdownContent.tsx'
import { PersonAvatar, PersonHoverCard } from '../components/PersonAvatar.tsx'
import { recordingModeShortLabel, SeriesPicker, TagPicker } from '../components/ui.tsx'
import { useI18n } from '../i18n.tsx'
import {
	type CalendarDayHeader,
	type CalendarLayoutResult,
	type CalendarPlacedEvent,
	type CalendarViewMode,
	computeCalendarHours,
	formatCalendarRangeLabel,
	formatSlotDateTimeLocal,
	fromDateTimeLocalValue,
	getAttendanceLabel,
	getCalendarEventBox,
	getNowIndicatorState,
	getNowMinutes,
	getVisibleCalendarEvents,
	layoutCalendarMeetings,
	msUntilNextLocalMidnight,
	msUntilNextMinute,
	resolveSeriesColor,
	shiftCalendarAnchor,
	startOfLocalDay,
	toDateTimeLocalValue,
	toLocalDateKey,
	WORK_HOURS_END,
	WORK_HOURS_START,
} from '../viewmodels/calendarState.ts'
import { formatScheduledWindow } from '../viewmodels/sessionState.ts'
import type {
	CreateScheduledMeetingInput,
	UpdateMeetingDetailsPatch,
} from '../viewmodels/useMeetingSessionViewModel.ts'

const HOUR_HEIGHT_PX = 64
const EMPTY_EVENTS: readonly CalendarPlacedEvent[] = []
const TENTATIVE_LEGEND_STYLE: CSSProperties = {
	background:
		'repeating-linear-gradient(-45deg, hsl(var(--basalt-link)) 0 2px, transparent 2px 4px)',
	boxShadow: 'inset 0 0 0 1px hsl(var(--basalt-link))',
}

interface AttendeeDraftRow {
	key: string
	personId?: string
	name: string
	title: string
	avatar: string
	background: string
	email: string
}

function toAttendeeDrafts(attendees?: readonly MeetingAttendee[]): AttendeeDraftRow[] {
	return (attendees ?? []).map((a, idx) => ({
		key: `att-${idx}-${a.personId ?? a.name}`,
		personId: a.personId,
		name: a.name,
		title: a.title ?? '',
		avatar: a.avatar ?? '',
		background: a.background ?? '',
		email: a.email ?? '',
	}))
}

function serializeAttendeeDrafts(rows: readonly AttendeeDraftRow[]): MeetingAttendee[] {
	const out: MeetingAttendee[] = []
	for (const row of rows) {
		const name = row.name.trim()
		if (!name) continue
		const entry: MeetingAttendee = { name }
		if (row.personId?.trim()) entry.personId = row.personId.trim()
		if (row.avatar.trim()) entry.avatar = row.avatar.trim()
		if (row.title.trim()) entry.title = row.title.trim()
		if (row.background.trim()) entry.background = row.background.trim()
		if (row.email.trim()) entry.email = row.email.trim()
		out.push(entry)
	}
	return out
}

function formatScheduleDate(iso: string | undefined, locale: UiLocale): string {
	if (!iso) return ''
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	if (locale === 'en') {
		return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', weekday: 'short' })
	}
	const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
	return `${d.getMonth() + 1}月${d.getDate()}日 ${weekdays[d.getDay()] ?? ''}`
}

function stripHtmlComments(markdown: string): string {
	return markdown.replace(/<!--[\s\S]*?-->/g, '').trim()
}

function StructuredAttendeesEditor({
	rows,
	people = [],
	onChange,
}: {
	rows: readonly AttendeeDraftRow[]
	people?: readonly PersonProfile[]
	onChange: (next: AttendeeDraftRow[]) => void
}) {
	const { t } = useI18n()

	const updateRow = (key: string, patch: Partial<AttendeeDraftRow>) => {
		onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)))
	}

	const removeRow = (key: string) => {
		onChange(rows.filter((r) => r.key !== key))
	}

	const addRow = () => {
		onChange([
			...rows,
			{
				key: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
				name: '',
				title: '',
				avatar: '',
				background: '',
				email: '',
			},
		])
	}

	const addFromDirectory = (person: PersonProfile) => {
		onChange([
			...rows,
			{
				key: `att-${person.id}-${Date.now()}`,
				personId: person.id,
				name: person.name,
				title: person.title ?? '',
				avatar: person.avatar ?? '',
				background: person.background ?? '',
				email: person.email ?? '',
			},
		])
	}

	const existingIds = new Set(rows.map((r) => r.personId).filter(Boolean))
	const existingNames = new Set(rows.map((r) => r.name.trim().toLowerCase()).filter(Boolean))
	const directorySuggestions = people
		.filter((p) => !existingIds.has(p.id) && !existingNames.has(p.name.trim().toLowerCase()))
		.slice(0, 8)

	return (
		<div className="space-y-basalt-space-sm" data-testid="attendees-structured-editor">
			{directorySuggestions.length > 0 ? (
				<div className="space-y-1.5 rounded-basalt-md border border-basalt-border/65 bg-basalt-muted/15 px-basalt-space-md py-basalt-space-sm">
					<Text size="xs" tone="muted">
						{t('从人物目录快选', 'Quick add from People Directory')}
					</Text>
					<div className="flex flex-wrap items-center gap-1.5">
						{directorySuggestions.map((person) => (
							<button
								key={person.id}
								type="button"
								onClick={() => addFromDirectory(person)}
								className="inline-flex items-center gap-1.5 rounded-full border border-basalt-border/80 bg-basalt-card py-0.5 pr-2.5 pl-1 text-basalt-xs font-medium text-basalt-foreground transition-colors hover:border-basalt-link hover:bg-basalt-muted/40"
							>
								<PersonAvatar
									name={person.name}
									avatar={person.avatar}
									personId={person.id}
									email={person.email}
									color={person.color}
									size="xs"
								/>
								<span className="max-w-32 truncate">{person.name}</span>
								<Plus className="size-3 text-basalt-muted-foreground" />
							</button>
						))}
					</div>
				</div>
			) : null}

			{rows.map((row, idx) => (
				<div
					key={row.key}
					className="space-y-basalt-space-sm rounded-basalt-md border border-basalt-border/80 bg-basalt-muted/20 p-basalt-space-md"
					data-testid="attendee-editor-row"
				>
					<div className="flex items-center justify-between gap-basalt-space-sm">
						<div className="flex items-center gap-basalt-space-sm">
							<PersonAvatar
								name={row.name || String(idx + 1)}
								avatar={row.avatar || undefined}
								personId={row.personId}
								email={row.email || undefined}
								size="sm"
							/>
							<Text size="xs" bold tone="muted">
								{t(`参会人 #${idx + 1}`, `Attendee #${idx + 1}`)}
							</Text>
						</div>
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							icon={<X />}
							aria-label={t(`移除参会人 ${idx + 1}`, `Remove attendee ${idx + 1}`)}
							onClick={() => removeRow(row.key)}
						/>
					</div>

					<div className="grid grid-cols-1 gap-basalt-space-sm sm:grid-cols-2">
						<Field label={t('姓名', 'Name')} required>
							<Input
								aria-label={t(`参会人 ${idx + 1} 姓名`, `Attendee ${idx + 1} name`)}
								placeholder={t('例如：Scott Wei', 'e.g. Scott Wei')}
								value={row.name}
								onChange={(e) => updateRow(row.key, { name: e.target.value })}
							/>
						</Field>
						<Field label={t('职位 / Title', 'Title')}>
							<Input
								aria-label={t(`参会人 ${idx + 1} 职位`, `Attendee ${idx + 1} title`)}
								placeholder={t('例如：Principal PM', 'e.g. Principal PM')}
								value={row.title}
								onChange={(e) => updateRow(row.key, { title: e.target.value })}
							/>
						</Field>
					</div>

					<div className="grid grid-cols-1 gap-basalt-space-sm sm:grid-cols-2">
						<Field label={t('头像 URL', 'Avatar URL')}>
							<Input
								aria-label={t(`参会人 ${idx + 1} 头像`, `Attendee ${idx + 1} avatar`)}
								placeholder="https://..."
								value={row.avatar}
								onChange={(e) => updateRow(row.key, { avatar: e.target.value })}
								className="font-basalt-mono"
							/>
						</Field>
						<Field label={t('邮箱（可选）', 'Email (optional)')}>
							<Input
								aria-label={t(`参会人 ${idx + 1} 邮箱`, `Attendee ${idx + 1} email`)}
								placeholder="name@company.com"
								value={row.email}
								onChange={(e) => updateRow(row.key, { email: e.target.value })}
								className="font-basalt-mono"
							/>
						</Field>
					</div>

					<Field label={t('背景', 'Background')}>
						<Textarea
							rows={2}
							aria-label={t(`参会人 ${idx + 1} 背景`, `Attendee ${idx + 1} background`)}
							placeholder={t(
								'所在团队、职责、与本次议题的关联背景…',
								'Team, responsibilities, context relevant to this meeting…',
							)}
							value={row.background}
							onChange={(e) => updateRow(row.key, { background: e.target.value })}
						/>
					</Field>
				</div>
			))}

			<Button
				type="button"
				size="sm"
				variant="outline"
				icon={<UserPlus />}
				data-testid="add-attendee-row-btn"
				onClick={addRow}
			>
				{t('添加参会人', 'Add Attendee')}
			</Button>
		</div>
	)
}

const AttendeeCardList = memo(function AttendeeCardList({
	attendees,
	directoryById,
	onOpenPerson,
}: {
	attendees: readonly MeetingAttendee[]
	directoryById: ReadonlyMap<string, PersonProfile>
	onOpenPerson?: (personId: string) => void
}) {
	return (
		<div className="grid grid-cols-1 gap-basalt-space-sm">
			{attendees.map((person, idx) => {
				const linked = person.personId ? directoryById.get(person.personId) : undefined
				return (
					<PersonHoverCard
						key={`${person.personId ?? person.name}-${idx}`}
						person={person}
						directoryById={directoryById}
						onOpenPerson={onOpenPerson}
						side="left"
					>
						<div
							data-testid="attendee-card"
							className="flex items-start gap-basalt-space-md rounded-basalt-md border border-basalt-border/75 bg-basalt-card/65 p-basalt-space-md transition-colors hover:border-basalt-border"
						>
							<PersonAvatar
								name={person.name}
								avatar={person.avatar || linked?.avatar}
								personId={person.personId}
								email={person.email || linked?.email}
								color={linked?.color}
								size="md"
								className="mt-0.5"
							/>
							<div className="min-w-0 flex-1 space-y-1">
								<div className="flex flex-wrap items-center gap-x-basalt-space-sm gap-y-1">
									<Text size="sm" bold className="truncate">
										{person.name}
									</Text>
									{person.title || linked?.title ? (
										<Badge tone="neutral" className="max-w-full truncate">
											{person.title || linked?.title}
										</Badge>
									) : null}
									{person.email || linked?.email ? (
										<Text size="xs" tone="muted" className="truncate font-basalt-mono">
											{person.email || linked?.email}
										</Text>
									) : null}
								</div>
								{person.background || linked?.background ? (
									<Text size="xs" tone="muted" className="leading-relaxed">
										{person.background || linked?.background}
									</Text>
								) : null}
							</div>
						</div>
					</PersonHoverCard>
				)
			})}
		</div>
	)
})

const CalendarNowLine = memo(function CalendarNowLine({
	days,
	startHour,
	endHour,
	gridTemplateColumns,
}: {
	days: readonly CalendarDayHeader[]
	startHour: number
	endHour: number
	gridTemplateColumns: string
}) {
	const [nowMinutes, setNowMinutes] = useState<number>(() => getNowMinutes(new Date()))

	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | null = null
		const scheduleNext = () => {
			const current = new Date()
			setNowMinutes(getNowMinutes(current))
			timer = setTimeout(scheduleNext, msUntilNextMinute(current))
		}
		timer = setTimeout(scheduleNext, msUntilNextMinute(new Date()))
		return () => {
			if (timer) clearTimeout(timer)
		}
	}, [])

	const indicator = getNowIndicatorState(nowMinutes, startHour, endHour, HOUR_HEIGHT_PX)
	if (!indicator.visible) return null

	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-0 grid"
			style={{ gridTemplateColumns }}
		>
			<div />
			{days.map((day) => (
				<div key={day.dateKey} className="relative">
					<div
						style={{ top: `${indicator.topPx}px` }}
						className={`roso-cal-now-line ${day.isToday ? '' : 'is-other-day'}`}
					>
						{day.isToday ? <span className="roso-cal-now-dot" /> : null}
					</div>
				</div>
			))}
		</div>
	)
})

const CalendarHourSlots = memo(function CalendarHourSlots({
	dayDate,
	dayKey,
	hours,
	onOpenSlot,
}: {
	dayDate: Date
	dayKey: string
	hours: readonly number[]
	onOpenSlot: (day: Date, hour: number) => void
}) {
	const { t } = useI18n()

	return (
		<>
			{hours.map((hour, idx) => {
				const isOffHours = hour < WORK_HOURS_START || hour >= WORK_HOURS_END
				const hourText = String(hour).padStart(2, '0')
				return (
					<button
						key={hour}
						type="button"
						aria-label={t(
							`在 ${dayKey} ${hourText}:00 新建日程`,
							`Schedule meeting on ${dayKey} at ${hourText}:00`,
						)}
						onClick={() => onOpenSlot(dayDate, hour)}
						style={{
							top: `${idx * HOUR_HEIGHT_PX}px`,
							height: `${HOUR_HEIGHT_PX}px`,
						}}
						className={`absolute inset-x-0 block w-full border-b border-basalt-border/45 text-left transition-colors hover:bg-basalt-link/5 ${
							isOffHours ? 'roso-cal-offhours' : ''
						}`}
					>
						<span
							aria-hidden="true"
							className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-basalt-border/25"
						/>
					</button>
				)
			})}
		</>
	)
})

const CalendarEventCard = memo(function CalendarEventCard({
	event,
	startHour,
	isSelected,
	onSelect,
}: {
	event: CalendarPlacedEvent
	startHour: number
	isSelected: boolean
	onSelect: (meeting: MeetingSummary) => void
}) {
	const { t } = useI18n()
	const box = useMemo(
		() => getCalendarEventBox(event, startHour, HOUR_HEIGHT_PX),
		[event, startHour],
	)
	const style = useMemo<CSSProperties>(
		() => ({
			top: `${box.topPx}px`,
			height: `${box.heightPx}px`,
			left: `calc(${box.leftPct}% + 3px)`,
			width: `calc(${box.widthPct}% - 6px)`,
		}),
		[box.heightPx, box.leftPct, box.topPx, box.widthPct],
	)

	const handleClick = useCallback(
		(e: React.MouseEvent<HTMLButtonElement>) => {
			e.stopPropagation()
			onSelect(event.meeting)
		},
		[event.meeting, onSelect],
	)

	return (
		<button
			type="button"
			data-testid="calendar-event-card"
			data-meeting-id={event.meeting.id}
			data-series-color={event.seriesColor}
			data-attendance={event.attendance}
			onClick={handleClick}
			style={style}
			className={`roso-cal-event cursor-pointer ${isSelected ? 'is-selected' : ''}`}
		>
			<span className="roso-cal-event-bar" aria-hidden="true" />
			<div className="min-w-0 flex-1 overflow-hidden">
				{box.isCompact ? (
					<div className="flex items-center gap-1.5 truncate text-basalt-xs leading-tight">
						<span
							className={`truncate font-semibold ${
								event.attendance === 'declined' ? 'line-through' : ''
							}`}
						>
							{event.meeting.title}
						</span>
						<span className="shrink-0 font-basalt-mono text-[10px] opacity-75 tabular-nums">
							{event.startLabel}
						</span>
					</div>
				) : (
					<div className="flex h-full flex-col justify-between gap-0.5">
						<div className="min-w-0">
							<div
								className={`truncate text-basalt-xs font-semibold leading-snug ${
									event.attendance === 'declined' ? 'line-through' : ''
								}`}
							>
								{event.continuesBefore ? '↳ ' : ''}
								{event.meeting.title}
								{event.continuesAfter ? ' →' : ''}
							</div>
							<div className="flex items-center gap-1.5 font-basalt-mono text-[10px] opacity-80 tabular-nums">
								<span>{event.timeRange}</span>
								{event.attendance === 'tentative' ? (
									<span className="truncate font-sans">· {t('待定', 'Maybe')}</span>
								) : event.attendance === 'declined' ? (
									<span className="truncate font-sans">· {t('不参加', 'Skip')}</span>
								) : null}
							</div>
						</div>
						{box.isTall && (event.meeting.seriesName || event.attendeeCount > 0) ? (
							<div className="flex items-center gap-1.5 truncate text-[10px] opacity-75">
								{event.meeting.seriesName ? (
									<span className="truncate">{event.meeting.seriesName}</span>
								) : null}
								{event.attendeeCount > 0 ? (
									<span className="inline-flex shrink-0 items-center gap-0.5 font-basalt-mono">
										<Users className="size-2.5" />
										{event.attendeeCount}
									</span>
								) : null}
							</div>
						) : null}
					</div>
				)}
			</div>
		</button>
	)
})

const CalendarDayColumn = memo(function CalendarDayColumn({
	day,
	hours,
	dayEvents,
	startHour,
	selectedEventId,
	onOpenSlot,
	onSelectMeeting,
}: {
	day: CalendarDayHeader
	hours: readonly number[]
	dayEvents: readonly CalendarPlacedEvent[]
	startHour: number
	selectedEventId: string | null
	onOpenSlot: (day: Date, hour: number) => void
	onSelectMeeting: (meeting: MeetingSummary) => void
}) {
	return (
		<div
			data-testid="calendar-day-col"
			data-date-key={day.dateKey}
			className={`relative border-r border-basalt-border/50 last:border-r-0 ${
				day.isWeekend ? 'bg-basalt-muted/15' : ''
			}`}
		>
			<CalendarHourSlots
				dayDate={day.date}
				dayKey={day.dateKey}
				hours={hours}
				onOpenSlot={onOpenSlot}
			/>
			{dayEvents.map((ev) => (
				<CalendarEventCard
					key={`${ev.meeting.id}-${ev.dayKey}`}
					event={ev}
					startHour={startHour}
					isSelected={selectedEventId === ev.meeting.id}
					onSelect={onSelectMeeting}
				/>
			))}
		</div>
	)
})

const CalendarTimeGutter = memo(function CalendarTimeGutter({
	hours,
}: {
	hours: readonly number[]
}) {
	return (
		<div className="relative border-r border-basalt-border/60 select-none">
			{hours.map((hour, idx) => (
				<div
					key={hour}
					style={{ top: `${idx * HOUR_HEIGHT_PX}px`, height: `${HOUR_HEIGHT_PX}px` }}
					className={`absolute inset-x-0 flex items-start justify-end pr-2 ${
						hour < WORK_HOURS_START || hour >= WORK_HOURS_END ? 'roso-cal-offhours' : ''
					}`}
				>
					<span className="-translate-y-1/2 font-basalt-mono text-[11px] text-basalt-muted-foreground tabular-nums">
						{idx === 0 ? '' : `${String(hour).padStart(2, '0')}:00`}
					</span>
				</div>
			))}
		</div>
	)
})

const UpcomingCalendarCard = memo(function UpcomingCalendarCard({
	calendarLayout,
	hours,
	viewMode,
	rangeLabel,
	activeId,
	seriesColorById,
	onViewModeChange,
	onShiftPeriod,
	onGoToday,
	onSelectMeeting,
	onOpenSlot,
}: {
	calendarLayout: CalendarLayoutResult
	hours: readonly number[]
	viewMode: CalendarViewMode
	rangeLabel: string
	activeId: string | null
	seriesColorById: ReadonlyMap<string, TagColor>
	onViewModeChange: (mode: CalendarViewMode) => void
	onShiftPeriod: (direction: -1 | 1) => void
	onGoToday: () => void
	onSelectMeeting: (meeting: MeetingSummary) => void
	onOpenSlot: (day: Date, hour: number) => void
}) {
	const { locale, t } = useI18n()
	const gridScrollRef = useRef<HTMLDivElement>(null)
	const hasScrolledGridRef = useRef(false)

	useEffect(() => {
		if (hasScrolledGridRef.current) return
		const el = gridScrollRef.current
		if (!el) return
		hasScrolledGridRef.current = true
		const focusHour = Math.max(calendarLayout.startHour, WORK_HOURS_START - 0.5)
		el.scrollTop = Math.max(0, (focusHour - calendarLayout.startHour) * HOUR_HEIGHT_PX)
	}, [calendarLayout.startHour])

	const gridTemplateColumns = `3.5rem repeat(${calendarLayout.days.length}, minmax(0, 1fr))`
	const gridHeightPx = hours.length * HOUR_HEIGHT_PX

	const headerGridStyle = useMemo<CSSProperties>(
		() => ({ gridTemplateColumns }),
		[gridTemplateColumns],
	)
	const bodyGridStyle = useMemo<CSSProperties>(
		() => ({
			height: `${gridHeightPx}px`,
			minWidth: viewMode === 'week' ? '44rem' : '100%',
			gridTemplateColumns,
		}),
		[gridHeightPx, viewMode, gridTemplateColumns],
	)

	const modeOptions = useMemo(
		() => [
			{ value: 'day', label: locale === 'en' ? 'Day' : '日' },
			{ value: 'week', label: locale === 'en' ? 'Week' : '周' },
		],
		[locale],
	)

	const selectedDayKeys = useMemo(() => {
		const set = new Set<string>()
		if (!activeId) return set
		for (const day of calendarLayout.days) {
			const dayEvents = calendarLayout.eventsByDay[day.dateKey]
			if (dayEvents?.some((ev) => ev.meeting.id === activeId)) {
				set.add(day.dateKey)
			}
		}
		return set
	}, [activeId, calendarLayout])

	const handleModeChange = useCallback(
		(v: string) => onViewModeChange(v as CalendarViewMode),
		[onViewModeChange],
	)
	const handlePrev = useCallback(() => onShiftPeriod(-1), [onShiftPeriod])
	const handleNext = useCallback(() => onShiftPeriod(1), [onShiftPeriod])

	return (
		<LayerCard className="roso-split-pane flex min-h-0 flex-1 flex-col overflow-hidden">
			<LayerCard.Header divided className="flex-wrap gap-y-basalt-space-sm py-basalt-space-sm">
				<div className="flex flex-wrap items-center gap-basalt-space-sm">
					<SegmentControl
						aria-label={t('日历视图模式', 'Calendar view mode')}
						data-testid="calendar-mode-switcher"
						className="roso-segment-compact"
						value={viewMode}
						onValueChange={handleModeChange}
						options={modeOptions}
					/>
					<div className="flex items-center gap-1">
						<Button
							size="sm"
							variant="outline"
							icon={<ChevronLeft />}
							aria-label={t('上一周期', 'Previous')}
							data-testid="calendar-prev-btn"
							className="h-8 w-8 shrink-0 px-0"
							onClick={handlePrev}
						/>
						<Button
							size="sm"
							variant="outline"
							data-testid="calendar-today-btn"
							className="h-8 shrink-0 whitespace-nowrap px-2.5 text-basalt-xs"
							onClick={onGoToday}
						>
							{t('今天', 'Today')}
						</Button>
						<Button
							size="sm"
							variant="outline"
							icon={<ChevronRight />}
							aria-label={t('下一周期', 'Next')}
							data-testid="calendar-next-btn"
							className="h-8 w-8 shrink-0 px-0"
							onClick={handleNext}
						/>
					</div>
					<Text size="sm" bold className="whitespace-nowrap" data-testid="calendar-range-label">
						{rangeLabel}
					</Text>
				</div>

				<div className="flex flex-wrap items-center gap-basalt-space-md text-basalt-xs text-basalt-muted-foreground">
					<span className="inline-flex items-center gap-1.5">
						<span className="h-3 w-1 rounded-full bg-basalt-link" />
						{t('参加', 'Attending')}
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span className="h-3 w-1 rounded-full" style={TENTATIVE_LEGEND_STYLE} />
						{t('待定', 'Tentative')}
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span className="h-3 w-1 rounded-full border border-basalt-muted-foreground/60" />
						{t('不参加', 'Skip')}
					</span>
				</div>
			</LayerCard.Header>

			{calendarLayout.unscheduled.length > 0 ? (
				<div
					className="flex flex-wrap items-center gap-1.5 border-b border-basalt-border/75 bg-basalt-muted/15 px-basalt-card py-basalt-space-xs"
					data-testid="unscheduled-tray"
				>
					<Text size="xs" bold tone="muted" className="mr-1 shrink-0">
						{t(
							`未排期 (${calendarLayout.unscheduled.length})`,
							`Unscheduled (${calendarLayout.unscheduled.length})`,
						)}
					</Text>
					{calendarLayout.unscheduled.map((m) => (
						<button
							key={m.id}
							type="button"
							data-testid="unscheduled-meeting-chip"
							data-series-color={resolveSeriesColor(m, seriesColorById)}
							onClick={() => onSelectMeeting(m)}
							className={`roso-series-pill cursor-pointer transition-shadow ${
								activeId === m.id ? 'ring-2 ring-basalt-link' : 'hover:brightness-95'
							}`}
						>
							<span className="roso-series-dot" />
							<span className="max-w-44 truncate">{m.title}</span>
						</button>
					))}
				</div>
			) : null}

			<div
				className="grid shrink-0 border-b border-basalt-border/80 bg-basalt-card/60"
				style={headerGridStyle}
			>
				<div className="flex items-center justify-end border-r border-basalt-border/60 py-2 pr-2 font-basalt-mono text-[10px] text-basalt-muted-foreground">
					{t('工作时', 'Hours')}
				</div>
				{calendarLayout.days.map((day) => {
					const dayCount = calendarLayout.eventsByDay[day.dateKey]?.length ?? 0
					return (
						<div
							key={day.dateKey}
							className={`flex items-center justify-between gap-1 border-r border-basalt-border/50 px-2.5 py-2 last:border-r-0 ${
								day.isWeekend ? 'bg-basalt-muted/20' : ''
							}`}
						>
							<div className="flex min-w-0 items-center gap-1.5">
								<Text
									size="xs"
									tone={day.isToday ? 'default' : 'muted'}
									bold={day.isToday}
									className="shrink-0"
								>
									{day.weekday}
								</Text>
								<span
									className={`inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 font-basalt-mono text-basalt-xs font-semibold tabular-nums ${
										day.isToday ? 'bg-basalt-link text-white' : 'text-basalt-foreground'
									}`}
								>
									{day.dayNum}
								</span>
							</div>
							{dayCount > 0 ? (
								<span className="shrink-0 font-basalt-mono text-[10px] text-basalt-muted-foreground tabular-nums">
									{dayCount}
								</span>
							) : null}
						</div>
					)
				})}
			</div>

			<div
				ref={gridScrollRef}
				data-testid="calendar-grid"
				className="roso-split-scroll relative overflow-x-auto"
			>
				<div className="relative grid" style={bodyGridStyle}>
					<CalendarTimeGutter hours={hours} />
					{calendarLayout.days.map((day) => (
						<CalendarDayColumn
							key={day.dateKey}
							day={day}
							hours={hours}
							dayEvents={calendarLayout.eventsByDay[day.dateKey] ?? EMPTY_EVENTS}
							startHour={calendarLayout.startHour}
							selectedEventId={selectedDayKeys.has(day.dateKey) ? activeId : null}
							onOpenSlot={onOpenSlot}
							onSelectMeeting={onSelectMeeting}
						/>
					))}
					<CalendarNowLine
						days={calendarLayout.days}
						startHour={calendarLayout.startHour}
						endHour={calendarLayout.endHour}
						gridTemplateColumns={gridTemplateColumns}
					/>
				</div>
			</div>
		</LayerCard>
	)
})

const MeetingInspector = memo(function MeetingInspector({
	meeting,
	inSheet,
	tagById,
	seriesColorById,
	people,
	peopleById,
	busyAction,
	onUpdateMeetingDetails,
	onPutMeetingDoc,
	onFetchContextMarkdown,
	onResumeMeeting,
	onOpenMeeting,
	onOpenPerson,
	onRequestCreate,
	onRequestEdit,
	onRequestDelete,
	notify,
}: {
	meeting: MeetingSummary | null
	inSheet: boolean
	tagById: ReadonlyMap<string, WorkspaceTag>
	seriesColorById: ReadonlyMap<string, TagColor>
	people: readonly PersonProfile[]
	peopleById: ReadonlyMap<string, PersonProfile>
	busyAction: boolean
	onUpdateMeetingDetails: (
		meetingId: string,
		patch: UpdateMeetingDetailsPatch,
	) => Promise<MeetingDetail>
	onPutMeetingDoc: (
		meetingId: string,
		slug: string,
		payload: {
			kind: 'context'
			title?: string
			content: string
			source?: string
		},
	) => Promise<unknown>
	onFetchContextMarkdown: (meetingId: string) => Promise<string>
	onResumeMeeting: (meetingId: string) => Promise<MeetingDetail>
	onOpenMeeting?: (meetingId: string) => void
	onOpenPerson?: (personId: string) => void
	onRequestCreate: () => void
	onRequestEdit: () => void
	onRequestDelete: (meeting: MeetingSummary) => void
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const [agendaDraft, setAgendaDraft] = useState('')
	const [savingAgenda, setSavingAgenda] = useState(false)
	const [editingAttendees, setEditingAttendees] = useState(false)
	const [attendeesDraft, setAttendeesDraft] = useState<AttendeeDraftRow[]>([])
	const [savingAttendees, setSavingAttendees] = useState(false)
	const [savingAttendance, setSavingAttendance] = useState(false)

	const [contextMd, setContextMd] = useState('')
	const [loadingContext, setLoadingContext] = useState(false)
	const [contextFormOpen, setContextFormOpen] = useState(false)
	const [contextTitle, setContextTitle] = useState('')
	const [contextBody, setContextBody] = useState('')
	const [savingContext, setSavingContext] = useState(false)
	const contextReqIdRef = useRef(0)

	const meetingId = meeting?.id
	const meetingAgenda = meeting?.agenda
	const meetingAttendees = meeting?.attendees
	const meetingUpdatedAt = meeting?.updatedAt

	useEffect(() => {
		if (!meetingId) {
			contextReqIdRef.current += 1
			setAgendaDraft('')
			setAttendeesDraft([])
			setContextMd('')
			setLoadingContext(false)
			setEditingAttendees(false)
			setContextFormOpen(false)
			return
		}
		setAgendaDraft(meetingAgenda || '')
		setAttendeesDraft(toAttendeeDrafts(meetingAttendees ?? []))
		setEditingAttendees(false)
		setContextFormOpen(false)
	}, [meetingId, meetingAgenda, meetingAttendees])

	const loadContext = useCallback(
		async (targetMeetingId: string) => {
			const reqId = ++contextReqIdRef.current
			setLoadingContext(true)
			try {
				const raw = await onFetchContextMarkdown(targetMeetingId)
				if (contextReqIdRef.current === reqId) setContextMd(stripHtmlComments(raw))
			} catch {
				if (contextReqIdRef.current === reqId) setContextMd('')
			} finally {
				if (contextReqIdRef.current === reqId) setLoadingContext(false)
			}
		},
		[onFetchContextMarkdown],
	)

	useEffect(() => {
		if (!meetingId) return
		void loadContext(meetingId)
	}, [meetingId, meetingUpdatedAt, loadContext])

	const attendanceOptions = useMemo(
		() => [
			{ value: 'attending', label: locale === 'en' ? 'Attending' : '参加' },
			{ value: 'tentative', label: locale === 'en' ? 'Tentative' : '待定' },
			{ value: 'declined', label: locale === 'en' ? 'Skip' : '不参加' },
		],
		[locale],
	)

	const handleUpdateAttendance = async (nextAttendance: MeetingAttendance) => {
		if (!meeting || savingAttendance) return
		if ((meeting.attendance ?? 'attending') === nextAttendance) return
		setSavingAttendance(true)
		try {
			await onUpdateMeetingDetails(meeting.id, { attendance: nextAttendance })
			notify(
				t(
					`参会意向已设为「${getAttendanceLabel(nextAttendance, 'zh')}」`,
					`Attendance set to ${getAttendanceLabel(nextAttendance, 'en')}`,
				),
			)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('更新参会意向失败', 'Failed to update attendance'),
			)
		} finally {
			setSavingAttendance(false)
		}
	}

	const handleSaveAgenda = async () => {
		if (!meeting || savingAgenda) return
		setSavingAgenda(true)
		try {
			await onUpdateMeetingDetails(meeting.id, { agenda: agendaDraft })
			notify(t('议程已保存', 'Agenda saved'))
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('保存议程失败', 'Failed to save agenda'))
		} finally {
			setSavingAgenda(false)
		}
	}

	const handleSaveAttendees = async () => {
		if (!meeting || savingAttendees) return
		setSavingAttendees(true)
		try {
			await onUpdateMeetingDetails(meeting.id, {
				attendees: serializeAttendeeDrafts(attendeesDraft),
			})
			setEditingAttendees(false)
			notify(t('参会人已更新', 'Attendees updated'))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('更新参会人失败', 'Failed to update attendees'),
			)
		} finally {
			setSavingAttendees(false)
		}
	}

	const handleAppendContext = async (event: React.FormEvent) => {
		event.preventDefault()
		if (!meeting || !contextBody.trim() || savingContext) return
		setSavingContext(true)
		try {
			const asciiStem = contextTitle
				.trim()
				.toLowerCase()
				.replace(/[^a-z0-9_-]+/g, '-')
				.replace(/^-+|-+$/g, '')
				.slice(0, 40)
			const suffix = Date.now().toString(36)
			const slug = asciiStem ? `${asciiStem}-${suffix}` : `context-${suffix}`
			await onPutMeetingDoc(meeting.id, slug, {
				kind: 'context',
				title: contextTitle.trim() || undefined,
				content: contextBody.trim(),
				source: 'ui-upcoming',
			})
			setContextTitle('')
			setContextBody('')
			setContextFormOpen(false)
			await loadContext(meeting.id)
			notify(t('背景资料已写入文档', 'Context document saved'))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('写入背景资料失败', 'Failed to save context'),
			)
		} finally {
			setSavingContext(false)
		}
	}

	if (!meeting) {
		return (
			<div className="flex min-h-72 flex-1 items-center justify-center">
				<Empty
					size="sm"
					icon={<CalendarDays />}
					title={t('点击日程查看详情', 'Select a meeting to prepare')}
					description={t(
						'点选日程预览参会人背景、议程与准备资料，或点击空白时段排期 —— 准备充分，让下一场会议更值得期待。',
						'Pick a meeting to review attendees, agenda, and context, or click any slot to schedule — arrive prepared and look forward to the next one.',
					)}
					action={
						<Button icon={<CalendarPlus />} onClick={onRequestCreate}>
							{t('新建日程', 'New Schedule')}
						</Button>
					}
				/>
			</div>
		)
	}

	const isPre = meeting.status === 'pre'
	const activeSeriesColor = resolveSeriesColor(meeting, seriesColorById)
	const activeAttendance: MeetingAttendance = meeting.attendance ?? 'attending'

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-testid="upcoming-inspector">
			<div
				className="flex shrink-0 flex-col gap-basalt-space-sm border-b border-basalt-border pb-basalt-space-md"
				data-testid="upcoming-inspector-header"
			>
				<div className={`space-y-1.5 ${inSheet ? 'pr-8' : ''}`}>
					<Text size="lg" bold className="block break-words leading-snug">
						{meeting.title}
					</Text>

					<div className="flex flex-wrap items-center gap-x-basalt-space-md gap-y-1 text-basalt-xs text-basalt-muted-foreground">
						<span className="inline-flex items-center gap-1.5 whitespace-nowrap font-basalt-mono tabular-nums">
							<Clock className="size-basalt-icon-sm shrink-0" />
							{meeting.scheduledStartAt
								? `${formatScheduleDate(meeting.scheduledStartAt, locale)} · ${formatScheduledWindow(
										meeting.scheduledStartAt,
										meeting.scheduledEndAt,
									)}`
								: t('未排期', 'Unscheduled')}
						</span>
						{meeting.externalKey ? (
							<span className="inline-flex items-center gap-1 whitespace-nowrap font-basalt-mono">
								<Plug className="size-basalt-icon-sm shrink-0" />
								{t('外部同步', 'Synced')}
							</span>
						) : null}
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-1.5" data-testid="upcoming-inspector-meta">
					{meeting.seriesName ? (
						<span
							className="roso-series-pill roso-inspector-chip max-w-full"
							data-series-color={activeSeriesColor}
						>
							<span className="roso-series-dot" />
							<span className="truncate">{meeting.seriesName}</span>
						</span>
					) : null}
					<Badge tone="neutral" className="roso-inspector-badge">
						{getSceneLabel(meeting.scene, locale)}
					</Badge>
					<Badge tone="neutral" className="roso-inspector-badge">
						{recordingModeShortLabel(meeting.mode)}
					</Badge>
					{meeting.status !== 'pre' ? (
						<Badge
							tone={meeting.status === 'completed' ? 'success' : 'info'}
							className="roso-inspector-badge"
						>
							{meeting.status === 'completed'
								? t('已完成', 'Completed')
								: meeting.status === 'paused'
									? t('已暂停', 'Paused')
									: t('录制中', 'Live')}
						</Badge>
					) : null}
					{meeting.tagIds.map((tid) => {
						const tag = tagById.get(tid)
						return tag ? (
							<Badge key={tid} tone="info" className="roso-inspector-badge">
								{tag.name}
							</Badge>
						) : null
					})}
				</div>

				<div
					className="flex flex-wrap items-center gap-basalt-space-xs pt-1"
					data-testid="upcoming-inspector-actions"
				>
					{isPre ? (
						<>
							<Button
								size="sm"
								icon={<Radio />}
								disabled={busyAction}
								data-testid="upcoming-start-recording-btn"
								className="shrink-0 whitespace-nowrap"
								onClick={() => void onResumeMeeting(meeting.id)}
							>
								{t('开始录制', 'Start Recording')}
							</Button>
							<Button
								size="sm"
								variant="outline"
								icon={<Pencil />}
								data-testid="edit-schedule-btn"
								className="shrink-0 whitespace-nowrap"
								onClick={onRequestEdit}
							>
								{t('编辑日程', 'Edit')}
							</Button>
						</>
					) : onOpenMeeting ? (
						<Button
							size="sm"
							icon={<ArrowUpRight />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => onOpenMeeting(meeting.id)}
						>
							{meeting.status === 'completed'
								? t('查看复盘', 'Open Review')
								: t('回到录制', 'Open Live')}
						</Button>
					) : null}
					<Button
						size="icon-sm"
						variant="ghost"
						icon={<Trash2 />}
						aria-label={t('删除日程', 'Delete meeting')}
						className="ml-auto shrink-0 text-basalt-muted-foreground hover:text-basalt-danger"
						onClick={() => onRequestDelete(meeting)}
					/>
				</div>
			</div>

			<div className="roso-split-scroll space-y-basalt-layout pt-basalt-space-md pr-1">
				<div className="flex flex-wrap items-center justify-between gap-basalt-space-md rounded-basalt-md border border-basalt-border/75 bg-basalt-muted/20 px-basalt-space-md py-basalt-space-sm">
					<div className="space-y-0.5">
						<Text size="sm" bold>
							{t('参会意向', 'Attendance')}
						</Text>
						<Text size="xs" tone="muted">
							{t(
								'标记是否打算参加，日历条纹同步反映',
								'Indicate whether you plan to attend; calendar stripes reflect this',
							)}
						</Text>
					</div>
					<SegmentControl
						aria-label={t('是否打算参加', 'Attendance intent')}
						data-testid="attendance-control"
						value={activeAttendance}
						disabled={savingAttendance}
						onValueChange={(v) => void handleUpdateAttendance(v as MeetingAttendance)}
						options={attendanceOptions}
					/>
				</div>

				{meeting.description ? (
					<div className="space-y-basalt-space-xs">
						<Text size="xs" bold tone="muted" className="uppercase tracking-wider">
							{t('会议说明', 'Description')}
						</Text>
						<Text size="sm" className="leading-relaxed">
							{meeting.description}
						</Text>
					</div>
				) : null}

				<div className="space-y-basalt-space-sm">
					<div className="flex items-center justify-between gap-basalt-space-sm">
						<div className="flex items-center gap-1.5">
							<Users className="size-basalt-icon-sm text-basalt-muted-foreground" />
							<Text size="sm" bold>
								{t('参会人', 'Attendees')}
							</Text>
							{(meeting.attendees?.length ?? 0) > 0 ? (
								<Badge tone="neutral">{meeting.attendees?.length}</Badge>
							) : null}
						</div>
						{isPre && !editingAttendees ? (
							<Button
								size="sm"
								variant="ghost"
								icon={<Pencil />}
								data-testid="edit-attendees-btn"
								onClick={() => {
									const base = toAttendeeDrafts(meeting.attendees)
									setAttendeesDraft(
										base.length > 0
											? base
											: [
													{
														key: `att-new-${Date.now()}`,
														name: '',
														title: '',
														avatar: '',
														background: '',
														email: '',
													},
												],
									)
									setEditingAttendees(true)
								}}
							>
								{t('编辑参会人', 'Edit Attendees')}
							</Button>
						) : null}
					</div>

					{editingAttendees ? (
						<div className="space-y-basalt-space-sm">
							<StructuredAttendeesEditor
								rows={attendeesDraft}
								people={people}
								onChange={setAttendeesDraft}
							/>
							<div className="flex items-center justify-end gap-basalt-space-sm pt-1">
								<Button
									size="sm"
									variant="ghost"
									onClick={() => {
										setAttendeesDraft(toAttendeeDrafts(meeting.attendees))
										setEditingAttendees(false)
									}}
								>
									{t('取消', 'Cancel')}
								</Button>
								<Button
									size="sm"
									icon={<Check />}
									loading={savingAttendees}
									data-testid="save-attendees-btn"
									onClick={() => void handleSaveAttendees()}
								>
									{t('保存参会人', 'Save Attendees')}
								</Button>
							</div>
						</div>
					) : (meeting.attendees?.length ?? 0) > 0 ? (
						<AttendeeCardList
							attendees={meeting.attendees ?? []}
							directoryById={peopleById}
							onOpenPerson={onOpenPerson}
						/>
					) : (
						<Text size="xs" tone="muted">
							{t(
								'尚未填写参会人 · 填写头像、姓名、职位与背景，开录时姓名自动注入 STT 热词',
								'No attendees yet · Add avatar, name, title, and background; names auto-seed STT hotwords',
							)}
						</Text>
					)}
				</div>

				<Separator />

				<div className="space-y-basalt-space-sm">
					<div className="flex items-center justify-between gap-basalt-space-sm">
						<div className="flex items-center gap-1.5">
							<FileText className="size-basalt-icon-sm text-basalt-muted-foreground" />
							<Text size="sm" bold>
								{t('会前议程', 'Agenda')}
							</Text>
						</div>
						{isPre && agendaDraft !== (meeting.agenda || '') ? (
							<Button
								size="sm"
								icon={<Check />}
								loading={savingAgenda}
								onClick={() => void handleSaveAgenda()}
							>
								{t('保存议程', 'Save Agenda')}
							</Button>
						) : null}
					</div>
					{isPre ? (
						<Textarea
							rows={3}
							aria-label={t('会前议程', 'Meeting agenda')}
							placeholder={t(
								'记录本次会议的核心议题、决策点与需同步事项…',
								'Capture key topics, decisions needed, and alignment points…',
							)}
							value={agendaDraft}
							onChange={(e) => setAgendaDraft(e.target.value)}
						/>
					) : meeting.agenda ? (
						<Text size="sm" className="whitespace-pre-wrap leading-relaxed">
							{meeting.agenda}
						</Text>
					) : (
						<Text size="xs" tone="muted">
							{t('无议程记录', 'No agenda recorded')}
						</Text>
					)}
				</div>

				<Separator />

				<div className="space-y-basalt-space-sm">
					<div className="flex items-center justify-between gap-basalt-space-sm">
						<div className="flex items-center gap-1.5">
							<BookOpen className="size-basalt-icon-sm text-basalt-muted-foreground" />
							<Text size="sm" bold>
								{t('背景资料 (context.md)', 'Pre-meeting Context')}
							</Text>
						</div>
						{!contextFormOpen ? (
							<Button
								size="sm"
								variant="outline"
								icon={<Plus />}
								onClick={() => setContextFormOpen(true)}
							>
								{t('追加资料', 'Add Context')}
							</Button>
						) : null}
					</div>

					{contextFormOpen ? (
						<form
							onSubmit={(e) => void handleAppendContext(e)}
							className="space-y-basalt-space-sm rounded-basalt-md border border-basalt-border p-basalt-space-md"
						>
							<Input
								aria-label={t('资料段落标题', 'Context section title')}
								placeholder={t('段落标题（可选，如：项目近况）', 'Section title (optional)')}
								value={contextTitle}
								onChange={(e) => setContextTitle(e.target.value)}
							/>
							<Textarea
								rows={4}
								aria-label={t('背景资料正文', 'Context content')}
								placeholder={t(
									'粘贴历史纪要、链接摘要或背景说明（支持 Markdown）…',
									'Paste relevant notes, briefs, or background context (Markdown)…',
								)}
								value={contextBody}
								onChange={(e) => setContextBody(e.target.value)}
							/>
							<div className="flex items-center justify-end gap-basalt-space-sm">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => setContextFormOpen(false)}
								>
									{t('取消', 'Cancel')}
								</Button>
								<Button
									type="submit"
									size="sm"
									loading={savingContext}
									disabled={!contextBody.trim()}
								>
									{t('写入资料', 'Save Context')}
								</Button>
							</div>
						</form>
					) : null}

					{loadingContext ? (
						<div className="flex items-center gap-basalt-space-sm py-3 text-basalt-xs text-basalt-muted-foreground">
							<Spinner />
							{t('加载背景资料…', 'Loading context…')}
						</div>
					) : contextMd ? (
						<div className="rounded-basalt-md border border-basalt-border/75 bg-basalt-muted/20 p-basalt-space-md">
							<MarkdownContent content={contextMd} />
						</div>
					) : (
						<Text size="xs" tone="muted">
							{t(
								'暂无外部或手动注入的背景资料，可通过上方按钮或 MCP put_meeting_doc 写入。',
								'No pre-meeting context yet. Add notes above or inject via MCP put_meeting_doc.',
							)}
						</Text>
					)}
				</div>
			</div>
		</div>
	)
})

export function UpcomingView({
	meetings,
	tags,
	series,
	people = [],
	initialMeetingId = null,
	sttConfigured = true,
	busyAction,
	onCreateScheduled,
	onUpdateMeetingDetails,
	onPutMeetingDoc,
	onFetchContextMarkdown,
	onCreateSeries,
	onResumeMeeting,
	onOpenMeeting,
	onOpenPerson,
	onDeleteMeeting,
	onOpenSettingsSection,
	notify,
}: {
	meetings: readonly MeetingSummary[]
	tags: readonly WorkspaceTag[]
	series: readonly MeetingSeries[]
	people?: readonly PersonProfile[]
	initialMeetingId?: string | null
	sttConfigured?: boolean
	busyAction: boolean
	onCreateScheduled: (input: CreateScheduledMeetingInput) => Promise<MeetingDetail>
	onUpdateMeetingDetails: (
		meetingId: string,
		patch: UpdateMeetingDetailsPatch,
	) => Promise<MeetingDetail>
	onPutMeetingDoc: (
		meetingId: string,
		slug: string,
		payload: {
			kind: 'context'
			title?: string
			content: string
			source?: string
		},
	) => Promise<unknown>
	onFetchContextMarkdown: (meetingId: string) => Promise<string>
	onCreateSeries: (
		input: string | { name: string; color?: TagColor; description?: string },
	) => Promise<MeetingSeries>
	onResumeMeeting: (meetingId: string) => Promise<MeetingDetail>
	onOpenMeeting?: (meetingId: string) => void
	onOpenPerson?: (personId: string) => void
	onDeleteMeeting: (meetingId: string) => Promise<void>
	onOpenSettingsSection: (sectionId: string) => void
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const tagById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags])
	const peopleById = useMemo(() => new Map(people.map((p) => [p.id, p])), [people])
	const seriesColorById = useMemo(
		() => new Map<string, TagColor>(series.map((s) => [s.id, s.color])),
		[series],
	)

	const [viewMode, setViewMode] = useState<CalendarViewMode>('day')
	const [anchorDate, setAnchorDate] = useState<Date>(() => {
		const initial = initialMeetingId
			? meetings.find((m) => m.id === initialMeetingId && m.status === 'pre')
			: undefined
		if (initial?.scheduledStartAt) {
			const ms = Date.parse(initial.scheduledStartAt)
			if (Number.isFinite(ms)) return startOfLocalDay(new Date(ms))
		}
		return startOfLocalDay(new Date())
	})
	const [todayKey, setTodayKey] = useState<string>(() => toLocalDateKey(new Date()))
	const [selectedId, setSelectedId] = useState<string | null>(() => {
		if (initialMeetingId && meetings.some((m) => m.id === initialMeetingId && m.status === 'pre')) {
			return initialMeetingId
		}
		return null
	})
	const [weekSheetOpen, setWeekSheetOpen] = useState(false)
	const [dialogMode, setDialogMode] = useState<'create' | 'edit' | null>(null)
	const [dialogInitialSlot, setDialogInitialSlot] = useState<{ start: string; end: string } | null>(
		null,
	)
	const [deleteTarget, setDeleteTarget] = useState<MeetingSummary | null>(null)
	const [deleting, setDeleting] = useState(false)
	const lastSyncedInitialRef = useRef<string | null>(initialMeetingId)

	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | null = null
		const scheduleMidnight = () => {
			const now = new Date()
			setTodayKey(toLocalDateKey(now))
			timer = setTimeout(scheduleMidnight, msUntilNextLocalMidnight(now))
		}
		timer = setTimeout(scheduleMidnight, msUntilNextLocalMidnight(new Date()))
		return () => {
			if (timer) clearTimeout(timer)
		}
	}, [])

	useEffect(() => {
		if (!initialMeetingId || initialMeetingId === lastSyncedInitialRef.current) return
		const matched = meetings.find((m) => m.id === initialMeetingId && m.status === 'pre')
		if (!matched) return
		lastSyncedInitialRef.current = initialMeetingId
		setSelectedId(matched.id)
		if (matched.scheduledStartAt) {
			const ms = Date.parse(matched.scheduledStartAt)
			if (Number.isFinite(ms)) setAnchorDate(startOfLocalDay(new Date(ms)))
		}
	}, [initialMeetingId, meetings])

	const calendarLayout = useMemo(
		() =>
			layoutCalendarMeetings({
				meetings,
				anchorDate,
				mode: viewMode,
				locale,
				todayKey,
				seriesColorById,
			}),
		[meetings, anchorDate, viewMode, locale, todayKey, seriesColorById],
	)

	const hours = useMemo(
		() => computeCalendarHours(calendarLayout.startHour, calendarLayout.endHour),
		[calendarLayout.startHour, calendarLayout.endHour],
	)

	const visibleEventsFlat = useMemo(
		() => getVisibleCalendarEvents(calendarLayout),
		[calendarLayout],
	)

	const rangeLabel = useMemo(
		() =>
			formatCalendarRangeLabel(
				calendarLayout.days.map((d) => d.date),
				viewMode,
				locale,
			),
		[calendarLayout.days, viewMode, locale],
	)

	const allScheduledPreCount = useMemo(
		() => meetings.filter((m) => m.status === 'pre').length,
		[meetings],
	)

	const active = useMemo(() => {
		if (selectedId) {
			const exact = meetings.find((m) => m.id === selectedId)
			if (exact) return exact
		}
		return visibleEventsFlat[0]?.meeting ?? calendarLayout.unscheduled[0] ?? null
	}, [selectedId, meetings, visibleEventsFlat, calendarLayout.unscheduled])

	const handleSelectMeeting = useCallback(
		(meeting: MeetingSummary) => {
			setSelectedId(meeting.id)
			if (viewMode === 'week') {
				setWeekSheetOpen(true)
			}
		},
		[viewMode],
	)

	const handleShiftPeriod = useCallback(
		(direction: -1 | 1) => {
			setAnchorDate((d) => shiftCalendarAnchor(d, viewMode, direction))
		},
		[viewMode],
	)

	const handleGoToday = useCallback(() => {
		setAnchorDate(startOfLocalDay(new Date()))
	}, [])

	const handleOpenSlot = useCallback((day: Date, hour: number) => {
		const start = formatSlotDateTimeLocal(day, hour, 0)
		const endHour = Math.min(23, hour + 1)
		const end = formatSlotDateTimeLocal(day, endHour, hour >= 23 ? 45 : 0)
		setDialogInitialSlot({ start, end })
		setDialogMode('create')
	}, [])

	const handleRequestCreate = useCallback(() => {
		setDialogInitialSlot(null)
		setDialogMode('create')
	}, [])

	const handleRequestEdit = useCallback(() => {
		setDialogMode('edit')
	}, [])

	const handleRequestDelete = useCallback((meeting: MeetingSummary) => {
		setDeleteTarget(meeting)
	}, [])

	const handleDialogOpenChange = useCallback((open: boolean) => {
		if (!open) {
			setDialogMode(null)
			setDialogInitialSlot(null)
		}
	}, [])

	const handleCreateSchedule = useCallback(
		async (input: CreateScheduledMeetingInput) => {
			const created = await onCreateScheduled(input)
			setSelectedId(created.id)
			if (created.scheduledStartAt) {
				setAnchorDate(startOfLocalDay(new Date(created.scheduledStartAt)))
			}
			notify(t(`已安排日程「${created.title}」`, `Scheduled "${created.title}"`))
		},
		[onCreateScheduled, notify, t],
	)

	const handleUpdateSchedule = useCallback(
		async (meetingId: string, patch: UpdateMeetingDetailsPatch) => {
			const updated = await onUpdateMeetingDetails(meetingId, patch)
			if (updated.scheduledStartAt) {
				setAnchorDate(startOfLocalDay(new Date(updated.scheduledStartAt)))
			}
			notify(t(`日程已更新「${updated.title}」`, `Updated "${updated.title}"`))
		},
		[onUpdateMeetingDetails, notify, t],
	)

	const handleDeleteConfirm = async () => {
		if (!deleteTarget) return
		setDeleting(true)
		try {
			await onDeleteMeeting(deleteTarget.id)
			notify(t(`已移除日程「${deleteTarget.title}」`, `Removed "${deleteTarget.title}"`))
			if (selectedId === deleteTarget.id) {
				setSelectedId(null)
				setWeekSheetOpen(false)
			}
			setDeleteTarget(null)
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('删除失败', 'Delete failed'))
		} finally {
			setDeleting(false)
		}
	}

	const activeId = active?.id ?? null

	const calendarCard = (
		<UpcomingCalendarCard
			calendarLayout={calendarLayout}
			hours={hours}
			viewMode={viewMode}
			rangeLabel={rangeLabel}
			activeId={activeId}
			seriesColorById={seriesColorById}
			onViewModeChange={setViewMode}
			onShiftPeriod={handleShiftPeriod}
			onGoToday={handleGoToday}
			onSelectMeeting={handleSelectMeeting}
			onOpenSlot={handleOpenSlot}
		/>
	)

	return (
		<div className="roso-view-split" data-testid="upcoming-view">
			<PageHeader
				title={t('待开日程', 'Schedule')}
				description={t(
					`${allScheduledPreCount} 场待开 · 备好背景与参会人，从容期待下一场会议`,
					`${allScheduledPreCount} upcoming · Arrive prepared and look forward to your next meeting`,
				)}
				actions={
					<div className="flex flex-wrap items-center gap-basalt-space-sm">
						{!sttConfigured ? (
							<Button
								variant="outline"
								className="shrink-0 whitespace-nowrap"
								onClick={() => onOpenSettingsSection('stt')}
							>
								{t('配置转录引擎', 'Configure STT')}
							</Button>
						) : null}
						<Button
							icon={<CalendarPlus />}
							data-testid="new-schedule-btn"
							className="shrink-0 whitespace-nowrap"
							onClick={handleRequestCreate}
						>
							{t('新建日程', 'New Schedule')}
						</Button>
					</div>
				}
			/>

			{viewMode === 'day' ? (
				<div className="roso-split-grid" data-split="calendar">
					{calendarCard}
					<LayerCard className="roso-split-pane flex min-h-0 flex-col">
						<MeetingInspector
							meeting={active}
							inSheet={false}
							tagById={tagById}
							seriesColorById={seriesColorById}
							people={people}
							peopleById={peopleById}
							busyAction={busyAction}
							onUpdateMeetingDetails={onUpdateMeetingDetails}
							onPutMeetingDoc={onPutMeetingDoc}
							onFetchContextMarkdown={onFetchContextMarkdown}
							onResumeMeeting={onResumeMeeting}
							onOpenMeeting={onOpenMeeting}
							onOpenPerson={onOpenPerson}
							onRequestCreate={handleRequestCreate}
							onRequestEdit={handleRequestEdit}
							onRequestDelete={handleRequestDelete}
							notify={notify}
						/>
					</LayerCard>
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col">{calendarCard}</div>
			)}

			<Sheet
				open={viewMode === 'week' && weekSheetOpen && Boolean(active)}
				onOpenChange={setWeekSheetOpen}
			>
				<SheetContent
					side="right"
					className="flex w-full max-w-xl flex-col overflow-hidden p-basalt-card sm:max-w-xl"
				>
					<SheetHeader className="sr-only">
						<SheetTitle>{active?.title ?? t('日程详情', 'Meeting Details')}</SheetTitle>
						<SheetDescription>
							{t(
								'查看或编辑日程时间、参会意向、参会人与背景资料',
								'Inspect and edit schedule details',
							)}
						</SheetDescription>
					</SheetHeader>
					<MeetingInspector
						meeting={active}
						inSheet={true}
						tagById={tagById}
						seriesColorById={seriesColorById}
						people={people}
						peopleById={peopleById}
						busyAction={busyAction}
						onUpdateMeetingDetails={onUpdateMeetingDetails}
						onPutMeetingDoc={onPutMeetingDoc}
						onFetchContextMarkdown={onFetchContextMarkdown}
						onResumeMeeting={onResumeMeeting}
						onOpenMeeting={onOpenMeeting}
						onOpenPerson={onOpenPerson}
						onRequestCreate={handleRequestCreate}
						onRequestEdit={handleRequestEdit}
						onRequestDelete={handleRequestDelete}
						notify={notify}
					/>
				</SheetContent>
			</Sheet>

			<ScheduleMeetingDialog
				open={dialogMode !== null}
				mode={dialogMode ?? 'create'}
				meeting={dialogMode === 'edit' ? active : null}
				initialSlot={dialogMode === 'create' ? dialogInitialSlot : null}
				defaultAnchorDate={anchorDate}
				onOpenChange={handleDialogOpenChange}
				tags={tags}
				series={series}
				people={people}
				onCreateSeries={onCreateSeries}
				onCreate={handleCreateSchedule}
				onUpdate={handleUpdateSchedule}
			/>

			<ConfirmDialog
				open={Boolean(deleteTarget)}
				onOpenChange={(open) => {
					if (!open) setDeleteTarget(null)
				}}
				title={t('删除待开日程', 'Delete Scheduled Meeting')}
				description={
					deleteTarget
						? t(
								`确认删除「${deleteTarget.title}」？其已准备的议程与背景资料也将移除。`,
								`Delete "${deleteTarget.title}" and its prepared agenda/context?`,
							)
						: ''
				}
				variant="destructive"
				confirmLabel={t('确认删除', 'Delete')}
				cancelLabel={t('取消', 'Cancel')}
				loading={deleting}
				onConfirm={() => void handleDeleteConfirm()}
			/>
		</div>
	)
}

const ScheduleMeetingDialog = memo(function ScheduleMeetingDialog({
	open,
	mode,
	meeting,
	initialSlot,
	defaultAnchorDate,
	onOpenChange,
	tags,
	series,
	people = [],
	onCreateSeries,
	onCreate,
	onUpdate,
}: {
	open: boolean
	mode: 'create' | 'edit'
	meeting: MeetingSummary | null
	initialSlot: { start: string; end: string } | null
	defaultAnchorDate: Date
	onOpenChange: (open: boolean) => void
	tags: readonly WorkspaceTag[]
	series: readonly MeetingSeries[]
	people?: readonly PersonProfile[]
	onCreateSeries: (
		input: string | { name: string; color?: TagColor; description?: string },
	) => Promise<MeetingSeries>
	onCreate: (input: CreateScheduledMeetingInput) => Promise<void>
	onUpdate: (meetingId: string, patch: UpdateMeetingDetailsPatch) => Promise<void>
}) {
	const { locale, t } = useI18n()
	const [title, setTitle] = useState('')
	const [scene, setScene] = useState<MeetingScene>('周会')
	const [recMode, setRecMode] = useState<RecordingMode>('dual')
	const [attendance, setAttendance] = useState<MeetingAttendance>('attending')
	const [seriesId, setSeriesId] = useState<string | null>(null)
	const [tagIds, setTagIds] = useState<string[]>([])
	const [startLocal, setStartLocal] = useState('')
	const [endLocal, setEndLocal] = useState('')
	const [agenda, setAgenda] = useState('')
	const [description, setDescription] = useState('')
	const [attendeesDraft, setAttendeesDraft] = useState<AttendeeDraftRow[]>([])
	const [translationEnabled, setTranslationEnabled] = useState(false)
	const [submitting, setSubmitting] = useState(false)

	useEffect(() => {
		if (!open) return
		if (mode === 'edit' && meeting) {
			setTitle(meeting.title)
			setScene(meeting.scene)
			setRecMode(meeting.mode)
			setAttendance(meeting.attendance ?? 'attending')
			setSeriesId(meeting.seriesId ?? null)
			setTagIds(meeting.tagIds)
			setStartLocal(toDateTimeLocalValue(meeting.scheduledStartAt))
			setEndLocal(toDateTimeLocalValue(meeting.scheduledEndAt))
			setAgenda(meeting.agenda)
			setDescription(meeting.description)
			setAttendeesDraft(toAttendeeDrafts(meeting.attendees))
			setTranslationEnabled(meeting.translation.enabled)
			return
		}
		const baseHour = Math.min(22, Math.max(9, new Date().getHours() + 1))
		setTitle('')
		setScene('周会')
		setRecMode('dual')
		setAttendance('attending')
		setSeriesId(null)
		setTagIds([])
		setStartLocal(initialSlot?.start ?? formatSlotDateTimeLocal(defaultAnchorDate, baseHour, 0))
		setEndLocal(
			initialSlot?.end ?? formatSlotDateTimeLocal(defaultAnchorDate, Math.min(23, baseHour + 1), 0),
		)
		setAgenda('')
		setDescription('')
		setAttendeesDraft([])
		setTranslationEnabled(false)
	}, [open, mode, meeting, initialSlot, defaultAnchorDate])

	const attendanceOptions = useMemo(
		() => [
			{ value: 'attending', label: locale === 'en' ? 'Attending' : '参加' },
			{ value: 'tentative', label: locale === 'en' ? 'Tentative' : '待定' },
			{ value: 'declined', label: locale === 'en' ? 'Skip' : '不参加' },
		],
		[locale],
	)

	const captureModeOptions = useMemo(
		() => [
			{ value: 'dual', label: locale === 'en' ? 'Dual' : '双轨' },
			{ value: 'mic', label: locale === 'en' ? 'Mic' : '纯麦' },
			{ value: 'remote', label: locale === 'en' ? 'Spk' : '扬声器' },
		],
		[locale],
	)

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (submitting) return
		const scheduledStartAt = fromDateTimeLocalValue(startLocal)
		const scheduledEndAt = fromDateTimeLocalValue(endLocal)
		if (scheduledStartAt && scheduledEndAt && scheduledEndAt < scheduledStartAt) {
			toast.danger(t('结束时间不能早于开始时间', 'End time cannot be earlier than start time'))
			return
		}
		setSubmitting(true)
		try {
			const cleanAttendees = serializeAttendeeDrafts(attendeesDraft)
			if (mode === 'edit' && meeting) {
				await onUpdate(meeting.id, {
					title: title.trim() || meeting.title,
					scene,
					mode: recMode,
					attendance,
					seriesId: seriesId ?? null,
					tagIds,
					scheduledStartAt: scheduledStartAt ?? null,
					scheduledEndAt: scheduledEndAt ?? null,
					agenda,
					description,
					attendees: cleanAttendees,
				})
			} else {
				await onCreate({
					title: title.trim() || t('未命名日程', 'Untitled Meeting'),
					scene,
					mode: recMode,
					attendance,
					seriesId: seriesId ?? undefined,
					tagIds,
					scheduledStartAt,
					scheduledEndAt,
					agenda,
					description,
					attendees: cleanAttendees,
					translationEnabled,
				})
			}
			onOpenChange(false)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('保存日程失败', 'Failed to save schedule'),
			)
		} finally {
			setSubmitting(false)
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				size="xl"
				closeLabel={t('关闭', 'Close')}
				data-testid="schedule-meeting-dialog"
				className="max-h-[88vh] overflow-y-auto"
			>
				<form onSubmit={(e) => void handleSubmit(e)} className="space-y-basalt-layout">
					<DialogHeader>
						<DialogTitle>
							{mode === 'edit' ? t('编辑日程', 'Edit Schedule') : t('新建日程', 'New Schedule')}
						</DialogTitle>
						<DialogDescription>
							{t(
								'支持跨天排期、选择彩色会议系列、标记是否参加，并分别填写每位参会人的头像、姓名、职位与背景。',
								'Supports multi-day schedules, colored series, attendance intent, and structured attendees.',
							)}
						</DialogDescription>
					</DialogHeader>

					<div className="space-y-basalt-space-md">
						<Field label={t('会议主题', 'Meeting Title')} required>
							<Input
								aria-label={t('预约会议主题', 'Scheduled meeting title')}
								placeholder={t(
									'例如：Q2 产品路线图评审、1:1 沟通…',
									'e.g. Q2 Roadmap Review, 1:1 Sync…',
								)}
								value={title}
								onChange={(e) => setTitle(e.target.value)}
							/>
						</Field>

						<div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2">
							<Field label={t('开始时间', 'Start Time')}>
								<Input
									type="datetime-local"
									aria-label={t('开始时间', 'Start time')}
									value={startLocal}
									onChange={(e) => setStartLocal(e.target.value)}
								/>
							</Field>
							<Field label={t('结束时间（可跨天）', 'End Time (multi-day supported)')}>
								<Input
									type="datetime-local"
									aria-label={t('结束时间', 'End time')}
									value={endLocal}
									onChange={(e) => setEndLocal(e.target.value)}
								/>
							</Field>
						</div>

						<div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2">
							<Field label={t('参会意向', 'Attendance Intent')}>
								<SegmentControl
									aria-label={t('表单参会意向', 'Form attendance intent')}
									value={attendance}
									onValueChange={(v) => setAttendance(v as MeetingAttendance)}
									options={attendanceOptions}
								/>
							</Field>
							<Field label={t('场景模板', 'Scene')}>
								<Select value={scene} onValueChange={(v) => setScene(v as MeetingScene)}>
									<SelectTrigger aria-label={t('预约场景模板', 'Scheduled scene')}>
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
						</div>

						<div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2">
							<Field label={t('收音模式', 'Capture Mode')}>
								<SegmentControl
									aria-label={t('预约收音模式', 'Scheduled capture mode')}
									value={recMode}
									onValueChange={(v) => setRecMode(v as RecordingMode)}
									options={captureModeOptions}
								/>
							</Field>
							<Field label={t('会议系列（按系列配色）', 'Meeting Series (Color-Coded)')}>
								<SeriesPicker
									series={series}
									value={seriesId}
									onChange={setSeriesId}
									onCreateSeries={onCreateSeries}
								/>
							</Field>
						</div>

						{tags.length > 0 ? (
							<Field label={t('标签', 'Tags')}>
								<TagPicker tags={tags} selectedIds={tagIds} onChange={setTagIds} />
							</Field>
						) : null}

						<Field label={t('会议说明', 'Description')}>
							<Input
								aria-label={t('会议说明', 'Meeting description')}
								placeholder={t('简短背景或会议目的（可选）', 'Short context or goal (optional)')}
								value={description}
								onChange={(e) => setDescription(e.target.value)}
							/>
						</Field>

						<Field label={t('会前议程', 'Agenda')}>
							<Textarea
								rows={3}
								aria-label={t('预约会议议程', 'Scheduled agenda')}
								placeholder={t(
									'列出核心讨论项、待决策问题…',
									'Key discussion items and decisions…',
								)}
								value={agenda}
								onChange={(e) => setAgenda(e.target.value)}
							/>
						</Field>

						<SectionRule
							title={t('参会人明细', 'Structured Attendees')}
							hint={t(
								'头像、姓名、职位、背景分字段记录；开录时姓名自动注入热词',
								'Separate avatar, name, title, and background fields; names auto-seed STT hotwords',
							)}
						>
							<StructuredAttendeesEditor
								rows={attendeesDraft}
								people={people}
								onChange={setAttendeesDraft}
							/>
						</SectionRule>

						{mode === 'create' ? (
							<div className="flex items-center justify-between gap-basalt-space-md rounded-basalt-md border border-basalt-border/75 px-basalt-space-md py-basalt-space-sm">
								<div className="space-y-0.5">
									<Text size="sm" bold>
										{t('开录时自动开启实时文本翻译', 'Enable text translation on start')}
									</Text>
									<Text size="xs" tone="muted">
										{t('跨语言会议推荐开启', 'Recommended for multilingual sessions')}
									</Text>
								</div>
								<Switch
									aria-label={t('默认开启翻译', 'Enable translation')}
									checked={translationEnabled}
									onCheckedChange={setTranslationEnabled}
								/>
							</div>
						) : null}
					</div>

					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="outline">
								{t('取消', 'Cancel')}
							</Button>
						</DialogClose>
						<Button type="submit" loading={submitting} data-testid="schedule-dialog-submit-btn">
							{mode === 'edit' ? t('保存修改', 'Save Changes') : t('创建日程', 'Create Schedule')}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
})
