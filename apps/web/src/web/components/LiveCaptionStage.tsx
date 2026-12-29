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
	Popover,
	PopoverContent,
	PopoverTrigger,
	SegmentControl,
	Separator,
	Spinner,
	Switch,
	Text,
} from '@nocoo/basalt'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import {
	AudioLines,
	ChevronDown,
	Languages,
	Mic,
	Scissors,
	Sparkles,
	Users,
} from '@nocoo/basalt/icons'
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	AiTelemetryStatus,
	AudioTrack,
	MeetingAttendee,
	MeetingDetail,
	MeetingLiveTranslateState,
	PersonProfile,
	PublicAppSettings,
	RecordingMode,
	TranscriptTurn,
	TranslationSettings,
	UiLocale,
	UpdateMeetingLiveTranslateInput,
	WorkspaceEntity,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	type LiveStageInput,
	type LiveStageRow,
	LiveStageStore,
} from '../mvvm/liveStageViewModel.ts'
import {
	formatDurationClock,
	type LiveAgentCapsuleKey,
	type LiveStageModelChip,
	type LiveStageModelsSummary,
	type SpeakerCandidate,
} from '../viewmodels/sessionState.ts'
import {
	type LiveInterpretAudioHandle,
	LiveInterpretControls,
	LiveInterpretRibbon,
} from './LiveInterpretDeck.tsx'
import { PersonAvatar, PersonHoverCard } from './PersonAvatar.tsx'
import { SpeakerAssignPopover, type SpeakerAssignSubmitInput } from './SpeakerAssignPopover.tsx'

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

