import type { AudioTrack, RecordingMode } from '../../shared/types.ts'
import type { BatchPhraseWindow, BatchTimingMode } from '../providers.ts'
import {
	type DiarSnapshot,
	type SampleSpan,
	samplesToEndMs,
	samplesToStartMs,
	sweepAcousticWindow,
	TIMELINE_SAMPLE_RATE,
	textEndsWithSentencePunct,
} from '../timeline.ts'
import {
	type NormalizedPieceWord,
	normalizePhraseToLosslessWords,
	ROOM_MIC_UNKNOWN_SPEAKER,
	reconcilePhraseAcrossWatermark,
	type SeamTokenEvidence,
	WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES,
} from './batchWindowPlanner.ts'
import type { Decision2SentenceCandidate, Decision2WindowVerdict } from './decision2Client.ts'
import { DECISION2_NOISE_ONLY_THRESHOLD, shouldRunLiteralCleanup } from './literalCleanup.ts'

export const AUTH_SENTENCE_PAUSE_SPLIT_SAMPLES = Math.round(0.75 * TIMELINE_SAMPLE_RATE) // 750ms
export const AUTH_DEFAULT_MIN_PARAGRAPH_CHARS = 120 // CJK chars (~20-25s)
export const AUTH_DEFAULT_MIN_PARAGRAPH_WORDS = 55 // Latin words (~20-25s)
export const AUTH_DEFAULT_MIN_PARAGRAPH_SEC = 20
export const AUTH_DEFAULT_MAX_SEGMENT_SEC = 45
export const AUTH_DEFAULT_MAX_SEGMENT_MS = AUTH_DEFAULT_MAX_SEGMENT_SEC * 1_000
export const AUTH_PREV_STITCH_MAX_GAP_MS = 8_000
export const AUTH_DEFAULT_MAX_SEGMENT_CHARS = 950
export const AUTH_HELD_TAIL_MAX_CHARS = 16
const BACKCHANNEL_MAX_SAMPLES = Math.round(1.0 * TIMELINE_SAMPLE_RATE) // 1.0s
const SEAM_DUP_TAIL_TOLERANCE_SAMPLES = Math.round(1.25 * TIMELINE_SAMPLE_RATE) // 1.25s

const LOWERCASE_CONT_RE = /^[a-z]/
const BACKCHANNEL_ONLY_RE =
	/^(?:yeah|yep|yup|uh-?huh|mm-?hmm?|mhm|right|okay|ok|sure|hm+|uh+|um+|嗯+|对+|哦+|好+|是的?|没错)[.?!,，。？！…\s]*$/i
const SPURIOUS_EDGE_PERIOD_RE = /(?<!\.\.)\.\s*$/
const COORD_CONJ_RE = /^(?:and|but|so|or|because|which|while|though|although)\b/i

function countCjkAndWords(text: string): { cjk: number; words: number } {
	const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length
	const latin = text.replace(/[\u3400-\u9fff]/g, ' ').trim()
	const words = latin ? latin.split(/\s+/).filter(Boolean).length : 0
	return { cjk, words }
}

function meetsParagraphSize(
	text: string,
	durSec: number,
	minCjkChars: number,
	minWords: number,
	minSec: number,
): boolean {
	if (durSec >= minSec) return true
	const { cjk, words } = countCjkAndWords(text)
	// Equivalent ~20s speech floor across both Chinese (CJK chars) and English (Latin words)
	if (cjk >= minCjkChars) return true
	if (words >= minWords) return true
	return false
}

function stitchContinuationText(prevText: string, nextText: string): string {
	const left = prevText.trim()
	const right = nextText.trim()
	if (!left) return right
	if (!right) return left
	// If MAI-2.5 stamped a spurious period at a window edge right before a lowercase continuation,
	// repair it smoothly ("Thanks so much." + "for watching" -> "Thanks so much for watching").
	let cleanLeft = left
	if (LOWERCASE_CONT_RE.test(right) && SPURIOUS_EDGE_PERIOD_RE.test(cleanLeft)) {
		cleanLeft = cleanLeft.replace(SPURIOUS_EDGE_PERIOD_RE, COORD_CONJ_RE.test(right) ? ',' : '')
	}
	return joinSentenceTexts([cleanLeft, right])
}

export interface AuthoritativeSentence {
	index: number
	text: string
	pieces: string[]
	times: SampleSpan[]
	loSample: number
	hiSample: number
	maiSpeaker: number | null
	endsSentence: boolean
}

export interface ExtractAuthoritativeSentencesResult {
	sentences: AuthoritativeSentence[]
	d2Candidates: Decision2SentenceCandidate[]
	nextAuthWatermark: number
	committedSuffix: SeamTokenEvidence[]
	heldHead: SeamTokenEvidence[]
	leadingOrphanPunct: string
}

