import WebSocket from 'ws'
import {
	buildGeminiLiveTranslateSetup,
	clampLiveTranslateVolume,
	getLiveTranslateLanguage,
	parsePcmSampleRate,
} from '../shared/liveTranslate.ts'
import type {
	LiveTranslateLanguageCode,
	LiveTranslateProfile,
	LiveTranslateVoiceName,
} from '../shared/types.ts'
import { buildGeminiLiveWsUrl } from './providers.ts'

export const LIVE_TRANSLATE_UPLINK_RATE = 16000
export const LIVE_TRANSLATE_UPLINK_CHUNK_SAMPLES = 1600
export const LIVE_TRANSLATE_DOWNLINK_RATE = 24000
export const LIVE_TRANSLATE_VOICED_PEAK_THRESHOLD = 0.008
export const LIVE_TRANSLATE_IDLE_FILLER_INT16_MAX = 3

export const HELPER_CMD_PLAY_PCM = 0x10
export const HELPER_CMD_SET_VOLUME = 0x11
export const HELPER_CMD_FLUSH = 0x12

export interface LiveTranslateAudioAnalysis {
	maxInt16: number
	peak: number
	isSpeech: boolean
	isIdlePadding: boolean
}

export function analyzePcm16(pcm16: Int16Array): LiveTranslateAudioAnalysis {
	let maxInt16 = 0
	for (let i = 0; i < pcm16.length; i++) {
		const v = pcm16[i] ?? 0
		const av = v < 0 ? -v : v
		if (av > maxInt16) maxInt16 = av
	}
	const peak = maxInt16 / 32768
	return {
		maxInt16,
		peak,
		isSpeech: peak > LIVE_TRANSLATE_VOICED_PEAK_THRESHOLD,
		isIdlePadding: maxInt16 <= LIVE_TRANSLATE_IDLE_FILLER_INT16_MAX,
	}
}

export function encodeInt16ToBase64(pcm16: Int16Array): string {
	const buf = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
	return buf.toString('base64')
}

export function decodeBase64ToInt16(base64: string): Int16Array {
	const buf = Buffer.from(base64, 'base64')
	const samples = Math.floor(buf.byteLength / 2)
	const out = new Int16Array(samples)
	for (let i = 0; i < samples; i++) {
		out[i] = buf.readInt16LE(i * 2)
	}
	return out
}

export function mixPcm16Frames(a: Int16Array, b: Int16Array): Int16Array {
	const len = Math.max(a.length, b.length)
	const out = new Int16Array(len)
	for (let i = 0; i < len; i++) {
		const sum = (a[i] ?? 0) + (b[i] ?? 0)
		out[i] = Math.max(-32768, Math.min(32767, sum))
	}
	return out
}

export function encodeHelperPlaybackPcm(pcm16: Int16Array, sampleRate: number): Buffer {
	const payloadBytes = pcm16.byteLength
	const buf = Buffer.allocUnsafe(9 + payloadBytes)
	buf[0] = HELPER_CMD_PLAY_PCM
	buf.writeUInt32LE(Math.max(8000, Math.round(sampleRate)), 1)
	buf.writeUInt32LE(payloadBytes, 5)
	Buffer.from(pcm16.buffer, pcm16.byteOffset, payloadBytes).copy(buf, 9)
	return buf
}

export function encodeHelperPlaybackVolume(volume: number): Buffer {
	const buf = Buffer.allocUnsafe(5)
	buf[0] = HELPER_CMD_SET_VOLUME
	buf.writeFloatLE(clampLiveTranslateVolume(volume, 1), 1)
	return buf
}

export function encodeHelperPlaybackFlush(): Buffer {
	return Buffer.from([HELPER_CMD_FLUSH])
}

export function encodeBrowserAudioPacket(pcm16: Int16Array, sampleRate: number): Buffer {
	const payloadBytes = pcm16.byteLength
	const buf = Buffer.allocUnsafe(4 + payloadBytes)
	buf.writeUInt32LE(Math.max(8000, Math.round(sampleRate)), 0)
	Buffer.from(pcm16.buffer, pcm16.byteOffset, payloadBytes).copy(buf, 4)
	return buf
}

