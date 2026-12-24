import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
	BatchSttError,
	buildBilingualSafeHotwords,
	detectDominantScript,
	LarkyMaiSttProvider,
	MockSttProvider,
	parseRetryAfterMs,
} from '../providers.ts'
import {
	composeTimeline,
	type DiarSnapshot,
	TIMELINE_SAMPLE_RATE,
	type TimelineClip,
} from '../timeline.ts'
import { computeRawPcmEnergy, IncrementalWavWriter } from '../wavWriter.ts'
import {
	materializePlannedBlock,
	normalizePhraseToLosslessWords,
	planBatchCalibrationForTurns,
	planBatchWindowCommit,
	planFallbackStreamCommit,
	ROOM_MIC_UNKNOWN_SPEAKER,
} from './batchWindowPlanner.ts'
import { readOpenWavSampleSliceAsync } from './wavSlice.ts'

const SR = TIMELINE_SAMPLE_RATE

describe('Phase 1 · Pure BatchWindowPlanner, Open-WAV pread & Provider contracts', () => {
	it('holds overlapping speakers cleanly when B says "Yes." while A is mid-sentence', () => {
		const res = planBatchWindowCommit({
			track: 'remote',
			mode: 'dual',
			region: 0,
			sendLo: 0,
			watermark: 0,
			probeEnd: 12 * SR,
			timingMode: 'exact_word',
			phrases: [
				{
					speaker: 0,
					offsetMs: 0,
					durationMs: 12_000,
					text: 'We should check the telemetry before deploying',
					words: [
						{ text: 'We', offsetMs: 0, durationMs: 300 },
						{ text: 'should', offsetMs: 400, durationMs: 500 },
						{ text: 'check', offsetMs: 1000, durationMs: 500 },
						{ text: 'the', offsetMs: 2000, durationMs: 300 },
						{ text: 'telemetry', offsetMs: 3000, durationMs: 1500 },
						{ text: 'before', offsetMs: 7000, durationMs: 1500 },
						{ text: 'deploying', offsetMs: 10_000, durationMs: 1900 },
					],
				},
				{
					speaker: 1,
					offsetMs: 8000,
					durationMs: 900,
					text: 'Yes.',
					words: [
						{ text: 'Yes', offsetMs: 8000, durationMs: 800 },
						{ text: '.', offsetMs: 8800, durationMs: 0 },
					],
				},
			],
			diarSnapshot: null,
			diarEnabledForTrack: true,
			committedSuffix: [],
			heldHead: [],
			forceCut: false,
			isEndFlush: false,
		})

		assert.equal(res.outcome, 'hold')
		assert.equal(res.nextWatermark, 0)
		assert.equal(res.blocks.length, 0)
		assert.ok(res.heldHead.some((t) => t.normText === 'yes'))
		assert.ok(res.heldHead.some((t) => t.normText === 'deploying'))
	})

	it('reconciles ±20ms re-decoding jitter in both directions without dropping short 20ms words or real repeats', () => {
		// Probe 1 commits up to W = 9.980s and holds "hello" at [10.020s, 10.300s)
		const p1 = planBatchWindowCommit({
			track: 'remote',
			mode: 'dual',
			region: 0,
			sendLo: 0,
			watermark: 0,
			probeEnd: 11 * SR,
			timingMode: 'exact_word',
			phrases: [
				{
					speaker: 0,
					offsetMs: 0,
					durationMs: 10_500,
					text: 'Done. hello world',
					words: [
						{ text: 'Done', offsetMs: 9700, durationMs: 280 },
						{ text: '.', offsetMs: 9980, durationMs: 0 },
						{ text: 'hello', offsetMs: 10_020, durationMs: 280 },
						{ text: 'world', offsetMs: 10_350, durationMs: 300 },
					],
				},
			],
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			heldHead: [],
			forceCut: false,
			isEndFlush: false,
		})
		assert.equal(p1.outcome, 'committed')
		assert.equal(p1.committedDisplayText, 'Done.')
		assert.equal(p1.nextWatermark, Math.round(9.98 * SR))

		// Probe 2 sends with 1s left context (sendLo = 9.000s):
		// - "Done." shifted RIGHT across W to 10.010s -> MUST be deduped!
		// - "hello" shifted LEFT across W to 9.950s -> MUST be carried forward via heldHead!
		// - 20ms word "ok" right at W+20ms + genuine consecutive repeat "yes yes." -> ALL preserved!
		const sendLo = 9 * SR
		const p2 = planBatchWindowCommit({
			track: 'remote',
			mode: 'dual',
			region: 0,
			sendLo,
			watermark: p1.nextWatermark,
			probeEnd: 15 * SR,
			timingMode: 'exact_word',
			phrases: [
				{
					speaker: 0,
					offsetMs: 1010,
					durationMs: 4000,
					text: 'Done. hello ok yes yes.',
					words: [
						{ text: 'Done.', offsetMs: 1010, durationMs: 250 }, // 10.010s (committedSuffix shifted right)
						{ text: 'hello', offsetMs: 950, durationMs: 280 }, // 9.950s (heldHead shifted left)
						{ text: 'ok', offsetMs: 1250, durationMs: 20 }, // 20ms ultra-short word
						{ text: 'yes', offsetMs: 1400, durationMs: 250 },
						{ text: 'yes', offsetMs: 1700, durationMs: 250 },
						{ text: '.', offsetMs: 1950, durationMs: 0 },
					],
				},
			],
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: p1.committedSuffix,
			heldHead: p1.heldHead,
			forceCut: false,
			isEndFlush: false,
		})

		assert.equal(p2.outcome, 'committed')
		assert.equal(p2.committedDisplayText, 'hello ok yes yes.')
	})

	it('breaks anti-livelock cleanly on W+2s period + 55s unpunctuated speech and sub-4s tail', () => {
		const words = [{ text: '好。', offsetMs: 1800, durationMs: 200 }]
		for (let i = 0; i < 55; i++) {
			words.push({
				text: i === 30 ? '然后，' : '说',
				offsetMs: 3000 + i * 950,
				durationMs: 500,
			})
		}
		const forced = planBatchWindowCommit({
			track: 'remote',
			mode: 'remote',
			region: 0,
			sendLo: 0,
			watermark: 0,
			probeEnd: 57 * SR,
			timingMode: 'exact_word',
			phrases: [
				{
					speaker: 0,
					offsetMs: 1800,
					durationMs: 54_000,
					text: words.map((w) => w.text).join(''),
					words,
				},
			],
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			heldHead: [],
			forceCut: true,
			isEndFlush: false,
		})

		assert.equal(forced.outcome, 'committed')
		assert.equal(forced.forcedCut, true)
		assert.ok(forced.nextWatermark >= 4 * SR, 'must advance at least 4s even with W+2s period')
		assert.ok(forced.nextWatermark <= 57 * SR)
		assert.ok(forced.heldHead.length > 0, 'tail past clause cut stays held cleanly')

		// Sub-4s remainder (1.5s) advances cleanly without violating C <= probeEnd
		const tail = planBatchWindowCommit({
			track: 'remote',
			mode: 'remote',
			region: 0,
			sendLo: 100 * SR,
			watermark: 100 * SR,
			probeEnd: Math.round(101.5 * SR),
			timingMode: 'exact_word',
			phrases: [
				{
					speaker: 0,
					offsetMs: 100,
					durationMs: 1200,
					text: 'tail end',
					words: [
						{ text: 'tail', offsetMs: 100, durationMs: 500 },
						{ text: 'end', offsetMs: 700, durationMs: 600 },
					],
				},
			],
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			heldHead: [],
			forceCut: true,
			isEndFlush: true,
		})
		assert.equal(tail.outcome, 'committed')
		assert.equal(tail.nextWatermark, Math.round(101.5 * SR))
		assert.equal(tail.committedDisplayText, 'tail end')
	})

	it('marks overlapping phrases explicitly and assigns neutral speakerOverride for uncovered mic-only room speech', () => {
		const diar: DiarSnapshot = {
			covered: [[0, 6 * SR]],
			activity: [
				[0, 4 * SR, 'r1'],
				[2 * SR, 5 * SR, 'r2'],
			],
			assignments: [
				['r1', '远端-1'],
				['r2', '远端-2'],
			],
		}
		const remoteRes = planBatchWindowCommit({
			track: 'remote',
			mode: 'dual',
			region: 0,
			sendLo: 0,
			watermark: 0,
			probeEnd: 6 * SR,
			timingMode: 'exact_word',
			phrases: [
				{
					speaker: 0,
					offsetMs: 0,
					durationMs: 4000,
					text: 'First speaker talks here.',
					words: [
						{ text: 'First', offsetMs: 0, durationMs: 1000 },
						{ text: 'speaker', offsetMs: 1100, durationMs: 1000 },
						{ text: 'talks', offsetMs: 2200, durationMs: 800 },
						{ text: 'here.', offsetMs: 3100, durationMs: 900 },
					],
				},
				{
					speaker: 1,
					offsetMs: 2000,
					durationMs: 3000,
					text: 'Second overlaps now.',
					words: [
						{ text: 'Second', offsetMs: 2000, durationMs: 900 },
						{ text: 'overlaps', offsetMs: 3000, durationMs: 1000 },
						{ text: 'now.', offsetMs: 4100, durationMs: 900 },
					],
				},
			],
			diarSnapshot: diar,
			diarEnabledForTrack: true,
			committedSuffix: [],
			heldHead: [],
			forceCut: false,
			isEndFlush: true,
		})

		assert.equal(remoteRes.blocks.length, 2)
		assert.equal(remoteRes.blocks[0]!.overlap, true)
		assert.equal(remoteRes.blocks[1]!.overlap, true)

		// Verify composeTimeline round-trip preserves both rows cleanly
		let nextSeq = 1
		let nextFirst = 0
		let turnIdx = 1
		const mediaBlocks = []
		const clips: TimelineClip[] = []
		for (const plan of remoteRes.blocks) {
			const mat = materializePlannedBlock({
				plan,
				seq: nextSeq++,
				firstPiece: nextFirst,
				allocateTurnId: () => `t-${turnIdx++}`,
			})
			nextFirst += mat.block.pieces.length
			mediaBlocks.push(mat.block)
			clips.push({
				track: 'remote',
				kind: 'cut.auto',
				key: `b-${mat.block.seq}`,
				basis: 'test',
				value: mat.autoPlan,
			})
		}
		const turns = composeTimeline(mediaBlocks, clips)
		assert.equal(turns.length, 2)
		assert.equal(turns[0]!.text, 'First speaker talks here.')
		assert.equal(turns[1]!.text, 'Second overlaps now.')
		assert.equal(turns[0]!.overlap, true)
		assert.equal(turns[1]!.overlap, true)

		// Mic-only room mode with NO diar coverage MUST NOT render as "我"
		const roomRes = planBatchWindowCommit({
			track: 'mic',
			mode: 'mic',
			region: 0,
			sendLo: 0,
			watermark: 0,
			probeEnd: 4 * SR,
			timingMode: 'estimated_phrase',
			phrases: [{ speaker: 0, offsetMs: 0, durationMs: 3000, text: 'Room speaker unknown.' }],
			diarSnapshot: null,
			diarEnabledForTrack: true,
			committedSuffix: [],
			heldHead: [],
			forceCut: false,
			isEndFlush: true,
		})
		const matRoom = materializePlannedBlock({
			plan: roomRes.blocks[0]!,
			seq: 1,
			firstPiece: 0,
			allocateTurnId: () => 't-room-1',
		})
		assert.equal(matRoom.autoPlan.starts[0]!.speakerOverride, ROOM_MIC_UNKNOWN_SPEAKER)
		const roomTurns = composeTimeline(
			[matRoom.block],
			[{ track: 'mic', kind: 'cut.auto', key: 'b-1', basis: 'test', value: matRoom.autoPlan }],
		)
		assert.equal(roomTurns[0]!.speaker, ROOM_MIC_UNKNOWN_SPEAKER)
	})

	it('routes fallback stream chunks through suffix dedup and marks ambiguous delayed overlap unresolved', () => {
		const committedSuffix = [
			{
				track: 'remote' as const,
				speakerHint: 0,
				normText: '我们',
				loSample: 8 * SR,
				hiSample: 8.5 * SR,
				piece: '我们',
			},
			{
				track: 'remote' as const,
				speakerHint: 0,
				normText: '确认',
				loSample: 8.5 * SR,
				hiSample: 9 * SR,
				piece: '确认',
			},
			{
				track: 'remote' as const,
				speakerHint: 0,
				normText: '采用',
				loSample: 9 * SR,
				hiSample: 9.5 * SR,
				piece: '采用',
			},
			{
				track: 'remote' as const,
				speakerHint: 0,
				normText: '新方案',
				loSample: 9.5 * SR,
				hiSample: 10 * SR,
				piece: '新方案。',
			},
		]

		// Delayed streaming delta containing an earlier already-committed phrase -> unresolved
		const ambiguous = planFallbackStreamCommit({
			track: 'remote',
			mode: 'dual',
			region: 0,
			watermark: 10 * SR,
			probeEnd: 15 * SR,
			chunks: [{ text: '确认采用新方案', receiptSample: 11 * SR, streamEpoch: 1 }],
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix,
		})
		assert.equal(ambiguous.outcome, 'unresolved')

		// Clean continuation with partial suffix overlap trims overlap and commits new suffix
		const clean = planFallbackStreamCommit({
			track: 'remote',
			mode: 'dual',
			region: 0,
			watermark: 10 * SR,
			probeEnd: 15 * SR,
			chunks: [{ text: '采用新方案然后下周上线。', receiptSample: 13 * SR, streamEpoch: 1 }],
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix,
		})
		assert.equal(clean.outcome, 'committed')
		assert.ok(clean.committedDisplayText.includes('然后下周上线'))
	})

	it('reads live open WAV slices safely with placeholder header and zeroes muted PCM', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-phase1-wav-'))
		try {
			const wavPath = join(dir, 'live.wav')
			const writer = new IncrementalWavWriter(wavPath)
			const active = new Int16Array(SR)
			for (let i = 0; i < active.length; i++) active[i] = 4000
			writer.appendPcm16(active)
			writer.appendZeroSilence(SR) // muted 1s span -> literally zeros!

			assert.equal(writer.samplesWritten, 2 * SR)
			// Slice active second while writer is STILL open (0xffffffff placeholder header!)
			const s1 = await readOpenWavSampleSliceAsync({
				filePath: wavPath,
				publishedSamples: writer.samplesWritten,
				loSample: 0,
				hiSample: SR,
			})
			assert.equal(s1.pcm16.length, SR)
			assert.ok(s1.rms > 0.1)
			assert.ok(s1.wavBuffer.length === 44 + SR * 2)

			// Slice muted second -> strictly all zero!
			const s2 = await readOpenWavSampleSliceAsync({
				filePath: wavPath,
				publishedSamples: writer.samplesWritten,
				loSample: SR,
				hiSample: 2 * SR,
			})
			const mutedEnergy = computeRawPcmEnergy(s2.pcm16)
			assert.equal(mutedEnergy.rms, 0)
			assert.equal(mutedEnergy.peak, 0)

			// Reject slice beyond publishedSamples
			await assert.rejects(
				() =>
					readOpenWavSampleSliceAsync({
						filePath: wavPath,
						publishedSamples: writer.samplesWritten,
						loSample: SR,
						hiSample: 3 * SR,
					}),
				(err: unknown) =>
					typeof err === 'object' &&
					err !== null &&
					'code' in err &&
					(err as { code?: string }).code === 'AUDIO_SLICE_BEYOND_PUBLISHED',
			)
			writer.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('validates MAI-2.5 transcribeBuffer contract, Retry-After 429 parsing, and bilingual hotword hygiene', async () => {
		let capturedDef: Record<string, unknown> | null = null
		const mai = new LarkyMaiSttProvider({
			baseUrl: 'http://127.0.0.1:9999',
			apiKey: 'test-key',
			fastModel: 'MAI-Transcribe-2.5',
			fetchImpl: (async (_url, init) => {
				const form = init?.body as FormData
				capturedDef = JSON.parse(String(form.get('definition'))) as Record<string, unknown>
				return new Response(
					JSON.stringify({
						durationMilliseconds: 2000,
						phrases: [
							{
								speaker: 0,
								offsetMilliseconds: 100,
								durationMilliseconds: 1400,
								text: 'Hello world.',
								words: [
									{ text: 'Hello', offsetMilliseconds: 100, durationMilliseconds: 500 },
									{ text: 'world', offsetMilliseconds: 700, durationMilliseconds: 600 },
									{ text: '.', offsetMilliseconds: 1300, durationMilliseconds: 0 },
								],
							},
						],
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				)
			}) as typeof fetch,
		})

		const out = await mai.transcribeBuffer({
			audioBuffer: Buffer.alloc(44 + 3200),
			mimeType: 'audio/wav',
			enableDiarization: false,
			hotwords: ['Cowork', '琼芳'],
		})
		assert.equal(out.timingMode, 'exact_word')
		assert.equal(out.phrases.length, 1)
		assert.equal(out.phrases[0]!.locale, undefined, 'missing locale must NOT default to zh')
		assert.deepEqual(capturedDef, {
			diarization: { enabled: false },
			enhancedMode: {
				enabled: true,
				model: 'MAI-Transcribe-2.5',
				modelOptions: { timestamps: 'word', transcribeStyle: 'clean' },
			},
			phraseList: { phrases: ['Cowork', '琼芳'] },
		})

		// 429 structured Retry-After error
		const mai429 = new LarkyMaiSttProvider({
			baseUrl: 'http://127.0.0.1:9999',
			apiKey: 'test-key',
			fetchImpl: (async () =>
				new Response('rate limited', {
					status: 429,
					headers: { 'Retry-After': '7' },
				})) as typeof fetch,
		})
		await assert.rejects(
			() => mai429.transcribeBuffer({ audioBuffer: Buffer.alloc(64) }),
			(err: unknown) =>
				err instanceof BatchSttError && err.kind === 'rate_limited' && err.retryAfterMs === 7000,
		)
		assert.equal(parseRetryAfterMs('12'), 12_000)

		// Bilingual hotword hygiene
		assert.equal(detectDominantScript('今天我们讨论一下共享技能和自动化流程以及质量保障'), 'zh')
		const zhHw = buildBilingualSafeHotwords({
			rawHotwords: ['Teams', 'Yiwen Wu', 'Cowork', 'WorkItem', 'Scrum', 'code'],
			attendeeChineseNames: ['一文', '琼芳'],
			dominantScript: 'zh',
		})
		assert.ok(zhHw.includes('一文'))
		assert.ok(zhHw.includes('Cowork'))
		assert.ok(!zhHw.includes('Teams'), 'generic stop term must be stripped')
		assert.ok(!zhHw.includes('Yiwen Wu'), 'Latin pinyin full name must not pollute CJK meeting')

		// MockSttProvider scripted window support
		const mock = new MockSttProvider()
		mock.enqueueBatchWindow({
			timingMode: 'exact_word',
			phrases: [{ speaker: 0, offsetMs: 0, durationMs: 1000, text: 'Scripted mock.' }],
			provider: 'mock-stt',
			model: 'mock-stt',
		})
		const scripted = await mock.transcribeBuffer({ audioBuffer: Buffer.alloc(64) })
		assert.equal(scripted.phrases[0]!.text, 'Scripted mock.')

		// Word fallback when words diverge wildly from phrase.text
		const fallbackNorm = normalizePhraseToLosslessWords(
			{
				speaker: 0,
				offsetMs: 0,
				durationMs: 2000,
				text: 'Completely different much longer canonical display sentence.',
				words: [{ text: 'x', offsetMs: 0, durationMs: 100 }],
			},
			0,
			0,
			2 * SR,
			'exact_word',
		)
		assert.equal(fallbackNorm?.timingMode, 'estimated_phrase')
		assert.equal(
			fallbackNorm?.words.map((w) => w.piece).join(''),
			'Completely different much longer canonical display sentence.',
		)
	})

	it('re-attaches detached leading closing punctuation (。Today), coalesces short fragments, and guards voiced tails', () => {
		// 1. Leading closing punctuation "。Today" + short fragment coalescing
		const punctPlan = planBatchWindowCommit({
			track: 'remote',
			mode: 'remote',
			region: 0,
			sendLo: 0,
			watermark: 0,
			probeEnd: 10 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			heldHead: [],
			forceCut: false,
			isEndFlush: true,
			phrases: [
				{
					speaker: 1,
					offsetMs: 0,
					durationMs: 3000,
					text: '这是一个很好的开端',
					words: [{ text: '这是一个很好的开端', offsetMs: 0, durationMs: 3000 }],
				},
				{
					speaker: 1,
					offsetMs: 3200,
					durationMs: 320,
					text: '。Today',
					words: [
						{ text: '。', offsetMs: 3200, durationMs: 20 },
						{ text: 'Today', offsetMs: 3220, durationMs: 300 },
					],
				},
				{
					speaker: 1,
					offsetMs: 3600,
					durationMs: 2000,
					text: "we're launching the release.",
					words: [
						{ text: "we're", offsetMs: 3600, durationMs: 500 },
						{ text: 'launching', offsetMs: 4100, durationMs: 500 },
						{ text: 'the', offsetMs: 4600, durationMs: 400 },
						{ text: 'release.', offsetMs: 5000, durationMs: 600 },
					],
				},
			],
		})
		assert.equal(punctPlan.outcome, 'committed')
		const texts = punctPlan.blocks.map((b) => b.pieces.join('').trim())
		assert.equal(texts[0], '这是一个很好的开端。')
		assert.equal(
			texts.some((t) => t.startsWith('。')),
			false,
		)
		assert.match(texts[1] ?? '', /^Today\s+we're launching the release\.$/)

		// 2. Voiced-tail protection (regression for 87.76-89.90s 7-char drop)
		const voicedTailPlan = planBatchWindowCommit({
			track: 'remote',
			mode: 'remote',
			region: 0,
			sendLo: 64 * SR,
			watermark: 65 * SR,
			probeEnd: 90 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			heldHead: [],
			forceCut: false,
			isEndFlush: false,
			isAcousticSilence: (lo, _hi) => lo < 87.76 * SR,
			phrases: [
				{
					speaker: 1,
					offsetMs: 1000,
					durationMs: 22_760,
					text: '前面的内容已经说完。',
					words: [{ text: '前面的内容已经说完。', offsetMs: 1000, durationMs: 22_760 }],
				},
			],
		})
		assert.equal(voicedTailPlan.outcome, 'committed')
		// Watermark MUST stop at 87.76s instead of jumping over the voiced [87.76s, 90s) tail
		assert.ok(voicedTailPlan.nextWatermark < 88 * SR)

		// 3. Empty ASR on voiced audio MUST hold (never mis-certify voiced speech as silence)
		const voicedEmpty = planBatchWindowCommit({
			track: 'remote',
			mode: 'remote',
			region: 0,
			sendLo: 0,
			watermark: 0,
			probeEnd: 5 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			heldHead: [],
			forceCut: false,
			isEndFlush: false,
			isAcousticSilence: () => false,
			phrases: [],
		})
		assert.equal(voicedEmpty.outcome, 'hold')
	})

	it('maps calibrated Batch words 1-to-1 onto Take 0 turns with same-speaker ±2.5s sentence-boundary nudging only', () => {
		const planned = planBatchCalibrationForTurns({
			mode: 'remote',
			sendLo: 0,
			sendHi: 14 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			targets: [
				{
					turnId: 't-1',
					blockSeq: 1,
					track: 'remote',
					region: 0,
					base: [0, 3],
					pcm: [0, 6 * SR],
					speaker: '远端-1',
					voice: '远端-1',
				},
				{
					turnId: 't-2',
					blockSeq: 2,
					track: 'remote',
					region: 0,
					base: [3, 6],
					pcm: [6 * SR, 11 * SR],
					speaker: '远端-1',
					voice: '远端-1',
				},
				{
					turnId: 't-3',
					blockSeq: 3,
					track: 'remote',
					region: 0,
					base: [6, 9],
					pcm: [11 * SR, 14 * SR],
					speaker: '远端-2',
					voice: '远端-2',
				},
			],
			phrases: [
				{
					speaker: 1,
					offsetMs: 0,
					durationMs: 7000,
					text: '第一句其实在这里才结束。',
					words: [
						{ text: '第一句其实', offsetMs: 0, durationMs: 5500 },
						{ text: '在这里才结束。', offsetMs: 5500, durationMs: 1500 },
					],
				},
				{
					speaker: 1,
					offsetMs: 7200,
					durationMs: 3400,
					text: '第二句紧接着开始。',
					words: [
						{ text: '第二句', offsetMs: 7200, durationMs: 1400 },
						{ text: '紧接着开始。', offsetMs: 8600, durationMs: 2000 },
					],
				},
				{
					speaker: 2,
					offsetMs: 11_200,
					durationMs: 2600,
					text: '另一位同学接话。',
					words: [
						{ text: '另一位同学', offsetMs: 11_200, durationMs: 1300 },
						{ text: '接话。', offsetMs: 12_500, durationMs: 1300 },
					],
				},
			],
		})
		assert.equal(planned.updates.length, 3)
		// Same-speaker boundary between t-1 and t-2 nudged cleanly so '在这里才结束。' stays on t-1!
		assert.equal(planned.updates[0]?.pieces.join(''), '第一句其实在这里才结束。')
		assert.equal(planned.updates[1]?.pieces.join(''), '第二句紧接着开始。')
		// Different speaker t-3 stays isolated cleanly
		assert.equal(planned.updates[2]?.pieces.join(''), '另一位同学接话。')

		// Preserves leading punctuation when no same-speaker predecessor exists & inserts English word spacing across phrases
		const losslessPlan = planBatchCalibrationForTurns({
			mode: 'remote',
			sendLo: 0,
			sendHi: 6 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			targets: [
				{
					turnId: 't-en',
					blockSeq: 1,
					track: 'remote',
					region: 0,
					base: [0, 2],
					pcm: [0, 6 * SR],
					speaker: '远端-1',
					voice: '远端-1',
					take0Text: 'Hello world',
				},
			],
			phrases: [
				{
					speaker: 1,
					offsetMs: 0,
					durationMs: 2000,
					text: '。Hello',
					words: [
						{ text: '。', offsetMs: 0, durationMs: 20 },
						{ text: 'Hello', offsetMs: 20, durationMs: 1980 },
					],
				},
				{
					speaker: 1,
					offsetMs: 2500,
					durationMs: 2000,
					text: 'world.',
					words: [{ text: 'world.', offsetMs: 2500, durationMs: 2000 }],
				},
			],
		})
		assert.equal(losslessPlan.updates[0]?.pieces.join(''), '。Hello world.')

		// Truncated partial Batch coverage over a 10s voiced Take 0 row is rejected (preserves Take 0, flags uncovered)
		const truncPlan = planBatchCalibrationForTurns({
			mode: 'remote',
			sendLo: 0,
			sendHi: 10 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			isAcousticSilence: () => false,
			targets: [
				{
					turnId: 't-full',
					blockSeq: 1,
					track: 'remote',
					region: 0,
					base: [0, 10],
					pcm: [0, 10 * SR],
					speaker: '远端-1',
					voice: '远端-1',
					take0Text: '这是一段长达十秒钟的完整中文会议发言内容不能被截断覆盖',
				},
			],
			phrases: [
				{
					speaker: 1,
					offsetMs: 0,
					durationMs: 2000,
					text: '这是一段',
					words: [{ text: '这是一段', offsetMs: 0, durationMs: 2000 }],
				},
			],
		})
		assert.equal(truncPlan.updates.length, 0)
		assert.deepEqual(truncPlan.uncoveredTurnIds, ['t-full'])

		// Non-contiguous targets with an excluded hole [4s, 8s) MUST NOT absorb words inside the hole
		const holePlan = planBatchCalibrationForTurns({
			mode: 'remote',
			sendLo: 0,
			sendHi: 12 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			targets: [
				{
					turnId: 't-left',
					blockSeq: 1,
					track: 'remote',
					region: 0,
					base: [0, 2],
					pcm: [0, 4 * SR],
					speaker: '远端-1',
					voice: '远端-1',
				},
				{
					turnId: 't-right',
					blockSeq: 3,
					track: 'remote',
					region: 0,
					base: [4, 6],
					pcm: [8 * SR, 12 * SR],
					speaker: '远端-1',
					voice: '远端-1',
				},
			],
			phrases: [
				{
					speaker: 1,
					offsetMs: 0,
					durationMs: 3600,
					text: '左侧内容。',
					words: [{ text: '左侧内容。', offsetMs: 0, durationMs: 3600 }],
				},
				{
					speaker: 1,
					offsetMs: 5000,
					durationMs: 2200,
					text: '中间已跳过段落',
					words: [{ text: '中间已跳过段落', offsetMs: 5000, durationMs: 2200 }],
				},
				{
					speaker: 1,
					offsetMs: 8200,
					durationMs: 3400,
					text: '右侧内容。',
					words: [{ text: '右侧内容。', offsetMs: 8200, durationMs: 3400 }],
				},
			],
		})
		assert.equal(holePlan.updates.length, 2)
		assert.equal(holePlan.updates[0]?.pieces.join(''), '左侧内容。')
		assert.equal(holePlan.updates[1]?.pieces.join(''), '右侧内容。')

		// Short 400ms excluded hole [4.0s, 4.4s) MUST NOT be re-absorbed by 250ms boundary tolerance!
		const shortHolePlan = planBatchCalibrationForTurns({
			mode: 'remote',
			sendLo: 0,
			sendHi: 8 * SR,
			timingMode: 'exact_word',
			diarSnapshot: null,
			diarEnabledForTrack: false,
			committedSuffix: [],
			targets: [
				{
					turnId: 't-short-l',
					blockSeq: 1,
					track: 'remote',
					region: 0,
					base: [0, 1],
					pcm: [0, 4 * SR],
					speaker: '远端-1',
					voice: '远端-1',
				},
				{
					turnId: 't-short-r',
					blockSeq: 3,
					track: 'remote',
					region: 0,
					base: [2, 3],
					pcm: [Math.round(4.4 * SR), 8 * SR],
					speaker: '远端-1',
					voice: '远端-1',
				},
			],
			phrases: [
				{
					speaker: 1,
					offsetMs: 0,
					durationMs: 7800,
					text: 'first already second',
					words: [
						{ text: 'first', offsetMs: 1000, durationMs: 1000 },
						{ text: 'already', offsetMs: 4100, durationMs: 200 },
						{ text: 'second', offsetMs: 5000, durationMs: 1000 },
					],
				},
			],
		})
		assert.equal(shortHolePlan.updates.length, 2)
		assert.equal(shortHolePlan.updates[0]?.pieces.join('').trim(), 'first')
		assert.equal(shortHolePlan.updates[1]?.pieces.join('').trim(), 'second')
	})
})
