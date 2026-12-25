import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { describe, it } from 'node:test'
import { isLoopbackLocalBatchProvider, isLoopbackUrl } from '../../providers.ts'
import { TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import { createInitialAudioIngestState, stepAudioIngestFsm } from '../realtime/audioIngestFsm.ts'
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

	it('Scenario 8: 65+ real persisted domain events overflow 64-cap PipelineBus mailboxes and converge exclusively via PipelineSupervisor.rehydrate("mailbox_overflow")', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'none',
		})
		try {
			const mtgId = h.createMeeting({
				title: 'S8 Real Persisted Mailbox Overflow 65+',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})
			await h.start(mtgId)

			// Seed 70 real persisted turns AND publish 70 real domain events (> 64 mailbox capacity)
			// across TranslationWorkerFSM + CalibrationWorkerFSM + WorkspaceAgentFSM so mailbox overflow
			// routes exclusively through PipelineSupervisor.rehydrate(mtgId, 'mailbox_overflow')!
			const seededTurns = Array.from({ length: 70 }, (_, idx) => ({
				id: `t-ovf-${String(idx + 1).padStart(3, '0')}`,
				at: `00:${String(idx % 60).padStart(2, '0')}`,
				track: 'remote' as const,
				speaker: '远端-1',
				text: `第${idx + 1}条需要真实持久化的会议发言内容。`,
				startMs: idx * 1000,
				endMs: idx * 1000 + 800,
				final: true,
			}))
			for (const turn of seededTurns) {
				h.vault.appendOrUpdateTurn(mtgId, turn)
				h.orchestrator.pipelineBus.publish(
					{
						meetingId: mtgId,
						sessionEpoch: 1,
						type: 'turns.calibration_skipped',
						payload: {
							track: 'remote',
							turnIds: [turn.id],
							reason: 'no_batch_provider',
						},
					},
					'TimelineStore',
				)
			}

			assert.equal(
				h.orchestrator.pipelineBus.isOverflowDirty('TranslationWorkerFSM', mtgId),
				true,
				'70 real domain events must mark TranslationWorkerFSM mailboxOverflowDirty',
			)

			await h.runToIdle(250)
			assert.ok(
				h.orchestrator.pipelineSupervisor.getOverflowTriggerCount(mtgId) >= 1,
				'PipelineSupervisor must be the sole mailbox overflow recovery owner',
			)
			assert.equal(h.orchestrator.pipelineBus.isOverflowDirty('TranslationWorkerFSM', mtgId), false)

			// Every single one of the 70 persisted turns must have converged with translation!
			const afterOverflow = h.vault.getMeeting(mtgId)!
			assert.equal(afterOverflow.turns.length, 70)
			const untranslated = afterOverflow.turns.filter((t) => !t.translation)
			assert.equal(
				untranslated.length,
				0,
				`0 turns may be dropped on overflow (found ${untranslated.length} untranslated)`,
			)

			await h.endMeeting(mtgId)
			await h.runToIdle(100)
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('Scenario 9: real mid-recording crash (DB still live, zero closeAll) after SQLite COMMIT recovers idempotently on fresh WorkspaceVault boot', async () => {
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
				title: 'S9 Real Live Crash Between Commit & Publish',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})
			await h.start(mtgId)

			// Inject crash right at sqlite_commit_before_bus_publish while meeting DB status is STILL 'live'!
			h.clock.injectCrashAfter('sqlite_commit_before_bus_publish')
			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '落盘后但在发总线前崩溃。')
			await h.clock.drainMicrotasks()

			const atCrash = h.vault.getMeeting(mtgId)!
			assert.equal(atCrash.status, 'live', 'DB status must remain live at crash moment')
			assert.equal(atCrash.turns.length, 1, 'SQLite commit must persist turn before crash')
			assert.equal(h.vault.getCaptureJournalState(mtgId).hasPendingCalibration, true)

			// Abruptly crash WITHOUT calling closeAll() or updateMeetingStatus('completed'),
			// reopen a fresh WorkspaceVault on disk, and run boot rehydration!
			await h.crashAndReopenVault({ runBootRehydration: true })
			await h.runToIdle(150)

			const recovered = h.vault.getMeeting(mtgId)!
			assert.equal(recovered.status, 'completed', 'boot recovery must seal orphaned live meeting')
			assert.ok(
				recovered.durationSec >= 6,
				`boot recovery must recover durationSec from WAV (got ${recovered.durationSec})`,
			)
			const wavPath = h.vault.audioPath(recovered.dirName, 'remote')
			const wavBuf = readFileSync(wavPath)
			const wavFileSize = statSync(wavPath).size
			assert.equal(
				wavBuf.readUInt32LE(4),
				wavFileSize - 8,
				'boot recovery must repair unsealed 0xffffffff RIFF chunk size',
			)
			assert.equal(
				wavBuf.readUInt32LE(40),
				wavFileSize - 44,
				'boot recovery must repair unsealed 0xffffffff data chunk size',
			)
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

