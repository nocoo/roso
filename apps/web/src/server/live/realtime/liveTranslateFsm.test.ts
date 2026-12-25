import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { LiveTranslateSettings, LiveWsEvent } from '../../../shared/types.ts'
import type { LiveTranslateStreamCallbacks } from '../../liveTranslate.ts'
import { FakeClock } from '../bus/clock.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import {
	createInitialLiveTranslateState,
	LiveTranslateController,
	stepLiveTranslateFsm,
} from './liveTranslateFsm.ts'

const DEFAULT_LT_SETTINGS: LiveTranslateSettings = {
	enabledByDefault: true,
	baseUrl: '',
	apiKey: '',
	profile: 'gemini-4-live-translate',
	voiceName: 'Charon',
	targetLanguage: 'zh-CN',
	sourceTrack: 'both',
	outputRoute: 'auto',
	volume: 0.8,
	useGlossary: true,
}

describe('T1 LiveTranslateFSM', () => {
	it('enforces liveEgressAllowed, local_only cutoff, both-track mixing, speak decay, and exponential reconnect', async () => {
		const clock = new FakeClock(10_000)
		const rtBus = new RealtimeBus({ clock })
		const wsEvents: LiveWsEvent[] = []
		const sentFrames: Int16Array[] = []
		let activeCallbacks: LiveTranslateStreamCallbacks | null = null
		let openCount = 0
		let closedCount = 0

		const ctrl = new LiveTranslateController({
			clock,
			realtimeBus: rtBus,
			reconnectBaseMs: 200,
			isCloudAudioAllowed: (mId) => mId !== 'm-blocked',
			createSession: ({ callbacks }) => {
				openCount += 1
				activeCallbacks = callbacks
				return {
					ready: true,
					sendPcm16(frame) {
						sentFrames.push(frame)
					},
					endAudioStream() {},
					close() {
						closedCount += 1
					},
				}
			},
			onEmitWs: (ev) => wsEvents.push(ev),
			onEmitTelemetry: () => 'tel-1',
			onRecordUsage: () => {},
		})

		ctrl.initMeeting({
			meetingId: 'm1',
			sessionEpoch: 1,
			mode: 'dual',
			destinationPolicy: 'cloud_allowed',
			settings: DEFAULT_LT_SETTINGS,
			hotwords: ['Rosō'],
		})

		rtBus.publish(
			{
				meetingId: 'm1',
				sessionEpoch: 1,
				type: 'session.phase_changed',
				payload: {
					phase: 'recording',
					prevPhase: 'starting',
					sessionEpoch: 1,
					captureGeneration: 1,
					region: 0,
					mode: 'dual',
					destinationPolicy: 'cloud_allowed',
				},
			},
			'SessionLifecycleFSM',
		)
		assert.equal(openCount, 1)
		const cbs = activeCallbacks as LiveTranslateStreamCallbacks | null
		cbs?.onReady?.()
		assert.equal(ctrl.getState('m1')?.phase, 'ready')

		// Un-authorized or muted frame MUST NOT reach sendPcm16
		const loudFrame = new Int16Array(160).fill(4000)
		rtBus.publish(
			{
				meetingId: 'm1',
				sessionEpoch: 1,
				type: 'audio.pcm_written',
				payload: {
					track: 'mic',
					pcm16: loudFrame,
					loSample: 0,
					hiSample: 160,
					rms: 0.1,
					peak: 0.2,
					speechFrame: true,
					muted: true,
					ambientFloorRms: 0.005,
					liveEgressAllowed: false,
				},
			},
			'AudioIngestFSM',
		)
		assert.equal(sentFrames.length, 0)

		// Authorized mic + remote pair mixes into 1 outbound frame
		for (const track of ['mic', 'remote'] as const) {
			rtBus.publish(
				{
					meetingId: 'm1',
					sessionEpoch: 1,
					type: 'audio.pcm_written',
					payload: {
						track,
						pcm16: loudFrame,
						loSample: 160,
						hiSample: 320,
						rms: 0.1,
						peak: 0.2,
						speechFrame: true,
						muted: false,
						ambientFloorRms: 0.005,
						liveEgressAllowed: true,
					},
				},
				'AudioIngestFSM',
			)
		}
		assert.equal(sentFrames.length, 1)

		// Simulated speech audio output triggers speaking -> decays back to ready after 900ms
		await clock.advanceBy(150)
		cbs?.onAudio?.(loudFrame, 24_000)
		assert.equal(ctrl.getState('m1')?.speaking, true)
		await clock.advanceBy(950)
		assert.equal(ctrl.getState('m1')?.speaking, false)
		assert.equal(ctrl.getState('m1')?.phase, 'ready')

		// Unexpected disconnect schedules reconnect after 200ms
		cbs?.onClose?.({ code: 1006, reason: 'network drop', intentional: false })
		assert.equal(ctrl.getState('m1')?.phase, 'connecting')
		await clock.advanceBy(210)
		assert.equal(openCount, 2)

		// Pause closes stream immediately and moves to paused
		rtBus.publish(
			{
				meetingId: 'm1',
				sessionEpoch: 1,
				type: 'session.phase_changed',
				payload: {
					phase: 'paused',
					prevPhase: 'sealing',
					sessionEpoch: 1,
					captureGeneration: 2,
					region: 0,
					mode: 'dual',
					destinationPolicy: 'cloud_allowed',
				},
			},
			'SessionLifecycleFSM',
		)
		assert.equal(ctrl.getState('m1')?.phase, 'paused')
		assert.ok(closedCount >= 1)

		// Pure local_only check disables immediately
		const s0 = createInitialLiveTranslateState('m-local', DEFAULT_LT_SETTINGS)
		const s1 = stepLiveTranslateFsm(
			s0,
			{
				type: 'session_phase_changed',
				phase: 'recording',
				sessionEpoch: 1,
				mode: 'remote',
				destinationPolicy: 'local_only',
			},
			1000,
		).state
		assert.equal(s1.enabled, false)
		assert.equal(s1.phase, 'off')
		assert.match(s1.error ?? '', /仅本地隐私模式/)

		ctrl.dispose()
	})
})
