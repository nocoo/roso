import { createHash } from 'node:crypto'
import type {
	AudioDestinationPolicy,
	AudioTrack,
	MeetingDetail,
	MeetingDocRecord,
	MeetingSummary,
	PostMeetingNotes,
	RecordingMode,
	RosoProgressState,
	TranscriptTurn,
	TurnParalinguistics,
	UserAnnotation,
	WorkspaceDocument,
} from '../../../shared/types.ts'
import type { PlannedBlockCommit, SeamTokenEvidence } from '../../compute/batchWindowPlanner.ts'
import type { DiarSnapshot, SampleSpan } from '../../timeline.ts'
import type { PatchMeetingTranscriptInput, WorkspaceVault } from '../../vault.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type {
	AdmittedCalibrationDraftRow,
	CommittedSeamFragment,
	LiveSessionPhase,
} from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

export type AuthoritativeBatchWindowResult = ReturnType<
	WorkspaceVault['applyAuthoritativeBatchWindow']
>
export type TranscriptPatchResult = ReturnType<WorkspaceVault['patchMeetingTranscript']>

export function computeTimelineWindowHash(payload: {
	track: AudioTrack
	region: number
	loSample: number
	hiSample: number
	outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
	plans?: readonly PlannedBlockCommit[]
}): string {
	return createHash('sha256')
		.update(
			JSON.stringify({
				track: payload.track,
				region: payload.region,
				loSample: payload.loSample,
				hiSample: payload.hiSample,
				outcome: payload.outcome,
				plans: (payload.plans ?? []).map((p) => ({
					pcm: p.pcm,
					pieces: p.pieces,
					starts: p.relativeStarts.map((s) => [s.at, s.voice ?? null, s.speakerOverride ?? null]),
				})),
			}),
		)
		.digest('hex')
		.slice(0, 24)
}

export interface RealtimeProposalFence {
	readonly sessionEpoch: number
	readonly captureGeneration: number
	readonly track: AudioTrack
	readonly region: number
	readonly requestId: number
	readonly expectedWatermark: number
	readonly allowedPhases: readonly LiveSessionPhase[]
}

export interface RealtimeWindowProposal {
	readonly meetingId: string
	readonly fence: RealtimeProposalFence
	readonly loSample: number
	readonly hiSample: number
	readonly nextWatermark: number
	readonly outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
	readonly destinationPolicy: AudioDestinationPolicy
	readonly calibrationStatus: 'pending' | 'done' | 'not_applicable'
	readonly owner: 'realtime_take0' | 'batch_backfill' | 'local_kiwy'
	readonly plans: readonly PlannedBlockCommit[]
	readonly diarSnapshot: DiarSnapshot | null
	readonly committedSuffix: readonly SeamTokenEvidence[]
	readonly committedDisplayText: string
	readonly admittedCutSample?: number
	readonly forcedCut?: boolean
	readonly isDrain?: boolean
	readonly onCommitted?: (result: SettledRealtimeProposalResult) => void
}

export interface SettledRealtimeProposalResult {
	readonly proposal: RealtimeWindowProposal
	readonly deduplicated: boolean
	readonly revision: number
	readonly committedTurns: TranscriptTurn[]
	readonly admittedRows: AdmittedCalibrationDraftRow[]
	readonly suppressedEchoTexts: string[]
}

interface PendingBarrierItem {
	readonly proposal: RealtimeWindowProposal
	readonly enqueuedAtMs: number
	attempts: number
}

interface MeetingBarrierState {
	pending: PendingBarrierItem[]
	openSpeechStartByTrack: Record<AudioTrack, number | null>
	settledWatermarkByTrack: Record<AudioTrack, { region: number; watermark: number }>
	timer: ClockTimerHandle | null
	draining: boolean
	scheduledDrain: boolean
}

export interface MeetingProposalCommitHooks {
	readonly getMode: () => RecordingMode
	readonly isFenceValid: (fence: RealtimeProposalFence) => boolean
	readonly flushOppositeReadyTail?: (oppositeTrack: AudioTrack, beforeSample: number) => void
	readonly resolveSpeaker: (info: {
		track: AudioTrack
		voice: string | null
		speakerOverride?: string
	}) => string
	readonly isEchoBlock: (info: {
		track: AudioTrack
		text: string
		startMs: number
		endMs: number
	}) => boolean
	readonly onRealtimeWindowCommitted?: (result: SettledRealtimeProposalResult) => void
}

export interface TimelineStoreOptions {
	readonly vault: WorkspaceVault
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
	readonly barrierMaxWaitMs?: number
	readonly getSessionEpoch: (meetingId: string) => number
	readonly isRecordingActive: (meetingId: string) => boolean
}

/**
 * Single persistence & domain-outcome emission boundary over WorkspaceVault.
 * Exclusive authorized publisher of all persistence outcome events on PipelineBus
 * and whitelisted control notifications (watermark.advanced, hotwords.updated) on RealtimeBus.
 */
export class TimelineStore {
	readonly vault: WorkspaceVault
	private readonly clock: ClockPort
	private readonly realtimeBus: RealtimeBus
	private readonly pipelineBus: PipelineBus
	private readonly barrierMaxWaitMs: number
	private readonly getSessionEpoch: (meetingId: string) => number
	private readonly isRecordingActive: (meetingId: string) => boolean
	private readonly claimedJournalWindows = new Map<string, string>()
	private readonly barriers = new Map<string, MeetingBarrierState>()
	private readonly commitHooks = new Map<string, MeetingProposalCommitHooks>()

	constructor(options: TimelineStoreOptions) {
		this.vault = options.vault
		this.clock = options.clock
		this.realtimeBus = options.realtimeBus
		this.pipelineBus = options.pipelineBus
		this.barrierMaxWaitMs = options.barrierMaxWaitMs ?? 2_500
		this.getSessionEpoch = options.getSessionEpoch
		this.isRecordingActive = options.isRecordingActive
	}

	getMeeting(meetingId: string): MeetingDetail | null {
		return this.vault.getMeeting(meetingId)
	}

	getMeetingSummary(meetingId: string): MeetingSummary | null {
		return this.vault.getMeetingSummary(meetingId)
	}

	isCloudAudioAllowed(
		meetingId: string,
		span?: {
			track: AudioTrack
			loSample: number
			hiSample: number
			requirePositiveJournal?: boolean
			allowUnresolvedRecovery?: boolean
		},
	): boolean {
		if (this.vault.hasMeetingLocalOnlyPolicy(meetingId)) {
			return false
		}
		return this.vault.isCloudAudioAllowedForMeeting(meetingId, span)
	}

	registerMeetingCommitHooks(
		meetingId: string,
		hooks: MeetingProposalCommitHooks,
		initialWatermarks?: Record<AudioTrack, { region: number; watermark: number }>,
	): void {
		this.commitHooks.set(meetingId, hooks)
		let b = this.barriers.get(meetingId)
		if (!b) {
			b = {
				pending: [],
				openSpeechStartByTrack: { mic: null, remote: null },
				settledWatermarkByTrack: initialWatermarks
					? {
							mic: { ...initialWatermarks.mic },
							remote: { ...initialWatermarks.remote },
						}
					: {
							mic: { region: 0, watermark: 0 },
							remote: { region: 0, watermark: 0 },
						},
				timer: null,
				draining: false,
				scheduledDrain: false,
			}
			this.barriers.set(meetingId, b)
		} else if (initialWatermarks) {
			b.settledWatermarkByTrack = {
				mic: { ...initialWatermarks.mic },
				remote: { ...initialWatermarks.remote },
			}
		}
	}

