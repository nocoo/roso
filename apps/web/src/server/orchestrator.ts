import { randomUUID } from 'node:crypto'
import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenPlatformConflictError, OpenPlatformNotFoundError } from '../shared/contextSections.ts'
import {
	clampLiveTranslateVolume,
	normalizeLiveTranslateLanguage,
	normalizeLiveTranslateOutputRoute,
	normalizeLiveTranslateProfile,
	normalizeLiveTranslateSourceTrack,
	normalizeLiveTranslateVoice,
} from '../shared/liveTranslate.ts'
import {
	extractAiHotwordsFromMetadata,
	extractDeterministicHotwordsFromBrief,
	type FormattedPreMeetingBrief,
	formatPreMeetingBriefForAi,
	mergeMeetingHotwords,
	parseExtractedHotwordsJson,
} from '../shared/meetingBrief.ts'
import {
	buildSpeakerDisplayForPerson,
	matchPersonInDirectory,
	sanitizeSpeakerLabel,
} from '../shared/peopleMatch.ts'
import { shouldTranslateText } from '../shared/translationPolicy.ts'
export { shouldTranslateText }
import type {
	ActionStatusPatch,
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	BatchActionStatusPatch,
	LiveTranslateLanguageCode,
	LiveTranslateProfile,
	LiveTranslateSettings,
	LiveTranslateVoiceName,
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
	TranscriptTurn,
	TranslationSettings,
	TurnParalinguistics,
	UiLocale,
	UpdateMeetingLiveTranslateInput,
	UsageEventInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	WorkspaceDocument,
	WorkspaceEntity,
} from '../shared/types.ts'
import {
	isPostMeetingNotesPopulated,
	normalizeMeetingDescription,
} from '../shared/workspaceMarkdown.ts'
import { type DiarizationEvent, type DiarizationStreamClient } from './audioIntel.ts'
import { ROOM_MIC_UNKNOWN_SPEAKER } from './compute/batchWindowPlanner.ts'
import type { Decision2Client } from './compute/decision2Client.ts'
import type { LiteralCleanupClient } from './compute/literalCleanup.ts'
import { buildLocalizedAsrTake, type LocalizedAsrTakeResult } from './compute/localizedAsr.ts'
import type { LiveTranslateStreamCallbacks, LiveTranslateStreamSession } from './liveTranslate.ts'
import { type ClockPort, SystemClock } from './live/bus/clock.ts'
import { PipelineBus } from './live/bus/pipelineBus.ts'
import { RealtimeBus } from './live/bus/realtimeBus.ts'
import { AutoEndGuardController, hasFarewellSignal } from './live/control/autoEndGuardFsm.ts'
export { hasFarewellSignal }
import { SessionLifecycleController } from './live/control/sessionLifecycleFsm.ts'
import {
	type CalibrationCompletedInfo,
	CalibrationWorkerController,
} from './live/pipeline/calibrationWorkerFsm.ts'
import { ParalinguisticsWorkerController } from './live/pipeline/paralinguisticsWorkerFsm.ts'
import { PipelineSupervisor } from './live/pipeline/pipelineSupervisor.ts'
import { StopGapRecoveryController } from './live/pipeline/stopGapRecoveryFsm.ts'
import {
	computeTimelineWindowHash,
	type SettledRealtimeProposalResult,
	TimelineStore,
} from './live/pipeline/timelineStore.ts'
import { TranslationWorkerController } from './live/pipeline/translationWorkerFsm.ts'
import { TurnLifecycleTracker } from './live/pipeline/turnLifecycleTracker.ts'
import { WorkspaceAgentController } from './live/pipeline/workspaceAgentFsm.ts'
import { AudioIngestController, isTrackEnabledInMode } from './live/realtime/audioIngestFsm.ts'
import { DiarizerController } from './live/realtime/diarizerFsm.ts'
import {
	type LiveStageCaption,
	LiveStageProjectionController,
} from './live/realtime/liveStageProjection.ts'
import { LiveTranslateController } from './live/realtime/liveTranslateFsm.ts'
import { StreamSttController } from './live/realtime/streamSttFsm.ts'
import { TrackAdmissionController } from './live/realtime/trackAdmissionFsm.ts'
import {
	isLoopbackLocalBatchProvider,
	type LiveBatchProvider,
	type LlmProvider,
	type SttProvider,
} from './providers.ts'
export type { LiveBatchProvider }
import {
	type CutPlan,
	estimatePieceSpans,
	type MediaBlock,
	msToSamples,
	type SampleSpan,
	type TimelineClip,
	tokenizeLosslessPieces,
} from './timeline.ts'
import type { LlmTokenUsage } from './usageStats.ts'
import type { WorkspaceVault } from './vault.ts'
import {
	deriveVaultAiThreadTitle,
	executeTaxonomyTool,
	filterMeetingsByVaultAiScope,
	runVaultAiTurn,
	type TaxonomyChangeSignal,
} from './vaultAi.ts'
import { IncrementalWavWriter, readWavDurationMs } from './wavWriter.ts'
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

const DEFAULT_IDLE_WARNING_MS = 180_000
const DEFAULT_IDLE_AUTO_END_MS = 300_000
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 5_000
const DEFAULT_AI_END_SILENCE_MS = 8_000
const DEFAULT_AI_AUTO_END_COUNTDOWN_MS = 20_000
const DEFAULT_AI_AUTO_END_COOLDOWN_MS = 120_000
const AI_END_CANCEL_SPEECH_FRAMES = 4
const DEFAULT_STT_RECONNECT_BASE_MS = 500
const MAX_STT_RECONNECT_ATTEMPTS = 8

interface ActiveSession {
	meetingId: string
	sessionEpoch: number
	captureGeneration: number
	destinationPolicy: AudioDestinationPolicy
	mode: RecordingMode
	startedAtMs: number
	accumulatedMs: number
	paused: boolean
	turnSeq: number
	dirtyTurnsSinceTick: number
	diarTrack: AudioTrack
	speakerOverrides: Record<AudioTrack, Map<string, string>>
	lastRawSpeakerByTrack: Partial<Record<AudioTrack, string>>
	lastRemoteInterim: { text: string; updatedAtMs: number } | null
}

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

export class MeetingOrchestrator {
	private readonly vault: WorkspaceVault
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
	readonly sessionLifecycle: SessionLifecycleController
	readonly autoEndGuard: AutoEndGuardController
	readonly audioIngest: AudioIngestController
	readonly streamStt: StreamSttController
	readonly diarizer: DiarizerController
	readonly liveStage: LiveStageProjectionController
	readonly trackAdmission: TrackAdmissionController
	readonly timelineStore: TimelineStore
	readonly turnTracker: TurnLifecycleTracker
	readonly liveTranslate: LiveTranslateController
	readonly calibrationWorker: CalibrationWorkerController
	readonly stopGapRecovery: StopGapRecoveryController
	readonly translationWorker: TranslationWorkerController
	readonly paralinguisticsWorker: ParalinguisticsWorkerController
	readonly workspaceAgent: WorkspaceAgentController
	readonly pipelineSupervisor: PipelineSupervisor
	private readonly getStt: () => SttProvider
	private readonly getBatchStt?: () => Pick<
		SttProvider,
		'id' | 'modelName' | 'transcribeFile' | 'transcribeBuffer'
	> | null
	private readonly getLiveBatchStt?: () => LiveBatchProvider | null
	private readonly getDecision2Client?: () => Decision2Client | null
	private readonly getLiteralCleanupClient?: () => LiteralCleanupClient | null
	private readonly getAudioDestinationPolicy?: () => AudioDestinationPolicy
	private readonly batchDeadlineMs?: number
	private readonly batchDiarWaitMaxMs?: number
	private readonly batchBarrierMaxWaitMs?: number
	private readonly getLlm: () => LlmProvider
	private readonly getDiarizationClient?: OrchestratorOptions['getDiarizationClient']
	private readonly transcribeRepairClip?: OrchestratorOptions['transcribeRepairClip']
	private readonly getEffort: () => ReasoningEffort
	private readonly getLocale: () => UiLocale
	private readonly getLiveTranslateDefaults?: () => LiveTranslateSettings
	private readonly isHelperPlaybackAvailable?: () => boolean
	private readonly emit: (event: LiveWsEvent) => void
	private readonly helperWsUrl?: string
	private readonly periodicIntervalMs: number
	private readonly firstTickDelayMs: number
	private readonly mockAutoPulseMs: number
	private readonly aiEndSilenceMs: number
	private readonly aiAutoEndCountdownMs: number
	private readonly sttReconnectBaseMs: number
	private readonly maxSttReconnectAttempts: number
	private readonly sessions = new Map<string, ActiveSession>()
	private readonly activeCaptures = new Map<
		string,
		{
			generation: number
			phase: 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing'
			endPromise?: Promise<MeetingDetail>
		}
	>()
	private captureGenerationSeq = 0
	private readonly finalizing = new Map<string, Promise<void>>()
	private readonly discarded = new Set<string>()
	private readonly writeLocks = new Map<string, Promise<void>>()
	private readonly lifecycleLocks = new Map<string, Promise<void>>()
	private readonly finalizeFailed = new Set<string>()
	private readonly regenerating = new Set<string>()
	private readonly activeHotwordExtractions = new Map<string, Promise<string[]>>()
	private readonly takePreviews = new Map<
		string,
		{
			previewId: string
			meetingId: string
			turnId: string
			expectedRevision: number
			originalText: string
			previewText: string
			clip: TimelineClip
			createdAtMs: number
		}
	>()
	private closed = false
	private telemetrySeq = 0

	isRecordingActive(meetingId: string): boolean {
		return this.activeCaptures.has(meetingId)
	}

