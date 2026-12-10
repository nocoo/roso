import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	AudioIntelHealth,
	AudioTrack,
	LiveWsEvent,
	MeetingDetail,
	MeetingSeries,
	MeetingSummary,
	PluginManifest,
	PluginRunRecord,
	PublicAppSettings,
	SubsystemHealth,
	TimelineNode,
	TranscriptTurn,
	WorkspaceEntity,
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

export interface IdleWarningState {
	meetingId: string
	idleSec: number
	autoEndInSec: number
	autoEndAtMs: number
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
	idleWarning: IdleWarningState | null
	settings: PublicAppSettings | null
	plugins: Array<PluginManifest & { enabled: boolean }>
	pluginRuns: PluginRunRecord[]
	glossary: string[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	selectedTagId: string | null
	helperReachable: boolean
	audioIntelHealth: AudioIntelHealth | null
	telemetry: AiTelemetryEntry[]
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
		idleWarning: null,
		settings: null,
		plugins: [],
		pluginRuns: [],
		glossary: [],
		tags: [],
		series: [],
		selectedTagId: null,
		helperReachable: false,
		audioIntelHealth: null,
		telemetry: [],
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
			`${m.title} ${m.scene} ${m.description} ${m.seriesName ?? ''} ${m.snippet} ${m.overview} ${m.decisions.join(' ')}`.toLowerCase()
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
		rosoProgress: _rp,
		...summary
	} = detail
	const exists = state.meetings.some((m) => m.id === summary.id)
	const nextMeetings = exists
		? state.meetings.map((m) => (m.id === summary.id ? summary : m))
		: [summary, ...state.meetings]

