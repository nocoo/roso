import { TIMELINE_SAMPLE_RATE } from '../timeline.ts'

export interface AcousticEnergyBin {
	lo: number
	hi: number
	rms: number
	peak: number
}

export const STRICT_SILENCE_MAX_RMS = 0.004
export const STRICT_SILENCE_MAX_PEAK = 0.02
export const POST_ASR_SILENCE_MAX_RMS = 0.008
export const POST_ASR_SILENCE_MAX_PEAK = 0.03

const AMBIENT_STRICT_MAX_FLOOR_RMS = 0.013
const AMBIENT_STRICT_MAX_P50_RMS = 0.014
const AMBIENT_STRICT_MAX_P90_RMS = 0.015
const AMBIENT_STRICT_MIN_DURATION_SAMPLES = TIMELINE_SAMPLE_RATE // 1.0s
const AMBIENT_STRICT_MAX_CONSEC_VOICED_SAMPLES = Math.round(0.2 * TIMELINE_SAMPLE_RATE) // 200ms (< 2 consecutive 100ms voiced bins so short syllables like "好"/"对" are never pre-ASR skipped)
const AMBIENT_STRICT_MAX_VOICED_SAMPLES = Math.round(0.4 * TIMELINE_SAMPLE_RATE) // 400ms
const AMBIENT_STRICT_MAX_VOICED_RATIO = 0.03

const AMBIENT_POST_ASR_MAX_FLOOR_RMS = 0.015
const AMBIENT_POST_ASR_MAX_P50_RMS = 0.015
const AMBIENT_POST_ASR_MAX_P90_RMS = 0.018
const AMBIENT_POST_ASR_MAX_CONSEC_VOICED_SAMPLES = Math.round(0.4 * TIMELINE_SAMPLE_RATE) // 400ms
const AMBIENT_POST_ASR_MAX_VOICED_SAMPLES = Math.round(0.6 * TIMELINE_SAMPLE_RATE) // 600ms
const AMBIENT_POST_ASR_MAX_VOICED_RATIO = 0.05

const AMBIENT_SPEECH_ABS_MIN_RMS = 0.02
const AMBIENT_SPEECH_FLOOR_MULTIPLIER = 2.2

function quantileSorted(sorted: readonly number[], q: number): number {
	if (sorted.length === 0) return 0
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)))
	return sorted[idx]!
}

/**
 * Classifies whether a sequence of energy bins represents silence / steady ambient room noise
 * rather than human speech.
 *
 * - `strict`: pre-ASR zero-block skip. Only skips digital silence or >=1s steady low-level room
 *   noise (p50 <= 0.014, p90 <= 0.015, <300ms contiguous burst above adaptive threshold), so
 *   quiet speech and synthetic test tones (>=0.015 RMS) are never dropped.
 * - `post_empty_asr`: invoked only after Batch STT already inspected the WAV and returned 0 phrases.
 *   Tolerates brief single-frame desk/keyboard clicks while keeping genuine voiced speech unresolved.
 */
