import type {
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	RecordingMode,
	UsageEventInput,
} from '../../../shared/types.ts'
import { isAcousticSilenceFromPcm16 } from '../../compute/acousticSilence.ts'
import {
	extractAuthoritativeSentences,
	type PreviousAuthoritativeTurnState,
	planAuthoritativeWindow,
} from '../../compute/authoritativeWindowPlanner.ts'
import type { SeamTokenEvidence } from '../../compute/batchWindowPlanner.ts'
import type { Decision2Client, Decision2WindowVerdict } from '../../compute/decision2Client.ts'
import type { LiteralCleanupClient } from '../../compute/literalCleanup.ts'
import { readOpenWavSampleSliceAsync } from '../../compute/wavSlice.ts'
import {
	BatchSttError,
	type BatchWindowResult,
	buildBilingualSafeHotwords,
	detectDominantScript,
	isLoopbackLocalBatchProvider,
	type LiveBatchProvider,
} from '../../providers.ts'
import {
	type DiarSnapshot,
	type SampleSpan,
	TIMELINE_SAMPLE_RATE,
	type TimelineClip,
} from '../../timeline.ts'
import type { AuthoritativeBatchWindowResult, TimelineStore } from './timelineStore.ts'
import type { IncrementalWavWriter } from '../../wavWriter.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { AdmittedCalibrationDraftRow, CommittedSeamFragment } from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RunWithApiCallLifecycleFn } from '../gateway/telemetryWsGateway.ts'

