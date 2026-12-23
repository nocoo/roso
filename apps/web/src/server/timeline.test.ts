import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TranscriptTurn } from '../shared/types.ts'
import {
	computeClipBasis,
	computeCutConfidence,
	composeTimeline,
	composeTimelineWithDiagnostics,
	type DiarSnapshot,
	estimatePieceSpans,
	type MediaBlock,
	msToSamples,
	planContinuousTrackCuts,
	proposeBlockCuts,
	type SampleSpan,
	sweepAcousticWindow,
	synthesizeTimelineFromLegacyTurns,
	TIMELINE_SAMPLE_RATE,
	type TimelineClip,
	tokenizeLosslessPieces,
} from './timeline.ts'

function permutations<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [[...items]]
	const out: T[][] = []
	for (let i = 0; i < items.length; i++) {
		const head = items[i]!
		const rest = [...items.slice(0, i), ...items.slice(i + 1)]
		for (const tail of permutations(rest)) {
			out.push([head, ...tail])
		}
	}
	return out
}

describe('NLE pure timeline engine', () => {
	it('tokenizes text losslessly and keeps punctuation attached to its host piece', () => {
		const samples = [
			'可以吗？可以。',
			'Hello, world! Check WorkIQ (v2.1) now.',
			'我们用 沃克IQ 查一下，没问题吧？是的！',
			'“真的吗？”「嗯！」',
			'……？！',
			'emoji 🚀 test!',
		]
		for (const raw of samples) {
			const pieces = tokenizeLosslessPieces(raw)
			assert.equal(pieces.join(''), raw)
		}
		const qa = tokenizeLosslessPieces('可以吗？可以。')
		assert.deepEqual(qa, ['可', '以', '吗？', '可', '以。'])
		assert.ok(!qa.includes('？'), 'question mark must stay attached to host')
	})

	it('distributes piece timestamps over voiced islands excluding silent gaps', () => {
		const pieces = tokenizeLosslessPieces('你好世界')
		const voiced: SampleSpan[] = [
			[0, 16_000], // 0-1s
			[48_000, 64_000], // 3-4s (2s silence gap in between)
		]
		const spans = estimatePieceSpans(pieces, voiced, [0, 64_000])
		assert.equal(spans.length, 4)
		assert.equal(spans[0]![0], 0)
		assert.equal(spans[1]![1], 16_000)
		assert.equal(spans[2]![0], 48_000)
		assert.equal(spans[3]![1], 64_000)
		for (let i = 1; i < spans.length; i++) {
			assert.ok(spans[i]![0] >= spans[i - 1]![1])
		}
	})

	it('separates simultaneous overlap from sequential distinct speakers in acoustic sweep', () => {
		const sequentialDiar: DiarSnapshot = {
			covered: [[0, 32_000]],
			activity: [
				[0, 14_400, 'r1'],
				[17_600, 32_000, 'r2'],
			],
			assignments: [
				['r1', 'v-A'],
				['r2', 'v-B'],
			],
		}
		const seqSweep = sweepAcousticWindow([0, 32_000], sequentialDiar, [[0, 32_000]])
		assert.equal(seqSweep.simultaneousSamples, 0)
		assert.deepEqual([...seqSweep.distinctCleanVoices].sort(), ['v-A', 'v-B'])

		const overlapDiar: DiarSnapshot = {
			covered: [[0, 32_000]],
			activity: [
				[0, 20_000, 'r1'],
				[12_000, 32_000, 'r2'],
			],
			assignments: [
				['r1', 'v-A'],
				['r2', 'v-B'],
			],
		}
		const ovSweep = sweepAcousticWindow([0, 32_000], overlapDiar, [[0, 32_000]])
		assert.equal(ovSweep.simultaneousSamples, 8_000)
		assert.equal(ovSweep.soleVoiceSamples.get('v-A'), 12_000)
		assert.equal(ovSweep.soleVoiceSamples.get('v-B'), 12_000)
	})

	it('computes deterministic confidence scores and caps uncertain seams at 0.69', () => {
		const cleanSweep = sweepAcousticWindow(
			[0, 8_000],
			{
				covered: [[0, 8_000]],
				activity: [[0, 8_000, 'r1']],
				assignments: [['r1', 'v-A']],
			},
			[[0, 8_000]],
		)
		const clean = computeCutConfidence({
			left: cleanSweep,
			right: cleanSweep,
			aligned: false,
			hasPunct: true,
			hasPauseGap: false,
			isKnownSingleSource: false,
			ambiguous: false,
			mixed: false,
		})
		assert.equal(clean.confidence, 0.95)
		assert.deepEqual(clean.flags, [])

		const lowMarginSweep = sweepAcousticWindow(
			[0, 10_000],
			{
				covered: [[0, 10_000]],
				activity: [
					[0, 6_000, 'r1'],
					[6_000, 10_000, 'r2'],
				],
				assignments: [
					['r1', 'v-A'],
					['r2', 'v-B'],
				],
			},
			[[0, 10_000]],
		)
		const lowMargin = computeCutConfidence({
			left: cleanSweep,
			right: lowMarginSweep,
			aligned: false,
			hasPunct: false,
			hasPauseGap: false,
			isKnownSingleSource: false,
			ambiguous: false,
			mixed: false,
		})
		// C=1, M=(6000-4000)/10000=0.2, O=0, P=0, T=0 => 0.35 + 0.07 + 0.15 = 0.57
		assert.equal(lowMargin.confidence, 0.57)
		assert.ok(lowMargin.flags.includes('low_margin'))
		assert.ok(lowMargin.flags.includes('no_punct'))

		const singleMic = computeCutConfidence({
			left: null,
			right: sweepAcousticWindow([0, 8_000], null, [[0, 8_000]]),
			aligned: false,
			hasPunct: true,
			hasPauseGap: false,
			isKnownSingleSource: true,
			ambiguous: false,
			mixed: false,
		})
		assert.equal(singleMic.confidence, 0.95)
	})

	it('proposes clean speaker split on unambiguous seam and abstains as mixed on ambiguous seam', () => {
		const pieces = tokenizeLosslessPieces('Yes. Yes.')
		const block: MediaBlock = {
			track: 'remote',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 32_000],
			pieces,
			est: [
				[0, 14_400],
				[17_600, 32_000],
			],
		}
		const diar: DiarSnapshot = {
			covered: [[0, 32_000]],
			activity: [
				[0, 14_400, 'r1'],
				[17_600, 32_000, 'r2'],
			],
			assignments: [
				['r1', '远端-1'],
				['r2', '远端-2'],
			],
		}
		let seq = 0
		const plan = proposeBlockCuts({
			block,
			diar,
			voicedSpans: [
				[0, 14_400],
				[17_600, 32_000],
			],
			allocateId: () => `cut-${++seq}`,
		})
		assert.equal(plan.starts.length, 2)
		assert.equal(plan.starts[0]!.at, 0)
		assert.equal(plan.starts[0]!.voice, '远端-1')
		assert.equal(plan.starts[1]!.at, 1)
		assert.equal(plan.starts[1]!.voice, '远端-2')
		assert.ok(plan.starts[1]!.confidence >= 0.9)

		// Unpunctuated dense burst where 3 lexical seams fall inside ±80ms of transition -> abstains as mixed
		const densePieces = tokenizeLosslessPieces('对好行可以')
		const denseBlock: MediaBlock = {
			track: 'remote',
			seq: 2,
			region: 0,
			first: 0,
			pcm: [0, 16_000],
			pieces: densePieces,
			est: [
				[0, 6_000],
				[6_000, 6_800],
				[6_800, 7_600],
				[7_600, 8_400],
				[8_400, 16_000],
			],
		}
		const denseDiar: DiarSnapshot = {
			covered: [[0, 16_000]],
			activity: [
				[0, 7_200, 'r1'],
				[7_200, 16_000, 'r2'],
			],
			assignments: [
				['r1', '远端-1'],
				['r2', '远端-2'],
			],
		}
		const mixedPlan = proposeBlockCuts({
			block: denseBlock,
			diar: denseDiar,
			voicedSpans: [[0, 16_000]],
			allocateId: () => `cut-${++seq}`,
		})
		assert.equal(mixedPlan.starts.length, 1)
		assert.ok(mixedPlan.starts[0]!.flags.includes('mixed'))
		assert.ok(mixedPlan.starts[0]!.confidence <= 0.69)
	})

	it('resolves stacked NLE lanes (cut.user > cut.ai > cut.auto) reversibly and is permutation-invariant', () => {
		const pieces = Array.from({ length: 12 }, (_, i) => `词${i}`)
		const est: SampleSpan[] = pieces.map((_, i) => [i * 4000, (i + 1) * 4000])
		const block: MediaBlock = {
			track: 'remote',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 48_000],
			pieces,
			est,
		}
		const autoClip: TimelineClip = {
			track: 'remote',
			kind: 'cut.auto',
			key: 'b-1',
			basis: 'auto',
			value: {
				base: [0, 12],
				starts: [
					{ id: 'c0', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
					{ id: 'c4', at: 4, voice: '远端-2', confidence: 0.5, flags: ['low_margin'] },
					{ id: 'c8', at: 8, voice: '远端-1', confidence: 0.9, flags: [] },
				],
			},
		}
		const aiClip: TimelineClip = {
			track: 'remote',
			kind: 'cut.ai',
			key: 'ai-0-8',
			basis: 'ai',
			value: {
				base: [0, 8],
				starts: [
					{ id: 'c0', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
					{ id: 'c4', at: 5, voice: '远端-2', confidence: 0.5, flags: [] },
				],
			},
		}
		const userClip: TimelineClip = {
			track: 'remote',
			kind: 'cut.user',
			key: 'u-0-8',
			basis: 'user',
			value: {
				base: [0, 8],
				starts: [
					{ id: 'c0', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
					{ id: 'c4', at: 6, voice: '远端-2', confidence: 0.5, flags: [] },
				],
			},
		}
		const fixClip: TimelineClip = {
			track: 'remote',
			kind: 'text.user',
			key: 'fix-0-2',
			basis: 'fix',
			value: { base: [0, 2], display: 'WorkIQ' },
		}

		// All 24 permutations of clip ordering yield identical composed output
		const expected = composeTimeline([block], [autoClip, aiClip, userClip, fixClip])
		assert.deepEqual(
			expected.map((t) => [t.id, t.text]),
			[
				['c0', 'WorkIQ词2词3词4词5'],
				['c4', '词6词7'],
				['c8', '词8词9词10词11'],
			],
		)
		assert.equal(expected[0]!.refined, true)
		// User-facing TranscriptTurn must NEVER leak internal confidence/flags
		assert.equal('confidence' in expected[0]!, false)
		assert.equal('flags' in expected[0]!, false)

		for (const perm of permutations([autoClip, aiClip, userClip, fixClip])) {
			assert.deepEqual(composeTimeline([block], perm), expected)
		}

		// Removing cut.user reveals cut.ai (cut at 5); removing cut.ai reveals cut.auto (cut at 4)
		const withoutUser = composeTimeline([block], [autoClip, aiClip])
		assert.deepEqual(
			withoutUser.map((t) => t.text),
			['词0词1词2词3词4', '词5词6词7', '词8词9词10词11'],
		)
		const withoutAi = composeTimeline([block], [autoClip])
		assert.deepEqual(
			withoutAi.map((t) => t.text),
			['词0词1词2词3', '词4词5词6词7', '词8词9词10词11'],
		)
	})

	it('applies timing.align and take.asr without shifting downstream Take 0 indices', () => {
		const block: MediaBlock = {
			track: 'remote',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 32_000],
			pieces: ['a ', 'b ', 'c ', 'd'],
			est: [
				[0, 8_000],
				[8_000, 16_000],
				[16_000, 24_000],
				[24_000, 32_000],
			],
		}
		const autoClip: TimelineClip = {
			track: 'remote',
			kind: 'cut.auto',
			key: 'b-1',
			basis: 'auto',
			value: {
				base: [0, 4],
				starts: [
					{ id: 't1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
					{ id: 't2', at: 2, voice: '远端-2', confidence: 0.9, flags: [] },
				],
			},
		}
		const alignClip: TimelineClip = {
			track: 'remote',
			kind: 'timing.align',
			key: 'al-2-4',
			basis: 'al',
			value: {
				base: [2, 4],
				times: [
					[17_600, 22_400],
					[22_400, 30_400],
				],
			},
		}
		const asrTake: TimelineClip = {
			track: 'remote',
			kind: 'take.asr',
			key: 'take-0-2',
			basis: 'take',
			value: {
				base: [0, 2],
				pcm: [0, 16_000],
				pieces: ['alpha ', 'beta ', 'gamma'],
				times: [
					[1_600, 4_800],
					[4_800, 9_600],
					[9_600, 14_400],
				],
			},
		}

		const turns = composeTimeline([block], [autoClip, alignClip, asrTake])
		assert.equal(turns.length, 2)
		assert.equal(turns[0]!.id, 't1')
		assert.equal(turns[0]!.text, 'alpha beta gamma')
		assert.equal(turns[0]!.startMs, 100)
		assert.equal(turns[0]!.endMs, 900)
		assert.equal(turns[1]!.id, 't2')
		assert.equal(turns[1]!.text, 'c d')
		assert.equal(turns[1]!.startMs, 1100)
		assert.equal(turns[1]!.endMs, 1900)

		// Clearing take.asr restores Take 0 cleanly
		const reverted = composeTimeline([block], [autoClip, alignClip])
		assert.equal(reverted[0]!.text, 'a b')
	})

	it('merges dual tracks by immutable block seq rather than track-local WAV milliseconds', () => {
		// Remote has been recording for 10 minutes; mic joins late at WAV sample 0
		const remoteBlock: MediaBlock = {
			track: 'remote',
			seq: 10,
			region: 0,
			first: 0,
			pcm: [msToSamples(600_000), msToSamples(605_000)],
			pieces: ['remote ten min'],
			est: [[msToSamples(600_000), msToSamples(605_000)]],
		}
		const micBlock: MediaBlock = {
			track: 'mic',
			seq: 11,
			region: 0,
			first: 0,
			pcm: [0, msToSamples(2_000)],
			pieces: ['mic reply'],
			est: [[0, msToSamples(2_000)]],
		}
		const clips: TimelineClip[] = [
			{
				track: 'remote',
				kind: 'cut.auto',
				key: 'b-10',
				basis: 'r10',
				value: {
					base: [0, 1],
					starts: [{ id: 'r-10', at: 0, voice: '远端-1', confidence: 0.95, flags: [] }],
				},
			},
			{
				track: 'mic',
				kind: 'cut.auto',
				key: 'b-11',
				basis: 'm11',
				value: {
					base: [0, 1],
					starts: [{ id: 'm-11', at: 0, voice: null, confidence: 0.95, flags: [] }],
				},
			},
		]
		const turns = composeTimeline([micBlock, remoteBlock], clips)
		assert.deepEqual(
			turns.map((t) => [t.id, t.track, t.speaker]),
			[
				['r-10', 'remote', '远端-1'],
				['m-11', 'mic', '我'],
			],
		)
	})

	it('synthesizes sealed timeline from legacy turns with exact roundtrip fidelity', () => {
		const legacy: TranscriptTurn[] = [
			{
				id: 't-001',
				at: '00:01',
				track: 'remote',
				speaker: '远端-1 (Alice)',
				text: '我们先看 COGS 降配方案。',
				startMs: 1_000,
				endMs: 5_200,
				final: true,
			},
			{
				id: 't-002',
				at: '02:55',
				track: 'remote',
				speaker: '远端-3',
				text: '这是一段三十秒长的独白但是当年被旧代码压成了两百毫秒。',
				startMs: 175_960,
				endMs: 176_160,
				final: true,
				overlap: true,
			},
			{
				id: 't-003',
				at: '03:00',
				track: 'mic',
				speaker: '我',
				text: '收到，没问题。',
				startMs: 180_000,
				endMs: 182_000,
				final: true,
				refined: true,
			},
		]

		const { blocks, clips } = synthesizeTimelineFromLegacyTurns(legacy)
		const composed = composeTimeline(blocks, clips)
		assert.deepEqual(composed, legacy)

		// Internal diagnostics flag the suspicious 200ms long stub at 0.5 confidence
		const diags = composeTimelineWithDiagnostics(blocks, clips)
		assert.equal(diags[0]!.confidence, 1)
		assert.equal(diags[1]!.confidence, 0.5)
		assert.ok(diags[1]!.flags.includes('ambiguous'))
		assert.equal(diags[2]!.confidence, 1)

		// Incremental live composition equals full composition at every prefix
		const incrementalTurns: TranscriptTurn[] = []
		for (let i = 0; i < blocks.length; i++) {
			const blk = blocks[i]!
			const auto = clips.find((c) => c.kind === 'cut.auto' && c.key === `b-${blk.seq}`)!
			const inc = composeTimeline([blk], [auto])
			incrementalTurns.push(...inc)
			const fullPrefix = composeTimeline(
				blocks.slice(0, i + 1),
				clips.filter((c) => {
					if (c.kind !== 'cut.auto') return false
					const seqNum = Number(c.key.slice(2))
					return seqNum <= blk.seq
				}),
			)
			assert.deepEqual(incrementalTurns, fullPrefix)
		}
		assert.equal(typeof computeClipBasis({ a: 1 }), 'string')
		assert.equal(TIMELINE_SAMPLE_RATE, 16_000)
	})

	it('scores silent windows honestly, abstains on multi-candidate seams even with punctuation, and preserves dual-track pubSeq', () => {
		// 1. Silent window (voicedSpans = []) -> denominatorSamples = 0, C=M=O=0
		const silentSweep = sweepAcousticWindow(
			[0, 16_000],
			{ covered: [[0, 16_000]], activity: [[0, 16_000, 'r1']], assignments: [['r1', '远端-1']] },
			[],
		)
		assert.equal(silentSweep.denominatorSamples, 0)
		const conf = computeCutConfidence({
			left: silentSweep,
			right: silentSweep,
			aligned: false,
			hasPunct: true,
			hasPauseGap: false,
			isKnownSingleSource: false,
			ambiguous: false,
			mixed: false,
		})
		assert.ok(conf.flags.includes('uncovered'))
		assert.ok(conf.confidence <= 0.69)

		// 2. Touching transition at 8000 with two candidate edges (7500 & 8500), punctuation only on edge 1 -> must abstain!
		const block: MediaBlock = {
			track: 'remote',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 16_000],
			pieces: ['First.', ' Second ', 'Third.'],
			est: [
				[0, 7_500],
				[7_500, 8_500],
				[8_500, 16_000],
			],
		}
		const plan = proposeBlockCuts({
			block,
			diar: {
				covered: [[0, 16_000]],
				activity: [
					[0, 8_000, 'r1'],
					[8_000, 16_000, 'r2'],
				],
				assignments: [
					['r1', '远端-1'],
					['r2', '远端-2'],
				],
			},
			voicedSpans: [[0, 16_000]],
			allocateId: () => 't-amb',
		})
		assert.equal(plan.starts.length, 1)
		assert.ok(plan.starts[0]!.flags.includes('ambiguous'))

		// 3. Interleaved dual-track external takes preserve exact publication order 0, 1, 2 via pubSeq
		const bMic: MediaBlock = {
			track: 'mic',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 32_000],
			pieces: ['a ', 'b'],
			est: [
				[0, 16_000],
				[16_000, 32_000],
			],
		}
		const bRem: MediaBlock = {
			track: 'remote',
			seq: 2,
			region: 0,
			first: 0,
			pcm: [0, 16_000],
			pieces: ['r'],
			est: [[0, 16_000]],
		}
		const extClips: TimelineClip[] = [
			{
				track: 'mic',
				kind: 'take.external',
				key: 'mcp-full',
				basis: 'e1',
				value: {
					base: [0, 2],
					pcm: [0, 32_000],
					pieces: ['m0', 'm2'],
					times: [
						[0, 16_000],
						[16_000, 32_000],
					],
					turns: [
						{ id: 't0', first: 0, after: 1, speaker: '我', startMs: 0, endMs: 1000, pubSeq: 1 },
						{ id: 't2', first: 1, after: 2, speaker: '我', startMs: 1000, endMs: 2000, pubSeq: 3 },
					],
				},
			},
			{
				track: 'remote',
				kind: 'take.external',
				key: 'mcp-full',
				basis: 'e2',
				value: {
					base: [0, 1],
					pcm: [0, 16_000],
					pieces: ['r1'],
					times: [[0, 16_000]],
					turns: [
						{ id: 't1', first: 0, after: 1, speaker: '远端', startMs: 500, endMs: 1000, pubSeq: 2 },
					],
				},
			},
		]
		const ordered = composeTimeline([bMic, bRem], extClips)
		assert.deepEqual(
			ordered.map((t) => t.id),
			['t0', 't1', 't2'],
		)
	})

	it('plans unified continuous cuts: coalesces same-speaker shards, snaps speaker handoffs, suppresses micro-islands, and preserves genuine overlap uncertainty', () => {
		const mkBlock = (
			seq: number,
			first: number,
			loMs: number,
			hiMs: number,
			text: string,
			region = 0,
		): MediaBlock => {
			const pieces = tokenizeLosslessPieces(text)
			const pcm: SampleSpan = [msToSamples(loMs), msToSamples(hiMs)]
			return {
				track: 'remote',
				seq,
				region,
				first,
				pcm,
				pieces,
				est: estimatePieceSpans(pieces, [pcm], pcm),
			}
		}

		// 1. Mid-sentence fragmentation + micro-island glitch + lagged speaker transition bleed
		const b1 = mkBlock(1, 0, 0, 4000, "And it's going to become the big focus next")
		const b2 = mkBlock(2, b1.first + b1.pieces.length, 4000, 4800, ' year. ')
		const b3 = mkBlock(
			3,
			b2.first + b2.pieces.length,
			5100,
			12000,
			'The MAI team is very eager to kind of have transcription running using their model.',
		)
		const b4 = mkBlock(
			4,
			b3.first + b3.pieces.length,
			12400,
			16500,
			'That will be the most impactful stuff that we can kind of ',
		)
		const b5 = mkBlock(5, b4.first + b4.pieces.length, 16500, 17800, 'push them harder. ')
		const b6 = mkBlock(
			6,
			b5.first + b5.pieces.length,
			17900,
			22000,
			'Yeah, sure. I think Jen and team ran another round.',
		)
		// Silent-tail fragment arriving 1.2s after b6 stopped speaking (pure silence in [23200..24000])
		const b7 = mkBlock(7, b6.first + b6.pieces.length, 23200, 24000, 'Right?')
		// Genuine simultaneous overlap block [26000..28000]
		const b8 = mkBlock(8, b7.first + b7.pieces.length, 26000, 28000, 'Both talking together.')

		const blocks = [b1, b2, b3, b4, b5, b6, b7, b8]
		const voicedSpans: SampleSpan[] = [
			[0, msToSamples(4800)],
			[msToSamples(5100), msToSamples(12000)],
			[msToSamples(12400), msToSamples(17500)],
			[msToSamples(17600), msToSamples(22000)],
			[msToSamples(26000), msToSamples(28000)],
		]
		// Diarization has:
		// - micro-island blip of 远端-2 at 6800..7500ms inside b3 ("very eager")
		// - lagged transition to 远端-2 starting at 16500ms (overlapping b5 "push them harder.")
		// - silence at 22000..24500ms (b7 "Right?" is silent tail!)
		// - genuine simultaneous overlap at 26000..28000ms (b8)
		const diar: DiarSnapshot = {
			covered: [[0, msToSamples(28000)]],
			activity: [
				[0, msToSamples(6800), 'e0:s0'],
				[msToSamples(6800), msToSamples(7500), 'e0:s1'],
				[msToSamples(7500), msToSamples(16500), 'e0:s0'],
				[msToSamples(16500), msToSamples(22000), 'e0:s1'],
				[msToSamples(26000), msToSamples(28000), 'e0:s0'],
				[msToSamples(26000), msToSamples(28000), 'e0:s1'],
			],
			assignments: [
				['e0:s0', '远端-1'],
				['e0:s1', '远端-2'],
			],
		}

		let seq = 0
		const plan = planContinuousTrackCuts({
			blocks,
			diar,
			voicedSpans,
			allocateId: () => `u-${++seq}`,
		})
		const composed = composeTimeline(blocks, [
			{
				track: 'remote',
				kind: 'cut.auto',
				key: 'unified',
				basis: 'test',
				value: plan,
			},
		])

		// b1 + b2 MUST coalesce (no 1-word "year." shard!)
		assert.ok(composed[0]!.text.includes('focus next year.'))
		assert.equal(composed[0]!.speaker, '远端-1')
		// b3 must NOT split on micro-island "very eager"
		const maiTurn = composed.find((t) => t.text.includes('MAI team is very eager'))
		assert.ok(maiTurn)
		assert.equal(maiTurn.speaker, '远端-1')
		// "push them harder." MUST snap back to 远端-1, NOT bleed into 远端-2!
		const pushTurn = composed.find((t) => t.text.includes('push them harder.'))
		assert.ok(pushTurn)
		assert.equal(pushTurn.speaker, '远端-1')
		// "Yeah, sure." MUST start 远端-2 cleanly
		const yeahTurn = composed.find((t) => t.text.startsWith('Yeah, sure.'))
		assert.ok(yeahTurn)
		assert.equal(yeahTurn.speaker, '远端-2')
		// Silent-tail b7 ("Right?") inherits 远端-2 instead of bare 远端
		const rightTurn = composed.find((t) => t.text.includes('Right?'))
		assert.ok(rightTurn)
		assert.equal(rightTurn.speaker, '远端-2')
		// Genuine simultaneous overlap b8 honestly stays bare 远端 with overlap=true
		const overlapTurn = composed.find((t) => t.text.includes('Both talking together.'))
		assert.ok(overlapTurn)
		assert.equal(overlapTurn.speaker, '远端')
		assert.equal(overlapTurn.overlap, true)
	})

	it('bounds speaker transition snapping strictly inside adjacent clean runs without overwriting overlap or third speaker', () => {
		// Reproduces P1 #7: A -> B -> simultaneous A+B overlap sentence -> 750ms pause -> C
		const mkSeg = (seq: number, first: number, pcm: SampleSpan, pieces: string[]): MediaBlock => ({
			track: 'remote',
			seq,
			region: 0,
			first,
			pcm,
			pieces,
			est: estimatePieceSpans(pieces, [pcm], pcm),
		})
		const blocks: MediaBlock[] = [
			mkSeg(1, 0, [0, 32_000], ['Alpha ', 'starts ', 'the ', 'point']),
			mkSeg(2, 4, [32_000, 48_000], ['Beta ', 'adds']),
			mkSeg(3, 6, [48_000, 72_000], ['Overlap ', 'complete ', 'sentence.']),
			mkSeg(4, 9, [84_000, 108_000], ['Charlie ', 'follows ', 'cleanly.']),
		]
		const diar: DiarSnapshot = {
			covered: [[0, 108_000]],
			activity: [
				[0, 32_000, 'e0:s0'],
				[32_000, 48_000, 'e0:s1'],
				[48_000, 72_000, 'e0:s0'],
				[48_000, 72_000, 'e0:s1'],
				[84_000, 108_000, 'e0:s2'],
			],
			assignments: [
				['e0:s0', '远端-1'],
				['e0:s1', '远端-2'],
				['e0:s2', '远端-3'],
			],
		}
		const voicedSpans: SampleSpan[] = [
			[0, 72_000],
			[84_000, 108_000],
		]

		let seq = 0
		const plan = planContinuousTrackCuts({
			blocks,
			diar,
			voicedSpans,
			allocateId: () => `ov-${++seq}`,
		})
		const composed = composeTimeline(blocks, [
			{ track: 'remote', kind: 'cut.auto', key: 'ov', basis: 'test', value: plan },
		])

		const overlapRow = composed.find((t) => t.text.includes('Overlap complete sentence.'))
		assert.ok(overlapRow)
		assert.equal(overlapRow.speaker, '远端')
		assert.equal(overlapRow.overlap, true)
		const betaRow = composed.find((t) => t.text.includes('Beta adds'))
		assert.ok(betaRow)
		assert.equal(betaRow.speaker, '远端-2')
		const charlieRow = composed.find((t) => t.text.includes('Charlie follows cleanly.'))
		assert.ok(charlieRow)
		assert.equal(charlieRow.speaker, '远端-3')
	})

	it('does not collapse multi-state or sentence-bounded overlap islands in Stage 2b', () => {
		// Reproduces Round 2 P1 #7: "Alpha Beta. Both. Next." mapped to A, B, A+B, A over 3.2s
		const pieces = tokenizeLosslessPieces('Alpha Beta. Both. Next.')
		const block: MediaBlock = {
			track: 'remote',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 51_200],
			pieces,
			est: estimatePieceSpans(pieces, [[0, 51_200]], [0, 51_200]),
		}
		const p0 = block.est[0]!
		const p1 = block.est[1]!
		const p2 = block.est[2]!
		const p3 = block.est[3]!
		const diar: DiarSnapshot = {
			covered: [[0, 51_200]],
			activity: [
				[p0[0], p0[1], 'e0:s0'],
				[p1[0], p1[1], 'e0:s1'],
				[p2[0], p2[1], 'e0:s0'],
				[p2[0], p2[1], 'e0:s1'],
				[p3[0], p3[1], 'e0:s0'],
			],
			assignments: [
				['e0:s0', '远端-1'],
				['e0:s1', '远端-2'],
			],
		}
		let seq = 0
		const plan = planContinuousTrackCuts({
			blocks: [block],
			diar,
			voicedSpans: [[0, 51_200]],
			allocateId: () => `s2b-${++seq}`,
		})
		const composed = composeTimeline(
			[block],
			[{ track: 'remote', kind: 'cut.auto', key: 's2b', basis: 'test', value: plan }],
		)
		const bothRow = composed.find((t) => t.text.includes('Both.'))
		assert.ok(bothRow)
		assert.equal(bothRow.speaker, '远端')
		assert.equal(bothRow.overlap, true)
		assert.ok(composed.some((t) => t.text.includes('Beta.') && t.speaker === '远端-2'))

		// Reproduces Round 3 P1 #7: "Alpha beta gamma delta" (A, B, C, A) with 50ms D overlap on B and C
		// MUST NOT collapse B and C into A even though both middle pieces carry overlap=true!
		const p4 = tokenizeLosslessPieces('Alpha beta gamma delta')
		const blk4: MediaBlock = {
			track: 'remote',
			seq: 2,
			region: 0,
			first: 0,
			pcm: [0, 44_800],
			pieces: p4,
			est: estimatePieceSpans(p4, [[0, 44_800]], [0, 44_800]),
		}
		const diar4: DiarSnapshot = {
			covered: [[0, 44_800]],
			activity: [
				[blk4.est[0]![0], blk4.est[0]![1], 'e0:s0'],
				[blk4.est[1]![0], blk4.est[1]![1], 'e0:s1'],
				[blk4.est[2]![0], blk4.est[2]![1], 'e0:s2'],
				[blk4.est[1]![1] - 800, blk4.est[2]![0] + 800, 'e0:s3'], // 50ms D overlap across B & C
				[blk4.est[3]![0], blk4.est[3]![1], 'e0:s0'],
			],
			assignments: [
				['e0:s0', '远端-1'],
				['e0:s1', '远端-2'],
				['e0:s2', '远端-3'],
				['e0:s3', '远端-4'],
			],
		}
		const plan4 = planContinuousTrackCuts({
			blocks: [blk4],
			diar: diar4,
			voicedSpans: [[0, 44_800]],
			allocateId: () => `s2b4-${++seq}`,
		})
		const composed4 = composeTimeline(
			[blk4],
			[{ track: 'remote', kind: 'cut.auto', key: 's2b4', basis: 'test', value: plan4 }],
		)
		assert.ok(composed4.length >= 3)
		assert.ok(composed4.some((t) => t.speaker === '远端-2' && t.text.includes('beta')))
		assert.ok(composed4.some((t) => t.speaker === '远端-3' && t.text.includes('gamma')))
	})

	it('snaps unpunctuated Chinese speaker transitions and cuts unpunctuated monologues at acoustic pauses and discourse markers', () => {
		// 1. Unpunctuated Chinese speaker handoff with 200ms pause + "对吧 | 然后":
		// diarization lags 2 chars late (landing mid-word inside "然后"), Stage 3 MUST snap cleanly to "对吧 | 然后"!
		const seg1 = tokenizeLosslessPieces('我觉得这个方案可以先上线试跑一下对吧')
		const seg2 = tokenizeLosslessPieces('然后我们下周再看具体指标变化')
		const est1 = estimatePieceSpans(seg1, [[0, msToSamples(4000)]], [0, msToSamples(4000)])
		const est2 = estimatePieceSpans(
			seg2,
			[[msToSamples(4220), msToSamples(7500)]],
			[msToSamples(4220), msToSamples(7500)],
		)
		const handoffBlock: MediaBlock = {
			track: 'remote',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, msToSamples(7500)],
			pieces: [...seg1, ...seg2],
			est: [...est1, ...est2],
		}
		// Diarization transition occurs at est2[2][0] (2 chars late, after "然后")
		const lateSplit = est2[2]![0]
		const handoffDiar: DiarSnapshot = {
			covered: [[0, msToSamples(7500)]],
			activity: [
				[0, lateSplit, 'e0:s0'],
				[lateSplit, msToSamples(7500), 'e0:s1'],
			],
			assignments: [
				['e0:s0', '远端-1'],
				['e0:s1', '远端-2'],
			],
		}
		let seq = 0
		const handoffPlan = planContinuousTrackCuts({
			blocks: [handoffBlock],
			diar: handoffDiar,
			voicedSpans: [
				[0, msToSamples(4000)],
				[msToSamples(4220), msToSamples(7500)],
			],
			atdTurnEndSamples: [msToSamples(4050)],
			allocateId: () => `zh-h-${++seq}`,
		})
		const handoffTurns = composeTimeline(
			[handoffBlock],
			[{ track: 'remote', kind: 'cut.auto', key: 'zh-h', basis: 'test', value: handoffPlan }],
		)
		assert.equal(handoffTurns.length, 2)
		assert.equal(handoffTurns[0]!.text, '我觉得这个方案可以先上线试跑一下对吧')
		assert.equal(handoffTurns[0]!.speaker, '远端-1')
		assert.equal(handoffTurns[1]!.text, '然后我们下周再看具体指标变化')
		assert.equal(handoffTurns[1]!.speaker, '远端-2')

		// 2. Long unpunctuated Chinese monologue by one speaker with a 520ms breath pause after 45 chars:
		// Stage 4 MUST cut cleanly at the 520ms pause instead of cutting mid-word at hard cap!
		const m1 = tokenizeLosslessPieces(
			'今天我们主要讨论一下怎么把日常的会议记录和外部工作流彻底解耦开来同时保证线上同步和本地体验都非常丝滑对吧',
		)
		const m2 = tokenizeLosslessPieces(
			'然后第二部分我们再看看最近两周大家在真实会议里反馈的几个核心问题包括切分准确率和工作区整理速度',
		)
		const mEst1 = estimatePieceSpans(m1, [[0, msToSamples(11_000)]], [0, msToSamples(11_000)])
		const mEst2 = estimatePieceSpans(
			m2,
			[[msToSamples(11_520), msToSamples(23_000)]],
			[msToSamples(11_520), msToSamples(23_000)],
		)
		const monoBlock: MediaBlock = {
			track: 'remote',
			seq: 2,
			region: 0,
			first: 0,
			pcm: [0, msToSamples(23_000)],
			pieces: [...m1, ...m2],
			est: [...mEst1, ...mEst2],
		}
		const monoDiar: DiarSnapshot = {
			covered: [[0, msToSamples(23_000)]],
			activity: [[0, msToSamples(23_000), 'e0:s0']],
			assignments: [['e0:s0', '远端-1']],
		}
		const monoPlan = planContinuousTrackCuts({
			blocks: [monoBlock],
			diar: monoDiar,
			voicedSpans: [
				[0, msToSamples(11_000)],
				[msToSamples(11_520), msToSamples(23_000)],
			],
			allocateId: () => `zh-m-${++seq}`,
		})
		const monoTurns = composeTimeline(
			[monoBlock],
			[{ track: 'remote', kind: 'cut.auto', key: 'zh-m', basis: 'test', value: monoPlan }],
		)
		assert.equal(monoTurns.length, 2)
		assert.equal(monoTurns[0]!.text, m1.join(''))
		assert.equal(monoTurns[1]!.text, m2.join(''))

		// 3. Real 2pm failure modes:
		// (a) 6-char CJK mid-sentence null/backchannel gap (<1.2s) flanked by SAME speaker MUST bridge (not leak bare 远端)
		// (b) Tiny 200ms handoff overlap sliver ("文") between 远端-1 and 远端-2 MUST attach cleanly without spawning a 1-char bare 远端 bubble
		const pA1 = tokenizeLosslessPieces('我们刚才讨论到')
		const pMid = tokenizeLosslessPieces('这个流程其实') // 6 CJK chars = 2.7 semantic units
		const pA2 = tokenizeLosslessPieces('非常关键对吧')
		const pSliver = tokenizeLosslessPieces('然后') // 2 CJK chars during 250ms handoff overlap
		const pB = tokenizeLosslessPieces('我补充一下具体细节')
		const allP = [...pA1, ...pMid, ...pA2, ...pSliver, ...pB]
		const spansA1 = estimatePieceSpans(pA1, [[0, msToSamples(1800)]], [0, msToSamples(1800)])
		const spansMid = estimatePieceSpans(
			pMid,
			[[msToSamples(1800), msToSamples(2800)]],
			[msToSamples(1800), msToSamples(2800)],
		)
		const spansA2 = estimatePieceSpans(
			pA2,
			[[msToSamples(2800), msToSamples(4200)]],
			[msToSamples(2800), msToSamples(4200)],
		)
		const spansSliver = estimatePieceSpans(
			pSliver,
			[[msToSamples(4200), msToSamples(4450)]],
			[msToSamples(4200), msToSamples(4450)],
		)
		const spansB = estimatePieceSpans(
			pB,
			[[msToSamples(4450), msToSamples(6800)]],
			[msToSamples(4450), msToSamples(6800)],
		)
		const blk3: MediaBlock = {
			track: 'remote',
			seq: 3,
			region: 0,
			first: 0,
			pcm: [0, msToSamples(6800)],
			pieces: allP,
			est: [...spansA1, ...spansMid, ...spansA2, ...spansSliver, ...spansB],
		}
		const diar3: DiarSnapshot = {
			covered: [[0, msToSamples(6800)]],
			activity: [
				[0, msToSamples(1800), 'e0:s0'],
				[msToSamples(1800), msToSamples(2800), 'e0:s0'],
				[msToSamples(1800), msToSamples(2800), 'e0:s1'], // 1.0s backchannel overlap mid-sentence
				[msToSamples(2800), msToSamples(4450), 'e0:s0'],
				[msToSamples(4200), msToSamples(6800), 'e0:s1'], // 250ms handoff overlap on "然后"
			],
			assignments: [
				['e0:s0', '远端-1'],
				['e0:s1', '远端-2'],
			],
		}
		const plan3 = planContinuousTrackCuts({
			blocks: [blk3],
			diar: diar3,
			voicedSpans: [[0, msToSamples(6800)]],
			allocateId: () => `zh-ov-${++seq}`,
		})
		const turns3 = composeTimeline(
			[blk3],
			[{ track: 'remote', kind: 'cut.auto', key: 'zh-ov', basis: 'test', value: plan3 }],
		)
		assert.equal(
			turns3.some((t) => t.speaker === '远端'),
			false,
			'mid-sentence CJK backchannel and 250ms handoff sliver must not leak bare 远端 bubbles',
		)
		assert.equal(turns3.length, 2)
		assert.equal(turns3[0]!.speaker, '远端-1')
		assert.equal(turns3[0]!.text, '我们刚才讨论到这个流程其实非常关键对吧')
		assert.equal(turns3[1]!.speaker, '远端-2')
		assert.equal(turns3[1]!.text, '然后我补充一下具体细节')
	})
})
