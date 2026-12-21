import type {
	AudioTrack,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	MeetingAudioInfo,
	TranscriptTurn,
} from '../../shared/types.ts'

export type MultiAsrEngineStatus = 'idle' | 'running' | 'done' | 'error' | 'aborted'

export interface MultiAsrEngineRun {
	engine: ComputeTranscribeEngine
	status: MultiAsrEngineStatus
	result?: ComputeTranscribeResult
	error?: string
	elapsedMs?: number
}

export interface MultiAsrSessionState {
	meetingId: string
	audioInfo: MeetingAudioInfo | null
	track: AudioTrack
	audioEtag: string | null
	pinnedTranscriptRevision: number
	selectedEngines: ComputeTranscribeEngine[]
	runs: Partial<Record<ComputeTranscribeEngine, MultiAsrEngineRun>>
	fusionStatus: 'idle' | 'running' | 'done' | 'error'
	fusedTurns: TranscriptTurn[] | null
	fusionFallbackUsed: boolean
	fusionError: string | null
	applying: boolean
	staleConflictRevision: number | null
}

export type MultiAsrAction =
	| { type: 'select_track'; track: AudioTrack }
	| { type: 'toggle_engine'; engine: ComputeTranscribeEngine }
	| { type: 'start_run'; engines: ComputeTranscribeEngine[] }
	| {
			type: 'engine_done'
			engine: ComputeTranscribeEngine
			result: ComputeTranscribeResult
			elapsedMs: number
	  }
	| { type: 'engine_error'; engine: ComputeTranscribeEngine; error: string; elapsedMs: number }
	| { type: 'engine_aborted'; engine: ComputeTranscribeEngine; elapsedMs: number }
	| { type: 'fusion_start' }
	| { type: 'fusion_done'; turns: TranscriptTurn[]; fallbackUsed: boolean }
	| { type: 'fusion_error'; error: string }
	| { type: 'set_applying'; applying: boolean }
	| { type: 'set_stale_conflict'; currentRevision: number }
	| { type: 'refresh_pinned_revision'; revision: number }

export const MAX_ASR_DIFF_DOC_BYTES = 120 * 1024

export function getEngineResidencyBadge(engine: ComputeTranscribeEngine): {
	isLocal: boolean
	labelZh: string
	labelEn: string
	displayName: string
} {
	if (engine === 'kiwy') {
		return {
			isLocal: true,
			labelZh: '本机',
			labelEn: 'Local',
			displayName: 'Kiwy (Local)',
		}
	}
	if (engine === 'mai') {
		return {
			isLocal: false,
			labelZh: '云端网关',
			labelEn: 'Cloud',
			displayName: 'Larky MAI',
		}
	}
	return {
		isLocal: false,
		labelZh: '云端网关',
		labelEn: 'Cloud',
		displayName: 'Gemini Batch',
	}
}

function pickInitialTrack(audioInfo: MeetingAudioInfo | null): {
	track: AudioTrack
	audioEtag: string | null
} {
	if (!audioInfo) return { track: 'remote', audioEtag: null }
	const remote = audioInfo.tracks.find((t) => t.track === 'remote')
	const mic = audioInfo.tracks.find((t) => t.track === 'mic')
	if (remote?.transcribable) {
		return { track: 'remote', audioEtag: remote.audioEtag ?? null }
	}
	if (mic?.transcribable) {
		return { track: 'mic', audioEtag: mic.audioEtag ?? null }
	}
	return {
		track: remote?.available ? 'remote' : 'mic',
		audioEtag: (remote?.available ? remote.audioEtag : mic?.audioEtag) ?? null,
	}
}

