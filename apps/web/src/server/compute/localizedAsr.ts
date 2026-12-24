import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import type { AudioTrack } from '../../shared/types.ts'
import {
	type AlternateTakeClip,
	composeTimelineWithDiagnostics,
	computeClipBasis,
	estimatePieceSpans,
	type MediaBlock,
	normalizeSpans,
	type SampleSpan,
	TIMELINE_SAMPLE_RATE,
	type TimelineAsset,
	type TimelineClip,
	tokenizeLosslessPieces,
} from '../timeline.ts'
import { computeRawPcmEnergy } from '../wavWriter.ts'
import { buildPcm16WavHeader } from './wavSlice.ts'

export const LOCALIZED_ASR_CHUNK_SEC = 30
export const LOCALIZED_ASR_CHUNK_SAMPLES = LOCALIZED_ASR_CHUNK_SEC * TIMELINE_SAMPLE_RATE
export const LOCALIZED_ASR_MAX_ROW_SEC = 120
export const LOCALIZED_ASR_MAX_ROW_SAMPLES = LOCALIZED_ASR_MAX_ROW_SEC * TIMELINE_SAMPLE_RATE
const VOICED_BIN_SAMPLES = 320 // 20ms at 16kHz
const VOICED_RMS_THRESHOLD = 0.01

export interface VerifiedWavInfo {
	ok: true
	dataOffset: number
	totalSamples: number
	pcmSha256: string
}

export interface UnverifiedWavInfo {
	ok: false
	reason:
		| 'missing_asset'
		| 'missing_file'
		| 'invalid_wav'
		| 'length_mismatch'
		| 'digest_mismatch'
		| 'io_error'
}

export type WavVerificationResult = VerifiedWavInfo | UnverifiedWavInfo

export type LocalizedAsrTakeResult =
	| { ok: true; clip: TimelineClip; originalText: string; previewText: string }
	| {
			ok: false
			error:
				| 'ROW_NOT_FOUND'
				| 'FENCED_TURN_PROTECTED'
				| 'PROTECTED_ROW'
				| 'UNVERIFIED_AUDIO'
				| 'ROW_TOO_LONG'
				| 'AUDIO_BOUNDS_MISMATCH'
				| 'EMPTY_TRANSCRIPT'
				| 'DRIFT_REJECTED'
	  }

function readExactSync(
	fd: number,
	target: Buffer,
	targetOffset: number,
	length: number,
	position: number,
): number {
	let readTotal = 0
	while (readTotal < length) {
		const n = readSync(
			fd,
			target,
			targetOffset + readTotal,
			length - readTotal,
			position + readTotal,
		)
		if (n <= 0) break
		readTotal += n
	}
	return readTotal
}

function parsePcm16MonoWavLayout(
	fd: number,
): { dataOffset: number; dataSize: number; totalSamples: number } | null {
	const stat = fstatSync(fd)
	if (!stat.isFile()) return null
	const fileSize = stat.size
	if (fileSize < 44) return null
	const riff = Buffer.allocUnsafe(12)
	if (readExactSync(fd, riff, 0, 12, 0) < 12) return null
	if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') {
		return null
	}
	let fmtFound = false
	let audioFormat = 0
	let channels = 0
	let sampleRate = 0
	let bitsPerSample = 0
	let blockAlign = 0
	let dataOffset = -1
	let dataSize = 0
	const hdr = Buffer.allocUnsafe(8)
	const fmt = Buffer.allocUnsafe(16)
	let offset = 12
	while (offset + 8 <= fileSize) {
		if (readExactSync(fd, hdr, 0, 8, offset) < 8) break
		const id = hdr.toString('ascii', 0, 4)
		const size = hdr.readUInt32LE(4)
		const bodyStart = offset + 8
		if (id === 'fmt ' && bodyStart + 16 <= fileSize) {
			if (readExactSync(fd, fmt, 0, 16, bodyStart) < 16) break
			audioFormat = fmt.readUInt16LE(0)
			channels = fmt.readUInt16LE(2)
			sampleRate = fmt.readUInt32LE(4)
			blockAlign = fmt.readUInt16LE(12)
			bitsPerSample = fmt.readUInt16LE(14)
			fmtFound = true
		} else if (id === 'data') {
			dataOffset = bodyStart
			const remaining = Math.max(0, fileSize - bodyStart)
			dataSize = size >= 0x7fffff00 || size > remaining ? remaining : size
			break
		}
		const nextOffset = bodyStart + size + (size % 2)
		if (nextOffset <= offset) break
		offset = nextOffset
	}
	if (
		!fmtFound ||
		dataOffset < 0 ||
		audioFormat !== 1 ||
		channels !== 1 ||
		sampleRate !== TIMELINE_SAMPLE_RATE ||
		bitsPerSample !== 16 ||
		blockAlign !== 2
	) {
		return null
	}
	const alignedBytes = dataSize - (dataSize % 2)
	if (alignedBytes <= 0) return null
	return { dataOffset, dataSize: alignedBytes, totalSamples: alignedBytes / 2 }
}

