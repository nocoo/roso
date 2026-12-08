import {
	Button,
	ContentIsland,
	Input,
	LayerCard,
	Sidebar,
	SidebarBrand,
	SidebarHeader,
	SidebarItem,
	SidebarNav,
	SidebarProvider,
	SidebarToggle,
	ThemeProvider,
	ThemeToggle,
	Toaster,
	TooltipProvider,
} from '@nocoo/basalt'
import { AppHeader } from '@nocoo/basalt/components/app-header'
import { AppMain, AppShell, AppSkipLink } from '@nocoo/basalt/components/app-shell'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { useState } from 'react'
import { useMeetingSessionViewModel } from '../viewmodels/useMeetingSessionViewModel.ts'

export function App() {
	const vm = useMeetingSessionViewModel()
	const [draftTitle, setDraftTitle] = useState('')
	const [collapsed, setCollapsed] = useState(false)

	const activeMeeting = vm.state.meetings.find((m) => m.id === vm.state.activeMeetingId) ?? null

	const handleCreate = async (event: React.FormEvent) => {
		event.preventDefault()
		const title = draftTitle.trim() || 'Quick Meeting'
		await vm.createMeeting(title, '技术评审')
		setDraftTitle('')
	}

	return (
		<ThemeProvider>
			<TooltipProvider>
				<Toaster />
				<SidebarProvider collapsed={collapsed} onCollapsedChange={setCollapsed}>
					<AppShell layout="workspace">
						<AppSkipLink href="#roso-main">Skip to content</AppSkipLink>
						<Sidebar>
							<SidebarHeader>
								<SidebarBrand
									logo={<span aria-hidden="true">R</span>}
									name="Rosō"
									action={<SidebarToggle />}
								/>
							</SidebarHeader>
							<SidebarNav aria-label="Meetings">
								{vm.state.meetings.map((meeting) => (
									<SidebarItem
										key={meeting.id}
										active={meeting.id === vm.state.activeMeetingId}
										onClick={() => vm.selectMeeting(meeting.id)}
									>
										{meeting.title}
									</SidebarItem>
								))}
							</SidebarNav>
						</Sidebar>
						<AppMain id="roso-main" tabIndex={-1}>
							<AppHeader title="Meetings" actions={<ThemeToggle aria-label="Toggle theme" />} />
							<ContentIsland>
								<PageHeader
									title={activeMeeting ? activeMeeting.title : 'Rosō Personal Meeting Workspace'}
									description="Local-first real-time transcription, on-demand translation, and AI-structured timeline workspace."
								/>
								<LayerCard>
									<form onSubmit={handleCreate} className="roso-create-row">
										<Input
											aria-label="Meeting title"
											placeholder="New meeting title..."
											value={draftTitle}
											onChange={(e) => setDraftTitle(e.target.value)}
										/>
										<Button type="submit" disabled={vm.creating}>
											{vm.creating ? 'Creating...' : 'Start Meeting'}
										</Button>
										<Button type="button" variant="outline" onClick={vm.toggleTranslation}>
											Translation: {vm.state.activeDetail?.translation.enabled ? 'On' : 'Off'}
										</Button>
									</form>
								</LayerCard>
								{vm.error && <p role="alert">{vm.error}</p>}
								{activeMeeting && (
									<div className="roso-workspace-grid">
										<LayerCard>
											<h2>Live Transcript</h2>
											<p>Waiting for audio stream (`{activeMeeting.dirName}`)</p>
										</LayerCard>
										<LayerCard>
											<h2>Live Timeline Workspace</h2>
											<p>
												AI assistant updates text, lists, diagrams, and wireframes incrementally via
												tool calls.
											</p>
										</LayerCard>
									</div>
								)}
							</ContentIsland>
						</AppMain>
					</AppShell>
				</SidebarProvider>
			</TooltipProvider>
		</ThemeProvider>
	)
}
