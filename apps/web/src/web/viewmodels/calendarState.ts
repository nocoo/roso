import type { MeetingAttendance, MeetingSummary, TagColor, UiLocale } from '../../shared/types.ts'

export type CalendarViewMode = 'day' | 'week'

export const WORK_HOURS_START = 9
export const WORK_HOURS_END = 19
export const DEFAULT_VISIBLE_START_HOUR = 8
export const DEFAULT_VISIBLE_END_HOUR = 20
export const DEFAULT_EVENT_DURATION_MIN = 45
export const MIN_EVENT_BLOCK_MIN = 25

export interface CalendarDayHeader {
	dateKey: string
	date: Date
	weekday: string
	dayNum: number
	monthShort: string
	isToday: boolean
	isWeekend: boolean
}

export interface CalendarPlacedEvent {
	meeting: MeetingSummary
	dayKey: string
	startMin: number
	endMin: number
	visualEndMin: number
	col: number
	colSpan: number
	totalCols: number
	continuesBefore: boolean
	continuesAfter: boolean
	seriesColor: TagColor | 'neutral'
	attendance: MeetingAttendance
}

export interface CalendarLayoutResult {
	days: CalendarDayHeader[]
	eventsByDay: Record<string, CalendarPlacedEvent[]>
	unscheduled: MeetingSummary[]
	startHour: number
	endHour: number
	totalVisibleScheduled: number
}

function pad2(n: number): string {
	return String(n).padStart(2, '0')
}

export function startOfLocalDay(date: Date): Date {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
}

export function addLocalDays(date: Date, delta: number): Date {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta, 0, 0, 0, 0)
}

