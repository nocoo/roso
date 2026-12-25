import type {
	AudioDestinationPolicy,
	AudioTrack,
	RecordingMode,
	TranslationSettings,
} from '../../../shared/types.ts'
import type {
	LiveSessionPhase,
	SealTarget,
	SessionModeChangedPayload,
	SessionPhaseChangedPayload,
	TranslationToggledPayload,
} from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

export interface SessionLifecycleState {
	readonly meetingId: string
	readonly phase: LiveSessionPhase
	readonly sessionEpoch: number
	readonly captureGeneration: number
	readonly region: number
	readonly mode: RecordingMode
	readonly destinationPolicy: AudioDestinationPolicy
	readonly sealTarget: SealTarget | null
	readonly pendingModeSwitch: RecordingMode | null
	readonly sealedMic: boolean
	readonly sealedRemote: boolean
	readonly barrierFlushed: boolean
	readonly recoveryConverged: boolean
	readonly calibrationDrained: boolean
	readonly stopReason: 'manual' | 'idle_timeout' | 'ai_farewell' | 'critical_fault' | null
}

export type SessionLifecycleInput =
	| {
			type: 'cmd.start'
			sessionEpoch: number
			captureGeneration: number
			region?: number
			mode: RecordingMode
			destinationPolicy: AudioDestinationPolicy
	  }
	| { type: 'cmd.recording_ready' }
	| { type: 'cmd.begin_seal'; target: SealTarget; nextMode?: RecordingMode }
	| { type: 'cmd.retry_seal'; target: SealTarget; nextMode?: RecordingMode }
	| { type: 'cmd.track_sealed'; track: AudioTrack; captureGeneration: number }
	| { type: 'cmd.barrier_flushed'; captureGeneration: number }
	| {
			type: 'cmd.resume_begin'
			mode: RecordingMode
			destinationPolicy: AudioDestinationPolicy
	  }
	| {
			type: 'cmd.set_mode_while_paused'
			mode: RecordingMode
	  }
	| {
			type: 'cmd.toggle_translation'
			settings: TranslationSettings
			prevSettings?: TranslationSettings
	  }
	| { type: 'cmd.calibration_drained'; sessionEpoch: number }
	| { type: 'cmd.enter_finalizing'; sessionEpoch: number }
	| { type: 'cmd.complete'; sessionEpoch: number }
	| { type: 'cmd.discard' }
	| {
			type: 'bus.stop_requested'
			sessionEpoch: number
			reason: 'idle_timeout' | 'ai_farewell'
			summaryReason?: string
	  }
	| {
			type: 'bus.recovery_converged'
			sessionEpoch: number
			hasRemainingGaps: boolean
	  }
	| {
			type: 'bus.notes_ready'
			sessionEpoch: number
			notesReady: boolean
			pendingRecovery: boolean
	  }
	| {
			type: 'bus.critical_fault'
			sessionEpoch: number
			module: string
			error: string
	  }

export type SessionLifecycleEffect =
	| {
			type: 'publish_phase_changed'
			payload: SessionPhaseChangedPayload
	  }
	| {
			type: 'publish_mode_changed'
			payload: SessionModeChangedPayload
	  }
	| {
			type: 'publish_translation_toggled'
			payload: TranslationToggledPayload
	  }
	| {
			type: 'trigger_auto_stop'
			reason: 'idle_timeout' | 'ai_farewell' | 'critical_fault'
			summaryReason?: string
	  }
	| {
			type: 'ready_for_finalizing'
	  }

export function createInitialSessionLifecycleState(
	meetingId: string,
	defaults?: {
		mode?: RecordingMode
		destinationPolicy?: AudioDestinationPolicy
	},
): SessionLifecycleState {
	return {
		meetingId,
		phase: 'idle',
		sessionEpoch: 0,
		captureGeneration: 0,
		region: 0,
		mode: defaults?.mode ?? 'dual',
		destinationPolicy: defaults?.destinationPolicy ?? 'cloud_allowed',
		sealTarget: null,
		pendingModeSwitch: null,
		sealedMic: false,
		sealedRemote: false,
		barrierFlushed: false,
		recoveryConverged: false,
		calibrationDrained: false,
		stopReason: null,
	}
}

function diarTrackForMode(mode: RecordingMode): AudioTrack {
	return mode === 'mic' ? 'mic' : 'remote'
}

