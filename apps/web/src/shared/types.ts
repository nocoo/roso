export type AudioTrack = 'mic' | 'remote'

export type UiLocale = 'zh' | 'en'

export type RecordingMode = 'dual' | 'mic' | 'remote'

export type MeetingScene =
	'技术评审' | '1v1' | '周会' | '客户交流' | '医疗问诊' | '家庭讨论' | '讲座' | '学习课程'

export const MEETING_SCENES: readonly MeetingScene[] = [
	'技术评审',
	'1v1',
	'周会',
	'客户交流',
	'医疗问诊',
	'家庭讨论',
	'讲座',
	'学习课程',
]

export type TagColor =
	| 'rose'
	| 'amber'
	| 'teal'
	| 'blue'
	| 'violet'
	| 'slate'
	| 'success'
	| 'warning'
	| 'danger'
	| 'info'

export const TAG_COLORS: readonly TagColor[] = [
	'rose',
	'amber',
	'teal',
	'blue',
	'violet',
	'slate',
	'success',
	'warning',
	'danger',
	'info',
]

export interface WorkspaceTag {
	id: string
	name: string
	color: TagColor
	sortOrder: number
	createdAt: string
}

export const SERIES_COLORS: readonly TagColor[] = [
	'violet',
	'blue',
	'teal',
	'rose',
	'amber',
	'success',
	'info',
	'warning',
	'danger',
	'slate',
]

export interface MeetingSeries {
	id: string
	name: string
	color: TagColor
	description: string
	createdAt: string
	updatedAt: string
}

export type MeetingAttendance = 'attending' | 'tentative' | 'declined'

export const MEETING_ATTENDANCES: readonly MeetingAttendance[] = [
	'attending',
	'tentative',
	'declined',
]

export type MeetingStatus = 'pre' | 'live' | 'paused' | 'completed'

export type MeetingSyncStatus = 'synced' | 'pending' | 'local' | 'live'

export type ReasoningEffort = 'low' | 'medium' | 'high'

export interface TranslationSettings {
	enabled: boolean
	targetLang: 'zh' | 'en' | 'ja'
	scope: 'remote' | 'all' | 'auto'
}

export type LiveTranslateLanguageCode = 'zh-CN' | 'en' | 'ja' | 'ko' | 'es' | 'fr' | 'de' | 'ru'

export type LiveTranslateProfile =
	'gemini-4-live-translate' | 'gemini-4-live-translate-native' | 'gemini-4-live'

export type LiveTranslateVoiceName = 'Charon' | 'Puck' | 'Kore' | 'Fenrir' | 'Aoede'

export type LiveTranslateSourceTrack = 'remote' | 'mic' | 'both'

export type LiveTranslateOutputRoute = 'auto' | 'helper' | 'browser'

export type LiveTranslatePhase = 'off' | 'connecting' | 'ready' | 'speaking' | 'paused' | 'error'

export type LiveTranslateApiKeySource = 'custom' | 'stt' | 'env' | 'magpie' | 'none'

export interface LiveTranslateSettings {
	enabledByDefault: boolean
	baseUrl: string
	apiKey: string
	profile: LiveTranslateProfile
	voiceName: LiveTranslateVoiceName
	targetLanguage: LiveTranslateLanguageCode
	sourceTrack: LiveTranslateSourceTrack
	outputRoute: LiveTranslateOutputRoute
	volume: number
	useGlossary: boolean
}

export interface PublicLiveTranslateSettings {
	enabledByDefault: boolean
	baseUrl: string
	hasApiKey: boolean
	apiKeySource: LiveTranslateApiKeySource
	profile: LiveTranslateProfile
	voiceName: LiveTranslateVoiceName
	targetLanguage: LiveTranslateLanguageCode
	sourceTrack: LiveTranslateSourceTrack
	outputRoute: LiveTranslateOutputRoute
	volume: number
	useGlossary: boolean
}