export interface LiveTranslateStreamCallbacks {
	onReady?: () => void
	onInputTranscript?: (text: string, finished: boolean) => void
	onOutputTranscript?: (text: string, finished: boolean) => void
	onAudio?: (pcm16: Int16Array, sampleRate: number) => void
	onTurnComplete?: () => void
	onError?: (error: Error) => void
	onClose?: (info: { code: number; reason: string; intentional: boolean }) => void
}

export interface LiveTranslateStreamSession {
	readonly ready: boolean
	sendPcm16(pcm16: Int16Array): void
	endAudioStream(): void
	close(): void
}

export interface GeminiLiveTranslateSessionOptions {
	baseUrl: string
	apiKey: string
	profile: LiveTranslateProfile
	targetLanguage: LiveTranslateLanguageCode
	voiceName?: LiveTranslateVoiceName
	glossary?: readonly string[]
	callbacks: LiveTranslateStreamCallbacks
	createWebSocket?: (url: string) => WebSocket
}

const MAX_PENDING_CHUNKS = 15

export class GeminiLiveTranslateSession implements LiveTranslateStreamSession {
	private ws: WebSocket | null = null
	private isReady = false
	private intentionalClose = false
	private accumulator = new Int16Array(LIVE_TRANSLATE_UPLINK_CHUNK_SAMPLES)
	private accumulatorLen = 0
	private pendingChunks: Int16Array[] = []
	private readonly callbacks: LiveTranslateStreamCallbacks

	constructor(options: GeminiLiveTranslateSessionOptions) {
		this.callbacks = options.callbacks
		const wsUrl = buildGeminiLiveWsUrl(options.baseUrl, options.apiKey)
		const setupPayload = buildGeminiLiveTranslateSetup({
			profile: options.profile,
			targetLanguage: options.targetLanguage,
			voiceName: options.voiceName,
			glossary: options.glossary,
		})
		const ws = options.createWebSocket ? options.createWebSocket(wsUrl) : new WebSocket(wsUrl)
		this.ws = ws

		ws.on('open', () => {
			if (this.intentionalClose) return
			ws.send(JSON.stringify(setupPayload))
		})

		ws.on('message', (raw) => {
			if (this.intentionalClose) return
			let msg: Record<string, unknown>
			try {
				msg = JSON.parse(String(raw)) as Record<string, unknown>
			} catch {
				return
			}

			if (msg.error && typeof msg.error === 'object') {
				const errObj = msg.error as { message?: string; status?: string }
				this.callbacks.onError?.(
					new Error(errObj.message || errObj.status || 'Gemini Live Translate error'),
				)
				return
			}

			if (msg.setupComplete) {
				this.isReady = true
				this.callbacks.onReady?.()
				for (const chunk of this.pendingChunks.splice(0)) {
					this.sendChunkNow(chunk)
				}
				return
			}

			const sc = msg.serverContent as
				| {
						inputTranscription?: { text?: string; finished?: boolean }
						outputTranscription?: { text?: string; finished?: boolean }
						modelTurn?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> }
						turnComplete?: boolean
				  }
				| undefined
			if (!sc) return

			if (sc.inputTranscription?.text) {
				this.callbacks.onInputTranscript?.(
					sc.inputTranscription.text,
					Boolean(sc.inputTranscription.finished),
				)
			}

			if (sc.outputTranscription?.text) {
				this.callbacks.onOutputTranscript?.(
					sc.outputTranscription.text,
					Boolean(sc.outputTranscription.finished),
				)
			}

			for (const part of sc.modelTurn?.parts ?? []) {
				const b64 = part.inlineData?.data
				if (b64) {
					const pcm16 = decodeBase64ToInt16(b64)
					this.callbacks.onAudio?.(pcm16, parsePcmSampleRate(part.inlineData?.mimeType))
				}
			}

			if (sc.turnComplete) {
				this.callbacks.onTurnComplete?.()
			}
		})

		ws.on('error', (err) => {
			if (this.intentionalClose) return
			this.callbacks.onError?.(err)
		})

