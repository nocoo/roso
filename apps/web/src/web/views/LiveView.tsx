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
	Progress,
	SegmentControl,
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
	Clock,
	CornerDownRight,
	MessageSquarePlus,
	Mic,
	PanelRightClose,
	PanelRightOpen,
	Pause,
	Play,
	Plus,
	Radio,
	Settings2,
	Sparkles,
	Square,
	UserPlus,
} from '@nocoo/basalt/icons'
import {
	memo,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { extractAiHotwordsFromMetadata } from '../../shared/meetingBrief.ts'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import {
	type AiTelemetryEntry,
	type AudioIntelHealth,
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
import { LiveCaptionStage } from '../components/LiveCaptionStage.tsx'
import {
	buildFallbackLiveTranslateState,
	type LiveInterpretAudioHandle,
} from '../components/LiveInterpretDeck.tsx'
import { MarkdownContent } from '../components/MarkdownContent.tsx'
import { PersonAvatar, PersonHoverCard } from '../components/PersonAvatar.tsx'
import type { SpeakerAssignSubmitInput } from '../components/SpeakerAssignPopover.tsx'
import { TranscriptLiveCache } from '../components/TranscriptLiveCache.tsx'
import {
	buildSpeakerOrderMap,
	NoteComposer,
	normalizeSpeakerKey,
	recordingModeLabel,
	speakerTone,
	useSelectionComposer,
} from '../components/ui.tsx'
import {
	VirtualTranscriptList,
	type VirtualTranscriptListHandle,
} from '../components/VirtualTranscriptList.tsx'
import { WorkspaceDoc } from '../components/WorkspaceDoc.tsx'
import { useI18n } from '../i18n.tsx'
import { createSpeakerDisplayLookup } from '../mvvm/speakerIndex.ts'
import {
	type CachedNodeOffset,
	computeTimelineLens,
	computeTrackRatio,
	findActiveNodeMarker,
	findActiveTimelineBin,
	findClosestNodeMsByOffset,
} from '../mvvm/timelineRailViewModel.ts'
import { filterPeopleDirectory, resolveSpeakerDisplay } from '../viewmodels/peopleState.ts'
import {
	type AppViewTab,
	type AutoEndPromptState,
	buildMeetingTimeline,
	deriveLiveStageModels,
	filterUpNextMeetings,
	findMatchingNodeIdByMs,
	findNearestTurnIndexByMs,
	formatDurationClock,
	formatScheduledWindow,
	type IdleWarningState,
	type MeetingTimelineModel,
} from '../viewmodels/sessionState.ts'
import type { CreateMeetingFormInput } from '../viewmodels/useMeetingSessionViewModel.ts'

interface CopilotMessage {
	id: string
	role: 'user' | 'ai'
	text: string
}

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

const EMPTY_UPCOMING: readonly MeetingSummary[] = []
const EMPTY_PEOPLE: readonly PersonProfile[] = []
const EMPTY_TELEMETRY: readonly AiTelemetryEntry[] = []
const EMPTY_TURNS: TranscriptTurn[] = []
const EMPTY_NODES: TimelineNode[] = []
const EMPTY_ENTITIES: WorkspaceEntity[] = []
const EMPTY_ATTENDEES: MeetingAttendee[] = []
const EMPTY_INTERIM: Partial<Record<'mic' | 'remote', TranscriptTurn>> = {}
const ZERO_AUDIO_LEVELS = { mic: 0, remote: 0 }
const IDLE_AI_STATUS = { busy: false, label: '', countdown: 0 }

export function LiveView({
	meeting,
	upcomingMeetings = EMPTY_UPCOMING,
	people = EMPTY_PEOPLE,
	sttConfigured = true,
	interimByTrack = EMPTY_INTERIM,
	recentCommittedTurnIds,
	audioLevels = ZERO_AUDIO_LEVELS,
	aiStatus = IDLE_AI_STATUS,
	aiFocusId,
	captionStageSlot,
	transcriptFooterSlot,
	idleWarning = null,
	autoEndPrompt = null,
	settings = null,
	audioIntelHealth = null,
	telemetry = EMPTY_TELEMETRY,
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
	interimByTrack?: Partial<Record<'mic' | 'remote', TranscriptTurn>>
	recentCommittedTurnIds: string[]
	audioLevels?: { mic: number; remote: number }
	aiStatus?: {
		busy: boolean
		label: string
		countdown: number
		focusId?: string
		toolLabel?: string
	}
	aiFocusId?: string | null
	captionStageSlot?: ReactNode
	transcriptFooterSlot?: ReactNode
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
		input: SpeakerAssignSubmitInput,
	) => Promise<{ updatedCount: number; targetSpeaker: string; matchedPerson?: PersonProfile }>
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
	onAskCopilot: (
		meetingId: string,
		question: string,
		history?: ReadonlyArray<{ role: 'user' | 'ai'; text: string }>,
	) => Promise<string>
	onOpenView: (view: AppViewTab) => void
	onOpenAudioSettings?: () => void
	onBack?: () => void
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const [rail, setRail] = useState<'notes' | 'copilot'>('notes')
	const [railCollapsed, setRailCollapsed] = useState(false)
	const [assistantDialogOpen, setAssistantDialogOpen] = useState(false)
	const [copilotMessages, setCopilotMessages] = useState<CopilotMessage[]>([])
	const [copilotDraft, setCopilotDraft] = useState('')
	const [copilotAsking, setCopilotAsking] = useState(false)
	const [confirmEnd, setConfirmEnd] = useState(false)
	const [followLive, setFollowLive] = useState(true)
	const [syncedTimeMs, setSyncedTimeMs] = useState(0)
	const [viewportSpan, setViewportSpan] = useState<{ start: number; end: number }>({
		start: 0.72,
		end: 1,
	})
	const virtualTranscriptRef = useRef<VirtualTranscriptListHandle>(null)
	const workspaceScrollRef = useRef<HTMLDivElement>(null)
	const workspaceNodeOffsetsRef = useRef<CachedNodeOffset[]>([])
	const workspaceOffsetsDirtyRef = useRef(true)
	const pendingWorkspaceScrollNodeIdRef = useRef<{
		nodeId: string
		behavior: ScrollBehavior
	} | null>(null)
	const transcriptScrollRafRef = useRef<number | null>(null)
	const workspaceScrollRafRef = useRef<number | null>(null)
	const scrollLockRef = useRef<{
		source: 'rail' | null
		until: number
	}>({ source: null, until: 0 })
	const followLiveRef = useRef(followLive)
	followLiveRef.current = followLive
	const programmaticTranscriptTopRef = useRef<number | null>(null)
	const programmaticWorkspaceTopRef = useRef<number | null>(null)
	const composer = useSelectionComposer('transcript')
	const { openFor: openComposerFor, onMouseUp: handleComposerMouseUp } = composer

	const isLiveOrPaused =
		meeting !== null && (meeting.status === 'live' || meeting.status === 'paused')

	useEffect(() => {
		return () => {
			if (transcriptScrollRafRef.current !== null) {
				window.cancelAnimationFrame(transcriptScrollRafRef.current)
			}
			if (workspaceScrollRafRef.current !== null) {
				window.cancelAnimationFrame(workspaceScrollRafRef.current)
			}
		}
	}, [])

	const interimTurns = useMemo(
		() =>
			[interimByTrack.mic, interimByTrack.remote].filter((t): t is TranscriptTurn => Boolean(t)),
		[interimByTrack],
	)

	const turns = meeting?.turns ?? EMPTY_TURNS
	const workspaceNodes = meeting?.workspace.timelineNodes ?? EMPTY_NODES
	const workspaceEntities = meeting?.workspace.entities ?? EMPTY_ENTITIES
	const meetingAttendees = meeting?.attendees ?? EMPTY_ATTENDEES
	const meetingDurationSec = meeting?.durationSec ?? 0

	const timelineModel = useMemo(
		() => buildMeetingTimeline(turns, workspaceNodes, meetingDurationSec, 56),
		[turns, workspaceNodes, meetingDurationSec],
	)

	const timelineTotalMsRef = useRef(timelineModel.totalMs)
	timelineTotalMsRef.current = timelineModel.totalMs
	const turnsRef = useRef(turns)
	turnsRef.current = turns
	const workspaceNodesRef = useRef(workspaceNodes)
	workspaceNodesRef.current = workspaceNodes
	const meetingRef = useRef(meeting)
	meetingRef.current = meeting
	const peopleRef = useRef(people)
	peopleRef.current = people

	const activeNodeId = useMemo(
		() => (workspaceNodes.length > 0 ? findMatchingNodeIdByMs(workspaceNodes, syncedTimeMs) : null),
		[workspaceNodes, syncedTimeMs],
	)

	const lockRailScroll = useCallback((ms = 320) => {
		scrollLockRef.current = { source: 'rail', until: performance.now() + ms }
	}, [])

	const writeWorkspaceScrollTop = useCallback(
		(container: HTMLDivElement, top: number, behavior: ScrollBehavior) => {
			if (behavior === 'auto') {
				const prevTop = container.scrollTop
				container.scrollTop = top
				if (container.scrollTop !== prevTop) {
					programmaticWorkspaceTopRef.current = container.scrollTop
				}
			} else {
				programmaticWorkspaceTopRef.current = null
				container.scrollTo({ top, behavior })
			}
		},
		[],
	)

	const commitViewportSpan = useCallback((start: number, end: number) => {
		setViewportSpan((prev) =>
			Math.abs(prev.start - start) < 0.004 && Math.abs(prev.end - end) < 0.004
				? prev
				: { start, end },
		)
	}, [])

	const scrollTranscriptToMs = useCallback(
		(targetMs: number, behavior: ScrollBehavior = 'smooth') => {
			const currentTurns = turnsRef.current
			if (currentTurns.length === 0) return
			const idx = findNearestTurnIndexByMs(currentTurns, targetMs)
			if (idx < 0) return
			const handle = virtualTranscriptRef.current
			if (!handle) return
			handle.scrollToTurnIndex(idx, behavior)
			if (behavior === 'auto') {
				const scroller = handle.scrollElement
				if (scroller) programmaticTranscriptTopRef.current = scroller.scrollTop
			} else {
				programmaticTranscriptTopRef.current = null
			}
		},
		[],
	)

	const rebuildWorkspaceNodeOffsets = useCallback((): CachedNodeOffset[] => {
		const el = workspaceScrollRef.current
		if (!el) {
			workspaceNodeOffsetsRef.current = []
			workspaceOffsetsDirtyRef.current = false
			return []
		}
		const nodeEls = el.querySelectorAll<HTMLElement>('[data-node-id][data-start-ms]')
		if (nodeEls.length === 0) {
			workspaceNodeOffsetsRef.current = []
			workspaceOffsetsDirtyRef.current = false
			return []
		}
		const containerRect = el.getBoundingClientRect()
		const scrollTop = el.scrollTop
		const offsets: CachedNodeOffset[] = []
		for (const nodeEl of nodeEls) {
			const nodeId = nodeEl.dataset.nodeId
			const rawMs = nodeEl.dataset.startMs
			if (!nodeId || !rawMs) continue
			const startMs = Number(rawMs)
			if (!Number.isFinite(startMs)) continue
			offsets.push({
				nodeId,
				startMs,
				offsetTop: nodeEl.getBoundingClientRect().top - containerRect.top + scrollTop,
			})
		}
		workspaceNodeOffsetsRef.current = offsets
		workspaceOffsetsDirtyRef.current = false
		return offsets
	}, [])

	const scrollWorkspaceToMs = useCallback(
		(targetMs: number, behavior: ScrollBehavior = 'smooth') => {
			const container = workspaceScrollRef.current
			const currentNodes = workspaceNodesRef.current
			if (!container || currentNodes.length === 0) return
			const nodeId = findMatchingNodeIdByMs(currentNodes, targetMs)
			if (!nodeId) return
			const offsets = workspaceOffsetsDirtyRef.current
				? rebuildWorkspaceNodeOffsets()
				: workspaceNodeOffsetsRef.current
			const cached = offsets.find((entry) => entry.nodeId === nodeId)
			if (cached) {
				pendingWorkspaceScrollNodeIdRef.current = null
				const nextTop = Math.max(0, cached.offsetTop - Math.round(container.clientHeight * 0.16))
				writeWorkspaceScrollTop(container, nextTop, behavior)
				return
			}
			const el = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`)
			if (!el) {
				pendingWorkspaceScrollNodeIdRef.current = { nodeId, behavior }
				return
			}
			pendingWorkspaceScrollNodeIdRef.current = null
			const containerRect = container.getBoundingClientRect()
			const elRect = el.getBoundingClientRect()
			const relTop = elRect.top - containerRect.top + container.scrollTop
			const nextTop = Math.max(0, relTop - Math.round(container.clientHeight * 0.16))
			writeWorkspaceScrollTop(container, nextTop, behavior)
		},
		[rebuildWorkspaceNodeOffsets, writeWorkspaceScrollTop],
	)

	const updateViewportFromTranscript = useCallback((): {
		anchorMs: number
		nearBottom: boolean
	} => {
		const totalMs = Math.max(1000, timelineTotalMsRef.current)
		const handle = virtualTranscriptRef.current
		if (!handle) {
			commitViewportSpan(0, 1)
			return { anchorMs: totalMs, nearBottom: true }
		}
		const { anchorMs, startRatio, endRatio, nearBottom } = handle.getViewportTimeRange(totalMs)
		commitViewportSpan(startRatio, endRatio)
		return { anchorMs, nearBottom }
	}, [commitViewportSpan])

	// Reset auto-follow and per-meeting copilot history when switching meeting
	const activeMeetingId = meeting?.id ?? null
	useEffect(() => {
		if (!activeMeetingId) return
		setFollowLive(true)
		setCopilotMessages([])
		setCopilotDraft('')
		setAssistantDialogOpen(false)
	}, [activeMeetingId])

	const handleAutoFollowScroll = useCallback((scrollTop: number) => {
		programmaticTranscriptTopRef.current = scrollTop
	}, [])

	const handleAskCopilotMessage = useCallback(
		async (question: string) => {
			const currentMeeting = meetingRef.current
			const clean = question.trim()
			if (!currentMeeting || !clean || copilotAsking) return
			const qId = String(Date.now())
			const recentHistory = copilotMessages.slice(-8).map((m) => ({ role: m.role, text: m.text }))
			setCopilotMessages((list) => [...list, { id: `${qId}-q`, role: 'user', text: clean }])
			setCopilotDraft('')
			setCopilotAsking(true)
			try {
				const answer = await onAskCopilot(currentMeeting.id, clean, recentHistory)
				setCopilotMessages((list) => [...list, { id: `${qId}-a`, role: 'ai', text: answer }])
			} catch (err) {
				setCopilotMessages((list) => [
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
				setCopilotAsking(false)
			}
		},
		[copilotAsking, copilotMessages, onAskCopilot, t],
	)

	// Auto-follow bottom of transcript when live
	useEffect(() => {
		if (!followLive) return
		const handle = virtualTranscriptRef.current
		if (!handle) return
		handle.scrollToBottom('auto')
		const scroller = handle.scrollElement
		if (scroller) programmaticTranscriptTopRef.current = scroller.scrollTop
		setSyncedTimeMs(timelineModel.totalMs)
		updateViewportFromTranscript()
	}, [followLive, turns.length, timelineModel.totalMs, updateViewportFromTranscript])

	// Auto-follow bottom of Live Workspace when live
	const workspaceRevision = meeting?.workspace.revision ?? 0
	useEffect(() => {
		workspaceOffsetsDirtyRef.current = true
	}, [activeMeetingId, workspaceNodes, workspaceRevision, railCollapsed])

	useEffect(() => {
		const el = workspaceScrollRef.current
		if (!el || typeof ResizeObserver === 'undefined') return
		const markDirty = () => {
			workspaceOffsetsDirtyRef.current = true
		}
		const observer = new ResizeObserver(markDirty)
		observer.observe(el)
		if (el.firstElementChild) {
			observer.observe(el.firstElementChild)
		}
		return () => observer.disconnect()
	}, [activeMeetingId, isLiveOrPaused])

	useEffect(() => {
		const pending = pendingWorkspaceScrollNodeIdRef.current
		if (!pending || pending.nodeId !== activeNodeId) return
		const container = workspaceScrollRef.current
		if (!container) return
		pendingWorkspaceScrollNodeIdRef.current = null
		const offsets = rebuildWorkspaceNodeOffsets()
		const cached = offsets.find((entry) => entry.nodeId === pending.nodeId)
		if (!cached) return
		const nextTop = Math.max(0, cached.offsetTop - Math.round(container.clientHeight * 0.16))
		writeWorkspaceScrollTop(container, nextTop, pending.behavior)
	}, [activeNodeId, rebuildWorkspaceNodeOffsets, writeWorkspaceScrollTop])

	useEffect(() => {
		if (!followLive) return
		const el = workspaceScrollRef.current
		if (!el) return
		writeWorkspaceScrollTop(el, el.scrollHeight, 'auto')
	}, [followLive, workspaceNodes.length, workspaceRevision, writeWorkspaceScrollTop])

	const handleTranscriptScroll = useCallback(() => {
		if (transcriptScrollRafRef.current !== null) return
		transcriptScrollRafRef.current = window.requestAnimationFrame(() => {
			transcriptScrollRafRef.current = null
			const handle = virtualTranscriptRef.current
			if (!handle) return
			const scroller = handle.scrollElement
			if (scroller && programmaticTranscriptTopRef.current !== null) {
				const isProgrammaticEcho =
					Math.abs(scroller.scrollTop - programmaticTranscriptTopRef.current) <= 4
				programmaticTranscriptTopRef.current = null
				if (isProgrammaticEcho) {
					return
				}
			}
			const lock = scrollLockRef.current
			if (lock.source === 'rail' && performance.now() < lock.until) {
				return
			}
			const { anchorMs, nearBottom } = updateViewportFromTranscript()
			setFollowLive(nearBottom)
			setSyncedTimeMs(anchorMs)
			if (nearBottom) {
				const ws = workspaceScrollRef.current
				if (ws) writeWorkspaceScrollTop(ws, ws.scrollHeight, 'auto')
			} else {
				scrollWorkspaceToMs(anchorMs, 'auto')
			}
		})
	}, [scrollWorkspaceToMs, updateViewportFromTranscript, writeWorkspaceScrollTop])

	const handleWorkspaceScroll = useCallback(() => {
		if (workspaceScrollRafRef.current !== null) return
		workspaceScrollRafRef.current = window.requestAnimationFrame(() => {
			workspaceScrollRafRef.current = null
			const el = workspaceScrollRef.current
			if (!el) return
			if (programmaticWorkspaceTopRef.current !== null) {
				const isProgrammaticEcho = Math.abs(el.scrollTop - programmaticWorkspaceTopRef.current) <= 4
				programmaticWorkspaceTopRef.current = null
				if (isProgrammaticEcho) {
					return
				}
			}
			const lock = scrollLockRef.current
			if (lock.source === 'rail' && performance.now() < lock.until) {
				return
			}
			const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
			if (nearBottom && followLiveRef.current) {
				return
			}
			setFollowLive(nearBottom)
			const offsets = workspaceOffsetsDirtyRef.current
				? rebuildWorkspaceNodeOffsets()
				: workspaceNodeOffsetsRef.current
			if (offsets.length === 0) return
			const probeY = el.scrollTop + el.clientHeight * 0.25
			const bestMs = findClosestNodeMsByOffset(offsets, probeY)
			if (bestMs === null) return
			const targetMs = nearBottom ? timelineTotalMsRef.current : bestMs
			setSyncedTimeMs(targetMs)
			if (nearBottom) {
				const handle = virtualTranscriptRef.current
				if (handle) {
					handle.scrollToBottom('auto')
					const scroller = handle.scrollElement
					if (scroller) programmaticTranscriptTopRef.current = scroller.scrollTop
				}
				updateViewportFromTranscript()
			} else {
				scrollTranscriptToMs(targetMs, 'auto')
				updateViewportFromTranscript()
			}
		})
	}, [rebuildWorkspaceNodeOffsets, scrollTranscriptToMs, updateViewportFromTranscript])

	const handleTimelineScrub = useCallback(
		(targetMs: number, dragging: boolean) => {
			const totalMs = timelineTotalMsRef.current
			const clampedMs = Math.max(0, Math.min(totalMs, targetMs))
			const atLiveEdge = clampedMs >= totalMs - 500
			setFollowLive(atLiveEdge)
			setSyncedTimeMs(clampedMs)
			const ratio = clampedMs / Math.max(1000, totalMs)
			commitViewportSpan(Math.max(0, ratio - 0.08), Math.min(1, ratio + 0.08))
			const prefersReducedMotion =
				typeof window !== 'undefined' &&
				window.matchMedia('(prefers-reduced-motion: reduce)').matches
			const behavior: ScrollBehavior = dragging || prefersReducedMotion ? 'auto' : 'smooth'
			if (behavior === 'smooth') {
				lockRailScroll(360)
			}
			if (atLiveEdge) {
				const handle = virtualTranscriptRef.current
				if (handle) {
					handle.scrollToBottom(behavior)
					if (behavior === 'auto' && handle.scrollElement) {
						programmaticTranscriptTopRef.current = handle.scrollElement.scrollTop
					} else {
						programmaticTranscriptTopRef.current = null
					}
				}
				const ws = workspaceScrollRef.current
				if (ws) writeWorkspaceScrollTop(ws, ws.scrollHeight, behavior)
			} else {
				scrollTranscriptToMs(clampedMs, behavior)
				scrollWorkspaceToMs(clampedMs, behavior)
			}
		},
		[
			commitViewportSpan,
			lockRailScroll,
			scrollTranscriptToMs,
			scrollWorkspaceToMs,
			writeWorkspaceScrollTop,
		],
	)

	const resetToLive = useCallback(() => {
		pendingWorkspaceScrollNodeIdRef.current = null
		setFollowLive(true)
		setSyncedTimeMs(timelineTotalMsRef.current)
		const prefersReducedMotion =
			typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
		const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth'
		if (behavior === 'smooth') {
			lockRailScroll(360)
		}
		const handle = virtualTranscriptRef.current
		if (handle) {
			handle.scrollToBottom(behavior)
			if (behavior === 'auto' && handle.scrollElement) {
				programmaticTranscriptTopRef.current = handle.scrollElement.scrollTop
			} else {
				programmaticTranscriptTopRef.current = null
			}
		}
		updateViewportFromTranscript()
		const ws = workspaceScrollRef.current
		if (ws) {
			writeWorkspaceScrollTop(ws, ws.scrollHeight, behavior)
		}
	}, [lockRailScroll, updateViewportFromTranscript, writeWorkspaceScrollTop])

	const committedSpeakerOrderMap = useMemo(() => buildSpeakerOrderMap(turns), [turns])
	const stageSpeakerOrderMap = useMemo(() => {
		if (interimTurns.length === 0) return committedSpeakerOrderMap
		const hasNewSpeaker = interimTurns.some((turn) => {
			if (turn.track !== 'remote') return false
			const key = normalizeSpeakerKey(turn.speaker)
			return Boolean(key) && !committedSpeakerOrderMap.has(key)
		})
		return hasNewSpeaker
			? buildSpeakerOrderMap([...turns, ...interimTurns])
			: committedSpeakerOrderMap
	}, [committedSpeakerOrderMap, turns, interimTurns])

	const aiHotwords = useMemo(
		() => extractAiHotwordsFromMetadata(meeting?.metadata),
		[meeting?.metadata],
	)

	const handleOverrideSpeaker = useCallback(
		async (input: SpeakerAssignSubmitInput) => {
			const currentMeeting = meetingRef.current
			if (!onOverrideSpeaker || !currentMeeting) return
			try {
				const res = await onOverrideSpeaker(currentMeeting.id, input)
				const cleanSpeaker =
					res.matchedPerson?.name ??
					resolveSpeakerDisplay(
						res.targetSpeaker,
						currentMeeting.attendees ?? EMPTY_ATTENDEES,
						peopleRef.current,
						currentMeeting.workspace.entities ?? EMPTY_ENTITIES,
					).displayName
				notify(
					res.matchedPerson
						? res.updatedCount > 0
							? t(
									`已关联到 ${res.matchedPerson.name}（更新 ${res.updatedCount} 条发言）`,
									`Linked to ${res.matchedPerson.name} (${res.updatedCount} turns updated)`,
								)
							: t(
									`已关联当前说话人为 ${res.matchedPerson.name}`,
									`Active speaker linked to ${res.matchedPerson.name}`,
								)
						: res.updatedCount > 0
							? t(
									`说话人已修正为 ${cleanSpeaker}（更新 ${res.updatedCount} 条发言）`,
									`Speaker updated to ${cleanSpeaker} (${res.updatedCount} turns updated)`,
								)
							: t(
									`后续说话人已切换为 ${cleanSpeaker}`,
									`Active speaker switched to ${cleanSpeaker}`,
								),
				)
			} catch (err) {
				toast.danger(
					err instanceof Error ? err.message : t('修正说话人失败', 'Failed to update speaker'),
				)
			}
		},
		[onOverrideSpeaker, notify, t],
	)

	const handleLinkPerson = useCallback(
		async (person: PersonProfile) => {
			const currentMeeting = meetingRef.current
			if (!onLinkPerson || !currentMeeting) return
			try {
				await onLinkPerson(currentMeeting.id, person.id)
				notify(t(`已将「${person.name}」关联到本场会议`, `Linked "${person.name}" to this meeting`))
			} catch (err) {
				toast.danger(
					err instanceof Error ? err.message : t('关联参会人失败', 'Failed to link attendee'),
				)
			}
		},
		[onLinkPerson, notify, t],
	)

	const handleQuickTranscriptNote = useCallback(
		(turnId: string, quote: string, el: HTMLElement) => {
			openComposerFor({ scope: 'transcript', targetId: turnId, quote }, el)
		},
		[openComposerFor],
	)

	const handleWorkspaceNote = useCallback(
		(targetId: string, quote: string, element: HTMLElement) => {
			openComposerFor({ scope: 'workspace', targetId, quote }, element)
		},
		[openComposerFor],
	)

	const handleToggleWorkspaceAction = useCallback(
		(actionId: string) => {
			const currentMeeting = meetingRef.current
			if (!currentMeeting) return
			void onToggleAction(currentMeeting.id, actionId)
		},
		[onToggleAction],
	)

	const handleSelectWorkspaceNode = useCallback(
		(_node: TimelineNode, startMs: number | null) => {
			if (startMs === null) return
			handleTimelineScrub(startMs, false)
		},
		[handleTimelineScrub],
	)

	const handleUpdateMeetingTranslation = useCallback(
		(patch: Partial<TranslationSettings>) => {
			const currentMeeting = meetingRef.current
			if (!currentMeeting) return
			void onUpdateTranslation(currentMeeting.id, patch)
		},
		[onUpdateTranslation],
	)

	const handleIdleKeepAlive = useCallback(() => {
		const currentMeeting = meetingRef.current
		if (!onKeepAlive || !currentMeeting) return
		void onKeepAlive(currentMeeting.id).then(
			() => notify(t('已重置静音检测计时，继续录制', 'Idle timer reset, continuing recording')),
			(err) =>
				toast.danger(
					err instanceof Error ? err.message : t('重置计时失败', 'Failed to reset timer'),
				),
		)
	}, [onKeepAlive, notify, t])

	const handleAutoEndKeepRecording = useCallback(() => {
		const currentMeeting = meetingRef.current
		if (!currentMeeting) return
		void onKeepAlive?.(currentMeeting.id)
			.then(() => {
				notify(t('已取消自动结束，继续录制', 'Auto-end cancelled; continuing recording'))
			})
			.catch(() => {})
	}, [onKeepAlive, notify, t])

	const handleEndMeetingNow = useCallback(() => {
		const currentMeeting = meetingRef.current
		if (!currentMeeting) return
		void onEnd(currentMeeting.id).then(
			() =>
				notify(
					t(
						'录制已结束 · 音频已封存，终版纪要与标题正在后台生成',
						'Recording ended · audio sealed, generating final notes',
					),
				),
			(err) =>
				toast.danger(err instanceof Error ? err.message : t('结束录制失败', 'Failed to end')),
		)
	}, [onEnd, notify, t])

	const handleOpenSettings = useCallback(() => {
		onOpenView('settings')
	}, [onOpenView])

	const handleNotesTry = useCallback(() => {
		setAssistantDialogOpen(false)
		const firstTurn = turnsRef.current[0]
		const targetEl =
			document.querySelector<HTMLElement>('[data-target^="workspace:"]') ?? document.body
		openComposerFor(
			{
				scope: firstTurn ? 'transcript' : 'workspace',
				targetId: firstTurn ? firstTurn.id : 'summary',
				quote: firstTurn ? firstTurn.text.slice(0, 40) : t('全局总览', 'Overview'),
			},
			targetEl,
		)
	}, [openComposerFor, t])

	const handleCopilotAdd = useCallback(
		async (text: string) => {
			const currentMeeting = meetingRef.current
			if (!currentMeeting) return
			const lastNode =
				currentMeeting.workspace.timelineNodes[currentMeeting.workspace.timelineNodes.length - 1]
			await onSubmitAnnotation({
				meetingId: currentMeeting.id,
				scope: 'workspace',
				targetId: lastNode?.id ?? 'summary',
				quote: t('Rosō AI 问答摘录', 'Rosō AI excerpt'),
				note: text,
			})
			setRail('notes')
			notify(t('已交给 AI 写入时间线', 'Sent to AI for timeline'))
		},
		[onSubmitAnnotation, notify, t],
	)

	const meetingMode = meeting?.mode ?? null
	const effectiveLiveTranslateState = useMemo(() => {
		if (liveTranslateState) return liveTranslateState
		if (!activeMeetingId || !meetingMode) return null
		return buildFallbackLiveTranslateState(
			activeMeetingId,
			meetingMode,
			settings,
			helperPlaybackSupported,
		)
	}, [liveTranslateState, activeMeetingId, meetingMode, settings, helperPlaybackSupported])

	const stageModels = useMemo(
		() =>
			deriveLiveStageModels({
				settings,
				audioIntelHealth,
				telemetry,
				aiStatus,
				paused: meeting?.status === 'paused',
				interimActive: interimTurns.length > 0,
				audioActive:
					meeting?.status !== 'paused' && (audioLevels.mic > 0.03 || audioLevels.remote > 0.03),
				remoteAudioActive: meeting?.status !== 'paused' && audioLevels.remote > 0.03,
				translateEnabled: Boolean(meeting?.translation.enabled),
				locale,
			}),
		[
			settings,
			audioIntelHealth,
			telemetry,
			aiStatus,
			meeting?.status,
			meeting?.translation.enabled,
			interimTurns.length,
			audioLevels.mic,
			audioLevels.remote,
			locale,
		],
	)

	if (!meeting || !isLiveOrPaused || !effectiveLiveTranslateState) {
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
	const effectiveFocusId = aiFocusId !== undefined ? aiFocusId : (aiStatus.focusId ?? null)
	const pendingCount = meeting.annotations.filter((item) => item.status !== 'applied').length
	const activeIdleWarning =
		!paused && idleWarning && idleWarning.meetingId === meeting.id ? idleWarning : null
	const activeAutoEndPrompt =
		!paused && autoEndPrompt && autoEndPrompt.meetingId === meeting.id ? autoEndPrompt : null
	const latestCommittedTurn = meeting.turns[meeting.turns.length - 1] ?? null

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
								className="mt-1 shrink-0 text-basalt-muted-foreground hover:text-basalt-foreground"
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
							attendees={meetingAttendees}
							people={people}
							onLinkPerson={onLinkPerson ? handleLinkPerson : undefined}
							onOpenPerson={onOpenPerson}
						/>
						{railCollapsed ? (
							<Button
								variant="outline"
								icon={<PanelRightOpen />}
								className="roso-desktop-rail-toggle"
								aria-label={t('展开批注面板', 'Expand notes panel')}
								onClick={() => setRailCollapsed(false)}
							>
								{pendingCount > 0 ? `${t('批注', 'Notes')} · ${pendingCount}` : t('批注', 'Notes')}
							</Button>
						) : null}

						<Button
							variant="secondary"
							icon={paused ? <Play /> : <Pause />}
							onClick={() => void onPauseOrResume(meeting.id, meeting.status)}
						>
							{paused ? t('继续', 'Resume') : t('暂停', 'Pause')}
						</Button>
						<Button
							variant="destructive"
							icon={<Square />}
							loading={busyAction}
							onClick={() => setConfirmEnd(true)}
						>
							{t('结束', 'End')}
						</Button>
					</>
				}
			/>

			{captionStageSlot ?? (
				<LiveCaptionStage
					meetingId={meeting.id}
					meetingStatus={meeting.status}
					durationSec={meeting.durationSec}
					updatedAt={meeting.updatedAt}
					interimTurns={interimTurns}
					latestCommittedTurn={latestCommittedTurn}
					turns={turns}
					entities={workspaceEntities}
					attendees={meetingAttendees}
					people={people}
					speakerOrderMap={stageSpeakerOrderMap}
					mode={meeting.mode}
					paused={paused}
					translation={meeting.translation}
					settings={settings}
					liveTranslateState={effectiveLiveTranslateState}
					liveTranslateAudio={liveTranslateAudio}
					helperPlaybackSupported={helperPlaybackSupported}
					stageModels={stageModels}
					telemetry={telemetry}
					onUpdateTranslation={handleUpdateMeetingTranslation}
					onUpdateLiveTranslate={onUpdateLiveTranslate}
					onFlushLiveTranslate={onFlushLiveTranslate}
					onOpenSettings={handleOpenSettings}
					onOverrideSpeaker={onOverrideSpeaker ? handleOverrideSpeaker : undefined}
					onOpenPerson={onOpenPerson}
				/>
			)}

			{activeIdleWarning ? (
				<IdleWarningBanner
					warning={activeIdleWarning}
					busyAction={busyAction}
					onKeepAlive={handleIdleKeepAlive}
					onEndNow={handleEndMeetingNow}
				/>
			) : null}

			<div
				data-testid="live-columns-grid"
				data-rail-collapsed={railCollapsed ? 'true' : 'false'}
				className="roso-live-grid"
			>
				<LayerCard className="roso-live-pane">
					<LayerCard.Header divided className="min-h-16 shrink-0 gap-basalt-space-sm">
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
								className="ml-auto"
								onClick={resetToLive}
							>
								{t('回到最新', 'Jump to Live')}
							</Button>
						) : null}
					</LayerCard.Header>
					<div data-live-panel-body="" className="flex min-h-0 flex-1 flex-col">
						<div className="roso-transcript-shell flex min-h-0 flex-1">
							<MeetingTimelineRail
								model={timelineModel}
								speakerOrderMap={committedSpeakerOrderMap}
								attendees={meetingAttendees}
								people={people}
								entities={workspaceEntities}
								viewportSpan={viewportSpan}
								syncedTimeMs={syncedTimeMs}
								followLive={followLive}
								onScrub={handleTimelineScrub}
								onResetLive={resetToLive}
							/>
							<VirtualTranscriptList
								ref={virtualTranscriptRef}
								variant="live"
								turns={turns}
								entities={workspaceEntities}
								attendees={meetingAttendees}
								people={people}
								speakerOrderMap={committedSpeakerOrderMap}
								recentCommittedTurnIds={recentCommittedTurnIds}
								showTranslation={translate}
								translationSettings={meeting.translation}
								focusedTurnId={effectiveFocusId}
								glossary={glossary}
								stickToBottom={followLive}
								footerSlot={
									transcriptFooterSlot ?? (
										<TranscriptLiveCache
											meetingId={meeting.id}
											meetingStatus={meeting.status}
											interimTurns={interimTurns}
											turns={turns}
											entities={workspaceEntities}
											attendees={meetingAttendees}
											people={people}
											speakerOrderMap={stageSpeakerOrderMap}
											mode={meeting.mode}
											paused={paused}
										/>
									)
								}
								emptySlot={
									<Empty
										icon={<Mic />}
										title={t('等待音频输入', 'Waiting for Audio')}
										description={t(
											'放心专注现场，也可以随时走神 —— 说话后将实时呈现双轨逐字稿与结构化要点…',
											'Stay present or drift freely — live dual-track transcript and structured notes start as soon as speech begins…',
										)}
										size="sm"
									/>
								}
								onScroll={handleTranscriptScroll}
								onAutoFollowScroll={handleAutoFollowScroll}
								onMouseUp={handleComposerMouseUp}
								onOverrideSpeaker={onOverrideSpeaker ? handleOverrideSpeaker : undefined}
								onOpenPerson={onOpenPerson}
								onQuickNote={handleQuickTranscriptNote}
							/>
						</div>
					</div>
				</LayerCard>

				<LayerCard className="roso-live-pane">
					<LayerCard.Header divided className="min-h-16 shrink-0 gap-basalt-space-sm">
						<LayerCard.Title title={t('实时纪要 · AI 单一写入', 'Live notes · AI single-writer')}>
							Live Workspace
						</LayerCard.Title>
						{!followLive && workspaceNodes.length > 0 ? (
							<Badge tone="info" className="ml-auto font-basalt-mono tabular-nums">
								{t('同步', 'Sync')} · {formatDurationClock(Math.round(syncedTimeMs / 1000))}
							</Badge>
						) : null}
					</LayerCard.Header>
					<div data-live-panel-body="" className="flex min-h-0 flex-1 flex-col">
						<div
							ref={workspaceScrollRef}
							onScroll={handleWorkspaceScroll}
							className="relative min-h-0 flex-1 overflow-y-auto p-basalt-card"
							role="document"
							onMouseUp={handleComposerMouseUp}
						>
							<WorkspaceDoc
								nodes={workspaceNodes}
								summary={meeting.workspace.executiveSummary}
								entities={workspaceEntities}
								attendees={meetingAttendees}
								people={people}
								focus={effectiveFocusId}
								activeNodeId={activeNodeId}
								scene={meeting.scene}
								onToggle={handleToggleWorkspaceAction}
								onNote={handleWorkspaceNote}
								onSelectNode={handleSelectWorkspaceNode}
								onOpenPerson={onOpenPerson}
							/>
						</div>
					</div>
				</LayerCard>

				{railCollapsed ? null : (
					<LayerCard className="roso-live-rail-card">
						<LayerCard.Header divided className="min-h-16 shrink-0 gap-basalt-space-sm">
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
								aiHotwords={aiHotwords}
								glossary={glossary}
								onTry={handleNotesTry}
							/>
						) : (
							<CopilotRail
								messages={copilotMessages}
								draft={copilotDraft}
								asking={copilotAsking}
								onDraftChange={setCopilotDraft}
								onAsk={handleAskCopilotMessage}
								onAdd={handleCopilotAdd}
							/>
						)}
					</LayerCard>
				)}
			</div>

			<div
				data-testid="live-narrow-assistant-bar"
				className="roso-live-narrow-bar"
				role="region"
				aria-label={t('Rosō AI 与批注快捷入口', 'Rosō AI & Notes launcher')}
			>
				<button
					type="button"
					data-testid="narrow-open-copilot"
					className="roso-narrow-ai-trigger basalt-focus"
					onClick={() => {
						setRail('copilot')
						setAssistantDialogOpen(true)
					}}
				>
					<Sparkles className="size-basalt-icon shrink-0 text-basalt-link" />
					<span className="min-w-0 flex-1 truncate text-left">
						{t(
							'问 Rosō AI… 走神补课、查结论、一键写入时间线',
							'Ask Rosō AI… catch up or query live context',
						)}
					</span>
					{copilotMessages.length > 0 ? (
						<Badge tone="info" className="shrink-0">
							{copilotMessages.length}
						</Badge>
					) : null}
				</button>
				<Button
					variant="outline"
					size="sm"
					icon={<MessageSquarePlus />}
					data-testid="narrow-open-notes"
					onClick={() => {
						setRail('notes')
						setAssistantDialogOpen(true)
					}}
				>
					{pendingCount > 0
						? `${t('批注', 'Notes')} · ${pendingCount}`
						: meeting.annotations.length > 0
							? `${t('批注', 'Notes')} (${meeting.annotations.length})`
							: t('批注', 'Notes')}
				</Button>
			</div>

			<Dialog open={assistantDialogOpen} onOpenChange={setAssistantDialogOpen}>
				<DialogContent
					size="lg"
					closeLabel={t('关闭', 'Close')}
					data-testid="live-assistant-dialog"
					className="flex h-[min(78dvh,660px)] flex-col gap-0 overflow-hidden p-0"
				>
					<DialogHeader className="flex flex-row items-center justify-between gap-basalt-space-sm border-b border-basalt-border px-basalt-card py-3 pr-12">
						<DialogTitle className="shrink-0 text-basalt-base">
							{rail === 'notes' ? t('批注', 'Notes') : 'Rosō AI'}
						</DialogTitle>
						<DialogDescription className="sr-only">
							{t('查看或提交会议批注，以及向 Rosō AI 提问', 'Manage meeting notes or ask Rosō AI')}
						</DialogDescription>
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
					</DialogHeader>
					<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
						{rail === 'notes' ? (
							<NotesRail
								annotations={meeting.annotations}
								aiHotwords={aiHotwords}
								glossary={glossary}
								onTry={handleNotesTry}
							/>
						) : (
							<CopilotRail
								messages={copilotMessages}
								draft={copilotDraft}
								asking={copilotAsking}
								onDraftChange={setCopilotDraft}
								onAsk={handleAskCopilotMessage}
								onAdd={handleCopilotAdd}
							/>
						)}
					</div>
				</DialogContent>
			</Dialog>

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
						<Button variant="outline" onClick={() => setConfirmEnd(false)}>
							{t('继续开会', 'Keep Recording')}
						</Button>
						<Button
							variant="destructive"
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
					onKeepRecording={handleAutoEndKeepRecording}
					onEndNow={handleEndMeetingNow}
				/>
			) : null}
		</div>
	)
}

function useRemainingSeconds(autoEndAtMs: number): number {
	const [remainingSec, setRemainingSec] = useState(() =>
		Math.max(0, Math.ceil((autoEndAtMs - Date.now()) / 1000)),
	)

	useEffect(() => {
		let timerId: number | null = null
		const tick = () => {
			const remainingMs = autoEndAtMs - Date.now()
			const next = Math.max(0, Math.ceil(remainingMs / 1000))
			setRemainingSec((prev) => (prev === next ? prev : next))
			if (remainingMs <= 0) return
			// Align wakeup to the next integer-second drop so the leaf renders at most once per second.
			const nextDropMs = remainingMs - (next - 1) * 1000
			timerId = window.setTimeout(tick, Math.max(20, Math.min(1000, nextDropMs)))
		}
		tick()
		return () => {
			if (timerId !== null) window.clearTimeout(timerId)
		}
	}, [autoEndAtMs])

	return remainingSec
}

const IdleCountdownClock = memo(function IdleCountdownClock({
	autoEndAtMs,
}: {
	autoEndAtMs: number
}) {
	const remainingSec = useRemainingSeconds(autoEndAtMs)
	return (
		<strong className="font-basalt-mono tabular-nums text-basalt-foreground">
			{formatDurationClock(remainingSec)}
		</strong>
	)
})

const IdleWarningBanner = memo(function IdleWarningBanner({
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
	const idleMins = Math.max(1, Math.floor(warning.idleSec / 60))

	return (
		<div role="alert" data-testid="idle-warning-banner" className="roso-idle-banner">
			<div className="flex min-w-0 items-center gap-basalt-space-lg">
				<AlertTriangle className="size-basalt-icon-lg shrink-0 text-basalt-warning" />
				<Text size="sm" className="min-w-0 truncate">
					{isEn ? (
						<>
							No new transcript for {idleMins} min. Auto-ending in{' '}
							<IdleCountdownClock autoEndAtMs={warning.autoEndAtMs} />
						</>
					) : (
						<>
							已连续 {idleMins} 分钟未检测到新转录，将于{' '}
							<IdleCountdownClock autoEndAtMs={warning.autoEndAtMs} /> 后自动结束并成稿
						</>
					)}
				</Text>
			</div>
			<div className="flex shrink-0 items-center gap-basalt-space-sm">
				<Button size="sm" variant="outline" onClick={onKeepAlive}>
					{t('继续录制', 'Keep Recording')}
				</Button>
				<Button size="sm" variant="destructive" loading={busyAction} onClick={onEndNow}>
					{t('立即结束', 'End Now')}
				</Button>
			</div>
		</div>
	)
})

const AutoEndCountdownText = memo(function AutoEndCountdownText({
	autoEndAtMs,
}: {
	autoEndAtMs: number
}) {
	const remainingSec = useRemainingSeconds(autoEndAtMs)
	return (
		<strong className="font-basalt-mono tabular-nums text-basalt-foreground">
			{remainingSec}s
		</strong>
	)
})

const AutoEndCountdownProgress = memo(function AutoEndCountdownProgress({
	autoEndAtMs,
	countdownSec,
}: {
	autoEndAtMs: number
	countdownSec: number
}) {
	const { t } = useI18n()
	const remainingSec = useRemainingSeconds(autoEndAtMs)
	const totalSec = Math.max(1, countdownSec)
	const progressPct = Math.max(0, Math.min(100, Math.round((remainingSec / totalSec) * 100)))
	return (
		<Progress
			size="sm"
			value={progressPct}
			aria-label={t('自动结束倒计时', 'Auto-end countdown')}
		/>
	)
})

const AutoEndConfirmLabel = memo(function AutoEndConfirmLabel({
	autoEndAtMs,
	isEn,
}: {
	autoEndAtMs: number
	isEn: boolean
}) {
	const remainingSec = useRemainingSeconds(autoEndAtMs)
	return <>{isEn ? `End & Summarize (${remainingSec}s)` : `结束并总结 (${remainingSec}s)`}</>
})

const AutoEndPromptDialog = memo(function AutoEndPromptDialog({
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

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onKeepRecording()
			}}
		>
			<DialogContent size="md" showCloseButton={false} data-testid="auto-end-dialog">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-basalt-space-lg">
						<Sparkles className="size-basalt-icon-lg shrink-0 text-basalt-link" />
						<span>{t('检测到会议似乎已结束', 'Meeting Seems to Have Ended')}</span>
					</DialogTitle>
					<DialogDescription>
						{isEn ? (
							<>
								Audio has stopped after closing remarks. Ending and summarizing automatically in{' '}
								<AutoEndCountdownText autoEndAtMs={prompt.autoEndAtMs} /> unless you choose to keep
								recording.
							</>
						) : (
							<>
								已检测到告别结束语义且声音停止，若无操作将于{' '}
								<AutoEndCountdownText autoEndAtMs={prompt.autoEndAtMs} /> 后自动结束并总结会议。
							</>
						)}
					</DialogDescription>
				</DialogHeader>
				<div className="space-y-basalt-space-lg">
					<div className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/45 px-basalt-space-lg py-basalt-space-lg">
						<Text size="xs" tone="muted">
							{t('AI 判断依据', 'AI Detection Reason')}
						</Text>
						<Text size="sm" className="mt-1">
							{prompt.reason}
						</Text>
					</div>
					<AutoEndCountdownProgress
						autoEndAtMs={prompt.autoEndAtMs}
						countdownSec={prompt.countdownSec}
					/>
				</div>
				<DialogFooter className="sm:flex-nowrap">
					<Button variant="outline" data-testid="auto-end-keep-btn" onClick={onKeepRecording}>
						{t('继续录制', 'Keep Recording')}
					</Button>
					<Button loading={busyAction} data-testid="auto-end-confirm-btn" onClick={onEndNow}>
						<AutoEndConfirmLabel autoEndAtMs={prompt.autoEndAtMs} isEn={isEn} />
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
})

const LiveAttendeesBar = memo(function LiveAttendeesBar({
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

	const [expanded, setExpanded] = useState(false)
	const anchorRef = useRef<HTMLDivElement | null>(null)
	const collapseTimerRef = useRef<number | null>(null)
	const pointerInsideRef = useRef(false)
	const openCardsCountRef = useRef(0)

	const clearCollapseTimer = useCallback(() => {
		if (collapseTimerRef.current !== null) {
			window.clearTimeout(collapseTimerRef.current)
			collapseTimerRef.current = null
		}
	}, [])

	const scheduleCollapse = useCallback(
		(delayMs: number) => {
			clearCollapseTimer()
			collapseTimerRef.current = window.setTimeout(() => {
				collapseTimerRef.current = null
				if (!pointerInsideRef.current && openCardsCountRef.current === 0) {
					setExpanded(false)
				}
			}, delayMs)
		},
		[clearCollapseTimer],
	)

	const collapseNow = useCallback(() => {
		clearCollapseTimer()
		pointerInsideRef.current = false
		openCardsCountRef.current = 0
		setExpanded(false)
	}, [clearCollapseTimer])

	const handleExpand = useCallback(() => {
		setExpanded(true)
		scheduleCollapse(6_000)
	}, [scheduleCollapse])

	const handleCardOpenChange = useCallback(
		(cardOpen: boolean) => {
			openCardsCountRef.current = Math.max(0, openCardsCountRef.current + (cardOpen ? 1 : -1))
			if (openCardsCountRef.current > 0) {
				clearCollapseTimer()
			} else if (!pointerInsideRef.current) {
				scheduleCollapse(2_500)
			}
		},
		[clearCollapseTimer, scheduleCollapse],
	)

	useEffect(() => {
		if (!expanded) return
		const onKeyDown = (ev: KeyboardEvent) => {
			if (ev.key === 'Escape') collapseNow()
		}
		const onPointerDown = (ev: PointerEvent) => {
			const target = ev.target as HTMLElement | null
			if (!target) return
			if (anchorRef.current?.contains(target)) return
			if (target.closest('[data-testid="person-hover-card"]')) return
			collapseNow()
		}
		window.addEventListener('keydown', onKeyDown)
		window.addEventListener('pointerdown', onPointerDown)
		return () => {
			window.removeEventListener('keydown', onKeyDown)
			window.removeEventListener('pointerdown', onPointerDown)
		}
	}, [expanded, collapseNow])

	useEffect(() => () => clearCollapseTimer(), [clearCollapseTimer])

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
		<div className="flex shrink-0 items-center gap-2" data-testid="live-attendees-bar">
			{preview.length > 0 ? (
				<div className="roso-attendees-anchor" ref={anchorRef}>
					<button
						type="button"
						data-testid="live-attendees-stack"
						aria-expanded={expanded}
						aria-label={t(
							`展开查看全部 ${attendees.length} 位参会人`,
							`Expand all ${attendees.length} attendees`,
						)}
						title={t(
							`点击展开全部 ${attendees.length} 位参会人`,
							`Click to expand all ${attendees.length} attendees`,
						)}
						className={`roso-attendees-stack ${expanded ? 'is-hidden' : ''}`}
						onClick={handleExpand}
					>
						<span className="flex items-center -space-x-1.5">
							{preview.map((att, idx) => {
								const linked = att.personId ? directoryById.get(att.personId) : undefined
								return (
									<span
										key={`${att.personId ?? att.name}-${idx}`}
										data-testid={expanded ? undefined : 'live-attendee-avatar'}
										className="rounded-full ring-2 ring-basalt-card"
									>
										<PersonAvatar
											name={att.name}
											avatar={att.avatar || linked?.avatar}
											personId={att.personId}
											email={att.email || linked?.email}
											color={linked?.color}
											size="sm"
										/>
									</span>
								)
							})}
							{overflowCount > 0 ? (
								<span className="inline-flex size-6 items-center justify-center rounded-full bg-basalt-muted font-medium text-basalt-muted-foreground ring-2 ring-basalt-card">
									<span className="roso-avatar-glyph text-basalt-xs tabular-nums">
										+{overflowCount}
									</span>
								</span>
							) : null}
						</span>
					</button>

					{expanded ? (
						<div
							role="region"
							aria-label={t('全部参会人', 'All attendees')}
							data-testid="live-attendees-tray"
							className="roso-attendees-tray"
							onMouseEnter={() => {
								pointerInsideRef.current = true
								clearCollapseTimer()
							}}
							onMouseLeave={() => {
								pointerInsideRef.current = false
								if (openCardsCountRef.current === 0) {
									scheduleCollapse(2_500)
								}
							}}
						>
							<div className="roso-attendees-tray-scroll">
								{attendees.map((att, idx) => {
									const linked = att.personId ? directoryById.get(att.personId) : undefined
									return (
										<PersonHoverCard
											key={`${att.personId ?? att.name}-${idx}`}
											person={att}
											directoryById={directoryById}
											onOpenPerson={onOpenPerson}
											onOpenChange={handleCardOpenChange}
											side="bottom"
											align="center"
										>
											<button
												type="button"
												aria-label={att.name}
												data-testid="live-attendee-avatar"
												className="shrink-0 rounded-full ring-2 ring-basalt-card transition-transform hover:z-10 hover:scale-110 focus:outline-none"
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
							</div>
							<Button
								size="icon-sm"
								variant="ghost"
								icon={<ArrowRight />}
								data-testid="live-attendees-collapse"
								aria-label={t('收起参会人列表', 'Collapse attendees')}
								title={t('收起', 'Collapse')}
								className="roso-attendees-collapse-btn"
								onClick={collapseNow}
							/>
						</div>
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
						>
							{attendees.length === 0 ? t('关联参会人', 'Link People') : t('关联', 'Link')}
						</Button>
					</PopoverTrigger>
					<PopoverContent side="bottom" align="end" sideOffset={8} className="w-80 p-0">
						<div className="space-y-basalt-space-sm p-basalt-space-lg">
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
							<div className="-mx-1 max-h-60 space-y-1 overflow-y-auto px-1 py-1">
								{visiblePeople.length === 0 ? (
									<Text size="xs" tone="muted" className="block py-3 text-center">
										{t('暂无匹配人物', 'No matching people')}
									</Text>
								) : (
									visiblePeople.map((person) => {
										const isLinked =
											linkedIds.has(person.id) || linkedNames.has(person.name.trim().toLowerCase())
										return (
											<Button
												key={person.id}
												size="sm"
												variant={isLinked ? 'secondary' : 'ghost'}
												disabled={Boolean(linkingId)}
												data-testid="live-link-person-option"
												className={`roso-speaker-option h-auto w-full justify-start ${isLinked ? 'is-current' : ''}`}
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
														<div className="truncate text-basalt-xs text-basalt-muted-foreground">
															{person.title}
														</div>
													) : null}
												</div>
												{isLinked ? (
													<Check className="size-basalt-icon-sm shrink-0 text-basalt-link" />
												) : (
													<Plus className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
												)}
											</Button>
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
})

const MeetingTimelineRail = memo(function MeetingTimelineRail({
	model,
	speakerOrderMap,
	attendees,
	people,
	entities,
	viewportSpan,
	syncedTimeMs,
	followLive,
	onScrub,
	onResetLive,
}: {
	model: MeetingTimelineModel
	speakerOrderMap: ReadonlyMap<string, number>
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	entities: readonly WorkspaceEntity[]
	viewportSpan: { start: number; end: number }
	syncedTimeMs: number
	followLive: boolean
	onScrub: (targetMs: number, dragging: boolean) => void
	onResetLive: () => void
}) {
	const { t } = useI18n()
	const trackRef = useRef<HTMLDivElement>(null)
	const trackRectRef = useRef<{ top: number; height: number } | null>(null)
	const draggingRef = useRef(false)
	const pendingPointerRef = useRef<{ clientY: number; dragging: boolean } | null>(null)
	const pointerRafRef = useRef<number | null>(null)
	const totalMsRef = useRef(model.totalMs)
	totalMsRef.current = model.totalMs
	const onScrubRef = useRef(onScrub)
	onScrubRef.current = onScrub
	const [dragging, setDragging] = useState(false)
	const [hoverRatio, setHoverRatio] = useState<number | null>(null)
	const speakerLookup = useMemo(
		() => createSpeakerDisplayLookup(attendees, people, entities),
		[attendees, people, entities],
	)

	const measureTrackRect = useCallback(() => {
		const el = trackRef.current
		if (!el) return null
		const rect = el.getBoundingClientRect()
		const cached = { top: rect.top, height: rect.height }
		trackRectRef.current = cached
		return cached
	}, [])

	useEffect(() => {
		const el = trackRef.current
		const invalidate = () => {
			trackRectRef.current = null
		}
		let observer: ResizeObserver | null = null
		if (el && typeof ResizeObserver !== 'undefined') {
			observer = new ResizeObserver(invalidate)
			observer.observe(el)
		}
		window.addEventListener('resize', invalidate)
		return () => {
			observer?.disconnect()
			window.removeEventListener('resize', invalidate)
			if (pointerRafRef.current !== null) {
				window.cancelAnimationFrame(pointerRafRef.current)
				pointerRafRef.current = null
			}
		}
	}, [])

	const handlePointerEnter = () => {
		measureTrackRect()
	}

	const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		e.currentTarget.setPointerCapture(e.pointerId)
		const rect = measureTrackRect()
		const ratio = rect ? computeTrackRatio(e.clientY, rect.top, rect.height) : 0
		draggingRef.current = true
		setDragging(true)
		setHoverRatio(ratio)
		onScrubRef.current(Math.round(ratio * totalMsRef.current), false)
	}

	const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		pendingPointerRef.current = { clientY: e.clientY, dragging: draggingRef.current }
		if (pointerRafRef.current !== null) return
		pointerRafRef.current = window.requestAnimationFrame(() => {
			pointerRafRef.current = null
			const pending = pendingPointerRef.current
			pendingPointerRef.current = null
			if (!pending) return
			const rect = trackRectRef.current ?? measureTrackRect()
			const ratio = rect ? computeTrackRatio(pending.clientY, rect.top, rect.height) : 0
			setHoverRatio(ratio)
			if (pending.dragging && draggingRef.current) {
				onScrubRef.current(Math.round(ratio * totalMsRef.current), true)
			}
		})
	}

	const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (draggingRef.current) {
			if (e.currentTarget.hasPointerCapture(e.pointerId)) {
				e.currentTarget.releasePointerCapture(e.pointerId)
			}
			draggingRef.current = false
			setDragging(false)
		}
	}

	const activeRatio = hoverRatio
	const activeBin = findActiveTimelineBin(model.bins, activeRatio)
	const activeMs =
		activeRatio !== null ? Math.round(activeRatio * model.totalMs) : Math.round(syncedTimeMs)
	const activeMarker =
		activeRatio !== null ? findActiveNodeMarker(model.nodeMarkers, activeMs) : null
	const { topPct: lensTop, heightPct: lensHeight } = computeTimelineLens(viewportSpan)

	const railBars = useMemo(
		() =>
			model.bins.map((bin) => {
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
			}),
		[model.bins, speakerOrderMap],
	)

	const railMarkers = useMemo(
		() =>
			model.nodeMarkers.map((marker) => (
				<span
					key={marker.nodeId}
					className="roso-rail-node-mark"
					style={{ top: `${Math.min(98, Math.max(2, marker.ratio * 100))}%` }}
					title={`${marker.time} · ${marker.title}`}
					aria-hidden="true"
				/>
			)),
		[model.nodeMarkers],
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
				onPointerEnter={handlePointerEnter}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerUp}
				onPointerLeave={() => {
					if (!draggingRef.current) {
						if (pointerRafRef.current !== null) {
							window.cancelAnimationFrame(pointerRafRef.current)
							pointerRafRef.current = null
						}
						pendingPointerRef.current = null
						trackRectRef.current = null
						setHoverRatio(null)
					}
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
					{railBars}
				</div>

				{railMarkers}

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
							<div className="flex items-center gap-2">
								<span className="font-basalt-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground">
									{formatDurationClock(Math.round(activeMs / 1000))}
								</span>
								{activeBin?.dominantSpeaker && activeBin.dominantTrack ? (
									(() => {
										const binDisplay = speakerLookup.resolve(activeBin.dominantSpeaker)
										return (
											<span
												className={`roso-speaker ${speakerTone(activeBin.dominantTrack, activeBin.dominantSpeaker, speakerOrderMap)} ${
													binDisplay.person ? 'roso-speaker-with-avatar' : ''
												}`}
											>
												{binDisplay.person ? (
													<PersonAvatar
														name={binDisplay.person.name}
														avatar={binDisplay.person.avatar}
														personId={binDisplay.person.personId}
														email={binDisplay.person.email}
														color={binDisplay.person.color}
														size="xs"
													/>
												) : null}
												<span className="max-w-28 truncate">{binDisplay.displayName}</span>
											</span>
										)
									})()
								) : (
									<span className="text-basalt-xs text-basalt-muted-foreground">
										{t('静音/间隔', 'Silence')}
									</span>
								)}
							</div>
							{activeMarker ? (
								<div className="mt-1 max-w-48 truncate text-basalt-xs text-basalt-muted-foreground">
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
})

function annotationStatusLabel(status: UserAnnotation['status'], locale: UiLocale): string {
	if (locale === 'en') {
		switch (status) {
			case 'pending':
				return 'Queued'
			case 'revising':
				return 'Revising'
			case 'applied':
				return 'Applied'
			case 'failed':
				return 'Failed'
		}
	}
	switch (status) {
		case 'pending':
			return '排队中'
		case 'revising':
			return 'AI 修订中'
		case 'applied':
			return '已应用'
		case 'failed':
			return '未完成'
	}
}

const NotesRail = memo(function NotesRail({
	annotations,
	aiHotwords,
	glossary,
	onTry,
}: {
	annotations: UserAnnotation[]
	aiHotwords: string[]
	glossary: string[]
	onTry: () => void
}) {
	const { locale, t } = useI18n()
	return (
		<>
			<div data-live-panel-body="" className="flex min-h-0 flex-1 flex-col">
				<div
					className={`flex min-h-0 flex-1 flex-col overflow-y-auto p-basalt-card ${annotations.length === 0 ? 'justify-center' : 'gap-basalt-space-lg'}`}
				>
					{annotations.length === 0 ? (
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
					) : (
						annotations.map((item) => (
							<LayerCard
								key={item.id}
								padding="sm"
								className="shrink-0 space-y-basalt-space-sm"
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
									<div className="flex items-start gap-basalt-space-lg pt-1 font-basalt-mono text-basalt-xs text-basalt-muted-foreground">
										<CornerDownRight className="mt-1 size-basalt-icon-sm shrink-0" />
										<span className="min-w-0 break-words">{item.result}</span>
									</div>
								) : null}
							</LayerCard>
						))
					)}
				</div>
			</div>

			{aiHotwords.length > 0 || glossary.length > 0 ? (
				<LayerCard.Well className="flex-none">
					<div className="flex flex-col gap-2">
						{aiHotwords.length > 0 ? (
							<div data-testid="live-ai-hotwords" className="flex flex-wrap items-center gap-2">
								<Text size="xs" tone="muted" className="shrink-0 whitespace-nowrap">
									{t(`本场热词 (${aiHotwords.length})`, `Meeting Hotwords (${aiHotwords.length})`)}
								</Text>
								{aiHotwords.slice(0, 6).map((word) => (
									<Badge key={word} tone="success">
										{word}
									</Badge>
								))}
								{aiHotwords.length > 6 ? (
									<Text size="xs" tone="muted" className="shrink-0 whitespace-nowrap">
										+{aiHotwords.length - 6}
									</Text>
								) : null}
							</div>
						) : null}
						{glossary.length > 0 ? (
							<div className="flex flex-wrap items-center gap-2">
								<Text size="xs" tone="muted" className="shrink-0 whitespace-nowrap">
									{t(`热词表 (${glossary.length})`, `Glossary (${glossary.length})`)}
								</Text>
								{glossary.slice(-5).map((word) => (
									<Badge key={word} tone="info">
										{word}
									</Badge>
								))}
							</div>
						) : null}
					</div>
				</LayerCard.Well>
			) : null}
		</>
	)
})

const CopilotRail = memo(function CopilotRail({
	messages,
	draft,
	asking,
	onDraftChange,
	onAsk,
	onAdd,
}: {
	messages: readonly CopilotMessage[]
	draft: string
	asking: boolean
	onDraftChange: (value: string) => void
	onAsk: (question: string) => Promise<void>
	onAdd: (text: string) => Promise<void>
}) {
	const { isEn, t } = useI18n()
	const ref = useRef<HTMLDivElement>(null)
	const quickPrompts = isEn ? QUICK_PROMPTS_EN : QUICK_PROMPTS_ZH

	useEffect(() => {
		if (messages.length === 0) return
		ref.current?.scrollTo({ top: ref.current.scrollHeight })
	}, [messages.length])

	return (
		<>
			<div data-live-panel-body="" className="flex min-h-0 flex-1 flex-col">
				<div
					ref={ref}
					className={`flex min-h-0 flex-1 flex-col gap-basalt-space-lg overflow-y-auto p-basalt-card ${
						messages.length === 0 ? 'justify-center' : ''
					}`}
				>
					{messages.length === 0 ? (
						<Empty
							size="sm"
							icon={<Sparkles />}
							title={t('问 Rosō AI', 'Ask Rosō AI')}
							description={t(
								'结合会前资料、参会人名单与实时转录作答。走神补课或确认结论随时提问，满意结果一键加入时间线。',
								'Answers from pre-meeting brief, attendees, and live transcript. Catch up anytime and insert answers into the timeline in one click.',
							)}
						/>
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
			</div>

			<LayerCard.Well className="flex-none space-y-basalt-space-sm">
				<div className="flex flex-wrap gap-basalt-space-lg">
					{quickPrompts.map((prompt) => (
						<Button
							key={prompt}
							size="sm"
							variant="outline"
							disabled={asking}
							className="max-w-full min-w-0 shrink"
							onClick={() => void onAsk(prompt)}
						>
							<span className="truncate">{prompt}</span>
						</Button>
					))}
				</div>

				<form
					className="flex items-center gap-basalt-space-sm"
					onSubmit={(event) => {
						event.preventDefault()
						void onAsk(draft)
					}}
				>
					<Input
						aria-label={t('提问', 'Ask')}
						placeholder={t('问问这场会…', 'Ask about this meeting…')}
						value={draft}
						className="min-w-0 flex-1"
						onChange={(e) => onDraftChange(e.target.value)}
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
})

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

	const [nowMs, setNowMs] = useState(() => Date.now())
	useEffect(() => {
		const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
		return () => window.clearInterval(timer)
	}, [])

	const upNextMeetings = useMemo(
		() => filterUpNextMeetings(upcomingMeetings, nowMs),
		[upcomingMeetings, nowMs],
	)
	const nextMeeting = upNextMeetings[0] ?? null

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
						<LayerCard.Body className="flex flex-wrap items-center justify-between gap-basalt-space-lg">
							<div className="min-w-0 space-y-basalt-space-sm">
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
								<div className="min-w-0 flex-1 space-y-basalt-space-sm">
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
									<div className="flex flex-wrap items-center gap-basalt-space-lg text-basalt-xs text-basalt-muted-foreground">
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
											>
												{getSceneLabel(item, locale)}
											</Toggle>
										))}
									</div>
								</Field>

								<div className="grid grid-cols-1 gap-basalt-space-lg sm:grid-cols-2">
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
											appearance="surface"
											fullWidth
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

								<div className="flex flex-wrap items-center justify-between gap-basalt-space-lg border-t border-basalt-border/70 pt-basalt-space-lg">
									<div className="flex items-center gap-basalt-space-lg">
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
								className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/20 p-basalt-space-lg"
							>
								<div className="flex items-center gap-2 text-basalt-foreground">
									<Icon className="size-basalt-icon-sm shrink-0 text-basalt-link" />
									<Text size="xs" bold>
										{pillar.title}
									</Text>
								</div>
								<Text size="xs" tone="muted" className="mt-2 block leading-relaxed">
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
