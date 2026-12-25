import type {
	ActionStatusFilter,
	ActionStatusPatch,
	AggregatedActionItem,
	AiTelemetryEntry,
	AppSettings,
	AudioIntelHealth,
	AudioTrack,
	BatchActionStatusPatch,
	CandyAvatarTone,
	CloudSyncDevice,
	CloudSyncOverviewPayload,
	CloudSyncStatus,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	LiveWsEvent,
	MeetingAttendance,
	MeetingAttendee,
	MeetingAudioInfo,
	MeetingDetail,
	MeetingDocKind,
	MeetingDocRecord,
	MeetingDocSummary,
	MeetingLiveTranslateState,
	MeetingScene,
	MeetingSeries,
	MeetingSummary,
	MeetingUsageSummary,
	PersonProfile,
	PluginManifest,
	PluginRunRecord,
	PluginScope,
	PublicAppSettings,
	ReasoningEffort,
	RecordingMode,
	SearchScope,
	StatsRange,
	TagColor,
	TranscriptTurn,
	TranslationSettings,
	UiLocale,
	UpdateMeetingLiveTranslateInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	VaultSearchHit,
	WorkspaceTag,
	WorkspaceUsageStats,
} from '../../shared/types.ts'
import type { WhiteboardArtifact } from '../../shared/whiteboard/types.ts'

