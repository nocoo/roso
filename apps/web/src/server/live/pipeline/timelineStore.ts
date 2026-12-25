import type {
	AudioDestinationPolicy,
	AudioTrack,
	MeetingDetail,
	MeetingSummary,
	PostMeetingNotes,
	TranscriptTurn,
	TurnParalinguistics,
	UserAnnotation,
	WorkspaceDocument,
} from '../../../shared/types.ts'
import type { WorkspaceVault } from '../../vault.ts'
import type { ClockPort } from '../bus/clock.ts'
import type { AdmittedCalibrationDraftRow, CommittedSeamFragment } from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

export interface TimelineStoreOptions {
	readonly vault: WorkspaceVault
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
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
	private readonly getSessionEpoch: (meetingId: string) => number
	private readonly isRecordingActive: (meetingId: string) => boolean
	private readonly claimedJournalWindows = new Map<string, string>()

	constructor(options: TimelineStoreOptions) {
		this.vault = options.vault
		this.clock = options.clock
		this.realtimeBus = options.realtimeBus
		this.pipelineBus = options.pipelineBus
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