	const sameMeeting = state.activeMeetingId === detail.id
	const keepIdleWarning =
		state.idleWarning && state.idleWarning.meetingId === detail.id && detail.status === 'live'
			? state.idleWarning
			: null
	return {
		...state,
		activeView: switchView ?? state.activeView,
		meetings: nextMeetings,
		activeMeetingId: detail.id,
		activeDetail: detail,
		idleWarning: keepIdleWarning,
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
			idleWarning: state.idleWarning?.meetingId === meetingId ? null : state.idleWarning,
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
		idleWarning: state.idleWarning?.meetingId === meetingId ? null : state.idleWarning,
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
			const clearWarning =
				state.idleWarning?.meetingId === event.meeting.id && event.meeting.status !== 'live'
			return {
				...state,
				meetings: nextMeetings,
				activeDetail: nextDetail,
				idleWarning: clearWarning ? null : state.idleWarning,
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
				idleWarning: state.idleWarning?.meetingId === event.meetingId ? null : state.idleWarning,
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
		case 'meeting_auto_ended': {
			return {
				...state,
				idleWarning: state.idleWarning?.meetingId === event.meetingId ? null : state.idleWarning,
			}
		}
		case 'telemetry_event': {
			return {
				...state,
				telemetry: mergeTelemetryEntries(state.telemetry, [event.entry]),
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
		jev: SubsystemNodeSummary
		audioIntel: SubsystemNodeSummary
	}
	categoryStats: Record<AiTelemetryKind, TelemetryCategoryStats>
	latestEntry: AiTelemetryEntry | null
	anyBusy: boolean
	hasError: boolean
	activeSessions: number
}

const TELEMETRY_KINDS: readonly AiTelemetryKind[] = [
	'jev',
	'stt',
	'diarization',
	'audio_jev',
	'workspace',
	'translation',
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
}): SystemMonitorSummary {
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
		(isMaiStt ? Boolean(input.settings.stt.maiHost.trim()) : Boolean(input.settings.stt.hasApiKey))
	const sttError = categoryStats.stt.latest?.status === 'error'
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
	const llmError = llmLatest?.status === 'error'
	const shortModel = (input.settings?.llm.model || 'workflow').split('/').pop() || 'workflow'

	const trRunning = categoryStats.translation.running > 0
	const trError = categoryStats.translation.latest?.status === 'error'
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
	const trLabel = trRunning ? '翻译中' : trError ? '异常' : trActive ? '就绪' : '待命'

	const jevLatest = categoryStats.jev.latest
	const jevRunning = categoryStats.jev.running > 0
	let jevStatus: SubsystemHealth = isMockStt ? 'idle' : 'ok'
	let jevLabel = isMockStt ? '模拟跳过' : '待命'
	if (jevRunning) {
		jevStatus = 'busy'
		jevLabel = '评估中'
	} else if (jevLatest) {
		if (jevLatest.status === 'wait') {
			jevStatus = 'busy'
			jevLabel = '暂不分段'
		} else if (jevLatest.status === 'split') {
			jevStatus = 'ok'
			jevLabel = '已分段'
		} else if (jevLatest.status === 'fallback') {
			jevStatus = 'error'
			jevLabel = '兜底分段'
		}
	}

	const audioIntelEnabled = Boolean(
		input.settings?.audioIntel.enabled && input.settings.audioIntel.profile !== 'off',
	)
	const diarRunning =
		categoryStats.diarization.running > 0 ||
		categoryStats.audio_jev.running > 0 ||
		(input.audioIntelHealth?.diarization.activeSessions ?? 0) > 0
	const diarError =
		categoryStats.diarization.latest?.status === 'error' ||
		categoryStats.audio_jev.latest?.status === 'error'
	let audioIntelNode: SubsystemNodeSummary
	if (!audioIntelEnabled) {
		audioIntelNode = { status: 'idle', label: '未开启', meta: 'off' }
	} else if (input.audioIntelHealth?.reachable) {
		const totalVram = Math.round(
			(input.audioIntelHealth.diarization.vramMb || 0) +
				(input.audioIntelHealth.audioJev.vramMb || 0),
		)
		const vramLabel =
			totalVram >= 1024
				? `${(totalVram / 1024).toFixed(1)}GB`
				: totalVram > 0
					? `${totalVram}MB`
					: input.audioIntelHealth.profile
		const audioJevBusy = categoryStats.audio_jev.running > 0
		audioIntelNode = {
			status: diarError ? 'error' : diarRunning ? 'busy' : 'ok',
			label: diarError ? '异常' : audioJevBusy ? '语调分析' : diarRunning ? '分离中' : '就绪',
			meta: vramLabel,
		}
	} else if (input.audioIntelHealth) {
		audioIntelNode = { status: 'error', label: '未连接', meta: ':57068' }
	} else {
		audioIntelNode = { status: 'idle', label: '探测中', meta: ':57068' }
	}
	const audioIntelError = audioIntelEnabled && audioIntelNode.status === 'error'

	const anyBusy =
		llmRunning ||
		trRunning ||
		jevRunning ||
		sttRunning ||
		diarRunning ||
		input.telemetry.some((t) => t.status === 'running')
	const hasError =
		Boolean(input.daemonError) || sttError || llmError || trError || !sttReady || audioIntelError

	return {
		subsystems: {
			daemon: {
				status: input.daemonError ? 'error' : 'ok',
				label: input.daemonError ? 'Daemon 异常' : 'Daemon 运行中',
				meta: 'SQLite',
			},
			helper: {
				status: input.helperReachable ? 'ok' : 'idle',
				label: input.helperReachable ? '已连接' : '待命',
				meta: ':47068',
			},
			stt: {
				status: sttError || !sttReady ? 'error' : sttRunning || activeSessions > 0 ? 'busy' : 'ok',
				label: sttError ? '流异常' : !sttReady ? '未配置' : activeSessions > 0 ? '流式' : '就绪',
				meta: isMockStt ? 'Mock' : isMaiStt ? 'MAI' : 'Gemini',
			},
			llm: {
				status: llmRunning ? 'busy' : llmError ? 'error' : 'ok',
				label: llmRunning ? '运行中' : llmError ? '异常' : '就绪',
				meta: shortModel,
			},
			translation: {
				status: trStatus,
				label: trLabel,
				meta: shortTrModel,
			},
			jev: {
				status: jevStatus,
				label: jevLabel,
				meta: 'jev',
			},
			audioIntel: audioIntelNode,
		},
		categoryStats,
		latestEntry: input.telemetry[0] ?? null,
		anyBusy,
		hasError,
		activeSessions,
	}
}

export type LiveStageModelState = 'busy' | 'ok' | 'wait' | 'error' | 'idle'

export type LiveAgentCapsuleKey =
	| 'stt'
	| 'diarization'
	| 'audio_jev'
	| 'jev'
	| 'workspace'
	| 'translation'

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
	jev: LiveStageModelChip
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
}): LiveStageModelsSummary {
	let latestStt: AiTelemetryEntry | undefined
	let latestDiarization: AiTelemetryEntry | undefined
	let latestAudioJev: AiTelemetryEntry | undefined
	let latestJev: AiTelemetryEntry | undefined
	let latestWorkspace: AiTelemetryEntry | undefined
	let latestTranslation: AiTelemetryEntry | undefined
	for (const entry of input.telemetry) {
		if (entry.kind === 'stt' && !latestStt) latestStt = entry
		else if (entry.kind === 'diarization' && !latestDiarization) latestDiarization = entry
		else if (entry.kind === 'audio_jev' && !latestAudioJev) latestAudioJev = entry
		else if (entry.kind === 'jev' && !latestJev) latestJev = entry
		else if (entry.kind === 'workspace' && !latestWorkspace) latestWorkspace = entry
		else if (entry.kind === 'translation' && !latestTranslation) latestTranslation = entry
		if (
			latestStt &&
			latestDiarization &&
			latestAudioJev &&
			latestJev &&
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
			? input.settings?.stt.maiStreamingDeployment ||
				latestStt?.model ||
				'mai-transcribe-2-streaming'
			: input.settings?.stt.streamingModel || latestStt?.model || 'gemini-3.5-transcribe-live'
	let sttState: LiveStageModelState = 'ok'
	let sttStatusText = '监听中'
	if (input.paused) {
		sttState = 'idle'
		sttStatusText = '已暂停'
	} else if (latestStt?.status === 'error') {
		sttState = 'error'
		sttStatusText = '流异常'
	} else if (latestStt?.status === 'running' || input.interimActive || input.audioActive) {
		sttState = 'busy'
		sttStatusText = '实时识别中'
	}

	const audioIntelOn = Boolean(
		input.settings?.audioIntel.enabled && input.settings.audioIntel.profile !== 'off',
	)
	let diarizationChip: LiveStageModelChip | undefined
	if (audioIntelOn && input.settings) {
		const rawDiarModel =
			latestDiarization?.model ||
			input.audioIntelHealth?.diarization.model ||
			input.settings.audioIntel.diarizationModel ||
			'Nemotron-3-Diarization-8bit'
		const diarModel = rawDiarModel.split('/').pop() || rawDiarModel
		let diarState: LiveStageModelState = 'ok'
		let diarStatusText = '就绪'
		let diarDetail = latestDiarization?.label || '本地声纹说话人分离'
		if (input.paused) {
			diarState = 'idle'
			diarStatusText = '已暂停'
			diarDetail = '音频推流已挂起'
		} else if (
			(input.audioIntelHealth && !input.audioIntelHealth.reachable) ||
			latestDiarization?.status === 'error'
		) {
			diarState = 'error'
			diarStatusText = '异常'
			diarDetail = latestDiarization?.label || input.audioIntelHealth?.error || 'Sidecar 未连接'
		} else if (
			latestDiarization?.status === 'running' ||
			(input.remoteAudioActive ?? input.audioActive)
		) {
			diarState = 'busy'
			diarStatusText = '声纹追踪中'
		}
		const diarVram = input.audioIntelHealth?.diarization.vramMb
		diarizationChip = {
			key: 'diarization',
			telemetryKind: 'diarization',
			label: '声纹',
			title: '说话人分离 Agent',
			model: diarModel,
			state: diarState,
			statusText: diarStatusText,
			detail: diarDetail,
			meta: diarVram ? `${Math.round(diarVram)} MB VRAM` : 'Ultra-RT · 0.64s',
		}
	}

	let audioJevChip: LiveStageModelChip | undefined
	if (
		audioIntelOn &&
		input.settings &&
		(input.settings.audioIntel.profile === 'lite' || input.settings.audioIntel.profile === 'full')
	) {
		const rawJevAudioModel =
			latestAudioJev?.model ||
			input.audioIntelHealth?.audioJev.model ||
			input.settings.audioIntel.audioJevModel ||
			'Qwen-Audio-3.1-Jev-MLX-4bit'
		const jevAudioModel = rawJevAudioModel.split('/').pop() || rawJevAudioModel
		let audioJevState: LiveStageModelState = 'ok'
		let audioJevStatus = input.audioIntelHealth?.audioJev.loaded ? '热态就绪' : '按需待命'
		let audioJevDetail = latestAudioJev?.detail || latestAudioJev?.label || '逐句分析情绪与冲突倾向'
		if (input.paused) {
			audioJevState = 'idle'
			audioJevStatus = '已暂停'
		} else if (
			(input.audioIntelHealth &&
				(!input.audioIntelHealth.reachable || !input.audioIntelHealth.audioJev.ready)) ||
			latestAudioJev?.status === 'error'
		) {
			audioJevState = 'error'
			audioJevStatus = '未就绪'
			audioJevDetail = latestAudioJev?.detail || 'Audio-Jev 不可用'
		} else if (latestAudioJev?.status === 'running') {
			audioJevState = 'busy'
			audioJevStatus = '分析中'
		} else if (latestAudioJev?.status === 'fallback') {
			audioJevState = 'wait'
			audioJevStatus = '冲突预警'
		}
		const jevVram = input.audioIntelHealth?.audioJev.vramMb ?? 0
		audioJevChip = {
			key: 'audio_jev',
			telemetryKind: 'audio_jev',
			label: '语调',
			title: 'Audio-Jev 情绪分析 Agent',
			model: jevAudioModel,
			state: audioJevState,
			statusText: audioJevStatus,
			detail: audioJevDetail,
			meta:
				jevVram >= 1024
					? `${(jevVram / 1024).toFixed(1)} GB VRAM`
					: input.audioIntelHealth?.audioJev.loaded
						? '已加载'
						: `档位 ${input.settings.audioIntel.profile}`,
		}
	}

	const jevModel =
		latestJev?.model || input.settings?.stt.segmentationModel || 'typesafe/jev-latest'
	let jevState: LiveStageModelState = 'idle'
	let jevStatusText = isMockStt ? '模拟模式' : '待命'
	let jevDetail = isMockStt ? '本地模拟分段' : '句末确认后评估语义分段'
	if (input.paused) {
		jevState = 'idle'
		jevStatusText = '已暂停'
	} else if (latestJev) {
		if (latestJev.status === 'running') {
			jevState = 'busy'
			jevStatusText = '评估中'
			jevDetail = latestJev.label || '评估句末分段…'
		} else if (latestJev.status === 'wait') {
			jevState = 'wait'
			jevStatusText = '暂不分段'
			jevDetail = latestJev.detail || latestJev.label || '等待更多上下文'
		} else if (latestJev.status === 'split' || latestJev.status === 'ok') {
			jevState = 'ok'
			jevStatusText = '已分段'
			jevDetail = latestJev.detail || latestJev.label || '确认分段'
		} else if (latestJev.status === 'fallback' || latestJev.status === 'error') {
			jevState = 'error'
			jevStatusText = '兜底分段'
			jevDetail = latestJev.detail || latestJev.label || '兜底切分'
		}
	}

	const llmModel = input.settings?.llm.model || latestWorkspace?.model || 'group/workflow'
	const wsBusy = Boolean(input.aiStatus?.busy || latestWorkspace?.status === 'running')
	const wsError = latestWorkspace?.status === 'error'
	let wsState: LiveStageModelState = 'ok'
	let wsStatusText = input.aiStatus?.label || '监听中'
	if (input.paused) {
		wsState = 'idle'
		wsStatusText = '已暂停整理'
	} else if (wsBusy) {
		wsState = 'busy'
		wsStatusText = input.aiStatus?.label || '整理中…'
	} else if (wsError) {
		wsState = 'error'
		wsStatusText = '整理异常'
	} else if (input.aiStatus && input.aiStatus.countdown > 0) {
		wsStatusText = `监听中 · ${input.aiStatus.countdown}s`
	}

	const translationModel =
		latestTranslation?.model || input.settings?.translationLlm.model || 'group/coding'
	let translationState: LiveStageModelState = 'idle'
	let translationStatusText = '已关闭'
	if (!input.translateEnabled || input.paused) {
		translationState = 'idle'
		translationStatusText = input.paused ? '已暂停' : '已关闭'
	} else if (latestTranslation?.status === 'running') {
		translationState = 'busy'
		translationStatusText = '翻译中'
	} else if (latestTranslation?.status === 'error') {
		translationState = 'error'
		translationStatusText = '翻译异常'
	} else {
		translationState = 'ok'
		translationStatusText = '就绪'
	}

	return {
		stt: {
			key: 'stt',
			telemetryKind: 'stt',
			label: '转录',
			title: '流式语音转录 Agent',
			model: sttModel,
			state: sttState,
			statusText: sttStatusText,
			detail: latestStt?.detail || latestStt?.label || '实时流式语音识别',
			meta: isMockStt ? 'Mock' : isMaiStt ? 'Entra ID · 16kHz' : '16kHz PCM',
		},
		...(diarizationChip ? { diarization: diarizationChip } : {}),
		...(audioJevChip ? { audioJev: audioJevChip } : {}),
		jev: {
			key: 'jev',
			telemetryKind: 'jev',
			label: '分段',
			title: 'Jev 语义分段 Agent',
			model: jevModel,
			state: jevState,
			statusText: jevStatusText,
			detail: jevDetail,
			meta: '句号确认 + 语义兜底',
		},
		workspace: {
			key: 'workspace',
			telemetryKind: 'workspace',
			label: '整理',
			title: 'Rosō Live Workspace Agent',
			model: llmModel,
			state: wsState,
			statusText: wsStatusText,
			detail: latestWorkspace?.detail || latestWorkspace?.label || '周期性增量梳理与结构化',
			meta:
				input.aiStatus && !input.paused && input.aiStatus.countdown > 0
					? `距下轮整理 ${input.aiStatus.countdown}s`
					: 'AI 单写者',
		},
		translation: {
			key: 'translation',
			telemetryKind: 'translation',
			label: '翻译',
			title: '并行实时翻译 Agent',
			model: translationModel,
			state: translationState,
			statusText: translationStatusText,
			detail: latestTranslation?.detail || latestTranslation?.label || '定稿句异步并行翻译',
			meta: input.translateEnabled ? '并行队列' : '待命',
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