export const CALIBRATION_BATCH_MIN_SPAN_SAMPLES = 20 * TIMELINE_SAMPLE_RATE
export const CALIBRATION_BATCH_MAX_SPAN_SAMPLES = 28 * TIMELINE_SAMPLE_RATE
export const CALIBRATION_IDLE_SETTLE_MS = 6_500
export const CALIBRATION_MAX_WAIT_MS = 18_000
export const CALIBRATION_RETRY_BACKOFF_MS = 2_000
export const CALIBRATION_WINDOW_DEADLINE_MS = 18_000
export const CALIBRATION_TRANSIENT_RETRY_DELAY_MS = 1_200
const CALIBRATION_PREV_TAIL_SAMPLES = Math.round(2.5 * TIMELINE_SAMPLE_RATE)
const CALIBRATION_LEFT_CONTEXT_SAMPLES = Math.round(1.5 * TIMELINE_SAMPLE_RATE)
const CALIBRATION_RIGHT_CONTEXT_SAMPLES = Math.round(0.5 * TIMELINE_SAMPLE_RATE)
const SENTENCE_PUNCT_ANY_RE = /[。！？.!?]/
const NORM_STRIP_RE = /[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g

export interface CalibrationDraftRow {
	readonly turnId: string
	readonly track: AudioTrack
	readonly region: number
	readonly blockSeq: number
	readonly base: SampleSpan
	readonly pcm: SampleSpan
	readonly speaker: string
	readonly voice: string | null
	readonly take0Text: string
	readonly windowKey: {
		readonly track: AudioTrack
		readonly region: number
		readonly loSample: number
		readonly hiSample: number
	}
	readonly admittedAtMs: number
	readonly retryCount: number
}

export interface NonTake0FrontierEntry {
	readonly region: number
	readonly loSample: number
	readonly hiSample: number
	readonly committedSuffix: readonly SeamTokenEvidence[]
}

export type CalibrationTrackPhase = 'idle' | 'accumulating' | 'running_batch' | 'cooldown'

export interface CalibrationTrackFsmState {
	readonly track: AudioTrack
	readonly phase: CalibrationTrackPhase
	readonly activeRequestId: number | null
	readonly activeBatchLo: number | null
	readonly nextRequestId: number
	readonly queueFirstQueuedAtMs: number
	readonly cooldownUntilMs: number
	readonly consecutiveErrors: number
	readonly authDisabled: boolean
	readonly pendingRows: readonly CalibrationDraftRow[]
	readonly nonTake0Frontiers: readonly NonTake0FrontierEntry[]
	readonly authWatermark: number | null
	readonly authRegion: number | null
	readonly committedSuffix: readonly SeamTokenEvidence[]
	readonly heldHead: readonly SeamTokenEvidence[]
	readonly prevTurn: PreviousAuthoritativeTurnState | null
}

export type CalibrationTrackFsmInput =
	| {
			type: 'drafts_enqueued'
			rows: readonly CalibrationDraftRow[]
			hasProvider: boolean
	  }
	| {
			type: 'non_take0_frontier'
			frontier: NonTake0FrontierEntry
	  }
	| {
			type: 'timer_fired'
			force: boolean
			hasProvider: boolean
	  }
	| {
			type: 'batch_completed'
			requestId: number
			outcome:
				'progressed' | 'retryable_error' | 'exhausted' | 'rate_limited' | 'auth_error' | 'aborted'
			consumedCount: number
			incrementedRetriesCount?: number
			nextAuthWatermark?: number | null
			nextAuthRegion?: number | null
			nextCommittedSuffix?: readonly SeamTokenEvidence[]
			nextHeldHead?: readonly SeamTokenEvidence[]
			nextPrevTurn?: PreviousAuthoritativeTurnState | null
			retryAfterMs?: number
			hasProvider: boolean
	  }
	| {
			type: 'abort_and_clear'
			clearPending?: boolean
	  }

export type CalibrationTrackFsmEffect =
	| {
			type: 'arm_timer'
			delayMs: number
			force: boolean
	  }
	| {
			type: 'clear_timer'
	  }
	| {
			type: 'start_batch'
			requestId: number
			packPrefix: readonly CalibrationDraftRow[]
			batchLo: number
	  }
	| {
			type: 'abort_in_flight'
	  }

export function createInitialCalibrationTrackFsmState(track: AudioTrack): CalibrationTrackFsmState {
	return {
		track,
		phase: 'idle',
		activeRequestId: null,
		activeBatchLo: null,
		nextRequestId: 1,
		queueFirstQueuedAtMs: 0,
		cooldownUntilMs: 0,
		consecutiveErrors: 0,
		authDisabled: false,
		pendingRows: [],
		nonTake0Frontiers: [],
		authWatermark: null,
		authRegion: null,
		committedSuffix: [],
		heldHead: [],
		prevTurn: null,
	}
}

export function selectCalibrationPackPrefix(
	queue: readonly CalibrationDraftRow[],
): CalibrationDraftRow[] {
	const rawBatch: CalibrationDraftRow[] = []
	if (queue.length === 0) return rawBatch
	const first = queue[0]!
	for (const row of queue) {
		if (row.region !== first.region) break
		const prev = rawBatch[rawBatch.length - 1]
		if (prev) {
			if (row.windowKey.loSample > prev.windowKey.hiSample) break
			if (row.pcm[1] - first.pcm[0] > CALIBRATION_BATCH_MAX_SPAN_SAMPLES) break
		}
		rawBatch.push(row)
	}
	return rawBatch
}

function drainContiguousFrontiers(state: CalibrationTrackFsmState): CalibrationTrackFsmState {
	const inFlightLo = state.activeBatchLo
	const queuedLo = state.pendingRows[0]?.pcm[0]
	const earliestPendingLo = Math.min(
		inFlightLo !== null ? inFlightLo : Number.POSITIVE_INFINITY,
		queuedLo !== undefined ? queuedLo : Number.POSITIVE_INFINITY,
	)
	if (
		state.nonTake0Frontiers.length === 0 ||
		state.nonTake0Frontiers[0]!.hiSample > earliestPendingLo
	) {
		return state
	}
	const remaining = [...state.nonTake0Frontiers]
	let authWatermark = state.authWatermark
	let authRegion = state.authRegion
	let committedSuffix = state.committedSuffix
	while (remaining.length > 0 && remaining[0]!.hiSample <= earliestPendingLo) {
		const front = remaining.shift()!
		authWatermark = Math.max(authWatermark ?? 0, front.hiSample)
		authRegion = front.region
		committedSuffix = front.committedSuffix
	}
	return {
		...state,
		nonTake0Frontiers: remaining,
		authWatermark,
		authRegion,
		committedSuffix,
		heldHead: [],
		prevTurn: null,
	}
}

function evaluateScheduleTransition(
	baseState: CalibrationTrackFsmState,
	nowMs: number,
	force: boolean,
	hasProvider: boolean,
): { state: CalibrationTrackFsmState; effects: CalibrationTrackFsmEffect[] } {
	const state = drainContiguousFrontiers(baseState)
	if (state.activeRequestId !== null) {
		return { state, effects: [] }
	}
	if (state.pendingRows.length === 0) {
		return {
			state: {
				...state,
				phase: 'idle',
				queueFirstQueuedAtMs: 0,
			},
			effects: [{ type: 'clear_timer' }],
		}
	}
	if (!hasProvider || state.authDisabled) {
		return {
			state: {
				...state,
				phase: state.authDisabled ? 'cooldown' : 'accumulating',
			},
			effects: [{ type: 'clear_timer' }],
		}
	}

	if (nowMs < state.cooldownUntilMs) {
		const delayMs = Math.max(CALIBRATION_RETRY_BACKOFF_MS, state.cooldownUntilMs - nowMs + 50)
		return {
			state: {
				...state,
				phase: 'cooldown',
			},
			effects: [{ type: 'arm_timer', delayMs, force: true }],
		}
	}

	const firstQueuedAt = state.queueFirstQueuedAtMs > 0 ? state.queueFirstQueuedAtMs : nowMs
	const prefix = selectCalibrationPackPrefix(state.pendingRows)
	const first = prefix[0]!
	const last = prefix[prefix.length - 1]!
	const packableSpan = Math.max(0, last.pcm[1] - first.pcm[0])
	const hasFollowingGroup = state.pendingRows.length > prefix.length
	const elapsedMs = Math.max(0, nowMs - firstQueuedAt)
	const remainingMaxWait = Math.max(0, CALIBRATION_MAX_WAIT_MS - elapsedMs)

	const readyNow =
		force ||
		packableSpan >= CALIBRATION_BATCH_MIN_SPAN_SAMPLES ||
		hasFollowingGroup ||
		remainingMaxWait === 0

	if (!readyNow) {
		const waitMs = Math.min(CALIBRATION_IDLE_SETTLE_MS, remainingMaxWait)
		return {
			state: {
				...state,
				phase: 'accumulating',
				queueFirstQueuedAtMs: firstQueuedAt,
			},
			effects: [{ type: 'clear_timer' }, { type: 'arm_timer', delayMs: waitMs, force: true }],
		}
	}

	const requestId = state.nextRequestId
	return {
		state: {
			...state,
			phase: 'running_batch',
			activeRequestId: requestId,
			activeBatchLo: first.pcm[0],
			nextRequestId: requestId + 1,
			queueFirstQueuedAtMs: firstQueuedAt,
		},
		effects: [
			{ type: 'clear_timer' },
			{
				type: 'start_batch',
				requestId,
				packPrefix: prefix,
				batchLo: first.pcm[0],
			},
		],
	}
}

export function stepCalibrationTrackFsm(
	state: CalibrationTrackFsmState,
	input: CalibrationTrackFsmInput,
	nowMs: number,
): { state: CalibrationTrackFsmState; effects: CalibrationTrackFsmEffect[] } {
	switch (input.type) {
		case 'drafts_enqueued': {
			if (input.rows.length === 0) return { state, effects: [] }
			const existingTurnIds = new Set(state.pendingRows.map((r) => r.turnId))
			const fresh = input.rows.filter((r) => !existingTurnIds.has(r.turnId))
			if (fresh.length === 0) return { state, effects: [] }
			const nextPending = [...state.pendingRows, ...fresh]
			const nextFirstQueuedAt =
				state.pendingRows.length === 0 ? nowMs : state.queueFirstQueuedAtMs || nowMs
			const updated: CalibrationTrackFsmState = {
				...state,
				pendingRows: nextPending,
				queueFirstQueuedAtMs: nextFirstQueuedAt,
			}
			if (updated.activeRequestId !== null) {
				return { state: updated, effects: [] }
			}
			return evaluateScheduleTransition(updated, nowMs, false, input.hasProvider)
		}

		case 'non_take0_frontier': {
			const nextFrontiers = [...state.nonTake0Frontiers, input.frontier].sort(
				(a, b) => a.loSample - b.loSample || a.hiSample - b.hiSample,
			)
			const drained = drainContiguousFrontiers({
				...state,
				nonTake0Frontiers: nextFrontiers,
			})
			return { state: drained, effects: [] }
		}

		case 'timer_fired': {
			if (state.activeRequestId !== null) return { state, effects: [] }
			return evaluateScheduleTransition(state, nowMs, input.force, input.hasProvider)
		}

		case 'batch_completed': {
			if (state.activeRequestId === null || input.requestId !== state.activeRequestId) {
				return { state, effects: [] }
			}

			let nextPending = [...state.pendingRows]
			if (input.consumedCount > 0) {
				nextPending = nextPending.slice(input.consumedCount)
			} else if (input.incrementedRetriesCount && input.incrementedRetriesCount > 0) {
				nextPending = nextPending.map((row, idx) =>
					idx < input.incrementedRetriesCount! ? { ...row, retryCount: row.retryCount + 1 } : row,
				)
			}

			let consecutiveErrors = state.consecutiveErrors
			let cooldownUntilMs = state.cooldownUntilMs
			let authDisabled = state.authDisabled

			if (input.outcome === 'progressed') {
				consecutiveErrors = 0
				cooldownUntilMs = 0
			} else if (input.outcome === 'auth_error') {
				consecutiveErrors += 1
				authDisabled = true
			} else if (input.outcome === 'rate_limited') {
				consecutiveErrors += 1
				const retryMs =
					input.retryAfterMs ?? Math.min(60_000, 5_000 * 2 ** Math.max(0, consecutiveErrors - 1))
				cooldownUntilMs = Math.max(cooldownUntilMs, nowMs + retryMs)
			} else if (input.outcome === 'retryable_error' || input.outcome === 'exhausted') {
				consecutiveErrors += 1
				const backoffMs = Math.min(30_000, 3_000 * 2 ** Math.max(0, consecutiveErrors - 1))
				cooldownUntilMs = Math.max(cooldownUntilMs, nowMs + backoffMs)
			}

			const baseAfter: CalibrationTrackFsmState = drainContiguousFrontiers({
				...state,
				activeRequestId: null,
				activeBatchLo: null,
				consecutiveErrors,
				cooldownUntilMs,
				authDisabled,
				pendingRows: nextPending,
				queueFirstQueuedAtMs:
					nextPending.length === 0
						? 0
						: input.outcome === 'progressed' || input.outcome === 'exhausted'
							? nowMs
							: state.queueFirstQueuedAtMs || nowMs,
				authWatermark:
					input.nextAuthWatermark !== undefined ? input.nextAuthWatermark : state.authWatermark,
				authRegion: input.nextAuthRegion !== undefined ? input.nextAuthRegion : state.authRegion,
				committedSuffix:
					input.nextCommittedSuffix !== undefined
						? input.nextCommittedSuffix
						: state.committedSuffix,
				heldHead: input.nextHeldHead !== undefined ? input.nextHeldHead : state.heldHead,
				prevTurn: input.nextPrevTurn !== undefined ? input.nextPrevTurn : state.prevTurn,
			})

			if (input.outcome === 'aborted') {
				return {
					state: {
						...baseAfter,
						phase: baseAfter.pendingRows.length === 0 ? 'idle' : 'accumulating',
					},
					effects: [{ type: 'clear_timer' }],
				}
			}

			if (baseAfter.pendingRows.length === 0) {
				return {
					state: {
						...baseAfter,
						phase: 'idle',
						queueFirstQueuedAtMs: 0,
					},
					effects: [{ type: 'clear_timer' }],
				}
			}

			if (baseAfter.authDisabled) {
				return {
					state: {
						...baseAfter,
						phase: 'cooldown',
					},
					effects: [{ type: 'clear_timer' }],
				}
			}

			if (input.outcome === 'progressed' && nowMs >= baseAfter.cooldownUntilMs) {
				// Never propagate force=true across batches!
				return evaluateScheduleTransition(baseAfter, nowMs, false, input.hasProvider)
			}

			const delayMs = Math.max(
				CALIBRATION_RETRY_BACKOFF_MS,
				baseAfter.cooldownUntilMs > nowMs ? baseAfter.cooldownUntilMs - nowMs + 50 : 0,
			)
			return {
				state: {
					...baseAfter,
					phase: baseAfter.cooldownUntilMs > nowMs ? 'cooldown' : 'accumulating',
				},
				effects: [{ type: 'clear_timer' }, { type: 'arm_timer', delayMs, force: true }],
			}
		}

		case 'abort_and_clear': {
			const hadInFlight = state.activeRequestId !== null
			const nextPending = input.clearPending ? [] : state.pendingRows
			const cleared: CalibrationTrackFsmState = drainContiguousFrontiers({
				...state,
				phase: 'idle',
				activeRequestId: null,
				activeBatchLo: null,
				queueFirstQueuedAtMs: nextPending.length === 0 ? 0 : state.queueFirstQueuedAtMs,
				pendingRows: nextPending,
			})
			const effects: CalibrationTrackFsmEffect[] = [{ type: 'clear_timer' }]
			if (hadInFlight) effects.push({ type: 'abort_in_flight' })
			return { state: cleared, effects }
		}
	}
}

export interface CalibrationTrackAcousticContext {
	readonly writtenThrough: number
	readonly settledThrough: number
	readonly diarEnabled: boolean
	readonly inspectAuthorizedSegment: (
		lo: number,
		hi: number,
		leftContextSamples: number,
	) => { kind: 'muted'; end: number } | { kind: 'authorized'; sendLo: number; segHi: number }
	readonly isVerifiedSilence: (
		lo: number,
		hi: number,
		mode?: 'default' | 'post_empty_asr',
	) => boolean
	readonly snapshotDiarForWindow: (span: SampleSpan) => DiarSnapshot | null
}

export interface CalibrationCompletedInfo {
	readonly meetingId: string
	readonly track: AudioTrack
	readonly committed: AuthoritativeBatchWindowResult
	readonly providerId: string
	readonly providerModel: string
	readonly latencyMs: number
	readonly audioMs: number
	readonly inputBytes: number
}

export interface CalibrationWorkerControllerOptions {
	readonly clock: ClockPort
	readonly pipelineBus: PipelineBus
	readonly timelineStore: TimelineStore
	readonly batchDeadlineMs?: number
	readonly getMode: (meetingId: string) => RecordingMode
	readonly getDestinationPolicy: (meetingId: string) => AudioDestinationPolicy
	readonly getBatchProvider: (
		meetingId: string,
		destinationPolicy: AudioDestinationPolicy,
	) => LiveBatchProvider | null
	readonly getDecision2Client?: () => Decision2Client | null
	readonly getLiteralCleanupClient?: () => LiteralCleanupClient | null
	readonly getWavWriter: (meetingId: string, track: AudioTrack) => IncrementalWavWriter | null
	readonly getTrackAcousticContext: (
		meetingId: string,
		track: AudioTrack,
	) => CalibrationTrackAcousticContext
	readonly getHotwordsBase: (meetingId: string) => {
		rawTerms: string[]
		attendeeNames: string[]
	}
	readonly resolveSpeaker: (
		meetingId: string,
		info: { track: AudioTrack; voice: string | null; speakerOverride?: string },
	) => string
	readonly onCalibrationStateChanged?: (info: {
		meetingId: string
		track: AudioTrack
		turnIds: readonly string[]
		status: 'calibrating' | 'draft'
	}) => void
	readonly onCalibrated?: (info: CalibrationCompletedInfo) => void
	readonly runWithApiCallLifecycle?: RunWithApiCallLifecycleFn
	readonly onEmitTelemetry?: (
		entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string },
	) => string
	readonly onRecordUsage?: (input: UsageEventInput) => void
}

interface MeetingCalibrationContext {
	meetingId: string
	sessionEpoch: number
	mode: RecordingMode
	destinationPolicy: AudioDestinationPolicy
	hotwords: string[]
	stopped: boolean
	tracks: Record<AudioTrack, CalibrationTrackFsmState>
	timers: Record<AudioTrack, ClockTimerHandle | null>
	inFlightPromises: Record<AudioTrack, Promise<void> | null>
	aborts: Record<AudioTrack, AbortController | null>
	calibratingTurnIds: Record<AudioTrack, Set<string>>
	scriptSamples: Record<AudioTrack, { cjkChars: number; latinWords: number; windows: number }>
}

