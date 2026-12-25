import { shouldTranslateText } from '../../../shared/translationPolicy.ts'
import type {
	AudioTrack,
	TranscriptTurn,
	TranslationSettings,
	TurnCalibrationStatus,
} from '../../../shared/types.ts'
import type { PipelineEvent } from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'

export type TurnLifecyclePhase =
	| 'draft'
	| 'calibrating'
	| 'calibrated'
	| 'translating'
	| 'ready'
	| 'fenced'
	| 'translation_failed'
	| 'removed'

export interface TrackedTurnRecord {
	readonly turnId: string
	readonly track: AudioTrack
	readonly text: string
	readonly hasTranslation: boolean
	readonly fenced: boolean
	readonly phase: TurnLifecyclePhase
}

export interface MeetingTurnLifecycleState {
	readonly meetingId: string
	readonly translation: TranslationSettings
	readonly turns: ReadonlyMap<string, TrackedTurnRecord>
}

export function createInitialMeetingTurnLifecycleState(
	meetingId: string,
	translation?: TranslationSettings,
): MeetingTurnLifecycleState {
	return {
		meetingId,
		translation: translation ?? { enabled: false, targetLang: 'zh', scope: 'auto' },
		turns: new Map(),
	}
}

export function toUiCalibrationStatus(phase: TurnLifecyclePhase): TurnCalibrationStatus {
	switch (phase) {
		case 'draft':
			return 'draft'
		case 'calibrating':
			return 'calibrating'
		case 'translating':
			return 'translating'
		case 'calibrated':
		case 'ready':
		case 'fenced':
		case 'translation_failed':
		case 'removed':
			return 'calibrated'
	}
}

function needsTranslation(
	turn: { text: string; track: AudioTrack; hasTranslation: boolean },
	settings: TranslationSettings,
	forceRetranslate = false,
): boolean {
	if (!settings.enabled) return false
	if (turn.hasTranslation && !forceRetranslate) return false
	return shouldTranslateText(turn.text, turn.track, settings)
}

