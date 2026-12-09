import {
	Badge,
	Button,
	Checkbox,
	Combobox,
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
	Switch,
	Text,
	Textarea,
	toast,
} from '@nocoo/basalt'
import { Code } from '@nocoo/basalt/components/code'
import { ConfirmDialog } from '@nocoo/basalt/components/confirm-dialog'
import { Empty } from '@nocoo/basalt/components/empty'
import { FilterBar } from '@nocoo/basalt/components/filter-bar'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { TAG_COLORS as BASALT_TAG_COLORS, TagBadge } from '@nocoo/basalt/components/tag-badge'
import { Toggle } from '@nocoo/basalt/components/toggle'
import {
	ArrowRight,
	AudioLines,
	BookPlus,
	Check,
	Layers,
	ListChecks,
	Mic,
	Pencil,
	Plus,
	Radio,
	Search,
	Trash2,
	X,
} from '@nocoo/basalt/icons'
import { useEffect, useMemo, useState } from 'react'
import {
	MEETING_SCENES,
	type MeetingDetail,
	type MeetingScene,
	type MeetingSeries,
	type MeetingSummary,
	type PluginRunRecord,
	type PluginScope,
	type RecordingMode,
	type WorkspaceTag,
} from '../../shared/types.ts'
import { formatDefaultMeetingTitle } from '../../shared/workspaceMarkdown.ts'
import { PluginRunModal } from '../components/PluginWidgets.tsx'
import {
	AudioLevelMeter,
	recordingModeShortLabel,
	SeriesPicker,
	TagPicker,
} from '../components/ui.tsx'
import {
	type AppViewTab,
	filterMeetingsForView,
	formatDurationClock,
} from '../viewmodels/sessionState.ts'
import type { CreateMeetingFormInput } from '../viewmodels/useMeetingSessionViewModel.ts'

function formatDayGroup(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return '近期'
	const now = new Date()
	const sameDay =
		d.getFullYear() === now.getFullYear() &&
		d.getMonth() === now.getMonth() &&
		d.getDate() === now.getDate()
	const label = `${d.getMonth() + 1} 月 ${d.getDate()} 日`
	return sameDay ? `${label} · 今天` : label
}

