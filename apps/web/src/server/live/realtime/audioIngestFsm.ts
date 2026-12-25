import { existsSync } from 'node:fs'
import WebSocket from 'ws'
import type {
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	LiveWsEvent,
	RecordingMode,
} from '../../../shared/types.ts'
import { computeRawPcmEnergy } from '../../compute/acousticSilence.ts'
import { computePcmRmsLevel, IncrementalWavWriter } from '../../wavWriter.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

const SPEECH_RMS_THRESHOLD = 0.025
const MAX_HELPER_RECONNECT_ATTEMPTS = 8

export type AudioIngestConnectionPhase =
	'disconnected' | 'connecting' | 'streaming' | 'reconnecting' | 'faulted' | 'stopped'

export interface AudioIngestFsmState {
	readonly meetingId: string
	readonly sessionEpoch: number
	readonly captureGeneration: number
	readonly sessionPhase: LiveSessionPhase
	readonly connPhase: AudioIngestConnectionPhase
	readonly mode: RecordingMode
	readonly destinationPolicy: AudioDestinationPolicy
	readonly inputMuted: Readonly<Record<AudioTrack, boolean>>
	readonly publishedSamples: Readonly<Record<AudioTrack, number>>
	readonly ambientFloorRms: Readonly<Record<AudioTrack, number>>
	readonly levels: Readonly<Record<AudioTrack, number>>
	readonly reconnectAttempts: number
	readonly hasConnectedOnce: boolean
	readonly helperPlaybackSupported: boolean
	readonly faultError?: string
}

export type AudioIngestFsmInput =
	| {
			type: 'session_phase_changed'
			phase: LiveSessionPhase
			sessionEpoch: number
			captureGeneration: number
			mode: RecordingMode
			destinationPolicy: AudioDestinationPolicy
	  }
	| {
			type: 'session_mode_changed'
			mode: RecordingMode
			captureGeneration: number
	  }
	| {
			type: 'set_input_muted'
			track: AudioTrack
			muted: boolean
	  }
	| {
			type: 'sync_published_samples'
			track: AudioTrack
			samples: number
	  }
	| {
			type: 'helper_open'
			playbackSupported: boolean
	  }
	| {
			type: 'helper_closed'
			wasOpened: boolean
			reconnectBaseMs: number
			allowMockFallback?: boolean
	  }
	| {
			type: 'wav_write_fault'
			track: AudioTrack
			error: string
	  }

export type AudioIngestFsmEffect =
	| { type: 'connect_helper'; mode: RecordingMode }
	| { type: 'disconnect_helper' }
	| { type: 'schedule_helper_reconnect'; delayMs: number; attempt: number }
	| { type: 'clear_timers' }
	| { type: 'notify_helper_playback'; ready: boolean }
	| { type: 'emit_zero_level' }
	| { type: 'emit_helper_fault'; error: string }

export function createInitialAudioIngestState(
	meetingId: string,
	options?: {
		sessionEpoch?: number
		captureGeneration?: number
		mode?: RecordingMode
		destinationPolicy?: AudioDestinationPolicy
		initialSamples?: Partial<Record<AudioTrack, number>>
	},
): AudioIngestFsmState {
	return {
		meetingId,
		sessionEpoch: options?.sessionEpoch ?? 0,
		captureGeneration: options?.captureGeneration ?? 0,
		sessionPhase: 'idle',
		connPhase: 'disconnected',
		mode: options?.mode ?? 'dual',
		destinationPolicy: options?.destinationPolicy ?? 'cloud_allowed',
		inputMuted: { mic: false, remote: false },
		publishedSamples: {
			mic: Math.max(0, options?.initialSamples?.mic ?? 0),
			remote: Math.max(0, options?.initialSamples?.remote ?? 0),
		},
		ambientFloorRms: { mic: 0, remote: 0 },
		levels: { mic: 0, remote: 0 },
		reconnectAttempts: 0,
		hasConnectedOnce: false,
		helperPlaybackSupported: false,
	}
}

export function isTrackEnabledInMode(mode: RecordingMode, track: AudioTrack): boolean {
	if (mode === 'dual') return true
	return mode === track
}

