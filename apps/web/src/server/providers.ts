import { readFileSync } from 'node:fs'
import WebSocket from 'ws'
import type { AudioTrack, ReasoningEffort } from '../shared/types.ts'
import { estimateTokenCount, type LlmTokenUsage, parseOpenAiUsage } from './usageStats.ts'
import { readWavDurationMs } from './wavWriter.ts'

export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
export const DEFAULT_GEMINI_STREAMING_MODEL = 'gemini-transcribe-live-1'
export const DEFAULT_GEMINI_BATCH_MODEL = 'gemini-transcribe-1'
export const GEMINI_BATCH_DIARIZATION_MAX_MS = 15 * 60 * 1000
export const DEFAULT_MAI_STREAMING_DEPLOYMENT = ''
export const DEFAULT_MAI_FAST_MODEL = ''
export const DEFAULT_KIWY_BASE_URL = 'http://127.0.0.1:37070/v1'
export const DEFAULT_KIWY_STT_MODEL = 'stt/default'

const BLOCKED_GATEWAY_HOSTS = new Set(['0.0.0.0', 'metadata.google.internal', 'metadata.goog'])

export function isValidLarkyGatewayUrl(rawUrl: string): boolean {
	const trimmed = rawUrl.trim()
	if (!trimmed) return false
	let url: URL
	try {
		url = new URL(trimmed)
	} catch {
		return false
	}
	if (url.username || url.password || url.search || url.hash) return false
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
	if (
		!host ||
		BLOCKED_GATEWAY_HOSTS.has(host) ||
		host.startsWith('169.254.') ||
		host.startsWith('::ffff:a9fe:') ||
		host.startsWith('fe80:') ||
		host === 'fd00:ec2::254'
	) {
		return false
	}
	if (url.protocol === 'https:') return true
	if (url.protocol === 'http:') {
		return host === '127.0.0.1' || host === 'localhost' || host === '::1'
	}
	return false
}

export function buildLarkyMaiBatchUrl(baseUrl: string): string {
	return `${baseUrl.trim().replace(/\/+$/, '')}/speechtotext/transcriptions:transcribe?api-version=2025-10-15`
}

export function buildLarkyMaiRealtimeWsUrl(baseUrl: string): string {
	const clean = baseUrl
		.trim()
		.replace(/\/+$/, '')
		.replace(/^https:/i, 'wss:')
		.replace(/^http:/i, 'ws:')
	return `${clean}/mai/v1/realtime?intent=transcription`
}

export interface SttTurnSignal {
	type: 'turn_start' | 'eager' | 'resumed' | 'turn_end' | 'backchannel' | 'third_party'
	atMs: number
	pEot?: number
	pSpeak?: number
}

export function normalizeGeminiModelName(model: string): string {
	const cleaned = model.trim()
	if (!cleaned) return `models/${DEFAULT_GEMINI_STREAMING_MODEL}`
	return cleaned.startsWith('models/') ? cleaned : `models/${cleaned}`
}

export function buildGeminiLiveWsUrl(baseUrl: string, apiKey: string): string {
	let parsed: URL
	try {
		parsed = new URL(baseUrl.trim() || DEFAULT_GEMINI_API_BASE_URL)
	} catch {
		throw new Error(`Invalid Gemini API base URL: ${baseUrl}`)
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw new Error(`Unsupported Gemini API protocol: ${parsed.protocol}`)
	}
	const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
	return `${wsProtocol}//${parsed.host}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`
}

export function parseDurationToMs(duration?: string): number {
	if (!duration) return 0
	const match = /^(\d+(?:\.\d+)?)s$/i.exec(duration.trim())
	if (!match?.[1]) return 0
	return Math.round(Number(match[1]) * 1000)
}

interface GeminiWordAnnotation {
	type?: string
	text?: string
	speaker?: string
	start_offset?: string
	end_offset?: string
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/
const CJK_INTER_SPACE_RE =
	/(?<=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])[ \t]+(?=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])/g
const CJK_BEFORE_PUNCT_SPACE_RE = /[ \t]+(?=[，。！？、；：）》」』】])/g
const CJK_AFTER_OPEN_SPACE_RE = /(?<=[，。！？、；：（《「『【])[ \t]+/g

export function normalizeCjkSpacing(text: string): string {
	return text
		.replace(CJK_INTER_SPACE_RE, '')
		.replace(CJK_BEFORE_PUNCT_SPACE_RE, '')
		.replace(CJK_AFTER_OPEN_SPACE_RE, '')
}

function joinTranscriptWords(words: string[]): string {
	let out = ''
	for (const raw of words) {
		const token = raw.trim()
		if (!token) continue
		if (!out) {
			out = token
			continue
		}
		const prevChar = out[out.length - 1] ?? ''
		const nextChar = token[0] ?? ''
		const needsSpace =
			!CJK_CHAR_RE.test(prevChar) && !CJK_CHAR_RE.test(nextChar) && !/^[,.;:!?)]/.test(token)
		out += needsSpace ? ` ${token}` : token
	}
	return normalizeCjkSpacing(out.trim())
}

export function groupWordAnnotations(words: GeminiWordAnnotation[]): FastTranscribedPhrase[] {
	const speakerMap = new Map<string, number>()
	const resolveSpeaker = (label?: string): number => {
		const cleaned = (label ?? '').trim()
		if (!cleaned) return 0
		const numMatch = /(\d+)$/.exec(cleaned)
		if (numMatch?.[1]) {
			const idx = Number(numMatch[1])
			return idx > 0 ? idx - 1 : 0
		}
		const existing = speakerMap.get(cleaned)
		if (existing !== undefined) return existing
		const assigned = speakerMap.size
		speakerMap.set(cleaned, assigned)
		return assigned
	}

	const phrases: FastTranscribedPhrase[] = []
	let currentSpeaker = 0
	let currentStartMs = 0
	let currentEndMs = 0
	let currentTokens: string[] = []

	const flush = () => {
		const text = joinTranscriptWords(currentTokens)
		if (text) {
			phrases.push({
				speaker: currentSpeaker,
				locale: CJK_CHAR_RE.test(text) ? 'zh' : 'en',
				offsetMs: currentStartMs,
				durationMs: Math.max(0, currentEndMs - currentStartMs),
				text,
			})
		}
		currentTokens = []
	}

	for (const word of words) {
		const token = (word.text ?? '').trim()
		if (!token) continue
		const speaker = resolveSpeaker(word.speaker)
		const startMs = parseDurationToMs(word.start_offset)
		const endMs = Math.max(startMs, parseDurationToMs(word.end_offset))
		const gapMs = currentTokens.length > 0 && startMs > 0 ? startMs - currentEndMs : 0

		if (currentTokens.length > 0 && (speaker !== currentSpeaker || gapMs > 1500)) {
			flush()
		}

		if (currentTokens.length === 0) {
			currentSpeaker = speaker
			currentStartMs = startMs
		}
		currentEndMs = Math.max(currentEndMs, endMs)
		currentTokens.push(token)
	}
	flush()
	return phrases
}

export interface SttCapabilities {
	supportsStreaming: boolean
	supportsDiarization: boolean
	supportsHotwords: boolean
	supportedLanguages: string[]
}

export interface SttTranscriptEvent {
	type: 'interim' | 'final' | 'error'
	track: AudioTrack
	speakerLabel: string
	text: string
	confirmedText?: string
	hypothesisText?: string
	startMs: number
	endMs: number
	message?: string
}

export interface SttSpeakerSplitOptions {
	reason: 'speaker_change'
	atMs?: number
	fromSpeakerLabel?: string
	nextSpeakerLabel?: string
}

export interface SttStreamSession {
	pushPcm(track: AudioTrack, pcm16: Int16Array, timestampMs: number): void
	commit(): void
	notifyTurnSignal?(signal: SttTurnSignal): void
	forceSplit?(options: SttSpeakerSplitOptions): void
	setSpeakerLabel?(label: string): void
	updateHotwords?(hotwords: string[]): void
	close(): Promise<void>
}

export interface FastTranscribedPhrase {
	speaker: number
	locale: string
	offsetMs: number
	durationMs: number
	text: string
}

export interface SttCloseInfo {
	code: number
	reason: string
	intentional: boolean
}