function buildPhaseEffect(
	prevPhase: LiveSessionPhase,
	next: SessionLifecycleState,
): SessionLifecycleEffect {
	return {
		type: 'publish_phase_changed',
		payload: {
			phase: next.phase,
			prevPhase,
			sessionEpoch: next.sessionEpoch,
			captureGeneration: next.captureGeneration,
			region: next.region,
			...(next.sealTarget ? { sealTarget: next.sealTarget } : {}),
			mode: next.mode,
			destinationPolicy: next.destinationPolicy,
		},
	}
}

function completeSealingTransition(state: SessionLifecycleState): {
	state: SessionLifecycleState
	effects: SessionLifecycleEffect[]
} {
	const target = state.sealTarget ?? 'paused'
	// Increment captureGeneration strictly AFTER both tracks and 2.5s barrier flush are sealed
	const nextGen = state.captureGeneration + 1
	const effects: SessionLifecycleEffect[] = []

	if (target === 'paused') {
		const next: SessionLifecycleState = {
			...state,
			phase: 'paused',
			captureGeneration: nextGen,
			sealTarget: null,
			pendingModeSwitch: null,
			sealedMic: true,
			sealedRemote: true,
			barrierFlushed: true,
		}
		effects.push(buildPhaseEffect(state.phase, next))
		return { state: next, effects }
	}

	if (target === 'mode_switch') {
		const prevMode = state.mode
		const nextMode = state.pendingModeSwitch ?? state.mode
		const next: SessionLifecycleState = {
			...state,
			phase: 'recording',
			captureGeneration: nextGen,
			region: state.region + 1,
			mode: nextMode,
			sealTarget: null,
			pendingModeSwitch: null,
			sealedMic: false,
			sealedRemote: false,
			barrierFlushed: false,
		}
		if (nextMode !== prevMode) {
			effects.push({
				type: 'publish_mode_changed',
				payload: {
					mode: nextMode,
					prevMode,
					diarTrack: diarTrackForMode(nextMode),
					sessionEpoch: next.sessionEpoch,
					captureGeneration: next.captureGeneration,
					region: next.region,
				},
			})
		}
		effects.push(buildPhaseEffect(state.phase, next))
		return { state: next, effects }
	}

	const next: SessionLifecycleState = {
		...state,
		phase: 'draining',
		captureGeneration: nextGen,
		sealTarget: null,
		pendingModeSwitch: null,
		sealedMic: true,
		sealedRemote: true,
		barrierFlushed: true,
		recoveryConverged: false,
		calibrationDrained: false,
	}
	effects.push(buildPhaseEffect(state.phase, next))
	return { state: next, effects }
}

