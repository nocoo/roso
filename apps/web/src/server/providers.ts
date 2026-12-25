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
	type: 'delta' | 'hypothesis' | 'interim' | 'final' | 'error'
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

export interface BatchWordTiming {
	text: string
	offsetMs: number
	durationMs: number
}

export interface BatchPhraseWindow {
	speaker?: number
	locale?: string
	offsetMs: number
	durationMs: number
	text: string
	words?: BatchWordTiming[]
}

export type BatchTimingMode = 'exact_word' | 'estimated_phrase' | 'stable_stream' | 'unavailable'

export type BatchErrorKind =
	'auth' | 'invalid_input' | 'rate_limited' | 'aborted' | 'empty' | 'transient'

export class BatchSttError extends Error {
	readonly kind: BatchErrorKind
	readonly status?: number
	readonly retryAfterMs?: number

	constructor(
		kind: BatchErrorKind,
		message: string,
		options?: { status?: number; retryAfterMs?: number; cause?: unknown },
	) {
		super(message, options?.cause ? { cause: options.cause } : undefined)
		this.name = 'BatchSttError'
		this.kind = kind
		this.status = options?.status
		this.retryAfterMs = options?.retryAfterMs
	}
}

export interface BatchWindowResult {
	timingMode: BatchTimingMode
	phrases: BatchPhraseWindow[]
	durationMs?: number
	provider: string
	model: string
}

export interface TranscribeBufferOptions {
	audioBuffer: Buffer
	mimeType?: 'audio/wav' | 'audio/mp4'
	fileName?: string
	enableDiarization?: boolean
	hotwords?: string[]
	language?: string
	timeoutMs?: number
	signal?: AbortSignal
	audioMeta?: {
		meetingId: string
		track: AudioTrack
		loSample: number
		hiSample: number
		purpose?: 'live_calibration' | 'stop_gap_recovery' | 'stop_calibration'
	}
}

export interface LiveBatchProvider {
	id: string
	modelName?: string
	endpointUrl?: string
	transcribeBuffer(options: TranscribeBufferOptions): Promise<BatchWindowResult>
}

const LOCAL_BATCH_PROVIDER_ID_SET = new Set(['kiwy-batch-stt', 'kiwy', 'kiwy-batch'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isLoopbackUrl(rawUrl: string | null | undefined): boolean {
	if (!rawUrl || !rawUrl.trim()) return false
	try {
		const parsed = new URL(rawUrl.trim())
		if (
			parsed.protocol !== 'http:' &&
			parsed.protocol !== 'https:' &&
			parsed.protocol !== 'ws:' &&
			parsed.protocol !== 'wss:'
		) {
			return false
		}
		if (parsed.username || parsed.password) return false
		return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
	} catch {
		return false
	}
}

export function isLocalBatchProviderId(providerId: string): boolean {
	return LOCAL_BATCH_PROVIDER_ID_SET.has(providerId)
}

export function isLoopbackLocalBatchProvider(
	provider: Pick<LiveBatchProvider, 'id' | 'endpointUrl'> | null | undefined,
): boolean {
	if (!provider || !LOCAL_BATCH_PROVIDER_ID_SET.has(provider.id)) return false
	return isLoopbackUrl(provider.endpointUrl)
}

export function parseRetryAfterMs(header: string | null): number | undefined {
	if (!header) return undefined
	const trimmed = header.trim()
	if (!trimmed) return undefined
	const seconds = Number(trimmed)
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.round(seconds * 1000)
	}
	const dateMs = Date.parse(trimmed)
	if (Number.isFinite(dateMs)) {
		return Math.max(0, dateMs - Date.now())
	}
	return undefined
}

export function classifyHttpBatchError(
	status: number,
	detail: string,
	retryAfterHeader: string | null,
	label: string,
): BatchSttError {
	const snippet = detail.slice(0, 240)
	if (status === 401 || status === 403) {
		return new BatchSttError('auth', `${label} HTTP ${status}: ${snippet}`, { status })
	}
	if (status === 429) {
		return new BatchSttError('rate_limited', `${label} HTTP 429: ${snippet}`, {
			status,
			retryAfterMs: parseRetryAfterMs(retryAfterHeader),
		})
	}
	if (status === 400 || status === 413 || status === 415 || status === 422) {
		return new BatchSttError('invalid_input', `${label} HTTP ${status}: ${snippet}`, { status })
	}
	return new BatchSttError('transient', `${label} HTTP ${status}: ${snippet}`, { status })
}

const GENERIC_HOTWORD_STOPSET = new Set([
	'team',
	'teams',
	'code',
	'test',
	'tests',
	'data',
	'file',
	'files',
	'time',
	'work',
	'item',
	'items',
	'loop',
	'chat',
	'call',
	'note',
	'notes',
	'sync',
	'user',
	'users',
	'list',
	'plan',
	'task',
	'tasks',
	'issue',
	'model',
	'models',
	'agent',
	'agents',
	'china',
	'meeting',
	'weekly',
	'review',
	'status',
	'update',
	'system',
	'report',
	'design',
	'feature',
	'project',
	'product',
	'service',
	'process',
	'support',
	'manager',
	'engineer',
	'principal',
	'software',
	'engineering',
])

const LATIN_PERSON_NAME_RE = /^[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}$/

export function detectDominantScript(text: string): 'neutral' | 'zh' | 'en' {
	if (!text) return 'neutral'
	const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) ?? []).length
	const latinWords = (text.match(/[A-Za-z]{2,}/g) ?? []).length
	if (cjk + latinWords < 12) return 'neutral'
	if (cjk >= latinWords * 1.4) return 'zh'
	if (latinWords >= cjk * 2) return 'en'
	return 'neutral'
}

