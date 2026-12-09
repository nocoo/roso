import { readFileSync } from 'node:fs'
import WebSocket from 'ws'
import type { AudioTrack, ReasoningEffort } from '../shared/types.ts'

export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
export const DEFAULT_GEMINI_STREAMING_MODEL = 'gemini-3.5-transcribe-live'
export const DEFAULT_GEMINI_BATCH_MODEL = 'gemini-3.5-transcribe'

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

export interface SttStreamSession {
	pushPcm(track: AudioTrack, pcm16: Int16Array, timestampMs: number): void
	commit(): void
	forceSplit?(options: { reason: 'speaker_change'; nextSpeakerLabel?: string }): void
	close(): Promise<void>
}

export interface FastTranscribedPhrase {
	speaker: number
	locale: string
	offsetMs: number
	durationMs: number
	text: string
}

export interface SttProvider {
	readonly id: string
	readonly capabilities: SttCapabilities
	createStreamSession(options: {
		track: AudioTrack
		language?: string
		hotwords?: string[]
		onEvent: (event: SttTranscriptEvent) => void
	}): Promise<SttStreamSession>
	transcribeFile?(options: {
		wavPath: string
		hotwords?: string[]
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
	generateText(options: {
		systemPrompt: string
		userPrompt: string
		reasoningEffort?: ReasoningEffort
	}): Promise<string>
	generateWithTools(options: {
		systemPrompt: string
		userPrompt: string
		tools: readonly LlmToolDefinition[]
		reasoningEffort?: ReasoningEffort
		maxSteps?: number
		executeTool: (call: LlmToolCall) => Promise<unknown>
	}): Promise<{ text: string; toolCalls: LlmToolCall[] }>
	probeConnection?(): Promise<{ ok: boolean; latencyMs: number; message: string }>
}

const MAX_HYPOTHESIS_OVERLAP = 80
const TRAILING_PUNCT_RE = /^[，。！？、；：,.!?;:)\]}”’》」』]/
const TRAILING_NO_SPACE_RE = /[\s\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff（([{"“‘《「『]$/

export function dedupeHypothesis(confirmed: string, hypothesis: string): string {
	if (!confirmed || !hypothesis) return hypothesis
	const limit = Math.min(confirmed.length, hypothesis.length, MAX_HYPOTHESIS_OVERLAP)
	for (let length = limit; length > 0; length--) {
		if (confirmed.endsWith(hypothesis.slice(0, length))) {
			return hypothesis.slice(length)
		}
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

export function splitAtSentenceBoundary(
	text: string,
): { head: string; tail: string; sentenceCount: number } | null {
	const cleaned = normalizeCjkSpacing(text).trim()
	if (!cleaned) return null

	let lastBoundary = -1
	let sentenceCount = 0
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
			sentenceCount += 1
			lastBoundary = end
			i = end
			continue
		}

		const after = cleaned[end] ?? ''
		const atEndOrSpace = end >= cleaned.length || /\s/.test(after) || CJK_CHAR_RE.test(after)
		const before = cleaned.slice(0, i)
		const isEllipsis = end - i >= 2 && cleaned.slice(i, i + 2) === '..'
		if (atEndOrSpace && (ch !== '.' || isEllipsis || !ABBREV_BEFORE_DOT_RE.test(before))) {
			sentenceCount += 1
			lastBoundary = end
		}
		i = end
	}

	if (lastBoundary <= 0) return null
	const head = cleaned.slice(0, lastBoundary).trim()
	const tail = cleaned.slice(lastBoundary).trim()
	return head ? { head, tail, sentenceCount } : null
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

export function stripGraduatedPrefix(graduatedPrefix: string, incoming: string): string {
	const cleaned = normalizeCjkSpacing(incoming).trim()
	const prefix = normalizeCjkSpacing(graduatedPrefix).trim()
	if (!prefix || !cleaned) return cleaned
	if (cleaned === prefix || prefix.endsWith(cleaned)) return ''
	if (cleaned.startsWith(prefix)) return cleaned.slice(prefix.length).trim()
	if (prefix.length >= 10) {
		const anchor = prefix.slice(-Math.min(28, prefix.length))
		const idx = cleaned.indexOf(anchor)
		if (idx >= 0) {
			return cleaned.slice(idx + anchor.length).trim()
		}
	}
	return dedupeHypothesis(prefix, cleaned).trim()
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

export interface GeminiSttOptions {
	apiKey: string
	baseUrl?: string
	streamingModel?: string
	batchModel?: string
	longPauseMs?: number
	sentencePauseMs?: number
	softSentenceChars?: number
	multiSentenceChars?: number
	sentenceAgeMs?: number
	maxParagraphMs?: number
	amplitudeThreshold?: number
	flushGraceMs?: number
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
	private readonly longPauseMs: number
	private readonly sentencePauseMs: number
	private readonly softSentenceChars: number
	private readonly multiSentenceChars: number
	private readonly sentenceAgeMs: number
	private readonly maxParagraphMs: number
	private readonly amplitudeThreshold: number
	private readonly flushGraceMs: number
	private readonly createWs: (url: string) => WebSocket
	private readonly fetchFn: typeof globalThis.fetch

	constructor(options: GeminiSttOptions) {
		this.apiKey = options.apiKey.trim()
		this.baseUrl = (options.baseUrl?.trim() || DEFAULT_GEMINI_API_BASE_URL).replace(/\/+$/, '')
		this.streamingModel = options.streamingModel?.trim() || DEFAULT_GEMINI_STREAMING_MODEL
		this.batchModel = options.batchModel?.trim() || DEFAULT_GEMINI_BATCH_MODEL
		this.longPauseMs = options.longPauseMs ?? 2200
		this.sentencePauseMs = options.sentencePauseMs ?? 1100
		this.softSentenceChars = options.softSentenceChars ?? 130
		this.multiSentenceChars = options.multiSentenceChars ?? 75
		this.sentenceAgeMs = options.sentenceAgeMs ?? 12_000
		this.maxParagraphMs = options.maxParagraphMs ?? 60_000
		this.amplitudeThreshold = options.amplitudeThreshold ?? 380
		this.flushGraceMs = options.flushGraceMs ?? 250
		this.createWs =
			options.createWebSocket ?? ((url) => new WebSocket(url, { handshakeTimeout: 15_000 }))
		this.fetchFn = options.fetchImpl ?? globalThis.fetch
	}

	async createStreamSession(options: {
		track: AudioTrack
		language?: string
		hotwords?: string[]
		onEvent: (event: SttTranscriptEvent) => void
	}): Promise<SttStreamSession> {
		if (!this.apiKey) {
			throw new Error('Gemini API key is not configured')
		}
		const wsUrl = buildGeminiLiveWsUrl(this.baseUrl, this.apiKey)
		const ws = this.createWs(wsUrl)

		let lastStartMs = 0
		let paragraphStartMs: number | null = null
		let speechStartMs: number | null = null
		let lastSpeechEndMs = 0
		let latestTimestampMs = 0
		let committedText = ''
		let hypothesisText = ''
		let graduatedPrefix = ''
		let stableInterimHead = ''
		let stableInterimHits = 0
		let hasSpeechInParagraph = false
		let speechMsInParagraph = 0
		let silentMsSinceSpeech = 0
		let pendingCommitFlush = false
		let flushTimer: ReturnType<typeof setTimeout> | null = null
		let ready = false
		const pendingChunks: string[] = []
		let speakerLabel = options.track === 'mic' ? '我' : '远端'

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

		const emitInterim = () => {
			const fullText = joinTranscriptSegment(committedText, hypothesisText)
			if (!fullText) return
			const displayHypothesis =
				committedText && fullText.startsWith(committedText)
					? fullText.slice(committedText.length)
					: hypothesisText
			const startMs = paragraphStartMs ?? speechStartMs ?? latestTimestampMs
			const endMs = Math.max(startMs, lastSpeechEndMs > 0 ? lastSpeechEndMs : latestTimestampMs)
			options.onEvent({
				type: 'interim',
				track: options.track,
				speakerLabel,
				text: fullText,
				confirmedText: committedText,
				hypothesisText: displayHypothesis,
				startMs,
				endMs,
			})
		}

		const emitGraduatedChunk = (
			head: string,
			remainingCommitted: string,
			remainingHypothesis: string,
			recordPrefix: boolean,
		) => {
			const cleanHead = normalizeCjkSpacing(head).trim()
			if (!cleanHead) return

			const startMs = paragraphStartMs ?? speechStartMs ?? lastStartMs
			const rawEndMs = Math.max(startMs, lastSpeechEndMs > 0 ? lastSpeechEndMs : latestTimestampMs)
			const totalLen = cleanHead.length + remainingCommitted.length + remainingHypothesis.length
			const hasRemainder = Boolean(remainingCommitted || remainingHypothesis)
			const endMs = hasRemainder
				? Math.max(
						startMs,
						Math.round(startMs + (rawEndMs - startMs) * (cleanHead.length / Math.max(1, totalLen))),
					)
				: rawEndMs

			committedText = remainingCommitted
			hypothesisText = remainingHypothesis
			stableInterimHead = ''
			stableInterimHits = 0
			if (recordPrefix) {
				graduatedPrefix = joinTranscriptSegment(graduatedPrefix, cleanHead).slice(-400)
			}

			paragraphStartMs = hasRemainder ? endMs : null
			speechStartMs = hasRemainder ? endMs : null
			if (!hasRemainder) {
				lastSpeechEndMs = 0
				hasSpeechInParagraph = false
				speechMsInParagraph = 0
				silentMsSinceSpeech = 0
			} else {
				speechMsInParagraph = Math.max(0, rawEndMs - endMs)
				silentMsSinceSpeech = 0
			}

			options.onEvent({
				type: 'final',
				track: options.track,
				speakerLabel,
				text: cleanHead,
				startMs,
				endMs,
			})
			lastStartMs = endMs

			if (hasRemainder) {
				emitInterim()
			}
		}

		const tryGraduateStabilized = (forceByCap = false): boolean => {
			if (committedText) {
				const split = splitAtSentenceBoundary(committedText)
				if (split) {
					const score = weightedTranscriptLength(split.head)
					const readyBySize =
						score >= this.softSentenceChars ||
						(split.sentenceCount >= 2 && score >= this.multiSentenceChars) ||
						(speechMsInParagraph >= this.sentenceAgeMs && score >= 24)
					if (readyBySize || forceByCap) {
						emitGraduatedChunk(split.head, split.tail, hypothesisText, false)
						return true
					}
				}
			}

			if (hypothesisText) {
				const combined = joinTranscriptSegment(committedText, hypothesisText)
				const combinedSplit = splitAtSentenceBoundary(combined)
				if (combinedSplit) {
					const headScore = weightedTranscriptLength(combinedSplit.head)
					const tailScore = weightedTranscriptLength(combinedSplit.tail)
					const readyBySize =
						headScore >= this.softSentenceChars ||
						(combinedSplit.sentenceCount >= 2 && headScore >= this.multiSentenceChars)
					const hypHead = committedText
						? stripGraduatedPrefix(committedText, combinedSplit.head)
						: combinedSplit.head
					if (forceByCap) {
						if (hypHead) {
							graduatedPrefix = joinTranscriptSegment(graduatedPrefix, hypHead).slice(-400)
						}
						emitGraduatedChunk(combinedSplit.head, '', combinedSplit.tail, false)
						return true
					}
					if (readyBySize && tailScore >= 16) {
						if (
							stableInterimHead &&
							(combinedSplit.head === stableInterimHead ||
								combinedSplit.head.startsWith(stableInterimHead))
						) {
							stableInterimHits += 1
						} else {
							stableInterimHead = combinedSplit.head
							stableInterimHits = 1
						}
						if (stableInterimHits >= 2) {
							if (hypHead) {
								graduatedPrefix = joinTranscriptSegment(graduatedPrefix, hypHead).slice(-400)
							}
							emitGraduatedChunk(combinedSplit.head, '', combinedSplit.tail, false)
							return true
						}
					}
					return false
				}
			}

			if (forceByCap) {
				if (committedText) {
					const clause = splitAtClauseBoundary(committedText)
					if (clause?.head) {
						emitGraduatedChunk(clause.head, clause.tail, hypothesisText, false)
						return true
					}
					emitGraduatedChunk(committedText, '', hypothesisText, false)
					return true
				}
				if (hypothesisText) {
					const clause = splitAtClauseBoundary(hypothesisText)
					if (clause?.head) {
						emitGraduatedChunk(clause.head, '', clause.tail, true)
						return true
					}
					emitGraduatedChunk(hypothesisText, '', '', true)
					return true
				}
			}
			return false
		}

		const flushAll = () => {
			if (flushTimer) {
				clearTimeout(flushTimer)
				flushTimer = null
			}
			pendingCommitFlush = false
			const finalText = joinTranscriptSegment(committedText, hypothesisText).trim()
			if (finalText) {
				emitGraduatedChunk(finalText, '', '', true)
				return
			}
			committedText = ''
			hypothesisText = ''
			stableInterimHead = ''
			stableInterimHits = 0
			paragraphStartMs = null
			speechStartMs = null
			lastSpeechEndMs = 0
			hasSpeechInParagraph = false
			speechMsInParagraph = 0
			silentMsSinceSpeech = 0
		}

		const requestExplicitCommit = () => {
			if (pendingCommitFlush) return
			pendingCommitFlush = true
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
			}
			flushTimer = setTimeout(() => {
				flushTimer = null
				flushAll()
			}, this.flushGraceMs)
		}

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
					speakerLabel,
					text: '',
					startMs: lastStartMs,
					endMs: latestTimestampMs,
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

				if (msg.error && typeof msg.error === 'object') {
					const errObj = msg.error as Record<string, unknown>
					const errMsg = String(errObj.message ?? errObj.status ?? 'Gemini transcription error')
					options.onEvent({
						type: 'error',
						track: options.track,
						speakerLabel,
						text: '',
						startMs: lastStartMs,
						endMs: latestTimestampMs,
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

				const rawInterim = serverContent.interimInputTranscription?.text?.trim()
				if (rawInterim) {
					const deduped = stripGraduatedPrefix(graduatedPrefix, rawInterim)
					if (deduped) {
						if (paragraphStartMs === null) paragraphStartMs = speechStartMs ?? latestTimestampMs
						hypothesisText = deduped
						if (!tryGraduateStabilized(false)) {
							emitInterim()
						}
					}
				}

				const rawFinal = serverContent.inputTranscription?.text?.trim()
				if (rawFinal) {
					const deduped = stripGraduatedPrefix(graduatedPrefix, rawFinal)
					graduatedPrefix = ''
					if (deduped) {
						if (paragraphStartMs === null) paragraphStartMs = speechStartMs ?? latestTimestampMs
						committedText = joinTranscriptSegment(committedText, deduped)
						hypothesisText = ''
						if (pendingCommitFlush) {
							flushAll()
						} else if (!tryGraduateStabilized(false)) {
							emitInterim()
						}
					} else if (pendingCommitFlush) {
						flushAll()
					}
				}
			})
		})

		return {
			pushPcm: (_track, pcm16, timestampMs) => {
				latestTimestampMs = timestampMs
				const bytes = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
				const b64 = bytes.toString('base64')
				if (!ready) {
					if (pendingChunks.length < 256) pendingChunks.push(b64)
					return
				}
				if (ws.readyState !== WebSocket.OPEN) return

				sendAudioChunk(b64)

				let maxAmp = 0
				for (let i = 0; i < pcm16.length; i++) {
					const amp = Math.abs(pcm16[i] ?? 0)
					if (amp > maxAmp) maxAmp = amp
				}
				const chunkMs = (pcm16.length / 16000) * 1000

				if (maxAmp >= this.amplitudeThreshold) {
					const frameStartMs = Math.max(0, Math.round(timestampMs - chunkMs))
					if (speechStartMs === null) speechStartMs = frameStartMs
					lastSpeechEndMs = Math.max(lastSpeechEndMs, timestampMs)
					hasSpeechInParagraph = true
					silentMsSinceSpeech = 0
					speechMsInParagraph += chunkMs
					if (speechMsInParagraph >= this.maxParagraphMs && (committedText || hypothesisText)) {
						tryGraduateStabilized(true)
					}
					return
				}

				if (!hasSpeechInParagraph && !committedText && !hypothesisText) return
				silentMsSinceSpeech += chunkMs
				speechMsInParagraph += chunkMs

				if (pendingCommitFlush) return

				const buffered = joinTranscriptSegment(committedText, hypothesisText).trim()
				if (!buffered) {
					if (silentMsSinceSpeech >= this.longPauseMs) {
						hasSpeechInParagraph = false
						silentMsSinceSpeech = 0
					}
					return
				}

				// Signal 1 (strongest): long silence graduates turn without resetting the live stream
				if (silentMsSinceSpeech >= this.longPauseMs) {
					emitGraduatedChunk(buffered, '', '', true)
					return
				}

				// Signal 1b: natural pause at a sentence terminator graduates cleanly
				if (silentMsSinceSpeech >= this.sentencePauseMs && endsWithSentenceBoundary(buffered)) {
					emitGraduatedChunk(buffered, '', '', true)
					return
				}

				// Signal 2: graduate any stabilized finished sentences while leaving the unfinished tail live
				if (silentMsSinceSpeech >= this.sentencePauseMs && (committedText || hypothesisText)) {
					tryGraduateStabilized(false)
				}
			},
			commit() {
				if (committedText || hypothesisText) {
					requestExplicitCommit()
					return
				}
				if (ws.readyState === WebSocket.OPEN) {
					pendingCommitFlush = true
					ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
				}
			},
			forceSplit(splitOpts) {
				if (committedText) {
					// Graduate already-stabilized text under previous speaker; keep nascent hypothesis flowing for new speaker
					emitGraduatedChunk(committedText, '', hypothesisText, false)
				} else if (hypothesisText) {
					emitGraduatedChunk(hypothesisText, '', '', true)
				}
				if (splitOpts.nextSpeakerLabel?.trim()) {
					speakerLabel = splitOpts.nextSpeakerLabel.trim()
					if (hypothesisText) emitInterim()
				}
			},
			close: async () => {
				if (ws.readyState === WebSocket.OPEN) {
					pendingCommitFlush = true
					ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
					await new Promise((r) => setTimeout(r, this.flushGraceMs))
				}
				flushAll()
				if (ws.readyState === WebSocket.OPEN) {
					ws.close(1000, 'done')
				}
			},
		}
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
	}): Promise<FastTranscribedPhrase[]> {
		if (!this.apiKey) {
			throw new Error('Gemini API key is not configured')
		}
		const wavBytes = readFileSync(options.wavPath)
		const transcriptionConfig: Record<string, unknown> = {
			mode: {
				type: 'verbatim',
				diarization_mode: 'speaker',
				timestamp_granularities: ['word'],
			},
		}
		if (options.hotwords && options.hotwords.length > 0) {
			transcriptionConfig.custom_vocabulary = options.hotwords.slice(0, 1000)
		}

		const res = await this.fetchFn(`${this.baseUrl}/interactions`, {
			method: 'POST',
			headers: {
				'x-goog-api-key': this.apiKey,
				'Content-Type': 'application/json',
			},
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
				message: 'Gemini STT 连接正常',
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

export class MagpieLlmProvider implements LlmProvider {
	readonly id = 'magpie'
	private readonly baseUrl: string
	private readonly model: string
	private readonly apiKey: string
	private readonly fetchFn: typeof globalThis.fetch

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
	}): Promise<string> {
		const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
			method: 'POST',
			headers: this.headers(),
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
		}
		if (data.error) {
			throw new Error(`LLM error: ${String(data.error.message ?? 'unknown').slice(0, 200)}`)
		}
		return (data.choices?.[0]?.message?.content ?? '').trim()
	}

	async generateWithTools(options: {
		systemPrompt: string
		userPrompt: string
		tools: readonly LlmToolDefinition[]
		reasoningEffort?: ReasoningEffort
		maxSteps?: number
		executeTool: (call: LlmToolCall) => Promise<unknown>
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
				throw new Error(`LLM tool error: ${String(data.error.message ?? 'unknown').slice(0, 200)}`)
			}
			const message = data.choices?.[0]?.message
			if (!message) break

			finalText = (message.content ?? '').trim()
			const rawCalls = message.tool_calls ?? []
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

	async transcribeFile(): Promise<FastTranscribedPhrase[]> {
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

	async generateText(options: { systemPrompt: string; userPrompt: string }): Promise<string> {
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
		userPrompt: string
		executeTool: (call: LlmToolCall) => Promise<unknown>
	}): Promise<{ text: string; toolCalls: LlmToolCall[] }> {
		const calls: LlmToolCall[] = []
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
