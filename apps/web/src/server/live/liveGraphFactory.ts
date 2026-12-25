import type {
	AudioDestinationPolicy,
	AudioTrack,
	LiveTranslateLanguageCode,
	LiveTranslateProfile,
	LiveTranslateSettings,
	LiveTranslateVoiceName,
	LiveWsEvent,
	MeetingSummary,
	ReasoningEffort,
	TurnParalinguistics,
	UiLocale,
	WorkspaceDocument,
} from '../../shared/types.ts'
import type { DiarizationEvent, DiarizationStreamClient } from '../audioIntel.ts'
import type { Decision2Client } from '../compute/decision2Client.ts'
import type { LiteralCleanupClient } from '../compute/literalCleanup.ts'
import type { LiveTranslateStreamCallbacks, LiveTranslateStreamSession } from '../liveTranslate.ts'
import { MeetingAuxServices } from '../meetingAuxServices.ts'
import {
	isLoopbackLocalBatchProvider,
	isLoopbackUrl,
	type LiveBatchProvider,
	type LlmProvider,
	type SttProvider,
} from '../providers.ts'
import type { WorkspaceVault } from '../vault.ts'
import type { TaxonomyChangeSignal } from '../vaultAi.ts'
import { VaultAiService } from '../vaultAiService.ts'
import { DEFAULT_ROSO_FIRST_DELAY_MS, DEFAULT_ROSO_PERIODIC_MS } from '../workspaceTools.ts'
import { type ClockPort, SystemClock } from './bus/clock.ts'
import { PipelineBus } from './bus/pipelineBus.ts'
import { RealtimeBus } from './bus/realtimeBus.ts'
import { AutoEndGuardController } from './control/autoEndGuardFsm.ts'
import { LiveSessionController } from './control/liveSessionController.ts'
import { SessionLifecycleController } from './control/sessionLifecycleFsm.ts'
import { TelemetryAndWsGateway } from './gateway/telemetryWsGateway.ts'
import { CalibrationWorkerController } from './pipeline/calibrationWorkerFsm.ts'
import { ParalinguisticsWorkerController } from './pipeline/paralinguisticsWorkerFsm.ts'
import { PipelineSupervisor } from './pipeline/pipelineSupervisor.ts'
import { StopGapRecoveryController } from './pipeline/stopGapRecoveryFsm.ts'
import { TimelineStore } from './pipeline/timelineStore.ts'
import { TranslationWorkerController } from './pipeline/translationWorkerFsm.ts'
import { TurnLifecycleTracker } from './pipeline/turnLifecycleTracker.ts'
import { WorkspaceAgentController } from './pipeline/workspaceAgentFsm.ts'
import { AudioIngestController } from './realtime/audioIngestFsm.ts'
import { DiarizerController } from './realtime/diarizerFsm.ts'
import { LiveStageProjectionController } from './realtime/liveStageProjection.ts'
import { LiveTranslateController } from './realtime/liveTranslateFsm.ts'
import { StreamSttController } from './realtime/streamSttFsm.ts'
import { TrackAdmissionController } from './realtime/trackAdmissionFsm.ts'

const DEFAULT_IDLE_WARNING_MS = 10 * 60_000
const DEFAULT_IDLE_AUTO_END_MS = 12 * 60_000
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 15_000
const DEFAULT_AI_END_SILENCE_MS = 35_000
const DEFAULT_AI_AUTO_END_COUNTDOWN_MS = 20_000
const DEFAULT_AI_AUTO_END_COOLDOWN_MS = 2 * 60_000
const AI_END_CANCEL_SPEECH_FRAMES = 4
const DEFAULT_STT_RECONNECT_BASE_MS = 500
const MAX_STT_RECONNECT_ATTEMPTS = 8

