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

export interface DiarizationSegment {
	startMs: number
	endMs: number
	localSpeaker: number
	globalSpeaker: string
	overlap: boolean
}

export type DiarizationEvent =
	| {
			type: 'speaker_active'
			atMs: number
			localSpeaker: number
			globalSpeaker: string
			overlap: boolean
	  }
	| {
			type: 'diar_segment'
			startMs: number
			endMs: number
			localSpeaker: number
			globalSpeaker: string
			overlap: boolean
	  }
	| {
			type: 'speaker_change'
			atMs: number
			fromSpeaker: string
			toSpeaker: string
	  }
	| {
			type: 'speaker_merged'
			fromSpeaker: string
			intoSpeaker: string
			similarity: number
	  }
	| {
			type: 'error'
			message: string
	  }

export interface DiarizationStreamClient {
	pushPcm(pcm16: Int16Array, offsetMs: number): void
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

export function encodeDiarizePcmFrame(offsetMs: number, pcm16: Int16Array): Buffer {
	const safeOffset = Math.max(0, Math.round(offsetMs))
	const buf = Buffer.allocUnsafe(8 + pcm16.byteLength)
	buf.writeBigUInt64LE(BigInt(safeOffset), 0)
	Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).copy(buf, 8)
	return buf
}

export function resolveDiarizedSpeaker(
	turn: { startMs: number; endMs: number },
	segments: readonly DiarizationSegment[],
	fallbackSpeaker: string,
): { speaker: string; overlap: boolean } {
	if (segments.length === 0) {
		return { speaker: fallbackSpeaker, overlap: false }
	}

	const totals = new Map<string, number>()
	let anyOverlap = false
	let nearestSpeaker: string | null = null
	let nearestGap = Number.POSITIVE_INFINITY

	for (const seg of segments) {
		const ov = Math.min(turn.endMs, seg.endMs) - Math.max(turn.startMs, seg.startMs)
		if (ov > 0) {
			totals.set(seg.globalSpeaker, (totals.get(seg.globalSpeaker) ?? 0) + ov)
			if (seg.overlap) anyOverlap = true
		} else {
			const gap =
				turn.endMs < seg.startMs ? seg.startMs - turn.endMs : Math.max(0, turn.startMs - seg.endMs)
			if (gap < nearestGap) {
				nearestGap = gap
				nearestSpeaker = seg.globalSpeaker
			}
		}
	}

	if (totals.size > 0) {
		let bestSpeaker = fallbackSpeaker
		let bestMs = -1
		let substantialSpeakers = 0
		for (const [spk, dur] of totals) {
			if (dur >= 250) substantialSpeakers += 1
			if (dur > bestMs) {
				bestMs = dur
				bestSpeaker = spk
			}
		}
		return {
			speaker: bestSpeaker,
			overlap: anyOverlap || substantialSpeakers >= 2,
		}
	}

	if (nearestSpeaker && nearestGap <= 1500) {
		return { speaker: nearestSpeaker, overlap: false }
	}
	return { speaker: fallbackSpeaker, overlap: false }
}

export function buildDiarizeWsUrl(
	kiwyBaseUrl: string,
	options: {
		meetingId: string
		track: AudioTrack
		prefix: string
		model?: string
		sampleRate?: number
		minSwitchMs?: number
	},
): string {
	const v1 = normalizeKiwyV1BaseUrl(kiwyBaseUrl)
	const parsed = new URL(`${v1}/audio/diarization/realtime`)
	parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
	parsed.searchParams.set('model', options.model?.trim() || 'diarization/default')
	parsed.searchParams.set('session_id', `${options.meetingId}:${options.track}`)
	parsed.searchParams.set('sampleRate', String(options.sampleRate ?? 16000))
	parsed.searchParams.set('prefix', options.prefix)
	if (options.minSwitchMs !== undefined) {
		parsed.searchParams.set('minSwitchMs', String(options.minSwitchMs))
	}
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
		type === 'speaker_active' &&
		typeof parsed.globalSpeaker === 'string' &&
		typeof parsed.atMs === 'number'
	) {
		return {
			type,
			atMs: parsed.atMs,
			localSpeaker: typeof parsed.localSpeaker === 'number' ? parsed.localSpeaker : 0,
			globalSpeaker: parsed.globalSpeaker,
			overlap: Boolean(parsed.overlap),
		}
	}
	if (
		type === 'diar_segment' &&
		typeof parsed.startMs === 'number' &&
		typeof parsed.endMs === 'number' &&
		typeof parsed.globalSpeaker === 'string'
	) {
		return {
			type,
			startMs: parsed.startMs,
			endMs: parsed.endMs,
			localSpeaker: typeof parsed.localSpeaker === 'number' ? parsed.localSpeaker : 0,
			globalSpeaker: parsed.globalSpeaker,
			overlap: Boolean(parsed.overlap),
		}
	}
	if (
		type === 'speaker_change' &&
		typeof parsed.atMs === 'number' &&
		typeof parsed.fromSpeaker === 'string' &&
		typeof parsed.toSpeaker === 'string'
	) {
		return {
			type,
			atMs: parsed.atMs,
			fromSpeaker: parsed.fromSpeaker,
			toSpeaker: parsed.toSpeaker,
		}
	}
	if (
		type === 'speaker_merged' &&
		typeof parsed.fromSpeaker === 'string' &&
		typeof parsed.intoSpeaker === 'string'
	) {
		return {
			type,
			fromSpeaker: parsed.fromSpeaker,
			intoSpeaker: parsed.intoSpeaker,
			similarity: typeof parsed.similarity === 'number' ? parsed.similarity : 0,
		}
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
	minSwitchMs?: number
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
		pushPcm(pcm16, offsetMs) {
			if (ws.readyState !== WebSocket.OPEN || pcm16.length === 0) return
			ws.send(encodeDiarizePcmFrame(offsetMs, pcm16))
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
	fetchFn?: typeof fetch
}): Promise<AudioIntelHealth> {
	const v1 = normalizeKiwyV1BaseUrl(options.kiwyBaseUrl)
	const origin = kiwyOriginFromBaseUrl(v1)
	const cfg = options.audioIntel
	const fetchImpl = options.fetchFn ?? fetch
	const timeoutMs = options.timeoutMs ?? 600

	try {
		const [modelsRes, runtimesRes] = await Promise.all([
			fetchImpl(`${v1}/models`, {
				headers: { 'X-Kiwy-Caller': 'roso' },
				signal: AbortSignal.timeout(timeoutMs),
			}),
			fetchImpl(`${origin}/api/runtimes`, {
				headers: { 'X-Kiwy-Caller': 'roso' },
				signal: AbortSignal.timeout(timeoutMs),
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
