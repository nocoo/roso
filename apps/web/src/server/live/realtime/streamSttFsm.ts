import type {
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	RecordingMode,
	UsageEventInput,
} from '../../../shared/types.ts'
import type {
	SttCloseInfo,
	SttProvider,
	SttStreamSession,
	SttTranscriptEvent,
} from '../../providers.ts'
import { samplesToEndMs } from '../../timeline.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'
import { isTrackEnabledInMode } from './audioIngestFsm.ts'

export const MAX_STT_RECONNECT_BUFFER_FRAMES = 60

export type StreamSttPhase = 'off' | 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface BufferedSttPcmFrame {
	readonly pcm16: Int16Array
	readonly endMs: number
}

export interface StreamSttTrackState {
	readonly track: AudioTrack
	readonly phase: StreamSttPhase
	readonly streamEpoch: number
	readonly reconnectAttempts: number
	readonly pendingFrames: readonly BufferedSttPcmFrame[]
	readonly overflowOutageEmitted: boolean
	readonly lastAudioSample: number
}

export type StreamSttTrackInput =
	| { type: 'begin_connect' }
	| { type: 'connect_succeeded'; streamEpoch: number }
	| {
			type: 'connect_failed'
			streamEpoch: number
			maxReconnectAttempts: number
			reconnectBaseMs: number
			code?: number
			reason?: string
	  }
	| {
			type: 'stream_closed'
			streamEpoch: number
			intentional: boolean
			activeWanted: boolean
			maxReconnectAttempts: number
			reconnectBaseMs: number
			code: number
			reason?: string
	  }
	| {
			type: 'buffer_pcm'
			pcm16: Int16Array
			endMs: number
			hiSample: number
			maxPendingFrames?: number
	  }
	| {
			type: 'record_audio_sample'
			hiSample: number
	  }
	| {
			type: 'teardown'
			nextPhase?: 'off' | 'closed'
	  }

export type StreamSttTrackEffect =
	| {
			type: 'schedule_reconnect'
			delayMs: number
			attempt: number
			code: number
			reason?: string
	  }
	| {
			type: 'emit_outage'
			streamEpoch: number
			reason: string
			reconnecting: boolean
	  }
	| {
			type: 'replay_pending_frames'
			frames: readonly BufferedSttPcmFrame[]
	  }

export function createInitialStreamSttTrackState(track: AudioTrack): StreamSttTrackState {
	return {
		track,
		phase: 'off',
		streamEpoch: 0,
		reconnectAttempts: 0,
		pendingFrames: [],
		overflowOutageEmitted: false,
		lastAudioSample: 0,
	}
}