export function toLocalDateKey(date: Date): string {
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function startOfLocalWeek(date: Date): Date {
	const dayStart = startOfLocalDay(date)
	const offsetFromMonday = (dayStart.getDay() + 6) % 7
	return addLocalDays(dayStart, -offsetFromMonday)
}

export function getCalendarDays(anchorDate: Date, mode: CalendarViewMode): Date[] {
	if (mode === 'day') {
		return [startOfLocalDay(anchorDate)]
	}
	const monday = startOfLocalWeek(anchorDate)
	return Array.from({ length: 7 }, (_, i) => addLocalDays(monday, i))
}

export function shiftCalendarAnchor(
	anchorDate: Date,
	mode: CalendarViewMode,
	direction: -1 | 1,
): Date {
	return addLocalDays(startOfLocalDay(anchorDate), direction * (mode === 'week' ? 7 : 1))
}

export function formatClockTime(minutesFromMidnight: number): string {
	const clamped = Math.max(0, Math.min(24 * 60, Math.round(minutesFromMidnight)))
	const h = Math.floor(clamped / 60)
	const m = clamped % 60
	return `${pad2(h)}:${pad2(m)}`
}

export function formatCalendarDayHeader(
	day: Date,
	todayKey: string,
	locale: UiLocale,
): CalendarDayHeader {
	const dateKey = toLocalDateKey(day)
	const dayOfWeek = day.getDay()
	const zhWeekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
	const enWeekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
	const enMonths = [
		'Jan',
		'Feb',
		'Mar',
		'Apr',
		'May',
		'Jun',
		'Jul',
		'Aug',
		'Sep',
		'Oct',
		'Nov',
		'Dec',
	]
	return {
		dateKey,
		date: day,
		weekday: locale === 'en' ? (enWeekdays[dayOfWeek] ?? '') : (zhWeekdays[dayOfWeek] ?? ''),
		dayNum: day.getDate(),
		monthShort: locale === 'en' ? (enMonths[day.getMonth()] ?? '') : `${day.getMonth() + 1}月`,
		isToday: dateKey === todayKey,
		isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
	}
}

export function formatCalendarRangeLabel(
	days: readonly Date[],
	mode: CalendarViewMode,
	locale: UiLocale,
): string {
	const first = days[0]
	if (!first) return ''
	if (mode === 'day' || days.length === 1) {
		const header = formatCalendarDayHeader(first, '', locale)
		return locale === 'en'
			? `${header.weekday}, ${header.monthShort} ${header.dayNum}, ${first.getFullYear()}`
			: `${first.getFullYear()}年${first.getMonth() + 1}月${first.getDate()}日 ${header.weekday}`
	}
	const last = days[days.length - 1] ?? first
	if (locale === 'en') {
		const fH = formatCalendarDayHeader(first, '', locale)
		const lH = formatCalendarDayHeader(last, '', locale)
		if (first.getFullYear() !== last.getFullYear()) {
			return `${fH.monthShort} ${fH.dayNum}, ${first.getFullYear()} – ${lH.monthShort} ${lH.dayNum}, ${last.getFullYear()}`
		}
		if (first.getMonth() === last.getMonth()) {
			return `${fH.monthShort} ${fH.dayNum} – ${lH.dayNum}, ${first.getFullYear()}`
		}
		return `${fH.monthShort} ${fH.dayNum} – ${lH.monthShort} ${lH.dayNum}, ${first.getFullYear()}`
	}
	if (first.getFullYear() !== last.getFullYear()) {
		return `${first.getFullYear()}年${first.getMonth() + 1}月${first.getDate()}日 – ${last.getFullYear()}年${last.getMonth() + 1}月${last.getDate()}日`
	}
	if (first.getMonth() === last.getMonth()) {
		return `${first.getFullYear()}年${first.getMonth() + 1}月${first.getDate()}日 – ${last.getDate()}日`
	}
	return `${first.getFullYear()}年${first.getMonth() + 1}月${first.getDate()}日 – ${last.getMonth() + 1}月${last.getDate()}日`
}

export function toDateTimeLocalValue(iso: string | undefined): string {
	if (!iso) return ''
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function fromDateTimeLocalValue(raw: string): string | undefined {
	const trimmed = raw.trim()
	if (!trimmed) return undefined
	const d = new Date(trimmed)
	if (Number.isNaN(d.getTime())) return undefined
	return d.toISOString()
}

export function formatSlotDateTimeLocal(day: Date, hour: number, minute = 0): string {
	const d = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0)
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function getAttendeeInitials(name: string): string {
	const clean = name.replace(/\([^)]*\)/g, '').trim()
	if (!clean) return '?'
	if (/[\u4e00-\u9fff]/.test(clean)) {
		const chars = Array.from(clean.replace(/\s+/g, ''))
		return chars.length >= 2 ? chars.slice(-2).join('') : (chars[0] ?? '?')
	}
	const parts = clean.split(/\s+/).filter(Boolean)
	if (parts.length >= 2) {
		return `${parts[0]?.[0] ?? ''}${parts[parts.length - 1]?.[0] ?? ''}`.toUpperCase()
	}
	return clean.slice(0, 2).toUpperCase()
}

export function getAttendanceLabel(attendance: MeetingAttendance, locale: UiLocale): string {
	if (attendance === 'tentative') return locale === 'en' ? 'Tentative' : '待定'
	if (attendance === 'declined') return locale === 'en' ? 'Not Attending' : '不参加'
	return locale === 'en' ? 'Attending' : '参加'
}

interface RawDaySlice {
	meeting: MeetingSummary
	dayKey: string
	startMin: number
	endMin: number
	visualEndMin: number
	continuesBefore: boolean
	continuesAfter: boolean
	seriesColor: TagColor | 'neutral'
	attendance: MeetingAttendance
}

function packDaySlices(slices: readonly RawDaySlice[]): CalendarPlacedEvent[] {
	if (slices.length === 0) return []
	const sorted = [...slices].sort((a, b) => {
		if (a.startMin !== b.startMin) return a.startMin - b.startMin
		const durA = a.visualEndMin - a.startMin
		const durB = b.visualEndMin - b.startMin
		if (durA !== durB) return durB - durA
		return a.meeting.id.localeCompare(b.meeting.id)
	})

	// Partition into connected overlap clusters so non-overlapping time bands stay full-width
	const clusters: RawDaySlice[][] = []
	let currentCluster: RawDaySlice[] = []
	let clusterMaxEnd = -1

	for (const ev of sorted) {
		if (currentCluster.length === 0) {
			currentCluster.push(ev)
			clusterMaxEnd = ev.visualEndMin
		} else if (ev.startMin < clusterMaxEnd) {
			currentCluster.push(ev)
			if (ev.visualEndMin > clusterMaxEnd) clusterMaxEnd = ev.visualEndMin
		} else {
			clusters.push(currentCluster)
			currentCluster = [ev]
			clusterMaxEnd = ev.visualEndMin
		}
	}
	if (currentCluster.length > 0) clusters.push(currentCluster)

	const placed: CalendarPlacedEvent[] = []

	for (const cluster of clusters) {
		const colEnds: number[] = []
		const assigned: Array<{ slice: RawDaySlice; col: number }> = []

		for (const ev of cluster) {
			let col = colEnds.findIndex((endMin) => endMin <= ev.startMin)
			if (col === -1) {
				col = colEnds.length
				colEnds.push(ev.visualEndMin)
			} else {
				colEnds[col] = ev.visualEndMin
			}
			assigned.push({ slice: ev, col })
		}

		const totalCols = Math.max(1, colEnds.length)

		for (const item of assigned) {
			let colSpan = 1
			for (let nextCol = item.col + 1; nextCol < totalCols; nextCol += 1) {
				const blocked = assigned.some(
					(other) =>
						other.col === nextCol &&
						other.slice.startMin < item.slice.visualEndMin &&
						other.slice.visualEndMin > item.slice.startMin,
				)
				if (blocked) break
				colSpan += 1
			}
			placed.push({
				...item.slice,
				col: item.col,
				colSpan,
				totalCols,
			})
		}
	}

	return placed
}

export function layoutCalendarMeetings(options: {
	meetings: readonly MeetingSummary[]
	anchorDate: Date
	mode: CalendarViewMode
	locale: UiLocale
	now?: Date
	seriesColorById?: ReadonlyMap<string, TagColor>
}): CalendarLayoutResult {
	const now = options.now ?? new Date()
	const todayKey = toLocalDateKey(now)
	const rawDays = getCalendarDays(options.anchorDate, options.mode)
	const days = rawDays.map((d) => formatCalendarDayHeader(d, todayKey, options.locale))

	const slicesByDay = new Map<string, RawDaySlice[]>()
	for (const d of days) slicesByDay.set(d.dateKey, [])

	const unscheduled: MeetingSummary[] = []
	let minStartMin = DEFAULT_VISIBLE_START_HOUR * 60
	let maxEndMin = DEFAULT_VISIBLE_END_HOUR * 60

	for (const meeting of options.meetings) {
		if (!meeting.scheduledStartAt) {
			if (meeting.status === 'pre') unscheduled.push(meeting)
			continue
		}
		const startDate = new Date(meeting.scheduledStartAt)
		if (Number.isNaN(startDate.getTime())) {
			if (meeting.status === 'pre') unscheduled.push(meeting)
			continue
		}
		let endDate = meeting.scheduledEndAt ? new Date(meeting.scheduledEndAt) : null
		if (!endDate || Number.isNaN(endDate.getTime()) || endDate.getTime() <= startDate.getTime()) {
			endDate = new Date(startDate.getTime() + DEFAULT_EVENT_DURATION_MIN * 60_000)
		}

		const resolvedSeriesColor: TagColor | 'neutral' =
			meeting.seriesColor ??
			(meeting.seriesId ? options.seriesColorById?.get(meeting.seriesId) : undefined) ??
			'neutral'
		const attendance: MeetingAttendance = meeting.attendance ?? 'attending'

		for (const dayHeader of days) {
			const dayStartMs = dayHeader.date.getTime()
			const dayEndMs = addLocalDays(dayHeader.date, 1).getTime()
			if (startDate.getTime() >= dayEndMs || endDate.getTime() <= dayStartMs) {
				continue
			}
			const clampedStartMs = Math.max(startDate.getTime(), dayStartMs)
			const clampedEndMs = Math.min(endDate.getTime(), dayEndMs)
			const startMin = (clampedStartMs - dayStartMs) / 60_000
			const endMin = Math.max(startMin + 1, (clampedEndMs - dayStartMs) / 60_000)
			const visualEndMin = Math.min(1440, Math.max(endMin, startMin + MIN_EVENT_BLOCK_MIN))

			if (startMin < minStartMin) minStartMin = startMin
			if (visualEndMin > maxEndMin) maxEndMin = visualEndMin

			slicesByDay.get(dayHeader.dateKey)?.push({
				meeting,
				dayKey: dayHeader.dateKey,
				startMin,
				endMin,
				visualEndMin,
				continuesBefore: startDate.getTime() < dayStartMs,
				continuesAfter: endDate.getTime() > dayEndMs,
				seriesColor: resolvedSeriesColor,
				attendance,
			})
		}
	}

	const eventsByDay: Record<string, CalendarPlacedEvent[]> = {}
	let totalVisibleScheduled = 0
	for (const d of days) {
		const packed = packDaySlices(slicesByDay.get(d.dateKey) ?? [])
		eventsByDay[d.dateKey] = packed
		totalVisibleScheduled += packed.length
	}

	const startHour = Math.max(0, Math.min(DEFAULT_VISIBLE_START_HOUR, Math.floor(minStartMin / 60)))
	const endHour = Math.min(24, Math.max(DEFAULT_VISIBLE_END_HOUR, Math.ceil(maxEndMin / 60)))

	unscheduled.sort((a, b) => b.createdAt.localeCompare(a.createdAt))

	return {
		days,
		eventsByDay,
		unscheduled,
		startHour,
		endHour,
		totalVisibleScheduled,
	}
}
