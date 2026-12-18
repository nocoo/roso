import {
	Badge,
	Button,
	Checkbox,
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
	Progress,
	SegmentControl,
	Separator,
	Spinner,
	Switch,
	Text,
	Textarea,
	toast,
} from '@nocoo/basalt'
import { Code } from '@nocoo/basalt/components/code'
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
import { Toggle } from '@nocoo/basalt/components/toggle'
import {
	AlertTriangle,
	ArrowDownToLine,
	ArrowLeft,
	ArrowRight,
	ArrowUp,
	AudioLines,
	CalendarClock,
	Check,
	ChevronDown,
	Clock,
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
	Settings2,
	Sparkles,
	Square,
	UserPlus,
	Users,
} from '@nocoo/basalt/icons'
import {
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import {
	type AiTelemetryEntry,
	type AiTelemetryStatus,
	type AudioIntelHealth,
	type AudioTrack,
	MEETING_SCENES,
	type MeetingAttendee,
	type MeetingDetail,
	type MeetingLiveTranslateState,
	type MeetingScene,
	type MeetingSummary,
	type PersonProfile,
	type PublicAppSettings,
	type RecordingMode,
	type TimelineNode,
	type TranscriptTurn,
	type TranslationSettings,
	type UiLocale,
	type UpdateMeetingLiveTranslateInput,
	type UserAnnotation,
	type WorkspaceEntity,
} from '../../shared/types.ts'
import { normalizeMeetingDescription } from '../../shared/workspaceMarkdown.ts'
import {
	buildFallbackLiveTranslateState,
	type LiveInterpretAudioHandle,
	LiveInterpretControls,
	LiveInterpretRibbon,
} from '../components/LiveInterpretDeck.tsx'
import { MarkdownContent } from '../components/MarkdownContent.tsx'
import { PersonAvatar, PersonHoverCard } from '../components/PersonAvatar.tsx'
import {
	buildSpeakerOrderMap,
	NoteComposer,
	ParalinguisticBadge,
	recordingModeLabel,
	speakerTone,
	useSelectionComposer,
} from '../components/ui.tsx'
import { WorkspaceDoc } from '../components/WorkspaceDoc.tsx'
import { useI18n } from '../i18n.tsx'
import {
	buildSpeakerDisplayForPerson,
	filterPeopleDirectory,
	resolvePersonForSpeaker,
} from '../viewmodels/peopleState.ts'
import {
	type AppViewTab,
	type AutoEndPromptState,
	buildMeetingTimeline,
	collectSpeakerCandidates,
	deriveLiveStageModels,
	findMatchingNodeIdByMs,
	findNearestTurnIndexByMs,
	formatDurationClock,
	formatScheduledWindow,
	type IdleWarningState,
	type LiveStageModelChip,
	type LiveStageModelsSummary,
	type MeetingTimelineModel,
} from '../viewmodels/sessionState.ts'
import type { CreateMeetingFormInput } from '../viewmodels/useMeetingSessionViewModel.ts'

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

const TRANSLATION_SCOPES: Array<{
	value: TranslationSettings['scope']
	label: string
	labelEn: string
}> = [
	{ value: 'auto', label: '智能跳过', labelEn: 'Smart Skip' },
	{ value: 'remote', label: '仅远端', labelEn: 'Remote Only' },
	{ value: 'all', label: '全部', labelEn: 'All' },
]

const QUICK_PROMPTS_ZH = [
	'我刚走神了，概括下最近几分钟聊了什么？',
	'当前已经达成了哪些核心结论？',
	'还有哪些待确认的风险或行动项？',
]

const QUICK_PROMPTS_EN = [
	'I drifted off — catch me up on the last few minutes',
	'What key decisions have been reached so far?',
	'What open risks or action items remain?',
]

export function LiveView({
	meeting,
	upcomingMeetings = [],
	people = [],
	sttConfigured = true,
	interimByTrack,
	recentCommittedTurnIds,
	audioLevels,
	aiStatus,
	idleWarning = null,
	autoEndPrompt = null,
	settings = null,
	audioIntelHealth = null,
	telemetry = [],
	glossary,
	busyAction,
	onCreateAndStart,
	onResumeMeeting,
	onPauseOrResume,
	onEnd,
	onDiscard,
	onKeepAlive,
	onOverrideSpeaker,
	onLinkPerson,
	onOpenPerson,
	onUpdateTranslation,
	liveTranslateState = null,
	liveTranslateAudio = null,
	helperPlaybackSupported = false,
	onUpdateLiveTranslate,
	onFlushLiveTranslate,
	onToggleAction,
	onSubmitAnnotation,
	onAskCopilot,
	onOpenView,
	onOpenAudioSettings,
	onBack,
	notify,
}: {
	meeting: MeetingDetail | null
	upcomingMeetings?: readonly MeetingSummary[]
	people?: readonly PersonProfile[]
	sttConfigured?: boolean
	interimByTrack: Partial<Record<'mic' | 'remote', TranscriptTurn>>
	recentCommittedTurnIds: string[]
	audioLevels: { mic: number; remote: number }
	aiStatus: {
		busy: boolean
		label: string
		countdown: number
		focusId?: string
		toolLabel?: string
	}
	idleWarning?: IdleWarningState | null
	autoEndPrompt?: AutoEndPromptState | null
	settings?: PublicAppSettings | null
	audioIntelHealth?: AudioIntelHealth | null
	telemetry?: readonly AiTelemetryEntry[]
	glossary: string[]
	busyAction: boolean
	onCreateAndStart?: (input: CreateMeetingFormInput) => Promise<MeetingDetail>
	onResumeMeeting?: (id: string) => Promise<MeetingDetail>
	onPauseOrResume: (id: string, status: string) => Promise<unknown>
	onEnd: (id: string) => Promise<unknown>
	onDiscard: (id: string) => Promise<void>
	onKeepAlive?: (id: string) => Promise<void>
	onOverrideSpeaker?: (
		meetingId: string,
		input: {
			track: AudioTrack
			currentSpeaker?: string
			targetSpeaker: string
			applyToRecentRun?: boolean
			personId?: string
		},
	) => Promise<{ updatedCount: number; targetSpeaker: string }>
	onLinkPerson?: (meetingId: string, personId: string) => Promise<MeetingDetail>
	onOpenPerson?: (personId: string) => void
	onUpdateTranslation: (id: string, patch: Partial<TranslationSettings>) => Promise<void>
	liveTranslateState?: MeetingLiveTranslateState | null
	liveTranslateAudio?: LiveInterpretAudioHandle | null
	helperPlaybackSupported?: boolean
	onUpdateLiveTranslate?: (
		meetingId: string,
		patch: UpdateMeetingLiveTranslateInput,
	) => Promise<unknown>
	onFlushLiveTranslate?: (meetingId: string) => Promise<unknown>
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
	onOpenAudioSettings?: () => void
	onBack?: () => void
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const [rail, setRail] = useState<'notes' | 'copilot'>('notes')
	const [railCollapsed, setRailCollapsed] = useState(false)
	const [confirmEnd, setConfirmEnd] = useState(false)
	const [liveSec, setLiveSec] = useState(0)
	const [followLive, setFollowLive] = useState(true)
	const [syncedTimeMs, setSyncedTimeMs] = useState(0)
	const [viewportSpan, setViewportSpan] = useState<{ start: number; end: number }>({
		start: 0.72,
		end: 1,
	})
	const transcriptScrollRef = useRef<HTMLDivElement>(null)
	const workspaceScrollRef = useRef<HTMLDivElement>(null)
	const scrollLockRef = useRef<{
		source: 'transcript' | 'workspace' | 'rail' | null
		until: number
	}>({ source: null, until: 0 })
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
		const onVisible = () => {
			if (document.visibilityState === 'visible') updateClock()
		}
		document.addEventListener('visibilitychange', onVisible)
		return () => {
			window.clearInterval(timer)
			document.removeEventListener('visibilitychange', onVisible)
		}
	}, [meeting])

	const interimTurns = useMemo(
		() =>
			[interimByTrack.mic, interimByTrack.remote].filter((t): t is TranscriptTurn => Boolean(t)),
		[interimByTrack],
	)

	const turns = meeting?.turns ?? []
	const workspaceNodes = meeting?.workspace.timelineNodes ?? []
	const workspaceEntities = meeting?.workspace.entities ?? []

	const timelineModel = useMemo(
		() => buildMeetingTimeline(turns, workspaceNodes, liveSec, 56),
		[turns, workspaceNodes, liveSec],
	)

	const activeNodeId = useMemo(
		() => (workspaceNodes.length > 0 ? findMatchingNodeIdByMs(workspaceNodes, syncedTimeMs) : null),
		[workspaceNodes, syncedTimeMs],
	)

	const lockScroll = useCallback((source: 'transcript' | 'workspace' | 'rail', ms = 260) => {
		scrollLockRef.current = { source, until: performance.now() + ms }
	}, [])

	const scrollTranscriptToMs = useCallback(
		(targetMs: number, behavior: ScrollBehavior = 'smooth') => {
			const container = transcriptScrollRef.current
			if (!container || turns.length === 0) return
			const idx = findNearestTurnIndexByMs(turns, targetMs)
			if (idx < 0) return
			const targetTurn = turns[idx]
			if (!targetTurn) return
			const el = container.querySelector<HTMLElement>(
				`[data-turn-id="${CSS.escape(targetTurn.id)}"]`,
			)
			if (!el) return
			const nextTop = Math.max(0, el.offsetTop - Math.round(container.clientHeight * 0.16))
			container.scrollTo({ top: nextTop, behavior })
		},
		[turns],
	)

	const scrollWorkspaceToMs = useCallback(
		(targetMs: number, behavior: ScrollBehavior = 'smooth') => {
			const container = workspaceScrollRef.current
			if (!container || workspaceNodes.length === 0) return
			const nodeId = findMatchingNodeIdByMs(workspaceNodes, targetMs)
			if (!nodeId) return
			const el = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
			if (!el) return
			const containerRect = container.getBoundingClientRect()
			const elRect = el.getBoundingClientRect()
			const relTop = elRect.top - containerRect.top + container.scrollTop
			const nextTop = Math.max(0, relTop - Math.round(container.clientHeight * 0.16))
			container.scrollTo({ top: nextTop, behavior })
		},
		[workspaceNodes],
	)

	const updateViewportFromTranscript = useCallback(
		(container: HTMLDivElement): { anchorMs: number; nearBottom: boolean } => {
			const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 48
			const totalMs = Math.max(1000, timelineModel.totalMs)
			const items = container.querySelectorAll<HTMLElement>('[data-turn-start-ms]')
			if (items.length === 0) {
				setViewportSpan({ start: 0, end: 1 })
				return { anchorMs: totalMs, nearBottom }
			}
			const viewTop = container.scrollTop
			const viewBottom = viewTop + container.clientHeight
			let firstMs: number | null = null
			let lastMs: number | null = null
			for (const item of items) {
				const top = item.offsetTop
				const bottom = top + item.offsetHeight
				if (bottom >= viewTop && top <= viewBottom) {
					const sMs = Number(item.dataset.turnStartMs ?? 0)
					const eMs = Number(item.dataset.turnEndMs ?? sMs)
					if (firstMs === null) firstMs = sMs
					lastMs = Math.max(sMs, eMs)
				}
			}
			if (firstMs === null || lastMs === null) {
				const fallbackRatio =
					container.scrollHeight > container.clientHeight
						? container.scrollTop / (container.scrollHeight - container.clientHeight)
						: 1
				const anchor = Math.round(fallbackRatio * totalMs)
				setViewportSpan({
					start: Math.max(0, fallbackRatio - 0.12),
					end: Math.min(1, fallbackRatio + 0.12),
				})
				return { anchorMs: nearBottom ? totalMs : anchor, nearBottom }
			}
			const startRatio = Math.max(0, Math.min(0.96, firstMs / totalMs))
			const endRatio = Math.max(Math.min(1, startRatio + 0.08), Math.min(1, lastMs / totalMs))
			setViewportSpan({ start: startRatio, end: nearBottom ? 1 : endRatio })
			return { anchorMs: nearBottom ? totalMs : firstMs, nearBottom }
		},
		[timelineModel.totalMs],
	)

	// Reset auto-follow when switching meeting
	const activeMeetingId = meeting?.id ?? null
	useEffect(() => {
		if (!activeMeetingId) return
		setFollowLive(true)
	}, [activeMeetingId])

	// Auto-follow bottom of transcript when live
	useEffect(() => {
		if (!followLive) return
		const el = transcriptScrollRef.current
		if (!el) return
		lockScroll('rail', 180)
		el.scrollTop = el.scrollHeight
		setSyncedTimeMs(timelineModel.totalMs)
		updateViewportFromTranscript(el)
	}, [followLive, turns.length, timelineModel.totalMs, lockScroll, updateViewportFromTranscript])

	// Auto-follow bottom of Live Workspace when live
	const workspaceRevision = meeting?.workspace.revision ?? 0
	useEffect(() => {
		if (!followLive) return
		const el = workspaceScrollRef.current
		if (!el) return
		lockScroll('rail', 180)
		el.scrollTop = el.scrollHeight
	}, [followLive, workspaceNodes.length, workspaceRevision, lockScroll])

	const handleTranscriptScroll = useCallback(() => {
		const el = transcriptScrollRef.current
		if (!el) return
		const lock = scrollLockRef.current
		if (lock.source && lock.source !== 'transcript' && performance.now() < lock.until) {
			return
		}
		const { anchorMs, nearBottom } = updateViewportFromTranscript(el)
		setFollowLive(nearBottom)
		setSyncedTimeMs(anchorMs)
		lockScroll('transcript', 260)
		if (nearBottom) {
			const ws = workspaceScrollRef.current
			if (ws) ws.scrollTo({ top: ws.scrollHeight, behavior: 'auto' })
		} else {
			scrollWorkspaceToMs(anchorMs, 'auto')
		}
	}, [lockScroll, scrollWorkspaceToMs, updateViewportFromTranscript])

	const handleWorkspaceScroll = useCallback(() => {
		const el = workspaceScrollRef.current
		if (!el) return
		const lock = scrollLockRef.current
		if (lock.source && lock.source !== 'workspace' && performance.now() < lock.until) {
			return
		}
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
		setFollowLive(nearBottom)
		const nodeEls = el.querySelectorAll<HTMLElement>('[data-node-id][data-start-ms]')
		if (nodeEls.length === 0) return
		const containerRect = el.getBoundingClientRect()
		const probeY = containerRect.top + containerRect.height * 0.25
		let bestMs: number | null = null
		let bestDist = Number.POSITIVE_INFINITY
		for (const nodeEl of nodeEls) {
			const rawMs = nodeEl.dataset.startMs
			if (!rawMs) continue
			const ms = Number(rawMs)
			if (!Number.isFinite(ms)) continue
			const rect = nodeEl.getBoundingClientRect()
			const dist = Math.abs(rect.top - probeY)
			if (dist < bestDist) {
				bestDist = dist
				bestMs = ms
			}
		}
		if (bestMs === null) return
		const targetMs = nearBottom ? timelineModel.totalMs : bestMs
		setSyncedTimeMs(targetMs)
		lockScroll('workspace', 260)
		if (nearBottom) {
			const tr = transcriptScrollRef.current
			if (tr) {
				tr.scrollTo({ top: tr.scrollHeight, behavior: 'auto' })
				updateViewportFromTranscript(tr)
			}
		} else {
			scrollTranscriptToMs(targetMs, 'auto')
			const tr = transcriptScrollRef.current
			if (tr) updateViewportFromTranscript(tr)
		}
	}, [lockScroll, scrollTranscriptToMs, timelineModel.totalMs, updateViewportFromTranscript])

	const handleTimelineScrub = useCallback(
		(targetMs: number, dragging: boolean) => {
			const clampedMs = Math.max(0, Math.min(timelineModel.totalMs, targetMs))
			const atLiveEdge = clampedMs >= timelineModel.totalMs - 500
			setFollowLive(atLiveEdge)
			setSyncedTimeMs(clampedMs)
			const ratio = clampedMs / Math.max(1000, timelineModel.totalMs)
			setViewportSpan({
				start: Math.max(0, ratio - 0.08),
				end: Math.min(1, ratio + 0.08),
			})
			lockScroll('rail', 300)
			const behavior: ScrollBehavior = dragging ? 'auto' : 'smooth'
			if (atLiveEdge) {
				transcriptScrollRef.current?.scrollTo({
					top: transcriptScrollRef.current.scrollHeight,
					behavior,
				})
				workspaceScrollRef.current?.scrollTo({
					top: workspaceScrollRef.current.scrollHeight,
					behavior,
				})
			} else {
				scrollTranscriptToMs(clampedMs, behavior)
				scrollWorkspaceToMs(clampedMs, behavior)
			}
		},
		[lockScroll, scrollTranscriptToMs, scrollWorkspaceToMs, timelineModel.totalMs],
	)

	const resetToLive = useCallback(() => {
		setFollowLive(true)
		setSyncedTimeMs(timelineModel.totalMs)
		lockScroll('rail', 320)
		const tr = transcriptScrollRef.current
		if (tr) {
			tr.scrollTo({ top: tr.scrollHeight, behavior: 'smooth' })
			updateViewportFromTranscript(tr)
		}
		const ws = workspaceScrollRef.current
		if (ws) {
			ws.scrollTo({ top: ws.scrollHeight, behavior: 'smooth' })
		}
	}, [lockScroll, timelineModel.totalMs, updateViewportFromTranscript])

	if (!meeting || !isLiveOrPaused) {
		return (
			<LiveStartLobby
				upcomingMeetings={upcomingMeetings}
				sttConfigured={sttConfigured}
				busyAction={busyAction}
				onCreateAndStart={onCreateAndStart}
				onResumeMeeting={onResumeMeeting}
				onOpenView={onOpenView}
				onOpenAudioSettings={onOpenAudioSettings}
			/>
		)
	}

	const paused = meeting.status === 'paused'
	const translate = meeting.translation.enabled
	const pendingCount = meeting.annotations.filter((item) => item.status !== 'applied').length
	const speakerOrderMap = buildSpeakerOrderMap([...meeting.turns, ...interimTurns])
	const activeIdleWarning =
		!paused && idleWarning && idleWarning.meetingId === meeting.id ? idleWarning : null
	const activeAutoEndPrompt =
		!paused && autoEndPrompt && autoEndPrompt.meetingId === meeting.id ? autoEndPrompt : null
	const latestCommittedTurn = meeting.turns[meeting.turns.length - 1] ?? null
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
		locale,
	})

	const handleOverrideSpeaker = async (input: {
		track: AudioTrack
		currentSpeaker?: string
		targetSpeaker: string
		applyToRecentRun?: boolean
		personId?: string
	}) => {
		if (!onOverrideSpeaker) return
		try {
			const res = await onOverrideSpeaker(meeting.id, input)
			notify(
				res.updatedCount > 0
					? t(
							`说话人已修正为 ${res.targetSpeaker}（同步更新最近 ${res.updatedCount} 条发言）`,
							`Speaker updated to ${res.targetSpeaker} (${res.updatedCount} recent turns synced)`,
						)
					: t(
							`后续说话人已切换为 ${res.targetSpeaker}`,
							`Active speaker switched to ${res.targetSpeaker}`,
						),
			)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('修正说话人失败', 'Failed to update speaker'),
			)
		}
	}

	const handleLinkPerson = async (person: PersonProfile) => {
		if (!onLinkPerson) return
		try {
			await onLinkPerson(meeting.id, person.id)
			notify(t(`已将「${person.name}」关联到本场会议`, `Linked "${person.name}" to this meeting`))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('关联参会人失败', 'Failed to link attendee'),
			)
		}
	}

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
		notify(t('批注已插队提交 AI 修订', 'Note queued for priority AI revision'))
	}

	const compactDescription = normalizeMeetingDescription(meeting.description)
	const headerDescription = [
		getSceneLabel(meeting.scene, locale),
		meeting.parentTitle ? `${t('关联', 'Follow-up')} ${meeting.parentTitle}` : '',
		recordingModeLabel(meeting.mode, locale),
		compactDescription,
	]
		.filter(Boolean)
		.join(' · ')
	const fullHeaderDescription = [
		getSceneLabel(meeting.scene, locale),
		meeting.parentTitle ? `${t('关联', 'Follow-up')} ${meeting.parentTitle}` : '',
		recordingModeLabel(meeting.mode, locale),
		meeting.description,
	]
		.filter(Boolean)
		.join(' · ')

	return (
		<div className="roso-view-live">
			<PageHeader
				title={
					onBack ? (
						<span className="inline-flex max-w-full items-start gap-basalt-space-sm">
							<Button
								variant="ghost"
								size="icon-sm"
								icon={<ArrowLeft />}
								aria-label={t('返回', 'Back')}
								title={t('返回上一页', 'Go back')}
								data-testid="page-back-button"
								className="mt-0.5 shrink-0 text-basalt-muted-foreground hover:text-basalt-foreground"
								onClick={onBack}
							/>
							<span className="min-w-0 break-words">{meeting.title}</span>
						</span>
					) : (
						meeting.title
					)
				}
				description={
					<span className="block truncate" title={fullHeaderDescription}>
						{headerDescription}
					</span>
				}
				actions={
					<>
						<LiveAttendeesBar
							attendees={meeting.attendees ?? []}
							people={people}
							onLinkPerson={onLinkPerson ? handleLinkPerson : undefined}
							onOpenPerson={onOpenPerson}
						/>
						{railCollapsed ? (
							<Button
								variant="outline"
								icon={<PanelRightOpen />}
								className="shrink-0 whitespace-nowrap"
								aria-label={t('展开批注面板', 'Expand notes panel')}
								onClick={() => setRailCollapsed(false)}
							>
								{pendingCount > 0 ? `${t('批注', 'Notes')} · ${pendingCount}` : t('批注', 'Notes')}
							</Button>
						) : null}

						<Button
							variant="secondary"
							icon={paused ? <Play /> : <Pause />}
							className="shrink-0 whitespace-nowrap"
							onClick={() => void onPauseOrResume(meeting.id, meeting.status)}
						>
							{paused ? t('继续', 'Resume') : t('暂停', 'Pause')}
						</Button>
						<Button
							variant="destructive"
							icon={<Square />}
							loading={busyAction}
							className="shrink-0 whitespace-nowrap"
							onClick={() => setConfirmEnd(true)}
						>
							{t('结束', 'End')}
						</Button>
					</>
				}
			/>

			<LiveCaptionStage
				meetingId={meeting.id}
				interimTurns={interimTurns}
				latestCommittedTurn={latestCommittedTurn}
				turns={meeting.turns}
				entities={workspaceEntities}
				attendees={meeting.attendees ?? []}
				people={people}
				speakerOrderMap={speakerOrderMap}
				mode={meeting.mode}
				liveSec={liveSec}
				paused={paused}
				translation={meeting.translation}
				settings={settings}
				liveTranslateState={
					liveTranslateState ??
					buildFallbackLiveTranslateState(
						meeting.id,
						meeting.mode,
						settings,
						helperPlaybackSupported,
					)
				}
				liveTranslateAudio={liveTranslateAudio}
				helperPlaybackSupported={helperPlaybackSupported}
				stageModels={stageModels}
				telemetry={telemetry}
				onUpdateTranslation={(patch) => void onUpdateTranslation(meeting.id, patch)}
				onUpdateLiveTranslate={onUpdateLiveTranslate}
				onFlushLiveTranslate={onFlushLiveTranslate}
				onOpenSettings={() => onOpenView('settings')}
				onOverrideSpeaker={onOverrideSpeaker ? handleOverrideSpeaker : undefined}
				onOpenPerson={onOpenPerson}
			/>

			{activeIdleWarning ? (
				<IdleWarningBanner
					warning={activeIdleWarning}
					busyAction={busyAction}
					onKeepAlive={() => {
						if (!onKeepAlive) return
						void onKeepAlive(meeting.id).then(
							() =>
								notify(t('已重置静音检测计时，继续录制', 'Idle timer reset, continuing recording')),
							(err) =>
								toast.danger(
									err instanceof Error ? err.message : t('重置计时失败', 'Failed to reset timer'),
								),
						)
					}}
					onEndNow={() => {
						void onEnd(meeting.id).then(
							() =>
								notify(
									t(
										'录制已结束 · 音频已封存，终版纪要与标题正在后台生成',
										'Recording ended · audio sealed, generating final notes',
									),
								),
							(err) =>
								toast.danger(
									err instanceof Error ? err.message : t('结束录制失败', 'Failed to end recording'),
								),
						)
					}}
				/>
			) : null}

			<div
				data-testid="live-columns-grid"
				data-rail-collapsed={railCollapsed ? 'true' : 'false'}
				className="roso-live-grid"
			>
				<LayerCard className="roso-live-pane">
					<LayerCard.Header divided className="h-14 shrink-0 gap-basalt-space-sm py-0">
						<LayerCard.Title className="shrink-0">
							{t('实时转录', 'Live Transcript')}
						</LayerCard.Title>
						{meeting.turns.length > 0 ? (
							<Badge tone="neutral">
								{t(`${meeting.turns.length} 条`, `${meeting.turns.length}`)}
							</Badge>
						) : null}
						{!followLive && meeting.turns.length > 0 ? (
							<Button
								size="sm"
								variant="secondary"
								icon={<ArrowDownToLine />}
								className="ml-auto shrink-0 whitespace-nowrap"
								onClick={resetToLive}
							>
								{t('回到最新', 'Jump to Live')}
							</Button>
						) : null}
					</LayerCard.Header>
					<LayerCard.Body className="flex min-h-0 flex-1 flex-col p-0">
						<div className="roso-transcript-shell flex min-h-0 flex-1">
							<MeetingTimelineRail
								model={timelineModel}
								speakerOrderMap={speakerOrderMap}
								viewportSpan={viewportSpan}
								syncedTimeMs={syncedTimeMs}
								followLive={followLive}
								onScrub={handleTimelineScrub}
								onResetLive={resetToLive}
							/>
							<TranscriptList
								scrollRef={transcriptScrollRef}
								onScroll={handleTranscriptScroll}
								turns={meeting.turns}
								attendees={meeting.attendees ?? []}
								people={people}
								speakerOrderMap={speakerOrderMap}
								recentCommittedTurnIds={recentCommittedTurnIds}
								translate={translate}
								focus={aiStatus.focusId ?? null}
								glossary={glossary}
								onMouseUp={composer.onMouseUp}
								onOverrideSpeaker={onOverrideSpeaker ? handleOverrideSpeaker : undefined}
								onOpenPerson={onOpenPerson}
								onQuickNote={(turnId, quote, el) =>
									composer.openFor({ scope: 'transcript', targetId: turnId, quote }, el)
								}
							/>
						</div>
					</LayerCard.Body>
				</LayerCard>

				<LayerCard className="roso-live-pane">
					<LayerCard.Header divided className="h-14 shrink-0 gap-basalt-space-sm py-0">
						<LayerCard.Title title={t('实时纪要 · AI 单一写入', 'Live notes · AI single-writer')}>
							Live Workspace
						</LayerCard.Title>
						{!followLive && workspaceNodes.length > 0 ? (
							<Badge
								tone="info"
								className="ml-auto shrink-0 whitespace-nowrap font-basalt-mono tabular-nums"
							>
								{t('同步', 'Sync')} · {formatDurationClock(Math.round(syncedTimeMs / 1000))}
							</Badge>
						) : null}
					</LayerCard.Header>
					<LayerCard.Body className="flex min-h-0 flex-1 flex-col p-0">
						<div
							ref={workspaceScrollRef}
							onScroll={handleWorkspaceScroll}
							className="relative min-h-0 flex-1 overflow-y-auto p-basalt-card"
							role="document"
							onMouseUp={composer.onMouseUp}
						>
							<WorkspaceDoc
								nodes={meeting.workspace.timelineNodes}
								summary={meeting.workspace.executiveSummary}
								entities={meeting.workspace.entities ?? []}
								focus={aiStatus.focusId ?? null}
								activeNodeId={activeNodeId}
								scene={meeting.scene}
								onToggle={(actionId) => void onToggleAction(meeting.id, actionId)}
								onNote={(targetId, quote, element) =>
									composer.openFor({ scope: 'workspace', targetId, quote }, element)
								}
								onSelectNode={(_node: TimelineNode, startMs: number | null) => {
									if (startMs === null) return
									handleTimelineScrub(startMs, false)
								}}
							/>
						</div>
					</LayerCard.Body>
				</LayerCard>

				{railCollapsed ? null : (
					<LayerCard className="roso-live-rail-card">
						<LayerCard.Header divided className="h-14 shrink-0 gap-basalt-space-sm py-0">
							<LayerCard.Title className="shrink-0 whitespace-nowrap">
								{rail === 'notes' ? t('批注', 'Notes') : 'Rosō AI'}
							</LayerCard.Title>
							<div className="flex shrink-0 items-center gap-basalt-space-sm">
								<SegmentControl
									aria-label={t('辅助面板', 'Assistant panel')}
									value={rail}
									onValueChange={(value) => setRail(value as 'notes' | 'copilot')}
									options={[
										{
											value: 'notes',
											label: pendingCount
												? `${t('批注', 'Notes')} · ${pendingCount}`
												: t('批注', 'Notes'),
										},
										{ value: 'copilot', label: 'Rosō AI' },
									]}
								/>
								<Button
									variant="ghost"
									size="icon-sm"
									icon={<PanelRightClose />}
									aria-label={t('收起批注面板', 'Collapse notes panel')}
									title={t('收起批注与 Rosō AI', 'Collapse Notes & Rosō AI')}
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
											quote: firstTurn ? firstTurn.text.slice(0, 40) : t('全局总览', 'Overview'),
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
										quote: t('Rosō AI 问答摘录', 'Rosō AI excerpt'),
										note: text,
									})
									setRail('notes')
									notify(t('已交给 AI 写入时间线', 'Sent to AI for timeline'))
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
						<DialogTitle>{t('结束这场会议？', 'End this meeting?')}</DialogTitle>
						<DialogDescription>
							{t(
								'选择「结束并成稿」将封口双轨音频、生成终版 notes.md 并自动定稿会议标题；也可以选择「放弃录制」，直接丢弃本次录音与记录。',
								'Choose "End & Finalize" to seal audio, generate final notes.md, and refine the title—or "Discard" to delete this recording.',
							)}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter className="sm:flex-nowrap">
						<Button
							variant="outline"
							className="shrink-0 whitespace-nowrap"
							onClick={() => setConfirmEnd(false)}
						>
							{t('继续开会', 'Keep Recording')}
						</Button>
						<Button
							variant="destructive"
							className="shrink-0 whitespace-nowrap"
							loading={busyAction}
							onClick={() => {
								setConfirmEnd(false)
								void onDiscard(meeting.id).then(
									() => {
										notify(
											t('已放弃本次录制，未保存音频与纪要', 'Recording discarded without saving'),
										)
									},
									(err) => {
										toast.danger(
											err instanceof Error ? err.message : t('放弃录制失败', 'Failed to discard'),
										)
									},
								)
							}}
						>
							{t('放弃录制', 'Discard')}
						</Button>
						<Button
							className="shrink-0 whitespace-nowrap"
							loading={busyAction}
							onClick={() => {
								setConfirmEnd(false)
								void onEnd(meeting.id).then(
									() => {
										notify(
											t(
												'录制已结束 · 音频已封存，终版纪要与标题正在后台生成',
												'Recording ended · audio sealed, generating final notes',
											),
										)
									},
									(err) => {
										toast.danger(
											err instanceof Error ? err.message : t('结束录制失败', 'Failed to end'),
										)
									},
								)
							}}
						>
							{t('结束并成稿', 'End & Finalize')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{activeAutoEndPrompt ? (
				<AutoEndPromptDialog
					prompt={activeAutoEndPrompt}
					busyAction={busyAction}
					onKeepRecording={() => {
						void onKeepAlive?.(meeting.id)
							.then(() => {
								notify(t('已取消自动结束，继续录制', 'Auto-end cancelled; continuing recording'))
							})
							.catch(() => {})
					}}
					onEndNow={() => {
						void onEnd(meeting.id).then(
							() => {
								notify(
									t(
										'录制已结束 · 音频已封存，终版纪要与标题正在后台生成',
										'Recording ended · audio sealed, generating final notes',
									),
								)
							},
							(err) => {
								toast.danger(
									err instanceof Error ? err.message : t('结束录制失败', 'Failed to end'),
								)
							},
						)
					}}
				/>
			) : null}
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
		case 'atd':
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
	locale: UiLocale = 'zh',
): { tone: 'info' | 'success' | 'warning' | 'danger' | 'neutral'; label: string } {
	const en = locale === 'en'
	switch (status) {
		case 'running':
			return { tone: 'info', label: en ? 'Running' : '进行中' }
		case 'wait':
			return { tone: 'warning', label: en ? 'Hold' : '暂不分段' }
		case 'split':
			return { tone: 'success', label: en ? 'Split' : '确认分段' }
		case 'fallback':
			return kind === 'audio_jev'
				? { tone: 'danger', label: en ? 'Conflict' : '冲突预警' }
				: { tone: 'danger', label: en ? 'Fallback' : '兜底分段' }
		case 'error':
			return { tone: 'danger', label: en ? 'Error' : '异常' }
		default:
			return { tone: 'success', label: en ? 'Done' : '完成' }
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
	const { locale, t } = useI18n()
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
							<div className="flex items-center gap-basalt-space-md">
								<Icon className="size-basalt-icon shrink-0 text-basalt-link" />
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
							<div className="text-basalt-xs text-basalt-muted-foreground">
								{t('底层模型', 'Model')}
							</div>
							<div
								className="mt-0.5 truncate font-basalt-mono text-basalt-xs font-medium text-basalt-foreground"
								title={chip.model}
							>
								{chip.model}
							</div>
						</div>
						<div className="roso-monitor-subcard">
							<div className="text-basalt-xs text-basalt-muted-foreground">
								{t('运行参数', 'Parameters')}
							</div>
							<div className="mt-0.5 truncate font-basalt-mono text-basalt-xs font-medium text-basalt-foreground">
								{chip.meta || chip.statusText}
							</div>
						</div>
					</div>

					<Separator />

					<div className="space-y-1.5">
						<Text size="xs" tone="muted" className="font-medium">
							{t('近期执行记录', 'Recent Activity')}
						</Text>
						{recentEntries.length === 0 ? (
							<div className="rounded-basalt-md border border-dashed border-basalt-border/80 px-3 py-4 text-center text-basalt-xs text-basalt-muted-foreground">
								{t(
									'暂无调用记录，检测到语音或周期触发后实时更新。',
									'No activity yet. Updates live when speech or periodic sync runs.',
								)}
							</div>
						) : (
							<div className="-mx-1 max-h-48 space-y-1.5 overflow-y-auto px-1 py-0.5">
								{recentEntries.map((entry) => {
									const badge = telemetryStatusMeta(entry.status, chip.telemetryKind, locale)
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
											<div className="mt-0.5 flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
												<span className="min-w-0 truncate">{entry.detail || entry.model}</span>
												<span className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums">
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

function IdleWarningBanner({
	warning,
	busyAction,
	onKeepAlive,
	onEndNow,
}: {
	warning: IdleWarningState
	busyAction: boolean
	onKeepAlive: () => void
	onEndNow: () => void
}) {
	const { isEn, t } = useI18n()
	const [nowMs, setNowMs] = useState(() => Date.now())

	useEffect(() => {
		setNowMs(Date.now())
		const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
		return () => window.clearInterval(timer)
	}, [warning.autoEndAtMs])

	const remainingSec = Math.max(0, Math.ceil((warning.autoEndAtMs - nowMs) / 1000))
	const idleMins = Math.max(1, Math.floor(warning.idleSec / 60))

	return (
		<div role="alert" data-testid="idle-warning-banner" className="roso-idle-banner">
			<div className="flex min-w-0 items-center gap-basalt-space-md">
				<AlertTriangle className="size-basalt-icon-lg shrink-0 text-basalt-warning" />
				<Text size="sm" className="min-w-0 truncate">
					{isEn ? (
						<>
							No new transcript for {idleMins} min. Auto-ending in{' '}
							<strong className="font-basalt-mono tabular-nums text-basalt-foreground">
								{formatDurationClock(remainingSec)}
							</strong>
						</>
					) : (
						<>
							已连续 {idleMins} 分钟未检测到新转录，将于{' '}
							<strong className="font-basalt-mono tabular-nums text-basalt-foreground">
								{formatDurationClock(remainingSec)}
							</strong>{' '}
							后自动结束并成稿
						</>
					)}
				</Text>
			</div>
			<div className="flex shrink-0 items-center gap-basalt-space-sm">
				<Button
					size="sm"
					variant="outline"
					className="shrink-0 whitespace-nowrap"
					onClick={onKeepAlive}
				>
					{t('继续录制', 'Keep Recording')}
				</Button>
				<Button
					size="sm"
					variant="destructive"
					loading={busyAction}
					className="shrink-0 whitespace-nowrap"
					onClick={onEndNow}
				>
					{t('立即结束', 'End Now')}
				</Button>
			</div>
		</div>
	)
}

function AutoEndPromptDialog({
	prompt,
	busyAction,
	onKeepRecording,
	onEndNow,
}: {
	prompt: AutoEndPromptState
	busyAction: boolean
	onKeepRecording: () => void
	onEndNow: () => void
}) {
	const { isEn, t } = useI18n()
	const [nowMs, setNowMs] = useState(() => Date.now())

	useEffect(() => {
		setNowMs(Date.now())
		const timer = window.setInterval(() => setNowMs(Date.now()), 250)
		return () => window.clearInterval(timer)
	}, [prompt.autoEndAtMs])

	const totalMs = Math.max(1000, prompt.countdownSec * 1000)
	const remainingMs = Math.max(0, prompt.autoEndAtMs - nowMs)
	const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000))
	const progressPct = Math.max(0, Math.min(100, Math.round((remainingMs / totalMs) * 100)))

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onKeepRecording()
			}}
		>
			<DialogContent size="md" showCloseButton={false} data-testid="auto-end-dialog">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-basalt-space-md">
						<Sparkles className="size-basalt-icon-lg shrink-0 text-basalt-link" />
						<span>{t('检测到会议似乎已结束', 'Meeting Seems to Have Ended')}</span>
					</DialogTitle>
					<DialogDescription>
						{isEn ? (
							<>
								Audio has stopped after closing remarks. Ending and summarizing automatically in{' '}
								<strong className="font-basalt-mono tabular-nums text-basalt-foreground">
									{remainingSec}s
								</strong>{' '}
								unless you choose to keep recording.
							</>
						) : (
							<>
								已检测到告别结束语义且声音停止，若无操作将于{' '}
								<strong className="font-basalt-mono tabular-nums text-basalt-foreground">
									{remainingSec}s
								</strong>{' '}
								后自动结束并总结会议。
							</>
						)}
					</DialogDescription>
				</DialogHeader>
				<div className="space-y-basalt-space-md">
					<div className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/45 px-basalt-space-lg py-basalt-space-md">
						<Text size="xs" tone="muted">
							{t('AI 判断依据', 'AI Detection Reason')}
						</Text>
						<Text size="sm" className="mt-1">
							{prompt.reason}
						</Text>
					</div>
					<Progress
						size="sm"
						value={progressPct}
						aria-label={t('自动结束倒计时', 'Auto-end countdown')}
					/>
				</div>
				<DialogFooter className="sm:flex-nowrap">
					<Button
						variant="outline"
						className="shrink-0 whitespace-nowrap"
						data-testid="auto-end-keep-btn"
						onClick={onKeepRecording}
					>
						{t('继续录制', 'Keep Recording')}
					</Button>
					<Button
						className="shrink-0 whitespace-nowrap"
						loading={busyAction}
						data-testid="auto-end-confirm-btn"
						onClick={onEndNow}
					>
						{isEn ? `End & Summarize (${remainingSec}s)` : `结束并总结 (${remainingSec}s)`}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

function LiveAttendeesBar({
	attendees,
	people,
	onLinkPerson,
	onOpenPerson,
}: {
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	onLinkPerson?: (person: PersonProfile) => Promise<void>
	onOpenPerson?: (personId: string) => void
}) {
	const { t } = useI18n()
	const [open, setOpen] = useState(false)
	const [query, setQuery] = useState('')
	const [linkingId, setLinkingId] = useState<string | null>(null)
	const directoryById = useMemo(() => new Map(people.map((p) => [p.id, p])), [people])
	const linkedIds = useMemo(
		() => new Set(attendees.map((a) => a.personId).filter((v): v is string => Boolean(v))),
		[attendees],
	)
	const linkedNames = useMemo(
		() => new Set(attendees.map((a) => a.name.trim().toLowerCase())),
		[attendees],
	)
	const visiblePeople = useMemo(() => filterPeopleDirectory(people, query), [people, query])

	if (attendees.length === 0 && (!onLinkPerson || people.length === 0)) {
		return null
	}

	const preview = attendees.slice(0, 5)
	const overflowCount = Math.max(0, attendees.length - preview.length)

	const handleSelect = async (person: PersonProfile) => {
		if (!onLinkPerson || linkingId) return
		setLinkingId(person.id)
		try {
			await onLinkPerson(person)
		} finally {
			setLinkingId(null)
		}
	}

	return (
		<div className="flex shrink-0 items-center gap-1.5" data-testid="live-attendees-bar">
			{preview.length > 0 ? (
				<div className="flex items-center -space-x-1.5">
					{preview.map((att, idx) => {
						const linked = att.personId ? directoryById.get(att.personId) : undefined
						return (
							<PersonHoverCard
								key={`${att.personId ?? att.name}-${idx}`}
								person={att}
								directoryById={directoryById}
								onOpenPerson={onOpenPerson}
								side="bottom"
							>
								<button
									type="button"
									aria-label={att.name}
									data-testid="live-attendee-avatar"
									className="rounded-full ring-2 ring-basalt-card transition-transform hover:z-10 hover:scale-105 focus:outline-none"
									onClick={() => {
										if (att.personId && onOpenPerson) onOpenPerson(att.personId)
									}}
								>
									<PersonAvatar
										name={att.name}
										avatar={att.avatar || linked?.avatar}
										personId={att.personId}
										email={att.email || linked?.email}
										color={linked?.color}
										size="sm"
									/>
								</button>
							</PersonHoverCard>
						)
					})}
					{overflowCount > 0 ? (
						<span className="inline-flex size-6 items-center justify-center rounded-full bg-basalt-muted text-[10px] font-medium text-basalt-muted-foreground ring-2 ring-basalt-card">
							+{overflowCount}
						</span>
					) : null}
				</div>
			) : null}

			{onLinkPerson ? (
				<Popover open={open} onOpenChange={setOpen}>
					<PopoverTrigger asChild>
						<Button
							size="sm"
							variant="outline"
							icon={<UserPlus />}
							data-testid="live-link-attendee-trigger"
							aria-label={t('关联参会人', 'Link attendee')}
							className="shrink-0 whitespace-nowrap"
						>
							{attendees.length === 0 ? t('关联参会人', 'Link People') : t('关联', 'Link')}
						</Button>
					</PopoverTrigger>
					<PopoverContent side="bottom" align="end" sideOffset={8} className="w-80 p-0">
						<div className="space-y-basalt-space-sm p-basalt-space-md">
							<div className="flex items-center justify-between gap-2">
								<Text size="sm" bold>
									{t('关联本场参会人', 'Link Attendees')}
								</Text>
								<Badge tone="neutral">{t(`${attendees.length} 人`, `${attendees.length}`)}</Badge>
							</div>
							<Input
								size="sm"
								aria-label={t('搜索人物目录', 'Search people')}
								placeholder={t('按姓名、别名或职位搜索…', 'Filter by name, alias, or title…')}
								value={query}
								onChange={(e) => setQuery(e.target.value)}
							/>
							<div className="-mx-1 max-h-60 space-y-1 overflow-y-auto px-1 py-0.5">
								{visiblePeople.length === 0 ? (
									<Text size="xs" tone="muted" className="block py-3 text-center">
										{t('暂无匹配人物', 'No matching people')}
									</Text>
								) : (
									visiblePeople.map((person) => {
										const isLinked =
											linkedIds.has(person.id) || linkedNames.has(person.name.trim().toLowerCase())
										return (
											<button
												key={person.id}
												type="button"
												disabled={Boolean(linkingId)}
												data-testid="live-link-person-option"
												className={`roso-speaker-option ${isLinked ? 'is-current' : ''}`}
												onClick={() => void handleSelect(person)}
											>
												<PersonAvatar
													name={person.name}
													avatar={person.avatar}
													personId={person.id}
													email={person.email}
													color={person.color}
													size="xs"
												/>
												<div className="min-w-0 flex-1 text-left">
													<div className="truncate text-basalt-xs font-medium text-basalt-foreground">
														{person.name}
													</div>
													{person.title ? (
														<div className="truncate text-[11px] text-basalt-muted-foreground">
															{person.title}
														</div>
													) : null}
												</div>
												{isLinked ? (
													<Check className="size-basalt-icon-sm shrink-0 text-basalt-link" />
												) : (
													<Plus className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
												)}
											</button>
										)
									})
								)}
							</div>
						</div>
					</PopoverContent>
				</Popover>
			) : null}
		</div>
	)
}

function SpeakerOverridePill({
	turn,
	turns,
	entities,
	attendees,
	people,
	speakerOrderMap,
	lingering = false,
	onOverrideSpeaker,
	onOpenPerson,
}: {
	turn: TranscriptTurn
	turns: readonly TranscriptTurn[]
	entities: readonly WorkspaceEntity[]
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	speakerOrderMap: ReadonlyMap<string, number>
	lingering?: boolean
	onOverrideSpeaker?: (input: {
		track: AudioTrack
		currentSpeaker?: string
		targetSpeaker: string
		applyToRecentRun?: boolean
		personId?: string
	}) => Promise<void>
	onOpenPerson?: (personId: string) => void
}) {
	const { t } = useI18n()
	const [open, setOpen] = useState(false)
	const [customName, setCustomName] = useState('')
	const [personQuery, setPersonQuery] = useState('')
	const [applyToRecentRun, setApplyToRecentRun] = useState(true)
	const [submitting, setSubmitting] = useState(false)
	const tone = speakerTone(turn.track, turn.speaker, speakerOrderMap)

	const candidates = useMemo(
		() => collectSpeakerCandidates(turns, entities, turn.track),
		[turns, entities, turn.track],
	)
	const resolvedSpeaker = useMemo(
		() => resolvePersonForSpeaker(turn.speaker, attendees, people),
		[turn.speaker, attendees, people],
	)
	const directoryOptions = useMemo(() => {
		const attendeeIds = new Set(attendees.map((a) => a.personId).filter(Boolean))
		const list = filterPeopleDirectory(people, personQuery)
		return list.sort((a, b) => {
			const aIn = attendeeIds.has(a.id) ? 1 : 0
			const bIn = attendeeIds.has(b.id) ? 1 : 0
			if (aIn !== bIn) return bIn - aIn
			return 0
		})
	}, [attendees, people, personQuery])

	const applySpeaker = async (targetSpeaker: string, personId?: string) => {
		const clean = targetSpeaker.trim()
		if (!clean || !onOverrideSpeaker || submitting) return
		setSubmitting(true)
		try {
			await onOverrideSpeaker({
				track: turn.track,
				currentSpeaker: turn.speaker,
				targetSpeaker: clean,
				applyToRecentRun,
				...(personId ? { personId } : {}),
			})
			setCustomName('')
			setPersonQuery('')
			setOpen(false)
		} finally {
			setSubmitting(false)
		}
	}

	if (!onOverrideSpeaker) {
		const pill = (
			<span
				title={turn.speaker}
				className={`roso-speaker roso-stage-speaker-pill ${tone} ${resolvedSpeaker ? 'roso-speaker-with-avatar' : ''}`}
			>
				{resolvedSpeaker ? (
					<PersonAvatar
						name={resolvedSpeaker.name}
						avatar={resolvedSpeaker.avatar}
						personId={resolvedSpeaker.personId}
						email={resolvedSpeaker.email}
						color={resolvedSpeaker.color}
						size="xs"
					/>
				) : null}
				<span className="truncate">{turn.speaker}</span>
			</span>
		)
		return resolvedSpeaker ? (
			<PersonHoverCard person={resolvedSpeaker} onOpenPerson={onOpenPerson} side="bottom">
				{pill}
			</PersonHoverCard>
		) : (
			pill
		)
	}

	const triggerButton = (
		<button
			type="button"
			data-testid="stage-speaker-trigger"
			aria-label={t(`纠正说话人 · 当前 ${turn.speaker}`, `Correct speaker · ${turn.speaker}`)}
			title={t(
				`${turn.speaker} · 点击切换或关联参会人`,
				`${turn.speaker} · Click to switch or link attendee`,
			)}
			className={`roso-speaker roso-stage-speaker-pill roso-stage-speaker-btn ${tone} ${
				resolvedSpeaker ? 'roso-speaker-with-avatar' : ''
			} ${lingering ? 'is-lingering' : ''}`}
		>
			{resolvedSpeaker ? (
				<PersonAvatar
					name={resolvedSpeaker.name}
					avatar={resolvedSpeaker.avatar}
					personId={resolvedSpeaker.personId}
					email={resolvedSpeaker.email}
					color={resolvedSpeaker.color}
					size="xs"
				/>
			) : null}
			<span className="truncate">{turn.speaker}</span>
			<ChevronDown className="size-basalt-icon-sm shrink-0 opacity-70" />
		</button>
	)

	return (
		<Popover open={open} onOpenChange={setOpen}>
			{resolvedSpeaker && !open ? (
				<PersonHoverCard person={resolvedSpeaker} onOpenPerson={onOpenPerson} side="bottom">
					<PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
				</PersonHoverCard>
			) : (
				<PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
			)}
			<PopoverContent side="bottom" align="start" sideOffset={8} className="w-[320px] p-0">
				<div className="space-y-basalt-space-md p-basalt-space-lg">
					<div className="flex items-center justify-between gap-basalt-space-sm">
						<Text size="sm" className="font-semibold">
							{t('纠正当前说话人', 'Correct Current Speaker')}
						</Text>
						<Badge tone="neutral">
							{turn.track === 'mic' ? t('麦克风', 'Mic') : t('远端音轨', 'Remote')}
						</Badge>
					</div>

					<div className="-mx-1 max-h-36 space-y-1 overflow-y-auto px-1 py-0.5">
						{candidates.map((item) => {
							const itemTone = speakerTone(item.track, item.label, speakerOrderMap)
							const itemPerson = resolvePersonForSpeaker(item.label, attendees, people)
							const isCurrent = item.label === turn.speaker
							return (
								<button
									key={item.label}
									type="button"
									disabled={submitting}
									className={`roso-speaker-option ${isCurrent ? 'is-current' : ''}`}
									onClick={() => void applySpeaker(item.label, itemPerson?.personId)}
								>
									{itemPerson ? (
										<PersonAvatar
											name={itemPerson.name}
											avatar={itemPerson.avatar}
											personId={itemPerson.personId}
											email={itemPerson.email}
											color={itemPerson.color}
											size="xs"
										/>
									) : (
										<span className={`roso-speaker-swatch ${itemTone}`} aria-hidden="true" />
									)}
									<span className="min-w-0 flex-1 truncate text-left text-basalt-xs font-medium text-basalt-foreground">
										{item.label}
									</span>
									{item.count > 0 ? (
										<span className="shrink-0 font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
											{item.count}
										</span>
									) : null}
									{isCurrent ? (
										<Check className="size-basalt-icon shrink-0 text-basalt-link" />
									) : null}
								</button>
							)
						})}
					</div>

					{people.length > 0 ? (
						<>
							<Separator />
							<div className="space-y-1.5">
								<div className="flex items-center justify-between gap-2">
									<Text size="xs" bold tone="muted">
										{t('关联参会人 / 人物目录', 'Link from People Directory')}
									</Text>
								</div>
								{people.length > 5 ? (
									<Input
										size="sm"
										aria-label={t('搜索人物', 'Search people')}
										placeholder={t('搜索姓名或职位…', 'Filter by name or title…')}
										value={personQuery}
										onChange={(e) => setPersonQuery(e.target.value)}
									/>
								) : null}
								<div className="-mx-1 max-h-40 space-y-1 overflow-y-auto px-1 py-0.5">
									{directoryOptions.map((person) => {
										const targetDisplay = buildSpeakerDisplayForPerson(turn.speaker, person.name)
										const isBound = resolvedSpeaker?.personId === person.id
										return (
											<button
												key={person.id}
												type="button"
												disabled={submitting}
												data-testid="speaker-bind-person-option"
												className={`roso-speaker-option ${isBound ? 'is-current' : ''}`}
												onClick={() => void applySpeaker(targetDisplay, person.id)}
											>
												<PersonAvatar
													name={person.name}
													avatar={person.avatar}
													personId={person.id}
													email={person.email}
													color={person.color}
													size="xs"
												/>
												<div className="min-w-0 flex-1 text-left">
													<div className="truncate text-basalt-xs font-medium text-basalt-foreground">
														{person.name}
													</div>
													{person.title ? (
														<div className="truncate text-[11px] text-basalt-muted-foreground">
															{person.title}
														</div>
													) : null}
												</div>
												{isBound ? (
													<Check className="size-basalt-icon-sm shrink-0 text-basalt-link" />
												) : null}
											</button>
										)
									})}
								</div>
							</div>
						</>
					) : null}

					<Separator />

					<div className="flex items-center gap-basalt-space-md">
						<Input
							size="sm"
							aria-label={t('自定义说话人', 'Custom speaker')}
							placeholder={t('输入正确姓名，回车应用…', 'Enter speaker name, press Enter…')}
							value={customName}
							disabled={submitting}
							className="min-w-0 flex-1"
							onChange={(e) => setCustomName(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'Enter') {
									e.preventDefault()
									void applySpeaker(customName)
								}
							}}
						/>
						<Button
							size="sm"
							loading={submitting}
							disabled={!customName.trim()}
							className="shrink-0 whitespace-nowrap"
							onClick={() => void applySpeaker(customName)}
						>
							{t('应用', 'Apply')}
						</Button>
					</div>

					<div className="flex items-center gap-basalt-space-sm text-basalt-xs text-basalt-muted-foreground">
						<Checkbox
							id={`roso-recent-run-${turn.track}`}
							aria-label={t('同时修正最近连续同标签发言', 'Also update recent consecutive turns')}
							checked={applyToRecentRun}
							onCheckedChange={(v) => setApplyToRecentRun(Boolean(v))}
						/>
						<label htmlFor={`roso-recent-run-${turn.track}`} className="cursor-pointer">
							{t('同时修正最近连续同标签发言', 'Also update recent consecutive turns')}
						</label>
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
}

function LiveCaptionStage({
	meetingId,
	interimTurns,
	latestCommittedTurn,
	turns,
	entities,
	attendees,
	people,
	speakerOrderMap,
	mode,
	liveSec,
	paused,
	translation,
	settings,
	liveTranslateState,
	liveTranslateAudio,
	helperPlaybackSupported,
	stageModels,
	telemetry,
	onUpdateTranslation,
	onUpdateLiveTranslate,
	onFlushLiveTranslate,
	onOpenSettings,
	onOverrideSpeaker,
	onOpenPerson,
}: {
	meetingId: string
	interimTurns: TranscriptTurn[]
	latestCommittedTurn: TranscriptTurn | null
	turns: readonly TranscriptTurn[]
	entities: readonly WorkspaceEntity[]
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	speakerOrderMap: ReadonlyMap<string, number>
	mode: RecordingMode
	liveSec: number
	paused: boolean
	translation: TranslationSettings
	settings: PublicAppSettings | null
	liveTranslateState: MeetingLiveTranslateState
	liveTranslateAudio: LiveInterpretAudioHandle | null
	helperPlaybackSupported: boolean
	stageModels: LiveStageModelsSummary
	telemetry: readonly AiTelemetryEntry[]
	onUpdateTranslation: (patch: Partial<TranslationSettings>) => void
	onUpdateLiveTranslate?: (
		meetingId: string,
		patch: UpdateMeetingLiveTranslateInput,
	) => Promise<unknown>
	onFlushLiveTranslate?: (meetingId: string) => Promise<unknown>
	onOpenSettings: () => void
	onOverrideSpeaker?: (input: {
		track: AudioTrack
		currentSpeaker?: string
		targetSpeaker: string
		applyToRecentRun?: boolean
		personId?: string
	}) => Promise<void>
	onOpenPerson?: (personId: string) => void
}) {
	const { isEn, t } = useI18n()
	const viewportRef = useRef<HTMLDivElement>(null)
	const [translationDialogOpen, setTranslationDialogOpen] = useState(false)
	const [held, setHeld] = useState<StageHoldSnapshot | null>(null)
	const hasLiveInterim = !paused && interimTurns.length > 0
	const activeHeld = !paused && held && held.meetingId === meetingId ? held : null
	const displayTurns = hasLiveInterim ? interimTurns : (activeHeld?.turns ?? [])
	const lingering = !hasLiveInterim && displayTurns.length > 0
	const streaming = hasLiveInterim
	const primaryInterim = hasLiveInterim ? (interimTurns[interimTurns.length - 1] ?? null) : null
	const activeLang = LANGUAGES.find((l) => l.value === translation.targetLang) ?? LANGUAGES[0]
	const capsules: LiveStageModelChip[] = [
		stageModels.stt,
		...(stageModels.diarization ? [stageModels.diarization] : []),
		...(stageModels.audioJev ? [stageModels.audioJev] : []),
		stageModels.atd,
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
			})
		}
	}, [paused, meetingId, interimTurns])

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
		const confirmed = interim.confirmedText !== undefined ? interim.confirmedText : interim.text
		const hypothesis = interim.hypothesisText ?? ''
		if (!hypothesis) {
			return <span>{interim.text}</span>
		}
		return (
			<>
				{confirmed ? <span>{confirmed}</span> : null}
				<span className="roso-stream-hypothesis">{hypothesis}</span>
			</>
		)
	}

	const railTurns =
		displayTurns.length > 0
			? displayTurns
			: !paused && latestCommittedTurn
				? [latestCommittedTurn]
				: []
	const railIsFallback = displayTurns.length === 0 && railTurns.length > 0

	return (
		<>
			<section
				aria-label={t('实时识别广播台', 'Live caption stage')}
				className={`roso-live-stage ${streaming ? 'is-streaming' : ''} ${paused ? 'is-paused' : ''}`}
			>
				<span className="roso-stage-glow" aria-hidden="true" />
				<span className="roso-stage-ring" aria-hidden="true" />
				<div className="roso-stage-inner">
					<div className="roso-stage-bar">
						<span className={`roso-stage-rec shrink-0 ${paused ? 'paused' : ''}`}>
							<span className="roso-rec-dot" aria-hidden="true" />
							<span>{paused ? t('已暂停', 'Paused') : t('录制中', 'Recording')}</span>
							<span className="roso-stage-rec-sep" aria-hidden="true" />
							<span className="whitespace-nowrap font-basalt-mono tabular-nums text-basalt-foreground">
								{formatDurationClock(liveSec)}
							</span>
						</span>

						<div className="roso-agent-strip">
							{capsules.map((chip) => (
								<AgentStatusCapsule key={chip.key} chip={chip} telemetry={telemetry} />
							))}
						</div>

						<div className="ml-auto flex shrink-0 items-center gap-1.5">
							{liveTranslateAudio && onUpdateLiveTranslate && onFlushLiveTranslate ? (
								<LiveInterpretControls
									meetingId={meetingId}
									mode={mode}
									paused={paused}
									state={liveTranslateState}
									settings={settings}
									helperPlaybackSupported={helperPlaybackSupported}
									audio={liveTranslateAudio}
									onUpdate={onUpdateLiveTranslate}
									onFlush={onFlushLiveTranslate}
									onOpenSettings={onOpenSettings}
								/>
							) : null}

							<button
								type="button"
								data-testid="translation-settings-trigger"
								aria-label={t('翻译设置', 'Translation settings')}
								aria-pressed={translation.enabled}
								title={
									translation.enabled
										? t(
												`实时翻译已开启 (${activeLang?.label ?? translation.targetLang}) · 点击设置`,
												`Live translation on (${activeLang?.label ?? translation.targetLang}) · Click to configure`,
											)
										: t('实时翻译已关闭 · 点击设置', 'Live translation off · Click to configure')
								}
								className={`roso-translate-trigger shrink-0 ${translation.enabled ? 'is-on' : ''}`}
								onClick={() => setTranslationDialogOpen(true)}
							>
								<Languages className="size-basalt-icon shrink-0" />
								{translation.enabled ? (
									<span className="font-basalt-mono text-basalt-xs font-semibold">
										{activeLang?.short ?? t('译', 'TR')}
									</span>
								) : null}
							</button>
						</div>
					</div>

					<div className="roso-stage-viewport">
						<div
							className={`roso-stage-speaker-rail ${lingering || railIsFallback ? 'is-lingering' : ''}`}
							data-testid="stage-speaker-rail"
						>
							{railTurns.length === 0 ? (
								<span className="roso-stage-speaker-idle">
									<span
										className={`roso-monitor-dot ${paused ? 'idle' : 'ok'}`}
										aria-hidden="true"
									/>
									{paused ? t('挂起', 'Hold') : t('待命', 'Ready')}
								</span>
							) : (
								railTurns.map((turn) => (
									<SpeakerOverridePill
										key={`${turn.track}-${turn.id}`}
										turn={turn}
										turns={turns}
										entities={entities}
										attendees={attendees}
										people={people}
										speakerOrderMap={speakerOrderMap}
										lingering={lingering || railIsFallback}
										onOverrideSpeaker={onOverrideSpeaker}
										onOpenPerson={onOpenPerson}
									/>
								))
							)}
						</div>

						<div ref={viewportRef} className="roso-stage-text-scroll">
							{displayTurns.length === 0 ? (
								<span className="roso-stage-text-body truncate text-basalt-xs text-basalt-muted-foreground">
									{paused
										? t(
												'已暂停 · 音频推流已挂起，继续后追加到同一 WAV',
												'Paused · Audio streaming suspended, resumes into the same recording',
											)
										: mode === 'remote'
											? t(
													'正在监听系统扬声器，声音输入后实时字幕将在此流式呈现…',
													'Listening to system audio. Live captions will stream here…',
												)
											: mode === 'mic'
												? t(
														'正在监听麦克风，开口后实时字幕将在此流式呈现…',
														'Listening to microphone. Live captions will stream here…',
													)
												: t(
														'正在监听双轨语音，开口后实时字幕将在此流式呈现…',
														'Listening to dual-track audio. Live captions will stream here…',
													)}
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

					{liveTranslateAudio && onUpdateLiveTranslate ? (
						<LiveInterpretRibbon
							state={liveTranslateState}
							paused={paused}
							audio={liveTranslateAudio}
							onToggleMute={() =>
								void onUpdateLiveTranslate(meetingId, { muted: !liveTranslateState.muted })
							}
						/>
					) : null}
				</div>
			</section>

			<Dialog open={translationDialogOpen} onOpenChange={setTranslationDialogOpen}>
				<DialogContent size="sm" closeLabel={t('关闭', 'Close')}>
					<DialogHeader>
						<DialogTitle>{t('实时翻译设置', 'Live Translation')}</DialogTitle>
						<DialogDescription>
							{t(
								'开启后将对已定稿的逐字稿异步并行翻译，不阻塞实时字幕与语音识别。',
								'Translates committed transcript turns asynchronously without blocking live captions.',
							)}
						</DialogDescription>
					</DialogHeader>
					<div className="mt-basalt-layout space-y-basalt-layout">
						<Field label={t('开启实时翻译', 'Enable Translation')}>
							<div className="flex items-center justify-between gap-basalt-space-md rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/30 px-3 py-2">
								<Text size="sm" className="font-medium">
									{translation.enabled
										? t('已开启实时翻译', 'Live translation enabled')
										: t('实时翻译已关闭', 'Live translation off')}
								</Text>
								<Switch
									aria-label={t('开启实时翻译', 'Enable Translation')}
									checked={translation.enabled}
									onCheckedChange={(checked) => onUpdateTranslation({ enabled: checked })}
								/>
							</div>
						</Field>

						<Field label={t('目标语言', 'Target Language')}>
							<Select
								value={translation.targetLang}
								onValueChange={(v) =>
									onUpdateTranslation({
										targetLang: v as TranslationSettings['targetLang'],
									})
								}
							>
								<SelectTrigger aria-label={t('目标语言', 'Target Language')}>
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

						<Field label={t('翻译范围', 'Scope')}>
							<SegmentControl
								aria-label={t('翻译范围', 'Scope')}
								value={translation.scope}
								onValueChange={(v) =>
									onUpdateTranslation({ scope: v as TranslationSettings['scope'] })
								}
								options={TRANSLATION_SCOPES.map((item) => ({
									value: item.value,
									label: isEn ? item.labelEn : item.label,
								}))}
							/>
						</Field>
					</div>
					<DialogFooter>
						<Button onClick={() => setTranslationDialogOpen(false)}>{t('完成', 'Done')}</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	)
}

function MeetingTimelineRail({
	model,
	speakerOrderMap,
	viewportSpan,
	syncedTimeMs,
	followLive,
	onScrub,
	onResetLive,
}: {
	model: MeetingTimelineModel
	speakerOrderMap: ReadonlyMap<string, number>
	viewportSpan: { start: number; end: number }
	syncedTimeMs: number
	followLive: boolean
	onScrub: (targetMs: number, dragging: boolean) => void
	onResetLive: () => void
}) {
	const { t } = useI18n()
	const trackRef = useRef<HTMLDivElement>(null)
	const [dragging, setDragging] = useState(false)
	const [hoverRatio, setHoverRatio] = useState<number | null>(null)

	const ratioFromClientY = (clientY: number): number => {
		const el = trackRef.current
		if (!el) return 0
		const rect = el.getBoundingClientRect()
		if (rect.height <= 0) return 0
		return Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
	}

	const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		e.currentTarget.setPointerCapture(e.pointerId)
		const ratio = ratioFromClientY(e.clientY)
		setDragging(true)
		setHoverRatio(ratio)
		onScrub(Math.round(ratio * model.totalMs), false)
	}

	const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		const ratio = ratioFromClientY(e.clientY)
		setHoverRatio(ratio)
		if (dragging) {
			onScrub(Math.round(ratio * model.totalMs), true)
		}
	}

	const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (dragging) {
			if (e.currentTarget.hasPointerCapture(e.pointerId)) {
				e.currentTarget.releasePointerCapture(e.pointerId)
			}
			setDragging(false)
		}
	}

	const activeRatio = hoverRatio
	const activeBin =
		activeRatio !== null && model.bins.length > 0
			? model.bins[
					Math.min(model.bins.length - 1, Math.max(0, Math.floor(activeRatio * model.bins.length)))
				]
			: null
	const activeMs =
		activeRatio !== null ? Math.round(activeRatio * model.totalMs) : Math.round(syncedTimeMs)
	const activeMarker =
		activeRatio !== null
			? ([...model.nodeMarkers].reverse().find((m) => m.startMs <= activeMs + 15_000) ??
				model.nodeMarkers[0])
			: null
	const lensTop = Math.max(0, Math.min(92, viewportSpan.start * 100))
	const lensHeight = Math.max(
		8,
		Math.min(100 - lensTop, (viewportSpan.end - viewportSpan.start) * 100),
	)

	return (
		<aside
			aria-label={t('会议进程时间轴', 'Meeting timeline')}
			data-testid="meeting-timeline-rail"
			className={`roso-timeline-rail ${dragging ? 'is-dragging' : ''}`}
		>
			<span className="roso-rail-clock" title={t('会议开始', 'Start')}>
				00:00
			</span>

			<div
				ref={trackRef}
				role="slider"
				tabIndex={0}
				aria-label={t('拖动导航会议进程', 'Scrub meeting timeline')}
				aria-orientation="vertical"
				aria-valuemin={0}
				aria-valuemax={Math.round(model.totalMs / 1000)}
				aria-valuenow={Math.round(syncedTimeMs / 1000)}
				data-testid="meeting-timeline-track"
				className="roso-rail-track"
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerUp}
				onPointerLeave={() => {
					if (!dragging) setHoverRatio(null)
				}}
				onKeyDown={(e) => {
					const step = Math.max(5000, Math.round(model.totalMs * 0.05))
					if (e.key === 'ArrowDown') {
						e.preventDefault()
						onScrub(syncedTimeMs + step, false)
					} else if (e.key === 'ArrowUp') {
						e.preventDefault()
						onScrub(syncedTimeMs - step, false)
					} else if (e.key === 'End') {
						e.preventDefault()
						onResetLive()
					} else if (e.key === 'Home') {
						e.preventDefault()
						onScrub(0, false)
					}
				}}
			>
				<div
					className={`roso-rail-viewport ${followLive ? 'is-live' : ''}`}
					style={{ top: `${lensTop}%`, height: `${lensHeight}%` }}
					aria-hidden="true"
				/>

				<div className="roso-rail-bars" aria-hidden="true">
					{model.bins.map((bin) => {
						const track = bin.dominantTrack
						const speaker = bin.dominantSpeaker
						const hasSpeech = bin.density > 0 && speaker !== null && track !== null
						const tone = hasSpeech ? speakerTone(track, speaker, speakerOrderMap) : ''
						const widthPct = hasSpeech ? Math.round(18 + bin.density * 82) : 14
						return (
							<div key={bin.index} className="roso-rail-bin">
								<span
									className={`roso-rail-bar ${hasSpeech ? `is-voiced ${tone}` : 'is-silent'}`}
									style={{ width: `${widthPct}%` }}
								/>
							</div>
						)
					})}
				</div>

				{model.nodeMarkers.map((marker) => (
					<span
						key={marker.nodeId}
						className="roso-rail-node-mark"
						style={{ top: `${Math.min(98, Math.max(2, marker.ratio * 100))}%` }}
						title={`${marker.time} · ${marker.title}`}
						aria-hidden="true"
					/>
				))}

				{activeRatio !== null ? (
					<>
						<div
							className="roso-rail-cursor"
							style={{ top: `${activeRatio * 100}%` }}
							aria-hidden="true"
						/>
						<div
							className="roso-rail-tooltip"
							style={{ top: `${Math.max(8, Math.min(92, activeRatio * 100))}%` }}
						>
							<div className="flex items-center gap-1.5">
								<span className="font-basalt-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground">
									{formatDurationClock(Math.round(activeMs / 1000))}
								</span>
								{activeBin?.dominantSpeaker && activeBin.dominantTrack ? (
									<span
										className={`roso-speaker ${speakerTone(activeBin.dominantTrack, activeBin.dominantSpeaker, speakerOrderMap)}`}
									>
										<span className="max-w-[110px] truncate">{activeBin.dominantSpeaker}</span>
									</span>
								) : (
									<span className="text-basalt-xs text-basalt-muted-foreground">
										{t('静音/间隔', 'Silence')}
									</span>
								)}
							</div>
							{activeMarker ? (
								<div className="mt-0.5 max-w-[190px] truncate text-basalt-xs text-basalt-muted-foreground">
									{activeMarker.title}
								</div>
							) : null}
						</div>
					</>
				) : null}
			</div>

			<span className="roso-rail-clock" title={t('当前总时长', 'Total duration')}>
				{formatDurationClock(Math.round(model.totalMs / 1000))}
			</span>

			<button
				type="button"
				data-testid="timeline-reset-live"
				aria-label={t('重置回到最新位置', 'Jump back to live')}
				title={
					followLive
						? t('已同步最新位置', 'Following live')
						: t('点击重置并同步回到最新位置', 'Click to jump back to live')
				}
				className={`roso-rail-live-btn ${followLive ? 'is-live' : 'is-detached'}`}
				onClick={onResetLive}
			>
				{followLive ? (
					<>
						<span className="roso-rail-live-dot" aria-hidden="true" />
						<span>{t('最新', 'Live')}</span>
					</>
				) : (
					<>
						<ArrowDownToLine className="size-basalt-icon-sm shrink-0" />
						<span>{t('最新', 'Live')}</span>
					</>
				)}
			</button>
		</aside>
	)
}

