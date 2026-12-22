import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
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
	pieceHasClauseOrSentencePunct,
	proposeBlockCuts,
	type SampleSpan,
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
const ALIGN_EDGE_TOLERANCE_SAMPLES = Math.round(0.08 * TIMELINE_SAMPLE_RATE) // 80ms

export interface VerifiedWavInfo {
	ok: true
	dataOffset: number
	totalSamples: number
	pcmSha256: string
}

export interface UnverifiedWavInfo {
	ok: false
	reason: 'missing_asset' | 'missing_file' | 'invalid_wav' | 'length_mismatch' | 'digest_mismatch'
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
	const fd = openSync(wavPath, 'r')
	try {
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
	} finally {
		closeSync(fd)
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

function rowNeedsDiar(row: ComposedTurnDiagnostic): boolean {
	return (
		row.flags.includes('uncovered') ||
		row.flags.includes('low_margin') ||
		(row.track === 'remote' && row.voice === null)
	)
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
		if (clipSamples[1] > clipSamples[0] && clipSamples[1] - clipSamples[0] <= maxWindowSamples) {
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
				needsDiar: groupRows.some(rowNeedsDiar),
				needsAlign: groupRows.some(rowNeedsAlign),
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
	const minAllowed = Math.max(0, bracket[0] - ALIGN_EDGE_TOLERANCE_SAMPLES)
	const maxAllowed = bracket[1] + ALIGN_EDGE_TOLERANCE_SAMPLES

	for (let i = 0; i < pieces.length; i++) {
		const unit = alignment.units[i]!
		const expectedText = (pieces[i] ?? '').trim()
		const gotText = unit.text.trim()
		if (expectedText && gotText && expectedText !== gotText) {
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
		if (rawLo < minAllowed || rawHi > maxAllowed) {
			return null
		}
		const lo = Math.max(bracket[0], rawLo)
		const hi = Math.min(bracket[1], rawHi)
		if (hi <= lo || lo < prevEnd) {
			return null
		}
		if (input.nextNeighborStartSample != null && hi > input.nextNeighborStartSample) {
			return null
		}
		out.push([lo, hi])
		prevEnd = hi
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

export interface TimelineRepairPlanResult {
	upserts: TimelineClip[]
	repairedWindows: number
	skippedWindows: number
	unresolvedCount: number
	elapsedMs: number
}

/**
 * Deterministic post-recording first-close repair planner (runs outside SQLite write lock).
 * Bounds wall-clock work to <= 10s, verifies PCM digest, requests diarization/default only for
 * deficient voice evidence and alignment/default only for ambiguous/mixed seams, never aliases
 * fresh run ordinals across runs, and preserves all outer anchors and row IDs.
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
	}) => Promise<KiwyBatchDiarizationClipResult>
	alignClip?: (req: {
		wavBuffer: Buffer
		units: readonly string[]
		timeoutMs: number
	}) => Promise<KiwyAlignmentClipResult>
	allocateTurnId: () => string
	budgetMs?: number
	nowMs?: () => number
	runId?: string
}): Promise<TimelineRepairPlanResult> {
	const now = input.nowMs ?? (() => performance.now())
	const startedAt = now()
	const budgetMs = Math.max(250, input.budgetMs ?? REPAIR_FIRST_CLOSE_BUDGET_MS)
	const deadline = startedAt + budgetMs
	const runId = input.runId ?? Date.now().toString(36)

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

	const lookups = buildTrackLookups(input.blocks, input.clips)
	const assetByTrack: Partial<Record<AudioTrack, TimelineAsset>> = {}
	for (const clip of input.clips) {
		if (clip.kind === 'asset') assetByTrack[clip.track] = clip.value
	}
	const verifiedWavByTrack = new Map<AudioTrack, WavVerificationResult>()
	const getVerifiedWav = (track: AudioTrack): WavVerificationResult => {
		const cached = verifiedWavByTrack.get(track)
		if (cached) return cached
		const res = verifyTrackWavIdentity(input.audioPathForTrack(track), assetByTrack[track])
		verifiedWavByTrack.set(track, res)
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

	for (let wIdx = 0; wIdx < selection.windows.length; wIdx++) {
		const win = selection.windows[wIdx]!
		const remainingMs = deadline - now()
		if (remainingMs < 200) {
			skippedWindows += selection.windows.length - wIdx
			break
		}

		const wavCheck = getVerifiedWav(win.track)
		if (!wavCheck.ok) {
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
			if (callBudget >= 200) {
				try {
					const prefix = win.track === 'mic' ? '参会者' : '远端'
					const diarRes = await input.diarizeClip({
						wavBuffer: slice.wavBuffer,
						prefix,
						timeoutMs: Math.min(callBudget, 4_000),
					})
					// Namespace every run and allocate fresh non-colliding voice IDs (never alias ordinals across runs!)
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
					const runNs = `review:${runId}:w${wIdx}`
					const activity: DiarActivity[] = []
					for (const [aLo, aHi, run] of diarRes.activity) {
						const absLo = slice.clipLo + aLo
						const absHi = Math.min(slice.clipHi, slice.clipLo + aHi)
						if (absHi > absLo) {
							activity.push([absLo, absHi, `${runNs}:${run}`])
						}
					}
					const assignments: DiarAssignment[] = diarRes.assignments.map(([run, voice]) => [
						`${runNs}:${run}`,
						mapFreshVoice(voice),
					])
					const freshSnapshot: DiarSnapshot = {
						covered: [[slice.clipLo, slice.clipHi]],
						activity,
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
				} catch {
					// Non-fatal: continue with existing evidence if Kiwy diarization is busy/unavailable
				}
			}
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
			if (callBudget >= 200) {
				try {
					const alignRes = await input.alignClip({
						wavBuffer: slice.wavBuffer,
						units: alignableUnits,
						timeoutMs: Math.min(callBudget, 4_000),
					})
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
				} catch {
					// Non-fatal: keep estimated timing intact
				}
			}
		}

		// Skip window if neither fresh diarization nor fresh validated alignment arrived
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
			allocateId: input.allocateTurnId,
		})

		// Enforce deterministic split / merge / move safety and preserve stable row IDs
		const origRows = win.rows
		let finalStarts: CutStart[] | null = null

		if (proposed.starts.length === origRows.length) {
			// Same count: either voice improvement or seam move — preserve exact existing row IDs
			finalStarts = proposed.starts.map((st, idx) => ({
				...st,
				id: origRows[idx]!.turn.id,
			}))
		} else if (proposed.starts.length > origRows.length) {
			// Split: require every adjacent pair to be distinct verified voices (never split on unknown!)
			let validSplit = true
			for (let k = 1; k < proposed.starts.length; k++) {
				const prev = proposed.starts[k - 1]!
				const cur = proposed.starts[k]!
				if (!prev.voice || !cur.voice || prev.voice === cur.voice) {
					validSplit = false
					break
				}
			}
			if (validSplit) {
				finalStarts = proposed.starts.map((st, idx) => ({
					...st,
					id: idx === 0 ? origRows[0]!.turn.id : input.allocateTurnId(),
				}))
			}
		} else if (proposed.starts.length < origRows.length && proposed.starts.length === 1) {
			// Merge: require verified continuous same-voice evidence AND no meaningful pause >= 240ms
			const mergedStart = proposed.starts[0]!
			let hasPause = false
			for (let k = 1; k < origRows.length; k++) {
				const gap = origRows[k]!.samples[0] - origRows[k - 1]!.samples[1]
				if (gap >= REPAIR_PAUSE_MERGE_BLOCK_SAMPLES) {
					hasPause = true
					break
				}
			}
			if (
				mergedStart.voice !== null &&
				!hasPause &&
				mergedStart.confidence >= REPAIR_CONFIDENCE_THRESHOLD
			) {
				finalStarts = [{ ...mergedStart, id: origRows[0]!.turn.id }]
			}
		}

		// Verify actual material improvement before staging cut.ai (keeps reruns idempotent)
		const origSignature = origRows.map((r) => `${r.firstPiece}:${r.voice ?? ''}`).join('|')
		const nextSignature = finalStarts
			? finalStarts.map((s) => `${s.at}:${s.voice ?? ''}`).join('|')
			: origSignature
		const origMinConf = win.minConfidence
		const nextMinConf = finalStarts
			? Math.min(...finalStarts.map((s) => s.confidence))
			: origMinConf
		const origHadMixed = origRows.some((r) => r.flags.includes('mixed'))
		const nextHasMixed = finalStarts
			? finalStarts.some((s) => s.flags.includes('mixed'))
			: origHadMixed
		const improved =
			finalStarts !== null &&
			(nextSignature !== origSignature ||
				nextMinConf > origMinConf + 0.01 ||
				(origHadMixed && !nextHasMixed))

		if (!improved && !alignClipToStage) {
			skippedWindows += 1
			continue
		}

		if (diarClipToStage) upserts.push(diarClipToStage)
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

	return {
		upserts,
		repairedWindows,
		skippedWindows,
		unresolvedCount: selection.skippedByBudget + skippedWindows,
		elapsedMs: Math.max(0, Math.round(now() - startedAt)),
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
	alreadyChosenBases?: readonly SampleSpan[]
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
	if (
		input.alreadyChosenBases &&
		spansOverlap(input.alreadyChosenBases, candidate.base[0], candidate.base[1])
	) {
		return { ok: false, error: 'OVERLAPPING_CHOICE' }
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
	| { ok: true; clip: TimelineClip; previewText: string }
	| {
			ok: false
			error:
				| 'ROW_NOT_FOUND'
				| 'FENCED_TURN_PROTECTED'
				| 'PROTECTED_ROW'
				| 'UNVERIFIED_AUDIO'
				| 'EMPTY_TRANSCRIPT'
				| 'DRIFT_REJECTED'
	  }

/**
 * On-demand localized re-ASR (`stt/default`) producing a single atomic, previewable `take.asr`
 * substitution anchored to `[first, after)` and `[lo, hi)` while preserving Take 0 RAW underneath.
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

	const slice = extractWavSampleSlice(
		input.wavPath,
		row.samples[0],
		row.samples[1],
		REPAIR_MAX_WINDOW_SEC,
	)
	const rawResult = await input.transcribeClip({
		wavBuffer: slice.wavBuffer,
		clipLo: slice.clipLo,
		clipHi: slice.clipHi,
	})
	const cleanText = rawResult.text.trim()
	if (!cleanText) return { ok: false, error: 'EMPTY_TRANSCRIPT' }

	// Reject severe length/context-leakage drift against Take 0
	const origLen = row.turn.text.replace(/\s+/g, '').length
	const nextLen = cleanText.replace(/\s+/g, '').length
	if (origLen >= 6 && (nextLen > origLen * 3 || nextLen < Math.ceil(origLen * 0.15))) {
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
	return { ok: true, clip, previewText: cleanText }
}
