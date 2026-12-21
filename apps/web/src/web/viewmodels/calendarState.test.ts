import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MeetingSummary, TagColor } from '../../shared/types.ts'
import {
	addLocalDays,
	computeCalendarHours,
	DEFAULT_VISIBLE_END_HOUR,
	DEFAULT_VISIBLE_START_HOUR,
	formatCalendarRangeLabel,
	formatClockTime,
	formatSlotDateTimeLocal,
	fromDateTimeLocalValue,
	getAttendanceLabel,
	getAttendeeInitials,
	getCalendarDays,
	getCalendarEventBox,
	getNowIndicatorState,
	getNowMinutes,
	getVisibleCalendarEvents,
	layoutCalendarMeetings,
	msUntilNextLocalMidnight,
	msUntilNextMinute,
	resolveSeriesColor,
	shiftCalendarAnchor,
	startOfLocalWeek,
	toDateTimeLocalValue,
	toLocalDateKey,
} from './calendarState.ts'

function makeMeeting(overrides: Partial<MeetingSummary>): MeetingSummary {
	return {
		id: overrides.id ?? 'mtg-1',
		title: overrides.title ?? 'Meeting',
		scene: '周会',
		status: 'pre',
		mode: 'dual',
		languages: '中文',
		dirName: 'mtg-1',
		tagIds: [],
		agenda: '',
		description: '',
		durationSec: 0,
		artifactCount: 0,
		snippet: '',
		overview: '',
		decisions: [],
		translation: { enabled: false, targetLang: 'zh', scope: 'auto' },
		createdAt: '2026-12-18T00:00:00.000Z',
		updatedAt: '2026-12-18T00:00:00.000Z',
		...overrides,
	}
}

function localIso(y: number, m: number, d: number, h: number, min = 0): string {
	return new Date(y, m - 1, d, h, min, 0, 0).toISOString()
}