export interface SttProvider {
	readonly id: string
	readonly modelName?: string
	readonly capabilities: SttCapabilities
	createStreamSession(options: {
		track: AudioTrack
		language?: string
		hotwords?: string[]
		onEvent: (event: SttTranscriptEvent) => void
		onClose?: (info: SttCloseInfo) => void
	}): Promise<SttStreamSession>
	transcribeFile?(options: {
		wavPath: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]>
	probeConnection?(): Promise<{ ok: boolean; latencyMs: number; message: string }>
}

export interface LlmToolDefinition {
	name: string
	description: string
	parameters: Record<string, unknown>
}

export interface LlmToolCall {
	id: string
	name: string
	arguments: Record<string, unknown>
}

export interface LlmProvider {
	readonly id: string
	readonly modelName?: string
	generateText(options: {
		systemPrompt: string
		userPrompt: string
		reasoningEffort?: ReasoningEffort
		signal?: AbortSignal
		onUsage?: (usage: LlmTokenUsage) => void
	}): Promise<string>
	generateWithTools(options: {
		systemPrompt: string
		userPrompt: string
		tools: readonly LlmToolDefinition[]
		reasoningEffort?: ReasoningEffort
		maxSteps?: number
		executeTool: (call: LlmToolCall) => Promise<unknown>
		onUsage?: (usage: LlmTokenUsage) => void
	}): Promise<{ text: string; toolCalls: LlmToolCall[] }>
	probeConnection?(): Promise<{ ok: boolean; latencyMs: number; message: string }>
}

const MAX_HYPOTHESIS_OVERLAP = 80
const TRAILING_PUNCT_RE = /^[，。！？、；：,.!?;:)\]}”’》」』]/
const TRAILING_NO_SPACE_RE = /[\s\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff（([{"“‘《「『]$/

const ASCII_WORD_CHAR_RE = /[A-Za-z0-9]/

export function dedupeHypothesis(confirmed: string, hypothesis: string): string {
	if (!confirmed || !hypothesis) return hypothesis
	const limit = Math.min(confirmed.length, hypothesis.length, MAX_HYPOTHESIS_OVERLAP)
	for (let length = limit; length > 0; length--) {
		const overlap = hypothesis.slice(0, length)
		if (!confirmed.endsWith(overlap)) continue

		// Never eat letters across an incomplete ASCII word boundary (e.g. "makes" + "sense" -> "makes ense")
		const leftIdx = confirmed.length - length
		const prevChar = leftIdx > 0 ? (confirmed[leftIdx - 1] ?? '') : ''
		const firstOverlapChar = overlap[0] ?? ''
		if (
			prevChar &&
			ASCII_WORD_CHAR_RE.test(prevChar) &&
			ASCII_WORD_CHAR_RE.test(firstOverlapChar)
		) {
			continue
		}
		const lastOverlapChar = overlap[length - 1] ?? ''
		const nextChar = length < hypothesis.length ? (hypothesis[length] ?? '') : ''
		if (nextChar && ASCII_WORD_CHAR_RE.test(lastOverlapChar) && ASCII_WORD_CHAR_RE.test(nextChar)) {
			continue
		}
		// Avoid eating a single stray CJK character across unrelated consecutive phrases
		if (length === 1 && CJK_CHAR_RE.test(firstOverlapChar) && hypothesis.length > 1) {
			continue
		}
		return hypothesis.slice(length)
	}
	return hypothesis
}

export function joinTranscriptSegment(prefix: string, addition: string): string {
	const cleaned = normalizeCjkSpacing(addition.trim())
	const base = normalizeCjkSpacing(prefix)
	if (!cleaned) return base
	if (!base) return cleaned
	if (cleaned.startsWith(base)) return cleaned

	const tail = dedupeHypothesis(base, cleaned)
	if (!tail) return base

	const firstChar = tail[0] ?? ''
	const needsSpace =
		!TRAILING_NO_SPACE_RE.test(base) &&
		!CJK_CHAR_RE.test(firstChar) &&
		!TRAILING_PUNCT_RE.test(tail) &&
		!/^\s/.test(tail)
	return normalizeCjkSpacing(needsSpace ? `${base} ${tail}` : `${base}${tail}`)
}

const ABBREV_BEFORE_DOT_RE =
	/(?:^|[\s([{"'“‘])(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|No|Inc|Ltd|Corp|U\.S|U\.K|[A-Z])$/i
const CLOSING_TRAIL_RE = /^[)"'\]}”’》」』】]/

export function weightedTranscriptLength(text: string): number {
	let score = 0
	for (const ch of text) {
		score += CJK_CHAR_RE.test(ch) ? 2.5 : 1
	}
	return score
}

function findSentenceBoundaryEnds(cleaned: string): number[] {
	const boundaries: number[] = []
	let i = 0
	while (i < cleaned.length) {
		const ch = cleaned[i] ?? ''
		const isCjkTerm = ch === '。' || ch === '！' || ch === '？'
		const isLatinTerm = ch === '.' || ch === '!' || ch === '?'
		if (!isCjkTerm && !isLatinTerm) {
			i += 1
			continue
		}

		let end = i + 1
		while (end < cleaned.length && /[。！？.!?…]/.test(cleaned[end] ?? '')) {
			end += 1
		}
		while (end < cleaned.length && CLOSING_TRAIL_RE.test(cleaned[end] ?? '')) {
			end += 1
		}

		if (isCjkTerm) {
			boundaries.push(end)
			i = end
			continue
		}

		const after = cleaned[end] ?? ''
		const atEndOrSpace = end >= cleaned.length || /\s/.test(after) || CJK_CHAR_RE.test(after)
		const before = cleaned.slice(0, i)
		const isEllipsis = end - i >= 2 && cleaned.slice(i, i + 2) === '..'
		if (atEndOrSpace && (ch !== '.' || isEllipsis || !ABBREV_BEFORE_DOT_RE.test(before))) {
			boundaries.push(end)
		}
		i = end
	}
	return boundaries
}

export function splitAtSentenceBoundary(
	text: string,
): { head: string; tail: string; sentenceCount: number } | null {
	const cleaned = normalizeCjkSpacing(text).trim()
	if (!cleaned) return null

	const boundaries = findSentenceBoundaryEnds(cleaned)
	const lastBoundary = boundaries[boundaries.length - 1] ?? -1
	if (lastBoundary <= 0) return null
	const head = cleaned.slice(0, lastBoundary).trim()
	const tail = cleaned.slice(lastBoundary).trim()
	return head ? { head, tail, sentenceCount: boundaries.length } : null
}

function splitAtSentenceBoundaryNearOffset(
	text: string,
	targetOffset: number,
	maxDistance?: number,
): { head: string; tail: string } | null {
	const cleaned = normalizeCjkSpacing(text).trim()
	if (!cleaned) return null
	const boundaries = findSentenceBoundaryEnds(cleaned)
	if (boundaries.length === 0) return null
	let bestIdx = boundaries[0] ?? 0
	let bestDist = Math.abs(bestIdx - targetOffset)
	for (let k = 1; k < boundaries.length; k += 1) {
		const idx = boundaries[k] ?? 0
		const dist = Math.abs(idx - targetOffset)
		if (dist < bestDist) {
			bestDist = dist
			bestIdx = idx
		}
	}
	if (maxDistance !== undefined && bestDist > maxDistance) return null
	const head = cleaned.slice(0, bestIdx).trim()
	const tail = cleaned.slice(bestIdx).trim()
	return head ? { head, tail } : null
}

export function endsWithSentenceBoundary(text: string): boolean {
	const split = splitAtSentenceBoundary(text)
	return Boolean(split && split.tail.length === 0)
}

export function splitAtClauseBoundary(text: string): { head: string; tail: string } | null {
	const cleaned = normalizeCjkSpacing(text).trim()
	if (!cleaned) return null
	const minIdx = Math.floor(cleaned.length * 0.4)
	for (let i = cleaned.length - 1; i >= minIdx; i--) {
		const ch = cleaned[i] ?? ''
		if (ch === '，' || ch === '；' || ch === '、') {
			return { head: cleaned.slice(0, i + 1).trim(), tail: cleaned.slice(i + 1).trim() }
		}
		if (
			(ch === ',' || ch === ';') &&
			(i + 1 >= cleaned.length || /\s/.test(cleaned[i + 1] ?? ''))
		) {
			return { head: cleaned.slice(0, i + 1).trim(), tail: cleaned.slice(i + 1).trim() }
		}
	}
	return null
}

interface CanonicalUnit {
	key: string
	start: number
	end: number
}

function toCanonicalUnits(text: string): CanonicalUnit[] {
	const units: CanonicalUnit[] = []
	let i = 0
	while (i < text.length) {
		const ch = text[i] ?? ''
		if (/[A-Za-z0-9]/.test(ch)) {
			const start = i
			while (i < text.length && /[A-Za-z0-9]/.test(text[i] ?? '')) i += 1
			units.push({ key: text.slice(start, i).toLowerCase(), start, end: i })
			continue
		}
		if (CJK_CHAR_RE.test(ch)) {
			units.push({ key: ch, start: i, end: i + 1 })
		}
		i += 1
	}
	return units
}

function alignCanonicalUnits(
	pUnits: readonly CanonicalUnit[],
	iUnits: readonly CanonicalUnit[],
	pStart: number,
	iStart: number,
): { matched: number; pEnd: number; iEnd: number } {
	let pi = pStart
	let ii = iStart
	let matched = 0
	const maxSkip = 4

	while (pi < pUnits.length && ii < iUnits.length) {
		if (pUnits[pi]?.key === iUnits[ii]?.key) {
			matched += 1
			pi += 1
			ii += 1
			continue
		}

		// Tolerate small Gemini revisions (e.g. inserted "the", dropped filler, comma rewrite)
		// by finding the closest recovery anchor with 2 consecutive matching units.
		let recovered = false
		for (let dist = 1; dist <= maxSkip * 2 && !recovered; dist += 1) {
			for (let dp = 0; dp <= Math.min(maxSkip, dist); dp += 1) {
				const di = dist - dp
				if (di > maxSkip) continue
				const np = pi + dp
				const ni = ii + di
				if (np >= pUnits.length || ni >= iUnits.length) continue
				if (pUnits[np]?.key !== iUnits[ni]?.key) continue
				const nextPairOk =
					np + 1 < pUnits.length &&
					ni + 1 < iUnits.length &&
					pUnits[np + 1]?.key === iUnits[ni + 1]?.key
				const atEndOk = np + 1 >= pUnits.length && ni + 1 >= iUnits.length
				if (nextPairOk || atEndOk) {
					pi = np
					ii = ni
					recovered = true
					break
				}
			}
		}
		if (!recovered) break
	}

	return { matched, pEnd: pi, iEnd: ii }
}

function sliceAfterCanonicalIndex(
	text: string,
	iUnits: readonly CanonicalUnit[],
	iEnd: number,
): string {
	if (iEnd >= iUnits.length) return ''
	let idx = iEnd
	const pos = iUnits[idx]?.start ?? text.length
	// Never split in the middle of an English contraction (e.g. "It's")
	if (idx > 0 && pos > 0 && (text[pos - 1] === "'" || text[pos - 1] === '’')) {
		idx -= 1
	}
	return text.slice(iUnits[idx]?.start ?? text.length).trim()
}

export function stripGraduatedPrefix(
	graduatedPrefix: string,
	incoming: string,
	minOverlapUnits = 4,
): string {
	const cleaned = normalizeCjkSpacing(incoming).trim()
	const prefix = normalizeCjkSpacing(graduatedPrefix).trim()
	if (!prefix || !cleaned) return cleaned
	if (cleaned === prefix || prefix.endsWith(cleaned)) return ''
	if (cleaned.startsWith(prefix)) return cleaned.slice(prefix.length).trim()

	const pUnits = toCanonicalUnits(prefix)
	const iUnits = toCanonicalUnits(cleaned)
	if (pUnits.length > 0 && iUnits.length > 0) {
		const i0 = iUnits[0]?.key
		const i1 = iUnits[1]?.key

		// 1. Align from the start of incoming against any matching anchor inside prefix
		//    (covers full prefix repeats with punctuation/word/tail edits, AND suffix overlaps).
		const candidateStarts = new Set<number>([0])
		for (let pIdx = 0; pIdx < pUnits.length; pIdx += 1) {
			if (pUnits[pIdx]?.key !== i0) continue
			if (!i1 || pUnits[pIdx + 1]?.key === i1 || pUnits[pIdx + 2]?.key === i1) {
				candidateStarts.add(pIdx)
			}
		}

		let best = { matched: 0, pStart: 0, pEnd: 0, iEnd: 0 }
		for (const pStart of candidateStarts) {
			const res = alignCanonicalUnits(pUnits, iUnits, pStart, 0)
			if (res.matched > best.matched || (res.matched === best.matched && res.iEnd > best.iEnd)) {
				best = { ...res, pStart }
			}
		}

		if (
			best.iEnd >= iUnits.length &&
			best.matched >= Math.max(1, Math.ceil(iUnits.length * 0.8)) &&
			(iUnits.length >= minOverlapUnits || (iUnits.length >= 2 && best.pEnd >= pUnits.length))
		) {
			return ''
		}

		const isPrefixPrefixMatch =
			best.matched >= minOverlapUnits ||
			(best.pStart === 0 && best.matched === pUnits.length && best.iEnd === best.matched)
		if (isPrefixPrefixMatch && best.iEnd > 0) {
			return sliceAfterCanonicalIndex(cleaned, iUnits, best.iEnd)
		}

		// 2. Mid-string containment: if a substantial graduated segment (>= 8 units)
		//    reappears inside a back-filled incoming update, trim through its end.
		if (pUnits.length >= 8 && iUnits.length >= pUnits.length) {
			const p0 = pUnits[0]?.key
			const p1 = pUnits[1]?.key
			for (let iStart = 1; iStart <= iUnits.length - 6; iStart += 1) {
				if (iUnits[iStart]?.key !== p0) continue
				if (p1 && iUnits[iStart + 1]?.key !== p1 && iUnits[iStart + 2]?.key !== p1) continue
				const res = alignCanonicalUnits(pUnits, iUnits, 0, iStart)
				if (res.matched >= Math.ceil(pUnits.length * 0.8)) {
					return sliceAfterCanonicalIndex(cleaned, iUnits, res.iEnd)
				}
			}
		}
	}

	if (prefix.length >= 10) {
		const anchor = prefix.slice(-Math.min(28, prefix.length))
		const idx = cleaned.indexOf(anchor)
		if (idx >= 0) {
			return cleaned.slice(idx + anchor.length).trim()
		}
	}
	return dedupeHypothesis(prefix, cleaned).trim()
}

export function trimConsumedHypothesis(
	committed: string,
	delta: string,
	hypothesis: string,
): string {
	const hyp = hypothesis.trim()
	if (!hyp) return ''

	const exactTrimmed = dedupeHypothesis(committed, hyp).trim()
	if (exactTrimmed.length < hyp.length) {
		return exactTrimmed
	}

	const deltaUnits = toCanonicalUnits(delta)
	if (deltaUnits.length === 0) {
		return hyp.replace(TRAILING_PUNCT_RE, '').trim() || hyp
	}

	const committedTail = committed.slice(-80)
	const canonicalTrimmed = stripGraduatedPrefix(committedTail, hyp, 1).trim()
	if (canonicalTrimmed.length < hyp.length) {
		return canonicalTrimmed
	}

	const hypUnits = toCanonicalUnits(hyp)
	if (deltaUnits.length >= hypUnits.length) {
		return ''
	}
	return hyp
}

export class SilenceSegmenter {
	private silentSamples = 0
	private speechSamples = 0
	private hasSpeech = false
	private readonly silenceThresholdSamples: number
	private readonly amplitudeThreshold: number
	private readonly maxSpeechSamples: number

	constructor(sampleRate = 16000, silenceMs = 900, amplitudeThreshold = 380, maxSpeechMs = 15_000) {
		this.silenceThresholdSamples = Math.floor((sampleRate * silenceMs) / 1000)
		this.amplitudeThreshold = amplitudeThreshold
		this.maxSpeechSamples = Math.floor((sampleRate * maxSpeechMs) / 1000)
	}

	push(pcm16: Int16Array): boolean {
		let maxAmp = 0
		for (let i = 0; i < pcm16.length; i++) {
			const amp = Math.abs(pcm16[i] ?? 0)
			if (amp > maxAmp) maxAmp = amp
		}
		if (maxAmp >= this.amplitudeThreshold) {
			this.hasSpeech = true
			this.silentSamples = 0
			this.speechSamples += pcm16.length
			if (this.maxSpeechSamples > 0 && this.speechSamples >= this.maxSpeechSamples) {
				this.hasSpeech = false
				this.silentSamples = 0
				this.speechSamples = 0
				return true
			}
			return false
		}
		if (!this.hasSpeech) return false
		this.silentSamples += pcm16.length
		this.speechSamples += pcm16.length
		if (this.silentSamples >= this.silenceThresholdSamples) {
			this.hasSpeech = false
			this.silentSamples = 0
			this.speechSamples = 0
			return true
		}
		return false
	}
}

interface LiveParagraphTrackerOptions {
	track: AudioTrack
	onEvent: (event: SttTranscriptEvent) => void
	sentenceSettleMs: number
	sentenceRecentGraceMs: number
	minParagraphChars: number
	hardParagraphChars: number
	longPauseMs: number
	maxParagraphMs: number
	amplitudeThreshold: number
	flushGraceMs: number
	drainMinMs?: number
	drainMaxMs?: number
	drainQuietMs?: number
	initialSttLagMs?: number
	sendExplicitCommit: () => void
}

interface PendingCut {
	kind: 'turn_end' | 'speaker_change'
	cutAtMs: number
	armedAtAudioMs: number
	fromSpeakerLabel?: string
	nextSpeakerLabel?: string
	lastTextActivityAudioMs: number
}

interface GraduationMeta {
	speakerOverride?: string
	maxEndMs?: number
	nextSpeakerLabel?: string
	nextMinStartMs?: number
}

function createLiveParagraphTracker(opts: LiveParagraphTrackerOptions) {
	const drainMinMs = Math.max(0, opts.drainMinMs ?? 350)
	const drainMaxMs = Math.max(drainMinMs, opts.drainMaxMs ?? 1600)
	const drainQuietMs = Math.max(0, opts.drainQuietMs ?? 450)
	let estimatedSttLagMs = Math.max(250, Math.min(2600, opts.initialSttLagMs ?? 900))
	let lastStartMs = 0
	let paragraphStartMs: number | null = null
	let speechStartMs: number | null = null
	let utteranceSpeechOnsetMs = 0
	let awaitingFirstTextForOnset = false
	let lastSpeechEndMs = 0
	let latestTimestampMs = 0
	let lastTextUpdateAudioMs = 0
	let committedText = ''
	const committedSpans: Array<{ chars: number; estAudioMs: number }> = []
	let hypothesisText = ''
	let graduatedPrefix = ''
	const recentEmittedTurns: string[] = []
	let periodCandidateHead = ''
	let periodFirstSeenAtMs: number | null = null
	let periodLastExtendedAtMs = 0
	let atdActive = false
	let atdSpeaking = false
	let hasSpeechInParagraph = false
	let speechMsInParagraph = 0
	let silentMsSinceSpeech = 0
	let pendingCommitFlush = false
	let pendingCut: PendingCut | null = null
	let flushTimer: ReturnType<typeof setTimeout> | null = null
	let closed = false
	let speakerLabel = opts.track === 'mic' ? '我' : '远端'
	let lastInterimSignature = ''

	const resetCandidateTracking = () => {
		periodCandidateHead = ''
		periodFirstSeenAtMs = null
		periodLastExtendedAtMs = 0
	}

	const recordTextArrival = (addedChars: number, isCommitted: boolean) => {
		lastTextUpdateAudioMs = latestTimestampMs
		if (pendingCut) {
			pendingCut.lastTextActivityAudioMs = latestTimestampMs
		}
		if (awaitingFirstTextForOnset) {
			const obs = latestTimestampMs - utteranceSpeechOnsetMs
			if (obs >= 200 && obs <= 3500) {
				estimatedSttLagMs = Math.max(
					250,
					Math.min(2600, Math.round(estimatedSttLagMs * 0.7 + obs * 0.3)),
				)
			}
			awaitingFirstTextForOnset = false
		}
		const estAudioMs = Math.max(
			lastStartMs,
			Math.min(latestTimestampMs, Math.round(latestTimestampMs - estimatedSttLagMs)),
		)
		if (paragraphStartMs === null) {
			paragraphStartMs =
				speechStartMs !== null && speechStartMs <= latestTimestampMs ? speechStartMs : estAudioMs
		}
		if (isCommitted && addedChars > 0) {
			committedSpans.push({ chars: addedChars, estAudioMs })
		}
	}

	const consumeCommittedSpans = (
		charCount: number,
	): { minMs: number | null; maxMs: number | null } => {
		let remaining = Math.max(0, charCount)
		let minMs: number | null = null
		let maxMs: number | null = null
		while (remaining > 0 && committedSpans.length > 0) {
			const headSpan = committedSpans[0]
			if (!headSpan) break
			minMs = minMs === null ? headSpan.estAudioMs : Math.min(minMs, headSpan.estAudioMs)
			maxMs = maxMs === null ? headSpan.estAudioMs : Math.max(maxMs, headSpan.estAudioMs)
			if (headSpan.chars <= remaining) {
				remaining -= headSpan.chars
				committedSpans.shift()
			} else {
				headSpan.chars -= remaining
				remaining = 0
			}
		}
		return { minMs, maxMs }
	}

	const emitInterim = () => {
		const fullText = joinTranscriptSegment(committedText, hypothesisText)
		if (!fullText) return
		const displayHypothesis =
			committedText && fullText.startsWith(committedText)
				? fullText.slice(committedText.length)
				: hypothesisText
		const sig = `${speakerLabel}\0${committedText}\0${displayHypothesis}`
		if (sig === lastInterimSignature) return
		lastInterimSignature = sig
		const startMs = paragraphStartMs ?? speechStartMs ?? latestTimestampMs
		const endMs = Math.max(startMs, lastSpeechEndMs > 0 ? lastSpeechEndMs : latestTimestampMs)
		opts.onEvent({
			type: 'interim',
			track: opts.track,
			speakerLabel,
			text: fullText,
			confirmedText: committedText,
			hypothesisText: displayHypothesis,
			startMs,
			endMs,
		})
	}

	const stripAgainstRecentEmitted = (text: string, minUnits = 5): string => {
		let current = normalizeCjkSpacing(text).trim()
		for (const prev of recentEmittedTurns) {
			if (!current) break
			current = stripGraduatedPrefix(prev, current, minUnits)
		}
		return current
	}

	const emitGraduatedChunk = (
		head: string,
		remainingCommitted: string,
		remainingHypothesis: string,
		consumedHypothesisText = '',
		meta?: GraduationMeta,
	) => {
		const cleanHead = stripAgainstRecentEmitted(normalizeCjkSpacing(head).trim(), 5)
		const hasRemainder = Boolean(remainingCommitted || remainingHypothesis)
		const consumedSpanChars = remainingCommitted
			? Math.max(0, committedText.length - remainingCommitted.length)
			: committedText.length
		const spanBounds = consumeCommittedSpans(consumedSpanChars)
		if (!remainingCommitted) {
			committedSpans.length = 0
		}

		let startMs =
			spanBounds.minMs !== null
				? Math.min(paragraphStartMs ?? spanBounds.minMs, spanBounds.minMs)
				: (paragraphStartMs ?? speechStartMs ?? lastStartMs)
		if (lastStartMs > 0 && startMs < lastStartMs) {
			startMs = lastStartMs
		}

		const fallbackRawEnd = Math.max(
			startMs,
			lastSpeechEndMs > 0 ? lastSpeechEndMs : latestTimestampMs,
		)
		const totalLen =
			Math.max(1, head.trim().length) + remainingCommitted.length + remainingHypothesis.length
		let endMs: number
		if (hasRemainder) {
			endMs =
				spanBounds.maxMs !== null
					? Math.max(startMs, spanBounds.maxMs)
					: Math.max(
							startMs,
							Math.round(
								startMs + (fallbackRawEnd - startMs) * (head.trim().length / Math.max(1, totalLen)),
							),
						)
		} else {
			endMs =
				spanBounds.maxMs !== null
					? Math.max(startMs, spanBounds.maxMs, lastSpeechEndMs)
					: fallbackRawEnd
		}

		if (meta?.maxEndMs !== undefined) {
			endMs = Math.min(endMs, Math.max(lastStartMs, meta.maxEndMs))
			startMs = Math.min(startMs, endMs)
		}

		const emitSpeaker = meta?.speakerOverride?.trim() || speakerLabel
		committedText = remainingCommitted
		hypothesisText = remainingHypothesis
		lastInterimSignature = ''
		resetCandidateTracking()
		const cleanConsumedHyp = normalizeCjkSpacing(consumedHypothesisText).trim()
		if (cleanConsumedHyp) {
			graduatedPrefix = joinTranscriptSegment(graduatedPrefix, cleanConsumedHyp).slice(-1600)
		}

		if (meta?.nextSpeakerLabel?.trim()) {
			speakerLabel = meta.nextSpeakerLabel.trim()
		}
		if (cleanHead) {
			recentEmittedTurns.push(cleanHead)
			if (recentEmittedTurns.length > 4) recentEmittedTurns.shift()
			opts.onEvent({
				type: 'final',
				track: opts.track,
				speakerLabel: emitSpeaker,
				text: cleanHead,
				startMs,
				endMs,
			})
			lastStartMs = endMs
		}
		if (meta?.nextMinStartMs !== undefined) {
			lastStartMs = Math.max(lastStartMs, meta.nextMinStartMs)
		}

		if (!hasRemainder) {
			paragraphStartMs = null
			speechStartMs = null
			awaitingFirstTextForOnset = false
			lastSpeechEndMs = 0
			hasSpeechInParagraph = false
			speechMsInParagraph = 0
			silentMsSinceSpeech = 0
		} else {
			const nextStart = committedSpans[0]?.estAudioMs ?? endMs
			const boundedStart =
				meta?.nextMinStartMs !== undefined ? Math.max(nextStart, meta.nextMinStartMs) : nextStart
			paragraphStartMs = boundedStart
			speechStartMs = boundedStart
			speechMsInParagraph = Math.min(
				Math.max(0, fallbackRawEnd - endMs),
				Math.round(opts.maxParagraphMs * 0.35),
			)
			silentMsSinceSpeech = 0
		}

		if (hasRemainder) {
			emitInterim()
		}
	}

	const graduateApprovedHead = (targetHead: string, meta?: GraduationMeta) => {
		const cleanTarget = normalizeCjkSpacing(targetHead).trim()
		if (!cleanTarget) return
		if (committedText && (committedText === cleanTarget || committedText.startsWith(cleanTarget))) {
			const remCommitted = committedText.slice(cleanTarget.length).trim()
			emitGraduatedChunk(cleanTarget, remCommitted, hypothesisText, '', meta)
			return
		}
		const hypConsumed = committedText
			? stripGraduatedPrefix(committedText, cleanTarget)
			: cleanTarget
		const remHyp = hypConsumed ? stripGraduatedPrefix(hypConsumed, hypothesisText) : hypothesisText
		emitGraduatedChunk(cleanTarget, '', remHyp, hypConsumed, meta)
	}

	const findPeriodCandidate = (): {
		head: string
		tail: string
		sentenceCount: number
	} | null => {
		const combined = joinTranscriptSegment(committedText, hypothesisText)
		if (!combined) return null
		return splitAtSentenceBoundary(combined)
	}

	const findCutSplitCandidate = (
		cutAtMs: number,
		strictDistance = false,
	): { head: string; tail: string } | null => {
		const combined = joinTranscriptSegment(committedText, hypothesisText).trim()
		if (!combined) return null
		let offset = 0
		let crossedOffset: number | null = null
		for (const span of committedSpans) {
			if (span.estAudioMs > cutAtMs) {
				crossedOffset = offset
				break
			}
			offset += span.chars
		}
		if (crossedOffset !== null && crossedOffset > 0) {
			const near = splitAtSentenceBoundaryNearOffset(
				combined,
				crossedOffset,
				strictDistance ? 50 : undefined,
			)
			if (near) return near
			if (strictDistance) return null
		}
		const candidate = splitAtSentenceBoundary(combined)
		if (candidate && candidate.tail.length > 0) {
			if (strictDistance && candidate.tail.length > 40) return null
			return { head: candidate.head, tail: candidate.tail }
		}
		return null
	}

	const executeCutAtBoundary = (
		cut: PendingCut,
		mode: 'full' | 'head' | 'committed_only',
		splitHead?: string,
	) => {
		const meta: GraduationMeta =
			cut.kind === 'speaker_change'
				? {
						speakerOverride: cut.fromSpeakerLabel || speakerLabel,
						maxEndMs: cut.cutAtMs,
						nextSpeakerLabel: cut.nextSpeakerLabel,
						nextMinStartMs: cut.cutAtMs,
					}
				: {
						maxEndMs: cut.cutAtMs,
					}
		if (mode === 'head' && splitHead) {
			graduateApprovedHead(splitHead, meta)
			return
		}
		if (mode === 'full') {
			const buffered = joinTranscriptSegment(committedText, hypothesisText).trim()
			if (buffered) {
				emitGraduatedChunk(buffered, '', '', hypothesisText, meta)
				return
			}
			if (cut.kind === 'speaker_change' && cut.nextSpeakerLabel?.trim()) {
				speakerLabel = cut.nextSpeakerLabel.trim()
				lastStartMs = Math.max(lastStartMs, cut.cutAtMs)
			}
			return
		}
		// committed_only: graduate confirmed words under previous speaker without emitting tiny 1-word scraps
		if (committedText) {
			emitGraduatedChunk(committedText, '', hypothesisText, '', meta)
			return
		}
		if (
			hypothesisText &&
			(weightedTranscriptLength(hypothesisText) >= 10 || endsWithSentenceBoundary(hypothesisText))
		) {
			emitGraduatedChunk(hypothesisText, '', '', hypothesisText, meta)
			return
		}
		if (cut.kind === 'speaker_change' && cut.nextSpeakerLabel?.trim()) {
			speakerLabel = cut.nextSpeakerLabel.trim()
			lastStartMs = Math.max(lastStartMs, cut.cutAtMs)
			if (hypothesisText) emitInterim()
		}
	}

	const evaluatePendingCut = (nowMs: number): boolean => {
		if (!pendingCut) return false
		const cut = pendingCut
		const elapsedSinceArmed = Math.max(0, nowMs - cut.armedAtAudioMs)
		const elapsedSinceCut = Math.max(0, nowMs - cut.cutAtMs)
		const quietMs = Math.max(0, nowMs - cut.lastTextActivityAudioMs)
		const lagTargetMs = Math.max(drainMinMs, Math.min(drainMaxMs, estimatedSttLagMs))
		const caughtUp = elapsedSinceCut >= lagTargetMs
		const timedOut = elapsedSinceArmed >= drainMaxMs
		const settledQuiet = elapsedSinceCut >= drainMinMs && quietMs >= drainQuietMs
		const effectiveSilenceMs =
			lastSpeechEndMs > 0
				? Math.max(silentMsSinceSpeech, Math.max(0, nowMs - lastSpeechEndMs))
				: silentMsSinceSpeech
		const audioSilent = effectiveSilenceMs >= Math.min(drainQuietMs, 250)
		const buffered = joinTranscriptSegment(committedText, hypothesisText).trim()

		if (!buffered) {
			if (caughtUp || timedOut || settledQuiet) {
				pendingCut = null
				executeCutAtBoundary(cut, 'full')
			}
			return true
		}

		if (cut.kind === 'turn_end') {
			const bufScore = weightedTranscriptLength(buffered)
			if (endsWithSentenceBoundary(buffered) && (bufScore >= 15 || settledQuiet || timedOut)) {
				pendingCut = null
				executeCutAtBoundary(cut, 'full')
				return true
			}
			if (settledQuiet && !atdSpeaking && audioSilent) {
				pendingCut = null
				executeCutAtBoundary(cut, 'full')
				return true
			}
			if (timedOut) {
				const candidate = findPeriodCandidate()
				pendingCut = null
				if (candidate && candidate.tail.length > 0 && audioSilent) {
					executeCutAtBoundary(cut, 'head', candidate.head)
					return true
				}
				if (atdSpeaking || !audioSilent) return false
				executeCutAtBoundary(cut, 'full')
				return true
			}
			return true
		}

		// speaker_change: wait until STT lag catches up or goes quiet so trailing A words stay with A
		if (caughtUp || settledQuiet || timedOut) {
			const cutSplit = findCutSplitCandidate(cut.cutAtMs, !timedOut && !settledQuiet)
			if (cutSplit) {
				pendingCut = null
				executeCutAtBoundary(cut, cutSplit.tail ? 'head' : 'full', cutSplit.head)
				return true
			}
			if (endsWithSentenceBoundary(buffered)) {
				pendingCut = null
				executeCutAtBoundary(cut, 'full')
				return true
			}
			// If caughtUp fired mid-sentence while STT deltas are still arriving, wait for the period or quiet/timeout
			if (!timedOut && !settledQuiet) {
				return true
			}
			pendingCut = null
			executeCutAtBoundary(cut, 'committed_only')
			return true
		}
		return true
	}

	const syncPeriodCandidate = (nowMs: number, eligible: boolean) => {
		const candidate = findPeriodCandidate()
		if (!candidate) {
			periodCandidateHead = ''
			periodFirstSeenAtMs = null
			periodLastExtendedAtMs = 0
			return null
		}
		if (candidate.head !== periodCandidateHead) {
			if (!periodCandidateHead || !candidate.head.startsWith(periodCandidateHead)) {
				periodFirstSeenAtMs = eligible ? nowMs : null
			}
			periodCandidateHead = candidate.head
			periodLastExtendedAtMs = nowMs
		}
		if (eligible && periodFirstSeenAtMs === null) {
			periodFirstSeenAtMs = nowMs
			periodLastExtendedAtMs = nowMs
		}
		return candidate
	}

	const isCandidateSettled = (nowMs: number): boolean => {
		if (periodFirstSeenAtMs === null) return false
		const sinceFirst = nowMs - periodFirstSeenAtMs
		const sinceLast = nowMs - periodLastExtendedAtMs
		return (
			sinceFirst >= opts.sentenceSettleMs &&
			(sinceLast >= opts.sentenceRecentGraceMs || silentMsSinceSpeech >= opts.sentenceRecentGraceMs)
		)
	}

	const evaluateSegmentation = (nowMs: number) => {
		if (closed || pendingCommitFlush) return

		if (pendingCut) {
			const handledOrHolding = evaluatePendingCut(nowMs)
			if (handledOrHolding) {
				// Still allow safety caps below if unpunctuated buffer grows unbounded while waiting
				const bufLen = weightedTranscriptLength(
					joinTranscriptSegment(committedText, hypothesisText),
				)
				if (bufLen < opts.hardParagraphChars && speechMsInParagraph < opts.maxParagraphMs) {
					return
				}
			}
		}

		const buffered = joinTranscriptSegment(committedText, hypothesisText).trim()
		if (!buffered) {
			if (silentMsSinceSpeech >= opts.longPauseMs) {
				hasSpeechInParagraph = false
				silentMsSinceSpeech = 0
			}
			return
		}

		// Backstop 1: true long silence graduates remaining speech without interrupting live WS
		if (silentMsSinceSpeech >= opts.longPauseMs) {
			emitGraduatedChunk(buffered, '', '', hypothesisText)
			return
		}

		const rawCandidate = findPeriodCandidate()
		const headScore = rawCandidate ? weightedTranscriptLength(rawCandidate.head) : 0
		const hasEnoughContext =
			headScore >= opts.minParagraphChars || silentMsSinceSpeech >= opts.sentenceSettleMs
		const candidate = syncPeriodCandidate(nowMs, hasEnoughContext)
		if (candidate) {
			if (headScore >= opts.hardParagraphChars || speechMsInParagraph >= opts.maxParagraphMs) {
				graduateApprovedHead(candidate.head)
				return
			}

			if (!hasEnoughContext || !isCandidateSettled(nowMs)) return

			// Never split an ongoing monologue on a sentence period while speech is still active without a real pause
			if (atdActive && atdSpeaking) return
			if (silentMsSinceSpeech < opts.sentenceRecentGraceMs) return

			graduateApprovedHead(candidate.head)
			return
		}

		if (speechMsInParagraph >= opts.maxParagraphMs) {
			if (committedText) {
				const clause = splitAtClauseBoundary(committedText)
				if (clause?.head) {
					emitGraduatedChunk(clause.head, clause.tail, hypothesisText, '')
					return
				}
				emitGraduatedChunk(committedText, '', hypothesisText, '')
				return
			}
			if (hypothesisText) {
				const clause = splitAtClauseBoundary(hypothesisText)
				if (clause?.head) {
					emitGraduatedChunk(clause.head, '', clause.tail, clause.head)
					return
				}
				emitGraduatedChunk(hypothesisText, '', '', hypothesisText)
			}
		}
	}

	const flushAll = () => {
		if (flushTimer) {
			clearTimeout(flushTimer)
			flushTimer = null
		}
		pendingCommitFlush = false
		const activePending = pendingCut
		pendingCut = null
		const pendingMeta: GraduationMeta | undefined =
			activePending?.kind === 'speaker_change'
				? {
						speakerOverride: activePending.fromSpeakerLabel || speakerLabel,
						nextSpeakerLabel: activePending.nextSpeakerLabel,
						nextMinStartMs: activePending.cutAtMs,
					}
				: undefined
		const finalText = joinTranscriptSegment(committedText, hypothesisText).trim()
		if (finalText) {
			emitGraduatedChunk(finalText, '', '', hypothesisText, pendingMeta)
			return
		}
		if (pendingMeta?.nextSpeakerLabel?.trim()) {
			speakerLabel = pendingMeta.nextSpeakerLabel.trim()
		}
		committedText = ''
		committedSpans.length = 0
		hypothesisText = ''
		lastInterimSignature = ''
		resetCandidateTracking()
		paragraphStartMs = null
		speechStartMs = null
		awaitingFirstTextForOnset = false
		lastSpeechEndMs = 0
		hasSpeechInParagraph = false
		speechMsInParagraph = 0
		silentMsSinceSpeech = 0
	}

	const requestExplicitCommit = () => {
		if (pendingCommitFlush) return
		pendingCommitFlush = true
		opts.sendExplicitCommit()
		flushTimer = setTimeout(() => {
			flushTimer = null
			flushAll()
		}, opts.flushGraceMs)
	}

	return {
		get speakerLabel() {
			return speakerLabel
		},
		get lastStartMs() {
			return lastStartMs
		},
		get latestTimestampMs() {
			return latestTimestampMs
		},
		onAudioFrame(pcm16: Int16Array, timestampMs: number) {
			latestTimestampMs = timestampMs
			let maxAmp = 0
			for (let i = 0; i < pcm16.length; i++) {
				const amp = Math.abs(pcm16[i] ?? 0)
				if (amp > maxAmp) maxAmp = amp
			}
			const chunkMs = (pcm16.length / 16000) * 1000

			if (maxAmp >= opts.amplitudeThreshold) {
				const frameStartMs = Math.max(0, Math.round(timestampMs - chunkMs))
				if (speechStartMs === null) {
					speechStartMs = frameStartMs
					utteranceSpeechOnsetMs = frameStartMs
					awaitingFirstTextForOnset = true
				}
				lastSpeechEndMs = Math.max(lastSpeechEndMs, timestampMs)
				hasSpeechInParagraph = true
				silentMsSinceSpeech = 0
				speechMsInParagraph += chunkMs
				evaluateSegmentation(timestampMs)
				return
			}

			if (!hasSpeechInParagraph && !committedText && !hypothesisText && !pendingCut) return
			silentMsSinceSpeech += chunkMs
			speechMsInParagraph += chunkMs
			evaluateSegmentation(timestampMs)
		},
		recordTimestamp(timestampMs: number) {
			latestTimestampMs = timestampMs
		},
		onHypothesis(rawInterim: string) {
			const cleaned = rawInterim.trim()
			if (!cleaned) return
			const afterPrefix = stripGraduatedPrefix(graduatedPrefix, cleaned)
			const afterCommitted = committedText
				? dedupeHypothesis(committedText, afterPrefix)
				: afterPrefix
			const deduped = stripAgainstRecentEmitted(afterCommitted, 5)
			if (deduped) {
				hypothesisText = deduped
				recordTextArrival(0, false)
				emitInterim()
				evaluateSegmentation(latestTimestampMs)
			} else if (afterPrefix && committedText && hypothesisText) {
				hypothesisText = ''
				emitInterim()
			}
		},
		onDelta(rawDelta: string) {
			if (!rawDelta) return
			const afterPrefix = graduatedPrefix
				? stripGraduatedPrefix(graduatedPrefix, rawDelta)
				: rawDelta
			const deduped = stripAgainstRecentEmitted(afterPrefix, 5)
			if (!deduped) return
			const prevLen = committedText.length
			committedText = joinTranscriptSegment(committedText, deduped)
			recordTextArrival(Math.max(0, committedText.length - prevLen), true)
			if (hypothesisText) {
				hypothesisText = trimConsumedHypothesis(committedText, deduped, hypothesisText)
			}
			emitInterim()
			evaluateSegmentation(latestTimestampMs)
		},
		onCommitted(rawFinal: string) {
			const cleaned = rawFinal.trim()
			if (!cleaned) return
			const afterPrefix = stripGraduatedPrefix(graduatedPrefix, cleaned)
			graduatedPrefix = ''
			const deduped = stripAgainstRecentEmitted(afterPrefix, 5)
			if (deduped) {
				const prevLen = committedText.length
				committedText = joinTranscriptSegment(committedText, deduped)
				recordTextArrival(Math.max(0, committedText.length - prevLen), true)
				hypothesisText = ''
				if (pendingCommitFlush) {
					flushAll()
				} else {
					emitInterim()
					evaluateSegmentation(latestTimestampMs)
				}
			} else if (pendingCommitFlush) {
				flushAll()
			}
		},
		onServerCompleted(rawTranscript: string) {
			const fallback = joinTranscriptSegment(committedText, hypothesisText)
			const candidate = rawTranscript.trim() ? rawTranscript.trim() : fallback
			const afterPrefix = stripGraduatedPrefix(graduatedPrefix, candidate)
			graduatedPrefix = ''
			const deduped = stripAgainstRecentEmitted(afterPrefix, 5)
			if (!pendingCommitFlush && !closed) {
				// Spontaneous server-side completed event during live speech: merge into buffer instead of forcing a shard
				if (deduped) {
					const prevLen = committedText.length
					committedText = joinTranscriptSegment(committedText, deduped)
					recordTextArrival(Math.max(0, committedText.length - prevLen), true)
					hypothesisText = ''
					emitInterim()
					evaluateSegmentation(latestTimestampMs)
				}
				return
			}
			if (flushTimer) {
				clearTimeout(flushTimer)
				flushTimer = null
			}
			pendingCommitFlush = false
			const activePending = pendingCut
			pendingCut = null
			const pendingMeta: GraduationMeta | undefined =
				activePending?.kind === 'speaker_change'
					? {
							speakerOverride: activePending.fromSpeakerLabel || speakerLabel,
							maxEndMs: activePending.cutAtMs,
							nextSpeakerLabel: activePending.nextSpeakerLabel,
							nextMinStartMs: activePending.cutAtMs,
						}
					: undefined
			if (deduped) {
				emitGraduatedChunk(deduped, '', '', '', pendingMeta)
				return
			}
			if (pendingMeta?.nextSpeakerLabel?.trim()) {
				speakerLabel = pendingMeta.nextSpeakerLabel.trim()
			}
			committedText = ''
			committedSpans.length = 0
			hypothesisText = ''
			lastInterimSignature = ''
			resetCandidateTracking()
			paragraphStartMs = null
			speechStartMs = null
			awaitingFirstTextForOnset = false
			lastSpeechEndMs = 0
			hasSpeechInParagraph = false
			speechMsInParagraph = 0
			silentMsSinceSpeech = 0
		},
		commit() {
			if (committedText || hypothesisText) {
				requestExplicitCommit()
				return
			}
			pendingCommitFlush = true
			opts.sendExplicitCommit()
		},
		forceSplit(splitOpts: SttSpeakerSplitOptions) {
			if (closed) return
			const cutAtMs = splitOpts.atMs ?? latestTimestampMs
			latestTimestampMs = Math.max(latestTimestampMs, cutAtMs)
			if (pendingCut?.kind === 'speaker_change') {
				const prevCut = pendingCut
				pendingCut = null
				const prevSplit = findCutSplitCandidate(prevCut.cutAtMs)
				executeCutAtBoundary(
					prevCut,
					prevSplit ? (prevSplit.tail ? 'head' : 'full') : 'committed_only',
					prevSplit?.head,
				)
			}
			if (pendingCut?.kind === 'turn_end' && Math.abs(cutAtMs - pendingCut.cutAtMs) <= 1500) {
				pendingCut = {
					kind: 'speaker_change',
					cutAtMs: Math.max(pendingCut.cutAtMs, cutAtMs),
					armedAtAudioMs: pendingCut.armedAtAudioMs,
					fromSpeakerLabel: splitOpts.fromSpeakerLabel?.trim() || speakerLabel,
					nextSpeakerLabel: splitOpts.nextSpeakerLabel?.trim(),
					lastTextActivityAudioMs: pendingCut.lastTextActivityAudioMs,
				}
			} else {
				pendingCut = {
					kind: 'speaker_change',
					cutAtMs,
					armedAtAudioMs: latestTimestampMs,
					fromSpeakerLabel: splitOpts.fromSpeakerLabel?.trim() || speakerLabel,
					nextSpeakerLabel: splitOpts.nextSpeakerLabel?.trim(),
					lastTextActivityAudioMs: lastTextUpdateAudioMs,
				}
			}
			evaluatePendingCut(latestTimestampMs)
		},
		setSpeakerLabel(label: string) {
			if (pendingCut?.kind === 'speaker_change') return
			const clean = label.trim()
			if (!clean || clean === speakerLabel) return
			speakerLabel = clean
			if (committedText || hypothesisText) {
				emitInterim()
			}
		},
		onTurnSignal(signal: SttTurnSignal) {
			if (closed) return
			atdActive = true
			latestTimestampMs = Math.max(latestTimestampMs, signal.atMs)
			if (signal.type === 'turn_start' || signal.type === 'resumed') {
				atdSpeaking = true
				if (pendingCut?.kind === 'turn_end') {
					pendingCut = null
				}
				return
			}
			if (signal.type === 'turn_end') {
				if (signal.pEot !== undefined && signal.pEot < 0.55) {
					return
				}
				atdSpeaking = false
				if (pendingCommitFlush) return
				if (!committedText && !hypothesisText) return
				if (
					pendingCut?.kind === 'speaker_change' &&
					Math.abs(signal.atMs - pendingCut.cutAtMs) <= 1500
				) {
					pendingCut.cutAtMs = Math.min(pendingCut.cutAtMs, signal.atMs)
					evaluatePendingCut(latestTimestampMs)
					return
				}
				pendingCut = {
					kind: 'turn_end',
					cutAtMs: signal.atMs,
					armedAtAudioMs: latestTimestampMs,
					lastTextActivityAudioMs: lastTextUpdateAudioMs,
				}
				evaluatePendingCut(latestTimestampMs)
			}
		},
		flushOnDisconnect() {
			if (closed) return
			closed = true
			flushAll()
		},
		async prepareClose(waitForServerFlush: () => Promise<void>) {
			closed = true
			pendingCommitFlush = true
			await waitForServerFlush()
			flushAll()
		},
	}
}

export interface GeminiSttOptions {
	apiKey: string
	baseUrl?: string
	streamingModel?: string
	batchModel?: string
	sentenceSettleMs?: number
	sentenceRecentGraceMs?: number
	minParagraphChars?: number
	hardParagraphChars?: number
	longPauseMs?: number
	maxParagraphMs?: number
	amplitudeThreshold?: number
	flushGraceMs?: number
	drainMinMs?: number
	drainMaxMs?: number
	drainQuietMs?: number
	initialSttLagMs?: number
	diarizationMaxMs?: number
	createWebSocket?: (url: string) => WebSocket
	fetchImpl?: typeof globalThis.fetch
}

export class GeminiSttProvider implements SttProvider {
	readonly id = 'gemini'
	readonly capabilities: SttCapabilities = {
		supportsStreaming: true,
		supportsDiarization: true,
		supportsHotwords: true,
		supportedLanguages: ['zh', 'en', 'ja'],
	}

	private readonly apiKey: string
	private readonly baseUrl: string
	private readonly streamingModel: string
	private readonly batchModel: string

	get modelName(): string {
		return this.streamingModel
	}
	private readonly sentenceSettleMs: number
	private readonly sentenceRecentGraceMs: number
	private readonly minParagraphChars: number
	private readonly hardParagraphChars: number
	private readonly longPauseMs: number
	private readonly maxParagraphMs: number
	private readonly amplitudeThreshold: number
	private readonly flushGraceMs: number
	private readonly drainMinMs: number
	private readonly drainMaxMs: number
	private readonly drainQuietMs: number
	private readonly initialSttLagMs: number
	private readonly diarizationMaxMs: number
	private readonly createWs: (url: string) => WebSocket
	private readonly fetchFn: typeof globalThis.fetch

	constructor(options: GeminiSttOptions) {
		this.apiKey = options.apiKey.trim()
		this.baseUrl = (options.baseUrl?.trim() || DEFAULT_GEMINI_API_BASE_URL).replace(/\/+$/, '')
		this.streamingModel = options.streamingModel?.trim() || DEFAULT_GEMINI_STREAMING_MODEL
		this.batchModel = options.batchModel?.trim() || DEFAULT_GEMINI_BATCH_MODEL
		this.sentenceSettleMs = options.sentenceSettleMs ?? 2400
		this.sentenceRecentGraceMs = options.sentenceRecentGraceMs ?? 1200
		this.minParagraphChars = options.minParagraphChars ?? 160
		this.hardParagraphChars = options.hardParagraphChars ?? 900
		this.longPauseMs = options.longPauseMs ?? 2800
		this.maxParagraphMs = options.maxParagraphMs ?? 60_000
		this.amplitudeThreshold = options.amplitudeThreshold ?? 380
		this.flushGraceMs = options.flushGraceMs ?? 250
		this.drainMinMs = options.drainMinMs ?? 350
		this.drainMaxMs = options.drainMaxMs ?? 1600
		this.drainQuietMs = options.drainQuietMs ?? 450
		this.initialSttLagMs = options.initialSttLagMs ?? 900
		this.diarizationMaxMs = options.diarizationMaxMs ?? GEMINI_BATCH_DIARIZATION_MAX_MS
		this.createWs =
			options.createWebSocket ?? ((url) => new WebSocket(url, { handshakeTimeout: 15_000 }))
		this.fetchFn = options.fetchImpl ?? globalThis.fetch
	}

	async createStreamSession(options: {
		track: AudioTrack
		language?: string
		hotwords?: string[]
		onEvent: (event: SttTranscriptEvent) => void
		onClose?: (info: SttCloseInfo) => void
	}): Promise<SttStreamSession> {
		if (!this.apiKey) {
			throw new Error('Gemini API key is not configured')
		}
		const wsUrl = buildGeminiLiveWsUrl(this.baseUrl, this.apiKey)
		const ws = this.createWs(wsUrl)

		let ready = false
		let intentionalClose = false
		let closeNotified = false
		const pendingChunks: string[] = []

		const sendAudioChunk = (b64: string) => {
			ws.send(
				JSON.stringify({
					realtimeInput: {
						audio: {
							data: b64,
							mimeType: 'audio/pcm;rate=16000',
						},
					},
				}),
			)
		}

		const tracker = createLiveParagraphTracker({
			track: options.track,
			onEvent: options.onEvent,
			sentenceSettleMs: this.sentenceSettleMs,
			sentenceRecentGraceMs: this.sentenceRecentGraceMs,
			minParagraphChars: this.minParagraphChars,
			hardParagraphChars: this.hardParagraphChars,
			longPauseMs: this.longPauseMs,
			maxParagraphMs: this.maxParagraphMs,
			amplitudeThreshold: this.amplitudeThreshold,
			flushGraceMs: this.flushGraceMs,
			drainMinMs: this.drainMinMs,
			drainMaxMs: this.drainMaxMs,
			drainQuietMs: this.drainQuietMs,
			initialSttLagMs: this.initialSttLagMs,
			sendExplicitCommit: () => {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
				}
			},
		})

		await new Promise<void>((resolveReady, rejectReady) => {
			const timer = setTimeout(() => {
				ws.terminate()
				rejectReady(new Error('Timed out waiting for Gemini Live setupComplete'))
			}, 15_000)

			ws.on('error', (err) => {
				clearTimeout(timer)
				if (!ready) {
					rejectReady(err)
					return
				}
				options.onEvent({
					type: 'error',
					track: options.track,
					speakerLabel: tracker.speakerLabel,
					text: '',
					startMs: tracker.lastStartMs,
					endMs: tracker.latestTimestampMs,
					message: err instanceof Error ? err.message : 'Gemini Live WebSocket error',
				})
			})

			ws.on('open', () => {
				const transcriptionCfg: Record<string, unknown> = {
					mode: 'VERBATIM',
					languageCodes: options.language ? [options.language] : [],
				}
				if (options.hotwords && options.hotwords.length > 0) {
					transcriptionCfg.customVocabulary = options.hotwords.slice(0, 1000)
				}
				ws.send(
					JSON.stringify({
						setup: {
							model: normalizeGeminiModelName(this.streamingModel),
							generationConfig: {
								responseModalities: ['TEXT'],
							},
							inputAudioTranscription: transcriptionCfg,
						},
					}),
				)
			})

			ws.on('close', (code: number, reasonBuf?: Buffer) => {
				clearTimeout(timer)
				const reason = reasonBuf ? reasonBuf.toString('utf8') : ''
				if (!ready) {
					rejectReady(
						new Error(`Gemini Live closed before ready (${code}${reason ? `: ${reason}` : ''})`),
					)
					return
				}
				if (closeNotified) return
				closeNotified = true
				if (!intentionalClose) {
					tracker.flushOnDisconnect()
				}
				options.onClose?.({
					code: typeof code === 'number' ? code : 1006,
					reason,
					intentional: intentionalClose,
				})
			})

			ws.on('message', (raw) => {
				let msg: Record<string, unknown>
				try {
					msg = JSON.parse(raw.toString()) as Record<string, unknown>
				} catch {
					return
				}

				if (msg.setupComplete !== undefined) {
					clearTimeout(timer)
					ready = true
					for (const b64 of pendingChunks.splice(0)) {
						sendAudioChunk(b64)
					}
					resolveReady()
					return
				}

				if (msg.goAway !== undefined) {
					if (!intentionalClose && !closeNotified) {
						closeNotified = true
						tracker.flushOnDisconnect()
						if (ws.readyState === WebSocket.OPEN) {
							ws.close(1000, 'goAway')
						}
						options.onClose?.({ code: 1001, reason: 'goAway', intentional: false })
					}
					return
				}

				if (msg.error && typeof msg.error === 'object') {
					const errObj = msg.error as Record<string, unknown>
					const errMsg = String(errObj.message ?? errObj.status ?? 'Gemini transcription error')
					options.onEvent({
						type: 'error',
						track: options.track,
						speakerLabel: tracker.speakerLabel,
						text: '',
						startMs: tracker.lastStartMs,
						endMs: tracker.latestTimestampMs,
						message: errMsg,
					})
					return
				}

				const serverContent = msg.serverContent as
					| {
							interimInputTranscription?: { text?: string }
							inputTranscription?: { text?: string }
					  }
					| undefined
				if (!serverContent) return

				const rawFinal = serverContent.inputTranscription?.text?.trim()
				if (rawFinal) {
					tracker.onCommitted(rawFinal)
				}

				const rawInterim = serverContent.interimInputTranscription?.text?.trim()
				if (rawInterim) {
					tracker.onHypothesis(rawInterim)
				}
			})
		})

		return {
			pushPcm: (_track, pcm16, timestampMs) => {
				tracker.recordTimestamp(timestampMs)
				const bytes = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
				const b64 = bytes.toString('base64')
				if (!ready) {
					if (pendingChunks.length < 256) pendingChunks.push(b64)
					return
				}
				if (ws.readyState !== WebSocket.OPEN) return

				sendAudioChunk(b64)
				tracker.onAudioFrame(pcm16, timestampMs)
			},
			commit() {
				tracker.commit()
			},
			notifyTurnSignal(signal) {
				tracker.onTurnSignal(signal)
			},
			forceSplit(splitOpts) {
				tracker.forceSplit(splitOpts)
			},
			setSpeakerLabel(label) {
				tracker.setSpeakerLabel(label)
			},
			close: async () => {
				intentionalClose = true
				await tracker.prepareClose(async () => {
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
						await new Promise((r) => setTimeout(r, this.flushGraceMs))
					}
				})
				if (ws.readyState === WebSocket.OPEN) {
					ws.close(1000, 'done')
				}
			},
		}
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]> {
		if (!this.apiKey) {
			throw new Error('Gemini API key is not configured')
		}
		if (options.signal?.aborted) {
			throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
		}
		const wavBytes = readFileSync(options.wavPath)
		const wavDurationMs = readWavDurationMs(options.wavPath)
		const enableDiarization = wavDurationMs === 0 || wavDurationMs < this.diarizationMaxMs
		const transcriptionConfig: Record<string, unknown> = {
			mode: {
				type: 'verbatim',
				...(enableDiarization ? { diarization_mode: 'speaker' } : {}),
				timestamp_granularities: ['word'],
			},
		}
		if (options.hotwords && options.hotwords.length > 0) {
			transcriptionConfig.custom_vocabulary = options.hotwords.slice(0, 1000)
		}

		const timeoutSignal = AbortSignal.timeout(60_000)
		const requestSignal = options.signal
			? AbortSignal.any([options.signal, timeoutSignal])
			: timeoutSignal
		const res = await this.fetchFn(`${this.baseUrl}/interactions`, {
			method: 'POST',
			headers: {
				'x-goog-api-key': this.apiKey,
				'Content-Type': 'application/json',
			},
			signal: requestSignal,
			body: JSON.stringify({
				model: this.batchModel.replace(/^models\//, ''),
				input: [
					{
						type: 'audio',
						data: wavBytes.toString('base64'),
						mime_type: 'audio/wav',
					},
				],
				generation_config: {
					transcription_config: transcriptionConfig,
				},
			}),
		})

		if (!res.ok) {
			const detail = await res.text()
			throw new Error(`Gemini Transcribe HTTP ${res.status}: ${detail.slice(0, 240)}`)
		}

		const payload = (await res.json()) as {
			output_text?: string
			steps?: Array<{
				content?: Array<{
					text?: string
					annotations?: GeminiWordAnnotation[]
				}>
			}>
		}

		const words: GeminiWordAnnotation[] = []
		const fallbackTexts: string[] = []
		for (const step of payload.steps ?? []) {
			for (const content of step.content ?? []) {
				if (content.text?.trim()) fallbackTexts.push(content.text.trim())
				for (const annotation of content.annotations ?? []) {
					if (annotation.type === 'word_info') {
						words.push(annotation)
					}
				}
			}
		}

		if (words.length > 0) {
			return groupWordAnnotations(words)
		}

		const plain = (payload.output_text?.trim() || fallbackTexts.join(' ')).trim()
		if (!plain) return []
		return [
			{
				speaker: 0,
				locale: CJK_CHAR_RE.test(plain) ? 'zh' : 'en',
				offsetMs: 0,
				durationMs: 0,
				text: plain,
			},
		]
	}

	async probeConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
		const t0 = performance.now()
		if (!this.apiKey) {
			return {
				ok: false,
				latencyMs: 0,
				message: '未配置 Gemini API Key（可在设置填写或检查 Magpie Google 配置）',
			}
		}
		try {
			const modelPath = normalizeGeminiModelName(this.streamingModel)
			const res = await this.fetchFn(`${this.baseUrl}/${modelPath}`, {
				headers: { 'x-goog-api-key': this.apiKey },
			})
			if (!res.ok) {
				return {
					ok: false,
					latencyMs: Math.round(performance.now() - t0),
					message: `Gemini API HTTP ${res.status}`,
				}
			}
			return {
				ok: true,
				latencyMs: Math.round(performance.now() - t0),
				message: `Gemini STT 连接正常 (${this.streamingModel})`,
			}
		} catch (err) {
			return {
				ok: false,
				latencyMs: Math.round(performance.now() - t0),
				message: err instanceof Error ? err.message : 'Gemini API 不可达',
			}
		}
	}
}

export interface LarkyMaiOptions {
	baseUrl: string
	apiKey: string
	streamingDeployment?: string
	fastModel?: string
	sentenceSettleMs?: number
	sentenceRecentGraceMs?: number
	minParagraphChars?: number
	hardParagraphChars?: number
	longPauseMs?: number
	maxParagraphMs?: number
	amplitudeThreshold?: number
	flushGraceMs?: number
	drainMinMs?: number
	drainMaxMs?: number
	drainQuietMs?: number
	initialSttLagMs?: number
	createWebSocket?: (url: string, headers: Record<string, string>) => WebSocket
	fetchImpl?: typeof globalThis.fetch
}

export function supportsMaiRealtimePrompt(deployment: string): boolean {
	const trimmed = deployment.trim()
	if (!trimmed) return false
	// Verified against Larky MAI gateway: MAI-Transcribe-2-Streaming rejects transcription.prompt
	if (/^mai-transcribe-2(?:-streaming)?$/i.test(trimmed)) return false
	return true
}

export function buildRealtimeHotwordPrompt(hotwords?: readonly string[]): string | undefined {
	if (!hotwords || hotwords.length === 0) return undefined
	const selected: string[] = []
	let totalChars = 0
	for (const raw of hotwords) {
		const clean = raw.trim()
		if (!clean) continue
		const extra = selected.length > 0 ? clean.length + 2 : clean.length
		if (totalChars + extra > 600 || selected.length >= 60) break
		selected.push(clean)
		totalChars += extra
	}
	if (selected.length === 0) return undefined
	return `Domain terms and participant names: ${selected.join(', ')}.`
}

export class LarkyMaiSttProvider implements SttProvider {
	readonly id = 'larky-mai'
	readonly capabilities: SttCapabilities = {
		supportsStreaming: true,
		supportsDiarization: true,
		supportsHotwords: true,
		supportedLanguages: ['zh', 'en', 'ja'],
	}

	private readonly baseUrl: string
	private readonly apiKey: string
	private readonly streamingDeployment: string
	private readonly fastModel: string

	get modelName(): string {
		return this.streamingDeployment || this.fastModel || 'mai-transcribe'
	}
	private readonly sentenceSettleMs: number
	private readonly sentenceRecentGraceMs: number
	private readonly minParagraphChars: number
	private readonly hardParagraphChars: number
	private readonly longPauseMs: number
	private readonly maxParagraphMs: number
	private readonly amplitudeThreshold: number
	private readonly flushGraceMs: number
	private readonly drainMinMs: number
	private readonly drainMaxMs: number
	private readonly drainQuietMs: number
	private readonly initialSttLagMs: number
	private readonly createWs: (url: string, headers: Record<string, string>) => WebSocket
	private readonly fetchFn: typeof globalThis.fetch

	constructor(options: LarkyMaiOptions) {
		this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '')
		this.apiKey = options.apiKey.trim()
		this.streamingDeployment =
			options.streamingDeployment?.trim() || DEFAULT_MAI_STREAMING_DEPLOYMENT
		this.fastModel = options.fastModel?.trim() || DEFAULT_MAI_FAST_MODEL
		this.sentenceSettleMs = options.sentenceSettleMs ?? 2400
		this.sentenceRecentGraceMs = options.sentenceRecentGraceMs ?? 1200
		this.minParagraphChars = options.minParagraphChars ?? 160
		this.hardParagraphChars = options.hardParagraphChars ?? 900
		this.longPauseMs = options.longPauseMs ?? 2800
		this.maxParagraphMs = options.maxParagraphMs ?? 60_000
		this.amplitudeThreshold = options.amplitudeThreshold ?? 380
		this.flushGraceMs = options.flushGraceMs ?? 250
		this.drainMinMs = options.drainMinMs ?? 350
		this.drainMaxMs = options.drainMaxMs ?? 1600
		this.drainQuietMs = options.drainQuietMs ?? 450
		this.initialSttLagMs = options.initialSttLagMs ?? 900
		this.createWs =
			options.createWebSocket ??
			((url, headers) => new WebSocket(url, { headers, handshakeTimeout: 15_000 }))
		this.fetchFn = options.fetchImpl ?? globalThis.fetch
	}

	async createStreamSession(options: {
		track: AudioTrack
		language?: string
		hotwords?: string[]
		onEvent: (event: SttTranscriptEvent) => void
		onClose?: (info: SttCloseInfo) => void
	}): Promise<SttStreamSession> {
		if (!isValidLarkyGatewayUrl(this.baseUrl)) {
			throw new Error(`Invalid Larky gateway URL: ${this.baseUrl}`)
		}
		if (!this.apiKey) {
			throw new Error('Missing Larky API key')
		}
		const ws = this.createWs(buildLarkyMaiRealtimeWsUrl(this.baseUrl), {
			'api-key': this.apiKey,
		})

		let ready = false
		let intentionalClose = false
		let closeNotified = false
		let hasUncommittedAudio = false
		let promptDisabled = !supportsMaiRealtimePrompt(this.streamingDeployment)
		let configSeq = 0
		let lastSentPrompt: string | undefined
		const pendingChunks: string[] = []

		const sendSessionUpdate = (hotwords?: readonly string[], force = false) => {
			if (ws.readyState !== WebSocket.OPEN) return
			const nextPrompt = promptDisabled ? undefined : buildRealtimeHotwordPrompt(hotwords)
			if (!force && nextPrompt === lastSentPrompt) return
			const transcription: Record<string, string> = {}
			if (this.streamingDeployment) {
				transcription.model = this.streamingDeployment
			}
			if (options.language) {
				transcription.language = options.language
			}
			if (nextPrompt) {
				transcription.prompt = nextPrompt
			}
			lastSentPrompt = nextPrompt
			configSeq += 1
			ws.send(
				JSON.stringify({
					type: 'session.update',
					event_id: `roso-cfg-${configSeq}`,
					session: {
						type: 'transcription',
						audio: {
							input: {
								format: { type: 'audio/pcm', rate: 16000 },
								...(Object.keys(transcription).length > 0 ? { transcription } : {}),
								turn_detection: null,
								noise_reduction: null,
							},
						},
					},
				}),
			)
		}

		const tracker = createLiveParagraphTracker({
			track: options.track,
			onEvent: options.onEvent,
			sentenceSettleMs: this.sentenceSettleMs,
			sentenceRecentGraceMs: this.sentenceRecentGraceMs,
			minParagraphChars: this.minParagraphChars,
			hardParagraphChars: this.hardParagraphChars,
			longPauseMs: this.longPauseMs,
			maxParagraphMs: this.maxParagraphMs,
			amplitudeThreshold: this.amplitudeThreshold,
			flushGraceMs: this.flushGraceMs,
			drainMinMs: this.drainMinMs,
			drainMaxMs: this.drainMaxMs,
			drainQuietMs: this.drainQuietMs,
			initialSttLagMs: this.initialSttLagMs,
			sendExplicitCommit: () => {
				if (ws.readyState === WebSocket.OPEN) {
					hasUncommittedAudio = false
					ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
				}
			},
		})

		await new Promise<void>((resolveReady, rejectReady) => {
			const timer = setTimeout(() => {
				ws.terminate()
				rejectReady(new Error('Timed out waiting for MAI session.updated'))
			}, 15_000)

			ws.on('error', (err) => {
				clearTimeout(timer)
				if (!ready) {
					rejectReady(err)
					return
				}
				options.onEvent({
					type: 'error',
					track: options.track,
					speakerLabel: tracker.speakerLabel,
					text: '',
					startMs: tracker.lastStartMs,
					endMs: tracker.latestTimestampMs,
					message: err instanceof Error ? err.message : 'MAI WebSocket error',
				})
			})

			ws.on('open', () => {
				sendSessionUpdate(options.hotwords, true)
			})

			ws.on('close', (code: number, reasonBuf?: Buffer) => {
				clearTimeout(timer)
				const reason = reasonBuf ? reasonBuf.toString('utf8') : ''
				if (!ready) {
					rejectReady(
						new Error(`MAI Realtime closed before ready (${code}${reason ? `: ${reason}` : ''})`),
					)
					return
				}
				if (closeNotified) return
				closeNotified = true
				if (!intentionalClose) {
					tracker.flushOnDisconnect()
				}
				options.onClose?.({
					code: typeof code === 'number' ? code : 1006,
					reason,
					intentional: intentionalClose,
				})
			})

			ws.on('message', (raw) => {
				let msg: Record<string, unknown>
				try {
					msg = JSON.parse(raw.toString()) as Record<string, unknown>
				} catch {
					return
				}
				const type = typeof msg.type === 'string' ? msg.type : ''
				if (type === 'session.updated') {
					if (!ready) {
						clearTimeout(timer)
						ready = true
						for (const b64 of pendingChunks.splice(0)) {
							hasUncommittedAudio = true
							ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }))
						}
						resolveReady()
					}
					return
				}

				if (type === 'error' || type.endsWith('.failed')) {
					const errObj = (msg.error ?? msg) as Record<string, unknown>
					const code = String(errObj.code ?? '')
					const param = String(errObj.param ?? '')
					const errMsg = String(errObj.message ?? '')
					if (
						code === 'input_audio_buffer_commit_empty' ||
						errMsg.toLowerCase().includes('buffer is empty')
					) {
						return
					}
					if (
						!promptDisabled &&
						code === 'invalid_value' &&
						(param.includes('prompt') ||
							errMsg.toLowerCase().includes("'prompt' parameter is not supported"))
					) {
						promptDisabled = true
						lastSentPrompt = undefined
						if (!ready) {
							sendSessionUpdate(undefined, true)
						}
						return
					}
					options.onEvent({
						type: 'error',
						track: options.track,
						speakerLabel: tracker.speakerLabel,
						text: '',
						startMs: tracker.lastStartMs,
						endMs: tracker.latestTimestampMs,
						message: errMsg || code || 'MAI transcription error',
					})
					return
				}

				if (type.endsWith('input_audio_transcription.delta')) {
					const chunk =
						typeof msg.delta === 'string'
							? msg.delta
							: typeof msg.transcript === 'string'
								? msg.transcript
								: ''
					if (chunk) {
						tracker.onDelta(chunk)
					}
				} else if (type.endsWith('.intermediate')) {
					const nextIntermediate =
						typeof msg.intermediate === 'string'
							? msg.intermediate
							: typeof msg.transcript === 'string'
								? msg.transcript
								: ''
					if (nextIntermediate) {
						tracker.onHypothesis(nextIntermediate)
					}
				} else if (type.endsWith('input_audio_transcription.completed')) {
					const rawTranscript = typeof msg.transcript === 'string' ? msg.transcript : ''
					tracker.onServerCompleted(rawTranscript)
				}
			})
		})

		return {
			pushPcm: (_track, pcm16, timestampMs) => {
				tracker.recordTimestamp(timestampMs)
				const bytes = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
				const b64 = bytes.toString('base64')
				if (!ready) {
					if (pendingChunks.length < 256) pendingChunks.push(b64)
					return
				}
				if (ws.readyState !== WebSocket.OPEN) return

				hasUncommittedAudio = true
				ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }))
				tracker.onAudioFrame(pcm16, timestampMs)
			},
			commit() {
				tracker.commit()
			},
			notifyTurnSignal(signal) {
				tracker.onTurnSignal(signal)
			},
			forceSplit(splitOpts) {
				tracker.forceSplit(splitOpts)
			},
			setSpeakerLabel(label) {
				tracker.setSpeakerLabel(label)
			},
			updateHotwords(nextHotwords) {
				if (promptDisabled || !ready) return
				sendSessionUpdate(nextHotwords)
			},
			close: async () => {
				intentionalClose = true
				await tracker.prepareClose(async () => {
					if (ws.readyState === WebSocket.OPEN) {
						if (hasUncommittedAudio) {
							hasUncommittedAudio = false
							ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
						}
						await new Promise((r) => setTimeout(r, this.flushGraceMs))
					}
				})
				if (ws.readyState === WebSocket.OPEN) {
					ws.close(1000, 'done')
				}
			},
		}
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]> {
		if (!isValidLarkyGatewayUrl(this.baseUrl)) {
			throw new Error(`Invalid Larky gateway URL: ${this.baseUrl}`)
		}
		if (!this.apiKey) {
			throw new Error('Missing Larky API key')
		}
		if (options.signal?.aborted) {
			throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
		}
		const wavBytes = readFileSync(options.wavPath)
		const form = new FormData()
		form.append('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'audio.wav')

		// Verified contract: omit locales for native 65-lang code-switching and omit diarization.maxSpeakers
		const definition: Record<string, unknown> = {
			diarization: { enabled: true },
			enhancedMode: {
				enabled: true,
				...(this.fastModel ? { model: this.fastModel } : {}),
			},
		}
		if (options.hotwords && options.hotwords.length > 0) {
			definition.phraseList = { phrases: options.hotwords.slice(0, 10_000) }
		}
		form.append('definition', JSON.stringify(definition))

		const timeoutSignal = AbortSignal.timeout(30_000)
		const requestSignal = options.signal
			? AbortSignal.any([options.signal, timeoutSignal])
			: timeoutSignal
		const res = await this.fetchFn(buildLarkyMaiBatchUrl(this.baseUrl), {
			method: 'POST',
			headers: { 'api-key': this.apiKey },
			redirect: 'manual',
			signal: requestSignal,
			body: form,
		})

		if (!res.ok) {
			const detail = await res.text()
			throw new Error(
				`${this.fastModel || 'MAI batch'} HTTP ${res.status}: ${detail.slice(0, 240)}`,
			)
		}

		const payload = (await res.json()) as {
			phrases?: Array<{
				speaker?: number
				locale?: string
				offsetMilliseconds?: number
				durationMilliseconds?: number
				text?: string
			}>
		}
		return (payload.phrases ?? [])
			.filter((p) => Boolean(p.text?.trim()))
			.map((p) => ({
				speaker: p.speaker ?? 0,
				locale: p.locale ?? 'zh',
				offsetMs: p.offsetMilliseconds ?? 0,
				durationMs: p.durationMilliseconds ?? 0,
				text: (p.text ?? '').trim(),
			}))
	}

	async probeConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
		const t0 = performance.now()
		if (!isValidLarkyGatewayUrl(this.baseUrl)) {
			return {
				ok: false,
				latencyMs: 0,
				message: '请填写合法的 Larky Gateway Base URL（https:// 或本机 http://127.0.0.1）',
			}
		}
		if (!this.apiKey) {
			return {
				ok: false,
				latencyMs: 0,
				message: '请填写 Larky API Key（或配置 ~/.config/larky/keys/roso.env）',
			}
		}
		try {
			const session = await this.createStreamSession({
				track: 'mic',
				onEvent: () => {},
			})
			await session.close()
			return {
				ok: true,
				latencyMs: Math.round(performance.now() - t0),
				message: 'Larky MAI 语音转录连接正常',
			}
		} catch (err) {
			return {
				ok: false,
				latencyMs: Math.round(performance.now() - t0),
				message: err instanceof Error ? err.message : 'Larky MAI 连接失败',
			}
		}
	}
}

