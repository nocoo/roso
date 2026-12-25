import { shouldTranslateText } from '../shared/translationPolicy.ts'
export { shouldTranslateText }
import type {
	ActionStatusPatch,
	AudioDestinationPolicy,
	AudioTrack,
	BatchActionStatusPatch,
	LiveWsEvent,
	MeetingDetail,
	MeetingLifecycleFlags,
	MeetingLiveTranslateState,
	MeetingStatus,
	MeetingSummary,
	PersonProfile,
	PostMeetingNotes,
	ReasoningEffort,
	RecordingMode,
	RosoProgressState,
	TranslationSettings,
	UiLocale,
	UpdateMeetingLiveTranslateInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	WorkspaceDocument,
} from '../shared/types.ts'
import { runAskCopilot } from './copilotService.ts'
import type { PipelineBus } from './live/bus/pipelineBus.ts'
import type { RealtimeBus } from './live/bus/realtimeBus.ts'
import { type AutoEndGuardController, hasFarewellSignal } from './live/control/autoEndGuardFsm.ts'
export { hasFarewellSignal }
import type { LiveSessionController } from './live/control/liveSessionController.ts'
import type { SessionLifecycleController } from './live/control/sessionLifecycleFsm.ts'
import type { TelemetryAndWsGateway } from './live/gateway/telemetryWsGateway.ts'
import { createLiveOrchestratorGraph, type OrchestratorOptions } from './live/liveGraphFactory.ts'
export type { OrchestratorOptions }
import type { CalibrationWorkerController } from './live/pipeline/calibrationWorkerFsm.ts'
import type { ParalinguisticsWorkerController } from './live/pipeline/paralinguisticsWorkerFsm.ts'
import type { PipelineSupervisor } from './live/pipeline/pipelineSupervisor.ts'
import type { StopGapRecoveryController } from './live/pipeline/stopGapRecoveryFsm.ts'
import type { TimelineStore } from './live/pipeline/timelineStore.ts'
import type { TranslationWorkerController } from './live/pipeline/translationWorkerFsm.ts'
import type { TurnLifecycleTracker } from './live/pipeline/turnLifecycleTracker.ts'
import type { WorkspaceAgentController } from './live/pipeline/workspaceAgentFsm.ts'
import type { AudioIngestController } from './live/realtime/audioIngestFsm.ts'
import type { DiarizerController } from './live/realtime/diarizerFsm.ts'
import type { LiveStageProjectionController } from './live/realtime/liveStageProjection.ts'
import type { LiveTranslateController } from './live/realtime/liveTranslateFsm.ts'
import type { StreamSttController } from './live/realtime/streamSttFsm.ts'
import type { TrackAdmissionController } from './live/realtime/trackAdmissionFsm.ts'
import type { MeetingAuxServices } from './meetingAuxServices.ts'
import type { LiveBatchProvider, LlmProvider } from './providers.ts'
export type { LiveBatchProvider }
import type { WorkspaceVault } from './vault.ts'
import type { TaxonomyChangeSignal } from './vaultAi.ts'
import type { VaultAiService } from './vaultAiService.ts'
import {
	applyPostMeetingNotesToolCall,
	applyWorkspaceToolCall,
	buildWorkspaceOutline,
	COPILOT_ASSET_TOOLS,
	COPILOT_TOOLS,
	type CopilotHistoryMessage,
	compactTurnsForPrompt,
	type CrossTrackEchoCandidate,
	createDefaultRosoProgress,
	DEFAULT_ROSO_FIRST_DELAY_MS,
	DEFAULT_ROSO_PERIODIC_MS,
	dedupeActionIds,
	extractJsonObject,
	formatMsClock,
	formatSpeakerWithEntities,
	formatTurnLineForPrompt,
	getWorkspaceSystemPrompt,
	isCrossTrackEcho,
	normalizeRosoProgress,
	parseClockToMs,
	propagateEntityInNotes,
	propagateEntityInWorkspace,
	replaceTermsInText,
	resolveTargetSpeakerDisplay,
	selectDeltaTurnsForPrompt,
	shouldConsolidateRoso,
	WORKSPACE_SYSTEM_PROMPT,
	WORKSPACE_SYSTEM_PROMPT_EN,
	WORKSPACE_TOOLS,
} from './workspaceTools.ts'

