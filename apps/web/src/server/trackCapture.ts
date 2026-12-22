import type { AudioTrack } from '../shared/types.ts'
import {
	type DiarActivity,
	type DiarAssignment,
	type DiarSnapshot,
	estimatePieceSpans,
	type MediaBlock,
	msToSamples,
	normalizeSpans,
	type SampleSpan,
	samplesToEndMs,
	samplesToStartMs,
	TIMELINE_SAMPLE_RATE,
	textEndsWithSentencePunct,
	tokenizeLosslessPieces,
} from './timeline.ts'

export const RMS_BIN_SAMPLES = 320 // 20ms @ 16kHz
export const DEFAULT_READY_AGE_SAMPLES = 2 * TIMELINE_SAMPLE_RATE // 2s
export const DEFAULT_EXPIRE_AGE_SAMPLES = 5 * TIMELINE_SAMPLE_RATE // 5s
export const DEFAULT_MAX_UNPUNCT_SPEECH_SAMPLES = 5 * TIMELINE_SAMPLE_RATE // 5s
export const DEFAULT_PAUSE_CLOSE_SAMPLES = Math.round(0.75 * TIMELINE_SAMPLE_RATE) // 750ms
export const DEFAULT_MAX_BLOCK_PIECES = 80
export const DEFAULT_RMS_SPEECH_THRESHOLD = 360

export interface TrackCaptionSnapshot {
	track: AudioTrack
	confirmedText: string
	hypothesisText: string
	text: string
	speakerHint: string | null
	startMs: number
	endMs: number
}

export interface AdmittedMediaBatch {
	block: MediaBlock
	diar: DiarSnapshot | null
	voicedSpans: SampleSpan[]
	prevTail: {
		span: SampleSpan
		lastPiece: string
		diar: DiarSnapshot | null
		voicedSpans: SampleSpan[]
		aligned: boolean
	} | null
	residualCaption: TrackCaptionSnapshot | null
}

export interface TrackCaptureOptions {
	track: AudioTrack
	initialSamples?: number
	initialNextPiece?: number
	initialRegion?: number
	diarizationEnabled?: boolean
	readyAgeSamples?: number
	expireAgeSamples?: number
	maxUnpunctSpeechSamples?: number
	pauseCloseSamples?: number
	maxBlockPieces?: number
	rmsSpeechThreshold?: number
	nextBlockSeq: () => number
	getMinNextPiece?: () => number
}

interface PendingPieceEntry {
	piece: string
	receivedAtSample: number
}

interface ClosedCandidate {
	/** Count of pendingPieces included in this candidate (frozen once on close). */
	pieceCount: number
	/** Frozen audio upper bound sample for admission & diarization coverage check. */
	bracketEndSample: number
	/** Sample cursor S when this candidate closed (age = S - armedAtSample). */
	armedAtSample: number
}

interface VoiceBin {
	lo: number
	hi: number
	voiced: boolean
}

const MAX_RETAINED_BINS = 1500 // 30s of 20ms bins
const MAX_RETAINED_ACTIVITY = 600
const MAX_RETAINED_COVERAGE = 400
const PREV_TAIL_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 500ms

/**
 * Per-track Capture & Admission controller.
 * Owns monotonic 16 kHz sample cursor S, fixed 320-sample RMS voiced bins,
 * unresolved Take 0 pieces, ephemeral hypothesis, diarization frontier D, and the
 * deterministic 2s-ready / 5s-expired admission rule.
 *
 * Strictly zero cut timers, zero ATD latches, zero speaker commands into STT.
 */
export class TrackCaptureController {
	readonly track: AudioTrack
	private samplesWritten: number
	private nextPieceIndex: number
	private region: number
	private diarEnabled: boolean
	private readonly readyAgeSamples: number
	private readonly expireAgeSamples: number
	private readonly maxUnpunctSpeechSamples: number
	private readonly pauseCloseSamples: number
	private readonly maxBlockPieces: number
	private readonly rmsSpeechThreshold: number
	private readonly nextBlockSeq: () => number
	private readonly getMinNextPiece?: () => number

