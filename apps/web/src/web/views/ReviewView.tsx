import {
	Badge,
	Button,
	Checkbox,
	DescriptionList,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Input,
	LayerCard,
	SegmentControl,
	Separator,
	Text,
	toast,
} from '@nocoo/basalt'
import { Code } from '@nocoo/basalt/components/code'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import { Slider } from '@nocoo/basalt/components/slider'
import {
	BookPlus,
	Check,
	Clapperboard,
	Mail,
	MessageSquarePlus,
	Mic,
	MoreHorizontal,
	Pause,
	Pencil,
	Play,
	Plus,
	Presentation,
	X,
} from '@nocoo/basalt/icons'
import { useEffect, useRef, useState } from 'react'
import { getSceneTemplate } from '../../shared/sceneTemplates.ts'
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
	buildSpeakerOrderMap,
	NoteComposer,
	ParalinguisticBadge,
	SeriesPicker,
	speakerTone,
	TagPicker,
	useSelectionComposer,
} from '../components/ui.tsx'
import { EntitiesSection } from '../components/WorkspaceDoc.tsx'
import { type AppViewTab, formatDurationClock } from '../viewmodels/sessionState.ts'
import type { CreateMeetingFormInput } from '../viewmodels/useMeetingSessionViewModel.ts'
import { NewMeetingModal } from './MeetingsView.tsx'