export interface MeetingLiveTranslateState {
	meetingId: string
	enabled: boolean
	phase: LiveTranslatePhase
	profile: LiveTranslateProfile
	voiceName: LiveTranslateVoiceName
	targetLanguage: LiveTranslateLanguageCode
	sourceTrack: LiveTranslateSourceTrack
	effectiveSourceTrack: LiveTranslateSourceTrack
	outputRoute: LiveTranslateOutputRoute
	activeOutputRoute: 'helper' | 'browser'
	volume: number
	muted: boolean
	latencyMs: number | null
	speaking: boolean
	level: number
	sourceText: string
	translatedText: string
	translatedAudioSec: number
	error?: string
}

export interface UpdateMeetingLiveTranslateInput {
	enabled?: boolean
	profile?: LiveTranslateProfile
	voiceName?: LiveTranslateVoiceName
	targetLanguage?: LiveTranslateLanguageCode
	sourceTrack?: LiveTranslateSourceTrack
	outputRoute?: LiveTranslateOutputRoute
	volume?: number
	muted?: boolean
}

export type TurnEmotion = 'calm' | 'angry' | 'happy' | 'anxious'

export interface TurnParalinguistics {
	emotion: TurnEmotion
	emotionLabel: string
	emotionConfidence: number
	conflictScore: number
	hesitationScore?: number
	urgencyScore?: number
	language?: string
	languageConfidence?: number
	latencyMs?: number
	model?: string
}

export type TurnCalibrationStatus = 'draft' | 'calibrating' | 'calibrated'

export interface TranscriptTurn {
	id: string
	at: string
	track: AudioTrack
	speaker: string
	text: string
	confirmedText?: string
	hypothesisText?: string
	translation?: string
	startMs: number
	endMs: number
	final: boolean
	refined?: boolean
	/** Runtime-only live calibration indicator (not persisted to Markdown or Cloud Sync). */
	calibrationStatus?: TurnCalibrationStatus
	overlap?: boolean
	paralinguistics?: TurnParalinguistics
}

export interface ActionItem {
	id: string
	text: string
	owner?: string
	done: boolean
}

export type WorkspaceBlock =
	| {
			id: string
			type: 'markdown'
			content: string
			anchors: string[]
			revision: number
	  }
	| {
			id: string
			type: 'list'
			style: 'bullet' | 'ordered' | 'checklist'
			items: Array<{ text: string; checked?: boolean }>
			anchors: string[]
			revision: number
	  }
	| {
			id: string
			type: 'diagram'
			caption: string
			code: string
			steps: string[]
			anchors: string[]
			revision: number
	  }
	| {
			id: string
			type: 'wireframe'
			title: string
			layout: Record<string, unknown>
			anchors: string[]
			revision: number
	  }

export interface TimelineNode {
	id: string
	time: string
	title: string
	blocks: WorkspaceBlock[]
}

export interface ExecutiveSummary {
	overview: string
	decisions: string[]
	actions: ActionItem[]
}

export type WorkspaceEntityKind = 'person' | 'project' | 'org' | 'term'

export interface WorkspaceEntity {
	id: string
	name: string
	kind: WorkspaceEntityKind
	aliases: string[]
	speakerLabel?: string
	relation?: string
}

export interface WorkspaceDocument {
	meetingId: string
	revision: number
	executiveSummary: ExecutiveSummary
	entities: WorkspaceEntity[]
	timelineNodes: TimelineNode[]
}

export type AnnotationStatus = 'pending' | 'revising' | 'applied' | 'failed'

export interface UserAnnotation {
	id: string
	meetingId: string
	scope: 'transcript' | 'workspace' | 'notes'
	targetId: string
	quote: string
	note: string
	status: AnnotationStatus
	result?: string
	createdAt: string
}

export interface MeetingChapter {
	at: number
	label: string
}

export interface PostMeetingNotes {
	overview: string
	decisions: string[]
	actions: ActionItem[]
	risks: string[]
	chapters: MeetingChapter[]
}

export interface RosoProgressState {
	lastProcessedTurnId?: string
	lastProcessedTurnSeq: number
	incrementalRunsSinceConsolidation: number
	turnsSinceConsolidation: number
	charsSinceConsolidation: number
	annotationsSinceConsolidation: number
	dirtyTurnIds?: string[]
	notesStale?: boolean
	lastRunAt?: string
	lastConsolidatedAt?: string
}