export interface KiwyWordTiming {
	word?: string
	start?: number
	end?: number
}

export function groupKiwyWords(
	words: KiwyWordTiming[],
	language?: string,
): FastTranscribedPhrase[] {
	const phrases: FastTranscribedPhrase[] = []
	let currentStartMs = 0
	let currentEndMs = 0
	let currentTokens: string[] = []

	const flush = () => {
		const text = joinTranscriptWords(currentTokens)
		if (text) {
			phrases.push({
				speaker: 0,
				locale: language?.trim() || (CJK_CHAR_RE.test(text) ? 'zh' : 'en'),
				offsetMs: currentStartMs,
				durationMs: Math.max(0, currentEndMs - currentStartMs),
				text,
			})
		}
		currentTokens = []
	}

	for (const item of words) {
		const token = (item.word ?? '').trim()
		if (!token) continue
		const startMs = Math.max(0, Math.round((item.start ?? 0) * 1000))
		const endMs = Math.max(startMs, Math.round((item.end ?? 0) * 1000))
		const gapMs = currentTokens.length > 0 && startMs > 0 ? startMs - currentEndMs : 0

		if (currentTokens.length > 0 && gapMs > 1500) {
			flush()
		}
		if (currentTokens.length === 0) {
			currentStartMs = startMs
		}
		currentEndMs = Math.max(currentEndMs, endMs)
		currentTokens.push(token)
	}
	flush()
	return phrases
}