export function buildBilingualSafeHotwords(options: {
	rawHotwords: readonly string[]
	attendeeChineseNames?: readonly string[]
	dominantScript: 'neutral' | 'zh' | 'en'
	maxCount?: number
}): string[] {
	const maxCount = options.maxCount ?? 200
	const out: string[] = []
	const seen = new Set<string>()
	const push = (term: string) => {
		const clean = term.trim()
		if (!clean || clean.length < 2) return
		const key = clean.toLowerCase()
		if (seen.has(key)) return
		if (GENERIC_HOTWORD_STOPSET.has(key)) return
		seen.add(key)
		out.push(clean)
	}

	if (options.dominantScript === 'zh') {
		for (const zhName of options.attendeeChineseNames ?? []) {
			push(zhName)
		}
	}

	for (const raw of options.rawHotwords) {
		const clean = raw.trim()
		if (!clean || clean.length < 2) continue
		const hasCjk = /[\u3400-\u4dbf\u4e00-\u9fff]/.test(clean)
		const isAllCapsAcronym = /^[A-Z0-9][A-Z0-9._-]{1,10}$/.test(clean)
		const isCamelOrTechnical = /[A-Z].*[A-Z]|[0-9._/-]/.test(clean)
		if (options.dominantScript === 'neutral') {
			if (hasCjk || isAllCapsAcronym || isCamelOrTechnical) {
				push(clean)
			}
			continue
		}
		if (options.dominantScript === 'zh') {
			if (LATIN_PERSON_NAME_RE.test(clean)) continue
			push(clean)
			continue
		}
		push(clean)
	}

	return out.slice(0, maxCount)
}

export interface SttCloseInfo {
	code: number
	reason: string
	intentional: boolean
}

export interface SttProvider {
	readonly id: string
	readonly modelName?: string
	readonly endpointUrl?: string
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
	transcribeBuffer?(options: TranscribeBufferOptions): Promise<BatchWindowResult>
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

export type LlmPhysicalCallHook = <R>(
	meta: { step: number; attempt: number; model: string },
	fn: () => Promise<R>,
) => Promise<R>

export interface LlmProvider {
	readonly id: string
	readonly modelName?: string
	readonly supportsPhysicalCallHook?: boolean
	generateText(options: {
		systemPrompt: string
		userPrompt: string
		reasoningEffort?: ReasoningEffort
		signal?: AbortSignal
		onUsage?: (usage: LlmTokenUsage) => void
		onPhysicalCall?: LlmPhysicalCallHook
	}): Promise<string>
	generateWithTools(options: {
		systemPrompt: string
		userPrompt: string
		tools: readonly LlmToolDefinition[]
		reasoningEffort?: ReasoningEffort
		maxSteps?: number
		executeTool: (call: LlmToolCall) => Promise<unknown>
		onUsage?: (usage: LlmTokenUsage) => void
		onPhysicalCall?: LlmPhysicalCallHook
	}): Promise<{ text: string; toolCalls: LlmToolCall[] }>
	probeConnection?(): Promise<{ ok: boolean; latencyMs: number; message: string }>
}

export interface GeminiSttOptions {
	apiKey: string
	baseUrl?: string
	streamingModel?: string
	batchModel?: string
	flushGraceMs?: number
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
	private readonly flushGraceMs: number
	private readonly diarizationMaxMs: number
	private readonly createWs: (url: string) => WebSocket
	private readonly fetchFn: typeof globalThis.fetch

