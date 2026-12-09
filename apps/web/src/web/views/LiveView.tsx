import {
	Badge,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Field,
	Input,
	LayerCard,
	Popover,
	PopoverContent,
	PopoverTrigger,
	SegmentControl,
	Separator,
	Spinner,
	Switch,
	Text,
	toast,
} from '@nocoo/basalt'
import { Code } from '@nocoo/basalt/components/code'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import {
	ArrowDown,
	ArrowUp,
	AudioLines,
	CornerDownRight,
	Languages,
	MessageSquarePlus,
	Mic,
	PanelRightClose,
	PanelRightOpen,
	Pause,
	Play,
	Plus,
	Radio,
	Scissors,
	Sparkles,
	Square,
	Users,
} from '@nocoo/basalt/icons'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
	AiTelemetryEntry,
	AiTelemetryStatus,
	AudioIntelHealth,
	MeetingDetail,
	PublicAppSettings,
	RecordingMode,
	TranscriptTurn,
	TranslationSettings,
	UserAnnotation,
} from '../../shared/types.ts'
import {
	buildSpeakerOrderMap,
	NoteComposer,
	ParalinguisticBadge,
	recordingModeLabel,
	speakerTone,
	useSelectionComposer,
} from '../components/ui.tsx'
import { WorkspaceDoc } from '../components/WorkspaceDoc.tsx'
import {
	type AppViewTab,
	deriveLiveStageModels,
	formatDurationClock,
	type LiveStageModelChip,
	type LiveStageModelsSummary,
	type StreamChunk,
} from '../viewmodels/sessionState.ts'

interface CopilotMessage {
	id: string
	role: 'user' | 'ai'
	text: string
}

const LANGUAGES: Array<{
	value: TranslationSettings['targetLang']
	label: string
	short: string
}> = [
	{ value: 'zh', label: '中文', short: '中' },
	{ value: 'en', label: 'English', short: 'EN' },
	{ value: 'ja', label: '日本語', short: '日' },
]

const TRANSLATION_SCOPES: Array<{ value: TranslationSettings['scope']; label: string }> = [
	{ value: 'auto', label: '智能跳过' },
	{ value: 'remote', label: '仅远端' },
	{ value: 'all', label: '全部' },
]

const QUICK_PROMPTS = [
	'当前已经达成了哪些核心结论？',
	'还有哪些待确认的风险或行动项？',
	'帮我梳理本场架构方案的要点',
]