function toSeamTokenEvidence(
	track: AudioTrack,
	fragments: readonly CommittedSeamFragment[],
): SeamTokenEvidence[] {
	return fragments.map((f) => ({
		track,
		speakerHint: null,
		normText: f.text.toLowerCase().replace(NORM_STRIP_RE, ''),
		loSample: f.loSample,
		hiSample: f.hiSample,
		piece: f.text,
	}))
}

function isWavBufferSilence(
	wavBuffer: Buffer,
	sliceLoSample: number,
	targetLo: number,
	targetHi: number,
): boolean {
	const totalSamples = Math.max(0, Math.floor((wavBuffer.byteLength - 44) / 2))
	const relLo = Math.max(0, Math.min(totalSamples, Math.round(targetLo - sliceLoSample)))
	const relHi = Math.max(relLo, Math.min(totalSamples, Math.round(targetHi - sliceLoSample)))
	if (relHi <= relLo) return true
	const pcm = new Int16Array(relHi - relLo)
	for (let i = 0; i < pcm.length; i++) {
		pcm[i] = wavBuffer.readInt16LE(44 + (relLo + i) * 2)
	}
	return isAcousticSilenceFromPcm16(pcm, { mode: 'post_empty_asr' })
}

export class CalibrationWorkerController {
	private readonly opts: CalibrationWorkerControllerOptions
	private readonly batchDeadlineMs: number
	private readonly meetings = new Map<string, MeetingCalibrationContext>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: CalibrationWorkerControllerOptions) {
		this.opts = options
		this.batchDeadlineMs = Math.max(200, options.batchDeadlineMs ?? CALIBRATION_WINDOW_DEADLINE_MS)

		const mailboxOpts = {
			kind: 'persistent' as const,
			capacity: 64,
			rehydrateLowWatermark: 32,
		}

		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'session.phase_changed',
				'CalibrationWorkerFSM',
				(ev) => {
					const ctx = this.getOrCreateMeeting(ev.meetingId, ev.sessionEpoch)
					ctx.sessionEpoch = ev.sessionEpoch
					ctx.mode = ev.payload.mode
					ctx.destinationPolicy = ev.payload.destinationPolicy
					if (
						ev.payload.phase === 'discarded' ||
						ev.payload.phase === 'draining' ||
						ev.payload.phase === 'finalizing' ||
						ev.payload.phase === 'completed'
					) {
						ctx.stopped = true
						const clearPending = ev.payload.phase === 'discarded'
						this.dispatchTrack(ctx, 'mic', { type: 'abort_and_clear', clearPending })
						this.dispatchTrack(ctx, 'remote', { type: 'abort_and_clear', clearPending })
						if (ev.payload.phase === 'discarded') {
							this.meetings.delete(ev.meetingId)
						}
						return
					}
					ctx.stopped = false
					if (ev.payload.phase === 'recording') {
						this.rehydrateFromStore(ev.meetingId, ev.sessionEpoch)
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'hotwords.updated',
				'CalibrationWorkerFSM',
				(ev) => {
					const ctx = this.meetings.get(ev.meetingId)
					if (ctx) ctx.hotwords = [...ev.payload.hotwords]
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'window.settled',
				'CalibrationWorkerFSM',
				(ev) => {
					const ctx = this.getOrCreateMeeting(ev.meetingId, ev.sessionEpoch)
					if (ctx.stopped) return
					const { track, region, loSample, hiSample, owner, calibrationStatus, admittedRows } =
						ev.payload
					if (
						owner === 'realtime_take0' &&
						calibrationStatus === 'pending' &&
						admittedRows.length > 0
					) {
						const nowMs = this.opts.clock.now()
						const rows = admittedRows.map((r) => this.toDraftRow(r, nowMs))
						for (const r of rows) {
							this.observeScriptSample(ctx, track, r.take0Text)
						}
						this.dispatchTrack(ctx, track, {
							type: 'drafts_enqueued',
							rows,
							hasProvider: this.getAuthorizedProvider(ctx) !== null,
						})
					} else if (owner !== 'realtime_take0' || calibrationStatus === 'not_applicable') {
						this.dispatchTrack(ctx, track, {
							type: 'non_take0_frontier',
							frontier: {
								region,
								loSample,
								hiSample,
								committedSuffix: toSeamTokenEvidence(track, ev.payload.committedSuffix),
							},
						})
					}
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'gap.recorded',
				'CalibrationWorkerFSM',
				(ev) => {
					const ctx = this.getOrCreateMeeting(ev.meetingId, ev.sessionEpoch)
					if (ctx.stopped) return
					this.dispatchTrack(ctx, ev.payload.track, {
						type: 'non_take0_frontier',
						frontier: {
							region: ev.payload.region,
							loSample: ev.payload.loSample,
							hiSample: ev.payload.hiSample,
							committedSuffix: [],
						},
					})
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.backfilled',
				'CalibrationWorkerFSM',
				(ev) => {
					const ctx = this.getOrCreateMeeting(ev.meetingId, ev.sessionEpoch)
					if (ctx.stopped) return
					this.dispatchTrack(ctx, ev.payload.track, {
						type: 'non_take0_frontier',
						frontier: {
							region: ev.payload.region,
							loSample: ev.payload.loSample,
							hiSample: ev.payload.hiSample,
							committedSuffix: [],
						},
					})
				},
				mailboxOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.fenced',
				'CalibrationWorkerFSM',
				(ev) => {
					const ctx = this.meetings.get(ev.meetingId)
					if (!ctx || ctx.stopped) return
					// Trigger re-evaluation if idle/accumulating and leading pending row became fenced
					const fencedSet = new Set(ev.payload.turnIds)
					for (const tr of ['mic', 'remote'] as const) {
						const st = ctx.tracks[tr]
						if (
							st.activeRequestId === null &&
							st.pendingRows.length > 0 &&
							fencedSet.has(st.pendingRows[0]!.turnId)
						) {
							this.dispatchTrack(ctx, tr, {
								type: 'timer_fired',
								force: true,
								hasProvider: this.getAuthorizedProvider(ctx) !== null,
							})
						}
					}
				},
				mailboxOpts,
			),
		)
	}

	private getOrCreateMeeting(meetingId: string, sessionEpoch: number): MeetingCalibrationContext {
		let ctx = this.meetings.get(meetingId)
		if (!ctx) {
			ctx = {
				meetingId,
				sessionEpoch,
				mode: this.opts.getMode(meetingId),
				destinationPolicy: this.opts.getDestinationPolicy(meetingId),
				hotwords: [],
				stopped: false,
				tracks: {
					mic: createInitialCalibrationTrackFsmState('mic'),
					remote: createInitialCalibrationTrackFsmState('remote'),
				},
				timers: { mic: null, remote: null },
				inFlightPromises: { mic: null, remote: null },
				aborts: { mic: null, remote: null },
				calibratingTurnIds: { mic: new Set(), remote: new Set() },
				scriptSamples: {
					mic: { cjkChars: 0, latinWords: 0, windows: 0 },
					remote: { cjkChars: 0, latinWords: 0, windows: 0 },
				},
			}
			this.meetings.set(meetingId, ctx)
		} else if (sessionEpoch > 0) {
			ctx.sessionEpoch = sessionEpoch
		}
		return ctx
	}

	private toDraftRow(r: AdmittedCalibrationDraftRow, nowMs: number): CalibrationDraftRow {
		return {
			turnId: r.turnId,
			track: r.track,
			region: r.region,
			blockSeq: r.blockSeq,
			base: [r.firstPiece, r.afterPiece],
			pcm: [r.pcm[0], r.pcm[1]],
			speaker: r.speaker,
			voice: r.voice,
			take0Text: r.text,
			windowKey: { ...r.windowKey },
			admittedAtMs: nowMs,
			retryCount: 0,
		}
	}

	private observeScriptSample(
		ctx: MeetingCalibrationContext,
		track: AudioTrack,
		text: string,
	): void {
		const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
		const latin = (text.match(/[A-Za-z]{2,}/g) ?? []).length
		if (cjk === 0 && latin === 0) return
		const entry = ctx.scriptSamples[track]
		entry.cjkChars += cjk
		entry.latinWords += latin
		entry.windows += 1
	}

	private getDominantScript(
		ctx: MeetingCalibrationContext,
		track: AudioTrack,
	): 'neutral' | 'zh' | 'en' {
		const entry = ctx.scriptSamples[track]
		if (entry.windows < 2) return 'neutral'
		const synthetic = `${'中'.repeat(Math.min(entry.cjkChars, 400))} ${'word '.repeat(Math.min(entry.latinWords, 400))}`
		return detectDominantScript(synthetic)
	}

	private getAuthorizedProvider(ctx: MeetingCalibrationContext): LiveBatchProvider | null {
		const destinationPolicy = this.opts.getDestinationPolicy(ctx.meetingId)
		ctx.destinationPolicy = destinationPolicy
		const provider = this.opts.getBatchProvider(ctx.meetingId, destinationPolicy)
		if (!provider) return null
		if (destinationPolicy === 'local_only' && !isLoopbackLocalBatchProvider(provider)) {
			return null
		}
		return provider
	}

	hasPendingCalibrationTurn(meetingId: string, turnId: string): boolean {
		const ctx = this.meetings.get(meetingId)
		if (!ctx) return false
		return (
			ctx.tracks.mic.pendingRows.some((r) => r.turnId === turnId) ||
			ctx.tracks.remote.pendingRows.some((r) => r.turnId === turnId)
		)
	}

	isCalibratingTurn(meetingId: string, turnId: string): boolean {
		const ctx = this.meetings.get(meetingId)
		if (!ctx) return false
		return ctx.calibratingTurnIds.mic.has(turnId) || ctx.calibratingTurnIds.remote.has(turnId)
	}

	getTrackState(meetingId: string, track: AudioTrack): CalibrationTrackFsmState | undefined {
		return this.meetings.get(meetingId)?.tracks[track]
	}

	async cancelAndAwaitMeeting(meetingId: string): Promise<void> {
		const ctx = this.meetings.get(meetingId)
		if (!ctx) return
		ctx.stopped = true
		this.dispatchTrack(ctx, 'mic', { type: 'abort_and_clear', clearPending: false })
		this.dispatchTrack(ctx, 'remote', { type: 'abort_and_clear', clearPending: false })
		await Promise.all([
			ctx.inFlightPromises.mic?.catch(() => {}),
			ctx.inFlightPromises.remote?.catch(() => {}),
		])
	}

	enforceLocalOnlyPolicy(meetingId: string): void {
		const ctx = this.meetings.get(meetingId)
		if (!ctx) return
		ctx.destinationPolicy = 'local_only'
		// Cancel ANY in-flight batch (including ones still reading WAV before creating AbortController)
		// so next tick re-evaluates policy and verifies loopback-only local provider.
		for (const tr of ['mic', 'remote'] as const) {
			if (ctx.tracks[tr].activeRequestId !== null || ctx.aborts[tr] !== null) {
				this.dispatchTrack(ctx, tr, { type: 'abort_and_clear', clearPending: false })
			}
		}
	}

	async drainAllForTest(meetingId: string): Promise<void> {
		const ctx = this.meetings.get(meetingId)
		if (!ctx) return
		for (const tr of ['remote', 'mic'] as const) {
			let guard = 0
			while (!ctx.stopped && guard < 16) {
				guard += 1
				if (ctx.inFlightPromises[tr]) {
					await ctx.inFlightPromises[tr]?.catch(() => {})
				}
				if (ctx.tracks[tr].pendingRows.length === 0) break
				const beforeId = ctx.tracks[tr].nextRequestId
				this.dispatchTrack(ctx, tr, {
					type: 'timer_fired',
					force: true,
					hasProvider: this.getAuthorizedProvider(ctx) !== null,
				})
				if (ctx.tracks[tr].nextRequestId === beforeId && !ctx.inFlightPromises[tr]) {
					break
				}
				if (ctx.inFlightPromises[tr]) {
					await ctx.inFlightPromises[tr]?.catch(() => {})
				}
			}
		}
	}

	rehydrateFromStore(meetingId: string, sessionEpoch: number): void {
		const vault = this.opts.timelineStore.vault
		const detail = vault.getMeeting(meetingId)
		if (!detail) return
		const journal = vault.getCaptureJournalState(meetingId)
		if (!journal.hasPendingCalibration) return
		const ctx = this.getOrCreateMeeting(meetingId, sessionEpoch)
		if (ctx.stopped) return

		const timeline = vault.loadMeetingTimeline(meetingId)
		const turnsById = new Map(detail.turns.map((t) => [t.id, t] as const))
		const nowMs = this.opts.clock.now()

		for (const track of ['remote', 'mic'] as const) {
			const pendingWindows = journal.pendingCalibration
				.filter(
					(w) =>
						w.track === track &&
						w.calibrationStatus !== 'failed' &&
						w.retryCount < 3 &&
						w.turnIds.length > 0,
				)
				.sort((a, b) => a.loSample - b.loSample)
			if (pendingWindows.length === 0) continue

			const trackBlocks = timeline.blocks.filter((b) => b.track === track)
			const cutClips = timeline.clips.filter(
				(c): c is Extract<TimelineClip, { kind: 'cut.auto' | 'cut.ai' }> =>
					c.track === track && (c.kind === 'cut.auto' || c.kind === 'cut.ai'),
			)

			const reconstructed: CalibrationDraftRow[] = []
			for (const w of pendingWindows) {
				for (const turnId of w.turnIds) {
					const turn = turnsById.get(turnId)
					if (!turn) continue
					let chosen: Extract<TimelineClip, { kind: 'cut.auto' | 'cut.ai' }> | null = null
					let stIdx = -1
					for (const clip of cutClips) {
						const idx = clip.value.starts.findIndex((s) => s.id === turnId)
						if (idx < 0) continue
						const candSt = clip.value.starts[idx]!
						const candBlock = trackBlocks.find(
							(b) => b.first <= candSt.at && candSt.at < b.first + b.pieces.length,
						)
						const overlaps =
							candBlock !== undefined &&
							candBlock.pcm[0] < w.hiSample &&
							w.loSample < candBlock.pcm[1]
						if (overlaps && (!chosen || clip.kind === 'cut.ai')) {
							chosen = clip
							stIdx = idx
						} else if (!chosen) {
							chosen = clip
							stIdx = idx
						}
					}
					if (!chosen || stIdx < 0) continue
					const st = chosen.value.starts[stIdx]!
					const nextSt = chosen.value.starts[stIdx + 1]
					const base: SampleSpan = [st.at, nextSt ? nextSt.at : chosen.value.base[1]]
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
					reconstructed.push({
						turnId,
						track,
						region: block.region,
						blockSeq: block.seq,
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
						admittedAtMs: nowMs,
						retryCount: w.retryCount,
					})
				}
			}

			if (reconstructed.length > 0) {
				this.dispatchTrack(ctx, track, {
					type: 'drafts_enqueued',
					rows: reconstructed,
					hasProvider: this.getAuthorizedProvider(ctx) !== null,
				})
			}
		}
	}

	private dispatchTrack(
		ctx: MeetingCalibrationContext,
		track: AudioTrack,
		input: CalibrationTrackFsmInput,
	): void {
		const res = stepCalibrationTrackFsm(ctx.tracks[track], input, this.opts.clock.now())
		ctx.tracks[track] = res.state
		for (const eff of res.effects) {
			if (eff.type === 'clear_timer') {
				this.opts.clock.clearTimeout(ctx.timers[track])
				ctx.timers[track] = null
			} else if (eff.type === 'arm_timer') {
				this.opts.clock.clearTimeout(ctx.timers[track])
				const forceFlag = eff.force
				ctx.timers[track] = this.opts.clock.setTimeout(() => {
					ctx.timers[track] = null
					if (ctx.stopped) return
					this.dispatchTrack(ctx, track, {
						type: 'timer_fired',
						force: forceFlag,
						hasProvider: this.getAuthorizedProvider(ctx) !== null,
					})
				}, eff.delayMs)
			} else if (eff.type === 'abort_in_flight') {
				ctx.aborts[track]?.abort()
				ctx.aborts[track] = null
			} else if (eff.type === 'start_batch') {
				const task = this.executeBatch(ctx, track, eff.requestId, eff.packPrefix)
					.catch(() => {})
					.finally(() => {
						if (ctx.inFlightPromises[track] === task) {
							ctx.inFlightPromises[track] = null
						}
					})
				ctx.inFlightPromises[track] = task
			}
		}
	}

	private publishCalibrationState(
		ctx: MeetingCalibrationContext,
		track: AudioTrack,
		turnIds: readonly string[],
		state: 'calibrating' | 'draft',
	): void {
		if (turnIds.length === 0) return
		this.opts.pipelineBus.publish(
			{
				meetingId: ctx.meetingId,
				sessionEpoch: ctx.sessionEpoch,
				type: 'calibration.state_changed',
				payload: { track, turnIds, state },
			},
			'CalibrationWorkerFSM',
		)
		this.opts.onCalibrationStateChanged?.({
			meetingId: ctx.meetingId,
			track,
			turnIds,
			status: state,
		})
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

	private async executeBatch(
		ctx: MeetingCalibrationContext,
		track: AudioTrack,
		requestId: number,
		rawBatch: readonly CalibrationDraftRow[],
	): Promise<void> {
		const store = this.opts.timelineStore
		const vault = store.vault
		const { meetingId, sessionEpoch } = ctx

		if (ctx.stopped || rawBatch.length === 0) {
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'aborted',
				consumedCount: 0,
				hasProvider: false,
			})
			return
		}

		const provider = this.getAuthorizedProvider(ctx)
		if (!provider) {
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'aborted',
				consumedCount: 0,
				hasProvider: false,
			})
			return
		}

		const first = rawBatch[0]!
		const preFencedIds = vault.getCalibrationFencedTurnIds(meetingId, rawBatch)
		if (preFencedIds.has(first.turnId)) {
			let leadingFencedCount = 0
			while (
				leadingFencedCount < rawBatch.length &&
				preFencedIds.has(rawBatch[leadingFencedCount]!.turnId)
			) {
				leadingFencedCount += 1
			}
			const fencedSlice = rawBatch.slice(0, leadingFencedCount)
			const lastFencedHi = fencedSlice[fencedSlice.length - 1]!.pcm[1]
			store.updateCalibrationJournalStatus({
				meetingId,
				sessionEpoch,
				track,
				windowKeys: fencedSlice.map((r) => r.windowKey),
				status: 'skipped_fenced',
				skippedTurnIds: fencedSlice.map((r) => r.turnId),
				skipReason: 'fenced',
			})
			const curAuthW = ctx.tracks[track].authWatermark
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'progressed',
				consumedCount: leadingFencedCount,
				nextAuthWatermark: curAuthW === null || curAuthW < lastFencedHi ? lastFencedHi : curAuthW,
				nextAuthRegion: first.region,
				nextHeldHead: [],
				nextPrevTurn: null,
				hasProvider: this.getAuthorizedProvider(ctx) !== null,
			})
			return
		}

		const batch: CalibrationDraftRow[] = []
		for (const row of rawBatch) {
			if (preFencedIds.has(row.turnId)) break
			// Never pack two same-track drafts into one M->N batch across an interleaved opposite-track turn
			if (
				batch.length > 0 &&
				vault.hasInterleavedOtherTrackTurn(
					meetingId,
					track,
					batch[batch.length - 1]!.turnId,
					row.turnId,
				)
			) {
				break
			}
			batch.push(row)
		}

		// Mutual-exclusion claim on journal windows against StopGapRecoveryFSM
		const claimedKeys: Array<CalibrationDraftRow['windowKey']> = []
		const seenClaimKeys = new Set<string>()
		let claimConflict = false
		for (const row of batch) {
			const k = `${row.windowKey.track}:${row.windowKey.region}:${row.windowKey.loSample}:${row.windowKey.hiSample}`
			if (seenClaimKeys.has(k)) continue
			seenClaimKeys.add(k)
			if (store.tryClaimJournalWindow(meetingId, row.windowKey, 'calibration_worker')) {
				claimedKeys.push(row.windowKey)
			} else {
				claimConflict = true
				break
			}
		}

		const releaseClaims = () => {
			for (const wk of claimedKeys) {
				store.releaseJournalWindow(meetingId, wk, 'calibration_worker')
			}
		}

		if (claimConflict) {
			releaseClaims()
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'retryable_error',
				consumedCount: 0,
				hasProvider: this.getAuthorizedProvider(ctx) !== null,
			})
			return
		}

		const writer = this.opts.getWavWriter(meetingId, track)
		if (!writer || writer.isBroken) {
			releaseClaims()
			store.updateCalibrationJournalStatus({
				meetingId,
				sessionEpoch,
				track,
				windowKeys: batch.map((r) => r.windowKey),
				status: 'failed',
				incrementRetry: true,
				skippedTurnIds: batch.map((r) => r.turnId),
				skipReason: 'exhausted',
			})
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'exhausted',
				consumedCount: batch.length,
				hasProvider: this.getAuthorizedProvider(ctx) !== null,
			})
			return
		}

		const acoustic = this.opts.getTrackAcousticContext(meetingId, track)
		const trackState = ctx.tracks[track]
		const batchLo = batch[0]!.pcm[0]
		const batchHi = batch[batch.length - 1]!.pcm[1]
		const regionChanged = trackState.authRegion !== first.region
		const storedAuthW = trackState.authWatermark
		const seamGapExceeded = storedAuthW !== null && batchLo - storedAuthW > 8 * TIMELINE_SAMPLE_RATE
		const authW =
			regionChanged || storedAuthW === null || seamGapExceeded
				? batchLo
				: Math.max(
						Math.max(0, batchLo - CALIBRATION_LEFT_CONTEXT_SAMPLES),
						Math.min(batchHi, storedAuthW),
					)
		const candidatePrev = regionChanged || seamGapExceeded ? null : trackState.prevTurn
		const prevEndSamples = candidatePrev
			? Math.round((candidatePrev.endMs * TIMELINE_SAMPLE_RATE) / 1000)
			: 0
		const prevTurnForRun =
			candidatePrev &&
			batchLo - prevEndSamples <= 8 * TIMELINE_SAMPLE_RATE &&
			!vault.hasInterleavedOtherTrackTurn(meetingId, track, candidatePrev.turnId, batch[0]!.turnId)
				? candidatePrev
				: null

		const leftContextSamples =
			regionChanged || seamGapExceeded ? 0 : CALIBRATION_LEFT_CONTEXT_SAMPLES
		const seg = acoustic.inspectAuthorizedSegment(
			Math.min(batchLo, authW),
			batchHi,
			leftContextSamples,
		)
		if (seg.kind === 'muted') {
			releaseClaims()
			store.updateCalibrationJournalStatus({
				meetingId,
				sessionEpoch,
				track,
				windowKeys: batch.map((r) => r.windowKey),
				status: 'done',
				skippedTurnIds: batch.map((r) => r.turnId),
				skipReason: 'muted',
			})
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'progressed',
				consumedCount: batch.length,
				nextAuthWatermark: Math.max(authW, batchHi),
				nextAuthRegion: first.region,
				hasProvider: this.getAuthorizedProvider(ctx) !== null,
			})
			return
		}

		const isLocalProvider = isLoopbackLocalBatchProvider(provider)
		let sendLo = seg.sendLo
		const publishedSamples = Math.max(writer.samplesWritten, acoustic.writtenThrough)
		const rightBound = isLocalProvider
			? publishedSamples
			: Math.min(publishedSamples, acoustic.settledThrough)
		let sendHi = Math.min(rightBound, seg.segHi + CALIBRATION_RIGHT_CONTEXT_SAMPLES)
		if (sendHi <= sendLo) {
			releaseClaims()
			store.updateCalibrationJournalStatus({
				meetingId,
				sessionEpoch,
				track,
				windowKeys: batch.map((r) => r.windowKey),
				status: 'failed',
				incrementRetry: true,
				skippedTurnIds: batch.map((r) => r.turnId),
				skipReason: 'exhausted',
			})
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'exhausted',
				consumedCount: batch.length,
				hasProvider: this.getAuthorizedProvider(ctx) !== null,
			})
			return
		}

		const destinationPolicy = this.opts.getDestinationPolicy(meetingId)
		if (
			!isLocalProvider &&
			!store.isCloudAudioAllowed(meetingId, {
				track,
				loSample: sendLo,
				hiSample: sendHi,
				requirePositiveJournal: true,
			})
		) {
			const clampedLo = Math.max(sendLo, batchLo)
			const clampedHi = Math.min(sendHi, batchHi)
			if (
				clampedHi > clampedLo &&
				(clampedLo !== sendLo || clampedHi !== sendHi) &&
				store.isCloudAudioAllowed(meetingId, {
					track,
					loSample: clampedLo,
					hiSample: clampedHi,
					requirePositiveJournal: true,
				})
			) {
				sendLo = clampedLo
				sendHi = clampedHi
			} else {
				releaseClaims()
				store.updateCalibrationJournalStatus({
					meetingId,
					sessionEpoch,
					track,
					windowKeys: batch.map((r) => r.windowKey),
					status: 'skipped_fenced',
					skippedTurnIds: batch.map((r) => r.turnId),
					skipReason: 'fenced',
				})
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome: 'progressed',
					consumedCount: batch.length,
					hasProvider: this.getAuthorizedProvider(ctx) !== null,
				})
				return
			}
		}

		const batchTurnIds = batch.map((r) => r.turnId)
		for (const id of batchTurnIds) ctx.calibratingTurnIds[track].add(id)
		this.publishCalibrationState(ctx, track, batchTurnIds, 'calibrating')

		const audioMs = Math.round(((sendHi - sendLo) * 1000) / TIMELINE_SAMPLE_RATE)
		const modelLabel = provider.modelName ?? provider.id
		const useLifecycleGateway = Boolean(this.opts.runWithApiCallLifecycle)
		const telemetryId = useLifecycleGateway
			? null
			: this.opts.onEmitTelemetry?.({
					kind: 'batch',
					status: 'running',
					label: `Batch 精校 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${(audioMs / 1000).toFixed(1)}s · ${batch.length} 段草稿`,
					model: modelLabel,
					meetingId,
				})
		const t0 = this.opts.clock.perfNow()
		let telemetryClosed = useLifecycleGateway
		const closeTelemetry = (info: {
			status: 'ok' | 'fallback' | 'error'
			label: string
			detail?: string
		}) => {
			if (telemetryClosed) return
			telemetryClosed = true
			this.opts.onEmitTelemetry?.({
				...(telemetryId ? { id: telemetryId } : {}),
				kind: 'batch',
				status: info.status,
				label: info.label,
				detail: info.detail,
				model: modelLabel,
				latencyMs: Math.max(0, Math.round(this.opts.clock.perfNow() - t0)),
				meetingId,
			})
		}

		const mode = this.opts.getMode(meetingId)
		const diarForBatch = track === 'remote' || mode === 'mic'
		let res: BatchWindowResult | null = null
		let lastErr: unknown = null
		let policyRevoked = false

		const canSendAudioNow = (): boolean => {
			if (isLocalProvider) return true
			if (
				ctx.destinationPolicy === 'local_only' ||
				this.opts.getDestinationPolicy(meetingId) === 'local_only'
			) {
				return false
			}
			return store.isCloudAudioAllowed(meetingId, {
				track,
				loSample: sendLo,
				hiSample: sendHi,
				requirePositiveJournal: true,
			})
		}

		try {
			const slice = await readOpenWavSampleSliceAsync({
				filePath: writer.path,
				loSample: sendLo,
				hiSample: sendHi,
				publishedSamples,
			})
			if (!canSendAudioNow()) {
				policyRevoked = true
			}
			const wavBytes = slice.wavBuffer.byteLength
			const hotwordBase = this.opts.getHotwordsBase(meetingId)
			const hotwords = buildBilingualSafeHotwords({
				rawHotwords: hotwordBase.rawTerms,
				attendeeChineseNames: hotwordBase.attendeeNames.filter((n) => /[\u4e00-\u9fff]/.test(n)),
				dominantScript: this.getDominantScript(ctx, track),
			})

			for (let attempt = 0; attempt < 2 && !policyRevoked; attempt++) {
				if (ctx.stopped || ctx.tracks[track].activeRequestId !== requestId) break
				if (!canSendAudioNow()) {
					policyRevoked = true
					break
				}
				const controller = new AbortController()
				ctx.aborts[track] = controller
				let attemptTimedOut = false
				const timer = this.opts.clock.setTimeout(() => {
					attemptTimedOut = true
					controller.abort()
				}, this.batchDeadlineMs)
				try {
					const invokeBatch = async () => {
						const raw = await new Promise<BatchWindowResult>((resolve, reject) => {
							const onAbort = () =>
								reject(
									new BatchSttError(
										'aborted',
										attemptTimedOut
											? `Batch window timed out after ${this.batchDeadlineMs}ms`
											: 'Batch window aborted',
									),
								)
							if (
								attemptTimedOut ||
								controller.signal.aborted ||
								ctx.stopped ||
								ctx.tracks[track].activeRequestId !== requestId
							) {
								onAbort()
								return
							}
							controller.signal.addEventListener('abort', onAbort, { once: true })
							provider
								.transcribeBuffer({
									audioBuffer: slice.wavBuffer,
									mimeType: 'audio/wav',
									hotwords,
									enableDiarization: diarForBatch,
									timeoutMs: this.batchDeadlineMs,
									signal: controller.signal,
									audioMeta: {
										meetingId,
										track,
										loSample: sendLo,
										hiSample: sendHi,
										purpose: 'live_calibration',
									},
								})
								.then(
									(val) => {
										controller.signal.removeEventListener('abort', onAbort)
										if (
											attemptTimedOut ||
											controller.signal.aborted ||
											ctx.stopped ||
											ctx.tracks[track].activeRequestId !== requestId
										) {
											onAbort()
										} else {
											resolve(val)
										}
									},
									(err) => {
										controller.signal.removeEventListener('abort', onAbort)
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
									model: modelLabel,
									label: `Batch 精校 (${track === 'mic' ? '我' : '远端'})`,
									detail: `${(audioMs / 1000).toFixed(1)}s · ${batch.length} 段草稿`,
									signal: controller.signal,
									formatResult: () => ({
										status: 'ok',
										label: `Batch 精校完成 (${track === 'mic' ? '我' : '远端'})`,
										detail: `${(audioMs / 1000).toFixed(1)}s · ${batch.length} 段草稿`,
									}),
									formatError: (err) => ({
										status:
											controller.signal.aborted ||
											(err instanceof BatchSttError && err.kind === 'aborted')
												? 'fallback'
												: 'error',
										label:
											controller.signal.aborted ||
											(err instanceof BatchSttError && err.kind === 'aborted')
												? `Batch 精校已中止 (${track === 'mic' ? '我' : '远端'})`
												: `Batch 精校失败 (${track === 'mic' ? '我' : '远端'})`,
										detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
									}),
								},
								invokeBatch,
							)
						: await invokeBatch()
					res = rawRes
					break
				} catch (err) {
					lastErr = err
					const retryable =
						attempt === 0 &&
						!(
							err instanceof BatchSttError &&
							(err.kind === 'auth' ||
								err.kind === 'invalid_input' ||
								err.kind === 'rate_limited' ||
								err.kind === 'aborted')
						)
					if (
						retryable &&
						!attemptTimedOut &&
						!controller.signal.aborted &&
						!ctx.stopped &&
						ctx.tracks[track].activeRequestId === requestId &&
						canSendAudioNow()
					) {
						await this.waitClockDelay(CALIBRATION_TRANSIENT_RETRY_DELAY_MS, controller.signal)
						continue
					}
					break
				} finally {
					this.opts.clock.clearTimeout(timer)
					if (ctx.aborts[track] === controller) {
						ctx.aborts[track] = null
					}
				}
			}

			if (policyRevoked) {
				closeTelemetry({
					status: 'fallback',
					label: `Batch 精校已拦截 (${track === 'mic' ? '我' : '远端'})`,
					detail: '本地隐私策略已收紧',
				})
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome: 'aborted',
					consumedCount: 0,
					hasProvider: this.getAuthorizedProvider(ctx) !== null,
				})
				return
			}

			if (ctx.stopped || ctx.tracks[track].activeRequestId !== requestId) {
				closeTelemetry({
					status: 'ok',
					label: `Batch 精校已中止 (${track === 'mic' ? '我' : '远端'})`,
					detail: '会话已结束',
				})
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome: 'aborted',
					consumedCount: 0,
					hasProvider: false,
				})
				return
			}

			if (!res) {
				const exhausted = batch.every((r) => r.retryCount + 1 >= 3)
				store.updateCalibrationJournalStatus({
					meetingId,
					sessionEpoch,
					track,
					windowKeys: batch.map((r) => r.windowKey),
					status: exhausted ? 'failed' : 'retrying',
					incrementRetry: true,
					...(exhausted ? { skippedTurnIds: batchTurnIds, skipReason: 'exhausted' as const } : {}),
				})
				if (!exhausted) {
					this.publishCalibrationState(ctx, track, batchTurnIds, 'draft')
				}
				closeTelemetry({
					status: 'error',
					label: `Batch 精校待重试 (${track === 'mic' ? '我' : '远端'})`,
					detail: lastErr instanceof Error ? lastErr.message.slice(0, 120) : 'request_failed',
				})
				const outcome =
					lastErr instanceof BatchSttError && lastErr.kind === 'auth'
						? 'auth_error'
						: lastErr instanceof BatchSttError && lastErr.kind === 'rate_limited'
							? 'rate_limited'
							: exhausted
								? 'exhausted'
								: 'retryable_error'
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome,
					consumedCount: exhausted ? batch.length : 0,
					incrementedRetriesCount: exhausted ? 0 : batch.length,
					retryAfterMs: lastErr instanceof BatchSttError ? lastErr.retryAfterMs : undefined,
					hasProvider: this.getAuthorizedProvider(ctx) !== null,
				})
				return
			}

			const extracted = extractAuthoritativeSentences({
				track,
				phrases: res.phrases,
				timingMode: res.timingMode,
				sendLo,
				sendHi,
				windowHi: batchHi,
				authWatermark: authW,
				committedSuffix: regionChanged ? [] : [...ctx.tracks[track].committedSuffix],
				heldHead: regionChanged ? [] : [...ctx.tracks[track].heldHead],
				isEndFlush: false,
			})

			const latestAcoustic = this.opts.getTrackAcousticContext(meetingId, track)
			const isSilentOrCoveredTail =
				authW >= batchHi ||
				latestAcoustic.isVerifiedSilence(authW, batchHi, 'post_empty_asr') ||
				isWavBufferSilence(slice.wavBuffer, sendLo, authW, batchHi)

			if (extracted.sentences.length === 0 && !isSilentOrCoveredTail) {
				const exhausted = batch.every((r) => r.retryCount + 1 >= 3)
				store.updateCalibrationJournalStatus({
					meetingId,
					sessionEpoch,
					track,
					windowKeys: batch.map((r) => r.windowKey),
					status: exhausted ? 'failed' : 'retrying',
					incrementRetry: true,
					...(exhausted ? { skippedTurnIds: batchTurnIds, skipReason: 'exhausted' as const } : {}),
				})
				if (!exhausted) {
					this.publishCalibrationState(ctx, track, batchTurnIds, 'draft')
				}
				closeTelemetry({
					status: 'error',
					label: `Batch 覆盖不足待重试 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${batch.length} 段`,
				})
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome: exhausted ? 'exhausted' : 'retryable_error',
					consumedCount: exhausted ? batch.length : 0,
					incrementedRetriesCount: exhausted ? 0 : batch.length,
					hasProvider: this.getAuthorizedProvider(ctx) !== null,
				})
				return
			}

			// Step 2: Multimodal Decision 2 verdict (main slice <= settledThrough + prevTailWav independently authorized)
			let verdict: Decision2WindowVerdict | null = null
			const curSettledThrough = Math.max(
				latestAcoustic.settledThrough,
				vault.getCaptureJournalState(meetingId).settledThrough[track],
			)
			let d2Lo =
				extracted.sentences.length > 0
					? Math.max(sendLo, Math.min(authW, extracted.sentences[0]!.loSample))
					: sendLo
			let d2Hi =
				extracted.sentences.length > 0
					? Math.min(
							curSettledThrough,
							sendHi,
							Math.max(batchHi, extracted.sentences[extracted.sentences.length - 1]!.hiSample),
						)
					: sendLo
			let d2MainAuthorized =
				destinationPolicy === 'cloud_allowed' &&
				extracted.sentences.length > 0 &&
				d2Hi > d2Lo &&
				store.isCloudAudioAllowed(meetingId, {
					track,
					loSample: d2Lo,
					hiSample: d2Hi,
					requirePositiveJournal: true,
				})
			if (
				!d2MainAuthorized &&
				destinationPolicy === 'cloud_allowed' &&
				extracted.sentences.length > 0
			) {
				const clampedD2Lo = Math.max(d2Lo, batchLo)
				const clampedD2Hi = Math.min(d2Hi, batchHi, curSettledThrough)
				if (
					clampedD2Hi > clampedD2Lo &&
					store.isCloudAudioAllowed(meetingId, {
						track,
						loSample: clampedD2Lo,
						hiSample: clampedD2Hi,
						requirePositiveJournal: true,
					})
				) {
					d2Lo = clampedD2Lo
					d2Hi = clampedD2Hi
					d2MainAuthorized = true
				}
			}

			const d2Client = d2MainAuthorized ? (this.opts.getDecision2Client?.() ?? null) : null
			if (d2Client) {
				const d2Controller = new AbortController()
				ctx.aborts[track] = d2Controller
				const d2TelId = useLifecycleGateway
					? null
					: this.opts.onEmitTelemetry?.({
							kind: 'decision',
							status: 'running',
							label: `Decision 2 切分决策 (${track === 'mic' ? '我' : '远端'})`,
							detail: `${extracted.d2Candidates.length} 句候选`,
							model: d2Client.model,
							meetingId,
						})
				const d2T0 = this.opts.clock.perfNow()
				try {
					const curPublished = Math.max(writer.samplesWritten, latestAcoustic.writtenThrough)
					const curAudioSlice = await readOpenWavSampleSliceAsync({
						filePath: writer.path,
						loSample: d2Lo,
						hiSample: d2Hi,
						publishedSamples: curPublished,
					})

					let prevTailWav: Buffer | null = null
					let prevTailSpan: { loSample: number; hiSample: number } | null = null
					if (prevTurnForRun && prevTurnForRun.endMs > 0) {
						const prevEndSample = Math.min(
							curSettledThrough,
							curPublished,
							Math.round((prevTurnForRun.endMs * TIMELINE_SAMPLE_RATE) / 1000),
						)
						const prevLoSample = Math.max(0, prevEndSample - CALIBRATION_PREV_TAIL_SAMPLES)
						if (
							prevEndSample - prevLoSample >= Math.round(0.35 * TIMELINE_SAMPLE_RATE) &&
							store.isCloudAudioAllowed(meetingId, {
								track,
								loSample: prevLoSample,
								hiSample: prevEndSample,
								requirePositiveJournal: true,
							})
						) {
							try {
								const prevSlice = await readOpenWavSampleSliceAsync({
									filePath: writer.path,
									loSample: prevLoSample,
									hiSample: prevEndSample,
									publishedSamples: curPublished,
								})
								prevTailWav = prevSlice.wavBuffer
								prevTailSpan = { loSample: prevLoSample, hiSample: prevEndSample }
							} catch {
								prevTailWav = null
								prevTailSpan = null
							}
						}
					}

					if (
						ctx.stopped ||
						ctx.tracks[track].activeRequestId !== requestId ||
						ctx.destinationPolicy === 'local_only' ||
						this.opts.getDestinationPolicy(meetingId) === 'local_only' ||
						!store.isCloudAudioAllowed(meetingId, {
							track,
							loSample: d2Lo,
							hiSample: d2Hi,
							requirePositiveJournal: true,
						})
					) {
						throw new Error('Decision 2 aborted or policy tightened')
					}

					const invokeD2 = () =>
						d2Client.evaluateWindow({
							track,
							currentAudioWav: curAudioSlice.wavBuffer,
							prevTailAudioWav: prevTailWav,
							prevTailText: prevTurnForRun?.text,
							prevTurnChars: prevTurnForRun?.chars,
							prevTurnDurationSec: prevTurnForRun?.durationSec,
							prevTurnOpen: prevTurnForRun?.isOpen,
							prevSpeakerLabel: prevTurnForRun?.speaker,
							sentences: extracted.d2Candidates,
							glossary: hotwordBase.rawTerms,
							signal: d2Controller.signal,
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
									label: `Decision 2 切分决策 (${track === 'mic' ? '我' : '远端'})`,
									detail: `${extracted.d2Candidates.length} 句候选`,
									signal: d2Controller.signal,
									formatResult: (v) => ({
										status: 'ok',
										label: `Decision 2 决策完成 (${track === 'mic' ? '我' : '远端'})`,
										detail: `${v.boundaries.length} 处边界 · 口糊 ${v.disfluencyScore.toFixed(1)}`,
										model: v.model,
									}),
									formatError: (err) => ({
										status: 'fallback',
										label: `Decision 2 降级本地切分 (${track === 'mic' ? '我' : '远端'})`,
										detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
									}),
								},
								invokeD2,
							)
						: await invokeD2()
					if (d2TelId) {
						this.opts.onEmitTelemetry?.({
							id: d2TelId,
							kind: 'decision',
							status: 'ok',
							label: `Decision 2 决策完成 (${track === 'mic' ? '我' : '远端'})`,
							detail: `${verdict.boundaries.length} 处边界 · 口糊 ${verdict.disfluencyScore.toFixed(1)}`,
							model: verdict.model,
							latencyMs: verdict.latencyMs,
							meetingId,
						})
					}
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
				} catch (d2Err) {
					const d2Latency = Math.max(0, Math.round(this.opts.clock.perfNow() - d2T0))
					this.opts.onRecordUsage?.({
						meetingId,
						category: 'turn_detection',
						operation: 'live_decision2_window',
						provider: 'gemini-decision-2',
						model: d2Client.model,
						status: 'error',
						requestCount: 1,
						inputTokens: 0,
						inputBytes: 0,
						latencyMs: d2Latency,
					})
					if (d2TelId) {
						this.opts.onEmitTelemetry?.({
							id: d2TelId,
							kind: 'decision',
							status: 'fallback',
							label: `Decision 2 降级本地切分 (${track === 'mic' ? '我' : '远端'})`,
							detail: d2Err instanceof Error ? d2Err.message.slice(0, 120) : String(d2Err),
							model: d2Client.model,
							latencyMs: d2Latency,
							meetingId,
						})
					}
					verdict = null
				} finally {
					if (ctx.aborts[track] === d2Controller) {
						ctx.aborts[track] = null
					}
				}
			}

			if (ctx.stopped || ctx.tracks[track].activeRequestId !== requestId) {
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome: 'aborted',
					consumedCount: 0,
					hasProvider: false,
				})
				return
			}

			const diarSnapshot = latestAcoustic.diarEnabled
				? latestAcoustic.snapshotDiarForWindow([
						Math.max(0, sendLo - 4 * TIMELINE_SAMPLE_RATE),
						sendHi + 2 * TIMELINE_SAMPLE_RATE,
					])
				: null
			const plan = planAuthoritativeWindow({
				track,
				mode,
				sentences: extracted.sentences,
				prevTurn: prevTurnForRun,
				verdict,
				diarSnapshot,
				diarEnabledForTrack: latestAcoustic.diarEnabled,
				isEndFlush: false,
			})

			// Step 4: Batched literal cleanup on closed turns only
			const cleanupMap = new Map<string, string>()
			const cleanupClient = this.opts.getLiteralCleanupClient?.() ?? null
			if (cleanupClient && !plan.droppedAsNoise) {
				const cleanupItems: Array<{ id: string; speaker: string; text: string }> = []
				if (plan.appendToPrev?.closedPrev && plan.appendToPrev.needsCleanup && prevTurnForRun) {
					cleanupItems.push({
						id: '__prev__',
						speaker: prevTurnForRun.speaker,
						text: plan.appendToPrev.mergedText,
					})
				}
				plan.newSegments.forEach((segItem, idx) => {
					if (!segItem.isOpen && segItem.needsCleanup) {
						cleanupItems.push({
							id: `seg-${idx}`,
							speaker: segItem.voice ?? (track === 'mic' ? '我' : '远端'),
							text: segItem.text,
						})
					}
				})

				if (cleanupItems.length > 0) {
					const cleanupController = new AbortController()
					ctx.aborts[track] = cleanupController
					const cleanupTelId = useLifecycleGateway
						? null
						: this.opts.onEmitTelemetry?.({
								kind: 'batch',
								status: 'running',
								label: `口糊精修 (${cleanupItems.length} 段)`,
								model: cleanupClient.model,
								meetingId,
							})
					const cleanupT0 = this.opts.clock.perfNow()
					try {
						const invokeCleanup = () =>
							cleanupClient.cleanTurns({
								items: cleanupItems,
								glossary: hotwordBase.rawTerms,
								signal: cleanupController.signal,
							})
						const cleanedRes = this.opts.runWithApiCallLifecycle
							? await this.opts.runWithApiCallLifecycle(
									{
										meetingId,
										sessionEpoch,
										lane: 'llm',
										kind: 'batch',
										model: cleanupClient.model,
										label: `口糊精修 (${cleanupItems.length} 段)`,
										signal: cleanupController.signal,
										formatResult: (r) => ({
											status: 'ok',
											label: `口糊精修完成 (${r.items.filter((i) => i.changed).length}/${cleanupItems.length})`,
											model: r.model,
										}),
										formatError: (err) => ({
											status: cleanupController.signal.aborted ? 'fallback' : 'error',
											label: cleanupController.signal.aborted
												? '口糊精修已中止'
												: '口糊精修失败（保留原精校）',
											detail: err instanceof Error ? err.message.slice(0, 100) : undefined,
										}),
									},
									invokeCleanup,
								)
							: await invokeCleanup()
						for (const item of cleanedRes.items) {
							if (item.changed && item.text.trim()) {
								cleanupMap.set(item.id, item.text.trim())
							}
						}
						if (cleanupTelId) {
							this.opts.onEmitTelemetry?.({
								id: cleanupTelId,
								kind: 'batch',
								status: 'ok',
								label: `口糊精修完成 (${cleanedRes.items.filter((i) => i.changed).length}/${cleanupItems.length})`,
								model: cleanedRes.model,
								latencyMs: cleanedRes.latencyMs,
								meetingId,
							})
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
					} catch (cleanErr) {
						const cleanupLatency = Math.max(0, Math.round(this.opts.clock.perfNow() - cleanupT0))
						if (cleanupTelId) {
							this.opts.onEmitTelemetry?.({
								id: cleanupTelId,
								kind: 'batch',
								status: 'error',
								label: '口糊精修失败（保留原精校）',
								detail: cleanErr instanceof Error ? cleanErr.message.slice(0, 100) : undefined,
								model: cleanupClient.model,
								latencyMs: cleanupLatency,
								meetingId,
							})
						}
						this.opts.onRecordUsage?.({
							meetingId,
							category: 'stt_batch',
							operation: 'live_literal_cleanup',
							provider: 'magpie',
							model: cleanupClient.model,
							status: 'error',
							requestCount: 1,
							inputTokens: 0,
							outputTokens: 0,
							latencyMs: cleanupLatency,
						})
					} finally {
						if (ctx.aborts[track] === cleanupController) {
							ctx.aborts[track] = null
						}
					}
				}
			}

			if (ctx.stopped || ctx.tracks[track].activeRequestId !== requestId) {
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome: 'aborted',
					consumedCount: 0,
					hasProvider: false,
				})
				return
			}

			// Step 5: Re-verify fences right before atomic TimelineStore commit
			const postFencedIds = vault.getCalibrationFencedTurnIds(meetingId, batch)
			const commitBatch: CalibrationDraftRow[] = []
			for (const row of batch) {
				if (postFencedIds.has(row.turnId)) break
				commitBatch.push(row)
			}
			const fencedTail = batch.slice(commitBatch.length)
			if (commitBatch.length === 0) {
				let leadingFencedCount = 0
				while (
					leadingFencedCount < batch.length &&
					postFencedIds.has(batch[leadingFencedCount]!.turnId)
				) {
					leadingFencedCount += 1
				}
				const leadingFenced = batch.slice(0, Math.max(1, leadingFencedCount))
				const fencedWindows = new Map<string, CalibrationDraftRow['windowKey']>()
				for (const r of leadingFenced) {
					const k = `${r.windowKey.track}:${r.windowKey.region}:${r.windowKey.loSample}:${r.windowKey.hiSample}`
					fencedWindows.set(k, r.windowKey)
				}
				store.updateCalibrationJournalStatus({
					meetingId,
					sessionEpoch,
					track,
					windowKeys: [...fencedWindows.values()],
					status: 'skipped_fenced',
					skippedTurnIds: leadingFenced.map((r) => r.turnId),
					skipReason: 'fenced',
				})
				closeTelemetry({
					status: 'ok',
					label: `Batch 精校跳过 (${track === 'mic' ? '我' : '远端'})`,
					detail: `${leadingFenced.length} 段受人工围栏保护`,
				})
				this.dispatchTrack(ctx, track, {
					type: 'batch_completed',
					requestId,
					outcome: 'progressed',
					consumedCount: leadingFenced.length,
					nextAuthWatermark: Math.max(authW, leadingFenced[leadingFenced.length - 1]!.pcm[1]),
					nextAuthRegion: first.region,
					nextHeldHead: [],
					nextPrevTurn: null,
					hasProvider: this.getAuthorizedProvider(ctx) !== null,
				})
				return
			}

			const commitHi = commitBatch[commitBatch.length - 1]!.pcm[1]
			const truncatedByFence = commitBatch.length < batch.length
			let effectivePlan = plan
			let effectiveCleanupMap = cleanupMap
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
							endsSentence: SENTENCE_PUNCT_ANY_RE.test(text.slice(-2)),
						}
					})
					.filter((v): v is NonNullable<typeof v> => v !== null)
					.map((s, idx) => ({ ...s, index: idx }))
				const prefixSilentOrCovered =
					authW >= commitHi ||
					latestAcoustic.isVerifiedSilence(Math.min(commitHi, authW), commitHi, 'post_empty_asr') ||
					isWavBufferSilence(slice.wavBuffer, sendLo, Math.min(commitHi, authW), commitHi)
				if (clippedSentences.length === 0 && !prefixSilentOrCovered) {
					const exhausted = commitBatch.every((r) => r.retryCount + 1 >= 3)
					store.updateCalibrationJournalStatus({
						meetingId,
						sessionEpoch,
						track,
						windowKeys: commitBatch.map((r) => r.windowKey),
						status: exhausted ? 'failed' : 'retrying',
						incrementRetry: true,
						...(exhausted
							? {
									skippedTurnIds: commitBatch.map((r) => r.turnId),
									skipReason: 'exhausted' as const,
								}
							: {}),
					})
					this.publishCalibrationState(ctx, track, batchTurnIds, 'draft')
					closeTelemetry({
						status: 'error',
						label: `Batch 前缀覆盖不足待重试 (${track === 'mic' ? '我' : '远端'})`,
						detail: `${commitBatch.length} 段`,
					})
					this.dispatchTrack(ctx, track, {
						type: 'batch_completed',
						requestId,
						outcome: exhausted ? 'exhausted' : 'retryable_error',
						consumedCount: exhausted ? commitBatch.length : 0,
						incrementedRetriesCount: exhausted ? 0 : commitBatch.length,
						hasProvider: this.getAuthorizedProvider(ctx) !== null,
					})
					return
				}
				effectivePlan = planAuthoritativeWindow({
					track,
					mode,
					sentences: clippedSentences,
					prevTurn: prevTurnForRun,
					verdict: null,
					diarSnapshot,
					diarEnabledForTrack: latestAcoustic.diarEnabled,
					isEndFlush: true,
				})
				effectiveCleanupMap = new Map()
			}

			const commitNewSegments = effectivePlan.droppedAsNoise
				? []
				: effectivePlan.newSegments.map((sItem, idx) => ({ sItem, idx }))

			const uniqueJournalWindows = new Map<string, CalibrationDraftRow['windowKey']>()
			for (const r of commitBatch) {
				const k = `${r.windowKey.track}:${r.windowKey.region}:${r.windowKey.loSample}:${r.windowKey.hiSample}`
				uniqueJournalWindows.set(k, r.windowKey)
			}

			let fencedSlice: CalibrationDraftRow[] = []
			const fencedWinMap = new Map<string, CalibrationDraftRow['windowKey']>()
			if (fencedTail.length > 0 && postFencedIds.has(fencedTail[0]!.turnId)) {
				let leadingFenced = 0
				while (
					leadingFenced < fencedTail.length &&
					postFencedIds.has(fencedTail[leadingFenced]!.turnId)
				) {
					leadingFenced += 1
				}
				fencedSlice = fencedTail.slice(0, leadingFenced)
				for (const r of fencedSlice) {
					const k = `${r.windowKey.track}:${r.windowKey.region}:${r.windowKey.loSample}:${r.windowKey.hiSample}`
					if (!uniqueJournalWindows.has(k)) fencedWinMap.set(k, r.windowKey)
				}
			}

			const committed = store.commitAuthoritativeCalibration({
				meetingId,
				sessionEpoch,
				track,
				destinationPolicy,
				draftRows: commitBatch.map((r) => ({
					turnId: r.turnId,
					blockSeq: r.blockSeq,
					base: r.base,
				})),
				windowPcm: [Math.min(batchLo, authW), commitHi],
				appendToPrev:
					effectivePlan.appendToPrev && prevTurnForRun
						? {
								turnId: effectivePlan.appendToPrev.turnId,
								clipKey: effectivePlan.appendToPrev.clipKey,
								expectedText: prevTurnForRun.text,
								pieces: effectivePlan.appendToPrev.pieces,
								times: effectivePlan.appendToPrev.times,
								...(effectiveCleanupMap.has('__prev__')
									? { cleanedText: effectiveCleanupMap.get('__prev__') }
									: {}),
								hiSample: Math.min(commitHi, effectivePlan.appendToPrev.hiSample),
								endMs: Math.min(
									Math.ceil((commitHi * 1000) / TIMELINE_SAMPLE_RATE),
									effectivePlan.appendToPrev.endMs,
								),
								voice: prevTurnForRun.voice,
							}
						: null,
				newSegments: commitNewSegments.map(({ sItem, idx }) => ({
					pieces: sItem.pieces,
					times: sItem.times,
					...(effectiveCleanupMap.has(`seg-${idx}`)
						? { cleanedText: effectiveCleanupMap.get(`seg-${idx}`) }
						: {}),
					loSample: sItem.loSample,
					hiSample: sItem.hiSample,
					voice: sItem.voice,
					...(sItem.speakerOverride ? { speakerOverride: sItem.speakerOverride } : {}),
					...(sItem.overlap ? { overlap: true } : {}),
				})),
				journalUpdates: [...uniqueJournalWindows.values()].map((w) => ({
					...w,
					status: 'done' as const,
				})),
				fencedWindowKeys: [...fencedWinMap.values()],
				fencedTurnIds: fencedSlice.map((r) => r.turnId),
				resolveSpeaker: (info) => this.opts.resolveSpeaker(meetingId, info),
				deferDerived: true,
			})

			let nextAuthWatermark: number | null
			let nextCommittedSuffix: readonly SeamTokenEvidence[]
			let nextHeldHead: readonly SeamTokenEvidence[]
			let nextPrevTurn: PreviousAuthoritativeTurnState | null = ctx.tracks[track].prevTurn

			if (fencedSlice.length > 0) {
				nextAuthWatermark = Math.max(
					Math.min(commitHi, extracted.nextAuthWatermark),
					fencedSlice[fencedSlice.length - 1]!.pcm[1],
				)
				nextCommittedSuffix = []
				nextHeldHead = []
				nextPrevTurn = null
			} else if (truncatedByFence) {
				nextAuthWatermark = Math.min(commitHi, extracted.nextAuthWatermark)
				nextCommittedSuffix = extracted.committedSuffix.filter((s) => s.hiSample <= commitHi)
				nextHeldHead = []
				nextPrevTurn = null
			} else {
				nextAuthWatermark = extracted.nextAuthWatermark
				nextCommittedSuffix = extracted.committedSuffix
				nextHeldHead = extracted.heldHead
			}

			if (!truncatedByFence && fencedSlice.length === 0 && committed.lastTurnInfo) {
				const lastSegOpen =
					plan.newSegments.length > 0
						? plan.newSegments[plan.newSegments.length - 1]!.isOpen
						: plan.appendToPrev
							? !plan.appendToPrev.closedPrev
							: false
				const lastMaiSpeaker =
					plan.newSegments.length > 0
						? plan.newSegments[plan.newSegments.length - 1]!.maiSpeaker
						: (extracted.sentences[extracted.sentences.length - 1]?.maiSpeaker ??
							prevTurnForRun?.maiSpeaker ??
							null)
				nextPrevTurn = {
					...committed.lastTurnInfo,
					track,
					region: first.region,
					chars: committed.lastTurnInfo.text.length,
					durationSec: Math.max(
						0,
						(committed.lastTurnInfo.endMs - committed.lastTurnInfo.startMs) / 1000,
					),
					isOpen: lastSegOpen,
					maiSpeaker: lastMaiSpeaker,
				}
			} else if (regionChanged || truncatedByFence || fencedSlice.length > 0) {
				nextPrevTurn = null
			}

			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			const cleanupCount = effectiveCleanupMap.size
			closeTelemetry({
				status: 'ok',
				label:
					committed.updatedTurns.length > 0
						? `Batch 精校完成 (${track === 'mic' ? '我' : '远端'})`
						: committed.removedTurnIds.length > 0
							? `Batch 尾段去重收敛 (${track === 'mic' ? '我' : '远端'})`
							: `Batch 精校跳过 (${track === 'mic' ? '我' : '远端'})`,
				detail: `${batch.length}→${committed.updatedTurns.length} 段 · ${(audioMs / 1000).toFixed(1)}s${verdict ? ' · D2' : ''}${cleanupCount > 0 ? ` · 清理${cleanupCount}` : ''}`,
			})

			if (audioMs > 0) {
				this.opts.onRecordUsage?.({
					meetingId,
					category: 'stt_batch',
					operation: 'live_batch_calibrate',
					provider: provider.id,
					model: modelLabel,
					status: 'ok',
					requestCount: 1,
					outputChars: committed.updatedTurns.reduce((sum, t) => sum + t.text.length, 0),
					audioMs,
					inputBytes: wavBytes,
					latencyMs,
				})
			}

			if (
				committed.updatedTurns.length > 0 ||
				committed.removedTurnIds.length > 0 ||
				committed.skippedTurnIds.length > 0
			) {
				this.opts.onCalibrated?.({
					meetingId,
					track,
					committed,
					providerId: provider.id,
					providerModel: modelLabel,
					latencyMs,
					audioMs,
					inputBytes: wavBytes,
				})
			}

			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'progressed',
				consumedCount: commitBatch.length + fencedSlice.length,
				nextAuthWatermark,
				nextAuthRegion: first.region,
				nextCommittedSuffix,
				nextHeldHead,
				nextPrevTurn,
				hasProvider: this.getAuthorizedProvider(ctx) !== null,
			})
		} catch (err) {
			this.publishCalibrationState(ctx, track, batchTurnIds, 'draft')
			closeTelemetry({
				status: 'error',
				label: `Batch 精校异常 (${track === 'mic' ? '我' : '远端'})`,
				detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
			})
			this.dispatchTrack(ctx, track, {
				type: 'batch_completed',
				requestId,
				outcome: 'retryable_error',
				consumedCount: 0,
				hasProvider: this.getAuthorizedProvider(ctx) !== null,
			})
		} finally {
			releaseClaims()
			for (const id of batchTurnIds) ctx.calibratingTurnIds[track].delete(id)
			if (!telemetryClosed) {
				closeTelemetry({
					status: 'error',
					label: `Batch 精校未完成 (${track === 'mic' ? '我' : '远端'})`,
				})
			}
		}
	}

	dispose(): void {
		for (const unsub of this.unsubscribers) unsub()
		this.unsubscribers.length = 0
		for (const ctx of this.meetings.values()) {
			ctx.stopped = true
			this.opts.clock.clearTimeout(ctx.timers.mic)
			this.opts.clock.clearTimeout(ctx.timers.remote)
			ctx.aborts.mic?.abort()
			ctx.aborts.remote?.abort()
		}
		this.meetings.clear()
	}
}
