import {
	appendLiveTranslateTranscript,
	clampLiveTranslateVolume,
	getLiveTranslateLanguage,
	normalizeLiveTranslateLanguage,
	normalizeLiveTranslateOutputRoute,
	normalizeLiveTranslateProfile,
	normalizeLiveTranslateSourceTrack,
	normalizeLiveTranslateVoice,
} from '../../../shared/liveTranslate.ts'
import type {
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	LiveTranslateLanguageCode,
	LiveTranslateOutputRoute,
	LiveTranslatePhase,
	LiveTranslateProfile,
	LiveTranslateSettings,
	LiveTranslateSourceTrack,
	LiveTranslateVoiceName,
	LiveWsEvent,
	MeetingLiveTranslateState,
	RecordingMode,
	UpdateMeetingLiveTranslateInput,
	UsageEventInput,
} from '../../../shared/types.ts'
import {
	analyzePcm16,
	encodeHelperPlaybackFlush,
	encodeHelperPlaybackPcm,
	encodeHelperPlaybackVolume,
	type LiveTranslateStreamCallbacks,
	type LiveTranslateStreamSession,
	mixPcm16Frames,
} from '../../liveTranslate.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

export interface LiveTranslateUsageAcc {
	model: string
	audioMs: number
	inputBytes: number
	outputAudioMs: number
	outputBytes: number
	inputChars: number
	outputChars: number
	sessionsOpened: number
	errors: number
	latencyMsSum: number
	latencyCount: number
}

export interface LiveTranslateFsmState {
	readonly meetingId: string
	readonly sessionEpoch: number
	readonly sessionPhase: LiveSessionPhase
	readonly mode: RecordingMode
	readonly destinationPolicy: AudioDestinationPolicy
	readonly helperReady: boolean
	readonly enabled: boolean
	readonly phase: LiveTranslatePhase
	readonly profile: LiveTranslateProfile
	readonly voiceName: LiveTranslateVoiceName
	readonly targetLanguage: LiveTranslateLanguageCode
	readonly sourceTrack: LiveTranslateSourceTrack
	readonly outputRoute: LiveTranslateOutputRoute
	readonly useGlossary: boolean
	readonly volume: number
	readonly muted: boolean
	readonly latencyMs: number | null
	readonly speaking: boolean
	readonly level: number
	readonly sourceText: string
	readonly translatedText: string
	readonly translatedAudioSec: number
	readonly error?: string
	readonly reconnectAttempts: number
	readonly firstStreamSentAtMs: number
	readonly lastAudioEmitMs: number
	readonly hotwords: readonly string[]
}

export type LiveTranslateFsmInput =
	| {
			type: 'init'
			sessionEpoch: number
			mode: RecordingMode
			destinationPolicy: AudioDestinationPolicy
			settings: LiveTranslateSettings
			hotwords: readonly string[]
	  }
	| {
			type: 'session_phase_changed'
			phase: LiveSessionPhase
			sessionEpoch: number
			mode: RecordingMode
			destinationPolicy: AudioDestinationPolicy
	  }
	| {
			type: 'session_mode_changed'
			mode: RecordingMode
	  }
	| {
			type: 'hotwords_updated'
			hotwords: readonly string[]
	  }
	| {
			type: 'helper_ready_changed'
			helperReady: boolean
	  }
	| {
			type: 'update_settings'
			patch: UpdateMeetingLiveTranslateInput
	  }
	| {
			type: 'stream_ready'
	  }
	| {
			type: 'stream_input_transcript'
			text: string
	  }
	| {
			type: 'stream_output_transcript'
			text: string
	  }
	| {
			type: 'stream_speech_audio'
			peak: number
			durationSec: number
			isSpeech: boolean
	  }
	| {
			type: 'stream_speak_decay'
	  }
	| {
			type: 'stream_turn_complete'
	  }
	| {
			type: 'stream_error'
			message: string
	  }
	| {
			type: 'stream_closed'
			intentional: boolean
			code?: number
			reason?: string
			reconnectBaseMs: number
	  }
	| {
			type: 'privacy_blocked'
	  }

export type LiveTranslateFsmEffect =
	| { type: 'open_stream' }
	| { type: 'close_stream'; flushUsage: boolean; flushOutputs: boolean }
	| { type: 'sync_helper_volume' }
	| { type: 'flush_outputs' }
	| { type: 'schedule_reconnect'; delayMs: number }
	| { type: 'clear_timers' }
	| { type: 'arm_speak_decay'; delayMs: number }
	| { type: 'emit_state'; force?: boolean }

export function resolveEffectiveLiveTranslateSourceTrack(
	mode: RecordingMode,
	desired: LiveTranslateSourceTrack,
): LiveTranslateSourceTrack {
	if (mode === 'mic') return 'mic'
	if (mode === 'remote') return 'remote'
	return desired
}

