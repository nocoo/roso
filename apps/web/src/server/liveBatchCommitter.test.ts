import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { OpenPlatformConflictError } from '../shared/contextSections.ts'
import type { LiveWsEvent } from '../shared/types.ts'
import { ROOM_MIC_UNKNOWN_SPEAKER } from './compute/batchWindowPlanner.ts'
import {
	computeCaptureWindowHash,
	FallbackStreamBuffer,
	type LiveBatchProvider,
	LiveStageBuffer,
	TrackWatermarkBuffer,
} from './liveBatchCommitter.ts'
import { MeetingOrchestrator } from './orchestrator.ts'
import {
	BatchSttError,
	type LlmProvider,
	type SttProvider,
	type SttTranscriptEvent,
} from './providers.ts'
import { composeTimeline, TIMELINE_SAMPLE_RATE } from './timeline.ts'
import { normalizeIncomingBundleToV3, WorkspaceVault } from './vault.ts'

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

	it('bounds FallbackStreamBuffer capacity and marks overflowed when old chunks are shed', () => {
		const fb = new FallbackStreamBuffer()
		for (let i = 0; i < 45; i++) {
			fb.push(`Chunk number ${i} with enough characters to fill.`, i * 16_000, 1)
		}
		assert.equal(fb.hasOverflowed(), true)
		assert.ok(fb.peekRange(0, 1_000_000).length <= 40)
		fb.discardThrough(1_000_000)
		assert.equal(fb.hasOverflowed(), false)
	})
})

