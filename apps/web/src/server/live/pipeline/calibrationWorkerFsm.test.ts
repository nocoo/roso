import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { LiveBatchProvider } from '../../providers.ts'
import { BatchSttError } from '../../providers.ts'
import { TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import { WorkspaceVault } from '../../vault.ts'
import { IncrementalWavWriter } from '../../wavWriter.ts'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import {
	CALIBRATION_BATCH_MIN_SPAN_SAMPLES,
	CALIBRATION_IDLE_SETTLE_MS,
	CALIBRATION_MAX_WAIT_MS,
	type CalibrationDraftRow,
	CalibrationWorkerController,
	createInitialCalibrationTrackFsmState,
	selectCalibrationPackPrefix,
	stepCalibrationTrackFsm,
} from './calibrationWorkerFsm.ts'
import { TimelineStore } from './timelineStore.ts'

function makeDraft(
	idx: number,
	loSec: number,
	hiSec: number,
	region = 0,
	retryCount = 0,
): CalibrationDraftRow {
	const lo = Math.round(loSec * TIMELINE_SAMPLE_RATE)
	const hi = Math.round(hiSec * TIMELINE_SAMPLE_RATE)
	return {
		turnId: `t-00${idx}`,
		track: 'remote',
		region,
		blockSeq: idx,
		base: [0, 1],
		pcm: [lo, hi],
		speaker: '远端-1',
		voice: '远端-1',
		take0Text: `草稿句子${idx}。`,
		windowKey: { track: 'remote', region, loSample: lo, hiSample: hi },
		admittedAtMs: 1_000,
		retryCount,
	}
}

function createTone(samples: number, amp = 7500): Int16Array {
	const buf = new Int16Array(samples)
	for (let i = 0; i < samples; i++) {
		buf[i] = Math.round(Math.sin(i * 0.14) * amp)
	}
	return buf
}

describe('T1 CalibrationWorkerFSM', () => {
	it('preserves contiguous nonTake0Frontiers order: 6s Take 0 draft + 12s silence never advances authWatermark past pending draft', () => {
		let state = createInitialCalibrationTrackFsmState('remote')
		const now = 10_000

		// Enqueue 6s Take 0 draft [0, 6s)
		const r1 = stepCalibrationTrackFsm(
			state,
			{ type: 'drafts_enqueued', rows: [makeDraft(1, 0, 6)], hasProvider: true },
			now,
		)
		state = r1.state
		assert.equal(state.phase, 'accumulating')
		assert.equal(state.pendingRows.length, 1)
		assert.ok(
			r1.effects.some((e) => e.type === 'arm_timer' && e.delayMs === CALIBRATION_IDLE_SETTLE_MS),
		)

		// Silence window [6s, 18s) settles BEFORE the 6s Take 0 draft is calibrated
		const r2 = stepCalibrationTrackFsm(
			state,
			{
				type: 'non_take0_frontier',
				frontier: {
					region: 0,
					loSample: 6 * TIMELINE_SAMPLE_RATE,
					hiSample: 18 * TIMELINE_SAMPLE_RATE,
					committedSuffix: [],
				},
			},
			now + 100,
		)
		state = r2.state
		// authWatermark MUST remain null (NEVER jump to 18s over uncalibrated [0, 6s)!)
		assert.equal(state.authWatermark, null)
		assert.equal(state.nonTake0Frontiers.length, 1)

		// Another Take 0 draft [18s, 24s) arrives after the silence frontier -> selectCalibrationPackPrefix MUST stop before the frontier
		const r3 = stepCalibrationTrackFsm(
			state,
			{ type: 'drafts_enqueued', rows: [makeDraft(2, 18, 24)], hasProvider: true },
			now + 200,
		)
		state = r3.state
		// Because there is a following group separated by the frontier, prefix [draft 1] starts immediately!
		assert.equal(state.phase, 'running_batch')
		const startEff = r3.effects.find((e) => e.type === 'start_batch')
		assert.ok(startEff && startEff.type === 'start_batch')
		assert.equal(startEff.packPrefix.length, 1)
		assert.equal(startEff.packPrefix[0]?.turnId, 't-001')

		// Stale requestId completion MUST be dropped without mutating state
		const stale = stepCalibrationTrackFsm(
			state,
			{
				type: 'batch_completed',
				requestId: startEff.requestId + 99,
				outcome: 'progressed',
				consumedCount: 1,
				hasProvider: true,
			},
			now + 500,
		)
		assert.equal(stale.state.activeRequestId, startEff.requestId)
		assert.equal(stale.effects.length, 0)

		// Complete draft 1 -> drains contiguous [6s, 18s) frontier so authWatermark advances smoothly to 18s!
		const done1 = stepCalibrationTrackFsm(
			state,
			{
				type: 'batch_completed',
				requestId: startEff.requestId,
				outcome: 'progressed',
				consumedCount: 1,
				nextAuthWatermark: 6 * TIMELINE_SAMPLE_RATE,
				nextAuthRegion: 0,
				nextCommittedSuffix: [],
				nextHeldHead: [],
				nextPrevTurn: {
					turnId: 't-001',
					clipKey: 'c-1',
					track: 'remote',
					region: 0,
					text: '草稿1',
					speaker: '远端-1',
					voice: '远端-1',
					startMs: 0,
					endMs: 6000,
					chars: 3,
					durationSec: 6,
					isOpen: false,
					maiSpeaker: 1,
				},
				hasProvider: true,
			},
			now + 1000,
		)
		assert.equal(done1.state.authWatermark, 18 * TIMELINE_SAMPLE_RATE)
		assert.equal(done1.state.nonTake0Frontiers.length, 0)
		// Crossing the non-take0 frontier clears prevTurn continuity
		assert.equal(done1.state.prevTurn, null)
		// Draft 2 ([18s, 24s), 6s < 20s) MUST NOT receive propagated force=true -> goes to accumulating!
		assert.equal(done1.state.phase, 'accumulating')
		assert.equal(done1.state.pendingRows.length, 1)
		assert.equal(done1.state.pendingRows[0]?.turnId, 't-002')
	})

	it('packs 20-28s windows, respects maxWait, handles 429 cooldown / 401 auth disable / abort_and_clear', () => {
		const rows = [makeDraft(1, 0, 12), makeDraft(2, 12, 24), makeDraft(3, 24, 34)]
		const prefix = selectCalibrationPackPrefix(rows)
		assert.equal(prefix.length, 2) // 0..24s <= 28s, adding 24..34s would be 34s > 28s
		assert.ok(prefix[1]!.pcm[1] - prefix[0]!.pcm[0] >= CALIBRATION_BATCH_MIN_SPAN_SAMPLES)

		let state = createInitialCalibrationTrackFsmState('remote')
		const r0 = stepCalibrationTrackFsm(
			state,
			{ type: 'drafts_enqueued', rows: [makeDraft(1, 0, 5)], hasProvider: true },
			1_000,
		)
		state = r0.state
		assert.equal(state.phase, 'accumulating')

		// MaxWait elapsed triggers immediate batch even when force=false
		const rMax = stepCalibrationTrackFsm(
			state,
			{ type: 'timer_fired', force: false, hasProvider: true },
			1_000 + CALIBRATION_MAX_WAIT_MS,
		)
		state = rMax.state
		assert.equal(state.phase, 'running_batch')
		const req1 = state.activeRequestId!

		// Rate limited (429) enters cooldown with retryAfterMs
		const r429 = stepCalibrationTrackFsm(
			state,
			{
				type: 'batch_completed',
				requestId: req1,
				outcome: 'rate_limited',
				consumedCount: 0,
				retryAfterMs: 7_500,
				hasProvider: true,
			},
			20_000,
		)
		state = r429.state
		assert.equal(state.phase, 'cooldown')
		assert.equal(state.cooldownUntilMs, 27_500)
		assert.ok(r429.effects.some((e) => e.type === 'arm_timer' && e.delayMs >= 7_500))

		// Timer during cooldown keeps cooldown active and re-arms
		const rEarly = stepCalibrationTrackFsm(
			state,
			{ type: 'timer_fired', force: true, hasProvider: true },
			22_000,
		)
		assert.equal(rEarly.state.phase, 'cooldown')

		// Timer after cooldown starts batch 2 -> auth_error disables track calibration
		const rAfter = stepCalibrationTrackFsm(
			state,
			{ type: 'timer_fired', force: true, hasProvider: true },
			28_000,
		)
		state = rAfter.state
		assert.equal(state.phase, 'running_batch')
		const req2 = state.activeRequestId!

		const rAuth = stepCalibrationTrackFsm(
			state,
			{
				type: 'batch_completed',
				requestId: req2,
				outcome: 'auth_error',
				consumedCount: 0,
				hasProvider: true,
			},
			29_000,
		)
		assert.equal(rAuth.state.authDisabled, true)
		assert.equal(rAuth.state.phase, 'cooldown')

		// abort_and_clear while running emits abort_in_flight and clears pending when requested
		const aborted = stepCalibrationTrackFsm(
			rAfter.state,
			{ type: 'abort_and_clear', clearPending: true },
			29_000,
		)
		assert.equal(aborted.state.phase, 'idle')
		assert.equal(aborted.state.pendingRows.length, 0)
		assert.ok(aborted.effects.some((e) => e.type === 'abort_in_flight'))
	})

	it('exhausts retryCount === 3 on persistent Batch errors while preserving Take 0 draft and marking journal failed', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-t1-cal-exhaust-'))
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
			isRecordingActive: () => true,
		})
		const skippedEvents: Array<{ reason: string; turnIds: readonly string[] }> = []
		pipelineBus.subscribe('turns.calibration_skipped', 'TelemetryAndWsGateway', (ev) => {
			skippedEvents.push({ reason: ev.payload.reason, turnIds: ev.payload.turnIds })
		})

		try {
			const mtg = vault.createMeeting({ title: 'T1 Exhaustion', mode: 'remote' })
			const writer = new IncrementalWavWriter(
				vault.audioPath(mtg.dirName, 'remote'),
				TIMELINE_SAMPLE_RATE,
				1,
			)
			const pcm = createTone(4 * TIMELINE_SAMPLE_RATE)
			writer.appendPcm16(pcm)

			// Seed Take 0 draft row + journal turn_ids_json atomically
			const turn: import('../../../shared/types.ts').TranscriptTurn = {
				id: 't-001',
				at: '00:00',
				track: 'remote',
				speaker: '远端-1',
				text: '需要精校的草稿文本。',
				startMs: 0,
				endMs: 4000,
				final: true,
			}
			vault.admitLiveBlocksBatch(
				mtg.id,
				[
					{
						block: {
							track: 'remote',
							seq: 1,
							region: 0,
							first: 0,
							pcm: [0, pcm.length],
							pieces: ['需要精校的草稿文本。'],
							est: [[0, pcm.length]],
						},
						autoPlan: {
							base: [0, 1],
							starts: [{ id: 't-001', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
						},
						projectedTurns: [turn],
					},
				],
				{
					journal: {
						track: 'remote',
						region: 0,
						loSample: 0,
						hiSample: pcm.length,
						windowHash: 'w-exhaust-1',
						settledToSample: pcm.length,
						destinationPolicy: 'cloud_allowed',
					},
				},
			)
			vault.updateCaptureJournalCalibration(
				mtg.id,
				[{ track: 'remote', region: 0, loSample: 0, hiSample: pcm.length }],
				{ status: 'pending' },
			)

			let callCount = 0
			const failingBatch: LiveBatchProvider = {
				id: 'larky-mai',
				modelName: 'MAI-Transcribe-2.5',
				async transcribeBuffer() {
					callCount += 1
					throw new BatchSttError('transient', 'upstream 503', { status: 503 })
				},
			}

			const ctrl = new CalibrationWorkerController({
				clock,
				pipelineBus,
				timelineStore: store,
				getMode: () => 'remote',
				getDestinationPolicy: () => 'cloud_allowed',
				getBatchProvider: () => failingBatch,
				getWavWriter: () => writer,
				getTrackAcousticContext: () => ({
					writtenThrough: pcm.length,
					settledThrough: pcm.length,
					diarEnabled: false,
					inspectAuthorizedSegment: (lo, hi, leftCtx) => ({
						kind: 'authorized',
						sendLo: Math.max(0, lo - leftCtx),
						segHi: hi,
					}),
					isVerifiedSilence: () => false,
					snapshotDiarForWindow: () => null,
				}),
				getHotwordsBase: () => ({ rawTerms: [], attendeeNames: [] }),
				resolveSpeaker: (_mId, info) => info.voice ?? '远端',
			})

			store.publishWindowSettled({
				meetingId: mtg.id,
				sessionEpoch: 1,
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: pcm.length,
				owner: 'realtime_take0',
				outcome: 'committed',
				calibrationStatus: 'pending',
				admittedRows: [
					{
						turnId: turn.id,
						track: 'remote',
						region: 0,
						blockSeq: 1,
						firstPiece: 0,
						afterPiece: 1,
						pcm: [0, pcm.length],
						speaker: turn.speaker,
						voice: '远端-1',
						text: turn.text,
						windowKey: { track: 'remote', region: 0, loSample: 0, hiSample: pcm.length },
					},
				],
				committedTurns: [turn],
				committedSuffix: [],
				destinationPolicy: 'cloud_allowed',
			})

			await pipelineBus.waitForIdle()
			// Drive 3 retry cycles: advance idle settle / cooldown, wait for real fs read, advance 1.2s inner retry
			const delays = [7_000, 4_000, 7_000, 13_000]
			for (const delay of delays) {
				await clock.advanceBy(delay)
				await new Promise((r) => setTimeout(r, 20))
				await clock.advanceBy(1_500)
				await new Promise((r) => setTimeout(r, 20))
				await pipelineBus.waitForIdle()
				const jNow = vault.getCaptureJournalState(mtg.id)
				if (jNow.pendingCalibration[0]?.calibrationStatus === 'failed') break
			}

			assert.ok(callCount >= 3)
			const journal = vault.getCaptureJournalState(mtg.id)
			assert.equal(journal.pendingCalibration[0]?.calibrationStatus, 'failed')
			assert.equal(journal.pendingCalibration[0]?.retryCount, 3)
			assert.equal(vault.getMeeting(mtg.id)?.turns[0]?.text, '需要精校的草稿文本。')
			assert.ok(skippedEvents.some((e) => e.reason === 'exhausted' && e.turnIds.includes(turn.id)))

			ctrl.dispose()
			writer.close()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
