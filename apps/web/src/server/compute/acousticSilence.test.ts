import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	type AcousticEnergyBin,
	isAcousticSilenceFromBins,
	isAcousticSilenceFromPcm16,
} from './acousticSilence.ts'

function makeBins(
	count: number,
	rms: number,
	peak: number,
	overrides?: Record<number, { rms: number; peak: number }>,
): AcousticEnergyBin[] {
	const out: AcousticEnergyBin[] = []
	for (let i = 0; i < count; i++) {
		const ov = overrides?.[i]
		out.push({
			lo: i * 1600,
			hi: (i + 1) * 1600,
			rms: ov?.rms ?? rms,
			peak: ov?.peak ?? peak,
		})
	}
	return out
}

describe('acousticSilence', () => {
	it('treats studio silence as silent in both modes', () => {
		const bins = makeBins(30, 0.001, 0.005)
		assert.equal(isAcousticSilenceFromBins(bins, { mode: 'strict' }), true)
		assert.equal(isAcousticSilenceFromBins(bins, { mode: 'post_empty_asr' }), true)
	})

	it('treats steady MacBook room noise (rms ~0.009) with isolated desk clicks as silent', () => {
		const bins = makeBins(350, 0.0088, 0.042, {
			40: { rms: 0.024, peak: 0.26 },
			180: { rms: 0.022, peak: 0.14 },
		})
		assert.equal(isAcousticSilenceFromBins(bins, { mode: 'strict' }), true)
		assert.equal(isAcousticSilenceFromBins(bins, { mode: 'post_empty_asr' }), true)
	})

	it('rejects real speech bursts above room noise floor as non-silent', () => {
		// 500ms spoken syllable inside a 10s room-noise window
		const bins = makeBins(100, 0.0088, 0.04, {
			20: { rms: 0.032, peak: 0.18 },
			21: { rms: 0.045, peak: 0.25 },
			22: { rms: 0.052, peak: 0.29 },
			23: { rms: 0.038, peak: 0.21 },
			24: { rms: 0.026, peak: 0.14 },
		})
		assert.equal(isAcousticSilenceFromBins(bins, { mode: 'strict' }), false)
		assert.equal(isAcousticSilenceFromBins(bins, { mode: 'post_empty_asr' }), false)
	})

	it('rejects synthetic voiced PCM tones used in tests', () => {
		const tone = new Int16Array(16_000 * 5)
		for (let i = 0; i < tone.length; i++) {
			tone[i] = Math.round(Math.sin(i * 0.12) * 8000)
		}
		assert.equal(isAcousticSilenceFromPcm16(tone, { mode: 'strict' }), false)
		assert.equal(isAcousticSilenceFromPcm16(tone, { mode: 'post_empty_asr' }), false)

		const dcLow = new Int16Array(16_000 * 4).fill(900)
		assert.equal(isAcousticSilenceFromPcm16(dcLow, { mode: 'strict' }), false)
		assert.equal(isAcousticSilenceFromPcm16(dcLow, { mode: 'post_empty_asr' }), false)
	})

	it('preserves 200ms short spoken acknowledgments ("好"/"对") in strict pre-ASR mode', () => {
		const bins = makeBins(120, 0.0088, 0.04, {
			50: { rms: 0.031, peak: 0.17 },
			51: { rms: 0.036, peak: 0.21 },
		})
		assert.equal(isAcousticSilenceFromBins(bins, { mode: 'strict' }), false)
	})

	it('handles short sub-1s ambient click tail after empty ASR without classifying live sub-1s noise as strict silence', () => {
		const tailBins = makeBins(4, 0.0095, 0.04, {
			2: { rms: 0.029, peak: 0.11 },
		})
		assert.equal(isAcousticSilenceFromBins(tailBins, { mode: 'strict' }), false)
		assert.equal(isAcousticSilenceFromBins(tailBins, { mode: 'post_empty_asr' }), true)
	})
})
