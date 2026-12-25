import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import WebSocket from 'ws'
import type {
	AudioDestinationPolicy,
	AudioIntelHealth,
	AudioIntelSettings,
	AudioTrack,
} from '../shared/types.ts'

export function isDecision2ParalinguisticsEnabled(input: {
	audioIntel: AudioIntelSettings
	destinationPolicy: AudioDestinationPolicy
	hasDecision2Key: boolean
	isMock?: boolean
}): boolean {
	if (input.audioIntel.paralinguisticsEnabled === false) return false
	if (input.isMock || input.destinationPolicy === 'local_only') return false
	return input.hasDecision2Key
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
	readonly endpointUrl?: string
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
export function resolveParalinguisticClipWindow(
	startMs: number,
	endMs: number,
	maxClipSec = 12,
	sampleRate = 16_000,
): {
	safeStartMs: number
	safeEndMs: number
	loSample: number
	hiSample: number
} {
	let safeStartMs = Math.max(0, Math.round(startMs))
	const safeEndMs = Math.max(safeStartMs, Math.round(endMs))
	const maxMs = Math.max(1, Math.round(maxClipSec * 1000))
	if (safeEndMs - safeStartMs > maxMs) {
		safeStartMs = safeEndMs - maxMs
	}
	const loSample = Math.max(0, Math.floor((safeStartMs * sampleRate) / 1000))
	const hiSample = Math.max(
		loSample + 1,
		safeEndMs > safeStartMs ? Math.ceil((safeEndMs * sampleRate) / 1000) : loSample + 1,
	)
	return { safeStartMs, safeEndMs, loSample, hiSample }
}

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

		const clipWin = resolveParalinguisticClipWindow(startMs, endMs, maxClipSec, sampleRate)
		if (clipWin.loSample >= totalFrames) {
			throw new Error('WAV clip start exceeds total audio frames')
		}
		const startFrame = clipWin.loSample
		const endFrame = Math.max(startFrame + 1, Math.min(totalFrames, clipWin.hiSample))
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
	overlap?: boolean
}): boolean {
	if (turn.overlap) return false
	if (turn.endMs - turn.startMs < 2500) return false
	const normalized = turn.text.replace(/[^\p{L}\p{N}]+/gu, '')
	return normalized.length >= 8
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

	const normalizedEndpointUrl = normalizeKiwyV1BaseUrl(options.kiwyBaseUrl)

	return {
		endpointUrl: normalizedEndpointUrl,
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

export function offlineAudioIntelHealth(
	cfg: AudioIntelSettings,
	gatewayUrl: string,
	error?: string,
): AudioIntelHealth {
	return {
		reachable: false,
		gatewayUrl,
		diarization: {
			ready: false,
			model: cfg.diarizationModel,
			activeSessions: 0,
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
	expectedTask: 'diarization',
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
		const diarRt = diarModel?.kiwy?.runtimeId
			? runtimes.find((r) => r.id === diarModel.kiwy?.runtimeId)
			: undefined

		const diarReady = Boolean(diarModel)

		return {
			reachable: diarReady,
			gatewayUrl: v1,
			diarization: {
				ready: diarReady,
				model: diarModel?.id || cfg.diarizationModel,
				activeSessions: diarRt?.activeStreams ?? 0,
				vramMb: diarRt?.vramMb ?? 0,
			},
			...(!diarReady ? { error: `Kiwy 缺少分离模型：${cfg.diarizationModel}` } : {}),
		}
	} catch {
		return offlineAudioIntelHealth(cfg, v1, 'Kiwy 本地网关未运行')
	}
}