export function resolveActiveLiveTranslateOutputRoute(
	mode: RecordingMode,
	outputRoute: LiveTranslateOutputRoute,
	helperReady: boolean,
): 'helper' | 'browser' {
	if (outputRoute === 'browser') return 'browser'
	if (outputRoute === 'helper') return helperReady ? 'helper' : 'browser'
	return helperReady && mode !== 'mic' ? 'helper' : 'browser'
}

export function projectLiveTranslateSnapshot(
	state: LiveTranslateFsmState,
): MeetingLiveTranslateState {
	return {
		meetingId: state.meetingId,
		enabled: state.enabled,
		phase: state.phase,
		profile: state.profile,
		voiceName: state.voiceName,
		targetLanguage: state.targetLanguage,
		sourceTrack: state.sourceTrack,
		effectiveSourceTrack: resolveEffectiveLiveTranslateSourceTrack(state.mode, state.sourceTrack),
		outputRoute: state.outputRoute,
		activeOutputRoute: resolveActiveLiveTranslateOutputRoute(
			state.mode,
			state.outputRoute,
			state.helperReady,
		),
		volume: state.volume,
		muted: state.muted,
		latencyMs: state.latencyMs,
		speaking: state.speaking,
		level: state.level,
		sourceText: state.sourceText,
		translatedText: state.translatedText,
		translatedAudioSec: Math.round(state.translatedAudioSec * 10) / 10,
		...(state.error ? { error: state.error } : {}),
	}
}

export function createInitialLiveTranslateState(
	meetingId: string,
	settings: LiveTranslateSettings,
	options?: {
		sessionEpoch?: number
		mode?: RecordingMode
		destinationPolicy?: AudioDestinationPolicy
		hotwords?: readonly string[]
	},
): LiveTranslateFsmState {
	const enabled = Boolean(settings.enabledByDefault)
	return {
		meetingId,
		sessionEpoch: options?.sessionEpoch ?? 0,
		sessionPhase: 'starting',
		mode: options?.mode ?? 'dual',
		destinationPolicy: options?.destinationPolicy ?? 'cloud_allowed',
		helperReady: false,
		enabled,
		phase: 'off',
		profile: settings.profile,
		voiceName: settings.voiceName,
		targetLanguage: settings.targetLanguage,
		sourceTrack: settings.sourceTrack,
		outputRoute: settings.outputRoute,
		useGlossary: settings.useGlossary,
		volume: settings.volume,
		muted: false,
		latencyMs: null,
		speaking: false,
		level: 0,
		sourceText: '',
		translatedText: '',
		translatedAudioSec: 0,
		reconnectAttempts: 0,
		firstStreamSentAtMs: 0,
		lastAudioEmitMs: 0,
		hotwords: options?.hotwords ?? [],
	}
}