export function isAcousticSilenceFromBins(
	bins: readonly AcousticEnergyBin[],
	options?: {
		mode?: 'strict' | 'post_empty_asr'
		ambientFloorRms?: number
	},
): boolean {
	if (bins.length === 0) return false
	const mode = options?.mode ?? 'strict'

	let allStudioSilent = true
	let maxPeak = 0
	let weightedSqSum = 0
	let totalSamples = 0
	const rmsList: number[] = []

	for (const b of bins) {
		const dur = Math.max(0, b.hi - b.lo)
		if (dur === 0) continue
		totalSamples += dur
		rmsList.push(b.rms)
		weightedSqSum += b.rms * b.rms * dur
		if (b.peak > maxPeak) maxPeak = b.peak
		if (b.rms >= STRICT_SILENCE_MAX_RMS || b.peak >= STRICT_SILENCE_MAX_PEAK) {
			allStudioSilent = false
		}
	}

	if (totalSamples <= 0 || rmsList.length === 0) return false
	if (allStudioSilent) return true

	const overallRms = Math.sqrt(weightedSqSum / totalSamples)
	if (
		mode === 'post_empty_asr' &&
		overallRms < POST_ASR_SILENCE_MAX_RMS &&
		maxPeak < POST_ASR_SILENCE_MAX_PEAK
	) {
		return true
	}

	rmsList.sort((a, b) => a - b)
	const p20 = quantileSorted(rmsList, 0.2)
	const p50 = quantileSorted(rmsList, 0.5)
	const p90 = quantileSorted(rmsList, 0.9)

	if (mode === 'strict') {
		if (totalSamples < AMBIENT_STRICT_MIN_DURATION_SAMPLES || rmsList.length < 6) {
			return false
		}
		const floor =
			options?.ambientFloorRms !== undefined && options.ambientFloorRms > 0
				? Math.min(options.ambientFloorRms, p20)
				: p20
		if (
			floor > AMBIENT_STRICT_MAX_FLOOR_RMS ||
			p50 > AMBIENT_STRICT_MAX_P50_RMS ||
			p90 > AMBIENT_STRICT_MAX_P90_RMS
		) {
			return false
		}
		const speechThresh = Math.max(
			AMBIENT_SPEECH_ABS_MIN_RMS,
			floor * AMBIENT_SPEECH_FLOOR_MULTIPLIER,
		)
		let voicedSamples = 0
		let consecSamples = 0
		let maxConsecSamples = 0
		for (const b of bins) {
			const dur = Math.max(0, b.hi - b.lo)
			if (dur === 0) continue
			if (b.rms >= speechThresh) {
				voicedSamples += dur
				consecSamples += dur
				if (consecSamples > maxConsecSamples) maxConsecSamples = consecSamples
			} else {
				consecSamples = 0
			}
		}
		return (
			maxConsecSamples < AMBIENT_STRICT_MAX_CONSEC_VOICED_SAMPLES &&
			voicedSamples <=
				Math.min(AMBIENT_STRICT_MAX_VOICED_SAMPLES, totalSamples * AMBIENT_STRICT_MAX_VOICED_RATIO)
		)
	}

	// post_empty_asr: handle both sub-1s trailing tails and full windows
	if (totalSamples < AMBIENT_STRICT_MIN_DURATION_SAMPLES) {
		if (p50 > AMBIENT_POST_ASR_MAX_P50_RMS) return false
		let consecSamples = 0
		let maxConsecSamples = 0
		for (const b of bins) {
			const dur = Math.max(0, b.hi - b.lo)
			if (dur === 0) continue
			if (b.rms >= 0.025) {
				consecSamples += dur
				if (consecSamples > maxConsecSamples) maxConsecSamples = consecSamples
			} else {
				consecSamples = 0
			}
		}
		return maxConsecSamples < AMBIENT_STRICT_MAX_CONSEC_VOICED_SAMPLES
	}

	const floor =
		options?.ambientFloorRms !== undefined && options.ambientFloorRms > 0
			? Math.min(options.ambientFloorRms, p20)
			: p20
	if (
		floor > AMBIENT_POST_ASR_MAX_FLOOR_RMS ||
		p50 > AMBIENT_POST_ASR_MAX_P50_RMS ||
		p90 > AMBIENT_POST_ASR_MAX_P90_RMS
	) {
		return false
	}
	const speechThresh = Math.max(AMBIENT_SPEECH_ABS_MIN_RMS, floor * AMBIENT_SPEECH_FLOOR_MULTIPLIER)
	let voicedSamples = 0
	let consecSamples = 0
	let maxConsecSamples = 0
	for (const b of bins) {
		const dur = Math.max(0, b.hi - b.lo)
		if (dur === 0) continue
		if (b.rms >= speechThresh) {
			voicedSamples += dur
			consecSamples += dur
			if (consecSamples > maxConsecSamples) maxConsecSamples = consecSamples
		} else {
			consecSamples = 0
		}
	}
	return (
		maxConsecSamples < AMBIENT_POST_ASR_MAX_CONSEC_VOICED_SAMPLES &&
		voicedSamples <=
			Math.min(
				AMBIENT_POST_ASR_MAX_VOICED_SAMPLES,
				totalSamples * AMBIENT_POST_ASR_MAX_VOICED_RATIO,
			)
	)
}

export function computeRawPcmEnergy(pcm: Int16Array): { rms: number; peak: number } {
	if (pcm.length === 0) return { rms: 0, peak: 0 }
	let sumSq = 0
	let peak = 0
	for (let i = 0; i < pcm.length; i++) {
		const v = pcm[i]! / 32768
		sumSq += v * v
		const a = v < 0 ? -v : v
		if (a > peak) peak = a
	}
	return {
		rms: Math.sqrt(sumSq / pcm.length),
		peak,
	}
}

export function isAcousticSilenceFromPcm16(
	pcm: Int16Array,
	options?: {
		mode?: 'strict' | 'post_empty_asr'
		frameSamples?: number
		ambientFloorRms?: number
	},
): boolean {
	if (pcm.length === 0) return true
	const frameSamples = Math.max(160, Math.round(options?.frameSamples ?? 1600))
	const bins: AcousticEnergyBin[] = []
	for (let off = 0; off < pcm.length; off += frameSamples) {
		const end = Math.min(pcm.length, off + frameSamples)
		const len = end - off
		if (len <= 0) continue
		const { rms, peak } = computeRawPcmEnergy(pcm.subarray(off, end))
		bins.push({
			lo: off,
			hi: end,
			rms,
			peak,
		})
	}
	return isAcousticSilenceFromBins(bins, {
		mode: options?.mode,
		ambientFloorRms: options?.ambientFloorRms,
	})
}
