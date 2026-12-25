import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { composeTimeline, msToSamples, TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import { WorkspaceVault } from '../../vault.ts'
import { FakeClock } from '../bus/clock.ts'
import type { PipelineEvent } from '../bus/events.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import { TimelineStore } from '../pipeline/timelineStore.ts'
import { TrackAdmissionController, TrackAdmissionEngine } from './trackAdmissionFsm.ts'

function makeTonePcm(durationMs: number, amplitude = 2000): Int16Array {
	const count = msToSamples(durationMs)
	const out = new Int16Array(count)
	for (let i = 0; i < count; i++) {
		out[i] = i % 2 === 0 ? amplitude : -amplitude
	}
	return out
}

function makeSilentPcm(durationMs: number): Int16Array {
	return new Int16Array(msToSamples(durationMs))
}

describe('TrackAdmissionEngine & TrackAdmissionController (T1)', () => {
	it('produces identical voiced brackets regardless of incoming PCM packet partitioning', () => {
		const runWithChunkMs = (chunkMs: number) => {
			const eng = new TrackAdmissionEngine({
				track: 'remote',
				diarEnabled: false,
				hasBatchCalibrator: false,
			})
			const full = new Int16Array(msToSamples(5_000))
			full.set(makeTonePcm(2_000), 0)
			full.set(makeSilentPcm(3_000), msToSamples(2_000))

			const admitted = []
			const step = msToSamples(chunkMs)
			let sentText = false
			for (let offset = 0; offset < full.length; offset += step) {
				const slice = full.subarray(offset, Math.min(full.length, offset + step))
				admitted.push(...eng.pushPcm(slice))
				if (!sentText && eng.writtenThrough >= msToSamples(2_000)) {
					sentText = true
					admitted.push(...eng.pushStreamDelta('测试分包无关性。'))
				}
			}
			return admitted
		}

		const a10 = runWithChunkMs(10)
		const a20 = runWithChunkMs(20)
		const a100 = runWithChunkMs(100)
		assert.equal(a10.length, 1)
		assert.deepEqual(a10[0]!.plans[0]!.pcm, a20[0]!.plans[0]!.pcm)
		assert.deepEqual(a10[0]!.plans[0]!.pcm, a100[0]!.plans[0]!.pcm)
		assert.deepEqual(a10[0]!.plans[0]!.est, a100[0]!.plans[0]!.est)
	})

	it('enforces 2s ready with diarization coverage and 5s expiry fallback when Kiwy stalls', () => {
		const eng = new TrackAdmissionEngine({
			track: 'remote',
			diarEnabled: true,
			hasBatchCalibrator: false,
		})

		assert.equal(eng.pushPcm(makeTonePcm(1_500)).length, 0)
		assert.equal(eng.pushStreamDelta('第一句话结束了。').length, 0)
		// Advance 2.5s without diarization coverage: must NOT admit yet
		assert.equal(eng.pushPcm(makeSilentPcm(2_500)).length, 0)

		// Diarization catches up past 1.5s -> admits immediately!
		const { proposals: admitted } = eng.onDiarBatch({
			lo: 0,
			hi: msToSamples(2_000),
			activity: [[0, msToSamples(1_500), 'run-1']],
			assignments: [['run-1', '远端-1']],
		})
		assert.equal(admitted.length, 1)
		assert.equal(admitted[0]!.plans[0]!.relativeStarts[0]!.voice, '远端-1')
		assert.ok(admitted[0]!.plans[0]!.relativeStarts[0]!.confidence >= 0.9)

		// Kiwy stalls completely on second sentence -> expires cleanly at 5s as uncovered
		eng.pushPcm(makeTonePcm(1_000))
		eng.pushStreamDelta('第二句没有声纹覆盖。')
		assert.equal(eng.pushPcm(makeSilentPcm(4_500)).length, 0)
		const expired = eng.pushPcm(makeSilentPcm(600))
		assert.equal(expired.length, 1)
		assert.equal(expired[0]!.plans[0]!.relativeStarts[0]!.voice, null)
		assert.ok(expired[0]!.plans[0]!.relativeStarts[0]!.flags.includes('uncovered'))
	})

	it('reproduces mtg-mxxto9qv-85996e6d resume at 90.94s with zero 200ms collapsed windows', () => {
		const startSamples = msToSamples(90_940)
		const eng = new TrackAdmissionEngine({
			track: 'remote',
			initialSample: startSamples,
			diarEnabled: true,
			hasBatchCalibrator: false,
		})

		const admitted = []
		for (let i = 0; i < 3; i++) {
			const blkStart = eng.writtenThrough
			admitted.push(...eng.pushPcm(makeTonePcm(8_000)))
			admitted.push(...eng.pushStreamDelta(`第${i + 1}段完整发言内容结束。`))
			admitted.push(
				...eng.onDiarBatch({
					lo: blkStart,
					hi: eng.writtenThrough,
					activity: [[blkStart, eng.writtenThrough, `r-${i}`]],
					assignments: [[`r-${i}`, `远端-${(i % 2) + 1}`]],
				}).proposals,
			)
			admitted.push(...eng.pushPcm(makeSilentPcm(2_200)))
		}

		const committed = admitted.filter((a) => a.outcome === 'committed')
		assert.equal(committed.length, 3)
		let firstCursor = 0
		const blocks = committed.map((a, idx) => {
			const p = a.plans[0]!
			const first = firstCursor
			firstCursor += p.pieces.length
			return {
				track: 'remote' as const,
				seq: idx + 1,
				region: p.region,
				first,
				pcm: p.pcm,
				pieces: [...p.pieces],
				est: [...p.est],
			}
		})
		const clips = committed.map((a, idx) => {
			const blk = blocks[idx]!
			const p = a.plans[0]!
			return {
				track: 'remote' as const,
				kind: 'cut.auto' as const,
				key: `b-${blk.seq}`,
				basis: `b-${blk.seq}`,
				value: {
					base: [blk.first, blk.first + blk.pieces.length] as [number, number],
					starts: p.relativeStarts.map((s, sIdx) => ({
						at: blk.first + s.at,
						id: `t-${idx + 1}-${sIdx}`,
						voice: s.voice,
						confidence: s.confidence,
						flags: s.flags,
					})),
				},
			}
		})
		const turns = composeTimeline(blocks, clips)
		assert.equal(turns.length, 3)
		for (let i = 0; i < turns.length; i++) {
			const dur = turns[i]!.endMs - turns[i]!.startMs
			assert.ok(dur >= 7_500, `expected real ~8s duration, got ${dur}ms`)
			if (i > 0) assert.ok(turns[i]!.startMs >= turns[i - 1]!.endMs)
		}
		assert.equal(turns[0]!.startMs, 90_940)
		assert.equal(turns[0]!.speaker, '远端-1')
		assert.equal(turns[1]!.speaker, '远端-2')
		assert.equal(turns[2]!.speaker, '远端-1')
	})

	it('never promotes ephemeral silence, fuses split RAW words, partitions shared-receipt spans, and compensates MAI lag', () => {
		const eng = new TrackAdmissionEngine({
			track: 'remote',
			diarEnabled: false,
			hasBatchCalibrator: false,
			maxBlockPieces: 4,
		})
		eng.pushPcm(makeTonePcm(1_000))
		eng.pushStreamDelta('hel')
		eng.pushStreamDelta('lo. next')
		const closed = eng.sealRegion({ advanceRegion: true })
		const committedClosed = closed.filter((c) => c.outcome === 'committed')
		assert.equal(committedClosed.length, 1)
		assert.equal(committedClosed[0]!.plans[0]!.pieces.join(''), 'hello. next')

		// Shared receipt bracket exceeding maxBlockPieces partitions strictly inside [lo, hi]
		const partStart = eng.writtenThrough
		eng.pushPcm(makeTonePcm(1_000))
		eng.pushStreamDelta('one two three. four five')
		const partitioned = eng
			.sealRegion({ advanceRegion: true })
			.filter((c) => c.outcome === 'committed')
		assert.equal(partitioned.length, 2)
		assert.equal(partitioned[0]!.plans[0]!.pieces.join(''), 'one two three. ')
		assert.equal(partitioned[1]!.plans[0]!.pieces.join(''), 'four five')
		assert.ok(partitioned[0]!.plans[0]!.pcm[1] < partStart + 16_000)
		assert.ok(partitioned[1]!.plans[0]!.pcm[0] >= partitioned[0]!.plans[0]!.pcm[1])

		// MAI 1.5s streaming lag + same-receipt proportional partitioning
		const lagEng = new TrackAdmissionEngine({
			track: 'remote',
			diarEnabled: false,
			hasBatchCalibrator: false,
			readyAgeSamples: 0,
		})
		lagEng.pushPcm(makeTonePcm(4_000))
		const voicedEnd = lagEng.writtenThrough
		lagEng.pushPcm(makeSilentPcm(1_000))
		const b1 = lagEng.pushStreamDelta(
			'We should make sure every single automated verification loop runs deterministically before shipping our release to all production users today. Next step',
		)
		assert.equal(b1.length, 1)
		assert.ok(b1[0]!.plans[0]!.pcm[1] < voicedEnd)
		// Admitted cut sample must be undefined so LiveStageProjection preserves 'Next step'
		assert.equal(b1[0]!.admittedCutSample, undefined)

		const b2 = lagEng.pushPcm(makeSilentPcm(4_000)).filter((c) => c.outcome === 'committed')
		assert.equal(b2.length, 1)
		assert.equal(b2[0]!.plans[0]!.pieces.join('').trim(), 'Next step')
		assert.ok(b2[0]!.plans[0]!.pcm[1] <= voicedEnd)
	})

	it('respects diarization coverage in cross-track barrier and snaps unpunctuated CJK cuts to discourse markers', () => {
		const diarEng = new TrackAdmissionEngine({
			track: 'remote',
			diarEnabled: true,
			hasBatchCalibrator: false,
		})
		diarEng.pushPcm(makeTonePcm(2_000))
		assert.equal(diarEng.pushStreamDelta('one two three four five six').length, 0)
		// Barrier arms candidate, but diarization has NOT covered [0, 32_000] yet -> returns []
		assert.equal(diarEng.flushReadyTailForBarrier().length, 0)
		assert.equal(diarEng.pushPcm(makeSilentPcm(2_100)).length, 0)
		const drained = diarEng.onDiarBatch({
			seq: 1,
			lo: 0,
			hi: diarEng.writtenThrough,
			activity: [[0, 32_000, 's0']],
			assignments: [['s0', '远端-1']],
		}).proposals
		assert.equal(drained.length, 1)

		// Unpunctuated Chinese >= 18 semantic units closes on >= 450ms pause, and cap snaps to "对吧" before "然后"
		const cjk1 = new TrackAdmissionEngine({
			track: 'remote',
			diarEnabled: false,
			hasBatchCalibrator: false,
			readyAgeSamples: 0,
		})
		cjk1.pushPcm(makeTonePcm(10_500))
		const part1 =
			'我觉得我们这个方案现在整体上方向是对的但是具体落地的时候还需要把每个模块的边界都梳理得非常清楚才行'
		assert.equal(cjk1.pushStreamDelta(part1).length, 0)
		const pauseEmitted = cjk1.pushPcm(makeSilentPcm(520))
		assert.equal(pauseEmitted.length, 1)
		assert.equal(pauseEmitted[0]!.plans[0]!.pieces.join(''), part1)

		const cjk2 = new TrackAdmissionEngine({
			track: 'remote',
			diarEnabled: false,
			hasBatchCalibrator: false,
			readyAgeSamples: 0,
			maxBlockPieces: 40,
		})
		cjk2.pushPcm(makeTonePcm(3_000))
		assert.equal(
			cjk2.pushStreamDelta('我们先把今天早上开会讨论的几个重点问题复盘一下对吧').length,
			0,
		)
		cjk2.pushPcm(makeSilentPcm(260))
		cjk2.pushPcm(makeTonePcm(3_000))
		const capEmitted = cjk2.pushStreamDelta('然后再决定下周的自动化验证和模型切换要怎么推进')
		assert.equal(capEmitted.length, 1)
		assert.equal(
			capEmitted[0]!.plans[0]!.pieces.join(''),
			'我们先把今天早上开会讨论的几个重点问题复盘一下对吧',
		)
	})

	it('enforces D1 (>22s outage gap -> <=35s unresolved chunks + stream recovery onset cut) and seam dedup safety', () => {
		const eng = new TrackAdmissionEngine({
			track: 'remote',
			diarEnabled: false,
			hasBatchCalibrator: true,
			destinationPolicy: 'cloud_allowed',
		})

		// 23s of voiced speech with zero streaming deltas -> enters outage_gap without emitting cloud batch
		const p23 = eng.pushPcm(makeTonePcm(23_000))
		assert.equal(eng.phase, 'outage_gap')
		assert.equal(p23.length, 0)

		// Reaching 35s cap seals a local 'unresolved' gap chunk!
		const p35 = eng.pushPcm(makeTonePcm(12_500))
		assert.equal(p35.length, 1)
		assert.equal(p35[0]!.outcome, 'unresolved')
		assert.ok(p35[0]!.hiSample >= 32 * TIMELINE_SAMPLE_RATE)

		// Another 6s of voiced speech while still in outage, THEN streaming recovers with first delta!
		eng.pushPcm(makeTonePcm(6_000))
		const recProposals = eng.pushStreamDelta('恢复后的第一句完整的话，可以的。')
		// First proposal settles [W, gapEnd) as unresolved; recovered sentence stays in StreamingTake0!
		assert.equal(recProposals.filter((p) => p.outcome === 'unresolved').length, 1)
		assert.equal(eng.phase, 'streaming_take0')

		// Push 5.2s more audio to reach >= 6s sentence punct trigger and commit '恢复后的第一句完整的话，可以的。'
		const committed1 = [
			...recProposals.filter((p) => p.outcome === 'committed'),
			...eng.pushPcm(makeTonePcm(5_200)),
		].filter((p) => p.outcome === 'committed')
		assert.equal(committed1.length, 1)
		assert.ok(committed1[0]!.committedDisplayText.endsWith('可以的。'))

		// Immediate duplicate overlap at exact seam (+200ms <= 0.8s) is deduped cleanly without entering pending buffer
		eng.pushPcm(makeTonePcm(200))
		const dupAtSeam = eng.pushStreamDelta('可以的。')
		assert.equal(dupAtSeam.length, 0)
		assert.equal(eng.openSpeechStartSample, null)

		// Real repeated confirmation spoken 1.5s later (> 0.8s) MUST NOT be swallowed!
		eng.pushPcm(makeTonePcm(1_500))
		eng.pushStreamDelta('可以的。')
		const sealed = eng.sealRegion().filter((p) => p.outcome === 'committed')
		assert.equal(sealed.length, 1)
		assert.equal(sealed[0]!.committedDisplayText, '可以的。')
	})

	it('integrates D3 pure-streaming no_batch_provider and local_only window cutting with TimelineStore', async () => {
		const tmp = mkdtempSync(join(tmpdir(), 'roso-admit-t1-'))
		try {
			const vault = new WorkspaceVault(tmp)
			const clock = new FakeClock(10_000)
			const rtBus = new RealtimeBus({ clock })
			const pBus = new PipelineBus({ clock })
			const pipelineEvents: PipelineEvent[] = []
			pBus.subscribe('window.settled', 'CalibrationWorkerFSM', (ev) => {
				pipelineEvents.push(ev)
			})
			pBus.subscribe('turns.calibration_skipped', 'TurnLifecycleTracker', (ev) => {
				pipelineEvents.push(ev)
			})
			pBus.subscribe('gap.recorded', 'StopGapRecoveryFSM', (ev) => {
				pipelineEvents.push(ev)
			})

			const store = new TimelineStore({
				vault,
				clock,
				realtimeBus: rtBus,
				pipelineBus: pBus,
				getSessionEpoch: () => 1,
				isRecordingActive: () => true,
			})

			// 1. D3: Pure streaming (no Batch calibrator) -> calibrationStatus='done' + turns.calibration_skipped('no_batch_provider')
			const created1 = vault.createMeeting({ title: 'Pure Streaming', mode: 'remote' })
			store.registerMeetingCommitHooks(created1.id, {
				getMode: () => 'remote',
				isFenceValid: () => true,
				resolveSpeaker: ({ track, voice }) => voice || (track === 'mic' ? '我' : '远端'),
				isEchoBlock: () => false,
			})
			const ctrl = new TrackAdmissionController({
				realtimeBus: rtBus,
				timelineStore: store,
				hasBatchCalibrator: () => false,
			})
			ctrl.initMeeting({
				meetingId: created1.id,
				sessionEpoch: 1,
				captureGeneration: 1,
				mode: 'remote',
				destinationPolicy: 'cloud_allowed',
				initialWatermarks: {
					mic: { region: 0, settledThrough: 0, writtenThrough: 0 },
					remote: { region: 0, settledThrough: 0, writtenThrough: 0 },
				},
			})

			rtBus.publish(
				{
					meetingId: created1.id,
					sessionEpoch: 1,
					type: 'audio.pcm_written',
					payload: {
						track: 'remote',
						pcm16: makeTonePcm(2_000),
						loSample: 0,
						hiSample: 32_000,
						rms: 0.08,
						peak: 0.2,
						speechFrame: true,
						muted: false,
						ambientFloorRms: 0.002,
						liveEgressAllowed: true,
					},
				},
				'AudioIngestFSM',
			)
			rtBus.publish(
				{
					meetingId: created1.id,
					sessionEpoch: 1,
					type: 'stt.delta',
					payload: {
						track: 'remote',
						streamEpoch: 1,
						text: '纯流式无批处理模型直接定稿。',
						audioSample: 32_000,
					},
				},
				'StreamSttFSM',
			)
			ctrl.sealTrackNow(created1.id, 'remote')
			await clock.runToIdle()

			const settledEv = pipelineEvents.find(
				(e) => e.meetingId === created1.id && e.type === 'window.settled',
			)
			assert.ok(settledEv && settledEv.type === 'window.settled')
			assert.equal(settledEv.payload.calibrationStatus, 'done')
			const skippedEv = pipelineEvents.find(
				(e) => e.meetingId === created1.id && e.type === 'turns.calibration_skipped',
			)
			assert.ok(skippedEv && skippedEv.type === 'turns.calibration_skipped')
			assert.equal(skippedEv.payload.reason, 'no_batch_provider')

			// 2. local_only: cuts local acoustic window as unresolved gap for local Kiwy
			const created2 = vault.createMeeting({ title: 'Local Only', mode: 'remote' })
			store.registerMeetingCommitHooks(created2.id, {
				getMode: () => 'remote',
				isFenceValid: () => true,
				resolveSpeaker: () => '远端',
				isEchoBlock: () => false,
			})
			ctrl.initMeeting({
				meetingId: created2.id,
				sessionEpoch: 1,
				captureGeneration: 1,
				mode: 'remote',
				destinationPolicy: 'local_only',
				initialWatermarks: {
					mic: { region: 0, settledThrough: 0, writtenThrough: 0 },
					remote: { region: 0, settledThrough: 0, writtenThrough: 0 },
				},
			})
			rtBus.publish(
				{
					meetingId: created2.id,
					sessionEpoch: 1,
					type: 'audio.pcm_written',
					payload: {
						track: 'remote',
						pcm16: makeTonePcm(8_500),
						loSample: 0,
						hiSample: msToSamples(8_500),
						rms: 0.08,
						peak: 0.2,
						speechFrame: true,
						muted: false,
						ambientFloorRms: 0.002,
						liveEgressAllowed: false,
					},
				},
				'AudioIngestFSM',
			)
			rtBus.publish(
				{
					meetingId: created2.id,
					sessionEpoch: 1,
					type: 'audio.pcm_written',
					payload: {
						track: 'remote',
						pcm16: makeSilentPcm(1_000),
						loSample: msToSamples(8_500),
						hiSample: msToSamples(9_500),
						rms: 0,
						peak: 0,
						speechFrame: false,
						muted: false,
						ambientFloorRms: 0.002,
						liveEgressAllowed: false,
					},
				},
				'AudioIngestFSM',
			)
			await clock.runToIdle()
			const gapEv = pipelineEvents.find(
				(e) => e.meetingId === created2.id && e.type === 'gap.recorded',
			)
			assert.ok(gapEv && gapEv.type === 'gap.recorded')
			assert.equal(gapEv.payload.destinationPolicy, 'local_only')

			ctrl.dispose()
			vault.close()
		} finally {
			rmSync(tmp, { recursive: true, force: true })
		}
	})
})
