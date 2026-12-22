import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import WebSocket from 'ws'
import type {
	AudioIntelHealth,
	AudioIntelSettings,
	AudioTrack,
	TurnEmotion,
	TurnParalinguistics,
} from '../shared/types.ts'

export const AUDIO_JEV_EMOTIONS = [
	'Calm / Neutral',
	'Angry / Frustrated',
	'Happy / Amused',
	'Anxious / Tense',
] as const

export const AUDIO_JEV_EMOTION_CODES: Record<string, TurnEmotion> = {
	'Calm / Neutral': 'calm',
	'Angry / Frustrated': 'angry',
	'Happy / Amused': 'happy',
	'Anxious / Tense': 'anxious',
}

export type AtdEventType = 'turn_start' | 'eager' | 'resumed' | 'turn_end' | 'context_reset'

export interface AtdParsedEvent {
	type: AtdEventType
	startMs?: number
	trigger?: string
	how?: string
}

export interface AtdTickEvent {
	type: 'tick'
	chunk: number
	endMs: number
	token: string
	pEot: number
	pSpeak: number
	stepMs: number
	events: AtdParsedEvent[]
}

export interface TurnDetectionStreamClient {
	pushPcm(pcm16: Int16Array): void
	reset(): void
	close(): Promise<void>
	isOpen(): boolean
}

export type DiarizationActivityTuple = readonly [lo: number, hi: number, run: string]
export type DiarizationAssignmentTuple = readonly [run: string, voice: string | null]

export type DiarizationEvent =
	| {
			type: 'batch'
			seq: number
			lo: number
			hi: number
			activity: DiarizationActivityTuple[]
			assignments: DiarizationAssignmentTuple[]
	  }
	| {
			type: 'reset_ok'
	  }
	| {
			type: 'error'
			message: string
	  }

export interface DiarizationStreamClient {
	pushPcm(pcm16: Int16Array, startSample: number): void
	flush(): Promise<void>
	close(): Promise<void>
	isOpen(): boolean
}

export function normalizeKiwyV1BaseUrl(baseUrl: string): string {
	const cleaned = baseUrl.trim().replace(/\/+$/, '')
	if (!cleaned) return 'http://127.0.0.1:37070/v1'
	return cleaned.endsWith('/v1') ? cleaned : `${cleaned}/v1`
}

export function kiwyOriginFromBaseUrl(baseUrl: string): string {
	const v1 = normalizeKiwyV1BaseUrl(baseUrl)
	return v1.slice(0, -'/v1'.length)
}

export function encodeDiarizePcmFrame(startSample: number, pcm16: Int16Array): Buffer {
	const safeStart = Math.max(0, Math.round(startSample))
	const buf = Buffer.allocUnsafe(8 + pcm16.byteLength)
	buf.writeBigUInt64LE(BigInt(safeStart), 0)
	Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).copy(buf, 8)
	return buf
}

export function buildDiarizeWsUrl(
	kiwyBaseUrl: string,
	options: {
		meetingId: string
		track: AudioTrack
		prefix: string
		model?: string
		sampleRate?: number
	},
): string {
	const v1 = normalizeKiwyV1BaseUrl(kiwyBaseUrl)
	const parsed = new URL(`${v1}/audio/diarization/realtime`)
	parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
	parsed.searchParams.set('model', options.model?.trim() || 'diarization/default')
	parsed.searchParams.set('session_id', `${options.meetingId}:${options.track}`)
	parsed.searchParams.set('sampleRate', String(options.sampleRate ?? 16000))
	parsed.searchParams.set('prefix', options.prefix)
	return parsed.toString()
}