export function stepSessionLifecycle(
	state: SessionLifecycleState,
	input: SessionLifecycleInput,
	_nowMs: number,
): { state: SessionLifecycleState; effects: SessionLifecycleEffect[] } {
	if (state.phase === 'discarded' && input.type !== 'cmd.start') {
		return { state, effects: [] }
	}

	switch (input.type) {
		case 'cmd.start': {
			if (
				state.phase !== 'idle' &&
				state.phase !== 'completed' &&
				state.phase !== 'discarded' &&
				state.phase !== 'paused'
			) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				phase: 'starting',
				sessionEpoch: input.sessionEpoch,
				captureGeneration: input.captureGeneration,
				region: input.region ?? 0,
				mode: input.mode,
				destinationPolicy: input.destinationPolicy,
				sealTarget: null,
				pendingModeSwitch: null,
				sealedMic: false,
				sealedRemote: false,
				barrierFlushed: false,
				recoveryConverged: false,
				calibrationDrained: false,
				stopReason: null,
			}
			return { state: next, effects: [buildPhaseEffect(state.phase, next)] }
		}

		case 'cmd.recording_ready': {
			if (state.phase !== 'starting') return { state, effects: [] }
			const next: SessionLifecycleState = {
				...state,
				phase: 'recording',
			}
			return { state: next, effects: [buildPhaseEffect(state.phase, next)] }
		}

		case 'cmd.begin_seal': {
			// Idempotent stop deduplication
			if (input.target === 'draining') {
				if (
					state.phase === 'draining' ||
					state.phase === 'finalizing' ||
					state.phase === 'completed' ||
					(state.phase === 'sealing' && state.sealTarget === 'draining')
				) {
					return { state, effects: [] }
				}
				if (state.phase === 'paused' || state.phase === 'idle') {
					const next: SessionLifecycleState = {
						...state,
						phase: 'draining',
						captureGeneration: state.captureGeneration + 1,
						sealTarget: null,
						pendingModeSwitch: null,
						sealedMic: true,
						sealedRemote: true,
						barrierFlushed: true,
						recoveryConverged: false,
						calibrationDrained: false,
						stopReason: state.stopReason ?? 'manual',
					}
					return { state: next, effects: [buildPhaseEffect(state.phase, next)] }
				}
			}

			if (state.phase !== 'recording' && state.phase !== 'starting' && state.phase !== 'sealing') {
				return { state, effects: [] }
			}

			// Upgrade an in-progress pause/mode_switch seal to draining if stop arrives mid-seal
			if (state.phase === 'sealing') {
				if (input.target === 'draining' && state.sealTarget !== 'draining') {
					const upgraded: SessionLifecycleState = {
						...state,
						sealTarget: 'draining',
						pendingModeSwitch: null,
						stopReason: state.stopReason ?? 'manual',
					}
					if (upgraded.sealedMic && upgraded.sealedRemote && upgraded.barrierFlushed) {
						return completeSealingTransition(upgraded)
					}
					return { state: upgraded, effects: [buildPhaseEffect(state.phase, upgraded)] }
				}
				return { state, effects: [] }
			}

			// Inactive tracks in single-track mode are immediately sealed; keep captureGeneration unchanged during sealing!
			const micActive = state.mode === 'dual' || state.mode === 'mic'
			const remoteActive = state.mode === 'dual' || state.mode === 'remote'
			const next: SessionLifecycleState = {
				...state,
				phase: 'sealing',
				sealTarget: input.target,
				pendingModeSwitch: input.target === 'mode_switch' ? (input.nextMode ?? state.mode) : null,
				sealedMic: !micActive,
				sealedRemote: !remoteActive,
				barrierFlushed: false,
				...(input.target === 'draining' ? { stopReason: state.stopReason ?? 'manual' } : {}),
			}
			return { state: next, effects: [buildPhaseEffect(state.phase, next)] }
		}

		case 'cmd.retry_seal': {
			if (state.phase !== 'sealing') return { state, effects: [] }
			// Strictly allow same-target retry or legal upgrade to draining (never downgrade draining -> paused/mode_switch).
			const compatible = state.sealTarget === input.target || input.target === 'draining'
			if (!compatible) {
				return { state, effects: [] }
			}
			const nextTarget = input.target === 'draining' ? 'draining' : state.sealTarget
			const nextState: SessionLifecycleState = {
				...state,
				sealTarget: nextTarget,
				pendingModeSwitch:
					nextTarget === 'mode_switch'
						? (input.nextMode ?? state.pendingModeSwitch ?? state.mode)
						: null,
				// Must reset barrierFlushed so newly re-sealed track proposals flush BEFORE captureGeneration bumps!
				barrierFlushed: false,
				...(nextTarget === 'draining' ? { stopReason: state.stopReason ?? 'manual' } : {}),
			}
			if (!nextState.sealedMic || !nextState.sealedRemote) {
				// Preserve already-sealed peer track flags and re-emit sealing so only unsealed track(s) retry idempotently.
				return { state: nextState, effects: [buildPhaseEffect(state.phase, nextState)] }
			}
			return { state: nextState, effects: [] }
		}

		case 'cmd.track_sealed': {
			if (state.phase !== 'sealing' || input.captureGeneration !== state.captureGeneration) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				sealedMic: input.track === 'mic' ? true : state.sealedMic,
				sealedRemote: input.track === 'remote' ? true : state.sealedRemote,
			}
			if (next.sealedMic && next.sealedRemote && next.barrierFlushed) {
				return completeSealingTransition(next)
			}
			return { state: next, effects: [] }
		}

		case 'cmd.barrier_flushed': {
			if (state.phase !== 'sealing' || input.captureGeneration !== state.captureGeneration) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				barrierFlushed: true,
			}
			if (next.sealedMic && next.sealedRemote && next.barrierFlushed) {
				return completeSealingTransition(next)
			}
			return { state: next, effects: [] }
		}

		case 'cmd.resume_begin': {
			if (state.phase !== 'paused') return { state, effects: [] }
			const prevMode = state.mode
			// Preserve sessionEpoch across pause -> resume! Increment region and enter starting.
			const next: SessionLifecycleState = {
				...state,
				phase: 'starting',
				region: state.region + 1,
				mode: input.mode,
				destinationPolicy: input.destinationPolicy,
				sealedMic: false,
				sealedRemote: false,
				barrierFlushed: false,
			}
			const effects: SessionLifecycleEffect[] = []
			if (input.mode !== prevMode) {
				effects.push({
					type: 'publish_mode_changed',
					payload: {
						mode: input.mode,
						prevMode,
						diarTrack: diarTrackForMode(input.mode),
						sessionEpoch: next.sessionEpoch,
						captureGeneration: next.captureGeneration,
						region: next.region,
					},
				})
			}
			effects.push(buildPhaseEffect(state.phase, next))
			return { state: next, effects }
		}

		case 'cmd.set_mode_while_paused': {
			if (state.phase !== 'paused' || input.mode === state.mode) {
				return { state, effects: [] }
			}
			const prevMode = state.mode
			const next: SessionLifecycleState = {
				...state,
				mode: input.mode,
			}
			return {
				state: next,
				effects: [
					{
						type: 'publish_mode_changed',
						payload: {
							mode: input.mode,
							prevMode,
							diarTrack: diarTrackForMode(input.mode),
							sessionEpoch: next.sessionEpoch,
							captureGeneration: next.captureGeneration,
							region: next.region,
						},
					},
				],
			}
		}

		case 'cmd.toggle_translation': {
			return {
				state,
				effects: [
					{
						type: 'publish_translation_toggled',
						payload: {
							settings: input.settings,
							...(input.prevSettings ? { prevSettings: input.prevSettings } : {}),
							sessionEpoch: state.sessionEpoch,
						},
					},
				],
			}
		}

		case 'cmd.calibration_drained': {
			if (state.phase !== 'draining' || input.sessionEpoch !== state.sessionEpoch) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				calibrationDrained: true,
			}
			if (next.recoveryConverged) {
				return { state: next, effects: [{ type: 'ready_for_finalizing' }] }
			}
			return { state: next, effects: [] }
		}

		case 'bus.recovery_converged': {
			if (state.phase !== 'draining' || input.sessionEpoch !== state.sessionEpoch) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				recoveryConverged: true,
			}
			if (next.calibrationDrained) {
				return { state: next, effects: [{ type: 'ready_for_finalizing' }] }
			}
			return { state: next, effects: [] }
		}

		case 'cmd.enter_finalizing': {
			if (state.phase !== 'draining' || input.sessionEpoch !== state.sessionEpoch) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				phase: 'finalizing',
			}
			return { state: next, effects: [buildPhaseEffect(state.phase, next)] }
		}

		case 'bus.notes_ready':
		case 'cmd.complete': {
			if (
				(state.phase !== 'finalizing' && state.phase !== 'draining') ||
				input.sessionEpoch !== state.sessionEpoch
			) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				phase: 'completed',
			}
			return { state: next, effects: [buildPhaseEffect(state.phase, next)] }
		}

		case 'cmd.discard': {
			const next: SessionLifecycleState = {
				...state,
				phase: 'discarded',
				captureGeneration: state.captureGeneration + 1,
				sealTarget: null,
				pendingModeSwitch: null,
			}
			return { state: next, effects: [buildPhaseEffect(state.phase, next)] }
		}

		case 'bus.stop_requested': {
			if (state.phase !== 'recording' || input.sessionEpoch !== state.sessionEpoch) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				stopReason: input.reason,
			}
			return {
				state: next,
				effects: [
					{
						type: 'trigger_auto_stop',
						reason: input.reason,
						...(input.summaryReason ? { summaryReason: input.summaryReason } : {}),
					},
				],
			}
		}

		case 'bus.critical_fault': {
			if (
				(state.phase !== 'recording' && state.phase !== 'starting') ||
				input.sessionEpoch !== state.sessionEpoch
			) {
				return { state, effects: [] }
			}
			const next: SessionLifecycleState = {
				...state,
				stopReason: 'critical_fault',
			}
			return {
				state: next,
				effects: [
					{
						type: 'trigger_auto_stop',
						reason: 'critical_fault',
						summaryReason: `${input.module}: ${input.error}`,
					},
				],
			}
		}
	}
}