export function stepLiveTranslateFsm(
	state: LiveTranslateFsmState,
	input: LiveTranslateFsmInput,
	nowMs: number,
): { state: LiveTranslateFsmState; effects: LiveTranslateFsmEffect[] } {
	switch (input.type) {
		case 'init': {
			const base = createInitialLiveTranslateState(state.meetingId, input.settings, {
				sessionEpoch: input.sessionEpoch,
				mode: input.mode,
				destinationPolicy: input.destinationPolicy,
				hotwords: input.hotwords,
			})
			return { state: base, effects: [] }
		}

		case 'session_phase_changed': {
			const nextPolicy = input.destinationPolicy
			const nextMode = input.mode
			if (
				input.phase === 'paused' ||
				(input.phase === 'sealing' && state.sessionPhase === 'recording')
			) {
				if (input.phase === 'sealing') {
					return { state: { ...state, sessionPhase: input.phase }, effects: [] }
				}
				const next: LiveTranslateFsmState = {
					...state,
					sessionEpoch: input.sessionEpoch,
					sessionPhase: 'paused',
					mode: nextMode,
					destinationPolicy: nextPolicy,
					speaking: false,
					level: 0,
					firstStreamSentAtMs: 0,
					sourceText: '',
					translatedText: '',
					phase: state.enabled ? 'paused' : 'off',
				}
				return {
					state: next,
					effects: [
						{ type: 'clear_timers' },
						{ type: 'close_stream', flushUsage: true, flushOutputs: true },
						{ type: 'emit_state', force: true },
					],
				}
			}

			if (
				input.phase === 'draining' ||
				input.phase === 'finalizing' ||
				input.phase === 'completed' ||
				input.phase === 'discarded'
			) {
				const next: LiveTranslateFsmState = {
					...state,
					sessionEpoch: input.sessionEpoch,
					sessionPhase: input.phase,
					enabled: false,
					phase: 'off',
					speaking: false,
					level: 0,
					firstStreamSentAtMs: 0,
					sourceText: '',
					translatedText: '',
				}
				return {
					state: next,
					effects: [
						{ type: 'clear_timers' },
						{ type: 'close_stream', flushUsage: true, flushOutputs: true },
						...(input.phase !== 'discarded' ? [{ type: 'emit_state' as const, force: true }] : []),
					],
				}
			}

			if (input.phase === 'recording') {
				if (nextPolicy === 'local_only') {
					const next: LiveTranslateFsmState = {
						...state,
						sessionEpoch: input.sessionEpoch,
						sessionPhase: 'recording',
						mode: nextMode,
						destinationPolicy: nextPolicy,
						enabled: false,
						phase: 'off',
						...(state.enabled ? { error: '当前会议为仅本地隐私模式，已禁止云端音频外发' } : {}),
					}
					return {
						state: next,
						effects: [
							{ type: 'clear_timers' },
							{ type: 'close_stream', flushUsage: true, flushOutputs: false },
							{ type: 'emit_state', force: true },
						],
					}
				}
				const shouldOpen = state.enabled && (state.phase === 'off' || state.phase === 'paused')
				const next: LiveTranslateFsmState = {
					...state,
					sessionEpoch: input.sessionEpoch,
					sessionPhase: 'recording',
					mode: nextMode,
					destinationPolicy: nextPolicy,
				}
				return {
					state: next,
					effects: shouldOpen ? [{ type: 'open_stream' }] : [{ type: 'emit_state', force: true }],
				}
			}

			return {
				state: {
					...state,
					sessionEpoch: input.sessionEpoch,
					sessionPhase: input.phase,
					mode: nextMode,
					destinationPolicy: nextPolicy,
				},
				effects: [],
			}
		}

		case 'session_mode_changed': {
			const next: LiveTranslateFsmState = {
				...state,
				mode: input.mode,
			}
			return {
				state: next,
				effects: [{ type: 'emit_state', force: true }],
			}
		}

		case 'hotwords_updated': {
			return {
				state: { ...state, hotwords: input.hotwords },
				effects: [],
			}
		}

		case 'helper_ready_changed': {
			const next: LiveTranslateFsmState = {
				...state,
				helperReady: input.helperReady,
			}
			const effects: LiveTranslateFsmEffect[] = []
			if (
				input.helperReady &&
				next.enabled &&
				resolveActiveLiveTranslateOutputRoute(next.mode, next.outputRoute, next.helperReady) ===
					'helper'
			) {
				effects.push({ type: 'sync_helper_volume' })
			}
			effects.push({ type: 'emit_state', force: true })
			return { state: next, effects }
		}

		case 'privacy_blocked': {
			const next: LiveTranslateFsmState = {
				...state,
				enabled: false,
				phase: 'off',
				speaking: false,
				level: 0,
				error: '当前会议为仅本地隐私模式，已禁止云端音频外发',
			}
			return {
				state: next,
				effects: [
					{ type: 'clear_timers' },
					{ type: 'close_stream', flushUsage: true, flushOutputs: true },
					{ type: 'emit_state', force: true },
				],
			}
		}

		case 'update_settings': {
			const patch = input.patch
			const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : state.enabled
			const nextProfile =
				patch.profile !== undefined
					? normalizeLiveTranslateProfile(patch.profile, state.profile)
					: state.profile
			const nextVoice =
				patch.voiceName !== undefined
					? normalizeLiveTranslateVoice(patch.voiceName, state.voiceName)
					: state.voiceName
			const nextLang =
				patch.targetLanguage !== undefined
					? normalizeLiveTranslateLanguage(patch.targetLanguage, state.targetLanguage)
					: state.targetLanguage
			const nextTrack =
				patch.sourceTrack !== undefined
					? normalizeLiveTranslateSourceTrack(patch.sourceTrack, state.sourceTrack)
					: state.sourceTrack
			const nextRoute =
				patch.outputRoute !== undefined
					? normalizeLiveTranslateOutputRoute(patch.outputRoute, state.outputRoute)
					: state.outputRoute
			const nextVolume =
				patch.volume !== undefined
					? clampLiveTranslateVolume(patch.volume, state.volume)
					: state.volume
			const nextMuted = typeof patch.muted === 'boolean' ? patch.muted : state.muted

			const routeChanged = nextRoute !== state.outputRoute
			const needsReconnect =
				nextEnabled &&
				(!state.enabled ||
					nextProfile !== state.profile ||
					nextVoice !== state.voiceName ||
					nextLang !== state.targetLanguage ||
					nextTrack !== state.sourceTrack)

			const updated: LiveTranslateFsmState = {
				...state,
				enabled: nextEnabled,
				profile: nextProfile,
				voiceName: nextVoice,
				targetLanguage: nextLang,
				sourceTrack: nextTrack,
				outputRoute: nextRoute,
				volume: nextVolume,
				muted: nextMuted,
			}

			if (!nextEnabled) {
				const offState: LiveTranslateFsmState = {
					...updated,
					phase: 'off',
					speaking: false,
					level: 0,
					firstStreamSentAtMs: 0,
					sourceText: '',
					translatedText: '',
				}
				return {
					state: offState,
					effects: [
						{ type: 'clear_timers' },
						{ type: 'close_stream', flushUsage: true, flushOutputs: true },
						{ type: 'emit_state', force: true },
					],
				}
			}

			if (updated.sessionPhase === 'paused') {
				const pausedState: LiveTranslateFsmState = {
					...updated,
					phase: 'paused',
				}
				return {
					state: pausedState,
					effects: [{ type: 'emit_state', force: true }],
				}
			}

			if (needsReconnect) {
				return {
					state: updated,
					effects: [{ type: 'flush_outputs' }, { type: 'open_stream' }],
				}
			}

			const effects: LiveTranslateFsmEffect[] = []
			if (routeChanged) {
				effects.push({ type: 'flush_outputs' })
			}
			if (
				resolveActiveLiveTranslateOutputRoute(
					updated.mode,
					updated.outputRoute,
					updated.helperReady,
				) === 'helper'
			) {
				effects.push({ type: 'sync_helper_volume' })
			}
			effects.push({ type: 'emit_state', force: true })
			return { state: updated, effects }
		}

		case 'stream_ready': {
			if (!state.enabled || state.sessionPhase === 'paused') return { state, effects: [] }
			const next: LiveTranslateFsmState = {
				...state,
				reconnectAttempts: 0,
				phase: 'ready',
				error: undefined,
			}
			const effects: LiveTranslateFsmEffect[] = []
			if (
				resolveActiveLiveTranslateOutputRoute(next.mode, next.outputRoute, next.helperReady) ===
				'helper'
			) {
				effects.push({ type: 'sync_helper_volume' })
			}
			effects.push({ type: 'emit_state', force: true })
			return { state: next, effects }
		}

		case 'stream_input_transcript': {
			if (!state.enabled || state.sessionPhase === 'paused') return { state, effects: [] }
			const next: LiveTranslateFsmState = {
				...state,
				sourceText: appendLiveTranslateTranscript(state.sourceText, input.text).slice(-260),
			}
			return { state: next, effects: [{ type: 'emit_state', force: true }] }
		}

		case 'stream_output_transcript': {
			if (!state.enabled || state.sessionPhase === 'paused') return { state, effects: [] }
			const next: LiveTranslateFsmState = {
				...state,
				translatedText: appendLiveTranslateTranscript(state.translatedText, input.text).slice(-320),
			}
			return { state: next, effects: [{ type: 'emit_state', force: true }] }
		}

		case 'stream_speech_audio': {
			if (!state.enabled || state.sessionPhase === 'paused') return { state, effects: [] }
			const effects: LiveTranslateFsmEffect[] = []
			let latencyMs = state.latencyMs
			let speaking = state.speaking
			let phase = state.phase
			let translatedAudioSec = state.translatedAudioSec

			if (input.isSpeech) {
				speaking = true
				phase = 'speaking'
				translatedAudioSec += input.durationSec
				if (latencyMs === null && state.firstStreamSentAtMs > 0) {
					latencyMs = Math.max(1, nowMs - state.firstStreamSentAtMs)
				}
				effects.push({ type: 'arm_speak_decay', delayMs: 900 })
			}
			const level = Math.min(1, Math.round(input.peak * 3.5 * 100) / 100)
			const shouldEmit = nowMs - state.lastAudioEmitMs >= 120
			const next: LiveTranslateFsmState = {
				...state,
				latencyMs,
				speaking,
				phase,
				level,
				translatedAudioSec,
				lastAudioEmitMs: shouldEmit ? nowMs : state.lastAudioEmitMs,
			}
			if (shouldEmit) {
				effects.push({ type: 'emit_state', force: true })
			}
			return { state: next, effects }
		}

		case 'stream_speak_decay': {
			if (!state.speaking && state.level === 0) return { state, effects: [] }
			const next: LiveTranslateFsmState = {
				...state,
				speaking: false,
				level: 0,
				phase: state.phase === 'speaking' ? 'ready' : state.phase,
			}
			return { state: next, effects: [{ type: 'emit_state', force: true }] }
		}

		case 'stream_turn_complete': {
			if (!state.enabled || state.sessionPhase === 'paused') return { state, effects: [] }
			const next: LiveTranslateFsmState = {
				...state,
				sourceText: '',
				translatedText: '',
			}
			return { state: next, effects: [{ type: 'emit_state', force: true }] }
		}

		case 'stream_error': {
			const next: LiveTranslateFsmState = {
				...state,
				phase: 'error',
				error: input.message,
			}
			return { state: next, effects: [{ type: 'emit_state', force: true }] }
		}

		case 'stream_closed': {
			const cleared: LiveTranslateFsmState = {
				...state,
				speaking: false,
				level: 0,
			}
			if (input.intentional || !state.enabled || state.sessionPhase !== 'recording') {
				return { state: cleared, effects: [] }
			}
			if (state.reconnectAttempts >= 4) {
				const errState: LiveTranslateFsmState = {
					...cleared,
					phase: 'error',
					error: input.reason || `同传连接断开 (${input.code ?? 0})`,
				}
				return { state: errState, effects: [{ type: 'emit_state', force: true }] }
			}
			const nextAttempts = state.reconnectAttempts + 1
			const delayMs = Math.min(5000, input.reconnectBaseMs * 2 ** (nextAttempts - 1))
			const reconnecting: LiveTranslateFsmState = {
				...cleared,
				reconnectAttempts: nextAttempts,
				phase: 'connecting',
				error: undefined,
			}
			return {
				state: reconnecting,
				effects: [
					{ type: 'emit_state', force: true },
					{ type: 'schedule_reconnect', delayMs },
				],
			}
		}
	}
}

