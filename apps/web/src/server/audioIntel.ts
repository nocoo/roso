import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import type { AudioIntelHealth, AudioIntelSettings, AudioTrack } from '../shared/types.ts'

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

export interface DiarizationStreamClient {
	pushPcm(pcm16: Int16Array, offsetMs: number): void
	flush(): Promise<void>
	close(): Promise<void>
	isOpen(): boolean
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
	sidecarUrl: string,
	options: {
		meetingId: string
		track: AudioTrack
		prefix: string
		sampleRate?: number
		minSwitchMs?: number
	},
): string {
	const parsed = new URL(sidecarUrl)
	parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
	parsed.pathname = `/ws/diarize/${encodeURIComponent(options.meetingId)}`
	parsed.searchParams.set('track', options.track)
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
	return null
}

export async function connectDiarizationStream(options: {
	sidecarUrl: string
	meetingId: string
	track: AudioTrack
	prefix: string
	sampleRate?: number
	minSwitchMs?: number
	connectTimeoutMs?: number
	onEvent: (event: DiarizationEvent) => void
	onClose?: () => void
}): Promise<DiarizationStreamClient> {
	const wsUrl = buildDiarizeWsUrl(options.sidecarUrl, options)
	const timeoutMs = options.connectTimeoutMs ?? 2500

	const ws = await new Promise<WebSocket>((resolveWs, rejectWs) => {
		const socket = new WebSocket(wsUrl)
		const timer = setTimeout(() => {
			socket.terminate()
			rejectWs(new Error(`Audio-Intel WS connect timeout (${timeoutMs}ms)`))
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

	ws.on('close', () => {
		const done = flushResolver
		flushResolver = null
		done?.()
		options.onClose?.()
	})
	ws.on('error', () => {
		// Non-fatal sidecar stream drop: audio capture & STT continue unaffected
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

const DEFAULT_SIDECAR_DIR = fileURLToPath(new URL('../../../audio-intel', import.meta.url))
const DEFAULT_PYTHON_BIN = fileURLToPath(
	new URL('../../../audio-intel/.venv/bin/python', import.meta.url),
)

export function offlineAudioIntelHealth(cfg: AudioIntelSettings, error?: string): AudioIntelHealth {
	return {
		reachable: false,
		managed: false,
		profile: cfg.enabled ? cfg.profile : 'off',
		sidecarUrl: cfg.sidecarUrl,
		diarization: {
			ready: false,
			model: cfg.diarizationModel,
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

export interface AudioIntelManagerOptions {
	autoSpawn?: boolean
	pythonBin?: string
	sidecarDir?: string
	spawnCommand?: {
		command: string
		args: (cfg: AudioIntelSettings) => string[]
	}
	readyTimeoutMs?: number
	fetchFn?: typeof fetch
}

export class AudioIntelSidecarManager {
	private readonly autoSpawn: boolean
	private readonly pythonBin: string
	private readonly sidecarDir: string
	private readonly spawnCommand?: AudioIntelManagerOptions['spawnCommand']
	private readonly readyTimeoutMs: number
	private readonly fetchFn: typeof fetch
	private child: ChildProcess | null = null
	private childConfigKey = ''
	private lastConfig: AudioIntelSettings = {
		enabled: false,
		profile: 'full',
		sidecarUrl: 'http://127.0.0.1:57068',
		diarizationModel: 'mlx-community/Nemotron-3-Diarization-8bit',
		audioJevModel: 'vanch007/Qwen-Audio-3.1-Jev-MLX-4bit',
		idleUnloadSec: 600,
	}

	constructor(options: AudioIntelManagerOptions = {}) {
		this.autoSpawn = options.autoSpawn ?? true
		this.pythonBin = options.pythonBin ?? DEFAULT_PYTHON_BIN
		this.sidecarDir = options.sidecarDir ?? DEFAULT_SIDECAR_DIR
		this.spawnCommand = options.spawnCommand
		this.readyTimeoutMs = options.readyTimeoutMs ?? 10_000
		this.fetchFn = options.fetchFn ?? fetch
	}

	isManagingProcess(): boolean {
		return Boolean(this.child && this.child.exitCode === null && !this.child.killed)
	}

	async checkHealth(cfg: AudioIntelSettings = this.lastConfig): Promise<AudioIntelHealth> {
		const url = cfg.sidecarUrl.replace(/\/+$/, '')
		try {
			const res = await this.fetchFn(`${url}/health`, {
				signal: AbortSignal.timeout(350),
			})
			if (!res.ok) {
				return offlineAudioIntelHealth(cfg, `HTTP ${res.status}`)
			}
			const data = (await res.json()) as {
				ok?: boolean
				profile?: string
				diarization?: {
					ready?: boolean
					model?: string
					activeSessions?: number
					vramMb?: number
				}
				audioJev?: {
					ready?: boolean
					model?: string
					loaded?: boolean
					vramMb?: number
				}
			}
			return {
				reachable: Boolean(data.ok),
				managed: this.isManagingProcess(),
				profile:
					data.profile === 'off' ||
					data.profile === 'diarization' ||
					data.profile === 'lite' ||
					data.profile === 'full'
						? data.profile
						: cfg.profile,
				sidecarUrl: url,
				diarization: {
					ready: Boolean(data.diarization?.ready),
					model: data.diarization?.model || cfg.diarizationModel,
					activeSessions: Number(data.diarization?.activeSessions ?? 0),
					vramMb: Number(data.diarization?.vramMb ?? 0),
				},
				audioJev: {
					ready: Boolean(data.audioJev?.ready),
					model: data.audioJev?.model || cfg.audioJevModel,
					loaded: Boolean(data.audioJev?.loaded),
					vramMb: Number(data.audioJev?.vramMb ?? 0),
				},
			}
		} catch {
			return offlineAudioIntelHealth(cfg, 'Audio-Intel Sidecar 未运行')
		}
	}

	async syncWithSettings(cfg: AudioIntelSettings): Promise<AudioIntelHealth> {
		this.lastConfig = { ...cfg }
		if (!cfg.enabled || cfg.profile === 'off') {
			await this.stopChild()
			return offlineAudioIntelHealth({ ...cfg, enabled: false, profile: 'off' })
		}

		const configKey = JSON.stringify([
			cfg.sidecarUrl,
			cfg.profile,
			cfg.diarizationModel,
			cfg.audioJevModel,
			cfg.idleUnloadSec,
		])

		if (this.isManagingProcess() && this.childConfigKey === configKey) {
			const current = await this.checkHealth(cfg)
			if (current.reachable) return current
		}

		if (this.isManagingProcess() && this.childConfigKey !== configKey) {
			await this.stopChild()
		}

		const existing = await this.checkHealth(cfg)
		if (existing.reachable) {
			return existing
		}

		if (!this.autoSpawn) {
			return existing
		}

		const cmd = this.spawnCommand?.command ?? this.pythonBin
		if (!this.spawnCommand && !existsSync(cmd)) {
			return offlineAudioIntelHealth(cfg, `未找到 Python 环境：${cmd}`)
		}

		const parsed = new URL(cfg.sidecarUrl)
		const host = parsed.hostname || '127.0.0.1'
		const port = parsed.port || '57068'
		const args = this.spawnCommand
			? this.spawnCommand.args(cfg)
			: [
					'-m',
					'audio_intel',
					'--host',
					host,
					'--port',
					port,
					'--profile',
					cfg.profile,
					'--diarization-model',
					cfg.diarizationModel,
					'--audio-jev-model',
					cfg.audioJevModel,
					'--idle-unload-sec',
					String(cfg.idleUnloadSec),
				]

		const spawned = spawn(cmd, args, {
			cwd: existsSync(this.sidecarDir) ? this.sidecarDir : process.cwd(),
			stdio: 'ignore',
			env: { ...process.env },
		})
		this.child = spawned
		this.childConfigKey = configKey
		let spawnErr: string | null = null
		spawned.once('error', (err) => {
			spawnErr = err.message
			if (this.child === spawned) {
				this.child = null
				this.childConfigKey = ''
			}
		})
		spawned.once('exit', () => {
			if (this.child === spawned) {
				this.child = null
				this.childConfigKey = ''
			}
		})

		const deadline = Date.now() + this.readyTimeoutMs
		while (Date.now() < deadline) {
			if (spawnErr) {
				return offlineAudioIntelHealth(cfg, `Audio-Intel 启动失败：${spawnErr}`)
			}
			if (!this.isManagingProcess()) {
				return offlineAudioIntelHealth(cfg, 'Audio-Intel 进程意外退出')
			}
			const h = await this.checkHealth(cfg)
			if (h.reachable) return h
			await new Promise((r) => setTimeout(r, 150))
		}
		return offlineAudioIntelHealth(cfg, 'Audio-Intel 启动超时')
	}

	async stopChild(): Promise<void> {
		const proc = this.child
		this.child = null
		this.childConfigKey = ''
		if (!proc || proc.exitCode !== null) return
		await new Promise<void>((resolveStop) => {
			const killTimer = setTimeout(() => {
				try {
					proc.kill('SIGKILL')
				} catch {
					// Ignore already exited
				}
				resolveStop()
			}, 1500)
			proc.once('exit', () => {
				clearTimeout(killTimer)
				resolveStop()
			})
			try {
				proc.kill('SIGTERM')
			} catch {
				clearTimeout(killTimer)
				resolveStop()
			}
		})
	}

	async close(): Promise<void> {
		await this.stopChild()
	}
}
