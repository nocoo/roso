import { shouldTranslateText } from '../../../shared/translationPolicy.ts'
import type {
	AiTelemetryEntry,
	AudioTrack,
	LiveWsEvent,
	ReasoningEffort,
	TranscriptTurn,
	TranslationSettings,
	UsageEventInput,
} from '../../../shared/types.ts'
import type { LlmProvider } from '../../providers.ts'
import type { LlmTokenUsage } from '../../usageStats.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RunWithApiCallLifecycleFn } from '../gateway/telemetryWsGateway.ts'
import type { TimelineStore } from './timelineStore.ts'
import type { TurnLifecycleTracker } from './turnLifecycleTracker.ts'

export interface TranslationJobSpec {
	readonly turnId: string
	readonly track: AudioTrack
	readonly sourceText: string
	readonly startMs: number
	readonly endMs: number
	readonly settings: TranslationSettings
	readonly generation: number
	readonly attempt: number
	readonly sessionEpoch: number
}

export interface TranslationLaneState {
	readonly meetingId: string
	readonly phase: 'idle' | 'running' | 'retrying'
	readonly generation: number
	readonly activeCount: number
	readonly activeKeys: ReadonlyMap<string, string>
	readonly pending: readonly TranslationJobSpec[]
	readonly retryingTurnIds: ReadonlySet<string>
}

export type TranslationLaneInput =
	| {
			type: 'enqueue_turns'
			turns: readonly TranscriptTurn[]
			settings: TranslationSettings
			sessionEpoch: number
			forceRetranslate?: boolean
	  }
	| {
			type: 'reset_generation'
	  }
	| {
			type: 'dequeue_ready'
			concurrency: number
	  }
	| {
			type: 'job_finished'
			job: TranslationJobSpec
			outcome: 'ok' | 'skipped' | 'retry' | 'exhausted'
	  }
	| {
			type: 'retry_timer_fired'
			job: TranslationJobSpec
	  }

function buildTranslationJobKey(
	generation: number,
	targetLang: string,
	sourceText: string,
): string {
	return `${generation}:${targetLang}:${sourceText}`
}

export function createInitialTranslationLaneState(meetingId: string): TranslationLaneState {
	return {
		meetingId,
		phase: 'idle',
		generation: 0,
		activeCount: 0,
		activeKeys: new Map(),
		pending: [],
		retryingTurnIds: new Set(),
	}
}

function deriveTranslationLanePhase(
	activeCount: number,
	pendingLen: number,
	retryingSize: number,
): 'idle' | 'running' | 'retrying' {
	if (activeCount > 0 || pendingLen > 0) return 'running'
	if (retryingSize > 0) return 'retrying'
	return 'idle'
}