export interface UpsertPersonPayload {
	personId?: string
	name: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface UpdatePersonPayload {
	name?: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface CreateMeetingFormInput {
	title: string
	scene: MeetingScene
	mode: RecordingMode
	parentMeetingId?: string
	seriesId?: string
	tagIds?: string[]
	agenda: string
	translationEnabled: boolean
}

export interface CreateScheduledMeetingInput {
	title: string
	scene: MeetingScene
	mode: RecordingMode
	seriesId?: string
	tagIds?: string[]
	agenda?: string
	description?: string
	scheduledStartAt?: string
	scheduledEndAt?: string
	attendance?: MeetingAttendance
	attendees?: MeetingAttendee[]
	translationEnabled?: boolean
}

export interface UpdateMeetingDetailsPatch {
	title?: string
	scene?: MeetingScene
	mode?: RecordingMode
	seriesId?: string | null
	tagIds?: string[]
	agenda?: string
	description?: string
	scheduledStartAt?: string | null
	scheduledEndAt?: string | null
	attendance?: MeetingAttendance
	attendees?: MeetingAttendee[]
}

export interface SaveSettingsPatch {
	workspaceRootDir?: string
	theme?: 'light' | 'dark'
	locale?: UiLocale
	llm?: Partial<AppSettings['llm']>
	translationLlm?: Partial<AppSettings['translationLlm']>
	stt?: Partial<AppSettings['stt']>
	audioIntel?: Partial<AppSettings['audioIntel']>
	translation?: Partial<AppSettings['translation']>
	liveTranslate?: Partial<AppSettings['liveTranslate']>
	cloudSync?: Partial<AppSettings['cloudSync']>
	enabledPlugins?: string[]
}

export type ConnectionTestTarget =
	'llm' | 'translationLlm' | 'stt' | 'kiwy' | 'audioIntel' | 'liveTranslate' | 'cloudSync'

export interface LiveHealthPayload {
	helper?: { reachable?: boolean; playback?: boolean }
	audioIntel?: AudioIntelHealth
	cloudSync?: CloudSyncStatus
	recentTelemetry?: AiTelemetryEntry[]
	liveTranslateStates?: MeetingLiveTranslateState[]
	memory?: { rssBytes: number; heapUsedBytes: number }
}

export interface BootstrapWorkspacePayload {
	live: LiveHealthPayload
	settings: PublicAppSettings | null
	glossary: string[]
	plugins: Array<PluginManifest & { enabled: boolean }>
	pluginRuns: PluginRunRecord[]
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	people: PersonProfile[]
	vaultAiThreads: VaultAiThreadSummary[]
	openActionsTotal: number
}

export interface SpeakerOverrideInput {
	track: AudioTrack
	currentSpeaker?: string
	targetSpeaker: string
	applyToRecentRun?: boolean
	scope?: 'recent_run' | 'all_matching' | 'single_turn' | 'future_only'
	turnId?: string
	personId?: string
}

export interface SpeakerOverrideResult {
	meeting: MeetingDetail
	updatedCount: number
	targetSpeaker: string
	matchedPerson?: PersonProfile
}

export interface LiveEventStreamHandlers {
	onEvent: (event: LiveWsEvent) => void
	onReconnect?: () => void
}

export interface MeetingTransportPort {
	readonly mode: 'daemon' | 'offline'

	fetchBootstrap(signal?: AbortSignal): Promise<BootstrapWorkspacePayload>
	fetchLiveHealth(signal?: AbortSignal): Promise<LiveHealthPayload>
	listMeetings(query?: string, signal?: AbortSignal): Promise<MeetingSummary[]>
	getMeetingDetail(id: string, signal?: AbortSignal): Promise<MeetingDetail>

	createMeeting(input: {
		title?: string
		scene: MeetingScene
		mode: RecordingMode
		parentMeetingId?: string
		seriesId?: string
		tagIds?: string[]
		agenda?: string
		description?: string
		scheduledStartAt?: string
		scheduledEndAt?: string
		attendance?: MeetingAttendance
		attendees?: MeetingAttendee[]
		translation?: { enabled?: boolean }
	}): Promise<MeetingDetail>
	startMeeting(id: string): Promise<MeetingDetail>
	pauseMeeting(id: string): Promise<MeetingDetail>
	resumeMeeting(id: string): Promise<MeetingDetail>
	endMeeting(id: string): Promise<MeetingDetail>
	discardMeeting(id: string): Promise<void>
	deleteMeeting(id: string): Promise<void>
	patchMeeting(id: string, patch: Record<string, unknown>): Promise<MeetingDetail>
	keepAliveMeeting(id: string): Promise<void>
	updateMeetingMode(id: string, mode: RecordingMode): Promise<MeetingDetail>
	updateMeetingTranslation(id: string, patch: Partial<TranslationSettings>): Promise<MeetingDetail>
	updateMeetingLiveTranslate(
		id: string,
		patch: UpdateMeetingLiveTranslateInput,
	): Promise<MeetingLiveTranslateState>
	flushMeetingLiveTranslate(id: string): Promise<MeetingLiveTranslateState>
	overrideLiveSpeaker(id: string, input: SpeakerOverrideInput): Promise<SpeakerOverrideResult>
	linkPersonToMeeting(meetingId: string, personId: string): Promise<MeetingDetail>
	regenerateNotes(meetingId: string, focus?: string): Promise<MeetingDetail>

	fetchMeetingContextMarkdown(meetingId: string): Promise<string>
	listMeetingDocuments(meetingId: string, kind?: MeetingDocKind): Promise<MeetingDocSummary[]>
	getMeetingDocument(meetingId: string, slug: string): Promise<MeetingDocRecord>
	putMeetingDocument(
		meetingId: string,
		slug: string,
		payload: {
			kind: MeetingDocKind
			title?: string
			content: string
			source?: string
			sortOrder?: number
			sourceTranscriptRevision?: number
			ifMatchRevision?: number
		},
	): Promise<{ created: boolean; changed: boolean; doc: MeetingDocRecord }>
	deleteMeetingDocument(meetingId: string, slug: string, ifMatchRevision: number): Promise<void>

	inspectMeetingAudio(meetingId: string): Promise<MeetingAudioInfo>
	computeMeetingTranscribe(
		meetingId: string,
		input: { track: AudioTrack; engine: ComputeTranscribeEngine },
		signal?: AbortSignal,
	): Promise<ComputeTranscribeResult>
	computeFuseTranscript(
		meetingId: string,
		input: {
			track: AudioTrack
			candidates: Array<{ engine: ComputeTranscribeEngine; phrases: ComputeTranscribePhrase[] }>
			baseTurns: TranscriptTurn[]
			locale: 'zh' | 'en'
		},
		signal?: AbortSignal,
	): Promise<{ turns: TranscriptTurn[]; fallbackUsed: boolean }>
	getMeetingTranscriptRevision(
		meetingId: string,
	): Promise<{ revision: number; turns: TranscriptTurn[] }>
	putMeetingTranscript(
		meetingId: string,
		payload: {
			ifMatchRevision: number
			completeSnapshot: true
			turns: TranscriptTurn[]
		},
	): Promise<{ revision: number; turns: TranscriptTurn[] }>

	fetchActions(options?: {
		status?: ActionStatusFilter
		seriesId?: string
		owner?: string
		limit?: number
	}): Promise<{ actions: AggregatedActionItem[]; total: number }>
	setActionStatus(
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	): Promise<{ meeting?: MeetingDetail }>
	batchSetActionsStatus(
		meetingId: string,
		patch: BatchActionStatusPatch,
	): Promise<{ updatedCount?: number; meeting?: MeetingDetail }>
	toggleAction(meetingId: string, actionId: string): Promise<MeetingDetail>

	submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation>
	askCopilot(
		meetingId: string,
		question: string,
		history?: ReadonlyArray<{ role: 'user' | 'ai'; text: string }>,
	): Promise<string>

	createTag(input: {
		name: string
		color?: TagColor
	}): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }>
	updateTag(
		tagId: string,
		patch: { name?: string; color?: TagColor },
	): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }>
	reorderTags(ids: string[]): Promise<WorkspaceTag[]>
	deleteTag(tagId: string): Promise<WorkspaceTag[]>