export function LiveView({
	meeting,
	interimByTrack,
	interimChunksByTrack,
	interimHypothesisChunksByTrack = {},
	recentCommittedTurnIds,
	audioLevels,
	aiStatus,
	settings = null,
	audioIntelHealth = null,
	telemetry = [],
	glossary,
	busyAction,
	onPauseOrResume,
	onEnd,
	onDiscard,
	onUpdateTranslation,
	onToggleAction,
	onSubmitAnnotation,
	onAskCopilot,
	onOpenView,
	notify,
}: {
	meeting: MeetingDetail | null
	interimByTrack: Partial<Record<'mic' | 'remote', TranscriptTurn>>
	interimChunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	interimHypothesisChunksByTrack?: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	recentCommittedTurnIds: string[]
	audioLevels: { mic: number; remote: number }
	aiStatus: {
		busy: boolean
		label: string
		countdown: number
		focusId?: string
		toolLabel?: string
	}
	settings?: PublicAppSettings | null
	audioIntelHealth?: AudioIntelHealth | null
	telemetry?: readonly AiTelemetryEntry[]
	glossary: string[]
	busyAction: boolean
	onPauseOrResume: (id: string, status: string) => Promise<unknown>
	onEnd: (id: string) => Promise<unknown>
	onDiscard: (id: string) => Promise<void>
	onUpdateTranslation: (id: string, patch: Partial<TranslationSettings>) => Promise<void>
	onToggleAction: (meetingId: string, actionId: string) => Promise<void>
	onSubmitAnnotation: (input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}) => Promise<unknown>
	onAskCopilot: (meetingId: string, question: string) => Promise<string>
	onOpenView: (view: AppViewTab) => void
	notify: (text: string) => void
}) {
	const [rail, setRail] = useState<'notes' | 'copilot'>('notes')
	const [railCollapsed, setRailCollapsed] = useState(false)
	const [confirmEnd, setConfirmEnd] = useState(false)
	const [liveSec, setLiveSec] = useState(0)
	const composer = useSelectionComposer('transcript')

	const isLiveOrPaused =
		meeting !== null && (meeting.status === 'live' || meeting.status === 'paused')

	useEffect(() => {
		if (!meeting) return
		const baseSec = meeting.durationSec
		const startedAt = new Date(meeting.updatedAt).getTime()
		if (meeting.status !== 'live') {
			setLiveSec(baseSec)
			return
		}
		const updateClock = () => {
			const delta = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
			setLiveSec(baseSec + delta)
		}
		updateClock()
		const timer = window.setInterval(updateClock, 1000)
		return () => window.clearInterval(timer)
	}, [meeting])

	const interimTurns = useMemo(
		() =>
			[interimByTrack.mic, interimByTrack.remote].filter((t): t is TranscriptTurn => Boolean(t)),
		[interimByTrack],
	)

	if (!meeting || !isLiveOrPaused) {
		return (
			<div className="flex flex-col gap-basalt-layout md:min-h-0 md:flex-1">
				<PageHeader title="实时会议" description="双轨非侵入收音 · Daemon 后台常驻托管" />
				<LayerCard className="flex flex-1 items-center justify-center md:min-h-0">
					<Empty
						icon={<Radio />}
						title="当前没有进行中的会议"
						description="开始一场会议后，Daemon 会在后台托管录制与转录，关掉网页也不会中断。"
						action={
							<Button icon={<Plus />} onClick={() => onOpenView('meetings')}>
								去会议库新建
							</Button>
						}
					/>
				</LayerCard>
			</div>
		)
	}

	const paused = meeting.status === 'paused'
	const translate = meeting.translation.enabled
	const pendingCount = meeting.annotations.filter((item) => item.status !== 'applied').length
	const speakerOrderMap = buildSpeakerOrderMap([...meeting.turns, ...interimTurns])
	const stageModels = deriveLiveStageModels({
		settings,
		audioIntelHealth,
		telemetry,
		aiStatus,
		paused,
		interimActive: interimTurns.length > 0,
		audioActive: !paused && (audioLevels.mic > 0.03 || audioLevels.remote > 0.03),
		remoteAudioActive: !paused && audioLevels.remote > 0.03,
		translateEnabled: translate,
	})

	const submitNote = async (note: string) => {
		if (!composer.target) return
		const { scope, targetId, quote } = composer.target
		composer.close()
		setRail('notes')
		await onSubmitAnnotation({
			meetingId: meeting.id,
			scope: scope === 'transcript' ? 'transcript' : 'workspace',
			targetId,
			quote,
			note,
		})
		notify('批注已插队提交 AI 修订')
	}

	return (
		<div className="flex flex-col gap-basalt-layout md:min-h-0 md:flex-1">
			<PageHeader
				title={meeting.title}
				description={[
					meeting.scene,
					meeting.parentTitle ? `关联 ${meeting.parentTitle}` : '',
					recordingModeLabel(meeting.mode),
					meeting.description,
				]
					.filter(Boolean)
					.join(' · ')}
				actions={
					<>
						{railCollapsed ? (
							<Button
								variant="outline"
								icon={<PanelRightOpen />}
								className="shrink-0 whitespace-nowrap"
								aria-label="展开批注面板"
								onClick={() => setRailCollapsed(false)}
							>
								{pendingCount > 0 ? `批注 · ${pendingCount}` : '批注'}
							</Button>
						) : null}

						<Button
							variant="secondary"
							icon={paused ? <Play /> : <Pause />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => void onPauseOrResume(meeting.id, meeting.status)}
						>
							{paused ? '继续' : '暂停'}
						</Button>
						<Button
							variant="destructive"
							icon={<Square />}
							loading={busyAction}
							className="shrink-0 whitespace-nowrap"
							onClick={() => setConfirmEnd(true)}
						>
							结束
						</Button>
					</>
				}
			/>

			<LiveCaptionStage
				meetingId={meeting.id}
				interimTurns={interimTurns}
				interimChunksByTrack={interimChunksByTrack}
				interimHypothesisChunksByTrack={interimHypothesisChunksByTrack}
				speakerOrderMap={speakerOrderMap}
				mode={meeting.mode}
				liveSec={liveSec}
				paused={paused}
				translation={meeting.translation}
				stageModels={stageModels}
				telemetry={telemetry}
				onUpdateTranslation={(patch) => void onUpdateTranslation(meeting.id, patch)}
			/>

			<div
				data-testid="live-columns-grid"
				className={`grid gap-basalt-layout md:min-h-0 md:flex-1 ${
					railCollapsed
						? 'lg:grid-cols-[minmax(280px,1fr)_minmax(0,1.45fr)] xl:grid-cols-[minmax(300px,1fr)_minmax(0,1.55fr)]'
						: 'lg:grid-cols-[minmax(260px,1fr)_minmax(0,1.3fr)] xl:grid-cols-[minmax(260px,1fr)_minmax(340px,1.35fr)_minmax(260px,0.95fr)]'
				}`}
			>
				<LayerCard className="md:min-h-0">
					<LayerCard.Header divided className="h-14 shrink-0 gap-basalt-space-sm py-0">
						<LayerCard.Title className="shrink-0">实时转录</LayerCard.Title>
						{meeting.turns.length > 0 ? (
							<Badge tone="neutral">{meeting.turns.length} 条</Badge>
						) : null}
					</LayerCard.Header>
					<LayerCard.Body className="flex flex-col md:min-h-0 md:flex-1">
						<TranscriptList
							turns={meeting.turns}
							speakerOrderMap={speakerOrderMap}
							recentCommittedTurnIds={recentCommittedTurnIds}
							translate={translate}
							focus={aiStatus.focusId ?? null}
							glossary={glossary}
							onMouseUp={composer.onMouseUp}
							onQuickNote={(turnId, quote, el) =>
								composer.openFor({ scope: 'transcript', targetId: turnId, quote }, el)
							}
						/>
					</LayerCard.Body>
				</LayerCard>

				<LayerCard className="md:min-h-0">
					<LayerCard.Header divided className="h-14 shrink-0 py-0">
						<LayerCard.Title title="workspace.md · AI 单写者">Live Workspace</LayerCard.Title>
					</LayerCard.Header>
					<LayerCard.Body
						className="md:min-h-0 md:flex-1 md:overflow-y-auto"
						role="document"
						onMouseUp={composer.onMouseUp}
					>
						<WorkspaceDoc
							nodes={meeting.workspace.timelineNodes}
							summary={meeting.workspace.executiveSummary}
							entities={meeting.workspace.entities ?? []}
							focus={aiStatus.focusId ?? null}
							scene={meeting.scene}
							newestFirst
							onToggle={(actionId) => void onToggleAction(meeting.id, actionId)}
							onNote={(targetId, quote, element) =>
								composer.openFor({ scope: 'workspace', targetId, quote }, element)
							}
						/>
					</LayerCard.Body>
				</LayerCard>

				{railCollapsed ? null : (
					<LayerCard className="md:min-h-0 lg:col-span-2 xl:col-span-1">
						<LayerCard.Header divided className="h-14 shrink-0 gap-basalt-space-sm py-0">
							<LayerCard.Title>{rail === 'notes' ? '批注' : 'Copilot'}</LayerCard.Title>
							<div className="flex items-center gap-basalt-space-xs">
								<SegmentControl
									aria-label="辅助面板"
									value={rail}
									onValueChange={(value) => setRail(value as 'notes' | 'copilot')}
									options={[
										{ value: 'notes', label: pendingCount ? `批注 · ${pendingCount}` : '批注' },
										{ value: 'copilot', label: 'Copilot' },
									]}
								/>
								<Button
									variant="ghost"
									size="icon-sm"
									icon={<PanelRightClose />}
									aria-label="收起批注面板"
									title="收起批注与 Copilot"
									onClick={() => setRailCollapsed(true)}
								/>
							</div>
						</LayerCard.Header>
						{rail === 'notes' ? (
							<NotesRail
								annotations={meeting.annotations}
								glossary={glossary}
								onTry={() => {
									const firstTurn = meeting.turns[0]
									const targetEl =
										document.querySelector<HTMLElement>('[data-target^="workspace:"]') ??
										document.body
									composer.openFor(
										{
											scope: firstTurn ? 'transcript' : 'workspace',
											targetId: firstTurn ? firstTurn.id : 'summary',
											quote: firstTurn ? firstTurn.text.slice(0, 40) : '全局总览',
										},
										targetEl,
									)
								}}
							/>
						) : (
							<CopilotRail
								meetingId={meeting.id}
								onAsk={onAskCopilot}
								onAdd={async (text) => {
									const lastNode =
										meeting.workspace.timelineNodes[meeting.workspace.timelineNodes.length - 1]
									await onSubmitAnnotation({
										meetingId: meeting.id,
										scope: 'workspace',
										targetId: lastNode?.id ?? 'summary',
										quote: 'Copilot 问答摘录',
										note: text,
									})
									setRail('notes')
									notify('已交给 AI 写入时间线')
								}}
							/>
						)}
					</LayerCard>
				)}
			</div>

			{composer.target ? (
				<NoteComposer
					target={composer.target}
					onSubmit={(note) => void submitNote(note)}
					onCancel={composer.close}
				/>
			) : null}

			<Dialog open={confirmEnd} onOpenChange={setConfirmEnd}>
				<DialogContent size="lg" showCloseButton={false}>
					<DialogHeader>
						<DialogTitle>结束这场会议？</DialogTitle>
						<DialogDescription>
							选择「结束并成稿」将封口双轨音频、生成终版 notes.md
							并自动定稿会议标题；也可以选择「放弃录制」，直接丢弃本次录音与记录。
						</DialogDescription>
					</DialogHeader>
					<DialogFooter className="sm:flex-nowrap">
						<Button
							variant="outline"
							className="shrink-0 whitespace-nowrap"
							onClick={() => setConfirmEnd(false)}
						>
							继续开会
						</Button>
						<Button
							variant="destructive"
							className="shrink-0 whitespace-nowrap"
							loading={busyAction}
							onClick={() => {
								setConfirmEnd(false)
								void onDiscard(meeting.id).then(
									() => {
										notify('已放弃本次录制，未保存音频与纪要')
									},
									(err) => {
										toast.danger(err instanceof Error ? err.message : '放弃录制失败')
									},
								)
							}}
						>
							放弃录制
						</Button>
						<Button
							className="shrink-0 whitespace-nowrap"
							loading={busyAction}
							onClick={() => {
								setConfirmEnd(false)
								void onEnd(meeting.id).then(
									() => {
										notify('录制已结束 · 音频已封存，终版纪要与标题正在后台生成')
									},
									(err) => {
										toast.danger(err instanceof Error ? err.message : '结束录制失败')
									},
								)
							}}
						>
							结束并成稿
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	)
}

