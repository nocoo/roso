import type { AudioTrack } from '../shared/types.ts'
import {
	type DiarActivity,
	type DiarAssignment,
	type DiarSnapshot,
	estimatePieceSpans,
	HARD_LENGTH_CAP_SAMPLES,
	HARD_LENGTH_CAP_UNITS,
	intersectSpans,
	LONG_PAUSE_CLOSE_SAMPLES,
	type MediaBlock,
	msToSamples,
	normalizeSpans,
	pieceHasClauseOrSentencePunct,
	pieceLexicalWeight,
	pieceSemanticUnits,
	type SampleSpan,
	SEMANTIC_SENTENCE_DURATION_SAMPLES,
	SEMANTIC_SENTENCE_PAUSE_SAMPLES,
	SEMANTIC_SENTENCE_UNITS,
	SHORT_PAUSE_SNAP_SAMPLES,
	SOFT_LENGTH_CAP_SAMPLES,
	SOFT_LENGTH_CAP_UNITS,
	samplesToEndMs,
	samplesToStartMs,
	scoreCjkSoftBoundary,
	sweepAcousticWindow,
	TIMELINE_SAMPLE_RATE,
	textEndsWithSentencePunct,
	tokenizeLosslessPieces,
	totalSpanDuration,
	UNPUNCT_PAUSE_CLOSE_SAMPLES,
} from './timeline.ts'