export interface SessionLifecycleControllerOptions {
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
	readonly now: () => number
	readonly onAutoStopRequested?: (info: {
		meetingId: string
		reason: 'idle_timeout' | 'ai_farewell' | 'critical_fault'
		summaryReason?: string
	}) => void
	readonly onReadyForFinalizing?: (meetingId: string, sessionEpoch: number) => void
}

export class SessionLifecycleController {
	private readonly realtimeBus: RealtimeBus
	private readonly pipelineBus: PipelineBus
	private readonly now: () => number
	private readonly onAutoStopRequested?: SessionLifecycleControllerOptions['onAutoStopRequested']
	private readonly onReadyForFinalizing?: SessionLifecycleControllerOptions['onReadyForFinalizing']
	private readonly states = new Map<string, SessionLifecycleState>()
	private readonly unsubscribers: Array<() => void> = []
	private nextSessionEpoch = 1
	private nextCaptureGen = 1

	constructor(options: SessionLifecycleControllerOptions) {
		this.realtimeBus = options.realtimeBus
		this.pipelineBus = options.pipelineBus
		this.now = options.now
		this.onAutoStopRequested = options.onAutoStopRequested
		this.onReadyForFinalizing = options.onReadyForFinalizing

		this.unsubscribers.push(
			this.pipelineBus.subscribe('session.stop_requested', 'SessionLifecycleFSM', (ev) => {
				this.dispatch(ev.meetingId, {
					type: 'bus.stop_requested',
					sessionEpoch: ev.sessionEpoch,
					reason: ev.payload.reason,
					summaryReason: ev.payload.summaryReason,
				})
			}),
			this.pipelineBus.subscribe('recovery.converged', 'SessionLifecycleFSM', (ev) => {
				this.dispatch(ev.meetingId, {
					type: 'bus.recovery_converged',
					sessionEpoch: ev.sessionEpoch,
					hasRemainingGaps: ev.payload.hasRemainingGaps,
				})
			}),
			this.pipelineBus.subscribe('notes.ready', 'SessionLifecycleFSM', (ev) => {
				this.dispatch(ev.meetingId, {
					type: 'bus.notes_ready',
					sessionEpoch: ev.sessionEpoch,
					notesReady: ev.payload.notesReady,
					pendingRecovery: ev.payload.pendingRecovery,
				})
			}),
			this.pipelineBus.subscribe('telemetry.fault', 'SessionLifecycleFSM', (ev) => {
				if (!ev.payload.critical) return
				this.dispatch(ev.meetingId, {
					type: 'bus.critical_fault',
					sessionEpoch: ev.sessionEpoch,
					module: ev.payload.module,
					error: ev.payload.error,
				})
			}),
		)
	}

