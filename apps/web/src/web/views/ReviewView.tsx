import {
	Button,
	Checkbox,
	Glass,
	Input,
	Menu,
	SegmentedControl,
	Slider,
	Toolbar,
	ToolbarTitle,
} from 'glisse'
import {
	BookPlus,
	Check,
	Mail,
	MessageSquarePlus,
	MoreHorizontal,
	Pause,
	Pencil,
	Play,
	Plus,
	Presentation,
	X,
} from 'lucide-react'
import { useRef, useState } from 'react'
import type {
	AudioTrack,
	MeetingDetail,
	MeetingSeries,
	MeetingSummary,
	PluginRunRecord,
	PluginScope,
	UserAnnotation,
	WorkspaceTag,
} from '../../shared/types.ts'
import { PluginResultsList, PluginRunModal } from '../components/PluginWidgets.tsx'
import {
	Chip,
	NoteComposer,
	Panel,
	SeriesPicker,
	speakerTone,
	TagPicker,
	useSelectionComposer,
} from '../components/ui.tsx'
import { EntitiesSection } from '../components/WorkspaceDoc.tsx'
import { type AppViewTab, formatDurationClock } from '../viewmodels/sessionState.ts'
import type { CreateMeetingFormInput } from '../viewmodels/useMeetingSessionViewModel.ts'
import { NewMeetingModal } from './MeetingsView.tsx'

function parseStampSeconds(stamp: string): number {
	const parts = stamp.split(':').map((n) => Number.parseInt(n, 10) || 0)
	if (parts.length === 3) {
		return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0)
	}
	return (parts[0] ?? 0) * 60 + (parts[1] ?? 0)
}

