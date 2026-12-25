import {
	Badge,
	Button,
	Checkbox,
	DescriptionList,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Input,
	LayerCard,
	SegmentControl,
	Separator,
	Text,
	toast,
} from '@nocoo/basalt'
import { Banner } from '@nocoo/basalt/components/banner'
import { Code } from '@nocoo/basalt/components/code'
import { Empty } from '@nocoo/basalt/components/empty'
import { Meter } from '@nocoo/basalt/components/meter'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import { Slider } from '@nocoo/basalt/components/slider'
import { TagBadge } from '@nocoo/basalt/components/tag-badge'
import {
	ArrowLeft,
	ArrowUp,
	AudioLines,
	BookPlus,
	Check,
	ChevronDown,
	Clapperboard,
	Copy,
	FileText,
	GitBranch,
	Mail,
	MessageSquarePlus,
	Mic,
	Pause,
	Pencil,
	Play,
	Plus,
	Presentation,
	RefreshCw,
	ScrollText,
	Search,
	Share2,
	Sparkles,
	Users,
	X,
} from '@nocoo/basalt/icons'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getSceneLabel, getSceneTemplate } from '../../shared/sceneTemplates.ts'
import type {
	AudioTrack,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	MeetingAudioInfo,
	MeetingDetail,
	MeetingDocKind,
	MeetingDocRecord,
	MeetingDocSummary,
	MeetingSeries,
	MeetingSummary,
	MeetingUsageSummary,
	PersonProfile,
	PluginManifest,
	PluginRunRecord,
	PluginScope,
	TranscriptTurn,
	UserAnnotation,
	WorkspaceTag,
} from '../../shared/types.ts'
import { ExternalReportsSection } from '../components/ExternalReportsSection.tsx'
import { MarkdownContent } from '../components/MarkdownContent.tsx'
import { MeetingPulseOverview } from '../components/MeetingPulseOverview.tsx'
import { MeetingUsageCard } from '../components/MeetingUsageCard.tsx'
import { MultiAsrModal } from '../components/MultiAsrModal.tsx'
import { InlinePersonTag, PersonAvatar, PersonHoverCard } from '../components/PersonAvatar.tsx'
import {
	type BuiltinPluginId,
	PluginResultsList,
	PluginRunModal,
} from '../components/PluginWidgets.tsx'
import {
	SpeakerAssignPopover,
	type SpeakerAssignSubmitInput,
} from '../components/SpeakerAssignPopover.tsx'
import {
	buildSpeakerOrderMap,
	NoteComposer,
	SeriesPicker,
	speakerTone,
	TagPicker,
	useSelectionComposer,
} from '../components/ui.tsx'
import {
	VirtualTranscriptList,
	type VirtualTranscriptListHandle,
} from '../components/VirtualTranscriptList.tsx'
import { EntitiesSection } from '../components/WorkspaceDoc.tsx'
import { useI18n } from '../i18n.tsx'
import { createSpeakerDisplayLookup } from '../mvvm/speakerIndex.ts'
import {
	type AppViewTab,
	collectSpeakerCandidates,
	findNearestTurnIndexByMs,
	formatDurationClock,
	formatNotesAsMarkdown,
	sceneAccentColor,
	summarizeMeetingReview,
} from '../viewmodels/sessionState.ts'
import type { CreateMeetingFormInput } from '../viewmodels/useMeetingSessionViewModel.ts'
import { NewMeetingModal } from './MeetingsView.tsx'

const REVIEW_COPILOT_PROMPTS_ZH = [
	'提炼一段 30 秒可汇报的高管摘要',
	'梳理所有待办事项、责任人与优先级',
	'列出遗留风险与下次会议需要确认的问题',
	'起草一份可发给团队的简洁跟进要点',
]

const REVIEW_COPILOT_PROMPTS_EN = [
	'Draft a 30-second executive summary',
	'List all action items with owners and priorities',
	'Highlight open risks and next-meeting follow-ups',
	'Draft concise follow-up bullets to share with the team',
]

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const

const WhiteboardViewerModal = lazy(
	() => import('../components/whiteboard/WhiteboardViewerModal.tsx'),
)

const WhiteboardElapsedClock = memo(function WhiteboardElapsedClock({
	createdAt,
}: {
	createdAt: string
}) {
	const { t } = useI18n()
	const [elapsedSec, setElapsedSec] = useState(() => {
		const startedAtMs = Date.parse(createdAt) || Date.now()
		return Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
	})

	useEffect(() => {
		const startedAtMs = Date.parse(createdAt) || Date.now()
		const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)))
		tick()
		const id = window.setInterval(tick, 1000)
		return () => window.clearInterval(id)
	}, [createdAt])

	return (
		<Badge tone="info" className="font-basalt-mono tabular-nums">
			{t(`已用时 ${elapsedSec}s`, `${elapsedSec}s`)}
		</Badge>
	)
})