/**
 * Stream-verify on-disk PCM16 16kHz mono WAV against its sealed TimelineAsset digest
 * without loading the full recording into RAM.
 */
export function verifyTrackWavIdentity(
	wavPath: string,
	asset: TimelineAsset | null | undefined,
): WavVerificationResult {
	if (!asset || !asset.pcmSha256 || asset.samples <= 0) {
		return { ok: false, reason: 'missing_asset' }
	}
	if (!wavPath || !existsSync(wavPath)) {
		return { ok: false, reason: 'missing_file' }
	}
	let fd: number | null = null
	try {
		fd = openSync(wavPath, 'r')
		const layout = parsePcm16MonoWavLayout(fd)
		if (!layout) return { ok: false, reason: 'invalid_wav' }
		if (layout.totalSamples !== asset.samples) {
			return { ok: false, reason: 'length_mismatch' }
		}
		const hash = createHash('sha256')
		const chunk = Buffer.allocUnsafe(64 * 1024)
		let remaining = layout.dataSize
		let pos = layout.dataOffset
		while (remaining > 0) {
			const toRead = Math.min(chunk.length, remaining)
			const n = readExactSync(fd, chunk, 0, toRead, pos)
			if (n <= 0) break
			hash.update(n === chunk.length ? chunk : chunk.subarray(0, n))
			pos += n
			remaining -= n
		}
		if (remaining > 0) return { ok: false, reason: 'length_mismatch' }
		const digest = hash.digest('hex')
		if (digest !== asset.pcmSha256) {
			return { ok: false, reason: 'digest_mismatch' }
		}
		return {
			ok: true,
			dataOffset: layout.dataOffset,
			totalSamples: layout.totalSamples,
			pcmSha256: digest,
		}
	} catch {
		return { ok: false, reason: 'io_error' }
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd)
			} catch {
				// Ignore close failure
			}
		}
	}
}

/**
 * Extract an exact sample-range [loSample, hiSample) from a 16kHz mono PCM16 WAV into a
 * standalone RIFF WAVE Buffer (never loads the entire recording into RAM).
 */
