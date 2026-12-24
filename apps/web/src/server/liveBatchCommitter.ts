import { createHash } from 'node:crypto'
import type {
	AudioDestinationPolicy,
	AudioTrack,
	RecordingMode,
	TranscriptTurn,
} from '../shared/types.ts'
import {
	type BatchWindowPlanResult,
	type FallbackStreamChunk,
	type PlannedBlockCommit,
	planBatchWindowCommit,
	planFallbackStreamCommit,
	type SeamTokenEvidence,
} from './compute/batchWindowPlanner.ts'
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
	normalizeSpans,
	type SampleSpan,
	TIMELINE_SAMPLE_RATE,
	textEndsWithSentencePunct,
} from './timeline.ts'
import type { WorkspaceVault } from './vault.ts'
import { computeRawPcmEnergy, type IncrementalWavWriter } from './wavWriter.ts'

export const BATCH_WINDOW_DEADLINE_MS = 12_000
export const BATCH_DIAR_WAIT_MAX_MS = 2_500
export const BATCH_BARRIER_MAX_WAIT_MS = 2_500
export const BATCH_LEFT_CONTEXT_SAMPLES = 1 * TIMELINE_SAMPLE_RATE // 1.0s
export const BATCH_MAX_CHUNK_SAMPLES = 35 * TIMELINE_SAMPLE_RATE // 35s
export const BATCH_DRAIN_BACKLOG_SAMPLES = 48 * TIMELINE_SAMPLE_RATE // 48s
export const BATCH_DIAR_SWITCH_MIN_BUF_SAMPLES = 5 * TIMELINE_SAMPLE_RATE // 5s
export const BATCH_DIAR_SWITCH_SUSTAIN_SAMPLES = 1 * TIMELINE_SAMPLE_RATE // 1.0s
export const BATCH_DIAR_SWITCH_LAG_SAMPLES = Math.round(1.2 * TIMELINE_SAMPLE_RATE) // 1.2s
export const BATCH_STREAM_PUNCT_MIN_BUF_SAMPLES = 12 * TIMELINE_SAMPLE_RATE // 12s
export const BATCH_STREAM_PUNCT_LAG_SAMPLES = Math.round(1.2 * TIMELINE_SAMPLE_RATE) // 1.2s
export const BATCH_LONG_PAUSE_SAMPLES = Math.round(0.8 * TIMELINE_SAMPLE_RATE) // 800ms
export const BATCH_LONG_PAUSE_MIN_BUF_SAMPLES = 22 * TIMELINE_SAMPLE_RATE // 22s
export const BATCH_LONG_PAUSE_MIN_INTERVAL_SAMPLES = 10 * TIMELINE_SAMPLE_RATE // 10s
export const BATCH_ENERGY_VALLEY_LOOKBACK_SAMPLES = 4 * TIMELINE_SAMPLE_RATE // 4s
export const BATCH_DUAL_MIC_ATTACK_RMS = 0.015
export const BATCH_DUAL_MIC_HOLD_RMS = 0.008
export const BATCH_DUAL_MIC_PEAK_FLOOR = 0.04
export const BATCH_DUAL_MIC_PREROLL_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 0.5s
export const BATCH_DUAL_MIC_RELEASE_SILENCE_SAMPLES = Math.round(0.7 * TIMELINE_SAMPLE_RATE) // 0.7s
export const BATCH_VERIFIED_SILENCE_MAX_RMS = 0.004
export const BATCH_VERIFIED_SILENCE_MAX_PEAK = 0.02
export const BATCH_EVICT_LOOKBACK_SAMPLES = 6 * TIMELINE_SAMPLE_RATE // 6s