export function computeLiveEgressAllowed(input: {
	tokenMatchesActive: boolean
	destinationPolicy: AudioDestinationPolicy
	hasLocalOnlyHistory: boolean
	sessionPhase: LiveSessionPhase
	mode: RecordingMode
	track: AudioTrack
	trackInputMuted: boolean
}): boolean {
	return (
		input.tokenMatchesActive &&
		input.destinationPolicy === 'cloud_allowed' &&
		!input.hasLocalOnlyHistory &&
		input.sessionPhase === 'recording' &&
		isTrackEnabledInMode(input.mode, input.track) &&
		!input.trackInputMuted
	)
}

export function stepAudioIngestFsm(
	state: AudioIngestFsmState,
	input: AudioIngestFsmInput,
): { state: AudioIngestFsmState; effects: AudioIngestFsmEffect[] } {
	switch (input.type) {
		case 'session_phase_changed': {
			const nextBase: AudioIngestFsmState = {
				...state,
				sessionEpoch: input.sessionEpoch,
				captureGeneration: input.captureGeneration,
				sessionPhase: input.phase,
				mode: input.mode,
				destinationPolicy: input.destinationPolicy,
			}

			if (input.phase === 'recording') {
				if (state.connPhase === 'faulted') {
					return { state: nextBase, effects: [] }
				}
				const shouldConnect = state.connPhase === 'disconnected' || state.connPhase === 'stopped'
				return {
					state: {
						...nextBase,
						connPhase: shouldConnect ? 'connecting' : state.connPhase,
						reconnectAttempts: shouldConnect ? 0 : state.reconnectAttempts,
					},
					effects: shouldConnect ? [{ type: 'connect_helper', mode: input.mode }] : [],
				}
			}

			if (
				input.phase === 'paused' ||
				input.phase === 'draining' ||
				input.phase === 'finalizing' ||
				input.phase === 'completed' ||
				input.phase === 'discarded'
			) {
				return {
					state: {
						...nextBase,
						connPhase: 'stopped',
						helperPlaybackSupported: false,
						levels: { mic: 0, remote: 0 },
					},
					effects: [
						{ type: 'clear_timers' },
						{ type: 'disconnect_helper' },
						{ type: 'notify_helper_playback', ready: false },
					],
				}
			}

			return { state: nextBase, effects: [] }
		}

		case 'session_mode_changed': {
			const nextLevels = {
				mic: input.mode === 'remote' ? 0 : state.levels.mic,
				remote: input.mode === 'mic' ? 0 : state.levels.remote,
			}
			const nextState: AudioIngestFsmState = {
				...state,
				mode: input.mode,
				captureGeneration: input.captureGeneration,
				levels: nextLevels,
			}
			const effects: AudioIngestFsmEffect[] = [{ type: 'emit_zero_level' }]
			if (
				(state.sessionPhase === 'recording' || state.sessionPhase === 'sealing') &&
				state.connPhase !== 'faulted'
			) {
				effects.push(
					{ type: 'clear_timers' },
					{ type: 'disconnect_helper' },
					{ type: 'connect_helper', mode: input.mode },
				)
				return {
					state: { ...nextState, connPhase: 'connecting', reconnectAttempts: 0 },
					effects,
				}
			}
			return { state: nextState, effects }
		}

		case 'set_input_muted': {
			const nextMuted = { ...state.inputMuted, [input.track]: input.muted }
			const nextLevels = input.muted ? { ...state.levels, [input.track]: 0 } : state.levels
			return {
				state: {
					...state,
					inputMuted: nextMuted,
					levels: nextLevels,
				},
				effects: input.muted ? [{ type: 'emit_zero_level' }] : [],
			}
		}

		case 'sync_published_samples': {
			return {
				state: {
					...state,
					publishedSamples: {
						...state.publishedSamples,
						[input.track]: Math.max(state.publishedSamples[input.track], input.samples),
					},
				},
				effects: [],
			}
		}

		case 'helper_open': {
			return {
				state: {
					...state,
					connPhase: 'streaming',
					reconnectAttempts: 0,
					hasConnectedOnce: true,
					helperPlaybackSupported: input.playbackSupported,
				},
				effects: [{ type: 'notify_helper_playback', ready: input.playbackSupported }],
			}
		}

		case 'helper_closed': {
			const everOpened = state.hasConnectedOnce || input.wasOpened
			const base: AudioIngestFsmState = {
				...state,
				hasConnectedOnce: everOpened,
				helperPlaybackSupported: false,
			}
			if (state.sessionPhase !== 'recording' || state.connPhase === 'faulted') {
				return {
					state: { ...base, connPhase: 'disconnected' },
					effects: [{ type: 'notify_helper_playback', ready: false }],
				}
			}
			// Only fall back to disconnected silently when mock pulses are explicitly active and Helper never opened.
			if (!everOpened && input.allowMockFallback) {
				return {
					state: { ...base, connPhase: 'disconnected' },
					effects: [{ type: 'notify_helper_playback', ready: false }],
				}
			}
			if (state.reconnectAttempts >= MAX_HELPER_RECONNECT_ATTEMPTS) {
				const errMsg = everOpened
					? `Helper WebSocket reconnect exhausted (${MAX_HELPER_RECONNECT_ATTEMPTS} attempts)`
					: `Helper WebSocket initial handshake failed (${MAX_HELPER_RECONNECT_ATTEMPTS} attempts)`
				return {
					state: { ...base, connPhase: 'faulted', faultError: errMsg },
					effects: [
						{ type: 'clear_timers' },
						{ type: 'notify_helper_playback', ready: false },
						{ type: 'emit_helper_fault', error: errMsg },
					],
				}
			}
			const attempt = state.reconnectAttempts + 1
			const delayMs = Math.min(5000, input.reconnectBaseMs * attempt)
			return {
				state: {
					...base,
					connPhase: 'reconnecting',
					reconnectAttempts: attempt,
				},
				effects: [
					{ type: 'notify_helper_playback', ready: false },
					{ type: 'schedule_helper_reconnect', delayMs, attempt },
				],
			}
		}

		case 'wav_write_fault': {
			return {
				state: {
					...state,
					connPhase: 'faulted',
					faultError: `${input.track}: ${input.error}`,
				},
				effects: [{ type: 'clear_timers' }, { type: 'disconnect_helper' }],
			}
		}
	}
}

