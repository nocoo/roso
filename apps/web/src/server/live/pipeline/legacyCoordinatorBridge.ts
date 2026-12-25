import type { AudioDestinationPolicy, AudioTrack, TranscriptTurn } from '../../../shared/types.ts'
import type { CalibratedTurnsEvent, PublishedWindowEvent } from '../../liveBatchCommitter.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { TimelineStore } from './timelineStore.ts'

export interface LegacyCoordinatorEventBridgeOptions {
	readonly timelineStore: TimelineStore
	readonly pipelineBus: PipelineBus
	readonly getSessionEpoch: (meetingId: string) => number
}

/**
 * Phase 1-2 unidirectional adapter bridging MeetingBatchCoordinator callbacks
 * into authoritative TimelineStore / PipelineBus domain events.
 * Deleted in Phase 3 alongside liveBatchCommitter.ts.
 */
export class LegacyCoordinatorEventBridge {
	private readonly timelineStore: TimelineStore
	private readonly pipelineBus: PipelineBus
	private readonly getSessionEpoch: (meetingId: string) => number

	constructor(options: LegacyCoordinatorEventBridgeOptions) {
		this.timelineStore = options.timelineStore
		this.pipelineBus = options.pipelineBus
		this.getSessionEpoch = options.getSessionEpoch
	}

	onPublishedWindow(meetingId: string, event: PublishedWindowEvent): void {
		const { proposal, committedTurns, admittedRows } = event
		const sessionEpoch = this.getSessionEpoch(meetingId)
		const suffix = proposal.committedSuffix.map((s) => ({
			text: s.piece,
			loSample: s.loSample,
			hiSample: s.hiSample,
		}))

		this.timelineStore.publishWatermarkAdvanced({
			meetingId,
			sessionEpoch,
			track: proposal.fence.track,
			region: proposal.fence.region,
			settledThrough: proposal.nextWatermark,
			committedSuffix: suffix,
		})

		if (proposal.outcome === 'unresolved') {
			this.timelineStore.publishGapRecorded({
				meetingId,
				sessionEpoch,
				track: proposal.fence.track,
				region: proposal.fence.region,
				loSample: proposal.loSample,
				hiSample: proposal.hiSample,
				destinationPolicy: proposal.destinationPolicy,
			})
			return
		}

		const owner =
			proposal.owner === 'realtime_take0'
				? 'realtime_take0'
				: proposal.providerId === 'kiwy-batch-stt' || proposal.providerId === 'kiwy'
					? 'local_kiwy'
					: 'batch_backfill'
		const calibrationStatus =
			proposal.owner === 'realtime_take0'
				? proposal.calibrationStatus === 'pending'
					? 'pending'
					: 'done'
				: 'not_applicable'

		this.timelineStore.publishWindowSettled({
			meetingId,
			sessionEpoch,
			track: proposal.fence.track,
			region: proposal.fence.region,
			loSample: proposal.loSample,
			hiSample: proposal.hiSample,
			owner,
			outcome: proposal.outcome,
			calibrationStatus,
			admittedRows: admittedRows.map((r) => ({
				turnId: r.turnId,
				track: r.track,
				region: r.region,
				blockSeq: r.blockSeq,
				firstPiece: r.base[0],
				afterPiece: r.base[1],
				pcm: r.pcm,
				speaker: r.speaker,
				voice: r.voice,
				text: r.take0Text ?? '',
				windowKey: r.windowKey,
			})),
			committedTurns,
			committedSuffix: suffix,
			destinationPolicy: proposal.destinationPolicy,
		})
	}

	onStreamingCommittedTurns(input: {
		meetingId: string
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
		committedTurns: readonly TranscriptTurn[]
		destinationPolicy: AudioDestinationPolicy
	}): void {
		const sessionEpoch = this.getSessionEpoch(input.meetingId)
		this.timelineStore.publishWatermarkAdvanced({
			meetingId: input.meetingId,
			sessionEpoch,
			track: input.track,
			region: input.region,
			settledThrough: input.hiSample,
			committedSuffix: [],
		})
		this.timelineStore.publishWindowSettled({
			meetingId: input.meetingId,
			sessionEpoch,
			track: input.track,
			region: input.region,
			loSample: input.loSample,
			hiSample: input.hiSample,
			owner: 'realtime_take0',
			outcome: 'committed',
			calibrationStatus: 'done',
			admittedRows: [],
			committedTurns: input.committedTurns,
			committedSuffix: [],
			destinationPolicy: input.destinationPolicy,
		})
	}

	onCalibrated(
		meetingId: string,
		destinationPolicy: AudioDestinationPolicy,
		event: CalibratedTurnsEvent,
	): void {
		this.timelineStore.publishTurnsCalibrated({
			meetingId,
			sessionEpoch: this.getSessionEpoch(meetingId),
			track: event.track,
			updatedTurns: event.updatedTurns,
			removedTurnIds: event.removedTurnIds,
			skippedTurnIds: event.skippedTurnIds,
			allTurns: event.allTurns,
			destinationPolicy,
		})
	}

	onCalibrationSkipped(
		meetingId: string,
		info: {
			track: AudioTrack
			turnIds: readonly string[]
			reason?: 'fenced' | 'no_batch_provider' | 'exhausted' | 'muted'
		},
	): void {
		this.timelineStore.publishTurnsCalibrationSkipped({
			meetingId,
			sessionEpoch: this.getSessionEpoch(meetingId),
			track: info.track,
			turnIds: info.turnIds,
			reason: info.reason ?? 'fenced',
		})
	}

	onCalibrationState(
		meetingId: string,
		info: {
			track: AudioTrack
			turnIds: readonly string[]
			status: 'calibrating' | 'calibrated' | 'draft'
		},
	): void {
		if (info.turnIds.length === 0) return
		if (info.status !== 'calibrating' && info.status !== 'draft') return
		this.pipelineBus.publish(
			{
				meetingId,
				sessionEpoch: this.getSessionEpoch(meetingId),
				type: 'calibration.state_changed',
				payload: {
					track: info.track,
					turnIds: info.turnIds,
					state: info.status,
				},
			},
			'CalibrationWorkerFSM',
		)
	}

	onBackfilled(input: {
		meetingId: string
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
		committedTurns: readonly TranscriptTurn[]
		allTurns: readonly TranscriptTurn[]
		destinationPolicy: AudioDestinationPolicy
	}): void {
		this.timelineStore.publishTurnsBackfilled({
			meetingId: input.meetingId,
			sessionEpoch: this.getSessionEpoch(input.meetingId),
			track: input.track,
			region: input.region,
			loSample: input.loSample,
			hiSample: input.hiSample,
			committedTurns: input.committedTurns,
			allTurns: input.allTurns,
			destinationPolicy: input.destinationPolicy,
		})
	}
}