export interface KiwyBatchSttOptions {
	baseUrl?: string
	model?: string
	caller?: string
	timeoutMs?: number
	fetchImpl?: typeof globalThis.fetch
}

interface KiwyErrorPayload {
	error?: {
		code?: string
		message?: string
		requiredMb?: number
		availableMb?: number
	}
}

function isConnectionRefusedError(err: unknown): boolean {
	if (!(err instanceof Error)) return false
	const cause = (err as Error & { cause?: { code?: string } }).cause
	if (cause?.code === 'ECONNREFUSED') return true
	return /ECONNREFUSED|fetch failed|Unable to connect/i.test(err.message)
}

export class KiwyBatchSttProvider {
	readonly id = 'kiwy-batch-stt'
	readonly capabilities: SttCapabilities = {
		supportsStreaming: false,
		supportsDiarization: false,
		supportsHotwords: true,
		supportedLanguages: ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es'],
	}
	private readonly baseUrl: string
	private readonly model: string

	get modelName(): string {
		return this.model
	}
	private readonly caller: string
	private readonly timeoutMs: number
	private readonly fetchFn: typeof globalThis.fetch

	constructor(options: KiwyBatchSttOptions = {}) {
		this.baseUrl = (options.baseUrl?.trim() || DEFAULT_KIWY_BASE_URL).replace(/\/+$/, '')
		this.model = options.model?.trim() || DEFAULT_KIWY_STT_MODEL
		this.caller = options.caller?.trim() || 'roso'
		this.timeoutMs = options.timeoutMs ?? 120_000
		this.fetchFn = options.fetchImpl ?? globalThis.fetch
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]> {
		if (!isValidLarkyGatewayUrl(this.baseUrl)) {
			throw new Error(`Invalid Kiwy gateway URL: ${this.baseUrl}`)
		}
		if (options.signal?.aborted) {
			throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
		}
		const wavBytes = readFileSync(options.wavPath)
		const form = new FormData()
		form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'audio.wav')
		form.append('model', this.model)
		form.append('response_format', 'verbose_json')
		form.append('timestamp_granularities[]', 'word')
		if (options.language?.trim()) {
			form.append('language', options.language.trim())
		}
		if (options.hotwords && options.hotwords.length > 0) {
			form.append('prompt', options.hotwords.slice(0, 64).join(', '))
		}

