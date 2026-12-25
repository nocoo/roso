import { existsSync } from 'node:fs'
import type {
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	LiveWsEvent,
	TranscriptTurn,
	TurnEmotion,
	TurnParalinguistics,
	UsageEventInput,
} from '../../../shared/types.ts'
import { resolveParalinguisticClipWindow, shouldAnalyzeTurnAudio } from '../../audioIntel.ts'
import { AUTH_DEFAULT_MAX_SEGMENT_MS } from '../../compute/authoritativeWindowPlanner.ts'
import { TIMELINE_SAMPLE_RATE } from '../../timeline.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RunWithApiCallLifecycleFn } from '../gateway/telemetryWsGateway.ts'
import type { TimelineStore } from './timelineStore.ts'

const EMOTION_ZH_LABELS: Record<TurnEmotion, string> = {
	calm: '平静',
	angry: '急躁',
	happy: '愉悦',
	anxious: '紧张',
}

// Wait past max live calibration + segment stitch horizon before analyzing a stitch-eligible trailing turn.
const PARALINGUISTICS_STITCH_SETTLE_MS = AUTH_DEFAULT_MAX_SEGMENT_MS

export function buildParalinguisticSignature(
	track: AudioTrack,
	startMs: number,
	endMs: number,
): string {
	return `${track}:${Math.round(startMs / 500)}:${Math.round(endMs / 500)}`
}

export interface ParalinguisticJobSpec {
	readonly turnId: string
	readonly signature: string
	readonly wavPath: string
	readonly text: string
	readonly startMs: number
	readonly endMs: number
	readonly track: AudioTrack
	readonly speaker: string
	readonly destinationPolicy: AudioDestinationPolicy
	readonly generation: number
	readonly sessionEpoch: number
}

export interface ParalinguisticsLaneState {
	readonly meetingId: string
	readonly phase: 'idle' | 'running'
	readonly generation: number
	readonly activeCount: number
	readonly activeTurnIds: ReadonlySet<string>
	readonly queued: readonly ParalinguisticJobSpec[]
	readonly inFlightSignatures: ReadonlySet<string>
	readonly persistedSignatures: ReadonlySet<string>
}

export type ParalinguisticsLaneInput =
	| {
			type: 'enqueue'
			job: Omit<ParalinguisticJobSpec, 'generation' | 'signature'>
			maxQueueSize?: number
	  }
	| {
			type: 'dequeue_ready'
			concurrency: number
	  }
	| {
			type: 'job_finished'
			job: ParalinguisticJobSpec
			persisted: boolean
			maxPersistedSignatures?: number
	  }
	| {
			type: 'abort_all'
	  }

export function createInitialParalinguisticsLaneState(meetingId: string): ParalinguisticsLaneState {
	return {
		meetingId,
		phase: 'idle',
		generation: 0,
		activeCount: 0,
		activeTurnIds: new Set(),
		queued: [],
		inFlightSignatures: new Set(),
		persistedSignatures: new Set(),
	}
}

