import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type {
	SttCloseInfo,
	SttProvider,
	SttStreamSession,
	SttTranscriptEvent,
} from '../../providers.ts'
import { IncrementalWavWriter } from '../../wavWriter.ts'
import { FakeClock } from '../bus/clock.ts'
import type { RealtimeEvent } from '../bus/events.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import {
	AudioIngestController,
	computeLiveEgressAllowed,
	createInitialAudioIngestState,
	stepAudioIngestFsm,
} from './audioIngestFsm.ts'
import { LiveStageBuffer, LiveStageProjectionController } from './liveStageProjection.ts'
import {
	createInitialStreamSttTrackState,
	MAX_STT_RECONNECT_BUFFER_FRAMES,
	StreamSttController,
	stepStreamSttTrack,
} from './streamSttFsm.ts'

describe('AudioIngestFSM, StreamSttFSM & LiveStageProjection (T1)', () => {
	it('enforces all 6 fail-closed conditions on computeLiveEgressAllowed and locks publishedSamples on WAV write fault', () => {
		const base = {
			tokenMatchesActive: true,
			destinationPolicy: 'cloud_allowed' as const,
			hasLocalOnlyHistory: false,
			sessionPhase: 'recording' as const,
			mode: 'dual' as const,
			track: 'mic' as const,
			trackInputMuted: false,
		}
		assert.equal(computeLiveEgressAllowed(base), true)
		assert.equal(computeLiveEgressAllowed({ ...base, tokenMatchesActive: false }), false)
		assert.equal(computeLiveEgressAllowed({ ...base, destinationPolicy: 'local_only' }), false)
		assert.equal(computeLiveEgressAllowed({ ...base, hasLocalOnlyHistory: true }), false)
		assert.equal(computeLiveEgressAllowed({ ...base, sessionPhase: 'paused' }), false)
		assert.equal(computeLiveEgressAllowed({ ...base, mode: 'remote', track: 'mic' }), false)
		assert.equal(computeLiveEgressAllowed({ ...base, trackInputMuted: true }), false)

		// Pure AudioIngestFSM helper reconnect cap (<= 8) & WAV fault lock
		let st = createInitialAudioIngestState('m-1', { sessionEpoch: 1, captureGeneration: 1 })
		st = stepAudioIngestFsm(st, {
			type: 'session_phase_changed',
			phase: 'recording',
			sessionEpoch: 1,
			captureGeneration: 1,
			mode: 'dual',
			destinationPolicy: 'cloud_allowed',
		}).state
		assert.equal(st.connPhase, 'connecting')

		st = stepAudioIngestFsm(st, {
			type: 'helper_open',
			playbackSupported: true,
		}).state
		assert.equal(st.connPhase, 'streaming')
		assert.equal(st.hasConnectedOnce, true)

		// Even when subsequent reconnect attempts fail before open (wasOpened=false), retries continue up to 8
		for (let i = 1; i <= 8; i++) {
			const closed = stepAudioIngestFsm(st, {
				type: 'helper_closed',
				wasOpened: i === 1,
				reconnectBaseMs: 200,
			})
			assert.equal(closed.state.connPhase, 'reconnecting')
			assert.equal(closed.state.reconnectAttempts, i)
			st = closed.state
		}
		const exhausted = stepAudioIngestFsm(st, {
			type: 'helper_closed',
			wasOpened: false,
			reconnectBaseMs: 200,
		})
		assert.equal(exhausted.state.connPhase, 'faulted')
		assert.ok(exhausted.effects.some((e) => e.type === 'emit_helper_fault'))

		// AudioIngestController mute zeroing + writer fault protection
		const tmp = mkdtempSync(join(tmpdir(), 'roso-ingest-t1-'))
		try {
			const clock = new FakeClock(1_000)
			const rtBus = new RealtimeBus({ clock })
			const pcmEvents: Extract<RealtimeEvent, { type: 'audio.pcm_written' }>[] = []
			rtBus.subscribe('audio.pcm_written', 'TrackAdmissionFSM', (ev) => pcmEvents.push(ev))

			const faultEvents: Array<{ publishedSamples: number; error: string }> = []
			const micPath = join(tmp, 'mic.wav')
			const micWriter = new IncrementalWavWriter(micPath, 16_000, 1)

			const ingest = new AudioIngestController({
				clock,
				realtimeBus: rtBus,
				mockAutoPulseMs: 0,
				reconnectBaseMs: 200,
				getSttId: () => 'test-stt',
				isCaptureTokenActive: () => true,
				hasLocalOnlyPolicy: () => false,
				resolveAudioPath: () => micPath,
				onWavWriteFault: (info) => {
					faultEvents.push({ publishedSamples: info.publishedSamples, error: info.error })
				},
				onEmitWs() {},
				onEmitTelemetry() {},
			})

			ingest.initMeeting({
				meetingId: 'm-1',
				sessionEpoch: 1,
				captureGeneration: 1,
				mode: 'mic',
				destinationPolicy: 'cloud_allowed',
				writers: { mic: micWriter, remote: null },
			})
			rtBus.publish(
				{
					meetingId: 'm-1',
					sessionEpoch: 1,
					type: 'session.phase_changed',
					payload: {
						phase: 'recording',
						prevPhase: 'starting',
						sessionEpoch: 1,
						captureGeneration: 1,
						region: 0,
						mode: 'mic',
						destinationPolicy: 'cloud_allowed',
					},
				},
				'SessionLifecycleFSM',
			)

			const tone = new Int16Array(320).fill(4000)
			ingest.ingestPcmFrame('m-1', 'mic', tone)
			assert.equal(pcmEvents.length, 1)
			assert.equal(pcmEvents[0]!.payload.liveEgressAllowed, true)
			assert.equal(pcmEvents[0]!.payload.hiSample, 320)

			// Muted frame writes physical zeros & disables liveEgressAllowed
			ingest.setInputMuted('m-1', 'mic', true)
			ingest.ingestPcmFrame('m-1', 'mic', tone)
			assert.equal(pcmEvents.length, 2)
			assert.equal(pcmEvents[1]!.payload.muted, true)
			assert.equal(pcmEvents[1]!.payload.liveEgressAllowed, false)
			assert.ok(pcmEvents[1]!.payload.pcm16.every((v) => v === 0))

			// Simulate writer fault -> locks publishedSamples at 640 and enters faulted state
			ingest.setInputMuted('m-1', 'mic', false)
			micWriter.close()
			Object.assign(micWriter, {
				appendPcm16: () => {
					throw new Error('ENOSPC simulated disk full')
				},
			})
			ingest.ingestPcmFrame('m-1', 'mic', tone)
			assert.equal(ingest.getState('m-1')?.connPhase, 'faulted')
			assert.equal(ingest.getState('m-1')?.publishedSamples.mic, 640)
			assert.equal(faultEvents[0]?.publishedSamples, 640)

			ingest.dispose()
		} finally {
			rmSync(tmp, { recursive: true, force: true })
		}
	})

	it('isolates StreamSttFSM streamEpoch, bounds reconnect buffer to 60 frames with stt.outage on overflow, and blocks non-egress frames', async () => {
		// Pure StreamSttFSM 60-frame cap + 61st overflow outage
		let trackSt = createInitialStreamSttTrackState('remote')
		trackSt = stepStreamSttTrack(trackSt, { type: 'begin_connect' }).state
		trackSt = stepStreamSttTrack(trackSt, {
			type: 'connect_succeeded',
			streamEpoch: trackSt.streamEpoch,
		}).state

		const closed = stepStreamSttTrack(trackSt, {
			type: 'stream_closed',
			streamEpoch: trackSt.streamEpoch,
			intentional: false,
			activeWanted: true,
			maxReconnectAttempts: 3,
			reconnectBaseMs: 250,
			code: 1006,
		})
		trackSt = closed.state
		assert.equal(trackSt.phase, 'reconnecting')
		assert.ok(closed.effects.some((e) => e.type === 'emit_outage'))

		let overflowOutages = 0
		for (let i = 0; i < MAX_STT_RECONNECT_BUFFER_FRAMES + 5; i++) {
			const res = stepStreamSttTrack(trackSt, {
				type: 'buffer_pcm',
				pcm16: new Int16Array([i]),
				endMs: (i + 1) * 20,
				hiSample: (i + 1) * 320,
			})
			trackSt = res.state
			if (res.effects.some((e) => e.type === 'emit_outage')) {
				overflowOutages += 1
			}
		}
		assert.equal(trackSt.pendingFrames.length, MAX_STT_RECONNECT_BUFFER_FRAMES)
		assert.equal(overflowOutages, 1)
		assert.equal(trackSt.pendingFrames[0]!.pcm16[0], 5)

		// StreamSttController streamEpoch stale callback isolation + liveEgressAllowed gate
		const clock = new FakeClock(5_000)
		const rtBus = new RealtimeBus({ clock })
		const deltas: Extract<RealtimeEvent, { type: 'stt.delta' }>[] = []
		const outages: Extract<RealtimeEvent, { type: 'stt.outage' }>[] = []
		rtBus.subscribe('stt.delta', 'TrackAdmissionFSM', (ev) => deltas.push(ev))
		rtBus.subscribe('stt.outage', 'TrackAdmissionFSM', (ev) => outages.push(ev))

		const pushedBytes: number[] = []
		const sessionCallbacks: Array<{
			onEvent: (ev: SttTranscriptEvent) => void
			onClose: (info: SttCloseInfo) => void
		}> = []
		const fakeStt: SttProvider = {
			id: 'fake-stream-stt',
			capabilities: {
				supportsStreaming: true,
				supportsDiarization: false,
				supportsHotwords: true,
				supportedLanguages: ['zh', 'en'],
			},
			async createStreamSession({ onEvent, onClose }): Promise<SttStreamSession> {
				sessionCallbacks.push({ onEvent, onClose: onClose! })
				return {
					pushPcm(_tr, pcm) {
						pushedBytes.push(pcm.byteLength)
					},
					commit() {},
					async close() {},
				}
			},
		}

		const ctrl = new StreamSttController({
			clock,
			realtimeBus: rtBus,
			reconnectBaseMs: 200,
			maxReconnectAttempts: 2,
			getSttProvider: () => fakeStt,
			getMeetingLanguage: () => 'zh',
			onEmitTelemetry() {},
			onRecordUsage() {},
		})

		ctrl.initMeeting({
			meetingId: 'm-stt',
			sessionEpoch: 1,
			mode: 'remote',
			destinationPolicy: 'cloud_allowed',
			hotwords: ['Rosō'],
		})
		rtBus.publish(
			{
				meetingId: 'm-stt',
				sessionEpoch: 1,
				type: 'session.phase_changed',
				payload: {
					phase: 'recording',
					prevPhase: 'starting',
					sessionEpoch: 1,
					captureGeneration: 1,
					region: 0,
					mode: 'remote',
					destinationPolicy: 'cloud_allowed',
				},
			},
			'SessionLifecycleFSM',
		)
		await ctrl.attachStreamsForMode('m-stt', 'remote')

		// Frame with liveEgressAllowed: false MUST NOT send a single byte to cloud STT!
		rtBus.publish(
			{
				meetingId: 'm-stt',
				sessionEpoch: 1,
				type: 'audio.pcm_written',
				payload: {
					track: 'remote',
					pcm16: new Int16Array(320),
					loSample: 0,
					hiSample: 320,
					rms: 0,
					peak: 0,
					speechFrame: false,
					muted: false,
					ambientFloorRms: 0,
					liveEgressAllowed: false,
				},
			},
			'AudioIngestFSM',
		)
		assert.equal(pushedBytes.length, 0)

		// Unexpected close schedules reconnect via FakeClock; old session callback after reconnect is dropped!
		sessionCallbacks[0]!.onClose({ code: 1006, reason: 'network_drop', intentional: false })
		assert.equal(outages.length, 1)
		clock.advanceBy(250)
		await clock.runToIdle()
		assert.equal(sessionCallbacks.length, 2)

		// Stale epoch 1 delta is ignored; active epoch 2 delta is published!
		sessionCallbacks[0]!.onEvent({
			type: 'delta',
			track: 'remote',
			speakerLabel: '远端',
			text: '旧连接迟到幽灵字',
			startMs: 0,
			endMs: 100,
		})
		sessionCallbacks[1]!.onEvent({
			type: 'delta',
			track: 'remote',
			speakerLabel: '远端',
			text: '新连接有效字',
			startMs: 100,
			endMs: 200,
		})
		assert.equal(deltas.length, 1)
		assert.equal(deltas[0]!.payload.text, '新连接有效字')
		ctrl.dispose()
	})

	it('projects LiveStageBuffer breathing spaces, preserves clean speaker labels, and strips settled prefixes via watermark.advanced', () => {
		const buf = new LiveStageBuffer()
		buf.setSpeakerHint('远端-2')
		// Generic '远端' from streaming provider must NOT clobber clean '远端-2' from diarizer
		buf.pushStableDelta('第一段没有标点的话', 1_000, {
			speaker: '远端',
			audioSample: 16_000,
		})
		buf.pushStableDelta('停顿之后继续说第二段', 1_600, {
			speaker: '远端',
			audioSample: 28_000,
		})
		const snap = buf.getSnapshot(1_600)
		assert.ok(snap)
		assert.equal(snap.speakerHint, '远端-2')
		assert.equal(snap.confirmedText, '第一段没有标点的话　停顿之后继续说第二段')

		// Sample-based eviction via LiveStageProjectionController
		const clock = new FakeClock(2_000)
		const rtBus = new RealtimeBus({ clock })
		const stageUpdates: Array<string | null> = []
		rtBus.subscribe('stage.caption_updated', 'TelemetryAndWsGateway', (ev) => {
			stageUpdates.push(ev.payload.caption?.displayText ?? null)
		})

		const proj = new LiveStageProjectionController({
			clock,
			realtimeBus: rtBus,
		})

		rtBus.publish(
			{
				meetingId: 'm-stage',
				sessionEpoch: 1,
				type: 'stt.delta',
				payload: {
					track: 'remote',
					streamEpoch: 1,
					text: '可以的。',
					audioSample: 16_000,
				},
			},
			'StreamSttFSM',
		)
		clock.advanceBy(800)
		rtBus.publish(
			{
				meetingId: 'm-stage',
				sessionEpoch: 1,
				type: 'stt.delta',
				payload: {
					track: 'remote',
					streamEpoch: 1,
					text: '可以的。',
					audioSample: 32_000,
				},
			},
			'StreamSttFSM',
		)
		// Admitting through 16_000 evicts ONLY the first '可以的。' and keeps the second repeated '可以的。'
		rtBus.publish(
			{
				meetingId: 'm-stage',
				sessionEpoch: 1,
				type: 'watermark.advanced',
				payload: {
					track: 'remote',
					region: 0,
					settledThrough: 16_000,
					admittedCutSample: 16_000,
					committedSuffix: [],
				},
			},
			'TimelineStore',
		)
		assert.equal(proj.getSnapshot('m-stage', 'remote')?.confirmedText, '可以的。')
		proj.dispose()
	})
})