const MAX_RETAINED_BINS = 1200
const MAX_RETAINED_ACTIVITY = 4096
const MAX_RETAINED_COVERAGE = 1024
const MAX_FALLBACK_CHUNKS = 40
const MAX_FALLBACK_CHARS = 4000
const STAGE_MAX_GRAPHEMES = 96
const STAGE_MAX_AGE_MS = 15_000
const NORM_STRIP_RE = /[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g
const LOCAL_BATCH_PROVIDER_IDS = new Set(['kiwy-batch-stt', 'kiwy', 'kiwy-batch'])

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
	plans: readonly PlannedBlockCommit[]
	diarSnapshot: DiarSnapshot | null
	committedSuffix: SeamTokenEvidence[]
	heldHead: SeamTokenEvidence[]
	committedDisplayText: string
	forcedCut: boolean
	triggerReason: BatchTriggerReason | 'fallback' | 'error'
	providerId?: string
	providerModel?: string
	latencyMs?: number
	audioMs?: number
	inputBytes?: number
	errorMessage?: string
	isDrain?: boolean
}

export interface PublishedWindowEvent {
	proposal: TrackCommitProposal
	deduplicated: boolean
	revision: number
	committedTurns: TranscriptTurn[]
	suppressedEchoTexts: string[]
	stageCaption: LiveStageCaption | null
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

/**
 * Bounded (~2-line) display-only stage buffer for LiveCaptionStage.
 * Never persists to SQLite; conservatively strips settled suffixes when Batch commits advance W.
 */
export class LiveStageBuffer {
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
		this.speakerHint = speaker?.trim() ? speaker.trim() : null
	}

	setHypothesis(
		text: string,
		nowMs: number,
		meta?: { speaker?: string; startMs?: number; endMs?: number },
	): void {
		this.hypothesisText = trimToMaxCharsFromRight(text.trim(), this.maxGraphemes)
		if (meta?.speaker?.trim()) this.speakerHint = meta.speaker.trim()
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
		meta?: { speaker?: string; startMs?: number; endMs?: number },
	): void {
		const clean = delta.replace(/\r\n/g, '\n')
		if (!clean.trim()) return
		if (!this.confirmedText && meta?.startMs !== undefined) {
			this.startMs = Math.max(0, meta.startMs)
		}
		if (meta?.endMs !== undefined) {
			this.endMs = Math.max(this.startMs, meta.endMs)
		}
		if (meta?.speaker?.trim()) this.speakerHint = meta.speaker.trim()
		const joiner =
			this.confirmedText &&
			/[A-Za-z0-9.,!?;:]$/.test(this.confirmedText) &&
			/^[A-Za-z0-9]/.test(clean)
				? ' '
				: ''
		this.confirmedText = trimToMaxCharsFromRight(
			`${this.confirmedText}${joiner}${clean}`.trim(),
			this.maxGraphemes,
		)
		this.hypothesisText = ''
		this.updatedAtMs = nowMs
	}

	/**
	 * Conservatively strip settled Batch display text from the left of confirmedText,
	 * preserving any newer speech spoken after cut C.
	 */
	reconcileCommitted(committedDisplayText: string, nowMs: number): LiveStageCaption | null {
		const committedNorm = normalizeDisplayMatch(committedDisplayText)
		if (committedNorm && this.confirmedText) {
			const curNorm = normalizeDisplayMatch(this.confirmedText)
			if (!curNorm || committedNorm.endsWith(curNorm) || committedNorm.includes(curNorm)) {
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
				}
			}
		}
		return this.getSnapshot(nowMs)
	}

	clear(): void {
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
			this.confirmedText = ''
		}
		const confirmed = this.confirmedText.trim()
		const hyp = this.hypothesisText.trim()
		if (!confirmed && !hyp) return null
		const sep =
			confirmed && hyp && /[A-Za-z0-9.,!?;:]$/.test(confirmed) && /^[A-Za-z0-9]/.test(hyp)
				? ' '
				: ''
		const combined = trimToMaxCharsFromRight(`${confirmed}${sep}${hyp}`.trim(), this.maxGraphemes)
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
 * Only consulted when Batch STT is unavailable / degraded; routed through planFallbackStreamCommit.
 */
export class FallbackStreamBuffer {
	private chunks: FallbackStreamChunk[] = []
	private totalChars = 0
	private overflowed = false