export function stepTranslationLaneState(
	state: TranslationLaneState,
	input: TranslationLaneInput,
): {
	state: TranslationLaneState
	dequeued: TranslationJobSpec[]
	enqueuedTurnIds: string[]
} {
	switch (input.type) {
		case 'reset_generation': {
			return {
				state: {
					...state,
					phase: 'idle',
					generation: state.generation + 1,
					activeCount: 0,
					activeKeys: new Map(),
					pending: [],
					retryingTurnIds: new Set(),
				},
				dequeued: [],
				enqueuedTurnIds: [],
			}
		}

		case 'enqueue_turns': {
			if (!input.settings.enabled || input.turns.length === 0) {
				return { state, dequeued: [], enqueuedTurnIds: [] }
			}
			const nextPending = [...state.pending]
			const enqueuedTurnIds: string[] = []
			for (const turn of input.turns) {
				if (!input.forceRetranslate && turn.translation) continue
				if (!shouldTranslateText(turn.text, turn.track, input.settings)) continue
				const dedupKey = buildTranslationJobKey(
					state.generation,
					input.settings.targetLang,
					turn.text,
				)
				if (!input.forceRetranslate && state.activeKeys.get(turn.id) === dedupKey) {
					continue
				}
				const job: TranslationJobSpec = {
					turnId: turn.id,
					track: turn.track,
					sourceText: turn.text,
					startMs: turn.startMs,
					endMs: turn.endMs,
					settings: { ...input.settings },
					generation: state.generation,
					attempt: 0,
					sessionEpoch: input.sessionEpoch,
				}
				const existingIdx = nextPending.findIndex((p) => p.turnId === turn.id)
				if (existingIdx >= 0) {
					nextPending[existingIdx] = job
				} else {
					nextPending.push(job)
				}
				enqueuedTurnIds.push(turn.id)
			}
			if (enqueuedTurnIds.length === 0) {
				return { state, dequeued: [], enqueuedTurnIds: [] }
			}
			return {
				state: {
					...state,
					pending: nextPending,
					phase: deriveTranslationLanePhase(
						state.activeCount,
						nextPending.length,
						state.retryingTurnIds.size,
					),
				},
				dequeued: [],
				enqueuedTurnIds,
			}
		}

		case 'dequeue_ready': {
			if (state.activeCount >= input.concurrency || state.pending.length === 0) {
				return { state, dequeued: [], enqueuedTurnIds: [] }
			}
			const slots = Math.max(0, input.concurrency - state.activeCount)
			const dequeued = state.pending.slice(0, slots)
			const remaining = state.pending.slice(slots)
			const nextActive = state.activeCount + dequeued.length
			const nextActiveKeys = new Map(state.activeKeys)
			for (const job of dequeued) {
				nextActiveKeys.set(
					job.turnId,
					buildTranslationJobKey(job.generation, job.settings.targetLang, job.sourceText),
				)
			}
			return {
				state: {
					...state,
					activeCount: nextActive,
					activeKeys: nextActiveKeys,
					pending: remaining,
					phase: deriveTranslationLanePhase(
						nextActive,
						remaining.length,
						state.retryingTurnIds.size,
					),
				},
				dequeued,
				enqueuedTurnIds: [],
			}
		}

		case 'job_finished': {
			// Stale completions from an aborted/previous generation never affect current activeCount/slots.
			if (input.job.generation !== state.generation) {
				return { state, dequeued: [], enqueuedTurnIds: [] }
			}
			const nextActive = Math.max(0, state.activeCount - 1)
			const nextActiveKeys = new Map(state.activeKeys)
			const finishedKey = buildTranslationJobKey(
				input.job.generation,
				input.job.settings.targetLang,
				input.job.sourceText,
			)
			if (nextActiveKeys.get(input.job.turnId) === finishedKey) {
				nextActiveKeys.delete(input.job.turnId)
			}
			const nextRetrying = new Set(state.retryingTurnIds)
			if (input.outcome === 'retry') {
				nextRetrying.add(input.job.turnId)
			} else {
				nextRetrying.delete(input.job.turnId)
			}
			return {
				state: {
					...state,
					activeCount: nextActive,
					activeKeys: nextActiveKeys,
					retryingTurnIds: nextRetrying,
					phase: deriveTranslationLanePhase(nextActive, state.pending.length, nextRetrying.size),
				},
				dequeued: [],
				enqueuedTurnIds: [],
			}
		}

		case 'retry_timer_fired': {
			const nextRetrying = new Set(state.retryingTurnIds)
			nextRetrying.delete(input.job.turnId)
			if (input.job.generation !== state.generation) {
				return {
					state: {
						...state,
						retryingTurnIds: nextRetrying,
						phase: deriveTranslationLanePhase(
							state.activeCount,
							state.pending.length,
							nextRetrying.size,
						),
					},
					dequeued: [],
					enqueuedTurnIds: [],
				}
			}
			const nextPending = [...state.pending]
			const existingIdx = nextPending.findIndex((p) => p.turnId === input.job.turnId)
			if (existingIdx >= 0) {
				nextPending[existingIdx] = input.job
			} else {
				nextPending.push(input.job)
			}
			return {
				state: {
					...state,
					pending: nextPending,
					retryingTurnIds: nextRetrying,
					phase: deriveTranslationLanePhase(
						state.activeCount,
						nextPending.length,
						nextRetrying.size,
					),
				},
				dequeued: [],
				enqueuedTurnIds: [input.job.turnId],
			}
		}
	}
}