	// Fixed 320-sample RMS bin accumulator across arbitrary packet boundaries
	private binSumSq = 0
	private binCount = 0
	private binStartSample: number
	private bins: VoiceBin[] = []

	// Unresolved text state
	private pendingPieces: PendingPieceEntry[] = []
	private hypothesisText = ''
	private regionStartSample: number
	private lastConsumedEndSample: number
	private bufferedSpeechStartSample: number | null = null
	private lastVoicedSample: number
	private candidate: ClosedCandidate | null = null

	// Acoustic evidence for the unresolved tail (supports both legacy diar_segment and Slice 2 Batch)
	private diarCoveredThroughSample = 0
	private diarCoveredSpans: SampleSpan[] = []
	private diarActivity: DiarActivity[] = []
	private diarAssignments = new Map<string, string | null>()
	private latestCleanSpeakerHint: string | null = null

	// Bounded trailing context of previous admitted block for seam confidence
	private prevTail: AdmittedMediaBatch['prevTail'] = null

	constructor(options: TrackCaptureOptions) {
		this.track = options.track
		this.samplesWritten = Math.max(0, Math.round(options.initialSamples ?? 0))
		this.nextPieceIndex = Math.max(0, Math.round(options.initialNextPiece ?? 0))
		this.region = Math.max(0, Math.round(options.initialRegion ?? 0))
		this.diarEnabled = Boolean(options.diarizationEnabled)
		this.readyAgeSamples = options.readyAgeSamples ?? DEFAULT_READY_AGE_SAMPLES
		this.expireAgeSamples = options.expireAgeSamples ?? DEFAULT_EXPIRE_AGE_SAMPLES
		this.maxUnpunctSpeechSamples =
			options.maxUnpunctSpeechSamples ?? DEFAULT_MAX_UNPUNCT_SPEECH_SAMPLES
		this.pauseCloseSamples = options.pauseCloseSamples ?? DEFAULT_PAUSE_CLOSE_SAMPLES
		this.maxBlockPieces = options.maxBlockPieces ?? DEFAULT_MAX_BLOCK_PIECES
		this.rmsSpeechThreshold = options.rmsSpeechThreshold ?? DEFAULT_RMS_SPEECH_THRESHOLD
		this.nextBlockSeq = options.nextBlockSeq
		this.getMinNextPiece = options.getMinNextPiece

		this.binStartSample = this.samplesWritten
		this.regionStartSample = this.samplesWritten
		this.lastConsumedEndSample = this.samplesWritten
		this.lastVoicedSample = this.samplesWritten
	}

	get totalSamples(): number {
		return this.samplesWritten
	}

	get currentRegion(): number {
		return this.region
	}

	get currentPieceIndex(): number {
		return this.nextPieceIndex
	}

	get diarFrontierSamples(): number {
		return this.diarCoveredThroughSample
	}

	setDiarizationEnabled(enabled: boolean): AdmittedMediaBatch[] {
		this.diarEnabled = enabled
		if (!enabled) {
			this.latestCleanSpeakerHint = null
			return this.drainEligibleCandidates()
		}
		return []
	}

	/**
	 * Align cursor & region floor when attaching a newly opened WAV writer on resume or mode switch.
	 */
	syncSampleCursor(samples: number): void {
		const target = Math.max(this.samplesWritten, Math.round(samples))
		if (target === this.samplesWritten) return
		this.samplesWritten = target
		if (this.pendingPieces.length === 0) {
			this.regionStartSample = Math.max(this.regionStartSample, target)
			this.lastConsumedEndSample = Math.max(this.lastConsumedEndSample, target)
			this.lastVoicedSample = Math.max(this.lastVoicedSample, target)
			if (this.binCount === 0) {
				this.binStartSample = target
			}
		}
	}

