import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import {
	AutoEndGuardController,
	createInitialAutoEndGuardState,
	hasFarewellSignal,
	stepAutoEndGuard,
} from './autoEndGuardFsm.ts'
import {
	createInitialSessionLifecycleState,
	SessionLifecycleController,
	stepSessionLifecycle,
} from './sessionLifecycleFsm.ts'

describe('T1 Control Plane FSMs (SessionLifecycleFSM & AutoEndGuardFSM)', () => {
	it('preserves sessionEpoch across pause -> resume and increments captureGeneration strictly AFTER sealing barrier flush', () => {
		let s = createInitialSessionLifecycleState('m1')

		// Start recording in dual mode
		s = stepSessionLifecycle(
			s,
			{
				type: 'cmd.start',
				sessionEpoch: 10,
				captureGeneration: 1,
				mode: 'dual',
				destinationPolicy: 'cloud_allowed',
			},
			1000,
		).state
		assert.equal(s.phase, 'starting')
		assert.equal(s.sessionEpoch, 10)
		assert.equal(s.captureGeneration, 1)

		s = stepSessionLifecycle(s, { type: 'cmd.recording_ready' }, 1010).state
		assert.equal(s.phase, 'recording')

		// Enter sealing(paused): captureGeneration MUST remain 1 while tracks & 2.5s barrier flush!
		s = stepSessionLifecycle(s, { type: 'cmd.begin_seal', target: 'paused' }, 2000).state
		assert.equal(s.phase, 'sealing')
		assert.equal(s.captureGeneration, 1)
		assert.equal(s.sealedMic, false)
		assert.equal(s.sealedRemote, false)

		// Stale generation seal confirmation is ignored
		s = stepSessionLifecycle(
			s,
			{ type: 'cmd.track_sealed', track: 'mic', captureGeneration: 99 },
			2005,
		).state
		assert.equal(s.sealedMic, false)

		s = stepSessionLifecycle(
			s,
			{ type: 'cmd.track_sealed', track: 'mic', captureGeneration: 1 },
			2010,
		).state
		s = stepSessionLifecycle(
			s,
			{ type: 'cmd.track_sealed', track: 'remote', captureGeneration: 1 },
			2015,
		).state
		assert.equal(s.phase, 'sealing')

		// Barrier flush completes sealing -> transitions to paused AND increments captureGeneration to 2!
		s = stepSessionLifecycle(s, { type: 'cmd.barrier_flushed', captureGeneration: 1 }, 2020).state
		assert.equal(s.phase, 'paused')
		assert.equal(s.captureGeneration, 2)
		assert.equal(s.sessionEpoch, 10)

		// Resume keeps sessionEpoch === 10 and increments region to 1
		s = stepSessionLifecycle(
			s,
			{ type: 'cmd.resume_begin', mode: 'remote', destinationPolicy: 'cloud_allowed' },
			3000,
		).state
		assert.equal(s.phase, 'starting')
		assert.equal(s.sessionEpoch, 10)
		assert.equal(s.region, 1)
		assert.equal(s.mode, 'remote')

		s = stepSessionLifecycle(s, { type: 'cmd.recording_ready' }, 3010).state

		// In single-track 'remote' mode, mic is auto-sealed on begin_seal(draining)
		s = stepSessionLifecycle(s, { type: 'cmd.begin_seal', target: 'draining' }, 4000).state
		assert.equal(s.sealedMic, true)
		assert.equal(s.sealedRemote, false)

		// Duplicate stop is idempotent
		const dup = stepSessionLifecycle(s, { type: 'cmd.begin_seal', target: 'draining' }, 4001)
		assert.equal(dup.effects.length, 0)

		s = stepSessionLifecycle(
			s,
			{ type: 'cmd.track_sealed', track: 'remote', captureGeneration: 2 },
			4010,
		).state
		s = stepSessionLifecycle(s, { type: 'cmd.barrier_flushed', captureGeneration: 2 }, 4015).state
		assert.equal(s.phase, 'draining')
		assert.equal(s.captureGeneration, 3)

		// Draining waits for BOTH calibration_drained AND recovery_converged
		const afterCalib = stepSessionLifecycle(
			s,
			{ type: 'cmd.calibration_drained', sessionEpoch: 10 },
			4100,
		)
		assert.equal(afterCalib.effects.length, 0)
		const afterRec = stepSessionLifecycle(
			afterCalib.state,
			{ type: 'bus.recovery_converged', sessionEpoch: 10, hasRemainingGaps: false },
			4200,
		)
		assert.equal(afterRec.effects[0]?.type, 'ready_for_finalizing')
	})

	it('wires SessionLifecycleController and AutoEndGuardController over FakeClock with speech cancellation and pause cleanup', async () => {
		const clock = new FakeClock(10_000)
		const rtBus = new RealtimeBus({ clock })
		const pipeBus = new PipelineBus({ clock })
		const wsEvents: string[] = []
		const autoStops: string[] = []

		const life = new SessionLifecycleController({
			realtimeBus: rtBus,
			pipelineBus: pipeBus,
			now: () => clock.now(),
			onAutoStopRequested: (info) => autoStops.push(`${info.reason}:${info.summaryReason ?? ''}`),
		})

		const guard = new AutoEndGuardController({
			clock,
			realtimeBus: rtBus,
			pipelineBus: pipeBus,
			config: {
				idleWarningMs: 60_000,
				idleAutoEndMs: 120_000,
				idleCheckIntervalMs: 10_000,
				aiEndSilenceMs: 2_000,
				aiAutoEndCountdownMs: 20_000,
				aiAutoEndCooldownMs: 30_000,
				cancelSpeechFrames: 4,
			},
			getMaxTurnSeq: () => 5,
			getRecentTurns: () => [],
			hasRunFirstWorkspaceTick: () => true,
			onRequestWorkspaceFarewellTick: () => {},
			onEmitWs: (ev) => wsEvents.push(ev.type),
			onEmitTelemetry: () => {},
		})

		assert.equal(hasFarewellSignal([{ text: '那今天就到这，大家拜拜！' }]), true)
		assert.equal(hasFarewellSignal([{ text: '我们继续看下一个架构指标。' }]), false)

		const epoch = life.allocateSessionEpoch()
		const gen = life.allocateCaptureGeneration()
		life.dispatch('m1', {
			type: 'cmd.start',
			sessionEpoch: epoch,
			captureGeneration: gen,
			mode: 'dual',
			destinationPolicy: 'cloud_allowed',
		})
		life.dispatch('m1', { type: 'cmd.recording_ready' })
		await clock.runToIdle()

		// Advance 3s silence, then trigger AI farewell suggestion -> opens 20s prompt immediately!
		await clock.advanceBy(3_000)
		guard.notifyWorkspaceFarewellSuggestion('m1', '大家道别散会', 5)
		assert.equal(guard.listActivePrompts().length, 1)
		assert.ok(wsEvents.includes('auto_end_prompt'))

		// 4 consecutive unthrottled speech frames on RealtimeBus MUST cancel prompt immediately!
		for (let i = 0; i < 4; i++) {
			rtBus.publish(
				{
					meetingId: 'm1',
					sessionEpoch: epoch,
					type: 'audio.pcm_written',
					payload: {
						track: 'mic',
						pcm16: new Int16Array(160),
						loSample: i * 160,
						hiSample: (i + 1) * 160,
						rms: 0.08,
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
		assert.equal(guard.listActivePrompts().length, 0)
		assert.ok(wsEvents.includes('auto_end_cleared'))

		// Re-open prompt and let 20s countdown expire -> publishes session.stop_requested -> triggers auto-stop!
		await clock.advanceBy(3_000)
		guard.notifyWorkspaceFarewellSuggestion('m1', '确认散会', 6)
		assert.equal(guard.listActivePrompts().length, 1)
		await clock.advanceBy(20_000)
		await clock.runToIdle()
		await pipeBus.waitForIdle()
		assert.deepEqual(autoStops, ['ai_farewell:确认散会'])

		// Pure idle warning + pause cleanup check
		let pure = createInitialAutoEndGuardState('m2', 0, 1)
		pure = stepAutoEndGuard(
			pure,
			{ type: 'phase_changed', phase: 'recording', sessionEpoch: 1 },
			0,
			{
				idleWarningMs: 10_000,
				idleAutoEndMs: 20_000,
				idleCheckIntervalMs: 5_000,
				aiEndSilenceMs: 2_000,
				aiAutoEndCountdownMs: 20_000,
				aiAutoEndCooldownMs: 30_000,
				cancelSpeechFrames: 4,
			},
		).state
		pure = stepAutoEndGuard(pure, { type: 'timer.idle_check' }, 12_000, {
			idleWarningMs: 10_000,
			idleAutoEndMs: 20_000,
			idleCheckIntervalMs: 5_000,
			aiEndSilenceMs: 2_000,
			aiAutoEndCountdownMs: 20_000,
			aiAutoEndCooldownMs: 30_000,
			cancelSpeechFrames: 4,
		}).state
		assert.equal(pure.idleWarningEmitted, true)

		const pausedRes = stepAutoEndGuard(
			pure,
			{ type: 'phase_changed', phase: 'paused', sessionEpoch: 1 },
			13_000,
			{
				idleWarningMs: 10_000,
				idleAutoEndMs: 20_000,
				idleCheckIntervalMs: 5_000,
				aiEndSilenceMs: 2_000,
				aiAutoEndCountdownMs: 20_000,
				aiAutoEndCooldownMs: 30_000,
				cancelSpeechFrames: 4,
			},
		)
		assert.equal(pausedRes.state.idleWarningEmitted, false)
		assert.ok(
			pausedRes.effects.some((e) => e.type === 'emit_ws' && e.event.type === 'idle_cleared'),
		)

		guard.dispose()
		life.dispose()
	})
})
