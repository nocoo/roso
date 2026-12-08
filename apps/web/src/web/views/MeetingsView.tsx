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
	Kbd,
	LayerCard,
	SegmentControl,
	SidebarItem,
	SidebarNav,
	Switch,
	Text,
	Textarea,
} from '@nocoo/basalt'
import { Banner } from '@nocoo/basalt/components/banner'
import { Code } from '@nocoo/basalt/components/code'
import { Empty } from '@nocoo/basalt/components/empty'
import { FilterBar } from '@nocoo/basalt/components/filter-bar'
import { InputGroup } from '@nocoo/basalt/components/input-group'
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
	Check,
	Layers,
	Pencil,
	Plus,
	Radio,
	Search,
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
import { AudioLevelMeter, SeriesPicker, TagPicker } from '../components/ui.tsx'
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
	activeMeetingId,
	helperReachable,
	liveRuns,
	busyAction,
	onSelectMeeting,
	onOpenView,
	onCreateAndStart,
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
	activeMeetingId: string | null
	helperReachable: boolean
	liveRuns: PluginRunRecord[]
	busyAction: boolean
	onSelectMeeting: (id: string, switchView?: AppViewTab) => Promise<void>
	onOpenView: (view: AppViewTab) => void
	onCreateAndStart: (input: CreateMeetingFormInput) => Promise<MeetingDetail>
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
	const [query, setQuery] = useState('')
	const [selected, setSelected] = useState<string[]>([])
	const [creating, setCreating] = useState(false)
	const [presetParentId, setPresetParentId] = useState<string | undefined>(undefined)
	const [runningPlugin, setRunningPlugin] = useState<'pptx-deck' | 'weekly-report' | null>(null)
	const [editingTitleId, setEditingTitleId] = useState<string | null>(null)
	const [titleDraft, setTitleDraft] = useState('')

	const tagById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags])

	const visible = useMemo(
		() => filterMeetingsForView(meetings, { query, tagId: selectedTagId }),
		[meetings, selectedTagId, query],
	)

	const days = useMemo(
		() => [...new Set(visible.map((m) => formatDayGroup(m.createdAt)))],
		[visible],
	)

	const active = meetings.find((m) => m.id === activeMeetingId) ?? visible[0] ?? meetings[0]

	const toggleSelect = (id: string) => {
		setSelected((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]))
	}

	const openNewModal = (parentId?: string) => {
		setPresetParentId(parentId)
		setCreating(true)
	}

	return (
		<div className="flex flex-col gap-basalt-layout md:min-h-0 md:flex-1">
			<PageHeader
				title="会议库"
				description={`${meetings.length} 场 · roso.sqlite FTS5`}
				actions={
					<Button icon={<Plus />} onClick={() => openNewModal()}>
						新建会议
					</Button>
				}
				filters={
					<FilterBar
						label="按标签筛选"
						active={Boolean(query || selectedTagId)}
						clearLabel="清除筛选"
						onClear={() => {
							setQuery('')
							onSelectTag(null)
						}}
					>
						<InputGroup className="min-w-[220px] max-w-sm flex-1">
							<InputGroup.Addon>
								<Search />
							</InputGroup.Addon>
							<InputGroup.Input
								aria-label="跨会议检索"
								placeholder="搜索全部会议的转录与纪要"
								value={query}
								onChange={(e) => setQuery(e.target.value)}
							/>
							<InputGroup.Suffix>
								<Kbd>/</Kbd>
							</InputGroup.Suffix>
						</InputGroup>

						<div className="tag-filter-bar flex flex-wrap items-center gap-basalt-space-xs">
							<Toggle
								size="sm"
								variant="outline"
								pressed={selectedTagId === null}
								onPressedChange={() => onSelectTag(null)}
								className="px-basalt-space-md"
							>
								全部
							</Toggle>
							{tags.map((tag) => {
								const activeTag = selectedTagId === tag.id
								return (
									<Toggle
										key={tag.id}
										size="sm"
										variant="outline"
										pressed={activeTag}
										onPressedChange={() => onSelectTag(activeTag ? null : tag.id)}
										className="gap-basalt-space-xs px-basalt-space-md"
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
					</FilterBar>
				}
			/>

			<div className="grid gap-basalt-layout md:min-h-0 md:flex-1 lg:grid-cols-[minmax(0,1fr)_380px]">
				<LayerCard className="md:min-h-0">
					<LayerCard.Body className="space-y-basalt-layout md:min-h-0 md:flex-1 md:overflow-y-auto">
						{meetings.length === 0 ? (
							<Empty
								icon={<Radio />}
								title="还没有会议记录"
								description="点击右上角「新建会议」开启第一场双轨录制。"
								action={
									<Button icon={<Plus />} onClick={() => openNewModal()}>
										新建会议
									</Button>
								}
							/>
						) : days.length === 0 ? (
							<Empty
								icon={<Search />}
								title={selectedTagId ? '该标签下暂无匹配会议' : `没有匹配「${query}」的会议`}
								description="尝试清除筛选或换一个关键词。"
							/>
						) : null}

						{days.map((day) => (
							<SectionRule key={day} title={day}>
								<SidebarNav aria-label={day} className="overflow-visible p-0">
									<div className="flex flex-col gap-basalt-space-xs">
										{visible
											.filter((m) => formatDayGroup(m.createdAt) === day)
											.map((meeting) => {
												const isCurrent = meeting.id === active?.id
												const isChecked = selected.includes(meeting.id)
												return (
													<div key={meeting.id} className="flex items-start gap-basalt-space-sm">
														<Checkbox
															aria-label={`选择 ${meeting.title}`}
															checked={isChecked}
															onCheckedChange={() => toggleSelect(meeting.id)}
															className="mt-2.5 shrink-0"
														/>
														<SidebarItem
															active={isCurrent}
															onClick={() => void onSelectMeeting(meeting.id)}
															className="h-auto items-start py-basalt-space-md"
														>
															<div className="flex min-w-0 flex-1 items-start justify-between gap-basalt-space-md text-left">
																<div className="flex min-w-0 flex-1 items-start gap-basalt-space-md">
																	<span className="shrink-0 pt-0.5 font-mono text-basalt-sm text-basalt-muted-foreground tabular-nums">
																		{formatClockHm(meeting.createdAt)}
																	</span>
																	<div className="min-w-0 flex-1 space-y-basalt-space-xs">
																		<div className="break-words text-basalt-base font-semibold text-basalt-foreground">
																			{highlight(meeting.title, query)}
																		</div>
																		<div className="line-clamp-2 break-words text-basalt-sm text-basalt-muted-foreground">
																			{highlight(meeting.snippet, query)}
																		</div>
																		{meeting.seriesName || meeting.tagIds.length > 0 ? (
																			<div className="flex flex-wrap items-center gap-basalt-space-xs pt-0.5">
																				{meeting.seriesName ? (
																					<Badge tone="neutral">
																						<Layers className="mr-1 size-basalt-icon-sm" />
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
																			</div>
																		) : null}
																	</div>
																</div>

																<div className="flex shrink-0 flex-col items-end gap-basalt-space-xs">
																	{meeting.status === 'live' || meeting.status === 'paused' ? (
																		<Badge
																			tone={meeting.status === 'paused' ? 'warning' : 'danger'}
																			dot
																		>
																			{meeting.status === 'paused' ? '已暂停' : '录制中'}
																		</Badge>
																	) : (
																		<span className="font-mono text-basalt-sm text-basalt-muted-foreground tabular-nums">
																			{formatDurationClock(meeting.durationSec)}
																		</span>
																	)}
																	<Badge variant="outline" tone="neutral">
																		{meeting.scene}
																	</Badge>
																</div>
															</div>
														</SidebarItem>
													</div>
												)
											})}
									</div>
								</SidebarNav>
							</SectionRule>
						))}
					</LayerCard.Body>
				</LayerCard>

				{active ? (
					<LayerCard className="md:min-h-0">
						<LayerCard.Header divided className="items-start">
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
										<LayerCard.Title className="break-words leading-snug">
											{active.title}
										</LayerCard.Title>
										<LayerCard.Description className="tabular-nums">
											{`${formatClockHm(active.createdAt)} · ${active.scene} · ${active.mode === 'dual' ? '双轨' : '纯麦'} · ${active.languages}`}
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
								<Text className="leading-basalt-relaxed">
									{active.overview || active.agenda || '尚未生成会后总览，进入现场或复盘查看详情。'}
								</Text>
							</SectionRule>

							<SectionRule title="关键决策">
								<ol className="m-0 list-decimal space-y-basalt-space-xs pl-basalt-space-lg text-basalt-md">
									{active.decisions.length === 0 ? (
										<li className="list-none text-basalt-muted-foreground">暂无已归档决策</li>
									) : (
										active.decisions.map((decision) => <li key={decision}>{decision}</li>)
									)}
								</ol>
							</SectionRule>

							<SectionRule title="文件" hint={active.dirName}>
								<Code className="block break-all">{active.dirName}/</Code>
								<ul className="m-0 list-none space-y-basalt-space-xs pt-basalt-space-xs pl-0 font-mono text-basalt-sm text-basalt-muted-foreground">
									<li>meta.json · context.md</li>
									<li>transcript.md</li>
									<li>workspace.md</li>
									{active.status === 'completed' ? <li>notes.md</li> : null}
									<li>audio/ mic.wav{active.mode === 'dual' ? ' · remote.wav' : ''}</li>
									{active.artifactCount > 0 ? (
										<li>artifacts/ {active.artifactCount} 个产物</li>
									) : null}
								</ul>
							</SectionRule>
						</LayerCard.Body>

						<LayerCard.Footer>
							{active.status === 'live' || active.status === 'paused' ? (
								<Button
									icon={<Radio />}
									onClick={() => {
										void onSelectMeeting(active.id, 'live')
										onOpenView('live')
									}}
								>
									回到现场
								</Button>
							) : (
								<>
									<Button variant="outline" onClick={() => openNewModal(active.id)}>
										新建关联会议
									</Button>
									<Button
										icon={<ArrowRight />}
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

			{selected.length > 0 ? (
				<Banner
					tone="info"
					title={`已选 ${selected.length} 场会议`}
					description="跨会议插件 · scope: workspace"
					action={
						<div className="flex flex-wrap items-center gap-basalt-space-xs">
							<Button size="sm" onClick={() => setRunningPlugin('pptx-deck')}>
								生成汇报 PPTX
							</Button>
							<Button size="sm" variant="outline" onClick={() => setRunningPlugin('weekly-report')}>
								汇总待办
							</Button>
							<Button
								size="icon-sm"
								variant="ghost"
								icon={<X />}
								aria-label="清除选择"
								onClick={() => setSelected([])}
							/>
						</div>
					}
				/>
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
				loading={busyAction}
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
	loading,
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
	loading: boolean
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

	useEffect(() => {
		if (open) {
			setTitle('')
			setAgenda('')
			setSeriesId('')
			setTagIds([])
			setDefaultTitlePreview(formatDefaultMeetingTitle())
			setParentMeetingId(presetParentId ?? '')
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

				<div className="space-y-basalt-layout py-basalt-space-sm">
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
								<SelectTrigger aria-label="场景模板" className="w-full">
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
									{ value: 'dual', label: '双轨' },
									{ value: 'mic', label: '纯麦' },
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
						<div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-foreground">
							<AudioLines className="size-basalt-icon-sm shrink-0 text-basalt-primary" />
							<span>麦克风 · 默认输入设备</span>
							<AudioLevelMeter active label="麦克风电平" />
						</div>
						{mode === 'dual' ? (
							<div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-foreground">
								<AudioLines className="size-basalt-icon-sm shrink-0 text-basalt-primary" />
								<span>系统音频 · ScreenCaptureKit</span>
								<AudioLevelMeter active label="系统音频电平" />
							</div>
						) : null}
						<div className="flex items-center gap-basalt-space-sm pt-0.5">
							<Badge tone={helperReachable ? 'success' : 'neutral'} dot>
								{helperReachable ? 'macOS 音频桥已就绪' : 'Daemon 托管就绪'}
							</Badge>
							<Code>{helperReachable ? '16kHz 双轨 PCM' : '支持回放注入与重连'}</Code>
						</div>
					</LayerCard>
				</div>

				<DialogFooter>
					<DialogClose asChild>
						<Button variant="outline">取消</Button>
					</DialogClose>
					<Button
						icon={<Radio />}
						loading={loading}
						onClick={() =>
							void onStart({
								title,
								scene,
								mode,
								seriesId: seriesId || undefined,
								tagIds,
								parentMeetingId: parentMeetingId || undefined,
								agenda,
								translationEnabled: translate,
							})
						}
					>
						开始录制
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