export function parseDiarizationEvent(raw: string): DiarizationEvent | null {
	let parsed: Record<string, unknown>
	try {
		parsed = JSON.parse(raw) as Record<string, unknown>
	} catch {
		return null
	}
	const type = parsed.type
	if (
		type === 'batch' &&
		typeof parsed.seq === 'number' &&
		Number.isInteger(parsed.seq) &&
		parsed.seq >= 1 &&
		typeof parsed.lo === 'number' &&
		typeof parsed.hi === 'number' &&
		Number.isInteger(parsed.lo) &&
		Number.isInteger(parsed.hi) &&
		parsed.lo >= 0 &&
		parsed.hi >= parsed.lo &&
		Array.isArray(parsed.activity) &&
		Array.isArray(parsed.assignments)
	) {
		const activity: DiarizationActivityTuple[] = []
		for (const item of parsed.activity) {
			if (
				!Array.isArray(item) ||
				item.length !== 3 ||
				typeof item[0] !== 'number' ||
				typeof item[1] !== 'number' ||
				!Number.isInteger(item[0]) ||
				!Number.isInteger(item[1]) ||
				item[0] < 0 ||
				item[1] < item[0] ||
				typeof item[2] !== 'string' ||
				!item[2]
			) {
				return null
			}
			activity.push([item[0], item[1], item[2]])
		}
		const assignments: DiarizationAssignmentTuple[] = []
		for (const item of parsed.assignments) {
			if (
				!Array.isArray(item) ||
				item.length !== 2 ||
				typeof item[0] !== 'string' ||
				!item[0] ||
				(item[1] !== null && typeof item[1] !== 'string')
			) {
				return null
			}
			assignments.push([item[0], item[1]])
		}
		return {
			type: 'batch',
			seq: parsed.seq,
			lo: parsed.lo,
			hi: parsed.hi,
			activity,
			assignments,
		}
	}
	if (type === 'reset_ok') {
		return { type: 'reset_ok' }
	}
	if (type === 'error' && typeof parsed.message === 'string') {
		return {
			type,
			message: parsed.message,
		}
	}
	return null
}

function readExactSync(
	fd: number,
	target: Buffer,
	targetOffset: number,
	length: number,
	position: number,
): number {
	let readTotal = 0
	while (readTotal < length) {
		const n = readSync(
			fd,
			target,
			targetOffset + readTotal,
			length - readTotal,
			position + readTotal,
		)
		if (n <= 0) break
		readTotal += n
	}
	return readTotal
}

/**
 * Positioned RIFF WAV parser and slice extractor.
 * Reads only chunk headers and the requested PCM window (never loads the full WAV file into RAM).
 */
export function extractWavClipBuffer(
	wavPath: string,
	startMs: number,
	endMs: number,
	maxClipSec = 12,
): Buffer {
	const fd = openSync(wavPath, 'r')
	try {
		const fileSize = fstatSync(fd).size
		const riffBuf = Buffer.allocUnsafe(12)
		const riffRead = readExactSync(fd, riffBuf, 0, 12, 0)
		if (
			fileSize < 12 ||
			riffRead < 12 ||
			riffBuf.toString('ascii', 0, 4) !== 'RIFF' ||
			riffBuf.toString('ascii', 8, 12) !== 'WAVE'
		) {
			throw new Error('Invalid RIFF WAVE file')
		}

		let audioFormat = 1
		let channels = 1
		let sampleRate = 16000
		let bitsPerSample = 16
		let blockAlign = 2
		let fmtFound = false
		let dataOffset = -1
		let dataSize = 0

		const chunkHeader = Buffer.allocUnsafe(8)
		const fmtBuf = Buffer.allocUnsafe(16)
		let offset = 12
		while (offset + 8 <= fileSize) {
			if (readExactSync(fd, chunkHeader, 0, 8, offset) < 8) break
			const chunkId = chunkHeader.toString('ascii', 0, 4)
			const chunkSize = chunkHeader.readUInt32LE(4)
			const bodyStart = offset + 8
			if (chunkId === 'fmt ' && bodyStart + 16 <= fileSize) {
				if (readExactSync(fd, fmtBuf, 0, 16, bodyStart) < 16) break
				audioFormat = fmtBuf.readUInt16LE(0)
				channels = fmtBuf.readUInt16LE(2)
				sampleRate = fmtBuf.readUInt32LE(4)
				blockAlign = fmtBuf.readUInt16LE(12)
				bitsPerSample = fmtBuf.readUInt16LE(14)
				fmtFound = true
			} else if (chunkId === 'data') {
				dataOffset = bodyStart
				const remaining = Math.max(0, fileSize - bodyStart)
				// Streaming WAV writers leave placeholder 0xffffffff / >=0x7fffff00 until finalized.
				dataSize = chunkSize >= 0x7fffff00 || chunkSize > remaining ? remaining : chunkSize
				break
			}
			const nextOffset = bodyStart + chunkSize + (chunkSize % 2)
			if (nextOffset <= offset) break
			offset = nextOffset
		}

		if (!fmtFound || dataOffset < 0 || blockAlign <= 0 || sampleRate <= 0) {
			throw new Error('WAV missing required fmt or data chunks')
		}

		const totalFrames = Math.floor(dataSize / blockAlign)
		if (totalFrames <= 0) {
			throw new Error('WAV contains no audio frames')
		}

		let safeStartMs = Math.max(0, Math.round(startMs))
		const safeEndMs = Math.max(safeStartMs, Math.round(endMs))
		const maxMs = Math.round(maxClipSec * 1000)
		if (safeEndMs - safeStartMs > maxMs) {
			safeStartMs = safeEndMs - maxMs
		}

		const startFrame = Math.min(totalFrames - 1, Math.floor((safeStartMs / 1000) * sampleRate))
		const requestedEndFrame =
			safeEndMs > safeStartMs
				? Math.min(totalFrames, Math.ceil((safeEndMs / 1000) * sampleRate))
				: totalFrames
		const endFrame = Math.max(startFrame + 1, requestedEndFrame)
		const sliceBytes = (endFrame - startFrame) * blockAlign
		const out = Buffer.allocUnsafe(44 + sliceBytes)
		const bytesRead = readExactSync(fd, out, 44, sliceBytes, dataOffset + startFrame * blockAlign)
		const alignedRead = bytesRead - (bytesRead % blockAlign)
		if (alignedRead <= 0) {
			throw new Error('WAV contains no audio frames')
		}

		out.write('RIFF', 0, 'ascii')
		out.writeUInt32LE(36 + alignedRead, 4)
		out.write('WAVE', 8, 'ascii')
		out.write('fmt ', 12, 'ascii')
		out.writeUInt32LE(16, 16)
		out.writeUInt16LE(audioFormat, 20)
		out.writeUInt16LE(channels, 22)
		out.writeUInt32LE(sampleRate, 24)
		out.writeUInt32LE(sampleRate * blockAlign, 28)
		out.writeUInt16LE(blockAlign, 32)
		out.writeUInt16LE(bitsPerSample, 34)
		out.write('data', 36, 'ascii')
		out.writeUInt32LE(alignedRead, 40)
		return alignedRead === sliceBytes ? out : out.subarray(0, 44 + alignedRead)
	} finally {
		closeSync(fd)
	}
}

