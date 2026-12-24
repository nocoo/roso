import { toast } from '@nocoo/basalt'
import {
	createContext,
	createElement,
	type ReactNode,
	useContext,
	useEffect,
	useRef,
	useSyncExternalStore,
} from 'react'
import type {
	AiTelemetryEntry,
	AudioIntelHealth,
	CloudSyncPhase,
	MeetingDetail,
	MeetingLiveTranslateState,
	MeetingSeries,
	MeetingSummary,
	PersonProfile,
	PluginManifest,
	PluginRunRecord,
	PublicAppSettings,
	RecordingMode,
	TranscriptTurn,
	UiLocale,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	WorkspaceTag,
} from '../../shared/types.ts'
import { HttpWsTransport } from '../mvvm/httpWsTransport.ts'
import {
	createExtremeWorkloadFixture,
	OfflineStandaloneTransport,
} from '../mvvm/offlineTransport.ts'
import {
	type MeetingSessionCommands,
	MeetingSessionStore,
	type SessionStoreSnapshot,
} from '../mvvm/sessionStore.ts'
import type { MeetingTransportPort, NotificationPort } from '../mvvm/types.d.ts'
import {
	type AppViewTab,
	type AutoEndPromptState,
	type IdleWarningState,
	type MeetingSessionState,
	partitionUpcomingMeetings,
	type SettingsTab,
} from './sessionState.ts'

export type {
	ConnectionTestTarget,
	CreateMeetingFormInput,
	CreateScheduledMeetingInput,
	SaveSettingsPatch,
	SpeakerOverrideInput,
	SpeakerOverrideResult,
	UpdateMeetingDetailsPatch,
	UpdatePersonPayload,
	UpsertPersonPayload,
} from '../mvvm/types.d.ts'

function shallowEqualRecord<T>(a: T, b: T): boolean {
	if (Object.is(a, b)) return true
	if (
		typeof a !== 'object' ||
		a === null ||
		typeof b !== 'object' ||
		b === null ||
		Array.isArray(a) ||
		Array.isArray(b)
	) {
		return false
	}
	const keysA = Object.keys(a)
	const keysB = Object.keys(b)
	if (keysA.length !== keysB.length) return false
	for (const key of keysA) {
		if (
			!Object.prototype.hasOwnProperty.call(b, key) ||
			!Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
		) {
			return false
		}
	}
	return true
}

const BASALT_NOTIFICATIONS: NotificationPort = {
	info: (msg) => toast.info(msg),
	warning: (msg) => toast.warning(msg),
	danger: (msg) => toast.danger(msg),
	success: (msg) => toast.success(msg),
}

export function detectStandaloneOfflineConfig(): {
	offline: boolean
	stressTurns: number | null
} {
	if (typeof window === 'undefined') {
		return { offline: false, stressTurns: null }
	}
	const params = new URLSearchParams(window.location.search)
	const envOffline =
		typeof import.meta !== 'undefined' &&
		Boolean(
			(import.meta as unknown as { env?: Record<string, string | undefined> }).env
				?.VITE_ROSO_OFFLINE === '1',
		)
	const queryOffline = params.get('offline') === '1' || params.get('standalone') === '1'
	const rawStress = params.get('stress')
	const parsedStress = rawStress ? Number.parseInt(rawStress, 10) : Number.NaN
	const stressTurns =
		Number.isFinite(parsedStress) && parsedStress > 0 ? Math.min(25_000, parsedStress) : null
	return {
		offline: envOffline || queryOffline || stressTurns !== null,
		stressTurns,
	}
}

export function createDefaultTransport(): MeetingTransportPort {
	const { offline, stressTurns } = detectStandaloneOfflineConfig()
	if (!offline) {
		return new HttpWsTransport()
	}
	if (stressTurns !== null) {
		return new OfflineStandaloneTransport({
			fixture: createExtremeWorkloadFixture({
				turnCount: stressTurns,
				entityCount: 100,
				glossaryCount: 200,
				peopleCount: 100,
				meetingCount: 24,
				liveStatus: true,
			}),
			simulateLivePulsesMs: 0,
		})
	}
	return new OfflineStandaloneTransport({ simulateLivePulsesMs: 1600 })
}