export type CandyAvatarTone =
	'berry' | 'peach' | 'honey' | 'mint' | 'sky' | 'cobalt' | 'lavender' | 'orchid' | 'lime' | 'coral'

export const CANDY_AVATAR_TONES: readonly CandyAvatarTone[] = [
	'berry',
	'peach',
	'honey',
	'mint',
	'sky',
	'cobalt',
	'lavender',
	'orchid',
	'lime',
	'coral',
]

export interface PersonProfile {
	id: string
	name: string
	aliases: string[]
	avatar?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone
	meetingCount?: number
	createdAt: string
	updatedAt: string
}

export interface MeetingAttendee {
	personId?: string
	name: string
	avatar?: string
	title?: string
	background?: string
	email?: string
}

export interface ExternalContextSection {
	id: string
	title?: string
	content: string
	updatedAt: string
}

export type MeetingDocKind = 'context' | 'report' | 'asr-diff' | 'note'

export const MEETING_DOC_KINDS: readonly MeetingDocKind[] = [
	'context',
	'report',
	'asr-diff',
	'note',
]

export interface MeetingDocSummary {
	meetingId: string
	slug: string
	kind: MeetingDocKind
	title: string
	source: string
	revision: number
	sortOrder: number
	byteLength: number
	sourceTranscriptRevision?: number
	createdAt: string
	updatedAt: string
}

export interface MeetingDocRecord extends MeetingDocSummary {
	content: string
}

export interface MeetingDocTombstone {
	slug: string
	lastRevision: number
	deletedAt: string
}

export interface MeetingRevisions {
	metaRevision: number
	transcriptRevision: number
	notesRevision: number
	workspaceRevision: number
	docGeneration?: number
}

export type ComputeTranscribeEngine = 'mai' | 'kiwy' | 'gemini'

export const COMPUTE_TRANSCRIBE_ENGINES: readonly ComputeTranscribeEngine[] = [
	'mai',
	'kiwy',
	'gemini',
]

export interface AudioTrackDescriptor {
	track: AudioTrack
	available: boolean
	storage: 'local_wav' | 'local_m4a' | 'remote_blob' | 'missing'
	codec: string
	sampleRate?: number
	channels?: number
	durationMs: number
	dataBytes: number
	audioEtag?: string
	transcribable: boolean
	unavailableReason?: string
}

export interface MeetingAudioInfo {
	meetingId: string
	recordingActive: boolean
	configuredEngines: ComputeTranscribeEngine[]
	tracks: AudioTrackDescriptor[]
}

export interface ComputeTranscribePhrase {
	speaker: number
	locale: string
	startMs: number
	endMs: number
	durationMs: number
	text: string
	timed: boolean
}

export interface ComputeTranscribeResult {
	meetingId: string
	track: AudioTrack
	engine: ComputeTranscribeEngine
	audioEtag: string
	fromMs: number
	toMs: number
	durationMs: number
	chunkCount: number
	phrases: ComputeTranscribePhrase[]
}

export interface MeetingResourceHashes {
	metaScalarHash: string
	metaKeyHashes: Record<string, string>
	transcriptHash: string
	notesHash: string
	docHashes: Record<string, string>
}

export interface MeetingLifecycleFlags {
	starting: boolean
	finalizing: boolean
	notesReady: boolean
	editableForPreSync: boolean
}

export interface AggregatedActionItem {
	meetingId: string
	meetingTitle: string
	seriesId?: string
	seriesName?: string
	meetingUpdatedAt: string
	action: ActionItem
	source: 'notes' | 'workspace' | 'both'
}

export interface MeetingSummary {
	id: string
	title: string
	scene: MeetingScene
	status: MeetingStatus
	mode: RecordingMode
	languages: string
	dirName: string
	parentMeetingId?: string
	parentTitle?: string
	seriesId?: string
	seriesName?: string
	seriesColor?: TagColor
	tagIds: string[]
	agenda: string
	description: string
	durationSec: number
	artifactCount: number
	snippet: string
	overview: string
	decisions: string[]
	translation: TranslationSettings
	sourceDeviceId?: string
	sourceDeviceName?: string
	scheduledStartAt?: string
	scheduledEndAt?: string
	attendance?: MeetingAttendance
	externalKey?: string
	attendees?: MeetingAttendee[]
	metadata?: Record<string, unknown>
	lifecycle?: MeetingLifecycleFlags
	recordingActive?: boolean
	turnCount?: number
	metaRevision?: number
	transcriptRevision?: number
	notesRevision?: number
	workspaceRevision?: number
	docSlugs?: string[]
	syncStatus?: MeetingSyncStatus
	syncVersion?: number
	syncedAt?: string
	createdAt: string
	updatedAt: string
}