export function shouldAnalyzeTurnAudio(turn: {
	startMs: number
	endMs: number
	text: string
	lowValueAcoustic?: boolean
}): boolean {
	if (turn.lowValueAcoustic) return false
	if (turn.endMs - turn.startMs < 2500) return false
	const normalized = turn.text.replace(/[^\p{L}\p{N}]+/gu, '')
	return normalized.length >= 8
}

export async function analyzeTurnAudio(options: {
	kiwyBaseUrl: string
	model?: string
	wavPath: string
	startMs: number
	endMs: number
	timeoutMs?: number
	fetchFn?: typeof fetch
}): Promise<TurnParalinguistics> {
	const v1 = normalizeKiwyV1BaseUrl(options.kiwyBaseUrl)
	const modelRef = options.model?.trim() || 'audio-decision/default'
	const clipBytes = extractWavClipBuffer(options.wavPath, options.startMs, options.endMs, 12)

	const queries: Array<Record<string, unknown>> = [
		{
			id: 'emotion',
			task: 'choice',
			question: 'What is the dominant emotional tone of the speech in audio_0?',
			criteria: [...AUDIO_JEV_EMOTIONS],
		},
		{
			id: 'conflict',
			task: 'noul',
			question: 'Is the speaker arguing, confronting someone, or expressing frustration?',
		},
		{
			id: 'hesitation',
			task: 'noul',
			question: 'Does the speaker sound hesitant, uncertain, or reluctant to commit?',
		},
		{
			id: 'urgency',
			task: 'noul',
			question: 'Does the speaker sound urgent, emphatic, or strongly stressing a critical point?',
		},
	]

	const form = new FormData()
	form.append(
		'file',
		new Blob(
			[new Uint8Array(clipBytes.buffer as ArrayBuffer, clipBytes.byteOffset, clipBytes.byteLength)],
			{ type: 'audio/wav' },
		),
		'turn.wav',
	)
	form.append('model', modelRef)
	form.append('queries', JSON.stringify(queries))

	const fetchImpl = options.fetchFn ?? fetch
	const t0 = performance.now()
	const res = await fetchImpl(`${v1}/audio/decisions`, {
		method: 'POST',
		headers: { 'X-Kiwy-Caller': 'roso' },
		body: form,
		signal: AbortSignal.timeout(options.timeoutMs ?? 25_000),
	})
	const data = (await res.json().catch(() => ({}))) as {
		model?: string
		results?: Array<{
			id?: string
			choice?: string
			probabilities?: Record<string, number>
			noul?: number
		}>
		error?: { message?: string }
	}
	if (!res.ok || !Array.isArray(data.results)) {
		throw new Error(data.error?.message || `Kiwy Audio-Decision HTTP ${res.status}`)
	}

	const emoEntry = data.results.find((r) => r.id === 'emotion')
	const conflictEntry = data.results.find((r) => r.id === 'conflict')
	const hesitationEntry = data.results.find((r) => r.id === 'hesitation')
	const urgencyEntry = data.results.find((r) => r.id === 'urgency')

	const emotionLabel =
		typeof emoEntry?.choice === 'string' && emoEntry.choice.trim()
			? emoEntry.choice.trim()
			: 'Calm / Neutral'
	const emotion: TurnEmotion = AUDIO_JEV_EMOTION_CODES[emotionLabel] ?? 'calm'
	const emotionConfidence =
		typeof emoEntry?.probabilities?.[emotionLabel] === 'number'
			? emoEntry.probabilities[emotionLabel]
			: 0
	const conflictScore = typeof conflictEntry?.noul === 'number' ? conflictEntry.noul : 0
	const hesitationScore = typeof hesitationEntry?.noul === 'number' ? hesitationEntry.noul : 0
	const urgencyScore = typeof urgencyEntry?.noul === 'number' ? urgencyEntry.noul : 0

	const decodeHeader = Number(res.headers.get('X-Decode-Ms'))
	const latencyMs =
		Number.isFinite(decodeHeader) && decodeHeader > 0
			? Math.round(decodeHeader)
			: Math.max(1, Math.round(performance.now() - t0))

	return {
		emotion,
		emotionLabel,
		emotionConfidence: Number(emotionConfidence.toFixed(4)),
		conflictScore: Number(conflictScore.toFixed(4)),
		hesitationScore: Number(hesitationScore.toFixed(4)),
		urgencyScore: Number(urgencyScore.toFixed(4)),
		latencyMs,
		model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : modelRef,
	}
}

