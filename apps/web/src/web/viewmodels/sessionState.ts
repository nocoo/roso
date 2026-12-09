import type {
	LiveWsEvent,
	MeetingDetail,
	MeetingSeries,
	MeetingSummary,
	PluginManifest,
	PluginRunRecord,
	PublicAppSettings,
	TranscriptTurn,
	WorkspaceTag,
} from '../../shared/types.ts'

export type AppViewTab = 'meetings' | 'live' | 'review' | 'tags' | 'settings'

export interface StreamChunk {
	id: number
	text: string
}

export function reconcileStreamChunks(
	prevChunks: readonly StreamChunk[],
	nextText: string,
	nextId: () => number,
): StreamChunk[] {
	if (!nextText) return []
	const prevText = prevChunks.map((c) => c.text).join('')
	if (prevText === nextText) return [...prevChunks]
	if (nextText.startsWith(prevText)) {
		const added = nextText.slice(prevText.length)
		return [...prevChunks, { id: nextId(), text: added }]
	}

	let lcp = 0
	const maxLen = Math.min(prevText.length, nextText.length)
	while (lcp < maxLen && prevText.charCodeAt(lcp) === nextText.charCodeAt(lcp)) {
		lcp++
	}

	const kept: StreamChunk[] = []
	let offset = 0
	for (const chunk of prevChunks) {
		const end = offset + chunk.text.length
		if (end <= lcp) {
			kept.push(chunk)
		} else if (offset < lcp) {
			kept.push({ id: chunk.id, text: chunk.text.slice(0, lcp - offset) })
			break
		} else {
			break
		}
		offset = end
	}

	const suffix = nextText.slice(lcp)
	if (suffix) {
		kept.push({ id: nextId(), text: suffix })
	}
	return kept
}