export interface PreviousAuthoritativeTurnState {
	turnId: string
	clipKey: string
	track: AudioTrack
	region: number
	speaker: string
	voice: string | null
	text: string
	startMs: number
	endMs: number
	chars: number
	durationSec: number
	isOpen: boolean
	maiSpeaker: number | null
}

export interface AuthoritativeSegment {
	pieces: string[]
	times: SampleSpan[]
	text: string
	loSample: number
	hiSample: number
	startMs: number
	endMs: number
	voice: string | null
	speakerOverride?: string
	maiSpeaker: number | null
	isOpen: boolean
	needsCleanup: boolean
	overlap: boolean
}

export interface AuthoritativePrevAppend {
	turnId: string
	clipKey: string
	pieces: string[]
	times: SampleSpan[]
	text: string
	mergedText: string
	hiSample: number
	endMs: number
	closedPrev: boolean
	needsCleanup: boolean
}

export interface AuthoritativeWindowPlan {
	droppedAsNoise: boolean
	appendToPrev: AuthoritativePrevAppend | null
	newSegments: AuthoritativeSegment[]
}

function joinSentenceTexts(parts: readonly string[]): string {
	let out = ''
	for (const raw of parts) {
		const chunk = raw.trim()
		if (!chunk) continue
		if (!out) {
			out = chunk
			continue
		}
		const prevChar = out[out.length - 1] ?? ''
		const nextChar = chunk[0] ?? ''
		const needsSpace =
			(/[A-Za-z0-9.,!?;:%)\]"']/.test(prevChar) && /[A-Za-z0-9($["']/.test(nextChar)) ||
			(/[A-Za-z0-9.,!?;:]/.test(prevChar) && /[\u3400-\u9fff]/.test(nextChar)) ||
			(/[\u3400-\u9fff]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar))
		out += needsSpace ? ` ${chunk}` : chunk
	}
	return out
}

function normalizePieceJoin(pieces: readonly string[]): string {
	return pieces.join('').trim()
}

function concatPieceStreams(
	leftPieces: readonly string[],
	rightPieces: readonly string[],
): string[] {
	if (leftPieces.length === 0) return [...rightPieces]
	if (rightPieces.length === 0) return [...leftPieces]
	const out = [...leftPieces]
	const last = out[out.length - 1]!
	const firstRight = rightPieces[0]!
	const prevChar = last[last.length - 1] ?? ''
	const nextChar = firstRight[0] ?? ''
	const needsSpace =
		!/\s$/.test(last) &&
		!/^\s/.test(firstRight) &&
		((/[A-Za-z0-9.,!?;:%)\]"']/.test(prevChar) && /[A-Za-z0-9($["']/.test(nextChar)) ||
			(/[A-Za-z0-9]/.test(prevChar) && /[\u3400-\u9fff]/.test(nextChar)) ||
			(/[\u3400-\u9fff]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar)))
	if (needsSpace) {
		out[out.length - 1] = `${last} `
	}
	for (const p of rightPieces) out.push(p)
	return out
}

function pickDominantMaiSpeaker(words: readonly NormalizedPieceWord[]): number | null {
	const counts = new Map<number, number>()
	for (const w of words) {
		if (w.maiSpeaker === null) continue
		counts.set(w.maiSpeaker, (counts.get(w.maiSpeaker) ?? 0) + Math.max(1, w.hiSample - w.loSample))
	}
	let best: number | null = null
	let bestDur = 0
	for (const [spk, dur] of counts) {
		if (dur > bestDur) {
			best = spk
			bestDur = dur
		}
	}
	return best
}

/**
 * Reconcile MAI-2.5 word-timed phrases against the authoritative physical audio watermark `authWatermark`
 * (zero duplicates, zero dropped words) and group into atomic sentences ready for Decision 2 & segmentation.
 */