	unregisterMeetingCommitHooks(meetingId: string): void {
		const b = this.barriers.get(meetingId)
		if (b) {
			this.clock.clearTimeout(b.timer)
			b.timer = null
			b.pending.length = 0
			this.barriers.delete(meetingId)
		}
		this.commitHooks.delete(meetingId)
	}

	syncTrackWatermark(
		meetingId: string,
		track: AudioTrack,
		region: number,
		watermark: number,
	): void {
		const b = this.barriers.get(meetingId)
		if (!b) return
		b.settledWatermarkByTrack[track] = { region, watermark }
	}

	updateTrackOpenSpeechStart(
		meetingId: string,
		track: AudioTrack,
		openSpeechStartSample: number | null,
	): void {
		const b = this.barriers.get(meetingId)
		if (!b) return
		b.openSpeechStartByTrack[track] = openSpeechStartSample
		if (openSpeechStartSample === null && b.pending.length > 0) {
			this.scheduleBarrierDrain(meetingId, false)
		}
	}

	/**
	 * Reconcile any pre-existing WAV audio on disk against persisted capture journal spans
	 * (exact set-complement: legacy MediaBlocks -> local_only committed; unaccounted gaps -> unresolved).
	 */
	reconcileStartupTrackJournal(input: {
		meetingId: string
		track: AudioTrack
		initialWavSamples: number
		initialRegion: number
		destinationPolicy: AudioDestinationPolicy
	}): { settledThrough: number } {
		const { meetingId, track, initialWavSamples, initialRegion, destinationPolicy } = input
		const journalState = this.vault.getCaptureJournalState(meetingId)
		const needsLegacyBlockRecovery =
			this.vault.getMaxMediaBlockSeq(meetingId) > 0 &&
			journalState.allSpansByTrack[track].length === 0
		const trackExistingSpans: SampleSpan[] = [...journalState.allSpansByTrack[track]]

		if (needsLegacyBlockRecovery) {
			const legacyBlocks = this.vault.loadMeetingTimeline(meetingId).blocks
			const rawLegacy = legacyBlocks
				.filter((b) => b.track === track && b.pcm[1] > b.pcm[0])
				.map((b): SampleSpan => [b.pcm[0], b.pcm[1]])
				.sort((a, b) => a[0] - b[0] || a[1] - b[1])
			const mergedLegacy: Array<[number, number]> = []
			for (const [lo, hi] of rawLegacy) {
				const prev = mergedLegacy[mergedLegacy.length - 1]
				if (prev && lo <= prev[1]) prev[1] = Math.max(prev[1], hi)
				else mergedLegacy.push([lo, hi])
			}
			for (const [lLo, lHi] of mergedLegacy) {
				this.vault.recordCaptureJournalOutcome(meetingId, {
					track,
					region: initialRegion,
					loSample: lLo,
					hiSample: lHi,
					windowHash: computeTimelineWindowHash({
						track,
						region: initialRegion,
						loSample: lLo,
						hiSample: lHi,
						outcome: 'committed',
					}),
					outcome: 'committed',
					settledToSample: lHi,
					destinationPolicy: 'local_only',
					calibrationStatus: 'done',
					owner: 'realtime_take0',
				})
				trackExistingSpans.push([lLo, lHi])
			}
		}

		if (initialWavSamples > 0) {
			const hasPriorCloudCoverage =
				!journalState.hasLocalOnlyPolicy &&
				!this.vault.hasMeetingLocalOnlyPolicy(meetingId) &&
				destinationPolicy === 'cloud_allowed' &&
				journalState.hasAnyRecord
			const gapPolicy: AudioDestinationPolicy = hasPriorCloudCoverage
				? 'cloud_allowed'
				: 'local_only'
			const existingSpans = [...trackExistingSpans].sort((a, b) => a[0] - b[0] || a[1] - b[1])
			const missingGaps: SampleSpan[] = []
			let cursor = 0
			for (const [sLo, sHi] of existingSpans) {
				if (sLo >= initialWavSamples) break
				if (sLo > cursor) missingGaps.push([cursor, Math.min(sLo, initialWavSamples)])
				if (sHi > cursor) cursor = Math.min(sHi, initialWavSamples)
			}
			if (cursor < initialWavSamples) {
				missingGaps.push([cursor, initialWavSamples])
			}
			for (const [gLo, gHi] of missingGaps) {
				this.vault.recordCaptureJournalOutcome(meetingId, {
					track,
					region: initialRegion,
					loSample: gLo,
					hiSample: gHi,
					windowHash: computeTimelineWindowHash({
						track,
						region: initialRegion,
						loSample: gLo,
						hiSample: gHi,
						outcome: 'unresolved',
					}),
					outcome: 'unresolved',
					settledToSample: gHi,
					destinationPolicy: gapPolicy,
				})
			}
		}

		const updated = this.vault.getCaptureJournalState(meetingId)
		return { settledThrough: updated.settledThrough[track] }
	}

	/**
	 * Non-blocking realtime proposal registration (< 0.2ms, zero synchronous SQLite on RealtimeBus stack).
	 * Schedules background microtask drain for persistence & fault isolation, holding up to 2.5s only
	 * when dual-track ordering requires waiting for an earlier in-progress opposite-track utterance.
	 */
	enqueueRealtimeProposal(proposal: RealtimeWindowProposal): void {
		const b = this.barriers.get(proposal.meetingId)
		const hooks = this.commitHooks.get(proposal.meetingId)
		if (!b || !hooks) return

		// In dual mode, give opposite track a synchronous chance to arm & emit any already-ready earlier tail
		if (hooks.getMode() === 'dual' && !proposal.isDrain && proposal.outcome === 'committed') {
			const other: AudioTrack = proposal.fence.track === 'mic' ? 'remote' : 'mic'
			hooks.flushOppositeReadyTail?.(other, proposal.loSample)
		}

		b.pending.push({
			proposal,
			enqueuedAtMs: this.clock.now(),
			attempts: 0,
		})
		this.scheduleBarrierDrain(proposal.meetingId, Boolean(proposal.isDrain))
	}

	private scheduleBarrierDrain(meetingId: string, forceAll: boolean): void {
		const b = this.barriers.get(meetingId)
		if (!b || b.scheduledDrain) return
		b.scheduledDrain = true
		queueMicrotask(() => {
			const latest = this.barriers.get(meetingId)
			if (!latest) return
			latest.scheduledDrain = false
			this.flushBarrierEligible(meetingId, forceAll)
		})
	}

	flushRealtimeBarrier(meetingId: string): {
		ok: boolean
		committedCount: number
		skippedCount: number
		remainingCount: number
		error?: string
	} {
		const b = this.barriers.get(meetingId)
		if (!b) return { ok: true, committedCount: 0, skippedCount: 0, remainingCount: 0 }
		this.clock.clearTimeout(b.timer)
		b.timer = null
		b.scheduledDrain = false
		return this.flushBarrierEligible(meetingId, true)
	}

	private shouldHoldBarrierItem(
		b: MeetingBarrierState,
		hooks: MeetingProposalCommitHooks,
		item: PendingBarrierItem,
		nowMs: number,
	): boolean {
		if (hooks.getMode() !== 'dual') return false
		if (item.proposal.isDrain) return false
		if (item.proposal.outcome !== 'committed') return false
		if (nowMs - item.enqueuedAtMs >= this.barrierMaxWaitMs) return false
		const track = item.proposal.fence.track
		const other: AudioTrack = track === 'mic' ? 'remote' : 'mic'
		const otherLo = b.openSpeechStartByTrack[other]
		if (otherLo === null) return false
		return (
			otherLo < item.proposal.loSample || (otherLo === item.proposal.loSample && other === 'remote')
		)
	}