export function stepStreamSttTrack(
	state: StreamSttTrackState,
	input: StreamSttTrackInput,
): { state: StreamSttTrackState; effects: StreamSttTrackEffect[] } {
	switch (input.type) {
		case 'begin_connect': {
			return {
				state: {
					...state,
					phase: 'connecting',
					streamEpoch: state.streamEpoch + 1,
				},
				effects: [],
			}
		}

		case 'connect_succeeded': {
			if (input.streamEpoch !== state.streamEpoch) {
				return { state, effects: [] }
			}
			const framesToReplay = state.pendingFrames
			return {
				state: {
					...state,
					phase: 'open',
					reconnectAttempts: 0,
					pendingFrames: [],
					overflowOutageEmitted: false,
				},
				effects:
					framesToReplay.length > 0
						? [{ type: 'replay_pending_frames', frames: framesToReplay }]
						: [],
			}
		}

		case 'connect_failed': {
			if (input.streamEpoch !== state.streamEpoch) {
				return { state, effects: [] }
			}
			return handleUnexpectedDisconnect(state, {
				maxReconnectAttempts: input.maxReconnectAttempts,
				reconnectBaseMs: input.reconnectBaseMs,
				code: input.code ?? 1006,
				reason: input.reason,
			})
		}

		case 'stream_closed': {
			if (input.streamEpoch !== state.streamEpoch) {
				return { state, effects: [] }
			}
			if (input.intentional || !input.activeWanted) {
				return {
					state: {
						...state,
						phase: 'closed',
						pendingFrames: [],
						overflowOutageEmitted: false,
					},
					effects: [],
				}
			}
			return handleUnexpectedDisconnect(
				{
					...state,
					pendingFrames: [],
					overflowOutageEmitted: false,
				},
				{
					maxReconnectAttempts: input.maxReconnectAttempts,
					reconnectBaseMs: input.reconnectBaseMs,
					code: input.code,
					reason: input.reason,
				},
			)
		}

		case 'record_audio_sample': {
			return {
				state: {
					...state,
					lastAudioSample: Math.max(state.lastAudioSample, input.hiSample),
				},
				effects: [],
			}
		}

		case 'buffer_pcm': {
			const nextSample = Math.max(state.lastAudioSample, input.hiSample)
			if (state.phase !== 'reconnecting' && state.phase !== 'connecting') {
				return {
					state: { ...state, lastAudioSample: nextSample },
					effects: [],
				}
			}
			const cap = input.maxPendingFrames ?? MAX_STT_RECONNECT_BUFFER_FRAMES
			const copy = new Int16Array(input.pcm16)
			const nextFrames = [...state.pendingFrames, { pcm16: copy, endMs: input.endMs }]
			const effects: StreamSttTrackEffect[] = []
			let overflowEmitted = state.overflowOutageEmitted
			if (nextFrames.length > cap) {
				nextFrames.splice(0, nextFrames.length - cap)
				if (!overflowEmitted) {
					overflowEmitted = true
					effects.push({
						type: 'emit_outage',
						streamEpoch: state.streamEpoch,
						reason: 'reconnect_buffer_overflow',
						reconnecting: true,
					})
				}
			}
			return {
				state: {
					...state,
					lastAudioSample: nextSample,
					pendingFrames: nextFrames,
					overflowOutageEmitted: overflowEmitted,
				},
				effects,
			}
		}

		case 'teardown': {
			return {
				state: {
					...state,
					phase: input.nextPhase ?? 'closed',
					streamEpoch: state.streamEpoch + 1,
					reconnectAttempts: 0,
					pendingFrames: [],
					overflowOutageEmitted: false,
				},
				effects: [],
			}
		}
	}
}

function handleUnexpectedDisconnect(
	state: StreamSttTrackState,
	opts: {
		maxReconnectAttempts: number
		reconnectBaseMs: number
		code: number
		reason?: string
	},
): { state: StreamSttTrackState; effects: StreamSttTrackEffect[] } {
	if (state.reconnectAttempts >= opts.maxReconnectAttempts) {
		return {
			state: {
				...state,
				phase: 'closed',
				pendingFrames: [],
				overflowOutageEmitted: false,
			},
			effects: [
				{
					type: 'emit_outage',
					streamEpoch: state.streamEpoch,
					reason: opts.reason || `reconnect_exhausted_${opts.code}`,
					reconnecting: false,
				},
			],
		}
	}
	const nextAttempt = state.reconnectAttempts + 1
	const delayMs = Math.min(10_000, opts.reconnectBaseMs * 2 ** state.reconnectAttempts)
	return {
		state: {
			...state,
			phase: 'reconnecting',
			reconnectAttempts: nextAttempt,
		},
		effects: [
			{
				type: 'emit_outage',
				streamEpoch: state.streamEpoch,
				reason: opts.reason || `ws_${opts.code}`,
				reconnecting: true,
			},
			{
				type: 'schedule_reconnect',
				delayMs,
				attempt: nextAttempt,
				code: opts.code,
				reason: opts.reason,
			},
		],
	}
}

interface TrackUsageAcc {
	audioMs: number
	inputBytes: number
	outputChars: number
	sessionsOpened: number
	errors: number
	provider: string
	model: string
}