		ws.on('close', (code, reasonBuf) => {
			if (this.ws !== ws) return
			this.isReady = false
			this.ws = null
			this.callbacks.onClose?.({
				code,
				reason: reasonBuf.toString('utf8'),
				intentional: this.intentionalClose,
			})
		})
	}

	get ready(): boolean {
		return this.isReady
	}

	private sendChunkNow(chunk: Int16Array): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isReady) return
		this.ws.send(
			JSON.stringify({
				realtimeInput: {
					audio: {
						data: encodeInt16ToBase64(chunk),
						mimeType: `audio/pcm;rate=${LIVE_TRANSLATE_UPLINK_RATE}`,
					},
				},
			}),
		)
	}

	sendPcm16(pcm16: Int16Array): void {
		if (this.intentionalClose || !this.ws || pcm16.length === 0) return
		let offset = 0
		while (offset < pcm16.length) {
			const remaining = LIVE_TRANSLATE_UPLINK_CHUNK_SAMPLES - this.accumulatorLen
			const take = Math.min(remaining, pcm16.length - offset)
			this.accumulator.set(pcm16.subarray(offset, offset + take), this.accumulatorLen)
			this.accumulatorLen += take
			offset += take

			if (this.accumulatorLen >= LIVE_TRANSLATE_UPLINK_CHUNK_SAMPLES) {
				const frame = this.accumulator.slice()
				this.accumulatorLen = 0
				if (this.isReady) {
					this.sendChunkNow(frame)
				} else {
					this.pendingChunks.push(frame)
					if (this.pendingChunks.length > MAX_PENDING_CHUNKS) {
						this.pendingChunks.shift()
					}
				}
			}
		}
	}

	endAudioStream(): void {
		if (
			this.intentionalClose ||
			!this.ws ||
			this.ws.readyState !== WebSocket.OPEN ||
			!this.isReady
		) {
			return
		}
		if (this.accumulatorLen > 0) {
			this.sendChunkNow(this.accumulator.subarray(0, this.accumulatorLen))
			this.accumulatorLen = 0
		}
		this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
	}

	close(): void {
		if (this.intentionalClose) return
		this.intentionalClose = true
		this.isReady = false
		this.pendingChunks.length = 0
		this.accumulatorLen = 0
		const ws = this.ws
		this.ws = null
		if (!ws) return
		try {
			ws.close(1000, 'client closed')
		} catch {
			// Ignore close errors on torn sockets
		}
	}
}

const MOCK_TRANSLATED_PHRASES: Record<LiveTranslateLanguageCode, readonly string[]> = {
	'zh-CN': ['我们先对齐一下架构和实时同传方案。', '系统音频将通过低延迟通道同步输出中文译音。'],
	en: [
		'Let us align on the architecture and live voice interpretation setup.',
		'System audio is streamed through Gemini 4 Live Translate in real time.',
	],
	ja: [
		'まずアーキテクチャと同時通訳の構成を確認しましょう。',
		'システム音声を低遅延でリアルタイム翻訳出力します。',
	],
	ko: ['먼저 아키텍처와 실시간 동시통역 구성을 맞추겠습니다.'],
	es: ['Alineemos primero la arquitectura y la interpretación simultánea en vivo.'],
	fr: ['Alignons d’abord l’architecture et l’interprétation simultanée en direct.'],
	de: ['Stimmen wir zuerst die Architektur und die Live-Simultanübersetzung ab.'],
	ru: ['Давайте сначала согласуем архитектуру и синхронный перевод в реальном времени.'],
}

export class MockLiveTranslateSession implements LiveTranslateStreamSession {
	private isReady = false
	private closed = false
	private framesSeen = 0
	private phraseIdx = 0
	private readonly targetLanguage: LiveTranslateLanguageCode
	private readonly callbacks: LiveTranslateStreamCallbacks
	private readonly readyTimer: ReturnType<typeof setTimeout>

	constructor(options: {
		targetLanguage: LiveTranslateLanguageCode
		callbacks: LiveTranslateStreamCallbacks
	}) {
		this.targetLanguage = options.targetLanguage
		this.callbacks = options.callbacks
		this.readyTimer = setTimeout(() => {
			if (this.closed) return
			this.isReady = true
			this.callbacks.onReady?.()
		}, 15)
		this.readyTimer.unref?.()
	}

	get ready(): boolean {
		return this.isReady
	}