	private flushBarrierEligible(
		meetingId: string,
		forceAll: boolean,
	): {
		ok: boolean
		committedCount: number
		skippedCount: number
		remainingCount: number
		error?: string
	} {
		const b = this.barriers.get(meetingId)
		const hooks = this.commitHooks.get(meetingId)
		if (!b || !hooks || b.draining) {
			return {
				ok: true,
				committedCount: 0,
				skippedCount: 0,
				remainingCount: b?.pending.length ?? 0,
			}
		}

		b.draining = true
		let committedCount = 0
		let skippedCount = 0
		let lastError: string | undefined
		try {
			while (b.pending.length > 0) {
				b.pending.sort((x, y) => {
					const xLo = x.proposal.plans[0]?.pcm[0] ?? x.proposal.loSample
					const yLo = y.proposal.plans[0]?.pcm[0] ?? y.proposal.loSample
					return (
						xLo - yLo ||
						(x.proposal.fence.track === y.proposal.fence.track
							? x.proposal.fence.requestId - y.proposal.fence.requestId
							: x.proposal.fence.track === 'remote'
								? -1
								: 1)
					)
				})
				const nowMs = this.clock.now()
				const head = b.pending[0]!
				if (!forceAll && this.shouldHoldBarrierItem(b, hooks, head, nowMs)) {
					const waitMs = Math.max(10, this.barrierMaxWaitMs - (nowMs - head.enqueuedAtMs))
					this.clock.clearTimeout(b.timer)
					b.timer = this.clock.setTimeout(() => {
						b.timer = null
						this.flushBarrierEligible(meetingId, false)
					}, waitMs)
					break
				}
				try {
					const outcome = this.commitRealtimeProposalNow(b, hooks, head.proposal)
					b.pending.shift()
					if (outcome === 'committed') committedCount += 1
					else skippedCount += 1
				} catch (err) {
					head.attempts += 1
					lastError = err instanceof Error ? err.message : String(err)
					this.pipelineBus.publish(
						{
							meetingId,
							sessionEpoch: this.getSessionEpoch(meetingId),
							type: 'telemetry.fault',
							payload: {
								module: 'TimelineStore',
								bus: 'pipeline',
								critical: true,
								error: `barrier commit failed (attempt ${head.attempts}): ${lastError}`,
							},
						},
						'BusFaultIsolation',
					)
					if (!forceAll && head.attempts < 3) {
						this.clock.clearTimeout(b.timer)
						b.timer = this.clock.setTimeout(() => {
							b.timer = null
							this.flushBarrierEligible(meetingId, false)
						}, 100 * head.attempts)
					}
					break
				}
			}
			if (b.pending.length === 0) {
				this.clock.clearTimeout(b.timer)
				b.timer = null
			}
		} finally {
			b.draining = false
		}
		return {
			ok: lastError === undefined && (!forceAll || b.pending.length === 0),
			committedCount,
			skippedCount,
			remainingCount: b.pending.length,
			...(lastError !== undefined ? { error: lastError } : {}),
		}
	}

	private commitRealtimeProposalNow(
		b: MeetingBarrierState,
		hooks: MeetingProposalCommitHooks,
		proposal: RealtimeWindowProposal,
	): 'committed' | 'skipped_stale' {
		if (!hooks.isFenceValid(proposal.fence)) return 'skipped_stale'
		const track = proposal.fence.track
		const curWm = b.settledWatermarkByTrack[track]
		if (
			curWm.region === proposal.fence.region &&
			curWm.watermark !== proposal.fence.expectedWatermark
		) {
			return 'skipped_stale'
		}

		const windowHash = computeTimelineWindowHash({
			track,
			region: proposal.fence.region,
			loSample: proposal.loSample,
			hiSample: proposal.hiSample,
			outcome: proposal.outcome,
			plans: proposal.plans,
		})
		const nextWm = Math.max(curWm.watermark, proposal.nextWatermark)
		const suffixFragments: CommittedSeamFragment[] = proposal.committedSuffix.map((s) => ({
			text: s.piece,
			loSample: s.loSample,
			hiSample: s.hiSample,
		}))

		if (proposal.outcome === 'committed' && proposal.plans.length > 0) {
			const res = this.vault.publishLiveBatchWindow(proposal.meetingId, {
				track,
				region: proposal.fence.region,
				loSample: proposal.loSample,
				hiSample: proposal.hiSample,
				windowHash,
				settledToSample: nextWm,
				destinationPolicy: proposal.destinationPolicy,
				calibrationStatus: proposal.calibrationStatus === 'pending' ? 'pending' : 'done',
				owner: proposal.owner === 'realtime_take0' ? 'realtime_take0' : 'batch',
				plans: proposal.plans,
				diarSnapshot: proposal.diarSnapshot,
				deferDerived: true,
				resolveSpeaker: hooks.resolveSpeaker,
				isEchoBlock: hooks.isEchoBlock,
			})
			b.settledWatermarkByTrack[track] = {
				region: proposal.fence.region,
				watermark: nextWm,
			}

			const admittedRows: AdmittedCalibrationDraftRow[] = res.admittedRows.map((row) => ({
				turnId: row.turnId,
				track: row.track,
				region: row.region,
				blockSeq: row.blockSeq,
				firstPiece: row.base[0],
				afterPiece: row.base[1],
				pcm: row.pcm,
				speaker: row.speaker,
				voice: row.voice,
				text: row.take0Text ?? '',
				windowKey: {
					track,
					region: proposal.fence.region,
					loSample: proposal.loSample,
					hiSample: proposal.hiSample,
				},
			}))

			const settled: SettledRealtimeProposalResult = {
				proposal,
				deduplicated: res.deduplicated,
				revision: res.revision,
				committedTurns: res.committedTurns,
				admittedRows,
				suppressedEchoTexts: res.suppressedEchoTexts,
			}
			proposal.onCommitted?.(settled)
			if (!res.deduplicated) {
				this.publishWatermarkAdvanced({
					meetingId: proposal.meetingId,
					sessionEpoch: proposal.fence.sessionEpoch,
					track,
					region: proposal.fence.region,
					settledThrough: nextWm,
					committedSuffix: suffixFragments,
					admittedCutSample: proposal.admittedCutSample,
					committedDisplayText: proposal.committedDisplayText,
				})
				hooks.onRealtimeWindowCommitted?.(settled)
				this.publishWindowSettled({
					meetingId: proposal.meetingId,
					sessionEpoch: proposal.fence.sessionEpoch,
					track,
					region: proposal.fence.region,
					loSample: proposal.loSample,
					hiSample: proposal.hiSample,
					owner: proposal.owner,
					outcome: 'committed',
					calibrationStatus: proposal.calibrationStatus,
					admittedRows,
					committedTurns: res.committedTurns,
					committedSuffix: suffixFragments,
					destinationPolicy: proposal.destinationPolicy,
				})
			}
			return 'committed'
		}

		const zeroOutcome: 'silence' | 'muted' | 'unresolved' =
			proposal.outcome === 'committed' ? 'silence' : proposal.outcome
		const res = this.vault.recordCaptureJournalOutcome(proposal.meetingId, {
			track,
			region: proposal.fence.region,
			loSample: proposal.loSample,
			hiSample: proposal.hiSample,
			windowHash: computeTimelineWindowHash({
				track,
				region: proposal.fence.region,
				loSample: proposal.loSample,
				hiSample: proposal.hiSample,
				outcome: zeroOutcome,
			}),
			outcome: zeroOutcome,
			settledToSample: nextWm,
			destinationPolicy: proposal.destinationPolicy,
		})
		b.settledWatermarkByTrack[track] = {
			region: proposal.fence.region,
			watermark: nextWm,
		}
		const settled: SettledRealtimeProposalResult = {
			proposal: { ...proposal, outcome: zeroOutcome },
			deduplicated: res.deduplicated,
			revision: 0,
			committedTurns: [],
			admittedRows: [],
			suppressedEchoTexts: [],
		}
		proposal.onCommitted?.(settled)
		if (!res.deduplicated) {
			this.publishWatermarkAdvanced({
				meetingId: proposal.meetingId,
				sessionEpoch: proposal.fence.sessionEpoch,
				track,
				region: proposal.fence.region,
				settledThrough: nextWm,
				committedSuffix: suffixFragments,
			})
			hooks.onRealtimeWindowCommitted?.(settled)
			if (zeroOutcome === 'unresolved') {
				this.publishGapRecorded({
					meetingId: proposal.meetingId,
					sessionEpoch: proposal.fence.sessionEpoch,
					track,
					region: proposal.fence.region,
					loSample: proposal.loSample,
					hiSample: proposal.hiSample,
					destinationPolicy: proposal.destinationPolicy,
				})
			} else {
				this.publishWindowSettled({
					meetingId: proposal.meetingId,
					sessionEpoch: proposal.fence.sessionEpoch,
					track,
					region: proposal.fence.region,
					loSample: proposal.loSample,
					hiSample: proposal.hiSample,
					owner: proposal.owner,
					outcome: zeroOutcome,
					calibrationStatus: 'not_applicable',
					admittedRows: [],
					committedTurns: [],
					committedSuffix: suffixFragments,
					destinationPolicy: proposal.destinationPolicy,
				})
			}
		}
		return 'committed'
	}