		const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
		const requestSignal = options.signal
			? AbortSignal.any([options.signal, timeoutSignal])
			: timeoutSignal
		let res: Response
		try {
			res = await this.fetchFn(`${this.baseUrl}/audio/transcriptions`, {
				method: 'POST',
				headers: { 'X-Kiwy-Caller': this.caller },
				signal: requestSignal,
				body: form,
			})
		} catch (err) {
			if (isConnectionRefusedError(err)) {
				throw new Error(
					`Kiwy gateway unreachable at ${this.baseUrl} (connection refused; ensure Kiwy daemon is running)`,
					{ cause: err },
				)
			}
			throw err instanceof Error ? err : new Error(`Kiwy STT request failed: ${String(err)}`)
		}

		if (!res.ok) {
			const detail = await res.text()
			if (res.status === 503) {
				let parsed: KiwyErrorPayload | null
				try {
					parsed = JSON.parse(detail) as KiwyErrorPayload
				} catch {
					parsed = null
				}
				if (parsed?.error?.code === 'memory_budget_exceeded') {
					const memHint =
						typeof parsed.error.availableMb === 'number' &&
						typeof parsed.error.requiredMb === 'number'
							? ` (available ${parsed.error.availableMb} MB < required ${parsed.error.requiredMb} MB)`
							: ''
					throw new Error(
						`Kiwy memory_budget_exceeded${memHint}: ${parsed.error.message || 'unload idle models in Kiwy or retry later'}`,
					)
				}
			}
			throw new Error(`Kiwy STT HTTP ${res.status}: ${detail.slice(0, 240)}`)
		}

