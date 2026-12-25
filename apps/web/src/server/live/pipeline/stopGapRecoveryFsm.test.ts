import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { LiveBatchProvider } from '../../providers.ts'
import { TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import { WorkspaceVault } from '../../vault.ts'
import { IncrementalWavWriter } from '../../wavWriter.ts'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import {
	createInitialStopGapRecoveryFsmState,
	StopGapRecoveryController,
	stepStopGapRecoveryFsm,
} from './stopGapRecoveryFsm.ts'
import { TimelineStore } from './timelineStore.ts'

function createTone(samples: number, amp = 7500): Int16Array {
	const buf = new Int16Array(samples)
	for (let i = 0; i < samples; i++) {
		buf[i] = Math.round(Math.sin(i * 0.11) * amp)
	}
	return buf
}

describe('T1 StopGapRecoveryFSM', () => {
	it('covers pure state transitions: local_live preemption by stop_gaps, stale runId ignore, and discarded abort', () => {
		let state = createInitialStopGapRecoveryFsmState('m-1')

		// Recording + local_gap_recorded starts recovering_local_live
		const r1 = stepStopGapRecoveryFsm(
			state,
			{ type: 'session_phase_changed', sessionPhase: 'recording', sessionEpoch: 1 },
			1_000,
		)
		state = r1.state
		const r2 = stepStopGapRecoveryFsm(state, { type: 'local_gap_recorded', sessionEpoch: 1 }, 1_100)
		state = r2.state
		assert.equal(state.phase, 'recovering_local_live')
		const run1 = state.activeRunId!
		assert.ok(r2.effects.some((e) => e.type === 'start_local_live_run' && e.runId === run1))

		// Entering draining while local_live is running queues pendingStopDrain
		const r3 = stepStopGapRecoveryFsm(
			state,
			{ type: 'trigger_stop_recovery', sessionEpoch: 1 },
			1_200,
		)
		state = r3.state
		assert.equal(state.pendingStopDrain, true)
		assert.equal(r3.effects.length, 0)

		// Stale runId completion is dropped
		const stale = stepStopGapRecoveryFsm(
			state,
			{
				type: 'run_completed',
				runId: run1 + 50,
				mode: 'local_live',
				hasRemainingGaps: false,
				reason: 'all_clear',
			},
			1_300,
		)
		assert.equal(stale.state.activeRunId, run1)

		// Finishing local_live immediately starts stop_gaps run
		const r4 = stepStopGapRecoveryFsm(
			state,
			{
				type: 'run_completed',
				runId: run1,
				mode: 'local_live',
				hasRemainingGaps: false,
				reason: 'all_clear',
			},
			1_400,
		)
		state = r4.state
		assert.equal(state.phase, 'recovering_stop_gaps')
		const run2 = state.activeRunId!
		assert.ok(r4.effects.some((e) => e.type === 'start_stop_gaps_run' && e.runId === run2))

		// Completing stop_gaps publishes recovery.converged
		const r5 = stepStopGapRecoveryFsm(
			state,
			{
				type: 'run_completed',
				runId: run2,
				mode: 'stop_gaps',
				hasRemainingGaps: true,
				reason: 'provider_unavailable',
			},
			1_500,
		)
		assert.equal(r5.state.phase, 'converged')
		assert.equal(r5.state.hasRemainingGaps, true)
		assert.deepEqual(r5.effects, [
			{
				type: 'publish_recovery_converged',
				sessionEpoch: 1,
				hasRemainingGaps: true,
				reason: 'provider_unavailable',
			},
		])

		// Discarded session aborts active run
		const rDisc = stepStopGapRecoveryFsm(
			r4.state,
			{ type: 'session_phase_changed', sessionPhase: 'discarded', sessionEpoch: 1 },
			1_600,
		)
		assert.equal(rDisc.state.phase, 'idle')
		assert.ok(rDisc.effects.some((e) => e.type === 'abort_active_run'))
	})

	it('enforces local_only loopback Kiwy verification and respects TimelineStore window claim mutual exclusion', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-t1-stopgap-'))
		const vault = new WorkspaceVault(dir)
		const clock = new FakeClock(1_700_000_000_000)
		const realtimeBus = new RealtimeBus({ clock })
		const pipelineBus = new PipelineBus({ clock })
		const store = new TimelineStore({
			vault,
			clock,
			realtimeBus,
			pipelineBus,
			getSessionEpoch: () => 1,
			isRecordingActive: () => false,
		})
		const converged: Array<{ hasRemainingGaps: boolean; reason: string }> = []
		pipelineBus.subscribe('recovery.converged', 'TelemetryAndWsGateway', (ev) => {
			converged.push({
				hasRemainingGaps: ev.payload.hasRemainingGaps,
				reason: ev.payload.reason ?? 'all_clear',
			})
		})

		try {
			// 1. local_only with non-loopback provider MUST be rejected (zero audio sent)
			const mtgLocal = vault.createMeeting({ title: 'Local Non-Loopback Reject', mode: 'remote' })
			vault.stampMeetingLocalOnlyPolicy(mtgLocal.id)
			const wLocal = new IncrementalWavWriter(
				vault.audioPath(mtgLocal.dirName, 'remote'),
				TIMELINE_SAMPLE_RATE,
				1,
			)
			const pcmLocal = createTone(3 * TIMELINE_SAMPLE_RATE)
			wLocal.appendPcm16(pcmLocal)
			wLocal.close()
			vault.recordCaptureJournalOutcome(mtgLocal.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: pcmLocal.length,
				windowHash: 'local-gap-1',
				outcome: 'unresolved',
				settledToSample: pcmLocal.length,
				destinationPolicy: 'local_only',
			})

			let remoteEndpointCalls = 0
			const nonLoopbackKiwy: LiveBatchProvider = {
				id: 'kiwy-batch-stt',
				modelName: 'kiwy',
				endpointUrl: 'https://evil.example.com/v1',
				async transcribeBuffer() {
					remoteEndpointCalls += 1
					return {
						provider: 'kiwy-batch-stt',
						model: 'kiwy',
						timingMode: 'exact_word',
						phrases: [],
					}
				},
			}

			const ctrlReject = new StopGapRecoveryController({
				clock,
				pipelineBus,
				timelineStore: store,
				resolveEffectiveDestinationPolicy: () => 'local_only',
				resolveBatchProvider: () => nonLoopbackKiwy,
				buildMeetingHotwords: () => [],
				resolveEffectiveSpeaker: (_mId, _track, rawLabel) => rawLabel,
				onEmitWs: () => {},
				onEmitTelemetry: () => 'tel-1',
				onRecordUsage: () => {},
			})
			const resReject = await ctrlReject.runStopRecoveryAndWait(mtgLocal.id, 1)
			await pipelineBus.waitForIdle()
			assert.equal(remoteEndpointCalls, 0)
			assert.equal(resReject.hasRemainingGaps, true)
			assert.equal(resReject.reason, 'provider_unavailable')
			assert.equal(vault.getCaptureJournalState(mtgLocal.id).hasUnresolved, true)
			ctrlReject.dispose()

			// 2. Mutual exclusion: window claimed by calibration_worker MUST NOT be double-transcribed by StopGapRecovery
			const mtgClaim = vault.createMeeting({ title: 'Claim Exclusivity', mode: 'remote' })
			const wClaim = new IncrementalWavWriter(
				vault.audioPath(mtgClaim.dirName, 'remote'),
				TIMELINE_SAMPLE_RATE,
				1,
			)
			const pcmClaim = createTone(3 * TIMELINE_SAMPLE_RATE)
			wClaim.appendPcm16(pcmClaim)
			wClaim.close()
			const winKey = { track: 'remote' as const, region: 0, loSample: 0, hiSample: pcmClaim.length }
			vault.admitLiveBlocksBatch(
				mtgClaim.id,
				[
					{
						block: {
							track: 'remote',
							seq: 1,
							region: 0,
							first: 0,
							pcm: [0, pcmClaim.length],
							pieces: ['已认领窗口草稿。'],
							est: [[0, pcmClaim.length]],
						},
						autoPlan: {
							base: [0, 1],
							starts: [{ id: 't-001', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
						},
						projectedTurns: [
							{
								id: 't-001',
								at: '00:00',
								track: 'remote',
								speaker: '远端-1',
								text: '已认领窗口草稿。',
								startMs: 0,
								endMs: 3000,
								final: true,
							},
						],
					},
				],
				{
					journal: {
						...winKey,
						windowHash: 'claim-1',
						settledToSample: pcmClaim.length,
						destinationPolicy: 'cloud_allowed',
					},
				},
			)
			vault.updateCaptureJournalCalibration(mtgClaim.id, [winKey], { status: 'pending' })
			assert.equal(store.tryClaimJournalWindow(mtgClaim.id, winKey, 'calibration_worker'), true)

			let claimBatchCalls = 0
			const ctrlClaim = new StopGapRecoveryController({
				clock,
				pipelineBus,
				timelineStore: store,
				resolveEffectiveDestinationPolicy: () => 'cloud_allowed',
				resolveBatchProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer() {
						claimBatchCalls += 1
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 0,
									durationMs: 2500,
									text: '精校完成句。',
									words: [{ text: '精校完成句。', offsetMs: 0, durationMs: 2500 }],
								},
							],
						}
					},
				}),
				buildMeetingHotwords: () => [],
				resolveEffectiveSpeaker: (_mId, _track, rawLabel) => rawLabel,
				onEmitWs: () => {},
				onEmitTelemetry: () => 'tel-2',
				onRecordUsage: () => {},
			})
			await ctrlClaim.runStopRecoveryAndWait(mtgClaim.id, 1)
			assert.equal(
				claimBatchCalls,
				0,
				'StopGapRecovery must skip window held by calibration_worker',
			)

			// Once calibration_worker releases the claim, StopGapRecovery succeeds cleanly
			store.releaseJournalWindow(mtgClaim.id, winKey, 'calibration_worker')
			const resClaimed = await ctrlClaim.runStopRecoveryAndWait(mtgClaim.id, 1)
			await pipelineBus.waitForIdle()
			assert.equal(claimBatchCalls, 1)
			assert.equal(resClaimed.hasRemainingGaps, false)
			assert.equal(resClaimed.reason, 'all_clear')
			assert.equal(vault.getMeeting(mtgClaim.id)?.turns[0]?.text, '精校完成句。')
			assert.ok(converged.some((c) => c.reason === 'all_clear' && !c.hasRemainingGaps))
			ctrlClaim.dispose()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