	createSeries(input: {
		name: string
		color?: TagColor
		description?: string
	}): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }>
	updateSeries(
		seriesId: string,
		patch: { name?: string; color?: TagColor; description?: string },
	): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }>
	deleteSeries(seriesId: string): Promise<MeetingSeries[]>

	upsertPerson(
		input: UpsertPersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }>
	updatePerson(
		personId: string,
		patch: UpdatePersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }>
	deletePerson(personId: string): Promise<PersonProfile[]>
	mergePeople(
		sourceId: string,
		targetId: string,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }>

	runPlugin(input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
		async?: boolean
	}): Promise<PluginRunRecord>
	getPluginRun(runId: string): Promise<PluginRunRecord | null>
	cancelPluginRun(runId: string): Promise<PluginRunRecord | null>
	fetchWhiteboardArtifact(
		meetingId: string,
		runId: string,
		signal?: AbortSignal,
	): Promise<WhiteboardArtifact>
	revealArtifact(relPath: string): Promise<{ ok: boolean; fullPath: string }>

	saveSettings(patch: SaveSettingsPatch): Promise<{
		settings: PublicAppSettings
		audioIntel?: AudioIntelHealth
		cloudSync?: CloudSyncStatus
		plugins?: Array<PluginManifest & { enabled: boolean }>
	}>
	testConnection(target: ConnectionTestTarget): Promise<{
		ok: boolean
		latencyMs: number
		message: string
		health?: AudioIntelHealth
	}>
	saveGlossary(terms: string[]): Promise<string[]>
	rebuildIndex(): Promise<{ rebuiltMeetings: number }>
	searchVault(query: string, scope?: SearchScope, signal?: AbortSignal): Promise<VaultSearchHit[]>

	getVaultAiThread(threadId: string, signal?: AbortSignal): Promise<VaultAiThreadDetail>
	createVaultAiThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<VaultAiThreadDetail>
	updateVaultAiThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<VaultAiThreadDetail>
	deleteVaultAiThread(threadId: string): Promise<void>
	sendVaultAiMessage(input: {
		threadId?: string | null
		question: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<{
		thread: VaultAiThreadDetail
		userMessage: VaultAiMessage
		assistantMessage: VaultAiMessage
	}>
	regenerateVaultAiMessage(
		threadId: string,
		options?: {
			messageId?: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<{
		thread: VaultAiThreadDetail
		assistantMessage: VaultAiMessage
	}>

	startCloudSyncLogin(endpoint?: string, returnTo?: string): void
	fetchCloudSyncOverview(): Promise<CloudSyncOverviewPayload>
	triggerCloudSyncNow(): Promise<CloudSyncStatus>
	logoutCloudSync(
		revokeRemote?: boolean,
	): Promise<{ status: CloudSyncStatus; settings: PublicAppSettings }>
	listCloudSyncDevices(): Promise<CloudSyncDevice[]>
	revokeCloudSyncDevice(deviceId: string): Promise<{
		status: CloudSyncStatus
		settings: PublicAppSettings
		devices: CloudSyncDevice[]
	}>

	fetchWorkspaceStats(range: StatsRange, scene: MeetingScene | null): Promise<WorkspaceUsageStats>
	fetchMeetingUsage(meetingId: string): Promise<MeetingUsageSummary>

	subscribeLiveEvents(handlers: LiveEventStreamHandlers): () => void
}

export interface NavigationLocationSnapshot {
	pathname: string
	search: string
	rosoIdx: number
	origin: string
}

export interface NavigationHistoryPort {
	readLocation(): NavigationLocationSnapshot
	pushUrl(url: string, rosoIdx: number): void
	replaceUrl(url: string, rosoIdx: number): void
	back(): void
	subscribePopState(listener: (rosoIdx: number) => void): () => void
}

export interface NotificationPort {
	info(message: string): void
	warning(message: string): void
	danger(message: string): void
	success(message: string): void
}

export interface FrameSchedulerPort {
	schedule(callback: () => void): () => void
}
