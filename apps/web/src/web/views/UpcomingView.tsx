import {
	Badge,
	Button,
	DescriptionList,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Field,
	Input,
	LayerCard,
	SegmentControl,
	Separator,
	Spinner,
	Switch,
	Text,
	Textarea,
	toast,
} from '@nocoo/basalt'
import { ConfirmDialog } from '@nocoo/basalt/components/confirm-dialog'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import {
	BookOpen,
	CalendarClock,
	CalendarPlus,
	Check,
	Clock,
	FileText,
	Pencil,
	Plug,
	Plus,
	Radio,
	Trash2,
	Users,
} from '@nocoo/basalt/icons'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import {
	MEETING_SCENES,
	type MeetingAttendee,
	type MeetingDetail,
	type MeetingScene,
	type MeetingSeries,
	type MeetingSummary,
	type RecordingMode,
	type UiLocale,
	type WorkspaceTag,
} from '../../shared/types.ts'
import { MarkdownContent } from '../components/MarkdownContent.tsx'
import { recordingModeShortLabel, SeriesPicker, TagPicker } from '../components/ui.tsx'
import { useI18n } from '../i18n.tsx'
import {
	formatScheduledWindow,
	groupUpcomingMeetings,
	partitionUpcomingMeetings,
	sceneAccentColor,
} from '../viewmodels/sessionState.ts'
import type {
	CreateScheduledMeetingInput,
	UpdateMeetingDetailsPatch,
} from '../viewmodels/useMeetingSessionViewModel.ts'

function formatScheduleDate(iso: string | undefined, locale: UiLocale): string {
	if (!iso) return ''
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	if (locale === 'en') {
		return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', weekday: 'short' })
	}
	const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
	return `${d.getMonth() + 1}月${d.getDate()}日 ${weekdays[d.getDay()] ?? ''}`
}