export interface MeetingSessionState {
	activeView: AppViewTab
	meetings: MeetingSummary[]
	activeMeetingId: string | null
	activeDetail: MeetingDetail | null
	interimByTrack: Partial<Record<'mic' | 'remote', TranscriptTurn>>
	interimChunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	interimHypothesisChunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	chunkSeq: number
	recentCommittedTurnIds: string[]
	audioLevels: { mic: number; remote: number }
	aiStatus: {
		busy: boolean
		label: string
		countdown: number
		focusId?: string
		toolLabel?: string
	}
	settings: PublicAppSettings | null
	plugins: Array<PluginManifest & { enabled: boolean }>
	pluginRuns: PluginRunRecord[]
	glossary: string[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	selectedTagId: string | null
	helperReachable: boolean
}

export function createInitialSessionState(): MeetingSessionState {
	return {
		activeView: 'meetings',
		meetings: [],
		activeMeetingId: null,
		activeDetail: null,
		interimByTrack: {},
		interimChunksByTrack: {},
		interimHypothesisChunksByTrack: {},
		chunkSeq: 0,
		recentCommittedTurnIds: [],
		audioLevels: { mic: 0, remote: 0 },
		aiStatus: {
			busy: false,
			label: '待命',
			countdown: 15,
		},
		settings: null,
		plugins: [],
		pluginRuns: [],
		glossary: [],
		tags: [],
		series: [],
		selectedTagId: null,
		helperReachable: false,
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
	options?: { query?: string; tagId?: string | null; seriesId?: string | null },
): MeetingSummary[] {
	const q = options?.query?.trim().toLowerCase() ?? ''
	return meetings.filter((m) => {
		if (options?.tagId && !m.tagIds.includes(options.tagId)) return false
		if (options?.seriesId && m.seriesId !== options.seriesId) return false
		if (!q) return true
		const hay =
			`${m.title} ${m.scene} ${m.seriesName ?? ''} ${m.snippet} ${m.overview} ${m.decisions.join(' ')}`.toLowerCase()
		return hay.includes(q)
	})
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
		pluginRuns: _p,
		hasAudio: _h,
		...summary
	} = detail
	const exists = state.meetings.some((m) => m.id === summary.id)
	const nextMeetings = exists
		? state.meetings.map((m) => (m.id === summary.id ? summary : m))
		: [summary, ...state.meetings]

	const sameMeeting = state.activeMeetingId === detail.id
	return {
		...state,
		activeView: switchView ?? state.activeView,
		meetings: nextMeetings,
		activeMeetingId: detail.id,
		activeDetail: detail,
		interimByTrack: sameMeeting ? state.interimByTrack : {},
		interimChunksByTrack: sameMeeting ? state.interimChunksByTrack : {},
		interimHypothesisChunksByTrack: sameMeeting ? state.interimHypothesisChunksByTrack : {},
		recentCommittedTurnIds: sameMeeting ? state.recentCommittedTurnIds : [],
	}
}

export function applyTranscriptTurn(
	state: MeetingSessionState,
	meetingId: string,
	turn: TranscriptTurn,
): MeetingSessionState {
	if (state.activeDetail?.id !== meetingId) return state

	if (!turn.final) {
		let seq = state.chunkSeq
		const confirmedSource = turn.confirmedText !== undefined ? turn.confirmedText : turn.text
		const hypothesisSource = turn.hypothesisText ?? ''
		const prevChunks = state.interimChunksByTrack[turn.track] ?? []
		const nextChunks = reconcileStreamChunks(prevChunks, confirmedSource, () => {
			seq += 1
			return seq
		})
		const prevHypChunks = state.interimHypothesisChunksByTrack[turn.track] ?? []
		const nextHypChunks = reconcileStreamChunks(prevHypChunks, hypothesisSource, () => {
			seq += 1
			return seq
		})
		return {
			...state,
			chunkSeq: seq,
			interimByTrack: {
				...state.interimByTrack,
				[turn.track]: turn,
			},
			interimChunksByTrack: {
				...state.interimChunksByTrack,
				[turn.track]: nextChunks,
			},
			interimHypothesisChunksByTrack: {
				...state.interimHypothesisChunksByTrack,
				[turn.track]: nextHypChunks,
			},
		}
	}

	const nextInterim = { ...state.interimByTrack }
	delete nextInterim[turn.track]
	const nextInterimChunks = { ...state.interimChunksByTrack }
	delete nextInterimChunks[turn.track]
	const nextInterimHypothesisChunks = { ...state.interimHypothesisChunksByTrack }
	delete nextInterimHypothesisChunks[turn.track]

	const turns = state.activeDetail.turns
	const existingIdx = turns.findIndex((t) => t.id === turn.id)
	const nextTurns =
		existingIdx >= 0 ? turns.map((t, idx) => (idx === existingIdx ? turn : t)) : [...turns, turn]
	const nextRecent =
		existingIdx >= 0
			? state.recentCommittedTurnIds
			: [...state.recentCommittedTurnIds.slice(-3), turn.id]

	return {
		...state,
		interimByTrack: nextInterim,
		interimChunksByTrack: nextInterimChunks,
		interimHypothesisChunksByTrack: nextInterimHypothesisChunks,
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
		case 'transcript_interim':
		case 'transcript_committed': {
			return applyTranscriptTurn(state, event.meetingId, event.turn)
		}
		case 'transcript_updated': {
			const nextGlossary = event.glossaryAdds?.length
				? [...new Set([...state.glossary, ...event.glossaryAdds])]
				: state.glossary
			if (state.activeDetail?.id !== event.meetingId) {
				return { ...state, glossary: nextGlossary }
			}
			return {
				...state,
				glossary: nextGlossary,
				activeDetail: {
					...state.activeDetail,
					turns: event.turns,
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
			const rank = { pending: 0, revising: 1, applied: 2 } as const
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
							seriesId: event.meeting.seriesId,
							seriesName: event.meeting.seriesName,
							tagIds: event.meeting.tagIds,
							status: event.meeting.status,
							durationSec: event.meeting.durationSec,
							translation: event.meeting.translation,
							languages: event.meeting.languages,
							updatedAt: event.meeting.updatedAt,
						}
					: state.activeDetail
			const clearInterim =
				state.activeDetail?.id === event.meeting.id &&
				(event.meeting.status === 'paused' || event.meeting.status === 'completed')
			return {
				...state,
				meetings: nextMeetings,
				activeDetail: nextDetail,
				...(clearInterim
					? {
							interimByTrack: {},
							interimChunksByTrack: {},
							interimHypothesisChunksByTrack: {},
						}
					: {}),
			}
		}
		case 'meeting_deleted': {
			const nextMeetings = state.meetings.filter((m) => m.id !== event.meetingId)
			const removedActive = state.activeMeetingId === event.meetingId
			if (!removedActive) {
				return {
					...state,
					meetings: nextMeetings,
				}
			}
			return {
				...state,
				meetings: nextMeetings,
				activeMeetingId: nextMeetings[0]?.id ?? null,
				activeDetail: null,
				interimByTrack: {},
				interimChunksByTrack: {},
				interimHypothesisChunksByTrack: {},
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
			return {
				...state,
				series: event.series,
			}
		}
		case 'notes_updated': {
			if (state.activeDetail?.id !== event.meetingId) return state
			return {
				...state,
				activeDetail: {
					...state.activeDetail,
					notes: event.notes,
					overview: event.notes.overview || state.activeDetail.overview,
				},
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
	}
}