const SessionStoreContext = createContext<MeetingSessionStore | null>(null)

export function MeetingSessionProvider({
	store: externalStore,
	children,
}: {
	store?: MeetingSessionStore
	children: ReactNode
}) {
	const storeRef = useRef<MeetingSessionStore | null>(externalStore ?? null)
	if (!storeRef.current) {
		storeRef.current = new MeetingSessionStore({
			transport: createDefaultTransport(),
			notifications: BASALT_NOTIFICATIONS,
		})
	}

	useEffect(() => {
		const instance = storeRef.current
		if (!instance || externalStore) return
		instance.start()
		return () => {
			instance.dispose()
		}
	}, [externalStore])

	return createElement(SessionStoreContext.Provider, { value: storeRef.current }, children)
}

export function useSessionStore(): MeetingSessionStore {
	const store = useContext(SessionStoreContext)
	if (!store) {
		throw new Error('useSessionStore must be used inside <MeetingSessionProvider>')
	}
	return store
}

export function useSessionCommands(): MeetingSessionCommands {
	return useSessionStore().commands
}

export function useStoreSelector<T>(
	selector: (snapshot: SessionStoreSnapshot) => T,
	isEqual: (a: T, b: T) => boolean = shallowEqualRecord,
): T {
	const store = useSessionStore()
	const cacheRef = useRef<{ hasValue: boolean; value: T }>({
		hasValue: false,
		value: undefined as T,
	})

	const getSelected = () => {
		const next = selector(store.getSnapshot())
		if (cacheRef.current.hasValue && isEqual(cacheRef.current.value, next)) {
			return cacheRef.current.value
		}
		cacheRef.current = { hasValue: true, value: next }
		return next
	}

	return useSyncExternalStore(store.subscribe, getSelected, getSelected)
}

export function isSttConfiguredFromSettings(settings: PublicAppSettings | null): boolean {
	return (
		!settings ||
		settings.stt.provider === 'mock' ||
		(settings.stt.provider === 'mai'
			? Boolean(settings.stt.maiBaseUrl.trim()) && Boolean(settings.stt.hasMaiApiKey)
			: Boolean(settings.stt.hasApiKey))
	)
}

export interface ShellSlice {
	activeView: AppViewTab
	settingsTab: SettingsTab
	activeMeetingId: string | null
	selectedTagId: string | null
	selectedTag: WorkspaceTag | null
	activeTitle: string | undefined
	activeBreadcrumbTitle: string | null | undefined
	activeVaultAiThreadTitle: string | null
	isLive: boolean
	liveMeetingId: string | null
	liveMeetingTitle: string | undefined
	liveMeetingStatus: 'live' | 'paused' | null
	upcomingCount: number
	openActionsCount: number
	vaultAiThreadCount: number
	peopleCount: number
	tagsCount: number
	cloudSyncConnected: boolean
	cloudSyncPhase: CloudSyncPhase | null
	cloudSyncPendingCount: number
	cloudSyncEmail: string
	workspaceRootDir: string | undefined
	settingsTheme: 'light' | 'dark' | undefined
	settingsLocale: UiLocale | undefined
	sttConfigured: boolean
	transportMode: 'daemon' | 'offline'
}