function formatDateTimeLocalDefault(offsetHours: number): string {
	const d = new Date(Date.now() + offsetHours * 3600 * 1000)
	d.setMinutes(0, 0, 0)
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function parseAttendeesInput(raw: string): MeetingAttendee[] {
	return raw
		.split(/[,，\n]/)
		.map((part) => part.trim())
		.filter(Boolean)
		.map((entry) => {
			const match = entry.match(/^(.+?)\s*[（(](.+?)[）)]$/)
			if (match?.[1] && match[2]) {
				return { name: match[1].trim(), role: match[2].trim() }
			}
			return { name: entry }
		})
}

function formatAttendeesInput(attendees?: readonly MeetingAttendee[]): string {
	if (!attendees || attendees.length === 0) return ''
	return attendees.map((a) => (a.role ? `${a.name} (${a.role})` : a.name)).join(', ')
}

function stripHtmlComments(markdown: string): string {
	return markdown.replace(/<!--[\s\S]*?-->/g, '').trim()
}

export function UpcomingView({
	meetings,
	tags,
	series,
	sttConfigured = true,
	busyAction,
	onCreateScheduled,
	onUpdateMeetingDetails,
	onFetchContextMarkdown,
	onCreateSeries,
	onResumeMeeting,
	onDeleteMeeting,
	onOpenSettingsSection,
	notify,
}: {
	meetings: readonly MeetingSummary[]
	tags: readonly WorkspaceTag[]
	series: readonly MeetingSeries[]
	sttConfigured?: boolean
	busyAction: boolean
	onCreateScheduled: (input: CreateScheduledMeetingInput) => Promise<MeetingDetail>
	onUpdateMeetingDetails: (
		meetingId: string,
		patch: UpdateMeetingDetailsPatch,
	) => Promise<MeetingDetail>
	onFetchContextMarkdown: (meetingId: string) => Promise<string>
	onCreateSeries: (name: string) => Promise<MeetingSeries>
	onResumeMeeting: (meetingId: string) => Promise<MeetingDetail>
	onDeleteMeeting: (meetingId: string) => Promise<void>
	onOpenSettingsSection: (sectionId: string) => void
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const { upcoming } = useMemo(() => partitionUpcomingMeetings(meetings), [meetings])
	const grouped = useMemo(() => groupUpcomingMeetings(upcoming), [upcoming])
	const tagById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags])

	const [selectedId, setSelectedId] = useState<string | null>(() => upcoming[0]?.id ?? null)
	const [scheduleOpen, setScheduleOpen] = useState(false)
	const [deleteTarget, setDeleteTarget] = useState<MeetingSummary | null>(null)
	const [deleting, setDeleting] = useState(false)

	const active = useMemo(
		() => upcoming.find((m) => m.id === selectedId) ?? upcoming[0] ?? null,
		[upcoming, selectedId],
	)

	const [agendaDraft, setAgendaDraft] = useState('')
	const [savingAgenda, setSavingAgenda] = useState(false)
	const [editingAttendees, setEditingAttendees] = useState(false)
	const [attendeesDraft, setAttendeesDraft] = useState('')
	const [savingAttendees, setSavingAttendees] = useState(false)

	const [contextMd, setContextMd] = useState('')
	const [loadingContext, setLoadingContext] = useState(false)
	const [contextFormOpen, setContextFormOpen] = useState(false)
	const [contextTitle, setContextTitle] = useState('')
	const [contextBody, setContextBody] = useState('')
	const [savingContext, setSavingContext] = useState(false)

	useEffect(() => {
		if (!active) {
			setAgendaDraft('')
			setAttendeesDraft('')
			setContextMd('')
			setEditingAttendees(false)
			setContextFormOpen(false)
			return
		}
		setSelectedId(active.id)
		setAgendaDraft(active.agenda || '')
		setAttendeesDraft(formatAttendeesInput(active.attendees))
		setEditingAttendees(false)
		setContextFormOpen(false)
	}, [active?.id, active?.agenda, active?.attendees])

	const loadContext = useCallback(
		async (meetingId: string) => {
			setLoadingContext(true)
			try {
				const raw = await onFetchContextMarkdown(meetingId)
				setContextMd(stripHtmlComments(raw))
			} catch {
				setContextMd('')
			} finally {
				setLoadingContext(false)
			}
		},
		[onFetchContextMarkdown],
	)

	useEffect(() => {
		if (!active?.id) return
		void loadContext(active.id)
	}, [active?.id, active?.updatedAt, loadContext])

	const handleSaveAgenda = async () => {
		if (!active || savingAgenda) return
		setSavingAgenda(true)
		try {
			await onUpdateMeetingDetails(active.id, { agenda: agendaDraft })
			notify(t('议程已保存', 'Agenda saved'))
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('保存议程失败', 'Failed to save agenda'))
		} finally {
			setSavingAgenda(false)
		}
	}

	const handleSaveAttendees = async () => {
		if (!active || savingAttendees) return
		setSavingAttendees(true)
		try {
			await onUpdateMeetingDetails(active.id, {
				attendees: parseAttendeesInput(attendeesDraft),
			})
			setEditingAttendees(false)
			notify(t('参会人已更新', 'Attendees updated'))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('更新参会人失败', 'Failed to update attendees'),
			)
		} finally {
			setSavingAttendees(false)
		}
	}

	const handleAppendContext = async (event: React.FormEvent) => {
		event.preventDefault()
		if (!active || !contextBody.trim() || savingContext) return
		setSavingContext(true)
		try {
			await onUpdateMeetingDetails(active.id, {
				context: {
					mode: 'append',
					title: contextTitle.trim() || undefined,
					content: contextBody.trim(),
				},
			})
			setContextTitle('')
			setContextBody('')
			setContextFormOpen(false)
			await loadContext(active.id)
			notify(t('背景资料已写入 context.md', 'Prep material added to context.md'))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('添加背景资料失败', 'Failed to add prep context'),
			)
		} finally {
			setSavingContext(false)
		}
	}

	const handleStartRecording = (meeting: MeetingSummary) => {
		void onResumeMeeting(meeting.id).catch((err) =>
			toast.danger(
				err instanceof Error ? err.message : t('开始录制失败', 'Failed to start recording'),
			),
		)
	}

	const renderBucket = (title: string, items: MeetingSummary[], showDate = false) => {
		if (items.length === 0) return null
		return (
			<SectionRule title={title}>
				<div className="flex flex-col gap-0.5">
					{items.map((meeting) => {
						const isCurrent = meeting.id === active?.id
						const firstTagColor = meeting.tagIds.map((tid) => tagById.get(tid)?.color).find(Boolean)
						const rowAccent = firstTagColor ?? sceneAccentColor(meeting.scene)
						const windowLabel = formatScheduledWindow(
							meeting.scheduledStartAt,
							meeting.scheduledEndAt,
						)
						const dateLabel = showDate ? formatScheduleDate(meeting.scheduledStartAt, locale) : ''
						const timeText = windowLabel || t('待排期', 'TBD')
						const attendeeCount = meeting.attendees?.length ?? 0

						return (
							<div
								key={meeting.id}
								data-accent={rowAccent}
								data-testid="upcoming-meeting-row"
								className={`roso-meeting-row ${isCurrent ? 'active' : ''}`}
							>
								<button
									type="button"
									className="roso-meeting-trigger basalt-focus"
									aria-current={isCurrent ? 'true' : undefined}
									onClick={() => setSelectedId(meeting.id)}
								>
									<span className="roso-meeting-time shrink-0 whitespace-nowrap font-basalt-mono tabular-nums">
										{timeText}
									</span>
									<span className="roso-meeting-body">
										<span className="roso-meeting-top">
											<span className="roso-meeting-title" title={meeting.title}>
												{meeting.title}
											</span>
											<span className="roso-meeting-aside">
												{dateLabel ? (
													<Badge tone="neutral" className="shrink-0 whitespace-nowrap">
														{dateLabel}
													</Badge>
												) : null}
												{attendeeCount > 0 ? (
													<Badge tone="info" className="shrink-0 whitespace-nowrap">
														{t(`${attendeeCount} 人`, `${attendeeCount}`)}
													</Badge>
												) : null}
											</span>
										</span>
										{meeting.seriesName || meeting.agenda ? (
											<span className="roso-meeting-subrow">
												{meeting.seriesName ? (
													<Badge tone="neutral">{meeting.seriesName}</Badge>
												) : null}
												{meeting.agenda ? (
													<span className="roso-meeting-snippet">{meeting.agenda}</span>
												) : null}
											</span>
										) : null}
									</span>
								</button>
								<div className="flex shrink-0 items-center pl-basalt-space-sm">
									<Button
										size="sm"
										variant="outline"
										icon={<Radio />}
										className="shrink-0 whitespace-nowrap"
										disabled={busyAction || !sttConfigured}
										onClick={() => handleStartRecording(meeting)}
									>
										{t('开始录制', 'Start')}
									</Button>
								</div>
							</div>
						)
					})}
				</div>
			</SectionRule>
		)
	}

	return (
		<div className="roso-view-split" data-testid="upcoming-view">
			<PageHeader
				title={t('待开日程', 'Upcoming')}
				description={t(
					`${upcoming.length} 场待开会议 · 议程、参会人与背景资料筹备`,
					`${upcoming.length} scheduled meetings · Prepare agendas, attendees & context`,
				)}
				actions={
					<>
						<Button
							variant="outline"
							icon={<BookOpen />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => onOpenSettingsSection('glossary')}
						>
							{t('热词表', 'Glossary')}
						</Button>
						<Button
							icon={<CalendarPlus />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => setScheduleOpen(true)}
						>
							{t('预约会议', 'Schedule Meeting')}
						</Button>
					</>
				}
			/>

			{upcoming.length === 0 ? (
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={<CalendarClock />}
						title={t('暂无待开日程', 'No upcoming meetings')}
						description={t(
							'提前登记议程、参会人与参考资料，或通过开放平台 MCP 同步外部日历，到点即可一键开录。',
							'Schedule agendas and prep material ahead of time, or sync calendars via MCP to start recording in one click.',
						)}
						action={
							<>
								<Button
									icon={<CalendarPlus />}
									className="shrink-0 whitespace-nowrap"
									onClick={() => setScheduleOpen(true)}
								>
									{t('预约会议', 'Schedule Meeting')}
								</Button>
								<Button
									variant="outline"
									icon={<Plug />}
									className="shrink-0 whitespace-nowrap"
									onClick={() => onOpenSettingsSection('open-platform')}
								>
									{t('配置 MCP 同步', 'Configure MCP Sync')}
								</Button>
							</>
						}
					/>
				</LayerCard>
			) : (
				<div className="roso-split-grid" data-split="meetings">
					<LayerCard className="roso-split-pane roso-split-pane-list">
						<LayerCard.Body className="roso-split-scroll space-y-basalt-layout">
							{renderBucket(t('今日待开', 'Today & Due'), grouped.today, false)}
							{renderBucket(t('后续日程', 'Later'), grouped.later, true)}
							{renderBucket(t('待排期', 'Unscheduled'), grouped.unscheduled, false)}
						</LayerCard.Body>
					</LayerCard>

					{active ? (
						<LayerCard className="roso-split-pane">
							<LayerCard.Header divided>
								<div className="min-w-0 flex-1 space-y-basalt-space-xs">
									<div className="flex flex-wrap items-center gap-basalt-space-sm">
										<LayerCard.Title className="truncate">{active.title}</LayerCard.Title>
										<Badge tone="info" dot>
											{t('待开', 'Scheduled')}
										</Badge>
										<Badge tone="neutral">{getSceneLabel(active.scene, locale)}</Badge>
									</div>
									<LayerCard.Description className="flex flex-wrap items-center gap-basalt-space-md font-basalt-mono">
										{active.scheduledStartAt ? (
											<span className="inline-flex items-center gap-1">
												<Clock className="size-basalt-icon-sm shrink-0" />
												{formatScheduleDate(active.scheduledStartAt, locale)}{' '}
												{formatScheduledWindow(active.scheduledStartAt, active.scheduledEndAt)}
											</span>
										) : (
											<span>{t('未指定时间', 'Unscheduled')}</span>
										)}
										<span>· {recordingModeShortLabel(active.mode)}</span>
										{active.externalKey ? (
											<Badge tone="neutral">{t('外部同步', 'Synced')}</Badge>
										) : null}
									</LayerCard.Description>
								</div>
								<div className="flex shrink-0 items-center gap-basalt-space-sm">
									<Button
										icon={<Radio />}
										className="shrink-0 whitespace-nowrap"
										disabled={busyAction || !sttConfigured}
										onClick={() => handleStartRecording(active)}
									>
										{t('开始录制', 'Start Recording')}
									</Button>
								</div>
							</LayerCard.Header>

							<LayerCard.Body className="roso-split-scroll space-y-basalt-layout">
								<DescriptionList columns={2}>
									<DescriptionList.Item term={t('会议系列', 'Series')}>
										<SeriesPicker
											series={series}
											value={active.seriesId ?? undefined}
											onChange={(seriesId) =>
												void onUpdateMeetingDetails(active.id, { seriesId }).then(() =>
													notify(t('已更新会议系列', 'Updated series')),
												)
											}
											onCreateSeries={onCreateSeries}
										/>
									</DescriptionList.Item>
									<DescriptionList.Item term={t('标签', 'Tags')}>
										<TagPicker
											tags={tags}
											selectedIds={active.tagIds}
											onChange={(tagIds) =>
												void onUpdateMeetingDetails(active.id, { tagIds }).then(() =>
													notify(t('已更新标签', 'Updated tags')),
												)
											}
										/>
									</DescriptionList.Item>
								</DescriptionList>

								<Separator />

								<div className="space-y-basalt-space-sm">
									<div className="flex items-center justify-between gap-basalt-space-sm">
										<div className="flex items-center gap-basalt-space-sm">
											<Users className="size-basalt-icon shrink-0 text-basalt-muted-foreground" />
											<Text size="sm" bold>
												{t('参会人', 'Attendees')}
											</Text>
											{(active.attendees?.length ?? 0) > 0 ? (
												<Badge tone="neutral">{active.attendees?.length}</Badge>
											) : null}
										</div>
										{!editingAttendees ? (
											<Button
												size="sm"
												variant="ghost"
												icon={<Pencil />}
												className="shrink-0 whitespace-nowrap"
												onClick={() => setEditingAttendees(true)}
											>
												{t('编辑', 'Edit')}
											</Button>
										) : null}
									</div>

									{editingAttendees ? (
										<div className="space-y-basalt-space-sm">
											<Input
												aria-label={t('参会人列表', 'Attendees list')}
												placeholder={t(
													'逗号分隔，支持角色括号，如：Alice (PM), Bob (Eng)',
													'Comma-separated, optional roles: Alice (PM), Bob (Eng)',
												)}
												value={attendeesDraft}
												onChange={(e) => setAttendeesDraft(e.target.value)}
											/>
											<div className="flex items-center justify-end gap-basalt-space-sm">
												<Button
													size="sm"
													variant="outline"
													onClick={() => {
														setAttendeesDraft(formatAttendeesInput(active.attendees))
														setEditingAttendees(false)
													}}
												>
													{t('取消', 'Cancel')}
												</Button>
												<Button
													size="sm"
													icon={<Check />}
													loading={savingAttendees}
													onClick={() => void handleSaveAttendees()}
												>
													{t('保存参会人', 'Save Attendees')}
												</Button>
											</div>
										</div>
									) : (active.attendees?.length ?? 0) > 0 ? (
										<div className="flex flex-wrap gap-basalt-space-sm">
											{active.attendees?.map((person) => (
												<Badge key={`${person.name}-${person.email ?? ''}`} tone="neutral">
													{person.role ? `${person.name} · ${person.role}` : person.name}
												</Badge>
											))}
										</div>
									) : (
										<Text size="sm" tone="muted">
											{t(
												'暂未填写参会人 · 登记后开录时可辅助 AI 更快识别发言角色',
												'No attendees listed · Helps AI identify speakers faster once recording begins',
											)}
										</Text>
									)}
								</div>

								<Separator />

								<div className="space-y-basalt-space-sm">
									<div className="flex items-center justify-between gap-basalt-space-sm">
										<Text size="sm" bold>
											{t('会议议程', 'Agenda')}
										</Text>
										<Button
											size="sm"
											variant="outline"
											icon={<Check />}
											loading={savingAgenda}
											disabled={agendaDraft === (active.agenda || '')}
											className="shrink-0 whitespace-nowrap"
											onClick={() => void handleSaveAgenda()}
										>
											{t('保存议程', 'Save Agenda')}
										</Button>
									</div>
									<Textarea
										aria-label={t('会议议程', 'Meeting agenda')}
										rows={4}
										placeholder={t(
											'记录本次讨论目标、待决策问题或议题清单，开录时会自动注入 AI 上下文…',
											'List topics, goals, or decisions needed; automatically loaded into AI context when recording starts…',
										)}
										value={agendaDraft}
										onChange={(e) => setAgendaDraft(e.target.value)}
									/>
								</div>

								<Separator />

								<div className="space-y-basalt-space-sm">
									<div className="flex items-center justify-between gap-basalt-space-sm">
										<div className="flex items-center gap-basalt-space-sm">
											<FileText className="size-basalt-icon shrink-0 text-basalt-muted-foreground" />
											<Text size="sm" bold>
												{t('背景资料 (context.md)', 'Prep Context (context.md)')}
											</Text>
										</div>
										<Button
											size="sm"
											variant="outline"
											icon={<Plus />}
											className="shrink-0 whitespace-nowrap"
											onClick={() => setContextFormOpen((v) => !v)}
										>
											{t('补充资料', 'Add Context')}
										</Button>
									</div>

									{contextFormOpen ? (
										<form
											className="space-y-basalt-space-sm rounded-basalt-md border border-basalt-border bg-basalt-muted/35 p-basalt-space-md"
											onSubmit={(e) => void handleAppendContext(e)}
										>
											<Field label={t('小节标题（可选）', 'Section Title (optional)')}>
												<Input
													placeholder={t(
														'例如：上次会议遗留项 / PR 链接 / 客户背景',
														'e.g. Carry-over items / Spec summary / Background',
													)}
													value={contextTitle}
													onChange={(e) => setContextTitle(e.target.value)}
												/>
											</Field>
											<Field label={t('资料内容（支持 Markdown）', 'Material (Markdown)')}>
												<Textarea
													rows={4}
													placeholder={t(
														'粘贴参考文档要点、链接或背景同步摘要…',
														'Paste reference notes, links, or pre-read highlights…',
													)}
													value={contextBody}
													onChange={(e) => setContextBody(e.target.value)}
												/>
											</Field>
											<div className="flex items-center justify-end gap-basalt-space-sm">
												<Button
													type="button"
													size="sm"
													variant="outline"
													onClick={() => setContextFormOpen(false)}
												>
													{t('取消', 'Cancel')}
												</Button>
												<Button
													type="submit"
													size="sm"
													loading={savingContext}
													disabled={!contextBody.trim()}
												>
													{t('写入背景资料', 'Append Context')}
												</Button>
											</div>
										</form>
									) : null}

									{loadingContext ? (
										<div className="flex items-center gap-basalt-space-sm py-basalt-space-md text-basalt-sm text-basalt-muted-foreground">
											<Spinner size="sm" />
											<span>{t('加载背景资料…', 'Loading context…')}</span>
										</div>
									) : contextMd ? (
										<LayerCard padding="sm" outlined>
											<MarkdownContent content={contextMd} />
										</LayerCard>
									) : (
										<Text size="sm" tone="muted">
											{t(
												'暂无附加背景资料。可点击「补充资料」手动粘贴，或由 MCP / 自动化脚本注入。',
												'No prep context yet. Add notes above or inject automatically via MCP.',
											)}
										</Text>
									)}
								</div>
							</LayerCard.Body>

							<LayerCard.Footer className="justify-between">
								<Button
									variant="outline"
									icon={<Trash2 />}
									className="shrink-0 whitespace-nowrap text-basalt-danger"
									onClick={() => setDeleteTarget(active)}
								>
									{t('删除日程', 'Delete')}
								</Button>
								<Button
									icon={<Radio />}
									className="shrink-0 whitespace-nowrap"
									disabled={busyAction || !sttConfigured}
									onClick={() => handleStartRecording(active)}
								>
									{t('到点开始录制', 'Start Recording')}
								</Button>
							</LayerCard.Footer>
						</LayerCard>
					) : null}
				</div>
			)}

			<ScheduleMeetingModal
				open={scheduleOpen}
				onOpenChange={setScheduleOpen}
				tags={tags}
				series={series}
				busy={busyAction}
				onCreateSeries={onCreateSeries}
				onSubmit={async (input) => {
					const created = await onCreateScheduled(input)
					setSelectedId(created.id)
					setScheduleOpen(false)
					notify(t(`已预约「${created.title}」`, `Scheduled "${created.title}"`))
				}}
			/>

			<ConfirmDialog
				open={deleteTarget !== null}
				onOpenChange={(open) => {
					if (!open && !deleting) setDeleteTarget(null)
				}}
				variant="destructive"
				title={t(
					`删除待开日程「${deleteTarget?.title ?? ''}」？`,
					`Delete "${deleteTarget?.title ?? ''}"?`,
				)}
				description={t(
					'将移除该待开日程及其筹备议程与背景资料，且不可恢复。',
					'This permanently removes the scheduled meeting and its prep context.',
				)}
				confirmLabel={t('确认删除', 'Delete')}
				cancelLabel={t('取消', 'Cancel')}
				loading={deleting}
				onConfirm={async () => {
					if (!deleteTarget) return
					setDeleting(true)
					try {
						const title = deleteTarget.title
						await onDeleteMeeting(deleteTarget.id)
						setDeleteTarget(null)
						notify(t(`已删除日程「${title}」`, `Deleted "${title}"`))
					} finally {
						setDeleting(false)
					}
				}}
			/>
		</div>
	)
}

