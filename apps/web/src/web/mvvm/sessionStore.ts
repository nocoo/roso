import type {
	AggregatedActionItem,
	AiTelemetryEntry,
	AudioIntelHealth,
	AudioTrack,
	CloudSyncDevice,
	CloudSyncOverviewPayload,
	CloudSyncStatus,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	LiveWsEvent,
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
	UpdateMeetingLiveTranslateInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultSearchHit,
	WorkspaceTag,
	WorkspaceUsageStats,
} from '../../shared/types.ts'
import type { WhiteboardArtifact } from '../../shared/whiteboard/types.ts'
import {
	type AppRoute,
	deriveRouteFromState,
	formatAppRoute,
	isExplicitInitialRoute,
	parseAppRoute,
} from '../viewmodels/appRoute.ts'
import {
	type AppViewTab,
	applyOptimisticActionStatus,
	applyOptimisticLiveTranslatePatch,
	applyOptimisticMeetingPatch,
	applyOptimisticSpeakerOverride,
	applyOptimisticTagReorder,
	applyOptimisticTranslationPatch,
	createInitialSessionState,
	hydrateMeetingDetail,
	type MeetingSessionState,
	mergeTelemetryEntries,
	reduceLiveWsEvent,
	type SettingsTab,
} from '../viewmodels/sessionState.ts'
import type {
	ConnectionTestTarget,
	CreateMeetingFormInput,
	CreateScheduledMeetingInput,
	FrameSchedulerPort,
	MeetingTransportPort,
	NavigationHistoryPort,
	NavigationLocationSnapshot,
	NotificationPort,
	SaveSettingsPatch,
	SpeakerOverrideInput,
	SpeakerOverrideResult,
	UpdateMeetingDetailsPatch,
	UpdatePersonPayload,
	UpsertPersonPayload,
} from './types.d.ts'

export interface SessionStoreMeta {
	loading: boolean
	busyAction: boolean
	error: string | null
	transportMode: 'daemon' | 'offline'
}

export interface SessionStoreSnapshot {
	state: MeetingSessionState
	meta: SessionStoreMeta
}

export interface MeetingSessionCommands {
	setView(view: AppViewTab): void
	setSettingsTab(tab: SettingsTab): void
	setSelectedTagId(tagId: string | null, switchToMeetings?: boolean): void
	selectMeeting(meetingId: string, switchView?: AppViewTab): Promise<void>
	navigateToUrl(href: string): void
	replaceRoute(route: AppRoute): void
	goBack(): void
	createAndStartMeeting(input: CreateMeetingFormInput): Promise<MeetingDetail>
	createScheduledMeeting(input: CreateScheduledMeetingInput): Promise<MeetingDetail>
	pauseOrResumeLive(meetingId: string, currentStatus: string): Promise<MeetingDetail>
	resumeMeeting(meetingId: string): Promise<MeetingDetail>
	endLiveMeeting(meetingId: string): Promise<MeetingDetail>
	discardLiveMeeting(meetingId: string): Promise<void>
	deleteMeeting(meetingId: string): Promise<void>
	renameMeeting(meetingId: string, title: string): Promise<MeetingDetail>
	updateMeetingMeta(
		meetingId: string,
		patch: { seriesId?: string | null; tagIds?: string[] },
	): Promise<MeetingDetail>
	updateMeetingDetails(meetingId: string, patch: UpdateMeetingDetailsPatch): Promise<MeetingDetail>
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
		status?: 'open' | 'done' | 'all'
		seriesId?: string
		owner?: string
		limit?: number
	}): Promise<AggregatedActionItem[]>
	setActionStatus(meetingId: string, actionId: string, done: boolean): Promise<void>
	refreshOpenActionsCount(): Promise<void>
	createTag(input: { name: string; color?: TagColor }): Promise<WorkspaceTag>
	updateTag(tagId: string, patch: { name?: string; color?: TagColor }): Promise<WorkspaceTag>
	reorderTags(ids: string[]): Promise<void>
	deleteTag(tagId: string): Promise<void>
	createSeries(
		input: string | { name: string; color?: TagColor; description?: string },
	): Promise<MeetingSeries>
	updateSeries(
		seriesId: string,
		patch: { name?: string; color?: TagColor; description?: string },
	): Promise<MeetingSeries>
	deleteSeries(seriesId: string): Promise<void>
	upsertPerson(input: UpsertPersonPayload): Promise<PersonProfile>
	updatePerson(personId: string, patch: UpdatePersonPayload): Promise<PersonProfile>
	deletePerson(personId: string): Promise<void>
	mergePeople(sourceId: string, targetId: string): Promise<PersonProfile>
	linkPersonToMeeting(meetingId: string, personId: string): Promise<MeetingDetail>
	updateMeetingTranslation(meetingId: string, patch: Partial<TranslationSettings>): Promise<void>
	updateMeetingLiveTranslate(
		meetingId: string,
		patch: UpdateMeetingLiveTranslateInput,
	): Promise<MeetingLiveTranslateState>
	flushMeetingLiveTranslate(meetingId: string): Promise<MeetingLiveTranslateState>
	updateMeetingMode(meetingId: string, mode: RecordingMode): Promise<MeetingDetail>
	keepAliveMeeting(meetingId: string): Promise<void>
	overrideLiveSpeaker(
		meetingId: string,
		input: SpeakerOverrideInput,
	): Promise<SpeakerOverrideResult>
	toggleAction(meetingId: string, actionId: string): Promise<void>
	submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation>
	askCopilot(meetingId: string, question: string): Promise<string>
	selectVaultAiThread(threadId: string | null): Promise<VaultAiThreadDetail | null>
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
	regenerateNotes(meetingId: string, focus?: string): Promise<MeetingDetail>
	runPlugin(input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
	}): Promise<PluginRunRecord>
	startWhiteboardRun(meetingId: string): Promise<PluginRunRecord>
	cancelPluginRun(runId: string): Promise<void>
	fetchWhiteboardArtifact(
		meetingId: string,
		runId: string,
		signal?: AbortSignal,
	): Promise<WhiteboardArtifact>
	saveSettings(patch: SaveSettingsPatch): Promise<PublicAppSettings>
	testConnection(target: ConnectionTestTarget): Promise<{
		ok: boolean
		latencyMs: number
		message: string
		health?: AudioIntelHealth
	}>
	saveGlossary(terms: string[]): Promise<string[]>
	rebuildIndex(): Promise<{ rebuiltMeetings: number }>
	searchMeetings(query: string, signal?: AbortSignal): Promise<MeetingSummary[]>
	searchVault(query: string, scope?: SearchScope, signal?: AbortSignal): Promise<VaultSearchHit[]>
	revealArtifact(relPath: string): Promise<{ ok: boolean; fullPath: string }>
	startCloudSyncLogin(endpoint?: string, returnTo?: string): void
	fetchCloudSyncOverview(): Promise<CloudSyncOverviewPayload>
	triggerCloudSyncNow(): Promise<CloudSyncStatus>
	logoutCloudSync(revokeRemote?: boolean): Promise<CloudSyncStatus>
	listCloudSyncDevices(): Promise<CloudSyncDevice[]>
	revokeCloudSyncDevice(deviceId: string): Promise<CloudSyncDevice[]>
	fetchWorkspaceStats(range: StatsRange, scene: MeetingScene | null): Promise<WorkspaceUsageStats>
	fetchMeetingUsage(meetingId: string): Promise<MeetingUsageSummary>
}

export function createBrowserHistoryPort(): NavigationHistoryPort {
	return {
		readLocation(): NavigationLocationSnapshot {
			if (typeof window === 'undefined') {
				return { pathname: '/', search: '', rosoIdx: 0, origin: 'http://127.0.0.1' }
			}
			const rawState = window.history.state as { rosoIdx?: unknown } | null
			return {
				pathname: window.location.pathname,
				search: window.location.search,
				rosoIdx: typeof rawState?.rosoIdx === 'number' ? rawState.rosoIdx : 0,
				origin: window.location.origin,
			}
		},
		pushUrl(url: string, rosoIdx: number): void {
			if (typeof window === 'undefined') return
			window.history.pushState({ rosoIdx }, '', url)
		},
		replaceUrl(url: string, rosoIdx: number): void {
			if (typeof window === 'undefined') return
			window.history.replaceState({ rosoIdx }, '', url)
		},
		back(): void {
			if (typeof window === 'undefined') return
			window.history.back()
		},
		subscribePopState(listener: (rosoIdx: number) => void): () => void {
			if (typeof window === 'undefined') return () => {}
			const onPop = (ev: PopStateEvent) => {
				const raw = ev.state as { rosoIdx?: unknown } | null
				listener(typeof raw?.rosoIdx === 'number' ? raw.rosoIdx : 0)
			}
			window.addEventListener('popstate', onPop)
			return () => window.removeEventListener('popstate', onPop)
		},
	}
}

export function createMemoryHistoryPort(initialUrl = '/'): NavigationHistoryPort {
	const stack: Array<{ url: string; rosoIdx: number }> = [{ url: initialUrl, rosoIdx: 0 }]
	let cursor = 0
	const listeners = new Set<(rosoIdx: number) => void>()

	return {
		readLocation(): NavigationLocationSnapshot {
			const entry = stack[cursor] ?? { url: '/', rosoIdx: 0 }
			const parsed = new URL(entry.url, 'https://roso.dev.hexly.ai')
			return {
				pathname: parsed.pathname,
				search: parsed.search,
				rosoIdx: entry.rosoIdx,
				origin: parsed.origin,
			}
		},
		pushUrl(url: string, rosoIdx: number): void {
			stack.splice(cursor + 1)
			stack.push({ url, rosoIdx })
			cursor = stack.length - 1
		},
		replaceUrl(url: string, rosoIdx: number): void {
			stack[cursor] = { url, rosoIdx }
		},
		back(): void {
			if (cursor > 0) {
				cursor -= 1
				const idx = stack[cursor]?.rosoIdx ?? 0
				for (const fn of listeners) fn(idx)
			}
		},
		subscribePopState(listener: (rosoIdx: number) => void): () => void {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
	}
}

export function createDefaultFrameScheduler(): FrameSchedulerPort {
	return {
		schedule(callback: () => void): () => void {
			if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
				const id = window.requestAnimationFrame(() => callback())
				return () => window.cancelAnimationFrame(id)
			}
			const timer = setTimeout(callback, 16)
			return () => clearTimeout(timer)
		},
	}
}

