import type { AudioDestinationPolicy, AudioTrack, RecordingMode } from '../../../shared/types.ts'
import { computeRawPcmEnergy, isAcousticSilenceFromBins } from '../../compute/acousticSilence.ts'
import {
	type PlannedBlockCommit,
	ROOM_MIC_UNKNOWN_SPEAKER,
	type SeamTokenEvidence,
} from '../../compute/batchWindowPlanner.ts'
import {
	type DiarActivity,
	type DiarAssignment,
	type DiarSnapshot,
	estimatePieceSpans,
	HARD_LENGTH_CAP_SAMPLES,
	HARD_LENGTH_CAP_UNITS,
	intersectSpans,
	LONG_PAUSE_CLOSE_SAMPLES,
	msToSamples,
	normalizeSpans,
	pieceHasClauseOrSentencePunct,
	pieceLexicalWeight,
	pieceSemanticUnits,
	proposeBlockCuts,
	type SampleSpan,
	SEMANTIC_SENTENCE_DURATION_SAMPLES,
	SEMANTIC_SENTENCE_PAUSE_SAMPLES,
	SEMANTIC_SENTENCE_UNITS,
	SHORT_PAUSE_SNAP_SAMPLES,
	SOFT_LENGTH_CAP_SAMPLES,
	SOFT_LENGTH_CAP_UNITS,
	scoreCjkSoftBoundary,
	sweepAcousticWindow,
	TIMELINE_SAMPLE_RATE,
	textEndsWithSentencePunct,
	tokenizeLosslessPieces,
	totalSpanDuration,
	UNPUNCT_PAUSE_CLOSE_SAMPLES,
} from '../../timeline.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'
import type {
	RealtimeProposalFence,
	RealtimeWindowProposal,
	TimelineStore,
} from '../pipeline/timelineStore.ts'
import { isTrackEnabledInMode } from './audioIngestFsm.ts'
import { TrackDiarizationTracker } from './diarizerFsm.ts'

export const RMS_BIN_SAMPLES = 320 // 20ms @ 16kHz
export const DEFAULT_READY_AGE_SAMPLES = 2 * TIMELINE_SAMPLE_RATE // 2s
export const DEFAULT_EXPIRE_AGE_SAMPLES = 5 * TIMELINE_SAMPLE_RATE // 5s
export const DEFAULT_MAX_BLOCK_PIECES = 120
export const DEFAULT_MAX_BLOCK_BYTES = 8192

const REALTIME_DIAR_SWITCH_MIN_BUF_SAMPLES = 2 * TIMELINE_SAMPLE_RATE // 2s
const REALTIME_PUNCT_MIN_BUF_SAMPLES = 6 * TIMELINE_SAMPLE_RATE // 6s
const REALTIME_PUNCT_FAST_MIN_BUF_SAMPLES = 3 * TIMELINE_SAMPLE_RATE // 3s
const REALTIME_PUNCT_MIN_CHARS = 24
const REALTIME_BREATH_PAUSE_MIN_BUF_SAMPLES = 7 * TIMELINE_SAMPLE_RATE // 7s
const REALTIME_BREATH_PAUSE_SAMPLES = Math.round(0.45 * TIMELINE_SAMPLE_RATE) // 450ms
const REALTIME_MAX_CHUNK_SAMPLES = 13 * TIMELINE_SAMPLE_RATE // 13s
const REALTIME_ENERGY_VALLEY_LOOKBACK_SAMPLES = 2 * TIMELINE_SAMPLE_RATE // 2s

const OUTAGE_TRIGGER_SAMPLES = 22 * TIMELINE_SAMPLE_RATE // 22s (D1)
const OUTAGE_MAX_CHUNK_SAMPLES = 35 * TIMELINE_SAMPLE_RATE // 35s (D1)
const OUTAGE_MIN_GAP_SAMPLES = 1 * TIMELINE_SAMPLE_RATE // 1.0s (D1)
const LOCAL_PAUSE_MIN_BUF_SAMPLES = 8 * TIMELINE_SAMPLE_RATE // 8s
const LOCAL_PAUSE_SAMPLES = Math.round(0.8 * TIMELINE_SAMPLE_RATE) // 800ms
const DUAL_MIC_ATTACK_RMS = 0.014
const DUAL_MIC_HOLD_RMS = 0.009
const DUAL_MIC_PEAK_FLOOR = 0.045
const DUAL_MIC_RELEASE_SILENCE_SAMPLES = Math.round(0.85 * TIMELINE_SAMPLE_RATE)
const DUAL_MIC_PREROLL_SAMPLES = Math.round(0.35 * TIMELINE_SAMPLE_RATE)

const MAX_RETAINED_BINS = 3200
const MAX_LAG_ESTIMATE_SAMPLES = Math.round(2.2 * TIMELINE_SAMPLE_RATE)
const MIN_LAG_CALIBRATE_SILENCE_SAMPLES = Math.round(0.4 * TIMELINE_SAMPLE_RATE)
const SPEAKER_CHANGE_MIN_VOICE_SAMPLES = Math.round(0.32 * TIMELINE_SAMPLE_RATE)
const PREV_TAIL_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE)
const EVICT_LOOKBACK_SAMPLES = 20 * TIMELINE_SAMPLE_RATE
const SENTENCE_PUNCT_ANY_RE = /[。！？.!?]/

function normalizeDisplayMatch(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g, '')
}

export type TrackAdmissionPhase = 'quiet' | 'streaming_take0' | 'outage_gap' | 'sealing' | 'sealed'

interface AcousticBin {
	lo: number
	hi: number
	rms: number
	peak: number
	voiced: boolean
}

interface PendingPieceEntry {
	piece: string
	receivedAtSample: number
}

interface ArmedCandidate {
	pieceCount: number
	bracketEndSample: number
	armedAtSample: number
}

export interface AdmittedProposalSpec {
	readonly loSample: number
	readonly hiSample: number
	readonly nextWatermark: number
	readonly outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
	readonly calibrationStatus: 'pending' | 'done' | 'not_applicable'
	readonly owner: 'realtime_take0' | 'local_kiwy'
	readonly plans: readonly PlannedBlockCommit[]
	readonly diarSnapshot: DiarSnapshot | null
	readonly committedSuffix: readonly SeamTokenEvidence[]
	readonly committedDisplayText: string
	readonly admittedCutSample?: number
	readonly forcedCut: boolean
	readonly isDrain: boolean
}

export interface TrackAdmissionEngineOptions {
	readonly track: AudioTrack
	readonly initialSample?: number
	readonly initialRegion?: number
	readonly diarEnabled?: boolean
	readonly diarTracker?: TrackDiarizationTracker
	readonly hasBatchCalibrator?: boolean
	readonly destinationPolicy?: AudioDestinationPolicy
	readonly mode?: RecordingMode
	readonly readyAgeSamples?: number
	readonly expireAgeSamples?: number
	readonly maxBlockPieces?: number
	readonly pauseCloseSamples?: number
	readonly maxUnpunctSpeechSamples?: number
}

/**
 * Pure zero-I/O per-track admission FSM engine replacing legacy trackCapture.ts + Workflow A.
 * Enforces D1 (>22s outage gap -> <=35s chunked unresolved, zero mid-meeting cloud backfill)
 * and D3 (unified Take 0 with/without Batch calibrator + diarCoveredSpans interval-set).
 */
export class TrackAdmissionEngine {
	readonly track: AudioTrack
	phase: TrackAdmissionPhase = 'quiet'
	region: number
	writtenThrough: number
	settledThrough: number
	mode: RecordingMode
	destinationPolicy: AudioDestinationPolicy
	hasBatchCalibrator: boolean
	readonly diar: TrackDiarizationTracker

	private readonly readyAgeSamples: number
	private readonly expireAgeSamples: number
	private readonly maxBlockPieces: number
	private readonly pauseCloseSamples: number
	private readonly maxUnpunctSpeechSamples: number

	private bins: AcousticBin[] = []
	private binStartSample: number
	private binAccSamples: Int16Array = new Int16Array(RMS_BIN_SAMPLES)
	private binCount = 0
	private ambientFloorRms: number | undefined
	private mutedSpans: SampleSpan[] = []

	private pendingPieces: PendingPieceEntry[] = []
	private pendingLeadingWhitespace = ''
	private candidate: ArmedCandidate | null = null
	private bufferedSpeechStartSample: number | null = null
	private lastVoicedSample: number
	private lagEstimateSamples = 0
	private hasLagEstimate = false
	private pendingDiarSwitchSample: number | null = null
	private explicitOutageSignaled = false

	// Dual-mic burst gate for local_only / silence advancement
	private micBurstActive = false
	private micBurstStartSample: number | null = null
	private micBurstSilenceStartSample: number | null = null
	private micBurstReadyEndSample: number | null = null

	private prevTail: {
		span: SampleSpan
		lastPiece: string
		diar: DiarSnapshot | null
		voicedSpans: SampleSpan[] | null
		aligned: boolean
	} | null = null

	committedSuffix: SeamTokenEvidence[] = []