export function stepMeetingTurnLifecycle(
	state: MeetingTurnLifecycleState,
	event: PipelineEvent,
): MeetingTurnLifecycleState {
	if (event.meetingId !== state.meetingId) return state

	switch (event.type) {
		case 'session.phase_changed': {
			if (event.payload.phase === 'discarded') {
				return { ...state, turns: new Map() }
			}
			return state
		}

		case 'translation.toggled': {
			const nextSettings = event.payload.settings
			const langChanged =
				Boolean(event.payload.prevSettings) &&
				event.payload.prevSettings!.targetLang !== nextSettings.targetLang
			const nextMap = new Map(state.turns)

			for (const [id, rec] of nextMap) {
				if (rec.phase === 'removed' || rec.phase === 'draft' || rec.phase === 'calibrating') {
					continue
				}
				if (!nextSettings.enabled) {
					if (rec.phase === 'translating' || rec.phase === 'translation_failed') {
						nextMap.set(id, { ...rec, phase: rec.fenced ? 'fenced' : 'ready' })
					}
					continue
				}
				if (needsTranslation(rec, nextSettings, langChanged)) {
					nextMap.set(id, {
						...rec,
						hasTranslation: langChanged ? false : rec.hasTranslation,
						phase: 'translating',
					})
				} else if (rec.phase === 'translating') {
					nextMap.set(id, { ...rec, phase: rec.fenced ? 'fenced' : 'ready' })
				}
			}

			return { ...state, translation: nextSettings, turns: nextMap }
		}

		case 'window.settled': {
			if (event.payload.committedTurns.length === 0) return state
			const nextMap = new Map(state.turns)
			const isPendingDraft =
				event.payload.owner === 'realtime_take0' && event.payload.calibrationStatus === 'pending'

			for (const t of event.payload.committedTurns) {
				const hasTranslation = Boolean(t.translation)
				if (isPendingDraft) {
					nextMap.set(t.id, {
						turnId: t.id,
						track: t.track,
						text: t.text,
						hasTranslation,
						fenced: false,
						phase: 'draft',
					})
				} else {
					const wantTranslate = needsTranslation(
						{ text: t.text, track: t.track, hasTranslation },
						state.translation,
					)
					nextMap.set(t.id, {
						turnId: t.id,
						track: t.track,
						text: t.text,
						hasTranslation,
						fenced: false,
						phase: wantTranslate ? 'translating' : 'ready',
					})
				}
			}
			return { ...state, turns: nextMap }
		}

		case 'calibration.state_changed': {
			if (event.payload.turnIds.length === 0) return state
			const nextMap = new Map(state.turns)
			for (const turnId of event.payload.turnIds) {
				const existing = nextMap.get(turnId)
				if (!existing || existing.phase === 'removed' || existing.fenced) continue
				nextMap.set(turnId, {
					...existing,
					phase: event.payload.state === 'calibrating' ? 'calibrating' : 'draft',
				})
			}
			return { ...state, turns: nextMap }
		}

		case 'turns.calibrated': {
			const nextMap = new Map(state.turns)
			for (const removedId of event.payload.removedTurnIds) {
				const prev = nextMap.get(removedId)
				if (prev) {
					nextMap.set(removedId, { ...prev, phase: 'removed' })
				}
			}
			for (const t of event.payload.updatedTurns) {
				const hasTranslation = Boolean(t.translation)
				const wantTranslate = needsTranslation(
					{ text: t.text, track: t.track, hasTranslation },
					state.translation,
				)
				nextMap.set(t.id, {
					turnId: t.id,
					track: t.track,
					text: t.text,
					hasTranslation,
					fenced: false,
					phase: wantTranslate ? 'translating' : 'ready',
				})
			}
			for (const skippedId of event.payload.skippedTurnIds) {
				const prev = nextMap.get(skippedId)
				if (!prev || prev.phase === 'removed') continue
				const wantTranslate = needsTranslation(prev, state.translation)
				nextMap.set(skippedId, {
					...prev,
					phase: wantTranslate ? 'translating' : prev.fenced ? 'fenced' : 'ready',
				})
			}
			return { ...state, turns: nextMap }
		}

		case 'turns.calibration_skipped': {
			if (event.payload.turnIds.length === 0) return state
			const nextMap = new Map(state.turns)
			const markFenced = event.payload.reason === 'fenced'
			for (const turnId of event.payload.turnIds) {
				const prev = nextMap.get(turnId)
				if (!prev || prev.phase === 'removed') continue
				const fenced = prev.fenced || markFenced
				const wantTranslate = needsTranslation(prev, state.translation)
				nextMap.set(turnId, {
					...prev,
					fenced,
					phase: wantTranslate ? 'translating' : fenced ? 'fenced' : 'ready',
				})
			}
			return { ...state, turns: nextMap }
		}

		case 'turns.backfilled': {
			if (event.payload.committedTurns.length === 0) return state
			const nextMap = new Map(state.turns)
			for (const t of event.payload.committedTurns) {
				const hasTranslation = Boolean(t.translation)
				const wantTranslate = needsTranslation(
					{ text: t.text, track: t.track, hasTranslation },
					state.translation,
				)
				nextMap.set(t.id, {
					turnId: t.id,
					track: t.track,
					text: t.text,
					hasTranslation,
					fenced: false,
					phase: wantTranslate ? 'translating' : 'ready',
				})
			}
			return { ...state, turns: nextMap }
		}

		case 'turn.fenced': {
			if (event.payload.turnIds.length === 0) return state
			const nextMap = new Map(state.turns)
			for (const turnId of event.payload.turnIds) {
				const prev = nextMap.get(turnId)
				if (!prev || prev.phase === 'removed') continue
				const wantTranslate = needsTranslation(prev, state.translation)
				nextMap.set(turnId, {
					...prev,
					fenced: true,
					phase:
						prev.phase === 'draft' || prev.phase === 'calibrating'
							? prev.phase
							: wantTranslate
								? 'translating'
								: 'fenced',
				})
			}
			return { ...state, turns: nextMap }
		}

		case 'annotation.submitted': {
			const ann = event.payload.annotation
			if (ann.scope !== 'transcript' || !ann.targetId) return state
			const prev = state.turns.get(ann.targetId)
			if (!prev || prev.phase === 'removed') return state
			const nextMap = new Map(state.turns)
			nextMap.set(ann.targetId, {
				...prev,
				fenced: true,
			})
			return { ...state, turns: nextMap }
		}

		case 'turn.translated': {
			const t = event.payload.turn
			const nextMap = new Map(state.turns)
			const prev = nextMap.get(t.id)
			nextMap.set(t.id, {
				turnId: t.id,
				track: t.track,
				text: t.text,
				hasTranslation: Boolean(t.translation),
				fenced: prev?.fenced ?? false,
				phase: prev?.fenced ? 'fenced' : 'ready',
			})
			return { ...state, turns: nextMap }
		}

		case 'turn.translation_failed': {
			const prev = state.turns.get(event.payload.turnId)
			if (!prev || prev.phase === 'removed') return state
			const nextMap = new Map(state.turns)
			nextMap.set(prev.turnId, {
				...prev,
				phase: 'translation_failed',
			})
			return { ...state, turns: nextMap }
		}

		default:
			return state
	}
}