describe('calendarState pure ViewModel helpers', () => {
	it('computes local day/week ranges, shifts anchors, and formats localized headers & clocks', () => {
		const fri = new Date(2026, 11, 18, 15, 30) // Fri Dec 18, 2026
		assert.equal(toLocalDateKey(fri), '2026-12-18')

		const monday = startOfLocalWeek(fri)
		assert.equal(toLocalDateKey(monday), '2026-12-14')
		assert.equal(monday.getDay(), 1)

		const daySlice = getCalendarDays(fri, 'day')
		assert.equal(daySlice.length, 1)
		assert.equal(toLocalDateKey(daySlice[0] as Date), '2026-12-18')

		const weekSlice = getCalendarDays(fri, 'week')
		assert.equal(weekSlice.length, 7)
		assert.equal(toLocalDateKey(weekSlice[0] as Date), '2026-12-14')
		assert.equal(toLocalDateKey(weekSlice[6] as Date), '2026-12-20')

		assert.equal(toLocalDateKey(shiftCalendarAnchor(fri, 'day', 1)), '2026-12-19')
		assert.equal(toLocalDateKey(shiftCalendarAnchor(fri, 'day', -1)), '2026-12-17')
		assert.equal(toLocalDateKey(shiftCalendarAnchor(fri, 'week', 1)), '2026-12-25')

		assert.match(formatCalendarRangeLabel(daySlice, 'day', 'zh'), /2026年12月18日/)
		assert.match(formatCalendarRangeLabel(daySlice, 'day', 'en'), /Dec 18, 2026/)
		assert.match(formatCalendarRangeLabel(weekSlice, 'week', 'zh'), /12月14日 – 20日/)
		assert.match(formatCalendarRangeLabel(weekSlice, 'week', 'en'), /Dec 14 – 20, 2026/)
		assert.equal(formatCalendarRangeLabel([], 'day', 'zh'), '')

		const crossMonth = getCalendarDays(new Date(2026, 10, 30), 'week') // Nov 30 - Dec 6
		assert.match(formatCalendarRangeLabel(crossMonth, 'week', 'zh'), /11月30日 – 12月6日/)
		assert.match(formatCalendarRangeLabel(crossMonth, 'week', 'en'), /Nov 30 – Dec 6, 2026/)

		const crossYear = getCalendarDays(new Date(2026, 11, 31), 'week') // Dec 28, 2026 - Jan 3, 2027
		assert.match(formatCalendarRangeLabel(crossYear, 'week', 'zh'), /2026年12月28日 – 2027年1月3日/)
		assert.match(formatCalendarRangeLabel(crossYear, 'week', 'en'), /Dec 28, 2026 – Jan 3, 2027/)

		assert.equal(formatClockTime(9 * 60 + 5), '09:05')
		assert.equal(formatClockTime(-5), '00:00')
		assert.equal(formatClockTime(25 * 60), '24:00')

		const localStr = formatSlotDateTimeLocal(fri, 14, 5)
		assert.equal(localStr, '2026-12-18T14:05')
		const roundTripped = fromDateTimeLocalValue(localStr)
		assert.ok(roundTripped)
		assert.equal(toDateTimeLocalValue(roundTripped), localStr)
		assert.equal(toDateTimeLocalValue('invalid'), '')
		assert.equal(toDateTimeLocalValue(undefined), '')
		assert.equal(fromDateTimeLocalValue('   '), undefined)
		assert.equal(fromDateTimeLocalValue('not-a-date'), undefined)

		assert.equal(getAttendeeInitials('Scott Wei'), 'SW')
		assert.equal(getAttendeeInitials('Tracy Chen (PM)'), 'TC')
		assert.equal(getAttendeeInitials('张小明'), '小明')
		assert.equal(getAttendeeInitials('李'), '李')
		assert.equal(getAttendeeInitials('Alice'), 'AL')
		assert.equal(getAttendeeInitials(''), '?')

		assert.equal(getAttendanceLabel('attending', 'zh'), '参加')
		assert.equal(getAttendanceLabel('tentative', 'zh'), '待定')
		assert.equal(getAttendanceLabel('declined', 'zh'), '不参加')
		assert.equal(getAttendanceLabel('attending', 'en'), 'Attending')
		assert.equal(getAttendanceLabel('tentative', 'en'), 'Tentative')
		assert.equal(getAttendanceLabel('declined', 'en'), 'Not Attending')
	})

	it('packs overlapping events into non-overlapping columns, expands free columns, and handles multi-day & hour bounds', () => {
		const anchor = new Date(2026, 11, 18, 10, 0) // Fri Dec 18
		const seriesColors = new Map<string, TagColor>([
			['ser-1', 'rose'],
			['ser-2', 'teal'],
		])

		const meetings: MeetingSummary[] = [
			// Back-to-back non-overlapping events: each must get full width (totalCols = 1)
			makeMeeting({
				id: 'm-early',
				title: 'Early Standup',
				seriesId: 'ser-1',
				scheduledStartAt: localIso(2026, 12, 18, 6, 30),
				scheduledEndAt: localIso(2026, 12, 18, 7, 0),
				attendance: 'attending',
			}),
			makeMeeting({
				id: 'm-solo',
				title: 'SOX Weekly',
				seriesId: 'ser-1',
				scheduledStartAt: localIso(2026, 12, 18, 11, 5),
				scheduledEndAt: localIso(2026, 12, 18, 11, 30),
			}),
			// Overlapping cluster: A (13:35-14:30), B (14:05-15:00), C (14:40-15:30)
			// A & B overlap -> 2 columns; C starts at 14:40 after A ends -> reuses col 0 cleanly!
			makeMeeting({
				id: 'm-aprd',
				title: 'APRD AI Native',
				seriesColor: 'violet',
				scheduledStartAt: localIso(2026, 12, 18, 13, 35),
				scheduledEndAt: localIso(2026, 12, 18, 14, 30),
				attendance: 'tentative',
			}),
			makeMeeting({
				id: 'm-fireside',
				title: 'Fireside Chat',
				seriesId: 'ser-2',
				scheduledStartAt: localIso(2026, 12, 18, 14, 5),
				scheduledEndAt: localIso(2026, 12, 18, 15, 0),
				attendance: 'attending',
			}),
			makeMeeting({
				id: 'm-late-overlap',
				title: 'Late Sync',
				scheduledStartAt: localIso(2026, 12, 18, 14, 40),
				scheduledEndAt: localIso(2026, 12, 18, 15, 30),
				attendance: 'declined',
			}),
			// Multi-day meeting spanning Fri 21:00 -> Sat 02:00 (expands endHour to 24 and appears on both days in week mode)
			makeMeeting({
				id: 'm-multiday',
				title: 'Global Launch War Room',
				scheduledStartAt: localIso(2026, 12, 18, 21, 0),
				scheduledEndAt: localIso(2026, 12, 19, 2, 0),
			}),
			// Meeting with missing end time (defaults to 45m)
			makeMeeting({
				id: 'm-no-end',
				title: 'Quick Check-in',
				scheduledStartAt: localIso(2026, 12, 17, 10, 0),
			}),
			// Unscheduled pre meeting & invalid date pre meeting
			makeMeeting({
				id: 'm-unsched',
				title: 'Backlog Prep',
				createdAt: '2026-12-18T02:00:00.000Z',
			}),
			makeMeeting({
				id: 'm-bad-date',
				title: 'Bad Date Prep',
				scheduledStartAt: 'not-a-date',
				createdAt: '2026-12-18T01:00:00.000Z',
			}),
		]

		const todayKey = toLocalDateKey(anchor)
		const weekLayout = layoutCalendarMeetings({
			meetings,
			anchorDate: anchor,
			mode: 'week',
			locale: 'zh',
			todayKey,
			seriesColorById: seriesColors,
		})

		assert.equal(weekLayout.days.length, 7)
		assert.equal(weekLayout.startHour, 0) // Sat slice starts at 00:00!
		assert.equal(weekLayout.endHour, 24) // Fri multiday ends at 24:00!
		assert.equal(weekLayout.unscheduled.length, 2)
		assert.equal(weekLayout.unscheduled[0]?.id, 'm-unsched')

		const friEvents = weekLayout.eventsByDay['2026-12-18'] ?? []
		const byId = new Map(friEvents.map((e) => [e.meeting.id, e]))

		// Solo event gets full width
		assert.equal(byId.get('m-solo')?.totalCols, 1)
		assert.equal(byId.get('m-solo')?.seriesColor, 'rose')

		// Overlapping events NEVER occupy the same column during overlapping intervals
		const aprd = byId.get('m-aprd')
		const fireside = byId.get('m-fireside')
		const lateOv = byId.get('m-late-overlap')
		assert.ok(aprd && fireside && lateOv)
		assert.equal(aprd.totalCols, 2)
		assert.equal(fireside.totalCols, 2)
		assert.notEqual(aprd.col, fireside.col)
		assert.equal(lateOv.col, aprd.col) // Reuses freed col 0!
		assert.equal(aprd.seriesColor, 'violet')
		assert.equal(aprd.attendance, 'tentative')
		assert.equal(aprd.startLabel, '13:35')
		assert.equal(aprd.timeRange, '13:35–14:30')
		assert.equal(aprd.attendeeCount, 0)
		assert.equal(fireside.seriesColor, 'teal')
		assert.equal(lateOv.attendance, 'declined')

		// Multi-day slicing across Fri & Sat
		const friMulti = byId.get('m-multiday')
		assert.equal(friMulti?.continuesBefore, false)
		assert.equal(friMulti?.continuesAfter, true)
		assert.equal(friMulti?.endMin, 1440)

		const satEvents = weekLayout.eventsByDay['2026-12-19'] ?? []
		const satMulti = satEvents.find((e) => e.meeting.id === 'm-multiday')
		assert.equal(satMulti?.continuesBefore, true)
		assert.equal(satMulti?.continuesAfter, false)
		assert.equal(satMulti?.startMin, 0)
		assert.equal(satMulti?.endMin, 120)

		// Default working-hours window when no events fall outside 8..20
		const emptyDayLayout = layoutCalendarMeetings({
			meetings: [],
			anchorDate: addLocalDays(anchor, 3),
			mode: 'day',
			locale: 'en',
			todayKey,
		})
		assert.equal(emptyDayLayout.startHour, DEFAULT_VISIBLE_START_HOUR)
		assert.equal(emptyDayLayout.endHour, DEFAULT_VISIBLE_END_HOUR)
		assert.equal(emptyDayLayout.totalVisibleScheduled, 0)

		// Verify colSpan expansion when 3 columns exist in a cluster and one event has open neighbor
		const spanMeetings: MeetingSummary[] = [
			makeMeeting({
				id: 's1',
				scheduledStartAt: localIso(2026, 12, 18, 10, 0),
				scheduledEndAt: localIso(2026, 12, 18, 12, 0),
			}),
			makeMeeting({
				id: 's2',
				scheduledStartAt: localIso(2026, 12, 18, 10, 0),
				scheduledEndAt: localIso(2026, 12, 18, 11, 0),
			}),
			makeMeeting({
				id: 's3',
				scheduledStartAt: localIso(2026, 12, 18, 10, 0),
				scheduledEndAt: localIso(2026, 12, 18, 11, 0),
			}),
			// Starts at 11:00: overlaps s1 (col 0), free across col 1 AND col 2 -> colSpan = 2!
			makeMeeting({
				id: 's4',
				scheduledStartAt: localIso(2026, 12, 18, 11, 0),
				scheduledEndAt: localIso(2026, 12, 18, 12, 0),
			}),
		]
		const spanLayout = layoutCalendarMeetings({
			meetings: spanMeetings,
			anchorDate: anchor,
			mode: 'day',
			locale: 'zh',
			todayKey,
		})
		const s4 = (spanLayout.eventsByDay['2026-12-18'] ?? []).find((e) => e.meeting.id === 's4')
		assert.equal(s4?.totalCols, 3)
		assert.equal(s4?.col, 1)
		assert.equal(s4?.colSpan, 2)
	})

	it('computes decoupled clock metrics, event boxes, series lookup, hours, and flattened events', () => {
		const sample = new Date(2026, 11, 18, 9, 15, 20, 250)
		assert.equal(getNowMinutes(sample), 9 * 60 + 15)
		assert.equal(msUntilNextMinute(sample), 39_750)
		assert.equal(msUntilNextMinute(new Date(2026, 11, 18, 9, 15, 59, 990)), 50)
		assert.equal(msUntilNextLocalMidnight(new Date(2026, 11, 18, 23, 59, 59, 800)), 1000)
		assert.equal(msUntilNextLocalMidnight(new Date(2026, 11, 18, 23, 0, 0, 0)), 60 * 60 * 1000)

		assert.deepEqual(getNowIndicatorState(9 * 60 + 30, 8, 20, 64), {
			topPx: 96,
			visible: true,
		})
		assert.equal(getNowIndicatorState(7 * 60 + 59, 8, 20, 64).visible, false)
		assert.equal(getNowIndicatorState(20 * 60 + 1, 8, 20, 64).visible, false)

		const seriesColors = new Map<string, TagColor>([['ser-a', 'amber']])
		assert.equal(
			resolveSeriesColor({ seriesColor: 'teal', seriesId: 'ser-a' }, seriesColors),
			'teal',
		)
		assert.equal(resolveSeriesColor({ seriesId: 'ser-a' }, seriesColors), 'amber')
		assert.equal(resolveSeriesColor({ seriesId: 'missing' }, seriesColors), 'neutral')
		assert.equal(resolveSeriesColor({}, undefined), 'neutral')

		assert.deepEqual(computeCalendarHours(8, 11), [8, 9, 10])
		assert.deepEqual(computeCalendarHours(10, 10), [10])

		assert.deepEqual(
			getCalendarEventBox(
				{ startMin: 9 * 60, visualEndMin: 10 * 60 + 30, col: 1, colSpan: 2, totalCols: 4 },
				8,
				64,
			),
			{
				topPx: 65,
				heightPx: 94,
				leftPct: 25,
				widthPct: 50,
				isCompact: false,
				isTall: true,
			},
		)
		assert.deepEqual(
			getCalendarEventBox(
				{ startMin: 9 * 60, visualEndMin: 9 * 60 + 25, col: 0, colSpan: 1, totalCols: 1 },
				8,
				64,
			),
			{
				topPx: 65,
				heightPx: 26,
				leftPct: 0,
				widthPct: 100,
				isCompact: true,
				isTall: false,
			},
		)

		const layout = layoutCalendarMeetings({
			meetings: [
				makeMeeting({
					id: 'm1',
					scheduledStartAt: localIso(2026, 12, 18, 10, 0),
					scheduledEndAt: localIso(2026, 12, 18, 11, 0),
					attendees: [{ name: 'Alice' }, { name: 'Bob' }],
				}),
				makeMeeting({
					id: 'm2',
					scheduledStartAt: localIso(2026, 12, 19, 11, 0),
					scheduledEndAt: localIso(2026, 12, 19, 11, 30),
				}),
			],
			anchorDate: sample,
			mode: 'week',
			locale: 'en',
		})
		const flat = getVisibleCalendarEvents(layout)
		assert.deepEqual(
			flat.map((e) => e.meeting.id),
			['m1', 'm2'],
		)
		assert.equal(flat[0]?.attendeeCount, 2)
		assert.equal(flat[0]?.timeRange, '10:00–11:00')
		assert.equal(flat[1]?.startLabel, '11:00')
	})
})
