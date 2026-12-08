import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import type { AudioTrack, ReasoningEffort } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export const AZURE_AI_SCOPE = 'https://ai.azure.com/.default'

const ALLOWED_AZURE_SUFFIXES = [
	'.services.ai.azure.com',
	'.openai.azure.com',
	'.cognitiveservices.azure.com',
]

export function isAllowedAzureAiHost(host: string): boolean {
	const cleaned = host.trim().toLowerCase().replace(/\.$/, '')
	if (!cleaned || cleaned.includes('/') || cleaned.includes(':')) return false
	return ALLOWED_AZURE_SUFFIXES.some((suffix) => cleaned.endsWith(suffix))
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

export class AzCliTokenProvider {
	private cachedToken = ''
	private expiresAtMs = 0
	private readonly tenantId: string
	private readonly fetchTokenFn?: (tenantId: string, scope: string) => Promise<string>

	constructor(
		tenantId: string,
		fetchTokenFn?: (tenantId: string, scope: string) => Promise<string>,
	) {
		this.tenantId = tenantId.trim()
		this.fetchTokenFn = fetchTokenFn
	}

	async getToken(scope = AZURE_AI_SCOPE): Promise<string> {
		if (this.cachedToken && Date.now() + 120_000 < this.expiresAtMs) {
			return this.cachedToken
		}
		if (this.fetchTokenFn) {
			this.cachedToken = await this.fetchTokenFn(this.tenantId, scope)
			this.expiresAtMs = Date.now() + 15 * 60_000
			return this.cachedToken
		}

		const args = ['account', 'get-access-token', '--scope', scope, '--output', 'json']
		if (this.tenantId) {
			args.push('--tenant', this.tenantId)
		}
		const { stdout } = await execFileAsync('az', args, { timeout: 15_000 })
		const parsed = JSON.parse(stdout) as { accessToken: string; expiresOn?: string }
		this.cachedToken = parsed.accessToken.trim()
		this.expiresAtMs = parsed.expiresOn
			? new Date(parsed.expiresOn).getTime()
			: Date.now() + 30 * 60_000
		return this.cachedToken
	}
}

export interface AzureMaiOptions {
	host: string
	tenantId: string
	streamingDeployment: string
	fastModel: string
	tokenProvider?: AzCliTokenProvider
	createWebSocket?: (url: string, headers: Record<string, string>) => WebSocket
	fetchImpl?: typeof globalThis.fetch
}

export class AzureMaiSttProvider implements SttProvider {
	readonly id = 'azure-mai'
	readonly capabilities: SttCapabilities = {
		supportsStreaming: true,
		supportsDiarization: true,
		supportsHotwords: true,
		supportedLanguages: ['zh', 'en', 'ja'],
	}

	private readonly host: string
	private readonly streamingDeployment: string
	private readonly fastModel: string
	private readonly tokens: AzCliTokenProvider
	private readonly createWs: (url: string, headers: Record<string, string>) => WebSocket
	private readonly fetchFn: typeof globalThis.fetch

	constructor(options: AzureMaiOptions) {
		this.host = options.host.trim()
		this.streamingDeployment = options.streamingDeployment.trim() || 'mai-transcribe-2-streaming'
		this.fastModel = options.fastModel.trim() || 'MAI-Transcribe-2.5'
		this.tokens = options.tokenProvider ?? new AzCliTokenProvider(options.tenantId)
		this.createWs =
			options.createWebSocket ??
			((url, headers) => new WebSocket(url, { headers, handshakeTimeout: 15_000 }))
		this.fetchFn = options.fetchImpl ?? globalThis.fetch
	}

	async createStreamSession(options: {
		track: AudioTrack
		language?: string
		onEvent: (event: SttTranscriptEvent) => void
	}): Promise<SttStreamSession> {
		if (!isAllowedAzureAiHost(this.host)) {
			throw new Error(`Invalid Azure AI host: ${this.host}`)
		}
		const token = await this.tokens.getToken(AZURE_AI_SCOPE)
		const ws = this.createWs(`wss://${this.host}/mai/v1/realtime?intent=transcription`, {
			Authorization: `Bearer ${token}`,
		})

		const segmenter = new SilenceSegmenter(16000, 900)
		let lastStartMs = 0
		let utteranceStartMs: number | null = null
		let latestTimestampMs = 0
		let ready = false
		const pendingChunks: string[] = []
		let deltas: string[] = []
		let intermediate = ''

		const emitInterim = () => {
			const confirmedRaw = deltas.join('')
			const hypothesis = dedupeHypothesis(confirmedRaw, intermediate)
			const confirmedText = confirmedRaw.trimStart()
			const combined = `${confirmedText}${hypothesis}`.trim()
			if (!combined) return
			if (utteranceStartMs === null) utteranceStartMs = latestTimestampMs
			options.onEvent({
				type: 'interim',
				track: options.track,
				speakerLabel: options.track === 'mic' ? '我' : '远端',
				text: combined,
				confirmedText,
				hypothesisText: hypothesis,
				startMs: utteranceStartMs,
				endMs: latestTimestampMs,
			})
		}

		await new Promise<void>((resolveReady, rejectReady) => {
			const timer = setTimeout(() => {
				ws.terminate()
				rejectReady(new Error('Timed out waiting for MAI session.updated'))
			}, 15_000)

			ws.on('error', (err) => {
				clearTimeout(timer)
				rejectReady(err)
			})

			ws.on('open', () => {
				ws.send(
					JSON.stringify({
						type: 'session.update',
						event_id: 'roso-cfg-1',
						session: {
							type: 'transcription',
							audio: {
								input: {
									format: { type: 'audio/pcm', rate: 16000 },
									transcription: {
										model: this.streamingDeployment,
										...(options.language ? { language: options.language } : {}),
									},
									turn_detection: null,
									noise_reduction: null,
								},
							},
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
				const type = typeof msg.type === 'string' ? msg.type : ''
				if (type === 'session.updated') {
					clearTimeout(timer)
					ready = true
					for (const b64 of pendingChunks.splice(0)) {
						ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }))
					}
					resolveReady()
					return
				}

				if (type === 'error' || type.endsWith('.failed')) {
					const errObj = (msg.error ?? msg) as Record<string, unknown>
					const code = String(errObj.code ?? '')
					const errMsg = String(errObj.message ?? '')
					if (
						code === 'input_audio_buffer_commit_empty' ||
						errMsg.toLowerCase().includes('buffer is empty')
					) {
						return
					}
					options.onEvent({
						type: 'error',
						track: options.track,
						speakerLabel: options.track === 'mic' ? '我' : '远端',
						text: '',
						startMs: lastStartMs,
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
					if (chunk) {
						deltas.push(chunk)
						if (intermediate) {
							const trimmed = dedupeHypothesis(deltas.join(''), intermediate)
							intermediate = trimmed.length < intermediate.length ? trimmed : ''
						}
						emitInterim()
					}
				} else if (type.endsWith('.intermediate')) {
					const nextIntermediate =
						typeof msg.intermediate === 'string'
							? msg.intermediate
							: typeof msg.transcript === 'string'
								? msg.transcript
								: ''
					intermediate = nextIntermediate
					emitInterim()
				} else if (type.endsWith('input_audio_transcription.completed')) {
					const fallback = deltas.join('')
					const rawTranscript = typeof msg.transcript === 'string' ? msg.transcript : ''
					const text = (rawTranscript.trim() ? rawTranscript : fallback).trim()
					const startMs = utteranceStartMs ?? lastStartMs
					deltas = []
					intermediate = ''
					utteranceStartMs = null
					if (text) {
						options.onEvent({
							type: 'final',
							track: options.track,
							speakerLabel: options.track === 'mic' ? '我' : '远端',
							text,
							startMs,
							endMs: latestTimestampMs,
						})
					}
					lastStartMs = latestTimestampMs
				}
			})
		})

		return {
			pushPcm(_track, pcm16, timestampMs) {
				latestTimestampMs = timestampMs
				const bytes = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
				const b64 = bytes.toString('base64')
				if (!ready) {
					if (pendingChunks.length < 256) pendingChunks.push(b64)
					return
				}
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }))
					if (segmenter.push(pcm16)) {
						ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
					}
				}
			},
			commit() {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
				}
			},
			async close() {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
					await new Promise((r) => setTimeout(r, 250))
					ws.close(1000, 'done')
				}
			},
		}
	}

	async transcribeFile(options: {
		wavPath: string
		hotwords?: string[]
	}): Promise<FastTranscribedPhrase[]> {
		if (!isAllowedAzureAiHost(this.host)) {
			throw new Error(`Invalid Azure AI host: ${this.host}`)
		}
		const token = await this.tokens.getToken(AZURE_AI_SCOPE)
		const wavBytes = readFileSync(options.wavPath)
		const form = new FormData()
		form.append('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'audio.wav')

		// Verified contract: omit locales for native 65-lang code-switching and omit diarization.maxSpeakers
		const definition: Record<string, unknown> = {
			diarization: { enabled: true },
			enhancedMode: { enabled: true, model: this.fastModel },
		}
		if (options.hotwords && options.hotwords.length > 0) {
			definition.phraseList = { phrases: options.hotwords.slice(0, 10_000) }
		}
		form.append('definition', JSON.stringify(definition))

		const res = await this.fetchFn(
			`https://${this.host}/speechtotext/transcriptions:transcribe?api-version=2025-10-15`,
			{
				method: 'POST',
				headers: { Authorization: `Bearer ${token}` },
				redirect: 'manual',
				body: form,
			},
		)

		if (!res.ok) {
			const detail = await res.text()
			throw new Error(`MAI-Transcribe-2.5 HTTP ${res.status}: ${detail.slice(0, 240)}`)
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
		if (!isAllowedAzureAiHost(this.host)) {
			return { ok: false, latencyMs: 0, message: '请填写合法的 *.services.ai.azure.com 域名' }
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
				message: 'Roso 语音转录连接正常',
			}
		} catch (err) {
			return {
				ok: false,
				latencyMs: Math.round(performance.now() - t0),
				message: err instanceof Error ? err.message : 'MAI 连接失败',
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
					name: 'correct_transcript_term',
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

		const titleCall: LlmToolCall = {
			id: 'tc-title',
			name: 'update_meeting_title',
			arguments: { title: 'SQLite 双库与 MAI 双擎评审' },
		}
		calls.push(titleCall)
		await options.executeTool(titleCall)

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

		const sumCall: LlmToolCall = {
			id: 'tc-exec',
			name: 'update_executive_summary',
			arguments: {
				overview: '已完成双轨存储与无密钥转录方案对齐。',
				addDecision: '采用 app.sqlite + roso.sqlite 双库架构',
				addAction: { text: '跟进真实会议音频回放测试', owner: '我' },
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
