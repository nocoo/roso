import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { composeTimeline, msToSamples, proposeBlockCuts, TIMELINE_SAMPLE_RATE } from './timeline.ts'
import { TrackCaptureController } from './trackCapture.ts'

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

describe('TrackCaptureController', () => {
	it('produces identical voiced brackets regardless of incoming PCM packet partitioning', () => {
		const runWithChunkMs = (chunkMs: number) => {
			let seq = 0
			const cap = new TrackCaptureController({
				track: 'remote',
				diarizationEnabled: false,
				nextBlockSeq: () => ++seq,
			})
			// 2s speech + 3s silence
			const full = new Int16Array(msToSamples(5_000))
			full.set(makeTonePcm(2_000), 0)
			full.set(makeSilentPcm(3_000), msToSamples(2_000))

			const admitted = []
			const step = msToSamples(chunkMs)
			let sentText = false
			for (let offset = 0; offset < full.length; offset += step) {
				const slice = full.subarray(offset, Math.min(full.length, offset + step))
				admitted.push(...cap.pushPcm(slice))
				if (!sentText && cap.totalSamples >= msToSamples(2_000)) {
					sentText = true
					admitted.push(...cap.pushStableText('测试分包无关性。'))
				}
			}
			return admitted
		}

		const a10 = runWithChunkMs(10)
		const a20 = runWithChunkMs(20)
		const a100 = runWithChunkMs(100)
		assert.equal(a10.length, 1)
		assert.deepEqual(a10[0]!.block.pcm, a20[0]!.block.pcm)
		assert.deepEqual(a10[0]!.block.pcm, a100[0]!.block.pcm)
		assert.deepEqual(a10[0]!.block.est, a100[0]!.block.est)
	})

	it('enforces 2s ready with diarization coverage and 5s expiry fallback when Kiwy stalls', () => {
		let seq = 0
		const cap = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: true,
			nextBlockSeq: () => ++seq,
		})

		// 1.5s speech + sentence delta
		assert.equal(cap.pushPcm(makeTonePcm(1_500)).length, 0)
		assert.equal(cap.pushStableText('第一句话结束了。').length, 0)

		// Advance 2.5s without diarization coverage: must NOT admit yet because D < bracketEnd
		assert.equal(cap.pushPcm(makeSilentPcm(2_500)).length, 0)
		assert.ok(cap.getResidualCaption()?.confirmedText.includes('第一句话结束了。'))

		// Diarization catches up past 1.5s -> admits immediately!
		const admitted = cap.pushDiarBatch({
			lo: 0,
			hi: msToSamples(2_000),
			activity: [[0, msToSamples(1_500), 'run-1']],
			assignments: [['run-1', '远端-1']],
		})
		assert.equal(admitted.length, 1)
		assert.equal(admitted[0]!.residualCaption, null)

		let cutId = 0
		const plan = proposeBlockCuts({
			block: admitted[0]!.block,
			diar: admitted[0]!.diar,
			voicedSpans: admitted[0]!.voicedSpans,
			allocateId: () => `c-${++cutId}`,
		})
		assert.equal(plan.starts[0]!.voice, '远端-1')
		assert.ok(plan.starts[0]!.confidence >= 0.9)

		// Now Kiwy stalls completely on a second sentence -> expires cleanly at 5s as unknown/uncovered
		cap.pushPcm(makeTonePcm(1_000))
		cap.pushStableText('第二句没有声纹覆盖。')
		assert.equal(cap.pushPcm(makeSilentPcm(4_500)).length, 0)
		const expired = cap.pushPcm(makeSilentPcm(600))
		assert.equal(expired.length, 1)
		const expPlan = proposeBlockCuts({
			block: expired[0]!.block,
			diar: expired[0]!.diar,
			voicedSpans: expired[0]!.voicedSpans,
			allocateId: () => `c-${++cutId}`,
		})
		assert.equal(expPlan.starts[0]!.voice, null)
		assert.ok(expPlan.starts[0]!.flags.includes('uncovered'))
		assert.ok(expPlan.starts[0]!.confidence <= 0.69)
	})

	it('reproduces mtg-mxxto9qv-85996e6d resume at 90.94s with zero 200ms collapsed windows', () => {
		let seq = 0
		const startSamples = msToSamples(90_940)
		const cap = new TrackCaptureController({
			track: 'remote',
			initialSamples: startSamples,
			diarizationEnabled: true,
			nextBlockSeq: () => ++seq,
		})

		const admitted = []
		for (let i = 0; i < 3; i++) {
			const blkStart = cap.totalSamples
			admitted.push(...cap.pushPcm(makeTonePcm(8_000)))
			admitted.push(...cap.pushStableText(`第${i + 1}段完整发言内容结束。`))
			admitted.push(
				...cap.pushDiarBatch({
					lo: blkStart,
					hi: cap.totalSamples,
					activity: [[blkStart, cap.totalSamples, `r-${i}`]],
					assignments: [[`r-${i}`, `远端-${(i % 2) + 1}`]],
				}),
			)
			admitted.push(...cap.pushPcm(makeSilentPcm(2_200)))
		}

		assert.equal(admitted.length, 3)
		let cid = 0
		const blocks = admitted.map((a) => a.block)
		const clips = admitted.map((a) => ({
			track: 'remote' as const,
			kind: 'cut.auto' as const,
			key: `b-${a.block.seq}`,
			basis: `b-${a.block.seq}`,
			value: proposeBlockCuts({
				block: a.block,
				diar: a.diar,
				voicedSpans: a.voicedSpans,
				allocateId: () => `t-${++cid}`,
			}),
		}))
		const turns = composeTimeline(blocks, clips)
		assert.equal(turns.length, 3)
		for (let i = 0; i < turns.length; i++) {
			const dur = turns[i]!.endMs - turns[i]!.startMs
			assert.ok(dur >= 7_500, `expected real ~8s duration, got ${dur}ms`)
			if (i > 0) {
				assert.ok(
					turns[i]!.startMs >= turns[i - 1]!.endMs,
					'turns must be monotonic non-overlapping',
				)
			}
		}
		assert.equal(turns[0]!.startMs, 90_940)
		assert.equal(turns[0]!.speaker, '远端-1')
		assert.equal(turns[1]!.speaker, '远端-2')
		assert.equal(turns[2]!.speaker, '远端-1')
	})

	it('never promotes ephemeral hypothesis on timeout or region close and preserves committed text', () => {
		let seq = 0
		const cap = new TrackCaptureController({
			track: 'mic',
			diarizationEnabled: false,
			nextBlockSeq: () => ++seq,
		})
		cap.pushPcm(makeTonePcm(1_000))
		cap.setHypothesis('尚未确认的草稿内容')
		assert.equal(cap.getResidualCaption()?.hypothesisText, '尚未确认的草稿内容')
		// Waiting 10s must NEVER emit hypothesis as committed Take 0
		assert.equal(cap.pushPcm(makeSilentPcm(10_000)).length, 0)
		assert.equal(cap.closeRegion().length, 0)
		assert.equal(cap.getResidualCaption(), null)
		assert.equal(cap.currentRegion, 1)
		assert.equal(cap.totalSamples, 11 * TIMELINE_SAMPLE_RATE)
	})

	it('preserves exact RAW words across split chunks, partitions shared receipt brackets, and enforces piece bounds', () => {
		let seq = 0
		const cap = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: false,
			maxBlockPieces: 4,
			nextBlockSeq: () => ++seq,
		})
		cap.pushPcm(makeTonePcm(1_000))
		cap.pushStableText('hel')
		cap.pushStableText('lo. next')
		const closed = cap.closeRegion()
		assert.equal(closed.length, 1)
		assert.equal(closed[0]!.block.pieces.join(''), 'hello. next')

		// Shared receipt bracket exceeding maxBlockPieces partitions strictly inside [lo, hi] without collapse
		const partStart = cap.totalSamples
		cap.pushPcm(makeTonePcm(1_000))
		cap.pushStableText('one two three. four five')
		const partitioned = cap.closeRegion()
		assert.equal(partitioned.length, 2)
		assert.equal(partitioned[0]!.block.pieces.join(''), 'one two three. ')
		assert.equal(partitioned[1]!.block.pieces.join(''), 'four five')
		assert.ok(partitioned[0]!.block.pcm[1] < partStart + 16_000)
		assert.ok(partitioned[1]!.block.pcm[0] >= partitioned[0]!.block.pcm[1])
		assert.ok(partitioned[1]!.block.pcm[1] > partitioned[1]!.block.pcm[0])
		for (const b of partitioned) {
			for (const [eLo, eHi] of b.block.est) {
				assert.ok(eLo >= b.block.pcm[0] && eHi <= b.block.pcm[1] && eHi >= eLo)
			}
		}

		// Punctuation after > maxBlockPieces still caps each emitted block at maxBlockPieces
		cap.pushPcm(makeTonePcm(2_000))
		cap.pushStableText('one two three four five six.')
		cap.pushPcm(makeSilentPcm(2_200))
		const bounded = cap.closeRegion()
		assert.ok(bounded.every((b) => b.block.pieces.length <= 4))

		// "One." followed by standalone space delta then pause must NEVER emit a whitespace-only block or piece hole
		let seq2 = 0
		const cap2 = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: false,
			nextBlockSeq: () => ++seq2,
		})
		cap2.pushPcm(makeTonePcm(1_000))
		cap2.pushStableText('One.')
		cap2.pushStableText(' ')
		const pausedBatches = cap2.closeRegion()
		assert.equal(pausedBatches.length, 1)
		assert.equal(pausedBatches[0]!.block.first, 0)
		assert.equal(pausedBatches[0]!.block.pieces.join('').trim(), 'One.')
		const expectedNextFirst = pausedBatches[0]!.block.pieces.length
		cap2.pushPcm(makeTonePcm(1_000))
		cap2.pushStableText('Two.')
		const resumedBatches = cap2.closeRegion()
		assert.equal(resumedBatches.length, 1)
		assert.equal(resumedBatches[0]!.block.first, expectedNextFirst)
	})

	it('rejects replayed/future batches, preserves forward gaps, accepts frontier assignments, and isolates reconnect voices', () => {
		let seq = 0
		const cap = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: true,
			nextBlockSeq: () => ++seq,
		})
		cap.advanceDiarObserverEpoch()
		cap.pushPcm(makeTonePcm(2_000)) // samplesWritten = 32_000
		cap.pushStableText('第一句正常测试。')

		// Future batch beyond samplesWritten MUST be rejected without pre-covering unsent audio
		assert.equal(
			cap.pushDiarBatch({
				seq: 1,
				lo: 0,
				hi: 48_000,
				activity: [[0, 48_000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			}).length,
			0,
		)
		assert.equal(cap.diarFrontierSamples, 0)

		// Valid seq=1 covers 0..24000 with voice=null initially, then in-order assignment-only update (lo==hi) assigns 远端-1
		assert.equal(
			cap.pushDiarBatch({
				seq: 1,
				lo: 0,
				hi: 24_000,
				activity: [[0, 24_000, 'e0:s0']],
				assignments: [['e0:s0', null]],
			}).length,
			0,
		)
		// Replay of seq=1 MUST be rejected before state mutation (must NOT fabricate simultaneous overlap!)
		assert.equal(
			cap.pushDiarBatch({
				seq: 1,
				lo: 0,
				hi: 24_000,
				activity: [[0, 24_000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			}).length,
			0,
		)
		// Valid seq=2 assignment-only update at frontier lo==hi==24_000
		assert.equal(
			cap.pushDiarBatch({
				seq: 2,
				lo: 24_000,
				hi: 24_000,
				activity: [],
				assignments: [['e0:s0', '远端-1']],
			}).length,
			0,
		)
		// Valid seq=3 with a forward gap (28_000..32_000) leaves 24_000..28_000 honestly uncovered (28k/32k = 87.5% < 90%)
		cap.pushPcm(makeSilentPcm(2_200))
		assert.equal(
			cap.pushDiarBatch({
				seq: 3,
				lo: 28_000,
				hi: 32_000,
				activity: [[28_000, 32_000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			}).length,
			0,
		)
		// Expires cleanly at 5s with the forward gap flagged 'uncovered' and ZERO false overlap from the dropped replay
		const admitted1 = cap.pushPcm(makeSilentPcm(3_000))
		assert.equal(admitted1.length, 1)
		let cid = 0
		const plan1 = proposeBlockCuts({
			block: admitted1[0]!.block,
			diar: admitted1[0]!.diar,
			voicedSpans: admitted1[0]!.voicedSpans,
			allocateId: () => `c-${++cid}`,
		})
		assert.equal(plan1.starts[0]!.overlap, undefined)
		assert.deepEqual(admitted1[0]!.diar?.covered, [
			[0, 24_000],
			[28_000, 32_000],
		])
		assert.equal(plan1.starts[0]!.voice, null)

		// Now verify contiguous in-order assignment-only update (lo==hi) resolves '远端-1' cleanly at 2s
		const contStart = cap.totalSamples
		cap.pushPcm(makeTonePcm(1_000))
		const contEnd = cap.totalSamples
		cap.pushStableText('连续覆盖验证。')
		cap.pushPcm(makeSilentPcm(2_200))
		assert.equal(
			cap.pushDiarBatch({
				seq: 4,
				lo: contStart,
				hi: contEnd,
				activity: [[contStart, contEnd, 'e0:s0']],
				assignments: [['e0:s0', null]],
			}).length,
			1,
		)
		// In-order assignment-only update at exact frontier lo==hi==contEnd
		assert.equal(
			cap.pushDiarBatch({
				seq: 5,
				lo: contEnd,
				hi: contEnd,
				activity: [],
				assignments: [['e0:s0', '远端-1']],
			}).length,
			0,
		)
		const c2Start = cap.totalSamples
		cap.pushPcm(makeTonePcm(1_000))
		const c2End = cap.totalSamples
		cap.pushStableText('已分配声纹。')
		cap.pushPcm(makeSilentPcm(2_200))
		const admitted1b = cap.pushDiarBatch({
			seq: 6,
			lo: c2Start,
			hi: c2End,
			activity: [[c2Start, c2End, 'e0:s0']],
			assignments: [],
		})
		assert.equal(admitted1b.length, 1)
		const plan1b = proposeBlockCuts({
			block: admitted1b[0]!.block,
			diar: admitted1b[0]!.diar,
			voicedSpans: admitted1b[0]!.voicedSpans,
			allocateId: () => `c-${++cid}`,
		})
		assert.equal(plan1b.starts[0]!.voice, '远端-1')
		assert.equal(plan1b.starts[0]!.overlap, undefined)

		// Simulate WS reconnect / reset_ok: new verifier restarts at seq=1 and mints '远端-1' for a stranger
		cap.advanceDiarObserverEpoch()
		const reconnectStart = cap.totalSamples
		cap.pushPcm(makeTonePcm(1_500))
		const speechEnd = cap.totalSamples
		cap.pushStableText('重连后的新说话人发言。')
		cap.pushPcm(makeSilentPcm(2_200))
		const admitted2 = cap.pushDiarBatch({
			seq: 1,
			lo: reconnectStart,
			hi: speechEnd,
			activity: [[reconnectStart, speechEnd, 'e0:s0']],
			assignments: [['e0:s0', '远端-1']],
		})
		assert.equal(admitted2.length, 1)
		const plan2 = proposeBlockCuts({
			block: admitted2[0]!.block,
			diar: admitted2[0]!.diar,
			voicedSpans: admitted2[0]!.voicedSpans,
			allocateId: () => `c-${++cid}`,
		})
		// Must allocate a fresh speaker ID ('远端-2') so prior '远端-1' overrides never transfer to a stranger!
		assert.equal(plan2.starts[0]!.voice, '远端-2')

		// Revoking an active run's voice (including via assignment-only lo==hi batch) clears cached speakerHint immediately
		cap.setHypothesis('正在进行的发言草稿')
		assert.equal(cap.getResidualCaption()?.speakerHint, '远端-2')
		assert.equal(
			cap.pushDiarBatch({
				seq: 2,
				lo: speechEnd,
				hi: speechEnd,
				activity: [],
				assignments: [['e0:s0', null]],
			}).length,
			0,
		)
		assert.equal(cap.getCurrentSpeakerHint(), null)
		assert.equal(cap.getResidualCaption()?.speakerHint, null)

		// Combined vs split packetization in BOTH temporal orders (R3 #1 & R4 #1):
		// Order A: C solo [16k..24k) THEN A+B revoke [24k..32k) -> null
		// Order B: A+B revoke [16k..24k) THEN C solo [24k..32k) -> '远端-1'
		const runPeerRevoke = (order: 'c_then_ab' | 'ab_then_c', combined: boolean) => {
			let s = 0
			const c = new TrackCaptureController({
				track: 'remote',
				diarizationEnabled: true,
				nextBlockSeq: () => ++s,
			})
			c.advanceDiarObserverEpoch()
			c.pushPcm(makeTonePcm(4_000))
			c.setHypothesis('同行撤销测试')
			c.pushDiarBatch({
				seq: 1,
				lo: 0,
				hi: 16_000,
				activity: [[0, 16_000, 'e0:s2']],
				assignments: [
					['e0:s0', '远端-1'],
					['e0:s1', '远端-1'],
					['e0:s2', '远端-1'],
				],
			})
			assert.equal(c.getCurrentSpeakerHint(), '远端-1')
			if (order === 'c_then_ab') {
				if (combined) {
					c.pushDiarBatch({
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
					})
				} else {
					c.pushDiarBatch({
						seq: 2,
						lo: 16_000,
						hi: 24_000,
						activity: [[16_000, 24_000, 'e0:s2']],
						assignments: [['e0:s2', '远端-1']],
					})
					c.pushDiarBatch({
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
					})
				}
			} else {
				if (combined) {
					c.pushDiarBatch({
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
					})
				} else {
					c.pushDiarBatch({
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
					})
					c.pushDiarBatch({
						seq: 3,
						lo: 24_000,
						hi: 32_000,
						activity: [[24_000, 32_000, 'e0:s2']],
						assignments: [['e0:s2', '远端-1']],
					})
				}
			}
			return c.getResidualCaption()?.speakerHint ?? null
		}
		assert.equal(runPeerRevoke('c_then_ab', true), null)
		assert.equal(runPeerRevoke('c_then_ab', false), null)
		assert.equal(runPeerRevoke('ab_then_c', true), '远端-1')
		assert.equal(runPeerRevoke('ab_then_c', false), '远端-1')

		// Three-interval case (R5 #1): A+B overlap [16k..24k) -> C solo [24k..32k) -> A solo [32k..40k)
		// Revocation applies ONCE at overlap; A's later solo interval must NOT replay peer revocation against C
		const runThreeInterval = (combined: boolean) => {
			let s = 0
			const c = new TrackCaptureController({
				track: 'remote',
				diarizationEnabled: true,
				nextBlockSeq: () => ++s,
			})
			c.advanceDiarObserverEpoch()
			c.pushPcm(makeTonePcm(4_000))
			c.setHypothesis('三段回放测试')
			c.pushDiarBatch({
				seq: 1,
				lo: 0,
				hi: 16_000,
				activity: [[0, 16_000, 'e0:s2']],
				assignments: [
					['e0:s0', '远端-1'],
					['e0:s1', '远端-1'],
					['e0:s2', '远端-1'],
				],
			})
			if (combined) {
				c.pushDiarBatch({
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
				})
			} else {
				c.pushDiarBatch({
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
				})
				c.pushDiarBatch({
					seq: 3,
					lo: 32_000,
					hi: 40_000,
					activity: [[32_000, 40_000, 'e0:s0']],
					assignments: [['e0:s0', null]],
				})
			}
			return c.getResidualCaption()?.speakerHint ?? null
		}
		assert.equal(runThreeInterval(true), '远端-1')
		assert.equal(runThreeInterval(false), '远端-1')

		// Four-interval case (R6 #1): A,B,C=V and D=W; A+D, B+D (unrelated overlaps) -> C solo -> A+B (real conflict)
		// Unrelated A+D / B+D overlaps must NOT prematurely consume A/B's revocation before A+B conflicts
		const runFourInterval = (combined: boolean) => {
			let s = 0
			const c = new TrackCaptureController({
				track: 'remote',
				diarizationEnabled: true,
				nextBlockSeq: () => ++s,
			})
			c.advanceDiarObserverEpoch()
			c.pushPcm(makeTonePcm(4_000))
			c.setHypothesis('四段同行冲突测试')
			c.pushDiarBatch({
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
			})
			if (combined) {
				c.pushDiarBatch({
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
				})
			} else {
				c.pushDiarBatch({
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
				})
				c.pushDiarBatch({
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
				})
			}
			return c.getResidualCaption()?.speakerHint ?? null
		}
		assert.equal(runFourInterval(true), null)
		assert.equal(runFourInterval(false), null)
	})

	it('keeps open tail growing across mid-sentence deltas/short pauses and compensates MAI streaming lag cleanly', () => {
		let seq = 0
		const cap = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: true,
			nextBlockSeq: () => ++seq,
		})
		cap.advanceDiarObserverEpoch()

		// Continuous speech across 6s with a 500ms breath pause and mid-sentence deltas (NO 1-word shard!)
		cap.pushPcm(makeTonePcm(4_000))
		assert.equal(cap.pushStableText("And it's going to become the big focus next").length, 0)
		cap.pushPcm(makeSilentPcm(500))
		cap.pushPcm(makeTonePcm(1_500))
		assert.equal(cap.pushStableText(' year. ').length, 0)
		// Still open in live residual caption (<18 words, <10s, speaker keeps going immediately!)
		assert.ok(cap.getResidualCaption()?.confirmedText.includes('focus next year.'))

		// Speaker adds second sentence reaching >= 18 words -> closes cleanly at sentence end!
		cap.pushPcm(makeTonePcm(4_500))
		cap.pushStableText('Now the labs are understanding that and building agent loops every day.')
		const speechEnd = cap.totalSamples
		cap.pushPcm(makeSilentPcm(2_200))
		const emitted = cap.pushDiarBatch({
			seq: 1,
			lo: 0,
			hi: speechEnd,
			activity: [[0, speechEnd, 'e0:s0']],
			assignments: [['e0:s0', '远端-1']],
		})
		assert.equal(emitted.length, 1)
		assert.equal(
			emitted[0]!.block.pieces.join('').trim(),
			"And it's going to become the big focus next year. Now the labs are understanding that and building agent loops every day.",
		)

		// Now simulate MAI 1.5s streaming lag: speech ends at speechEnd2, silence runs 1.5s, THEN final words arrive
		const s2Start = cap.totalSamples
		cap.pushPcm(makeTonePcm(3_000))
		const s2VoicedEnd = cap.totalSamples
		cap.pushPcm(makeSilentPcm(1_500)) // 1.5s silence BEFORE MAI delivers text!
		cap.pushStableText('What do you guys think?')
		cap.pushPcm(makeSilentPcm(2_200))
		const emitted2 = cap.pushDiarBatch({
			seq: 2,
			lo: speechEnd,
			hi: cap.totalSamples,
			activity: [[s2Start, s2VoicedEnd, 'e0:s0']],
			assignments: [['e0:s0', '远端-1']],
		})
		assert.equal(emitted2.length, 1)
		// Bracket MUST snap onto the real voiced interval [s2Start, s2VoicedEnd], NOT land in pure silence!
		assert.ok(emitted2[0]!.block.pcm[0] >= s2Start)
		assert.ok(emitted2[0]!.block.pcm[1] <= s2VoicedEnd + 320)
		const p2 = proposeBlockCuts({
			block: emitted2[0]!.block,
			diar: emitted2[0]!.diar,
			voicedSpans: emitted2[0]!.voicedSpans,
			allocateId: () => 't-lag',
		})
		assert.equal(p2.starts[0]!.voice, '远端-1')
	})

	it('partitions lag-adjusted voiced span across same-receipt residual pieces without pushing trailing fragment into silence', () => {
		// Reproduces P1 #4: 4s speech + 1s silence -> one receipt containing long sentence + trailing fragment
		let nextSeq = 0
		const cap = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: false,
			readyAgeSamples: 0,
			nextBlockSeq: () => ++nextSeq,
		})

		cap.pushPcm(makeTonePcm(4_000)) // [0, 64_000) voiced
		const voicedEnd = cap.totalSamples // 64_000
		cap.pushPcm(makeSilentPcm(1_000)) // [64_000, 80_000) silence before lagged receipt

		// Single MAI receipt delivers a long sentence (>=18 units) PLUS a trailing fragment
		const b1 = cap.pushStableText(
			'We should make sure every single automated verification loop runs deterministically before shipping our release to all production users today. Next step',
		)
		assert.equal(b1.length, 1)
		// First block MUST share the [0, 64_000) voiced span instead of monopolizing all of it
		assert.ok(b1[0]!.block.pcm[1] < voicedEnd)

		// Further silence closes the trailing fragment — it MUST remain inside the [0, 64_000) voiced window!
		const b2 = cap.pushPcm(makeSilentPcm(4_000))
		assert.equal(b2.length, 1)
		assert.equal(b2[0]!.block.pieces.join('').trim(), 'Next step')
		assert.ok(b2[0]!.block.pcm[0] < voicedEnd)
		assert.ok(b2[0]!.block.pcm[1] <= voicedEnd)
	})

	it('cross-track barrier arms tail without bypassing diarization coverage or expiry checks', () => {
		// Reproduces P1 #3: 6 remote words at age 0 with empty diar coverage must NOT seal immediately on barrier
		let nextSeq = 0
		const cap = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: true,
			nextBlockSeq: () => ++nextSeq,
		})

		cap.pushPcm(makeTonePcm(2_000))
		assert.equal(cap.pushStableText('one two three four five six').length, 0)

		// Barrier arms candidate, but diarization has NOT covered [0, 32_000] yet -> MUST return []!
		const immediate = cap.flushTailForCrossTrackBarrier()
		assert.equal(immediate.length, 0)

		// Advancing 2.1s without diarization STILL must NOT seal before expireAge (5s) -> MUST return []!
		assert.equal(cap.pushPcm(makeSilentPcm(2_100)).length, 0)

		// Once diarization covers the window and readyAge (2s) elapsed, normal drain seals it with full speaker evidence!
		const drained = cap.pushDiarBatch({
			seq: 1,
			lo: 0,
			hi: cap.totalSamples,
			activity: [[0, 32_000, 'e0:s0']],
			assignments: [['e0:s0', '远端-1']],
		})
		assert.equal(drained.length, 1)
		assert.equal(drained[0]!.diar?.assignments.length, 1)
	})

	it('closes unpunctuated Chinese speech at acoustic pauses/ATD and avoids blind mid-word cuts at cap', () => {
		let seq = 0
		const cap = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: false,
			readyAgeSamples: 0,
			nextBlockSeq: () => ++seq,
		})

		// 1. Unpunctuated Chinese >= 40 chars (>= 18 semantic units) followed by a 500ms acoustic pause closes cleanly
		// without waiting until the 120-piece hard cap or 1.8s long-pause cap.
		cap.pushPcm(makeTonePcm(10_500))
		const part1 =
			'我觉得我们这个方案现在整体上方向是对的但是具体落地的时候还需要把每个模块的边界都梳理得非常清楚才行'
		assert.equal(cap.pushStableText(part1).length, 0)
		const pauseEmitted = cap.pushPcm(makeSilentPcm(520))
		assert.equal(
			pauseEmitted.length,
			1,
			'unpunctuated Chinese >= 18 units should close on a >=450ms pause',
		)
		assert.equal(pauseEmitted[0]!.block.pieces.join(''), part1)

		// 2. Unpunctuated Chinese reaching >= 40 chars with an ATD turn_end signal closes immediately
		cap.pushPcm(makeTonePcm(8_000))
		const part2 =
			'另外就是我们在做自动化验证的时候一定要把真实会议里的双轨音频和说话人切分都覆盖进去不要只看单测对吧'
		cap.pushAtdTurnEnd(cap.totalSamples)
		const atdEmitted = cap.pushStableText(part2)
		assert.equal(
			atdEmitted.length,
			1,
			'unpunctuated Chinese >= 18 units should close when ATD signals turn_end',
		)
		assert.equal(atdEmitted[0]!.block.pieces.join(''), part2)

		// 3. Continuous unpunctuated Chinese hitting maxBlockPieces chooses an internal acoustic pause / discourse boundary
		// instead of slicing blindly mid-word at piece 120.
		let seq2 = 0
		const cap2 = new TrackCaptureController({
			track: 'remote',
			diarizationEnabled: false,
			readyAgeSamples: 0,
			maxBlockPieces: 40,
			nextBlockSeq: () => ++seq2,
		})
		// First chunk: 24 chars ending cleanly at "对吧" followed by a 260ms pause, then 22 more chars starting with "然后"
		cap2.pushPcm(makeTonePcm(3_000))
		assert.equal(
			cap2.pushStableText('我们先把今天早上开会讨论的几个重点问题复盘一下对吧').length,
			0,
		)
		cap2.pushPcm(makeSilentPcm(260))
		cap2.pushPcm(makeTonePcm(3_000))
		const capEmitted = cap2.pushStableText('然后再决定下周的自动化验证和模型切换要怎么推进')
		assert.equal(capEmitted.length, 1)
		const cutText = capEmitted[0]!.block.pieces.join('')
		assert.equal(
			cutText,
			'我们先把今天早上开会讨论的几个重点问题复盘一下对吧',
			'cap cut should snap to internal acoustic pause + discourse marker instead of slicing at maxBlockPieces',
		)
	})
})
