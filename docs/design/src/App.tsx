import {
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
import { Clapperboard, Library, Moon, Radio, Settings2, Sun } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Backdrop } from './Backdrop.tsx'
import { type Meeting, meetings as seedMeetings } from './data.ts'
import { type Toast, Toasts } from './ui.tsx'
import { LiveView } from './views/LiveView.tsx'
import { MeetingsView } from './views/MeetingsView.tsx'
import { ReviewView } from './views/ReviewView.tsx'
import { SettingsView } from './views/SettingsView.tsx'
import { useLive } from './views/useLive.ts'

export type Theme = 'light' | 'dark'
export type View = 'meetings' | 'live' | 'review' | 'settings'

const nav: Array<{ value: View; label: string; icon: typeof Library }> = [
	{ value: 'meetings', label: '会议库', icon: Library },
	{ value: 'live', label: '实时会议', icon: Radio },
	{ value: 'review', label: '会后复盘', icon: Clapperboard },
]

export function App() {
	const [theme, setTheme] = useState<Theme>(() =>
		window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
	)
	const [view, setView] = useState<View>('live')
	const [meetings, setMeetings] = useState<Meeting[]>(seedMeetings)
	const [toasts, setToasts] = useState<Toast[]>([])
	const isLive = meetings.some((meeting) => meeting.status === 'live')
	const session = useLive(isLive)

	useEffect(() => {
		document.documentElement.dataset.theme = theme
		document.documentElement.style.colorScheme = theme
	}, [theme])

	const notify = useCallback((text: string) => {
		const id = Date.now() + Math.random()
		setToasts((list) => [...list, { id, text }])
		window.setTimeout(() => setToasts((list) => list.filter((toast) => toast.id !== id)), 3200)
	}, [])

	const endLive = () => {
		setMeetings((list) =>
			list.map((meeting) =>
				meeting.status === 'live'
					? { ...meeting, status: 'completed', duration: '5 分钟', artifacts: 0 }
					: meeting,
			),
		)
		setView('meetings')
		notify('会议已结束 · 音频已封存，notes.md 已生成')
	}

	const startLive = () => {
		if (!isLive) {
			session.reset()
			setMeetings((list) =>
				list.map((meeting, index) =>
					index === 0 ? { ...meeting, status: 'live', duration: '录制中' } : meeting,
				),
			)
		}
		setView('live')
	}

	return (
		<div className="app">
			<Backdrop theme={theme} />
			<SidebarProvider className="shell" shortcut="b" breakpoint={900}>
				<Sidebar
					aria-label="导航"
					collapsible="icon"
					value={view}
					onValueChange={(value) => value && setView(value as View)}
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
							<SidebarGroupLabel>工作区 · ~/Documents/Roso</SidebarGroupLabel>
							<SidebarGroupContent>
								<SidebarMenu>
									{nav.map((item) => (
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
					</SidebarContent>
					<SidebarFooter className="side-foot">
						<div className="side-status-group">
							<div className="side-status">
								<span className="status-dot ok" />
								<span className="side-status-text">
									<b>Helper 已连接</b>
									<small>双轨 · 127.0.0.1:47085</small>
								</span>
							</div>
							<div className="side-status">
								<span className="status-dot ok" />
								<span className="side-status-text">
									<b>Daemon 运行中</b>
									<small>127.0.0.1:37083</small>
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
									onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
								>
									{theme === 'dark' ? <Sun strokeWidth={1.75} /> : <Moon strokeWidth={1.75} />}
								</SidebarMenuAction>
							</SidebarMenuItem>
						</SidebarMenu>
					</SidebarFooter>
				</Sidebar>
				<SidebarInset className="stage">
					{view === 'meetings' ? (
						<MeetingsView
							meetings={meetings}
							onOpen={setView}
							onStart={startLive}
							notify={notify}
						/>
					) : null}
					{view === 'live' ? (
						<LiveView
							session={session}
							live={isLive}
							onEnd={endLive}
							notify={notify}
							onOpen={setView}
						/>
					) : null}
					{view === 'review' ? <ReviewView notify={notify} /> : null}
					{view === 'settings' ? (
						<SettingsView theme={theme} onTheme={setTheme} notify={notify} />
					) : null}
				</SidebarInset>
			</SidebarProvider>
			<Toasts toasts={toasts} />
		</div>
	)
}