export function ReviewView({
	meeting,
	meetings,
	tags,
	series,
	liveRuns,
	helperReachable,
	sttConfigured = true,
	busyAction,
	onToggleAction,
	onSubmitAnnotation,
	onRenameMeeting,
	onUpdateMeetingMeta,
	onCreateSeries,
	onRunPlugin,
	onReveal,
	onCreateFollowUp,
	onResumeMeeting,
	onOpenView,
	notify,
}: {
	meeting: MeetingDetail | null
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	liveRuns: PluginRunRecord[]
	helperReachable: boolean
	sttConfigured?: boolean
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
	onResumeMeeting: (meetingId: string) => Promise<MeetingDetail>
	onOpenView: (view: AppViewTab) => void
	notify: (text: string) => void
}) {
	const [tab, setTab] = useState<'notes' | 'transcript' | 'artifacts'>('notes')
	const [position, setPosition] = useState(0)
	const [playing, setPlaying] = useState(false)
	const [audioTrack, setAudioTrack] = useState<AudioTrack>('mic')
	const [audioDurationSec, setAudioDurationSec] = useState<number | null>(null)
	const [runningPlugin, setRunningPlugin] = useState<'pptx-deck' | 'weekly-report' | null>(null)
	const [creatingFollowUp, setCreatingFollowUp] = useState(false)
	const [editingTitleForId, setEditingTitleForId] = useState<string | null>(null)
	const [titleDraft, setTitleDraft] = useState('')
	const audioRef = useRef<HTMLAudioElement>(null)
	const composer = useSelectionComposer('notes')

	useEffect(() => {
		setAudioDurationSec(null)
		setPosition(0)
		setPlaying(false)
	}, [meeting?.id, audioTrack])

	if (!meeting) {
		return (
			<div className="flex flex-col gap-basalt-layout md:min-h-0 md:flex-1">
				<PageHeader title="会后复盘" description="音文同步回听 · 划选批注精修 · 插件交付物" />
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={<Clapperboard />}
						title="尚未选择要复盘的会议"
						description="从会议库选择任意已完成会议，即可对照双轨录音阅读纪要并运行 PPTX 等后处理插件。"
						action={
							<Button icon={<Plus />} onClick={() => onOpenView('meetings')}>
								打开会议库
							</Button>
						}
					/>
				</LayerCard>
			</div>
		)
	}

	const durationMax = Math.max(1, audioDurationSec ?? meeting.durationSec)
	const chapters =
		meeting.notes.chapters.length > 0 ? meeting.notes.chapters : [{ at: 0, label: '会议纪要总览' }]
	const activeChapter = [...chapters].reverse().find((c) => c.at <= position) ?? chapters[0]
	const revisingNotes = meeting.annotations.filter(
		(a) => a.scope === 'notes' && a.status !== 'applied',
	)
	const succeededRuns = meeting.pluginRuns.filter((r) => r.status === 'succeeded')
	const speakerOrderMap = buildSpeakerOrderMap(meeting.turns)
	const noteSuggestions = succeededRuns
		.flatMap((r) => r.results)
		.filter((res) => res.kind === 'note-suggestion')

	const seekTo = (sec: number) => {
		const clamped = Math.max(0, Math.min(durationMax, sec))
		setPosition(Math.floor(clamped))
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
	const template = getSceneTemplate(meeting.scene)
	const showActionsSection = template.showActions || meeting.notes.actions.length > 0

	return (
		<div className="flex flex-col gap-basalt-layout md:min-h-0 md:flex-1">
			<PageHeader
				title={
					meeting.status === 'completed' ? (
						editingTitleForId === meeting.id ? (
							<form
								className="flex flex-wrap items-center gap-basalt-space-xs"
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
									className="min-w-56 max-w-md"
									onChange={(e) => setTitleDraft(e.target.value)}
									onKeyDown={(event) => {
										if (event.key === 'Escape') {
											setEditingTitleForId(null)
											setTitleDraft(meeting.title)
										}
									}}
								/>
								<Button
									size="icon"
									icon={<Check />}
									aria-label="保存标题"
									type="submit"
									disabled={!titleDraft.trim()}
								/>
								<Button
									size="icon"
									variant="outline"
									icon={<X />}
									aria-label="取消编辑标题"
									onClick={() => {
										setEditingTitleForId(null)
										setTitleDraft(meeting.title)
									}}
								/>
							</form>
						) : (
							<span className="inline-flex flex-wrap items-center gap-basalt-space-sm">
								<span className="break-words">{meeting.title}</span>
								<Button
									variant="ghost"
									size="icon-sm"
									icon={<Pencil />}
									aria-label="修改会议标题"
									title="点击修改会议标题"
									onClick={() => {
										setTitleDraft(meeting.title)
										setEditingTitleForId(meeting.id)
									}}
								/>
							</span>
						)
					) : (
						meeting.title
					)
				}
				description={`${new Date(meeting.createdAt).toLocaleDateString('zh-CN')} · ${meeting.scene} · ${meeting.status === 'completed' ? '已完成' : '进行中'}`}
				actions={
					<>
						<SegmentControl
							aria-label="视图"
							value={tab}
							onValueChange={(v) => setTab(v as 'notes' | 'transcript' | 'artifacts')}
							options={[
								{ value: 'notes', label: '纪要' },
								{ value: 'transcript', label: '逐字稿' },
								{
									value: 'artifacts',
									label: succeededRuns.length > 0 ? `产物 · ${succeededRuns.length}` : '产物',
								},
							]}
						/>

						{meeting.status === 'completed' ? (
							<Button
								variant="outline"
								icon={<Mic />}
								className="shrink-0 whitespace-nowrap"
								disabled={busyAction || !sttConfigured}
								title={!sttConfigured ? '请先在设置中配置语音转录 Key' : '恢复并继续录制'}
								onClick={() =>
									void onResumeMeeting(meeting.id).then(
										() => notify('已恢复会议录制'),
										(err) => toast.danger(err instanceof Error ? err.message : '恢复录制失败'),
									)
								}
							>
								继续录制
							</Button>
						) : null}

						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="outline"
									size="icon"
									icon={<MoreHorizontal />}
									aria-label="更多插件"
								/>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuItem onSelect={() => setRunningPlugin('weekly-report')}>
									<Mail className="size-basalt-icon" />
									生成跟进邮件
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem onSelect={() => setCreatingFollowUp(true)}>
									<BookPlus className="size-basalt-icon" />
									新建关联会议
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>

						<Button
							icon={<Presentation />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => setRunningPlugin('pptx-deck')}
						>
							生成 PPTX
						</Button>
					</>
				}
			/>

			<div className="grid gap-basalt-layout md:min-h-0 md:flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(340px,360px)]">
				<LayerCard className="md:min-h-0">
					{tab === 'notes' ? (
						<LayerCard.Body
							className="space-y-basalt-layout md:min-h-0 md:flex-1 md:overflow-y-auto"
							role="document"
							onMouseUp={composer.onMouseUp}
						>
							<div className="flex items-center justify-between gap-basalt-space-sm">
								<Code>notes.md · 终版 · 选中文字可让 AI 继续精修</Code>
							</div>

							<section data-target="notes:summary">
								<SectionRule
									title={template.overviewTitle}
									actions={
										<Button
											variant="ghost"
											size="icon-sm"
											icon={<MessageSquarePlus />}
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
										/>
									}
								>
									<Text size="sm" className="leading-relaxed">
										{meeting.notes.overview || meeting.overview || '暂无会后总览'}
									</Text>
								</SectionRule>
							</section>

							<Separator />

							{(meeting.workspace.entities?.length ?? 0) > 0 ? (
								<EntitiesSection
									entities={meeting.workspace.entities ?? []}
									focus={null}
									title={template.entitiesTitle}
									onNote={(targetId, quote, element) =>
										composer.openFor({ scope: 'notes', targetId, quote }, element)
									}
								/>
							) : null}

							<section data-target="notes:summary">
								<SectionRule title={template.decisionsTitle}>
									<ol className="roso-decisions">
										{meeting.notes.decisions.length === 0 ? (
											<li className="roso-decision-empty">{template.decisionsEmpty}</li>
										) : (
											meeting.notes.decisions.map((item) => <li key={item}>{item}</li>)
										)}
									</ol>
								</SectionRule>
							</section>

							{revisingNotes.map((ann) => (
								<div key={ann.id} className="flex items-center gap-basalt-space-sm">
									<Badge tone="info">AI 修订中</Badge>
									<Text size="sm">{ann.note}</Text>
								</div>
							))}

							{showActionsSection ? (
								<section data-target="notes:actions">
									<SectionRule title={template.actionsTitle}>
										<ul className="space-y-basalt-space-sm text-basalt-sm leading-relaxed">
											{meeting.notes.actions.length === 0 ? (
												<li className="text-basalt-muted-foreground">{template.actionsEmpty}</li>
											) : (
												meeting.notes.actions.map((item) => (
													<li
														key={item.id}
														className="flex items-start justify-between gap-basalt-space-sm"
													>
														<div className="flex items-start gap-basalt-space-sm">
															<Checkbox
																aria-label={item.text}
																checked={item.done}
																onCheckedChange={() => void onToggleAction(meeting.id, item.id)}
															/>
															<span
																className={
																	item.done
																		? 'text-basalt-muted-foreground line-through'
																		: 'text-basalt-foreground'
																}
															>
																{item.text}
															</span>
														</div>
														{item.owner ? (
															<span className="shrink-0 text-basalt-xs text-basalt-muted-foreground">
																@{item.owner}
															</span>
														) : null}
													</li>
												))
											)}
										</ul>
									</SectionRule>
								</section>
							) : null}

							{meeting.notes.risks.length > 0 ? (
								<section data-target="notes:risks">
									<SectionRule title={template.risksTitle}>
										<ul className="list-disc space-y-basalt-space-xs pl-basalt-space-lg text-basalt-sm leading-relaxed">
											{meeting.notes.risks.map((item) => (
												<li key={item}>{item}</li>
											))}
										</ul>
									</SectionRule>
								</section>
							) : null}
						</LayerCard.Body>
					) : null}

					{tab === 'transcript' ? (
						<LayerCard.Body
							className={`flex flex-col md:min-h-0 md:flex-1 md:overflow-y-auto ${meeting.turns.length === 0 ? 'items-center justify-center' : ''}`}
							role="document"
							onMouseUp={composer.onMouseUp}
						>
							{meeting.turns.length === 0 ? (
								<Empty title="本场会议没有转录片段" size="sm" />
							) : (
								meeting.turns.map((turn) => {
									const tone = speakerTone(turn.track, turn.speaker, speakerOrderMap)
									return (
										<article
											key={turn.id}
											className={`roso-turn ${tone}`}
											data-target={`transcript:${turn.id}`}
										>
											<header className="roso-turn-head">
												<span className="roso-speaker">{turn.speaker}</span>
												<ParalinguisticBadge paralinguistics={turn.paralinguistics} />
												{turn.overlap ? (
													<Badge tone="warning" variant="soft">
														重叠插话
													</Badge>
												) : null}
												<Button
													size="sm"
													variant="ghost"
													className="ml-auto font-basalt-mono tabular-nums"
													onClick={() => seekTo(turn.startMs / 1000)}
												>
													{turn.at}
												</Button>
											</header>
											<div className="roso-turn-paragraphs">
												{turn.text.split(/\n{2,}/).map((para, pIdx) => (
													<p key={`${turn.id}-p-${String(pIdx)}`}>{para}</p>
												))}
											</div>
											{turn.translation ? (
												<Text size="sm" tone="muted" className="roso-translation">
													{turn.translation}
												</Text>
											) : null}
										</article>
									)
								})
							)}
						</LayerCard.Body>
					) : null}

					{tab === 'artifacts' ? (
						<LayerCard.Body
							className={`md:min-h-0 md:flex-1 md:overflow-y-auto ${succeededRuns.length === 0 ? 'flex items-center justify-center' : 'space-y-basalt-layout'}`}
						>
							{succeededRuns.length === 0 ? (
								<Empty
									icon={<Presentation />}
									title="尚未生成会后产物"
									description="点击右上角「生成 PPTX」或菜单中的「生成跟进邮件」，由插件提炼交付物。"
									action={
										<Button icon={<Presentation />} onClick={() => setRunningPlugin('pptx-deck')}>
											生成本场 PPTX
										</Button>
									}
								/>
							) : (
								succeededRuns.map((run) => (
									<SectionRule key={run.runId} title={`${run.pluginId} · ${run.commandId}`}>
										<PluginResultsList results={run.results} notify={notify} onReveal={onReveal} />
									</SectionRule>
								))
							)}
						</LayerCard.Body>
					) : null}
				</LayerCard>

				<div className="-m-2 flex min-w-0 flex-col gap-basalt-layout p-2 md:min-h-0 md:overflow-y-auto">
					<LayerCard>
						<LayerCard.Header>
							<div className="min-w-0 flex-1 space-y-basalt-space-xs">
								<LayerCard.Title>回听</LayerCard.Title>
								<LayerCard.Description className="truncate font-basalt-mono">
									{meeting.hasAudio.mic && meeting.hasAudio.remote
										? 'mic.wav · remote.wav'
										: meeting.hasAudio.mic
											? 'mic.wav'
											: '无录音文件'}
								</LayerCard.Description>
							</div>
							{meeting.hasAudio.mic && meeting.hasAudio.remote ? (
								<SegmentControl
									aria-label="音轨切换"
									className="shrink-0"
									value={activeTrackToPlay}
									onValueChange={(v) => {
										setPlaying(false)
										setAudioTrack(v as AudioTrack)
									}}
									options={[
										{ value: 'mic', label: '我' },
										{ value: 'remote', label: '远端' },
									]}
								/>
							) : null}
						</LayerCard.Header>
						<LayerCard.Body className="space-y-basalt-space-md">
							{(meeting.hasAudio.mic || meeting.hasAudio.remote) && (
								// biome-ignore lint/a11y/useMediaCaption: transcripts are displayed directly alongside the player
								<audio
									ref={audioRef}
									preload="metadata"
									src={`/api/meetings/${encodeURIComponent(meeting.id)}/audio/${activeTrackToPlay}`}
									onLoadedMetadata={(e) => {
										const d = e.currentTarget.duration
										if (Number.isFinite(d) && d > 0) {
											setAudioDurationSec(Math.round(d))
										}
									}}
									onTimeUpdate={(e) => setPosition(Math.floor(e.currentTarget.currentTime))}
									onEnded={() => setPlaying(false)}
								/>
							)}
							<div className="flex items-center gap-basalt-space-lg">
								<Button
									size="icon"
									className="shrink-0"
									icon={playing ? <Pause /> : <Play />}
									aria-label={playing ? '暂停' : '播放'}
									disabled={!meeting.hasAudio.mic && !meeting.hasAudio.remote}
									onClick={togglePlay}
								/>
								<div className="min-w-0 flex-1 space-y-basalt-space-xs">
									<div className="px-0.5 py-1.5">
										<Slider
											aria-label="播放进度"
											labels={['播放进度']}
											min={0}
											max={durationMax}
											value={[Math.min(position, durationMax)]}
											onValueChange={([sec]) => seekTo(sec ?? 0)}
										/>
									</div>
									<div className="flex items-center justify-between gap-basalt-space-sm font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
										<span className="shrink-0">{formatDurationClock(position)}</span>
										<span className="min-w-0 truncate">{activeChapter?.label}</span>
										<span className="shrink-0">{formatDurationClock(durationMax)}</span>
									</div>
								</div>
							</div>
							<ol className="space-y-basalt-space-xs">
								{chapters.map((item) => (
									<li key={`${item.label}-${String(item.at)}`}>
										<Button
											size="sm"
											variant="ghost"
											aria-pressed={activeChapter?.label === item.label}
											className="w-full justify-start"
											onClick={() => seekTo(item.at)}
										>
											<span className="font-basalt-mono tabular-nums text-basalt-muted-foreground">
												{formatDurationClock(item.at)}
											</span>
											<span className="truncate">{item.label}</span>
										</Button>
									</li>
								))}
							</ol>
						</LayerCard.Body>
					</LayerCard>

					<LayerCard>
						<LayerCard.Header>
							<LayerCard.Title>系列与标签</LayerCard.Title>
						</LayerCard.Header>
						<LayerCard.Body>
							<DescriptionList columns={1}>
								<DescriptionList.Item term="系列">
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
								</DescriptionList.Item>
								<DescriptionList.Item term="标签">
									<TagPicker
										tags={tags}
										selectedIds={meeting.tagIds}
										onChange={(nextTagIds) =>
											void onUpdateMeetingMeta(meeting.id, { tagIds: nextTagIds })
										}
									/>
								</DescriptionList.Item>
							</DescriptionList>
						</LayerCard.Body>
					</LayerCard>

					{noteSuggestions.map((sug, idx) => (
						<LayerCard key={`${sug.targetId}-${String(idx)}`}>
							<LayerCard.Header>
								<div className="min-w-0 space-y-basalt-space-xs">
									<LayerCard.Title>{sug.title}</LayerCard.Title>
									<LayerCard.Description>note-suggestion</LayerCard.Description>
								</div>
							</LayerCard.Header>
							<LayerCard.Body className="space-y-basalt-space-md">
								<Text size="sm">{sug.suggestedNote}</Text>
								<Button
									size="sm"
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
							</LayerCard.Body>
						</LayerCard>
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
				sttConfigured={sttConfigured}
				onOpenSettings={() => {
					setCreatingFollowUp(false)
					onOpenView('settings')
				}}
				loading={busyAction}
				notify={notify}
				onStart={async (form) => {
					const started = await onCreateFollowUp(form)
					setCreatingFollowUp(false)
					notify(`已开启关联会议 · ${started.title}`)
				}}
			/>
		</div>
	)
}