function agentCapsuleIcon(key: LiveStageModelChip['key']) {
	switch (key) {
		case 'stt':
			return Mic
		case 'diarization':
			return Users
		case 'audio_jev':
			return AudioLines
		case 'jev':
			return Scissors
		case 'workspace':
			return Sparkles
		case 'translation':
			return Languages
	}
}

function agentBadgeTone(
	state: LiveStageModelChip['state'],
): 'info' | 'success' | 'warning' | 'danger' | 'neutral' {
	switch (state) {
		case 'busy':
			return 'info'
		case 'ok':
			return 'success'
		case 'wait':
			return 'warning'
		case 'error':
			return 'danger'
		default:
			return 'neutral'
	}
}

function telemetryStatusMeta(
	status: AiTelemetryStatus,
	kind: LiveStageModelChip['telemetryKind'],
): { tone: 'info' | 'success' | 'warning' | 'danger' | 'neutral'; label: string } {
	switch (status) {
		case 'running':
			return { tone: 'info', label: '进行中' }
		case 'wait':
			return { tone: 'warning', label: '暂不分段' }
		case 'split':
			return { tone: 'success', label: '确认分段' }
		case 'fallback':
			return kind === 'audio_jev'
				? { tone: 'danger', label: '冲突预警' }
				: { tone: 'danger', label: '兜底分段' }
		case 'error':
			return { tone: 'danger', label: '异常' }
		default:
			return { tone: 'success', label: '完成' }
	}
}