export function useShellSlice(): ShellSlice {
	return useStoreSelector(({ state, meta }) => {
		const liveMeeting =
			state.activeDetail &&
			(state.activeDetail.status === 'live' || state.activeDetail.status === 'paused')
				? state.activeDetail
				: (state.meetings.find((m) => m.status === 'live' || m.status === 'paused') ?? null)
		let upcomingCount = 0
		for (const m of state.meetings) {
			if (m.status === 'pre') upcomingCount += 1
		}
		const selectedTag = state.selectedTagId
			? (state.tags.find((tag) => tag.id === state.selectedTagId) ?? null)
			: null
		const activeTitle = state.activeDetail?.title
		const liveMeetingTitle = liveMeeting?.title
		const liveMeetingStatus =
			liveMeeting?.status === 'live' || liveMeeting?.status === 'paused' ? liveMeeting.status : null
		const activeBreadcrumbTitle =
			state.activeView === 'live'
				? liveMeetingTitle
				: (activeTitle ??
					(state.activeMeetingId
						? (state.meetings.find((m) => m.id === state.activeMeetingId)?.title ?? null)
						: null))
		const activeVaultAiThreadTitle =
			state.activeVaultAiThread?.title ??
			(state.activeVaultAiThreadId
				? (state.vaultAiThreads.find((th) => th.id === state.activeVaultAiThreadId)?.title ?? null)
				: null)

		return {
			activeView: state.activeView,
			settingsTab: state.settingsTab,
			activeMeetingId: state.activeMeetingId,
			selectedTagId: state.selectedTagId,
			selectedTag,
			activeTitle,
			activeBreadcrumbTitle,
			activeVaultAiThreadTitle,
			isLive: liveMeeting !== null,
			liveMeetingId: liveMeeting?.id ?? null,
			liveMeetingTitle,
			liveMeetingStatus,
			upcomingCount,
			openActionsCount: state.openActionsCount,
			vaultAiThreadCount: state.vaultAiThreads.length,
			peopleCount: state.people.length,
			tagsCount: state.tags.length,
			cloudSyncConnected: Boolean(state.cloudSync?.connected),
			cloudSyncPhase: state.cloudSync?.phase ?? null,
			cloudSyncPendingCount: state.cloudSync?.pendingCount ?? 0,
			cloudSyncEmail: state.cloudSync?.userEmail ?? '',
			workspaceRootDir: state.settings?.workspaceRootDir,
			settingsTheme: state.settings?.theme,
			settingsLocale: state.settings?.locale,
			sttConfigured: isSttConfiguredFromSettings(state.settings),
			transportMode: meta.transportMode,
		}
	})
}

const EMPTY_MEETINGS: MeetingSummary[] = []

export function usePaletteMeetingsSlice(open: boolean): MeetingSummary[] {
	return useStoreSelector(({ state }) => (open ? state.meetings : EMPTY_MEETINGS), Object.is)
}

export function useAudioDockSlice(): {
	liveMeetingId: string | null
	mode: RecordingMode
	paused: boolean
	audioLevels: { mic: number; remote: number }
} {
	return useStoreSelector(({ state }) => {
		const liveMeeting =
			state.activeDetail &&
			(state.activeDetail.status === 'live' || state.activeDetail.status === 'paused')
				? state.activeDetail
				: (state.meetings.find((m) => m.status === 'live' || m.status === 'paused') ?? null)
		return {
			liveMeetingId: liveMeeting?.id ?? null,
			mode: liveMeeting?.mode ?? 'dual',
			paused: liveMeeting?.status === 'paused',
			audioLevels: state.audioLevels,
		}
	})
}

export function useSystemMonitorSlice(): {
	meetings: MeetingSummary[]
	settings: PublicAppSettings | null
	helperReachable: boolean
	audioIntelHealth: AudioIntelHealth | null
	daemonMemory: { rssBytes: number; heapUsedBytes: number } | null
	daemonError: string | null
	telemetry: AiTelemetryEntry[]
	aiStatus: MeetingSessionState['aiStatus']
} {
	return useStoreSelector(({ state, meta }) => ({
		meetings: state.meetings,
		settings: state.settings,
		helperReachable: state.helperReachable,
		audioIntelHealth: state.audioIntelHealth,
		daemonMemory: state.daemonMemory,
		daemonError: meta.error,
		telemetry: state.telemetry,
		aiStatus: state.aiStatus,
	}))
}

