import {
	Badge,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandItemMeta,
	CommandItemTrailing,
	CommandList,
	CommandPalette,
	CommandSeparator,
	ContentIsland,
	Separator,
	Sidebar,
	SidebarBrand,
	SidebarDrawer,
	SidebarFooter,
	SidebarHeader,
	SidebarIconItem,
	SidebarItem,
	SidebarNav,
	SidebarPartition,
	SidebarProvider,
	SidebarSearch,
	SidebarToggle,
	Text,
	ThemeToggle,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	toast,
} from '@nocoo/basalt'
import { AppHeader, AppHeaderMenuButton } from '@nocoo/basalt/components/app-header'
import { AppMain, AppShell, AppSkipLink } from '@nocoo/basalt/components/app-shell'
import {
	Clapperboard,
	Library,
	Moon,
	Radio,
	Search,
	Settings2,
	Sun,
	Tags,
} from '@nocoo/basalt/icons'
import { useTheme } from '@nocoo/basalt/providers/theme'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { MeetingSummary } from '../../shared/types.ts'
import {
	type AppViewTab,
	filterMeetingsForView,
	formatDurationClock,
} from '../viewmodels/sessionState.ts'
import { useMeetingSessionViewModel } from '../viewmodels/useMeetingSessionViewModel.ts'
import { LiveView } from './LiveView.tsx'
import { MeetingsView } from './MeetingsView.tsx'
import { ReviewView } from './ReviewView.tsx'
import { SettingsView } from './SettingsView.tsx'
import { TagsView } from './TagsView.tsx'

const PRIMARY_NAV_ITEMS: Array<{ value: AppViewTab; label: string; icon: typeof Library }> = [
	{ value: 'meetings', label: '会议库', icon: Library },
	{ value: 'live', label: '实时会议', icon: Radio },
	{ value: 'review', label: '会后复盘', icon: Clapperboard },
	{ value: 'tags', label: '标签管理', icon: Tags },
]

const VIEW_TITLES: Record<AppViewTab, string> = {
	meetings: '会议库',
	live: '实时会议',
	review: '会后复盘',
	tags: '标签管理',
	settings: '设置',
}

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
		<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
			<rect width="24" height="24" rx="6" className="fill-basalt-primary" />
			<path
				d="M7.5 16.5V7.5h4.2a3.1 3.1 0 0 1 0 6.2H9.6l4.9 2.8"
				strokeWidth="2.1"
				strokeLinecap="round"
				strokeLinejoin="round"
				className="stroke-basalt-primary-foreground"
			/>
		</svg>
	)
}