	constructor(options: GeminiSttOptions) {
		this.apiKey = options.apiKey.trim()
		this.baseUrl = (options.baseUrl?.trim() || DEFAULT_GEMINI_API_BASE_URL).replace(/\/+$/, '')
		this.streamingModel = options.streamingModel?.trim() || DEFAULT_GEMINI_STREAMING_MODEL
		this.batchModel = options.batchModel?.trim() || DEFAULT_GEMINI_BATCH_MODEL
		this.flushGraceMs = options.flushGraceMs ?? 250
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
		const defaultSpeaker = options.track === 'mic' ? '我' : '远端'

		let ready = false
		let intentionalClose = false
		let closeNotified = false
		let latestTimestampMs = 0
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
					speakerLabel: defaultSpeaker,
					text: '',
					startMs: latestTimestampMs,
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
						speakerLabel: defaultSpeaker,
						text: '',
						startMs: latestTimestampMs,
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

				const rawFinal = serverContent.inputTranscription?.text
				if (rawFinal && rawFinal.length > 0) {
					options.onEvent({
						type: 'delta',
						track: options.track,
						speakerLabel: defaultSpeaker,
						text: rawFinal,
						startMs: latestTimestampMs,
						endMs: latestTimestampMs,
					})
				}

				const rawInterim = serverContent.interimInputTranscription?.text
				if (rawInterim !== undefined) {
					options.onEvent({
						type: 'hypothesis',
						track: options.track,
						speakerLabel: defaultSpeaker,
						text: rawInterim.trim(),
						startMs: latestTimestampMs,
						endMs: latestTimestampMs,
					})
				}
			})
		})

		return {
			pushPcm: (_track, pcm16, timestampMs) => {
				if (timestampMs > latestTimestampMs) latestTimestampMs = timestampMs
				const bytes = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
				const b64 = bytes.toString('base64')
				if (!ready) {
					if (pendingChunks.length < 256) pendingChunks.push(b64)
					return
				}
				if (ws.readyState !== WebSocket.OPEN) return
				sendAudioChunk(b64)
			},
			commit() {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
				}
			},
			close: async () => {
				intentionalClose = true
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
					await new Promise((r) => setTimeout(r, this.flushGraceMs))
				}
				if (ws.readyState === WebSocket.OPEN) {
					ws.close(1000, 'done')
				}
			},
		}
	}

	async transcribeBuffer(options: TranscribeBufferOptions): Promise<BatchWindowResult> {
		if (!this.apiKey) {
			throw new BatchSttError('auth', 'Gemini API key is not configured')
		}
		if (options.signal?.aborted) {
			throw new BatchSttError('aborted', 'Gemini batch request aborted', {
				cause: options.signal.reason,
			})
		}
		const mimeType = options.mimeType ?? 'audio/wav'
		const estDurationMs =
			mimeType === 'audio/wav' && options.audioBuffer.length > 44
				? Math.round(((options.audioBuffer.length - 44) / 32_000) * 1000)
				: 0
		const wantDiar =
			options.enableDiarization !== false &&
			(estDurationMs === 0 || estDurationMs < this.diarizationMaxMs)
		const transcriptionConfig: Record<string, unknown> = {
			mode: {
				type: 'verbatim',
				...(wantDiar ? { diarization_mode: 'speaker' } : {}),
				timestamp_granularities: ['word'],
			},
		}
		if (options.hotwords && options.hotwords.length > 0) {
			transcriptionConfig.custom_vocabulary = options.hotwords.slice(0, 1000)
		}

		const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 60_000)
		const requestSignal = options.signal
			? AbortSignal.any([options.signal, timeoutSignal])
			: timeoutSignal
		let res: Response
		try {
			res = await this.fetchFn(`${this.baseUrl}/interactions`, {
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
							data: options.audioBuffer.toString('base64'),
							mime_type: mimeType,
						},
					],
					generation_config: {
						transcription_config: transcriptionConfig,
					},
				}),
			})
		} catch (err) {
			if (options.signal?.aborted) {
				throw new BatchSttError('aborted', 'Gemini batch request aborted', { cause: err })
			}
			throw new BatchSttError(
				'transient',
				`Gemini Transcribe request failed: ${err instanceof Error ? err.message : String(err)}`,
				{ cause: err },
			)
		}

		if (!res.ok) {
			const detail = await res.text()
			throw classifyHttpBatchError(
				res.status,
				detail,
				res.headers.get('retry-after'),
				'Gemini Transcribe',
			)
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
			const grouped = groupWordAnnotations(words)
			return {
				timingMode: 'estimated_phrase',
				phrases: grouped.map((p) => ({
					speaker: p.speaker,
					...(p.locale ? { locale: p.locale } : {}),
					offsetMs: p.offsetMs,
					durationMs: p.durationMs,
					text: p.text,
				})),
				durationMs: estDurationMs || undefined,
				provider: this.id,
				model: this.batchModel,
			}
		}

		const plain = (payload.output_text?.trim() || fallbackTexts.join(' ')).trim()
		if (!plain) {
			return {
				timingMode: 'estimated_phrase',
				phrases: [],
				durationMs: estDurationMs || undefined,
				provider: this.id,
				model: this.batchModel,
			}
		}
		return {
			timingMode: 'estimated_phrase',
			phrases: [
				{
					speaker: 0,
					offsetMs: 0,
					durationMs: 0,
					text: plain,
				},
			],
			durationMs: estDurationMs || undefined,
			provider: this.id,
			model: this.batchModel,
		}
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]> {
		const wavBytes = readFileSync(options.wavPath)
		const wavDurationMs = readWavDurationMs(options.wavPath)
		const result = await this.transcribeBuffer({
			audioBuffer: wavBytes,
			mimeType: 'audio/wav',
			hotwords: options.hotwords,
			language: options.language,
			enableDiarization: wavDurationMs === 0 || wavDurationMs < this.diarizationMaxMs,
			signal: options.signal,
		})
		return result.phrases.map((p) => ({
			speaker: p.speaker ?? 0,
			locale: p.locale ?? (CJK_CHAR_RE.test(p.text) ? 'zh' : 'en'),
			offsetMs: p.offsetMs,
			durationMs: p.durationMs,
			text: p.text,
		}))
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
	flushGraceMs?: number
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
	private readonly flushGraceMs: number
	private readonly createWs: (url: string, headers: Record<string, string>) => WebSocket
	private readonly fetchFn: typeof globalThis.fetch

	constructor(options: LarkyMaiOptions) {
		this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '')
		this.apiKey = options.apiKey.trim()
		this.streamingDeployment =
			options.streamingDeployment?.trim() || DEFAULT_MAI_STREAMING_DEPLOYMENT
		this.fastModel = options.fastModel?.trim() || DEFAULT_MAI_FAST_MODEL
		this.flushGraceMs = options.flushGraceMs ?? 250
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
		const defaultSpeaker = options.track === 'mic' ? '我' : '远端'

		let ready = false
		let intentionalClose = false
		let closeNotified = false
		let hasUncommittedAudio = false
		let promptDisabled = !supportsMaiRealtimePrompt(this.streamingDeployment)
		let configSeq = 0
		let lastSentPrompt: string | undefined
		let latestTimestampMs = 0
		const itemDeltaAccumById = new Map<string, string>()
		const evictedItemIds = new Set<string>()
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
					speakerLabel: defaultSpeaker,
					text: '',
					startMs: latestTimestampMs,
					endMs: latestTimestampMs,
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
						speakerLabel: defaultSpeaker,
						text: '',
						startMs: latestTimestampMs,
						endMs: latestTimestampMs,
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
					if (chunk.length > 0) {
						const itemId =
							typeof msg.item_id === 'string' && msg.item_id ? msg.item_id : '__default__'
						const prevAccum = itemDeltaAccumById.get(itemId) ?? ''
						itemDeltaAccumById.delete(itemId)
						itemDeltaAccumById.set(itemId, `${prevAccum}${chunk}`)
						while (itemDeltaAccumById.size > 32) {
							const oldestKey = itemDeltaAccumById.keys().next().value
							if (oldestKey === undefined) break
							itemDeltaAccumById.delete(oldestKey)
							evictedItemIds.add(oldestKey)
						}
						options.onEvent({
							type: 'delta',
							track: options.track,
							speakerLabel: defaultSpeaker,
							text: chunk,
							startMs: latestTimestampMs,
							endMs: latestTimestampMs,
						})
					}
				} else if (type.endsWith('.intermediate')) {
					const nextIntermediate =
						typeof msg.intermediate === 'string'
							? msg.intermediate
							: typeof msg.transcript === 'string'
								? msg.transcript
								: ''
					options.onEvent({
						type: 'hypothesis',
						track: options.track,
						speakerLabel: defaultSpeaker,
						text: nextIntermediate.trim(),
						startMs: latestTimestampMs,
						endMs: latestTimestampMs,
					})
				} else if (type.endsWith('input_audio_transcription.completed')) {
					const rawTranscript = typeof msg.transcript === 'string' ? msg.transcript : ''
					const itemId =
						typeof msg.item_id === 'string' && msg.item_id ? msg.item_id : '__default__'
					const accum = itemDeltaAccumById.get(itemId) ?? ''
					itemDeltaAccumById.delete(itemId)
					const wasEvicted = evictedItemIds.delete(itemId)

					if (rawTranscript.length > 0 && !wasEvicted) {
						if (!accum) {
							options.onEvent({
								type: 'delta',
								track: options.track,
								speakerLabel: defaultSpeaker,
								text: rawTranscript,
								startMs: latestTimestampMs,
								endMs: latestTimestampMs,
							})
						} else if (rawTranscript.startsWith(accum)) {
							const suffix = rawTranscript.slice(accum.length)
							if (suffix.length > 0) {
								options.onEvent({
									type: 'delta',
									track: options.track,
									speakerLabel: defaultSpeaker,
									text: suffix,
									startMs: latestTimestampMs,
									endMs: latestTimestampMs,
								})
							}
						} else if (rawTranscript.trim().startsWith(accum.trim()) && accum.trim().length > 0) {
							const suffix = rawTranscript.trim().slice(accum.trim().length)
							if (suffix.length > 0) {
								options.onEvent({
									type: 'delta',
									track: options.track,
									speakerLabel: defaultSpeaker,
									text: suffix,
									startMs: latestTimestampMs,
									endMs: latestTimestampMs,
								})
							}
						} else if (rawTranscript.trim() !== accum.trim()) {
							// Take 0 is append-only; never rewrite emitted deltas, but surface divergence for auditability
							process.stderr.write(
								`[mai-stt] item ${itemId} completed text diverged from streamed deltas (${accum.length} vs ${rawTranscript.length} chars)\n`,
							)
						}
					}
					options.onEvent({
						type: 'hypothesis',
						track: options.track,
						speakerLabel: defaultSpeaker,
						text: '',
						startMs: latestTimestampMs,
						endMs: latestTimestampMs,
					})
				}
			})
		})

		return {
			pushPcm: (_track, pcm16, timestampMs) => {
				if (timestampMs > latestTimestampMs) latestTimestampMs = timestampMs
				const bytes = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
				const b64 = bytes.toString('base64')
				if (!ready) {
					if (pendingChunks.length < 256) pendingChunks.push(b64)
					return
				}
				if (ws.readyState !== WebSocket.OPEN) return

				hasUncommittedAudio = true
				ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }))
			},
			commit() {
				if (ws.readyState === WebSocket.OPEN && hasUncommittedAudio) {
					hasUncommittedAudio = false
					ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
				}
			},
			updateHotwords(nextHotwords) {
				if (promptDisabled || !ready) return
				sendSessionUpdate(nextHotwords)
			},
			close: async () => {
				intentionalClose = true
				if (ws.readyState === WebSocket.OPEN) {
					if (ready && pendingChunks.length > 0) {
						for (const b64 of pendingChunks.splice(0, 64)) {
							hasUncommittedAudio = true
							ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }))
						}
					}
					if (hasUncommittedAudio) {
						hasUncommittedAudio = false
						ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
					}
					await new Promise((r) => setTimeout(r, this.flushGraceMs))
				}
				pendingChunks.length = 0
				itemDeltaAccumById.clear()
				evictedItemIds.clear()
				if (ws.readyState === WebSocket.OPEN) {
					ws.close(1000, 'done')
				}
			},
		}
	}

	async transcribeBuffer(options: TranscribeBufferOptions): Promise<BatchWindowResult> {
		if (!isValidLarkyGatewayUrl(this.baseUrl)) {
			throw new BatchSttError('invalid_input', `Invalid Larky gateway URL: ${this.baseUrl}`)
		}
		if (!this.apiKey) {
			throw new BatchSttError('auth', 'Missing Larky API key')
		}
		if (options.signal?.aborted) {
			throw new BatchSttError('aborted', 'MAI batch request aborted', {
				cause: options.signal.reason,
			})
		}
		const mimeType = options.mimeType ?? 'audio/wav'
		const fileName = options.fileName ?? (mimeType === 'audio/mp4' ? 'audio.m4a' : 'audio.wav')
		const form = new FormData()
		form.append(
			'audio',
			new Blob([new Uint8Array(options.audioBuffer)], { type: mimeType }),
			fileName,
		)

		const enableDiarization = options.enableDiarization !== false
		const definition: Record<string, unknown> = {
			diarization: { enabled: enableDiarization },
			enhancedMode: {
				enabled: true,
				...(this.fastModel ? { model: this.fastModel } : {}),
				modelOptions: {
					timestamps: 'word',
					transcribeStyle: 'clean',
				},
			},
		}
		if (options.hotwords && options.hotwords.length > 0) {
			definition.phraseList = { phrases: options.hotwords.slice(0, 10_000) }
		}
		form.append('definition', JSON.stringify(definition))

		const defaultTimeout = mimeType === 'audio/mp4' ? 90_000 : 12_000
		const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? defaultTimeout)
		const requestSignal = options.signal
			? AbortSignal.any([options.signal, timeoutSignal])
			: timeoutSignal
		let res: Response
		try {
			res = await this.fetchFn(buildLarkyMaiBatchUrl(this.baseUrl), {
				method: 'POST',
				headers: { 'api-key': this.apiKey },
				redirect: 'manual',
				signal: requestSignal,
				body: form,
			})
		} catch (err) {
			if (options.signal?.aborted) {
				throw new BatchSttError('aborted', 'MAI batch request aborted', { cause: err })
			}
			throw new BatchSttError(
				'transient',
				`${this.fastModel || 'MAI batch'} request failed: ${err instanceof Error ? err.message : String(err)}`,
				{ cause: err },
			)
		}

		if (!res.ok) {
			const detail = await res.text()
			throw classifyHttpBatchError(
				res.status,
				detail,
				res.headers.get('retry-after'),
				this.fastModel || 'MAI batch',
			)
		}

		const payload = (await res.json()) as {
			durationMilliseconds?: number
			phrases?: Array<{
				speaker?: number
				locale?: string
				offsetMilliseconds?: number
				durationMilliseconds?: number
				text?: string
				words?: Array<{
					text?: string
					offsetMilliseconds?: number
					durationMilliseconds?: number
				}>
			}>
		}
		let hasWordTimings = false
		const phrases: BatchPhraseWindow[] = []
		for (const p of payload.phrases ?? []) {
			const text = (p.text ?? '').trim()
			if (!text) continue
			const words: BatchWordTiming[] = []
			if (Array.isArray(p.words)) {
				for (const w of p.words) {
					if (typeof w.text !== 'string' || w.text.length === 0) continue
					if (
						typeof w.offsetMilliseconds === 'number' &&
						Number.isFinite(w.offsetMilliseconds) &&
						w.offsetMilliseconds >= 0
					) {
						words.push({
							text: w.text,
							offsetMs: w.offsetMilliseconds,
							durationMs:
								typeof w.durationMilliseconds === 'number' &&
								Number.isFinite(w.durationMilliseconds) &&
								w.durationMilliseconds >= 0
									? w.durationMilliseconds
									: 0,
						})
					}
				}
			}
			if (words.length > 0) hasWordTimings = true
			phrases.push({
				...(typeof p.speaker === 'number' ? { speaker: p.speaker } : {}),
				...(p.locale?.trim() ? { locale: p.locale.trim() } : {}),
				offsetMs:
					typeof p.offsetMilliseconds === 'number' && Number.isFinite(p.offsetMilliseconds)
						? Math.max(0, p.offsetMilliseconds)
						: 0,
				durationMs:
					typeof p.durationMilliseconds === 'number' && Number.isFinite(p.durationMilliseconds)
						? Math.max(0, p.durationMilliseconds)
						: 0,
				text,
				...(words.length > 0 ? { words } : {}),
			})
		}

		return {
			timingMode: hasWordTimings ? 'exact_word' : 'estimated_phrase',
			phrases,
			...(typeof payload.durationMilliseconds === 'number'
				? { durationMs: payload.durationMilliseconds }
				: {}),
			provider: this.id,
			model: this.fastModel || 'MAI-Transcribe-2.5',
		}
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]> {
		const isM4a = options.wavPath.toLowerCase().endsWith('.m4a')
		const audioBytes = readFileSync(options.wavPath)
		const result = await this.transcribeBuffer({
			audioBuffer: audioBytes,
			mimeType: isM4a ? 'audio/mp4' : 'audio/wav',
			fileName: isM4a ? 'audio.m4a' : 'audio.wav',
			enableDiarization: true,
			hotwords: options.hotwords,
			language: options.language,
			timeoutMs: isM4a ? 90_000 : 30_000,
			signal: options.signal,
		})
		return result.phrases.map((p) => ({
			speaker: p.speaker ?? 0,
			locale: p.locale ?? 'zh',
			offsetMs: p.offsetMs,
			durationMs: p.durationMs,
			text: p.text,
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

	get endpointUrl(): string {
		return this.baseUrl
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

	async transcribeBuffer(options: TranscribeBufferOptions): Promise<BatchWindowResult> {
		if (!isValidLarkyGatewayUrl(this.baseUrl)) {
			throw new BatchSttError('invalid_input', `Invalid Kiwy gateway URL: ${this.baseUrl}`)
		}
		if (options.signal?.aborted) {
			throw new BatchSttError('aborted', 'Kiwy batch request aborted', {
				cause: options.signal.reason,
			})
		}
		const mimeType = options.mimeType ?? 'audio/wav'
		const fileName = options.fileName ?? (mimeType === 'audio/mp4' ? 'audio.m4a' : 'audio.wav')
		const form = new FormData()
		form.append(
			'file',
			new Blob([new Uint8Array(options.audioBuffer)], { type: mimeType }),
			fileName,
		)
		form.append('model', this.model)
		form.append('response_format', 'verbose_json')
		form.append('timestamp_granularities[]', 'word')
		if (options.language?.trim()) {
			form.append('language', options.language.trim())
		}
		if (options.hotwords && options.hotwords.length > 0) {
			form.append('prompt', options.hotwords.slice(0, 64).join(', '))
		}

		const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)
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
			if (options.signal?.aborted) {
				throw new BatchSttError('aborted', 'Kiwy batch request aborted', { cause: err })
			}
			if (isConnectionRefusedError(err)) {
				throw new BatchSttError(
					'transient',
					`Kiwy gateway unreachable at ${this.baseUrl} (connection refused; ensure Kiwy daemon is running)`,
					{ cause: err },
				)
			}
			throw new BatchSttError(
				'transient',
				`Kiwy STT request failed: ${err instanceof Error ? err.message : String(err)}`,
				{ cause: err },
			)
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
					throw new BatchSttError(
						'transient',
						`Kiwy memory_budget_exceeded${memHint}: ${parsed.error.message || 'unload idle models in Kiwy or retry later'}`,
						{ status: 503 },
					)
				}
			}
			throw classifyHttpBatchError(res.status, detail, res.headers.get('retry-after'), 'Kiwy STT')
		}

		const payload = (await res.json()) as {
			text?: string
			language?: string
			duration?: number
			words?: KiwyWordTiming[]
		}
		const durationMs =
			typeof payload.duration === 'number' && Number.isFinite(payload.duration)
				? Math.max(0, Math.round(payload.duration * 1000))
				: undefined
		const locale = payload.language?.trim() || undefined
		if (Array.isArray(payload.words) && payload.words.length > 0) {
			const validWords: BatchWordTiming[] = []
			for (const w of payload.words) {
				if (typeof w.word !== 'string' || !w.word) continue
				if (typeof w.start !== 'number' || !Number.isFinite(w.start) || w.start < 0) continue
				const offsetMs = Math.round(w.start * 1000)
				const endMs =
					typeof w.end === 'number' && Number.isFinite(w.end)
						? Math.max(offsetMs, Math.round(w.end * 1000))
						: offsetMs
				validWords.push({ text: w.word, offsetMs, durationMs: endMs - offsetMs })
			}
			const plain = (payload.text ?? '').trim()
			if (validWords.length > 0) {
				const firstMs = validWords[0]!.offsetMs
				const lastW = validWords[validWords.length - 1]!
				const lastMs = lastW.offsetMs + lastW.durationMs
				return {
					timingMode: 'exact_word',
					phrases: [
						{
							speaker: 0,
							...(locale ? { locale } : {}),
							offsetMs: firstMs,
							durationMs: Math.max(0, lastMs - firstMs),
							text: plain || validWords.map((w) => w.text).join(''),
							words: validWords,
						},
					],
					durationMs,
					provider: this.id,
					model: this.model,
				}
			}
		}

		const plain = (payload.text ?? '').trim()
		if (!plain) {
			return {
				timingMode: 'estimated_phrase',
				phrases: [],
				durationMs,
				provider: this.id,
				model: this.model,
			}
		}
		return {
			timingMode: 'estimated_phrase',
			phrases: [
				{
					speaker: 0,
					...(locale ? { locale } : {}),
					offsetMs: 0,
					durationMs: durationMs ?? 0,
					text: plain,
				},
			],
			durationMs,
			provider: this.id,
			model: this.model,
		}
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
		language?: string
		signal?: AbortSignal
	}): Promise<FastTranscribedPhrase[]> {
		const wavBytes = readFileSync(options.wavPath)
		const result = await this.transcribeBuffer({
			audioBuffer: wavBytes,
			mimeType: 'audio/wav',
			hotwords: options.hotwords,
			language: options.language,
			signal: options.signal,
		})
		if (result.timingMode === 'exact_word' && result.phrases[0]?.words?.length) {
			const grouped = groupKiwyWords(
				result.phrases[0].words.map((w) => ({
					word: w.text,
					start: w.offsetMs / 1000,
					end: (w.offsetMs + w.durationMs) / 1000,
				})),
				result.phrases[0].locale,
			)
			if (grouped.length > 0) return grouped
		}
		return result.phrases.map((p) => ({
			speaker: p.speaker ?? 0,
			locale: p.locale ?? (CJK_CHAR_RE.test(p.text) ? 'zh' : 'en'),
			offsetMs: p.offsetMs,
			durationMs: p.durationMs,
			text: p.text,
		}))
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

export class LlmToolLoopError extends Error {
	readonly executedToolCalls: number
	readonly stepsCompleted: number
	readonly loopStatus: 'partial' | 'failed'

	constructor(
		message: string,
		options: { executedToolCalls: number; stepsCompleted: number; cause?: unknown },
	) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
		this.name = 'LlmToolLoopError'
		this.executedToolCalls = options.executedToolCalls
		this.stepsCompleted = options.stepsCompleted
		this.loopStatus = options.executedToolCalls > 0 ? 'partial' : 'failed'
	}
}