export function useLiveTranslateDriverSlice(): {
	meetingId: string | null
	enabled: boolean
	activeOutputRoute: 'helper' | 'browser'
	volume: number
	muted: boolean
	flushSeq: number
	offline: boolean
} {
	return useStoreSelector(({ state, meta }) => {
		const liveMeeting =
			state.activeDetail &&
			(state.activeDetail.status === 'live' || state.activeDetail.status === 'paused')
				? state.activeDetail
				: (state.meetings.find((m) => m.status === 'live' || m.status === 'paused') ?? null)
		const ltState = liveMeeting ? state.liveTranslateByMeeting[liveMeeting.id] : undefined
		const fallbackRoute = state.helperPlaybackSupported ? 'helper' : 'browser'
		return {
			meetingId: liveMeeting?.id ?? null,
			enabled: Boolean(liveMeeting && liveMeeting.status === 'live' && ltState?.enabled),
			activeOutputRoute: ltState?.activeOutputRoute ?? fallbackRoute,
			volume: ltState?.volume ?? state.settings?.liveTranslate.volume ?? 1,
			muted: ltState?.muted ?? false,
			flushSeq: state.liveTranslateFlushSeq,
			offline: meta.transportMode === 'offline',
		}
	})
}

export function useLiveInterimSlice(): Partial<Record<'mic' | 'remote', TranscriptTurn>> {
	return useStoreSelector(({ state }) => state.interimByTrack, Object.is)
}

export function useLiveCaptionSlice(): {
	interimByTrack: Partial<Record<'mic' | 'remote', TranscriptTurn>>
	aiStatus: MeetingSessionState['aiStatus']
	telemetry: AiTelemetryEntry[]
	audioActive: boolean
	remoteAudioActive: boolean
} {
	return useStoreSelector(({ state }) => {
		const paused = state.activeDetail?.status === 'paused'
		return {
			interimByTrack: state.interimByTrack,
			aiStatus: state.aiStatus,
			telemetry: state.telemetry,
			audioActive: !paused && (state.audioLevels.mic > 0.03 || state.audioLevels.remote > 0.03),
			remoteAudioActive: !paused && state.audioLevels.remote > 0.03,
		}
	})
}

export function useLiveViewSlice(): {
	meeting: MeetingDetail | null
	upcomingMeetings: MeetingSummary[]
	people: PersonProfile[]
	sttConfigured: boolean
	recentCommittedTurnIds: string[]
	aiFocusId: string | undefined
	idleWarning: IdleWarningState | null
	autoEndPrompt: AutoEndPromptState | null
	settings: PublicAppSettings | null
	audioIntelHealth: AudioIntelHealth | null
	glossary: string[]
	busyAction: boolean
	liveTranslateState: MeetingLiveTranslateState | null
	helperPlaybackSupported: boolean
} {
	const lastMeetingsRef = useRef<{ src: MeetingSummary[]; upcoming: MeetingSummary[] }>({
		src: [],
		upcoming: [],
	})
	return useStoreSelector(({ state, meta }) => {
		if (lastMeetingsRef.current.src !== state.meetings) {
			lastMeetingsRef.current = {
				src: state.meetings,
				upcoming: partitionUpcomingMeetings(state.meetings).upcoming,
			}
		}
		const activeDetail = state.activeDetail
		const liveTranslateState = activeDetail
			? (state.liveTranslateByMeeting[activeDetail.id] ?? null)
			: null
		return {
			meeting: activeDetail,
			upcomingMeetings: lastMeetingsRef.current.upcoming,
			people: state.people,
			sttConfigured: isSttConfiguredFromSettings(state.settings),
			recentCommittedTurnIds: state.recentCommittedTurnIds,
			aiFocusId: state.aiStatus.focusId,
			idleWarning: state.idleWarning,
			autoEndPrompt: state.autoEndPrompt,
			settings: state.settings,
			audioIntelHealth: state.audioIntelHealth,
			glossary: state.glossary,
			busyAction: meta.busyAction,
			liveTranslateState,
			helperPlaybackSupported: state.helperPlaybackSupported,
		}
	})
}

export function useReviewViewSlice(): {
	meeting: MeetingDetail | null
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	people: PersonProfile[]
	plugins: Array<PluginManifest & { enabled: boolean }>
	liveRuns: PluginRunRecord[]
	helperReachable: boolean
	sttConfigured: boolean
	busyAction: boolean
	usageRevision: number
	lastUsageMeetingId: string | null
	docsRevision: number
} {
	return useStoreSelector(({ state, meta }) => ({
		meeting: state.activeDetail,
		meetings: state.meetings,
		tags: state.tags,
		series: state.series,
		people: state.people,
		plugins: state.plugins,
		liveRuns: state.pluginRuns,
		helperReachable: state.helperReachable,
		sttConfigured: isSttConfiguredFromSettings(state.settings),
		busyAction: meta.busyAction,
		usageRevision: state.usageRevision,
		lastUsageMeetingId: state.lastUsageMeetingId,
		docsRevision: state.docsRevision,
	}))
}

