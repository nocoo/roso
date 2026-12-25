import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
	AudioDestinationPolicy,
	AudioTrack,
	LiveWsEvent,
	RecordingMode,
	TranscriptTurn,
	TranslationSettings,
	TurnParalinguistics,
} from '../../../shared/types.ts'
import { resolveParalinguisticClipWindow } from '../../audioIntel.ts'
import type { Decision2Client } from '../../compute/decision2Client.ts'
import { MeetingOrchestrator, type OrchestratorOptions } from '../../orchestrator.ts'
import type {
	BatchWindowResult,
	LiveBatchProvider,
	LlmProvider,
	SttProvider,
	SttTranscriptEvent,
} from '../../providers.ts'
import { composeTimeline, TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import { normalizeIncomingBundleToV3, WorkspaceVault } from '../../vault.ts'
import { FakeClock } from '../bus/clock.ts'

export function synthTonePcm(
	samples: number,
	amp = 7500,
	freqStep = 0.13,
	sampleOffset = 0,
): Int16Array {
	const buf = new Int16Array(Math.max(0, Math.round(samples)))
	for (let i = 0; i < buf.length; i++) {
		const idx = sampleOffset + i
		// Deterministic sample-position-unique carrier + slow chirp so any shifted WAV slice is byte-distinct.
		const carrier = Math.sin(idx * freqStep + (idx % 100_000) * 0.000017)
		const tag = Math.sin(idx * 0.00073) * 0.08
		buf[i] = Math.max(-32767, Math.min(32767, Math.round((carrier * 0.92 + tag) * amp)))
	}
	return buf
}

export function synthAmbientNoisePcm(samples: number, rmsTarget = 0.009): Int16Array {
	const buf = new Int16Array(Math.max(0, Math.round(samples)))
	const amp = Math.round(rmsTarget * Math.SQRT2 * 32767)
	for (let i = 0; i < buf.length; i++) {
		buf[i] = Math.round(Math.sin(i * 0.37) * amp)
	}
	return buf
}

export function synthSilencePcm(samples: number): Int16Array {
	return new Int16Array(Math.max(0, Math.round(samples)))
}

export interface CloudSendRecord {
	readonly kind: 'stream' | 'batch' | 'decision2_main' | 'decision2_prev_tail' | 'paralinguistics'
	readonly bytes: number
	readonly policyAtSend: AudioDestinationPolicy
	readonly afterLocalOnlyTightening: boolean
	readonly journalAuthorizedAtSend: boolean
	readonly payloadMatchesDiskSlice?: boolean
	readonly meetingId?: string
	readonly track?: AudioTrack
	readonly loSample?: number
	readonly hiSample?: number
	readonly settledThroughAtSend?: number
	readonly startMs?: number
	readonly endMs?: number
}

export interface CloudAudioEgressLedger {
	streamBytes: number
	batchBytes: number
	batchCalls: number
	decision2MainBytes: number
	decision2PrevTailBytes: number
	paralinguisticsBytes: number
	paralinguisticsCalls: number
	liveTranslateBytes: number
	sends: CloudSendRecord[]
	totalCloudBytes(): number
}

export interface HarnessBatchRequest {
	audioBuffer: Buffer
	audioSamples: number
	hotwords?: string[]
	enableDiarization?: boolean
	signal?: AbortSignal
	audioMeta?: {
		meetingId: string
		track: AudioTrack
		loSample: number
		hiSample: number
		purpose?: 'live_calibration' | 'stop_gap_recovery' | 'stop_calibration'
	}
	callIndex: number
}

export interface LiveSessionHarnessOptions {
	destinationPolicy?: AudioDestinationPolicy
	mode?: RecordingMode
	batchProviderKind?:
		'cloud_mai' | 'local_kiwy' | 'non_loopback_kiwy' | 'local_kiwy_unavailable' | 'none'
	onBatchTranscribe?: (req: HarnessBatchRequest) => Promise<BatchWindowResult> | BatchWindowResult
	decision2Client?: Decision2Client | null
	llmProvider?: LlmProvider
	translationLlmProvider?: LlmProvider
	enableParalinguistics?: boolean
	onAnalyzeParalinguistics?: (input: {
		wavPath: string
		startMs: number
		endMs: number
		track: AudioTrack
		speaker: string
		text?: string
	}) => Promise<TurnParalinguistics | null>
	batchBarrierMaxWaitMs?: number
	firstTickDelayMs?: number
	periodicIntervalMs?: number
	initialNowMs?: number
}

export interface AssertInvariantsOptions {
	checkpoint: 'recording' | 'paused' | 'post_drain'
	expectHealthyProviders?: boolean
	/** Set true when the meeting started cloud_allowed and tightened mid-meeting to local_only. */
	tightenedToLocalOnlyMidMeeting?: boolean
	fencedExpectations?: ReadonlyArray<{
		turnId: string
		text: string
		speaker: string
		startMs?: number
		endMs?: number
	}>
}

function makeDefaultLlm(): LlmProvider {
	return {
		id: 'harness-llm',
		async generateText(opts) {
			if (opts.systemPrompt.includes('post-meeting') || opts.userPrompt.includes('纪要')) {
				return JSON.stringify({
					overview: 'Harness final authoritative overview.',
					decisions: ['Decision confirmed'],
					actions: [],
					risks: [],
					chapters: [],
				})
			}
			return `译:${opts.userPrompt}`
		},
		async generateWithTools() {
			return { text: 'ok', toolCalls: [] }
		},
	}
}

export class LiveSessionHarness {
	readonly dir: string
	private _vault: WorkspaceVault
	readonly clock: FakeClock
	readonly events: LiveWsEvent[] = []
	readonly egress: CloudAudioEgressLedger
	private opts: LiveSessionHarnessOptions
	private currentPolicy: AudioDestinationPolicy
	private tightenedToLocalOnly = false
	private hadReboot = false
	private batchKind: NonNullable<LiveSessionHarnessOptions['batchProviderKind']>
	private streamCallbacks: Partial<Record<AudioTrack, (ev: SttTranscriptEvent) => void>> = {}
	private pcmSampleCursor = new Map<string, number>()
	private _orchestrator: MeetingOrchestrator

	constructor(options: LiveSessionHarnessOptions = {}) {
		this.opts = options
		this.dir = mkdtempSync(join(tmpdir(), 'roso-t3-harness-'))
		this._vault = new WorkspaceVault(this.dir)
		this.clock = new FakeClock(options.initialNowMs ?? 1_700_000_000_000)
		this.currentPolicy = options.destinationPolicy ?? 'cloud_allowed'
		this.batchKind = options.batchProviderKind ?? 'cloud_mai'

		const ledger: CloudAudioEgressLedger = {
			streamBytes: 0,
			batchBytes: 0,
			batchCalls: 0,
			decision2MainBytes: 0,
			decision2PrevTailBytes: 0,
			paralinguisticsBytes: 0,
			paralinguisticsCalls: 0,
			liveTranslateBytes: 0,
			sends: [],
			totalCloudBytes() {
				return (
					ledger.streamBytes +
					ledger.batchBytes +
					ledger.decision2MainBytes +
					ledger.decision2PrevTailBytes +
					ledger.paralinguisticsBytes +
					ledger.liveTranslateBytes
				)
			},
		}
		this.egress = ledger
		this._orchestrator = this.buildOrchestrator()
	}

	get vault(): WorkspaceVault {
		return this._vault
	}

	get orchestrator(): MeetingOrchestrator {
		return this._orchestrator
	}

	setDestinationPolicy(policy: AudioDestinationPolicy): void {
		this.currentPolicy = policy
	}

	tightenPolicyToLocalOnly(): void {
		this.currentPolicy = 'local_only'
		this.tightenedToLocalOnly = true
		this._orchestrator.enforceDestinationPolicyTightening('local_only')
	}

	setBatchProviderKind(kind: NonNullable<LiveSessionHarnessOptions['batchProviderKind']>): void {
		this.batchKind = kind
	}

	setBatchHandler(handler: LiveSessionHarnessOptions['onBatchTranscribe']): void {
		this.opts = { ...this.opts, onBatchTranscribe: handler }
	}

	setLlmProvider(llm: LlmProvider): void {
		this.opts = { ...this.opts, llmProvider: llm }
	}

	/**
	 * Byte-for-byte binding between an outbound cloud WAV payload and the exact authorized
	 * sample slice `[loSample, hiSample)` on disk (catches both overshot tails and same-length shifted slices).
	 */
	private verifyWavMatchesDiskSlice(
		meetingId: string,
		track: AudioTrack,
		loSample: number,
		hiSample: number,
		wavBuffer: Buffer,
	): boolean {
		const expectedSamples = hiSample - loSample
		if (expectedSamples <= 0 || wavBuffer.byteLength < 44) return false
		const actualPcm = wavBuffer.subarray(44)
		if (actualPcm.byteLength !== expectedSamples * 2) return false
		const sum = this.vault.getMeetingSummary(meetingId)
		if (!sum) return false
		const wavPath = this.vault.audioPath(sum.dirName, track)
		if (!existsSync(wavPath)) return false
		const fd = openSync(wavPath, 'r')
		try {
			const expectedBuf = Buffer.allocUnsafe(expectedSamples * 2)
			const bytesRead = readSync(fd, expectedBuf, 0, expectedBuf.byteLength, 44 + loSample * 2)
			if (bytesRead !== expectedBuf.byteLength) return false
			return actualPcm.equals(expectedBuf)
		} finally {
			closeSync(fd)
		}
	}

	private buildOrchestrator(): MeetingOrchestrator {
		const stt: SttProvider = {
			id: 'harness-cloud-stt',
			capabilities: {
				supportsStreaming: true,
				supportsDiarization: false,
				supportsHotwords: true,
				supportedLanguages: ['zh', 'en'],
			},
			createStreamSession: async (sOpts) => {
				this.streamCallbacks[sOpts.track] = sOpts.onEvent
				return {
					pushPcm: (tr, pcm16) => {
						this.egress.streamBytes += pcm16.byteLength
						this.egress.sends.push({
							kind: 'stream',
							track: tr,
							bytes: pcm16.byteLength,
							policyAtSend: this.currentPolicy,
							afterLocalOnlyTightening: this.tightenedToLocalOnly,
							journalAuthorizedAtSend:
								this.currentPolicy === 'cloud_allowed' && !this.tightenedToLocalOnly,
						})
					},
					commit: () => {},
					close: async () => {
						if (this.streamCallbacks[sOpts.track] === sOpts.onEvent) {
							delete this.streamCallbacks[sOpts.track]
						}
					},
				}
			},
		}

		const makeBatchProvider = (): LiveBatchProvider | null => {
			if (this.batchKind === 'none' || this.batchKind === 'local_kiwy_unavailable') {
				return null
			}
			const isVerifiedLocal = this.batchKind === 'local_kiwy'
			const isNonLoopbackKiwy = this.batchKind === 'non_loopback_kiwy'
			return {
				id: isVerifiedLocal || isNonLoopbackKiwy ? 'kiwy-batch-stt' : 'larky-mai',
				modelName: isVerifiedLocal || isNonLoopbackKiwy ? 'kiwy-local' : 'MAI-Transcribe-2.5',
				...(isVerifiedLocal
					? { endpointUrl: 'http://127.0.0.1:37070/v1' }
					: isNonLoopbackKiwy
						? { endpointUrl: 'https://kiwy.evil.example/v1' }
						: {}),
				transcribeBuffer: async (req) => {
					this.egress.batchCalls += 1
					const audioSamples = Math.max(0, Math.floor((req.audioBuffer.byteLength - 44) / 2))
					if (!isVerifiedLocal) {
						this.egress.batchBytes += req.audioBuffer.byteLength
						const meta = req.audioMeta
						let settledThroughAtSend: number | undefined
						let journalAuthorizedAtSend = false
						let payloadMatchesDiskSlice = false
						if (meta) {
							const journal = this.vault.getCaptureJournalState(meta.meetingId)
							settledThroughAtSend = journal.settledThrough[meta.track]
							payloadMatchesDiskSlice = this.verifyWavMatchesDiskSlice(
								meta.meetingId,
								meta.track,
								meta.loSample,
								meta.hiSample,
								req.audioBuffer,
							)
							journalAuthorizedAtSend =
								this.currentPolicy === 'cloud_allowed' &&
								!this.tightenedToLocalOnly &&
								payloadMatchesDiskSlice &&
								meta.hiSample <= settledThroughAtSend &&
								this.vault.isCloudAudioAllowedForMeeting(meta.meetingId, {
									track: meta.track,
									loSample: meta.loSample,
									hiSample: meta.hiSample,
									requirePositiveJournal: true,
									allowUnresolvedRecovery: meta.purpose === 'stop_gap_recovery',
								})
						}
						this.egress.sends.push({
							kind: 'batch',
							bytes: req.audioBuffer.byteLength,
							policyAtSend: this.currentPolicy,
							afterLocalOnlyTightening: this.tightenedToLocalOnly,
							journalAuthorizedAtSend,
							payloadMatchesDiskSlice,
							...(meta
								? {
										meetingId: meta.meetingId,
										track: meta.track,
										loSample: meta.loSample,
										hiSample: meta.hiSample,
									}
								: {}),
							...(settledThroughAtSend !== undefined ? { settledThroughAtSend } : {}),
						})
					}
					if (this.opts.onBatchTranscribe) {
						return await this.opts.onBatchTranscribe({
							audioBuffer: req.audioBuffer,
							audioSamples,
							hotwords: req.hotwords,
							enableDiarization: req.enableDiarization,
							signal: req.signal,
							audioMeta: req.audioMeta,
							callIndex: this.egress.batchCalls,
						})
					}
					const durMs = Math.max(500, Math.round((audioSamples * 1000) / TIMELINE_SAMPLE_RATE))
					return {
						provider: isVerifiedLocal || isNonLoopbackKiwy ? 'kiwy-batch-stt' : 'larky-mai',
						model: isVerifiedLocal || isNonLoopbackKiwy ? 'kiwy-local' : 'MAI-Transcribe-2.5',
						timingMode: 'exact_word',
						phrases: [
							{
								speaker: 1,
								offsetMs: 0,
								durationMs: durMs,
								text: `精校句${this.egress.batchCalls}。`,
								words: [
									{ text: `精校句${this.egress.batchCalls}。`, offsetMs: 0, durationMs: durMs },
								],
							},
						],
					}
				},
			}
		}

		const wrappedD2 = (): Decision2Client | null => {
			const base = this.opts.decision2Client ?? null
			if (!base) return null
			return {
				...base,
				evaluateWindow: async (req) => {
					const meta = req.audioMeta
					const journal = meta ? this.vault.getCaptureJournalState(meta.meetingId) : null
					const settledThroughAtSend = journal ? journal.settledThrough[req.track] : undefined
					const mainMatchesDisk = Boolean(
						meta &&
						this.verifyWavMatchesDiskSlice(
							meta.meetingId,
							req.track,
							meta.loSample,
							meta.hiSample,
							req.currentAudioWav,
						),
					)
					const mainAuthorized = Boolean(
						meta &&
						settledThroughAtSend !== undefined &&
						mainMatchesDisk &&
						this.currentPolicy === 'cloud_allowed' &&
						!this.tightenedToLocalOnly &&
						meta.hiSample <= settledThroughAtSend &&
						this.vault.isCloudAudioAllowedForMeeting(meta.meetingId, {
							track: req.track,
							loSample: meta.loSample,
							hiSample: meta.hiSample,
							requirePositiveJournal: true,
						}),
					)
					this.egress.decision2MainBytes += req.currentAudioWav.byteLength
					this.egress.sends.push({
						kind: 'decision2_main',
						track: req.track,
						bytes: req.currentAudioWav.byteLength,
						policyAtSend: this.currentPolicy,
						afterLocalOnlyTightening: this.tightenedToLocalOnly,
						journalAuthorizedAtSend: mainAuthorized,
						payloadMatchesDiskSlice: mainMatchesDisk,
						...(meta
							? {
									meetingId: meta.meetingId,
									loSample: meta.loSample,
									hiSample: meta.hiSample,
								}
							: {}),
						...(settledThroughAtSend !== undefined ? { settledThroughAtSend } : {}),
					})
					if (req.prevTailAudioWav) {
						const prevMatchesDisk = Boolean(
							meta &&
							meta.prevTailLoSample !== undefined &&
							meta.prevTailHiSample !== undefined &&
							this.verifyWavMatchesDiskSlice(
								meta.meetingId,
								req.track,
								meta.prevTailLoSample,
								meta.prevTailHiSample,
								req.prevTailAudioWav,
							),
						)
						const prevAuthorized = Boolean(
							meta &&
							settledThroughAtSend !== undefined &&
							prevMatchesDisk &&
							meta.prevTailLoSample !== undefined &&
							meta.prevTailHiSample !== undefined &&
							this.currentPolicy === 'cloud_allowed' &&
							!this.tightenedToLocalOnly &&
							meta.prevTailHiSample <= settledThroughAtSend &&
							this.vault.isCloudAudioAllowedForMeeting(meta.meetingId, {
								track: req.track,
								loSample: meta.prevTailLoSample,
								hiSample: meta.prevTailHiSample,
								requirePositiveJournal: true,
							}),
						)
						this.egress.decision2PrevTailBytes += req.prevTailAudioWav.byteLength
						this.egress.sends.push({
							kind: 'decision2_prev_tail',
							track: req.track,
							bytes: req.prevTailAudioWav.byteLength,
							policyAtSend: this.currentPolicy,
							afterLocalOnlyTightening: this.tightenedToLocalOnly,
							journalAuthorizedAtSend: prevAuthorized,
							payloadMatchesDiskSlice: prevMatchesDisk,
							...(meta && meta.prevTailLoSample !== undefined && meta.prevTailHiSample !== undefined
								? {
										meetingId: meta.meetingId,
										loSample: meta.prevTailLoSample,
										hiSample: meta.prevTailHiSample,
									}
								: {}),
							...(settledThroughAtSend !== undefined ? { settledThroughAtSend } : {}),
						})
					}
					return await base.evaluateWindow(req)
				},
			}
		}

		const defaultLlm = makeDefaultLlm()
		const orchOpts: OrchestratorOptions = {
			vault: this.vault,
			clock: this.clock,
			getSttProvider: () => stt,
			getLiveBatchSttProvider: makeBatchProvider,
			getDecision2Client: wrappedD2,
			getAudioDestinationPolicy: () => this.currentPolicy,
			getLlmProvider: () => this.opts.llmProvider ?? defaultLlm,
			...(this.opts.translationLlmProvider
				? { getTranslationLlmProvider: () => this.opts.translationLlmProvider! }
				: {}),
			...(this.opts.enableParalinguistics
				? {
						isParalinguisticsEnabled: ({ destinationPolicy }) =>
							destinationPolicy === 'cloud_allowed',
						analyzeTurnParalinguistics: async (input) => {
							this.egress.paralinguisticsCalls += 1
							const approxBytes = Math.max(
								0,
								Math.round(((input.endMs - input.startMs) / 1000) * TIMELINE_SAMPLE_RATE * 2),
							)
							const { loSample, hiSample } = resolveParalinguisticClipWindow(
								input.startMs,
								input.endMs,
								12,
								TIMELINE_SAMPLE_RATE,
							)
							const journal = input.meetingId
								? this.vault.getCaptureJournalState(input.meetingId)
								: null
							const settledThroughAtSend = journal ? journal.settledThrough[input.track] : undefined
							const paraAuthorized = Boolean(
								input.meetingId &&
								journal !== null &&
								settledThroughAtSend !== undefined &&
								hiSample <= settledThroughAtSend &&
								this.currentPolicy === 'cloud_allowed' &&
								!this.tightenedToLocalOnly &&
								this.vault.isCloudAudioAllowedForMeeting(input.meetingId, {
									track: input.track,
									loSample,
									hiSample,
									requirePositiveJournal: true,
								}),
							)
							this.egress.paralinguisticsBytes += approxBytes
							this.egress.sends.push({
								kind: 'paralinguistics',
								...(input.meetingId ? { meetingId: input.meetingId } : {}),
								track: input.track,
								loSample,
								hiSample,
								...(settledThroughAtSend !== undefined ? { settledThroughAtSend } : {}),
								startMs: input.startMs,
								endMs: input.endMs,
								bytes: approxBytes,
								policyAtSend: this.currentPolicy,
								afterLocalOnlyTightening: this.tightenedToLocalOnly,
								journalAuthorizedAtSend: paraAuthorized,
							})
							if (this.opts.onAnalyzeParalinguistics) {
								return await this.opts.onAnalyzeParalinguistics(input)
							}
							return {
								emotion: 'calm',
								emotionLabel: 'Calm / Neutral',
								emotionConfidence: 0.9,
								conflictScore: 0.1,
								urgencyScore: 0.1,
								hesitationScore: 0.1,
								model: `harness-d2-tone:${input.startMs}-${input.endMs}`,
							}
						},
					}
				: {}),
			batchBarrierMaxWaitMs: this.opts.batchBarrierMaxWaitMs ?? 2500,
			firstTickDelayMs: this.opts.firstTickDelayMs ?? 60_000,
			periodicIntervalMs: this.opts.periodicIntervalMs ?? 600_000,
			idleWarningMs: 600_000,
			idleAutoEndMs: 1_200_000,
			onEvent: (ev) => this.events.push(ev),
		}

		return new MeetingOrchestrator(orchOpts)
	}

	createMeeting(input?: {
		title?: string
		mode?: RecordingMode
		translation?: TranslationSettings
	}): string {
		const m = this.vault.createMeeting({
			title: input?.title ?? 'T3 Harness Meeting',
			mode: input?.mode ?? this.opts.mode ?? 'dual',
			...(input?.translation ? { translation: input.translation } : {}),
		})
		return m.id
	}

	async start(meetingId: string): Promise<void> {
		await this._orchestrator.startMeeting(meetingId)
		await this.runToIdle(200)
	}

	pushVoiced(meetingId: string, track: AudioTrack, seconds: number, amp = 7500): void {
		const total = Math.round(seconds * TIMELINE_SAMPLE_RATE)
		const chunk = Math.round(0.5 * TIMELINE_SAMPLE_RATE)
		const cursorKey = `${meetingId}:${track}`
		let cursor = this.pcmSampleCursor.get(cursorKey) ?? 0
		for (let offset = 0; offset < total; offset += chunk) {
			const len = Math.min(chunk, total - offset)
			this._orchestrator.ingestPcmFrame(meetingId, track, synthTonePcm(len, amp, 0.13, cursor))
			cursor += len
		}
		this.pcmSampleCursor.set(cursorKey, cursor)
	}

	pushAmbientNoise(meetingId: string, track: AudioTrack, seconds: number, rmsTarget = 0.009): void {
		const total = Math.round(seconds * TIMELINE_SAMPLE_RATE)
		const chunk = Math.round(0.5 * TIMELINE_SAMPLE_RATE)
		const cursorKey = `${meetingId}:${track}`
		let cursor = this.pcmSampleCursor.get(cursorKey) ?? 0
		for (let offset = 0; offset < total; offset += chunk) {
			const len = Math.min(chunk, total - offset)
			this._orchestrator.ingestPcmFrame(meetingId, track, synthAmbientNoisePcm(len, rmsTarget))
			cursor += len
		}
		this.pcmSampleCursor.set(cursorKey, cursor)
	}

	pushSilence(meetingId: string, track: AudioTrack, seconds: number): void {
		const total = Math.round(seconds * TIMELINE_SAMPLE_RATE)
		const chunk = Math.round(0.5 * TIMELINE_SAMPLE_RATE)
		const cursorKey = `${meetingId}:${track}`
		let cursor = this.pcmSampleCursor.get(cursorKey) ?? 0
		for (let offset = 0; offset < total; offset += chunk) {
			const len = Math.min(chunk, total - offset)
			this._orchestrator.ingestPcmFrame(meetingId, track, synthSilencePcm(len))
			cursor += len
		}
		this.pcmSampleCursor.set(cursorKey, cursor)
	}

	emitStreamDelta(meetingId: string, track: AudioTrack, text: string): void {
		const cb = this.streamCallbacks[track]
		const eng = this._orchestrator.trackAdmission.getEngine(meetingId, track)
		const posMs = Math.round(((eng?.writtenThrough ?? 0) * 1000) / TIMELINE_SAMPLE_RATE)
		if (cb) {
			cb({
				type: 'delta',
				track,
				speakerLabel: track === 'mic' ? '我' : '远端-1',
				text,
				startMs: posMs,
				endMs: posMs,
			})
		} else {
			this._orchestrator.realtimeBus.publish(
				{
					meetingId,
					sessionEpoch: this._orchestrator.sessionLifecycle.getState(meetingId)?.sessionEpoch ?? 1,
					type: 'stt.delta',
					payload: {
						track,
						streamEpoch: 1,
						text,
						audioSample: eng?.writtenThrough ?? 0,
					},
				},
				'StreamSttFSM',
			)
		}
	}

	async advance(ms: number): Promise<void> {
		await this.clock.advanceBy(ms)
		await this.yieldOsIo()
		await this.runToIdle(60)
	}

	async runToIdle(maxSteps = 60): Promise<void> {
		for (let i = 0; i < maxSteps; i++) {
			await this.clock.drainMicrotasks()
			const ranMacro = this.clock.drainMacrotasks(256)
			await this.clock.drainMicrotasks()
			if (ranMacro > 0) continue
			await this.yieldOsIo()
			await this.clock.drainMicrotasks()
			const ranAfterIo = this.clock.drainMacrotasks(256)
			await this.clock.drainMicrotasks()
			const p = this.clock.inspectPending()
			if (ranAfterIo === 0 && p.macrotasks === 0 && p.completions.length === 0) {
				break
			}
		}
	}

	async drivePromise<T>(promise: Promise<T>, maxTicks = 200): Promise<T> {
		let done = false
		let result!: T
		let failure: unknown = null
		let failed = false
		const wrapped = promise.then(
			(val) => {
				done = true
				result = val
			},
			(err) => {
				done = true
				failed = true
				failure = err
			},
		)
		for (let i = 0; i < maxTicks && !done; i++) {
			await this.clock.drainMicrotasks()
			this.clock.drainMacrotasks(256)
			await this.clock.drainMicrotasks()
			if (!done) await this.yieldOsIo()
		}
		await wrapped
		if (failed) throw failure
		return result
	}

	async pauseMeeting(meetingId: string) {
		const res = await this.drivePromise(this._orchestrator.pauseMeeting(meetingId))
		await this.runToIdle(60)
		return res
	}

	async resumeMeeting(meetingId: string) {
		const res = await this.drivePromise(this._orchestrator.resumeMeeting(meetingId))
		await this.runToIdle(60)
		return res
	}

	async endMeeting(
		meetingId: string,
		options?: { acknowledgeUnresolved?: boolean; asyncFinalize?: boolean },
	): Promise<void> {
		await this.drivePromise(this._orchestrator.endMeeting(meetingId, options))
		await this.runToIdle(60)
	}

	async flushCalibrationTimers(steps = 4, stepMs = 7_000): Promise<void> {
		for (let i = 0; i < steps; i++) {
			await this.advance(stepMs)
			await this.yieldOsIo()
			await this.advance(1_500)
			await this.yieldOsIo()
		}
	}

	private yieldOsIo(): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, 12))
	}

	async reboot(options?: { runBootRehydration?: boolean }): Promise<void> {
		this.hadReboot = true
		await this.drivePromise(this._orchestrator.closeAll())
		this.streamCallbacks = {}
		this._orchestrator = this.buildOrchestrator()
		if (options?.runBootRehydration !== false) {
			await this.drivePromise(this._orchestrator.rehydrateOnBoot())
			await this.runToIdle(200)
		}
	}

	/**
	 * Abruptly simulates a daemon crash without calling closeAll() or modifying meeting DB status:
	 * abandons open WAV FDs WITHOUT flushing RIFF/data headers (preserving real 0xffffffff crash headers),
	 * disposes in-memory buses, closes SQLite, opens a brand-new WorkspaceVault on disk,
	 * and boots a fresh MeetingOrchestrator to verify real crash-state recovery.
	 */
	async crashAndReopenVault(options?: { runBootRehydration?: boolean }): Promise<void> {
		this.hadReboot = true
		this._orchestrator.audioIngest.disposeSimulatingCrash()
		this._orchestrator.streamStt.dispose()
		this._orchestrator.diarizer.dispose()
		this._orchestrator.liveStage.dispose()
		this._orchestrator.trackAdmission.dispose()
		this._orchestrator.liveTranslate.dispose()
		this._orchestrator.calibrationWorker.dispose()
		this._orchestrator.stopGapRecovery.dispose()
		this._orchestrator.translationWorker.dispose()
		this._orchestrator.paralinguisticsWorker.dispose()
		this._orchestrator.workspaceAgent.dispose()
		this._orchestrator.pipelineSupervisor.dispose()
		this._orchestrator.telemetryGateway.dispose()
		this.streamCallbacks = {}
		this._vault.close()
		this._vault = new WorkspaceVault(this.dir)
		this._orchestrator = this.buildOrchestrator()
		if (options?.runBootRehydration !== false) {
			await this.drivePromise(this._orchestrator.rehydrateOnBoot())
			await this.runToIdle(200)
		}
	}

	assertSessionInvariants(meetingId: string, opts: AssertInvariantsOptions): void {
		const detail = this.vault.getMeeting(meetingId)
		assert.ok(detail, `Invariant violation: meeting ${meetingId} not found`)
		const journal = this.vault.getCaptureJournalState(meetingId)
		const trackSet = new Set<AudioTrack>(
			detail.mode === 'dual' ? ['mic', 'remote'] : [detail.mode === 'mic' ? 'mic' : 'remote'],
		)
		for (const tr of ['mic', 'remote'] as const) {
			if (
				journal.allSpansByTrack[tr].length > 0 ||
				existsSync(this.vault.audioPath(detail.dirName, tr))
			) {
				trackSet.add(tr)
			}
		}
		const activeTracks: AudioTrack[] = [...trackSet]

		// Invariant 1: Sample interval conservation
		for (const track of activeTracks) {
			const spans = [...journal.allSpansByTrack[track]].sort((a, b) => a[0] - b[0] || a[1] - b[1])
			let cursor = 0
			for (const [lo, hi] of spans) {
				assert.ok(
					lo >= cursor,
					`Invariant 1: overlapping journal spans on ${track} (${lo} < ${cursor})`,
				)
				assert.equal(
					lo,
					cursor,
					`Invariant 1: journal gap hole on ${track} between ${cursor} and ${lo}`,
				)
				cursor = hi
			}
			assert.equal(
				cursor,
				journal.settledThrough[track],
				`Invariant 1: settledThrough mismatch on ${track}`,
			)

			if (opts.checkpoint === 'recording' || opts.checkpoint === 'paused') {
				const writer = this._orchestrator.audioIngest.getWriter(meetingId, track)
				const eng = this._orchestrator.trackAdmission.getEngine(meetingId, track)
				const written = Math.max(writer?.samplesWritten ?? 0, eng?.writtenThrough ?? 0)
				const tail = written - journal.settledThrough[track]
				assert.ok(
					tail >= 0 && tail <= 48 * TIMELINE_SAMPLE_RATE,
					`Invariant 1 (${opts.checkpoint}): active tail on ${track} out of bounds: ${tail} samples`,
				)
			} else if (opts.checkpoint === 'post_drain') {
				const wavPath = this.vault.audioPath(detail.dirName, track)
				if (existsSync(wavPath)) {
					const frozenSamples = Math.max(0, Math.floor((statSync(wavPath).size - 44) / 2))
					assert.equal(
						journal.settledThrough[track],
						frozenSamples,
						`Invariant 1 (post_drain): journal must cover 100% of ${track} WAV (${journal.settledThrough[track]} !== ${frozenSamples})`,
					)
				}
			}
		}

		// Invariant 2: Three-way projection equivalence (SQL === composeTimeline === Sync v3 bundle) + enrichment CAS
		const timeline = this.vault.loadMeetingTimeline(meetingId)
		if (timeline.blocks.length > 0) {
			const composed = composeTimeline(timeline.blocks, timeline.clips)
			const exported = this.vault.exportMeetingBundle(meetingId)
			assert.ok(exported, 'Invariant 2: exportMeetingBundle returned null')
			const normalized = normalizeIncomingBundleToV3(exported)

			const pickSyncFields = (turns: readonly TranscriptTurn[]) =>
				turns.map((t) => ({
					id: t.id,
					track: t.track,
					speaker: t.speaker,
					text: t.text,
					startMs: t.startMs,
					endMs: t.endMs,
					overlap: Boolean(t.overlap),
					refined: Boolean(t.refined),
				}))

			assert.deepEqual(
				pickSyncFields(detail.turns),
				pickSyncFields(normalized.turns),
				'Invariant 2: SQL transcript_turns diverged from Sync v3 normalized bundle',
			)
			assert.deepEqual(
				pickSyncFields(detail.turns),
				pickSyncFields(composed),
				'Invariant 2: SQL transcript_turns diverged from composeTimeline(blocks, clips)',
			)
		}
		for (const turn of detail.turns) {
			if (turn.translation !== undefined) {
				assert.ok(
					turn.translation.trim().length > 0 && turn.text.trim().length > 0,
					`Invariant 2: invalid translation enrichment CAS on ${turn.id}`,
				)
				if (turn.translation.startsWith('译:')) {
					assert.equal(
						turn.translation,
						`译:${turn.text}`,
						`Invariant 2: full-text translation CAS mismatch on ${turn.id}`,
					)
				}
			}
			if (turn.paralinguistics !== undefined) {
				assert.ok(
					turn.endMs - turn.startMs >= 2500,
					`Invariant 2: paralinguistics enrichment attached to ineligible short turn ${turn.id} (${turn.endMs - turn.startMs}ms)`,
				)
				if (turn.paralinguistics.model?.startsWith('harness-d2-tone:')) {
					assert.equal(
						turn.paralinguistics.model,
						`harness-d2-tone:${turn.startMs}-${turn.endMs}`,
						`Invariant 2: stale paralinguistics interval CAS mismatch on ${turn.id}`,
					)
				}
			}
		}

		// Invariant 3: Global strict chronological ordering across ALL tracks & user fence immutability
		for (let i = 1; i < detail.turns.length; i++) {
			const prev: TranscriptTurn = detail.turns[i - 1]!
			const cur: TranscriptTurn = detail.turns[i]!
			assert.ok(
				cur.startMs >= prev.startMs,
				`Invariant 3: global chronological order violated (${prev.track}@${prev.startMs}ms -> ${cur.track}@${cur.startMs}ms at ${cur.id})`,
			)
		}
		if (opts.fencedExpectations) {
			for (const exp of opts.fencedExpectations) {
				const found: TranscriptTurn | undefined = detail.turns.find((t) => t.id === exp.turnId)
				assert.ok(found, `Invariant 3: fenced turn ${exp.turnId} disappeared`)
				assert.equal(found.text, exp.text, `Invariant 3: fenced turn ${exp.turnId} text mutated`)
				assert.equal(
					found.speaker,
					exp.speaker,
					`Invariant 3: fenced turn ${exp.turnId} speaker mutated`,
				)
				if (exp.startMs !== undefined) {
					assert.equal(
						found.startMs,
						exp.startMs,
						`Invariant 3: fenced turn ${exp.turnId} startMs mutated`,
					)
				}
				if (exp.endMs !== undefined) {
					assert.equal(
						found.endMs,
						exp.endMs,
						`Invariant 3: fenced turn ${exp.turnId} endMs mutated`,
					)
				}
			}
		}

		// Invariant 4: Per-send cloud audio egress authorization & exact span ledger proof
		for (const send of this.egress.sends) {
			assert.equal(
				send.policyAtSend,
				'cloud_allowed',
				`Invariant 4: unauthorized cloud ${send.kind} send (${send.bytes} bytes) under policy=${send.policyAtSend}`,
			)
			assert.equal(
				send.afterLocalOnlyTightening,
				false,
				`Invariant 4: cloud ${send.kind} send (${send.bytes} bytes) leaked after mid-meeting local_only tightening`,
			)
			assert.equal(
				send.journalAuthorizedAtSend,
				true,
				`Invariant 4: cloud ${send.kind} send (${send.track ?? 'unknown'} [${send.loSample ?? '?'}..${send.hiSample ?? '?'})) lacked positive journal authorization at send time`,
			)
			if (
				send.kind === 'batch' ||
				send.kind === 'decision2_main' ||
				send.kind === 'decision2_prev_tail' ||
				send.kind === 'paralinguistics'
			) {
				assert.ok(
					send.track && send.loSample !== undefined && send.hiSample !== undefined,
					`Invariant 4: cloud ${send.kind} send missing exact (track, loSample, hiSample) ledger metadata`,
				)
				assert.ok(
					send.settledThroughAtSend !== undefined && send.hiSample <= send.settledThroughAtSend,
					`Invariant 4: cloud ${send.kind} send hiSample=${send.hiSample} exceeded settledThrough=${send.settledThroughAtSend}`,
				)
			}
			if (
				send.kind === 'batch' ||
				send.kind === 'decision2_main' ||
				send.kind === 'decision2_prev_tail'
			) {
				assert.equal(
					send.payloadMatchesDiskSlice,
					true,
					`Invariant 4: cloud ${send.kind} outbound WAV bytes did not match authorized disk slice [${send.loSample}..${send.hiSample})`,
				)
			}
		}
		if (
			!opts.tightenedToLocalOnlyMidMeeting &&
			(journal.hasLocalOnlyPolicy || this.currentPolicy === 'local_only')
		) {
			assert.equal(
				this.egress.totalCloudBytes(),
				0,
				`Invariant 4: local_only meeting leaked ${this.egress.totalCloudBytes()} cloud audio bytes`,
			)
		}

		// Invariant 5: Legal terminal convergence (post_drain)
		if (opts.checkpoint === 'post_drain') {
			const revisingAnns = detail.annotations.filter((a) => a.status === 'revising')
			assert.equal(revisingAnns.length, 0, 'Invariant 5: revising annotations must be 0')
			for (const turn of detail.turns) {
				const phase = this._orchestrator.turnTracker.getTurnPhase(meetingId, turn.id)
				assert.notEqual(
					phase,
					'calibrating',
					`Invariant 5: turn ${turn.id} stuck in calibrating after drain`,
				)
				assert.notEqual(
					phase,
					'translating',
					`Invariant 5: turn ${turn.id} stuck in translating after drain`,
				)
			}
			const healthy = opts.expectHealthyProviders ?? true
			const lastNotesReady =
				this._orchestrator.telemetryGateway.getMeetingDiagnostics(meetingId)?.lastNotesReady
			if (healthy) {
				assert.equal(journal.hasUnresolved, false, 'Invariant 5: unresolved gaps must be 0')
				const activePending = journal.pendingCalibration.filter(
					(p) => p.calibrationStatus === 'pending' || p.calibrationStatus === 'retrying',
				)
				assert.equal(
					activePending.length,
					0,
					'Invariant 5: pending/retrying calibrations must be 0',
				)
				for (const turn of detail.turns) {
					const phase = this._orchestrator.turnTracker.getTurnPhase(meetingId, turn.id)
					if (!this.hadReboot) {
						assert.notEqual(
							phase,
							null,
							`Invariant 5: TurnLifecycleTracker missing turn ${turn.id} after healthy drain`,
						)
					}
					if (phase !== null) {
						assert.ok(
							phase === 'ready' || phase === 'fenced',
							`Invariant 5: healthy turn ${turn.id} did not converge to ready/fenced (got ${phase})`,
						)
					}
				}
				assert.equal(
					Boolean(detail.rosoProgress?.notesStale),
					false,
					'Invariant 5: healthy meeting must converge with notesStale=false',
				)
				assert.ok(
					lastNotesReady !== undefined,
					'Invariant 5: healthy post_drain must publish notes.ready event',
				)
				assert.equal(lastNotesReady.notesReady, true, 'Invariant 5: notes.ready must be true')
				assert.equal(
					lastNotesReady.pendingRecovery,
					false,
					'Invariant 5: pendingRecovery must be false on healthy convergence',
				)
			} else if (journal.hasUnresolved || journal.hasPendingCalibration) {
				assert.equal(
					Boolean(detail.rosoProgress?.notesStale),
					true,
					'Invariant 5: unresolved/failed gaps must keep notesStale=true (pending recovery)',
				)
				assert.ok(
					lastNotesReady !== undefined,
					'Invariant 5: incomplete post_drain must still publish notes.ready(pendingRecovery=true)',
				)
				assert.equal(
					lastNotesReady.notesReady,
					false,
					'Invariant 5: incomplete meeting must emit notesReady=false',
				)
				assert.equal(
					lastNotesReady.pendingRecovery,
					true,
					'Invariant 5: incomplete meeting must emit pendingRecovery=true',
				)
			}
		}
	}

	async dispose(): Promise<void> {
		await this._orchestrator.closeAll()
		this.vault.close()
		rmSync(this.dir, { recursive: true, force: true })
	}
}