		const payload = (await res.json()) as {
			text?: string
			language?: string
			duration?: number
			words?: KiwyWordTiming[]
		}
		if (Array.isArray(payload.words) && payload.words.length > 0) {
			const grouped = groupKiwyWords(payload.words, payload.language)
			if (grouped.length > 0) return grouped
		}

		const plain = (payload.text ?? '').trim()
		if (!plain) return []
		return [
			{
				speaker: 0,
				locale: payload.language?.trim() || (CJK_CHAR_RE.test(plain) ? 'zh' : 'en'),
				offsetMs: 0,
				durationMs: Math.max(0, Math.round((payload.duration ?? 0) * 1000)),
				text: plain,
			},
		]
	}

	async probeConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
		const t0 = performance.now()
		if (!isValidLarkyGatewayUrl(this.baseUrl)) {
			return {
				ok: false,
				latencyMs: 0,
				message: '请填写合法的 Kiwy Gateway URL（如 http://127.0.0.1:37070/v1）',
			}
		}
		try {
			const res = await this.fetchFn(`${this.baseUrl}/models`, {
				headers: { 'X-Kiwy-Caller': this.caller },
				signal: AbortSignal.timeout(5_000),
			})
			const latencyMs = Math.round(performance.now() - t0)
			if (!res.ok) {
				return {
					ok: false,
					latencyMs,
					message: `Kiwy Gateway HTTP ${res.status}`,
				}
			}
			const body = (await res.json().catch(() => ({}))) as {
				data?: Array<{ id?: string; kiwy?: { task?: string } }>
			}
			const sttCount = (body.data ?? []).filter((m) => m.kiwy?.task === 'stt').length
			return {
				ok: true,
				latencyMs,
				message: `Kiwy 本地网关就绪 (${this.model}${sttCount > 0 ? ` · ${sttCount} STT 模型` : ''})`,
			}
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			return {
				ok: false,
				latencyMs,
				message: isConnectionRefusedError(err)
					? `Kiwy 网关未启动 (${this.baseUrl})`
					: err instanceof Error
						? err.message
						: 'Kiwy 网关不可达',
			}
		}
	}
}

