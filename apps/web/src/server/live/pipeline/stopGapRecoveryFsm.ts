import { existsSync, statSync } from 'node:fs'
import { matchPersonInDirectory } from '../../../shared/peopleMatch.ts'
import type {
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	LiveWsEvent,
	TranscriptTurn,
	UsageEventInput,
	WorkspaceEntity,
} from '../../../shared/types.ts'
import { isAcousticSilenceFromPcm16 } from '../../compute/acousticSilence.ts'
import {
	extractAuthoritativeSentences,
	type PreviousAuthoritativeTurnState,
	planAuthoritativeWindow,
} from '../../compute/authoritativeWindowPlanner.ts'
import {
	type CalibrationTargetTurn,
	planBatchWindowCommit,
	ROOM_MIC_UNKNOWN_SPEAKER,
	type SeamTokenEvidence,
} from '../../compute/batchWindowPlanner.ts'
import type { Decision2Client, Decision2WindowVerdict } from '../../compute/decision2Client.ts'
import type { LiteralCleanupClient } from '../../compute/literalCleanup.ts'
import { readOpenWavSampleSliceAsync } from '../../compute/wavSlice.ts'
import {
	BatchSttError,
	isLoopbackLocalBatchProvider,
	type LiveBatchProvider,
} from '../../providers.ts'
import { type SampleSpan, TIMELINE_SAMPLE_RATE, type TimelineClip } from '../../timeline.ts'
import type { IncrementalWavWriter } from '../../wavWriter.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RunWithApiCallLifecycleFn } from '../gateway/telemetryWsGateway.ts'
import type { TimelineStore } from './timelineStore.ts'

export type StopGapRecoveryPhase =
	'idle' | 'recovering_local_live' | 'recovering_stop_gaps' | 'converged'

export type StopGapConvergedReason = 'all_clear' | 'provider_unavailable' | 'exhausted'

export interface StopGapRecoveryFsmState {
	readonly meetingId: string
	readonly sessionPhase: LiveSessionPhase
	readonly sessionEpoch: number
	readonly phase: StopGapRecoveryPhase
	readonly activeRunId: number | null
	readonly nextRunId: number
	readonly pendingLocalLive: boolean
	readonly pendingStopDrain: boolean
	readonly hasRemainingGaps: boolean
	readonly lastConvergedReason: StopGapConvergedReason | null
}

export type StopGapRecoveryFsmInput =
	| {
			type: 'session_phase_changed'
			sessionPhase: LiveSessionPhase
			sessionEpoch: number
	  }
	| {
			type: 'local_gap_recorded'
			sessionEpoch: number
	  }
	| {
			type: 'trigger_stop_recovery'
			sessionEpoch: number
	  }
	| {
			type: 'run_completed'
			runId: number
			mode: 'local_live' | 'stop_gaps'
			hasRemainingGaps: boolean
			reason: StopGapConvergedReason
	  }
	| {
			type: 'abort_policy_tightened'
	  }

export type StopGapRecoveryFsmEffect =
	| {
			type: 'start_local_live_run'
			runId: number
			sessionEpoch: number
	  }
	| {
			type: 'start_stop_gaps_run'
			runId: number
			sessionEpoch: number
	  }
	| {
			type: 'publish_recovery_converged'
			sessionEpoch: number
			hasRemainingGaps: boolean
			reason: StopGapConvergedReason
	  }
	| {
			type: 'abort_active_run'
			skipWaiterResolve?: boolean
	  }

export function createInitialStopGapRecoveryFsmState(meetingId: string): StopGapRecoveryFsmState {
	return {
		meetingId,
		sessionPhase: 'idle',
		sessionEpoch: 0,
		phase: 'idle',
		activeRunId: null,
		nextRunId: 1,
		pendingLocalLive: false,
		pendingStopDrain: false,
		hasRemainingGaps: false,
		lastConvergedReason: null,
	}
}

export function stepStopGapRecoveryFsm(
	state: StopGapRecoveryFsmState,
	input: StopGapRecoveryFsmInput,
	_nowMs: number,
): { state: StopGapRecoveryFsmState; effects: StopGapRecoveryFsmEffect[] } {
	switch (input.type) {
		case 'session_phase_changed': {
			const nextEpoch = input.sessionEpoch > 0 ? input.sessionEpoch : state.sessionEpoch
			if (input.sessionPhase === 'discarded') {
				const effects: StopGapRecoveryFsmEffect[] =
					state.activeRunId !== null ? [{ type: 'abort_active_run' }] : []
				return {
					state: {
						...state,
						sessionPhase: 'discarded',
						sessionEpoch: nextEpoch,
						phase: 'idle',
						activeRunId: null,
						pendingLocalLive: false,
						pendingStopDrain: false,
					},
					effects,
				}
			}

			if (input.sessionPhase === 'starting' || input.sessionPhase === 'recording') {
				return {
					state: {
						...state,
						sessionPhase: input.sessionPhase,
						sessionEpoch: nextEpoch,
						...(state.phase === 'converged' ? { phase: 'idle', lastConvergedReason: null } : {}),
					},
					effects: [],
				}
			}

			if (input.sessionPhase === 'draining') {
				if (state.activeRunId !== null) {
					if (state.phase === 'recovering_stop_gaps') {
						return {
							state: {
								...state,
								sessionPhase: 'draining',
								sessionEpoch: nextEpoch,
							},
							effects: [],
						}
					}
					return {
						state: {
							...state,
							sessionPhase: 'draining',
							sessionEpoch: nextEpoch,
							pendingStopDrain: true,
							pendingLocalLive: false,
						},
						effects: [],
					}
				}
				const runId = state.nextRunId
				return {
					state: {
						...state,
						sessionPhase: 'draining',
						sessionEpoch: nextEpoch,
						phase: 'recovering_stop_gaps',
						activeRunId: runId,
						nextRunId: runId + 1,
						pendingLocalLive: false,
						pendingStopDrain: false,
					},
					effects: [{ type: 'start_stop_gaps_run', runId, sessionEpoch: nextEpoch }],
				}
			}

			return {
				state: {
					...state,
					sessionPhase: input.sessionPhase,
					sessionEpoch: nextEpoch,
				},
				effects: [],
			}
		}

		case 'local_gap_recorded': {
			if (
				state.sessionPhase !== 'recording' &&
				state.sessionPhase !== 'sealing' &&
				state.sessionPhase !== 'paused'
			) {
				return { state, effects: [] }
			}
			const epoch = input.sessionEpoch > 0 ? input.sessionEpoch : state.sessionEpoch
			if (state.activeRunId !== null) {
				return {
					state: {
						...state,
						sessionEpoch: epoch,
						pendingLocalLive: true,
					},
					effects: [],
				}
			}
			const runId = state.nextRunId
			return {
				state: {
					...state,
					sessionEpoch: epoch,
					phase: 'recovering_local_live',
					activeRunId: runId,
					nextRunId: runId + 1,
					pendingLocalLive: false,
				},
				effects: [{ type: 'start_local_live_run', runId, sessionEpoch: epoch }],
			}
		}

		case 'trigger_stop_recovery': {
			if (state.sessionPhase === 'discarded') return { state, effects: [] }
			const epoch = input.sessionEpoch > 0 ? input.sessionEpoch : state.sessionEpoch
			if (state.activeRunId !== null) {
				if (state.phase === 'recovering_stop_gaps') return { state, effects: [] }
				return {
					state: {
						...state,
						sessionEpoch: epoch,
						pendingStopDrain: true,
						pendingLocalLive: false,
					},
					effects: [],
				}
			}
			const runId = state.nextRunId
			return {
				state: {
					...state,
					sessionEpoch: epoch,
					phase: 'recovering_stop_gaps',
					activeRunId: runId,
					nextRunId: runId + 1,
					pendingLocalLive: false,
					pendingStopDrain: false,
				},
				effects: [{ type: 'start_stop_gaps_run', runId, sessionEpoch: epoch }],
			}
		}

		case 'run_completed': {
			if (state.activeRunId === null || input.runId !== state.activeRunId) {
				return { state, effects: [] }
			}

			if (input.mode === 'local_live') {
				if (state.pendingStopDrain) {
					const nextId = state.nextRunId
					return {
						state: {
							...state,
							phase: 'recovering_stop_gaps',
							activeRunId: nextId,
							nextRunId: nextId + 1,
							pendingLocalLive: false,
							pendingStopDrain: false,
						},
						effects: [
							{ type: 'start_stop_gaps_run', runId: nextId, sessionEpoch: state.sessionEpoch },
						],
					}
				}
				if (
					state.pendingLocalLive &&
					(state.sessionPhase === 'recording' ||
						state.sessionPhase === 'sealing' ||
						state.sessionPhase === 'paused')
				) {
					const nextId = state.nextRunId
					return {
						state: {
							...state,
							phase: 'recovering_local_live',
							activeRunId: nextId,
							nextRunId: nextId + 1,
							pendingLocalLive: false,
						},
						effects: [
							{ type: 'start_local_live_run', runId: nextId, sessionEpoch: state.sessionEpoch },
						],
					}
				}
				return {
					state: {
						...state,
						phase: 'idle',
						activeRunId: null,
						pendingLocalLive: false,
					},
					effects: [],
				}
			}

			return {
				state: {
					...state,
					phase: 'converged',
					activeRunId: null,
					pendingLocalLive: false,
					pendingStopDrain: false,
					hasRemainingGaps: input.hasRemainingGaps,
					lastConvergedReason: input.reason,
				},
				effects: [
					{
						type: 'publish_recovery_converged',
						sessionEpoch: state.sessionEpoch,
						hasRemainingGaps: input.hasRemainingGaps,
						reason: input.reason,
					},
				],
			}
		}

		case 'abort_policy_tightened': {
			if (state.activeRunId === null) return { state, effects: [] }
			if (state.phase === 'recovering_stop_gaps') {
				return {
					state: {
						...state,
						phase: 'converged',
						activeRunId: null,
						pendingLocalLive: false,
						pendingStopDrain: false,
						hasRemainingGaps: true,
						lastConvergedReason: 'provider_unavailable',
					},
					effects: [
						{ type: 'abort_active_run', skipWaiterResolve: true },
						{
							type: 'publish_recovery_converged',
							sessionEpoch: state.sessionEpoch,
							hasRemainingGaps: true,
							reason: 'provider_unavailable',
						},
					],
				}
			}
			return {
				state: {
					...state,
					phase: 'idle',
					activeRunId: null,
					pendingLocalLive: false,
					pendingStopDrain: false,
				},
				effects: [{ type: 'abort_active_run' }],
			}
		}
	}
}

