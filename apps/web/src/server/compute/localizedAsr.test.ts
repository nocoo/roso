import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
	computeClipBasis,
	type MediaBlock,
	TIMELINE_SAMPLE_RATE,
	type TimelineAsset,
	type TimelineClip,
} from '../timeline.ts'
import {
	buildLocalizedAsrTake,
	extractWavSampleSlice,
	LOCALIZED_ASR_CHUNK_SEC,
	verifyTrackWavIdentity,
} from './localizedAsr.ts'
import { buildPcm16WavHeader } from './wavSlice.ts'

function writeTestWav(path: string, durationSec: number): TimelineAsset {
	const totalSamples = Math.round(durationSec * TIMELINE_SAMPLE_RATE)
	const pcm = Buffer.alloc(totalSamples * 2)
	for (let i = 0; i < totalSamples; i++) {
		pcm.writeInt16LE(Math.round(Math.sin(i * 0.1) * 5000), i * 2)
	}
	const wav = Buffer.concat([buildPcm16WavHeader(pcm.length), pcm])
	writeFileSync(path, wav)
	const pcmSha256 = createHash('sha256').update(pcm).digest('hex')
	return {
		sampleRate: TIMELINE_SAMPLE_RATE,
		samples: totalSamples,
		pcmSha256,
	}
}

describe('compute/localizedAsr (WAV verification + single & chunked take.asr)', () => {
	it('verifies WAV identity, extracts slices, handles <= 30s and > 30s chunked rows, and enforces guards', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-loc-asr-'))
		try {
			const wavPath = join(dir, 'remote.wav')
			const asset = writeTestWav(wavPath, 42)

			assert.equal(verifyTrackWavIdentity(wavPath, asset).ok, true)
			assert.deepEqual(verifyTrackWavIdentity(wavPath, null), {
				ok: false,
				reason: 'missing_asset',
			})
			assert.deepEqual(verifyTrackWavIdentity(join(dir, 'missing.wav'), asset), {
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
			assert.deepEqual(verifyTrackWavIdentity(dir, asset), { ok: false, reason: 'invalid_wav' })

			const slice = extractWavSampleSlice(wavPath, 0, 16_000, LOCALIZED_ASR_CHUNK_SEC)
			assert.equal(slice.clipLo, 0)
			assert.equal(slice.clipHi, 16_000)
			assert.equal(slice.pcm16.length, 16_000)

			// 40s row (> 30s cap -> automatically chunked into 30s + 10s slices!)
			const longBlock: MediaBlock = {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, 40 * TIMELINE_SAMPLE_RATE],
				pieces: ['Original ', 'forty ', 'second ', 'utterance ', 'for ', 'chunked ', 're-ASR.'],
				est: [
					[0, 5 * TIMELINE_SAMPLE_RATE],
					[5 * TIMELINE_SAMPLE_RATE, 10 * TIMELINE_SAMPLE_RATE],
					[10 * TIMELINE_SAMPLE_RATE, 15 * TIMELINE_SAMPLE_RATE],
					[15 * TIMELINE_SAMPLE_RATE, 20 * TIMELINE_SAMPLE_RATE],
					[20 * TIMELINE_SAMPLE_RATE, 25 * TIMELINE_SAMPLE_RATE],
					[25 * TIMELINE_SAMPLE_RATE, 32 * TIMELINE_SAMPLE_RATE],
					[32 * TIMELINE_SAMPLE_RATE, 40 * TIMELINE_SAMPLE_RATE],
				],
			}
			const autoClip: TimelineClip = {
				track: 'remote',
				kind: 'cut.auto',
				key: 'b-1',
				basis: computeClipBasis({ seq: 1, base: [0, 7] }),
				value: {
					base: [0, 7],
					starts: [{ id: 't-001', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
				},
			}
			const assetClip: TimelineClip = {
				track: 'remote',
				kind: 'asset',
				key: 'asset-remote',
				basis: computeClipBasis(asset),
				value: asset,
			}

			// Fenced turn rejected before inference
			const fenced = await buildLocalizedAsrTake({
				turnId: 't-001',
				blocks: [longBlock],
				clips: [autoClip, assetClip],
				fencedTurnIds: new Set(['t-001']),
				wavPath,
				transcribeClip: async () => ({ text: 'should not run' }),
			})
			assert.deepEqual(fenced, { ok: false, error: 'FENCED_TURN_PROTECTED' })

			// Protected text.user rejected
			const protectedRes = await buildLocalizedAsrTake({
				turnId: 't-001',
				blocks: [longBlock],
				clips: [
					autoClip,
					assetClip,
					{
						track: 'remote',
						kind: 'text.user',
						key: 'u-1',
						basis: 'u',
						value: { base: [0, 7], display: 'User edited.' },
					},
				],
				fencedTurnIds: new Set(),
				wavPath,
				transcribeClip: async () => ({ text: 'should not run' }),
			})
			assert.deepEqual(protectedRes, { ok: false, error: 'PROTECTED_ROW' })

			// Chunked > 30s re-ASR succeeds across 2 slices (30s + 10s)
			const seenChunks: Array<[number, number]> = []
			const chunked = await buildLocalizedAsrTake({
				turnId: 't-001',
				blocks: [longBlock],
				clips: [autoClip, assetClip],
				fencedTurnIds: new Set(),
				wavPath,
				transcribeClip: async ({ clipLo, clipHi }) => {
					seenChunks.push([clipLo, clipHi])
					return {
						text: clipLo === 0 ? 'Improved forty second utterance' : 'for chunked re-ASR.',
						model: 'stt/default',
					}
				},
			})
			assert.equal(chunked.ok, true)
			assert.deepEqual(seenChunks, [
				[0, 30 * TIMELINE_SAMPLE_RATE],
				[30 * TIMELINE_SAMPLE_RATE, 40 * TIMELINE_SAMPLE_RATE],
			])
			if (chunked.ok) {
				assert.equal(chunked.previewText, 'Improved forty second utterance for chunked re-ASR.')
				assert.equal(chunked.clip.kind, 'take.asr')
			}

			// Drift rejected on extreme expansion
			const drift = await buildLocalizedAsrTake({
				turnId: 't-001',
				blocks: [longBlock],
				clips: [autoClip, assetClip],
				fencedTurnIds: new Set(),
				wavPath,
				transcribeClip: async () => ({ text: 'x'.repeat(300) }),
			})
			assert.deepEqual(drift, { ok: false, error: 'DRIFT_REJECTED' })

			// Empty transcript rejected
			const empty = await buildLocalizedAsrTake({
				turnId: 't-001',
				blocks: [longBlock],
				clips: [autoClip, assetClip],
				fencedTurnIds: new Set(),
				wavPath,
				transcribeClip: async () => ({ text: '   ' }),
			})
			assert.deepEqual(empty, { ok: false, error: 'EMPTY_TRANSCRIPT' })
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
