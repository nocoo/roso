import { sanitizeSpeakerLabel } from '../../../shared/peopleMatch.ts'
import type { AudioTrack } from '../../../shared/types.ts'
import type { ClockPort } from '../bus/clock.ts'
import type { LiveStageCaptionSnapshot } from '../bus/events.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

const STAGE_MAX_GRAPHEMES = 380
const STAGE_MAX_AGE_MS = 12_000
const STAGE_PAUSE_GAP_MS = 450
const STAGE_PAUSE_GAP_SAMPLES = Math.round(0.45 * 16_000)

function isGenericSpeakerPlaceholder(label: string): boolean {
	return /^(?:远端|remote|我|me|未识别|未知|unknown|未区分)$/i.test(label.trim())
}

function normalizeDisplayMatch(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g, '')
}

function trimToMaxCharsFromRight(text: string, maxChars: number): string {
	const chars = Array.from(text)
	if (chars.length <= maxChars) return text
	return chars
		.slice(chars.length - maxChars)
		.join('')
		.trimStart()
}

export interface StageChunk {
	readonly text: string
	readonly audioSample: number
	readonly tsMs: number
}

export interface LiveStageCaption {
	readonly text: string
	readonly confirmedText: string
	readonly hypothesisText: string
	readonly speakerHint: string | null
	readonly startMs: number
	readonly endMs: number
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

	reconcileAdmittedThrough(cutSample: number, nowMs: number): LiveStageCaption | null {
		const cutoff = Math.max(0, Math.round(cutSample))
		this.chunks = this.chunks.filter((c) => c.audioSample > cutoff)
		this.confirmedText = joinStageChunks(this.chunks)
		return this.getSnapshot(nowMs)
	}