function ScheduleMeetingModal({
	open,
	onOpenChange,
	tags,
	series,
	busy,
	onCreateSeries,
	onSubmit,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	tags: readonly WorkspaceTag[]
	series: readonly MeetingSeries[]
	busy: boolean
	onCreateSeries: (name: string) => Promise<MeetingSeries>
	onSubmit: (input: CreateScheduledMeetingInput) => Promise<void>
}) {
	const { locale, t } = useI18n()
	const [title, setTitle] = useState('')
	const [scene, setScene] = useState<MeetingScene>('技术评审')
	const [mode, setMode] = useState<RecordingMode>('dual')
	const [startLocal, setStartLocal] = useState(() => formatDateTimeLocalDefault(1))
	const [endLocal, setEndLocal] = useState(() => formatDateTimeLocalDefault(2))
	const [seriesId, setSeriesId] = useState<string | null>(null)
	const [tagIds, setTagIds] = useState<string[]>([])
	const [attendeesText, setAttendeesText] = useState('')
	const [agenda, setAgenda] = useState('')
	const [translationEnabled, setTranslationEnabled] = useState(false)

	useEffect(() => {
		if (!open) return
		setTitle('')
		setScene('技术评审')
		setMode('dual')
		setStartLocal(formatDateTimeLocalDefault(1))
		setEndLocal(formatDateTimeLocalDefault(2))
		setSeriesId(null)
		setTagIds([])
		setAttendeesText('')
		setAgenda('')
		setTranslationEnabled(false)
	}, [open])

	const handleSubmit = async (event: React.FormEvent) => {
		event.preventDefault()
		const toIso = (val: string) => {
			if (!val.trim()) return undefined
			const d = new Date(val)
			return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
		}
		try {
			await onSubmit({
				title: title.trim(),
				scene,
				mode,
				seriesId: seriesId ?? undefined,
				tagIds,
				agenda: agenda.trim(),
				scheduledStartAt: toIso(startLocal),
				scheduledEndAt: toIso(endLocal),
				attendees: parseAttendeesInput(attendeesText),
				translationEnabled,
			})
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('预约会议失败', 'Failed to schedule meeting'),
			)
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>{t('预约待开会议', 'Schedule Upcoming Meeting')}</DialogTitle>
					<DialogDescription>
						{t(
							'先建立会议日程与筹备资料，不会立即开启录音；到点后可一键开始录制。',
							'Create a scheduled meeting with agenda and attendees without starting audio capture yet.',
						)}
					</DialogDescription>
				</DialogHeader>

				<form className="space-y-basalt-layout" onSubmit={(e) => void handleSubmit(e)}>
					<div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2">
						<Field label={t('会议标题', 'Title')} className="sm:col-span-2">
							<Input
								aria-label={t('预约会议标题', 'Scheduled meeting title')}
								placeholder={t('例如：Q1 架构评审 / 产品周会', 'e.g. Q1 Architecture Review')}
								value={title}
								onChange={(e) => setTitle(e.target.value)}
							/>
						</Field>

						<Field label={t('开始时间', 'Start Time')}>
							<Input
								type="datetime-local"
								aria-label={t('开始时间', 'Start time')}
								value={startLocal}
								onChange={(e) => setStartLocal(e.target.value)}
							/>
						</Field>
						<Field label={t('结束时间', 'End Time')}>
							<Input
								type="datetime-local"
								aria-label={t('结束时间', 'End time')}
								value={endLocal}
								onChange={(e) => setEndLocal(e.target.value)}
							/>
						</Field>

						<Field label={t('会议场景', 'Scene')}>
							<Select value={scene} onValueChange={(v) => setScene(v as MeetingScene)}>
								<SelectTrigger aria-label={t('会议场景', 'Scene')}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{MEETING_SCENES.map((s) => (
										<SelectItem key={s} value={s}>
											{getSceneLabel(s, locale)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>

						<Field label={t('默认收音模式', 'Capture Mode')}>
							<SegmentControl
								aria-label={t('默认收音模式', 'Capture mode')}
								value={mode}
								onValueChange={(v) => setMode(v as RecordingMode)}
								options={[
									{ value: 'dual', label: 'Mix' },
									{ value: 'mic', label: 'Mic' },
									{ value: 'remote', label: 'Speaker' },
								]}
							/>
						</Field>
					</div>

					<Field label={t('会议系列', 'Series')}>
						<SeriesPicker
							series={series}
							value={seriesId ?? undefined}
							onChange={setSeriesId}
							onCreateSeries={onCreateSeries}
						/>
					</Field>

					{tags.length > 0 ? (
						<Field label={t('标签', 'Tags')}>
							<TagPicker tags={tags} selectedIds={tagIds} onChange={setTagIds} />
						</Field>
					) : null}

					<Field label={t('参会人（可选）', 'Attendees (optional)')}>
						<Input
							aria-label={t('预约参会人', 'Scheduled attendees')}
							placeholder={t('例如：Alice (PM), Bob (Eng)', 'e.g. Alice (PM), Bob (Eng)')}
							value={attendeesText}
							onChange={(e) => setAttendeesText(e.target.value)}
						/>
					</Field>

					<Field label={t('议程要点（可选）', 'Agenda (optional)')}>
						<Textarea
							aria-label={t('预约会议议程', 'Scheduled agenda')}
							rows={3}
							placeholder={t(
								'本次需要讨论的议题、目标或背景提示…',
								'Key topics, goals, or background context…',
							)}
							value={agenda}
							onChange={(e) => setAgenda(e.target.value)}
						/>
					</Field>

					<div className="flex items-center justify-between gap-basalt-space-md rounded-basalt-md border border-basalt-border/70 px-basalt-space-md py-basalt-space-sm">
						<div className="min-w-0">
							<Text size="sm" bold>
								{t('开录时自动开启文本翻译', 'Auto-enable text translation on start')}
							</Text>
						</div>
						<Switch
							aria-label={t('开录时自动开启文本翻译', 'Auto-enable text translation')}
							checked={translationEnabled}
							onCheckedChange={setTranslationEnabled}
						/>
					</div>

					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="outline">
								{t('取消', 'Cancel')}
							</Button>
						</DialogClose>
						<Button type="submit" icon={<CalendarPlus />} loading={busy}>
							{t('保存日程', 'Save Schedule')}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