export function extractAuthoritativeSentences(options: {
	track: AudioTrack
	phrases: readonly BatchPhraseWindow[]
	timingMode: BatchTimingMode
	sendLo: number
	sendHi: number
	windowHi: number
	authWatermark: number
	committedSuffix: readonly SeamTokenEvidence[]
	heldHead: readonly SeamTokenEvidence[]
	isEndFlush: boolean
}): ExtractAuthoritativeSentencesResult {
	const {
		track,
		phrases,
		timingMode,
		sendLo,
		sendHi,
		windowHi,
		authWatermark,
		committedSuffix,
		heldHead,
		isEndFlush,
	} = options

	const usedSuffixIndices = new Set<number>()
	const usedHeldIndices = new Set<number>()
	const allWords: NormalizedPieceWord[] = []
	let leadingOrphanPunct = ''

	for (let pIdx = 0; pIdx < phrases.length; pIdx++) {
		const norm = normalizePhraseToLosslessWords(phrases[pIdx]!, pIdx, sendLo, sendHi, timingMode)
		if (!norm) continue
		const reconciled = reconcilePhraseAcrossWatermark({
			phrase: norm,
			watermark: authWatermark,
			committedSuffix,
			heldHead,
			usedSuffixIndices,
			usedHeldIndices,
		})
		if (!reconciled) continue
		if (allWords.length === 0 && reconciled.leadingOrphanPunct) {
			leadingOrphanPunct = reconciled.leadingOrphanPunct
		}
		for (const w of reconciled.words) {
			// Guard against far-future words from right-context bleeding past windowHi (unless end flush)
			if (!isEndFlush && w.loSample >= windowHi) continue
			allWords.push(w)
		}
	}

	if (allWords.length === 0) {
		const nextWatermark = Math.max(authWatermark, windowHi)
		const suffixFloor = nextWatermark - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES
		return {
			sentences: [],
			d2Candidates: [],
			nextAuthWatermark: nextWatermark,
			committedSuffix: committedSuffix.filter((s) => s.hiSample >= suffixFloor).slice(-160),
			heldHead: [],
			leadingOrphanPunct,
		}
	}

	// Sort chronologically by loSample while preserving phrase order on ties
	allWords.sort((a, b) => a.loSample - b.loSample || a.phraseIdx - b.phraseIdx)

	// Guard against 1-word seam re-decode drift beyond 550ms (e.g. "...the whole thing." | "thing, and it's blue")
	if (allWords.length > 0 && committedSuffix.length > 0) {
		const lastCommitted = committedSuffix[committedSuffix.length - 1]!
		const firstWord = allWords[0]!
		if (
			firstWord.normText &&
			firstWord.normText === lastCommitted.normText &&
			firstWord.loSample - lastCommitted.hiSample <= Math.round(0.95 * TIMELINE_SAMPLE_RATE) &&
			firstWord.loSample >= lastCommitted.loSample - SEAM_DUP_TAIL_TOLERANCE_SAMPLES
		) {
			allWords.shift()
		}
	}
	if (allWords.length === 0) {
		const nextWatermark = Math.max(authWatermark, windowHi)
		const suffixFloor = nextWatermark - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES
		return {
			sentences: [],
			d2Candidates: [],
			nextAuthWatermark: nextWatermark,
			committedSuffix: committedSuffix.filter((s) => s.hiSample >= suffixFloor).slice(-160),
			heldHead: [],
			leadingOrphanPunct,
		}
	}

	// Group into atomic sentences on sentence punctuation, MAI speaker change, or >= 750ms acoustic pause
	const grouped: NormalizedPieceWord[][] = []
	let cur: NormalizedPieceWord[] = []
	for (let i = 0; i < allWords.length; i++) {
		const w = allWords[i]!
		if (cur.length > 0) {
			const prev = cur[cur.length - 1]!
			const speakerChanged =
				prev.maiSpeaker !== null && w.maiSpeaker !== null && prev.maiSpeaker !== w.maiSpeaker
			const longPause = w.loSample - prev.hiSample >= AUTH_SENTENCE_PAUSE_SPLIT_SAMPLES
			if (prev.endsSentence || speakerChanged || longPause) {
				grouped.push(cur)
				cur = []
			}
		}
		cur.push(w)
	}
	if (cur.length > 0) grouped.push(cur)

	// Suppress brief 0.1-1.0s listener backchannels ("Yep.", "Mm-hmm.", "Yeah.", "嗯。") sandwiched inside
	// another speaker's active monologue (or isolated at a window seam right before/after substantive speech)
	// so they never shatter a continuous sentence into lowercase fragments.
	const filteredGroups: NormalizedPieceWord[][] = []
	for (let i = 0; i < grouped.length; i++) {
		const grp = grouped[i]!
		const txt = normalizePieceJoin(grp.map((w) => w.piece))
		const dur = grp[grp.length - 1]!.hiSample - grp[0]!.loSample
		const isShortBackchannel = dur <= BACKCHANNEL_MAX_SAMPLES && BACKCHANNEL_ONLY_RE.test(txt)
		if (isShortBackchannel && grouped.length > 1) {
			if (i > 0 && i + 1 < grouped.length) {
				const prevGrp = filteredGroups[filteredGroups.length - 1]
				const nextGrp = grouped[i + 1]!
				const prevSpk = prevGrp ? pickDominantMaiSpeaker(prevGrp) : null
				const curSpk = pickDominantMaiSpeaker(grp)
				const nextSpk = pickDominantMaiSpeaker(nextGrp)
				const prevTxt = prevGrp ? normalizePieceJoin(prevGrp.map((w) => w.piece)) : ''
				const nextTxt = normalizePieceJoin(nextGrp.map((w) => w.piece))
				const sameSurroundingSpeaker =
					(prevSpk !== null && nextSpk !== null && prevSpk === nextSpk && curSpk !== prevSpk) ||
					LOWERCASE_CONT_RE.test(nextTxt) ||
					(dur <= Math.round(0.65 * TIMELINE_SAMPLE_RATE) &&
						prevTxt.length >= 20 &&
						nextTxt.length >= 20)
				if (sameSurroundingSpeaker) {
					continue
				}
			} else if (i === 0 && dur <= Math.round(0.65 * TIMELINE_SAMPLE_RATE)) {
				const nextGrp = grouped[1]!
				const curSpk = pickDominantMaiSpeaker(grp)
				const nextSpk = pickDominantMaiSpeaker(nextGrp)
				const nextTxt = normalizePieceJoin(nextGrp.map((w) => w.piece))
				if ((curSpk !== null && nextSpk !== null && curSpk !== nextSpk) || nextTxt.length >= 24) {
					continue
				}
			} else if (i === grouped.length - 1 && dur <= Math.round(0.65 * TIMELINE_SAMPLE_RATE)) {
				const prevGrp = filteredGroups[filteredGroups.length - 1]
				const prevSpk = prevGrp ? pickDominantMaiSpeaker(prevGrp) : null
				const curSpk = pickDominantMaiSpeaker(grp)
				const prevTxt = prevGrp ? normalizePieceJoin(prevGrp.map((w) => w.piece)) : ''
				if ((prevSpk !== null && curSpk !== null && prevSpk !== curSpk) || prevTxt.length >= 24) {
					continue
				}
			}
		}
		filteredGroups.push(grp)
	}
	grouped.length = 0
	for (const g of filteredGroups) grouped.push(g)

	// Hold back tiny mid-sentence trailing fragment (< 16 chars) across non-final window boundary
	// so it stitches seamlessly on the next window instead of flashing an orphan 2-word fragment.
	let nextHeldHead: SeamTokenEvidence[] = []
	if (!isEndFlush && grouped.length > 1) {
		const lastGroup = grouped[grouped.length - 1]!
		const lastText = normalizePieceJoin(lastGroup.map((w) => w.piece))
		const lastEnds = lastGroup[lastGroup.length - 1]!.endsSentence
		if (!lastEnds && lastText.length > 0 && lastText.length <= AUTH_HELD_TAIL_MAX_CHARS) {
			grouped.pop()
			nextHeldHead = lastGroup.map((w) => ({
				track,
				// MAI-2.5 speaker numbers are window-local (reset every 20s window), so seam dedup must not lock to them!
				speakerHint: null,
				normText: w.normText,
				loSample: w.loSample,
				hiSample: w.hiSample,
				piece: w.piece,
			}))
		}
	}

	const sentences: AuthoritativeSentence[] = []
	const newSuffix: SeamTokenEvidence[] = []
	let lastCommittedSample = authWatermark

	for (const group of grouped) {
		const pieces = group.map((w) => w.piece)
		const times: SampleSpan[] = group.map((w) => [w.loSample, w.hiSample])
		const text = normalizePieceJoin(pieces)
		if (!text) continue
		const loSample = group[0]!.loSample
		const hiSample = group[group.length - 1]!.hiSample
		if (hiSample > lastCommittedSample) lastCommittedSample = hiSample
		const maiSpeaker = pickDominantMaiSpeaker(group)
		const endsSentence = textEndsWithSentencePunct(text)
		sentences.push({
			index: sentences.length,
			text,
			pieces,
			times,
			loSample,
			hiSample,
			maiSpeaker,
			endsSentence,
		})
		for (const w of group) {
			newSuffix.push({
				track,
				// MAI-2.5 speaker numbers are window-local (reset every 20s window), so seam dedup must not lock to them!
				speakerHint: null,
				normText: w.normText,
				loSample: w.loSample,
				hiSample: w.hiSample,
				piece: w.piece,
			})
		}
	}

	// Advance watermark cleanly: if we held back a tiny trailing fragment, watermark stops right before it!
	const heldStart = nextHeldHead.length > 0 ? nextHeldHead[0]!.loSample : null
	const nextAuthWatermark =
		heldStart !== null
			? Math.max(authWatermark, Math.min(heldStart, lastCommittedSample))
			: Math.max(authWatermark, lastCommittedSample, windowHi)

	const suffixFloor = nextAuthWatermark - WATERMARK_COMMITTED_SUFFIX_WINDOW_SAMPLES
	const nextSuffix = [...committedSuffix, ...newSuffix]
		.filter((s) => s.hiSample >= suffixFloor)
		.slice(-180)

	const baseLo = sentences[0]?.loSample ?? sendLo
	const d2Candidates: Decision2SentenceCandidate[] = sentences.map((s) => ({
		index: s.index,
		text: s.text,
		startSec: Math.max(0, (s.loSample - baseLo) / TIMELINE_SAMPLE_RATE),
		endSec: Math.max(0, (s.hiSample - baseLo) / TIMELINE_SAMPLE_RATE),
		maiSpeaker: s.maiSpeaker,
	}))

	return {
		sentences,
		d2Candidates,
		nextAuthWatermark,
		committedSuffix: nextSuffix,
		heldHead: nextHeldHead,
		leadingOrphanPunct,
	}
}