export interface MeetingDetail extends MeetingSummary {
	turns: TranscriptTurn[]
	workspace: WorkspaceDocument
	annotations: UserAnnotation[]
	notes: PostMeetingNotes
	docs?: MeetingDocRecord[]
	pluginRuns: PluginRunRecord[]
	hasAudio: { mic: boolean; remote: boolean }
	rosoProgress?: RosoProgressState
}

export interface LlmConfig {
	baseUrl: string
	model: string
	reasoningEffort: ReasoningEffort
	apiKey: string
}

export interface PublicLlmConfig {
	baseUrl: string
	model: string
	reasoningEffort: ReasoningEffort
	hasApiKey: boolean
}

export type SttProviderType = 'gemini' | 'mai' | 'mock'

export type BatchSttProviderType = 'auto' | 'kiwy'

export type AudioDestinationPolicy = 'cloud_allowed' | 'local_only'

export type SttApiKeySource = 'custom' | 'env' | 'magpie' | 'none'

export type MaiConfigSource = 'custom' | 'env' | 'larky' | 'none'

export type AudioIntelProfile = 'off' | 'diarization' | 'full'

export type ParalinguisticProvider = 'decision2' | 'audio_jev' | 'off'

export type CloudSyncAudioPolicy = 'compressed' | 'wav' | 'off'

export type CloudSyncPhase = 'disabled' | 'idle' | 'syncing' | 'error' | 'offline'

export interface CloudSyncSettings {
	enabled: boolean
	endpoint: string
	deviceId: string
	deviceName: string
	userId: string
	userEmail: string
	refreshToken: string
	audioPolicy: CloudSyncAudioPolicy
}

export interface PublicCloudSyncSettings {
	enabled: boolean
	connected: boolean
	endpoint: string
	deviceId: string
	deviceName: string
	userEmail: string
	audioPolicy: CloudSyncAudioPolicy
}

export interface CloudSyncStatus {
	enabled: boolean
	connected: boolean
	endpoint: string
	userEmail: string
	deviceId: string
	deviceName: string
	audioPolicy: CloudSyncAudioPolicy
	phase: CloudSyncPhase
	lastSyncAt: string | null
	lastCursor: number
	pendingCount: number
	lastError: string | null
}

export interface CloudSyncDevice {
	id: string
	name: string
	platform: string
	createdAt: string
	lastSeenAt: string
	revokedAt: string | null
	current: boolean
}

export interface LocalSyncBlobItem {
	kind: 'audio' | 'artifact'
	slot: string
	sha256: string
	mimeType: string
	sizeBytes: number
	codec: string
	uploaded: boolean
	localRelPath: string
	updatedAt: string
}

export interface LocalSyncMeetingItem {
	id: string
	title: string
	scene: MeetingScene
	status: MeetingStatus
	durationSec: number
	createdAt: string
	updatedAt: string
	sourceDeviceId: string
	sourceDeviceName: string
	syncStatus: MeetingSyncStatus
	cloudVersion: number
	syncedAt: string | null
	blobCount: number
	audioUploadedCount: number
	artifactUploadedCount: number
	blobBytes: number
	blobs: LocalSyncBlobItem[]
}

export interface LocalSyncInventory {
	counts: {
		totalMeetings: number
		syncedMeetings: number
		pendingMeetings: number
		localMeetings: number
		liveMeetings: number
		tags: number
		series: number
		glossaryTerms: number
		vaultAiThreads: number
		audioBlobs: number
		artifactBlobs: number
		totalBlobBytes: number
	}
	meetings: LocalSyncMeetingItem[]
}