interface ActiveIngestRuntime {
	state: AudioIngestFsmState
	writers: Record<AudioTrack, IncrementalWavWriter | null>
	helperWs: WebSocket | null
	helperStreamMode: RecordingMode
	reconnectTimer: ClockTimerHandle | null
	mockPulseTimer: ClockTimerHandle | null
}

export interface AudioIngestControllerOptions {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly helperWsUrl?: string
	readonly mockAutoPulseMs: number
	readonly reconnectBaseMs: number
	readonly getSttId: () => string
	readonly isHelperPlaybackAvailable?: () => boolean
	readonly isCaptureTokenActive: (meetingId: string, captureGeneration: number) => boolean
	readonly hasLocalOnlyPolicy: (meetingId: string) => boolean
	readonly resolveAudioPath: (meetingId: string, track: AudioTrack) => string | null
	readonly onHelperPlaybackReadyChanged?: (meetingId: string, ready: boolean) => void
	readonly onWriterOpened?: (meetingId: string, track: AudioTrack, samplesWritten: number) => void
	readonly onAfterPcmWritten?: (info: {
		meetingId: string
		track: AudioTrack
		pcm16: Int16Array
		hiSample: number
		muted: boolean
	}) => void
	readonly onWavWriteFault?: (info: {
		meetingId: string
		sessionEpoch: number
		track: AudioTrack
		publishedSamples: number
		error: string
	}) => void
	readonly onEmitWs: (event: LiveWsEvent) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'>) => void
}