const NOOP_NOTIFICATIONS: NotificationPort = {
	info() {},
	warning() {},
	danger() {},
	success() {},
}

export interface MeetingSessionStoreOptions {
	transport: MeetingTransportPort
	history?: NavigationHistoryPort
	notifications?: NotificationPort
	frameScheduler?: FrameSchedulerPort
	healthPollIntervalMs?: number
}

const MAX_STRUCTURAL_QUEUE = 1024
const MAX_DRAIN_PER_FRAME = 256

/**
 * Pure TypeScript observable ViewModel store with a frame-budgeted admission queue.
 * Zero React or DOM dependencies so extreme-workload tests run deterministically offline.
 */
export class MeetingSessionStore {
	readonly transport: MeetingTransportPort
	readonly commands: MeetingSessionCommands

	private readonly history: NavigationHistoryPort
	private readonly notifications: NotificationPort
	private readonly frameScheduler: FrameSchedulerPort
	private readonly listeners = new Set<() => void>()
	private readonly stickyQueryParams: URLSearchParams

	private snapshot: SessionStoreSnapshot
	private explicitInitialRoute: boolean
	private initialRoute: AppRoute
	private historyIdx: number
	private navSeq = 0
	private optimisticSeq = 0
	private detailAbort: AbortController | null = null
	private threadAbort: AbortController | null = null
	private bootAbort: AbortController | null = null
	private unsubscribeEvents: (() => void) | null = null
	private pollTimer: ReturnType<typeof setInterval> | null = null
	private active = false
	private lifecycleGen = 0

	private readonly pendingMeetingOverrides = new Map<
		string,
		{
			mode?: { value: RecordingMode; seq: number }
			status?: { value: MeetingDetail['status']; seq: number }
		}
	>()
	private audioActivity = {
		meetingId: null as string | null,
		micActive: false,
		remoteActive: false,
		lastMicQuant: 0,
		lastRemoteQuant: 0,
	}

	// Frame-budgeted O(1) indexed admission queue buffers
	private cancelScheduledFlush: (() => void) | null = null
	private admissionSeq = 0
	private lastDrainedStructuralSeq = 0
	private lastDrainMs = 0
	private lastQueuedFinalSeqByTrack: Record<AudioTrack, number> = { mic: 0, remote: 0 }
	private pendingAudioLevel: Extract<LiveWsEvent, { type: 'audio_level' }> | null = null
	private pendingInterims: Partial<
		Record<AudioTrack, { seq: number; event: Extract<LiveWsEvent, { type: 'transcript_interim' }> }>
	> = {}
	private pendingAiStatus: Extract<LiveWsEvent, { type: 'ai_status' }> | null = null
	private pendingTelemetry = new Map<string, AiTelemetryEntry>()
	private pendingStructuralBySeq = new Map<
		number,
		{ seq: number; event: LiveWsEvent; dedupKey: string | null }
	>()
	private pendingStructuralKeyToSeq = new Map<string, number>()
	private lastTurnBarrierSeqByMeeting = new Map<string, number>()
	private pendingEvictedDeletedIds = new Set<string>()
	private overflowReconcileNeeded = false
	private reconcileInFlight = false
	private cachedTurnIndex: {
		turnsRef: readonly TranscriptTurn[]
		map: Map<string, number>
	} | null = null
	private actionsRefreshInFlight = false
	private actionsRefreshDirty = false

	constructor(options: MeetingSessionStoreOptions) {
		this.transport = options.transport
		this.history = options.history ?? createBrowserHistoryPort()
		this.notifications = options.notifications ?? NOOP_NOTIFICATIONS
		this.frameScheduler = options.frameScheduler ?? createDefaultFrameScheduler()

		const loc = this.history.readLocation()
		this.stickyQueryParams = new URLSearchParams()
		const initSearch = new URLSearchParams(loc.search)
		for (const stickyKey of ['offline', 'standalone', 'stress']) {
			const val = initSearch.get(stickyKey)
			if (val !== null) {
				this.stickyQueryParams.set(stickyKey, val)
			}
		}

		this.initialRoute = parseAppRoute(loc.pathname, loc.search)
		this.explicitInitialRoute = isExplicitInitialRoute(loc.pathname, loc.search)
		this.historyIdx = loc.rosoIdx

		const base = createInitialSessionState()
		this.snapshot = {
			state: {
				...base,
				activeView: this.initialRoute.view,
				settingsTab: this.initialRoute.settingsTab ?? 'general',
				activeMeetingId: this.initialRoute.meetingId,
				selectedTagId: this.initialRoute.tagId,
				activeVaultAiThreadId: this.initialRoute.threadId ?? null,
			},
			meta: {
				loading: true,
				busyAction: false,
				error: null,
				transportMode: this.transport.mode,
			},
		}

		this.commands = this.buildCommands()
	}

	getSnapshot = (): SessionStoreSnapshot => this.snapshot

	getState = (): MeetingSessionState => this.snapshot.state

	getMeta = (): SessionStoreMeta => this.snapshot.meta

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	start(options?: { healthPollIntervalMs?: number }): void {
		if (this.active) return
		this.active = true
		const myGen = ++this.lifecycleGen
		const unsubPop = this.history.subscribePopState((rosoIdx) => {
			this.historyIdx = rosoIdx
			const loc = this.history.readLocation()
			this.applyRoute(parseAppRoute(loc.pathname, loc.search), 'pop')
		})
		const unsubWs = this.transport.subscribeLiveEvents({
			onEvent: (ev) => this.enqueueLiveEvent(ev),
			onReconnect: () => {
				void this.syncLiveSnapshot(true)
			},
		})
		this.unsubscribeEvents = () => {
			unsubPop()
			unsubWs()
		}

		const pollMs = options?.healthPollIntervalMs ?? (this.transport.mode === 'daemon' ? 15_000 : 0)
		if (pollMs > 0) {
			this.pollTimer = setInterval(() => {
				if (typeof document !== 'undefined' && document.hidden) return
				void this.syncLiveSnapshot(false)
			}, pollMs)
		}

		void this.bootstrap({ lifecycleGen: myGen })
	}

	dispose(): void {
		if (!this.active) return
		this.active = false
		this.lifecycleGen += 1
		this.cancelScheduledFlush?.()
		this.cancelScheduledFlush = null
		this.bootAbort?.abort()
		this.bootAbort = null
		this.detailAbort?.abort()
		this.threadAbort?.abort()
		if (this.pollTimer !== null) {
			clearInterval(this.pollTimer)
			this.pollTimer = null
		}
		this.unsubscribeEvents?.()
		this.unsubscribeEvents = null
	}

	flushPendingEventsSync(): void {
		if (this.cancelScheduledFlush) {
			this.cancelScheduledFlush()
			this.cancelScheduledFlush = null
		}
		while (
			this.pendingStructuralBySeq.size > 0 ||
			this.pendingEvictedDeletedIds.size > 0 ||
			this.pendingAudioLevel !== null ||
			this.pendingAiStatus !== null ||
			this.pendingTelemetry.size > 0 ||
			this.pendingInterims.mic !== undefined ||
			this.pendingInterims.remote !== undefined
		) {
			this.drainAdmissionQueue(Number.POSITIVE_INFINITY)
		}
	}

	private publish(nextState: MeetingSessionState, nextMeta?: Partial<SessionStoreMeta>): void {
		const prev = this.snapshot
		const mergedMeta: SessionStoreMeta = nextMeta ? { ...prev.meta, ...nextMeta } : prev.meta
		const metaUnchanged =
			mergedMeta.loading === prev.meta.loading &&
			mergedMeta.busyAction === prev.meta.busyAction &&
			mergedMeta.error === prev.meta.error &&
			mergedMeta.transportMode === prev.meta.transportMode
		if (nextState === prev.state && metaUnchanged) {
			return
		}
		this.snapshot = {
			state: nextState,
			meta: metaUnchanged ? prev.meta : mergedMeta,
		}
		for (const listener of this.listeners) {
			listener()
		}
	}

	private updateState(updater: (prev: MeetingSessionState) => MeetingSessionState): void {
		this.publish(updater(this.snapshot.state))
	}

	private setMeta(patch: Partial<SessionStoreMeta>): void {
		this.publish(this.snapshot.state, patch)
	}

	private formatRouteWithStickyParams(route: AppRoute): string {
		const formatted = formatAppRoute(route)
		if ([...this.stickyQueryParams.keys()].length === 0) {
			return formatted
		}
		const parsed = new URL(formatted, 'https://roso.dev.hexly.ai')
		for (const [k, v] of this.stickyQueryParams.entries()) {
			if (!parsed.searchParams.has(k)) {
				parsed.searchParams.set(k, v)
			}
		}
		const qs = parsed.searchParams.toString()
		return `${parsed.pathname}${qs ? `?${qs}` : ''}`
	}

	private commitHistory(route: AppRoute, mode: 'push' | 'replace'): void {
		const nextUrl = this.formatRouteWithStickyParams(route)
		const loc = this.history.readLocation()
		const currentUrl = `${loc.pathname}${loc.search}`
		if (mode === 'push') {
			if (currentUrl === nextUrl) {
				this.history.replaceUrl(nextUrl, this.historyIdx)
				return
			}
			this.historyIdx += 1
			this.history.pushUrl(nextUrl, this.historyIdx)
			return
		}
		this.history.replaceUrl(nextUrl, this.historyIdx)
	}

	private async loadMeetingDetail(
		id: string,
		switchView?: AppViewTab,
		expectedNavSeq?: number,
		options?: { background?: boolean },
	): Promise<MeetingDetail> {
		const isBackground = Boolean(options?.background)
		if (isBackground) {
			if (
				(expectedNavSeq !== undefined && this.navSeq !== expectedNavSeq) ||
				this.snapshot.state.activeMeetingId !== id
			) {
				throw new Error('STALE_BACKGROUND_LOAD')
			}
			const detail = await this.transport.getMeetingDetail(id)
			if (
				!this.active ||
				(expectedNavSeq !== undefined && this.navSeq !== expectedNavSeq) ||
				this.snapshot.state.activeMeetingId !== id
			) {
				return detail
			}
			this.updateState((prev) => hydrateMeetingDetail(prev, detail))
			return detail
		}

		this.detailAbort?.abort()
		const controller = new AbortController()
		this.detailAbort = controller
		try {
			const detail = await this.transport.getMeetingDetail(id, controller.signal)
			if (controller.signal.aborted) return detail
			if (expectedNavSeq !== undefined && this.navSeq !== expectedNavSeq) {
				return detail
			}
			this.updateState((prev) => hydrateMeetingDetail(prev, detail, switchView))
			return detail
		} finally {
			if (this.detailAbort === controller) {
				this.detailAbort = null
			}
		}
	}