	constructor(options: TrackAdmissionEngineOptions) {
		this.track = options.track
		const start = Math.max(0, Math.round(options.initialSample ?? 0))
		this.region = Math.max(0, Math.round(options.initialRegion ?? 0))
		this.writtenThrough = start
		this.settledThrough = start
		this.binStartSample = start
		this.lastVoicedSample = start
		this.mode = options.mode ?? 'dual'
		this.destinationPolicy = options.destinationPolicy ?? 'cloud_allowed'
		this.hasBatchCalibrator = Boolean(options.hasBatchCalibrator)
		this.readyAgeSamples = options.readyAgeSamples ?? DEFAULT_READY_AGE_SAMPLES
		this.expireAgeSamples = options.expireAgeSamples ?? DEFAULT_EXPIRE_AGE_SAMPLES
		this.maxBlockPieces = options.maxBlockPieces ?? DEFAULT_MAX_BLOCK_PIECES
		this.pauseCloseSamples = options.pauseCloseSamples ?? LONG_PAUSE_CLOSE_SAMPLES
		this.maxUnpunctSpeechSamples = options.maxUnpunctSpeechSamples ?? SOFT_LENGTH_CAP_SAMPLES
		this.diar =
			options.diarTracker ??
			new TrackDiarizationTracker({
				initialSample: start,
				diarEnabled: options.diarEnabled,
			})
	}

	get openSpeechStartSample(): number | null {
		if (this.pendingPieces.length === 0) return null
		return Math.max(this.settledThrough, this.bufferedSpeechStartSample ?? this.settledThrough)
	}

	setDestinationPolicy(policy: AudioDestinationPolicy): void {
		this.destinationPolicy = policy
	}

	setDiarizationEnabled(enabled: boolean): AdmittedProposalSpec[] {
		this.diar.setEnabled(enabled)
		if (!enabled && this.pendingPieces.length > 0) {
			return this.evaluate()
		}
		return []
	}

	advanceDiarObserverEpoch(): void {
		this.diar.advanceObserverEpoch(this.writtenThrough)
		this.pendingDiarSwitchSample = null
	}

	syncCursor(sample: number): void {
		const s = Math.max(this.writtenThrough, Math.round(sample))
		if (s === this.writtenThrough) return
		this.writtenThrough = s
		this.diar.syncCursor(s)
		if (this.pendingPieces.length === 0) {
			this.settledThrough = Math.max(this.settledThrough, s)
			this.lastVoicedSample = Math.max(this.lastVoicedSample, s)
			if (this.binCount === 0) this.binStartSample = s
		}
	}

	onWatermarkAdvanced(settledSample: number, suffix?: readonly SeamTokenEvidence[]): void {
		const next = Math.max(this.settledThrough, Math.round(settledSample))
		this.settledThrough = next
		if (suffix && suffix.length > 0) {
			this.committedSuffix = [...suffix]
		}
		if (this.pendingDiarSwitchSample !== null && this.pendingDiarSwitchSample <= next) {
			this.pendingDiarSwitchSample = null
		}
		if (this.micBurstReadyEndSample !== null && this.micBurstReadyEndSample <= next) {
			this.micBurstReadyEndSample = null
		}
		this.evictOldHistory()
	}

	pushPcm(
		pcm16: Int16Array,
		options?: { muted?: boolean; nextWrittenThrough?: number },
	): AdmittedProposalSpec[] {
		if (pcm16.length === 0 || this.phase === 'sealed') return []
		const muted = Boolean(options?.muted)
		const startSample =
			options?.nextWrittenThrough !== undefined
				? Math.max(this.writtenThrough, Math.round(options.nextWrittenThrough) - pcm16.length)
				: this.writtenThrough
		const hiSample = startSample + pcm16.length

		if (muted) {
			this.flushPartialBin()
			const lastMuted = this.mutedSpans[this.mutedSpans.length - 1]
			if (lastMuted && lastMuted[1] === startSample) {
				this.mutedSpans[this.mutedSpans.length - 1] = [lastMuted[0], hiSample]
			} else {
				this.mutedSpans.push([startSample, hiSample])
			}
			this.bins.push({ lo: startSample, hi: hiSample, rms: 0, peak: 0, voiced: false })
			this.writtenThrough = hiSample
			this.binStartSample = hiSample
			if (this.micBurstActive) {
				this.micBurstActive = false
				this.micBurstReadyEndSample = startSample > this.settledThrough ? startSample : null
				this.micBurstSilenceStartSample = null
			}
			return this.evaluate()
		}

		if (this.binCount === 0) {
			this.binStartSample = startSample
		}

		for (let i = 0; i < pcm16.length; i++) {
			this.binAccSamples[this.binCount] = pcm16[i] ?? 0
			this.binCount += 1
			if (this.binCount >= RMS_BIN_SAMPLES) {
				this.commitCurrentBin()
			}
		}

		if (this.bins.length > MAX_RETAINED_BINS) {
			this.bins.splice(0, this.bins.length - MAX_RETAINED_BINS)
		}

		this.writtenThrough = Math.max(this.writtenThrough, hiSample)
		this.diar.syncCursor(0)
		return this.evaluate()
	}

	private flushPartialBin(): void {
		if (this.binCount <= 0) return
		const slice = this.binAccSamples.subarray(0, this.binCount)
		this.appendComputedBin(this.binStartSample, this.binStartSample + this.binCount, slice)
		this.binStartSample += this.binCount
		this.binCount = 0
	}

	private commitCurrentBin(): void {
		const binLo = this.binStartSample
		const binHi = binLo + RMS_BIN_SAMPLES
		this.appendComputedBin(binLo, binHi, this.binAccSamples)
		this.binCount = 0
		this.binStartSample = binHi
	}

	private appendComputedBin(binLo: number, binHi: number, samples: Int16Array): void {
		const { rms, peak } = computeRawPcmEnergy(samples)
		if (rms > 0 && rms <= 0.014) {
			this.ambientFloorRms =
				this.ambientFloorRms === undefined ? rms : this.ambientFloorRms * 0.92 + rms * 0.08
		}
		const speechFloor = Math.max(DUAL_MIC_HOLD_RMS, (this.ambientFloorRms ?? 0) * 2.2)
		const voiced = rms >= speechFloor || peak >= DUAL_MIC_PEAK_FLOOR
		this.bins.push({ lo: binLo, hi: binHi, rms, peak, voiced })
		if (voiced) {
			this.lastVoicedSample = Math.max(this.lastVoicedSample, binHi)
			if (this.bufferedSpeechStartSample === null && this.pendingPieces.length > 0) {
				this.bufferedSpeechStartSample = binLo
			}
		}

		if (this.track === 'mic' && this.mode === 'dual') {
			const isAttack = rms >= DUAL_MIC_ATTACK_RMS || peak >= DUAL_MIC_PEAK_FLOOR
			const isHold = rms >= DUAL_MIC_HOLD_RMS || peak >= DUAL_MIC_PEAK_FLOOR * 0.7
			if (!this.micBurstActive) {
				if (isAttack) {
					this.micBurstActive = true
					this.micBurstStartSample = Math.max(this.settledThrough, binLo - DUAL_MIC_PREROLL_SAMPLES)
					this.micBurstSilenceStartSample = null
					this.micBurstReadyEndSample = null
				}
			} else if (isHold) {
				this.micBurstSilenceStartSample = null
			} else {
				if (this.micBurstSilenceStartSample === null) {
					this.micBurstSilenceStartSample = binLo
				}
				if (binHi - this.micBurstSilenceStartSample >= DUAL_MIC_RELEASE_SILENCE_SAMPLES) {
					this.micBurstActive = false
					this.micBurstReadyEndSample = binHi
					this.micBurstSilenceStartSample = null
				}
			}
		}
	}

	onSttOutage(): AdmittedProposalSpec[] {
		if (this.phase === 'sealed' || this.destinationPolicy === 'local_only') return []
		this.explicitOutageSignaled = true
		if (this.pendingPieces.length === 0) {
			this.phase = 'outage_gap'
		}
		return this.evaluate()
	}

	onDiarBatch(batch: {
		seq?: number
		lo: number
		hi: number
		activity: readonly DiarActivity[]
		assignments: readonly DiarAssignment[]
	}): { accepted: boolean; proposals: AdmittedProposalSpec[] } {
		const res = this.diar.pushBatch(batch, this.writtenThrough)
		if (!res.accepted) return { accepted: false, proposals: [] }
		if (res.speakerSwitch) {
			this.pendingDiarSwitchSample = res.speakerSwitch.switchSample
		}
		return { accepted: true, proposals: this.evaluate() }
	}

	onDiarSpeakerSwitch(switchSample: number): AdmittedProposalSpec[] {
		this.pendingDiarSwitchSample = switchSample
		return this.evaluate()
	}