export function useMeetingsViewSlice(): {
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	people: PersonProfile[]
	selectedTagId: string | null
	activeMeetingId: string | null
	cloudSyncConnected: boolean
	localDeviceName: string
	helperReachable: boolean
	sttConfigured: boolean
	liveRuns: PluginRunRecord[]
	busyAction: boolean
} {
	return useStoreSelector(({ state, meta }) => ({
		meetings: state.meetings,
		tags: state.tags,
		series: state.series,
		people: state.people,
		selectedTagId: state.selectedTagId,
		activeMeetingId: state.activeMeetingId,
		cloudSyncConnected: Boolean(state.cloudSync?.connected),
		localDeviceName: state.settings?.cloudSync.deviceName ?? '',
		helperReachable: state.helperReachable,
		sttConfigured: isSttConfiguredFromSettings(state.settings),
		liveRuns: state.pluginRuns,
		busyAction: meta.busyAction,
	}))
}

export function useUpcomingViewSlice(): {
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	people: PersonProfile[]
	initialMeetingId: string | null
	sttConfigured: boolean
	busyAction: boolean
} {
	return useStoreSelector(({ state, meta }) => ({
		meetings: state.meetings,
		tags: state.tags,
		series: state.series,
		people: state.people,
		initialMeetingId: state.activeMeetingId,
		sttConfigured: isSttConfiguredFromSettings(state.settings),
		busyAction: meta.busyAction,
	}))
}

export function useVaultAiViewSlice(): {
	threads: VaultAiThreadSummary[]
	activeThread: VaultAiThreadDetail | null
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	cloudSyncConnected: boolean
} {
	return useStoreSelector(({ state }) => ({
		threads: state.vaultAiThreads,
		activeThread: state.activeVaultAiThread,
		meetings: state.meetings,
		tags: state.tags,
		series: state.series,
		cloudSyncConnected: Boolean(state.cloudSync?.connected),
	}))
}

export function useActionsViewSlice(): {
	series: MeetingSeries[]
	people: PersonProfile[]
} {
	return useStoreSelector(({ state }) => ({
		series: state.series,
		people: state.people,
	}))
}

export function usePeopleViewSlice(): {
	people: PersonProfile[]
} {
	return useStoreSelector(({ state }) => ({
		people: state.people,
	}))
}

export function useTagsViewSlice(): {
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	meetings: MeetingSummary[]
	cloudSyncConnected: boolean
} {
	return useStoreSelector(({ state }) => ({
		tags: state.tags,
		series: state.series,
		meetings: state.meetings,
		cloudSyncConnected: Boolean(state.cloudSync?.connected),
	}))
}

export function useStatsViewSlice(): {
	usageRevision: number
} {
	return useStoreSelector(({ state }) => ({
		usageRevision: state.usageRevision,
	}))
}

export function useCloudSyncViewSlice(): {
	settings: PublicAppSettings | null
	cloudSyncStatus: MeetingSessionState['cloudSync']
} {
	return useStoreSelector(({ state }) => ({
		settings: state.settings,
		cloudSyncStatus: state.cloudSync,
	}))
}

export function useSettingsViewSlice(): {
	activeTab: SettingsTab
	settings: PublicAppSettings | null
	audioIntelHealth: AudioIntelHealth | null
	cloudSyncStatus: MeetingSessionState['cloudSync']
	glossary: string[]
	plugins: Array<PluginManifest & { enabled: boolean }>
} {
	return useStoreSelector(({ state }) => ({
		activeTab: state.settingsTab,
		settings: state.settings,
		audioIntelHealth: state.audioIntelHealth,
		cloudSyncStatus: state.cloudSync,
		glossary: state.glossary,
		plugins: state.plugins,
	}))
}
