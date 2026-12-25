import {
	Badge,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandItemTrailing,
	CommandList,
	CommandPalette,
	CommandSeparator,
	ContentIsland,
	LinkProvider,
	SegmentControl,
	Separator,
	Sidebar,
	SidebarBrand,
	SidebarDrawer,
	SidebarFooter,
	SidebarHeader,
	SidebarItem,
	SidebarNav,
	SidebarPartition,
	SidebarProvider,
	SidebarSearch,
	SidebarToggle,
	Spinner,
	ThemeToggle,
	toast,
} from '@nocoo/basalt'
import {
	AppHeader,
	AppHeaderMenuButton,
	HeaderAction,
	ProjectLinks,
} from '@nocoo/basalt/components/app-header'
import { AppMain, AppShell, AppSkipLink } from '@nocoo/basalt/components/app-shell'
import {
	AudioLines,
	BarChart3,
	CalendarClock,
	Clapperboard,
	Cloud,
	CloudOff,
	Cpu,
	Languages,
	Library,
	ListChecks,
	Moon,
	Plug,
	Radio,
	RefreshCw,
	Search,
	SlidersHorizontal,
	Sparkles,
	Sun,
	Tags,
	Users,
} from '@nocoo/basalt/icons'
import { useTheme } from '@nocoo/basalt/providers/theme'
import {
	type AnchorHTMLAttributes,
	createContext,
	Fragment,
	memo,
	type MouseEvent,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from 'react'
import webPkg from '../../../package.json' with { type: 'json' }
import type {
	AudioIntelHealth,
	MeetingDetail,
	MeetingLiveTranslateState,
	PersonProfile,
	PublicAppSettings,
	SearchMatchSource,
	SearchScope,
	TranscriptTurn,
	TranslationSettings,
	UiLocale,
	VaultSearchHit,
} from '../../shared/types.ts'
import { buildFallbackLiveTranslateState } from '../components/LiveInterpretDeck.tsx'
import type { SpeakerAssignSubmitInput } from '../components/SpeakerAssignPopover.tsx'
import { ConsoleAudioSection, SystemMonitorPanel } from '../components/SystemMonitorPanel.tsx'
import {
	buildSpeakerOrderMap,
	normalizeSpeakerKey,
	recordingModeShortLabel,
} from '../components/ui.tsx'
import { useI18n } from '../i18n.tsx'
import type { MeetingSessionStore } from '../mvvm/sessionStore.ts'
import { buildAppBreadcrumbs, parseAppRoute } from '../viewmodels/appRoute.ts'
import { resolveSpeakerDisplay } from '../viewmodels/peopleState.ts'
import {
	type AppViewTab,
	deriveLiveStageModels,
	filterMeetingsForView,
	formatDocumentTitle,
	formatDurationClock,
	type SettingsTab,
} from '../viewmodels/sessionState.ts'
import { useLiveTranslateAudio } from '../viewmodels/useLiveTranslateAudio.ts'
import {
	MeetingSessionProvider,
	useActionsViewSlice,
	useAudioDockSlice,
	useCloudSyncViewSlice,
	useLiveCaptionSlice,
	useLiveInterimSlice,
	useLiveTranslateDriverSlice,
	useLiveViewSlice,
	useMeetingsViewSlice,
	usePaletteMeetingsSlice,
	usePeopleViewSlice,
	useReviewViewSlice,
	useSessionCommands,
	useSessionStore,
	useSettingsViewSlice,
	useShellSlice,
	useStatsViewSlice,
	useSystemMonitorSlice,
	useTagsViewSlice,
	useUpcomingViewSlice,
	useVaultAiViewSlice,
} from '../viewmodels/useMeetingSessionViewModel.ts'
import { LiveCaptionStage } from '../components/LiveCaptionStage.tsx'
import { TranscriptLiveCache } from '../components/TranscriptLiveCache.tsx'
import { ActionsView } from './ActionsView.tsx'
import { CloudSyncView } from './CloudSyncView.tsx'
import { LiveView } from './LiveView.tsx'
import { MeetingsView } from './MeetingsView.tsx'
import { PeopleView } from './PeopleView.tsx'
import { ReviewView } from './ReviewView.tsx'
import { SettingsView } from './SettingsView.tsx'
import { StatsView } from './StatsView.tsx'
import { TagsView } from './TagsView.tsx'
import { UpcomingView } from './UpcomingView.tsx'
import { VaultAiView } from './VaultAiView.tsx'

const MOBILE_QUERY = '(width < 768px)'
function subscribeMobile(notify: () => void) {
	const media = window.matchMedia(MOBILE_QUERY)
	media.addEventListener('change', notify)
	return () => media.removeEventListener('change', notify)
}
function isMobileViewport() {
	return typeof window !== 'undefined' && window.matchMedia(MOBILE_QUERY).matches
}
function serverMobileViewport() {
	return false
}

function RosoMark() {
	return (
		<img
			src="/logo-48.png"
			alt=""
			aria-hidden="true"
			width={24}
			height={24}
			data-testid="sidebar-logo"
			className="size-6 shrink-0 object-contain"
		/>
	)
}

function highlightMatch(text: string, query: string) {
	const q = query.trim()
	if (!q) return text
	const idx = text.toLowerCase().indexOf(q.toLowerCase())
	if (idx < 0) return text
	return (
		<>
			{text.slice(0, idx)}
			<mark className="rounded-basalt-sm bg-basalt-warning-tint px-0.5 text-basalt-foreground">
				{text.slice(idx, idx + q.length)}
			</mark>
			{text.slice(idx + q.length)}
		</>
	)
}

function searchSourceMeta(
	source: SearchMatchSource,
	locale: UiLocale,
	matchedTurn?: VaultSearchHit['matchedTurn'],
): { label: string; tone: 'info' | 'success' | 'warning' | 'danger' | 'neutral' } {
	const en = locale === 'en'
	switch (source) {
		case 'title':
			return { label: en ? 'Title' : '标题', tone: 'info' }
		case 'tag':
			return { label: en ? 'Tag' : '标签', tone: 'success' }
		case 'series':
			return { label: en ? 'Series' : '系列', tone: 'neutral' }
		case 'meta':
			return { label: en ? 'Meta' : '元信息', tone: 'neutral' }
		case 'transcript':
			return {
				label: matchedTurn
					? `${en ? 'Transcript' : '逐字稿'} ${matchedTurn.at}`
					: en
						? 'Transcript'
						: '逐字稿',
				tone: 'warning',
			}
		case 'notes':
			return { label: en ? 'Notes' : '纪要', tone: 'success' }
		case 'workspace':
			return { label: 'Workspace', tone: 'info' }
		case 'annotation':
			return { label: en ? 'Note' : '批注', tone: 'danger' }
	}
}

const AppLinkNavigationContext = createContext<(href: string) => void>(() => {})

type AppRouterLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
	href: string
}

function AppRouterLink({ href, onClick, target, children, ...rest }: AppRouterLinkProps) {
	const navigate = useContext(AppLinkNavigationContext)
	const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
		onClick?.(event)
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey ||
			(target && target !== '_self') ||
			!href.startsWith('/')
		) {
			return
		}
		event.preventDefault()
		navigate(href)
	}
	return (
		<a href={href} target={target} onClick={handleClick} {...rest}>
			{children}
		</a>
	)
}

const SidebarAudioDockLeaf = memo(function SidebarAudioDockLeaf({
	collapsed,
	notify,
}: {
	collapsed: boolean
	notify: (text: string) => void
}) {
	const { t } = useI18n()
	const commands = useSessionCommands()
	const slice = useAudioDockSlice()
	const handleChangeCaptureMode = useCallback(
		(nextMode: 'mic' | 'remote' | 'dual') => {
			if (!slice.liveMeetingId) return
			void commands.updateMeetingMode(slice.liveMeetingId, nextMode).then(
				() => {
					notify(
						t(
							`已切换收音模式 · ${recordingModeShortLabel(nextMode)}`,
							`Audio mode switched · ${recordingModeShortLabel(nextMode)}`,
						),
					)
				},
				(err) => {
					toast.danger(
						err instanceof Error
							? err.message
							: t('切换收音模式失败', 'Failed to switch audio mode'),
					)
				},
			)
		},
		[slice.liveMeetingId, commands, notify, t],
	)

	if (!slice.liveMeetingId) return null
	return (
		<ConsoleAudioSection
			collapsed={collapsed}
			mode={slice.mode}
			paused={slice.paused}
			audioLevels={slice.audioLevels}
			onChangeMode={handleChangeCaptureMode}
		/>
	)
})

