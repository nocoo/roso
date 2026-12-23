import { createHash } from 'node:crypto'
import type { AudioTrack, TranscriptTurn, TurnParalinguistics } from '../shared/types.ts'
import { formatTurnClock } from './substrate/validators.ts'

export const TIMELINE_SAMPLE_RATE = 16_000
export const CONFIDENCE_RULE_VERSION = 1

export type SampleSpan = readonly [lo: number, hi: number]

export interface TimelineAsset {
	samples: number
	sampleRate: 16000
	pcmSha256: string | null
}

export interface MediaBlock {
	track: AudioTrack
	seq: number
	region: number
	first: number
	pcm: SampleSpan
	pieces: string[]
	est: SampleSpan[]
}

export type DiarActivity = readonly [lo: number, hi: number, run: string]
export type DiarAssignment = readonly [run: string, voice: string | null]

export interface DiarSnapshot {
	covered: SampleSpan[]
	activity: DiarActivity[]
	assignments: DiarAssignment[]
}

export type CutFlag = 'mixed' | 'overlap' | 'low_margin' | 'no_punct' | 'uncovered' | 'ambiguous'

export interface CutStart {
	id: string
	at: number
	voice: string | null
	personId?: string
	speakerOverride?: string
	confidence: number
	flags: CutFlag[]
	overlap?: boolean
	/** Internal preservation for migrated historical turns only. */
	refined?: boolean
}

export interface CutPlan {
	/** Half-open Take 0 piece range [first, after) covered by this complete local partition. */
	base: SampleSpan
	starts: CutStart[]
}

export interface TimingAlignClip {
	base: SampleSpan
	times: SampleSpan[]
}

export interface AlternateTakeTurn {
	id: string
	first: number
	after: number
	speaker: string
	voice?: string | null
	personId?: string
	overlap?: boolean
	refined?: boolean
	startMs?: number
	endMs?: number
	/** Immutable publication anchor ordering across dual tracks. */
	pubSeq?: number
}

export interface AlternateTakeClip {
	/** Half-open Take 0 piece range [first, after) replaced by this take. */
	base: SampleSpan
	pcm: SampleSpan
	pieces: string[]
	times: SampleSpan[]
	/** Optional multi-turn partition inside this take (used by MCP put/replace_window/insert). */
	turns?: AlternateTakeTurn[]
	/** If true, hides [base[0], base[1]) non-destructively (used by MCP delete_turn). */
	deleted?: boolean
}

export interface TextFixClip {
	base: SampleSpan
	display: string
}

export interface TimelineLanePayloads {
	asset: TimelineAsset
	'acoustic.diar': DiarSnapshot
	'cut.auto': CutPlan
	'cut.ai': CutPlan
	'cut.user': CutPlan
	'timing.align': TimingAlignClip
	'take.asr': AlternateTakeClip
	'take.external': AlternateTakeClip
	'text.user': TextFixClip
}

export type TimelineLaneKind = keyof TimelineLanePayloads

export type TimelineClip = {
	[K in TimelineLaneKind]: {
		track: AudioTrack
		kind: K
		key: string
		basis: string
		value: TimelineLanePayloads[K]
	}
}[TimelineLaneKind]

export const ALLOWED_TIMELINE_LANES: ReadonlySet<string> = new Set<TimelineLaneKind>([
	'asset',
	'acoustic.diar',
	'cut.auto',
	'cut.ai',
	'cut.user',
	'timing.align',
	'take.asr',
	'take.external',
	'text.user',
])

export interface TurnEnrichment {
	translation?: string
	paralinguistics?: TurnParalinguistics
}

export interface ComposedTurnDiagnostic {
	turn: TranscriptTurn
	track: AudioTrack
	blockSeq: number
	firstPiece: number
	afterPiece: number
	samples: SampleSpan
	voice: string | null
	personId?: string
	confidence: number
	flags: CutFlag[]
	sourceLane: 'cut.auto' | 'cut.ai' | 'cut.user' | 'take.asr' | 'take.external'
}

export interface ComposeTimelineOptions {
	resolveSpeaker?: (input: {
		track: AudioTrack
		voice: string | null
		personId?: string
		speakerOverride?: string
	}) => string
	enrichments?: ReadonlyMap<string, TurnEnrichment>
}

export function samplesToStartMs(samples: number): number {
	return Math.max(0, Math.round((samples * 1000) / TIMELINE_SAMPLE_RATE))
}

export function samplesToEndMs(samples: number): number {
	return Math.max(0, Math.round((samples * 1000) / TIMELINE_SAMPLE_RATE))
}

export function msToSamples(ms: number): number {
	return Math.max(0, Math.round((ms * TIMELINE_SAMPLE_RATE) / 1000))
}