export function buildTurnDetectionWsUrl(
	kiwyBaseUrl: string,
	options: {
		meetingId: string
		track: AudioTrack
		model?: string
		prerollChunks?: number
	},
): string {
	const v1 = normalizeKiwyV1BaseUrl(kiwyBaseUrl)
	const parsed = new URL(`${v1}/audio/turn-detection/realtime`)
	parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
	parsed.searchParams.set('model', options.model?.trim() || 'turn-detection/default')
	parsed.searchParams.set('sr', '16000')
	parsed.searchParams.set('preroll_chunks', String(options.prerollChunks ?? 4))
	parsed.searchParams.set('session_id', `${options.meetingId}:${options.track}`)
	return parsed.toString()
}

const VALID_ATD_EVENTS = new Set<AtdEventType>([
	'turn_start',
	'eager',
	'resumed',
	'turn_end',
	'context_reset',
])

export function parseAtdTickEvent(raw: string): AtdTickEvent | null {
	let parsed: Record<string, unknown>
	try {
		parsed = JSON.parse(raw) as Record<string, unknown>
	} catch {
		return null
	}
	if (parsed.type !== 'tick' || typeof parsed.token !== 'string') return null
	const rawEvents = Array.isArray(parsed.events) ? parsed.events : []
	const events: AtdParsedEvent[] = []
	for (const ev of rawEvents) {
		if (!ev || typeof ev !== 'object') continue
		const rec = ev as Record<string, unknown>
		const type = rec.type
		if (typeof type !== 'string' || !VALID_ATD_EVENTS.has(type as AtdEventType)) continue
		events.push({
			type: type as AtdEventType,
			...(typeof rec.start_ms === 'number' ? { startMs: rec.start_ms } : {}),
			...(typeof rec.trigger === 'string' ? { trigger: rec.trigger } : {}),
			...(typeof rec.how === 'string' ? { how: rec.how } : {}),
		})
	}
	return {
		type: 'tick',
		chunk: typeof parsed.k === 'number' ? parsed.k : 0,
		endMs: typeof parsed.end_ms === 'number' ? parsed.end_ms : 0,
		token: parsed.token,
		pEot: typeof parsed.p_eot === 'number' ? parsed.p_eot : 0,
		pSpeak: typeof parsed.p_speak === 'number' ? parsed.p_speak : 0,
		stepMs: typeof parsed.ms === 'number' ? parsed.ms : 0,
		events,
	}
}