const SidebarSystemMonitorLeaf = memo(function SidebarSystemMonitorLeaf({
	collapsed,
	notify,
}: {
	collapsed: boolean
	notify: (text: string) => void
}) {
	const store = useSessionStore()
	const slice = useSystemMonitorSlice()
	const getQueueMetrics = useCallback(() => store.getQueueMetrics(), [store])
	const liveMeeting = useMemo(
		() => slice.meetings.find((m) => m.status === 'live' || m.status === 'paused') ?? null,
		[slice.meetings],
	)
	const audioSection = useMemo(
		() => (liveMeeting ? <SidebarAudioDockLeaf collapsed={collapsed} notify={notify} /> : null),
		[liveMeeting, collapsed, notify],
	)

	return (
		<SystemMonitorPanel
			collapsed={collapsed}
			meetings={slice.meetings}
			settings={slice.settings}
			helperReachable={slice.helperReachable}
			audioIntelHealth={slice.audioIntelHealth}
			daemonMemory={slice.daemonMemory}
			daemonError={slice.daemonError}
			telemetry={slice.telemetry}
			aiStatus={slice.aiStatus}
			isLive={liveMeeting !== null}
			paused={liveMeeting?.status === 'paused'}
			mode={liveMeeting?.mode ?? 'dual'}
			audioSection={audioSection}
			getQueueMetrics={getQueueMetrics}
		/>
	)
})

const LiveTranslateAudioDaemonLeaf = memo(function LiveTranslateAudioDaemonLeaf({
	activeView,
}: {
	activeView: AppViewTab
}) {
	const driver = useLiveTranslateDriverSlice()
	useLiveTranslateAudio({
		...driver,
		enabled: activeView !== 'live' && driver.enabled,
	})
	return null
})

const EMPTY_ATTENDEES: NonNullable<MeetingDetail['attendees']> = []