	admitPreSegmentedFinal(input: {
		text: string
		startMs: number
		endMs: number
		speakerLabel?: string
	}): AdmittedProposalSpec | null {
		const raw = input.text.replace(/\r\n/g, '\n')
		if (!raw.trim()) return null
		const pieces = tokenizeLosslessPieces(raw)
		if (pieces.length === 0) return null

		const startSample = Math.max(0, msToSamples(input.startMs))
		const endSample = Math.max(startSample + 1, msToSamples(input.endMs))
		const pcm: SampleSpan = [startSample, endSample]
		const voicedSpans =
			endSample <= this.writtenThrough
				? normalizeSpans(
						this.bins
							.filter((b) => b.voiced && b.hi > startSample && b.lo < endSample)
							.map((b): SampleSpan => [Math.max(startSample, b.lo), Math.min(endSample, b.hi)]),
					)
				: []
		const est = estimatePieceSpans(pieces, voicedSpans, pcm)
		const diarSnapshot = this.diar.diarEnabled ? this.diar.snapshotForWindow(pcm) : null
		const relativeStarts = this.computeRelativeStarts(
			pcm,
			pieces,
			est,
			diarSnapshot,
			voicedSpans.length > 0 ? voicedSpans : null,
			input.speakerLabel,
		)
		const plan: PlannedBlockCommit = {
			track: this.track,
			region: this.region,
			pcm,
			pieces,
			est,
			relativeStarts,
			overlap: relativeStarts.some((s) => Boolean(s.overlap)),
			forcedCut: false,
		}
		const journalLo = this.settledThrough
		const journalHi = Math.max(journalLo + 1, endSample)
		this.settledThrough = journalHi
		const nextSuffix = this.appendCommittedSuffix(pieces, est, endSample)
		return {
			loSample: journalLo,
			hiSample: journalHi,
			nextWatermark: journalHi,
			outcome: 'committed',
			calibrationStatus: this.hasBatchCalibrator ? 'pending' : 'done',
			owner: 'realtime_take0',
			plans: [plan],
			diarSnapshot,
			committedSuffix: nextSuffix,
			committedDisplayText: raw.trim(),
			admittedCutSample: journalHi,
			forcedCut: false,
			isDrain: false,
		}
	}

	pushStreamDelta(text: string, audioSample?: number): AdmittedProposalSpec[] {
		if (this.phase === 'sealed') return []
		const raw = text.replace(/\r\n/g, '\n')
		if (raw.length === 0) return []
		const receiptSample =
			audioSample !== undefined
				? Math.min(this.writtenThrough, Math.max(0, Math.round(audioSample)))
				: this.writtenThrough

		const out: AdmittedProposalSpec[] = []

		// D1 Outage Recovery: settle [W, gapEnd) BEFORE attributing the first recovered delta!
		if (
			(this.phase === 'outage_gap' ||
				this.explicitOutageSignaled ||
				(this.pendingPieces.length === 0 &&
					receiptSample - this.settledThrough >= OUTAGE_TRIGGER_SAMPLES)) &&
			raw.trim().length > 0
		) {
			this.explicitOutageSignaled = false
			const estDurSamples = Math.min(
				Math.round(4.5 * TIMELINE_SAMPLE_RATE),
				Math.max(
					Math.round(0.4 * TIMELINE_SAMPLE_RATE),
					Array.from(raw.trim()).length * Math.round(0.09 * TIMELINE_SAMPLE_RATE),
				),
			)
			const gapEnd = Math.max(
				this.settledThrough,
				Math.min(this.writtenThrough, receiptSample - estDurSamples),
			)
			if (gapEnd - this.settledThrough >= OUTAGE_MIN_GAP_SAMPLES) {
				out.push(...this.settleNonTextSpan(this.settledThrough, gapEnd, false))
			}
			this.phase = 'streaming_take0'
		} else if (raw.trim().length > 0 && this.phase === 'quiet') {
			// Settle any leading long verified-silence or muted span before the newly started speech!
			const firstVoicedAfterW = this.findFirstVoicedSampleSince(this.settledThrough)
			const preSpeechEnd =
				firstVoicedAfterW !== null
					? Math.max(
							this.settledThrough,
							firstVoicedAfterW - Math.round(0.25 * TIMELINE_SAMPLE_RATE),
						)
					: Math.max(this.settledThrough, receiptSample - Math.round(3 * TIMELINE_SAMPLE_RATE))
			if (preSpeechEnd - this.settledThrough >= REALTIME_MAX_CHUNK_SAMPLES) {
				if (this.isVerifiedSilence(this.settledThrough, preSpeechEnd)) {
					out.push(
						this.buildZeroOutcomeProposal(this.settledThrough, preSpeechEnd, 'silence', false),
					)
				}
			}
			this.phase = 'streaming_take0'
		}

		const frozenCount = this.candidate?.pieceCount ?? 0
		if (!raw.trim()) {
			if (this.pendingPieces.length > frozenCount) {
				const tail = this.pendingPieces[this.pendingPieces.length - 1]!
				const combined = `${tail.piece}${raw}`
				if (Buffer.byteLength(combined, 'utf8') <= DEFAULT_MAX_BLOCK_BYTES) {
					tail.piece = combined
					tail.receivedAtSample = receiptSample
				} else {
					this.pendingLeadingWhitespace = `${this.pendingLeadingWhitespace}${raw}`
				}
			} else {
				this.pendingLeadingWhitespace = `${this.pendingLeadingWhitespace}${raw}`
			}
			return out
		}

		const combinedRaw = this.pendingLeadingWhitespace
			? `${this.pendingLeadingWhitespace}${raw}`
			: raw
		this.pendingLeadingWhitespace = ''

		// Immediate seam-echo dedup when buffer is empty and delta arrives within <= 0.8s of committed suffix
		if (this.pendingPieces.length === 0 && this.committedSuffix.length > 0) {
			const lastSuffix = this.committedSuffix[this.committedSuffix.length - 1]!
			if (receiptSample <= lastSuffix.hiSample + Math.round(0.8 * TIMELINE_SAMPLE_RATE)) {
				const deltaNorm = normalizeDisplayMatch(combinedRaw)
				const suffixNorm = this.committedSuffix
					.map((s) => s.normText)
					.join('')
					.slice(-64)
				if (deltaNorm.length >= 3 && suffixNorm.endsWith(deltaNorm)) {
					return out
				}
			}
		}

		if (this.bufferedSpeechStartSample === null) {
			const recentVoiced = this.findFirstVoicedSampleSince(this.settledThrough)
			this.bufferedSpeechStartSample = recentVoiced !== null ? recentVoiced : this.settledThrough
		}

		if (this.pendingPieces.length > frozenCount) {
			const tail = this.pendingPieces.pop()!
			const fused = this.splitOversizedPieces(tokenizeLosslessPieces(`${tail.piece}${combinedRaw}`))
			if (fused.length > 0) {
				const preservedTail = fused[0] === tail.piece
				for (let idx = 0; idx < fused.length; idx++) {
					this.pendingPieces.push({
						piece: fused[idx]!,
						receivedAtSample: idx === 0 && preservedTail ? tail.receivedAtSample : receiptSample,
					})
				}
			} else {
				this.pendingPieces.push(tail)
			}
		} else {
			const pieces = this.splitOversizedPieces(tokenizeLosslessPieces(combinedRaw))
			for (const piece of pieces) {
				this.pendingPieces.push({ piece, receivedAtSample: receiptSample })
			}
		}

		if (
			textEndsWithSentencePunct(combinedRaw) &&
			this.lastVoicedSample > this.settledThrough &&
			receiptSample - this.lastVoicedSample >= MIN_LAG_CALIBRATE_SILENCE_SAMPLES
		) {
			const observedLag = Math.min(
				MAX_LAG_ESTIMATE_SAMPLES,
				Math.max(0, receiptSample - this.lastVoicedSample),
			)
			this.lagEstimateSamples = this.hasLagEstimate
				? Math.round(this.lagEstimateSamples * 0.7 + observedLag * 0.3)
				: observedLag
			this.hasLagEstimate = true
		}

		out.push(...this.evaluate())
		return out
	}

	/**
	 * Cross-track barrier helper: arms an eligible open tail when the opposite track is publishing,
	 * WITHOUT bypassing diarization coverage before the 5s expiry deadline.
	 */
	flushReadyTailForBarrier(beforeSample?: number): AdmittedProposalSpec[] {
		if (this.pendingPieces.length === 0 || this.phase === 'sealed') return []
		const speechStart = this.openSpeechStartSample ?? this.settledThrough
		if (beforeSample !== undefined && speechStart > beforeSample) return []

		const totalUnits = this.pendingPieces.reduce((s, e) => s + pieceSemanticUnits(e.piece), 0)
		const lastPiece = this.pendingPieces[this.pendingPieces.length - 1]?.piece ?? ''
		const quietSamples = Math.max(0, this.writtenThrough - this.lastVoicedSample)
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
		return this.drainEligibleCandidates(false)
	}

	/**
	 * Seal the current region (`pause`, `mode_switch`, or `draining`).
	 * Flushes all pending Take 0 pieces AND settles any trailing uncovered span up to frozenSamples.
	 */
	sealRegion(options?: {
		frozenSamples?: number
		advanceRegion?: boolean
	}): AdmittedProposalSpec[] {
		this.flushPartialBin()
		this.phase = 'sealing'
		const frozen =
			options?.frozenSamples !== undefined
				? Math.min(this.writtenThrough, Math.round(options.frozenSamples))
				: this.writtenThrough
		const out: AdmittedProposalSpec[] = []
		this.pendingLeadingWhitespace = ''

		if (this.candidate && this.candidate.pieceCount > 0) {
			const spec = this.emitCandidatePrefix(
				this.candidate.pieceCount,
				this.candidate.bracketEndSample,
				{ isDrain: true },
			)
			this.candidate = null
			if (spec) out.push(spec)
		}
		while (this.pendingPieces.length > 0) {
			const take = this.capCloseCount(this.pendingPieces.length)
			const beforeLen = this.pendingPieces.length
			const spec = this.emitCandidatePrefix(take, frozen, { isDrain: true })
			if (spec) out.push(spec)
			if (this.pendingPieces.length >= beforeLen) break
		}

		// Settle any remaining [settledThrough, frozen) audio tail (muted / silence / unresolved)
		while (this.settledThrough < frozen) {
			const chunkEnd = Math.min(frozen, this.settledThrough + OUTAGE_MAX_CHUNK_SAMPLES)
			const settled = this.settleNonTextSpan(this.settledThrough, chunkEnd, true)
			if (settled.length === 0) break
			out.push(...settled)
		}

		this.phase = 'sealed'
		if (options?.advanceRegion) {
			this.openNextRegion()
		}
		return out
	}

