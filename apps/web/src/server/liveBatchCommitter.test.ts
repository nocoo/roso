import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { OpenPlatformConflictError } from '../shared/contextSections.ts'
import type { LiveWsEvent } from '../shared/types.ts'
import { ROOM_MIC_UNKNOWN_SPEAKER } from './compute/batchWindowPlanner.ts'
import type { Decision2Client } from './compute/decision2Client.ts'
import { type ClockPort, FakeClock, SystemClock } from './live/bus/clock.ts'
import { PipelineBus } from './live/bus/pipelineBus.ts'
import { RealtimeBus } from './live/bus/realtimeBus.ts'
import { SessionLifecycleController } from './live/control/sessionLifecycleFsm.ts'
import { CalibrationWorkerController } from './live/pipeline/calibrationWorkerFsm.ts'
import { computeTimelineWindowHash, TimelineStore } from './live/pipeline/timelineStore.ts'
import { TrackDiarizationTracker } from './live/realtime/diarizerFsm.ts'
import { LiveStageBuffer } from './live/realtime/liveStageProjection.ts'
import {
	TrackAdmissionController,
	TrackAdmissionEngine,
} from './live/realtime/trackAdmissionFsm.ts'
import { MeetingOrchestrator } from './orchestrator.ts'
import {
	BatchSttError,
	type LiveBatchProvider,
	type LlmProvider,
	type SttProvider,
	type SttTranscriptEvent,
} from './providers.ts'
import { composeTimeline, TIMELINE_SAMPLE_RATE } from './timeline.ts'
import { normalizeIncomingBundleToV3, WorkspaceVault } from './vault.ts'
import type { IncrementalWavWriter } from './wavWriter.ts'

function createTone(samples: number, amp = 8000): Int16Array {
	const buf = new Int16Array(samples)
	for (let i = 0; i < samples; i++) {
		buf[i] = Math.round(Math.sin(i * 0.12) * amp)
	}
	return buf
}

function createSilence(samples: number): Int16Array {
	return new Int16Array(samples)
}

const DEFAULT_TEST_CAPABILITIES = {
	supportsStreaming: true,
	supportsDiarization: true,
	supportsHotwords: true,
	supportedLanguages: ['zh', 'en'],
}

function makeFakeLlm(overrides?: Partial<LlmProvider>): LlmProvider {
	return {
		id: 'mock-llm',
		modelName: 'mock-llm',
		async generateText() {
			return JSON.stringify({
				overview: 'Final authoritative summary',
				decisions: ['Shipped Phase 2'],
				actions: [],
				risks: [],
				chapters: [],
			})
		},
		async generateWithTools() {
			return { text: 'done', toolCalls: [] }
		},
		...overrides,
	}
}

describe('LiveStageBuffer & FallbackStreamBuffer', () => {
	it('bounds live stage text, conservatively strips committed prefix, and clears on catch-up/expiry', () => {
		const stage = new LiveStageBuffer({ maxGraphemes: 48, maxAgeMs: 10_000 })
		stage.setSpeakerHint('远端-1')
		stage.pushStableDelta('Hello team, let us review the rollout plan.', 1000, {
			startMs: 0,
			endMs: 2000,
		})
		stage.pushStableDelta('Next we check latency.', 2000, { endMs: 4000 })
		const before = stage.getSnapshot(2500)
		assert.ok(before)
		assert.ok(Array.from(before.text).length <= 48)
		assert.equal(before.speakerHint, '远端-1')

		// Committing first half preserves newer unconfirmed suffix
		const afterFirst = stage.reconcileCommitted('let us review the rollout plan.', 3000)
		assert.ok(afterFirst)
		assert.match(afterFirst.text, /Next we check latency/)

		// Committing full remaining text clears stage cleanly -> null
		const afterCatchUp = stage.reconcileCommitted('Next we check latency.', 3500)
		assert.equal(afterCatchUp, null)

		// Expiry without active hypothesis clears stale text
		stage.pushStableDelta('Stale line', 4000)
		assert.ok(stage.getSnapshot(8000))
		assert.equal(stage.getSnapshot(15_000), null)
	})

	it('formats chunk-based LiveStageBuffer breathing spaces and evicts by sample watermark safely for repeated words', () => {
		const stage = new LiveStageBuffer({ maxGraphemes: 160, maxAgeMs: 15_000 })
		stage.pushStableDelta('好的', 1000, { audioSample: 16_000 })
		// >= 450ms audio gap inserts visual breathing separator '　'
		stage.pushStableDelta('好的', 1800, { audioSample: 32_000 })
		stage.pushStableDelta('Next', 2600, { audioSample: 48_000 })
		const snap = stage.getSnapshot(2700)
		assert.ok(snap)
		assert.equal(snap.confirmedText, '好的　好的 Next')
		// Sample-based eviction removes ONLY first '好的' (audioSample 16_000 <= 20_000) and keeps the repeated second '好的'
		const afterEvict = stage.reconcileAdmittedThrough(20_000, 2800)
		assert.ok(afterEvict)
		assert.equal(afterEvict.confirmedText, '好的 Next')
		// Evicting past all chunks clears stage cleanly
		assert.equal(stage.reconcileAdmittedThrough(50_000, 2900), null)
	})
})

describe('TrackAdmissionEngine & TrackDiarizationTracker muted spans, D-coverage & D1 outage gaps', () => {
	it('enforces muted span isolation, honest Kiwy forward gaps, and D1 outage chunking', () => {
		const diar = new TrackDiarizationTracker({ diarEnabled: true })
		const engine = new TrackAdmissionEngine({
			track: 'remote',
			mode: 'remote',
			diarTracker: diar,
		})

		// 1. Muted span [0, 16000) + authorized voiced [16000, 48000) + muted [48000, 64000)
		engine.pushPcm(new Int16Array(16_000), { muted: true })
		engine.pushPcm(createTone(32_000), { muted: false })
		engine.pushPcm(new Int16Array(16_000), { muted: true })

		const seg0 = engine.inspectAuthorizedSegment(0, 64_000, 16_000)
		assert.deepEqual(seg0, { kind: 'muted', end: 16_000 })
		const seg1 = engine.inspectAuthorizedSegment(16_000, 64_000, 16_000)
		assert.deepEqual(seg1, { kind: 'authorized', sendLo: 16_000, segHi: 48_000 })
		const seg2 = engine.inspectAuthorizedSegment(48_000, 64_000, 16_000)
		assert.deepEqual(seg2, { kind: 'muted', end: 64_000 })

		// 2. Kiwy protocol: reject out-of-order seq, reject hi > writtenThrough, reject replay, preserve forward gap
		assert.equal(
			diar.pushBatch({ seq: 2, lo: 0, hi: 16_000, activity: [], assignments: [] }, 64_000).accepted,
			false,
		)
		assert.equal(
			diar.pushBatch({ seq: 1, lo: 0, hi: 100_000, activity: [], assignments: [] }, 64_000)
				.accepted,
			false,
		)
		assert.equal(
			diar.pushBatch(
				{
					seq: 1,
					lo: 0,
					hi: 16_000,
					activity: [[0, 16_000, 'r0']],
					assignments: [['r0', '远端-1']],
				},
				64_000,
			).accepted,
			true,
		)
		assert.equal(
			diar.pushBatch(
				{
					seq: 2,
					lo: 32_000,
					hi: 48_000,
					activity: [[32_000, 48_000, 'r1']],
					assignments: [['r1', '远端-2']],
				},
				64_000,
			).accepted,
			true,
		)
		assert.equal(diar.isWindowCovered(0, 48_000), false)
		assert.equal(diar.isWindowCovered(32_000, 48_000), true)
		assert.equal(
			diar.pushBatch({ seq: 3, lo: 30_000, hi: 48_000, activity: [], assignments: [] }, 64_000)
				.accepted,
			false,
		)
		assert.equal(
			diar.pushBatch(
				{
					seq: 3,
					lo: 48_000,
					hi: 48_000,
					activity: [],
					assignments: [['r1', '远端-3']],
				},
				64_000,
			).accepted,
			true,
		)

		// 3. D1 outage chunking caps at <= 35s as unresolved
		const outageEngine = new TrackAdmissionEngine({
			track: 'remote',
			mode: 'remote',
			destinationPolicy: 'cloud_allowed',
			hasBatchCalibrator: true,
		})
		let outageProposals: ReturnType<TrackAdmissionEngine['evaluate']> = []
		for (let i = 0; i < 36; i++) {
			outageProposals = outageProposals.concat(
				outageEngine.pushPcm(createTone(TIMELINE_SAMPLE_RATE), { muted: false }),
			)
		}
		outageProposals = outageProposals.concat(outageEngine.evaluate())
		assert.ok(outageProposals.length >= 1)
		assert.equal(outageProposals[0]!.outcome, 'unresolved')
		assert.ok(
			outageProposals[0]!.hiSample - outageProposals[0]!.loSample <= 35 * TIMELINE_SAMPLE_RATE,
		)
	})
})

function createDirectPipelineRig(opts: {
	meetingId: string
	vault: WorkspaceVault
	mode: 'dual' | 'mic' | 'remote'
	destinationPolicy: 'cloud_allowed' | 'local_only'
	clock?: ClockPort
	initialSamples?: Partial<Record<'mic' | 'remote', number>>
	getWavWriter: (track: 'mic' | 'remote') => IncrementalWavWriter | null
	getBatchProvider: () => LiveBatchProvider | null
	getDecision2Client?: () => Decision2Client | null
	resolveSpeaker?: (info: {
		track: 'mic' | 'remote'
		voice: string | null
		speakerOverride?: string
	}) => string
}) {
	const clock = opts.clock ?? new SystemClock()
	const realtimeBus = new RealtimeBus({ clock })
	const pipelineBus = new PipelineBus({ clock })
	const sessionLifecycle = new SessionLifecycleController({
		realtimeBus,
		pipelineBus,
		now: () => clock.now(),
	})
	const timelineStore = new TimelineStore({
		vault: opts.vault,
		clock,
		realtimeBus,
		pipelineBus,
		getSessionEpoch: () => 1,
		isRecordingActive: () => true,
	})
	const trackAdmission = new TrackAdmissionController({
		realtimeBus,
		timelineStore,
		hasBatchCalibrator: (_mId, policy) =>
			policy === 'cloud_allowed' && opts.getBatchProvider() !== null,
		onTrackSealed: (mId, track, gen) => {
			sessionLifecycle.dispatch(mId, { type: 'cmd.track_sealed', track, captureGeneration: gen })
		},
	})
	const calibrationWorker = new CalibrationWorkerController({
		clock,
		pipelineBus,
		timelineStore,
		getMode: () => opts.mode,
		getDestinationPolicy: () => opts.destinationPolicy,
		getBatchProvider: () => opts.getBatchProvider(),
		getDecision2Client: opts.getDecision2Client,
		getWavWriter: (_mId, tr) => opts.getWavWriter(tr),
		getTrackAcousticContext: (mId, tr) => {
			const eng = trackAdmission.getEngine(mId, tr)
			const w = opts.getWavWriter(tr)
			const jSettled = opts.vault.getCaptureJournalState(mId).settledThrough[tr]
			return {
				writtenThrough: Math.max(w?.samplesWritten ?? 0, eng?.writtenThrough ?? 0),
				settledThrough: Math.max(jSettled, eng?.settledThrough ?? 0),
				diarEnabled: false,
				inspectAuthorizedSegment: (lo, hi, leftCtx) =>
					eng
						? eng.inspectAuthorizedSegment(lo, hi, leftCtx)
						: { kind: 'authorized', sendLo: Math.max(0, lo - leftCtx), segHi: hi },
				isVerifiedSilence: (lo, hi) => (eng ? eng.isVerifiedSilence(lo, hi) : false),
				snapshotDiarForWindow: () => null,
			}
		},
		getHotwordsBase: () => ({ rawTerms: [], attendeeNames: [] }),
		resolveSpeaker: (_mId, info) =>
			opts.resolveSpeaker
				? opts.resolveSpeaker(info)
				: (info.voice ?? (info.track === 'mic' ? '我' : '远端')),
	})

	const micInit = opts.initialSamples?.mic ?? 0
	const remInit = opts.initialSamples?.remote ?? 0
	const micRec = timelineStore.reconcileStartupTrackJournal({
		meetingId: opts.meetingId,
		track: 'mic',
		initialWavSamples: micInit,
		initialRegion: 0,
		destinationPolicy: opts.destinationPolicy,
	})
	const remRec = timelineStore.reconcileStartupTrackJournal({
		meetingId: opts.meetingId,
		track: 'remote',
		initialWavSamples: remInit,
		initialRegion: 0,
		destinationPolicy: opts.destinationPolicy,
	})
	timelineStore.registerMeetingCommitHooks(
		opts.meetingId,
		{
			getMode: () => opts.mode,
			isFenceValid: () => true,
			resolveSpeaker: (info) =>
				opts.resolveSpeaker
					? opts.resolveSpeaker(info)
					: (info.voice ?? (info.track === 'mic' ? '我' : '远端')),
			isEchoBlock: () => false,
		},
		{
			mic: { region: 0, watermark: micRec.settledThrough },
			remote: { region: 0, watermark: remRec.settledThrough },
		},
	)
	sessionLifecycle.dispatch(opts.meetingId, {
		type: 'cmd.start',
		sessionEpoch: 1,
		captureGeneration: 1,
		region: 0,
		mode: opts.mode,
		destinationPolicy: opts.destinationPolicy,
	})
	trackAdmission.initMeeting({
		meetingId: opts.meetingId,
		sessionEpoch: 1,
		captureGeneration: 1,
		mode: opts.mode,
		destinationPolicy: opts.destinationPolicy,
		initialWatermarks: {
			mic: { region: 0, settledThrough: micRec.settledThrough, writtenThrough: micInit },
			remote: { region: 0, settledThrough: remRec.settledThrough, writtenThrough: remInit },
		},
	})
	sessionLifecycle.dispatch(opts.meetingId, { type: 'cmd.recording_ready' })

	return {
		timelineStore,
		trackAdmission,
		calibrationWorker,
		pipelineBus,
		pushAuthorizedPcm(track: 'mic' | 'remote', pcm16: Int16Array, hiSample: number) {
			const loSample = Math.max(0, hiSample - pcm16.length)
			realtimeBus.publish(
				{
					meetingId: opts.meetingId,
					sessionEpoch: 1,
					type: 'audio.pcm_written',
					payload: {
						track,
						pcm16,
						loSample,
						hiSample,
						rms: 0.1,
						peak: 0.3,
						speechFrame: true,
						muted: false,
						ambientFloorRms: 0.002,
						liveEgressAllowed: opts.destinationPolicy === 'cloud_allowed',
					},
				},
				'AudioIngestFSM',
			)
		},
		pushStreamDelta(track: 'mic' | 'remote', text: string, streamEpoch = 1) {
			const eng = trackAdmission.getEngine(opts.meetingId, track)
			const audioSample = eng?.writtenThrough ?? 0
			realtimeBus.publish(
				{
					meetingId: opts.meetingId,
					sessionEpoch: 1,
					type: 'stt.delta',
					payload: { track, streamEpoch, text, audioSample },
				},
				'StreamSttFSM',
			)
		},
		async drainSeal() {
			sessionLifecycle.dispatch(opts.meetingId, { type: 'cmd.begin_seal', target: 'paused' })
			timelineStore.flushRealtimeBarrier(opts.meetingId)
			sessionLifecycle.dispatch(opts.meetingId, {
				type: 'cmd.barrier_flushed',
				captureGeneration: 1,
			})
			await pipelineBus.waitForIdle()
		},
		async drainCalibrationAll() {
			await pipelineBus.waitForIdle()
			await calibrationWorker.drainAllForTest(opts.meetingId)
			await pipelineBus.waitForIdle()
		},
		dispose() {
			calibrationWorker.dispose()
			trackAdmission.dispose()
			sessionLifecycle.dispose()
			timelineStore.unregisterMeetingCommitHooks(opts.meetingId)
		},
	}
}