function formatEntryClock(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

function AgentStatusCapsule({
	chip,
	telemetry,
}: {
	chip: LiveStageModelChip
	telemetry: readonly AiTelemetryEntry[]
}) {
	const Icon = agentCapsuleIcon(chip.key)
	const recentEntries = useMemo(
		() => telemetry.filter((e) => e.kind === chip.telemetryKind).slice(0, 6),
		[telemetry, chip.telemetryKind],
	)

	return (
		<Popover>
			<PopoverTrigger asChild>
				<button
					type="button"
					data-testid={`agent-capsule-${chip.key}`}
					aria-label={`${chip.title} · ${chip.statusText}`}
					title={`${chip.title} · ${chip.statusText}`}
					className={`roso-agent-capsule is-agent-${chip.key} is-${chip.state}`}
				>
					<span className={`roso-agent-orb is-${chip.state}`} aria-hidden="true" />
					<span className="roso-agent-label">{chip.label}</span>
				</button>
			</PopoverTrigger>
			<PopoverContent side="bottom" align="center" sideOffset={8} className="w-[320px] p-0">
				<div className="space-y-basalt-space-md p-basalt-space-lg">
					<div className="flex items-start justify-between gap-basalt-space-sm">
						<div className="min-w-0">
							<div className="flex items-center gap-1.5">
								<Icon className="size-3.5 shrink-0 text-basalt-primary" />
								<Text size="sm" className="truncate font-semibold">
									{chip.title}
								</Text>
							</div>
							{chip.detail ? (
								<Text size="xs" tone="muted" className="mt-0.5 truncate">
									{chip.detail}
								</Text>
							) : null}
						</div>
						<Badge tone={agentBadgeTone(chip.state)} dot className="shrink-0">
							{chip.state === 'busy' ? <Spinner size="sm" /> : null}
							{chip.statusText}
						</Badge>
					</div>

					<div className="grid grid-cols-2 gap-basalt-space-sm">
						<div className="roso-monitor-subcard">
							<div className="text-[11px] text-basalt-muted-foreground">底层模型</div>
							<div
								className="mt-0.5 truncate font-basalt-mono text-basalt-xs font-medium text-basalt-foreground"
								title={chip.model}
							>
								{chip.model}
							</div>
						</div>
						<div className="roso-monitor-subcard">
							<div className="text-[11px] text-basalt-muted-foreground">运行参数</div>
							<div className="mt-0.5 truncate font-basalt-mono text-basalt-xs font-medium text-basalt-foreground">
								{chip.meta || chip.statusText}
							</div>
						</div>
					</div>

					<Separator />

					<div className="space-y-1.5">
						<Text size="xs" tone="muted" className="font-medium">
							近期执行记录
						</Text>
						{recentEntries.length === 0 ? (
							<div className="rounded-basalt-md border border-dashed border-basalt-border/80 px-3 py-4 text-center text-basalt-xs text-basalt-muted-foreground">
								暂无调用记录，检测到语音或周期触发后实时更新。
							</div>
						) : (
							<div className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
								{recentEntries.map((entry) => {
									const badge = telemetryStatusMeta(entry.status, chip.telemetryKind)
									return (
										<div key={entry.id} className="roso-monitor-row">
											<div className="flex items-center justify-between gap-2">
												<span className="truncate text-basalt-xs font-medium text-basalt-foreground">
													{entry.label}
												</span>
												<Badge tone={badge.tone} className="shrink-0">
													{entry.status === 'running' ? <Spinner size="sm" /> : null}
													{badge.label}
												</Badge>
											</div>
											<div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-basalt-muted-foreground">
												<span className="min-w-0 truncate">{entry.detail || entry.model}</span>
												<span className="shrink-0 font-basalt-mono tabular-nums">
													{typeof entry.latencyMs === 'number' ? `${entry.latencyMs}ms · ` : ''}
													{formatEntryClock(entry.at)}
												</span>
											</div>
										</div>
									)
								})}
							</div>
						)}
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}

const STAGE_IDLE_GRACE_MS = 6000

interface StageHoldSnapshot {
	meetingId: string
	turns: TranscriptTurn[]
	chunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	hypothesisChunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
}

function LiveCaptionStage({
	meetingId,
	interimTurns,
	interimChunksByTrack,
	interimHypothesisChunksByTrack,
	speakerOrderMap,
	mode,
	liveSec,
	paused,
	translation,
	stageModels,
	telemetry,
	onUpdateTranslation,
}: {
	meetingId: string
	interimTurns: TranscriptTurn[]
	interimChunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	interimHypothesisChunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	speakerOrderMap: ReadonlyMap<string, number>
	mode: RecordingMode
	liveSec: number
	paused: boolean
	translation: TranslationSettings
	stageModels: LiveStageModelsSummary
	telemetry: readonly AiTelemetryEntry[]
	onUpdateTranslation: (patch: Partial<TranslationSettings>) => void
}) {
	const viewportRef = useRef<HTMLDivElement>(null)
	const [translationDialogOpen, setTranslationDialogOpen] = useState(false)
	const [held, setHeld] = useState<StageHoldSnapshot | null>(null)
	const hasLiveInterim = !paused && interimTurns.length > 0
	const activeHeld = !paused && held && held.meetingId === meetingId ? held : null
	const displayTurns = hasLiveInterim ? interimTurns : (activeHeld?.turns ?? [])
	const displayChunksByTrack = hasLiveInterim
		? interimChunksByTrack
		: (activeHeld?.chunksByTrack ?? {})
	const displayHypothesisChunksByTrack = hasLiveInterim
		? interimHypothesisChunksByTrack
		: (activeHeld?.hypothesisChunksByTrack ?? {})
	const lingering = !hasLiveInterim && displayTurns.length > 0
	const streaming = hasLiveInterim
	const primaryInterim = hasLiveInterim ? (interimTurns[interimTurns.length - 1] ?? null) : null
	const activeLang = LANGUAGES.find((l) => l.value === translation.targetLang) ?? LANGUAGES[0]
	const capsules: LiveStageModelChip[] = [
		stageModels.stt,
		...(stageModels.diarization ? [stageModels.diarization] : []),
		...(stageModels.audioJev ? [stageModels.audioJev] : []),
		stageModels.jev,
		stageModels.workspace,
		stageModels.translation,
	]

	const hasHeldForMeeting = !paused && held !== null && held.meetingId === meetingId

	useEffect(() => {
		if (paused) {
			setHeld(null)
			return
		}
		if (interimTurns.length > 0) {
			setHeld({
				meetingId,
				turns: interimTurns,
				chunksByTrack: interimChunksByTrack,
				hypothesisChunksByTrack: interimHypothesisChunksByTrack,
			})
		}
	}, [paused, meetingId, interimTurns, interimChunksByTrack, interimHypothesisChunksByTrack])

	useEffect(() => {
		if (paused || interimTurns.length > 0 || !hasHeldForMeeting) return
		const timer = window.setTimeout(() => {
			setHeld((prev) => (prev?.meetingId === meetingId ? null : prev))
		}, STAGE_IDLE_GRACE_MS)
		return () => window.clearTimeout(timer)
	}, [paused, meetingId, interimTurns.length, hasHeldForMeeting])

	useEffect(() => {
		const el = viewportRef.current
		if (!el) return
		el.scrollTop = el.scrollHeight
	}, [displayTurns])

	const renderUtterance = (interim: TranscriptTurn) => {
		const chunks = displayChunksByTrack[interim.track] ?? []
		const hypothesisChunks = displayHypothesisChunksByTrack[interim.track] ?? []
		const hypothesis = interim.hypothesisText ?? ''
		const hasSplit = chunks.length > 0 || hypothesisChunks.length > 0 || hypothesis.length > 0
		return (
			<>
				{hasSplit ? (
					<>
						{chunks.map((chunk) => (
							<span key={chunk.id} className="roso-stream-chunk">
								{chunk.text}
							</span>
						))}
						{hypothesisChunks.length > 0 ? (
							<span className="roso-stream-hypothesis">
								{hypothesisChunks.map((chunk) => (
									<span key={chunk.id} className="roso-stream-chunk roso-stream-chunk-live">
										{chunk.text}
									</span>
								))}
							</span>
						) : hypothesis ? (
							<span className="roso-stream-hypothesis">{hypothesis}</span>
						) : null}
					</>
				) : (
					<span className="roso-stream-chunk">{interim.text}</span>
				)}
			</>
		)
	}

	return (
		<>
			<section
				aria-label="实时识别广播台"
				className={`roso-live-stage ${streaming ? 'is-streaming' : ''} ${paused ? 'is-paused' : ''}`}
			>
				<span className="roso-stage-glow" aria-hidden="true" />
				<span className="roso-stage-ring" aria-hidden="true" />
				<div className="roso-stage-inner">
					<div className="roso-stage-bar">
						<span className={`roso-stage-rec shrink-0 ${paused ? 'paused' : ''}`}>
							<span className="roso-rec-dot" aria-hidden="true" />
							<span>{paused ? '已暂停' : '录制中'}</span>
							<span className="roso-stage-rec-sep" aria-hidden="true" />
							<span className="font-basalt-mono tabular-nums text-basalt-foreground">
								{formatDurationClock(liveSec)}
							</span>
						</span>

						<div className="roso-agent-strip">
							{capsules.map((chip) => (
								<AgentStatusCapsule key={chip.key} chip={chip} telemetry={telemetry} />
							))}
						</div>

						<button
							type="button"
							data-testid="translation-settings-trigger"
							aria-label="翻译设置"
							aria-pressed={translation.enabled}
							title={
								translation.enabled
									? `实时翻译已开启 (${activeLang?.label ?? translation.targetLang}) · 点击设置`
									: '实时翻译已关闭 · 点击设置'
							}
							className={`roso-translate-trigger ml-auto shrink-0 ${translation.enabled ? 'is-on' : ''}`}
							onClick={() => setTranslationDialogOpen(true)}
						>
							<Languages className="size-3.5 shrink-0" />
							{translation.enabled ? (
								<span className="font-basalt-mono text-[11px] font-semibold">
									{activeLang?.short ?? '译'}
								</span>
							) : null}
						</button>
					</div>

					<div className="roso-stage-viewport">
						<div
							className={`roso-stage-speaker-rail ${lingering ? 'is-lingering' : ''}`}
							data-testid="stage-speaker-rail"
						>
							{displayTurns.length === 0 ? (
								<span className="roso-stage-speaker-idle">
									<span
										className={`roso-monitor-dot ${paused ? 'idle' : 'ok'}`}
										aria-hidden="true"
									/>
									{paused ? '挂起' : '待命'}
								</span>
							) : (
								displayTurns.map((interim) => (
									<span
										key={interim.id}
										title={interim.speaker}
										className={`roso-speaker roso-stage-speaker-pill ${speakerTone(interim.track, interim.speaker, speakerOrderMap)}`}
									>
										<span className="truncate">{interim.speaker}</span>
									</span>
								))
							)}
						</div>

						<div ref={viewportRef} className="roso-stage-text-scroll">
							{displayTurns.length === 0 ? (
								<span className="roso-stage-text-body truncate text-basalt-xs text-basalt-muted-foreground">
									{paused
										? '已暂停 · 音频推流已挂起，继续后追加到同一 WAV'
										: mode === 'remote'
											? '正在监听系统扬声器，声音输入后实时字幕将在此流式呈现…'
											: mode === 'mic'
												? '正在监听麦克风，开口后实时字幕将在此流式呈现…'
												: '正在监听双轨语音，开口后实时字幕将在此流式呈现…'}
								</span>
							) : (
								<div
									className={`roso-stage-text-body roso-stage-dual ${lingering ? 'is-lingering' : ''}`}
								>
									{displayTurns.map((interim) => (
										<p key={interim.id} className="roso-stage-line">
											{renderUtterance(interim)}
											{interim.id === primaryInterim?.id ? (
												<span className="roso-caret" aria-hidden="true" />
											) : null}
										</p>
									))}
								</div>
							)}
						</div>
					</div>
				</div>
			</section>

			<Dialog open={translationDialogOpen} onOpenChange={setTranslationDialogOpen}>
				<DialogContent size="sm" closeLabel="关闭">
					<DialogHeader>
						<DialogTitle>实时翻译设置</DialogTitle>
						<DialogDescription>
							开启后将对已定稿的逐字稿异步并行翻译，不阻塞实时字幕与语音识别。
						</DialogDescription>
					</DialogHeader>
					<div className="mt-basalt-layout space-y-basalt-layout">
						<Field label="开启实时翻译">
							<div className="flex items-center justify-between gap-basalt-space-md rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/30 px-3 py-2">
								<Text size="sm" className="font-medium">
									{translation.enabled ? '已开启实时翻译' : '实时翻译已关闭'}
								</Text>
								<Switch
									aria-label="开启实时翻译"
									checked={translation.enabled}
									onCheckedChange={(checked) => onUpdateTranslation({ enabled: checked })}
								/>
							</div>
						</Field>

						<Field label="目标语言">
							<Select
								value={translation.targetLang}
								onValueChange={(v) =>
									onUpdateTranslation({
										targetLang: v as TranslationSettings['targetLang'],
									})
								}
							>
								<SelectTrigger aria-label="目标语言">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{LANGUAGES.map((item) => (
										<SelectItem key={item.value} value={item.value}>
											{item.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>

						<Field label="翻译范围">
							<SegmentControl
								aria-label="翻译范围"
								value={translation.scope}
								onValueChange={(v) =>
									onUpdateTranslation({ scope: v as TranslationSettings['scope'] })
								}
								options={TRANSLATION_SCOPES}
							/>
						</Field>
					</div>
					<DialogFooter>
						<Button onClick={() => setTranslationDialogOpen(false)}>完成</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	)
}

function TranscriptList({
	turns,
	speakerOrderMap,
	recentCommittedTurnIds,
	translate,
	focus,
	glossary,
	onMouseUp,
	onQuickNote,
}: {
	turns: TranscriptTurn[]
	speakerOrderMap: ReadonlyMap<string, number>
	recentCommittedTurnIds: string[]
	translate: boolean
	focus: string | null
	glossary: string[]
	onMouseUp: () => void
	onQuickNote: (turnId: string, quote: string, el: HTMLElement) => void
}) {
	const glossaryRegex = useMemo(() => {
		const valid = glossary.map((w) => w.trim()).filter((w) => w.length >= 2)
		if (valid.length === 0) return null
		const escaped = valid.map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
		return new RegExp(`(${escaped.join('|')})`, 'g')
	}, [glossary])

	const glossarySet = useMemo(() => new Set(glossary), [glossary])
	const recentCommittedSet = useMemo(
		() => new Set(recentCommittedTurnIds),
		[recentCommittedTurnIds],
	)
	const scrollRef = useRef<HTMLDivElement>(null)
	const isNearBottomRef = useRef(true)
	const [showJumpBottom, setShowJumpBottom] = useState(false)

	useEffect(() => {
		const el = scrollRef.current
		if (!el || !isNearBottomRef.current) return
		el.scrollTop = el.scrollHeight
	}, [turns.length])

	const handleScroll = () => {
		const el = scrollRef.current
		if (!el) return
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
		isNearBottomRef.current = nearBottom
		setShowJumpBottom(!nearBottom && turns.length > 0)
	}

	const jumpToBottom = () => {
		const el = scrollRef.current
		if (!el) return
		isNearBottomRef.current = true
		setShowJumpBottom(false)
		el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
	}

	const renderHighlightedText = (text: string, keyPrefix: string) =>
		glossaryRegex
			? text.split(glossaryRegex).map((part, idx) =>
					glossarySet.has(part) ? (
						<mark key={`${keyPrefix}-${part}-${String(idx)}`} className="roso-term">
							{part}
						</mark>
					) : (
						part
					),
				)
			: text

	return (
		<div className="relative -mx-basalt-space-lg -mb-basalt-space-lg flex min-h-0 flex-1 flex-col">
			<div
				ref={scrollRef}
				onScroll={handleScroll}
				className={`min-h-0 flex-1 overflow-y-auto px-basalt-space-lg pb-basalt-space-md ${
					turns.length === 0 ? 'flex flex-col justify-center' : ''
				}`}
				role="document"
				onMouseUp={onMouseUp}
			>
				{turns.length === 0 ? (
					<Empty
						icon={<Mic />}
						title="等待音频输入"
						description="说话后将实时呈现双轨逐字稿…"
						size="sm"
					/>
				) : null}

				{turns.map((turn) => {
					const tone = speakerTone(turn.track, turn.speaker, speakerOrderMap)
					const paragraphs = turn.text.split(/\n{2,}/)
					return (
						<article
							key={turn.id}
							className={`roso-turn ${tone} ${focus === turn.id ? 'roso-flash' : ''} ${
								recentCommittedSet.has(turn.id) ? 'roso-just-committed' : ''
							}`}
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
								<span className="font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
									{turn.at}
								</span>
								<Button
									variant="ghost"
									size="icon-sm"
									className="roso-reveal ml-auto"
									icon={<MessageSquarePlus />}
									aria-label={`批注 ${turn.id}`}
									title="写 Note"
									onClick={(e) => onQuickNote(turn.id, turn.text.slice(0, 60), e.currentTarget)}
								/>
							</header>
							<div className="roso-turn-paragraphs">
								{paragraphs.map((para, pIdx) => (
									<p key={`${turn.id}-p-${String(pIdx)}`}>
										{renderHighlightedText(para, `${turn.id}-p-${String(pIdx)}`)}
									</p>
								))}
							</div>
							{translate && turn.translation ? (
								<Text
									size="sm"
									tone="muted"
									className="roso-translation whitespace-pre-wrap break-words"
								>
									{turn.translation}
								</Text>
							) : null}
						</article>
					)
				})}
			</div>

			{showJumpBottom ? (
				<div className="pointer-events-none absolute right-basalt-space-lg bottom-basalt-space-sm flex justify-end">
					<Button
						size="sm"
						variant="secondary"
						icon={<ArrowDown />}
						className="pointer-events-auto shadow-basalt-control"
						onClick={jumpToBottom}
					>
						回到底部
					</Button>
				</div>
			) : null}
		</div>
	)
}

const STATUS_TEXT: Record<UserAnnotation['status'], string> = {
	pending: '排队中',
	revising: 'AI 修订中',
	applied: '已应用',
}

function NotesRail({
	annotations,
	glossary,
	onTry,
}: {
	annotations: UserAnnotation[]
	glossary: string[]
	onTry: () => void
}) {
	return (
		<>
			<LayerCard.Body
				className={`md:min-h-0 md:flex-1 md:overflow-y-auto ${annotations.length === 0 ? 'flex items-center justify-center' : 'space-y-basalt-space-md'}`}
			>
				{annotations.length === 0 ? (
					<Empty
						size="sm"
						icon={<MessageSquarePlus />}
						title="划选文字，写一句 Note"
						description="在转录或 Workspace 中选中任意文字，或点块右上角的批注按钮。AI 会插队执行修订，你只负责阅读。"
						action={
							<Button size="sm" variant="outline" onClick={onTry}>
								写第一条批注
							</Button>
						}
					/>
				) : (
					annotations.map((item) => (
						<LayerCard key={item.id} padding="sm" className="space-y-basalt-space-xs">
							<div className="flex items-center justify-between gap-basalt-space-sm">
								<Badge
									tone={
										item.status === 'applied'
											? 'success'
											: item.status === 'revising'
												? 'info'
												: 'neutral'
									}
								>
									{item.status === 'revising' ? <Spinner size="sm" /> : null}
									{STATUS_TEXT[item.status]}
								</Badge>
								<Code>{item.targetId}</Code>
							</div>
							{item.quote ? (
								<blockquote className="border-l-2 border-basalt-border pl-basalt-space-sm text-basalt-sm text-basalt-muted-foreground">
									{item.quote}
								</blockquote>
							) : null}
							<Text>{item.note}</Text>
							{item.result ? (
								<div className="flex items-center gap-basalt-space-xs pt-0.5 font-basalt-mono text-basalt-xs text-basalt-muted-foreground">
									<CornerDownRight className="size-basalt-icon-sm shrink-0" />
									<span className="break-all">{item.result}</span>
								</div>
							) : null}
						</LayerCard>
					))
				)}
			</LayerCard.Body>

			{glossary.length > 0 ? (
				<LayerCard.Well className="flex-none">
					<div className="flex flex-wrap items-center gap-basalt-space-xs">
						<Text size="xs" tone="muted">
							热词表 ({glossary.length})
						</Text>
						{glossary.slice(-5).map((word) => (
							<Badge key={word} tone="info">
								{word}
							</Badge>
						))}
					</div>
				</LayerCard.Well>
			) : null}
		</>
	)
}

function CopilotRail({
	meetingId,
	onAsk,
	onAdd,
}: {
	meetingId: string
	onAsk: (meetingId: string, question: string) => Promise<string>
	onAdd: (text: string) => Promise<void>
}) {
	const [messages, setMessages] = useState<CopilotMessage[]>([])
	const [draft, setDraft] = useState('')
	const [asking, setAsking] = useState(false)
	const ref = useRef<HTMLDivElement>(null)

	useEffect(() => {
		ref.current?.scrollTo({ top: ref.current.scrollHeight })
	})

	const ask = async (question: string) => {
		const clean = question.trim()
		if (!clean || asking) return
		const qId = String(Date.now())
		setMessages((list) => [...list, { id: `${qId}-q`, role: 'user', text: clean }])
		setDraft('')
		setAsking(true)
		try {
			const answer = await onAsk(meetingId, clean)
			setMessages((list) => [...list, { id: `${qId}-a`, role: 'ai', text: answer }])
		} catch (err) {
			setMessages((list) => [
				...list,
				{
					id: `${qId}-err`,
					role: 'ai',
					text: err instanceof Error ? `提问失败：${err.message}` : '提问失败',
				},
			])
		} finally {
			setAsking(false)
		}
	}

	return (
		<>
			<LayerCard.Body className="flex flex-col md:min-h-0 md:flex-1">
				<div
					ref={ref}
					className={`-m-1.5 flex flex-col gap-basalt-space-md p-1.5 md:min-h-0 md:flex-1 md:overflow-y-auto ${messages.length === 0 ? 'justify-center' : ''}`}
				>
					{messages.length === 0 ? (
						<Empty
							size="sm"
							icon={<Sparkles />}
							title="会中随问随答"
							description="只读当前 Workspace、转录与 context.md 作答，不会改动文档。需要时一键交给 AI 写入时间线。"
						/>
					) : (
						messages.map((message) => (
							<LayerCard
								key={message.id}
								padding="sm"
								outlined={message.role === 'user'}
								className="space-y-basalt-space-sm"
							>
								<Text>{message.text}</Text>
								{message.role === 'ai' ? (
									<Button
										size="sm"
										variant="outline"
										icon={<Plus />}
										onClick={() => void onAdd(message.text)}
									>
										加入时间线
									</Button>
								) : null}
							</LayerCard>
						))
					)}
				</div>
			</LayerCard.Body>

			<LayerCard.Well className="flex-none space-y-basalt-space-sm">
				<div className="flex flex-wrap gap-basalt-space-xs">
					{QUICK_PROMPTS.map((prompt) => (
						<Button
							key={prompt}
							size="sm"
							variant="outline"
							disabled={asking}
							className="max-w-full shrink-0 whitespace-nowrap"
							onClick={() => void ask(prompt)}
						>
							<span className="truncate">{prompt}</span>
						</Button>
					))}
				</div>

				<form
					className="flex items-center gap-basalt-space-sm"
					onSubmit={(event) => {
						event.preventDefault()
						void ask(draft)
					}}
				>
					<Input
						aria-label="提问"
						placeholder="问问这场会…"
						value={draft}
						className="min-w-0 flex-1"
						onChange={(e) => setDraft(e.target.value)}
					/>
					<Button
						type="submit"
						size="icon"
						icon={<ArrowUp />}
						aria-label="发送"
						loading={asking}
						disabled={!draft.trim()}
					/>
				</form>
			</LayerCard.Well>
		</>
	)
}