	/**
	 * Feed contiguous 16 kHz mono PCM16 samples and evaluate admission deadlines.
	 */
	pushPcm(pcm16: Int16Array, nextTotalSamples?: number): AdmittedMediaBatch[] {
		if (pcm16.length === 0) return []
		const startSample =
			nextTotalSamples !== undefined
				? Math.max(this.samplesWritten, Math.round(nextTotalSamples) - pcm16.length)
				: this.samplesWritten

		if (this.binCount === 0) {
			this.binStartSample = startSample
		}

		for (let i = 0; i < pcm16.length; i++) {
			const v = pcm16[i] ?? 0
			this.binSumSq += v * v
			this.binCount += 1
			if (this.binCount >= RMS_BIN_SAMPLES) {
				const rms = Math.sqrt(this.binSumSq / this.binCount)
				const voiced = rms >= this.rmsSpeechThreshold
				const binLo = this.binStartSample
				const binHi = binLo + this.binCount
				this.bins.push({ lo: binLo, hi: binHi, voiced })
				if (voiced) {
					this.lastVoicedSample = Math.max(this.lastVoicedSample, binHi)
					if (this.bufferedSpeechStartSample === null) {
						this.bufferedSpeechStartSample = binLo
					}
				}
				this.binSumSq = 0
				this.binCount = 0
				this.binStartSample = binHi
			}
		}

		if (this.bins.length > MAX_RETAINED_BINS) {
			this.bins.splice(0, this.bins.length - MAX_RETAINED_BINS)
		}

		this.samplesWritten =
			nextTotalSamples !== undefined
				? Math.max(this.samplesWritten + pcm16.length, Math.round(nextTotalSamples))
				: this.samplesWritten + pcm16.length

		this.maybeCloseCandidate()
		return this.drainEligibleCandidates()
	}