export function computeClipBasis(input: unknown): string {
	return createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16)
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
const ATTACH_TRAILING_RE = /^[\s,，、.。?？!！;；:：…·—\-~～'"”’」』》】）)\]％%]+$/
const ATTACH_LEADING_RE = /^[([（【《「『“‘"']+$/
const WORD_CHAR_RE = /[A-Za-z0-9_'-]/
const CLAUSE_OR_SENTENCE_PUNCT_RE = /[,，、.。?？!！;；:：…]\s*$/
const SENTENCE_END_PUNCT_RE = /[.。?？!！…]["”’」』》】）)\]]*\s*$/

/**
 * Losslessly tokenize text into lexical pieces such that `pieces.join('') === text`.
 * Trailing punctuation and whitespace stay glued to their preceding host piece so cuts
 * never strand orphan punctuation marks like "？" or ".".
 */
export function tokenizeLosslessPieces(text: string): string[] {
	if (!text) return []
	const chars = Array.from(text)
	const pieces: string[] = []
	let i = 0

	while (i < chars.length) {
		const ch = chars[i] ?? ''

		// Leading opening punctuation attaches to the next token when possible
		if (ATTACH_LEADING_RE.test(ch)) {
			let lead = ch
			i += 1
			while (i < chars.length && ATTACH_LEADING_RE.test(chars[i] ?? '')) {
				lead += chars[i] ?? ''
				i += 1
			}
			if (i < chars.length) {
				const next = chars[i] ?? ''
				if (CJK_CHAR_RE.test(next)) {
					let token = lead + next
					i += 1
					while (i < chars.length && ATTACH_TRAILING_RE.test(chars[i] ?? '')) {
						token += chars[i] ?? ''
						i += 1
					}
					pieces.push(token)
					continue
				}
				if (WORD_CHAR_RE.test(next)) {
					let token = lead
					while (i < chars.length && WORD_CHAR_RE.test(chars[i] ?? '')) {
						token += chars[i] ?? ''
						i += 1
					}
					while (i < chars.length && ATTACH_TRAILING_RE.test(chars[i] ?? '')) {
						token += chars[i] ?? ''
						i += 1
					}
					pieces.push(token)
					continue
				}
			}
			if (pieces.length > 0) {
				pieces[pieces.length - 1] = `${pieces[pieces.length - 1]}${lead}`
			} else {
				pieces.push(lead)
			}
			continue
		}

		// Trailing punctuation/whitespace attaches to the previous piece when one exists
		if (ATTACH_TRAILING_RE.test(ch)) {
			let run = ch
			i += 1
			while (i < chars.length && ATTACH_TRAILING_RE.test(chars[i] ?? '')) {
				run += chars[i] ?? ''
				i += 1
			}
			if (pieces.length > 0) {
				pieces[pieces.length - 1] = `${pieces[pieces.length - 1]}${run}`
			} else {
				pieces.push(run)
			}
			continue
		}

		// CJK character: one lexical unit + attached trailing punctuation/space
		if (CJK_CHAR_RE.test(ch)) {
			let token = ch
			i += 1
			while (i < chars.length && ATTACH_TRAILING_RE.test(chars[i] ?? '')) {
				token += chars[i] ?? ''
				i += 1
			}
			pieces.push(token)
			continue
		}

		// Latin/alphanumeric word + attached trailing punctuation/space
		if (WORD_CHAR_RE.test(ch)) {
			let token = ch
			i += 1
			while (i < chars.length && WORD_CHAR_RE.test(chars[i] ?? '')) {
				token += chars[i] ?? ''
				i += 1
			}
			while (i < chars.length && ATTACH_TRAILING_RE.test(chars[i] ?? '')) {
				token += chars[i] ?? ''
				i += 1
			}
			pieces.push(token)
			continue
		}

		// Any other symbol/emoji: single grapheme + trailing punctuation/space
		let token = ch
		i += 1
		while (i < chars.length && ATTACH_TRAILING_RE.test(chars[i] ?? '')) {
			token += chars[i] ?? ''
			i += 1
		}
		pieces.push(token)
	}

	return pieces
}

export function pieceHasClauseOrSentencePunct(piece: string): boolean {
	return CLAUSE_OR_SENTENCE_PUNCT_RE.test(piece)
}

export function textEndsWithSentencePunct(text: string): boolean {
	return SENTENCE_END_PUNCT_RE.test(text.trimEnd())
}

export function pieceLexicalWeight(piece: string): number {
	const trimmed = piece.trim()
	if (!trimmed) return 0.25
	if (CJK_CHAR_RE.test(trimmed)) return 1
	const alnum = trimmed.replace(/[^A-Za-z0-9]/g, '').length
	if (alnum > 0) return Math.max(1, Math.ceil(alnum / 4))
	return 0.5
}

/**
 * Bilingual semantic length unit used by unified soft-cut rules:
 * 1 English word = 1 unit, 1 CJK character = 0.45 unit (~40 CJK chars ~= 18 English words).
 */
export function pieceSemanticUnits(piece: string): number {
	const trimmed = piece.trim()
	if (!trimmed) return 0
	if (CJK_CHAR_RE.test(trimmed)) {
		const cjkCount = Array.from(trimmed).filter((ch) => CJK_CHAR_RE.test(ch)).length
		return Math.max(0.45, cjkCount * 0.45)
	}
	if (/[A-Za-z0-9]/.test(trimmed)) return 1
	return 0
}

const CJK_MODAL_FINAL_RE = /[吧吗呢呀嘛啦哦哈啊]$/
const CJK_MODAL_FOLLOW_RE = /^[吧吗呢呀嘛啦哦哈啊的了]/
const CJK_CLAUSE_END_BIGRAMS = new Set([
	'对吧',
	'是吧',
	'好吧',
	'行吧',
	'了吧',
	'对了',
	'好了',
	'行了',
	'完了',
	'这样',
	'的话',
	'而已',
])
const CJK_CLAUSE_END_TRIGRAMS = new Set(['对不对', '是不是', '没问题', '差不多', '可以的'])
const CJK_CLAUSE_START_BIGRAMS = new Set([
	'然后',
	'所以',
	'但是',
	'不过',
	'因为',
	'其实',
	'另外',
	'而且',
	'如果',
	'那么',
	'还有',
	'同时',
	'就是',
])
const CJK_CLAUSE_START_TRIGRAMS = new Set(['就是说', '换句话', '那我们'])

export function isPureCjkPiece(piece: string): boolean {
	const trimmed = piece.trim()
	return trimmed.length > 0 && CJK_CHAR_RE.test(trimmed) && !/[A-Za-z0-9]/.test(trimmed)
}

/**
 * Score a candidate cut between `pieces[cutIdx - 1]` and `pieces[cutIdx]` for unpunctuated Chinese speech.
 * Returns 2 for clear sentence-final particle / discourse-starter boundaries, 1 for whitespace/script boundaries, 0 otherwise.
 */
export function scoreCjkSoftBoundary(pieces: readonly string[], cutIdx: number): 0 | 1 | 2 {
	if (cutIdx <= 0 || cutIdx > pieces.length) return 0
	const prev1 = (pieces[cutIdx - 1] ?? '').trim()
	const prev2 = cutIdx >= 2 ? (pieces[cutIdx - 2] ?? '').trim() : ''
	const prev3 = cutIdx >= 3 ? (pieces[cutIdx - 3] ?? '').trim() : ''
	const next1 = cutIdx < pieces.length ? (pieces[cutIdx] ?? '').trim() : ''
	const next2 = cutIdx + 1 < pieces.length ? (pieces[cutIdx + 1] ?? '').trim() : ''
	const next3 = cutIdx + 2 < pieces.length ? (pieces[cutIdx + 2] ?? '').trim() : ''

	if (prev1 && CJK_MODAL_FINAL_RE.test(prev1) && (!next1 || !CJK_MODAL_FOLLOW_RE.test(next1))) {
		return 2
	}
	if (prev2 && prev1 && CJK_CLAUSE_END_BIGRAMS.has(`${prev2}${prev1}`)) {
		return 2
	}
	if (prev3 && prev2 && prev1 && CJK_CLAUSE_END_TRIGRAMS.has(`${prev3}${prev2}${prev1}`)) {
		return 2
	}
	if (next1 && next2 && CJK_CLAUSE_START_BIGRAMS.has(`${next1}${next2}`)) {
		return 2
	}
	if (next1 && next2 && next3 && CJK_CLAUSE_START_TRIGRAMS.has(`${next1}${next2}${next3}`)) {
		return 2
	}
	if (/\s$/.test(pieces[cutIdx - 1] ?? '')) {
		return 1
	}
	if (prev1 && next1 && isPureCjkPiece(prev1) !== isPureCjkPiece(next1)) {
		return 1
	}
	return 0
}

export const SEMANTIC_SENTENCE_UNITS = 18
export const SEMANTIC_SENTENCE_DURATION_SAMPLES = 10 * TIMELINE_SAMPLE_RATE // 10s
export const SEMANTIC_SENTENCE_PAUSE_SAMPLES = Math.round(0.7 * TIMELINE_SAMPLE_RATE) // 700ms
export const UNPUNCT_PAUSE_CLOSE_SAMPLES = Math.round(0.45 * TIMELINE_SAMPLE_RATE) // 450ms
export const SHORT_PAUSE_SNAP_SAMPLES = Math.round(0.16 * TIMELINE_SAMPLE_RATE) // 160ms
export const LONG_PAUSE_CLOSE_SAMPLES = Math.round(1.8 * TIMELINE_SAMPLE_RATE) // 1.8s
export const SOFT_LENGTH_CAP_UNITS = 55
export const SOFT_LENGTH_CAP_SAMPLES = 24 * TIMELINE_SAMPLE_RATE // 24s
export const HARD_LENGTH_CAP_UNITS = 75
export const HARD_LENGTH_CAP_SAMPLES = 32 * TIMELINE_SAMPLE_RATE // 32s

export function normalizeSpans(spans: readonly SampleSpan[]): SampleSpan[] {
	const valid = spans
		.filter(([lo, hi]) => Number.isFinite(lo) && Number.isFinite(hi) && hi > lo)
		.map(([lo, hi]): SampleSpan => [Math.max(0, Math.round(lo)), Math.max(0, Math.round(hi))])
		.sort((a, b) => a[0] - b[0] || a[1] - b[1])
	if (valid.length <= 1) return valid
	const merged: SampleSpan[] = [valid[0]!]
	for (let i = 1; i < valid.length; i++) {
		const cur = valid[i]!
		const prev = merged[merged.length - 1]!
		if (cur[0] <= prev[1]) {
			merged[merged.length - 1] = [prev[0], Math.max(prev[1], cur[1])]
		} else {
			merged.push(cur)
		}
	}
	return merged
}

export function intersectSpans(a: readonly SampleSpan[], b: readonly SampleSpan[]): SampleSpan[] {
	const out: SampleSpan[] = []
	let i = 0
	let j = 0
	while (i < a.length && j < b.length) {
		const sa = a[i]!
		const sb = b[j]!
		const lo = Math.max(sa[0], sb[0])
		const hi = Math.min(sa[1], sb[1])
		if (hi > lo) out.push([lo, hi])
		if (sa[1] < sb[1]) i += 1
		else j += 1
	}
	return out
}

export function subtractSpans(
	base: readonly SampleSpan[],
	cut: readonly SampleSpan[],
): SampleSpan[] {
	if (base.length === 0) return []
	if (cut.length === 0) return normalizeSpans(base)
	const normBase = normalizeSpans(base)
	const normCut = normalizeSpans(cut)
	const out: SampleSpan[] = []
	let j = 0
	for (const [bLo, bHi] of normBase) {
		let cur = bLo
		while (j < normCut.length && normCut[j]![1] <= cur) j += 1
		let k = j
		while (k < normCut.length && normCut[k]![0] < bHi) {
			const [cLo, cHi] = normCut[k]!
			if (cLo > cur) out.push([cur, Math.min(cLo, bHi)])
			cur = Math.max(cur, cHi)
			if (cur >= bHi) break
			k += 1
		}
		if (cur < bHi) out.push([cur, bHi])
	}
	return out
}

export function totalSpanDuration(spans: readonly SampleSpan[]): number {
	let sum = 0
	for (const [lo, hi] of spans) {
		if (hi > lo) sum += hi - lo
	}
	return sum
}

export function clipSpansToWindow(spans: readonly SampleSpan[], window: SampleSpan): SampleSpan[] {
	if (window[1] <= window[0]) return []
	return intersectSpans(normalizeSpans(spans), [window])
}

/**
 * Estimate ordered non-overlapping sample spans for each piece over voiced audio inside `bracket`.
 */
export function estimatePieceSpans(
	pieces: readonly string[],
	voicedSpans: readonly SampleSpan[],
	bracket: SampleSpan,
): SampleSpan[] {
	if (pieces.length === 0) return []
	const lo = Math.max(0, Math.round(bracket[0]))
	const hi = Math.max(lo, Math.round(bracket[1]))
	if (hi === lo) {
		return pieces.map((): SampleSpan => [lo, lo])
	}
	const clippedVoiced = clipSpansToWindow(voicedSpans, [lo, hi])
	const active: SampleSpan[] = clippedVoiced.length > 0 ? clippedVoiced : [[lo, hi]]
	const totalActive = totalSpanDuration(active)
	const weights = pieces.map(pieceLexicalWeight)
	const totalWeight = weights.reduce((acc, w) => acc + w, 0)

	const sampleAtCumulative = (cum: number, isStart: boolean): number => {
		let rem = Math.max(0, Math.min(totalActive, cum))
		for (let i = 0; i < active.length; i++) {
			const [s0, s1] = active[i]!
			const len = s1 - s0
			const fitsHere = isStart ? rem < len : rem <= len
			if (fitsHere || i === active.length - 1) {
				return Math.min(s1, s0 + Math.round(rem))
			}
			rem -= len
		}
		return hi
	}

	const result: SampleSpan[] = []
	let accWeight = 0
	let prevEnd = active[0]![0]
	for (let i = 0; i < pieces.length; i++) {
		const startSample =
			i === 0
				? active[0]![0]
				: Math.min(
						hi,
						Math.max(prevEnd, sampleAtCumulative((accWeight / totalWeight) * totalActive, true)),
					)
		accWeight += weights[i]!
		const rawEnd =
			i === pieces.length - 1
				? active[active.length - 1]![1]
				: sampleAtCumulative((accWeight / totalWeight) * totalActive, false)
		const endSample = Math.min(hi, Math.max(startSample, rawEnd))
		result.push([startSample, endSample])
		prevEnd = endSample
	}
	return result
}

export interface AcousticWindowSweep {
	denominatorSamples: number
	coveredSamples: number
	simultaneousSamples: number
	/** Sole-active clean samples per verified voice inside the denominator domain. */
	soleVoiceSamples: Map<string, number>
	/** Distinct sequential verified voices with >= 160ms clean sole-active speech. */
	distinctCleanVoices: string[]
	/** Ordered clean sole-active spans for verified voices. */
	cleanVoiceSpans: Array<{ lo: number; hi: number; voice: string }>
}

const MIN_MIXED_VOICE_SAMPLES = Math.round(0.16 * TIMELINE_SAMPLE_RATE) // 160ms

/**
 * Sweep diarization activity endpoints inside `window`, unioning duplicate coverage per run,
 * separating true simultaneous overlap from sequential distinct speakers.
 */
export function sweepAcousticWindow(
	window: SampleSpan,
	diar: DiarSnapshot | null,
	voicedSpans: readonly SampleSpan[] | null,
): AcousticWindowSweep {
	const [wLo, wHi] = window
	if (wHi <= wLo) {
		return {
			denominatorSamples: 0,
			coveredSamples: 0,
			simultaneousSamples: 0,
			soleVoiceSamples: new Map(),
			distinctCleanVoices: [],
			cleanVoiceSpans: [],
		}
	}
	const denomSpans: SampleSpan[] =
		voicedSpans === null ? [window] : clipSpansToWindow(voicedSpans, window)
	const denominatorSamples = totalSpanDuration(denomSpans)
	if (denominatorSamples <= 0) {
		return {
			denominatorSamples: 0,
			coveredSamples: 0,
			simultaneousSamples: 0,
			soleVoiceSamples: new Map(),
			distinctCleanVoices: [],
			cleanVoiceSpans: [],
		}
	}

	if (!diar) {
		return {
			denominatorSamples,
			coveredSamples: 0,
			simultaneousSamples: 0,
			soleVoiceSamples: new Map(),
			distinctCleanVoices: [],
			cleanVoiceSpans: [],
		}
	}

	const coveredSamples = totalSpanDuration(intersectSpans(normalizeSpans(diar.covered), denomSpans))
	const voiceByRun = new Map<string, string | null>()
	for (const [run, voice] of diar.assignments) {
		voiceByRun.set(run, voice)
	}

	// Union duplicate intervals per run ID
	const byRun = new Map<string, SampleSpan[]>()
	for (const [aLo, aHi, run] of diar.activity) {
		const lo = Math.max(wLo, Math.round(aLo))
		const hi = Math.min(wHi, Math.round(aHi))
		if (hi <= lo) continue
		const list = byRun.get(run)
		if (list) list.push([lo, hi])
		else byRun.set(run, [[lo, hi]])
	}

	const events: Array<{ pos: number; delta: 1 | -1; run: string }> = []
	for (const [run, spans] of byRun) {
		for (const [lo, hi] of normalizeSpans(spans)) {
			events.push({ pos: lo, delta: 1, run })
			events.push({ pos: hi, delta: -1, run })
		}
	}
	events.sort((a, b) => a.pos - b.pos || a.delta - b.delta)

	const activeRuns = new Set<string>()
	const simultaneousRaw: SampleSpan[] = []
	const cleanVoiceRaw: Array<{ lo: number; hi: number; voice: string }> = []

	let idx = 0
	while (idx < events.length) {
		const curPos = events[idx]!.pos
		while (idx < events.length && events[idx]!.pos === curPos) {
			const ev = events[idx]!
			if (ev.delta === 1) activeRuns.add(ev.run)
			else activeRuns.delete(ev.run)
			idx += 1
		}
		const nextPos = idx < events.length ? events[idx]!.pos : curPos
		if (nextPos <= curPos || activeRuns.size === 0) continue

		if (activeRuns.size >= 2) {
			// Check whether active runs represent >=2 distinct runs (simultaneous speech)
			simultaneousRaw.push([curPos, nextPos])
		} else {
			const [onlyRun] = activeRuns
			const voice = onlyRun ? (voiceByRun.get(onlyRun) ?? null) : null
			if (voice) {
				const prev = cleanVoiceRaw[cleanVoiceRaw.length - 1]
				if (prev && prev.voice === voice && prev.hi === curPos) {
					prev.hi = nextPos
				} else {
					cleanVoiceRaw.push({ lo: curPos, hi: nextPos, voice })
				}
			}
		}
	}

	const simultaneousSamples = totalSpanDuration(
		intersectSpans(normalizeSpans(simultaneousRaw), denomSpans),
	)

	const soleVoiceSamples = new Map<string, number>()
	const voicedCleanSpans: Array<{ lo: number; hi: number; voice: string }> = []
	for (const seg of cleanVoiceRaw) {
		const clipped = intersectSpans([[seg.lo, seg.hi]], denomSpans)
		let dur = 0
		for (const [cLo, cHi] of clipped) {
			if (cHi > cLo) {
				dur += cHi - cLo
				voicedCleanSpans.push({ lo: cLo, hi: cHi, voice: seg.voice })
			}
		}
		if (dur > 0) {
			soleVoiceSamples.set(seg.voice, (soleVoiceSamples.get(seg.voice) ?? 0) + dur)
		}
	}

	const distinctCleanVoices: string[] = []
	for (const [voice, dur] of soleVoiceSamples) {
		if (dur >= MIN_MIXED_VOICE_SAMPLES) {
			distinctCleanVoices.push(voice)
		}
	}

	return {
		denominatorSamples,
		coveredSamples,
		simultaneousSamples,
		soleVoiceSamples,
		distinctCleanVoices,
		cleanVoiceSpans: voicedCleanSpans,
	}
}

export function pickWinnerAndMargin(sweep: AcousticWindowSweep): {
	winner: string | null
	winnerShare: number
	margin: number
	coverage: number
	overlapRatio: number
} {
	const D = sweep.denominatorSamples
	if (D <= 0) {
		return { winner: null, winnerShare: 0, margin: 0, coverage: 0, overlapRatio: 0 }
	}
	const coverage = Math.min(1, sweep.coveredSamples / D)
	const overlapRatio = Math.min(1, sweep.simultaneousSamples / D)
	let bestVoice: string | null = null
	let bestDur = 0
	let secondDur = 0
	for (const [voice, dur] of sweep.soleVoiceSamples) {
		if (dur > bestDur) {
			secondDur = bestDur
			bestDur = dur
			bestVoice = voice
		} else if (dur > secondDur) {
			secondDur = dur
		}
	}
	const winnerShare = bestDur / D
	const margin = Math.max(0, (bestDur - secondDur) / D)
	return { winner: bestVoice, winnerShare, margin, coverage, overlapRatio }
}

export interface CutConfidenceInput {
	left: AcousticWindowSweep | null
	right: AcousticWindowSweep
	aligned: boolean
	hasPunct: boolean
	hasPauseGap: boolean
	isKnownSingleSource: boolean
	ambiguous: boolean
	mixed: boolean
}

/**
 * Deterministic, explainable cut confidence score in [0, 1] used strictly internally
 * to rank review candidates (never displayed to end users).
 */
export function computeCutConfidence(input: CutConfidenceInput): {
	confidence: number
	flags: CutFlag[]
} {
	let C: number
	let M: number
	let O: number

	if (input.isKnownSingleSource) {
		C = 1
		M = 1
		O = 0
	} else {
		const rightStats = pickWinnerAndMargin(input.right)
		if (input.left !== null) {
			const leftStats = pickWinnerAndMargin(input.left)
			C = Math.min(leftStats.coverage, rightStats.coverage)
			M = Math.min(leftStats.margin, rightStats.margin)
			O = Math.max(leftStats.overlapRatio, rightStats.overlapRatio)
		} else {
			C = rightStats.coverage
			M = rightStats.margin
			O = rightStats.overlapRatio
		}
	}

	const T = input.aligned ? 1 : 0
	const P = input.hasPunct || input.hasPauseGap ? 1 : 0

	const uncovered = C < 0.9
	const lowMargin = M < 0.35
	const hasOverlap = O > 0
	const highOverlap = O >= 0.1

	const cMilli = Math.max(0, Math.min(1000, Math.floor(C * 1000)))
	const mMilli = Math.max(0, Math.min(1000, Math.floor(M * 1000)))
	const oMilli = Math.max(0, Math.min(1000, Math.ceil(O * 1000)))
	const pMilli = P * 1000
	const tMilli = T * 1000

	const flags: CutFlag[] = []
	if (uncovered) flags.push('uncovered')
	if (lowMargin) flags.push('low_margin')
	if (hasOverlap) flags.push('overlap')
	if (!input.hasPunct) flags.push('no_punct')
	if (input.ambiguous) flags.push('ambiguous')
	if (input.mixed) flags.push('mixed')

	// Fixed-point milli-score with strict pre-rounding threshold gating (89.96% stays capped)
	let qMilli = Math.floor(
		(350 * cMilli + 350 * mMilli + 150 * (1000 - oMilli) + 100 * pMilli + 50 * tMilli) / 1000,
	)
	if (uncovered || lowMargin || highOverlap || input.ambiguous || input.mixed) {
		qMilli = Math.min(qMilli, 690)
	}
	const confidence = Math.max(0, Math.min(1000, qMilli)) / 1000
	return { confidence, flags }
}

const TRANSITION_TOLERANCE_SAMPLES = Math.round(0.08 * TIMELINE_SAMPLE_RATE) // ±80ms
const CONFIDENCE_SIDE_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 500ms
const PAUSE_SUPPORT_SAMPLES = Math.round(0.24 * TIMELINE_SAMPLE_RATE) // 240ms

export interface ProposeBlockCutsInput {
	block: MediaBlock
	diar: DiarSnapshot | null
	voicedSpans: readonly SampleSpan[] | null
	prevTail?: {
		span: SampleSpan
		lastPiece: string
		diar: DiarSnapshot | null
		voicedSpans: readonly SampleSpan[] | null
		aligned: boolean
	} | null
	aligned?: boolean
	isDedicatedSingleSourceMic?: boolean
	allocateId: () => string
}

/**
 * Pure automatic cut proposal for one admitted MediaBlock.
 * Never fabricates cuts on ambiguous seams; marks mixed/uncertain rows honestly for targeted review.
 */
export function proposeBlockCuts(input: ProposeBlockCutsInput): CutPlan {
	const { block, diar, voicedSpans, allocateId } = input
	const n = block.pieces.length
	const base: SampleSpan = [block.first, block.first + n]
	if (n === 0) {
		return { base, starts: [] }
	}

	const isSingleSource = Boolean(input.isDedicatedSingleSourceMic)
	const blockSweep = isSingleSource ? null : sweepAcousticWindow(block.pcm, diar, voicedSpans)

	// Find clean transitions between successive distinct verified voices
	const splitLocalIndices: number[] = []
	const ambiguousRanges: SampleSpan[] = []
	if (blockSweep && blockSweep.cleanVoiceSpans.length >= 2) {
		// Collapse adjacent same-voice clean spans
		const runs: Array<{ lo: number; hi: number; voice: string }> = []
		for (const seg of blockSweep.cleanVoiceSpans) {
			const prev = runs[runs.length - 1]
			if (prev && prev.voice === seg.voice) {
				prev.hi = Math.max(prev.hi, seg.hi)
			} else {
				runs.push({ ...seg })
			}
		}

		for (let r = 0; r < runs.length - 1; r++) {
			const leftRun = runs[r]!
			const rightRun = runs[r + 1]!
			if (leftRun.voice === rightRun.voice) continue
			if (
				leftRun.hi - leftRun.lo < MIN_MIXED_VOICE_SAMPLES ||
				rightRun.hi - rightRun.lo < MIN_MIXED_VOICE_SAMPLES
			) {
				continue
			}

			// Apply ±80ms tolerance ONLY on exact contact (rightRun.lo <= leftRun.hi); positive gaps never expand
			const touching = rightRun.lo <= leftRun.hi
			const gapLo = touching
				? Math.min(leftRun.hi, rightRun.lo) - TRANSITION_TOLERANCE_SAMPLES
				: leftRun.hi
			const gapHi = touching
				? Math.max(leftRun.hi, rightRun.lo) + TRANSITION_TOLERANCE_SAMPLES
				: rightRun.lo
			const candidateEdges: number[] = []
			const lastSplit = splitLocalIndices[splitLocalIndices.length - 1] ?? 0

			for (let edge = Math.max(1, lastSplit + 1); edge < n; edge++) {
				const prevEnd = block.est[edge - 1]![1]
				const nextStart = block.est[edge]![0]
				if (nextStart >= gapLo && prevEnd <= gapHi) {
					candidateEdges.push(edge)
				}
			}

			if (candidateEdges.length === 1) {
				splitLocalIndices.push(candidateEdges[0]!)
			} else if (candidateEdges.length === 0) {
				// Lagged transition missed the exact ±80ms contact: snap if there is a unique sentence boundary within ±1.5s
				const snapPad = Math.round(1.5 * TIMELINE_SAMPLE_RATE)
				const midSample = Math.round((leftRun.hi + rightRun.lo) / 2)
				const sentenceEdges: number[] = []
				for (let edge = Math.max(1, lastSplit + 1); edge < n; edge++) {
					const edgeSample = block.est[edge]![0]
					if (
						Math.abs(edgeSample - midSample) <= snapPad &&
						textEndsWithSentencePunct(block.pieces[edge - 1] ?? '')
					) {
						sentenceEdges.push(edge)
					}
				}
				if (sentenceEdges.length === 1) {
					splitLocalIndices.push(sentenceEdges[0]!)
				} else {
					ambiguousRanges.push([
						Math.min(leftRun.hi, rightRun.lo),
						Math.max(leftRun.hi, rightRun.lo),
					])
				}
			} else {
				ambiguousRanges.push([Math.min(leftRun.hi, rightRun.lo), Math.max(leftRun.hi, rightRun.lo)])
			}
		}
	}

	const boundaries = [0, ...splitLocalIndices, n]
	const starts: CutStart[] = []

	for (let s = 0; s < boundaries.length - 1; s++) {
		const loIdx = boundaries[s]!
		const hiIdx = boundaries[s + 1]!
		const segLoSample = block.est[loIdx]![0]
		const segHiSample = block.est[hiIdx - 1]![1]
		const segSpan: SampleSpan = [segLoSample, Math.max(segLoSample + 1, segHiSample)]

		let voice: string | null = null
		let overlap = false
		let mixed = false

		if (isSingleSource) {
			voice = null
		} else {
			const segSweep = sweepAcousticWindow(segSpan, diar, voicedSpans)
			const stats = pickWinnerAndMargin(segSweep)
			if (
				stats.coverage >= 0.9 &&
				stats.winner &&
				stats.winnerShare >= 0.6 &&
				stats.margin >= 0.35
			) {
				voice = stats.winner
			}
			overlap = segSweep.simultaneousSamples > 0
			mixed = segSweep.distinctCleanVoices.length >= 2
		}

		// Compute edge confidence over up to 500ms per side
		const rightWindow: SampleSpan = [
			segLoSample,
			Math.min(segHiSample, segLoSample + CONFIDENCE_SIDE_SAMPLES),
		]
		const rightSweep = sweepAcousticWindow(rightWindow, diar, voicedSpans)

		let leftSweep: AcousticWindowSweep | null = null
		let hasPunct = true
		let hasPauseGap = false
		let aligned = Boolean(input.aligned)

		if (loIdx > 0) {
			const prevSegLo = block.est[boundaries[s - 1]!]![0]
			const prevPieceEnd = block.est[loIdx - 1]![1]
			const leftWindow: SampleSpan = [
				Math.max(prevSegLo, prevPieceEnd - CONFIDENCE_SIDE_SAMPLES),
				prevPieceEnd,
			]
			leftSweep = sweepAcousticWindow(leftWindow, diar, voicedSpans)
			hasPunct = pieceHasClauseOrSentencePunct(block.pieces[loIdx - 1] ?? '')
			hasPauseGap = segLoSample - prevPieceEnd >= PAUSE_SUPPORT_SAMPLES
		} else if (input.prevTail) {
			const prevEnd = input.prevTail.span[1]
			const leftWindow: SampleSpan = [
				Math.max(input.prevTail.span[0], prevEnd - CONFIDENCE_SIDE_SAMPLES),
				prevEnd,
			]
			leftSweep = sweepAcousticWindow(leftWindow, input.prevTail.diar, input.prevTail.voicedSpans)
			hasPunct = pieceHasClauseOrSentencePunct(input.prevTail.lastPiece)
			hasPauseGap = segLoSample - prevEnd >= PAUSE_SUPPORT_SAMPLES
			aligned = Boolean(input.aligned && input.prevTail.aligned)
		}

		const rowAmbiguous = ambiguousRanges.some(
			([aLo, aHi]) => aLo <= segHiSample && aHi >= segLoSample,
		)
		const { confidence, flags } = computeCutConfidence({
			left: leftSweep,
			right: rightSweep,
			aligned,
			hasPunct,
			hasPauseGap,
			isKnownSingleSource: isSingleSource,
			ambiguous: rowAmbiguous,
			mixed,
		})

		starts.push({
			id: allocateId(),
			at: block.first + loIdx,
			voice,
			confidence,
			flags,
			...(overlap ? { overlap: true } : {}),
		})
	}

	return { base, starts }
}

export interface PlanContinuousTrackCutsInput {
	blocks: readonly MediaBlock[]
	diar: DiarSnapshot | null
	voicedSpans: readonly SampleSpan[] | null
	prevTail?: ProposeBlockCutsInput['prevTail']
	atdTurnEndSamples?: readonly number[]
	isDedicatedSingleSourceMic?: boolean
	/** Optional historical lag shift (samples) subtracted from raw piece estimates during offline replay. */
	lagShiftSamples?: number
	/** Optional custom speaker resolver per voice (persisted into speakerOverride when different from voice). */
	resolveSpeakerOverride?: (voice: string | null) => string | undefined
	allocateId: () => string
}

const SILENT_TAIL_LOOKBACK_SAMPLES = Math.round(2.5 * TIMELINE_SAMPLE_RATE) // 2.5s
const MICRO_ISLAND_MAX_SAMPLES = Math.round(1.8 * TIMELINE_SAMPLE_RATE) // 1.8s
const TRANSITION_SNAP_MAX_PIECES = 6
const TRANSITION_SNAP_MAX_SAMPLES = Math.round(1.5 * TIMELINE_SAMPLE_RATE) // 1.5s
const ATD_NEAR_WINDOW_SAMPLES = Math.round(1.2 * TIMELINE_SAMPLE_RATE) // 1.2s

/**
 * Pure, unified continuous-track soft-cut planner.
 * Operates across sequential Take 0 MediaBlocks (respecting region breaks) to:
 *  1) attribute each piece using continuous acoustic.diar + silent-tail recovery (preserving genuine overlap/unknown),
 *  2) collapse mid-sentence micro-island diarization blips,
 *  3) snap speaker transitions to the highest-scoring sentence/pause/clause edge within ±1.5s,
 *  4) coalesce same-speaker continuations until semantic sentence end, long pause, or readability cap.
 */
export function planContinuousTrackCuts(input: PlanContinuousTrackCutsInput): CutPlan {
	const sortedBlocks = [...input.blocks].sort((a, b) => a.first - b.first || a.seq - b.seq)
	if (sortedBlocks.length === 0) {
		return { base: [0, 0], starts: [] }
	}

	const pieceBase = sortedBlocks[0]!.first
	const pieces: string[] = []
	const est: SampleSpan[] = []
	const regions: number[] = []
	const lagShift = Math.max(0, Math.round(input.lagShiftSamples ?? 0))

	for (const blk of sortedBlocks) {
		for (let i = 0; i < blk.pieces.length; i++) {
			pieces.push(blk.pieces[i] ?? '')
			const raw = blk.est[i] ?? blk.pcm
			const lo = Math.max(0, raw[0] - lagShift)
			const hi = Math.max(lo, raw[1] - lagShift)
			est.push([lo, hi])
			regions.push(blk.region)
		}
	}

	const n = pieces.length
	const base: SampleSpan = [pieceBase, pieceBase + n]
	if (n === 0) return { base, starts: [] }

	const isSingleSource = Boolean(input.isDedicatedSingleSourceMic)
	const normVoiced = input.voicedSpans ? normalizeSpans(input.voicedSpans) : null
	const atdEnds = input.atdTurnEndSamples ? [...input.atdTurnEndSamples].sort((a, b) => a - b) : []

	// Precompute track-wide clean sole-voice spans and simultaneous overlap spans ONCE (O(A log A))
	const trackMaxSample = Math.max(...sortedBlocks.map((b) => b.pcm[1]), ...est.map((e) => e[1]), 1)
	const fullSweep = isSingleSource
		? null
		: sweepAcousticWindow([0, trackMaxSample], input.diar, normVoiced)

	const voiceByPiece: Array<string | null> = new Array<string | null>(n).fill(null)
	const overlapByPiece: boolean[] = new Array<boolean>(n).fill(false)

	const hasAtdTurnEndNear = (sample: number): boolean => {
		if (atdEnds.length === 0) return false
		// Binary search for any ATD turn_end within ±1.2s of sample
		let lo = 0
		let hi = atdEnds.length - 1
		while (lo <= hi) {
			const mid = (lo + hi) >> 1
			const val = atdEnds[mid]!
			if (Math.abs(val - sample) <= ATD_NEAR_WINDOW_SAMPLES) return true
			if (val < sample) lo = mid + 1
			else hi = mid - 1
		}
		return false
	}

	if (!isSingleSource && input.diar && fullSweep) {
		const cleanSpans = fullSweep.cleanVoiceSpans
		// Also build fast lookup for simultaneous overlap spans
		const voiceByRun = new Map<string, string | null>()
		for (const [run, v] of input.diar.assignments) voiceByRun.set(run, v)
		const ovEvents: Array<{ pos: number; delta: 1 | -1; run: string }> = []
		for (const [aLo, aHi, run] of input.diar.activity) {
			if (aHi > aLo) {
				ovEvents.push({ pos: aLo, delta: 1, run })
				ovEvents.push({ pos: aHi, delta: -1, run })
			}
		}
		ovEvents.sort((a, b) => a.pos - b.pos || a.delta - b.delta)
		const simSpans: SampleSpan[] = []
		const actRuns = new Set<string>()
		let ei = 0
		while (ei < ovEvents.length) {
			const pos = ovEvents[ei]!.pos
			while (ei < ovEvents.length && ovEvents[ei]!.pos === pos) {
				const ev = ovEvents[ei]!
				if (ev.delta === 1) actRuns.add(ev.run)
				else actRuns.delete(ev.run)
				ei += 1
			}
			const nxt = ei < ovEvents.length ? ovEvents[ei]!.pos : pos
			if (nxt > pos && actRuns.size >= 2) {
				const prev = simSpans[simSpans.length - 1]
				if (prev && prev[1] === pos) simSpans[simSpans.length - 1] = [prev[0], nxt]
				else simSpans.push([pos, nxt])
			}
		}

		// Two-pointer scan per piece for clean voice voting, overlap check, and silent-tail recovery
		const normCovered = normalizeSpans(input.diar.covered)
		let covPtr = 0
		let cPtr = 0
		let oPtr = 0
		let vPtr = 0

		for (let i = 0; i < n; i++) {
			const [pLo, pHi] = est[i]!
			const spanHi = Math.max(pLo + 1, pHi)
			const pieceDur = spanHi - pLo

			while (covPtr < normCovered.length && normCovered[covPtr]![1] <= pLo) covPtr += 1
			let covDur = 0
			for (let k = covPtr; k < normCovered.length && normCovered[k]![0] < spanHi; k++) {
				const lo = Math.max(pLo, normCovered[k]![0])
				const hi = Math.min(spanHi, normCovered[k]![1])
				if (hi > lo) covDur += hi - lo
			}

			while (oPtr < simSpans.length && simSpans[oPtr]![1] <= pLo) oPtr += 1
			let ovDur = 0
			for (let k = oPtr; k < simSpans.length && simSpans[k]![0] < spanHi; k++) {
				const lo = Math.max(pLo, simSpans[k]![0])
				const hi = Math.min(spanHi, simSpans[k]![1])
				if (hi > lo) ovDur += hi - lo
			}
			overlapByPiece[i] = ovDur > 0

			while (cPtr < cleanSpans.length && cleanSpans[cPtr]!.hi <= pLo) cPtr += 1
			const votes = new Map<string, number>()
			let totalVote = 0
			for (let k = cPtr; k < cleanSpans.length && cleanSpans[k]!.lo < spanHi; k++) {
				const seg = cleanSpans[k]!
				const lo = Math.max(pLo, seg.lo)
				const hi = Math.min(spanHi, seg.hi)
				if (hi > lo) {
					votes.set(seg.voice, (votes.get(seg.voice) ?? 0) + (hi - lo))
					totalVote += hi - lo
				}
			}

			if (totalVote > 0 && covDur >= Math.max(1, Math.round(0.5 * pieceDur)) && ovDur < totalVote) {
				let bestV: string | null = null
				let bestDur = 0
				for (const [v, dur] of votes) {
					if (dur > bestDur) {
						bestDur = dur
						bestV = v
					}
				}
				if (bestV && bestDur / totalVote >= 0.6) {
					voiceByPiece[i] = bestV
				}
			} else if (totalVote === 0 && ovDur === 0 && normVoiced !== null) {
				// Check if piece lies in pure unvoiced silence -> recover from preceding voiced diar run within 2.5s
				while (vPtr < normVoiced.length && normVoiced[vPtr]![1] <= pLo) vPtr += 1
				let voicedDur = 0
				for (let k = vPtr; k < normVoiced.length && normVoiced[k]![0] < spanHi; k++) {
					const lo = Math.max(pLo, normVoiced[k]![0])
					const hi = Math.min(spanHi, normVoiced[k]![1])
					if (hi > lo) voicedDur += hi - lo
				}
				if (voicedDur === 0) {
					// Find last clean voice span ending within [pLo - 2.5s, pLo]
					for (let k = Math.min(cPtr, cleanSpans.length - 1); k >= 0; k--) {
						const seg = cleanSpans[k]!
						if (seg.lo > pLo) continue
						if (pLo - seg.hi <= SILENT_TAIL_LOOKBACK_SAMPLES) {
							voiceByPiece[i] = seg.voice
						}
						break
					}
				}
			}
		}

		// Stage 2a: Bridge tiny mid-sentence null gaps (including brief backchannel overlaps inside an active speaker's sentence
		// and tiny conversational handoff overlap slivers between speakers A -> B) while preserving standalone/sentence-bounded
		// overlap rows honestly as unknown ('远端').
		const MICRO_ISLAND_MAX_UNITS = 4.0
		const MICRO_ISLAND_MAX_RAW_PIECES = 10
		const HANDOFF_SLIVER_MAX_UNITS = 2.0
		const HANDOFF_SLIVER_MAX_SAMPLES = Math.round(0.65 * TIMELINE_SAMPLE_RATE)
		for (let i = 0; i < n;) {
			if (voiceByPiece[i] !== null) {
				i += 1
				continue
			}
			let j = i
			let spanUnits = 0
			while (j < n && voiceByPiece[j] === null && regions[j] === regions[i]) {
				spanUnits += pieceSemanticUnits(pieces[j] ?? '')
				j += 1
			}
			const leftV = i > 0 && regions[i - 1] === regions[i] ? voiceByPiece[i - 1] : null
			const rightV = j < n && regions[j] === regions[i] ? voiceByPiece[j] : null
			const leftSent = i === 0 || textEndsWithSentencePunct(pieces[i - 1] ?? '')
			const rightSent = j >= n || textEndsWithSentencePunct(pieces[j - 1] ?? '')
			const spanDur = est[j - 1]![1] - est[i]![0]
			const hasOv = overlapByPiece.slice(i, j).some(Boolean)
			const fitsMicroIsland =
				spanUnits <= MICRO_ISLAND_MAX_UNITS &&
				j - i <= MICRO_ISLAND_MAX_RAW_PIECES &&
				spanDur < MICRO_ISLAND_MAX_SAMPLES

			const briefOverlapBleed =
				!hasOv ||
				(spanUnits <= 2.0 && j - i <= 4 && spanDur < Math.round(0.8 * TIMELINE_SAMPLE_RATE))

			if (
				leftV &&
				rightV &&
				leftV === rightV &&
				fitsMicroIsland &&
				(!hasOv || !(leftSent && rightSent))
			) {
				for (let k = i; k < j; k++) voiceByPiece[k] = leftV
			} else if (leftV && !leftSent && rightSent && briefOverlapBleed && fitsMicroIsland) {
				// Unfinished left sentence completed by this brief segment right before next speaker
				for (let k = i; k < j; k++) voiceByPiece[k] = leftV
			} else if (
				rightV &&
				leftSent &&
				!rightSent &&
				briefOverlapBleed &&
				fitsMicroIsland &&
				est[j]![0] - est[j - 1]![1] <= SILENT_TAIL_LOOKBACK_SAMPLES
			) {
				// Leading mid-sentence onset immediately continuing into right speaker after prior sentence ended
				for (let k = i; k < j; k++) voiceByPiece[k] = rightV
			} else if (
				leftV &&
				rightV &&
				leftV !== rightV &&
				!(leftSent && rightSent) &&
				spanUnits <= HANDOFF_SLIVER_MAX_UNITS &&
				j - i <= 4 &&
				spanDur < HANDOFF_SLIVER_MAX_SAMPLES
			) {
				// Tiny conversational turn-taking overlap sliver (e.g. 1-4 CJK chars / <650ms between A and B):
				// attach to the side with weaker seam boundary so Stage 3 / Stage 4 never spawns a 1-char bare 远端 bubble.
				const leftGap = est[i]![0] - est[i - 1]![1]
				const rightGap = est[j]![0] - est[j - 1]![1]
				const leftBreakScore =
					(leftSent ? 3 : 0) +
					scoreCjkSoftBoundary(pieces, i) +
					(leftGap >= SHORT_PAUSE_SNAP_SAMPLES ? 2 : 0)
				const rightBreakScore =
					(rightSent ? 3 : 0) +
					scoreCjkSoftBoundary(pieces, j) +
					(rightGap >= SHORT_PAUSE_SNAP_SAMPLES ? 2 : 0)
				const chosenVoice =
					leftBreakScore > rightBreakScore
						? rightV
						: rightBreakScore > leftBreakScore
							? leftV
							: rightGap < leftGap
								? rightV
								: leftV
				for (let k = i; k < j; k++) voiceByPiece[k] = chosenVoice
			} else if (
				leftV &&
				!hasOv &&
				!leftSent &&
				spanUnits <= 2.5 &&
				j - i <= 5 &&
				est[j - 1]![1] - est[i - 1]![1] <= SILENT_TAIL_LOOKBACK_SAMPLES
			) {
				for (let k = i; k < j; k++) voiceByPiece[k] = leftV
			}
			i = j
		}

		// Stage 2b: Collapse isolated mid-sentence micro-islands (<=4 semantic units AND <1.8s, even if briefly mixed with overlap)
		// flanked on BOTH sides by the exact same verified speaker when not cleanly sentence-bounded on both sides.
		let collapsed = true
		while (collapsed) {
			collapsed = false
			for (let i = 1; i < n - 1; i++) {
				const leftV = voiceByPiece[i - 1]
				if (!leftV || regions[i] !== regions[i - 1] || voiceByPiece[i] === leftV) continue
				let j = i
				let islandUnits = 0
				while (
					j < n &&
					regions[j] === regions[i] &&
					voiceByPiece[j] !== leftV &&
					j - i < MICRO_ISLAND_MAX_RAW_PIECES
				) {
					islandUnits += pieceSemanticUnits(pieces[j] ?? '')
					j += 1
					if (islandUnits > MICRO_ISLAND_MAX_UNITS) break
				}
				if (
					j < n &&
					regions[j] === regions[i] &&
					voiceByPiece[j] === leftV &&
					islandUnits <= MICRO_ISLAND_MAX_UNITS
				) {
					const durSamples = est[j - 1]![1] - est[i]![0]
					const leftSent = textEndsWithSentencePunct(pieces[i - 1] ?? '')
					const rightSent = textEndsWithSentencePunct(pieces[j - 1] ?? '')
					// Never collapse an island that mixes multiple named speakers, spans an internal sentence boundary,
					// or contains a sentence-bounded overlap (allow single-speaker + brief overlap glitch only when strictly mid-phrase).
					const islandStates = new Set<string>()
					const namedVoices = new Set<string>()
					let hasInternalSentenceBoundary = false
					let hasSentenceBoundedOverlap = false
					for (let k = i; k < j; k++) {
						const v = voiceByPiece[k]
						if (v) namedVoices.add(v)
						const st = overlapByPiece[k] ? '__overlap__' : (v ?? '__null__')
						islandStates.add(st)
						if (k < j - 1 && textEndsWithSentencePunct(pieces[k] ?? '')) {
							hasInternalSentenceBoundary = true
						}
						if (
							overlapByPiece[k] &&
							textEndsWithSentencePunct(pieces[k - 1] ?? '') &&
							textEndsWithSentencePunct(pieces[k] ?? '')
						) {
							hasSentenceBoundedOverlap = true
						}
					}
					const allowedMidPhraseGlitch =
						namedVoices.size <= 1 && (islandStates.size === 1 || (!leftSent && !rightSent))
					if (
						islandUnits <= MICRO_ISLAND_MAX_UNITS &&
						j - i <= MICRO_ISLAND_MAX_RAW_PIECES &&
						durSamples < MICRO_ISLAND_MAX_SAMPLES &&
						!(leftSent && rightSent) &&
						allowedMidPhraseGlitch &&
						!hasInternalSentenceBoundary &&
						!hasSentenceBoundedOverlap
					) {
						for (let k = i; k < j; k++) voiceByPiece[k] = leftV
						collapsed = true
						break
					}
				}
			}
		}

		// Stage 3: Snap speaker transitions (A -> B) strictly within the two adjacent clean speaker runs
		// (never crossing unknown, overlap, or third-speaker pieces, and never erasing either run).
		let edge = 1
		let minEditable = 1
		while (edge < n) {
			const prevV = voiceByPiece[edge - 1]
			const nextV = voiceByPiece[edge]
			if (
				prevV !== null &&
				nextV !== null &&
				prevV !== nextV &&
				regions[edge] === regions[edge - 1] &&
				!overlapByPiece[edge - 1] &&
				!overlapByPiece[edge]
			) {
				let runLeftStart = edge - 1
				while (
					runLeftStart > 0 &&
					regions[runLeftStart - 1] === regions[edge] &&
					voiceByPiece[runLeftStart - 1] === prevV &&
					!overlapByPiece[runLeftStart - 1]
				) {
					runLeftStart -= 1
				}
				let runRightEnd = edge + 1
				while (
					runRightEnd < n &&
					regions[runRightEnd] === regions[edge] &&
					voiceByPiece[runRightEnd] === nextV &&
					!overlapByPiece[runRightEnd]
				) {
					runRightEnd += 1
				}

				const rawSample = est[edge]![0]
				let bestK = edge
				let bestScore = -Infinity
				const loK = Math.max(minEditable, edge - TRANSITION_SNAP_MAX_PIECES, runLeftStart + 1)
				const hiK = Math.min(n - 1, edge + TRANSITION_SNAP_MAX_PIECES, runRightEnd - 1)
				for (let k = loK; k <= hiK; k++) {
					if (regions[k] !== regions[edge]) continue
					if (Math.abs(est[k]![0] - rawSample) > TRANSITION_SNAP_MAX_SAMPLES) continue
					let score = -0.45 * Math.abs(k - edge)
					const prevPiece = pieces[k - 1] ?? ''
					const gap = Math.max(0, est[k]![0] - est[k - 1]![1])
					if (textEndsWithSentencePunct(prevPiece)) score += 3.0
					else if (pieceHasClauseOrSentencePunct(prevPiece)) score += 1.5
					if (gap >= PAUSE_SUPPORT_SAMPLES) score += 2.2
					else if (gap >= SHORT_PAUSE_SNAP_SAMPLES) score += 1.3
					if (hasAtdTurnEndNear(est[k - 1]![1])) score += 2.2
					const cjkScore = scoreCjkSoftBoundary(pieces, k)
					if (cjkScore >= 2) score += 1.4
					else if (cjkScore === 1) score += 0.5
					else if (
						gap === 0 &&
						!pieceHasClauseOrSentencePunct(prevPiece) &&
						isPureCjkPiece(prevPiece) &&
						isPureCjkPiece(pieces[k] ?? '')
					) {
						score -= 0.4
					}
					if (score > bestScore) {
						bestScore = score
						bestK = k
					}
				}
				if (bestK !== edge) {
					if (bestK > edge) {
						for (let k = edge; k < bestK; k++) voiceByPiece[k] = prevV
					} else {
						for (let k = bestK; k < edge; k++) voiceByPiece[k] = nextV
					}
					minEditable = bestK + 1
					edge = Math.max(edge + 1, bestK + 1)
					continue
				}
				minEditable = edge + 1
			}
			edge += 1
		}
	}

	// Stage 4: Unified multi-signal cut decision across continuous pieces
	const cutBoundaries: number[] = [0]
	let curStart = 0
	let curUnits = pieceSemanticUnits(pieces[0] ?? '')
	let curHasSentencePunct = textEndsWithSentencePunct(pieces[0] ?? '')

	for (let i = 1; i < n; i++) {
		const prevReg = regions[i - 1]!
		const curReg = regions[i]!
		const curVoice = voiceByPiece[curStart]
		const nextVoice = voiceByPiece[i]
		const prevPiece = pieces[i - 1] ?? ''
		const gapSamples = Math.max(0, est[i]![0] - est[i - 1]![1])
		const turnDurSamples = Math.max(0, est[i - 1]![1] - est[curStart]![0])
		const hasSent = textEndsWithSentencePunct(prevPiece)
		const hasClause = !hasSent && pieceHasClauseOrSentencePunct(prevPiece)
		const cjkScore = !hasSent && !hasClause ? scoreCjkSoftBoundary(pieces, i) : 0
		const atdNear = hasAtdTurnEndNear(est[i - 1]![1])

		const sentSoon =
			!hasSent &&
			[0, 1, 2].some(
				(off) =>
					i + off < n &&
					regions[i + off] === curReg &&
					voiceByPiece[i + off] === curVoice &&
					textEndsWithSentencePunct(pieces[i + off] ?? ''),
			)
		const unpunctContext = !curHasSentencePunct && !hasSent && !sentSoon

		let shouldCut = false
		if (curReg !== prevReg) {
			shouldCut = true
		} else if (nextVoice !== curVoice) {
			shouldCut = true
		} else if (
			hasSent &&
			(gapSamples >= SEMANTIC_SENTENCE_PAUSE_SAMPLES ||
				curUnits >= SEMANTIC_SENTENCE_UNITS ||
				turnDurSamples >= SEMANTIC_SENTENCE_DURATION_SAMPLES ||
				atdNear)
		) {
			shouldCut = true
		} else if (
			unpunctContext &&
			(curUnits >= SEMANTIC_SENTENCE_UNITS ||
				turnDurSamples >= SEMANTIC_SENTENCE_DURATION_SAMPLES) &&
			(gapSamples >= UNPUNCT_PAUSE_CLOSE_SAMPLES ||
				(atdNear && (gapSamples >= SHORT_PAUSE_SNAP_SAMPLES || cjkScore >= 1 || curUnits >= 24)))
		) {
			shouldCut = true
		} else if (gapSamples >= LONG_PAUSE_CLOSE_SAMPLES && curUnits >= 6 && !sentSoon) {
			shouldCut = true
		} else if (
			(curUnits >= SOFT_LENGTH_CAP_UNITS || turnDurSamples >= SOFT_LENGTH_CAP_SAMPLES) &&
			(hasSent ||
				hasClause ||
				gapSamples >= SHORT_PAUSE_SNAP_SAMPLES ||
				(unpunctContext && cjkScore >= 2)) &&
			!sentSoon
		) {
			shouldCut = true
		} else if (curUnits >= HARD_LENGTH_CAP_UNITS || turnDurSamples >= HARD_LENGTH_CAP_SAMPLES) {
			const atHardGraceLimit =
				curUnits >= HARD_LENGTH_CAP_UNITS + 6 ||
				turnDurSamples >= HARD_LENGTH_CAP_SAMPLES + 3 * TIMELINE_SAMPLE_RATE
			if (
				atHardGraceLimit ||
				hasSent ||
				hasClause ||
				gapSamples >= SHORT_PAUSE_SNAP_SAMPLES ||
				cjkScore >= 1
			) {
				shouldCut = true
			}
		}

		if (shouldCut) {
			cutBoundaries.push(i)
			curStart = i
			curUnits = pieceSemanticUnits(pieces[i] ?? '')
			curHasSentencePunct = textEndsWithSentencePunct(pieces[i] ?? '')
		} else {
			curUnits += pieceSemanticUnits(pieces[i] ?? '')
			if (textEndsWithSentencePunct(pieces[i] ?? '')) curHasSentencePunct = true
		}
	}
	cutBoundaries.push(n)

	// Stage 5: Emit CutStart[] with honest internal confidence, flags, overlap, and optional persisted speakerOverride
	const starts: CutStart[] = []
	for (let s = 0; s < cutBoundaries.length - 1; s++) {
		const loIdx = cutBoundaries[s]!
		const hiIdx = cutBoundaries[s + 1]!
		const segLo = est[loIdx]![0]
		const segHi = Math.max(segLo + 1, est[hiIdx - 1]![1])
		const segVoice = isSingleSource ? null : (voiceByPiece[loIdx] ?? null)
		const hasOverlap = !isSingleSource && overlapByPiece.slice(loIdx, hiIdx).some(Boolean)

		const rightWin: SampleSpan = [segLo, Math.min(segHi, segLo + CONFIDENCE_SIDE_SAMPLES)]
		const rightSweep = sweepAcousticWindow(rightWin, input.diar, normVoiced)
		let leftSweep: AcousticWindowSweep | null = null
		let hasPunct = true
		let hasPauseGap = false
		if (loIdx > 0 && regions[loIdx] === regions[loIdx - 1]) {
			const prevSegLo = est[cutBoundaries[s - 1]!]![0]
			const prevEnd = est[loIdx - 1]![1]
			leftSweep = sweepAcousticWindow(
				[Math.max(prevSegLo, prevEnd - CONFIDENCE_SIDE_SAMPLES), prevEnd],
				input.diar,
				normVoiced,
			)
			hasPunct = pieceHasClauseOrSentencePunct(pieces[loIdx - 1] ?? '')
			hasPauseGap = segLo - prevEnd >= PAUSE_SUPPORT_SAMPLES
		} else if (loIdx === 0 && input.prevTail) {
			const prevEnd = input.prevTail.span[1]
			leftSweep = sweepAcousticWindow(
				[Math.max(input.prevTail.span[0], prevEnd - CONFIDENCE_SIDE_SAMPLES), prevEnd],
				input.prevTail.diar,
				input.prevTail.voicedSpans,
			)
			hasPunct = pieceHasClauseOrSentencePunct(input.prevTail.lastPiece)
			hasPauseGap = segLo - prevEnd >= PAUSE_SUPPORT_SAMPLES
		}

		const { confidence, flags } = computeCutConfidence({
			left: leftSweep,
			right: rightSweep,
			aligned: false,
			hasPunct,
			hasPauseGap,
			isKnownSingleSource: isSingleSource,
			ambiguous: false,
			mixed: false,
		})

		const resolvedOverride = input.resolveSpeakerOverride?.(segVoice)
		const defaultRendered = segVoice?.trim() || (sortedBlocks[0]!.track === 'mic' ? '我' : '远端')
		starts.push({
			id: input.allocateId(),
			at: pieceBase + loIdx,
			voice: segVoice,
			...(resolvedOverride && resolvedOverride !== defaultRendered
				? { speakerOverride: resolvedOverride }
				: {}),
			confidence,
			flags,
			...(hasOverlap ? { overlap: true } : {}),
		})
	}

	return { base, starts }
}

/**
 * Resolve stacked cut plans for a single track: cut.user > cut.ai > cut.auto.
 * Higher-priority local partitions over [a, b) mask all lower starts inside [a, b).
 * Partially intersecting AI plans are discarded whole before filling gaps with auto.
 */
function resolveTrackStarts(
	pieceBase: number,
	pieceEnd: number,
	autoPlans: readonly CutPlan[],
	aiPlans: readonly CutPlan[],
	userPlans: readonly CutPlan[],
): Array<{ start: CutStart; after: number; lane: 'cut.auto' | 'cut.ai' | 'cut.user' }> {
	if (pieceEnd <= pieceBase) return []

	const validUser = userPlans
		.filter(
			(p) =>
				p.base[0] >= pieceBase &&
				p.base[1] <= pieceEnd &&
				p.base[1] > p.base[0] &&
				p.starts.length > 0,
		)
		.sort((a, b) => a.base[0] - b.base[0])

	// Discard any AI plan that partially or wholly intersects a user plan via O(N+M) sweep
	const userMask = normalizeSpans(validUser.map((u) => u.base))
	const sortedAiCandidates = aiPlans
		.filter(
			(p) =>
				p.base[0] >= pieceBase &&
				p.base[1] <= pieceEnd &&
				p.base[1] > p.base[0] &&
				p.starts.length > 0,
		)
		.sort((a, b) => a.base[0] - b.base[0])
	const validAi: CutPlan[] = []
	let userCursor = 0
	for (const p of sortedAiCandidates) {
		while (userCursor < userMask.length && userMask[userCursor]![1] <= p.base[0]) {
			userCursor += 1
		}
		if (userCursor < userMask.length && userMask[userCursor]![0] < p.base[1]) {
			continue
		}
		validAi.push(p)
	}

	const higherMask = normalizeSpans([...userMask, ...validAi.map((p) => p.base)])

	const collected: Array<{ start: CutStart; lane: 'cut.auto' | 'cut.ai' | 'cut.user' }> = []
	for (const plan of validUser) {
		for (const st of plan.starts) {
			if (st.at >= plan.base[0] && st.at < plan.base[1]) {
				collected.push({ start: st, lane: 'cut.user' })
			}
		}
	}
	for (const plan of validAi) {
		for (const st of plan.starts) {
			if (st.at >= plan.base[0] && st.at < plan.base[1]) {
				collected.push({ start: st, lane: 'cut.ai' })
			}
		}
	}
	const autoStarts: CutStart[] = []
	for (const plan of autoPlans) {
		for (const st of plan.starts) {
			if (st.at >= pieceBase && st.at < pieceEnd) {
				autoStarts.push(st)
			}
		}
	}
	autoStarts.sort((a, b) => a.at - b.at)
	let maskCursor = 0
	for (const st of autoStarts) {
		while (maskCursor < higherMask.length && higherMask[maskCursor]![1] <= st.at) {
			maskCursor += 1
		}
		if (maskCursor < higherMask.length && higherMask[maskCursor]![0] <= st.at) {
			continue
		}
		collected.push({ start: st, lane: 'cut.auto' })
	}

	collected.sort((a, b) => a.start.at - b.start.at)
	// Deduplicate identical `at` positions keeping higher priority (already sorted or first wins via lane rank)
	const laneRank = { 'cut.user': 3, 'cut.ai': 2, 'cut.auto': 1 } as const
	const deduped: Array<{ start: CutStart; lane: 'cut.auto' | 'cut.ai' | 'cut.user' }> = []
	for (const entry of collected) {
		const prev = deduped[deduped.length - 1]
		if (prev && prev.start.at === entry.start.at) {
			if (laneRank[entry.lane] > laneRank[prev.lane]) {
				deduped[deduped.length - 1] = entry
			}
			continue
		}
		deduped.push(entry)
	}

	return deduped.map((entry, idx) => ({
		start: entry.start,
		after: deduped[idx + 1]?.start.at ?? pieceEnd,
		lane: entry.lane,
	}))
}

function defaultResolveSpeaker(input: {
	track: AudioTrack
	voice: string | null
	personId?: string
	speakerOverride?: string
}): string {
	if (input.speakerOverride?.trim()) return input.speakerOverride.trim()
	if (input.voice?.trim()) return input.voice.trim()
	return input.track === 'mic' ? '我' : '远端'
}

/**
 * Pure multi-track NLE compositor with internal diagnostics (used by review engine & benchmarks).
 * User-facing callers should use `composeTimeline()` which strips internal diagnostics cleanly.
 */
export function composeTimelineWithDiagnostics(
	blocks: readonly MediaBlock[],
	clips: readonly TimelineClip[],
	options?: ComposeTimelineOptions,
): ComposedTurnDiagnostic[] {
	const resolveSpeaker = options?.resolveSpeaker ?? defaultResolveSpeaker
	const enrichments = options?.enrichments

	const byTrack: Record<AudioTrack, MediaBlock[]> = { mic: [], remote: [] }
	for (const blk of blocks) {
		byTrack[blk.track].push(blk)
	}

	const allRows: Array<ComposedTurnDiagnostic & { sortSubIdx: number }> = []

	for (const track of ['mic', 'remote'] as const) {
		const trackBlocks = byTrack[track].sort((a, b) => a.first - b.first || a.seq - b.seq)
		if (trackBlocks.length === 0) continue

		// Flatten Take 0 pieces & initial estimated times relative to trackBlocks[0].first
		const pieceBase = trackBlocks[0]!.first
		const pieces: string[] = []
		const timing: SampleSpan[] = []
		const blockByPiece: Array<{ first: number; seq: number }> = []

		for (const blk of trackBlocks) {
			blockByPiece.push({ first: blk.first, seq: blk.seq })
			for (let i = 0; i < blk.pieces.length; i++) {
				pieces.push(blk.pieces[i] ?? '')
				timing.push(blk.est[i] ?? blk.pcm)
			}
		}
		const totalPieces = pieces.length
		if (totalPieces === 0) continue
		const pieceEnd = pieceBase + totalPieces

		const trackClips = clips.filter((c) => c.track === track)

		// 1. Timing overlay (timing.align overrides est on its base range)
		for (const clip of trackClips) {
			if (clip.kind !== 'timing.align') continue
			const [lo, hi] = clip.value.base
			if (lo < pieceBase || hi > pieceEnd || clip.value.times.length !== hi - lo) continue
			for (let i = 0; i < clip.value.times.length; i++) {
				timing[lo - pieceBase + i] = clip.value.times[i]!
			}
		}

		// 2. Cut plans by lane
		const autoPlans: CutPlan[] = []
		const aiPlans: CutPlan[] = []
		const userPlans: CutPlan[] = []
		const externalTakes: AlternateTakeClip[] = []
		const asrTakes: AlternateTakeClip[] = []
		const textFixes: TextFixClip[] = []

		for (const clip of trackClips) {
			switch (clip.kind) {
				case 'cut.auto':
					autoPlans.push(clip.value)
					break
				case 'cut.ai':
					aiPlans.push(clip.value)
					break
				case 'cut.user':
					userPlans.push(clip.value)
					break
				case 'take.external':
					externalTakes.push(clip.value)
					break
				case 'take.asr':
					asrTakes.push(clip.value)
					break
				case 'text.user':
					textFixes.push(clip.value)
					break
				default:
					break
			}
		}

		textFixes.sort((a, b) => a.base[0] - b.base[0])

		const blockSeqForPiece = (pieceIdx: number): number => {
			let lo = 0
			let hi = blockByPiece.length - 1
			let ans = blockByPiece[0]!.seq
			while (lo <= hi) {
				const mid = (lo + hi) >> 1
				if (blockByPiece[mid]!.first <= pieceIdx) {
					ans = blockByPiece[mid]!.seq
					lo = mid + 1
				} else {
					hi = mid - 1
				}
			}
			return ans
		}

		// Check if a full-track external take overrides the entire track [pieceBase, pieceEnd)
		const activeExternalTakes = externalTakes
			.filter((t) => t.base[0] >= pieceBase && t.base[1] <= pieceEnd && t.base[1] > t.base[0])
			.sort((a, b) => a.base[0] - b.base[0])

		const extMask = normalizeSpans(activeExternalTakes.map((e) => e.base))
		const sortedAsrCandidates = asrTakes
			.filter((t) => t.base[0] >= pieceBase && t.base[1] <= pieceEnd && t.base[1] > t.base[0])
			.sort((a, b) => a.base[0] - b.base[0])
		const activeAsrTakes: AlternateTakeClip[] = []
		let extMaskIdx = 0
		for (const t of sortedAsrCandidates) {
			while (extMaskIdx < extMask.length && extMask[extMaskIdx]![1] <= t.base[0]) {
				extMaskIdx += 1
			}
			if (extMaskIdx < extMask.length && extMask[extMaskIdx]![0] < t.base[1]) {
				continue
			}
			activeAsrTakes.push(t)
		}

		const resolvedStarts = resolveTrackStarts(pieceBase, pieceEnd, autoPlans, aiPlans, userPlans)

		// Emit multi-turn external takes whose base spans multiple rows or replaces a whole track
		const consumedByMultiTurnTake = new Set<number>()
		const emitTakeTurns = (take: AlternateTakeClip, sourceLane: 'take.external' | 'take.asr') => {
			if (take.deleted) return
			if (!take.turns || take.turns.length === 0) return
			const bSeq = blockSeqForPiece(take.base[0])
			take.turns.forEach((tt, subIdx) => {
				const slicePieces = take.pieces.slice(tt.first, tt.after)
				const text = slicePieces.join('').trim()
				if (!text) return
				const loS = take.times[tt.first]?.[0] ?? take.pcm[0]
				const hiS = take.times[tt.after - 1]?.[1] ?? take.pcm[1]
				const startMs = tt.startMs ?? samplesToStartMs(loS)
				const endMs = Math.max(startMs, tt.endMs ?? samplesToEndMs(hiS))
				const enrichment = enrichments?.get(tt.id)
				const turn: TranscriptTurn = {
					id: tt.id,
					at: formatTurnClock(startMs),
					track,
					speaker: tt.speaker,
					text,
					startMs,
					endMs,
					final: true,
					...(tt.refined ? { refined: true } : {}),
					...(tt.overlap ? { overlap: true } : {}),
					...(enrichment?.translation ? { translation: enrichment.translation } : {}),
					...(enrichment?.paralinguistics ? { paralinguistics: enrichment.paralinguistics } : {}),
				}
				allRows.push({
					turn,
					track,
					blockSeq: tt.pubSeq ?? bSeq,
					firstPiece: take.base[0],
					afterPiece: take.base[1],
					samples: [loS, hiS],
					voice: tt.voice ?? null,
					...(tt.personId ? { personId: tt.personId } : {}),
					confidence: 1,
					flags: [],
					sourceLane,
					sortSubIdx: subIdx,
				})
			})
		}

		const multiOrDeletedExtSpans: SampleSpan[] = []
		for (const take of activeExternalTakes) {
			if (take.deleted || (take.turns && take.turns.length > 0)) {
				emitTakeTurns(take, 'take.external')
				multiOrDeletedExtSpans.push(take.base)
			}
		}
		if (multiOrDeletedExtSpans.length > 0) {
			const normMulti = normalizeSpans(multiOrDeletedExtSpans)
			let mIdx = 0
			for (let idx = 0; idx < resolvedStarts.length; idx++) {
				const row = resolvedStarts[idx]!
				while (mIdx < normMulti.length && normMulti[mIdx]![1] <= row.start.at) {
					mIdx += 1
				}
				const span = normMulti[mIdx]
				if (span && span[0] <= row.start.at && span[1] >= row.after) {
					consumedByMultiTurnTake.add(idx)
				}
			}
		}

		let extCursor = 0
		let asrCursor = 0
		let fixCursor = 0
		const singleExtTakes = activeExternalTakes.filter(
			(t) => !t.deleted && (!t.turns || t.turns.length === 0),
		)
		const singleAsrTakes = activeAsrTakes.filter((t) => !t.deleted)

		for (let idx = 0; idx < resolvedStarts.length; idx++) {
			if (consumedByMultiTurnTake.has(idx)) continue
			const { start, after, lane } = resolvedStarts[idx]!

			while (extCursor < singleExtTakes.length && singleExtTakes[extCursor]!.base[1] <= start.at) {
				extCursor += 1
			}
			const candExt = singleExtTakes[extCursor]
			const matchingExt =
				candExt && candExt.base[0] === start.at && candExt.base[1] === after ? candExt : undefined

			while (asrCursor < singleAsrTakes.length && singleAsrTakes[asrCursor]!.base[1] <= start.at) {
				asrCursor += 1
			}
			const candAsr = singleAsrTakes[asrCursor]
			const matchingAsr =
				!matchingExt && candAsr && candAsr.base[0] === start.at && candAsr.base[1] === after
					? candAsr
					: undefined

			const singleTake = matchingExt ?? matchingAsr
			const sourceLane = matchingExt ? 'take.external' : matchingAsr ? 'take.asr' : lane

			let rawDisplayText: string
			let loSample: number
			let hiSample: number
			let hasTextFix = Boolean(start.refined)

			if (singleTake) {
				rawDisplayText = singleTake.pieces.join('')
				loSample = singleTake.times[0]?.[0] ?? singleTake.pcm[0]
				hiSample = singleTake.times[singleTake.times.length - 1]?.[1] ?? singleTake.pcm[1]
				hasTextFix = true
			} else {
				while (fixCursor < textFixes.length && textFixes[fixCursor]!.base[1] <= start.at) {
					fixCursor += 1
				}
				const rowFixes: TextFixClip[] = []
				for (let fi = fixCursor; fi < textFixes.length; fi++) {
					const f = textFixes[fi]!
					if (f.base[0] >= after) break
					if (f.base[0] >= start.at && f.base[1] <= after && f.base[1] > f.base[0]) {
						rowFixes.push(f)
					}
				}
				if (rowFixes.length === 0) {
					rawDisplayText = pieces.slice(start.at - pieceBase, after - pieceBase).join('')
				} else {
					const parts: string[] = []
					let cursor = start.at
					for (const fix of rowFixes) {
						if (fix.base[0] < cursor) continue
						parts.push(
							pieces.slice(cursor - pieceBase, fix.base[0] - pieceBase).join(''),
							fix.display,
						)
						cursor = fix.base[1]
						hasTextFix = true
					}
					parts.push(pieces.slice(cursor - pieceBase, after - pieceBase).join(''))
					rawDisplayText = parts.join('')
				}
				loSample = timing[start.at - pieceBase]?.[0] ?? 0
				hiSample = timing[after - 1 - pieceBase]?.[1] ?? loSample
			}

			const trimmedText = rawDisplayText.trim()
			if (!trimmedText) continue

			const startMs = samplesToStartMs(loSample)
			const endMs = Math.max(startMs, samplesToEndMs(hiSample))
			const speaker = resolveSpeaker({
				track,
				voice: start.voice,
				personId: start.personId,
				speakerOverride: start.speakerOverride,
			})
			const enrichment = enrichments?.get(start.id)
			const hasOverlap = Boolean(start.overlap || start.flags.includes('overlap'))

			const turn: TranscriptTurn = {
				id: start.id,
				at: formatTurnClock(startMs),
				track,
				speaker,
				text: trimmedText,
				startMs,
				endMs,
				final: true,
				...(hasTextFix ? { refined: true } : {}),
				...(hasOverlap ? { overlap: true } : {}),
				...(enrichment?.translation ? { translation: enrichment.translation } : {}),
				...(enrichment?.paralinguistics ? { paralinguistics: enrichment.paralinguistics } : {}),
			}

			allRows.push({
				turn,
				track,
				blockSeq: blockSeqForPiece(start.at),
				firstPiece: start.at,
				afterPiece: after,
				samples: [loSample, hiSample],
				voice: start.voice,
				...(start.personId ? { personId: start.personId } : {}),
				confidence: start.confidence,
				flags: start.flags,
				sourceLane,
				sortSubIdx: 0,
			})
		}
	}

	// Deterministic dual-track merge by immutable publication block seq, then piece index, then take sub-index
	allRows.sort(
		(a, b) =>
			a.blockSeq - b.blockSeq ||
			a.firstPiece - b.firstPiece ||
			a.sortSubIdx - b.sortSubIdx ||
			a.turn.id.localeCompare(b.turn.id),
	)

	return allRows.map(({ sortSubIdx: _drop, ...diag }) => diag)
}

/**
 * Pure user-facing NLE compositor: produces clean TranscriptTurn[] with ZERO internal engine metadata.
 */
export function composeTimeline(
	blocks: readonly MediaBlock[],
	clips: readonly TimelineClip[],
	options?: ComposeTimelineOptions,
): TranscriptTurn[] {
	return composeTimelineWithDiagnostics(blocks, clips, options).map((d) => d.turn)
}

/**
 * Synthesize sealed Take 0 MediaBlocks + cut.auto clips from historical TranscriptTurn[]
 * for one-shot v12 SQLite migration and v2->v3 bundle ingress normalization.
 * Guarantees roundtrip equivalence: composeTimeline(blocks, clips) reproduces the original turns.
 */
export function synthesizeTimelineFromLegacyTurns(
	turns: readonly TranscriptTurn[],
	assets?: Partial<Record<AudioTrack, TimelineAsset>>,
): { blocks: MediaBlock[]; clips: TimelineClip[] } {
	const blocks: MediaBlock[] = []
	const clips: TimelineClip[] = []
	const nextPieceByTrack: Record<AudioTrack, number> = { mic: 0, remote: 0 }
	const maxSampleByTrack: Record<AudioTrack, number> = { mic: 0, remote: 0 }
	let seq = 0

	for (const turn of turns) {
		if (!turn.text.trim()) continue
		seq += 1
		const track = turn.track
		const pieces = tokenizeLosslessPieces(turn.text)
		if (pieces.length === 0) continue

		const first = nextPieceByTrack[track]
		nextPieceByTrack[track] += pieces.length

		const loSample = msToSamples(Math.max(0, turn.startMs))
		const hiSample = Math.max(loSample, msToSamples(Math.max(turn.startMs, turn.endMs)))
		maxSampleByTrack[track] = Math.max(maxSampleByTrack[track], hiSample)

		const est = estimatePieceSpans(pieces, [], [loSample, Math.max(loSample, hiSample)])
		// Preserve exact end sample so roundtrip samplesToStartMs / samplesToEndMs match original ms
		if (est.length > 0) {
			est[0] = [loSample, Math.max(loSample, est[0]![1])]
			est[est.length - 1] = [
				Math.min(est[est.length - 1]![0], hiSample),
				Math.max(est[est.length - 1]![0], hiSample),
			]
		}

		const block: MediaBlock = {
			track,
			seq,
			region: 0,
			first,
			pcm: [loSample, hiSample],
			pieces,
			est,
		}
		blocks.push(block)

		const durMs = Math.max(0, turn.endMs - turn.startMs)
		const suspiciousStub = durMs <= 200
		const flags: CutFlag[] = []
		if (turn.overlap) flags.push('overlap')
		if (suspiciousStub) flags.push('ambiguous')

		const plan: CutPlan = {
			base: [first, first + pieces.length],
			starts: [
				{
					id: turn.id,
					at: first,
					voice: null,
					speakerOverride: turn.speaker,
					confidence: suspiciousStub ? 0.5 : 1,
					flags,
					...(turn.overlap ? { overlap: true } : {}),
					...(turn.refined ? { refined: true } : {}),
				},
			],
		}
		clips.push({
			track,
			kind: 'cut.auto',
			key: `b-${seq}`,
			basis: computeClipBasis({ seq, first, len: pieces.length }),
			value: plan,
		})
	}

	for (const track of ['mic', 'remote'] as const) {
		const explicit = assets?.[track]
		if (explicit) {
			clips.push({
				track,
				kind: 'asset',
				key: 'primary',
				basis: computeClipBasis(explicit),
				value: explicit,
			})
		} else if (nextPieceByTrack[track] > 0) {
			const asset: TimelineAsset = {
				samples: maxSampleByTrack[track],
				sampleRate: TIMELINE_SAMPLE_RATE,
				pcmSha256: null,
			}
			clips.push({
				track,
				kind: 'asset',
				key: 'primary',
				basis: computeClipBasis(asset),
				value: asset,
			})
		}
	}

	return { blocks, clips }
}
