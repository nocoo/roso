import {
	extractAiHotwordsFromMetadata,
	type FormattedPreMeetingBrief,
	mergeMeetingHotwords,
} from '../../../shared/meetingBrief.ts'
import {
	buildSpeakerDisplayForPerson,
	matchPersonInDirectory,
} from '../../../shared/peopleMatch.ts'
import { getSceneTemplate } from '../../../shared/sceneTemplates.ts'
import type {
	AiTelemetryEntry,
	AudioTrack,
	LiveWsEvent,
	MeetingChapter,
	MeetingDetail,
	PostMeetingNotes,
	ReasoningEffort,
	RosoProgressState,
	TranscriptTurn,
	UiLocale,
	UsageEventInput,
	UserAnnotation,
} from '../../../shared/types.ts'
import { normalizeMeetingDescription } from '../../../shared/workspaceMarkdown.ts'
import {
	type LlmProvider,
	type LlmToolCall,
	type LlmToolDefinition,
	LlmToolLoopError,
} from '../../providers.ts'
import type { LlmTokenUsage } from '../../usageStats.ts'
import {
	applyWorkspaceToolCall,
	buildWorkspaceOutline,
	compactTurnsForPrompt,
	DEFAULT_ROSO_FIRST_DELAY_MS,
	DEFAULT_ROSO_PERIODIC_MS,
	dedupeActionIds,
	extractJsonObject,
	formatSpeakerWithEntities,
	getWorkspaceSystemPrompt,
	normalizeRosoProgress,
	parseClockToMs,
	propagateEntityInNotes,
	propagateEntityInWorkspace,
	reconcileSynthesizedActions,
	replaceTermsInText,
	resolveTargetSpeakerDisplay,
	selectDeltaTurnsForPrompt,
	shouldConsolidateRoso,
	WORKSPACE_TOOLS,
} from '../../workspaceTools.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RunWithApiCallLifecycleFn } from '../gateway/telemetryWsGateway.ts'
import type { TimelineStore } from './timelineStore.ts'

export type WorkspaceAgentPhase =
	| 'idle'
	| 'waiting_tick'
	| 'running_incremental'
	| 'running_consolidation'
	| 'running_annotation'
	| 'finalizing_notes'

export interface PendingFinalNotesJob {
	readonly acknowledgeUnresolved: boolean
	readonly durationSec?: number
}

export interface WorkspaceAgentFsmState {
	readonly meetingId: string
	readonly sessionPhase: LiveSessionPhase
	readonly sessionEpoch: number
	readonly phase: WorkspaceAgentPhase
	readonly activeRunId: number | null
	readonly nextRunId: number
	readonly hasRunFirstTick: boolean
	readonly dirtyTurnsSinceTick: number
	readonly periodicQueued: boolean
	readonly forceConsolidationQueued: boolean
	readonly annotationsQueue: readonly UserAnnotation[]
	readonly pendingFinalNotes: PendingFinalNotesJob | null
	readonly nextTickAtMs: number
}

export type WorkspaceAgentFsmInput =
	| {
			type: 'session_phase_changed'
			sessionPhase: LiveSessionPhase
			sessionEpoch: number
			hasInitialContent: boolean
			firstTickDelayMs: number
			periodicIntervalMs: number
	  }
	| {
			type: 'turns_updated'
			turnCount: number
			firstTickDelayMs: number
			periodicIntervalMs: number
	  }
	| {
			type: 'schedule_tick'
			forceConsolidation?: boolean
			shouldConsolidateNow?: boolean
	  }
	| {
			type: 'periodic_timer_fired'
			periodicIntervalMs: number
			shouldConsolidateNow: boolean
			hasPendingDbTurns?: boolean
	  }
	| {
			type: 'enqueue_annotation'
			annotation: UserAnnotation
			highPriority?: boolean
	  }
	| {
			type: 'request_final_notes'
			acknowledgeUnresolved?: boolean
			durationSec?: number
	  }
	| {
			type: 'run_completed'
			runId: number
			periodicIntervalMs: number
			shouldConsolidateNow: boolean
	  }

export type WorkspaceAgentFsmEffect =
	| {
			type: 'arm_periodic_timer'
			delayMs: number
			dueAtMs: number
	  }
	| {
			type: 'clear_periodic_timer'
	  }
	| {
			type: 'start_workspace_job'
			runId: number
			mode: 'incremental' | 'consolidation' | 'annotation'
			annotation?: UserAnnotation
	  }
	| {
			type: 'start_finalizing_notes'
			runId: number
			job: PendingFinalNotesJob
	  }
	| {
			type: 'emit_idle_status'
	  }

export function createInitialWorkspaceAgentFsmState(meetingId: string): WorkspaceAgentFsmState {
	return {
		meetingId,
		sessionPhase: 'idle',
		sessionEpoch: 0,
		phase: 'idle',
		activeRunId: null,
		nextRunId: 1,
		hasRunFirstTick: false,
		dirtyTurnsSinceTick: 0,
		periodicQueued: false,
		forceConsolidationQueued: false,
		annotationsQueue: [],
		pendingFinalNotes: null,
		nextTickAtMs: 0,
	}
}

function dequeueNextWork(
	state: WorkspaceAgentFsmState,
	nowMs: number,
	periodicIntervalMs: number,
	shouldConsolidateNow: boolean,
): { state: WorkspaceAgentFsmState; effects: WorkspaceAgentFsmEffect[] } {
	if (state.activeRunId !== null || state.sessionPhase === 'discarded') {
		return { state, effects: [] }
	}

	// Priority 1: User annotations ALWAYS preempt periodic ticks and post-meeting notes
	if (state.annotationsQueue.length > 0) {
		const nextAnn = state.annotationsQueue[0]!
		const remaining = state.annotationsQueue.slice(1)
		const runId = state.nextRunId
		return {
			state: {
				...state,
				phase: 'running_annotation',
				activeRunId: runId,
				nextRunId: runId + 1,
				annotationsQueue: remaining,
			},
			effects: [
				{
					type: 'start_workspace_job',
					runId,
					mode: 'annotation',
					annotation: nextAnn,
				},
			],
		}
	}

	// Priority 2: Queued periodic / consolidation workspace run
	if (state.periodicQueued) {
		const isConsolidation = state.forceConsolidationQueued || shouldConsolidateNow
		const runId = state.nextRunId
		return {
			state: {
				...state,
				phase: isConsolidation ? 'running_consolidation' : 'running_incremental',
				activeRunId: runId,
				nextRunId: runId + 1,
				hasRunFirstTick: true,
				dirtyTurnsSinceTick: 0,
				periodicQueued: false,
				forceConsolidationQueued: false,
			},
			effects: [
				{
					type: 'start_workspace_job',
					runId,
					mode: isConsolidation ? 'consolidation' : 'incremental',
				},
			],
		}
	}

	// Priority 3: Post-meeting final notes synthesis
	if (state.pendingFinalNotes) {
		const job = state.pendingFinalNotes
		const runId = state.nextRunId
		return {
			state: {
				...state,
				phase: 'finalizing_notes',
				activeRunId: runId,
				nextRunId: runId + 1,
				pendingFinalNotes: null,
			},
			effects: [{ type: 'clear_periodic_timer' }, { type: 'start_finalizing_notes', runId, job }],
		}
	}

	// Idle / Waiting next live periodic tick
	if (state.sessionPhase === 'recording') {
		const delayMs =
			state.nextTickAtMs > nowMs ? state.nextTickAtMs - nowMs : Math.max(25, periodicIntervalMs)
		const dueAtMs = nowMs + delayMs
		return {
			state: {
				...state,
				phase: 'waiting_tick',
				nextTickAtMs: dueAtMs,
			},
			effects: [{ type: 'arm_periodic_timer', delayMs, dueAtMs }, { type: 'emit_idle_status' }],
		}
	}

	return {
		state: {
			...state,
			phase: 'idle',
			nextTickAtMs: 0,
		},
		effects: [{ type: 'clear_periodic_timer' }, { type: 'emit_idle_status' }],
	}
}

