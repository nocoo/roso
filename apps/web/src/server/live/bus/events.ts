import type {
	AiTelemetryKind,
	AudioDestinationPolicy,
	AudioTrack,
	MeetingLiveTranslateState,
	PostMeetingNotes,
	RecordingMode,
	TranscriptTurn,
	TranslationSettings,
	UserAnnotation,
	WorkspaceDocument,
} from '../../../shared/types.ts'
import type { SampleSpan } from '../../timeline.ts'

export type LiveSessionPhase =
	| 'idle'
	| 'starting'
	| 'recording'
	| 'sealing'
	| 'paused'
	| 'draining'
	| 'finalizing'
	| 'completed'
	| 'discarded'

export type SealTarget = 'paused' | 'mode_switch' | 'draining'

export type LiveModuleId =
	| 'SessionLifecycleFSM'
	| 'AutoEndGuardFSM'
	| 'AudioIngestFSM'
	| 'StreamSttFSM'
	| 'DiarizerFSM'
	| 'TrackAdmissionFSM'
	| 'LiveTranslateFSM'
	| 'LiveStageProjection'
	| 'TimelineStore'
	| 'PipelineSupervisor'
	| 'TurnLifecycleTracker'
	| 'CalibrationWorkerFSM'
	| 'StopGapRecoveryFSM'
	| 'TranslationWorkerFSM'
	| 'ParalinguisticsWorkerFSM'
	| 'WorkspaceAgentFSM'
	| 'TelemetryAndWsGateway'

export type LivePublisherId = LiveModuleId | 'ApiCallDecorator' | 'BusFaultIsolation'

export interface CommittedSeamFragment {
	text: string
	loSample: number
	hiSample: number
}

export interface LiveStageCaptionSnapshot {
	track: AudioTrack
	committedTailText: string
	hypothesisText: string
	displayText: string
	speakerHint: string | null
	updatedAtMs: number
}

export interface AdmittedCalibrationDraftRow {
	turnId: string
	track: AudioTrack
	region: number
	blockSeq: number
	firstPiece: number
	afterPiece: number
	pcm: SampleSpan
	speaker: string
	voice: string | null
	text: string
	windowKey: {
		track: AudioTrack
		region: number
		loSample: number
		hiSample: number
	}
}

export interface EventEnvelope<TType extends string, TPayload> {
	readonly meetingId: string
	readonly sessionEpoch: number
	readonly type: TType
	readonly payload: TPayload
}

export type SessionPhaseChangedPayload = {
	phase: LiveSessionPhase
	prevPhase: LiveSessionPhase
	sessionEpoch: number
	captureGeneration: number
	region: number
	sealTarget?: SealTarget
	mode: RecordingMode
	destinationPolicy: AudioDestinationPolicy
}

export type SessionModeChangedPayload = {
	mode: RecordingMode
	prevMode: RecordingMode
	diarTrack: AudioTrack
	sessionEpoch: number
	captureGeneration: number
	region: number
}

export type TranslationToggledPayload = {
	settings: TranslationSettings
	prevSettings?: TranslationSettings
	sessionEpoch: number
}

export type SessionStopRequestedPayload = {
	reason: 'idle_timeout' | 'ai_farewell'
	idleSec: number
	summaryReason?: string
	sessionEpoch: number
}

export type WatermarkAdvancedPayload = {
	track: AudioTrack
	region: number
	settledThrough: number
	committedSuffix: readonly CommittedSeamFragment[]
	admittedCutSample?: number
	committedDisplayText?: string
}

export type HotwordsUpdatedPayload = {
	hotwords: readonly string[]
}