function TurnSpeakerChip({
	turn,
	attendees,
	people,
	onOverrideSpeaker,
	onOpenPerson,
}: {
	turn: TranscriptTurn
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	onOverrideSpeaker?: (input: {
		track: AudioTrack
		currentSpeaker?: string
		targetSpeaker: string
		applyToRecentRun?: boolean
		personId?: string
	}) => Promise<void>
	onOpenPerson?: (personId: string) => void
}) {
	const { t } = useI18n()
	const [open, setOpen] = useState(false)
	const [submitting, setSubmitting] = useState(false)
	const resolved = useMemo(
		() => resolvePersonForSpeaker(turn.speaker, attendees, people),
		[turn.speaker, attendees, people],
	)

	const chipInner = (
		<>
			{resolved ? (
				<PersonAvatar
					name={resolved.name}
					avatar={resolved.avatar}
					personId={resolved.personId}
					email={resolved.email}
					color={resolved.color}
					size="xs"
				/>
			) : null}
			<span className="roso-speaker-name">{turn.speaker}</span>
		</>
	)

	if (!onOverrideSpeaker || people.length === 0) {
		const staticChip = (
			<span
				className={`roso-speaker ${resolved ? 'roso-speaker-with-avatar' : ''}`}
				title={turn.speaker}
				data-testid="transcript-speaker-chip"
			>
				{chipInner}
			</span>
		)
		return resolved ? (
			<PersonHoverCard person={resolved} onOpenPerson={onOpenPerson} side="top">
				{staticChip}
			</PersonHoverCard>
		) : (
			staticChip
		)
	}

	const interactiveChip = (
		<button
			type="button"
			data-testid="transcript-speaker-chip"
			title={t(`${turn.speaker} · 点击关联参会人`, `${turn.speaker} · Click to link attendee`)}
			className={`roso-speaker cursor-pointer transition-opacity hover:opacity-90 ${
				resolved ? 'roso-speaker-with-avatar' : ''
			}`}
		>
			{chipInner}
		</button>
	)

	return (
		<Popover open={open} onOpenChange={setOpen}>
			{resolved && !open ? (
				<PersonHoverCard person={resolved} onOpenPerson={onOpenPerson} side="top">
					<PopoverTrigger asChild>{interactiveChip}</PopoverTrigger>
				</PersonHoverCard>
			) : (
				<PopoverTrigger asChild>{interactiveChip}</PopoverTrigger>
			)}
			<PopoverContent side="bottom" align="start" sideOffset={6} className="w-64 p-0">
				<div className="space-y-1.5 p-basalt-space-md">
					<Text size="xs" bold tone="muted">
						{t('关联此发言人到人物目录', 'Link speaker to directory')}
					</Text>
					<div className="-mx-1 max-h-48 space-y-1 overflow-y-auto px-1 py-0.5">
						{people.map((person) => {
							const isBound = resolved?.personId === person.id
							return (
								<button
									key={person.id}
									type="button"
									disabled={submitting}
									className={`roso-speaker-option ${isBound ? 'is-current' : ''}`}
									onClick={async () => {
										setSubmitting(true)
										try {
											await onOverrideSpeaker({
												track: turn.track,
												currentSpeaker: turn.speaker,
												targetSpeaker: buildSpeakerDisplayForPerson(turn.speaker, person.name),
												applyToRecentRun: true,
												personId: person.id,
											})
											setOpen(false)
										} finally {
											setSubmitting(false)
										}
									}}
								>
									<PersonAvatar
										name={person.name}
										avatar={person.avatar}
										personId={person.id}
										email={person.email}
										color={person.color}
										size="xs"
									/>
									<div className="min-w-0 flex-1 text-left">
										<div className="truncate text-basalt-xs font-medium text-basalt-foreground">
											{person.name}
										</div>
										{person.title ? (
											<div className="truncate text-[11px] text-basalt-muted-foreground">
												{person.title}
											</div>
										) : null}
									</div>
									{isBound ? (
										<Check className="size-basalt-icon-sm shrink-0 text-basalt-link" />
									) : null}
								</button>
							)
						})}
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}

function TranscriptList({
	scrollRef,
	onScroll,
	turns,
	attendees,
	people,
	speakerOrderMap,
	recentCommittedTurnIds,
	translate,
	focus,
	glossary,
	onMouseUp,
	onOverrideSpeaker,
	onOpenPerson,
	onQuickNote,
}: {
	scrollRef: React.RefObject<HTMLDivElement | null>
	onScroll: () => void
	turns: TranscriptTurn[]
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	speakerOrderMap: ReadonlyMap<string, number>
	recentCommittedTurnIds: string[]
	translate: boolean
	focus: string | null
	glossary: string[]
	onMouseUp: () => void
	onOverrideSpeaker?: (input: {
		track: AudioTrack
		currentSpeaker?: string
		targetSpeaker: string
		applyToRecentRun?: boolean
		personId?: string
	}) => Promise<void>
	onOpenPerson?: (personId: string) => void
	onQuickNote: (turnId: string, quote: string, el: HTMLElement) => void
}) {
	const { t } = useI18n()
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
		<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
			<div
				ref={scrollRef}
				onScroll={onScroll}
				className={`min-h-0 flex-1 overflow-y-auto pb-basalt-space-md ${
					turns.length === 0 ? 'flex flex-col justify-center px-basalt-card' : ''
				}`}
				role="document"
				onMouseUp={onMouseUp}
			>
				{turns.length === 0 ? (
					<Empty
						icon={<Mic />}
						title={t('等待音频输入', 'Waiting for Audio')}
						description={t(
							'放心专注现场，也可以随时走神 —— 说话后将实时呈现双轨逐字稿与结构化要点…',
							'Stay present or drift freely — live dual-track transcript and structured notes start as soon as speech begins…',
						)}
						size="sm"
					/>
				) : null}

				{turns.map((turn) => {
					const tone = speakerTone(turn.track, turn.speaker, speakerOrderMap)
					const paragraphs = turn.text.split(/\n{2,}/)
					return (
						<article
							key={turn.id}
							data-turn-id={turn.id}
							data-turn-start-ms={String(turn.startMs)}
							data-turn-end-ms={String(turn.endMs)}
							className={`roso-turn ${tone} ${focus === turn.id ? 'roso-flash' : ''} ${
								recentCommittedSet.has(turn.id) ? 'roso-just-committed' : ''
							}`}
							data-target={`transcript:${turn.id}`}
						>
							<header className="roso-turn-head">
								<TurnSpeakerChip
									turn={turn}
									attendees={attendees}
									people={people}
									onOverrideSpeaker={onOverrideSpeaker}
									onOpenPerson={onOpenPerson}
								/>
								<ParalinguisticBadge paralinguistics={turn.paralinguistics} />
								{turn.overlap ? (
									<Badge tone="warning" variant="soft" className="shrink-0 whitespace-nowrap">
										{t('重叠插话', 'Overlap')}
									</Badge>
								) : null}
								<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
									{turn.at}
								</span>
							</header>
							<div className="roso-reveal roso-turn-action">
								<Button
									variant="ghost"
									size="icon-sm"
									icon={<MessageSquarePlus />}
									aria-label={t(`批注 ${turn.id}`, `Annotate ${turn.id}`)}
									title={t('写 Note', 'Add Note')}
									onClick={(e) => onQuickNote(turn.id, turn.text.slice(0, 60), e.currentTarget)}
								/>
							</div>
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
		</div>
	)
}

function annotationStatusLabel(status: UserAnnotation['status'], locale: UiLocale): string {
	if (locale === 'en') {
		switch (status) {
			case 'pending':
				return 'Queued'
			case 'revising':
				return 'Revising'
			case 'applied':
				return 'Applied'
		}
	}
	switch (status) {
		case 'pending':
			return '排队中'
		case 'revising':
			return 'AI 修订中'
		case 'applied':
			return '已应用'
	}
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
	const { locale, t } = useI18n()
	return (
		<>
			<LayerCard.Body className="flex min-h-0 flex-1 flex-col p-0">
				<div
					className={`flex min-h-0 flex-1 flex-col overflow-y-auto p-basalt-card ${annotations.length === 0 ? '' : 'gap-basalt-space-md'}`}
				>
					{annotations.length === 0 ? (
						<>
							<div className="roso-dock-empty-full">
								<Empty
									size="sm"
									icon={<MessageSquarePlus />}
									title={t('划选文字，写一句 Note', 'Select text to leave a note')}
									description={t(
										'在转录或 Workspace 中选中任意文字，或点块右上角的批注按钮。AI 会插队执行修订，你只负责阅读。',
										'Select any text in the transcript or Workspace, or click a block note button. AI applies revisions in priority.',
									)}
									action={
										<Button size="sm" variant="outline" onClick={onTry}>
											{t('写第一条批注', 'Write First Note')}
										</Button>
									}
								/>
							</div>
							<div className="roso-dock-empty-compact">
								<div className="flex min-w-0 items-center gap-basalt-space-md">
									<span className="inline-flex size-8 shrink-0 items-center justify-center rounded-basalt-md bg-basalt-muted/60 text-basalt-muted-foreground">
										<MessageSquarePlus className="size-basalt-icon" />
									</span>
									<div className="min-w-0">
										<Text size="sm" bold className="truncate">
											{t('划选文字，写一句 Note', 'Select text to leave a note')}
										</Text>
										<Text size="xs" tone="muted" className="line-clamp-1">
											{t(
												'选中转录或 Workspace 任意文字，或点块右上角批注按钮，AI 插队修订。',
												'Select text or click a block note button; AI applies revisions in priority.',
											)}
										</Text>
									</div>
								</div>
								<Button
									size="sm"
									variant="outline"
									className="shrink-0 whitespace-nowrap"
									onClick={onTry}
								>
									{t('写第一条批注', 'Write First Note')}
								</Button>
							</div>
						</>
					) : (
						annotations.map((item) => (
							<LayerCard
								key={item.id}
								padding="sm"
								className="shrink-0 space-y-basalt-space-xs"
								data-testid="annotation-card"
							>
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
										{annotationStatusLabel(item.status, locale)}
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
									<div className="flex items-start gap-basalt-space-md pt-0.5 font-basalt-mono text-basalt-xs text-basalt-muted-foreground">
										<CornerDownRight className="mt-0.5 size-basalt-icon-sm shrink-0" />
										<span className="min-w-0 break-words">{item.result}</span>
									</div>
								) : null}
							</LayerCard>
						))
					)}
				</div>
			</LayerCard.Body>

			{glossary.length > 0 ? (
				<LayerCard.Well className="flex-none">
					<div className="flex flex-wrap items-center gap-1.5">
						<Text size="xs" tone="muted" className="shrink-0 whitespace-nowrap">
							{t(`热词表 (${glossary.length})`, `Glossary (${glossary.length})`)}
						</Text>
						{glossary.slice(-5).map((word) => (
							<Badge key={word} tone="info" className="shrink-0 whitespace-nowrap">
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
	const { isEn, t } = useI18n()
	const [messages, setMessages] = useState<CopilotMessage[]>([])
	const [draft, setDraft] = useState('')
	const [asking, setAsking] = useState(false)
	const ref = useRef<HTMLDivElement>(null)
	const quickPrompts = isEn ? QUICK_PROMPTS_EN : QUICK_PROMPTS_ZH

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
					text:
						err instanceof Error
							? t(`提问失败：${err.message}`, `Failed to ask: ${err.message}`)
							: t('提问失败', 'Failed to ask'),
				},
			])
		} finally {
			setAsking(false)
		}
	}

	return (
		<>
			<LayerCard.Body className="flex min-h-0 flex-1 flex-col p-0">
				<div
					ref={ref}
					className="flex min-h-0 flex-1 flex-col gap-basalt-space-md overflow-y-auto p-basalt-card"
				>
					{messages.length === 0 ? (
						<>
							<div className="roso-dock-empty-full">
								<Empty
									size="sm"
									icon={<Sparkles />}
									title={t('问 Rosō AI', 'Ask Rosō AI')}
									description={t(
										'走神了想补课，或想确认某个结论？随时提问，只读当前上下文不改文档，满意结果一键加入时间线。',
										'Drifted off or want to verify a conclusion? Ask anytime — read-only by default, with one-click insert to the timeline.',
									)}
								/>
							</div>
							<div className="roso-dock-empty-compact">
								<div className="flex min-w-0 items-center gap-basalt-space-md">
									<span className="inline-flex size-8 shrink-0 items-center justify-center rounded-basalt-md bg-basalt-muted/60 text-basalt-muted-foreground">
										<Sparkles className="size-basalt-icon" />
									</span>
									<div className="min-w-0">
										<Text size="sm" bold className="truncate">
											{t('问 Rosō AI', 'Ask Rosō AI')}
										</Text>
										<Text size="xs" tone="muted" className="line-clamp-1">
											{t(
												'走神随时补课，只读当前上下文作答，满意结果一键加入时间线。',
												'Catch up anytime if you drift off; insert helpful answers into the timeline in one click.',
											)}
										</Text>
									</div>
								</div>
							</div>
						</>
					) : (
						messages.map((message) => (
							<LayerCard
								key={message.id}
								padding="sm"
								outlined={message.role === 'user'}
								className="shrink-0 space-y-basalt-space-sm"
							>
								{message.role === 'ai' ? (
									<MarkdownContent content={message.text} />
								) : (
									<Text size="sm" className="whitespace-pre-wrap leading-relaxed">
										{message.text}
									</Text>
								)}
								{message.role === 'ai' ? (
									<Button
										size="sm"
										variant="outline"
										icon={<Plus />}
										onClick={() => void onAdd(message.text)}
									>
										{t('加入时间线', 'Add to Timeline')}
									</Button>
								) : null}
							</LayerCard>
						))
					)}
				</div>
			</LayerCard.Body>

			<LayerCard.Well className="flex-none space-y-basalt-space-sm">
				<div className="flex flex-wrap gap-basalt-space-md">
					{quickPrompts.map((prompt) => (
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
						aria-label={t('提问', 'Ask')}
						placeholder={t('问问这场会…', 'Ask about this meeting…')}
						value={draft}
						className="min-w-0 flex-1"
						onChange={(e) => setDraft(e.target.value)}
					/>
					<Button
						type="submit"
						size="icon"
						icon={<ArrowUp />}
						aria-label={t('发送', 'Send')}
						loading={asking}
						disabled={!draft.trim()}
					/>
				</form>
			</LayerCard.Well>
		</>
	)
}

function LiveStartLobby({
	upcomingMeetings,
	sttConfigured,
	busyAction,
	onCreateAndStart,
	onResumeMeeting,
	onOpenView,
	onOpenAudioSettings,
}: {
	upcomingMeetings: readonly MeetingSummary[]
	sttConfigured: boolean
	busyAction: boolean
	onCreateAndStart?: (input: CreateMeetingFormInput) => Promise<MeetingDetail>
	onResumeMeeting?: (id: string) => Promise<MeetingDetail>
	onOpenView: (view: AppViewTab) => void
	onOpenAudioSettings?: () => void
}) {
	const { locale, t } = useI18n()
	const [scene, setScene] = useState<MeetingScene>('技术评审')
	const [mode, setMode] = useState<RecordingMode>('dual')
	const [title, setTitle] = useState('')
	const [agenda, setAgenda] = useState('')
	const [translationEnabled, setTranslationEnabled] = useState(false)

	const nextMeeting = upcomingMeetings[0] ?? null

	const handleQuickStart = async (event: React.FormEvent) => {
		event.preventDefault()
		if (!onCreateAndStart || busyAction) return
		try {
			await onCreateAndStart({
				title: title.trim(),
				scene,
				mode,
				agenda: agenda.trim(),
				translationEnabled,
			})
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('开始录制失败', 'Failed to start recording'),
			)
		}
	}

	return (
		<div
			className="relative -mx-3 flex min-h-0 flex-1 flex-col gap-basalt-layout overflow-y-auto overscroll-contain px-3 pt-1"
			data-testid="live-start-lobby"
		>
			<PageHeader
				title={t('实时录制', 'Live Session')}
				description={t(
					'从容赴会，专注现场，拥有走神的自由 —— Daemon 后台无感收音，散会即成终稿',
					'Arrive prepared, stay present, keep the freedom to drift — background capture with zero post-meeting chore',
				)}
			/>

			<div className="w-full max-w-4xl space-y-basalt-layout pb-basalt-layout">
				{!sttConfigured ? (
					<LayerCard outlined>
						<LayerCard.Body className="flex flex-wrap items-center justify-between gap-basalt-space-md">
							<div className="min-w-0 space-y-basalt-space-xs">
								<Text size="sm" bold>
									{t('尚未配置语音转录凭证', 'Speech-to-Text not configured')}
								</Text>
								<Text size="xs" tone="muted">
									{t(
										'请先在「语音与音频」配置 Gemini / MAI 密钥或切换离线模拟引擎。',
										'Configure a Gemini/MAI API key or switch to Mock STT in Speech & Audio first.',
									)}
								</Text>
							</div>
							<Button
								variant="outline"
								icon={<Settings2 />}
								className="shrink-0 whitespace-nowrap"
								onClick={() =>
									onOpenAudioSettings ? onOpenAudioSettings() : onOpenView('settings')
								}
							>
								{t('前往配置', 'Configure')}
							</Button>
						</LayerCard.Body>
					</LayerCard>
				) : null}

				{nextMeeting && onResumeMeeting ? (
					<SectionRule
						title={t('下一场待开会议', 'Next Scheduled Meeting')}
						actions={
							<Button
								size="sm"
								variant="ghost"
								icon={<ArrowRight />}
								className="shrink-0 whitespace-nowrap"
								onClick={() => onOpenView('upcoming')}
							>
								{t(
									`全部待开 (${upcomingMeetings.length})`,
									`All Upcoming (${upcomingMeetings.length})`,
								)}
							</Button>
						}
					>
						<LayerCard>
							<LayerCard.Body className="flex flex-wrap items-center justify-between gap-basalt-space-lg">
								<div className="min-w-0 flex-1 space-y-basalt-space-xs">
									<div className="flex flex-wrap items-center gap-basalt-space-sm">
										<CalendarClock className="size-basalt-icon shrink-0 text-basalt-link" />
										<Text size="md" bold className="truncate">
											{nextMeeting.title}
										</Text>
										<Badge tone="neutral">{getSceneLabel(nextMeeting.scene, locale)}</Badge>
										{(nextMeeting.attendees?.length ?? 0) > 0 ? (
											<Badge tone="info">
												{t(
													`${nextMeeting.attendees?.length} 人`,
													`${nextMeeting.attendees?.length} attendees`,
												)}
											</Badge>
										) : null}
									</div>
									<div className="flex flex-wrap items-center gap-basalt-space-md text-basalt-xs text-basalt-muted-foreground">
										{nextMeeting.scheduledStartAt ? (
											<span className="inline-flex items-center gap-1 font-basalt-mono tabular-nums">
												<Clock className="size-basalt-icon-sm shrink-0" />
												{formatScheduledWindow(
													nextMeeting.scheduledStartAt,
													nextMeeting.scheduledEndAt,
												)}
											</span>
										) : null}
										{nextMeeting.agenda ? (
											<span className="line-clamp-1">{nextMeeting.agenda}</span>
										) : null}
									</div>
								</div>
								<Button
									icon={<Radio />}
									className="shrink-0 whitespace-nowrap"
									disabled={busyAction || !sttConfigured}
									onClick={() =>
										void onResumeMeeting(nextMeeting.id).catch((err) =>
											toast.danger(
												err instanceof Error
													? err.message
													: t('开始录制失败', 'Failed to start recording'),
											),
										)
									}
								>
									{t('开始这场会议', 'Start This Meeting')}
								</Button>
							</LayerCard.Body>
						</LayerCard>
					</SectionRule>
				) : null}

				<SectionRule
					title={t('快速发起录制', 'Quick Start Recording')}
					hint={t(
						'选择场景与收音通道，直接进入实时转写与 Live Workspace',
						'Pick a scene and capture mode to start live transcription immediately',
					)}
				>
					<LayerCard data-testid="live-quick-start">
						<LayerCard.Body>
							<form className="space-y-basalt-layout" onSubmit={(e) => void handleQuickStart(e)}>
								<Field label={t('会议场景', 'Scene Template')}>
									<div className="flex flex-wrap gap-basalt-space-sm">
										{MEETING_SCENES.map((item) => (
											<Toggle
												key={item}
												variant="outline"
												pressed={scene === item}
												onPressedChange={() => setScene(item)}
												className="shrink-0 whitespace-nowrap"
											>
												{getSceneLabel(item, locale)}
											</Toggle>
										))}
									</div>
								</Field>

								<div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2">
									<Field label={t('会议标题（可选）', 'Title (optional)')}>
										<Input
											aria-label={t('快速录制标题', 'Quick start meeting title')}
											placeholder={t(
												'留空则按场景与时间自动命名，结束后 AI 自动定稿',
												'Leave blank to auto-name; AI refines title on finish',
											)}
											value={title}
											onChange={(e) => setTitle(e.target.value)}
										/>
									</Field>

									<Field label={t('收音模式', 'Capture Mode')}>
										<SegmentControl
											aria-label={t('快速录制收音模式', 'Quick start capture mode')}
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

								<Field label={t('背景议程（可选）', 'Agenda / Context (optional)')}>
									<Textarea
										aria-label={t('快速录制议程', 'Quick start agenda')}
										rows={2}
										placeholder={t(
											'输入本次讨论主题或关键词，提升实时梳理与专词识别准确度…',
											'Optional topic or key terms to prime live structuring…',
										)}
										value={agenda}
										onChange={(e) => setAgenda(e.target.value)}
									/>
								</Field>

								<div className="flex flex-wrap items-center justify-between gap-basalt-space-md border-t border-basalt-border/70 pt-basalt-space-md">
									<div className="flex items-center gap-basalt-space-md">
										<Switch
											aria-label={t('开启实时文本翻译', 'Enable real-time text translation')}
											checked={translationEnabled}
											onCheckedChange={setTranslationEnabled}
										/>
										<Text size="sm" tone="muted">
											{t('开启实时逐句翻译', 'Enable real-time text translation')}
										</Text>
									</div>
									<div className="flex items-center gap-basalt-space-sm">
										<Button type="button" variant="outline" onClick={() => onOpenView('upcoming')}>
											{t('先去筹备日程', 'Schedule Instead')}
										</Button>
										<Button
											type="submit"
											icon={<Radio />}
											loading={busyAction}
											disabled={!onCreateAndStart || !sttConfigured}
										>
											{t('立即开始录制', 'Start Recording Now')}
										</Button>
									</div>
								</div>
							</form>
						</LayerCard.Body>
					</LayerCard>
				</SectionRule>

				<div
					className="grid grid-cols-1 gap-basalt-space-sm sm:grid-cols-2 lg:grid-cols-4"
					data-testid="live-value-pillars"
				>
					{[
						{
							icon: CalendarClock,
							title: t('更充分的准备', 'Arrive Prepared'),
							desc: t(
								'议程、系列上下文与参会人背景提前就位',
								'Agenda, series context, and attendee backgrounds ready ahead of time',
							),
						},
						{
							icon: AudioLines,
							title: t('真正的现场感', 'Stay Present'),
							desc: t(
								'告别低头狂记，安心参与对话与思考',
								'No frantic note-taking — stay engaged in the conversation',
							),
						},
						{
							icon: Sparkles,
							title: t('走神的自由', 'Freedom to Drift'),
							desc: t(
								'分神或切窗无压力，AI 与时间轴随时接回上下文',
								'Step away or zone out — AI and timeline catch you right back up',
							),
						},
						{
							icon: Check,
							title: t('告别会后整理', 'Zero Cleanup Chore'),
							desc: t(
								'散会自动沉淀纪要、待办与交付文档',
								'Refined notes, actions, and exports ready the moment you finish',
							),
						},
					].map((pillar) => {
						const Icon = pillar.icon
						return (
							<div
								key={pillar.title}
								className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/20 p-basalt-space-md"
							>
								<div className="flex items-center gap-1.5 text-basalt-foreground">
									<Icon className="size-basalt-icon-sm shrink-0 text-basalt-link" />
									<Text size="xs" bold>
										{pillar.title}
									</Text>
								</div>
								<Text size="xs" tone="muted" className="mt-1.5 block leading-relaxed">
									{pillar.desc}
								</Text>
							</div>
						)
					})}
				</div>
			</div>
		</div>
	)
}