function agentCapsuleIcon(key: LiveStageModelChip['key']) {
	switch (key) {
		case 'stt':
			return Mic
		case 'diarization':
			return Users
		case 'audio_jev':
			return AudioLines
		case 'batch':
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

const LiveElapsedClock = memo(function LiveElapsedClock({
	status,
	durationSec,
	updatedAt,
}: {
	status: MeetingDetail['status']
	durationSec: number
	updatedAt: string
}) {
	const [liveSec, setLiveSec] = useState(durationSec)

	useEffect(() => {
		if (status !== 'live') {
			setLiveSec(durationSec)
			return
		}
		const startedAt = new Date(updatedAt).getTime()
		const updateClock = () => {
			const delta = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
			setLiveSec(durationSec + delta)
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
	}, [status, durationSec, updatedAt])

	return (
		<span className="whitespace-nowrap font-basalt-mono tabular-nums text-basalt-foreground">
			{formatDurationClock(liveSec)}
		</span>
	)
})

const AgentStatusCapsule = memo(function AgentStatusCapsule({
	store,
	capsuleKey,
}: {
	store: LiveStageStore
	capsuleKey: LiveAgentCapsuleKey
}) {
	const { locale, t } = useI18n()
	const chip = useSyncExternalStore(
		store.subscribe,
		() => store.getSnapshot().capsulesByKey[capsuleKey],
	)
	const open = useSyncExternalStore(
		store.subscribe,
		() => store.getSnapshot().openCapsuleKey === capsuleKey,
	)

	const handleOpenChange = useCallback(
		(nextOpen: boolean) => {
			store.setOpenCapsuleKey(nextOpen ? capsuleKey : null)
		},
		[store, capsuleKey],
	)

	if (!chip) return null
	const Icon = agentCapsuleIcon(chip.key)
	const recentEntries = open
		? store.getRecentTelemetry(chip.telemetryKind as AiTelemetryKind, 6)
		: []

	return (
		<Popover open={open} onOpenChange={handleOpenChange}>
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
			{open ? (
				<PopoverContent side="bottom" align="center" sideOffset={8} className="w-80 p-0">
					<div className="space-y-basalt-space-lg p-basalt-space-lg">
						<div className="flex items-start justify-between gap-basalt-space-sm">
							<div className="min-w-0">
								<div className="flex items-center gap-basalt-space-lg">
									<Icon className="size-basalt-icon shrink-0 text-basalt-link" />
									<Text size="sm" className="truncate font-semibold">
										{chip.title}
									</Text>
								</div>
								{chip.detail ? (
									<Text size="xs" tone="muted" className="mt-1 truncate">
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
									className="mt-1 truncate font-basalt-mono text-basalt-xs font-medium text-basalt-foreground"
									title={chip.model}
								>
									{chip.model}
								</div>
							</div>
							<div className="roso-monitor-subcard">
								<div className="text-basalt-xs text-basalt-muted-foreground">
									{t('运行参数', 'Parameters')}
								</div>
								<div className="mt-1 truncate font-basalt-mono text-basalt-xs font-medium text-basalt-foreground">
									{chip.meta || chip.statusText}
								</div>
							</div>
						</div>

						<Separator />

						<div className="space-y-2">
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
								<div className="-mx-1 max-h-48 space-y-2 overflow-y-auto px-1 py-1">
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
												<div className="mt-1 flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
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
			) : null}
		</Popover>
	)
})

const StageSpeakerPill = memo(function StageSpeakerPill({
	row,
	attendees,
	people,
	entities,
	speakerOrderMap,
	getCandidates,
	onOverrideSpeaker,
	onOpenPerson,
	onAssignOpenChange,
}: {
	row: LiveStageRow
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	entities: readonly WorkspaceEntity[]
	speakerOrderMap: ReadonlyMap<string, number>
	getCandidates: (track: AudioTrack) => readonly SpeakerCandidate[]
	onOverrideSpeaker?: (input: SpeakerAssignSubmitInput) => Promise<void>
	onOpenPerson?: (personId: string) => void
	onAssignOpenChange?: (open: boolean) => void
}) {
	const { t } = useI18n()
	const { speakerDisplay, tone, turn, isLingering } = row
	const resolvedSpeaker = speakerDisplay.person

	if (!onOverrideSpeaker) {
		const pill = (
			<span
				title={speakerDisplay.displayName}
				className={`roso-speaker roso-stage-speaker-pill ${tone} ${resolvedSpeaker ? 'roso-speaker-with-avatar' : ''} ${
					isLingering ? 'is-lingering' : ''
				}`}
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
				<span className="truncate">{speakerDisplay.displayName}</span>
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
			aria-label={t(
				`纠正说话人 · 当前 ${speakerDisplay.displayName}`,
				`Correct speaker · ${speakerDisplay.displayName}`,
			)}
			title={t(
				`${speakerDisplay.displayName} · 点击切换或关联参会人`,
				`${speakerDisplay.displayName} · Click to switch or link attendee`,
			)}
			className={`roso-speaker roso-stage-speaker-pill roso-stage-speaker-btn ${tone} ${
				resolvedSpeaker ? 'roso-speaker-with-avatar' : ''
			} ${isLingering ? 'is-lingering' : ''}`}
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
			<span className="truncate">{speakerDisplay.displayName}</span>
			<ChevronDown className="size-basalt-icon-sm shrink-0 opacity-70" />
		</button>
	)

	return (
		<SpeakerAssignPopover
			mode="live-banner"
			track={turn.track}
			currentSpeaker={turn.speaker}
			candidates={getCandidates(turn.track)}
			attendees={attendees}
			people={people}
			entities={entities}
			speakerOrderMap={speakerOrderMap}
			resolvedPerson={resolvedSpeaker}
			side="bottom"
			hoverSide="bottom"
			onSubmit={onOverrideSpeaker}
			onOpenPerson={onOpenPerson}
			onOpenChange={onAssignOpenChange}
			trigger={triggerButton}
		/>
	)
})

function renderUtterance(row: LiveStageRow) {
	if (!row.freshTail && !row.hypothesisTail) {
		return <span className="roso-stream-stable">{row.stablePrefix || row.turn.text}</span>
	}
	return (
		<>
			{row.stablePrefix ? <span className="roso-stream-stable">{row.stablePrefix}</span> : null}
			{row.freshTail ? (
				<span key={row.refineSeq} className="roso-stream-refined">
					{row.freshTail}
				</span>
			) : null}
			{row.hypothesisTail ? (
				<span className="roso-stream-hypothesis">{row.hypothesisTail}</span>
			) : null}
		</>
	)
}

const StageViewport = memo(function StageViewport({
	store,
	mode,
	attendees,
	people,
	entities,
	speakerOrderMap,
	onOverrideSpeaker,
	onOpenPerson,
}: {
	store: LiveStageStore
	mode: RecordingMode
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	entities: readonly WorkspaceEntity[]
	speakerOrderMap: ReadonlyMap<string, number>
	onOverrideSpeaker?: (input: SpeakerAssignSubmitInput) => Promise<void>
	onOpenPerson?: (personId: string) => void
}) {
	const { t } = useI18n()
	const rowsRef = useRef<HTMLDivElement>(null)
	const rows = useSyncExternalStore(store.subscribe, () => store.getSnapshot().rows)
	const density = useSyncExternalStore(store.subscribe, () => store.getSnapshot().density)
	const paused = useSyncExternalStore(store.subscribe, () => store.getSnapshot().paused)

	// Coalesce tail auto-scroll to animation frame so rapid interim chunks don't force sync reflows
	useEffect(() => {
		const el = rowsRef.current
		if (!el) return
		const raf = window.requestAnimationFrame(() => {
			el.scrollTop = el.scrollHeight
		})
		return () => window.cancelAnimationFrame(raf)
	}, [rows])

	const idlePrompt = paused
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
					)

	return (
		<div className="roso-stage-viewport" data-testid="stage-speaker-rail">
			<div ref={rowsRef} className={`roso-stage-rows is-${density}`}>
				{rows.length === 0 ? (
					<div className="roso-stage-row">
						<span className="roso-stage-speaker-idle">
							<span className={`roso-monitor-dot ${paused ? 'idle' : 'ok'}`} aria-hidden="true" />
							{paused ? t('挂起', 'Hold') : t('待命', 'Ready')}
						</span>
						<p className="roso-stage-line truncate text-basalt-xs text-basalt-muted-foreground">
							{idlePrompt}
						</p>
					</div>
				) : (
					rows.map((row) => (
						<div
							key={row.key}
							className={`roso-stage-row ${density === 'single' || density === 'dual' ? 'is-multiline' : ''}`}
						>
							<StageSpeakerPill
								row={row}
								attendees={attendees}
								people={people}
								entities={entities}
								speakerOrderMap={speakerOrderMap}
								getCandidates={store.getSpeakerCandidates}
								onOverrideSpeaker={onOverrideSpeaker}
								onOpenPerson={onOpenPerson}
								onAssignOpenChange={store.setAssignPopoverOpen}
							/>
							<p
								className={`roso-stage-line ${row.isLingering ? 'is-lingering' : ''}`}
								title={density === 'dense' ? row.turn.text : undefined}
							>
								{renderUtterance(row)}
								{row.showCaret ? <span className="roso-caret" aria-hidden="true" /> : null}
							</p>
						</div>
					))
				)}
			</div>
		</div>
	)
})

export const LiveCaptionStage = memo(function LiveCaptionStage({
	meetingId,
	meetingStatus,
	durationSec,
	updatedAt,
	interimTurns,
	latestCommittedTurn,
	turns,
	entities,
	attendees,
	people,
	speakerOrderMap,
	mode,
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
	meetingStatus: MeetingDetail['status']
	durationSec: number
	updatedAt: string
	interimTurns: TranscriptTurn[]
	latestCommittedTurn: TranscriptTurn | null
	turns: readonly TranscriptTurn[]
	entities: readonly WorkspaceEntity[]
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	speakerOrderMap: ReadonlyMap<string, number>
	mode: RecordingMode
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
	onOverrideSpeaker?: (input: SpeakerAssignSubmitInput) => Promise<void>
	onOpenPerson?: (personId: string) => void
}) {
	const { isEn, t } = useI18n()
	const input: LiveStageInput = {
		meetingId,
		meetingStatus,
		paused,
		interimTurns,
		latestCommittedTurn,
		turns,
		entities,
		attendees,
		people,
		speakerOrderMap,
		stageModels,
		telemetry,
	}

	const storeRef = useRef<LiveStageStore | null>(null)
	if (storeRef.current === null) {
		storeRef.current = new LiveStageStore(input)
	}
	const store = storeRef.current

	// Push external props into the pure MVVM store synchronously so hold/chip equality runs without double-renders
	useEffect(() => {
		store.update(input)
	})
	useEffect(() => {
		return () => store.dispose()
	}, [store])

	const streaming = useSyncExternalStore(store.subscribe, () => store.getSnapshot().streaming)
	const capsuleKeys = useSyncExternalStore(store.subscribe, () => store.getSnapshot().capsuleKeys)
	const overflowCount = useSyncExternalStore(
		store.subscribe,
		() => store.getSnapshot().overflowSpeakerCount,
	)
	const translationDialogOpen = useSyncExternalStore(
		store.subscribe,
		() => store.getSnapshot().translationDialogOpen,
	)

	const activeLang = LANGUAGES.find((l) => l.value === translation.targetLang) ?? LANGUAGES[0]
	const isInterpreting = Boolean(
		liveTranslateAudio && onUpdateLiveTranslate && liveTranslateState.enabled,
	)

	return (
		<>
			<section
				aria-label={t('实时识别广播台', 'Live caption stage')}
				className={`roso-live-stage ${streaming ? 'is-streaming' : ''} ${paused ? 'is-paused' : ''} ${
					isInterpreting ? 'is-interpreting' : ''
				}`}
			>
				<span className="roso-stage-glow" aria-hidden="true">
					<span className="roso-stage-glow-q" />
				</span>
				<span className="roso-stage-ring" aria-hidden="true" />
				<div className="roso-stage-inner">
					<div className="roso-stage-bar">
						<span className={`roso-stage-rec shrink-0 ${paused ? 'paused' : ''}`}>
							<span className="roso-rec-dot" aria-hidden="true" />
							<span>{paused ? t('已暂停', 'Paused') : t('录制中', 'Recording')}</span>
							<span className="roso-stage-rec-sep" aria-hidden="true" />
							<LiveElapsedClock
								status={meetingStatus}
								durationSec={durationSec}
								updatedAt={updatedAt}
							/>
						</span>

						<div className="roso-agent-strip">
							{capsuleKeys.map((capsuleKey) => (
								<AgentStatusCapsule key={capsuleKey} store={store} capsuleKey={capsuleKey} />
							))}
						</div>

						<div className="ml-auto flex shrink-0 items-center gap-2">
							{overflowCount > 0 ? (
								<span
									data-testid="stage-overflow-count"
									className="roso-stage-overflow-chip"
									title={t(
										`当前共有 ${overflowCount + 3} 位说话人同时显示，滚动字幕区可查看全部`,
										`${overflowCount + 3} simultaneous speakers visible — scroll captions to inspect all`,
									)}
								>
									+{overflowCount}
								</span>
							) : null}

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

							<Button
								size="sm"
								variant={translation.enabled ? 'secondary' : 'ghost'}
								icon={<Languages />}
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
								onClick={() => store.setTranslationDialogOpen(true)}
							>
								{translation.enabled ? (
									<span className="font-basalt-mono text-basalt-xs font-semibold">
										{activeLang?.short ?? t('译', 'TR')}
									</span>
								) : null}
							</Button>
						</div>
					</div>

					<StageViewport
						store={store}
						mode={mode}
						attendees={attendees}
						people={people}
						entities={entities}
						speakerOrderMap={speakerOrderMap}
						onOverrideSpeaker={onOverrideSpeaker}
						onOpenPerson={onOpenPerson}
					/>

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

			<Dialog open={translationDialogOpen} onOpenChange={store.setTranslationDialogOpen}>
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
					<div className="space-y-basalt-layout">
						<Field label={t('开启实时翻译', 'Enable Translation')}>
							<div className="flex items-center justify-between gap-basalt-space-lg rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/30 px-3 py-2">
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
								appearance="surface"
								fullWidth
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
						<Button onClick={() => store.setTranslationDialogOpen(false)}>
							{t('完成', 'Done')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	)
})