export type RealtimeEvent =
	| EventEnvelope<'session.phase_changed', SessionPhaseChangedPayload>
	| EventEnvelope<'session.mode_changed', SessionModeChangedPayload>
	| EventEnvelope<'watermark.advanced', WatermarkAdvancedPayload>
	| EventEnvelope<'hotwords.updated', HotwordsUpdatedPayload>
	| EventEnvelope<
			'audio.pcm_written',
			{
				track: AudioTrack
				pcm16: Int16Array
				loSample: number
				hiSample: number
				rms: number
				peak: number
				speechFrame: boolean
				muted: boolean
				ambientFloorRms: number
				liveEgressAllowed: boolean
			}
	  >
	| EventEnvelope<'audio.level', { mic: number; remote: number }>
	| EventEnvelope<
			'stt.hypothesis',
			{
				track: AudioTrack
				streamEpoch: number
				text: string
				speakerLabel?: string
				startMs?: number
				endMs?: number
			}
	  >
	| EventEnvelope<
			'stt.delta',
			{
				track: AudioTrack
				streamEpoch: number
				text: string
				audioSample: number
				speakerLabel?: string
				startMs?: number
				endMs?: number
				preSegmentedFinal?: {
					startMs: number
					endMs: number
				}
			}
	  >
	| EventEnvelope<
			'stt.outage',
			{
				track: AudioTrack
				streamEpoch: number
				reason: string
				reconnecting: boolean
			}
	  >
	| EventEnvelope<
			'diar.batch',
			{
				track: AudioTrack
				diarEpoch: number
				seq: number
				lo: number
				hi: number
				coveredSpan: SampleSpan
				activity: ReadonlyArray<readonly [number, number, string]>
				assignments: ReadonlyArray<readonly [string, string | null]>
				speakerHint: string | null
			}
	  >
	| EventEnvelope<
			'diar.speaker_switch',
			{
				track: AudioTrack
				diarEpoch: number
				switchSample: number
				prevVoice: string
				nextVoice: string
			}
	  >
	| EventEnvelope<
			'stage.caption_updated',
			{
				track: AudioTrack
				caption: LiveStageCaptionSnapshot | null
			}
	  >
	| EventEnvelope<
			'live_translate.event',
			{
				state: MeetingLiveTranslateState
				flushed?: boolean
				audioChunk?: {
					pcm16: Int16Array
					sampleRate: number
					route: 'helper' | 'browser'
				}
			}
	  >

export type PipelineEvent =
	| EventEnvelope<'session.phase_changed', SessionPhaseChangedPayload>
	| EventEnvelope<'session.mode_changed', SessionModeChangedPayload>
	| EventEnvelope<'translation.toggled', TranslationToggledPayload>
	| EventEnvelope<'session.stop_requested', SessionStopRequestedPayload>
	| EventEnvelope<'hotwords.updated', HotwordsUpdatedPayload>
	| EventEnvelope<
			'window.settled',
			{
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
			}
	  >
	| EventEnvelope<
			'gap.recorded',
			{
				track: AudioTrack
				region: number
				loSample: number
				hiSample: number
				destinationPolicy: AudioDestinationPolicy
			}
	  >
	| EventEnvelope<
			'turn.fenced',
			{
				turnIds: readonly string[]
				reason: 'user_edit' | 'speaker_override' | 'annotation' | 'copilot'
			}
	  >
	| EventEnvelope<
			'calibration.state_changed',
			{
				track: AudioTrack
				turnIds: readonly string[]
				state: 'calibrating' | 'draft'
			}
	  >
	| EventEnvelope<
			'turns.calibrated',
			{
				track: AudioTrack
				updatedTurns: readonly TranscriptTurn[]
				removedTurnIds: readonly string[]
				skippedTurnIds: readonly string[]
				allTurns: readonly TranscriptTurn[]
				destinationPolicy: AudioDestinationPolicy
			}
	  >
	| EventEnvelope<
			'turns.calibration_skipped',
			{
				track: AudioTrack
				turnIds: readonly string[]
				reason: 'fenced' | 'no_batch_provider' | 'exhausted' | 'muted'
			}
	  >
	| EventEnvelope<
			'turns.backfilled',
			{
				track: AudioTrack
				region: number
				loSample: number
				hiSample: number
				committedTurns: readonly TranscriptTurn[]
				allTurns: readonly TranscriptTurn[]
				destinationPolicy: AudioDestinationPolicy
			}
	  >
	| EventEnvelope<
			'recovery.converged',
			{
				hasRemainingGaps: boolean
				reason?: 'all_clear' | 'provider_unavailable' | 'exhausted'
			}
	  >
	| EventEnvelope<'turn.translated', { turn: TranscriptTurn }>
	| EventEnvelope<'turn.translation_failed', { turnId: string; error: string }>
	| EventEnvelope<
			'turn.tone_analyzed',
			{
				turn: TranscriptTurn
				tensionAlert?: boolean
			}
	  >
	| EventEnvelope<'annotation.submitted', { annotation: UserAnnotation }>
	| EventEnvelope<
			'annotation.resolved',
			{
				annotation: UserAnnotation
				status: 'resolved' | 'failed'
			}
	  >
	| EventEnvelope<
			'workspace.updated',
			{
				workspace: WorkspaceDocument
				notes?: PostMeetingNotes
				metaPatch?: { title?: string; tagIds?: readonly string[] }
				farewellSuggestion?: { reason: string }
			}
	  >
	| EventEnvelope<
			'notes.ready',
			{
				notes: PostMeetingNotes
				notesReady: boolean
				pendingRecovery: boolean
			}
	  >
	| EventEnvelope<
			'api_call.lifecycle',
			{
				callId: string
				lane: 'llm' | 'decision' | 'batch' | 'translation'
				kind?: AiTelemetryKind
				phase: 'start' | 'end'
				status: 'running' | 'ok' | 'error' | 'fallback'
				model: string
				label?: string
				detail?: string
				latencyMs?: number
			}
	  >
	| EventEnvelope<
			'telemetry.fault',
			{
				module: LiveModuleId
				bus: 'realtime' | 'pipeline'
				critical: boolean
				error: string
			}
	  >