export function stepParalinguisticsLaneState(
	state: ParalinguisticsLaneState,
	input: ParalinguisticsLaneInput,
): { state: ParalinguisticsLaneState; dequeued: ParalinguisticJobSpec[] } {
	switch (input.type) {
		case 'abort_all': {
			return {
				state: {
					...state,
					phase: 'idle',
					generation: state.generation + 1,
					activeCount: 0,
					activeTurnIds: new Set(),
					queued: [],
					inFlightSignatures: new Set(),
					persistedSignatures: new Set(),
				},
				dequeued: [],
			}
		}

		case 'enqueue': {
			const signature = buildParalinguisticSignature(
				input.job.track,
				input.job.startMs,
				input.job.endMs,
			)
			if (state.persistedSignatures.has(signature) || state.inFlightSignatures.has(signature)) {
				return { state, dequeued: [] }
			}
			const fullJob: ParalinguisticJobSpec = {
				...input.job,
				signature,
				generation: state.generation,
			}
			const nextQueued = [...state.queued]
			const existingIdx = nextQueued.findIndex((q) => q.turnId === fullJob.turnId)
			if (existingIdx >= 0) {
				nextQueued[existingIdx] = fullJob
			} else {
				const cap = input.maxQueueSize ?? 64
				if (nextQueued.length >= cap) {
					nextQueued.shift()
				}
				nextQueued.push(fullJob)
			}
			return {
				state: {
					...state,
					queued: nextQueued,
					phase: state.activeCount > 0 || nextQueued.length > 0 ? 'running' : 'idle',
				},
				dequeued: [],
			}
		}

		case 'dequeue_ready': {
			if (state.activeCount >= input.concurrency || state.queued.length === 0) {
				return { state, dequeued: [] }
			}
			const nextQueued = [...state.queued]
			const nextActiveTurnIds = new Set(state.activeTurnIds)
			const nextInFlight = new Set(state.inFlightSignatures)
			const dequeued: ParalinguisticJobSpec[] = []
			let active = state.activeCount

			for (let i = 0; i < nextQueued.length && active < input.concurrency; i++) {
				const cand = nextQueued[i]!
				if (state.persistedSignatures.has(cand.signature)) {
					nextQueued.splice(i, 1)
					i -= 1
					continue
				}
				if (nextActiveTurnIds.has(cand.turnId) || nextInFlight.has(cand.signature)) {
					continue
				}
				nextQueued.splice(i, 1)
				i -= 1
				active += 1
				nextActiveTurnIds.add(cand.turnId)
				nextInFlight.add(cand.signature)
				dequeued.push(cand)
			}

			return {
				state: {
					...state,
					activeCount: active,
					activeTurnIds: nextActiveTurnIds,
					inFlightSignatures: nextInFlight,
					queued: nextQueued,
					phase: active > 0 || nextQueued.length > 0 ? 'running' : 'idle',
				},
				dequeued,
			}
		}

		case 'job_finished': {
			if (input.job.generation !== state.generation) {
				return { state, dequeued: [] }
			}
			const nextActive = Math.max(0, state.activeCount - 1)
			const nextActiveTurnIds = new Set(state.activeTurnIds)
			nextActiveTurnIds.delete(input.job.turnId)
			const nextInFlight = new Set(state.inFlightSignatures)
			nextInFlight.delete(input.job.signature)
			const nextPersisted = new Set(state.persistedSignatures)
			if (input.persisted) {
				nextPersisted.add(input.job.signature)
				const maxPersisted = input.maxPersistedSignatures ?? 512
				if (nextPersisted.size > maxPersisted) {
					const oldest = nextPersisted.values().next().value
					if (oldest !== undefined) nextPersisted.delete(oldest)
				}
			}
			return {
				state: {
					...state,
					activeCount: nextActive,
					activeTurnIds: nextActiveTurnIds,
					inFlightSignatures: nextInFlight,
					persistedSignatures: nextPersisted,
					phase: nextActive > 0 || state.queued.length > 0 ? 'running' : 'idle',
				},
				dequeued: [],
			}
		}
	}
}

export type AnalyzeTurnParalinguisticsFn = (input: {
	meetingId: string
	destinationPolicy: AudioDestinationPolicy
	wavPath: string
	startMs: number
	endMs: number
	track: AudioTrack
	speaker: string
	text: string
	signal?: AbortSignal
	onUsage?: (info: { provider: string; inputTokens?: number; inputBytes?: number }) => void
}) => Promise<TurnParalinguistics | null>

export interface ParalinguisticsWorkerControllerOptions {
	readonly clock: ClockPort
	readonly pipelineBus: PipelineBus
	readonly timelineStore: TimelineStore
	readonly concurrency?: number
	readonly analyzeTurnParalinguistics?: AnalyzeTurnParalinguisticsFn
	readonly isParalinguisticsEnabled?: (info: {
		meetingId: string
		destinationPolicy: AudioDestinationPolicy
	}) => boolean
	readonly resolveEffectiveDestinationPolicy: (meetingId: string) => AudioDestinationPolicy
	readonly hasJournalGateForMeeting: (meetingId: string) => boolean
	readonly isRecordingActive: (meetingId: string) => boolean
	readonly runWithApiCallLifecycle?: RunWithApiCallLifecycleFn
	readonly onEmitWs: (event: LiveWsEvent) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
	readonly onRecordUsage: (input: UsageEventInput) => void
}