const LiveCaptionStageConnected = memo(function LiveCaptionStageConnected({
	meeting,
	people,
	settings,
	audioIntelHealth,
	liveTranslateState,
	helperPlaybackSupported,
	onOpenPerson,
	notify,
}: {
	meeting: MeetingDetail
	people: PersonProfile[]
	settings: PublicAppSettings | null
	audioIntelHealth: AudioIntelHealth | null
	liveTranslateState: MeetingLiveTranslateState
	helperPlaybackSupported: boolean
	onOpenPerson: (personId: string) => void
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const commands = useSessionCommands()
	const caption = useLiveCaptionSlice()
	const ltDriver = useLiveTranslateDriverSlice()
	const liveTranslateAudio = useLiveTranslateAudio(ltDriver)

	const interimTurns = useMemo(
		() =>
			[caption.interimByTrack.mic, caption.interimByTrack.remote].filter(
				(item): item is TranscriptTurn => Boolean(item),
			),
		[caption.interimByTrack],
	)

	const committedSpeakerOrderMap = useMemo(
		() => buildSpeakerOrderMap(meeting.turns),
		[meeting.turns],
	)
	const stageSpeakerOrderMap = useMemo(() => {
		if (interimTurns.length === 0) return committedSpeakerOrderMap
		const hasNewSpeaker = interimTurns.some((turn) => {
			if (turn.track !== 'remote') return false
			const key = normalizeSpeakerKey(turn.speaker)
			return Boolean(key) && !committedSpeakerOrderMap.has(key)
		})
		return hasNewSpeaker
			? buildSpeakerOrderMap([...meeting.turns, ...interimTurns])
			: committedSpeakerOrderMap
	}, [committedSpeakerOrderMap, meeting.turns, interimTurns])

	const paused = meeting.status === 'paused'
	const stageModels = useMemo(
		() =>
			deriveLiveStageModels({
				settings,
				audioIntelHealth,
				telemetry: caption.telemetry,
				aiStatus: caption.aiStatus,
				paused,
				interimActive: interimTurns.length > 0,
				audioActive: caption.audioActive,
				remoteAudioActive: caption.remoteAudioActive,
				translateEnabled: Boolean(meeting.translation.enabled),
				locale,
			}),
		[
			settings,
			audioIntelHealth,
			caption.telemetry,
			caption.aiStatus,
			paused,
			interimTurns.length,
			caption.audioActive,
			caption.remoteAudioActive,
			meeting.translation.enabled,
			locale,
		],
	)

	const handleUpdateTranslation = useCallback(
		(patch: Partial<TranslationSettings>) => {
			void commands.updateMeetingTranslation(meeting.id, patch)
		},
		[commands, meeting.id],
	)

	const handleOpenSettings = useCallback(() => {
		commands.setView('settings')
	}, [commands])

	const handleOverrideSpeaker = useCallback(
		async (input: SpeakerAssignSubmitInput) => {
			try {
				const res = await commands.overrideLiveSpeaker(meeting.id, input)
				const cleanSpeaker =
					res.matchedPerson?.name ??
					resolveSpeakerDisplay(
						res.targetSpeaker,
						meeting.attendees ?? [],
						people,
						meeting.workspace.entities ?? [],
					).displayName
				notify(
					res.matchedPerson
						? res.updatedCount > 0
							? t(
									`已关联到 ${res.matchedPerson.name}（更新 ${res.updatedCount} 条发言）`,
									`Linked to ${res.matchedPerson.name} (${res.updatedCount} turns updated)`,
								)
							: t(
									`已关联当前说话人为 ${res.matchedPerson.name}`,
									`Active speaker linked to ${res.matchedPerson.name}`,
								)
						: res.updatedCount > 0
							? t(
									`说话人已修正为 ${cleanSpeaker}（更新 ${res.updatedCount} 条发言）`,
									`Speaker updated to ${cleanSpeaker} (${res.updatedCount} turns updated)`,
								)
							: t(
									`后续说话人已切换为 ${cleanSpeaker}`,
									`Active speaker switched to ${cleanSpeaker}`,
								),
				)
			} catch (err) {
				toast.danger(
					err instanceof Error ? err.message : t('修正说话人失败', 'Failed to update speaker'),
				)
			}
		},
		[commands, meeting.id, meeting.attendees, meeting.workspace.entities, people, notify, t],
	)

	const latestCommittedTurn = meeting.turns[meeting.turns.length - 1] ?? null

	return (
		<LiveCaptionStage
			meetingId={meeting.id}
			meetingStatus={meeting.status}
			durationSec={meeting.durationSec}
			updatedAt={meeting.updatedAt}
			interimTurns={interimTurns}
			latestCommittedTurn={latestCommittedTurn}
			turns={meeting.turns}
			entities={meeting.workspace.entities}
			attendees={meeting.attendees ?? EMPTY_ATTENDEES}
			people={people}
			speakerOrderMap={stageSpeakerOrderMap}
			mode={meeting.mode}
			paused={paused}
			translation={meeting.translation}
			settings={settings}
			liveTranslateState={liveTranslateState}
			liveTranslateAudio={liveTranslateAudio}
			helperPlaybackSupported={helperPlaybackSupported}
			stageModels={stageModels}
			telemetry={caption.telemetry}
			onUpdateTranslation={handleUpdateTranslation}
			onUpdateLiveTranslate={commands.updateMeetingLiveTranslate}
			onFlushLiveTranslate={commands.flushMeetingLiveTranslate}
			onOpenSettings={handleOpenSettings}
			onOverrideSpeaker={handleOverrideSpeaker}
			onOpenPerson={onOpenPerson}
		/>
	)
})

const TranscriptLiveCacheConnected = memo(function TranscriptLiveCacheConnected({
	meeting,
	people,
}: {
	meeting: MeetingDetail
	people: PersonProfile[]
}) {
	const interimByTrack = useLiveInterimSlice()
	const interimTurns = useMemo(
		() =>
			[interimByTrack.mic, interimByTrack.remote].filter((item): item is TranscriptTurn =>
				Boolean(item),
			),
		[interimByTrack],
	)
	const committedSpeakerOrderMap = useMemo(
		() => buildSpeakerOrderMap(meeting.turns),
		[meeting.turns],
	)
	const cacheSpeakerOrderMap = useMemo(() => {
		if (interimTurns.length === 0) return committedSpeakerOrderMap
		const hasNewSpeaker = interimTurns.some((turn) => {
			if (turn.track !== 'remote') return false
			const key = normalizeSpeakerKey(turn.speaker)
			return Boolean(key) && !committedSpeakerOrderMap.has(key)
		})
		return hasNewSpeaker
			? buildSpeakerOrderMap([...meeting.turns, ...interimTurns])
			: committedSpeakerOrderMap
	}, [committedSpeakerOrderMap, meeting.turns, interimTurns])

	return (
		<TranscriptLiveCache
			meetingId={meeting.id}
			meetingStatus={meeting.status}
			interimTurns={interimTurns}
			turns={meeting.turns}
			entities={meeting.workspace.entities}
			attendees={meeting.attendees ?? EMPTY_ATTENDEES}
			people={people}
			speakerOrderMap={cacheSpeakerOrderMap}
			mode={meeting.mode}
			paused={meeting.status === 'paused'}
		/>
	)
})

const LiveViewConnected = memo(function LiveViewConnected({
	onOpenPerson,
	onOpenAudioSettings,
	notify,
}: {
	onOpenPerson: (personId: string) => void
	onOpenAudioSettings: () => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useLiveViewSlice()

	const activeId = slice.meeting?.id ?? null
	const activeMode = slice.meeting?.mode ?? null
	const effectiveLiveTranslateState = useMemo(() => {
		if (slice.liveTranslateState) return slice.liveTranslateState
		if (!activeId || !activeMode) return null
		return buildFallbackLiveTranslateState(
			activeId,
			activeMode,
			slice.settings,
			slice.helperPlaybackSupported,
		)
	}, [
		slice.liveTranslateState,
		activeId,
		activeMode,
		slice.settings,
		slice.helperPlaybackSupported,
	])

	const captionSlot =
		slice.meeting &&
		(slice.meeting.status === 'live' || slice.meeting.status === 'paused') &&
		effectiveLiveTranslateState ? (
			<LiveCaptionStageConnected
				meeting={slice.meeting}
				people={slice.people}
				settings={slice.settings}
				audioIntelHealth={slice.audioIntelHealth}
				liveTranslateState={effectiveLiveTranslateState}
				helperPlaybackSupported={slice.helperPlaybackSupported}
				onOpenPerson={onOpenPerson}
				notify={notify}
			/>
		) : undefined

	const transcriptFooterSlot =
		slice.meeting && (slice.meeting.status === 'live' || slice.meeting.status === 'paused') ? (
			<TranscriptLiveCacheConnected meeting={slice.meeting} people={slice.people} />
		) : undefined

	return (
		<LiveView
			meeting={slice.meeting}
			upcomingMeetings={slice.upcomingMeetings}
			people={slice.people}
			sttConfigured={slice.sttConfigured}
			recentCommittedTurnIds={slice.recentCommittedTurnIds}
			aiFocusId={slice.aiFocusId ?? null}
			captionStageSlot={captionSlot}
			transcriptFooterSlot={transcriptFooterSlot}
			idleWarning={slice.idleWarning}
			autoEndPrompt={slice.autoEndPrompt}
			settings={slice.settings}
			audioIntelHealth={slice.audioIntelHealth}
			glossary={slice.glossary}
			busyAction={slice.busyAction}
			onCreateAndStart={commands.createAndStartMeeting}
			onResumeMeeting={commands.resumeMeeting}
			onPauseOrResume={commands.pauseOrResumeLive}
			onEnd={commands.endLiveMeeting}
			onDiscard={commands.discardLiveMeeting}
			onKeepAlive={commands.keepAliveMeeting}
			onOverrideSpeaker={commands.overrideLiveSpeaker}
			onLinkPerson={commands.linkPersonToMeeting}
			onOpenPerson={onOpenPerson}
			onUpdateTranslation={commands.updateMeetingTranslation}
			liveTranslateState={effectiveLiveTranslateState}
			helperPlaybackSupported={slice.helperPlaybackSupported}
			onUpdateLiveTranslate={commands.updateMeetingLiveTranslate}
			onFlushLiveTranslate={commands.flushMeetingLiveTranslate}
			onToggleAction={commands.toggleAction}
			onSubmitAnnotation={commands.submitAnnotation}
			onAskCopilot={commands.askCopilot}
			onOpenView={commands.setView}
			onOpenAudioSettings={onOpenAudioSettings}
			onBack={commands.goBack}
			notify={notify}
		/>
	)
})

const UpcomingViewConnected = memo(function UpcomingViewConnected({
	onOpenPerson,
	onOpenSettingsSection,
	notify,
}: {
	onOpenPerson: (personId: string) => void
	onOpenSettingsSection: (sectionId: string) => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useUpcomingViewSlice()
	const handleOpenMeeting = useCallback(
		(meetingId: string) => {
			void commands.selectMeeting(meetingId)
		},
		[commands],
	)
	return (
		<UpcomingView
			meetings={slice.meetings}
			tags={slice.tags}
			series={slice.series}
			people={slice.people}
			initialMeetingId={slice.initialMeetingId}
			sttConfigured={slice.sttConfigured}
			busyAction={slice.busyAction}
			onCreateScheduled={commands.createScheduledMeeting}
			onUpdateMeetingDetails={commands.updateMeetingDetails}
			onPutMeetingDoc={commands.putMeetingDocument}
			onFetchContextMarkdown={commands.fetchMeetingContextMarkdown}
			onCreateSeries={commands.createSeries}
			onResumeMeeting={commands.resumeMeeting}
			onOpenMeeting={handleOpenMeeting}
			onOpenPerson={onOpenPerson}
			onDeleteMeeting={commands.deleteMeeting}
			onOpenSettingsSection={onOpenSettingsSection}
			notify={notify}
		/>
	)
})

const MeetingsViewConnected = memo(function MeetingsViewConnected({
	meetingsQuery,
	meetingsMatchIds,
	meetingsSeriesId,
	onSelectSeries,
	onSearchQueryChange,
	onOpenSearch,
	onOpenPerson,
	notify,
}: {
	meetingsQuery: string
	meetingsMatchIds: string[] | null
	meetingsSeriesId: string | null
	onSelectSeries: (id: string | null) => void
	onSearchQueryChange: (query: string) => void
	onOpenSearch: () => void
	onOpenPerson: (personId: string) => void
	notify: (text: string) => void
}) {
	const { t } = useI18n()
	const commands = useSessionCommands()
	const slice = useMeetingsViewSlice()

	const handleOpenVaultAi = useCallback(
		(meetingIds?: string[]) => {
			if (meetingIds && meetingIds.length > 0) {
				void commands
					.createVaultAiThread({
						title: t(
							`分析已选 ${meetingIds.length} 场会议`,
							`Analyze ${meetingIds.length} selected meetings`,
						),
						mode: meetingIds.length > 1 ? 'compare' : 'qa',
						scope: {
							range: 'all',
							scene: null,
							seriesId: null,
							tagIds: [],
							meetingIds,
						},
					})
					.catch((err) => {
						toast.danger(
							err instanceof Error
								? err.message
								: t('打开知识库 AI 失败', 'Failed to open Vault AI'),
						)
					})
			} else {
				commands.setView('vault-ai')
			}
		},
		[commands, t],
	)

	return (
		<MeetingsView
			meetings={slice.meetings}
			tags={slice.tags}
			series={slice.series}
			people={slice.people}
			selectedTagId={slice.selectedTagId}
			onSelectTag={commands.setSelectedTagId}
			selectedSeriesId={meetingsSeriesId}
			onSelectSeries={onSelectSeries}
			searchQuery={meetingsQuery}
			matchedMeetingIds={meetingsMatchIds}
			onSearchQueryChange={onSearchQueryChange}
			onOpenSearch={onOpenSearch}
			activeMeetingId={slice.activeMeetingId}
			cloudSyncConnected={slice.cloudSyncConnected}
			localDeviceName={slice.localDeviceName}
			helperReachable={slice.helperReachable}
			sttConfigured={slice.sttConfigured}
			liveRuns={slice.liveRuns}
			busyAction={slice.busyAction}
			onSelectMeeting={commands.selectMeeting}
			onOpenView={commands.setView}
			onCreateAndStart={commands.createAndStartMeeting}
			onResumeMeeting={commands.resumeMeeting}
			onDeleteMeeting={commands.deleteMeeting}
			onRenameMeeting={commands.renameMeeting}
			onUpdateMeetingMeta={commands.updateMeetingMeta}
			onCreateSeries={commands.createSeries}
			onRunPlugin={commands.runPlugin}
			onOpenVaultAi={handleOpenVaultAi}
			onOpenPerson={onOpenPerson}
			onReveal={commands.revealArtifact}
			notify={notify}
		/>
	)
})

const VaultAiViewConnected = memo(function VaultAiViewConnected({
	onSetReviewFocus,
	notify,
}: {
	onSetReviewFocus: (
		focus: {
			meetingId: string
			tab?: 'notes' | 'transcript'
			query?: string
			seekSec?: number
		} | null,
	) => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useVaultAiViewSlice()
	return (
		<VaultAiView
			threads={slice.threads}
			activeThread={slice.activeThread}
			meetings={slice.meetings}
			tags={slice.tags}
			series={slice.series}
			cloudSyncConnected={slice.cloudSyncConnected}
			onSelectThread={commands.selectVaultAiThread}
			onCreateThread={commands.createVaultAiThread}
			onUpdateThread={commands.updateVaultAiThread}
			onDeleteThread={commands.deleteVaultAiThread}
			onSendMessage={commands.sendVaultAiMessage}
			onRegenerateMessage={commands.regenerateVaultAiMessage}
			onOpenCitation={(citation) => {
				const cited = slice.meetings.find((m) => m.id === citation.meetingId)
				if (cited?.status === 'pre') {
					onSetReviewFocus(null)
					void commands.selectMeeting(citation.meetingId, 'upcoming')
					return
				}
				if (cited?.status === 'live' || cited?.status === 'paused') {
					onSetReviewFocus(null)
					void commands.selectMeeting(citation.meetingId, 'live')
					return
				}
				if (typeof citation.turnStartSec === 'number') {
					onSetReviewFocus({
						meetingId: citation.meetingId,
						tab: 'transcript',
						seekSec: citation.turnStartSec,
					})
				} else {
					onSetReviewFocus(null)
				}
				void commands.selectMeeting(citation.meetingId, 'review')
			}}
			notify={notify}
		/>
	)
})

const ActionsViewConnected = memo(function ActionsViewConnected({
	onOpenPerson,
	notify,
}: {
	onOpenPerson: (personId: string) => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useActionsViewSlice()
	return (
		<ActionsView
			series={slice.series}
			people={slice.people}
			onFetchActions={commands.fetchActions}
			onSetActionStatus={commands.setActionStatus}
			onBatchSetActionsStatus={commands.batchSetActionsStatus}
			onSelectMeeting={commands.selectMeeting}
			onOpenPerson={onOpenPerson}
			notify={notify}
		/>
	)
})

const ReviewViewConnected = memo(function ReviewViewConnected({
	reviewFocus,
	onConsumeFocus,
	onOpenPerson,
	notify,
}: {
	reviewFocus: {
		meetingId: string
		tab?: 'notes' | 'transcript'
		query?: string
		seekSec?: number
	} | null
	onConsumeFocus: () => void
	onOpenPerson: (personId: string) => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useReviewViewSlice()
	return (
		<ReviewView
			meeting={slice.meeting}
			meetings={slice.meetings}
			tags={slice.tags}
			series={slice.series}
			people={slice.people}
			onOverrideSpeaker={commands.overrideLiveSpeaker}
			onOpenPerson={onOpenPerson}
			plugins={slice.plugins}
			liveRuns={slice.liveRuns}
			onStartWhiteboard={commands.startWhiteboardRun}
			onCancelPluginRun={commands.cancelPluginRun}
			helperReachable={slice.helperReachable}
			sttConfigured={slice.sttConfigured}
			busyAction={slice.busyAction}
			onToggleAction={commands.toggleAction}
			onSubmitAnnotation={commands.submitAnnotation}
			onRenameMeeting={commands.renameMeeting}
			onUpdateMeetingMeta={commands.updateMeetingMeta}
			onCreateSeries={commands.createSeries}
			onRunPlugin={commands.runPlugin}
			onAskCopilot={commands.askCopilot}
			onRegenerateNotes={commands.regenerateNotes}
			onFetchMeetingUsage={commands.fetchMeetingUsage}
			usageRevision={slice.usageRevision}
			lastUsageMeetingId={slice.lastUsageMeetingId}
			docsRevision={slice.docsRevision}
			onListDocuments={commands.listMeetingDocuments}
			onGetDocument={commands.getMeetingDocument}
			onPutDocument={commands.putMeetingDocument}
			onDeleteDocument={commands.deleteMeetingDocument}
			onInspectAudio={commands.inspectMeetingAudio}
			onComputeTranscribe={commands.computeMeetingTranscribe}
			onComputeFuse={commands.computeFuseTranscript}
			onGetTranscriptRevision={commands.getMeetingTranscriptRevision}
			onPutTranscript={commands.putMeetingTranscript}
			onReveal={commands.revealArtifact}
			initialFocus={reviewFocus}
			onConsumeFocus={onConsumeFocus}
			onCreateFollowUp={commands.createAndStartMeeting}
			onResumeMeeting={commands.resumeMeeting}
			onOpenView={commands.setView}
			onBack={commands.goBack}
			notify={notify}
		/>
	)
})

const PeopleViewConnected = memo(function PeopleViewConnected({
	focusPersonId,
	onConsumeFocusPerson,
	notify,
}: {
	focusPersonId: string | null
	onConsumeFocusPerson: () => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = usePeopleViewSlice()
	return (
		<PeopleView
			people={slice.people}
			focusPersonId={focusPersonId}
			onConsumeFocusPerson={onConsumeFocusPerson}
			onUpsertPerson={commands.upsertPerson}
			onUpdatePerson={commands.updatePerson}
			onDeletePerson={commands.deletePerson}
			onMergePeople={commands.mergePeople}
			notify={notify}
		/>
	)
})

const TagsViewConnected = memo(function TagsViewConnected({
	onFilterBySeries,
	notify,
}: {
	onFilterBySeries: (seriesId: string) => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useTagsViewSlice()
	const handleFilterByTag = useCallback(
		(tagId: string) => {
			commands.setSelectedTagId(tagId, true)
		},
		[commands],
	)
	return (
		<TagsView
			tags={slice.tags}
			series={slice.series}
			meetings={slice.meetings}
			cloudSyncConnected={slice.cloudSyncConnected}
			onCreateTag={commands.createTag}
			onUpdateTag={commands.updateTag}
			onReorderTags={commands.reorderTags}
			onDeleteTag={commands.deleteTag}
			onCreateSeries={commands.createSeries}
			onUpdateSeries={commands.updateSeries}
			onDeleteSeries={commands.deleteSeries}
			onFilterByTag={handleFilterByTag}
			onFilterBySeries={onFilterBySeries}
			notify={notify}
		/>
	)
})

const StatsViewConnected = memo(function StatsViewConnected() {
	const commands = useSessionCommands()
	const slice = useStatsViewSlice()
	return (
		<StatsView
			usageRevision={slice.usageRevision}
			onFetchStats={commands.fetchWorkspaceStats}
			onSelectMeeting={commands.selectMeeting}
		/>
	)
})

const CloudSyncViewConnected = memo(function CloudSyncViewConnected({
	notify,
}: {
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useCloudSyncViewSlice()
	return (
		<CloudSyncView
			settings={slice.settings}
			cloudSyncStatus={slice.cloudSyncStatus}
			onFetchOverview={commands.fetchCloudSyncOverview}
			onStartLogin={commands.startCloudSyncLogin}
			onTriggerSyncNow={commands.triggerCloudSyncNow}
			onLogout={commands.logoutCloudSync}
			onRevokeDevice={commands.revokeCloudSyncDevice}
			onSaveSettings={commands.saveSettings}
			onTestConnection={commands.testConnection}
			onSelectMeeting={commands.selectMeeting}
			notify={notify}
		/>
	)
})

const SettingsViewConnected = memo(function SettingsViewConnected({
	resolvedTheme,
	onThemeChange,
	settingsSectionId,
	onConsumeSection,
	notify,
}: {
	resolvedTheme: 'light' | 'dark'
	onThemeChange: (next: 'light' | 'dark') => void
	settingsSectionId: string | null
	onConsumeSection: () => void
	notify: (text: string) => void
}) {
	const commands = useSessionCommands()
	const slice = useSettingsViewSlice()
	const handleOpenCloudSync = useCallback(() => {
		commands.setView('sync')
	}, [commands])
	return (
		<SettingsView
			activeTab={slice.activeTab}
			settings={slice.settings}
			audioIntelHealth={slice.audioIntelHealth}
			cloudSyncStatus={slice.cloudSyncStatus}
			glossary={slice.glossary}
			plugins={slice.plugins}
			theme={resolvedTheme}
			onThemeChange={onThemeChange}
			onSaveSettings={commands.saveSettings}
			onTestConnection={commands.testConnection}
			onSaveGlossary={commands.saveGlossary}
			onRebuildIndex={commands.rebuildIndex}
			onOpenCloudSyncView={handleOpenCloudSync}
			initialSectionId={settingsSectionId}
			onConsumeSection={onConsumeSection}
			notify={notify}
		/>
	)
})

export function App({ store }: { store?: MeetingSessionStore } = {}) {
	return (
		<MeetingSessionProvider store={store}>
			<AppShellContent />
		</MeetingSessionProvider>
	)
}

function AppShellContent() {
	const commands = useSessionCommands()
	const shell = useShellSlice()
	const { replaceRoute, searchVault, searchMeetings, saveSettings, setSettingsTab } = commands
	const { theme, setTheme } = useTheme()
	const { locale, setLocale, t } = useI18n()
	const mobile = useSyncExternalStore(subscribeMobile, isMobileViewport, serverMobileViewport)
	const [collapsed, setCollapsed] = useState(false)
	const [drawerOpen, setDrawerOpen] = useState(false)
	const [searchOpen, setSearchOpen] = useState(false)
	const [searchDraft, setSearchDraft] = useState('')
	const [searchScope, setSearchScope] = useState<SearchScope>('all')
	const [searchHits, setSearchHits] = useState<VaultSearchHit[] | null>(null)
	const [searching, setSearching] = useState(false)
	const [meetingsQuery, setMeetingsQuery] = useState('')
	const [meetingsMatchIds, setMeetingsMatchIds] = useState<string[] | null>(null)
	const [meetingsSeriesId, setMeetingsSeriesId] = useState<string | null>(null)
	const [settingsSectionId, setSettingsSectionId] = useState<string | null>(null)
	const [focusPersonId, setFocusPersonId] = useState<string | null>(null)
	const [reviewFocus, setReviewFocus] = useState<{
		meetingId: string
		tab?: 'notes' | 'transcript'
		query?: string
		seekSec?: number
	} | null>(null)
	const menuButtonRef = useRef<HTMLButtonElement>(null)
	const hydratedThemeRef = useRef(false)
	const hydratedLocaleRef = useRef(false)

	const paletteMeetings = usePaletteMeetingsSlice(searchOpen)

	const navPartitions = useMemo<
		Array<{
			key: string
			label: string
			items: Array<{
				key: string
				value: AppViewTab
				settingsTab?: SettingsTab
				label: string
				icon: typeof Library
			}>
		}>
	>(
		() => [
			{
				key: 'prepare',
				label: t('筹备', 'Prepare'),
				items: [
					{
						key: 'upcoming',
						value: 'upcoming' as const,
						label: t('待开日程', 'Upcoming'),
						icon: CalendarClock,
					},
				],
			},
			{
				key: 'live',
				label: t('现场', 'Live'),
				items: [
					{
						key: 'live',
						value: 'live' as const,
						label: t('实时录制', 'Live Session'),
						icon: Radio,
					},
				],
			},
			{
				key: 'vault',
				label: t('沉淀', 'Vault'),
				items: [
					{
						key: 'meetings',
						value: 'meetings' as const,
						label: t('会议记录', 'Meetings'),
						icon: Library,
					},
					{
						key: 'actions',
						value: 'actions' as const,
						label: t('行动待办', 'Actions'),
						icon: ListChecks,
					},
					{
						key: 'vault-ai',
						value: 'vault-ai' as const,
						label: t('知识库 AI', 'Vault AI'),
						icon: Sparkles,
					},
					{
						key: 'people',
						value: 'people' as const,
						label: t('人物目录', 'People'),
						icon: Users,
					},
					{
						key: 'tags',
						value: 'tags' as const,
						label: t('标签与系列', 'Tags & Series'),
						icon: Tags,
					},
				],
			},
			{
				key: 'system',
				label: t('系统', 'System'),
				items: [
					{
						key: 'stats',
						value: 'stats' as const,
						label: t('用量统计', 'Usage Stats'),
						icon: BarChart3,
					},
					{
						key: 'sync',
						value: 'sync' as const,
						label: t('云端同步', 'Cloud Sync'),
						icon: Cloud,
					},
					{
						key: 'settings-general',
						value: 'settings' as const,
						settingsTab: 'general' as const,
						label: t('通用设置', 'General'),
						icon: SlidersHorizontal,
					},
					{
						key: 'settings-models',
						value: 'settings' as const,
						settingsTab: 'models' as const,
						label: t('模型与翻译', 'Models & Translation'),
						icon: Cpu,
					},
					{
						key: 'settings-audio',
						value: 'settings' as const,
						settingsTab: 'audio' as const,
						label: t('语音与音频', 'Speech & Audio'),
						icon: AudioLines,
					},
					{
						key: 'settings-integrations',
						value: 'settings' as const,
						settingsTab: 'integrations' as const,
						label: t('AI 接入', 'AI Integrations'),
						icon: Plug,
					},
				],
			},
		],
		[t],
	)

	const allNavItems = useMemo(
		() => navPartitions.flatMap((partition) => partition.items),
		[navPartitions],
	)

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
				event.preventDefault()
				setSearchOpen((prev) => !prev)
				return
			}
			if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
				const target = event.target as HTMLElement | null
				const tag = target?.tagName
				if (
					tag === 'INPUT' ||
					tag === 'TEXTAREA' ||
					tag === 'SELECT' ||
					target?.isContentEditable
				) {
					return
				}
				event.preventDefault()
				setSearchOpen(true)
			}
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [])

	useEffect(() => {
		const params = new URLSearchParams(window.location.search)
		const viewParam = params.get('view')
		const syncParam = params.get('sync')
		if (!viewParam && !syncParam) return
		if (syncParam === 'connected') {
			toast.success(t('已登录 Cloudflare 云端同步', 'Connected to Cloudflare Cloud Sync'))
		} else if (syncParam === 'error') {
			const msg = params.get('message') || t('云端同步登录失败', 'Cloud sync login failed')
			toast.danger(msg)
		}
		replaceRoute(parseAppRoute(window.location.pathname, window.location.search))
	}, [t, replaceRoute])

	useEffect(() => {
		if (!searchOpen) {
			setSearchDraft('')
			setSearchScope('all')
			setSearchHits(null)
			setSearching(false)
			return
		}
		const clean = searchDraft.trim()
		if (!clean) {
			setSearchHits(null)
			setSearching(false)
			return
		}
		let cancelled = false
		setSearching(true)
		const timer = window.setTimeout(() => {
			void searchVault(clean, searchScope).then(
				(hits) => {
					if (!cancelled) {
						setSearchHits(hits)
						setSearching(false)
					}
				},
				() => {
					if (!cancelled) {
						setSearchHits(null)
						setSearching(false)
					}
				},
			)
		}, 120)
		return () => {
			cancelled = true
			window.clearTimeout(timer)
		}
	}, [searchOpen, searchDraft, searchScope, searchVault])

	useEffect(() => {
		const clean = meetingsQuery.trim()
		if (!clean) {
			setMeetingsMatchIds(null)
			return
		}
		let cancelled = false
		void searchMeetings(clean).then(
			(hits) => {
				if (!cancelled) setMeetingsMatchIds(hits.map((m) => m.id))
			},
			() => {
				if (!cancelled) setMeetingsMatchIds(null)
			},
		)
		return () => {
			cancelled = true
		}
	}, [meetingsQuery, searchMeetings])

	const paletteHits: VaultSearchHit[] = useMemo(() => {
		if (!searchOpen) return []
		const clean = searchDraft.trim()
		if (!clean) {
			return paletteMeetings.slice(0, 6).map((meeting) => ({
				meeting,
				score: 0,
				matchedSources: [],
				excerpt: meeting.snippet || meeting.overview,
			}))
		}
		if (searchHits !== null) return searchHits
		return filterMeetingsForView(paletteMeetings, { query: clean }).map((meeting) => ({
			meeting,
			score: 50,
			matchedSources: ['meta'],
			excerpt: meeting.snippet || meeting.overview,
		}))
	}, [searchOpen, paletteMeetings, searchDraft, searchHits])

	useEffect(() => {
		if (!mobile) setDrawerOpen(false)
	}, [mobile])

	useEffect(() => {
		if (!hydratedThemeRef.current && shell.settingsTheme) {
			hydratedThemeRef.current = true
			try {
				if (!window.localStorage.getItem('theme')) {
					setTheme(shell.settingsTheme)
				}
			} catch {
				setTheme(shell.settingsTheme)
			}
		}
	}, [shell.settingsTheme, setTheme])

	useEffect(() => {
		if (!hydratedLocaleRef.current && shell.settingsLocale) {
			hydratedLocaleRef.current = true
			try {
				const stored = window.localStorage.getItem('roso-locale')
				if (stored === 'zh' || stored === 'en') {
					if (stored !== shell.settingsLocale) {
						void saveSettings({ locale: stored }).catch(() => {})
					}
					return
				}
			} catch {
				// Ignore storage access errors
			}
			setLocale(shell.settingsLocale)
		}
	}, [shell.settingsLocale, saveSettings, setLocale])

	const toggleLocale = useCallback(() => {
		const next = locale === 'zh' ? 'en' : 'zh'
		setLocale(next)
		void saveSettings({ locale: next }).catch(() => {})
	}, [locale, setLocale, saveSettings])

	const resolvedTheme: 'light' | 'dark' =
		theme === 'dark' ||
		(theme === 'system' &&
			typeof window !== 'undefined' &&
			window.matchMedia('(prefers-color-scheme: dark)').matches)
			? 'dark'
			: 'light'

	const notify = useCallback((text: string) => {
		toast.success(text)
	}, [])

	const headerBreadcrumbs = useMemo(
		() =>
			buildAppBreadcrumbs({
				activeView: shell.activeView,
				settingsTab: shell.settingsTab,
				locale,
				activeMeetingTitle: shell.activeBreadcrumbTitle,
				activeMeetingIsLive: shell.isLive,
				selectedTag: shell.selectedTag,
				activeVaultAiThreadTitle: shell.activeVaultAiThreadTitle,
			}).map((seg) => ({
				...(seg.href ? { href: seg.href } : {}),
				label: seg.truncate ? (
					<span className="inline-block max-w-[28ch] truncate align-bottom" title={seg.label}>
						{seg.label}
					</span>
				) : (
					seg.label
				),
			})),
		[
			shell.activeView,
			shell.settingsTab,
			locale,
			shell.activeBreadcrumbTitle,
			shell.isLive,
			shell.selectedTag,
			shell.activeVaultAiThreadTitle,
		],
	)

	useEffect(() => {
		document.title = formatDocumentTitle({
			activeView: shell.activeView,
			settingsTab: shell.settingsTab,
			locale,
			activeTitle:
				shell.activeView === 'vault-ai' ? shell.activeVaultAiThreadTitle : shell.activeTitle,
			liveMeeting:
				shell.liveMeetingTitle && shell.liveMeetingStatus
					? { title: shell.liveMeetingTitle, status: shell.liveMeetingStatus }
					: null,
		})
	}, [
		shell.activeView,
		shell.settingsTab,
		locale,
		shell.activeTitle,
		shell.activeVaultAiThreadTitle,
		shell.liveMeetingTitle,
		shell.liveMeetingStatus,
	])

	const selectNavItem = useCallback(
		(item: { value: AppViewTab; settingsTab?: SettingsTab }) => {
			if (item.settingsTab) {
				commands.setSettingsTab(item.settingsTab)
			} else {
				commands.setView(item.value)
			}
			setDrawerOpen(false)
		},
		[commands],
	)

	const openPersonProfile = useCallback(
		(personId: string) => {
			setFocusPersonId(personId)
			commands.setView('people')
		},
		[commands],
	)

	const openSettingsSection = useCallback(
		(sectionId: string) => {
			const targetTab: SettingsTab =
				sectionId === 'llm' || sectionId === 'translation'
					? 'models'
					: sectionId === 'stt' || sectionId === 'audio-intel' || sectionId === 'live-translate'
						? 'audio'
						: sectionId === 'open-platform' || sectionId === 'plugins'
							? 'integrations'
							: 'general'
			setSettingsSectionId(sectionId)
			setSettingsTab(targetTab)
		},
		[setSettingsTab],
	)

	const handleOpenAudioSettings = useCallback(() => {
		setSettingsTab('audio')
	}, [setSettingsTab])

	const handleOpenSearch = useCallback(() => {
		setSearchOpen(true)
	}, [])

	const handleConsumeReviewFocus = useCallback(() => {
		setReviewFocus(null)
	}, [])

	const handleConsumeFocusPerson = useCallback(() => {
		setFocusPersonId(null)
	}, [])

	const handleConsumeSettingsSection = useCallback(() => {
		setSettingsSectionId(null)
	}, [])

	const handleFilterBySeries = useCallback(
		(seriesId: string) => {
			setMeetingsSeriesId(seriesId)
			commands.setView('meetings')
		},
		[commands],
	)

	const handleThemeChange = useCallback(
		(next: 'light' | 'dark') => {
			setTheme(next)
		},
		[setTheme],
	)

	const renderNavBody = (inDrawer: boolean) => {
		const isCollapsedRail = !inDrawer && collapsed
		const renderItem = (item: {
			key: string
			value: AppViewTab
			settingsTab?: SettingsTab
			label: string
			icon: typeof Library
		}) => {
			const active = item.settingsTab
				? shell.activeView === 'settings' && shell.settingsTab === item.settingsTab
				: item.value === 'meetings'
					? shell.activeView === 'meetings' || shell.activeView === 'review'
					: shell.activeView === item.value
			const badge =
				item.value === 'upcoming' && shell.upcomingCount > 0 ? (
					<Badge tone="info">{shell.upcomingCount}</Badge>
				) : item.value === 'live' && shell.isLive ? (
					<Badge tone="danger" dot>
						{t('录制中', 'Live')}
					</Badge>
				) : item.value === 'actions' && shell.openActionsCount > 0 ? (
					<Badge tone="warning">{shell.openActionsCount}</Badge>
				) : item.value === 'vault-ai' && shell.vaultAiThreadCount > 0 ? (
					<Badge tone="neutral">{shell.vaultAiThreadCount}</Badge>
				) : item.value === 'people' && shell.peopleCount > 0 ? (
					<Badge tone="neutral">{shell.peopleCount}</Badge>
				) : item.value === 'tags' && shell.tagsCount > 0 ? (
					<Badge tone="neutral">{shell.tagsCount}</Badge>
				) : item.value === 'sync' && shell.cloudSyncConnected ? (
					shell.cloudSyncPendingCount > 0 ? (
						<Badge tone="warning">{shell.cloudSyncPendingCount}</Badge>
					) : (
						<Badge tone="success" dot>
							{t('已连接', 'On')}
						</Badge>
					)
				) : undefined
			return (
				<SidebarItem
					key={item.key}
					icon={<item.icon />}
					label={item.label}
					active={active}
					onClick={() => selectNavItem(item)}
					{...(badge ? { badge } : {})}
				/>
			)
		}

		return (
			<>
				<SidebarNav aria-label={t('主导航', 'Primary navigation')}>
					<SidebarSearch
						shortcut="⌘K"
						onClick={() => {
							setDrawerOpen(false)
							setSearchOpen(true)
						}}
					>
						{t('搜索会议…', 'Search meetings…')}
					</SidebarSearch>
					{navPartitions.map((partition) => (
						<Fragment key={partition.key}>
							<SidebarPartition
								className="truncate"
								title={
									partition.key === 'vault'
										? (shell.workspaceRootDir ?? partition.label)
										: partition.label
								}
							>
								{partition.label}
							</SidebarPartition>
							{partition.items.map((item) => renderItem(item))}
						</Fragment>
					))}
				</SidebarNav>

				<SidebarFooter>
					<Separator />
					<SidebarSystemMonitorLeaf collapsed={isCollapsedRail} notify={notify} />
				</SidebarFooter>
			</>
		)
	}

	return (
		<AppLinkNavigationContext.Provider value={commands.navigateToUrl}>
			<LinkProvider render={AppRouterLink}>
				<LiveTranslateAudioDaemonLeaf activeView={shell.activeView} />
				<SidebarProvider collapsed={collapsed} onCollapsedChange={setCollapsed}>
					<AppShell layout="responsive">
						<AppSkipLink href="#main-content">
							{t('跳到主要内容', 'Skip to main content')}
						</AppSkipLink>

						<div className="hidden md:block">
							<Sidebar aria-label={t('导航', 'Navigation')}>
								<SidebarHeader>
									<SidebarBrand
										logo={<RosoMark />}
										name="Rosō"
										version={`v${webPkg.version}`}
										action={
											<SidebarToggle
												expandLabel={t('展开侧栏', 'Expand sidebar')}
												collapseLabel={t('收起侧栏', 'Collapse sidebar')}
											/>
										}
									/>
								</SidebarHeader>
								{renderNavBody(false)}
							</Sidebar>
						</div>

						<SidebarDrawer
							id="roso-mobile-nav"
							open={drawerOpen}
							onOpenChange={setDrawerOpen}
							returnFocusRef={menuButtonRef}
							title={t('Rosō 导航', 'Rosō Navigation')}
							description={t(
								'切换待开日程、实时录制、会议记录、行动待办与系统设置',
								'Switch between Upcoming, Live Session, Meetings, Actions, and Settings',
							)}
						>
							<Sidebar aria-label={t('移动导航', 'Mobile navigation')} resizable={false}>
								<SidebarHeader>
									<SidebarBrand
										logo={<RosoMark />}
										name="Rosō"
										version={`v${webPkg.version}`}
										action={
											<SidebarToggle
												mode="dismiss"
												dismissLabel={t('关闭导航', 'Close navigation')}
												onDismiss={() => setDrawerOpen(false)}
											/>
										}
									/>
								</SidebarHeader>
								{mobile || drawerOpen ? renderNavBody(true) : null}
							</Sidebar>
						</SidebarDrawer>

						<AppMain id="main-content" tabIndex={-1}>
							<AppHeader
								leading={
									mobile ? (
										<AppHeaderMenuButton
											ref={menuButtonRef}
											label={t('打开导航', 'Open navigation')}
											aria-expanded={drawerOpen}
											aria-controls="roso-mobile-nav"
											onClick={() => setDrawerOpen(true)}
										/>
									) : undefined
								}
								breadcrumbs={headerBreadcrumbs}
								breadcrumbsLabel={t('面包屑导航', 'Breadcrumb')}
								actions={
									<>
										{shell.transportMode === 'offline' ? (
											<Badge tone="info" data-testid="standalone-offline-badge">
												{t('离线独立模式', 'Offline Standalone')}
											</Badge>
										) : null}
										<ProjectLinks
											github="nocoo/roso"
											hexly="roso"
											name="Rosō"
											githubLabel={t('GitHub 仓库', 'GitHub repository')}
											hexlyLabel="Rosō on hexly.ai"
											newTabLabel={t('（新标签页打开）', ' (opens in new tab)')}
										/>
										<HeaderAction
											data-testid="cloud-sync-header-action"
											label={
												shell.cloudSyncConnected
													? shell.cloudSyncPhase === 'syncing'
														? t('云端同步中… 点击查看详情', 'Cloud sync running… View details')
														: t(
																`云端同步已连接 (${shell.cloudSyncEmail}) · 点击查看状态`,
																`Cloud sync connected (${shell.cloudSyncEmail}) · View status`,
															)
													: t('云端同步（未登录）· 点击查看', 'Cloud Sync (signed out) · Open')
											}
											onClick={() => {
												commands.setView('sync')
											}}
										>
											{shell.cloudSyncConnected ? (
												shell.cloudSyncPhase === 'syncing' ? (
													<RefreshCw className="animate-spin" />
												) : (
													<Cloud className="text-basalt-success" />
												)
											) : (
												<CloudOff />
											)}
										</HeaderAction>
										<HeaderAction
											data-testid="locale-toggle"
											data-locale={locale}
											label={
												locale === 'zh'
													? 'Switch to English (AI outputs English)'
													: '切换为中文（AI 输出中文）'
											}
											tooltip={
												locale === 'zh'
													? 'Switch to English (AI outputs English)'
													: '切换为中文（AI 输出中文）'
											}
											onClick={toggleLocale}
										>
											<Languages aria-hidden="true" strokeWidth={1.5} />
										</HeaderAction>
										<ThemeToggle
											aria-label={t('切换主题', 'Toggle theme')}
											labels={{
												light: t('切换到浅色主题', 'Switch to light theme'),
												dark: t('切换到深色主题', 'Switch to dark theme'),
												system: t('跟随系统主题', 'Follow system theme'),
											}}
										/>
									</>
								}
							/>

							<div className="flex min-h-0 min-w-0 flex-1 flex-col md:px-basalt-layout-sm md:pb-basalt-layout-sm">
								<ContentIsland className="flex flex-col">
									{shell.activeView === 'upcoming' ? (
										<UpcomingViewConnected
											onOpenPerson={openPersonProfile}
											onOpenSettingsSection={openSettingsSection}
											notify={notify}
										/>
									) : null}

									{shell.activeView === 'meetings' ? (
										<MeetingsViewConnected
											meetingsQuery={meetingsQuery}
											meetingsMatchIds={meetingsMatchIds}
											meetingsSeriesId={meetingsSeriesId}
											onSelectSeries={setMeetingsSeriesId}
											onSearchQueryChange={setMeetingsQuery}
											onOpenSearch={handleOpenSearch}
											onOpenPerson={openPersonProfile}
											notify={notify}
										/>
									) : null}

									{shell.activeView === 'vault-ai' ? (
										<VaultAiViewConnected onSetReviewFocus={setReviewFocus} notify={notify} />
									) : null}

									{shell.activeView === 'actions' ? (
										<ActionsViewConnected onOpenPerson={openPersonProfile} notify={notify} />
									) : null}

									{shell.activeView === 'live' ? (
										<LiveViewConnected
											onOpenPerson={openPersonProfile}
											onOpenAudioSettings={handleOpenAudioSettings}
											notify={notify}
										/>
									) : null}

									{shell.activeView === 'review' ? (
										<ReviewViewConnected
											reviewFocus={reviewFocus}
											onConsumeFocus={handleConsumeReviewFocus}
											onOpenPerson={openPersonProfile}
											notify={notify}
										/>
									) : null}

									{shell.activeView === 'people' ? (
										<PeopleViewConnected
											focusPersonId={focusPersonId}
											onConsumeFocusPerson={handleConsumeFocusPerson}
											notify={notify}
										/>
									) : null}

									{shell.activeView === 'tags' ? (
										<TagsViewConnected onFilterBySeries={handleFilterBySeries} notify={notify} />
									) : null}

									{shell.activeView === 'stats' ? <StatsViewConnected /> : null}

									{shell.activeView === 'sync' ? <CloudSyncViewConnected notify={notify} /> : null}

									{shell.activeView === 'settings' ? (
										<SettingsViewConnected
											resolvedTheme={resolvedTheme}
											onThemeChange={handleThemeChange}
											settingsSectionId={settingsSectionId}
											onConsumeSection={handleConsumeSettingsSection}
											notify={notify}
										/>
									) : null}
								</ContentIsland>
							</div>
						</AppMain>
					</AppShell>

					<CommandPalette open={searchOpen} onOpenChange={setSearchOpen} shouldFilter={false}>
						<CommandInput
							value={searchDraft}
							onValueChange={setSearchDraft}
							placeholder={t(
								'搜索会议标题、摘要、逐字稿或跳转页面…',
								'Search meetings, meta, transcripts, notes, or jump to a view…',
							)}
						/>
						{searchDraft.trim() ? (
							<div className="flex items-center justify-between gap-basalt-space-sm border-b border-basalt-border/70 px-basalt-space-md py-basalt-space-xs">
								<SegmentControl
									aria-label={t('搜索范围', 'Search scope')}
									value={searchScope}
									onValueChange={(v) => setSearchScope(v as SearchScope)}
									options={[
										{ value: 'all', label: t('全部', 'All') },
										{ value: 'meta', label: t('元信息', 'Meta') },
										{ value: 'content', label: t('逐字稿与纪要', 'Content') },
									]}
								/>
								{searching ? <Spinner size="sm" /> : null}
							</div>
						) : null}
						<CommandList label={t('全局搜索', 'Global search')}>
							<CommandEmpty>
								{t('未找到匹配的会议或页面', 'No matching meetings or views')}
							</CommandEmpty>

							{searchDraft.trim() ? (
								<CommandGroup heading={t('快速筛选', 'Quick filter')}>
									<CommandItem
										value={`filter-${searchDraft}`}
										onSelect={() => {
											setMeetingsQuery(searchDraft.trim())
											commands.setView('meetings')
											setSearchOpen(false)
										}}
									>
										<Search className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
										<span>
											{t(
												`在会议记录中筛选「${searchDraft.trim()}」`,
												`Filter meetings by "${searchDraft.trim()}"`,
											)}
										</span>
									</CommandItem>
									<CommandItem
										value={`ask-vault-ai-${searchDraft}`}
										onSelect={() => {
											const q = searchDraft.trim()
											setSearchOpen(false)
											commands.setView('vault-ai')
											void commands
												.sendVaultAiMessage({ threadId: null, question: q })
												.catch((err) => {
													toast.danger(
														err instanceof Error
															? err.message
															: t('知识库 AI 提问失败', 'Vault AI request failed'),
													)
												})
										}}
									>
										<Sparkles className="size-basalt-icon-lg shrink-0 text-basalt-link" />
										<span>
											{t(
												`向知识库 AI 提问「${searchDraft.trim()}」`,
												`Ask Vault AI "${searchDraft.trim()}"`,
											)}
										</span>
									</CommandItem>
								</CommandGroup>
							) : null}

							{paletteHits.length > 0 ? (
								<CommandGroup
									heading={
										searchDraft.trim()
											? t(
													`会议检索 · 命中 ${paletteHits.length} 场`,
													`Meeting Search · ${paletteHits.length} matched`,
												)
											: t('最近会议', 'Recent Meetings')
									}
								>
									{paletteHits.map((hit) => {
										const { meeting } = hit
										const targetView: AppViewTab =
											meeting.status === 'live' || meeting.status === 'paused'
												? 'live'
												: meeting.status === 'pre'
													? 'upcoming'
													: 'review'
										const jumpToTranscript =
											targetView === 'review' &&
											Boolean(hit.matchedTurn) &&
											hit.matchedSources.includes('transcript') &&
											!hit.matchedSources.includes('title')
										return (
											<CommandItem
												key={meeting.id}
												data-testid="global-search-hit"
												value={`meeting-${meeting.id}`}
												className="items-start py-2"
												onSelect={() => {
													const cleanQ = searchDraft.trim()
													setSearchOpen(false)
													if (targetView === 'upcoming') {
														commands.setView('upcoming')
														return
													}
													if (jumpToTranscript && hit.matchedTurn) {
														setReviewFocus({
															meetingId: meeting.id,
															tab: 'transcript',
															query: cleanQ,
															seekSec: Math.floor(hit.matchedTurn.startMs / 1000),
														})
													} else {
														setReviewFocus(null)
													}
													void commands.selectMeeting(meeting.id, targetView)
												}}
											>
												{targetView === 'live' ? (
													<Radio className="mt-0.5 size-basalt-icon-lg shrink-0 text-basalt-danger" />
												) : targetView === 'upcoming' ? (
													<CalendarClock className="mt-0.5 size-basalt-icon-lg shrink-0 text-basalt-link" />
												) : (
													<Clapperboard className="mt-0.5 size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
												)}
												<div className="min-w-0 flex-1 space-y-0.5">
													<div className="flex flex-wrap items-center gap-1.5">
														<span className="truncate font-medium">
															{highlightMatch(meeting.title, searchDraft)}
														</span>
														{hit.matchedSources.slice(0, 3).map((src) => {
															const meta = searchSourceMeta(src, locale, hit.matchedTurn)
															return (
																<Badge key={src} tone={meta.tone} className="shrink-0">
																	{meta.label}
																</Badge>
															)
														})}
													</div>
													{hit.excerpt ? (
														<div className="line-clamp-1 text-basalt-xs text-basalt-muted-foreground">
															{highlightMatch(hit.excerpt, searchDraft)}
														</div>
													) : null}
												</div>
												<CommandItemTrailing className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums">
													{meeting.status === 'live'
														? t('录制中', 'Live')
														: meeting.status === 'paused'
															? t('已暂停', 'Paused')
															: formatDurationClock(meeting.durationSec)}
												</CommandItemTrailing>
											</CommandItem>
										)
									})}
								</CommandGroup>
							) : null}

							<CommandSeparator />

							<CommandGroup heading={t('页面导航', 'Navigation')}>
								{allNavItems
									.filter((item) => {
										const clean = searchDraft.trim().toLowerCase()
										return !clean || item.label.toLowerCase().includes(clean)
									})
									.map((item) => (
										<CommandItem
											key={item.key}
											value={`nav-${item.key}`}
											onSelect={() => {
												selectNavItem(item)
												setSearchOpen(false)
											}}
										>
											<item.icon className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
											<span>{item.label}</span>
										</CommandItem>
									))}
								<CommandItem
									value="action-toggle-locale"
									onSelect={() => {
										toggleLocale()
										setSearchOpen(false)
									}}
								>
									<Languages className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
									<span>
										{locale === 'zh' ? 'Switch UI & AI to English' : '切换界面与 AI 输出为中文'}
									</span>
								</CommandItem>
								<CommandItem
									value="action-toggle-theme"
									onSelect={() => {
										setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')
										setSearchOpen(false)
									}}
								>
									{resolvedTheme === 'dark' ? (
										<Sun className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
									) : (
										<Moon className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
									)}
									<span>
										{resolvedTheme === 'dark'
											? t('切换到浅色主题', 'Switch to light theme')
											: t('切换到深色主题', 'Switch to dark theme')}
									</span>
								</CommandItem>
							</CommandGroup>
						</CommandList>
					</CommandPalette>
				</SidebarProvider>
			</LinkProvider>
		</AppLinkNavigationContext.Provider>
	)
}
