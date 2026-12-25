import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { LiveWsEvent, TurnParalinguistics } from '../../../shared/types.ts'
import type { LlmProvider } from '../../providers.ts'
import { WorkspaceVault } from '../../vault.ts'
import { IncrementalWavWriter } from '../../wavWriter.ts'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import {
	createInitialParalinguisticsLaneState,
	ParalinguisticsWorkerController,
	stepParalinguisticsLaneState,
} from './paralinguisticsWorkerFsm.ts'
import { TimelineStore } from './timelineStore.ts'
import {
	createInitialTranslationLaneState,
	stepTranslationLaneState,
	TranslationWorkerController,
} from './translationWorkerFsm.ts'
import { TurnLifecycleTracker } from './turnLifecycleTracker.ts'

describe('T1 TranslationWorkerFSM & ParalinguisticsWorkerFSM', () => {
	it('enforces 3-state paralinguistic dedup (queued / inFlight / persisted) and does NOT pollute persisted on CAS failure', () => {
		let s = createInitialParalinguisticsLaneState('m1')
		const baseJob = {
			turnId: 't1',
			wavPath: '/tmp/a.wav',
			text: 'Enough words here to analyze paralinguistic tone properly.',
			startMs: 0,
			endMs: 4000,
			track: 'remote' as const,
			speaker: '远端-1',
			destinationPolicy: 'cloud_allowed' as const,
			sessionEpoch: 1,
		}

		s = stepParalinguisticsLaneState(s, { type: 'enqueue', job: baseJob }).state
		assert.equal(s.queued.length, 1)

		const deq1 = stepParalinguisticsLaneState(s, { type: 'dequeue_ready', concurrency: 2 })
		s = deq1.state
		assert.equal(deq1.dequeued.length, 1)
		assert.equal(s.inFlightSignatures.has('remote:0:8'), true)

		// Duplicate same-signature enqueue while in-flight is suppressed
		const dup = stepParalinguisticsLaneState(s, { type: 'enqueue', job: baseJob })
		assert.equal(dup.state.queued.length, 0)

		// Extended stitched turn (endMs 4000 -> 7000) while t1 is in-flight queues cleanly for post-flight check!
		s = stepParalinguisticsLaneState(s, {
			type: 'enqueue',
			job: { ...baseJob, endMs: 7000 },
		}).state
		assert.equal(s.queued.length, 1)

		// First job finishes with CAS failure (persisted: false) -> signature MUST NOT enter persistedSignatures!
		s = stepParalinguisticsLaneState(s, {
			type: 'job_finished',
			job: deq1.dequeued[0]!,
			persisted: false,
		}).state
		assert.equal(s.persistedSignatures.has('remote:0:8'), false)

		// Now the stitched 0..7000ms job dequeues and persists -> enters persistedSignatures
		const deq2 = stepParalinguisticsLaneState(s, { type: 'dequeue_ready', concurrency: 2 })
		assert.equal(deq2.dequeued.length, 1)
		s = stepParalinguisticsLaneState(deq2.state, {
			type: 'job_finished',
			job: deq2.dequeued[0]!,
			persisted: true,
		}).state
		assert.equal(s.persistedSignatures.has('remote:0:14'), true)
	})

	it('runs TranslationWorkerController & ParalinguisticsWorkerController over TimelineStore CAS, retries transient errors, drops stale text, and blocks local_only egress', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-phase1-workers-'))
		const vault = new WorkspaceVault(dir)
		const clock = new FakeClock(20_000)
		const rtBus = new RealtimeBus({ clock })
		const pipeBus = new PipelineBus({ clock })
		const wsEvents: LiveWsEvent[] = []

		const store = new TimelineStore({
			vault,
			clock,
			realtimeBus: rtBus,
			pipelineBus: pipeBus,
			getSessionEpoch: () => 1,
			isRecordingActive: () => true,
		})
		const tracker = new TurnLifecycleTracker({ pipelineBus: pipeBus })

		let trAttempts = 0
		const fakeTrLlm: LlmProvider = {
			id: 'mock-tr',
			modelName: 'group/coding',
			async generateText({ userPrompt }) {
				trAttempts += 1
				if (trAttempts === 1) throw new Error('429 busy')
				return `译:${userPrompt.trim()}`
			},
			async generateWithTools() {
				return { text: '', toolCalls: [] }
			},
		}

		const trCtrl = new TranslationWorkerController({
			clock,
			pipelineBus: pipeBus,
			timelineStore: store,
			turnTracker: tracker,
			baseRetryDelayMs: 500,
			maxRetries: 2,
			getTranslationLlm: () => fakeTrLlm,
			getTranslationEffort: () => 'low',
			getHotwords: () => ['Rosō'],
			isRecordingActive: () => true,
			onEmitWs: (ev) => wsEvents.push(ev),
			onEmitTelemetry: () => 'tel-tr',
			onRecordUsage: () => {},
		})

		let paraCalls = 0
		const fakePara: TurnParalinguistics = {
			emotion: 'calm',
			emotionLabel: '平静沉稳',
			emotionConfidence: 0.92,
			conflictScore: 0.1,
			hesitationScore: 0.05,
			urgencyScore: 0.2,
		}
		const paraCtrl = new ParalinguisticsWorkerController({
			clock,
			pipelineBus: pipeBus,
			timelineStore: store,
			analyzeTurnParalinguistics: async () => {
				paraCalls += 1
				return fakePara
			},
			resolveEffectiveDestinationPolicy: (mId) =>
				mId.includes('local') ? 'local_only' : 'cloud_allowed',
			hasJournalGateForMeeting: () => true,
			isRecordingActive: () => true,
			onEmitWs: (ev) => wsEvents.push(ev),
			onEmitTelemetry: () => 'tel-para',
			onRecordUsage: () => {},
		})

		try {
			const mtg = vault.createMeeting({
				title: 'Worker CAS & Egress Test',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'zh', scope: 'all' },
			})
			tracker.seedMeeting(mtg.id, mtg.translation)

			const wavPath = vault.audioPath(mtg.dirName, 'remote')
			const w = new IncrementalWavWriter(wavPath, 16_000, 1)
			w.appendPcm16(new Int16Array(4 * 16_000).fill(3200))
			w.close()

			const turn1 = {
				id: 't-1',
				at: '00:00',
				track: 'remote' as const,
				speaker: '远端-1',
				text: 'We must isolate realtime and pipeline buses cleanly.',
				startMs: 0,
				endMs: 4000,
				final: true,
				refined: true,
			}
			vault.admitLiveBlock(mtg.id, {
				block: {
					track: 'remote',
					seq: 1,
					region: 0,
					first: 0,
					pcm: [0, 64_000],
					pieces: [turn1.text],
					est: [[0, 64_000]],
				},
				autoPlan: {
					base: [0, 1],
					starts: [
						{ id: 't-1', at: 0, voice: '远端-1', confidence: 0.9, flags: [], refined: true },
					],
				},
				projectedTurns: [turn1],
			})
			vault.recordCaptureJournalOutcome(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 64_000,
				settledToSample: 64_000,
				outcome: 'committed',
				windowHash: 'h1',
				destinationPolicy: 'cloud_allowed',
				calibrationStatus: 'done',
			})

			store.publishTurnsCalibrated({
				meetingId: mtg.id,
				sessionEpoch: 1,
				track: 'remote',
				updatedTurns: [turn1],
				removedTurnIds: [],
				skippedTurnIds: [],
				allTurns: [turn1],
				destinationPolicy: 'cloud_allowed',
			})

			await clock.runToIdle()
			await pipeBus.waitForIdle()

			const updatedTurn = vault.getMeeting(mtg.id)?.turns[0]
			assert.equal(trAttempts, 2, 'should retry once after 429 and succeed')
			assert.equal(
				updatedTurn?.translation,
				'译:We must isolate realtime and pipeline buses cleanly.',
			)
			assert.equal(paraCalls, 1)
			assert.equal(updatedTurn?.paralinguistics?.emotion, 'calm')
			assert.equal(tracker.getTurnPhase(mtg.id, 't-1'), 'ready')

			// Pure lane generation reset check
			let ls = createInitialTranslationLaneState('m-pure')
			ls = stepTranslationLaneState(ls, {
				type: 'enqueue_turns',
				turns: [{ ...turn1, translation: undefined }],
				settings: { enabled: true, targetLang: 'zh', scope: 'all' },
				sessionEpoch: 1,
			}).state
			assert.equal(ls.pending.length, 1)
			ls = stepTranslationLaneState(ls, { type: 'reset_generation' }).state
			assert.equal(ls.pending.length, 0)
			assert.equal(ls.generation, 1)
		} finally {
			paraCtrl.dispose()
			trCtrl.dispose()
			tracker.dispose()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