export interface RemoteCloudSyncMeeting {
	id: string
	title: string
	scene: string
	status: string
	dirName: string
	version: number
	durationSec: number
	createdAt: string
	updatedAt: string
	sourceDeviceId: string
	sourceDeviceName: string
	blobCount: number
	blobBytes: number
	audioCount: number
	artifactCount: number
}

export interface RemoteCloudSyncOverview {
	user: {
		id: string
		email: string
		latestSeq: number
	}
	counts: {
		meetings: number
		tags: number
		series: number
		glossaryTerms: number
		vaultAiThreads?: number
		blobs: number
		totalBlobBytes: number
	}
	meetings: RemoteCloudSyncMeeting[]
	devices: CloudSyncDevice[]
}

export interface CloudSyncOverviewPayload {
	status: CloudSyncStatus
	local: LocalSyncInventory
	remote: RemoteCloudSyncOverview | null
	remoteError: string | null
}

export interface AudioIntelSettings {
	enabled: boolean
	profile: AudioIntelProfile
	diarizationModel: string
	audioJevModel: string
	paralinguisticProvider?: ParalinguisticProvider
}

export interface AudioIntelHealth {
	reachable: boolean
	profile: AudioIntelProfile
	gatewayUrl: string
	diarization: {
		ready: boolean
		model: string
		activeSessions: number
		vramMb: number
	}
	audioJev: {
		ready: boolean
		model: string
		loaded: boolean
		vramMb: number
	}
	error?: string
}

export interface AppSettings {
	workspaceRootDir: string
	theme: 'light' | 'dark'
	locale: UiLocale
	llm: LlmConfig
	translationLlm: LlmConfig
	stt: {
		provider: SttProviderType
		baseUrl: string
		apiKey: string
		streamingModel: string
		batchModel: string
		maiBaseUrl: string
		maiApiKey: string
		maiStreamingDeployment: string
		maiFastModel: string
		batchProvider: BatchSttProviderType
		privacyRoute?: AudioDestinationPolicy
		kiwyBaseUrl: string
		kiwyModel: string
	}
	audioIntel: AudioIntelSettings
	translation: TranslationSettings
	liveTranslate: LiveTranslateSettings
	cloudSync: CloudSyncSettings
	enabledPlugins: string[]
}

export interface PublicAppSettings {
	workspaceRootDir: string
	theme: 'light' | 'dark'
	locale: UiLocale
	llm: PublicLlmConfig
	translationLlm: PublicLlmConfig
	stt: {
		provider: SttProviderType
		baseUrl: string
		hasApiKey: boolean
		apiKeySource: SttApiKeySource
		streamingModel: string
		batchModel: string
		maiBaseUrl: string
		hasMaiApiKey: boolean
		maiApiKeySource: MaiConfigSource
		maiStreamingDeployment: string
		maiFastModel: string
		batchProvider: BatchSttProviderType
		privacyRoute?: AudioDestinationPolicy
		kiwyBaseUrl: string
		kiwyModel: string
	}
	audioIntel: AudioIntelSettings
	translation: TranslationSettings
	liveTranslate: PublicLiveTranslateSettings
	cloudSync: PublicCloudSyncSettings
	enabledPlugins: string[]
	stats: {
		meetingCount: number
		turnCount: number
	}
}

export type PluginScope = 'meeting' | 'workspace'
export type PluginStage = 'pre' | 'live' | 'post'

export interface PluginInputField {
	type: 'text' | 'select' | 'number' | 'boolean' | 'multiselect'
	label: string
	options?: string[]
	default?: string | number | boolean | string[]
	min?: number
	max?: number
}

export interface PluginCommandSpec {
	id: string
	scope: PluginScope
	stage?: PluginStage
	label: string
	inputSchema?: Record<string, PluginInputField>
}

export interface PluginManifest {
	id: string
	name: string
	version: string
	description: string
	source?: 'builtin' | 'workspace'
	runtime: { kind: 'node'; entry: string } | { kind: 'stdio'; command: string; args: string[] }
	scopes: PluginScope[]
	stages?: PluginStage[]
	permissions: string[]
	commands: PluginCommandSpec[]
}

export interface PluginSlide {
	title: string
	bullets: string[]
	notes: string
}

