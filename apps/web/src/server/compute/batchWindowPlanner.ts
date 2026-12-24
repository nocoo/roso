import type { AudioTrack, RecordingMode } from '../../shared/types.ts'
import type { BatchPhraseWindow, BatchTimingMode, BatchWordTiming } from '../providers.ts'
import {
	type CutFlag,
	type CutPlan,
	type CutStart,
	type DiarSnapshot,
	estimatePieceSpans,
	type MediaBlock,
	msToSamples,
	pieceHasClauseOrSentencePunct,
	type SampleSpan,
	sweepAcousticWindow,
	TIMELINE_SAMPLE_RATE,
	textEndsWithSentencePunct,
	tokenizeLosslessPieces,
} from '../timeline.ts'

export const WATERMARK_MIN_ADVANCE_SAMPLES = 4 * TIMELINE_SAMPLE_RATE // 4s
export const WATERMARK_FORCE_WORD_MIN_ADVANCE_SAMPLES = 12 * TIMELINE_SAMPLE_RATE // 12s
export const WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES = 8 * TIMELINE_SAMPLE_RATE // 8s
export const WATERMARK_SEAM_TIME_TOLERANCE_SAMPLES = Math.round(0.55 * TIMELINE_SAMPLE_RATE) // 550ms
export const SAME_SPEAKER_SENTENCE_SPLIT_SAMPLES = 10 * TIMELINE_SAMPLE_RATE // 10s (2-3 sentences)
export const SAME_SPEAKER_PAUSE_SPLIT_SAMPLES = Math.round(1.0 * TIMELINE_SAMPLE_RATE) // 1.0s
export const SHORT_PHRASE_COALESCE_MAX_GAP_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE) // 500ms
export const SHORT_PHRASE_COALESCE_MAX_DUR_SAMPLES = 1 * TIMELINE_SAMPLE_RATE // 1.0s
export const VOICED_TAIL_GUARD_MIN_SAMPLES = Math.round(0.4 * TIMELINE_SAMPLE_RATE) // 400ms
export const CALIBRATION_BOUNDARY_NUDGE_SAMPLES = Math.round(2.5 * TIMELINE_SAMPLE_RATE) // 2.5s
export const ROOM_MIC_UNKNOWN_SPEAKER = '未识别'