export {
	applyPostMeetingNotesToolCall,
	applyWorkspaceToolCall,
	buildWorkspaceOutline,
	COPILOT_ASSET_TOOLS,
	COPILOT_TOOLS,
	type CopilotHistoryMessage,
	compactTurnsForPrompt,
	type CrossTrackEchoCandidate,
	createDefaultRosoProgress,
	DEFAULT_ROSO_FIRST_DELAY_MS,
	DEFAULT_ROSO_PERIODIC_MS,
	dedupeActionIds,
	extractJsonObject,
	formatMsClock,
	formatSpeakerWithEntities,
	formatTurnLineForPrompt,
	getWorkspaceSystemPrompt,
	isCrossTrackEcho,
	normalizeRosoProgress,
	parseClockToMs,
	propagateEntityInNotes,
	propagateEntityInWorkspace,
	replaceTermsInText,
	resolveTargetSpeakerDisplay,
	selectDeltaTurnsForPrompt,
	shouldConsolidateRoso,
	WORKSPACE_SYSTEM_PROMPT,
	WORKSPACE_SYSTEM_PROMPT_EN,
	WORKSPACE_TOOLS,
}

/**
 * Thin facade over the 17-module dual-bus live recording graph (`docs/07` §2.3 & §7),
 * review Copilot, Vault AI, hotword extraction, and post-meeting auxiliary services.
 */
export class MeetingOrchestrator {
	private readonly vault: WorkspaceVault
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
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
	readonly telemetryGateway: TelemetryAndWsGateway

	private readonly sessionController: LiveSessionController
	private readonly auxServices: MeetingAuxServices
	private readonly vaultAiService: VaultAiService
	private readonly getLlm: () => LlmProvider
	private readonly getEffort: () => ReasoningEffort
	private readonly getLocale: () => UiLocale
	private readonly resolvePolicyFn: (meetingId: string) => AudioDestinationPolicy
	private readonly emitTaxonomyFn: (signal: TaxonomyChangeSignal) => void
	private readonly writeLocks = new Map<string, Promise<void>>()
	private closed = false

	constructor(options: OrchestratorOptions) {
		this.vault = options.vault
		this.getLlm = options.getLlmProvider
		this.getEffort = options.getReasoningEffort ?? (() => 'medium')
		this.getLocale = options.getUiLocale ?? (() => 'zh')

		const graph = createLiveOrchestratorGraph(options, {
			isClosed: () => this.closed,
			runWithWriteLock: (mId, fn) => this.runWithMeetingWriteLock(mId, fn),
		})
		this.realtimeBus = graph.realtimeBus
		this.pipelineBus = graph.pipelineBus
		this.telemetryGateway = graph.telemetryGateway
		this.sessionLifecycle = graph.sessionLifecycle
		this.timelineStore = graph.timelineStore
		this.turnTracker = graph.turnTracker
		this.autoEndGuard = graph.autoEndGuard
		this.audioIngest = graph.audioIngest
		this.streamStt = graph.streamStt
		this.diarizer = graph.diarizer
		this.liveStage = graph.liveStage
		this.trackAdmission = graph.trackAdmission
		this.liveTranslate = graph.liveTranslate
		this.calibrationWorker = graph.calibrationWorker
		this.stopGapRecovery = graph.stopGapRecovery
		this.translationWorker = graph.translationWorker
		this.paralinguisticsWorker = graph.paralinguisticsWorker
		this.workspaceAgent = graph.workspaceAgent
		this.pipelineSupervisor = graph.pipelineSupervisor
		this.sessionController = graph.sessionController
		this.auxServices = graph.auxServices
		this.vaultAiService = graph.vaultAiService
		this.resolvePolicyFn = graph.resolveEffectiveDestinationPolicy
		this.emitTaxonomyFn = graph.emitTaxonomyChanges
	}

