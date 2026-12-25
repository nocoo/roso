import {
	applyActionStatusTarget,
	isActionOpen,
	normalizeActionStatusTarget,
} from '../../shared/actionStatus.ts'
import { shouldTranslateText } from '../../shared/translationPolicy.ts'
import type {
	ActionStatusPatch,
	AiTelemetryEntry,
	AiTelemetryKind,
	AudioIntelHealth,
	AudioTrack,
	BatchActionStatusPatch,
	CloudSyncStatus,
	LiveTranscriptTail,
	LiveWsEvent,
	MeetingAttendance,
	MeetingAttendee,
	MeetingDetail,
	MeetingLiveTranslateState,
	MeetingScene,
	MeetingSeries,
	MeetingStatus,
	MeetingSummary,
	PersonProfile,
	PluginManifest,
	PluginRunRecord,
	PublicAppSettings,
	RecordingMode,
	SubsystemHealth,
	TagColor,
	TimelineNode,
	TranscriptTurn,
	TranslationSettings,
	TurnCalibrationStatus,
	TurnEmotion,
	TurnParalinguistics,
	UiLocale,
	UpdateMeetingLiveTranslateInput,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	WorkspaceEntity,
	WorkspaceTag,
} from '../../shared/types.ts'

export type AppViewTab =
	| 'upcoming'
	| 'live'
	| 'meetings'
	| 'review'
	| 'actions'
	| 'vault-ai'
	| 'people'
	| 'tags'
	| 'stats'
	| 'sync'
	| 'settings'

export type SettingsTab = 'general' | 'models' | 'audio' | 'integrations'

export interface IdleWarningState {
	meetingId: string
	idleSec: number
	autoEndInSec: number
	autoEndAtMs: number
}

export interface AutoEndPromptState {
	meetingId: string
	reason: string
	countdownSec: number
	autoEndAtMs: number
}