function formatClockHm(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return '00:00'
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function highlight(text: string, query: string) {
	if (!query) return text
	const index = text.toLowerCase().indexOf(query.toLowerCase())
	if (index < 0) return text
	return (
		<>
			{text.slice(0, index)}
			<mark className="rounded-basalt-sm bg-basalt-warning-tint px-0.5 text-basalt-foreground">
				{text.slice(index, index + query.length)}
			</mark>
			{text.slice(index + query.length)}
		</>
	)
}

export function MeetingsView({
	meetings,
	tags,
	series,
	selectedTagId,
	onSelectTag,
	searchQuery,
	onSearchQueryChange,
	onOpenSearch,
	activeMeetingId,
	helperReachable,
	sttConfigured = true,
	liveRuns,
	busyAction,
	onSelectMeeting,
	onOpenView,
	onCreateAndStart,
	onResumeMeeting,
	onDeleteMeeting,
	onRenameMeeting,
	onUpdateMeetingMeta,
	onCreateSeries,
	onRunPlugin,
	onReveal,
	notify,
}: {
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	selectedTagId: string | null
	onSelectTag: (tagId: string | null) => void
	searchQuery: string
	onSearchQueryChange: (query: string) => void
	onOpenSearch: () => void
	activeMeetingId: string | null
	helperReachable: boolean
	sttConfigured?: boolean
	liveRuns: PluginRunRecord[]
	busyAction: boolean
	onSelectMeeting: (id: string, switchView?: AppViewTab) => Promise<void>
	onOpenView: (view: AppViewTab) => void
	onCreateAndStart: (input: CreateMeetingFormInput) => Promise<MeetingDetail>
	onResumeMeeting: (id: string) => Promise<MeetingDetail>
	onDeleteMeeting: (id: string) => Promise<void>
	onRenameMeeting: (id: string, title: string) => Promise<MeetingDetail>
	onUpdateMeetingMeta: (
		id: string,
		patch: { seriesId?: string | null; tagIds?: string[] },
	) => Promise<MeetingDetail>
	onCreateSeries: (name: string) => Promise<MeetingSeries>
	onRunPlugin: (input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
	}) => Promise<PluginRunRecord>
	onReveal?: (relPath: string) => Promise<{ fullPath: string }>
	notify: (text: string) => void
}) {
	const [selectMode, setSelectMode] = useState(false)
	const [selected, setSelected] = useState<string[]>([])
	const [creating, setCreating] = useState(false)
	const [presetParentId, setPresetParentId] = useState<string | undefined>(undefined)
	const [runningPlugin, setRunningPlugin] = useState<'pptx-deck' | 'weekly-report' | null>(null)
	const [editingTitleId, setEditingTitleId] = useState<string | null>(null)
	const [titleDraft, setTitleDraft] = useState('')
	const [deleteTargets, setDeleteTargets] = useState<MeetingSummary[]>([])
	const [deleting, setDeleting] = useState(false)

	const tagById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags])

	const visible = useMemo(
		() => filterMeetingsForView(meetings, { query: searchQuery, tagId: selectedTagId }),
		[meetings, selectedTagId, searchQuery],
	)

	const days = useMemo(
		() => [...new Set(visible.map((m) => formatDayGroup(m.createdAt)))],
		[visible],
	)

	const active = visible.find((m) => m.id === activeMeetingId) ?? visible[0]
	const allVisibleSelected =
		visible.length > 0 && visible.every((meeting) => selected.includes(meeting.id))

	const toggleSelect = (id: string) => {
		setSelected((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]))
	}

	const toggleSelectMode = () => {
		setSelectMode((prev) => {
			if (prev) setSelected([])
			return !prev
		})
	}

	const openNewModal = (parentId?: string) => {
		setPresetParentId(parentId)
		setCreating(true)
	}

	const showFilterBar = tags.length > 0 || Boolean(searchQuery)

	return (
		<div className="flex flex-col gap-basalt-layout md:min-h-0 md:flex-1">
			<PageHeader
				title="会议库"
				description={`${meetings.length} 场 · roso.sqlite FTS5`}
				actions={
					<>
						{meetings.length > 0 ? (
							<Button
								variant={selectMode ? 'secondary' : 'outline'}
								aria-pressed={selectMode}
								icon={selectMode ? <X /> : <ListChecks />}
								className="shrink-0 whitespace-nowrap"
								onClick={toggleSelectMode}
							>
								{selectMode ? '退出多选' : '批量选择'}
							</Button>
						) : null}
						<Button
							icon={<Plus />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => openNewModal()}
						>
							新建会议
						</Button>
					</>
				}
				filters={
					showFilterBar ? (
						<FilterBar
							label="按标签与关键词筛选"
							active={Boolean(searchQuery || selectedTagId)}
							clearLabel="清除筛选"
							onClear={() => {
								onSearchQueryChange('')
								onSelectTag(null)
							}}
						>
							{searchQuery ? (
								<Badge
									tone="info"
									dismissLabel="清除搜索条件"
									onDismiss={() => onSearchQueryChange('')}
								>
									<Search className="size-basalt-icon-sm" />
									搜索：{searchQuery}
								</Badge>
							) : null}

							{tags.length > 0 ? (
								<div className="tag-filter-bar flex flex-wrap items-center gap-basalt-space-xs">
									<Toggle
										variant="outline"
										pressed={selectedTagId === null}
										className="shrink-0 whitespace-nowrap"
										onPressedChange={() => onSelectTag(null)}
									>
										全部
									</Toggle>
									{tags.map((tag) => {
										const activeTag = selectedTagId === tag.id
										return (
											<Toggle
												key={tag.id}
												variant="outline"
												pressed={activeTag}
												onPressedChange={() => onSelectTag(activeTag ? null : tag.id)}
												className="shrink-0 gap-basalt-control-gap whitespace-nowrap"
											>
												<span
													aria-hidden="true"
													className={`size-2 shrink-0 rounded-full border ${BASALT_TAG_COLORS[tag.color].className}`}
												/>
												<span>{tag.name}</span>
											</Toggle>
										)
									})}
								</div>
							) : null}
						</FilterBar>
					) : undefined
				}
			/>

			{meetings.length === 0 ? (
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={<Radio />}
						title="还没有会议记录"
						description="点击「新建会议」开启第一场双轨录制，Daemon 会在后台稳定托管音频与实时纪要。"
						action={
							<Button icon={<Plus />} onClick={() => openNewModal()}>
								新建会议
							</Button>
						}
					/>
				</LayerCard>
			) : visible.length === 0 ? (
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={<Search />}
						title={searchQuery ? `没有匹配「${searchQuery}」的会议` : '该标签下暂无匹配会议'}
						description="可以清除当前筛选，或使用左上角搜索（⌘K）在全部会议中检索。"
						action={
							<>
								<Button
									variant="outline"
									className="shrink-0 whitespace-nowrap"
									onClick={() => {
										onSearchQueryChange('')
										onSelectTag(null)
									}}
								>
									清除筛选
								</Button>
								<Button
									variant="outline"
									icon={<Search />}
									className="shrink-0 whitespace-nowrap"
									onClick={onOpenSearch}
								>
									重新搜索
								</Button>
							</>
						}
					/>
				</LayerCard>
			) : (
				<div className="grid gap-basalt-layout md:min-h-0 md:flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(340px,380px)]">
					<LayerCard className="md:min-h-0">
						<LayerCard.Body className="space-y-basalt-layout-lg md:min-h-0 md:flex-1 md:overflow-y-auto">
							{days.map((day) => (
								<SectionRule key={day} title={day}>
									<div className="flex flex-col gap-basalt-space-xs">
										{visible
											.filter((m) => formatDayGroup(m.createdAt) === day)
											.map((meeting) => {
												const isCurrent = meeting.id === active?.id
												const isChecked = selected.includes(meeting.id)
												return (
													<div
														key={meeting.id}
														className={`roso-meeting-row ${isCurrent && !selectMode ? 'active' : ''} ${isChecked ? 'checked' : ''}`}
													>
														{selectMode ? (
															<div className="flex shrink-0 items-center pt-0.5">
																<Checkbox
																	aria-label={`选择 ${meeting.title}`}
																	checked={isChecked}
																	onCheckedChange={() => toggleSelect(meeting.id)}
																/>
															</div>
														) : null}
														<button
															type="button"
															className="roso-meeting-trigger basalt-focus"
															aria-current={isCurrent && !selectMode ? 'true' : undefined}
															onClick={() => {
																if (selectMode) {
																	toggleSelect(meeting.id)
																} else {
																	void onSelectMeeting(meeting.id)
																}
															}}
														>
															<span className="roso-meeting-time font-basalt-mono tabular-nums">
																{formatClockHm(meeting.createdAt)}
															</span>
															<span className="roso-meeting-body">
																<span className="roso-meeting-title">
																	{highlight(meeting.title, searchQuery)}
																</span>
																{meeting.snippet ? (
																	<span className="roso-meeting-snippet">
																		{highlight(meeting.snippet, searchQuery)}
																	</span>
																) : null}
																{meeting.seriesName || meeting.tagIds.length > 0 ? (
																	<span className="roso-meeting-meta">
																		{meeting.seriesName ? (
																			<Badge tone="neutral">
																				<Layers className="size-basalt-icon-sm" />
																				{meeting.seriesName}
																			</Badge>
																		) : null}
																		{meeting.tagIds.map((tid) => {
																			const tag = tagById.get(tid)
																			if (!tag) return null
																			return (
																				<TagBadge
																					key={tag.id}
																					name={tag.name}
																					color={tag.color}
																					size="sm"
																				/>
																			)
																		})}
																	</span>
																) : null}
															</span>
															<span className="roso-meeting-aside">
																{meeting.status === 'live' || meeting.status === 'paused' ? (
																	<Badge
																		tone={meeting.status === 'paused' ? 'warning' : 'danger'}
																		dot
																	>
																		{meeting.status === 'paused' ? '已暂停' : '录制中'}
																	</Badge>
																) : (
																	<span className="roso-meeting-duration font-basalt-mono tabular-nums">
																		{formatDurationClock(meeting.durationSec)}
																	</span>
																)}
																<span className="roso-meeting-scene">{meeting.scene}</span>
															</span>
														</button>
													</div>
												)
											})}
									</div>
								</SectionRule>
							))}
						</LayerCard.Body>
					</LayerCard>

					{active ? (
						<LayerCard className="md:min-h-0">
							<LayerCard.Header>
								{editingTitleId === active.id ? (
									<form
										className="flex min-w-0 flex-1 items-center gap-basalt-space-xs"
										onSubmit={(event) => {
											event.preventDefault()
											const clean = titleDraft.trim()
											if (!clean) return
											void onRenameMeeting(active.id, clean).then(() => {
												setEditingTitleId(null)
												notify('会议标题已更新')
											})
										}}
									>
										<Input
											size="sm"
											aria-label="编辑会议标题"
											value={titleDraft}
											className="min-w-0 flex-1"
											onChange={(e) => setTitleDraft(e.target.value)}
											onKeyDown={(event) => {
												if (event.key === 'Escape') setEditingTitleId(null)
											}}
										/>
										<Button
											size="icon-sm"
											icon={<Check />}
											aria-label="保存标题"
											type="submit"
											disabled={!titleDraft.trim()}
										/>
										<Button
											size="icon-sm"
											variant="outline"
											icon={<X />}
											aria-label="取消编辑标题"
											onClick={() => setEditingTitleId(null)}
										/>
									</form>
								) : (
									<>
										<div className="min-w-0 flex-1 space-y-basalt-space-xs">
											<LayerCard.Title className="wrap-break-word">{active.title}</LayerCard.Title>
											<LayerCard.Description className="tabular-nums">
												{`${formatClockHm(active.createdAt)} · ${active.scene} · ${recordingModeShortLabel(active.mode)} · ${active.languages}`}
											</LayerCard.Description>
										</div>
										{active.status === 'completed' ? (
											<Button
												size="icon-sm"
												variant="ghost"
												icon={<Pencil />}
												aria-label="修改会议标题"
												onClick={() => {
													setTitleDraft(active.title)
													setEditingTitleId(active.id)
												}}
											/>
										) : null}
									</>
								)}
							</LayerCard.Header>

							<LayerCard.Well className="flex-none">
								<DescriptionList columns={1}>
									<DescriptionList.Item term="系列">
										<SeriesPicker
											size="sm"
											aria-label="详情所属系列"
											value={active.seriesId}
											series={series}
											onCreateSeries={onCreateSeries}
											onChange={(nextSeriesId) =>
												void onUpdateMeetingMeta(active.id, { seriesId: nextSeriesId }).then(() =>
													notify(nextSeriesId ? '已关联到系列' : '已取消系列关联'),
												)
											}
										/>
									</DescriptionList.Item>
									<DescriptionList.Item term="标签">
										<TagPicker
											tags={tags}
											selectedIds={active.tagIds}
											onChange={(nextTagIds) =>
												void onUpdateMeetingMeta(active.id, { tagIds: nextTagIds })
											}
										/>
									</DescriptionList.Item>
								</DescriptionList>
							</LayerCard.Well>

							<LayerCard.Body className="space-y-basalt-layout md:min-h-0 md:flex-1 md:overflow-y-auto">
								{active.parentTitle ? (
									<div className="flex items-center gap-basalt-space-xs text-basalt-sm text-basalt-muted-foreground">
										<Layers className="size-basalt-icon-sm shrink-0" />
										<span>关联前序会议</span>
										<strong className="font-semibold text-basalt-foreground">
											{active.parentTitle}
										</strong>
									</div>
								) : null}

								<SectionRule title="总览">
									<Text>
										{active.description ||
											active.overview ||
											active.agenda ||
											'尚未生成会后总览，进入现场或复盘查看详情。'}
									</Text>
								</SectionRule>

								<SectionRule title="关键决策">
									<ol className="roso-decisions">
										{active.decisions.length === 0 ? (
											<li className="roso-decision-empty">暂无已归档决策</li>
										) : (
											active.decisions.map((decision) => <li key={decision}>{decision}</li>)
										)}
									</ol>
								</SectionRule>

								<SectionRule title="文件" hint={active.dirName}>
									<div className="roso-file-tree">
										<p className="break-all">
											<Code>{active.dirName}/</Code>
										</p>
										<ul className="space-y-basalt-space-xs pt-basalt-space-sm font-basalt-mono text-basalt-xs text-basalt-muted-foreground">
											<li>meta.json · context.md</li>
											<li>transcript.md</li>
											<li>workspace.md</li>
											{active.status === 'completed' ? <li>notes.md</li> : null}
											<li>
												audio/{' '}
												{active.mode === 'dual'
													? 'mic.wav · remote.wav'
													: active.mode === 'mic'
														? 'mic.wav'
														: 'remote.wav'}
											</li>
											{active.artifactCount > 0 ? (
												<li>artifacts/ {active.artifactCount} 个产物</li>
											) : null}
										</ul>
									</div>
								</SectionRule>
							</LayerCard.Body>

							<LayerCard.Footer>
								<Button
									variant="outline"
									size="icon"
									icon={<Trash2 />}
									aria-label="删除"
									title="删除会议"
									className="mr-auto shrink-0 text-basalt-danger hover:text-basalt-danger"
									disabled={busyAction || deleting}
									onClick={() => setDeleteTargets([active])}
								/>
								{active.status === 'live' || active.status === 'paused' ? (
									<Button
										icon={<Radio />}
										className="shrink-0 whitespace-nowrap"
										onClick={() => {
											void onSelectMeeting(active.id, 'live')
											onOpenView('live')
										}}
									>
										回到现场
									</Button>
								) : (
									<>
										<Button
											variant="outline"
											size="icon"
											icon={<BookPlus />}
											aria-label="新建关联会议"
											title="新建关联会议"
											className="shrink-0"
											onClick={() => openNewModal(active.id)}
										/>
										<Button
											variant="outline"
											icon={<Mic />}
											className="shrink-0 whitespace-nowrap"
											disabled={busyAction || !sttConfigured}
											title={!sttConfigured ? '请先在设置中配置语音转录 Key' : '继续录制此会议'}
											onClick={() =>
												void onResumeMeeting(active.id).then(
													() => notify('已恢复会议录制'),
													(err) =>
														toast.danger(err instanceof Error ? err.message : '恢复录制失败'),
												)
											}
										>
											继续录制
										</Button>
										<Button
											icon={<ArrowRight />}
											className="shrink-0 whitespace-nowrap"
											onClick={() => void onSelectMeeting(active.id, 'review')}
										>
											打开复盘
										</Button>
									</>
								)}
							</LayerCard.Footer>
						</LayerCard>
					) : null}
				</div>
			)}

			{selectMode ? (
				<LayerCard padding="sm" outlined className="flex-none">
					<div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
						<div className="flex flex-wrap items-center gap-basalt-space-md">
							<Badge tone={selected.length > 0 ? 'info' : 'neutral'}>
								{selected.length > 0 ? `已选 ${selected.length} 场` : '批量选择'}
							</Badge>
							<Text size="sm" tone="muted">
								{selected.length > 0
									? '跨会议插件 · scope: workspace'
									: '点击列表中的会议以勾选，合并生成汇报 PPTX 或待办汇总'}
							</Text>
						</div>
						<div className="flex flex-wrap items-center gap-basalt-space-xs">
							<Button
								size="sm"
								variant="ghost"
								className="shrink-0 whitespace-nowrap"
								onClick={() =>
									setSelected(allVisibleSelected ? [] : visible.map((meeting) => meeting.id))
								}
							>
								{allVisibleSelected ? '取消全选' : '全选'}
							</Button>
							{selected.length > 0 ? (
								<>
									<Button
										size="sm"
										className="shrink-0 whitespace-nowrap"
										onClick={() => setRunningPlugin('pptx-deck')}
									>
										生成汇报 PPTX
									</Button>
									<Button
										size="sm"
										variant="outline"
										className="shrink-0 whitespace-nowrap"
										onClick={() => setRunningPlugin('weekly-report')}
									>
										汇总待办
									</Button>
									<Button
										size="sm"
										variant="destructive"
										icon={<Trash2 />}
										className="shrink-0 whitespace-nowrap"
										disabled={busyAction || deleting}
										onClick={() =>
											setDeleteTargets(meetings.filter((meeting) => selected.includes(meeting.id)))
										}
									>
										删除所选
									</Button>
								</>
							) : null}
							<Button
								size="icon-sm"
								variant="ghost"
								icon={<X />}
								className="shrink-0"
								aria-label="退出批量选择"
								onClick={() => {
									setSelectMode(false)
									setSelected([])
								}}
							/>
						</div>
					</div>
				</LayerCard>
			) : null}

			<NewMeetingModal
				open={creating}
				onOpenChange={setCreating}
				meetings={meetings}
				tags={tags}
				series={series}
				onCreateSeries={onCreateSeries}
				presetParentId={presetParentId}
				helperReachable={helperReachable}
				sttConfigured={sttConfigured}
				onOpenSettings={() => {
					setCreating(false)
					onOpenView('settings')
				}}
				loading={busyAction}
				notify={notify}
				onStart={async (form) => {
					const started = await onCreateAndStart(form)
					setCreating(false)
					notify(`已开始录制 · ${started.title}`)
				}}
			/>

			<PluginRunModal
				open={runningPlugin !== null}
				onOpenChange={(open) => {
					if (!open) setRunningPlugin(null)
				}}
				scope="workspace"
				defaultPluginId={runningPlugin ?? 'pptx-deck'}
				meetingIds={selected}
				meetingTitles={meetings.filter((m) => selected.includes(m.id)).map((m) => m.title)}
				liveRuns={liveRuns}
				onRunPlugin={onRunPlugin}
				onReveal={onReveal}
				notify={notify}
			/>

			<ConfirmDialog
				open={deleteTargets.length > 0}
				onOpenChange={(open) => {
					if (!open && !deleting) setDeleteTargets([])
				}}
				variant="destructive"
				loading={deleting}
				cancelLabel="取消"
				confirmLabel={deleteTargets.length > 1 ? `确认删除 (${deleteTargets.length})` : '确认删除'}
				title={
					deleteTargets.length === 1
						? `删除「${deleteTargets[0]?.title ?? ''}」？`
						: `删除已选的 ${deleteTargets.length} 场会议？`
				}
				description={
					deleteTargets.some((m) => m.status === 'live' || m.status === 'paused')
						? '将立即停止进行中的录制，并永久删除对应的 SQLite 记录及本地文件（audio/、transcript.md、workspace.md、notes.md），此操作不可恢复。'
						: '将永久删除对应的 SQLite 索引记录及本地文件（audio/、transcript.md、workspace.md、notes.md），此操作不可恢复。'
				}
				onConfirm={async () => {
					const targets = [...deleteTargets]
					if (targets.length === 0) return
					const batchDelete = targets.length > 1 || selectMode
					setDeleting(true)
					try {
						for (const target of targets) {
							await onDeleteMeeting(target.id)
						}
						const deletedIds = new Set(targets.map((target) => target.id))
						setSelected((prev) => prev.filter((id) => !deletedIds.has(id)))
						if (batchDelete) setSelectMode(false)
						setDeleteTargets([])
						notify(
							targets.length === 1
								? `已删除会议「${targets[0]?.title ?? ''}」`
								: `已删除 ${targets.length} 场会议`,
						)
					} catch (err) {
						notify(`删除失败：${err instanceof Error ? err.message : '未知错误'}`)
					} finally {
						setDeleting(false)
					}
				}}
			/>
		</div>
	)
}