export interface WhiteboardViewerStats {
	topics: number
	speakers: number
	viewpoints: number
	nodes: number
	truncated?: boolean
}

export type PluginResult =
	| {
			kind: 'markdown'
			title: string
			content: string
	  }
	| {
			kind: 'html-preview'
			title: string
			artifactRelPath: string
	  }
	| {
			kind: 'slides'
			title: string
			slides: PluginSlide[]
	  }
	| {
			kind: 'file'
			title: string
			fileName: string
			mimeType: string
			sizeBytes: number
			artifactRelPath: string
	  }
	| {
			kind: 'note-suggestion'
			title: string
			targetId: string
			suggestedNote: string
	  }
	| {
			kind: 'viewer'
			viewerId: 'meeting-whiteboard-v1'
			schemaVersion: 1
			title: string
			dataArtifactRelPath: string
			previewSvgRelPath?: string
			sha256: string
			sizeBytes: number
			localOnly?: boolean
			stats?: WhiteboardViewerStats
	  }

export interface PluginRunRecord {
	runId: string
	pluginId: string
	commandId: string
	scope: PluginScope
	meetingIds: string[]
	status: 'queued' | 'running' | 'succeeded' | 'failed'
	steps: string[]
	currentStep: number
	results: PluginResult[]
	error?: string
	cancelled?: boolean
	localOnly?: boolean
	createdAt: string
}

export type AiTelemetryKind =
	| 'batch'
	| 'stt'
	| 'diarization'
	| 'audio_jev'
	| 'workspace'
	| 'translation'
	| 'live_translate'
	| 'notes'
	| 'copilot'

export type AiTelemetryStatus = 'running' | 'ok' | 'wait' | 'split' | 'fallback' | 'error'

export type SubsystemHealth = 'ok' | 'busy' | 'idle' | 'error'

export interface AiTelemetryEntry {
	id: string
	at: string
	kind: AiTelemetryKind
	status: AiTelemetryStatus
	label: string
	detail?: string
	model?: string
	latencyMs?: number
	meetingId?: string
}

export type SearchMatchSource =
	'title' | 'meta' | 'tag' | 'series' | 'transcript' | 'notes' | 'workspace' | 'annotation'

export type SearchScope = 'all' | 'meta' | 'content'

export interface VaultSearchHit {
	meeting: MeetingSummary
	score: number
	matchedSources: SearchMatchSource[]
	excerpt: string
	matchedTurn?: {
		id: string
		at: string
		startMs: number
		speaker: string
	}
}

export interface LiveTranscriptTail {
	track: AudioTrack
	turn: TranscriptTurn | null
}

