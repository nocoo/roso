import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
	composeTimeline,
	composeTimelineWithDiagnostics,
	computeClipBasis,
	type MediaBlock,
	proposeBlockCuts,
	TIMELINE_SAMPLE_RATE,
	type TimelineAsset,
	type TimelineClip,
	tokenizeLosslessPieces,
} from './timeline.ts'
import {
	buildLocalizedAsrTake,
	buildRepairCandidateMenu,
	CHOOSE_TRANSCRIPT_EDIT_TOOL_SCHEMA,
	computeVoicedSpansFromPcm,
	executeChooseTranscriptEdit,
	extractWavSampleSlice,
	REPAIR_MAX_WINDOW_SEC,
	runFirstCloseTimelineRepair,
	selectRepairWindows,
	validateAlignmentClip,
	verifyTrackWavIdentity,
	verifyTrackWavIdentityAsync,
} from './timelineRepair.ts'

function writePcm16MonoWav(
	filePath: string,
	samples: Int16Array,
	sampleRate = TIMELINE_SAMPLE_RATE,
): TimelineAsset {
	const dataBytes = samples.byteLength
	const out = Buffer.allocUnsafe(44 + dataBytes)
	out.write('RIFF', 0, 'ascii')
	out.writeUInt32LE(36 + dataBytes, 4)
	out.write('WAVE', 8, 'ascii')
	out.write('fmt ', 12, 'ascii')
	out.writeUInt32LE(16, 16)
	out.writeUInt16LE(1, 20)
	out.writeUInt16LE(1, 22)
	out.writeUInt32LE(sampleRate, 24)
	out.writeUInt32LE(sampleRate * 2, 28)
	out.writeUInt16LE(2, 32)
	out.writeUInt16LE(16, 34)
	out.write('data', 36, 'ascii')
	out.writeUInt32LE(dataBytes, 40)
	for (let i = 0; i < samples.length; i++) {
		out.writeInt16LE(samples[i] ?? 0, 44 + i * 2)
	}
	writeFileSync(filePath, out)
	const pcmSha256 = createHash('sha256').update(out.subarray(44)).digest('hex')
	return { samples: samples.length, sampleRate: 16000, pcmSha256 }
}

function makeToneSamples(count: number, amplitude = 2400): Int16Array {
	const pcm = new Int16Array(count)
	for (let i = 0; i < count; i++) {
		pcm[i] = i % 2 === 0 ? amplitude : -amplitude
	}
	return pcm
}