export function NewMeetingModal({
	open,
	onOpenChange,
	meetings,
	tags = [],
	series = [],
	onCreateSeries,
	presetParentId,
	helperReachable,
	sttConfigured = true,
	onOpenSettings,
	loading,
	notify,
	onStart,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	meetings: MeetingSummary[]
	tags?: WorkspaceTag[]
	series?: MeetingSeries[]
	onCreateSeries?: (name: string) => Promise<MeetingSeries>
	presetParentId?: string
	helperReachable: boolean
	sttConfigured?: boolean
	onOpenSettings?: () => void
	loading: boolean
	notify?: (text: string) => void
	onStart: (input: CreateMeetingFormInput) => Promise<void>
}) {
	const [title, setTitle] = useState('')
	const [defaultTitlePreview, setDefaultTitlePreview] = useState(() => formatDefaultMeetingTitle())
	const [scene, setScene] = useState<MeetingScene>('技术评审')
	const [seriesId, setSeriesId] = useState<string>('')
	const [tagIds, setTagIds] = useState<string[]>([])
	const [parentMeetingId, setParentMeetingId] = useState<string>('')
	const [mode, setMode] = useState<RecordingMode>('dual')
	const [translate, setTranslate] = useState(false)
	const [agenda, setAgenda] = useState('')
	const [startError, setStartError] = useState<string | null>(null)

	useEffect(() => {
		if (open) {
			setTitle('')
			setAgenda('')
			setSeriesId('')
			setTagIds([])
			setDefaultTitlePreview(formatDefaultMeetingTitle())
			setParentMeetingId(presetParentId ?? '')
			setStartError(null)
		}
	}, [open, presetParentId])

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="lg" closeLabel="关闭">
				<DialogHeader>
					<DialogTitle>新建会议</DialogTitle>
					<DialogDescription>
						配置录音轨道、所属系列与会前议程；标题默认按开始时间生成并在会中自动演进。
					</DialogDescription>
				</DialogHeader>

				<div className="mt-basalt-layout space-y-basalt-layout">
					<Field label="标题">
						<Input
							aria-label="标题"
							placeholder={`默认 ${defaultTitlePreview} · 会中 Roso 自动更新`}
							value={title}
							onChange={(e) => setTitle(e.target.value)}
						/>
					</Field>

					<div className="grid gap-basalt-layout sm:grid-cols-2">
						<Field label="场景模板">
							<Select value={scene} onValueChange={(v) => setScene(v as MeetingScene)}>
								<SelectTrigger aria-label="场景模板">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{MEETING_SCENES.map((s) => (
										<SelectItem key={s} value={s}>
											{s}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>

						<Field label="收音">
							<SegmentControl
								aria-label="收音模式"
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

					{onCreateSeries ? (
						<Field label="所属系列">
							<SeriesPicker
								aria-label="所属系列"
								value={seriesId || undefined}
								series={series}
								onChange={(next) => setSeriesId(next ?? '')}
								onCreateSeries={onCreateSeries}
							/>
						</Field>
					) : null}

					{tags.length > 0 ? (
						<Field label="标签">
							<TagPicker tags={tags} selectedIds={tagIds} onChange={setTagIds} />
						</Field>
					) : null}

					<Field label="关联前序">
						<Combobox
							label="关联前序会议"
							placeholder="可选 · parentMeetingId"
							searchPlaceholder="搜索前序会议…"
							clearable
							value={parentMeetingId}
							onValueChange={(v) => setParentMeetingId(typeof v === 'string' ? v : '')}
							options={meetings.map((m) => ({ value: m.id, label: m.title }))}
						/>
					</Field>

					<Field label="实时翻译">
						<div className="flex items-center gap-basalt-space-md">
							<Switch aria-label="实时翻译" checked={translate} onCheckedChange={setTranslate} />
							<Text size="sm" tone="muted">
								{translate ? '远端 → 中文 · 同语种自动跳过' : '默认关闭，会中可随时开启'}
							</Text>
						</div>
					</Field>

					<Field label="议程">
						<Textarea
							aria-label="议程"
							rows={4}
							placeholder="可选 · 填写会前议程或背景要点"
							value={agenda}
							onChange={(e) => setAgenda(e.target.value)}
						/>
					</Field>

					<LayerCard padding="sm" className="space-y-basalt-space-xs">
						{mode === 'dual' || mode === 'mic' ? (
							<div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-foreground">
								<AudioLines className="size-basalt-icon-sm shrink-0 text-basalt-primary" />
								<span>麦克风 · 默认输入设备</span>
								<AudioLevelMeter active label="麦克风电平" />
							</div>
						) : null}
						{mode === 'dual' || mode === 'remote' ? (
							<div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-foreground">
								<AudioLines className="size-basalt-icon-sm shrink-0 text-basalt-primary" />
								<span>扬声器 · ScreenCaptureKit</span>
								<AudioLevelMeter active label="系统音频电平" />
							</div>
						) : null}
						<div className="flex items-center gap-basalt-space-sm pt-0.5">
							<Badge tone={helperReachable ? 'success' : 'neutral'} dot>
								{helperReachable ? 'macOS 音频桥已就绪' : 'Daemon 托管就绪'}
							</Badge>
							<Code>
								{helperReachable
									? mode === 'dual'
										? '16kHz Mix 双轨 PCM'
										: mode === 'mic'
											? '16kHz Mic 麦克风 PCM'
											: '16kHz Speaker 扬声器 PCM'
									: '支持回放注入与重连'}
							</Code>
						</div>
					</LayerCard>

					{!sttConfigured || startError ? (
						<LayerCard padding="sm" className="space-y-basalt-space-xs">
							<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
								<div className="flex items-center gap-basalt-space-sm">
									<Badge tone={startError ? 'danger' : 'warning'} dot>
										{startError ? '无法开始录制' : '未配置语音转录'}
									</Badge>
									<Text size="sm" tone="muted">
										{startError ??
											'尚未配置 Gemini API Key，请先前往「设置 → 语音转录」完成配置后再开始会议。'}
									</Text>
								</div>
								{onOpenSettings ? (
									<Button
										variant="outline"
										size="sm"
										className="shrink-0 whitespace-nowrap"
										onClick={onOpenSettings}
									>
										前往设置
									</Button>
								) : null}
							</div>
						</LayerCard>
					) : null}
				</div>

				<DialogFooter className="sm:flex-nowrap">
					<DialogClose asChild>
						<Button variant="outline" className="shrink-0 whitespace-nowrap">
							取消
						</Button>
					</DialogClose>
					<Button
						icon={<Radio />}
						loading={loading}
						className="shrink-0 whitespace-nowrap"
						onClick={() => {
							if (!sttConfigured) {
								const msg =
									'尚未配置 Gemini API Key，请先前往「设置 → 语音转录」完成配置后再开始会议。'
								setStartError(msg)
								notify?.(msg)
								return
							}
							setStartError(null)
							void onStart({
								title,
								scene,
								mode,
								seriesId: seriesId || undefined,
								tagIds,
								parentMeetingId: parentMeetingId || undefined,
								agenda,
								translationEnabled: translate,
							}).catch((err: unknown) => {
								const msg = err instanceof Error ? err.message : '开始录制失败，请检查语音转录配置'
								setStartError(msg)
								notify?.(msg)
							})
						}}
					>
						开始录制
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