export async function connectTurnDetectionStream(options: {
	kiwyBaseUrl: string
	model?: string
	meetingId: string
	track: AudioTrack
	prerollChunks?: number
	connectTimeoutMs?: number
	onTick: (tick: AtdTickEvent) => void
	onClose?: (info: { code: number; intentional: boolean }) => void
}): Promise<TurnDetectionStreamClient> {
	const url = buildTurnDetectionWsUrl(options.kiwyBaseUrl, {
		meetingId: options.meetingId,
		track: options.track,
		model: options.model,
		prerollChunks: options.prerollChunks,
	})
	const timeoutMs = options.connectTimeoutMs ?? 15000

	const ws = await new Promise<WebSocket>((resolveWs, rejectWs) => {
		const socket = new WebSocket(url, {
			headers: { 'X-Kiwy-Caller': 'roso' },
		})
		const timer = setTimeout(() => {
			socket.terminate()
			rejectWs(new Error(`Kiwy ATD WS connect timeout (${timeoutMs}ms)`))
		}, timeoutMs)

		socket.once('open', () => {
			clearTimeout(timer)
			socket.send(JSON.stringify({ type: 'playing', value: false }))
			resolveWs(socket)
		})
		socket.once('error', (err) => {
			clearTimeout(timer)
			rejectWs(err)
		})
	})

	let closingIntentionally = false

	ws.on('message', (data) => {
		const tick = parseAtdTickEvent(data.toString())
		if (tick) options.onTick(tick)
	})

	ws.on('close', (code) => {
		options.onClose?.({ code, intentional: closingIntentionally })
	})
	ws.on('error', () => {
		// Non-fatal ATD stream drop: period/silence backstop takes over cleanly
	})

	return {
		pushPcm(pcm16) {
			if (ws.readyState !== WebSocket.OPEN || pcm16.length === 0) return
			const buf = Buffer.allocUnsafe(pcm16.byteLength)
			Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).copy(buf)
			ws.send(buf)
		},
		reset() {
			if (ws.readyState !== WebSocket.OPEN) return
			ws.send(JSON.stringify({ type: 'reset' }))
		},
		async close() {
			closingIntentionally = true
			if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return
			await new Promise<void>((resolveClose) => {
				const timer = setTimeout(() => {
					ws.terminate()
					resolveClose()
				}, 800)
				ws.once('close', () => {
					clearTimeout(timer)
					resolveClose()
				})
				ws.close()
			})
		},
		isOpen() {
			return ws.readyState === WebSocket.OPEN
		},
	}
}

export async function connectDiarizationStream(options: {
	kiwyBaseUrl: string
	model?: string
	meetingId: string
	track: AudioTrack
	prefix: string
	sampleRate?: number
	connectTimeoutMs?: number
	onEvent: (event: DiarizationEvent) => void
	onClose?: (info: { code: number; intentional: boolean }) => void
}): Promise<DiarizationStreamClient> {
	const wsUrl = buildDiarizeWsUrl(options.kiwyBaseUrl, options)
	const timeoutMs = options.connectTimeoutMs ?? 5000

	const ws = await new Promise<WebSocket>((resolveWs, rejectWs) => {
		const socket = new WebSocket(wsUrl, {
			headers: { 'X-Kiwy-Caller': 'roso' },
		})
		const timer = setTimeout(() => {
			socket.terminate()
			rejectWs(new Error(`Kiwy diarization WS connect timeout (${timeoutMs}ms)`))
		}, timeoutMs)

		socket.once('open', () => {
			clearTimeout(timer)
			resolveWs(socket)
		})
		socket.once('error', (err) => {
			clearTimeout(timer)
			rejectWs(err)
		})
	})

	let flushResolver: (() => void) | null = null
	let closingIntentionally = false

	ws.on('message', (data) => {
		const text = data.toString()
		if (text.includes('"flushed"')) {
			const done = flushResolver
			flushResolver = null
			done?.()
			return
		}
		const ev = parseDiarizationEvent(text)
		if (ev) options.onEvent(ev)
	})

	ws.on('close', (code) => {
		const done = flushResolver
		flushResolver = null
		done?.()
		options.onClose?.({ code, intentional: closingIntentionally })
	})
	ws.on('error', () => {
		// Non-fatal diarization stream drop: audio capture & STT continue unaffected
	})

	return {
		pushPcm(pcm16, startSample) {
			if (ws.readyState !== WebSocket.OPEN || pcm16.length === 0) return
			ws.send(encodeDiarizePcmFrame(startSample, pcm16))
		},
		async flush() {
			if (ws.readyState !== WebSocket.OPEN) return
			await new Promise<void>((resolveFlush) => {
				const timer = setTimeout(() => {
					flushResolver = null
					resolveFlush()
				}, 1500)
				flushResolver = () => {
					clearTimeout(timer)
					resolveFlush()
				}
				ws.send(JSON.stringify({ type: 'flush' }))
			})
		},
		async close() {
			closingIntentionally = true
			if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return
			await new Promise<void>((resolveClose) => {
				const timer = setTimeout(() => {
					ws.terminate()
					resolveClose()
				}, 800)
				ws.once('close', () => {
					clearTimeout(timer)
					resolveClose()
				})
				ws.close()
			})
		},
		isOpen() {
			return ws.readyState === WebSocket.OPEN
		},
	}
}