export interface StopGapRecoveryControllerOptions {
	readonly clock: ClockPort
	readonly pipelineBus: PipelineBus
	readonly timelineStore: TimelineStore
	readonly batchDeadlineMs?: number
	readonly retryDelayMs?: number
	readonly resolveEffectiveDestinationPolicy: (meetingId: string) => AudioDestinationPolicy
	readonly resolveBatchProvider: (
		meetingId: string,
		destinationPolicy: AudioDestinationPolicy,
	) => LiveBatchProvider | null
	readonly getDecision2Client?: () => Decision2Client | null
	readonly getLiteralCleanupClient?: () => LiteralCleanupClient | null
	readonly getLiveWavWriter?: (meetingId: string, track: AudioTrack) => IncrementalWavWriter | null
	readonly buildMeetingHotwords: (meetingId: string) => string[]
	readonly resolveEffectiveSpeaker: (
		meetingId: string,
		track: AudioTrack,
		rawSpeaker: string,
		entities: readonly WorkspaceEntity[],
	) => string
	readonly awaitLiveCalibrationCancelled?: (meetingId: string) => Promise<void>
	readonly runWithApiCallLifecycle?: RunWithApiCallLifecycleFn
	readonly onEmitWs?: (event: LiveWsEvent) => void
	readonly onEmitTelemetry?: (
		entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string },
	) => string
	readonly onRecordUsage?: (input: UsageEventInput) => void
}

function makeAcousticSilenceChecker(wavBuffer: Buffer, sendLo: number) {
	const pcmSamples = Math.max(0, Math.floor((wavBuffer.byteLength - 44) / 2))
	const pcmView = new Int16Array(pcmSamples)
	for (let i = 0; i < pcmSamples; i++) {
		pcmView[i] = wavBuffer.readInt16LE(44 + i * 2)
	}
	return (lo: number, hi: number): boolean => {
		const relLo = Math.max(0, Math.min(pcmSamples, Math.round(lo - sendLo)))
		const relHi = Math.max(relLo, Math.min(pcmSamples, Math.round(hi - sendLo)))
		if (relHi <= relLo) return true
		return isAcousticSilenceFromPcm16(pcmView.subarray(relLo, relHi), {
			mode: 'post_empty_asr',
		})
	}
}