function resolveSegmentVoice(options: {
	loSample: number
	hiSample: number
	diarSnapshot: DiarSnapshot | null
	diarEnabledForTrack: boolean
	track: AudioTrack
	mode: RecordingMode
	prevSegmentVoice: string | null
	forcedSpeakerSwitchFromPrev: boolean
	anchorToPrevVoice: boolean
}): { voice: string | null; speakerOverride?: string; overlap: boolean } {
	const {
		loSample,
		hiSample,
		diarSnapshot,
		diarEnabledForTrack,
		track,
		mode,
		prevSegmentVoice,
		forcedSpeakerSwitchFromPrev,
		anchorToPrevVoice,
	} = options

	const isMicRoomMode = track === 'mic' && mode === 'mic'
	if (!diarEnabledForTrack) {
		return { voice: null, overlap: false }
	}

	const sweep = sweepAcousticWindow([loSample, hiSample], diarSnapshot, null)
	const overlap =
		sweep.denominatorSamples > 0 && sweep.simultaneousSamples / sweep.denominatorSamples >= 0.35

	const ranked: Array<{ voice: string; samples: number }> = [...sweep.soleVoiceSamples.entries()]
		.map(([voice, samples]) => ({ voice, samples }))
		.sort((a, b) => b.samples - a.samples)

	let chosen: string | null = ranked[0]?.voice ?? null

	// If Decision 2 explicitly detected a speaker switch right before this segment, avoid blindly
	// inheriting the previous voice if Kiwy lagged slightly across the boundary, BUT require genuine
	// alternate-voice dominance (>=35% overall or >=60% in second half) so a 0.3s laugh never steals a turn.
	if (forcedSpeakerSwitchFromPrev && prevSegmentVoice && chosen === prevSegmentVoice) {
		const totalSole = ranked.reduce((acc, r) => acc + r.samples, 0)
		const alt = ranked.find(
			(r) => r.voice !== prevSegmentVoice && totalSole > 0 && r.samples / totalSole >= 0.35,
		)
		if (alt) {
			chosen = alt.voice
		} else if (hiSample - loSample >= TIMELINE_SAMPLE_RATE) {
			const mid = Math.floor((loSample + hiSample) / 2)
			const lateSweep = sweepAcousticWindow([mid, hiSample], diarSnapshot, null)
			let lateTotal = 0
			let lateAlt: string | null = null
			let lateAltDur = 0
			for (const [v, dur] of lateSweep.soleVoiceSamples) {
				lateTotal += dur
				if (v !== prevSegmentVoice && dur > lateAltDur) {
					lateAlt = v
					lateAltDur = dur
				}
			}
			if (lateAlt && lateTotal > 0 && lateAltDur / lateTotal >= 0.6) {
				chosen = lateAlt
			}
		}
	}

	// If Kiwy had zero clean coverage inside this segment, check a small +/-4s neighborhood OR infer
	// the unique alternate voice in a 2-speaker conversation when Decision 2 confirmed a speaker switch.
	if (!chosen && diarSnapshot) {
		if (!forcedSpeakerSwitchFromPrev) {
			const pad = 4 * TIMELINE_SAMPLE_RATE
			const wideSweep = sweepAcousticWindow(
				[Math.max(0, loSample - pad), hiSample + pad],
				diarSnapshot,
				null,
			)
			let wideBest: string | null = null
			let wideDur = 0
			for (const [v, dur] of wideSweep.soleVoiceSamples) {
				if (dur > wideDur) {
					wideBest = v
					wideDur = dur
				}
			}
			if (wideBest && (!prevSegmentVoice || anchorToPrevVoice || wideBest !== prevSegmentVoice)) {
				chosen = wideBest
			}
		} else if (prevSegmentVoice) {
			const distinctAlts = new Set<string>()
			for (const [, v] of diarSnapshot.assignments) {
				if (v && v !== prevSegmentVoice) distinctAlts.add(v)
			}
			if (distinctAlts.size === 1) {
				chosen = [...distinctAlts][0]!
			}
		}
	}

	// If Decision 2 confirmed same speaker as previous turn and Kiwy had no clean coverage here,
	// anchor to prevSegmentVoice so speaker identity doesn't flicker to bare '远端'.
	if (anchorToPrevVoice && prevSegmentVoice) {
		if (!chosen) {
			chosen = prevSegmentVoice
		} else if (
			chosen !== prevSegmentVoice &&
			sweep.coveredSamples < sweep.denominatorSamples * 0.45
		) {
			chosen = prevSegmentVoice
		}
	}

	const speakerOverride = isMicRoomMode && !chosen ? ROOM_MIC_UNKNOWN_SPEAKER : undefined
	return { voice: chosen, ...(speakerOverride ? { speakerOverride } : {}), overlap }
}