	openNextRegion(): void {
		this.region += 1
		this.phase = 'quiet'
		this.committedSuffix = []
		this.pendingPieces = []
		this.pendingLeadingWhitespace = ''
		this.candidate = null
		this.bufferedSpeechStartSample = null
		this.prevTail = null
		this.lagEstimateSamples = 0
		this.hasLagEstimate = false
		this.pendingDiarSwitchSample = null
		this.explicitOutageSignaled = false
		this.micBurstActive = false
		this.micBurstStartSample = null
		this.micBurstSilenceStartSample = null
		this.micBurstReadyEndSample = null
	}

	evaluate(): AdmittedProposalSpec[] {
		if (this.phase === 'sealed' || this.phase === 'sealing') return []
		const out: AdmittedProposalSpec[] = []

		// 1. Settle leading input-muted spans immediately
		while (this.settledThrough < this.writtenThrough) {
			const seg = this.inspectMutedPrefix(this.settledThrough, this.writtenThrough)
			if (seg.kind !== 'muted') break
			if (this.pendingPieces.length > 0) {
				const firstReceipt = this.pendingPieces[0]!.receivedAtSample
				if (firstReceipt <= seg.end) break
			}
			out.push(this.buildZeroOutcomeProposal(this.settledThrough, seg.end, 'muted', false))
		}

		// 2. local_only path (cloud streaming disabled -> cut acoustic windows for local Kiwy or unresolved)
		if (this.destinationPolicy === 'local_only') {
			out.push(...this.evaluateLocalOnlyWindows())
			return out
		}

		// 3. Streaming Take 0 path when delta pieces are buffered
		if (this.pendingPieces.length > 0) {
			this.phase = 'streaming_take0'
			this.maybeArmTake0Candidate()
			out.push(...this.drainEligibleCandidates(false))
			if (this.pendingPieces.length === 0 && this.candidate === null) {
				this.phase = 'quiet'
			}
			return out
		}

		// 4. Zero buffered delta pieces: quiet silence advancement vs D1 >22s OutageGap
		const span = this.writtenThrough - this.settledThrough
		if (
			span >= REALTIME_MAX_CHUNK_SAMPLES &&
			this.isVerifiedSilence(this.settledThrough, this.writtenThrough)
		) {
			this.explicitOutageSignaled = false
			this.phase = 'quiet'
			out.push(
				this.buildZeroOutcomeProposal(this.settledThrough, this.writtenThrough, 'silence', false),
			)
			return out
		}

		if (
			this.phase === 'outage_gap' ||
			this.explicitOutageSignaled ||
			span >= OUTAGE_TRIGGER_SAMPLES
		) {
			this.phase = 'outage_gap'
			if (span >= OUTAGE_MAX_CHUNK_SAMPLES) {
				const cut = this.findLowestEnergyCutInTail(
					this.settledThrough,
					this.writtenThrough,
					3 * TIMELINE_SAMPLE_RATE,
				)
				out.push(...this.settleNonTextSpan(this.settledThrough, cut, false))
			}
		} else {
			this.phase = 'quiet'
		}

		return out
	}

	private evaluateLocalOnlyWindows(): AdmittedProposalSpec[] {
		const out: AdmittedProposalSpec[] = []
		const W = this.settledThrough
		const capEnd = this.writtenThrough
		const span = capEnd - W
		if (span <= 0) return out

		if (this.track === 'mic' && this.mode === 'dual') {
			if (this.micBurstReadyEndSample !== null && this.micBurstReadyEndSample > W) {
				const end = Math.min(capEnd, this.micBurstReadyEndSample)
				this.micBurstReadyEndSample = null
				return this.settleNonTextSpan(W, end, false)
			}
			if (
				!this.micBurstActive &&
				span >= 12 * TIMELINE_SAMPLE_RATE &&
				this.isVerifiedSilence(W, capEnd)
			) {
				return [this.buildZeroOutcomeProposal(W, capEnd, 'silence', false)]
			}
			if (span >= OUTAGE_MAX_CHUNK_SAMPLES) {
				const cut = this.findLowestEnergyCutInTail(W, capEnd, 3 * TIMELINE_SAMPLE_RATE)
				return this.settleNonTextSpan(W, cut, false)
			}
			return out
		}

		const quiet = this.getTrailingSilenceDuration(capEnd)
		if (span >= LOCAL_PAUSE_MIN_BUF_SAMPLES && quiet >= LOCAL_PAUSE_SAMPLES) {
			return this.settleNonTextSpan(W, capEnd, false)
		}
		if (span >= OUTAGE_MAX_CHUNK_SAMPLES) {
			const cut = this.findLowestEnergyCutInTail(W, capEnd, 3 * TIMELINE_SAMPLE_RATE)
			return this.settleNonTextSpan(W, cut, false)
		}
		return out
	}

	private settleNonTextSpan(lo: number, hi: number, isDrain: boolean): AdmittedProposalSpec[] {
		const out: AdmittedProposalSpec[] = []
		let cursor = lo
		while (cursor < hi) {
			const seg = this.inspectMutedPrefix(cursor, hi)
			if (seg.kind === 'muted') {
				out.push(this.buildZeroOutcomeProposal(cursor, seg.end, 'muted', isDrain && seg.end >= hi))
				cursor = seg.end
				continue
			}
			const segEnd = seg.segHi
			const outcome = this.isVerifiedSilence(cursor, segEnd) ? 'silence' : 'unresolved'
			out.push(this.buildZeroOutcomeProposal(cursor, segEnd, outcome, isDrain && segEnd >= hi))
			cursor = segEnd
		}
		return out
	}

	private buildZeroOutcomeProposal(
		loSample: number,
		hiSample: number,
		outcome: 'silence' | 'muted' | 'unresolved',
		isDrain: boolean,
	): AdmittedProposalSpec {
		this.settledThrough = Math.max(this.settledThrough, hiSample)
		if (outcome === 'silence' || outcome === 'muted') {
			this.committedSuffix = []
		}
		this.evictOldHistory()
		return {
			loSample,
			hiSample,
			nextWatermark: hiSample,
			outcome,
			calibrationStatus: 'not_applicable',
			owner: this.destinationPolicy === 'local_only' ? 'local_kiwy' : 'realtime_take0',
			plans: [],
			diarSnapshot: null,
			committedSuffix: this.committedSuffix,
			committedDisplayText: '',
			forcedCut: false,
			isDrain,
		}
	}