	private async loadVaultAiThread(
		threadId: string,
		expectedNavSeq?: number,
	): Promise<VaultAiThreadDetail> {
		this.threadAbort?.abort()
		const controller = new AbortController()
		this.threadAbort = controller
		try {
			const thread = await this.transport.getVaultAiThread(threadId, controller.signal)
			if (controller.signal.aborted) return thread
			if (expectedNavSeq !== undefined && this.navSeq !== expectedNavSeq) {
				return thread
			}
			this.updateState((prev) => ({
				...prev,
				activeVaultAiThreadId: thread.id,
				activeVaultAiThread: thread,
			}))
			return thread
		} finally {
			if (this.threadAbort === controller) {
				this.threadAbort = null
			}
		}
	}

	private scheduleActionsRefresh(): void {
		if (this.actionsRefreshInFlight) {
			this.actionsRefreshDirty = true
			return
		}
		this.actionsRefreshInFlight = true
		void this.transport
			.fetchActions({ status: 'open' })
			.then((data) => {
				if (this.active) {
					this.updateState((prev) =>
						prev.openActionsCount === data.total ? prev : { ...prev, openActionsCount: data.total },
					)
				}
			})
			.catch(() => {})
			.finally(() => {
				this.actionsRefreshInFlight = false
				if (this.actionsRefreshDirty && this.active) {
					this.actionsRefreshDirty = false
					this.scheduleActionsRefresh()
				}
			})
	}

	private applyRoute(route: AppRoute, mode: 'push' | 'replace' | 'pop'): void {
		const seq = ++this.navSeq
		if (mode !== 'pop') {
			this.commitHistory(route, mode)
		}

		if (route.view === 'meetings') {
			this.updateState((prev) => ({
				...prev,
				activeView: 'meetings',
				selectedTagId: route.tagId,
			}))
			return
		}

		if (route.view === 'vault-ai') {
			const targetThreadId = route.threadId ?? null
			if (!targetThreadId) {
				this.updateState((prev) => ({
					...prev,
					activeView: 'vault-ai',
					activeVaultAiThreadId: null,
					activeVaultAiThread: null,
				}))
				return
			}
			this.updateState((prev) => ({
				...prev,
				activeView: 'vault-ai',
				activeVaultAiThreadId: targetThreadId,
			}))
			if (this.snapshot.state.activeVaultAiThread?.id !== targetThreadId) {
				void this.loadVaultAiThread(targetThreadId, seq).catch(() => {
					if (this.navSeq !== seq) return
					this.updateState((prev) => ({
						...prev,
						activeView: 'vault-ai',
						activeVaultAiThreadId: null,
						activeVaultAiThread: null,
					}))
					this.commitHistory({ view: 'vault-ai', meetingId: null, tagId: null }, 'replace')
				})
			}
			return
		}

		if (
			route.view === 'upcoming' ||
			route.view === 'actions' ||
			route.view === 'people' ||
			route.view === 'tags' ||
			route.view === 'stats' ||
			route.view === 'sync'
		) {
			this.updateState((prev) => ({ ...prev, activeView: route.view }))
			return
		}

		if (route.view === 'settings') {
			this.updateState((prev) => ({
				...prev,
				activeView: 'settings',
				settingsTab: route.settingsTab ?? 'general',
			}))
			return
		}

		if (route.view === 'review' || route.view === 'live') {
			const view = route.view
			if (!route.meetingId) {
				this.updateState((prev) => ({
					...prev,
					activeView: view,
					...(view === 'review' ? { activeMeetingId: null, activeDetail: null } : {}),
				}))
				return
			}
			const targetId = route.meetingId
			this.updateState((prev) => ({
				...prev,
				activeView: view,
				activeMeetingId: targetId,
			}))
			if (this.snapshot.state.activeDetail?.id !== targetId) {
				void this.loadMeetingDetail(targetId, view, seq).catch(() => {
					if (this.navSeq !== seq) return
					this.updateState((prev) => ({
						...prev,
						activeView: view,
						activeMeetingId: null,
						activeDetail: null,
					}))
					this.commitHistory({ view, meetingId: null, tagId: null }, 'replace')
				})
			}
		}
	}

	async bootstrap(options?: { preserveView?: boolean; lifecycleGen?: number }): Promise<void> {
		const expectedGen = options?.lifecycleGen ?? this.lifecycleGen
		this.bootAbort?.abort()
		const bootController = new AbortController()
		this.bootAbort = bootController
		try {
			const data = await this.transport.fetchBootstrap(bootController.signal)
			if (!this.active || bootController.signal.aborted || this.lifecycleGen !== expectedGen) {
				return
			}

			const liveMtg = data.meetings.find((m) => m.status === 'live' || m.status === 'paused')
			const targetId = liveMtg?.id ?? data.meetings[0]?.id ?? null
			const initRoute = this.initialRoute
			const explicitInit = this.explicitInitialRoute
			const loc = this.history.readLocation()
			const hasPendingSyncQuery = new URLSearchParams(loc.search).has('sync')

			const liveTranslateMap: Record<string, MeetingLiveTranslateState> = {}
			for (const item of data.live.liveTranslateStates ?? []) {
				liveTranslateMap[item.meetingId] = item
			}

			this.updateState((prev) => ({
				...prev,
				meetings: data.meetings,
				settings: data.settings ?? prev.settings,
				glossary: data.glossary,
				tags: data.tags,
				series: data.series,
				people: data.people,
				vaultAiThreads: data.vaultAiThreads,
				openActionsCount: data.openActionsTotal,
				plugins: data.plugins,
				pluginRuns: data.pluginRuns,
				helperReachable: Boolean(data.live.helper?.reachable),
				helperPlaybackSupported: Boolean(data.live.helper?.playback),
				audioIntelHealth: data.live.audioIntel ?? prev.audioIntelHealth,
				daemonMemory: data.live.memory ?? prev.daemonMemory,
				cloudSync: data.live.cloudSync ?? prev.cloudSync,
				telemetry: mergeTelemetryEntries(prev.telemetry, data.live.recentTelemetry ?? []),
				liveTranslateByMeeting: {
					...prev.liveTranslateByMeeting,
					...liveTranslateMap,
				},
				activeView:
					options?.preserveView || explicitInit ? prev.activeView : liveMtg ? 'live' : 'meetings',
			}))

			if (!options?.preserveView) {
				if (explicitInit) {
					if (initRoute.meetingId) {
						try {
							await this.loadMeetingDetail(initRoute.meetingId, initRoute.view)
							if (!hasPendingSyncQuery) this.commitHistory(initRoute, 'replace')
						} catch {
							this.updateState((prev) => ({
								...prev,
								activeView: initRoute.view,
								activeMeetingId: null,
								activeDetail: null,
							}))
							if (!hasPendingSyncQuery) {
								this.commitHistory(
									{ view: initRoute.view, meetingId: null, tagId: null },
									'replace',
								)
							}
						}
					} else if (initRoute.view === 'live' && liveMtg) {
						await this.loadMeetingDetail(liveMtg.id, 'live')
						if (!hasPendingSyncQuery) {
							this.commitHistory({ view: 'live', meetingId: liveMtg.id, tagId: null }, 'replace')
						}
					} else if (initRoute.view === 'vault-ai') {
						const threadId = initRoute.threadId ?? data.vaultAiThreads[0]?.id ?? null
						if (threadId) {
							try {
								await this.loadVaultAiThread(threadId)
								if (!hasPendingSyncQuery) {
									this.commitHistory(
										{ view: 'vault-ai', meetingId: null, tagId: null, threadId },
										'replace',
									)
								}
							} catch {
								this.updateState((prev) => ({
									...prev,
									activeView: 'vault-ai',
									activeVaultAiThreadId: null,
									activeVaultAiThread: null,
								}))
								if (!hasPendingSyncQuery) {
									this.commitHistory({ view: 'vault-ai', meetingId: null, tagId: null }, 'replace')
								}
							}
						} else if (!hasPendingSyncQuery) {
							this.commitHistory(initRoute, 'replace')
						}
						if (targetId) {
							await this.loadMeetingDetail(targetId).catch(() => {})
						}
					} else {
						if (initRoute.view !== 'review' && targetId) {
							await this.loadMeetingDetail(targetId).catch(() => {})
						}
						if (!hasPendingSyncQuery) {
							this.commitHistory(initRoute, 'replace')
						}
					}
				} else if (liveMtg) {
					await this.loadMeetingDetail(liveMtg.id, 'live')
					if (!hasPendingSyncQuery) {
						this.commitHistory({ view: 'live', meetingId: liveMtg.id, tagId: null }, 'replace')
					}
				} else {
					if (targetId) {
						await this.loadMeetingDetail(targetId).catch(() => {})
					}
					if (!hasPendingSyncQuery) {
						this.commitHistory({ view: 'meetings', meetingId: null, tagId: null }, 'replace')
					}
				}
			} else if (targetId) {
				await this.loadMeetingDetail(targetId).catch(() => {})
			}
			this.setMeta({ error: null, loading: false })
		} catch (err) {
			if (!this.active || bootController.signal.aborted || this.lifecycleGen !== expectedGen) {
				return
			}
			this.setMeta({
				error: err instanceof Error ? err.message : '加载工作区失败',
				loading: false,
			})
		} finally {
			if (this.bootAbort === bootController) {
				this.bootAbort = null
			}
		}
	}