const ONLY_PUNCT_RE = /^[\s,，、.。?？!！;；:：…·—\-~～'"”’」』》】）)\]％%]+$/
const LEADING_CLOSING_PUNCT_RE = /^([。！？.!?，,、;；:：…]+)(.+)$/
const OPEN_PUNCT_RE = /^[([（【《「『“‘"']+$/
const NORM_STRIP_RE = /[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g

export interface SeamTokenEvidence {
	track: AudioTrack
	speakerHint: number | null
	normText: string
	loSample: number
	hiSample: number
	piece: string
	forcedCut?: boolean
}

export interface NormalizedPieceWord {
	piece: string
	normText: string
	loSample: number
	hiSample: number
	phraseIdx: number
	maiSpeaker: number | null
	endsSentence: boolean
	endsClause: boolean
}

export interface NormalizedPhrase {
	phraseIdx: number
	maiSpeaker: number | null
	locale?: string
	loSample: number
	hiSample: number
	timingMode: BatchTimingMode
	words: NormalizedPieceWord[]
	leadingOrphanPunct?: string
}

export interface PlannedBlockCommit {
	/** Relative MediaBlock template (seq & first allocated atomically by TimelinePublisher). */
	track: AudioTrack
	region: number
	pcm: SampleSpan
	pieces: string[]
	est: SampleSpan[]
	/** Relative cut starts (at = 0-based index into pieces; rebased to block.first at publish). */
	relativeStarts: Array<{
		at: number
		voice: string | null
		speakerOverride?: string
		confidence: number
		flags: CutFlag[]
		overlap?: boolean
	}>
	overlap: boolean
	forcedCut: boolean
}

export interface BatchWindowPlanResult {
	outcome: 'committed' | 'hold' | 'silence' | 'unresolved'
	nextWatermark: number
	forcedCut: boolean
	blocks: PlannedBlockCommit[]
	committedSuffix: SeamTokenEvidence[]
	heldHead: SeamTokenEvidence[]
	committedDisplayText: string
	reason?: string
}

export interface FallbackStreamChunk {
	text: string
	receiptSample: number
	streamEpoch: number
}

function normalizeForSeam(text: string): string {
	return text.toLowerCase().replace(NORM_STRIP_RE, '')
}

function clampSpan(lo: number, hi: number, minSample: number, maxSample: number): SampleSpan {
	const clampedLo = Math.max(minSample, Math.min(maxSample, Math.round(lo)))
	const clampedHi = Math.max(clampedLo + 1, Math.min(maxSample, Math.round(hi)))
	if (clampedLo >= maxSample) {
		return [Math.max(minSample, maxSample - 1), maxSample]
	}
	return [clampedLo, clampedHi]
}

function attachPunctuationToWords(words: readonly BatchWordTiming[]): {
	words: BatchWordTiming[]
	leadingOrphanPunct: string
} {
	const expanded: BatchWordTiming[] = []
	for (const raw of words) {
		const text = raw.text
		if (!text) continue
		const leadingMatch = !ONLY_PUNCT_RE.test(text) ? LEADING_CLOSING_PUNCT_RE.exec(text) : null
		if (leadingMatch?.[1] && leadingMatch[2]) {
			expanded.push({ text: leadingMatch[1], offsetMs: raw.offsetMs, durationMs: 0 })
			expanded.push({ text: leadingMatch[2], offsetMs: raw.offsetMs, durationMs: raw.durationMs })
		} else {
			expanded.push({ ...raw })
		}
	}

	const merged: BatchWordTiming[] = []
	let leadingOrphanPunct = ''
	for (const raw of expanded) {
		const text = raw.text
		if (!text) continue
		if (ONLY_PUNCT_RE.test(text)) {
			if (merged.length > 0) {
				const prev = merged[merged.length - 1]!
				const prevEnd = prev.offsetMs + prev.durationMs
				const rawEnd = raw.offsetMs + raw.durationMs
				merged[merged.length - 1] = {
					text: prev.text + text,
					offsetMs: prev.offsetMs,
					durationMs: Math.max(prev.durationMs, rawEnd - prev.offsetMs, prevEnd - prev.offsetMs),
				}
			} else if (!OPEN_PUNCT_RE.test(text)) {
				leadingOrphanPunct += text
			} else {
				merged.push({ ...raw })
			}
			continue
		}
		merged.push({ ...raw })
	}
	// Attach leading open punctuation to the following lexical host
	const out: BatchWordTiming[] = []
	let pendingOpen: BatchWordTiming | null = null
	for (const w of merged) {
		if (OPEN_PUNCT_RE.test(w.text)) {
			if (pendingOpen) {
				pendingOpen = {
					text: pendingOpen.text + w.text,
					offsetMs: pendingOpen.offsetMs,
					durationMs: Math.max(0, w.offsetMs + w.durationMs - pendingOpen.offsetMs),
				}
			} else {
				pendingOpen = { ...w }
			}
			continue
		}
		if (pendingOpen) {
			const endMs = Math.max(
				pendingOpen.offsetMs + pendingOpen.durationMs,
				w.offsetMs + w.durationMs,
			)
			out.push({
				text: pendingOpen.text + w.text,
				offsetMs: Math.min(pendingOpen.offsetMs, w.offsetMs),
				durationMs: Math.max(0, endMs - Math.min(pendingOpen.offsetMs, w.offsetMs)),
			})
			pendingOpen = null
		} else {
			out.push(w)
		}
	}
	if (pendingOpen && out.length > 0) {
		const last = out[out.length - 1]!
		last.text += pendingOpen.text
	}
	return { words: out, leadingOrphanPunct }
}

function reconstructLosslessPieceSpacing(mergedWords: readonly BatchWordTiming[]): string[] {
	const pieces: string[] = []
	for (let i = 0; i < mergedWords.length; i++) {
		const cur = mergedWords[i]!.text
		const next = i + 1 < mergedWords.length ? mergedWords[i + 1]!.text : null
		if (!next) {
			pieces.push(cur)
			continue
		}
		const prevChar = cur[cur.length - 1] ?? ''
		const nextChar = next[0] ?? ''
		const needsSpace =
			!/\s$/.test(cur) &&
			!/^\s/.test(next) &&
			!ONLY_PUNCT_RE.test(next) &&
			((/[A-Za-z0-9.,!?;:%)\]"']/.test(prevChar) && /[A-Za-z0-9($["']/.test(nextChar)) ||
				(/[A-Za-z0-9]/.test(prevChar) && /[\u3400-\u9fff]/.test(nextChar)) ||
				(/[\u3400-\u9fff]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar)))
		pieces.push(needsSpace ? `${cur} ` : cur)
	}
	return pieces
}

/**
 * Normalize a single Batch phrase into lossless display pieces and bounded sample spans.
 * Falls back cleanly to phrase-level display text + estimated spans if word timings are
 * missing, malformed, or diverge materially from phrase.text.
 */
export function normalizePhraseToLosslessWords(
	phrase: BatchPhraseWindow,
	phraseIdx: number,
	sendLo: number,
	probeEnd: number,
	timingMode: BatchTimingMode,
): NormalizedPhrase | null {
	const cleanText = phrase.text.trim()
	if (!cleanText || probeEnd <= sendLo) return null

	const phraseLo = sendLo + msToSamples(Math.max(0, phrase.offsetMs))
	const phraseHi =
		phrase.durationMs > 0
			? phraseLo + msToSamples(phrase.durationMs)
			: Math.min(probeEnd, phraseLo + TIMELINE_SAMPLE_RATE)
	const [clampedPhraseLo, clampedPhraseHi] = clampSpan(phraseLo, phraseHi, sendLo, probeEnd)
	const maiSpeaker = typeof phrase.speaker === 'number' ? phrase.speaker : null

	if (timingMode === 'exact_word' && Array.isArray(phrase.words) && phrase.words.length > 0) {
		const { words: merged, leadingOrphanPunct } = attachPunctuationToWords(phrase.words)
		const pieces = reconstructLosslessPieceSpacing(merged)
		const joinedNorm = normalizeForSeam(pieces.join(''))
		const phraseNorm = normalizeForSeam(cleanText)
		// Validate exact normalized character fidelity before trusting word array
		const textConsistent =
			merged.length > 0 && (phraseNorm.length === 0 || joinedNorm === phraseNorm)
		if (textConsistent) {
			const words: NormalizedPieceWord[] = []
			for (let i = 0; i < merged.length; i++) {
				const w = merged[i]!
				const piece = pieces[i]!
				const rawLo = sendLo + msToSamples(Math.max(0, w.offsetMs))
				const rawHi = rawLo + msToSamples(Math.max(20, w.durationMs))
				const [loSample, hiSample] = clampSpan(rawLo, rawHi, sendLo, probeEnd)
				words.push({
					piece,
					normText: normalizeForSeam(piece),
					loSample,
					hiSample,
					phraseIdx,
					maiSpeaker,
					endsSentence: textEndsWithSentencePunct(piece),
					endsClause: pieceHasClauseOrSentencePunct(piece),
				})
			}
			if (words.length > 0) {
				let minLo = words[0]!.loSample
				let maxHi = words[0]!.hiSample
				for (const w of words) {
					if (w.loSample < minLo) minLo = w.loSample
					if (w.hiSample > maxHi) maxHi = w.hiSample
				}
				return {
					phraseIdx,
					maiSpeaker,
					locale: phrase.locale,
					loSample: minLo,
					hiSample: maxHi,
					timingMode: 'exact_word',
					words,
					...(leadingOrphanPunct ? { leadingOrphanPunct } : {}),
				}
			}
		}
	}

	// Phrase-level lossless fallback (also detach leading closing punctuation cleanly)
	let fallbackText = cleanText
	let fallbackLeadingPunct = ''
	const fbLeading = LEADING_CLOSING_PUNCT_RE.exec(fallbackText)
	if (fbLeading?.[1] && fbLeading[2]) {
		fallbackLeadingPunct = fbLeading[1]
		fallbackText = fbLeading[2].trim()
	}
	const fallbackPieces = tokenizeLosslessPieces(fallbackText)
	if (fallbackPieces.length === 0) return null
	const estSpans = estimatePieceSpans(fallbackPieces, [], [clampedPhraseLo, clampedPhraseHi])
	const words: NormalizedPieceWord[] = fallbackPieces.map((piece, idx) => {
		const rawSpan = estSpans[idx] ?? [clampedPhraseLo, clampedPhraseHi]
		const [loSample, hiSample] = clampSpan(rawSpan[0], rawSpan[1], sendLo, probeEnd)
		return {
			piece,
			normText: normalizeForSeam(piece),
			loSample,
			hiSample,
			phraseIdx,
			maiSpeaker,
			endsSentence: textEndsWithSentencePunct(piece),
			endsClause: pieceHasClauseOrSentencePunct(piece),
		}
	})
	return {
		phraseIdx,
		maiSpeaker,
		locale: phrase.locale,
		loSample: clampedPhraseLo,
		hiSample: clampedPhraseHi,
		timingMode: 'estimated_phrase',
		words,
		...(fallbackLeadingPunct ? { leadingOrphanPunct: fallbackLeadingPunct } : {}),
	}
}

/**
 * Reconcile both sides of watermark W BEFORE applying [W, C) ownership:
 * - Ordered 1-to-1 matching against `committedSuffix` prevents duplicates when a committed
 *   word jitters right across W, while preserving genuine consecutive repeats.
 * - Ordered 1-to-1 matching against `heldHead` (plus unmatched crossing words with hi > W)
 *   carries held-back words forward even when re-decoding shifts them left across W (e.g. -20ms).
 */
export function reconcilePhraseAcrossWatermark(options: {
	phrase: NormalizedPhrase
	watermark: number
	committedSuffix: readonly SeamTokenEvidence[]
	heldHead: readonly SeamTokenEvidence[]
	usedSuffixIndices: Set<number>
	usedHeldIndices: Set<number>
}): NormalizedPhrase | null {
	const { phrase, watermark, committedSuffix, heldHead, usedSuffixIndices, usedHeldIndices } =
		options
	const kept: NormalizedPieceWord[] = []
	let suffixCursor = 0
	let heldCursor = 0

	for (const word of phrase.words) {
		const nearSeam =
			word.loSample < watermark + WATERMARK_SEAM_TIME_TOLERANCE_SAMPLES &&
			word.hiSample > watermark - WATERMARK_SEAM_TIME_TOLERANCE_SAMPLES

		if (nearSeam && word.normText) {
			// 1. Check 1-to-1 ordered match in heldHead FIRST if word lies near/left of W
			let matchedHeld = -1
			for (let h = heldCursor; h < heldHead.length; h++) {
				if (usedHeldIndices.has(h)) continue
				const cand = heldHead[h]!
				const speakerCompat =
					cand.speakerHint === null ||
					word.maiSpeaker === null ||
					cand.speakerHint === word.maiSpeaker
				if (
					speakerCompat &&
					cand.normText === word.normText &&
					Math.abs(cand.loSample - word.loSample) <= WATERMARK_SEAM_TIME_TOLERANCE_SAMPLES
				) {
					matchedHeld = h
					break
				}
			}
			if (matchedHeld >= 0) {
				usedHeldIndices.add(matchedHeld)
				heldCursor = matchedHeld + 1
				kept.push(word)
				continue
			}

			// 2. Check 1-to-1 ordered match in committedSuffix (already durably published!)
			let matchedSuffix = -1
			for (let s = suffixCursor; s < committedSuffix.length; s++) {
				if (usedSuffixIndices.has(s)) continue
				const cand = committedSuffix[s]!
				const speakerCompat =
					cand.speakerHint === null ||
					word.maiSpeaker === null ||
					cand.speakerHint === word.maiSpeaker
				if (
					speakerCompat &&
					cand.normText === word.normText &&
					Math.abs(cand.loSample - word.loSample) <= WATERMARK_SEAM_TIME_TOLERANCE_SAMPLES
				) {
					matchedSuffix = s
					break
				}
			}
			if (matchedSuffix >= 0) {
				usedSuffixIndices.add(matchedSuffix)
				suffixCursor = matchedSuffix + 1
				continue
			}
		}

		// 3. No seam match: keep if strictly at/after W OR crosses W (unmatched crossing word carried forward)
		if (word.loSample >= watermark || word.hiSample > watermark) {
			kept.push(word)
		}
	}

	// Strip orphan pure-punctuation leading tokens left at seam
	while (kept.length > 0 && ONLY_PUNCT_RE.test(kept[0]!.piece)) {
		kept.shift()
	}
	if (kept.length === 0) return null

	let minLo = kept[0]!.loSample
	let maxHi = kept[0]!.hiSample
	for (const w of kept) {
		if (w.loSample < minLo) minLo = w.loSample
		if (w.hiSample > maxHi) maxHi = w.hiSample
	}
	return { ...phrase, loSample: minLo, hiSample: maxHi, words: kept }
}

function isCutCommonSafeAcrossPhrases(
	phrases: readonly NormalizedPhrase[],
	cutSample: number,
): boolean {
	for (const p of phrases) {
		// No word in any phrase may straddle cutSample
		for (const w of p.words) {
			if (w.loSample < cutSample && w.hiSample > cutSample) {
				return false
			}
		}
		// Any phrase active up to cutSample (with words at <= cutSample and words after, or reaching near cutSample)
		// must have its last word at/before cutSample closed by terminal punctuation
		let lastBefore: NormalizedPieceWord | null = null
		let hasAfter = false
		for (const w of p.words) {
			if (w.hiSample <= cutSample) lastBefore = w
			else hasAfter = true
		}
		if (lastBefore && !lastBefore.endsSentence) {
			// If the phrase continues past cutSample OR ends unfinished within 3s of cutSample, cutSample is NOT safe
			if (hasAfter || cutSample - lastBefore.hiSample <= 3 * TIMELINE_SAMPLE_RATE) {
				return false
			}
		}
	}
	return true
}

export function selectCommonSafeCut(options: {
	phrases: readonly NormalizedPhrase[]
	watermark: number
	probeEnd: number
	forceCut: boolean
	isEndFlush: boolean
	isAcousticSilence?: (lo: number, hi: number) => boolean
}): { cutSample: number | null; forcedCut: boolean } {
	const { phrases, watermark, probeEnd, forceCut, isEndFlush, isAcousticSilence } = options
	const lastPhraseHi = phrases.reduce((max, p) => Math.max(max, p.hiSample), watermark)
	const hasUnrecognizedVoicedTail =
		lastPhraseHi < probeEnd &&
		probeEnd - lastPhraseHi >= VOICED_TAIL_GUARD_MIN_SAMPLES &&
		Boolean(isAcousticSilence && !isAcousticSilence(lastPhraseHi, probeEnd))

	if (isEndFlush) {
		if (hasUnrecognizedVoicedTail && lastPhraseHi > watermark) {
			return { cutSample: lastPhraseHi, forcedCut: false }
		}
		return { cutSample: probeEnd, forcedCut: false }
	}
	const span = Math.max(0, probeEnd - watermark)
	const minAdvance = Math.min(WATERMARK_MIN_ADVANCE_SAMPLES, span)

	// Fast check: are ALL active phrases closed cleanly? Never advance over an unrecognized voiced tail!
	if (isCutCommonSafeAcrossPhrases(phrases, probeEnd)) {
		if (hasUnrecognizedVoicedTail) {
			if (lastPhraseHi > watermark && isCutCommonSafeAcrossPhrases(phrases, lastPhraseHi)) {
				return { cutSample: lastPhraseHi, forcedCut: false }
			}
			if (!forceCut) {
				return { cutSample: null, forcedCut: false }
			}
			if (lastPhraseHi > watermark) {
				return { cutSample: lastPhraseHi, forcedCut: true }
			}
		} else {
			return { cutSample: probeEnd, forcedCut: false }
		}
	}

	// Collect all terminal punctuation boundaries >= watermark + minAdvance, descending
	const termCandidates = new Set<number>()
	const clauseCandidates = new Set<number>()
	const wordCandidates = new Set<number>()
	for (const p of phrases) {
		for (const w of p.words) {
			if (w.hiSample <= probeEnd && w.hiSample >= watermark + minAdvance) {
				wordCandidates.add(w.hiSample)
				if (w.endsSentence) termCandidates.add(w.hiSample)
				if (w.endsClause) clauseCandidates.add(w.hiSample)
			}
		}
	}

	const sortedTerm = [...termCandidates].sort((a, b) => b - a)
	for (const cand of sortedTerm) {
		if (isCutCommonSafeAcrossPhrases(phrases, cand)) {
			return { cutSample: cand, forcedCut: false }
		}
	}

	if (!forceCut) {
		// Hold entire connected unresolved group back together for next pass
		return { cutSample: null, forcedCut: false }
	}

	// Anti-livelock forced progress: guaranteed >= min(4s, probeEnd - W) with C <= probeEnd
	const noStraddle = (c: number) =>
		phrases.every((p) => p.words.every((w) => !(w.loSample < c && w.hiSample > c)))

	for (const cand of [...clauseCandidates].sort((a, b) => b - a)) {
		if (noStraddle(cand)) return { cutSample: cand, forcedCut: true }
	}

	const wordMinAdv = Math.min(WATERMARK_FORCE_WORD_MIN_ADVANCE_SAMPLES, span)
	for (const cand of [...wordCandidates].sort((a, b) => b - a)) {
		if (cand >= watermark + wordMinAdv && noStraddle(cand)) {
			return { cutSample: cand, forcedCut: true }
		}
	}

	if (hasUnrecognizedVoicedTail && lastPhraseHi > watermark) {
		return { cutSample: lastPhraseHi, forcedCut: true }
	}
	return { cutSample: probeEnd, forcedCut: true }
}

function needsWordBoundarySpace(prevPiece: string, nextPiece: string): boolean {
	if (!prevPiece || !nextPiece) return false
	if (/\s$/.test(prevPiece) || /^\s/.test(nextPiece)) return false
	const lastChar = prevPiece[prevPiece.length - 1] ?? ''
	const nextChar = nextPiece[0] ?? ''
	return (
		(/[A-Za-z0-9.,!?;:%)\]"']/.test(lastChar) && /[A-Za-z0-9($["']/.test(nextChar)) ||
		(/[A-Za-z0-9]/.test(lastChar) && /[\u3400-\u9fff]/.test(nextChar)) ||
		(/[\u3400-\u9fff]/.test(lastChar) && /[A-Za-z0-9]/.test(nextChar))
	)
}

/**
 * Re-attach detached leading closing punctuation (e.g. "。Today") onto the immediately
 * preceding same-speaker unpunctuated phrase in the same window (< 1.5s earlier), preserving
 * the punctuation on the original phrase whenever no safe same-speaker host exists, and
 * coalesce ultra-short non-overlapping same-speaker fragments (e.g. "Today" + "we're launching...")
 * BEFORE blocks or turn IDs are ever allocated.
 */
function reattachOrphanPunctAndCoalesceShortPhrases(
	phrases: readonly NormalizedPhrase[],
): NormalizedPhrase[] {
	const list = phrases.map((p) => ({
		...p,
		words: p.words.map((w) => ({ ...w })),
	}))

	for (let i = 0; i < list.length; i++) {
		const cur = list[i]!
		if (!cur.leadingOrphanPunct) continue
		const prev = i > 0 ? list[i - 1] : undefined
		const prevLast = prev?.words[prev.words.length - 1]
		const sameSpeaker =
			prev !== undefined &&
			(prev.maiSpeaker === null || cur.maiSpeaker === null || prev.maiSpeaker === cur.maiSpeaker)
		const gap = prev ? cur.loSample - prev.hiSample : Number.POSITIVE_INFINITY
		if (
			prev &&
			prevLast &&
			sameSpeaker &&
			!prevLast.endsSentence &&
			gap >= -Math.round(0.2 * TIMELINE_SAMPLE_RATE) &&
			gap <= Math.round(1.5 * TIMELINE_SAMPLE_RATE)
		) {
			const trimmed = prevLast.piece.trimEnd()
			const trailingSpace = prevLast.piece.slice(trimmed.length)
			prevLast.piece = `${trimmed}${cur.leadingOrphanPunct}${trailingSpace}`
			prevLast.endsSentence = textEndsWithSentencePunct(prevLast.piece)
			prevLast.endsClause = pieceHasClauseOrSentencePunct(prevLast.piece)
		} else if (cur.words.length > 0) {
			// Lossless preservation: never drop leading punctuation when no safe same-speaker predecessor exists
			cur.words[0]!.piece = `${cur.leadingOrphanPunct}${cur.words[0]!.piece}`
		}
		cur.leadingOrphanPunct = undefined
	}

	const coalesced: NormalizedPhrase[] = []
	for (const cur of list) {
		const prev = coalesced[coalesced.length - 1]
		if (prev && prev.words.length > 0 && cur.words.length > 0) {
			const prevLast = prev.words[prev.words.length - 1]!
			const sameSpeaker = prev.maiSpeaker !== null && prev.maiSpeaker === cur.maiSpeaker
			const gap = cur.loSample - prev.hiSample
			const prevDur = prev.hiSample - prev.loSample
			const isTinyFragment =
				prev.words.length <= 2 &&
				prevDur <= SHORT_PHRASE_COALESCE_MAX_DUR_SAMPLES &&
				!prevLast.endsSentence
			if (
				sameSpeaker &&
				gap >= 0 &&
				gap <= SHORT_PHRASE_COALESCE_MAX_GAP_SAMPLES &&
				isTinyFragment
			) {
				if (needsWordBoundarySpace(prevLast.piece, cur.words[0]!.piece)) {
					prevLast.piece = `${prevLast.piece} `
				}
				prev.words.push(...cur.words)
				prev.hiSample = Math.max(prev.hiSample, cur.hiSample)
				continue
			}
		}
		coalesced.push(cur)
	}
	return coalesced
}

/** Split a phrase into strictly monotone sub-phrases (if internal timestamps regress). */
function splitMonotonePhrase(phrase: NormalizedPhrase): NormalizedPhrase[] {
	if (phrase.words.length <= 1) return [phrase]
	const out: NormalizedPhrase[] = []
	let cur: NormalizedPieceWord[] = [phrase.words[0]!]
	for (let i = 1; i < phrase.words.length; i++) {
		const w = phrase.words[i]!
		const prev = cur[cur.length - 1]!
		if (w.loSample < prev.loSample) {
			out.push({
				...phrase,
				loSample: cur[0]!.loSample,
				hiSample: Math.max(...cur.map((x) => x.hiSample)),
				words: cur,
			})
			cur = [w]
		} else {
			cur.push(w)
		}
	}
	if (cur.length > 0) {
		out.push({
			...phrase,
			loSample: cur[0]!.loSample,
			hiSample: Math.max(...cur.map((x) => x.hiSample)),
			words: cur,
		})
	}
	return out
}

function queryExclusiveKiwyVoice(
	loSample: number,
	hiSample: number,
	diar: DiarSnapshot | null,
): {
	voice: string | null
	overlap: boolean
	uncovered: boolean
	confidence: number
	flags: CutFlag[]
} {
	if (!diar || diar.activity.length === 0) {
		return { voice: null, overlap: false, uncovered: true, confidence: 0.4, flags: ['uncovered'] }
	}
	const sweep = sweepAcousticWindow([loSample, hiSample], diar, null)
	const denom = Math.max(1, sweep.denominatorSamples)
	const uncoveredSamples = Math.max(0, denom - sweep.coveredSamples)
	const flags: CutFlag[] = []
	if (uncoveredSamples > denom * 0.5) {
		flags.push('uncovered')
	}
	if (sweep.simultaneousSamples > denom * 0.25) {
		flags.push('overlap')
	}
	// Prefer sole (exclusive non-overlapping) voice evidence first
	const soleSorted = [...sweep.soleVoiceSamples.entries()].sort((a, b) => b[1] - a[1])
	if (soleSorted.length > 0 && soleSorted[0]![1] > 0) {
		const top = soleSorted[0]!
		const second = soleSorted[1]
		const totalSole = soleSorted.reduce((s, [, v]) => s + v, 0)
		const margin = second ? (top[1] - second[1]) / Math.max(1, totalSole) : 1
		if (margin < 0.25) flags.push('low_margin')
		return {
			voice: top[0],
			overlap: flags.includes('overlap'),
			uncovered: flags.includes('uncovered'),
			confidence: Number(Math.max(0.3, Math.min(1, 0.5 + 0.5 * margin)).toFixed(2)),
			flags,
		}
	}
	// Fallback to total active voice presence if entire span was overlapped
	const runToVoice = new Map<string, string | null>()
	for (const [run, v] of diar.assignments) {
		if (v !== null || !runToVoice.has(run)) runToVoice.set(run, v)
	}
	const overlapVotes = new Map<string, number>()
	for (const [aLo, aHi, run] of diar.activity) {
		if (aHi <= loSample || aLo >= hiSample) continue
		const v = runToVoice.get(run)
		if (!v) continue
		const ov = Math.min(hiSample, aHi) - Math.max(loSample, aLo)
		if (ov > 0) overlapVotes.set(v, (overlapVotes.get(v) ?? 0) + ov)
	}
	const allSorted = [...overlapVotes.entries()].sort((a, b) => b[1] - a[1])
	if (allSorted.length > 0 && allSorted[0]![1] > 0) {
		flags.push('ambiguous')
		return {
			voice: allSorted[0]![0],
			overlap: true,
			uncovered: flags.includes('uncovered'),
			confidence: 0.45,
			flags,
		}
	}
	if (!flags.includes('uncovered')) flags.push('uncovered')
	return {
		voice: null,
		overlap: flags.includes('overlap'),
		uncovered: true,
		confidence: 0.35,
		flags,
	}
}

/**
 * Pure zero-I/O Batch Window Planner.
 * Reconciles seam jitter, selects a cross-speaker common safe cut [W, C), projects
 * per-phrase monotone blocks onto Kiwy diarization, and enforces mode-safe speaker attribution.
 */
export function planBatchWindowCommit(options: {
	track: AudioTrack
	mode: RecordingMode
	region: number
	sendLo: number
	watermark: number
	probeEnd: number
	phrases: readonly BatchPhraseWindow[]
	timingMode: BatchTimingMode
	diarSnapshot: DiarSnapshot | null
	diarEnabledForTrack: boolean
	committedSuffix: readonly SeamTokenEvidence[]
	heldHead: readonly SeamTokenEvidence[]
	forceCut: boolean
	isEndFlush: boolean
	isAcousticSilence?: (lo: number, hi: number) => boolean
}): BatchWindowPlanResult {
	const {
		track,
		mode,
		region,
		sendLo,
		watermark,
		probeEnd,
		phrases,
		timingMode,
		diarSnapshot,
		diarEnabledForTrack,
		committedSuffix,
		heldHead,
		forceCut,
		isEndFlush,
		isAcousticSilence,
	} = options

	const rawNormalized: NormalizedPhrase[] = []
	for (let i = 0; i < phrases.length; i++) {
		const np = normalizePhraseToLosslessWords(phrases[i]!, i, sendLo, probeEnd, timingMode)
		if (np && np.words.length > 0) rawNormalized.push(np)
	}
	const normalized = reattachOrphanPunctAndCoalesceShortPhrases(rawNormalized)

	const usedSuffix = new Set<number>()
	const usedHeld = new Set<number>()
	const reconciled: NormalizedPhrase[] = []
	for (const np of normalized) {
		const rec = reconcilePhraseAcrossWatermark({
			phrase: np,
			watermark,
			committedSuffix,
			heldHead,
			usedSuffixIndices: usedSuffix,
			usedHeldIndices: usedHeld,
		})
		if (rec) reconciled.push(rec)
	}

	if (reconciled.length === 0) {
		const verifiedSilent = isAcousticSilence ? isAcousticSilence(watermark, probeEnd) : true
		if (!verifiedSilent) {
			if (!forceCut && !isEndFlush) {
				return {
					outcome: 'hold',
					nextWatermark: watermark,
					forcedCut: false,
					blocks: [],
					committedSuffix: [...committedSuffix],
					heldHead: [...heldHead],
					committedDisplayText: '',
					reason: 'voiced_empty_asr_hold',
				}
			}
			return {
				outcome: 'unresolved',
				nextWatermark: probeEnd,
				forcedCut: Boolean(forceCut),
				blocks: [],
				committedSuffix: committedSuffix.filter(
					(t) => t.hiSample >= probeEnd - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES,
				),
				heldHead: [],
				committedDisplayText: '',
				reason: 'voiced_empty_asr',
			}
		}
		return {
			outcome: 'silence',
			nextWatermark: probeEnd,
			forcedCut: false,
			blocks: [],
			committedSuffix: committedSuffix.filter(
				(t) => t.hiSample >= probeEnd - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES,
			),
			heldHead: [],
			committedDisplayText: '',
		}
	}

	const { cutSample, forcedCut } = selectCommonSafeCut({
		phrases: reconciled,
		watermark,
		probeEnd,
		forceCut,
		isEndFlush,
		isAcousticSilence,
	})

	if (cutSample === null) {
		const nextHeld: SeamTokenEvidence[] = reconciled.flatMap((p) =>
			p.words.map((w) => ({
				track,
				speakerHint: w.maiSpeaker,
				normText: w.normText,
				loSample: w.loSample,
				hiSample: w.hiSample,
				piece: w.piece,
			})),
		)
		return {
			outcome: 'hold',
			nextWatermark: watermark,
			forcedCut: false,
			blocks: [],
			committedSuffix: [...committedSuffix],
			heldHead: nextHeld.slice(-120),
			committedDisplayText: '',
		}
	}

	// Partition every phrase deterministically by cutSample:
	// Each word belongs to [W, C) iff its start < C (and if straddling, midpoint < C), assigned EXACTLY ONCE.
	const committedPhrases: NormalizedPhrase[] = []
	const nextHeld: SeamTokenEvidence[] = []
	for (const p of reconciled) {
		const leftWords: NormalizedPieceWord[] = []
		const rightWords: NormalizedPieceWord[] = []
		for (const w of p.words) {
			const ownedLeft =
				w.hiSample <= cutSample ||
				(w.loSample < cutSample && (w.loSample + w.hiSample) / 2 < cutSample)
			if (ownedLeft) leftWords.push(w)
			else rightWords.push(w)
		}
		if (leftWords.length > 0) {
			committedPhrases.push({
				...p,
				loSample: Math.min(...leftWords.map((w) => w.loSample)),
				hiSample: Math.max(...leftWords.map((w) => w.hiSample)),
				words: leftWords,
			})
		}
		for (const rw of rightWords) {
			nextHeld.push({
				track,
				speakerHint: rw.maiSpeaker,
				normText: rw.normText,
				loSample: rw.loSample,
				hiSample: rw.hiSample,
				piece: rw.piece,
				forcedCut: forcedCut || undefined,
			})
		}
	}

	if (committedPhrases.length === 0) {
		return {
			outcome: forceCut || isEndFlush ? 'silence' : 'hold',
			nextWatermark: forceCut || isEndFlush ? cutSample : watermark,
			forcedCut,
			blocks: [],
			committedSuffix: [...committedSuffix],
			heldHead: nextHeld.slice(-120),
			committedDisplayText: '',
		}
	}

	// Flatten to monotone phrase blocks & detect simultaneous phrase overlaps
	const monotonePhrases = committedPhrases
		.flatMap((p) => splitMonotonePhrase(p))
		.sort((a, b) => a.loSample - b.loSample || a.phraseIdx - b.phraseIdx)

	const phraseOverlaps = monotonePhrases.map((p, idx) =>
		monotonePhrases.some(
			(other, oIdx) =>
				oIdx !== idx &&
				Math.min(p.hiSample, other.hiSample) - Math.max(p.loSample, other.loSample) >=
					Math.round(0.2 * TIMELINE_SAMPLE_RATE),
		),
	)

	// Map MAI local speaker -> Kiwy persistent voice using exclusive (non-overlapping) phrase spans
	const maiSpeakerToKiwy = new Map<number, string>()
	if (diarEnabledForTrack && diarSnapshot) {
		const votes = new Map<number, Map<string, number>>()
		for (let i = 0; i < monotonePhrases.length; i++) {
			if (phraseOverlaps[i]) continue
			const p = monotonePhrases[i]!
			if (p.maiSpeaker === null) continue
			const q = queryExclusiveKiwyVoice(p.loSample, p.hiSample, diarSnapshot)
			if (!q.voice) continue
			const dur = Math.max(1, p.hiSample - p.loSample)
			let m = votes.get(p.maiSpeaker)
			if (!m) {
				m = new Map()
				votes.set(p.maiSpeaker, m)
			}
			m.set(q.voice, (m.get(q.voice) ?? 0) + dur)
		}
		for (const [maiSpk, voiceVotes] of votes.entries()) {
			const top = [...voiceVotes.entries()].sort((a, b) => b[1] - a[1])[0]
			if (top) maiSpeakerToKiwy.set(maiSpk, top[0])
		}
	}

	const isMicRoomMode = track === 'mic' && mode === 'mic'
	const blocks: PlannedBlockCommit[] = []
	const newSuffixEntries: SeamTokenEvidence[] = []

	for (let i = 0; i < monotonePhrases.length; i++) {
		const p = monotonePhrases[i]!
		const isOverlap = phraseOverlaps[i] ?? false
		const pieces = p.words.map((w) => w.piece)
		const est: SampleSpan[] = p.words.map((w) => [w.loSample, w.hiSample])

		// Split a long monotone phrase cleanly into readable sentence-ending turns (>= 14s or >= 1.2s pause)
		const splitIndices: number[] = [0]
		let segStartIdx = 0
		for (let wi = 1; wi < p.words.length; wi++) {
			const prev = p.words[wi - 1]!
			const cur = p.words[wi]!
			const segDur = prev.hiSample - p.words[segStartIdx]!.loSample
			const gap = Math.max(0, cur.loSample - prev.hiSample)
			if (
				prev.endsSentence &&
				(segDur >= SAME_SPEAKER_SENTENCE_SPLIT_SAMPLES || gap >= SAME_SPEAKER_PAUSE_SPLIT_SAMPLES)
			) {
				splitIndices.push(wi)
				segStartIdx = wi
			}
		}

		const relativeStarts: PlannedBlockCommit['relativeStarts'] = []
		for (let si = 0; si < splitIndices.length; si++) {
			const loIdx = splitIndices[si]!
			const hiIdx = si + 1 < splitIndices.length ? splitIndices[si + 1]! : p.words.length
			const segLo = p.words[loIdx]!.loSample
			const segHi = Math.max(segLo + 1, p.words[hiIdx - 1]!.hiSample)

			let voice: string | null = null
			let speakerOverride: string | undefined
			let confidence = 1
			let flags: CutFlag[] = []
			let overlapFlag = isOverlap

			if (diarEnabledForTrack) {
				const q = queryExclusiveKiwyVoice(segLo, segHi, diarSnapshot)
				voice =
					q.voice ?? (p.maiSpeaker !== null ? (maiSpeakerToKiwy.get(p.maiSpeaker) ?? null) : null)
				confidence = q.confidence
				flags = [...q.flags]
				if (q.overlap) overlapFlag = true
				// Reserve "我" strictly for dedicated dual-mode mic; room mic unknown uses neutral override
				if (isMicRoomMode && voice === null) {
					speakerOverride = ROOM_MIC_UNKNOWN_SPEAKER
				}
			}

			relativeStarts.push({
				at: loIdx,
				voice,
				...(speakerOverride ? { speakerOverride } : {}),
				confidence,
				flags,
				...(overlapFlag ? { overlap: true } : {}),
			})
		}

		blocks.push({
			track,
			region,
			pcm: [p.loSample, Math.max(p.loSample + 1, p.hiSample)],
			pieces,
			est,
			relativeStarts,
			overlap: isOverlap,
			forcedCut,
		})

		for (const w of p.words) {
			newSuffixEntries.push({
				track,
				speakerHint: w.maiSpeaker,
				normText: w.normText,
				loSample: w.loSample,
				hiSample: w.hiSample,
				piece: w.piece,
				forcedCut: forcedCut || undefined,
			})
		}
	}

	const suffixFloor = cutSample - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES
	const updatedSuffix = [...committedSuffix, ...newSuffixEntries]
		.filter((t) => t.hiSample >= suffixFloor)
		.slice(-160)

	const committedDisplayText = blocks
		.map((b) => b.pieces.join(''))
		.join(' ')
		.trim()

	return {
		outcome: 'committed',
		nextWatermark: cutSample,
		forcedCut,
		blocks,
		committedSuffix: updatedSuffix,
		heldHead: nextHeld.slice(-120),
		committedDisplayText,
	}
}

/**
 * Route degraded Streaming fallback chunks through the exact same lossless normalization
 * and committedSuffix dedup checks. Ambiguous delayed deltas that overlap committed Batch
 * text without a clean suffix boundary return `outcome: 'unresolved'` instead of corrupting
 * or duplicating settled speech.
 */
export function planFallbackStreamCommit(options: {
	track: AudioTrack
	mode: RecordingMode
	region: number
	watermark: number
	probeEnd: number
	chunks: readonly FallbackStreamChunk[]
	diarSnapshot: DiarSnapshot | null
	diarEnabledForTrack: boolean
	committedSuffix: readonly SeamTokenEvidence[]
}): BatchWindowPlanResult {
	const {
		track,
		mode,
		region,
		watermark,
		probeEnd,
		chunks,
		diarSnapshot,
		diarEnabledForTrack,
		committedSuffix,
	} = options

	const relevant = chunks.filter((c) => c.text.trim().length > 0 && c.receiptSample >= watermark)
	if (relevant.length === 0) {
		return {
			outcome: 'unresolved',
			nextWatermark: probeEnd,
			forcedCut: false,
			blocks: [],
			committedSuffix: [...committedSuffix],
			heldHead: [],
			committedDisplayText: '',
			reason: 'no_fallback_stream_text',
		}
	}

	const combined = relevant
		.map((c) => c.text.trim())
		.join(' ')
		.trim()
	const pieces = tokenizeLosslessPieces(combined)
	if (pieces.length === 0) {
		return {
			outcome: 'unresolved',
			nextWatermark: probeEnd,
			forcedCut: false,
			blocks: [],
			committedSuffix: [...committedSuffix],
			heldHead: [],
			committedDisplayText: '',
			reason: 'empty_fallback_pieces',
		}
	}

	const pieceNorms = pieces.map((p) => normalizeForSeam(p))
	const suffixText = committedSuffix.map((s) => s.normText).join('')
	const fallbackText = pieceNorms.join('')

	// Detect delayed delta overlapping committedSuffix tail (character-level so 1-char vs 2-char CJK tokens match cleanly)
	let dropPrefixPieces = 0
	if (suffixText.length > 0 && fallbackText.length > 0) {
		if (fallbackText.length >= 3 && suffixText.includes(fallbackText)) {
			return {
				outcome: 'unresolved',
				nextWatermark: probeEnd,
				forcedCut: false,
				blocks: [],
				committedSuffix: [...committedSuffix],
				heldHead: [],
				committedDisplayText: '',
				reason: 'ambiguous_delayed_stream_overlap',
			}
		}
		const maxOverlapChars = Math.min(suffixText.length, fallbackText.length, 48)
		let matchedChars = 0
		for (let len = maxOverlapChars; len >= 2; len--) {
			if (suffixText.endsWith(fallbackText.slice(0, len))) {
				matchedChars = len
				break
			}
		}
		if (matchedChars > 0) {
			let acc = 0
			for (let i = 0; i < pieceNorms.length; i++) {
				acc += pieceNorms[i]!.length
				if (acc <= matchedChars) {
					dropPrefixPieces = i + 1
				} else {
					break
				}
			}
		}
	}

	const remainingPieces = pieces.slice(dropPrefixPieces)
	if (remainingPieces.length === 0) {
		return {
			outcome: 'unresolved',
			nextWatermark: probeEnd,
			forcedCut: false,
			blocks: [],
			committedSuffix: [...committedSuffix],
			heldHead: [],
			committedDisplayText: '',
			reason: 'fully_overlapped_fallback_delta',
		}
	}

	const est = estimatePieceSpans(
		remainingPieces,
		[],
		[watermark, Math.max(watermark + 1, probeEnd)],
	)
	const isMicRoomMode = track === 'mic' && mode === 'mic'
	let voice: string | null = null
	let speakerOverride: string | undefined
	let confidence = 0.6
	let flags: CutFlag[] = []
	if (diarEnabledForTrack) {
		const q = queryExclusiveKiwyVoice(watermark, probeEnd, diarSnapshot)
		voice = q.voice
		confidence = q.confidence
		flags = [...q.flags]
		if (isMicRoomMode && voice === null) {
			speakerOverride = ROOM_MIC_UNKNOWN_SPEAKER
		}
	}

	const block: PlannedBlockCommit = {
		track,
		region,
		pcm: [watermark, Math.max(watermark + 1, probeEnd)],
		pieces: remainingPieces,
		est,
		relativeStarts: [
			{
				at: 0,
				voice,
				...(speakerOverride ? { speakerOverride } : {}),
				confidence,
				flags,
			},
		],
		overlap: false,
		forcedCut: false,
	}

	const newSuffix: SeamTokenEvidence[] = remainingPieces.map((piece, idx) => ({
		track,
		speakerHint: null,
		normText: normalizeForSeam(piece),
		loSample: est[idx]![0],
		hiSample: est[idx]![1],
		piece,
	}))
	const suffixFloor = probeEnd - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES
	return {
		outcome: 'committed',
		nextWatermark: probeEnd,
		forcedCut: false,
		blocks: [block],
		committedSuffix: [...committedSuffix, ...newSuffix]
			.filter((t) => t.hiSample >= suffixFloor)
			.slice(-160),
		heldHead: [],
		committedDisplayText: remainingPieces.join('').trim(),
	}
}

/**
 * Rebase a PlannedBlockCommit into a concrete MediaBlock + CutPlan inside a short
 * TimelinePublisher SQLite transaction once `seq`, `first`, and `turnIds` are allocated.
 */
export function materializePlannedBlock(options: {
	plan: PlannedBlockCommit
	seq: number
	firstPiece: number
	allocateTurnId: () => string
}): { block: MediaBlock; autoPlan: CutPlan } {
	const { plan, seq, firstPiece, allocateTurnId } = options
	const block: MediaBlock = {
		track: plan.track,
		seq,
		region: plan.region,
		first: firstPiece,
		pcm: plan.pcm,
		pieces: plan.pieces,
		est: plan.est,
	}
	const starts: CutStart[] = plan.relativeStarts.map((rs) => ({
		id: allocateTurnId(),
		at: firstPiece + rs.at,
		voice: rs.voice,
		...(rs.speakerOverride ? { speakerOverride: rs.speakerOverride } : {}),
		confidence: rs.confidence,
		flags: rs.flags,
		...(rs.overlap ? { overlap: true } : {}),
	}))
	const autoPlan: CutPlan = {
		base: [firstPiece, firstPiece + plan.pieces.length],
		starts,
	}
	return { block, autoPlan }
}

export interface CalibrationTargetTurn {
	turnId: string
	blockSeq: number
	track: AudioTrack
	region: number
	base: [number, number]
	pcm: SampleSpan
	speaker: string
	voice: string | null
	/** Original Take 0 text used to guard against truncated/partial Batch overwrites. */
	take0Text?: string
	/** Pre-checked fence flag; fenced turns are skipped and never participate in cross-turn nudging. */
	fenced?: boolean
}

export interface PlannedTurnCalibration {
	turnId: string
	blockSeq: number
	track: AudioTrack
	base: [number, number]
	pcm: SampleSpan
	pieces: string[]
	times: SampleSpan[]
	refinedVoice?: string | null
	refinedSpeakerOverride?: string
	/** Connected set of turnIds that exchanged boundary words; Vault commits or skips the group atomically. */
	nudgeGroup?: string[]
}

/**
 * Pure Workflow-B1 async calibrator: maps calibrated Batch phrases from a context-padded
 * WAV window [sendLo, sendHi) onto 1..N contiguous uncalibrated Take 0 turns via single-row
 * `take.asr` overlays. Guarantees exact 1-to-1 word ownership (zero drops, zero duplicates),
 * non-empty monotone outputs, safe ±2.5s sentence-boundary word nudging ONLY across
 * adjacent unfenced same-track, same-region, same-speaker target turns, and voiced coverage
 * checks so partial Batch responses never truncate complete Take 0 rows.
 */
export function planBatchCalibrationForTurns(options: {
	targets: readonly CalibrationTargetTurn[]
	mode: RecordingMode
	sendLo: number
	sendHi: number
	phrases: readonly BatchPhraseWindow[]
	timingMode: BatchTimingMode
	diarSnapshot: DiarSnapshot | null
	diarEnabledForTrack: boolean
	committedSuffix: readonly SeamTokenEvidence[]
	isAcousticSilence?: (lo: number, hi: number) => boolean
}): {
	updates: PlannedTurnCalibration[]
	uncoveredTurnIds: string[]
	fencedTurnIds: string[]
	committedSuffix: SeamTokenEvidence[]
} {
	const {
		targets,
		mode,
		sendLo,
		sendHi,
		phrases,
		timingMode,
		diarSnapshot,
		diarEnabledForTrack,
		committedSuffix,
		isAcousticSilence,
	} = options
	if (targets.length === 0 || sendHi <= sendLo) {
		return {
			updates: [],
			uncoveredTurnIds: [],
			fencedTurnIds: [],
			committedSuffix: [...committedSuffix],
		}
	}

	const sortedTargets = [...targets].sort((a, b) => a.pcm[0] - b.pcm[0] || a.base[0] - b.base[0])
	const fencedTurnIds = sortedTargets.filter((t) => t.fenced).map((t) => t.turnId)
	if (phrases.length === 0) {
		const uncoveredTurnIds = sortedTargets
			.filter(
				(t) =>
					!t.fenced &&
					Boolean(t.take0Text?.trim()) &&
					!(isAcousticSilence && isAcousticSilence(t.pcm[0], t.pcm[1])),
			)
			.map((t) => t.turnId)
		return {
			updates: [],
			uncoveredTurnIds,
			fencedTurnIds,
			committedSuffix: [...committedSuffix],
		}
	}

	const firstLo = sortedTargets[0]!.pcm[0]
	const lastHi = sortedTargets[sortedTargets.length - 1]!.pcm[1]
	const track = sortedTargets[0]!.track

	const rawNorm: NormalizedPhrase[] = []
	for (let i = 0; i < phrases.length; i++) {
		const np = normalizePhraseToLosslessWords(phrases[i]!, i, sendLo, sendHi, timingMode)
		if (np && np.words.length > 0) rawNorm.push(np)
	}
	const normalized = reattachOrphanPunctAndCoalesceShortPhrases(rawNorm)

	const usedSuffix = new Set<number>()
	const allWords: NormalizedPieceWord[] = []
	for (const np of normalized) {
		const rec = reconcilePhraseAcrossWatermark({
			phrase: np,
			watermark: firstLo,
			committedSuffix,
			heldHead: [],
			usedSuffixIndices: usedSuffix,
			usedHeldIndices: new Set<number>(),
		})
		if (!rec) continue
		for (const w of rec.words) {
			const mid = (w.loSample + w.hiSample) / 2
			if (w.hiSample <= firstLo) continue
			if (w.loSample >= lastHi) continue
			if (mid < firstLo && w.hiSample <= firstLo + Math.round(0.15 * TIMELINE_SAMPLE_RATE)) continue
			if (mid >= lastHi && w.loSample >= lastHi - Math.round(0.15 * TIMELINE_SAMPLE_RATE)) continue
			allWords.push(w)
		}
	}

	if (allWords.length === 0) {
		const uncoveredTurnIds = sortedTargets
			.filter(
				(t) =>
					!t.fenced &&
					Boolean(t.take0Text?.trim()) &&
					!(isAcousticSilence && isAcousticSilence(t.pcm[0], t.pcm[1])),
			)
			.map((t) => t.turnId)
		return {
			updates: [],
			uncoveredTurnIds,
			fencedTurnIds,
			committedSuffix: [...committedSuffix],
		}
	}
	allWords.sort((a, b) => a.loSample - b.loSample || a.hiSample - b.hiSample)

	const buckets: NormalizedPieceWord[][] = sortedTargets.map(() => [])
	const excludedHoles: Array<[number, number]> = []
	for (let i = 0; i < sortedTargets.length - 1; i++) {
		const holeLo = sortedTargets[i]!.pcm[1]
		const holeHi = sortedTargets[i + 1]!.pcm[0]
		if (holeHi > holeLo) {
			excludedHoles.push([holeLo, holeHi])
		}
	}
	const targetTolerance = Math.round(0.25 * TIMELINE_SAMPLE_RATE)
	for (const w of allWords) {
		const mid = (w.loSample + w.hiSample) / 2
		// Strictly exclude any word falling inside an inter-target hole BEFORE boundary jitter tolerance
		if (excludedHoles.some(([hLo, hHi]) => mid >= hLo && mid < hHi)) {
			continue
		}
		let assignedIdx = -1
		let bestDist = Number.POSITIVE_INFINITY
		for (let i = 0; i < sortedTargets.length; i++) {
			const t = sortedTargets[i]!
			if (mid >= t.pcm[0] && mid <= t.pcm[1]) {
				assignedIdx = i
				break
			}
			const dist = mid < t.pcm[0] ? t.pcm[0] - mid : mid - t.pcm[1]
			if (dist <= targetTolerance && dist < bestDist) {
				bestDist = dist
				assignedIdx = i
			}
		}
		if (assignedIdx >= 0) {
			buckets[assignedIdx]!.push(w)
		}
	}

	// Safe ±2.5s sentence-boundary nudging ONLY across truly adjacent (<= 0.5s gap) unfenced same-track/region/speaker turns
	const parent = sortedTargets.map((_, idx) => idx)
	const findRoot = (x: number): number => {
		let cur = x
		while (parent[cur] !== cur) {
			parent[cur] = parent[parent[cur]!]!
			cur = parent[cur]!
		}
		return cur
	}
	const unionIdx = (a: number, b: number) => {
		const ra = findRoot(a)
		const rb = findRoot(b)
		if (ra !== rb) parent[rb] = ra
	}

	const maxAdjacentGap = Math.round(0.5 * TIMELINE_SAMPLE_RATE)
	for (let i = 0; i < sortedTargets.length - 1; i++) {
		const leftT = sortedTargets[i]!
		const rightT = sortedTargets[i + 1]!
		if (leftT.fenced || rightT.fenced) continue
		if (rightT.pcm[0] - leftT.pcm[1] > maxAdjacentGap) continue
		const leftW = buckets[i]!
		const rightW = buckets[i + 1]!
		if (leftW.length === 0 || rightW.length === 0) continue
		if (
			leftT.track !== rightT.track ||
			leftT.region !== rightT.region ||
			leftT.speaker !== rightT.speaker
		) {
			continue
		}
		if (leftW[leftW.length - 1]!.endsSentence) continue

		const boundarySample = Math.round((leftT.pcm[1] + rightT.pcm[0]) / 2)
		let pullCount = 0
		for (let k = 0; k < Math.min(6, rightW.length - 1); k++) {
			const cand = rightW[k]!
			if (cand.hiSample - boundarySample > CALIBRATION_BOUNDARY_NUDGE_SAMPLES) break
			if (cand.endsSentence) {
				pullCount = k + 1
				break
			}
		}
		if (pullCount > 0) {
			leftW.push(...rightW.splice(0, pullCount))
			unionIdx(i, i + 1)
			continue
		}

		let pushCount = 0
		for (let k = leftW.length - 2; k >= Math.max(0, leftW.length - 7); k--) {
			const cand = leftW[k]!
			if (boundarySample - cand.hiSample > CALIBRATION_BOUNDARY_NUDGE_SAMPLES) break
			if (cand.endsSentence) {
				pushCount = leftW.length - 1 - k
				break
			}
		}
		if (pushCount > 0 && pushCount < leftW.length) {
			rightW.unshift(...leftW.splice(leftW.length - pushCount, pushCount))
			unionIdx(i, i + 1)
		}
	}

	const groupMembersByRoot = new Map<number, string[]>()
	for (let i = 0; i < sortedTargets.length; i++) {
		const r = findRoot(i)
		const arr = groupMembersByRoot.get(r) ?? []
		arr.push(sortedTargets[i]!.turnId)
		groupMembersByRoot.set(r, arr)
	}

	const isMicRoomMode = track === 'mic' && mode === 'mic'
	const updates: PlannedTurnCalibration[] = []
	const uncoveredTurnIds: string[] = []
	const newSuffix: SeamTokenEvidence[] = []

	for (let i = 0; i < sortedTargets.length; i++) {
		const target = sortedTargets[i]!
		if (target.fenced) continue
		const words = buckets[i]!
		const take0Text = target.take0Text?.trim() ?? ''
		if (words.length === 0) {
			if (take0Text && !(isAcousticSilence && isAcousticSilence(target.pcm[0], target.pcm[1]))) {
				uncoveredTurnIds.push(target.turnId)
			}
			continue
		}

		const loSample = Math.max(sendLo, words[0]!.loSample)
		const hiSample = Math.max(loSample + 1, words[words.length - 1]!.hiSample)

		// Lossless spacing across merged phrase boundaries (e.g. "Hello" + "world" -> "Hello world")
		const pieces = words.map((w, idx) => {
			const nextW = words[idx + 1]
			if (nextW && needsWordBoundarySpace(w.piece, nextW.piece)) {
				return `${w.piece} `
			}
			return w.piece
		})
		const times: SampleSpan[] = words.map((w) => [w.loSample, Math.max(w.loSample + 1, w.hiSample)])

		// Guard against truncated/partial Batch output overwriting a complete voiced Take 0 row
		const take0Span = target.pcm[1] - target.pcm[0]
		if (take0Text && take0Span >= 3 * TIMELINE_SAMPLE_RATE) {
			const take0NormLen = normalizeForSeam(take0Text).length
			const calNormLen = normalizeForSeam(pieces.join('')).length
			const missingTail = target.pcm[1] - hiSample
			if (
				take0NormLen >= 8 &&
				calNormLen < take0NormLen * 0.55 &&
				missingTail >= Math.round(2.5 * TIMELINE_SAMPLE_RATE) &&
				(!isAcousticSilence || !isAcousticSilence(hiSample, target.pcm[1]))
			) {
				uncoveredTurnIds.push(target.turnId)
				continue
			}
		}

		let refinedVoice: string | null | undefined
		let refinedSpeakerOverride: string | undefined
		if (diarEnabledForTrack && diarSnapshot) {
			const q = queryExclusiveKiwyVoice(loSample, hiSample, diarSnapshot)
			if (q.voice && q.confidence >= 0.65 && !q.overlap) {
				refinedVoice = q.voice
			} else if (isMicRoomMode && !target.voice && q.voice === null) {
				refinedSpeakerOverride = ROOM_MIC_UNKNOWN_SPEAKER
			}
		} else if (isMicRoomMode && !target.voice && target.speaker === '我') {
			refinedSpeakerOverride = ROOM_MIC_UNKNOWN_SPEAKER
		}

		const group = groupMembersByRoot.get(findRoot(i))
		updates.push({
			turnId: target.turnId,
			blockSeq: target.blockSeq,
			track: target.track,
			base: target.base,
			pcm: [loSample, hiSample],
			pieces,
			times,
			...(refinedVoice !== undefined ? { refinedVoice } : {}),
			...(refinedSpeakerOverride ? { refinedSpeakerOverride } : {}),
			...(group && group.length > 1 ? { nudgeGroup: group } : {}),
		})

		for (const w of words) {
			newSuffix.push({
				track,
				speakerHint: w.maiSpeaker,
				normText: w.normText,
				loSample: w.loSample,
				hiSample: w.hiSample,
				piece: w.piece,
			})
		}
	}

	const uncoveredSet = new Set(uncoveredTurnIds)
	const atomicUpdates = updates.filter((u) => {
		if (!u.nudgeGroup) return true
		const broken = u.nudgeGroup.some((id) => uncoveredSet.has(id))
		if (broken) uncoveredSet.add(u.turnId)
		return !broken
	})

	const suffixFloor = lastHi - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES
	const updatedSuffix = [...committedSuffix, ...newSuffix]
		.filter((t) => t.hiSample >= suffixFloor)
		.slice(-160)

	return {
		updates: atomicUpdates,
		uncoveredTurnIds: [...uncoveredSet],
		fencedTurnIds,
		committedSuffix: updatedSuffix,
	}
}