export interface KiwyBatchDiarizationClipResult {
	model: string
	durationSec: number
	sampleRate: number
	samples: number
	activity: DiarizationActivityTuple[]
	assignments: DiarizationAssignmentTuple[]
}

/**
 * Call Kiwy POST /v1/audio/diarization on a sliced WAV clip (used by targeted post-meeting repair).
 */
export async function diarizeAudioClip(options: {
	kiwyBaseUrl: string
	model?: string
	wavBuffer: Buffer
	prefix?: string
	timeoutMs?: number
	signal?: AbortSignal
	fetchFn?: typeof fetch
}): Promise<KiwyBatchDiarizationClipResult> {
	if (options.signal?.aborted) {
		throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
	}
	const v1 = normalizeKiwyV1BaseUrl(options.kiwyBaseUrl)
	const fetchImpl = options.fetchFn ?? fetch
	const form = new FormData()
	form.append(
		'file',
		new Blob([new Uint8Array(options.wavBuffer)], { type: 'audio/wav' }),
		'clip.wav',
	)
	form.append('model', options.model?.trim() || 'diarization/default')
	if (options.prefix?.trim()) {
		form.append('prefix', options.prefix.trim())
	}
	const timeoutSignal = AbortSignal.timeout(Math.max(1, options.timeoutMs ?? 10_000))
	const requestSignal = options.signal
		? AbortSignal.any([options.signal, timeoutSignal])
		: timeoutSignal
	const res = await fetchImpl(`${v1}/audio/diarization`, {
		method: 'POST',
		headers: { 'X-Kiwy-Caller': 'roso' },
		body: form,
		signal: requestSignal,
	})
	if (!res.ok) {
		const errBody = (await res.json().catch(() => null)) as {
			error?: { message?: string }
		} | null
		throw new Error(errBody?.error?.message || `Kiwy diarization HTTP ${res.status}`)
	}
	const body = (await res.json()) as {
		model?: string
		duration?: number
		sampleRate?: number
		samples?: number
		activity?: unknown[]
		assignments?: unknown[]
	}
	const activity: DiarizationActivityTuple[] = []
	for (const row of Array.isArray(body.activity) ? body.activity : []) {
		if (
			Array.isArray(row) &&
			row.length === 3 &&
			typeof row[0] === 'number' &&
			typeof row[1] === 'number' &&
			typeof row[2] === 'string' &&
			row[1] > row[0]
		) {
			activity.push([Math.round(row[0]), Math.round(row[1]), row[2]])
		}
	}
	const assignments: DiarizationAssignmentTuple[] = []
	for (const row of Array.isArray(body.assignments) ? body.assignments : []) {
		if (
			Array.isArray(row) &&
			row.length === 2 &&
			typeof row[0] === 'string' &&
			(row[1] === null || typeof row[1] === 'string')
		) {
			assignments.push([row[0], row[1]])
		}
	}
	return {
		model: body.model || options.model || 'diarization/default',
		durationSec: Number(body.duration ?? 0),
		sampleRate: Number(body.sampleRate ?? 16000),
		samples: Number(body.samples ?? 0),
		activity,
		assignments,
	}
}

export interface KiwyAlignmentUnitResult {
	text: string
	startMs: number
	endMs: number
	startSec: number
	endSec: number
}

export interface KiwyAlignmentDiagnostics {
	unitCount: number
	zeroDurationCount: number
	clampedCount: number
	monotonicRepaired: boolean
	healthScore: number
}

export interface KiwyAlignmentClipResult {
	model: string
	durationSec: number
	resolutionMs: number
	speechOnsetMs: number | null
	speechOffsetMs: number | null
	units: KiwyAlignmentUnitResult[]
	repaired: boolean
	diagnostics: KiwyAlignmentDiagnostics
}

/**
 * Call Kiwy POST /v1/audio/alignments on a <= 300s WAV clip with exact lexical units.
 * Matches Kiwy's real AlignmentResponse wire schema (`words[{unit, startMs, endMs}]` and `diagnostics.monotonicRepaired`).
 */