function dominantVoiceForSpan(
	loSample: number,
	hiSample: number,
	diarSnapshot: DiarSnapshot | null,
): string | null {
	if (!diarSnapshot || hiSample <= loSample) return null
	const sweep = sweepAcousticWindow([loSample, hiSample], diarSnapshot, null)
	let best: string | null = null
	let bestDur = 0
	for (const [v, dur] of sweep.soleVoiceSamples) {
		if (dur > bestDur) {
			best = v
			bestDur = dur
		}
	}
	return best
}

/**
 * Pure M-to-N authoritative segmentation planner combining MAI-2.5 sentences, Decision 2 multimodal
 * verdicts (when available), and Kiwy diarization into complete, non-fragmented turns.
 */
export function planAuthoritativeWindow(options: {
	track: AudioTrack
	mode: RecordingMode
	sentences: readonly AuthoritativeSentence[]
	prevTurn: PreviousAuthoritativeTurnState | null
	verdict: Decision2WindowVerdict | null
	diarSnapshot: DiarSnapshot | null
	diarEnabledForTrack: boolean
	isEndFlush: boolean
	minParagraphChars?: number
	minParagraphSec?: number
	maxSegmentSec?: number
	maxSegmentChars?: number
}): AuthoritativeWindowPlan {
	const {
		track,
		mode,
		sentences,
		prevTurn,
		verdict,
		diarSnapshot,
		diarEnabledForTrack,
		isEndFlush,
	} = options
	const minParagraphChars = options.minParagraphChars ?? AUTH_DEFAULT_MIN_PARAGRAPH_CHARS
	const minParagraphWords = AUTH_DEFAULT_MIN_PARAGRAPH_WORDS
	const minParagraphSec = options.minParagraphSec ?? AUTH_DEFAULT_MIN_PARAGRAPH_SEC
	const maxSegmentSec = options.maxSegmentSec ?? AUTH_DEFAULT_MAX_SEGMENT_SEC
	const maxSegmentChars = options.maxSegmentChars ?? AUTH_DEFAULT_MAX_SEGMENT_CHARS

	if (sentences.length === 0) {
		return { droppedAsNoise: true, appendToPrev: null, newSegments: [] }
	}

	const totalText = joinSentenceTexts(sentences.map((s) => s.text))
	const totalWords = totalText.split(/\s+/).filter(Boolean).length
	if (
		verdict &&
		verdict.isNoiseOnly >= DECISION2_NOISE_ONLY_THRESHOLD &&
		totalWords <= 4 &&
		totalText.length <= 20 &&
		!prevTurn?.isOpen
	) {
		return { droppedAsNoise: true, appendToPrev: null, newSegments: [] }
	}
	// Also suppress a lone <=0.6s backchannel window ("Mm-hmm.") right after an ongoing speaker turn
	if (
		sentences.length === 1 &&
		prevTurn &&
		sentences[0]!.hiSample - sentences[0]!.loSample <= Math.round(0.6 * TIMELINE_SAMPLE_RATE) &&
		BACKCHANNEL_ONLY_RE.test(totalText)
	) {
		return { droppedAsNoise: true, appendToPrev: null, newSegments: [] }
	}

	const boundaryMap = new Map(
		(verdict?.boundaries ?? []).map((b) => [b.afterSentenceIdx, b] as const),
	)

	// 1. Decide whether opening sentences merge into `prevTurn`
	let mergesIntoPrev = false
	let openingSameAsPrev = false
	if (prevTurn) {
		const firstSent = sentences[0]!
		const startsLowercase = LOWERCASE_CONT_RE.test(firstSent.text.trim())
		const firstVoice = diarEnabledForTrack
			? dominantVoiceForSpan(firstSent.loSample, firstSent.hiSample, diarSnapshot)
			: null
		const voiceCompatible =
			!diarEnabledForTrack || !prevTurn.voice || !firstVoice || firstVoice === prevTurn.voice

		// Cross-window speaker continuity relies strictly on Decision 2 audio voice comparison or global Kiwy voice
		// (NEVER window-local MAI-2.5 speaker integers which reset on every window!).
		openingSameAsPrev =
			verdict && verdict.sameSpeakerAsPrev !== null
				? verdict.sameSpeakerAsPrev >= (prevTurn.isOpen || startsLowercase ? 0.45 : 0.6)
				: voiceCompatible

		if (openingSameAsPrev) {
			const gapMs = Math.max(0, samplesToStartMs(firstSent.loSample) - prevTurn.endMs)
			const mergedSpanMs = Math.max(0, samplesToEndMs(firstSent.hiSample) - prevTurn.startMs)
			const prevSize = countCjkAndWords(prevTurn.text)
			const prevUnderMergeCap =
				prevTurn.durationSec < 32 &&
				mergedSpanMs <= AUTH_DEFAULT_MAX_SEGMENT_MS &&
				prevSize.cjk < 240 &&
				prevSize.words < 105
			if (
				(prevTurn.isOpen &&
					gapMs <= AUTH_PREV_STITCH_MAX_GAP_MS &&
					mergedSpanMs <= AUTH_DEFAULT_MAX_SEGMENT_MS) ||
				(startsLowercase && gapMs < 3_500 && mergedSpanMs <= AUTH_DEFAULT_MAX_SEGMENT_MS)
			) {
				// Stitch open mid-sentence tail or lowercase continuation ONLY across short contiguous gaps
				mergesIntoPrev = true
			} else if (verdict && verdict.mergePrev !== null) {
				mergesIntoPrev = verdict.mergePrev >= 0.55 && prevUnderMergeCap && gapMs < 4_000
			} else {
				mergesIntoPrev =
					prevTurn.durationSec < 22 &&
					mergedSpanMs <= AUTH_DEFAULT_MAX_SEGMENT_MS &&
					prevSize.cjk < 160 &&
					prevSize.words < 70 &&
					gapMs < 1_500
			}
		}
	}

	// 2. Partition `sentences` into contiguous semantic/speaker groups
	interface SentenceGroup {
		sentences: AuthoritativeSentence[]
		attachesToPrev: boolean
		splitReasonFromPrev: 'none' | 'spk' | 'para' | 'cap'
	}

	const groups: SentenceGroup[] = []
	let curGroup: SentenceGroup = {
		sentences: [sentences[0]!],
		attachesToPrev: mergesIntoPrev,
		splitReasonFromPrev: 'none',
	}

	for (let i = 0; i < sentences.length - 1; i++) {
		const left = sentences[i]!
		const right = sentences[i + 1]!
		const bVerdict = boundaryMap.get(i)

		// Compute accumulated size/duration of current group (including prevTurn if attaching!)
		const groupText = joinSentenceTexts(curGroup.sentences.map((s) => s.text))
		const combinedText =
			curGroup.attachesToPrev && prevTurn ? `${prevTurn.text} ${groupText}` : groupText
		const curTextLen = combinedText.length
		const curStartMs =
			curGroup.attachesToPrev && prevTurn
				? prevTurn.startMs
				: samplesToStartMs(curGroup.sentences[0]!.loSample)
		const curEndMs = samplesToEndMs(left.hiSample)
		const curDurSec = Math.max(0, (curEndMs - curStartMs) / 1000)

		const maiChanged =
			left.maiSpeaker !== null && right.maiSpeaker !== null && left.maiSpeaker !== right.maiSpeaker
		const leftVoice = diarEnabledForTrack
			? dominantVoiceForSpan(left.loSample, left.hiSample, diarSnapshot)
			: null
		const rightVoice = diarEnabledForTrack
			? dominantVoiceForSpan(right.loSample, right.hiSample, diarSnapshot)
			: null
		const diarChanged = Boolean(leftVoice && rightVoice && leftVoice !== rightVoice)
		const rightStartsLowercase = LOWERCASE_CONT_RE.test(right.text.trim())

		let splitReason: 'none' | 'spk' | 'para' | 'cap' = 'none'

		// Rule A: Speaker switch ALWAYS splits cleanly
		if (bVerdict) {
			if (bVerdict.choice === 'spk' || bVerdict.probabilities.spk >= 0.55) {
				splitReason = 'spk'
			}
		} else if (verdict) {
			if (verdict.hasSpeakerSwitch >= 0.65 && (maiChanged || diarChanged)) {
				splitReason = 'spk'
			}
		} else if (maiChanged || diarChanged) {
			splitReason = 'spk'
		}

		// Rule B: Topic paragraph shift splits ONLY on sentence boundary, NEVER on a lowercase continuation,
		// and ONLY once the current paragraph meets ~20s / 55 words / 120 CJK chars.
		if (
			splitReason === 'none' &&
			left.endsSentence &&
			!rightStartsLowercase &&
			bVerdict &&
			(bVerdict.choice === 'para' || bVerdict.probabilities.para >= 0.55) &&
			meetsParagraphSize(
				combinedText,
				curDurSec,
				minParagraphChars,
				minParagraphWords,
				minParagraphSec,
			)
		) {
			splitReason = 'para'
		}

		// Rule C: Readability ceiling splits on sentence boundary (never lowercase continuation)
		if (
			splitReason === 'none' &&
			left.endsSentence &&
			!rightStartsLowercase &&
			(curDurSec >= maxSegmentSec || curTextLen >= maxSegmentChars)
		) {
			splitReason = 'cap'
		}

		if (splitReason !== 'none') {
			groups.push(curGroup)
			curGroup = {
				sentences: [right],
				attachesToPrev: false,
				splitReasonFromPrev: splitReason,
			}
		} else {
			curGroup.sentences.push(right)
		}
	}
	groups.push(curGroup)

	// 3. Determine whether the final sentence of the window leaves an open mid-sentence tail
	const lastSentence = sentences[sentences.length - 1]!
	const windowTailOpen =
		!isEndFlush && (!lastSentence.endsSentence || (verdict !== null && verdict.tailComplete < 0.35))

	// 4. Materialize `appendToPrev` and `newSegments`
	let appendToPrev: AuthoritativePrevAppend | null = null
	const newSegments: AuthoritativeSegment[] = []
	let lastSegmentVoice: string | null = prevTurn?.voice ?? null

	for (let gIdx = 0; gIdx < groups.length; gIdx++) {
		const grp = groups[gIdx]!
		const isLastGroup = gIdx === groups.length - 1
		let pieces: string[] = []
		const times: SampleSpan[] = []
		for (const s of grp.sentences) {
			pieces = concatPieceStreams(pieces, s.pieces)
			for (const t of s.times) times.push(t)
		}
		const segText = normalizePieceJoin(pieces)
		if (!segText) continue
		const loSample = grp.sentences[0]!.loSample
		const hiSample = grp.sentences[grp.sentences.length - 1]!.hiSample
		const startMs = samplesToStartMs(loSample)
		const endMs = Math.max(startMs, samplesToEndMs(hiSample))
		const segOpen = isLastGroup && windowTailOpen

		if (grp.attachesToPrev && prevTurn) {
			const mergedText = stitchContinuationText(prevTurn.text, segText)
			const closedPrev = !segOpen
			appendToPrev = {
				turnId: prevTurn.turnId,
				clipKey: prevTurn.clipKey,
				pieces,
				times,
				text: segText,
				mergedText,
				hiSample,
				endMs,
				closedPrev,
				needsCleanup: shouldRunLiteralCleanup({
					text: mergedText,
					isOpenTail: !closedPrev,
					disfluencyScore: verdict?.disfluencyScore ?? null,
					homophoneErr: verdict?.homophoneErr ?? null,
					isNoiseOnly: verdict?.isNoiseOnly ?? null,
				}),
			}
			lastSegmentVoice = prevTurn.voice
			continue
		}

		const likelySameAsPrevForVoice =
			openingSameAsPrev ||
			Boolean(verdict && verdict.sameSpeakerAsPrev !== null && verdict.sameSpeakerAsPrev >= 0.5)
		const anchorToPrevVoice =
			(gIdx === 0 && !grp.attachesToPrev && Boolean(prevTurn?.voice) && likelySameAsPrevForVoice) ||
			(gIdx > 0 && grp.splitReasonFromPrev !== 'spk' && Boolean(lastSegmentVoice))

		const forcedSwitchFromPrev =
			grp.splitReasonFromPrev === 'spk' ||
			(gIdx === 0 &&
				!grp.attachesToPrev &&
				Boolean(prevTurn?.voice) &&
				Boolean(verdict && verdict.sameSpeakerAsPrev !== null && verdict.sameSpeakerAsPrev < 0.35))

		const voiceRes = resolveSegmentVoice({
			loSample,
			hiSample,
			diarSnapshot,
			diarEnabledForTrack,
			track,
			mode,
			prevSegmentVoice: lastSegmentVoice,
			forcedSpeakerSwitchFromPrev: forcedSwitchFromPrev,
			anchorToPrevVoice,
		})
		lastSegmentVoice = voiceRes.voice

		// Capitalize leading lowercase English letter on a standalone new turn (e.g. MAI-2.5 emitted "we had GPT-3...")
		if (pieces.length > 0 && /^[a-z]/.test(pieces[0]!)) {
			pieces[0] = pieces[0]![0]!.toUpperCase() + pieces[0]!.slice(1)
		}
		const finalSegText = normalizePieceJoin(pieces)
		const domMai = grp.sentences[grp.sentences.length - 1]?.maiSpeaker ?? null
		newSegments.push({
			pieces,
			times,
			text: finalSegText,
			loSample,
			hiSample,
			startMs,
			endMs,
			voice: voiceRes.voice,
			...(voiceRes.speakerOverride ? { speakerOverride: voiceRes.speakerOverride } : {}),
			maiSpeaker: domMai,
			isOpen: segOpen,
			needsCleanup: shouldRunLiteralCleanup({
				text: finalSegText,
				isOpenTail: segOpen,
				disfluencyScore: verdict?.disfluencyScore ?? null,
				homophoneErr: verdict?.homophoneErr ?? null,
				isNoiseOnly: verdict?.isNoiseOnly ?? null,
			}),
			overlap: voiceRes.overlap,
		})
	}

	return {
		droppedAsNoise: false,
		appendToPrev,
		newSegments,
	}
}
