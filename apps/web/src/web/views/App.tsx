import {
	Button,
	Input,
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarInset,
	SidebarMenu,
	SidebarMenuAction,
	SidebarMenuBadge,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarProvider,
	SidebarTrigger,
} from 'glisse'
import { Clapperboard, Library, Moon, Plus, Radio, Settings2, Sun, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { TAG_COLORS, type TagColor } from '../../shared/types.ts'
import { Backdrop } from '../components/Backdrop.tsx'
import { type Toast, Toasts } from '../components/ui.tsx'
import type { AppViewTab } from '../viewmodels/sessionState.ts'
import { useMeetingSessionViewModel } from '../viewmodels/useMeetingSessionViewModel.ts'
import { LiveView } from './LiveView.tsx'
import { MeetingsView } from './MeetingsView.tsx'
import { ReviewView } from './ReviewView.tsx'
import { SettingsView } from './SettingsView.tsx'

const NAV_ITEMS: Array<{ value: AppViewTab; label: string; icon: typeof Library }> = [
	{ value: 'meetings', label: '会议库', icon: Library },
	{ value: 'live', label: '实时会议', icon: Radio },
	{ value: 'review', label: '会后复盘', icon: Clapperboard },
]

export function App() {
	const vm = useMeetingSessionViewModel()
	const [theme, setTheme] = useState<'light' | 'dark'>(() =>
		typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
			? 'dark'
			: 'light',
	)
	const [toasts, setToasts] = useState<Toast[]>([])
	const [creatingTag, setCreatingTag] = useState(false)
	const [tagNameDraft, setTagNameDraft] = useState('')
	const [tagColorDraft, setTagColorDraft] = useState<TagColor>('rose')

	useEffect(() => {
		if (vm.state.settings?.theme) {
			setTheme(vm.state.settings.theme)
		}
	}, [vm.state.settings?.theme])

	useEffect(() => {
		document.documentElement.dataset.theme = theme
		document.documentElement.style.colorScheme = theme
	}, [theme])

	const notify = useCallback((text: string) => {
		const id = Date.now() + Math.random()
		setToasts((list) => [...list, { id, text }])
		window.setTimeout(() => {
			setToasts((list) => list.filter((toast) => toast.id !== id))
		}, 3400)
	}, [])

	const isLive = vm.state.meetings.some((m) => m.status === 'live' || m.status === 'paused')
	const workspaceLabel = vm.state.settings?.workspaceRootDir
		? `工作区 · ${vm.state.settings.workspaceRootDir.split('/').slice(-2).join('/')}`
		: '工作区 · 本地目录'

	return (
		<div className="app">
			<Backdrop />
			<SidebarProvider className="shell" shortcut="b" breakpoint={900}>
				<Sidebar
					aria-label="导航"
					collapsible="icon"
					value={vm.state.activeView}
					onValueChange={(value) => {
						if (value) vm.setView(value as AppViewTab)
					}}
				>
					<SidebarHeader className="brand">
						<SidebarTrigger />
						<span className="brand-mark" aria-hidden="true">
							R
						</span>
						<span className="brand-name">Rosō</span>
					</SidebarHeader>

					<SidebarContent>
						<SidebarGroup>
							<SidebarGroupLabel>{workspaceLabel}</SidebarGroupLabel>
							<SidebarGroupContent>
								<SidebarMenu>
									{NAV_ITEMS.map((item) => (
										<SidebarMenuItem key={item.value}>
											<SidebarMenuButton value={item.value} tooltip={item.label}>
												<item.icon strokeWidth={1.75} />
												<span>{item.label}</span>
											</SidebarMenuButton>
											{item.value === 'live' && isLive ? (
												<SidebarMenuBadge>
													<span className="rec-dot" role="img" aria-label="录制中" />
												</SidebarMenuBadge>
											) : null}
										</SidebarMenuItem>
									))}
								</SidebarMenu>
							</SidebarGroupContent>
						</SidebarGroup>

						<SidebarGroup className="side-tags-group">
							<div className="side-tags-head">
								<SidebarGroupLabel>标签</SidebarGroupLabel>
								<button
									type="button"
									className="side-tag-add-btn"
									aria-label="新建标签"
									title="新建标签"
									onClick={() => {
										setTagColorDraft(TAG_COLORS[vm.state.tags.length % TAG_COLORS.length] ?? 'rose')
										setCreatingTag((open) => !open)
									}}
								>
									{creatingTag ? <X strokeWidth={2} /> : <Plus strokeWidth={2} />}
								</button>
							</div>
							<SidebarGroupContent>
								{creatingTag ? (
									<form
										className="side-tag-creator"
										onSubmit={(event) => {
											event.preventDefault()
											const clean = tagNameDraft.trim()
											if (!clean) return
											void vm.createTag({ name: clean, color: tagColorDraft }).then((created) => {
												setTagNameDraft('')
												setCreatingTag(false)
												notify(`已创建标签「${created.name}」`)
											})
										}}
									>
										<Input
											size="sm"
											aria-label="新标签名称"
											placeholder="输入标签名…"
											value={tagNameDraft}
											onValueChange={setTagNameDraft}
											onKeyDown={(event) => {
												if (event.key === 'Escape') {
													setCreatingTag(false)
													setTagNameDraft('')
												}
											}}
										/>
										<fieldset className="candy-swatches" aria-label="选择标签颜色">
											{TAG_COLORS.map((color) => (
												<button
													key={color}
													type="button"
													aria-pressed={tagColorDraft === color}
													aria-label={`糖果色 ${color}`}
													className={`candy-swatch ${tagColorDraft === color ? 'active' : ''}`}
													data-color={color}
													onClick={() => setTagColorDraft(color)}
												/>
											))}
										</fieldset>
										<div className="side-tag-creator-actions">
											<Button size="sm" onClick={() => setCreatingTag(false)}>
												取消
											</Button>
											<Button
												size="sm"
												variant="filled"
												type="submit"
												disabled={!tagNameDraft.trim()}
											>
												添加
											</Button>
										</div>
									</form>
								) : null}

								{vm.state.tags.length === 0 && !creatingTag ? (
									<p className="side-tags-empty">暂无标签 · 点右上角「+」新建</p>
								) : (
									<ul className="side-tags-list">
										{vm.state.tags.map((tag) => {
											const count = vm.state.meetings.filter((m) =>
												m.tagIds.includes(tag.id),
											).length
											const active =
												vm.state.activeView === 'meetings' && vm.state.selectedTagId === tag.id
											return (
												<li key={tag.id} className={`side-tag-item ${active ? 'active' : ''}`}>
													<button
														type="button"
														className="side-tag-btn"
														data-color={tag.color}
														onClick={() => vm.setSelectedTagId(active ? null : tag.id, true)}
													>
														<span className="tag-dot" aria-hidden="true" />
														<span className="side-tag-name">{tag.name}</span>
														<span className="side-tag-count mono">{count}</span>
													</button>
													<button
														type="button"
														className="side-tag-del"
														aria-label={`删除标签 ${tag.name}`}
														title="删除标签"
														onClick={() =>
															void vm
																.deleteTag(tag.id)
																.then(() => notify(`已删除标签「${tag.name}」`))
														}
													>
														<X strokeWidth={2} />
													</button>
												</li>
											)
										})}
									</ul>
								)}
							</SidebarGroupContent>
						</SidebarGroup>
					</SidebarContent>

					<SidebarFooter className="side-foot">
						<div className="side-status-group">
							<div className="side-status">
								<span className={`status-dot ${vm.state.helperReachable ? 'ok' : ''}`} />
								<span className="side-status-text">
									<b>{vm.state.helperReachable ? 'Helper 已连接' : 'Helper 待命'}</b>
									<small>双轨 · 127.0.0.1:47068</small>
								</span>
							</div>
							<div className="side-status">
								<span className={`status-dot ${vm.error ? '' : 'ok'}`} />
								<span className="side-status-text">
									<b>{vm.error ? 'Daemon 异常' : 'Daemon 运行中'}</b>
									<small>SQLite · 本地托管</small>
								</span>
							</div>
						</div>
						<SidebarMenu>
							<SidebarMenuItem>
								<SidebarMenuButton value="settings" tooltip="设置">
									<Settings2 strokeWidth={1.75} />
									<span>设置</span>
								</SidebarMenuButton>
								<SidebarMenuAction
									aria-label={theme === 'dark' ? '切换到浅色' : '切换到深色'}
									title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
									onClick={() => {
										const next = theme === 'dark' ? 'light' : 'dark'
										setTheme(next)
										void vm.saveSettings({ theme: next })
									}}
								>
									{theme === 'dark' ? <Sun strokeWidth={1.75} /> : <Moon strokeWidth={1.75} />}
								</SidebarMenuAction>
							</SidebarMenuItem>
						</SidebarMenu>
					</SidebarFooter>
				</Sidebar>

				<SidebarInset className="stage">
					{vm.state.activeView === 'meetings' ? (
						<MeetingsView
							meetings={vm.state.meetings}
							tags={vm.state.tags}
							series={vm.state.series}
							selectedTagId={vm.state.selectedTagId}
							onSelectTag={vm.setSelectedTagId}
							activeMeetingId={vm.state.activeMeetingId}
							helperReachable={vm.state.helperReachable}
							liveRuns={vm.state.pluginRuns}
							busyAction={vm.busyAction}
							onSelectMeeting={vm.selectMeeting}
							onOpenView={vm.setView}
							onCreateAndStart={vm.createAndStartMeeting}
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
							busyAction={vm.busyAction}
							onToggleAction={vm.toggleAction}
							onSubmitAnnotation={vm.submitAnnotation}
							onRenameMeeting={vm.renameMeeting}
							onUpdateMeetingMeta={vm.updateMeetingMeta}
							onCreateSeries={vm.createSeries}
							onRunPlugin={vm.runPlugin}
							onReveal={vm.revealArtifact}
							onCreateFollowUp={vm.createAndStartMeeting}
							onOpenView={vm.setView}
							notify={notify}
						/>
					) : null}

					{vm.state.activeView === 'settings' ? (
						<SettingsView
							settings={vm.state.settings}
							glossary={vm.state.glossary}
							plugins={vm.state.plugins}
							theme={theme}
							onThemeChange={setTheme}
							onSaveSettings={vm.saveSettings}
							onTestConnection={vm.testConnection}
							onSaveGlossary={vm.saveGlossary}
							onRebuildIndex={vm.rebuildIndex}
							notify={notify}
						/>
					) : null}
				</SidebarInset>
			</SidebarProvider>
			<Toasts toasts={toasts} />
		</div>
	)
}
