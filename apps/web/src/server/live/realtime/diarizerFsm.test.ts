import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DiarizationEvent } from '../../audioIntel.ts'
import { TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import { FakeClock } from '../bus/clock.ts'
import type { RealtimeEvent } from '../bus/events.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import {
	createInitialDiarizerFsmState,
	DiarizerController,
	type DiarizerFsmState,
	stepDiarizerFsm,
	TrackDiarizationTracker,
} from './diarizerFsm.ts'

describe('TrackDiarizationTracker & DiarizerFSM (T1)', () => {
	it('rejects replayed/future batches, preserves forward gaps, accepts frontier assignments, and isolates reconnect voices', () => {
		const tracker = new TrackDiarizationTracker({ diarEnabled: true })
		tracker.advanceObserverEpoch(0)
		const samplesWritten = 2 * TIMELINE_SAMPLE_RATE // 32_000

		// Future batch beyond samplesWritten MUST be rejected without pre-covering unsent audio
		const future = tracker.pushBatch(
			{
				seq: 1,
				lo: 0,
				hi: 48_000,
				activity: [[0, 48_000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			},
			samplesWritten,
		)
		assert.equal(future.accepted, false)
		assert.equal(tracker.diarFrontierSamples, 0)

		// Valid seq=1 covers 0..24000 with voice=null initially
		const b1 = tracker.pushBatch(
			{
				seq: 1,
				lo: 0,
				hi: 24_000,
				activity: [[0, 24_000, 'e0:s0']],
				assignments: [['e0:s0', null]],
			},
			samplesWritten,
		)
		assert.equal(b1.accepted, true)

		// Replay of seq=1 MUST be rejected before state mutation
		const replay = tracker.pushBatch(
			{
				seq: 1,
				lo: 0,
				hi: 24_000,
				activity: [[0, 24_000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			},
			samplesWritten,
		)
		assert.equal(replay.accepted, false)

		// Off-frontier assignment-only update (lo===hi !== diarFrontierSamples) MUST be rejected
		const badFrontier = tracker.pushBatch(
			{
				seq: 2,
				lo: 16_000,
				hi: 16_000,
				activity: [],
				assignments: [['e0:s0', '远端-1']],
			},
			samplesWritten,
		)
		assert.equal(badFrontier.accepted, false)

		// Valid seq=2 assignment-only update at exact frontier lo==hi==24_000
		const b2 = tracker.pushBatch(
			{
				seq: 2,
				lo: 24_000,
				hi: 24_000,
				activity: [],
				assignments: [['e0:s0', '远端-1']],
			},
			samplesWritten,
		)
		assert.equal(b2.accepted, true)

		// Valid seq=3 with a forward gap (28_000..32_000) leaves 24_000..28_000 honestly uncovered
		const b3 = tracker.pushBatch(
			{
				seq: 3,
				lo: 28_000,
				hi: 32_000,
				activity: [[28_000, 32_000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			},
			samplesWritten,
		)
		assert.equal(b3.accepted, true)
		assert.equal(tracker.isWindowCovered(0, 32_000), false)
		const snapGap = tracker.snapshotForWindow([0, 32_000])
		assert.deepEqual(snapGap.covered, [
			[0, 24_000],
			[28_000, 32_000],
		])

		// Simulate WS reconnect / reset_ok: new verifier restarts at seq=1 and mints '远端-1' for a stranger
		tracker.advanceObserverEpoch(32_000)
		const bReconnect = tracker.pushBatch(
			{
				seq: 1,
				lo: 32_000,
				hi: 48_000,
				activity: [[32_000, 48_000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			},
			48_000,
		)
		assert.equal(bReconnect.accepted, true)
		// Must allocate fresh '远端-2' so prior '远端-1' overrides never transfer to a stranger
		assert.equal(bReconnect.speakerHint, '远端-2')
		assert.equal(tracker.getCurrentSpeakerHint(), '远端-2')

		// Revoking active run's voice clears cached speakerHint immediately
		const bRevoke = tracker.pushBatch(
			{
				seq: 2,
				lo: 48_000,
				hi: 48_000,
				activity: [],
				assignments: [['e0:s0', null]],
			},
			48_000,
		)
		assert.equal(bRevoke.accepted, true)
		assert.equal(tracker.getCurrentSpeakerHint(), null)
	})

	it('maintains R3-R6 multi-interval peer revocation invariance across combined and split packets', () => {
		const runPeerRevoke = (order: 'c_then_ab' | 'ab_then_c', combined: boolean) => {
			const c = new TrackDiarizationTracker({ diarEnabled: true })
			c.advanceObserverEpoch(0)
			const written = 64_000
			c.pushBatch(
				{
					seq: 1,
					lo: 0,
					hi: 16_000,
					activity: [[0, 16_000, 'e0:s2']],
					assignments: [
						['e0:s0', '远端-1'],
						['e0:s1', '远端-1'],
						['e0:s2', '远端-1'],
					],
				},
				written,
			)
			assert.equal(c.getCurrentSpeakerHint(), '远端-1')

			if (order === 'c_then_ab') {
				if (combined) {
					c.pushBatch(
						{
							seq: 2,
							lo: 16_000,
							hi: 32_000,
							activity: [
								[16_000, 24_000, 'e0:s2'],
								[24_000, 32_000, 'e0:s0'],
								[24_000, 32_000, 'e0:s1'],
							],
							assignments: [
								['e0:s0', null],
								['e0:s1', null],
								['e0:s2', '远端-1'],
							],
						},
						written,
					)
				} else {
					c.pushBatch(
						{
							seq: 2,
							lo: 16_000,
							hi: 24_000,
							activity: [[16_000, 24_000, 'e0:s2']],
							assignments: [['e0:s2', '远端-1']],
						},
						written,
					)
					c.pushBatch(
						{
							seq: 3,
							lo: 24_000,
							hi: 32_000,
							activity: [
								[24_000, 32_000, 'e0:s0'],
								[24_000, 32_000, 'e0:s1'],
							],
							assignments: [
								['e0:s0', null],
								['e0:s1', null],
							],
						},
						written,
					)
				}
			} else if (combined) {
				c.pushBatch(
					{
						seq: 2,
						lo: 16_000,
						hi: 32_000,
						activity: [
							[16_000, 24_000, 'e0:s0'],
							[16_000, 24_000, 'e0:s1'],
							[24_000, 32_000, 'e0:s2'],
						],
						assignments: [
							['e0:s0', null],
							['e0:s1', null],
							['e0:s2', '远端-1'],
						],
					},
					written,
				)
			} else {
				c.pushBatch(
					{
						seq: 2,
						lo: 16_000,
						hi: 24_000,
						activity: [
							[16_000, 24_000, 'e0:s0'],
							[16_000, 24_000, 'e0:s1'],
						],
						assignments: [
							['e0:s0', null],
							['e0:s1', null],
						],
					},
					written,
				)
				c.pushBatch(
					{
						seq: 3,
						lo: 24_000,
						hi: 32_000,
						activity: [[24_000, 32_000, 'e0:s2']],
						assignments: [['e0:s2', '远端-1']],
					},
					written,
				)
			}
			return c.getCurrentSpeakerHint()
		}

		assert.equal(runPeerRevoke('c_then_ab', true), null)
		assert.equal(runPeerRevoke('c_then_ab', false), null)
		assert.equal(runPeerRevoke('ab_then_c', true), '远端-1')
		assert.equal(runPeerRevoke('ab_then_c', false), '远端-1')

		// R5: Three-interval case
		const runThreeInterval = (combined: boolean) => {
			const c = new TrackDiarizationTracker({ diarEnabled: true })
			c.advanceObserverEpoch(0)
			const written = 64_000
			c.pushBatch(
				{
					seq: 1,
					lo: 0,
					hi: 16_000,
					activity: [[0, 16_000, 'e0:s2']],
					assignments: [
						['e0:s0', '远端-1'],
						['e0:s1', '远端-1'],
						['e0:s2', '远端-1'],
					],
				},
				written,
			)
			if (combined) {
				c.pushBatch(
					{
						seq: 2,
						lo: 16_000,
						hi: 40_000,
						activity: [
							[16_000, 24_000, 'e0:s0'],
							[16_000, 24_000, 'e0:s1'],
							[24_000, 32_000, 'e0:s2'],
							[32_000, 40_000, 'e0:s0'],
						],
						assignments: [
							['e0:s0', null],
							['e0:s1', null],
							['e0:s2', '远端-1'],
						],
					},
					written,
				)
			} else {
				c.pushBatch(
					{
						seq: 2,
						lo: 16_000,
						hi: 32_000,
						activity: [
							[16_000, 24_000, 'e0:s0'],
							[16_000, 24_000, 'e0:s1'],
							[24_000, 32_000, 'e0:s2'],
						],
						assignments: [
							['e0:s0', null],
							['e0:s1', null],
							['e0:s2', '远端-1'],
						],
					},
					written,
				)
				c.pushBatch(
					{
						seq: 3,
						lo: 32_000,
						hi: 40_000,
						activity: [[32_000, 40_000, 'e0:s0']],
						assignments: [['e0:s0', null]],
					},
					written,
				)
			}
			return c.getCurrentSpeakerHint()
		}
		assert.equal(runThreeInterval(true), '远端-1')
		assert.equal(runThreeInterval(false), '远端-1')

		// R6: Four-interval case
		const runFourInterval = (combined: boolean) => {
			const c = new TrackDiarizationTracker({ diarEnabled: true })
			c.advanceObserverEpoch(0)
			const written = 64_000
			c.pushBatch(
				{
					seq: 1,
					lo: 0,
					hi: 1600,
					activity: [[0, 1600, 'e0:s2']],
					assignments: [
						['e0:s0', '远端-1'],
						['e0:s1', '远端-1'],
						['e0:s2', '远端-1'],
						['e0:s3', '远端-2'],
					],
				},
				written,
			)
			if (combined) {
				c.pushBatch(
					{
						seq: 2,
						lo: 1600,
						hi: 8000,
						activity: [
							[1600, 3200, 'e0:s0'],
							[1600, 3200, 'e0:s3'],
							[3200, 4800, 'e0:s1'],
							[3200, 4800, 'e0:s3'],
							[4800, 6400, 'e0:s2'],
							[6400, 8000, 'e0:s0'],
							[6400, 8000, 'e0:s1'],
						],
						assignments: [
							['e0:s0', null],
							['e0:s1', null],
							['e0:s2', '远端-1'],
							['e0:s3', '远端-2'],
						],
					},
					written,
				)
			} else {
				c.pushBatch(
					{
						seq: 2,
						lo: 1600,
						hi: 6400,
						activity: [
							[1600, 3200, 'e0:s0'],
							[1600, 3200, 'e0:s3'],
							[3200, 4800, 'e0:s1'],
							[3200, 4800, 'e0:s3'],
							[4800, 6400, 'e0:s2'],
						],
						assignments: [
							['e0:s0', '远端-1'],
							['e0:s1', '远端-1'],
							['e0:s2', '远端-1'],
							['e0:s3', '远端-2'],
						],
					},
					written,
				)
				c.pushBatch(
					{
						seq: 3,
						lo: 6400,
						hi: 8000,
						activity: [
							[6400, 8000, 'e0:s0'],
							[6400, 8000, 'e0:s1'],
						],
						assignments: [
							['e0:s0', null],
							['e0:s1', null],
						],
					},
					written,
				)
			}
			return c.getCurrentSpeakerHint()
		}
		assert.equal(runFourInterval(true), null)
		assert.equal(runFourInterval(false), null)
	})

	it('emits sustained 1.0s speakerSwitch and steps pure DiarizerFSM + DiarizerController on RealtimeBus', async () => {
		// Pure FSM transitions
		let st: DiarizerFsmState = {
			...createInitialDiarizerFsmState('m-1', 'dual', 1),
			sessionPhase: 'recording',
		}
		st = stepDiarizerFsm(st, { type: 'begin_connect', mode: 'dual' }).state
		assert.equal(st.phase, 'connecting')
		assert.equal(st.diarEpoch, 1)

		// Stale epoch connect_result is ignored
		assert.equal(
			stepDiarizerFsm(st, { type: 'connect_result', diarEpoch: 99, connected: true }).state.phase,
			'connecting',
		)
		st = stepDiarizerFsm(st, { type: 'connect_result', diarEpoch: 1, connected: true }).state
		assert.equal(st.phase, 'active')

		// Unexpected close retries up to maxRetries (2), then degrades
		const c1 = stepDiarizerFsm(st, {
			type: 'client_closed',
			diarEpoch: 1,
			intentional: false,
			maxRetries: 1,
		})
		assert.equal(c1.shouldReconnect, true)
		assert.equal(c1.state.reconnectAttempts, 1)
		const c2 = stepDiarizerFsm(
			{ ...c1.state, phase: 'active' },
			{ type: 'client_closed', diarEpoch: 1, intentional: false, maxRetries: 1 },
		)
		assert.equal(c2.shouldReconnect, false)
		assert.equal(c2.state.phase, 'degraded')

		// DiarizerController over RealtimeBus
		const clock = new FakeClock(1_000)
		const rtBus = new RealtimeBus({ clock })
		const seenEvents: RealtimeEvent[] = []
		rtBus.subscribe('diar.batch', 'TrackAdmissionFSM', (ev) => seenEvents.push(ev))
		rtBus.subscribe('diar.speaker_switch', 'TrackAdmissionFSM', (ev) => seenEvents.push(ev))

		let pushEvent: ((ev: DiarizationEvent) => void) | null = null
		const ctrl = new DiarizerController({
			realtimeBus: rtBus,
			getDiarizationClient: async ({ onEvent }) => {
				pushEvent = onEvent
				return {
					isOpen: () => true,
					pushPcm() {},
					async flush() {},
					async close() {},
				}
			},
			onEmitTelemetry() {},
			onRecordUsage() {},
		})

		ctrl.initMeeting({ meetingId: 'm-1', sessionEpoch: 1, mode: 'dual' })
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
					mode: 'dual',
					destinationPolicy: 'cloud_allowed',
				},
			},
			'SessionLifecycleFSM',
		)
		await ctrl.attachIfAvailable('m-1', 'dual')
		rtBus.publish(
			{
				meetingId: 'm-1',
				sessionEpoch: 1,
				type: 'audio.pcm_written',
				payload: {
					track: 'remote',
					pcm16: new Int16Array(64_000),
					loSample: 0,
					hiSample: 64_000,
					rms: 0.05,
					peak: 0.1,
					speechFrame: true,
					muted: false,
					ambientFloorRms: 0.002,
					liveEgressAllowed: true,
				},
			},
			'AudioIngestFSM',
		)

		pushEvent!({
			type: 'batch',
			seq: 1,
			lo: 0,
			hi: 16_000,
			activity: [[0, 16_000, 's1']],
			assignments: [['s1', '远端-1']],
		})
		pushEvent!({
			type: 'batch',
			seq: 2,
			lo: 16_000,
			hi: 36_000,
			activity: [[16_000, 36_000, 's2']],
			assignments: [['s2', '远端-2']],
		})

		assert.equal(seenEvents.filter((e) => e.type === 'diar.batch').length, 2)
		const sw = seenEvents.find((e) => e.type === 'diar.speaker_switch')
		assert.ok(sw && sw.type === 'diar.speaker_switch')
		assert.equal(sw.payload.prevVoice, '远端-1')
		assert.equal(sw.payload.nextVoice, '远端-2')
		assert.equal(sw.payload.switchSample, 16_000)
		ctrl.dispose()
	})
})