describe('TrackWatermarkBuffer S2+ triggers, muted spans, dual-mic gate & Kiwy D-coverage', () => {
	it('enforces priority order, muted span isolation, dual-mic hysteresis, and honest Kiwy forward gaps', () => {
		const buf = new TrackWatermarkBuffer({ track: 'remote', diarEnabled: true })

		// 1. Muted span [0, 16000) + authorized voiced [16000, 48000) + muted [48000, 64000)
		buf.pushMutedZeroPcm(16_000, 16_000)
		buf.pushAuthorizedPcm(createTone(32_000), 48_000, 'remote')
		buf.pushMutedZeroPcm(16_000, 64_000)

		// Inspecting [0, 64000) yields leading muted [0, 16000) FIRST, never bridging across muted gaps
		const seg0 = buf.inspectAuthorizedSegment(0, 64_000, 16_000)
		assert.deepEqual(seg0, { kind: 'muted', end: 16_000 })
		const seg1 = buf.inspectAuthorizedSegment(16_000, 64_000, 16_000)
		assert.deepEqual(seg1, { kind: 'authorized', sendLo: 16_000, segHi: 48_000 })
		const seg2 = buf.inspectAuthorizedSegment(48_000, 64_000, 16_000)
		assert.deepEqual(seg2, { kind: 'muted', end: 64_000 })

		// 2. Kiwy protocol: reject out-of-order seq, reject hi > writtenThrough, reject replay, preserve forward gap
		assert.equal(
			buf.pushDiarBatch({
				seq: 2,
				lo: 0,
				hi: 16_000,
				activity: [],
				assignments: [],
			}),
			false,
		)
		assert.equal(
			buf.pushDiarBatch({
				seq: 1,
				lo: 0,
				hi: 100_000,
				activity: [],
				assignments: [],
			}),
			false,
		)
		assert.equal(
			buf.pushDiarBatch({
				seq: 1,
				lo: 0,
				hi: 16_000,
				activity: [[0, 16_000, 'r0']],
				assignments: [['r0', '远端-1']],
			}),
			true,
		)
		// Forward gap [16000, 32000) -> covered [32000, 48000)
		assert.equal(
			buf.pushDiarBatch({
				seq: 2,
				lo: 32_000,
				hi: 48_000,
				activity: [[32_000, 48_000, 'r1']],
				assignments: [['r1', '远端-2']],
			}),
			true,
		)
		assert.equal(buf.isDiarCovered(0, 48_000), false)
		assert.equal(buf.isDiarCovered(32_000, 48_000), true)
		// Replay lo < diarLastHi rejected
		assert.equal(
			buf.pushDiarBatch({
				seq: 3,
				lo: 30_000,
				hi: 48_000,
				activity: [],
				assignments: [],
			}),
			false,
		)
		// Assignment-only lo === hi === diarLastHi accepted
		assert.equal(
			buf.pushDiarBatch({
				seq: 3,
				lo: 48_000,
				hi: 48_000,
				activity: [],
				assignments: [['r1', '远端-3']],
			}),
			true,
		)

		// 3. Backlog >= 48s preempts all triggers with <= 35s forced drain chunk
		const backlogBuf = new TrackWatermarkBuffer({ track: 'remote' })
		for (let i = 0; i < 50; i++) {
			backlogBuf.pushAuthorizedPcm(
				createTone(TIMELINE_SAMPLE_RATE),
				(i + 1) * TIMELINE_SAMPLE_RATE,
				'remote',
			)
		}
		const drainDec = backlogBuf.evaluateTrigger({ mode: 'remote' })
		assert.ok(drainDec)
		assert.equal(drainDec.reason, 'drain')
		assert.equal(drainDec.forceCut, true)
		assert.equal(drainDec.probeEnd - drainDec.loSample, 35 * TIMELINE_SAMPLE_RATE)

		// 4. Dual-mic burst gate uses unscaled normalized Int16 RMS + hysteresis
		const micBuf = new TrackWatermarkBuffer({ track: 'mic' })
		// Low noise floor (amp 80 -> RMS ~0.0017 < attack 0.015) stays idle
		micBuf.pushAuthorizedPcm(createTone(16_000, 80), 16_000, 'dual')
		assert.equal(micBuf.evaluateTrigger({ mode: 'dual' }), null)
		// Real speech (amp 4000 -> RMS ~0.086 > attack) followed by 0.8s silence fires dual_mic_burst
		micBuf.pushAuthorizedPcm(createTone(24_000, 4000), 40_000, 'dual')
		micBuf.pushAuthorizedPcm(createSilence(14_000), 54_000, 'dual')
		const burstDec = micBuf.evaluateTrigger({ mode: 'dual' })
		assert.ok(burstDec)
		assert.equal(burstDec.reason, 'dual_mic_burst')
	})
})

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
			const hashA = computeCaptureWindowHash({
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
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('reorders out-of-order dual-track Batch windows via TimelinePublisher barrier so SQL === composeTimeline() === Sync v3', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-barrier-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let releaseRemote!: () => void
		const remoteGate = new Promise<void>((r) => {
			releaseRemote = r
		})
		let remoteStarted!: () => void
		const remoteStartedP = new Promise<void>((r) => {
			remoteStarted = r
		})

		const fakeStreamStt: SttProvider = {
			id: 'fake-stream',
			modelName: 'fake-stream',
			capabilities: DEFAULT_TEST_CAPABILITIES,
			async createStreamSession() {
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
				// Remote (diar enabled) starts at t=0s and responds SLOWER than mic (diar disabled) starting at t=1s
				if (opts.enableDiarization) {
					remoteStarted()
					await remoteGate
					return {
						provider: 'larky-mai',
						timingMode: 'exact_word',
						model: 'MAI-Transcribe-2.5',
						phrases: [
							{
								speaker: 1,
								offsetMs: 0,
								durationMs: 2000,
								text: 'Remote asks first.',
								words: [
									{ text: 'Remote', offsetMs: 0, durationMs: 600 },
									{ text: 'asks', offsetMs: 600, durationMs: 600 },
									{ text: 'first.', offsetMs: 1200, durationMs: 800 },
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
							offsetMs: 0,
							durationMs: 1500,
							text: 'Mic answers second.',
							words: [
								{ text: 'Mic', offsetMs: 0, durationMs: 500 },
								{ text: 'answers', offsetMs: 500, durationMs: 500 },
								{ text: 'second.', offsetMs: 1000, durationMs: 500 },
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

			// Feed 35s voiced remote audio -> triggers max_cap on remote (loSample = 0)
			for (let i = 0; i < 35; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(TIMELINE_SAMPLE_RATE))
			}
			await remoteStartedP

			// Meanwhile mic starts after 1s silence + 2s burst + 0.8s silence -> finishes immediately while remote is still in flight!
			orch.ingestPcmFrame(mtg.id, 'mic', createSilence(TIMELINE_SAMPLE_RATE))
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(2 * TIMELINE_SAMPLE_RATE, 6000))
			orch.ingestPcmFrame(mtg.id, 'mic', createSilence(Math.round(0.9 * TIMELINE_SAMPLE_RATE)))
			await new Promise((r) => setTimeout(r, 40))

			// Because remote lo=0 is still in-flight, barrier MUST hold mic (lo=0? Wait: mic lo=0 -> tie-break remote < mic holds mic!)
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 0)

			// Release remote -> barrier publishes remote FIRST, then mic SECOND
			releaseRemote()
			await new Promise((r) => setTimeout(r, 80))

			const turns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(turns.length, 2)
			assert.equal(turns[0]?.track, 'remote')
			assert.equal(turns[0]?.text, 'Remote asks first.')
			assert.equal(turns[1]?.track, 'mic')
			assert.equal(turns[1]?.text, 'Mic answers second.')
			assert.ok(batchCallCount >= 2)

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

	it('routes degraded Batch errors through FallbackStreamBuffer with cooldown and zero duplicate words', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-p2-fallback-'))
		const vault = new WorkspaceVault(dir)
		let emitRemote!: (ev: SttTranscriptEvent) => void
		let batchAttempts = 0
		const fakeStream: SttProvider = {
			id: 'fake-stream',
			modelName: 'fake-stream',
			capabilities: DEFAULT_TEST_CAPABILITIES,
			async createStreamSession(opts) {
				if (opts.track === 'remote') emitRemote = opts.onEvent
				return { pushPcm() {}, commit() {}, async close() {} }
			},
		}
		const flakyBatch: LiveBatchProvider = {
			id: 'larky-mai',
			modelName: 'MAI-Transcribe-2.5',
			async transcribeBuffer() {
				batchAttempts += 1
				if (batchAttempts === 1) {
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 1,
								offsetMs: 0,
								durationMs: 2000,
								text: 'First clean batch sentence.',
								words: [
									{ text: 'First', offsetMs: 0, durationMs: 500 },
									{ text: 'clean', offsetMs: 500, durationMs: 500 },
									{ text: 'batch', offsetMs: 1000, durationMs: 500 },
									{ text: 'sentence.', offsetMs: 1500, durationMs: 500 },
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
			getLiveBatchSttProvider: () => flakyBatch,
			getLlmProvider: () => makeFakeLlm(),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({ title: 'Fallback Dedup', mode: 'remote' })
			await orch.startMeeting(mtg.id)
			// Window 1: clean Batch commit on pause
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(2 * TIMELINE_SAMPLE_RATE))
			await orch.pauseMeeting(mtg.id)
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 1)

			// Window 2: Batch throws 429 -> falls back to FallbackStreamBuffer cleanly
			await orch.resumeMeeting(mtg.id)
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(2 * TIMELINE_SAMPLE_RATE))
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Fallback stream carries on cleanly.',
				startMs: 2000,
				endMs: 4000,
			})
			await orch.pauseMeeting(mtg.id)
			const turns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(turns.length, 2)
			assert.match(turns[1]!.text, /Fallback stream carries on cleanly/)
			assert.equal(batchAttempts, 2)

			// Window 3 during 30s cooldown: skips Batch HTTP completely (batchAttempts stays 2!)
			await orch.resumeMeeting(mtg.id)
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(2 * TIMELINE_SAMPLE_RATE))
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'During cooldown no batch call.',
				startMs: 4000,
				endMs: 6000,
			})
			await orch.endMeeting(mtg.id)
			assert.equal(batchAttempts, 2)
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 3)
		} finally {
			await orch.closeAll()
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
})