export type LiveWsEvent =
	| {
			type: 'audio_level'
			meetingId: string
			mic: number
			remote: number
	  }
	| {
			type: 'transcript_interim'
			meetingId: string
			turn: TranscriptTurn
	  }
	| {
			type: 'transcript_committed'
			meetingId: string
			turn: TranscriptTurn
			/** Explicit residual caption update; omitted on metadata/enrichment writebacks so live speech is never erased. */
			tail?: LiveTranscriptTail
	  }
	| {
			type: 'transcript_updated'
			meetingId: string
			turns: TranscriptTurn[]
			tails?: LiveTranscriptTail[]
			glossaryAdds?: string[]
	  }
	| {
			type: 'transcript_calibration_state'
			meetingId: string
			turnIds: string[]
			status: TurnCalibrationStatus
	  }
	| {
			type: 'workspace_updated'
			meetingId: string
			workspace: WorkspaceDocument
			focusId?: string
			toolLabel?: string
	  }
	| {
			type: 'ai_status'
			meetingId: string
			busy: boolean
			label: string
			countdown: number
	  }
	| {
			type: 'annotation_updated'
			meetingId: string
			annotation: UserAnnotation
	  }
	| {
			type: 'meeting_status'
			meeting: MeetingSummary
	  }
	| {
			type: 'meeting_deleted'
			meetingId: string
	  }
	| {
			type: 'tags_updated'
			tags: WorkspaceTag[]
	  }
	| {
			type: 'series_updated'
			series: MeetingSeries[]
	  }
	| {
			type: 'notes_updated'
			meetingId: string
			notes: PostMeetingNotes
			notesRevision?: number
	  }
	| {
			type: 'documents_updated'
			meetingId: string
			docs: MeetingDocSummary[]
	  }
	| {
			type: 'idle_warning'
			meetingId: string
			idleSec: number
			autoEndInSec: number
			autoEndAtMs: number
	  }
	| {
			type: 'idle_cleared'
			meetingId: string
	  }
	| {
			type: 'auto_end_prompt'
			meetingId: string
			reason: string
			countdownSec: number
			autoEndAtMs: number
	  }
	| {
			type: 'auto_end_cleared'
			meetingId: string
	  }
	| {
			type: 'meeting_auto_ended'
			meetingId: string
			reason: 'idle_timeout' | 'ai_farewell'
			idleSec: number
			summaryReason?: string
	  }
	| {
			type: 'plugin_run'
			run: PluginRunRecord
	  }
	| {
			type: 'telemetry_event'
			entry: AiTelemetryEntry
	  }
	| {
			type: 'live_translate_status'
			meetingId: string
			state: MeetingLiveTranslateState
	  }
	| {
			type: 'live_translate_flush'
			meetingId: string
	  }
	| {
			type: 'sync_status'
			status: CloudSyncStatus
	  }
	| {
			type: 'glossary_updated'
			terms: string[]
	  }
	| {
			type: 'usage_updated'
			meetingId: string | null
	  }
	| {
			type: 'vault_ai_threads_updated'
			threads: VaultAiThreadSummary[]
	  }
	| {
			type: 'vault_ai_thread_updated'
			thread: VaultAiThreadDetail
	  }
	| {
			type: 'vault_ai_thread_deleted'
			threadId: string
	  }
	| {
			type: 'people_updated'
			people: PersonProfile[]
	  }

export type VaultAiMode = 'qa' | 'compare' | 'actions' | 'timeline'

export interface VaultAiScope {
	range: StatsRange
	scene: MeetingScene | null
	seriesId: string | null
	tagIds: string[]
	meetingIds: string[]
}

export interface VaultAiCitation {
	meetingId: string
	title: string
	scene: MeetingScene
	createdAt: string
	excerpt?: string
	turnAt?: string
	turnStartSec?: number
}

export interface VaultAiToolTrace {
	name: string
	summary: string
}

export interface VaultAiMessage {
	id: string
	threadId: string
	seq: number
	role: 'user' | 'assistant'
	content: string
	mode: VaultAiMode
	citations: VaultAiCitation[]
	toolTrace: VaultAiToolTrace[]
	scopeMeetingCount: number
	model: string
	reasoningEffort?: ReasoningEffort
	latencyMs: number
	inputTokens: number
	outputTokens: number
	createdAt: string
}

export type VaultAiThreadSyncStatus = 'synced' | 'pending' | 'local'

export interface VaultAiThreadSummary {
	id: string
	title: string
	pinned: boolean
	mode: VaultAiMode
	reasoningEffort: ReasoningEffort
	scope: VaultAiScope
	messageCount: number
	lastMessagePreview: string
	lastMessageRole: 'user' | 'assistant' | null
	createdAt: string
	updatedAt: string
	syncStatus?: VaultAiThreadSyncStatus
	syncVersion?: number
	syncedAt?: string | null
}

export interface VaultAiThreadDetail extends VaultAiThreadSummary {
	messages: VaultAiMessage[]
}

export type UsageCategory =
	| 'stt_stream'
	| 'stt_batch'
	| 'llm_workspace'
	| 'llm_notes'
	| 'llm_translation'
	| 'llm_copilot'
	| 'llm_plugin'
	| 'live_translate'
	| 'diarization'
	| 'turn_detection'
	| 'audio_jev'

export type UsageEventStatus = 'ok' | 'fallback' | 'error'

export interface UsageEventInput {
	meetingId?: string | null
	category: UsageCategory
	operation: string
	provider?: string
	model?: string
	status?: UsageEventStatus
	requestCount?: number
	toolCalls?: number
	inputTokens?: number
	outputTokens?: number
	cachedTokens?: number
	tokenEstimated?: boolean
	inputChars?: number
	outputChars?: number
	audioMs?: number
	outputAudioMs?: number
	inputBytes?: number
	outputBytes?: number
	latencyMs?: number
	createdAt?: string
}

