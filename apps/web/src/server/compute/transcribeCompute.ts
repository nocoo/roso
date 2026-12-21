import { OpenPlatformConflictError } from '../../shared/contextSections.ts'
import type {
	AudioTrack,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	UsageEventInput,
} from '../../shared/types.ts'
import type { SttProvider } from '../providers.ts'
import { SubstrateValidationError } from '../substrate/validators.ts'
import type { WorkspaceVault } from '../vault.ts'
import {
	materializeWavChunkToTemp,
	parseWavFileAsync,
	planWavChunks,
	resolveLocalWavPathForCompute,
} from './wavSlice.ts'

export const DEFAULT_COMPUTE_MAX_CONCURRENT = 2
export const DEFAULT_COMPUTE_MAX_QUEUED = 6

export const ENGINE_HOTWORD_CAPS: Record<ComputeTranscribeEngine, number> = {
	mai: 10_000,
	gemini: 1_000,
	kiwy: 64,
}

interface QueuedWaiter {
	resolve: () => void
	reject: (err: unknown) => void
	cleanup?: () => void
}

export class ComputeSemaphore {
	private readonly maxConcurrent: number
	private readonly maxQueued: number
	private active = 0
	private readonly queue: QueuedWaiter[] = []

	constructor(options?: { maxConcurrent?: number; maxQueued?: number }) {
		this.maxConcurrent = Math.max(1, options?.maxConcurrent ?? DEFAULT_COMPUTE_MAX_CONCURRENT)
		this.maxQueued = Math.max(0, options?.maxQueued ?? DEFAULT_COMPUTE_MAX_QUEUED)
	}

	get stats(): { active: number; queued: number } {
		return { active: this.active, queued: this.queue.length }
	}

	async acquire(signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) {
			throw new SubstrateValidationError('REQUEST_ABORTED', 'Compute request aborted', {
				status: 499,
			})
		}
		if (this.active < this.maxConcurrent) {
			this.active += 1
			return this.createRelease()
		}
		if (this.queue.length >= this.maxQueued) {
			throw new SubstrateValidationError(
				'COMPUTE_BUSY',
				`Transcription compute queue is full (${this.active} active, ${this.queue.length} queued)`,
				{ status: 429 },
			)
		}

		await new Promise<void>((resolve, reject) => {
			const waiter: QueuedWaiter = { resolve, reject }
			if (signal) {
				const onAbort = () => {
					const idx = this.queue.indexOf(waiter)
					if (idx >= 0) this.queue.splice(idx, 1)
					reject(
						new SubstrateValidationError(
							'REQUEST_ABORTED',
							'Compute request aborted while queued',
							{
								status: 499,
							},
						),
					)
				}
				signal.addEventListener('abort', onAbort, { once: true })
				waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
			}
			this.queue.push(waiter)
		})

		this.active += 1
		return this.createRelease()
	}

	private createRelease(): () => void {
		let released = false
		return () => {
			if (released) return
			released = true
			this.active = Math.max(0, this.active - 1)
			const next = this.queue.shift()
			if (next) {
				next.cleanup?.()
				next.resolve()
			}
		}
	}
}

export type ComputeBatchSttProvider = Pick<SttProvider, 'id' | 'modelName' | 'transcribeFile'>

export interface ComputeTranscribeRunnerOptions {
	resolveProvider: (engine: ComputeTranscribeEngine) => ComputeBatchSttProvider | null
	recordUsage?: (input: UsageEventInput) => void
	semaphore?: ComputeSemaphore
}

export interface RunComputeTranscribeInput {
	vault: WorkspaceVault
	meetingId: string
	recordingActive: boolean
	track: AudioTrack
	engine: ComputeTranscribeEngine
	fromMs?: number
	toMs?: number
	hotwords?: string[]
	language?: string
	signal?: AbortSignal
	maxChunkPcmBytes?: number
	maxWindowMs?: number
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true
	if (err instanceof DOMException && err.name === 'AbortError') return true
	if (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'))) {
		return true
	}
	return false
}

function classifyUpstreamStatus(err: unknown): number {
	const msg = err instanceof Error ? err.message : String(err)
	if (/timeout|timed out|TimeoutError/i.test(msg)) return 504
	if (/HTTP 503|memory_budget_exceeded|unreachable|connection refused/i.test(msg)) return 503
	return 502
}

export class ComputeTranscribeRunner {
	private readonly resolveProvider: (
		engine: ComputeTranscribeEngine,
	) => ComputeBatchSttProvider | null
	private readonly recordUsage?: (input: UsageEventInput) => void
	readonly semaphore: ComputeSemaphore

	constructor(options: ComputeTranscribeRunnerOptions) {
		this.resolveProvider = options.resolveProvider
		this.recordUsage = options.recordUsage
		this.semaphore = options.semaphore ?? new ComputeSemaphore()
	}