export class StopGapRecoveryController {
	private readonly opts: StopGapRecoveryControllerOptions
	private readonly batchDeadlineMs: number
	private readonly retryDelayMs: number
	private readonly states = new Map<string, StopGapRecoveryFsmState>()
	private readonly activeAborts = new Map<string, AbortController>()
	private readonly activePromises = new Map<string, Promise<void>>()
	private readonly activeRunIsLoopbackLocal = new Map<string, boolean>()
	private readonly stopWaiters = new Map<
		string,
		Array<(res: { hasRemainingGaps: boolean; reason: StopGapConvergedReason }) => void>
	>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: StopGapRecoveryControllerOptions) {
		this.opts = options
		this.batchDeadlineMs = Math.max(500, options.batchDeadlineMs ?? 20_000)
		this.retryDelayMs = Math.max(10, options.retryDelayMs ?? 120)

		const mailboxOpts = {
			kind: 'persistent' as const,
			capacity: 64,
			rehydrateLowWatermark: 32,
		}

		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'session.phase_changed',
				'StopGapRecoveryFSM',
				(ev) => {
					this.dispatch(ev.meetingId, {
						type: 'session_phase_changed',
						sessionPhase: ev.payload.phase,
						sessionEpoch: ev.sessionEpoch,
					})
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'window.settled',
				'StopGapRecoveryFSM',
				(_ev) => {
					// Observed per topology manifest; settled windows require no gap recovery
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'gap.recorded',
				'StopGapRecoveryFSM',
				(ev) => {
					if (ev.payload.destinationPolicy === 'local_only') {
						this.dispatch(ev.meetingId, {
							type: 'local_gap_recorded',
							sessionEpoch: ev.sessionEpoch,
						})
					}
				},
				mailboxOpts,
			),
		)
	}

	getState(meetingId: string): StopGapRecoveryFsmState | undefined {
		return this.states.get(meetingId)
	}

	awaitActiveRun(meetingId: string): Promise<void> {
		return this.activePromises.get(meetingId) ?? Promise.resolve()
	}

	enforceLocalOnlyPolicy(meetingId: string): void {
		const st = this.states.get(meetingId)
		if (!st || st.activeRunId === null) return
		// Idempotent when active run is already verified loopback-local (e.g. local Kiwy).
		if (this.activeRunIsLoopbackLocal.get(meetingId) === true) return
		// Dispatch full FSM abort so activeRunId clears, stopWaiters resolve cleanly (no deadlock),
		// and recovery converges to pending_recovery under the tightened local_only policy.
		this.dispatch(meetingId, { type: 'abort_policy_tightened' })
	}

	runStopRecoveryAndWait(
		meetingId: string,
		sessionEpoch: number,
	): Promise<{ hasRemainingGaps: boolean; reason: StopGapConvergedReason }> {
		const cur = this.states.get(meetingId)
		if (cur?.phase === 'converged' && cur.sessionEpoch === sessionEpoch && !cur.hasRemainingGaps) {
			return Promise.resolve({
				hasRemainingGaps: cur.hasRemainingGaps,
				reason: cur.lastConvergedReason ?? 'all_clear',
			})
		}
		return new Promise((resolve) => {
			const list = this.stopWaiters.get(meetingId) ?? []
			list.push(resolve)
			this.stopWaiters.set(meetingId, list)
			this.dispatch(meetingId, {
				type: 'trigger_stop_recovery',
				sessionEpoch,
			})
		})
	}

	rehydrateFromStore(
		meetingId: string,
		sessionEpoch: number,
		trigger: 'boot' | 'draining' | 'mailbox_overflow',
	): void {
		const journal = this.opts.timelineStore.vault.getCaptureJournalState(meetingId)
		if (!journal.hasUnresolved && !journal.hasPendingCalibration) {
			if (trigger === 'draining') {
				this.dispatch(meetingId, { type: 'trigger_stop_recovery', sessionEpoch })
			}
			return
		}
		const st = this.states.get(meetingId)
		const isLivePhase =
			st &&
			(st.sessionPhase === 'recording' ||
				st.sessionPhase === 'sealing' ||
				st.sessionPhase === 'paused')
		if (isLivePhase) {
			if (journal.unresolved.some((u) => u.destinationPolicy === 'local_only')) {
				this.dispatch(meetingId, { type: 'local_gap_recorded', sessionEpoch })
			}
			return
		}
		this.dispatch(meetingId, { type: 'trigger_stop_recovery', sessionEpoch })
	}

	private dispatch(meetingId: string, input: StopGapRecoveryFsmInput): void {
		const prev = this.states.get(meetingId) ?? createInitialStopGapRecoveryFsmState(meetingId)
		const res = stepStopGapRecoveryFsm(prev, input, this.opts.clock.now())
		this.states.set(meetingId, res.state)

		for (const eff of res.effects) {
			if (eff.type === 'abort_active_run') {
				this.activeAborts.get(meetingId)?.abort()
				this.activeAborts.delete(meetingId)
				this.activeRunIsLoopbackLocal.delete(meetingId)
				if (!eff.skipWaiterResolve) {
					const waiters = this.stopWaiters.get(meetingId)
					if (waiters) {
						this.stopWaiters.delete(meetingId)
						for (const w of waiters) {
							w({ hasRemainingGaps: true, reason: 'exhausted' })
						}
					}
				}
			} else if (eff.type === 'start_local_live_run') {
				const p = this.executeRun(meetingId, eff.runId, eff.sessionEpoch, 'local_live')
					.catch(() => {
						this.dispatch(meetingId, {
							type: 'run_completed',
							runId: eff.runId,
							mode: 'local_live',
							hasRemainingGaps: true,
							reason: 'exhausted',
						})
					})
					.finally(() => {
						if (this.activePromises.get(meetingId) === p) {
							this.activePromises.delete(meetingId)
						}
					})
				this.activePromises.set(meetingId, p)
			} else if (eff.type === 'start_stop_gaps_run') {
				const p = this.executeRun(meetingId, eff.runId, eff.sessionEpoch, 'stop_gaps')
					.catch(() => {
						this.dispatch(meetingId, {
							type: 'run_completed',
							runId: eff.runId,
							mode: 'stop_gaps',
							hasRemainingGaps: true,
							reason: 'exhausted',
						})
					})
					.finally(() => {
						if (this.activePromises.get(meetingId) === p) {
							this.activePromises.delete(meetingId)
						}
					})
				this.activePromises.set(meetingId, p)
			} else if (eff.type === 'publish_recovery_converged') {
				this.opts.pipelineBus.publish(
					{
						meetingId,
						sessionEpoch: eff.sessionEpoch,
						type: 'recovery.converged',
						payload: {
							hasRemainingGaps: eff.hasRemainingGaps,
							reason: eff.reason,
						},
					},
					'StopGapRecoveryFSM',
				)
				const waiters = this.stopWaiters.get(meetingId)
				if (waiters) {
					this.stopWaiters.delete(meetingId)
					for (const w of waiters) {
						w({ hasRemainingGaps: eff.hasRemainingGaps, reason: eff.reason })
					}
				}
			}
		}
	}

	private waitClockDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (signal?.aborted) {
				resolve()
				return
			}
			let timer: ClockTimerHandle | null = null
			const onAbort = () => {
				this.opts.clock.clearTimeout(timer)
				resolve()
			}
			signal?.addEventListener('abort', onAbort, { once: true })
			timer = this.opts.clock.setTimeout(() => {
				signal?.removeEventListener('abort', onAbort)
				resolve()
			}, delayMs)
		})
	}

	private async executeRun(
		meetingId: string,
		runId: number,
		sessionEpoch: number,
		mode: 'local_live' | 'stop_gaps',
	): Promise<void> {
		const controller = new AbortController()
		this.activeAborts.set(meetingId, controller)
		const store = this.opts.timelineStore
		const vault = store.vault
		const isAborted = () => {
			const cur = this.states.get(meetingId)
			return (
				controller.signal.aborted ||
				!cur ||
				cur.sessionPhase === 'discarded' ||
				cur.activeRunId !== runId
			)
		}

		let providerMissing = false
		try {
			if (mode === 'stop_gaps' && this.opts.awaitLiveCalibrationCancelled) {
				await this.opts.awaitLiveCalibrationCancelled(meetingId)
			}
			if (isAborted()) return

			const journalState = vault.getCaptureJournalState(meetingId)
			if (
				!journalState.hasUnresolved &&
				(mode === 'local_live' || !journalState.hasPendingCalibration)
			) {
				this.dispatch(meetingId, {
					type: 'run_completed',
					runId,
					mode,
					hasRemainingGaps: false,
					reason: 'all_clear',
				})
				return
			}

			const detail = vault.getMeeting(meetingId)
			if (!detail) {
				this.dispatch(meetingId, {
					type: 'run_completed',
					runId,
					mode,
					hasRemainingGaps: false,
					reason: 'all_clear',
				})
				return
			}

			const destinationPolicy: AudioDestinationPolicy =
				mode === 'local_live' || journalState.hasLocalOnlyPolicy
					? 'local_only'
					: this.opts.resolveEffectiveDestinationPolicy(meetingId)
			const provider = this.opts.resolveBatchProvider(meetingId, destinationPolicy)
			const isLoopbackLocal = isLoopbackLocalBatchProvider(provider)

			if (
				!provider ||
				(destinationPolicy === 'local_only' && !isLoopbackLocal) ||
				(mode === 'local_live' && !isLoopbackLocal)
			) {
				providerMissing = true
				const afterNoProvider = vault.getCaptureJournalState(meetingId)
				this.dispatch(meetingId, {
					type: 'run_completed',
					runId,
					mode,
					hasRemainingGaps:
						afterNoProvider.hasUnresolved ||
						(mode === 'stop_gaps' && afterNoProvider.hasPendingCalibration),
					reason: 'provider_unavailable',
				})
				return
			}

			const isLocalProvider = isLoopbackLocalBatchProvider(provider)
			this.activeRunIsLoopbackLocal.set(meetingId, isLocalProvider)
			const useLifecycleGateway = Boolean(this.opts.runWithApiCallLifecycle)
			const hotwords = this.opts.buildMeetingHotwords(meetingId)
			let mutated = false
			const updatedTurnsForRefresh: TranscriptTurn[] = []

			// Infer single unambiguous remote speaker for recovered gaps
			const distinctNamedRemoteSpeakers = [
				...new Set(
					detail.turns
						.filter(
							(t) =>
								t.track === 'remote' &&
								t.speaker.trim().length > 0 &&
								!/^(?:远端(?:-\d+)?|remote(?:-\d+)?|未知|未识别|unknown)$/i.test(t.speaker.trim()),
						)
						.map((t) => t.speaker.trim()),
				),
			]
			const singleAttendeeName = (() => {
				const people = vault.listPeople()
				const micSpeakers = new Set(
					detail.turns.filter((t) => t.track === 'mic').map((t) => t.speaker.trim().toLowerCase()),
				)
				const remoteAttendees = (detail.attendees ?? [])
					.map((a) => {
						const matched = matchPersonInDirectory(a.name, people)
						const resolved = (matched?.name ?? a.name).trim()
						if (!resolved || /^(?:我|me)$/i.test(resolved)) return null
						if (micSpeakers.has(resolved.toLowerCase())) return null
						return resolved
					})
					.filter((n): n is string => Boolean(n))
				const unique = [...new Set(remoteAttendees)]
				return unique.length === 1 ? unique[0]! : null
			})()
			const inferredRemoteFallbackSpeaker =
				distinctNamedRemoteSpeakers.length === 1
					? distinctNamedRemoteSpeakers[0]!
					: singleAttendeeName
						? `远端-1 (${singleAttendeeName})`
						: null

			const resolveRecoverySpeaker = ({
				track,
				voice,
				speakerOverride,
			}: {
				track: AudioTrack
				voice: string | null
				speakerOverride?: string
			}) => {
				const isRoomMic = track === 'mic' && detail.mode === 'mic'
				const rawLabel =
					speakerOverride?.trim() ||
					voice?.trim() ||
					(isRoomMic ? ROOM_MIC_UNKNOWN_SPEAKER : track === 'mic' ? '我' : '远端')
				if (
					track === 'remote' &&
					inferredRemoteFallbackSpeaker &&
					/^(?:远端(?:-\d+)?|remote(?:-\d+)?)$/i.test(rawLabel)
				) {
					return this.opts.resolveEffectiveSpeaker(
						meetingId,
						track,
						inferredRemoteFallbackSpeaker,
						detail.workspace.entities,
					)
				}
				return this.opts.resolveEffectiveSpeaker(
					meetingId,
					track,
					rawLabel,
					detail.workspace.entities,
				)
			}

			// 1. Recover unresolved capture gaps
			for (const gap of journalState.unresolved) {
				if (isAborted()) return
				if (gap.hiSample <= gap.loSample) continue
				if (mode === 'local_live' && gap.destinationPolicy !== 'local_only') continue
				if (gap.destinationPolicy === 'local_only' && !isLoopbackLocal) {
					providerMissing = true
					continue
				}

				const windowKey = {
					track: gap.track,
					region: gap.region,
					loSample: gap.loSample,
					hiSample: gap.hiSample,
				}
				if (!store.tryClaimJournalWindow(meetingId, windowKey, 'stop_gap_recovery')) {
					continue
				}

				try {
					const wavPath = vault.audioPath(detail.dirName, gap.track)
					if (!existsSync(wavPath)) continue
					const liveWriter = this.opts.getLiveWavWriter?.(meetingId, gap.track) ?? null
					const wavSize = statSync(wavPath).size
					const diskSamples = Math.max(0, Math.floor((wavSize - 44) / 2))
					const totalSamples = Math.max(diskSamples, liveWriter?.samplesWritten ?? 0)
					const clampedHi = Math.min(totalSamples, gap.hiSample)
					if (clampedHi <= gap.loSample) continue

					const desiredSendLo = Math.max(0, gap.loSample - TIMELINE_SAMPLE_RATE)
					const sendLo =
						!isLocalProvider &&
						!store.isCloudAudioAllowed(meetingId, {
							track: gap.track,
							loSample: desiredSendLo,
							hiSample: clampedHi,
							requirePositiveJournal: true,
							allowUnresolvedRecovery: true,
						})
							? gap.loSample
							: desiredSendLo
					if (
						!isLocalProvider &&
						!store.isCloudAudioAllowed(meetingId, {
							track: gap.track,
							loSample: sendLo,
							hiSample: clampedHi,
							requirePositiveJournal: true,
							allowUnresolvedRecovery: true,
						})
					) {
						continue
					}

					const gapSpanLabel = `${((clampedHi - gap.loSample) / TIMELINE_SAMPLE_RATE).toFixed(1)}s`
					const telemetryId = useLifecycleGateway
						? null
						: this.opts.onEmitTelemetry?.({
								kind: 'batch',
								status: 'running',
								label:
									mode === 'local_live'
										? `本地 Kiwy 转写 (${gap.track === 'mic' ? '我' : '远端'})`
										: `停录自动补录 (${gap.track === 'mic' ? '我' : '远端'})`,
								detail: gapSpanLabel,
								model: provider.modelName ?? provider.id,
								meetingId,
							})
					const t0 = this.opts.clock.perfNow()
					let telemetryClosed = useLifecycleGateway
					const closeTel = (status: 'ok' | 'error', label: string, detailText?: string) => {
						if (telemetryClosed) return
						telemetryClosed = true
						this.opts.onEmitTelemetry?.({
							...(telemetryId ? { id: telemetryId } : {}),
							kind: 'batch',
							status,
							label,
							detail: detailText,
							latencyMs: Math.max(0, Math.round(this.opts.clock.perfNow() - t0)),
							model: provider.modelName ?? provider.id,
							meetingId,
						})
					}

					try {
						const slice = await readOpenWavSampleSliceAsync({
							filePath: wavPath,
							loSample: sendLo,
							hiSample: clampedHi,
							publishedSamples: totalSamples,
						})
						if (isAborted()) {
							closeTel('ok', `补录已中止 (${gap.track === 'mic' ? '我' : '远端'})`, '会话已重置')
							return
						}
						const isAcousticSilence = makeAcousticSilenceChecker(slice.wavBuffer, sendLo)
						const maxAttempts = mode === 'local_live' ? 2 : 3
						let res: Awaited<ReturnType<typeof provider.transcribeBuffer>> | null = null
						let lastGapErr: unknown = null

						for (let attempt = 0; attempt < maxAttempts; attempt++) {
							if (isAborted()) break
							if (
								!isLocalProvider &&
								(this.opts.resolveEffectiveDestinationPolicy(meetingId) === 'local_only' ||
									!store.isCloudAudioAllowed(meetingId, {
										track: gap.track,
										loSample: sendLo,
										hiSample: clampedHi,
										requirePositiveJournal: true,
										allowUnresolvedRecovery: true,
									}))
							) {
								lastGapErr = new BatchSttError('aborted', 'CLOUD_AUDIO_DENIED')
								break
							}
							const attemptAbort = new AbortController()
							const onOuterAbort = () => attemptAbort.abort()
							controller.signal.addEventListener('abort', onOuterAbort, { once: true })
							let attemptTimedOut = false
							const timer = this.opts.clock.setTimeout(() => {
								attemptTimedOut = true
								attemptAbort.abort()
							}, this.batchDeadlineMs)
							try {
								const invokeGapBatch = async () => {
									const raw = await new Promise<
										Awaited<ReturnType<typeof provider.transcribeBuffer>>
									>((resolve, reject) => {
										const onAbort = () =>
											reject(
												new BatchSttError('aborted', 'Gap recovery request aborted or timed out'),
											)
										if (attemptAbort.signal.aborted || isAborted()) {
											onAbort()
											return
										}
										attemptAbort.signal.addEventListener('abort', onAbort, { once: true })
										provider
											.transcribeBuffer({
												audioBuffer: slice.wavBuffer,
												mimeType: 'audio/wav',
												hotwords,
												enableDiarization: gap.track === 'remote' || detail.mode === 'mic',
												timeoutMs: this.batchDeadlineMs,
												signal: attemptAbort.signal,
												audioMeta: {
													meetingId,
													track: gap.track,
													loSample: sendLo,
													hiSample: clampedHi,
													purpose: 'stop_gap_recovery',
												},
											})
											.then(
												(val) => {
													attemptAbort.signal.removeEventListener('abort', onAbort)
													if (attemptTimedOut || attemptAbort.signal.aborted || isAborted()) {
														reject(
															new BatchSttError(
																'aborted',
																'Gap recovery request aborted or timed out',
															),
														)
													} else {
														resolve(val)
													}
												},
												(err) => {
													attemptAbort.signal.removeEventListener('abort', onAbort)
													reject(err)
												},
											)
									})
									return raw
								}
								const rawRes = this.opts.runWithApiCallLifecycle
									? await this.opts.runWithApiCallLifecycle(
											{
												meetingId,
												sessionEpoch,
												lane: 'batch',
												kind: 'batch',
												model: provider.modelName ?? provider.id,
												label:
													mode === 'local_live'
														? `本地 Kiwy 转写 (${gap.track === 'mic' ? '我' : '远端'})`
														: `停录自动补录 (${gap.track === 'mic' ? '我' : '远端'})`,
												detail: gapSpanLabel,
												signal: attemptAbort.signal,
												formatResult: () => ({
													status: 'ok',
													label: `补录完成 (${gap.track === 'mic' ? '我' : '远端'})`,
													detail: gapSpanLabel,
												}),
												formatError: (err) => ({
													status:
														attemptAbort.signal.aborted ||
														(err instanceof BatchSttError && err.kind === 'aborted')
															? 'fallback'
															: 'error',
													label:
														attemptAbort.signal.aborted ||
														(err instanceof BatchSttError && err.kind === 'aborted')
															? `补录已中止 (${gap.track === 'mic' ? '我' : '远端'})`
															: `补录失败 (${gap.track === 'mic' ? '我' : '远端'})`,
													detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
												}),
											},
											invokeGapBatch,
										)
									: await invokeGapBatch()
								res = rawRes
								break
							} catch (err) {
								lastGapErr = err
								const nonRetryable =
									err instanceof BatchSttError &&
									(err.kind === 'auth' ||
										err.kind === 'invalid_input' ||
										err.kind === 'rate_limited' ||
										err.kind === 'aborted')
								if (nonRetryable || attempt + 1 >= maxAttempts || isAborted()) break
								await this.waitClockDelay(this.retryDelayMs, controller.signal)
							} finally {
								this.opts.clock.clearTimeout(timer)
								controller.signal.removeEventListener('abort', onOuterAbort)
							}
						}

						if (!res) {
							throw lastGapErr ?? new Error('Gap recovery failed')
						}
						if (isAborted()) {
							closeTel('ok', `补录已中止 (${gap.track === 'mic' ? '我' : '远端'})`, '会话已重置')
							return
						}

						const planned = planBatchWindowCommit({
							track: gap.track,
							mode: detail.mode,
							region: gap.region,
							sendLo,
							watermark: gap.loSample,
							probeEnd: clampedHi,
							phrases: res.phrases,
							timingMode: res.timingMode,
							diarSnapshot: null,
							diarEnabledForTrack: false,
							committedSuffix: [],
							heldHead: [],
							forceCut: true,
							isEndFlush: true,
							isAcousticSilence,
						})
						const resolvedHi = Math.min(clampedHi, Math.max(gap.loSample, planned.nextWatermark))
						if (
							planned.outcome === 'committed' &&
							planned.blocks.length > 0 &&
							resolvedHi > gap.loSample
						) {
							const committed = store.commitRecoveredGapWindow({
								meetingId,
								sessionEpoch,
								track: gap.track,
								region: gap.region,
								gapLoSample: gap.loSample,
								gapHiSample: gap.hiSample,
								resolvedHiSample: resolvedHi,
								destinationPolicy: gap.destinationPolicy,
								owner: mode === 'local_live' ? 'local_kiwy' : 'batch_backfill',
								outcome: 'committed',
								plans: planned.blocks,
								resolveSpeaker: resolveRecoverySpeaker,
								deferDerived: mode === 'local_live',
							})
							updatedTurnsForRefresh.push(...committed.committedTurns)
							mutated = true
						} else if (planned.outcome === 'silence' && resolvedHi > gap.loSample) {
							store.commitRecoveredGapWindow({
								meetingId,
								sessionEpoch,
								track: gap.track,
								region: gap.region,
								gapLoSample: gap.loSample,
								gapHiSample: gap.hiSample,
								resolvedHiSample: resolvedHi,
								destinationPolicy: gap.destinationPolicy,
								owner: mode === 'local_live' ? 'local_kiwy' : 'batch_backfill',
								outcome: 'silence',
								plans: [],
								deferDerived: mode === 'local_live',
							})
							mutated = true
						}

						this.opts.onRecordUsage?.({
							meetingId,
							category: 'stt_batch',
							operation: mode === 'local_live' ? 'local_only_window' : 'stop_gap_recovery',
							provider: provider.id,
							model: provider.modelName ?? provider.id,
							status: 'ok',
							requestCount: 1,
							audioMs: Math.round(((clampedHi - sendLo) * 1000) / TIMELINE_SAMPLE_RATE),
							inputBytes: slice.wavBuffer.byteLength,
							latencyMs: Math.max(0, Math.round(this.opts.clock.perfNow() - t0)),
						})
						closeTel(
							planned.outcome === 'hold' ? 'error' : 'ok',
							planned.outcome === 'hold'
								? `补录返回空识别 (${gap.track === 'mic' ? '我' : '远端'})`
								: `补录完成 (${gap.track === 'mic' ? '我' : '远端'})`,
							`${planned.blocks.length} 块`,
						)
					} catch (err) {
						closeTel(
							'error',
							`补录失败 (${gap.track === 'mic' ? '我' : '远端'})`,
							err instanceof Error ? err.message.slice(0, 120) : String(err),
						)
					} finally {
						if (!telemetryClosed) {
							closeTel('error', `补录未完成 (${gap.track === 'mic' ? '我' : '远端'})`)
						}
					}
				} finally {
					store.releaseJournalWindow(meetingId, windowKey, 'stop_gap_recovery')
				}
			}

			// 2. Recover remaining pending/retrying Workflow-B1 calibrations during stop_gaps drain
			if (mode === 'stop_gaps' && journalState.hasPendingCalibration && !isAborted()) {
				const emptyPendingKeys = journalState.pendingCalibration
					.filter((w) => w.turnIds.length === 0 && w.calibrationStatus !== 'failed')
					.map((w) => ({
						track: w.track,
						region: w.region,
						loSample: w.loSample,
						hiSample: w.hiSample,
					}))
				if (emptyPendingKeys.length > 0) {
					store.updateCalibrationJournalStatus({
						meetingId,
						sessionEpoch,
						track: emptyPendingKeys[0]!.track,
						windowKeys: emptyPendingKeys,
						status: 'done',
					})
					mutated = true
				}

				const refreshedDetail = vault.getMeeting(meetingId) ?? detail
				const timeline = vault.loadMeetingTimeline(meetingId)
				const turnsById = new Map(refreshedDetail.turns.map((t) => [t.id, t] as const))
				const maxCalWindowSamples = 28 * TIMELINE_SAMPLE_RATE

				for (const track of ['remote', 'mic'] as const) {
					const pendingForTrack = journalState.pendingCalibration
						.filter(
							(w) =>
								w.track === track &&
								w.turnIds.length > 0 &&
								w.calibrationStatus !== 'failed' &&
								w.retryCount < 3,
						)
						.sort((a, b) => a.loSample - b.loSample)
					if (pendingForTrack.length === 0) continue

					const wavPath = vault.audioPath(refreshedDetail.dirName, track)
					if (!existsSync(wavPath)) continue
					const wavSize = statSync(wavPath).size
					const totalSamples = Math.max(0, Math.floor((wavSize - 44) / 2))
					if (totalSamples <= 0) continue

					const trackBlocks = timeline.blocks.filter((b) => b.track === track)
					const cutClips = timeline.clips.filter(
						(c): c is Extract<TimelineClip, { kind: 'cut.auto' | 'cut.ai' }> =>
							c.track === track && (c.kind === 'cut.auto' || c.kind === 'cut.ai'),
					)
					const trackDiarClips = timeline.clips.filter(
						(c): c is Extract<TimelineClip, { kind: 'acoustic.diar' }> =>
							c.track === track && c.kind === 'acoustic.diar',
					)
					const mergedDiarSnapshot =
						trackDiarClips.length > 0
							? {
									covered: trackDiarClips.flatMap((c) => c.value.covered),
									activity: trackDiarClips.flatMap((c) => c.value.activity),
									assignments: trackDiarClips.flatMap((c) => c.value.assignments),
								}
							: null
					const existingAsrTakes = timeline.clips
						.filter(
							(c): c is Extract<TimelineClip, { kind: 'take.asr' }> =>
								c.track === track && c.kind === 'take.asr' && !c.value.deleted,
						)
						.sort((a, b) => a.value.base[0] - b.value.base[0])

					const resolveWindowTargets = (
						w: (typeof pendingForTrack)[number],
					): Array<
						CalibrationTargetTurn & {
							windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number }
						}
					> => {
						const out: Array<
							CalibrationTargetTurn & {
								windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number }
							}
						> = []
						for (const turnId of w.turnIds) {
							const turn = turnsById.get(turnId)
							if (!turn) continue
							let chosen: Extract<TimelineClip, { kind: 'cut.auto' | 'cut.ai' }> | null = null
							let stIdx = -1
							for (const clip of cutClips) {
								const cIdx = clip.value.starts.findIndex((s) => s.id === turnId)
								if (cIdx < 0) continue
								const candSt = clip.value.starts[cIdx]!
								const candBlock = trackBlocks.find(
									(b) => b.first <= candSt.at && candSt.at < b.first + b.pieces.length,
								)
								const overlapsWindow =
									candBlock !== undefined &&
									candBlock.pcm[0] < w.hiSample &&
									w.loSample < candBlock.pcm[1]
								if (overlapsWindow && (!chosen || clip.kind === 'cut.ai')) {
									chosen = clip
									stIdx = cIdx
								} else if (!chosen) {
									chosen = clip
									stIdx = cIdx
								}
							}
							if (!chosen || stIdx < 0) continue
							const st = chosen.value.starts[stIdx]!
							const nextSt = chosen.value.starts[stIdx + 1]
							const base: [number, number] = [st.at, nextSt ? nextSt.at : chosen.value.base[1]]
							const block = trackBlocks.find(
								(b) => b.first <= base[0] && base[1] <= b.first + b.pieces.length,
							)
							if (!block) continue
							const firstIdx = Math.max(0, base[0] - block.first)
							const lastIdx = Math.max(
								firstIdx,
								Math.min(block.est.length - 1, base[1] - 1 - block.first),
							)
							const pcmLo = block.est[firstIdx]?.[0] ?? block.pcm[0]
							const pcmHi = block.est[lastIdx]?.[1] ?? block.pcm[1]
							out.push({
								turnId,
								blockSeq: block.seq,
								track,
								region: block.region,
								base,
								pcm: [pcmLo, Math.max(pcmLo + 1, pcmHi)],
								speaker: turn.speaker,
								voice: st.voice,
								take0Text: turn.text,
								windowKey: {
									track: w.track,
									region: w.region,
									loSample: w.loSample,
									hiSample: w.hiSample,
								},
							})
						}
						return out
					}

					let idx = 0
					let committedSuffix: SeamTokenEvidence[] = []
					let heldHead: SeamTokenEvidence[] = []
					let authWatermark: number | null = null
					let authRegion: number | null = null
					let prevTurnState: PreviousAuthoritativeTurnState | null = null

					while (idx < pendingForTrack.length && !isAborted()) {
						// Split around user-fenced windows BEFORE packing so audio from a fenced window
						// is never included in the ASR span of an adjacent unfenced draft!
						const firstWin = pendingForTrack[idx]!
						const firstTargets = resolveWindowTargets(firstWin)
						if (firstTargets.length > 0) {
							const firstFencedIds = vault.getCalibrationFencedTurnIds(meetingId, firstTargets)
							if (firstTargets.every((t) => firstFencedIds.has(t.turnId))) {
								const wk = {
									track: firstWin.track,
									region: firstWin.region,
									loSample: firstWin.loSample,
									hiSample: firstWin.hiSample,
								}
								if (store.tryClaimJournalWindow(meetingId, wk, 'stop_gap_recovery')) {
									try {
										store.updateCalibrationJournalStatus({
											meetingId,
											sessionEpoch,
											track,
											windowKeys: [wk],
											status: 'skipped_fenced',
											skippedTurnIds: firstTargets.map((t) => t.turnId),
											skipReason: 'fenced',
										})
									} finally {
										store.releaseJournalWindow(meetingId, wk, 'stop_gap_recovery')
									}
								}
								prevTurnState = null
								heldHead = []
								authWatermark = Math.max(authWatermark ?? 0, firstWin.hiSample)
								idx += 1
								continue
							}
						}

						const groupStartIdx = idx
						const group: typeof pendingForTrack = [firstWin]
						const groupLo = group[0]!.loSample
						let groupHi = group[0]!.hiSample
						idx += 1
						const firstWindowHasAnyFence =
							firstTargets.length > 0 &&
							vault.getCalibrationFencedTurnIds(meetingId, firstTargets).size > 0
						while (idx < pendingForTrack.length && !firstWindowHasAnyFence) {
							const next = pendingForTrack[idx]!
							if (next.region !== group[0]!.region) break
							if (next.loSample > groupHi) break
							if (next.hiSample - groupLo > maxCalWindowSamples) break
							const nextTargets = resolveWindowTargets(next)
							if (
								nextTargets.length > 0 &&
								vault.getCalibrationFencedTurnIds(meetingId, nextTargets).size > 0
							) {
								break
							}
							const prevLastTurn = group[group.length - 1]!.turnIds.at(-1)
							const nextFirstTurn = next.turnIds[0]
							if (
								prevLastTurn &&
								nextFirstTurn &&
								vault.hasInterleavedOtherTrackTurn(meetingId, track, prevLastTurn, nextFirstTurn)
							) {
								break
							}
							group.push(next)
							groupHi = Math.max(groupHi, next.hiSample)
							idx += 1
						}

						const windowKeys = group.map((w) => ({
							track: w.track,
							region: w.region,
							loSample: w.loSample,
							hiSample: w.hiSample,
						}))

						const claimedGroupKeys: typeof windowKeys = []
						let groupClaimFailed = false
						for (const wk of windowKeys) {
							if (store.tryClaimJournalWindow(meetingId, wk, 'stop_gap_recovery')) {
								claimedGroupKeys.push(wk)
							} else {
								groupClaimFailed = true
								break
							}
						}
						const releaseGroupClaims = () => {
							for (const wk of claimedGroupKeys) {
								store.releaseJournalWindow(meetingId, wk, 'stop_gap_recovery')
							}
						}
						if (groupClaimFailed) {
							releaseGroupClaims()
							continue
						}

						try {
							const rawTargets = group.flatMap(resolveWindowTargets)
							if (rawTargets.length === 0) {
								store.updateCalibrationJournalStatus({
									meetingId,
									sessionEpoch,
									track,
									windowKeys,
									status: 'done',
								})
								continue
							}

							const fencedIds = vault.getCalibrationFencedTurnIds(meetingId, rawTargets)
							// Keep only leading unfenced prefix so fenced tail audio is excluded via commitHi truncation.
							const targets: typeof rawTargets = []
							for (const t of rawTargets) {
								if (fencedIds.has(t.turnId)) break
								targets.push(t)
							}
							const preFencedTail = rawTargets.slice(targets.length)
							if (targets.length === 0) {
								store.updateCalibrationJournalStatus({
									meetingId,
									sessionEpoch,
									track,
									windowKeys,
									status: 'skipped_fenced',
									skippedTurnIds: rawTargets.map((t) => t.turnId),
									skipReason: 'fenced',
								})
								prevTurnState = null
								heldHead = []
								continue
							}
							const targetHiCap =
								preFencedTail.length > 0
									? Math.min(groupHi, targets[targets.length - 1]!.pcm[1])
									: groupHi
							if (targetHiCap < groupHi) {
								groupHi = targetHiCap
							}

							const groupRegion = group[0]!.region
							if (authRegion !== groupRegion) {
								authRegion = groupRegion
								authWatermark = null
								prevTurnState = null
								committedSuffix = []
								heldHead = []
								const firstBaseLo = targets[0]!.base[0]
								const prevTake = [...existingAsrTakes]
									.reverse()
									.find((c) => c.value.base[1] <= firstBaseLo && (c.value.turns?.length ?? 0) > 0)
								if (prevTake && prevTake.value.turns && prevTake.value.turns.length > 0) {
									const lastTt = prevTake.value.turns[prevTake.value.turns.length - 1]!
									const lastText = prevTake.value.pieces
										.slice(lastTt.first, lastTt.after)
										.join('')
										.trim()
									if (lastText) {
										const lastStartMs =
											lastTt.startMs ??
											Math.round((prevTake.value.pcm[0] * 1000) / TIMELINE_SAMPLE_RATE)
										const lastEndMs =
											lastTt.endMs ??
											Math.round((prevTake.value.pcm[1] * 1000) / TIMELINE_SAMPLE_RATE)
										authWatermark = Math.max(groupLo, prevTake.value.pcm[1])
										prevTurnState = {
											turnId: lastTt.id,
											clipKey: prevTake.key,
											track,
											region: groupRegion,
											speaker: lastTt.speaker,
											voice: lastTt.voice ?? null,
											text: lastText,
											startMs: lastStartMs,
											endMs: lastEndMs,
											chars: lastText.length,
											durationSec: Math.max(0, (lastEndMs - lastStartMs) / 1000),
											isOpen: !/[.。?？!！…]["”’」』》】）)\]]*\s*$/.test(lastText),
											maiSpeaker: null,
										}
										const tailStart = Math.max(lastTt.first, lastTt.after - 24)
										committedSuffix = []
										for (let pi = tailStart; pi < lastTt.after; pi++) {
											const piece = prevTake.value.pieces[pi] ?? ''
											const span = prevTake.value.times[pi] ?? prevTake.value.pcm
											committedSuffix.push({
												track,
												speakerHint: null,
												normText: piece
													.toLowerCase()
													.replace(
														/[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g,
														'',
													),
												loSample: span[0],
												hiSample: span[1],
												piece,
											})
										}
									}
								}
							}

							const clampedHi = Math.min(totalSamples, groupHi)
							if (clampedHi <= groupLo) continue
							const effectiveAuthW =
								authWatermark !== null ? Math.max(0, Math.min(clampedHi, authWatermark)) : groupLo
							const desiredSendLo = Math.max(0, Math.min(groupLo, effectiveAuthW) - 24_000)
							const sendLo =
								!isLocalProvider &&
								!store.isCloudAudioAllowed(meetingId, {
									track,
									loSample: desiredSendLo,
									hiSample: clampedHi,
									requirePositiveJournal: true,
								})
									? groupLo
									: desiredSendLo
							if (
								!isLocalProvider &&
								!store.isCloudAudioAllowed(meetingId, {
									track,
									loSample: sendLo,
									hiSample: clampedHi,
									requirePositiveJournal: true,
								})
							) {
								store.updateCalibrationJournalStatus({
									meetingId,
									sessionEpoch,
									track,
									windowKeys,
									status: 'skipped_fenced',
									skippedTurnIds: targets.map((t) => t.turnId),
									skipReason: 'fenced',
								})
								continue
							}

							const calSpanLabel = `${targets.length} 段 · ${((clampedHi - groupLo) / TIMELINE_SAMPLE_RATE).toFixed(1)}s`
							const telemetryId = useLifecycleGateway
								? null
								: this.opts.onEmitTelemetry?.({
										kind: 'batch',
										status: 'running',
										label: `停录精校收敛 (${track === 'mic' ? '我' : '远端'})`,
										detail: calSpanLabel,
										model: provider.modelName ?? provider.id,
										meetingId,
									})
							const t0 = this.opts.clock.perfNow()
							let telemetryClosed = useLifecycleGateway
							const closeTel = (status: 'ok' | 'error', label: string, detailText?: string) => {
								if (telemetryClosed) return
								telemetryClosed = true
								this.opts.onEmitTelemetry?.({
									...(telemetryId ? { id: telemetryId } : {}),
									kind: 'batch',
									status,
									label,
									detail: detailText,
									latencyMs: Math.max(0, Math.round(this.opts.clock.perfNow() - t0)),
									model: provider.modelName ?? provider.id,
									meetingId,
								})
							}

							try {
								const slice = await readOpenWavSampleSliceAsync({
									filePath: wavPath,
									loSample: sendLo,
									hiSample: clampedHi,
									publishedSamples: totalSamples,
								})
								if (isAborted()) {
									closeTel(
										'ok',
										`停录精校已中止 (${track === 'mic' ? '我' : '远端'})`,
										'会话已重置',
									)
									return
								}

								const maxGroupRetries = Math.max(...group.map((g) => g.retryCount))
								const remainingAttempts = Math.max(1, 3 - maxGroupRetries)
								let res: Awaited<ReturnType<typeof provider.transcribeBuffer>> | null = null
								let lastCalErr: unknown = null

								for (let attempt = 0; attempt < remainingAttempts; attempt++) {
									if (isAborted()) break
									if (
										!isLocalProvider &&
										(this.opts.resolveEffectiveDestinationPolicy(meetingId) === 'local_only' ||
											!store.isCloudAudioAllowed(meetingId, {
												track,
												loSample: sendLo,
												hiSample: clampedHi,
												requirePositiveJournal: true,
											}))
									) {
										lastCalErr = new BatchSttError('aborted', 'CLOUD_AUDIO_DENIED')
										break
									}
									const attemptAbort = new AbortController()
									const onOuterAbort = () => attemptAbort.abort()
									controller.signal.addEventListener('abort', onOuterAbort, { once: true })
									let attemptTimedOut = false
									const timer = this.opts.clock.setTimeout(() => {
										attemptTimedOut = true
										attemptAbort.abort()
									}, this.batchDeadlineMs)
									try {
										const invokeCalBatch = async () => {
											const raw = await new Promise<
												Awaited<ReturnType<typeof provider.transcribeBuffer>>
											>((resolve, reject) => {
												const onAbort = () =>
													reject(
														new BatchSttError(
															'aborted',
															'Stop calibration request aborted or timed out',
														),
													)
												if (attemptAbort.signal.aborted || isAborted()) {
													onAbort()
													return
												}
												attemptAbort.signal.addEventListener('abort', onAbort, { once: true })
												provider
													.transcribeBuffer({
														audioBuffer: slice.wavBuffer,
														mimeType: 'audio/wav',
														hotwords,
														enableDiarization: track === 'remote' || refreshedDetail.mode === 'mic',
														timeoutMs: this.batchDeadlineMs,
														signal: attemptAbort.signal,
														audioMeta: {
															meetingId,
															track,
															loSample: sendLo,
															hiSample: clampedHi,
															purpose: 'stop_calibration',
														},
													})
													.then(
														(val) => {
															attemptAbort.signal.removeEventListener('abort', onAbort)
															if (attemptTimedOut || attemptAbort.signal.aborted || isAborted()) {
																reject(
																	new BatchSttError(
																		'aborted',
																		'Stop calibration request aborted or timed out',
																	),
																)
															} else {
																resolve(val)
															}
														},
														(err) => {
															attemptAbort.signal.removeEventListener('abort', onAbort)
															reject(err)
														},
													)
											})
											return raw
										}
										const rawRes = this.opts.runWithApiCallLifecycle
											? await this.opts.runWithApiCallLifecycle(
													{
														meetingId,
														sessionEpoch,
														lane: 'batch',
														kind: 'batch',
														model: provider.modelName ?? provider.id,
														label: `停录精校收敛 (${track === 'mic' ? '我' : '远端'})`,
														detail: calSpanLabel,
														signal: attemptAbort.signal,
														formatResult: () => ({
															status: 'ok',
															label: `停录精校完成 (${track === 'mic' ? '我' : '远端'})`,
															detail: calSpanLabel,
														}),
														formatError: (err) => ({
															status:
																attemptAbort.signal.aborted ||
																(err instanceof BatchSttError && err.kind === 'aborted')
																	? 'fallback'
																	: 'error',
															label:
																attemptAbort.signal.aborted ||
																(err instanceof BatchSttError && err.kind === 'aborted')
																	? `停录精校已中止 (${track === 'mic' ? '我' : '远端'})`
																	: `停录精校失败 (${track === 'mic' ? '我' : '远端'})`,
															detail:
																err instanceof Error ? err.message.slice(0, 120) : String(err),
														}),
													},
													invokeCalBatch,
												)
											: await invokeCalBatch()
										res = rawRes
										break
									} catch (err) {
										lastCalErr = err
										const nonRetryable =
											err instanceof BatchSttError &&
											(err.kind === 'auth' ||
												err.kind === 'invalid_input' ||
												err.kind === 'rate_limited' ||
												err.kind === 'aborted')
										const curTries = maxGroupRetries + attempt + 1
										const exhaustedNow = nonRetryable || curTries >= 3
										store.updateCalibrationJournalStatus({
											meetingId,
											sessionEpoch,
											track,
											windowKeys,
											status: exhaustedNow ? 'failed' : 'retrying',
											incrementRetry: true,
											...(exhaustedNow
												? {
														skippedTurnIds: targets.map((t) => t.turnId),
														skipReason: 'exhausted' as const,
													}
												: {}),
										})
										if (exhaustedNow || attempt + 1 >= remainingAttempts || isAborted()) break
										await this.waitClockDelay(this.retryDelayMs, controller.signal)
									} finally {
										this.opts.clock.clearTimeout(timer)
										controller.signal.removeEventListener('abort', onOuterAbort)
									}
								}

								if (!res) {
									throw lastCalErr ?? new Error('Stop calibration failed')
								}
								if (isAborted()) {
									closeTel(
										'ok',
										`停录精校已中止 (${track === 'mic' ? '我' : '远端'})`,
										'会话已重置',
									)
									return
								}

								const isFinalGroup = idx >= pendingForTrack.length
								const extracted = extractAuthoritativeSentences({
									track,
									phrases: res.phrases,
									timingMode: res.timingMode,
									sendLo,
									sendHi: clampedHi,
									windowHi: clampedHi,
									authWatermark: effectiveAuthW,
									committedSuffix,
									heldHead,
									isEndFlush: isFinalGroup,
								})

								const silenceChecker = makeAcousticSilenceChecker(slice.wavBuffer, sendLo)
								if (
									extracted.sentences.length === 0 &&
									effectiveAuthW < clampedHi &&
									!silenceChecker(effectiveAuthW, clampedHi)
								) {
									store.updateCalibrationJournalStatus({
										meetingId,
										sessionEpoch,
										track,
										windowKeys,
										status: 'failed',
										incrementRetry: true,
										skippedTurnIds: targets.map((t) => t.turnId),
										skipReason: 'exhausted',
									})
									closeTel('error', `停录精校覆盖不足 (${track === 'mic' ? '我' : '远端'})`)
									continue
								}

								let verdict: Decision2WindowVerdict | null = null
								const curSettled = vault.getCaptureJournalState(meetingId).settledThrough[track]
								const d2Lo =
									extracted.sentences.length > 0
										? Math.max(sendLo, Math.min(effectiveAuthW, extracted.sentences[0]!.loSample))
										: sendLo
								const d2Hi =
									extracted.sentences.length > 0
										? Math.min(
												curSettled,
												clampedHi,
												Math.max(
													clampedHi,
													extracted.sentences[extracted.sentences.length - 1]!.hiSample,
												),
											)
										: sendLo
								const d2Authorized =
									destinationPolicy === 'cloud_allowed' &&
									extracted.sentences.length > 0 &&
									d2Hi > d2Lo &&
									store.isCloudAudioAllowed(meetingId, {
										track,
										loSample: d2Lo,
										hiSample: d2Hi,
										requirePositiveJournal: true,
									})
								const d2Client = d2Authorized ? (this.opts.getDecision2Client?.() ?? null) : null
								if (d2Client) {
									try {
										const curAudioSlice = await readOpenWavSampleSliceAsync({
											filePath: wavPath,
											loSample: d2Lo,
											hiSample: d2Hi,
											publishedSamples: totalSamples,
										})
										let prevTailWav: Buffer | null = null
										let prevTailSpan: { loSample: number; hiSample: number } | null = null
										if (prevTurnState && prevTurnState.endMs > 0) {
											const prevEndS = Math.min(
												curSettled,
												totalSamples,
												Math.round((prevTurnState.endMs * TIMELINE_SAMPLE_RATE) / 1000),
											)
											const prevLoS = Math.max(0, prevEndS - Math.round(2.5 * TIMELINE_SAMPLE_RATE))
											if (
												prevEndS - prevLoS >= Math.round(0.35 * TIMELINE_SAMPLE_RATE) &&
												store.isCloudAudioAllowed(meetingId, {
													track,
													loSample: prevLoS,
													hiSample: prevEndS,
													requirePositiveJournal: true,
												})
											) {
												const pSlice = await readOpenWavSampleSliceAsync({
													filePath: wavPath,
													loSample: prevLoS,
													hiSample: prevEndS,
													publishedSamples: totalSamples,
												}).catch(() => null)
												prevTailWav = pSlice?.wavBuffer ?? null
												if (prevTailWav) {
													prevTailSpan = { loSample: prevLoS, hiSample: prevEndS }
												}
											}
										}
										if (
											isAborted() ||
											this.opts.resolveEffectiveDestinationPolicy(meetingId) === 'local_only' ||
											!store.isCloudAudioAllowed(meetingId, {
												track,
												loSample: d2Lo,
												hiSample: d2Hi,
												requirePositiveJournal: true,
											})
										) {
											throw new Error('Stop Decision 2 aborted or policy tightened')
										}
										const invokeStopD2 = () =>
											d2Client.evaluateWindow({
												track,
												currentAudioWav: curAudioSlice.wavBuffer,
												prevTailAudioWav: prevTailWav,
												prevTailText: prevTurnState?.text,
												prevTurnChars: prevTurnState?.chars,
												prevTurnDurationSec: prevTurnState?.durationSec,
												prevTurnOpen: prevTurnState?.isOpen,
												prevSpeakerLabel: prevTurnState?.speaker,
												sentences: extracted.d2Candidates,
												glossary: hotwords,
												signal: controller.signal,
												audioMeta: {
													meetingId,
													loSample: d2Lo,
													hiSample: d2Hi,
													...(prevTailSpan
														? {
																prevTailLoSample: prevTailSpan.loSample,
																prevTailHiSample: prevTailSpan.hiSample,
															}
														: {}),
												},
											})
										verdict = this.opts.runWithApiCallLifecycle
											? await this.opts.runWithApiCallLifecycle(
													{
														meetingId,
														sessionEpoch,
														lane: 'decision',
														kind: 'decision',
														model: d2Client.model,
														label: `停录 Decision 2 (${track === 'mic' ? '我' : '远端'})`,
														signal: controller.signal,
														formatResult: (v) => ({
															status: 'ok',
															label: `停录 Decision 2 完成 (${track === 'mic' ? '我' : '远端'})`,
															model: v.model,
														}),
														formatError: (err) => ({
															status: 'fallback',
															label: `停录 Decision 2 降级 (${track === 'mic' ? '我' : '远端'})`,
															detail:
																err instanceof Error ? err.message.slice(0, 120) : String(err),
														}),
													},
													invokeStopD2,
												)
											: await invokeStopD2()
										this.opts.onRecordUsage?.({
											meetingId,
											category: 'turn_detection',
											operation: 'live_decision2_window',
											provider: 'gemini-decision-2',
											model: verdict.model,
											status: 'ok',
											requestCount: 1,
											inputTokens: verdict.inputTokens,
											inputBytes: verdict.inputBytes,
											latencyMs: verdict.latencyMs,
										})
									} catch {
										verdict = null
									}
								}

								const plan = planAuthoritativeWindow({
									track,
									mode: refreshedDetail.mode,
									sentences: extracted.sentences,
									prevTurn: prevTurnState,
									verdict,
									diarSnapshot: mergedDiarSnapshot,
									diarEnabledForTrack: mergedDiarSnapshot !== null,
									isEndFlush: isFinalGroup,
								})

								const cleanupMap = new Map<string, string>()
								const cleanupClient = this.opts.getLiteralCleanupClient?.() ?? null
								if (cleanupClient && !plan.droppedAsNoise) {
									const cleanupItems: Array<{ id: string; speaker: string; text: string }> = []
									if (
										plan.appendToPrev?.closedPrev &&
										plan.appendToPrev.needsCleanup &&
										prevTurnState
									) {
										cleanupItems.push({
											id: '__prev__',
											speaker: prevTurnState.speaker,
											text: plan.appendToPrev.mergedText,
										})
									}
									plan.newSegments.forEach((sItem, sIdx) => {
										if (!sItem.isOpen && sItem.needsCleanup) {
											cleanupItems.push({
												id: `seg-${sIdx}`,
												speaker: sItem.voice ?? (track === 'mic' ? '我' : '远端'),
												text: sItem.text,
											})
										}
									})
									if (cleanupItems.length > 0) {
										try {
											const invokeStopCleanup = () =>
												cleanupClient.cleanTurns({
													items: cleanupItems,
													glossary: hotwords,
													signal: controller.signal,
												})
											const cleanedRes = this.opts.runWithApiCallLifecycle
												? await this.opts.runWithApiCallLifecycle(
														{
															meetingId,
															sessionEpoch,
															lane: 'llm',
															kind: 'batch',
															model: cleanupClient.model,
															label: `停录口糊精修 (${cleanupItems.length} 段)`,
															signal: controller.signal,
															formatResult: (r) => ({
																status: 'ok',
																label: `停录口糊精修完成 (${r.items.filter((i) => i.changed).length}/${cleanupItems.length})`,
																model: r.model,
															}),
															formatError: (err) => ({
																status: controller.signal.aborted ? 'fallback' : 'error',
																label: controller.signal.aborted
																	? '停录口糊精修已中止'
																	: '停录口糊精修失败',
																detail:
																	err instanceof Error ? err.message.slice(0, 100) : undefined,
															}),
														},
														invokeStopCleanup,
													)
												: await invokeStopCleanup()
											for (const item of cleanedRes.items) {
												if (item.changed && item.text.trim()) {
													cleanupMap.set(item.id, item.text.trim())
												}
											}
											this.opts.onRecordUsage?.({
												meetingId,
												category: 'stt_batch',
												operation: 'live_literal_cleanup',
												provider: 'magpie',
												model: cleanedRes.model,
												status: 'ok',
												requestCount: 1,
												inputTokens: cleanedRes.inputTokens,
												outputTokens: cleanedRes.outputTokens,
												latencyMs: cleanedRes.latencyMs,
											})
										} catch {
											// Best-effort cleanup
										}
									}
								}

								// Re-verify fences right before atomic TimelineStore commit; if any target became
								// fenced while ASR was in-flight, mark ONLY actually-fenced windows as skipped_fenced,
								// truncate leading unfenced prefix strictly < commitHi, and rewind idx for trailing unfenced windows!
								const postFencedIds = vault.getCalibrationFencedTurnIds(meetingId, targets)
								const commitTargets: typeof targets = []
								for (const t of targets) {
									if (postFencedIds.has(t.turnId)) break
									commitTargets.push(t)
								}
								const keyOfWindow = (wk: (typeof windowKeys)[number]) =>
									`${wk.track}:${wk.region}:${wk.loSample}:${wk.hiSample}`

								if (commitTargets.length === 0) {
									// Only mark the contiguous leading actually-fenced targets/windows as skipped_fenced,
									// leaving subsequent unfenced windows (e.g. fenced A -> B -> C) intact for re-grouping!
									let leadingFencedCount = 0
									while (
										leadingFencedCount < targets.length &&
										postFencedIds.has(targets[leadingFencedCount]!.turnId)
									) {
										leadingFencedCount += 1
									}
									const leadingFenced = targets.slice(0, Math.max(1, leadingFencedCount))
									const remainingUnfencedWinKeys = new Set(
										targets
											.slice(leadingFenced.length)
											.filter((t) => !postFencedIds.has(t.turnId))
											.map((t) => keyOfWindow(t.windowKey)),
									)
									const fencedOnlyKeys = new Map<string, (typeof windowKeys)[number]>()
									for (const t of leadingFenced) {
										const k = keyOfWindow(t.windowKey)
										if (!remainingUnfencedWinKeys.has(k)) {
											fencedOnlyKeys.set(k, t.windowKey)
										}
									}
									if (fencedOnlyKeys.size > 0) {
										store.updateCalibrationJournalStatus({
											meetingId,
											sessionEpoch,
											track,
											windowKeys: [...fencedOnlyKeys.values()],
											status: 'skipped_fenced',
											skippedTurnIds: leadingFenced.map((t) => t.turnId),
											skipReason: 'fenced',
										})
									}
									// Rewind idx to the first window in group that still has unfenced targets!
									const firstUnfencedOffset = group.findIndex((w) =>
										remainingUnfencedWinKeys.has(keyOfWindow(w)),
									)
									if (firstUnfencedOffset >= 0) {
										idx = groupStartIdx + firstUnfencedOffset
									}
									prevTurnState = null
									heldHead = []
									authWatermark = Math.max(
										authWatermark ?? 0,
										leadingFenced[leadingFenced.length - 1]!.pcm[1],
									)
									closeTel('ok', `停录精校跳过 (${track === 'mic' ? '我' : '远端'})`, '受围栏保护')
									continue
								}

								let effectivePlan = plan
								let effectiveCleanupMap = cleanupMap
								const commitHi = Math.min(
									clampedHi,
									commitTargets[commitTargets.length - 1]!.pcm[1],
								)
								const truncatedByFence =
									commitTargets.length < targets.length ||
									preFencedTail.length > 0 ||
									extracted.sentences.some((s) => s.loSample >= commitHi || s.hiSample > commitHi)
								if (truncatedByFence) {
									const clippedSentences = extracted.sentences
										.map((s, sIdx) => {
											const keptPieces: string[] = []
											const keptTimes: SampleSpan[] = []
											for (let i = 0; i < s.pieces.length; i++) {
												const t = s.times[i] ?? [s.loSample, s.hiSample]
												if (t[0] >= commitHi) continue
												keptPieces.push(s.pieces[i]!)
												keptTimes.push([t[0], Math.min(commitHi, Math.max(t[0] + 1, t[1]))])
											}
											const text = keptPieces.join('').trim()
											if (!text || keptPieces.length === 0) return null
											return {
												...s,
												index: sIdx,
												text,
												pieces: keptPieces,
												times: keptTimes,
												loSample: keptTimes[0]![0],
												hiSample: keptTimes[keptTimes.length - 1]![1],
												endsSentence: /[.。?？!！…]["”’」』》】）)\]]*\s*$/.test(text.slice(-2)),
											}
										})
										.filter((v): v is NonNullable<typeof v> => v !== null)
										.map((s, sIdx) => ({ ...s, index: sIdx }))
									if (
										clippedSentences.length === 0 &&
										effectiveAuthW < commitHi &&
										!silenceChecker(effectiveAuthW, commitHi)
									) {
										const prefixWinKeys = new Map<string, (typeof windowKeys)[number]>()
										for (const t of commitTargets) {
											prefixWinKeys.set(keyOfWindow(t.windowKey), t.windowKey)
										}
										store.updateCalibrationJournalStatus({
											meetingId,
											sessionEpoch,
											track,
											windowKeys: [...prefixWinKeys.values()],
											status: 'failed',
											incrementRetry: true,
											skippedTurnIds: commitTargets.map((t) => t.turnId),
											skipReason: 'exhausted',
										})
										closeTel('error', `停录精校前缀覆盖不足 (${track === 'mic' ? '我' : '远端'})`)
										continue
									}
									effectivePlan = planAuthoritativeWindow({
										track,
										mode: refreshedDetail.mode,
										sentences: clippedSentences,
										prevTurn: prevTurnState,
										verdict: null,
										diarSnapshot: mergedDiarSnapshot,
										diarEnabledForTrack: mergedDiarSnapshot !== null,
										isEndFlush: true,
									})
									effectiveCleanupMap = new Map()
								}

								const commitWindowKeys = new Map<string, (typeof windowKeys)[number]>()
								for (const t of commitTargets) {
									commitWindowKeys.set(keyOfWindow(t.windowKey), t.windowKey)
								}
								// Only consume the CONTIGUOUS leading fenced prefix right after commitTargets!
								// Stop at the first unfenced target so multi-fence batches like A -> fenced B -> C -> fenced D
								// never mark D early or advance authWatermark past C's audio range!
								const tailAfterCommit = [...targets.slice(commitTargets.length), ...preFencedTail]
								const contiguousFencedTail: typeof tailAfterCommit = []
								for (const t of tailAfterCommit) {
									if (postFencedIds.has(t.turnId) || fencedIds.has(t.turnId)) {
										contiguousFencedTail.push(t)
									} else {
										break
									}
								}
								const remainingAfterContiguous = tailAfterCommit.slice(contiguousFencedTail.length)
								const remainingWindowKeys = new Set(
									remainingAfterContiguous.map((t) => keyOfWindow(t.windowKey)),
								)
								// Only mark windows wholly within contiguousFencedTail (not committed & not shared with remaining unfenced tail)
								const fencedOnlyWindowKeys = new Map<string, (typeof windowKeys)[number]>()
								for (const t of contiguousFencedTail) {
									const k = keyOfWindow(t.windowKey)
									if (!commitWindowKeys.has(k) && !remainingWindowKeys.has(k)) {
										fencedOnlyWindowKeys.set(k, t.windowKey)
									}
								}

								const commitNewSegments = effectivePlan.droppedAsNoise
									? []
									: effectivePlan.newSegments.map((sItem, sIdx) => ({ sItem, sIdx }))
								const committed = store.commitAuthoritativeCalibration({
									meetingId,
									sessionEpoch,
									track,
									destinationPolicy,
									draftRows: commitTargets.map((t) => ({
										turnId: t.turnId,
										blockSeq: t.blockSeq,
										base: t.base,
									})),
									windowPcm: [
										Math.min(groupLo, effectiveAuthW),
										truncatedByFence ? commitHi : clampedHi,
									],
									appendToPrev:
										effectivePlan.appendToPrev && prevTurnState
											? {
													turnId: effectivePlan.appendToPrev.turnId,
													clipKey: effectivePlan.appendToPrev.clipKey,
													expectedText: prevTurnState.text,
													pieces: effectivePlan.appendToPrev.pieces,
													times: effectivePlan.appendToPrev.times,
													...(effectiveCleanupMap.has('__prev__')
														? { cleanedText: effectiveCleanupMap.get('__prev__') }
														: {}),
													hiSample: effectivePlan.appendToPrev.hiSample,
													endMs: effectivePlan.appendToPrev.endMs,
													voice: prevTurnState.voice,
												}
											: null,
									newSegments: commitNewSegments.map(({ sItem, sIdx }) => ({
										pieces: sItem.pieces,
										times: sItem.times,
										...(effectiveCleanupMap.has(`seg-${sIdx}`)
											? { cleanedText: effectiveCleanupMap.get(`seg-${sIdx}`) }
											: {}),
										loSample: sItem.loSample,
										hiSample: sItem.hiSample,
										voice: sItem.voice,
										...(sItem.speakerOverride ? { speakerOverride: sItem.speakerOverride } : {}),
										...(sItem.overlap ? { overlap: true } : {}),
									})),
									journalUpdates: [...commitWindowKeys.values()].map((wk) => ({
										...wk,
										status: 'done' as const,
									})),
									resolveSpeaker: resolveRecoverySpeaker,
									deferDerived: true,
								})

								if (contiguousFencedTail.length > 0) {
									if (fencedOnlyWindowKeys.size > 0) {
										store.updateCalibrationJournalStatus({
											meetingId,
											sessionEpoch,
											track,
											windowKeys: [...fencedOnlyWindowKeys.values()],
											status: 'skipped_fenced',
											skippedTurnIds: contiguousFencedTail.map((t) => t.turnId),
											skipReason: 'fenced',
										})
									}
									// Rewind idx to the first window of remainingAfterContiguous (e.g. C in A -> fenced B -> C -> fenced D)
									// and advance authWatermark strictly to the end of the contiguous fenced prefix (<= C.loSample)!
									const firstRemainingOffset =
										remainingAfterContiguous.length > 0
											? group.findIndex((w) => remainingWindowKeys.has(keyOfWindow(w)))
											: -1
									if (firstRemainingOffset >= 0) {
										idx = groupStartIdx + firstRemainingOffset
									}
									prevTurnState = null
									heldHead = []
									const lastContiguousSkippedHi = Math.max(
										commitHi,
										...contiguousFencedTail
											.filter((t) => fencedOnlyWindowKeys.has(keyOfWindow(t.windowKey)))
											.map((t) => t.pcm[1]),
									)
									const nextPendingLo =
										firstRemainingOffset >= 0
											? group[firstRemainingOffset]!.loSample
											: Number.POSITIVE_INFINITY
									authWatermark = Math.min(
										nextPendingLo,
										Math.max(authWatermark ?? 0, lastContiguousSkippedHi),
									)
								} else {
									authWatermark = extracted.nextAuthWatermark
									committedSuffix = extracted.committedSuffix
									heldHead = extracted.heldHead
								}

								updatedTurnsForRefresh.push(...committed.updatedTurns)
								if (committed.lastTurnInfo) {
									const lastSegOpen =
										plan.newSegments.length > 0
											? plan.newSegments[plan.newSegments.length - 1]!.isOpen
											: plan.appendToPrev
												? !plan.appendToPrev.closedPrev
												: false
									prevTurnState = {
										...committed.lastTurnInfo,
										track,
										region: groupRegion,
										chars: committed.lastTurnInfo.text.length,
										durationSec: Math.max(
											0,
											(committed.lastTurnInfo.endMs - committed.lastTurnInfo.startMs) / 1000,
										),
										isOpen: lastSegOpen,
										maiSpeaker: null,
									}
								}
								mutated = true
								this.opts.onRecordUsage?.({
									meetingId,
									category: 'stt_batch',
									operation: 'stop_pending_calibration',
									provider: provider.id,
									model: provider.modelName ?? provider.id,
									status: 'ok',
									requestCount: 1,
									audioMs: Math.round(((clampedHi - sendLo) * 1000) / TIMELINE_SAMPLE_RATE),
									inputBytes: slice.wavBuffer.byteLength,
									latencyMs: Math.max(0, Math.round(this.opts.clock.perfNow() - t0)),
								})
								closeTel(
									'ok',
									`停录精校完成 (${track === 'mic' ? '我' : '远端'})`,
									`${targets.length}→${committed.updatedTurns.length} 段`,
								)
							} catch (err) {
								closeTel(
									'error',
									`停录精校失败 (${track === 'mic' ? '我' : '远端'})`,
									err instanceof Error ? err.message.slice(0, 120) : String(err),
								)
							} finally {
								if (!telemetryClosed) {
									closeTel('error', `停录精校未完成 (${track === 'mic' ? '我' : '远端'})`)
								}
							}
						} finally {
							releaseGroupClaims()
						}
					}
				}
			}

			if (mutated && !isAborted()) {
				if (mode === 'stop_gaps') {
					vault.flushDerivedMeetingState(meetingId)
				}
				const refreshed = vault.getMeeting(meetingId)
				if (refreshed) {
					this.opts.onEmitWs?.({
						type: 'transcript_updated',
						meetingId,
						turns: refreshed.turns,
					})
				}
			}

			if (isAborted()) return
			const afterJournal = vault.getCaptureJournalState(meetingId)
			const hasRemainingGaps =
				afterJournal.hasUnresolved || (mode === 'stop_gaps' && afterJournal.hasPendingCalibration)
			const reason: StopGapConvergedReason = !hasRemainingGaps
				? 'all_clear'
				: providerMissing
					? 'provider_unavailable'
					: 'exhausted'
			this.dispatch(meetingId, {
				type: 'run_completed',
				runId,
				mode,
				hasRemainingGaps,
				reason,
			})
		} finally {
			if (this.activeAborts.get(meetingId) === controller) {
				this.activeAborts.delete(meetingId)
				this.activeRunIsLoopbackLocal.delete(meetingId)
			}
			// Guarantee FSM never stays pinned in recovering_* if executeRun exited early on abort/return.
			const cur = this.states.get(meetingId)
			if (cur && cur.activeRunId === runId) {
				const j = this.opts.timelineStore.vault.getCaptureJournalState(meetingId)
				this.dispatch(meetingId, {
					type: 'run_completed',
					runId,
					mode,
					hasRemainingGaps: j.hasUnresolved || (mode === 'stop_gaps' && j.hasPendingCalibration),
					reason: 'exhausted',
				})
			}
		}
	}

	dispose(): void {
		for (const unsub of this.unsubscribers) unsub()
		this.unsubscribers.length = 0
		for (const ctrl of this.activeAborts.values()) ctrl.abort()
		this.activeAborts.clear()
		this.states.clear()
		for (const waiters of this.stopWaiters.values()) {
			for (const w of waiters) w({ hasRemainingGaps: true, reason: 'exhausted' })
		}
		this.stopWaiters.clear()
	}
}
