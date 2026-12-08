import {
	Button,
	Checkbox,
	Combobox,
	Glass,
	Input,
	Modal,
	SearchField,
	SegmentedControl,
	Switch,
	Toolbar,
	ToolbarTitle,
} from 'glisse'
import { ArrowRight, AudioLines, Check, Layers, Pencil, Plus, Radio, X } from 'lucide-react'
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
import { Chip, FieldSelect, Meter, Panel, SeriesPicker, TagPicker } from '../components/ui.tsx'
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
			<mark className="hit">{text.slice(index, index + query.length)}</mark>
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
		<div className="meetings">
			<Toolbar
				aria-label="会议库"
				className="page-bar"
				items={[
					<ToolbarTitle
						key="t"
						title="会议库"
						subtitle={`${meetings.length} 场 · roso.sqlite FTS5`}
					/>,
					'spacer',
					<SearchField
						key="s"
						aria-label="跨会议检索"
						placeholder="搜索全部会议的转录与纪要"
						className="bar-search"
						value={query}
						onValueChange={setQuery}
						trailing={<kbd>/</kbd>}
					/>,
					<fieldset key="tags" className="tag-filter-bar" aria-label="按标签筛选">
						<button
							type="button"
							className={`tag-filter-chip ${selectedTagId === null ? 'active' : ''}`}
							aria-pressed={selectedTagId === null}
							onClick={() => onSelectTag(null)}
						>
							全部
						</button>
						{tags.map((tag) => {
							const active = selectedTagId === tag.id
							return (
								<button
									key={tag.id}
									type="button"
									className={`tag-pill tag-filter-chip ${active ? 'active' : ''}`}
									data-color={tag.color}
									aria-pressed={active}
									onClick={() => onSelectTag(active ? null : tag.id)}
								>
									<span className="tag-dot" aria-hidden="true" />
									<span>{tag.name}</span>
								</button>
							)
						})}
					</fieldset>,
					<Button key="n" variant="filled" icon={<Plus />} onClick={() => openNewModal()}>
						新建会议
					</Button>,
				]}
			/>

			<div className="meetings-grid">
				<Panel className="list-panel">
					<div className="scroll meeting-list">
						{meetings.length === 0 ? (
							<div className="list-empty">
								<p>还没有会议记录 · 点击右上角「新建会议」开启第一场双轨录制</p>
							</div>
						) : days.length === 0 ? (
							<p className="list-empty">
								{selectedTagId ? `该标签下暂无匹配会议` : `没有匹配「${query}」的会议`}
							</p>
						) : null}
						{days.map((day) => (
							<section key={day}>
								<h3 className="day">{day}</h3>
								{visible
									.filter((m) => formatDayGroup(m.createdAt) === day)
									.map((meeting) => (
										<div
											key={meeting.id}
											className={`meeting-row ${meeting.id === active?.id ? 'active' : ''} ${selected.includes(meeting.id) ? 'picked' : ''}`}
										>
											<Checkbox
												aria-label={`选择 ${meeting.title}`}
												checked={selected.includes(meeting.id)}
												onCheckedChange={() => toggleSelect(meeting.id)}
											/>
											<button
												type="button"
												className="meeting-main"
												onClick={() => void onSelectMeeting(meeting.id)}
											>
												<span className="meeting-time mono">
													{formatClockHm(meeting.createdAt)}
												</span>
												<span className="meeting-text">
													<b>{highlight(meeting.title, query)}</b>
													<small>{highlight(meeting.snippet, query)}</small>
													{meeting.seriesName || meeting.tagIds.length > 0 ? (
														<span className="meeting-badges">
															{meeting.seriesName ? (
																<span className="series-badge">
																	<Layers strokeWidth={1.75} />
																	{meeting.seriesName}
																</span>
															) : null}
															{meeting.tagIds.map((tid) => {
																const tag = tagById.get(tid)
																if (!tag) return null
																return (
																	<span
																		key={tag.id}
																		className="tag-pill mini active"
																		data-color={tag.color}
																	>
																		<span className="tag-dot" aria-hidden="true" />
																		<span>{tag.name}</span>
																	</span>
																)
															})}
														</span>
													) : null}
												</span>
												<span className="meeting-side">
													{meeting.status === 'live' || meeting.status === 'paused' ? (
														<Chip tone="rec">
															<span className="rec-dot" />
															{meeting.status === 'paused' ? '已暂停' : '录制中'}
														</Chip>
													) : (
														<span className="mono dim">
															{formatDurationClock(meeting.durationSec)}
														</span>
													)}
													<span className="scene">{meeting.scene}</span>
												</span>
											</button>
										</div>
									))}
							</section>
						))}
					</div>
				</Panel>

				{active ? (
					<Panel
						className="detail-panel"
						title={
							editingTitleId === active.id ? (
								<form
									className="title-edit-form compact"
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
										onValueChange={setTitleDraft}
										onKeyDown={(event) => {
											if (event.key === 'Escape') setEditingTitleId(null)
										}}
									/>
									<Button
										size="sm"
										variant="filled"
										icon={<Check />}
										aria-label="保存标题"
										type="submit"
										disabled={!titleDraft.trim()}
									/>
									<Button
										size="sm"
										icon={<X />}
										aria-label="取消编辑标题"
										onClick={() => setEditingTitleId(null)}
									/>
								</form>
							) : (
								active.title
							)
						}
						meta={
							editingTitleId === active.id
								? undefined
								: `${formatClockHm(active.createdAt)} · ${active.scene} · ${active.mode === 'dual' ? '双轨' : '纯麦'} · ${active.languages}`
						}
						actions={
							active.status === 'completed' && editingTitleId !== active.id ? (
								<Button
									size="sm"
									icon={<Pencil />}
									aria-label="修改会议标题"
									onClick={() => {
										setTitleDraft(active.title)
										setEditingTitleId(active.id)
									}}
								/>
							) : undefined
						}
					>
						<div className="scroll detail">
							<div className="detail-meta-controls">
								<div className="detail-meta-row">
									<span className="eyebrow">系列</span>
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
								</div>
								<div className="detail-meta-row">
									<span className="eyebrow">标签</span>
									<TagPicker
										tags={tags}
										selectedIds={active.tagIds}
										onChange={(nextTagIds) =>
											void onUpdateMeetingMeta(active.id, { tagIds: nextTagIds })
										}
									/>
								</div>
							</div>
							{active.parentTitle ? (
								<p className="parent-link">
									<Layers strokeWidth={1.75} />
									关联前序会议 <b>{active.parentTitle}</b>
								</p>
							) : null}
							<h3 className="eyebrow">总览</h3>
							<p className="detail-lede">
								{active.overview || active.agenda || '尚未生成会后总览，进入现场或复盘查看详情。'}
							</p>
							<h3 className="eyebrow">关键决策</h3>
							<ol className="decisions">
								{active.decisions.length === 0 ? (
									<li className="dim">暂无已归档决策</li>
								) : (
									active.decisions.map((decision) => <li key={decision}>{decision}</li>)
								)}
							</ol>
							<h3 className="eyebrow">文件 ({active.dirName})</h3>
							<ul className="file-tree mono">
								<li>meta.json · context.md</li>
								<li>transcript.md</li>
								<li>workspace.md</li>
								{active.status === 'completed' ? <li>notes.md</li> : null}
								<li>audio/ mic.wav{active.mode === 'dual' ? ' · remote.wav' : ''}</li>
								{active.artifactCount > 0 ? (
									<li>artifacts/ {active.artifactCount} 个产物</li>
								) : null}
							</ul>
						</div>
						<footer className="detail-foot">
							{active.status === 'live' || active.status === 'paused' ? (
								<Button
									variant="filled"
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
									<Button onClick={() => openNewModal(active.id)}>新建关联会议</Button>
									<Button
										variant="filled"
										icon={<ArrowRight />}
										onClick={() => void onSelectMeeting(active.id, 'review')}
									>
										打开复盘
									</Button>
								</>
							)}
						</footer>
					</Panel>
				) : null}
			</div>

			{selected.length > 0 ? (
				<Glass variant="regular" className="select-bar">
					<span className="select-count">
						已选 <b>{selected.length}</b> 场会议
					</span>
					<span className="select-hint">跨会议插件 · scope: workspace</span>
					<Button variant="filled" onClick={() => setRunningPlugin('pptx-deck')}>
						生成汇报 PPTX
					</Button>
					<Button onClick={() => setRunningPlugin('weekly-report')}>汇总待办</Button>
					<Button icon={<X />} aria-label="清除选择" onClick={() => setSelected([])} />
				</Glass>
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
		<Modal open={open} onOpenChange={onOpenChange} size="md" className="new-modal">
			<Modal.Header>
				<Modal.Title>新建会议</Modal.Title>
				<Modal.Close />
			</Modal.Header>
			<Modal.Body>
				<div className="form">
					<div className="form-row">
						<span className="label">标题</span>
						<Input
							aria-label="标题"
							placeholder={`默认 ${defaultTitlePreview} · 会中 Roso 自动更新`}
							value={title}
							onValueChange={setTitle}
						/>
					</div>
					<div className="form-row">
						<span className="label">场景模板</span>
						<FieldSelect
							aria-label="场景模板"
							value={scene}
							onValueChange={(v) => setScene(v as MeetingScene)}
							items={MEETING_SCENES.map((s) => ({ value: s, label: s }))}
						/>
					</div>
					{onCreateSeries ? (
						<div className="form-row">
							<span className="label">所属系列</span>
							<SeriesPicker
								aria-label="所属系列"
								value={seriesId || undefined}
								series={series}
								onChange={(next) => setSeriesId(next ?? '')}
								onCreateSeries={onCreateSeries}
							/>
						</div>
					) : null}
					{tags.length > 0 ? (
						<div className="form-row top">
							<span className="label">标签</span>
							<TagPicker tags={tags} selectedIds={tagIds} onChange={setTagIds} />
						</div>
					) : null}
					<div className="form-row">
						<span className="label">关联前序</span>
						<Combobox
							aria-label="关联前序会议"
							placeholder="可选 · parentMeetingId"
							value={parentMeetingId || null}
							onValueChange={(v) => setParentMeetingId(v ?? '')}
							items={meetings.map((m) => ({ value: m.id, label: m.title }))}
						/>
					</div>
					<div className="form-row">
						<span className="label">收音</span>
						<SegmentedControl
							aria-label="收音模式"
							value={mode}
							onValueChange={(v) => setMode(v as RecordingMode)}
							items={[
								{ value: 'dual', label: '双轨' },
								{ value: 'mic', label: '纯麦' },
							]}
						/>
					</div>
					<div className="form-row">
						<span className="label">实时翻译</span>
						<span className="inline">
							<Switch aria-label="实时翻译" checked={translate} onCheckedChange={setTranslate} />
							<span className="dim">
								{translate ? '远端 → 中文 · 同语种自动跳过' : '默认关闭，会中可随时开启'}
							</span>
						</span>
					</div>
					<label className="form-row top">
						<span className="label">议程</span>
						<textarea
							aria-label="议程"
							className="agenda"
							rows={4}
							placeholder="可选 · 填写会前议程或背景要点"
							value={agenda}
							onChange={(e) => setAgenda(e.target.value)}
						/>
					</label>
					<div className="preflight">
						<span>
							<AudioLines strokeWidth={1.75} />
							麦克风 · 默认输入设备 <Meter active label="麦克风电平" />
						</span>
						{mode === 'dual' ? (
							<span>
								<AudioLines strokeWidth={1.75} />
								系统音频 · ScreenCaptureKit <Meter active label="系统音频电平" />
							</span>
						) : null}
						<span>
							<span className={`status-dot ${helperReachable ? 'ok' : ''}`} />
							{helperReachable
								? 'macOS 音频桥已就绪 · 16kHz 双轨 PCM'
								: 'Daemon 托管就绪 · 支持回放注入与音频桥自动重连'}
						</span>
					</div>
				</div>
			</Modal.Body>
			<Modal.Footer>
				<Modal.Close>取消</Modal.Close>
				<Button
					variant="filled"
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
			</Modal.Footer>
		</Modal>
	)
}