describe('Round-1 Review Security, Conservation & Gate Counterexamples', () => {
	it('Invariant 3 counterexample: rejects cross-track global inversion (mic@10s -> remote@16s -> mic@12s)', async () => {
		const h = new LiveSessionHarness({ mode: 'dual', batchProviderKind: 'none' })
		try {
			const mtgId = h.createMeeting({ title: 'Inv3 Counterexample', mode: 'dual' })
			h.vault.replaceAllTurns(mtgId, [
				{
					id: 't-1',
					at: '00:10',
					track: 'mic',
					speaker: '我',
					text: '第一句',
					startMs: 10_000,
					endMs: 11_000,
					final: true,
				},
				{
					id: 't-2',
					at: '00:16',
					track: 'remote',
					speaker: '远端-1',
					text: '中间错位插话',
					startMs: 16_000,
					endMs: 17_000,
					final: true,
				},
				{
					id: 't-3',
					at: '00:12',
					track: 'mic',
					speaker: '我',
					text: '晚排在后的早发言',
					startMs: 12_000,
					endMs: 13_000,
					final: true,
				},
			])
			assert.throws(
				() => h.assertSessionInvariants(mtgId, { checkpoint: 'recording' }),
				/global chronological order violated/,
			)
		} finally {
			await h.dispose()
		}
	})

	it('P0-01/P0-02/P0-03: enforces strict loopback Kiwy, rejects missing endpointUrl, and immediately revokes cloud egress on mid-meeting local_only tightening', async () => {
		// P0-02: missing endpointUrl or non-loopback endpointUrl MUST fail loopback check
		assert.equal(isLoopbackUrl('http://127.0.0.1:37070/v1'), true)
		assert.equal(isLoopbackUrl('https://kiwy.evil.example/v1'), false)
		assert.equal(isLoopbackUrl(undefined), false)
		assert.equal(isLoopbackLocalBatchProvider({ id: 'kiwy-batch-stt' }), false)
		assert.equal(
			isLoopbackLocalBatchProvider({
				id: 'kiwy-batch-stt',
				endpointUrl: 'https://kiwy.evil.example/v1',
			}),
			false,
		)

		// P0-03: mid-meeting cloud_allowed -> local_only tightening revokes active stream & blocks queued cloud Batch/Paralinguistics
		const h = new LiveSessionHarness({
			mode: 'remote',
			destinationPolicy: 'cloud_allowed',
			batchProviderKind: 'cloud_mai',
			enableParalinguistics: true,
		})
		try {
			const mtgId = h.createMeeting({ title: 'Mid-Meeting Privacy Tightening', mode: 'remote' })
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '切换隐私前先提交一段草稿。')
			await h.runToIdle(60)
			const cloudBytesBeforeTighten = h.egress.totalCloudBytes()
			assert.ok(cloudBytesBeforeTighten > 0)

			// Tighten to local_only mid-meeting while Take 0 draft is queued for B1 cloud Batch!
			h.tightenPolicyToLocalOnly()
			assert.equal(h.vault.hasMeetingLocalOnlyPolicy(mtgId), true)

			// Continue pushing audio & advance timers -> ZERO additional cloud bytes allowed!
			h.pushVoiced(mtgId, 'remote', 6)
			await h.flushCalibrationTimers(2, 7_000)
			await h.endMeeting(mtgId)
			await h.runToIdle(80)

			assert.equal(
				h.egress.totalCloudBytes(),
				cloudBytesBeforeTighten,
				'zero cloud bytes may be sent after mid-meeting local_only tightening',
			)
			h.assertSessionInvariants(mtgId, {
				checkpoint: 'post_drain',
				expectHealthyProviders: false,
				tightenedToLocalOnlyMidMeeting: true,
			})
		} finally {
			await h.dispose()
		}
	})

	it('P0-04 & P0-09: voiced outage without Batch provider records unresolved (never silence) and acknowledgeUnresolved cannot clear notesStale', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			destinationPolicy: 'cloud_allowed',
			batchProviderKind: 'none',
		})
		try {
			const mtgId = h.createMeeting({ title: 'P0-04 + P0-09 Gate', mode: 'remote' })
			await h.start(mtgId)

			// 24s of voiced remote audio with zero STT deltas -> must become unresolved, NOT silence!
			h.pushVoiced(mtgId, 'remote', 24)
			await h.runToIdle(60)

			// Even with acknowledgeUnresolved: true, TimelineStore MUST keep notesStale=true & notesReady=false!
			await h.endMeeting(mtgId, { acknowledgeUnresolved: true })
			await h.runToIdle(80)

			const journal = h.vault.getCaptureJournalState(mtgId)
			assert.equal(
				journal.hasUnresolved,
				true,
				'voiced outage without Batch must record unresolved',
			)
			const detail = h.vault.getMeeting(mtgId)!
			assert.equal(
				detail.rosoProgress?.notesStale,
				true,
				'acknowledgeUnresolved must never clear notesStale while unresolved gaps exist',
			)
			const lastNotes = h.orchestrator.telemetryGateway.getMeetingDiagnostics(mtgId)?.lastNotesReady
			assert.equal(lastNotes?.notesReady, false)
			assert.equal(lastNotes?.pendingRecovery, true)
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: false })
		} finally {
			await h.dispose()
		}
	})

	it('P0-07 & P0-08: StopGapRecovery splits pre-fenced windows, truncates mid-flight fences at commitHi, and annotation CAS aborts on concurrent metadata edit', async () => {
		const seenBatchSamples: number[] = []
		let midFlightFenceAction: (() => void) | null = null
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: (req) => {
				seenBatchSamples.push(req.audioSamples)
				if (midFlightFenceAction) {
					const fn = midFlightFenceAction
					midFlightFenceAction = null
					fn()
				}
				const reqMs = Math.round((req.audioSamples * 1000) / TIMELINE_SAMPLE_RATE)
				const allPhrases = [
					{
						speaker: 1,
						offsetMs: 0,
						durationMs: 5500,
						text: '前半段精校文案。',
						words: [{ text: '前半段精校文案。', offsetMs: 0, durationMs: 5500 }],
					},
					{
						speaker: 1,
						offsetMs: 6200,
						durationMs: 5000,
						text: '后半段不应覆盖围栏。',
						words: [{ text: '后半段不应覆盖围栏。', offsetMs: 6200, durationMs: 5000 }],
					},
				]
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: allPhrases.filter((p) => p.offsetMs < reqMs),
				}
			},
		})
		try {
			// Case A: Pre-fenced turn B -> StopGapRecovery splits group BEFORE ASR (only [0..6s) audio sent!)
			const mtgId = h.createMeeting({ title: 'Initial Title', mode: 'remote' })
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '前半段草稿内容。')
			await h.runToIdle(30)

			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '后半段草稿内容。')
			await h.runToIdle(30)

			const beforeStop = h.vault.getMeeting(mtgId)!
			assert.equal(beforeStop.turns.length, 2)
			const turnB = beforeStop.turns[1]!
			h.vault.updateTurnsTextBatch(mtgId, [{ id: turnB.id, text: '人工定稿后半段。' }], {
				source: 'user',
			})
			h.orchestrator.timelineStore.publishTurnFenced({
				meetingId: mtgId,
				turnIds: [turnB.id],
				reason: 'user_edit',
			})

			await h.endMeeting(mtgId)
			await h.runToIdle(100)

			assert.ok(
				seenBatchSamples.length >= 1 &&
					seenBatchSamples.every((s) => s <= 6 * TIMELINE_SAMPLE_RATE + 1600),
				`pre-fenced turn B audio must not be packed into ASR span (saw ${JSON.stringify(seenBatchSamples)})`,
			)
			const afterStop = h.vault.getMeeting(mtgId)!
			const fencedAfter = afterStop.turns.find((t) => t.id === turnB.id)
			assert.equal(fencedAfter?.text, '人工定稿后半段。', 'fenced turn B must stay intact')
			const turnA = afterStop.turns.find((t) => t.id !== turnB.id)
			assert.ok(turnA, 'leading unfenced turn A must remain')
			assert.equal(turnA.text, '前半段精校文案。', 'turn A must not absorb fenced turn B text')

			// Case B: Mid-flight fence during StopGapRecovery [0..12s) -> commitHi truncates at 6s!
			const mtgMid = h.createMeeting({ title: 'Mid-Flight Fence StopGap', mode: 'remote' })
			await h.start(mtgMid)
			h.pushVoiced(mtgMid, 'remote', 6)
			h.emitStreamDelta(mtgMid, 'remote', '前半段草稿内容。')
			await h.runToIdle(30)
			h.pushVoiced(mtgMid, 'remote', 6)
			h.emitStreamDelta(mtgMid, 'remote', '后半段草稿内容。')
			await h.runToIdle(30)
			const midTurnB = h.vault.getMeeting(mtgMid)!.turns[1]!
			midFlightFenceAction = () => {
				h.vault.updateTurnsTextBatch(mtgMid, [{ id: midTurnB.id, text: '飞行途中人工锁定。' }], {
					source: 'user',
				})
			}
			await h.endMeeting(mtgMid)
			await h.runToIdle(100)
			const afterMid = h.vault.getMeeting(mtgMid)!
			assert.equal(
				afterMid.turns.find((t) => t.id === midTurnB.id)?.text,
				'飞行途中人工锁定。',
				'mid-flight fenced turn B must stay intact',
			)
			const midTurnA = afterMid.turns.find((t) => t.id !== midTurnB.id)
			assert.equal(
				midTurnA?.text,
				'前半段精校文案。',
				'mid-flight commitHi truncation must keep turn A strictly before fenced turn B',
			)

			// P0-08: Annotation staging metadata patch + transcript edit aborts atomically when title mutates concurrently
			h.setLlmProvider({
				id: 'cas-conflict-llm',
				async generateText() {
					return ''
				},
				async generateWithTools(opts) {
					await opts.executeTool({
						id: 't-meta',
						name: 'update_meeting_meta',
						arguments: { title: 'AI Proposed Title' },
					})
					await opts.executeTool({
						id: 't-res',
						name: 'resolve_annotation',
						arguments: { summary: '改名成功' },
					})
					// Simulate user concurrently changing title mid-LLM!
					h.vault.updateMeetingTitle(mtgId, 'User Concurrent Title')
					return { text: 'done', toolCalls: [] }
				},
			})
			const ann = await h.orchestrator.submitAnnotation({
				meetingId: mtgId,
				scope: 'workspace',
				targetId: 'summary',
				quote: 'Initial',
				note: '修改标题',
			})
			await h.runToIdle(100)
			const afterCas = h.vault.getMeeting(mtgId)!
			assert.equal(afterCas.title, 'User Concurrent Title', 'concurrent user title must win CAS')
			const annRow = afterCas.annotations.find((a) => a.id === ann.id)
			assert.notEqual(
				annRow?.status,
				'applied',
				'aborted CAS revision must NOT mark annotation applied',
			)
		} finally {
			await h.dispose()
		}
	})

	it('P1-02/P1-03/P1-04/P1-08: boot recovers translation-only & stale-with-old-notes, translation aborts signal & caps concurrency<=2, calibration ignores post-timeout resolve, and gateway tracks real API lifecycle spans', async () => {
		let maxConcurrentTrans = 0
		let activeTrans = 0
		let abortedSignals = 0
		let releaseBatch!: () => void
		const batchBlocked = new Promise<void>((r) => {
			releaseBatch = r
		})
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: async () => {
				// Ignore AbortSignal intentionally to prove P1-04 drops late resolves after timeout!
				await batchBlocked
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [
						{
							speaker: 1,
							offsetMs: 0,
							durationMs: 5500,
							text: '超时后迟到的违规结果。',
							words: [{ text: '超时后迟到的违规结果。', offsetMs: 0, durationMs: 5500 }],
						},
					],
				}
			},
			translationLlmProvider: {
				id: 'p1-03-trans-llm',
				async generateText(opts) {
					activeTrans += 1
					maxConcurrentTrans = Math.max(maxConcurrentTrans, activeTrans)
					try {
						if (opts.signal) {
							await new Promise<void>((resolve, reject) => {
								opts.signal!.addEventListener(
									'abort',
									() => {
										abortedSignals += 1
										reject(new DOMException('aborted', 'AbortError'))
									},
									{ once: true },
								)
								setTimeout(resolve, 40)
							})
						}
						return `EN:${opts.userPrompt}`
					} finally {
						activeTrans -= 1
					}
				},
				async generateWithTools() {
					return { text: 'ok', toolCalls: [] }
				},
			},
		})
		try {
			// 1. P1-03: 4 turns queued -> max concurrency <= 2, toggle-off aborts active AbortSignals & resets activeCount
			const mtgT = h.createMeeting({
				title: 'P1-03 Translation Concurrency & Abort',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})
			const turns = Array.from({ length: 4 }, (_, i) => ({
				id: `tr-${i + 1}`,
				at: `00:0${i}`,
				track: 'remote' as const,
				speaker: '远端-1',
				text: `需要并发翻译的中文句子编号${i + 1}。`,
				startMs: i * 2000,
				endMs: i * 2000 + 1500,
				final: true,
			}))
			h.vault.replaceAllTurns(mtgT, turns)
			h.orchestrator.translationWorker.enqueueTurns(
				mtgT,
				turns,
				{ enabled: true, targetLang: 'en', scope: 'remote' },
				0,
			)
			assert.ok(maxConcurrentTrans <= 2, `concurrency must be <= 2, got ${maxConcurrentTrans}`)
			assert.equal(h.orchestrator.translationWorker.getState(mtgT)?.activeCount, 2)

			// Toggle translation OFF -> must abort in-flight AbortControllers and reset activeCount to 0!
			h.orchestrator.pipelineBus.publish(
				{
					meetingId: mtgT,
					sessionEpoch: 0,
					type: 'translation.toggled',
					payload: {
						settings: { enabled: false, targetLang: 'en', scope: 'remote' },
						prevSettings: { enabled: true, targetLang: 'en', scope: 'remote' },
						sessionEpoch: 0,
					},
				},
				'SessionLifecycleFSM',
			)
			await h.runToIdle(40)
			assert.ok(abortedSignals >= 1, 'toggle-off must abort in-flight translation AbortSignal')
			assert.equal(h.orchestrator.translationWorker.getState(mtgT)?.activeCount, 0)

			// 2. P1-02: boot candidate query finds translation-only meeting AND rebuilds stale notes with existing overview
			h.vault.updateMeetingStatus(mtgT, {
				status: 'completed',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})
			h.vault.saveNotes(
				mtgT,
				{
					overview: '旧版纪要摘要',
					decisions: [],
					actions: [],
					risks: [],
					chapters: [],
				},
				{ setNotesStale: true },
			)
			const bootCandidates = h.vault.listMeetingIdsNeedingBootRehydration()
			assert.ok(bootCandidates.includes(mtgT), 'boot query must include translation/stale meeting')
			await h.drivePromise(h.orchestrator.rehydrateOnBoot())
			await h.runToIdle(120)
			await new Promise((r) => setTimeout(r, 120))
			await h.runToIdle(60)
			const afterBoot = h.vault.getMeeting(mtgT)!
			assert.equal(
				Boolean(afterBoot.rosoProgress?.notesStale),
				false,
				'stale notes with old overview must rebuild',
			)
			assert.equal(afterBoot.notes.overview, 'Harness final authoritative overview.')
			assert.ok(
				afterBoot.turns.every((t) => Boolean(t.translation)),
				'boot rehydration must finish untranslated turns',
			)
			// P1-08: real api_call.lifecycle spans recorded on TelemetryAndWsGateway!
			const recentCalls = h.orchestrator.telemetryGateway.getRecentApiCalls()
			assert.ok(
				recentCalls.some((c) => c.lane === 'llm' && c.status === 'ok'),
				'TelemetryAndWsGateway must record real LLM api_call.lifecycle spans',
			)
			assert.ok(
				recentCalls.some((c) => c.lane === 'translation' && c.status === 'ok'),
				'TelemetryAndWsGateway must record real translation api_call.lifecycle spans',
			)

			// 3. P1-04: CalibrationWorker ignores late provider resolve after deadline timeout abort & settles telemetry immediately
			const mtgTo = h.createMeeting({ title: 'P1-04 Timeout Late Resolve', mode: 'remote' })
			await h.start(mtgTo)
			h.pushVoiced(mtgTo, 'remote', 6)
			h.emitStreamDelta(mtgTo, 'remote', '超时前的草稿文本。')
			await h.advance(7_000) // trigger B1 batch
			await h.advance(19_000) // exceed 18s batch deadline (< 21s backoff retry) -> abort settles telemetry & rejects hung promise!
			assert.equal(
				h.orchestrator.telemetryGateway.getActiveApiCalls().length,
				0,
				'timed-out hung Batch provider must leave activeCalls immediately without waiting for late resolve',
			)
			releaseBatch() // provider ignores AbortSignal and resolves late!
			await h.runToIdle(40)
			const afterTimeout = h.vault.getMeeting(mtgTo)!
			assert.equal(
				afterTimeout.turns.some((t) => t.text.includes('超时后迟到的违规结果')),
				false,
				'late resolve after timeout abort must never overwrite transcript',
			)
		} finally {
			releaseBatch()
			await h.dispose()
		}
	})
})