	private buildClaimKey(
		meetingId: string,
		windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number },
	): string {
		return `${meetingId}:${windowKey.track}:${windowKey.region}:${windowKey.loSample}:${windowKey.hiSample}`
	}

	tryClaimJournalWindow(
		meetingId: string,
		windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number },
		owner: 'calibration_worker' | 'stop_gap_recovery',
	): boolean {
		const key = this.buildClaimKey(meetingId, windowKey)
		const existing = this.claimedJournalWindows.get(key)
		if (existing && existing !== owner) {
			return false
		}
		this.claimedJournalWindows.set(key, owner)
		return true
	}

	releaseJournalWindow(
		meetingId: string,
		windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number },
		owner: 'calibration_worker' | 'stop_gap_recovery',
	): void {
		const key = this.buildClaimKey(meetingId, windowKey)
		if (this.claimedJournalWindows.get(key) === owner) {
			this.claimedJournalWindows.delete(key)
		}
	}

	saveTurnTranslation(input: {
		meetingId: string
		sessionEpoch?: number
		turnId: string
		track: AudioTrack
		expectedText: string
		expectedStartMs: number
		expectedEndMs: number
		translation: string
	}): TranscriptTurn | null {
		const deferDerived = this.isRecordingActive(input.meetingId)
		const updated = this.vault.updateTurnEnrichment(
			input.meetingId,
			input.turnId,
			{ translation: input.translation },
			{
				expectedTrack: input.track,
				expectedText: input.expectedText,
				expectedStartMs: input.expectedStartMs,
				expectedEndMs: input.expectedEndMs,
				deferDerived,
			},
		)
		if (!updated) return null
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'turn.translated',
				payload: { turn: updated },
			},
			'TimelineStore',
		)
		return updated
	}

	saveTurnParalinguistics(input: {
		meetingId: string
		sessionEpoch?: number
		turnId: string
		track: AudioTrack
		expectedText: string
		expectedStartMs: number
		expectedEndMs: number
		paralinguistics: TurnParalinguistics
	}): TranscriptTurn | null {
		const deferDerived = this.isRecordingActive(input.meetingId)
		const updated = this.vault.updateTurnEnrichment(
			input.meetingId,
			input.turnId,
			{ paralinguistics: input.paralinguistics },
			{
				expectedTrack: input.track,
				expectedText: input.expectedText,
				expectedStartMs: input.expectedStartMs,
				expectedEndMs: input.expectedEndMs,
				deferDerived,
			},
		)
		if (!updated) return null
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		const tensionAlert =
			input.paralinguistics.conflictScore >= 0.48 ||
			(input.paralinguistics.urgencyScore ?? 0) >= 0.48
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'turn.tone_analyzed',
				payload: { turn: updated, tensionAlert },
			},
			'TimelineStore',
		)
		return updated
	}

	publishWatermarkAdvanced(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		region: number
		settledThrough: number
		committedSuffix: readonly CommittedSeamFragment[]
		admittedCutSample?: number
		committedDisplayText?: string
	}): void {
		this.realtimeBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'watermark.advanced',
				payload: {
					track: input.track,
					region: input.region,
					settledThrough: input.settledThrough,
					committedSuffix: input.committedSuffix,
					...(input.admittedCutSample !== undefined
						? { admittedCutSample: input.admittedCutSample }
						: {}),
					...(input.committedDisplayText
						? { committedDisplayText: input.committedDisplayText }
						: {}),
				},
			},
			'TimelineStore',
		)
	}

	publishHotwordsUpdated(meetingId: string, hotwords: readonly string[]): void {
		const sessionEpoch = this.getSessionEpoch(meetingId)
		const env = {
			meetingId,
			sessionEpoch,
			type: 'hotwords.updated' as const,
			payload: { hotwords },
		}
		this.realtimeBus.publish(env, 'TimelineStore')
		this.pipelineBus.publish(env, 'TimelineStore')
	}

	publishWindowSettled(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
		owner: 'realtime_take0' | 'batch_backfill' | 'local_kiwy'
		outcome: 'committed' | 'silence' | 'muted'
		calibrationStatus: 'pending' | 'done' | 'not_applicable'
		admittedRows: readonly AdmittedCalibrationDraftRow[]
		committedTurns: readonly TranscriptTurn[]
		committedSuffix: readonly CommittedSeamFragment[]
		destinationPolicy: AudioDestinationPolicy
	}): void {
		const sessionEpoch = input.sessionEpoch ?? this.getSessionEpoch(input.meetingId)
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch,
				type: 'window.settled',
				payload: {
					track: input.track,
					region: input.region,
					loSample: input.loSample,
					hiSample: input.hiSample,
					owner: input.owner,
					outcome: input.outcome,
					calibrationStatus: input.calibrationStatus,
					admittedRows: input.admittedRows,
					committedTurns: input.committedTurns,
					committedSuffix: input.committedSuffix,
					destinationPolicy: input.destinationPolicy,
				},
			},
			'TimelineStore',
		)
		if (
			input.outcome === 'committed' &&
			input.calibrationStatus === 'done' &&
			input.committedTurns.length > 0
		) {
			this.pipelineBus.publish(
				{
					meetingId: input.meetingId,
					sessionEpoch,
					type: 'turns.calibration_skipped',
					payload: {
						track: input.track,
						turnIds: input.committedTurns.map((t) => t.id),
						reason: 'no_batch_provider',
					},
				},
				'TimelineStore',
			)
		}
	}

	publishGapRecorded(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
		destinationPolicy: AudioDestinationPolicy
	}): void {
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'gap.recorded',
				payload: {
					track: input.track,
					region: input.region,
					loSample: input.loSample,
					hiSample: input.hiSample,
					destinationPolicy: input.destinationPolicy,
				},
			},
			'TimelineStore',
		)
	}

	publishTurnFenced(input: {
		meetingId: string
		sessionEpoch?: number
		turnIds: readonly string[]
		reason: 'user_edit' | 'speaker_override' | 'annotation' | 'copilot'
	}): void {
		if (input.turnIds.length === 0) return
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'turn.fenced',
				payload: {
					turnIds: input.turnIds,
					reason: input.reason,
				},
			},
			'TimelineStore',
		)
	}

	publishTurnsCalibrated(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		updatedTurns: readonly TranscriptTurn[]
		removedTurnIds: readonly string[]
		skippedTurnIds: readonly string[]
		allTurns: readonly TranscriptTurn[]
		destinationPolicy: AudioDestinationPolicy
	}): void {
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'turns.calibrated',
				payload: {
					track: input.track,
					updatedTurns: input.updatedTurns,
					removedTurnIds: input.removedTurnIds,
					skippedTurnIds: input.skippedTurnIds,
					allTurns: input.allTurns,
					destinationPolicy: input.destinationPolicy,
				},
			},
			'TimelineStore',
		)
	}

	publishTurnsCalibrationSkipped(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		turnIds: readonly string[]
		reason: 'fenced' | 'no_batch_provider' | 'exhausted' | 'muted'
	}): void {
		if (input.turnIds.length === 0) return
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'turns.calibration_skipped',
				payload: {
					track: input.track,
					turnIds: input.turnIds,
					reason: input.reason,
				},
			},
			'TimelineStore',
		)
	}

	publishTurnsBackfilled(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
		committedTurns: readonly TranscriptTurn[]
		allTurns: readonly TranscriptTurn[]
		destinationPolicy: AudioDestinationPolicy
	}): void {
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch ?? this.getSessionEpoch(input.meetingId),
				type: 'turns.backfilled',
				payload: {
					track: input.track,
					region: input.region,
					loSample: input.loSample,
					hiSample: input.hiSample,
					committedTurns: input.committedTurns,
					allTurns: input.allTurns,
					destinationPolicy: input.destinationPolicy,
				},
			},
			'TimelineStore',
		)
	}

	publishAnnotationSubmitted(meetingId: string, annotation: UserAnnotation): void {
		this.pipelineBus.publish(
			{
				meetingId,
				sessionEpoch: this.getSessionEpoch(meetingId),
				type: 'annotation.submitted',
				payload: { annotation },
			},
			'TimelineStore',
		)
	}

	publishAnnotationResolved(
		meetingId: string,
		annotation: UserAnnotation,
		status: 'resolved' | 'failed',
	): void {
		this.pipelineBus.publish(
			{
				meetingId,
				sessionEpoch: this.getSessionEpoch(meetingId),
				type: 'annotation.resolved',
				payload: { annotation, status },
			},
			'TimelineStore',
		)
	}

	publishWorkspaceUpdated(input: {
		meetingId: string
		workspace: WorkspaceDocument
		notes?: PostMeetingNotes
		metaPatch?: { title?: string; tagIds?: readonly string[] }
		farewellSuggestion?: { reason: string }
	}): void {
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: this.getSessionEpoch(input.meetingId),
				type: 'workspace.updated',
				payload: {
					workspace: input.workspace,
					...(input.notes ? { notes: input.notes } : {}),
					...(input.metaPatch ? { metaPatch: input.metaPatch } : {}),
					...(input.farewellSuggestion ? { farewellSuggestion: input.farewellSuggestion } : {}),
				},
			},
			'TimelineStore',
		)
	}

	publishNotesReady(input: {
		meetingId: string
		notes: PostMeetingNotes
		notesReady: boolean
		pendingRecovery: boolean
	}): void {
		this.pipelineBus.publish(
			{
				meetingId: input.meetingId,
				sessionEpoch: this.getSessionEpoch(input.meetingId),
				type: 'notes.ready',
				payload: {
					notes: input.notes,
					notesReady: input.notesReady,
					pendingRecovery: input.pendingRecovery,
				},
			},
			'TimelineStore',
		)
	}

	/**
	 * Authoritative Workflow-B1 commit boundary: atomically applies M-to-N take.asr replacements,
	 * updates fenced trailing journal rows if any, marks calibrated turns dirty in rosoProgress,
	 * hits the crash-injection checkpoint, and publishes `turns.calibrated` / `turns.calibration_skipped`.
	 */
	commitAuthoritativeCalibration(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		destinationPolicy: AudioDestinationPolicy
		draftRows: ReadonlyArray<{
			turnId: string
			blockSeq: number
			base: SampleSpan
		}>
		windowPcm: SampleSpan
		appendToPrev: {
			turnId: string
			clipKey: string
			expectedText: string
			pieces: readonly string[]
			times: readonly SampleSpan[]
			cleanedText?: string
			hiSample: number
			endMs: number
			voice: string | null
		} | null
		newSegments: ReadonlyArray<{
			pieces: readonly string[]
			times: readonly SampleSpan[]
			cleanedText?: string
			loSample: number
			hiSample: number
			voice: string | null
			speakerOverride?: string
			overlap?: boolean
		}>
		journalUpdates: ReadonlyArray<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
			status: 'done' | 'skipped_fenced' | 'failed'
		}>
		fencedWindowKeys?: ReadonlyArray<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
		}>
		fencedTurnIds?: readonly string[]
		resolveSpeaker: (info: {
			track: AudioTrack
			voice: string | null
			speakerOverride?: string
		}) => string
		deferDerived?: boolean
	}): AuthoritativeBatchWindowResult {
		const committed = this.vault.runInTransaction(() => {
			const res = this.vault.applyAuthoritativeBatchWindow(input.meetingId, {
				track: input.track,
				draftRows: input.draftRows,
				windowPcm: input.windowPcm,
				appendToPrev: input.appendToPrev,
				newSegments: input.newSegments,
				journalUpdates: input.journalUpdates,
				resolveSpeaker: input.resolveSpeaker,
				deferDerived: input.deferDerived ?? this.isRecordingActive(input.meetingId),
			})
			if (input.fencedWindowKeys && input.fencedWindowKeys.length > 0) {
				this.vault.updateCaptureJournalCalibration(input.meetingId, input.fencedWindowKeys, {
					status: 'skipped_fenced',
				})
			}
			if (res.updatedTurns.length > 0) {
				const detail = this.vault.getMeeting(input.meetingId)
				if (detail) {
					const existingProg: RosoProgressState = detail.rosoProgress ?? {
						lastProcessedTurnSeq: 0,
						incrementalRunsSinceConsolidation: 0,
						turnsSinceConsolidation: 0,
						charsSinceConsolidation: 0,
						annotationsSinceConsolidation: 0,
					}
					const dirtySet = new Set(existingProg.dirtyTurnIds ?? [])
					for (const t of res.updatedTurns) dirtySet.add(t.id)
					this.vault.saveRosoProgress(input.meetingId, {
						...existingProg,
						dirtyTurnIds: [...dirtySet],
					})
				}
			}
			return res
		})

		if (
			committed.updatedTurns.length > 0 ||
			committed.removedTurnIds.length > 0 ||
			committed.skippedTurnIds.length > 0
		) {
			this.publishTurnsCalibrated({
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch,
				track: input.track,
				updatedTurns: committed.updatedTurns,
				removedTurnIds: committed.removedTurnIds,
				skippedTurnIds: committed.skippedTurnIds,
				allTurns: committed.allTurns,
				destinationPolicy: input.destinationPolicy,
			})
		}

		const allSkippedTurnIds = [
			...new Set([...committed.skippedTurnIds, ...(input.fencedTurnIds ?? [])]),
		]
		if (allSkippedTurnIds.length > 0) {
			this.publishTurnsCalibrationSkipped({
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch,
				track: input.track,
				turnIds: allSkippedTurnIds,
				reason: 'fenced',
			})
		}

		return committed
	}

	updateCalibrationJournalStatus(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		windowKeys: ReadonlyArray<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
		}>
		status: 'done' | 'retrying' | 'skipped_fenced' | 'failed'
		incrementRetry?: boolean
		skippedTurnIds?: readonly string[]
		skipReason?: 'fenced' | 'exhausted' | 'muted'
	}): void {
		if (input.windowKeys.length > 0) {
			this.vault.updateCaptureJournalCalibration(input.meetingId, input.windowKeys, {
				status: input.status,
				incrementRetry: input.incrementRetry,
			})
		}
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		if (input.skippedTurnIds && input.skippedTurnIds.length > 0 && input.skipReason) {
			this.publishTurnsCalibrationSkipped({
				meetingId: input.meetingId,
				sessionEpoch: input.sessionEpoch,
				track: input.track,
				turnIds: input.skippedTurnIds,
				reason: input.skipReason,
			})
		}
	}

	/**
	 * Commits a recovered `unresolved` gap window (from either `local_only` loopback Kiwy
	 * or `Draining` StopGapRecoveryFSM), splitting partial gaps atomically and inserting turns
	 * in global chronological order so SQL === composeTimeline() === Sync v3.
	 */
	commitRecoveredGapWindow(input: {
		meetingId: string
		sessionEpoch?: number
		track: AudioTrack
		region: number
		gapLoSample: number
		gapHiSample: number
		resolvedHiSample: number
		destinationPolicy: AudioDestinationPolicy
		owner: 'batch_backfill' | 'local_kiwy'
		outcome: 'committed' | 'silence'
		plans: readonly PlannedBlockCommit[]
		resolveSpeaker?: (info: {
			track: AudioTrack
			voice: string | null
			speakerOverride?: string
		}) => string
		deferDerived?: boolean
	}): { committedTurns: TranscriptTurn[]; allTurns: TranscriptTurn[]; deduplicated: boolean } {
		const deferDerived = input.deferDerived ?? this.isRecordingActive(input.meetingId)
		const result = this.vault.runInTransaction(() => {
			if (input.resolvedHiSample < input.gapHiSample) {
				this.vault.splitUnresolvedCaptureGap(input.meetingId, {
					track: input.track,
					region: input.region,
					gapLoSample: input.gapLoSample,
					gapHiSample: input.gapHiSample,
					resolvedHiSample: input.resolvedHiSample,
					destinationPolicy: input.destinationPolicy,
					remainderHash: computeTimelineWindowHash({
						track: input.track,
						region: input.region,
						loSample: input.resolvedHiSample,
						hiSample: input.gapHiSample,
						outcome: 'unresolved',
					}),
				})
			}

			if (input.outcome === 'committed' && input.plans.length > 0) {
				const windowHash = computeTimelineWindowHash({
					track: input.track,
					region: input.region,
					loSample: input.gapLoSample,
					hiSample: input.resolvedHiSample,
					outcome: 'committed',
					plans: input.plans,
				})
				const pub = this.vault.publishLiveBatchWindow(input.meetingId, {
					track: input.track,
					region: input.region,
					loSample: input.gapLoSample,
					hiSample: input.resolvedHiSample,
					windowHash,
					settledToSample: input.resolvedHiSample,
					destinationPolicy: input.destinationPolicy,
					calibrationStatus: 'done',
					owner: 'batch',
					plans: input.plans,
					deferDerived,
					insertChronologically: true,
					resolveSpeaker: input.resolveSpeaker,
				})
				const allTurns = this.vault.getMeeting(input.meetingId)?.turns ?? pub.committedTurns
				return {
					committedTurns: pub.committedTurns,
					allTurns,
					deduplicated: pub.deduplicated,
				}
			}

			const windowHash = computeTimelineWindowHash({
				track: input.track,
				region: input.region,
				loSample: input.gapLoSample,
				hiSample: input.resolvedHiSample,
				outcome: 'silence',
				plans: [],
			})
			const rec = this.vault.recordCaptureJournalOutcome(input.meetingId, {
				track: input.track,
				region: input.region,
				loSample: input.gapLoSample,
				hiSample: input.resolvedHiSample,
				windowHash,
				outcome: 'silence',
				settledToSample: input.resolvedHiSample,
				destinationPolicy: input.destinationPolicy,
			})
			return {
				committedTurns: [],
				allTurns: this.vault.getMeeting(input.meetingId)?.turns ?? [],
				deduplicated: rec.deduplicated,
			}
		})

		if (!result.deduplicated) {
			if (input.outcome === 'committed' && result.committedTurns.length > 0) {
				this.publishTurnsBackfilled({
					meetingId: input.meetingId,
					sessionEpoch: input.sessionEpoch,
					track: input.track,
					region: input.region,
					loSample: input.gapLoSample,
					hiSample: input.resolvedHiSample,
					committedTurns: result.committedTurns,
					allTurns: result.allTurns,
					destinationPolicy: input.destinationPolicy,
				})
			} else {
				this.publishWindowSettled({
					meetingId: input.meetingId,
					sessionEpoch: input.sessionEpoch,
					track: input.track,
					region: input.region,
					loSample: input.gapLoSample,
					hiSample: input.resolvedHiSample,
					owner: input.owner,
					outcome: 'silence',
					calibrationStatus: 'not_applicable',
					admittedRows: [],
					committedTurns: [],
					committedSuffix: [],
					destinationPolicy: input.destinationPolicy,
				})
			}
		}

		return result
	}

	commitUserTranscriptPatch(
		meetingId: string,
		input: PatchMeetingTranscriptInput,
	): TranscriptPatchResult {
		const patched = this.vault.patchMeetingTranscript(meetingId, input)
		const fencedIds: string[] = []
		for (const op of input.ops) {
			if (op.op === 'update_turn' || op.op === 'delete_turn') {
				fencedIds.push(op.turnId)
			} else if (op.op === 'insert_turn') {
				fencedIds.push(op.turn.id)
			} else if (op.op === 'replace_window') {
				for (const t of op.turns) fencedIds.push(t.id)
			}
		}
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.publishTurnFenced({
			meetingId,
			turnIds: [...new Set(fencedIds)],
			reason: 'user_edit',
		})
		return patched
	}

	commitTurnSpeakersBatch(
		meetingId: string,
		updates: ReadonlyArray<{ id: string; speaker: string }>,
		options?: {
			deferDerived?: boolean
			source?: 'user' | 'ai'
			fenceReason?: 'speaker_override' | 'annotation' | 'copilot'
		},
	): TranscriptTurn[] {
		const turns = this.vault.updateTurnSpeakersBatch(meetingId, updates, {
			deferDerived: options?.deferDerived ?? this.isRecordingActive(meetingId),
			source: options?.source,
		})
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		if (options?.source === 'user' && updates.length > 0) {
			this.publishTurnFenced({
				meetingId,
				turnIds: updates.map((u) => u.id),
				reason: options.fenceReason ?? 'speaker_override',
			})
		}
		return turns
	}

	commitTurnsTextBatch(
		meetingId: string,
		updates: ReadonlyArray<{
			id: string
			text: string
			translation?: string | null
			refined?: boolean
		}>,
		options?: {
			deferDerived?: boolean
			source?: 'user' | 'ai'
			fenceReason?: 'user_edit' | 'annotation' | 'copilot'
		},
	): TranscriptTurn[] {
		const turns = this.vault.updateTurnsTextBatch(meetingId, updates, {
			deferDerived: options?.deferDerived ?? this.isRecordingActive(meetingId),
			source: options?.source,
		})
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		if (options?.source === 'user' && updates.length > 0) {
			this.publishTurnFenced({
				meetingId,
				turnIds: updates.map((u) => u.id),
				reason: options.fenceReason ?? 'user_edit',
			})
		}
		return turns
	}

	submitAnnotation(meetingId: string, annotation: UserAnnotation): UserAnnotation {
		const saved = this.vault.upsertAnnotation(annotation)
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.publishAnnotationSubmitted(meetingId, saved)
		return saved
	}

	markAnnotationRevising(meetingId: string, annotation: UserAnnotation): UserAnnotation {
		return this.vault.upsertAnnotation({
			...annotation,
			status: 'revising',
		})
	}

	resolveAnnotationStatus(
		meetingId: string,
		annotation: UserAnnotation,
		status: 'resolved' | 'failed',
	): UserAnnotation {
		const saved = this.vault.upsertAnnotation(annotation)
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.publishAnnotationResolved(meetingId, saved, status)
		return saved
	}

	/**
	 * Single atomic `BEGIN IMMEDIATE` multi-asset CAS commit for user-driven Copilot / Annotation
	 * revisions (`docs/07` §5.3). Validates structural asset revisions upfront; if any structural
	 * CAS conflicts, aborts the entire batch without half-updating transcript vs docs/notes/workspace.
	 */
	commitAtomicCrossAssetRevision(input: {
		meetingId: string
		source: 'user' | 'ai'
		fenceReason: 'annotation' | 'copilot' | 'user_edit'
		requireAllStructuralCas: boolean
		snapshotTurnsById: ReadonlyMap<string, TranscriptTurn>
		stagedSpeakerUpdates: ReadonlyMap<string, { id: string; speaker: string }>
		stagedTextUpdates: ReadonlyMap<
			string,
			{ id: string; text: string; translation?: string | null; refined?: boolean }
		>
		stagedGlossaryAdds: ReadonlySet<string>
		stagedPersonLinks: ReadonlySet<string>
		stagedHotwords: readonly string[]
		stagedMetaPatch?: {
			title?: string
			description?: string
			seriesId?: string | null
			tagIds?: string[]
		} | null
		expectedMetaSnapshot?: {
			title: string
			description: string
			seriesId: string | null
			tagIdsKey: string
		}
		dirtyDocs?: ReadonlyArray<{ slug: string; doc: MeetingDocRecord; expectedRevision: number }>
		workspaceCommit?: { workspace: WorkspaceDocument; expectedRevision: number } | null
		notesCommit?: { notes: PostMeetingNotes; expectedRevision: number } | null
		appliedAnnotation?: UserAnnotation | null
		nextProgress?: RosoProgressState | null
		farewellSuggestion?: { reason: string } | null
		buildHotwordsForBroadcast?: () => string[]
	}): {
		abortedByCasConflict: boolean
		transcriptChanged: boolean
		persistedTurns: TranscriptTurn[]
		fencedTurnIds: string[]
		glossaryAdds: string[]
		peopleLinked: boolean
		metaSummary: MeetingSummary | null
		hotwordsSummary: MeetingSummary | null
		docsSaved: MeetingDocRecord[]
		workspaceSaved: boolean
		notesSaved: boolean
		notesRevision?: number
		savedAnnotation: UserAnnotation | null
	} | null {
		const committed = this.vault.runInTransaction(() => {
			const latest = this.vault.getMeeting(input.meetingId)
			if (!latest) return null

			const workspaceCasOk =
				!input.workspaceCommit ||
				latest.workspace.revision === input.workspaceCommit.expectedRevision
			const notesCasOk =
				!input.notesCommit || (latest.notesRevision ?? 0) === input.notesCommit.expectedRevision

			let metaCasOk = true
			if (input.stagedMetaPatch) {
				if (!input.expectedMetaSnapshot) {
					if (input.requireAllStructuralCas) metaCasOk = false
				} else {
					const exp = input.expectedMetaSnapshot
					if (input.stagedMetaPatch.title !== undefined && latest.title !== exp.title) {
						metaCasOk = false
					}
					if (
						input.stagedMetaPatch.description !== undefined &&
						(latest.description ?? '') !== exp.description
					) {
						metaCasOk = false
					}
					if (
						input.stagedMetaPatch.seriesId !== undefined &&
						(latest.seriesId ?? null) !== exp.seriesId
					) {
						metaCasOk = false
					}
					if (
						input.stagedMetaPatch.tagIds !== undefined &&
						[...latest.tagIds].sort().join(',') !== exp.tagIdsKey
					) {
						metaCasOk = false
					}
				}
			}

			let docsCasOk = true
			if (input.dirtyDocs && input.dirtyDocs.length > 0) {
				for (const item of input.dirtyDocs) {
					const curDoc = this.vault.getMeetingDoc(input.meetingId, item.slug)
					if (!curDoc || curDoc.revision !== item.expectedRevision) {
						docsCasOk = false
						break
					}
				}
			}

			const currentTurnsById = new Map(latest.turns.map((t) => [t.id, t] as const))
			let speakersCasOk = true
			const validSpeakerUpdates: Array<{ id: string; speaker: string }> = []
			for (const upd of input.stagedSpeakerUpdates.values()) {
				const cur = currentTurnsById.get(upd.id)
				const orig = input.snapshotTurnsById.get(upd.id)
				if (!cur || !orig || cur.speaker !== orig.speaker) {
					speakersCasOk = false
					continue
				}
				if (cur.speaker !== upd.speaker) {
					validSpeakerUpdates.push(upd)
				}
			}

			let textsCasOk = true
			const validTextUpdates: Array<{
				id: string
				text: string
				translation?: string | null
				refined?: boolean
			}> = []
			for (const upd of input.stagedTextUpdates.values()) {
				const cur = currentTurnsById.get(upd.id)
				const orig = input.snapshotTurnsById.get(upd.id)
				if (!cur || !orig) {
					textsCasOk = false
					continue
				}
				const textMatches = cur.text === orig.text
				const translationMatches =
					input.requireAllStructuralCas || upd.translation !== undefined
						? (cur.translation ?? null) === (orig.translation ?? null)
						: true
				if (textMatches && translationMatches) {
					validTextUpdates.push(upd)
				} else {
					textsCasOk = false
				}
			}

			if (
				input.requireAllStructuralCas &&
				(!workspaceCasOk ||
					!notesCasOk ||
					!metaCasOk ||
					!docsCasOk ||
					!speakersCasOk ||
					!textsCasOk)
			) {
				return {
					abortedByCasConflict: true,
					transcriptChanged: false,
					persistedTurns: latest.turns,
					fencedTurnIds: [] as string[],
					glossaryAdds: [] as string[],
					peopleLinked: false,
					metaSummary: null as MeetingSummary | null,
					hotwordsSummary: null as MeetingSummary | null,
					docsSaved: [] as MeetingDocRecord[],
					workspaceSaved: false,
					notesSaved: false,
					notesRevision: latest.notesRevision,
					savedAnnotation: null as UserAnnotation | null,
				}
			}

			const glossaryAdds: string[] = []
			for (const term of input.stagedGlossaryAdds) {
				this.vault.addGlossaryTerm(term)
				glossaryAdds.push(term)
			}

			let persistedTurns = latest.turns
			const deferDerived = this.isRecordingActive(input.meetingId)
			if (validSpeakerUpdates.length > 0) {
				persistedTurns = this.vault.updateTurnSpeakersBatch(input.meetingId, validSpeakerUpdates, {
					deferDerived,
					source: input.source,
				})
			}
			if (validTextUpdates.length > 0) {
				persistedTurns = this.vault.updateTurnsTextBatch(input.meetingId, validTextUpdates, {
					deferDerived,
					source: input.source,
				})
			}
			const transcriptChanged = validSpeakerUpdates.length > 0 || validTextUpdates.length > 0
			const fencedTurnIds =
				input.source === 'user'
					? [
							...new Set([
								...validSpeakerUpdates.map((u) => u.id),
								...validTextUpdates.map((u) => u.id),
							]),
						]
					: []

			let peopleLinked = false
			if (input.stagedPersonLinks.size > 0) {
				for (const personId of input.stagedPersonLinks) {
					this.vault.linkPersonToMeeting(input.meetingId, personId)
				}
				peopleLinked = true
			}

			let metaSummary: MeetingSummary | null = null
			if (input.stagedMetaPatch && metaCasOk) {
				metaSummary = this.vault.updateMeetingMeta(input.meetingId, input.stagedMetaPatch)
			}

			let hotwordsSummary: MeetingSummary | null = null
			if (input.stagedHotwords.length > 0) {
				const currentSummary = this.vault.getMeetingSummary(input.meetingId)
				const rawMeta = currentSummary?.metadata?.aiHotwords
				const prevHotwords = Array.isArray(rawMeta)
					? rawMeta.filter((x): x is string => typeof x === 'string')
					: []
				const merged = [...new Set([...input.stagedHotwords, ...prevHotwords])]
					.map((s) => s.trim())
					.filter(Boolean)
					.slice(0, 60)
				if (merged.length > 0) {
					hotwordsSummary = this.vault.updateMeetingAiHotwords(input.meetingId, merged)
				}
			}

			const docsSaved: MeetingDocRecord[] = []
			if (input.dirtyDocs && docsCasOk) {
				for (const item of input.dirtyDocs) {
					const saved = this.vault.putMeetingDoc(input.meetingId, {
						slug: item.slug,
						kind: item.doc.kind,
						title: item.doc.title,
						content: item.doc.content,
						source: item.doc.source,
						sortOrder: item.doc.sortOrder,
						ifMatchRevision: item.expectedRevision,
					})
					docsSaved.push(saved.doc)
				}
			}

			let workspaceSaved = false
			if (input.workspaceCommit && workspaceCasOk) {
				this.vault.saveWorkspace(input.meetingId, input.workspaceCommit.workspace)
				workspaceSaved = true
			}

			let notesSaved = false
			let notesRevision = latest.notesRevision
			if (input.notesCommit && notesCasOk) {
				this.vault.saveNotes(input.meetingId, input.notesCommit.notes)
				notesSaved = true
				notesRevision = this.vault.getMeeting(input.meetingId)?.notesRevision
			}

			let savedAnnotation: UserAnnotation | null = null
			if (input.appliedAnnotation) {
				savedAnnotation = this.vault.upsertAnnotation(input.appliedAnnotation)
			}

			if (input.nextProgress) {
				this.vault.saveRosoProgress(input.meetingId, input.nextProgress)
			}

			return {
				abortedByCasConflict: false,
				transcriptChanged,
				persistedTurns,
				fencedTurnIds,
				glossaryAdds,
				peopleLinked,
				metaSummary,
				hotwordsSummary,
				docsSaved,
				workspaceSaved,
				notesSaved,
				notesRevision,
				savedAnnotation,
			}
		})

		if (!committed || committed.abortedByCasConflict) {
			return committed
		}

		this.clock.checkpoint('sqlite_commit_before_bus_publish')

		if (committed.fencedTurnIds.length > 0) {
			this.publishTurnFenced({
				meetingId: input.meetingId,
				turnIds: committed.fencedTurnIds,
				reason: input.fenceReason,
			})
		}

		if (
			(committed.workspaceSaved || input.stagedHotwords.length > 0) &&
			input.buildHotwordsForBroadcast
		) {
			const nextHotwords = input.buildHotwordsForBroadcast()
			if (this.isRecordingActive(input.meetingId)) {
				this.publishHotwordsUpdated(input.meetingId, nextHotwords)
			}
		}

		if (committed.workspaceSaved || input.farewellSuggestion) {
			const wsToEmit =
				input.workspaceCommit?.workspace ?? this.vault.getMeeting(input.meetingId)?.workspace
			if (wsToEmit) {
				this.publishWorkspaceUpdated({
					meetingId: input.meetingId,
					workspace: structuredClone(wsToEmit),
					...(committed.notesSaved && input.notesCommit ? { notes: input.notesCommit.notes } : {}),
					...(input.stagedMetaPatch
						? {
								metaPatch: {
									...(input.stagedMetaPatch.title ? { title: input.stagedMetaPatch.title } : {}),
									...(input.stagedMetaPatch.tagIds ? { tagIds: input.stagedMetaPatch.tagIds } : {}),
								},
							}
						: {}),
					...(input.farewellSuggestion ? { farewellSuggestion: input.farewellSuggestion } : {}),
				})
			}
		}

		if (committed.savedAnnotation) {
			this.publishAnnotationResolved(input.meetingId, committed.savedAnnotation, 'resolved')
		}

		return committed
	}

	commitFinalPostMeetingNotes(input: {
		meetingId: string
		expectedNotesRevision: number
		notes: PostMeetingNotes
		synthesized: boolean
		pendingRecovery: boolean
		suggestedTitle?: string | null
		suggestedTagIds?: readonly string[]
	}): {
		applied: boolean
		notes: PostMeetingNotes
		notesRevision?: number
		workspace?: WorkspaceDocument
		notesReady: boolean
		pendingRecovery: boolean
	} {
		const res = this.vault.runInTransaction(() => {
			const latest = this.vault.getMeeting(input.meetingId)
			if (!latest) {
				return {
					applied: false,
					notes: input.notes,
					notesReady: false,
					pendingRecovery: true,
				}
			}
			const journal = this.vault.getCaptureJournalState(input.meetingId)
			const journalIncomplete = journal.hasUnresolved || journal.hasPendingCalibration
			const effectivePendingRecovery = input.pendingRecovery || journalIncomplete
			const authoritativeReady = input.synthesized && !effectivePendingRecovery

			if ((latest.notesRevision ?? 0) !== input.expectedNotesRevision) {
				return {
					applied: false,
					notes: latest.notes,
					notesRevision: latest.notesRevision,
					workspace: latest.workspace,
					notesReady: authoritativeReady,
					pendingRecovery: effectivePendingRecovery,
				}
			}
			if (authoritativeReady) {
				this.vault.saveNotes(input.meetingId, input.notes, { clearNotesStale: true })
			} else {
				this.vault.saveNotes(input.meetingId, input.notes, { setNotesStale: true })
			}
			if (input.suggestedTitle) {
				this.vault.updateMeetingTitle(input.meetingId, input.suggestedTitle)
			}
			if (input.suggestedTagIds && input.suggestedTagIds.length > 0) {
				const mergedTags = [...new Set([...latest.tagIds, ...input.suggestedTagIds])]
				this.vault.updateMeetingMeta(input.meetingId, { tagIds: mergedTags })
			}
			const afterSave = this.vault.getMeeting(input.meetingId)
			return {
				applied: true,
				notes: afterSave?.notes ?? input.notes,
				notesRevision: afterSave?.notesRevision,
				workspace: afterSave?.workspace,
				notesReady: authoritativeReady,
				pendingRecovery: effectivePendingRecovery,
			}
		})

		if (res.applied) {
			this.clock.checkpoint('sqlite_commit_before_bus_publish')
			this.publishNotesReady({
				meetingId: input.meetingId,
				notes: res.notes,
				notesReady: res.notesReady,
				pendingRecovery: res.pendingRecovery,
			})
		}

		return res
	}

	markNotesPendingRecovery(meetingId: string): PostMeetingNotes | null {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return null
		const existingProg: RosoProgressState = detail.rosoProgress ?? {
			lastProcessedTurnSeq: 0,
			incrementalRunsSinceConsolidation: 0,
			turnsSinceConsolidation: 0,
			charsSinceConsolidation: 0,
			annotationsSinceConsolidation: 0,
		}
		this.vault.saveRosoProgress(meetingId, {
			...existingProg,
			notesStale: true,
		})
		this.clock.checkpoint('sqlite_commit_before_bus_publish')
		this.publishNotesReady({
			meetingId,
			notes: detail.notes,
			notesReady: false,
			pendingRecovery: true,
		})
		return detail.notes
	}
}