export async function alignAudioClip(options: {
	kiwyBaseUrl: string
	model?: string
	wavBuffer: Buffer
	units: readonly string[]
	language?: string
	timeoutMs?: number
	signal?: AbortSignal
	fetchFn?: typeof fetch
}): Promise<KiwyAlignmentClipResult> {
	if (options.signal?.aborted) {
		throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
	}
	const v1 = normalizeKiwyV1BaseUrl(options.kiwyBaseUrl)
	const fetchImpl = options.fetchFn ?? fetch
	const form = new FormData()
	form.append(
		'file',
		new Blob([new Uint8Array(options.wavBuffer)], { type: 'audio/wav' }),
		'clip.wav',
	)
	form.append('model', options.model?.trim() || 'alignment/default')
	form.append('units', JSON.stringify(options.units))
	if (options.language?.trim()) {
		form.append('language', options.language.trim())
	}
	const timeoutSignal = AbortSignal.timeout(Math.max(1, options.timeoutMs ?? 10_000))
	const requestSignal = options.signal
		? AbortSignal.any([options.signal, timeoutSignal])
		: timeoutSignal
	const res = await fetchImpl(`${v1}/audio/alignments`, {
		method: 'POST',
		headers: { 'X-Kiwy-Caller': 'roso' },
		body: form,
		signal: requestSignal,
	})
	if (!res.ok) {
		const errBody = (await res.json().catch(() => null)) as {
			error?: { message?: string }
		} | null
		throw new Error(errBody?.error?.message || `Kiwy alignment HTTP ${res.status}`)
	}
	const body = (await res.json()) as {
		model?: string
		duration?: number
		resolutionMs?: number
		speechOnsetMs?: number | null
		speechOffsetMs?: number | null
		words?: Array<{ unit?: string; startMs?: number; endMs?: number }>
		diagnostics?: {
			unitCount?: number
			zeroDurationCount?: number
			clampedCount?: number
			monotonicRepaired?: boolean
			healthScore?: number
		}
	}
	const units: KiwyAlignmentUnitResult[] = []
	for (const w of Array.isArray(body.words) ? body.words : []) {
		if (
			typeof w.unit === 'string' &&
			typeof w.startMs === 'number' &&
			typeof w.endMs === 'number' &&
			Number.isFinite(w.startMs) &&
			Number.isFinite(w.endMs)
		) {
			units.push({
				text: w.unit,
				startMs: w.startMs,
				endMs: w.endMs,
				startSec: w.startMs / 1000,
				endSec: w.endMs / 1000,
			})
		}
	}
	const rawDiag = body.diagnostics
	const diagnostics: KiwyAlignmentDiagnostics = {
		unitCount:
			typeof rawDiag?.unitCount === 'number' && Number.isFinite(rawDiag.unitCount)
				? rawDiag.unitCount
				: units.length,
		zeroDurationCount:
			typeof rawDiag?.zeroDurationCount === 'number' && Number.isFinite(rawDiag.zeroDurationCount)
				? rawDiag.zeroDurationCount
				: 0,
		clampedCount:
			typeof rawDiag?.clampedCount === 'number' && Number.isFinite(rawDiag.clampedCount)
				? rawDiag.clampedCount
				: 0,
		monotonicRepaired: Boolean(rawDiag?.monotonicRepaired),
		healthScore:
			typeof rawDiag?.healthScore === 'number' && Number.isFinite(rawDiag.healthScore)
				? rawDiag.healthScore
				: 1,
	}
	return {
		model: body.model || options.model || 'alignment/default',
		durationSec: Number(body.duration ?? 0),
		resolutionMs: Number(body.resolutionMs ?? 80),
		speechOnsetMs: typeof body.speechOnsetMs === 'number' ? body.speechOnsetMs : null,
		speechOffsetMs: typeof body.speechOffsetMs === 'number' ? body.speechOffsetMs : null,
		units,
		repaired: Boolean(diagnostics.monotonicRepaired || diagnostics.clampedCount > 0),
		diagnostics,
	}
}

export function offlineAudioIntelHealth(
	cfg: AudioIntelSettings,
	gatewayUrl: string,
	error?: string,
): AudioIntelHealth {
	return {
		reachable: false,
		profile: cfg.enabled ? cfg.profile : 'off',
		gatewayUrl,
		diarization: {
			ready: false,
			model: cfg.diarizationModel,
			activeSessions: 0,
			vramMb: 0,
		},
		turnDetection: {
			ready: false,
			model: cfg.turnDetectionModel,
			activeSessions: 0,
			vramMb: 0,
		},
		audioJev: {
			ready: false,
			model: cfg.audioJevModel,
			loaded: false,
			vramMb: 0,
		},
		...(error ? { error } : {}),
	}
}

interface KiwyModelEntry {
	id: string
	kiwy?: {
		task?: string
		runtimeId?: string
		aliases?: string[]
	}
}