	push(text: string, receiptSample: number, streamEpoch: number): void {
		const clean = text.trim()
		if (!clean) return
		this.chunks.push({ text: clean, receiptSample: Math.max(0, receiptSample), streamEpoch })
		this.totalChars += clean.length
		while (this.chunks.length > MAX_FALLBACK_CHUNKS || this.totalChars > MAX_FALLBACK_CHARS) {
			const dropped = this.chunks.shift()
			if (dropped) {
				this.totalChars -= dropped.text.length
				this.overflowed = true
			}
		}
	}

	hasOverflowed(): boolean {
		return this.overflowed
	}

	peekRange(loSample: number, hiSample: number): FallbackStreamChunk[] {
		return this.chunks.filter((c) => c.receiptSample >= loSample && c.receiptSample <= hiSample)
	}

	discardThrough(sample: number): void {
		this.chunks = this.chunks.filter((c) => c.receiptSample > sample)
		this.totalChars = this.chunks.reduce((sum, c) => sum + c.text.length, 0)
		if (this.chunks.length === 0) this.overflowed = false
	}

	clear(): void {
		this.chunks = []
		this.totalChars = 0
		this.overflowed = false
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
	private bins: EnergyBin[] = []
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

	// Kiwy diarization state (exact trackCapture.ts coverage-set & observerEpoch protocol)
	private diarObserverEpoch = 0
	private diarExpectedSeq = 1
	private diarLastHi = 0
	private diarCoveredSpans: SampleSpan[] = []
	private diarActivity: DiarActivity[] = []
	private diarAssignments = new Map<string, string | null>()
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

	/**
	 * Notify streaming text arrival for lightweight punctuation-trigger hint.
	 */
	notifyStreamDelta(text: string): void {
		const clean = text.trim()
		if (!clean) return
		if (textEndsWithSentencePunct(clean)) {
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
			const scopedVoice =
				voice && this.diarObserverEpoch > 0
					? `${voice}@e${this.diarObserverEpoch}`
					: (voice ?? null)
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
		const inWindow = intersectSpans(this.authorizedSpans, lo, hi)
		if (inWindow.length === 0) return { kind: 'muted', end: hi }
		const firstSpan = inWindow[0]!
		if (firstSpan[0] > lo) {
			return { kind: 'muted', end: firstSpan[0] }
		}
		const segHi = firstSpan[1]
		// Only extend left context within the exact contiguous authorized span containing lo
		let sendLo = lo
		const desiredLeft = Math.max(0, lo - leftContextSamples)
		for (const [aLo, aHi] of this.authorizedSpans) {
			if (aLo <= lo && aHi >= segHi) {
				sendLo = Math.max(aLo, desiredLeft)
				break
			}
		}
		return { kind: 'authorized', sendLo, segHi }
	}

	isVerifiedSilence(lo: number, hi: number): boolean {
		if (hi <= lo) return true
		const overlapping = this.bins.filter((b) => b.hi > lo && b.lo < hi)
		if (overlapping.length === 0) return false
		for (const b of overlapping) {
			if (b.rms >= BATCH_VERIFIED_SILENCE_MAX_RMS || b.peak >= BATCH_VERIFIED_SILENCE_MAX_PEAK) {
				return false
			}
		}
		return true
	}

	private findTrailingSilenceDuration(endSample: number): number {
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

	private findLowestEnergyCutInTail(lo: number, hi: number): number {
		const searchLo = Math.max(lo + TIMELINE_SAMPLE_RATE, hi - BATCH_ENERGY_VALLEY_LOOKBACK_SAMPLES)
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

	/**
	 * Evaluate S2+ trigger priority against latest settledThrough (W).
	 * Returns null when nothing should fire yet.
	 */
	evaluateTrigger(options: {
		mode: RecordingMode
		drainUntilSample?: number
		isEndFlush?: boolean
		hasFallbackText?: boolean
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
			if (!options.hasFallbackText && this.isVerifiedSilence(W, segEnd)) {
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

		// Priority 5: Regular cap >= 35s aligned to lowest-energy valley in trailing 4s
		if (bufSamples >= BATCH_MAX_CHUNK_SAMPLES) {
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
			const stageCaption = stage.reconcileCommitted(proposal.committedDisplayText, nowMs)
			const event: PublishedWindowEvent = {
				proposal,
				deduplicated: res.deduplicated,
				revision: res.revision,
				committedTurns: res.committedTurns,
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
	onTelemetry?: (info: {
		status: 'running' | 'ok' | 'fallback' | 'error'
		label: string
		detail?: string
		model?: string
		latencyMs?: number
	}) => void
	initialSamples?: Partial<Record<AudioTrack, number>>
	initialRegions?: Partial<Record<AudioTrack, number>>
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
		this.buffers = {
			mic: new TrackWatermarkBuffer({
				track: 'mic',
				initialSample: options.initialSamples?.mic ?? 0,
				initialRegion: options.initialRegions?.mic ?? 0,
			}),
			remote: new TrackWatermarkBuffer({
				track: 'remote',
				initialSample: options.initialSamples?.remote ?? 0,
				initialRegion: options.initialRegions?.remote ?? 0,
			}),
		}
		if (journalState.settledThrough.mic > 0) {
			this.buffers.mic.restoreSettledWatermark(journalState.settledThrough.mic)
		}
		if (journalState.settledThrough.remote > 0) {
			this.buffers.remote.restoreSettledWatermark(journalState.settledThrough.remote)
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
			onPublished: options.onPublished,
			barrierMaxWaitMs: options.barrierMaxWaitMs ?? BATCH_BARRIER_MAX_WAIT_MS,
			now: this.now,
		})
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

	pushAuthorizedPcm(track: AudioTrack, pcm16: Int16Array, writtenThrough: number): void {
		if (this.disposed) return
		const buf = this.buffers[track]
		buf.pushAuthorizedPcm(pcm16, writtenThrough, this.opts.getMode())
		this.maybeScheduleTrack(track)
	}

	pushMutedZeroPcm(track: AudioTrack, sampleCount: number, writtenThrough: number): void {
		if (this.disposed) return
		const buf = this.buffers[track]
		buf.pushMutedZeroPcm(sampleCount, writtenThrough)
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
		this.stages[track].pushStableDelta(text, nowMs, meta)
		this.fallbacks[track].push(text, buf.writtenThrough, streamEpoch)
		buf.notifyStreamDelta(text)
		this.maybeScheduleTrack(track)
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
			this.stages[track].setSpeakerHint(hint)
			for (const notify of this.diarWaiters[track]) notify()
			this.maybeScheduleTrack(track)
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

	maybeScheduleTrack(track: AudioTrack): void {
		if (this.disposed || this.inFlight[track]) return
		const phase = this.opts.getPhase()
		if (phase !== 'recording') return
		const buf = this.buffers[track]
		const decision = buf.evaluateTrigger({
			mode: this.opts.getMode(),
			hasFallbackText:
				this.fallbacks[track].peekRange(buf.settledThrough, buf.writtenThrough).length > 0,
		})
		if (!decision) return
		const task = this.executeDecision(track, decision, ['recording'])
			.catch(() => {})
			.finally(() => {
				if (this.inFlight[track] === task) {
					this.inFlight[track] = null
				}
				// Re-check immediately against latest W in case backlog accumulated while in flight
				if (!this.disposed && this.opts.getPhase() === 'recording') {
					this.maybeScheduleTrack(track)
				}
			})
		this.inFlight[track] = task
	}

	/**
	 * Bounded chunked drain for lifecycle transitions (pause / modeSwitch / stop).
	 * Freezes current writtenThrough, cancels non-drain in-flight calls on the closing region,
	 * settles all remaining [W, endSample) in <= 35s chunks, flushes barrier, clears stage, and opens next region.
	 */
	async drainTrack(track: AudioTrack, allowedPhases: readonly CapturePhase[]): Promise<void> {
		if (this.disposed) return
		const buf = this.buffers[track]
		const frozenEnd = buf.writtenThrough

		// Abort any stale non-drain live probe on this region and wait for its slot to settle
		this.regionAborts[track].abort()
		this.regionAborts[track] = new AbortController()
		const existing = this.inFlight[track]
		if (existing) {
			await existing.catch(() => {})
		}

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
			// Safety guarantee: prevent any loop stall if an external fence blocked advancement
			if (buf.settledThrough <= prevW) break
		}

		this.publisher.flushAll()
		this.stages[track].clear()
		this.fallbacks[track].clear()
		buf.openNextRegion()
	}

	async drainAll(allowedPhases: readonly CapturePhase[]): Promise<void> {
		await Promise.all([
			this.drainTrack('remote', allowedPhases),
			this.drainTrack('mic', allowedPhases),
		])
		this.publisher.flushAll()
	}

	dispose(): void {
		this.disposed = true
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

		buf.markAttempted(decision.probeEnd)
		this.publisher.markTrackInFlight(track, decision.loSample)

		const regionSignal = this.regionAborts[track].signal
		const deadlineController = new AbortController()
		const deadlineTimer = setTimeout(() => deadlineController.abort(), this.batchDeadlineMs)
		deadlineTimer.unref?.()
		const onRegionAbort = () => deadlineController.abort()
		regionSignal.addEventListener('abort', onRegionAbort, { once: true })

		const t0 = performance.now()
		let provider = this.opts.getBatchProvider()
		// Fail-closed privacy guard: local_only NEVER invokes cloud batch providers
		if (
			destinationPolicy === 'local_only' &&
			provider &&
			!LOCAL_BATCH_PROVIDER_IDS.has(provider.id)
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
					this.opts.onTelemetry?.({
						status: 'running',
						label: `Batch 精校 (${track === 'mic' ? '我' : '远端'})`,
						detail: `${(audioMs / 1000).toFixed(1)}s · ${decision.reason}`,
						model: provider.modelName ?? provider.id,
					})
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
				} catch (err) {
					if (this.recoveryProbeInFlight) this.recoveryProbeInFlight = false
					// If region aborted during drain/pause, exit silently without writing unresolved
					if (regionSignal.aborted && !isDrain) {
						return
					}
					batchError = this.recordProviderError(err)
				}
			} else {
				batchError = !provider
					? destinationPolicy === 'local_only'
						? 'local_batch_unavailable'
						: 'batch_provider_unavailable'
					: onCooldown
						? 'provider_cooldown'
						: 'wav_writer_unavailable'
				await this.waitForDiarCoverage(
					track,
					decision.loSample,
					decision.probeEnd,
					deadlineController.signal,
					isDrain,
				)
			}

			if (!this.checkFence(fence)) return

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
				})
			} else {
				// Degraded path: route FallbackStreamBuffer through the exact same planner & dedup rules
				const fallbackChunks = this.fallbacks[track].peekRange(expectedWatermark, decision.probeEnd)
				if (fallbackChunks.length > 0 && !this.fallbacks[track].hasOverflowed()) {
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
				this.opts.onTelemetry?.({
					status: 'ok',
					label: `Batch 等待句尾闭合 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${(audioMs / 1000).toFixed(1)}s · 水位保持`,
					model: provider?.modelName ?? provider?.id,
					latencyMs,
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

			this.opts.onTelemetry?.({
				status:
					planResult.outcome === 'committed'
						? triggerReason === 'fallback'
							? 'fallback'
							: 'ok'
						: planResult.outcome === 'unresolved'
							? 'error'
							: 'ok',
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
				model: provider?.modelName ?? provider?.id,
				latencyMs,
			})

			await this.publisher.enqueue(proposal)
			this.fallbacks[track].discardThrough(planResult.nextWatermark)
		} finally {
			clearTimeout(deadlineTimer)
			regionSignal.removeEventListener('abort', onRegionAbort)
			this.publisher.markTrackInFlight(track, null)
		}
	}
}