function isRetryableHttpStatus(status: number): boolean {
	return status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

export class MagpieLlmProvider implements LlmProvider {
	readonly id = 'magpie'
	readonly supportsPhysicalCallHook = true
	private readonly baseUrl: string
	private readonly model: string
	private readonly apiKey: string
	private readonly fetchFn: typeof globalThis.fetch
	private readonly requestTimeoutMs: number
	private readonly retryDelayMs: number

	get modelName(): string {
		return this.model
	}

	get endpointUrl(): string {
		return this.baseUrl
	}

	constructor(options: {
		baseUrl: string
		model: string
		apiKey: string
		fetchImpl?: typeof globalThis.fetch
		requestTimeoutMs?: number
		retryDelayMs?: number
	}) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, '')
		this.model = options.model.trim() || 'group/workflow'
		this.apiKey = options.apiKey
		this.fetchFn = options.fetchImpl ?? globalThis.fetch
		this.requestTimeoutMs = options.requestTimeoutMs ?? 90_000
		this.retryDelayMs = options.retryDelayMs ?? 1_200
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
		onPhysicalCall?: LlmPhysicalCallHook
	}): Promise<string> {
		const doRequest = async (): Promise<string> => {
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
		return options.onPhysicalCall
			? options.onPhysicalCall({ step: 0, attempt: 0, model: this.model }, doRequest)
			: doRequest()
	}

	async generateWithTools(options: {
		systemPrompt: string
		userPrompt: string
		tools: readonly LlmToolDefinition[]
		reasoningEffort?: ReasoningEffort
		maxSteps?: number
		executeTool: (call: LlmToolCall) => Promise<unknown>
		onUsage?: (usage: LlmTokenUsage) => void
		onPhysicalCall?: LlmPhysicalCallHook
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
		let stepsCompleted = 0
		const usageTotals: LlmTokenUsage = {
			inputTokens: 0,
			outputTokens: 0,
			cachedTokens: 0,
			estimated: false,
			httpRequests: 0,
		}

		type OpenAiToolMsg = {
			content?: string | null
			tool_calls?: Array<{
				id: string
				function: { name: string; arguments: string }
			}>
		}

		const fetchStepWithRetry = async (
			stepIndex: number,
		): Promise<{
			message: OpenAiToolMsg
			usage?: unknown
		}> => {
			let lastErr: Error | null = null
			for (let attempt = 0; attempt < 2; attempt++) {
				if (attempt > 0 && this.retryDelayMs > 0) {
					await new Promise((r) => setTimeout(r, this.retryDelayMs))
				}
				try {
					const doHttpAttempt = async () => {
						const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
							method: 'POST',
							headers: this.headers(),
							signal: AbortSignal.timeout(this.requestTimeoutMs),
							body: JSON.stringify({
								model: this.model,
								messages,
								tools: openAiTools,
								...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
							}),
						})
						if (!res.ok) {
							const detail = (await res.text()).slice(0, 200)
							throw new Error(`LLM tool HTTP ${res.status}: ${detail}`)
						}
						const data = (await res.json()) as {
							error?: { message?: string }
							usage?: unknown
							choices?: Array<{ message?: OpenAiToolMsg }>
						}
						if (data.error) {
							throw new Error(
								`LLM tool error: ${String(data.error.message ?? 'unknown').slice(0, 200)}`,
							)
						}
						const msg = data.choices?.[0]?.message
						const hasContent = Boolean((msg?.content ?? '').trim())
						const hasCalls = Boolean(msg?.tool_calls && msg.tool_calls.length > 0)
						if (!msg || (!hasContent && !hasCalls)) {
							throw new Error('LLM tool error: empty assistant reply')
						}
						return { message: msg, usage: data.usage }
					}
					return options.onPhysicalCall
						? await options.onPhysicalCall(
								{ step: stepIndex, attempt, model: this.model },
								doHttpAttempt,
							)
						: await doHttpAttempt()
				} catch (err) {
					const wrapped = err instanceof Error ? err : new Error(String(err))
					const httpStatusMatch = /^LLM tool HTTP (\d+):/.exec(wrapped.message)
					const retryableHttp =
						httpStatusMatch !== null && isRetryableHttpStatus(Number(httpStatusMatch[1]))
					const nonRetryableClientErr =
						/^LLM tool (?:HTTP 4(?!29)\d\d|error: (?!empty assistant reply))/.test(wrapped.message)
					if (attempt === 0 && (retryableHttp || !nonRetryableClientErr)) {
						lastErr = wrapped
						continue
					}
					throw wrapped
				}
			}
			throw lastErr ?? new Error('LLM tool request failed')
		}

		let unresolvedInvalidToolCalls = false
		try {
			for (let step = 0; step < maxSteps; step++) {
				unresolvedInvalidToolCalls = false
				let stepResult: { message: OpenAiToolMsg; usage?: unknown }
				try {
					stepResult = await fetchStepWithRetry(step)
				} catch (err) {
					throw new LlmToolLoopError(err instanceof Error ? err.message : String(err), {
						executedToolCalls: executedCalls.length,
						stepsCompleted,
						cause: err,
					})
				}
				const message = stepResult.message
				const stepText = (message.content ?? '').trim()
				const rawCalls = message.tool_calls ?? []
				const stepInputFallback = messages.map((m) => JSON.stringify(m)).join('\n')
				const stepOutputFallback = `${stepText}\n${JSON.stringify(rawCalls)}`
				const stepUsage = parseOpenAiUsage(stepResult.usage, stepInputFallback, stepOutputFallback)
				usageTotals.httpRequests += 1
				usageTotals.inputTokens += stepUsage.inputTokens
				usageTotals.outputTokens += stepUsage.outputTokens
				usageTotals.cachedTokens += stepUsage.cachedTokens
				if (stepUsage.estimated) usageTotals.estimated = true
				stepsCompleted += 1

				finalText = stepText
				if (rawCalls.length === 0) break

				// Strictly allowlist assistant message fields so provider-specific/connection-scoped IDs never leak across hops
				messages.push({
					role: 'assistant',
					content: message.content ?? null,
					tool_calls: rawCalls.map((rc) => ({
						id: rc.id,
						type: 'function',
						function: {
							name: rc.function.name,
							arguments: typeof rc.function.arguments === 'string' ? rc.function.arguments : '{}',
						},
					})),
				})

				for (const rc of rawCalls) {
					let parsedArgs: Record<string, unknown> | null = null
					try {
						const parsed = JSON.parse(rc.function.arguments || '{}') as unknown
						if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
							parsedArgs = parsed as Record<string, unknown>
						}
					} catch {
						parsedArgs = null
					}
					if (parsedArgs === null) {
						unresolvedInvalidToolCalls = true
						messages.push({
							role: 'tool',
							tool_call_id: rc.id,
							content: JSON.stringify({
								ok: false,
								error: 'INVALID_TOOL_ARGUMENTS_JSON',
							}),
						})
						continue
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
			if (unresolvedInvalidToolCalls) {
				throw new LlmToolLoopError(
					`Magpie LLM tool loop exhausted ${maxSteps} steps with unresolved invalid tool arguments`,
					{
						executedToolCalls: executedCalls.length,
						stepsCompleted,
					},
				)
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

	private scriptedWindows: Array<BatchWindowResult | Error> = []

	enqueueBatchWindow(result: BatchWindowResult | Error): void {
		this.scriptedWindows.push(result)
	}

	async transcribeBuffer(options: TranscribeBufferOptions): Promise<BatchWindowResult> {
		if (options.signal?.aborted) {
			throw new BatchSttError('aborted', 'Mock batch request aborted', {
				cause: options.signal.reason,
			})
		}
		if (this.scriptedWindows.length > 0) {
			const next = this.scriptedWindows.shift()!
			if (next instanceof Error) throw next
			return next
		}
		const durationMs =
			options.audioBuffer.length > 44
				? Math.max(500, Math.round(((options.audioBuffer.length - 44) / 32_000) * 1000))
				: 2200
		const text =
			options.enableDiarization === false
				? '我们确认采用 app.sqlite 存配置，roso.sqlite 存会议状态。'
				: 'Agreed, MAI-Transcribe-2-Streaming handles live turns and 2.5 calibrates speakers.'
		return {
			timingMode: 'estimated_phrase',
			phrases: [
				{
					speaker: 0,
					offsetMs: 0,
					durationMs,
					text,
				},
			],
			durationMs,
			provider: this.id,
			model: this.modelName,
		}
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