describe('timelineRepair (Slice 3 targeted post-meeting repair)', () => {
	it('verifies PCM16 WAV identity via streaming digest and extracts exact sample slices', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-repair-wav-'))
		try {
			const wavPath = join(dir, 'remote.wav')
			const pcm = makeToneSamples(32_000) // 2.0s
			const asset = writePcm16MonoWav(wavPath, pcm)

			const ok = verifyTrackWavIdentity(wavPath, asset)
			assert.equal(ok.ok, true)
			if (ok.ok) {
				assert.equal(ok.totalSamples, 32_000)
				assert.equal(ok.pcmSha256, asset.pcmSha256)
			}

			// Mismatched asset digest, length, null digest (AAC-only), and missing file must fail cleanly
			assert.deepEqual(verifyTrackWavIdentity(wavPath, { ...asset, pcmSha256: null }), {
				ok: false,
				reason: 'missing_asset',
			})
			assert.deepEqual(verifyTrackWavIdentity(join(dir, 'nope.wav'), asset), {
				ok: false,
				reason: 'missing_file',
			})
			assert.deepEqual(verifyTrackWavIdentity(wavPath, { ...asset, samples: 16_000 }), {
				ok: false,
				reason: 'length_mismatch',
			})
			assert.deepEqual(verifyTrackWavIdentity(wavPath, { ...asset, pcmSha256: '0'.repeat(64) }), {
				ok: false,
				reason: 'digest_mismatch',
			})

			// Unreadable / directory path returns io_error cleanly instead of throwing
			assert.deepEqual(verifyTrackWavIdentity(dir, asset), {
				ok: false,
				reason: 'io_error',
			})
			assert.deepEqual(await verifyTrackWavIdentityAsync(dir, asset), {
				ok: false,
				reason: 'io_error',
			})
			// Expired deadline stops async verification before hashing
			assert.deepEqual(
				await verifyTrackWavIdentityAsync(wavPath, asset, {
					deadlineMs: 100,
					nowMs: () => 150,
				}),
				{ ok: false, reason: 'budget_exceeded' },
			)

			const slice = extractWavSampleSlice(wavPath, 8_000, 24_000, REPAIR_MAX_WINDOW_SEC)
			assert.equal(slice.clipLo, 8_000)
			assert.equal(slice.clipHi, 24_000)
			assert.equal(slice.pcm16.length, 16_000)
			assert.equal(slice.wavBuffer.byteLength, 44 + 16_000 * 2)
			const voiced = computeVoicedSpansFromPcm(slice.pcm16, slice.clipLo)
			assert.deepEqual(voiced, [[8_000, 24_000]])
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('ranks low-confidence windows, respects fences, dedicated mic exclusion, region breaks, and 12-window / 180s budgets', () => {
		const blocks: MediaBlock[] = []
		const clips: TimelineClip[] = []
		let nextPiece = 0

		// 1. Dedicated dual-mode mic row with low confidence -> MUST NEVER be selected in dual mode
		blocks.push({
			track: 'mic',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 32_000],
			pieces: ['我', '说。'],
			est: [
				[0, 16_000],
				[16_000, 32_000],
			],
		})
		clips.push({
			track: 'mic',
			kind: 'cut.auto',
			key: 'b-1',
			basis: 'b-1',
			value: {
				base: [0, 2],
				starts: [{ id: 'm-1', at: 0, voice: null, confidence: 0.25, flags: ['uncovered'] }],
			},
		})

		// 2. Two adjacent remote rows in region 0: first is fenced (excluded), second is eligible
		for (let i = 0; i < 15; i++) {
			const seq = i + 2
			const lo = i * 48_000 // 3s each
			const hi = lo + 48_000
			const region = i < 2 ? 0 : i // distinct regions for i >= 2 so they form 14 windows to test 12-window cap
			blocks.push({
				track: 'remote',
				seq,
				region,
				first: nextPiece,
				pcm: [lo, hi],
				pieces: ['测', '试。'],
				est: [
					[lo, lo + 24_000],
					[lo + 24_000, hi],
				],
			})
			clips.push({
				track: 'remote',
				kind: 'cut.auto',
				key: `b-${seq}`,
				basis: `b-${seq}`,
				value: {
					base: [nextPiece, nextPiece + 2],
					starts: [
						{
							id: `r-${i + 1}`,
							at: nextPiece,
							voice: null,
							confidence: Number((0.1 + i * 0.03).toFixed(2)),
							flags: ['uncovered'],
						},
					],
				},
			})
			nextPiece += 2
		}

		const dualSel = selectRepairWindows({
			blocks,
			clips,
			fencedTurnIds: new Set(['r-1']),
			meetingMode: 'dual',
		})
		// Mic excluded; r-1 fenced; remaining 14 windows capped at 12, lowest confidence first
		assert.equal(
			dualSel.windows.every((w) => w.track === 'remote'),
			true,
		)
		assert.equal(
			dualSel.windows.some((w) => w.rows.some((r) => r.turn.id === 'r-1')),
			false,
		)
		assert.equal(dualSel.windows.length, 12)
		assert.equal(dualSel.totalCandidates, 14)
		assert.equal(dualSel.skippedByBudget, 2)
		assert.equal(dualSel.windows[0]!.rows[0]!.turn.id, 'r-2')
		for (let k = 1; k < dualSel.windows.length; k++) {
			assert.ok(dualSel.windows[k]!.minConfidence >= dualSel.windows[k - 1]!.minConfidence)
		}

		// In single-track mic mode, mic row IS eligible
		const micSel = selectRepairWindows({
			blocks,
			clips,
			fencedTurnIds: new Set(),
			meetingMode: 'mic',
			maxWindows: 20,
		})
		assert.equal(
			micSel.windows.some((w) => w.track === 'mic'),
			true,
		)
	})

	it('strictly validates alignment clips and rejects repaired, mismatched, crossing, or collapsed timings', () => {
		const pieces = ['可以', '吗？', '可以。']
		const good = validateAlignmentClip({
			alignment: {
				model: 'qwen3-forced-aligner-0.6b-bf16',
				durationSec: 2,
				resolutionMs: 80,
				speechOnsetMs: 100,
				speechOffsetMs: 1900,
				units: [
					{ text: '可以', startMs: 100, endMs: 600, startSec: 0.1, endSec: 0.6 },
					{ text: '吗？', startMs: 600, endMs: 950, startSec: 0.6, endSec: 0.95 },
					{ text: '可以。', startMs: 1100, endMs: 1900, startSec: 1.1, endSec: 1.9 },
				],
				repaired: false,
				diagnostics: {
					unitCount: 3,
					zeroDurationCount: 0,
					clampedCount: 0,
					monotonicRepaired: false,
					healthScore: 1,
				},
			},
			pieces,
			clipLo: 16_000,
			bracket: [16_000, 48_000],
		})
		assert.deepEqual(good, [
			[17_600, 25_600],
			[25_600, 31_200],
			[33_600, 46_400],
		])

		// Reject repaired === true
		assert.equal(
			validateAlignmentClip({
				alignment: {
					model: 'qwen3-forced-aligner-0.6b-bf16',
					durationSec: 2,
					resolutionMs: 80,
					speechOnsetMs: 100,
					speechOffsetMs: 1900,
					units: [
						{ text: '可以', startMs: 100, endMs: 600, startSec: 0.1, endSec: 0.6 },
						{ text: '吗？', startMs: 600, endMs: 950, startSec: 0.6, endSec: 0.95 },
						{ text: '可以。', startMs: 1100, endMs: 1900, startSec: 1.1, endSec: 1.9 },
					],
					repaired: true,
					diagnostics: {
						unitCount: 3,
						zeroDurationCount: 0,
						clampedCount: 1,
						monotonicRepaired: true,
						healthScore: 0.8,
					},
				},
				pieces,
				clipLo: 16_000,
				bracket: [16_000, 48_000],
			}),
			null,
		)

		// Reject crossing / non-monotone spans
		assert.equal(
			validateAlignmentClip({
				alignment: {
					model: 'qwen3-forced-aligner-0.6b-bf16',
					durationSec: 2,
					resolutionMs: 80,
					speechOnsetMs: 100,
					speechOffsetMs: 1900,
					units: [
						{ text: '可以', startMs: 100, endMs: 800, startSec: 0.1, endSec: 0.8 },
						{ text: '吗？', startMs: 700, endMs: 1000, startSec: 0.7, endSec: 1.0 },
						{ text: '可以。', startMs: 1100, endMs: 1900, startSec: 1.1, endSec: 1.9 },
					],
					repaired: false,
					diagnostics: {
						unitCount: 3,
						zeroDurationCount: 0,
						clampedCount: 0,
						monotonicRepaired: false,
						healthScore: 1,
					},
				},
				pieces,
				clipLo: 16_000,
				bracket: [16_000, 48_000],
			}),
			null,
		)

		// Reject text mismatch
		assert.equal(
			validateAlignmentClip({
				alignment: {
					model: 'qwen3-forced-aligner-0.6b-bf16',
					durationSec: 2,
					resolutionMs: 80,
					speechOnsetMs: 100,
					speechOffsetMs: 1900,
					units: [
						{ text: '错了', startMs: 100, endMs: 600, startSec: 0.1, endSec: 0.6 },
						{ text: '吗？', startMs: 600, endMs: 950, startSec: 0.6, endSec: 0.95 },
						{ text: '可以。', startMs: 1100, endMs: 1900, startSec: 1.1, endSec: 1.9 },
					],
					repaired: false,
					diagnostics: {
						unitCount: 3,
						zeroDurationCount: 0,
						clampedCount: 0,
						monotonicRepaired: false,
						healthScore: 1,
					},
				},
				pieces,
				clipLo: 16_000,
				bracket: [16_000, 48_000],
			}),
			null,
		)

		// Reject blank returned unit against nonempty piece (must not bypass equality check)
		assert.equal(
			validateAlignmentClip({
				alignment: {
					model: 'qwen3-forced-aligner-0.6b-bf16',
					durationSec: 2,
					resolutionMs: 80,
					speechOnsetMs: 100,
					speechOffsetMs: 1900,
					units: [
						{ text: '   ', startMs: 100, endMs: 600, startSec: 0.1, endSec: 0.6 },
						{ text: '吗？', startMs: 600, endMs: 950, startSec: 0.6, endSec: 0.95 },
						{ text: '可以。', startMs: 1100, endMs: 1900, startSec: 1.1, endSec: 1.9 },
					],
					repaired: false,
					diagnostics: {
						unitCount: 3,
						zeroDurationCount: 0,
						clampedCount: 0,
						monotonicRepaired: false,
						healthScore: 1,
					},
				},
				pieces,
				clipLo: 16_000,
				bracket: [16_000, 48_000],
			}),
			null,
		)

		// Reject raw endpoint 40ms beyond bracket (never silently clip outside bracket)
		assert.equal(
			validateAlignmentClip({
				alignment: {
					model: 'qwen3-forced-aligner-0.6b-bf16',
					durationSec: 2.1,
					resolutionMs: 80,
					speechOnsetMs: 100,
					speechOffsetMs: 2040,
					units: [
						{ text: '可以', startMs: 100, endMs: 600, startSec: 0.1, endSec: 0.6 },
						{ text: '吗？', startMs: 600, endMs: 950, startSec: 0.6, endSec: 0.95 },
						{ text: '可以。', startMs: 1100, endMs: 2040, startSec: 1.1, endSec: 2.04 },
					],
					repaired: false,
					diagnostics: {
						unitCount: 3,
						zeroDurationCount: 0,
						clampedCount: 0,
						monotonicRepaired: false,
						healthScore: 1,
					},
				},
				pieces,
				clipLo: 16_000,
				bracket: [16_000, 48_000],
			}),
			null,
		)
	})

	it('runs deterministic first-close repair (alignment split + fresh non-aliasing diarization + idempotent reruns + 10s budget)', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-repair-first-close-'))
		try {
			const wavPath = join(dir, 'remote.wav')
			// 4.0s tone WAV (64_000 samples)
			const asset = writePcm16MonoWav(wavPath, makeToneSamples(64_000))

			// Window 1: Mixed ambiguous live row [0..32_000) with live diarization showing 远端-1 (0..16k) and 远端-2 (18k..32k),
			// where estimated spans crossed the transition gap so live kept 1 mixed row.
			const pieces1 = tokenizeLosslessPieces('测试提问？好的收到。')
			// Craft estimated spans where TWO edges fall inside [16_000, 18_000] -> ambiguous, kept as 1 mixed row
			const est1 = pieces1.map((_, idx): readonly [number, number] => {
				if (idx < 4) return [idx * 4_000, (idx + 1) * 4_000]
				if (idx === 4) return [16_200, 17_000]
				if (idx === 5) return [17_200, 17_800]
				return [18_000 + (idx - 6) * 3_500, Math.min(32_000, 18_000 + (idx - 5) * 3_500)]
			})
			const block1: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: pieces1,
				est: est1,
			}
			const liveDiar1: TimelineClip = {
				track: 'remote',
				kind: 'acoustic.diar',
				key: 'b-1',
				basis: 'd1',
				value: {
					covered: [[0, 32_000]],
					activity: [
						[0, 16_000, 'o1:e0:s0'],
						[18_000, 32_000, 'o1:e0:s1'],
					],
					assignments: [
						['o1:e0:s0', '远端-1'],
						['o1:e0:s1', '远端-2'],
					],
				},
			}
			const autoPlan1 = proposeBlockCuts({
				block: block1,
				diar: liveDiar1.value,
				voicedSpans: [[0, 32_000]],
				allocateId: () => 't-001',
			})
			assert.equal(autoPlan1.starts.length, 1)
			assert.ok(autoPlan1.starts[0]!.flags.includes('mixed'))

			// Window 2: Uncovered row in region 1 [36_000..64_000) with voice=null -> needs fresh diarization
			const pieces2 = tokenizeLosslessPieces('第二段缺失声纹覆盖。')
			const block2: MediaBlock = {
				track: 'remote',
				seq: 2,
				region: 1,
				first: pieces1.length,
				pcm: [36_000, 64_000],
				pieces: pieces2,
				est: pieces2.map((_, idx) => [
					36_000 + idx * 2_800,
					Math.min(64_000, 36_000 + (idx + 1) * 2_800),
				]),
			}
			const autoPlan2 = proposeBlockCuts({
				block: block2,
				diar: null,
				voicedSpans: [[36_000, 64_000]],
				allocateId: () => 't-002',
			})
			assert.equal(autoPlan2.starts[0]!.voice, null)

			const blocks = [block1, block2]
			const baseClips: TimelineClip[] = [
				{
					track: 'remote',
					kind: 'asset',
					key: 'primary',
					basis: computeClipBasis(asset),
					value: asset,
				},
				liveDiar1,
				{ track: 'remote', kind: 'cut.auto', key: 'b-1', basis: 'a1', value: autoPlan1 },
				{ track: 'remote', kind: 'cut.auto', key: 'b-2', basis: 'a2', value: autoPlan2 },
			]

			let nextId = 10
			let diarCalls = 0
			let alignCalls = 0
			const result = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-rep-1',
				meetingMode: 'remote',
				blocks,
				clips: baseClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				diarizeClip: async () => {
					diarCalls += 1
					// Fresh run emits ordinal '远端-1' -> MUST NOT alias live '远端-1'; should allocate '远端-3'!
					return {
						model: 'nemotron-3-diarization-8bit',
						durationSec: 2.0,
						sampleRate: 16000,
						samples: 28_000,
						activity: [[0, 28_000, 'e0:s0']],
						assignments: [['e0:s0', '远端-1']],
					}
				},
				alignClip: async ({ units }) => {
					alignCalls += 1
					// Aligned word times place a clean unique gap right between '测试提问？' (idx 0..3) and '好的收到。' (idx 4..)
					// Clip starts at 0 (window 0..32_000 + 500ms right pad)
					const splitIdx = units.findIndex((u) => u.includes('？')) + 1
					return {
						model: 'qwen3-forced-aligner-0.6b-bf16',
						durationSec: 2.5,
						resolutionMs: 80,
						speechOnsetMs: 50,
						speechOffsetMs: 1950,
						units: units.map((u, idx) => {
							if (idx < splitIdx) {
								const s = 50 + idx * 200
								return {
									text: u,
									startMs: s,
									endMs: s + 180,
									startSec: s / 1000,
									endSec: (s + 180) / 1000,
								}
							}
							const s = 1200 + (idx - splitIdx) * 160
							return {
								text: u,
								startMs: s,
								endMs: s + 150,
								startSec: s / 1000,
								endSec: (s + 150) / 1000,
							}
						}),
						repaired: false,
						diagnostics: {
							unitCount: units.length,
							zeroDurationCount: 0,
							clampedCount: 0,
							monotonicRepaired: false,
							healthScore: 1,
						},
					}
				},
				allocateTurnId: () => `t-${String(++nextId).padStart(3, '0')}`,
				runId: 'r1',
			})

			assert.equal(alignCalls, 1)
			assert.equal(diarCalls, 1)
			assert.equal(result.repairedWindows, 2)

			const nextClips = [...baseClips, ...result.upserts]
			const composed = composeTimeline(blocks, nextClips)
			assert.equal(composed.length, 3)
			// Window 1 split cleanly into 远端-1 (retaining t-001) and 远端-2 (new t-011)
			assert.equal(composed[0]!.id, 't-001')
			assert.equal(composed[0]!.speaker, '远端-1')
			assert.equal(composed[0]!.text, '测试提问？')
			assert.equal(composed[1]!.speaker, '远端-2')
			assert.equal(composed[1]!.text, '好的收到。')
			// Window 2 attributed cleanly with non-aliasing fresh voice '远端-3' (retaining t-002)
			assert.equal(composed[2]!.id, 't-002')
			assert.equal(composed[2]!.speaker, '远端-3')
			// Zero internal diagnostics leaked into TranscriptTurn
			assert.equal('confidence' in composed[0]!, false)
			assert.equal('flags' in composed[0]!, false)

			// Idempotent rerun: running again produces 0 upserts and 0 observer calls!
			let rerunCalls = 0
			const rerun = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-rep-1',
				meetingMode: 'remote',
				blocks,
				clips: nextClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				diarizeClip: async () => {
					rerunCalls += 1
					throw new Error('should not call on rerun')
				},
				alignClip: async () => {
					rerunCalls += 1
					throw new Error('should not call on rerun')
				},
				allocateTurnId: () => `t-${++nextId}`,
				runId: 'r2',
			})
			assert.equal(rerunCalls, 0)
			assert.equal(rerun.upserts.length, 0)

			// Budget exhaustion stops cleanly without throwing
			let fakeNow = 0
			const budgeted = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-rep-1',
				meetingMode: 'remote',
				blocks,
				clips: baseClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				budgetMs: 500,
				nowMs: () => {
					fakeNow += 400
					return fakeNow
				},
				diarizeClip: async () => {
					throw new Error('budget already expired')
				},
				alignClip: async () => {
					throw new Error('budget already expired')
				},
				allocateTurnId: () => `t-${++nextId}`,
			})
			assert.equal(budgeted.upserts.length, 0)
			assert.ok(budgeted.skippedWindows >= 1)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('builds menu-only choose_transcript_edit candidates and rejects extra fields, stale revisions, fences, and overlaps', () => {
		assert.equal(CHOOSE_TRANSCRIPT_EDIT_TOOL_SCHEMA.additionalProperties, false)
		// Reproduce classic seam bug: A "可以" | B "吗？可以。" -> A "可以吗？" | B "可以。"
		const pieces = tokenizeLosslessPieces('可以吗？可以。')
		const block: MediaBlock = {
			track: 'remote',
			seq: 1,
			region: 0,
			first: 0,
			pcm: [0, 32_000],
			pieces,
			est: pieces.map((_, idx) => [idx * 4_000, (idx + 1) * 4_000]),
		}
		const autoClip: TimelineClip = {
			track: 'remote',
			kind: 'cut.auto',
			key: 'b-1',
			basis: 'a1',
			value: {
				base: [0, pieces.length],
				starts: [
					{ id: 't-1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
					{ id: 't-2', at: 2, voice: '远端-2', confidence: 0.52, flags: ['no_punct', 'ambiguous'] },
				],
			},
		}

		const menu = buildRepairCandidateMenu({
			meetingId: 'mtg-menu',
			expectedRevision: 3,
			blocks: [block],
			clips: [autoClip],
			fencedTurnIds: new Set(),
			meetingMode: 'remote',
		})
		assert.ok(menu.length >= 1)
		// Punctuation boundary '可以吗？' | '可以。' must be prioritized first!
		const top = menu[0]!
		assert.equal(top.candidateId, 'C1')
		assert.match(top.preview, /“可以” \| .* “吗？可以。” → .* “可以吗？” \| .* “可以。”/)

		// Reject extra model-authored fields, unknown handles, stale revision, fenced turns, overlapping choices
		assert.deepEqual(
			executeChooseTranscriptEdit({
				rawArgs: { candidateId: 'C1', text: 'hijack' },
				menu,
				meetingId: 'mtg-menu',
				currentRevision: 3,
				fencedTurnIds: new Set(),
			}),
			{ ok: false, error: 'INVALID_ARGS' },
		)
		assert.deepEqual(
			executeChooseTranscriptEdit({
				rawArgs: { candidateId: 'C999' },
				menu,
				meetingId: 'mtg-menu',
				currentRevision: 3,
				fencedTurnIds: new Set(),
			}),
			{ ok: false, error: 'UNKNOWN_CANDIDATE' },
		)
		assert.deepEqual(
			executeChooseTranscriptEdit({
				rawArgs: { candidateId: 'C1' },
				menu,
				meetingId: 'mtg-menu',
				currentRevision: 4,
				fencedTurnIds: new Set(),
			}),
			{ ok: false, error: 'STALE_REVISION' },
		)
		assert.deepEqual(
			executeChooseTranscriptEdit({
				rawArgs: { candidateId: 'C1' },
				menu,
				meetingId: 'mtg-menu',
				currentRevision: 3,
				fencedTurnIds: new Set(['t-2']),
			}),
			{ ok: false, error: 'FENCED_TURN_PROTECTED' },
		)
		assert.deepEqual(
			executeChooseTranscriptEdit({
				rawArgs: { candidateId: 'C1' },
				menu,
				meetingId: 'mtg-menu',
				currentRevision: 3,
				fencedTurnIds: new Set(),
				alreadyChosenBases: [{ track: 'remote', base: [0, pieces.length] }],
			}),
			{ ok: false, error: 'OVERLAPPING_CHOICE' },
		)
		// Choice on a different track ('mic') does NOT collide with 'remote'
		assert.equal(
			executeChooseTranscriptEdit({
				rawArgs: { candidateId: 'C1' },
				menu,
				meetingId: 'mtg-menu',
				currentRevision: 3,
				fencedTurnIds: new Set(),
				alreadyChosenBases: [{ track: 'mic', base: [0, pieces.length] }],
			}).ok,
			true,
		)

		// Valid choice applies cleanly, preserves both IDs t-1 & t-2, and reveals original when removed
		const accepted = executeChooseTranscriptEdit({
			rawArgs: { candidateId: 'C1' },
			menu,
			meetingId: 'mtg-menu',
			currentRevision: 3,
			fencedTurnIds: new Set(),
		})
		assert.equal(accepted.ok, true)
		if (accepted.ok) {
			const turns = composeTimeline([block], [autoClip, accepted.clip])
			assert.deepEqual(
				turns.map((t) => [t.id, t.speaker, t.text]),
				[
					['t-1', '远端-1', '可以吗？'],
					['t-2', '远端-2', '可以。'],
				],
			)
		}
	})

	it('builds lossless on-demand take.asr substitution and rejects fenced, unverified, empty, or drifted re-ASR', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-repair-take-'))
		try {
			const wavPath = join(dir, 'remote.wav')
			const asset = writePcm16MonoWav(wavPath, makeToneSamples(32_000))
			const pieces = tokenizeLosslessPieces('模糊的原始识别文本。')
			const block: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces,
				est: pieces.map((_, idx) => [idx * 3_200, (idx + 1) * 3_200]),
			}
			const clips: TimelineClip[] = [
				{
					track: 'remote',
					kind: 'asset',
					key: 'primary',
					basis: computeClipBasis(asset),
					value: asset,
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'a1',
					value: {
						base: [0, pieces.length],
						starts: [
							{ id: 't-1', at: 0, voice: '远端-1', confidence: 0.45, flags: ['low_margin'] },
						],
					},
				},
			]

			// Reject fenced turn
			assert.deepEqual(
				await buildLocalizedAsrTake({
					turnId: 't-1',
					blocks: [block],
					clips,
					fencedTurnIds: new Set(['t-1']),
					wavPath,
					transcribeClip: async () => ({ text: '清晰的二次识别文本。' }),
				}),
				{ ok: false, error: 'FENCED_TURN_PROTECTED' },
			)

			// Reject empty output and severe drift
			assert.deepEqual(
				await buildLocalizedAsrTake({
					turnId: 't-1',
					blocks: [block],
					clips,
					fencedTurnIds: new Set(),
					wavPath,
					transcribeClip: async () => ({ text: '   ' }),
				}),
				{ ok: false, error: 'EMPTY_TRANSCRIPT' },
			)
			assert.deepEqual(
				await buildLocalizedAsrTake({
					turnId: 't-1',
					blocks: [block],
					clips,
					fencedTurnIds: new Set(),
					wavPath,
					transcribeClip: async () => ({ text: '超长漂移'.repeat(20) }),
				}),
				{ ok: false, error: 'DRIFT_REJECTED' },
			)

			// Valid re-ASR creates reversible take.asr leaving Take 0 RAW untouched underneath
			const built = await buildLocalizedAsrTake({
				turnId: 't-1',
				blocks: [block],
				clips,
				fencedTurnIds: new Set(),
				wavPath,
				transcribeClip: async () => ({ text: '清晰的二次识别文本。', model: 'stt/default' }),
			})
			assert.equal(built.ok, true)
			if (built.ok) {
				const withTake = composeTimeline([block], [...clips, built.clip])
				assert.equal(withTake[0]!.id, 't-1')
				assert.equal(withTake[0]!.text, '清晰的二次识别文本。')
				assert.equal(withTake[0]!.refined, true)
				const diagWithTake = composeTimelineWithDiagnostics([block], [...clips, built.clip])
				assert.equal(diagWithTake[0]!.sourceLane, 'take.asr')
				// Removing take.asr restores Take 0 losslessly
				const reverted = composeTimeline([block], clips)
				assert.equal(reverted[0]!.text, '模糊的原始识别文本。')
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('hardens first-close repair: deadline cutoff, no verified-speaker erasure, surviving split IDs, and pause-safe merges', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-repair-hardening-'))
		try {
			// 1. Real-time deadline cutoff: stops awaiting hanging inference immediately and discards late result
			const wavPath = join(dir, 'remote.wav')
			const asset = writePcm16MonoWav(wavPath, makeToneSamples(64_000)) // 4s continuous speech
			const pieces1 = tokenizeLosslessPieces('第一段未覆盖。')
			const blk1: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: pieces1,
				est: pieces1.map((_, idx) => [idx * 4_500, Math.min(32_000, (idx + 1) * 4_500)]),
			}
			const baseClips1: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'asset', value: asset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'a1',
					value: {
						base: [0, pieces1.length],
						starts: [{ id: 't-1', at: 0, voice: null, confidence: 0.25, flags: ['uncovered'] }],
					},
				},
			]
			let sawAbortedSignal = false
			const tStart = performance.now()
			const hungRes = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-hang',
				meetingMode: 'remote',
				blocks: [blk1],
				clips: baseClips1,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				budgetMs: 80,
				diarizeClip: async ({ signal }) => {
					await new Promise((r) => setTimeout(r, 600))
					sawAbortedSignal = Boolean(signal?.aborted)
					return {
						model: 'nemotron',
						durationSec: 2,
						sampleRate: 16_000,
						samples: 32_000,
						activity: [[0, 32_000, 's0']],
						assignments: [['s0', '远端-1']],
					}
				},
				allocateTurnId: () => 't-99',
			})
			assert.ok(performance.now() - tStart < 400, 'must stop awaiting immediately at budget expiry')
			assert.equal(hungRes.upserts.length, 0)
			assert.equal(hungRes.repairedWindows, 0)
			await new Promise((r) => setTimeout(r, 650))
			assert.equal(sawAbortedSignal, true)

			// 2. Deficient/empty/unassigned diarization MUST NOT erase a verified low-margin speaker
			const lowMarginClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'asset', value: asset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'a1',
					value: {
						base: [0, pieces1.length],
						starts: [
							{ id: 't-1', at: 0, voice: '远端-1', confidence: 0.65, flags: ['low_margin'] },
						],
					},
				},
			]
			const emptyDiarRes = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-no-erase',
				meetingMode: 'remote',
				blocks: [blk1],
				clips: lowMarginClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				diarizeClip: async () => ({
					model: 'nemotron',
					durationSec: 2,
					sampleRate: 16_000,
					samples: 32_000,
					activity: [[0, 32_000, 's0']],
					assignments: [['s0', null]],
				}),
				allocateTurnId: () => 't-99',
			})
			assert.equal(emptyDiarRes.upserts.length, 0)
			assert.equal(emptyDiarRes.repairedWindows, 0)

			// 3. Multi-row split (A split into A1/A2 while B survives) MUST preserve B's original ID!
			const piecesA = tokenizeLosslessPieces('提问？回答。')
			const piecesB = tokenizeLosslessPieces('继续说。')
			const blkA: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: piecesA,
				est: (
					[
						[0, 6_000],
						[6_000, 14_000],
						[14_000, 16_500],
						[16_500, 17_800],
						[18_000, 25_000],
						[25_000, 32_000],
					] as const
				).slice(0, piecesA.length),
			}
			const blkB: MediaBlock = {
				track: 'remote',
				seq: 2,
				region: 0,
				first: piecesA.length,
				pcm: [32_000, 64_000],
				pieces: piecesB,
				est: piecesB.map((_, i) => [
					32_000 + i * 8_000,
					Math.min(64_000, 32_000 + (i + 1) * 8_000),
				]),
			}
			const splitClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'asset', value: asset },
				{
					track: 'remote',
					kind: 'acoustic.diar',
					key: 'b-1',
					basis: 'd1',
					value: {
						covered: [[0, 64_000]],
						activity: [
							[0, 15_000, 'e0:s0'],
							[18_000, 32_000, 'e0:s1'],
							[32_000, 64_000, 'e0:s2'],
						],
						assignments: [
							['e0:s0', '远端-1'],
							['e0:s1', '远端-2'],
							['e0:s2', '远端-3'],
						],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'a1',
					value: {
						base: [0, piecesA.length],
						starts: [
							{
								id: 't-A',
								at: 0,
								voice: '远端-1',
								confidence: 0.55,
								flags: ['mixed', 'ambiguous'],
							},
						],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-2',
					basis: 'a2',
					value: {
						base: [piecesA.length, piecesA.length + piecesB.length],
						starts: [
							{
								id: 't-B',
								at: piecesA.length,
								voice: '远端-3',
								confidence: 0.65,
								flags: ['low_margin'],
							},
						],
					},
				},
			]
			let seqId = 100
			const splitRes = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-split-ids',
				meetingMode: 'remote',
				blocks: [blkA, blkB],
				clips: splitClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				alignClip: async ({ units }) => {
					const qIdx = units.findIndex((u) => u.includes('？')) + 1
					return {
						model: 'qwen3-forced-aligner',
						durationSec: 4,
						resolutionMs: 80,
						speechOnsetMs: 0,
						speechOffsetMs: 3950,
						units: units.map((u, idx) => {
							if (idx < qIdx) {
								const s = 50 + idx * 250
								return {
									text: u,
									startMs: s,
									endMs: s + 220,
									startSec: s / 1000,
									endSec: (s + 220) / 1000,
								}
							}
							if (idx < piecesA.length) {
								const s = 1200 + (idx - qIdx) * 250
								return {
									text: u,
									startMs: s,
									endMs: s + 220,
									startSec: s / 1000,
									endSec: (s + 220) / 1000,
								}
							}
							const s = 2100 + (idx - piecesA.length) * 400
							return {
								text: u,
								startMs: s,
								endMs: s + 350,
								startSec: s / 1000,
								endSec: (s + 350) / 1000,
							}
						}),
						repaired: false,
						diagnostics: {
							unitCount: units.length,
							zeroDurationCount: 0,
							clampedCount: 0,
							monotonicRepaired: false,
							healthScore: 1,
						},
					}
				},
				allocateTurnId: () => `t-${++seqId}`,
			})
			assert.equal(splitRes.repairedWindows, 1)
			const splitTurns = composeTimeline([blkA, blkB], [...splitClips, ...splitRes.upserts])
			assert.equal(splitTurns.length, 3)
			assert.equal(splitTurns[0]!.id, 't-A')
			assert.equal(splitTurns[1]!.id, 't-101')
			assert.equal(splitTurns[2]!.id, 't-B', 'surviving row B must keep its original ID t-B')

			// 4. Touching estimated rows with a 400ms PCM silence at the seam MUST reject merge
			const pausedWavPath = join(dir, 'paused.wav')
			const pausedPcm = new Int16Array(64_000) // 4.0s
			for (let i = 0; i < 28_800; i++) pausedPcm[i] = i % 2 === 0 ? 2400 : -2400 // 0..1.8s speech
			// 1.8s..2.2s (28_800..35_200) = 400ms silence!
			for (let i = 35_200; i < 64_000; i++) pausedPcm[i] = i % 2 === 0 ? 2400 : -2400 // 2.2s..4.0s speech
			const pausedAsset = writePcm16MonoWav(pausedWavPath, pausedPcm)
			const mPieces1 = tokenizeLosslessPieces('第一句。')
			const mPieces2 = tokenizeLosslessPieces('第二句。')
			const mBlk1: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: mPieces1,
				est: mPieces1.map((_, i) => [
					Math.round((i * 32_000) / mPieces1.length),
					Math.round(((i + 1) * 32_000) / mPieces1.length),
				]),
			}
			const mBlk2: MediaBlock = {
				track: 'remote',
				seq: 2,
				region: 0,
				first: mPieces1.length,
				pcm: [32_000, 64_000],
				pieces: mPieces2,
				est: mPieces2.map((_, i) => [
					32_000 + Math.round((i * 32_000) / mPieces2.length),
					32_000 + Math.round(((i + 1) * 32_000) / mPieces2.length),
				]),
			}
			const mergeClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'asset', value: pausedAsset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'a1',
					value: {
						base: [0, mPieces1.length],
						starts: [{ id: 't-m1', at: 0, voice: null, confidence: 0.25, flags: ['uncovered'] }],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-2',
					basis: 'a2',
					value: {
						base: [mPieces1.length, mPieces1.length + mPieces2.length],
						starts: [
							{
								id: 't-m2',
								at: mPieces1.length,
								voice: null,
								confidence: 0.25,
								flags: ['uncovered'],
							},
						],
					},
				},
			]
			const pausedMergeRes = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-pause-merge',
				meetingMode: 'remote',
				blocks: [mBlk1, mBlk2],
				clips: mergeClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => pausedWavPath,
				diarizeClip: async () => ({
					model: 'nemotron',
					durationSec: 4,
					sampleRate: 16_000,
					samples: 64_000,
					activity: [[0, 64_000, 's0']],
					assignments: [['s0', '远端-1']],
				}),
				allocateTurnId: () => 't-999',
			})
			assert.equal(pausedMergeRes.upserts.filter((c) => c.kind === 'cut.ai').length, 0)

			// Continuous speech (no pause) with verified same voice -> merge IS allowed and retains left ID t-m1
			const contMergeClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'asset', value: asset },
				...mergeClips.slice(1),
			]
			const contMergeRes = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-cont-merge',
				meetingMode: 'remote',
				blocks: [mBlk1, mBlk2],
				clips: contMergeClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				diarizeClip: async () => ({
					model: 'nemotron',
					durationSec: 4,
					sampleRate: 16_000,
					samples: 64_000,
					activity: [[0, 64_000, 's0']],
					assignments: [['s0', '远端-1']],
				}),
				allocateTurnId: () => 't-999',
			})
			const mergedTurns = composeTimeline(
				[mBlk1, mBlk2],
				[...contMergeClips, ...contMergeRes.upserts],
			)
			assert.equal(mergedTurns.length, 1)
			assert.equal(mergedTurns[0]!.id, 't-m1')
			assert.equal(mergedTurns[0]!.speaker, '远端-1')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('rejects oversized rows before ASR inference and bounds drift on short rows in buildLocalizedAsrTake', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-repair-take-bounds-'))
		try {
			const wavPath = join(dir, 'long.wav')
			const longAsset = writePcm16MonoWav(wavPath, makeToneSamples(320_000)) // 20s > 15s cap
			const longPieces = tokenizeLosslessPieces('这是一段超过十五秒的长语音发言记录。')
			const longBlock: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 320_000],
				pieces: longPieces,
				est: longPieces.map((_, i) => [
					Math.round((i * 320_000) / longPieces.length),
					Math.round(((i + 1) * 320_000) / longPieces.length),
				]),
			}
			const longClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'a', value: longAsset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'c1',
					value: {
						base: [0, longPieces.length],
						starts: [
							{ id: 't-long', at: 0, voice: '远端-1', confidence: 0.5, flags: ['low_margin'] },
						],
					},
				},
			]
			let inferCalls = 0
			const tooLong = await buildLocalizedAsrTake({
				turnId: 't-long',
				blocks: [longBlock],
				clips: longClips,
				fencedTurnIds: new Set(),
				wavPath,
				transcribeClip: async () => {
					inferCalls += 1
					return { text: '截断的前十五秒。' }
				},
			})
			assert.deepEqual(tooLong, { ok: false, error: 'ROW_TOO_LONG' })
			assert.equal(inferCalls, 0, 'oversized row must be rejected BEFORE calling ASR')

			const shortWavPath = join(dir, 'short.wav')
			const shortAsset = writePcm16MonoWav(shortWavPath, makeToneSamples(16_000))
			const shortPieces = tokenizeLosslessPieces('好的')
			const shortBlock: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 16_000],
				pieces: shortPieces,
				est: shortPieces.map((_, i) => [i * 8_000, (i + 1) * 8_000]),
			}
			const shortClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'a', value: shortAsset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'c1',
					value: {
						base: [0, shortPieces.length],
						starts: [
							{ id: 't-short', at: 0, voice: '远端-1', confidence: 0.5, flags: ['low_margin'] },
						],
					},
				},
			]
			const shortDrift = await buildLocalizedAsrTake({
				turnId: 't-short',
				blocks: [shortBlock],
				clips: shortClips,
				fencedTurnIds: new Set(),
				wavPath: shortWavPath,
				transcribeClip: async () => ({ text: '这是一段凭空幻觉出来的很长很长的上下文泄漏内容' }),
			})
			assert.deepEqual(shortDrift, { ok: false, error: 'DRIFT_REJECTED' })
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('enforces Round 2 guards: expired multi-window discards upserts, mixed splits meet evidence floor, unassigned joins and split+merge pauses are rejected', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-repair-r2-'))
		try {
			const wavPath = join(dir, 'cont.wav')
			const asset = writePcm16MonoWav(wavPath, makeToneSamples(96_000)) // 6.0s continuous speech

			// 1. Multi-window: Window 1 succeeds, Window 2 expires deadline -> expired run discards upserts
			const w1Pieces = tokenizeLosslessPieces('第一段未覆盖。')
			const w2Pieces = tokenizeLosslessPieces('第二段未覆盖。')
			const w1Blk: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: w1Pieces,
				est: w1Pieces.map((_, i) => [
					Math.round((i * 32_000) / w1Pieces.length),
					Math.round(((i + 1) * 32_000) / w1Pieces.length),
				]),
			}
			const w2Blk: MediaBlock = {
				track: 'remote',
				seq: 2,
				region: 1,
				first: w1Pieces.length,
				pcm: [32_000, 64_000],
				pieces: w2Pieces,
				est: w2Pieces.map((_, i) => [
					32_000 + Math.round((i * 32_000) / w2Pieces.length),
					32_000 + Math.round(((i + 1) * 32_000) / w2Pieces.length),
				]),
			}
			const twoWinClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'a', value: asset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'c1',
					value: {
						base: [0, w1Pieces.length],
						starts: [{ id: 't-w1', at: 0, voice: null, confidence: 0.25, flags: ['uncovered'] }],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-2',
					basis: 'c2',
					value: {
						base: [w1Pieces.length, w1Pieces.length + w2Pieces.length],
						starts: [
							{
								id: 't-w2',
								at: w1Pieces.length,
								voice: null,
								confidence: 0.26,
								flags: ['uncovered'],
							},
						],
					},
				},
			]
			let winCall = 0
			const expiredMulti = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-exp-multi',
				meetingMode: 'remote',
				blocks: [w1Blk, w2Blk],
				clips: twoWinClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				budgetMs: 90,
				diarizeClip: async () => {
					winCall += 1
					if (winCall === 2) {
						await new Promise((r) => setTimeout(r, 300))
					}
					return {
						model: 'nemotron',
						durationSec: 2,
						sampleRate: 16_000,
						samples: 32_000,
						activity: [[0, 32_000, 's0']],
						assignments: [['s0', '远端-1']],
					}
				},
				allocateTurnId: () => 't-x',
			})
			assert.equal(expiredMulti.upserts.length, 0)

			// 2. Mixed 0.69 row splitting into a weak child (<0.70 due to overlap/low-margin on child 2) MUST be rejected
			const mixPieces = tokenizeLosslessPieces('提问？回答。')
			const mixBlk: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: mixPieces,
				est: mixPieces.map((_, i) => [
					Math.round((i * 32_000) / mixPieces.length),
					Math.round(((i + 1) * 32_000) / mixPieces.length),
				]),
			}
			const mixClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'a', value: asset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'c1',
					value: {
						base: [0, mixPieces.length],
						starts: [{ id: 't-mix', at: 0, voice: '远端-1', confidence: 0.69, flags: ['mixed'] }],
					},
				},
			]
			const weakChildSplit = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-weak-child',
				meetingMode: 'remote',
				blocks: [mixBlk],
				clips: mixClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				// Child 1 clean 0..16k; Child 2 has 16k..24k simultaneous overlap (O=0.5 -> conf capped <= 0.69!)
				// and 24k..32k sole 远端-2 (winnerShare=0.65 across child 2)
				diarizeClip: async () => ({
					model: 'nemotron',
					durationSec: 2,
					sampleRate: 16_000,
					samples: 32_000,
					activity: [
						[0, 15_000, 's0'],
						[16_500, 32_000, 's1'],
						[16_500, 20_500, 's2'],
					],
					assignments: [
						['s0', '远端-1'],
						['s1', '远端-2'],
						['s2', null],
					],
				}),
				alignClip: async ({ units }) => {
					const qIdx = units.findIndex((u) => u.includes('？')) + 1
					return {
						model: 'qwen3-forced-aligner',
						durationSec: 2,
						resolutionMs: 80,
						speechOnsetMs: 0,
						speechOffsetMs: 1950,
						units: units.map((u, i) => {
							if (i < qIdx) {
								const s = 50 + i * 250
								return {
									text: u,
									startMs: s,
									endMs: s + 200,
									startSec: s / 1000,
									endSec: (s + 200) / 1000,
								}
							}
							const s = 1050 + (i - qIdx) * 300
							return {
								text: u,
								startMs: s,
								endMs: s + 250,
								startSec: s / 1000,
								endSec: (s + 250) / 1000,
							}
						}),
						repaired: false,
						diagnostics: {
							unitCount: units.length,
							zeroDurationCount: 0,
							clampedCount: 0,
							monotonicRepaired: false,
							healthScore: 1,
						},
					}
				},
				allocateTurnId: () => 't-weak-new',
			})
			assert.equal(weakChildSplit.upserts.filter((c) => c.kind === 'cut.ai').length, 0)
			assert.equal(weakChildSplit.upserts.filter((c) => c.kind === 'acoustic.diar').length, 0)

			// 3. Unassigned speech touching a removed seam (350ms A + 150ms unknown per side = 300ms unknown at join) MUST reject merge
			const uPieces1 = tokenizeLosslessPieces('第一句。')
			const uPieces2 = tokenizeLosslessPieces('第二句。')
			const uBlk1: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: uPieces1,
				est: uPieces1.map((_, i) => [
					Math.round((i * 32_000) / uPieces1.length),
					Math.round(((i + 1) * 32_000) / uPieces1.length),
				]),
			}
			const uBlk2: MediaBlock = {
				track: 'remote',
				seq: 2,
				region: 0,
				first: uPieces1.length,
				pcm: [32_000, 64_000],
				pieces: uPieces2,
				est: uPieces2.map((_, i) => [
					32_000 + Math.round((i * 32_000) / uPieces2.length),
					32_000 + Math.round(((i + 1) * 32_000) / uPieces2.length),
				]),
			}
			const unassignedJoinClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'a', value: asset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'c1',
					value: {
						base: [0, uPieces1.length],
						starts: [{ id: 't-u1', at: 0, voice: null, confidence: 0.25, flags: ['uncovered'] }],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-2',
					basis: 'c2',
					value: {
						base: [uPieces1.length, uPieces1.length + uPieces2.length],
						starts: [
							{
								id: 't-u2',
								at: uPieces1.length,
								voice: null,
								confidence: 0.25,
								flags: ['uncovered'],
							},
						],
					},
				},
			]
			const unassignedJoinRes = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-unassigned-join',
				meetingMode: 'remote',
				blocks: [uBlk1, uBlk2],
				clips: unassignedJoinClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				// 150ms unassigned on left (29600..32000) + 150ms unassigned on right (32000..34400)
				diarizeClip: async () => ({
					model: 'nemotron',
					durationSec: 4,
					sampleRate: 16_000,
					samples: 64_000,
					activity: [
						[0, 29_600, 's0'],
						[29_600, 34_400, 's_unk'],
						[34_400, 64_000, 's0'],
					],
					assignments: [
						['s0', '远端-1'],
						['s_unk', null],
					],
				}),
				allocateTurnId: () => 't-u99',
			})
			assert.equal(unassignedJoinRes.upserts.filter((c) => c.kind === 'cut.ai').length, 0)

			// 4. Combined split A + merge B/C (net row count 3 === 3) across a 400ms PCM pause at B|C MUST reject!
			const comboWavPath = join(dir, 'combo-pause.wav')
			const comboPcm = new Int16Array(96_000) // 6.0s
			for (let i = 0; i < 60_800; i++) comboPcm[i] = i % 2 === 0 ? 2400 : -2400 // 0..3.8s speech
			// 3.8s..4.2s (60_800..67_200) = 400ms silence between B (2..4s) and C (4..6s)!
			for (let i = 67_200; i < 96_000; i++) comboPcm[i] = i % 2 === 0 ? 2400 : -2400 // 4.2s..6.0s speech
			const comboAsset = writePcm16MonoWav(comboWavPath, comboPcm)
			const cPiecesA = tokenizeLosslessPieces('提问？回答。')
			const cPiecesB = tokenizeLosslessPieces('继续。')
			const cPiecesC = tokenizeLosslessPieces('收尾。')
			const cBlkA: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 32_000],
				pieces: cPiecesA,
				est: cPiecesA.map((_, i) => [
					Math.round((i * 32_000) / cPiecesA.length),
					Math.round(((i + 1) * 32_000) / cPiecesA.length),
				]),
			}
			const cBlkB: MediaBlock = {
				track: 'remote',
				seq: 2,
				region: 0,
				first: cPiecesA.length,
				pcm: [32_000, 64_000],
				pieces: cPiecesB,
				est: cPiecesB.map((_, i) => [
					32_000 + Math.round((i * 32_000) / cPiecesB.length),
					32_000 + Math.round(((i + 1) * 32_000) / cPiecesB.length),
				]),
			}
			const cBlkC: MediaBlock = {
				track: 'remote',
				seq: 3,
				region: 0,
				first: cPiecesA.length + cPiecesB.length,
				pcm: [64_000, 96_000],
				pieces: cPiecesC,
				est: cPiecesC.map((_, i) => [
					64_000 + Math.round((i * 32_000) / cPiecesC.length),
					64_000 + Math.round(((i + 1) * 32_000) / cPiecesC.length),
				]),
			}
			const comboClips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'a', value: comboAsset },
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'c1',
					value: {
						base: [0, cPiecesA.length],
						starts: [
							{
								id: 't-cA',
								at: 0,
								voice: '远端-1',
								confidence: 0.55,
								flags: ['mixed', 'ambiguous'],
							},
						],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-2',
					basis: 'c2',
					value: {
						base: [cPiecesA.length, cPiecesA.length + cPiecesB.length],
						starts: [
							{
								id: 't-cB',
								at: cPiecesA.length,
								voice: null,
								confidence: 0.25,
								flags: ['uncovered'],
							},
						],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-3',
					basis: 'c3',
					value: {
						base: [
							cPiecesA.length + cPiecesB.length,
							cPiecesA.length + cPiecesB.length + cPiecesC.length,
						],
						starts: [
							{
								id: 't-cC',
								at: cPiecesA.length + cPiecesB.length,
								voice: null,
								confidence: 0.25,
								flags: ['uncovered'],
							},
						],
					},
				},
			]
			const comboRes = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-combo-split-merge',
				meetingMode: 'remote',
				blocks: [cBlkA, cBlkB, cBlkC],
				clips: comboClips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => comboWavPath,
				// Splits A (0..15k 远端-1, 18k..32k 远端-2) while merging B+C (32k..96k 远端-3) -> net count 3 === 3!
				diarizeClip: async () => ({
					model: 'nemotron',
					durationSec: 6,
					sampleRate: 16_000,
					samples: 96_000,
					activity: [
						[0, 15_000, 's0'],
						[18_000, 32_000, 's1'],
						[32_000, 96_000, 's2'],
					],
					assignments: [
						['s0', '远端-1'],
						['s1', '远端-2'],
						['s2', '远端-3'],
					],
				}),
				alignClip: async ({ units }) => {
					const qIdx = units.findIndex((u) => u.includes('？')) + 1
					return {
						model: 'qwen3-forced-aligner',
						durationSec: 6,
						resolutionMs: 80,
						speechOnsetMs: 0,
						speechOffsetMs: 5950,
						units: units.map((u, idx) => {
							if (idx < qIdx) {
								const s = 50 + idx * 250
								return {
									text: u,
									startMs: s,
									endMs: s + 200,
									startSec: s / 1000,
									endSec: (s + 200) / 1000,
								}
							}
							if (idx < cPiecesA.length) {
								const s = 1200 + (idx - qIdx) * 250
								return {
									text: u,
									startMs: s,
									endMs: s + 200,
									startSec: s / 1000,
									endSec: (s + 200) / 1000,
								}
							}
							if (idx < cPiecesA.length + cPiecesB.length) {
								const s = 2100 + (idx - cPiecesA.length) * 600
								return {
									text: u,
									startMs: s,
									endMs: s + 500,
									startSec: s / 1000,
									endSec: (s + 500) / 1000,
								}
							}
							const s = 4300 + (idx - cPiecesA.length - cPiecesB.length) * 600
							return {
								text: u,
								startMs: s,
								endMs: s + 500,
								startSec: s / 1000,
								endSec: (s + 500) / 1000,
							}
						}),
						repaired: false,
						diagnostics: {
							unitCount: units.length,
							zeroDurationCount: 0,
							clampedCount: 0,
							monotonicRepaired: false,
							healthScore: 1,
						},
					}
				},
				allocateTurnId: () => 't-combo-new',
			})
			assert.equal(
				comboRes.upserts.filter((c) => c.kind === 'cut.ai').length,
				0,
				'combined split+merge across 400ms pause at B|C must be rejected despite unchanged row count',
			)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('skips stateless diarizeClip on already-covered short (<1s) or simultaneous-overlap slivers so orphan voices are never minted', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-repair-sliver-'))
		try {
			const wavPath = join(dir, 'remote.wav')
			const asset = writePcm16MonoWav(wavPath, makeToneSamples(64_000)) // 4.0s
			const pieces = tokenizeLosslessPieces('理的')
			const block: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 6_400], // 400ms sliver
				pieces,
				est: [
					[0, 3_200],
					[3_200, 6_400],
				],
			}
			const clips: TimelineClip[] = [
				{ track: 'remote', kind: 'asset', key: 'primary', basis: 'a', value: asset },
				{
					track: 'remote',
					kind: 'acoustic.diar',
					key: 'live-1',
					basis: 'd1',
					value: {
						covered: [[0, 64_000]],
						activity: [
							[0, 6_400, 'o1:e0:s0'],
							[0, 6_400, 'o1:e0:s1'],
						],
						assignments: [
							['o1:e0:s0', '远端-1'],
							['o1:e0:s1', '远端-2'],
						],
					},
				},
				{
					track: 'remote',
					kind: 'cut.auto',
					key: 'b-1',
					basis: 'c1',
					value: {
						base: [0, 2],
						starts: [
							{
								id: 't-sliver',
								at: 0,
								voice: null,
								confidence: 0.45,
								flags: ['overlap', 'low_margin', 'no_punct'],
								overlap: true,
							},
						],
					},
				},
			]

			// Also test a covered 1.5s simultaneous-overlap row (longer than 1s, still covered + overlap)
			const ovPieces = tokenizeLosslessPieces('大家同时说话确认一下')
			const ovBlock: MediaBlock = {
				track: 'remote',
				seq: 2,
				region: 1,
				first: 2,
				pcm: [16_000, 40_000], // 1.5s
				pieces: ovPieces,
				est: ovPieces.map((_, idx) => [
					16_000 + Math.round((idx * 24_000) / ovPieces.length),
					16_000 + Math.round(((idx + 1) * 24_000) / ovPieces.length),
				]),
			}
			clips.push({
				track: 'remote',
				kind: 'cut.auto',
				key: 'b-2',
				basis: 'c2',
				value: {
					base: [2, 2 + ovPieces.length],
					starts: [
						{
							id: 't-ov-long',
							at: 2,
							voice: null,
							confidence: 0.52,
							flags: ['overlap', 'low_margin'],
							overlap: true,
						},
					],
				},
			})

			let diarCalls = 0
			const res = await runFirstCloseTimelineRepair({
				meetingId: 'mtg-sliver',
				meetingMode: 'remote',
				blocks: [block, ovBlock],
				clips,
				fencedTurnIds: new Set(),
				audioPathForTrack: () => wavPath,
				diarizeClip: async () => {
					diarCalls += 1
					return {
						model: 'batch',
						durationSec: 1.5,
						sampleRate: TIMELINE_SAMPLE_RATE,
						samples: 24_000,
						activity: [[0, 24_000, 's0']],
						assignments: [['s0', '远端-1']],
					}
				},
				allocateTurnId: () => 't-orphan',
			})

			assert.equal(
				diarCalls,
				0,
				'covered <1s or simultaneous-overlap rows must NEVER trigger stateless diarizeClip',
			)
			assert.equal(res.upserts.length, 0)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