export interface UsageEventRecord {
	id: string
	meetingId: string | null
	category: UsageCategory
	operation: string
	provider: string
	model: string
	status: UsageEventStatus
	requestCount: number
	toolCalls: number
	inputTokens: number
	outputTokens: number
	cachedTokens: number
	tokenEstimated: boolean
	inputChars: number
	outputChars: number
	audioMs: number
	outputAudioMs: number
	inputBytes: number
	outputBytes: number
	latencyMs: number
	createdAt: string
}

export interface UsageCategoryBreakdown {
	category: UsageCategory
	requests: number
	errors: number
	toolCalls: number
	inputTokens: number
	outputTokens: number
	cachedTokens: number
	totalTokens: number
	estimatedTokens: boolean
	inputChars: number
	outputChars: number
	audioMs: number
	outputAudioMs: number
	inputBytes: number
	outputBytes: number
	totalLatencyMs: number
	avgLatencyMs: number
	maxLatencyMs: number
}

export interface UsageModelBreakdown {
	provider: string
	model: string
	category: UsageCategory
	requests: number
	errors: number
	inputTokens: number
	outputTokens: number
	cachedTokens: number
	totalTokens: number
	audioMs: number
	avgLatencyMs: number
}

export interface MeetingResourceMetrics {
	durationSec: number
	turnCount: number
	transcriptChars: number
	translationChars: number
	annotationCount: number
	pluginRunCount: number
	artifactCount: number
	micAudioBytes: number
	remoteAudioBytes: number
	audioBytes: number
	artifactBytes: number
	workspaceChars: number
	notesChars: number
}

export interface UsageTotals {
	requests: number
	errors: number
	toolCalls: number
	inputTokens: number
	outputTokens: number
	cachedTokens: number
	totalTokens: number
	hasEstimatedTokens: boolean
	inputChars: number
	outputChars: number
	audioMs: number
	outputAudioMs: number
	inputBytes: number
	outputBytes: number
	totalLatencyMs: number
	avgLatencyMs: number
	p95LatencyMs: number
}

export interface MeetingUsageSummary {
	meetingId: string
	title: string
	scene: MeetingScene
	status: MeetingStatus
	mode: RecordingMode
	createdAt: string
	resources: MeetingResourceMetrics
	totals: UsageTotals
	byCategory: UsageCategoryBreakdown[]
	byModel: UsageModelBreakdown[]
	recentEvents: UsageEventRecord[]
}

export type StatsRange = '7d' | '30d' | '90d' | 'all'

export interface StatsDailyPoint {
	date: string
	meetings: number
	durationSec: number
	requests: number
	errors: number
	totalTokens: number
	audioMs: number
}

export interface StatsSceneBreakdown {
	scene: MeetingScene
	meetings: number
	durationSec: number
	transcriptChars: number
	requests: number
	totalTokens: number
}

export interface StatsMeetingRow {
	id: string
	title: string
	scene: MeetingScene
	status: MeetingStatus
	mode: RecordingMode
	durationSec: number
	turnCount: number
	transcriptChars: number
	audioBytes: number
	artifactBytes: number
	requests: number
	errors: number
	totalTokens: number
	audioMs: number
	avgLatencyMs: number
	createdAt: string
}

export interface WorkspaceUsageOverview extends UsageTotals {
	meetingsCount: number
	liveCount: number
	completedCount: number
	totalDurationSec: number
	totalTurns: number
	totalTranscriptChars: number
	totalTranslationChars: number
	totalAnnotations: number
	totalArtifacts: number
	totalAudioBytes: number
	totalArtifactBytes: number
}

export interface WorkspaceUsageStats {
	range: StatsRange
	scene: MeetingScene | null
	sinceIso: string | null
	overview: WorkspaceUsageOverview
	byCategory: UsageCategoryBreakdown[]
	byModel: UsageModelBreakdown[]
	byScene: StatsSceneBreakdown[]
	dailyTrend: StatsDailyPoint[]
	meetings: StatsMeetingRow[]
}