	runWithMeetingWriteLock<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
		const prev = this.writeLocks.get(meetingId) ?? Promise.resolve()
		const run = prev.then(fn, fn)
		const settled = run.then(
			() => undefined,
			() => undefined,
		)
		this.writeLocks.set(meetingId, settled)
		void settled.then(() => {
			if (this.writeLocks.get(meetingId) === settled) this.writeLocks.delete(meetingId)
		})
		return run
	}

	resolveEffectiveDestinationPolicy(meetingId: string): AudioDestinationPolicy {
		return this.resolvePolicyFn(meetingId)
	}

	enforceDestinationPolicyTightening(nextPolicy: AudioDestinationPolicy): void {
		this.sessionController.enforceDestinationPolicyTightening(nextPolicy)
	}

	rehydrateOnBoot(): Promise<void> {
		return this.pipelineSupervisor.rehydrateAllOnBoot()
	}

	isRecordingActive(meetingId: string): boolean {
		return this.sessionController.isRecordingActive(meetingId)
	}

	isRecording(meetingId: string): boolean {
		return this.sessionController.isRecording(meetingId)
	}

	setInputMuted(meetingId: string, track: AudioTrack, muted: boolean): boolean {
		if (!this.sessionController.sessions.has(meetingId)) return false
		this.audioIngest.setInputMuted(meetingId, track, muted)
		this.liveTranslate.notifyTrackMuteChanged(meetingId, track, muted)
		return true
	}

	ingestPcmFrame(meetingId: string, track: AudioTrack, pcm16: Int16Array): void {
		this.audioIngest.ingestPcmFrame(meetingId, track, pcm16)
	}

	keepAliveMeeting(meetingId: string): boolean {
		const session = this.sessionController.sessions.get(meetingId)
		if (!session || session.paused) return false
		return this.autoEndGuard.keepAlive(meetingId)
	}

	listActiveAutoEndPrompts(): Array<Extract<LiveWsEvent, { type: 'auto_end_prompt' }>> {
		return this.autoEndGuard.listActivePrompts()
	}

	isMeetingNotesReady(
		meetingId: string,
		status: MeetingStatus,
		notes: PostMeetingNotes | undefined,
		rosoProgress?: RosoProgressState,
	): boolean {
		return this.sessionController.isMeetingNotesReady(meetingId, status, notes, rosoProgress)
	}

	getMeetingLifecycle(
		meetingId: string,
		preloaded?: {
			summary?: MeetingSummary
			notes?: PostMeetingNotes
			rosoProgress?: RosoProgressState
		},
	): MeetingLifecycleFlags | null {
		return this.sessionController.getMeetingLifecycle(meetingId, preloaded)
	}

	enrichMeetingSummariesWithLifecycle(summaries: readonly MeetingSummary[]): MeetingSummary[] {
		return this.sessionController.enrichMeetingSummariesWithLifecycle(summaries)
	}

	startMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.sessionController.startMeeting(meetingId)
	}

	pauseMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.sessionController.pauseMeeting(meetingId)
	}

	resumeMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.sessionController.resumeMeeting(meetingId)
	}

	setRecordingMode(meetingId: string, mode: RecordingMode): Promise<MeetingDetail> {
		return this.sessionController.setRecordingMode(meetingId, mode)
	}

	endMeeting(
		meetingId: string,
		options?: { asyncFinalize?: boolean; acknowledgeUnresolved?: boolean },
	): Promise<MeetingDetail> {
		return this.sessionController.endMeeting(meetingId, options)
	}

	discardMeeting(meetingId: string): Promise<void> {
		this.auxServices.clearMeetingState(meetingId)
		return this.sessionController.discardMeeting(meetingId)
	}

	deleteMeeting(meetingId: string): Promise<void> {
		this.auxServices.clearMeetingState(meetingId)
		return this.sessionController.deleteMeeting(meetingId)
	}

	renameMeeting(meetingId: string, title: string): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status !== 'completed') {
			throw new Error('Meeting title can only be manually edited after completion')
		}
		const clean = title.trim()
		if (!clean) throw new Error('Meeting title cannot be empty')
		const summary = this.vault.updateMeetingTitle(meetingId, clean)
		if (summary) this.telemetryGateway.emitWs({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	updateMeetingMeta(
		meetingId: string,
		patch: { seriesId?: string | null; tagIds?: string[] },
	): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const summary = this.vault.updateMeetingMeta(meetingId, patch)
		if (summary) this.telemetryGateway.emitWs({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	setTranslation(meetingId: string, patch: Partial<TranslationSettings>): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const prevSettings = detail.translation
		const next: TranslationSettings = { ...prevSettings, ...patch }
		const summary = this.vault.updateMeetingStatus(meetingId, { translation: next })
		if (summary) this.telemetryGateway.emitWs({ type: 'meeting_status', meeting: summary })
		this.sessionLifecycle.dispatch(meetingId, {
			type: 'cmd.toggle_translation',
			settings: next,
			prevSettings,
		})
		return this.vault.getMeeting(meetingId) ?? detail
	}

	buildMeetingHotwords(
		detail?:
			| (Partial<
					Pick<MeetingSummary, 'id' | 'title' | 'agenda' | 'description' | 'attendees' | 'metadata'>
			  > & { workspace?: Pick<WorkspaceDocument, 'entities'> })
			| null,
	): string[] {
		return this.auxServices.buildMeetingHotwords(detail)
	}

	refreshSessionHotwords(meetingId: string): string[] {
		return this.auxServices.refreshSessionHotwords(meetingId)
	}

	extractMeetingHotwords(meetingId: string, options?: { force?: boolean }): Promise<string[]> {
		return this.auxServices.extractMeetingHotwords(meetingId, options)
	}

	overrideLiveSpeaker(
		meetingId: string,
		input: {
			track: AudioTrack
			currentSpeaker?: string
			targetSpeaker: string
			applyToRecentRun?: boolean
			scope?: 'recent_run' | 'all_matching' | 'single_turn' | 'future_only'
			turnId?: string
			personId?: string
		},
	): {
		meeting: MeetingDetail
		updatedCount: number
		targetSpeaker: string
		matchedPerson?: PersonProfile
	} {
		return this.auxServices.overrideLiveSpeaker(meetingId, input)
	}

	previewLocalizedAsrTake(meetingId: string, turnId: string) {
		return this.auxServices.previewLocalizedAsrTake(meetingId, turnId)
	}

	applyLocalizedAsrTake(
		meetingId: string,
		input: { previewId: string; expectedRevision: number; turnId?: string },
	) {
		return this.auxServices.applyLocalizedAsrTake(meetingId, input)
	}

	toggleActionItem(meetingId: string, actionId: string): Promise<MeetingDetail> {
		return this.auxServices.toggleActionItem(meetingId, actionId)
	}

	setActionItemStatus(meetingId: string, actionId: string, input: boolean | ActionStatusPatch) {
		return this.auxServices.setActionItemStatus(meetingId, actionId, input)
	}

	batchSetActionItemsStatus(meetingId: string, patch: BatchActionStatusPatch) {
		return this.auxServices.batchSetActionItemsStatus(meetingId, patch)
	}

	submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation> {
		return this.auxServices.submitAnnotation(input)
	}

	scheduleWorkspaceTick(meetingId: string, options?: { forceConsolidation?: boolean }): void {
		this.workspaceAgent.scheduleWorkspaceTick(meetingId, options)
	}

	runWorkspaceJob(
		meetingId: string,
		annotation?: UserAnnotation,
		options?: { forceConsolidation?: boolean },
	): Promise<void> {
		return this.workspaceAgent.runWorkspaceJob(meetingId, annotation, options)
	}

	askCopilot(
		meetingId: string,
		question: string,
		history?: readonly CopilotHistoryMessage[],
	): Promise<string> {
		return runAskCopilot(
			{
				vault: this.vault,
				timelineStore: this.timelineStore,
				getLlm: () => this.getLlm(),
				getEffort: () => this.getEffort(),
				getLocale: () => this.getLocale(),
				isDiscarded: (mId) => this.sessionController.discarded.has(mId),
				isRecordingActive: (mId) => this.isRecordingActive(mId),
				getPreMeetingBrief: (detail, maxChars) =>
					this.auxServices.getPreMeetingBrief(detail, maxChars),
				getLastRawSpeaker: (mId, track) =>
					this.sessionController.sessions.get(mId)?.lastRawSpeakerByTrack[track],
				applySessionSpeakerOverride: (mId, track, rawKey, display) => {
					const sess = this.sessionController.sessions.get(mId)
					if (!sess) return
					sess.speakerOverrides[track].set(rawKey, display)
					sess.speakerOverrides[track].set(rawKey.replace(/\s*\([^)]*\)\s*$/, '').trim(), display)
				},
				runWithWriteLock: (mId, fn) => this.runWithMeetingWriteLock(mId, fn),
				emitWs: (ev) => this.telemetryGateway.emitWs(ev),
				emitTelemetry: (entry) => this.telemetryGateway.emitTelemetry(entry),
				recordUsage: (u) => this.telemetryGateway.recordUsage(u),
				emitTaxonomyChanges: (sig) => this.emitTaxonomyFn(sig),
			},
			meetingId,
			question,
			history,
		)
	}

	regeneratePostMeetingNotes(meetingId: string, focus?: string): Promise<MeetingDetail> {
		return this.auxServices.regeneratePostMeetingNotes(meetingId, focus)
	}

	listVaultAiThreads(query?: string): VaultAiThreadSummary[] {
		return this.vaultAiService.listThreads(query)
	}

	getVaultAiThread(threadId: string): VaultAiThreadDetail | null {
		return this.vaultAiService.getThread(threadId)
	}

	createVaultAiThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): VaultAiThreadDetail {
		return this.vaultAiService.createThread(input)
	}

	updateVaultAiThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): VaultAiThreadDetail | null {
		return this.vaultAiService.updateThread(threadId, patch)
	}

	deleteVaultAiThread(threadId: string): boolean {
		return this.vaultAiService.deleteThread(threadId)
	}

	sendVaultAiMessage(input: {
		threadId?: string
		question: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<{
		thread: VaultAiThreadDetail
		userMessage: VaultAiMessage
		assistantMessage: VaultAiMessage
	}> {
		return this.vaultAiService.sendMessage(input)
	}

	regenerateVaultAiMessage(
		threadId: string,
		options?: {
			messageId?: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<{ thread: VaultAiThreadDetail; assistantMessage: VaultAiMessage }> {
		return this.vaultAiService.regenerateMessage(threadId, options)
	}

	getLiveTranslateState(meetingId: string): MeetingLiveTranslateState | null {
		return this.liveTranslate.getState(meetingId)
	}

	listLiveTranslateStates(): MeetingLiveTranslateState[] {
		return this.liveTranslate.listStates()
	}

	flushLiveTranslate(meetingId: string): MeetingLiveTranslateState {
		return this.liveTranslate.flush(meetingId)
	}

	updateMeetingLiveTranslate(
		meetingId: string,
		patch: UpdateMeetingLiveTranslateInput,
	): MeetingLiveTranslateState {
		return this.liveTranslate.updateSettings(meetingId, patch)
	}

	async closeAll(): Promise<void> {
		this.closed = true
		await this.auxServices.closeAll((mId) => this.sessionController.discarded.add(mId))
		await this.sessionController.closeAllSessions()
		this.telemetryGateway.dispose()
		this.pipelineSupervisor.dispose()
		this.workspaceAgent.dispose()
		this.stopGapRecovery.dispose()
		this.calibrationWorker.dispose()
		this.audioIngest.dispose()
		this.streamStt.dispose()
		this.diarizer.dispose()
		this.liveStage.dispose()
		this.trackAdmission.dispose()
		this.liveTranslate.dispose()
		this.translationWorker.dispose()
		this.paralinguisticsWorker.dispose()
		this.autoEndGuard.dispose()
		this.turnTracker.dispose()
		this.sessionLifecycle.dispose()
	}
}