export const RMS_BIN_SAMPLES = 320 // 20ms @ 16kHz
export const DEFAULT_READY_AGE_SAMPLES = 2 * TIMELINE_SAMPLE_RATE // 2s
export const DEFAULT_EXPIRE_AGE_SAMPLES = 5 * TIMELINE_SAMPLE_RATE // 5s
export const DEFAULT_MAX_UNPUNCT_SPEECH_SAMPLES = SOFT_LENGTH_CAP_SAMPLES // 24s
export const DEFAULT_PAUSE_CLOSE_SAMPLES = LONG_PAUSE_CLOSE_SAMPLES // 1.8s
export const DEFAULT_MAX_BLOCK_PIECES = 120
export const DEFAULT_MAX_BLOCK_BYTES = 8192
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
	voicedSpans: SampleSpan[] | null
	prevTail: {
		span: SampleSpan
		lastPiece: string
		diar: DiarSnapshot | null
		voicedSpans: SampleSpan[] | null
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

const MAX_RETAINED_BINS = 3000 // 60s of 20ms bins
const MAX_RETAINED_ACTIVITY = 1200
const MAX_RETAINED_COVERAGE = 800
const PREV_TAIL_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 500ms
const EVICT_LOOKBACK_SAMPLES = 6 * TIMELINE_SAMPLE_RATE // 6s retention behind lastConsumedEndSample
const MAX_LAG_ESTIMATE_SAMPLES = Math.round(2.2 * TIMELINE_SAMPLE_RATE) // 2.2s ceiling
const MIN_LAG_CALIBRATE_SILENCE_SAMPLES = Math.round(0.4 * TIMELINE_SAMPLE_RATE) // 400ms
const ATD_NEAR_MATCH_SAMPLES = Math.round(1.2 * TIMELINE_SAMPLE_RATE) // 1.2s
const SPEAKER_CHANGE_MIN_VOICE_SAMPLES = Math.round(0.32 * TIMELINE_SAMPLE_RATE) // 320ms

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
	private pendingLeadingWhitespace = ''
	private hypothesisText = ''
	private regionStartSample: number
	private lastConsumedEndSample: number
	private bufferedSpeechStartSample: number | null = null
	private lastVoicedSample: number
	private candidate: ClosedCandidate | null = null
	private lagEstimateSamples = 0
	private hasLagEstimate = false
	private atdTurnEndSamples: number[] = []

	// Acoustic evidence for the unresolved tail (sample-indexed Kiwy Batch stream)
	private diarObserverEpoch = 0
	private diarExpectedSeq = 1
	private diarLastHi = 0
	private diarCoveredThroughSample = 0
	private diarCoveredSpans: SampleSpan[] = []
	private diarActivity: DiarActivity[] = []
	private diarAssignments = new Map<string, string | null>()
	private readonly diarEpochVoiceMap = new Map<string, string>()
	private readonly diarUsedVoices = new Set<string>()
	private readonly diarPrefixNextSeq = new Map<string, number>()
	private latestCleanSpeakerHint: { run: string; voice: string } | null = null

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
		this.diarLastHi = this.samplesWritten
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

	/**
	 * Advance the diarizer observer epoch on every new connection or reset_ok so reused local
	 * speaker slots and fresh verifier voice numbers never alias prior runs or speaker overrides.
	 */
	advanceDiarObserverEpoch(): void {
		this.diarObserverEpoch += 1
		this.diarExpectedSeq = 1
		this.diarLastHi = this.samplesWritten
		this.latestCleanSpeakerHint = null
	}

	private scopeVoiceToEpoch(rawVoice: string | null): string | null {
		const clean = rawVoice?.trim()
		if (!clean) return null
		const epochKey = `${this.diarObserverEpoch}:${clean}`
		const existing = this.diarEpochVoiceMap.get(epochKey)
		if (existing) return existing

		let allocated = clean
		const numbered = clean.match(/^(.*)-(\d+)$/)
		const prefix = numbered ? numbered[1]! : clean
		const parsedNum = numbered ? Number(numbered[2]) : null

		if (!this.diarUsedVoices.has(clean)) {
			if (parsedNum !== null && Number.isInteger(parsedNum)) {
				this.diarPrefixNextSeq.set(
					prefix,
					Math.max(this.diarPrefixNextSeq.get(prefix) ?? 0, parsedNum),
				)
			} else {
				this.diarPrefixNextSeq.set(prefix, Math.max(this.diarPrefixNextSeq.get(prefix) ?? 0, 1))
			}
		} else {
			let nextNum = Math.max(2, (this.diarPrefixNextSeq.get(prefix) ?? 1) + 1)
			while (this.diarUsedVoices.has(`${prefix}-${nextNum}`)) {
				nextNum += 1
			}
			allocated = `${prefix}-${nextNum}`
			this.diarPrefixNextSeq.set(prefix, nextNum)
		}

		this.diarUsedVoices.add(allocated)
		this.diarEpochVoiceMap.set(epochKey, allocated)
		return allocated
	}

	get diarFrontierSamples(): number {
		return this.diarCoveredThroughSample
	}

	getCurrentSpeakerHint(): string | null {
		return this.latestCleanSpeakerHint?.voice ?? null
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
		this.diarLastHi = Math.max(this.diarLastHi, target)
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

	private splitOversizedPieces(pieces: readonly string[]): string[] {
		const out: string[] = []
		for (const piece of pieces) {
			if (Buffer.byteLength(piece, 'utf8') <= DEFAULT_MAX_BLOCK_BYTES) {
				out.push(piece)
				continue
			}
			let acc = ''
			let accBytes = 0
			for (const ch of piece) {
				const b = Buffer.byteLength(ch, 'utf8')
				if (accBytes > 0 && accBytes + b > DEFAULT_MAX_BLOCK_BYTES) {
					out.push(acc)
					acc = ch
					accBytes = b
				} else {
					acc += ch
					accBytes += b
				}
			}
			if (acc.length > 0) out.push(acc)
		}
		return out
	}

	/**
	 * Append stable committed STT text delta (append-only on Take 0).
	 * Preserves exact RAW whitespace and fuses split mid-word chunks losslessly without inserting spaces.
	 */
	pushStableText(text: string): AdmittedMediaBatch[] {
		const raw = text.replace(/\r\n/g, '\n')
		if (raw.length === 0) return []

		const frozenCount = this.candidate?.pieceCount ?? 0

		// If a pure-whitespace delta arrives when no unfrozen piece can absorb it, hold it to prefix
		// the next non-whitespace delta so we NEVER allocate a standalone whitespace-only block.
		if (!raw.trim()) {
			if (this.pendingPieces.length > frozenCount) {
				const tail = this.pendingPieces[this.pendingPieces.length - 1]!
				const combined = `${tail.piece}${raw}`
				if (Buffer.byteLength(combined, 'utf8') <= DEFAULT_MAX_BLOCK_BYTES) {
					tail.piece = combined
					tail.receivedAtSample = this.samplesWritten
				} else {
					this.pendingLeadingWhitespace = `${this.pendingLeadingWhitespace}${raw}`
				}
			} else {
				this.pendingLeadingWhitespace = `${this.pendingLeadingWhitespace}${raw}`
			}
			return []
		}

		const combinedRaw = this.pendingLeadingWhitespace
			? `${this.pendingLeadingWhitespace}${raw}`
			: raw
		this.pendingLeadingWhitespace = ''

		const nowSample = this.samplesWritten
		if (this.bufferedSpeechStartSample === null) {
			this.bufferedSpeechStartSample = Math.max(this.lastConsumedEndSample, this.regionStartSample)
		}

		// Fuse seamlessly with the last unfrozen pending piece so arbitrary provider chunk boundaries
		// (e.g. "hel" + "lo. next" or "word" + " ") never insert or drop spaces.
		if (this.pendingPieces.length > frozenCount) {
			const tail = this.pendingPieces.pop()!
			const fused = this.splitOversizedPieces(tokenizeLosslessPieces(`${tail.piece}${combinedRaw}`))
			if (fused.length > 0) {
				const preservedTail = fused[0] === tail.piece
				for (let idx = 0; idx < fused.length; idx++) {
					this.pendingPieces.push({
						piece: fused[idx]!,
						receivedAtSample: idx === 0 && preservedTail ? tail.receivedAtSample : nowSample,
					})
				}
			} else {
				this.pendingPieces.push(tail)
			}
		} else {
			const pieces = this.splitOversizedPieces(tokenizeLosslessPieces(combinedRaw))
			for (const piece of pieces) {
				this.pendingPieces.push({ piece, receivedAtSample: nowSample })
			}
		}

		// Calibrate per-track/per-region STT streaming lag ONLY from unambiguous sentence-end + post-speech silence
		if (
			textEndsWithSentencePunct(combinedRaw) &&
			this.lastVoicedSample > this.lastConsumedEndSample &&
			nowSample - this.lastVoicedSample >= MIN_LAG_CALIBRATE_SILENCE_SAMPLES
		) {
			const observedLag = Math.min(
				MAX_LAG_ESTIMATE_SAMPLES,
				Math.max(0, nowSample - this.lastVoicedSample),
			)
			this.lagEstimateSamples = this.hasLagEstimate
				? Math.round(this.lagEstimateSamples * 0.7 + observedLag * 0.3)
				: observedLag
			this.hasLagEstimate = true
		}

		// Trim consumed prefix from live hypothesis when stable text catches up
		if (this.hypothesisText) {
			const cleanDelta = raw.trim()
			if (cleanDelta && this.hypothesisText.startsWith(cleanDelta)) {
				this.hypothesisText = this.hypothesisText.slice(cleanDelta.length).trimStart()
			} else if (cleanDelta && cleanDelta.length >= this.hypothesisText.length) {
				this.hypothesisText = ''
			}
		}

		this.maybeCloseCandidate()
		return this.drainEligibleCandidates()
	}

	/**
	 * Record an acoustic turn-end sample marker from ATD to assist unified sentence closure.
	 */
	pushAtdTurnEnd(sample?: number): AdmittedMediaBatch[] {
		const target =
			sample !== undefined
				? Math.max(this.regionStartSample, Math.min(this.samplesWritten, Math.round(sample)))
				: this.samplesWritten
		this.atdTurnEndSamples.push(target)
		if (this.atdTurnEndSamples.length > 64) {
			this.atdTurnEndSamples.splice(0, this.atdTurnEndSamples.length - 64)
		}
		this.maybeCloseCandidate()
		return this.drainEligibleCandidates()
	}

	/**
	 * Arm an open unsealed tail cleanly when the opposite track is about to publish a turn
	 * and drain ONLY if normal diarization coverage / readiness / expiry checks pass.
	 */
	flushTailForCrossTrackBarrier(): AdmittedMediaBatch[] {
		if (this.pendingPieces.length === 0) return []
		const totalUnits = this.pendingPieces.reduce((s, e) => s + pieceSemanticUnits(e.piece), 0)
		const lastPiece = this.pendingPieces[this.pendingPieces.length - 1]?.piece ?? ''
		const quietSamples = Math.max(0, this.samplesWritten - this.lastVoicedSample)
		const readyToSeal =
			textEndsWithSentencePunct(lastPiece) ||
			totalUnits >= 6 ||
			quietSamples >= Math.round(0.4 * TIMELINE_SAMPLE_RATE)
		if (!readyToSeal) return []
		if (this.candidate === null) {
			const closeCount = this.capCloseCount(this.pendingPieces.length)
			const lastEntry = this.pendingPieces[closeCount - 1]!
			this.candidate = {
				pieceCount: closeCount,
				bracketEndSample: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
				armedAtSample: lastEntry.receivedAtSample,
			}
		}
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
	 * Ingest a sample-indexed Kiwy Batch observation (`lo..hi` half-open samples, epoch-namespaced runs).
	 * Strictly rejects stale/replayed seq, overlapping/regressing ranges, and beyond-sent batches
	 * BEFORE mutating state. Preserves forward gaps honestly and accepts in-order assignment-only
	 * updates (`lo === hi === diarLastHi`).
	 */
	pushDiarBatch(batch: {
		seq?: number
		lo: number
		hi: number
		activity: readonly DiarActivity[]
		assignments: readonly DiarAssignment[]
	}): AdmittedMediaBatch[] {
		if (
			!Number.isFinite(batch.lo) ||
			!Number.isFinite(batch.hi) ||
			batch.lo < 0 ||
			batch.hi < batch.lo
		) {
			return []
		}
		const lo = Math.round(batch.lo)
		const hi = Math.round(batch.hi)

		// Reject out-of-order or replayed sequence numbers before any state mutation
		if (batch.seq !== undefined) {
			if (!Number.isInteger(batch.seq) || batch.seq !== this.diarExpectedSeq) {
				return []
			}
		}
		// Never pre-cover unsent audio beyond actually written PCM samples
		if (hi > this.samplesWritten) {
			return []
		}
		if (hi === lo) {
			// Assignment-only updates are accepted only at the current frontier with empty activity
			if (lo !== this.diarLastHi || batch.activity.length > 0) {
				return []
			}
		} else {
			// Reject replayed or overlapping sample intervals so stale frames never fabricate simultaneous overlap
			if (lo < this.diarLastHi) {
				return []
			}
			for (const [aLo, aHi, run] of batch.activity) {
				if (
					!run ||
					!Number.isFinite(aLo) ||
					!Number.isFinite(aHi) ||
					Math.round(aHi) <= Math.round(aLo) ||
					Math.round(aLo) < lo ||
					Math.round(aHi) > hi
				) {
					return []
				}
			}
		}

		if (batch.seq !== undefined) {
			this.diarExpectedSeq = batch.seq + 1
		}
		if (hi > lo) {
			// Forward gaps (lo > diarLastHi) remain honestly uncovered
			this.diarCoveredSpans.push([lo, hi])
			this.diarCoveredSpans = normalizeSpans(this.diarCoveredSpans)
			if (this.diarCoveredSpans.length > MAX_RETAINED_COVERAGE) {
				this.diarCoveredSpans.splice(0, this.diarCoveredSpans.length - MAX_RETAINED_COVERAGE)
			}
			this.diarCoveredThroughSample = Math.max(this.diarCoveredThroughSample, hi)
			this.diarLastHi = hi
		}

		const ns = (run: string) => `o${this.diarObserverEpoch}:${run}`
		const priorVoiceByRun = new Map<string, string | null>()
		const revokedVoiceByRun = new Map<string, string>()
		for (const [run, voice] of batch.assignments) {
			if (!run) continue
			const namespaced = ns(run)
			const prevVoice = this.diarAssignments.get(namespaced) ?? null
			if (!priorVoiceByRun.has(namespaced)) {
				priorVoiceByRun.set(namespaced, prevVoice)
			}
			const scopedVoice = this.scopeVoiceToEpoch(voice)
			this.diarAssignments.set(namespaced, scopedVoice)
			if (scopedVoice === null && prevVoice !== null) {
				revokedVoiceByRun.set(namespaced, prevVoice)
			}
			if (this.latestCleanSpeakerHint?.run === namespaced) {
				this.latestCleanSpeakerHint = scopedVoice ? { run: namespaced, voice: scopedVoice } : null
			}
		}

		// Sweep activity start/end endpoints chronologically to separate true overlap conflicts
		// from solo intervals, applying each revocation at most once at its conflict boundary.
		const pendingRevoked = new Map(revokedVoiceByRun)
		const events: Array<{ pos: number; delta: 1 | -1; run: string }> = []
		for (const [aLo, aHi, run] of batch.activity) {
			const s0 = Math.round(aLo)
			const s1 = Math.round(aHi)
			const namespaced = ns(run)
			this.diarActivity.push([s0, s1, namespaced])
			events.push({ pos: s0, delta: 1, run: namespaced })
			events.push({ pos: s1, delta: -1, run: namespaced })
		}
		events.sort((a, b) => a.pos - b.pos || a.delta - b.delta || a.run.localeCompare(b.run))

		const activeRuns = new Set<string>()
		let evIdx = 0
		while (evIdx < events.length) {
			const curPos = events[evIdx]!.pos
			while (evIdx < events.length && events[evIdx]!.pos === curPos) {
				const ev = events[evIdx]!
				if (ev.delta === 1) activeRuns.add(ev.run)
				else activeRuns.delete(ev.run)
				evIdx += 1
			}
			const nextPos = evIdx < events.length ? events[evIdx]!.pos : curPos
			if (nextPos <= curPos || activeRuns.size === 0) continue

			if (activeRuns.size >= 2) {
				// Consume a pending revocation ONLY when >=2 active peers actually conflict on the same prior voice
				const peersByPriorVoice = new Map<string, string[]>()
				for (const activeRun of activeRuns) {
					const pv = priorVoiceByRun.has(activeRun)
						? (priorVoiceByRun.get(activeRun) ?? null)
						: (this.diarAssignments.get(activeRun) ?? null)
					if (!pv) continue
					const list = peersByPriorVoice.get(pv)
					if (list) list.push(activeRun)
					else peersByPriorVoice.set(pv, [activeRun])
				}
				for (const [conflictVoice, peers] of peersByPriorVoice) {
					if (peers.length < 2) continue
					for (const activeRun of peers) {
						const revokedVoice = pendingRevoked.get(activeRun)
						if (!revokedVoice || revokedVoice !== conflictVoice) continue
						pendingRevoked.delete(activeRun)
						if (
							this.latestCleanSpeakerHint?.run === activeRun ||
							this.latestCleanSpeakerHint?.voice === revokedVoice
						) {
							this.latestCleanSpeakerHint = null
						}
					}
				}
			} else {
				const [onlyRun] = activeRuns
				if (!onlyRun) continue
				const assigned = this.diarAssignments.get(onlyRun) ?? null
				if (assigned) {
					this.latestCleanSpeakerHint = { run: onlyRun, voice: assigned }
				} else if (this.latestCleanSpeakerHint?.run === onlyRun) {
					this.latestCleanSpeakerHint = null
				}
			}
		}

		// Any revocation without an overlap interval in this batch (e.g. assignment-only lo==hi) applies once
		for (const [revokedRun, revokedVoice] of pendingRevoked) {
			if (
				this.latestCleanSpeakerHint?.run === revokedRun ||
				this.latestCleanSpeakerHint?.voice === revokedVoice
			) {
				this.latestCleanSpeakerHint = null
			}
		}
		if (this.diarActivity.length > MAX_RETAINED_ACTIVITY) {
			this.diarActivity.splice(0, this.diarActivity.length - MAX_RETAINED_ACTIVITY)
		}

		return this.drainEligibleCandidates()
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
		const realVoiced =
			endSample <= this.samplesWritten
				? normalizeSpans(
						this.bins
							.filter((b) => b.voiced && b.hi > startSample && b.lo < endSample)
							.map((b): SampleSpan => [Math.max(startSample, b.lo), Math.min(endSample, b.hi)]),
					)
				: []
		const voicedSpans: SampleSpan[] | null = realVoiced.length > 0 ? realVoiced : null
		const est = estimatePieceSpans(pieces, voicedSpans ?? [], pcm)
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
			voicedSpans:
				voicedSpans === null
					? null
					: voicedSpans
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
		this.pendingLeadingWhitespace = ''

		// Admit any already-closed candidate first, then drain residual stable pieces in bounded chunks
		if (this.candidate && this.candidate.pieceCount > 0) {
			const batch = this.emitPrefix(this.candidate.pieceCount, this.candidate.bracketEndSample, {
				allowUnbracketed: true,
			})
			if (batch) out.push(batch)
			this.candidate = null
		}
		while (this.pendingPieces.length > 0) {
			const take = this.capCloseCount(this.pendingPieces.length)
			const batch = this.emitPrefix(take, this.samplesWritten, { allowUnbracketed: true })
			if (batch) out.push(batch)
		}

		this.region += 1
		this.regionStartSample = this.samplesWritten
		this.lastConsumedEndSample = this.samplesWritten
		this.bufferedSpeechStartSample = null
		this.binSumSq = 0
		this.binCount = 0
		this.binStartSample = this.samplesWritten
		this.latestCleanSpeakerHint = null
		this.prevTail = null
		this.lagEstimateSamples = 0
		this.hasLagEstimate = false
		this.atdTurnEndSamples = []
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
			speakerHint: this.latestCleanSpeakerHint?.voice ?? null,
			startMs: samplesToStartMs(startSample),
			endMs: samplesToEndMs(endSample),
		}
	}

	private capCloseCount(requestedCount: number): number {
		const maxByPieces = Math.min(requestedCount, this.pendingPieces.length, this.maxBlockPieces)
		let bytes = 0
		let count = 0
		for (let i = 0; i < maxByPieces; i++) {
			const pieceBytes = Buffer.byteLength(this.pendingPieces[i]!.piece, 'utf8')
			if (count > 0 && bytes + pieceBytes > DEFAULT_MAX_BLOCK_BYTES) break
			bytes += pieceBytes
			count += 1
		}
		return Math.max(1, count)
	}

	private isWindowCoveredByDiar(lo: number, hi: number): boolean {
		if (hi <= lo) return true
		const needed = hi - lo
		const covered = totalSpanDuration(intersectSpans(this.diarCoveredSpans, [[lo, hi]]))
		return covered >= needed
	}

	private computeLagAdjustedEndSample(receivedAtSample: number): number {
		const floor = Math.max(this.regionStartSample, this.lastConsumedEndSample)
		let candidate = Math.min(this.samplesWritten, receivedAtSample)
		if (this.hasLagEstimate && this.lagEstimateSamples > 0) {
			candidate = Math.max(floor, candidate - this.lagEstimateSamples)
		}
		if (this.lastVoicedSample > floor && candidate > this.lastVoicedSample) {
			candidate = this.lastVoicedSample
		}
		return Math.max(floor, candidate)
	}

	private hasAtdNear(sample: number): boolean {
		for (let i = this.atdTurnEndSamples.length - 1; i >= 0; i--) {
			if (Math.abs(this.atdTurnEndSamples[i]! - sample) <= ATD_NEAR_MATCH_SAMPLES) {
				return true
			}
		}
		return false
	}

	private hasBufferedSpeakerTransition(): boolean {
		if (!this.diarEnabled || this.diarActivity.length < 2) return false
		const winLo = Math.max(
			this.regionStartSample,
			this.lastConsumedEndSample,
			this.bufferedSpeechStartSample ?? this.lastConsumedEndSample,
		)
		const winHi = this.samplesWritten
		if (winHi <= winLo) return false
		const snap = this.snapshotDiarForWindow([winLo, winHi])
		const sweep = sweepAcousticWindow([winLo, winHi], snap, null)
		let strongVoices = 0
		for (const dur of sweep.soleVoiceSamples.values()) {
			if (dur >= SPEAKER_CHANGE_MIN_VOICE_SAMPLES) strongVoices += 1
		}
		return strongVoices >= 2
	}

	private hasQuietGapBetween(loSample: number, hiSample: number, minQuietSamples: number): boolean {
		if (hiSample <= loSample || this.bins.length === 0) return false
		let quietRun = 0
		for (const b of this.bins) {
			if (b.hi <= loSample) continue
			if (b.lo >= hiSample) break
			if (!b.voiced) {
				const lo = Math.max(loSample, b.lo)
				const hi = Math.min(hiSample, b.hi)
				if (hi > lo) {
					quietRun += hi - lo
					if (quietRun >= minQuietSamples) return true
				}
			} else {
				quietRun = 0
			}
		}
		return false
	}

	private findNaturalCutCount(maxBounded: number, minScore: number): number | null {
		if (maxBounded <= 1) return null
		const pieces = this.pendingPieces.slice(0, maxBounded).map((e) => e.piece)
		const minCut = Math.max(1, Math.floor(maxBounded * 0.35))
		const lag = this.hasLagEstimate ? this.lagEstimateSamples : 0
		let bestCount: number | null = null
		let bestScore = minScore

		for (let cut = maxBounded; cut >= minCut; cut--) {
			const prevEntry = this.pendingPieces[cut - 1]!
			const nextEntry = cut < maxBounded ? this.pendingPieces[cut] : null
			let lexicalScore = 0

			if (textEndsWithSentencePunct(prevEntry.piece)) lexicalScore += 10
			else if (pieceHasClauseOrSentencePunct(prevEntry.piece)) lexicalScore += 6

			if (this.hasAtdNear(prevEntry.receivedAtSample)) lexicalScore += 5

			if (nextEntry && nextEntry.receivedAtSample > prevEntry.receivedAtSample) {
				const winLo = Math.max(0, prevEntry.receivedAtSample - lag - 640)
				const winHi = Math.min(this.samplesWritten, nextEntry.receivedAtSample - lag + 640)
				if (this.hasQuietGapBetween(winLo, winHi, SHORT_PAUSE_SNAP_SAMPLES)) {
					lexicalScore += 6
				}
			}

			const cjkScore = scoreCjkSoftBoundary(pieces, cut)
			if (cjkScore >= 2) lexicalScore += 3
			else if (cjkScore === 1) lexicalScore += 1

			if (lexicalScore < minScore) continue
			const totalScore = lexicalScore + (cut / maxBounded) * 0.8
			if (totalScore > bestScore) {
				bestScore = totalScore
				bestCount = cut
			}
		}

		return bestCount
	}

	private maybeCloseCandidate(): void {
		if (this.candidate !== null || this.pendingPieces.length === 0) return

		const maxBounded = this.capCloseCount(this.pendingPieces.length)
		const speechOrigin = Math.max(
			this.regionStartSample,
			this.lastConsumedEndSample,
			this.bufferedSpeechStartSample ?? this.lastConsumedEndSample,
		)
		const quietSamples = Math.max(0, this.samplesWritten - this.lastVoicedSample)

		let totalUnits = 0
		let lastSentenceIdx = -1
		let unitsThroughLastSentence = 0
		let lastClauseIdx = -1
		for (let i = 0; i < maxBounded; i++) {
			const piece = this.pendingPieces[i]!.piece
			totalUnits += pieceSemanticUnits(piece)
			if (textEndsWithSentencePunct(piece)) {
				lastSentenceIdx = i
				unitsThroughLastSentence = totalUnits
			} else if (pieceHasClauseOrSentencePunct(piece)) {
				lastClauseIdx = i
			}
		}

		// 1. Unified semantic sentence closure:
		// Close at sentence end ONLY when supported by pause (>=700ms), semantic length (>=18 units / >=10s),
		// ATD turn_end signal, speaker transition in buffer, or bounded piece/byte cap.
		if (lastSentenceIdx >= 0) {
			const lastEntry = this.pendingPieces[lastSentenceIdx]!
			const trailingAfterSentence = maxBounded - 1 - lastSentenceIdx
			const quietAfterSentence =
				trailingAfterSentence === 0 && quietSamples >= SEMANTIC_SENTENCE_PAUSE_SAMPLES
			const durThroughSentence = Math.max(0, lastEntry.receivedAtSample - speechOrigin)
			const atdSupported = this.hasAtdNear(lastEntry.receivedAtSample)
			const capPressure =
				this.pendingPieces.length >= this.maxBlockPieces ||
				this.pendingPieces.reduce((s, e) => s + Buffer.byteLength(e.piece, 'utf8'), 0) >=
					DEFAULT_MAX_BLOCK_BYTES
			const speakerChanged = this.hasBufferedSpeakerTransition()

			if (
				quietAfterSentence ||
				unitsThroughLastSentence >= SEMANTIC_SENTENCE_UNITS ||
				durThroughSentence >= SEMANTIC_SENTENCE_DURATION_SAMPLES ||
				atdSupported ||
				speakerChanged ||
				capPressure
			) {
				this.candidate = {
					pieceCount: lastSentenceIdx + 1,
					bracketEndSample: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
					armedAtSample: lastEntry.receivedAtSample,
				}
				return
			}
		}

		// 1b. Unpunctuated semantic closure (e.g., streaming Chinese without punctuation):
		// Once buffered text reaches sentence scale (>= 18 units / >= 10s), close cleanly on a >=450ms pause or ATD turn_end.
		const bufferedSpan = Math.max(0, this.samplesWritten - speechOrigin)
		if (
			lastSentenceIdx < 0 &&
			(totalUnits >= SEMANTIC_SENTENCE_UNITS || bufferedSpan >= SEMANTIC_SENTENCE_DURATION_SAMPLES)
		) {
			const lastEntry = this.pendingPieces[maxBounded - 1]!
			if (quietSamples >= UNPUNCT_PAUSE_CLOSE_SAMPLES) {
				const endSample = Math.max(
					this.lastConsumedEndSample,
					Math.min(this.samplesWritten, this.lastVoicedSample),
				)
				this.candidate = {
					pieceCount: maxBounded,
					bracketEndSample:
						endSample > this.lastConsumedEndSample
							? endSample
							: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
					armedAtSample: lastEntry.receivedAtSample,
				}
				return
			}
			if (this.hasAtdNear(lastEntry.receivedAtSample)) {
				this.candidate = {
					pieceCount: maxBounded,
					bracketEndSample: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
					armedAtSample: lastEntry.receivedAtSample,
				}
				return
			}
		}

		// 2. Speaker change detected in diarization buffer even before punctuation arrives
		if (this.hasBufferedSpeakerTransition() && totalUnits >= 4) {
			const closeCount = lastClauseIdx >= 0 ? lastClauseIdx + 1 : maxBounded
			const lastEntry = this.pendingPieces[closeCount - 1]!
			this.candidate = {
				pieceCount: closeCount,
				bracketEndSample: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
				armedAtSample: lastEntry.receivedAtSample,
			}
			return
		}

		// 3. Supported long acoustic silence pause closure (>= 1.8s quiet after voiced speech)
		if (quietSamples >= this.pauseCloseSamples) {
			const closeCount = maxBounded
			const lastEntry = this.pendingPieces[closeCount - 1]!
			const endSample = Math.max(
				this.lastConsumedEndSample,
				Math.min(this.samplesWritten, this.lastVoicedSample),
			)
			this.candidate = {
				pieceCount: closeCount,
				bracketEndSample: endSample > this.lastConsumedEndSample ? endSample : this.samplesWritten,
				armedAtSample: lastEntry.receivedAtSample,
			}
			return
		}

		// 4. Soft & hard readability / buffer caps (24s or 55 units at nearest natural boundary; 32s or 75 units or maxBlockPieces hard)
		const totalPendingBytes = this.pendingPieces.reduce(
			(sum, entry) => sum + Buffer.byteLength(entry.piece, 'utf8'),
			0,
		)
		const hitSoftCap =
			totalUnits >= SOFT_LENGTH_CAP_UNITS || bufferedSpan >= this.maxUnpunctSpeechSamples
		const hitHardCap =
			this.pendingPieces.length >= this.maxBlockPieces ||
			totalPendingBytes >= DEFAULT_MAX_BLOCK_BYTES ||
			totalUnits >= HARD_LENGTH_CAP_UNITS ||
			bufferedSpan >= HARD_LENGTH_CAP_SAMPLES

		if (hitSoftCap) {
			const softCut =
				lastClauseIdx >= 0 ? lastClauseIdx + 1 : this.findNaturalCutCount(maxBounded, 3)
			if (softCut !== null) {
				const lastEntry = this.pendingPieces[softCut - 1]!
				this.candidate = {
					pieceCount: softCut,
					bracketEndSample: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
					armedAtSample: lastEntry.receivedAtSample,
				}
				return
			}
		}

		if (hitHardCap) {
			const closeCount = this.findNaturalCutCount(maxBounded, 1) ?? maxBounded
			const lastEntry = this.pendingPieces[closeCount - 1]!
			this.candidate = {
				pieceCount: closeCount,
				bracketEndSample: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
				armedAtSample: lastEntry.receivedAtSample,
			}
		}
	}

	private drainEligibleCandidates(): AdmittedMediaBatch[] {
		const emitted: AdmittedMediaBatch[] = []
		while (this.candidate !== null) {
			const ageSamples = Math.max(0, this.samplesWritten - this.candidate.armedAtSample)
			const bracketLo = Math.max(this.regionStartSample, this.lastConsumedEndSample)
			const coverLo = Math.max(bracketLo, this.bufferedSpeechStartSample ?? bracketLo)
			const diarReady =
				!this.diarEnabled || this.isWindowCoveredByDiar(coverLo, this.candidate.bracketEndSample)
			const ready = ageSamples >= this.readyAgeSamples && diarReady
			const expired = ageSamples >= this.expireAgeSamples
			if (!ready && !expired) break
			if (this.samplesWritten <= bracketLo) break

			const batch = this.emitPrefix(this.candidate.pieceCount, this.candidate.bracketEndSample)
			this.candidate = null
			if (batch) emitted.push(batch)
			this.maybeCloseCandidate()
		}
		return emitted
	}

	private emitPrefix(
		count: number,
		bracketEndSample: number,
		options?: { allowUnbracketed?: boolean },
	): AdmittedMediaBatch | null {
		const take = Math.min(count, this.pendingPieces.length)
		if (take <= 0) return null

		const previewPieces = this.pendingPieces.slice(0, take).map((e) => e.piece)
		// Never allocate seq/firstPiece for whitespace-only slices
		if (!previewPieces.some((p) => p.trim().length > 0)) {
			this.pendingPieces.splice(0, take)
			if (this.pendingPieces.length === 0) {
				this.bufferedSpeechStartSample = null
			}
			return null
		}

		const bracketLo = Math.max(this.regionStartSample, this.lastConsumedEndSample)
		let rawBracketHi = Math.max(bracketLo, Math.min(this.samplesWritten, bracketEndSample))
		// During live streaming (outside region close), wait for at least 1 audio sample instead of emitting [S, S)
		if (
			!options?.allowUnbracketed &&
			rawBracketHi <= bracketLo &&
			this.samplesWritten <= bracketLo
		) {
			return null
		}

		const consumed = this.pendingPieces.splice(0, take)
		const pieces = consumed.map((e) => e.piece)

		if (rawBracketHi <= bracketLo && this.samplesWritten > bracketLo) {
			rawBracketHi = this.samplesWritten
		}

		// Group same-receipt trailing pieces by original receipt sample (BEFORE lag adjustment)
		// and proportionally partition the lag-adjusted voiced span so residual pieces stay inside real speech.
		const maxConsumedReceiptSample = consumed.reduce(
			(max, entry) => Math.max(max, entry.receivedAtSample),
			bracketLo,
		)
		const sameReceiptResidual = this.pendingPieces.filter(
			(entry) => entry.receivedAtSample <= maxConsumedReceiptSample,
		)
		if (sameReceiptResidual.length > 0 && rawBracketHi > bracketLo) {
			const consumedWeight = pieces.reduce((acc, p) => acc + pieceLexicalWeight(p), 0)
			const residualWeight = sameReceiptResidual.reduce(
				(acc, e) => acc + pieceLexicalWeight(e.piece),
				0,
			)
			const totalWeight = consumedWeight + residualWeight
			if (totalWeight > 0) {
				const fullVoiced = normalizeSpans(
					this.bins
						.filter((b) => b.voiced && b.hi > bracketLo && b.lo < rawBracketHi)
						.map((b): SampleSpan => [Math.max(bracketLo, b.lo), Math.min(rawBracketHi, b.hi)]),
				)
				const totalVoicedDur = totalSpanDuration(fullVoiced)
				if (totalVoicedDur >= 2) {
					const targetVoiced = Math.max(
						1,
						Math.min(
							totalVoicedDur - 1,
							Math.round(totalVoicedDur * (consumedWeight / totalWeight)),
						),
					)
					let acc = 0
					for (const [vLo, vHi] of fullVoiced) {
						const len = vHi - vLo
						if (acc + len >= targetVoiced) {
							rawBracketHi = vLo + (targetVoiced - acc)
							break
						}
						acc += len
					}
				} else {
					const share = Math.max(
						1,
						Math.min(
							rawBracketHi - bracketLo - 1,
							Math.round((rawBracketHi - bracketLo) * (consumedWeight / totalWeight)),
						),
					)
					rawBracketHi = bracketLo + share
				}
			}
		}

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

		// Evict bins & diarization records older than lastConsumedEndSample - 6s (keeps lag/lookback window intact)
		const evictBefore = Math.max(0, this.lastConsumedEndSample - EVICT_LOOKBACK_SAMPLES)
		if (this.bins.length > 16) {
			this.bins = this.bins.filter((b) => b.hi > evictBefore)
		}
		if (this.diarActivity.length > 32) {
			this.diarActivity = this.diarActivity.filter(([, hi]) => hi > evictBefore)
		}
		if (this.diarCoveredSpans.length > 32) {
			this.diarCoveredSpans = this.diarCoveredSpans.filter(([, hi]) => hi > evictBefore)
		}
		if (this.atdTurnEndSamples.length > 8) {
			this.atdTurnEndSamples = this.atdTurnEndSamples.filter((s) => s > evictBefore)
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
		return {
			covered,
			activity,
			assignments,
		}
	}
}