export interface OrchestratorOptions {
	vault: WorkspaceVault
	getSttProvider: () => SttProvider
	getBatchSttProvider?: () => Pick<
		SttProvider,
		'id' | 'modelName' | 'transcribeFile' | 'transcribeBuffer'
	> | null
	getLiveBatchSttProvider?: () => LiveBatchProvider | null
	getDecision2Client?: () => Decision2Client | null
	getLiteralCleanupClient?: () => LiteralCleanupClient | null
	getAudioDestinationPolicy?: () => AudioDestinationPolicy
	batchDeadlineMs?: number
	batchDiarWaitMaxMs?: number
	batchBarrierMaxWaitMs?: number
	getLlmProvider: () => LlmProvider
	getTranslationLlmProvider?: () => LlmProvider
	getDiarizationClient?: (input: {
		meetingId: string
		track: AudioTrack
		prefix: string
		onEvent: (event: DiarizationEvent) => void
		onClose?: (info: { code: number; intentional: boolean }) => void
	}) => Promise<DiarizationStreamClient | null>
	isParalinguisticsEnabled?: (input: {
		meetingId: string
		destinationPolicy: AudioDestinationPolicy
	}) => boolean
	analyzeTurnParalinguistics?: (input: {
		meetingId?: string
		destinationPolicy?: AudioDestinationPolicy
		wavPath: string
		startMs: number
		endMs: number
		track: AudioTrack
		speaker: string
		text?: string
		signal?: AbortSignal
		onUsage?: (info: { provider: string; inputTokens?: number; inputBytes?: number }) => void
	}) => Promise<TurnParalinguistics | null>
	transcribeRepairClip?: (input: {
		wavBuffer: Buffer
		clipLo: number
		clipHi: number
		hotwords?: string[]
		signal?: AbortSignal
	}) => Promise<{ text: string; model?: string } | null>
	getReasoningEffort?: () => ReasoningEffort
	getTranslationReasoningEffort?: () => ReasoningEffort
	getUiLocale?: () => UiLocale
	getLiveTranslateDefaults?: () => LiveTranslateSettings
	createLiveTranslateSession?: (input: {
		meetingId: string
		profile: LiveTranslateProfile
		targetLanguage: LiveTranslateLanguageCode
		voiceName: LiveTranslateVoiceName
		glossary: readonly string[]
		callbacks: LiveTranslateStreamCallbacks
	}) => LiveTranslateStreamSession
	isHelperPlaybackAvailable?: () => boolean
	onLiveTranslateAudio?: (meetingId: string, pcm16: Int16Array, sampleRate: number) => void
	translationConcurrency?: number
	onEvent?: (event: LiveWsEvent) => void
	helperWsUrl?: string
	periodicIntervalMs?: number
	firstTickDelayMs?: number
	mockAutoPulseMs?: number
	idleWarningMs?: number
	idleAutoEndMs?: number
	idleCheckIntervalMs?: number
	aiEndSilenceMs?: number
	aiAutoEndCountdownMs?: number
	aiAutoEndCooldownMs?: number
	sttReconnectBaseMs?: number
	maxSttReconnectAttempts?: number
	clock?: ClockPort
}

export interface LiveOrchestratorGraph {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
	readonly telemetryGateway: TelemetryAndWsGateway
	readonly sessionLifecycle: SessionLifecycleController
	readonly timelineStore: TimelineStore
	readonly turnTracker: TurnLifecycleTracker
	readonly autoEndGuard: AutoEndGuardController
	readonly audioIngest: AudioIngestController
	readonly streamStt: StreamSttController
	readonly diarizer: DiarizerController
	readonly liveStage: LiveStageProjectionController
	readonly trackAdmission: TrackAdmissionController
	readonly liveTranslate: LiveTranslateController
	readonly calibrationWorker: CalibrationWorkerController
	readonly stopGapRecovery: StopGapRecoveryController
	readonly translationWorker: TranslationWorkerController
	readonly paralinguisticsWorker: ParalinguisticsWorkerController
	readonly workspaceAgent: WorkspaceAgentController
	readonly pipelineSupervisor: PipelineSupervisor
	readonly sessionController: LiveSessionController
	readonly auxServices: MeetingAuxServices
	readonly vaultAiService: VaultAiService
	readonly resolveEffectiveDestinationPolicy: (meetingId: string) => AudioDestinationPolicy
	readonly emitTaxonomyChanges: (signal: TaxonomyChangeSignal) => void
}

