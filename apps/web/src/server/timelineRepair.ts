import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { type FileHandle, open as openAsync } from 'node:fs/promises'
import type { AudioTrack, RecordingMode } from '../shared/types.ts'
import type { KiwyAlignmentClipResult, KiwyBatchDiarizationClipResult } from './audioIntel.ts'
import {
	type AlternateTakeClip,
	type ComposedTurnDiagnostic,
	type CutPlan,
	type CutStart,
	composeTimelineWithDiagnostics,
	computeClipBasis,
	type DiarActivity,
	type DiarAssignment,
	type DiarSnapshot,
	estimatePieceSpans,
	type MediaBlock,
	msToSamples,
	normalizeSpans,
	pickWinnerAndMargin,
	pieceHasClauseOrSentencePunct,
	proposeBlockCuts,
	type SampleSpan,
	sweepAcousticWindow,
	TIMELINE_SAMPLE_RATE,
	type TimelineAsset,
	type TimelineClip,
	tokenizeLosslessPieces,
} from './timeline.ts'
import { DEFAULT_RMS_SPEECH_THRESHOLD, RMS_BIN_SAMPLES } from './trackCapture.ts'

export const REPAIR_CONFIDENCE_THRESHOLD = 0.7
export const REPAIR_MAX_WINDOWS = 12
export const REPAIR_MAX_WINDOW_SEC = 15
export const REPAIR_MAX_WINDOW_SAMPLES = REPAIR_MAX_WINDOW_SEC * TIMELINE_SAMPLE_RATE
export const REPAIR_MAX_TOTAL_SEC = 180
export const REPAIR_MAX_TOTAL_SAMPLES = REPAIR_MAX_TOTAL_SEC * TIMELINE_SAMPLE_RATE
export const REPAIR_CONTEXT_PAD_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 500ms
export const REPAIR_FIRST_CLOSE_BUDGET_MS = 10_000
export const REPAIR_MAX_ALIGN_SEC = 300
export const REPAIR_PAUSE_MERGE_BLOCK_SAMPLES = Math.round(0.24 * TIMELINE_SAMPLE_RATE) // 240ms
const MERGE_SEAM_VERIFY_SIDE_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 500ms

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
		| 'budget_exceeded'
}

export type WavVerificationResult = VerifiedWavInfo | UnverifiedWavInfo

function readExactSync(
	fd: number,
	target: Buffer,
	targetOffset: number,
	length: number,
	position: number,
): number {
	let total = 0
	while (total < length) {
		const n = readSync(fd, target, targetOffset + total, length - total, position + total)
		if (n <= 0) break
		total += n
	}
	return total
}