	reconcileCommitted(committedDisplayText: string, nowMs: number): LiveStageCaption | null {
		const committedNorm = normalizeDisplayMatch(committedDisplayText)
		if (committedNorm && this.confirmedText) {
			const curNorm = normalizeDisplayMatch(this.confirmedText)
			if (!curNorm || committedNorm.endsWith(curNorm)) {
				this.chunks = []
				this.confirmedText = ''
			} else {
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

export interface LiveStageProjectionControllerOptions {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly onStageCaptionUpdated?: (info: {
		meetingId: string
		track: AudioTrack
		caption: LiveStageCaption | null
		hadCaptionBefore: boolean
		fallback?: { speaker?: string; startMs?: number; endMs?: number }
	}) => void
}

export class LiveStageProjectionController {
	private readonly opts: LiveStageProjectionControllerOptions
	private readonly stages = new Map<string, Record<AudioTrack, LiveStageBuffer>>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: LiveStageProjectionControllerOptions) {
		this.opts = options

		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'LiveStageProjection', (ev) => {
				if (
					ev.payload.phase === 'paused' ||
					ev.payload.phase === 'draining' ||
					ev.payload.phase === 'finalizing' ||
					ev.payload.phase === 'completed' ||
					ev.payload.phase === 'discarded'
				) {
					const pair = this.stages.get(ev.meetingId)
					if (pair) {
						pair.mic.clear()
						pair.remote.clear()
					}
					if (
						ev.payload.phase === 'draining' ||
						ev.payload.phase === 'finalizing' ||
						ev.payload.phase === 'completed' ||
						ev.payload.phase === 'discarded'
					) {
						this.stages.delete(ev.meetingId)
					}
				}
			}),
			this.opts.realtimeBus.subscribe('watermark.advanced', 'LiveStageProjection', (ev) => {
				const stage = this.getOrCreateStage(ev.meetingId, ev.payload.track)
				const nowMs = this.opts.clock.now()
				const snap =
					ev.payload.admittedCutSample !== undefined
						? stage.reconcileAdmittedThrough(ev.payload.admittedCutSample, nowMs)
						: ev.payload.committedDisplayText
							? stage.reconcileCommitted(ev.payload.committedDisplayText, nowMs)
							: stage.reconcileAdmittedThrough(ev.payload.settledThrough, nowMs)
				this.publishStageSnapshot(ev.meetingId, ev.sessionEpoch, ev.payload.track, snap)
			}),
			this.opts.realtimeBus.subscribe('stt.hypothesis', 'LiveStageProjection', (ev) => {
				const stage = this.getOrCreateStage(ev.meetingId, ev.payload.track)
				const nowMs = this.opts.clock.now()
				const hadCaptionBefore = stage.getSnapshot(nowMs) !== null
				stage.setHypothesis(ev.payload.text, nowMs, {
					speaker: ev.payload.speakerLabel,
					startMs: ev.payload.startMs,
					endMs: ev.payload.endMs,
				})
				const snap = stage.getSnapshot(nowMs)
				this.publishStageSnapshot(ev.meetingId, ev.sessionEpoch, ev.payload.track, snap)
				this.opts.onStageCaptionUpdated?.({
					meetingId: ev.meetingId,
					track: ev.payload.track,
					caption: snap,
					hadCaptionBefore,
					fallback: {
						speaker: ev.payload.speakerLabel,
						startMs: ev.payload.startMs,
						endMs: ev.payload.endMs,
					},
				})
			}),
			this.opts.realtimeBus.subscribe('stt.delta', 'LiveStageProjection', (ev) => {
				if (ev.payload.preSegmentedFinal) {
					const stage = this.getOrCreateStage(ev.meetingId, ev.payload.track)
					stage.clear()
					this.publishStageSnapshot(ev.meetingId, ev.sessionEpoch, ev.payload.track, null)
					return
				}
				const stage = this.getOrCreateStage(ev.meetingId, ev.payload.track)
				const nowMs = this.opts.clock.now()
				const hadCaptionBefore = stage.getSnapshot(nowMs) !== null
				stage.pushStableDelta(ev.payload.text, nowMs, {
					speaker: ev.payload.speakerLabel,
					startMs: ev.payload.startMs,
					endMs: ev.payload.endMs,
					audioSample: ev.payload.audioSample,
				})
				const snap = stage.getSnapshot(nowMs)
				this.publishStageSnapshot(ev.meetingId, ev.sessionEpoch, ev.payload.track, snap)
				this.opts.onStageCaptionUpdated?.({
					meetingId: ev.meetingId,
					track: ev.payload.track,
					caption: snap,
					hadCaptionBefore,
					fallback: {
						speaker: ev.payload.speakerLabel,
						startMs: ev.payload.startMs,
						endMs: ev.payload.endMs,
					},
				})
			}),
			this.opts.realtimeBus.subscribe('diar.batch', 'LiveStageProjection', (ev) => {
				const stage = this.getOrCreateStage(ev.meetingId, ev.payload.track)
				const prevHint = stage.getSnapshot(this.opts.clock.now())?.speakerHint ?? null
				stage.setSpeakerHint(ev.payload.speakerHint)
				const nowMs = this.opts.clock.now()
				const snap = stage.getSnapshot(nowMs)
				if (snap && ev.payload.speakerHint !== prevHint) {
					this.publishStageSnapshot(ev.meetingId, ev.sessionEpoch, ev.payload.track, snap)
					this.opts.onStageCaptionUpdated?.({
						meetingId: ev.meetingId,
						track: ev.payload.track,
						caption: snap,
						hadCaptionBefore: true,
					})
				}
			}),
		)
	}

	private getOrCreateStage(meetingId: string, track: AudioTrack): LiveStageBuffer {
		let pair = this.stages.get(meetingId)
		if (!pair) {
			pair = { mic: new LiveStageBuffer(), remote: new LiveStageBuffer() }
			this.stages.set(meetingId, pair)
		}
		return pair[track]
	}

	getSnapshot(meetingId: string, track: AudioTrack): LiveStageCaption | null {
		return this.stages.get(meetingId)?.[track].getSnapshot(this.opts.clock.now()) ?? null
	}

	resetSpeakerHint(meetingId: string, track: AudioTrack): void {
		this.stages.get(meetingId)?.[track].setSpeakerHint(null)
	}

	private publishStageSnapshot(
		meetingId: string,
		sessionEpoch: number,
		track: AudioTrack,
		snap: LiveStageCaption | null,
	): void {
		const caption: LiveStageCaptionSnapshot | null = snap
			? {
					track,
					committedTailText: snap.confirmedText,
					hypothesisText: snap.hypothesisText,
					displayText: snap.text,
					speakerHint: snap.speakerHint,
					updatedAtMs: this.opts.clock.now(),
				}
			: null
		this.opts.realtimeBus.publish(
			{
				meetingId,
				sessionEpoch,
				type: 'stage.caption_updated',
				payload: { track, caption },
			},
			'LiveStageProjection',
		)
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		this.stages.clear()
	}
}