export type RealtimeEventType = RealtimeEvent['type']
export type PipelineEventType = PipelineEvent['type']
export type AnyLiveEventType = RealtimeEventType | PipelineEventType

export type ExtractRealtimeEvent<T extends RealtimeEventType> = Extract<RealtimeEvent, { type: T }>
export type ExtractPipelineEvent<T extends PipelineEventType> = Extract<PipelineEvent, { type: T }>

export interface EventMetaSpec {
	readonly bus: 'realtime' | 'pipeline' | 'both'
	readonly owner: LiveModuleId | 'shared_infra'
	readonly ephemeral?: boolean
	readonly persistenceOutcome?: boolean
	readonly crossBusWhitelist?: boolean
}

export const EVENT_DICTIONARY: Readonly<Record<AnyLiveEventType, EventMetaSpec>> = {
	'session.phase_changed': { bus: 'both', owner: 'SessionLifecycleFSM' },
	'session.mode_changed': { bus: 'both', owner: 'SessionLifecycleFSM' },
	'translation.toggled': { bus: 'pipeline', owner: 'SessionLifecycleFSM' },
	'session.stop_requested': { bus: 'pipeline', owner: 'AutoEndGuardFSM' },
	'watermark.advanced': {
		bus: 'realtime',
		owner: 'TimelineStore',
		crossBusWhitelist: true,
	},
	'hotwords.updated': {
		bus: 'both',
		owner: 'TimelineStore',
		crossBusWhitelist: true,
	},
	'audio.pcm_written': { bus: 'realtime', owner: 'AudioIngestFSM' },
	'audio.level': { bus: 'realtime', owner: 'AudioIngestFSM', ephemeral: true },
	'stt.hypothesis': { bus: 'realtime', owner: 'StreamSttFSM', ephemeral: true },
	'stt.delta': { bus: 'realtime', owner: 'StreamSttFSM' },
	'stt.outage': { bus: 'realtime', owner: 'StreamSttFSM' },
	'diar.batch': { bus: 'realtime', owner: 'DiarizerFSM' },
	'diar.speaker_switch': { bus: 'realtime', owner: 'DiarizerFSM' },
	'stage.caption_updated': {
		bus: 'realtime',
		owner: 'LiveStageProjection',
		ephemeral: true,
	},
	'live_translate.event': { bus: 'realtime', owner: 'LiveTranslateFSM' },
	'window.settled': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'gap.recorded': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'turn.fenced': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'calibration.state_changed': { bus: 'pipeline', owner: 'CalibrationWorkerFSM' },
	'turns.calibrated': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'turns.calibration_skipped': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'turns.backfilled': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'recovery.converged': { bus: 'pipeline', owner: 'StopGapRecoveryFSM' },
	'turn.translated': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'turn.translation_failed': { bus: 'pipeline', owner: 'TranslationWorkerFSM' },
	'turn.tone_analyzed': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'annotation.submitted': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'annotation.resolved': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'workspace.updated': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'notes.ready': {
		bus: 'pipeline',
		owner: 'TimelineStore',
		persistenceOutcome: true,
	},
	'api_call.lifecycle': { bus: 'pipeline', owner: 'shared_infra' },
	'telemetry.fault': { bus: 'pipeline', owner: 'shared_infra' },
}