function parsePcm16MonoWavLayout(fd: number): {
	dataOffset: number
	dataSize: number
	totalSamples: number
} | null {
	const fileSize = fstatSync(fd).size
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

	const header = Buffer.allocUnsafe(8)
	const fmt = Buffer.allocUnsafe(16)
	let offset = 12
	while (offset + 8 <= fileSize) {
		if (readExactSync(fd, header, 0, 8, offset) < 8) break
		const id = header.toString('ascii', 0, 4)
		const size = header.readUInt32LE(4)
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

function classifyFsError(err: unknown): 'missing_file' | 'io_error' {
	const code =
		err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : ''
	return code === 'ENOENT' ? 'missing_file' : 'io_error'
}

async function readExactAsync(
	fh: FileHandle,
	target: Buffer,
	targetOffset: number,
	length: number,
	position: number,
): Promise<number> {
	let total = 0
	while (total < length) {
		const res = await fh.read(target, targetOffset + total, length - total, position + total)
		if (res.bytesRead <= 0) break
		total += res.bytesRead
	}
	return total
}

async function parsePcm16MonoWavLayoutAsync(fh: FileHandle): Promise<{
	dataOffset: number
	dataSize: number
	totalSamples: number
} | null> {
	const fileSize = (await fh.stat()).size
	if (fileSize < 44) return null
	const riff = Buffer.allocUnsafe(12)
	if ((await readExactAsync(fh, riff, 0, 12, 0)) < 12) return null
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

	const header = Buffer.allocUnsafe(8)
	const fmt = Buffer.allocUnsafe(16)
	let offset = 12
	while (offset + 8 <= fileSize) {
		if ((await readExactAsync(fh, header, 0, 8, offset)) < 8) break
		const id = header.toString('ascii', 0, 4)
		const size = header.readUInt32LE(4)
		const bodyStart = offset + 8
		if (id === 'fmt ' && bodyStart + 16 <= fileSize) {
			if ((await readExactAsync(fh, fmt, 0, 16, bodyStart)) < 16) break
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
 * without loading the full recording into RAM. Never throws on I/O failures.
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
	} catch (err) {
		return { ok: false, reason: classifyFsError(err) }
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
 * Interruptible async WAV verifier racing open, stat, header parse, and every 64 KiB read against
 * one absolute wall-clock deadline so stalled I/O can never block meeting finalization past budget.
 */
export async function verifyTrackWavIdentityAsync(
	wavPath: string,
	asset: TimelineAsset | null | undefined,
	options?: { deadlineMs?: number; nowMs?: () => number; signal?: AbortSignal },
): Promise<WavVerificationResult> {
	if (!asset || !asset.pcmSha256 || asset.samples <= 0) {
		return { ok: false, reason: 'missing_asset' }
	}
	if (!wavPath) {
		return { ok: false, reason: 'missing_file' }
	}
	const now = options?.nowMs ?? (() => performance.now())
	const deadlineMs = options?.deadlineMs
	const signal = options?.signal
	const runBounded = async <T>(
		p: Promise<T>,
	): Promise<{ timedOut: false; value: T } | { timedOut: true }> => {
		if (deadlineMs === undefined && !signal) {
			return { timedOut: false, value: await p }
		}
		const rem = deadlineMs !== undefined ? deadlineMs - now() : 60_000
		if (rem <= 0 || signal?.aborted) {
			void p.catch(() => {})
			return { timedOut: true }
		}
		const awaited = await awaitWithDeadline(p, rem, signal)
		if (awaited.timedOut || (deadlineMs !== undefined && now() >= deadlineMs) || signal?.aborted) {
			return { timedOut: true }
		}
		return awaited
	}

	if ((deadlineMs !== undefined && now() >= deadlineMs) || signal?.aborted) {
		return { ok: false, reason: 'budget_exceeded' }
	}
	let fh: FileHandle | null = null
	let timedOutPendingIo: Promise<unknown> | null = null
	try {
		const openPromise = openAsync(wavPath, 'r')
		const opened = await runBounded(openPromise)
		if (opened.timedOut) {
			void openPromise.then(
				(h) => h.close().catch(() => {}),
				() => {},
			)
			return { ok: false, reason: 'budget_exceeded' }
		}
		fh = opened.value

		const layoutPromise = parsePcm16MonoWavLayoutAsync(fh)
		const layoutRes = await runBounded(layoutPromise)
		if (layoutRes.timedOut) {
			timedOutPendingIo = layoutPromise
			return { ok: false, reason: 'budget_exceeded' }
		}
		const layout = layoutRes.value
		if (!layout) return { ok: false, reason: 'invalid_wav' }
		if (layout.totalSamples !== asset.samples) {
			return { ok: false, reason: 'length_mismatch' }
		}
		const hash = createHash('sha256')
		const chunk = Buffer.allocUnsafe(64 * 1024)
		let remaining = layout.dataSize
		let pos = layout.dataOffset
		while (remaining > 0) {
			if ((deadlineMs !== undefined && now() >= deadlineMs) || signal?.aborted) {
				return { ok: false, reason: 'budget_exceeded' }
			}
			const toRead = Math.min(chunk.length, remaining)
			const readPromise = readExactAsync(fh, chunk, 0, toRead, pos)
			const readRes = await runBounded(readPromise)
			if (readRes.timedOut) {
				timedOutPendingIo = readPromise
				return { ok: false, reason: 'budget_exceeded' }
			}
			const n = readRes.value
			if (n <= 0) break
			hash.update(n === chunk.length ? chunk : chunk.subarray(0, n))
			pos += n
			remaining -= n
		}
		if ((deadlineMs !== undefined && now() >= deadlineMs) || signal?.aborted) {
			return { ok: false, reason: 'budget_exceeded' }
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
	} catch (err) {
		return { ok: false, reason: classifyFsError(err) }
	} finally {
		if (fh) {
			const handle = fh
			if (timedOutPendingIo) {
				void timedOutPendingIo.catch(() => {}).finally(() => handle.close().catch(() => {}))
			} else {
				await handle.close().catch(() => {})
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
	maxSec = REPAIR_MAX_WINDOW_SEC,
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
		const out = Buffer.allocUnsafe(44 + sliceBytes)
		const bytesRead = readExactSync(fd, out, 44, sliceBytes, layout.dataOffset + safeLo * 2)
		const aligned = bytesRead - (bytesRead % 2)
		if (aligned <= 0) throw new Error('WAV slice contains no PCM frames')

		out.write('RIFF', 0, 'ascii')
		out.writeUInt32LE(36 + aligned, 4)
		out.write('WAVE', 8, 'ascii')
		out.write('fmt ', 12, 'ascii')
		out.writeUInt32LE(16, 16)
		out.writeUInt16LE(1, 20)
		out.writeUInt16LE(1, 22)
		out.writeUInt32LE(TIMELINE_SAMPLE_RATE, 24)
		out.writeUInt32LE(TIMELINE_SAMPLE_RATE * 2, 28)
		out.writeUInt16LE(2, 32)
		out.writeUInt16LE(16, 34)
		out.write('data', 36, 'ascii')
		out.writeUInt32LE(aligned, 40)

		const actualSamples = aligned / 2
		const pcm16 = new Int16Array(actualSamples)
		for (let i = 0; i < actualSamples; i++) {
			pcm16[i] = out.readInt16LE(44 + i * 2)
		}
		return {
			wavBuffer: aligned === sliceBytes ? out : out.subarray(0, 44 + aligned),
			clipLo: safeLo,
			clipHi: safeLo + actualSamples,
			pcm16,
		}
	} finally {
		closeSync(fd)
	}
}

export function computeVoicedSpansFromPcm(
	pcm16: Int16Array,
	clipLo: number,
	rmsThreshold = DEFAULT_RMS_SPEECH_THRESHOLD,
): SampleSpan[] {
	const spans: SampleSpan[] = []
	for (let offset = 0; offset < pcm16.length; offset += RMS_BIN_SAMPLES) {
		const end = Math.min(pcm16.length, offset + RMS_BIN_SAMPLES)
		let sumSq = 0
		for (let i = offset; i < end; i++) {
			const v = pcm16[i] ?? 0
			sumSq += v * v
		}
		const rms = Math.sqrt(sumSq / Math.max(1, end - offset))
		if (rms >= rmsThreshold) {
			spans.push([clipLo + offset, clipLo + end])
		}
	}
	return normalizeSpans(spans)
}

export interface RepairWindowCandidate {
	track: AudioTrack
	region: number
	base: SampleSpan
	samples: SampleSpan
	/** Physical MediaBlock PCM bracket covering `base` (allows alignment to correct drifted estimates). */
	pcmBracket: SampleSpan
	clipSamples: SampleSpan
	rows: ComposedTurnDiagnostic[]
	minConfidence: number
	firstBlockSeq: number
	needsDiar: boolean
	needsAlign: boolean
}

export interface SelectRepairWindowsResult {
	windows: RepairWindowCandidate[]
	totalCandidates: number
	skippedByBudget: number
}

interface TrackPieceLookup {
	regionByPiece: Map<number, number>
	pieceByIdx: Map<number, string>
	timingByPiece: Map<number, SampleSpan>
	blockPcmByPiece: Map<number, SampleSpan>
	regionBounds: Map<number, SampleSpan>
	protectedSpans: SampleSpan[]
}

function buildTrackLookups(
	blocks: readonly MediaBlock[],
	clips: readonly TimelineClip[],
): Record<AudioTrack, TrackPieceLookup> {
	const makeEmpty = (): TrackPieceLookup => ({
		regionByPiece: new Map(),
		pieceByIdx: new Map(),
		timingByPiece: new Map(),
		blockPcmByPiece: new Map(),
		regionBounds: new Map(),
		protectedSpans: [],
	})
	const out: Record<AudioTrack, TrackPieceLookup> = { mic: makeEmpty(), remote: makeEmpty() }

	for (const blk of blocks) {
		const lk = out[blk.track]
		const prevReg = lk.regionBounds.get(blk.region)
		if (prevReg) {
			lk.regionBounds.set(blk.region, [
				Math.min(prevReg[0], blk.pcm[0]),
				Math.max(prevReg[1], blk.pcm[1]),
			])
		} else {
			lk.regionBounds.set(blk.region, [blk.pcm[0], blk.pcm[1]])
		}
		for (let i = 0; i < blk.pieces.length; i++) {
			const idx = blk.first + i
			lk.regionByPiece.set(idx, blk.region)
			lk.pieceByIdx.set(idx, blk.pieces[i] ?? '')
			lk.timingByPiece.set(idx, blk.est[i] ?? blk.pcm)
			lk.blockPcmByPiece.set(idx, blk.pcm)
		}
	}

	for (const clip of clips) {
		const lk = out[clip.track]
		if (clip.kind === 'timing.align') {
			const [lo, hi] = clip.value.base
			if (clip.value.times.length === hi - lo) {
				for (let i = 0; i < clip.value.times.length; i++) {
					lk.timingByPiece.set(lo + i, clip.value.times[i]!)
				}
			}
		} else if (
			clip.kind === 'cut.user' ||
			clip.kind === 'text.user' ||
			clip.kind === 'take.asr' ||
			clip.kind === 'take.external'
		) {
			lk.protectedSpans.push(clip.value.base)
		}
	}
	out.mic.protectedSpans = normalizeSpans(out.mic.protectedSpans)
	out.remote.protectedSpans = normalizeSpans(out.remote.protectedSpans)
	return out
}

function spansOverlap(spans: readonly SampleSpan[], lo: number, hi: number): boolean {
	for (const [sLo, sHi] of spans) {
		if (sLo < hi && lo < sHi) return true
	}
	return false
}

function isRowEligibleForAutoRepair(
	row: ComposedTurnDiagnostic,
	meetingMode: RecordingMode,
	fencedTurnIds: ReadonlySet<string>,
	protectedSpans: readonly SampleSpan[],
): boolean {
	// Never run remote acoustic inference on a dedicated dual-mode single-speaker mic
	if (row.track === 'mic' && meetingMode !== 'mic') return false
	if (row.sourceLane !== 'cut.auto') return false
	if (fencedTurnIds.has(row.turn.id)) return false
	if (spansOverlap(protectedSpans, row.firstPiece, row.afterPiece)) return false
	return (
		row.confidence < REPAIR_CONFIDENCE_THRESHOLD ||
		row.flags.includes('mixed') ||
		(row.track === 'remote' && row.voice === null)
	)
}

const MIN_REPAIR_DIAR_SAMPLES = TIMELINE_SAMPLE_RATE // 1.0s

function rowNeedsDiar(row: ComposedTurnDiagnostic): boolean {
	if (row.flags.includes('uncovered')) return true
	// Stateless batch diarization on short (<1.0s) or simultaneous-overlap slivers already covered
	// by live acoustic.diar has no cross-meeting voice registry and mints disconnected orphan voices.
	const durSamples = Math.max(0, row.samples[1] - row.samples[0])
	if (durSamples < MIN_REPAIR_DIAR_SAMPLES) return false
	if (row.turn.overlap === true || row.flags.includes('overlap')) return false
	return row.flags.includes('low_margin') || (row.track === 'remote' && row.voice === null)
}

function rowNeedsAlign(row: ComposedTurnDiagnostic): boolean {
	return row.flags.includes('ambiguous') || row.flags.includes('mixed')
}

/**
 * Select bounded, ranked, non-overlapping low-confidence repair windows from internal timeline diagnostics.
 * Never crosses region breaks, fenced rows, user lanes, or intervening other-track publications.
 */
export function selectRepairWindows(input: {
	blocks: readonly MediaBlock[]
	clips: readonly TimelineClip[]
	fencedTurnIds: ReadonlySet<string>
	meetingMode: RecordingMode
	maxWindows?: number
	maxWindowSamples?: number
	maxTotalSamples?: number
}): SelectRepairWindowsResult {
	const maxWindows = input.maxWindows ?? REPAIR_MAX_WINDOWS
	const maxWindowSamples = input.maxWindowSamples ?? REPAIR_MAX_WINDOW_SAMPLES
	const maxTotalSamples = input.maxTotalSamples ?? REPAIR_MAX_TOTAL_SAMPLES

	const allRows = composeTimelineWithDiagnostics(input.blocks, input.clips)
	const lookups = buildTrackLookups(input.blocks, input.clips)
	const assetByTrack: Partial<Record<AudioTrack, TimelineAsset>> = {}
	for (const clip of input.clips) {
		if (clip.kind === 'asset') assetByTrack[clip.track] = clip.value
	}

	const rawCandidates: RepairWindowCandidate[] = []

	let i = 0
	while (i < allRows.length) {
		const row = allRows[i]!
		const lk = lookups[row.track]
		if (
			!isRowEligibleForAutoRepair(row, input.meetingMode, input.fencedTurnIds, lk.protectedSpans)
		) {
			i += 1
			continue
		}
		const reg = lk.regionByPiece.get(row.firstPiece)
		if (reg === undefined) {
			i += 1
			continue
		}
		// Reject a single row that already spans multiple regions internally
		const endReg = lk.regionByPiece.get(row.afterPiece - 1)
		if (endReg !== reg) {
			i += 1
			continue
		}

		const regBounds = lk.regionBounds.get(reg) ?? row.samples
		const trackMax = assetByTrack[row.track]?.samples ?? regBounds[1]
		const clampClip = (lo: number, hi: number): SampleSpan => [
			Math.max(0, regBounds[0], lo - REPAIR_CONTEXT_PAD_SAMPLES),
			Math.min(trackMax, Math.max(regBounds[1], hi), hi + REPAIR_CONTEXT_PAD_SAMPLES),
		]

		const groupRows: ComposedTurnDiagnostic[] = [row]
		let groupLoSample = row.samples[0]
		let groupHiSample = row.samples[1]
		let j = i + 1
		while (j < allRows.length) {
			const next = allRows[j]!
			const prev = groupRows[groupRows.length - 1]!
			if (next.track !== row.track) break
			if (next.firstPiece !== prev.afterPiece) break
			if (lk.regionByPiece.get(next.firstPiece) !== reg) break
			if (lk.regionByPiece.get(next.afterPiece - 1) !== reg) break
			if (
				!isRowEligibleForAutoRepair(next, input.meetingMode, input.fencedTurnIds, lk.protectedSpans)
			) {
				break
			}
			const candLo = Math.min(groupLoSample, next.samples[0])
			const candHi = Math.max(groupHiSample, next.samples[1])
			const [paddedLo, paddedHi] = clampClip(candLo, candHi)
			if (paddedHi - paddedLo > maxWindowSamples) break
			groupRows.push(next)
			groupLoSample = candLo
			groupHiSample = candHi
			j += 1
		}

		const firstBlkPcm = lk.blockPcmByPiece.get(groupRows[0]!.firstPiece) ?? [
			groupLoSample,
			groupHiSample,
		]
		const lastBlkPcm = lk.blockPcmByPiece.get(groupRows[groupRows.length - 1]!.afterPiece - 1) ?? [
			groupLoSample,
			groupHiSample,
		]
		const pcmBracket: SampleSpan = [
			Math.min(groupLoSample, firstBlkPcm[0]),
			Math.max(groupHiSample, lastBlkPcm[1]),
		]
		const clipSamples = clampClip(pcmBracket[0], pcmBracket[1])
		const needsDiar = groupRows.some(rowNeedsDiar)
		const needsAlign = groupRows.some(rowNeedsAlign)
		if (
			(needsDiar || needsAlign) &&
			clipSamples[1] > clipSamples[0] &&
			clipSamples[1] - clipSamples[0] <= maxWindowSamples
		) {
			rawCandidates.push({
				track: row.track,
				region: reg,
				base: [groupRows[0]!.firstPiece, groupRows[groupRows.length - 1]!.afterPiece],
				samples: [groupLoSample, groupHiSample],
				pcmBracket,
				clipSamples,
				rows: groupRows,
				minConfidence: Math.min(...groupRows.map((r) => r.confidence)),
				firstBlockSeq: groupRows[0]!.blockSeq,
				needsDiar,
				needsAlign,
			})
		}
		i = j
	}

	rawCandidates.sort(
		(a, b) =>
			a.minConfidence - b.minConfidence ||
			a.firstBlockSeq - b.firstBlockSeq ||
			a.base[0] - b.base[0],
	)

	const selected: RepairWindowCandidate[] = []
	let accSamples = 0
	for (const cand of rawCandidates) {
		const dur = cand.clipSamples[1] - cand.clipSamples[0]
		if (selected.length >= maxWindows) break
		if (accSamples + dur > maxTotalSamples) continue
		selected.push(cand)
		accSamples += dur
	}

	return {
		windows: selected,
		totalCandidates: rawCandidates.length,
		skippedByBudget: rawCandidates.length - selected.length,
	}
}

/**
 * Strictly validate Kiwy forced alignment output against exact Take 0 pieces and bracket bounds.
 * Rejects repaired alignments, unit count/text mismatches, non-monotone crossings, or collapsed spans.
 */
export function validateAlignmentClip(input: {
	alignment: KiwyAlignmentClipResult
	pieces: readonly string[]
	clipLo: number
	bracket: SampleSpan
	prevNeighborEndSample?: number | null
	nextNeighborStartSample?: number | null
}): SampleSpan[] | null {
	const { alignment, pieces, clipLo, bracket } = input
	if (pieces.length === 0) return null
	if (
		alignment.repaired ||
		alignment.diagnostics.monotonicRepaired ||
		alignment.diagnostics.clampedCount > 0 ||
		alignment.diagnostics.zeroDurationCount > 0
	) {
		return null
	}
	if (alignment.units.length !== pieces.length) return null

	const out: SampleSpan[] = []
	let prevEnd = input.prevNeighborEndSample ?? bracket[0]

	for (let i = 0; i < pieces.length; i++) {
		const unit = alignment.units[i]!
		const expectedText = (pieces[i] ?? '').trim()
		const gotText = unit.text.trim()
		if (!expectedText || gotText !== expectedText) {
			return null
		}
		if (
			!Number.isFinite(unit.startMs) ||
			!Number.isFinite(unit.endMs) ||
			unit.startMs < 0 ||
			unit.endMs <= unit.startMs
		) {
			return null
		}
		const rawLo = clipLo + msToSamples(unit.startMs)
		const rawHi = clipLo + msToSamples(unit.endMs)
		if (rawLo < bracket[0] || rawHi > bracket[1]) {
			return null
		}
		if (rawHi <= rawLo || rawLo < prevEnd) {
			return null
		}
		if (input.nextNeighborStartSample != null && rawHi > input.nextNeighborStartSample) {
			return null
		}
		out.push([rawLo, rawHi])
		prevEnd = rawHi
	}
	return out
}

function collectMaxVoiceSeqByPrefix(clips: readonly TimelineClip[]): Map<string, number> {
	const maxByPrefix = new Map<string, number>()
	const inspect = (voice: string | null | undefined) => {
		const clean = voice?.trim()
		if (!clean) return
		const m = clean.match(/^(.*)-(\d+)$/)
		if (!m) return
		const prefix = m[1]!
		const n = Number(m[2])
		if (Number.isInteger(n)) {
			maxByPrefix.set(prefix, Math.max(maxByPrefix.get(prefix) ?? 0, n))
		}
	}
	for (const clip of clips) {
		if (clip.kind === 'cut.auto' || clip.kind === 'cut.ai' || clip.kind === 'cut.user') {
			for (const st of clip.value.starts) inspect(st.voice)
		} else if (clip.kind === 'acoustic.diar') {
			for (const [, v] of clip.value.assignments) inspect(v)
		}
	}
	return maxByPrefix
}

function mergeExistingTrackDiar(
	clips: readonly TimelineClip[],
	track: AudioTrack,
	window: SampleSpan,
): DiarSnapshot | null {
	const covered: SampleSpan[] = []
	const activity: DiarActivity[] = []
	const assignMap = new Map<string, string | null>()
	const [wLo, wHi] = window

	for (const clip of clips) {
		if (clip.track !== track || clip.kind !== 'acoustic.diar') continue
		for (const [cLo, cHi] of clip.value.covered) {
			const lo = Math.max(wLo, cLo)
			const hi = Math.min(wHi, cHi)
			if (hi > lo) covered.push([lo, hi])
		}
		for (const [aLo, aHi, run] of clip.value.activity) {
			const lo = Math.max(wLo, aLo)
			const hi = Math.min(wHi, aHi)
			if (hi > lo) activity.push([lo, hi, run])
		}
		for (const [run, voice] of clip.value.assignments) {
			assignMap.set(run, voice)
		}
	}
	if (covered.length === 0 && activity.length === 0) return null
	return {
		covered: normalizeSpans(covered),
		activity,
		assignments: [...assignMap.entries()],
	}
}

async function awaitWithDeadline<T>(
	promise: Promise<T>,
	remainingMs: number,
	signal?: AbortSignal,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
	if (remainingMs <= 0 || signal?.aborted) {
		void promise.catch(() => {})
		return { timedOut: true }
	}
	return new Promise((resolve, reject) => {
		let settled = false
		const finishTimeout = () => {
			if (settled) return
			settled = true
			cleanup()
			void promise.catch(() => {})
			resolve({ timedOut: true })
		}
		const timer = setTimeout(finishTimeout, Math.max(1, Math.ceil(remainingMs)))
		const onAbort = () => finishTimeout()
		const cleanup = () => {
			clearTimeout(timer)
			signal?.removeEventListener('abort', onAbort)
		}
		signal?.addEventListener('abort', onAbort, { once: true })
		promise.then(
			(value) => {
				if (settled) return
				settled = true
				cleanup()
				resolve({ timedOut: false, value })
			},
			(err) => {
				if (settled) return
				settled = true
				cleanup()
				reject(err)
			},
		)
	})
}

function maxAcousticGapAcrossSeam(
	voicedSpans: readonly SampleSpan[],
	leftPieceSpan: SampleSpan,
	rightPieceSpan: SampleSpan,
	leftRowSpan: SampleSpan,
	rightRowSpan: SampleSpan,
): number {
	const timingGap = Math.max(0, rightPieceSpan[0] - leftPieceSpan[1])
	const domainLo = Math.min(leftRowSpan[0], leftPieceSpan[0])
	const domainHi = Math.max(rightRowSpan[1], rightPieceSpan[1])
	if (domainHi <= domainLo) return timingGap

	const clipped: SampleSpan[] = []
	for (const [vLo, vHi] of voicedSpans) {
		const lo = Math.max(domainLo, vLo)
		const hi = Math.min(domainHi, vHi)
		if (hi > lo) clipped.push([lo, hi])
	}
	const merged = normalizeSpans(clipped)
	if (merged.length === 0) return domainHi - domainLo

	const seamLo = Math.min(leftPieceSpan[0], rightPieceSpan[0])
	const seamHi = Math.max(leftPieceSpan[1], rightPieceSpan[1])
	let maxGap = timingGap

	const firstVoiced = merged[0]!
	if (firstVoiced[0] > leftPieceSpan[1]) {
		maxGap = Math.max(maxGap, firstVoiced[0] - domainLo)
	}
	for (let i = 1; i < merged.length; i++) {
		const gapLo = merged[i - 1]![1]
		const gapHi = merged[i]![0]
		if (gapHi > gapLo && gapLo <= seamHi && gapHi >= seamLo) {
			maxGap = Math.max(maxGap, gapHi - gapLo)
		}
	}
	const lastVoiced = merged[merged.length - 1]!
	if (lastVoiced[1] < rightPieceSpan[0]) {
		maxGap = Math.max(maxGap, domainHi - lastVoiced[1])
	}
	return maxGap
}

const MERGE_JOIN_STRICT_SIDE_SAMPLES = Math.round(0.25 * TIMELINE_SAMPLE_RATE) // ±250ms join zone

function hasContinuousVerifiedVoiceAcrossSeam(
	diar: DiarSnapshot | null,
	voicedSpans: readonly SampleSpan[],
	expectedVoice: string,
	leftRowSpan: SampleSpan,
	rightRowSpan: SampleSpan,
): boolean {
	if (!diar || !expectedVoice) return false
	const leftWin: SampleSpan = [
		Math.max(leftRowSpan[0], leftRowSpan[1] - MERGE_SEAM_VERIFY_SIDE_SAMPLES),
		leftRowSpan[1],
	]
	const rightWin: SampleSpan = [
		rightRowSpan[0],
		Math.min(rightRowSpan[1], rightRowSpan[0] + MERGE_SEAM_VERIFY_SIDE_SAMPLES),
	]
	if (leftWin[1] <= leftWin[0] || rightWin[1] <= rightWin[0]) return false

	const leftSweep = sweepAcousticWindow(leftWin, diar, voicedSpans)
	const rightSweep = sweepAcousticWindow(rightWin, diar, voicedSpans)
	const leftStats = pickWinnerAndMargin(leftSweep)
	const rightStats = pickWinnerAndMargin(rightSweep)
	const sideValid = (
		sweep: ReturnType<typeof sweepAcousticWindow>,
		stats: ReturnType<typeof pickWinnerAndMargin>,
	) =>
		sweep.denominatorSamples > 0 &&
		stats.coverage >= 0.9 &&
		stats.winner === expectedVoice &&
		stats.winnerShare >= 0.9 &&
		stats.margin >= 0.35 &&
		sweep.simultaneousSamples === 0 &&
		sweep.distinctCleanVoices.every((v) => v === expectedVoice)

	if (!sideValid(leftSweep, leftStats) || !sideValid(rightSweep, rightStats)) {
		return false
	}

	// Strict join check: every voiced sample across ±250ms touching the removed seam must be
	// sole-active verified expectedVoice (prevents unassigned speech from hiding across a join)
	const joinWin: SampleSpan = [
		Math.max(leftRowSpan[0], leftRowSpan[1] - MERGE_JOIN_STRICT_SIDE_SAMPLES),
		Math.min(rightRowSpan[1], rightRowSpan[0] + MERGE_JOIN_STRICT_SIDE_SAMPLES),
	]
	const joinSweep = sweepAcousticWindow(joinWin, diar, voicedSpans)
	const joinExpectedSamples = joinSweep.soleVoiceSamples.get(expectedVoice) ?? 0
	if (
		joinSweep.denominatorSamples <= 0 ||
		joinSweep.simultaneousSamples > 0 ||
		joinExpectedSamples < joinSweep.denominatorSamples
	) {
		return false
	}

	const bridgeWin: SampleSpan = [leftWin[0], rightWin[1]]
	const bridgeSweep = sweepAcousticWindow(bridgeWin, diar, voicedSpans)
	const bridgeStats = pickWinnerAndMargin(bridgeSweep)
	return (
		bridgeSweep.denominatorSamples > 0 &&
		bridgeStats.coverage >= 0.9 &&
		bridgeStats.winner === expectedVoice &&
		bridgeStats.winnerShare >= 0.9 &&
		bridgeSweep.simultaneousSamples === 0 &&
		bridgeSweep.distinctCleanVoices.every((v) => v === expectedVoice)
	)
}

function assignSurvivingStartIds(
	origRows: readonly ComposedTurnDiagnostic[],
	proposedStarts: readonly CutStart[],
	windowBaseEnd: number,
	allocateTurnId: () => string,
): CutStart[] {
	// Only map index-for-index when count is unchanged AND every proposed row corresponds 1-to-1
	// to its original row (a pure seam shift / same-boundary update, never a combined split+merge)
	if (proposedStarts.length === origRows.length) {
		const oneToOne = proposedStarts.every((st, idx) => {
			const orig = origRows[idx]!
			const stEnd = idx + 1 < proposedStarts.length ? proposedStarts[idx + 1]!.at : windowBaseEnd
			return st.at < orig.afterPiece && stEnd > orig.firstPiece
		})
		if (oneToOne) {
			return proposedStarts.map((st, idx) => ({
				...st,
				id: origRows[idx]!.turn.id,
			}))
		}
	}
	const origIdByAt = new Map<number, string>()
	for (const row of origRows) {
		origIdByAt.set(row.firstPiece, row.turn.id)
	}
	const usedIds = new Set<string>()
	return proposedStarts.map((st) => {
		const survivingId = origIdByAt.get(st.at)
		if (survivingId && !usedIds.has(survivingId)) {
			usedIds.add(survivingId)
			return { ...st, id: survivingId }
		}
		const freshId = allocateTurnId()
		usedIds.add(freshId)
		return { ...st, id: freshId }
	})
}

function evaluateCutImprovement(
	origRows: readonly ComposedTurnDiagnostic[],
	finalStarts: readonly CutStart[],
	windowBaseEnd: number,
): boolean {
	const startRanges = finalStarts.map((st, idx) => ({
		start: st,
		lo: st.at,
		hi: idx + 1 < finalStarts.length ? finalStarts[idx + 1]!.at : windowBaseEnd,
	}))
	const coveringFor = (row: ComposedTurnDiagnostic) =>
		startRanges.filter((r) => r.lo < row.afterPiece && row.firstPiece < r.hi)

	let filledUnknownVoice = false
	let clearedRowDeficiency = false

	for (const orig of origRows) {
		const covering = coveringFor(orig)
		if (covering.length === 0) return false

		if (orig.voice !== null) {
			// Never erase a verified speaker to null
			if (covering.some((c) => c.start.voice === null)) return false
			if (covering.length === 1) {
				const single = covering[0]!
				if (single.start.confidence < orig.confidence - 1e-6) return false
				const exactSameBounds = single.lo === orig.firstPiece && single.hi === orig.afterPiece
				const sameVoice = single.start.voice === orig.voice
				if (exactSameBounds && !sameVoice) {
					const clearedMixed = orig.flags.includes('mixed') && !single.start.flags.includes('mixed')
					const clearedMargin =
						(orig.flags.includes('low_margin') && !single.start.flags.includes('low_margin')) ||
						(orig.flags.includes('uncovered') && !single.start.flags.includes('uncovered'))
					const strictlyStronger = single.start.confidence > orig.confidence + 0.01
					if (!strictlyStronger && !clearedMixed && !clearedMargin) {
						return false
					}
					if (clearedMargin || strictlyStronger) clearedRowDeficiency = true
				}
			} else {
				// Multi-child split (including mixed originals): EVERY child must meet the verified
				// evidence floor rather than weakening attribution below orig.confidence or 0.70
				const floor = Math.max(orig.confidence, REPAIR_CONFIDENCE_THRESHOLD) - 1e-6
				for (const c of covering) {
					if (
						c.start.confidence < floor ||
						c.start.flags.includes('mixed') ||
						c.start.flags.includes('uncovered') ||
						c.start.flags.includes('low_margin')
					) {
						return false
					}
				}
			}
		} else {
			if (covering.length > 1) {
				for (const c of covering) {
					if (
						c.start.voice === null ||
						c.start.confidence < REPAIR_CONFIDENCE_THRESHOLD - 1e-6 ||
						c.start.flags.includes('uncovered') ||
						c.start.flags.includes('low_margin')
					) {
						return false
					}
				}
			}
			if (covering.some((c) => c.start.voice !== null)) {
				filledUnknownVoice = true
			}
		}

		if (
			(orig.flags.includes('low_margin') || orig.flags.includes('uncovered')) &&
			covering.every(
				(c) =>
					c.start.voice !== null &&
					!c.start.flags.includes('low_margin') &&
					!c.start.flags.includes('uncovered') &&
					c.start.confidence > orig.confidence + 0.01,
			)
		) {
			clearedRowDeficiency = true
		}
	}

	const origBoundaries = origRows.map((r) => r.firstPiece).join(',')
	const nextBoundaries = finalStarts.map((s) => s.at).join(',')
	const boundariesChanged = nextBoundaries !== origBoundaries
	const origMinConf = Math.min(...origRows.map((r) => r.confidence))
	const nextMinConf = Math.min(...finalStarts.map((s) => s.confidence))
	const origHadMixed = origRows.some((r) => r.flags.includes('mixed'))
	const nextHasMixed = finalStarts.some((s) => s.flags.includes('mixed'))

	return (
		boundariesChanged ||
		filledUnknownVoice ||
		clearedRowDeficiency ||
		(origHadMixed && !nextHasMixed) ||
		nextMinConf > origMinConf + 0.01
	)
}

export interface TimelineRepairPlanResult {
	upserts: TimelineClip[]
	repairedWindows: number
	skippedWindows: number
	unresolvedCount: number
	elapsedMs: number
}

/**
 * Deterministic post-recording first-close repair planner (runs outside SQLite write lock).
 * Enforces one absolute wall-clock deadline across interruptible WAV reads, health probes, and
 * inference; verifies PCM digest; requests diarization/default only for deficient voice evidence
 * and alignment/default only for ambiguous/mixed seams; preserves surviving IDs, outer anchors,
 * verified speakers, and real pauses.
 */
export async function runFirstCloseTimelineRepair(input: {
	meetingId: string
	meetingMode: RecordingMode
	blocks: readonly MediaBlock[]
	clips: readonly TimelineClip[]
	fencedTurnIds: ReadonlySet<string>
	audioPathForTrack: (track: AudioTrack) => string
	diarizeClip?: (req: {
		wavBuffer: Buffer
		prefix: string
		timeoutMs: number
		signal?: AbortSignal
	}) => Promise<KiwyBatchDiarizationClipResult>
	alignClip?: (req: {
		wavBuffer: Buffer
		units: readonly string[]
		timeoutMs: number
		signal?: AbortSignal
	}) => Promise<KiwyAlignmentClipResult>
	allocateTurnId: () => string
	budgetMs?: number
	deadlineMs?: number
	nowMs?: () => number
	runId?: string
}): Promise<TimelineRepairPlanResult> {
	const now = input.nowMs ?? (() => performance.now())
	const startedAt = now()
	const budgetMs = Math.max(50, input.budgetMs ?? REPAIR_FIRST_CLOSE_BUDGET_MS)
	const deadline = input.deadlineMs ?? startedAt + budgetMs
	const runId = input.runId ?? Date.now().toString(36)

	if (now() >= deadline) {
		return {
			upserts: [],
			repairedWindows: 0,
			skippedWindows: 0,
			unresolvedCount: 0,
			elapsedMs: 0,
		}
	}

	const selection = selectRepairWindows({
		blocks: input.blocks,
		clips: input.clips,
		fencedTurnIds: input.fencedTurnIds,
		meetingMode: input.meetingMode,
	})
	if (selection.windows.length === 0) {
		return {
			upserts: [],
			repairedWindows: 0,
			skippedWindows: 0,
			unresolvedCount: selection.skippedByBudget,
			elapsedMs: Math.max(0, Math.round(now() - startedAt)),
		}
	}

	const budgetController = new AbortController()
	const budgetTimer = setTimeout(
		() => budgetController.abort(),
		Math.max(1, Math.ceil(deadline - now())),
	)

	try {
		const lookups = buildTrackLookups(input.blocks, input.clips)
		const assetByTrack: Partial<Record<AudioTrack, TimelineAsset>> = {}
		for (const clip of input.clips) {
			if (clip.kind === 'asset') assetByTrack[clip.track] = clip.value
		}
		const verifiedWavByTrack = new Map<AudioTrack, WavVerificationResult>()
		const getVerifiedWav = async (track: AudioTrack): Promise<WavVerificationResult> => {
			const cached = verifiedWavByTrack.get(track)
			if (cached) return cached
			const res = await verifyTrackWavIdentityAsync(
				input.audioPathForTrack(track),
				assetByTrack[track],
				{ deadlineMs: deadline, nowMs: now, signal: budgetController.signal },
			)
			if (res.ok || res.reason !== 'budget_exceeded') {
				verifiedWavByTrack.set(track, res)
			}
			return res
		}

		// Skip window if already aligned on the exact same base (keeps reruns 100% idempotent)
		const existingAlignBases = new Set<string>()
		const existingReviewDiarSpansByTrack: Record<AudioTrack, SampleSpan[]> = { mic: [], remote: [] }
		for (const clip of input.clips) {
			if (clip.kind === 'timing.align') {
				existingAlignBases.add(`${clip.track}:${clip.value.base[0]}:${clip.value.base[1]}`)
			} else if (clip.kind === 'acoustic.diar' && clip.key.startsWith('rev-')) {
				existingReviewDiarSpansByTrack[clip.track].push(...clip.value.covered)
			}
		}
		existingReviewDiarSpansByTrack.mic = normalizeSpans(existingReviewDiarSpansByTrack.mic)
		existingReviewDiarSpansByTrack.remote = normalizeSpans(existingReviewDiarSpansByTrack.remote)

		const maxVoiceSeqByPrefix = collectMaxVoiceSeqByPrefix(input.clips)
		const allDiags = composeTimelineWithDiagnostics(input.blocks, input.clips)
		const upserts: TimelineClip[] = []
		let repairedWindows = 0
		let skippedWindows = 0
		let budgetExpired = false

		for (let wIdx = 0; wIdx < selection.windows.length; wIdx++) {
			const win = selection.windows[wIdx]!
			const remainingMs = deadline - now()
			if (remainingMs < 50 || budgetController.signal.aborted) {
				budgetExpired = true
				skippedWindows += selection.windows.length - wIdx
				break
			}

			const wavCheck = await getVerifiedWav(win.track)
			if (!wavCheck.ok) {
				if (wavCheck.reason === 'budget_exceeded' || now() >= deadline) {
					budgetExpired = true
					skippedWindows += selection.windows.length - wIdx
					break
				}
				skippedWindows += 1
				continue
			}

			const lk = lookups[win.track]
			const pieces: string[] = []
			const origTimes: SampleSpan[] = []
			let missingPiece = false
			for (let p = win.base[0]; p < win.base[1]; p++) {
				const piece = lk.pieceByIdx.get(p)
				const span = lk.timingByPiece.get(p)
				if (piece === undefined || !span) {
					missingPiece = true
					break
				}
				pieces.push(piece)
				origTimes.push(span)
			}
			if (missingPiece || pieces.length === 0) {
				skippedWindows += 1
				continue
			}

			if (now() >= deadline || budgetController.signal.aborted) {
				budgetExpired = true
				skippedWindows += selection.windows.length - wIdx
				break
			}

			let slice: { wavBuffer: Buffer; clipLo: number; clipHi: number; pcm16: Int16Array }
			try {
				slice = extractWavSampleSlice(
					input.audioPathForTrack(win.track),
					win.clipSamples[0],
					win.clipSamples[1],
					REPAIR_MAX_WINDOW_SEC,
				)
			} catch {
				skippedWindows += 1
				continue
			}

			const voicedSpans = computeVoicedSpansFromPcm(slice.pcm16, slice.clipLo)
			let effectiveDiar = mergeExistingTrackDiar(input.clips, win.track, win.clipSamples)
			let diarClipToStage: TimelineClip | null = null
			let alignClipToStage: TimelineClip | null = null
			let alignedTimes: SampleSpan[] | null = null

			// 1. Request diarization/default ONLY for deficient voice evidence not yet re-diarized
			const alreadyReviewedDiar = spansOverlap(
				existingReviewDiarSpansByTrack[win.track],
				win.samples[0],
				win.samples[1],
			)
			if (win.needsDiar && !alreadyReviewedDiar && input.diarizeClip) {
				const callBudget = Math.floor(deadline - now())
				if (callBudget < 50 || budgetController.signal.aborted) {
					budgetExpired = true
				} else {
					try {
						const prefix = win.track === 'mic' ? '参会者' : '远端'
						const awaited = await awaitWithDeadline(
							input.diarizeClip({
								wavBuffer: slice.wavBuffer,
								prefix,
								timeoutMs: Math.min(callBudget, 4_000),
								signal: budgetController.signal,
							}),
							callBudget,
							budgetController.signal,
						)
						if (awaited.timedOut || now() >= deadline || budgetController.signal.aborted) {
							budgetExpired = true
						} else {
							const diarRes = awaited.value
							// Reject deficient empty/unassigned responses before mutating evidence or ordinals
							const runNs = `review:${runId}:w${wIdx}`
							const rawActivity: DiarActivity[] = []
							for (const [aLo, aHi, run] of diarRes.activity) {
								const absLo = slice.clipLo + aLo
								const absHi = Math.min(slice.clipHi, slice.clipLo + aHi)
								if (absHi > absLo) {
									rawActivity.push([absLo, absHi, `${runNs}:${run}`])
								}
							}
							const verifiedRuns = new Set(
								diarRes.assignments
									.filter(([, voice]) => Boolean(voice?.trim()))
									.map(([run]) => `${runNs}:${run}`),
							)
							const hasVerifiedActivity = rawActivity.some(([, , run]) => verifiedRuns.has(run))
							if (hasVerifiedActivity) {
								const freshVoiceMap = new Map<string, string>()
								const mapFreshVoice = (rawVoice: string | null): string | null => {
									const clean = rawVoice?.trim()
									if (!clean) return null
									const existing = freshVoiceMap.get(clean)
									if (existing) return existing
									const m = clean.match(/^(.*)-(\d+)$/)
									const pfx = m ? m[1]! : clean
									const nextSeq = (maxVoiceSeqByPrefix.get(pfx) ?? 0) + 1
									maxVoiceSeqByPrefix.set(pfx, nextSeq)
									const allocated = `${pfx}-${nextSeq}`
									freshVoiceMap.set(clean, allocated)
									return allocated
								}
								const assignments: DiarAssignment[] = diarRes.assignments.map(([run, voice]) => [
									`${runNs}:${run}`,
									mapFreshVoice(voice),
								])
								const freshSnapshot: DiarSnapshot = {
									covered: [[slice.clipLo, slice.clipHi]],
									activity: rawActivity,
									assignments,
								}
								effectiveDiar = freshSnapshot
								diarClipToStage = {
									track: win.track,
									kind: 'acoustic.diar',
									key: `rev-${runId}-w${wIdx}`,
									basis: computeClipBasis({
										pcmSha256: wavCheck.pcmSha256,
										clip: [slice.clipLo, slice.clipHi],
										model: diarRes.model,
									}),
									value: freshSnapshot,
								}
							}
						}
					} catch {
						if (now() >= deadline || budgetController.signal.aborted) {
							budgetExpired = true
						}
					}
				}
			}

			if (budgetExpired || now() >= deadline || budgetController.signal.aborted) {
				budgetExpired = true
				skippedWindows += selection.windows.length - wIdx
				break
			}

			// 2. Request alignment/default ONLY for ambiguous or mixed seams not yet aligned (<= 300s Kiwy cap)
			const clipSec = (slice.clipHi - slice.clipLo) / TIMELINE_SAMPLE_RATE
			const alreadyAligned = existingAlignBases.has(`${win.track}:${win.base[0]}:${win.base[1]}`)
			const alignableUnits = pieces.map((p) => p.trim())
			const unitsSafeForAligner = alignableUnits.every(
				(u) => u.length > 0 && !u.includes('<timestamp>') && !u.includes('<|audio_'),
			)
			if (
				win.needsAlign &&
				!alreadyAligned &&
				unitsSafeForAligner &&
				input.alignClip &&
				clipSec <= REPAIR_MAX_ALIGN_SEC
			) {
				const callBudget = Math.floor(deadline - now())
				if (callBudget < 50 || budgetController.signal.aborted) {
					budgetExpired = true
				} else {
					try {
						const awaited = await awaitWithDeadline(
							input.alignClip({
								wavBuffer: slice.wavBuffer,
								units: alignableUnits,
								timeoutMs: Math.min(callBudget, 4_000),
								signal: budgetController.signal,
							}),
							callBudget,
							budgetController.signal,
						)
						if (awaited.timedOut || now() >= deadline || budgetController.signal.aborted) {
							budgetExpired = true
						} else {
							const alignRes = awaited.value
							const prevRow = allDiags.find(
								(d) => d.track === win.track && d.afterPiece === win.base[0],
							)
							const nextRow = allDiags.find(
								(d) => d.track === win.track && d.firstPiece === win.base[1],
							)
							const validated = validateAlignmentClip({
								alignment: alignRes,
								pieces,
								clipLo: slice.clipLo,
								bracket: win.pcmBracket,
								prevNeighborEndSample: prevRow ? prevRow.samples[1] : null,
								nextNeighborStartSample: nextRow ? nextRow.samples[0] : null,
							})
							if (validated) {
								alignedTimes = validated
								alignClipToStage = {
									track: win.track,
									kind: 'timing.align',
									key: `al-${win.base[0]}-${win.base[1]}`,
									basis: computeClipBasis({
										pcmSha256: wavCheck.pcmSha256,
										base: win.base,
										model: alignRes.model,
									}),
									value: {
										base: win.base,
										times: validated,
									},
								}
							}
						}
					} catch {
						if (now() >= deadline || budgetController.signal.aborted) {
							budgetExpired = true
						}
					}
				}
			}

			// Discard late results if deadline expired during or right after inference
			if (budgetExpired || now() >= deadline || budgetController.signal.aborted) {
				budgetExpired = true
				skippedWindows += selection.windows.length - wIdx
				break
			}

			// Skip window if neither fresh verified diarization nor fresh validated alignment arrived
			if (!diarClipToStage && !alignClipToStage) {
				skippedWindows += 1
				continue
			}

			// 3. Recompute deterministic local partition over [win.base[0], win.base[1])
			const effectiveTimes = alignedTimes ?? origTimes
			const syntheticBlock: MediaBlock = {
				track: win.track,
				seq: win.firstBlockSeq,
				region: win.region,
				first: win.base[0],
				pcm: [effectiveTimes[0]![0], effectiveTimes[effectiveTimes.length - 1]![1]],
				pieces,
				est: effectiveTimes,
			}
			const proposed = proposeBlockCuts({
				block: syntheticBlock,
				diar: effectiveDiar,
				voicedSpans,
				aligned: Boolean(alignedTimes),
				isDedicatedSingleSourceMic: false,
				allocateId: () => '',
			})

			// Validate EVERY actual split/new boundary AND EVERY removed/joined seam independently of net count
			const origRows = win.rows
			let finalStarts: CutStart[] | null = null
			if (proposed.starts.length >= 1) {
				const origStartSet = new Set(origRows.map((r) => r.firstPiece))
				const proposedStartSet = new Set(proposed.starts.map((s) => s.at))
				let validPartition = true

				// 1. Every new/moved internal cut boundary must separate distinct verified voices
				for (let sIdx = 1; sIdx < proposed.starts.length; sIdx++) {
					const prev = proposed.starts[sIdx - 1]!
					const cur = proposed.starts[sIdx]!
					if (!origStartSet.has(cur.at)) {
						if (!prev.voice || !cur.voice || prev.voice === cur.voice) {
							validPartition = false
							break
						}
					}
				}

				// 2. Every removed/crossed original seam must pass effective timing, PCM pause (<240ms),
				//    and continuous verified same-voice checks (catches combined split+merge edits too!)
				if (validPartition) {
					for (let k = 1; k < origRows.length; k++) {
						const cutPiece = origRows[k]!.firstPiece
						if (proposedStartSet.has(cutPiece)) continue
						let ownerStart: CutStart | null = null
						let ownerEnd = win.base[1]
						for (let sIdx = 0; sIdx < proposed.starts.length; sIdx++) {
							const st = proposed.starts[sIdx]!
							const stEnd =
								sIdx + 1 < proposed.starts.length ? proposed.starts[sIdx + 1]!.at : win.base[1]
							if (st.at <= cutPiece - 1 && cutPiece < stEnd) {
								ownerStart = st
								ownerEnd = stEnd
								break
							}
						}
						if (
							!ownerStart ||
							ownerStart.voice === null ||
							ownerStart.confidence < REPAIR_CONFIDENCE_THRESHOLD
						) {
							validPartition = false
							break
						}
						const leftSideFirstIdx =
							Math.max(ownerStart.at, origRows[k - 1]!.firstPiece) - win.base[0]
						const leftPieceIdx = cutPiece - 1 - win.base[0]
						const rightPieceIdx = cutPiece - win.base[0]
						const rightSideLastIdx = Math.min(ownerEnd, origRows[k]!.afterPiece) - 1 - win.base[0]
						const leftPieceSpan = effectiveTimes[leftPieceIdx]
						const rightPieceSpan = effectiveTimes[rightPieceIdx]
						const leftSideFirst = effectiveTimes[leftSideFirstIdx]
						const rightSideLast = effectiveTimes[rightSideLastIdx]
						if (!leftPieceSpan || !rightPieceSpan || !leftSideFirst || !rightSideLast) {
							validPartition = false
							break
						}
						const leftSideSpan: SampleSpan = [leftSideFirst[0], leftPieceSpan[1]]
						const rightSideSpan: SampleSpan = [rightPieceSpan[0], rightSideLast[1]]
						const seamGap = maxAcousticGapAcrossSeam(
							voicedSpans,
							leftPieceSpan,
							rightPieceSpan,
							leftSideSpan,
							rightSideSpan,
						)
						if (seamGap >= REPAIR_PAUSE_MERGE_BLOCK_SAMPLES) {
							validPartition = false
							break
						}
						if (
							!hasContinuousVerifiedVoiceAcrossSeam(
								effectiveDiar,
								voicedSpans,
								ownerStart.voice,
								leftSideSpan,
								rightSideSpan,
							)
						) {
							validPartition = false
							break
						}
					}
				}

				if (validPartition) {
					finalStarts = assignSurvivingStartIds(
						origRows,
						proposed.starts,
						win.base[1],
						input.allocateTurnId,
					)
				}
			}

			const improved =
				finalStarts !== null && evaluateCutImprovement(origRows, finalStarts, win.base[1])

			if (now() >= deadline || budgetController.signal.aborted) {
				budgetExpired = true
				skippedWindows += selection.windows.length - wIdx
				break
			}

			if (!improved && !alignClipToStage) {
				skippedWindows += 1
				continue
			}

			if (improved && diarClipToStage) upserts.push(diarClipToStage)
			if (alignClipToStage) upserts.push(alignClipToStage)
			if (improved && finalStarts) {
				const aiPlan: CutPlan = {
					base: win.base,
					starts: finalStarts,
				}
				upserts.push({
					track: win.track,
					kind: 'cut.ai',
					key: `ai-${win.base[0]}-${win.base[1]}`,
					basis: computeClipBasis({
						pcmSha256: wavCheck.pcmSha256,
						track: win.track,
						base: win.base,
						diarBasis: diarClipToStage?.basis ?? null,
						alignBasis: alignClipToStage?.basis ?? null,
					}),
					value: aiPlan,
				})
			}
			repairedWindows += 1
		}

		if (budgetExpired || now() >= deadline || budgetController.signal.aborted) {
			return {
				upserts: [],
				repairedWindows: 0,
				skippedWindows: selection.windows.length,
				unresolvedCount: selection.totalCandidates,
				elapsedMs: Math.max(0, Math.round(now() - startedAt)),
			}
		}

		return {
			upserts,
			repairedWindows,
			skippedWindows,
			unresolvedCount: selection.skippedByBudget + skippedWindows,
			elapsedMs: Math.max(0, Math.round(now() - startedAt)),
		}
	} finally {
		clearTimeout(budgetTimer)
		budgetController.abort()
	}
}

export interface RepairMenuCandidate {
	candidateId: string
	meetingId: string
	expectedRevision: number
	track: AudioTrack
	base: SampleSpan
	leftRowId: string
	rightRowId: string
	plan: CutPlan
	preview: string
}

export const CHOOSE_TRANSCRIPT_EDIT_TOOL_SCHEMA = {
	type: 'object',
	properties: {
		candidateId: {
			type: 'string',
			description: 'Exact menu handle (e.g. "C1") from the pre-validated seam candidates list.',
		},
	},
	required: ['candidateId'],
	additionalProperties: false,
} as const

/**
 * Build a bounded numbered menu of pre-validated local seam-shift CutPlans for unresolved
 * low-confidence or unpunctuated seams. The LLM may ONLY pick a handle or abstain — never author
 * text, timestamps, offsets, or speaker names.
 */
export function buildRepairCandidateMenu(input: {
	meetingId: string
	expectedRevision: number
	blocks: readonly MediaBlock[]
	clips: readonly TimelineClip[]
	fencedTurnIds: ReadonlySet<string>
	meetingMode: RecordingMode
	maxCandidates?: number
}): RepairMenuCandidate[] {
	const maxCandidates = Math.max(1, input.maxCandidates ?? 24)
	const allRows = composeTimelineWithDiagnostics(input.blocks, input.clips)
	const lookups = buildTrackLookups(input.blocks, input.clips)
	const existingAiSpans: Record<AudioTrack, SampleSpan[]> = { mic: [], remote: [] }
	for (const clip of input.clips) {
		if (clip.kind === 'cut.ai') existingAiSpans[clip.track].push(clip.value.base)
	}
	existingAiSpans.mic = normalizeSpans(existingAiSpans.mic)
	existingAiSpans.remote = normalizeSpans(existingAiSpans.remote)

	const candidates: RepairMenuCandidate[] = []
	const seenPreviews = new Set<string>()
	let nextHandle = 1

	for (let i = 0; i < allRows.length - 1; i++) {
		if (candidates.length >= maxCandidates) break
		const left = allRows[i]!
		const right = allRows[i + 1]!
		if (left.track !== right.track) continue
		if (left.track === 'mic' && input.meetingMode !== 'mic') continue
		if (left.afterPiece !== right.firstPiece) continue
		// Endpoints must be existing automatic row edges and strictly disjoint from prior cut.ai plans
		if (left.sourceLane !== 'cut.auto' || right.sourceLane !== 'cut.auto') continue
		if (input.fencedTurnIds.has(left.turn.id) || input.fencedTurnIds.has(right.turn.id)) continue

		const lk = lookups[left.track]
		if (
			spansOverlap(lk.protectedSpans, left.firstPiece, right.afterPiece) ||
			spansOverlap(existingAiSpans[left.track], left.firstPiece, right.afterPiece)
		) {
			continue
		}
		const reg = lk.regionByPiece.get(left.firstPiece)
		if (reg === undefined || lk.regionByPiece.get(right.afterPiece - 1) !== reg) continue

		// Only offer menu options on unresolved uncertain / unpunctuated seams
		const seamUncertain =
			right.confidence < REPAIR_CONFIDENCE_THRESHOLD ||
			right.flags.includes('no_punct') ||
			right.flags.includes('ambiguous') ||
			left.flags.includes('mixed') ||
			right.flags.includes('mixed')
		if (!seamUncertain) continue

		const a = left.firstPiece
		const split = right.firstPiece
		const b = right.afterPiece
		const windowPieces: string[] = []
		let ok = true
		for (let p = a; p < b; p++) {
			const pc = lk.pieceByIdx.get(p)
			if (pc === undefined) {
				ok = false
				break
			}
			windowPieces.push(pc)
		}
		if (!ok || windowPieces.length < 3) continue

		const beforeLeft = windowPieces
			.slice(0, split - a)
			.join('')
			.trim()
		const beforeRight = windowPieces
			.slice(split - a)
			.join('')
			.trim()

		// Propose bounded shifts (-2, -1, +1, +2) prioritizing punctuation boundaries
		const shifts = [1, 2, -1, -2]
			.map((delta) => split + delta)
			.filter((pos) => pos > a && pos < b)
			.sort((p1, p2) => {
				const punct1 = pieceHasClauseOrSentencePunct(windowPieces[p1 - a - 1] ?? '') ? 1 : 0
				const punct2 = pieceHasClauseOrSentencePunct(windowPieces[p2 - a - 1] ?? '') ? 1 : 0
				return punct2 - punct1 || Math.abs(p1 - split) - Math.abs(p2 - split)
			})

		for (const nextSplit of shifts) {
			if (candidates.length >= maxCandidates) break
			const afterLeft = windowPieces
				.slice(0, nextSplit - a)
				.join('')
				.trim()
			const afterRight = windowPieces
				.slice(nextSplit - a)
				.join('')
				.trim()
			if (!afterLeft || !afterRight) continue
			if (afterLeft === beforeLeft && afterRight === beforeRight) continue

			const previewBody = `${left.turn.speaker} “${beforeLeft}” | ${right.turn.speaker} “${beforeRight}” → ${left.turn.speaker} “${afterLeft}” | ${right.turn.speaker} “${afterRight}”`
			if (seenPreviews.has(previewBody)) continue
			seenPreviews.add(previewBody)

			const candidateId = `C${nextHandle++}`
			const plan: CutPlan = {
				base: [a, b],
				starts: [
					{
						id: left.turn.id,
						at: a,
						voice: left.voice,
						...(left.personId ? { personId: left.personId } : {}),
						confidence: left.confidence,
						flags: left.flags,
						...(left.turn.overlap ? { overlap: true } : {}),
					},
					{
						id: right.turn.id,
						at: nextSplit,
						voice: right.voice,
						...(right.personId ? { personId: right.personId } : {}),
						confidence: right.confidence,
						flags: right.flags,
						...(right.turn.overlap ? { overlap: true } : {}),
					},
				],
			}
			candidates.push({
				candidateId,
				meetingId: input.meetingId,
				expectedRevision: input.expectedRevision,
				track: left.track,
				base: [a, b],
				leftRowId: left.turn.id,
				rightRowId: right.turn.id,
				plan,
				preview: `${candidateId}: ${previewBody}`,
			})
		}
	}

	return candidates
}

export type ChooseTranscriptEditResult =
	| { ok: true; candidate: RepairMenuCandidate; clip: TimelineClip }
	| {
			ok: false
			error:
				| 'INVALID_ARGS'
				| 'UNKNOWN_CANDIDATE'
				| 'STALE_REVISION'
				| 'MEETING_MISMATCH'
				| 'FENCED_TURN_PROTECTED'
				| 'OVERLAPPING_CHOICE'
	  }

/**
 * Strictly validate a `choose_transcript_edit({ candidateId })` tool call against the job-local menu.
 * Rejects extra fields, stale revisions, unknown handles, fenced turns, and overlapping selections.
 */
export function executeChooseTranscriptEdit(input: {
	rawArgs: unknown
	menu: readonly RepairMenuCandidate[]
	meetingId: string
	currentRevision: number
	fencedTurnIds: ReadonlySet<string>
	alreadyChosenBases?: ReadonlyArray<{ track: AudioTrack; base: SampleSpan }>
	existingAiClips?: readonly TimelineClip[]
}): ChooseTranscriptEditResult {
	if (!input.rawArgs || typeof input.rawArgs !== 'object' || Array.isArray(input.rawArgs)) {
		return { ok: false, error: 'INVALID_ARGS' }
	}
	const keys = Object.keys(input.rawArgs)
	if (keys.length !== 1 || keys[0] !== 'candidateId') {
		return { ok: false, error: 'INVALID_ARGS' }
	}
	const candidateId = (input.rawArgs as { candidateId?: unknown }).candidateId
	if (typeof candidateId !== 'string' || !candidateId.trim()) {
		return { ok: false, error: 'INVALID_ARGS' }
	}

	const candidate = input.menu.find((c) => c.candidateId === candidateId.trim())
	if (!candidate) return { ok: false, error: 'UNKNOWN_CANDIDATE' }
	if (candidate.meetingId !== input.meetingId) return { ok: false, error: 'MEETING_MISMATCH' }
	if (candidate.expectedRevision !== input.currentRevision) {
		return { ok: false, error: 'STALE_REVISION' }
	}
	if (
		input.fencedTurnIds.has(candidate.leftRowId) ||
		input.fencedTurnIds.has(candidate.rightRowId)
	) {
		return { ok: false, error: 'FENCED_TURN_PROTECTED' }
	}
	const sameTrackChosen = input.alreadyChosenBases
		?.filter((item) => item.track === candidate.track)
		.map((item) => item.base)
	if (sameTrackChosen && spansOverlap(sameTrackChosen, candidate.base[0], candidate.base[1])) {
		return { ok: false, error: 'OVERLAPPING_CHOICE' }
	}
	if (input.existingAiClips) {
		const sameTrackAi: SampleSpan[] = []
		for (const c of input.existingAiClips) {
			if (c.track === candidate.track && c.kind === 'cut.ai') {
				sameTrackAi.push(c.value.base)
			}
		}
		if (spansOverlap(sameTrackAi, candidate.base[0], candidate.base[1])) {
			return { ok: false, error: 'OVERLAPPING_CHOICE' }
		}
	}

	const clip: TimelineClip = {
		track: candidate.track,
		kind: 'cut.ai',
		key: `ai-${candidate.base[0]}-${candidate.base[1]}`,
		basis: computeClipBasis({
			menuChoice: candidate.candidateId,
			track: candidate.track,
			base: candidate.base,
			starts: candidate.plan.starts.map((s) => [s.id, s.at, s.voice]),
		}),
		value: candidate.plan,
	}
	return { ok: true, candidate, clip }
}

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

/**
 * On-demand localized re-ASR (`stt/default`) producing a single atomic, previewable `take.asr`
 * substitution anchored to `[first, after)` and `[lo, hi)` while preserving Take 0 RAW underneath.
 * Requires exact slice bounds matching the row audio before invoking inference and bounds length
 * drift across both short and long rows.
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
		words?: Array<{ text: string; startMs: number; endMs: number }>
	}>
}): Promise<LocalizedAsrTakeResult> {
	const allRows = composeTimelineWithDiagnostics(input.blocks, input.clips)
	const row = allRows.find((r) => r.turn.id === input.turnId)
	if (!row) return { ok: false, error: 'ROW_NOT_FOUND' }
	if (input.fencedTurnIds.has(row.turn.id)) return { ok: false, error: 'FENCED_TURN_PROTECTED' }
	if (row.sourceLane !== 'cut.auto' && row.sourceLane !== 'cut.ai') {
		return { ok: false, error: 'PROTECTED_ROW' }
	}

	const lookups = buildTrackLookups(input.blocks, input.clips)
	if (spansOverlap(lookups[row.track].protectedSpans, row.firstPiece, row.afterPiece)) {
		return { ok: false, error: 'PROTECTED_ROW' }
	}

	const assetClip = input.clips.find((c) => c.track === row.track && c.kind === 'asset')
	const asset = assetClip && assetClip.kind === 'asset' ? assetClip.value : null
	const wavCheck = verifyTrackWavIdentity(input.wavPath, asset)
	if (!wavCheck.ok) return { ok: false, error: 'UNVERIFIED_AUDIO' }

	const rowSamples = row.samples[1] - row.samples[0]
	if (rowSamples > REPAIR_MAX_WINDOW_SAMPLES) {
		return { ok: false, error: 'ROW_TOO_LONG' }
	}
	if (rowSamples <= 0 || row.samples[0] < 0 || row.samples[1] > wavCheck.totalSamples) {
		return { ok: false, error: 'AUDIO_BOUNDS_MISMATCH' }
	}

	let slice: { wavBuffer: Buffer; clipLo: number; clipHi: number; pcm16: Int16Array }
	try {
		slice = extractWavSampleSlice(
			input.wavPath,
			row.samples[0],
			row.samples[1],
			REPAIR_MAX_WINDOW_SEC,
		)
	} catch {
		return { ok: false, error: 'UNVERIFIED_AUDIO' }
	}
	if (slice.clipLo !== row.samples[0] || slice.clipHi !== row.samples[1]) {
		return { ok: false, error: 'AUDIO_BOUNDS_MISMATCH' }
	}

	const rawResult = await input.transcribeClip({
		wavBuffer: slice.wavBuffer,
		clipLo: slice.clipLo,
		clipHi: slice.clipHi,
	})
	const cleanText = rawResult.text.trim()
	if (!cleanText) return { ok: false, error: 'EMPTY_TRANSCRIPT' }

	// Reject severe truncation or context-leakage drift for BOTH short and long rows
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
	const voicedSpans = computeVoicedSpansFromPcm(slice.pcm16, slice.clipLo)
	const times = estimatePieceSpans(pieces, voicedSpans, [slice.clipLo, slice.clipHi])

	const value: AlternateTakeClip = {
		base: [row.firstPiece, row.afterPiece],
		pcm: [slice.clipLo, slice.clipHi],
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
			model: rawResult.model ?? 'stt/default',
		}),
		value,
	}
	return { ok: true, clip, originalText: row.turn.text, previewText: cleanText }
}