export interface TranslationWorkerControllerOptions {
	readonly clock: ClockPort
	readonly pipelineBus: PipelineBus
	readonly timelineStore: TimelineStore
	readonly turnTracker: TurnLifecycleTracker
	readonly hasPendingCalibration?: (meetingId: string, turnId: string) => boolean
	readonly concurrency?: number
	readonly maxRetries?: number
	readonly baseRetryDelayMs?: number
	readonly getTranslationLlm: () => LlmProvider
	readonly getTranslationEffort: () => ReasoningEffort
	readonly getHotwords: (meetingId: string) => string[]
	readonly isRecordingActive: (meetingId: string) => boolean
	readonly runWithApiCallLifecycle?: RunWithApiCallLifecycleFn
	readonly onEmitWs: (event: LiveWsEvent) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
	readonly onRecordUsage: (input: UsageEventInput) => void
}

export class TranslationWorkerController {
	private readonly opts: TranslationWorkerControllerOptions
	private readonly concurrency: number
	private readonly maxRetries: number
	private readonly baseRetryDelayMs: number
	private readonly lanes = new Map<string, TranslationLaneState>()
	private readonly retryTimers = new Map<string, Set<ClockTimerHandle>>()
	private readonly activeControllers = new Map<string, Set<AbortController>>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: TranslationWorkerControllerOptions) {
		this.opts = options
		// Enforce architecture max concurrency <= 2 (docs/07 §6.3 #11).
		this.concurrency = Math.max(1, Math.min(2, options.concurrency ?? 2))
		this.maxRetries = Math.max(0, options.maxRetries ?? 2)
		this.baseRetryDelayMs = Math.max(10, options.baseRetryDelayMs ?? 1200)

		const mailboxOpts = {
			kind: 'persistent' as const,
			capacity: 64,
			rehydrateLowWatermark: 32,
		}

		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'session.phase_changed',
				'TranslationWorkerFSM',
				(ev) => {
					if (ev.payload.phase === 'discarded') {
						this.abortMeeting(ev.meetingId)
						return
					}
					if (ev.payload.phase === 'recording') {
						this.rehydrateFromStore(ev.meetingId, ev.sessionEpoch)
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'translation.toggled',
				'TranslationWorkerFSM',
				(ev) => {
					const prev = ev.payload.prevSettings
					const next = ev.payload.settings
					const langChanged = Boolean(prev && prev.targetLang !== next.targetLang)
					const scopeChanged = Boolean(prev && prev.scope !== next.scope)
					if (!next.enabled || langChanged || scopeChanged) {
						this.resetLaneGeneration(ev.meetingId)
					}
					if (next.enabled) {
						this.rehydrateFromStore(ev.meetingId, ev.sessionEpoch, {
							forceRetranslate: langChanged,
							emitTranslatingState: this.opts.isRecordingActive(ev.meetingId),
						})
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'window.settled',
				'TranslationWorkerFSM',
				(ev) => {
					const isPendingDraft =
						ev.payload.owner === 'realtime_take0' && ev.payload.calibrationStatus === 'pending'
					if (isPendingDraft || ev.payload.committedTurns.length === 0) return
					const summary = this.opts.timelineStore.getMeetingSummary(ev.meetingId)
					if (!summary || !summary.translation.enabled) return
					this.enqueueTurns(
						ev.meetingId,
						ev.payload.committedTurns,
						summary.translation,
						ev.sessionEpoch,
					)
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.fenced',
				'TranslationWorkerFSM',
				(ev) => {
					const detail = this.opts.timelineStore.getMeeting(ev.meetingId)
					if (!detail || !detail.translation.enabled) return
					const targetIds = new Set(ev.payload.turnIds)
					const targets = detail.turns.filter(
						(t) => targetIds.has(t.id) && !this.isTurnPendingCalibration(ev.meetingId, t.id),
					)
					if (targets.length > 0) {
						this.enqueueTurns(ev.meetingId, targets, detail.translation, ev.sessionEpoch)
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibrated',
				'TranslationWorkerFSM',
				(ev) => {
					if (ev.payload.updatedTurns.length === 0) return
					const summary = this.opts.timelineStore.getMeetingSummary(ev.meetingId)
					if (!summary || !summary.translation.enabled) return
					this.enqueueTurns(
						ev.meetingId,
						ev.payload.updatedTurns,
						summary.translation,
						ev.sessionEpoch,
					)
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibration_skipped',
				'TranslationWorkerFSM',
				(ev) => {
					if (ev.payload.reason === 'no_batch_provider' || ev.payload.turnIds.length === 0) {
						return
					}
					const detail = this.opts.timelineStore.getMeeting(ev.meetingId)
					if (!detail) return
					const targetIds = new Set(ev.payload.turnIds)
					const targetTurns = detail.turns.filter((t) => targetIds.has(t.id))
					const translatingIds: string[] = []
					const settledIds: string[] = []
					for (const turn of targetTurns) {
						if (
							!turn.translation &&
							shouldTranslateText(turn.text, turn.track, detail.translation)
						) {
							translatingIds.push(turn.id)
						} else {
							settledIds.push(turn.id)
						}
					}
					if (translatingIds.length > 0) {
						this.opts.onEmitWs({
							type: 'transcript_calibration_state',
							meetingId: ev.meetingId,
							turnIds: translatingIds,
							status: 'translating',
						})
						this.enqueueTurns(
							ev.meetingId,
							targetTurns.filter((t) => translatingIds.includes(t.id)),
							detail.translation,
							ev.sessionEpoch,
						)
					}
					if (settledIds.length > 0) {
						this.opts.onEmitWs({
							type: 'transcript_calibration_state',
							meetingId: ev.meetingId,
							turnIds: settledIds,
							status: 'calibrated',
						})
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.backfilled',
				'TranslationWorkerFSM',
				(ev) => {
					if (ev.payload.committedTurns.length === 0) return
					const summary = this.opts.timelineStore.getMeetingSummary(ev.meetingId)
					if (!summary || !summary.translation.enabled) return
					this.enqueueTurns(
						ev.meetingId,
						ev.payload.committedTurns,
						summary.translation,
						ev.sessionEpoch,
					)
				},
				mailboxOpts,
			),
		)
	}

	private getOrCreateLane(meetingId: string): TranslationLaneState {
		let lane = this.lanes.get(meetingId)
		if (!lane) {
			lane = createInitialTranslationLaneState(meetingId)
			this.lanes.set(meetingId, lane)
		}
		return lane
	}

	private clearMeetingRetryTimers(meetingId: string): void {
		const set = this.retryTimers.get(meetingId)
		if (!set) return
		for (const handle of set) {
			this.opts.clock.clearTimeout(handle)
		}
		set.clear()
	}

	private abortActiveControllers(meetingId: string): void {
		const set = this.activeControllers.get(meetingId)
		if (!set) return
		for (const ac of [...set]) {
			ac.abort()
		}
		set.clear()
		this.activeControllers.delete(meetingId)
	}

	private resetLaneGeneration(meetingId: string): void {
		this.clearMeetingRetryTimers(meetingId)
		this.abortActiveControllers(meetingId)
		const cur = this.getOrCreateLane(meetingId)
		const { state } = stepTranslationLaneState(cur, { type: 'reset_generation' })
		this.lanes.set(meetingId, state)
	}

	abortMeeting(meetingId: string): void {
		this.resetLaneGeneration(meetingId)
		this.lanes.delete(meetingId)
		this.retryTimers.delete(meetingId)
	}

	private isTurnPendingCalibration(meetingId: string, turnId: string): boolean {
		if (this.opts.turnTracker.hasPendingCalibration(meetingId, turnId)) return true
		return Boolean(this.opts.hasPendingCalibration?.(meetingId, turnId))
	}

	rehydrateFromStore(
		meetingId: string,
		sessionEpoch = 0,
		options?: { forceRetranslate?: boolean; emitTranslatingState?: boolean },
	): void {
		const detail = this.opts.timelineStore.getMeeting(meetingId)
		if (!detail || !detail.translation.enabled) return
		const finalizedTurns = detail.turns.filter(
			(t) => !this.isTurnPendingCalibration(meetingId, t.id),
		)
		const enqueuedIds = this.enqueueTurns(
			meetingId,
			finalizedTurns,
			detail.translation,
			sessionEpoch,
			options?.forceRetranslate ?? false,
		)
		if (options?.emitTranslatingState && enqueuedIds.length > 0) {
			this.opts.onEmitWs({
				type: 'transcript_calibration_state',
				meetingId,
				turnIds: enqueuedIds,
				status: 'translating',
			})
		}
	}

	enqueueTurns(
		meetingId: string,
		turns: readonly TranscriptTurn[],
		settings: TranslationSettings,
		sessionEpoch = 0,
		forceRetranslate = false,
	): string[] {
		let effectiveTurns = turns
		if (!forceRetranslate && turns.length > 0) {
			const dbTurns = this.opts.timelineStore.getMeeting(meetingId)?.turns
			if (dbTurns && dbTurns.length > 0) {
				const byId = new Map(dbTurns.map((t) => [t.id, t] as const))
				effectiveTurns = turns.filter((t) => {
					const latest = byId.get(t.id)
					if (!latest) return false
					return !(latest.translation && latest.text === t.text)
				})
			}
		}
		const cur = this.getOrCreateLane(meetingId)
		const { state, enqueuedTurnIds } = stepTranslationLaneState(cur, {
			type: 'enqueue_turns',
			turns: effectiveTurns,
			settings,
			sessionEpoch,
			forceRetranslate,
		})
		this.lanes.set(meetingId, state)
		if (enqueuedTurnIds.length > 0) {
			this.pumpLane(meetingId)
		}
		return enqueuedTurnIds
	}

	private pumpLane(meetingId: string): void {
		const cur = this.lanes.get(meetingId)
		if (!cur) return
		const { state, dequeued } = stepTranslationLaneState(cur, {
			type: 'dequeue_ready',
			concurrency: this.concurrency,
		})
		this.lanes.set(meetingId, state)
		for (const job of dequeued) {
			void this.executeJob(meetingId, job)
		}
	}

	private scheduleRetry(meetingId: string, job: TranslationJobSpec, errorMessage: string): void {
		const cur = this.lanes.get(meetingId)
		if (!cur || cur.generation !== job.generation) {
			if (cur) {
				const { state } = stepTranslationLaneState(cur, {
					type: 'job_finished',
					job,
					outcome: 'skipped',
				})
				this.lanes.set(meetingId, state)
				this.pumpLane(meetingId)
			}
			return
		}

		const nextAttempt = job.attempt + 1
		if (nextAttempt > this.maxRetries) {
			const { state } = stepTranslationLaneState(cur, {
				type: 'job_finished',
				job,
				outcome: 'exhausted',
			})
			this.lanes.set(meetingId, state)
			this.opts.pipelineBus.publish(
				{
					meetingId,
					sessionEpoch: job.sessionEpoch,
					type: 'turn.translation_failed',
					payload: { turnId: job.turnId, error: errorMessage },
				},
				'TranslationWorkerFSM',
			)
			this.pumpLane(meetingId)
			return
		}

		const { state } = stepTranslationLaneState(cur, {
			type: 'job_finished',
			job,
			outcome: 'retry',
		})
		this.lanes.set(meetingId, state)

		const delayMs = this.baseRetryDelayMs * 2 ** (nextAttempt - 1)
		let timerSet = this.retryTimers.get(meetingId)
		if (!timerSet) {
			timerSet = new Set()
			this.retryTimers.set(meetingId, timerSet)
		}
		const handle = this.opts.clock.setTimeout(() => {
			timerSet?.delete(handle)
			const latest = this.lanes.get(meetingId)
			if (!latest || latest.generation !== job.generation) return
			const retryJob: TranslationJobSpec = { ...job, attempt: nextAttempt }
			const { state: afterFire } = stepTranslationLaneState(latest, {
				type: 'retry_timer_fired',
				job: retryJob,
			})
			this.lanes.set(meetingId, afterFire)
			this.pumpLane(meetingId)
		}, delayMs)
		timerSet.add(handle)
		this.pumpLane(meetingId)
	}

	private async executeJob(meetingId: string, job: TranslationJobSpec): Promise<void> {
		const useLifecycleGateway = Boolean(this.opts.runWithApiCallLifecycle)
		const telemetryId = useLifecycleGateway
			? null
			: this.opts.onEmitTelemetry({
					kind: 'translation',
					status: 'running',
					label: '实时翻译中…',
					detail: `→ ${job.settings.targetLang}`,
					meetingId,
				})
		const t0 = this.opts.clock.perfNow()
		const translationLlm = this.opts.getTranslationLlm()
		let llmUsage: LlmTokenUsage | undefined
		const ac = new AbortController()
		let acSet = this.activeControllers.get(meetingId)
		if (!acSet) {
			acSet = new Set()
			this.activeControllers.set(meetingId, acSet)
		}
		acSet.add(ac)

		try {
			const langLabel =
				job.settings.targetLang === 'zh'
					? 'Simplified Chinese'
					: job.settings.targetLang === 'en'
						? 'English'
						: 'Japanese'
			const glossary = this.opts.getHotwords(meetingId)
			const glossaryHint =
				glossary.length > 0
					? ` Keep these domain terms accurate: ${glossary.slice(0, 40).join(', ')}.`
					: ''
			const systemPrompt = `Translate the user's meeting utterance accurately into ${langLabel}.${glossaryHint} Output ONLY the translated text without quotes or commentary.`
			const invokeGenerate = () =>
				translationLlm.generateText({
					systemPrompt,
					userPrompt: job.sourceText,
					reasoningEffort: this.opts.getTranslationEffort(),
					signal: ac.signal,
					onUsage: (u) => {
						llmUsage = u
					},
				})
			const translated = this.opts.runWithApiCallLifecycle
				? await this.opts.runWithApiCallLifecycle(
						{
							meetingId,
							sessionEpoch: job.sessionEpoch,
							lane: 'translation',
							kind: 'translation',
							model: translationLlm.modelName ?? translationLlm.id,
							label: '实时翻译中…',
							detail: `→ ${job.settings.targetLang}`,
							signal: ac.signal,
							formatResult: () =>
								ac.signal.aborted
									? {
											status: 'fallback',
											label: '翻译已取消',
											detail: `→ ${job.settings.targetLang}`,
										}
									: {
											status: 'ok',
											label: '翻译完成',
											detail: `→ ${job.settings.targetLang}`,
										},
							formatError: (err) =>
								ac.signal.aborted
									? {
											status: 'fallback',
											label: '翻译已取消',
											detail: `→ ${job.settings.targetLang}`,
										}
									: {
											status: 'error',
											label: '翻译失败',
											detail: err instanceof Error ? err.message : String(err),
										},
						},
						invokeGenerate,
					)
				: await invokeGenerate()
			const latencyMs = Math.round(this.opts.clock.perfNow() - t0)
			if (ac.signal.aborted) {
				if (telemetryId) {
					this.opts.onEmitTelemetry({
						id: telemetryId,
						kind: 'translation',
						status: 'fallback',
						label: '翻译已取消',
						detail: `→ ${job.settings.targetLang}`,
						latencyMs,
						meetingId,
					})
				}
				return
			}
			const clean = translated.trim()
			if (telemetryId) {
				this.opts.onEmitTelemetry({
					id: telemetryId,
					kind: 'translation',
					status: 'ok',
					label: '翻译完成',
					detail: `→ ${job.settings.targetLang}`,
					latencyMs,
					meetingId,
				})
			}
			this.opts.onRecordUsage({
				meetingId,
				category: 'llm_translation',
				operation: `translate_${job.settings.targetLang}`,
				provider: translationLlm.id,
				model: translationLlm.modelName ?? translationLlm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + job.sourceText.length,
				outputChars: clean.length,
				latencyMs,
			})

			const cur = this.lanes.get(meetingId)
			if (!cur || cur.generation !== job.generation) {
				if (cur) {
					const { state } = stepTranslationLaneState(cur, {
						type: 'job_finished',
						job,
						outcome: 'skipped',
					})
					this.lanes.set(meetingId, state)
					this.pumpLane(meetingId)
				}
				return
			}

			if (!clean) {
				this.scheduleRetry(meetingId, job, 'Empty translation output')
				return
			}

			const currentSummary = this.opts.timelineStore.getMeetingSummary(meetingId)
			if (
				!currentSummary ||
				!currentSummary.translation.enabled ||
				currentSummary.translation.targetLang !== job.settings.targetLang ||
				!shouldTranslateText(job.sourceText, job.track, currentSummary.translation)
			) {
				const { state } = stepTranslationLaneState(cur, {
					type: 'job_finished',
					job,
					outcome: 'skipped',
				})
				this.lanes.set(meetingId, state)
				this.pumpLane(meetingId)
				return
			}

			const updated = this.opts.timelineStore.saveTurnTranslation({
				meetingId,
				sessionEpoch: job.sessionEpoch,
				turnId: job.turnId,
				track: job.track,
				expectedText: job.sourceText,
				expectedStartMs: job.startMs,
				expectedEndMs: job.endMs,
				translation: clean,
			})

			const latest = this.lanes.get(meetingId)
			if (latest) {
				const { state } = stepTranslationLaneState(latest, {
					type: 'job_finished',
					job,
					outcome: 'ok',
				})
				this.lanes.set(meetingId, state)
			}

			if (!updated) {
				// Source text changed mid-flight (e.g. user edit or annotation): re-check latest turn snapshot
				const refreshed = this.opts.timelineStore
					.getMeeting(meetingId)
					?.turns.find((t) => t.id === job.turnId)
				if (
					refreshed &&
					refreshed.text !== job.sourceText &&
					!refreshed.translation &&
					shouldTranslateText(refreshed.text, refreshed.track, currentSummary.translation)
				) {
					this.enqueueTurns(meetingId, [refreshed], currentSummary.translation, job.sessionEpoch)
				}
			}
			this.pumpLane(meetingId)
		} catch (err) {
			const latencyMs = Math.round(this.opts.clock.perfNow() - t0)
			const curLane = this.lanes.get(meetingId)
			if (ac.signal.aborted || !curLane || curLane.generation !== job.generation) {
				if (telemetryId) {
					this.opts.onEmitTelemetry({
						id: telemetryId,
						kind: 'translation',
						status: 'fallback',
						label: '翻译已取消',
						detail: `→ ${job.settings.targetLang}`,
						latencyMs,
						meetingId,
					})
				}
				return
			}
			const msg = err instanceof Error ? err.message : String(err)
			if (telemetryId) {
				this.opts.onEmitTelemetry({
					id: telemetryId,
					kind: 'translation',
					status: 'error',
					label: '翻译失败',
					detail: msg,
					latencyMs,
					meetingId,
				})
			}
			this.opts.onRecordUsage({
				meetingId,
				category: 'llm_translation',
				operation: `translate_${job.settings.targetLang}`,
				provider: translationLlm.id,
				model: translationLlm.modelName ?? translationLlm.id,
				status: 'error',
				requestCount: 1,
				inputChars: job.sourceText.length,
				latencyMs,
			})
			this.scheduleRetry(meetingId, job, msg)
		} finally {
			this.activeControllers.get(meetingId)?.delete(ac)
		}
	}

	getState(meetingId: string): TranslationLaneState | undefined {
		return this.lanes.get(meetingId)
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const meetingId of [...this.retryTimers.keys()]) {
			this.clearMeetingRetryTimers(meetingId)
		}
		for (const meetingId of [...this.activeControllers.keys()]) {
			this.abortActiveControllers(meetingId)
		}
		this.retryTimers.clear()
		this.activeControllers.clear()
		this.lanes.clear()
	}
}
