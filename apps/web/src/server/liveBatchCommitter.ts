import { createHash } from 'node:crypto'
import { sanitizeSpeakerLabel } from '../shared/peopleMatch.ts'
import type {
	AudioDestinationPolicy,
	AudioTrack,
	RecordingMode,
	TranscriptTurn,
} from '../shared/types.ts'
import {
	isAcousticSilenceFromBins,
	STRICT_SILENCE_MAX_PEAK,
	STRICT_SILENCE_MAX_RMS,
} from './compute/acousticSilence.ts'
import {
	extractAuthoritativeSentences,
	type PreviousAuthoritativeTurnState,
	planAuthoritativeWindow,
} from './compute/authoritativeWindowPlanner.ts'
import {
	type BatchWindowPlanResult,
	type CalibrationTargetTurn,
	type FallbackStreamChunk,
	type PlannedBlockCommit,
	planBatchWindowCommit,
	planFallbackStreamCommit,
	ROOM_MIC_UNKNOWN_SPEAKER,
	type SeamTokenEvidence,
} from './compute/batchWindowPlanner.ts'
import type { Decision2Client, Decision2WindowVerdict } from './compute/decision2Client.ts'
import type { LiteralCleanupClient } from './compute/literalCleanup.ts'
import { readOpenWavSampleSliceAsync } from './compute/wavSlice.ts'
import {
	BatchSttError,
	type BatchWindowResult,
	buildBilingualSafeHotwords,
	detectDominantScript,
	type SttProvider,
} from './providers.ts'
import {
	type DiarActivity,
	type DiarAssignment,
	type DiarSnapshot,
	estimatePieceSpans,
	normalizeSpans,
	type SampleSpan,
	sweepAcousticWindow,
	TIMELINE_SAMPLE_RATE,
	textEndsWithSentencePunct,
	tokenizeLosslessPieces,
} from './timeline.ts'
import type { WorkspaceVault } from './vault.ts'
import { computeRawPcmEnergy, type IncrementalWavWriter } from './wavWriter.ts'

export const BATCH_WINDOW_DEADLINE_MS = 18_000
export const BATCH_TRANSIENT_RETRY_DELAY_MS = 1_200
export const BATCH_DIAR_WAIT_MAX_MS = 2_500
export const BATCH_BARRIER_MAX_WAIT_MS = 2_500
export const BATCH_LEFT_CONTEXT_SAMPLES = 1 * TIMELINE_SAMPLE_RATE // 1.0s
export const BATCH_RIGHT_CONTEXT_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 0.5s
export const BATCH_MAX_CHUNK_SAMPLES = 35 * TIMELINE_SAMPLE_RATE // 35s backfill/drain chunk cap
export const BATCH_DRAIN_BACKLOG_SAMPLES = 48 * TIMELINE_SAMPLE_RATE // 48s backlog preempt threshold
export const BATCH_DIAR_SWITCH_MIN_BUF_SAMPLES = 4 * TIMELINE_SAMPLE_RATE // 4s
export const BATCH_DIAR_SWITCH_SUSTAIN_SAMPLES = Math.round(0.8 * TIMELINE_SAMPLE_RATE) // 0.8s
export const BATCH_DIAR_SWITCH_LAG_SAMPLES = Math.round(1.0 * TIMELINE_SAMPLE_RATE) // 1.0s
export const BATCH_STREAM_PUNCT_MIN_BUF_SAMPLES = 8 * TIMELINE_SAMPLE_RATE // 8s
export const BATCH_STREAM_PUNCT_LAG_SAMPLES = Math.round(0.8 * TIMELINE_SAMPLE_RATE) // 0.8s
export const BATCH_LONG_PAUSE_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 500ms
export const BATCH_LONG_PAUSE_MIN_BUF_SAMPLES = 12 * TIMELINE_SAMPLE_RATE // 12s
export const BATCH_LONG_PAUSE_MIN_INTERVAL_SAMPLES = 6 * TIMELINE_SAMPLE_RATE // 6s
export const BATCH_ENERGY_VALLEY_LOOKBACK_SAMPLES = 3 * TIMELINE_SAMPLE_RATE // 3s

// Workflow A · Realtime Take 0 fast local admission cadence (6-13s, zero cloud Batch blocking)
export const REALTIME_DIAR_SWITCH_MIN_BUF_SAMPLES = 2 * TIMELINE_SAMPLE_RATE // 2s
export const REALTIME_PUNCT_MIN_BUF_SAMPLES = 6 * TIMELINE_SAMPLE_RATE // 6s
export const REALTIME_PUNCT_FAST_MIN_BUF_SAMPLES = 3 * TIMELINE_SAMPLE_RATE // 3s floor even for >= 24-char bursts
export const REALTIME_PUNCT_MIN_CHARS = 24
export const REALTIME_BREATH_PAUSE_SAMPLES = Math.round(0.45 * TIMELINE_SAMPLE_RATE) // 450ms
export const REALTIME_BREATH_PAUSE_MIN_BUF_SAMPLES = 7 * TIMELINE_SAMPLE_RATE // 7s
export const REALTIME_MAX_CHUNK_SAMPLES = 13 * TIMELINE_SAMPLE_RATE // 13s (~2-3 sentences)
export const REALTIME_ENERGY_VALLEY_LOOKBACK_SAMPLES = Math.round(2.5 * TIMELINE_SAMPLE_RATE)

// Workflow B1 · Async Batch Calibration cadence (20-28s windows cut MAI-2.5 calls ~65%)
export const CALIBRATION_BATCH_MIN_SPAN_SAMPLES = 20 * TIMELINE_SAMPLE_RATE // 20s
export const CALIBRATION_BATCH_MAX_SPAN_SAMPLES = 28 * TIMELINE_SAMPLE_RATE // 28s
export const CALIBRATION_SPEAKER_SWITCH_MIN_SPAN_SAMPLES = 10 * TIMELINE_SAMPLE_RATE // 10s
export const CALIBRATION_IDLE_SETTLE_MS = 6_500
export const CALIBRATION_MAX_WAIT_MS = 18_000
export const CALIBRATION_RETRY_BACKOFF_MS = 2_000
const CALIBRATION_PREV_TAIL_SAMPLES = Math.round(2.5 * TIMELINE_SAMPLE_RATE) // 2.5s prev-turn audio for Decision 2
const CALIBRATION_LEFT_CONTEXT_SAMPLES = Math.round(1.5 * TIMELINE_SAMPLE_RATE) // 1.5s MAI-2.5 left context

export const BATCH_DUAL_MIC_ATTACK_RMS = 0.015
export const BATCH_DUAL_MIC_HOLD_RMS = 0.008
export const BATCH_DUAL_MIC_PEAK_FLOOR = 0.04
export const BATCH_DUAL_MIC_PREROLL_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 0.5s
export const BATCH_DUAL_MIC_RELEASE_SILENCE_SAMPLES = Math.round(0.7 * TIMELINE_SAMPLE_RATE) // 0.7s
export const BATCH_VERIFIED_SILENCE_MAX_RMS = STRICT_SILENCE_MAX_RMS
export const BATCH_VERIFIED_SILENCE_MAX_PEAK = STRICT_SILENCE_MAX_PEAK
export const BATCH_EVICT_LOOKBACK_SAMPLES = 6 * TIMELINE_SAMPLE_RATE // 6s