export class TurnLifecycleTracker {
	private readonly states = new Map<string, MeetingTurnLifecycleState>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: {
		pipelineBus: PipelineBus
		getTranslationSettings?: (meetingId: string) => TranslationSettings | null
	}) {
		const { pipelineBus, getTranslationSettings } = options
		const handle = (ev: PipelineEvent) => {
			let cur = this.states.get(ev.meetingId)
			if (!cur) {
				cur = createInitialMeetingTurnLifecycleState(
					ev.meetingId,
					getTranslationSettings?.(ev.meetingId) ?? undefined,
				)
			}
			const next = stepMeetingTurnLifecycle(cur, ev)
			if (ev.type === 'session.phase_changed' && ev.payload.phase === 'discarded') {
				this.states.delete(ev.meetingId)
			} else {
				this.states.set(ev.meetingId, next)
			}
		}

		const events = [
			'session.phase_changed',
			'translation.toggled',
			'window.settled',
			'turn.fenced',
			'calibration.state_changed',
			'turns.calibrated',
			'turns.calibration_skipped',
			'turns.backfilled',
			'turn.translated',
			'turn.translation_failed',
			'annotation.submitted',
		] as const

		for (const evType of events) {
			this.unsubscribers.push(pipelineBus.subscribe(evType, 'TurnLifecycleTracker', handle))
		}
	}

	seedMeeting(
		meetingId: string,
		translation: TranslationSettings,
		existingTurns?: readonly TranscriptTurn[],
	): void {
		const map = new Map<string, TrackedTurnRecord>()
		if (existingTurns) {
			for (const t of existingTurns) {
				const hasTranslation = Boolean(t.translation)
				const wantTr = needsTranslation(
					{ text: t.text, track: t.track, hasTranslation },
					translation,
				)
				map.set(t.id, {
					turnId: t.id,
					track: t.track,
					text: t.text,
					hasTranslation,
					fenced: false,
					phase: wantTr ? 'translating' : 'ready',
				})
			}
		}
		this.states.set(meetingId, {
			meetingId,
			translation,
			turns: map,
		})
	}

	getTurnPhase(meetingId: string, turnId: string): TurnLifecyclePhase | null {
		return this.states.get(meetingId)?.turns.get(turnId)?.phase ?? null
	}

	hasPendingCalibration(meetingId: string, turnId: string): boolean {
		const phase = this.getTurnPhase(meetingId, turnId)
		return phase === 'draft' || phase === 'calibrating'
	}

	resolveUiCalibrationStatus(
		meetingId: string,
		turn: TranscriptTurn,
		fallbackTranslation?: TranslationSettings | null,
	): TurnCalibrationStatus {
		const rec = this.states.get(meetingId)?.turns.get(turn.id)
		if (rec && rec.phase !== 'removed') {
			return toUiCalibrationStatus(rec.phase)
		}
		const settings = this.states.get(meetingId)?.translation ?? fallbackTranslation
		if (settings && !turn.translation && shouldTranslateText(turn.text, turn.track, settings)) {
			return 'translating'
		}
		return 'calibrated'
	}

	clearMeeting(meetingId: string): void {
		this.states.delete(meetingId)
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		this.states.clear()
	}
}