export interface ModuleTopologySpec {
	readonly plane: 'control' | 'realtime' | 'store' | 'pipeline' | 'gateway'
	readonly realtimeCritical?: boolean
	readonly publishes: readonly AnyLiveEventType[]
	readonly consumesRealtime: readonly RealtimeEventType[]
	readonly consumesPipeline: readonly PipelineEventType[]
}

export const MODULE_TOPOLOGY_MANIFEST: Readonly<Record<LiveModuleId, ModuleTopologySpec>> = {
	SessionLifecycleFSM: {
		plane: 'control',
		publishes: ['session.phase_changed', 'session.mode_changed', 'translation.toggled'],
		consumesRealtime: [],
		consumesPipeline: [
			'session.stop_requested',
			'recovery.converged',
			'notes.ready',
			'telemetry.fault',
		],
	},
	AutoEndGuardFSM: {
		plane: 'control',
		publishes: ['session.stop_requested'],
		consumesRealtime: ['session.phase_changed', 'audio.pcm_written'],
		consumesPipeline: ['window.settled', 'turns.calibrated', 'workspace.updated'],
	},
	AudioIngestFSM: {
		plane: 'realtime',
		realtimeCritical: true,
		publishes: ['audio.pcm_written', 'audio.level'],
		consumesRealtime: ['session.phase_changed', 'session.mode_changed'],
		consumesPipeline: [],
	},
	StreamSttFSM: {
		plane: 'realtime',
		realtimeCritical: true,
		publishes: ['stt.hypothesis', 'stt.delta', 'stt.outage'],
		consumesRealtime: [
			'session.phase_changed',
			'session.mode_changed',
			'hotwords.updated',
			'audio.pcm_written',
		],
		consumesPipeline: [],
	},
	DiarizerFSM: {
		plane: 'realtime',
		realtimeCritical: true,
		publishes: ['diar.batch', 'diar.speaker_switch'],
		consumesRealtime: ['session.phase_changed', 'session.mode_changed', 'audio.pcm_written'],
		consumesPipeline: [],
	},
	TrackAdmissionFSM: {
		plane: 'realtime',
		realtimeCritical: true,
		publishes: [],
		consumesRealtime: [
			'session.phase_changed',
			'session.mode_changed',
			'watermark.advanced',
			'audio.pcm_written',
			'stt.delta',
			'stt.outage',
			'diar.batch',
			'diar.speaker_switch',
		],
		consumesPipeline: [],
	},
	LiveTranslateFSM: {
		plane: 'realtime',
		realtimeCritical: false,
		publishes: ['live_translate.event'],
		consumesRealtime: [
			'session.phase_changed',
			'session.mode_changed',
			'hotwords.updated',
			'audio.pcm_written',
		],
		consumesPipeline: [],
	},
	LiveStageProjection: {
		plane: 'realtime',
		realtimeCritical: false,
		publishes: ['stage.caption_updated'],
		consumesRealtime: [
			'session.phase_changed',
			'watermark.advanced',
			'stt.hypothesis',
			'stt.delta',
			'diar.batch',
		],
		consumesPipeline: [],
	},
	TimelineStore: {
		plane: 'store',
		publishes: [
			'watermark.advanced',
			'hotwords.updated',
			'window.settled',
			'gap.recorded',
			'turn.fenced',
			'turns.calibrated',
			'turns.calibration_skipped',
			'turns.backfilled',
			'turn.translated',
			'turn.tone_analyzed',
			'annotation.submitted',
			'annotation.resolved',
			'workspace.updated',
			'notes.ready',
		],
		consumesRealtime: [],
		consumesPipeline: [],
	},
	PipelineSupervisor: {
		plane: 'pipeline',
		publishes: [],
		consumesRealtime: [],
		consumesPipeline: ['session.phase_changed'],
	},
	TurnLifecycleTracker: {
		plane: 'pipeline',
		publishes: [],
		consumesRealtime: [],
		consumesPipeline: [
			'session.phase_changed',
			'translation.toggled',
			'window.settled',
			'turn.fenced',
			'calibration.state_changed',
			'turns.calibrated',
			'turns.calibration_skipped',
			'turns.backfilled',
			'turn.translated',
			'turn.translation_failed',
			'annotation.submitted',
		],
	},
	CalibrationWorkerFSM: {
		plane: 'pipeline',
		publishes: ['calibration.state_changed'],
		consumesRealtime: [],
		consumesPipeline: [
			'session.phase_changed',
			'hotwords.updated',
			'window.settled',
			'gap.recorded',
			'turn.fenced',
			'turns.backfilled',
		],
	},
	StopGapRecoveryFSM: {
		plane: 'pipeline',
		publishes: ['recovery.converged'],
		consumesRealtime: [],
		consumesPipeline: ['session.phase_changed', 'window.settled', 'gap.recorded'],
	},
	TranslationWorkerFSM: {
		plane: 'pipeline',
		publishes: ['turn.translation_failed'],
		consumesRealtime: [],
		consumesPipeline: [
			'session.phase_changed',
			'translation.toggled',
			'window.settled',
			'turn.fenced',
			'turns.calibrated',
			'turns.calibration_skipped',
			'turns.backfilled',
		],
	},
	ParalinguisticsWorkerFSM: {
		plane: 'pipeline',
		publishes: [],
		consumesRealtime: [],
		consumesPipeline: [
			'session.phase_changed',
			'window.settled',
			'turns.calibrated',
			'turns.backfilled',
		],
	},
	WorkspaceAgentFSM: {
		plane: 'pipeline',
		publishes: [],
		consumesRealtime: [],
		consumesPipeline: [
			'session.phase_changed',
			'turns.calibrated',
			'turns.backfilled',
			'recovery.converged',
			'turn.tone_analyzed',
			'annotation.submitted',
			'annotation.resolved',
		],
	},
	TelemetryAndWsGateway: {
		plane: 'gateway',
		realtimeCritical: false,
		publishes: [],
		consumesRealtime: [
			'session.phase_changed',
			'session.mode_changed',
			'audio.level',
			'stt.outage',
			'stage.caption_updated',
			'live_translate.event',
		],
		consumesPipeline: [
			'translation.toggled',
			'session.stop_requested',
			'window.settled',
			'gap.recorded',
			'turn.fenced',
			'calibration.state_changed',
			'turns.calibrated',
			'turns.calibration_skipped',
			'turns.backfilled',
			'recovery.converged',
			'turn.translated',
			'turn.translation_failed',
			'turn.tone_analyzed',
			'annotation.submitted',
			'annotation.resolved',
			'workspace.updated',
			'notes.ready',
			'api_call.lifecycle',
			'telemetry.fault',
		],
	},
}