export function extractWavSampleSlice(
	wavPath: string,
	loSample: number,
	hiSample: number,
	maxSec = LOCALIZED_ASR_CHUNK_SEC,
): { wavBuffer: Buffer; clipLo: number; clipHi: number; pcm16: Int16Array } {
	const fd = openSync(wavPath, 'r')
	try {
		const layout = parsePcm16MonoWavLayout(fd)
		if (!layout) throw new Error('WAV must be 16kHz mono PCM16')
		const safeLo = Math.max(0, Math.min(layout.totalSamples - 1, Math.round(loSample)))
		const maxSamples = Math.max(1, Math.round(maxSec * TIMELINE_SAMPLE_RATE))
		const safeHi = Math.max(
			safeLo + 1,
			Math.min(layout.totalSamples, Math.round(hiSample), safeLo + maxSamples),
		)
		const sliceBytes = (safeHi - safeLo) * 2
		const pcmBuf = Buffer.allocUnsafe(sliceBytes)
		const bytesRead = readExactSync(fd, pcmBuf, 0, sliceBytes, layout.dataOffset + safeLo * 2)
		const aligned = bytesRead - (bytesRead % 2)
		if (aligned <= 0) throw new Error('WAV slice contains no PCM frames')

		const header = buildPcm16WavHeader(aligned)
		const wavBuffer = Buffer.concat([
			header,
			aligned === sliceBytes ? pcmBuf : pcmBuf.subarray(0, aligned),
		])
		const actualSamples = aligned / 2
		const pcm16 = new Int16Array(actualSamples)
		for (let i = 0; i < actualSamples; i++) {
			pcm16[i] = pcmBuf.readInt16LE(i * 2)
		}
		return {
			wavBuffer,
			clipLo: safeLo,
			clipHi: safeLo + actualSamples,
			pcm16,
		}
	} finally {
		closeSync(fd)
	}
}

export function computeVoicedSpansFromPcm(pcm16: Int16Array, clipLo: number): SampleSpan[] {
	const spans: SampleSpan[] = []
	for (let offset = 0; offset < pcm16.length; offset += VOICED_BIN_SAMPLES) {
		const end = Math.min(pcm16.length, offset + VOICED_BIN_SAMPLES)
		const { rms } = computeRawPcmEnergy(pcm16.subarray(offset, end))
		if (rms >= VOICED_RMS_THRESHOLD) {
			spans.push([clipLo + offset, clipLo + end])
		}
	}
	return normalizeSpans(spans)
}

function collectProtectedPieceSpans(
	clips: readonly TimelineClip[],
	track: AudioTrack,
): SampleSpan[] {
	const spans: SampleSpan[] = []
	for (const clip of clips) {
		if (clip.track !== track) continue
		if (clip.kind === 'cut.user' || clip.kind === 'text.user' || clip.kind === 'take.external') {
			spans.push(clip.value.base)
		}
	}
	return normalizeSpans(spans)
}

function spansOverlap(spans: readonly SampleSpan[], lo: number, hi: number): boolean {
	for (const [sLo, sHi] of spans) {
		if (sHi > lo && sLo < hi) return true
	}
	return false
}

/**
 * On-demand single-row localized re-ASR producing an atomic, previewable `take.asr`
 * anchored to `[first, after)` and `[lo, hi)` while preserving Take 0 RAW underneath.
 * Supports rows up to 120s (chunked into <= 30s slices when > 30s) and rejects protected rows,
 * unverified audio, or severe transcript length drift.
 */