	private maybeArmTake0Candidate(): void {
		if (this.candidate !== null || this.pendingPieces.length === 0) return

		const maxBounded = this.capCloseCount(this.pendingPieces.length)
		const W = this.settledThrough
		const speechOrigin = Math.max(W, this.bufferedSpeechStartSample ?? W)
		const spanFromW = Math.max(0, this.writtenThrough - W)
		const bufferedSpan = Math.max(0, this.writtenThrough - speechOrigin)
		const quietSamples = Math.max(0, this.writtenThrough - this.lastVoicedSample)

		let totalUnits = 0
		let totalChars = 0
		let lastSentenceIdx = -1
		let unitsThroughLastSentence = 0
		let lastClauseIdx = -1
		for (let i = 0; i < maxBounded; i++) {
			const piece = this.pendingPieces[i]!.piece
			totalUnits += pieceSemanticUnits(piece)
			totalChars += Array.from(piece).length
			if (textEndsWithSentencePunct(piece)) {
				lastSentenceIdx = i
				unitsThroughLastSentence = totalUnits
			} else if (pieceHasClauseOrSentencePunct(piece)) {
				lastClauseIdx = i
			}
		}

		// Fast Workflow A triggers when B1 calibrator is active (3-13s responsive draft windows)
		if (this.hasBatchCalibrator) {
			if (
				this.diar.diarEnabled &&
				this.pendingDiarSwitchSample !== null &&
				this.pendingDiarSwitchSample - W >= REALTIME_DIAR_SWITCH_MIN_BUF_SAMPLES &&
				this.writtenThrough >= this.pendingDiarSwitchSample
			) {
				const sw = this.pendingDiarSwitchSample
				let cutCount = 0
				for (let i = 0; i < maxBounded; i++) {
					if (this.pendingPieces[i]!.receivedAtSample <= sw) cutCount = i + 1
				}
				if (cutCount > 0) {
					this.pendingDiarSwitchSample = null
					this.candidate = {
						pieceCount: cutCount,
						bracketEndSample: sw,
						armedAtSample: sw,
					}
					return
				}
			}

			const combinedText = this.pendingPieces
				.slice(0, maxBounded)
				.map((e) => e.piece)
				.join('')
			if (
				SENTENCE_PUNCT_ANY_RE.test(combinedText) &&
				(spanFromW >= REALTIME_PUNCT_MIN_BUF_SAMPLES ||
					(spanFromW >= REALTIME_PUNCT_FAST_MIN_BUF_SAMPLES &&
						totalChars >= REALTIME_PUNCT_MIN_CHARS))
			) {
				const count = lastSentenceIdx >= 0 ? lastSentenceIdx + 1 : maxBounded
				const lastEntry = this.pendingPieces[count - 1]!
				this.candidate = {
					pieceCount: count,
					bracketEndSample: Math.max(W + 1, this.writtenThrough),
					armedAtSample: lastEntry.receivedAtSample,
				}
				return
			}

			if (
				spanFromW >= REALTIME_BREATH_PAUSE_MIN_BUF_SAMPLES &&
				quietSamples >= REALTIME_BREATH_PAUSE_SAMPLES
			) {
				const lastEntry = this.pendingPieces[maxBounded - 1]!
				this.candidate = {
					pieceCount: maxBounded,
					bracketEndSample: Math.max(W + 1, this.writtenThrough),
					armedAtSample: lastEntry.receivedAtSample,
				}
				return
			}

			if (spanFromW >= REALTIME_MAX_CHUNK_SAMPLES) {
				const cutCount = this.findNaturalCutCount(maxBounded, 1) ?? maxBounded
				const lastEntry = this.pendingPieces[cutCount - 1]!
				const minPieceEnd = this.computeLagAdjustedEndSample(lastEntry.receivedAtSample)
				const cutSample = Math.max(
					W + TIMELINE_SAMPLE_RATE,
					minPieceEnd,
					this.findLowestEnergyCutInTail(
						W,
						this.writtenThrough,
						REALTIME_ENERGY_VALLEY_LOOKBACK_SAMPLES,
					),
				)
				this.candidate = {
					pieceCount: cutCount,
					bracketEndSample: cutSample,
					armedAtSample: lastEntry.receivedAtSample,
				}
				return
			}
			const totalPendingBytesFast = this.pendingPieces.reduce(
				(sum, entry) => sum + Buffer.byteLength(entry.piece, 'utf8'),
				0,
			)
			if (
				this.pendingPieces.length >= this.maxBlockPieces ||
				totalPendingBytesFast >= DEFAULT_MAX_BLOCK_BYTES
			) {
				const closeCount = this.findNaturalCutCount(maxBounded, 1) ?? maxBounded
				const lastEntry = this.pendingPieces[closeCount - 1]!
				this.candidate = {
					pieceCount: closeCount,
					bracketEndSample: Math.max(W + 1, this.writtenThrough),
					armedAtSample: lastEntry.receivedAtSample,
				}
			}
			return
		}

		// Semantic / lag-compensated triggers (authoritative when no Batch calibrator is configured)
		const totalPendingBytes = this.pendingPieces.reduce(
			(sum, entry) => sum + Buffer.byteLength(entry.piece, 'utf8'),
			0,
		)
		const capPressure =
			this.pendingPieces.length >= this.maxBlockPieces ||
			totalPendingBytes >= DEFAULT_MAX_BLOCK_BYTES
		const speakerChanged = this.hasBufferedSpeakerTransition()

		if (lastSentenceIdx >= 0) {
			const lastEntry = this.pendingPieces[lastSentenceIdx]!
			const trailingAfterSentence = maxBounded - 1 - lastSentenceIdx
			const quietAfterSentence =
				trailingAfterSentence === 0 && quietSamples >= SEMANTIC_SENTENCE_PAUSE_SAMPLES
			const durThroughSentence = Math.max(0, lastEntry.receivedAtSample - speechOrigin)
			if (
				quietAfterSentence ||
				unitsThroughLastSentence >= SEMANTIC_SENTENCE_UNITS ||
				durThroughSentence >= SEMANTIC_SENTENCE_DURATION_SAMPLES ||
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

		if (
			lastSentenceIdx < 0 &&
			(totalUnits >= SEMANTIC_SENTENCE_UNITS ||
				bufferedSpan >= SEMANTIC_SENTENCE_DURATION_SAMPLES) &&
			quietSamples >= UNPUNCT_PAUSE_CLOSE_SAMPLES
		) {
			const lastEntry = this.pendingPieces[maxBounded - 1]!
			const endSample = Math.max(W, Math.min(this.writtenThrough, this.lastVoicedSample))
			this.candidate = {
				pieceCount: maxBounded,
				bracketEndSample:
					endSample > W ? endSample : this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
				armedAtSample: lastEntry.receivedAtSample,
			}
			return
		}

		if (speakerChanged && totalUnits >= 4) {
			const closeCount = lastClauseIdx >= 0 ? lastClauseIdx + 1 : maxBounded
			const lastEntry = this.pendingPieces[closeCount - 1]!
			this.candidate = {
				pieceCount: closeCount,
				bracketEndSample: this.computeLagAdjustedEndSample(lastEntry.receivedAtSample),
				armedAtSample: lastEntry.receivedAtSample,
			}
			return
		}

		if (quietSamples >= this.pauseCloseSamples) {
			const lastEntry = this.pendingPieces[maxBounded - 1]!
			const endSample = Math.max(W, Math.min(this.writtenThrough, this.lastVoicedSample))
			this.candidate = {
				pieceCount: maxBounded,
				bracketEndSample: endSample > W ? endSample : this.writtenThrough,
				armedAtSample: lastEntry.receivedAtSample,
			}
			return
		}

		const hitSoftCap =
			totalUnits >= SOFT_LENGTH_CAP_UNITS || bufferedSpan >= this.maxUnpunctSpeechSamples
		const hitHardCap =
			capPressure || totalUnits >= HARD_LENGTH_CAP_UNITS || bufferedSpan >= HARD_LENGTH_CAP_SAMPLES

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

	private drainEligibleCandidates(forceAll: boolean): AdmittedProposalSpec[] {
		const emitted: AdmittedProposalSpec[] = []
		while (this.candidate !== null) {
			if (!forceAll && !this.hasBatchCalibrator) {
				const ageSamples = Math.max(0, this.writtenThrough - this.candidate.armedAtSample)
				const coverLo = Math.max(
					this.settledThrough,
					this.bufferedSpeechStartSample ?? this.settledThrough,
				)
				const diarReady =
					!this.diar.diarEnabled ||
					this.diar.isWindowCovered(coverLo, this.candidate.bracketEndSample)
				const ready = ageSamples >= this.readyAgeSamples && diarReady
				const expired = ageSamples >= this.expireAgeSamples
				if (!ready && !expired) break
			}
			if (this.writtenThrough <= this.settledThrough) break

			const spec = this.emitCandidatePrefix(
				this.candidate.pieceCount,
				this.candidate.bracketEndSample,
				{ isDrain: forceAll },
			)
			this.candidate = null
			if (spec) emitted.push(spec)
			this.maybeArmTake0Candidate()
		}
		return emitted
	}

	private emitCandidatePrefix(
		count: number,
		bracketEndSample: number,
		options: { isDrain: boolean },
	): AdmittedProposalSpec | null {
		const take = Math.min(count, this.pendingPieces.length)
		if (take <= 0) return null

		const previewPieces = this.pendingPieces.slice(0, take).map((e) => e.piece)
		if (!previewPieces.some((p) => p.trim().length > 0)) {
			this.pendingPieces.splice(0, take)
			if (this.pendingPieces.length === 0) this.bufferedSpeechStartSample = null
			return null
		}

		const bracketLo = this.settledThrough
		let rawBracketHi = Math.max(bracketLo, Math.min(this.writtenThrough, bracketEndSample))
		if (!options.isDrain && rawBracketHi <= bracketLo && this.writtenThrough <= bracketLo) {
			return null
		}

		const consumed = this.pendingPieces.splice(0, take)
		let pieces = consumed.map((e) => e.piece)
		const firstReceivedSample = consumed[0]!.receivedAtSample

		if (rawBracketHi <= bracketLo && this.writtenThrough > bracketLo) {
			rawBracketHi = this.writtenThrough
		}

		// Tight seam suffix dedup (ONLY when first chunk arrived within <= 0.8s of lastSuffix.hiSample!)
		if (this.committedSuffix.length > 0) {
			const lastSuffix = this.committedSuffix[this.committedSuffix.length - 1]!
			if (
				bracketLo - lastSuffix.hiSample <= 3 * TIMELINE_SAMPLE_RATE &&
				firstReceivedSample <= lastSuffix.hiSample + Math.round(0.8 * TIMELINE_SAMPLE_RATE)
			) {
				const suffixNorm = this.committedSuffix
					.map((s) => s.normText)
					.join('')
					.slice(-64)
				const pieceNorms = pieces.map((p) => normalizeDisplayMatch(p))
				const admittedNorm = pieceNorms.join('')
				if (admittedNorm.length >= 3 && suffixNorm.endsWith(admittedNorm)) {
					if (this.pendingPieces.length === 0) this.bufferedSpeechStartSample = null
					return null
				}
				const maxOv = Math.min(suffixNorm.length, admittedNorm.length, 48)
				let matchedChars = 0
				for (let len = maxOv; len >= 3; len--) {
					if (suffixNorm.endsWith(admittedNorm.slice(0, len))) {
						matchedChars = len
						break
					}
				}
				if (matchedChars > 0) {
					let acc = 0
					let dropCount = 0
					for (let i = 0; i < pieceNorms.length; i++) {
						acc += pieceNorms[i]!.length
						if (acc <= matchedChars) dropCount = i + 1
						else break
					}
					if (dropCount > 0) {
						pieces = pieces.slice(dropCount)
					}
				}
			}
		}
		if (pieces.length === 0 || !pieces.join('').trim()) {
			if (this.pendingPieces.length === 0) this.bufferedSpeechStartSample = null
			return null
		}

		// Partition same-receipt voiced span proportionally across residual pieces so trailing fragments stay inside speech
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
				} else if (rawBracketHi - bracketLo >= 2) {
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

		const voicedSpans = normalizeSpans(
			this.bins
				.filter((b) => b.voiced && b.hi > bracketLo && b.lo < rawBracketHi)
				.map((b): SampleSpan => [Math.max(bracketLo, b.lo), Math.min(rawBracketHi, b.hi)]),
		)

		const pcmLo = voicedSpans.length > 0 ? voicedSpans[0]![0] : bracketLo
		const pcmHi = this.hasBatchCalibrator
			? Math.max(pcmLo + 1, rawBracketHi)
			: voicedSpans.length > 0
				? Math.max(pcmLo + 1, voicedSpans[voicedSpans.length - 1]![1])
				: Math.max(pcmLo + 1, rawBracketHi)

		const est = estimatePieceSpans(pieces, this.hasBatchCalibrator ? [] : voicedSpans, [
			pcmLo,
			pcmHi,
		])
		const diarSnapshot = this.diar.diarEnabled ? this.diar.snapshotForWindow([pcmLo, pcmHi]) : null
		const relativeStarts = this.computeRelativeStarts(
			[pcmLo, pcmHi],
			pieces,
			est,
			diarSnapshot,
			voicedSpans.length > 0 ? voicedSpans : null,
		)

		const nextWatermark = Math.max(
			this.settledThrough,
			this.hasBatchCalibrator || sameReceiptResidual.length === 0
				? Math.max(pcmHi, rawBracketHi)
				: pcmHi,
		)
		this.settledThrough = nextWatermark
		if (this.pendingPieces.length === 0) {
			this.bufferedSpeechStartSample = null
		} else {
			this.bufferedSpeechStartSample = this.settledThrough
		}

		const tailLo = Math.max(pcmLo, pcmHi - PREV_TAIL_SAMPLES)
		this.prevTail = {
			span: [tailLo, pcmHi],
			lastPiece: pieces[pieces.length - 1] ?? '',
			diar: this.diar.diarEnabled ? this.diar.snapshotForWindow([tailLo, pcmHi]) : null,
			voicedSpans: voicedSpans
				.filter(([, hi]) => hi > tailLo)
				.map(([lo, hi]): SampleSpan => [Math.max(tailLo, lo), hi]),
			aligned: false,
		}

		const nextSuffix = this.appendCommittedSuffix(pieces, est, pcmHi)
		this.evictOldHistory()

		const plan: PlannedBlockCommit = {
			track: this.track,
			region: this.region,
			pcm: [pcmLo, pcmHi],
			pieces,
			est,
			relativeStarts,
			overlap: relativeStarts.some((s) => Boolean(s.overlap)),
			forcedCut: false,
		}

		const admittedCutSample =
			sameReceiptResidual.length > 0 ? undefined : Math.max(nextWatermark, maxConsumedReceiptSample)

		return {
			loSample: bracketLo,
			hiSample: nextWatermark,
			nextWatermark,
			outcome: 'committed',
			calibrationStatus: this.hasBatchCalibrator ? 'pending' : 'done',
			owner: 'realtime_take0',
			plans: [plan],
			diarSnapshot,
			committedSuffix: nextSuffix,
			committedDisplayText: pieces.join('').trim(),
			...(admittedCutSample !== undefined ? { admittedCutSample } : {}),
			forcedCut: false,
			isDrain: options.isDrain,
		}
	}

	private computeRelativeStarts(
		pcm: SampleSpan,
		pieces: readonly string[],
		est: readonly SampleSpan[],
		diarSnapshot: DiarSnapshot | null,
		voicedSpans: SampleSpan[] | null,
		fallbackSpeakerLabel?: string,
	): PlannedBlockCommit['relativeStarts'] {
		const isMicRoomMode = this.track === 'mic' && this.mode === 'mic'

		if (!this.hasBatchCalibrator) {
			let localCutId = 0
			const autoPlan = proposeBlockCuts({
				block: {
					track: this.track,
					seq: 1,
					region: this.region,
					first: 0,
					pcm,
					pieces: [...pieces],
					est: [...est],
				},
				diar: diarSnapshot,
				voicedSpans,
				prevTail: this.prevTail,
				isDedicatedSingleSourceMic: this.mode === 'dual' && this.track === 'mic',
				allocateId: () => `c-${++localCutId}`,
			})
			return autoPlan.starts.map((st) => {
				const voice = st.voice ?? null
				const speakerOverride =
					st.speakerOverride ??
					(isMicRoomMode && !voice
						? ROOM_MIC_UNKNOWN_SPEAKER
						: !voice && fallbackSpeakerLabel?.trim()
							? fallbackSpeakerLabel.trim()
							: undefined)
				return {
					at: st.at,
					voice,
					...(speakerOverride ? { speakerOverride } : {}),
					confidence: st.confidence,
					flags: st.flags,
					...(st.overlap ? { overlap: true } : {}),
				}
			})
		}

		if (this.diar.diarEnabled && diarSnapshot && diarSnapshot.activity.length > 0) {
			const sweep = sweepAcousticWindow(pcm, diarSnapshot, null)
			const denom = Math.max(1, sweep.denominatorSamples)
			const blockOverlap = sweep.simultaneousSamples > denom * 0.25
			const soleSorted = [...sweep.soleVoiceSamples.entries()].sort((a, b) => b[1] - a[1])

			const runToVoice = new Map<string, string | null>()
			for (const [run, v] of diarSnapshot.assignments) {
				if (v !== null || !runToVoice.has(run)) runToVoice.set(run, v)
			}
			const significantVoices = new Set(
				soleSorted
					.filter(([, dur]) => dur >= Math.round(0.8 * TIMELINE_SAMPLE_RATE))
					.map(([v]) => v),
			)
			if (significantVoices.size >= 2 && pieces.length >= 2) {
				const segRuns: Array<{ lo: number; hi: number; voice: string }> = []
				for (const [aLo, aHi, run] of diarSnapshot.activity) {
					const v = runToVoice.get(run)
					if (!v || !significantVoices.has(v)) continue
					const lo = Math.max(pcm[0], aLo)
					const hi = Math.min(pcm[1], aHi)
					if (hi <= lo) continue
					const prev = segRuns[segRuns.length - 1]
					if (prev && prev.voice === v) prev.hi = Math.max(prev.hi, hi)
					else segRuns.push({ lo, hi, voice: v })
				}
				const built: PlannedBlockCommit['relativeStarts'] = []
				for (const sr of segRuns) {
					let pieceIdx = 0
					if (built.length > 0) {
						pieceIdx = est.findIndex(([, eHi]) => eHi > sr.lo)
						if (pieceIdx < 0) continue
						if (pieceIdx <= built[built.length - 1]!.at) continue
					}
					if (built.length > 0 && built[built.length - 1]!.voice === sr.voice) continue
					built.push({
						at: pieceIdx,
						voice: sr.voice,
						confidence: blockOverlap ? 0.65 : 0.85,
						flags: blockOverlap ? ['overlap'] : [],
						...(blockOverlap ? { overlap: true } : {}),
					})
				}
				if (built.length >= 2) return built
			}

			const flags: Array<'uncovered' | 'overlap' | 'low_margin' | 'ambiguous'> = []
			if (blockOverlap) flags.push('overlap')
			let voice: string | null
			let confidence = 0.85
			if (soleSorted[0] && soleSorted[0][1] > 0) {
				voice = soleSorted[0][0]
				if (blockOverlap) {
					flags.push('ambiguous')
					confidence = 0.55
				}
			} else {
				voice = this.diar.getCurrentSpeakerHint()
				if (!voice) {
					flags.push(blockOverlap ? 'ambiguous' : 'uncovered')
					confidence = 0.45
				}
			}
			const speakerOverride = isMicRoomMode && !voice ? ROOM_MIC_UNKNOWN_SPEAKER : undefined
			return [
				{
					at: 0,
					voice,
					...(speakerOverride ? { speakerOverride } : {}),
					confidence,
					flags,
					...(blockOverlap ? { overlap: true } : {}),
				},
			]
		}

		const voice = this.diar.diarEnabled ? this.diar.getCurrentSpeakerHint() : null
		const speakerOverride =
			isMicRoomMode && !voice
				? ROOM_MIC_UNKNOWN_SPEAKER
				: !voice && fallbackSpeakerLabel?.trim()
					? fallbackSpeakerLabel.trim()
					: undefined
		return [
			{
				at: 0,
				voice,
				...(speakerOverride ? { speakerOverride } : {}),
				confidence: voice ? 0.8 : 0.5,
				flags: voice ? [] : ['uncovered'],
			},
		]
	}

	private appendCommittedSuffix(
		pieces: readonly string[],
		est: readonly SampleSpan[],
		pcmHi: number,
	): SeamTokenEvidence[] {
		const added: SeamTokenEvidence[] = pieces.map((piece, idx) => ({
			track: this.track,
			speakerHint: null,
			normText: normalizeDisplayMatch(piece),
			loSample: est[idx]![0],
			hiSample: est[idx]![1],
			piece,
		}))
		const floor = pcmHi - 8 * TIMELINE_SAMPLE_RATE
		this.committedSuffix = [...this.committedSuffix, ...added]
			.filter((s) => s.hiSample >= floor)
			.slice(-160)
		return this.committedSuffix
	}

	private inspectMutedPrefix(
		lo: number,
		hi: number,
	): { kind: 'muted'; end: number } | { kind: 'authorized'; segHi: number } {
		const overlapping = intersectSpans(this.mutedSpans, [[lo, hi]])
		if (overlapping.length > 0) {
			const first = overlapping[0]!
			if (first[0] <= lo) {
				return { kind: 'muted', end: Math.min(hi, first[1]) }
			}
			return { kind: 'authorized', segHi: Math.min(hi, first[0]) }
		}
		return { kind: 'authorized', segHi: hi }
	}

	inspectAuthorizedSegment(
		lo: number,
		hi: number,
		leftContextSamples: number,
	): { kind: 'muted'; end: number } | { kind: 'authorized'; sendLo: number; segHi: number } {
		const prefix = this.inspectMutedPrefix(lo, hi)
		if (prefix.kind === 'muted') return prefix
		let sendLo = Math.max(0, Math.round(lo) - Math.max(0, Math.round(leftContextSamples)))
		if (sendLo < lo) {
			const leftMuted = intersectSpans(this.mutedSpans, [[sendLo, lo]])
			if (leftMuted.length > 0) {
				sendLo = Math.max(sendLo, leftMuted[leftMuted.length - 1]![1])
			}
		}
		return { kind: 'authorized', sendLo, segHi: prefix.segHi }
	}

	isVerifiedSilence(lo: number, hi: number): boolean {
		if (hi <= lo) return true
		if (this.diar.hasSpeechActivity(lo, hi)) return false
		const overlapping = this.bins.filter((b) => b.hi > lo && b.lo < hi)
		if (overlapping.length === 0) return false
		return isAcousticSilenceFromBins(overlapping, {
			mode: 'strict',
			ambientFloorRms: this.ambientFloorRms,
		})
	}

	private findFirstVoicedSampleSince(lo: number): number | null {
		for (const b of this.bins) {
			if (b.hi <= lo) continue
			if (b.voiced) return Math.max(lo, b.lo)
		}
		return null
	}

	private getTrailingSilenceDuration(endSample: number): number {
		let silent = 0
		for (let i = this.bins.length - 1; i >= 0; i--) {
			const b = this.bins[i]!
			if (b.lo >= endSample) continue
			if (b.voiced) break
			silent += Math.min(b.hi, endSample) - b.lo
		}
		return silent
	}

	private findLowestEnergyCutInTail(lo: number, hi: number, lookbackSamples: number): number {
		const searchLo = Math.max(lo + TIMELINE_SAMPLE_RATE, hi - lookbackSamples)
		let bestSample = hi
		let bestRms = Number.POSITIVE_INFINITY
		for (const b of this.bins) {
			if (b.hi <= searchLo || b.lo >= hi) continue
			if (b.rms <= bestRms) {
				bestRms = b.rms
				bestSample = Math.min(hi, b.hi)
			}
		}
		return bestSample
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

	private computeLagAdjustedEndSample(receivedAtSample: number): number {
		const floor = this.settledThrough
		let candidate = Math.min(this.writtenThrough, receivedAtSample)
		if (this.hasLagEstimate && this.lagEstimateSamples > 0) {
			candidate = Math.max(floor, candidate - this.lagEstimateSamples)
		}
		if (this.lastVoicedSample > floor && candidate > this.lastVoicedSample) {
			candidate = this.lastVoicedSample
		}
		return Math.max(floor, candidate)
	}

	private hasBufferedSpeakerTransition(): boolean {
		if (!this.diar.diarEnabled) return false
		const winLo = Math.max(
			this.settledThrough,
			this.bufferedSpeechStartSample ?? this.settledThrough,
		)
		const winHi = this.writtenThrough
		if (winHi <= winLo) return false
		const snap = this.diar.snapshotForWindow([winLo, winHi])
		if (snap.activity.length < 2) return false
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

			if (nextEntry && nextEntry.receivedAtSample > prevEntry.receivedAtSample) {
				const winLo = Math.max(0, prevEntry.receivedAtSample - lag - 640)
				const winHi = Math.min(this.writtenThrough, nextEntry.receivedAtSample - lag + 640)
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

	private evictOldHistory(): void {
		const floor = Math.max(0, this.settledThrough - EVICT_LOOKBACK_SAMPLES)
		if (this.bins.length > 64) {
			this.bins = this.bins.filter((b) => b.hi > floor)
		}
		if (this.mutedSpans.length > 64) {
			this.mutedSpans = this.mutedSpans.filter(([, hi]) => hi > floor)
		}
		this.diar.evictBefore(floor)
	}
}

interface MeetingAdmissionRuntime {
	meetingId: string
	sessionEpoch: number
	captureGeneration: number
	sessionPhase: LiveSessionPhase
	mode: RecordingMode
	destinationPolicy: AudioDestinationPolicy
	engines: Record<AudioTrack, TrackAdmissionEngine>
	requestSeq: number
	expectedWatermark: Record<AudioTrack, number>
	sealedGenerationByTrack: Record<AudioTrack, number>
	pendingSealSpecs: Record<AudioTrack, AdmittedProposalSpec[]>
}

export interface TrackAdmissionControllerOptions {
	readonly realtimeBus: RealtimeBus
	readonly timelineStore: TimelineStore
	readonly hasBatchCalibrator: (
		meetingId: string,
		destinationPolicy: AudioDestinationPolicy,
	) => boolean
	readonly getExternalDiarTracker?: (
		meetingId: string,
		track: AudioTrack,
	) => TrackDiarizationTracker | undefined
	readonly onTrackSealed?: (meetingId: string, track: AudioTrack, captureGeneration: number) => void
}

export class TrackAdmissionController {
	private readonly opts: TrackAdmissionControllerOptions
	private readonly sessions = new Map<string, MeetingAdmissionRuntime>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: TrackAdmissionControllerOptions) {
		this.opts = options

		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				rt.sessionEpoch = ev.sessionEpoch
				rt.sessionPhase = ev.payload.phase
				rt.mode = ev.payload.mode
				rt.destinationPolicy = ev.payload.destinationPolicy
				const hasCal = this.opts.hasBatchCalibrator(ev.meetingId, ev.payload.destinationPolicy)

				for (const tr of ['mic', 'remote'] as const) {
					rt.engines[tr].mode = ev.payload.mode
					rt.engines[tr].destinationPolicy = ev.payload.destinationPolicy
					rt.engines[tr].hasBatchCalibrator = hasCal
				}

				if (ev.payload.phase === 'recording') {
					rt.captureGeneration = ev.payload.captureGeneration
					for (const tr of ['mic', 'remote'] as const) {
						if (rt.engines[tr].phase === 'sealed') {
							rt.engines[tr].openNextRegion()
							this.opts.timelineStore.syncTrackWatermark(
								ev.meetingId,
								tr,
								rt.engines[tr].region,
								rt.engines[tr].settledThrough,
							)
							rt.expectedWatermark[tr] = rt.engines[tr].settledThrough
						}
					}
					return
				}

				if (ev.payload.phase === 'sealing') {
					// Seal each enabled track independently with idempotent retry preservation:
					// already-sealed tracks at this captureGeneration are skipped (zero duplicate journal),
					// while any failed track retains unsubmitted specs / retries cleanly on re-triggered sealing.
					let firstError: unknown = null
					for (const tr of ['mic', 'remote'] as const) {
						if (!isTrackEnabledInMode(rt.mode, tr)) continue
						if (rt.sealedGenerationByTrack[tr] === rt.captureGeneration) {
							this.opts.onTrackSealed?.(ev.meetingId, tr, rt.captureGeneration)
							continue
						}
						try {
							if (rt.pendingSealSpecs[tr].length === 0) {
								const specs = rt.engines[tr].sealRegion({ advanceRegion: false })
								rt.pendingSealSpecs[tr] = [...specs]
							}
							while (rt.pendingSealSpecs[tr].length > 0) {
								const nextSpec = rt.pendingSealSpecs[tr][0]!
								this.submitSpecs(rt, tr, [nextSpec], ['recording', 'sealing'])
								rt.pendingSealSpecs[tr].shift()
							}
							rt.sealedGenerationByTrack[tr] = rt.captureGeneration
							this.opts.onTrackSealed?.(ev.meetingId, tr, rt.captureGeneration)
						} catch (err) {
							if (firstError === null) firstError = err
						}
					}
					if (firstError !== null) {
						throw firstError
					}
					return
				}

				if (
					ev.payload.phase === 'draining' ||
					ev.payload.phase === 'finalizing' ||
					ev.payload.phase === 'completed' ||
					ev.payload.phase === 'discarded'
				) {
					this.sessions.delete(ev.meetingId)
				}
			}),
			this.opts.realtimeBus.subscribe('session.mode_changed', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				rt.mode = ev.payload.mode
				rt.captureGeneration = ev.payload.captureGeneration
				for (const tr of ['mic', 'remote'] as const) {
					rt.engines[tr].mode = ev.payload.mode
				}
			}),
			this.opts.realtimeBus.subscribe('watermark.advanced', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const eng = rt.engines[ev.payload.track]
				eng.onWatermarkAdvanced(ev.payload.settledThrough)
				this.opts.timelineStore.updateTrackOpenSpeechStart(
					ev.meetingId,
					ev.payload.track,
					eng.openSpeechStartSample,
				)
			}),
			this.opts.realtimeBus.subscribe('audio.pcm_written', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const tr = ev.payload.track
				const eng = rt.engines[tr]
				const specs = eng.pushPcm(ev.payload.pcm16, {
					muted: ev.payload.muted,
					nextWrittenThrough: ev.payload.hiSample,
				})
				this.submitSpecs(rt, tr, specs)
				this.opts.timelineStore.updateTrackOpenSpeechStart(
					ev.meetingId,
					tr,
					eng.openSpeechStartSample,
				)
			}),
			this.opts.realtimeBus.subscribe('stt.delta', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const tr = ev.payload.track
				const eng = rt.engines[tr]

				if (ev.payload.preSegmentedFinal) {
					const spec = eng.admitPreSegmentedFinal({
						text: ev.payload.text,
						startMs: ev.payload.preSegmentedFinal.startMs,
						endMs: ev.payload.preSegmentedFinal.endMs,
						speakerLabel: ev.payload.speakerLabel,
					})
					if (spec) this.submitSpecs(rt, tr, [spec])
					return
				}

				const specs = eng.pushStreamDelta(ev.payload.text, ev.payload.audioSample)
				this.submitSpecs(rt, tr, specs)
				this.opts.timelineStore.updateTrackOpenSpeechStart(
					ev.meetingId,
					tr,
					eng.openSpeechStartSample,
				)
			}),
			this.opts.realtimeBus.subscribe('stt.outage', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const specs = rt.engines[ev.payload.track].onSttOutage()
				this.submitSpecs(rt, ev.payload.track, specs)
			}),
			this.opts.realtimeBus.subscribe('diar.batch', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const tr = ev.payload.track
				const externalTracker = this.opts.getExternalDiarTracker?.(ev.meetingId, tr)
				if (externalTracker && rt.engines[tr].diar === externalTracker) {
					const specs = rt.engines[tr].evaluate()
					this.submitSpecs(rt, tr, specs)
					return
				}
				const rawActivity: DiarActivity[] = ev.payload.activity.map(([lo, hi, run]) => [
					lo,
					hi,
					run.replace(/^o\d+:/, ''),
				])
				const rawAssignments: DiarAssignment[] = ev.payload.assignments.map(([run, voice]) => [
					run.replace(/^o\d+:/, ''),
					voice,
				])
				const { proposals } = rt.engines[tr].onDiarBatch({
					seq: ev.payload.seq > 0 ? ev.payload.seq : undefined,
					lo: ev.payload.lo,
					hi: ev.payload.hi,
					activity: rawActivity,
					assignments: rawAssignments,
				})
				this.submitSpecs(rt, tr, proposals)
			}),
			this.opts.realtimeBus.subscribe('diar.speaker_switch', 'TrackAdmissionFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const specs = rt.engines[ev.payload.track].onDiarSpeakerSwitch(ev.payload.switchSample)
				this.submitSpecs(rt, ev.payload.track, specs)
			}),
		)
	}

	initMeeting(input: {
		meetingId: string
		sessionEpoch: number
		captureGeneration: number
		mode: RecordingMode
		destinationPolicy: AudioDestinationPolicy
		initialWatermarks: Record<
			AudioTrack,
			{ region: number; settledThrough: number; writtenThrough: number }
		>
	}): void {
		const hasCal = this.opts.hasBatchCalibrator(input.meetingId, input.destinationPolicy)
		const makeEngine = (track: AudioTrack) => {
			const wm = input.initialWatermarks[track]
			const extTracker = this.opts.getExternalDiarTracker?.(input.meetingId, track)
			const eng = new TrackAdmissionEngine({
				track,
				initialSample: wm.settledThrough,
				initialRegion: wm.region,
				diarEnabled: extTracker?.diarEnabled ?? false,
				diarTracker: extTracker,
				hasBatchCalibrator: hasCal,
				destinationPolicy: input.destinationPolicy,
				mode: input.mode,
			})
			if (wm.writtenThrough > eng.writtenThrough) {
				eng.syncCursor(wm.writtenThrough)
			}
			return eng
		}
		this.sessions.set(input.meetingId, {
			meetingId: input.meetingId,
			sessionEpoch: input.sessionEpoch,
			captureGeneration: input.captureGeneration,
			sessionPhase: 'starting',
			mode: input.mode,
			destinationPolicy: input.destinationPolicy,
			engines: {
				mic: makeEngine('mic'),
				remote: makeEngine('remote'),
			},
			requestSeq: 0,
			expectedWatermark: {
				mic: input.initialWatermarks.mic.settledThrough,
				remote: input.initialWatermarks.remote.settledThrough,
			},
			sealedGenerationByTrack: { mic: -1, remote: -1 },
			pendingSealSpecs: { mic: [], remote: [] },
		})
	}

	getEngine(meetingId: string, track: AudioTrack): TrackAdmissionEngine | undefined {
		return this.sessions.get(meetingId)?.engines[track]
	}

	setDiarizationEnabled(meetingId: string, track: AudioTrack, enabled: boolean): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		const specs = rt.engines[track].setDiarizationEnabled(enabled)
		this.submitSpecs(rt, track, specs)
	}

	setDestinationPolicy(meetingId: string, destinationPolicy: AudioDestinationPolicy): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		rt.destinationPolicy = destinationPolicy
		rt.engines.mic.setDestinationPolicy(destinationPolicy)
		rt.engines.remote.setDestinationPolicy(destinationPolicy)
	}

	advanceDiarObserverEpoch(meetingId: string, track: AudioTrack): void {
		this.sessions.get(meetingId)?.engines[track].advanceDiarObserverEpoch()
	}

	syncCursor(meetingId: string, track: AudioTrack, samples: number): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		const eng = rt.engines[track]
		eng.syncCursor(samples)
		rt.expectedWatermark[track] = eng.settledThrough
		this.opts.timelineStore.syncTrackWatermark(meetingId, track, eng.region, eng.settledThrough)
	}

	flushReadyTailForBarrier(meetingId: string, track: AudioTrack, beforeSample: number): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		const specs = rt.engines[track].flushReadyTailForBarrier(beforeSample)
		this.submitSpecs(rt, track, specs)
	}

	sealTrackNow(meetingId: string, track: AudioTrack, options?: { advanceRegion?: boolean }): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		const specs = rt.engines[track].sealRegion({ advanceRegion: options?.advanceRegion ?? false })
		this.submitSpecs(rt, track, specs, ['recording', 'sealing', 'paused', 'draining'])
		if (options?.advanceRegion) {
			const eng = rt.engines[track]
			rt.expectedWatermark[track] = eng.settledThrough
			this.opts.timelineStore.syncTrackWatermark(meetingId, track, eng.region, eng.settledThrough)
		}
	}

	private submitSpecs(
		rt: MeetingAdmissionRuntime,
		track: AudioTrack,
		specs: readonly AdmittedProposalSpec[],
		allowedPhases: readonly LiveSessionPhase[] = ['recording', 'sealing'],
	): void {
		if (specs.length === 0) return
		const eng = rt.engines[track]
		for (const spec of specs) {
			const prevExpected = rt.expectedWatermark[track]
			const fence: RealtimeProposalFence = {
				sessionEpoch: rt.sessionEpoch,
				captureGeneration: rt.captureGeneration,
				track,
				region: eng.region,
				requestId: ++rt.requestSeq,
				expectedWatermark: prevExpected,
				allowedPhases,
			}
			const proposal: RealtimeWindowProposal = {
				meetingId: rt.meetingId,
				fence,
				loSample: spec.loSample,
				hiSample: spec.hiSample,
				nextWatermark: spec.nextWatermark,
				outcome: spec.outcome,
				destinationPolicy: rt.destinationPolicy,
				calibrationStatus: spec.calibrationStatus,
				owner: spec.owner,
				plans: spec.plans,
				diarSnapshot: spec.diarSnapshot,
				committedSuffix: spec.committedSuffix,
				committedDisplayText: spec.committedDisplayText,
				admittedCutSample: spec.admittedCutSample,
				forcedCut: spec.forcedCut,
				isDrain: spec.isDrain,
			}
			this.opts.timelineStore.enqueueRealtimeProposal(proposal)
			rt.expectedWatermark[track] = Math.max(prevExpected, spec.nextWatermark)
		}
		this.opts.timelineStore.updateTrackOpenSpeechStart(
			rt.meetingId,
			track,
			eng.openSpeechStartSample,
		)
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		this.sessions.clear()
	}
}