	async syncLiveSnapshot(includeActiveMeeting = false): Promise<void> {
		const expectedGen = this.lifecycleGen
		const navBefore = this.navSeq
		try {
			const activeId = this.snapshot.state.activeMeetingId
			const [liveData, meetings] = await Promise.all([
				this.transport.fetchLiveHealth(),
				includeActiveMeeting ? this.transport.listMeetings() : Promise.resolve(null),
			])
			if (!this.active || this.lifecycleGen !== expectedGen) return
			const liveTranslatePatch: Record<string, MeetingLiveTranslateState> = {}
			for (const item of liveData.liveTranslateStates ?? []) {
				liveTranslatePatch[item.meetingId] = item
			}
			this.updateState((prev) => ({
				...prev,
				...(meetings ? { meetings } : {}),
				helperReachable: Boolean(liveData.helper?.reachable),
				helperPlaybackSupported: Boolean(liveData.helper?.playback),
				audioIntelHealth: liveData.audioIntel ?? prev.audioIntelHealth,
				daemonMemory: liveData.memory ?? prev.daemonMemory,
				cloudSync: liveData.cloudSync ?? prev.cloudSync,
				telemetry: liveData.recentTelemetry
					? mergeTelemetryEntries(prev.telemetry, liveData.recentTelemetry)
					: prev.telemetry,
				liveTranslateByMeeting: {
					...prev.liveTranslateByMeeting,
					...liveTranslatePatch,
				},
			}))
			if (
				includeActiveMeeting &&
				activeId &&
				this.navSeq === navBefore &&
				this.snapshot.state.activeMeetingId === activeId
			) {
				if (meetings && !meetings.some((m) => m.id === activeId)) {
					const prevView = this.snapshot.state.activeView
					const prevTagId = this.snapshot.state.selectedTagId
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, { type: 'meeting_deleted', meetingId: activeId }),
					)
					if (prevView === 'live' || prevView === 'review') {
						this.commitHistory({ view: 'meetings', meetingId: null, tagId: prevTagId }, 'replace')
					}
					const fallbackId = this.snapshot.state.activeMeetingId
					if (fallbackId) {
						await this.loadMeetingDetail(fallbackId, undefined, navBefore, {
							background: true,
						}).catch(() => {})
					}
				} else {
					await this.loadMeetingDetail(activeId, undefined, navBefore, {
						background: true,
					}).catch(() => {})
				}
			}
			if (this.snapshot.meta.error !== null) {
				this.setMeta({ error: null })
			}
		} catch (err) {
			this.setMeta({ error: err instanceof Error ? err.message : 'Daemon 连接中断' })
		}
	}

	private scheduleAdmissionFlush(): void {
		if (this.cancelScheduledFlush || !this.active) return
		this.cancelScheduledFlush = this.frameScheduler.schedule(() => {
			this.cancelScheduledFlush = null
			if (this.active) {
				this.drainAdmissionQueue()
			}
		})
	}

	enqueueLiveEvent(parsed: LiveWsEvent): void {
		if (!this.active) return
		const snap = this.snapshot.state

		if (parsed.type === 'audio_level') {
			if (snap.activeMeetingId !== parsed.meetingId) return
			const last = this.audioActivity
			const sameMtg = last.meetingId === parsed.meetingId
			const micActive = sameMtg && last.micActive ? parsed.mic >= 0.015 : parsed.mic > 0.04
			const remoteActive =
				sameMtg && last.remoteActive ? parsed.remote >= 0.015 : parsed.remote > 0.04
			const micQuant = micActive ? Math.round(parsed.mic * 12) : 0
			const remoteQuant = remoteActive ? Math.round(parsed.remote * 12) : 0
			if (
				sameMtg &&
				last.micActive === micActive &&
				last.remoteActive === remoteActive &&
				last.lastMicQuant === micQuant &&
				last.lastRemoteQuant === remoteQuant
			) {
				return
			}
			this.audioActivity = {
				meetingId: parsed.meetingId,
				micActive,
				remoteActive,
				lastMicQuant: micQuant,
				lastRemoteQuant: remoteQuant,
			}
			this.pendingAudioLevel = parsed
			this.scheduleAdmissionFlush()
			return
		}

		if (parsed.type === 'transcript_interim') {
			if (snap.activeDetail?.id !== parsed.meetingId) return
			this.pendingInterims[parsed.turn.track] = {
				seq: ++this.admissionSeq,
				event: parsed,
			}
			this.scheduleAdmissionFlush()
			return
		}

		if (parsed.type === 'ai_status') {
			if (snap.activeMeetingId !== parsed.meetingId) return
			this.pendingAiStatus = parsed
			this.scheduleAdmissionFlush()
			return
		}

		if (parsed.type === 'telemetry_event') {
			this.pendingTelemetry.delete(parsed.entry.id)
			this.pendingTelemetry.set(parsed.entry.id, parsed.entry)
			while (this.pendingTelemetry.size > 24) {
				const oldest = this.pendingTelemetry.keys().next().value
				if (oldest === undefined) break
				this.pendingTelemetry.delete(oldest)
			}
			this.scheduleAdmissionFlush()
			return
		}

		const seq = ++this.admissionSeq
		const { dedupKey, preserveFirstPosition, turnBarrierMeetingId } =
			this.classifyStructuralDedup(parsed)
		if (dedupKey !== null) {
			const existingSeq = this.pendingStructuralKeyToSeq.get(dedupKey)
			if (existingSeq !== undefined && this.pendingStructuralBySeq.has(existingSeq)) {
				const barrierSeq = turnBarrierMeetingId
					? (this.lastTurnBarrierSeqByMeeting.get(turnBarrierMeetingId) ?? 0)
					: 0
				if (preserveFirstPosition && existingSeq > barrierSeq) {
					// Keep original post-barrier slot order while replacing payload in O(1)
					this.pendingStructuralBySeq.set(existingSeq, {
						seq: existingSeq,
						event: parsed,
						dedupKey,
					})
					if (parsed.type === 'transcript_committed') {
						this.lastQueuedFinalSeqByTrack[parsed.turn.track] = Math.max(
							this.lastQueuedFinalSeqByTrack[parsed.turn.track],
							existingSeq,
						)
						delete this.pendingInterims[parsed.turn.track]
					}
					this.scheduleAdmissionFlush()
					return
				}
				if (!preserveFirstPosition) {
					this.pendingStructuralBySeq.delete(existingSeq)
				}
			}
			this.pendingStructuralKeyToSeq.set(dedupKey, seq)
		}

		if (parsed.type === 'transcript_committed') {
			this.lastQueuedFinalSeqByTrack[parsed.turn.track] = Math.max(
				this.lastQueuedFinalSeqByTrack[parsed.turn.track],
				seq,
			)
			delete this.pendingInterims[parsed.turn.track]
		} else if (parsed.type === 'meeting_status' || parsed.type === 'meeting_deleted') {
			this.pendingInterims = {}
		}
		if (parsed.type === 'transcript_updated' || parsed.type === 'meeting_deleted') {
			this.lastTurnBarrierSeqByMeeting.set(parsed.meetingId, seq)
		}

		if (this.pendingStructuralBySeq.size >= MAX_STRUCTURAL_QUEUE) {
			const oldestSeq = this.pendingStructuralBySeq.keys().next().value
			if (oldestSeq !== undefined) {
				const evicted = this.pendingStructuralBySeq.get(oldestSeq)
				this.pendingStructuralBySeq.delete(oldestSeq)
				if (
					evicted?.dedupKey &&
					this.pendingStructuralKeyToSeq.get(evicted.dedupKey) === oldestSeq
				) {
					this.pendingStructuralKeyToSeq.delete(evicted.dedupKey)
				}
				if (evicted?.event.type === 'meeting_deleted') {
					this.pendingEvictedDeletedIds.add(evicted.event.meetingId)
				}
				this.overflowReconcileNeeded = true
			}
		}

		this.pendingStructuralBySeq.set(seq, { seq, event: parsed, dedupKey })
		this.scheduleAdmissionFlush()
	}

	private classifyStructuralDedup(ev: LiveWsEvent): {
		dedupKey: string | null
		preserveFirstPosition: boolean
		turnBarrierMeetingId: string | null
	} {
		switch (ev.type) {
			case 'transcript_committed':
				return {
					dedupKey: `turn:${ev.meetingId}:${ev.turn.id}`,
					preserveFirstPosition: true,
					turnBarrierMeetingId: ev.meetingId,
				}
			case 'workspace_updated':
			case 'notes_updated':
			case 'transcript_updated':
			case 'documents_updated':
			case 'live_translate_status':
				return {
					dedupKey: `${ev.type}:${ev.meetingId}`,
					preserveFirstPosition: false,
					turnBarrierMeetingId: null,
				}
			case 'tags_updated':
			case 'series_updated':
			case 'people_updated':
			case 'glossary_updated':
			case 'sync_status':
				return {
					dedupKey: ev.type,
					preserveFirstPosition: false,
					turnBarrierMeetingId: null,
				}
			default:
				return { dedupKey: null, preserveFirstPosition: false, turnBarrierMeetingId: null }
		}
	}

	private getOrBuildTurnIndexMap(sourceTurns: readonly TranscriptTurn[]): Map<string, number> {
		if (this.cachedTurnIndex && this.cachedTurnIndex.turnsRef === sourceTurns) {
			return this.cachedTurnIndex.map
		}
		const map = new Map<string, number>()
		for (let i = 0; i < sourceTurns.length; i++) {
			const t = sourceTurns[i]
			if (t) map.set(t.id, i)
		}
		this.cachedTurnIndex = { turnsRef: sourceTurns, map }
		return map
	}

	getQueueMetrics(): {
		depth: number
		capacity: number
		lastDrainMs: number
		totalTurns: number
	} {
		const interimCount = (this.pendingInterims.mic ? 1 : 0) + (this.pendingInterims.remote ? 1 : 0)
		const depth =
			this.pendingStructuralBySeq.size +
			this.pendingTelemetry.size +
			interimCount +
			(this.pendingAudioLevel ? 1 : 0) +
			(this.pendingAiStatus ? 1 : 0)
		return {
			depth,
			capacity: MAX_STRUCTURAL_QUEUE,
			lastDrainMs: this.lastDrainMs,
			totalTurns: this.snapshot.state.activeDetail?.turns.length ?? 0,
		}
	}

	private drainAdmissionQueue(maxEvents = MAX_DRAIN_PER_FRAME): void {
		const drainStartMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
		const prevSnap = this.snapshot.state
		let next = prevSnap

		const structural: LiveWsEvent[] = []
		if (this.pendingEvictedDeletedIds.size > 0) {
			for (const deletedId of this.pendingEvictedDeletedIds) {
				structural.push({ type: 'meeting_deleted', meetingId: deletedId })
			}
			this.pendingEvictedDeletedIds.clear()
		}
		for (const [seq, item] of this.pendingStructuralBySeq) {
			if (structural.length >= maxEvents) break
			this.pendingStructuralBySeq.delete(seq)
			if (item.dedupKey && this.pendingStructuralKeyToSeq.get(item.dedupKey) === seq) {
				this.pendingStructuralKeyToSeq.delete(item.dedupKey)
			}
			if (seq > this.lastDrainedStructuralSeq) {
				this.lastDrainedStructuralSeq = seq
			}
			structural.push(item.event)
		}
		if (this.pendingStructuralBySeq.size === 0) {
			this.lastDrainedStructuralSeq = this.admissionSeq
			this.lastTurnBarrierSeqByMeeting.clear()
		}

		// Batch consecutive transcript_committed events on the active meeting in O(1) per turn via cached ID index
		let pendingBatchMeetingId: string | null = null
		let pendingBatchTurns: TranscriptTurn[] = []
		const flushTurnBatch = () => {
			if (!pendingBatchMeetingId || pendingBatchTurns.length === 0) return
			if (next.activeDetail?.id === pendingBatchMeetingId) {
				const baseTurns = next.activeDetail.turns
				const indexById = this.getOrBuildTurnIndexMap(baseTurns)
				const workingTurns = baseTurns.slice()
				const nextInterim = { ...next.interimByTrack }
				const addedIds: string[] = []
				let lastSnippet = next.activeDetail.snippet
				for (const turn of pendingBatchTurns) {
					delete nextInterim[turn.track]
					const existingIdx = indexById.get(turn.id) ?? -1
					if (existingIdx >= 0) {
						workingTurns[existingIdx] = turn
					} else {
						indexById.set(turn.id, workingTurns.length)
						workingTurns.push(turn)
						addedIds.push(turn.id)
					}
					if (turn.text) {
						lastSnippet = turn.text.slice(0, 90) || lastSnippet
					}
				}
				this.cachedTurnIndex = { turnsRef: workingTurns, map: indexById }
				const nextRecent =
					addedIds.length > 0
						? [...next.recentCommittedTurnIds, ...addedIds].slice(-4)
						: next.recentCommittedTurnIds
				next = {
					...next,
					idleWarning:
						next.idleWarning?.meetingId === pendingBatchMeetingId ? null : next.idleWarning,
					autoEndPrompt:
						next.autoEndPrompt?.meetingId === pendingBatchMeetingId ? null : next.autoEndPrompt,
					interimByTrack: nextInterim,
					recentCommittedTurnIds: nextRecent,
					activeDetail: {
						...next.activeDetail,
						turns: workingTurns,
						snippet: lastSnippet,
					},
				}
			}
			pendingBatchMeetingId = null
			pendingBatchTurns = []
		}

		let shouldRefreshActions = false
		const autoEndedEvents: Array<Extract<LiveWsEvent, { type: 'meeting_auto_ended' }>> = []
		const deletedIds: string[] = []

		for (const ev of structural) {
			if (ev.type === 'transcript_committed' && ev.turn.final) {
				if (pendingBatchMeetingId === null || pendingBatchMeetingId === ev.meetingId) {
					pendingBatchMeetingId = ev.meetingId
					pendingBatchTurns.push(ev.turn)
					continue
				}
				flushTurnBatch()
				pendingBatchMeetingId = ev.meetingId
				pendingBatchTurns.push(ev.turn)
				continue
			}

			flushTurnBatch()
			next = reduceLiveWsEvent(next, ev)

			if (ev.type === 'meeting_status') {
				const pending = this.pendingMeetingOverrides.get(ev.meeting.id)
				if (pending && (pending.mode || pending.status)) {
					next = applyOptimisticMeetingPatch(next, ev.meeting.id, {
						...(pending.mode ? { mode: pending.mode.value } : {}),
						...(pending.status ? { status: pending.status.value } : {}),
					})
				}
			} else if (ev.type === 'notes_updated') {
				shouldRefreshActions = true
			} else if (ev.type === 'meeting_deleted') {
				shouldRefreshActions = true
				deletedIds.push(ev.meetingId)
			} else if (ev.type === 'meeting_auto_ended') {
				autoEndedEvents.push(ev)
			}
		}
		flushTurnBatch()

		for (const track of ['mic', 'remote'] as const) {
			const pendingInterim = this.pendingInterims[track]
			if (
				pendingInterim &&
				this.lastDrainedStructuralSeq >= this.lastQueuedFinalSeqByTrack[track]
			) {
				next = reduceLiveWsEvent(next, pendingInterim.event)
				delete this.pendingInterims[track]
			}
		}

		if (this.pendingAudioLevel) {
			next = reduceLiveWsEvent(next, this.pendingAudioLevel)
			this.pendingAudioLevel = null
		}

		if (this.pendingAiStatus) {
			next = reduceLiveWsEvent(next, this.pendingAiStatus)
			this.pendingAiStatus = null
		}

		if (this.pendingTelemetry.size > 0) {
			const entries = [...this.pendingTelemetry.values()].reverse()
			this.pendingTelemetry.clear()
			next = {
				...next,
				telemetry: mergeTelemetryEntries(next.telemetry, entries),
			}
		}

		this.publish(next)
		const drainEndMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
		this.lastDrainMs = Math.max(0, drainEndMs - drainStartMs)

		for (const deletedId of deletedIds) {
			if (
				prevSnap.activeMeetingId === deletedId &&
				(prevSnap.activeView === 'live' || prevSnap.activeView === 'review')
			) {
				this.commitHistory(
					{ view: 'meetings', meetingId: null, tagId: prevSnap.selectedTagId },
					'replace',
				)
			}
		}

		if (shouldRefreshActions) {
			this.scheduleActionsRefresh()
		}

		for (const autoEnded of autoEndedEvents) {
			const isEn = typeof document !== 'undefined' && document.documentElement.lang === 'en'
			if (autoEnded.reason === 'ai_farewell') {
				this.notifications.info(
					isEn
						? `AI detected meeting wrap-up (${autoEnded.summaryReason || 'closing remarks'}); meeting ended and summarizing`
						: `AI 检测到会议结束（${autoEnded.summaryReason || '参会者已告别'}），已自动结束并开始总结`,
				)
			} else {
				const mins = Math.max(1, Math.round(autoEnded.idleSec / 60))
				this.notifications.warning(
					isEn
						? `No new transcript for ${mins} min; meeting auto-ended`
						: `已连续 ${mins} 分钟未检测到新转录，会议已自动结束`,
				)
			}
			void this.loadMeetingDetail(autoEnded.meetingId, 'review')
				.then(() => {
					this.commitHistory(
						{ view: 'review', meetingId: autoEnded.meetingId, tagId: null },
						'replace',
					)
				})
				.catch(() => {})
		}
		if (
			this.pendingStructuralBySeq.size > 0 ||
			this.pendingEvictedDeletedIds.size > 0 ||
			this.pendingInterims.mic !== undefined ||
			this.pendingInterims.remote !== undefined
		) {
			this.scheduleAdmissionFlush()
		} else if (this.overflowReconcileNeeded && !this.reconcileInFlight) {
			this.overflowReconcileNeeded = false
			this.reconcileInFlight = true
			void this.syncLiveSnapshot(true).finally(() => {
				this.reconcileInFlight = false
			})
		}
	}

	private buildCommands(): MeetingSessionCommands {
		return {
			setView: (view) => {
				const snap = this.snapshot.state
				if (view === 'live') {
					const liveMtg = snap.meetings.find((m) => m.status === 'live' || m.status === 'paused')
					if (liveMtg && snap.activeDetail?.id !== liveMtg.id) {
						const seq = ++this.navSeq
						this.updateState((prev) => ({
							...prev,
							activeView: 'live',
							activeMeetingId: liveMtg.id,
						}))
						this.commitHistory({ view: 'live', meetingId: liveMtg.id, tagId: null }, 'push')
						void this.loadMeetingDetail(liveMtg.id, 'live', seq).catch(() => {})
						return
					}
					const nextRoute = deriveRouteFromState({ ...snap, activeView: 'live' })
					this.updateState((prev) => ({ ...prev, activeView: 'live' }))
					this.commitHistory(nextRoute, 'push')
					return
				}
				if (view === 'vault-ai') {
					const existingId = snap.activeVaultAiThreadId ?? snap.vaultAiThreads[0]?.id ?? null
					if (existingId && snap.activeVaultAiThread?.id !== existingId) {
						const seq = ++this.navSeq
						this.updateState((prev) => ({
							...prev,
							activeView: 'vault-ai',
							activeVaultAiThreadId: existingId,
						}))
						this.commitHistory(
							{ view: 'vault-ai', meetingId: null, tagId: null, threadId: existingId },
							'push',
						)
						void this.loadVaultAiThread(existingId, seq).catch(() => {})
						return
					}
					const nextRoute = deriveRouteFromState({ ...snap, activeView: 'vault-ai' })
					this.updateState((prev) => ({ ...prev, activeView: 'vault-ai' }))
					this.commitHistory(nextRoute, 'push')
					return
				}
				const nextRoute = deriveRouteFromState({ ...snap, activeView: view })
				this.updateState((prev) => ({ ...prev, activeView: view }))
				this.commitHistory(nextRoute, 'push')
			},

			setSettingsTab: (tab) => {
				this.updateState((prev) => ({ ...prev, activeView: 'settings', settingsTab: tab }))
				this.commitHistory(
					{ view: 'settings', meetingId: null, tagId: null, settingsTab: tab },
					'push',
				)
			},

			setSelectedTagId: (tagId, switchToMeetings = false) => {
				const snap = this.snapshot.state
				this.updateState((prev) => ({
					...prev,
					selectedTagId: tagId,
					...(switchToMeetings ? { activeView: 'meetings' as const } : {}),
				}))
				if (switchToMeetings || snap.activeView === 'meetings') {
					this.commitHistory({ view: 'meetings', meetingId: null, tagId }, 'push')
				}
			},

			selectMeeting: async (meetingId, switchView) => {
				const seq = ++this.navSeq
				await this.loadMeetingDetail(meetingId, switchView, seq)
				if (switchView && this.navSeq === seq) {
					this.commitHistory({ view: switchView, meetingId, tagId: null }, 'push')
				}
			},

			navigateToUrl: (href) => {
				const loc = this.history.readLocation()
				const url = new URL(href, loc.origin)
				this.applyRoute(parseAppRoute(url.pathname, url.search), 'push')
			},

			replaceRoute: (route) => {
				this.applyRoute(route, 'replace')
			},

			goBack: () => {
				if (this.historyIdx > 0) {
					this.history.back()
					return
				}
				this.applyRoute({ view: 'meetings', meetingId: null, tagId: null }, 'push')
			},

			createAndStartMeeting: async (input) => {
				this.setMeta({ busyAction: true })
				try {
					const created = await this.transport.createMeeting({
						...(input.title.trim() ? { title: input.title.trim() } : {}),
						scene: input.scene,
						mode: input.mode,
						parentMeetingId: input.parentMeetingId || undefined,
						seriesId: input.seriesId || undefined,
						tagIds: input.tagIds,
						agenda: input.agenda,
						translation: { enabled: input.translationEnabled },
					})
					try {
						const started = await this.transport.startMeeting(created.id)
						this.updateState((prev) => hydrateMeetingDetail(prev, started, 'live'))
						this.commitHistory({ view: 'live', meetingId: started.id, tagId: null }, 'push')
						return started
					} catch (startErr) {
						await this.transport.discardMeeting(created.id).catch(() => {})
						throw startErr
					}
				} finally {
					this.setMeta({ busyAction: false })
				}
			},

			createScheduledMeeting: async (input) => {
				this.setMeta({ busyAction: true })
				try {
					const meeting = await this.transport.createMeeting({
						...(input.title.trim() ? { title: input.title.trim() } : {}),
						scene: input.scene,
						mode: input.mode,
						seriesId: input.seriesId || undefined,
						tagIds: input.tagIds,
						agenda: input.agenda,
						description: input.description,
						scheduledStartAt: input.scheduledStartAt || undefined,
						scheduledEndAt: input.scheduledEndAt || undefined,
						attendance: input.attendance,
						attendees: input.attendees && input.attendees.length > 0 ? input.attendees : undefined,
						...(input.translationEnabled !== undefined
							? { translation: { enabled: input.translationEnabled } }
							: {}),
					})
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					return meeting
				} finally {
					this.setMeta({ busyAction: false })
				}
			},

			pauseOrResumeLive: async (meetingId, currentStatus) => {
				const isResume = currentStatus === 'paused'
				const nextStatus: MeetingDetail['status'] = isResume ? 'live' : 'paused'
				const prevStatus: MeetingDetail['status'] = isResume ? 'paused' : 'live'
				const seq = ++this.optimisticSeq
				const existing = this.pendingMeetingOverrides.get(meetingId) ?? {}
				this.pendingMeetingOverrides.set(meetingId, {
					...existing,
					status: { value: nextStatus, seq },
				})
				this.updateState((prev) =>
					applyOptimisticMeetingPatch(prev, meetingId, { status: nextStatus }),
				)
				try {
					const meeting = isResume
						? await this.transport.resumeMeeting(meetingId)
						: await this.transport.pauseMeeting(meetingId)
					const cur = this.pendingMeetingOverrides.get(meetingId)
					if (cur?.status?.seq === seq) {
						delete cur.status
						if (!cur.mode) this.pendingMeetingOverrides.delete(meetingId)
						this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					}
					return meeting
				} catch (err) {
					const cur = this.pendingMeetingOverrides.get(meetingId)
					if (cur?.status?.seq === seq) {
						delete cur.status
						if (!cur.mode) this.pendingMeetingOverrides.delete(meetingId)
						this.updateState((prev) =>
							applyOptimisticMeetingPatch(prev, meetingId, { status: prevStatus }),
						)
					}
					throw err
				}
			},

			resumeMeeting: async (meetingId) => {
				this.setMeta({ busyAction: true })
				try {
					const meeting = await this.transport.resumeMeeting(meetingId)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting, 'live'))
					this.commitHistory({ view: 'live', meetingId: meeting.id, tagId: null }, 'replace')
					return meeting
				} finally {
					this.setMeta({ busyAction: false })
				}
			},

			endLiveMeeting: async (meetingId) => {
				this.setMeta({ busyAction: true })
				try {
					const meeting = await this.transport.endMeeting(meetingId)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting, 'review'))
					this.commitHistory({ view: 'review', meetingId: meeting.id, tagId: null }, 'replace')
					return meeting
				} finally {
					this.setMeta({ busyAction: false })
				}
			},

			discardLiveMeeting: async (meetingId) => {
				this.setMeta({ busyAction: true })
				try {
					await this.transport.discardMeeting(meetingId)
					const snap = this.snapshot.state
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, { type: 'meeting_deleted', meetingId }),
					)
					if (
						snap.activeMeetingId === meetingId &&
						(snap.activeView === 'live' || snap.activeView === 'review')
					) {
						this.commitHistory(
							{ view: 'meetings', meetingId: null, tagId: snap.selectedTagId },
							'replace',
						)
					}
				} finally {
					this.setMeta({ busyAction: false })
				}
			},

			deleteMeeting: async (meetingId) => {
				this.setMeta({ busyAction: true })
				try {
					await this.transport.deleteMeeting(meetingId)
					const snap = this.snapshot.state
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, { type: 'meeting_deleted', meetingId }),
					)
					if (
						snap.activeMeetingId === meetingId &&
						(snap.activeView === 'live' || snap.activeView === 'review')
					) {
						this.commitHistory(
							{ view: 'meetings', meetingId: null, tagId: snap.selectedTagId },
							'replace',
						)
					}
					this.scheduleActionsRefresh()
				} finally {
					this.setMeta({ busyAction: false })
				}
			},

			renameMeeting: async (meetingId, title) => {
				const clean = title.trim()
				if (!clean) throw new Error('标题不能为空')
				const prevSnap = this.snapshot.state
				const prevTitle =
					(prevSnap.activeDetail?.id === meetingId
						? prevSnap.activeDetail.title
						: prevSnap.meetings.find((m) => m.id === meetingId)?.title) ?? ''
				this.updateState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { title: clean }))
				try {
					const meeting = await this.transport.patchMeeting(meetingId, { title: clean })
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					return meeting
				} catch (err) {
					if (prevTitle) {
						this.updateState((prev) =>
							applyOptimisticMeetingPatch(prev, meetingId, { title: prevTitle }),
						)
					}
					throw err
				}
			},

			updateMeetingMeta: async (meetingId, patch) => {
				const prevSnap = this.snapshot.state
				const prevMeeting =
					prevSnap.activeDetail?.id === meetingId
						? prevSnap.activeDetail
						: prevSnap.meetings.find((m) => m.id === meetingId)
				const rollback = prevMeeting
					? {
							...(patch.seriesId !== undefined ? { seriesId: prevMeeting.seriesId ?? null } : {}),
							...(patch.tagIds !== undefined ? { tagIds: [...prevMeeting.tagIds] } : {}),
						}
					: null
				this.updateState((prev) => applyOptimisticMeetingPatch(prev, meetingId, patch))
				try {
					const meeting = await this.transport.patchMeeting(meetingId, patch)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					return meeting
				} catch (err) {
					if (rollback) {
						this.updateState((prev) => applyOptimisticMeetingPatch(prev, meetingId, rollback))
					}
					throw err
				}
			},

			updateMeetingDetails: async (meetingId, patch) => {
				const prevSnap = this.snapshot.state
				const prevMeeting =
					prevSnap.activeDetail?.id === meetingId
						? prevSnap.activeDetail
						: prevSnap.meetings.find((m) => m.id === meetingId)
				const rollback = prevMeeting
					? {
							...(patch.title !== undefined ? { title: prevMeeting.title } : {}),
							...(patch.scene !== undefined ? { scene: prevMeeting.scene } : {}),
							...(patch.mode !== undefined ? { mode: prevMeeting.mode } : {}),
							...(patch.seriesId !== undefined ? { seriesId: prevMeeting.seriesId ?? null } : {}),
							...(patch.tagIds !== undefined ? { tagIds: [...prevMeeting.tagIds] } : {}),
							...(patch.agenda !== undefined ? { agenda: prevMeeting.agenda } : {}),
							...(patch.description !== undefined ? { description: prevMeeting.description } : {}),
							...(patch.scheduledStartAt !== undefined
								? { scheduledStartAt: prevMeeting.scheduledStartAt ?? null }
								: {}),
							...(patch.scheduledEndAt !== undefined
								? { scheduledEndAt: prevMeeting.scheduledEndAt ?? null }
								: {}),
							...(patch.attendance !== undefined ? { attendance: prevMeeting.attendance } : {}),
							...(patch.attendees !== undefined
								? { attendees: [...(prevMeeting.attendees ?? [])] }
								: {}),
						}
					: null
				this.updateState((prev) => applyOptimisticMeetingPatch(prev, meetingId, patch))
				try {
					const meeting = await this.transport.patchMeeting(
						meetingId,
						patch as Record<string, unknown>,
					)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					return meeting
				} catch (err) {
					if (rollback) {
						this.updateState((prev) => applyOptimisticMeetingPatch(prev, meetingId, rollback))
					}
					throw err
				}
			},

			fetchMeetingContextMarkdown: (meetingId) =>
				this.transport.fetchMeetingContextMarkdown(meetingId),

			listMeetingDocuments: (meetingId, kind) =>
				this.transport.listMeetingDocuments(meetingId, kind),

			getMeetingDocument: (meetingId, slug) => this.transport.getMeetingDocument(meetingId, slug),

			putMeetingDocument: (meetingId, slug, payload) =>
				this.transport.putMeetingDocument(meetingId, slug, payload),

			deleteMeetingDocument: (meetingId, slug, ifMatchRevision) =>
				this.transport.deleteMeetingDocument(meetingId, slug, ifMatchRevision),

			inspectMeetingAudio: (meetingId) => this.transport.inspectMeetingAudio(meetingId),

			computeMeetingTranscribe: (meetingId, input, signal) =>
				this.transport.computeMeetingTranscribe(meetingId, input, signal),

			computeFuseTranscript: (meetingId, input, signal) =>
				this.transport.computeFuseTranscript(meetingId, input, signal),

			getMeetingTranscriptRevision: (meetingId) =>
				this.transport.getMeetingTranscriptRevision(meetingId),

			putMeetingTranscript: async (meetingId, payload) => {
				const data = await this.transport.putMeetingTranscript(meetingId, payload)
				this.updateState((prev) =>
					prev.activeDetail?.id === meetingId
						? {
								...prev,
								activeDetail: {
									...prev.activeDetail,
									turns: data.turns,
									transcriptRevision: data.revision,
								},
							}
						: prev,
				)
				return data
			},

			fetchActions: async (options) => {
				const data = await this.transport.fetchActions(options)
				if (
					(!options?.status || options.status === 'open') &&
					!options?.seriesId &&
					!options?.owner?.trim() &&
					!options?.limit
				) {
					this.updateState((prev) =>
						prev.openActionsCount === data.total ? prev : { ...prev, openActionsCount: data.total },
					)
				}
				return data.actions
			},

			setActionStatus: async (meetingId, actionId, done) => {
				const prevDetail =
					this.snapshot.state.activeDetail?.id === meetingId
						? this.snapshot.state.activeDetail
						: null
				const prevOpenCount = this.snapshot.state.openActionsCount
				this.updateState((prev) => applyOptimisticActionStatus(prev, meetingId, actionId, done))
				try {
					const data = await this.transport.setActionStatus(meetingId, actionId, done)
					if (data.meeting) {
						const updated = data.meeting
						this.updateState((prev) =>
							prev.activeDetail?.id === updated.id ? hydrateMeetingDetail(prev, updated) : prev,
						)
					}
					this.scheduleActionsRefresh()
				} catch (err) {
					this.updateState((prev) => ({
						...(prevDetail ? hydrateMeetingDetail(prev, prevDetail) : prev),
						openActionsCount: prevOpenCount,
					}))
					throw err
				}
			},

			refreshOpenActionsCount: async () => {
				this.scheduleActionsRefresh()
			},

			createTag: async (input) => {
				const data = await this.transport.createTag(input)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'tags_updated', tags: data.tags }),
				)
				return data.tag
			},

			updateTag: async (tagId, patch) => {
				const data = await this.transport.updateTag(tagId, patch)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'tags_updated', tags: data.tags }),
				)
				return data.tag
			},

			reorderTags: async (ids) => {
				const prevTags = this.snapshot.state.tags
				this.updateState((prev) => applyOptimisticTagReorder(prev, ids))
				try {
					const tags = await this.transport.reorderTags(ids)
					this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags }))
				} catch (err) {
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, { type: 'tags_updated', tags: prevTags }),
					)
					throw err
				}
			},

			deleteTag: async (tagId) => {
				const prevTags = this.snapshot.state.tags
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, {
						type: 'tags_updated',
						tags: prev.tags.filter((t) => t.id !== tagId),
					}),
				)
				try {
					const tags = await this.transport.deleteTag(tagId)
					this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags }))
				} catch (err) {
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, { type: 'tags_updated', tags: prevTags }),
					)
					throw err
				}
			},

			createSeries: async (input) => {
				const payload = typeof input === 'string' ? { name: input } : input
				const data = await this.transport.createSeries(payload)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'series_updated', series: data.series }),
				)
				return data.seriesItem
			},

			updateSeries: async (seriesId, patch) => {
				const data = await this.transport.updateSeries(seriesId, patch)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'series_updated', series: data.series }),
				)
				return data.seriesItem
			},

			deleteSeries: async (seriesId) => {
				const prevSeries = this.snapshot.state.series
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, {
						type: 'series_updated',
						series: prev.series.filter((s) => s.id !== seriesId),
					}),
				)
				try {
					const series = await this.transport.deleteSeries(seriesId)
					this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'series_updated', series }))
				} catch (err) {
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, { type: 'series_updated', series: prevSeries }),
					)
					throw err
				}
			},

			upsertPerson: async (input) => {
				const data = await this.transport.upsertPerson(input)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'people_updated', people: data.people }),
				)
				return data.person
			},

			updatePerson: async (personId, patch) => {
				const data = await this.transport.updatePerson(personId, patch)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'people_updated', people: data.people }),
				)
				return data.person
			},

			deletePerson: async (personId) => {
				const prevPeople = this.snapshot.state.people
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, {
						type: 'people_updated',
						people: prev.people.filter((p) => p.id !== personId),
					}),
				)
				try {
					const people = await this.transport.deletePerson(personId)
					this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'people_updated', people }))
				} catch (err) {
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, { type: 'people_updated', people: prevPeople }),
					)
					throw err
				}
			},

			mergePeople: async (sourceId, targetId) => {
				const data = await this.transport.mergePeople(sourceId, targetId)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'people_updated', people: data.people }),
				)
				return data.person
			},

			linkPersonToMeeting: async (meetingId, personId) => {
				const prevSnap = this.snapshot.state
				const person = prevSnap.people.find((p) => p.id === personId)
				const prevMeeting =
					prevSnap.activeDetail?.id === meetingId
						? prevSnap.activeDetail
						: prevSnap.meetings.find((m) => m.id === meetingId)
				const prevAttendees = prevMeeting?.attendees ? [...prevMeeting.attendees] : undefined
				if (person && prevMeeting && !prevMeeting.attendees?.some((a) => a.personId === personId)) {
					this.updateState((prev) =>
						applyOptimisticMeetingPatch(prev, meetingId, {
							attendees: [
								...(prevAttendees ?? []),
								{
									personId: person.id,
									name: person.name,
									avatar: person.avatar,
									title: person.title,
									background: person.background,
									email: person.email,
								},
							],
						}),
					)
				}
				try {
					const meeting = await this.transport.linkPersonToMeeting(meetingId, personId)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					return meeting
				} catch (err) {
					if (prevAttendees) {
						this.updateState((prev) =>
							applyOptimisticMeetingPatch(prev, meetingId, { attendees: prevAttendees }),
						)
					}
					throw err
				}
			},

			updateMeetingTranslation: async (meetingId, patch) => {
				const prevSnap = this.snapshot.state
				const prevMeeting =
					prevSnap.activeDetail?.id === meetingId
						? prevSnap.activeDetail
						: prevSnap.meetings.find((m) => m.id === meetingId)
				const prevTranslation = prevMeeting ? { ...prevMeeting.translation } : null
				this.updateState((prev) => applyOptimisticTranslationPatch(prev, meetingId, patch))
				try {
					const meeting = await this.transport.updateMeetingTranslation(meetingId, patch)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
				} catch (err) {
					if (prevTranslation) {
						this.updateState((prev) =>
							applyOptimisticTranslationPatch(prev, meetingId, prevTranslation),
						)
					}
					throw err
				}
			},

			updateMeetingLiveTranslate: async (meetingId, patch) => {
				const prevLt = this.snapshot.state.liveTranslateByMeeting[meetingId]
				this.updateState((prev) => applyOptimisticLiveTranslatePatch(prev, meetingId, patch))
				try {
					const ltState = await this.transport.updateMeetingLiveTranslate(meetingId, patch)
					this.updateState((prev) =>
						reduceLiveWsEvent(prev, {
							type: 'live_translate_status',
							meetingId,
							state: ltState,
						}),
					)
					return ltState
				} catch (err) {
					if (prevLt) {
						this.updateState((prev) =>
							reduceLiveWsEvent(prev, {
								type: 'live_translate_status',
								meetingId,
								state: prevLt,
							}),
						)
					}
					throw err
				}
			},

			flushMeetingLiveTranslate: async (meetingId) => {
				const ltState = await this.transport.flushMeetingLiveTranslate(meetingId)
				this.updateState((prev) =>
					reduceLiveWsEvent(reduceLiveWsEvent(prev, { type: 'live_translate_flush', meetingId }), {
						type: 'live_translate_status',
						meetingId,
						state: ltState,
					}),
				)
				return ltState
			},

			updateMeetingMode: async (meetingId, mode) => {
				const prevSnap = this.snapshot.state
				const prevMode =
					(prevSnap.activeDetail?.id === meetingId
						? prevSnap.activeDetail.mode
						: prevSnap.meetings.find((m) => m.id === meetingId)?.mode) ?? 'dual'
				const seq = ++this.optimisticSeq
				const existing = this.pendingMeetingOverrides.get(meetingId) ?? {}
				this.pendingMeetingOverrides.set(meetingId, {
					...existing,
					mode: { value: mode, seq },
				})
				this.updateState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { mode }))
				try {
					const meeting = await this.transport.updateMeetingMode(meetingId, mode)
					const cur = this.pendingMeetingOverrides.get(meetingId)
					if (cur?.mode?.seq === seq) {
						delete cur.mode
						if (!cur.status) this.pendingMeetingOverrides.delete(meetingId)
						this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					}
					return meeting
				} catch (err) {
					const cur = this.pendingMeetingOverrides.get(meetingId)
					if (cur?.mode?.seq === seq) {
						delete cur.mode
						if (!cur.status) this.pendingMeetingOverrides.delete(meetingId)
						this.updateState((prev) =>
							applyOptimisticMeetingPatch(prev, meetingId, { mode: prevMode }),
						)
					}
					throw err
				}
			},

			keepAliveMeeting: async (meetingId) => {
				this.updateState((prev) =>
					reduceLiveWsEvent(reduceLiveWsEvent(prev, { type: 'idle_cleared', meetingId }), {
						type: 'auto_end_cleared',
						meetingId,
					}),
				)
				await this.transport.keepAliveMeeting(meetingId)
			},

			overrideLiveSpeaker: async (meetingId, input) => {
				const prevDetail =
					this.snapshot.state.activeDetail?.id === meetingId
						? this.snapshot.state.activeDetail
						: null
				const prevInterim = this.snapshot.state.interimByTrack[input.track]
				this.updateState((prev) => applyOptimisticSpeakerOverride(prev, meetingId, input))
				try {
					const data = await this.transport.overrideLiveSpeaker(meetingId, input)
					this.updateState((prev) => {
						const hydrated = hydrateMeetingDetail(prev, data.meeting)
						const currentInterim = hydrated.interimByTrack[input.track]
						if (!currentInterim) return hydrated
						return {
							...hydrated,
							interimByTrack: {
								...hydrated.interimByTrack,
								[input.track]: { ...currentInterim, speaker: data.targetSpeaker },
							},
						}
					})
					return data
				} catch (err) {
					this.updateState((prev) => {
						let next = prevDetail ? hydrateMeetingDetail(prev, prevDetail) : prev
						if (prevInterim) {
							next = {
								...next,
								interimByTrack: {
									...next.interimByTrack,
									[input.track]: prevInterim,
								},
							}
						}
						return next
					})
					throw err
				}
			},

			toggleAction: async (meetingId, actionId) => {
				const prevDetail =
					this.snapshot.state.activeDetail?.id === meetingId
						? this.snapshot.state.activeDetail
						: null
				const prevOpenCount = this.snapshot.state.openActionsCount
				this.updateState((prev) => applyOptimisticActionStatus(prev, meetingId, actionId))
				try {
					const meeting = await this.transport.toggleAction(meetingId, actionId)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					this.scheduleActionsRefresh()
				} catch (err) {
					this.updateState((prev) => ({
						...(prevDetail ? hydrateMeetingDetail(prev, prevDetail) : prev),
						openActionsCount: prevOpenCount,
					}))
					throw err
				}
			},

			submitAnnotation: async (input) => {
				const annotation = await this.transport.submitAnnotation(input)
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, {
						type: 'annotation_updated',
						meetingId: input.meetingId,
						annotation,
					}),
				)
				return annotation
			},

			askCopilot: (meetingId, question) => this.transport.askCopilot(meetingId, question),

			selectVaultAiThread: async (threadId) => {
				const seq = ++this.navSeq
				if (!threadId) {
					this.updateState((prev) => ({
						...prev,
						activeView: 'vault-ai',
						activeVaultAiThreadId: null,
						activeVaultAiThread: null,
					}))
					this.commitHistory({ view: 'vault-ai', meetingId: null, tagId: null }, 'push')
					return null
				}
				this.updateState((prev) => ({
					...prev,
					activeView: 'vault-ai',
					activeVaultAiThreadId: threadId,
				}))
				this.commitHistory({ view: 'vault-ai', meetingId: null, tagId: null, threadId }, 'push')
				return this.loadVaultAiThread(threadId, seq)
			},

			createVaultAiThread: async (input) => {
				const thread = await this.transport.createVaultAiThread(input)
				const { messages: _m, ...summary } = thread
				this.updateState((prev) => ({
					...prev,
					activeView: 'vault-ai',
					activeVaultAiThreadId: thread.id,
					activeVaultAiThread: thread,
					vaultAiThreads: [summary, ...prev.vaultAiThreads.filter((t) => t.id !== thread.id)],
				}))
				this.commitHistory(
					{ view: 'vault-ai', meetingId: null, tagId: null, threadId: thread.id },
					'push',
				)
				return thread
			},

			updateVaultAiThread: async (threadId, patch) => {
				const thread = await this.transport.updateVaultAiThread(threadId, patch)
				const { messages: _m, ...summary } = thread
				this.updateState((prev) => ({
					...prev,
					vaultAiThreads: prev.vaultAiThreads.map((t) => (t.id === thread.id ? summary : t)),
					activeVaultAiThread:
						prev.activeVaultAiThreadId === thread.id ? thread : prev.activeVaultAiThread,
				}))
				return thread
			},

			deleteVaultAiThread: async (threadId) => {
				await this.transport.deleteVaultAiThread(threadId)
				let nextActiveId: string | null = null
				this.updateState((prev) => {
					const remaining = prev.vaultAiThreads.filter((t) => t.id !== threadId)
					const removedActive = prev.activeVaultAiThreadId === threadId
					nextActiveId = removedActive ? (remaining[0]?.id ?? null) : prev.activeVaultAiThreadId
					return {
						...prev,
						vaultAiThreads: remaining,
						activeVaultAiThreadId: nextActiveId,
						activeVaultAiThread: removedActive ? null : prev.activeVaultAiThread,
					}
				})
				if (this.snapshot.state.activeView === 'vault-ai') {
					this.commitHistory(
						nextActiveId
							? { view: 'vault-ai', meetingId: null, tagId: null, threadId: nextActiveId }
							: { view: 'vault-ai', meetingId: null, tagId: null },
						'replace',
					)
					if (nextActiveId) {
						void this.loadVaultAiThread(nextActiveId).catch(() => {})
					}
				}
			},

			sendVaultAiMessage: async (input) => {
				const targetId = input.threadId || 'new'
				const data = await this.transport.sendVaultAiMessage(input)
				const { messages: _m, ...summary } = data.thread
				this.updateState((prev) => ({
					...prev,
					activeVaultAiThreadId: data.thread.id,
					activeVaultAiThread: data.thread,
					vaultAiThreads: [summary, ...prev.vaultAiThreads.filter((t) => t.id !== data.thread.id)],
				}))
				if (this.snapshot.state.activeView === 'vault-ai') {
					this.commitHistory(
						{ view: 'vault-ai', meetingId: null, tagId: null, threadId: data.thread.id },
						targetId === 'new' ? 'push' : 'replace',
					)
				}
				return data
			},

			regenerateVaultAiMessage: async (threadId, options) => {
				const data = await this.transport.regenerateVaultAiMessage(threadId, options)
				const { messages: _m, ...summary } = data.thread
				this.updateState((prev) => ({
					...prev,
					activeVaultAiThreadId: data.thread.id,
					activeVaultAiThread: data.thread,
					vaultAiThreads: [summary, ...prev.vaultAiThreads.filter((t) => t.id !== data.thread.id)],
				}))
				return data
			},

			regenerateNotes: async (meetingId, focus) => {
				this.setMeta({ busyAction: true })
				try {
					const meeting = await this.transport.regenerateNotes(meetingId, focus)
					this.updateState((prev) => hydrateMeetingDetail(prev, meeting))
					return meeting
				} finally {
					this.setMeta({ busyAction: false })
				}
			},

			runPlugin: async (input) => {
				const run = await this.transport.runPlugin(input)
				this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'plugin_run', run }))
				if (
					input.scope === 'meeting' &&
					input.meetingIds[0] &&
					this.snapshot.state.activeMeetingId === input.meetingIds[0]
				) {
					await this.loadMeetingDetail(input.meetingIds[0], undefined, this.navSeq, {
						background: true,
					}).catch(() => {})
				}
				return run
			},

			startWhiteboardRun: async (meetingId) => {
				const run = await this.transport.runPlugin({
					pluginId: 'meeting-whiteboard',
					commandId: 'generate-whiteboard',
					scope: 'meeting',
					meetingIds: [meetingId],
					async: true,
				})
				this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'plugin_run', run }))
				if (run.status === 'running') {
					void (async () => {
						for (let attempt = 0; attempt < 125; attempt++) {
							if (!this.active) break
							await new Promise((r) => setTimeout(r, 1200))
							if (!this.active) break
							const latest = await this.transport.getPluginRun(run.runId).catch(() => null)
							if (!latest) break
							this.updateState((prev) =>
								reduceLiveWsEvent(prev, { type: 'plugin_run', run: latest }),
							)
							if (latest.status !== 'running') {
								if (this.snapshot.state.activeMeetingId === meetingId) {
									void this.loadMeetingDetail(meetingId, undefined, this.navSeq, {
										background: true,
									}).catch(() => {})
								}
								break
							}
						}
					})()
				}
				return run
			},

			cancelPluginRun: async (runId) => {
				const nextRun = await this.transport.cancelPluginRun(runId)
				if (nextRun) {
					this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'plugin_run', run: nextRun }))
				}
			},

			fetchWhiteboardArtifact: (meetingId, runId, signal) =>
				this.transport.fetchWhiteboardArtifact(meetingId, runId, signal),

			saveSettings: async (patch) => {
				const data = await this.transport.saveSettings(patch)
				this.updateState((prev) => ({
					...prev,
					settings: data.settings,
					audioIntelHealth: data.audioIntel ?? prev.audioIntelHealth,
					cloudSync: data.cloudSync ?? prev.cloudSync,
					plugins: data.plugins ?? prev.plugins,
				}))
				return data.settings
			},

			testConnection: async (target) => {
				const data = await this.transport.testConnection(target)
				if (target === 'audioIntel' && data.health) {
					const health = data.health
					this.updateState((prev) => ({ ...prev, audioIntelHealth: health }))
				}
				return data
			},

			saveGlossary: async (terms) => {
				const saved = await this.transport.saveGlossary(terms)
				this.updateState((prev) => ({ ...prev, glossary: saved }))
				return saved
			},

			rebuildIndex: async () => {
				const out = await this.transport.rebuildIndex()
				await this.bootstrap({ preserveView: true })
				return out
			},

			searchMeetings: (query, signal) => this.transport.listMeetings(query, signal),

			searchVault: (query, scope = 'all', signal) =>
				this.transport.searchVault(query, scope, signal),

			revealArtifact: (relPath) => this.transport.revealArtifact(relPath),

			startCloudSyncLogin: (endpoint, returnTo) =>
				this.transport.startCloudSyncLogin(endpoint, returnTo),

			fetchCloudSyncOverview: async () => {
				const data = await this.transport.fetchCloudSyncOverview()
				this.updateState((prev) =>
					reduceLiveWsEvent(prev, { type: 'sync_status', status: data.status }),
				)
				return data
			},

			triggerCloudSyncNow: async () => {
				const status = await this.transport.triggerCloudSyncNow()
				this.updateState((prev) => reduceLiveWsEvent(prev, { type: 'sync_status', status }))
				return status
			},

			logoutCloudSync: async (revokeRemote = true) => {
				const data = await this.transport.logoutCloudSync(revokeRemote)
				this.updateState((prev) => ({
					...prev,
					cloudSync: data.status,
					settings: data.settings,
				}))
				return data.status
			},

			listCloudSyncDevices: () => this.transport.listCloudSyncDevices(),

			revokeCloudSyncDevice: async (deviceId) => {
				const data = await this.transport.revokeCloudSyncDevice(deviceId)
				this.updateState((prev) => ({
					...prev,
					cloudSync: data.status,
					settings: data.settings,
				}))
				return data.devices
			},

			fetchWorkspaceStats: (range, scene) => this.transport.fetchWorkspaceStats(range, scene),

			fetchMeetingUsage: (meetingId) => this.transport.fetchMeetingUsage(meetingId),
		}
	}
}