export class TopologyViolationError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'TopologyViolationError'
	}
}

export function assertAuthorizedPublisher(
	eventType: AnyLiveEventType,
	publisher: LivePublisherId,
	targetBus: 'realtime' | 'pipeline',
): EventMetaSpec {
	const spec = EVENT_DICTIONARY[eventType]
	if (!spec) {
		throw new TopologyViolationError(`Unknown live event type '${String(eventType)}'`)
	}
	if (spec.bus !== 'both' && spec.bus !== targetBus) {
		throw new TopologyViolationError(
			`Event '${eventType}' belongs to '${spec.bus}' bus, cannot publish on '${targetBus}'`,
		)
	}
	if (spec.owner === 'shared_infra') {
		if (eventType === 'api_call.lifecycle' && publisher !== 'ApiCallDecorator') {
			throw new TopologyViolationError(
				`Event '${eventType}' must be published via ApiCallDecorator, got '${publisher}'`,
			)
		}
		if (eventType === 'telemetry.fault' && publisher !== 'BusFaultIsolation') {
			throw new TopologyViolationError(
				`Event '${eventType}' must be published via BusFaultIsolation, got '${publisher}'`,
			)
		}
		return spec
	}
	if (spec.owner !== publisher) {
		throw new TopologyViolationError(
			`Unauthorized publish of '${eventType}' by '${publisher}' (sole owner is '${spec.owner}')`,
		)
	}
	return spec
}