interface KiwyRuntimeEntry {
	id: string
	status?: string
	vramMb?: number
	activeStreams?: number
}

function findKiwyModel(
	models: readonly KiwyModelEntry[],
	ref: string,
	expectedTask: 'diarization' | 'turn_detection' | 'audio_decision',
): KiwyModelEntry | undefined {
	const trimmed = ref.trim()
	return models.find(
		(m) =>
			m.kiwy?.task === expectedTask &&
			(m.id === trimmed || (Array.isArray(m.kiwy.aliases) && m.kiwy.aliases.includes(trimmed))),
	)
}

export async function probeKiwyAudioIntel(options: {
	kiwyBaseUrl: string
	audioIntel: AudioIntelSettings
	timeoutMs?: number
	signal?: AbortSignal
	fetchFn?: typeof fetch
}): Promise<AudioIntelHealth> {
	const v1 = normalizeKiwyV1BaseUrl(options.kiwyBaseUrl)
	const origin = kiwyOriginFromBaseUrl(v1)
	const cfg = options.audioIntel
	const fetchImpl = options.fetchFn ?? fetch
	const timeoutMs = Math.max(1, options.timeoutMs ?? 600)

	if (options.signal?.aborted) {
		return offlineAudioIntelHealth(cfg, v1, 'Kiwy 健康检查超时')
	}

	const makeSignal = () => {
		const timeoutSignal = AbortSignal.timeout(timeoutMs)
		return options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
	}

	try {
		const [modelsRes, runtimesRes] = await Promise.all([
			fetchImpl(`${v1}/models`, {
				headers: { 'X-Kiwy-Caller': 'roso' },
				signal: makeSignal(),
			}),
			fetchImpl(`${origin}/api/runtimes`, {
				headers: { 'X-Kiwy-Caller': 'roso' },
				signal: makeSignal(),
			}).catch(() => null),
		])

		if (!modelsRes.ok) {
			return offlineAudioIntelHealth(cfg, v1, `Kiwy HTTP ${modelsRes.status}`)
		}

		const modelsBody = (await modelsRes.json()) as { data?: KiwyModelEntry[] }
		const models = Array.isArray(modelsBody.data) ? modelsBody.data : []

		let runtimes: KiwyRuntimeEntry[] = []
		if (runtimesRes?.ok) {
			const rtBody = (await runtimesRes.json().catch(() => ({}))) as {
				runtimes?: KiwyRuntimeEntry[]
			}
			if (Array.isArray(rtBody.runtimes)) {
				runtimes = rtBody.runtimes
			}
		}

		const diarModel = findKiwyModel(models, cfg.diarizationModel, 'diarization')
		const atdModel = findKiwyModel(models, cfg.turnDetectionModel, 'turn_detection')
		const jevModel = findKiwyModel(models, cfg.audioJevModel, 'audio_decision')
		const diarRt = diarModel?.kiwy?.runtimeId
			? runtimes.find((r) => r.id === diarModel.kiwy?.runtimeId)
			: undefined
		const atdRt = atdModel?.kiwy?.runtimeId
			? runtimes.find((r) => r.id === atdModel.kiwy?.runtimeId)
			: undefined
		const jevRt = jevModel?.kiwy?.runtimeId
			? runtimes.find((r) => r.id === jevModel.kiwy?.runtimeId)
			: undefined

		const diarReady = Boolean(diarModel)
		const atdReady = Boolean(atdModel)
		const jevReady = Boolean(jevModel)
		const jevLoaded = jevRt?.status === 'ready' || jevRt?.status === 'busy'

		return {
			reachable: diarReady,
			profile: cfg.enabled ? cfg.profile : 'off',
			gatewayUrl: v1,
			diarization: {
				ready: diarReady,
				model: diarModel?.id || cfg.diarizationModel,
				activeSessions: diarRt?.activeStreams ?? 0,
				vramMb: diarRt?.vramMb ?? 0,
			},
			turnDetection: {
				ready: atdReady,
				model: atdModel?.id || cfg.turnDetectionModel,
				activeSessions: atdRt?.activeStreams ?? 0,
				vramMb: atdRt?.vramMb ?? 0,
			},
			audioJev: {
				ready: jevReady,
				model: jevModel?.id || cfg.audioJevModel,
				loaded: jevLoaded,
				vramMb: jevRt?.vramMb ?? 0,
			},
			...(!diarReady ? { error: `Kiwy 缺少分离模型：${cfg.diarizationModel}` } : {}),
		}
	} catch {
		return offlineAudioIntelHealth(cfg, v1, 'Kiwy 本地网关未运行')
	}
}