const MAX_RETAINED_BINS = 1200
const MAX_RETAINED_ACTIVITY = 4096
const MAX_RETAINED_COVERAGE = 1024
const MAX_FALLBACK_CHUNKS = 240
const MAX_FALLBACK_CHARS = 12_000
const STAGE_MAX_GRAPHEMES = 160
const STAGE_MAX_AGE_MS = 15_000
const STAGE_PAUSE_GAP_SAMPLES = Math.round(0.45 * TIMELINE_SAMPLE_RATE) // 450ms visual breathing gap
const STAGE_PAUSE_GAP_MS = 450
const SENTENCE_PUNCT_ANY_RE = /[。！？.!?]/
const NORM_STRIP_RE = /[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g
const GENERIC_SPEAKER_PLACEHOLDER_RE = /^(?:远端|remote|我|me|未识别|未知|unknown|未区分)$/i
const LOCAL_BATCH_PROVIDER_IDS = new Set(['kiwy-batch-stt', 'kiwy', 'kiwy-batch'])

function isGenericSpeakerPlaceholder(label: string): boolean {
	return GENERIC_SPEAKER_PLACEHOLDER_RE.test(label.trim())
}

export interface LiveStageCaption {
	text: string
	confirmedText: string
	hypothesisText: string
	speakerHint: string | null
	startMs: number
	endMs: number
}

export type BatchTriggerReason =
	| 'drain'
	| 'dual_mic_burst'
	| 'diar_switch'
	| 'stream_punct'
	| 'long_pause'
	| 'max_cap'
	| 'muted'
	| 'silence'

export interface BatchTriggerDecision {
	triggerId: number
	reason: BatchTriggerReason
	loSample: number
	probeEnd: number
	sendLo: number
	forceCut: boolean
	isEndFlush: boolean
	zeroBlockOutcome?: 'muted' | 'silence'
}

export type CapturePhase = 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing'

export interface PublishFence {
	captureGeneration: number
	track: AudioTrack
	region: number
	requestId: number
	expectedWatermark: number
	allowedPhases: readonly CapturePhase[]
}

export interface TrackCommitProposal {
	fence: PublishFence
	loSample: number
	hiSample: number
	nextWatermark: number
	outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
	windowHash: string
	destinationPolicy: AudioDestinationPolicy
	calibrationStatus?: 'pending' | 'retrying' | 'done' | 'skipped_fenced' | 'failed'
	owner?: 'realtime_take0' | 'batch'
	admittedCutSample?: number
	plans: readonly PlannedBlockCommit[]
	diarSnapshot: DiarSnapshot | null
	committedSuffix: SeamTokenEvidence[]
	heldHead: SeamTokenEvidence[]
	committedDisplayText: string
	forcedCut: boolean
	triggerReason: BatchTriggerReason | 'realtime_take0' | 'fallback' | 'error'
	providerId?: string
	providerModel?: string
	latencyMs?: number
	audioMs?: number
	inputBytes?: number
	errorMessage?: string
	isDrain?: boolean
}

export interface AdmittedCalibrationRow extends CalibrationTargetTurn {
	windowKey: {
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
	}
	admittedAtMs: number
	retryCount: number
}

export interface PublishedWindowEvent {
	proposal: TrackCommitProposal
	deduplicated: boolean
	revision: number
	committedTurns: TranscriptTurn[]
	admittedRows: AdmittedCalibrationRow[]
	suppressedEchoTexts: string[]
	stageCaption: LiveStageCaption | null
}

export interface CalibratedTurnsEvent {
	track: AudioTrack
	revision: number
	updatedTurns: TranscriptTurn[]
	removedTurnIds: string[]
	allTurns: TranscriptTurn[]
	skippedTurnIds: string[]
	providerId: string
	providerModel: string
	latencyMs: number
	audioMs: number
	inputBytes: number
}

export function computeCaptureWindowHash(payload: {
	track: AudioTrack
	region: number
	loSample: number
	hiSample: number
	outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
	plans?: readonly PlannedBlockCommit[]
}): string {
	const canonical = JSON.stringify({
		track: payload.track,
		region: payload.region,
		loSample: payload.loSample,
		hiSample: payload.hiSample,
		outcome: payload.outcome,
		blocks: (payload.plans ?? []).map((p) => ({
			pcm: p.pcm,
			pieces: p.pieces,
			starts: p.relativeStarts.map((s) => ({
				at: s.at,
				voice: s.voice,
				speakerOverride: s.speakerOverride ?? null,
			})),
		})),
	})
	return createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

function normalizeDisplayMatch(text: string): string {
	return text.toLowerCase().replace(NORM_STRIP_RE, '')
}

function trimToMaxCharsFromRight(text: string, maxChars: number): string {
	const chars = Array.from(text)
	if (chars.length <= maxChars) return text
	return chars
		.slice(chars.length - maxChars)
		.join('')
		.trimStart()
}

function intersectSpans(spans: readonly SampleSpan[], lo: number, hi: number): SampleSpan[] {
	const out: SampleSpan[] = []
	for (const [sLo, sHi] of spans) {
		const cLo = Math.max(lo, sLo)
		const cHi = Math.min(hi, sHi)
		if (cHi > cLo) out.push([cLo, cHi])
	}
	return normalizeSpans(out)
}

interface StageChunk {
	text: string
	audioSample: number
	tsMs: number
}

function joinStageChunks(chunks: readonly StageChunk[]): string {
	let out = ''
	let prev: StageChunk | null = null
	for (const chunk of chunks) {
		const text = chunk.text.trim()
		if (!text) continue
		if (prev && out) {
			const prevChar = out[out.length - 1] ?? ''
			const nextChar = text[0] ?? ''
			const prevIsCjk = /[\u3400-\u9fff]/.test(prevChar)
			const nextIsCjk = /[\u3400-\u9fff]/.test(nextChar)
			const prevHasPunct = /[。！？.!?，,、;；:：…\s]$/.test(out)
			const audioGap =
				chunk.audioSample > 0 && prev.audioSample > 0 ? chunk.audioSample - prev.audioSample : -1
			const timeGapMs = chunk.tsMs - prev.tsMs
			const hasPauseGap =
				audioGap >= 0 ? audioGap >= STAGE_PAUSE_GAP_SAMPLES : timeGapMs >= STAGE_PAUSE_GAP_MS

			if (!prevHasPunct && prevIsCjk && nextIsCjk && hasPauseGap) {
				// Lightweight visual breathing gap for unpunctuated CJK streaming pauses (preview-only)
				out += '　'
			} else if (
				!prevHasPunct &&
				((/[A-Za-z0-9.,!?;:%)\]"']/.test(prevChar) && /[A-Za-z0-9($["']/.test(nextChar)) ||
					(/[A-Za-z0-9]/.test(prevChar) && nextIsCjk) ||
					(prevIsCjk && /[A-Za-z0-9]/.test(nextChar)))
			) {
				out += ' '
			}
		}
		out += text
		prev = chunk
	}
	return out.trim()
}

/**
 * Chunk-based display-only stage buffer for LiveCaptionStage.
 * - Never persists to SQLite; evicts whole older chunks when over budget (no char-by-char left jump).
 * - Inserts lightweight visual pause spacing for unpunctuated CJK gaps & CJK/Latin boundaries.
 * - Supports deterministic audio-sample eviction (`reconcileAdmittedThrough`) so repeated words are safe.
 */
export class LiveStageBuffer {
	private chunks: StageChunk[] = []
	private confirmedText = ''
	private hypothesisText = ''
	private speakerHint: string | null = null
	private startMs = 0
	private endMs = 0
	private updatedAtMs = 0
	private readonly maxGraphemes: number
	private readonly maxAgeMs: number

	constructor(options?: { maxGraphemes?: number; maxAgeMs?: number }) {
		this.maxGraphemes = options?.maxGraphemes ?? STAGE_MAX_GRAPHEMES
		this.maxAgeMs = options?.maxAgeMs ?? STAGE_MAX_AGE_MS
	}

	setSpeakerHint(speaker: string | null): void {
		const clean = speaker ? sanitizeSpeakerLabel(speaker) : ''
		this.speakerHint = clean || null
	}

	setHypothesis(
		text: string,
		nowMs: number,
		meta?: { speaker?: string; startMs?: number; endMs?: number },
	): void {
		this.hypothesisText = trimToMaxCharsFromRight(text.trim(), this.maxGraphemes)
		if (meta?.speaker?.trim()) {
			const cleanSpk = sanitizeSpeakerLabel(meta.speaker)
			if (cleanSpk && (!this.speakerHint || !isGenericSpeakerPlaceholder(cleanSpk))) {
				this.speakerHint = cleanSpk
			}
		}
		if (meta?.startMs !== undefined && !this.confirmedText) {
			this.startMs = Math.max(0, meta.startMs)
		}
		if (meta?.endMs !== undefined) {
			this.endMs = Math.max(this.startMs, meta.endMs)
		}
		if (this.hypothesisText) {
			this.updatedAtMs = nowMs
		}
	}

	pushStableDelta(
		delta: string,
		nowMs: number,
		meta?: { speaker?: string; startMs?: number; endMs?: number; audioSample?: number },
	): void {
		const clean = delta.replace(/\r\n/g, '\n').trim()
		if (!clean) return
		if (!this.confirmedText && meta?.startMs !== undefined) {
			this.startMs = Math.max(0, meta.startMs)
		}
		if (meta?.endMs !== undefined) {
			this.endMs = Math.max(this.startMs, meta.endMs)
		}
		if (meta?.speaker?.trim()) {
			const cleanSpk = sanitizeSpeakerLabel(meta.speaker)
			if (cleanSpk && (!this.speakerHint || !isGenericSpeakerPlaceholder(cleanSpk))) {
				this.speakerHint = cleanSpk
			}
		}
		this.chunks.push({
			text: clean,
			audioSample: Math.max(0, Math.round(meta?.audioSample ?? 0)),
			tsMs: nowMs,
		})
		// Evict whole oldest chunks when exceeding budget (never shift character-by-character from the left)
		let joined = joinStageChunks(this.chunks)
		while (this.chunks.length > 1 && Array.from(joined).length > this.maxGraphemes) {
			this.chunks.shift()
			joined = joinStageChunks(this.chunks)
		}
		this.confirmedText =
			Array.from(joined).length > this.maxGraphemes
				? trimToMaxCharsFromRight(joined, this.maxGraphemes)
				: joined
		this.hypothesisText = ''
		this.updatedAtMs = nowMs
	}

	/**
	 * Deterministic sample-based eviction when Realtime Take 0 admits [W, cutSample).
	 * Preserves any chunks spoken strictly after cutSample without substring collision on repeated phrases.
	 */
	reconcileAdmittedThrough(cutSample: number, nowMs: number): LiveStageCaption | null {
		const cutoff = Math.max(0, Math.round(cutSample))
		this.chunks = this.chunks.filter((c) => c.audioSample > cutoff)
		this.confirmedText = joinStageChunks(this.chunks)
		return this.getSnapshot(nowMs)
	}

	/**
	 * Conservatively strip settled Batch display text from the left of confirmedText,
	 * preserving any newer speech spoken after cut C (never clears repeated newer phrases via loose `includes`).
	 */
	reconcileCommitted(committedDisplayText: string, nowMs: number): LiveStageCaption | null {
		const committedNorm = normalizeDisplayMatch(committedDisplayText)
		if (committedNorm && this.confirmedText) {
			const curNorm = normalizeDisplayMatch(this.confirmedText)
			if (!curNorm || committedNorm.endsWith(curNorm)) {
				this.chunks = []
				this.confirmedText = ''
			} else {
				// Find longest prefix of confirmedText that matches a suffix of committedDisplayText
				const maxLen = Math.min(curNorm.length, committedNorm.length, 64)
				let overlap = 0
				for (let len = maxLen; len >= 2; len--) {
					if (committedNorm.endsWith(curNorm.slice(0, len))) {
						overlap = len
						break
					}
				}
				if (overlap > 0) {
					let consumed = 0
					let cutIdx = 0
					for (let i = 0; i < this.confirmedText.length; i++) {
						const chNorm = normalizeDisplayMatch(this.confirmedText[i]!)
						if (chNorm) consumed += chNorm.length
						cutIdx = i + 1
						if (consumed >= overlap) break
					}
					this.confirmedText = this.confirmedText.slice(cutIdx).trimStart()
					this.chunks = this.confirmedText
						? [{ text: this.confirmedText, audioSample: 0, tsMs: nowMs }]
						: []
				}
			}
		}
		return this.getSnapshot(nowMs)
	}

	clear(): void {
		this.chunks = []
		this.confirmedText = ''
		this.hypothesisText = ''
		this.updatedAtMs = 0
	}

	getSnapshot(nowMs: number): LiveStageCaption | null {
		if (
			this.confirmedText &&
			!this.hypothesisText &&
			this.updatedAtMs > 0 &&
			nowMs - this.updatedAtMs > this.maxAgeMs
		) {
			this.chunks = []
			this.confirmedText = ''
		}
		const confirmed = this.confirmedText.trim()
		const hyp = this.hypothesisText.trim()
		if (!confirmed && !hyp) return null
		const prevChar = confirmed[confirmed.length - 1] ?? ''
		const nextChar = hyp[0] ?? ''
		const sep =
			confirmed &&
			hyp &&
			((/[A-Za-z0-9.,!?;:]$/.test(prevChar) && /^[A-Za-z0-9]/.test(nextChar)) ||
				(/[A-Za-z0-9]$/.test(prevChar) && /[\u3400-\u9fff]/.test(nextChar)) ||
				(/[\u3400-\u9fff]$/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar)))
				? ' '
				: ''
		const combined = `${confirmed}${sep}${hyp}`.trim()
		return {
			text: combined,
			confirmedText: confirmed,
			hypothesisText: hyp,
			speakerHint: this.speakerHint,
			startMs: this.startMs,
			endMs: Math.max(this.startMs, this.endMs),
		}
	}
}

/**
 * Bounded fallback buffer of stable Streaming deltas tagged with (streamEpoch, receiptSample).
 * Tracks `droppedThroughSample` so evicting stale chunks before W NEVER poisons future windows.
 */
export class FallbackStreamBuffer {
	private chunks: FallbackStreamChunk[] = []
	private totalChars = 0
	private droppedThroughSample = -1

	push(text: string, receiptSample: number, streamEpoch: number): void {
		const clean = text.trim()
		if (!clean) return
		this.chunks.push({ text: clean, receiptSample: Math.max(0, receiptSample), streamEpoch })
		this.totalChars += clean.length
		while (this.chunks.length > MAX_FALLBACK_CHUNKS || this.totalChars > MAX_FALLBACK_CHARS) {
			const dropped = this.chunks.shift()
			if (dropped) {
				this.totalChars -= dropped.text.length
				this.droppedThroughSample = Math.max(this.droppedThroughSample, dropped.receiptSample)
			}
		}
	}

	hasOverflowed(loSample?: number): boolean {
		if (this.droppedThroughSample < 0) return false
		if (loSample === undefined) return true
		return this.droppedThroughSample >= loSample
	}

	peekRange(loSample: number, hiSample: number): FallbackStreamChunk[] {
		return this.chunks.filter((c) => c.receiptSample >= loSample && c.receiptSample <= hiSample)
	}

	discardThrough(sample: number): void {
		this.chunks = this.chunks.filter((c) => c.receiptSample > sample)
		this.totalChars = this.chunks.reduce((sum, c) => sum + c.text.length, 0)
		if (this.droppedThroughSample <= sample) {
			this.droppedThroughSample = -1
		}
	}

	clear(): void {
		this.chunks = []
		this.totalChars = 0
		this.droppedThroughSample = -1
	}
}

interface EnergyBin {
	lo: number
	hi: number
	rms: number
	peak: number
	voiced: boolean
}

/**
 * Per-track watermark & acoustic trigger state machine (zero I/O).
 * Maintains three monotonic cursors (writtenThrough / attemptedThrough / settledThrough),
 * authorized vs muted PCM spans, Kiwy diarCoveredSpans + observerEpoch, dual-mic burst gate,
 * S2+ trigger priority, and dynamic dominant script detection.
 */
export class TrackWatermarkBuffer {
	readonly track: AudioTrack
	region: number
	writtenThrough: number
	attemptedThrough: number
	settledThrough: number
	diarEnabled: boolean

	private authorizedSpans: SampleSpan[] = []
	private mutedSpans: SampleSpan[] = []
	private bins: EnergyBin[] = []
	private ambientFloorRms: number | undefined
	private lastProbeSample: number
	private triggerSeq = 0

	// Streaming punctuation hint
	private pendingPunctSample: number | null = null
	private streamTextAfterPunctSample: number | null = null

	// Dual-mic hysteresis burst state (unscaled normalized Int16 RMS)
	private micBurstActive = false
	private micBurstStartSample: number | null = null
	private micBurstSilenceStartSample: number | null = null
	private micBurstReadyEndSample: number | null = null

	// Kiwy diarization state (exact trackCapture.ts coverage-set & clean monotonic voice allocator)
	private diarObserverEpoch = 0
	private diarExpectedSeq = 1
	private diarLastHi = 0
	private diarCoveredSpans: SampleSpan[] = []
	private diarActivity: DiarActivity[] = []
	private diarAssignments = new Map<string, string | null>()
	private readonly diarEpochVoiceMap = new Map<string, string>()
	private readonly diarUsedVoices = new Set<string>()
	private readonly diarPrefixNextSeq = new Map<string, number>()
	private latestCleanSpeakerHint: { run: string; voice: string } | null = null
	private confirmedSpeaker: string | null = null
	private candidateSpeaker: { voice: string; startSample: number } | null = null
	private pendingDiarSwitchSample: number | null = null

	// Seam state for lossless watermark rollover
	committedSuffix: SeamTokenEvidence[] = []
	heldHead: SeamTokenEvidence[] = []

	// Dynamic bilingual hotword tracking
	completedWindows = 0
	private committedTextSample = ''

	constructor(options: {
		track: AudioTrack
		initialSample?: number
		initialRegion?: number
		diarEnabled?: boolean
	}) {
		this.track = options.track
		const start = Math.max(0, Math.round(options.initialSample ?? 0))
		this.region = Math.max(0, Math.round(options.initialRegion ?? 0))
		this.writtenThrough = start
		this.attemptedThrough = start
		this.settledThrough = start
		this.lastProbeSample = start
		this.diarLastHi = start
		this.diarEnabled = Boolean(options.diarEnabled)
	}

	syncCursor(sample: number): void {
		const s = Math.max(0, Math.round(sample))
		this.writtenThrough = Math.max(this.writtenThrough, s)
		this.attemptedThrough = Math.max(this.attemptedThrough, this.settledThrough)
	}

	restoreSettledWatermark(settledSample: number): void {
		const s = Math.max(0, Math.round(settledSample))
		this.settledThrough = Math.max(this.settledThrough, s)
		this.attemptedThrough = Math.max(this.attemptedThrough, this.settledThrough)
		this.lastProbeSample = Math.max(this.lastProbeSample, this.settledThrough)
	}

	setDiarizationEnabled(enabled: boolean): void {
		this.diarEnabled = enabled
	}

	advanceDiarObserverEpoch(): void {
		this.diarObserverEpoch += 1
		this.diarExpectedSeq = 1
		this.diarLastHi = this.writtenThrough
		this.latestCleanSpeakerHint = null
		this.candidateSpeaker = null
	}

	getCurrentSpeakerHint(): string | null {
		return this.latestCleanSpeakerHint?.voice ?? null
	}

	getDominantScript(): 'neutral' | 'zh' | 'en' {
		return detectDominantScript(this.committedTextSample)
	}

	recordCommittedText(text: string): void {
		if (!text.trim()) return
		this.completedWindows += 1
		this.committedTextSample = `${this.committedTextSample} ${text}`.slice(-4000)
	}

	restoreAuthorizedSpan(lo: number, hi: number): void {
		const a = Math.max(0, Math.round(lo))
		const b = Math.max(a, Math.round(hi))
		if (b <= a) return
		const last = this.authorizedSpans[this.authorizedSpans.length - 1]
		if (last && last[1] >= a && last[0] <= b) {
			this.authorizedSpans[this.authorizedSpans.length - 1] = [
				Math.min(last[0], a),
				Math.max(last[1], b),
			]
		} else {
			this.authorizedSpans.push([a, b])
			this.authorizedSpans.sort((x, y) => x[0] - y[0] || x[1] - y[1])
		}
	}

	/**
	 * Record an authorized (unmuted) PCM frame AFTER IncrementalWavWriter.appendPcm16 succeeded.
	 */
	pushAuthorizedPcm(pcm16: Int16Array, newWrittenThrough: number, mode: RecordingMode): void {
		if (pcm16.length === 0) return
		const hi = Math.max(this.writtenThrough, Math.round(newWrittenThrough))
		const lo = Math.max(0, hi - pcm16.length)
		this.writtenThrough = hi
		if (hi <= lo) return

		this.authorizedSpans.push([lo, hi])
		this.authorizedSpans = normalizeSpans(this.authorizedSpans)
		if (this.authorizedSpans.length > MAX_RETAINED_COVERAGE) {
			this.authorizedSpans.splice(0, this.authorizedSpans.length - MAX_RETAINED_COVERAGE)
		}

		const { rms, peak } = computeRawPcmEnergy(pcm16)
		if (rms > 0 && rms <= 0.014) {
			this.ambientFloorRms =
				this.ambientFloorRms === undefined ? rms : this.ambientFloorRms * 0.92 + rms * 0.08
		}
		const voiced = rms >= BATCH_DUAL_MIC_HOLD_RMS || peak >= BATCH_DUAL_MIC_PEAK_FLOOR
		this.bins.push({ lo, hi, rms, peak, voiced })
		if (this.bins.length > MAX_RETAINED_BINS) {
			this.bins.splice(0, this.bins.length - MAX_RETAINED_BINS)
		}

		// Dual-mic hysteresis burst gate (unscaled normalized Int16 RMS)
		if (this.track === 'mic' && mode === 'dual') {
			const isAttack = rms >= BATCH_DUAL_MIC_ATTACK_RMS || peak >= BATCH_DUAL_MIC_PEAK_FLOOR
			const isHold = rms >= BATCH_DUAL_MIC_HOLD_RMS || peak >= BATCH_DUAL_MIC_PEAK_FLOOR * 0.7
			if (!this.micBurstActive) {
				if (isAttack) {
					this.micBurstActive = true
					this.micBurstStartSample = Math.max(
						this.settledThrough,
						lo - BATCH_DUAL_MIC_PREROLL_SAMPLES,
					)
					this.micBurstSilenceStartSample = null
					this.micBurstReadyEndSample = null
				}
			} else if (isHold) {
				this.micBurstSilenceStartSample = null
			} else {
				if (this.micBurstSilenceStartSample === null) {
					this.micBurstSilenceStartSample = lo
				}
				if (hi - this.micBurstSilenceStartSample >= BATCH_DUAL_MIC_RELEASE_SILENCE_SAMPLES) {
					this.micBurstActive = false
					this.micBurstReadyEndSample = hi
					this.micBurstSilenceStartSample = null
				}
			}
		}
	}

	/**
	 * Record an input-muted span AFTER IncrementalWavWriter.appendZeroSilence succeeded.
	 * Intentionally excluded from authorizedSpans so muted audio is never sliced or sent.
	 */
	pushMutedZeroPcm(sampleCount: number, newWrittenThrough: number): void {
		if (sampleCount <= 0) return
		const hi = Math.max(this.writtenThrough, Math.round(newWrittenThrough))
		const lo = Math.max(0, hi - sampleCount)
		this.writtenThrough = hi
		if (hi <= lo) return
		const lastMuted = this.mutedSpans[this.mutedSpans.length - 1]
		if (lastMuted && lastMuted[1] === lo) {
			this.mutedSpans[this.mutedSpans.length - 1] = [lastMuted[0], hi]
		} else {
			this.mutedSpans.push([lo, hi])
		}
		this.bins.push({ lo, hi, rms: 0, peak: 0, voiced: false })
		if (this.bins.length > MAX_RETAINED_BINS) {
			this.bins.splice(0, this.bins.length - MAX_RETAINED_BINS)
		}
		if (this.micBurstActive) {
			this.micBurstActive = false
			this.micBurstReadyEndSample = lo > this.settledThrough ? lo : null
			this.micBurstSilenceStartSample = null
		}
	}

	private scopeVoiceToEpoch(rawVoice: string | null): string | null {
		const clean = rawVoice ? sanitizeSpeakerLabel(rawVoice) : ''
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

	/**
	 * Notify streaming text arrival for lightweight punctuation-trigger hint.
	 * Matches terminal punctuation anywhere inside the delta (not just trailing char).
	 */
	notifyStreamDelta(text: string): void {
		const clean = text.trim()
		if (!clean) return
		if (textEndsWithSentencePunct(clean) || SENTENCE_PUNCT_ANY_RE.test(clean)) {
			this.pendingPunctSample = this.writtenThrough
			this.streamTextAfterPunctSample = null
		} else if (this.pendingPunctSample !== null && this.streamTextAfterPunctSample === null) {
			this.streamTextAfterPunctSample = this.writtenThrough
		}
	}

	/**
	 * Ingest sample-indexed Kiwy diarization batch using the exact trackCapture.ts protocol:
	 * rejects out-of-order seq, hi > writtenThrough, overlapping replays; preserves forward gaps;
	 * accepts assignment-only lo === hi === diarLastHi.
	 */
	pushDiarBatch(batch: {
		seq?: number
		lo: number
		hi: number
		activity: readonly DiarActivity[]
		assignments: readonly DiarAssignment[]
	}): boolean {
		if (
			!Number.isFinite(batch.lo) ||
			!Number.isFinite(batch.hi) ||
			batch.lo < 0 ||
			batch.hi < batch.lo
		) {
			return false
		}
		const lo = Math.round(batch.lo)
		const hi = Math.round(batch.hi)
		if (batch.seq !== undefined) {
			if (!Number.isInteger(batch.seq) || batch.seq !== this.diarExpectedSeq) return false
		}
		if (hi > this.writtenThrough) return false

		if (hi === lo) {
			if (lo !== this.diarLastHi || batch.activity.length > 0) return false
		} else {
			if (lo < this.diarLastHi) return false
			for (const [aLo, aHi, run] of batch.activity) {
				if (
					!run ||
					!Number.isFinite(aLo) ||
					!Number.isFinite(aHi) ||
					Math.round(aHi) <= Math.round(aLo) ||
					Math.round(aLo) < lo ||
					Math.round(aHi) > hi
				) {
					return false
				}
			}
		}

		if (batch.seq !== undefined) this.diarExpectedSeq = batch.seq + 1
		if (hi > lo) {
			this.diarCoveredSpans.push([lo, hi])
			this.diarCoveredSpans = normalizeSpans(this.diarCoveredSpans)
			if (this.diarCoveredSpans.length > MAX_RETAINED_COVERAGE) {
				this.diarCoveredSpans.splice(0, this.diarCoveredSpans.length - MAX_RETAINED_COVERAGE)
			}
			this.diarLastHi = hi
		}

		const ns = (run: string) => `o${this.diarObserverEpoch}:${run}`
		for (const [run, voice] of batch.assignments) {
			if (!run) continue
			const namespaced = ns(run)
			const scopedVoice = this.scopeVoiceToEpoch(voice)
			this.diarAssignments.set(namespaced, scopedVoice)
			if (this.latestCleanSpeakerHint?.run === namespaced) {
				this.latestCleanSpeakerHint = scopedVoice ? { run: namespaced, voice: scopedVoice } : null
			}
		}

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
			if (nextPos <= curPos || activeRuns.size !== 1) continue
			const [onlyRun] = activeRuns
			if (!onlyRun) continue
			const assigned = this.diarAssignments.get(onlyRun) ?? null
			if (!assigned) continue
			this.latestCleanSpeakerHint = { run: onlyRun, voice: assigned }
			if (!this.confirmedSpeaker) {
				this.confirmedSpeaker = assigned
				this.candidateSpeaker = null
			} else if (assigned === this.confirmedSpeaker) {
				this.candidateSpeaker = null
			} else {
				if (!this.candidateSpeaker || this.candidateSpeaker.voice !== assigned) {
					this.candidateSpeaker = { voice: assigned, startSample: curPos }
				}
				if (nextPos - this.candidateSpeaker.startSample >= BATCH_DIAR_SWITCH_SUSTAIN_SAMPLES) {
					this.confirmedSpeaker = assigned
					this.pendingDiarSwitchSample = this.candidateSpeaker.startSample
					this.candidateSpeaker = null
				}
			}
		}

		if (this.diarActivity.length > MAX_RETAINED_ACTIVITY) {
			this.diarActivity.splice(0, this.diarActivity.length - MAX_RETAINED_ACTIVITY)
		}
		return true
	}

	/**
	 * True iff diarCoveredSpans covers [lo, hi) up to a 200ms end tolerance (honestly rejects forward gaps).
	 */
	isDiarCovered(lo: number, hi: number): boolean {
		if (!this.diarEnabled || hi <= lo) return true
		const targetHi = Math.max(lo, hi - Math.round(0.2 * TIMELINE_SAMPLE_RATE))
		if (targetHi <= lo) return true
		let cursor = lo
		for (const [cLo, cHi] of this.diarCoveredSpans) {
			if (cHi <= cursor) continue
			if (cLo > cursor + Math.round(0.2 * TIMELINE_SAMPLE_RATE)) return false
			cursor = Math.max(cursor, cHi)
			if (cursor >= targetHi) return true
		}
		return cursor >= targetHi
	}

	snapshotDiarForWindow(window: SampleSpan): DiarSnapshot {
		const [wLo, wHi] = window
		const covered: SampleSpan[] = []
		for (const [lo, hi] of this.diarCoveredSpans) {
			const cLo = Math.max(wLo, lo)
			const cHi = Math.min(wHi, hi)
			if (cHi > cLo) covered.push([cLo, cHi])
		}
		const activity: DiarActivity[] = []
		const referenced = new Set<string>()
		for (const [lo, hi, run] of this.diarActivity) {
			const aLo = Math.max(wLo, lo)
			const aHi = Math.min(wHi, hi)
			if (aHi > aLo) {
				activity.push([aLo, aHi, run])
				referenced.add(run)
			}
		}
		const assignments: DiarAssignment[] = []
		for (const run of referenced) {
			assignments.push([run, this.diarAssignments.get(run) ?? null])
		}
		return { covered, activity, assignments }
	}

	/**
	 * Inspect [lo, hi) against authorizedSpans strictly without crossing any muted gap:
	 * - If [lo, hi) has zero authorized overlap -> `{ kind: 'muted', end: hi }`
	 * - If [lo, authStart) is a leading muted gap -> `{ kind: 'muted', end: authStart }`
	 * - Otherwise returns the first contiguous authorized segment `[sendLo, segHi)` with
	 *   left context clamped strictly inside the same contiguous authorized span.
	 */
	inspectAuthorizedSegment(
		lo: number,
		hi: number,
		leftContextSamples: number,
	): { kind: 'muted'; end: number } | { kind: 'authorized'; sendLo: number; segHi: number } {
		// Never infer `muted` from missing historical evidence (e.g. crash-restart WAV tail):
		// ONLY explicit mutedSpans recorded by pushMutedZeroPcm may certify a span as muted.
		const overlappingMuted = intersectSpans(this.mutedSpans, lo, hi)
		if (overlappingMuted.length > 0) {
			const firstMuted = overlappingMuted[0]!
			if (firstMuted[0] <= lo) {
				return { kind: 'muted', end: Math.min(hi, firstMuted[1]) }
			}
			const segHi = Math.min(hi, firstMuted[0])
			let sendLo = Math.max(0, lo - leftContextSamples)
			for (const [, mHi] of this.mutedSpans) {
				if (mHi <= lo && mHi > sendLo) sendLo = mHi
			}
			return { kind: 'authorized', sendLo, segHi }
		}
		let sendLo = Math.max(0, lo - leftContextSamples)
		for (const [, mHi] of this.mutedSpans) {
			if (mHi <= lo && mHi > sendLo) sendLo = mHi
		}
		return { kind: 'authorized', sendLo, segHi: hi }
	}

	hasDiarSpeechActivity(lo: number, hi: number): boolean {
		if (!this.diarEnabled || hi <= lo || this.diarActivity.length === 0) return false
		let activeSamples = 0
		const minSpeechSamples = Math.round(0.2 * TIMELINE_SAMPLE_RATE)
		for (const [aLo, aHi] of this.diarActivity) {
			if (aHi <= lo || aLo >= hi) continue
			activeSamples += Math.min(hi, aHi) - Math.max(lo, aLo)
			if (activeSamples >= minSpeechSamples) return true
		}
		return false
	}

	isVerifiedSilence(lo: number, hi: number, mode: 'strict' | 'post_empty_asr' = 'strict'): boolean {
		if (hi <= lo) return true
		if (mode === 'strict' && this.hasDiarSpeechActivity(lo, hi)) return false
		const overlapping = this.bins.filter((b) => b.hi > lo && b.lo < hi)
		if (overlapping.length === 0) return false
		return isAcousticSilenceFromBins(overlapping, {
			mode,
			ambientFloorRms: this.ambientFloorRms,
		})
	}

	getTrailingSilenceDuration(endSample = this.writtenThrough): number {
		let silent = 0
		for (let i = this.bins.length - 1; i >= 0; i--) {
			const b = this.bins[i]!
			if (b.lo >= endSample) continue
			if (b.voiced) break
			silent += Math.min(b.hi, endSample) - b.lo
			if (silent >= BATCH_LONG_PAUSE_SAMPLES) return silent
		}
		return silent
	}

	consumePendingDiarSwitchIfReady(
		minBufSamples: number,
		capEnd = this.writtenThrough,
	): number | null {
		if (
			this.diarEnabled &&
			this.pendingDiarSwitchSample !== null &&
			this.pendingDiarSwitchSample - this.settledThrough >= minBufSamples &&
			capEnd >= this.pendingDiarSwitchSample
		) {
			const sw = this.pendingDiarSwitchSample
			this.pendingDiarSwitchSample = null
			return sw
		}
		return null
	}

	findLowestEnergyCutInTail(
		lo: number,
		hi: number,
		lookbackSamples = BATCH_ENERGY_VALLEY_LOOKBACK_SAMPLES,
	): number {
		const searchLo = Math.max(lo + TIMELINE_SAMPLE_RATE, hi - lookbackSamples)
		let bestSample = hi
		let bestRms = Number.POSITIVE_INFINITY
		for (const b of this.bins) {
			if (b.hi <= searchLo || b.lo >= hi) continue
			if (b.rms < bestRms) {
				bestRms = b.rms
				bestSample = Math.min(hi, b.hi)
			}
		}
		return bestSample
	}

	private findTrailingSilenceDuration(endSample: number): number {
		return this.getTrailingSilenceDuration(endSample)
	}

	/**
	 * Evaluate S2+ trigger priority against latest settledThrough (W).
	 * Returns null when nothing should fire yet.
	 */
	evaluateTrigger(options: {
		mode: RecordingMode
		drainUntilSample?: number
		isEndFlush?: boolean
		hasFallbackText?: boolean
		hasRealtimeText?: boolean
	}): BatchTriggerDecision | null {
		const W = this.settledThrough
		const capEnd =
			options.drainUntilSample !== undefined
				? Math.min(this.writtenThrough, Math.round(options.drainUntilSample))
				: this.writtenThrough
		if (capEnd <= W) return null

		const buildDecision = (
			reason: BatchTriggerReason,
			probeEnd: number,
			forceCut: boolean,
			isEndFlush: boolean,
		): BatchTriggerDecision | null => {
			const boundedEnd = Math.max(W + 1, Math.min(capEnd, probeEnd))
			if (boundedEnd <= W) return null
			const seg = this.inspectAuthorizedSegment(W, boundedEnd, BATCH_LEFT_CONTEXT_SAMPLES)
			if (seg.kind === 'muted') {
				return {
					triggerId: ++this.triggerSeq,
					reason: 'muted',
					loSample: W,
					probeEnd: seg.end,
					sendLo: W,
					forceCut: false,
					isEndFlush: isEndFlush && seg.end >= capEnd,
					zeroBlockOutcome: 'muted',
				}
			}
			const segEnd = seg.segHi
			const segIsFinal = isEndFlush && segEnd >= capEnd
			if (
				!options.hasFallbackText &&
				!options.hasRealtimeText &&
				this.isVerifiedSilence(W, segEnd)
			) {
				return {
					triggerId: ++this.triggerSeq,
					reason: 'silence',
					loSample: W,
					probeEnd: segEnd,
					sendLo: W,
					forceCut: false,
					isEndFlush: segIsFinal,
					zeroBlockOutcome: 'silence',
				}
			}
			return {
				triggerId: ++this.triggerSeq,
				reason,
				loSample: W,
				probeEnd: segEnd,
				sendLo: seg.sendLo,
				forceCut,
				isEndFlush: segIsFinal,
			}
		}

		// Priority 1: explicit lifecycle drain OR backlog >= 48s (chunked <= 35s, preempts all signals)
		if (options.drainUntilSample !== undefined) {
			const chunkEnd = Math.min(capEnd, W + BATCH_MAX_CHUNK_SAMPLES)
			const isFinalChunk = chunkEnd >= capEnd
			return buildDecision(
				'drain',
				chunkEnd,
				!isFinalChunk || capEnd - W >= BATCH_DRAIN_BACKLOG_SAMPLES,
				Boolean(options.isEndFlush && isFinalChunk),
			)
		}

		const bufSamples = capEnd - W
		if (bufSamples >= BATCH_DRAIN_BACKLOG_SAMPLES) {
			const chunkEnd = Math.min(capEnd, W + BATCH_MAX_CHUNK_SAMPLES)
			return buildDecision('drain', chunkEnd, true, false)
		}

		// Dual-mic burst gate (dedicated local mic in dual mode)
		if (this.track === 'mic' && options.mode === 'dual') {
			if (this.micBurstReadyEndSample !== null && this.micBurstReadyEndSample > W) {
				const end = Math.min(capEnd, this.micBurstReadyEndSample)
				this.micBurstReadyEndSample = null
				return buildDecision('dual_mic_burst', end, false, false)
			}
			if (this.micBurstActive && bufSamples >= BATCH_MAX_CHUNK_SAMPLES) {
				return buildDecision('max_cap', this.findLowestEnergyCutInTail(W, capEnd), false, false)
			}
			// Advance quiet dual-mic stretches as verified silence every 12s so W never drifts
			if (!this.micBurstActive && bufSamples >= 12 * TIMELINE_SAMPLE_RATE) {
				const seg = this.inspectAuthorizedSegment(W, capEnd, 0)
				if (seg.kind === 'muted') {
					return buildDecision('muted', seg.end, false, false)
				}
				if (this.isVerifiedSilence(W, seg.segHi)) {
					return buildDecision('silence', seg.segHi, false, false)
				}
			}
			return null
		}

		// Priority 2: Kiwy stable speaker switch (>= 1s sustain + 1.2s lag, switch - W >= 5s)
		if (
			this.diarEnabled &&
			this.pendingDiarSwitchSample !== null &&
			this.pendingDiarSwitchSample - W >= BATCH_DIAR_SWITCH_MIN_BUF_SAMPLES &&
			capEnd - this.pendingDiarSwitchSample >= BATCH_DIAR_SWITCH_LAG_SAMPLES
		) {
			this.pendingDiarSwitchSample = null
			return buildDecision('diar_switch', capEnd, false, false)
		}

		// Priority 3: Streaming terminal punctuation + >= 1.2s newer content, punct - W >= 12s
		if (
			this.pendingPunctSample !== null &&
			this.pendingPunctSample - W >= BATCH_STREAM_PUNCT_MIN_BUF_SAMPLES &&
			this.streamTextAfterPunctSample !== null &&
			capEnd - this.pendingPunctSample >= BATCH_STREAM_PUNCT_LAG_SAMPLES
		) {
			this.pendingPunctSample = null
			this.streamTextAfterPunctSample = null
			return buildDecision('stream_punct', capEnd, false, false)
		}

		// Priority 4: Acoustic long pause >= 800ms, buf >= 22s, >= 10s since last probe
		if (
			bufSamples >= BATCH_LONG_PAUSE_MIN_BUF_SAMPLES &&
			capEnd - this.lastProbeSample >= BATCH_LONG_PAUSE_MIN_INTERVAL_SAMPLES &&
			this.findTrailingSilenceDuration(capEnd) >= BATCH_LONG_PAUSE_SAMPLES
		) {
			return buildDecision('long_pause', capEnd, false, false)
		}

		// Priority 5: Regular cap >= 35s aligned to lowest-energy valley in trailing 3s
		// Guard against zero-progress spin after a 'hold' by requiring >= 2s new audio past lastProbeSample
		if (
			bufSamples >= BATCH_MAX_CHUNK_SAMPLES &&
			(this.lastProbeSample <= W || capEnd - this.lastProbeSample >= 2 * TIMELINE_SAMPLE_RATE)
		) {
			return buildDecision('max_cap', this.findLowestEnergyCutInTail(W, capEnd), false, false)
		}

		return null
	}

	markAttempted(probeEnd: number): void {
		this.attemptedThrough = Math.max(this.attemptedThrough, probeEnd)
		this.lastProbeSample = Math.max(this.lastProbeSample, probeEnd)
	}

	/**
	 * Advance settledThrough ONLY after SQLite transaction commit succeeds; evict old memory bins.
	 */
	commitSettled(options: {
		nextWatermark: number
		committedSuffix?: SeamTokenEvidence[]
		heldHead?: SeamTokenEvidence[]
		committedDisplayText?: string
	}): void {
		const nextW = Math.max(this.settledThrough, Math.round(options.nextWatermark))
		this.settledThrough = nextW
		this.attemptedThrough = Math.max(this.attemptedThrough, nextW)
		if (options.committedSuffix) this.committedSuffix = options.committedSuffix
		if (options.heldHead) this.heldHead = options.heldHead
		if (options.committedDisplayText) this.recordCommittedText(options.committedDisplayText)

		if (this.pendingPunctSample !== null && this.pendingPunctSample <= nextW) {
			this.pendingPunctSample = null
			this.streamTextAfterPunctSample = null
		}
		if (this.pendingDiarSwitchSample !== null && this.pendingDiarSwitchSample <= nextW) {
			this.pendingDiarSwitchSample = null
		}
		if (this.micBurstReadyEndSample !== null && this.micBurstReadyEndSample <= nextW) {
			this.micBurstReadyEndSample = null
		}

		const evictBefore = Math.max(0, this.settledThrough - BATCH_EVICT_LOOKBACK_SAMPLES)
		if (this.bins.length > 32) {
			this.bins = this.bins.filter((b) => b.hi > evictBefore)
		}
		if (this.diarActivity.length > 64) {
			this.diarActivity = this.diarActivity.filter(([, hi]) => hi > evictBefore)
		}
		if (this.diarCoveredSpans.length > 64) {
			this.diarCoveredSpans = this.diarCoveredSpans.filter(([, hi]) => hi > evictBefore)
		}
		if (this.authorizedSpans.length > 64) {
			this.authorizedSpans = this.authorizedSpans.filter(([, hi]) => hi > evictBefore)
		}
		if (this.mutedSpans.length > 64) {
			this.mutedSpans = this.mutedSpans.filter(([, hi]) => hi > evictBefore)
		}
	}

	openNextRegion(): void {
		this.region += 1
		this.committedSuffix = []
		this.heldHead = []
		this.pendingPunctSample = null
		this.streamTextAfterPunctSample = null
		this.pendingDiarSwitchSample = null
		this.micBurstActive = false
		this.micBurstStartSample = null
		this.micBurstSilenceStartSample = null
		this.micBurstReadyEndSample = null
		this.confirmedSpeaker = null
		this.candidateSpeaker = null
	}
}

interface PendingBarrierEntry {
	proposal: TrackCommitProposal
	enqueuedAtMs: number
	resolve: (event: PublishedWindowEvent | null) => void
	reject: (err: unknown) => void
}

/**
 * Single per-meeting TimelinePublisher.
 * Enforces 7-tuple fence, <= 2.5s cross-track reorder barrier (tie-break remote < mic),
 * and atomic SQLite publication via vault.publishLiveBatchWindow / recordCaptureJournalOutcome.
 */
export class TimelinePublisher {
	private readonly meetingId: string
	private readonly vault: WorkspaceVault
	private readonly getMode: () => RecordingMode
	private readonly isFenceValid: (fence: PublishFence) => boolean
	private readonly getBuffer: (track: AudioTrack) => TrackWatermarkBuffer
	private readonly getStage: (track: AudioTrack) => LiveStageBuffer
	private readonly resolveSpeaker: (info: {
		track: AudioTrack
		voice: string | null
		speakerOverride?: string
	}) => string
	private readonly isEchoBlock: (info: {
		track: AudioTrack
		text: string
		startMs: number
		endMs: number
	}) => boolean
	private readonly onPublished: (event: PublishedWindowEvent) => void
	private readonly barrierMaxWaitMs: number
	private readonly now: () => number

	private readonly activeInFlightLo: Record<AudioTrack, number | null> = {
		mic: null,
		remote: null,
	}
	private pending: PendingBarrierEntry[] = []
	private barrierTimer: ReturnType<typeof setTimeout> | null = null
	private draining = false

	constructor(options: {
		meetingId: string
		vault: WorkspaceVault
		getMode: () => RecordingMode
		isFenceValid: (fence: PublishFence) => boolean
		getBuffer: (track: AudioTrack) => TrackWatermarkBuffer
		getStage: (track: AudioTrack) => LiveStageBuffer
		resolveSpeaker: (info: {
			track: AudioTrack
			voice: string | null
			speakerOverride?: string
		}) => string
		isEchoBlock: (info: {
			track: AudioTrack
			text: string
			startMs: number
			endMs: number
		}) => boolean
		onPublished: (event: PublishedWindowEvent) => void
		barrierMaxWaitMs?: number
		now?: () => number
	}) {
		this.meetingId = options.meetingId
		this.vault = options.vault
		this.getMode = options.getMode
		this.isFenceValid = options.isFenceValid
		this.getBuffer = options.getBuffer
		this.getStage = options.getStage
		this.resolveSpeaker = options.resolveSpeaker
		this.isEchoBlock = options.isEchoBlock
		this.onPublished = options.onPublished
		this.barrierMaxWaitMs = options.barrierMaxWaitMs ?? BATCH_BARRIER_MAX_WAIT_MS
		this.now = options.now ?? (() => Date.now())
	}

	markTrackInFlight(track: AudioTrack, loSample: number | null): void {
		this.activeInFlightLo[track] = loSample
		if (loSample === null) {
			this.flushEligible(false)
		}
	}

	enqueue(proposal: TrackCommitProposal): Promise<PublishedWindowEvent | null> {
		return new Promise((resolve, reject) => {
			this.pending.push({
				proposal,
				enqueuedAtMs: this.now(),
				resolve,
				reject,
			})
			this.flushEligible(Boolean(proposal.isDrain))
		})
	}

	flushAll(): void {
		this.clearBarrierTimer()
		this.flushEligible(true)
	}

	dispose(): void {
		this.clearBarrierTimer()
		while (this.pending.length > 0) {
			const item = this.pending.shift()!
			item.resolve(null)
		}
	}

	private clearBarrierTimer(): void {
		if (this.barrierTimer) {
			clearTimeout(this.barrierTimer)
			this.barrierTimer = null
		}
	}

	private shouldHoldForOppositeTrack(entry: PendingBarrierEntry, nowMs: number): boolean {
		if (this.getMode() !== 'dual') return false
		if (entry.proposal.isDrain) return false
		if (nowMs - entry.enqueuedAtMs >= this.barrierMaxWaitMs) return false
		const track = entry.proposal.fence.track
		const other: AudioTrack = track === 'mic' ? 'remote' : 'mic'
		const otherLo = this.activeInFlightLo[other]
		if (otherLo === null) return false
		// Hold if opposite track has an earlier window in flight (tie-break: remote < mic)
		return (
			otherLo < entry.proposal.loSample ||
			(otherLo === entry.proposal.loSample && other === 'remote')
		)
	}

	private flushEligible(forceAll: boolean): void {
		if (this.draining) return
		this.draining = true
		try {
			while (this.pending.length > 0) {
				// Sort strictly by chronological start sample, tie-break remote < mic
				this.pending.sort(
					(a, b) =>
						a.proposal.loSample - b.proposal.loSample ||
						(a.proposal.fence.track === b.proposal.fence.track
							? a.proposal.fence.requestId - b.proposal.fence.requestId
							: a.proposal.fence.track === 'remote'
								? -1
								: 1),
				)
				const nowMs = this.now()
				const head = this.pending[0]!
				if (!forceAll && this.shouldHoldForOppositeTrack(head, nowMs)) {
					const waitMs = Math.max(10, this.barrierMaxWaitMs - (nowMs - head.enqueuedAtMs))
					this.clearBarrierTimer()
					this.barrierTimer = setTimeout(() => {
						this.barrierTimer = null
						this.flushEligible(false)
					}, waitMs)
					this.barrierTimer.unref?.()
					break
				}
				this.pending.shift()
				try {
					const event = this.publishNow(head.proposal)
					head.resolve(event)
				} catch (err) {
					head.reject(err)
				}
			}
			if (this.pending.length === 0) {
				this.clearBarrierTimer()
			}
		} finally {
			this.draining = false
		}
	}

	private publishNow(proposal: TrackCommitProposal): PublishedWindowEvent | null {
		if (!this.isFenceValid(proposal.fence)) {
			return null
		}
		const track = proposal.fence.track
		const buf = this.getBuffer(track)
		const stage = this.getStage(track)
		const nowMs = this.now()

		if (proposal.outcome === 'committed' && proposal.plans.length > 0) {
			const res = this.vault.publishLiveBatchWindow(this.meetingId, {
				track,
				region: proposal.fence.region,
				loSample: proposal.loSample,
				hiSample: proposal.hiSample,
				windowHash: proposal.windowHash,
				settledToSample: proposal.nextWatermark,
				destinationPolicy: proposal.destinationPolicy,
				calibrationStatus: proposal.calibrationStatus ?? 'done',
				owner: proposal.owner ?? 'batch',
				plans: proposal.plans,
				diarSnapshot: proposal.diarSnapshot,
				deferDerived: true,
				resolveSpeaker: this.resolveSpeaker,
				isEchoBlock: this.isEchoBlock,
			})
			buf.commitSettled({
				nextWatermark: proposal.nextWatermark,
				committedSuffix: proposal.committedSuffix,
				heldHead: proposal.heldHead,
				committedDisplayText: proposal.committedDisplayText,
			})
			const stageCaption =
				proposal.admittedCutSample !== undefined
					? stage.reconcileAdmittedThrough(proposal.admittedCutSample, nowMs)
					: stage.reconcileCommitted(proposal.committedDisplayText, nowMs)
			const admittedRows: AdmittedCalibrationRow[] = res.admittedRows.map((row) => ({
				...row,
				windowKey: {
					track,
					region: proposal.fence.region,
					loSample: proposal.loSample,
					hiSample: proposal.hiSample,
				},
				admittedAtMs: nowMs,
				retryCount: 0,
			}))
			const event: PublishedWindowEvent = {
				proposal,
				deduplicated: res.deduplicated,
				revision: res.revision,
				committedTurns: res.committedTurns,
				admittedRows,
				suppressedEchoTexts: res.suppressedEchoTexts,
				stageCaption,
			}
			if (!res.deduplicated) {
				this.onPublished(event)
			}
			return event
		}

		// Zero-block journal outcome: silence, muted, or unresolved gap
		const outcome: 'silence' | 'muted' | 'unresolved' =
			proposal.outcome === 'committed' ? 'silence' : proposal.outcome
		const res = this.vault.recordCaptureJournalOutcome(this.meetingId, {
			track,
			region: proposal.fence.region,
			loSample: proposal.loSample,
			hiSample: proposal.hiSample,
			windowHash: proposal.windowHash,
			outcome,
			settledToSample: proposal.nextWatermark,
			destinationPolicy: proposal.destinationPolicy,
		})
		buf.commitSettled({
			nextWatermark: proposal.nextWatermark,
			committedSuffix: proposal.committedSuffix,
			heldHead: proposal.heldHead,
		})
		if (outcome === 'silence' || outcome === 'muted') {
			stage.clear()
		}
		const event: PublishedWindowEvent = {
			proposal: { ...proposal, outcome },
			deduplicated: res.deduplicated,
			revision: 0,
			committedTurns: [],
			admittedRows: [],
			suppressedEchoTexts: [],
			stageCaption: stage.getSnapshot(nowMs),
		}
		if (!res.deduplicated) {
			this.onPublished(event)
		}
		return event
	}
}

export type LiveBatchProvider = Pick<SttProvider, 'id' | 'modelName'> & {
	transcribeBuffer: NonNullable<SttProvider['transcribeBuffer']>
}

export interface MeetingBatchCoordinatorOptions {
	meetingId: string
	vault: WorkspaceVault
	captureGeneration: number
	getMode: () => RecordingMode
	getPhase: () => CapturePhase
	isDiscarded: () => boolean
	getDestinationPolicy: () => AudioDestinationPolicy
	getBatchProvider: () => LiveBatchProvider | null
	getDecision2Client?: () => Decision2Client | null
	getLiteralCleanupClient?: () => LiteralCleanupClient | null
	getWavWriter: (track: AudioTrack) => IncrementalWavWriter | null
	getHotwordsBase: () => {
		rawTerms: readonly string[]
		attendeeNames: readonly string[]
	}
	resolveSpeaker: (info: {
		track: AudioTrack
		voice: string | null
		speakerOverride?: string
	}) => string
	isEchoBlock: (info: {
		track: AudioTrack
		text: string
		startMs: number
		endMs: number
	}) => boolean
	onPublished: (event: PublishedWindowEvent) => void
	onCalibrated?: (event: CalibratedTurnsEvent) => void
	onCalibrationSkipped?: (info: { track: AudioTrack; turnIds: string[] }) => void
	onCalibrationState?: (info: {
		track: AudioTrack
		turnIds: string[]
		status: 'calibrating' | 'calibrated' | 'draft'
	}) => void
	onDecision2Usage?: (info: {
		model: string
		inputTokens: number
		inputBytes: number
		latencyMs: number
		status: 'ok' | 'error'
	}) => void
	onLiteralCleanupUsage?: (info: {
		model: string
		inputTokens: number
		outputTokens: number
		latencyMs: number
		status: 'ok' | 'error'
	}) => void
	onTelemetry?: (info: {
		id?: string
		kind?: 'batch' | 'decision'
		status: 'running' | 'ok' | 'fallback' | 'error'
		label: string
		detail?: string
		model?: string
		latencyMs?: number
	}) => string | undefined
	initialSamples?: Partial<Record<AudioTrack, number>>
	initialRegions?: Partial<Record<AudioTrack, number>>
	passiveCalibrationOnly?: boolean
	batchDeadlineMs?: number
	diarWaitMaxMs?: number
	barrierMaxWaitMs?: number
	now?: () => number
}

/**
 * Coordinates per-track WatermarkBuffers, LiveStageBuffers, FallbackStreamBuffers,
 * open-WAV pread, serial per-track Batch HTTP with cooldown/Retry-After, Kiwy D-coverage gating,
 * bounded drain on pause/modeSwitch/stop, and the single per-meeting TimelinePublisher.
 */
export class MeetingBatchCoordinator {
	readonly meetingId: string
	readonly captureGeneration: number
	readonly buffers: Record<AudioTrack, TrackWatermarkBuffer>
	readonly stages: Record<AudioTrack, LiveStageBuffer>
	readonly fallbacks: Record<AudioTrack, FallbackStreamBuffer>
	readonly publisher: TimelinePublisher

	private readonly opts: MeetingBatchCoordinatorOptions
	private readonly batchDeadlineMs: number
	private readonly diarWaitMaxMs: number
	private readonly now: () => number

	private requestSeq = 0
	private readonly inFlight: Record<AudioTrack, Promise<void> | null> = {
		mic: null,
		remote: null,
	}
	private readonly regionAborts: Record<AudioTrack, AbortController> = {
		mic: new AbortController(),
		remote: new AbortController(),
	}
	private readonly diarWaiters: Record<AudioTrack, Set<() => void>> = {
		mic: new Set(),
		remote: new Set(),
	}
	// Workflow A · Per-track realtime streaming segment queue (zero Batch HTTP blocking)
	private readonly realtimeStreams: Record<
		AudioTrack,
		Array<{ text: string; audioSample: number; streamEpoch: number }>
	> = {
		mic: [],
		remote: [],
	}
	private readonly realtimeAdmitting: Record<AudioTrack, boolean> = {
		mic: false,
		remote: false,
	}
	private readonly realtimeAdmitPromise: Record<AudioTrack, Promise<void> | null> = {
		mic: null,
		remote: null,
	}
	private readonly sawStreamingOnTrack: Record<AudioTrack, boolean> = {
		mic: false,
		remote: false,
	}
	private readonly backfillStreamYieldTimers: Record<
		AudioTrack,
		ReturnType<typeof setTimeout> | null
	> = {
		mic: null,
		remote: null,
	}
	private readonly backfillPreempted: Record<AudioTrack, boolean> = {
		mic: false,
		remote: false,
	}
	// Workflow B1 · Per-track async Batch calibration queue (non-blocking background lane)
	private readonly pendingCalibrations: Record<AudioTrack, AdmittedCalibrationRow[]> = {
		mic: [],
		remote: [],
	}
	private readonly calibratingTurnIds: Record<AudioTrack, Set<string>> = {
		mic: new Set(),
		remote: new Set(),
	}
	private readonly calibrationInFlight: Record<AudioTrack, Promise<void> | null> = {
		mic: null,
		remote: null,
	}
	private readonly calibrationQueueFirstQueuedAt: Record<AudioTrack, number> = {
		mic: 0,
		remote: 0,
	}
	private readonly calibrationAborts: Record<AudioTrack, AbortController | null> = {
		mic: null,
		remote: null,
	}
	private readonly calibrationTimers: Record<AudioTrack, ReturnType<typeof setTimeout> | null> = {
		mic: null,
		remote: null,
	}
	private readonly calibrationCommittedSuffix: Record<AudioTrack, SeamTokenEvidence[]> = {
		mic: [],
		remote: [],
	}
	private readonly calibrationHeldHead: Record<AudioTrack, SeamTokenEvidence[]> = {
		mic: [],
		remote: [],
	}
	private readonly calibrationAuthWatermark: Record<AudioTrack, number | null> = {
		mic: null,
		remote: null,
	}
	private readonly calibrationAuthRegion: Record<AudioTrack, number | null> = {
		mic: null,
		remote: null,
	}
	private readonly calibrationPrevTurn: Record<AudioTrack, PreviousAuthoritativeTurnState | null> =
		{
			mic: null,
			remote: null,
		}
	private readonly activeCalibrationBatchLo: Record<AudioTrack, number | null> = {
		mic: null,
		remote: null,
	}
	private readonly nonTake0Frontiers: Record<
		AudioTrack,
		Array<{
			region: number
			loSample: number
			hiSample: number
			committedSuffix: SeamTokenEvidence[]
		}>
	> = {
		mic: [],
		remote: [],
	}
	private drainingCalibration = false
	private cooldownUntilMs = 0
	private consecutiveErrors = 0
	private authDisabled = false
	private recoveryProbeInFlight = false
	private disposed = false

	constructor(options: MeetingBatchCoordinatorOptions) {
		this.opts = options
		this.meetingId = options.meetingId
		this.captureGeneration = options.captureGeneration
		this.batchDeadlineMs = options.batchDeadlineMs ?? BATCH_WINDOW_DEADLINE_MS
		this.diarWaitMaxMs = options.diarWaitMaxMs ?? BATCH_DIAR_WAIT_MAX_MS
		this.now = options.now ?? (() => Date.now())

		const journalState = options.vault.getCaptureJournalState(options.meetingId)
		const needsLegacyBlockRecovery =
			!options.passiveCalibrationOnly &&
			options.vault.getMaxMediaBlockSeq(options.meetingId) > 0 &&
			(journalState.allSpansByTrack.mic.length === 0 ||
				journalState.allSpansByTrack.remote.length === 0)
		const legacyTimelineBlocks = needsLegacyBlockRecovery
			? options.vault.loadMeetingTimeline(options.meetingId).blocks
			: []
		const initTrack = (track: AudioTrack, initialWav: number, initialRegion: number) => {
			if (options.passiveCalibrationOnly) {
				const settled = journalState.settledThrough[track]
				const buf = new TrackWatermarkBuffer({
					track,
					initialSample: settled,
					initialRegion,
				})
				if (initialWav > buf.writtenThrough) {
					buf.syncCursor(initialWav)
				}
				if (settled > 0) {
					buf.restoreAuthorizedSpan(0, settled)
				}
				return buf
			}
			// If legacy pre-journal MediaBlocks exist on this track, register ONLY their exact PCM spans
			// as local_only committed rows (never skipping or upgrading unaccounted WAV tails!).
			const trackExistingSpans: SampleSpan[] = [...journalState.allSpansByTrack[track]]
			if (legacyTimelineBlocks.length > 0 && trackExistingSpans.length === 0) {
				const rawLegacy = legacyTimelineBlocks
					.filter((b) => b.track === track && b.pcm[1] > b.pcm[0])
					.map((b): SampleSpan => [b.pcm[0], b.pcm[1]])
					.sort((a, b) => a[0] - b[0] || a[1] - b[1])
				const mergedLegacy: Array<[number, number]> = []
				for (const [lo, hi] of rawLegacy) {
					const prev = mergedLegacy[mergedLegacy.length - 1]
					if (prev && lo <= prev[1]) {
						prev[1] = Math.max(prev[1], hi)
					} else {
						mergedLegacy.push([lo, hi])
					}
				}
				for (const [lLo, lHi] of mergedLegacy) {
					options.vault.recordCaptureJournalOutcome(options.meetingId, {
						track,
						region: initialRegion,
						loSample: lLo,
						hiSample: lHi,
						windowHash: computeCaptureWindowHash({
							track,
							region: initialRegion,
							loSample: lLo,
							hiSample: lHi,
							outcome: 'committed',
						}),
						outcome: 'committed',
						settledToSample: lHi,
						destinationPolicy: 'local_only',
						calibrationStatus: 'done',
						owner: 'realtime_take0',
					})
					trackExistingSpans.push([lLo, lHi])
				}
			}

			// Compute exact set-complement of [0, initialWav) minus ALL existing journal spans on `track`.
			// Legacy/unknown pre-journal gaps remain `local_only` fail-closed, whereas a pause/restart tail
			// on a meeting that ALREADY holds positive `cloud_allowed` journal coverage (and zero `local_only`
			// policy) inherits `cloud_allowed` so resuming NEVER poisons subsequent B1 calibration windows.
			if (initialWav > 0) {
				const hasPriorCloudCoverage =
					!journalState.hasLocalOnlyPolicy &&
					!options.vault.hasMeetingLocalOnlyPolicy(options.meetingId) &&
					options.getDestinationPolicy() === 'cloud_allowed' &&
					journalState.allSpansByTrack[track].length > 0
				const gapDestinationPolicy: AudioDestinationPolicy = hasPriorCloudCoverage
					? 'cloud_allowed'
					: 'local_only'
				const existingSpans = [...trackExistingSpans].sort((a, b) => a[0] - b[0] || a[1] - b[1])
				const missingGaps: SampleSpan[] = []
				let cursor = 0
				for (const [sLo, sHi] of existingSpans) {
					if (sLo >= initialWav) break
					if (sLo > cursor) {
						missingGaps.push([cursor, Math.min(sLo, initialWav)])
					}
					if (sHi > cursor) cursor = Math.min(sHi, initialWav)
				}
				if (cursor < initialWav) {
					missingGaps.push([cursor, initialWav])
				}
				for (const [gLo, gHi] of missingGaps) {
					options.vault.recordCaptureJournalOutcome(options.meetingId, {
						track,
						region: initialRegion,
						loSample: gLo,
						hiSample: gHi,
						windowHash: computeCaptureWindowHash({
							track,
							region: initialRegion,
							loSample: gLo,
							hiSample: gHi,
							outcome: 'unresolved',
						}),
						outcome: 'unresolved',
						settledToSample: gHi,
						destinationPolicy: gapDestinationPolicy,
					})
				}
			}

			// Re-read authoritative contiguous settledThrough strictly from persisted journal
			const updatedJournal = options.vault.getCaptureJournalState(options.meetingId)
			const settled = updatedJournal.settledThrough[track]
			const buf = new TrackWatermarkBuffer({
				track,
				initialSample: settled,
				initialRegion,
			})
			if (initialWav > buf.writtenThrough) {
				buf.syncCursor(initialWav)
			}
			if (settled > 0) {
				buf.restoreAuthorizedSpan(0, settled)
			}
			return buf
		}

		this.buffers = {
			mic: initTrack('mic', options.initialSamples?.mic ?? 0, options.initialRegions?.mic ?? 0),
			remote: initTrack(
				'remote',
				options.initialSamples?.remote ?? 0,
				options.initialRegions?.remote ?? 0,
			),
		}
		this.stages = {
			mic: new LiveStageBuffer(),
			remote: new LiveStageBuffer(),
		}
		this.fallbacks = {
			mic: new FallbackStreamBuffer(),
			remote: new FallbackStreamBuffer(),
		}

		this.publisher = new TimelinePublisher({
			meetingId: options.meetingId,
			vault: options.vault,
			getMode: options.getMode,
			isFenceValid: (fence) => this.checkFence(fence),
			getBuffer: (track) => this.buffers[track],
			getStage: (track) => this.stages[track],
			resolveSpeaker: options.resolveSpeaker,
			isEchoBlock: options.isEchoBlock,
			onPublished: (event) => {
				options.onPublished(event)
				if (event.deduplicated) return
				const tr = event.proposal.fence.track
				if (
					event.proposal.owner === 'realtime_take0' &&
					event.proposal.calibrationStatus === 'pending' &&
					event.admittedRows.length > 0
				) {
					if (this.pendingCalibrations[tr].length === 0) {
						this.calibrationQueueFirstQueuedAt[tr] = this.now()
					}
					this.pendingCalibrations[tr].push(...event.admittedRows)
					this.maybeScheduleCalibration(tr)
				} else if (event.proposal.owner !== 'realtime_take0') {
					// Queue non-Take-0 settlements in order and ONLY advance B1 frontier once all
					// earlier Take 0 drafts on this track have finished calibrating (never jump over drafts!).
					this.nonTake0Frontiers[tr].push({
						region: event.proposal.fence.region,
						loSample: event.proposal.loSample,
						hiSample: event.proposal.nextWatermark,
						committedSuffix: event.proposal.committedSuffix,
					})
					this.nonTake0Frontiers[tr].sort(
						(a, b) => a.loSample - b.loSample || a.hiSample - b.hiSample,
					)
					this.drainNonTake0Frontiers(tr)
				}
			},
			barrierMaxWaitMs: options.barrierMaxWaitMs ?? BATCH_BARRIER_MAX_WAIT_MS,
			now: this.now,
		})
	}

	private drainNonTake0Frontiers(track: AudioTrack): void {
		const inFlightLo = this.activeCalibrationBatchLo[track]
		const queuedLo = this.pendingCalibrations[track][0]?.pcm[0]
		const earliestPendingLo = Math.min(
			inFlightLo !== null ? inFlightLo : Number.POSITIVE_INFINITY,
			queuedLo !== undefined ? queuedLo : Number.POSITIVE_INFINITY,
		)
		const queue = this.nonTake0Frontiers[track]
		while (queue.length > 0 && queue[0]!.hiSample <= earliestPendingLo) {
			const front = queue.shift()!
			this.calibrationAuthWatermark[track] = Math.max(
				this.calibrationAuthWatermark[track] ?? 0,
				front.hiSample,
			)
			this.calibrationAuthRegion[track] = front.region
			this.calibrationCommittedSuffix[track] = front.committedSuffix
			this.calibrationHeldHead[track] = []
			this.calibrationPrevTurn[track] = null
		}
	}

	private checkFence(fence: PublishFence): boolean {
		if (this.disposed || this.opts.isDiscarded()) return false
		if (fence.captureGeneration !== this.captureGeneration) return false
		const phase = this.opts.getPhase()
		if (!fence.allowedPhases.includes(phase)) return false
		const buf = this.buffers[fence.track]
		if (buf.region !== fence.region) return false
		if (buf.settledThrough !== fence.expectedWatermark) return false
		return true
	}

	private getAuthorizedBatchProvider(): LiveBatchProvider | null {
		const destinationPolicy = this.opts.getDestinationPolicy()
		const provider = this.opts.getBatchProvider()
		if (!provider) return null
		if (destinationPolicy === 'local_only' && !LOCAL_BATCH_PROVIDER_IDS.has(provider.id)) {
			return null
		}
		return provider
	}

	pushAuthorizedPcm(track: AudioTrack, pcm16: Int16Array, writtenThrough: number): void {
		if (this.disposed) return
		const buf = this.buffers[track]
		buf.pushAuthorizedPcm(pcm16, writtenThrough, this.opts.getMode())
		if (this.opts.passiveCalibrationOnly) return
		if (this.realtimeStreams[track].length > 0) {
			this.maybeAdmitRealtimeTrack(track)
		} else if (this.opts.getDestinationPolicy() === 'local_only') {
			this.maybeScheduleTrack(track)
		} else if (
			buf.writtenThrough - buf.settledThrough >= REALTIME_MAX_CHUNK_SAMPLES &&
			buf.isVerifiedSilence(buf.settledThrough, buf.writtenThrough)
		) {
			this.maybeScheduleTrack(track)
		} else if (buf.writtenThrough - buf.settledThrough >= BATCH_MAX_CHUNK_SAMPLES) {
			// D1: >= 35s outage cap settles locally as unresolved (zero mid-meeting cloud Batch calls)
			this.maybeScheduleTrack(track)
		}
	}

	recordExternalPcm(
		track: AudioTrack,
		pcm16: Int16Array,
		writtenThrough: number,
		muted: boolean,
	): void {
		if (this.disposed) return
		const buf = this.buffers[track]
		if (muted) {
			buf.pushMutedZeroPcm(pcm16.length, writtenThrough)
		} else {
			buf.pushAuthorizedPcm(pcm16, writtenThrough, this.opts.getMode())
		}
	}

	ingestExternalSettledProposal(input: {
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
		nextWatermark: number
		owner: 'realtime_take0' | 'batch_backfill' | 'local_kiwy'
		calibrationStatus: 'pending' | 'done' | 'not_applicable'
		committedSuffix: readonly SeamTokenEvidence[]
		committedDisplayText: string
		deduplicated: boolean
		admittedRows: ReadonlyArray<{
			turnId: string
			track: AudioTrack
			region: number
			blockSeq: number
			firstPiece: number
			afterPiece: number
			pcm: SampleSpan
			speaker: string
			voice: string | null
			text: string
			windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number }
		}>
	}): void {
		if (this.disposed) return
		const buf = this.buffers[input.track]
		if (buf.region < input.region) {
			buf.region = input.region
		}
		buf.commitSettled({
			nextWatermark: input.nextWatermark,
			committedSuffix: [...input.committedSuffix],
			heldHead: [],
			committedDisplayText: input.committedDisplayText,
		})
		if (input.deduplicated) return

		if (
			input.owner === 'realtime_take0' &&
			input.calibrationStatus === 'pending' &&
			input.admittedRows.length > 0
		) {
			const nowMs = this.now()
			if (this.pendingCalibrations[input.track].length === 0) {
				this.calibrationQueueFirstQueuedAt[input.track] = nowMs
			}
			for (const r of input.admittedRows) {
				this.pendingCalibrations[input.track].push({
					turnId: r.turnId,
					track: r.track,
					region: r.region,
					blockSeq: r.blockSeq,
					base: [r.firstPiece, r.afterPiece],
					pcm: [r.pcm[0], r.pcm[1]],
					speaker: r.speaker,
					voice: r.voice,
					take0Text: r.text,
					windowKey: r.windowKey,
					admittedAtMs: nowMs,
					retryCount: 0,
				})
			}
			this.maybeScheduleCalibration(input.track)
		} else if (input.owner !== 'realtime_take0' || input.calibrationStatus === 'not_applicable') {
			this.nonTake0Frontiers[input.track].push({
				region: input.region,
				loSample: input.loSample,
				hiSample: input.nextWatermark,
				committedSuffix: [...input.committedSuffix],
			})
			this.nonTake0Frontiers[input.track].sort(
				(a, b) => a.loSample - b.loSample || a.hiSample - b.hiSample,
			)
			this.drainNonTake0Frontiers(input.track)
		}
	}

	pushMutedZeroPcm(track: AudioTrack, sampleCount: number, writtenThrough: number): void {
		if (this.disposed) return
		const buf = this.buffers[track]
		buf.pushMutedZeroPcm(sampleCount, writtenThrough)
		if (this.realtimeStreams[track].length > 0) {
			this.maybeAdmitRealtimeTrack(track)
		}
		this.maybeScheduleTrack(track)
	}

	pushStreamHypothesis(
		track: AudioTrack,
		text: string,
		meta?: { speaker?: string; startMs?: number; endMs?: number },
	): LiveStageCaption | null {
		const nowMs = this.now()
		this.stages[track].setHypothesis(text, nowMs, meta)
		return this.stages[track].getSnapshot(nowMs)
	}

	pushStreamDelta(
		track: AudioTrack,
		text: string,
		streamEpoch: number,
		meta?: { speaker?: string; startMs?: number; endMs?: number },
	): LiveStageCaption | null {
		const nowMs = this.now()
		const buf = this.buffers[track]
		this.sawStreamingOnTrack[track] = true
		const samplePos = buf.writtenThrough

		// D1 Outage Recovery: settle [W, gapEnd) locally as unresolved BEFORE attributing recovered stream delta!
		if (
			text.trim() &&
			this.realtimeStreams[track].length === 0 &&
			this.opts.getDestinationPolicy() === 'cloud_allowed' &&
			samplePos - buf.settledThrough >= 22 * TIMELINE_SAMPLE_RATE
		) {
			const estDur = Math.min(
				Math.round(4.5 * TIMELINE_SAMPLE_RATE),
				Math.max(
					Math.round(0.4 * TIMELINE_SAMPLE_RATE),
					Array.from(text.trim()).length * Math.round(0.09 * TIMELINE_SAMPLE_RATE),
				),
			)
			const gapEnd = Math.max(buf.settledThrough, Math.min(samplePos, samplePos - estDur))
			if (gapEnd - buf.settledThrough >= TIMELINE_SAMPLE_RATE) {
				const W = buf.settledThrough
				const outcome = buf.isVerifiedSilence(W, gapEnd) ? 'silence' : 'unresolved'
				const gapFence: PublishFence = {
					captureGeneration: this.captureGeneration,
					track,
					region: buf.region,
					requestId: ++this.requestSeq,
					expectedWatermark: W,
					allowedPhases: ['recording', 'paused', 'draining'],
				}
				buf.markAttempted(gapEnd)
				void this.publisher.enqueue({
					fence: gapFence,
					loSample: W,
					hiSample: gapEnd,
					nextWatermark: gapEnd,
					outcome,
					windowHash: computeCaptureWindowHash({
						track,
						region: buf.region,
						loSample: W,
						hiSample: gapEnd,
						outcome,
					}),
					destinationPolicy: 'cloud_allowed',
					plans: [],
					diarSnapshot: null,
					committedSuffix: buf.committedSuffix,
					heldHead: [],
					committedDisplayText: '',
					forcedCut: false,
					triggerReason: 'fallback',
					isDrain: false,
				})
			}
		}

		this.stages[track].pushStableDelta(text, nowMs, { ...meta, audioSample: samplePos })
		this.fallbacks[track].push(text, samplePos, streamEpoch)
		if (text.trim() && samplePos >= buf.settledThrough) {
			this.realtimeStreams[track].push({
				text,
				audioSample: samplePos,
				streamEpoch,
			})
		}
		buf.notifyStreamDelta(text)
		this.maybeAdmitRealtimeTrack(track)
		return this.stages[track].getSnapshot(nowMs)
	}

	pushDiarBatch(
		track: AudioTrack,
		batch: {
			seq?: number
			lo: number
			hi: number
			activity: readonly DiarActivity[]
			assignments: readonly DiarAssignment[]
		},
	): { accepted: boolean; speakerHint: string | null } {
		const buf = this.buffers[track]
		const accepted = buf.pushDiarBatch(batch)
		const hint = buf.getCurrentSpeakerHint()
		if (accepted) {
			if (hint) {
				this.stages[track].setSpeakerHint(hint)
			}
			for (const notify of this.diarWaiters[track]) notify()
			if (this.realtimeStreams[track].length > 0) {
				this.maybeAdmitRealtimeTrack(track)
			} else if (!this.sawStreamingOnTrack[track]) {
				this.maybeScheduleTrack(track)
			}
		}
		return { accepted, speakerHint: hint }
	}

	advanceDiarObserverEpoch(track: AudioTrack): void {
		this.buffers[track].advanceDiarObserverEpoch()
		this.stages[track].setSpeakerHint(null)
	}

	setDiarizationEnabled(track: AudioTrack, enabled: boolean): void {
		this.buffers[track].setDiarizationEnabled(enabled)
		if (!enabled) {
			for (const notify of this.diarWaiters[track]) notify()
		}
	}

	hasPendingCalibrationTurn(turnId: string): boolean {
		return (
			this.pendingCalibrations.mic.some((r) => r.turnId === turnId) ||
			this.pendingCalibrations.remote.some((r) => r.turnId === turnId)
		)
	}

	isCalibratingTurn(turnId: string): boolean {
		return this.calibratingTurnIds.mic.has(turnId) || this.calibratingTurnIds.remote.has(turnId)
	}

	/**
	 * Workflow A · Fast local Take 0 admission (< 5ms, zero cloud Batch HTTP blocking).
	 * Fires on reliable speaker switch (>= 2s), sentence punct (>= 6s / >= 24 chars),
	 * breath pause (>= 450ms after >= 7s), max cap (13s), or lifecycle drain.
	 */
	private maybeAdmitRealtimeTrack(
		track: AudioTrack,
		options?: {
			drainUntilSample?: number
			isEndFlush?: boolean
			allowedPhases?: readonly CapturePhase[]
		},
	): boolean {
		if (this.disposed || this.realtimeAdmitting[track] || this.inFlight[track]) return false
		const phase = this.opts.getPhase()
		const allowedPhases = options?.allowedPhases ?? (['recording'] as const)
		if (!allowedPhases.includes(phase)) return false

		const buf = this.buffers[track]
		const W = buf.settledThrough
		// Drop any stale late deltas strictly behind W
		while (
			this.realtimeStreams[track].length > 0 &&
			this.realtimeStreams[track][0]!.audioSample < W
		) {
			this.realtimeStreams[track].shift()
		}
		const chunks = this.realtimeStreams[track]
		if (chunks.length === 0) return false

		const capEnd =
			options?.drainUntilSample !== undefined
				? Math.min(buf.writtenThrough, Math.round(options.drainUntilSample))
				: buf.writtenThrough
		const spanSamples = Math.max(0, capEnd - W)
		const combinedText = chunks
			.map((c) => c.text)
			.join('')
			.trim()
		if (!combinedText) {
			this.realtimeStreams[track] = []
			return false
		}

		let cutSample: number | null = null
		let triggerReason: BatchTriggerReason | 'realtime_take0' = 'realtime_take0'

		if (options?.isEndFlush || options?.drainUntilSample !== undefined) {
			cutSample = Math.max(W + 1, capEnd)
			triggerReason = 'drain'
		} else {
			const switchSample = buf.consumePendingDiarSwitchIfReady(
				REALTIME_DIAR_SWITCH_MIN_BUF_SAMPLES,
				capEnd,
			)
			if (switchSample !== null && chunks.some((c) => c.audioSample <= switchSample)) {
				cutSample = switchSample
				triggerReason = 'diar_switch'
			} else if (
				SENTENCE_PUNCT_ANY_RE.test(combinedText) &&
				(spanSamples >= REALTIME_PUNCT_MIN_BUF_SAMPLES ||
					(spanSamples >= REALTIME_PUNCT_FAST_MIN_BUF_SAMPLES &&
						Array.from(combinedText).length >= REALTIME_PUNCT_MIN_CHARS))
			) {
				cutSample = Math.max(W + 1, capEnd)
				triggerReason = 'stream_punct'
			} else if (
				spanSamples >= REALTIME_BREATH_PAUSE_MIN_BUF_SAMPLES &&
				buf.getTrailingSilenceDuration(capEnd) >= REALTIME_BREATH_PAUSE_SAMPLES
			) {
				cutSample = Math.max(W + 1, capEnd)
				triggerReason = 'long_pause'
			} else if (spanSamples >= REALTIME_MAX_CHUNK_SAMPLES) {
				cutSample = Math.max(
					W + TIMELINE_SAMPLE_RATE,
					buf.findLowestEnergyCutInTail(W, capEnd, REALTIME_ENERGY_VALLEY_LOOKBACK_SAMPLES),
				)
				triggerReason = 'max_cap'
			}
		}

		if (cutSample === null) return false

		// Ensure leading muted spans settle first before admitting authorized text
		const seg = buf.inspectAuthorizedSegment(W, cutSample, 0)
		if (seg.kind === 'muted') {
			const mutedEnd = seg.end
			const fence: PublishFence = {
				captureGeneration: this.captureGeneration,
				track,
				region: buf.region,
				requestId: ++this.requestSeq,
				expectedWatermark: W,
				allowedPhases,
			}
			const mutedProposal: TrackCommitProposal = {
				fence,
				loSample: W,
				hiSample: mutedEnd,
				nextWatermark: mutedEnd,
				outcome: 'muted',
				windowHash: computeCaptureWindowHash({
					track,
					region: buf.region,
					loSample: W,
					hiSample: mutedEnd,
					outcome: 'muted',
				}),
				destinationPolicy: this.opts.getDestinationPolicy(),
				plans: [],
				diarSnapshot: null,
				committedSuffix: buf.committedSuffix,
				heldHead: [],
				committedDisplayText: '',
				forcedCut: false,
				triggerReason: 'muted',
				isDrain: Boolean(options?.isEndFlush),
			}
			this.realtimeAdmitting[track] = true
			const p = this.publisher
				.enqueue(mutedProposal)
				.then(() => {})
				.catch(() => {})
				.finally(() => {
					this.realtimeAdmitting[track] = false
					if (this.realtimeAdmitPromise[track] === p) this.realtimeAdmitPromise[track] = null
				})
			this.realtimeAdmitPromise[track] = p
			return true
		}

		let effectiveCut = Math.max(W + 1, Math.min(cutSample, seg.segHi))
		let admittedChunks = chunks.filter((c) => c.audioSample <= effectiveCut)
		if (admittedChunks.length === 0) {
			if (options?.isEndFlush || options?.drainUntilSample !== undefined) {
				const firstSample = chunks[0]!.audioSample
				if (firstSample <= seg.segHi) {
					effectiveCut = Math.max(effectiveCut, firstSample)
					admittedChunks = chunks.filter((c) => c.audioSample <= effectiveCut)
				}
			}
			if (admittedChunks.length === 0) return false
		}

		const rawAdmittedJoined = admittedChunks
			.map((c) => c.text)
			.join('')
			.trim()
		if (!rawAdmittedJoined) return false

		let pieces = tokenizeLosslessPieces(rawAdmittedJoined)
		if (pieces.length === 0) return false

		// Strip delayed streaming deltas that overlap the trailing committed suffix right at the watermark seam
		if (buf.committedSuffix.length > 0 && admittedChunks.length > 0) {
			const lastSuffix = buf.committedSuffix[buf.committedSuffix.length - 1]!
			const firstChunkSample = admittedChunks[0]!.audioSample
			if (
				W - lastSuffix.hiSample <= 3 * TIMELINE_SAMPLE_RATE &&
				firstChunkSample <= lastSuffix.hiSample + Math.round(0.8 * TIMELINE_SAMPLE_RATE)
			) {
				const suffixNorm = buf.committedSuffix
					.map((s) => s.normText)
					.join('')
					.slice(-64)
				const pieceNorms = pieces.map((p) => normalizeDisplayMatch(p))
				const admittedNorm = pieceNorms.join('')
				if (admittedNorm.length >= 3 && suffixNorm.endsWith(admittedNorm)) {
					const dupSet = new Set(admittedChunks)
					this.realtimeStreams[track] = this.realtimeStreams[track].filter((c) => !dupSet.has(c))
					return false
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
		if (pieces.length === 0) {
			const dupSet = new Set(admittedChunks)
			this.realtimeStreams[track] = this.realtimeStreams[track].filter((c) => !dupSet.has(c))
			return false
		}
		const rawAdmitted = pieces.join('').trim()
		if (!rawAdmitted) return false

		const pcmLo = W
		const pcmHi = Math.max(pcmLo + 1, effectiveCut)
		const est = estimatePieceSpans(pieces, [], [pcmLo, pcmHi])
		const mode = this.opts.getMode()
		const diarSnapshot = buf.diarEnabled ? buf.snapshotDiarForWindow([pcmLo, pcmHi]) : null
		const isMicRoomMode = track === 'mic' && mode === 'mic'

		let relativeStarts: PlannedBlockCommit['relativeStarts'] = []
		let blockOverlap = false

		if (buf.diarEnabled && diarSnapshot && diarSnapshot.activity.length > 0) {
			const sweep = sweepAcousticWindow([pcmLo, pcmHi], diarSnapshot, null)
			const denom = Math.max(1, sweep.denominatorSamples)
			blockOverlap = sweep.simultaneousSamples > denom * 0.25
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
					const lo = Math.max(pcmLo, aLo)
					const hi = Math.min(pcmHi, aHi)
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
						const prevAt = built[built.length - 1]!.at
						if (pieceIdx <= prevAt) continue
					}
					if (built.length > 0 && built[built.length - 1]!.voice === sr.voice) continue
					built.push({
						at: pieceIdx,
						voice: sr.voice,
						confidence: blockOverlap ? 0.65 : 0.85,
						flags: blockOverlap ? ['overlap'] : [],
					})
				}
				if (built.length >= 2) {
					relativeStarts = built
				}
			}

			if (relativeStarts.length === 0) {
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
					voice = buf.getCurrentSpeakerHint()
					if (!voice) {
						flags.push(blockOverlap ? 'ambiguous' : 'uncovered')
						confidence = 0.45
					}
				}
				const speakerOverride = isMicRoomMode && !voice ? ROOM_MIC_UNKNOWN_SPEAKER : undefined
				relativeStarts = [
					{
						at: 0,
						voice,
						...(speakerOverride ? { speakerOverride } : {}),
						confidence,
						flags,
					},
				]
			}
		} else {
			const voice = buf.diarEnabled ? buf.getCurrentSpeakerHint() : null
			const speakerOverride = isMicRoomMode && !voice ? ROOM_MIC_UNKNOWN_SPEAKER : undefined
			relativeStarts = [
				{
					at: 0,
					voice,
					...(speakerOverride ? { speakerOverride } : {}),
					confidence: voice ? 0.8 : 0.5,
					flags: voice ? [] : ['uncovered'],
				},
			]
		}

		const plan: PlannedBlockCommit = {
			track,
			region: buf.region,
			pcm: [pcmLo, pcmHi],
			pieces,
			est,
			relativeStarts,
			overlap: blockOverlap,
			forcedCut: triggerReason === 'max_cap',
		}

		const destinationPolicy = this.opts.getDestinationPolicy()
		const hasCalibrator = this.getAuthorizedBatchProvider() !== null
		const fence: PublishFence = {
			captureGeneration: this.captureGeneration,
			track,
			region: buf.region,
			requestId: ++this.requestSeq,
			expectedWatermark: W,
			allowedPhases,
		}
		const newSuffix: SeamTokenEvidence[] = pieces.map((piece, idx) => ({
			track,
			speakerHint: null,
			normText: normalizeDisplayMatch(piece),
			loSample: est[idx]![0],
			hiSample: est[idx]![1],
			piece,
		}))
		const suffixFloor = pcmHi - 8 * TIMELINE_SAMPLE_RATE
		const nextSuffix = [...buf.committedSuffix, ...newSuffix]
			.filter((t) => t.hiSample >= suffixFloor)
			.slice(-160)

		const proposal: TrackCommitProposal = {
			fence,
			loSample: pcmLo,
			hiSample: pcmHi,
			nextWatermark: pcmHi,
			outcome: 'committed',
			windowHash: computeCaptureWindowHash({
				track,
				region: buf.region,
				loSample: pcmLo,
				hiSample: pcmHi,
				outcome: 'committed',
				plans: [plan],
			}),
			destinationPolicy,
			calibrationStatus: hasCalibrator ? 'pending' : 'done',
			owner: 'realtime_take0',
			admittedCutSample: pcmHi,
			plans: [plan],
			diarSnapshot,
			committedSuffix: nextSuffix,
			heldHead: [],
			committedDisplayText: rawAdmitted,
			forcedCut: triggerReason === 'max_cap',
			triggerReason,
			isDrain: Boolean(options?.isEndFlush),
		}

		// Consume realtimeStreams & fallback ONLY after SQLite publish succeeds
		const admittedSet = new Set(admittedChunks)
		buf.markAttempted(pcmHi)
		this.realtimeAdmitting[track] = true
		const p = this.publisher
			.enqueue(proposal)
			.then((evt) => {
				if (evt) {
					this.realtimeStreams[track] = this.realtimeStreams[track].filter(
						(c) => !admittedSet.has(c),
					)
					this.fallbacks[track].discardThrough(evt.proposal.nextWatermark)
				}
			})
			.catch(() => {})
			.finally(() => {
				this.realtimeAdmitting[track] = false
				if (this.realtimeAdmitPromise[track] === p) this.realtimeAdmitPromise[track] = null
			})
		this.realtimeAdmitPromise[track] = p
		return true
	}

	private selectCalibrationPackPrefix(
		queue: readonly AdmittedCalibrationRow[],
	): AdmittedCalibrationRow[] {
		const rawBatch: AdmittedCalibrationRow[] = []
		if (queue.length === 0) return rawBatch
		const first = queue[0]!
		for (const row of queue) {
			if (row.region !== first.region) break
			const prev = rawBatch[rawBatch.length - 1]
			if (prev) {
				if (row.windowKey.loSample > prev.windowKey.hiSample) break
				if (row.pcm[1] - first.pcm[0] > CALIBRATION_BATCH_MAX_SPAN_SAMPLES) break
			}
			rawBatch.push(row)
		}
		return rawBatch
	}

	/**
	 * Workflow B1 · Async background calibration scheduler (never blocks Workflow A).
	 * Enforces progress-checked scheduling, debounced idle settle (with 18s max wait),
	 * and non-propagating force flags so small trailing drafts accumulate to 20s windows.
	 */
	private maybeScheduleCalibration(track: AudioTrack, force = false): void {
		if (this.disposed || this.drainingCalibration || this.opts.isDiscarded()) return
		if (this.calibrationInFlight[track]) return
		const queue = this.pendingCalibrations[track]
		if (queue.length === 0) {
			this.calibrationQueueFirstQueuedAt[track] = 0
			this.clearCalibrationTimer(track)
			return
		}
		if (!this.getAuthorizedBatchProvider()) return

		if (this.isProviderOnCooldown()) {
			const delay = Math.max(CALIBRATION_RETRY_BACKOFF_MS, this.cooldownUntilMs - this.now() + 50)
			if (!this.calibrationTimers[track]) {
				this.calibrationTimers[track] = setTimeout(() => {
					this.calibrationTimers[track] = null
					this.maybeScheduleCalibration(track, true)
				}, delay)
				this.calibrationTimers[track]?.unref?.()
			}
			return
		}

		const nowMs = this.now()
		if (this.calibrationQueueFirstQueuedAt[track] === 0) {
			this.calibrationQueueFirstQueuedAt[track] = nowMs
		}
		const prefix = this.selectCalibrationPackPrefix(queue)
		const first = prefix[0]!
		const last = prefix[prefix.length - 1]!
		const packableSpan = Math.max(0, last.pcm[1] - first.pcm[0])
		const hasFollowingGroup = queue.length > prefix.length
		const elapsedMs = Math.max(0, nowMs - this.calibrationQueueFirstQueuedAt[track])
		const remainingMaxWait = Math.max(0, CALIBRATION_MAX_WAIT_MS - elapsedMs)
		const readyNow =
			force ||
			packableSpan >= CALIBRATION_BATCH_MIN_SPAN_SAMPLES ||
			hasFollowingGroup ||
			remainingMaxWait === 0

		if (!readyNow) {
			// Debounce idle settle while speech is actively arriving, bounded by CALIBRATION_MAX_WAIT_MS
			this.clearCalibrationTimer(track)
			const waitMs = Math.min(CALIBRATION_IDLE_SETTLE_MS, remainingMaxWait)
			this.calibrationTimers[track] = setTimeout(() => {
				this.calibrationTimers[track] = null
				this.maybeScheduleCalibration(track, true)
			}, waitMs)
			this.calibrationTimers[track]?.unref?.()
			return
		}

		this.clearCalibrationTimer(track)
		let madeProgress = false
		const task = this.runCalibrationBatch(track)
			.then((progressed) => {
				madeProgress = progressed
			})
			.catch(() => {
				madeProgress = false
			})
			.finally(() => {
				if (this.calibrationInFlight[track] === task) {
					this.calibrationInFlight[track] = null
				}
				if (this.pendingCalibrations[track].length === 0) {
					this.calibrationQueueFirstQueuedAt[track] = 0
					return
				}
				if (madeProgress) {
					this.calibrationQueueFirstQueuedAt[track] = this.now()
				}
				if (this.disposed || this.drainingCalibration) {
					return
				}
				if (madeProgress && !this.isProviderOnCooldown()) {
					// Never propagate force=true across batches: next drafts must accumulate to 20s or idle settle
					this.maybeScheduleCalibration(track, false)
				} else if (!this.calibrationTimers[track]) {
					const delay = Math.max(
						CALIBRATION_RETRY_BACKOFF_MS,
						this.cooldownUntilMs > 0 ? this.cooldownUntilMs - this.now() + 50 : 0,
					)
					this.calibrationTimers[track] = setTimeout(() => {
						this.calibrationTimers[track] = null
						this.maybeScheduleCalibration(track, true)
					}, delay)
					this.calibrationTimers[track]?.unref?.()
				}
			})
		this.calibrationInFlight[track] = task
	}

	private clearCalibrationTimer(track: AudioTrack): void {
		const timer = this.calibrationTimers[track]
		if (timer) {
			clearTimeout(timer)
			this.calibrationTimers[track] = null
		}
	}

	private async runCalibrationBatch(track: AudioTrack, isEndFlush = false): Promise<boolean> {
		if (this.disposed || this.opts.isDiscarded()) return false
		const queue = this.pendingCalibrations[track]
		if (queue.length === 0) return false

		const provider = this.getAuthorizedBatchProvider()
		if (!provider || this.isProviderOnCooldown()) return false

		const rawBatch = this.selectCalibrationPackPrefix(queue)
		if (rawBatch.length === 0) return false
		const first = rawBatch[0]!

		// Partition out fenced (human-edited/cited) draft rows so we NEVER overwrite or span across user edits
		const preFencedIds = this.opts.vault.getCalibrationFencedTurnIds(this.meetingId, rawBatch)
		if (preFencedIds.has(rawBatch[0]!.turnId)) {
			let leadingFencedCount = 0
			while (
				leadingFencedCount < rawBatch.length &&
				preFencedIds.has(rawBatch[leadingFencedCount]!.turnId)
			) {
				leadingFencedCount += 1
			}
			const fencedSlice = rawBatch.slice(0, leadingFencedCount)
			this.pendingCalibrations[track].splice(0, leadingFencedCount)
			this.opts.vault.updateCaptureJournalCalibration(
				this.meetingId,
				fencedSlice.map((r) => r.windowKey),
				{ status: 'skipped_fenced' },
			)
			const lastFencedHi = fencedSlice[fencedSlice.length - 1]!.pcm[1]
			this.calibrationPrevTurn[track] = null
			this.calibrationHeldHead[track] = []
			if (
				this.calibrationAuthWatermark[track] === null ||
				this.calibrationAuthWatermark[track]! < lastFencedHi
			) {
				this.calibrationAuthWatermark[track] = lastFencedHi
			}
			this.calibrationAuthRegion[track] = first.region
			this.opts.onCalibrationSkipped?.({
				track,
				turnIds: fencedSlice.map((r) => r.turnId),
			})
			return true
		}

		const batch: AdmittedCalibrationRow[] = []
		for (const row of rawBatch) {
			if (preFencedIds.has(row.turnId)) break
			batch.push(row)
		}
		if (batch.length === 0) return false

		const writer = this.opts.getWavWriter(track)
		if (!writer || writer.isBroken) {
			this.pendingCalibrations[track].splice(0, batch.length)
			this.opts.vault.updateCaptureJournalCalibration(
				this.meetingId,
				batch.map((r) => r.windowKey),
				{ status: 'failed', incrementRetry: true },
			)
			this.opts.onCalibrationSkipped?.({
				track,
				turnIds: batch.map((r) => r.turnId),
			})
			return false
		}

		const buf = this.buffers[track]
		const batchLo = batch[0]!.pcm[0]
		const batchHi = batch[batch.length - 1]!.pcm[1]
		this.activeCalibrationBatchLo[track] = batchLo
		const releaseBatchFrontier = (ret: boolean): boolean => {
			this.activeCalibrationBatchLo[track] = null
			this.drainNonTake0Frontiers(track)
			return ret
		}
		const regionChanged = this.calibrationAuthRegion[track] !== first.region
		const storedAuthW = this.calibrationAuthWatermark[track]
		const seamGapExceeded = storedAuthW !== null && batchLo - storedAuthW > 8 * TIMELINE_SAMPLE_RATE
		const authW =
			regionChanged || storedAuthW === null || seamGapExceeded
				? batchLo
				: Math.max(
						Math.max(0, batchLo - CALIBRATION_LEFT_CONTEXT_SAMPLES),
						Math.min(batchHi, storedAuthW),
					)
		const candidatePrev = regionChanged || seamGapExceeded ? null : this.calibrationPrevTurn[track]
		const prevEndSamples = candidatePrev
			? Math.round((candidatePrev.endMs * TIMELINE_SAMPLE_RATE) / 1000)
			: 0
		const prevTurnForRun =
			candidatePrev &&
			batchLo - prevEndSamples <= 8 * TIMELINE_SAMPLE_RATE &&
			!this.opts.vault.hasInterleavedOtherTrackTurn(
				this.meetingId,
				track,
				candidatePrev.turnId,
				batch[0]!.turnId,
			)
				? candidatePrev
				: null
		const isFinalForTrack = isEndFlush && this.pendingCalibrations[track].length <= batch.length

		const leftContextSamples =
			regionChanged || seamGapExceeded ? 0 : CALIBRATION_LEFT_CONTEXT_SAMPLES
		const seg = buf.inspectAuthorizedSegment(Math.min(batchLo, authW), batchHi, leftContextSamples)
		if (seg.kind === 'muted') {
			this.pendingCalibrations[track].splice(0, batch.length)
			this.opts.vault.updateCaptureJournalCalibration(
				this.meetingId,
				batch.map((r) => r.windowKey),
				{ status: 'done' },
			)
			this.calibrationAuthWatermark[track] = Math.max(authW, batchHi)
			this.calibrationAuthRegion[track] = first.region
			this.opts.onCalibrationSkipped?.({
				track,
				turnIds: batch.map((r) => r.turnId),
			})
			return releaseBatchFrontier(true)
		}

		const isLocalProvider = LOCAL_BATCH_PROVIDER_IDS.has(provider.id)
		let sendLo = seg.sendLo
		// Clamp cloud read window strictly within committed settledThrough AND physical writtenThrough
		const rightBound = isLocalProvider
			? buf.writtenThrough
			: Math.min(buf.writtenThrough, buf.settledThrough)
		let sendHi = Math.min(rightBound, seg.segHi + BATCH_RIGHT_CONTEXT_SAMPLES)
		if (sendHi <= sendLo) {
			this.pendingCalibrations[track].splice(0, batch.length)
			this.opts.vault.updateCaptureJournalCalibration(
				this.meetingId,
				batch.map((r) => r.windowKey),
				{ status: 'failed', incrementRetry: true },
			)
			this.opts.onCalibrationSkipped?.({
				track,
				turnIds: batch.map((r) => r.turnId),
			})
			return releaseBatchFrontier(false)
		}

		const destinationPolicy = this.opts.getDestinationPolicy()
		if (
			!isLocalProvider &&
			!this.opts.vault.isCloudAudioAllowedForMeeting(this.meetingId, {
				track,
				loSample: sendLo,
				hiSample: sendHi,
				requirePositiveJournal: true,
			})
		) {
			// If optional left/right context overlapped an adjacent unresolved/muted gap, clamp strictly
			// to the batch's own committed span before giving up so B1 never stalls on a neighbor gap.
			const clampedLo = Math.max(sendLo, batchLo)
			const clampedHi = Math.min(sendHi, batchHi)
			if (
				clampedHi > clampedLo &&
				(clampedLo !== sendLo || clampedHi !== sendHi) &&
				this.opts.vault.isCloudAudioAllowedForMeeting(this.meetingId, {
					track,
					loSample: clampedLo,
					hiSample: clampedHi,
					requirePositiveJournal: true,
				})
			) {
				sendLo = clampedLo
				sendHi = clampedHi
			} else {
				this.pendingCalibrations[track].splice(0, batch.length)
				this.opts.vault.updateCaptureJournalCalibration(
					this.meetingId,
					batch.map((r) => r.windowKey),
					{ status: 'skipped_fenced' },
				)
				this.opts.onCalibrationSkipped?.({
					track,
					turnIds: batch.map((r) => r.turnId),
				})
				return releaseBatchFrontier(true)
			}
		}

		const batchTurnIds = batch.map((r) => r.turnId)
		for (const id of batchTurnIds) this.calibratingTurnIds[track].add(id)
		this.opts.onCalibrationState?.({ track, turnIds: batchTurnIds, status: 'calibrating' })

		const audioMs = Math.round(((sendHi - sendLo) * 1000) / TIMELINE_SAMPLE_RATE)
		const modelLabel = provider.modelName ?? provider.id
		const telemetryId = this.opts.onTelemetry?.({
			status: 'running',
			label: `Batch 精校 (${track === 'mic' ? '我' : '远端'})`,
			detail: `${(audioMs / 1000).toFixed(1)}s · ${batch.length} 段草稿`,
			model: modelLabel,
		})
		const t0 = performance.now()
		let telemetryClosed = false
		const closeTelemetry = (info: {
			status: 'ok' | 'fallback' | 'error'
			label: string
			detail?: string
		}) => {
			if (telemetryClosed) return
			telemetryClosed = true
			this.opts.onTelemetry?.({
				...(telemetryId ? { id: telemetryId } : {}),
				status: info.status,
				label: info.label,
				detail: info.detail,
				model: modelLabel,
				latencyMs: Math.round(performance.now() - t0),
			})
		}

		const mode = this.opts.getMode()
		const diarForBatch = track === 'remote' || mode === 'mic'
		let res: BatchWindowResult | null = null
		let lastErr: string | null = null

		try {
			const slice = await readOpenWavSampleSliceAsync({
				filePath: writer.path,
				loSample: sendLo,
				hiSample: sendHi,
				publishedSamples: buf.writtenThrough,
			})
			const wavBytes = slice.wavBuffer.byteLength
			const hotwordBase = this.opts.getHotwordsBase()
			const hotwords = buildBilingualSafeHotwords({
				rawHotwords: hotwordBase.rawTerms,
				attendeeChineseNames: hotwordBase.attendeeNames.filter((n) => /[\u4e00-\u9fff]/.test(n)),
				dominantScript: buf.completedWindows < 2 ? 'neutral' : buf.getDominantScript(),
			})

			// 18s deadline + 1 fast automatic retry on transient/aborted error
			for (let attempt = 0; attempt < 2; attempt++) {
				if (this.disposed || this.opts.isDiscarded()) break
				const controller = new AbortController()
				this.calibrationAborts[track] = controller
				const timer = setTimeout(() => controller.abort(), this.batchDeadlineMs)
				timer.unref?.()
				try {
					res = await provider.transcribeBuffer({
						audioBuffer: slice.wavBuffer,
						mimeType: 'audio/wav',
						hotwords,
						enableDiarization: diarForBatch,
						timeoutMs: this.batchDeadlineMs,
						signal: controller.signal,
					})
					this.recordProviderSuccess()
					break
				} catch (err) {
					const retryable =
						attempt === 0 &&
						!(
							err instanceof BatchSttError &&
							(err.kind === 'auth' || err.kind === 'invalid_input' || err.kind === 'rate_limited')
						)
					if (retryable && !this.disposed && !this.opts.isDiscarded()) {
						await new Promise((r) => setTimeout(r, BATCH_TRANSIENT_RETRY_DELAY_MS))
						continue
					}
					lastErr = this.recordProviderError(err)
					break
				} finally {
					clearTimeout(timer)
					if (this.calibrationAborts[track] === controller) {
						this.calibrationAborts[track] = null
					}
				}
			}

			if (this.disposed || this.opts.isDiscarded()) {
				closeTelemetry({
					status: 'ok',
					label: `Batch 精校已中止 (${track === 'mic' ? '我' : '远端'})`,
					detail: '会话已结束',
				})
				return false
			}

			if (!res) {
				const uniqueKeys = batch.map((r) => r.windowKey)
				for (const r of batch) r.retryCount += 1
				const exhausted = batch.every((r) => r.retryCount >= 3)
				this.opts.vault.updateCaptureJournalCalibration(this.meetingId, uniqueKeys, {
					status: exhausted ? 'failed' : 'retrying',
					incrementRetry: true,
				})
				if (exhausted) {
					this.pendingCalibrations[track].splice(0, batch.length)
				}
				this.opts.onCalibrationState?.({ track, turnIds: batchTurnIds, status: 'draft' })
				closeTelemetry({
					status: 'error',
					label: `Batch 精校待重试 (${track === 'mic' ? '我' : '远端'})`,
					detail: lastErr ?? 'request_failed',
				})
				return exhausted
			}

			// Step 1: Extract reconciled authoritative sentences aligned to real physical audio watermark
			const extracted = extractAuthoritativeSentences({
				track,
				phrases: res.phrases,
				timingMode: res.timingMode,
				sendLo,
				sendHi,
				windowHi: batchHi,
				authWatermark: authW,
				committedSuffix: regionChanged ? [] : this.calibrationCommittedSuffix[track],
				heldHead: regionChanged ? [] : this.calibrationHeldHead[track],
				isEndFlush: isFinalForTrack,
			})

			// If MAI-2.5 returned zero new speech for a genuinely non-silent mid-meeting window (rare transient empty response),
			// retry instead of blindly deleting Take 0 drafts; ONLY treat empty extraction as covered if verified silent OR already covered up to batchHi!
			const isSilentOrCoveredTail =
				buf.isVerifiedSilence(authW, batchHi, 'post_empty_asr') || authW >= batchHi
			if (extracted.sentences.length === 0 && !isSilentOrCoveredTail) {
				for (const r of batch) r.retryCount += 1
				const exhausted = batch.every((r) => r.retryCount >= 3)
				this.opts.vault.updateCaptureJournalCalibration(
					this.meetingId,
					batch.map((r) => r.windowKey),
					{ status: exhausted ? 'failed' : 'retrying', incrementRetry: true },
				)
				if (exhausted) {
					this.pendingCalibrations[track].splice(0, batch.length)
				}
				this.opts.onCalibrationState?.({ track, turnIds: batchTurnIds, status: 'draft' })
				closeTelemetry({
					status: 'error',
					label: `Batch 覆盖不足待重试 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${batch.length} 段`,
				})
				return exhausted
			}

			// Step 2: Multimodal Decision 2 verdict (every actual cloud WAV slice positively authorized against journal)
			let verdict: Decision2WindowVerdict | null = null
			let d2Lo =
				extracted.sentences.length > 0
					? Math.max(sendLo, Math.min(authW, extracted.sentences[0]!.loSample))
					: sendLo
			let d2Hi =
				extracted.sentences.length > 0
					? Math.min(
							buf.settledThrough,
							sendHi,
							Math.max(batchHi, extracted.sentences[extracted.sentences.length - 1]!.hiSample),
						)
					: sendLo
			let d2MainSpanAuthorized =
				destinationPolicy === 'cloud_allowed' &&
				extracted.sentences.length > 0 &&
				d2Hi > d2Lo &&
				this.opts.vault.isCloudAudioAllowedForMeeting(this.meetingId, {
					track,
					loSample: d2Lo,
					hiSample: d2Hi,
					requirePositiveJournal: true,
				})
			if (
				!d2MainSpanAuthorized &&
				destinationPolicy === 'cloud_allowed' &&
				extracted.sentences.length > 0
			) {
				const clampedD2Lo = Math.max(d2Lo, batchLo)
				const clampedD2Hi = Math.min(d2Hi, batchHi, buf.settledThrough)
				if (
					clampedD2Hi > clampedD2Lo &&
					this.opts.vault.isCloudAudioAllowedForMeeting(this.meetingId, {
						track,
						loSample: clampedD2Lo,
						hiSample: clampedD2Hi,
						requirePositiveJournal: true,
					})
				) {
					d2Lo = clampedD2Lo
					d2Hi = clampedD2Hi
					d2MainSpanAuthorized = true
				}
			}
			const d2Client = d2MainSpanAuthorized ? (this.opts.getDecision2Client?.() ?? null) : null
			if (d2Client) {
				const d2Controller = new AbortController()
				this.calibrationAborts[track] = d2Controller
				const d2TelId = this.opts.onTelemetry?.({
					kind: 'decision',
					status: 'running',
					label: `Decision 2 切分决策 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${extracted.d2Candidates.length} 句候选`,
					model: d2Client.model,
				})
				const d2T0 = performance.now()
				try {
					const curAudioSlice = await readOpenWavSampleSliceAsync({
						filePath: writer.path,
						loSample: d2Lo,
						hiSample: d2Hi,
						publishedSamples: buf.writtenThrough,
					})

					let prevTailWav: Buffer | null = null
					if (prevTurnForRun && prevTurnForRun.endMs > 0) {
						const prevEndSample = Math.min(
							buf.settledThrough,
							buf.writtenThrough,
							Math.round((prevTurnForRun.endMs * TIMELINE_SAMPLE_RATE) / 1000),
						)
						const prevLoSample = Math.max(0, prevEndSample - CALIBRATION_PREV_TAIL_SAMPLES)
						if (
							prevEndSample - prevLoSample >= Math.round(0.35 * TIMELINE_SAMPLE_RATE) &&
							this.opts.vault.isCloudAudioAllowedForMeeting(this.meetingId, {
								track,
								loSample: prevLoSample,
								hiSample: prevEndSample,
								requirePositiveJournal: true,
							})
						) {
							try {
								const prevSlice = await readOpenWavSampleSliceAsync({
									filePath: writer.path,
									loSample: prevLoSample,
									hiSample: prevEndSample,
									publishedSamples: buf.writtenThrough,
								})
								prevTailWav = prevSlice.wavBuffer
							} catch {
								prevTailWav = null
							}
						}
					}

					verdict = await d2Client.evaluateWindow({
						track,
						currentAudioWav: curAudioSlice.wavBuffer,
						prevTailAudioWav: prevTailWav,
						prevTailText: prevTurnForRun?.text,
						prevTurnChars: prevTurnForRun?.chars,
						prevTurnDurationSec: prevTurnForRun?.durationSec,
						prevTurnOpen: prevTurnForRun?.isOpen,
						prevSpeakerLabel: prevTurnForRun?.speaker,
						sentences: extracted.d2Candidates,
						glossary: hotwordBase.rawTerms,
						signal: d2Controller.signal,
					})
					this.opts.onTelemetry?.({
						...(d2TelId ? { id: d2TelId } : {}),
						kind: 'decision',
						status: 'ok',
						label: `Decision 2 决策完成 (${track === 'mic' ? '我' : '远端'})`,
						detail: `${verdict.boundaries.length} 处边界 · 口糊 ${verdict.disfluencyScore.toFixed(1)}`,
						model: verdict.model,
						latencyMs: verdict.latencyMs,
					})
					this.opts.onDecision2Usage?.({
						model: verdict.model,
						inputTokens: verdict.inputTokens,
						inputBytes: verdict.inputBytes,
						latencyMs: verdict.latencyMs,
						status: 'ok',
					})
				} catch (d2Err) {
					const d2Latency = Math.round(performance.now() - d2T0)
					this.opts.onDecision2Usage?.({
						model: d2Client.model,
						inputTokens: 0,
						inputBytes: 0,
						latencyMs: d2Latency,
						status: 'error',
					})
					this.opts.onTelemetry?.({
						...(d2TelId ? { id: d2TelId } : {}),
						kind: 'decision',
						status: 'fallback',
						label: `Decision 2 降级本地切分 (${track === 'mic' ? '我' : '远端'})`,
						detail: d2Err instanceof Error ? d2Err.message.slice(0, 120) : String(d2Err),
						model: d2Client.model,
						latencyMs: d2Latency,
					})
					verdict = null
				} finally {
					if (this.calibrationAborts[track] === d2Controller) {
						this.calibrationAborts[track] = null
					}
				}
			}

			if (this.disposed || this.opts.isDiscarded()) return false

			// Step 3: Plan M-to-N authoritative segments (include +/-4s diarization context for boundary continuity)
			const diarSnapshot = buf.diarEnabled
				? buf.snapshotDiarForWindow([
						Math.max(0, sendLo - 4 * TIMELINE_SAMPLE_RATE),
						sendHi + 2 * TIMELINE_SAMPLE_RATE,
					])
				: null
			const plan = planAuthoritativeWindow({
				track,
				mode,
				sentences: extracted.sentences,
				prevTurn: prevTurnForRun,
				verdict,
				diarSnapshot,
				diarEnabledForTrack: buf.diarEnabled,
				isEndFlush: isFinalForTrack,
			})

			// Step 4: Workflow B1b — Gated batched literal cleanup via Magpie group/fast (closed turns only!)
			const cleanupMap = new Map<string, string>()
			const cleanupClient = this.opts.getLiteralCleanupClient?.() ?? null
			if (cleanupClient && !plan.droppedAsNoise) {
				const cleanupItems: Array<{ id: string; speaker: string; text: string }> = []
				if (plan.appendToPrev?.closedPrev && plan.appendToPrev.needsCleanup && prevTurnForRun) {
					cleanupItems.push({
						id: '__prev__',
						speaker: prevTurnForRun.speaker,
						text: plan.appendToPrev.mergedText,
					})
				}
				plan.newSegments.forEach((segItem, idx) => {
					if (!segItem.isOpen && segItem.needsCleanup) {
						cleanupItems.push({
							id: `seg-${idx}`,
							speaker: segItem.voice ?? (track === 'mic' ? '我' : '远端'),
							text: segItem.text,
						})
					}
				})

				if (cleanupItems.length > 0) {
					const cleanupController = new AbortController()
					this.calibrationAborts[track] = cleanupController
					const cleanupTelId = this.opts.onTelemetry?.({
						kind: 'batch',
						status: 'running',
						label: `口糊精修 (${cleanupItems.length} 段)`,
						model: cleanupClient.model,
					})
					const cleanupT0 = performance.now()
					try {
						const cleanedRes = await cleanupClient.cleanTurns({
							items: cleanupItems,
							glossary: hotwordBase.rawTerms,
							signal: cleanupController.signal,
						})
						for (const item of cleanedRes.items) {
							if (item.changed && item.text.trim()) {
								cleanupMap.set(item.id, item.text.trim())
							}
						}
						this.opts.onTelemetry?.({
							...(cleanupTelId ? { id: cleanupTelId } : {}),
							kind: 'batch',
							status: 'ok',
							label: `口糊精修完成 (${cleanedRes.items.filter((i) => i.changed).length}/${cleanupItems.length})`,
							model: cleanedRes.model,
							latencyMs: cleanedRes.latencyMs,
						})
						this.opts.onLiteralCleanupUsage?.({
							model: cleanedRes.model,
							inputTokens: cleanedRes.inputTokens,
							outputTokens: cleanedRes.outputTokens,
							latencyMs: cleanedRes.latencyMs,
							status: 'ok',
						})
					} catch (cleanErr) {
						const cleanupLatency = Math.round(performance.now() - cleanupT0)
						this.opts.onTelemetry?.({
							...(cleanupTelId ? { id: cleanupTelId } : {}),
							kind: 'batch',
							status: 'error',
							label: '口糊精修失败（保留原精校）',
							detail: cleanErr instanceof Error ? cleanErr.message.slice(0, 100) : undefined,
							model: cleanupClient.model,
							latencyMs: cleanupLatency,
						})
						this.opts.onLiteralCleanupUsage?.({
							model: cleanupClient.model,
							inputTokens: 0,
							outputTokens: 0,
							latencyMs: cleanupLatency,
							status: 'error',
						})
					} finally {
						if (this.calibrationAborts[track] === cleanupController) {
							this.calibrationAborts[track] = null
						}
					}
				}
			}

			if (this.disposed || this.opts.isDiscarded()) return false

			// Step 5: Re-check fences right before atomic SQLite commit so mid-flight human edits are NEVER clobbered
			const postFencedIds = this.opts.vault.getCalibrationFencedTurnIds(this.meetingId, batch)
			const commitBatch: AdmittedCalibrationRow[] = []
			for (const row of batch) {
				if (postFencedIds.has(row.turnId)) break
				commitBatch.push(row)
			}
			const fencedTail = batch.slice(commitBatch.length)
			if (commitBatch.length === 0) {
				let leadingFencedCount = 0
				while (
					leadingFencedCount < batch.length &&
					postFencedIds.has(batch[leadingFencedCount]!.turnId)
				) {
					leadingFencedCount += 1
				}
				const leadingFenced = batch.slice(0, Math.max(1, leadingFencedCount))
				const fencedWindows = new Map<string, AdmittedCalibrationRow['windowKey']>()
				for (const r of leadingFenced) {
					const key = `${r.windowKey.track}:${r.windowKey.region}:${r.windowKey.loSample}:${r.windowKey.hiSample}`
					fencedWindows.set(key, r.windowKey)
				}
				this.opts.vault.updateCaptureJournalCalibration(
					this.meetingId,
					[...fencedWindows.values()],
					{ status: 'skipped_fenced' },
				)
				this.pendingCalibrations[track].splice(0, leadingFenced.length)
				this.calibrationPrevTurn[track] = null
				this.calibrationHeldHead[track] = []
				this.calibrationAuthWatermark[track] = Math.max(
					authW,
					leadingFenced[leadingFenced.length - 1]!.pcm[1],
				)
				this.calibrationAuthRegion[track] = first.region
				closeTelemetry({
					status: 'ok',
					label: `Batch 精校跳过 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${leadingFenced.length} 段受人工围栏保护`,
				})
				this.opts.onCalibrationSkipped?.({
					track,
					turnIds: leadingFenced.map((r) => r.turnId),
				})
				return true
			}

			const commitHi = commitBatch[commitBatch.length - 1]!.pcm[1]
			const truncatedByFence = commitBatch.length < batch.length
			let effectivePlan = plan
			let effectiveCleanupMap = cleanupMap
			if (truncatedByFence) {
				// Re-plan strictly on words starting before commitHi so neither appendToPrev nor newSegments
				// can ever duplicate text or audio ranges belonging to the newly user-fenced tail!
				const clippedSentences = extracted.sentences
					.map((s, sIdx) => {
						const keptPieces: string[] = []
						const keptTimes: SampleSpan[] = []
						for (let i = 0; i < s.pieces.length; i++) {
							const t = s.times[i] ?? [s.loSample, s.hiSample]
							if (t[0] >= commitHi) continue
							keptPieces.push(s.pieces[i]!)
							keptTimes.push([t[0], Math.min(commitHi, Math.max(t[0] + 1, t[1]))])
						}
						const text = keptPieces.join('').trim()
						if (!text || keptPieces.length === 0) return null
						return {
							...s,
							index: sIdx,
							text,
							pieces: keptPieces,
							times: keptTimes,
							loSample: keptTimes[0]![0],
							hiSample: keptTimes[keptTimes.length - 1]![1],
							endsSentence: SENTENCE_PUNCT_ANY_RE.test(text.slice(-2)),
						}
					})
					.filter((v): v is NonNullable<typeof v> => v !== null)
					.map((s, idx) => ({ ...s, index: idx }))
				const prefixSilentOrCovered =
					buf.isVerifiedSilence(Math.min(commitHi, authW), commitHi, 'post_empty_asr') ||
					authW >= commitHi
				if (clippedSentences.length === 0 && !prefixSilentOrCovered) {
					for (const r of commitBatch) r.retryCount += 1
					const exhausted = commitBatch.every((r) => r.retryCount >= 3)
					this.opts.vault.updateCaptureJournalCalibration(
						this.meetingId,
						commitBatch.map((r) => r.windowKey),
						{ status: exhausted ? 'failed' : 'retrying', incrementRetry: true },
					)
					if (exhausted) {
						this.pendingCalibrations[track].splice(0, commitBatch.length)
					}
					this.opts.onCalibrationState?.({ track, turnIds: batchTurnIds, status: 'draft' })
					closeTelemetry({
						status: 'error',
						label: `Batch 前缀覆盖不足待重试 (${track === 'mic' ? '我' : '远端'})`,
						detail: `${commitBatch.length} 段`,
					})
					return exhausted
				}
				effectivePlan = planAuthoritativeWindow({
					track,
					mode,
					sentences: clippedSentences,
					prevTurn: prevTurnForRun,
					verdict: null,
					diarSnapshot,
					diarEnabledForTrack: buf.diarEnabled,
					isEndFlush: true,
				})
				effectiveCleanupMap = new Map()
			}
			const commitNewSegments = effectivePlan.droppedAsNoise
				? []
				: effectivePlan.newSegments.map((sItem, idx) => ({ sItem, idx }))

			const uniqueJournalWindows = new Map<string, AdmittedCalibrationRow['windowKey']>()
			for (const r of commitBatch) {
				const key = `${r.windowKey.track}:${r.windowKey.region}:${r.windowKey.loSample}:${r.windowKey.hiSample}`
				uniqueJournalWindows.set(key, r.windowKey)
			}

			const committed = this.opts.vault.applyAuthoritativeBatchWindow(this.meetingId, {
				track,
				draftRows: commitBatch.map((r) => ({
					turnId: r.turnId,
					blockSeq: r.blockSeq,
					base: r.base,
				})),
				windowPcm: [Math.min(batchLo, authW), commitHi],
				appendToPrev:
					effectivePlan.appendToPrev && prevTurnForRun
						? {
								turnId: effectivePlan.appendToPrev.turnId,
								clipKey: effectivePlan.appendToPrev.clipKey,
								expectedText: prevTurnForRun.text,
								pieces: effectivePlan.appendToPrev.pieces,
								times: effectivePlan.appendToPrev.times,
								...(effectiveCleanupMap.has('__prev__')
									? { cleanedText: effectiveCleanupMap.get('__prev__') }
									: {}),
								hiSample: Math.min(commitHi, effectivePlan.appendToPrev.hiSample),
								endMs: Math.min(
									Math.ceil((commitHi * 1000) / TIMELINE_SAMPLE_RATE),
									effectivePlan.appendToPrev.endMs,
								),
								voice: prevTurnForRun.voice,
							}
						: null,
				newSegments: commitNewSegments.map(({ sItem, idx }) => ({
					pieces: sItem.pieces,
					times: sItem.times,
					...(effectiveCleanupMap.has(`seg-${idx}`)
						? { cleanedText: effectiveCleanupMap.get(`seg-${idx}`) }
						: {}),
					loSample: sItem.loSample,
					hiSample: sItem.hiSample,
					voice: sItem.voice,
					...(sItem.speakerOverride ? { speakerOverride: sItem.speakerOverride } : {}),
					...(sItem.overlap ? { overlap: true } : {}),
				})),
				journalUpdates: [...uniqueJournalWindows.values()].map((w) => ({
					...w,
					status: 'done' as const,
				})),
				resolveSpeaker: this.opts.resolveSpeaker,
				deferDerived: true,
			})

			this.pendingCalibrations[track].splice(0, commitBatch.length)
			if (fencedTail.length > 0 && postFencedIds.has(fencedTail[0]!.turnId)) {
				let leadingFenced = 0
				while (
					leadingFenced < fencedTail.length &&
					postFencedIds.has(fencedTail[leadingFenced]!.turnId)
				) {
					leadingFenced += 1
				}
				const fencedSlice = fencedTail.slice(0, leadingFenced)
				this.pendingCalibrations[track].splice(0, leadingFenced)
				const fencedWinMap = new Map<string, AdmittedCalibrationRow['windowKey']>()
				for (const r of fencedSlice) {
					const key = `${r.windowKey.track}:${r.windowKey.region}:${r.windowKey.loSample}:${r.windowKey.hiSample}`
					if (!uniqueJournalWindows.has(key)) fencedWinMap.set(key, r.windowKey)
				}
				if (fencedWinMap.size > 0) {
					this.opts.vault.updateCaptureJournalCalibration(
						this.meetingId,
						[...fencedWinMap.values()],
						{ status: 'skipped_fenced' },
					)
				}
				this.calibrationPrevTurn[track] = null
				this.calibrationHeldHead[track] = []
				this.calibrationCommittedSuffix[track] = []
				this.calibrationAuthWatermark[track] = Math.max(
					Math.min(commitHi, extracted.nextAuthWatermark),
					fencedSlice[fencedSlice.length - 1]!.pcm[1],
				)
				this.calibrationAuthRegion[track] = first.region
				this.opts.onCalibrationSkipped?.({
					track,
					turnIds: fencedSlice.map((r) => r.turnId),
				})
			} else if (truncatedByFence) {
				this.calibrationAuthWatermark[track] = Math.min(commitHi, extracted.nextAuthWatermark)
				this.calibrationAuthRegion[track] = first.region
				this.calibrationCommittedSuffix[track] = extracted.committedSuffix.filter(
					(s) => s.hiSample <= commitHi,
				)
				this.calibrationHeldHead[track] = []
			} else {
				this.calibrationAuthWatermark[track] = extracted.nextAuthWatermark
				this.calibrationAuthRegion[track] = first.region
				this.calibrationCommittedSuffix[track] = extracted.committedSuffix
				this.calibrationHeldHead[track] = extracted.heldHead
			}

			if (!truncatedByFence && committed.lastTurnInfo) {
				const lastSegOpen =
					plan.newSegments.length > 0
						? plan.newSegments[plan.newSegments.length - 1]!.isOpen
						: plan.appendToPrev
							? !plan.appendToPrev.closedPrev
							: false
				const lastMaiSpeaker =
					plan.newSegments.length > 0
						? plan.newSegments[plan.newSegments.length - 1]!.maiSpeaker
						: (extracted.sentences[extracted.sentences.length - 1]?.maiSpeaker ??
							prevTurnForRun?.maiSpeaker ??
							null)
				this.calibrationPrevTurn[track] = {
					...committed.lastTurnInfo,
					track,
					region: first.region,
					chars: committed.lastTurnInfo.text.length,
					durationSec: Math.max(
						0,
						(committed.lastTurnInfo.endMs - committed.lastTurnInfo.startMs) / 1000,
					),
					isOpen: lastSegOpen,
					maiSpeaker: lastMaiSpeaker,
				}
			} else if (regionChanged || truncatedByFence) {
				this.calibrationPrevTurn[track] = null
			}

			const latencyMs = Math.round(performance.now() - t0)
			const cleanupCount = cleanupMap.size
			closeTelemetry({
				status: 'ok',
				label:
					committed.updatedTurns.length > 0
						? `Batch 精校完成 (${track === 'mic' ? '我' : '远端'})`
						: committed.removedTurnIds.length > 0
							? `Batch 尾段去重收敛 (${track === 'mic' ? '我' : '远端'})`
							: `Batch 精校跳过 (${track === 'mic' ? '我' : '远端'})`,
				detail: `${batch.length}→${committed.updatedTurns.length} 段 · ${(audioMs / 1000).toFixed(1)}s${verdict ? ' · D2' : ''}${cleanupCount > 0 ? ` · 清理${cleanupCount}` : ''}`,
			})

			if (
				committed.updatedTurns.length > 0 ||
				committed.removedTurnIds.length > 0 ||
				committed.skippedTurnIds.length > 0
			) {
				this.opts.onCalibrated?.({
					track,
					revision: committed.revision,
					updatedTurns: committed.updatedTurns,
					removedTurnIds: committed.removedTurnIds,
					allTurns: committed.allTurns,
					skippedTurnIds: committed.skippedTurnIds,
					providerId: provider.id,
					providerModel: modelLabel,
					latencyMs,
					audioMs,
					inputBytes: wavBytes,
				})
			}
			return true
		} catch (err) {
			this.opts.onCalibrationState?.({ track, turnIds: batchTurnIds, status: 'draft' })
			closeTelemetry({
				status: 'error',
				label: `Batch 精校异常 (${track === 'mic' ? '我' : '远端'})`,
				detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
			})
			return false
		} finally {
			this.activeCalibrationBatchLo[track] = null
			this.drainNonTake0Frontiers(track)
			for (const id of batchTurnIds) this.calibratingTurnIds[track].delete(id)
			if (!telemetryClosed) {
				closeTelemetry({
					status: 'error',
					label: `Batch 精校未完成 (${track === 'mic' ? '我' : '远端'})`,
				})
			}
		}
	}

	async drainCalibrationAll(): Promise<void> {
		this.drainingCalibration = true
		try {
			for (const tr of ['remote', 'mic'] as const) {
				this.clearCalibrationTimer(tr)
				if (this.calibrationInFlight[tr]) {
					await this.calibrationInFlight[tr]?.catch(() => {})
				}
				let guard = 0
				while (
					!this.disposed &&
					!this.opts.isDiscarded() &&
					this.pendingCalibrations[tr].length > 0 &&
					guard < 16
				) {
					guard += 1
					let progressed = false
					const task = this.runCalibrationBatch(tr, true)
						.then((ok) => {
							progressed = ok
						})
						.catch(() => {
							progressed = false
						})
						.finally(() => {
							if (this.calibrationInFlight[tr] === task) {
								this.calibrationInFlight[tr] = null
							}
						})
					this.calibrationInFlight[tr] = task
					await task
					if (!progressed) break
				}
			}
		} finally {
			this.drainingCalibration = false
		}
	}

	maybeScheduleTrack(track: AudioTrack): void {
		if (this.disposed || this.inFlight[track] || this.realtimeAdmitting[track]) return
		const phase = this.opts.getPhase()
		if (phase !== 'recording') return
		const buf = this.buffers[track]
		const decision = buf.evaluateTrigger({
			mode: this.opts.getMode(),
			hasFallbackText:
				this.fallbacks[track].peekRange(buf.settledThrough, buf.writtenThrough).length > 0,
			hasRealtimeText: this.realtimeStreams[track].length > 0,
		})
		if (!decision) return
		const task = this.executeDecision(track, decision, ['recording'])
			.catch(() => {})
			.finally(() => {
				if (this.inFlight[track] === task) {
					this.inFlight[track] = null
				}
				if (this.backfillStreamYieldTimers[track]) {
					clearTimeout(this.backfillStreamYieldTimers[track]!)
					this.backfillStreamYieldTimers[track] = null
				}
				if (this.disposed || this.opts.getPhase() !== 'recording') return
				if (this.realtimeStreams[track].length > 0) {
					this.maybeAdmitRealtimeTrack(track)
				} else {
					this.maybeScheduleTrack(track)
				}
			})
		this.inFlight[track] = task
	}

	/**
	 * Bounded chunked drain for lifecycle transitions (pause / modeSwitch / stop).
	 * 1. Flushes any buffered Workflow A realtime streaming text immediately into Take 0.
	 * 2. Settles any remaining un-admitted WAV tail (local_only / stream-outage) via Batch backfill.
	 * 3. Flushes publisher barrier, clears stage, and opens next region.
	 */
	async drainTrack(track: AudioTrack, allowedPhases: readonly CapturePhase[]): Promise<void> {
		if (this.disposed) return
		const buf = this.buffers[track]
		const frozenEnd = buf.writtenThrough

		// Abort any stale non-drain live probe on this region and wait for its slot to settle
		this.backfillPreempted[track] = false
		if (this.backfillStreamYieldTimers[track]) {
			clearTimeout(this.backfillStreamYieldTimers[track]!)
			this.backfillStreamYieldTimers[track] = null
		}
		this.regionAborts[track].abort()
		this.regionAborts[track] = new AbortController()
		const existing = this.inFlight[track]
		if (existing) {
			await existing.catch(() => {})
		}
		if (this.realtimeAdmitPromise[track]) {
			this.publisher.flushAll()
			await this.realtimeAdmitPromise[track]?.catch(() => {})
		}

		// Step 1: Flush remaining Workflow A realtime streaming text synchronously into Take 0
		if (this.realtimeStreams[track].length > 0) {
			this.maybeAdmitRealtimeTrack(track, {
				drainUntilSample: frozenEnd,
				isEndFlush: true,
				allowedPhases,
			})
			this.publisher.flushAll()
			if (this.realtimeAdmitPromise[track]) {
				await this.realtimeAdmitPromise[track]?.catch(() => {})
			}
		}

		// Step 2: Settle any remaining uncovered WAV tail (e.g. local_only or streaming outage)
		let safetyGuard = 0
		while (!this.disposed && !this.opts.isDiscarded() && buf.settledThrough < frozenEnd) {
			safetyGuard += 1
			if (safetyGuard > 128) break
			const prevW = buf.settledThrough
			const decision = buf.evaluateTrigger({
				mode: this.opts.getMode(),
				drainUntilSample: frozenEnd,
				isEndFlush: true,
				hasFallbackText: this.fallbacks[track].peekRange(prevW, frozenEnd).length > 0,
			})
			if (!decision) break
			await this.executeDecision(track, decision, allowedPhases, { isDrain: true }).catch(() => {})
			if (buf.settledThrough <= prevW) break
		}

		this.publisher.flushAll()
		this.stages[track].clear()
		this.fallbacks[track].clear()
		this.realtimeStreams[track] = []
		buf.openNextRegion()
	}

	async drainAll(allowedPhases: readonly CapturePhase[]): Promise<void> {
		await Promise.all([
			this.drainTrack('remote', allowedPhases),
			this.drainTrack('mic', allowedPhases),
		])
		this.publisher.flushAll()
	}

	/**
	 * Cancel and join any in-flight live Workflow-B1 calibration requests so post-seal
	 * finalizeTask recovery never races or duplicates HTTP calls against a disposed coordinator.
	 */
	async cancelAndAwaitCalibration(): Promise<void> {
		this.drainingCalibration = true
		this.disposed = true
		this.clearCalibrationTimer('mic')
		this.clearCalibrationTimer('remote')
		this.calibrationAborts.mic?.abort()
		this.calibrationAborts.remote?.abort()
		await Promise.all([
			this.calibrationInFlight.mic?.catch(() => {}),
			this.calibrationInFlight.remote?.catch(() => {}),
		])
	}

	dispose(): void {
		this.disposed = true
		this.backfillPreempted.mic = false
		this.backfillPreempted.remote = false
		this.clearCalibrationTimer('mic')
		this.clearCalibrationTimer('remote')
		this.calibrationAborts.mic?.abort()
		this.calibrationAborts.remote?.abort()
		for (const tr of ['mic', 'remote'] as const) {
			if (this.backfillStreamYieldTimers[tr]) {
				clearTimeout(this.backfillStreamYieldTimers[tr]!)
				this.backfillStreamYieldTimers[tr] = null
			}
		}
		this.regionAborts.mic.abort()
		this.regionAborts.remote.abort()
		this.publisher.dispose()
	}

	private async waitForDiarCoverage(
		track: AudioTrack,
		lo: number,
		hi: number,
		signal: AbortSignal,
		isDrain: boolean,
	): Promise<void> {
		const buf = this.buffers[track]
		if (!buf.diarEnabled || isDrain || buf.isDiarCovered(lo, hi)) return
		await new Promise<void>((resolve) => {
			let settled = false
			const finish = () => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				signal.removeEventListener('abort', finish)
				this.diarWaiters[track].delete(onUpdate)
				resolve()
			}
			const onUpdate = () => {
				if (buf.isDiarCovered(lo, hi)) finish()
			}
			const timer = setTimeout(finish, this.diarWaitMaxMs)
			timer.unref?.()
			signal.addEventListener('abort', finish, { once: true })
			this.diarWaiters[track].add(onUpdate)
		})
	}

	private isProviderOnCooldown(): boolean {
		if (this.authDisabled) return true
		const nowMs = this.now()
		if (nowMs < this.cooldownUntilMs) return true
		if (this.cooldownUntilMs > 0 && this.recoveryProbeInFlight) return true
		return false
	}

	private recordProviderError(err: unknown): string {
		const nowMs = this.now()
		this.consecutiveErrors += 1
		if (err instanceof BatchSttError) {
			if (err.kind === 'auth') {
				this.authDisabled = true
				return `auth: ${err.message}`
			}
			if (err.kind === 'rate_limited') {
				const retryMs =
					err.retryAfterMs ?? Math.min(60_000, 5_000 * 2 ** (this.consecutiveErrors - 1))
				this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + retryMs)
				return `rate_limited (${Math.round(retryMs / 1000)}s): ${err.message}`
			}
			if (err.kind === 'transient') {
				const backoffMs = Math.min(30_000, 3_000 * 2 ** (this.consecutiveErrors - 1))
				this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + backoffMs)
				return `transient: ${err.message}`
			}
			return `${err.kind}: ${err.message}`
		}
		const backoffMs = Math.min(30_000, 3_000 * 2 ** (this.consecutiveErrors - 1))
		this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + backoffMs)
		return err instanceof Error ? err.message : String(err)
	}

	private recordProviderSuccess(): void {
		this.consecutiveErrors = 0
		this.cooldownUntilMs = 0
		this.recoveryProbeInFlight = false
	}

	private async executeDecision(
		track: AudioTrack,
		decision: BatchTriggerDecision,
		allowedPhases: readonly CapturePhase[],
		options?: { isDrain?: boolean },
	): Promise<void> {
		const buf = this.buffers[track]
		const region = buf.region
		const expectedWatermark = buf.settledThrough
		const requestId = ++this.requestSeq
		const destinationPolicy = this.opts.getDestinationPolicy()
		const isDrain = Boolean(options?.isDrain)
		const fence: PublishFence = {
			captureGeneration: this.captureGeneration,
			track,
			region,
			requestId,
			expectedWatermark,
			allowedPhases,
		}

		// Zero-block fast settlement for muted or verified-silence spans (zero network I/O)
		if (decision.zeroBlockOutcome) {
			buf.markAttempted(decision.probeEnd)
			const proposal: TrackCommitProposal = {
				fence,
				loSample: decision.loSample,
				hiSample: decision.probeEnd,
				nextWatermark: decision.probeEnd,
				outcome: decision.zeroBlockOutcome,
				windowHash: computeCaptureWindowHash({
					track,
					region,
					loSample: decision.loSample,
					hiSample: decision.probeEnd,
					outcome: decision.zeroBlockOutcome,
				}),
				destinationPolicy,
				plans: [],
				diarSnapshot: null,
				committedSuffix: buf.committedSuffix,
				heldHead: [],
				committedDisplayText: '',
				forcedCut: false,
				triggerReason: decision.reason,
				isDrain,
			}
			await this.publisher.enqueue(proposal)
			this.fallbacks[track].discardThrough(decision.probeEnd)
			return
		}

		// D1: In cloud_allowed mode, non-Take-0 gaps NEVER call mid-meeting/seal cloud Batch; settle locally as unresolved
		if (destinationPolicy === 'cloud_allowed') {
			buf.markAttempted(decision.probeEnd)
			const outcome = buf.isVerifiedSilence(decision.loSample, decision.probeEnd)
				? 'silence'
				: 'unresolved'
			const proposal: TrackCommitProposal = {
				fence,
				loSample: decision.loSample,
				hiSample: decision.probeEnd,
				nextWatermark: decision.probeEnd,
				outcome,
				windowHash: computeCaptureWindowHash({
					track,
					region,
					loSample: decision.loSample,
					hiSample: decision.probeEnd,
					outcome,
				}),
				destinationPolicy,
				plans: [],
				diarSnapshot: null,
				committedSuffix: buf.committedSuffix,
				heldHead: [],
				committedDisplayText: '',
				forcedCut: false,
				triggerReason: decision.reason,
				isDrain,
			}
			await this.publisher.enqueue(proposal)
			this.fallbacks[track].discardThrough(decision.probeEnd)
			return
		}

		buf.markAttempted(decision.probeEnd)
		this.publisher.markTrackInFlight(track, decision.loSample)

		const regionSignal = this.regionAborts[track].signal
		const t0 = performance.now()
		let provider = this.getAuthorizedBatchProvider()
		if (
			provider &&
			!LOCAL_BATCH_PROVIDER_IDS.has(provider.id) &&
			!this.opts.vault.isCloudAudioAllowedForMeeting(this.meetingId)
		) {
			provider = null
		}

		const mode = this.opts.getMode()
		const diarForBatch = track === 'remote' || mode === 'mic'
		let batchResult: BatchWindowResult | null = null
		let batchError: string | null = null
		let wavBytes = 0
		const audioMs = Math.round(
			((decision.probeEnd - decision.sendLo) * 1000) / TIMELINE_SAMPLE_RATE,
		)
		let telemetryId: string | undefined
		let telemetryClosed = false
		const closeTelemetry = (info: {
			status: 'ok' | 'fallback' | 'error'
			label: string
			detail?: string
		}) => {
			if (!telemetryId || telemetryClosed) return
			telemetryClosed = true
			this.opts.onTelemetry?.({
				id: telemetryId,
				status: info.status,
				label: info.label,
				detail: info.detail,
				model: provider?.modelName ?? provider?.id,
				latencyMs: Math.round(performance.now() - t0),
			})
		}

		try {
			const writer = this.opts.getWavWriter(track)
			const onCooldown = this.isProviderOnCooldown()
			if (provider && writer && !writer.isBroken && !onCooldown) {
				const isProbeAfterCooldown = this.cooldownUntilMs > 0
				if (isProbeAfterCooldown) this.recoveryProbeInFlight = true
				try {
					const slice = await readOpenWavSampleSliceAsync({
						filePath: writer.path,
						loSample: decision.sendLo,
						hiSample: decision.probeEnd,
						publishedSamples: buf.writtenThrough,
					})
					wavBytes = slice.wavBuffer.byteLength
					const hotwordBase = this.opts.getHotwordsBase()
					const hotwords = buildBilingualSafeHotwords({
						rawHotwords: hotwordBase.rawTerms,
						attendeeChineseNames: hotwordBase.attendeeNames.filter((n) =>
							/[\u4e00-\u9fff]/.test(n),
						),
						dominantScript: buf.completedWindows < 2 ? 'neutral' : buf.getDominantScript(),
					})
					telemetryId = this.opts.onTelemetry?.({
						status: 'running',
						label: `Batch 精校 (${track === 'mic' ? '我' : '远端'})`,
						detail: `${(audioMs / 1000).toFixed(1)}s · ${decision.reason}`,
						model: provider.modelName ?? provider.id,
					})

					for (let attempt = 0; attempt < 2; attempt++) {
						const deadlineController = new AbortController()
						const deadlineTimer = setTimeout(() => deadlineController.abort(), this.batchDeadlineMs)
						deadlineTimer.unref?.()
						const onRegionAbort = () => deadlineController.abort()
						regionSignal.addEventListener('abort', onRegionAbort, { once: true })
						try {
							const [res] = await Promise.all([
								provider.transcribeBuffer({
									audioBuffer: slice.wavBuffer,
									mimeType: 'audio/wav',
									hotwords,
									enableDiarization: diarForBatch,
									timeoutMs: this.batchDeadlineMs,
									signal: deadlineController.signal,
								}),
								this.waitForDiarCoverage(
									track,
									decision.loSample,
									decision.probeEnd,
									deadlineController.signal,
									isDrain,
								),
							])
							batchResult = res
							this.recordProviderSuccess()
							break
						} catch (err) {
							if (this.recoveryProbeInFlight) this.recoveryProbeInFlight = false
							if (regionSignal.aborted && !isDrain) {
								if (this.backfillPreempted[track]) {
									this.backfillPreempted[track] = false
									batchError = 'streaming_recovered_preempt'
									break
								}
								closeTelemetry({
									status: 'ok',
									label: `Batch 已被收口接管 (${track === 'mic' ? '我' : '远端'})`,
									detail: 'drain_superseded',
								})
								return
							}
							const retryable =
								attempt === 0 &&
								!(
									err instanceof BatchSttError &&
									(err.kind === 'auth' ||
										err.kind === 'invalid_input' ||
										err.kind === 'rate_limited')
								)
							if (retryable && !this.disposed && !regionSignal.aborted) {
								await new Promise((r) => setTimeout(r, BATCH_TRANSIENT_RETRY_DELAY_MS))
								continue
							}
							batchError = this.recordProviderError(err)
							break
						} finally {
							clearTimeout(deadlineTimer)
							regionSignal.removeEventListener('abort', onRegionAbort)
						}
					}
				} catch (err) {
					if (this.recoveryProbeInFlight) this.recoveryProbeInFlight = false
					if (regionSignal.aborted && !isDrain) {
						if (this.backfillPreempted[track]) {
							this.backfillPreempted[track] = false
							batchError = 'streaming_recovered_preempt'
						} else {
							closeTelemetry({
								status: 'ok',
								label: `Batch 已被收口接管 (${track === 'mic' ? '我' : '远端'})`,
								detail: 'drain_superseded',
							})
							return
						}
					} else {
						batchError = this.recordProviderError(err)
					}
				}
			} else {
				batchError = !provider
					? destinationPolicy === 'local_only'
						? 'local_batch_unavailable'
						: 'batch_provider_unavailable'
					: onCooldown
						? 'provider_cooldown'
						: 'wav_writer_unavailable'
				const waitController = new AbortController()
				const onRegionAbort = () => waitController.abort()
				regionSignal.addEventListener('abort', onRegionAbort, { once: true })
				try {
					await this.waitForDiarCoverage(
						track,
						decision.loSample,
						decision.probeEnd,
						waitController.signal,
						isDrain,
					)
				} finally {
					regionSignal.removeEventListener('abort', onRegionAbort)
				}
			}

			if (!this.checkFence(fence)) {
				closeTelemetry({
					status: 'ok',
					label: `Batch 已过时忽略 (${track === 'mic' ? '我' : '远端'})`,
					detail: 'fence_superseded',
				})
				return
			}

			const latencyMs = Math.round(performance.now() - t0)
			const diarSnapshot = buf.diarEnabled
				? buf.snapshotDiarForWindow([decision.sendLo, decision.probeEnd])
				: null

			let planResult: BatchWindowPlanResult
			let triggerReason: TrackCommitProposal['triggerReason'] = decision.reason
			if (batchResult) {
				planResult = planBatchWindowCommit({
					track,
					mode,
					region,
					sendLo: decision.sendLo,
					watermark: expectedWatermark,
					probeEnd: decision.probeEnd,
					phrases: batchResult.phrases,
					timingMode: batchResult.timingMode,
					diarSnapshot,
					diarEnabledForTrack: buf.diarEnabled,
					committedSuffix: buf.committedSuffix,
					heldHead: buf.heldHead,
					forceCut: decision.forceCut,
					isEndFlush: decision.isEndFlush,
					isAcousticSilence: (lo, hi) => buf.isVerifiedSilence(lo, hi, 'post_empty_asr'),
				})
			} else if (batchError === 'streaming_recovered_preempt') {
				planResult = {
					outcome: 'unresolved',
					nextWatermark: decision.probeEnd,
					forcedCut: false,
					blocks: [],
					committedSuffix: [...buf.committedSuffix],
					heldHead: [],
					committedDisplayText: '',
					reason: batchError,
				}
				triggerReason = 'error'
			} else {
				// Degraded path: route FallbackStreamBuffer through the exact same planner & dedup rules
				const fallbackChunks = this.fallbacks[track].peekRange(expectedWatermark, decision.probeEnd)
				if (fallbackChunks.length > 0 && !this.fallbacks[track].hasOverflowed(expectedWatermark)) {
					planResult = planFallbackStreamCommit({
						track,
						mode,
						region,
						watermark: expectedWatermark,
						probeEnd: decision.probeEnd,
						chunks: fallbackChunks,
						diarSnapshot,
						diarEnabledForTrack: buf.diarEnabled,
						committedSuffix: buf.committedSuffix,
					})
					triggerReason = 'fallback'
				} else {
					planResult = {
						outcome: 'unresolved',
						nextWatermark: decision.probeEnd,
						forcedCut: false,
						blocks: [],
						committedSuffix: [...buf.committedSuffix],
						heldHead: [],
						committedDisplayText: '',
						reason: batchError ?? 'both_engines_unavailable',
					}
					triggerReason = 'error'
				}
			}

			if (planResult.outcome === 'hold') {
				buf.heldHead = planResult.heldHead
				closeTelemetry({
					status: 'ok',
					label: `Batch 等待句尾闭合 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${(audioMs / 1000).toFixed(1)}s · 水位保持`,
				})
				return
			}

			const proposal: TrackCommitProposal = {
				fence,
				loSample: expectedWatermark,
				hiSample: planResult.nextWatermark,
				nextWatermark: planResult.nextWatermark,
				outcome: planResult.outcome,
				windowHash: computeCaptureWindowHash({
					track,
					region,
					loSample: expectedWatermark,
					hiSample: planResult.nextWatermark,
					outcome: planResult.outcome,
					plans: planResult.blocks,
				}),
				destinationPolicy,
				calibrationStatus: 'done',
				owner: 'batch',
				plans: planResult.blocks,
				diarSnapshot,
				committedSuffix: planResult.committedSuffix,
				heldHead: planResult.heldHead,
				committedDisplayText: planResult.committedDisplayText,
				forcedCut: planResult.forcedCut,
				triggerReason,
				providerId: provider?.id,
				providerModel: provider?.modelName ?? provider?.id,
				latencyMs,
				audioMs,
				inputBytes: wavBytes,
				...(batchError ? { errorMessage: batchError } : {}),
				isDrain,
			}

			const finalTelemetry = {
				status: (planResult.outcome === 'committed'
					? triggerReason === 'fallback'
						? 'fallback'
						: 'ok'
					: planResult.outcome === 'unresolved'
						? 'error'
						: 'ok') as 'ok' | 'fallback' | 'error',
				label:
					planResult.outcome === 'committed'
						? triggerReason === 'fallback'
							? `流式降级落盘 (${track === 'mic' ? '我' : '远端'})`
							: `Batch 精校上屏 (${track === 'mic' ? '我' : '远端'})`
						: planResult.outcome === 'unresolved'
							? `区间待恢复 (${track === 'mic' ? '我' : '远端'})`
							: `静音跳过 (${track === 'mic' ? '我' : '远端'})`,
				detail:
					planResult.outcome === 'unresolved'
						? (planResult.reason ?? batchError ?? '待恢复')
						: `${planResult.blocks.length} 块 · ${(audioMs / 1000).toFixed(1)}s`,
			}
			if (telemetryId) {
				closeTelemetry(finalTelemetry)
			} else {
				this.opts.onTelemetry?.({
					...finalTelemetry,
					model: provider?.modelName ?? provider?.id,
					latencyMs,
				})
			}

			await this.publisher.enqueue(proposal)
			this.fallbacks[track].discardThrough(
				batchError === 'streaming_recovered_preempt'
					? planResult.nextWatermark - 1
					: planResult.nextWatermark,
			)
		} finally {
			if (telemetryId && !telemetryClosed) {
				closeTelemetry({
					status: 'ok',
					label: `Batch 已结束 (${track === 'mic' ? '我' : '远端'})`,
				})
			}
			this.publisher.markTrackInFlight(track, null)
		}
	}
}