export function createInitialMultiAsrState(
	meetingId: string,
	audioInfo: MeetingAudioInfo | null,
	transcriptRevision: number,
): MultiAsrSessionState {
	const picked = pickInitialTrack(audioInfo)
	const configured = audioInfo?.configuredEngines ?? []
	const defaultSelected = configured.length > 0 ? [...configured] : []
	return {
		meetingId,
		audioInfo,
		track: picked.track,
		audioEtag: picked.audioEtag,
		pinnedTranscriptRevision: transcriptRevision,
		selectedEngines: defaultSelected,
		runs: {},
		fusionStatus: 'idle',
		fusedTurns: null,
		fusionFallbackUsed: false,
		fusionError: null,
		applying: false,
		staleConflictRevision: null,
	}
}

export function reduceMultiAsrState(
	state: MultiAsrSessionState,
	action: MultiAsrAction,
): MultiAsrSessionState {
	switch (action.type) {
		case 'select_track': {
			if (action.track === state.track) return state
			const descriptor = state.audioInfo?.tracks.find((t) => t.track === action.track)
			return {
				...state,
				track: action.track,
				audioEtag: descriptor?.audioEtag ?? null,
				runs: {},
				fusionStatus: 'idle',
				fusedTurns: null,
				fusionFallbackUsed: false,
				fusionError: null,
				staleConflictRevision: null,
			}
		}
		case 'toggle_engine': {
			const exists = state.selectedEngines.includes(action.engine)
			const next = exists
				? state.selectedEngines.filter((e) => e !== action.engine)
				: [...state.selectedEngines, action.engine]
			return { ...state, selectedEngines: next }
		}
		case 'start_run': {
			const nextRuns: Partial<Record<ComputeTranscribeEngine, MultiAsrEngineRun>> = {}
			for (const eng of action.engines) {
				nextRuns[eng] = { engine: eng, status: 'running' }
			}
			return {
				...state,
				runs: nextRuns,
				fusionStatus: 'idle',
				fusedTurns: null,
				fusionFallbackUsed: false,
				fusionError: null,
				staleConflictRevision: null,
			}
		}
		case 'engine_done': {
			return {
				...state,
				audioEtag: action.result.audioEtag || state.audioEtag,
				runs: {
					...state.runs,
					[action.engine]: {
						engine: action.engine,
						status: 'done',
						result: action.result,
						elapsedMs: action.elapsedMs,
					},
				},
			}
		}
		case 'engine_error': {
			return {
				...state,
				runs: {
					...state.runs,
					[action.engine]: {
						engine: action.engine,
						status: 'error',
						error: action.error,
						elapsedMs: action.elapsedMs,
					},
				},
			}
		}
		case 'engine_aborted': {
			return {
				...state,
				runs: {
					...state.runs,
					[action.engine]: {
						engine: action.engine,
						status: 'aborted',
						elapsedMs: action.elapsedMs,
					},
				},
			}
		}
		case 'fusion_start': {
			return {
				...state,
				fusionStatus: 'running',
				fusionError: null,
				staleConflictRevision: null,
			}
		}
		case 'fusion_done': {
			return {
				...state,
				fusionStatus: 'done',
				fusedTurns: action.turns,
				fusionFallbackUsed: action.fallbackUsed,
				fusionError: null,
			}
		}
		case 'fusion_error': {
			return {
				...state,
				fusionStatus: 'error',
				fusionError: action.error,
			}
		}
		case 'set_applying': {
			return { ...state, applying: action.applying }
		}
		case 'set_stale_conflict': {
			return {
				...state,
				applying: false,
				staleConflictRevision: action.currentRevision,
			}
		}
		case 'refresh_pinned_revision': {
			return {
				...state,
				pinnedTranscriptRevision: action.revision,
				staleConflictRevision: null,
			}
		}
	}
}