interface ActiveLiveTranslateRuntime {
	state: LiveTranslateFsmState
	stream: LiveTranslateStreamSession | null
	reconnectTimer: ClockTimerHandle | null
	speakDecayTimer: ClockTimerHandle | null
	bothMicPending: Int16Array[]
	bothRemotePending: Int16Array[]
	usage: LiveTranslateUsageAcc
}

export interface LiveTranslateControllerOptions {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly reconnectBaseMs: number
	readonly createSession?: (options: {
		meetingId: string
		profile: LiveTranslateProfile
		targetLanguage: LiveTranslateLanguageCode
		voiceName: LiveTranslateVoiceName
		glossary: string[]
		callbacks: LiveTranslateStreamCallbacks
	}) => LiveTranslateStreamSession
	readonly isCloudAudioAllowed: (meetingId: string) => boolean
	readonly sendHelperBinary?: (meetingId: string, payload: Buffer) => boolean
	readonly onBrowserAudio?: (meetingId: string, pcm16: Int16Array, sampleRate: number) => void
	readonly onEmitWs: (event: LiveWsEvent) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
	readonly onRecordUsage: (input: UsageEventInput) => void
}

export class LiveTranslateController {
	private readonly opts: LiveTranslateControllerOptions
	private readonly sessions = new Map<string, ActiveLiveTranslateRuntime>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: LiveTranslateControllerOptions) {
		this.opts = options

		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'LiveTranslateFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				this.dispatch(ev.meetingId, {
					type: 'session_phase_changed',
					phase: ev.payload.phase,
					sessionEpoch: ev.sessionEpoch,
					mode: ev.payload.mode,
					destinationPolicy: ev.payload.destinationPolicy,
				})
				if (
					ev.payload.phase === 'completed' ||
					ev.payload.phase === 'draining' ||
					ev.payload.phase === 'finalizing' ||
					ev.payload.phase === 'discarded'
				) {
					this.sessions.delete(ev.meetingId)
				}
			}),
			this.opts.realtimeBus.subscribe('session.mode_changed', 'LiveTranslateFSM', (ev) => {
				if (!this.sessions.has(ev.meetingId)) return
				this.dispatch(ev.meetingId, {
					type: 'session_mode_changed',
					mode: ev.payload.mode,
				})
			}),
			this.opts.realtimeBus.subscribe('hotwords.updated', 'LiveTranslateFSM', (ev) => {
				if (!this.sessions.has(ev.meetingId)) return
				this.dispatch(ev.meetingId, {
					type: 'hotwords_updated',
					hotwords: ev.payload.hotwords,
				})
			}),
			this.opts.realtimeBus.subscribe('audio.pcm_written', 'LiveTranslateFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				if (ev.payload.muted || !ev.payload.liveEgressAllowed) {
					if (ev.payload.track === 'mic') rt.bothMicPending.length = 0
					else rt.bothRemotePending.length = 0
					return
				}
				this.feedPcm(rt, ev.payload.track, ev.payload.pcm16)
			}),
		)
	}

	initMeeting(input: {
		meetingId: string
		sessionEpoch: number
		mode: RecordingMode
		destinationPolicy: AudioDestinationPolicy
		settings: LiveTranslateSettings
		hotwords: readonly string[]
	}): void {
		const existing = this.sessions.get(input.meetingId)
		if (existing) {
			this.clearTimers(existing)
			existing.stream?.close()
		}
		const state = createInitialLiveTranslateState(input.meetingId, input.settings, {
			sessionEpoch: input.sessionEpoch,
			mode: input.mode,
			destinationPolicy: input.destinationPolicy,
			hotwords: input.hotwords,
		})
		const rt: ActiveLiveTranslateRuntime = {
			state,
			stream: null,
			reconnectTimer: null,
			speakDecayTimer: null,
			bothMicPending: [],
			bothRemotePending: [],
			usage: {
				model: input.settings.profile,
				audioMs: 0,
				inputBytes: 0,
				outputAudioMs: 0,
				outputBytes: 0,
				inputChars: 0,
				outputChars: 0,
				sessionsOpened: 0,
				errors: 0,
				latencyMsSum: 0,
				latencyCount: 0,
			},
		}
		this.sessions.set(input.meetingId, rt)
	}

	notifyHelperReadyChanged(meetingId: string, helperReady: boolean): void {
		if (!this.sessions.has(meetingId)) return
		this.dispatch(meetingId, { type: 'helper_ready_changed', helperReady })
	}

	notifyTrackMuteChanged(meetingId: string, track: AudioTrack, muted: boolean): void {
		const rt = this.sessions.get(meetingId)
		if (!rt || !muted) return
		if (track === 'mic') rt.bothMicPending.length = 0
		else rt.bothRemotePending.length = 0
		const eff = resolveEffectiveLiveTranslateSourceTrack(rt.state.mode, rt.state.sourceTrack)
		if (eff === track) {
			this.flushOutputs(rt)
		}
	}

	getState(meetingId: string): MeetingLiveTranslateState | null {
		const rt = this.sessions.get(meetingId)
		return rt ? projectLiveTranslateSnapshot(rt.state) : null
	}

	listStates(): MeetingLiveTranslateState[] {
		return [...this.sessions.values()].map((rt) => projectLiveTranslateSnapshot(rt.state))
	}

	flush(meetingId: string): MeetingLiveTranslateState {
		const rt = this.sessions.get(meetingId)
		if (!rt) throw new Error(`Active meeting session not found: ${meetingId}`)
		this.flushOutputs(rt)
		return projectLiveTranslateSnapshot(rt.state)
	}

	updateSettings(
		meetingId: string,
		patch: UpdateMeetingLiveTranslateInput,
	): MeetingLiveTranslateState {
		const rt = this.sessions.get(meetingId)
		if (!rt) throw new Error(`Active meeting session not found: ${meetingId}`)
		this.dispatch(meetingId, { type: 'update_settings', patch })
		return projectLiveTranslateSnapshot(rt.state)
	}

	private clearTimers(rt: ActiveLiveTranslateRuntime): void {
		this.opts.clock.clearTimeout(rt.reconnectTimer)
		rt.reconnectTimer = null
		this.opts.clock.clearTimeout(rt.speakDecayTimer)
		rt.speakDecayTimer = null
	}

	private syncHelperVolume(rt: ActiveLiveTranslateRuntime): void {
		if (!rt.state.helperReady) return
		const effectiveVol = rt.state.muted ? 0 : rt.state.volume
		this.opts.sendHelperBinary?.(rt.state.meetingId, encodeHelperPlaybackVolume(effectiveVol))
	}

	private flushOutputs(rt: ActiveLiveTranslateRuntime): void {
		if (rt.state.helperReady) {
			this.opts.sendHelperBinary?.(rt.state.meetingId, encodeHelperPlaybackFlush())
		}
		this.opts.onEmitWs({ type: 'live_translate_flush', meetingId: rt.state.meetingId })
		this.opts.realtimeBus.publish(
			{
				meetingId: rt.state.meetingId,
				sessionEpoch: rt.state.sessionEpoch,
				type: 'live_translate.event',
				payload: {
					state: projectLiveTranslateSnapshot(rt.state),
					flushed: true,
				},
			},
			'LiveTranslateFSM',
		)
	}

	flushUsage(meetingId: string): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		this.flushRuntimeUsage(rt)
	}

	private flushRuntimeUsage(rt: ActiveLiveTranslateRuntime): void {
		const acc = rt.usage
		if (
			acc.sessionsOpened === 0 &&
			acc.audioMs === 0 &&
			acc.outputAudioMs === 0 &&
			acc.outputChars === 0 &&
			acc.errors === 0
		) {
			return
		}
		const snapshot = { ...acc }
		acc.audioMs = 0
		acc.inputBytes = 0
		acc.outputAudioMs = 0
		acc.outputBytes = 0
		acc.inputChars = 0
		acc.outputChars = 0
		acc.sessionsOpened = 0
		acc.errors = 0
		acc.latencyMsSum = 0
		acc.latencyCount = 0
		this.opts.onRecordUsage({
			meetingId: rt.state.meetingId,
			category: 'live_translate',
			operation: 'live_interpret',
			provider: 'gemini',
			model: snapshot.model,
			status: snapshot.errors > 0 && snapshot.outputAudioMs === 0 ? 'error' : 'ok',
			requestCount: Math.max(1, snapshot.sessionsOpened),
			inputChars: snapshot.inputChars,
			outputChars: snapshot.outputChars,
			audioMs: snapshot.audioMs,
			outputAudioMs: snapshot.outputAudioMs,
			inputBytes: snapshot.inputBytes,
			outputBytes: snapshot.outputBytes,
			latencyMs:
				snapshot.latencyCount > 0 ? Math.round(snapshot.latencyMsSum / snapshot.latencyCount) : 0,
		})
	}

	private emitState(rt: ActiveLiveTranslateRuntime): void {
		const snapshot = projectLiveTranslateSnapshot(rt.state)
		this.opts.onEmitWs({
			type: 'live_translate_status',
			meetingId: rt.state.meetingId,
			state: snapshot,
		})
		this.opts.realtimeBus.publish(
			{
				meetingId: rt.state.meetingId,
				sessionEpoch: rt.state.sessionEpoch,
				type: 'live_translate.event',
				payload: { state: snapshot },
			},
			'LiveTranslateFSM',
		)
	}

	private openStream(rt: ActiveLiveTranslateRuntime): void {
		const s = rt.state
		if (s.sessionPhase !== 'recording' || !s.enabled) return
		if (s.destinationPolicy === 'local_only' || !this.opts.isCloudAudioAllowed(s.meetingId)) {
			this.dispatch(s.meetingId, { type: 'privacy_blocked' })
			return
		}

		this.opts.clock.clearTimeout(rt.reconnectTimer)
		rt.reconnectTimer = null
		const prev = rt.stream
		rt.stream = null
		prev?.close()
		rt.bothMicPending.length = 0
		rt.bothRemotePending.length = 0

		rt.state = {
			...rt.state,
			firstStreamSentAtMs: 0,
			latencyMs: null,
			speaking: false,
			level: 0,
			sourceText: '',
			translatedText: '',
			error: undefined,
			phase: 'connecting',
		}
		this.emitState(rt)

		if (!this.opts.createSession) {
			rt.state = {
				...rt.state,
				phase: 'error',
				error: 'Live Translate 未配置',
			}
			this.emitState(rt)
			return
		}

		const glossary = rt.state.useGlossary ? [...rt.state.hotwords] : []
		const lang = getLiveTranslateLanguage(rt.state.targetLanguage)
		const telemetryId = this.opts.onEmitTelemetry({
			kind: 'live_translate',
			status: 'running',
			label: `连接语音同传 → ${lang.label}`,
			detail: rt.state.profile,
			model: rt.state.profile,
			meetingId: rt.state.meetingId,
		})
		const t0 = this.opts.clock.perfNow()

		try {
			rt.usage.model = rt.state.profile
			rt.usage.sessionsOpened += 1
			const stream = this.opts.createSession({
				meetingId: rt.state.meetingId,
				profile: rt.state.profile,
				targetLanguage: rt.state.targetLanguage,
				voiceName: rt.state.voiceName,
				glossary,
				callbacks: {
					onReady: () => {
						if (rt.stream !== stream) return
						this.dispatch(rt.state.meetingId, { type: 'stream_ready' })
						const activeRoute = resolveActiveLiveTranslateOutputRoute(
							rt.state.mode,
							rt.state.outputRoute,
							rt.state.helperReady,
						)
						this.opts.onEmitTelemetry({
							id: telemetryId,
							kind: 'live_translate',
							status: 'ok',
							label: `语音同传就绪 → ${lang.label}`,
							detail: `${rt.state.profile} · ${activeRoute}`,
							model: rt.state.profile,
							latencyMs: Math.round(this.opts.clock.perfNow() - t0),
							meetingId: rt.state.meetingId,
						})
					},
					onInputTranscript: (text) => {
						if (rt.stream !== stream) return
						rt.usage.inputChars += text.length
						this.dispatch(rt.state.meetingId, { type: 'stream_input_transcript', text })
					},
					onOutputTranscript: (text) => {
						if (rt.stream !== stream) return
						rt.usage.outputChars += text.length
						this.dispatch(rt.state.meetingId, { type: 'stream_output_transcript', text })
					},
					onAudio: (pcm16, sampleRate) => {
						if (
							rt.stream !== stream ||
							rt.state.sessionPhase !== 'recording' ||
							!rt.state.enabled
						) {
							return
						}
						const info = analyzePcm16(pcm16)
						if (info.isIdlePadding) return

						const chunkOutMs = Math.round((pcm16.length / Math.max(1, sampleRate)) * 1000)
						rt.usage.outputAudioMs += chunkOutMs
						rt.usage.outputBytes += pcm16.byteLength
						const prevLatency = rt.state.latencyMs

						this.dispatch(rt.state.meetingId, {
							type: 'stream_speech_audio',
							peak: info.peak,
							durationSec: pcm16.length / Math.max(1, sampleRate),
							isSpeech: info.isSpeech,
						})
						if (prevLatency === null && rt.state.latencyMs !== null) {
							rt.usage.latencyMsSum += rt.state.latencyMs
							rt.usage.latencyCount += 1
						}

						if (!rt.state.muted) {
							const activeRoute = resolveActiveLiveTranslateOutputRoute(
								rt.state.mode,
								rt.state.outputRoute,
								rt.state.helperReady,
							)
							if (activeRoute === 'helper' && rt.state.helperReady) {
								const sent = this.opts.sendHelperBinary?.(
									rt.state.meetingId,
									encodeHelperPlaybackPcm(pcm16, sampleRate),
								)
								if (!sent) {
									this.opts.onBrowserAudio?.(rt.state.meetingId, pcm16, sampleRate)
								}
							} else {
								this.opts.onBrowserAudio?.(rt.state.meetingId, pcm16, sampleRate)
							}
						}
					},
					onTurnComplete: () => {
						if (rt.stream !== stream) return
						this.dispatch(rt.state.meetingId, { type: 'stream_turn_complete' })
					},
					onError: (err) => {
						if (rt.stream !== stream) return
						rt.usage.errors += 1
						this.opts.onEmitTelemetry({
							id: telemetryId,
							kind: 'live_translate',
							status: 'error',
							label: '语音同传异常',
							detail: err.message,
							model: rt.state.profile,
							meetingId: rt.state.meetingId,
						})
						this.dispatch(rt.state.meetingId, { type: 'stream_error', message: err.message })
					},
					onClose: (info) => {
						if (rt.stream !== stream) return
						rt.stream = null
						this.dispatch(rt.state.meetingId, {
							type: 'stream_closed',
							intentional: Boolean(info.intentional),
							code: info.code,
							reason: info.reason,
							reconnectBaseMs: this.opts.reconnectBaseMs,
						})
					},
				},
			})
			rt.stream = stream
		} catch (err) {
			rt.usage.errors += 1
			const errMsg = err instanceof Error ? err.message : '启动语音同传失败'
			this.opts.onEmitTelemetry({
				id: telemetryId,
				kind: 'live_translate',
				status: 'error',
				label: '语音同传启动失败',
				detail: errMsg,
				model: rt.state.profile,
				meetingId: rt.state.meetingId,
			})
			rt.state = {
				...rt.state,
				phase: 'error',
				error: errMsg,
			}
			this.emitState(rt)
		}
	}

	private feedPcm(rt: ActiveLiveTranslateRuntime, track: AudioTrack, pcm16: Int16Array): void {
		if (!rt.state.enabled || !rt.stream || rt.state.sessionPhase !== 'recording') return
		const effective = resolveEffectiveLiveTranslateSourceTrack(rt.state.mode, rt.state.sourceTrack)
		if (effective === 'mic' && track !== 'mic') return
		if (effective === 'remote' && track !== 'remote') return

		const sendFrame = (frame: Int16Array) => {
			if (!rt.stream) return
			if (!rt.state.firstStreamSentAtMs) {
				rt.state = { ...rt.state, firstStreamSentAtMs: this.opts.clock.now() }
			}
			rt.stream.sendPcm16(frame)
			rt.usage.audioMs += Math.round((frame.length / 16000) * 1000)
			rt.usage.inputBytes += frame.byteLength
		}

		if (effective === 'both') {
			if (track === 'mic') {
				rt.bothMicPending.push(pcm16)
				if (rt.bothMicPending.length > 8) rt.bothMicPending.shift()
			} else {
				rt.bothRemotePending.push(pcm16)
				if (rt.bothRemotePending.length > 8) rt.bothRemotePending.shift()
			}
			if (rt.bothMicPending.length > 0 && rt.bothRemotePending.length > 0) {
				const a = rt.bothMicPending.shift()!
				const b = rt.bothRemotePending.shift()!
				sendFrame(mixPcm16Frames(a, b))
			} else if (rt.bothMicPending.length >= 4) {
				sendFrame(rt.bothMicPending.shift()!)
			} else if (rt.bothRemotePending.length >= 4) {
				sendFrame(rt.bothRemotePending.shift()!)
			}
			return
		}

		sendFrame(pcm16)
	}

	dispatch(meetingId: string, input: LiveTranslateFsmInput): LiveTranslateFsmState | null {
		const rt = this.sessions.get(meetingId)
		if (!rt) return null
		const { state, effects } = stepLiveTranslateFsm(rt.state, input, this.opts.clock.now())
		rt.state = state

		for (const eff of effects) {
			switch (eff.type) {
				case 'clear_timers':
					this.clearTimers(rt)
					break
				case 'close_stream': {
					rt.bothMicPending.length = 0
					rt.bothRemotePending.length = 0
					const prev = rt.stream
					rt.stream = null
					prev?.close()
					if (eff.flushUsage) this.flushRuntimeUsage(rt)
					if (eff.flushOutputs) this.flushOutputs(rt)
					break
				}
				case 'open_stream':
					this.openStream(rt)
					break
				case 'sync_helper_volume':
					this.syncHelperVolume(rt)
					break
				case 'flush_outputs':
					this.flushOutputs(rt)
					break
				case 'schedule_reconnect':
					this.opts.clock.clearTimeout(rt.reconnectTimer)
					rt.reconnectTimer = this.opts.clock.setTimeout(() => {
						rt.reconnectTimer = null
						const latest = this.sessions.get(meetingId)
						if (latest && latest.state.sessionPhase === 'recording' && latest.state.enabled) {
							this.openStream(latest)
						}
					}, eff.delayMs)
					break
				case 'arm_speak_decay':
					this.opts.clock.clearTimeout(rt.speakDecayTimer)
					rt.speakDecayTimer = this.opts.clock.setTimeout(() => {
						rt.speakDecayTimer = null
						this.dispatch(meetingId, { type: 'stream_speak_decay' })
					}, eff.delayMs)
					break
				case 'emit_state':
					this.emitState(rt)
					break
			}
		}

		return rt.state
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const rt of this.sessions.values()) {
			this.clearTimers(rt)
			const s = rt.stream
			rt.stream = null
			s?.close()
			this.flushRuntimeUsage(rt)
		}
		this.sessions.clear()
	}
}