export function stepWorkspaceAgentFsm(
	state: WorkspaceAgentFsmState,
	input: WorkspaceAgentFsmInput,
	nowMs: number,
): { state: WorkspaceAgentFsmState; effects: WorkspaceAgentFsmEffect[] } {
	switch (input.type) {
		case 'session_phase_changed': {
			const epoch = input.sessionEpoch > 0 ? input.sessionEpoch : state.sessionEpoch
			if (input.sessionPhase === 'discarded') {
				return {
					state: {
						...state,
						sessionPhase: 'discarded',
						sessionEpoch: epoch,
						phase: 'idle',
						activeRunId: null,
						periodicQueued: false,
						forceConsolidationQueued: false,
						annotationsQueue: [],
						pendingFinalNotes: null,
						nextTickAtMs: 0,
					},
					effects: [{ type: 'clear_periodic_timer' }],
				}
			}

			if (input.sessionPhase === 'recording') {
				const hasRunFirstTick = state.hasRunFirstTick || input.hasInitialContent
				const useFastFirstTick =
					!hasRunFirstTick &&
					state.dirtyTurnsSinceTick > 0 &&
					input.firstTickDelayMs < input.periodicIntervalMs
				const delayMs = useFastFirstTick ? input.firstTickDelayMs : input.periodicIntervalMs
				const dueAtMs = nowMs + delayMs
				const next: WorkspaceAgentFsmState = {
					...state,
					sessionPhase: 'recording',
					sessionEpoch: epoch,
					hasRunFirstTick,
					nextTickAtMs: dueAtMs,
					...(state.activeRunId === null ? { phase: 'waiting_tick' } : {}),
				}
				return {
					state: next,
					effects:
						state.activeRunId === null ? [{ type: 'arm_periodic_timer', delayMs, dueAtMs }] : [],
				}
			}

			if (
				input.sessionPhase === 'paused' ||
				input.sessionPhase === 'sealing' ||
				input.sessionPhase === 'draining' ||
				input.sessionPhase === 'finalizing' ||
				input.sessionPhase === 'completed'
			) {
				return {
					state: {
						...state,
						sessionPhase: input.sessionPhase,
						sessionEpoch: epoch,
						nextTickAtMs: 0,
						...(state.activeRunId === null ? { phase: 'idle' } : {}),
					},
					effects: [{ type: 'clear_periodic_timer' }],
				}
			}

			return {
				state: {
					...state,
					sessionPhase: input.sessionPhase,
					sessionEpoch: epoch,
				},
				effects: [],
			}
		}

		case 'turns_updated': {
			if (input.turnCount <= 0 || state.sessionPhase === 'discarded') {
				return { state, effects: [] }
			}
			const dirtyTurns = state.dirtyTurnsSinceTick + input.turnCount
			if (
				state.sessionPhase === 'recording' &&
				!state.hasRunFirstTick &&
				state.activeRunId === null &&
				input.firstTickDelayMs < input.periodicIntervalMs &&
				(state.nextTickAtMs === 0 || state.nextTickAtMs - nowMs > input.firstTickDelayMs)
			) {
				const dueAtMs = nowMs + input.firstTickDelayMs
				return {
					state: {
						...state,
						phase: 'waiting_tick',
						dirtyTurnsSinceTick: dirtyTurns,
						nextTickAtMs: dueAtMs,
					},
					effects: [
						{ type: 'arm_periodic_timer', delayMs: input.firstTickDelayMs, dueAtMs },
						{ type: 'emit_idle_status' },
					],
				}
			}
			return {
				state: {
					...state,
					dirtyTurnsSinceTick: dirtyTurns,
				},
				effects: [],
			}
		}

		case 'schedule_tick': {
			if (state.sessionPhase === 'discarded') return { state, effects: [] }
			const updated: WorkspaceAgentFsmState = {
				...state,
				periodicQueued: true,
				forceConsolidationQueued:
					state.forceConsolidationQueued || Boolean(input.forceConsolidation),
			}
			if (updated.activeRunId !== null) {
				return { state: updated, effects: [] }
			}
			return dequeueNextWork(
				updated,
				nowMs,
				DEFAULT_ROSO_PERIODIC_MS,
				Boolean(input.shouldConsolidateNow),
			)
		}

		case 'periodic_timer_fired': {
			if (state.sessionPhase !== 'recording') {
				return { state, effects: [] }
			}
			if (state.dirtyTurnsSinceTick <= 0 && !state.periodicQueued && !input.hasPendingDbTurns) {
				const dueAtMs = nowMs + input.periodicIntervalMs
				return {
					state: {
						...state,
						phase: 'waiting_tick',
						nextTickAtMs: dueAtMs,
					},
					effects: [{ type: 'arm_periodic_timer', delayMs: input.periodicIntervalMs, dueAtMs }],
				}
			}
			const updated: WorkspaceAgentFsmState = {
				...state,
				periodicQueued: true,
				nextTickAtMs: nowMs + input.periodicIntervalMs,
			}
			if (updated.activeRunId !== null) {
				return {
					state: updated,
					effects: [
						{
							type: 'arm_periodic_timer',
							delayMs: input.periodicIntervalMs,
							dueAtMs: updated.nextTickAtMs,
						},
					],
				}
			}
			return dequeueNextWork(updated, nowMs, input.periodicIntervalMs, input.shouldConsolidateNow)
		}

		case 'enqueue_annotation': {
			if (state.sessionPhase === 'discarded') return { state, effects: [] }
			if (state.annotationsQueue.some((a) => a.id === input.annotation.id)) {
				return { state, effects: [] }
			}
			const nextQueue = input.highPriority
				? [input.annotation, ...state.annotationsQueue]
				: [...state.annotationsQueue, input.annotation]
			const updated: WorkspaceAgentFsmState = {
				...state,
				annotationsQueue: nextQueue,
			}
			if (updated.activeRunId !== null) {
				return { state: updated, effects: [] }
			}
			return dequeueNextWork(updated, nowMs, DEFAULT_ROSO_PERIODIC_MS, false)
		}

		case 'request_final_notes': {
			if (state.sessionPhase === 'discarded') return { state, effects: [] }
			const job: PendingFinalNotesJob = {
				acknowledgeUnresolved: Boolean(input.acknowledgeUnresolved),
				...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
			}
			const updated: WorkspaceAgentFsmState = {
				...state,
				pendingFinalNotes: job,
			}
			if (updated.activeRunId !== null) {
				return { state: updated, effects: [] }
			}
			return dequeueNextWork(updated, nowMs, DEFAULT_ROSO_PERIODIC_MS, true)
		}

		case 'run_completed': {
			if (state.activeRunId === null || input.runId !== state.activeRunId) {
				return { state, effects: [] }
			}
			const cleared: WorkspaceAgentFsmState = {
				...state,
				activeRunId: null,
			}
			return dequeueNextWork(cleared, nowMs, input.periodicIntervalMs, input.shouldConsolidateNow)
		}
	}
}

function isAnnotationAlreadyReflectedInAssets(detail: MeetingDetail, ann: UserAnnotation): boolean {
	if (ann.status === 'applied') return true
	const quote = ann.quote.trim()
	const note = ann.note.trim()
	if (!quote || !note || quote.toLowerCase() === note.toLowerCase()) return false
	// Heuristic check for short spelling/entity replacement annotations where target already applied
	const isShortTermFix =
		note.length <= 32 &&
		!/[\n。！？]/.test(note) &&
		!/^(?:补充|修改|删除|增加|添加|重写|请|把|将)/.test(note)
	if (!isShortTermFix) return false
	if (ann.scope === 'transcript') {
		const targetTurn = detail.turns.find((t) => t.id === ann.targetId)
		if (targetTurn && !targetTurn.text.includes(quote) && targetTurn.text.includes(note)) {
			return true
		}
	}
	if (ann.scope === 'workspace') {
		const ent = detail.workspace.entities.find((e) => e.id === ann.targetId)
		if (ent && ent.name.toLowerCase() === note.toLowerCase()) {
			return true
		}
	}
	return false
}

export interface WorkspaceAgentControllerOptions {
	readonly clock: ClockPort
	readonly pipelineBus: PipelineBus
	readonly timelineStore: TimelineStore
	readonly periodicIntervalMs?: number
	readonly firstTickDelayMs?: number
	readonly aiEndSilenceMs?: number
	readonly aiAutoEndCountdownMs?: number
	readonly getLlm: () => LlmProvider
	readonly getEffort: () => ReasoningEffort
	readonly getLocale: () => UiLocale
	readonly getPreMeetingBrief: (
		detail: MeetingDetail,
		maxContextChars?: number,
	) => FormattedPreMeetingBrief
	readonly buildMeetingHotwords: (detail?: MeetingDetail | null) => string[]
	readonly runWithWriteLock: <T>(meetingId: string, fn: () => Promise<T> | T) => Promise<T>
	readonly isSessionLiveAndUnpaused: (meetingId: string) => boolean
	readonly getActiveSessionTurnSeq: (meetingId: string) => number
	readonly getLastRawSpeaker: (meetingId: string, track: AudioTrack) => string | undefined
	readonly applySessionSpeakerOverride: (
		meetingId: string,
		track: AudioTrack,
		rawKey: string,
		display: string,
	) => void
	readonly getAutoEndActivitySnapshot: (meetingId: string) => {
		lastAudioActivityAtMs: number
		lastTranscriptActivityAtMs: number
		cooldownUntilMs: number
		dismissedTurnSeq: number
		turnSeq: number
		hasOpenPrompt: boolean
	} | null
	readonly notifyAutoEndWorkspaceTickCompleted: (meetingId: string) => void
	readonly notifyAutoEndFarewellSuggestion: (
		meetingId: string,
		reason: string,
		turnSeq: number,
	) => void
	readonly onFinalizeNotesResult?: (
		meetingId: string,
		result: { synthesized: boolean; pendingRecovery: boolean },
	) => void
	readonly runWithApiCallLifecycle?: RunWithApiCallLifecycleFn
	readonly onEmitWs: (event: LiveWsEvent) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
	readonly onRecordUsage: (input: UsageEventInput) => void
}

export class WorkspaceAgentController {
	private readonly opts: WorkspaceAgentControllerOptions
	private readonly periodicIntervalMs: number
	private readonly firstTickDelayMs: number
	private readonly aiEndSilenceMs: number
	private readonly aiAutoEndCountdownMs: number
	private readonly states = new Map<string, WorkspaceAgentFsmState>()
	private readonly periodicTimers = new Map<string, ClockTimerHandle>()
	private readonly activeJobPromises = new Map<string, Promise<void>>()
	private readonly processedAnnotationIds = new Map<string, Set<string>>()
	private readonly bootRetriedAnnotations = new Set<string>()
	private readonly finalNotesWaiters = new Map<
		string,
		Array<(res: { notesReady: boolean; pendingRecovery: boolean }) => void>
	>()
	private readonly unsubscribers: Array<() => void> = []
	private disposed = false