describe('Phase 2 atomic journal idempotency, dual-track barrier, privacy gates & lock-free CAS', () => {
	it('guarantees publishLiveBatchWindow crash idempotency, conflict fail-closed, and unresolved -> committed transition', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-journal-'))
		const vault = new WorkspaceVault(dir)
		try {
			const mtg = vault.createMeeting({ title: 'Journal Idempotency', mode: 'remote' })
			const plan = {
				track: 'remote' as const,
				region: 0,
				pcm: [0, 32_000] as [number, number],
				pieces: ['Hello ', 'world.'],
				est: [[0, 16_000] as [number, number], [16_000, 32_000] as [number, number]],
				relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
				overlap: false,
				forcedCut: false,
			}
			const hashA = computeTimelineWindowHash({
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 32_000,
				outcome: 'committed',
				plans: [plan],
			})

			// Record initial unresolved gap, then atomically resolve it to committed
			vault.recordCaptureJournalOutcome(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 32_000,
				windowHash: 'unresolved-hash',
				outcome: 'unresolved',
				settledToSample: 32_000,
				destinationPolicy: 'cloud_allowed',
			})
			assert.equal(vault.getCaptureJournalState(mtg.id).hasUnresolved, true)

			const first = vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 32_000,
				windowHash: hashA,
				settledToSample: 32_000,
				destinationPolicy: 'cloud_allowed',
				plans: [plan],
			})
			assert.equal(first.deduplicated, false)
			assert.equal(first.committedTurns.length, 1)
			assert.equal(first.seqStart, 1)
			assert.equal(vault.getCaptureJournalState(mtg.id).hasUnresolved, false)

			// Exact crash-retry replay: idempotent, zero new seq or duplicate rows!
			const replay = vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 32_000,
				windowHash: hashA,
				settledToSample: 32_000,
				destinationPolicy: 'cloud_allowed',
				plans: [plan],
			})
			assert.equal(replay.deduplicated, true)
			assert.equal(replay.seqStart, 1)
			assert.deepEqual(replay.turnIds, first.turnIds)
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 1)

			// Same windowKey with DIFFERENT content hash -> Fail-Closed conflict!
			assert.throws(
				() =>
					vault.publishLiveBatchWindow(mtg.id, {
						track: 'remote',
						region: 0,
						loSample: 0,
						hiSample: 32_000,
						windowHash: 'different-hash-conflict',
						settledToSample: 32_000,
						destinationPolicy: 'cloud_allowed',
						plans: [plan],
					}),
				(err) => err instanceof OpenPlatformConflictError && err.code === 'CAPTURE_WINDOW_CONFLICT',
			)

			// Overlapping non-identical interval [16000, 48000) -> Fail-Closed CAPTURE_WINDOW_OVERLAP!
			assert.throws(
				() =>
					vault.publishLiveBatchWindow(mtg.id, {
						track: 'remote',
						region: 0,
						loSample: 16_000,
						hiSample: 48_000,
						windowHash: 'overlap-hash',
						settledToSample: 48_000,
						destinationPolicy: 'cloud_allowed',
						plans: [plan],
					}),
				(err) => err instanceof OpenPlatformConflictError && err.code === 'CAPTURE_WINDOW_OVERLAP',
			)

			// Disjoint future window [64000, 96000) leaves [32000, 64000) gap:
			// contiguous settledThrough stays at 32_000 AND positive cloud auth rejects [0, 96000)!
			vault.recordCaptureJournalOutcome(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 64_000,
				hiSample: 96_000,
				windowHash: 'future-silence',
				outcome: 'silence',
				settledToSample: 96_000,
				destinationPolicy: 'cloud_allowed',
			})
			assert.equal(vault.getCaptureJournalState(mtg.id).settledThrough.remote, 32_000)
			assert.equal(
				vault.isCloudAudioAllowedForMeeting(mtg.id, {
					track: 'remote',
					loSample: 0,
					hiSample: 32_000,
				}),
				true,
			)
			assert.equal(
				vault.isCloudAudioAllowedForMeeting(mtg.id, {
					track: 'remote',
					loSample: 0,
					hiSample: 96_000,
				}),
				false,
			)
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('reorders out-of-order dual-track windows via TimelineStore 2.5s barrier so SQL === composeTimeline() === Sync v3', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-barrier-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let emitMic!: (ev: SttTranscriptEvent) => void
		let emitRemote!: (ev: SttTranscriptEvent) => void

		const fakeStreamStt: SttProvider = {
			id: 'fake-stream',
			modelName: 'fake-stream',
			capabilities: DEFAULT_TEST_CAPABILITIES,
			async createStreamSession(opts) {
				if (opts.track === 'mic') emitMic = opts.onEvent
				else emitRemote = opts.onEvent
				return {
					pushPcm() {},
					commit() {},
					async close() {},
				}
			},
		}

		let batchCallCount = 0
		const scriptedBatch: LiveBatchProvider = {
			id: 'larky-mai',
			modelName: 'MAI-Transcribe-2.5',
			async transcribeBuffer(opts) {
				batchCallCount += 1
				if (opts.enableDiarization) {
					return {
						provider: 'larky-mai',
						timingMode: 'exact_word',
						model: 'MAI-Transcribe-2.5',
						phrases: [
							{
								speaker: 1,
								offsetMs: 0,
								durationMs: 6000,
								text: 'Remote asks first.',
								words: [
									{ text: 'Remote', offsetMs: 0, durationMs: 2000 },
									{ text: 'asks', offsetMs: 2000, durationMs: 2000 },
									{ text: 'first.', offsetMs: 4000, durationMs: 2000 },
								],
							},
						],
					}
				}
				return {
					provider: 'larky-mai',
					timingMode: 'exact_word',
					model: 'MAI-Transcribe-2.5',
					phrases: [
						{
							speaker: 1,
							offsetMs: 1000,
							durationMs: 3500,
							text: 'Mic answers second.',
							words: [
								{ text: 'Mic', offsetMs: 1000, durationMs: 1000 },
								{ text: 'answers', offsetMs: 2000, durationMs: 1200 },
								{ text: 'second.', offsetMs: 3200, durationMs: 1300 },
							],
						},
					],
				}
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => fakeStreamStt,
			getLiveBatchSttProvider: () => scriptedBatch,
			getLlmProvider: () => makeFakeLlm(),
			onEvent: (ev) => events.push(ev),
			batchBarrierMaxWaitMs: 2000,
			batchDiarWaitMaxMs: 50,
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})

		try {
			const mtg = vault.createMeeting({ title: 'Dual Barrier Batch', mode: 'dual' })
			await orch.startMeeting(mtg.id)

			// Remote starts speaking FIRST at t=0s (unpunctuated, still open in StreamingTake0!)
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(2 * TIMELINE_SAMPLE_RATE))
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Remote asks',
				startMs: 0,
				endMs: 2000,
			})

			// Mic starts AFTER 1s silence, speaks >= 24 chars with sentence punct over 3.5s -> closes its Take 0 window FIRST!
			orch.ingestPcmFrame(mtg.id, 'mic', createSilence(TIMELINE_SAMPLE_RATE))
			// Settle leading silence so mic proposal loSample > remote openSpeechStartSample (0)
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(3 * TIMELINE_SAMPLE_RATE, 6000))
			emitMic({
				type: 'delta',
				track: 'mic',
				speakerLabel: '我',
				text: 'Mic answers second with full sentence punctuation.',
				startMs: 1000,
				endMs: 4000,
			})

			// Because remote open speech started at lo=0 (<= mic loSample), 2.5s barrier MUST hold mic!
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 0)

			// Remote finishes its 6s sentence -> remote admits AND barrier releases remote FIRST, then mic SECOND!
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(4 * TIMELINE_SAMPLE_RATE))
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: ' first.',
				startMs: 2000,
				endMs: 6000,
			})
			await new Promise((r) => setTimeout(r, 40))

			const turns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(turns.length, 2)
			assert.equal(turns[0]?.track, 'remote')
			assert.match(turns[0]?.text ?? '', /Remote asks first\./)
			assert.equal(turns[1]?.track, 'mic')
			assert.match(turns[1]?.text ?? '', /Mic answers second/)

			// Strict SQL === composeTimeline() === Sync v3 round-trip check
			const tl = vault.loadMeetingTimeline(mtg.id)
			const composed = composeTimeline(tl.blocks, tl.clips)
			assert.deepEqual(
				turns.map((t) => ({ id: t.id, track: t.track, speaker: t.speaker, text: t.text })),
				composed.map((t) => ({ id: t.id, track: t.track, speaker: t.speaker, text: t.text })),
			)
			const bundle = vault.exportMeetingBundle(mtg.id)
			assert.ok(bundle)
			assert.doesNotThrow(() => normalizeIncomingBundleToV3(bundle))
			void batchCallCount
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('enforces local_only privacy across restarts/global toggle, input mute PCM zeroing, room-mic unknown speaker, and unresolved notes gate', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-privacy-'))
		const vault = new WorkspaceVault(dir)
		let currentGlobalPolicy: 'cloud_allowed' | 'local_only' = 'local_only'
		let cloudStreamCalls = 0
		let cloudBatchCalls = 0
		let localBatchCalls = 0
		let failLocalBatch = false

		const cloudStt: SttProvider = {
			id: 'larky-mai',
			modelName: 'MAI-Transcribe-2.5',
			capabilities: DEFAULT_TEST_CAPABILITIES,
			async createStreamSession() {
				cloudStreamCalls += 1
				return { pushPcm() {}, commit() {}, async close() {} }
			},
			async transcribeBuffer() {
				cloudBatchCalls += 1
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [],
				}
			},
			async transcribeFile() {
				cloudBatchCalls += 1
				return []
			},
		}

		const localKiwyBatch: LiveBatchProvider = {
			id: 'kiwy-batch-stt',
			modelName: 'stt/default',
			endpointUrl: 'http://127.0.0.1:37070/v1',
			async transcribeBuffer() {
				localBatchCalls += 1
				if (failLocalBatch) {
					throw new BatchSttError('transient', 'local kiwy overloaded')
				}
				return {
					provider: 'kiwy-batch-stt',
					timingMode: 'exact_word',
					model: 'stt/default',
					phrases: [
						{
							speaker: 1,
							offsetMs: 0,
							durationMs: 1500,
							text: '线下会议室发言。',
							words: [
								{ text: '线下', offsetMs: 0, durationMs: 500 },
								{ text: '会议室', offsetMs: 500, durationMs: 500 },
								{ text: '发言。', offsetMs: 1000, durationMs: 500 },
							],
						},
					],
				}
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => cloudStt,
			getBatchSttProvider: () => ({ ...localKiwyBatch, transcribeFile: async () => [] }),
			getAudioDestinationPolicy: () => currentGlobalPolicy,
			getLlmProvider: () => makeFakeLlm(),
			getDiarizationClient: async () => ({
				pushPcm() {},
				async flush() {},
				async close() {},
				isOpen: () => true,
			}),
			batchDiarWaitMaxMs: 30,
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})

		try {
			// Room mic-only meeting started in local_only mode
			const mtg = vault.createMeeting({ title: 'Local Confidential Room', mode: 'mic' })
			await orch.startMeeting(mtg.id)
			assert.equal(cloudStreamCalls, 0)
			assert.equal(vault.isCloudAudioAllowedForMeeting(mtg.id), false)

			// 1. Input mute writes strictly ZERO PCM bytes into audio/mic.wav and never calls STT
			orch.setInputMuted(mtg.id, 'mic', true)
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(TIMELINE_SAMPLE_RATE, 12_000))
			const wavPath = vault.audioPath(mtg.dirName, 'mic')
			const rawBytesAfterMute = readFileSync(wavPath).subarray(44)
			assert.equal(rawBytesAfterMute.length, TIMELINE_SAMPLE_RATE * 2)
			assert.equal(
				rawBytesAfterMute.every((b) => b === 0),
				true,
				'muted audio on disk MUST be zeroed PCM',
			)

			// 2. Unmute, flip global setting back to cloud_allowed, pause & resume -> meeting MUST STAY local_only!
			orch.setInputMuted(mtg.id, 'mic', false)
			await orch.pauseMeeting(mtg.id)
			currentGlobalPolicy = 'cloud_allowed'
			await orch.resumeMeeting(mtg.id)
			assert.equal(cloudStreamCalls, 0, 'persisted local_only must survive global setting flip')
			assert.equal(orch.resolveEffectiveDestinationPolicy(mtg.id), 'local_only')

			// Push 2s voiced audio and pause to drain -> local Kiwy transcribes; room-mic unknown speaker uses '未识别' (NOT '我')
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(2 * TIMELINE_SAMPLE_RATE, 7000))
			await orch.pauseMeeting(mtg.id)
			assert.equal(cloudBatchCalls, 0)
			assert.ok(localBatchCalls >= 1)
			const afterLocal = vault.getMeeting(mtg.id)
			assert.equal(afterLocal?.turns.length, 1)
			assert.equal(afterLocal?.turns[0]?.speaker, ROOM_MIC_UNKNOWN_SPEAKER)

			// 3. Fail local batch (no streaming fallback either in local_only) -> records unresolved gap & gates final notes
			failLocalBatch = true
			await orch.resumeMeeting(mtg.id)
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(2 * TIMELINE_SAMPLE_RATE, 7000))
			const endedGated = await orch.endMeeting(mtg.id)
			assert.equal(cloudBatchCalls, 0)
			assert.equal(vault.getCaptureJournalState(mtg.id).hasUnresolved, true)
			// Authoritative final notes MUST be withheld while unresolved gap exists!
			assert.equal(endedGated.notes.overview, '')
			assert.equal(endedGated.rosoProgress?.notesStale, true)

			// Localized re-ASR with cloud provider MUST be refused for local_only meeting
			const cloudOnlyOrch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => cloudStt,
				getLlmProvider: () => makeFakeLlm(),
			})
			const previewRes = await cloudOnlyOrch.previewLocalizedAsrTake(
				mtg.id,
				endedGated.turns[0]!.id,
			)
			assert.equal(previewRes.ok, false)
			assert.equal(cloudBatchCalls, 0)
			await cloudOnlyOrch.closeAll()
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('decouples Workflow A fast Take 0 from slow/429 Workflow B1 calibration, preserves fences, and enforces cooldown', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-dual-pipeline-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let emitRemote!: (ev: SttTranscriptEvent) => void
		let batchAttempts = 0
		let releaseCal!: () => void
		const calGate = new Promise<void>((r) => {
			releaseCal = r
		})
		let calStarted!: () => void
		const calStartedP = new Promise<void>((r) => {
			calStarted = r
		})

		const fakeStream: SttProvider = {
			id: 'fake-stream',
			modelName: 'fake-stream',
			capabilities: DEFAULT_TEST_CAPABILITIES,
			async createStreamSession(opts) {
				if (opts.track === 'remote') emitRemote = opts.onEvent
				return { pushPcm() {}, commit() {}, async close() {} }
			},
		}
		const scriptedCalBatch: LiveBatchProvider = {
			id: 'larky-mai',
			modelName: 'MAI-Transcribe-2.5',
			async transcribeBuffer() {
				batchAttempts += 1
				if (batchAttempts === 1) {
					calStarted()
					await calGate
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 1,
								offsetMs: 0,
								durationMs: 6500,
								text: '第一段经过 MAI 精确标点与词级精校。',
								words: [
									{ text: '第一段', offsetMs: 0, durationMs: 1500 },
									{ text: '经过', offsetMs: 1500, durationMs: 1000 },
									{ text: 'MAI', offsetMs: 2500, durationMs: 1000 },
									{ text: '精确标点与词级精校。', offsetMs: 3500, durationMs: 3000 },
								],
							},
						],
					}
				}
				throw new BatchSttError('rate_limited', 'HTTP 429', { retryAfterMs: 30_000 })
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => fakeStream,
			getLiveBatchSttProvider: () => scriptedCalBatch,
			getLlmProvider: () => makeFakeLlm(),
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({ title: 'Dual Pipeline Decoupled', mode: 'remote' })
			await orch.startMeeting(mtg.id)

			// 1. Workflow A admits fast Take 0 (~7s + breath pause) locally (<50ms) WITHOUT waiting on hung Batch HTTP
			for (let i = 0; i < 7; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: '第一段实时流式文字没有标点',
				startMs: 0,
				endMs: 7000,
			})
			// 500ms breath pause triggers Workflow A admission immediately
			orch.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.5 * TIMELINE_SAMPLE_RATE)))
			await new Promise((r) => setTimeout(r, 30))

			const take0Turns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(take0Turns.length, 1)
			assert.equal(take0Turns[0]?.text, '第一段实时流式文字没有标点')
			assert.equal(vault.getCaptureJournalState(mtg.id).hasPendingCalibration, true)

			// 2. While Batch #1 is still blocked on calGate, emit a SECOND fast Take 0 (~13s + pause, crossing 20s B1 span) -> admits immediately!
			for (let i = 0; i < 13; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: '第二段继续实时上屏绝不卡顿',
				startMs: 7500,
				endMs: 20_500,
			})
			orch.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.5 * TIMELINE_SAMPLE_RATE)))
			await calStartedP

			const twoTake0 = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(twoTake0.length, 2, 'Workflow A must keep admitting while Workflow B1 is hung')
			// Put a user fence on turn #2 to prove Workflow B1 respects human edits
			vault.patchMeetingTranscript(mtg.id, {
				ops: [
					{ op: 'update_turn', turnId: twoTake0[1]!.id, patch: { text: '用户手动修正的第二段' } },
				],
			})

			// 3. Release Workflow B1 calibration -> upgrades turn #1 in-place via O(1) take.asr, respects turn #2 fence!
			releaseCal()
			await new Promise((r) => setTimeout(r, 60))

			const afterCal = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(afterCal[0]?.text, '第一段经过 MAI 精确标点与词级精校。')
			assert.equal(afterCal[1]?.text, '用户手动修正的第二段')

			// Verify SQL === composeTimeline() === Sync v3 parity after O(1) take.asr calibration
			const tl = vault.loadMeetingTimeline(mtg.id)
			const composed = composeTimeline(tl.blocks, tl.clips)
			assert.deepEqual(
				afterCal.map((t) => ({ id: t.id, text: t.text, speaker: t.speaker })),
				composed.map((t) => ({ id: t.id, text: t.text, speaker: t.speaker })),
			)
			const bundle = vault.exportMeetingBundle(mtg.id)
			assert.ok(bundle)
			assert.doesNotThrow(() => normalizeIncomingBundleToV3(bundle))

			// Verify B1 emitted O(K) incremental transcript_committed WITHOUT `tail` so LiveCaptionStage isn't disturbed
			const calCommitEvt = [...events]
				.reverse()
				.find(
					(e) => e.type === 'transcript_committed' && e.turn.text.includes('精确标点与词级精校'),
				)
			assert.ok(calCommitEvt && calCommitEvt.type === 'transcript_committed')
			assert.equal(calCommitEvt.tail, undefined)

			// Verify telemetryId reuse: zero orphan `running` batch entries remain!
			const batchTel = events
				.filter((e) => e.type === 'telemetry_event' && e.entry.kind === 'batch')
				.map((e) => (e.type === 'telemetry_event' ? e.entry : null))
				.filter((e): e is NonNullable<typeof e> => Boolean(e))
			const latestById = new Map<string, string>()
			for (const entry of batchTel) latestById.set(entry.id, entry.status)
			for (const status of latestById.values()) {
				assert.notEqual(status, 'running', 'telemetryId must close every running batch entry')
			}

			// 4. Streaming outage + 429 cooldown: endMeeting drains cleanly without hanging
			await orch.endMeeting(mtg.id)
			assert.ok(batchAttempts >= 1)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('auto-recovers unresolved capture gaps on endMeeting against sealed WAV and unlocks authoritative notes', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-recover-'))
		const vault = new WorkspaceVault(dir)
		let callCount = 0
		const recoveringBatch: LiveBatchProvider = {
			id: 'larky-mai',
			modelName: 'MAI-Transcribe-2.5',
			async transcribeBuffer() {
				callCount += 1
				if (callCount <= 2) {
					throw new BatchSttError('transient', 'network hiccup')
				}
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [
						{
							speaker: 1,
							offsetMs: 0,
							durationMs: 2000,
							text: '停录自动补录成功的内容。',
							words: [
								{ text: '停录自动补录', offsetMs: 0, durationMs: 1000 },
								{ text: '成功的内容。', offsetMs: 1000, durationMs: 1000 },
							],
						},
					],
				}
			},
		}
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => ({
				id: 'fake-stream',
				modelName: 'fake-stream',
				capabilities: DEFAULT_TEST_CAPABILITIES,
				async createStreamSession() {
					return { pushPcm() {}, commit() {}, async close() {} }
				},
			}),
			getLiveBatchSttProvider: () => recoveringBatch,
			getLlmProvider: () => makeFakeLlm(),
			batchDeadlineMs: 2000,
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({ title: 'Auto Recovery Meeting', mode: 'remote' })
			await orch.startMeeting(mtg.id)
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(2 * TIMELINE_SAMPLE_RATE, 7000))
			// Pause fails both live attempts -> leaves unresolved journal gap
			await orch.pauseMeeting(mtg.id)
			assert.equal(vault.getCaptureJournalState(mtg.id).hasUnresolved, true)
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 0)

			// End meeting -> auto-recovers unresolved gap against sealed WAV and produces final notes!
			const ended = await orch.endMeeting(mtg.id)
			assert.equal(vault.getCaptureJournalState(mtg.id).hasUnresolved, false)
			assert.equal(ended.turns.length, 1)
			assert.equal(ended.turns[0]?.text, '停录自动补录成功的内容。')
			assert.equal(ended.notes.overview, 'Final authoritative summary')
			assert.equal(Boolean(ended.rosoProgress?.notesStale), false)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('never leaks @e1 epoch suffixes on TrackDiarizationTracker diarizer reconnects', () => {
		const buf = new TrackDiarizationTracker({ diarEnabled: true })
		buf.advanceObserverEpoch(0)
		assert.equal(
			buf.pushBatch(
				{
					seq: 1,
					lo: 0,
					hi: TIMELINE_SAMPLE_RATE,
					activity: [[0, TIMELINE_SAMPLE_RATE, 'r0']],
					assignments: [['r0', '远端-1']],
				},
				TIMELINE_SAMPLE_RATE,
			).accepted,
			true,
		)
		assert.equal(buf.getCurrentSpeakerHint(), '远端-1')

		// Reconnect advances epoch -> allocates clean monotonic '远端-2', NEVER '远端-1@e2'
		buf.advanceObserverEpoch(TIMELINE_SAMPLE_RATE)
		assert.equal(
			buf.pushBatch(
				{
					seq: 1,
					lo: TIMELINE_SAMPLE_RATE,
					hi: 2 * TIMELINE_SAMPLE_RATE,
					activity: [[TIMELINE_SAMPLE_RATE, 2 * TIMELINE_SAMPLE_RATE, 'r0']],
					assignments: [['r0', '远端-1']],
				},
				2 * TIMELINE_SAMPLE_RATE,
			).accepted,
			true,
		)
		assert.equal(buf.getCurrentSpeakerHint(), '远端-2')
		assert.equal(buf.getCurrentSpeakerHint()?.includes('@e'), false)
	})

	it('handles crash-restart WAV tails as unresolved (never muted), splits partial gap recovery, and prevents B1 no-writer spin', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p0-repro-'))
		const vault = new WorkspaceVault(dir)
		try {
			// 1. P0 #2: Crash-restart with [0, 16000) settled and [16000, 32000) unaccounted WAV tail -> unresolved (NOT muted!)
			const mtg = vault.createMeeting({ title: 'Crash Tail Recovery', mode: 'remote' })
			vault.recordCaptureJournalOutcome(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 16_000,
				windowHash: 'settled-1s',
				outcome: 'silence',
				settledToSample: 16_000,
				destinationPolicy: 'cloud_allowed',
			})
			let providerCalls = 0
			const coord = createDirectPipelineRig({
				meetingId: mtg.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				initialSamples: { mic: 0, remote: 32_000 },
				getWavWriter: () => null, // P0 #4: missing writer MUST NOT microtask-spin!
				getBatchProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer() {
						providerCalls += 1
						return { provider: 'larky-mai', model: 'MAI', timingMode: 'exact_word', phrases: [] }
					},
				}),
			})
			const jAfterBoot = vault.getCaptureJournalState(mtg.id)
			assert.equal(jAfterBoot.hasUnresolved, true)
			assert.equal(jAfterBoot.unresolved[0]?.loSample, 16_000)
			assert.equal(jAfterBoot.unresolved[0]?.hiSample, 32_000)
			// inspectAuthorizedSegment on restarted buffer MUST NOT misclassify [16000, 32000) as muted
			assert.equal(
				coord.trackAdmission
					.getEngine(mtg.id, 'remote')
					?.inspectAuthorizedSegment(16_000, 32_000, 16_000).kind,
				'authorized',
			)

			// 2. P0 #4: Missing writer while Take 0 rows enqueue for B1 calibration (>=20s span) MUST NOT microtask-spin
			coord.pushAuthorizedPcm(
				'remote',
				createTone(10 * TIMELINE_SAMPLE_RATE),
				32_000 + 10 * TIMELINE_SAMPLE_RATE,
			)
			coord.pushStreamDelta('remote', '第一句完整内容结束。', 1)
			await new Promise((r) => setTimeout(r, 15))
			coord.pushAuthorizedPcm(
				'remote',
				createTone(11 * TIMELINE_SAMPLE_RATE),
				32_000 + 21 * TIMELINE_SAMPLE_RATE,
			)
			coord.pushStreamDelta('remote', '第二句完整内容结束。', 1)
			await new Promise((r) => setTimeout(r, 40))
			assert.equal(providerCalls, 0)
			const pendingAfterNoWriter = vault.getCaptureJournalState(mtg.id).pendingCalibration
			assert.equal(pendingAfterNoWriter.length, 2)
			assert.equal(
				pendingAfterNoWriter.every((w) => w.calibrationStatus === 'failed'),
				true,
			)
			coord.dispose()

			// 3. P0 #3: Atomic partial unresolved gap split preserves voiced tail [6s, 10s)
			const mtg2 = vault.createMeeting({ title: 'Partial Gap Split', mode: 'remote' })
			vault.recordCaptureJournalOutcome(mtg2.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 10 * TIMELINE_SAMPLE_RATE,
				windowHash: 'gap-10s',
				outcome: 'unresolved',
				settledToSample: 10 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
			})
			// Write 10s voiced WAV where provider only transcribes [0, 6s)
			const { IncrementalWavWriter } = await import('./wavWriter.ts')
			const w = new IncrementalWavWriter(vault.audioPath(mtg2.dirName, 'remote'), 16_000, 1)
			w.appendPcm16(createTone(10 * TIMELINE_SAMPLE_RATE, 7000))
			w.close()

			const partialOrch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => ({
					id: 'fake',
					capabilities: DEFAULT_TEST_CAPABILITIES,
					async createStreamSession() {
						return { pushPcm() {}, commit() {}, async close() {} }
					},
				}),
				getLiveBatchSttProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer() {
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 0,
									durationMs: 6000,
									text: '前六秒已识别完成。',
									words: [{ text: '前六秒已识别完成。', offsetMs: 0, durationMs: 6000 }],
								},
							],
						}
					},
				}),
				getLlmProvider: () => makeFakeLlm(),
			})
			try {
				await partialOrch.endMeeting(mtg2.id)
				const j2 = vault.getCaptureJournalState(mtg2.id)
				assert.equal(vault.getMeeting(mtg2.id)?.turns[0]?.text, '前六秒已识别完成。')
				assert.equal(
					j2.hasUnresolved,
					true,
					'unrecognized voiced tail [6s, 10s) MUST remain unresolved',
				)
				assert.equal(j2.unresolved[0]?.loSample, 6 * TIMELINE_SAMPLE_RATE)
				assert.equal(j2.unresolved[0]?.hiSample, 10 * TIMELINE_SAMPLE_RATE)
			} finally {
				await partialOrch.closeAll()
			}
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('runs runWorkspaceJob LLM and replace_term_globally staged OUTSIDE write lock with CAS validation', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-lockfree-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let releaseLlm!: () => void
		const llmGate = new Promise<void>((r) => {
			releaseLlm = r
		})
		let toolCalled!: () => void
		const toolCalledP = new Promise<void>((r) => {
			toolCalled = r
		})

		const slowLlm = makeFakeLlm({
			async generateWithTools(opts) {
				await opts.executeTool({
					id: 'tc-1',
					name: 'replace_term_globally',
					arguments: { wrong: 'Magpy', right: 'Magpie' },
				})
				await opts.executeTool({
					id: 'tc-2',
					name: 'upsert_timeline_node',
					arguments: {
						nodeId: 'n-1',
						time: '00:01',
						title: 'Staged Node',
						blocks: [{ id: 'b-1', type: 'markdown', content: 'Draft', anchors: ['t-001'] }],
					},
				})
				toolCalled()
				await llmGate
				return {
					text: 'staged ok',
					toolCalls: [
						{
							id: 'tc-1',
							name: 'replace_term_globally',
							arguments: { wrong: 'Magpy', right: 'Magpie' },
						},
					],
				}
			},
		})

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => ({
				id: 'mock',
				capabilities: DEFAULT_TEST_CAPABILITIES,
				async createStreamSession() {
					return { pushPcm() {}, commit() {}, async close() {} }
				},
			}),
			getLlmProvider: () => slowLlm,
			onEvent: (ev) => events.push(ev),
		})

		try {
			const mtg = vault.createMeeting({ title: 'Lock-Free CAS', mode: 'remote' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-001',
				at: '00:01',
				track: 'remote',
				speaker: '远端',
				text: 'We use Magpy proxy today.',
				startMs: 0,
				endMs: 1000,
				final: true,
			})

			const jobPromise = orch.runWorkspaceJob(mtg.id)
			await toolCalledP

			// 1. Mid-LLM: ZERO premature DB writes or transcript_updated/workspace_updated emits!
			assert.equal(vault.getMeeting(mtg.id)?.turns[0]?.text, 'We use Magpy proxy today.')
			assert.equal(
				events.some((e) => e.type === 'transcript_updated' || e.type === 'workspace_updated'),
				false,
			)

			// 2. Write lock MUST NOT be held during slow LLM generation: concurrent lock acquires immediately!
			let lockAcquiredWhileLlmRunning = false
			await orch.runWithMeetingWriteLock(mtg.id, () => {
				lockAcquiredWhileLlmRunning = true
				// Simulate a concurrent external workspace revision bump so workspace CAS rejects stale overwrite
				const cur = vault.getMeeting(mtg.id)!
				const bumped = structuredClone(cur.workspace)
				bumped.revision += 1
				bumped.executiveSummary.overview = 'Concurrent user edit'
				vault.saveWorkspace(mtg.id, bumped)
			})
			assert.equal(lockAcquiredWhileLlmRunning, true)

			// Release LLM -> Phase 3 short lock commits non-conflicting replace_term_globally ONCE,
			// while CAS protects concurrent workspace edit from overwrite!
			releaseLlm()
			await jobPromise

			const finalMtg = vault.getMeeting(mtg.id)!
			assert.equal(finalMtg.turns[0]?.text, 'We use Magpie proxy today.')
			assert.equal(finalMtg.workspace.executiveSummary.overview, 'Concurrent user edit')
			assert.equal(finalMtg.workspace.timelineNodes.length, 0)
			assert.equal(events.filter((e) => e.type === 'transcript_updated').length, 1)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('covers Round 2 P0/P1 invariants: multi-gap crash complement (local_only), contiguous-only B1 packing, backfill preemption, and stop-time B1 abort', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-r2-invariants-'))
		const vault = new WorkspaceVault(dir)
		try {
			const { IncrementalWavWriter } = await import('./wavWriter.ts')

			// 1. Multi-gap crash-restart complement registers BOTH [16k, 32k) and [48k, 64k) as local_only unresolved
			const mtgGap = vault.createMeeting({ title: 'Multi Gap Complement', mode: 'remote' })
			vault.recordCaptureJournalOutcome(mtgGap.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 16_000,
				windowHash: 'seg-0',
				outcome: 'committed',
				settledToSample: 16_000,
				destinationPolicy: 'cloud_allowed',
			})
			vault.recordCaptureJournalOutcome(mtgGap.id, {
				track: 'remote',
				region: 0,
				loSample: 32_000,
				hiSample: 48_000,
				windowHash: 'seg-2',
				outcome: 'unresolved',
				settledToSample: 48_000,
				destinationPolicy: 'local_only',
			})
			const coordGap = createDirectPipelineRig({
				meetingId: mtgGap.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				initialSamples: { mic: 0, remote: 64_000 },
				getWavWriter: () => null,
				getBatchProvider: () => null,
			})
			const jGap = vault.getCaptureJournalState(mtgGap.id)
			const spans = jGap.unresolved.map((u) => [u.loSample, u.hiSample, u.destinationPolicy])
			assert.deepEqual(spans, [
				[16_000, 32_000, 'local_only'],
				[32_000, 48_000, 'local_only'],
				[48_000, 64_000, 'local_only'],
			])
			assert.equal(coordGap.trackAdmission.getEngine(mtgGap.id, 'remote')?.settledThrough, 64_000)
			assert.equal(vault.hasMeetingLocalOnlyPolicy(mtgGap.id), true)
			coordGap.dispose()

			// 1b. Legacy MediaBlocks with empty journal MUST still protect trailing unaccounted WAV tail as local_only unresolved
			const mtgLegacy = vault.createMeeting({ title: 'Legacy Block Tail', mode: 'remote' })
			vault.admitLiveBlock(mtgLegacy.id, {
				block: {
					track: 'remote',
					seq: 1,
					region: 0,
					first: 0,
					pcm: [0, 16_000],
					pieces: ['legacy'],
					est: [[0, 16_000]],
				},
				autoPlan: {
					base: [0, 1],
					starts: [{ id: 't-leg-1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
				},
				projectedTurns: [
					{
						id: 't-leg-1',
						at: '00:00',
						track: 'remote',
						speaker: '远端-1',
						text: 'legacy',
						startMs: 0,
						endMs: 1000,
						final: true,
					},
				],
			})
			// Even with a [0, 0) local_only privacy anchor stamped before coordinator init, legacy [0, 16k) MUST NOT become unresolved!
			vault.recordCaptureJournalOutcome(mtgLegacy.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 0,
				windowHash: 'zero-anchor',
				outcome: 'muted',
				settledToSample: 0,
				destinationPolicy: 'local_only',
			})
			const coordLegacy = createDirectPipelineRig({
				meetingId: mtgLegacy.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				initialSamples: { mic: 0, remote: 32_000 },
				getWavWriter: () => null,
				getBatchProvider: () => null,
			})
			const jLegacy = vault.getCaptureJournalState(mtgLegacy.id)
			assert.equal(jLegacy.hasUnresolved, true)
			assert.deepEqual(
				jLegacy.unresolved.map((u) => [u.loSample, u.hiSample, u.destinationPolicy]),
				[[16_000, 32_000, 'local_only']],
			)
			assert.equal(
				vault.isCloudAudioAllowedForMeeting(mtgLegacy.id, { track: 'remote', wavSamples: 32_000 }),
				false,
			)
			coordLegacy.dispose()

			// 2. Fenced middle Take 0 row splits authoritative B1 packing into separate disjoint calls without spanning row 2
			const mtgContig = vault.createMeeting({ title: 'Contiguous B1 Packing', mode: 'remote' })
			const wavPath = vault.audioPath(mtgContig.dirName, 'remote')
			const writer = new IncrementalWavWriter(wavPath, TIMELINE_SAMPLE_RATE, 1)
			const seenDurationsMs: number[] = []
			let batchCall = 0
			const coordContig = createDirectPipelineRig({
				meetingId: mtgContig.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				getWavWriter: (tr) => (tr === 'remote' ? writer : null),
				getBatchProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer(opts) {
						batchCall += 1
						const samples = Math.max(0, (opts.audioBuffer.length - 44) / 2)
						const durMs = Math.round((samples / TIMELINE_SAMPLE_RATE) * 1000)
						seenDurationsMs.push(durMs)
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 0,
									durationMs: durMs,
									text: `精校批次${batchCall}完成。`,
									words: [{ text: `精校批次${batchCall}完成。`, offsetMs: 0, durationMs: durMs }],
								},
							],
						}
					},
				}),
			})

			// Admit 3 contiguous 6s Take 0 rows: [0, 6s), [6s, 12s), [12s, 18s) (< 20s so B1 waits for drain)
			let totalSamples = 0
			for (let idx = 0; idx < 3; idx++) {
				const pcm = createTone(6 * TIMELINE_SAMPLE_RATE)
				writer.appendPcm16(pcm)
				totalSamples += pcm.length
				coordContig.pushAuthorizedPcm('remote', pcm, totalSamples)
				coordContig.pushStreamDelta(
					'remote',
					`这是第${idx + 1}段很长的原始流式内容用于验证分段精校逻辑。`,
					1,
				)
				await new Promise((r) => setTimeout(r, 15))
			}
			// User manually edits row 2 -> B1 MUST split into separate calls for row 1 and row 3 without touching row 2!
			const preTurns = vault.getMeeting(mtgContig.id)?.turns ?? []
			assert.equal(preTurns.length, 3)
			vault.patchMeetingTranscript(mtgContig.id, {
				ops: [{ op: 'update_turn', turnId: preTurns[1]!.id, patch: { text: '用户锁定第二段。' } }],
			})
			await coordContig.drainCalibrationAll()
			assert.equal(
				seenDurationsMs.length,
				2,
				`expected 2 disjoint batch calls around fenced row 2, got ${seenDurationsMs.join(',')}`,
			)
			assert.ok(
				seenDurationsMs[0]! <= 8_500,
				`row 1 call must not span row 2: ${seenDurationsMs[0]}ms`,
			)
			assert.ok(
				seenDurationsMs[1]! <= 9_500,
				`row 3 call must not span row 2: ${seenDurationsMs[1]}ms`,
			)
			const postTurns = vault.getMeeting(mtgContig.id)?.turns ?? []
			assert.equal(postTurns[1]?.text, '用户锁定第二段。')
			coordContig.dispose()
			writer.close()

			// 3. Stop-time cancelAndAwaitCalibration aborts in-flight live B1 request immediately before WAV seal
			const mtgAbort = vault.createMeeting({ title: 'Stop Aborts B1', mode: 'remote' })
			let emitRem!: (ev: SttTranscriptEvent) => void
			let b1Aborted = false
			let b1Started!: () => void
			const b1StartedP = new Promise<void>((r) => {
				b1Started = r
			})
			let batchSeq = 0
			const abortOrch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => ({
					id: 'fake-stream',
					modelName: 'fake-stream',
					capabilities: DEFAULT_TEST_CAPABILITIES,
					async createStreamSession(opts) {
						if (opts.track === 'remote') emitRem = opts.onEvent
						return { pushPcm() {}, commit() {}, async close() {} }
					},
				}),
				getLiveBatchSttProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer(opts) {
						batchSeq += 1
						if (batchSeq === 1) {
							b1Started()
							return await new Promise((_resolve, reject) => {
								opts.signal?.addEventListener(
									'abort',
									() => {
										b1Aborted = true
										reject(new DOMException('aborted', 'AbortError'))
									},
									{ once: true },
								)
							})
						}
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 0,
									durationMs: 7000,
									text: '停录后终态校准成功。',
									words: [{ text: '停录后终态校准成功。', offsetMs: 0, durationMs: 7000 }],
								},
							],
						}
					},
				}),
				getLlmProvider: () => makeFakeLlm(),
				periodicIntervalMs: 600_000,
				idleAutoEndMs: 600_000,
			})
			try {
				await abortOrch.startMeeting(mtgAbort.id)
				for (let i = 0; i < 7; i++) {
					abortOrch.ingestPcmFrame(mtgAbort.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
				}
				emitRem({
					type: 'delta',
					track: 'remote',
					speakerLabel: '远端',
					text: '原始流式句一等待停录中断精校。',
					startMs: 0,
					endMs: 7000,
				})
				abortOrch.ingestPcmFrame(
					mtgAbort.id,
					'remote',
					createSilence(Math.round(0.5 * TIMELINE_SAMPLE_RATE)),
				)
				await new Promise((r) => setTimeout(r, 30))
				for (let i = 0; i < 14; i++) {
					abortOrch.ingestPcmFrame(mtgAbort.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
				}
				emitRem({
					type: 'delta',
					track: 'remote',
					speakerLabel: '远端',
					text: '原始流式句二触发实时精校。',
					startMs: 7500,
					endMs: 21_500,
				})
				abortOrch.ingestPcmFrame(
					mtgAbort.id,
					'remote',
					createSilence(Math.round(0.5 * TIMELINE_SAMPLE_RATE)),
				)
				await b1StartedP

				// endMeeting MUST abort hung live B1 immediately, seal WAV, and converge via finalizeTask!
				const ended = await abortOrch.endMeeting(mtgAbort.id)
				assert.equal(b1Aborted, true, 'in-flight live B1 request MUST be aborted before WAV seal')
				assert.equal(ended.status, 'completed')
			} finally {
				await abortOrch.closeAll()
			}
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('enforces D1 streaming-outage contract: zero mid-meeting cloud backfill, marks gap unresolved, and preserves recovered stream text in Take 0', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-r2-preempt-'))
		const vault = new WorkspaceVault(dir)
		try {
			const { IncrementalWavWriter } = await import('./wavWriter.ts')
			const mtgPreempt = vault.createMeeting({ title: 'D1 Outage Gap', mode: 'remote' })
			const wavPre = vault.audioPath(mtgPreempt.dirName, 'remote')
			const writerPre = new IncrementalWavWriter(wavPre, TIMELINE_SAMPLE_RATE, 1)
			let cloudBatchCalls = 0
			const coordPre = createDirectPipelineRig({
				meetingId: mtgPreempt.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				getWavWriter: (tr) => (tr === 'remote' ? writerPre : null),
				getBatchProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer() {
						cloudBatchCalls += 1
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [],
						}
					},
				}),
			})
			const voicedOutage = createTone(23 * TIMELINE_SAMPLE_RATE)
			const pauseOutage = createSilence(TIMELINE_SAMPLE_RATE)
			const outageSamples = voicedOutage.length + pauseOutage.length
			writerPre.appendPcm16(voicedOutage)
			writerPre.appendPcm16(pauseOutage)
			coordPre.pushAuthorizedPcm('remote', voicedOutage, voicedOutage.length)
			coordPre.pushAuthorizedPcm('remote', pauseOutage, outageSamples)
			assert.equal(cloudBatchCalls, 0, 'D1 forbids mid-meeting cloud Batch backfill during outage')

			// Stream recovers with first delta -> settles [0, gapEnd) as unresolved and buffers recovered text for Take 0
			coordPre.pushStreamDelta('remote', '流式恢复后的新发言内容。', 1)
			await new Promise((r) => setTimeout(r, 30))
			const jPre = vault.getCaptureJournalState(mtgPreempt.id)
			assert.equal(jPre.hasUnresolved, true, 'outage gap MUST settle as unresolved')
			assert.equal(jPre.unresolved[0]?.loSample, 0)
			assert.ok(
				(jPre.unresolved[0]?.hiSample ?? 0) >= 22 * TIMELINE_SAMPLE_RATE,
				'unresolved gap must cover the outage span up to recovery onset',
			)
			assert.equal(
				vault.getMeeting(mtgPreempt.id)?.turns.length,
				0,
				'recovered stream text stays open in Take 0 until window close rather than stamping outage span',
			)
			const postSpeech = createTone(2 * TIMELINE_SAMPLE_RATE)
			writerPre.appendPcm16(postSpeech)
			coordPre.pushAuthorizedPcm('remote', postSpeech, outageSamples + postSpeech.length)
			await coordPre.drainSeal()
			const turnsAfterDrain = vault.getMeeting(mtgPreempt.id)?.turns ?? []
			assert.equal(turnsAfterDrain.length, 1)
			assert.equal(turnsAfterDrain[0]?.text, '流式恢复后的新发言内容。')
			assert.ok((turnsAfterDrain[0]?.startMs ?? 0) >= 22_000)
			coordPre.dispose()
			writerPre.close()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('runs M-to-N authoritative B1 with Decision 2 + group/fast cleanup, stitches open tails, aligns top stage speaker, and preserves NLE/Sync parity', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-d2-b1-e2e-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let emitRemote!: (ev: SttTranscriptEvent) => void
		let emitDiar!: (ev: import('./audioIntel.ts').DiarizationEvent) => void
		let d2Calls = 0
		let cleanupCalls = 0

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => ({
				id: 'fake-stream',
				modelName: 'fake-stream',
				capabilities: DEFAULT_TEST_CAPABILITIES,
				async createStreamSession(opts) {
					if (opts.track === 'remote') emitRemote = opts.onEvent
					return { pushPcm() {}, commit() {}, async close() {} }
				},
			}),
			getLiveBatchSttProvider: () => ({
				id: 'larky-mai',
				modelName: 'MAI-Transcribe-2.5',
				async transcribeBuffer(opts) {
					const durMs = Math.round(
						((opts.audioBuffer.length - 44) / 2 / TIMELINE_SAMPLE_RATE) * 1000,
					)
					if (d2Calls === 0) {
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 0,
									durationMs: 9000,
									text: 'I remember when I like first set up OpenClaw at home.',
									words: [
										{ text: 'I', offsetMs: 0, durationMs: 300 },
										{ text: 'remember', offsetMs: 350, durationMs: 700 },
										{ text: 'when', offsetMs: 1100, durationMs: 500 },
										{ text: 'I', offsetMs: 1700, durationMs: 250 },
										{ text: 'like', offsetMs: 2000, durationMs: 400 },
										{ text: 'first', offsetMs: 2500, durationMs: 600 },
										{ text: 'set', offsetMs: 3200, durationMs: 500 },
										{ text: 'up', offsetMs: 3800, durationMs: 400 },
										{ text: 'OpenClaw', offsetMs: 4300, durationMs: 1200 },
										{ text: 'at', offsetMs: 5600, durationMs: 400 },
										{ text: 'home.', offsetMs: 6100, durationMs: 1800 },
									],
								},
								{
									speaker: 2,
									offsetMs: 11_000,
									durationMs: Math.max(4000, durMs - 11_500),
									text: 'This episode is brought to you by',
									words: [
										{ text: 'This', offsetMs: 11_000, durationMs: 600 },
										{ text: 'episode', offsetMs: 11_700, durationMs: 900 },
										{ text: 'is', offsetMs: 12_700, durationMs: 400 },
										{ text: 'brought', offsetMs: 13_200, durationMs: 700 },
										{ text: 'to', offsetMs: 14_000, durationMs: 400 },
										{ text: 'you', offsetMs: 14_500, durationMs: 500 },
										{ text: 'by', offsetMs: 15_100, durationMs: 600 },
									],
								},
							],
						}
					}
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 2,
								offsetMs: 1600,
								durationMs: 4000,
								text: 'Exa, the web search engine built for AI.',
								words: [
									{ text: 'Exa,', offsetMs: 1600, durationMs: 700 },
									{ text: 'the', offsetMs: 2400, durationMs: 300 },
									{ text: 'web', offsetMs: 2800, durationMs: 500 },
									{ text: 'search', offsetMs: 3400, durationMs: 600 },
									{ text: 'engine', offsetMs: 4100, durationMs: 700 },
									{ text: 'built', offsetMs: 4900, durationMs: 400 },
									{ text: 'for', offsetMs: 5400, durationMs: 300 },
									{ text: 'AI.', offsetMs: 5800, durationMs: 600 },
								],
							},
						],
					}
				},
			}),
			getDecision2Client: () => ({
				model: 'gemini-decision-2',
				async evaluateWindow(input) {
					d2Calls += 1
					if (d2Calls === 1) {
						return {
							sameSpeakerAsPrev: null,
							mergePrev: null,
							hasSpeakerSwitch: 0.96,
							tailComplete: 0.08, // Mid-sentence open tail ("brought to you by")
							disfluencyScore: 1.8,
							homophoneErr: 0.05,
							isNoiseOnly: 0.01,
							boundaries: [
								{
									afterSentenceIdx: 0,
									choice: 'spk',
									probabilities: { stay: 0.02, para: 0.02, spk: 0.96 },
								},
							],
							latencyMs: 120,
							inputTokens: 1300,
							inputBytes: 64_000,
							model: 'gemini-decision-2',
						}
					}
					assert.equal(input.prevTurnOpen, true)
					return {
						sameSpeakerAsPrev: 0.95,
						mergePrev: 0.96,
						hasSpeakerSwitch: 0.02,
						tailComplete: 0.98,
						disfluencyScore: 0.3,
						homophoneErr: 0.03,
						isNoiseOnly: 0.01,
						boundaries: [],
						latencyMs: 90,
						inputTokens: 820,
						inputBytes: 32_000,
						model: 'gemini-decision-2',
					}
				},
			}),
			getLiteralCleanupClient: () => ({
				model: 'group/fast',
				async cleanTurns(opts) {
					cleanupCalls += 1
					return {
						items: opts.items.map((it) => ({
							id: it.id,
							text: it.text.replace(' when I like first ', ' when I first '),
							changed: it.text.includes(' like '),
						})),
						latencyMs: 80,
						inputTokens: 120,
						outputTokens: 30,
						model: 'group/fast',
					}
				},
			}),
			getDiarizationClient: async ({ onEvent }) => {
				emitDiar = onEvent
				return {
					pushPcm() {},
					isOpen: () => true,
					async flush() {},
					async reset() {},
					async close() {},
				}
			},
			getLlmProvider: () => makeFakeLlm(),
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})

		try {
			const mtg = vault.createMeeting({ title: 'Decision 2 M-to-N Test', mode: 'remote' })
			await orch.startMeeting(mtg.id)

			// 1. Top stage speaker alignment: first diarization null -> 远端-1 must refresh interim, and generic '远端' must NOT overwrite it!
			for (let i = 0; i < 4; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitRemote({
				type: 'hypothesis',
				track: 'remote',
				speakerLabel: '远端',
				text: 'I remember when I like',
				startMs: 0,
				endMs: 4000,
			})
			emitDiar({
				type: 'batch',
				seq: 1,
				lo: 0,
				hi: 4 * TIMELINE_SAMPLE_RATE,
				activity: [[0, 4 * TIMELINE_SAMPLE_RATE, 'r1']],
				assignments: [['r1', '远端-1']],
			})
			// Subsequent streaming hypothesis carrying generic '远端' MUST keep '远端-1'!
			emitRemote({
				type: 'hypothesis',
				track: 'remote',
				speakerLabel: '远端',
				text: 'I remember when I like first set up OpenClaw',
				startMs: 0,
				endMs: 4500,
			})
			const latestInterim = [...events].reverse().find((e) => e.type === 'transcript_interim')
			assert.ok(latestInterim && latestInterim.type === 'transcript_interim')
			assert.equal(latestInterim.turn.speaker, '远端-1')

			// 2. Admit 3 fragmented Take 0 drafts across 21s, then 1 trailing 7s draft
			for (let i = 4; i < 10; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitDiar({
				type: 'batch',
				seq: 2,
				lo: 4 * TIMELINE_SAMPLE_RATE,
				hi: 10 * TIMELINE_SAMPLE_RATE,
				activity: [[4 * TIMELINE_SAMPLE_RATE, 10 * TIMELINE_SAMPLE_RATE, 'r1']],
				assignments: [['r1', '远端-1']],
			})
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'draft one raw text.',
				startMs: 0,
				endMs: 10_000,
			})
			orch.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.5 * TIMELINE_SAMPLE_RATE)))
			await new Promise((r) => setTimeout(r, 25))
			for (let i = 0; i < 5; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitDiar({
				type: 'batch',
				seq: 3,
				lo: Math.round(10.5 * TIMELINE_SAMPLE_RATE),
				hi: Math.round(15.5 * TIMELINE_SAMPLE_RATE),
				activity: [
					[Math.round(10.5 * TIMELINE_SAMPLE_RATE), Math.round(15.5 * TIMELINE_SAMPLE_RATE), 'r2'],
				],
				assignments: [['r2', '远端-2']],
			})
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'draft two raw text.',
				startMs: 10_500,
				endMs: 15_500,
			})
			orch.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.5 * TIMELINE_SAMPLE_RATE)))
			await new Promise((r) => setTimeout(r, 25))
			for (let i = 0; i < 6; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitDiar({
				type: 'batch',
				seq: 4,
				lo: 16 * TIMELINE_SAMPLE_RATE,
				hi: 22 * TIMELINE_SAMPLE_RATE,
				activity: [[16 * TIMELINE_SAMPLE_RATE, 22 * TIMELINE_SAMPLE_RATE, 'r2']],
				assignments: [['r2', '远端-2']],
			})
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'draft three raw text.',
				startMs: 16_000,
				endMs: 22_000,
			})
			orch.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.5 * TIMELINE_SAMPLE_RATE)))
			await new Promise((r) => setTimeout(r, 120))

			// Window 2: 6s continuation finishing the open tail -> endMeeting drains cleanly
			for (let i = 0; i < 6; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'draft four tail.',
				startMs: 21_500,
				endMs: 27_500,
			})

			const ended = await orch.endMeeting(mtg.id)
			assert.equal(d2Calls, 2)
			assert.equal(cleanupCalls, 1) // Only closed high-disfluency Turn 1 triggered group/fast!
			assert.equal(ended.turns.length, 2, '4 raw Take 0 drafts must converge to 2 complete turns')
			assert.equal(ended.turns[0]!.speaker, '远端-1')
			assert.equal(ended.turns[0]!.text, 'I remember when I first set up OpenClaw at home.')
			assert.equal(ended.turns[1]!.speaker, '远端-2')
			assert.equal(
				ended.turns[1]!.text,
				'This episode is brought to you by Exa, the web search engine built for AI.',
			)

			// Verify calibrating WS event fired and SQL === composeTimeline() === Sync v3!
			assert.ok(
				events.some((e) => e.type === 'transcript_calibration_state' && e.status === 'calibrating'),
			)
			const tl = vault.loadMeetingTimeline(mtg.id)
			const composed = composeTimeline(tl.blocks, tl.clips)
			assert.deepEqual(
				ended.turns.map((t) => ({ id: t.id, text: t.text, speaker: t.speaker })),
				composed.map((t) => ({ id: t.id, text: t.text, speaker: t.speaker })),
			)
			const bundle = vault.exportMeetingBundle(mtg.id)
			assert.ok(bundle)
			assert.doesNotThrow(() => normalizeIncomingBundleToV3(bundle))

			// Verify speaker override works directly on multi-turn take.asr and persists across reproject!
			orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				currentSpeaker: '远端-2',
				targetSpeaker: 'Claire Vo',
				scope: 'all_matching',
			})
			const afterOverride = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(afterOverride[1]?.speaker, 'Claire Vo')
			const recomposed = composeTimeline(
				vault.loadMeetingTimeline(mtg.id).blocks,
				vault.loadMeetingTimeline(mtg.id).clips,
			)
			assert.equal(recomposed[1]?.speaker, 'Claire Vo')
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('preserves cloud_allowed across restart gap, calibrates Region 1 with Decision 2 telemetry, and defers translation until post-calibration', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-resume-gap-tr-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		const translationInputs: string[] = []
		let batchCalls = 0
		let d2Calls = 0
		let emitRemote: (ev: SttTranscriptEvent) => void = () => {}

		const sttProvider: SttProvider = {
			id: 'mock-streaming',
			modelName: 'mock-streaming',
			capabilities: DEFAULT_TEST_CAPABILITIES,
			async createStreamSession(opts) {
				if (opts.track === 'remote') emitRemote = opts.onEvent
				return {
					pushPcm() {},
					commit() {},
					async close() {},
				}
			},
		}

		const batchProvider: LiveBatchProvider = {
			id: 'larky-mai',
			modelName: 'MAI-Transcribe-2.5',
			async transcribeBuffer() {
				batchCalls += 1
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [
						{
							speaker: 1,
							offsetMs: 0,
							durationMs: 4000,
							text: `Calibrated region sentence ${batchCalls}.`,
							words: [
								{ text: 'Calibrated', offsetMs: 0, durationMs: 800 },
								{ text: 'region', offsetMs: 900, durationMs: 800 },
								{ text: 'sentence', offsetMs: 1800, durationMs: 800 },
								{ text: `${batchCalls}.`, offsetMs: 2700, durationMs: 700 },
							],
						},
					],
				}
			},
		}

		const makeOrch = () =>
			new MeetingOrchestrator({
				vault,
				getSttProvider: () => sttProvider,
				getLiveBatchSttProvider: () => batchProvider,
				getAudioDestinationPolicy: () => 'cloud_allowed',
				getDecision2Client: () => ({
					model: 'gemini-decision-2',
					async evaluateWindow() {
						d2Calls += 1
						return {
							sameSpeakerAsPrev: null,
							mergePrev: null,
							hasSpeakerSwitch: 0.02,
							tailComplete: 0.98,
							disfluencyScore: 0.2,
							homophoneErr: 0.02,
							isNoiseOnly: 0.01,
							boundaries: [],
							latencyMs: 95,
							inputTokens: 900,
							inputBytes: 32_000,
							model: 'gemini-decision-2',
						}
					},
				}),
				getLlmProvider: () => makeFakeLlm(),
				getTranslationLlmProvider: () => ({
					id: 'mock-tr-llm',
					modelName: 'group/coding',
					async generateText({ userPrompt }) {
						translationInputs.push(userPrompt)
						return `译:${userPrompt.trim()}`
					},
					async generateWithTools() {
						return { text: '', toolCalls: [] }
					},
				}),
				onEvent: (ev) => events.push(ev),
				periodicIntervalMs: 600_000,
				idleAutoEndMs: 600_000,
			})

		const orch1 = makeOrch()
		const orch2 = makeOrch()
		try {
			const mtg = vault.createMeeting({
				title: 'Resume Gap + Post-Calibration Translation',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'zh', scope: 'all' },
			})
			await orch1.startMeeting(mtg.id)

			// Region 0: emit 22s across 3 Take 0 drafts so live B1 calibration + Decision 2 run under cloud_allowed
			for (const chunk of [
				{ dur: 8, text: 'raw draft zero part one.' },
				{ dur: 7, text: 'raw draft zero part two.' },
				{ dur: 7, text: 'raw draft zero part three.' },
			]) {
				for (let i = 0; i < chunk.dur; i++) {
					orch1.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
				}
				emitRemote({
					type: 'delta',
					track: 'remote',
					speakerLabel: '远端-1',
					text: chunk.text,
					startMs: 0,
					endMs: chunk.dur * 1000,
				})
				orch1.ingestPcmFrame(
					mtg.id,
					'remote',
					createSilence(Math.round(0.6 * TIMELINE_SAMPLE_RATE)),
				)
				await new Promise((r) => setTimeout(r, 30))
			}
			await new Promise((r) => setTimeout(r, 120))
			await orch1.pauseMeeting(mtg.id)
			await orch1.closeAll()
			assert.equal(batchCalls, 1)
			assert.equal(d2Calls, 1)
			assert.equal(vault.hasMeetingLocalOnlyPolicy(mtg.id), false)
			// Translation MUST only have received the calibrated text, NEVER the raw Take 0 drafts!
			assert.equal(
				translationInputs.some((p) => p.includes('raw draft zero')),
				false,
			)
			assert.equal(
				translationInputs.some((p) => p.includes('Calibrated region sentence 1.')),
				true,
			)

			// Simulate crash/restart trailing unjournaled 5s tail in remote.wav before resuming Region 1
			const wavPath = vault.audioPath(mtg.dirName, 'remote')
			const origWav = readFileSync(wavPath)
			const extraPcm = Buffer.from(createTone(5 * TIMELINE_SAMPLE_RATE).buffer)
			const patchedWav = Buffer.concat([origWav, extraPcm])
			patchedWav.writeUInt32LE(patchedWav.length - 8, 4)
			patchedWav.writeUInt32LE(patchedWav.length - 44, 40)
			writeFileSync(wavPath, patchedWav)

			// Resume in Region 1 with a fresh orchestrator instance
			await orch2.resumeMeeting(mtg.id)
			assert.equal(
				vault.hasMeetingLocalOnlyPolicy(mtg.id),
				false,
				'trailing gap on an existing cloud_allowed meeting MUST inherit cloud_allowed',
			)

			// Push first Take 0 draft in Region 1 and toggle translation mid-flight before B1 calibration fires
			for (let i = 0; i < 8; i++) {
				orch2.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端-1',
				text: 'raw draft region one part one.',
				startMs: 30_000,
				endMs: 38_000,
			})
			orch2.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.6 * TIMELINE_SAMPLE_RATE)))
			await new Promise((r) => setTimeout(r, 30))
			// User toggles translation off/on while Take 0 draft is pending calibration
			orch2.setTranslation(mtg.id, { enabled: false })
			orch2.setTranslation(mtg.id, { enabled: true, targetLang: 'zh', scope: 'all' })
			await new Promise((r) => setTimeout(r, 30))
			assert.equal(
				translationInputs.some((p) => p.includes('raw draft region one')),
				false,
				'setTranslation MUST skip turns still awaiting B1 calibration',
			)

			// Push 2 more drafts in Region 1 so live B1 calibration + Decision 2 fire while still live!
			for (const chunk of [
				{ dur: 7, text: 'raw draft region one part two.' },
				{ dur: 7, text: 'raw draft region one part three.' },
			]) {
				for (let i = 0; i < chunk.dur; i++) {
					orch2.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
				}
				emitRemote({
					type: 'delta',
					track: 'remote',
					speakerLabel: '远端-1',
					text: chunk.text,
					startMs: 38_000,
					endMs: 45_000,
				})
				orch2.ingestPcmFrame(
					mtg.id,
					'remote',
					createSilence(Math.round(0.6 * TIMELINE_SAMPLE_RATE)),
				)
				await new Promise((r) => setTimeout(r, 30))
			}
			await new Promise((r) => setTimeout(r, 150))

			assert.equal(
				batchCalls,
				2,
				'Region 1 live B1 calibration MUST NOT be skipped_fenced after gap',
			)
			assert.equal(d2Calls, 2)
			assert.equal(
				translationInputs.some((p) => p.includes('raw draft region one')),
				false,
			)
			assert.equal(
				translationInputs.some((p) => p.includes('Calibrated region sentence 2.')),
				true,
			)
			const liveTurns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(
				liveTurns.some((t) => t.text === 'Calibrated region sentence 2.'),
				true,
			)
			await orch2.endMeeting(mtg.id)

			// Verify dedicated Decision 2 telemetry (running -> ok) was emitted for the API sequence monitor
			const d2Events = events.filter(
				(e): e is Extract<LiveWsEvent, { type: 'telemetry_event' }> =>
					e.type === 'telemetry_event' && e.entry.kind === 'decision',
			)
			assert.ok(d2Events.some((e) => e.entry.status === 'running'))
			assert.ok(d2Events.some((e) => e.entry.status === 'ok'))
		} finally {
			await orch1.closeAll()
			await orch2.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('translates fenced/skipped Take 0 drafts via onCalibrationSkipped and retries transient translation failures', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-fenced-tr-retry-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let emitRemote: (ev: SttTranscriptEvent) => void = () => {}
		let translationAttempts = 0

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => ({
				id: 'mock-streaming',
				modelName: 'mock-streaming',
				capabilities: DEFAULT_TEST_CAPABILITIES,
				async createStreamSession(opts) {
					if (opts.track === 'remote') emitRemote = opts.onEvent
					return { pushPcm() {}, commit() {}, async close() {} }
				},
			}),
			getLiveBatchSttProvider: () => ({
				id: 'larky-mai',
				modelName: 'MAI-Transcribe-2.5',
				async transcribeBuffer() {
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 1,
								offsetMs: 0,
								durationMs: 4000,
								text: 'Unfenced batch sentence.',
								words: [
									{ text: 'Unfenced', offsetMs: 0, durationMs: 1000 },
									{ text: 'batch', offsetMs: 1100, durationMs: 1000 },
									{ text: 'sentence.', offsetMs: 2200, durationMs: 1200 },
								],
							},
						],
					}
				},
			}),
			getAudioDestinationPolicy: () => 'cloud_allowed',
			getLlmProvider: () => makeFakeLlm(),
			getTranslationLlmProvider: () => ({
				id: 'flaky-tr-llm',
				modelName: 'group/coding',
				async generateText({ userPrompt }) {
					translationAttempts += 1
					if (translationAttempts === 1) {
						throw new Error('transient 429 rate limit')
					}
					return `译:${userPrompt.trim()}`
				},
				async generateWithTools() {
					return { text: '', toolCalls: [] }
				},
			}),
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})

		try {
			const mtg = vault.createMeeting({
				title: 'Fenced Draft Translation + Retry',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'zh', scope: 'auto' },
			})
			await orch.startMeeting(mtg.id)

			// 1. Admit Take 0 draft #1, then immediately override its speaker -> writes cut.user fence!
			for (let i = 0; i < 8; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端-2',
				text: 'Fenced turn must still be translated.',
				startMs: 0,
				endMs: 8000,
			})
			orch.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.6 * TIMELINE_SAMPLE_RATE)))
			await new Promise((r) => setTimeout(r, 30))

			const firstDraft = vault.getMeeting(mtg.id)?.turns[0]
			assert.ok(firstDraft)
			orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				turnId: firstDraft.id,
				currentSpeaker: firstDraft.speaker,
				targetSpeaker: '远端-1 (Sam)',
				scope: 'single_turn',
			})

			// 2. Push 2 more drafts to hit 20s B1 calibration trigger -> draft #1 is skipped_fenced!
			for (const text of ['Second draft segment here.', 'Third draft segment here.']) {
				for (let i = 0; i < 7; i++) {
					orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
				}
				emitRemote({
					type: 'delta',
					track: 'remote',
					speakerLabel: '远端-2',
					text,
					startMs: 8000,
					endMs: 15_000,
				})
				orch.ingestPcmFrame(mtg.id, 'remote', createSilence(Math.round(0.6 * TIMELINE_SAMPLE_RATE)))
				await new Promise((r) => setTimeout(r, 30))
			}

			// Wait for B1 calibration + 1.2s automatic retry on first transient translation error
			await new Promise((r) => setTimeout(r, 1500))

			const turnsAfter = vault.getMeeting(mtg.id)?.turns ?? []
			const fencedTurn = turnsAfter.find((t) => t.id === firstDraft.id)
			assert.ok(fencedTurn, 'fenced draft must remain intact')
			assert.equal(fencedTurn.speaker, '远端-1 (Sam)')
			assert.equal(
				fencedTurn.translation,
				'译:Fenced turn must still be translated.',
				'skipped_fenced draft MUST still transition to translation and recover after transient error',
			)
			assert.ok(
				events.some(
					(e) =>
						e.type === 'transcript_calibration_state' &&
						e.status === 'translating' &&
						e.turnIds.includes(firstDraft.id),
				),
				'fenced turn must emit translating state before green check',
			)
			assert.ok(
				events.some(
					(e) =>
						e.type === 'transcript_committed' &&
						e.turn.id === firstDraft.id &&
						e.turn.calibrationStatus === 'calibrated' &&
						Boolean(e.turn.translation),
				),
				'completed translation must emit calibrated green check',
			)
			await orch.endMeeting(mtg.id)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('classifies steady mic room noise (~0.009 RMS) as silence so CloudSync authorizes mic audio and echo-suppressed drafts never stick pending', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-ambient-silence-'))
		const vault = new WorkspaceVault(dir)
		let batchCalls = 0
		let emitMic: (ev: SttTranscriptEvent) => void = () => {}
		const stt: SttProvider = {
			id: 'mock-mai',
			modelName: 'mai-mock',
			capabilities: DEFAULT_TEST_CAPABILITIES,
			createStreamSession: async (cfg) => {
				if (cfg.track === 'mic') emitMic = cfg.onEvent
				return {
					pushPcm: () => {},
					commit: () => {},
					close: async () => {},
				}
			},
			transcribeFile: async () => [],
		}
		const batchProvider: LiveBatchProvider = {
			id: 'mock-mai',
			modelName: 'mai-mock',
			transcribeBuffer: async () => {
				batchCalls += 1
				return {
					provider: 'mock-mai',
					model: 'mai-mock',
					phrases: [],
					timingMode: 'exact_word',
				}
			},
		}
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => stt,
			getBatchSttProvider: () => batchProvider,
			getLlmProvider: () => makeFakeLlm(),
			getAudioDestinationPolicy: () => 'cloud_allowed',
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({ title: 'Ambient Noise Floor Gate', mode: 'dual' })
			await orch.startMeeting(mtg.id)

			// 1. Push 20s of steady room noise (amp ~400 -> rms ~0.0086) plus one isolated click
			let written = 0
			for (let sec = 0; sec < 20; sec++) {
				for (let f = 0; f < 10; f++) {
					const frame = createTone(1600, sec === 7 && f === 0 ? 1100 : 400)
					written += frame.length
					orch.ingestPcmFrame(mtg.id, 'mic', frame)
				}
			}
			await new Promise((r) => setTimeout(r, 80))

			// 2. Push a remote turn and then an exact echo on mic so isEchoBlock suppresses it
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-remote-src',
				at: '00:00:21',
				track: 'remote',
				speaker: '远端-1',
				text: 'hello echo line repeated from speaker output cleanly',
				startMs: 20_000,
				endMs: 24_000,
				final: true,
			})
			const echoFrame = createTone(TIMELINE_SAMPLE_RATE * 4, 8000)
			written += echoFrame.length
			orch.ingestPcmFrame(mtg.id, 'mic', echoFrame)
			emitMic({
				type: 'delta',
				track: 'mic',
				speakerLabel: '我',
				text: 'hello echo line repeated from speaker output cleanly.',
				startMs: 20_000,
				endMs: 24_000,
			})
			await new Promise((r) => setTimeout(r, 120))

			await orch.endMeeting(mtg.id)
			await new Promise((r) => setTimeout(r, 120))

			const journal = vault.getCaptureJournalState(mtg.id)
			assert.equal(batchCalls, 0, 'steady room noise must settle locally without cloud ASR calls')
			assert.equal(
				journal.hasUnresolved,
				false,
				'steady room noise must not create unresolved gaps',
			)
			assert.equal(
				journal.hasPendingCalibration,
				false,
				'echo-suppressed Take 0 window must not remain pending calibration',
			)
			assert.equal(
				vault.isCloudAudioAllowedForMeeting(mtg.id, { track: 'mic', wavSamples: written }),
				true,
				'CloudSync must authorize mic audio once ambient noise settles cleanly as silence',
			)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('inserts recovered gaps chronologically with NLE parity and blocks appendToPrev across interleaved opposite-track turns', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-chrono-order-'))
		const vault = new WorkspaceVault(dir)
		try {
			const mtg = vault.createMeeting({ title: 'Chrono & Interleave Guard', mode: 'dual' })
			// 1. Commit early mic turn at 10s, interleaved remote reply at 13s, then later mic turn at 15s + late remote at 100s
			const pubMic1 = vault.publishLiveBatchWindow(mtg.id, {
				track: 'mic',
				region: 0,
				loSample: 10 * TIMELINE_SAMPLE_RATE,
				hiSample: 12 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-m1',
				settledToSample: 12 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'realtime_take0',
				calibrationStatus: 'pending',
				plans: [
					{
						track: 'mic',
						region: 0,
						pcm: [10 * TIMELINE_SAMPLE_RATE, 12 * TIMELINE_SAMPLE_RATE],
						pieces: ['我先说', '半句'],
						est: [
							[10 * TIMELINE_SAMPLE_RATE, 11 * TIMELINE_SAMPLE_RATE],
							[11 * TIMELINE_SAMPLE_RATE, 12 * TIMELINE_SAMPLE_RATE],
						],
						relativeStarts: [{ at: 0, voice: null, confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})
			// Calibrate mic1 into take.asr so it becomes a candidate prevTurn
			const calMic1 = vault.applyAuthoritativeBatchWindow(mtg.id, {
				track: 'mic',
				draftRows: pubMic1.admittedRows.map((r) => ({
					turnId: r.turnId,
					blockSeq: r.blockSeq,
					base: r.base,
				})),
				windowPcm: [10 * TIMELINE_SAMPLE_RATE, 12 * TIMELINE_SAMPLE_RATE],
				newSegments: [
					{
						pieces: ['我先说', '半句'],
						times: [
							[10 * TIMELINE_SAMPLE_RATE, 11 * TIMELINE_SAMPLE_RATE],
							[11 * TIMELINE_SAMPLE_RATE, 12 * TIMELINE_SAMPLE_RATE],
						],
						loSample: 10 * TIMELINE_SAMPLE_RATE,
						hiSample: 12 * TIMELINE_SAMPLE_RATE,
						voice: null,
					},
				],
			})
			const mic1Turn = calMic1.updatedTurns[0]!
			assert.ok(mic1Turn)

			vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 13 * TIMELINE_SAMPLE_RATE,
				hiSample: 14 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-r1',
				settledToSample: 14 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'batch',
				calibrationStatus: 'done',
				plans: [
					{
						track: 'remote',
						region: 0,
						pcm: [13 * TIMELINE_SAMPLE_RATE, 14 * TIMELINE_SAMPLE_RATE],
						pieces: ['对方插话回复。'],
						est: [[13 * TIMELINE_SAMPLE_RATE, 14 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})

			const pubMic2 = vault.publishLiveBatchWindow(mtg.id, {
				track: 'mic',
				region: 0,
				loSample: 15 * TIMELINE_SAMPLE_RATE,
				hiSample: 17 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-m2',
				settledToSample: 17 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'realtime_take0',
				calibrationStatus: 'pending',
				plans: [
					{
						track: 'mic',
						region: 0,
						pcm: [15 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE],
						pieces: ['我后面', '说的话。'],
						est: [
							[15 * TIMELINE_SAMPLE_RATE, 16 * TIMELINE_SAMPLE_RATE],
							[16 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE],
						],
						relativeStarts: [{ at: 0, voice: null, confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})

			assert.equal(
				vault.hasInterleavedOtherTrackTurn(
					mtg.id,
					'mic',
					mic1Turn.id,
					pubMic2.admittedRows[0]!.turnId,
				),
				true,
			)

			// Even if caller passes appendToPrev targeting mic1Turn, vault MUST keep mic2 AFTER remote reply!
			vault.applyAuthoritativeBatchWindow(mtg.id, {
				track: 'mic',
				draftRows: pubMic2.admittedRows.map((r) => ({
					turnId: r.turnId,
					blockSeq: r.blockSeq,
					base: r.base,
				})),
				windowPcm: [15 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE],
				appendToPrev: {
					turnId: mic1Turn.id,
					clipKey: calMic1.lastTurnInfo!.clipKey,
					expectedText: mic1Turn.text,
					pieces: ['我后面', '说的话。'],
					times: [
						[15 * TIMELINE_SAMPLE_RATE, 16 * TIMELINE_SAMPLE_RATE],
						[16 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE],
					],
					hiSample: 17 * TIMELINE_SAMPLE_RATE,
					endMs: 17_000,
					voice: null,
				},
				newSegments: [],
			})

			// 2. Now backfill an early gap at 5s (before 10s!) via insertChronologically=true
			vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 5 * TIMELINE_SAMPLE_RATE,
				hiSample: 7 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-rec-5s',
				settledToSample: 7 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'batch',
				calibrationStatus: 'done',
				insertChronologically: true,
				plans: [
					{
						track: 'remote',
						region: 0,
						pcm: [5 * TIMELINE_SAMPLE_RATE, 7 * TIMELINE_SAMPLE_RATE],
						pieces: ['补录开场白。'],
						est: [[5 * TIMELINE_SAMPLE_RATE, 7 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})

			const sqlTurns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.deepEqual(
				sqlTurns.map((t) => t.text),
				['补录开场白。', '我先说半句', '对方插话回复。', '我后面说的话。'],
			)
			const tl = vault.loadMeetingTimeline(mtg.id)
			const composed = composeTimeline(tl.blocks, tl.clips)
			assert.deepEqual(
				composed.map((t) => t.text),
				sqlTurns.map((t) => t.text),
				'SQL turns and NLE composeTimeline must remain identical after chronological backfill',
			)
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('does not propagate force=true across B1 calibration batches after idle settle', async () => {
		const { IncrementalWavWriter } = await import('./wavWriter.ts')
		const dir = mkdtempSync(join(tmpdir(), 'roso-b1-force-chain-'))
		const vault = new WorkspaceVault(dir)
		let batchCalls = 0
		let releaseFirstBatch: () => void = () => {}
		const firstBatchStarted = new Promise<void>((resolve) => {
			releaseFirstBatch = resolve
		})
		let finishFirstBatch: () => void = () => {}
		const waitFirstBatch = new Promise<void>((resolve) => {
			finishFirstBatch = resolve
		})
		let markSecondBatchStarted: () => void = () => {}
		const secondBatchStarted = new Promise<void>((resolve) => {
			markSecondBatchStarted = resolve
		})
		try {
			const mtg = vault.createMeeting({ title: 'B1 Force Chain Guard', mode: 'remote' })
			const wavPath = vault.audioPath(mtg.dirName, 'remote')
			const writer = new IncrementalWavWriter(wavPath, TIMELINE_SAMPLE_RATE, 1)
			const fakeClock = new FakeClock(1_700_000_000_000)
			const coord = createDirectPipelineRig({
				meetingId: mtg.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				clock: fakeClock,
				getWavWriter: (tr) => (tr === 'remote' ? writer : null),
				getBatchProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer() {
						batchCalls += 1
						if (batchCalls === 1) {
							releaseFirstBatch()
							await waitFirstBatch
						} else if (batchCalls === 2) {
							markSecondBatchStarted()
						}
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 0,
									durationMs: 3500,
									text: `批次${batchCalls}内容。`,
									words: [{ text: `批次${batchCalls}内容。`, offsetMs: 0, durationMs: 3500 }],
								},
							],
						}
					},
				}),
			})

			// Admit a 5s Take 0 draft and trigger idle-settle timer (6.5s) -> starts batch 1 with force=true
			const pcm1 = createTone(5 * TIMELINE_SAMPLE_RATE)
			writer.appendPcm16(pcm1)
			coord.pushAuthorizedPcm('remote', pcm1, pcm1.length)
			coord.pushStreamDelta(
				'remote',
				'第一段较长的测试句子用于触发立即落盘然后由闲置计时器精校。',
				1,
			)
			await coord.pipelineBus.waitForIdle()
			await fakeClock.advanceBy(6_500)
			await firstBatchStarted

			// While batch 1 is in flight, admit a fresh 4s draft (< 20s pack threshold!)
			const pcm2 = createTone(4 * TIMELINE_SAMPLE_RATE)
			writer.appendPcm16(pcm2)
			coord.pushAuthorizedPcm('remote', pcm2, pcm1.length + pcm2.length)
			coord.pushStreamDelta(
				'remote',
				'第二段短句在第一批精校期间到达，不应该被连锁 force 立刻发送。',
				1,
			)
			await coord.pipelineBus.waitForIdle()

			// Complete batch 1: batch 2 MUST NOT fire immediately (force=true must not propagate!)
			finishFirstBatch()
			await fakeClock.drainMicrotasks()
			assert.equal(batchCalls, 1)

			// Only after the new debounce timer elapses (6.5s) does batch 2 fire
			await fakeClock.advanceBy(6_500)
			await secondBatchStarted
			assert.equal(batchCalls, 2)
			coord.dispose()
			writer.close()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('calibrates pending Take 0 draft with distinct refined text even after a trailing silence window settles first', async () => {
		const { IncrementalWavWriter } = await import('./wavWriter.ts')
		const dir = mkdtempSync(join(tmpdir(), 'roso-b1-silence-frontier-'))
		const vault = new WorkspaceVault(dir)
		let batchCalls = 0
		try {
			const mtg = vault.createMeeting({ title: 'B1 Silence Frontier Guard', mode: 'dual' })
			const wavPath = vault.audioPath(mtg.dirName, 'mic')
			const writer = new IncrementalWavWriter(wavPath, TIMELINE_SAMPLE_RATE, 1)
			const coord = createDirectPipelineRig({
				meetingId: mtg.id,
				vault,
				mode: 'dual',
				destinationPolicy: 'cloud_allowed',
				getWavWriter: (tr) => (tr === 'mic' ? writer : null),
				getBatchProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer({ audioBuffer }) {
						batchCalls += 1
						const totalMs = Math.max(
							1000,
							Math.floor(((audioBuffer.byteLength - 44) / 2 / TIMELINE_SAMPLE_RATE) * 1000),
						)
						const label = batchCalls === 1 ? '精校后的六秒权威逐字稿。' : '这个方案可以的。可以的。'
						const startOff = batchCalls === 1 ? 200 : Math.min(4200, Math.max(0, totalMs - 3500))
						const dur = Math.max(1200, Math.min(3500, totalMs - startOff - 2100))
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: startOff,
									durationMs: dur,
									text: label,
									words: [{ text: label, offsetMs: startOff, durationMs: dur }],
								},
							],
						}
					},
				}),
				resolveSpeaker: () => '我',
			})

			// 1. Admit [0, 6s) Take 0 draft on mic
			const pcmSpeech = createTone(6 * TIMELINE_SAMPLE_RATE, 7000)
			writer.appendPcm16(pcmSpeech)
			coord.pushAuthorizedPcm('mic', pcmSpeech, 6 * TIMELINE_SAMPLE_RATE)
			coord.pushStreamDelta('mic', '初版六秒草稿准备等待后台精校落盘。', 1)
			await coord.pipelineBus.waitForIdle()
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 1)

			// 2. Push [6s, 20s) steady room silence on dual-mic -> settles as `silence` BEFORE B1 calibrates [0, 6s)!
			for (let sec = 0; sec < 14; sec++) {
				const quiet = createTone(TIMELINE_SAMPLE_RATE, 100)
				writer.appendPcm16(quiet)
				coord.pushAuthorizedPcm('mic', quiet, (7 + sec) * TIMELINE_SAMPLE_RATE)
			}
			await coord.pipelineBus.waitForIdle()
			const midJournal = vault.getCaptureJournalState(mtg.id)
			assert.ok(
				midJournal.settledThrough.mic >= 18 * TIMELINE_SAMPLE_RATE,
				'trailing silence window must actually settle in journal before B1 runs',
			)
			assert.equal(
				midJournal.hasPendingCalibration,
				true,
				'[0, 6s) Take 0 draft must still be pending calibration when trailing silence settles',
			)

			// 3. Preserve repeated short confirmation ("可以的。") after a sentence containing "可以的" mid-sentence
			const pcmConfirm1 = createTone(6 * TIMELINE_SAMPLE_RATE, 6000)
			writer.appendPcm16(pcmConfirm1)
			coord.pushAuthorizedPcm('mic', pcmConfirm1, 26 * TIMELINE_SAMPLE_RATE)
			coord.pushStreamDelta('mic', '这个方案可以的，明天按计划上线。', 1)
			await coord.pipelineBus.waitForIdle()

			const pcmConfirm2 = createTone(4 * TIMELINE_SAMPLE_RATE, 6000)
			writer.appendPcm16(pcmConfirm2)
			coord.pushAuthorizedPcm('mic', pcmConfirm2, 30 * TIMELINE_SAMPLE_RATE)
			coord.pushStreamDelta('mic', '可以的。', 1)

			await coord.drainSeal()
			assert.equal(
				vault.getMeeting(mtg.id)?.turns.length,
				3,
				'repeated short confirmation "可以的。" must be admitted as its own Take 0 turn and not dropped by seam dedup',
			)

			await coord.drainCalibrationAll()

			assert.equal(
				batchCalls,
				2,
				'B1 must calibrate [0, 6s) and [20s, 28s) across the silence boundary',
			)
			const finalTurns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.ok(
				finalTurns.some((t) => t.text.includes('精校后的六秒权威逐字稿')),
				'Take 0 draft followed by silence MUST be calibrated with distinct refined text, never deleted',
			)
			assert.equal(
				vault.getCaptureJournalState(mtg.id).hasPendingCalibration,
				false,
				'capture journal calibration_status must converge to done',
			)

			coord.dispose()
			writer.close()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('executes local kiwy-batch-stt while gating Decision 2 main window <= settledThrough and stripping unauthorized prevTailAudioWav', async () => {
		const { IncrementalWavWriter } = await import('./wavWriter.ts')
		const dir = mkdtempSync(join(tmpdir(), 'roso-kiwy-d2-egress-'))
		const vault = new WorkspaceVault(dir)
		let kiwyCallsLocalMeeting = 0
		let d2CallsLocalMeeting = 0
		try {
			// Part A: Meeting with local_only anchor -> kiwy-batch-stt MUST run (1 call), Decision 2 MUST send 0 bytes!
			const mtgLocal = vault.createMeeting({ title: 'Kiwy Local + D2 Block', mode: 'remote' })
			const wavLocal = vault.audioPath(mtgLocal.dirName, 'remote')
			const writerLocal = new IncrementalWavWriter(wavLocal, TIMELINE_SAMPLE_RATE, 1)
			vault.publishLiveBatchWindow(mtgLocal.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 3 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-loc-0',
				settledToSample: 3 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'local_only',
				owner: 'batch',
				calibrationStatus: 'done',
				plans: [
					{
						track: 'remote',
						region: 0,
						pcm: [0, 3 * TIMELINE_SAMPLE_RATE],
						pieces: ['保密前文。'],
						est: [[0, 3 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})
			writerLocal.appendPcm16(createTone(3 * TIMELINE_SAMPLE_RATE))
			const coordLocal = createDirectPipelineRig({
				meetingId: mtgLocal.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				initialSamples: { mic: 0, remote: 3 * TIMELINE_SAMPLE_RATE },
				getWavWriter: (tr) => (tr === 'remote' ? writerLocal : null),
				getBatchProvider: () => ({
					id: 'kiwy-batch-stt',
					modelName: 'stt/default',
					endpointUrl: 'http://127.0.0.1:37070/v1',
					async transcribeBuffer() {
						kiwyCallsLocalMeeting += 1
						return {
							provider: 'kiwy-batch-stt',
							model: 'stt/default',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 3000,
									durationMs: 5000,
									text: '本地Kiwy精校成功。',
									words: [{ text: '本地Kiwy精校成功。', offsetMs: 3000, durationMs: 5000 }],
								},
							],
						}
					},
				}),
				getDecision2Client: () =>
					({
						model: 'gemini-decision-2',
						async evaluateWindow() {
							d2CallsLocalMeeting += 1
							throw new Error('Decision 2 must not be called when meeting has local_only anchor')
						},
					}) as never,
			})
			const pcmLocal2 = createTone(6 * TIMELINE_SAMPLE_RATE, 7000)
			writerLocal.appendPcm16(pcmLocal2)
			coordLocal.pushAuthorizedPcm('remote', pcmLocal2, 9 * TIMELINE_SAMPLE_RATE)
			coordLocal.pushStreamDelta('remote', '本地待精校草稿文本足够触发落盘。', 1)
			await coordLocal.drainCalibrationAll()
			assert.equal(kiwyCallsLocalMeeting, 1, 'recognized kiwy-batch-stt must execute locally')
			assert.equal(d2CallsLocalMeeting, 0, 'Decision 2 must be blocked by local_only anchor')
			coordLocal.dispose()
			writerLocal.close()

			// Part B: Pure cloud_allowed meeting where [0, 2s) is an unresolved gap (unauthorized for prevTail!),
			// [2s, 3.2s) is calibrated prevTurn, [3.2s, 8.2s) is current Take 0, and [8.2s, 12.2s) is UNSETTLED audio on disk!
			const mtgCloud = vault.createMeeting({ title: 'D2 Main Allowed Prev Denied', mode: 'remote' })
			const wavCloud = vault.audioPath(mtgCloud.dirName, 'remote')
			const writerCloud = new IncrementalWavWriter(wavCloud, TIMELINE_SAMPLE_RATE, 1)
			vault.recordCaptureJournalOutcome(mtgCloud.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 2 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-unres-prev',
				outcome: 'unresolved',
				settledToSample: 2 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
			})
			writerCloud.appendPcm16(createTone(2 * TIMELINE_SAMPLE_RATE))

			const d2CloudSeen: Array<{ curBytes: number; prevTail: Buffer | null | undefined }> = []
			const coordCloud = createDirectPipelineRig({
				meetingId: mtgCloud.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				initialSamples: { mic: 0, remote: 2 * TIMELINE_SAMPLE_RATE },
				getWavWriter: (tr) => (tr === 'remote' ? writerCloud : null),
				getBatchProvider: () => ({
					id: 'kiwy-batch-stt',
					modelName: 'stt/default',
					endpointUrl: 'http://127.0.0.1:37070/v1',
					async transcribeBuffer({ audioBuffer }) {
						const totalMs = Math.max(
							1000,
							Math.floor(((audioBuffer.byteLength - 44) / 2 / TIMELINE_SAMPLE_RATE) * 1000),
						)
						const startOff = totalMs > 5000 ? 4200 : 100
						const dur = Math.min(3200, Math.max(800, totalMs - startOff - 200))
						return {
							provider: 'kiwy-batch-stt',
							model: 'stt/default',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: startOff,
									durationMs: dur,
									text: '当前窗口有效句子。',
									words: [{ text: '当前窗口有效句子。', offsetMs: startOff, durationMs: dur }],
								},
							],
						}
					},
				}),
				getDecision2Client: () =>
					({
						model: 'gemini-decision-2',
						async evaluateWindow(req: {
							currentAudioWav: Buffer
							prevTailAudioWav?: Buffer | null
						}) {
							d2CloudSeen.push({
								curBytes: req.currentAudioWav.byteLength,
								prevTail: req.prevTailAudioWav,
							})
							return {
								model: 'gemini-decision-2',
								mergePrev: null,
								sameSpeakerAsPrev: null,
								noiseOnlyScore: 0,
								disfluencyScore: 0,
								boundaries: [],
								inputTokens: 12,
								inputBytes: req.currentAudioWav.byteLength,
								latencyMs: 5,
							}
						},
					}) as never,
			})

			// Batch 1 on [2s, 3.2s) via barrier flush, then batch 2 on [3.2s, 8.2s)
			const pcmPrev = createTone(Math.round(1.2 * TIMELINE_SAMPLE_RATE), 7000)
			writerCloud.appendPcm16(pcmPrev)
			coordCloud.pushAuthorizedPcm('remote', pcmPrev, Math.round(3.2 * TIMELINE_SAMPLE_RATE))
			coordCloud.pushStreamDelta('remote', '短前文建立连接锚点。', 1)
			coordCloud.trackAdmission.flushReadyTailForBarrier(
				mtgCloud.id,
				'remote',
				Math.round(3.2 * TIMELINE_SAMPLE_RATE),
			)
			await coordCloud.pipelineBus.waitForIdle()
			await coordCloud.drainCalibrationAll()

			d2CloudSeen.length = 0
			// Batch 2: admit [3.2s, 8.2s) Take 0 (settledThrough = 8.2s), PLUS write 4s of UNSETTLED PCM [8.2s, 12.2s)
			const pcmMain = createTone(5 * TIMELINE_SAMPLE_RATE, 7000)
			writerCloud.appendPcm16(pcmMain)
			coordCloud.pushAuthorizedPcm('remote', pcmMain, Math.round(8.2 * TIMELINE_SAMPLE_RATE))
			coordCloud.pushStreamDelta('remote', '第二窗口主句用于触发Decision2并校验右边界裁剪。', 1)
			await coordCloud.pipelineBus.waitForIdle()

			const pcmUnsettled = createTone(4 * TIMELINE_SAMPLE_RATE, 7000)
			writerCloud.appendPcm16(pcmUnsettled)
			coordCloud.pushAuthorizedPcm('remote', pcmUnsettled, Math.round(12.2 * TIMELINE_SAMPLE_RATE))

			await coordCloud.drainCalibrationAll()
			assert.equal(
				d2CloudSeen.length,
				1,
				'Decision 2 must run on positively authorized main window',
			)
			assert.equal(
				d2CloudSeen[0]!.prevTail,
				null,
				'prevTailAudioWav overlapping unresolved [0, 2s) MUST be stripped to null',
			)
			assert.ok(
				d2CloudSeen[0]!.curBytes <= 44 + Math.ceil(6.25 * TIMELINE_SAMPLE_RATE) * 2,
				`Decision 2 main slice (${d2CloudSeen[0]!.curBytes}B) must clamp <= settledThrough and never include unsettled audio`,
			)

			coordCloud.dispose()
			writerCloud.close()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('preserves and calibrates trailing draft C when middle draft B is user-fenced mid-flight during [A, B, C] calibration', async () => {
		const { IncrementalWavWriter } = await import('./wavWriter.ts')
		const dir = mkdtempSync(join(tmpdir(), 'roso-abc-mid-fence-'))
		const vault = new WorkspaceVault(dir)
		let batchCall = 0
		let notifyInFlight!: () => void
		const inFlightP = new Promise<void>((r) => {
			notifyInFlight = r
		})
		let releaseBatch1!: () => void
		const gateBatch1P = new Promise<void>((r) => {
			releaseBatch1 = r
		})
		try {
			const mtg = vault.createMeeting({ title: 'ABC Mid-Flight Fence', mode: 'remote' })
			const wavPath = vault.audioPath(mtg.dirName, 'remote')
			const writer = new IncrementalWavWriter(wavPath, TIMELINE_SAMPLE_RATE, 1)
			const coord = createDirectPipelineRig({
				meetingId: mtg.id,
				vault,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				getWavWriter: (tr) => (tr === 'remote' ? writer : null),
				getBatchProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer() {
						batchCall += 1
						if (batchCall === 1) {
							notifyInFlight()
							await gateBatch1P
							return {
								provider: 'larky-mai',
								model: 'MAI-Transcribe-2.5',
								timingMode: 'exact_word',
								phrases: [
									{
										speaker: 1,
										offsetMs: 200,
										durationMs: 4800,
										text: '精校A段完成。',
										words: [{ text: '精校A段完成。', offsetMs: 200, durationMs: 4800 }],
									},
									{
										speaker: 1,
										offsetMs: 7200,
										durationMs: 5800,
										text: '被围栏的B段。',
										words: [{ text: '被围栏的B段。', offsetMs: 7200, durationMs: 5800 }],
									},
									{
										speaker: 1,
										offsetMs: 14_500,
										durationMs: 5500,
										text: '第一批看到的C段。',
										words: [{ text: '第一批看到的C段。', offsetMs: 14_500, durationMs: 5500 }],
									},
								],
							}
						}
						return {
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							timingMode: 'exact_word',
							phrases: [
								{
									speaker: 1,
									offsetMs: 2500,
									durationMs: 5500,
									text: '精校C段成功保留。',
									words: [{ text: '精校C段成功保留。', offsetMs: 2500, durationMs: 5500 }],
								},
							],
						}
					},
				}),
			})

			// Admit A [0, 7s), B [7s, 14s), C [14s, 21s) (>= 20s triggers B1 immediately!)
			const push7sDraft = async (endSec: number, text: string) => {
				const pcm = createTone(7 * TIMELINE_SAMPLE_RATE, 7000)
				writer.appendPcm16(pcm)
				coord.pushAuthorizedPcm('remote', pcm, endSec * TIMELINE_SAMPLE_RATE)
				coord.pushStreamDelta('remote', text, 1)
				await coord.pipelineBus.waitForIdle()
			}
			await push7sDraft(7, '草稿A段原始流式文本达到落盘长度。')
			await push7sDraft(14, '草稿B段原始流式文本将在飞行中被改说话人。')
			const turnsBeforeC = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(turnsBeforeC.length, 2)
			const turnBId = turnsBeforeC[1]!.id

			await push7sDraft(21, '草稿C段原始流式文本绝不能被越界水位误删。')
			await inFlightP

			// User edits B's speaker while [A, B, C] calibration request 1 is in flight!
			vault.updateTurnSpeakersBatch(mtg.id, [{ id: turnBId, speaker: 'Qiongfang Zhang' }], {
				source: 'user',
			})
			releaseBatch1()
			await coord.drainCalibrationAll()

			assert.equal(batchCall, 2, 'C must be calibrated in a second batch after B is fenced')
			const finalTurns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(finalTurns.length, 3, 'all 3 segments A, B, C must survive')
			assert.match(finalTurns[0]!.text, /精校A段完成/)
			assert.equal(finalTurns[1]!.speaker, 'Qiongfang Zhang')
			assert.match(finalTurns[1]!.text, /草稿B段原始流式文本/)
			assert.match(finalTurns[2]!.text, /精校C段成功保留/)

			coord.dispose()
			writer.close()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('maintains SQL, NLE composeTimeline, and Sync v3 equivalence when interleaved M-to-N calibration is followed by even earlier and middle late gap insertions', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-interleave-syncv3-'))
		const vault = new WorkspaceVault(dir)
		try {
			const mtg = vault.createMeeting({ title: 'Interleaved M-to-N & Sync v3', mode: 'dual' })

			// 1. Create interleaved drafts: mic(2s..6s), remote(8s..11s), mic(13s..17s)
			const m1 = vault.publishLiveBatchWindow(mtg.id, {
				track: 'mic',
				region: 0,
				loSample: 2 * TIMELINE_SAMPLE_RATE,
				hiSample: 6 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-im1',
				settledToSample: 6 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'realtime_take0',
				calibrationStatus: 'pending',
				plans: [
					{
						track: 'mic',
						region: 0,
						pcm: [2 * TIMELINE_SAMPLE_RATE, 6 * TIMELINE_SAMPLE_RATE],
						pieces: ['草稿一。'],
						est: [[2 * TIMELINE_SAMPLE_RATE, 6 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: null, confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})
			vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 8 * TIMELINE_SAMPLE_RATE,
				hiSample: 11 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-ir1',
				settledToSample: 11 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'batch',
				calibrationStatus: 'done',
				plans: [
					{
						track: 'remote',
						region: 0,
						pcm: [8 * TIMELINE_SAMPLE_RATE, 11 * TIMELINE_SAMPLE_RATE],
						pieces: ['远端八秒插话。'],
						est: [[8 * TIMELINE_SAMPLE_RATE, 11 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})
			const m2 = vault.publishLiveBatchWindow(mtg.id, {
				track: 'mic',
				region: 0,
				loSample: 13 * TIMELINE_SAMPLE_RATE,
				hiSample: 17 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-im2',
				settledToSample: 17 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'realtime_take0',
				calibrationStatus: 'pending',
				plans: [
					{
						track: 'mic',
						region: 0,
						pcm: [13 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE],
						pieces: ['草稿二。'],
						est: [[13 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: null, confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})

			// 2. Replace [m1, m2] across interleaved remote(8s..11s) with THREE refined mic turns:
			//    TWO before remote (2s and 4s -> initially fractional pubSeq < 2) and ONE after remote (14s)!
			vault.applyAuthoritativeBatchWindow(mtg.id, {
				track: 'mic',
				draftRows: [...m1.admittedRows, ...m2.admittedRows].map((r) => ({
					turnId: r.turnId,
					blockSeq: r.blockSeq,
					base: r.base,
				})),
				windowPcm: [2 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE],
				newSegments: [
					{
						pieces: ['精校二秒。'],
						times: [[2 * TIMELINE_SAMPLE_RATE, 3.5 * TIMELINE_SAMPLE_RATE]],
						loSample: 2 * TIMELINE_SAMPLE_RATE,
						hiSample: 3.5 * TIMELINE_SAMPLE_RATE,
						voice: null,
					},
					{
						pieces: ['精校四秒。'],
						times: [[4 * TIMELINE_SAMPLE_RATE, 5.5 * TIMELINE_SAMPLE_RATE]],
						loSample: 4 * TIMELINE_SAMPLE_RATE,
						hiSample: 5.5 * TIMELINE_SAMPLE_RATE,
						voice: null,
					},
					{
						pieces: ['精校十四秒。'],
						times: [[14 * TIMELINE_SAMPLE_RATE, 17 * TIMELINE_SAMPLE_RATE]],
						loSample: 14 * TIMELINE_SAMPLE_RATE,
						hiSample: 17 * TIMELINE_SAMPLE_RATE,
						voice: null,
					},
				],
			})

			// 3. NOW insert a late remote recovery window [0.5s, 7s) containing an EVEN EARLIER turn at 0.5s
			//    (before the 2s & 4s fractional-pubSeq turns!) AND a middle turn at 6s (between 4s and 8s)!
			vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: Math.round(0.5 * TIMELINE_SAMPLE_RATE),
				hiSample: 7 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-early-and-mid',
				settledToSample: 7 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'batch',
				calibrationStatus: 'done',
				insertChronologically: true,
				plans: [
					{
						track: 'remote',
						region: 0,
						pcm: [Math.round(0.5 * TIMELINE_SAMPLE_RATE), Math.round(1.5 * TIMELINE_SAMPLE_RATE)],
						pieces: ['补录零点五秒。'],
						est: [[Math.round(0.5 * TIMELINE_SAMPLE_RATE), Math.round(1.5 * TIMELINE_SAMPLE_RATE)]],
						relativeStarts: [{ at: 0, voice: '远端-2', confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
					{
						track: 'remote',
						region: 0,
						pcm: [6 * TIMELINE_SAMPLE_RATE, 7 * TIMELINE_SAMPLE_RATE],
						pieces: ['补录六秒。'],
						est: [[6 * TIMELINE_SAMPLE_RATE, 7 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: '远端-2', confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})

			const sqlTurns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.deepEqual(
				sqlTurns.map((t) => t.text),
				[
					'补录零点五秒。',
					'精校二秒。',
					'精校四秒。',
					'补录六秒。',
					'远端八秒插话。',
					'精校十四秒。',
				],
			)

			// Verify NLE composeTimeline AND Sync v3 export/import validation pass 100%!
			const tl = vault.loadMeetingTimeline(mtg.id)
			const composed = composeTimeline(tl.blocks, tl.clips)
			assert.deepEqual(
				composed.map((t) => t.id),
				sqlTurns.map((t) => t.id),
			)
			const exported = vault.exportMeetingBundle(mtg.id)
			assert.ok(exported)
			const dstDir = mkdtempSync(join(tmpdir(), 'roso-syncv3-import-'))
			const dstVault = new WorkspaceVault(dstDir)
			try {
				const imported = dstVault.applyRemoteMeetingBundle(exported!, 1, 'sha256-test')
				assert.deepEqual(
					imported.turns.map((t) => t.text),
					sqlTurns.map((t) => t.text),
				)
			} finally {
				dstVault.close()
				rmSync(dstDir, { recursive: true, force: true })
			}

			// 4. Verify 2 physical blocks -> 4 calibrated turns (all takes, anchorDiags === 0) -> normal Take 0 append!
			const mtg2 = vault.createMeeting({ title: 'All-Calibrated Then Normal Append', mode: 'dual' })
			const bMic = vault.publishLiveBatchWindow(mtg2.id, {
				track: 'mic',
				region: 0,
				loSample: 0,
				hiSample: 12 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-2b-m',
				settledToSample: 12 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'realtime_take0',
				calibrationStatus: 'pending',
				plans: [
					{
						track: 'mic',
						region: 0,
						pcm: [0, 12 * TIMELINE_SAMPLE_RATE],
						pieces: ['麦克风整块草稿。'],
						est: [[0, 12 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: null, confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})
			const bRem = vault.publishLiveBatchWindow(mtg2.id, {
				track: 'remote',
				region: 0,
				loSample: 5 * TIMELINE_SAMPLE_RATE,
				hiSample: 8 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-2b-r',
				settledToSample: 8 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'realtime_take0',
				calibrationStatus: 'pending',
				plans: [
					{
						track: 'remote',
						region: 0,
						pcm: [5 * TIMELINE_SAMPLE_RATE, 8 * TIMELINE_SAMPLE_RATE],
						pieces: ['远端整块草稿。'],
						est: [[5 * TIMELINE_SAMPLE_RATE, 8 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})
			// Calibrate mic into 3 turns (1s, 4s, 10s) and remote into 1 turn (6s) -> 4 calibrated turns on 2 physical blocks!
			vault.applyAuthoritativeBatchWindow(mtg2.id, {
				track: 'mic',
				draftRows: bMic.admittedRows.map((r) => ({
					turnId: r.turnId,
					blockSeq: r.blockSeq,
					base: r.base,
				})),
				windowPcm: [0, 12 * TIMELINE_SAMPLE_RATE],
				newSegments: [
					{
						pieces: ['麦克风一秒。'],
						times: [[1 * TIMELINE_SAMPLE_RATE, 2 * TIMELINE_SAMPLE_RATE]],
						loSample: 1 * TIMELINE_SAMPLE_RATE,
						hiSample: 2 * TIMELINE_SAMPLE_RATE,
						voice: null,
					},
					{
						pieces: ['麦克风四秒。'],
						times: [[4 * TIMELINE_SAMPLE_RATE, 5 * TIMELINE_SAMPLE_RATE]],
						loSample: 4 * TIMELINE_SAMPLE_RATE,
						hiSample: 5 * TIMELINE_SAMPLE_RATE,
						voice: null,
					},
					{
						pieces: ['麦克风十秒。'],
						times: [[10 * TIMELINE_SAMPLE_RATE, 12 * TIMELINE_SAMPLE_RATE]],
						loSample: 10 * TIMELINE_SAMPLE_RATE,
						hiSample: 12 * TIMELINE_SAMPLE_RATE,
						voice: null,
					},
				],
			})
			vault.applyAuthoritativeBatchWindow(mtg2.id, {
				track: 'remote',
				draftRows: bRem.admittedRows.map((r) => ({
					turnId: r.turnId,
					blockSeq: r.blockSeq,
					base: r.base,
				})),
				windowPcm: [5 * TIMELINE_SAMPLE_RATE, 8 * TIMELINE_SAMPLE_RATE],
				newSegments: [
					{
						pieces: ['远端六秒。'],
						times: [[6 * TIMELINE_SAMPLE_RATE, 8 * TIMELINE_SAMPLE_RATE]],
						loSample: 6 * TIMELINE_SAMPLE_RATE,
						hiSample: 8 * TIMELINE_SAMPLE_RATE,
						voice: '远端-1',
					},
				],
			})
			// Now append a normal later Take 0 turn at 15s (physical block seq = 3)!
			vault.publishLiveBatchWindow(mtg2.id, {
				track: 'mic',
				region: 0,
				loSample: 15 * TIMELINE_SAMPLE_RATE,
				hiSample: 18 * TIMELINE_SAMPLE_RATE,
				windowHash: 'h-2b-append3',
				settledToSample: 18 * TIMELINE_SAMPLE_RATE,
				destinationPolicy: 'cloud_allowed',
				owner: 'realtime_take0',
				calibrationStatus: 'pending',
				plans: [
					{
						track: 'mic',
						region: 0,
						pcm: [15 * TIMELINE_SAMPLE_RATE, 18 * TIMELINE_SAMPLE_RATE],
						pieces: ['后续普通追加十五秒。'],
						est: [[15 * TIMELINE_SAMPLE_RATE, 18 * TIMELINE_SAMPLE_RATE]],
						relativeStarts: [{ at: 0, voice: null, confidence: 0.9, flags: [] }],
						overlap: false,
						forcedCut: false,
					},
				],
			})
			const sqlTurns2 = vault.getMeeting(mtg2.id)?.turns ?? []
			const tl2 = vault.loadMeetingTimeline(mtg2.id)
			const composed2 = composeTimeline(tl2.blocks, tl2.clips)
			assert.deepEqual(
				sqlTurns2.map((t) => t.text),
				['麦克风一秒。', '麦克风四秒。', '远端六秒。', '麦克风十秒。', '后续普通追加十五秒。'],
			)
			assert.deepEqual(
				composed2.map((t) => t.id),
				sqlTurns2.map((t) => t.id),
			)
			const exported2 = vault.exportMeetingBundle(mtg2.id)
			assert.ok(exported2)
			const dstDir2 = mkdtempSync(join(tmpdir(), 'roso-syncv3-append-'))
			const dstVault2 = new WorkspaceVault(dstDir2)
			try {
				const imported2 = dstVault2.applyRemoteMeetingBundle(exported2!, 1, 'sha256-append')
				assert.deepEqual(
					imported2.turns.map((t) => t.text),
					sqlTurns2.map((t) => t.text),
				)
			} finally {
				dstVault2.close()
				rmSync(dstDir2, { recursive: true, force: true })
			}
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