export function ReviewView({
	meeting,
	meetings,
	tags,
	series,
	liveRuns,
	helperReachable,
	busyAction,
	onToggleAction,
	onSubmitAnnotation,
	onRenameMeeting,
	onUpdateMeetingMeta,
	onCreateSeries,
	onRunPlugin,
	onReveal,
	onCreateFollowUp,
	onOpenView,
	notify,
}: {
	meeting: MeetingDetail | null
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	liveRuns: PluginRunRecord[]
	helperReachable: boolean
	busyAction: boolean
	onToggleAction: (meetingId: string, actionId: string) => Promise<void>
	onSubmitAnnotation: (input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}) => Promise<unknown>
	onRenameMeeting: (meetingId: string, title: string) => Promise<MeetingDetail>
	onUpdateMeetingMeta: (
		meetingId: string,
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
	onCreateFollowUp: (input: CreateMeetingFormInput) => Promise<MeetingDetail>
	onOpenView: (view: AppViewTab) => void
	notify: (text: string) => void
}) {
	const [tab, setTab] = useState<'notes' | 'transcript' | 'artifacts'>('notes')
	const [position, setPosition] = useState(0)
	const [playing, setPlaying] = useState(false)
	const [audioTrack, setAudioTrack] = useState<AudioTrack>('mic')
	const [runningPlugin, setRunningPlugin] = useState<'pptx-deck' | 'weekly-report' | null>(null)
	const [creatingFollowUp, setCreatingFollowUp] = useState(false)
	const [editingTitleForId, setEditingTitleForId] = useState<string | null>(null)
	const [titleDraft, setTitleDraft] = useState('')
	const audioRef = useRef<HTMLAudioElement>(null)
	const composer = useSelectionComposer('notes')

	if (!meeting) {
		return (
			<div className="stage-empty">
				<Glass variant="regular" className="empty-card">
					<h2>尚未选择要复盘的会议</h2>
					<p>从会议库选择任意已完成会议，即可对照双轨录音阅读纪要并运行 PPTX 等后处理插件。</p>
					<Button variant="filled" icon={<Plus />} onClick={() => onOpenView('meetings')}>
						打开会议库
					</Button>
				</Glass>
			</div>
		)
	}

	const durationMax = Math.max(1, meeting.durationSec)
	const chapters =
		meeting.notes.chapters.length > 0 ? meeting.notes.chapters : [{ at: 0, label: '会议纪要总览' }]
	const activeChapter = [...chapters].reverse().find((c) => c.at <= position) ?? chapters[0]
	const revisingNotes = meeting.annotations.filter(
		(a) => a.scope === 'notes' && a.status !== 'applied',
	)
	const succeededRuns = meeting.pluginRuns.filter((r) => r.status === 'succeeded')
	const noteSuggestions = succeededRuns
		.flatMap((r) => r.results)
		.filter((res) => res.kind === 'note-suggestion')

	const seekTo = (sec: number) => {
		const clamped = Math.max(0, Math.min(durationMax, Math.floor(sec)))
		setPosition(clamped)
		if (audioRef.current) {
			audioRef.current.currentTime = clamped
		}
	}

	const togglePlay = () => {
		const el = audioRef.current
		if (!el) return
		if (playing) {
			el.pause()
			setPlaying(false)
		} else {
			void el.play().then(
				() => setPlaying(true),
				() => notify('当前会议暂无可播放音频轨'),
			)
		}
	}

	const submitNote = async (note: string) => {
		if (!composer.target) return
		const { targetId, quote } = composer.target
		composer.close()
		await onSubmitAnnotation({
			meetingId: meeting.id,
			scope: 'notes',
			targetId,
			quote,
			note,
		})
		notify('已提交 AI 精修 notes.md')
	}

	const activeTrackToPlay: AudioTrack =
		audioTrack === 'remote' && meeting.hasAudio.remote ? 'remote' : 'mic'

	return (
		<div className="review">
			<Toolbar
				aria-label="复盘"
				className="page-bar"
				items={[
					meeting.status === 'completed' ? (
						editingTitleForId === meeting.id ? (
							<form
								key="t"
								className="title-edit-form"
								onSubmit={(event) => {
									event.preventDefault()
									const clean = titleDraft.trim()
									if (!clean) return
									void onRenameMeeting(meeting.id, clean).then(() => {
										setEditingTitleForId(null)
										notify('会议标题已更新')
									})
								}}
							>
								<Input
									aria-label="编辑会议标题"
									value={titleDraft}
									onValueChange={setTitleDraft}
									onKeyDown={(event) => {
										if (event.key === 'Escape') {
											setEditingTitleForId(null)
											setTitleDraft(meeting.title)
										}
									}}
								/>
								<Button
									variant="filled"
									icon={<Check />}
									aria-label="保存标题"
									type="submit"
									disabled={!titleDraft.trim()}
								/>
								<Button
									icon={<X />}
									aria-label="取消编辑标题"
									onClick={() => {
										setEditingTitleForId(null)
										setTitleDraft(meeting.title)
									}}
								/>
							</form>
						) : (
							<div key="t" className="editable-title">
								<button
									type="button"
									className="editable-title-btn"
									aria-label="修改会议标题"
									title="点击修改会议标题"
									onClick={() => {
										setTitleDraft(meeting.title)
										setEditingTitleForId(meeting.id)
									}}
								>
									<span className="editable-title-text">{meeting.title}</span>
									<Pencil strokeWidth={1.75} />
								</button>
								<span className="editable-title-sub">
									{`${new Date(meeting.createdAt).toLocaleDateString('zh-CN')} · ${meeting.scene} · 已完成`}
								</span>
							</div>
						)
					) : (
						<ToolbarTitle
							key="t"
							title={meeting.title}
							subtitle={`${new Date(meeting.createdAt).toLocaleDateString('zh-CN')} · ${meeting.scene} · 进行中`}
						/>
					),
					'spacer',
					<SegmentedControl
						key="tab"
						aria-label="视图"
						value={tab}
						onValueChange={(v) => setTab(v as 'notes' | 'transcript' | 'artifacts')}
						items={[
							{ value: 'notes', label: '纪要' },
							{ value: 'transcript', label: '逐字稿' },
							{
								value: 'artifacts',
								label: succeededRuns.length > 0 ? `产物 · ${succeededRuns.length}` : '产物',
							},
						]}
					/>,
					<Button
						key="ppt"
						variant="filled"
						icon={<Presentation />}
						onClick={() => setRunningPlugin('pptx-deck')}
					>
						生成 PPTX
					</Button>,
					<Menu
						key="more"
						aria-label="更多插件"
						align="end"
						icon={<MoreHorizontal />}
						items={[
							{
								label: '生成跟进邮件',
								icon: <Mail />,
								onSelect: () => setRunningPlugin('weekly-report'),
							},
							'separator',
							{
								label: '新建关联会议',
								icon: <BookPlus />,
								onSelect: () => setCreatingFollowUp(true),
							},
						]}
					/>,
				]}
			/>

			<div className="review-grid">
				<Panel className="reading-panel">
					{tab === 'notes' ? (
						<div className="scroll reading" role="document" onMouseUp={composer.onMouseUp}>
							<article className="notes-doc">
								<p className="file-label mono">notes.md · 终版 · 选中文字可让 AI 继续精修</p>
								<section className="block" data-target="notes:summary">
									<h3 className="eyebrow">总览</h3>
									<p className="detail-lede">
										{meeting.notes.overview || meeting.overview || '暂无会后总览'}
									</p>
									<button
										type="button"
										className="block-note"
										aria-label="批注纪要"
										onClick={(e) =>
											composer.openFor(
												{
													scope: 'notes',
													targetId: 'summary',
													quote: (meeting.notes.overview || meeting.title).slice(0, 60),
												},
												e.currentTarget,
											)
										}
									>
										<MessageSquarePlus strokeWidth={1.75} />
									</button>
								</section>

								{(meeting.workspace.entities?.length ?? 0) > 0 ? (
									<EntitiesSection
										entities={meeting.workspace.entities ?? []}
										focus={null}
										onNote={(targetId, quote, element) =>
											composer.openFor({ scope: 'notes', targetId, quote }, element)
										}
									/>
								) : null}

								<section data-target="notes:summary">
									<h3 className="eyebrow">关键决策</h3>
									<ol className="decisions">
										{meeting.notes.decisions.length === 0 ? (
											<li className="dim">暂无记录的关键决策</li>
										) : (
											meeting.notes.decisions.map((item) => <li key={item}>{item}</li>)
										)}
									</ol>
								</section>

								{revisingNotes.map((ann) => (
									<p key={ann.id} className="revising-line">
										<Chip tone="accent">AI 修订中</Chip>
										{ann.note}
									</p>
								))}

								<section data-target="notes:actions">
									<h3 className="eyebrow">Action Items</h3>
									<ul className="actions">
										{meeting.notes.actions.length === 0 ? (
											<li className="dim">暂无待办项</li>
										) : (
											meeting.notes.actions.map((item) => (
												<li key={item.id} className={item.done ? 'done' : ''}>
													<div className="action-label">
														<Checkbox
															aria-label={item.text}
															checked={item.done}
															onCheckedChange={() => void onToggleAction(meeting.id, item.id)}
														/>
														<span>{item.text}</span>
													</div>
													{item.owner ? <span className="owner">@{item.owner}</span> : null}
												</li>
											))
										)}
									</ul>
								</section>

								{meeting.notes.risks.length > 0 ? (
									<section data-target="notes:risks">
										<h3 className="eyebrow">风险与待确认</h3>
										<ul className="doc-list bullet">
											{meeting.notes.risks.map((item) => (
												<li key={item}>
													<span>{item}</span>
												</li>
											))}
										</ul>
									</section>
								) : null}
							</article>
						</div>
					) : null}

					{tab === 'transcript' ? (
						<div
							className="scroll reading transcript"
							role="document"
							onMouseUp={composer.onMouseUp}
						>
							{meeting.turns.length === 0 ? (
								<p className="list-empty">本场会议没有转录片段</p>
							) : (
								meeting.turns.map((turn) => (
									<article
										key={turn.id}
										className={`turn ${speakerTone(turn.track, turn.speaker)}`}
										data-target={`transcript:${turn.id}`}
									>
										<header>
											<span className="speaker">{turn.speaker}</span>
											<button
												type="button"
												className="seek mono"
												onClick={() => seekTo(parseStampSeconds(turn.at))}
											>
												{turn.at}
											</button>
										</header>
										<p>{turn.text}</p>
										{turn.translation ? <p className="translation">{turn.translation}</p> : null}
									</article>
								))
							)}
						</div>
					) : null}

					{tab === 'artifacts' ? (
						<div className="scroll reading">
							<div className="artifacts">
								{succeededRuns.length === 0 ? (
									<div className="rail-empty">
										<Presentation strokeWidth={1.5} />
										<h3>尚未生成会后产物</h3>
										<p>点击右上角「生成 PPTX」或菜单中的「生成跟进邮件」，由插件提炼交付物。</p>
										<Button
											variant="filled"
											icon={<Presentation />}
											onClick={() => setRunningPlugin('pptx-deck')}
										>
											生成本场 PPTX
										</Button>
									</div>
								) : (
									succeededRuns.map((run) => (
										<section key={run.runId}>
											<h3 className="eyebrow">
												{run.pluginId} · {run.commandId}
											</h3>
											<PluginResultsList
												results={run.results}
												notify={notify}
												onReveal={onReveal}
											/>
										</section>
									))
								)}
							</div>
						</div>
					) : null}
				</Panel>

				<div className="review-side">
					<Panel
						className="audio-panel"
						title="回听"
						meta={
							meeting.hasAudio.mic && meeting.hasAudio.remote
								? 'mic.wav · remote.wav'
								: meeting.hasAudio.mic
									? 'mic.wav'
									: '无录音文件'
						}
						actions={
							meeting.hasAudio.mic && meeting.hasAudio.remote ? (
								<SegmentedControl
									aria-label="音轨切换"
									size="sm"
									value={activeTrackToPlay}
									onValueChange={(v) => {
										setPlaying(false)
										setAudioTrack(v as AudioTrack)
									}}
									items={[
										{ value: 'mic', label: '我' },
										{ value: 'remote', label: '远端' },
									]}
								/>
							) : undefined
						}
					>
						{(meeting.hasAudio.mic || meeting.hasAudio.remote) && (
							// biome-ignore lint/a11y/useMediaCaption: transcripts are displayed directly alongside the player
							<audio
								ref={audioRef}
								preload="metadata"
								src={`/api/meetings/${encodeURIComponent(meeting.id)}/audio/${activeTrackToPlay}`}
								onTimeUpdate={(e) => setPosition(Math.floor(e.currentTarget.currentTime))}
								onEnded={() => setPlaying(false)}
							/>
						)}
						<div className="player">
							<Button
								variant="filled"
								icon={playing ? <Pause /> : <Play />}
								aria-label={playing ? '暂停' : '播放'}
								disabled={!meeting.hasAudio.mic && !meeting.hasAudio.remote}
								onClick={togglePlay}
							/>
							<div className="player-track">
								<div className="player-chapters" aria-hidden="true">
									{chapters.map((item) => (
										<i
											key={`${item.label}-${String(item.at)}`}
											style={{ left: `${Math.min(98, (item.at / durationMax) * 100)}%` }}
										/>
									))}
								</div>
								<Slider
									aria-label="播放进度"
									min={0}
									max={durationMax}
									value={Math.min(position, durationMax)}
									onValueChange={seekTo}
								/>
								<div className="player-time mono">
									<span>{formatDurationClock(position)}</span>
									<span>{activeChapter?.label}</span>
									<span>{formatDurationClock(meeting.durationSec)}</span>
								</div>
							</div>
						</div>
						<ol className="chapters">
							{chapters.map((item) => (
								<li key={`${item.label}-${String(item.at)}`}>
									<button
										type="button"
										className={activeChapter?.label === item.label ? 'active' : ''}
										onClick={() => seekTo(item.at)}
									>
										<span className="mono">{formatDurationClock(item.at)}</span>
										{item.label}
									</button>
								</li>
							))}
						</ol>
					</Panel>

					<Panel className="meta-panel" title="系列与标签">
						<div className="review-meta-body">
							<div className="detail-meta-row">
								<span className="eyebrow">系列</span>
								<SeriesPicker
									size="sm"
									aria-label="复盘所属系列"
									value={meeting.seriesId}
									series={series}
									onCreateSeries={onCreateSeries}
									onChange={(nextSeriesId) =>
										void onUpdateMeetingMeta(meeting.id, { seriesId: nextSeriesId }).then(() =>
											notify(nextSeriesId ? '已关联到系列' : '已取消系列关联'),
										)
									}
								/>
							</div>
							<div className="detail-meta-row">
								<span className="eyebrow">标签</span>
								<TagPicker
									tags={tags}
									selectedIds={meeting.tagIds}
									onChange={(nextTagIds) =>
										void onUpdateMeetingMeta(meeting.id, { tagIds: nextTagIds })
									}
								/>
							</div>
						</div>
					</Panel>

					{noteSuggestions.map((sug, idx) => (
						<Panel
							key={`${sug.targetId}-${String(idx)}`}
							className="suggest-panel"
							title={sug.title}
							meta="note-suggestion"
						>
							<p className="suggest">{sug.suggestedNote}</p>
							<div className="suggest-actions">
								<Button
									size="sm"
									variant="filled"
									onClick={() =>
										void onSubmitAnnotation({
											meetingId: meeting.id,
											scope: 'notes',
											targetId: sug.targetId,
											quote: sug.title,
											note: sug.suggestedNote,
										}).then(() => notify('已交由 AI 执行修订建议'))
									}
								>
									交由 AI 修改
								</Button>
							</div>
						</Panel>
					))}
				</div>
			</div>

			{composer.target ? (
				<NoteComposer
					target={composer.target}
					onSubmit={(note) => void submitNote(note)}
					onCancel={composer.close}
				/>
			) : null}

			<PluginRunModal
				open={runningPlugin !== null}
				onOpenChange={(open) => {
					if (!open) setRunningPlugin(null)
				}}
				scope="meeting"
				defaultPluginId={runningPlugin ?? 'pptx-deck'}
				meetingIds={[meeting.id]}
				meetingTitles={[meeting.title]}
				liveRuns={liveRuns}
				onRunPlugin={onRunPlugin}
				onReveal={onReveal}
				notify={notify}
				onDone={() => setTab('artifacts')}
			/>

			<NewMeetingModal
				open={creatingFollowUp}
				onOpenChange={setCreatingFollowUp}
				meetings={meetings}
				tags={tags}
				series={series}
				onCreateSeries={onCreateSeries}
				presetParentId={meeting.id}
				helperReachable={helperReachable}
				loading={busyAction}
				onStart={async (form) => {
					const started = await onCreateFollowUp(form)
					setCreatingFollowUp(false)
					notify(`已开启关联会议 · ${started.title}`)
				}}
			/>
		</div>
	)
}