export interface MeetingSessionState {
	activeView: AppViewTab
	settingsTab: SettingsTab
	meetings: MeetingSummary[]
	activeMeetingId: string | null
	activeDetail: MeetingDetail | null
	interimByTrack: Partial<Record<'mic' | 'remote', TranscriptTurn>>
	recentCommittedTurnIds: string[]
	audioLevels: { mic: number; remote: number }
	aiStatus: {
		busy: boolean
		label: string
		countdown: number
		focusId?: string
		toolLabel?: string
	}
	idleWarning: IdleWarningState | null
	autoEndPrompt: AutoEndPromptState | null
	settings: PublicAppSettings | null
	plugins: Array<PluginManifest & { enabled: boolean }>
	pluginRuns: PluginRunRecord[]
	glossary: string[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	people: PersonProfile[]
	selectedTagId: string | null
	helperReachable: boolean
	helperPlaybackSupported: boolean
	audioIntelHealth: AudioIntelHealth | null
	daemonMemory: { rssBytes: number; heapUsedBytes: number } | null
	cloudSync: CloudSyncStatus | null
	telemetry: AiTelemetryEntry[]
	liveTranslateByMeeting: Record<string, MeetingLiveTranslateState>
	liveTranslateFlushSeq: number
	usageRevision: number
	lastUsageMeetingId: string | null
	docsRevision: number
	openActionsCount: number
	vaultAiThreads: VaultAiThreadSummary[]
	activeVaultAiThreadId: string | null
	activeVaultAiThread: VaultAiThreadDetail | null
}

export function createInitialSessionState(): MeetingSessionState {
	return {
		activeView: 'meetings',
		settingsTab: 'general',
		meetings: [],
		activeMeetingId: null,
		activeDetail: null,
		interimByTrack: {},
		recentCommittedTurnIds: [],
		audioLevels: { mic: 0, remote: 0 },
		aiStatus: {
			busy: false,
			label: '待命',
			countdown: 15,
		},
		idleWarning: null,
		autoEndPrompt: null,
		settings: null,
		plugins: [],
		pluginRuns: [],
		glossary: [],
		tags: [],
		series: [],
		people: [],
		selectedTagId: null,
		helperReachable: false,
		helperPlaybackSupported: false,
		audioIntelHealth: null,
		daemonMemory: null,
		cloudSync: null,
		telemetry: [],
		liveTranslateByMeeting: {},
		liveTranslateFlushSeq: 0,
		usageRevision: 0,
		lastUsageMeetingId: null,
		docsRevision: 0,
		openActionsCount: 0,
		vaultAiThreads: [],
		activeVaultAiThreadId: null,
		activeVaultAiThread: null,
	}
}

export function formatDurationClock(totalSec: number): string {
	const safe = Math.max(0, Math.floor(totalSec))
	const hrs = Math.floor(safe / 3600)
	const mins = Math.floor((safe % 3600) / 60)
	const secs = safe % 60
	if (hrs > 0) {
		return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
	}
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function filterMeetingsForView(
	meetings: readonly MeetingSummary[],
	options?: {
		query?: string
		tagId?: string | null
		seriesId?: string | null
		syncFilter?: 'all' | 'synced' | 'unsynced'
	},
): MeetingSummary[] {
	const q = options?.query?.trim().toLowerCase() ?? ''
	return meetings.filter((m) => {
		if (options?.tagId && !m.tagIds.includes(options.tagId)) return false
		if (options?.seriesId && m.seriesId !== options.seriesId) return false
		if (options?.syncFilter === 'synced' && m.syncStatus !== 'synced') return false
		if (options?.syncFilter === 'unsynced' && m.syncStatus === 'synced') return false
		if (!q) return true
		const attendeeNames = (m.attendees ?? [])
			.map((a) => `${a.name} ${a.title ?? ''} ${a.background ?? ''}`)
			.join(' ')
		const hay =
			`${m.title} ${m.scene} ${m.description} ${m.agenda} ${attendeeNames} ${m.seriesName ?? ''} ${m.sourceDeviceName ?? ''} ${m.snippet} ${m.overview} ${m.decisions.join(' ')}`.toLowerCase()
		return hay.includes(q)
	})
}

export const UP_NEXT_WINDOW_MS = 12 * 60 * 60 * 1000

/**
 * Filters `upcoming` (`status === 'pre'`) meetings down to unrecorded items
 * scheduled within [now - 12h, now + 12h] (falling back to `createdAt` when unscheduled).
 */
export function filterUpNextMeetings(
	meetings: readonly MeetingSummary[],
	nowMs: number = Date.now(),
): MeetingSummary[] {
	const minMs = nowMs - UP_NEXT_WINDOW_MS
	const maxMs = nowMs + UP_NEXT_WINDOW_MS
	return meetings.filter((m) => {
		if (m.status !== 'pre' || m.durationSec > 0 || (m.turnCount ?? 0) > 0) return false
		const rawTime = m.scheduledStartAt ?? m.createdAt
		if (!rawTime) return false
		const ts = Date.parse(rawTime)
		return Number.isFinite(ts) && ts >= minMs && ts <= maxMs
	})
}

export function partitionUpcomingMeetings(meetings: readonly MeetingSummary[]): {
	upcoming: MeetingSummary[]
	history: MeetingSummary[]
} {
	const upcoming: MeetingSummary[] = []
	const history: MeetingSummary[] = []
	for (const m of meetings) {
		if (m.status === 'pre') {
			upcoming.push(m)
		} else {
			history.push(m)
		}
	}
	upcoming.sort((a, b) => {
		const aKey = a.scheduledStartAt ?? '\uffff'
		const bKey = b.scheduledStartAt ?? '\uffff'
		if (aKey !== bKey) return aKey.localeCompare(bKey)
		if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt)
		return a.id.localeCompare(b.id)
	})
	return { upcoming, history }
}

export function formatScheduledWindow(startIso?: string, endIso?: string): string {
	if (!startIso) return ''
	const start = new Date(startIso)
	if (Number.isNaN(start.getTime())) return ''
	const fmt = (d: Date) =>
		`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
	if (!endIso) return fmt(start)
	const end = new Date(endIso)
	if (Number.isNaN(end.getTime())) return fmt(start)
	return `${fmt(start)}–${fmt(end)}`
}

export function groupUpcomingMeetings(
	upcoming: readonly MeetingSummary[],
	now: Date = new Date(),
): {
	today: MeetingSummary[]
	later: MeetingSummary[]
	unscheduled: MeetingSummary[]
} {
	const today: MeetingSummary[] = []
	const later: MeetingSummary[] = []
	const unscheduled: MeetingSummary[] = []
	const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
	for (const m of upcoming) {
		if (!m.scheduledStartAt) {
			unscheduled.push(m)
			continue
		}
		const start = new Date(m.scheduledStartAt)
		if (Number.isNaN(start.getTime())) {
			unscheduled.push(m)
			continue
		}
		if (start.getTime() <= endOfToday.getTime()) {
			today.push(m)
		} else {
			later.push(m)
		}
	}
	return { today, later, unscheduled }
}

export function hydrateMeetingDetail(
	state: MeetingSessionState,
	detail: MeetingDetail,
	switchView?: AppViewTab,
): MeetingSessionState {
	const {
		turns: _t,
		workspace: _w,
		annotations: _a,
		notes: _n,
		docs: _docs,
		pluginRuns: _p,
		hasAudio: _h,
		rosoProgress: _rp,
		...summary
	} = detail
	const exists = state.meetings.some((m) => m.id === summary.id)
	const nextMeetings = exists
		? state.meetings.map((m) =>
				m.id === summary.id && m.updatedAt <= summary.updatedAt ? summary : m,
			)
		: [summary, ...state.meetings]

	const sameMeeting = state.activeMeetingId === detail.id
	const resolvedDetail =
		state.activeDetail?.id === detail.id && state.activeDetail.updatedAt > detail.updatedAt
			? state.activeDetail
			: detail
	const keepIdleWarning =
		state.idleWarning &&
		state.idleWarning.meetingId === detail.id &&
		resolvedDetail.status === 'live'
			? state.idleWarning
			: null
	const keepAutoEndPrompt =
		state.autoEndPrompt &&
		state.autoEndPrompt.meetingId === detail.id &&
		resolvedDetail.status === 'live'
			? state.autoEndPrompt
			: null
	return {
		...state,
		activeView: switchView ?? state.activeView,
		meetings: nextMeetings,
		activeMeetingId: detail.id,
		activeDetail: resolvedDetail,
		idleWarning: keepIdleWarning,
		autoEndPrompt: keepAutoEndPrompt,
		interimByTrack: sameMeeting ? state.interimByTrack : {},
		recentCommittedTurnIds: sameMeeting ? state.recentCommittedTurnIds : [],
	}
}

export function applyTranscriptTurn(
	state: MeetingSessionState,
	meetingId: string,
	turn: TranscriptTurn,
	tail?: LiveTranscriptTail,
): MeetingSessionState {
	if (state.activeDetail?.id !== meetingId) return state

	if (!turn.final) {
		const prev = state.interimByTrack[turn.track]
		const unchanged =
			prev !== undefined &&
			prev.text === turn.text &&
			prev.confirmedText === turn.confirmedText &&
			prev.hypothesisText === turn.hypothesisText &&
			prev.speaker === turn.speaker
		if (
			unchanged &&
			state.idleWarning?.meetingId !== meetingId &&
			state.autoEndPrompt?.meetingId !== meetingId
		) {
			return state
		}
		return {
			...state,
			idleWarning: state.idleWarning?.meetingId === meetingId ? null : state.idleWarning,
			autoEndPrompt: state.autoEndPrompt?.meetingId === meetingId ? null : state.autoEndPrompt,
			interimByTrack: unchanged
				? state.interimByTrack
				: {
						...state.interimByTrack,
						[turn.track]: turn,
					},
		}
	}

	let nextInterim = state.interimByTrack
	if (tail !== undefined) {
		nextInterim = { ...state.interimByTrack }
		if (tail.turn) {
			nextInterim[tail.track] = tail.turn
		} else {
			delete nextInterim[tail.track]
		}
	}

	const turns = state.activeDetail.turns
	let existingIdx = -1
	for (let i = turns.length - 1, floor = Math.max(0, turns.length - 6); i >= floor; i--) {
		if (turns[i]?.id === turn.id) {
			existingIdx = i
			break
		}
	}
	if (existingIdx < 0 && turns.length > 6) {
		existingIdx = turns.findIndex((t) => t.id === turn.id)
	}
	let nextTurns: TranscriptTurn[]
	if (existingIdx >= 0) {
		nextTurns = turns.slice()
		nextTurns[existingIdx] = turn
	} else {
		const lastTurn = turns[turns.length - 1]
		if (lastTurn && turn.startMs < lastTurn.startMs && lastTurn.startMs - turn.startMs <= 120_000) {
			let insertAt = turns.length
			while (insertAt > 0 && turns[insertAt - 1]!.startMs > turn.startMs) {
				insertAt -= 1
			}
			nextTurns = turns.slice()
			nextTurns.splice(insertAt, 0, turn)
		} else {
			nextTurns = [...turns, turn]
		}
	}
	const nextRecent =
		existingIdx >= 0
			? state.recentCommittedTurnIds
			: [...state.recentCommittedTurnIds.slice(-3), turn.id]

	return {
		...state,
		idleWarning: state.idleWarning?.meetingId === meetingId ? null : state.idleWarning,
		autoEndPrompt: state.autoEndPrompt?.meetingId === meetingId ? null : state.autoEndPrompt,
		interimByTrack: nextInterim,
		recentCommittedTurnIds: nextRecent,
		activeDetail: {
			...state.activeDetail,
			turns: nextTurns,
			snippet: turn.text.slice(0, 90) || state.activeDetail.snippet,
		},
	}
}

export function reduceLiveWsEvent(
	state: MeetingSessionState,
	event: LiveWsEvent,
): MeetingSessionState {
	switch (event.type) {
		case 'audio_level': {
			if (state.activeMeetingId !== event.meetingId) return state
			return {
				...state,
				audioLevels: { mic: event.mic, remote: event.remote },
			}
		}
		case 'transcript_interim': {
			return applyTranscriptTurn(state, event.meetingId, event.turn)
		}
		case 'transcript_committed': {
			return applyTranscriptTurn(state, event.meetingId, event.turn, event.tail)
		}
		case 'transcript_updated': {
			const nextGlossary = event.glossaryAdds?.length
				? [...new Set([...state.glossary, ...event.glossaryAdds])]
				: state.glossary
			if (state.activeDetail?.id !== event.meetingId) {
				return { ...state, glossary: nextGlossary }
			}
			let nextInterim = state.interimByTrack
			if (event.tails && event.tails.length > 0) {
				nextInterim = { ...state.interimByTrack }
				for (const tail of event.tails) {
					if (tail.turn) {
						nextInterim[tail.track] = tail.turn
					} else {
						delete nextInterim[tail.track]
					}
				}
			}
			return {
				...state,
				glossary: nextGlossary,
				interimByTrack: nextInterim,
				activeDetail: {
					...state.activeDetail,
					turns: event.turns,
				},
			}
		}
		case 'transcript_calibration_state': {
			if (state.activeDetail?.id !== event.meetingId || event.turnIds.length === 0) return state
			const idSet = new Set(event.turnIds)
			let changed = false
			const nextTurns = state.activeDetail.turns.map((turn) => {
				if (!idSet.has(turn.id)) return turn
				if (turn.calibrationStatus === event.status) return turn
				changed = true
				return { ...turn, calibrationStatus: event.status }
			})
			if (!changed) return state
			return {
				...state,
				activeDetail: {
					...state.activeDetail,
					turns: nextTurns,
				},
			}
		}
		case 'workspace_updated': {
			if (state.activeDetail?.id !== event.meetingId) return state
			return {
				...state,
				aiStatus: {
					...state.aiStatus,
					focusId: event.focusId,
					toolLabel: event.toolLabel ?? state.aiStatus.toolLabel,
				},
				activeDetail: {
					...state.activeDetail,
					workspace: event.workspace,
					overview: event.workspace.executiveSummary.overview || state.activeDetail.overview,
					decisions: event.workspace.executiveSummary.decisions,
				},
			}
		}
		case 'ai_status': {
			if (state.activeMeetingId !== event.meetingId) return state
			if (
				state.aiStatus.busy === event.busy &&
				state.aiStatus.label === event.label &&
				state.aiStatus.countdown === event.countdown
			) {
				return state
			}
			return {
				...state,
				aiStatus: {
					...state.aiStatus,
					busy: event.busy,
					label: event.label,
					countdown: event.countdown,
				},
			}
		}
		case 'annotation_updated': {
			if (state.activeDetail?.id !== event.meetingId) return state
			const rank = { pending: 0, revising: 1, applied: 2, failed: 2 } as const
			const list = state.activeDetail.annotations
			const idx = list.findIndex((a) => a.id === event.annotation.id)
			const existing = idx >= 0 ? list[idx] : undefined
			if (existing && rank[existing.status] > rank[event.annotation.status]) {
				return state
			}
			const nextAnnotations =
				idx >= 0
					? list.map((a, i) => (i === idx ? event.annotation : a))
					: [event.annotation, ...list]
			return {
				...state,
				activeDetail: {
					...state.activeDetail,
					annotations: nextAnnotations,
				},
			}
		}
		case 'meeting_status': {
			const exists = state.meetings.some((m) => m.id === event.meeting.id)
			const nextMeetings = exists
				? state.meetings.map((m) => (m.id === event.meeting.id ? event.meeting : m))
				: [event.meeting, ...state.meetings]
			const nextDetail =
				state.activeDetail?.id === event.meeting.id
					? {
							...state.activeDetail,
							title: event.meeting.title,
							description: event.meeting.description,
							agenda: event.meeting.agenda,
							seriesId: event.meeting.seriesId,
							seriesName: event.meeting.seriesName,
							tagIds: event.meeting.tagIds,
							attendees: event.meeting.attendees ?? state.activeDetail.attendees,
							metadata: event.meeting.metadata ?? state.activeDetail.metadata,
							lifecycle: event.meeting.lifecycle ?? state.activeDetail.lifecycle,
							status: event.meeting.status,
							mode: event.meeting.mode,
							durationSec: event.meeting.durationSec,
							translation: event.meeting.translation,
							languages: event.meeting.languages,
							sourceDeviceId: event.meeting.sourceDeviceId ?? state.activeDetail.sourceDeviceId,
							sourceDeviceName:
								event.meeting.sourceDeviceName ?? state.activeDetail.sourceDeviceName,
							syncStatus: event.meeting.syncStatus,
							syncVersion: event.meeting.syncVersion,
							syncedAt: event.meeting.syncedAt,
							updatedAt: event.meeting.updatedAt,
						}
					: state.activeDetail
			const clearInterim =
				state.activeDetail?.id === event.meeting.id &&
				(event.meeting.status === 'paused' || event.meeting.status === 'completed')
			const clearWarning =
				state.idleWarning?.meetingId === event.meeting.id && event.meeting.status !== 'live'
			const clearAutoEnd =
				state.autoEndPrompt?.meetingId === event.meeting.id && event.meeting.status !== 'live'
			return {
				...state,
				meetings: nextMeetings,
				activeDetail: nextDetail,
				idleWarning: clearWarning ? null : state.idleWarning,
				autoEndPrompt: clearAutoEnd ? null : state.autoEndPrompt,
				...(clearInterim
					? {
							interimByTrack: {},
						}
					: {}),
			}
		}
		case 'meeting_deleted': {
			const nextMeetings = state.meetings.filter((m) => m.id !== event.meetingId)
			const nextLiveTranslate = { ...state.liveTranslateByMeeting }
			delete nextLiveTranslate[event.meetingId]
			const removedActive = state.activeMeetingId === event.meetingId
			if (!removedActive) {
				return {
					...state,
					meetings: nextMeetings,
					liveTranslateByMeeting: nextLiveTranslate,
				}
			}
			return {
				...state,
				meetings: nextMeetings,
				liveTranslateByMeeting: nextLiveTranslate,
				activeMeetingId: nextMeetings[0]?.id ?? null,
				activeDetail: null,
				idleWarning: state.idleWarning?.meetingId === event.meetingId ? null : state.idleWarning,
				autoEndPrompt:
					state.autoEndPrompt?.meetingId === event.meetingId ? null : state.autoEndPrompt,
				interimByTrack: {},
				recentCommittedTurnIds: [],
				activeView:
					state.activeView === 'live' || state.activeView === 'review'
						? 'meetings'
						: state.activeView,
			}
		}
		case 'tags_updated': {
			const validIds = new Set(event.tags.map((t) => t.id))
			const orderMap = new Map(event.tags.map((t) => [t.id, t.sortOrder]))
			const norm = (ids: string[]) =>
				ids
					.filter((id) => validIds.has(id))
					.sort((a, b) => (orderMap.get(a) ?? 0) - (orderMap.get(b) ?? 0))
			return {
				...state,
				tags: event.tags,
				selectedTagId:
					state.selectedTagId && validIds.has(state.selectedTagId) ? state.selectedTagId : null,
				meetings: state.meetings.map((m) => ({ ...m, tagIds: norm(m.tagIds) })),
				activeDetail: state.activeDetail
					? { ...state.activeDetail, tagIds: norm(state.activeDetail.tagIds) }
					: null,
			}
		}
		case 'series_updated': {
			const seriesById = new Map(event.series.map((s) => [s.id, s]))
			const syncSeries = <T extends MeetingSummary>(m: T): T => {
				if (!m.seriesId) return m
				const matched = seriesById.get(m.seriesId)
				if (!matched) {
					return {
						...m,
						seriesId: undefined,
						seriesName: undefined,
						seriesColor: undefined,
					}
				}
				if (m.seriesName === matched.name && m.seriesColor === matched.color) return m
				return {
					...m,
					seriesName: matched.name,
					seriesColor: matched.color,
				}
			}
			return {
				...state,
				series: event.series,
				meetings: state.meetings.map(syncSeries),
				activeDetail: state.activeDetail ? syncSeries(state.activeDetail) : null,
			}
		}
		case 'people_updated': {
			const personById = new Map(event.people.map((p) => [p.id, p]))
			const syncAttendees = <T extends MeetingSummary>(m: T): T => {
				if (!m.attendees?.length) return m
				let changed = false
				const next = m.attendees.map((att) => {
					if (!att.personId) return att
					const matched = personById.get(att.personId)
					if (!matched) {
						changed = true
						const { personId: _pid, ...rest } = att
						return rest
					}
					const updated = {
						personId: matched.id,
						name: matched.name,
						...(matched.avatar ? { avatar: matched.avatar } : {}),
						...(matched.title ? { title: matched.title } : {}),
						...(matched.background
							? { background: matched.background }
							: att.background
								? { background: att.background }
								: {}),
						...(matched.email ? { email: matched.email } : {}),
					}
					if (
						updated.name !== att.name ||
						updated.avatar !== att.avatar ||
						updated.title !== att.title ||
						updated.background !== att.background ||
						updated.email !== att.email
					) {
						changed = true
					}
					return updated
				})
				return changed ? { ...m, attendees: next } : m
			}
			return {
				...state,
				people: event.people,
				meetings: state.meetings.map(syncAttendees),
				activeDetail: state.activeDetail ? syncAttendees(state.activeDetail) : null,
			}
		}
		case 'notes_updated': {
			if (state.activeDetail?.id !== event.meetingId) return state
			return {
				...state,
				activeDetail: {
					...state.activeDetail,
					notes: event.notes,
					overview: event.notes.overview,
					decisions: event.notes.decisions,
					...(event.notesRevision !== undefined ? { notesRevision: event.notesRevision } : {}),
				},
			}
		}
		case 'documents_updated': {
			const slugs = event.docs.map((d) => d.slug)
			const nextMeetings = state.meetings.map((m) =>
				m.id === event.meetingId ? { ...m, docSlugs: slugs } : m,
			)
			const nextDetail =
				state.activeDetail?.id === event.meetingId
					? { ...state.activeDetail, docSlugs: slugs }
					: state.activeDetail
			return {
				...state,
				meetings: nextMeetings,
				activeDetail: nextDetail,
				docsRevision: state.docsRevision + 1,
			}
		}
		case 'plugin_run': {
			const runIdx = state.pluginRuns.findIndex((r) => r.runId === event.run.runId)
			const nextRuns =
				runIdx >= 0
					? state.pluginRuns.map((r, i) => (i === runIdx ? event.run : r))
					: [event.run, ...state.pluginRuns]
			const activeMatches =
				state.activeDetail && event.run.meetingIds.includes(state.activeDetail.id)
			let nextDetail = state.activeDetail
			if (activeMatches && nextDetail) {
				const dIdx = nextDetail.pluginRuns.findIndex((r) => r.runId === event.run.runId)
				const dRuns =
					dIdx >= 0
						? nextDetail.pluginRuns.map((r, i) => (i === dIdx ? event.run : r))
						: [event.run, ...nextDetail.pluginRuns]
				nextDetail = { ...nextDetail, pluginRuns: dRuns }
			}
			return {
				...state,
				pluginRuns: nextRuns,
				activeDetail: nextDetail,
			}
		}
		case 'idle_warning': {
			return {
				...state,
				idleWarning: {
					meetingId: event.meetingId,
					idleSec: event.idleSec,
					autoEndInSec: event.autoEndInSec,
					autoEndAtMs: event.autoEndAtMs,
				},
			}
		}
		case 'idle_cleared': {
			if (state.idleWarning?.meetingId !== event.meetingId) return state
			return {
				...state,
				idleWarning: null,
			}
		}
		case 'auto_end_prompt': {
			return {
				...state,
				autoEndPrompt: {
					meetingId: event.meetingId,
					reason: event.reason,
					countdownSec: event.countdownSec,
					autoEndAtMs: event.autoEndAtMs,
				},
			}
		}
		case 'auto_end_cleared': {
			if (state.autoEndPrompt?.meetingId !== event.meetingId) return state
			return {
				...state,
				autoEndPrompt: null,
			}
		}
		case 'meeting_auto_ended': {
			return {
				...state,
				idleWarning: state.idleWarning?.meetingId === event.meetingId ? null : state.idleWarning,
				autoEndPrompt:
					state.autoEndPrompt?.meetingId === event.meetingId ? null : state.autoEndPrompt,
			}
		}
		case 'telemetry_event': {
			return {
				...state,
				telemetry: mergeTelemetryEntries(state.telemetry, [event.entry]),
			}
		}
		case 'live_translate_status': {
			return {
				...state,
				liveTranslateByMeeting: {
					...state.liveTranslateByMeeting,
					[event.meetingId]: event.state,
				},
			}
		}
		case 'live_translate_flush': {
			return {
				...state,
				liveTranslateFlushSeq: state.liveTranslateFlushSeq + 1,
			}
		}
		case 'sync_status': {
			return {
				...state,
				cloudSync: event.status,
				settings: state.settings
					? {
							...state.settings,
							cloudSync: {
								enabled: event.status.enabled,
								connected: event.status.connected,
								endpoint: event.status.endpoint,
								deviceId: event.status.deviceId,
								deviceName: event.status.deviceName,
								userEmail: event.status.userEmail,
								audioPolicy: event.status.audioPolicy,
							},
						}
					: state.settings,
			}
		}
		case 'glossary_updated': {
			return {
				...state,
				glossary: event.terms,
			}
		}
		case 'usage_updated': {
			return {
				...state,
				usageRevision: state.usageRevision + 1,
				lastUsageMeetingId: event.meetingId,
			}
		}
		case 'vault_ai_threads_updated': {
			return {
				...state,
				vaultAiThreads: event.threads,
			}
		}
		case 'vault_ai_thread_updated': {
			const { messages: _m, ...summary } = event.thread
			const exists = state.vaultAiThreads.some((t) => t.id === summary.id)
			const nextThreads = exists
				? state.vaultAiThreads.map((t) => (t.id === summary.id ? summary : t))
				: [summary, ...state.vaultAiThreads]
			return {
				...state,
				vaultAiThreads: nextThreads,
				activeVaultAiThread:
					state.activeVaultAiThreadId === event.thread.id
						? event.thread
						: state.activeVaultAiThread,
			}
		}
		case 'vault_ai_thread_deleted': {
			const nextThreads = state.vaultAiThreads.filter((t) => t.id !== event.threadId)
			const removedActive = state.activeVaultAiThreadId === event.threadId
			return {
				...state,
				vaultAiThreads: nextThreads,
				activeVaultAiThreadId: removedActive
					? (nextThreads[0]?.id ?? null)
					: state.activeVaultAiThreadId,
				activeVaultAiThread: removedActive ? null : state.activeVaultAiThread,
			}
		}
	}
}

export function mergeTelemetryEntries(
	existing: readonly AiTelemetryEntry[],
	incoming: readonly AiTelemetryEntry[],
	limit = 40,
): AiTelemetryEntry[] {
	const map = new Map<string, AiTelemetryEntry>()
	for (const item of incoming) {
		map.set(item.id, item)
	}
	for (const item of existing) {
		if (!map.has(item.id)) {
			map.set(item.id, item)
		}
	}
	return [...map.values()]
		.sort((a, b) => (a.at === b.at ? 0 : b.at.localeCompare(a.at)))
		.slice(0, limit)
}

export interface SubsystemNodeSummary {
	status: SubsystemHealth
	label: string
	meta: string
}

export interface TelemetryCategoryStats {
	total: number
	running: number
	ok: number
	wait: number
	split: number
	fallback: number
	error: number
	latest?: AiTelemetryEntry
}

export interface SystemMonitorSummary {
	subsystems: {
		daemon: SubsystemNodeSummary
		helper: SubsystemNodeSummary
		stt: SubsystemNodeSummary
		llm: SubsystemNodeSummary
		translation: SubsystemNodeSummary
		batch: SubsystemNodeSummary
		audioIntel: SubsystemNodeSummary
	}
	categoryStats: Record<AiTelemetryKind, TelemetryCategoryStats>
	latestEntry: AiTelemetryEntry | null
	latestEntryIsAlert: boolean
	anyBusy: boolean
	hasError: boolean
	activeSessions: number
}

export const RECENT_TELEMETRY_ALERT_WINDOW_MS = 60_000

export function isRecentTelemetry(
	entry: AiTelemetryEntry | null | undefined,
	nowMs?: number,
	windowMs = RECENT_TELEMETRY_ALERT_WINDOW_MS,
): boolean {
	if (!entry) return false
	if (nowMs === undefined) return true
	const parsed = Date.parse(entry.at)
	if (!Number.isFinite(parsed)) return false
	return nowMs - parsed <= windowMs
}

const TELEMETRY_KINDS: readonly AiTelemetryKind[] = [
	'batch',
	'decision',
	'stt',
	'diarization',
	'audio_jev',
	'workspace',
	'translation',
	'live_translate',
	'notes',
	'copilot',
]

function emptyStats(): TelemetryCategoryStats {
	return { total: 0, running: 0, ok: 0, wait: 0, split: 0, fallback: 0, error: 0 }
}

export function summarizeSystemMonitor(input: {
	meetings: readonly MeetingSummary[]
	settings: PublicAppSettings | null
	helperReachable: boolean
	audioIntelHealth?: AudioIntelHealth | null
	daemonError: string | null
	telemetry: readonly AiTelemetryEntry[]
	aiStatus: MeetingSessionState['aiStatus']
	locale?: UiLocale
	nowMs?: number
}): SystemMonitorSummary {
	const en = input.locale === 'en'
	const t = (zh: string, enText: string) => (en ? enText : zh)
	const categoryStats = Object.fromEntries(
		TELEMETRY_KINDS.map((kind) => [kind, emptyStats()]),
	) as Record<AiTelemetryKind, TelemetryCategoryStats>

	for (const entry of input.telemetry) {
		const bucket = categoryStats[entry.kind]
		if (!bucket) continue
		bucket.total += 1
		bucket[entry.status] += 1
		if (!bucket.latest) {
			bucket.latest = entry
		}
	}

	const activeSessions = input.meetings.filter(
		(m) => m.status === 'live' || m.status === 'paused',
	).length
	const isMockStt = input.settings?.stt.provider === 'mock'
	const isMaiStt = input.settings?.stt.provider === 'mai'
	const sttReady =
		!input.settings ||
		isMockStt ||
		(isMaiStt
			? Boolean(input.settings.stt.maiBaseUrl.trim()) && Boolean(input.settings.stt.hasMaiApiKey)
			: Boolean(input.settings.stt.hasApiKey))
	const sttError =
		categoryStats.stt.latest?.status === 'error' &&
		isRecentTelemetry(categoryStats.stt.latest, input.nowMs)
	const sttRunning = categoryStats.stt.running > 0

	const llmLatest =
		[categoryStats.workspace.latest, categoryStats.notes.latest, categoryStats.copilot.latest]
			.filter((e): e is AiTelemetryEntry => Boolean(e))
			.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null
	const llmRunning =
		input.aiStatus.busy ||
		categoryStats.workspace.running > 0 ||
		categoryStats.notes.running > 0 ||
		categoryStats.copilot.running > 0
	const llmError = llmLatest?.status === 'error' && isRecentTelemetry(llmLatest, input.nowMs)
	const shortModel = (input.settings?.llm.model || 'workflow').split('/').pop() || 'workflow'

	const trRunning = categoryStats.translation.running > 0
	const trError =
		categoryStats.translation.latest?.status === 'error' &&
		isRecentTelemetry(categoryStats.translation.latest, input.nowMs)
	const trActive = Boolean(
		input.meetings.some(
			(m) => (m.status === 'live' || m.status === 'paused') && m.translation.enabled,
		) || input.settings?.translation.enabled,
	)
	const shortTrModel =
		(input.settings?.translationLlm.model || 'coding').split('/').pop() || 'coding'
	const trStatus: SubsystemHealth = trRunning
		? 'busy'
		: trError
			? 'error'
			: trActive
				? 'ok'
				: 'idle'
	const trLabel = trRunning
		? t('翻译中', 'Translating')
		: trError
			? t('异常', 'Error')
			: trActive
				? t('就绪', 'Ready')
				: t('待命', 'Idle')

	const audioIntelEnabled = Boolean(input.settings?.audioIntel.enabled)
	const batchProviderMode = input.settings?.stt.batchProvider ?? 'auto'
	const batchLatest = categoryStats.batch.latest
	const batchRunning = categoryStats.batch.running > 0 || categoryStats.decision.running > 0
	const batchModelMeta = isMockStt
		? 'Mock'
		: batchProviderMode === 'kiwy' || input.settings?.stt.privacyRoute === 'local_only'
			? 'Kiwy'
			: isMaiStt
				? 'MAI-2.5'
				: 'Gemini'
	let batchStatus: SubsystemHealth = sttReady ? 'ok' : 'idle'
	let batchLabel = isMockStt ? t('模拟跳过', 'Mock') : t('就绪', 'Ready')
	if (batchRunning) {
		batchStatus = 'busy'
		batchLabel = t('精校中', 'Calibrating')
	} else if (batchLatest) {
		if (batchLatest.status === 'fallback') {
			batchStatus = 'ok'
			batchLabel = t('流式降级', 'Fallback')
		} else if (batchLatest.status === 'error' && isRecentTelemetry(batchLatest, input.nowMs)) {
			batchStatus = 'error'
			batchLabel = t('待恢复', 'Retry')
		} else if (batchLatest.status === 'ok') {
			batchStatus = 'ok'
			batchLabel = t('已上屏', 'Settled')
		}
	}

	const diarRunning =
		categoryStats.diarization.running > 0 ||
		(input.audioIntelHealth?.diarization.activeSessions ?? 0) > 0
	const diarError =
		categoryStats.diarization.latest?.status === 'error' &&
		isRecentTelemetry(categoryStats.diarization.latest, input.nowMs)
	let audioIntelNode: SubsystemNodeSummary
	if (!audioIntelEnabled) {
		audioIntelNode = { status: 'idle', label: t('未开启', 'Off'), meta: 'off' }
	} else if (input.audioIntelHealth?.reachable) {
		const totalVram = Math.round(input.audioIntelHealth.diarization.vramMb || 0)
		const vramLabel =
			totalVram >= 1024
				? `${(totalVram / 1024).toFixed(1)}GB`
				: totalVram > 0
					? `${totalVram}MB`
					: 'diar'
		audioIntelNode = {
			status: diarError ? 'error' : diarRunning ? 'busy' : 'ok',
			label: diarError
				? t('异常', 'Error')
				: diarRunning
					? t('分离中', 'Diarizing')
					: t('就绪', 'Ready'),
			meta: vramLabel,
		}
	} else if (input.audioIntelHealth) {
		audioIntelNode = { status: 'error', label: t('未连接', 'Offline'), meta: ':37070' }
	} else {
		audioIntelNode = { status: 'idle', label: t('探测中', 'Probing'), meta: ':37070' }
	}
	const audioIntelError = audioIntelEnabled && audioIntelNode.status === 'error'

	const anyBusy =
		llmRunning ||
		trRunning ||
		batchRunning ||
		sttRunning ||
		diarRunning ||
		input.telemetry.some((t) => t.status === 'running')
	const hasError =
		Boolean(input.daemonError) || sttError || llmError || trError || !sttReady || audioIntelError

	return {
		subsystems: {
			daemon: {
				status: input.daemonError ? 'error' : 'ok',
				label: input.daemonError
					? t('Daemon 异常', 'Daemon Error')
					: t('Daemon 运行中', 'Daemon Online'),
				meta: 'SQLite',
			},
			helper: {
				status: input.helperReachable ? 'ok' : 'idle',
				label: input.helperReachable ? t('已连接', 'Connected') : t('待命', 'Standby'),
				meta: ':47068',
			},
			stt: {
				status: sttError || !sttReady ? 'error' : sttRunning || activeSessions > 0 ? 'busy' : 'ok',
				label: sttError
					? t('流异常', 'Stream Err')
					: !sttReady
						? t('未配置', 'Unset')
						: activeSessions > 0
							? t('流式', 'Live')
							: t('就绪', 'Ready'),
				meta: isMockStt ? 'Mock' : isMaiStt ? 'MAI' : 'Gemini',
			},
			llm: {
				status: llmRunning ? 'busy' : llmError ? 'error' : 'ok',
				label: llmRunning
					? t('运行中', 'Running')
					: llmError
						? t('异常', 'Error')
						: t('就绪', 'Ready'),
				meta: shortModel,
			},
			translation: {
				status: trStatus,
				label: trLabel,
				meta: shortTrModel,
			},
			batch: {
				status: batchStatus,
				label: batchLabel,
				meta: batchModelMeta,
			},
			audioIntel: audioIntelNode,
		},
		categoryStats,
		latestEntry: input.telemetry[0] ?? null,
		latestEntryIsAlert:
			input.telemetry[0]?.status === 'error' && isRecentTelemetry(input.telemetry[0], input.nowMs),
		anyBusy,
		hasError,
		activeSessions,
	}
}

export type LiveStageModelState = 'busy' | 'ok' | 'wait' | 'error' | 'idle'

export type LiveAgentCapsuleKey =
	'stt' | 'diarization' | 'audio_jev' | 'batch' | 'workspace' | 'translation'

export interface LiveStageModelChip {
	key: LiveAgentCapsuleKey
	telemetryKind: AiTelemetryKind
	label: string
	title: string
	model: string
	state: LiveStageModelState
	statusText: string
	detail?: string
	meta?: string
}

export interface LiveStageModelsSummary {
	stt: LiveStageModelChip
	diarization?: LiveStageModelChip
	audioJev?: LiveStageModelChip
	batch: LiveStageModelChip
	workspace: LiveStageModelChip
	translation: LiveStageModelChip
}

export function deriveLiveStageModels(input: {
	settings: PublicAppSettings | null
	audioIntelHealth?: AudioIntelHealth | null
	telemetry: readonly AiTelemetryEntry[]
	aiStatus?: MeetingSessionState['aiStatus']
	paused: boolean
	interimActive: boolean
	audioActive: boolean
	remoteAudioActive?: boolean
	translateEnabled: boolean
	locale?: UiLocale
}): LiveStageModelsSummary {
	const en = input.locale === 'en'
	const t = (zh: string, enText: string) => (en ? enText : zh)
	let latestStt: AiTelemetryEntry | undefined
	let latestDiarization: AiTelemetryEntry | undefined
	let latestAudioJev: AiTelemetryEntry | undefined
	let latestBatch: AiTelemetryEntry | undefined
	let latestWorkspace: AiTelemetryEntry | undefined
	let latestTranslation: AiTelemetryEntry | undefined
	for (const entry of input.telemetry) {
		if (entry.kind === 'stt' && !latestStt) latestStt = entry
		else if (entry.kind === 'diarization' && !latestDiarization) latestDiarization = entry
		else if (entry.kind === 'audio_jev' && !latestAudioJev) latestAudioJev = entry
		else if (entry.kind === 'batch' && !latestBatch) latestBatch = entry
		else if (entry.kind === 'workspace' && !latestWorkspace) latestWorkspace = entry
		else if (entry.kind === 'translation' && !latestTranslation) latestTranslation = entry
		if (
			latestStt &&
			latestDiarization &&
			latestAudioJev &&
			latestBatch &&
			latestWorkspace &&
			latestTranslation
		) {
			break
		}
	}

	const isMockStt = input.settings?.stt.provider === 'mock'
	const isMaiStt = input.settings?.stt.provider === 'mai'
	const sttModel = isMockStt
		? 'mock-stt'
		: isMaiStt
			? input.settings?.stt.maiStreamingDeployment || latestStt?.model || 'MAI Realtime'
			: input.settings?.stt.streamingModel || latestStt?.model || 'gemini-transcribe-live-1'
	let sttState: LiveStageModelState = 'ok'
	let sttStatusText = t('监听中', 'Listening')
	if (input.paused) {
		sttState = 'idle'
		sttStatusText = t('已暂停', 'Paused')
	} else if (latestStt?.status === 'error') {
		sttState = 'error'
		sttStatusText = t('流异常', 'Stream Error')
	} else if (latestStt?.status === 'running' || input.interimActive || input.audioActive) {
		sttState = 'busy'
		sttStatusText = t('实时识别中', 'Transcribing')
	}

	const audioIntelOn = Boolean(input.settings?.audioIntel.enabled)
	let diarizationChip: LiveStageModelChip | undefined
	if (audioIntelOn && input.settings) {
		const rawDiarModel =
			latestDiarization?.model ||
			input.audioIntelHealth?.diarization.model ||
			input.settings.audioIntel.diarizationModel ||
			'Nemotron-3-Diarization-8bit'
		const diarModel = rawDiarModel.split('/').pop() || rawDiarModel
		let diarState: LiveStageModelState = 'ok'
		let diarStatusText = t('就绪', 'Ready')
		let diarDetail =
			latestDiarization?.label || t('本地声纹说话人分离', 'Local speaker diarization')
		if (input.paused) {
			diarState = 'idle'
			diarStatusText = t('已暂停', 'Paused')
			diarDetail = t('音频推流已挂起', 'Audio stream suspended')
		} else if (
			(input.audioIntelHealth && !input.audioIntelHealth.reachable) ||
			latestDiarization?.status === 'error'
		) {
			diarState = 'error'
			diarStatusText = t('异常', 'Error')
			diarDetail =
				latestDiarization?.label ||
				input.audioIntelHealth?.error ||
				t('Kiwy 未连接', 'Kiwy offline')
		} else if (
			latestDiarization?.status === 'running' ||
			(input.remoteAudioActive ?? input.audioActive)
		) {
			diarState = 'busy'
			diarStatusText = t('声纹追踪中', 'Tracking')
		}
		const diarVram = input.audioIntelHealth?.diarization.vramMb
		diarizationChip = {
			key: 'diarization',
			telemetryKind: 'diarization',
			label: t('声纹', 'Diar'),
			title: t('说话人分离 Agent', 'Speaker Diarization Agent'),
			model: diarModel,
			state: diarState,
			statusText: diarStatusText,
			detail: diarDetail,
			meta: diarVram ? `${Math.round(diarVram)} MB VRAM` : 'Ultra-RT · 0.64s',
		}
	}

	let audioJevChip: LiveStageModelChip | undefined
	const isLocalOnlyRoute = input.settings?.stt.privacyRoute === 'local_only'
	const useDecision2Tone = Boolean(
		input.settings &&
		input.settings.audioIntel.paralinguisticsEnabled !== false &&
		!isLocalOnlyRoute &&
		!isMockStt &&
		input.settings.stt.hasApiKey,
	)
	if (useDecision2Tone) {
		const rawModel = latestAudioJev?.model || 'gemini-decision-2'
		const toneModel = rawModel.split('/').pop() || rawModel
		let toneState: LiveStageModelState = 'ok'
		let toneStatus = t('准实时待命', 'Live Ready')
		let toneDetail =
			latestAudioJev?.detail ||
			latestAudioJev?.label ||
			t('定稿后异步分析情绪、冲突、犹豫与紧迫度', 'Async emotion, conflict, hesitation & urgency')
		if (input.paused) {
			toneState = 'idle'
			toneStatus = t('已暂停', 'Paused')
		} else if (latestAudioJev?.status === 'error') {
			toneState = 'error'
			toneStatus = t('异常', 'Error')
			toneDetail = latestAudioJev?.detail || t('Decision 2 语调分析失败', 'Decision 2 tone error')
		} else if (latestAudioJev?.status === 'running') {
			toneState = 'busy'
			toneStatus = t('分析中', 'Analyzing')
		} else if (latestAudioJev?.status === 'fallback') {
			toneState = 'wait'
			toneStatus = t('冲突预警', 'Tension')
		}
		audioJevChip = {
			key: 'audio_jev',
			telemetryKind: 'audio_jev',
			label: t('语调', 'Tone'),
			title: t('Decision 2 语调分析 Agent', 'Decision 2 Tone Agent'),
			model: toneModel,
			state: toneState,
			statusText: toneStatus,
			detail: toneDetail,
			meta: t('云端多模态 · 实时', 'Cloud Multimodal · Live'),
		}
	}

	const isLocalBatch =
		input.settings?.stt.batchProvider === 'kiwy' ||
		input.settings?.stt.privacyRoute === 'local_only'
	const batchModel =
		latestBatch?.model ||
		(isMockStt
			? 'mock-batch'
			: isLocalBatch
				? input.settings?.stt.kiwyModel || 'stt/default'
				: isMaiStt
					? input.settings?.stt.maiFastModel || 'MAI-Transcribe-2.5'
					: input.settings?.stt.batchModel || 'gemini-transcribe-1')
	let batchState: LiveStageModelState = 'ok'
	let batchStatusText = isMockStt ? t('模拟模式', 'Mock') : t('水位待命', 'Standby')
	let batchDetail = isMockStt
		? t('本地模拟上屏', 'Local mock timeline commits')
		: t('实时快段上屏 + 后台 Batch 异步精校', 'Fast realtime turns + async Batch calibration')
	if (input.paused) {
		batchState = 'idle'
		batchStatusText = t('已暂停', 'Paused')
	} else if (latestBatch) {
		if (latestBatch.status === 'running') {
			batchState = 'busy'
			batchStatusText = t('精校中', 'Calibrating')
			batchDetail = latestBatch.detail || latestBatch.label
		} else if (latestBatch.status === 'fallback') {
			batchState = 'wait'
			batchStatusText = t('流式降级', 'Fallback')
			batchDetail =
				latestBatch.detail ||
				latestBatch.label ||
				t('Batch 冷却中，已启用流式降级', 'Stream fallback')
		} else if (latestBatch.status === 'error') {
			batchState = 'error'
			batchStatusText = t('区间待恢复', 'Unresolved')
			batchDetail =
				latestBatch.detail || latestBatch.label || t('等待恢复录音区间', 'Pending recovery')
		} else {
			batchState = 'ok'
			batchStatusText = t('已精校上屏', 'Settled')
			batchDetail = latestBatch.detail || latestBatch.label
		}
	} else if (input.audioActive) {
		batchState = 'busy'
		batchStatusText = t('缓冲中', 'Buffering')
	}

	const llmModel = input.settings?.llm.model || latestWorkspace?.model || 'group/workflow'
	const wsBusy = Boolean(input.aiStatus?.busy || latestWorkspace?.status === 'running')
	const wsError = latestWorkspace?.status === 'error'
	let wsState: LiveStageModelState = 'ok'
	let wsStatusText = input.aiStatus?.label || t('监听中', 'Listening')
	if (input.paused) {
		wsState = 'idle'
		wsStatusText = t('已暂停整理', 'Paused')
	} else if (wsBusy) {
		wsState = 'busy'
		wsStatusText = en ? 'Organizing…' : input.aiStatus?.label || '整理中…'
	} else if (wsError) {
		wsState = 'error'
		wsStatusText = t('整理异常', 'Error')
	} else if (input.aiStatus && input.aiStatus.countdown > 0) {
		wsStatusText = `${t('监听中', 'Listening')} · ${input.aiStatus.countdown}s`
	}

	const translationModel =
		latestTranslation?.model || input.settings?.translationLlm.model || 'group/coding'
	let translationState: LiveStageModelState
	let translationStatusText: string
	if (!input.translateEnabled || input.paused) {
		translationState = 'idle'
		translationStatusText = input.paused ? t('已暂停', 'Paused') : t('已关闭', 'Off')
	} else if (latestTranslation?.status === 'running') {
		translationState = 'busy'
		translationStatusText = t('翻译中', 'Translating')
	} else if (latestTranslation?.status === 'error') {
		translationState = 'error'
		translationStatusText = t('翻译异常', 'Error')
	} else {
		translationState = 'ok'
		translationStatusText = t('就绪', 'Ready')
	}

	return {
		stt: {
			key: 'stt',
			telemetryKind: 'stt',
			label: t('转录', 'STT'),
			title: t('流式语音转录 Agent', 'Streaming STT Agent'),
			model: sttModel,
			state: sttState,
			statusText: sttStatusText,
			detail:
				latestStt?.detail || latestStt?.label || t('实时流式语音识别', 'Live speech recognition'),
			meta: isMockStt ? 'Mock' : isMaiStt ? 'Larky · 16kHz' : '16kHz PCM',
		},
		...(diarizationChip ? { diarization: diarizationChip } : {}),
		...(audioJevChip ? { audioJev: audioJevChip } : {}),
		batch: {
			key: 'batch',
			telemetryKind: 'batch',
			label: t('精校', 'Batch'),
			title: t('Batch 精校上屏 Agent', 'Batch Calibration Agent'),
			model: batchModel,
			state: batchState,
			statusText: batchStatusText,
			detail: batchDetail,
			meta: isLocalBatch
				? t('本机 Kiwy · 零出境', 'Local Kiwy')
				: t('水位回退 · 词级时间', 'Watermark · Word timing'),
		},
		workspace: {
			key: 'workspace',
			telemetryKind: 'workspace',
			label: t('整理', 'Sync'),
			title: t('Rosō Live Workspace Agent', 'Rosō Live Workspace Agent'),
			model: llmModel,
			state: wsState,
			statusText: wsStatusText,
			detail:
				latestWorkspace?.detail ||
				latestWorkspace?.label ||
				t('周期性增量梳理与结构化', 'Periodic incremental organization'),
			meta:
				input.aiStatus && !input.paused && input.aiStatus.countdown > 0
					? t(
							`距下轮整理 ${input.aiStatus.countdown}s`,
							`Next sync in ${input.aiStatus.countdown}s`,
						)
					: t('AI 单写者', 'AI Single-Writer'),
		},
		translation: {
			key: 'translation',
			telemetryKind: 'translation',
			label: t('翻译', 'Trans'),
			title: t('并行实时翻译 Agent', 'Parallel Translation Agent'),
			model: translationModel,
			state: translationState,
			statusText: translationStatusText,
			detail:
				latestTranslation?.detail ||
				latestTranslation?.label ||
				t('定稿句异步并行翻译', 'Async parallel turn translation'),
			meta: input.translateEnabled ? t('并行队列', 'Parallel queue') : t('待命', 'Standby'),
		},
	}
}

export function parseTimelineNodeStartMs(time: string): number | null {
	const match = /(?:(\d+):)?(\d{1,2}):(\d{2})/.exec(time)
	if (!match) return null
	const hours = match[1] ? Number.parseInt(match[1], 10) : 0
	const minutes = Number.parseInt(match[2] ?? '0', 10)
	const seconds = Number.parseInt(match[3] ?? '0', 10)
	return (hours * 3600 + minutes * 60 + seconds) * 1000
}

export interface MeetingTimelineBin {
	index: number
	startMs: number
	endMs: number
	density: number
	turnCount: number
	dominantSpeaker: string | null
	dominantTrack: AudioTrack | null
	nodeId: string | null
	nodeTitle: string | null
	firstTurnId: string | null
}

export interface MeetingTimelineNodeMarker {
	nodeId: string
	title: string
	time: string
	startMs: number
	ratio: number
}

export interface MeetingTimelineModel {
	totalMs: number
	bins: MeetingTimelineBin[]
	nodeMarkers: MeetingTimelineNodeMarker[]
}

export function buildMeetingTimeline(
	turns: readonly TranscriptTurn[],
	nodes: readonly TimelineNode[],
	liveDurationSec = 0,
	binCount = 56,
): MeetingTimelineModel {
	const safeBins = Math.max(12, Math.min(96, Math.round(binCount)))
	let maxTurnMs = 0
	for (const turn of turns) {
		const end = Math.max(turn.startMs, turn.endMs)
		if (end > maxTurnMs) maxTurnMs = end
	}

	const parsedNodes: Array<{ node: TimelineNode; startMs: number }> = []
	let maxNodeMs = 0
	for (const node of nodes) {
		const ms = parseTimelineNodeStartMs(node.time)
		if (ms === null) continue
		parsedNodes.push({ node, startMs: ms })
		if (ms > maxNodeMs) maxNodeMs = ms
	}
	parsedNodes.sort((a, b) => a.startMs - b.startMs)

	const totalMs = Math.max(liveDurationSec * 1000, maxTurnMs, maxNodeMs, 1000)
	const binSpanMs = totalMs / safeBins

	const accumulators = Array.from({ length: safeBins }, (_, index) => ({
		index,
		startMs: Math.round(index * binSpanMs),
		endMs: Math.round((index + 1) * binSpanMs),
		weight: 0,
		turnCount: 0,
		speakerWeights: new Map<string, { track: AudioTrack; speaker: string; weight: number }>(),
		firstTurnId: null as string | null,
		nodeId: null as string | null,
		nodeTitle: null as string | null,
	}))

	for (const turn of turns) {
		const tStart = Math.max(0, turn.startMs)
		const tEnd = Math.max(tStart + Math.min(2000, binSpanMs), turn.endMs)
		const startBin = Math.min(safeBins - 1, Math.max(0, Math.floor(tStart / binSpanMs)))
		const endBin = Math.min(safeBins - 1, Math.max(startBin, Math.floor((tEnd - 1) / binSpanMs)))
		const textFactor = Math.max(1, Math.min(4, turn.text.trim().length / 28))
		const spkKey = `${turn.track}::${turn.speaker}`

		for (let i = startBin; i <= endBin; i++) {
			const acc = accumulators[i]
			if (!acc) continue
			const overlapStart = Math.max(tStart, i * binSpanMs)
			const overlapEnd = Math.min(tEnd, (i + 1) * binSpanMs)
			const ratio = Math.max(0.2, (overlapEnd - overlapStart) / binSpanMs)
			const w = ratio * textFactor
			acc.weight += w
			acc.turnCount += 1
			if (!acc.firstTurnId) acc.firstTurnId = turn.id
			const prev = acc.speakerWeights.get(spkKey)
			if (prev) {
				prev.weight += w
			} else {
				acc.speakerWeights.set(spkKey, { track: turn.track, speaker: turn.speaker, weight: w })
			}
		}
	}

	const nodeMarkers: MeetingTimelineNodeMarker[] = parsedNodes.map(({ node, startMs }) => {
		const ratio = Math.min(1, Math.max(0, startMs / totalMs))
		const binIdx = Math.min(safeBins - 1, Math.max(0, Math.floor(ratio * safeBins)))
		const acc = accumulators[binIdx]
		if (acc && !acc.nodeId) {
			acc.nodeId = node.id
			acc.nodeTitle = node.title
		}
		return {
			nodeId: node.id,
			title: node.title,
			time: node.time,
			startMs,
			ratio,
		}
	})

	let maxWeight = 0
	for (const acc of accumulators) {
		if (acc.weight > maxWeight) maxWeight = acc.weight
	}

	const bins: MeetingTimelineBin[] = accumulators.map((acc) => {
		let dominantSpeaker: string | null = null
		let dominantTrack: AudioTrack | null = null
		let bestW = -1
		for (const item of acc.speakerWeights.values()) {
			if (item.weight > bestW) {
				bestW = item.weight
				dominantSpeaker = item.speaker
				dominantTrack = item.track
			}
		}
		const density =
			acc.weight > 0 && maxWeight > 0
				? Math.min(1, 0.2 + 0.8 * Math.sqrt(acc.weight / maxWeight))
				: 0
		return {
			index: acc.index,
			startMs: acc.startMs,
			endMs: acc.endMs,
			density,
			turnCount: acc.turnCount,
			dominantSpeaker,
			dominantTrack,
			nodeId: acc.nodeId,
			nodeTitle: acc.nodeTitle,
			firstTurnId: acc.firstTurnId,
		}
	})

	return { totalMs, bins, nodeMarkers }
}

export function findNearestTurnIndexByMs(
	turns: readonly TranscriptTurn[],
	targetMs: number,
): number {
	if (turns.length === 0) return -1
	let bestIdx = 0
	let bestDist = Number.POSITIVE_INFINITY
	for (let i = 0; i < turns.length; i++) {
		const turn = turns[i]
		if (!turn) continue
		if (targetMs >= turn.startMs && targetMs <= Math.max(turn.startMs, turn.endMs)) {
			return i
		}
		const dist = Math.abs(turn.startMs - targetMs)
		if (dist < bestDist) {
			bestDist = dist
			bestIdx = i
		}
	}
	return bestIdx
}

export function findMatchingNodeIdByMs(
	nodes: readonly TimelineNode[],
	targetMs: number,
): string | null {
	if (nodes.length === 0) return null
	const parsed: Array<{ id: string; startMs: number }> = []
	for (const node of nodes) {
		const ms = parseTimelineNodeStartMs(node.time)
		if (ms !== null) parsed.push({ id: node.id, startMs: ms })
	}
	if (parsed.length === 0) return nodes[0]?.id ?? null
	parsed.sort((a, b) => a.startMs - b.startMs)
	let chosen = parsed[0]
	for (const item of parsed) {
		if (item.startMs <= targetMs + 15_000) {
			chosen = item
		} else {
			break
		}
	}
	return chosen?.id ?? null
}

export interface SpeakerCandidate {
	label: string
	track: AudioTrack
	count: number
	fromEntity: boolean
}

export function collectSpeakerCandidates(
	turns: readonly TranscriptTurn[],
	entities: readonly WorkspaceEntity[],
	preferredTrack: AudioTrack = 'remote',
): SpeakerCandidate[] {
	const map = new Map<string, SpeakerCandidate>()
	const put = (label: string, track: AudioTrack, countDelta: number, fromEntity: boolean) => {
		const clean = label.trim()
		if (!clean) return
		const existing = map.get(clean)
		if (existing) {
			existing.count += countDelta
			existing.fromEntity = existing.fromEntity || fromEntity
			return
		}
		map.set(clean, { label: clean, track, count: countDelta, fromEntity })
	}

	for (const entity of entities) {
		if (entity.kind !== 'person') continue
		const display = entity.speakerLabel?.trim()
			? `${entity.speakerLabel.trim()} (${entity.name})`
			: entity.name
		const track: AudioTrack = entity.speakerLabel?.trim() === '我' ? 'mic' : 'remote'
		put(display, track, 0, true)
	}

	for (const turn of turns) {
		put(turn.speaker, turn.track, 1, false)
	}

	if (preferredTrack === 'mic') {
		put('我', 'mic', 0, false)
	} else {
		put('远端-1', 'remote', 0, false)
		put('远端-2', 'remote', 0, false)
	}

	return [...map.values()].sort((a, b) => {
		if (a.track === preferredTrack && b.track !== preferredTrack) return -1
		if (b.track === preferredTrack && a.track !== preferredTrack) return 1
		if (a.fromEntity !== b.fromEntity) return a.fromEntity ? -1 : 1
		if (b.count !== a.count) return b.count - a.count
		return a.label.localeCompare(b.label)
	})
}

export function sceneAccentColor(scene: MeetingScene | string): TagColor {
	switch (scene) {
		case '技术评审':
			return 'blue'
		case '周会':
			return 'teal'
		case '头脑风暴':
			return 'amber'
		case '1:1':
			return 'rose'
		case '学习课程':
			return 'violet'
		case '讲座':
			return 'info'
		case '客户沟通':
			return 'success'
		case '医疗问诊':
			return 'danger'
		default:
			return 'slate'
	}
}

export function formatCompactDuration(totalSec: number, locale: UiLocale = 'zh'): string {
	const safe = Math.max(0, Math.round(totalSec))
	const hours = Math.floor(safe / 3600)
	const mins = Math.floor((safe % 3600) / 60)
	if (hours > 0) {
		return locale === 'en' ? `${hours}h ${mins}m` : `${hours} 小时 ${mins} 分`
	}
	if (mins > 0) {
		return locale === 'en' ? `${mins}m` : `${mins} 分钟`
	}
	return locale === 'en' ? `${safe}s` : `${safe} 秒`
}

export interface VaultMetricsSummary {
	totalMeetings: number
	liveCount: number
	completedCount: number
	totalDurationSec: number
	totalDecisions: number
	totalArtifacts: number
	seriesCount: number
	sceneBreakdown: Array<{ scene: MeetingScene; count: number; color: TagColor }>
}

export function summarizeVaultMetrics(
	meetings: readonly MeetingSummary[],
	seriesCount = 0,
): VaultMetricsSummary {
	let liveCount = 0
	let completedCount = 0
	let totalDurationSec = 0
	let totalDecisions = 0
	let totalArtifacts = 0
	const sceneCounts = new Map<MeetingScene, number>()

	for (const m of meetings) {
		if (m.status === 'live' || m.status === 'paused') liveCount += 1
		if (m.status === 'completed') completedCount += 1
		totalDurationSec += Math.max(0, m.durationSec)
		totalDecisions += m.decisions.length
		totalArtifacts += m.artifactCount
		sceneCounts.set(m.scene, (sceneCounts.get(m.scene) ?? 0) + 1)
	}

	const sceneBreakdown = [...sceneCounts.entries()]
		.map(([scene, count]) => ({ scene, count, color: sceneAccentColor(scene) }))
		.sort((a, b) => b.count - a.count)

	return {
		totalMeetings: meetings.length,
		liveCount,
		completedCount,
		totalDurationSec,
		totalDecisions,
		totalArtifacts,
		seriesCount,
		sceneBreakdown,
	}
}

export type ParalinguisticBadgeTone = 'neutral' | 'success' | 'warning' | 'danger'

export interface ParalinguisticBadgeInfo {
	baseLabel: string
	label: string
	tone: ParalinguisticBadgeTone
}

const EMOTION_BADGE_META: Record<
	TurnEmotion,
	{ label: string; labelEn: string; tone: ParalinguisticBadgeTone }
> = {
	calm: { label: '平静', labelEn: 'Calm', tone: 'neutral' },
	happy: { label: '愉悦', labelEn: 'Upbeat', tone: 'success' },
	anxious: { label: '紧张', labelEn: 'Tense', tone: 'warning' },
	angry: { label: '急躁', labelEn: 'Heated', tone: 'danger' },
}

export function resolveTurnCalibrationState(
	turn: Partial<
		Pick<TranscriptTurn, 'calibrationStatus' | 'refined' | 'translation' | 'text' | 'track'>
	>,
	translation?: TranslationSettings | null,
): TurnCalibrationStatus | null {
	if (turn.calibrationStatus === 'calibrating') return 'calibrating'
	if (turn.calibrationStatus === 'draft' && !turn.refined) return 'draft'
	const needsTranslation = Boolean(
		translation?.enabled &&
		!turn.translation &&
		turn.text &&
		turn.track &&
		shouldTranslateText(turn.text, turn.track, translation),
	)
	if (turn.calibrationStatus === 'translating') {
		return needsTranslation ? 'translating' : 'calibrated'
	}
	if (turn.refined || turn.calibrationStatus === 'calibrated') {
		return needsTranslation ? 'translating' : 'calibrated'
	}
	return null
}

export function paralinguisticThresholds(model?: string): {
	conflict: number
	urgency: number
	hesitation: number
} {
	if (model?.toLowerCase().includes('decision')) {
		return { conflict: 0.48, urgency: 0.48, hesitation: 0.65 }
	}
	return { conflict: 0.65, urgency: 0.65, hesitation: 0.65 }
}

export function formatParalinguisticBadge(
	paralinguistics: TurnParalinguistics,
	locale: UiLocale = 'zh',
): ParalinguisticBadgeInfo {
	const en = locale === 'en'
	const base = EMOTION_BADGE_META[paralinguistics.emotion] ?? EMOTION_BADGE_META.calm
	const baseLabel = en ? base.labelEn : base.label
	const th = paralinguisticThresholds(paralinguistics.model)
	const isConflict = paralinguistics.conflictScore >= th.conflict
	const isUrgent = (paralinguistics.urgencyScore ?? 0) >= th.urgency
	const isHesitant = (paralinguistics.hesitationScore ?? 0) >= th.hesitation
	const tone: ParalinguisticBadgeTone = isConflict ? 'danger' : isUrgent ? 'warning' : base.tone
	const cues: string[] = []
	if (isConflict) cues.push(en ? 'Conflict' : '冲突')
	if (isUrgent) cues.push(en ? 'Urgent' : '紧迫')
	if (isHesitant) cues.push(en ? 'Hesitant' : '犹豫')
	const label = cues.length > 0 ? `${baseLabel} · ${cues.join(' · ')}` : baseLabel
	return { baseLabel, label, tone }
}

export interface ReviewSpeakerShare {
	speaker: string
	track: AudioTrack
	turnCount: number
	durationMs: number
	sharePct: number
}

export interface ReviewEmotionHighlight {
	turnId: string
	at: string
	startMs: number
	speaker: string
	emotion: TurnEmotion
	label: string
	tone: ParalinguisticBadgeTone
}

export interface MeetingReviewAnalytics {
	speakers: ReviewSpeakerShare[]
	actionStats: { total: number; done: number; pct: number }
	emotionHighlights: ReviewEmotionHighlight[]
	overlapCount: number
	entityCount: number
	decisionCount: number
	riskCount: number
	turnCount: number
}

export function summarizeMeetingReview(
	meeting: MeetingDetail,
	locale: UiLocale = 'zh',
): MeetingReviewAnalytics {
	const speakerMap = new Map<
		string,
		{ speaker: string; track: AudioTrack; turnCount: number; durationMs: number }
	>()
	let totalWeight = 0
	let overlapCount = 0
	const emotionHighlights: ReviewEmotionHighlight[] = []

	for (const turn of meeting.turns) {
		const durMs = Math.max(1200, turn.endMs - turn.startMs)
		const existing = speakerMap.get(turn.speaker)
		if (existing) {
			existing.turnCount += 1
			existing.durationMs += durMs
		} else {
			speakerMap.set(turn.speaker, {
				speaker: turn.speaker,
				track: turn.track,
				turnCount: 1,
				durationMs: durMs,
			})
		}
		totalWeight += durMs
		if (turn.overlap) overlapCount += 1

		const p = turn.paralinguistics
		if (
			p &&
			(p.emotion !== 'calm' || p.conflictScore >= paralinguisticThresholds(p.model).conflict)
		) {
			const badge = formatParalinguisticBadge(p, locale)
			emotionHighlights.push({
				turnId: turn.id,
				at: turn.at,
				startMs: turn.startMs,
				speaker: turn.speaker,
				emotion: p.emotion,
				label: badge.label,
				tone: badge.tone,
			})
		}
	}

	const speakers: ReviewSpeakerShare[] = [...speakerMap.values()]
		.sort((a, b) => b.durationMs - a.durationMs)
		.map((s) => ({
			...s,
			sharePct: totalWeight > 0 ? Math.max(1, Math.round((s.durationMs / totalWeight) * 100)) : 0,
		}))

	const actions = meeting.notes.actions.filter((a) => !a.dismissed)
	const done = actions.filter((a) => a.done).length
	const total = actions.length
	const pct = total > 0 ? Math.round((done / total) * 100) : 0

	return {
		speakers,
		actionStats: { total, done, pct },
		emotionHighlights: emotionHighlights.slice(0, 8),
		overlapCount,
		entityCount: meeting.workspace.entities?.length ?? 0,
		decisionCount: meeting.notes.decisions.length,
		riskCount: meeting.notes.risks.length,
		turnCount: meeting.turns.length,
	}
}

export function formatNotesAsMarkdown(meeting: MeetingDetail, locale: UiLocale = 'zh'): string {
	const en = locale === 'en'
	const lines: string[] = [`# ${meeting.title}`, '']
	if (meeting.notes.overview || meeting.overview) {
		lines.push(en ? '## Overview' : '## 总览', '', meeting.notes.overview || meeting.overview, '')
	}
	if (meeting.notes.decisions.length > 0) {
		lines.push(en ? '## Key Decisions' : '## 关键决策', '')
		for (const d of meeting.notes.decisions) lines.push(`- ${d}`)
		lines.push('')
	}
	if (meeting.notes.actions.length > 0) {
		lines.push(en ? '## Action Items' : '## 行动项', '')
		for (const a of meeting.notes.actions) {
			if (a.dismissed) {
				lines.push(`- [-] ~~${a.text}~~${a.owner ? ` (@${a.owner})` : ''}`)
			} else {
				lines.push(`- [${a.done ? 'x' : ' '}] ${a.text}${a.owner ? ` (@${a.owner})` : ''}`)
			}
		}
		lines.push('')
	}
	if (meeting.notes.risks.length > 0) {
		lines.push(en ? '## Risks & Open Questions' : '## 风险与待确认', '')
		for (const r of meeting.notes.risks) lines.push(`- ${r}`)
		lines.push('')
	}
	return lines.join('\n').trim()
}

export interface OptimisticMeetingPatch {
	mode?: RecordingMode
	status?: MeetingStatus
	title?: string
	scene?: MeetingScene
	seriesId?: string | null
	tagIds?: string[]
	agenda?: string
	description?: string
	scheduledStartAt?: string | null
	scheduledEndAt?: string | null
	attendance?: MeetingAttendance
	attendees?: MeetingAttendee[]
}

export function applyOptimisticMeetingPatch(
	state: MeetingSessionState,
	meetingId: string,
	patch: OptimisticMeetingPatch,
): MeetingSessionState {
	const seriesLookup =
		patch.seriesId !== undefined
			? patch.seriesId
				? state.series.find((s) => s.id === patch.seriesId)
				: null
			: undefined

	const patchSummary = <T extends MeetingSummary>(m: T): T => {
		const next: T = { ...m }
		if (patch.mode !== undefined) next.mode = patch.mode
		if (patch.status !== undefined) next.status = patch.status
		if (patch.title !== undefined) next.title = patch.title
		if (patch.scene !== undefined) next.scene = patch.scene
		if (patch.tagIds !== undefined) next.tagIds = [...patch.tagIds]
		if (patch.agenda !== undefined) next.agenda = patch.agenda
		if (patch.description !== undefined) next.description = patch.description
		if (patch.scheduledStartAt !== undefined) {
			next.scheduledStartAt = patch.scheduledStartAt ?? undefined
		}
		if (patch.scheduledEndAt !== undefined) {
			next.scheduledEndAt = patch.scheduledEndAt ?? undefined
		}
		if (patch.attendance !== undefined) next.attendance = patch.attendance
		if (patch.attendees !== undefined) next.attendees = [...patch.attendees]
		if (patch.seriesId !== undefined) {
			next.seriesId = patch.seriesId ?? undefined
			next.seriesName = seriesLookup ? seriesLookup.name : undefined
			next.seriesColor = seriesLookup ? seriesLookup.color : undefined
		}
		return next
	}

	let meetingsChanged = false
	const nextMeetings = state.meetings.map((m) => {
		if (m.id !== meetingId) return m
		meetingsChanged = true
		return patchSummary(m)
	})
	const nextActive =
		state.activeDetail?.id === meetingId ? patchSummary(state.activeDetail) : state.activeDetail
	if (!meetingsChanged && nextActive === state.activeDetail) return state
	return {
		...state,
		meetings: meetingsChanged ? nextMeetings : state.meetings,
		activeDetail: nextActive,
	}
}

export function applyOptimisticActionStatus(
	state: MeetingSessionState,
	meetingId: string,
	actionId: string,
	patch?: boolean | ActionStatusPatch,
): MeetingSessionState {
	const detail = state.activeDetail
	if (!detail || detail.id !== meetingId) return state
	const existingWs = detail.workspace.executiveSummary.actions.find((a) => a.id === actionId)
	const existingNote = detail.notes.actions.find((a) => a.id === actionId)
	const existing = existingNote ?? existingWs
	if (!existing) return state
	const target =
		patch !== undefined
			? normalizeActionStatusTarget(patch)
			: normalizeActionStatusTarget(!existing.done)
	const appliedExisting = applyActionStatusTarget(existing, target)
	if (!appliedExisting.changed) return state

	const wasOpen = isActionOpen(existing)
	const isNowOpen = isActionOpen(appliedExisting.next)
	const delta = wasOpen === isNowOpen ? 0 : isNowOpen ? 1 : -1

	const nextWsActions = detail.workspace.executiveSummary.actions.map((a) =>
		a.id === actionId ? applyActionStatusTarget(a, target).next : a,
	)
	const nextNoteActions = detail.notes.actions.map((a) =>
		a.id === actionId ? applyActionStatusTarget(a, target).next : a,
	)
	return {
		...state,
		openActionsCount: Math.max(0, state.openActionsCount + delta),
		activeDetail: {
			...detail,
			workspace: {
				...detail.workspace,
				executiveSummary: {
					...detail.workspace.executiveSummary,
					actions: nextWsActions,
				},
			},
			notes: {
				...detail.notes,
				actions: nextNoteActions,
			},
		},
	}
}

export function applyOptimisticBatchActionStatus(
	state: MeetingSessionState,
	meetingId: string,
	patch: BatchActionStatusPatch,
	openDeltaHint?: number,
): MeetingSessionState {
	const detail = state.activeDetail
	if (!detail || detail.id !== meetingId) {
		if (!openDeltaHint) return state
		return {
			...state,
			openActionsCount: Math.max(0, state.openActionsCount + openDeltaHint),
		}
	}
	const target = normalizeActionStatusTarget(patch)
	const explicitIds =
		Array.isArray(patch.actionIds) && patch.actionIds.length > 0 ? new Set(patch.actionIds) : null
	const shouldSelect = (item: { id: string; done: boolean; dismissed?: boolean }): boolean => {
		if (explicitIds) return explicitIds.has(item.id)
		if (patch.onlyOpen === true) return isActionOpen(item)
		if (patch.onlyOpen === false) return true
		if (target.done || target.dismissed) return isActionOpen(item)
		if (patch.dismissed === false) return Boolean(item.dismissed)
		return true
	}

	let changed = false
	const openDeltaById = new Map<string, number>()
	const mapList = (list: typeof detail.notes.actions) =>
		list.map((a) => {
			if (!shouldSelect(a)) return a
			const applied = applyActionStatusTarget(a, target)
			if (!applied.changed) return a
			changed = true
			if (!openDeltaById.has(a.id)) {
				const wasOpen = isActionOpen(a)
				const nowOpen = isActionOpen(applied.next)
				openDeltaById.set(a.id, wasOpen === nowOpen ? 0 : nowOpen ? 1 : -1)
			}
			return applied.next
		})

	const nextNoteActions = mapList(detail.notes.actions)
	const nextWsActions = mapList(detail.workspace.executiveSummary.actions)
	if (!changed) return state

	let delta = 0
	for (const d of openDeltaById.values()) delta += d

	return {
		...state,
		openActionsCount: Math.max(0, state.openActionsCount + delta),
		activeDetail: {
			...detail,
			workspace: {
				...detail.workspace,
				executiveSummary: {
					...detail.workspace.executiveSummary,
					actions: nextWsActions,
				},
			},
			notes: {
				...detail.notes,
				actions: nextNoteActions,
			},
		},
	}
}

export function applyOptimisticTranslationPatch(
	state: MeetingSessionState,
	meetingId: string,
	patch: Partial<TranslationSettings>,
): MeetingSessionState {
	const merge = <T extends MeetingSummary>(m: T): T => ({
		...m,
		translation: { ...m.translation, ...patch },
	})
	let changed = false
	const nextMeetings = state.meetings.map((m) => {
		if (m.id !== meetingId) return m
		changed = true
		return merge(m)
	})
	const nextActive =
		state.activeDetail?.id === meetingId ? merge(state.activeDetail) : state.activeDetail
	if (!changed && nextActive === state.activeDetail) return state
	return {
		...state,
		meetings: changed ? nextMeetings : state.meetings,
		activeDetail: nextActive,
	}
}

export function applyOptimisticLiveTranslatePatch(
	state: MeetingSessionState,
	meetingId: string,
	patch: UpdateMeetingLiveTranslateInput,
): MeetingSessionState {
	const meeting =
		state.activeDetail?.id === meetingId
			? state.activeDetail
			: state.meetings.find((m) => m.id === meetingId)
	const cfg = state.settings?.liveTranslate
	const fallbackSource = cfg?.sourceTrack ?? (meeting?.mode === 'mic' ? 'mic' : 'remote')
	const fallbackOutput = cfg?.outputRoute ?? 'auto'
	const current: MeetingLiveTranslateState = state.liveTranslateByMeeting[meetingId] ?? {
		meetingId,
		enabled: Boolean(cfg?.enabledByDefault),
		phase: 'off',
		profile: cfg?.profile ?? 'gemini-4-live-translate',
		voiceName: cfg?.voiceName ?? 'Kore',
		targetLanguage: cfg?.targetLanguage ?? 'zh-CN',
		sourceTrack: fallbackSource,
		effectiveSourceTrack: fallbackSource,
		outputRoute: fallbackOutput,
		activeOutputRoute:
			fallbackOutput === 'helper' || (fallbackOutput === 'auto' && state.helperPlaybackSupported)
				? 'helper'
				: 'browser',
		volume: cfg?.volume ?? 1,
		muted: false,
		latencyMs: null,
		speaking: false,
		level: 0,
		sourceText: '',
		translatedText: '',
		translatedAudioSec: 0,
	}
	const next: MeetingLiveTranslateState = {
		...current,
		...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
		...(patch.profile !== undefined ? { profile: patch.profile } : {}),
		...(patch.voiceName !== undefined ? { voiceName: patch.voiceName } : {}),
		...(patch.targetLanguage !== undefined ? { targetLanguage: patch.targetLanguage } : {}),
		...(patch.sourceTrack !== undefined ? { sourceTrack: patch.sourceTrack } : {}),
		...(patch.outputRoute !== undefined ? { outputRoute: patch.outputRoute } : {}),
		...(patch.volume !== undefined ? { volume: patch.volume } : {}),
		...(patch.muted !== undefined ? { muted: patch.muted } : {}),
		phase:
			patch.enabled === false
				? 'off'
				: patch.enabled === true && current.phase === 'off'
					? 'connecting'
					: current.phase,
	}
	return {
		...state,
		liveTranslateByMeeting: {
			...state.liveTranslateByMeeting,
			[meetingId]: next,
		},
	}
}

export function applyOptimisticTagReorder(
	state: MeetingSessionState,
	ids: readonly string[],
): MeetingSessionState {
	const byId = new Map(state.tags.map((tag) => [tag.id, tag]))
	const ordered: WorkspaceTag[] = []
	for (const id of ids) {
		const found = byId.get(id)
		if (found) {
			ordered.push({ ...found, sortOrder: ordered.length })
			byId.delete(id)
		}
	}
	for (const rest of byId.values()) {
		ordered.push({ ...rest, sortOrder: ordered.length })
	}
	return { ...state, tags: ordered }
}

export function applyOptimisticSpeakerOverride(
	state: MeetingSessionState,
	meetingId: string,
	input: {
		track: AudioTrack
		currentSpeaker?: string
		targetSpeaker: string
		scope?: 'recent_run' | 'all_matching' | 'single_turn' | 'future_only'
		turnId?: string
	},
): MeetingSessionState {
	const cleanTarget = input.targetSpeaker.trim()
	if (!cleanTarget) return state
	let nextState = state
	const interim = state.interimByTrack[input.track]
	if (interim && (!input.currentSpeaker || interim.speaker === input.currentSpeaker)) {
		nextState = {
			...nextState,
			interimByTrack: {
				...nextState.interimByTrack,
				[input.track]: { ...interim, speaker: cleanTarget },
			},
		}
	}
	const detail = nextState.activeDetail
	if (!detail || detail.id !== meetingId || input.scope === 'future_only') {
		return nextState
	}
	let turnsChanged = false
	if (input.scope === 'recent_run' || (!input.scope && !input.turnId)) {
		const nextTurns = [...detail.turns]
		let targetOldSpeaker = input.currentSpeaker?.trim() || ''
		for (let i = nextTurns.length - 1; i >= 0; i--) {
			const turn = nextTurns[i]
			if (!turn || turn.track !== input.track) continue
			if (!targetOldSpeaker) {
				targetOldSpeaker = turn.speaker
			}
			const turnBase = turn.speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
			const oldBase = targetOldSpeaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
			const sameRun =
				turn.speaker === targetOldSpeaker || (Boolean(oldBase) && turnBase === oldBase)
			if (!sameRun) break
			if (turn.speaker !== cleanTarget) {
				nextTurns[i] = { ...turn, speaker: cleanTarget }
				turnsChanged = true
			}
		}
		if (!turnsChanged) return nextState
		return {
			...nextState,
			activeDetail: {
				...detail,
				turns: nextTurns,
			},
		}
	}
	const nextTurns = detail.turns.map((turn) => {
		if (input.scope === 'single_turn' && input.turnId) {
			if (turn.id !== input.turnId) return turn
			turnsChanged = true
			return { ...turn, speaker: cleanTarget }
		}
		if (
			input.scope === 'all_matching' &&
			turn.track === input.track &&
			input.currentSpeaker &&
			turn.speaker === input.currentSpeaker
		) {
			turnsChanged = true
			return { ...turn, speaker: cleanTarget }
		}
		return turn
	})
	if (!turnsChanged) return nextState
	return {
		...nextState,
		activeDetail: {
			...detail,
			turns: nextTurns,
		},
	}
}

export function formatDocumentTitle(options: {
	activeView: AppViewTab
	locale: UiLocale
	activeTitle?: string | null
	settingsTab?: SettingsTab
	liveMeeting?: { title: string; status: 'live' | 'paused' } | null
}): string {
	const { activeView, locale, activeTitle, settingsTab = 'general', liveMeeting } = options
	const en = locale === 'en'
	if (liveMeeting) {
		if (liveMeeting.status === 'live') {
			return en ? `● REC · ${liveMeeting.title} — Rosō` : `● 录制中 · ${liveMeeting.title} — Rosō`
		}
		return en
			? `❚❚ Paused · ${liveMeeting.title} — Rosō`
			: `❚❚ 已暂停 · ${liveMeeting.title} — Rosō`
	}

	switch (activeView) {
		case 'upcoming':
			return en ? 'Upcoming — Rosō' : '待开日程 — Rosō'
		case 'live':
			return en ? 'Live Session — Rosō' : '实时录制 — Rosō'
		case 'meetings':
			return en
				? 'Meetings — Rosō · Meeting Intelligence Workspace'
				: '会议记录 — Rosō · 个人会议智能工作台'
		case 'review': {
			const cleanTitle = activeTitle?.trim()
			if (cleanTitle) {
				return en ? `${cleanTitle} · Meeting Review — Rosō` : `${cleanTitle} · 会议复盘 — Rosō`
			}
			return en ? 'Meeting Review — Rosō' : '会议复盘 — Rosō'
		}
		case 'actions':
			return en ? 'Actions — Rosō' : '行动待办 — Rosō'
		case 'vault-ai': {
			const cleanTitle = activeTitle?.trim()
			if (cleanTitle) {
				return en ? `${cleanTitle} · Vault AI — Rosō` : `${cleanTitle} · 知识库 AI — Rosō`
			}
			return en ? 'Vault AI — Rosō' : '知识库 AI — Rosō'
		}
		case 'people':
			return en ? 'People Directory — Rosō' : '人物目录 — Rosō'
		case 'tags':
			return en ? 'Tags & Series — Rosō' : '标签与系列 — Rosō'
		case 'stats':
			return en ? 'Usage Stats — Rosō' : '用量统计 — Rosō'
		case 'sync':
			return en ? 'Cloud Sync — Rosō' : '云端同步 — Rosō'
		case 'settings':
			switch (settingsTab) {
				case 'models':
					return en ? 'Models & Translation — Rosō' : '模型与翻译 — Rosō'
				case 'audio':
					return en ? 'Speech & Audio — Rosō' : '语音与音频 — Rosō'
				case 'integrations':
					return en ? 'AI Integrations — Rosō' : 'AI 接入 — Rosō'
				default:
					return en ? 'General Settings — Rosō' : '通用设置 — Rosō'
			}
	}
}