	allocateSessionEpoch(): number {
		return this.nextSessionEpoch++
	}

	allocateCaptureGeneration(): number {
		return this.nextCaptureGen++
	}

	getState(meetingId: string): SessionLifecycleState | undefined {
		return this.states.get(meetingId)
	}

	isEpochActive(meetingId: string, sessionEpoch: number): boolean {
		const cur = this.states.get(meetingId)
		if (!cur) return true
		if (cur.phase === 'discarded') return false
		return cur.sessionEpoch === sessionEpoch
	}

	dispatch(meetingId: string, input: SessionLifecycleInput): SessionLifecycleState {
		const current = this.states.get(meetingId) ?? createInitialSessionLifecycleState(meetingId)
		const { state, effects } = stepSessionLifecycle(current, input, this.now())
		this.states.set(meetingId, state)
		if (state.captureGeneration >= this.nextCaptureGen) {
			this.nextCaptureGen = state.captureGeneration + 1
		}
		if (state.sessionEpoch >= this.nextSessionEpoch) {
			this.nextSessionEpoch = state.sessionEpoch + 1
		}

		for (const eff of effects) {
			switch (eff.type) {
				case 'publish_phase_changed': {
					const env = {
						meetingId,
						sessionEpoch: state.sessionEpoch,
						type: 'session.phase_changed' as const,
						payload: eff.payload,
					}
					this.realtimeBus.publish(env, 'SessionLifecycleFSM')
					this.pipelineBus.publish(env, 'SessionLifecycleFSM')
					break
				}
				case 'publish_mode_changed': {
					const env = {
						meetingId,
						sessionEpoch: state.sessionEpoch,
						type: 'session.mode_changed' as const,
						payload: eff.payload,
					}
					this.realtimeBus.publish(env, 'SessionLifecycleFSM')
					this.pipelineBus.publish(env, 'SessionLifecycleFSM')
					break
				}
				case 'publish_translation_toggled': {
					this.pipelineBus.publish(
						{
							meetingId,
							sessionEpoch: state.sessionEpoch,
							type: 'translation.toggled',
							payload: eff.payload,
						},
						'SessionLifecycleFSM',
					)
					break
				}
				case 'trigger_auto_stop': {
					this.onAutoStopRequested?.({
						meetingId,
						reason: eff.reason,
						summaryReason: eff.summaryReason,
					})
					break
				}
				case 'ready_for_finalizing': {
					this.onReadyForFinalizing?.(meetingId, state.sessionEpoch)
					break
				}
			}
		}

		return state
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		this.states.clear()
	}
}