function formatClock(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000))
	const mins = Math.floor(totalSec / 60)
	const secs = totalSec % 60
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function phrasesToTrackTurns(
	track: AudioTrack,
	engine: ComputeTranscribeEngine,
	phrases: readonly ComputeTranscribePhrase[],
	existingTurns: readonly TranscriptTurn[],
): TranscriptTurn[] {
	const sameTrack = existingTurns.filter((t) => t.track === track)
	return phrases
		.filter((p) => p.text.trim().length > 0)
		.map((p, idx) => {
			const startMs = Math.max(0, Math.round(p.startMs))
			const endMs = Math.max(startMs, Math.round(p.endMs))
			let speaker = track === 'mic' ? '我' : `远端-${Math.max(1, p.speaker)}`
			let bestOverlap = 0
			for (const turn of sameTrack) {
				const overlap = Math.min(endMs, turn.endMs) - Math.max(startMs, turn.startMs)
				if (overlap > bestOverlap) {
					bestOverlap = overlap
					speaker = turn.speaker
				}
			}
			return {
				id: `asr-${engine}-${track}-${idx + 1}`,
				at: formatClock(startMs),
				track,
				speaker,
				text: p.text.trim(),
				startMs,
				endMs,
				final: true,
				refined: true,
			}
		})
}

export function mergeTrackTurnsIntoFullSnapshot(
	allTurns: readonly TranscriptTurn[],
	track: AudioTrack,
	replacementTrackTurns: readonly TranscriptTurn[],
): TranscriptTurn[] {
	const otherTrackTurns = allTurns.filter((t) => t.track !== track)
	const merged = [...otherTrackTurns, ...replacementTrackTurns]
	merged.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id))
	return merged
}

export function validateFusedTrackTurns(turns: readonly TranscriptTurn[]): {
	valid: boolean
	reason?: string
} {
	if (turns.length === 0) {
		return { valid: false, reason: 'No transcript turns produced' }
	}
	for (let i = 0; i < turns.length; i += 1) {
		const t = turns[i]
		if (!t) continue
		if (!t.text.trim()) return { valid: false, reason: `Empty text at turn #${i + 1}` }
		if (!Number.isFinite(t.startMs) || !Number.isFinite(t.endMs) || t.startMs < 0) {
			return { valid: false, reason: `Invalid timestamp at turn #${i + 1}` }
		}
		if (t.endMs < t.startMs) {
			return { valid: false, reason: `endMs < startMs at turn #${i + 1}` }
		}
	}
	return { valid: true }
}

export function buildAsrDiffMarkdown(input: {
	meetingTitle: string
	track: AudioTrack
	audioEtag: string | null
	baseTurns: readonly TranscriptTurn[]
	results: readonly ComputeTranscribeResult[]
}): string {
	const baseTrack = input.baseTurns.filter((t) => t.track === input.track)
	const lines: string[] = [
		`# Secondary ASR Comparison — ${input.meetingTitle}`,
		'',
		`- **Track**: \`${input.track}\``,
		...(input.audioEtag ? [`- **Audio ETag**: \`${input.audioEtag}\``] : []),
		`- **Engines**: ${input.results.map((r) => `\`${r.engine}\` (${r.phrases.length} phrases)`).join(', ')}`,
		'',
		`## Baseline Live Transcript (${baseTrack.length} turns)`,
		'',
	]

	for (const turn of baseTrack) {
		lines.push(`- \`${turn.at}\` **${turn.speaker}**: ${turn.text.replace(/\s+/g, ' ').trim()}`)
	}

	for (const res of input.results) {
		lines.push('', `## Engine: ${res.engine} (${res.phrases.length} phrases)`, '')
		for (const p of res.phrases) {
			lines.push(
				`- \`${formatClock(p.startMs)}\` (S${p.speaker}): ${p.text.replace(/\s+/g, ' ').trim()}`,
			)
		}
	}

	const raw = lines.join('\n')
	const encoder = new TextEncoder()
	if (encoder.encode(raw).byteLength <= MAX_ASR_DIFF_DOC_BYTES) {
		return raw
	}
	const notice = '\n\n> [Truncated to stay within 128 KiB meeting document limit]\n'
	const budget = MAX_ASR_DIFF_DOC_BYTES - encoder.encode(notice).byteLength
	let lo = 0
	let hi = raw.length
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2)
		if (encoder.encode(raw.slice(0, mid)).byteLength <= budget) {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return `${raw.slice(0, lo).trimEnd()}${notice}`
}