export async function buildLocalizedAsrTake(input: {
	turnId: string
	blocks: readonly MediaBlock[]
	clips: readonly TimelineClip[]
	fencedTurnIds: ReadonlySet<string>
	wavPath: string
	transcribeClip: (req: { wavBuffer: Buffer; clipLo: number; clipHi: number }) => Promise<{
		text: string
		model?: string
	}>
}): Promise<LocalizedAsrTakeResult> {
	const allRows = composeTimelineWithDiagnostics(input.blocks, input.clips)
	const row = allRows.find((r) => r.turn.id === input.turnId)
	if (!row) return { ok: false, error: 'ROW_NOT_FOUND' }
	if (input.fencedTurnIds.has(row.turn.id)) return { ok: false, error: 'FENCED_TURN_PROTECTED' }
	if (row.sourceLane !== 'cut.auto' && row.sourceLane !== 'cut.ai') {
		return { ok: false, error: 'PROTECTED_ROW' }
	}

	const protectedSpans = collectProtectedPieceSpans(input.clips, row.track)
	if (spansOverlap(protectedSpans, row.firstPiece, row.afterPiece)) {
		return { ok: false, error: 'PROTECTED_ROW' }
	}

	const assetClip = input.clips.find((c) => c.track === row.track && c.kind === 'asset')
	const asset = assetClip && assetClip.kind === 'asset' ? assetClip.value : null
	const wavCheck = verifyTrackWavIdentity(input.wavPath, asset)
	if (!wavCheck.ok) return { ok: false, error: 'UNVERIFIED_AUDIO' }

	const rowLo = row.samples[0]
	const rowHi = row.samples[1]
	const rowSamples = rowHi - rowLo
	if (rowSamples > LOCALIZED_ASR_MAX_ROW_SAMPLES) {
		return { ok: false, error: 'ROW_TOO_LONG' }
	}
	if (rowSamples <= 0 || rowLo < 0 || rowHi > wavCheck.totalSamples) {
		return { ok: false, error: 'AUDIO_BOUNDS_MISMATCH' }
	}

	const chunkTexts: string[] = []
	const allVoiced: SampleSpan[] = []
	let modelName = 'stt/default'
	for (let lo = rowLo; lo < rowHi; lo += LOCALIZED_ASR_CHUNK_SAMPLES) {
		const hi = Math.min(rowHi, lo + LOCALIZED_ASR_CHUNK_SAMPLES)
		let slice: { wavBuffer: Buffer; clipLo: number; clipHi: number; pcm16: Int16Array }
		try {
			slice = extractWavSampleSlice(input.wavPath, lo, hi, LOCALIZED_ASR_CHUNK_SEC)
		} catch {
			return { ok: false, error: 'UNVERIFIED_AUDIO' }
		}
		if (slice.clipLo !== lo || slice.clipHi !== hi) {
			return { ok: false, error: 'AUDIO_BOUNDS_MISMATCH' }
		}
		allVoiced.push(...computeVoicedSpansFromPcm(slice.pcm16, slice.clipLo))
		const res = await input.transcribeClip({
			wavBuffer: slice.wavBuffer,
			clipLo: slice.clipLo,
			clipHi: slice.clipHi,
		})
		if (res.model) modelName = res.model
		const part = res.text.trim()
		if (part) chunkTexts.push(part)
	}

	const cleanText = chunkTexts.join(' ').trim()
	if (!cleanText) return { ok: false, error: 'EMPTY_TRANSCRIPT' }

	const origLen = row.turn.text.replace(/\s+/g, '').length
	const nextLen = cleanText.replace(/\s+/g, '').length
	if (origLen === 0 || nextLen === 0) return { ok: false, error: 'EMPTY_TRANSCRIPT' }
	if (origLen < 6) {
		const maxShortLen = Math.max(origLen * 3, origLen + 4)
		const minShortLen = Math.max(1, Math.ceil(origLen * 0.4))
		if (nextLen > maxShortLen || nextLen < minShortLen) {
			return { ok: false, error: 'DRIFT_REJECTED' }
		}
	} else if (nextLen > Math.ceil(origLen * 2.5) || nextLen < Math.ceil(origLen * 0.4)) {
		return { ok: false, error: 'DRIFT_REJECTED' }
	}

	const pieces = tokenizeLosslessPieces(cleanText)
	if (pieces.length === 0) return { ok: false, error: 'EMPTY_TRANSCRIPT' }
	const times = estimatePieceSpans(pieces, normalizeSpans(allVoiced), [rowLo, rowHi])

	const value: AlternateTakeClip = {
		base: [row.firstPiece, row.afterPiece],
		pcm: [rowLo, rowHi],
		pieces,
		times,
	}
	const clip: TimelineClip = {
		track: row.track,
		kind: 'take.asr',
		key: `take-${row.firstPiece}-${row.afterPiece}`,
		basis: computeClipBasis({
			pcmSha256: wavCheck.pcmSha256,
			base: value.base,
			pcm: value.pcm,
			model: modelName,
		}),
		value,
	}
	return { ok: true, clip, originalText: row.turn.text, previewText: cleanText }
}