	async run(input: RunComputeTranscribeInput): Promise<ComputeTranscribeResult> {
		if (input.recordingActive) {
			throw new OpenPlatformConflictError(
				'RECORDING_ACTIVE',
				'Cannot run batch transcription compute while recording capture is active',
			)
		}

		const provider = this.resolveProvider(input.engine)
		if (!provider?.transcribeFile) {
			throw new SubstrateValidationError(
				'ENGINE_NOT_CONFIGURED',
				`Transcription engine '${input.engine}' is not configured or does not support batch WAV transcription`,
				{ status: 400 },
			)
		}

		const { wavPath } = resolveLocalWavPathForCompute(input.vault, input.meetingId, input.track)
		const header = await parseWavFileAsync(wavPath)
		const plan = await planWavChunks(wavPath, header, {
			fromMs: input.fromMs,
			toMs: input.toMs,
			maxChunkPcmBytes: input.maxChunkPcmBytes,
			maxWindowMs: input.maxWindowMs,
		})

		const hotwordCap = ENGINE_HOTWORD_CAPS[input.engine]
		const hotwords =
			input.hotwords && input.hotwords.length > 0
				? input.hotwords
						.map((w) => w.trim())
						.filter(Boolean)
						.slice(0, hotwordCap)
				: undefined

		const release = await this.semaphore.acquire(input.signal)
		const t0 = performance.now()
		let totalBytesSent = 0
		let totalAudioMs = 0
		let requestCount = 0
		const allPhrases: ComputeTranscribePhrase[] = []

		try {
			for (const chunk of plan.chunks) {
				if (input.signal?.aborted) {
					throw new SubstrateValidationError(
						'REQUEST_ABORTED',
						'Transcription compute aborted by caller',
						{ status: 499 },
					)
				}

				const { tempWavPath, cleanup } = await materializeWavChunkToTemp(wavPath, header, chunk)
				try {
					requestCount += 1
					totalBytesSent += chunk.byteLength + 44
					totalAudioMs += chunk.endMs - chunk.startMs
					const rawPhrases = await provider.transcribeFile({
						wavPath: tempWavPath,
						hotwords,
						language: input.language,
						signal: input.signal,
					})
					for (const phrase of rawPhrases) {
						const text = phrase.text.trim()
						if (!text) continue
						const localOffsetMs = Math.max(0, Math.round(phrase.offsetMs))
						const durationMs = Math.max(0, Math.round(phrase.durationMs))
						const startMs = chunk.startMs + localOffsetMs
						allPhrases.push({
							speaker: Number.isFinite(phrase.speaker)
								? Math.max(0, Math.round(phrase.speaker))
								: 0,
							locale: phrase.locale || input.language || 'zh',
							startMs,
							endMs: startMs + durationMs,
							durationMs,
							text,
							timed: localOffsetMs > 0 || durationMs > 0,
						})
					}
				} catch (err) {
					if (err instanceof SubstrateValidationError) throw err
					if (isAbortLikeError(err, input.signal)) {
						throw new SubstrateValidationError('REQUEST_ABORTED', 'Transcription compute aborted', {
							status: 499,
						})
					}
					const status = classifyUpstreamStatus(err)
					const message = err instanceof Error ? err.message : String(err)
					this.recordUsage?.({
						meetingId: input.meetingId,
						category: 'stt_batch',
						operation: `compute_transcribe:${input.engine}`,
						provider: provider.id,
						model: provider.modelName ?? provider.id,
						status: 'error',
						requestCount,
						audioMs: totalAudioMs,
						inputBytes: totalBytesSent,
						latencyMs: Math.round(performance.now() - t0),
					})
					throw new SubstrateValidationError(
						'COMPUTE_UPSTREAM_FAILED',
						`Engine '${input.engine}' failed on chunk [${chunk.startMs}ms..${chunk.endMs}ms]: ${message}`,
						{
							status,
							details: {
								engine: input.engine,
								track: input.track,
								failedWindow: { fromMs: chunk.startMs, toMs: chunk.endMs },
							},
						},
					)
				} finally {
					await cleanup()
				}
			}

			allPhrases.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
			const outputChars = allPhrases.reduce((sum, p) => sum + p.text.length, 0)
			this.recordUsage?.({
				meetingId: input.meetingId,
				category: 'stt_batch',
				operation: `compute_transcribe:${input.engine}`,
				provider: provider.id,
				model: provider.modelName ?? provider.id,
				status: 'ok',
				requestCount,
				outputChars,
				audioMs: totalAudioMs,
				inputBytes: totalBytesSent,
				latencyMs: Math.round(performance.now() - t0),
			})

			return {
				meetingId: input.meetingId,
				track: input.track,
				engine: input.engine,
				audioEtag: header.audioEtag,
				fromMs: plan.fromMs,
				toMs: plan.toMs,
				durationMs: plan.toMs - plan.fromMs,
				chunkCount: plan.chunks.length,
				phrases: allPhrases,
			}
		} finally {
			release()
		}
	}
}