	/**
	 * Append stable committed STT text delta (append-only on Take 0).
	 */
	pushStableText(text: string): AdmittedMediaBatch[] {
		const raw = text.replace(/\r\n/g, '\n')
		if (!raw.trim()) return []
		const pieces = tokenizeLosslessPieces(raw)
		if (pieces.length === 0) return []

		// Preserve a space between two adjacent Latin tokens if provider omitted it across delta chunks
		if (this.pendingPieces.length > 0) {
			const prev = this.pendingPieces[this.pendingPieces.length - 1]!.piece
			const first = pieces[0]!
			if (/[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(first)) {
				this.pendingPieces[this.pendingPieces.length - 1] = {
					...this.pendingPieces[this.pendingPieces.length - 1]!,
					piece: `${prev} `,
				}
			}
		}

		const nowSample = this.samplesWritten
		if (this.bufferedSpeechStartSample === null) {
			this.bufferedSpeechStartSample = Math.max(this.lastConsumedEndSample, this.regionStartSample)
		}
		for (const piece of pieces) {
			this.pendingPieces.push({ piece, receivedAtSample: nowSample })
		}

		// Trim consumed prefix from live hypothesis when stable text catches up
		if (this.hypothesisText) {
			const cleanDelta = raw.trim()
			if (this.hypothesisText.startsWith(cleanDelta)) {
				this.hypothesisText = this.hypothesisText.slice(cleanDelta.length).trimStart()
			} else if (cleanDelta.length >= this.hypothesisText.length) {
				this.hypothesisText = ''
			}
		}

		this.maybeCloseCandidate()
		return this.drainEligibleCandidates()
	}

	/**
	 * Replace ephemeral hypothesis draft (never persisted or auto-promoted on timeout).
	 */
	setHypothesis(text: string): void {
		const clean = text.trim()
		this.hypothesisText = clean
	}

	/**
	 * Ingest a Kiwy Batch (Slice 2 wire contract) or adapted Slice 1 diar_segment observation.
	 */
	pushDiarBatch(batch: {
		lo: number
		hi: number
		activity: readonly DiarActivity[]
		assignments: readonly DiarAssignment[]
	}): AdmittedMediaBatch[] {
		const lo = Math.max(0, Math.round(batch.lo))
		const hi = Math.max(lo, Math.round(batch.hi))
		if (hi > lo) {
			this.diarCoveredSpans.push([lo, hi])
			this.diarCoveredSpans = normalizeSpans(this.diarCoveredSpans)
			if (this.diarCoveredSpans.length > MAX_RETAINED_COVERAGE) {
				this.diarCoveredSpans.splice(0, this.diarCoveredSpans.length - MAX_RETAINED_COVERAGE)
			}
			this.diarCoveredThroughSample = Math.max(this.diarCoveredThroughSample, hi)
		}

		for (const [run, voice] of batch.assignments) {
			this.diarAssignments.set(run, voice)
		}

		for (const [aLo, aHi, run] of batch.activity) {
			const s0 = Math.max(0, Math.round(aLo))
			const s1 = Math.max(s0, Math.round(aHi))
			if (s1 <= s0) continue
			this.diarActivity.push([s0, s1, run])
			const assigned = this.diarAssignments.get(run) ?? null
			if (assigned) {
				this.latestCleanSpeakerHint = assigned
			}
		}
		if (this.diarActivity.length > MAX_RETAINED_ACTIVITY) {
			this.diarActivity.splice(0, this.diarActivity.length - MAX_RETAINED_ACTIVITY)
		}

		return this.drainEligibleCandidates()
	}

	/**
	 * Slice 1 compatibility shim: convert a legacy Kiwy diar_segment (ms) into sample-indexed evidence.
	 */
	pushLegacyDiarSegment(seg: {
		startMs: number
		endMs: number
		globalSpeaker: string
		overlap: boolean
	}): AdmittedMediaBatch[] {
		const lo = msToSamples(seg.startMs)
		const hi = Math.max(lo, msToSamples(seg.endMs))
		if (hi <= lo) return []
		const run = `legacy:${this.region}:${seg.globalSpeaker}`
		const activity: DiarActivity[] = [[lo, hi, run]]
		if (seg.overlap) {
			// Represent simultaneous speech cleanly with a bounded concurrent run so overlap is marked
			// without blanking out the dominant speaker across 100% of a legacy diar_segment.
			const overlapLen = Math.max(160, Math.min(2560, Math.floor((hi - lo) * 0.15)))
			const overlapHi = Math.min(hi, lo + overlapLen)
			if (overlapHi > lo) {
				activity.push([lo, overlapHi, `legacy:${this.region}:overlap:${lo}`])
			}
		}
		return this.pushDiarBatch({
			lo,
			hi,
			activity,
			assignments: [[run, seg.globalSpeaker]],
		})
	}

	/**
	 * Remap a speaker label inside retained assignments when legacy Kiwy emits speaker_merged.
	 */
	remapVoice(fromVoice: string, intoVoice: string): void {
		for (const [run, voice] of this.diarAssignments) {
			if (voice === fromVoice) {
				this.diarAssignments.set(run, intoVoice)
			}
		}
		if (this.latestCleanSpeakerHint === fromVoice) {
			this.latestCleanSpeakerHint = intoVoice
		}
	}

	/**
	 * Admit a pre-segmented synthetic STT turn (MockSttProvider / unit fixtures)
	 * directly through the same immutable MediaBlock pipeline without waiting 2s.
	 */
	admitSyntheticBlock(input: {
		text: string
		startMs: number
		endMs: number
	}): AdmittedMediaBatch | null {
		const raw = input.text.replace(/\r\n/g, '\n')
		if (!raw.trim()) return null
		const pieces = tokenizeLosslessPieces(raw)
		if (pieces.length === 0) return null
		this.hypothesisText = ''
		const startSample = Math.max(0, msToSamples(input.startMs))
		const endSample = Math.max(startSample, msToSamples(input.endMs))
		const pcm: SampleSpan = [startSample, endSample]
		const voicedSpans =
			endSample <= this.samplesWritten
				? normalizeSpans(
						this.bins
							.filter((b) => b.voiced && b.hi > startSample && b.lo < endSample)
							.map((b): SampleSpan => [Math.max(startSample, b.lo), Math.min(endSample, b.hi)]),
					)
				: []
		const est = estimatePieceSpans(pieces, voicedSpans, pcm)
		const seq = this.nextBlockSeq()
		if (this.getMinNextPiece) {
			this.nextPieceIndex = Math.max(this.nextPieceIndex, this.getMinNextPiece())
		}
		const first = this.nextPieceIndex
		this.nextPieceIndex += pieces.length
		const block: MediaBlock = {
			track: this.track,
			seq,
			region: this.region,
			first,
			pcm,
			pieces,
			est,
		}
		const diarSnapshot = this.diarEnabled ? this.snapshotDiarForWindow(pcm) : null
		const prevTail = this.prevTail
		if (endSample <= this.samplesWritten) {
			this.lastConsumedEndSample = Math.max(this.lastConsumedEndSample, endSample)
		}
		const tailLo = Math.max(startSample, endSample - PREV_TAIL_SAMPLES)
		this.prevTail = {
			span: [tailLo, endSample],
			lastPiece: pieces[pieces.length - 1] ?? '',
			diar: this.diarEnabled ? this.snapshotDiarForWindow([tailLo, endSample]) : null,
			voicedSpans: voicedSpans
				.filter(([, hi]) => hi > tailLo)
				.map(([lo, hi]): SampleSpan => [Math.max(tailLo, lo), hi]),
			aligned: false,
		}
		return {
			block,
			diar: diarSnapshot,
			voicedSpans,
			prevTail,
			residualCaption: this.getResidualCaption(),
		}
	}

	/**
	 * Force-close all remaining stable pieces at region boundary (pause, end, mode switch, STT reconnect).
	 * Never promotes ephemeral hypothesis text into Take 0.
	 */
	closeRegion(): AdmittedMediaBatch[] {
		const out: AdmittedMediaBatch[] = []
		this.hypothesisText = ''

		// Admit any already-closed candidate first, then any residual stable pieces
		if (this.candidate && this.candidate.pieceCount > 0) {
			const batch = this.emitPrefix(this.candidate.pieceCount, this.candidate.bracketEndSample)
			if (batch) out.push(batch)
			this.candidate = null
		}
		if (this.pendingPieces.length > 0) {
			const batch = this.emitPrefix(this.pendingPieces.length, this.samplesWritten)
			if (batch) out.push(batch)
		}

		this.region += 1
		this.regionStartSample = this.samplesWritten
		this.lastConsumedEndSample = this.samplesWritten
		this.bufferedSpeechStartSample = null
		this.prevTail = null
		return out
	}

	/**
	 * Build the single residual live caption snapshot for UI display (zero extra inference delay).
	 */
	getResidualCaption(): TrackCaptionSnapshot | null {
		const confirmed = this.pendingPieces
			.map((p) => p.piece)
			.join('')
			.trim()
		const hypothesis = this.hypothesisText.trim()
		if (!confirmed && !hypothesis) return null

		const text =
			confirmed && hypothesis
				? /[A-Za-z0-9]$/.test(confirmed) && /^[A-Za-z0-9]/.test(hypothesis)
					? `${confirmed} ${hypothesis}`
					: `${confirmed}${hypothesis}`
				: confirmed || hypothesis
		const startSample = Math.max(
			this.lastConsumedEndSample,
			this.bufferedSpeechStartSample ?? this.lastConsumedEndSample,
		)
		const endSample = Math.max(startSample, this.samplesWritten)

		return {
			track: this.track,
			confirmedText: confirmed,
			hypothesisText: hypothesis,
			text,
			speakerHint: this.latestCleanSpeakerHint,
			startMs: samplesToStartMs(startSample),
			endMs: samplesToEndMs(endSample),
		}
	}

	private maybeCloseCandidate(): void {
		if (this.candidate !== null || this.pendingPieces.length === 0) return

		// 1. Sentence-end punctuation closure (find last piece ending in sentence punctuation)
		let lastSentenceIdx = -1
		for (let i = this.pendingPieces.length - 1; i >= 0; i--) {
			if (textEndsWithSentencePunct(this.pendingPieces[i]!.piece)) {
				lastSentenceIdx = i
				break
			}
		}
		if (lastSentenceIdx >= 0) {
			const closeCount = lastSentenceIdx + 1
			const lastEntry = this.pendingPieces[lastSentenceIdx]!
			this.candidate = {
				pieceCount: closeCount,
				bracketEndSample: Math.max(this.lastConsumedEndSample, lastEntry.receivedAtSample),
				armedAtSample: this.samplesWritten,
			}
			return
		}

		// 2. Supported silence pause closure (>= 750ms quiet after voiced speech)
		const quietSamples = Math.max(0, this.samplesWritten - this.lastVoicedSample)
		if (quietSamples >= this.pauseCloseSamples) {
			const endSample = Math.max(
				this.lastConsumedEndSample,
				Math.min(this.samplesWritten, this.lastVoicedSample),
			)
			this.candidate = {
				pieceCount: this.pendingPieces.length,
				bracketEndSample: endSample > this.lastConsumedEndSample ? endSample : this.samplesWritten,
				armedAtSample: this.samplesWritten,
			}
			return
		}

		// 3. Bounded size or 5s unpunctuated stable speech closure
		const speechOrigin = this.bufferedSpeechStartSample ?? this.lastConsumedEndSample
		const bufferedSpan = Math.max(0, this.samplesWritten - speechOrigin)
		if (
			this.pendingPieces.length >= this.maxBlockPieces ||
			bufferedSpan >= this.maxUnpunctSpeechSamples
		) {
			const closeCount = Math.min(this.pendingPieces.length, this.maxBlockPieces)
			const lastEntry = this.pendingPieces[closeCount - 1]!
			this.candidate = {
				pieceCount: closeCount,
				bracketEndSample: Math.max(this.lastConsumedEndSample, lastEntry.receivedAtSample),
				armedAtSample: this.samplesWritten,
			}
		}
	}

	private drainEligibleCandidates(): AdmittedMediaBatch[] {
		const emitted: AdmittedMediaBatch[] = []
		while (this.candidate !== null) {
			const ageSamples = Math.max(0, this.samplesWritten - this.candidate.armedAtSample)
			const diarReady =
				!this.diarEnabled || this.diarCoveredThroughSample >= this.candidate.bracketEndSample
			const ready = ageSamples >= this.readyAgeSamples && diarReady
			const expired = ageSamples >= this.expireAgeSamples
			if (!ready && !expired) break

			const batch = this.emitPrefix(this.candidate.pieceCount, this.candidate.bracketEndSample)
			this.candidate = null
			if (batch) emitted.push(batch)
			this.maybeCloseCandidate()
		}
		return emitted
	}

	private emitPrefix(count: number, bracketEndSample: number): AdmittedMediaBatch | null {
		const take = Math.min(count, this.pendingPieces.length)
		if (take <= 0) return null

		const consumed = this.pendingPieces.splice(0, take)
		const pieces = consumed.map((e) => e.piece)

		const bracketLo = Math.max(this.regionStartSample, this.lastConsumedEndSample)
		const rawBracketHi = Math.max(bracketLo, Math.min(this.samplesWritten, bracketEndSample))
		// Collect voiced bins overlapping [bracketLo, rawBracketHi]
		const voicedSpans = normalizeSpans(
			this.bins
				.filter((b) => b.voiced && b.hi > bracketLo && b.lo < rawBracketHi)
				.map((b): SampleSpan => [Math.max(bracketLo, b.lo), Math.min(rawBracketHi, b.hi)]),
		)

		const pcmLo = voicedSpans.length > 0 ? voicedSpans[0]![0] : bracketLo
		const pcmHi =
			voicedSpans.length > 0
				? Math.max(pcmLo, voicedSpans[voicedSpans.length - 1]![1])
				: Math.max(pcmLo, rawBracketHi)

		const est = estimatePieceSpans(pieces, voicedSpans, [pcmLo, Math.max(pcmLo, pcmHi)])
		const seq = this.nextBlockSeq()
		if (this.getMinNextPiece) {
			this.nextPieceIndex = Math.max(this.nextPieceIndex, this.getMinNextPiece())
		}
		const first = this.nextPieceIndex
		this.nextPieceIndex += pieces.length

		const block: MediaBlock = {
			track: this.track,
			seq,
			region: this.region,
			first,
			pcm: [pcmLo, pcmHi],
			pieces,
			est,
		}

		const diarSnapshot = this.diarEnabled ? this.snapshotDiarForWindow([pcmLo, pcmHi]) : null
		const prevTail = this.prevTail

		// Advance monotonic floor strictly to real bracket end (never backward, never +200ms fabricated)
		this.lastConsumedEndSample = Math.max(this.lastConsumedEndSample, pcmHi)
		if (this.pendingPieces.length === 0) {
			this.bufferedSpeechStartSample = null
		} else {
			this.bufferedSpeechStartSample = this.lastConsumedEndSample
		}

		// Save bounded trailing context (<= 500ms) for next block seam confidence
		const tailLo = Math.max(pcmLo, pcmHi - PREV_TAIL_SAMPLES)
		this.prevTail = {
			span: [tailLo, pcmHi],
			lastPiece: pieces[pieces.length - 1] ?? '',
			diar: this.diarEnabled ? this.snapshotDiarForWindow([tailLo, pcmHi]) : null,
			voicedSpans: voicedSpans
				.filter(([, hi]) => hi > tailLo)
				.map(([lo, hi]): SampleSpan => [Math.max(tailLo, lo), hi]),
			aligned: false,
		}

		// Evict bins & diarization records older than lastConsumedEndSample - 2s
		const evictBefore = Math.max(0, this.lastConsumedEndSample - 2 * TIMELINE_SAMPLE_RATE)
		if (this.bins.length > 16) {
			this.bins = this.bins.filter((b) => b.hi > evictBefore)
		}
		if (this.diarActivity.length > 32) {
			this.diarActivity = this.diarActivity.filter(([, hi]) => hi > evictBefore)
		}
		if (this.diarCoveredSpans.length > 32) {
			this.diarCoveredSpans = this.diarCoveredSpans.filter(([, hi]) => hi > evictBefore)
		}

		return {
			block,
			diar: diarSnapshot,
			voicedSpans,
			prevTail,
			residualCaption: this.getResidualCaption(),
		}
	}

	private snapshotDiarForWindow(window: SampleSpan): DiarSnapshot {
		const [wLo, wHi] = window
		const covered: SampleSpan[] = []
		for (const [lo, hi] of this.diarCoveredSpans) {
			const cLo = Math.max(wLo, lo)
			const cHi = Math.min(wHi, hi)
			if (cHi > cLo) covered.push([cLo, cHi])
		}
		const activity: DiarActivity[] = []
		const referencedRuns = new Set<string>()
		for (const [lo, hi, run] of this.diarActivity) {
			const aLo = Math.max(wLo, lo)
			const aHi = Math.min(wHi, hi)
			if (aHi > aLo) {
				activity.push([aLo, aHi, run])
				referencedRuns.add(run)
			}
		}
		const assignments: DiarAssignment[] = []
		for (const run of referencedRuns) {
			assignments.push([run, this.diarAssignments.get(run) ?? null])
		}
		return { covered, activity, assignments }
	}
}