	sendPcm16(pcm16: Int16Array): void {
		if (this.closed || !this.isReady || pcm16.length === 0) return
		this.framesSeen += 1
		if (this.framesSeen % 2 !== 1) return

		const phrases = MOCK_TRANSLATED_PHRASES[this.targetLanguage] ?? MOCK_TRANSLATED_PHRASES['zh-CN']
		const translated = phrases[this.phraseIdx % phrases.length] ?? phrases[0] ?? ''
		this.phraseIdx += 1

		const sampleCount = 2400
		const audio = new Int16Array(sampleCount)
		for (let i = 0; i < sampleCount; i++) {
			audio[i] = Math.round(Math.sin((i / sampleCount) * Math.PI * 16) * 2600)
		}

		this.callbacks.onInputTranscript?.('Live meeting speech input', true)
		this.callbacks.onOutputTranscript?.(translated, true)
		this.callbacks.onAudio?.(audio, LIVE_TRANSLATE_DOWNLINK_RATE)
		this.callbacks.onTurnComplete?.()
	}

	endAudioStream(): void {
		if (this.closed || !this.isReady) return
		this.callbacks.onTurnComplete?.()
	}

	close(): void {
		if (this.closed) return
		this.closed = true
		this.isReady = false
		clearTimeout(this.readyTimer)
		this.callbacks.onClose?.({ code: 1000, reason: 'mock closed', intentional: true })
	}
}

export async function probeGeminiLiveTranslate(options: {
	baseUrl: string
	apiKey: string
	profile: LiveTranslateProfile
	targetLanguage: LiveTranslateLanguageCode
	voiceName?: LiveTranslateVoiceName
	timeoutMs?: number
	createWebSocket?: (url: string) => WebSocket
}): Promise<{ ok: boolean; latencyMs: number; message: string }> {
	const t0 = performance.now()
	if (!options.apiKey.trim()) {
		return {
			ok: false,
			latencyMs: 0,
			message: '未配置 Gemini API Key（可在语音同传或语音转录中填写，或检查 Magpie Google Key）',
		}
	}

	let wsUrl: string
	try {
		wsUrl = buildGeminiLiveWsUrl(options.baseUrl, options.apiKey.trim())
	} catch (err) {
		return {
			ok: false,
			latencyMs: Math.round(performance.now() - t0),
			message: err instanceof Error ? err.message : 'Invalid Gemini API Base URL',
		}
	}

	const setupPayload = buildGeminiLiveTranslateSetup({
		profile: options.profile,
		targetLanguage: options.targetLanguage,
		voiceName: options.voiceName,
	})
	const lang = getLiveTranslateLanguage(options.targetLanguage)
	const timeoutMs = Math.max(20, options.timeoutMs ?? 8000)

	return new Promise((resolve) => {
		let settled = false
		const ws = options.createWebSocket ? options.createWebSocket(wsUrl) : new WebSocket(wsUrl)
		const finish = (ok: boolean, message: string) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			try {
				ws.close(1000, 'probe done')
			} catch {
				// Ignore close errors
			}
			resolve({ ok, latencyMs: Math.round(performance.now() - t0), message })
		}

		const timer = setTimeout(() => {
			finish(false, `Gemini 4 Live Translate 握手超时 (${timeoutMs}ms)`)
		}, timeoutMs)
		timer.unref?.()

		ws.on('open', () => {
			ws.send(JSON.stringify(setupPayload))
		})

		ws.on('message', (raw) => {
			try {
				const msg = JSON.parse(String(raw)) as {
					setupComplete?: unknown
					error?: { message?: string; status?: string }
				}
				if (msg.setupComplete) {
					finish(true, `Gemini 4 Live Translate 就绪 (${options.profile} · → ${lang.label})`)
				} else if (msg.error) {
					finish(false, msg.error.message || msg.error.status || 'Gemini Live setup rejected')
				}
			} catch {
				// Ignore non-JSON frames
			}
		})

		ws.on('error', (err) => {
			finish(false, err.message)
		})

		ws.on('close', (code, reasonBuf) => {
			finish(false, `WebSocket 关闭 (${code}) ${reasonBuf.toString('utf8')}`.trim())
		})
	})
}