export class AudioIngestController {
	private readonly opts: AudioIngestControllerOptions
	private readonly sessions = new Map<string, ActiveIngestRuntime>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: AudioIngestControllerOptions) {
		this.opts = options

		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'AudioIngestFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				if (ev.payload.phase === 'recording') {
					this.ensureWritersForMode(rt, ev.payload.mode)
				}
				this.dispatch(ev.meetingId, {
					type: 'session_phase_changed',
					phase: ev.payload.phase,
					sessionEpoch: ev.sessionEpoch,
					captureGeneration: ev.payload.captureGeneration,
					mode: ev.payload.mode,
					destinationPolicy: ev.payload.destinationPolicy,
				})
			}),
			this.opts.realtimeBus.subscribe('session.mode_changed', 'AudioIngestFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				this.ensureWritersForMode(rt, ev.payload.mode)
				this.dispatch(ev.meetingId, {
					type: 'session_mode_changed',
					mode: ev.payload.mode,
					captureGeneration: ev.payload.captureGeneration,
				})
			}),
		)
	}

	initMeeting(input: {
		meetingId: string
		sessionEpoch: number
		captureGeneration: number
		mode: RecordingMode
		destinationPolicy: AudioDestinationPolicy
		writers: Record<AudioTrack, IncrementalWavWriter | null>
	}): void {
		const prev = this.sessions.get(input.meetingId)
		if (prev) {
			this.clearTimers(prev)
			this.disconnectHelper(prev)
		}
		const state = createInitialAudioIngestState(input.meetingId, {
			sessionEpoch: input.sessionEpoch,
			captureGeneration: input.captureGeneration,
			mode: input.mode,
			destinationPolicy: input.destinationPolicy,
			initialSamples: {
				mic: input.writers.mic?.samplesWritten ?? 0,
				remote: input.writers.remote?.samplesWritten ?? 0,
			},
		})
		this.sessions.set(input.meetingId, {
			state,
			writers: { ...input.writers },
			helperWs: null,
			helperStreamMode: input.mode,
			reconnectTimer: null,
			mockPulseTimer: null,
		})
	}

	private ensureWritersForMode(rt: ActiveIngestRuntime, mode: RecordingMode): void {
		const wantMic = mode === 'dual' || mode === 'mic'
		const wantRemote = mode === 'dual' || mode === 'remote'
		if (wantMic && !rt.writers.mic) {
			const micPath = this.opts.resolveAudioPath(rt.state.meetingId, 'mic')
			if (micPath) {
				rt.writers.mic = new IncrementalWavWriter(micPath, 16000, 1, {
					append: existsSync(micPath),
				})
				this.dispatch(rt.state.meetingId, {
					type: 'sync_published_samples',
					track: 'mic',
					samples: rt.writers.mic.samplesWritten,
				})
				this.opts.onWriterOpened?.(rt.state.meetingId, 'mic', rt.writers.mic.samplesWritten)
			}
		}
		if (wantRemote && !rt.writers.remote) {
			const remotePath = this.opts.resolveAudioPath(rt.state.meetingId, 'remote')
			if (remotePath) {
				rt.writers.remote = new IncrementalWavWriter(remotePath, 16000, 1, {
					append: existsSync(remotePath),
				})
				this.dispatch(rt.state.meetingId, {
					type: 'sync_published_samples',
					track: 'remote',
					samples: rt.writers.remote.samplesWritten,
				})
				this.opts.onWriterOpened?.(rt.state.meetingId, 'remote', rt.writers.remote.samplesWritten)
			}
		}
	}

	getWriter(meetingId: string, track: AudioTrack): IncrementalWavWriter | null {
		return this.sessions.get(meetingId)?.writers[track] ?? null
	}

	setDestinationPolicy(meetingId: string, destinationPolicy: AudioDestinationPolicy): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		rt.state = { ...rt.state, destinationPolicy }
	}

	getState(meetingId: string): AudioIngestFsmState | undefined {
		return this.sessions.get(meetingId)?.state
	}

	sendHelperBinary(meetingId: string, payload: Buffer): boolean {
		const rt = this.sessions.get(meetingId)
		if (
			!rt ||
			!rt.helperWs ||
			rt.helperWs.readyState !== WebSocket.OPEN ||
			!rt.state.helperPlaybackSupported
		) {
			return false
		}
		rt.helperWs.send(payload)
		return true
	}

	setInputMuted(meetingId: string, track: AudioTrack, muted: boolean): boolean {
		if (!this.sessions.has(meetingId)) return false
		this.dispatch(meetingId, { type: 'set_input_muted', track, muted })
		return true
	}

	closeAndRemoveMeeting(meetingId: string): { maxDurationMs: number } {
		const rt = this.sessions.get(meetingId)
		if (!rt) return { maxDurationMs: 0 }
		this.clearTimers(rt)
		this.disconnectHelper(rt)
		const maxDurationMs = Math.max(
			rt.writers.mic?.durationMs ?? 0,
			rt.writers.remote?.durationMs ?? 0,
		)
		rt.writers.mic?.close()
		rt.writers.remote?.close()
		this.sessions.delete(meetingId)
		return { maxDurationMs }
	}

	ingestPcmFrame(meetingId: string, track: AudioTrack, pcm16: Int16Array): void {
		const rt = this.sessions.get(meetingId)
		if (!rt || pcm16.length === 0) return
		if (rt.state.sessionPhase !== 'recording' || rt.state.connPhase === 'faulted') {
			return
		}
		const writer = rt.writers[track]
		if (!writer || !isTrackEnabledInMode(rt.state.mode, track)) {
			rt.state = {
				...rt.state,
				levels: { ...rt.state.levels, [track]: 0 },
			}
			return
		}
		if (writer.isBroken) {
			return
		}

		const muted = rt.state.inputMuted[track]
		const beforeSamples = writer.samplesWritten

		if (muted) {
			try {
				writer.appendZeroSilence(pcm16.length)
			} catch (err) {
				this.handleWriterFault(rt, track, beforeSamples, err)
				return
			}
			const afterSamples = writer.samplesWritten
			if (afterSamples - beforeSamples < pcm16.length || writer.isBroken) {
				this.handleWriterFault(rt, track, beforeSamples, new Error('Short WAV zero-silence write'))
				return
			}
			const zeroFrame = new Int16Array(pcm16.length)
			rt.state = {
				...rt.state,
				publishedSamples: { ...rt.state.publishedSamples, [track]: afterSamples },
				levels: { ...rt.state.levels, [track]: 0 },
			}
			this.opts.onAfterPcmWritten?.({
				meetingId,
				track,
				pcm16: zeroFrame,
				hiSample: afterSamples,
				muted: true,
			})
			this.opts.realtimeBus.publish(
				{
					meetingId,
					sessionEpoch: rt.state.sessionEpoch,
					type: 'audio.pcm_written',
					payload: {
						track,
						pcm16: zeroFrame,
						loSample: beforeSamples,
						hiSample: afterSamples,
						rms: 0,
						peak: 0,
						speechFrame: false,
						muted: true,
						ambientFloorRms: rt.state.ambientFloorRms[track],
						liveEgressAllowed: false,
					},
				},
				'AudioIngestFSM',
			)
			return
		}

		try {
			writer.appendPcm16(pcm16)
		} catch (err) {
			this.handleWriterFault(rt, track, beforeSamples, err)
			return
		}
		const afterSamples = writer.samplesWritten
		if (afterSamples - beforeSamples < pcm16.length || writer.isBroken) {
			this.handleWriterFault(rt, track, beforeSamples, new Error('Short WAV PCM write'))
			return
		}

		const uiLevel = computePcmRmsLevel(pcm16)
		const { rms, peak } = computeRawPcmEnergy(pcm16)
		const prevFloor = rt.state.ambientFloorRms[track]
		const nextFloor =
			rms > 0 && rms <= 0.014 ? (prevFloor === 0 ? rms : prevFloor * 0.92 + rms * 0.08) : prevFloor

		const liveEgressAllowed = computeLiveEgressAllowed({
			tokenMatchesActive: this.opts.isCaptureTokenActive(meetingId, rt.state.captureGeneration),
			destinationPolicy: rt.state.destinationPolicy,
			hasLocalOnlyHistory: this.opts.hasLocalOnlyPolicy(meetingId),
			sessionPhase: rt.state.sessionPhase,
			mode: rt.state.mode,
			track,
			trackInputMuted: false,
		})

		const nextLevels = { ...rt.state.levels, [track]: uiLevel }
		rt.state = {
			...rt.state,
			publishedSamples: { ...rt.state.publishedSamples, [track]: afterSamples },
			ambientFloorRms: { ...rt.state.ambientFloorRms, [track]: nextFloor },
			levels: nextLevels,
		}

		this.opts.onAfterPcmWritten?.({
			meetingId,
			track,
			pcm16,
			hiSample: afterSamples,
			muted: false,
		})

		this.opts.realtimeBus.publish(
			{
				meetingId,
				sessionEpoch: rt.state.sessionEpoch,
				type: 'audio.pcm_written',
				payload: {
					track,
					pcm16,
					loSample: beforeSamples,
					hiSample: afterSamples,
					rms,
					peak,
					speechFrame: uiLevel >= SPEECH_RMS_THRESHOLD,
					muted: false,
					ambientFloorRms: nextFloor,
					liveEgressAllowed,
				},
			},
			'AudioIngestFSM',
		)

		this.opts.realtimeBus.publish(
			{
				meetingId,
				sessionEpoch: rt.state.sessionEpoch,
				type: 'audio.level',
				payload: nextLevels,
			},
			'AudioIngestFSM',
		)
	}

	private handleWriterFault(
		rt: ActiveIngestRuntime,
		track: AudioTrack,
		safePublishedSamples: number,
		err: unknown,
	): void {
		const msg = err instanceof Error ? err.message : String(err)
		rt.state = {
			...rt.state,
			publishedSamples: {
				...rt.state.publishedSamples,
				[track]: safePublishedSamples,
			},
		}
		this.dispatch(rt.state.meetingId, {
			type: 'wav_write_fault',
			track,
			error: msg,
		})
		this.opts.onWavWriteFault?.({
			meetingId: rt.state.meetingId,
			sessionEpoch: rt.state.sessionEpoch,
			track,
			publishedSamples: safePublishedSamples,
			error: msg,
		})
	}

	private clearTimers(rt: ActiveIngestRuntime): void {
		this.opts.clock.clearTimeout(rt.reconnectTimer)
		rt.reconnectTimer = null
		this.opts.clock.clearInterval(rt.mockPulseTimer)
		rt.mockPulseTimer = null
	}

	private disconnectHelper(rt: ActiveIngestRuntime): void {
		const prev = rt.helperWs
		rt.helperWs = null
		if (!prev) return
		prev.removeAllListeners('open')
		prev.removeAllListeners('message')
		prev.removeAllListeners('close')
		prev.removeAllListeners('error')
		// Keep a no-op error listener so late socket errors during close never crash the process.
		prev.on('error', () => {})
		prev.close()
	}

	private startMockPulsesIfConfigured(rt: ActiveIngestRuntime): void {
		if (
			this.opts.mockAutoPulseMs > 0 &&
			this.opts.getSttId() === 'mock-stt' &&
			!rt.mockPulseTimer &&
			rt.state.sessionPhase === 'recording'
		) {
			let tick = 0
			rt.mockPulseTimer = this.opts.clock.setInterval(() => {
				if (rt.state.sessionPhase !== 'recording') return
				tick += 1
				const samples = new Int16Array(320)
				for (let i = 0; i < samples.length; i++) {
					samples[i] = Math.round(Math.sin((i + tick) * 0.25) * 4200)
				}
				const activeMode = rt.state.mode
				const track: AudioTrack =
					activeMode === 'remote'
						? 'remote'
						: activeMode === 'dual' && tick % 2 === 0
							? 'remote'
							: 'mic'
				this.ingestPcmFrame(rt.state.meetingId, track, samples)
			}, this.opts.mockAutoPulseMs)
		}
	}

	private connectHelper(rt: ActiveIngestRuntime, mode: RecordingMode): void {
		rt.helperStreamMode = mode
		this.opts.clock.clearTimeout(rt.reconnectTimer)
		rt.reconnectTimer = null

		if (!this.opts.helperWsUrl) {
			this.startMockPulsesIfConfigured(rt)
			return
		}

		const allowMockFallback = this.opts.mockAutoPulseMs > 0 && this.opts.getSttId() === 'mock-stt'
		try {
			const ws = new WebSocket(`${this.opts.helperWsUrl.replace(/\/+$/, '')}/stream?mode=${mode}`, {
				handshakeTimeout: 1500,
			})
			rt.helperWs = ws
			const boundMeetingId = rt.state.meetingId
			const boundGeneration = rt.state.captureGeneration
			const boundSessionEpoch = rt.state.sessionEpoch
			let opened = false
			let settled = false

			const settleClosed = () => {
				if (settled) return
				settled = true
				if (this.sessions.get(boundMeetingId) !== rt || rt.helperWs !== ws) return
				rt.helperWs = null
				ws.removeAllListeners('message')
				if (!opened && !rt.state.hasConnectedOnce && allowMockFallback) {
					this.startMockPulsesIfConfigured(rt)
				}
				this.dispatch(boundMeetingId, {
					type: 'helper_closed',
					wasOpened: opened,
					reconnectBaseMs: this.opts.reconnectBaseMs,
					allowMockFallback,
				})
			}

			ws.on('open', () => {
				if (
					this.sessions.get(boundMeetingId) !== rt ||
					rt.helperWs !== ws ||
					rt.state.captureGeneration !== boundGeneration ||
					rt.state.sessionEpoch !== boundSessionEpoch
				) {
					ws.removeAllListeners('message')
					ws.close()
					return
				}
				opened = true
				const playback = Boolean(this.opts.isHelperPlaybackAvailable?.())
				this.dispatch(boundMeetingId, {
					type: 'helper_open',
					playbackSupported: playback,
				})
			})
			ws.on('message', (data, isBinary) => {
				if (!isBinary) return
				if (
					this.sessions.get(boundMeetingId) !== rt ||
					rt.helperWs !== ws ||
					rt.state.sessionPhase !== 'recording' ||
					rt.state.captureGeneration !== boundGeneration ||
					rt.state.sessionEpoch !== boundSessionEpoch
				) {
					return
				}
				const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
				if (buf.byteLength < 3) return
				const track: AudioTrack = buf[0] === 0x02 ? 'remote' : 'mic'
				const sampleCount = Math.floor((buf.byteLength - 1) / 2)
				const pcm = new Int16Array(sampleCount)
				for (let i = 0; i < sampleCount; i++) {
					pcm[i] = buf.readInt16LE(1 + i * 2)
				}
				this.ingestPcmFrame(boundMeetingId, track, pcm)
			})
			ws.on('error', () => {
				settleClosed()
			})
			ws.on('close', () => {
				settleClosed()
			})
		} catch {
			if (allowMockFallback && !rt.state.hasConnectedOnce) {
				this.startMockPulsesIfConfigured(rt)
			}
			this.dispatch(rt.state.meetingId, {
				type: 'helper_closed',
				wasOpened: false,
				reconnectBaseMs: this.opts.reconnectBaseMs,
				allowMockFallback,
			})
		}
	}

	dispatch(meetingId: string, input: AudioIngestFsmInput): AudioIngestFsmState | null {
		const rt = this.sessions.get(meetingId)
		if (!rt) return null
		const { state, effects } = stepAudioIngestFsm(rt.state, input)
		rt.state = state

		for (const eff of effects) {
			switch (eff.type) {
				case 'clear_timers':
					this.clearTimers(rt)
					break
				case 'disconnect_helper':
					this.disconnectHelper(rt)
					break
				case 'connect_helper':
					this.connectHelper(rt, eff.mode)
					break
				case 'notify_helper_playback':
					this.opts.onHelperPlaybackReadyChanged?.(meetingId, eff.ready)
					break
				case 'emit_helper_fault': {
					const faultTrack: AudioTrack = rt.state.mode === 'remote' ? 'remote' : 'mic'
					this.opts.onEmitTelemetry({
						kind: 'stt',
						status: 'error',
						label: 'Helper 音频采集断连',
						detail: eff.error,
						meetingId,
					})
					this.opts.onWavWriteFault?.({
						meetingId,
						sessionEpoch: rt.state.sessionEpoch,
						track: faultTrack,
						publishedSamples: rt.state.publishedSamples[faultTrack],
						error: eff.error,
					})
					break
				}
				case 'emit_zero_level':
					this.opts.onEmitWs({
						type: 'audio_level',
						meetingId,
						mic: rt.state.levels.mic,
						remote: rt.state.levels.remote,
					})
					break
				case 'schedule_helper_reconnect':
					this.opts.onEmitTelemetry({
						kind: 'stt',
						status: 'running',
						label: '音频采集桥接重连中…',
						detail: `第 ${eff.attempt} 次重连`,
						meetingId,
					})
					this.opts.clock.clearTimeout(rt.reconnectTimer)
					rt.reconnectTimer = this.opts.clock.setTimeout(() => {
						rt.reconnectTimer = null
						const latest = this.sessions.get(meetingId)
						if (latest && latest.state.sessionPhase === 'recording') {
							this.connectHelper(latest, latest.state.mode)
						}
					}, eff.delayMs)
					break
			}
		}
		return rt.state
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const meetingId of [...this.sessions.keys()]) {
			this.closeAndRemoveMeeting(meetingId)
		}
	}

	/** Abruptly tears down ingest runtime WITHOUT flushing WAV headers (simulates OS/daemon crash). */
	disposeSimulatingCrash(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const rt of this.sessions.values()) {
			this.clearTimers(rt)
			this.disconnectHelper(rt)
			rt.writers.mic?.abandonWithoutFlushingHeader()
			rt.writers.remote?.abandonWithoutFlushingHeader()
		}
		this.sessions.clear()
	}
}
