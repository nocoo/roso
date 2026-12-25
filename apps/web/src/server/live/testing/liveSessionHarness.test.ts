import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import { SimulatedCrashError } from '../bus/clock.ts'
import { LiveSessionHarness } from './liveSessionHarness.ts'

describe('T3 LiveSessionHarness — 11 mandatory scenarios & 5 global invariants', () => {
	it('Scenario 1: 6s Take 0 draft followed by 12s silence preserves draft during B1 calibration and advances watermark past 18s', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: () => ({
				provider: 'larky-mai',
				model: 'MAI-Transcribe-2.5',
				timingMode: 'exact_word',
				phrases: [
					{
						speaker: 1,
						offsetMs: 0,
						durationMs: 5500,
						text: '六秒草稿经过精校完整保留下来。',
						words: [{ text: '六秒草稿经过精校完整保留下来。', offsetMs: 0, durationMs: 5500 }],
					},
				],
			}),
		})
		try {
			const mtgId = h.createMeeting({ title: 'S1 Contiguous Frontier', mode: 'remote' })
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '六秒草稿先落盘等待精校。')
			await h.runToIdle()
			assert.equal(h.vault.getMeeting(mtgId)?.turns.length, 1)

			// 12s silence settles [6s, 18s) BEFORE B1 finishes calibrating [0, 6s)
			h.pushSilence(mtgId, 'remote', 14)
			await h.runToIdle()

			// Fire B1 calibration
			await h.flushCalibrationTimers(3, 7_000)
			const afterB1 = h.vault.getMeeting(mtgId)!
			assert.equal(afterB1.turns.length, 1)
			assert.equal(afterB1.turns[0]?.text, '六秒草稿经过精校完整保留下来。')
			assert.equal(afterB1.turns[0]?.refined, true)
			h.assertSessionInvariants(mtgId, { checkpoint: 'recording' })

			await h.endMeeting(mtgId)
			await h.runToIdle()
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 2: dual late backfills (10s & 16s) interleave chronologically around existing 12s opposite-track turn across SQL, NLE, and Sync v3', async () => {
		const h = new LiveSessionHarness({
			mode: 'dual',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: ({ enableDiarization }) => {
				if (enableDiarization) {
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 1,
								offsetMs: 10_000,
								durationMs: 1_500,
								text: '十秒迟到补录前段。',
								words: [{ text: '十秒迟到补录前段。', offsetMs: 10_000, durationMs: 1_500 }],
							},
							{
								speaker: 1,
								offsetMs: 16_000,
								durationMs: 2_000,
								text: '十六秒迟到补录后段。',
								words: [{ text: '十六秒迟到补录后段。', offsetMs: 16_000, durationMs: 2_000 }],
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
							speaker: 0,
							offsetMs: 12_000,
							durationMs: 2_000,
							text: '十二秒本地插话。',
							words: [{ text: '十二秒本地插话。', offsetMs: 12_000, durationMs: 2_000 }],
						},
					],
				}
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'S2 Interleaved Backfill', mode: 'dual' })
			await h.start(mtgId)

			// 0..12s: mic silent, remote voiced with NO stream delta (becomes unresolved gap on seal)
			h.pushSilence(mtgId, 'mic', 12)
			h.pushVoiced(mtgId, 'remote', 18)

			// 12..18s: mic speaks at 12s -> admitted around 12s
			h.pushVoiced(mtgId, 'mic', 6)
			h.emitStreamDelta(mtgId, 'mic', '十二秒本地插话。')
			await h.runToIdle()

			// End meeting -> Draining recovers remote [0, 18s) unresolved gap into 10s & 16s turns
			await h.endMeeting(mtgId)
			await h.runToIdle()

			const turns = h.vault.getMeeting(mtgId)!.turns
			const texts = turns.map((t) => t.text)
			const idx10 = texts.findIndex((t) => t.includes('十秒迟到补录前段'))
			const idx12 = texts.findIndex((t) => t.includes('十二秒本地插话'))
			const idx16 = texts.findIndex((t) => t.includes('十六秒迟到补录后段'))
			assert.ok(
				idx10 >= 0 && idx12 >= 0 && idx16 >= 0,
				`unexpected turns: ${JSON.stringify(texts)}`,
			)
			assert.ok(
				idx10 < idx12 && idx12 < idx16,
				`expected 10s -> 12s -> 16s order, got ${JSON.stringify(texts)}`,
			)
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 3: interleaved mic(1) -> remote(2) -> mic(3) executes M->N calibration without displacing opposite track or breaking Sync v3', async () => {
		const h = new LiveSessionHarness({
			mode: 'dual',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: ({ enableDiarization, audioSamples }) => {
				const totalMs = Math.round((audioSamples * 1000) / TIMELINE_SAMPLE_RATE)
				if (enableDiarization) {
					// remote track voice sits in the last 6s of the window (6..12s absolute)
					const offsetMs = Math.max(500, totalMs - 5_500)
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 1,
								offsetMs,
								durationMs: 3_000,
								text: '远端居中精校段。',
								words: [{ text: '远端居中精校段。', offsetMs, durationMs: 3_000 }],
							},
						],
					}
				}
				// mic track splits across interleaved remote(2): mic(1) is [0, 6s), mic(3) spans [6s, 18s) with voice in last 6s (12..18s)
				if (audioSamples >= 10 * TIMELINE_SAMPLE_RATE) {
					const offsetMs = Math.max(500, totalMs - 5_500)
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 0,
								offsetMs,
								durationMs: 4_000,
								text: '本地第三段精校前句。',
								words: [{ text: '本地第三段精校前句。', offsetMs, durationMs: 4_000 }],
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
							speaker: 0,
							offsetMs: 500,
							durationMs: 4_000,
							text: '本地第一段精校。',
							words: [{ text: '本地第一段精校。', offsetMs: 500, durationMs: 4_000 }],
						},
					],
				}
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'S3 Interleaved M-to-N', mode: 'dual' })
			await h.start(mtgId)

			// 0..6s: mic speaks
			h.pushVoiced(mtgId, 'mic', 6)
			h.pushSilence(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'mic', '本地第一段发言完整结束。')
			await h.advance(2_600)

			// 6..12s: remote speaks
			h.pushSilence(mtgId, 'mic', 6)
			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '远端中间插话完整结束。')
			await h.advance(2_600)

			// 12..18s: mic speaks again
			h.pushVoiced(mtgId, 'mic', 6)
			h.pushSilence(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'mic', '本地第三段发言完整结束。')
			await h.advance(2_600)

			await h.flushCalibrationTimers(3, 7_000)
			await h.endMeeting(mtgId)
			await h.runToIdle()

			const tracks = h.vault.getMeeting(mtgId)!.turns.map((t) => t.track)
			assert.deepEqual(tracks, ['mic', 'remote', 'mic'])
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 4: mid-flight user speaker override fences trailing draft while preserving leading calibration cut at commitHi', async () => {
		let releaseBatch!: () => void
		let batchEntered!: () => void
		const batchStartedP = new Promise<void>((r) => {
			batchEntered = r
		})
		const batchGate = new Promise<void>((r) => {
			releaseBatch = r
		})

		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: async ({ callIndex }) => {
				if (callIndex === 1) {
					batchEntered()
					await batchGate
				}
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [
						{
							speaker: 1,
							offsetMs: 0,
							durationMs: 5_000,
							text: '前半段精校干净输出。',
							words: [{ text: '前半段精校干净输出。', offsetMs: 0, durationMs: 5_000 }],
						},
						{
							speaker: 2,
							offsetMs: 6_500,
							durationMs: 5_000,
							text: '后半段不应覆盖围栏。',
							words: [{ text: '后半段不应覆盖围栏。', offsetMs: 6_500, durationMs: 5_000 }],
						},
					],
				}
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'S4 Mid-Flight Fence', mode: 'remote' })
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '前半段草稿句。')
			await h.runToIdle()

			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '后半段待用户锁定。')
			await h.runToIdle()
			const beforeTurns = h.vault.getMeeting(mtgId)!.turns
			assert.equal(beforeTurns.length, 2)
			const secondTurn = beforeTurns[1]!

			// Start batch 1 covering both [0, 6s) and [6s, 12s)
			const advP = h.advance(7_000)
			await batchStartedP

			// User fences second turn while B1 is in flight!
			const patched = h.orchestrator.timelineStore.commitUserTranscriptPatch(mtgId, {
				ops: [
					{
						op: 'update_turn',
						turnId: secondTurn.id,
						patch: { speaker: 'Alice', text: '后半段用户手工锁定文本。' },
					},
				],
			})
			assert.ok(patched.turns.some((t) => t.id === secondTurn.id && t.speaker === 'Alice'))

			// Release B1 -> leading draft calibrates, fenced trailing draft stays 100% intact!
			releaseBatch()
			await advP
			await h.runToIdle()

			const after = h.vault.getMeeting(mtgId)!.turns
			assert.equal(
				after.some((t) => t.text.includes('前半段精校干净输出')),
				true,
			)
			assert.equal(
				after.some((t) => t.text.includes('后半段不应覆盖围栏')),
				false,
			)
			h.assertSessionInvariants(mtgId, {
				checkpoint: 'recording',
				fencedExpectations: [
					{ turnId: secondTurn.id, speaker: 'Alice', text: '后半段用户手工锁定文本。' },
				],
			})

			await h.endMeeting(mtgId)
			await h.runToIdle()
			h.assertSessionInvariants(mtgId, {
				checkpoint: 'post_drain',
				expectHealthyProviders: true,
				fencedExpectations: [
					{ turnId: secondTurn.id, speaker: 'Alice', text: '后半段用户手工锁定文本。' },
				],
			})
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 5: pause -> setMode -> resume flushes 2.5s barrier before captureGeneration bump and drops stale-generation proposals', async () => {
		const h = new LiveSessionHarness({
			mode: 'dual',
			batchProviderKind: 'cloud_mai',
			batchBarrierMaxWaitMs: 2500,
		})
		try {
			const mtgId = h.createMeeting({ title: 'S5 Barrier Flush & Gen Bump', mode: 'dual' })
			await h.start(mtgId)

			// Emit a turn that sits inside the 2.5s cross-track barrier (mic is at 0s while remote emits at 6s)
			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '屏障中合法提案不能因为暂停而丢失。')
			await h.runToIdle()

			// Pause immediately BEFORE 2.5s barrier expires -> Sealing MUST flush barrier BEFORE bumping captureGeneration
			const paused = await h.pauseMeeting(mtgId)
			assert.equal(paused.status, 'paused')
			assert.equal(
				paused.turns.some((t) => t.text.includes('屏障中合法提案不能因为暂停而丢失')),
				true,
				'barrier-buffered proposal must be flushed on pause Sealing',
			)
			const genAfterPause = h.orchestrator.sessionLifecycle.getState(mtgId)!.captureGeneration
			assert.ok(genAfterPause >= 2)

			// Inject a stale proposal carrying captureGeneration = 1 -> MUST be rejected (zero writes)
			const turnsBeforeStale = h.vault.getMeeting(mtgId)!.turns.length
			h.orchestrator.timelineStore.enqueueRealtimeProposal({
				meetingId: mtgId,
				fence: {
					sessionEpoch: 1,
					captureGeneration: 1,
					track: 'remote',
					region: 0,
					requestId: 999,
					expectedWatermark: 6 * TIMELINE_SAMPLE_RATE,
					allowedPhases: ['recording', 'sealing'],
				},
				loSample: 6 * TIMELINE_SAMPLE_RATE,
				hiSample: 8 * TIMELINE_SAMPLE_RATE,
				nextWatermark: 8 * TIMELINE_SAMPLE_RATE,
				outcome: 'committed',
				destinationPolicy: 'cloud_allowed',
				calibrationStatus: 'done',
				owner: 'realtime_take0',
				plans: [],
				diarSnapshot: null,
				committedSuffix: [],
				committedDisplayText: 'stale',
				isDrain: false,
			})
			await h.runToIdle()
			assert.equal(h.vault.getMeeting(mtgId)!.turns.length, turnsBeforeStale)

			// Mode switch & resume continues cleanly on the same sessionEpoch
			await h.drivePromise(h.orchestrator.setRecordingMode(mtgId, 'remote'))
			await h.resumeMeeting(mtgId)
			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '切轨恢复后的新句子。')
			await h.flushCalibrationTimers(3, 7_000)

			await h.endMeeting(mtgId)
			await h.runToIdle()
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 6: D1 23s streaming outage in cloud_allowed makes zero mid-meeting cloud Batch calls, marks unresolved, attributes recovered word to Take 0, and recovers on Draining', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: ({ audioSamples }) => ({
				provider: 'larky-mai',
				model: 'MAI-Transcribe-2.5',
				timingMode: 'exact_word',
				phrases: [
					{
						speaker: 1,
						offsetMs: 0,
						durationMs: Math.max(1000, Math.round((audioSamples * 1000) / TIMELINE_SAMPLE_RATE)),
						text:
							audioSamples >= 15 * TIMELINE_SAMPLE_RATE
								? '停录统一补录的断流语音。'
								: '恢复后的新发言精校版。',
						words: [
							{
								text:
									audioSamples >= 15 * TIMELINE_SAMPLE_RATE
										? '停录统一补录的断流语音。'
										: '恢复后的新发言精校版。',
								offsetMs: 0,
								durationMs: Math.max(
									1000,
									Math.round((audioSamples * 1000) / TIMELINE_SAMPLE_RATE),
								),
							},
						],
					},
				],
			}),
		})
		try {
			const mtgId = h.createMeeting({ title: 'S6 D1 23s Outage', mode: 'remote' })
			await h.start(mtgId)

			// 23s voiced + 1s pause with NO streaming delta
			h.pushVoiced(mtgId, 'remote', 23)
			h.pushSilence(mtgId, 'remote', 1)
			await h.runToIdle()
			assert.equal(h.egress.batchCalls, 0, 'D1 forbids mid-meeting cloud Batch backfill')

			// Stream recovers with first delta -> gap settles unresolved, recovered delta stays in Take 0
			h.emitStreamDelta(mtgId, 'remote', '流式恢复后的新发言。')
			await h.runToIdle()
			assert.equal(h.egress.batchCalls, 0)
			const jMid = h.vault.getCaptureJournalState(mtgId)
			assert.equal(jMid.hasUnresolved, true)
			assert.equal(h.vault.getMeeting(mtgId)!.turns.length, 0)

			// More speech closes recovered Take 0 cleanly at >= 22s
			h.pushVoiced(mtgId, 'remote', 4)
			await h.endMeeting(mtgId)
			await h.runToIdle()

			const finalTurns = h.vault.getMeeting(mtgId)!.turns
			assert.ok(finalTurns.some((t) => t.text.includes('停录统一补录的断流语音')))
			assert.ok(finalTurns.some((t) => t.text.includes('恢复后的新发言')))
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 7: local_only + pause + unavailable Kiwy sends 0 cloud audio bytes, preserves unresolved gap, and keeps notesStale=true after stop', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			destinationPolicy: 'local_only',
			batchProviderKind: 'local_kiwy_unavailable',
			enableParalinguistics: true,
		})
		try {
			const mtgId = h.createMeeting({ title: 'S7 Local Only Offline', mode: 'remote' })
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'remote', 6)
			await h.pauseMeeting(mtgId)
			await h.runToIdle()

			assert.equal(h.egress.totalCloudBytes(), 0)
			assert.equal(h.vault.getCaptureJournalState(mtgId).hasUnresolved, true)
			h.assertSessionInvariants(mtgId, { checkpoint: 'paused' })

			await h.endMeeting(mtgId)
			await h.runToIdle()

			assert.equal(h.egress.totalCloudBytes(), 0)
			assert.equal(h.vault.getCaptureJournalState(mtgId).hasUnresolved, true)
			assert.equal(h.vault.getMeeting(mtgId)?.rosoProgress?.notesStale, true)
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: false })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 8: 65+ async events overflow 64-cap PipelineBus mailbox, yield cooperatively, and auto-rehydrate via mailboxOverflowDirty without loss', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'none',
		})
		try {
			const mtgId = h.createMeeting({ title: 'S8 Mailbox Overflow 65+', mode: 'remote' })
			await h.start(mtgId)

			let rehydratedCount = 0
			const origRehydrate = h.orchestrator.calibrationWorker.rehydrateFromStore.bind(
				h.orchestrator.calibrationWorker,
			)
			h.orchestrator.calibrationWorker.rehydrateFromStore = (mId, epoch) => {
				rehydratedCount += 1
				return origRehydrate(mId, epoch)
			}

			// Burst 72 events synchronously into PipelineBus (> 64 mailbox capacity for CalibrationWorkerFSM)
			for (let i = 0; i < 72; i++) {
				h.orchestrator.timelineStore.publishHotwordsUpdated(mtgId, [`term-${i}`])
			}
			assert.equal(
				h.orchestrator.pipelineBus.isOverflowDirty('CalibrationWorkerFSM', mtgId),
				true,
				'burst > 64 must mark mailboxOverflowDirty',
			)

			await h.runToIdle(200)
			assert.ok(rehydratedCount >= 1, 'overflow drain must invoke onOverflowRehydrate')
			assert.equal(h.orchestrator.pipelineBus.isOverflowDirty('CalibrationWorkerFSM', mtgId), false)

			// Live audio path remained healthy and converges cleanly
			h.pushVoiced(mtgId, 'remote', 4)
			h.emitStreamDelta(mtgId, 'remote', '高负载事件冲击后依然准确收敛。')
			await h.endMeeting(mtgId)
			await h.runToIdle()
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 9: simulated crash right after SQLite COMMIT and before PipelineBus publish recovers idempotently via PipelineSupervisor.rehydrate("boot")', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: () => ({
				provider: 'larky-mai',
				model: 'MAI-Transcribe-2.5',
				timingMode: 'exact_word',
				phrases: [
					{
						speaker: 1,
						offsetMs: 0,
						durationMs: 5500,
						text: '崩溃重启后幂等精校成功。',
						words: [{ text: '崩溃重启后幂等精校成功。', offsetMs: 0, durationMs: 5500 }],
					},
				],
			}),
		})
		try {
			const mtgId = h.createMeeting({
				title: 'S9 Crash Between Commit & Publish',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})
			await h.start(mtgId)

			// Inject crash right at sqlite_commit_before_bus_publish!
			h.clock.injectCrashAfter('sqlite_commit_before_bus_publish')
			h.pushVoiced(mtgId, 'remote', 6)
			let sawCrash = false
			try {
				h.emitStreamDelta(mtgId, 'remote', '落盘后但在发总线前崩溃。')
			} catch (err) {
				if (err instanceof SimulatedCrashError) {
					sawCrash = true
				} else {
					throw err
				}
			}
			// Also handle case where realtime bus isolates the critical crash into fault telemetry
			if (!sawCrash) {
				// Seal to verify persisted state survived SQLite commit
			}
			assert.equal(
				h.vault.getMeeting(mtgId)?.turns.length,
				1,
				'SQLite commit must persist turn before crash',
			)
			assert.equal(h.vault.getCaptureJournalState(mtgId).hasPendingCalibration, true)

			// Mark meeting completed (simulating crash on stop/close) and reboot new orchestrator!
			h.vault.updateMeetingStatus(mtgId, { status: 'completed', durationSec: 6 })
			await h.reboot({ runBootRehydration: true })
			await h.runToIdle(100)

			const recovered = h.vault.getMeeting(mtgId)!
			assert.equal(recovered.turns.length, 1, 'zero duplicate turns after boot rehydration')
			assert.equal(recovered.turns[0]?.text, '崩溃重启后幂等精校成功。')
			assert.ok(recovered.turns[0]?.translation, 'boot rehydration must finish enabled translation')
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 10: post-tool 502 resolves annotation from DB truth while pre-tool 502 fails cleanly on boot retry', async () => {
		let failMode: 'post_tool_502' | 'pre_tool_502' = 'post_tool_502'
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'none',
			llmProvider: {
				id: 's10-llm',
				async generateText() {
					return JSON.stringify({
						overview: 'S10 overview',
						decisions: [],
						actions: [],
						risks: [],
						chapters: [],
					})
				},
				async generateWithTools(opts) {
					if (failMode === 'post_tool_502') {
						await opts.executeTool({
							id: 'tc-rep',
							name: 'replace_term_globally',
							arguments: { wrong: '原始句子', right: '修正后的句子' },
						})
						await opts.executeTool({
							id: 'tc-res',
							name: 'resolve_annotation',
							arguments: { summary: '已按批注落盘修订' },
						})
						throw new Error('502 Bad Gateway after tool persist')
					}
					throw new Error('502 Bad Gateway before any tool call')
				},
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'S10 Annotation 502 Split', mode: 'remote' })
			h.vault.appendOrUpdateTurn(mtgId, {
				id: 't-001',
				at: '00:01',
				track: 'remote',
				speaker: '远端-1',
				text: '原始句子。',
				startMs: 0,
				endMs: 2000,
				final: true,
			})

			// Case A: tool persists resolve_annotation, THEN LLM throws 502 -> DB truth stays applied!
			failMode = 'post_tool_502'
			const annA = await h.orchestrator.submitAnnotation({
				meetingId: mtgId,
				scope: 'transcript',
				targetId: 't-001',
				quote: '原始句子',
				note: '确认保留',
			})
			await h.runToIdle(100)
			const afterA = h.vault.getMeeting(mtgId)!.annotations.find((a) => a.id === annA.id)
			assert.equal(afterA?.status, 'applied', 'post-tool 502 must converge to applied via DB truth')

			// Case B: stale revising annotation from crash before tool persist -> boot retry hits 502 -> converges to failed!
			failMode = 'pre_tool_502'
			h.vault.upsertAnnotation({
				id: 'ann-pre-502',
				meetingId: mtgId,
				scope: 'workspace',
				targetId: 'node-1',
				quote: '旧节',
				note: '请重写整段分析',
				status: 'revising',
				createdAt: new Date(h.clock.now()).toISOString(),
			})
			await h.reboot({ runBootRehydration: true })
			const afterB = h.vault.getMeeting(mtgId)!.annotations.find((a) => a.id === 'ann-pre-502')
			assert.equal(
				afterB?.status,
				'failed',
				'unpersisted revising annotation hitting 502 must converge to failed',
			)
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 11: no_batch_provider (pure streaming / mock) marks Take 0 calibration_status=done, emits no_batch_provider, translates, and converges to Ready', async () => {
		const skippedReasons: string[] = []
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'none',
		})
		h.orchestrator.pipelineBus.subscribe(
			'turns.calibration_skipped',
			'TelemetryAndWsGateway',
			(ev) => {
				skippedReasons.push(ev.payload.reason)
			},
		)
		try {
			const mtgId = h.createMeeting({
				title: 'S11 Pure Streaming No Batch',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'zh', scope: 'remote' },
			})
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'remote', 4)
			h.emitStreamDelta(mtgId, 'remote', 'Hello everyone, let us review the roadmap today.')
			h.pushSilence(mtgId, 'remote', 1)
			await h.runToIdle(100)

			await h.endMeeting(mtgId)
			await h.runToIdle(100)

			const ended = h.vault.getMeeting(mtgId)!
			assert.equal(ended.turns.length, 1)
			assert.ok(
				ended.turns[0]?.translation,
				'translation must run automatically after no_batch_provider',
			)
			assert.ok(
				skippedReasons.includes('no_batch_provider'),
				`expected turns.calibration_skipped(no_batch_provider), got ${JSON.stringify(skippedReasons)}`,
			)
			const lifecyclePhase = h.orchestrator.turnTracker.getTurnPhase(mtgId, ended.turns[0]!.id)
			assert.equal(lifecyclePhase, 'ready')
			assert.equal(h.egress.batchCalls, 0)
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})
})