export function App() {
	const vm = useMeetingSessionViewModel()
	const { theme, setTheme } = useTheme()
	const mobile = useSyncExternalStore(subscribeMobile, isMobileViewport, serverMobileViewport)
	const [collapsed, setCollapsed] = useState(false)
	const [drawerOpen, setDrawerOpen] = useState(false)
	const [searchOpen, setSearchOpen] = useState(false)
	const [searchDraft, setSearchDraft] = useState('')
	const [meetingsQuery, setMeetingsQuery] = useState('')
	const [remoteHits, setRemoteHits] = useState<MeetingSummary[] | null>(null)
	const menuButtonRef = useRef<HTMLButtonElement>(null)
	const hydratedThemeRef = useRef(false)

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
		if (!searchOpen) {
			setSearchDraft('')
			setRemoteHits(null)
			return
		}
		const clean = searchDraft.trim()
		if (!clean) {
			setRemoteHits(null)
			return
		}
		let cancelled = false
		const timer = window.setTimeout(() => {
			void vm.searchMeetings(clean).then(
				(hits) => {
					if (!cancelled) setRemoteHits(hits)
				},
				() => {
					if (!cancelled) setRemoteHits(null)
				},
			)
		}, 160)
		return () => {
			cancelled = true
			window.clearTimeout(timer)
		}
	}, [searchOpen, searchDraft, vm.searchMeetings])

	const paletteMeetings = useMemo(() => {
		const clean = searchDraft.trim()
		if (!clean) return vm.state.meetings.slice(0, 6)
		const local = filterMeetingsForView(vm.state.meetings, { query: clean })
		if (!remoteHits) return local
		const seen = new Set(local.map((m) => m.id))
		return [...local, ...remoteHits.filter((m) => !seen.has(m.id))]
	}, [vm.state.meetings, searchDraft, remoteHits])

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

	const isLive = vm.state.meetings.some((m) => m.status === 'live' || m.status === 'paused')
	const workspaceLabel = vm.state.settings?.workspaceRootDir
		? `工作区 · ${vm.state.settings.workspaceRootDir.split('/').slice(-2).join('/')}`
		: '工作区 · 本地目录'

	const selectNav = (tab: AppViewTab) => {
		vm.setView(tab)
		setDrawerOpen(false)
	}

	const renderNavBody = (inDrawer: boolean) => {
		const isCollapsedRail = !inDrawer && collapsed
		const renderItem = (item: { value: AppViewTab; label: string; icon: typeof Library }) => {
			const active = vm.state.activeView === item.value
			if (isCollapsedRail) {
				return (
					<Tooltip key={item.value} delayDuration={0}>
						<TooltipTrigger asChild>
							<SidebarIconItem
								active={active}
								aria-label={item.label}
								onClick={() => selectNav(item.value)}
							>
								<item.icon />
							</SidebarIconItem>
						</TooltipTrigger>
						<TooltipContent side="right">{item.label}</TooltipContent>
					</Tooltip>
				)
			}
			return (
				<SidebarItem key={item.value} active={active} onClick={() => selectNav(item.value)}>
					<item.icon />
					<span className="flex-1 truncate text-left">{item.label}</span>
					{item.value === 'live' && isLive ? (
						<Badge tone="danger" dot>
							录制中
						</Badge>
					) : null}
					{item.value === 'tags' && vm.state.tags.length > 0 ? (
						<Badge tone="neutral">{vm.state.tags.length}</Badge>
					) : null}
				</SidebarItem>
			)
		}

		const settingsItem = { value: 'settings' as const, label: '设置', icon: Settings2 }

		return (
			<>
				<SidebarNav aria-label="主导航">
					<SidebarSearch
						shortcut="⌘K"
						onClick={() => {
							setDrawerOpen(false)
							setSearchOpen(true)
						}}
					>
						搜索会议…
					</SidebarSearch>
					<SidebarPartition
						className="truncate"
						title={vm.state.settings?.workspaceRootDir ?? workspaceLabel}
					>
						{workspaceLabel}
					</SidebarPartition>
					{PRIMARY_NAV_ITEMS.map((item) => renderItem(item))}

					<SidebarPartition>系统</SidebarPartition>
					{renderItem(settingsItem)}
				</SidebarNav>

				<SidebarFooter>
					<Separator />
					{isCollapsedRail ? (
						<div className="flex flex-col items-center gap-basalt-space-sm pt-basalt-space-sm">
							<Tooltip delayDuration={0}>
								<TooltipTrigger asChild>
									<span>
										<Badge
											tone={vm.state.helperReachable ? 'success' : 'neutral'}
											dot
											aria-label={vm.state.helperReachable ? 'Helper 已连接' : 'Helper 待命'}
										/>
									</span>
								</TooltipTrigger>
								<TooltipContent side="right">
									{vm.state.helperReachable ? 'Helper 已连接 · 47068' : 'Helper 待命 · 47068'}
								</TooltipContent>
							</Tooltip>
							<Tooltip delayDuration={0}>
								<TooltipTrigger asChild>
									<span>
										<Badge
											tone={vm.error ? 'danger' : 'success'}
											dot
											aria-label={vm.error ? 'Daemon 异常' : 'Daemon 运行中'}
										/>
									</span>
								</TooltipTrigger>
								<TooltipContent side="right">
									{vm.error ? 'Daemon 异常' : 'Daemon 运行中 · SQLite'}
								</TooltipContent>
							</Tooltip>
						</div>
					) : (
						<div className="flex flex-col gap-basalt-space-sm pt-basalt-space-sm">
							<div className="flex items-center justify-between gap-basalt-space-sm">
								<Badge tone={vm.state.helperReachable ? 'success' : 'neutral'} dot>
									{vm.state.helperReachable ? 'Helper 已连接' : 'Helper 待命'}
								</Badge>
								<Text variant="mono" size="xs" tone="muted">
									47068
								</Text>
							</div>
							<div className="flex items-center justify-between gap-basalt-space-sm">
								<Badge tone={vm.error ? 'danger' : 'success'} dot>
									{vm.error ? 'Daemon 异常' : 'Daemon 运行中'}
								</Badge>
								<Text size="xs" tone="muted">
									SQLite
								</Text>
							</div>
						</div>
					)}
				</SidebarFooter>
			</>
		)
	}

	return (
		<SidebarProvider collapsed={collapsed} onCollapsedChange={setCollapsed}>
			<AppShell layout="responsive">
				<AppSkipLink href="#main-content">跳到主要内容</AppSkipLink>

				<div className="hidden md:block">
					<Sidebar aria-label="导航">
						<SidebarHeader>
							<SidebarBrand
								logo={<RosoMark />}
								name="Rosō"
								version="v0.1.0"
								action={<SidebarToggle expandLabel="展开侧栏" collapseLabel="收起侧栏" />}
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
					title="Rosō 导航"
					description="切换会议库、实时会议、会后复盘、标签管理与设置"
				>
					<Sidebar aria-label="移动导航" resizable={false}>
						<SidebarHeader>
							<SidebarBrand logo={<RosoMark />} name="Rosō" version="v0.1.0" />
						</SidebarHeader>
						{renderNavBody(true)}
					</Sidebar>
				</SidebarDrawer>

				<AppMain id="main-content" tabIndex={-1}>
					<AppHeader
						leading={
							mobile ? (
								<AppHeaderMenuButton
									ref={menuButtonRef}
									label="打开导航"
									aria-expanded={drawerOpen}
									aria-controls="roso-mobile-nav"
									onClick={() => setDrawerOpen(true)}
								/>
							) : undefined
						}
						title={VIEW_TITLES[vm.state.activeView]}
						actions={
							<ThemeToggle
								aria-label="切换主题"
								labels={{
									light: '切换到浅色主题',
									dark: '切换到深色主题',
									system: '跟随系统主题',
								}}
							/>
						}
					/>

					<div className="flex min-h-0 min-w-0 flex-1 flex-col md:px-basalt-layout-sm md:pb-basalt-layout-sm">
						<ContentIsland className="flex flex-col">
							{vm.state.activeView === 'meetings' ? (
								<MeetingsView
									meetings={vm.state.meetings}
									tags={vm.state.tags}
									series={vm.state.series}
									selectedTagId={vm.state.selectedTagId}
									onSelectTag={vm.setSelectedTagId}
									searchQuery={meetingsQuery}
									onSearchQueryChange={setMeetingsQuery}
									onOpenSearch={() => setSearchOpen(true)}
									activeMeetingId={vm.state.activeMeetingId}
									helperReachable={vm.state.helperReachable}
									sttConfigured={
										!vm.state.settings ||
										vm.state.settings.stt.provider === 'mock' ||
										vm.state.settings.stt.hasApiKey
									}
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
									onReveal={vm.revealArtifact}
									notify={notify}
								/>
							) : null}

							{vm.state.activeView === 'live' ? (
								<LiveView
									meeting={vm.state.activeDetail}
									interimByTrack={vm.state.interimByTrack}
									interimChunksByTrack={vm.state.interimChunksByTrack}
									interimHypothesisChunksByTrack={vm.state.interimHypothesisChunksByTrack}
									recentCommittedTurnIds={vm.state.recentCommittedTurnIds}
									audioLevels={vm.state.audioLevels}
									aiStatus={vm.state.aiStatus}
									glossary={vm.state.glossary}
									busyAction={vm.busyAction}
									onPauseOrResume={vm.pauseOrResumeLive}
									onEnd={vm.endLiveMeeting}
									onDiscard={vm.discardLiveMeeting}
									onUpdateTranslation={vm.updateMeetingTranslation}
									onToggleAction={vm.toggleAction}
									onSubmitAnnotation={vm.submitAnnotation}
									onAskCopilot={vm.askCopilot}
									onOpenView={vm.setView}
									notify={notify}
								/>
							) : null}

							{vm.state.activeView === 'review' ? (
								<ReviewView
									meeting={vm.state.activeDetail}
									meetings={vm.state.meetings}
									tags={vm.state.tags}
									series={vm.state.series}
									liveRuns={vm.state.pluginRuns}
									helperReachable={vm.state.helperReachable}
									sttConfigured={
										!vm.state.settings ||
										vm.state.settings.stt.provider === 'mock' ||
										vm.state.settings.stt.hasApiKey
									}
									busyAction={vm.busyAction}
									onToggleAction={vm.toggleAction}
									onSubmitAnnotation={vm.submitAnnotation}
									onRenameMeeting={vm.renameMeeting}
									onUpdateMeetingMeta={vm.updateMeetingMeta}
									onCreateSeries={vm.createSeries}
									onRunPlugin={vm.runPlugin}
									onReveal={vm.revealArtifact}
									onCreateFollowUp={vm.createAndStartMeeting}
									onResumeMeeting={vm.resumeMeeting}
									onOpenView={vm.setView}
									notify={notify}
								/>
							) : null}

							{vm.state.activeView === 'tags' ? (
								<TagsView
									tags={vm.state.tags}
									meetings={vm.state.meetings}
									onCreateTag={vm.createTag}
									onUpdateTag={vm.updateTag}
									onReorderTags={vm.reorderTags}
									onDeleteTag={vm.deleteTag}
									onFilterByTag={(tagId) => vm.setSelectedTagId(tagId, true)}
									notify={notify}
								/>
							) : null}

							{vm.state.activeView === 'settings' ? (
								<SettingsView
									settings={vm.state.settings}
									glossary={vm.state.glossary}
									plugins={vm.state.plugins}
									theme={resolvedTheme}
									onThemeChange={(next) => setTheme(next)}
									onSaveSettings={vm.saveSettings}
									onTestConnection={vm.testConnection}
									onSaveGlossary={vm.saveGlossary}
									onRebuildIndex={vm.rebuildIndex}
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
					placeholder="搜索会议标题、摘要、逐字稿或跳转页面…"
				/>
				<CommandList label="全局搜索">
					<CommandEmpty>未找到匹配的会议或页面</CommandEmpty>

					{searchDraft.trim() ? (
						<CommandGroup heading="快速筛选">
							<CommandItem
								value={`filter-${searchDraft}`}
								onSelect={() => {
									setMeetingsQuery(searchDraft.trim())
									vm.setView('meetings')
									setSearchOpen(false)
								}}
							>
								<Search className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
								<span>在会议库中筛选「{searchDraft.trim()}」</span>
							</CommandItem>
						</CommandGroup>
					) : null}

					{paletteMeetings.length > 0 ? (
						<CommandGroup heading={searchDraft.trim() ? '会议检索 (FTS5)' : '最近会议'}>
							{paletteMeetings.map((meeting) => {
								const targetView: AppViewTab =
									meeting.status === 'live' || meeting.status === 'paused' ? 'live' : 'review'
								return (
									<CommandItem
										key={meeting.id}
										value={`meeting-${meeting.id}`}
										onSelect={() => {
											setSearchOpen(false)
											void vm.selectMeeting(meeting.id, targetView)
										}}
									>
										{targetView === 'live' ? (
											<Radio className="size-basalt-icon-lg shrink-0 text-basalt-danger" />
										) : (
											<Clapperboard className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
										)}
										<span className="truncate font-medium">{meeting.title}</span>
										{meeting.snippet ? <CommandItemMeta>{meeting.snippet}</CommandItemMeta> : null}
										<CommandItemTrailing>
											{meeting.status === 'live'
												? '录制中'
												: meeting.status === 'paused'
													? '已暂停'
													: formatDurationClock(meeting.durationSec)}
										</CommandItemTrailing>
									</CommandItem>
								)
							})}
						</CommandGroup>
					) : null}

					<CommandSeparator />

					<CommandGroup heading="页面导航">
						{[...PRIMARY_NAV_ITEMS, { value: 'settings' as const, label: '设置', icon: Settings2 }]
							.filter((item) => {
								const clean = searchDraft.trim().toLowerCase()
								return !clean || item.label.toLowerCase().includes(clean)
							})
							.map((item) => (
								<CommandItem
									key={item.value}
									value={`nav-${item.value}`}
									onSelect={() => {
										selectNav(item.value)
										setSearchOpen(false)
									}}
								>
									<item.icon className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
									<span>{item.label}</span>
								</CommandItem>
							))}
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
							<span>切换到{resolvedTheme === 'dark' ? '浅色' : '深色'}主题</span>
						</CommandItem>
					</CommandGroup>
				</CommandList>
			</CommandPalette>
		</SidebarProvider>
	)
}