export class ParalinguisticsWorkerController {
	private readonly opts: ParalinguisticsWorkerControllerOptions
	private readonly concurrency: number
	private readonly lanes = new Map<string, ParalinguisticsLaneState>()
	private readonly activeControllers = new Map<string, Set<AbortController>>()
	private readonly deferredByMeeting = new Map<
		string,
		Partial<
			Record<
				AudioTrack,
				{
					turn: TranscriptTurn
					destinationPolicy: AudioDestinationPolicy
					sessionEpoch: number
					timer: ClockTimerHandle | null
				}
			>
		>
	>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: ParalinguisticsWorkerControllerOptions) {
		this.opts = options
		this.concurrency = Math.max(1, options.concurrency ?? 2)

		const mailboxOpts = {
			kind: 'best_effort' as const,
			capacity: 64,
		}

		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'session.phase_changed',
				'ParalinguisticsWorkerFSM',
				(ev) => {
					if (ev.payload.phase === 'discarded') {
						this.abortMeeting(ev.meetingId)
						return
					}
					if (
						ev.payload.phase === 'paused' ||
						ev.payload.phase === 'finalizing' ||
						ev.payload.phase === 'completed'
					) {
						this.flushAllDeferred(ev.meetingId)
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'window.settled',
				'ParalinguisticsWorkerFSM',
				(ev) => {
					const isPendingDraft =
						ev.payload.owner === 'realtime_take0' && ev.payload.calibrationStatus === 'pending'
					if (isPendingDraft || ev.payload.committedTurns.length === 0) return
					for (const turn of ev.payload.committedTurns) {
						if (!turn.paralinguistics) {
							this.maybeEnqueueTurn(
								ev.meetingId,
								turn,
								ev.payload.destinationPolicy,
								ev.sessionEpoch,
							)
						}
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibrated',
				'ParalinguisticsWorkerFSM',
				(ev) => {
					const track = ev.payload.track
					const updatedTurns = ev.payload.updatedTurns
					if (updatedTurns.length === 0) return

					const deferredMap = this.deferredByMeeting.get(ev.meetingId)
					const prevDeferred = deferredMap?.[track]
					if (prevDeferred && updatedTurns[0]!.id !== prevDeferred.turn.id) {
						this.flushDeferredTrack(ev.meetingId, track)
					}

					for (let i = 0; i < updatedTurns.length - 1; i++) {
						const turn = updatedTurns[i]!
						if (!turn.paralinguistics) {
							this.maybeEnqueueTurn(
								ev.meetingId,
								turn,
								ev.payload.destinationPolicy,
								ev.sessionEpoch,
							)
						}
					}

					const last = updatedTurns[updatedTurns.length - 1]!
					if (last.paralinguistics) {
						this.clearDeferredTrack(ev.meetingId, track)
						return
					}
					const canStillStitchLive =
						this.opts.isRecordingActive(ev.meetingId) &&
						last.endMs - last.startMs < AUTH_DEFAULT_MAX_SEGMENT_MS
					if (canStillStitchLive) {
						this.clearDeferredTrack(ev.meetingId, track)
						let map = this.deferredByMeeting.get(ev.meetingId)
						if (!map) {
							map = {}
							this.deferredByMeeting.set(ev.meetingId, map)
						}
						const timer = this.opts.clock.setTimeout(() => {
							this.flushDeferredTrack(ev.meetingId, track)
						}, PARALINGUISTICS_STITCH_SETTLE_MS)
						map[track] = {
							turn: last,
							destinationPolicy: ev.payload.destinationPolicy,
							sessionEpoch: ev.sessionEpoch,
							timer,
						}
					} else {
						this.clearDeferredTrack(ev.meetingId, track)
						this.maybeEnqueueTurn(ev.meetingId, last, ev.payload.destinationPolicy, ev.sessionEpoch)
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.backfilled',
				'ParalinguisticsWorkerFSM',
				(ev) => {
					const prevDeferred = this.deferredByMeeting.get(ev.meetingId)?.[ev.payload.track]
					if (prevDeferred) {
						this.flushDeferredTrack(ev.meetingId, ev.payload.track)
					}
					for (const turn of ev.payload.committedTurns) {
						if (!turn.paralinguistics) {
							this.maybeEnqueueTurn(
								ev.meetingId,
								turn,
								ev.payload.destinationPolicy,
								ev.sessionEpoch,
							)
						}
					}
				},
				mailboxOpts,
			),
		)
	}

	private clearDeferredTrack(meetingId: string, track: AudioTrack): void {
		const map = this.deferredByMeeting.get(meetingId)
		const entry = map?.[track]
		if (!entry) return
		this.opts.clock.clearTimeout(entry.timer)
		delete map[track]
		if (!map.mic && !map.remote) {
			this.deferredByMeeting.delete(meetingId)
		}
	}

	private flushDeferredTrack(meetingId: string, track: AudioTrack): void {
		const map = this.deferredByMeeting.get(meetingId)
		const entry = map?.[track]
		if (!entry) return
		this.opts.clock.clearTimeout(entry.timer)
		delete map[track]
		if (!map.mic && !map.remote) {
			this.deferredByMeeting.delete(meetingId)
		}
		if (!entry.turn.paralinguistics) {
			this.maybeEnqueueTurn(meetingId, entry.turn, entry.destinationPolicy, entry.sessionEpoch)
		}
	}

	private flushAllDeferred(meetingId: string): void {
		this.flushDeferredTrack(meetingId, 'mic')
		this.flushDeferredTrack(meetingId, 'remote')
	}

	private checkEnabled(
		meetingId: string,
		destinationPolicy?: AudioDestinationPolicy,
	): { enabled: boolean; destinationPolicy: AudioDestinationPolicy } {
		const policy = destinationPolicy ?? this.opts.resolveEffectiveDestinationPolicy(meetingId)
		if (!this.opts.analyzeTurnParalinguistics) {
			return { enabled: false, destinationPolicy: policy }
		}
		if (!this.opts.isParalinguisticsEnabled) {
			return { enabled: true, destinationPolicy: policy }
		}
		return {
			enabled: this.opts.isParalinguisticsEnabled({ meetingId, destinationPolicy: policy }),
			destinationPolicy: policy,
		}
	}

	maybeEnqueueTurn(
		meetingId: string,
		turn: TranscriptTurn,
		destinationPolicy?: AudioDestinationPolicy,
		sessionEpoch = 0,
		dirNameHint?: string,
	): void {
		const check = this.checkEnabled(meetingId, destinationPolicy)
		if (!check.enabled) return
		if (
			!shouldAnalyzeTurnAudio({
				startMs: turn.startMs,
				endMs: turn.endMs,
				text: turn.text,
				overlap: turn.overlap,
			})
		) {
			return
		}
		const dirName = dirNameHint ?? this.opts.timelineStore.getMeetingSummary(meetingId)?.dirName
		if (!dirName) return
		const wavPath = this.opts.timelineStore.vault.audioPath(dirName, turn.track)
		if (!existsSync(wavPath)) return

		const cur = this.lanes.get(meetingId) ?? createInitialParalinguisticsLaneState(meetingId)
		const { state } = stepParalinguisticsLaneState(cur, {
			type: 'enqueue',
			job: {
				turnId: turn.id,
				wavPath,
				text: turn.text,
				startMs: turn.startMs,
				endMs: turn.endMs,
				track: turn.track,
				speaker: turn.speaker,
				destinationPolicy: check.destinationPolicy,
				sessionEpoch,
			},
		})
		this.lanes.set(meetingId, state)
		this.pumpLane(meetingId)
	}

	sweepPostMeeting(meetingId: string, sessionEpoch = 0): void {
		if (!this.opts.analyzeTurnParalinguistics) return
		const check = this.checkEnabled(meetingId)
		if (!check.enabled) return
		const detail = this.opts.timelineStore.getMeeting(meetingId)
		if (!detail) return
		const eligible = detail.turns
			.filter(
				(turn) =>
					!turn.paralinguistics &&
					shouldAnalyzeTurnAudio({
						startMs: turn.startMs,
						endMs: turn.endMs,
						text: turn.text,
						overlap: turn.overlap,
					}),
			)
			.slice(0, 40)
		for (const turn of eligible) {
			this.maybeEnqueueTurn(meetingId, turn, check.destinationPolicy, sessionEpoch, detail.dirName)
		}
	}

	abortMeeting(meetingId: string): void {
		this.clearDeferredTrack(meetingId, 'mic')
		this.clearDeferredTrack(meetingId, 'remote')
		const cur = this.lanes.get(meetingId)
		if (cur) {
			const { state } = stepParalinguisticsLaneState(cur, { type: 'abort_all' })
			this.lanes.set(meetingId, state)
		}
		const set = this.activeControllers.get(meetingId)
		if (set) {
			for (const ac of [...set]) {
				ac.abort()
			}
			set.clear()
			this.activeControllers.delete(meetingId)
		}
		this.lanes.delete(meetingId)
	}

	private pumpLane(meetingId: string): void {
		const cur = this.lanes.get(meetingId)
		if (!cur) return
		const { state, dequeued } = stepParalinguisticsLaneState(cur, {
			type: 'dequeue_ready',
			concurrency: this.concurrency,
		})
		this.lanes.set(meetingId, state)
		for (const job of dequeued) {
			void this.executeJob(meetingId, job)
		}
	}

	private async executeJob(meetingId: string, job: ParalinguisticJobSpec): Promise<void> {
		const analyzer = this.opts.analyzeTurnParalinguistics
		let persisted = false
		let ac: AbortController | null = null

		try {
			if (!analyzer || !existsSync(job.wavPath)) return
			const effectivePolicy = this.opts.resolveEffectiveDestinationPolicy(meetingId)
			if (
				job.destinationPolicy === 'local_only' ||
				effectivePolicy === 'local_only' ||
				this.opts.timelineStore.vault.hasMeetingLocalOnlyPolicy(meetingId)
			) {
				return
			}
			if (
				this.opts.isParalinguisticsEnabled &&
				!this.opts.isParalinguisticsEnabled({ meetingId, destinationPolicy: effectivePolicy })
			) {
				return
			}
			const { loSample, hiSample } = resolveParalinguisticClipWindow(
				job.startMs,
				job.endMs,
				12,
				TIMELINE_SAMPLE_RATE,
			)
			if (
				this.opts.hasJournalGateForMeeting(meetingId) &&
				!this.opts.timelineStore.isCloudAudioAllowed(meetingId, {
					track: job.track,
					loSample,
					hiSample,
					requirePositiveJournal: true,
				})
			) {
				return
			}

			const defaultModel = 'gemini-decision-2'
			const useLifecycleGateway = Boolean(this.opts.runWithApiCallLifecycle)
			const telemetryId = useLifecycleGateway
				? null
				: this.opts.onEmitTelemetry({
						kind: 'audio_jev',
						status: 'running',
						label: 'Decision 2 语调分析…',
						detail: job.speaker,
						model: defaultModel,
						meetingId,
					})
			const t0 = this.opts.clock.perfNow()
			const clipMs = Math.min(12_000, Math.max(0, job.endMs - job.startMs))
			const clipBytes = 44 + Math.round((clipMs / 1000) * 16000) * 2
			ac = new AbortController()
			let ctrlSet = this.activeControllers.get(meetingId)
			if (!ctrlSet) {
				ctrlSet = new Set()
				this.activeControllers.set(meetingId, ctrlSet)
			}
			ctrlSet.add(ac)

			const signal = ac.signal
			const formatParaOutcome = (
				paraRes: TurnParalinguistics | null,
			): { status: 'ok' | 'fallback'; label: string; detail: string; model: string } => {
				const latestLane = this.lanes.get(meetingId)
				if (signal.aborted || !latestLane || latestLane.generation !== job.generation) {
					return {
						status: 'ok',
						label: 'Decision 2 已取消',
						detail: job.speaker,
						model: defaultModel,
					}
				}
				if (!paraRes) {
					return {
						status: 'ok',
						label: 'Decision 2 已跳过',
						detail: job.speaker,
						model: defaultModel,
					}
				}
				const modelUsed = paraRes.model || defaultModel
				const emoZh = EMOTION_ZH_LABELS[paraRes.emotion] ?? paraRes.emotionLabel
				const confPct = Math.round(paraRes.emotionConfidence * 100)
				const conflictPct = Math.round(paraRes.conflictScore * 100)
				const isConflict = paraRes.conflictScore >= 0.48
				const cueParts: string[] = []
				if (isConflict) cueParts.push(`冲突 ${conflictPct}%`)
				if ((paraRes.hesitationScore ?? 0) >= 0.6) {
					cueParts.push(`犹豫 ${Math.round((paraRes.hesitationScore ?? 0) * 100)}%`)
				}
				if ((paraRes.urgencyScore ?? 0) >= 0.48) {
					cueParts.push(`紧迫 ${Math.round((paraRes.urgencyScore ?? 0) * 100)}%`)
				}
				const cueSuffix = cueParts.length > 0 ? ` · ${cueParts.join(' · ')}` : ''
				return {
					status: isConflict ? 'fallback' : 'ok',
					label: isConflict ? '语气冲突预警' : '声学副语言已标注',
					detail: `${job.speaker} · ${emoZh} ${confPct}%${cueSuffix}`,
					model: modelUsed,
				}
			}

			let usageMeta: { provider: string; inputTokens?: number; inputBytes?: number } | null = null
			try {
				const invokeAnalyzer = () =>
					analyzer({
						meetingId,
						destinationPolicy: effectivePolicy,
						wavPath: job.wavPath,
						startMs: job.startMs,
						endMs: job.endMs,
						track: job.track,
						speaker: job.speaker,
						text: job.text,
						signal,
						onUsage: (info) => {
							usageMeta = info
						},
					})
				const para = this.opts.runWithApiCallLifecycle
					? await this.opts.runWithApiCallLifecycle(
							{
								meetingId,
								sessionEpoch: job.sessionEpoch,
								lane: 'decision',
								kind: 'audio_jev',
								model: defaultModel,
								label: 'Decision 2 语调分析…',
								detail: job.speaker,
								signal,
								formatResult: (paraRes) => formatParaOutcome(paraRes),
								formatError: (err) => {
									const latestLane = this.lanes.get(meetingId)
									if (signal.aborted || !latestLane || latestLane.generation !== job.generation) {
										return {
											status: 'ok',
											label: 'Decision 2 已取消',
											detail: job.speaker,
										}
									}
									return {
										status: 'error',
										label: 'Decision 2 分析失败',
										detail: err instanceof Error ? err.message.slice(0, 120) : undefined,
									}
								},
							},
							invokeAnalyzer,
						)
					: await invokeAnalyzer()
				const latestLane = this.lanes.get(meetingId)
				if (ac.signal.aborted || !latestLane || latestLane.generation !== job.generation) {
					if (telemetryId) {
						this.opts.onEmitTelemetry({
							id: telemetryId,
							kind: 'audio_jev',
							status: 'ok',
							label: 'Decision 2 已取消',
							detail: job.speaker,
							latencyMs: Math.round(this.opts.clock.perfNow() - t0),
							model: defaultModel,
							meetingId,
						})
					}
					return
				}
				if (!para) {
					if (telemetryId) {
						this.opts.onEmitTelemetry({
							id: telemetryId,
							kind: 'audio_jev',
							status: 'ok',
							label: 'Decision 2 已跳过',
							detail: job.speaker,
							latencyMs: Math.round(this.opts.clock.perfNow() - t0),
							model: defaultModel,
							meetingId,
						})
					}
					return
				}
				const latencyMs = para.latencyMs ?? Math.round(this.opts.clock.perfNow() - t0)
				const modelUsed = para.model || defaultModel
				if (telemetryId) {
					const formatted = formatParaOutcome(para)
					this.opts.onEmitTelemetry({
						id: telemetryId,
						kind: 'audio_jev',
						status: formatted.status,
						label: formatted.label,
						detail: formatted.detail,
						latencyMs,
						model: formatted.model,
						meetingId,
					})
				}
				const resolvedMeta = usageMeta as {
					provider: string
					inputTokens?: number
					inputBytes?: number
				} | null
				this.opts.onRecordUsage({
					meetingId,
					category: 'audio_jev',
					operation: `analyze_${job.track}`,
					provider: resolvedMeta?.provider ?? 'gemini',
					model: modelUsed,
					status: 'ok',
					requestCount: 1,
					...(typeof resolvedMeta?.inputTokens === 'number' && resolvedMeta.inputTokens > 0
						? { inputTokens: resolvedMeta.inputTokens }
						: {}),
					audioMs: clipMs,
					inputBytes: resolvedMeta?.inputBytes ?? clipBytes,
					latencyMs,
				})

				const afterAnalyzeLane = this.lanes.get(meetingId)
				if (!afterAnalyzeLane || afterAnalyzeLane.generation !== job.generation) return
				const updated = this.opts.timelineStore.saveTurnParalinguistics({
					meetingId,
					sessionEpoch: job.sessionEpoch,
					turnId: job.turnId,
					track: job.track,
					expectedText: job.text,
					expectedStartMs: job.startMs,
					expectedEndMs: job.endMs,
					paralinguistics: para,
				})
				if (updated) {
					persisted = true
					const recordingNow = this.opts.isRecordingActive(meetingId)
					this.opts.onEmitWs({
						type: 'transcript_committed',
						meetingId,
						turn:
							recordingNow && updated.refined
								? { ...updated, calibrationStatus: 'calibrated' }
								: updated,
					})
				}
			} catch (err) {
				const latencyMs = Math.round(this.opts.clock.perfNow() - t0)
				const latestLane = this.lanes.get(meetingId)
				if (ac.signal.aborted || !latestLane || latestLane.generation !== job.generation) {
					if (telemetryId) {
						this.opts.onEmitTelemetry({
							id: telemetryId,
							kind: 'audio_jev',
							status: 'ok',
							label: 'Decision 2 已取消',
							detail: job.speaker,
							latencyMs,
							model: defaultModel,
							meetingId,
						})
					}
					return
				}
				if (telemetryId) {
					this.opts.onEmitTelemetry({
						id: telemetryId,
						kind: 'audio_jev',
						status: 'error',
						label: 'Decision 2 分析失败',
						detail: err instanceof Error ? err.message.slice(0, 120) : undefined,
						latencyMs,
						model: defaultModel,
						meetingId,
					})
				}
				this.opts.onRecordUsage({
					meetingId,
					category: 'audio_jev',
					operation: `analyze_${job.track}`,
					provider: 'gemini',
					model: defaultModel,
					status: 'error',
					requestCount: 1,
					audioMs: clipMs,
					inputBytes: clipBytes,
					latencyMs,
				})
			}
		} finally {
			if (ac) {
				const set = this.activeControllers.get(meetingId)
				set?.delete(ac)
				if (set && set.size === 0) this.activeControllers.delete(meetingId)
			}
			const cur = this.lanes.get(meetingId)
			if (cur) {
				const { state } = stepParalinguisticsLaneState(cur, {
					type: 'job_finished',
					job,
					persisted,
				})
				this.lanes.set(meetingId, state)
				this.pumpLane(meetingId)
			}
		}
	}

	getState(meetingId: string): ParalinguisticsLaneState | undefined {
		return this.lanes.get(meetingId)
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const meetingId of [...this.deferredByMeeting.keys()]) {
			this.clearDeferredTrack(meetingId, 'mic')
			this.clearDeferredTrack(meetingId, 'remote')
		}
		for (const meetingId of [...this.activeControllers.keys()]) {
			this.abortMeeting(meetingId)
		}
		this.deferredByMeeting.clear()
		this.lanes.clear()
	}
}