interface MeetingStreamSttRuntime {
	meetingId: string
	sessionEpoch: number
	sessionPhase: LiveSessionPhase
	mode: RecordingMode
	destinationPolicy: AudioDestinationPolicy
	hotwords: string[]
	tracks: Record<AudioTrack, StreamSttTrackState>
	streams: Record<AudioTrack, SttStreamSession | null>
	timers: Record<AudioTrack, ClockTimerHandle | null>
	usage: Record<AudioTrack, TrackUsageAcc>
}

export interface StreamSttControllerOptions {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly reconnectBaseMs: number
	readonly maxReconnectAttempts: number
	readonly getSttProvider: () => SttProvider
	readonly getMeetingLanguage: (meetingId: string) => string | undefined
	readonly onTranscriptActivity?: (meetingId: string) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'>) => void
	readonly onRecordUsage: (input: UsageEventInput) => void
}

export class StreamSttController {
	private readonly opts: StreamSttControllerOptions
	private readonly sessions = new Map<string, MeetingStreamSttRuntime>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: StreamSttControllerOptions) {
		this.opts = options

		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'StreamSttFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				rt.sessionEpoch = ev.sessionEpoch
				rt.sessionPhase = ev.payload.phase
				rt.mode = ev.payload.mode
				rt.destinationPolicy = ev.payload.destinationPolicy

				if (
					ev.payload.phase === 'paused' ||
					ev.payload.phase === 'draining' ||
					ev.payload.phase === 'finalizing' ||
					ev.payload.phase === 'completed' ||
					ev.payload.phase === 'discarded'
				) {
					void this.closeTracks(rt, ['mic', 'remote'], {
						flushUsage: ev.payload.phase !== 'discarded',
					})
					if (
						ev.payload.phase === 'draining' ||
						ev.payload.phase === 'finalizing' ||
						ev.payload.phase === 'completed' ||
						ev.payload.phase === 'discarded'
					) {
						this.sessions.delete(ev.meetingId)
					}
				}
			}),
			this.opts.realtimeBus.subscribe('session.mode_changed', 'StreamSttFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				rt.mode = ev.payload.mode
				const toClose: AudioTrack[] = []
				if (!isTrackEnabledInMode(ev.payload.mode, 'mic')) toClose.push('mic')
				if (!isTrackEnabledInMode(ev.payload.mode, 'remote')) toClose.push('remote')
				if (toClose.length > 0) {
					void this.closeTracks(rt, toClose, { flushUsage: true })
				}
			}),
			this.opts.realtimeBus.subscribe('hotwords.updated', 'StreamSttFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				rt.hotwords = [...ev.payload.hotwords]
				rt.streams.mic?.updateHotwords?.(rt.hotwords)
				rt.streams.remote?.updateHotwords?.(rt.hotwords)
			}),
			this.opts.realtimeBus.subscribe('audio.pcm_written', 'StreamSttFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const track = ev.payload.track
				if (ev.payload.muted || !ev.payload.liveEgressAllowed) {
					const cur = rt.tracks[track]
					rt.tracks[track] = stepStreamSttTrack(cur, {
						type: 'record_audio_sample',
						hiSample: ev.payload.hiSample,
					}).state
					return
				}

				const frameMs = Math.round((ev.payload.pcm16.length / 16000) * 1000)
				const endMs = samplesToEndMs(ev.payload.hiSample)
				const activeStream = rt.streams[track]

				if (activeStream && rt.tracks[track].phase === 'open') {
					rt.tracks[track] = stepStreamSttTrack(rt.tracks[track], {
						type: 'record_audio_sample',
						hiSample: ev.payload.hiSample,
					}).state
					activeStream.pushPcm(track, ev.payload.pcm16, endMs)
					rt.usage[track].audioMs += frameMs
					rt.usage[track].inputBytes += ev.payload.pcm16.byteLength
				} else if (
					rt.tracks[track].phase === 'reconnecting' ||
					rt.tracks[track].phase === 'connecting'
				) {
					const res = stepStreamSttTrack(rt.tracks[track], {
						type: 'buffer_pcm',
						pcm16: ev.payload.pcm16,
						endMs,
						hiSample: ev.payload.hiSample,
					})
					rt.tracks[track] = res.state
					this.runTrackEffects(rt, track, res.effects)
				}
			}),
		)
	}

	initMeeting(input: {
		meetingId: string
		sessionEpoch: number
		mode: RecordingMode
		destinationPolicy: AudioDestinationPolicy
		hotwords: readonly string[]
		initialSamples?: Partial<Record<AudioTrack, number>>
	}): void {
		const prev = this.sessions.get(input.meetingId)
		if (prev) {
			void this.closeTracks(prev, ['mic', 'remote'], { flushUsage: false })
		}
		const stt = this.opts.getSttProvider()
		const makeUsage = (): TrackUsageAcc => ({
			audioMs: 0,
			inputBytes: 0,
			outputChars: 0,
			sessionsOpened: 0,
			errors: 0,
			provider: stt.id,
			model: stt.modelName ?? stt.id,
		})
		const micState = {
			...createInitialStreamSttTrackState('mic'),
			lastAudioSample: Math.max(0, input.initialSamples?.mic ?? 0),
		}
		const remoteState = {
			...createInitialStreamSttTrackState('remote'),
			lastAudioSample: Math.max(0, input.initialSamples?.remote ?? 0),
		}
		this.sessions.set(input.meetingId, {
			meetingId: input.meetingId,
			sessionEpoch: input.sessionEpoch,
			sessionPhase: 'starting',
			mode: input.mode,
			destinationPolicy: input.destinationPolicy,
			hotwords: [...input.hotwords],
			tracks: { mic: micState, remote: remoteState },
			streams: { mic: null, remote: null },
			timers: { mic: null, remote: null },
			usage: { mic: makeUsage(), remote: makeUsage() },
		})
	}

	getTrackState(meetingId: string, track: AudioTrack): StreamSttTrackState | undefined {
		return this.sessions.get(meetingId)?.tracks[track]
	}

	addOutputChars(meetingId: string, track: AudioTrack, chars: number): void {
		const rt = this.sessions.get(meetingId)
		if (rt && chars > 0) {
			rt.usage[track].outputChars += chars
		}
	}

	async attachStreamsForMode(
		meetingId: string,
		mode: RecordingMode,
		hotwords?: readonly string[],
	): Promise<void> {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		rt.mode = mode
		if (hotwords) rt.hotwords = [...hotwords]
		if (rt.destinationPolicy !== 'cloud_allowed') return

		const stt = this.opts.getSttProvider()
		if (isTrackEnabledInMode(mode, 'mic') && !rt.streams.mic) {
			await this.openTrackStream(rt, stt, 'mic')
		}
		if (isTrackEnabledInMode(mode, 'remote') && !rt.streams.remote) {
			await this.openTrackStream(rt, stt, 'remote')
		}
		const modeLabel =
			mode === 'dual' ? 'Mix · mic + speaker' : mode === 'mic' ? 'Mic · 麦克风' : 'Speaker · 扬声器'
		this.opts.onEmitTelemetry({
			kind: 'stt',
			status: 'ok',
			label: 'STT 流已连接',
			detail: modeLabel,
			model: stt.id,
			meetingId,
		})
	}

	async ensureTrackConnected(meetingId: string, track: AudioTrack): Promise<void> {
		const rt = this.sessions.get(meetingId)
		if (!rt || rt.destinationPolicy !== 'cloud_allowed') return
		if (!isTrackEnabledInMode(rt.mode, track) || rt.streams[track]) return
		await this.openTrackStream(rt, this.opts.getSttProvider(), track)
	}

	async closeAndFlushTracks(
		meetingId: string,
		tracks: readonly AudioTrack[] = ['mic', 'remote'],
		options?: { flushUsage?: boolean },
	): Promise<void> {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		await this.closeTracks(rt, tracks, { flushUsage: options?.flushUsage ?? true })
	}

	async enforceLocalOnlyPolicy(meetingId: string): Promise<void> {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		rt.destinationPolicy = 'local_only'
		await this.closeTracks(rt, ['mic', 'remote'], { flushUsage: false })
	}

	private async openTrackStream(
		rt: MeetingStreamSttRuntime,
		stt: SttProvider,
		track: AudioTrack,
	): Promise<void> {
		this.opts.clock.clearTimeout(rt.timers[track])
		rt.timers[track] = null

		const prevStream = rt.streams[track]
		rt.streams[track] = null
		await prevStream?.close().catch(() => {})

		const begin = stepStreamSttTrack(rt.tracks[track], { type: 'begin_connect' })
		rt.tracks[track] = begin.state
		const epoch = begin.state.streamEpoch
		const language = this.opts.getMeetingLanguage(rt.meetingId)

		const stream = await stt.createStreamSession({
			track,
			language,
			hotwords: rt.hotwords,
			onEvent: (ev) => {
				if (this.sessions.get(rt.meetingId) !== rt) return
				if (rt.tracks[track].streamEpoch !== epoch) return
				this.handleProviderEvent(rt, track, epoch, ev)
			},
			onClose: (info) => {
				if (this.sessions.get(rt.meetingId) !== rt) return
				if (rt.tracks[track].streamEpoch !== epoch) return
				this.handleProviderClose(rt, track, epoch, info)
			},
		})

		if (
			this.sessions.get(rt.meetingId) !== rt ||
			rt.tracks[track].streamEpoch !== epoch ||
			rt.destinationPolicy !== 'cloud_allowed' ||
			!isTrackEnabledInMode(rt.mode, track) ||
			rt.sessionPhase === 'paused' ||
			rt.sessionPhase === 'draining' ||
			rt.sessionPhase === 'discarded'
		) {
			await stream.close().catch(() => {})
			throw new Error(`Stale STT stream open for ${track}`)
		}

		rt.streams[track] = stream
		rt.usage[track].provider = stt.id
		rt.usage[track].model = stt.modelName ?? stt.id
		rt.usage[track].sessionsOpened += 1

		const connected = stepStreamSttTrack(rt.tracks[track], {
			type: 'connect_succeeded',
			streamEpoch: epoch,
		})
		rt.tracks[track] = connected.state
		this.runTrackEffects(rt, track, connected.effects)
	}

	private handleProviderEvent(
		rt: MeetingStreamSttRuntime,
		track: AudioTrack,
		epoch: number,
		ev: SttTranscriptEvent,
	): void {
		const eventTrack: AudioTrack = ev.track ?? track
		if (ev.type === 'error') {
			rt.usage[eventTrack].errors += 1
			this.opts.onEmitTelemetry({
				kind: 'stt',
				status: 'error',
				label: 'STT 流异常',
				detail: ev.message || ev.speakerLabel,
				meetingId: rt.meetingId,
			})
			return
		}

		if (ev.type === 'hypothesis' || ev.type === 'interim') {
			if (ev.text.trim()) {
				this.opts.onTranscriptActivity?.(rt.meetingId)
			}
			this.opts.realtimeBus.publish(
				{
					meetingId: rt.meetingId,
					sessionEpoch: rt.sessionEpoch,
					type: 'stt.hypothesis',
					payload: {
						track: eventTrack,
						streamEpoch: epoch,
						text: ev.text,
						...(ev.speakerLabel ? { speakerLabel: ev.speakerLabel } : {}),
						startMs: ev.startMs,
						endMs: ev.endMs,
					},
				},
				'StreamSttFSM',
			)
			return
		}

		if (ev.type === 'delta') {
			if (ev.text.length === 0) return
			if (ev.text.trim()) {
				this.opts.onTranscriptActivity?.(rt.meetingId)
			}
			this.opts.realtimeBus.publish(
				{
					meetingId: rt.meetingId,
					sessionEpoch: rt.sessionEpoch,
					type: 'stt.delta',
					payload: {
						track: eventTrack,
						streamEpoch: epoch,
						text: ev.text,
						audioSample: rt.tracks[eventTrack].lastAudioSample,
						...(ev.speakerLabel ? { speakerLabel: ev.speakerLabel } : {}),
						startMs: ev.startMs,
						endMs: ev.endMs,
					},
				},
				'StreamSttFSM',
			)
			return
		}

		if (!ev.text.trim()) return
		this.opts.onTranscriptActivity?.(rt.meetingId)
		const startMs = Math.max(0, ev.startMs)
		const endMs = Math.max(startMs, ev.endMs)
		this.opts.realtimeBus.publish(
			{
				meetingId: rt.meetingId,
				sessionEpoch: rt.sessionEpoch,
				type: 'stt.delta',
				payload: {
					track: eventTrack,
					streamEpoch: epoch,
					text: ev.text,
					audioSample: rt.tracks[eventTrack].lastAudioSample,
					...(ev.speakerLabel ? { speakerLabel: ev.speakerLabel } : {}),
					startMs,
					endMs,
					preSegmentedFinal: { startMs, endMs },
				},
			},
			'StreamSttFSM',
		)
	}

	private handleProviderClose(
		rt: MeetingStreamSttRuntime,
		track: AudioTrack,
		epoch: number,
		info: SttCloseInfo,
	): void {
		const isIntentional = Boolean(info.intentional) || rt.streams[track] === null
		rt.streams[track] = null
		const activeWanted =
			rt.sessionPhase === 'recording' &&
			rt.destinationPolicy === 'cloud_allowed' &&
			isTrackEnabledInMode(rt.mode, track)
		const res = stepStreamSttTrack(rt.tracks[track], {
			type: 'stream_closed',
			streamEpoch: epoch,
			intentional: isIntentional,
			activeWanted,
			maxReconnectAttempts: this.opts.maxReconnectAttempts,
			reconnectBaseMs: this.opts.reconnectBaseMs,
			code: info.code,
			reason: info.reason,
		})
		rt.tracks[track] = res.state
		if (!isIntentional && activeWanted && res.state.phase === 'closed') {
			this.opts.onEmitTelemetry({
				kind: 'stt',
				status: 'error',
				label: 'STT 重连次数已耗尽',
				detail: `${track} · WS ${info.code}${info.reason ? ` (${info.reason})` : ''}`,
				meetingId: rt.meetingId,
			})
		}
		this.runTrackEffects(rt, track, res.effects)
	}

	private runTrackEffects(
		rt: MeetingStreamSttRuntime,
		track: AudioTrack,
		effects: readonly StreamSttTrackEffect[],
	): void {
		for (const eff of effects) {
			switch (eff.type) {
				case 'emit_outage':
					this.opts.realtimeBus.publish(
						{
							meetingId: rt.meetingId,
							sessionEpoch: rt.sessionEpoch,
							type: 'stt.outage',
							payload: {
								track,
								streamEpoch: eff.streamEpoch,
								reason: eff.reason,
								reconnecting: eff.reconnecting,
							},
						},
						'StreamSttFSM',
					)
					break

				case 'replay_pending_frames': {
					const active = rt.streams[track]
					if (active) {
						for (const f of eff.frames) {
							active.pushPcm(track, f.pcm16, f.endMs)
							const frameMs = Math.round((f.pcm16.length / 16000) * 1000)
							rt.usage[track].audioMs += frameMs
							rt.usage[track].inputBytes += f.pcm16.byteLength
						}
					}
					break
				}

				case 'schedule_reconnect': {
					this.opts.onEmitTelemetry({
						kind: 'stt',
						status: 'running',
						label: `STT 流断连 · 自动重连中 (${eff.attempt}/${this.opts.maxReconnectAttempts})`,
						detail: `${track} · WS ${eff.code}${eff.reason ? ` ${eff.reason}` : ''}`,
						meetingId: rt.meetingId,
					})
					this.opts.clock.clearTimeout(rt.timers[track])
					rt.timers[track] = this.opts.clock.setTimeout(() => {
						rt.timers[track] = null
						void this.runReconnectAttempt(rt, track, eff.code, eff.reason)
					}, eff.delayMs)
					break
				}
			}
		}
	}

	private async runReconnectAttempt(
		rt: MeetingStreamSttRuntime,
		track: AudioTrack,
		code: number,
		reason?: string,
	): Promise<void> {
		if (
			this.sessions.get(rt.meetingId) !== rt ||
			rt.sessionPhase !== 'recording' ||
			rt.destinationPolicy !== 'cloud_allowed' ||
			!isTrackEnabledInMode(rt.mode, track)
		) {
			return
		}
		const stt = this.opts.getSttProvider()
		const beforeEpoch = rt.tracks[track].streamEpoch
		try {
			await this.openTrackStream(rt, stt, track)
			this.opts.onEmitTelemetry({
				kind: 'stt',
				status: 'ok',
				label: 'STT 流已自动重连',
				detail: `${track} · 无缝续接`,
				model: stt.id,
				meetingId: rt.meetingId,
			})
		} catch (err) {
			if (
				this.sessions.get(rt.meetingId) !== rt ||
				rt.sessionPhase !== 'recording' ||
				rt.tracks[track].streamEpoch > beforeEpoch + 1
			) {
				return
			}
			const failed = stepStreamSttTrack(rt.tracks[track], {
				type: 'connect_failed',
				streamEpoch: rt.tracks[track].streamEpoch,
				maxReconnectAttempts: this.opts.maxReconnectAttempts,
				reconnectBaseMs: this.opts.reconnectBaseMs,
				code,
				reason: err instanceof Error ? err.message.slice(0, 80) : reason,
			})
			rt.tracks[track] = failed.state
			if (failed.state.phase === 'closed') {
				this.opts.onEmitTelemetry({
					kind: 'stt',
					status: 'error',
					label: 'STT 重连次数已耗尽',
					detail: `${track} · WS ${code}`,
					meetingId: rt.meetingId,
				})
			}
			this.runTrackEffects(rt, track, failed.effects)
		}
	}

	private async closeTracks(
		rt: MeetingStreamSttRuntime,
		tracks: readonly AudioTrack[],
		options: { flushUsage: boolean },
	): Promise<void> {
		for (const track of tracks) {
			this.opts.clock.clearTimeout(rt.timers[track])
			rt.timers[track] = null
			const closing = rt.streams[track]
			rt.streams[track] = null
			// Drain final provider commit callbacks BEFORE invalidating streamEpoch
			await closing?.close().catch(() => {})
			rt.tracks[track] = stepStreamSttTrack(rt.tracks[track], {
				type: 'teardown',
				nextPhase: 'closed',
			}).state
			if (options.flushUsage) {
				this.flushTrackUsage(rt, track)
			}
		}
	}

	flushUsage(meetingId: string, targetTrack?: AudioTrack): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		const targets: AudioTrack[] = targetTrack ? [targetTrack] : ['mic', 'remote']
		for (const tr of targets) {
			this.flushTrackUsage(rt, tr)
		}
	}

	private flushTrackUsage(rt: MeetingStreamSttRuntime, track: AudioTrack): void {
		const acc = rt.usage[track]
		if (
			acc.sessionsOpened === 0 &&
			acc.audioMs === 0 &&
			acc.outputChars === 0 &&
			acc.errors === 0
		) {
			return
		}
		const snap = { ...acc }
		acc.audioMs = 0
		acc.inputBytes = 0
		acc.outputChars = 0
		acc.sessionsOpened = 0
		acc.errors = 0
		this.opts.onRecordUsage({
			meetingId: rt.meetingId,
			category: 'stt_stream',
			operation: `stream_${track}`,
			provider: snap.provider,
			model: snap.model,
			status: snap.errors > 0 && snap.outputChars === 0 ? 'error' : 'ok',
			requestCount: Math.max(1, snap.sessionsOpened),
			outputChars: snap.outputChars,
			audioMs: snap.audioMs,
			inputBytes: snap.inputBytes,
		})
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const rt of this.sessions.values()) {
			void this.closeTracks(rt, ['mic', 'remote'], { flushUsage: false })
		}
		this.sessions.clear()
	}
}
