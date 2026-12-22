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
		assert.equal(closed.length, 2)
		assert.equal(closed[0]!.block.pieces.join(''), 'hello. ')
		assert.equal(closed[1]!.block.pieces.join(''), 'next')
		// Shared bracket partitioned strictly inside [0, 16000]: residual has positive non-collapsed span
		assert.ok(closed[0]!.block.pcm[1] < 16_000)
		assert.ok(closed[1]!.block.pcm[0] >= closed[0]!.block.pcm[1])
		assert.ok(closed[1]!.block.pcm[1] > closed[1]!.block.pcm[0])
		for (const b of closed) {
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
		assert.equal(pausedBatches[0]!.block.pieces.join(''), 'One.')
		const expectedNextFirst = pausedBatches[0]!.block.pieces.length
		cap2.pushPcm(makeTonePcm(1_000))
		cap2.pushStableText('Two.')
		const resumedBatches = cap2.closeRegion()
		assert.equal(resumedBatches.length, 1)
		assert.equal(resumedBatches[0]!.block.first, expectedNextFirst)
	})
})
