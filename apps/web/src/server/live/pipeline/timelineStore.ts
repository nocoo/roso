import type {
	AudioDestinationPolicy,
	AudioTrack,
	MeetingDetail,
	MeetingSummary,
	PostMeetingNotes,
	RecordingMode,
	TranscriptTurn,
	TurnParalinguistics,
	UserAnnotation,
	WorkspaceDocument,
} from '../../../shared/types.ts'
import type { PlannedBlockCommit, SeamTokenEvidence } from '../../compute/batchWindowPlanner.ts'
import type { DiarSnapshot, SampleSpan } from '../../timeline.ts'
import type { WorkspaceVault } from '../../vault.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type {
	AdmittedCalibrationDraftRow,
	CommittedSeamFragment,
	LiveSessionPhase,
} from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'
import { createHash } from 'node:crypto'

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
}

interface MeetingBarrierState {
	pending: PendingBarrierItem[]
	openSpeechStartByTrack: Record<AudioTrack, number | null>
	settledWatermarkByTrack: Record<AudioTrack, { region: number; watermark: number }>
	timer: ClockTimerHandle | null
	draining: boolean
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
			this.flushBarrierEligible(meetingId, false)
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
				journalState.allSpansByTrack[track].length > 0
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
	 * Non-blocking realtime proposal registration (< 0.2ms, zero network await).
	 * Holds up to 2.5s asynchronously via ClockPort only when dual-track ordering requires waiting
	 * for an earlier in-progress opposite-track utterance; flushes immediately on single-track or drain.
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
		})
		this.flushBarrierEligible(proposal.meetingId, Boolean(proposal.isDrain))
	}

	flushRealtimeBarrier(meetingId: string): void {
		const b = this.barriers.get(meetingId)
		if (!b) return
		this.clock.clearTimeout(b.timer)
		b.timer = null
		this.flushBarrierEligible(meetingId, true)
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

	private flushBarrierEligible(meetingId: string, forceAll: boolean): void {
		const b = this.barriers.get(meetingId)
		const hooks = this.commitHooks.get(meetingId)
		if (!b || !hooks || b.draining) return

		b.draining = true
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
				b.pending.shift()
				this.commitRealtimeProposalNow(b, hooks, head.proposal)
			}
			if (b.pending.length === 0) {
				this.clock.clearTimeout(b.timer)
				b.timer = null
			}
		} finally {
			b.draining = false
		}
	}

	private commitRealtimeProposalNow(
		b: MeetingBarrierState,
		hooks: MeetingProposalCommitHooks,
		proposal: RealtimeWindowProposal,
	): void {
		if (!hooks.isFenceValid(proposal.fence)) return
		const track = proposal.fence.track
		const curWm = b.settledWatermarkByTrack[track]
		if (
			curWm.region === proposal.fence.region &&
			curWm.watermark !== proposal.fence.expectedWatermark
		) {
			return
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
			return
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
}