describe('Round-2 Review Regression & Hardening Gates', () => {
	it('R2-P0-01: privacy tightening during active StopGapRecovery does not deadlock endMeeting and is idempotent for loopback local runs', async () => {
		let enteredStopGapBatch!: () => void
		const stopGapBatchStarted = new Promise<void>((r) => {
			enteredStopGapBatch = r
		})
		const h = new LiveSessionHarness({
			mode: 'remote',
			destinationPolicy: 'cloud_allowed',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: async (req) => {
				enteredStopGapBatch()
				await new Promise<void>((resolve, reject) => {
					if (req.signal?.aborted) {
						reject(new DOMException('aborted', 'AbortError'))
						return
					}
					req.signal?.addEventListener(
						'abort',
						() => reject(new DOMException('aborted', 'AbortError')),
						{ once: true },
					)
				})
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [],
				}
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'R2-P0-01 StopGap Abort', mode: 'remote' })
			await h.start(mtgId)

			// Produce a 24s voiced remote outage gap so endMeeting enters recovering_stop_gaps
			h.pushVoiced(mtgId, 'remote', 24)
			await h.runToIdle(40)

			const endPromise = h.orchestrator.endMeeting(mtgId)
			// Drive until StopGapRecovery begins the cloud Batch request
			let waited = 0
			let entered = false
			void stopGapBatchStarted.then(() => {
				entered = true
			})
			while (!entered && waited < 80) {
				await h.runToIdle(10)
				waited += 1
			}
			assert.equal(entered, true, 'StopGapRecovery must have entered cloud Batch request')

			// Tighten privacy mid-StopGapRecovery -> MUST abort cleanly without deadlocking endMeeting()!
			h.tightenPolicyToLocalOnly()
			// Repeated enforcement call must be idempotent
			h.orchestrator.enforceDestinationPolicyTightening('local_only')

			await h.drivePromise(endPromise, 120)
			await h.runToIdle(60)

			const detail = h.vault.getMeeting(mtgId)!
			assert.equal(detail.status, 'completed')
			assert.equal(
				detail.rosoProgress?.notesStale,
				true,
				'aborted stop recovery must keep notesStale=true',
			)
			const lastNotes = h.orchestrator.telemetryGateway.getMeetingDiagnostics(mtgId)?.lastNotesReady
			assert.equal(lastNotes?.notesReady, false)
			assert.equal(lastNotes?.pendingRecovery, true)
		} finally {
			await h.dispose()
		}
	})

	it('R2-P0-02: non-loopback HTTPS Kiwy is blocked during async WAV read when privacy tightens to local_only', async () => {
		let nonLoopbackCalls = 0
		const h = new LiveSessionHarness({
			mode: 'remote',
			destinationPolicy: 'cloud_allowed',
			batchProviderKind: 'non_loopback_kiwy',
			onBatchTranscribe: () => {
				nonLoopbackCalls += 1
				return {
					provider: 'kiwy-batch-stt',
					model: 'kiwy-local',
					timingMode: 'exact_word',
					phrases: [],
				}
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'R2-P0-02 Non-Loopback Kiwy Race', mode: 'remote' })
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '非回环远端草稿。')
			await h.runToIdle(30)

			// Advance FakeClock right to idle settle timer so CalibrationWorker enters async readOpenWavSampleSliceAsync,
			// then tighten privacy BEFORE OS file I/O resolves!
			await h.clock.advanceBy(7_000)
			h.tightenPolicyToLocalOnly()

			await h.runToIdle(100)
			await h.endMeeting(mtgId)
			await h.runToIdle(80)

			assert.equal(
				nonLoopbackCalls,
				0,
				'non-loopback HTTPS Kiwy must receive ZERO audio bytes after local_only tightening during WAV read',
			)
		} finally {
			await h.dispose()
		}
	})

	it('R2-P0-03: historical cloud_allowed meeting cannot send audio via previewLocalizedAsrTake or transcribeRepairClip after global switch to local_only', async () => {
		let repairCalls = 0
		const h = new LiveSessionHarness({
			mode: 'remote',
			destinationPolicy: 'cloud_allowed',
			batchProviderKind: 'non_loopback_kiwy',
		})
		try {
			const mtgId = h.createMeeting({ title: 'R2-P0-03 Historical Re-ASR', mode: 'remote' })
			await h.start(mtgId)
			h.pushVoiced(mtgId, 'remote', 4)
			h.emitStreamDelta(mtgId, 'remote', '历史云端会议逐字稿。')
			await h.runToIdle(30)
			// Complete meeting while policy is cloud_allowed (so historical journal has cloud_allowed records)
			h.setBatchProviderKind('none')
			await h.endMeeting(mtgId)
			await h.runToIdle(60)

			// Switch global policy to local_only AFTER meeting completed
			h.setDestinationPolicy('local_only')
			const turn = h.vault.getMeeting(mtgId)!.turns[0]!

			// Construct orchestrators with (a) transcribeRepairClip and (b) non-loopback HTTPS Kiwy under local_only global policy
			const { MeetingOrchestrator } = await import('../../orchestrator.ts')
			const makeStubStt = () => ({
				id: 'mock-cloud-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				createStreamSession: async () => ({
					pushPcm: () => {},
					commit: () => {},
					close: async () => {},
				}),
			})
			const makeStubLlm = () => ({
				id: 'noop-llm',
				generateText: async () => '',
				generateWithTools: async () => ({ text: '', toolCalls: [] }),
			})
			const auxOrchRepair = new MeetingOrchestrator({
				vault: h.vault,
				clock: h.clock,
				getSttProvider: makeStubStt,
				getAudioDestinationPolicy: () => 'local_only',
				getLlmProvider: makeStubLlm,
				transcribeRepairClip: async () => {
					repairCalls += 1
					return { text: 'leaked', model: 'cloud-repair' }
				},
			})
			const auxOrchNonLoopbackKiwy = new MeetingOrchestrator({
				vault: h.vault,
				clock: h.clock,
				getSttProvider: makeStubStt,
				getBatchSttProvider: () => ({
					id: 'kiwy-batch-stt',
					modelName: 'kiwy-remote',
					endpointUrl: 'https://kiwy.evil.example/v1',
					transcribeFile: async () => {
						repairCalls += 1
						return [{ speaker: 1, locale: 'zh-CN', offsetMs: 0, durationMs: 3000, text: 'leaked' }]
					},
				}),
				getAudioDestinationPolicy: () => 'local_only',
				getLlmProvider: makeStubLlm,
			})
			try {
				const resRepair = await auxOrchRepair.previewLocalizedAsrTake(mtgId, turn.id)
				assert.deepEqual(
					resRepair,
					{ ok: false, error: 'STT_UNAVAILABLE' },
					'previewLocalizedAsrTake must refuse transcribeRepairClip under current local_only policy even for historical cloud_allowed meeting',
				)
				const resKiwy = await auxOrchNonLoopbackKiwy.previewLocalizedAsrTake(mtgId, turn.id)
				assert.deepEqual(
					resKiwy,
					{ ok: false, error: 'STT_UNAVAILABLE' },
					'previewLocalizedAsrTake must refuse non-loopback HTTPS Kiwy under current local_only policy even for historical cloud_allowed meeting',
				)
				assert.equal(repairCalls, 0, 'zero repair/non-loopback Kiwy calls allowed under local_only')
			} finally {
				await auxOrchRepair.closeAll()
				await auxOrchNonLoopbackKiwy.closeAll()
			}
		} finally {
			await h.dispose()
		}
	})

	it('R2-P0-04: StopGapRecovery 3-window mid-flight fences (A->fenced B->C and fenced A->B->C) calibrate all unfenced windows without mis-skipping them', async () => {
		for (const pattern of ['middle_fenced', 'leading_fenced'] as const) {
			let fenceHook: (() => void) | null = null
			const h = new LiveSessionHarness({
				mode: 'remote',
				batchProviderKind: 'cloud_mai',
				onBatchTranscribe: (req) => {
					if (fenceHook) {
						const fn = fenceHook
						fenceHook = null
						fn()
					}
					const loMs = Math.round(((req.audioMeta?.loSample ?? 0) * 1000) / TIMELINE_SAMPLE_RATE)
					const hiMs = Math.round(
						((req.audioMeta?.hiSample ?? req.audioSamples) * 1000) / TIMELINE_SAMPLE_RATE,
					)
					const phrases = [
						{ absStart: 200, dur: 5200, text: '精校A。' },
						{ absStart: 6200, dur: 5200, text: '精校B。' },
						{ absStart: 12200, dur: 5200, text: '精校C。' },
					]
						.filter((p) => p.absStart >= loMs && p.absStart < hiMs)
						.map((p) => ({
							speaker: 1,
							offsetMs: Math.max(0, p.absStart - loMs),
							durationMs: Math.min(p.dur, hiMs - p.absStart),
							text: p.text,
							words: [
								{
									text: p.text,
									offsetMs: Math.max(0, p.absStart - loMs),
									durationMs: Math.min(p.dur, hiMs - p.absStart),
								},
							],
						}))
					return {
						provider: 'larky-mai',
						model: 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases,
					}
				},
			})
			try {
				const mtgId = h.createMeeting({ title: `R2-P0-04 ${pattern}`, mode: 'remote' })
				await h.start(mtgId)

				h.pushVoiced(mtgId, 'remote', 6)
				h.emitStreamDelta(mtgId, 'remote', '草稿A。')
				await h.runToIdle(20)

				h.pushVoiced(mtgId, 'remote', 6)
				h.emitStreamDelta(mtgId, 'remote', '草稿B。')
				await h.runToIdle(20)

				h.pushVoiced(mtgId, 'remote', 6)
				h.emitStreamDelta(mtgId, 'remote', '草稿C。')
				await h.runToIdle(20)

				const before = h.vault.getMeeting(mtgId)!
				assert.equal(before.turns.length, 3)
				const targetToFence = pattern === 'middle_fenced' ? before.turns[1]! : before.turns[0]!
				const fencedText = pattern === 'middle_fenced' ? '人工锁定B。' : '人工锁定A。'
				fenceHook = () => {
					h.vault.updateTurnsTextBatch(mtgId, [{ id: targetToFence.id, text: fencedText }], {
						source: 'user',
					})
				}

				await h.endMeeting(mtgId)
				await h.runToIdle(120)

				const after = h.vault.getMeeting(mtgId)!
				const texts = after.turns.map((t) => t.text)
				const joined = texts.join('')
				if (pattern === 'middle_fenced') {
					assert.ok(
						joined.includes('精校A。'),
						`A must be calibrated, got ${JSON.stringify(texts)}`,
					)
					assert.ok(
						texts.includes('人工锁定B。'),
						`B must stay fenced, got ${JSON.stringify(texts)}`,
					)
					assert.ok(
						joined.includes('精校C。'),
						`trailing unfenced C must be re-grouped & calibrated (NOT skipped_fenced!), got ${JSON.stringify(texts)}`,
					)
				} else {
					assert.ok(
						texts.includes('人工锁定A。'),
						`A must stay fenced, got ${JSON.stringify(texts)}`,
					)
					assert.ok(
						joined.includes('精校B。'),
						`trailing unfenced B must be re-grouped & calibrated, got ${JSON.stringify(texts)}`,
					)
					assert.ok(
						joined.includes('精校C。'),
						`trailing unfenced C must be re-grouped & calibrated, got ${JSON.stringify(texts)}`,
					)
				}
				h.assertSessionInvariants(mtgId, {
					checkpoint: 'post_drain',
					expectHealthyProviders: true,
					fencedExpectations: [
						{
							turnId: targetToFence.id,
							text: fencedText,
							speaker: targetToFence.speaker,
						},
					],
				})
			} finally {
				await h.dispose()
			}
		}
	})

	it('R2-P0-05: crash mid-mode-switch (dual -> DB mode=mic while remote.wav has un-journaled voiced tail) reconciles BOTH tracks and repairs unsealed WAV headers on boot', async () => {
		const h = new LiveSessionHarness({
			mode: 'dual',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: (req) => {
				const tr = req.audioMeta?.track ?? 'remote'
				const durMs = Math.max(500, Math.round((req.audioSamples * 1000) / TIMELINE_SAMPLE_RATE))
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [
						{
							speaker: 1,
							offsetMs: 0,
							durationMs: durMs,
							text: tr === 'remote' ? '切轨崩溃前遗留的远端语音补录成功。' : '本地麦克风补录成功。',
							words: [
								{
									text:
										tr === 'remote' ? '切轨崩溃前遗留的远端语音补录成功。' : '本地麦克风补录成功。',
									offsetMs: 0,
									durationMs: durMs,
								},
							],
						},
					],
				}
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'R2-P0-05 Mode Switch Crash', mode: 'dual' })
			await h.start(mtgId)

			// Establish prior cloud_allowed journal coverage via initial mic turn, then leave a 5s un-journaled voiced remote tail!
			h.pushVoiced(mtgId, 'mic', 6)
			h.emitStreamDelta(mtgId, 'mic', '切轨前已落盘的麦克风发言。')
			await h.advance(3_000)
			assert.equal(
				h.vault.getMeeting(mtgId)!.turns.length,
				1,
				'initial mic turn must flush before crash',
			)
			h.pushVoiced(mtgId, 'remote', 5)
			await h.runToIdle(20)

			// Simulate crash right after setRecordingMode persisted mode='mic' to DB BEFORE old remote track sealed!
			h.vault.updateMeetingStatus(mtgId, { mode: 'mic' })

			await h.crashAndReopenVault({ runBootRehydration: true })
			await h.runToIdle(150)

			const recovered = h.vault.getMeeting(mtgId)!
			assert.equal(recovered.status, 'completed')
			assert.ok(
				recovered.durationSec >= 5,
				`expected recovered durationSec >= 5, got ${recovered.durationSec}`,
			)
			assert.ok(
				recovered.turns.some((t) => t.track === 'remote' && t.text.includes('远端语音补录成功')),
				`boot recovery must not skip remote.wav even when DB mode=mic, got ${JSON.stringify(recovered.turns.map((t) => ({ track: t.track, text: t.text })))}`,
			)
			for (const tr of ['mic', 'remote'] as const) {
				const wavPath = h.vault.audioPath(recovered.dirName, tr)
				const buf = readFileSync(wavPath)
				const sz = statSync(wavPath).size
				assert.equal(buf.readUInt32LE(4), sz - 8, `${tr}.wav RIFF size must be repaired`)
				assert.equal(buf.readUInt32LE(40), sz - 44, `${tr}.wav data size must be repaired`)
			}
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('R2-P1-01: real non-mock Helper initial handshake failure retries 8 times then enters faulted state', () => {
		let state = createInitialAudioIngestState('m-helper-fault', { mode: 'dual' })
		const recording = stepAudioIngestFsm(state, {
			type: 'session_phase_changed',
			phase: 'recording',
			sessionEpoch: 1,
			captureGeneration: 1,
			mode: 'dual',
			destinationPolicy: 'cloud_allowed',
		})
		state = recording.state
		assert.equal(state.connPhase, 'connecting')

		// 8 consecutive initial handshake failures (wasOpened=false, allowMockFallback=false)
		for (let attempt = 1; attempt <= 8; attempt++) {
			const step = stepAudioIngestFsm(state, {
				type: 'helper_closed',
				wasOpened: false,
				reconnectBaseMs: 200,
				allowMockFallback: false,
			})
			state = step.state
			assert.equal(state.connPhase, 'reconnecting', `attempt ${attempt} must enter reconnecting`)
			assert.ok(
				step.effects.some((e) => e.type === 'schedule_helper_reconnect'),
				`attempt ${attempt} must schedule helper reconnect`,
			)
		}

		// 9th failure exhausts retries -> faulted + emit_helper_fault
		const finalStep = stepAudioIngestFsm(state, {
			type: 'helper_closed',
			wasOpened: false,
			reconnectBaseMs: 200,
			allowMockFallback: false,
		})
		assert.equal(finalStep.state.connPhase, 'faulted')
		assert.ok(finalStep.effects.some((e) => e.type === 'emit_helper_fault'))
	})

	it('R2-P1-04: every physical provider call emits a single unified call-* telemetry ID with zero duplicates and zero hanging running states on cancel', async () => {
		let abortSeen = false
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			translationLlmProvider: {
				id: 'r2-p1-04-trans',
				async generateText(opts) {
					if (opts.userPrompt.includes('将被取消')) {
						await new Promise<void>((_, reject) => {
							opts.signal?.addEventListener(
								'abort',
								() => {
									abortSeen = true
									reject(new DOMException('aborted', 'AbortError'))
								},
								{ once: true },
							)
						})
					}
					return `译:${opts.userPrompt.slice(0, 80)}`
				},
				async generateWithTools() {
					return { text: 'ok', toolCalls: [] }
				},
			},
		})
		try {
			const mtgId = h.createMeeting({
				title: 'R2-P1-04 Single-ID Telemetry',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})

			// 1. Cancelled translation call must emit ONE call-* ID: running -> fallback (zero tel-* duplicates, zero hanging running!)
			h.vault.replaceAllTurns(mtgId, [
				{
					id: 't-cancel',
					at: '00:01',
					track: 'remote',
					speaker: '远端-1',
					text: '这条翻译请求将被取消。',
					startMs: 0,
					endMs: 2000,
					final: true,
				},
			])
			h.orchestrator.translationWorker.enqueueTurns(
				mtgId,
				h.vault.getMeeting(mtgId)!.turns,
				{ enabled: true, targetLang: 'en', scope: 'remote' },
				0,
			)
			h.orchestrator.pipelineBus.publish(
				{
					meetingId: mtgId,
					sessionEpoch: 0,
					type: 'translation.toggled',
					payload: {
						settings: { enabled: false, targetLang: 'en', scope: 'remote' },
						prevSettings: { enabled: true, targetLang: 'en', scope: 'remote' },
						sessionEpoch: 0,
					},
				},
				'SessionLifecycleFSM',
			)
			await h.runToIdle(60)
			assert.equal(abortSeen, true, 'abort signal must have fired')

			// 2. Normal full session (Batch + Translation + Final Notes) -> inspect ALL WS telemetry_event entries!
			const mtgOk = h.createMeeting({
				title: 'R2-P1-04 Normal Session Telemetry',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})
			await h.start(mtgOk)
			h.pushVoiced(mtgOk, 'remote', 6)
			h.emitStreamDelta(mtgOk, 'remote', '正常完成一条精校和翻译流程。')
			await h.runToIdle(40)
			await h.endMeeting(mtgOk)
			await h.runToIdle(100)

			const trackedKinds = new Set([
				'translation',
				'batch',
				'decision',
				'audio_jev',
				'notes',
				'workspace',
			])
			const providerTelemetry = h.events.filter(
				(e): e is Extract<typeof e, { type: 'telemetry_event' }> =>
					e.type === 'telemetry_event' &&
					trackedKinds.has(e.entry.kind) &&
					(e.entry.meetingId === mtgId || e.entry.meetingId === mtgOk),
			)
			assert.ok(providerTelemetry.length >= 6, 'must observe real provider telemetry events')

			// Group by entry.id: every provider telemetry event MUST be a unified call-* ID (zero duplicate tel-*),
			// and every running ID MUST reach a terminal status (ok / fallback / error)!
			const byId = new Map<string, string[]>()
			for (const ev of providerTelemetry) {
				assert.ok(
					ev.entry.id.startsWith('call-'),
					`expected unified call-* ID (no duplicate tel-*), got ${ev.entry.id} (${ev.entry.kind}: ${ev.entry.label})`,
				)
				const list = byId.get(ev.entry.id) ?? []
				list.push(ev.entry.status)
				byId.set(ev.entry.id, list)
			}
			for (const [id, statuses] of byId) {
				assert.equal(statuses[0], 'running', `telemetry ${id} must start with running`)
				assert.equal(
					statuses.length,
					2,
					`telemetry ${id} must have exactly start + end events, got ${JSON.stringify(statuses)}`,
				)
				assert.notEqual(
					statuses[statuses.length - 1],
					'running',
					`telemetry ${id} hung in running state`,
				)
			}
		} finally {
			await h.dispose()
		}
	})

	it('R3 / R2-P0-04: 4-window multi-fence (A -> fenced B -> C -> fenced D) preserves C without advancing authWatermark past C', async () => {
		let fenceHook: (() => void) | null = null
		let failLiveBatch = true
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: (req) => {
				if (failLiveBatch) {
					throw new Error(
						'temporary live batch outage so StopGapRecovery packs all 4x6s=24s windows',
					)
				}
				if (fenceHook) {
					const fn = fenceHook
					fenceHook = null
					fn()
				}
				const loMs = Math.round(((req.audioMeta?.loSample ?? 0) * 1000) / TIMELINE_SAMPLE_RATE)
				const hiMs = Math.round(
					((req.audioMeta?.hiSample ?? req.audioSamples) * 1000) / TIMELINE_SAMPLE_RATE,
				)
				const phrases = [
					{ absStart: 200, dur: 5200, text: '精校A。' },
					{ absStart: 6200, dur: 5200, text: '精校B。' },
					{ absStart: 12200, dur: 5200, text: '精校C完整保留。' },
					{ absStart: 18200, dur: 5200, text: '精校D。' },
				]
					.filter((p) => p.absStart >= loMs && p.absStart < hiMs)
					.map((p) => ({
						speaker: 1,
						offsetMs: Math.max(0, p.absStart - loMs),
						durationMs: Math.min(p.dur, hiMs - p.absStart),
						text: p.text,
						words: [
							{
								text: p.text,
								offsetMs: Math.max(0, p.absStart - loMs),
								durationMs: Math.min(p.dur, hiMs - p.absStart),
							},
						],
					}))
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases,
				}
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'R3 Multi-Fence A-B-C-D', mode: 'remote' })
			await h.start(mtgId)

			// 4 x 6s = 24s (<= 28s StopGap group cap); live batch temporarily unavailable so all 4 pack into StopGapRecovery!
			for (const label of ['草稿A。', '草稿B。', '草稿C。', '草稿D。']) {
				h.pushVoiced(mtgId, 'remote', 6)
				h.emitStreamDelta(mtgId, 'remote', label)
				await h.runToIdle(20)
			}

			const before = h.vault.getMeeting(mtgId)!
			assert.equal(before.turns.length, 4)
			const turnB = before.turns[1]!
			const turnD = before.turns[3]!
			failLiveBatch = false
			fenceHook = () => {
				h.vault.updateTurnsTextBatch(
					mtgId,
					[
						{ id: turnB.id, text: '人工锁定B。' },
						{ id: turnD.id, text: '人工锁定D。' },
					],
					{ source: 'user' },
				)
			}

			await h.endMeeting(mtgId)
			await h.runToIdle(120)

			const after = h.vault.getMeeting(mtgId)!
			const texts = after.turns.map((t) => t.text)
			const turnC = after.turns.find((t) => t.text.includes('精校C完整保留。'))
			assert.ok(
				texts.some((t) => t.includes('精校A。')),
				`A must be calibrated: ${JSON.stringify(texts)}`,
			)
			assert.ok(texts.includes('人工锁定B。'), `B must stay fenced: ${JSON.stringify(texts)}`)
			assert.ok(
				turnC,
				`C between fenced B and fenced D MUST be calibrated (never deleted by over-advanced authWatermark): ${JSON.stringify(texts)}`,
			)
			assert.ok(
				turnC.startMs >= 11_500 && turnC.endMs <= 18_500,
				`C must retain valid [12s..18s) timing, got ${turnC.startMs}..${turnC.endMs}`,
			)
			assert.ok(texts.includes('人工锁定D。'), `D must stay fenced: ${JSON.stringify(texts)}`)

			const journal = h.vault.getCaptureJournalState(mtgId)
			assert.equal(journal.hasPendingCalibration, false)
			h.assertSessionInvariants(mtgId, {
				checkpoint: 'post_drain',
				expectHealthyProviders: true,
				fencedExpectations: [
					{ turnId: turnB.id, text: '人工锁定B。', speaker: turnB.speaker },
					{ turnId: turnD.id, text: '人工锁定D。', speaker: turnD.speaker },
				],
			})
		} finally {
			await h.dispose()
		}
	})

	it('R3 / R2-P1-03: single-track transient seal failure preserves sealed peer track and converges cleanly on retry endMeeting', async () => {
		const h = new LiveSessionHarness({
			mode: 'dual',
			batchProviderKind: 'cloud_mai',
		})
		try {
			const mtgId = h.createMeeting({ title: 'R3 Single-Track Seal Retry', mode: 'dual' })
			await h.start(mtgId)

			h.pushVoiced(mtgId, 'mic', 4)
			h.pushVoiced(mtgId, 'remote', 4)
			await h.runToIdle(30)

			// Inject a one-shot transient failure on mic.sealRegion while remote seals cleanly!
			const micEngine = h.orchestrator.trackAdmission.getEngine(mtgId, 'mic')!
			const origMicSeal = micEngine.sealRegion.bind(micEngine)
			let failedOnce = false
			micEngine.sealRegion = (opts) => {
				if (!failedOnce) {
					failedOnce = true
					throw new Error('transient mic seal fault')
				}
				return origMicSeal(opts)
			}

			await assert.rejects(
				() => h.endMeeting(mtgId),
				/Sealing did not converge to draining/,
				'first endMeeting must abort before destroying session when mic seal fails',
			)
			assert.equal(failedOnce, true)
			const stAfterFail = h.orchestrator.sessionLifecycle.getState(mtgId)!
			assert.equal(stAfterFail.phase, 'sealing')
			assert.equal(stAfterFail.sealedRemote, true, 'remote sealed cleanly on first attempt')
			assert.equal(stAfterFail.sealedMic, false, 'mic remains unsealed until retry')

			// Retry endMeeting -> remote is skipped idempotently, mic retries & succeeds -> draining -> completed!
			await h.endMeeting(mtgId)
			await h.runToIdle(120)

			const recovered = h.vault.getMeeting(mtgId)!
			assert.equal(recovered.status, 'completed')
			assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'completed')
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
		} finally {
			await h.dispose()
		}
	})

	it('R4 / R2-P1-03: covers pause failure retry, same-mode switch failure retry, and rejects cross-target pause after failed stop seal', async () => {
		// Case 1: pauseMeeting fails transiently on mic -> session stays live & unpaused -> retry pauseMeeting converges cleanly to paused!
		{
			const h = new LiveSessionHarness({ mode: 'dual', batchProviderKind: 'cloud_mai' })
			try {
				const mtgId = h.createMeeting({ title: 'R4 Pause Retry', mode: 'dual' })
				await h.start(mtgId)
				h.pushVoiced(mtgId, 'mic', 3)
				h.pushVoiced(mtgId, 'remote', 3)
				await h.runToIdle(20)

				const micEngine = h.orchestrator.trackAdmission.getEngine(mtgId, 'mic')!
				const origMicSeal = micEngine.sealRegion.bind(micEngine)
				let failedOnce = false
				micEngine.sealRegion = (opts) => {
					if (!failedOnce) {
						failedOnce = true
						throw new Error('transient pause mic seal fault')
					}
					return origMicSeal(opts)
				}

				await assert.rejects(() => h.pauseMeeting(mtgId), /Sealing did not converge to paused/)
				assert.equal(
					h.vault.getMeeting(mtgId)?.status,
					'live',
					'failed pause must NOT write paused to DB',
				)
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'sealing')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.sealTarget, 'paused')

				// Retry pauseMeeting -> converges cleanly to paused!
				await h.pauseMeeting(mtgId)
				assert.equal(h.vault.getMeeting(mtgId)?.status, 'paused')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'paused')

				await h.endMeeting(mtgId)
				await h.runToIdle(100)
				h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
			} finally {
				await h.dispose()
			}
		}

		// Case 2: setRecordingMode('mic') fails transiently on remote -> DB stays dual -> same-mode retry converges cleanly to mic!
		{
			const h = new LiveSessionHarness({ mode: 'dual', batchProviderKind: 'cloud_mai' })
			try {
				const mtgId = h.createMeeting({ title: 'R4 Mode Switch Retry', mode: 'dual' })
				await h.start(mtgId)
				h.pushVoiced(mtgId, 'mic', 3)
				h.pushVoiced(mtgId, 'remote', 3)
				await h.runToIdle(20)

				const remoteEngine = h.orchestrator.trackAdmission.getEngine(mtgId, 'remote')!
				const origRemoteSeal = remoteEngine.sealRegion.bind(remoteEngine)
				let failedOnce = false
				remoteEngine.sealRegion = (opts) => {
					if (!failedOnce) {
						failedOnce = true
						throw new Error('transient mode switch remote seal fault')
					}
					return origRemoteSeal(opts)
				}

				await assert.rejects(
					() => h.drivePromise(h.orchestrator.setRecordingMode(mtgId, 'mic')),
					/Sealing did not converge to recording on mode switch/,
				)
				assert.equal(
					h.vault.getMeeting(mtgId)?.mode,
					'dual',
					'failed mode switch must NOT mutate DB mode',
				)
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'sealing')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.sealTarget, 'mode_switch')

				// Retry same mode ('mic') -> converges cleanly to recording + DB mode='mic'!
				await h.drivePromise(h.orchestrator.setRecordingMode(mtgId, 'mic'))
				await h.runToIdle(40)
				assert.equal(h.vault.getMeeting(mtgId)?.mode, 'mic')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'recording')

				await h.endMeeting(mtgId)
				await h.runToIdle(100)
				h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
			} finally {
				await h.dispose()
			}
		}

		// Case 3: endMeeting fails transiently -> pauseMeeting MUST be rejected without mutating FSM/DB -> subsequent endMeeting retry succeeds!
		{
			const h = new LiveSessionHarness({ mode: 'dual', batchProviderKind: 'cloud_mai' })
			try {
				const mtgId = h.createMeeting({ title: 'R4 Cross-Target Reject', mode: 'dual' })
				await h.start(mtgId)
				h.pushVoiced(mtgId, 'mic', 3)
				h.pushVoiced(mtgId, 'remote', 3)
				await h.runToIdle(20)

				const micEngine = h.orchestrator.trackAdmission.getEngine(mtgId, 'mic')!
				const origMicSeal = micEngine.sealRegion.bind(micEngine)
				let failedOnce = false
				micEngine.sealRegion = (opts) => {
					if (!failedOnce) {
						failedOnce = true
						throw new Error('transient stop mic seal fault')
					}
					return origMicSeal(opts)
				}

				await assert.rejects(() => h.endMeeting(mtgId), /Sealing did not converge to draining/)
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'sealing')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.sealTarget, 'draining')

				// Incompatible pauseMeeting during draining seal MUST throw immediately without changing FSM or DB!
				await assert.rejects(() => h.pauseMeeting(mtgId), /Cannot pause while sealing for draining/)
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'sealing')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.sealTarget, 'draining')
				assert.equal(h.vault.getMeeting(mtgId)?.status, 'live')

				// Subsequent endMeeting retry succeeds cleanly!
				await h.endMeeting(mtgId)
				await h.runToIdle(120)
				assert.equal(h.vault.getMeeting(mtgId)?.status, 'completed')
				h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
			} finally {
				await h.dispose()
			}
		}
	})

	it('R5 / R5-P1-01: mode-switch SQLite failure and post-SQLite meta.json failure keep FSM/AudioIngest/DB/session aligned and recover cleanly on retry', async () => {
		// Case 1: SQLite updateMeetingStatus fails BEFORE commit while switching mic -> dual
		{
			const h = new LiveSessionHarness({ mode: 'mic', batchProviderKind: 'cloud_mai' })
			try {
				const mtgId = h.createMeeting({ title: 'R5 Mode Switch SQLite Fault', mode: 'mic' })
				await h.start(mtgId)
				h.pushVoiced(mtgId, 'mic', 3)
				await h.runToIdle(20)

				const origUpdate = h.vault.updateMeetingStatus.bind(h.vault)
				let failSqliteOnce = true
				h.vault.updateMeetingStatus = (id, patch, opts) => {
					if (failSqliteOnce && patch.mode === 'dual') {
						failSqliteOnce = false
						throw new Error('SQLITE_BUSY: database is locked')
					}
					return origUpdate(id, patch, opts)
				}

				await assert.rejects(
					() => h.drivePromise(h.orchestrator.setRecordingMode(mtgId, 'dual')),
					/SQLITE_BUSY/,
				)
				// FSM & AudioIngest must NOT have switched to recording(dual) before DB commit!
				assert.equal(h.vault.getMeeting(mtgId)?.mode, 'mic')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'sealing')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.mode, 'mic')
				// Attempting to ingest remote PCM while failed-persist is still in sealing must be rejected (0 remote samples written!)
				h.pushVoiced(mtgId, 'remote', 2)
				assert.equal(
					h.orchestrator.audioIngest.getWriter(mtgId, 'remote')?.samplesWritten ?? 0,
					0,
					'AudioIngest must NOT admit remote PCM after mode-switch SQLite failure',
				)

				// Retry setRecordingMode('dual') -> persists DB, converges FSM/AudioIngest/session to dual, admits remote PCM!
				await h.drivePromise(h.orchestrator.setRecordingMode(mtgId, 'dual'))
				await h.runToIdle(40)
				assert.equal(h.vault.getMeeting(mtgId)?.mode, 'dual')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'recording')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.mode, 'dual')
				h.pushVoiced(mtgId, 'remote', 2)
				assert.ok(
					(h.orchestrator.audioIngest.getWriter(mtgId, 'remote')?.samplesWritten ?? 0) > 0,
					'AudioIngest must admit remote PCM after retry converges to dual',
				)

				await h.endMeeting(mtgId)
				await h.runToIdle(100)
				h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
			} finally {
				await h.dispose()
			}
		}

		// Case 2: SQLite commits mode='dual', then meta.json write fails -> retry does NOT early-return and converges all layers!
		{
			const h = new LiveSessionHarness({ mode: 'mic', batchProviderKind: 'cloud_mai' })
			try {
				const mtgId = h.createMeeting({ title: 'R5 Mode Switch Meta.json Fault', mode: 'mic' })
				await h.start(mtgId)
				h.pushVoiced(mtgId, 'mic', 3)
				await h.runToIdle(20)

				const origUpdate = h.vault.updateMeetingStatus.bind(h.vault)
				let failMetaOnce = true
				h.vault.updateMeetingStatus = (id, patch, opts) => {
					const res = origUpdate(id, patch, opts)
					if (failMetaOnce && patch.mode === 'dual') {
						failMetaOnce = false
						throw new Error('ENOSPC: failed writing meta.json after SQLite commit')
					}
					return res
				}

				await assert.rejects(
					() => h.drivePromise(h.orchestrator.setRecordingMode(mtgId, 'dual')),
					/ENOSPC/,
				)
				// SQLite committed dual, while FSM stayed sealing (no early activation of AudioIngest!)
				assert.equal(h.vault.getMeeting(mtgId)?.mode, 'dual')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'sealing')
				h.pushVoiced(mtgId, 'remote', 2)
				assert.equal(
					h.orchestrator.audioIngest.getWriter(mtgId, 'remote')?.samplesWritten ?? 0,
					0,
					'AudioIngest must NOT admit remote PCM while meta.json persistence failed in sealing',
				)

				// Retry setRecordingMode('dual') -> must NOT early-return on prevMode === 'dual', converges FSM + session + AudioIngest!
				await h.drivePromise(h.orchestrator.setRecordingMode(mtgId, 'dual'))
				await h.runToIdle(40)
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.phase, 'recording')
				assert.equal(h.orchestrator.sessionLifecycle.getState(mtgId)?.mode, 'dual')
				h.pushVoiced(mtgId, 'remote', 2)
				assert.ok(
					(h.orchestrator.audioIngest.getWriter(mtgId, 'remote')?.samplesWritten ?? 0) > 0,
					'AudioIngest must admit remote PCM after post-meta.json retry converges to dual',
				)

				await h.endMeeting(mtgId)
				await h.runToIdle(100)
				h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })
			} finally {
				await h.dispose()
			}
		}
	})

	it('R3 / R2-P1-04: ignored-AbortSignal provider settles telemetry immediately on abort with zero duplicate ends, and multi-step Workspace LLM emits one call-* per HTTP step', async () => {
		let releaseHung!: () => void
		const hungPromise = new Promise<string>((r) => {
			releaseHung = () => r('late ignored result')
		})
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'none',
			llmProvider: {
				id: 'multi-step-magpie-stub',
				modelName: 'group/workflow',
				supportsPhysicalCallHook: true,
				async generateText(opts) {
					const run = async () =>
						JSON.stringify({
							overview: 'Multi-step overview',
							decisions: [],
							actions: [],
							risks: [],
							chapters: [],
						})
					return opts.onPhysicalCall
						? opts.onPhysicalCall({ step: 0, attempt: 0, model: 'group/workflow' }, run)
						: run()
				},
				async generateWithTools(opts) {
					// Simulate 2 distinct physical HTTP requests in one tool loop
					const doStep1 = async () => 'step1-tool-call'
					const doStep2 = async () => 'step2-final-text'
					if (opts.onPhysicalCall) {
						await opts.onPhysicalCall({ step: 0, attempt: 0, model: 'group/workflow' }, doStep1)
						await opts.onPhysicalCall({ step: 1, attempt: 0, model: 'group/workflow' }, doStep2)
					}
					return { text: 'done', toolCalls: [] }
				},
			},
		})
		try {
			const mtgId = h.createMeeting({ title: 'R3 Telemetry Hardening', mode: 'remote' })

			// 1. Provider completely ignores AbortSignal & resolves AFTER abort -> telemetry MUST settle immediately on abort with ZERO duplicate end!
			const ac = new AbortController()
			const hungCall = h.orchestrator.telemetryGateway.runWithApiCallLifecycle(
				{
					meetingId: mtgId,
					sessionEpoch: 1,
					lane: 'translation',
					kind: 'translation',
					model: 'hung-llm',
					label: '翻译挂起测试',
					signal: ac.signal,
					formatError: () => ({ status: 'fallback', label: '翻译已取消' }),
				},
				() => hungPromise,
			)
			await h.runToIdle(20)
			assert.equal(h.orchestrator.telemetryGateway.getActiveApiCalls().length, 1)

			ac.abort()
			await h.runToIdle(20)
			assert.equal(
				h.orchestrator.telemetryGateway.getActiveApiCalls().length,
				0,
				'aborted call must leave activeCalls immediately even while provider promise is still hung',
			)

			// Now let the ignored provider resolve late -> must NOT emit a second end event!
			releaseHung()
			await hungCall
			await h.runToIdle(20)
			const hungTelEvents = h.events.filter(
				(e): e is Extract<typeof e, { type: 'telemetry_event' }> =>
					e.type === 'telemetry_event' &&
					e.entry.meetingId === mtgId &&
					e.entry.kind === 'translation',
			)
			assert.equal(
				hungTelEvents.length,
				2,
				'must emit exactly 1 start + 1 end (zero duplicate end on late resolve)',
			)
			assert.equal(hungTelEvents[0]!.entry.status, 'running')
			assert.equal(hungTelEvents[1]!.entry.status, 'fallback')

			// 2. Multi-step Workspace LLM (2 physical HTTP steps) -> must emit 2 distinct call-* lifecycle IDs!
			h.vault.replaceAllTurns(mtgId, [
				{
					id: 't-ws-1',
					at: '00:01',
					track: 'remote',
					speaker: '远端-1',
					text: '触发两步工具调用整理。',
					startMs: 0,
					endMs: 3000,
					final: true,
				},
			])
			await h.orchestrator.workspaceAgent.runWorkspaceJob(mtgId)
			await h.runToIdle(40)

			const wsCalls = h.orchestrator.telemetryGateway
				.getRecentApiCalls()
				.filter((c) => c.meetingId === mtgId && c.lane === 'llm')
			assert.equal(
				wsCalls.length,
				2,
				`2 physical HTTP tool steps must emit 2 independent call-* spans, got ${wsCalls.length}`,
			)
			assert.notEqual(wsCalls[0]!.callId, wsCalls[1]!.callId)
		} finally {
			releaseHung()
			await h.dispose()
		}
	})

	it('R3 / R2-P1-05: full-text translation CAS rejects mutations beyond char 80 and Decision 2 / Batch egress enforces byte-for-byte disk slice binding', async () => {
		const h = new LiveSessionHarness({
			mode: 'remote',
			batchProviderKind: 'cloud_mai',
			onBatchTranscribe: (req) => {
				const durMs = Math.max(500, Math.round((req.audioSamples * 1000) / TIMELINE_SAMPLE_RATE))
				const text = '这是一段长度足够触发声学副语言分析与全文本翻译检验的精校语句。'
				return {
					provider: 'larky-mai',
					model: 'MAI-Transcribe-2.5',
					timingMode: 'exact_word',
					phrases: [
						{
							speaker: 1,
							offsetMs: 0,
							durationMs: durMs,
							text,
							words: [{ text, offsetMs: 0, durationMs: durMs }],
						},
					],
				}
			},
			decision2Client: {
				model: 'gemini-decision-2',
				async evaluateWindow() {
					return {
						sameSpeakerAsPrev: null,
						mergePrev: null,
						hasSpeakerSwitch: 0.05,
						tailComplete: 0.95,
						disfluencyScore: 0.1,
						homophoneErr: 0.05,
						isNoiseOnly: 0.01,
						boundaries: [],
						latencyMs: 25,
						inputTokens: 120,
						inputBytes: 64_000,
						model: 'gemini-decision-2',
					}
				},
			},
			enableParalinguistics: true,
		})
		try {
			const mtgId = h.createMeeting({
				title: 'R3 Full Ledger & CAS',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'en', scope: 'remote' },
			})
			await h.start(mtgId)
			h.pushVoiced(mtgId, 'remote', 6)
			h.emitStreamDelta(mtgId, 'remote', '这是一段测试全链路字节级磁盘切片校验和决策模型的音频。')
			await h.runToIdle(40)
			await h.endMeeting(mtgId)
			await h.runToIdle(100)

			// Verify Batch, Decision 2 main, and Paralinguistics sends all recorded & byte-verified!
			assert.ok(
				h.egress.sends.some((s) => s.kind === 'batch' && s.payloadMatchesDiskSlice === true),
				'Batch send must pass byte-for-byte on-disk WAV slice verification',
			)
			assert.ok(
				h.egress.sends.some(
					(s) => s.kind === 'decision2_main' && s.payloadMatchesDiskSlice === true,
				),
				'Decision 2 main send must pass byte-for-byte on-disk WAV slice verification',
			)
			assert.ok(
				h.egress.sends.some(
					(s) => s.kind === 'paralinguistics' && s.journalAuthorizedAtSend === true,
				),
				'Paralinguistics send must pass strict journal coverage & settledThrough verification',
			)
			h.assertSessionInvariants(mtgId, { checkpoint: 'post_drain', expectHealthyProviders: true })

			// Counterexample: mutation beyond char 80 with stale translation MUST fail Invariant 2!
			const mtgCas = h.createMeeting({ title: 'R3 Long Translation CAS', mode: 'remote' })
			const prefix90 = '长文本前九十个字符测试段落'.repeat(8)
			h.vault.replaceAllTurns(mtgCas, [
				{
					id: 't-long-cas',
					at: '00:01',
					track: 'remote',
					speaker: '远端-1',
					text: `${prefix90}新结尾`,
					translation: `译:${prefix90}旧结尾`,
					startMs: 0,
					endMs: 4000,
					final: true,
				},
			])
			assert.throws(
				() => h.assertSessionInvariants(mtgCas, { checkpoint: 'recording' }),
				/full-text translation CAS mismatch/,
			)
		} finally {
			await h.dispose()
		}
	})
})
