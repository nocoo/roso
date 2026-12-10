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
import { getSceneLabel, getSceneTemplate } from '../../shared/sceneTemplates.ts'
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
import { useI18n } from '../i18n.tsx'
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
	const { locale, t } = useI18n()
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
				<PageHeader
					title={t('会后复盘', 'Review')}
					description={t(
						'音文同步回听 · 划选批注精修 · 插件交付物',
						'Synced audio playback · AI note refinement · Plugin artifacts',
					)}
				/>
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={<Clapperboard />}
						title={t('尚未选择要复盘的会议', 'No meeting selected')}
						description={t(
							'从会议库选择任意已完成会议，即可对照双轨录音阅读纪要并运行 PPTX 等后处理插件。',
							'Pick any completed meeting from Meetings to replay audio, refine notes, and run plugins.',
						)}
						action={
							<Button icon={<Plus />} onClick={() => onOpenView('meetings')}>
								{t('打开会议库', 'Open Meetings')}
							</Button>
						}
					/>
				</LayerCard>
			</div>
		)
	}

	const durationMax = Math.max(1, audioDurationSec ?? meeting.durationSec)
	const chapters =
		meeting.notes.chapters.length > 0
			? meeting.notes.chapters
			: [{ at: 0, label: t('会议纪要总览', 'Meeting Overview') }]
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
				() => notify(t('当前会议暂无可播放音频轨', 'No playable audio track for this meeting')),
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
		notify(t('已提交 AI 精修 notes.md', 'Submitted note for AI revision'))
	}

	const activeTrackToPlay: AudioTrack =
		audioTrack === 'remote' && meeting.hasAudio.remote ? 'remote' : 'mic'
	const template = getSceneTemplate(meeting.scene, locale)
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
										notify(t('会议标题已更新', 'Meeting title updated'))
									})
								}}
							>
								<Input
									aria-label={t('编辑会议标题', 'Edit meeting title')}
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
									aria-label={t('保存标题', 'Save title')}
									type="submit"
									disabled={!titleDraft.trim()}
								/>
								<Button
									size="icon"
									variant="outline"
									icon={<X />}
									aria-label={t('取消编辑标题', 'Cancel edit')}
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
									aria-label={t('修改会议标题', 'Rename meeting')}
									title={t('点击修改会议标题', 'Rename meeting')}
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
				description={`${new Date(meeting.createdAt).toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN')} · ${getSceneLabel(meeting.scene, locale)} · ${meeting.status === 'completed' ? t('已完成', 'Completed') : t('进行中', 'Active')}`}
				actions={
					<>
						<SegmentControl
							aria-label={t('视图', 'View')}
							value={tab}
							onValueChange={(v) => setTab(v as 'notes' | 'transcript' | 'artifacts')}
							options={[
								{ value: 'notes', label: t('纪要', 'Notes') },
								{ value: 'transcript', label: t('逐字稿', 'Transcript') },
								{
									value: 'artifacts',
									label:
										succeededRuns.length > 0
											? `${t('产物', 'Artifacts')} · ${succeededRuns.length}`
											: t('产物', 'Artifacts'),
								},
							]}
						/>

						{meeting.status === 'completed' ? (
							<Button
								variant="outline"
								icon={<Mic />}
								className="shrink-0 whitespace-nowrap"
								disabled={busyAction || !sttConfigured}
								title={
									!sttConfigured
										? t('请先在设置中配置语音转录 Key', 'Configure STT in Settings first')
										: t('恢复并继续录制', 'Resume recording')
								}
								onClick={() =>
									void onResumeMeeting(meeting.id).then(
										() => notify(t('已恢复会议录制', 'Resumed recording')),
										(err) =>
											toast.danger(
												err instanceof Error
													? err.message
													: t('恢复录制失败', 'Failed to resume recording'),
											),
									)
								}
							>
								{t('继续录制', 'Resume')}
							</Button>
						) : null}

						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="outline"
									size="icon"
									icon={<MoreHorizontal />}
									aria-label={t('更多插件', 'More actions')}
								/>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuItem onSelect={() => setRunningPlugin('weekly-report')}>
									<Mail className="size-basalt-icon" />
									{t('生成跟进邮件', 'Follow-up Email')}
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem onSelect={() => setCreatingFollowUp(true)}>
									<BookPlus className="size-basalt-icon" />
									{t('新建关联会议', 'New Follow-up Meeting')}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>

						<Button
							icon={<Presentation />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => setRunningPlugin('pptx-deck')}
						>
							{t('生成 PPTX', 'Build PPTX')}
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
								<Code>
									{t(
										'notes.md · 终版 · 选中文字可让 AI 继续精修',
										'notes.md · Final · Select text to ask AI to refine',
									)}
								</Code>
							</div>

							<section data-target="notes:summary">
								<SectionRule
									title={template.overviewTitle}
									actions={
										<Button
											variant="ghost"
											size="icon-sm"
											icon={<MessageSquarePlus />}
											aria-label={t('批注纪要', 'Annotate notes')}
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
										{meeting.notes.overview ||
											meeting.overview ||
											t('暂无会后总览', 'No summary yet')}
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
									<Badge tone="info">{t('AI 修订中', 'AI Revising')}</Badge>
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
								<Empty
									title={t('本场会议没有转录片段', 'No transcript turns recorded')}
									size="sm"
								/>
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
														{t('重叠插话', 'Overlap')}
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
									title={t('尚未生成会后产物', 'No artifacts yet')}
									description={t(
										'点击右上角「生成 PPTX」或菜单中的「生成跟进邮件」，由插件提炼交付物。',
										'Click "Build PPTX" or "Follow-up Email" above to generate deliverables.',
									)}
									action={
										<Button icon={<Presentation />} onClick={() => setRunningPlugin('pptx-deck')}>
											{t('生成本场 PPTX', 'Build Meeting PPTX')}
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
								<LayerCard.Title>{t('回听', 'Playback')}</LayerCard.Title>
								<LayerCard.Description className="truncate font-basalt-mono">
									{meeting.hasAudio.mic && meeting.hasAudio.remote
										? 'mic.wav · remote.wav'
										: meeting.hasAudio.mic
											? 'mic.wav'
											: t('无录音文件', 'No audio files')}
								</LayerCard.Description>
							</div>
							{meeting.hasAudio.mic && meeting.hasAudio.remote ? (
								<SegmentControl
									aria-label={t('音轨切换', 'Audio track')}
									className="shrink-0"
									value={activeTrackToPlay}
									onValueChange={(v) => {
										setPlaying(false)
										setAudioTrack(v as AudioTrack)
									}}
									options={[
										{ value: 'mic', label: t('我', 'Me') },
										{ value: 'remote', label: t('远端', 'Remote') },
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
									aria-label={playing ? t('暂停', 'Pause') : t('播放', 'Play')}
									disabled={!meeting.hasAudio.mic && !meeting.hasAudio.remote}
									onClick={togglePlay}
								/>
								<div className="min-w-0 flex-1 space-y-basalt-space-xs">
									<div className="px-0.5 py-1.5">
										<Slider
											aria-label={t('播放进度', 'Playback position')}
											labels={[t('播放进度', 'Playback position')]}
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
							<LayerCard.Title>{t('系列与标签', 'Series & Tags')}</LayerCard.Title>
						</LayerCard.Header>
						<LayerCard.Body>
							<DescriptionList columns={1}>
								<DescriptionList.Item term={t('系列', 'Series')}>
									<SeriesPicker
										size="sm"
										aria-label={t('复盘所属系列', 'Review series')}
										value={meeting.seriesId}
										series={series}
										onCreateSeries={onCreateSeries}
										onChange={(nextSeriesId) =>
											void onUpdateMeetingMeta(meeting.id, { seriesId: nextSeriesId }).then(() =>
												notify(
													nextSeriesId
														? t('已关联到系列', 'Linked to series')
														: t('已取消系列关联', 'Unlinked from series'),
												),
											)
										}
									/>
								</DescriptionList.Item>
								<DescriptionList.Item term={t('标签', 'Tags')}>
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
									<LayerCard.Description>{t('AI 建议', 'AI Suggestion')}</LayerCard.Description>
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
										}).then(() => notify(t('已交由 AI 执行修订建议', 'Submitted suggestion to AI')))
									}
								>
									{t('交由 AI 修改', 'Apply with AI')}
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
					notify(`${t('已开启关联会议', 'Started follow-up meeting')} · ${started.title}`)
				}}
			/>
		</div>
	)
}