	runWithMeetingWriteLock<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
		return this.runWithWriteLock(meetingId, fn)
	}

	private runWithWriteLock<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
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

	private runSerializedLifecycle<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
		const prev = this.lifecycleLocks.get(meetingId) ?? Promise.resolve()
		const run = prev.then(fn, fn)
		const settled = run.then(
			() => undefined,
			() => undefined,
		)
		this.lifecycleLocks.set(meetingId, settled)
		void settled.then(() => {
			if (this.lifecycleLocks.get(meetingId) === settled) this.lifecycleLocks.delete(meetingId)
		})
		return run
	}

	resolveEffectiveDestinationPolicy(meetingId: string): AudioDestinationPolicy {
		if (!this.vault.isCloudAudioAllowedForMeeting(meetingId)) {
			return 'local_only'
		}
		return this.getAudioDestinationPolicy?.() ?? 'cloud_allowed'
	}

	private resolveLiveBatchProvider(
		destinationPolicy: AudioDestinationPolicy,
		stt: SttProvider,
	): LiveBatchProvider | null {
		const explicit = this.getLiveBatchStt?.() ?? null
		const batch = this.getBatchStt?.() ?? null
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

	rehydrateOnBoot(): Promise<void> {
		return this.pipelineSupervisor.rehydrateAllOnBoot()
	}

	setInputMuted(meetingId: string, track: AudioTrack, muted: boolean): boolean {
		const session = this.sessions.get(meetingId)
		if (!session) return false
		this.audioIngest.setInputMuted(meetingId, track, muted)
		this.liveTranslate.notifyTrackMuteChanged(meetingId, track, muted)
		return true
	}

	private getPreMeetingBrief(
		detail: Pick<MeetingSummary, 'id' | 'title' | 'agenda' | 'description' | 'attendees'>,
		maxContextChars = 3200,
	): FormattedPreMeetingBrief {
		const contextDoc = this.vault.readMeetingMarkdown(detail.id, 'context.md', {
			maxBytes: 24_000,
		})
		const contextDocs = this.vault.listMeetingDocs(detail.id, { kind: 'context' })
		const people = detail.attendees?.length ? this.vault.listPeople() : []
		return formatPreMeetingBriefForAi({
			title: detail.title,
			agenda: detail.agenda,
			description: detail.description,
			attendees: detail.attendees,
			people,
			contextMarkdown: contextDoc?.content ?? '',
			contextDocs,
			maxContextChars,
		})
	}

	buildMeetingHotwords(
		detail?:
			| (Partial<
					Pick<MeetingSummary, 'id' | 'title' | 'agenda' | 'description' | 'attendees' | 'metadata'>
			  > & {
					workspace?: Pick<WorkspaceDocument, 'entities'>
			  })
			| null,
	): string[] {
		const glossary = this.vault.getGlossary()
		if (!detail) return glossary
		const aiHotwords = extractAiHotwordsFromMetadata(detail.metadata)
		const contextDoc = detail.id
			? this.vault.readMeetingMarkdown(detail.id, 'context.md', { maxBytes: 24_000 })
			: null
		const contextDocs = detail.id ? this.vault.listMeetingDocs(detail.id, { kind: 'context' }) : []
		const people = detail.attendees?.length ? this.vault.listPeople() : []
		const deterministic = extractDeterministicHotwordsFromBrief({
			title: detail.title,
			agenda: detail.agenda,
			description: detail.description,
			attendees: detail.attendees,
			people,
			entities: detail.workspace?.entities,
			contextMarkdown: contextDoc?.content ?? '',
			contextDocs,
		})
		return mergeMeetingHotwords(
			[
				aiHotwords,
				deterministic.attendeeTerms,
				deterministic.entityTerms,
				deterministic.briefTerms,
				glossary,
			],
			200,
			{ allowStopwords: true },
		)
	}

	refreshSessionHotwords(meetingId: string): string[] {
		const detail = this.vault.getMeeting(meetingId)
		const hotwords = this.buildMeetingHotwords(detail)
		if (this.sessions.has(meetingId)) {
			this.timelineStore.publishHotwordsUpdated(meetingId, hotwords)
		}
		return hotwords
	}

	extractMeetingHotwords(meetingId: string, options?: { force?: boolean }): Promise<string[]> {
		const existing = this.activeHotwordExtractions.get(meetingId)
		if (existing && !options?.force) return existing
		const run = this.runExtractMeetingHotwords(meetingId, options).finally(() => {
			if (this.activeHotwordExtractions.get(meetingId) === run) {
				this.activeHotwordExtractions.delete(meetingId)
			}
		})
		this.activeHotwordExtractions.set(meetingId, run)
		return run
	}

	private async runExtractMeetingHotwords(
		meetingId: string,
		options?: { force?: boolean },
	): Promise<string[]> {
		if (this.closed || this.discarded.has(meetingId)) return []
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return []
		const brief = this.getPreMeetingBrief(detail, 3200)
		const existingAiHotwords = extractAiHotwordsFromMetadata(detail.metadata)
		const prevFingerprint =
			typeof detail.metadata?.aiHotwordsFingerprint === 'string'
				? detail.metadata.aiHotwordsFingerprint
				: undefined
		if (!brief.hasMaterials) return existingAiHotwords
		if (!options?.force && existingAiHotwords.length > 0 && prevFingerprint === brief.fingerprint) {
			this.refreshSessionHotwords(meetingId)
			return existingAiHotwords
		}

		const contextDoc = this.vault.readMeetingMarkdown(detail.id, 'context.md', {
			maxBytes: 24_000,
		})
		const contextDocs = this.vault.listMeetingDocs(detail.id, { kind: 'context' })
		const people = detail.attendees?.length ? this.vault.listPeople() : []
		const deterministic = extractDeterministicHotwordsFromBrief({
			title: detail.title,
			agenda: detail.agenda,
			description: detail.description,
			attendees: detail.attendees,
			people,
			entities: detail.workspace.entities,
			contextMarkdown: contextDoc?.content ?? '',
			contextDocs,
		})

		const systemPrompt =
			'Extract high-signal speech-recognition (STT) hotwords from pre-meeting materials and attendee roster. Output STRICT JSON only: {"hotwords": string[]}. Include participant full names and English/Chinese aliases or first names likely spoken aloud, product/project/team codenames, internal acronyms, domain jargon, and organization names (max 40 items, ordered by transcription difficulty/importance). Exclude generic words, dates, URLs, and full sentences.'
		const userPrompt = [
			`Meeting Title: ${detail.title}`,
			...(detail.description ? [`Description: ${detail.description}`] : []),
			...(detail.agenda ? [`Agenda: ${detail.agenda}`] : []),
			...(brief.attendeesBlock ? [`Attendees:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`Pre-Meeting Context:\n${brief.contextBlock}`] : []),
		].join('\n\n')

		const telemetryId = this.emitTelemetry({
			kind: 'workspace',
			status: 'running',
			label: '提取会议热词…',
			meetingId,
		})
		const t0 = performance.now()
		const llm = this.getLlm()
		let llmUsage: LlmTokenUsage | undefined
		let llmTerms: string[] = []
		let failed = false
		try {
			const raw = await llm.generateText({
				systemPrompt,
				userPrompt,
				reasoningEffort: 'low',
				onUsage: (u) => {
					llmUsage = u
				},
			})
			llmTerms = parseExtractedHotwordsJson(raw)
			const latencyMs = Math.round(performance.now() - t0)
			this.recordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: 'extract_hotwords',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: llmTerms.length > 0 ? 'ok' : 'fallback',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				outputChars: raw.length,
				latencyMs,
			})
		} catch (err) {
			failed = true
			const latencyMs = Math.round(performance.now() - t0)
			this.recordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: 'extract_hotwords',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputChars: systemPrompt.length + userPrompt.length,
				latencyMs,
			})
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'fallback',
				label: '热词提取降级为本地规则',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
				meetingId,
			})
		}

		const merged = mergeMeetingHotwords(
			[llmTerms, deterministic.attendeeTerms, deterministic.briefTerms, existingAiHotwords],
			50,
		)
		if (this.closed || this.discarded.has(meetingId)) return merged

		if (merged.length > 0) {
			const updated = this.vault.updateMeetingAiHotwords(meetingId, merged, brief.fingerprint)
			if (updated) {
				this.emit({ type: 'meeting_status', meeting: updated })
			}
		}
		if (!failed) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'ok',
				label: merged.length > 0 ? `已提取 ${merged.length} 个会议热词` : '无额外会议热词',
				detail: merged.slice(0, 6).join(', ') || undefined,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
		}
		this.refreshSessionHotwords(meetingId)
		return merged
	}

	isMeetingNotesReady(
		meetingId: string,
		status: MeetingStatus,
		notes: PostMeetingNotes | undefined,
		rosoProgress?: RosoProgressState,
	): boolean {
		return (
			status === 'completed' &&
			!this.activeCaptures.has(meetingId) &&
			!this.sessions.has(meetingId) &&
			!this.finalizing.has(meetingId) &&
			!this.regenerating.has(meetingId) &&
			!this.finalizeFailed.has(meetingId) &&
			!rosoProgress?.notesStale &&
			isPostMeetingNotesPopulated(notes)
		)
	}

	getMeetingLifecycle(
		meetingId: string,
		preloaded?: {
			summary?: MeetingSummary
			notes?: PostMeetingNotes
			rosoProgress?: RosoProgressState
		},
	): MeetingLifecycleFlags | null {
		const summary = preloaded?.summary ?? this.vault.getMeetingSummary(meetingId)
		if (!summary) return null
		let notes = preloaded?.notes
		let rosoProgress = preloaded?.rosoProgress
		if (notes === undefined) {
			const doc = this.vault.getMeetingDocumentsByIds([meetingId]).get(meetingId)
			notes = doc?.notes
			rosoProgress = rosoProgress ?? doc?.rosoProgress
		}
		const capture = this.activeCaptures.get(meetingId)
		const hasSession = this.sessions.has(meetingId) || capture?.phase === 'starting'
		const starting = capture?.phase === 'starting' || (hasSession && summary.status === 'pre')
		const finalizing =
			capture?.phase === 'draining' ||
			capture?.phase === 'finalizing' ||
			this.finalizing.has(meetingId) ||
			this.regenerating.has(meetingId)
		const notesReady = this.isMeetingNotesReady(meetingId, summary.status, notes, rosoProgress)
		const editableForPreSync = !this.activeCaptures.has(meetingId) && !finalizing
		return {
			starting,
			finalizing,
			notesReady,
			editableForPreSync,
		}
	}

	enrichMeetingSummariesWithLifecycle(summaries: readonly MeetingSummary[]): MeetingSummary[] {
		if (summaries.length === 0) return []
		const docs = this.vault.getMeetingDocumentsByIds(summaries.map((s) => s.id))
		return summaries.map((summary) => {
			const doc = docs.get(summary.id)
			const lifecycle = this.getMeetingLifecycle(summary.id, {
				summary,
				notes: doc?.notes,
				rosoProgress: doc?.rosoProgress,
			})
			const recordingActive = this.isRecordingActive(summary.id)
			return lifecycle
				? { ...summary, recordingActive, lifecycle }
				: { ...summary, recordingActive }
		})
	}

	constructor(options: OrchestratorOptions) {
		this.vault = options.vault
		this.clock = options.clock ?? new SystemClock()
		this.getStt = options.getSttProvider
		this.getBatchStt = options.getBatchSttProvider
		this.getLiveBatchStt = options.getLiveBatchSttProvider
		this.getDecision2Client = options.getDecision2Client
		this.getLiteralCleanupClient = options.getLiteralCleanupClient
		this.getAudioDestinationPolicy = options.getAudioDestinationPolicy
		this.batchDeadlineMs = options.batchDeadlineMs
		this.batchDiarWaitMaxMs = options.batchDiarWaitMaxMs
		this.batchBarrierMaxWaitMs = options.batchBarrierMaxWaitMs
		this.getLlm = options.getLlmProvider
		const getTranslationLlm = options.getTranslationLlmProvider ?? options.getLlmProvider
		this.getDiarizationClient = options.getDiarizationClient
		this.transcribeRepairClip = options.transcribeRepairClip
		this.getEffort = options.getReasoningEffort ?? (() => 'medium')
		const getTranslationEffort = options.getTranslationReasoningEffort ?? (() => 'low')
		this.getLocale = options.getUiLocale ?? (() => 'zh')
		this.getLiveTranslateDefaults = options.getLiveTranslateDefaults
		this.isHelperPlaybackAvailable = options.isHelperPlaybackAvailable
		const translationConcurrency = Math.max(1, options.translationConcurrency ?? 3)
		this.emit = options.onEvent ?? (() => {})
		this.helperWsUrl = options.helperWsUrl
		this.periodicIntervalMs = Math.max(50, options.periodicIntervalMs ?? DEFAULT_ROSO_PERIODIC_MS)
		this.firstTickDelayMs = Math.max(25, options.firstTickDelayMs ?? DEFAULT_ROSO_FIRST_DELAY_MS)
		this.mockAutoPulseMs = options.mockAutoPulseMs ?? 0
		const idleWarningMs = Math.max(0, options.idleWarningMs ?? DEFAULT_IDLE_WARNING_MS)
		const idleAutoEndMs = Math.max(
			idleWarningMs > 0 ? idleWarningMs + 20 : 0,
			options.idleAutoEndMs ?? DEFAULT_IDLE_AUTO_END_MS,
		)
		const idleCheckIntervalMs = Math.max(
			15,
			options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_INTERVAL_MS,
		)
		this.aiEndSilenceMs = Math.max(0, options.aiEndSilenceMs ?? DEFAULT_AI_END_SILENCE_MS)
		this.aiAutoEndCountdownMs = Math.max(
			50,
			options.aiAutoEndCountdownMs ?? DEFAULT_AI_AUTO_END_COUNTDOWN_MS,
		)
		const aiAutoEndCooldownMs = Math.max(
			0,
			options.aiAutoEndCooldownMs ?? DEFAULT_AI_AUTO_END_COOLDOWN_MS,
		)
		this.sttReconnectBaseMs = Math.max(
			10,
			options.sttReconnectBaseMs ?? DEFAULT_STT_RECONNECT_BASE_MS,
		)
		this.maxSttReconnectAttempts = Math.max(
			1,
			options.maxSttReconnectAttempts ?? MAX_STT_RECONNECT_ATTEMPTS,
		)

		this.realtimeBus = new RealtimeBus({
			clock: this.clock,
			onFault: (fault) => {
				this.pipelineBus.publish(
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
		this.pipelineBus = new PipelineBus({
			clock: this.clock,
			isEpochActive: (mId, epoch) => this.sessionLifecycle.isEpochActive(mId, epoch),
		})
		this.sessionLifecycle = new SessionLifecycleController({
			realtimeBus: this.realtimeBus,
			pipelineBus: this.pipelineBus,
			now: () => this.clock.now(),
			onAutoStopRequested: ({ meetingId }) => {
				void this.endMeeting(meetingId, { asyncFinalize: true }).catch(() => {})
			},
		})
		this.timelineStore = new TimelineStore({
			vault: this.vault,
			clock: this.clock,
			realtimeBus: this.realtimeBus,
			pipelineBus: this.pipelineBus,
			barrierMaxWaitMs: this.batchBarrierMaxWaitMs,
			getSessionEpoch: (mId) =>
				this.sessions.get(mId)?.sessionEpoch ??
				this.sessionLifecycle.getState(mId)?.sessionEpoch ??
				0,
			isRecordingActive: (mId) => this.isRecordingActive(mId),
		})
		this.turnTracker = new TurnLifecycleTracker({
			pipelineBus: this.pipelineBus,
			getTranslationSettings: (mId) => this.vault.getMeetingSummary(mId)?.translation ?? null,
		})
		this.autoEndGuard = new AutoEndGuardController({
			clock: this.clock,
			realtimeBus: this.realtimeBus,
			pipelineBus: this.pipelineBus,
			config: {
				idleWarningMs,
				idleAutoEndMs,
				idleCheckIntervalMs,
				aiEndSilenceMs: this.aiEndSilenceMs,
				aiAutoEndCountdownMs: this.aiAutoEndCountdownMs,
				aiAutoEndCooldownMs,
				cancelSpeechFrames: AI_END_CANCEL_SPEECH_FRAMES,
			},
			getMaxTurnSeq: (mId) =>
				Math.max(this.sessions.get(mId)?.turnSeq ?? 0, this.vault.getMaxTurnSeq(mId)),
			getRecentTurns: (mId) => this.vault.getLiveTurnContext(mId)?.recentTurns ?? [],
			hasRunFirstWorkspaceTick: (mId) =>
				Boolean(this.workspaceAgent.getState(mId)?.hasRunFirstTick),
			onRequestWorkspaceFarewellTick: (mId) => this.scheduleWorkspaceTick(mId),
			onEmitWs: (ev) => this.emit(ev),
			onEmitTelemetry: (entry) => {
				this.emitTelemetry(entry)
			},
		})
		this.audioIngest = new AudioIngestController({
			clock: this.clock,
			realtimeBus: this.realtimeBus,
			helperWsUrl: this.helperWsUrl,
			mockAutoPulseMs: this.mockAutoPulseMs,
			reconnectBaseMs: this.sttReconnectBaseMs,
			getSttId: () => this.getStt().id,
			isHelperPlaybackAvailable: this.isHelperPlaybackAvailable,
			isCaptureTokenActive: (mId, gen) => {
				const token = this.activeCaptures.get(mId)
				return Boolean(token && token.generation === gen && token.phase === 'recording')
			},
			hasLocalOnlyPolicy: (mId) => this.vault.hasMeetingLocalOnlyPolicy(mId),
			resolveAudioPath: (mId, track) => {
				const sum = this.vault.getMeetingSummary(mId)
				return sum ? this.vault.audioPath(sum.dirName, track) : null
			},
			onHelperPlaybackReadyChanged: (mId, ready) => {
				this.liveTranslate.notifyHelperReadyChanged(mId, ready)
			},
			onWriterOpened: (mId, track, samplesWritten) => {
				this.trackAdmission.syncCursor(mId, track, samplesWritten)
				this.diarizer.syncWrittenCursor(mId, track, samplesWritten)
			},
			onWavWriteFault: (fault) => {
				this.pipelineBus.publish(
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
			onEmitWs: (ev) => this.emit(ev),
			onEmitTelemetry: (entry) => {
				this.emitTelemetry(entry)
			},
		})
		this.streamStt = new StreamSttController({
			clock: this.clock,
			realtimeBus: this.realtimeBus,
			reconnectBaseMs: this.sttReconnectBaseMs,
			maxReconnectAttempts: this.maxSttReconnectAttempts,
			getSttProvider: () => this.getStt(),
			getMeetingLanguage: () => undefined,
			onTranscriptActivity: (mId) => {
				const sess = this.sessions.get(mId)
				if (sess) this.markTranscriptActivity(sess)
			},
			onEmitTelemetry: (entry) => {
				this.emitTelemetry(entry)
			},
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.diarizer = new DiarizerController({
			realtimeBus: this.realtimeBus,
			getDiarizationClient: this.getDiarizationClient,
			onDiarEnabledChanged: (mId, track, enabled) => {
				this.trackAdmission.setDiarizationEnabled(mId, track, enabled)
			},
			onDiarObserverEpochAdvanced: (mId, track) => {
				const sess = this.sessions.get(mId)
				if (sess) sess.lastRawSpeakerByTrack[track] = ''
			},
			onAfterDiarBatch: ({ meetingId: mId, track, speakerHint }) => {
				const sess = this.sessions.get(mId)
				if (sess && speakerHint) {
					sess.lastRawSpeakerByTrack[track] = speakerHint
				}
			},
			onEmitTelemetry: (entry) => {
				this.emitTelemetry(entry)
			},
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.liveStage = new LiveStageProjectionController({
			clock: this.clock,
			realtimeBus: this.realtimeBus,
			onStageCaptionUpdated: ({ meetingId: mId, track, caption, hadCaptionBefore, fallback }) => {
				const sess = this.sessions.get(mId)
				if (!sess || this.discarded.has(mId)) return
				if (caption) {
					this.emitLiveStageCaption(sess, track, caption, fallback)
				} else if (hadCaptionBefore) {
					if (track === 'remote') sess.lastRemoteInterim = null
					const detail = this.vault.getMeeting(mId)
					if (detail) {
						this.emit({
							type: 'transcript_updated',
							meetingId: mId,
							turns: detail.turns,
							tails: [{ track, turn: null }],
						})
					}
				}
			},
		})
		this.trackAdmission = new TrackAdmissionController({
			realtimeBus: this.realtimeBus,
			timelineStore: this.timelineStore,
			hasBatchCalibrator: (_mId, policy) =>
				policy === 'cloud_allowed' && this.resolveLiveBatchProvider(policy, this.getStt()) !== null,
			getExternalDiarTracker: (mId, track) => this.diarizer.getTracker(mId, track),
			onTrackSealed: (mId, track, captureGeneration) => {
				this.sessionLifecycle.dispatch(mId, {
					type: 'cmd.track_sealed',
					track,
					captureGeneration,
				})
			},
		})
		this.liveTranslate = new LiveTranslateController({
			clock: this.clock,
			realtimeBus: this.realtimeBus,
			reconnectBaseMs: this.sttReconnectBaseMs,
			createSession: options.createLiveTranslateSession
				? (input) => options.createLiveTranslateSession!(input)
				: undefined,
			isCloudAudioAllowed: (mId) => this.vault.isCloudAudioAllowedForMeeting(mId),
			sendHelperBinary: (mId, payload) => this.audioIngest.sendHelperBinary(mId, payload),
			onBrowserAudio: options.onLiveTranslateAudio,
			onEmitWs: (ev) => this.emit(ev),
			onEmitTelemetry: (entry) => this.emitTelemetry(entry),
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.calibrationWorker = new CalibrationWorkerController({
			clock: this.clock,
			pipelineBus: this.pipelineBus,
			timelineStore: this.timelineStore,
			batchDeadlineMs: this.batchDeadlineMs,
			getMode: (mId) =>
				this.sessions.get(mId)?.mode ?? this.vault.getMeetingSummary(mId)?.mode ?? 'dual',
			getDestinationPolicy: (mId) =>
				this.sessions.get(mId)?.destinationPolicy ?? this.resolveEffectiveDestinationPolicy(mId),
			getBatchProvider: (_mId, policy) => this.resolveLiveBatchProvider(policy, this.getStt()),
			getDecision2Client: () => this.getDecision2Client?.() ?? null,
			getLiteralCleanupClient: () => this.getLiteralCleanupClient?.() ?? null,
			getWavWriter: (mId, track) => this.audioIngest.getWriter(mId, track),
			getTrackAcousticContext: (mId, track) => {
				const engine = this.trackAdmission.getEngine(mId, track)
				const tracker = this.diarizer.getTracker(mId, track)
				const writer = this.audioIngest.getWriter(mId, track)
				const journalSettled = this.vault.getCaptureJournalState(mId).settledThrough[track]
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
				const latest = this.vault.getMeeting(mId)
				return {
					rawTerms: this.buildMeetingHotwords(latest),
					attendeeNames: (latest?.attendees ?? []).map((a) => a.name).filter(Boolean),
				}
			},
			resolveSpeaker: (mId, { track, voice, speakerOverride }) => {
				const sess = this.sessions.get(mId)
				if (sess) {
					return this.resolveSessionTrackSpeaker(sess, track, voice, speakerOverride)
				}
				const entities = this.vault.getLiveTurnContext(mId)?.entities ?? []
				const raw = speakerOverride?.trim() || voice?.trim() || (track === 'mic' ? '我' : '远端')
				return this.resolveEffectiveSpeaker(undefined, track, raw, entities)
			},
			onCalibrationStateChanged: ({ meetingId: mId, turnIds, status }) => {
				if (this.discarded.has(mId) || turnIds.length === 0) return
				this.emit({
					type: 'transcript_calibration_state',
					meetingId: mId,
					turnIds: [...turnIds],
					status,
				})
			},
			onCalibrated: (info) => this.handleCalibratedBatchTurns(info),
			onEmitTelemetry: (entry) => this.emitTelemetry(entry),
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.stopGapRecovery = new StopGapRecoveryController({
			clock: this.clock,
			pipelineBus: this.pipelineBus,
			timelineStore: this.timelineStore,
			batchDeadlineMs: this.batchDeadlineMs,
			resolveEffectiveDestinationPolicy: (mId) => this.resolveEffectiveDestinationPolicy(mId),
			resolveBatchProvider: (_mId, policy) => this.resolveLiveBatchProvider(policy, this.getStt()),
			getDecision2Client: () => this.getDecision2Client?.() ?? null,
			getLiteralCleanupClient: () => this.getLiteralCleanupClient?.() ?? null,
			getLiveWavWriter: (mId, track) => this.audioIngest.getWriter(mId, track),
			buildMeetingHotwords: (mId) => this.buildMeetingHotwords(this.vault.getMeeting(mId)),
			resolveEffectiveSpeaker: (mId, track, rawSpeaker, entities) =>
				this.resolveEffectiveSpeaker(this.sessions.get(mId), track, rawSpeaker, entities),
			awaitLiveCalibrationCancelled: (mId) => this.calibrationWorker.cancelAndAwaitMeeting(mId),
			onEmitWs: (ev) => this.emit(ev),
			onEmitTelemetry: (entry) => this.emitTelemetry(entry),
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.translationWorker = new TranslationWorkerController({
			clock: this.clock,
			pipelineBus: this.pipelineBus,
			timelineStore: this.timelineStore,
			turnTracker: this.turnTracker,
			hasPendingCalibration: (mId, turnId) =>
				this.calibrationWorker.hasPendingCalibrationTurn(mId, turnId) ||
				this.calibrationWorker.isCalibratingTurn(mId, turnId),
			concurrency: translationConcurrency,
			getTranslationLlm,
			getTranslationEffort,
			getHotwords: (mId) => this.buildMeetingHotwords(this.vault.getMeetingSummary(mId)),
			isRecordingActive: (mId) => this.isRecordingActive(mId),
			onEmitWs: (ev) => this.emit(ev),
			onEmitTelemetry: (entry) => this.emitTelemetry(entry),
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.paralinguisticsWorker = new ParalinguisticsWorkerController({
			clock: this.clock,
			pipelineBus: this.pipelineBus,
			timelineStore: this.timelineStore,
			analyzeTurnParalinguistics: options.analyzeTurnParalinguistics
				? (input) => options.analyzeTurnParalinguistics!(input)
				: undefined,
			isParalinguisticsEnabled: options.isParalinguisticsEnabled,
			resolveEffectiveDestinationPolicy: (mId) => this.resolveEffectiveDestinationPolicy(mId),
			hasJournalGateForMeeting: (mId) =>
				this.sessions.has(mId) || this.vault.getCaptureJournalState(mId).hasAnyRecord,
			isRecordingActive: (mId) => this.isRecordingActive(mId),
			onEmitWs: (ev) => this.emit(ev),
			onEmitTelemetry: (entry) => this.emitTelemetry(entry),
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.workspaceAgent = new WorkspaceAgentController({
			clock: this.clock,
			pipelineBus: this.pipelineBus,
			timelineStore: this.timelineStore,
			periodicIntervalMs: this.periodicIntervalMs,
			firstTickDelayMs: this.firstTickDelayMs,
			aiEndSilenceMs: this.aiEndSilenceMs,
			aiAutoEndCountdownMs: this.aiAutoEndCountdownMs,
			getLlm: () => this.getLlm(),
			getEffort: () => this.getEffort(),
			getLocale: () => this.getLocale(),
			getPreMeetingBrief: (detail, maxChars) => this.getPreMeetingBrief(detail, maxChars),
			buildMeetingHotwords: (detail) => this.buildMeetingHotwords(detail),
			runWithWriteLock: (mId, fn) => this.runWithWriteLock(mId, fn),
			isSessionLiveAndUnpaused: (mId) => {
				const s = this.sessions.get(mId)
				return Boolean(s && !s.paused)
			},
			getActiveSessionTurnSeq: (mId) => this.sessions.get(mId)?.turnSeq ?? 0,
			getLastRawSpeaker: (mId, track) => this.sessions.get(mId)?.lastRawSpeakerByTrack[track],
			applySessionSpeakerOverride: (mId, track, rawKey, display) => {
				const sess = this.sessions.get(mId)
				if (!sess) return
				sess.speakerOverrides[track].set(rawKey, display)
				sess.speakerOverrides[track].set(rawKey.replace(/\s*\([^)]*\)\s*$/, '').trim(), display)
			},
			getAutoEndActivitySnapshot: (mId) => {
				const st = this.autoEndGuard.getState(mId)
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
			notifyAutoEndWorkspaceTickCompleted: (mId) =>
				this.autoEndGuard.notifyWorkspaceTickCompleted(mId),
			notifyAutoEndFarewellSuggestion: (mId, reason, turnSeq) =>
				this.autoEndGuard.notifyWorkspaceFarewellSuggestion(mId, reason, turnSeq),
			onFinalizeNotesResult: (mId, res) => {
				if (res.synthesized && !res.pendingRecovery) {
					this.finalizeFailed.delete(mId)
				} else if (!res.pendingRecovery) {
					this.finalizeFailed.add(mId)
				}
			},
			onEmitWs: (ev) => this.emit(ev),
			onEmitTelemetry: (entry) => this.emitTelemetry(entry),
			onRecordUsage: (u) => this.recordUsage(u),
		})
		this.pipelineSupervisor = new PipelineSupervisor({
			pipelineBus: this.pipelineBus,
			timelineStore: this.timelineStore,
			calibrationWorker: this.calibrationWorker,
			stopGapRecovery: this.stopGapRecovery,
			translationWorker: this.translationWorker,
			workspaceAgent: this.workspaceAgent,
			getSessionEpoch: (mId) =>
				this.sessions.get(mId)?.sessionEpoch ??
				this.sessionLifecycle.getState(mId)?.sessionEpoch ??
				0,
			isLiveRecordingOrPaused: (mId) => this.sessions.has(mId),
		})
	}

	private markTranscriptActivity(session: ActiveSession): void {
		this.autoEndGuard.markTranscriptActivity(session.meetingId, {
			turnSeq: session.turnSeq,
		})
	}

	keepAliveMeeting(meetingId: string): boolean {
		const session = this.sessions.get(meetingId)
		if (!session || session.paused) return false
		return this.autoEndGuard.keepAlive(meetingId)
	}

	listActiveAutoEndPrompts(): Array<Extract<LiveWsEvent, { type: 'auto_end_prompt' }>> {
		return this.autoEndGuard.listActivePrompts()
	}

	private resolveEffectiveSpeaker(
		session: ActiveSession | undefined,
		track: AudioTrack,
		rawSpeaker: string,
		entities: readonly WorkspaceEntity[],
	): string {
		const cleanRaw = sanitizeSpeakerLabel(rawSpeaker)
		const cleanBase = cleanRaw.replace(/\s*\([^)]*\)\s*$/, '').trim()
		if (session) {
			const trackOverrides = session.speakerOverrides[track]
			const direct = trackOverrides.get(cleanRaw) ?? trackOverrides.get(cleanBase)
			if (direct) {
				return resolveTargetSpeakerDisplay(direct, entities)
			}
		}
		return formatSpeakerWithEntities(cleanRaw, entities)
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
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const cleanTarget = input.targetSpeaker.trim()
		if (!cleanTarget) {
			throw new Error('Target speaker is required')
		}

		const people = this.vault.listPeople()
		const explicitPerson = input.personId?.trim()
			? (this.vault.getPerson(input.personId.trim()) ?? null)
			: null
		const matchedPerson =
			explicitPerson ?? matchPersonInDirectory(cleanTarget, people, detail.attendees)

		let targetDisplay: string
		if (matchedPerson) {
			if (/^(?:我|Me)$/i.test(cleanTarget)) {
				targetDisplay = cleanTarget
			} else if (/^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(cleanTarget)) {
				targetDisplay = buildSpeakerDisplayForPerson(cleanTarget, matchedPerson.name)
			} else if (
				input.currentSpeaker?.trim() &&
				/^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\(|$)/i.test(input.currentSpeaker.trim())
			) {
				targetDisplay = buildSpeakerDisplayForPerson(input.currentSpeaker, matchedPerson.name)
			} else {
				targetDisplay = resolveTargetSpeakerDisplay(matchedPerson.name, detail.workspace.entities)
			}
		} else {
			targetDisplay = resolveTargetSpeakerDisplay(cleanTarget, detail.workspace.entities)
		}
		if (!targetDisplay) {
			throw new Error('Target speaker is required')
		}

		const session = this.sessions.get(meetingId)
		const effectiveScope =
			input.scope ??
			(input.turnId
				? 'single_turn'
				: input.applyToRecentRun === false
					? 'future_only'
					: session
						? 'recent_run'
						: 'all_matching')

		const explicitDisplay = input.currentSpeaker?.trim() || ''
		const explicitBase = explicitDisplay.replace(/\s*\([^)]*\)\s*$/, '').trim()
		const overrideKeysToUpdate = new Set<string>()
		if (session) {
			const trackOverrides = session.speakerOverrides[input.track]
			if (explicitDisplay) {
				// Prefer the active raw voice on THIS track when its rendered display matches explicitDisplay
				const lastRaw = session.lastRawSpeakerByTrack[input.track]?.trim() || ''
				const lastBase = lastRaw.replace(/\s*\([^)]*\)\s*$/, '').trim()
				const lastResolved = lastRaw
					? this.resolveEffectiveSpeaker(session, input.track, lastRaw, detail.workspace.entities)
					: ''
				const lastMatches =
					Boolean(lastRaw) &&
					(lastRaw === explicitDisplay ||
						lastBase === explicitBase ||
						lastResolved === explicitDisplay ||
						lastResolved === explicitBase)

				if (explicitBase && trackOverrides.has(explicitBase)) {
					overrideKeysToUpdate.add(explicitBase)
				} else if (lastMatches && effectiveScope !== 'all_matching') {
					overrideKeysToUpdate.add(lastRaw)
					if (lastBase) overrideKeysToUpdate.add(lastBase)
				} else {
					const matchedTrackKeys: string[] = []
					for (const [k, mapped] of trackOverrides.entries()) {
						const mappedResolved = resolveTargetSpeakerDisplay(mapped, detail.workspace.entities)
						if (
							mapped === explicitDisplay ||
							mapped === explicitBase ||
							mappedResolved === explicitDisplay ||
							mappedResolved === explicitBase
						) {
							matchedTrackKeys.push(k)
						}
					}
					if (matchedTrackKeys.length > 0) {
						if (effectiveScope === 'all_matching') {
							for (const k of matchedTrackKeys) overrideKeysToUpdate.add(k)
						} else {
							overrideKeysToUpdate.add(matchedTrackKeys[matchedTrackKeys.length - 1]!)
						}
					}
					if (lastMatches) {
						overrideKeysToUpdate.add(lastRaw)
						if (lastBase) overrideKeysToUpdate.add(lastBase)
					}
					if (overrideKeysToUpdate.size === 0 && explicitBase) {
						overrideKeysToUpdate.add(explicitBase)
					}
				}
			} else {
				const activeRaw =
					session.lastRawSpeakerByTrack[input.track]?.trim() ||
					(input.track === 'mic' ? '我' : '远端')
				const activeBase = activeRaw.replace(/\s*\([^)]*\)\s*$/, '').trim()
				if (activeRaw) overrideKeysToUpdate.add(activeRaw)
				if (activeBase) overrideKeysToUpdate.add(activeBase)
			}
		}

		let updatedCount = 0
		let touchedTail = effectiveScope === 'future_only' || effectiveScope === 'recent_run'

		if (effectiveScope !== 'future_only' && detail.turns.length > 0) {
			const nextTurns = [...detail.turns]
			const speakerUpdates: Array<{ id: string; speaker: string }> = []
			const lastTrackIdx = (() => {
				for (let i = nextTurns.length - 1; i >= 0; i--) {
					if (nextTurns[i]?.track === input.track) return i
				}
				return -1
			})()

			if (effectiveScope === 'single_turn' && input.turnId) {
				const idx = nextTurns.findIndex((t) => t.id === input.turnId)
				const turn = idx >= 0 ? nextTurns[idx] : undefined
				if (turn) {
					if (idx === lastTrackIdx) touchedTail = true
					if (turn.speaker !== targetDisplay) {
						nextTurns[idx] = { ...turn, speaker: targetDisplay }
						speakerUpdates.push({ id: turn.id, speaker: targetDisplay })
						updatedCount = 1
					}
				}
			} else if (effectiveScope === 'all_matching') {
				const matchSpeaker = input.currentSpeaker?.trim()
				for (let i = 0; i < nextTurns.length; i++) {
					const turn = nextTurns[i]
					if (!turn || turn.track !== input.track) continue
					if (matchSpeaker && turn.speaker !== matchSpeaker) continue
					if (i === lastTrackIdx) touchedTail = true
					if (turn.speaker !== targetDisplay) {
						nextTurns[i] = { ...turn, speaker: targetDisplay }
						speakerUpdates.push({ id: turn.id, speaker: targetDisplay })
						updatedCount += 1
					}
				}
			} else {
				const matchSpeaker = input.currentSpeaker?.trim()
				let targetOldSpeaker = matchSpeaker || ''
				for (let i = nextTurns.length - 1; i >= 0; i--) {
					const turn = nextTurns[i]
					if (!turn || turn.track !== input.track) continue
					if (!targetOldSpeaker) {
						targetOldSpeaker = turn.speaker
					}
					const turnBase = turn.speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
					const oldBase = targetOldSpeaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
					const sameRun =
						turn.speaker === targetOldSpeaker || (Boolean(oldBase) && turnBase === oldBase)
					if (!sameRun) break
					if (turn.speaker !== targetDisplay) {
						nextTurns[i] = { ...turn, speaker: targetDisplay }
						speakerUpdates.push({ id: turn.id, speaker: targetDisplay })
						updatedCount += 1
					}
				}
			}

			if (updatedCount > 0) {
				const persisted = this.timelineStore.commitTurnSpeakersBatch(meetingId, speakerUpdates, {
					deferDerived: Boolean(session && !session.paused),
					source: 'user',
					fenceReason: 'speaker_override',
				})
				this.emit({ type: 'transcript_updated', meetingId, turns: persisted })
			}
		}

		if (session && touchedTail) {
			const trackOverrides = session.speakerOverrides[input.track]
			for (const key of overrideKeysToUpdate) {
				trackOverrides.set(key, targetDisplay)
			}
		}

		if (matchedPerson) {
			this.vault.linkPersonToMeeting(meetingId, matchedPerson.id)
			this.refreshSessionHotwords(meetingId)
		}

		return {
			meeting: this.vault.getMeeting(meetingId) as MeetingDetail,
			updatedCount,
			targetSpeaker: targetDisplay,
			...(matchedPerson ? { matchedPerson } : {}),
		}
	}

	private computeCountdownSec(meetingId: string): number {
		const wsCountdown = this.workspaceAgent.computeCountdownSec(meetingId)
		return wsCountdown > 0 ? wsCountdown : Math.max(1, Math.round(this.periodicIntervalMs / 1000))
	}

	private emitTelemetry(input: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }): string {
		const id = input.id ?? `tel-${++this.telemetrySeq}`
		this.emit({
			type: 'telemetry_event',
			entry: {
				...input,
				id,
				at: new Date().toISOString(),
			},
		})
		return id
	}

	private recordUsage(input: UsageEventInput): void {
		if (input.meetingId && this.discarded.has(input.meetingId)) return
		const saved = this.vault.recordUsage(input)
		if (saved) {
			this.emit({ type: 'usage_updated', meetingId: saved.meetingId })
		}
	}

	isRecording(meetingId: string): boolean {
		const s = this.sessions.get(meetingId)
		return Boolean(s && !s.paused)
	}

	async startMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.startMeetingInner(meetingId))
	}

	private async startMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (this.regenerating.has(meetingId)) {
			throw new OpenPlatformConflictError(
				'NOTES_REGENERATION_IN_PROGRESS',
				'Cannot start recording while post-meeting notes are regenerating',
			)
		}
		const existingCapture = this.activeCaptures.get(meetingId)
		if (existingCapture?.phase === 'draining' || existingCapture?.phase === 'finalizing') {
			throw new OpenPlatformConflictError(
				'CAPTURE_FINALIZING',
				'Cannot start recording while previous capture is finalizing',
			)
		}
		this.discarded.delete(meetingId)
		const existing = this.sessions.get(meetingId)
		if (existing) {
			if (existing.paused) return this.resumeMeetingInner(meetingId)
			return detail
		}
		if (existingCapture?.phase === 'starting') {
			return detail
		}

		const captureToken = {
			generation: ++this.captureGenerationSeq,
			phase: 'starting' as 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing',
		}
		this.activeCaptures.set(meetingId, captureToken)

		let micWriter: IncrementalWavWriter | null = null
		let remoteWriter: IncrementalWavWriter | null = null
		let session!: ActiveSession
		try {
			const destinationPolicy = this.resolveEffectiveDestinationPolicy(meetingId)
			if (destinationPolicy === 'local_only') {
				// Stamp persisted local_only anchor in BOTH meeting_capture_journal & meeting metadata (fail-closed across restarts/sync)
				this.vault.stampMeetingLocalOnlyPolicy(meetingId)
				this.vault.recordCaptureJournalOutcome(meetingId, {
					track: detail.mode === 'mic' ? 'mic' : 'remote',
					region: 0,
					loSample: 0,
					hiSample: 0,
					windowHash: computeTimelineWindowHash({
						track: detail.mode === 'mic' ? 'mic' : 'remote',
						region: 0,
						loSample: 0,
						hiSample: 0,
						outcome: 'muted',
					}),
					outcome: 'muted',
					settledToSample: 0,
					destinationPolicy: 'local_only',
				})
			}

			this.getStt()
			const hotwords = this.buildMeetingHotwords(detail)
			const shouldAppendAudio =
				detail.status === 'completed' ||
				detail.status === 'paused' ||
				detail.durationSec > 0 ||
				detail.turns.length > 0
			micWriter =
				detail.mode === 'dual' || detail.mode === 'mic'
					? new IncrementalWavWriter(this.vault.audioPath(detail.dirName, 'mic'), 16000, 1, {
							append: shouldAppendAudio,
						})
					: null
			remoteWriter =
				detail.mode === 'dual' || detail.mode === 'remote'
					? new IncrementalWavWriter(this.vault.audioPath(detail.dirName, 'remote'), 16000, 1, {
							append: shouldAppendAudio,
						})
					: null

			const maxTurnSeq = Math.max(detail.turns.length, this.vault.getMaxTurnSeq(meetingId))
			const lastTurnEndMs = detail.turns.reduce((max, t) => Math.max(max, t.endMs), 0)
			const existingAudioMs = Math.max(micWriter?.durationMs ?? 0, remoteWriter?.durationMs ?? 0)
			const accumulatedMs = Math.max(detail.durationSec * 1000, existingAudioMs, lastTurnEndMs)

			const ltDefaults = this.getLiveTranslateDefaults?.()
			const ltSettings: LiveTranslateSettings = {
				enabledByDefault:
					destinationPolicy === 'cloud_allowed' && Boolean(ltDefaults?.enabledByDefault),
				baseUrl: ltDefaults?.baseUrl ?? '',
				apiKey: ltDefaults?.apiKey ?? '',
				profile: normalizeLiveTranslateProfile(ltDefaults?.profile, 'gemini-4-live-translate'),
				voiceName: normalizeLiveTranslateVoice(ltDefaults?.voiceName, 'Charon'),
				targetLanguage: normalizeLiveTranslateLanguage(ltDefaults?.targetLanguage, 'zh-CN'),
				sourceTrack: normalizeLiveTranslateSourceTrack(ltDefaults?.sourceTrack, 'remote'),
				outputRoute: normalizeLiveTranslateOutputRoute(ltDefaults?.outputRoute, 'auto'),
				volume: clampLiveTranslateVolume(ltDefaults?.volume, 1),
				useGlossary: ltDefaults?.useGlossary !== false,
			}
			const sessionEpoch = this.sessionLifecycle.allocateSessionEpoch()
			this.turnTracker.seedMeeting(meetingId, detail.translation, detail.turns)
			this.liveTranslate.initMeeting({
				meetingId,
				sessionEpoch,
				mode: detail.mode,
				destinationPolicy,
				settings: ltSettings,
				hotwords,
			})
			this.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.start',
				sessionEpoch,
				captureGeneration: captureToken.generation,
				region: Math.max(
					this.vault.getTrackNextRegion(meetingId, 'mic'),
					this.vault.getTrackNextRegion(meetingId, 'remote'),
				),
				mode: detail.mode,
				destinationPolicy,
			})

			const micInitialRegion = this.vault.getTrackNextRegion(meetingId, 'mic')
			const remoteInitialRegion = this.vault.getTrackNextRegion(meetingId, 'remote')
			const micReconciled = this.timelineStore.reconcileStartupTrackJournal({
				meetingId,
				track: 'mic',
				initialWavSamples: micWriter?.samplesWritten ?? 0,
				initialRegion: micInitialRegion,
				destinationPolicy,
			})
			const remoteReconciled = this.timelineStore.reconcileStartupTrackJournal({
				meetingId,
				track: 'remote',
				initialWavSamples: remoteWriter?.samplesWritten ?? 0,
				initialRegion: remoteInitialRegion,
				destinationPolicy,
			})

			const createdSession: ActiveSession = {
				meetingId,
				sessionEpoch,
				captureGeneration: captureToken.generation,
				destinationPolicy,
				mode: detail.mode,
				startedAtMs: this.clock.now(),
				accumulatedMs,
				paused: false,
				turnSeq: maxTurnSeq,
				dirtyTurnsSinceTick: 0,
				diarTrack: detail.mode === 'mic' ? 'mic' : 'remote',
				speakerOverrides: { mic: new Map(), remote: new Map() },
				lastRawSpeakerByTrack: {},
				lastRemoteInterim: null,
			}
			session = createdSession

			this.registerSessionTimelineHooks(createdSession, {
				mic: { region: micInitialRegion, watermark: micReconciled.settledThrough },
				remote: { region: remoteInitialRegion, watermark: remoteReconciled.settledThrough },
			})

			this.audioIngest.initMeeting({
				meetingId,
				sessionEpoch,
				captureGeneration: captureToken.generation,
				mode: detail.mode,
				destinationPolicy,
				writers: { mic: micWriter, remote: remoteWriter },
			})
			this.streamStt.initMeeting({
				meetingId,
				sessionEpoch,
				mode: detail.mode,
				destinationPolicy,
				hotwords,
				initialSamples: {
					mic: micWriter?.samplesWritten ?? 0,
					remote: remoteWriter?.samplesWritten ?? 0,
				},
			})
			this.diarizer.initMeeting({
				meetingId,
				sessionEpoch,
				mode: detail.mode,
				initialSamples: {
					mic: micWriter?.samplesWritten ?? 0,
					remote: remoteWriter?.samplesWritten ?? 0,
				},
			})
			this.trackAdmission.initMeeting({
				meetingId,
				sessionEpoch,
				captureGeneration: captureToken.generation,
				mode: detail.mode,
				destinationPolicy,
				initialWatermarks: {
					mic: {
						region: micInitialRegion,
						settledThrough: micReconciled.settledThrough,
						writtenThrough: micWriter?.samplesWritten ?? 0,
					},
					remote: {
						region: remoteInitialRegion,
						settledThrough: remoteReconciled.settledThrough,
						writtenThrough: remoteWriter?.samplesWritten ?? 0,
					},
				},
			})

			this.sessions.set(meetingId, createdSession)

			if (destinationPolicy === 'cloud_allowed') {
				await this.streamStt.attachStreamsForMode(meetingId, detail.mode, hotwords)
			} else {
				this.emitTelemetry({
					kind: 'batch',
					status: 'ok',
					label: '本地隐私模式已就绪',
					detail: '已禁止云端音频外发',
					meetingId,
				})
			}
		} catch (err) {
			this.timelineStore.unregisterMeetingCommitHooks(meetingId)
			await this.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], { flushUsage: false })
			await this.diarizer.flushAndClose(meetingId, { flushBeforeClose: false, flushUsage: false })
			this.audioIngest.closeAndRemoveMeeting(meetingId)
			this.sessionLifecycle.dispatch(meetingId, { type: 'cmd.discard' })
			this.sessions.delete(meetingId)
			if (this.activeCaptures.get(meetingId) === captureToken) {
				this.activeCaptures.delete(meetingId)
			}
			micWriter?.close()
			remoteWriter?.close()
			throw err
		}
		await this.diarizer.attachIfAvailable(meetingId, detail.mode)
		session.startedAtMs = this.clock.now()
		if (this.activeCaptures.get(meetingId) === captureToken) {
			captureToken.phase = 'recording'
		}

		const summary = this.vault.updateMeetingStatus(
			meetingId,
			{ status: 'live' },
			{ setNotesStale: true },
		)
		const resumedCapture = this.activeCaptures.get(meetingId)
		if (resumedCapture && resumedCapture.phase === 'starting') {
			resumedCapture.phase = 'recording'
		}
		this.finalizeFailed.delete(meetingId)
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		this.sessionLifecycle.dispatch(meetingId, { type: 'cmd.recording_ready' })
		void this.extractMeetingHotwords(meetingId).catch(() => {})
		this.emit({
			type: 'ai_status',
			meetingId,
			busy: false,
			label: '监听中',
			countdown: this.computeCountdownSec(meetingId),
		})

		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private resolveSessionTrackSpeaker(
		session: ActiveSession,
		track: AudioTrack,
		voice: string | null,
		speakerOverride?: string,
	): string {
		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const isRoomMic = track === 'mic' && session.mode === 'mic'
		const rawSpeaker =
			speakerOverride?.trim() ||
			voice?.trim() ||
			(isRoomMic ? ROOM_MIC_UNKNOWN_SPEAKER : track === 'mic' ? '我' : '远端')
		return this.resolveEffectiveSpeaker(session, track, rawSpeaker, liveCtx?.entities ?? [])
	}

	private isSessionEchoBlock(
		session: ActiveSession,
		track: AudioTrack,
		text: string,
		startMs: number,
		endMs: number,
	): boolean {
		if (session.mode !== 'dual' || track !== 'mic') return false
		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const recentRemoteTurns = liveCtx
			? liveCtx.recentFinalByTrack.remote.slice(-6).map((entry) => entry.turn)
			: []
		return isCrossTrackEcho(
			text,
			startMs,
			endMs,
			recentRemoteTurns,
			session.lastRemoteInterim ? { ...session.lastRemoteInterim, nowMs: Date.now() } : null,
		)
	}

	private registerSessionTimelineHooks(
		session: ActiveSession,
		initialWatermarks: Record<AudioTrack, { region: number; watermark: number }>,
	): void {
		const { meetingId } = session
		this.timelineStore.registerMeetingCommitHooks(
			meetingId,
			{
				getMode: () => session.mode,
				isFenceValid: (fence) => {
					if (this.discarded.has(meetingId)) return false
					if (this.sessions.get(meetingId) !== session) return false
					if (fence.sessionEpoch !== session.sessionEpoch) return false
					const lc = this.sessionLifecycle.getState(meetingId)
					const curGen = lc?.captureGeneration ?? session.captureGeneration
					if (fence.captureGeneration !== curGen) return false
					const curPhase = lc?.phase ?? 'completed'
					return fence.allowedPhases.includes(curPhase)
				},
				flushOppositeReadyTail: (oppositeTrack, beforeSample) => {
					this.trackAdmission.flushReadyTailForBarrier(meetingId, oppositeTrack, beforeSample)
				},
				resolveSpeaker: ({ track, voice, speakerOverride }) =>
					this.resolveSessionTrackSpeaker(session, track, voice, speakerOverride),
				isEchoBlock: ({ track, text, startMs, endMs }) =>
					this.isSessionEchoBlock(session, track, text, startMs, endMs),
				onRealtimeWindowCommitted: (settled) => {
					this.handleSettledRealtimeWindow(session, settled)
				},
			},
			initialWatermarks,
		)
	}

	ingestPcmFrame(meetingId: string, track: AudioTrack, pcm16: Int16Array): void {
		this.audioIngest.ingestPcmFrame(meetingId, track, pcm16)
	}

	private buildResidualInterimTurn(
		session: ActiveSession,
		track: AudioTrack,
		caption: LiveStageCaption | null,
		entities: readonly WorkspaceEntity[],
		fallback?: { speaker?: string; startMs?: number; endMs?: number },
	): TranscriptTurn | null {
		if (!caption || !caption.text.trim()) return null
		const startMs =
			caption.startMs === 0 && caption.endMs === 0 && fallback?.startMs !== undefined
				? Math.max(0, fallback.startMs)
				: caption.startMs
		const endMs =
			caption.startMs === 0 && caption.endMs === 0 && fallback?.endMs !== undefined
				? Math.max(startMs, fallback.endMs)
				: caption.endMs
		const tracker = this.diarizer.getTracker(session.meetingId, track)
		const liveDiarHint = tracker?.diarEnabled ? tracker.getCurrentSpeakerHint() : null
		const captionHint = caption.speakerHint?.trim() || ''
		const captionIsGeneric = /^(?:远端|remote|我|me|未识别|未知|unknown|未区分)$/i.test(captionHint)
		const baseSpeaker =
			(captionHint && !captionIsGeneric ? captionHint : null) ||
			liveDiarHint ||
			captionHint ||
			fallback?.speaker?.trim() ||
			(track === 'mic' ? '我' : '远端')
		session.lastRawSpeakerByTrack[track] = baseSpeaker
		const speaker = this.resolveEffectiveSpeaker(session, track, baseSpeaker, entities)
		return {
			id: `interim-${track}`,
			at: formatMsClock(startMs),
			track,
			speaker,
			text: caption.text,
			confirmedText: caption.confirmedText,
			hypothesisText: caption.hypothesisText,
			startMs,
			endMs,
			final: false,
		}
	}

	private emitLiveStageCaption(
		session: ActiveSession,
		track: AudioTrack,
		caption: LiveStageCaption | null,
		fallback?: { speaker?: string; startMs?: number; endMs?: number },
	): void {
		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const turn = this.buildResidualInterimTurn(session, track, caption, currentEntities, fallback)
		if (!turn) {
			if (track === 'remote') session.lastRemoteInterim = null
			return
		}
		if (track === 'remote') {
			session.lastRemoteInterim = { text: turn.text, updatedAtMs: Date.now() }
		} else if (session.mode === 'dual') {
			const recentRemoteTurns = liveCtx
				? liveCtx.recentFinalByTrack.remote.slice(-6).map((entry) => entry.turn)
				: []
			if (
				isCrossTrackEcho(
					turn.text,
					turn.startMs,
					turn.endMs,
					recentRemoteTurns,
					session.lastRemoteInterim ? { ...session.lastRemoteInterim, nowMs: Date.now() } : null,
				)
			) {
				return
			}
		}
		this.emit({
			type: 'transcript_interim',
			meetingId: session.meetingId,
			turn,
		})
	}

	private handleSettledRealtimeWindow(
		session: ActiveSession,
		settled: SettledRealtimeProposalResult,
	): void {
		if (this.discarded.has(session.meetingId)) return
		const { proposal, committedTurns, suppressedEchoTexts } = settled
		const track = proposal.fence.track

		if (proposal.committedDisplayText.length > 0) {
			this.streamStt.addOutputChars(session.meetingId, track, proposal.committedDisplayText.length)
		}

		for (const echoText of suppressedEchoTexts) {
			this.emitTelemetry({
				kind: 'stt',
				status: 'ok',
				label: '已抑制外放回声',
				detail: echoText.slice(0, 60),
				meetingId: session.meetingId,
			})
		}

		const stageCaption = this.liveStage.getSnapshot(session.meetingId, track)
		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const tailTurn = this.buildResidualInterimTurn(session, track, stageCaption, currentEntities)
		if (track === 'remote') {
			session.lastRemoteInterim = tailTurn ? { text: tailTurn.text, updatedAtMs: Date.now() } : null
		}

		if (committedTurns.length === 0) {
			if (stageCaption === null) {
				const detail = this.vault.getMeeting(session.meetingId)
				if (detail) {
					this.emit({
						type: 'transcript_updated',
						meetingId: session.meetingId,
						turns: detail.turns,
						tails: [{ track, turn: null }],
					})
				}
			}
			return
		}

		const lastTurn = committedTurns[committedTurns.length - 1]!
		session.lastRawSpeakerByTrack[track] = lastTurn.speaker
		session.turnSeq = Math.max(session.turnSeq, this.vault.getMaxTurnSeq(session.meetingId))

		const isPendingDraft =
			proposal.owner === 'realtime_take0' && proposal.calibrationStatus === 'pending'
		for (let idx = 0; idx < committedTurns.length; idx++) {
			const rawTurn = committedTurns[idx]!
			const needsImmediateTranslate =
				!isPendingDraft &&
				Boolean(
					liveCtx &&
					!rawTurn.translation &&
					shouldTranslateText(rawTurn.text, rawTurn.track, liveCtx.translation),
				)
			const turn: TranscriptTurn = isPendingDraft
				? { ...rawTurn, calibrationStatus: 'draft' }
				: needsImmediateTranslate
					? { ...rawTurn, calibrationStatus: 'translating' }
					: rawTurn.refined
						? { ...rawTurn, calibrationStatus: 'calibrated' }
						: rawTurn
			const isLast = idx === committedTurns.length - 1
			this.emit({
				type: 'transcript_committed',
				meetingId: session.meetingId,
				turn,
				...(isLast ? { tail: { track, turn: tailTurn } } : {}),
			})

			if (!isPendingDraft || !this.workspaceAgent.getState(session.meetingId)?.hasRunFirstTick) {
				session.dirtyTurnsSinceTick += 1
				this.workspaceAgent.notifyRealtimeTurnsAdmitted(session.meetingId, 1)
			}
		}
	}

	private resolveLiveTurnCalibrationStatus(
		meetingId: string,
		turn: TranscriptTurn,
		translation: TranslationSettings | null | undefined,
	): 'draft' | 'calibrating' | 'translating' | 'calibrated' {
		if (this.calibrationWorker.isCalibratingTurn(meetingId, turn.id)) return 'calibrating'
		if (this.calibrationWorker.hasPendingCalibrationTurn(meetingId, turn.id)) return 'draft'
		return this.turnTracker.resolveUiCalibrationStatus(meetingId, turn, translation)
	}

	private handleCalibratedBatchTurns(info: CalibrationCompletedInfo): void {
		const { meetingId, committed } = info
		if (this.discarded.has(meetingId)) return

		const detail = this.vault.getMeeting(meetingId)
		const translationSettings = detail?.translation ?? null

		if (committed.removedTurnIds.length > 0 && committed.allTurns.length > 0) {
			this.emit({
				type: 'transcript_updated',
				meetingId,
				turns: committed.allTurns.map((t) => ({
					...t,
					calibrationStatus: this.resolveLiveTurnCalibrationStatus(
						meetingId,
						t,
						translationSettings,
					),
				})),
			})
		} else {
			for (const turn of committed.updatedTurns) {
				this.emit({
					type: 'transcript_committed',
					meetingId,
					turn: {
						...turn,
						calibrationStatus: this.resolveLiveTurnCalibrationStatus(
							meetingId,
							turn,
							translationSettings,
						),
					},
				})
			}
		}

		const sess = this.sessions.get(meetingId)
		if (sess && committed.updatedTurns.length > 0) {
			sess.dirtyTurnsSinceTick += committed.updatedTurns.length
		}
	}

	async pauseMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.pauseMeetingInner(meetingId))
	}

	private async pauseMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const session = this.sessions.get(meetingId)
		if (session && !session.paused) {
			const sealingGen =
				this.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration
			session.paused = true
			session.accumulatedMs += this.clock.now() - session.startedAtMs

			// 1. Drain final STT/diar commits while closing epoch is still active BEFORE sealing region
			await this.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], { flushUsage: true })
			await this.diarizer.flushAndClose(meetingId, { flushBeforeClose: true, flushUsage: true })

			// 2. Enter Sealing under current captureGeneration -> TrackAdmissionFSM seals active tracks -> 0ms barrier flush
			this.sessionLifecycle.dispatch(meetingId, { type: 'cmd.begin_seal', target: 'paused' })
			this.timelineStore.flushRealtimeBarrier(meetingId)
			this.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.barrier_flushed',
				captureGeneration: sealingGen,
			})
			session.captureGeneration =
				this.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration
			const capture = this.activeCaptures.get(meetingId)
			if (capture) {
				capture.phase = 'paused'
				capture.generation = session.captureGeneration
			}

			this.diarizer.disableTrackDiarization(meetingId, 'mic')
			this.diarizer.disableTrackDiarization(meetingId, 'remote')

			if (session.lastRemoteInterim) {
				session.lastRemoteInterim = null
				const refreshed = this.vault.getMeeting(meetingId)
				if (refreshed) {
					this.emit({
						type: 'transcript_updated',
						meetingId,
						turns: refreshed.turns,
						tails: [
							{ track: 'mic', turn: null },
							{ track: 'remote', turn: null },
						],
					})
				}
			}

			// In local_only mode, let PipelineBus deliver gap.recorded and await loopback Kiwy recovery
			if (session.destinationPolicy === 'local_only') {
				await this.pipelineBus.waitForIdle()
				await this.stopGapRecovery.awaitActiveRun(meetingId)
			}
			this.vault.flushDerivedMeetingState(meetingId)
		}
		const micWriter = this.audioIngest.getWriter(meetingId, 'mic')
		const remoteWriter = this.audioIngest.getWriter(meetingId, 'remote')
		const audioMs = session
			? Math.max(micWriter?.durationMs ?? 0, remoteWriter?.durationMs ?? 0)
			: 0
		const durationSec = session
			? audioMs > 0
				? Math.max(detail.durationSec, Math.round(audioMs / 1000))
				: Math.max(detail.durationSec, Math.round(session.accumulatedMs / 1000))
			: detail.durationSec
		const summary = this.vault.updateMeetingStatus(meetingId, { status: 'paused', durationSec })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async resumeMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.resumeMeetingInner(meetingId))
	}

	private async resumeMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const session = this.sessions.get(meetingId)
		if (!session) {
			return this.startMeetingInner(meetingId)
		}
		if (session.paused) {
			session.paused = false
			const capture = this.activeCaptures.get(meetingId)
			if (capture) capture.phase = 'starting'
			session.destinationPolicy = this.resolveEffectiveDestinationPolicy(meetingId)
			session.mode = detail.mode
			session.diarTrack = detail.mode === 'mic' ? 'mic' : 'remote'
			session.startedAtMs = this.clock.now()
			this.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.resume_begin',
				mode: detail.mode,
				destinationPolicy: session.destinationPolicy,
			})
			const hotwords = this.buildMeetingHotwords(detail)
			if (session.destinationPolicy === 'cloud_allowed') {
				await this.streamStt.attachStreamsForMode(meetingId, detail.mode, hotwords)
			}
			await this.diarizer.attachIfAvailable(meetingId, detail.mode)
		}
		const summary = this.vault.updateMeetingStatus(
			meetingId,
			{ status: 'live' },
			{ setNotesStale: true },
		)
		const resumedCapture = this.activeCaptures.get(meetingId)
		if (resumedCapture && resumedCapture.phase === 'starting') {
			resumedCapture.phase = 'recording'
		}
		this.finalizeFailed.delete(meetingId)
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		this.sessionLifecycle.dispatch(meetingId, { type: 'cmd.recording_ready' })
		session.captureGeneration =
			this.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration
		if (resumedCapture) {
			resumedCapture.generation = session.captureGeneration
		}
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async setRecordingMode(meetingId: string, mode: RecordingMode): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.setRecordingModeInner(meetingId, mode))
	}

	private async setRecordingModeInner(
		meetingId: string,
		mode: RecordingMode,
	): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const prevMode = detail.mode
		if (prevMode === mode) return detail

		const summary = this.vault.updateMeetingStatus(meetingId, { mode })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })

		const session = this.sessions.get(meetingId)
		if (!session) {
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}

		session.mode = mode
		if (session.paused) {
			session.diarTrack = mode === 'mic' ? 'mic' : 'remote'
			this.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.set_mode_while_paused',
				mode,
			})
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}

		const stt = this.getStt()
		const wantMic = isTrackEnabledInMode(mode, 'mic')
		const wantRemote = isTrackEnabledInMode(mode, 'remote')
		const nextDiarTrack: AudioTrack = mode === 'mic' ? 'mic' : 'remote'
		const diarTrackChanging = session.diarTrack !== nextDiarTrack
		const prevDiarTrack = session.diarTrack

		// 1. Drain closing STT streams and closing diarizer FIRST while current epoch is active
		const closingTracks: AudioTrack[] = []
		if (!wantMic) closingTracks.push('mic')
		if (!wantRemote) closingTracks.push('remote')
		if (closingTracks.length > 0) {
			await this.streamStt.closeAndFlushTracks(meetingId, closingTracks, { flushUsage: true })
		}
		if (diarTrackChanging) {
			await this.diarizer.flushAndClose(meetingId, { flushBeforeClose: true, flushUsage: true })
		}

		// 2. Seal active tracks & flush 2.5s cross-track barrier BEFORE incrementing captureGeneration
		const sealingGen =
			this.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration
		this.sessionLifecycle.dispatch(meetingId, {
			type: 'cmd.begin_seal',
			target: 'mode_switch',
			nextMode: mode,
		})
		this.timelineStore.flushRealtimeBarrier(meetingId)
		this.sessionLifecycle.dispatch(meetingId, {
			type: 'cmd.barrier_flushed',
			captureGeneration: sealingGen,
		})
		session.captureGeneration =
			this.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration
		const activeCapture = this.activeCaptures.get(meetingId)
		if (activeCapture) {
			activeCapture.generation = session.captureGeneration
		}

		if (diarTrackChanging) {
			this.diarizer.disableTrackDiarization(meetingId, prevDiarTrack)
			session.diarTrack = nextDiarTrack
		}

		if (session.destinationPolicy === 'cloud_allowed') {
			if (wantMic) await this.streamStt.ensureTrackConnected(meetingId, 'mic')
			if (wantRemote) await this.streamStt.ensureTrackConnected(meetingId, 'remote')
		}

		if (diarTrackChanging) {
			await this.diarizer.attachIfAvailable(meetingId, mode)
		}

		if (session.destinationPolicy === 'local_only') {
			await this.pipelineBus.waitForIdle()
			await this.stopGapRecovery.awaitActiveRun(meetingId)
		}

		const modeLabel =
			mode === 'dual' ? 'Mix · mic + speaker' : mode === 'mic' ? 'Mic · 麦克风' : 'Speaker · 扬声器'
		this.emitTelemetry({
			kind: 'stt',
			status: 'ok',
			label: '已切换收音模式',
			detail: modeLabel,
			model: stt.id,
			meetingId,
		})

		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async endMeeting(
		meetingId: string,
		options?: { asyncFinalize?: boolean; acknowledgeUnresolved?: boolean },
	): Promise<MeetingDetail> {
		const existingCaptureNow = this.activeCaptures.get(meetingId)
		if (existingCaptureNow?.endPromise) {
			if (!options?.asyncFinalize) {
				await existingCaptureNow.endPromise
			}
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}
		const inflightNow = this.finalizing.get(meetingId)
		if (inflightNow) {
			if (!options?.asyncFinalize) {
				await inflightNow
			}
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}
		const { finalizeTask } = await this.runSerializedLifecycle(meetingId, () =>
			this.endMeetingBeginInner(meetingId, options),
		)
		if (!options?.asyncFinalize && finalizeTask) {
			await finalizeTask
		}
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private async endMeetingBeginInner(
		meetingId: string,
		options?: { asyncFinalize?: boolean; acknowledgeUnresolved?: boolean },
	): Promise<{ finalizeTask: Promise<void> | null }> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const existingCapture = this.activeCaptures.get(meetingId)
		if (existingCapture?.endPromise) {
			return { finalizeTask: existingCapture.endPromise.then(() => undefined) }
		}

		const inflight = this.finalizing.get(meetingId)
		if (inflight) {
			return { finalizeTask: inflight }
		}

		// Acquire or transition capture ownership synchronously BEFORE the first await
		const captureToken = existingCapture ?? {
			generation: ++this.captureGenerationSeq,
			phase: 'draining' as 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing',
		}
		captureToken.phase = 'draining'
		this.activeCaptures.set(meetingId, captureToken)

		let resolveEnd!: (value: MeetingDetail) => void
		let rejectEnd!: (err: unknown) => void
		const endPromise = new Promise<MeetingDetail>((resolve, reject) => {
			resolveEnd = resolve
			rejectEnd = reject
		})
		// Prevent unhandled rejection when caller passes asyncFinalize: true
		void endPromise.catch(() => {})
		captureToken.endPromise = endPromise

		const releaseCaptureIfOwned = () => {
			if (this.activeCaptures.get(meetingId) === captureToken) {
				this.activeCaptures.delete(meetingId)
			}
		}

		const session = this.sessions.get(meetingId)
		const hadDirtyTurns = Boolean(session && session.dirtyTurnsSinceTick > 0)
		let durationSec = detail.durationSec
		const effectivePolicy =
			session?.destinationPolicy ?? this.resolveEffectiveDestinationPolicy(meetingId)
		const hasLiveBatchCalibrator =
			this.resolveLiveBatchProvider(effectivePolicy, this.getStt()) !== null
		const skipLegacyEmptyRemoteRecovery =
			hasLiveBatchCalibrator ||
			(!session && this.vault.getCaptureJournalState(meetingId).hasAnyRecord)

		try {
			if (session) {
				const sealingGen =
					this.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration

				// 1. Drain final STT/diar commits while closing epoch is still active BEFORE sealing region
				await this.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], { flushUsage: true })
				await this.diarizer.flushAndClose(meetingId, { flushBeforeClose: true, flushUsage: true })

				// 2. Seal active tracks & flush 2.5s cross-track barrier under current captureGeneration
				this.sessionLifecycle.dispatch(meetingId, {
					type: 'cmd.begin_seal',
					target: 'draining',
				})
				this.timelineStore.flushRealtimeBarrier(meetingId)
				this.sessionLifecycle.dispatch(meetingId, {
					type: 'cmd.barrier_flushed',
					captureGeneration: sealingGen,
				})

				// 3. Cancel & join any in-flight live B1 calibration and await any local_only live recovery
				await this.calibrationWorker.cancelAndAwaitMeeting(meetingId)
				await this.stopGapRecovery.awaitActiveRun(meetingId)

				this.timelineStore.unregisterMeetingCommitHooks(meetingId)
				this.sessions.delete(meetingId)
				this.vault.flushDerivedMeetingState(meetingId)

				const wallMs = session.paused
					? session.accumulatedMs
					: session.accumulatedMs + (this.clock.now() - session.startedAtMs)
				const { maxDurationMs: audioMs } = this.audioIngest.closeAndRemoveMeeting(meetingId)
				this.vault.sealTrackAsset(meetingId, 'mic', this.vault.audioPath(detail.dirName, 'mic'))
				this.vault.sealTrackAsset(
					meetingId,
					'remote',
					this.vault.audioPath(detail.dirName, 'remote'),
				)
				durationSec =
					audioMs > 0
						? Math.max(1, Math.round(audioMs / 1000))
						: Math.max(detail.durationSec, 1, Math.round(wallMs / 1000))
			} else {
				const diskAudioMs = Math.max(
					readWavDurationMs(this.vault.audioPath(detail.dirName, 'mic')),
					detail.mode === 'dual' || detail.mode === 'remote'
						? readWavDurationMs(this.vault.audioPath(detail.dirName, 'remote'))
						: 0,
				)
				if (diskAudioMs > 0) {
					durationSec = Math.max(detail.durationSec, Math.round(diskAudioMs / 1000))
				}
			}
		} catch (err) {
			releaseCaptureIfOwned()
			rejectEnd(err)
			throw err
		}

		captureToken.phase = 'finalizing'
		const sealedSummary = this.vault.updateMeetingStatus(meetingId, {
			status: 'completed',
			durationSec,
		})
		if (sealedSummary) {
			this.emit({
				type: 'meeting_status',
				meeting: { ...sealedSummary, recordingActive: true },
			})
		}

		const endedEpoch =
			session?.sessionEpoch ?? this.sessionLifecycle.getState(meetingId)?.sessionEpoch ?? 0

		const finalizeTask = (async () => {
			if (options?.asyncFinalize) {
				await this.clock.yieldToMacrotask()
			}
			const isAborted = () =>
				this.discarded.has(meetingId) ||
				this.sessions.has(meetingId) ||
				this.activeCaptures.get(meetingId) !== captureToken
			let finalSummaryToEmit: MeetingSummary | null = null
			try {
				if (isAborted()) return
				if (!skipLegacyEmptyRemoteRecovery) {
					await this.recoverEmptyRemoteTranscriptIfAvailable(meetingId, captureToken.generation)
				}
				if (isAborted()) return

				if (endedEpoch > 0) {
					this.sessionLifecycle.dispatch(meetingId, {
						type: 'cmd.calibration_drained',
						sessionEpoch: endedEpoch,
					})
				}

				await this.stopGapRecovery.runStopRecoveryAndWait(meetingId, endedEpoch)
				if (isAborted()) return

				await this.workspaceAgent.requestFinalNotesAndWait(meetingId, {
					acknowledgeUnresolved: options?.acknowledgeUnresolved,
					durationSec,
					hadDirtyTurns,
				})
				if (isAborted()) return

				finalSummaryToEmit = this.vault.updateMeetingStatus(meetingId, {
					status: 'completed',
					durationSec,
				})
				if (endedEpoch > 0) {
					this.sessionLifecycle.dispatch(meetingId, {
						type: 'cmd.enter_finalizing',
						sessionEpoch: endedEpoch,
					})
					this.sessionLifecycle.dispatch(meetingId, {
						type: 'cmd.complete',
						sessionEpoch: endedEpoch,
					})
				} else {
					this.paralinguisticsWorker.sweepPostMeeting(meetingId, 0)
				}
				await this.pipelineBus.waitForIdle()
			} catch (err) {
				this.finalizeFailed.add(meetingId)
				rejectEnd(err)
				throw err
			} finally {
				this.finalizing.delete(meetingId)
				releaseCaptureIfOwned()
				const emittedSummary = finalSummaryToEmit ?? this.vault.getMeetingSummary(meetingId)
				if (emittedSummary && !this.discarded.has(meetingId)) {
					this.emit({
						type: 'meeting_status',
						meeting: { ...emittedSummary, recordingActive: this.isRecordingActive(meetingId) },
					})
				}
			}
			const finished = this.vault.getMeeting(meetingId)
			if (finished) {
				resolveEnd(finished)
			}
		})()

		this.finalizing.set(meetingId, finalizeTask)
		if (options?.asyncFinalize) {
			void finalizeTask.catch(() => {})
		}
		return { finalizeTask }
	}

	private invalidateMeetingLanes(meetingId: string): void {
		this.discarded.add(meetingId)
		this.sessionLifecycle.dispatch(meetingId, { type: 'cmd.discard' })
		this.translationWorker.abortMeeting(meetingId)
		this.paralinguisticsWorker.abortMeeting(meetingId)
		this.autoEndGuard.clearMeeting(meetingId)
		this.turnTracker.clearMeeting(meetingId)
	}

	async discardMeeting(meetingId: string): Promise<void> {
		return this.runSerializedLifecycle(meetingId, () => this.discardMeetingInner(meetingId))
	}

	private async discardMeetingInner(meetingId: string): Promise<void> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status === 'completed') {
			throw new Error('Completed meeting is sealed and cannot be discarded')
		}

		this.invalidateMeetingLanes(meetingId)

		const session = this.sessions.get(meetingId)
		if (session) {
			await this.calibrationWorker.cancelAndAwaitMeeting(meetingId)
			this.timelineStore.unregisterMeetingCommitHooks(meetingId)
			this.sessions.delete(meetingId)
			await this.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], { flushUsage: false })
			await this.diarizer.flushAndClose(meetingId, { flushBeforeClose: false, flushUsage: false })
			this.audioIngest.closeAndRemoveMeeting(meetingId)
		}

		this.vault.deleteMeeting(meetingId)
		this.activeCaptures.delete(meetingId)
		this.emit({ type: 'meeting_deleted', meetingId })
	}

	async deleteMeeting(meetingId: string): Promise<void> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status !== 'completed') {
			await this.discardMeeting(meetingId)
			return
		}

		this.invalidateMeetingLanes(meetingId)

		this.vault.deleteMeeting(meetingId)
		this.activeCaptures.delete(meetingId)
		this.emit({ type: 'meeting_deleted', meetingId })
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
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async previewLocalizedAsrTake(
		meetingId: string,
		turnId: string,
	): Promise<
		| {
				ok: true
				previewId: string
				meetingId: string
				turnId: string
				expectedRevision: number
				originalText: string
				previewText: string
		  }
		| {
				ok: false
				error:
					| Extract<LocalizedAsrTakeResult, { ok: false }>['error']
					| 'MEETING_NOT_FOUND'
					| 'RECORDING_ACTIVE'
					| 'STT_UNAVAILABLE'
		  }
	> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return { ok: false, error: 'MEETING_NOT_FOUND' }
		if (this.isRecordingActive(meetingId)) return { ok: false, error: 'RECORDING_ACTIVE' }

		const expectedRevision = detail.transcriptRevision ?? 0
		const timeline = this.vault.loadMeetingTimeline(meetingId)
		const fencedTurnIds = this.vault.getFencedTurnIds(meetingId)
		const targetTurn = detail.turns.find((t) => t.id === turnId)
		if (!targetTurn) return { ok: false, error: 'ROW_NOT_FOUND' }

		const isLocalProviderId = (id: string) =>
			id === 'kiwy-batch-stt' || id === 'kiwy' || id === 'kiwy-batch'
		const targetLoSample = Math.max(0, Math.round((targetTurn.startMs / 1000) * 16_000))
		const targetHiSample = Math.max(
			targetLoSample + 1,
			Math.round((targetTurn.endMs / 1000) * 16_000),
		)
		const cloudAllowedForTurn = this.vault.isCloudAudioAllowedForMeeting(meetingId, {
			track: targetTurn.track,
			loSample: targetLoSample,
			hiSample: targetHiSample,
			requirePositiveJournal: true,
		})
		const hotwords = this.buildMeetingHotwords(detail)
		const transcribeClip = this.transcribeRepairClip
			? async (req: { wavBuffer: Buffer; clipLo: number; clipHi: number }) => {
					const res = await this.transcribeRepairClip?.({ ...req, hotwords })
					if (!res) throw new Error('transcribeRepairClip unavailable')
					return res
				}
			: (() => {
					const stt = this.getBatchStt?.() ?? this.getStt()
					if (!stt?.transcribeFile) return null
					if (!cloudAllowedForTurn && !isLocalProviderId(stt.id)) return null
					const transcribeFile = stt.transcribeFile.bind(stt)
					return async (req: { wavBuffer: Buffer; clipLo: number; clipHi: number }) => {
						if (
							!isLocalProviderId(stt.id) &&
							!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
								track: targetTurn.track,
								loSample: req.clipLo,
								hiSample: req.clipHi,
								requirePositiveJournal: true,
							})
						) {
							throw new Error('CLOUD_AUDIO_DENIED')
						}
						const tmpPath = join(tmpdir(), `roso-take-${randomUUID()}.wav`)
						writeFileSync(tmpPath, req.wavBuffer)
						try {
							const phrases = await transcribeFile({ wavPath: tmpPath, hotwords })
							return {
								text: phrases
									.map((p) => p.text.trim())
									.filter(Boolean)
									.join(' '),
								model: stt.modelName ?? stt.id,
							}
						} finally {
							try {
								unlinkSync(tmpPath)
							} catch {
								// Ignore temp cleanup failure
							}
						}
					}
				})()

		if (!transcribeClip) return { ok: false, error: 'STT_UNAVAILABLE' }

		let result: LocalizedAsrTakeResult
		try {
			result = await buildLocalizedAsrTake({
				turnId,
				blocks: timeline.blocks,
				clips: timeline.clips,
				fencedTurnIds,
				wavPath: this.vault.audioPath(detail.dirName, targetTurn.track),
				transcribeClip,
			})
		} catch {
			return { ok: false, error: 'STT_UNAVAILABLE' }
		}
		if (!result.ok) return result

		const nowMs = Date.now()
		for (const [key, entry] of this.takePreviews) {
			if (nowMs - entry.createdAtMs > 10 * 60_000) this.takePreviews.delete(key)
		}
		while (this.takePreviews.size >= 32) {
			const oldest = this.takePreviews.keys().next().value
			if (!oldest) break
			this.takePreviews.delete(oldest)
		}

		const previewId = `take-${randomUUID()}`
		this.takePreviews.set(previewId, {
			previewId,
			meetingId,
			turnId,
			expectedRevision,
			originalText: result.originalText,
			previewText: result.previewText,
			clip: result.clip,
			createdAtMs: nowMs,
		})
		return {
			ok: true,
			previewId,
			meetingId,
			turnId,
			expectedRevision,
			originalText: result.originalText,
			previewText: result.previewText,
		}
	}

	async applyLocalizedAsrTake(
		meetingId: string,
		input: { previewId: string; expectedRevision: number; turnId?: string },
	): Promise<{
		ok: true
		meetingId: string
		turnId: string
		revision: number
		turns: TranscriptTurn[]
	}> {
		const preview = this.takePreviews.get(input.previewId)
		if (
			!preview ||
			preview.meetingId !== meetingId ||
			(input.turnId !== undefined && preview.turnId !== input.turnId) ||
			Date.now() - preview.createdAtMs > 10 * 60_000
		) {
			if (preview) this.takePreviews.delete(input.previewId)
			throw new OpenPlatformNotFoundError(
				'TAKE_PREVIEW_NOT_FOUND',
				`Localized re-ASR preview not found or expired: ${input.previewId}`,
			)
		}
		if (input.expectedRevision !== preview.expectedRevision) {
			throw new OpenPlatformConflictError(
				'STALE_REVISION',
				`Expected revision ${input.expectedRevision} does not match preview revision ${preview.expectedRevision}`,
			)
		}

		return this.runWithWriteLock(meetingId, () => {
			if (this.isRecordingActive(meetingId)) {
				throw new OpenPlatformConflictError(
					'RECORDING_ACTIVE',
					'Cannot apply localized ASR take while recording is active',
				)
			}
			const latest = this.vault.getMeeting(meetingId)
			if (!latest) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			const entities = latest.workspace.entities
			const edited = this.vault.applyTimelineClipEdits(meetingId, {
				upserts: [preview.clip],
				source: 'user',
				enforceFences: true,
				expectedRevision: input.expectedRevision,
				rewindProgress: true,
				resolveSpeaker: ({ track, voice, speakerOverride }) => {
					if (speakerOverride?.trim()) return speakerOverride.trim()
					const base = voice?.trim() || (track === 'mic' ? '我' : '远端')
					return formatSpeakerWithEntities(base, entities)
				},
			})
			if (!edited) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			this.takePreviews.delete(input.previewId)
			this.timelineStore.publishTurnFenced({
				meetingId,
				turnIds: [preview.turnId],
				reason: 'user_edit',
			})
			this.emit({ type: 'transcript_updated', meetingId, turns: edited.turns })
			return {
				ok: true as const,
				meetingId,
				turnId: preview.turnId,
				revision: edited.revision,
				turns: edited.turns,
			}
		})
	}

	private async recoverEmptyRemoteTranscriptIfAvailable(
		meetingId: string,
		captureGen?: number,
	): Promise<void> {
		const stt = this.getBatchStt?.() ?? this.getStt()
		if (!stt.transcribeFile) return
		const isLocalProviderId = (id: string) =>
			id === 'kiwy-batch-stt' || id === 'kiwy' || id === 'kiwy-batch'
		const detail = this.vault.getMeeting(meetingId)
		if (!detail || (detail.mode !== 'dual' && detail.mode !== 'remote')) return
		if (detail.turns.some((t) => t.track === 'remote')) return
		const beforeTranscriptRev = detail.transcriptRevision ?? 0

		const remoteWav = this.vault.audioPath(detail.dirName, 'remote')
		if (!existsSync(remoteWav)) return
		const wavSize = statSync(remoteWav).size
		if (wavSize <= 1600) return
		const wavSamples = Math.max(0, Math.floor((wavSize - 44) / 2))
		if (
			!isLocalProviderId(stt.id) &&
			!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
				track: 'remote',
				wavSamples,
				requirePositiveJournal: true,
				allowUnresolvedRecovery: true,
			})
		) {
			return
		}
		if (wavSize > 25 * 1024 * 1024) {
			this.emitTelemetry({
				kind: 'stt',
				status: 'fallback',
				label: '跳过远端空稿恢复',
				detail: `远端音频 ${(wavSize / (1024 * 1024)).toFixed(1)} MB 超出单次直传上限`,
				model: stt.id,
				meetingId,
			})
			return
		}

		const telemetryId = this.emitTelemetry({
			kind: 'stt',
			status: 'running',
			label: '远端逐字稿恢复中…',
			model: stt.id,
			meetingId,
		})
		const t0 = performance.now()
		const audioMs = readWavDurationMs(remoteWav)
		try {
			const phrases = await stt.transcribeFile({
				wavPath: remoteWav,
				hotwords: this.buildMeetingHotwords(detail),
			})
			const latencyMs = Math.round(performance.now() - t0)
			const outputChars = phrases.reduce((sum, p) => sum + p.text.length, 0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'ok',
				label: '远端逐字稿已恢复',
				detail: `${phrases.length} 段`,
				model: stt.id,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'stt_batch',
				operation: 'recover_empty_remote',
				provider: stt.id,
				model: stt.modelName ?? stt.id,
				status: 'ok',
				requestCount: 1,
				outputChars,
				audioMs,
				inputBytes: wavSize,
				latencyMs,
			})
			if (phrases.length === 0) return

			await this.runWithWriteLock(meetingId, () => {
				if (this.discarded.has(meetingId)) return
				if (
					captureGen !== undefined &&
					this.activeCaptures.get(meetingId)?.generation !== captureGen
				) {
					return
				}
				const latest = this.vault.getMeeting(meetingId)
				if (!latest || (latest.transcriptRevision ?? 0) !== beforeTranscriptRev) return
				if (latest.turns.some((t) => t.track === 'remote')) return

				const defaultRemoteSpeaker = formatSpeakerWithEntities('远端', latest.workspace.entities)
				let nextBlockSeq = this.vault.getMaxMediaBlockSeq(meetingId)
				let nextPiece = this.vault.getTrackNextPieceIndex(meetingId, 'remote')
				const nextRegion = this.vault.getTrackNextRegion(meetingId, 'remote')
				const batchRunId = Date.now().toString(36)
				const batchEntries: Array<{
					block: MediaBlock
					autoPlan: CutPlan
					diarSnapshot: null
					projectedTurns: TranscriptTurn[]
				}> = []

				for (let idx = 0; idx < phrases.length; idx++) {
					const p = phrases[idx]!
					if (!p.text.trim()) continue
					const pieces = tokenizeLosslessPieces(p.text)
					if (pieces.length === 0) continue
					nextBlockSeq += 1
					const startMs = Math.max(0, p.offsetMs)
					const endMs = startMs + Math.max(1, p.durationMs)
					const lo = msToSamples(startMs)
					const hi = Math.max(lo + 1, msToSamples(endMs))
					const est: SampleSpan[] = estimatePieceSpans(pieces, [], [lo, hi])
					const block: MediaBlock = {
						track: 'remote',
						seq: nextBlockSeq,
						region: nextRegion,
						first: nextPiece,
						pcm: [lo, hi],
						pieces,
						est,
					}
					const turnId = `t-rec-${batchRunId}-${idx + 1}`
					const autoPlan: CutPlan = {
						base: [nextPiece, nextPiece + pieces.length],
						starts: [
							{
								id: turnId,
								at: nextPiece,
								voice: null,
								...(defaultRemoteSpeaker !== '远端'
									? { speakerOverride: defaultRemoteSpeaker }
									: {}),
								confidence: 0,
								flags: ['uncovered'],
							},
						],
					}
					nextPiece += pieces.length
					const turn: TranscriptTurn = {
						id: turnId,
						at: formatMsClock(startMs),
						track: 'remote',
						speaker: defaultRemoteSpeaker,
						text: p.text.trim(),
						startMs,
						endMs,
						final: true,
					}
					batchEntries.push({
						block,
						autoPlan,
						diarSnapshot: null,
						projectedTurns: [turn],
					})
				}
				if (batchEntries.length > 0) {
					this.vault.admitLiveBlocksBatch(meetingId, batchEntries)
				}
				const refreshed = this.vault.getMeeting(meetingId)
				if (refreshed) {
					this.emit({ type: 'transcript_updated', meetingId, turns: refreshed.turns })
				}
			})
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'fallback',
				label: '保留现有逐字稿',
				detail: err instanceof Error ? err.message : undefined,
				model: stt.id,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'stt_batch',
				operation: 'recover_empty_remote',
				provider: stt.id,
				model: stt.modelName ?? stt.id,
				status: 'fallback',
				requestCount: 1,
				audioMs,
				inputBytes: wavSize,
				latencyMs,
			})
		}
	}

	updateMeetingMeta(
		meetingId: string,
		patch: { seriesId?: string | null; tagIds?: string[] },
	): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const summary = this.vault.updateMeetingMeta(meetingId, patch)
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private synthesizePostMeetingNotes(detail: MeetingDetail, focus?: string) {
		return this.workspaceAgent.synthesizePostMeetingNotes(detail, focus)
	}

	setTranslation(meetingId: string, patch: Partial<TranslationSettings>): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const prevSettings = detail.translation
		const next: TranslationSettings = {
			...prevSettings,
			...patch,
		}
		const summary = this.vault.updateMeetingStatus(meetingId, { translation: next })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })

		this.sessionLifecycle.dispatch(meetingId, {
			type: 'cmd.toggle_translation',
			settings: next,
			prevSettings,
		})
		return this.vault.getMeeting(meetingId) ?? detail
	}

	async toggleActionItem(meetingId: string, actionId: string): Promise<MeetingDetail> {
		const res = await this.runWithWriteLock(meetingId, () => {
			const detail = this.vault.getMeeting(meetingId)
			if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
			const existing =
				detail.notes.actions.find((a) => a.id === actionId) ??
				detail.workspace.executiveSummary.actions.find((a) => a.id === actionId)
			if (!existing) {
				return {
					changed: false,
					workspaceUpdated: false,
					notesUpdated: false,
					meeting: detail,
				}
			}
			return this.vault.setActionItemStatus(meetingId, actionId, !existing.done)
		})
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.emit({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: res.meeting.notes,
					...(res.meeting.notesRevision !== undefined
						? { notesRevision: res.meeting.notesRevision }
						: {}),
				})
			}
		}
		return res.meeting
	}

	async setActionItemStatus(
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	): Promise<{
		changed: boolean
		workspaceUpdated: boolean
		notesUpdated: boolean
		meeting: MeetingDetail
	}> {
		const res = await this.runWithWriteLock(meetingId, () =>
			this.vault.setActionItemStatus(meetingId, actionId, input),
		)
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.emit({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: res.meeting.notes,
					...(res.meeting.notesRevision !== undefined
						? { notesRevision: res.meeting.notesRevision }
						: {}),
				})
			}
		}
		return res
	}

	async batchSetActionItemsStatus(
		meetingId: string,
		patch: BatchActionStatusPatch,
	): Promise<{
		changed: boolean
		updatedCount: number
		workspaceUpdated: boolean
		notesUpdated: boolean
		meeting: MeetingDetail
	}> {
		const res = await this.runWithWriteLock(meetingId, () =>
			this.vault.batchSetActionItemsStatus(meetingId, patch),
		)
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.emit({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: res.meeting.notes,
					...(res.meeting.notesRevision !== undefined
						? { notesRevision: res.meeting.notesRevision }
						: {}),
				})
			}
		}
		return res
	}

	async submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation> {
		const detail = this.vault.getMeeting(input.meetingId)
		if (!detail) throw new Error(`Meeting not found: ${input.meetingId}`)

		const annotation: UserAnnotation = {
			id: `ann-${this.clock.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			meetingId: input.meetingId,
			scope: input.scope,
			targetId: input.targetId || 'summary',
			quote: input.quote.trim(),
			note: input.note.trim(),
			status: 'pending',
			createdAt: new Date(this.clock.now()).toISOString(),
		}
		this.workspaceAgent.enqueueAnnotation(input.meetingId, annotation, true)
		this.timelineStore.submitAnnotation(input.meetingId, annotation)
		this.emit({ type: 'annotation_updated', meetingId: input.meetingId, annotation })
		return annotation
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

	private emitTaxonomyChanges(signal: TaxonomyChangeSignal): void {
		if (signal.tagsChanged) {
			this.emit({ type: 'tags_updated', tags: this.vault.listTags() })
		}
		if (signal.seriesChanged) {
			this.emit({ type: 'series_updated', series: this.vault.listSeries() })
		}
		for (const mid of signal.updatedMeetingIds ?? []) {
			const summary = this.vault.getMeetingSummary(mid)
			if (summary) {
				this.emit({ type: 'meeting_status', meeting: summary })
			}
		}
	}

	async askCopilot(
		meetingId: string,
		question: string,
		history?: readonly CopilotHistoryMessage[],
	): Promise<string> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const telemetryId = this.emitTelemetry({
			kind: 'copilot',
			status: 'running',
			label: 'Rosō AI 思考中…',
			meetingId,
		})
		const t0 = performance.now()
		const locale = this.getLocale()
		const llm = this.getLlm()
		const systemPrompt =
			locale === 'en'
				? [
						'You are Rosō meeting copilot and review editor.',
						'Answer concisely in English grounded ONLY in the provided pre-meeting materials, meeting workspace, post-meeting notes, attached docs, and transcript.',
						'CRITICAL ASSET-SYNC RULE: Whenever the user points out ANY error (ASR/spelling mistake, wrong term/name, wrong transcript wording, wrong speaker attribution, inaccurate summary/decision/action/risk in notes, wrong workspace node/entity, wrong meeting title/description/tags/series, or an error in an attached doc) or asks you to revise/correct anything, you MUST immediately call the provided mutation tools to synchronize ALL affected assets—NEVER just acknowledge the error in text without updating the stored assets:',
						'- For spelling/term/name mistakes (e.g. "Exa should be Aether", "Lyft -> LIFT"): call replace_term_globally(wrong, right) (which propagates across transcript, workspace, post-meeting notes, attached docs, title/description, glossary & hotwords) and upsert_entity(propagate=true) if needed.',
						'- For a specific transcript turn error: call update_transcript_turn(turnId, ...) AND update affected notes/workspace blocks.',
						'- For wrong speaker attribution: call reassign_turn_speakers(...) AND fix affected owners/mentions in notes/workspace.',
						'- For post-meeting notes errors (overview, decisions, actions, risks): call update_post_meeting_notes(...) (which keeps notes.md and workspace executiveSummary in sync) AND fix any corresponding workspace timeline block.',
						'- For attached meeting doc errors: inspect via read_meeting_doc(slug) and patch via update_meeting_doc(slug, ...).',
						'- For tags/series changes: call the taxonomy tools.',
						'After executing mutation tools, clearly report in your reply which assets were synchronized.',
					].join('\n')
				: [
						'You are Rosō meeting copilot and review editor.',
						'Answer concisely in Chinese (keeping English technical terms/proper nouns verbatim) grounded ONLY in the provided pre-meeting materials, meeting workspace, post-meeting notes, attached docs, and transcript.',
						'CRITICAL ASSET-SYNC RULE: 只要用户指出任何错误（ASR 拼写错误、专有名词/人名错误、某条逐字稿识别有误、说话人归属错误、终版纪要摘要/结论/待办/风险错误、工作区节点/实体错误、会议标题/简介/标签/系列错误，或会议文档资产错误）或要求修订，你必须立即调用工具把修正同步写入所有受影响的会议资产——绝不能只在聊天里口头致歉或口头更正而不落盘：',
						'- 专有名词/拼写错误（如 “Exa 错了，应该是 Aether”、“Lyft -> LIFT”）：调用 replace_term_globally(wrong, right)（自动同步修改逐字稿、终版纪要 notes.md、工作区、实体别名、会议文档、标题/简介、术语表与热词），必要时再配合 upsert_entity(propagate=true)。',
						'- 单条逐字稿措辞/译文错误：调用 update_transcript_turn(turnId, ...)，并同步修正引用了该句的终版纪要或工作区块。',
						'- 说话人归属错误：调用 reassign_turn_speakers(...)，并同步修正纪要/待办中对应的责任人。',
						'- 终版纪要（概述、结论、待办、风险）错误：调用 update_post_meeting_notes(...)（自动同步 notes.md 与工作区执行摘要），并按需同步修改对应的工作区节点块。',
						'- 会议扩展文档（docs）错误：先 read_meeting_doc(slug) 核对，再 update_meeting_doc(slug, ...) 落盘。',
						'- 标签/系列调整：调用分类管理工具。',
						'若用户只是纯问答，则直接回答，不要做无关修改。完成修改后，在回复中简明列出已同步更新的资产（如逐字稿、终版纪要、工作区、文档、实体、术语表等）。',
					].join('\n')

		const brief = this.getPreMeetingBrief(detail, 3200)
		const allTags = this.vault.listTags()
		const allSeries = this.vault.listSeries()
		const peopleDirectory = this.vault.listPeople()
		const meetingDocs = this.vault.listMeetingDocs(meetingId)
		const startWorkspaceRev = detail.workspace.revision
		const startNotesRev = detail.notesRevision ?? 0
		const startTitle = detail.title
		const startDescription = detail.description ?? ''
		const startSeriesId = detail.seriesId ?? null
		const startTagIdsKey = [...detail.tagIds].sort().join(',')

		const tagNameById = new Map(allTags.map((t) => [t.id, t.name]))
		const currentTagNames = detail.tagIds
			.map((id) => tagNameById.get(id))
			.filter((v): v is string => Boolean(v))

		const cleanHistory = (history ?? [])
			.filter(
				(m): m is CopilotHistoryMessage =>
					(m.role === 'user' || m.role === 'ai') &&
					typeof m.text === 'string' &&
					m.text.trim().length > 0,
			)
			.slice(-10)

		const outline = buildWorkspaceOutline(detail.workspace)
		const userPrompt = [
			`Meeting: ${detail.title} (${detail.scene}) [id=${detail.id}] [status=${detail.status}]`,
			`Current Series: ${detail.seriesName || '(none)'}`,
			`Current Tags: ${currentTagNames.length > 0 ? currentTagNames.join(', ') : '(none)'}`,
			`Available Tags: ${JSON.stringify(allTags.map((t) => ({ id: t.id, name: t.name })))}`,
			`Available Series: ${JSON.stringify(allSeries.map((s) => ({ id: s.id, name: s.name })))}`,
			...(detail.description ? [`Description: ${detail.description}`] : []),
			...(detail.agenda ? [`Agenda: ${detail.agenda}`] : []),
			...(brief.attendeesBlock ? [`Pre-Meeting Attendees:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`Pre-Meeting Context:\n${brief.contextBlock}`] : []),
			...(meetingDocs.length > 0
				? [
						`Meeting Docs: ${JSON.stringify(meetingDocs.map((d) => ({ slug: d.slug, kind: d.kind, title: d.title })))}`,
					]
				: []),
			`Workspace Outline: ${JSON.stringify(outline)}`,
			`Entities: ${JSON.stringify(detail.workspace.entities)}`,
			`Executive Summary: ${JSON.stringify(detail.workspace.executiveSummary)}`,
			`Post-Meeting Notes: ${JSON.stringify(detail.notes)}`,
			`Transcript:\n${compactTurnsForPrompt(detail.turns)}`,
			...(cleanHistory.length > 0
				? [
						`Recent Conversation:\n${cleanHistory
							.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.slice(0, 1200)}`)
							.join('\n')}`,
					]
				: []),
			`Question: ${question.trim()}`,
		].join('\n\n')

		// Stage all asset mutations in memory outside the write lock (same CAS discipline as runWorkspaceJob)
		const workspace = structuredClone(detail.workspace)
		const notes = structuredClone(detail.notes)
		const stagedTurns = structuredClone(detail.turns)
		const snapshotTurnsById = new Map(detail.turns.map((t) => [t.id, t] as const))
		const stagedDocsBySlug = new Map(meetingDocs.map((d) => [d.slug, structuredClone(d)] as const))
		const dirtyDocSlugs = new Set<string>()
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
		let workspaceTouched = false
		let notesTouched = false
		let lastWorkspaceFocusId: string | undefined
		let lastWorkspaceToolLabel: string | undefined
		let taxonomyTouched = false

		const propagateTermAcrossDocsAndMeta = (oldNames: readonly string[], right: string) => {
			let docsUpdated = 0
			for (const [slug, doc] of stagedDocsBySlug) {
				const nextTitle = replaceTermsInText(doc.title, oldNames, right)
				const nextContent = replaceTermsInText(doc.content, oldNames, right)
				if (nextTitle !== doc.title || nextContent !== doc.content) {
					doc.title = nextTitle
					doc.content = nextContent
					dirtyDocSlugs.add(slug)
					docsUpdated += 1
				}
			}
			const curTitle = stagedMetaPatch?.title ?? detail.title
			const nextTitle = replaceTermsInText(curTitle, oldNames, right)
			const curDesc = stagedMetaPatch?.description ?? detail.description
			const nextDesc = replaceTermsInText(curDesc, oldNames, right)
			let metaUpdated = false
			if (nextTitle !== curTitle || nextDesc !== curDesc) {
				stagedMetaPatch = {
					...(stagedMetaPatch ?? {}),
					...(nextTitle !== curTitle ? { title: nextTitle } : {}),
					...(nextDesc !== curDesc ? { description: nextDesc } : {}),
				}
				metaUpdated = true
			}
			return { docsUpdated, metaUpdated }
		}

		let llmUsage: LlmTokenUsage | undefined
		let toolCallsCount = 0
		try {
			let reply = ''
			let toolsFailed = false
			try {
				const toolRes = await llm.generateWithTools({
					systemPrompt,
					userPrompt,
					tools: COPILOT_TOOLS,
					reasoningEffort: this.getEffort(),
					maxSteps: 10,
					executeTool: async (call) => {
						toolCallsCount += 1
						if (this.discarded.has(meetingId)) return { ok: false, discarded: true }
						const args = call.arguments

						const taxHandled = executeTaxonomyTool({
							vault: this.vault,
							call,
							locale,
							defaultMeetingId: meetingId,
							onTaxonomyChanged: (sig) => {
								taxonomyTouched = true
								this.emitTaxonomyChanges(sig)
							},
						})
						if (taxHandled.handled) return taxHandled.result

						if (call.name === 'read_workspace_node') {
							const nodeId = typeof args.nodeId === 'string' ? args.nodeId.trim() : ''
							const node = workspace.timelineNodes.find((n) => n.id === nodeId)
							return node ? { ok: true, node } : { ok: false, error: 'node_not_found' }
						}

						if (call.name === 'read_meeting_doc') {
							const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
							const doc = stagedDocsBySlug.get(slug)
							return doc
								? {
										ok: true,
										slug: doc.slug,
										kind: doc.kind,
										title: doc.title,
										content: doc.content,
									}
								: { ok: false, error: 'doc_not_found' }
						}

						if (call.name === 'update_meeting_doc') {
							const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
							const doc = stagedDocsBySlug.get(slug)
							if (!doc) return { ok: false, error: 'doc_not_found' }
							let changed = false
							if (
								typeof args.title === 'string' &&
								args.title.trim() &&
								args.title.trim() !== doc.title
							) {
								doc.title = args.title.trim()
								changed = true
							}
							if (typeof args.content === 'string' && args.content !== doc.content) {
								doc.content = args.content
								changed = true
							}
							if (changed) dirtyDocSlugs.add(slug)
							return { ok: true, slug, changed }
						}

						if (call.name === 'read_transcript') {
							const fromId = typeof args.fromId === 'string' ? args.fromId.trim() : ''
							const toId = typeof args.toId === 'string' ? args.toId.trim() : ''
							const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
							const limit = Math.min(
								30,
								Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 15),
							)
							let startIdx = 0
							if (fromId) {
								const idx = stagedTurns.findIndex((t) => t.id === fromId)
								if (idx >= 0) startIdx = idx
							}
							let endIdx = stagedTurns.length - 1
							if (toId) {
								const idx = stagedTurns.findIndex((t) => t.id === toId)
								if (idx >= 0) endIdx = idx
							}
							let sliced = stagedTurns.slice(startIdx, endIdx + 1)
							if (query) {
								sliced = sliced.filter(
									(t) =>
										t.text.toLowerCase().includes(query) ||
										t.speaker.toLowerCase().includes(query) ||
										(t.translation?.toLowerCase().includes(query) ?? false),
								)
							}
							sliced = sliced.slice(0, limit)
							return {
								totalTurns: stagedTurns.length,
								returned: sliced.length,
								turns: sliced.map((t) => ({
									id: t.id,
									at: t.at,
									speaker: t.speaker,
									text: t.text,
									...(t.translation ? { translation: t.translation } : {}),
								})),
							}
						}

						if (call.name === 'update_transcript_turn') {
							const turnId = typeof args.turnId === 'string' ? args.turnId.trim() : ''
							const turn = stagedTurns.find((t) => t.id === turnId)
							if (!turn) return { ok: false, error: 'turn_not_found' }
							let textChanged = false
							let speakerChanged = false
							if (
								typeof args.text === 'string' &&
								args.text.trim() &&
								args.text.trim() !== turn.text
							) {
								turn.text = args.text.trim()
								textChanged = true
							}
							let explicitTranslationPatch: string | null | undefined
							if (args.translation === null) {
								if (turn.translation !== undefined) {
									turn.translation = undefined
									explicitTranslationPatch = null
									textChanged = true
								}
							} else if (typeof args.translation === 'string') {
								const trimmedTr = args.translation.trim()
								if (trimmedTr !== (turn.translation ?? '')) {
									turn.translation = trimmedTr || undefined
									explicitTranslationPatch = trimmedTr || null
									textChanged = true
								}
							}
							if (textChanged) {
								const prev = stagedTextUpdates.get(turn.id)
								const effectiveTranslation =
									explicitTranslationPatch !== undefined
										? explicitTranslationPatch
										: prev?.translation !== undefined
											? prev.translation
											: turn.translation
								stagedTextUpdates.set(turn.id, {
									id: turn.id,
									text: turn.text,
									...(effectiveTranslation !== undefined
										? { translation: effectiveTranslation }
										: {}),
									...(prev?.refined ? { refined: true } : {}),
								})
							}
							if (typeof args.speaker === 'string' && args.speaker.trim()) {
								const rawSpk = args.speaker.trim()
								const dirMatched = matchPersonInDirectory(rawSpk, peopleDirectory, detail.attendees)
								const resolvedRaw =
									dirMatched && !/^(?:我|Me)$/i.test(rawSpk)
										? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawSpk)
											? buildSpeakerDisplayForPerson(rawSpk, dirMatched.name)
											: dirMatched.name
										: rawSpk
								const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
								if (dirMatched) stagedPersonLinks.add(dirMatched.id)
								if (targetDisplay && targetDisplay !== turn.speaker) {
									turn.speaker = targetDisplay
									stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: targetDisplay })
									speakerChanged = true
								}
							}
							return { ok: true, turnId, textChanged, speakerChanged }
						}

						if (call.name === 'update_post_meeting_notes') {
							const resNotes = applyPostMeetingNotesToolCall(notes, workspace, args)
							if (resNotes.changed) notesTouched = true
							if (resNotes.workspaceChanged) {
								workspaceTouched = true
								lastWorkspaceFocusId = 'summary'
								lastWorkspaceToolLabel = 'update_post_meeting_notes'
							}
							return {
								ok: true,
								changed: resNotes.changed,
								workspaceSynced: resNotes.workspaceChanged,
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
									const match = allTags.find(
										(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
									)
									if (match && !resolvedIds.includes(match.id)) resolvedIds.push(match.id)
								}
								nextTagIds = resolvedIds
							}
							let nextSeriesId: string | null | undefined
							if (args.seriesId === null || args.seriesId === '') {
								nextSeriesId = null
							} else if (typeof args.seriesId === 'string' && args.seriesId.trim()) {
								const cleanSeries = args.seriesId.trim().toLowerCase()
								const matchedSeries = allSeries.find(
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
							}
						}

						if (call.name === 'reassign_turn_speakers') {
							const rawToSpeaker = typeof args.toSpeaker === 'string' ? args.toSpeaker.trim() : ''
							if (!rawToSpeaker) return { ok: false, error: 'missing_target_speaker' }
							const dirMatched = matchPersonInDirectory(
								rawToSpeaker,
								peopleDirectory,
								detail.attendees,
							)
							const resolvedRaw =
								dirMatched && !/^(?:我|Me)$/i.test(rawToSpeaker)
									? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawToSpeaker)
										? buildSpeakerDisplayForPerson(rawToSpeaker, dirMatched.name)
										: dirMatched.name
									: rawToSpeaker
							const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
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
							const fromMs =
								typeof args.fromClock === 'string' ? parseClockToMs(args.fromClock) : null
							const toMs = typeof args.toClock === 'string' ? parseClockToMs(args.toClock) : null
							const fromSpeakerFilter =
								typeof args.fromSpeaker === 'string' ? args.fromSpeaker.trim().toLowerCase() : ''

							if (!(
								(idSet && idSet.size > 0) ||
								fromIdx >= 0 ||
								toIdx >= 0 ||
								fromMs !== null ||
								toMs !== null ||
								fromSpeakerFilter
							)) {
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
								const activeSess = this.sessions.get(meetingId)
								const rawKey =
									activeSess?.lastRawSpeakerByTrack[matchedTrack] ||
									(lastMatchedTurn as TranscriptTurn).speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
								if (rawKey) {
									stagedSpeakerOverrides.push({
										track: matchedTrack,
										rawKey,
										display: targetDisplay,
									})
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
							if (
								Boolean(notes.overview) ||
								notes.decisions.length > 0 ||
								notes.actions.length > 0 ||
								notes.risks.length > 0
							) {
								notesUpdated = propagateEntityInNotes(notes, {
									canonicalName: right,
									oldNames: [wrong],
								})
								if (notesUpdated) notesTouched = true
							}

							const { docsUpdated, metaUpdated } = propagateTermAcrossDocsAndMeta([wrong], right)
							stagedHotwords.push(right)
							return {
								ok: true,
								wrong,
								right,
								turnsUpdated,
								workspaceUpdated,
								notesUpdated,
								docsUpdated,
								metaUpdated,
							}
						}

						if (call.name === 'update_meeting_hotwords') {
							const rawTerms = Array.isArray(args.hotwords)
								? args.hotwords.filter((item): item is string => typeof item === 'string')
								: []
							stagedHotwords.push(...rawTerms)
							return { ok: true, count: rawTerms.length }
						}

						if (call.name === 'upsert_entity') {
							const applied = applyWorkspaceToolCall(workspace, call)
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
							let docsUpdated = 0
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
								if (args.addToGlossary !== false) stagedGlossaryAdds.add(entity.name)
								if (entity.kind === 'person' && entity.speakerLabel) {
									const dirMatched = matchPersonInDirectory(
										entity.name,
										peopleDirectory,
										detail.attendees,
									)
									if (dirMatched) stagedPersonLinks.add(dirMatched.id)
								}
								if (
									Boolean(notes.overview) ||
									notes.decisions.length > 0 ||
									notes.actions.length > 0 ||
									notes.risks.length > 0
								) {
									notesUpdated = propagateEntityInNotes(notes, {
										canonicalName: entity.name,
										oldNames: replacedNames,
										speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
									})
									if (notesUpdated) notesTouched = true
								}
								if (replacedNames.length > 0) {
									docsUpdated = propagateTermAcrossDocsAndMeta(
										replacedNames,
										entity.name,
									).docsUpdated
								}
							}
							workspaceTouched = true
							lastWorkspaceFocusId = applied.focusId
							lastWorkspaceToolLabel = `upsert_entity(${entity?.name ?? applied.focusId ?? ''})`
							return {
								ok: true,
								revision: workspace.revision,
								entity,
								propagated: { turnsUpdated, workspaceUpdated, notesUpdated, docsUpdated },
							}
						}

						if (
							call.name === 'append_timeline_node' ||
							call.name === 'add_block' ||
							call.name === 'update_block' ||
							call.name === 'remove_block' ||
							call.name === 'remove_entity' ||
							call.name === 'update_executive_summary'
						) {
							const applied = applyWorkspaceToolCall(workspace, call)
							workspaceTouched = true
							lastWorkspaceFocusId = applied.focusId
							lastWorkspaceToolLabel = `${call.name}(${applied.focusId ?? ''})`
							if (call.name === 'update_executive_summary') {
								notes.overview = workspace.executiveSummary.overview || notes.overview
								if (workspace.executiveSummary.decisions.length > 0) {
									notes.decisions = [...workspace.executiveSummary.decisions]
								}
								if (workspace.executiveSummary.actions.length > 0) {
									notes.actions = dedupeActionIds(workspace.executiveSummary.actions)
								}
								notesTouched = true
							}
							return { ok: true, revision: workspace.revision, focusId: applied.focusId }
						}

						return { ok: false, error: `UNKNOWN_TOOL:${call.name}` }
					},
					onUsage: (u) => {
						llmUsage = u
					},
				})
				reply = toolRes.text.trim()
			} catch {
				toolsFailed = true
				reply = ''
			}

			// Phase 3 (short write lock): atomically commit all staged cross-asset mutations & broadcast WS updates
			const hasStagedMutations =
				!toolsFailed &&
				(stagedSpeakerUpdates.size > 0 ||
					stagedTextUpdates.size > 0 ||
					stagedGlossaryAdds.size > 0 ||
					stagedPersonLinks.size > 0 ||
					stagedSpeakerOverrides.length > 0 ||
					stagedHotwords.length > 0 ||
					stagedMetaPatch !== null ||
					dirtyDocSlugs.size > 0 ||
					workspaceTouched ||
					notesTouched)

			const syncedSummaryParts: string[] = []
			if (hasStagedMutations && !this.discarded.has(meetingId)) {
				await this.runWithWriteLock(meetingId, () => {
					if (this.discarded.has(meetingId)) return
					const pendingEmits: LiveWsEvent[] = []
					let committedTx = false

					this.vault.runInTransaction(() => {
						const latest = this.vault.getMeeting(meetingId)
						if (!latest) return

						const currentTurnsById = new Map(latest.turns.map((t) => [t.id, t] as const))
						const currentDocsBySlug = new Map(
							this.vault.listMeetingDocs(meetingId).map((d) => [d.slug, d] as const),
						)

						// Pre-validate ALL touched cross-asset CAS snapshots atomically; abort whole batch on any conflict
						const workspaceCasOk =
							!workspaceTouched || latest.workspace.revision === startWorkspaceRev
						const notesCasOk = !notesTouched || (latest.notesRevision ?? 0) === startNotesRev
						const docsCasOk = [...dirtyDocSlugs].every((slug) => {
							const stagedDoc = stagedDocsBySlug.get(slug)
							const curDoc = currentDocsBySlug.get(slug)
							return Boolean(stagedDoc && curDoc && curDoc.revision === stagedDoc.revision)
						})
						const metaCasOk =
							!stagedMetaPatch ||
							((stagedMetaPatch.title === undefined || latest.title === startTitle) &&
								(stagedMetaPatch.description === undefined ||
									(latest.description ?? '') === startDescription) &&
								(stagedMetaPatch.seriesId === undefined ||
									(latest.seriesId ?? null) === startSeriesId) &&
								(stagedMetaPatch.tagIds === undefined ||
									[...latest.tagIds].sort().join(',') === startTagIdsKey))
						const speakersCasOk = [...stagedSpeakerUpdates.values()].every((upd) => {
							const cur = currentTurnsById.get(upd.id)
							const orig = snapshotTurnsById.get(upd.id)
							return Boolean(cur && orig && cur.speaker === orig.speaker)
						})
						const textsCasOk = [...stagedTextUpdates.values()].every((upd) => {
							const cur = currentTurnsById.get(upd.id)
							const orig = snapshotTurnsById.get(upd.id)
							return Boolean(
								cur &&
								orig &&
								cur.text === orig.text &&
								(cur.translation ?? null) === (orig.translation ?? null),
							)
						})
						if (
							!workspaceCasOk ||
							!notesCasOk ||
							!docsCasOk ||
							!metaCasOk ||
							!speakersCasOk ||
							!textsCasOk
						) {
							return
						}

						const validSpeakerUpdates = [...stagedSpeakerUpdates.values()].filter((upd) => {
							const cur = currentTurnsById.get(upd.id)
							return Boolean(cur && cur.speaker !== upd.speaker)
						})
						const validTextUpdates = [...stagedTextUpdates.values()]

						const glossaryAdds: string[] = []
						for (const term of stagedGlossaryAdds) {
							this.vault.addGlossaryTerm(term)
							glossaryAdds.push(term)
						}

						let persistedTurns = latest.turns
						const transcriptChanged = validSpeakerUpdates.length > 0 || validTextUpdates.length > 0
						if (validSpeakerUpdates.length > 0) {
							persistedTurns = this.vault.updateTurnSpeakersBatch(meetingId, validSpeakerUpdates, {
								deferDerived: this.isRecordingActive(meetingId),
								source: 'user',
							})
						}
						if (validTextUpdates.length > 0) {
							persistedTurns = this.vault.updateTurnsTextBatch(meetingId, validTextUpdates, {
								deferDerived: this.isRecordingActive(meetingId),
								source: 'user',
							})
						}
						if (transcriptChanged || glossaryAdds.length > 0) {
							pendingEmits.push({
								type: 'transcript_updated',
								meetingId,
								turns: persistedTurns,
								...(glossaryAdds.length > 0 ? { glossaryAdds } : {}),
							})
						}
						if (transcriptChanged) {
							const affectedTurnIds = new Set([
								...validSpeakerUpdates.map((u) => u.id),
								...validTextUpdates.map((u) => u.id),
							])
							syncedSummaryParts.push(
								locale === 'en'
									? `transcript (${affectedTurnIds.size} turns)`
									: `逐字稿（${affectedTurnIds.size} 处）`,
							)
						}
						if (glossaryAdds.length > 0) {
							syncedSummaryParts.push(locale === 'en' ? 'glossary' : '术语表')
						}

						if (stagedPersonLinks.size > 0) {
							for (const personId of stagedPersonLinks) {
								this.vault.linkPersonToMeeting(meetingId, personId)
							}
							pendingEmits.push({ type: 'people_updated', people: this.vault.listPeople() })
						}

						if (stagedMetaPatch) {
							const updatedSummary = this.vault.updateMeetingMeta(meetingId, stagedMetaPatch)
							if (updatedSummary) {
								pendingEmits.push({ type: 'meeting_status', meeting: updatedSummary })
								syncedSummaryParts.push(locale === 'en' ? 'meeting metadata' : '会议信息')
							}
						}

						if (stagedHotwords.length > 0) {
							const currentSummary = this.vault.getMeetingSummary(meetingId)
							const prevHotwords = extractAiHotwordsFromMetadata(currentSummary?.metadata)
							const nextHotwords = mergeMeetingHotwords([stagedHotwords, prevHotwords], 60)
							const updatedSummary = this.vault.updateMeetingAiHotwords(meetingId, nextHotwords)
							if (updatedSummary)
								pendingEmits.push({ type: 'meeting_status', meeting: updatedSummary })
						}

						let committedDocs = 0
						for (const slug of dirtyDocSlugs) {
							const stagedDoc = stagedDocsBySlug.get(slug)
							if (!stagedDoc) continue
							this.vault.putMeetingDoc(meetingId, {
								slug: stagedDoc.slug,
								kind: stagedDoc.kind,
								title: stagedDoc.title,
								content: stagedDoc.content,
								source: stagedDoc.source,
								ifMatchRevision: stagedDoc.revision,
							})
							committedDocs += 1
						}
						if (committedDocs > 0) {
							pendingEmits.push({
								type: 'documents_updated',
								meetingId,
								docs: this.vault.listMeetingDocSummaries(meetingId),
							})
							syncedSummaryParts.push(
								locale === 'en' ? `${committedDocs} doc(s)` : `会议文档（${committedDocs} 篇）`,
							)
						}

						if (workspaceTouched) {
							this.vault.saveWorkspace(meetingId, workspace)
							pendingEmits.push({
								type: 'workspace_updated',
								meetingId,
								workspace: structuredClone(workspace),
								...(lastWorkspaceFocusId ? { focusId: lastWorkspaceFocusId } : {}),
								...(lastWorkspaceToolLabel ? { toolLabel: lastWorkspaceToolLabel } : {}),
							})
							syncedSummaryParts.push(locale === 'en' ? 'workspace & entities' : '工作区与实体')
						}

						if (notesTouched) {
							this.vault.saveNotes(meetingId, notes)
							pendingEmits.push({ type: 'notes_updated', meetingId, notes })
							syncedSummaryParts.push(locale === 'en' ? 'post-meeting notes' : '终版纪要')
						}

						committedTx = true
					})

					if (committedTx) {
						const fencedFromCopilot = [
							...new Set([...stagedSpeakerUpdates.keys(), ...stagedTextUpdates.keys()]),
						]
						if (fencedFromCopilot.length > 0) {
							this.timelineStore.publishTurnFenced({
								meetingId,
								turnIds: fencedFromCopilot,
								reason: 'copilot',
							})
						}
						const activeSess = this.sessions.get(meetingId)
						if (activeSess && stagedSpeakerOverrides.length > 0) {
							for (const ov of stagedSpeakerOverrides) {
								activeSess.speakerOverrides[ov.track].set(ov.rawKey, ov.display)
								activeSess.speakerOverrides[ov.track].set(
									ov.rawKey.replace(/\s*\([^)]*\)\s*$/, '').trim(),
									ov.display,
								)
							}
						}
						for (const ev of pendingEmits) {
							this.emit(ev)
						}
					}
				})
			}

			if (!reply) {
				if (syncedSummaryParts.length > 0 || taxonomyTouched) {
					const items =
						syncedSummaryParts.length > 0
							? syncedSummaryParts.join(locale === 'en' ? ', ' : '、')
							: locale === 'en'
								? 'tags/series'
								: '标签与系列'
					reply =
						locale === 'en'
							? `Synchronized corrections across: ${items}.`
							: `已同步修正以下资产：${items}。`
				} else {
					reply = await llm.generateText({
						systemPrompt,
						userPrompt,
						reasoningEffort: this.getEffort(),
						onUsage: (u) => {
							llmUsage = u
						},
					})
				}
			}
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'ok',
				label: syncedSummaryParts.length > 0 ? 'Rosō AI 已同步修正资产' : 'Rosō AI 已回复',
				...(syncedSummaryParts.length > 0 ? { detail: syncedSummaryParts.join(' · ') } : {}),
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_copilot',
				operation: 'meeting_copilot',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				...(toolCallsCount > 0 ? { toolCalls: toolCallsCount } : {}),
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				outputChars: reply.length,
				latencyMs,
			})
			return reply
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'error',
				label: 'Rosō AI 请求失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_copilot',
				operation: 'meeting_copilot',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputChars: systemPrompt.length + userPrompt.length,
				latencyMs,
			})
			throw err
		}
	}

	async regeneratePostMeetingNotes(meetingId: string, focus?: string): Promise<MeetingDetail> {
		const snapshot = await this.runWithWriteLock(meetingId, () => {
			const detail = this.vault.getMeeting(meetingId)
			if (!detail) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			if (
				detail.status !== 'completed' ||
				this.isRecordingActive(meetingId) ||
				this.sessions.has(meetingId) ||
				this.finalizing.has(meetingId)
			) {
				throw new OpenPlatformConflictError(
					'MEETING_NOT_COMPLETED',
					'Post-meeting notes can only be regenerated for settled completed meetings',
				)
			}
			if (this.regenerating.has(meetingId)) {
				throw new OpenPlatformConflictError(
					'NOTES_REGENERATION_IN_PROGRESS',
					'Post-meeting notes regeneration is already in progress',
				)
			}
			this.regenerating.add(meetingId)
			return {
				detail,
				beforeNotesRev: detail.notesRevision ?? 0,
			}
		})

		try {
			const { notes, synthesized } = await this.synthesizePostMeetingNotes(snapshot.detail, focus)
			return await this.runWithWriteLock(meetingId, () => {
				const latest = this.vault.getMeeting(meetingId)
				if (
					latest?.status !== 'completed' ||
					this.discarded.has(meetingId) ||
					this.isRecordingActive(meetingId) ||
					this.sessions.has(meetingId) ||
					this.finalizing.has(meetingId) ||
					(latest.notesRevision ?? 0) !== snapshot.beforeNotesRev
				) {
					throw new OpenPlatformConflictError(
						'MEETING_STATE_CHANGED',
						'Meeting state changed during notes regeneration',
					)
				}
				if (synthesized) {
					this.vault.saveNotes(meetingId, notes, { clearNotesStale: true })
					this.finalizeFailed.delete(meetingId)
				} else {
					this.vault.saveNotes(meetingId, notes, { setNotesStale: true })
					this.finalizeFailed.add(meetingId)
				}
				const updated = this.vault.getMeeting(meetingId)
				if (!updated) throw new Error(`Meeting not found after regenerate: ${meetingId}`)
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: updated.notes,
					...(updated.notesRevision !== undefined ? { notesRevision: updated.notesRevision } : {}),
				})
				this.emit({
					type: 'workspace_updated',
					meetingId,
					workspace: updated.workspace,
				})
				return updated
			})
		} finally {
			this.regenerating.delete(meetingId)
		}
	}

	listVaultAiThreads(query?: string): VaultAiThreadSummary[] {
		return this.vault.listVaultAiThreads({ query })
	}

	getVaultAiThread(threadId: string): VaultAiThreadDetail | null {
		return this.vault.getVaultAiThread(threadId)
	}

	createVaultAiThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): VaultAiThreadDetail {
		const locale = this.getLocale()
		const defaultTitle = locale === 'en' ? 'New Vault AI Chat' : '新知识库对话'
		const thread = this.vault.createVaultAiThread({
			...input,
			title: input?.title?.trim() || defaultTitle,
		})
		this.emit({ type: 'vault_ai_thread_updated', thread })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return thread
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
		const updated = this.vault.updateVaultAiThread(threadId, patch)
		if (!updated) return null
		this.emit({ type: 'vault_ai_thread_updated', thread: updated })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return updated
	}

	deleteVaultAiThread(threadId: string): boolean {
		const ok = this.vault.deleteVaultAiThread(threadId)
		if (!ok) return false
		this.emit({ type: 'vault_ai_thread_deleted', threadId })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return true
	}

	async sendVaultAiMessage(input: {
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
		const clean = input.question.trim()
		if (!clean) throw new Error('Question is required')
		const locale = this.getLocale()

		let thread: VaultAiThreadDetail | null = input.threadId
			? this.vault.getVaultAiThread(input.threadId)
			: null
		const isFirstMessage = !thread || thread.messages.length === 0
		if (!thread) {
			thread = this.vault.createVaultAiThread({
				title: deriveVaultAiThreadTitle(clean, locale),
				mode: input.mode ?? 'qa',
				reasoningEffort: input.reasoningEffort ?? 'medium',
				scope: input.scope,
			})
		} else {
			const shouldAutoTitle =
				isFirstMessage && (thread.title === '新知识库对话' || thread.title === 'New Vault AI Chat')
			const patched = this.vault.updateVaultAiThread(thread.id, {
				...(shouldAutoTitle ? { title: deriveVaultAiThreadTitle(clean, locale) } : {}),
				...(input.mode !== undefined ? { mode: input.mode } : {}),
				...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
				...(input.scope !== undefined ? { scope: input.scope } : {}),
			})
			if (patched) thread = patched
		}

		const priorHistory = thread.messages
		const activeMode = thread.mode
		const activeEffort = thread.reasoningEffort
		const activeScope = thread.scope
		const allMeetings = this.vault.listMeetings({ limit: 1000 })
		const scopedMeetings = filterMeetingsByVaultAiScope(allMeetings, activeScope)

		const userMessage = this.vault.appendVaultAiMessage(thread.id, {
			role: 'user',
			content: clean,
			mode: activeMode,
			scopeMeetingCount: scopedMeetings.length,
			reasoningEffort: activeEffort,
		})
		const afterUser = this.vault.getVaultAiThread(thread.id)
		if (afterUser) {
			this.emit({ type: 'vault_ai_thread_updated', thread: afterUser })
			this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		}

		const assistantMessage = await this.executeVaultAiReply({
			threadId: thread.id,
			question: clean,
			priorHistory,
			scopedMeetings,
			mode: activeMode,
			reasoningEffort: activeEffort,
			scope: activeScope,
		})

		const finalThread = this.vault.getVaultAiThread(thread.id) as VaultAiThreadDetail
		this.emit({ type: 'vault_ai_thread_updated', thread: finalThread })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return { thread: finalThread, userMessage, assistantMessage }
	}

	async regenerateVaultAiMessage(
		threadId: string,
		options?: {
			messageId?: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<{ thread: VaultAiThreadDetail; assistantMessage: VaultAiMessage }> {
		let thread = this.vault.getVaultAiThread(threadId)
		if (!thread) throw new Error(`Vault AI thread not found: ${threadId}`)

		if (
			options?.mode !== undefined ||
			options?.reasoningEffort !== undefined ||
			options?.scope !== undefined
		) {
			const patched = this.vault.updateVaultAiThread(threadId, {
				...(options.mode !== undefined ? { mode: options.mode } : {}),
				...(options.reasoningEffort !== undefined
					? { reasoningEffort: options.reasoningEffort }
					: {}),
				...(options.scope !== undefined ? { scope: options.scope } : {}),
			})
			if (patched) thread = patched
		}

		let targetIdx = -1
		if (options?.messageId) {
			targetIdx = thread.messages.findIndex((m) => m.id === options.messageId)
		} else {
			for (let i = thread.messages.length - 1; i >= 0; i--) {
				if (thread.messages[i]?.role === 'assistant') {
					targetIdx = i
					break
				}
			}
		}

		let userMsg: VaultAiMessage | undefined
		let truncateFromSeq: number | null = null
		if (targetIdx >= 0) {
			const target = thread.messages[targetIdx]
			if (target?.role === 'assistant') {
				truncateFromSeq = target.seq
				for (let i = targetIdx - 1; i >= 0; i--) {
					if (thread.messages[i]?.role === 'user') {
						userMsg = thread.messages[i]
						break
					}
				}
			} else if (target?.role === 'user') {
				userMsg = target
				const nextMsg = thread.messages[targetIdx + 1]
				if (nextMsg) truncateFromSeq = nextMsg.seq
			}
		} else {
			for (let i = thread.messages.length - 1; i >= 0; i--) {
				if (thread.messages[i]?.role === 'user') {
					userMsg = thread.messages[i]
					break
				}
			}
		}

		if (!userMsg) {
			throw new Error('NO_USER_MESSAGE_TO_REGENERATE')
		}

		if (truncateFromSeq !== null) {
			const truncated = this.vault.truncateVaultAiMessagesFrom(threadId, truncateFromSeq)
			if (truncated) thread = truncated
		}

		const priorHistory = thread.messages.filter((m) => m.seq < userMsg.seq)
		const allMeetings = this.vault.listMeetings({ limit: 1000 })
		const scopedMeetings = filterMeetingsByVaultAiScope(allMeetings, thread.scope)

		const assistantMessage = await this.executeVaultAiReply({
			threadId: thread.id,
			question: userMsg.content,
			priorHistory,
			scopedMeetings,
			mode: thread.mode,
			reasoningEffort: thread.reasoningEffort,
			scope: thread.scope,
		})

		const finalThread = this.vault.getVaultAiThread(thread.id) as VaultAiThreadDetail
		this.emit({ type: 'vault_ai_thread_updated', thread: finalThread })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return { thread: finalThread, assistantMessage }
	}

	private async executeVaultAiReply(options: {
		threadId: string
		question: string
		priorHistory: readonly VaultAiMessage[]
		scopedMeetings: ReturnType<WorkspaceVault['listMeetings']>
		mode: VaultAiMode
		reasoningEffort: ReasoningEffort
		scope: VaultAiScope
	}): Promise<VaultAiMessage> {
		const telemetryId = this.emitTelemetry({
			kind: 'copilot',
			status: 'running',
			label: '知识库 AI 深度检索中…',
			detail: `${options.scopedMeetings.length} 场会议`,
		})
		const t0 = performance.now()
		const locale = this.getLocale()
		const llm = this.getLlm()
		const glossary = this.vault.getGlossary()
		const scopedMeetingId =
			options.scope.meetingIds.length === 1 ? (options.scope.meetingIds[0] ?? null) : null
		try {
			const result = await runVaultAiTurn({
				vault: this.vault,
				llm,
				scopedMeetings: options.scopedMeetings,
				mode: options.mode,
				reasoningEffort: options.reasoningEffort,
				scope: options.scope,
				history: options.priorHistory,
				question: options.question,
				locale,
				glossary,
				onTaxonomyChanged: (sig) => this.emitTaxonomyChanges(sig),
			})
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'ok',
				label: '知识库 AI 已回复',
				detail:
					result.toolTrace.length > 0
						? `${result.toolTrace.length} 步检索 · ${result.citations.length} 场引用`
						: `${result.citations.length} 场引用`,
				model: result.model,
				latencyMs: result.latencyMs,
			})
			this.recordUsage({
				meetingId: scopedMeetingId,
				category: 'llm_copilot',
				operation: 'vault_ai_chat',
				provider: llm.id,
				model: result.model,
				status: 'ok',
				requestCount: Math.max(1, result.usage.httpRequests),
				toolCalls: result.toolCallCount,
				inputTokens: result.usage.inputTokens,
				outputTokens: result.usage.outputTokens,
				cachedTokens: result.usage.cachedTokens,
				tokenEstimated: result.usage.estimated,
				inputChars: options.question.length,
				outputChars: result.answer.length,
				latencyMs: result.latencyMs,
			})
			return this.vault.appendVaultAiMessage(options.threadId, {
				role: 'assistant',
				content: result.answer,
				mode: options.mode,
				citations: result.citations,
				toolTrace: result.toolTrace,
				scopeMeetingCount: result.scopeMeetingCount,
				model: result.model,
				reasoningEffort: options.reasoningEffort,
				latencyMs: result.latencyMs,
				inputTokens: result.usage.inputTokens,
				outputTokens: result.usage.outputTokens,
			})
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'error',
				label: '知识库 AI 失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
			})
			this.recordUsage({
				meetingId: scopedMeetingId,
				category: 'llm_copilot',
				operation: 'vault_ai_chat',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: 1,
				inputChars: options.question.length,
				latencyMs,
			})
			throw err
		}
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
		const pendingHotwords = [...this.activeHotwordExtractions.values()]
		this.activeHotwordExtractions.clear()
		if (pendingHotwords.length > 0) {
			await Promise.allSettled(pendingHotwords)
		}
		for (const meetingId of this.finalizing.keys()) {
			this.discarded.add(meetingId)
		}
		this.finalizing.clear()
		for (const meetingId of this.regenerating) {
			this.discarded.add(meetingId)
		}
		this.regenerating.clear()
		for (const [meetingId] of this.sessions) {
			await this.calibrationWorker.cancelAndAwaitMeeting(meetingId)
			this.timelineStore.unregisterMeetingCommitHooks(meetingId)
			await this.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], { flushUsage: true })
			await this.diarizer.flushAndClose(meetingId, { flushBeforeClose: false, flushUsage: true })
			this.audioIngest.closeAndRemoveMeeting(meetingId)
		}
		this.sessions.clear()
		this.activeCaptures.clear()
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
