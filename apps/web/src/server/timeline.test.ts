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
})
