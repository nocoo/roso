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
	SearchMatchSource,
	SearchScope,
	UiLocale,
	VaultSearchHit,
} from '../../shared/types.ts'
import { buildFallbackLiveTranslateState } from '../components/LiveInterpretDeck.tsx'
import { AudioCaptureDock, SystemMonitorPanel } from '../components/SystemMonitorPanel.tsx'
import { recordingModeShortLabel } from '../components/ui.tsx'
import { useI18n } from '../i18n.tsx'
import { buildAppBreadcrumbs, parseAppRoute } from '../viewmodels/appRoute.ts'
import {
	type AppViewTab,
	filterMeetingsForView,
	formatDocumentTitle,
	formatDurationClock,
	partitionUpcomingMeetings,
	type SettingsTab,
} from '../viewmodels/sessionState.ts'
import { useLiveTranslateAudio } from '../viewmodels/useLiveTranslateAudio.ts'
import { useMeetingSessionViewModel } from '../viewmodels/useMeetingSessionViewModel.ts'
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

export function App() {
	const vm = useMeetingSessionViewModel()
	const { replaceRoute, searchVault, searchMeetings, saveSettings, setSettingsTab } = vm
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
		const clean = searchDraft.trim()
		if (!clean) {
			return vm.state.meetings.slice(0, 6).map((meeting) => ({
				meeting,
				score: 0,
				matchedSources: [],
				excerpt: meeting.snippet || meeting.overview,
			}))
		}
		if (searchHits !== null) return searchHits
		return filterMeetingsForView(vm.state.meetings, { query: clean }).map((meeting) => ({
			meeting,
			score: 50,
			matchedSources: ['meta'],
			excerpt: meeting.snippet || meeting.overview,
		}))
	}, [vm.state.meetings, searchDraft, searchHits])

	useEffect(() => {
		if (!mobile) setDrawerOpen(false)
	}, [mobile])

	useEffect(() => {
		if (!hydratedThemeRef.current && vm.state.settings?.theme) {
			hydratedThemeRef.current = true
			try {
				if (!window.localStorage.getItem('theme')) {
					setTheme(vm.state.settings.theme)
				}
			} catch {
				setTheme(vm.state.settings.theme)
			}
		}
	}, [vm.state.settings?.theme, setTheme])

	useEffect(() => {
		if (!hydratedLocaleRef.current && vm.state.settings?.locale) {
			hydratedLocaleRef.current = true
			try {
				const stored = window.localStorage.getItem('roso-locale')
				if (stored === 'zh' || stored === 'en') {
					if (stored !== vm.state.settings.locale) {
						void saveSettings({ locale: stored }).catch(() => {})
					}
					return
				}
			} catch {
				// Ignore storage access errors
			}
			setLocale(vm.state.settings.locale)
		}
	}, [vm.state.settings?.locale, saveSettings, setLocale])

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

	const liveMeeting =
		vm.state.activeDetail &&
		(vm.state.activeDetail.status === 'live' || vm.state.activeDetail.status === 'paused')
			? vm.state.activeDetail
			: (vm.state.meetings.find((m) => m.status === 'live' || m.status === 'paused') ?? null)
	const isLive = liveMeeting !== null

	const activeTitle = vm.state.activeDetail?.title
	const liveMeetingTitle = liveMeeting?.title
	const liveMeetingStatus =
		liveMeeting?.status === 'live' || liveMeeting?.status === 'paused' ? liveMeeting.status : null

	const selectedTag = useMemo(
		() =>
			vm.state.selectedTagId
				? (vm.state.tags.find((tag) => tag.id === vm.state.selectedTagId) ?? null)
				: null,
		[vm.state.selectedTagId, vm.state.tags],
	)

	const activeBreadcrumbTitle =
		vm.state.activeView === 'live'
			? liveMeetingTitle
			: (activeTitle ??
				(vm.state.activeMeetingId
					? (vm.state.meetings.find((m) => m.id === vm.state.activeMeetingId)?.title ?? null)
					: null))

	const activeVaultAiThreadTitle =
		vm.state.activeVaultAiThread?.title ??
		(vm.state.activeVaultAiThreadId
			? (vm.state.vaultAiThreads.find((th) => th.id === vm.state.activeVaultAiThreadId)?.title ??
				null)
			: null)

	const headerBreadcrumbs = useMemo(
		() =>
			buildAppBreadcrumbs({
				activeView: vm.state.activeView,
				settingsTab: vm.state.settingsTab,
				locale,
				activeMeetingTitle: activeBreadcrumbTitle,
				activeMeetingIsLive: isLive,
				selectedTag,
				activeVaultAiThreadTitle,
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
			vm.state.activeView,
			vm.state.settingsTab,
			locale,
			activeBreadcrumbTitle,
			isLive,
			selectedTag,
			activeVaultAiThreadTitle,
		],
	)

	useEffect(() => {
		document.title = formatDocumentTitle({
			activeView: vm.state.activeView,
			settingsTab: vm.state.settingsTab,
			locale,
			activeTitle: vm.state.activeView === 'vault-ai' ? activeVaultAiThreadTitle : activeTitle,
			liveMeeting:
				liveMeetingTitle && liveMeetingStatus
					? { title: liveMeetingTitle, status: liveMeetingStatus }
					: null,
		})
	}, [
		vm.state.activeView,
		vm.state.settingsTab,
		locale,
		activeTitle,
		activeVaultAiThreadTitle,
		liveMeetingTitle,
		liveMeetingStatus,
	])
	const activeLiveTranslateState = useMemo(() => {
		if (!liveMeeting) return null
		return (
			vm.state.liveTranslateByMeeting[liveMeeting.id] ??
			buildFallbackLiveTranslateState(
				liveMeeting.id,
				liveMeeting.mode,
				vm.state.settings,
				vm.state.helperPlaybackSupported,
			)
		)
	}, [
		liveMeeting,
		vm.state.liveTranslateByMeeting,
		vm.state.settings,
		vm.state.helperPlaybackSupported,
	])
	const liveTranslateAudio = useLiveTranslateAudio({
		meetingId: liveMeeting?.id ?? null,
		enabled: Boolean(
			liveMeeting && liveMeeting.status === 'live' && activeLiveTranslateState?.enabled,
		),
		activeOutputRoute: activeLiveTranslateState?.activeOutputRoute ?? 'browser',
		volume: activeLiveTranslateState?.volume ?? 1,
		muted: activeLiveTranslateState?.muted ?? false,
		flushSeq: vm.state.liveTranslateFlushSeq,
	})
	const upcomingMeetings = useMemo(
		() => partitionUpcomingMeetings(vm.state.meetings).upcoming,
		[vm.state.meetings],
	)
	const sttConfigured =
		!vm.state.settings ||
		vm.state.settings.stt.provider === 'mock' ||
		(vm.state.settings.stt.provider === 'mai'
			? Boolean(vm.state.settings.stt.maiBaseUrl.trim()) &&
				Boolean(vm.state.settings.stt.hasMaiApiKey)
			: Boolean(vm.state.settings.stt.hasApiKey))

	const selectNavItem = (item: { value: AppViewTab; settingsTab?: SettingsTab }) => {
		if (item.settingsTab) {
			vm.setSettingsTab(item.settingsTab)
		} else {
			vm.setView(item.value)
		}
		setDrawerOpen(false)
	}

	const openPersonProfile = useCallback(
		(personId: string) => {
			setFocusPersonId(personId)
			vm.setView('people')
		},
		[vm],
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

	const liveMeetingId = liveMeeting?.id ?? null
	const { updateMeetingMode } = vm
	const handleChangeCaptureMode = useCallback(
		(nextMode: 'mic' | 'remote' | 'dual') => {
			if (!liveMeetingId) return
			void updateMeetingMode(liveMeetingId, nextMode).then(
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
		[liveMeetingId, updateMeetingMode, notify, t],
	)

	const handleOpenAudioSettings = useCallback(() => {
		setSettingsTab('audio')
	}, [setSettingsTab])

	const activeDetailId = vm.state.activeDetail?.id ?? null
	const activeDetailMode = vm.state.activeDetail?.mode ?? null
	const activeDetailLiveTranslateState = useMemo(() => {
		if (!activeDetailId || !activeDetailMode) return null
		return (
			vm.state.liveTranslateByMeeting[activeDetailId] ??
			buildFallbackLiveTranslateState(
				activeDetailId,
				activeDetailMode,
				vm.state.settings,
				vm.state.helperPlaybackSupported,
			)
		)
	}, [
		activeDetailId,
		activeDetailMode,
		vm.state.liveTranslateByMeeting,
		vm.state.settings,
		vm.state.helperPlaybackSupported,
	])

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
				? vm.state.activeView === 'settings' && vm.state.settingsTab === item.settingsTab
				: item.value === 'meetings'
					? vm.state.activeView === 'meetings' || vm.state.activeView === 'review'
					: vm.state.activeView === item.value
			const badge =
				item.value === 'upcoming' && upcomingMeetings.length > 0 ? (
					<Badge tone="info">{upcomingMeetings.length}</Badge>
				) : item.value === 'live' && isLive ? (
					<Badge tone="danger" dot>
						{t('录制中', 'Live')}
					</Badge>
				) : item.value === 'actions' && vm.state.openActionsCount > 0 ? (
					<Badge tone="warning">{vm.state.openActionsCount}</Badge>
				) : item.value === 'vault-ai' && vm.state.vaultAiThreads.length > 0 ? (
					<Badge tone="neutral">{vm.state.vaultAiThreads.length}</Badge>
				) : item.value === 'people' && vm.state.people.length > 0 ? (
					<Badge tone="neutral">{vm.state.people.length}</Badge>
				) : item.value === 'tags' && vm.state.tags.length > 0 ? (
					<Badge tone="neutral">{vm.state.tags.length}</Badge>
				) : item.value === 'sync' && vm.state.cloudSync?.connected ? (
					vm.state.cloudSync.pendingCount > 0 ? (
						<Badge tone="warning">{vm.state.cloudSync.pendingCount}</Badge>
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
										? (vm.state.settings?.workspaceRootDir ?? partition.label)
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
					{liveMeeting ? (
						<AudioCaptureDock
							collapsed={isCollapsedRail}
							mode={liveMeeting.mode}
							paused={liveMeeting.status === 'paused'}
							audioLevels={vm.state.audioLevels}
							onChangeMode={handleChangeCaptureMode}
						/>
					) : null}
					<SystemMonitorPanel
						collapsed={isCollapsedRail}
						meetings={vm.state.meetings}
						settings={vm.state.settings}
						helperReachable={vm.state.helperReachable}
						audioIntelHealth={vm.state.audioIntelHealth}
						daemonError={vm.error}
						telemetry={vm.state.telemetry}
						aiStatus={vm.state.aiStatus}
					/>
				</SidebarFooter>
			</>
		)
	}

	return (
		<AppLinkNavigationContext.Provider value={vm.navigateToUrl}>
			<LinkProvider render={AppRouterLink}>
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
												vm.state.cloudSync?.connected
													? vm.state.cloudSync.phase === 'syncing'
														? t('云端同步中… 点击查看详情', 'Cloud sync running… View details')
														: t(
																`云端同步已连接 (${vm.state.cloudSync.userEmail}) · 点击查看状态`,
																`Cloud sync connected (${vm.state.cloudSync.userEmail}) · View status`,
															)
													: t('云端同步（未登录）· 点击查看', 'Cloud Sync (signed out) · Open')
											}
											onClick={() => {
												vm.setView('sync')
											}}
										>
											{vm.state.cloudSync?.connected ? (
												vm.state.cloudSync.phase === 'syncing' ? (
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
									{vm.state.activeView === 'upcoming' ? (
										<UpcomingView
											meetings={vm.state.meetings}
											tags={vm.state.tags}
											series={vm.state.series}
											people={vm.state.people}
											initialMeetingId={vm.state.activeMeetingId}
											sttConfigured={sttConfigured}
											busyAction={vm.busyAction}
											onCreateScheduled={vm.createScheduledMeeting}
											onUpdateMeetingDetails={vm.updateMeetingDetails}
											onPutMeetingDoc={vm.putMeetingDocument}
											onFetchContextMarkdown={vm.fetchMeetingContextMarkdown}
											onCreateSeries={vm.createSeries}
											onResumeMeeting={vm.resumeMeeting}
											onOpenMeeting={(meetingId) => void vm.selectMeeting(meetingId)}
											onOpenPerson={openPersonProfile}
											onDeleteMeeting={vm.deleteMeeting}
											onOpenSettingsSection={openSettingsSection}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'meetings' ? (
										<MeetingsView
											meetings={vm.state.meetings}
											tags={vm.state.tags}
											series={vm.state.series}
											people={vm.state.people}
											selectedTagId={vm.state.selectedTagId}
											onSelectTag={vm.setSelectedTagId}
											selectedSeriesId={meetingsSeriesId}
											onSelectSeries={setMeetingsSeriesId}
											searchQuery={meetingsQuery}
											matchedMeetingIds={meetingsMatchIds}
											onSearchQueryChange={setMeetingsQuery}
											onOpenSearch={() => setSearchOpen(true)}
											activeMeetingId={vm.state.activeMeetingId}
											cloudSyncConnected={Boolean(vm.state.cloudSync?.connected)}
											localDeviceName={vm.state.settings?.cloudSync.deviceName ?? ''}
											helperReachable={vm.state.helperReachable}
											sttConfigured={sttConfigured}
											liveRuns={vm.state.pluginRuns}
											busyAction={vm.busyAction}
											onSelectMeeting={vm.selectMeeting}
											onOpenView={vm.setView}
											onCreateAndStart={vm.createAndStartMeeting}
											onResumeMeeting={vm.resumeMeeting}
											onDeleteMeeting={vm.deleteMeeting}
											onRenameMeeting={vm.renameMeeting}
											onUpdateMeetingMeta={vm.updateMeetingMeta}
											onCreateSeries={vm.createSeries}
											onRunPlugin={vm.runPlugin}
											onOpenVaultAi={(meetingIds) => {
												if (meetingIds && meetingIds.length > 0) {
													void vm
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
													vm.setView('vault-ai')
												}
											}}
											onOpenPerson={openPersonProfile}
											onReveal={vm.revealArtifact}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'vault-ai' ? (
										<VaultAiView
											threads={vm.state.vaultAiThreads}
											activeThread={vm.state.activeVaultAiThread}
											meetings={vm.state.meetings}
											tags={vm.state.tags}
											series={vm.state.series}
											cloudSyncConnected={Boolean(vm.state.cloudSync?.connected)}
											onSelectThread={vm.selectVaultAiThread}
											onCreateThread={vm.createVaultAiThread}
											onUpdateThread={vm.updateVaultAiThread}
											onDeleteThread={vm.deleteVaultAiThread}
											onSendMessage={vm.sendVaultAiMessage}
											onRegenerateMessage={vm.regenerateVaultAiMessage}
											onOpenCitation={(citation) => {
												const cited = vm.state.meetings.find((m) => m.id === citation.meetingId)
												if (cited?.status === 'pre') {
													setReviewFocus(null)
													void vm.selectMeeting(citation.meetingId, 'upcoming')
													return
												}
												if (cited?.status === 'live' || cited?.status === 'paused') {
													setReviewFocus(null)
													void vm.selectMeeting(citation.meetingId, 'live')
													return
												}
												if (typeof citation.turnStartSec === 'number') {
													setReviewFocus({
														meetingId: citation.meetingId,
														tab: 'transcript',
														seekSec: citation.turnStartSec,
													})
												} else {
													setReviewFocus(null)
												}
												void vm.selectMeeting(citation.meetingId, 'review')
											}}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'actions' ? (
										<ActionsView
											series={vm.state.series}
											people={vm.state.people}
											onFetchActions={vm.fetchActions}
											onSetActionStatus={vm.setActionStatus}
											onSelectMeeting={vm.selectMeeting}
											onOpenPerson={openPersonProfile}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'live' ? (
										<LiveView
											meeting={vm.state.activeDetail}
											upcomingMeetings={upcomingMeetings}
											people={vm.state.people}
											sttConfigured={sttConfigured}
											interimByTrack={vm.state.interimByTrack}
											recentCommittedTurnIds={vm.state.recentCommittedTurnIds}
											audioLevels={vm.state.audioLevels}
											aiStatus={vm.state.aiStatus}
											idleWarning={vm.state.idleWarning}
											autoEndPrompt={vm.state.autoEndPrompt}
											settings={vm.state.settings}
											audioIntelHealth={vm.state.audioIntelHealth}
											telemetry={vm.state.telemetry}
											glossary={vm.state.glossary}
											busyAction={vm.busyAction}
											onCreateAndStart={vm.createAndStartMeeting}
											onResumeMeeting={vm.resumeMeeting}
											onPauseOrResume={vm.pauseOrResumeLive}
											onEnd={vm.endLiveMeeting}
											onDiscard={vm.discardLiveMeeting}
											onKeepAlive={vm.keepAliveMeeting}
											onOverrideSpeaker={vm.overrideLiveSpeaker}
											onLinkPerson={vm.linkPersonToMeeting}
											onOpenPerson={openPersonProfile}
											onUpdateTranslation={vm.updateMeetingTranslation}
											liveTranslateState={activeDetailLiveTranslateState}
											liveTranslateAudio={liveTranslateAudio}
											helperPlaybackSupported={vm.state.helperPlaybackSupported}
											onUpdateLiveTranslate={vm.updateMeetingLiveTranslate}
											onFlushLiveTranslate={vm.flushMeetingLiveTranslate}
											onToggleAction={vm.toggleAction}
											onSubmitAnnotation={vm.submitAnnotation}
											onAskCopilot={vm.askCopilot}
											onOpenView={vm.setView}
											onOpenAudioSettings={handleOpenAudioSettings}
											onBack={vm.goBack}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'review' ? (
										<ReviewView
											meeting={vm.state.activeDetail}
											meetings={vm.state.meetings}
											tags={vm.state.tags}
											series={vm.state.series}
											people={vm.state.people}
											onOverrideSpeaker={vm.overrideLiveSpeaker}
											onOpenPerson={openPersonProfile}
											plugins={vm.state.plugins}
											liveRuns={vm.state.pluginRuns}
											onStartWhiteboard={vm.startWhiteboardRun}
											onCancelPluginRun={vm.cancelPluginRun}
											helperReachable={vm.state.helperReachable}
											sttConfigured={sttConfigured}
											busyAction={vm.busyAction}
											onToggleAction={vm.toggleAction}
											onSubmitAnnotation={vm.submitAnnotation}
											onRenameMeeting={vm.renameMeeting}
											onUpdateMeetingMeta={vm.updateMeetingMeta}
											onCreateSeries={vm.createSeries}
											onRunPlugin={vm.runPlugin}
											onAskCopilot={vm.askCopilot}
											onRegenerateNotes={vm.regenerateNotes}
											onFetchMeetingUsage={vm.fetchMeetingUsage}
											usageRevision={vm.state.usageRevision}
											lastUsageMeetingId={vm.state.lastUsageMeetingId}
											docsRevision={vm.state.docsRevision}
											onListDocuments={vm.listMeetingDocuments}
											onGetDocument={vm.getMeetingDocument}
											onPutDocument={vm.putMeetingDocument}
											onDeleteDocument={vm.deleteMeetingDocument}
											onInspectAudio={vm.inspectMeetingAudio}
											onComputeTranscribe={vm.computeMeetingTranscribe}
											onComputeFuse={vm.computeFuseTranscript}
											onGetTranscriptRevision={vm.getMeetingTranscriptRevision}
											onPutTranscript={vm.putMeetingTranscript}
											onReveal={vm.revealArtifact}
											initialFocus={reviewFocus}
											onConsumeFocus={() => setReviewFocus(null)}
											onCreateFollowUp={vm.createAndStartMeeting}
											onResumeMeeting={vm.resumeMeeting}
											onOpenView={vm.setView}
											onBack={vm.goBack}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'people' ? (
										<PeopleView
											people={vm.state.people}
											focusPersonId={focusPersonId}
											onConsumeFocusPerson={() => setFocusPersonId(null)}
											onUpsertPerson={vm.upsertPerson}
											onUpdatePerson={vm.updatePerson}
											onDeletePerson={vm.deletePerson}
											onMergePeople={vm.mergePeople}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'tags' ? (
										<TagsView
											tags={vm.state.tags}
											series={vm.state.series}
											meetings={vm.state.meetings}
											cloudSyncConnected={Boolean(vm.state.cloudSync?.connected)}
											onCreateTag={vm.createTag}
											onUpdateTag={vm.updateTag}
											onReorderTags={vm.reorderTags}
											onDeleteTag={vm.deleteTag}
											onCreateSeries={vm.createSeries}
											onUpdateSeries={vm.updateSeries}
											onDeleteSeries={vm.deleteSeries}
											onFilterByTag={(tagId) => vm.setSelectedTagId(tagId, true)}
											onFilterBySeries={(seriesId) => {
												setMeetingsSeriesId(seriesId)
												vm.setView('meetings')
											}}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'stats' ? (
										<StatsView
											usageRevision={vm.state.usageRevision}
											onFetchStats={vm.fetchWorkspaceStats}
											onSelectMeeting={vm.selectMeeting}
										/>
									) : null}

									{vm.state.activeView === 'sync' ? (
										<CloudSyncView
											settings={vm.state.settings}
											cloudSyncStatus={vm.state.cloudSync}
											onFetchOverview={vm.fetchCloudSyncOverview}
											onStartLogin={vm.startCloudSyncLogin}
											onTriggerSyncNow={vm.triggerCloudSyncNow}
											onLogout={vm.logoutCloudSync}
											onRevokeDevice={vm.revokeCloudSyncDevice}
											onSaveSettings={vm.saveSettings}
											onTestConnection={vm.testConnection}
											onSelectMeeting={vm.selectMeeting}
											notify={notify}
										/>
									) : null}

									{vm.state.activeView === 'settings' ? (
										<SettingsView
											activeTab={vm.state.settingsTab}
											settings={vm.state.settings}
											audioIntelHealth={vm.state.audioIntelHealth}
											cloudSyncStatus={vm.state.cloudSync}
											glossary={vm.state.glossary}
											plugins={vm.state.plugins}
											theme={resolvedTheme}
											onThemeChange={(next) => setTheme(next)}
											onSaveSettings={vm.saveSettings}
											onTestConnection={vm.testConnection}
											onSaveGlossary={vm.saveGlossary}
											onRebuildIndex={vm.rebuildIndex}
											onOpenCloudSyncView={() => vm.setView('sync')}
											initialSectionId={settingsSectionId}
											onConsumeSection={() => setSettingsSectionId(null)}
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
											vm.setView('meetings')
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
											vm.setView('vault-ai')
											void vm.sendVaultAiMessage({ threadId: null, question: q }).catch((err) => {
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
														vm.setView('upcoming')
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
													void vm.selectMeeting(meeting.id, targetView)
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