	constructor(options: WorkspaceAgentControllerOptions) {
		this.opts = options
		this.periodicIntervalMs = Math.max(50, options.periodicIntervalMs ?? DEFAULT_ROSO_PERIODIC_MS)
		this.firstTickDelayMs = Math.max(25, options.firstTickDelayMs ?? DEFAULT_ROSO_FIRST_DELAY_MS)
		this.aiEndSilenceMs = Math.max(0, options.aiEndSilenceMs ?? 8_000)
		this.aiAutoEndCountdownMs = Math.max(50, options.aiAutoEndCountdownMs ?? 20_000)

		const mailboxOpts = {
			kind: 'persistent' as const,
			capacity: 64,
			rehydrateLowWatermark: 32,
		}

		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'session.phase_changed',
				'WorkspaceAgentFSM',
				(ev) => {
					const detail =
						ev.payload.phase === 'recording'
							? this.opts.timelineStore.getMeeting(ev.meetingId)
							: null
					const hasInitialContent = Boolean(detail && detail.workspace.timelineNodes.length > 0)
					this.dispatch(ev.meetingId, {
						type: 'session_phase_changed',
						sessionPhase: ev.payload.phase,
						sessionEpoch: ev.sessionEpoch,
						hasInitialContent,
						firstTickDelayMs: this.firstTickDelayMs,
						periodicIntervalMs: this.periodicIntervalMs,
					})
					if (ev.payload.phase === 'discarded') {
						this.processedAnnotationIds.delete(ev.meetingId)
						const waiters = this.finalNotesWaiters.get(ev.meetingId)
						if (waiters) {
							this.finalNotesWaiters.delete(ev.meetingId)
							for (const w of waiters) w({ notesReady: false, pendingRecovery: true })
						}
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibrated',
				'WorkspaceAgentFSM',
				(ev) => {
					if (ev.payload.updatedTurns.length > 0) {
						this.dispatch(ev.meetingId, {
							type: 'turns_updated',
							turnCount: ev.payload.updatedTurns.length,
							firstTickDelayMs: this.firstTickDelayMs,
							periodicIntervalMs: this.periodicIntervalMs,
						})
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.backfilled',
				'WorkspaceAgentFSM',
				(ev) => {
					if (ev.payload.committedTurns.length > 0) {
						this.dispatch(ev.meetingId, {
							type: 'turns_updated',
							turnCount: ev.payload.committedTurns.length,
							firstTickDelayMs: this.firstTickDelayMs,
							periodicIntervalMs: this.periodicIntervalMs,
						})
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'recovery.converged',
				'WorkspaceAgentFSM',
				(_ev) => {
					// Observed per topology manifest; finalization is coordinated via requestFinalNotesAndWait
					// or triggered on boot/overflow rehydration when notesStale === true.
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.tone_analyzed',
				'WorkspaceAgentFSM',
				(_ev) => {
					// Paralinguistic tone metadata is persisted in SQLite and automatically included
					// in the next delta/consolidation prompt via formatTurnLineForPrompt.
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'annotation.submitted',
				'WorkspaceAgentFSM',
				(ev) => {
					this.enqueueAnnotation(ev.meetingId, ev.payload.annotation, true)
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'annotation.resolved',
				'WorkspaceAgentFSM',
				(ev) => {
					let seen = this.processedAnnotationIds.get(ev.meetingId)
					if (!seen) {
						seen = new Set()
						this.processedAnnotationIds.set(ev.meetingId, seen)
					}
					seen.add(ev.payload.annotation.id)
				},
				mailboxOpts,
			),
		)
	}

	getState(meetingId: string): WorkspaceAgentFsmState | undefined {
		return this.states.get(meetingId)
	}

	computeCountdownSec(meetingId: string): number {
		const st = this.states.get(meetingId)
		if (!st || st.sessionPhase !== 'recording' || st.nextTickAtMs <= 0) return 0
		return Math.max(1, Math.ceil((st.nextTickAtMs - this.opts.clock.now()) / 1000))
	}

	notifyRealtimeTurnsAdmitted(meetingId: string, count: number): void {
		if (count <= 0) return
		this.dispatch(meetingId, {
			type: 'turns_updated',
			turnCount: count,
			firstTickDelayMs: this.firstTickDelayMs,
			periodicIntervalMs: this.periodicIntervalMs,
		})
	}

	enqueueAnnotation(meetingId: string, annotation: UserAnnotation, highPriority = true): void {
		const seen = this.processedAnnotationIds.get(meetingId)
		if (seen?.has(annotation.id)) return
		this.dispatch(meetingId, {
			type: 'enqueue_annotation',
			annotation,
			highPriority,
		})
	}

	scheduleWorkspaceTick(meetingId: string, options?: { forceConsolidation?: boolean }): void {
		this.dispatch(meetingId, {
			type: 'schedule_tick',
			forceConsolidation: options?.forceConsolidation,
			shouldConsolidateNow: this.checkShouldConsolidate(meetingId, options?.forceConsolidation),
		})
	}

	requestFinalNotesAndWait(
		meetingId: string,
		options?: {
			acknowledgeUnresolved?: boolean
			durationSec?: number
			hadDirtyTurns?: boolean
		},
	): Promise<{ notesReady: boolean; pendingRecovery: boolean }> {
		const detail = this.opts.timelineStore.getMeeting(meetingId)
		if (detail) {
			const endProgress = normalizeRosoProgress(detail.rosoProgress)
			const st = this.states.get(meetingId)
			const hasPendingForClose =
				(detail.turns.length > 0 && detail.workspace.timelineNodes.length === 0) ||
				Boolean(options?.hadDirtyTurns) ||
				Boolean(st && st.dirtyTurnsSinceTick > 0) ||
				detail.turns.length > endProgress.lastProcessedTurnSeq ||
				endProgress.incrementalRunsSinceConsolidation > 0
			if (hasPendingForClose) {
				this.dispatch(meetingId, {
					type: 'schedule_tick',
					forceConsolidation: true,
					shouldConsolidateNow: true,
				})
			}
		}

		return new Promise((resolve) => {
			const list = this.finalNotesWaiters.get(meetingId) ?? []
			list.push(resolve)
			this.finalNotesWaiters.set(meetingId, list)
			this.dispatch(meetingId, {
				type: 'request_final_notes',
				acknowledgeUnresolved: options?.acknowledgeUnresolved,
				durationSec: options?.durationSec,
			})
		})
	}

	async rehydrateFromStore(
		meetingId: string,
		trigger: 'boot' | 'draining' | 'mailbox_overflow',
	): Promise<void> {
		const store = this.opts.timelineStore
		const vault = store.vault
		const detail = vault.getMeeting(meetingId)
		if (!detail) return

		// 1. Recover stale revising (on boot) & pending annotations
		const pendingOrRevising = vault.listAnnotationsByStatus(
			trigger === 'boot' ? ['revising', 'pending'] : ['pending'],
			meetingId,
		)
		for (const ann of pendingOrRevising) {
			if (ann.status === 'revising' && trigger === 'boot') {
				if (isAnnotationAlreadyReflectedInAssets(detail, ann)) {
					const resolvedAnn: UserAnnotation = {
						...ann,
						status: 'applied',
						result: ann.result || '启动校验确认修订已生效',
					}
					store.resolveAnnotationStatus(meetingId, resolvedAnn, 'resolved')
					this.opts.onEmitWs({
						type: 'annotation_updated',
						meetingId,
						annotation: resolvedAnn,
					})
					continue
				}
				if (this.bootRetriedAnnotations.has(ann.id)) {
					const failedAnn: UserAnnotation = {
						...ann,
						status: 'failed',
						result: ann.result || '启动恢复重试上限已达，请重新提交',
					}
					store.resolveAnnotationStatus(meetingId, failedAnn, 'failed')
					this.opts.onEmitWs({
						type: 'annotation_updated',
						meetingId,
						annotation: failedAnn,
					})
					continue
				}
				this.bootRetriedAnnotations.add(ann.id)
				await this.runWorkspaceJob(meetingId, ann)
			} else if (ann.status === 'pending') {
				this.enqueueAnnotation(meetingId, ann, true)
			}
		}

		if (this.activeJobPromises.get(meetingId)) {
			await this.activeJobPromises.get(meetingId)?.catch(() => {})
		}

		// 2. Recover stale post-meeting notes whenever completed + notesStale + journal complete (even if older notes exist)
		const latest = vault.getMeeting(meetingId)
		if (
			latest &&
			latest.status === 'completed' &&
			latest.rosoProgress?.notesStale &&
			!this.opts.isSessionLiveAndUnpaused(meetingId)
		) {
			const journal = vault.getCaptureJournalState(meetingId)
			if (!journal.hasUnresolved && !journal.hasPendingCalibration) {
				await this.requestFinalNotesAndWait(meetingId, {
					durationSec: latest.durationSec,
				})
			}
		}
	}

	private checkShouldConsolidate(meetingId: string, force?: boolean): boolean {
		if (force) return true
		if (this.disposed) return false
		const detail = this.opts.timelineStore.getMeeting(meetingId)
		if (!detail) return false
		return shouldConsolidateRoso(normalizeRosoProgress(detail.rosoProgress))
	}

	private hasPendingDbTurns(meetingId: string): boolean {
		if (this.disposed) return false
		const detail = this.opts.timelineStore.getMeeting(meetingId)
		if (!detail) return false
		const progress = normalizeRosoProgress(detail.rosoProgress)
		return (
			detail.turns.length > progress.lastProcessedTurnSeq ||
			(progress.dirtyTurnIds?.length ?? 0) > 0
		)
	}

	private dispatch(meetingId: string, input: WorkspaceAgentFsmInput): void {
		if (this.disposed) return
		const prev = this.states.get(meetingId) ?? createInitialWorkspaceAgentFsmState(meetingId)
		const res = stepWorkspaceAgentFsm(prev, input, this.opts.clock.now())
		this.states.set(meetingId, res.state)

		for (const eff of res.effects) {
			if (eff.type === 'clear_periodic_timer') {
				const timer = this.periodicTimers.get(meetingId)
				this.opts.clock.clearTimeout(timer)
				this.periodicTimers.delete(meetingId)
			} else if (eff.type === 'arm_periodic_timer') {
				const prevTimer = this.periodicTimers.get(meetingId)
				this.opts.clock.clearTimeout(prevTimer)
				const handle = this.opts.clock.setTimeout(() => {
					this.periodicTimers.delete(meetingId)
					if (this.disposed) return
					this.dispatch(meetingId, {
						type: 'periodic_timer_fired',
						periodicIntervalMs: this.periodicIntervalMs,
						shouldConsolidateNow: this.checkShouldConsolidate(meetingId),
						hasPendingDbTurns: this.hasPendingDbTurns(meetingId),
					})
				}, eff.delayMs)
				this.periodicTimers.set(meetingId, handle)
			} else if (eff.type === 'emit_idle_status') {
				const cur = this.states.get(meetingId)
				if (cur && cur.sessionPhase === 'recording') {
					this.opts.onEmitWs({
						type: 'ai_status',
						meetingId,
						busy: false,
						label: '监听中',
						countdown: this.computeCountdownSec(meetingId),
					})
				}
			} else if (eff.type === 'start_workspace_job') {
				let seen = this.processedAnnotationIds.get(meetingId)
				if (eff.annotation) {
					if (!seen) {
						seen = new Set()
						this.processedAnnotationIds.set(meetingId, seen)
					}
					seen.add(eff.annotation.id)
				}
				const p = this.runWorkspaceJob(meetingId, eff.annotation, {
					forceConsolidation: eff.mode === 'consolidation',
				})
					.catch(() => {})
					.finally(() => {
						if (this.activeJobPromises.get(meetingId) === p) {
							this.activeJobPromises.delete(meetingId)
						}
						this.dispatch(meetingId, {
							type: 'run_completed',
							runId: eff.runId,
							periodicIntervalMs: this.periodicIntervalMs,
							shouldConsolidateNow: this.checkShouldConsolidate(meetingId),
						})
					})
				this.activeJobPromises.set(meetingId, p)
			} else if (eff.type === 'start_finalizing_notes') {
				const p = this.executeFinalizeNotes(meetingId, eff.job)
					.then((notesRes) => {
						const waiters = this.finalNotesWaiters.get(meetingId)
						if (waiters) {
							this.finalNotesWaiters.delete(meetingId)
							for (const w of waiters) w(notesRes)
						}
					})
					.catch(() => {
						const waiters = this.finalNotesWaiters.get(meetingId)
						if (waiters) {
							this.finalNotesWaiters.delete(meetingId)
							for (const w of waiters) w({ notesReady: false, pendingRecovery: true })
						}
					})
					.finally(() => {
						if (this.activeJobPromises.get(meetingId) === p) {
							this.activeJobPromises.delete(meetingId)
						}
						this.dispatch(meetingId, {
							type: 'run_completed',
							runId: eff.runId,
							periodicIntervalMs: this.periodicIntervalMs,
							shouldConsolidateNow: this.checkShouldConsolidate(meetingId),
						})
					})
				this.activeJobPromises.set(meetingId, p)
			}
		}
	}

	private async executeFinalizeNotes(
		meetingId: string,
		job: PendingFinalNotesJob,
	): Promise<{ notesReady: boolean; pendingRecovery: boolean }> {
		const store = this.opts.timelineStore
		const vault = store.vault
		const st = this.states.get(meetingId)
		if (st?.sessionPhase === 'discarded') {
			return { notesReady: false, pendingRecovery: true }
		}

		const journal = vault.getCaptureJournalState(meetingId)
		const journalIncomplete = journal.hasUnresolved || journal.hasPendingCalibration
		if (journalIncomplete && !job.acknowledgeUnresolved) {
			store.markNotesPendingRecovery(meetingId)
			this.opts.onFinalizeNotesResult?.(meetingId, {
				synthesized: false,
				pendingRecovery: true,
			})
			this.opts.onEmitTelemetry({
				kind: 'notes',
				status: 'fallback',
				label: journal.hasUnresolved
					? '存在待恢复录音区间 · 暂缓签发终版纪要'
					: '存在未收敛 Batch 精校区间 · 暂缓签发终版纪要',
				detail: journal.hasUnresolved
					? `${journal.unresolved.length} 段待恢复`
					: `${journal.pendingCalibration.length} 段待精校`,
				meetingId,
			})
			if (job.durationSec !== undefined) {
				vault.updateMeetingStatus(meetingId, {
					status: 'completed',
					durationSec: job.durationSec,
				})
			}
			return { notesReady: false, pendingRecovery: true }
		}

		const afterWs = vault.getMeeting(meetingId)
		if (!afterWs) {
			return { notesReady: false, pendingRecovery: true }
		}
		const beforeNotesRev = afterWs.notesRevision ?? 0
		const { notes, suggestedTitle, suggestedTagIds, synthesized } =
			await this.synthesizePostMeetingNotes(afterWs)

		if (this.states.get(meetingId)?.sessionPhase === 'discarded') {
			return { notesReady: false, pendingRecovery: true }
		}

		let finalNotesReady = false
		let finalPendingRecovery = !synthesized || journalIncomplete
		await this.opts.runWithWriteLock(meetingId, () => {
			if (this.states.get(meetingId)?.sessionPhase === 'discarded') return
			const committed = store.commitFinalPostMeetingNotes({
				meetingId,
				expectedNotesRevision: beforeNotesRev,
				notes,
				synthesized,
				pendingRecovery: !synthesized || journalIncomplete,
				suggestedTitle,
				suggestedTagIds,
			})
			finalNotesReady = committed.notesReady
			finalPendingRecovery = committed.pendingRecovery
			this.opts.onFinalizeNotesResult?.(meetingId, {
				synthesized: committed.applied ? synthesized : true,
				pendingRecovery: committed.pendingRecovery,
			})
			if (committed.applied) {
				this.opts.onEmitWs({
					type: 'notes_updated',
					meetingId,
					notes: committed.notes,
					...(committed.notesRevision !== undefined
						? { notesRevision: committed.notesRevision }
						: {}),
				})
				if (committed.workspace) {
					this.opts.onEmitWs({
						type: 'workspace_updated',
						meetingId,
						workspace: committed.workspace,
					})
				}
			}
		})

		if (job.durationSec !== undefined) {
			vault.updateMeetingStatus(meetingId, {
				status: 'completed',
				durationSec: job.durationSec,
			})
		}

		return {
			notesReady: finalNotesReady,
			pendingRecovery: finalPendingRecovery,
		}
	}

	async synthesizePostMeetingNotes(
		detail: MeetingDetail,
		focus?: string,
	): Promise<{
		notes: PostMeetingNotes
		suggestedTitle?: string
		suggestedTagIds: string[]
		synthesized: boolean
	}> {
		const vault = this.opts.timelineStore.vault
		const availableTags = vault.listTags()
		const fallbackChapters: MeetingChapter[] =
			detail.workspace.timelineNodes.length > 0
				? detail.workspace.timelineNodes.map((node, idx) => ({
						at: idx * 60,
						label: node.title,
					}))
				: [{ at: 0, label: '会议纪要总览' }]

		const fallback: PostMeetingNotes = {
			overview:
				detail.workspace.executiveSummary.overview ||
				detail.turns
					.slice(0, 3)
					.map((t) => t.text)
					.join(' ') ||
				`${detail.title} 会后纪要。`,
			decisions: [...detail.workspace.executiveSummary.decisions],
			actions: [...detail.workspace.executiveSummary.actions],
			risks: [],
			chapters: fallbackChapters,
		}

		if (detail.turns.length === 0 && detail.workspace.timelineNodes.length === 0) {
			return { notes: fallback, suggestedTagIds: [], synthesized: true }
		}

		const useLifecycleGateway = Boolean(this.opts.runWithApiCallLifecycle)
		const telemetryId = useLifecycleGateway
			? null
			: this.opts.onEmitTelemetry({
					kind: 'notes',
					status: 'running',
					label: '生成终版纪要…',
					meetingId: detail.id,
				})
		const t0 = this.opts.clock.perfNow()
		const locale = this.opts.getLocale()
		const notesSystemPrompt =
			locale === 'en'
				? 'Synthesize post-meeting notes from the provided meeting workspace and transcript. Use Pre-Meeting Attendees and Pre-Meeting Context for accurate spelling of names, roles, and domain terms, but only report decisions/actions/topics actually grounded in the meeting. Output strict JSON with keys: title (string, concise final meeting title 3-10 words reflecting the actual discussion), tags (string[], optional 0-3 tags chosen STRICTLY from Available Tags by exact name or id — never invent tags not in Available Tags), overview (string), decisions (string[]), actions (Array<{id:string,text:string,owner?:string,done:boolean}>), risks (string[]), chapters (Array<{at:number,label:string}>). Output all prose in concise, natural English while keeping proper nouns and identifiers verbatim.'
				: 'Synthesize post-meeting notes from the provided meeting workspace and transcript. Use Pre-Meeting Attendees and Pre-Meeting Context for accurate spelling of names, roles, and domain terms, but only report decisions/actions/topics actually grounded in the meeting. Output strict JSON with keys: title (string, concise final meeting title 6-24 chars reflecting the actual discussion), tags (string[], optional 0-3 tags chosen STRICTLY from Available Tags by exact name or id — never invent tags not in Available Tags), overview (string), decisions (string[]), actions (Array<{id:string,text:string,owner?:string,done:boolean}>), risks (string[]), chapters (Array<{at:number,label:string}>). Use Chinese while keeping technical identifiers verbatim.'
		const llm = this.opts.getLlm()
		const operation = focus?.trim() ? 'regenerate_notes' : 'synthesize_notes'
		const brief = this.opts.getPreMeetingBrief(detail, 2400)
		const userPrompt = [
			`Meeting: ${detail.title} (${detail.scene})`,
			`Scene Guidance: ${getSceneTemplate(detail.scene, locale).promptGuidance}`,
			...(focus?.trim() ? [`User Rewrite Focus: ${focus.trim()}`] : []),
			`Agenda: ${detail.agenda || 'N/A'}`,
			...(brief.attendeesBlock ? [`Pre-Meeting Attendees:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`Pre-Meeting Context:\n${brief.contextBlock}`] : []),
			`Available Tags: ${JSON.stringify(availableTags.map((t) => ({ id: t.id, name: t.name })))}`,
			`Entities: ${JSON.stringify(detail.workspace.entities)}`,
			`Live Executive Summary: ${JSON.stringify(detail.workspace.executiveSummary)}`,
			`Transcript:\n${compactTurnsForPrompt(detail.turns)}`,
		].join('\n\n')
		let llmUsage: LlmTokenUsage | undefined
		try {
			const sessionEpoch = this.states.get(detail.id)?.sessionEpoch ?? 0
			const hasValidNotesJson = (rawText: string): boolean => {
				const p = extractJsonObject(rawText)
				if (!p) return false
				return (
					(typeof p.overview === 'string' && p.overview.trim().length > 0) ||
					(Array.isArray(p.decisions) &&
						p.decisions.some((d) => typeof d === 'string' && d.trim().length > 0)) ||
					(Array.isArray(p.actions) &&
						p.actions.some(
							(a) =>
								Boolean(a && typeof a === 'object') &&
								typeof (a as Record<string, unknown>).text === 'string' &&
								String((a as Record<string, unknown>).text).trim().length > 0,
						)) ||
					(Array.isArray(p.risks) &&
						p.risks.some((r) => typeof r === 'string' && r.trim().length > 0)) ||
					(Array.isArray(p.chapters) &&
						p.chapters.some(
							(c) =>
								Boolean(c && typeof c === 'object') &&
								typeof (c as Record<string, unknown>).label === 'string' &&
								String((c as Record<string, unknown>).label).trim().length > 0,
						))
				)
			}
			const runLifecycle = this.opts.runWithApiCallLifecycle
			const invokeNotesLlm = () =>
				llm.generateText({
					systemPrompt: notesSystemPrompt,
					userPrompt,
					reasoningEffort: this.opts.getEffort(),
					onUsage: (u) => {
						llmUsage = u
					},
					...(runLifecycle && llm.supportsPhysicalCallHook
						? {
								onPhysicalCall: (callMeta, doReq) =>
									runLifecycle(
										{
											meetingId: detail.id,
											sessionEpoch,
											lane: 'llm',
											kind: 'notes',
											model: callMeta.model,
											label: '生成终版纪要…',
											formatResult: (rawText) =>
												typeof rawText === 'string' && hasValidNotesJson(rawText)
													? { status: 'ok', label: '终版纪要已生成' }
													: { status: 'fallback', label: '纪要兜底成稿' },
											formatError: (err) => ({
												status: 'fallback',
												label: '纪要生成失败（使用兜底稿）',
												detail: err instanceof Error ? err.message : undefined,
											}),
										},
										doReq,
									),
							}
						: {}),
				})
			const raw =
				runLifecycle && !llm.supportsPhysicalCallHook
					? await runLifecycle(
							{
								meetingId: detail.id,
								sessionEpoch,
								lane: 'llm',
								kind: 'notes',
								model: llm.modelName ?? llm.id,
								label: '生成终版纪要…',
								formatResult: (rawText) =>
									hasValidNotesJson(rawText)
										? { status: 'ok', label: '终版纪要已生成' }
										: { status: 'fallback', label: '纪要兜底成稿' },
								formatError: (err) => ({
									status: 'fallback',
									label: '纪要生成失败（使用兜底稿）',
									detail: err instanceof Error ? err.message : undefined,
								}),
							},
							invokeNotesLlm,
						)
					: await invokeNotesLlm()

			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			const parsed = extractJsonObject(raw)
			const parsedOverview =
				parsed && typeof parsed.overview === 'string' ? parsed.overview.trim() : ''
			const parsedDecisions =
				parsed && Array.isArray(parsed.decisions)
					? parsed.decisions
							.filter((d): d is string => typeof d === 'string')
							.map((d) => d.trim())
							.filter(Boolean)
					: []
			const parsedActions: Array<{ id?: string; text: string; owner?: string; done: boolean }> =
				parsed && Array.isArray(parsed.actions)
					? parsed.actions
							.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
							.filter((a) => typeof a.text === 'string' && a.text.trim().length > 0)
							.map((a) => ({
								...(typeof a.id === 'string' && a.id.trim() ? { id: a.id.trim() } : {}),
								text: String(a.text).trim(),
								owner: typeof a.owner === 'string' ? a.owner : undefined,
								done: Boolean(a.done),
							}))
					: []
			const parsedRisks =
				parsed && Array.isArray(parsed.risks)
					? parsed.risks
							.filter((r): r is string => typeof r === 'string')
							.map((r) => r.trim())
							.filter(Boolean)
					: []
			const parsedChapters: MeetingChapter[] =
				parsed && Array.isArray(parsed.chapters)
					? parsed.chapters
							.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
							.filter((c) => typeof c.label === 'string' && c.label.trim().length > 0)
							.map((c, idx) => ({
								at: typeof c.at === 'number' ? Math.max(0, Math.round(c.at)) : idx * 60,
								label: String(c.label).trim(),
							}))
							.sort((a, b) => a.at - b.at)
					: []
			const hasValidModelContent =
				Boolean(parsed) &&
				(parsedOverview.length > 0 ||
					parsedDecisions.length > 0 ||
					parsedActions.length > 0 ||
					parsedRisks.length > 0 ||
					parsedChapters.length > 0)
			if (!parsed || !hasValidModelContent) {
				if (telemetryId) {
					this.opts.onEmitTelemetry({
						id: telemetryId,
						kind: 'notes',
						status: 'fallback',
						label: '纪要兜底成稿',
						latencyMs,
						meetingId: detail.id,
					})
				}
				this.opts.onRecordUsage({
					meetingId: detail.id,
					category: 'llm_notes',
					operation,
					provider: llm.id,
					model: llm.modelName ?? llm.id,
					status: 'fallback',
					requestCount: llmUsage?.httpRequests ?? 1,
					inputTokens: llmUsage?.inputTokens ?? 0,
					outputTokens: llmUsage?.outputTokens ?? 0,
					cachedTokens: llmUsage?.cachedTokens ?? 0,
					tokenEstimated: llmUsage?.estimated ?? false,
					inputChars: notesSystemPrompt.length + userPrompt.length,
					outputChars: raw.length,
					latencyMs,
				})
				return { notes: fallback, suggestedTagIds: [], synthesized: false }
			}
			if (telemetryId) {
				this.opts.onEmitTelemetry({
					id: telemetryId,
					kind: 'notes',
					status: 'ok',
					label: '终版纪要已生成',
					latencyMs,
					meetingId: detail.id,
				})
			}
			this.opts.onRecordUsage({
				meetingId: detail.id,
				category: 'llm_notes',
				operation,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: notesSystemPrompt.length + userPrompt.length,
				outputChars: raw.length,
				latencyMs,
			})

			const suggestedTitle =
				typeof parsed.title === 'string' && parsed.title.trim()
					? parsed.title.trim().slice(0, 120)
					: undefined
			const suggestedTagIds: string[] = []
			if (Array.isArray(parsed.tags) && availableTags.length > 0) {
				for (const rawTag of parsed.tags) {
					if (typeof rawTag !== 'string') continue
					const clean = rawTag.trim().toLowerCase()
					if (!clean) continue
					const matched = availableTags.find(
						(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
					)
					if (matched && !suggestedTagIds.includes(matched.id)) {
						suggestedTagIds.push(matched.id)
					}
				}
			}

			const actions = reconcileSynthesizedActions(
				parsedActions.length > 0 ? parsedActions : fallback.actions,
				detail.notes.actions,
				detail.workspace.executiveSummary.actions,
				Boolean(detail.rosoProgress?.notesStale),
			)

			const notes: PostMeetingNotes = {
				overview: parsedOverview || fallback.overview,
				decisions: parsedDecisions.length > 0 ? parsedDecisions : fallback.decisions,
				actions,
				risks: parsedRisks.length > 0 ? parsedRisks : fallback.risks,
				chapters: parsedChapters.length > 0 ? parsedChapters : fallback.chapters,
			}

			return {
				notes,
				...(suggestedTitle ? { suggestedTitle } : {}),
				suggestedTagIds,
				synthesized: true,
			}
		} catch (err) {
			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			if (telemetryId) {
				this.opts.onEmitTelemetry({
					id: telemetryId,
					kind: 'notes',
					status: 'fallback',
					label: '纪要生成失败（使用兜底稿）',
					detail: err instanceof Error ? err.message : undefined,
					latencyMs,
					meetingId: detail.id,
				})
			}
			this.opts.onRecordUsage({
				meetingId: detail.id,
				category: 'llm_notes',
				operation,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: notesSystemPrompt.length + userPrompt.length,
				latencyMs,
			})
			return { notes: fallback, suggestedTagIds: [], synthesized: false }
		}
	}

	async runWorkspaceJob(
		meetingId: string,
		annotation?: UserAnnotation,
		options?: { forceConsolidation?: boolean },
	): Promise<void> {
		const store = this.opts.timelineStore
		const vault = store.vault

		const snap = await this.opts.runWithWriteLock(meetingId, () => {
			if (this.states.get(meetingId)?.sessionPhase === 'discarded') return null
			const detail = vault.getMeeting(meetingId)
			if (!detail) return null
			let activeAnnotation = annotation
			if (activeAnnotation) {
				const existingDbAnn = detail.annotations.find((a) => a.id === activeAnnotation!.id)
				if (existingDbAnn?.status === 'applied') {
					return null
				}
				activeAnnotation = store.markAnnotationRevising(meetingId, activeAnnotation)
				this.opts.onEmitWs({
					type: 'annotation_updated',
					meetingId,
					annotation: activeAnnotation,
				})
			}
			const progress = normalizeRosoProgress(detail.rosoProgress)
			const runMode: 'annotation' | 'consolidation' | 'incremental' = activeAnnotation
				? 'annotation'
				: shouldConsolidateRoso(progress, { force: options?.forceConsolidation })
					? 'consolidation'
					: 'incremental'
			const availableTags = vault.listTags().map((t) => ({ id: t.id, name: t.name }))
			const availableSeries = vault.listSeries().map((s) => ({ id: s.id, name: s.name }))
			const peopleDirectory = vault.listPeople()
			const brief = this.opts.getPreMeetingBrief(detail, 2800)
			const meetingHotwords = this.opts.buildMeetingHotwords(detail)
			return {
				detail,
				activeAnnotation,
				progress,
				runMode,
				availableTags,
				availableSeries,
				peopleDirectory,
				brief,
				meetingHotwords,
				startWorkspaceRev: detail.workspace.revision,
				startNotesRev: detail.notesRevision ?? 0,
				startMetaSnapshot: {
					title: detail.title,
					description: detail.description ?? '',
					seriesId: detail.seriesId ?? null,
					tagIdsKey: [...detail.tagIds].sort().join(','),
				},
			}
		})
		if (!snap) return

		const {
			detail,
			activeAnnotation,
			progress,
			runMode,
			availableTags,
			availableSeries,
			peopleDirectory,
			brief,
			meetingHotwords,
			startWorkspaceRev,
			startNotesRev,
			startMetaSnapshot,
		} = snap

		this.opts.onEmitWs({
			type: 'ai_status',
			meetingId,
			busy: true,
			label:
				runMode === 'annotation'
					? `Roso · 正在按批注修订 (${activeAnnotation?.targetId})`
					: runMode === 'consolidation'
						? 'Roso · 全面整理中'
						: 'Roso · 增量整理中',
			countdown: 0,
		})

		const workspace = structuredClone(detail.workspace)
		let notes = structuredClone(detail.notes)
		const stagedTurns = structuredClone(detail.turns)
		const snapshotTurnsById = new Map(detail.turns.map((t) => [t.id, t] as const))
		const stagedTextUpdates = new Map<
			string,
			{ id: string; text: string; translation?: string | null; refined?: boolean }
		>()
		const stagedSpeakerUpdates = new Map<string, { id: string; speaker: string }>()
		const stagedGlossaryAdds = new Set<string>()
		const stagedPersonLinks = new Set<string>()
		const stagedSpeakerOverrides: Array<{ track: AudioTrack; rawKey: string; display: string }> = []
		const stagedHotwords: string[] = []
		let stagedMetaPatch: {
			title?: string
			description?: string
			seriesId?: string | null
			tagIds?: string[]
		} | null = null
		let stagedAutoEndSuggestion: { reason: string; confidence: number } | null = null
		let workspaceTouched = false
		let notesTouched = false
		let lastWorkspaceFocusId: string | undefined
		let lastWorkspaceToolLabel: string | undefined
		let annotationResolved = false
		let annotationPersisted = false
		let stagedAnnotationSummary = ''

		const delta = selectDeltaTurnsForPrompt(detail.turns, progress)
		const outline = buildWorkspaceOutline(workspace)
		const autoEndSnap = this.opts.getAutoEndActivitySnapshot(meetingId)

		const promptSections = [
			`RUN_MODE: ${runMode.toUpperCase()}`,
			`MEETING_TITLE: ${detail.title}`,
			`MEETING_SCENE: ${detail.scene}`,
			`MEETING_DESCRIPTION: ${detail.description || '(none)'}`,
			`CURRENT_SERIES_ID: ${detail.seriesId ?? '(none)'}`,
			`AVAILABLE_SERIES: ${JSON.stringify(availableSeries)}`,
			`CURRENT_TAG_IDS: ${JSON.stringify(detail.tagIds)}`,
			`AVAILABLE_TAGS: ${JSON.stringify(availableTags)}`,
			`SCENE_TEMPLATE_GUIDANCE: ${getSceneTemplate(detail.scene, this.opts.getLocale()).promptGuidance}`,
			`AGENDA: ${detail.agenda || '(none)'}`,
			...(brief.attendeesBlock ? [`PRE_MEETING_ATTENDEES:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`PRE_MEETING_CONTEXT:\n${brief.contextBlock}`] : []),
			`MEETING_HOTWORDS: ${meetingHotwords.slice(0, 60).join(', ')}`,
			`ROSO_PROGRESS: ${JSON.stringify(progress)}`,
			...(this.opts.isSessionLiveAndUnpaused(meetingId)
				? [
						`AUDIO_SILENCE_SEC: ${Math.max(
							0,
							Math.floor(
								(this.opts.clock.now() -
									Math.max(
										autoEndSnap?.lastAudioActivityAtMs ?? this.opts.clock.now(),
										autoEndSnap?.lastTranscriptActivityAtMs ?? this.opts.clock.now(),
									)) /
									1000,
							),
						)}`,
					]
				: []),
			`WORKSPACE_OUTLINE_JSON:\n${JSON.stringify(outline)}`,
			`DELTA_TRANSCRIPT:\n${delta.promptText}`,
		]

		if (activeAnnotation) {
			promptSections.push(
				[
					'HIGH_PRIORITY_USER_ANNOTATION:',
					`ANNOTATION_ID=${activeAnnotation.id}`,
					`SCOPE=${activeAnnotation.scope}`,
					`TARGET=${activeAnnotation.targetId}`,
					`QUOTE=${JSON.stringify(activeAnnotation.quote)}`,
					`NOTE=${activeAnnotation.note}`,
					'GUIDANCE: If NOTE is a short name/acronym/term correction (e.g. fixing ASR misspelling like QUOTE="Exa" NOTE="Aether" or NOTE="LIFT" for "Lyft"), fix the spelling globally via replace_term_globally + upsert_entity(propagate=true, aliases=[wrong]) + update_meeting_hotwords([right]) without creating an action item. Always finish by calling resolve_annotation.',
				].join('\n'),
			)
		} else if (runMode === 'consolidation') {
			promptSections.push(
				'TASK: Consolidate workspace holistically using read_workspace_node/read_transcript on demand: merge consecutive fragmented timeline nodes on the same topic into cohesive 5–8 minute chapters (aim for ~8–14 nodes on a 45–60m meeting), deduplicate synonymous entities (reconciling PRE_MEETING_ATTENDEES aliases), deduplicate overlapping actions, refresh summary, and calibrate title/description/tagIds.',
			)
		} else {
			promptSections.push(
				'TASK: Incrementally process DELTA_TRANSCRIPT: append/update bullets in the latest timeline node while the same topic continues within ~6–8 minutes, and only create a NEW chronological append_timeline_node when the topic genuinely shifts or the latest node already spans >=6–8 minutes (never spawn a new node every minute), update entities without duplicates, and fill missing/default title, description, or tagIds without rewriting older nodes.',
			)
		}

		const jobTools: readonly LlmToolDefinition[] = WORKSPACE_TOOLS

		const executeTool = async (call: LlmToolCall): Promise<unknown> => {
			if (this.states.get(meetingId)?.sessionPhase === 'discarded') {
				return { ok: false, discarded: true }
			}
			const args = call.arguments
			let focusId: string | undefined

			if (call.name === 'read_workspace_node') {
				const nodeId = typeof args.nodeId === 'string' ? args.nodeId.trim() : ''
				const node = workspace.timelineNodes.find((n) => n.id === nodeId)
				return node ? { ok: true, node } : { ok: false, error: 'node_not_found' }
			}

			if (call.name === 'read_transcript') {
				const fromId = typeof args.fromId === 'string' ? args.fromId.trim() : ''
				const toId = typeof args.toId === 'string' ? args.toId.trim() : ''
				const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
				const limit = Math.min(
					20,
					Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 12),
				)
				let startIdx = 0
				if (fromId) {
					const idx = stagedTurns.findIndex((t) => t.id === fromId)
					if (idx >= 0) startIdx = idx
				}
				let endIdx = stagedTurns.length - 1
				if (toId) {
					const idx = stagedTurns.findIndex((t) => t.id === toId)
					if (idx >= startIdx) endIdx = idx
				}
				const sliced = stagedTurns
					.slice(startIdx, endIdx + 1)
					.filter(
						(t) =>
							!query ||
							t.text.toLowerCase().includes(query) ||
							t.speaker.toLowerCase().includes(query),
					)
					.slice(0, limit)
				return {
					totalTurns: stagedTurns.length,
					returned: sliced.length,
					turns: sliced.map((t) => ({ id: t.id, at: t.at, speaker: t.speaker, text: t.text })),
				}
			}

			if (call.name === 'update_meeting_meta') {
				const nextTitle =
					typeof args.title === 'string' && args.title.trim()
						? args.title.trim().slice(0, 120)
						: undefined
				const nextDescription =
					typeof args.description === 'string'
						? normalizeMeetingDescription(args.description)
						: undefined
				let nextTagIds: string[] | undefined
				if (Array.isArray(args.tagIds)) {
					const resolvedIds: string[] = []
					for (const raw of args.tagIds) {
						const clean = String(raw ?? '')
							.trim()
							.toLowerCase()
						if (!clean) continue
						const match = availableTags.find(
							(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
						)
						if (match && !resolvedIds.includes(match.id)) {
							resolvedIds.push(match.id)
						}
					}
					const currentTags = stagedMetaPatch?.tagIds ?? detail.tagIds
					nextTagIds =
						runMode === 'incremental' ? [...new Set([...currentTags, ...resolvedIds])] : resolvedIds
				}
				let nextSeriesId: string | null | undefined
				if (args.seriesId === null || args.seriesId === '') {
					nextSeriesId = null
				} else if (typeof args.seriesId === 'string' && args.seriesId.trim()) {
					const cleanSeries = args.seriesId.trim().toLowerCase()
					const matchedSeries = availableSeries.find(
						(s) => s.id.toLowerCase() === cleanSeries || s.name.toLowerCase() === cleanSeries,
					)
					if (matchedSeries) nextSeriesId = matchedSeries.id
				}
				stagedMetaPatch = {
					...(stagedMetaPatch ?? {}),
					...(nextTitle ? { title: nextTitle } : {}),
					...(nextDescription !== undefined ? { description: nextDescription } : {}),
					...(nextSeriesId !== undefined ? { seriesId: nextSeriesId } : {}),
					...(nextTagIds !== undefined ? { tagIds: nextTagIds } : {}),
				}
				return {
					ok: true,
					title: stagedMetaPatch.title ?? detail.title,
					description: stagedMetaPatch.description ?? detail.description,
					tagIds: stagedMetaPatch.tagIds ?? detail.tagIds,
				}
			}

			if (call.name === 'reassign_turn_speakers') {
				const rawToSpeaker = typeof args.toSpeaker === 'string' ? args.toSpeaker.trim() : ''
				if (!rawToSpeaker) return { ok: false, error: 'missing_target_speaker' }
				const dirMatched = matchPersonInDirectory(rawToSpeaker, peopleDirectory, detail.attendees)
				const resolvedRaw =
					dirMatched && !/^(?:我|Me)$/i.test(rawToSpeaker)
						? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawToSpeaker)
							? buildSpeakerDisplayForPerson(rawToSpeaker, dirMatched.name)
							: dirMatched.name
						: rawToSpeaker
				const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
				if (stagedTurns.length === 0) {
					if (dirMatched) stagedPersonLinks.add(dirMatched.id)
					return { ok: true, updatedCount: 0, targetSpeaker: targetDisplay }
				}

				const idSet = Array.isArray(args.turnIds)
					? new Set(
							args.turnIds
								.filter((v): v is string => typeof v === 'string')
								.map((v) => v.trim())
								.filter(Boolean),
						)
					: null
				const fromTurnId = typeof args.fromTurnId === 'string' ? args.fromTurnId.trim() : ''
				const toTurnId = typeof args.toTurnId === 'string' ? args.toTurnId.trim() : ''
				const fromIdx = fromTurnId ? stagedTurns.findIndex((t) => t.id === fromTurnId) : -1
				const toIdx = toTurnId ? stagedTurns.findIndex((t) => t.id === toTurnId) : -1
				const fromMs = typeof args.fromClock === 'string' ? parseClockToMs(args.fromClock) : null
				const toMs = typeof args.toClock === 'string' ? parseClockToMs(args.toClock) : null
				const fromSpeakerFilter =
					typeof args.fromSpeaker === 'string' ? args.fromSpeaker.trim().toLowerCase() : ''

				const hasRangeCriteria = Boolean(
					(idSet && idSet.size > 0) ||
					fromIdx >= 0 ||
					toIdx >= 0 ||
					fromMs !== null ||
					toMs !== null ||
					fromSpeakerFilter,
				)
				if (!hasRangeCriteria) {
					return { ok: false, error: 'missing_turn_selector' }
				}

				let updatedCount = 0
				let touchedTail = false
				let lastMatchedTurn: TranscriptTurn | null = null
				stagedTurns.forEach((turn, idx) => {
					if (idSet && idSet.size > 0 && !idSet.has(turn.id)) return
					if (fromIdx >= 0 && idx < fromIdx) return
					if (toIdx >= 0 && idx > toIdx) return
					if (fromMs !== null && turn.endMs < fromMs) return
					if (toMs !== null && turn.startMs > toMs) return
					if (fromSpeakerFilter) {
						const fullLower = turn.speaker.toLowerCase()
						const baseLower = turn.speaker
							.replace(/\s*\([^)]*\)\s*$/, '')
							.trim()
							.toLowerCase()
						if (
							fullLower !== fromSpeakerFilter &&
							baseLower !== fromSpeakerFilter &&
							!fullLower.includes(`(${fromSpeakerFilter})`)
						) {
							return
						}
					}
					lastMatchedTurn = turn
					if (idx === stagedTurns.length - 1) touchedTail = true
					if (turn.speaker === targetDisplay) return
					turn.speaker = targetDisplay
					stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: targetDisplay })
					updatedCount += 1
				})

				if (dirMatched) stagedPersonLinks.add(dirMatched.id)
				if (touchedTail && lastMatchedTurn) {
					const matchedTrack = (lastMatchedTurn as TranscriptTurn).track
					const rawKey =
						this.opts.getLastRawSpeaker(meetingId, matchedTrack) ||
						(lastMatchedTurn as TranscriptTurn).speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
					if (rawKey) {
						stagedSpeakerOverrides.push({ track: matchedTrack, rawKey, display: targetDisplay })
					}
				}
				return { ok: true, updatedCount, targetSpeaker: targetDisplay }
			}

			if (call.name === 'replace_term_globally') {
				const wrong = typeof args.wrong === 'string' ? args.wrong.trim() : ''
				const right = typeof args.right === 'string' ? args.right.trim() : ''
				if (!wrong || !right || wrong === right) {
					return { ok: false, error: 'invalid_term_replacement' }
				}

				let turnsUpdated = 0
				for (const t of stagedTurns) {
					const nextText = replaceTermsInText(t.text, [wrong], right)
					const nextTranslation = t.translation
						? replaceTermsInText(t.translation, [wrong], right)
						: undefined
					if (nextText !== t.text || nextTranslation !== t.translation) {
						t.text = nextText
						if (nextTranslation !== undefined) t.translation = nextTranslation
						const prev = stagedTextUpdates.get(t.id)
						stagedTextUpdates.set(t.id, {
							id: t.id,
							text: nextText,
							...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
							...(prev?.refined ? { refined: true } : {}),
						})
						turnsUpdated += 1
					}
				}
				if (args.addToGlossary !== false) {
					stagedGlossaryAdds.add(right)
				}

				const wsChangedByProp = propagateEntityInWorkspace(workspace, {
					canonicalName: right,
					oldNames: [wrong],
				})
				let entChanged = false
				for (const ent of workspace.entities) {
					const nextEntName = replaceTermsInText(ent.name, [wrong], right)
					const nextAliases = ent.aliases.map((a) =>
						a.trim().toLowerCase() === wrong.toLowerCase()
							? a
							: replaceTermsInText(a, [wrong], right),
					)
					if (nextEntName !== ent.name) {
						if (!nextAliases.some((a) => a.trim().toLowerCase() === wrong.toLowerCase())) {
							nextAliases.push(wrong)
						}
					}
					if (
						nextEntName !== ent.name ||
						nextAliases.length !== ent.aliases.length ||
						nextAliases.some((a, idx) => a !== ent.aliases[idx])
					) {
						ent.name = nextEntName
						ent.aliases = [...new Set(nextAliases)]
						entChanged = true
					}
				}
				const workspaceUpdated = wsChangedByProp || entChanged
				if (workspaceUpdated) {
					if (entChanged && !wsChangedByProp) workspace.revision += 1
					workspaceTouched = true
					lastWorkspaceToolLabel = `replace_term_globally(${wrong} -> ${right})`
				}

				let notesUpdated = false
				const hasNotesContent =
					Boolean(notes.overview) ||
					notes.decisions.length > 0 ||
					notes.actions.length > 0 ||
					notes.risks.length > 0
				if (hasNotesContent) {
					notesUpdated = propagateEntityInNotes(notes, {
						canonicalName: right,
						oldNames: [wrong],
					})
					if (notesUpdated) notesTouched = true
				}
				stagedHotwords.push(right)
				return { ok: true, wrong, right, turnsUpdated, workspaceUpdated, notesUpdated }
			}

			if (call.name === 'update_meeting_hotwords') {
				const rawTerms = Array.isArray(args.hotwords)
					? args.hotwords.filter((item): item is string => typeof item === 'string')
					: []
				stagedHotwords.push(...rawTerms)
				return { ok: true, count: rawTerms.length, activeCount: rawTerms.length }
			}

			if (call.name === 'suggest_end_meeting') {
				const rawReason = typeof args.reason === 'string' ? args.reason.trim() : ''
				const reason =
					rawReason ||
					(this.opts.getLocale() === 'en' ? 'Closing remarks detected' : '检测到会议告别与结束语义')
				const confidence = typeof args.confidence === 'number' ? args.confidence : 0.85
				if (!this.opts.isSessionLiveAndUnpaused(meetingId) || this.aiEndSilenceMs <= 0) {
					return { ok: false, skipped: 'not_live' }
				}
				if (confidence < 0.7) {
					return { ok: false, skipped: 'low_confidence' }
				}
				const now = this.opts.clock.now()
				const guardState = this.opts.getAutoEndActivitySnapshot(meetingId)
				const effectiveSeq = Math.max(
					this.opts.getActiveSessionTurnSeq(meetingId),
					guardState?.turnSeq ?? 0,
				)
				if (
					(guardState && now < guardState.cooldownUntilMs) ||
					(guardState && effectiveSeq <= guardState.dismissedTurnSeq) ||
					effectiveSeq === 0
				) {
					return { ok: false, skipped: 'cooldown_or_empty' }
				}
				if (guardState?.hasOpenPrompt || stagedAutoEndSuggestion) {
					return { ok: true, status: 'prompt_already_open' }
				}
				stagedAutoEndSuggestion = { reason, confidence }
				const lastActivity = guardState
					? Math.max(guardState.lastAudioActivityAtMs, guardState.lastTranscriptActivityAtMs)
					: now
				const silentMs = now - lastActivity
				if (silentMs >= this.aiEndSilenceMs) {
					return {
						ok: true,
						status: 'prompt_opened',
						countdownSec: Math.max(1, Math.ceil(this.aiAutoEndCountdownMs / 1000)),
					}
				}
				return { ok: true, status: 'waiting_for_silence' }
			}

			if (call.name === 'resolve_annotation') {
				const annId = String(args.annotationId || activeAnnotation?.id || '')
				const summary = typeof args.summary === 'string' ? args.summary : '已按批注完成修订'
				if (activeAnnotation && annId === activeAnnotation.id) {
					annotationResolved = true
					stagedAnnotationSummary = summary
				}
				return { ok: true }
			} else if (call.name === 'upsert_entity') {
				const applied = applyWorkspaceToolCall(workspace, call)
				focusId = applied.focusId
				const entity = applied.entity
				const replacedNames = applied.replacedNames ?? []
				const shouldPropagate =
					Boolean(entity) &&
					args.propagate !== false &&
					(replacedNames.length > 0 ||
						Boolean(entity?.speakerLabel && entity.kind === 'person') ||
						args.propagate === true)

				let turnsUpdated = 0
				let workspaceUpdated = false
				let notesUpdated = false

				if (entity && shouldPropagate) {
					workspaceUpdated = propagateEntityInWorkspace(workspace, {
						canonicalName: entity.name,
						oldNames: replacedNames,
						speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
					})
					const changedIds = new Set<string>()
					for (const turn of stagedTurns) {
						const nextText = replaceTermsInText(turn.text, replacedNames, entity.name)
						const nextTranslation = turn.translation
							? replaceTermsInText(turn.translation, replacedNames, entity.name)
							: undefined
						const nextSpeaker =
							entity.kind === 'person' && entity.speakerLabel
								? formatSpeakerWithEntities(turn.speaker, workspace.entities)
								: turn.speaker
						if (nextText !== turn.text || nextTranslation !== turn.translation) {
							turn.text = nextText
							if (nextTranslation !== undefined) turn.translation = nextTranslation
							const prev = stagedTextUpdates.get(turn.id)
							stagedTextUpdates.set(turn.id, {
								id: turn.id,
								text: nextText,
								...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
								...(prev?.refined ? { refined: true } : {}),
							})
							changedIds.add(turn.id)
						}
						if (nextSpeaker !== turn.speaker) {
							turn.speaker = nextSpeaker
							stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: nextSpeaker })
							changedIds.add(turn.id)
						}
					}
					turnsUpdated = changedIds.size
					if (args.addToGlossary !== false) {
						stagedGlossaryAdds.add(entity.name)
					}
					if (entity.kind === 'person' && entity.speakerLabel) {
						const dirMatched = matchPersonInDirectory(
							entity.name,
							peopleDirectory,
							detail.attendees,
						)
						if (dirMatched) stagedPersonLinks.add(dirMatched.id)
					}

					const hasNotesContent =
						Boolean(notes.overview) ||
						notes.decisions.length > 0 ||
						notes.actions.length > 0 ||
						notes.risks.length > 0
					if (hasNotesContent) {
						notesUpdated = propagateEntityInNotes(notes, {
							canonicalName: entity.name,
							oldNames: replacedNames,
							speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
						})
						if (notesUpdated) notesTouched = true
					}
				}

				workspaceTouched = true
				lastWorkspaceFocusId = focusId
				lastWorkspaceToolLabel = `${call.name}(${entity?.name ?? focusId ?? ''})`
				return {
					ok: true,
					revision: workspace.revision,
					entity,
					propagated: { turnsUpdated, workspaceUpdated, notesUpdated },
				}
			} else {
				focusId = applyWorkspaceToolCall(workspace, call).focusId
				if (
					call.name === 'update_executive_summary' &&
					(detail.status === 'completed' || activeAnnotation?.scope === 'notes')
				) {
					notes = {
						...notes,
						overview: workspace.executiveSummary.overview || notes.overview,
						decisions:
							workspace.executiveSummary.decisions.length > 0
								? [...workspace.executiveSummary.decisions]
								: notes.decisions,
						actions:
							workspace.executiveSummary.actions.length > 0
								? dedupeActionIds(workspace.executiveSummary.actions)
								: dedupeActionIds(notes.actions),
					}
					notesTouched = true
				}
			}

			workspaceTouched = true
			lastWorkspaceFocusId = focusId
			lastWorkspaceToolLabel = `${call.name}(${focusId ?? ''})`
			return { ok: true, revision: workspace.revision }
		}

		const commitStagedToStore = async (fallbackResultText?: string) => {
			await this.opts.runWithWriteLock(meetingId, () => {
				if (this.states.get(meetingId)?.sessionPhase === 'discarded') return
				const latest = vault.getMeeting(meetingId)
				if (!latest) return

				const nowIso = new Date(this.opts.clock.now()).toISOString()
				const latestPersistedProgress = normalizeRosoProgress(latest.rosoProgress)
				const ackedDirty = new Set(delta.sentDirtyTurnIds)
				const remainingDirty = (latestPersistedProgress.dirtyTurnIds ?? []).filter(
					(id) => !ackedDirty.has(id),
				)
				let nextProgress: RosoProgressState
				if (runMode === 'annotation') {
					const { dirtyTurnIds: _prevDirty, ...baseProg } = progress
					nextProgress = {
						...baseProg,
						annotationsSinceConsolidation: progress.annotationsSinceConsolidation + 1,
						lastRunAt: nowIso,
						...(latestPersistedProgress.dirtyTurnIds?.length
							? { dirtyTurnIds: latestPersistedProgress.dirtyTurnIds }
							: {}),
						...(latestPersistedProgress.notesStale ? { notesStale: true } : {}),
					}
				} else if (runMode === 'consolidation') {
					nextProgress = {
						lastProcessedTurnId: delta.processedThroughTurn?.id ?? progress.lastProcessedTurnId,
						lastProcessedTurnSeq: Math.max(
							progress.lastProcessedTurnSeq,
							delta.processedThroughSeq,
						),
						incrementalRunsSinceConsolidation: 0,
						turnsSinceConsolidation: 0,
						charsSinceConsolidation: 0,
						annotationsSinceConsolidation: 0,
						lastRunAt: nowIso,
						lastConsolidatedAt: nowIso,
						...(remainingDirty.length > 0 ? { dirtyTurnIds: remainingDirty } : {}),
						...(latestPersistedProgress.notesStale ? { notesStale: true } : {}),
					}
				} else {
					const { dirtyTurnIds: _prevDirty, ...baseProg } = progress
					nextProgress = {
						...baseProg,
						lastProcessedTurnId: delta.processedThroughTurn?.id ?? progress.lastProcessedTurnId,
						lastProcessedTurnSeq: Math.max(
							progress.lastProcessedTurnSeq,
							delta.processedThroughSeq,
						),
						incrementalRunsSinceConsolidation: progress.incrementalRunsSinceConsolidation + 1,
						turnsSinceConsolidation: progress.turnsSinceConsolidation + delta.deltaCount,
						charsSinceConsolidation: progress.charsSinceConsolidation + delta.deltaChars,
						lastRunAt: nowIso,
						...(remainingDirty.length > 0 ? { dirtyTurnIds: remainingDirty } : {}),
						...(latestPersistedProgress.notesStale ? { notesStale: true } : {}),
					}
				}

				const appliedAnnotation: UserAnnotation | null = activeAnnotation
					? {
							...activeAnnotation,
							status: 'applied',
							result: annotationResolved
								? stagedAnnotationSummary
								: fallbackResultText || '已完成修订',
						}
					: null

				const farewellForBus =
					stagedAutoEndSuggestion &&
					this.opts.isSessionLiveAndUnpaused(meetingId) &&
					this.aiEndSilenceMs > 0
						? { reason: stagedAutoEndSuggestion.reason }
						: null

				const committed = store.commitAtomicCrossAssetRevision({
					meetingId,
					source: runMode === 'annotation' ? 'user' : 'ai',
					fenceReason: 'annotation',
					requireAllStructuralCas: runMode === 'annotation',
					snapshotTurnsById,
					stagedSpeakerUpdates,
					stagedTextUpdates,
					stagedGlossaryAdds,
					stagedPersonLinks,
					stagedHotwords:
						stagedHotwords.length > 0
							? mergeMeetingHotwords(
									[
										stagedHotwords,
										extractAiHotwordsFromMetadata(vault.getMeetingSummary(meetingId)?.metadata),
									],
									60,
								)
							: [],
					stagedMetaPatch,
					expectedMetaSnapshot: stagedMetaPatch ? startMetaSnapshot : undefined,
					workspaceCommit: workspaceTouched
						? { workspace, expectedRevision: startWorkspaceRev }
						: null,
					notesCommit: notesTouched ? { notes, expectedRevision: startNotesRev } : null,
					appliedAnnotation,
					nextProgress,
					farewellSuggestion: farewellForBus,
					buildHotwordsForBroadcast: () =>
						this.opts.buildMeetingHotwords(vault.getMeeting(meetingId)),
				})

				if (!committed || committed.abortedByCasConflict) {
					return
				}

				if (committed.savedAnnotation) {
					annotationPersisted = true
				}

				if (committed.transcriptChanged || committed.glossaryAdds.length > 0) {
					this.opts.onEmitWs({
						type: 'transcript_updated',
						meetingId,
						turns: committed.persistedTurns,
						...(committed.glossaryAdds.length > 0 ? { glossaryAdds: committed.glossaryAdds } : {}),
					})
				}
				if (committed.peopleLinked) {
					this.opts.onEmitWs({ type: 'people_updated', people: vault.listPeople() })
				}
				if (stagedSpeakerOverrides.length > 0) {
					for (const ov of stagedSpeakerOverrides) {
						this.opts.applySessionSpeakerOverride(meetingId, ov.track, ov.rawKey, ov.display)
					}
				}
				if (committed.metaSummary) {
					this.opts.onEmitWs({ type: 'meeting_status', meeting: committed.metaSummary })
				}
				if (committed.hotwordsSummary) {
					this.opts.onEmitWs({ type: 'meeting_status', meeting: committed.hotwordsSummary })
				}
				if (committed.workspaceSaved) {
					this.opts.onEmitWs({
						type: 'workspace_updated',
						meetingId,
						workspace: structuredClone(workspace),
						...(lastWorkspaceFocusId ? { focusId: lastWorkspaceFocusId } : {}),
						...(lastWorkspaceToolLabel ? { toolLabel: lastWorkspaceToolLabel } : {}),
					})
				}
				if (committed.notesSaved) {
					this.opts.onEmitWs({
						type: 'notes_updated',
						meetingId,
						notes,
						...(committed.notesRevision !== undefined
							? { notesRevision: committed.notesRevision }
							: {}),
					})
				}

				if (!activeAnnotation) {
					this.opts.notifyAutoEndWorkspaceTickCompleted(meetingId)
				}
				if (farewellForBus) {
					this.opts.notifyAutoEndFarewellSuggestion(
						meetingId,
						farewellForBus.reason,
						this.opts.getActiveSessionTurnSeq(meetingId),
					)
				}
				if (committed.savedAnnotation) {
					this.opts.onEmitWs({
						type: 'annotation_updated',
						meetingId,
						annotation: committed.savedAnnotation,
					})
				}
			})
		}

		const useLifecycleGateway = Boolean(this.opts.runWithApiCallLifecycle)
		const runningLabel =
			runMode === 'annotation'
				? '批注修订中…'
				: runMode === 'consolidation'
					? '全面整理中…'
					: '增量整理中…'
		const doneLabel =
			runMode === 'annotation'
				? '批注修订完成'
				: runMode === 'consolidation'
					? '全面整理完成'
					: '增量整理完成'
		const startDetail = activeAnnotation ? activeAnnotation.targetId : `${delta.deltaCount} 条增量`
		const telemetryId = useLifecycleGateway
			? null
			: this.opts.onEmitTelemetry({
					kind: 'workspace',
					status: 'running',
					label: runningLabel,
					detail: startDetail,
					meetingId,
				})
		const t0 = this.opts.clock.perfNow()
		const llm = this.opts.getLlm()
		const systemPrompt = getWorkspaceSystemPrompt(this.opts.getLocale())
		const userPrompt = promptSections.join('\n\n')
		let llmUsage: LlmTokenUsage | undefined
		try {
			const sessionEpoch = this.states.get(meetingId)?.sessionEpoch ?? 0
			const runLifecycle = this.opts.runWithApiCallLifecycle
			const invokeWorkspaceLlm = () =>
				llm.generateWithTools({
					systemPrompt,
					userPrompt,
					tools: jobTools,
					reasoningEffort: this.opts.getEffort(),
					maxSteps: 8,
					executeTool,
					onUsage: (u) => {
						llmUsage = u
					},
					...(runLifecycle && llm.supportsPhysicalCallHook
						? {
								onPhysicalCall: (callMeta, doStep) =>
									runLifecycle(
										{
											meetingId,
											sessionEpoch,
											lane: 'llm',
											kind: 'workspace',
											model: callMeta.model,
											label: runningLabel,
											detail:
												callMeta.attempt > 0
													? `${startDetail} · step ${callMeta.step + 1} (retry ${callMeta.attempt})`
													: `${startDetail} · step ${callMeta.step + 1}`,
											formatResult: () => ({
												status: 'ok',
												label: doneLabel,
												detail: `step ${callMeta.step + 1}`,
											}),
											formatError: (err) => ({
												status: 'error',
												label: 'Workspace 编排失败',
												detail: err instanceof Error ? err.message : undefined,
											}),
										},
										doStep,
									),
							}
						: {}),
				})
			const res =
				runLifecycle && !llm.supportsPhysicalCallHook
					? await runLifecycle(
							{
								meetingId,
								sessionEpoch,
								lane: 'llm',
								kind: 'workspace',
								model: llm.modelName ?? llm.id,
								label: runningLabel,
								detail: startDetail,
								formatResult: (r) => ({
									status: 'ok',
									label: doneLabel,
									detail: `${r.toolCalls.length} 次工具调用`,
								}),
								formatError: (err) => ({
									status: 'error',
									label: 'Workspace 编排失败',
									detail: err instanceof Error ? err.message : undefined,
								}),
							},
							invokeWorkspaceLlm,
						)
					: await invokeWorkspaceLlm()
			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			if (telemetryId) {
				this.opts.onEmitTelemetry({
					id: telemetryId,
					kind: 'workspace',
					status: 'ok',
					label: doneLabel,
					detail: `${res.toolCalls.length} 次工具调用`,
					latencyMs,
					meetingId,
				})
			}
			this.opts.onRecordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: runMode,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				toolCalls: res.toolCalls.length,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				outputChars: res.text.length,
				latencyMs,
			})

			await commitStagedToStore(res.text)
		} catch (err) {
			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			// If an annotation already executed mutation tools + resolve_annotation before a trailing LLM 502,
			// commit the completed tool work atomically so database truth converges to `applied` / `resolved`.
			const hasCompletedAnnotationToolWork =
				Boolean(activeAnnotation) &&
				annotationResolved &&
				(workspaceTouched ||
					notesTouched ||
					stagedTextUpdates.size > 0 ||
					stagedSpeakerUpdates.size > 0 ||
					stagedMetaPatch !== null)
			if (hasCompletedAnnotationToolWork && !annotationPersisted) {
				try {
					await commitStagedToStore(stagedAnnotationSummary)
				} catch {
					// If commit itself fails (e.g. simulated crash), fall through to DB truth check
				}
			}

			if (telemetryId) {
				this.opts.onEmitTelemetry({
					id: telemetryId,
					kind: 'workspace',
					status: 'error',
					label: 'Workspace 编排失败',
					detail: err instanceof Error ? err.message : undefined,
					latencyMs,
					meetingId,
				})
			}
			this.opts.onRecordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: runMode,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				toolCalls: err instanceof LlmToolLoopError ? err.executedToolCalls : 0,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				latencyMs,
			})

			if (
				activeAnnotation &&
				!annotationPersisted &&
				this.states.get(meetingId)?.sessionPhase !== 'discarded'
			) {
				await this.opts.runWithWriteLock(meetingId, () => {
					if (this.states.get(meetingId)?.sessionPhase === 'discarded') return
					const currentDbAnn = vault
						.getMeeting(meetingId)
						?.annotations.find((a) => a.id === activeAnnotation.id)
					if (currentDbAnn?.status === 'applied') {
						annotationPersisted = true
						return
					}
					const failed: UserAnnotation = {
						...activeAnnotation,
						status: 'failed',
						result: err instanceof Error ? `修订失败：${err.message}` : '修订未完成',
					}
					const savedFailed = store.resolveAnnotationStatus(meetingId, failed, 'failed')
					this.opts.onEmitWs({ type: 'annotation_updated', meetingId, annotation: savedFailed })
				})
			}
		}
	}

	dispose(): void {
		this.disposed = true
		for (const unsub of this.unsubscribers) unsub()
		this.unsubscribers.length = 0
		for (const timer of this.periodicTimers.values()) {
			this.opts.clock.clearTimeout(timer)
		}
		this.periodicTimers.clear()
		this.states.clear()
		for (const waiters of this.finalNotesWaiters.values()) {
			for (const w of waiters) w({ notesReady: false, pendingRecovery: true })
		}
		this.finalNotesWaiters.clear()
	}
}