export function createLiveOrchestratorGraph(
	options: OrchestratorOptions,
	hooks: {
		isClosed: () => boolean
		runWithWriteLock: <T>(meetingId: string, fn: () => Promise<T> | T) => Promise<T>
	},
): LiveOrchestratorGraph {
	const vault = options.vault
	const clock = options.clock ?? new SystemClock()
	const getStt = options.getSttProvider
	const getBatchStt = options.getBatchSttProvider
	const getLiveBatchStt = options.getLiveBatchSttProvider
	const getAudioDestinationPolicy = options.getAudioDestinationPolicy
	const getLlm = options.getLlmProvider
	const getEffort = options.getReasoningEffort ?? (() => 'medium')
	const getLocale = options.getUiLocale ?? (() => 'zh')

	const getTranslationLlm = options.getTranslationLlmProvider ?? options.getLlmProvider
	const getTranslationEffort = options.getTranslationReasoningEffort ?? (() => 'low')
	// Enforce architecture max concurrency <= 2 (docs/07 §6.3 #11).
	const translationConcurrency = Math.max(1, Math.min(2, options.translationConcurrency ?? 2))
	const periodicIntervalMs = Math.max(50, options.periodicIntervalMs ?? DEFAULT_ROSO_PERIODIC_MS)
	const firstTickDelayMs = Math.max(25, options.firstTickDelayMs ?? DEFAULT_ROSO_FIRST_DELAY_MS)
	const idleWarningMs = Math.max(0, options.idleWarningMs ?? DEFAULT_IDLE_WARNING_MS)
	const idleAutoEndMs = Math.max(
		idleWarningMs > 0 ? idleWarningMs + 20 : 0,
		options.idleAutoEndMs ?? DEFAULT_IDLE_AUTO_END_MS,
	)
	const idleCheckIntervalMs = Math.max(
		15,
		options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_INTERVAL_MS,
	)
	const aiEndSilenceMs = Math.max(0, options.aiEndSilenceMs ?? DEFAULT_AI_END_SILENCE_MS)
	const aiAutoEndCountdownMs = Math.max(
		50,
		options.aiAutoEndCountdownMs ?? DEFAULT_AI_AUTO_END_COUNTDOWN_MS,
	)
	const aiAutoEndCooldownMs = Math.max(
		0,
		options.aiAutoEndCooldownMs ?? DEFAULT_AI_AUTO_END_COOLDOWN_MS,
	)
	const sttReconnectBaseMs = Math.max(
		10,
		options.sttReconnectBaseMs ?? DEFAULT_STT_RECONNECT_BASE_MS,
	)
	const maxSttReconnectAttempts = Math.max(
		1,
		options.maxSttReconnectAttempts ?? MAX_STT_RECONNECT_ATTEMPTS,
	)

	const resolveEffectiveDestinationPolicy = (meetingId: string): AudioDestinationPolicy => {
		if (!vault.isCloudAudioAllowedForMeeting(meetingId)) return 'local_only'
		return getAudioDestinationPolicy?.() ?? 'cloud_allowed'
	}

	const resolveLiveBatchProvider = (
		destinationPolicy: AudioDestinationPolicy,
		stt: SttProvider,
	): LiveBatchProvider | null => {
		const explicit = getLiveBatchStt?.() ?? null
		const batch = getBatchStt?.() ?? null
		const candidate: LiveBatchProvider | null =
			explicit ??
			(batch?.transcribeBuffer
				? (batch as LiveBatchProvider)
				: stt.transcribeBuffer && stt.id !== 'mock-stt'
					? (stt as LiveBatchProvider)
					: null)
		if (!candidate) return null
		if (destinationPolicy === 'local_only') {
			if (isLoopbackLocalBatchProvider(candidate)) return candidate
			if (batch?.transcribeBuffer && isLoopbackLocalBatchProvider(batch as LiveBatchProvider)) {
				return batch as LiveBatchProvider
			}
			return null
		}
		return candidate
	}

	const late = {} as {
		sessionController: LiveSessionController
		auxServices: MeetingAuxServices
		workspaceAgent: WorkspaceAgentController
	}

	const buildHotwords = (
		detail?:
			| (Partial<
					Pick<MeetingSummary, 'id' | 'title' | 'agenda' | 'description' | 'attendees' | 'metadata'>
			  > & { workspace?: Pick<WorkspaceDocument, 'entities'> })
			| null,
	) => late.auxServices.buildMeetingHotwords(detail)

	const realtimeBus = new RealtimeBus({
		clock,
		onFault: (fault) => {
			pipelineBus.publish(
				{
					meetingId: fault.meetingId,
					sessionEpoch: fault.sessionEpoch,
					type: 'telemetry.fault',
					payload: {
						module: fault.module,
						bus: 'realtime',
						critical: fault.critical,
						error: fault.error,
					},
				},
				'BusFaultIsolation',
			)
		},
	})
	const pipelineBus = new PipelineBus({
		clock,
		isEpochActive: (mId, epoch) => sessionLifecycle.isEpochActive(mId, epoch),
	})
	const telemetryGateway = new TelemetryAndWsGateway({
		clock,
		realtimeBus,
		pipelineBus,
		vault,
		isDiscarded: (mId) => late.sessionController?.discarded.has(mId) ?? false,
		isRecordingActive: (mId) => late.sessionController?.isRecordingActive(mId) ?? false,
		onEmitWs: options.onEvent,
	})
	const runWithApiCallLifecycle = <T>(
		meta: {
			meetingId: string
			sessionEpoch: number
			lane: 'llm' | 'decision' | 'batch' | 'translation'
			model: string
			label: string
			detail?: string
		},
		fn: () => Promise<T>,
	): Promise<T> => telemetryGateway.runWithApiCallLifecycle(meta, fn)

	const emitTaxonomyChanges = (signal: TaxonomyChangeSignal): void => {
		if (signal.tagsChanged) {
			telemetryGateway.emitWs({ type: 'tags_updated', tags: vault.listTags() })
		}
		if (signal.seriesChanged) {
			telemetryGateway.emitWs({ type: 'series_updated', series: vault.listSeries() })
		}
		for (const mid of signal.updatedMeetingIds ?? []) {
			const summary = vault.getMeetingSummary(mid)
			if (summary) telemetryGateway.emitWs({ type: 'meeting_status', meeting: summary })
		}
	}

	const sessionLifecycle = new SessionLifecycleController({
		realtimeBus,
		pipelineBus,
		now: () => clock.now(),
		onAutoStopRequested: ({ meetingId }) => {
			void late.sessionController.endMeeting(meetingId, { asyncFinalize: true }).catch(() => {})
		},
	})
	const timelineStore = new TimelineStore({
		vault,
		clock,
		realtimeBus,
		pipelineBus,
		barrierMaxWaitMs: options.batchBarrierMaxWaitMs,
		getSessionEpoch: (mId) =>
			late.sessionController.sessions.get(mId)?.sessionEpoch ??
			sessionLifecycle.getState(mId)?.sessionEpoch ??
			0,
		isRecordingActive: (mId) => late.sessionController.isRecordingActive(mId),
	})
	const turnTracker = new TurnLifecycleTracker({
		pipelineBus,
		getTranslationSettings: (mId) => vault.getMeetingSummary(mId)?.translation ?? null,
	})
	const autoEndGuard = new AutoEndGuardController({
		clock,
		realtimeBus,
		pipelineBus,
		config: {
			idleWarningMs,
			idleAutoEndMs,
			idleCheckIntervalMs,
			aiEndSilenceMs,
			aiAutoEndCountdownMs,
			aiAutoEndCooldownMs,
			cancelSpeechFrames: AI_END_CANCEL_SPEECH_FRAMES,
		},
		getMaxTurnSeq: (mId) =>
			Math.max(late.sessionController.sessions.get(mId)?.turnSeq ?? 0, vault.getMaxTurnSeq(mId)),
		getRecentTurns: (mId) => vault.getLiveTurnContext(mId)?.recentTurns ?? [],
		hasRunFirstWorkspaceTick: (mId) => Boolean(late.workspaceAgent.getState(mId)?.hasRunFirstTick),
		onRequestWorkspaceFarewellTick: (mId) => late.workspaceAgent.scheduleWorkspaceTick(mId),
		onEmitWs: (ev) => telemetryGateway.emitWs(ev),
		onEmitTelemetry: (entry) => {
			telemetryGateway.emitTelemetry(entry)
		},
	})
	const audioIngest = new AudioIngestController({
		clock,
		realtimeBus,
		helperWsUrl: options.helperWsUrl,
		mockAutoPulseMs: options.mockAutoPulseMs ?? 0,
		reconnectBaseMs: sttReconnectBaseMs,
		getSttId: () => getStt().id,
		isHelperPlaybackAvailable: options.isHelperPlaybackAvailable,
		isCaptureTokenActive: (mId, gen) => {
			const token = late.sessionController.activeCaptures.get(mId)
			return Boolean(token && token.generation === gen && token.phase === 'recording')
		},
		hasLocalOnlyPolicy: (mId) => vault.hasMeetingLocalOnlyPolicy(mId),
		resolveAudioPath: (mId, track) => {
			const sum = vault.getMeetingSummary(mId)
			return sum ? vault.audioPath(sum.dirName, track) : null
		},
		onHelperPlaybackReadyChanged: (mId, ready) => {
			liveTranslate.notifyHelperReadyChanged(mId, ready)
		},
		onWriterOpened: (mId, track, samplesWritten) => {
			trackAdmission.syncCursor(mId, track, samplesWritten)
			diarizer.syncWrittenCursor(mId, track, samplesWritten)
		},
		onWavWriteFault: (fault) => {
			pipelineBus.publish(
				{
					meetingId: fault.meetingId,
					sessionEpoch: fault.sessionEpoch,
					type: 'telemetry.fault',
					payload: {
						module: 'AudioIngestFSM',
						bus: 'realtime',
						critical: true,
						error: `${fault.track}: ${fault.error}`,
					},
				},
				'BusFaultIsolation',
			)
		},
		onEmitWs: (ev) => telemetryGateway.emitWs(ev),
		onEmitTelemetry: (entry) => {
			telemetryGateway.emitTelemetry(entry)
		},
	})
	const streamStt = new StreamSttController({
		clock,
		realtimeBus,
		reconnectBaseMs: sttReconnectBaseMs,
		maxReconnectAttempts: maxSttReconnectAttempts,
		getSttProvider: () => getStt(),
		getMeetingLanguage: () => undefined,
		onTranscriptActivity: (mId) => {
			const sess = late.sessionController.sessions.get(mId)
			if (sess) {
				autoEndGuard.markTranscriptActivity(sess.meetingId, { turnSeq: sess.turnSeq })
			}
		},
		onEmitTelemetry: (entry) => {
			telemetryGateway.emitTelemetry(entry)
		},
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	const diarizer = new DiarizerController({
		realtimeBus,
		getDiarizationClient: options.getDiarizationClient,
		isEndpointAllowed: (mId, endpointUrl, phase) => {
			const policy = resolveEffectiveDestinationPolicy(mId)
			if (policy === 'cloud_allowed') return true
			// In local_only mode, allow pre_connect factory check (which verifies kiwyBaseUrl),
			// then fail-closed on connected/PCM send unless client.endpointUrl is strictly loopback.
			if (phase === 'pre_connect') return true
			return isLoopbackUrl(endpointUrl)
		},
		onDiarEnabledChanged: (mId, track, enabled) => {
			trackAdmission.setDiarizationEnabled(mId, track, enabled)
		},
		onDiarObserverEpochAdvanced: (mId, track) => {
			const sess = late.sessionController.sessions.get(mId)
			if (sess) sess.lastRawSpeakerByTrack[track] = ''
		},
		onAfterDiarBatch: ({ meetingId: mId, track, speakerHint }) => {
			const sess = late.sessionController.sessions.get(mId)
			if (sess && speakerHint) sess.lastRawSpeakerByTrack[track] = speakerHint
		},
		onEmitTelemetry: (entry) => {
			telemetryGateway.emitTelemetry(entry)
		},
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	const liveStage = new LiveStageProjectionController({
		clock,
		realtimeBus,
		onStageCaptionUpdated: ({ meetingId: mId, track, caption, hadCaptionBefore, fallback }) => {
			const sess = late.sessionController.sessions.get(mId)
			if (!sess || late.sessionController.discarded.has(mId)) return
			if (caption) {
				late.sessionController.emitLiveStageCaption(sess, track, caption, fallback)
			} else if (hadCaptionBefore) {
				if (track === 'remote') sess.lastRemoteInterim = null
				const detail = vault.getMeeting(mId)
				if (detail) {
					telemetryGateway.emitWs({
						type: 'transcript_updated',
						meetingId: mId,
						turns: detail.turns,
						tails: [{ track, turn: null }],
					})
				}
			}
		},
	})
	const trackAdmission = new TrackAdmissionController({
		realtimeBus,
		timelineStore,
		hasBatchCalibrator: (_mId, policy) =>
			policy === 'cloud_allowed' && resolveLiveBatchProvider(policy, getStt()) !== null,
		getExternalDiarTracker: (mId, track) => diarizer.getTracker(mId, track),
		onTrackSealed: (mId, track, captureGeneration) => {
			sessionLifecycle.dispatch(mId, {
				type: 'cmd.track_sealed',
				track,
				captureGeneration,
			})
		},
	})
	const liveTranslate = new LiveTranslateController({
		clock,
		realtimeBus,
		reconnectBaseMs: sttReconnectBaseMs,
		createSession: options.createLiveTranslateSession
			? (input) => options.createLiveTranslateSession!(input)
			: undefined,
		isCloudAudioAllowed: (mId) => vault.isCloudAudioAllowedForMeeting(mId),
		sendHelperBinary: (mId, payload) => audioIngest.sendHelperBinary(mId, payload),
		onBrowserAudio: options.onLiveTranslateAudio,
		onEmitWs: (ev) => telemetryGateway.emitWs(ev),
		onEmitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	const calibrationWorker = new CalibrationWorkerController({
		clock,
		pipelineBus,
		timelineStore,
		batchDeadlineMs: options.batchDeadlineMs,
		getMode: (mId) =>
			late.sessionController.sessions.get(mId)?.mode ??
			vault.getMeetingSummary(mId)?.mode ??
			'dual',
		getDestinationPolicy: (mId) =>
			late.sessionController.sessions.get(mId)?.destinationPolicy ??
			resolveEffectiveDestinationPolicy(mId),
		getBatchProvider: (_mId, policy) => resolveLiveBatchProvider(policy, getStt()),
		getDecision2Client: () => options.getDecision2Client?.() ?? null,
		getLiteralCleanupClient: () => options.getLiteralCleanupClient?.() ?? null,
		getWavWriter: (mId, track) => audioIngest.getWriter(mId, track),
		getTrackAcousticContext: (mId, track) => {
			const engine = trackAdmission.getEngine(mId, track)
			const tracker = diarizer.getTracker(mId, track)
			const writer = audioIngest.getWriter(mId, track)
			const journalSettled = vault.getCaptureJournalState(mId).settledThrough[track]
			return {
				writtenThrough: Math.max(writer?.samplesWritten ?? 0, engine?.writtenThrough ?? 0),
				settledThrough: Math.max(journalSettled, engine?.settledThrough ?? 0),
				diarEnabled: Boolean(tracker?.diarEnabled),
				inspectAuthorizedSegment: (lo, hi, leftCtx) =>
					engine
						? engine.inspectAuthorizedSegment(lo, hi, leftCtx)
						: { kind: 'authorized', sendLo: Math.max(0, lo - leftCtx), segHi: hi },
				isVerifiedSilence: (lo, hi) => (engine ? engine.isVerifiedSilence(lo, hi) : false),
				snapshotDiarForWindow: (span) => (tracker ? tracker.snapshotForWindow(span) : null),
			}
		},
		getHotwordsBase: (mId) => {
			const latest = vault.getMeeting(mId)
			return {
				rawTerms: buildHotwords(latest),
				attendeeNames: (latest?.attendees ?? []).map((a) => a.name).filter(Boolean),
			}
		},
		resolveSpeaker: (mId, { track, voice, speakerOverride }) => {
			const sess = late.sessionController.sessions.get(mId)
			if (sess) {
				return late.sessionController.resolveSessionTrackSpeaker(
					sess,
					track,
					voice,
					speakerOverride,
				)
			}
			const entities = vault.getLiveTurnContext(mId)?.entities ?? []
			const raw = speakerOverride?.trim() || voice?.trim() || (track === 'mic' ? '我' : '远端')
			return late.sessionController.resolveEffectiveSpeaker(undefined, track, raw, entities)
		},
		onCalibrated: (info) => late.sessionController.handleCalibratedBatchTurns(info),
		runWithApiCallLifecycle,
		onEmitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	const stopGapRecovery = new StopGapRecoveryController({
		clock,
		pipelineBus,
		timelineStore,
		batchDeadlineMs: options.batchDeadlineMs,
		resolveEffectiveDestinationPolicy,
		resolveBatchProvider: (_mId, policy) => resolveLiveBatchProvider(policy, getStt()),
		getDecision2Client: () => options.getDecision2Client?.() ?? null,
		getLiteralCleanupClient: () => options.getLiteralCleanupClient?.() ?? null,
		getLiveWavWriter: (mId, track) => audioIngest.getWriter(mId, track),
		buildMeetingHotwords: (mId) => buildHotwords(vault.getMeeting(mId)),
		resolveEffectiveSpeaker: (mId, track, rawSpeaker, entities) =>
			late.sessionController.resolveEffectiveSpeaker(
				late.sessionController.sessions.get(mId),
				track,
				rawSpeaker,
				entities,
			),
		awaitLiveCalibrationCancelled: (mId) => calibrationWorker.cancelAndAwaitMeeting(mId),
		runWithApiCallLifecycle,
		onEmitWs: (ev) => telemetryGateway.emitWs(ev),
		onEmitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	const translationWorker = new TranslationWorkerController({
		clock,
		pipelineBus,
		timelineStore,
		turnTracker,
		hasPendingCalibration: (mId, turnId) =>
			calibrationWorker.hasPendingCalibrationTurn(mId, turnId) ||
			calibrationWorker.isCalibratingTurn(mId, turnId),
		concurrency: translationConcurrency,
		getTranslationLlm,
		getTranslationEffort,
		getHotwords: (mId) => buildHotwords(vault.getMeetingSummary(mId)),
		isRecordingActive: (mId) => late.sessionController.isRecordingActive(mId),
		runWithApiCallLifecycle,
		onEmitWs: (ev) => telemetryGateway.emitWs(ev),
		onEmitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	const paralinguisticsWorker = new ParalinguisticsWorkerController({
		clock,
		pipelineBus,
		timelineStore,
		analyzeTurnParalinguistics: options.analyzeTurnParalinguistics
			? (input) => options.analyzeTurnParalinguistics!(input)
			: undefined,
		isParalinguisticsEnabled: options.isParalinguisticsEnabled,
		resolveEffectiveDestinationPolicy,
		hasJournalGateForMeeting: (mId) =>
			late.sessionController.sessions.has(mId) || vault.getCaptureJournalState(mId).hasAnyRecord,
		isRecordingActive: (mId) => late.sessionController.isRecordingActive(mId),
		runWithApiCallLifecycle,
		onEmitWs: (ev) => telemetryGateway.emitWs(ev),
		onEmitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	const workspaceAgent = new WorkspaceAgentController({
		clock,
		pipelineBus,
		timelineStore,
		periodicIntervalMs,
		firstTickDelayMs,
		aiEndSilenceMs,
		aiAutoEndCountdownMs,
		getLlm,
		getEffort,
		getLocale,
		getPreMeetingBrief: (detail, maxChars) => late.auxServices.getPreMeetingBrief(detail, maxChars),
		buildMeetingHotwords: buildHotwords,
		runWithWriteLock: hooks.runWithWriteLock,
		isSessionLiveAndUnpaused: (mId) => late.sessionController.isRecording(mId),
		getActiveSessionTurnSeq: (mId) => late.sessionController.sessions.get(mId)?.turnSeq ?? 0,
		getLastRawSpeaker: (mId, track) =>
			late.sessionController.sessions.get(mId)?.lastRawSpeakerByTrack[track],
		applySessionSpeakerOverride: (mId, track, rawKey, display) => {
			const sess = late.sessionController.sessions.get(mId)
			if (!sess) return
			sess.speakerOverrides[track].set(rawKey, display)
			sess.speakerOverrides[track].set(rawKey.replace(/\s*\([^)]*\)\s*$/, '').trim(), display)
		},
		getAutoEndActivitySnapshot: (mId) => {
			const st = autoEndGuard.getState(mId)
			if (!st) return null
			return {
				lastAudioActivityAtMs: st.lastAudioActivityAtMs,
				lastTranscriptActivityAtMs: st.lastTranscriptActivityAtMs,
				cooldownUntilMs: st.cooldownUntilMs,
				dismissedTurnSeq: st.dismissedTurnSeq,
				turnSeq: st.turnSeq,
				hasOpenPrompt: st.prompt !== null,
			}
		},
		notifyAutoEndWorkspaceTickCompleted: (mId) => autoEndGuard.notifyWorkspaceTickCompleted(mId),
		notifyAutoEndFarewellSuggestion: (mId, reason, turnSeq) =>
			autoEndGuard.notifyWorkspaceFarewellSuggestion(mId, reason, turnSeq),
		onFinalizeNotesResult: (mId, res) => {
			if (res.synthesized && !res.pendingRecovery) {
				late.sessionController.finalizeFailed.delete(mId)
			} else if (!res.pendingRecovery) {
				late.sessionController.finalizeFailed.add(mId)
			}
		},
		runWithApiCallLifecycle,
		onEmitWs: (ev) => telemetryGateway.emitWs(ev),
		onEmitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		onRecordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	late.workspaceAgent = workspaceAgent
	const pipelineSupervisor = new PipelineSupervisor({
		pipelineBus,
		timelineStore,
		calibrationWorker,
		stopGapRecovery,
		translationWorker,
		workspaceAgent,
		getSessionEpoch: (mId) =>
			late.sessionController.sessions.get(mId)?.sessionEpoch ??
			sessionLifecycle.getState(mId)?.sessionEpoch ??
			0,
		isLiveRecordingOrPaused: (mId) => late.sessionController.sessions.has(mId),
		resolveEffectiveDestinationPolicy,
	})
	const sessionController = new LiveSessionController({
		vault,
		clock,
		pipelineBus,
		sessionLifecycle,
		timelineStore,
		turnTracker,
		autoEndGuard,
		audioIngest,
		streamStt,
		diarizer,
		liveStage,
		trackAdmission,
		liveTranslate,
		calibrationWorker,
		stopGapRecovery,
		translationWorker,
		paralinguisticsWorker,
		workspaceAgent,
		getStt,
		getLiveTranslateDefaults: options.getLiveTranslateDefaults,
		resolveEffectiveDestinationPolicy,
		resolveLiveBatchProvider,
		buildMeetingHotwords: buildHotwords,
		triggerExtractMeetingHotwords: (mId) => {
			void late.auxServices.extractMeetingHotwords(mId).catch(() => {})
		},
		recoverEmptyRemoteTranscriptIfAvailable: (mId, gen) =>
			late.auxServices.recoverEmptyRemoteTranscriptIfAvailable(mId, gen),
		isRegenerating: (mId) => late.auxServices.isRegenerating(mId),
		emitWs: (ev) => telemetryGateway.emitWs(ev),
		emitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
	})
	late.sessionController = sessionController
	const auxServices = new MeetingAuxServices({
		vault,
		clock,
		timelineStore,
		workspaceAgent,
		getStt,
		getBatchStt,
		getLlm,
		transcribeRepairClip: options.transcribeRepairClip,
		isClosed: hooks.isClosed,
		isDiscarded: (mId) => sessionController.discarded.has(mId),
		isRecordingActive: (mId) => sessionController.isRecordingActive(mId),
		hasSession: (mId) => sessionController.sessions.has(mId),
		getSpeakerSession: (mId) => sessionController.sessions.get(mId),
		isFinalizing: (mId) => sessionController.finalizing.has(mId),
		getActiveCaptureGeneration: (mId) => sessionController.activeCaptures.get(mId)?.generation,
		resolveEffectiveSpeaker: (mId, track, raw, entities) =>
			sessionController.resolveEffectiveSpeaker(
				sessionController.sessions.get(mId),
				track,
				raw,
				entities,
			),
		markFinalizeFailed: (mId, failed) => {
			if (failed) sessionController.finalizeFailed.add(mId)
			else sessionController.finalizeFailed.delete(mId)
		},
		runWithWriteLock: hooks.runWithWriteLock,
		emitWs: (ev) => telemetryGateway.emitWs(ev),
		emitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		recordUsage: (u) => telemetryGateway.recordUsage(u),
	})
	late.auxServices = auxServices
	const vaultAiService = new VaultAiService({
		vault,
		getLlm,
		getLocale,
		emitWs: (ev) => telemetryGateway.emitWs(ev),
		emitTelemetry: (entry) => telemetryGateway.emitTelemetry(entry),
		recordUsage: (u) => telemetryGateway.recordUsage(u),
		emitTaxonomyChanges,
	})

	return {
		clock,
		realtimeBus,
		pipelineBus,
		telemetryGateway,
		sessionLifecycle,
		timelineStore,
		turnTracker,
		autoEndGuard,
		audioIngest,
		streamStt,
		diarizer,
		liveStage,
		trackAdmission,
		liveTranslate,
		calibrationWorker,
		stopGapRecovery,
		translationWorker,
		paralinguisticsWorker,
		workspaceAgent,
		pipelineSupervisor,
		sessionController,
		auxServices,
		vaultAiService,
		resolveEffectiveDestinationPolicy,
		emitTaxonomyChanges,
	}
}