export function ReviewView({
	meeting,
	meetings,
	tags,
	series,
	people = [],
	onOverrideSpeaker,
	onOpenPerson,
	plugins,
	liveRuns,
	onStartWhiteboard,
	onCancelPluginRun,
	helperReachable,
	sttConfigured = true,
	busyAction,
	onToggleAction,
	onSubmitAnnotation,
	onRenameMeeting,
	onUpdateMeetingMeta,
	onCreateSeries,
	onRunPlugin,
	onAskCopilot,
	onRegenerateNotes,
	onFetchMeetingUsage,
	usageRevision = 0,
	lastUsageMeetingId = null,
	docsRevision = 0,
	onListDocuments,
	onGetDocument,
	onPutDocument,
	onDeleteDocument,
	onInspectAudio,
	onComputeTranscribe,
	onComputeFuse,
	onGetTranscriptRevision,
	onPutTranscript,
	onReveal,
	initialFocus,
	onConsumeFocus,
	onCreateFollowUp,
	onResumeMeeting,
	onOpenView,
	onBack,
	notify,
}: {
	meeting: MeetingDetail | null
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	people?: readonly PersonProfile[]
	onOverrideSpeaker?: (
		meetingId: string,
		input: SpeakerAssignSubmitInput,
	) => Promise<{ updatedCount: number; targetSpeaker: string; matchedPerson?: PersonProfile }>
	onOpenPerson?: (personId: string) => void
	plugins?: Array<PluginManifest & { enabled: boolean; source?: 'builtin' | 'workspace' }>
	liveRuns: PluginRunRecord[]
	onStartWhiteboard?: (meetingId: string) => Promise<PluginRunRecord>
	onCancelPluginRun?: (runId: string) => Promise<void>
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
	onAskCopilot?: (
		meetingId: string,
		question: string,
		history?: ReadonlyArray<{ role: 'user' | 'ai'; text: string }>,
	) => Promise<string>
	onRegenerateNotes?: (meetingId: string, focus?: string) => Promise<MeetingDetail>
	onFetchMeetingUsage?: (meetingId: string) => Promise<MeetingUsageSummary>
	usageRevision?: number
	lastUsageMeetingId?: string | null
	docsRevision?: number
	onListDocuments?: (meetingId: string, kind?: MeetingDocKind) => Promise<MeetingDocSummary[]>
	onGetDocument?: (meetingId: string, slug: string) => Promise<MeetingDocRecord>
	onPutDocument?: (
		meetingId: string,
		slug: string,
		payload: {
			kind: MeetingDocKind
			title?: string
			content: string
			source?: string
			sortOrder?: number
			sourceTranscriptRevision?: number
			ifMatchRevision?: number
		},
	) => Promise<unknown>
	onDeleteDocument?: (meetingId: string, slug: string, ifMatchRevision: number) => Promise<void>
	onInspectAudio?: (meetingId: string) => Promise<MeetingAudioInfo>
	onComputeTranscribe?: (
		meetingId: string,
		input: { track: AudioTrack; engine: ComputeTranscribeEngine },
		signal?: AbortSignal,
	) => Promise<ComputeTranscribeResult>
	onComputeFuse?: (
		meetingId: string,
		input: {
			track: AudioTrack
			candidates: Array<{ engine: ComputeTranscribeEngine; phrases: ComputeTranscribePhrase[] }>
			baseTurns: TranscriptTurn[]
			locale: 'zh' | 'en'
		},
		signal?: AbortSignal,
	) => Promise<{ turns: TranscriptTurn[]; fallbackUsed: boolean }>
	onGetTranscriptRevision?: (
		meetingId: string,
	) => Promise<{ revision: number; turns: TranscriptTurn[] }>
	onPutTranscript?: (
		meetingId: string,
		payload: {
			ifMatchRevision: number
			completeSnapshot: true
			turns: TranscriptTurn[]
		},
	) => Promise<{ revision: number; turns: TranscriptTurn[] }>
	onReveal?: (relPath: string) => Promise<{ fullPath: string }>
	initialFocus?: {
		meetingId: string
		tab?: 'overview' | 'notes' | 'transcript'
		query?: string
		seekSec?: number
	} | null
	onConsumeFocus?: () => void
	onCreateFollowUp: (input: CreateMeetingFormInput) => Promise<MeetingDetail>
	onResumeMeeting: (meetingId: string) => Promise<MeetingDetail>
	onOpenView: (view: AppViewTab) => void
	onBack?: () => void
	notify: (text: string) => void
}) {
	const { isEn, locale, t } = useI18n()
	const [tab, setTab] = useState<'overview' | 'notes' | 'transcript' | 'artifacts'>('notes')
	const [rightRailTab, setRightRailTab] = useState<'playback' | 'copilot'>('playback')
	const [position, setPosition] = useState(0)
	const [playing, setPlaying] = useState(false)
	const [playbackRate, setPlaybackRate] = useState<number>(1)
	const [audioTrack, setAudioTrack] = useState<AudioTrack>('mic')
	const [audioDurationSec, setAudioDurationSec] = useState<number | null>(null)
	const [transcriptQuery, setTranscriptQuery] = useState('')
	const [speakerFilter, setSpeakerFilter] = useState<string | null>(null)
	const [regenerating, setRegenerating] = useState(false)
	const [copilotMessages, setCopilotMessages] = useState<
		Array<{ id: string; role: 'user' | 'ai'; text: string }>
	>([])
	const [copilotDraft, setCopilotDraft] = useState('')
	const [copilotAsking, setCopilotAsking] = useState(false)
	const [runningPlugin, setRunningPlugin] = useState<BuiltinPluginId | null>(null)
	const [multiAsrOpen, setMultiAsrOpen] = useState(false)
	const [creatingFollowUp, setCreatingFollowUp] = useState(false)
	const [editingTitleForId, setEditingTitleForId] = useState<string | null>(null)
	const [titleDraft, setTitleDraft] = useState('')
	const [activeWhiteboardRun, setActiveWhiteboardRun] = useState<{
		runId: string
		meetingId: string
		title: string
	} | null>(null)
	const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null)
	const highlightTimerRef = useRef<number | null>(null)
	const pendingSeekRef = useRef<{ track: AudioTrack; sec: number } | null>(null)
	const audioRef = useRef<HTMLAudioElement>(null)
	const reviewTranscriptRef = useRef<VirtualTranscriptListHandle>(null)
	const composer = useSelectionComposer('notes')
	const { openFor: openReviewComposerFor } = composer
	const handleQuickReviewTranscriptNote = useCallback(
		(turnId: string, quote: string, el: HTMLElement) => {
			openReviewComposerFor({ scope: 'notes', targetId: turnId, quote }, el)
		},
		[openReviewComposerFor],
	)

	const meetingId = meeting?.id
	const runningWbRun = useMemo(
		() =>
			meetingId
				? (liveRuns.find(
						(r) =>
							r.pluginId === 'meeting-whiteboard' &&
							r.status === 'running' &&
							r.meetingIds[0] === meetingId,
					) ?? null)
				: null,
		[meetingId, liveRuns],
	)

	useEffect(() => {
		pendingSeekRef.current = null
		setHighlightedTurnId(null)
		setActiveWhiteboardRun(null)
		setAudioDurationSec(null)
		setPosition(0)
		setPlaying(false)
		setTranscriptQuery('')
		setSpeakerFilter(null)
		setCopilotMessages([])
	}, [meeting?.id])

	useEffect(() => {
		setAudioDurationSec(null)
		setPlaying(false)
		if (pendingSeekRef.current?.track !== audioTrack) {
			setPosition(0)
		}
	}, [audioTrack])

	useEffect(() => {
		return () => {
			if (highlightTimerRef.current !== null) {
				window.clearTimeout(highlightTimerRef.current)
			}
		}
	}, [])

	useEffect(() => {
		if (!meeting || !initialFocus || initialFocus.meetingId !== meeting.id) return
		if (initialFocus.tab) setTab(initialFocus.tab)
		if (initialFocus.query) setTranscriptQuery(initialFocus.query)
		if (typeof initialFocus.seekSec === 'number' && initialFocus.seekSec >= 0) {
			const seekSec = initialFocus.seekSec
			setPosition(Math.floor(seekSec))
			if (audioRef.current) {
				audioRef.current.currentTime = seekSec
			}
			const turnIdx = findNearestTurnIndexByMs(meeting.turns, seekSec * 1000)
			if (turnIdx >= 0) {
				requestAnimationFrame(() => {
					reviewTranscriptRef.current?.scrollToTurnIndex(turnIdx, 'auto')
				})
			}
		}
		onConsumeFocus?.()
	}, [meeting, initialFocus, onConsumeFocus])

	useEffect(() => {
		if (audioRef.current) {
			audioRef.current.playbackRate = playbackRate
		}
	}, [playbackRate])

	const analytics = useMemo(
		() => (meeting ? summarizeMeetingReview(meeting, locale) : null),
		[meeting, locale],
	)
	const speakerOrderMap = useMemo(
		() => buildSpeakerOrderMap(meeting?.turns ?? []),
		[meeting?.turns],
	)
	const speakerLookup = useMemo(
		() =>
			createSpeakerDisplayLookup(
				meeting?.attendees ?? [],
				people,
				meeting?.workspace.entities ?? [],
			),
		[meeting?.attendees, people, meeting?.workspace.entities],
	)
	const filteredTurns = useMemo(() => {
		const turns = meeting?.turns ?? []
		const q = transcriptQuery.trim().toLowerCase()
		if (!speakerFilter && !q) return turns
		return turns.filter((turn) => {
			if (speakerFilter && turn.speaker !== speakerFilter) return false
			if (!q) return true
			const displayName = speakerLookup.resolve(turn.speaker).displayName.toLowerCase()
			return (
				turn.text.toLowerCase().includes(q) ||
				turn.speaker.toLowerCase().includes(q) ||
				displayName.includes(q) ||
				(turn.translation?.toLowerCase().includes(q) ?? false)
			)
		})
	}, [meeting?.turns, speakerFilter, transcriptQuery, speakerLookup])
	const meetingAnnotations = meeting?.annotations
	const meetingPluginRuns = meeting?.pluginRuns
	const meetingChapters = meeting?.notes.chapters
	const revisingNotes = useMemo(
		() =>
			meetingAnnotations
				? meetingAnnotations.filter((a) => a.scope === 'notes' && a.status !== 'applied')
				: [],
		[meetingAnnotations],
	)
	const succeededRuns = useMemo(
		() => (meetingPluginRuns ? meetingPluginRuns.filter((r) => r.status === 'succeeded') : []),
		[meetingPluginRuns],
	)
	const noteSuggestions = useMemo(
		() => succeededRuns.flatMap((r) => r.results).filter((res) => res.kind === 'note-suggestion'),
		[succeededRuns],
	)
	const whiteboardEnabled = useMemo(
		() => Boolean(plugins?.some((p) => p.id === 'meeting-whiteboard' && p.enabled)),
		[plugins],
	)
	const whiteboardRunsForMeeting = useMemo(() => {
		if (!meetingId) return []
		const map = new Map<string, PluginRunRecord>()
		for (const r of meetingPluginRuns ?? []) {
			if (r.pluginId === 'meeting-whiteboard' && r.meetingIds[0] === meetingId) {
				map.set(r.runId, r)
			}
		}
		for (const r of liveRuns) {
			if (r.pluginId === 'meeting-whiteboard' && r.meetingIds[0] === meetingId) {
				map.set(r.runId, r)
			}
		}
		return [...map.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
	}, [meetingId, meetingPluginRuns, liveRuns])
	const chapters = useMemo(
		() =>
			meetingChapters && meetingChapters.length > 0
				? [...meetingChapters].sort((a, b) => a.at - b.at)
				: [{ at: 0, label: t('会议纪要总览', 'Meeting Overview') }],
		[meetingChapters, t],
	)
	const speakerCandidatesByTrack = useMemo(() => {
		const turns = meeting?.turns ?? []
		const entities = meeting?.workspace.entities ?? []
		return {
			mic: collectSpeakerCandidates(turns, entities, 'mic'),
			remote: collectSpeakerCandidates(turns, entities, 'remote'),
		}
	}, [meeting?.turns, meeting?.workspace.entities])

	if (!meeting) {
		return (
			<div className="flex flex-col gap-basalt-layout md:min-h-0 md:flex-1">
				<PageHeader
					title={t('会议复盘', 'Meeting Review')}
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
							'告别散会后的繁琐整理 —— 从会议记录选择任意已完成会议，即可对照双轨录音回听、划选批注精修并一键导出文档或幻灯片。',
							'Leave post-meeting busywork behind — pick any completed meeting to replay audio, refine notes, and export deliverables.',
						)}
						action={
							<Button icon={<Plus />} onClick={() => onOpenView('meetings')}>
								{t('打开会议记录', 'Open Meetings')}
							</Button>
						}
					/>
				</LayerCard>
			</div>
		)
	}

	const durationMax = Math.max(1, audioDurationSec ?? meeting.durationSec)
	let activeChapter = chapters[0]
	for (let i = chapters.length - 1; i >= 0; i -= 1) {
		const chapter = chapters[i]
		if (chapter && chapter.at <= position) {
			activeChapter = chapter
			break
		}
	}
	const handleOverrideSpeaker = async (input: SpeakerAssignSubmitInput) => {
		if (!onOverrideSpeaker) return
		try {
			const res = await onOverrideSpeaker(meeting.id, input)
			if (speakerFilter && input.currentSpeaker && speakerFilter === input.currentSpeaker) {
				setSpeakerFilter(res.targetSpeaker)
			}
			const cleanSpeaker =
				res.matchedPerson?.name ?? speakerLookup.resolve(res.targetSpeaker).displayName
			notify(
				res.matchedPerson
					? res.updatedCount > 0
						? t(
								`已关联到 ${res.matchedPerson.name}（更新 ${res.updatedCount} 条发言）`,
								`Linked to ${res.matchedPerson.name} (${res.updatedCount} turns updated)`,
							)
						: t(`已关联到 ${res.matchedPerson.name}`, `Linked to ${res.matchedPerson.name}`)
					: res.updatedCount > 0
						? t(
								`说话人已更新为 ${cleanSpeaker}（更新 ${res.updatedCount} 条发言）`,
								`Speaker updated to ${cleanSpeaker} (${res.updatedCount} turns updated)`,
							)
						: t(`说话人已设为 ${cleanSpeaker}`, `Speaker set to ${cleanSpeaker}`),
			)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('关联说话人失败', 'Failed to update speaker'),
			)
		}
	}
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
		audioTrack === 'remote' && meeting.hasAudio.remote
			? 'remote'
			: meeting.hasAudio.mic
				? 'mic'
				: meeting.hasAudio.remote
					? 'remote'
					: 'mic'
	const runningWhiteboard = runningWbRun
	const latestFailedWhiteboard =
		!runningWhiteboard &&
		whiteboardRunsForMeeting[0]?.status === 'failed' &&
		!whiteboardRunsForMeeting[0].cancelled
			? whiteboardRunsForMeeting[0]
			: null

	const handleStartWhiteboard = async () => {
		if (!onStartWhiteboard) return
		try {
			setTab('artifacts')
			await onStartWhiteboard(meeting.id)
		} catch (err) {
			toast.danger(
				err instanceof Error
					? err.message
					: t('启动 AI 逻辑白板失败', 'Failed to start AI Logic Whiteboard'),
			)
		}
	}

	const applyAudioSeekAndPlay = (el: HTMLAudioElement, sec: number) => {
		el.currentTime = sec
		setPosition(Math.floor(sec))
		void el.play().then(
			() => setPlaying(true),
			() => {},
		)
	}

	const handleJumpToEvidence = (turnId: string, _quoteExcerpt?: string) => {
		setActiveWhiteboardRun(null)
		setTranscriptQuery('')
		setSpeakerFilter(null)
		setTab('transcript')
		setRightRailTab('playback')

		const turnIdx = meeting.turns.findIndex((item) => item.id === turnId)
		const turn = turnIdx >= 0 ? meeting.turns[turnIdx] : undefined
		if (!turn) {
			notify(
				t(
					'未找到对应逐字稿段落，已切换到逐字稿视图',
					'Transcript turn not found; switched to transcript view',
				),
			)
			return
		}

		setHighlightedTurnId(turn.id)
		if (highlightTimerRef.current !== null) {
			window.clearTimeout(highlightTimerRef.current)
		}
		highlightTimerRef.current = window.setTimeout(() => {
			setHighlightedTurnId((cur) => (cur === turn.id ? null : cur))
		}, 3500)

		requestAnimationFrame(() => {
			reviewTranscriptRef.current?.scrollToTurnIndex(turnIdx, 'smooth')
		})

		const sec = Math.max(0, turn.startMs / 1000)
		if (!meeting.hasAudio.mic && !meeting.hasAudio.remote) {
			setPosition(Math.floor(sec))
			return
		}

		const targetTrack: AudioTrack = meeting.hasAudio[turn.track]
			? turn.track
			: meeting.hasAudio.mic
				? 'mic'
				: 'remote'

		if (targetTrack === activeTrackToPlay && audioRef.current && audioRef.current.readyState >= 1) {
			pendingSeekRef.current = null
			applyAudioSeekAndPlay(audioRef.current, sec)
			return
		}

		pendingSeekRef.current = { track: targetTrack, sec }
		if (audioTrack !== targetTrack) {
			setAudioTrack(targetTrack)
		}
	}

	const handlePulseSeekAndPlay = (startMs: number, preferredTrack: AudioTrack) => {
		const sec = Math.max(0, startMs / 1000)
		if (!meeting.hasAudio.mic && !meeting.hasAudio.remote) {
			setPosition(Math.floor(sec))
			return
		}
		const targetTrack: AudioTrack = meeting.hasAudio[preferredTrack]
			? preferredTrack
			: meeting.hasAudio.mic
				? 'mic'
				: 'remote'
		if (targetTrack === activeTrackToPlay && audioRef.current && audioRef.current.readyState >= 1) {
			pendingSeekRef.current = null
			applyAudioSeekAndPlay(audioRef.current, sec)
			return
		}
		pendingSeekRef.current = { track: targetTrack, sec }
		if (audioTrack !== targetTrack) {
			setAudioTrack(targetTrack)
		}
	}

	const handlePulseJumpToTurn = (turnId: string | null, startMs: number, track: AudioTrack) => {
		if (turnId) {
			handleJumpToEvidence(turnId)
			return
		}
		const nearestIdx = findNearestTurnIndexByMs(meeting.turns, startMs)
		const nearestTurn = nearestIdx >= 0 ? meeting.turns[nearestIdx] : undefined
		if (nearestTurn) {
			handleJumpToEvidence(nearestTurn.id)
			return
		}
		setTab('transcript')
		handlePulseSeekAndPlay(startMs, track)
	}

	const template = getSceneTemplate(meeting.scene, locale)
	const showActionsSection = template.showActions || meeting.notes.actions.length > 0
	const speakerFilterDisplay = speakerFilter ? speakerLookup.resolve(speakerFilter) : null

	const handleCopyMarkdown = () => {
		const md = formatNotesAsMarkdown(meeting, locale)
		void navigator.clipboard?.writeText(md).then(
			() => notify(t('已复制 Markdown 纪要到剪贴板', 'Copied Markdown notes to clipboard')),
			() => toast.danger(t('复制失败', 'Failed to copy')),
		)
	}

	const handleRegenerate = (focus?: string) => {
		if (!onRegenerateNotes || regenerating) return
		setRegenerating(true)
		void onRegenerateNotes(meeting.id, focus)
			.then(
				() => notify(t('AI 已重新生成终版纪要', 'AI regenerated final notes')),
				(err) =>
					toast.danger(
						err instanceof Error
							? err.message
							: t('重新生成纪要失败', 'Failed to regenerate notes'),
					),
			)
			.finally(() => setRegenerating(false))
	}

	const askReviewCopilot = async (question: string) => {
		const clean = question.trim()
		if (!clean || !onAskCopilot || copilotAsking) return
		const qId = String(Date.now())
		const recentHistory = copilotMessages.slice(-8).map((m) => ({ role: m.role, text: m.text }))
		setCopilotMessages((list) => [...list, { id: `${qId}-q`, role: 'user', text: clean }])
		setCopilotDraft('')
		setCopilotAsking(true)
		try {
			const answer = await onAskCopilot(meeting.id, clean, recentHistory)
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
	}

	const titleContent =
		meeting.status === 'completed' ? (
			editingTitleForId === meeting.id ? (
				<form
					className="relative flex min-w-0 flex-1 items-center"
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
						className="w-full pr-[4.5rem]"
						onChange={(e) => setTitleDraft(e.target.value)}
						onKeyDown={(event) => {
							if (event.key === 'Escape') {
								setEditingTitleForId(null)
								setTitleDraft(meeting.title)
							}
						}}
					/>
					<div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-1">
						<Button
							size="icon-sm"
							icon={<Check />}
							aria-label={t('保存标题', 'Save title')}
							type="submit"
							disabled={!titleDraft.trim()}
							className="size-7"
						/>
						<Button
							size="icon-sm"
							variant="ghost"
							icon={<X />}
							aria-label={t('取消编辑标题', 'Cancel edit')}
							className="size-7 text-basalt-muted-foreground hover:text-basalt-foreground"
							onClick={() => {
								setEditingTitleForId(null)
								setTitleDraft(meeting.title)
							}}
						/>
					</div>
				</form>
			) : (
				<span className="inline-flex max-w-full items-start gap-basalt-space-xs">
					<span className="min-w-0 break-words">{meeting.title}</span>
					<Button
						variant="ghost"
						size="icon-sm"
						className="mt-1 shrink-0"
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

	return (
		<div className="roso-view-split">
			{(meeting.hasAudio.mic || meeting.hasAudio.remote) && (
				<audio
					ref={audioRef}
					preload="metadata"
					src={`/api/meetings/${encodeURIComponent(meeting.id)}/audio/${activeTrackToPlay}`}
					onLoadedMetadata={(e) => {
						const d = e.currentTarget.duration
						if (Number.isFinite(d) && d > 0) {
							setAudioDurationSec(Math.round(d))
						}
						const pending = pendingSeekRef.current
						if (pending && pending.track === activeTrackToPlay) {
							pendingSeekRef.current = null
							applyAudioSeekAndPlay(e.currentTarget, pending.sec)
						}
					}}
					onCanPlay={(e) => {
						const pending = pendingSeekRef.current
						if (pending && pending.track === activeTrackToPlay) {
							pendingSeekRef.current = null
							applyAudioSeekAndPlay(e.currentTarget, pending.sec)
						}
					}}
					onTimeUpdate={(e) => setPosition(Math.floor(e.currentTarget.currentTime))}
					onEnded={() => setPlaying(false)}
				/>
			)}
			<PageHeader
				title={
					onBack ? (
						<span
							className={`flex w-full min-w-0 gap-basalt-space-sm ${
								editingTitleForId === meeting.id ? 'items-center' : 'items-start'
							}`}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								icon={<ArrowLeft />}
								aria-label={t('返回', 'Back')}
								title={t('返回上一页', 'Go back')}
								data-testid="page-back-button"
								className={
									editingTitleForId === meeting.id
										? 'shrink-0 text-basalt-muted-foreground hover:text-basalt-foreground'
										: 'mt-0.5 shrink-0 text-basalt-muted-foreground hover:text-basalt-foreground'
								}
								onClick={onBack}
							/>
							{titleContent}
						</span>
					) : (
						titleContent
					)
				}
				description={`${new Date(meeting.createdAt).toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN')} · ${getSceneLabel(meeting.scene, locale)} · ${meeting.status === 'completed' ? t('已完成', 'Completed') : t('进行中', 'Active')}`}
				actions={
					<>
						<SegmentControl
							aria-label={t('视图', 'View')}
							className="shrink-0"
							value={tab}
							onValueChange={(v) => setTab(v as 'overview' | 'notes' | 'transcript' | 'artifacts')}
							options={[
								{ value: 'overview', label: t('概览', 'Overview') },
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
									icon={<Share2 />}
									data-testid="review-export-menu"
									className="shrink-0 whitespace-nowrap"
								>
									{t('导出与生成', 'Export & Build')}
									<ChevronDown className="size-basalt-icon-sm shrink-0 opacity-80" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="w-56">
								<DropdownMenuLabel>{t('AI 交付物', 'AI Deliverables')}</DropdownMenuLabel>
								<DropdownMenuItem onSelect={() => setRunningPlugin('pptx-deck')}>
									<Presentation className="size-basalt-icon-lg shrink-0 text-amber-500" />
									{t('演示文稿 (PPTX)', 'Slide Deck (PPTX)')}
								</DropdownMenuItem>
								<DropdownMenuItem onSelect={() => setRunningPlugin('pdf-report')}>
									<FileText className="size-basalt-icon-lg shrink-0 text-rose-500" />
									{t('PDF 会议报告', 'PDF Report')}
								</DropdownMenuItem>
								<DropdownMenuItem onSelect={() => setRunningPlugin('transcript-export')}>
									<ScrollText className="size-basalt-icon-lg shrink-0 text-emerald-600" />
									{t('导出文档', 'Export Document')}
								</DropdownMenuItem>
								<DropdownMenuItem onSelect={() => setRunningPlugin('weekly-report')}>
									<Mail className="size-basalt-icon-lg shrink-0 text-basalt-link" />
									{t('跟进邮件', 'Follow-up Email')}
								</DropdownMenuItem>
								{whiteboardEnabled && onStartWhiteboard ? (
									<DropdownMenuItem
										data-testid="review-export-whiteboard"
										disabled={Boolean(runningWhiteboard)}
										onSelect={() => void handleStartWhiteboard()}
									>
										<GitBranch className="size-basalt-icon-lg shrink-0 text-basalt-link" />
										{t('AI 逻辑白板', 'AI Logic Whiteboard')}
									</DropdownMenuItem>
								) : null}
								{onInspectAudio && onComputeTranscribe && onPutTranscript ? (
									<DropdownMenuItem
										data-testid="review-menu-multi-asr"
										onSelect={() => setMultiAsrOpen(true)}
									>
										<AudioLines className="size-basalt-icon-lg shrink-0 text-basalt-accent" />
										{t('多模型二次转录', 'Multi-ASR Re-transcribe')}
									</DropdownMenuItem>
								) : null}
								<DropdownMenuSeparator />
								<DropdownMenuLabel>{t('导出与延续', 'Export & Follow-up')}</DropdownMenuLabel>
								<DropdownMenuItem onSelect={handleCopyMarkdown}>
									<Copy className="size-basalt-icon-lg shrink-0" />
									{t('复制 Markdown 纪要', 'Copy Markdown Notes')}
								</DropdownMenuItem>
								<DropdownMenuItem onSelect={() => setCreatingFollowUp(true)}>
									<BookPlus className="size-basalt-icon-lg shrink-0" />
									{t('新建关联会议', 'New Follow-up Meeting')}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</>
				}
			/>

			{tab !== 'overview' &&
			analytics &&
			(analytics.speakers.length > 0 ||
				analytics.actionStats.total > 0 ||
				analytics.decisionCount > 0) ? (
				<LayerCard padding="sm" className="flex-none" data-testid="review-insights-bar">
					<div className="flex flex-col gap-basalt-space-sm lg:flex-row lg:items-center lg:justify-between lg:gap-basalt-layout">
						<div className="min-w-0 flex-1 space-y-basalt-space-sm">
							<div className="flex flex-wrap items-center gap-basalt-space-md">
								<TagBadge
									name={getSceneLabel(meeting.scene, locale)}
									color={sceneAccentColor(meeting.scene)}
									size="sm"
								/>
								{analytics.speakers.length > 0 ? (
									<span className="inline-flex items-center gap-basalt-space-md text-basalt-sm text-basalt-muted-foreground">
										<Users className="size-basalt-icon-sm shrink-0" />
										{t(
											`${analytics.speakers.length} 位说话人 · ${analytics.turnCount} 段发言`,
											`${analytics.speakers.length} speakers · ${analytics.turnCount} turns`,
										)}
									</span>
								) : null}
								{analytics.decisionCount > 0 ? (
									<Badge tone="info">
										{t(`${analytics.decisionCount} 项决策`, `${analytics.decisionCount} decisions`)}
									</Badge>
								) : null}
								{analytics.riskCount > 0 ? (
									<Badge tone="warning">
										{t(`${analytics.riskCount} 项风险`, `${analytics.riskCount} risks`)}
									</Badge>
								) : null}
								{analytics.overlapCount > 0 ? (
									<Badge tone="neutral">
										{t(`${analytics.overlapCount} 次插话`, `${analytics.overlapCount} overlaps`)}
									</Badge>
								) : null}
							</div>

							{analytics.speakers.length > 0 ? (
								<div className="space-y-1.5">
									<div className="roso-speaker-bar">
										{analytics.speakers.map((s) => {
											const tone = speakerTone(s.track, s.speaker, speakerOrderMap)
											const isActive = speakerFilter === s.speaker
											const segDisplay = speakerLookup.resolve(s.speaker)
											return (
												<button
													key={s.speaker}
													type="button"
													title={`${segDisplay.displayName} · ${s.sharePct}% (${t(`${s.turnCount} 段`, `${s.turnCount} turns`)})`}
													style={{ flexGrow: Math.max(1, s.sharePct) }}
													className={`roso-speaker-segment ${tone} ${isActive ? 'is-active' : ''}`}
													onClick={() => {
														setSpeakerFilter((prev) => (prev === s.speaker ? null : s.speaker))
														setTab('transcript')
													}}
												/>
											)
										})}
									</div>
									<div className="flex flex-wrap items-center gap-1.5">
										{analytics.speakers.slice(0, 6).map((s) => {
											const tone = speakerTone(s.track, s.speaker, speakerOrderMap)
											const isActive = speakerFilter === s.speaker
											const chipDisplay = speakerLookup.resolve(s.speaker)
											const resolvedChipPerson = chipDisplay.person
											const filterBtn = (
												<button
													type="button"
													data-testid="review-speaker-chip-btn"
													className="inline-flex min-w-0 items-center gap-1.5"
													onClick={() => {
														setSpeakerFilter((prev) => (prev === s.speaker ? null : s.speaker))
														setTab('transcript')
													}}
												>
													{resolvedChipPerson ? (
														<PersonAvatar
															name={resolvedChipPerson.name}
															avatar={resolvedChipPerson.avatar}
															personId={resolvedChipPerson.personId}
															email={resolvedChipPerson.email}
															color={resolvedChipPerson.color}
															size="xs"
														/>
													) : (
														<span className="roso-speaker-chip-dot" aria-hidden="true" />
													)}
													<span className="max-w-36 truncate font-medium">
														{chipDisplay.displayName}
													</span>
													<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
														{s.sharePct}%
													</span>
												</button>
											)
											return (
												<div
													key={s.speaker}
													className={`roso-speaker-chip ${tone} ${isActive ? 'is-active' : ''} ${
														resolvedChipPerson ? 'pl-1' : ''
													}`}
												>
													{resolvedChipPerson ? (
														<PersonHoverCard
															person={resolvedChipPerson}
															onOpenPerson={onOpenPerson}
															side="bottom"
														>
															{filterBtn}
														</PersonHoverCard>
													) : (
														filterBtn
													)}
													{onOverrideSpeaker ? (
														<SpeakerAssignPopover
															mode="review-speaker"
															track={s.track}
															currentSpeaker={s.speaker}
															candidates={speakerCandidatesByTrack[s.track]}
															attendees={meeting.attendees ?? []}
															people={people}
															entities={meeting.workspace.entities ?? []}
															speakerOrderMap={speakerOrderMap}
															resolvedPerson={resolvedChipPerson}
															showHoverCard={false}
															side="bottom"
															onSubmit={handleOverrideSpeaker}
															onOpenPerson={onOpenPerson}
															trigger={
																<button
																	type="button"
																	data-testid="review-speaker-link-btn"
																	aria-label={t(
																		`关联说话人 ${chipDisplay.displayName}`,
																		`Link speaker ${chipDisplay.displayName}`,
																	)}
																	title={t(
																		'关联到人物目录或改名',
																		'Link to people directory or rename',
																	)}
																	className="-mr-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full text-basalt-muted-foreground transition-colors hover:bg-basalt-hover hover:text-basalt-foreground"
																>
																	<Pencil className="size-2.5" />
																</button>
															}
														/>
													) : null}
												</div>
											)
										})}
									</div>
								</div>
							) : null}
						</div>

						{analytics.actionStats.total > 0 ? (
							<div className="w-full shrink-0 lg:w-48">
								<Meter
									size="sm"
									tone={analytics.actionStats.pct === 100 ? 'success' : 'default'}
									label={t('待办完成率', 'Actions Done')}
									value={analytics.actionStats.pct}
									customValue={`${analytics.actionStats.done}/${analytics.actionStats.total}`}
								/>
							</div>
						) : null}
					</div>
				</LayerCard>
			) : null}

			{tab === 'overview' ? (
				<LayerCard className="roso-pulse-card">
					<MeetingPulseOverview
						meeting={meeting}
						people={people}
						speakerOrderMap={speakerOrderMap}
						currentSec={position}
						playing={playing}
						hasAudio={Boolean(meeting.hasAudio.mic || meeting.hasAudio.remote)}
						onSeekAndPlay={handlePulseSeekAndPlay}
						onTogglePlay={togglePlay}
						onJumpToTurn={handlePulseJumpToTurn}
						onOpenPerson={onOpenPerson}
					/>
				</LayerCard>
			) : (
				<div className="roso-split-grid" data-split="review">
					<LayerCard className="roso-split-pane">
						{tab === 'notes' ? (
							<LayerCard.Body
								className="roso-split-scroll space-y-basalt-layout"
								role="document"
								onMouseUp={composer.onMouseUp}
							>
								<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
									<Code>
										{t(
											'notes.md · 终版 · 选中文字可让 AI 继续精修',
											'notes.md · Final · Select text to ask AI to refine',
										)}
									</Code>
									<div className="flex items-center gap-basalt-space-md">
										<Button
											size="sm"
											variant="ghost"
											icon={<Copy />}
											className="shrink-0 whitespace-nowrap"
											onClick={handleCopyMarkdown}
										>
											{t('复制 Markdown', 'Copy MD')}
										</Button>
										{onRegenerateNotes ? (
											<DropdownMenu>
												<DropdownMenuTrigger asChild>
													<Button
														size="sm"
														variant="outline"
														icon={<RefreshCw />}
														loading={regenerating}
														data-testid="review-regenerate-notes"
														className="shrink-0 whitespace-nowrap"
													>
														{t('AI 重写纪要', 'AI Rewrite')}
													</Button>
												</DropdownMenuTrigger>
												<DropdownMenuContent align="end">
													<DropdownMenuItem onSelect={() => handleRegenerate()}>
														<Sparkles className="size-basalt-icon-lg shrink-0" />
														{t('全面精修（按当前语言）', 'Full Polish (Current Language)')}
													</DropdownMenuItem>
													<DropdownMenuItem
														onSelect={() =>
															handleRegenerate(
																t(
																	'提炼为高管一页纸摘要，突出核心结论与商业影响',
																	'Condense into an executive one-pager highlighting key decisions and impact',
																),
															)
														}
													>
														{t('高管一页纸摘要', 'Executive One-Pager')}
													</DropdownMenuItem>
													<DropdownMenuItem
														onSelect={() =>
															handleRegenerate(
																t(
																	'重点细化行动项、责任人与阻塞风险',
																	'Emphasize concrete action items, owners, and blockers',
																),
															)
														}
													>
														{t('行动项与风险优先', 'Action & Risk Focus')}
													</DropdownMenuItem>
													<DropdownMenuItem
														onSelect={() =>
															handleRegenerate(
																t(
																	'保留完整技术方案细节、权衡与架构结论',
																	'Preserve technical design details, trade-offs, and architecture decisions',
																),
															)
														}
													>
														{t('技术细节深度版', 'Technical Deep Dive')}
													</DropdownMenuItem>
												</DropdownMenuContent>
											</DropdownMenu>
										) : null}
									</div>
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
												t('暂无会议总览', 'No summary yet')}
										</Text>
									</SectionRule>
								</section>

								<Separator />

								{(meeting.workspace.entities?.length ?? 0) > 0 ? (
									<EntitiesSection
										entities={meeting.workspace.entities ?? []}
										attendees={meeting.attendees ?? []}
										people={people}
										focus={null}
										title={template.entitiesTitle}
										onNote={(targetId, quote, element) =>
											composer.openFor({ scope: 'notes', targetId, quote }, element)
										}
										onOpenPerson={onOpenPerson}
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
													meeting.notes.actions.map((item, idx) => (
														<li
															key={`${item.id}-${idx}`}
															className="flex items-start justify-between gap-basalt-space-md"
														>
															<div className="flex items-start gap-basalt-space-lg">
																<Checkbox
																	aria-label={item.text}
																	checked={item.done && !item.dismissed}
																	className="mt-0.5 shrink-0"
																	onCheckedChange={() => void onToggleAction(meeting.id, item.id)}
																/>
																<span
																	className={
																		item.done || item.dismissed
																			? 'text-basalt-muted-foreground line-through'
																			: 'text-basalt-foreground'
																	}
																>
																	{item.text}
																</span>
																{item.dismissed ? (
																	<Badge tone="neutral" className="shrink-0">
																		{t('已忽略', 'Dismissed')}
																	</Badge>
																) : null}
															</div>
															{item.owner ? (
																<InlinePersonTag
																	person={speakerLookup.resolve(item.owner).person}
																	fallbackLabel={`@${item.owner}`}
																	onOpenPerson={onOpenPerson}
																/>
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
											<ul className="list-disc space-y-basalt-space-sm pl-5 text-basalt-sm leading-relaxed">
												{meeting.notes.risks.map((item) => (
													<li key={item}>{item}</li>
												))}
											</ul>
										</SectionRule>
									</section>
								) : null}

								{onListDocuments && onGetDocument && onDeleteDocument ? (
									<ExternalReportsSection
										meetingId={meeting.id}
										docsRevision={docsRevision}
										onListDocuments={(mid, kind) => onListDocuments(mid, kind)}
										onGetDocument={onGetDocument}
										onDeleteDocument={onDeleteDocument}
										notify={notify}
									/>
								) : null}
							</LayerCard.Body>
						) : null}

						{tab === 'transcript' ? (
							<LayerCard.Body className="flex min-h-0 flex-1 flex-col p-0">
								<VirtualTranscriptList
									ref={reviewTranscriptRef}
									variant="review"
									turns={filteredTurns}
									allTurnsForCandidates={meeting.turns}
									entities={meeting.workspace.entities ?? []}
									attendees={meeting.attendees ?? []}
									people={people}
									speakerOrderMap={speakerOrderMap}
									showTranslation={true}
									highlightedTurnId={highlightedTurnId}
									playingPositionMs={playing ? position * 1000 : null}
									scrollClassName="roso-split-scroll pt-basalt-card"
									headerSlot={
										meeting.turns.length > 0 ? (
											<div className="flex flex-wrap items-center gap-basalt-space-md px-basalt-card pb-basalt-space-sm">
												<div className="relative min-w-44 flex-1">
													<Input
														size="sm"
														aria-label={t('搜索逐字稿', 'Search transcript')}
														placeholder={t(
															'在逐字稿中检索关键词或说话人…',
															'Search transcript or speaker…',
														)}
														value={transcriptQuery}
														onChange={(e) => setTranscriptQuery(e.target.value)}
													/>
												</div>
												{onInspectAudio && onComputeTranscribe && onPutTranscript ? (
													<Button
														size="sm"
														variant="outline"
														icon={<AudioLines />}
														data-testid="review-open-multi-asr"
														className="shrink-0 whitespace-nowrap"
														onClick={() => setMultiAsrOpen(true)}
													>
														{t('多模型二次转录', 'Multi-ASR')}
													</Button>
												) : null}
												{speakerFilter && speakerFilterDisplay ? (
													<Badge
														tone="info"
														dismissLabel={t('清除说话人筛选', 'Clear speaker filter')}
														onDismiss={() => setSpeakerFilter(null)}
													>
														{t('仅看：', 'Speaker: ')}
														{speakerFilterDisplay.displayName}
													</Badge>
												) : null}
												{transcriptQuery || speakerFilter ? (
													<Text
														size="xs"
														tone="muted"
														className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums"
													>
														{filteredTurns.length}/{meeting.turns.length}
													</Text>
												) : null}
											</div>
										) : null
									}
									emptySlot={
										meeting.turns.length === 0 ? (
											<Empty
												title={t('本场会议没有转录片段', 'No transcript turns recorded')}
												size="sm"
											/>
										) : (
											<Empty
												icon={<Search />}
												title={t('没有匹配的转录片段', 'No matching transcript turns')}
												size="sm"
												action={
													<Button
														size="sm"
														variant="outline"
														onClick={() => {
															setTranscriptQuery('')
															setSpeakerFilter(null)
														}}
													>
														{t('清除筛选', 'Clear Filters')}
													</Button>
												}
											/>
										)
									}
									onMouseUp={composer.onMouseUp}
									onOverrideSpeaker={onOverrideSpeaker ? handleOverrideSpeaker : undefined}
									onOpenPerson={onOpenPerson}
									onQuickNote={handleQuickReviewTranscriptNote}
									onSeekSec={seekTo}
								/>
							</LayerCard.Body>
						) : null}

						{tab === 'artifacts' ? (
							<LayerCard.Body className="roso-split-scroll space-y-basalt-layout">
								<SectionRule
									title={t('交付物工作台', 'Deliverables Studio')}
									hint={t(
										'基于本场纪要与逐字稿一键提炼',
										'Generated from meeting notes & transcript',
									)}
								>
									<div className="roso-deliverable-grid" data-testid="deliverables-studio">
										<button
											type="button"
											className="roso-deliverable-card is-amber basalt-focus"
											onClick={() => setRunningPlugin('pptx-deck')}
										>
											<span className="roso-deliverable-icon" aria-hidden="true">
												<Presentation />
											</span>
											<span className="flex min-w-0 flex-1 flex-col gap-basalt-space-xs">
												<span className="block text-basalt-md font-semibold leading-snug text-basalt-foreground">
													{t('演示文稿 (PPTX)', 'Slide Deck (PPTX)')}
												</span>
												<span className="block truncate text-basalt-sm leading-snug text-basalt-muted-foreground">
													{t(
														'自动排版核心结论、议程与讲者备注',
														'Slides with key takeaways & speaker notes',
													)}
												</span>
											</span>
										</button>

										<button
											type="button"
											className="roso-deliverable-card is-rose basalt-focus"
											onClick={() => setRunningPlugin('pdf-report')}
										>
											<span className="roso-deliverable-icon" aria-hidden="true">
												<FileText />
											</span>
											<span className="flex min-w-0 flex-1 flex-col gap-basalt-space-xs">
												<span className="block text-basalt-md font-semibold leading-snug text-basalt-foreground">
													{t('PDF 会议报告', 'PDF Report')}
												</span>
												<span className="block truncate text-basalt-sm leading-snug text-basalt-muted-foreground">
													{t(
														'自动排版打印级纪要、决策与行动项文档',
														'Print-ready A4 minutes, decisions & actions',
													)}
												</span>
											</span>
										</button>

										<button
											type="button"
											className="roso-deliverable-card is-emerald basalt-focus"
											onClick={() => setRunningPlugin('transcript-export')}
										>
											<span className="roso-deliverable-icon" aria-hidden="true">
												<ScrollText />
											</span>
											<span className="flex min-w-0 flex-1 flex-col gap-basalt-space-xs">
												<span className="block text-basalt-md font-semibold leading-snug text-basalt-foreground">
													{t('导出文档', 'Export Document')}
												</span>
												<span className="block truncate text-basalt-sm leading-snug text-basalt-muted-foreground">
													{t(
														'自选复盘模块、AI 总结与翻译，导出 PDF / HTML / MD',
														'Pick review modules, AI summary & translation to PDF / HTML / MD',
													)}
												</span>
											</span>
										</button>

										<button
											type="button"
											className="roso-deliverable-card is-indigo basalt-focus"
											onClick={() => setRunningPlugin('weekly-report')}
										>
											<span className="roso-deliverable-icon" aria-hidden="true">
												<Mail />
											</span>
											<span className="flex min-w-0 flex-1 flex-col gap-basalt-space-xs">
												<span className="block text-basalt-md font-semibold leading-snug text-basalt-foreground">
													{t('跟进邮件', 'Follow-up Email')}
												</span>
												<span className="block truncate text-basalt-sm leading-snug text-basalt-muted-foreground">
													{t(
														'提炼共识、行动项与责任人同步清单',
														'Recap decisions, owners & next steps',
													)}
												</span>
											</span>
										</button>
										{whiteboardEnabled && onStartWhiteboard ? (
											<button
												type="button"
												data-testid="deliverable-whiteboard-card"
												disabled={Boolean(runningWhiteboard)}
												className="roso-deliverable-card is-indigo basalt-focus lg:col-span-2"
												onClick={() => void handleStartWhiteboard()}
											>
												<span className="roso-deliverable-icon" aria-hidden="true">
													<GitBranch />
												</span>
												<span className="flex min-w-0 flex-1 flex-col gap-basalt-space-xs">
													<span className="block text-basalt-md font-semibold leading-snug text-basalt-foreground">
														{t('AI 逻辑白板', 'AI Logic Whiteboard')}
													</span>
													<span className="block truncate text-basalt-sm leading-snug text-basalt-muted-foreground">
														{t(
															'自动提炼议题脉络、人物观点碰撞与可回听证据卡片（仅本机保存）',
															'Map topics, speaker viewpoints & grounded evidence cards (local only)',
														)}
													</span>
												</span>
											</button>
										) : null}
									</div>
								</SectionRule>

								{runningWhiteboard ? (
									<LayerCard padding="md" outlined data-testid="whiteboard-running-card">
										<div className="flex items-center justify-between gap-basalt-space-md">
											<div className="min-w-0 space-y-basalt-space-xs">
												<div className="flex items-center gap-basalt-space-sm">
													<Text bold>
														{t('正在生成 AI 逻辑白板…', 'Generating AI Logic Whiteboard…')}
													</Text>
													<WhiteboardElapsedClock createdAt={runningWhiteboard.createdAt} />
												</div>
												<Text size="xs" tone="muted">
													{runningWhiteboard.steps[runningWhiteboard.currentStep] ??
														t(
															'正在梳理发言观点与议题逻辑',
															'Extracting viewpoints and topic logic',
														)}
												</Text>
											</div>
											{onCancelPluginRun ? (
												<Button
													size="sm"
													variant="outline"
													data-testid="cancel-whiteboard-run-btn"
													onClick={() => void onCancelPluginRun(runningWhiteboard.runId)}
												>
													{t('取消', 'Cancel')}
												</Button>
											) : null}
										</div>
									</LayerCard>
								) : null}

								{latestFailedWhiteboard && whiteboardEnabled ? (
									<Banner
										tone="danger"
										size="sm"
										data-testid="whiteboard-error-banner"
										title={t('上次 AI 逻辑白板生成未完成', 'Last AI Logic Whiteboard run failed')}
										description={
											latestFailedWhiteboard.error ||
											t(
												'模型响应超时或格式异常，请点击重试。',
												'Model timed out or returned invalid format.',
											)
										}
										action={
											onStartWhiteboard ? (
												<Button
													size="sm"
													variant="outline"
													onClick={() => void handleStartWhiteboard()}
												>
													{t('重试生成', 'Retry')}
												</Button>
											) : undefined
										}
									/>
								) : null}

								{succeededRuns.length === 0 && !runningWhiteboard ? (
									<div className="py-6">
										<Empty
											size="sm"
											icon={<Sparkles />}
											title={t('尚未生成交付产物', 'No deliverables generated yet')}
											description={t(
												'点击上方任意交付物卡片即可立即生成，历史产出将归档在此。',
												'Pick any deliverable card above to generate; completed files will appear here.',
											)}
										/>
									</div>
								) : (
									succeededRuns.map((run) => (
										<SectionRule
											key={run.runId}
											title={
												run.pluginId === 'pptx-deck'
													? t('演示文稿 (PPTX)', 'Slide Deck (PPTX)')
													: run.pluginId === 'pdf-report'
														? t('PDF 会议报告', 'PDF Report')
														: run.pluginId === 'transcript-export'
															? t('导出文档', 'Export Document')
															: run.pluginId === 'weekly-report'
																? t('跟进邮件', 'Follow-up Email')
																: run.pluginId === 'meeting-whiteboard'
																	? t('AI 逻辑白板', 'AI Logic Whiteboard')
																	: `${run.pluginId} · ${run.commandId}`
											}
										>
											<PluginResultsList
												results={run.results}
												run={run}
												meetingId={meeting.id}
												whiteboardEnabled={whiteboardEnabled}
												onOpenViewer={(args) => setActiveWhiteboardRun(args)}
												notify={notify}
												onReveal={onReveal}
											/>
										</SectionRule>
									))
								)}
							</LayerCard.Body>
						) : null}
					</LayerCard>

					<div className="roso-split-pane relative -m-2 flex min-w-0 flex-col gap-basalt-layout p-2 md:overflow-y-auto">
						{onAskCopilot ? (
							<SegmentControl
								aria-label={t('复盘侧栏模式', 'Review sidebar mode')}
								value={rightRailTab}
								onValueChange={(v) => setRightRailTab(v as 'playback' | 'copilot')}
								options={[
									{ value: 'playback', label: t('回听与信息', 'Playback') },
									{ value: 'copilot', label: 'Rosō AI' },
								]}
							/>
						) : null}

						{rightRailTab === 'copilot' && onAskCopilot ? (
							<LayerCard
								className="flex min-h-0 flex-1 flex-col"
								data-testid="review-copilot-panel"
							>
								<LayerCard.Header divided>
									<div className="flex items-center gap-basalt-space-lg">
										<Sparkles className="size-basalt-icon-lg shrink-0 text-basalt-link" />
										<LayerCard.Title>{t('Rosō AI 复盘助手', 'Rosō AI Review')}</LayerCard.Title>
									</div>
								</LayerCard.Header>
								<LayerCard.Body
									className={`flex flex-col gap-basalt-space-md md:min-h-0 md:flex-1 md:overflow-y-auto ${copilotMessages.length === 0 ? 'justify-center' : ''}`}
								>
									{copilotMessages.length === 0 ? (
										<Empty
											size="sm"
											icon={<Sparkles />}
											title={t('深度追问与同步修正', 'Ask & Sync Corrections')}
											description={t(
												'基于终版纪要、逐字稿、工作区与文档作答；直接指出任何错误即可同步修正全部资产。',
												'Answers from notes, transcript, workspace, and docs. Point out any error to sync fixes across all assets.',
											)}
										/>
									) : (
										copilotMessages.map((msg) => (
											<LayerCard
												key={msg.id}
												padding="sm"
												outlined={msg.role === 'user'}
												className="shrink-0 space-y-basalt-space-sm"
											>
												{msg.role === 'ai' ? (
													<MarkdownContent content={msg.text} />
												) : (
													<Text size="sm" className="whitespace-pre-wrap leading-relaxed">
														{msg.text}
													</Text>
												)}
												{msg.role === 'ai' ? (
													<Button
														size="sm"
														variant="outline"
														icon={<Plus />}
														onClick={() =>
															void onSubmitAnnotation({
																meetingId: meeting.id,
																scope: 'notes',
																targetId: 'summary',
																quote: t('Rosō AI 提炼', 'Rosō AI insight'),
																note: msg.text,
															}).then(() =>
																notify(t('已提交 AI 写入终版纪要', 'Sent to AI to update notes')),
															)
														}
													>
														{t('写入纪要', 'Add to Notes')}
													</Button>
												) : null}
											</LayerCard>
										))
									)}
								</LayerCard.Body>
								<LayerCard.Well className="flex-none space-y-basalt-space-sm">
									<div className="flex flex-wrap gap-basalt-space-md">
										{(isEn ? REVIEW_COPILOT_PROMPTS_EN : REVIEW_COPILOT_PROMPTS_ZH).map(
											(prompt) => (
												<Button
													key={prompt}
													size="sm"
													variant="outline"
													disabled={copilotAsking}
													className="max-w-full shrink-0 whitespace-nowrap"
													onClick={() => void askReviewCopilot(prompt)}
												>
													<span className="truncate">{prompt}</span>
												</Button>
											),
										)}
									</div>
									<form
										className="flex items-center gap-basalt-space-sm"
										onSubmit={(event) => {
											event.preventDefault()
											void askReviewCopilot(copilotDraft)
										}}
									>
										<Input
											aria-label={t('向 Rosō AI 提问', 'Ask Rosō AI')}
											placeholder={t(
												'追问细节，或直接指出错误同步修正纪要与逐字稿…',
												'Ask details, or point out errors to sync fixes across notes & transcript…',
											)}
											value={copilotDraft}
											className="min-w-0 flex-1"
											onChange={(e) => setCopilotDraft(e.target.value)}
										/>
										<Button
											type="submit"
											size="icon"
											icon={<ArrowUp />}
											aria-label={t('发送', 'Send')}
											loading={copilotAsking}
											disabled={!copilotDraft.trim()}
										/>
									</form>
								</LayerCard.Well>
							</LayerCard>
						) : (
							<>
								<LayerCard className="shrink-0">
									<LayerCard.Header>
										<div className="min-w-0 flex-1 space-y-basalt-space-xs">
											<LayerCard.Title>{t('回听', 'Playback')}</LayerCard.Title>
											<LayerCard.Description className="truncate font-basalt-mono">
												{meeting.hasAudio.mic && meeting.hasAudio.remote
													? 'mic.wav · remote.wav'
													: meeting.hasAudio.mic
														? 'mic.wav'
														: meeting.hasAudio.remote
															? 'remote.wav'
															: t('无录音文件', 'No audio files')}
											</LayerCard.Description>
										</div>
										<div className="flex shrink-0 items-center gap-basalt-space-md">
											<Button
												size="sm"
												variant="ghost"
												aria-label={t('切换播放倍速', 'Playback speed')}
												className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums"
												onClick={() => {
													const idx = PLAYBACK_RATES.indexOf(
														playbackRate as (typeof PLAYBACK_RATES)[number],
													)
													const next = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1
													setPlaybackRate(next)
												}}
											>
												{playbackRate}x
											</Button>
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
										</div>
									</LayerCard.Header>
									<LayerCard.Body className="space-y-basalt-space-md">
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
													<span className="shrink-0 whitespace-nowrap">
														{formatDurationClock(position)}
													</span>
													<span className="min-w-0 truncate">{activeChapter?.label}</span>
													<span className="shrink-0 whitespace-nowrap">
														{formatDurationClock(durationMax)}
													</span>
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
														<span className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums text-basalt-muted-foreground">
															{formatDurationClock(item.at)}
														</span>
														<span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
													</Button>
												</li>
											))}
										</ol>
									</LayerCard.Body>
								</LayerCard>

								<LayerCard className="shrink-0">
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
														void onUpdateMeetingMeta(meeting.id, { seriesId: nextSeriesId }).then(
															() =>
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

								{onFetchMeetingUsage ? (
									<MeetingUsageCard
										meetingId={meeting.id}
										usageRevision={usageRevision}
										lastUsageMeetingId={lastUsageMeetingId}
										onFetchMeetingUsage={onFetchMeetingUsage}
										onOpenStats={() => onOpenView('stats')}
									/>
								) : null}

								{analytics && analytics.emotionHighlights.length > 0 ? (
									<LayerCard className="shrink-0">
										<LayerCard.Header>
											<LayerCard.Title>
												{t('高光语气与情绪时刻', 'Vocal & Emotion Highlights')}
											</LayerCard.Title>
										</LayerCard.Header>
										<LayerCard.Body className="flex flex-wrap gap-basalt-space-md">
											{analytics.emotionHighlights.map((h) => {
												const hDisplay = speakerLookup.resolve(h.speaker)
												const btn = (
													<Button
														key={h.turnId}
														size="sm"
														variant="outline"
														className="shrink-0 whitespace-nowrap"
														onClick={() => {
															seekTo(h.startMs / 1000)
															setTab('transcript')
														}}
													>
														<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-muted-foreground tabular-nums">
															{h.at}
														</span>
														{hDisplay.person ? (
															<PersonAvatar
																name={hDisplay.person.name}
																avatar={hDisplay.person.avatar}
																personId={hDisplay.person.personId}
																email={hDisplay.person.email}
																color={hDisplay.person.color}
																size="xs"
															/>
														) : null}
														<span>{hDisplay.displayName}</span>
														<Badge tone={h.tone} variant="soft">
															{h.label}
														</Badge>
													</Button>
												)
												return hDisplay.person ? (
													<PersonHoverCard
														key={h.turnId}
														person={hDisplay.person}
														onOpenPerson={onOpenPerson}
														side="top"
													>
														{btn}
													</PersonHoverCard>
												) : (
													btn
												)
											})}
										</LayerCard.Body>
									</LayerCard>
								) : null}

								{noteSuggestions.map((sug, idx) => (
									<LayerCard key={`${sug.targetId}-${String(idx)}`} className="shrink-0">
										<LayerCard.Header>
											<div className="min-w-0 space-y-basalt-space-xs">
												<LayerCard.Title>{sug.title}</LayerCard.Title>
												<LayerCard.Description>
													{t('AI 建议', 'AI Suggestion')}
												</LayerCard.Description>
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
													}).then(() =>
														notify(t('已交由 AI 执行修订建议', 'Submitted suggestion to AI')),
													)
												}
											>
												{t('交由 AI 修改', 'Apply with AI')}
											</Button>
										</LayerCard.Body>
									</LayerCard>
								))}
							</>
						)}
					</div>
				</div>
			)}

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

			{onInspectAudio &&
			onComputeTranscribe &&
			onComputeFuse &&
			onGetTranscriptRevision &&
			onPutTranscript &&
			onPutDocument ? (
				<MultiAsrModal
					open={multiAsrOpen}
					onOpenChange={setMultiAsrOpen}
					meeting={meeting}
					onInspectAudio={onInspectAudio}
					onComputeTranscribe={onComputeTranscribe}
					onComputeFuse={onComputeFuse}
					onGetTranscriptRevision={onGetTranscriptRevision}
					onPutTranscript={onPutTranscript}
					onPutDocument={(mid, slug, payload) => onPutDocument(mid, slug, payload)}
					notify={notify}
				/>
			) : null}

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
			{activeWhiteboardRun ? (
				<Suspense fallback={null}>
					<WhiteboardViewerModal
						open
						onOpenChange={(next) => {
							if (!next) setActiveWhiteboardRun(null)
						}}
						meetingId={activeWhiteboardRun.meetingId}
						runId={activeWhiteboardRun.runId}
						title={activeWhiteboardRun.title}
						onJumpToEvidence={handleJumpToEvidence}
					/>
				</Suspense>
			) : null}
		</div>
	)
}