export class MagpieLlmProvider implements LlmProvider {
	readonly id = 'magpie'
	private readonly baseUrl: string
	private readonly model: string
	private readonly apiKey: string
	private readonly fetchFn: typeof globalThis.fetch

	get modelName(): string {
		return this.model
	}

	constructor(options: {
		baseUrl: string
		model: string
		apiKey: string
		fetchImpl?: typeof globalThis.fetch
	}) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, '')
		this.model = options.model.trim() || 'group/workflow'
		this.apiKey = options.apiKey
		this.fetchFn = options.fetchImpl ?? globalThis.fetch
	}

	private headers(): Record<string, string> {
		const h: Record<string, string> = { 'Content-Type': 'application/json' }
		if (this.apiKey.trim()) h.Authorization = `Bearer ${this.apiKey.trim()}`
		return h
	}

	async generateText(options: {
		systemPrompt: string
		userPrompt: string
		reasoningEffort?: ReasoningEffort
		signal?: AbortSignal
		onUsage?: (usage: LlmTokenUsage) => void
	}): Promise<string> {
		const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
			method: 'POST',
			headers: this.headers(),
			signal: options.signal,
			body: JSON.stringify({
				model: this.model,
				messages: [
					{ role: 'system', content: options.systemPrompt },
					{ role: 'user', content: options.userPrompt },
				],
				...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
			}),
		})
		if (!res.ok) {
			throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
		}
		const data = (await res.json()) as {
			error?: { message?: string }
			choices?: Array<{ message?: { content?: string | null } }>
			usage?: unknown
		}
		if (data.error) {
			throw new Error(`LLM error: ${String(data.error.message ?? 'unknown').slice(0, 200)}`)
		}
		const text = (data.choices?.[0]?.message?.content ?? '').trim()
		options.onUsage?.(
			parseOpenAiUsage(data.usage, `${options.systemPrompt}\n${options.userPrompt}`, text),
		)
		return text
	}

	async generateWithTools(options: {
		systemPrompt: string
		userPrompt: string
		tools: readonly LlmToolDefinition[]
		reasoningEffort?: ReasoningEffort
		maxSteps?: number
		executeTool: (call: LlmToolCall) => Promise<unknown>
		onUsage?: (usage: LlmTokenUsage) => void
	}): Promise<{ text: string; toolCalls: LlmToolCall[] }> {
		const messages: Array<Record<string, unknown>> = [
			{ role: 'system', content: options.systemPrompt },
			{ role: 'user', content: options.userPrompt },
		]
		const openAiTools = options.tools.map((t) => ({
			type: 'function',
			function: {
				name: t.name,
				description: t.description,
				parameters: t.parameters,
			},
		}))

		const executedCalls: LlmToolCall[] = []
		const maxSteps = options.maxSteps ?? 4
		let finalText = ''
		const usageTotals: LlmTokenUsage = {
			inputTokens: 0,
			outputTokens: 0,
			cachedTokens: 0,
			estimated: false,
			httpRequests: 0,
		}

		try {
			for (let step = 0; step < maxSteps; step++) {
				const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
					method: 'POST',
					headers: this.headers(),
					body: JSON.stringify({
						model: this.model,
						messages,
						tools: openAiTools,
						...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
					}),
				})
				if (!res.ok) {
					throw new Error(`LLM tool HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
				}

				const data = (await res.json()) as {
					error?: { message?: string }
					usage?: unknown
					choices?: Array<{
						message?: {
							content?: string | null
							tool_calls?: Array<{
								id: string
								function: { name: string; arguments: string }
							}>
						}
					}>
				}
				if (data.error) {
					throw new Error(
						`LLM tool error: ${String(data.error.message ?? 'unknown').slice(0, 200)}`,
					)
				}
				const message = data.choices?.[0]?.message
				const stepText = (message?.content ?? '').trim()
				const rawCalls = message?.tool_calls ?? []
				const stepInputFallback = messages.map((m) => JSON.stringify(m)).join('\n')
				const stepOutputFallback = `${stepText}\n${JSON.stringify(rawCalls)}`
				const stepUsage = parseOpenAiUsage(data.usage, stepInputFallback, stepOutputFallback)
				usageTotals.httpRequests += 1
				usageTotals.inputTokens += stepUsage.inputTokens
				usageTotals.outputTokens += stepUsage.outputTokens
				usageTotals.cachedTokens += stepUsage.cachedTokens
				if (stepUsage.estimated) usageTotals.estimated = true

				if (!message) break

				finalText = stepText
				if (rawCalls.length === 0) break

				messages.push(message as unknown as Record<string, unknown>)

				for (const rc of rawCalls) {
					let parsedArgs: Record<string, unknown> = {}
					try {
						parsedArgs = JSON.parse(rc.function.arguments || '{}') as Record<string, unknown>
					} catch {
						parsedArgs = {}
					}
					const call: LlmToolCall = {
						id: rc.id,
						name: rc.function.name,
						arguments: parsedArgs,
					}
					executedCalls.push(call)
					const result = await options.executeTool(call)
					messages.push({
						role: 'tool',
						tool_call_id: rc.id,
						content: JSON.stringify(result ?? { ok: true }),
					})
				}
			}
		} finally {
			if (usageTotals.httpRequests > 0) {
				options.onUsage?.(usageTotals)
			}
		}

		return { text: finalText, toolCalls: executedCalls }
	}

	async probeConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
		const t0 = performance.now()
		try {
			const res = await this.fetchFn(`${this.baseUrl}/models`, { headers: this.headers() })
			if (!res.ok) {
				return {
					ok: false,
					latencyMs: Math.round(performance.now() - t0),
					message: `HTTP ${res.status}`,
				}
			}
			return {
				ok: true,
				latencyMs: Math.round(performance.now() - t0),
				message: 'Roso 连接正常',
			}
		} catch (err) {
			return {
				ok: false,
				latencyMs: Math.round(performance.now() - t0),
				message: err instanceof Error ? err.message : 'Magpie 不可达',
			}
		}
	}
}

export class MockSttProvider implements SttProvider {
	readonly id = 'mock-stt'
	readonly modelName = 'mock-stt'
	readonly capabilities: SttCapabilities = {
		supportsStreaming: true,
		supportsDiarization: true,
		supportsHotwords: true,
		supportedLanguages: ['zh', 'en', 'ja'],
	}

	async createStreamSession(options: {
		track: AudioTrack
		onEvent: (event: SttTranscriptEvent) => void
	}): Promise<SttStreamSession> {
		let count = 0
		return {
			pushPcm(track, _pcm16, timestampMs) {
				count++
				if (count % 5 === 1) {
					options.onEvent({
						type: 'final',
						track,
						speakerLabel: track === 'mic' ? '我' : '远端-1',
						text:
							track === 'mic'
								? '我们确认采用 app.sqlite 存配置，roso.sqlite 存会议状态。'
								: 'Agreed, MAI-Transcribe-2-Streaming handles live turns and 2.5 calibrates speakers.',
						startMs: timestampMs,
						endMs: timestampMs + 1200,
					})
				}
			},
			commit() {},
			async close() {},
		}
	}

	async transcribeFile(options?: {
		wavPath?: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]> {
		if (options?.signal?.aborted) {
			throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
		}
		return [
			{
				speaker: 0,
				locale: 'zh',
				offsetMs: 0,
				durationMs: 2200,
				text: '确认采用 SQLite 双库存储与 Magpie group/workflow 编排。',
			},
			{
				speaker: 1,
				locale: 'en',
				offsetMs: 2500,
				durationMs: 2400,
				text: 'Sounds good, zero-secret Entra auth is verified.',
			},
		]
	}

	async probeConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
		return { ok: true, latencyMs: 5, message: 'Mock STT 连接正常' }
	}
}

export class MockLlmProvider implements LlmProvider {
	readonly id = 'mock-llm'
	readonly modelName = 'mock-llm'

	async generateText(options: {
		systemPrompt: string
		userPrompt: string
		signal?: AbortSignal
		onUsage?: (usage: LlmTokenUsage) => void
	}): Promise<string> {
		if (options.signal?.aborted) {
			throw new DOMException('Aborted', 'AbortError')
		}
		const out = this.computeMockText(options)
		options.onUsage?.({
			inputTokens: estimateTokenCount(`${options.systemPrompt}\n${options.userPrompt}`),
			outputTokens: estimateTokenCount(out),
			cachedTokens: 0,
			estimated: true,
			httpRequests: 1,
		})
		return out
	}

	private computeMockText(options: { systemPrompt: string; userPrompt: string }): string {
		if (options.systemPrompt.includes('MEETING_WHITEBOARD_EXTRACTOR_V1')) {
			const dataMatch = options.userPrompt.match(/<MEETING_DATA>\s*([\s\S]*?)\s*<\/MEETING_DATA>/)
			const body = dataMatch?.[1]?.trim() ?? ''
			const speakerAliases: string[] = []
			const compactTurns: Array<{ alias: string; speaker: string; text: string }> = []
			const decisions: string[] = []
			const risks: string[] = []
			let overview = ''

			if (body.startsWith('{')) {
				try {
					const parsed = JSON.parse(body) as {
						candidateSpeakers?: Array<{ speakerKey: string; identityKind: string }>
						notes?: { overview?: string; decisions?: string[]; risks?: string[] }
						turns?: Array<{ turnId: string; speakerKey: string; text: string }>
					}
					for (const sp of parsed.candidateSpeakers ?? []) {
						if (sp.identityKind !== 'mentioned_only') speakerAliases.push(sp.speakerKey)
					}
					for (const t of parsed.turns ?? []) {
						compactTurns.push({ alias: t.turnId, speaker: t.speakerKey, text: t.text })
					}
					overview = parsed.notes?.overview?.trim() ?? ''
					decisions.push(...(parsed.notes?.decisions ?? []))
					risks.push(...(parsed.notes?.risks ?? []))
				} catch {
					// Fallback below
				}
			} else {
				let section = ''
				for (const line of body.split('\n')) {
					const trimmed = line.trim()
					if (!trimmed) continue
					if (
						trimmed === 'SPEAKERS:' ||
						trimmed === 'NOTES:' ||
						trimmed === 'ANNOTATIONS:' ||
						trimmed === 'TRANSCRIPT:'
					) {
						section = trimmed
						continue
					}
					if (section === 'SPEAKERS:') {
						const eq = trimmed.indexOf('=')
						if (eq > 0) speakerAliases.push(trimmed.slice(0, eq).trim())
					} else if (section === 'NOTES:') {
						if (trimmed.startsWith('overview:')) overview = trimmed.slice('overview:'.length).trim()
						else if (trimmed.startsWith('decision:')) {
							decisions.push(trimmed.slice('decision:'.length).trim())
						} else if (trimmed.startsWith('risk:')) {
							risks.push(trimmed.slice('risk:'.length).trim())
						}
					} else if (section === 'TRANSCRIPT:') {
						const parts = trimmed.split('|')
						if (parts.length >= 4) {
							compactTurns.push({
								alias: parts[0] ?? 'T1',
								speaker: parts[2] ?? 'S1',
								text: parts
									.slice(3)
									.join('|')
									.replace(/\s*\[!\]$/, '')
									.trim(),
							})
						}
					}
				}
			}

			const firstTurn = compactTurns[0]
			const secondTurn = compactTurns[1] ?? firstTurn
			const primarySpeaker = firstTurn?.speaker ?? speakerAliases[0] ?? 'S1'
			const secondarySpeaker =
				secondTurn?.speaker ?? speakerAliases[1] ?? speakerAliases[0] ?? primarySpeaker
			const effectiveOverview = overview || '围绕双库隔离与插件化输出方案完成关键架构对齐。'

			return JSON.stringify({
				topics: [
					{
						title: '存储隔离与插件架构方案',
						status: decisions.length > 0 ? 'decided' : 'open',
						pattern: 'option_tradeoff',
						viewpoints: [
							{
								s: primarySpeaker,
								stance: 'proposal',
								claim: firstTurn?.text.slice(0, 72) || effectiveOverview.slice(0, 72),
								...(firstTurn
									? { t: [firstTurn.alias], q: firstTurn.text.slice(0, 40) }
									: { q: effectiveOverview.slice(0, 40) }),
							},
							{
								s: secondarySpeaker,
								stance: risks.length > 0 ? 'question' : 'support',
								claim:
									secondTurn?.text.slice(0, 72) ||
									decisions[0]?.slice(0, 72) ||
									'确认按只读不可变包与懒加载查看器分步推进',
								...(secondTurn
									? { t: [secondTurn.alias], q: secondTurn.text.slice(0, 40) }
									: { q: (decisions[0] ?? effectiveOverview).slice(0, 40) }),
							},
						],
						nodes: [
							{ id: 'n1', kind: 'concept', label: '本地数据隔离基线', s: [primarySpeaker] },
							{
								id: 'n2',
								kind: 'decision',
								label: (decisions[0] ?? '确定按单机只读 MVP 落地').slice(0, 32),
								s: [secondarySpeaker],
							},
						],
						edges: [{ from: 'n1', to: 'n2', rel: 'leads_to', label: '收敛结论' }],
						summary: {
							headline: '核心方案与边界收敛',
							conclusion: effectiveOverview,
							metrics: [],
							comparisons: [],
							risks: risks.slice(0, 3),
							openQuestions: [],
						},
					},
				],
				crossLinks: [],
			})
		}
		if (options.systemPrompt.includes('TRANSCRIPT_REFINER')) {
			const jsonMatch = options.userPrompt.match(/TURNS_JSON:\s*(\[[\s\S]*\])/)
			if (jsonMatch?.[1]) {
				try {
					const items = JSON.parse(jsonMatch[1]) as Array<{ id: string; text: string }>
					const refined = items.map((item) => {
						let clean = item.text.replace(/(?:呃、|嗯、|那个那个|就是说)/g, '').trim()
						if (clean.length >= 36 && !clean.includes('\n\n')) {
							const mid = Math.floor(clean.length / 2)
							const splitIdx = clean.search(/[，。][^，。]*$/)
							const cut =
								splitIdx > 12 && splitIdx < clean.length - 8
									? splitIdx + 1
									: clean.indexOf('，', Math.max(10, mid - 12)) + 1 ||
										clean.indexOf('。', Math.max(10, mid - 12)) + 1
							if (cut > 10 && cut < clean.length - 6) {
								clean = `${clean.slice(0, cut).trim()}\n\n${clean.slice(cut).trim()}`
							}
						}
						return { id: item.id, text: clean || item.text }
					})
					return JSON.stringify({ turns: refined })
				} catch {
					return JSON.stringify({ turns: [] })
				}
			}
		}
		if (options.systemPrompt.includes('Translate') || options.systemPrompt.includes('翻译')) {
			return '已对齐：采用 SQLite 双库存储并启用无密钥 MAI 双擎转录。'
		}
		if (options.systemPrompt.includes('JSON')) {
			const availMatch = options.userPrompt.match(/Available Tags:\s*(\[[^\n]*\])/)
			let pickedTags: string[] = []
			if (availMatch?.[1]) {
				try {
					const parsed = JSON.parse(availMatch[1]) as Array<{ id: string; name: string }>
					if (parsed[0]?.name) pickedTags = [parsed[0].name]
				} catch {
					pickedTags = []
				}
			}
			return JSON.stringify({
				title: 'Rosō 双库存储与双擎转录评审定稿',
				tags: pickedTags,
				overview: '会议围绕 Rosō 双库存储、无密钥 MAI 双擎与多语言插件架构达成一致。',
				decisions: [
					'配置写入 ~/.roso/app.sqlite（0600），.env 仅作默认种子',
					'会中采用 MAI-Transcribe-2-Streaming，会后使用 MAI-Transcribe-2.5 校准说话人',
				],
				actions: [{ id: 'act-1', text: '完成双轨真实回放验收', owner: '我', done: false }],
				risks: ['需要确认插件外部网络权限提示交互'],
				slides: [
					{
						title: 'Rosō 核心架构结论',
						bullets: ['SQLite 双库隔离密钥与会议目录', '无密钥 Entra ID 双擎转录'],
						notes: '总结本场核心架构共识。',
					},
					{
						title: '后续行动计划',
						bullets: ['接入真实会议回放自测', '开放 stdio JSON-RPC 插件生态'],
						notes: '明确责任人与时间线。',
					},
				],
			})
		}
		return '基于当前 Workspace 与转录：团队已确定页面配置落入 app.sqlite，且由 Daemon 后台托管录制不断流。'
	}

	async generateWithTools(options: {
		systemPrompt?: string
		userPrompt: string
		executeTool: (call: LlmToolCall) => Promise<unknown>
		onUsage?: (usage: LlmTokenUsage) => void
	}): Promise<{ text: string; toolCalls: LlmToolCall[] }> {
		const result = await this.runMockWithTools(options)
		options.onUsage?.({
			inputTokens: estimateTokenCount(`${options.systemPrompt ?? ''}\n${options.userPrompt}`),
			outputTokens: estimateTokenCount(`${result.text}\n${JSON.stringify(result.toolCalls)}`),
			cachedTokens: 0,
			estimated: true,
			httpRequests: 1,
		})
		return result
	}

	private async runMockWithTools(options: {
		systemPrompt?: string
		userPrompt: string
		executeTool: (call: LlmToolCall) => Promise<unknown>
	}): Promise<{ text: string; toolCalls: LlmToolCall[] }> {
		const calls: LlmToolCall[] = []
		if (options.systemPrompt?.includes('meeting copilot')) {
			const text = await this.generateText({
				systemPrompt: options.systemPrompt,
				userPrompt: options.userPrompt,
			})
			return { text, toolCalls: [] }
		}
		if (options.systemPrompt?.includes('VAULT_AI_AGENT')) {
			const isEnglish = options.systemPrompt.includes('You are Rosō Vault AI')
			const questionMatch = options.userPrompt.match(/CURRENT_QUESTION:\s*([\s\S]+)$/)
			const question = (questionMatch?.[1] ?? '').trim()
			const modeMatch = options.userPrompt.match(/MODE:\s*(\w+)/)
			const mode = modeMatch?.[1] ?? 'qa'
			const catalogMatches = [
				...options.userPrompt.matchAll(
					/^- \[([^\]]+)\] (\d{4}-\d{2}-\d{2}) \| ([^|]+) \| ([^|\n]+)/gm,
				),
			]
			const firstMeetingId = catalogMatches[0]?.[1]
			const searchTerm =
				question
					.replace(/[？?！!。，,]/g, ' ')
					.trim()
					.split(/\s+/)
					.find((w) => w.length >= 2) ?? ''

			const isScheduleQuery =
				/(?:日程|今天|明天|本周|这周|下周|上周|待开|安排|什么时候|几场会|schedule|upcoming|today|tomorrow|week|calendar)/i.test(
					question,
				)
			if (isScheduleQuery) {
				const schedCall: LlmToolCall = {
					id: 'tc-vai-schedule',
					name: 'query_schedule',
					arguments: {
						status: /(?:待开|upcoming|明天|tomorrow|准备)/i.test(question) ? 'pre' : 'all',
						limit: 15,
					},
				}
				calls.push(schedCall)
				await options.executeTool(schedCall)
			}

			if (searchTerm && !isScheduleQuery) {
				const searchCall: LlmToolCall = {
					id: 'tc-vai-search',
					name: 'search_meetings',
					arguments: { query: searchTerm.slice(0, 24), limit: 6 },
				}
				calls.push(searchCall)
				await options.executeTool(searchCall)
			}

			if (mode === 'actions') {
				const actionsCall: LlmToolCall = {
					id: 'tc-vai-actions',
					name: 'list_action_items',
					arguments: { status: 'all', limit: 20 },
				}
				calls.push(actionsCall)
				await options.executeTool(actionsCall)
			} else if (mode === 'timeline' || mode === 'compare') {
				const drCall: LlmToolCall = {
					id: 'tc-vai-dr',
					name: 'list_decisions_and_risks',
					arguments: { limit: 10 },
				}
				calls.push(drCall)
				await options.executeTool(drCall)
			}

			if (firstMeetingId) {
				const detailCall: LlmToolCall = {
					id: 'tc-vai-detail',
					name: 'read_meeting_detail',
					arguments: { meetingId: firstMeetingId, includeTurns: true },
				}
				calls.push(detailCall)
				await options.executeTool(detailCall)
			}

			const citedList = catalogMatches
				.slice(0, 3)
				.map((m) => `- **${(m[4] ?? '').trim()}** (${m[2]} · ${(m[3] ?? '').trim()})`)
				.join('\n')

			if (isEnglish) {
				return {
					text: [
						`### Cross-Meeting Synthesis (${mode.toUpperCase()})`,
						`Based on ${catalogMatches.length} scoped meeting(s) for **"${question || 'your query'}"**:`,
						'',
						citedList || '- Scoped meetings analyzed via Vault AI tools.',
						'',
						'**Key Takeaway**: Core architecture decisions, open action items, and cross-meeting risks have been reconciled with verified meeting citations below.',
					].join('\n'),
					toolCalls: calls,
				}
			}

			return {
				text: [
					`### 跨会议知识库综合分析（${mode === 'compare' ? '跨会对比' : mode === 'actions' ? '待办追踪' : mode === 'timeline' ? '演进脉络' : '综合问答'}）`,
					`围绕问题 **「${question || '跨会议梳理'}」**，已检索范围内共 ${catalogMatches.length} 场会议记录：`,
					'',
					citedList || '- 已完成范围内会议纪要与逐字稿核查。',
					'',
					'**核心结论**：团队已明确采用本地 SQLite 双库存储与 Daemon 托管录制方案，关键决议与未完成行动项已汇总并附带来源会议跳转。',
				].join('\n'),
				toolCalls: calls,
			}
		}

		const annMatch = options.userPrompt.match(
			/ANNOTATION_ID=([^\s\n]+).*?SCOPE=([^\s\n]+).*?TARGET=([^\s\n]+).*?NOTE=(.+)/s,
		)
		if (annMatch) {
			const [, annId = '', scope = 'workspace', targetId = 'summary', rawNote = ''] = annMatch
			const noteLine = rawNote.split('\n')[0]?.trim() ?? ''
			const termFix = noteLine.match(/是\s*([\w\-/.]+)\s*不是\s*([\w\-/.]+)/i)
			if (targetId === 'entities' || targetId.startsWith('ent-')) {
				const renameMatch = noteLine.match(/(?:改名为|改为|叫|是)\s*([^\s，,。；;]+)/)
				const speakerMatch = noteLine.match(/(远端-\d+|我)/)
				const relMatch =
					noteLine.match(/(?:负责|角色[：:]?)\s*([^，,。；;]+)/) ??
					noteLine.match(/关联[：:]?\s*(?!为?(?:远端-\d+|我))([^，,。；;]+)/)
				const nextName = renameMatch?.[1]?.trim() || noteLine.slice(0, 16)
				const quoteMatch = options.userPrompt.match(/QUOTE="([^"]+)"/)
				const oldQuoteName = quoteMatch?.[1]?.split(/[\s(（]/)[0]?.trim()
				const call: LlmToolCall = {
					id: 'tc-ent',
					name: 'upsert_entity',
					arguments: {
						...(targetId.startsWith('ent-') ? { entityId: targetId } : {}),
						name: nextName,
						kind: speakerMatch ? 'person' : 'project',
						...(speakerMatch ? { speakerLabel: speakerMatch[1] } : {}),
						...(relMatch ? { relation: relMatch[0].trim() } : {}),
						...(oldQuoteName && oldQuoteName !== '人物与名称' && oldQuoteName !== nextName
							? { previousNames: [oldQuoteName] }
							: {}),
						propagate: true,
					},
				}
				calls.push(call)
				await options.executeTool(call)
			} else if (scope === 'transcript' && termFix) {
				const call: LlmToolCall = {
					id: 'tc-term',
					name: 'replace_term_globally',
					arguments: { wrong: termFix[2], right: termFix[1], addToGlossary: true },
				}
				calls.push(call)
				await options.executeTool(call)
			} else if (targetId === 'summary') {
				const call: LlmToolCall = {
					id: 'tc-sum',
					name: 'update_executive_summary',
					arguments: { addDecision: noteLine },
				}
				calls.push(call)
				await options.executeTool(call)
			} else if (/图|流程|时序/.test(noteLine)) {
				const call: LlmToolCall = {
					id: 'tc-diag',
					name: 'add_block',
					arguments: {
						nodeId: targetId.startsWith('node-') ? targetId : 'node-01',
						type: 'diagram',
						caption: noteLine.slice(0, 28),
						steps: ['Web 设置页', 'PUT /api/settings', 'app.sqlite', 'Daemon 读取'],
					},
				}
				calls.push(call)
				await options.executeTool(call)
			} else {
				const call: LlmToolCall = {
					id: 'tc-upd',
					name: 'update_block',
					arguments: { blockId: targetId, appendText: noteLine },
				}
				calls.push(call)
				await options.executeTool(call)
			}

			const resolveCall: LlmToolCall = {
				id: 'tc-res',
				name: 'resolve_annotation',
				arguments: { annotationId: annId, summary: '已按批注完成修订' },
			}
			calls.push(resolveCall)
			await options.executeTool(resolveCall)
			return { text: '已处理用户批注', toolCalls: calls }
		}

		const availTagMatch = options.userPrompt.match(/AVAILABLE_TAGS:\s*(\[[^\n]*\])/)
		let pickedTagIds: string[] | undefined
		if (availTagMatch?.[1]) {
			try {
				const parsed = JSON.parse(availTagMatch[1]) as Array<{ id?: string }>
				if (parsed[0]?.id) pickedTagIds = [parsed[0].id]
			} catch {
				pickedTagIds = undefined
			}
		}

		if (
			options.userPrompt.includes('RUN_MODE: CONSOLIDATION') &&
			options.userPrompt.includes('"id":"node-01"')
		) {
			const readNodeCall: LlmToolCall = {
				id: 'tc-read-node',
				name: 'read_workspace_node',
				arguments: { nodeId: 'node-01' },
			}
			calls.push(readNodeCall)
			await options.executeTool(readNodeCall)
		}

		const deltaSection = options.userPrompt.split('DELTA_TRANSCRIPT:')[1] ?? ''
		if (
			/(?:拜拜|散会|今天就到这里|先这样|再见|\bgoodbye\b|\bbye\b|\bthat'?s a wrap\b)/i.test(
				deltaSection,
			)
		) {
			const endCall: LlmToolCall = {
				id: 'tc-suggest-end',
				name: 'suggest_end_meeting',
				arguments: {
					reason: '检测到参会者告别并宣布会议结束',
					confidence: 0.92,
				},
			}
			calls.push(endCall)
			await options.executeTool(endCall)
		}

		const refineMatch = options.userPrompt.match(/\[needs-refine \| ([^\s|]+) \|[^\]]*\] ([^\n]+)/)
		if (refineMatch?.[1] && refineMatch?.[2]) {
			const cleanedFillers = refineMatch[2].trim().replace(/^(?:呃|嗯|那个|就是说)[、，,\s]*/g, '')
			const cleaned =
				cleanedFillers.length > 36
					? cleanedFillers.replace(/([，。])\s*/, '$1\n\n')
					: cleanedFillers
			const refineCall: LlmToolCall = {
				id: 'tc-refine',
				name: 'refine_transcript_turn',
				arguments: { turnId: refineMatch[1], text: cleaned },
			}
			calls.push(refineCall)
			await options.executeTool(refineCall)
		}

		const metaCall: LlmToolCall = {
			id: 'tc-meta',
			name: 'update_meeting_meta',
			arguments: {
				title: 'SQLite 双库与 MAI 双擎评审',
				description: '确定 SQLite 双库配置与无密钥双擎转录方案。',
				...(pickedTagIds ? { tagIds: pickedTagIds } : {}),
			},
		}
		calls.push(metaCall)
		await options.executeTool(metaCall)

		const nodeCall: LlmToolCall = {
			id: 'tc-node',
			name: 'append_timeline_node',
			arguments: { nodeId: 'node-01', time: '00:00 - 00:05', title: '核心议题梳理' },
		}
		calls.push(nodeCall)
		await options.executeTool(nodeCall)

		const blockCall: LlmToolCall = {
			id: 'tc-blk',
			name: 'add_block',
			arguments: {
				nodeId: 'node-01',
				type: 'list',
				style: 'bullet',
				items: ['双轨独立录音落盘', '单写者 AI 时间线演进'],
			},
		}
		calls.push(blockCall)
		await options.executeTool(blockCall)

		const entCall: LlmToolCall = {
			id: 'tc-ent-1',
			name: 'upsert_entity',
			arguments: {
				entityId: 'ent-01',
				name: 'Magpie',
				kind: 'project',
				relation: '本地 LLM 网关',
			},
		}
		calls.push(entCall)
		await options.executeTool(entCall)

		if (!options.userPrompt.includes('"speakerLabel":"远端-1"')) {
			const entCall2: LlmToolCall = {
				id: 'tc-ent-2',
				name: 'upsert_entity',
				arguments: {
					entityId: 'ent-02',
					name: '远端-1',
					kind: 'person',
					speakerLabel: '远端-1',
					relation: '参会协作者',
				},
			}
			calls.push(entCall2)
			await options.executeTool(entCall2)
		}

		const isStudyOrTalk =
			options.userPrompt.includes('MEETING_SCENE: 学习课程') ||
			options.userPrompt.includes('MEETING_SCENE: 讲座')
		const sumCall: LlmToolCall = {
			id: 'tc-exec',
			name: 'update_executive_summary',
			arguments: {
				overview: '已完成双轨存储与无密钥转录方案对齐。',
				addDecision: '采用 app.sqlite + roso.sqlite 双库架构',
				...(isStudyOrTalk ? {} : { addAction: { text: '跟进真实会议音频回放测试', owner: '我' } }),
			},
		}
		calls.push(sumCall)
		await options.executeTool(sumCall)

		return { text: '周期梳理完成', toolCalls: calls }
	}

	async probeConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
		return { ok: true, latencyMs: 4, message: 'Roso 连接正常' }
	}
}
