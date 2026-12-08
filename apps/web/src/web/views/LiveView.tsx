import {
	Button,
	Dialog,
	Glass,
	Input,
	SegmentedControl,
	Spinner,
	Toolbar,
	ToolbarTitle,
} from 'glisse'
import {
	ArrowUp,
	ChevronDown,
	CornerDownRight,
	Languages,
	MessageSquarePlus,
	Mic,
	Pause,
	Play,
	Plus,
	Sparkles,
	Square,
	Volume2,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
	MeetingDetail,
	TranscriptTurn,
	TranslationSettings,
	UserAnnotation,
} from '../../shared/types.ts'
import {
	Chip,
	Meter,
	NoteComposer,
	Panel,
	speakerTone,
	useSelectionComposer,
} from '../components/ui.tsx'
import { WorkspaceDoc } from '../components/WorkspaceDoc.tsx'
import {
	type AppViewTab,
	formatDurationClock,
	type StreamChunk,
} from '../viewmodels/sessionState.ts'

interface CopilotMessage {
	id: string
	role: 'user' | 'ai'
	text: string
}

const LANGUAGES: Array<{ value: TranslationSettings['targetLang']; label: string }> = [
	{ value: 'zh', label: '中文' },
	{ value: 'en', label: 'English' },
	{ value: 'ja', label: '日本語' },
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
	recentCommittedTurnIds,
	audioLevels,
	aiStatus,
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
	recentCommittedTurnIds: string[]
	audioLevels: { mic: number; remote: number }
	aiStatus: {
		busy: boolean
		label: string
		countdown: number
		focusId?: string
		toolLabel?: string
	}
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

	if (!meeting || !isLiveOrPaused) {
		return (
			<div className="stage-empty">
				<Glass variant="regular" className="empty-card">
					<h2>当前没有进行中的会议</h2>
					<p>开始一场会议后，Daemon 会在后台托管录制与转录，关掉网页也不会中断。</p>
					<Button variant="filled" icon={<Plus />} onClick={() => onOpenView('meetings')}>
						去会议库新建
					</Button>
				</Glass>
			</div>
		)
	}

	const paused = meeting.status === 'paused'
	const translate = meeting.translation.enabled
	const targetLang = meeting.translation.targetLang
	const pendingCount = meeting.annotations.filter((item) => item.status !== 'applied').length
	const interimTurns = [interimByTrack.mic, interimByTrack.remote].filter(
		(t): t is TranscriptTurn => Boolean(t),
	)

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
		<div className="live">
			<Toolbar
				aria-label="会议控制"
				className="live-bar"
				items={[
					<Glass key="rec" className={`bar-capsule rec ${paused ? 'paused' : ''}`}>
						<span className="rec-dot" />
						<span className="rec-label">{paused ? '已暂停' : '录制中'}</span>
						<span className="rec-time">{formatDurationClock(liveSec)}</span>
					</Glass>,
					<ToolbarTitle
						key="title"
						title={meeting.title}
						subtitle={
							meeting.parentTitle
								? `${meeting.scene} · 关联 ${meeting.parentTitle}`
								: `${meeting.scene} · ${meeting.mode === 'dual' ? '双轨录制' : '纯麦录制'}`
						}
					/>,
					'spacer',
					<Glass key="audio" className="bar-capsule audio">
						<span className="track" title="我 · 麦克风">
							<Mic strokeWidth={1.75} />
							<Meter active={!paused && audioLevels.mic >= 0} bars={6} label="麦克风电平" />
						</span>
						{meeting.mode === 'dual' ? (
							<>
								<i className="bar-sep" />
								<span className="track" title="远端 · 系统音频">
									<Volume2 strokeWidth={1.75} />
									<Meter
										active={!paused && audioLevels.remote >= 0}
										bars={6}
										label="系统音频电平"
									/>
								</span>
							</>
						) : null}
					</Glass>,
					<Glass key="tr" className={`bar-capsule translate ${translate ? 'on' : ''}`}>
						<button
							type="button"
							role="switch"
							aria-checked={translate}
							className="tr-toggle"
							title={translate ? '关闭实时翻译' : '开启实时翻译'}
							onClick={() => void onUpdateTranslation(meeting.id, { enabled: !translate })}
						>
							<Languages strokeWidth={1.75} />
							<span>{translate ? '翻译中' : '翻译'}</span>
						</button>
						{translate ? (
							<>
								<i className="bar-sep" />
								<label className="tr-lang">
									<span>{LANGUAGES.find((item) => item.value === targetLang)?.label}</span>
									<ChevronDown strokeWidth={2} />
									<select
										aria-label="目标语言"
										value={targetLang}
										onChange={(event) =>
											void onUpdateTranslation(meeting.id, {
												targetLang: event.target.value as TranslationSettings['targetLang'],
											})
										}
									>
										{LANGUAGES.map((item) => (
											<option key={item.value} value={item.value}>
												{item.label}
											</option>
										))}
									</select>
								</label>
							</>
						) : null}
					</Glass>,
					<Button
						key="pause"
						icon={paused ? <Play /> : <Pause />}
						onClick={() => void onPauseOrResume(meeting.id, meeting.status)}
					>
						{paused ? '继续' : '暂停'}
					</Button>,
					<Button
						key="end"
						tint="oklch(0.6 0.21 22)"
						icon={<Square />}
						loading={busyAction}
						onClick={() => setConfirmEnd(true)}
					>
						结束
					</Button>,
				]}
			/>

			<div className="live-grid">
				<Panel
					className="transcript-panel"
					title="实时转录"
					meta={`Roso · ${meeting.mode === 'dual' ? '双轨' : '纯麦'}`}
				>
					<TranscriptList
						turns={meeting.turns}
						interimTurns={interimTurns}
						interimChunksByTrack={interimChunksByTrack}
						recentCommittedTurnIds={recentCommittedTurnIds}
						translate={translate}
						focus={aiStatus.focusId ?? null}
						paused={paused}
						glossary={glossary}
						onMouseUp={composer.onMouseUp}
						onQuickNote={(turnId, quote, el) =>
							composer.openFor({ scope: 'transcript', targetId: turnId, quote }, el)
						}
					/>
				</Panel>

				<Panel
					className="workspace-panel"
					title="Live Workspace"
					meta="workspace.md · AI 单写者"
					actions={
						<span className={`ai-status ${aiStatus.busy ? 'busy' : ''}`}>
							{aiStatus.busy ? <Spinner size="sm" /> : <Sparkles strokeWidth={1.75} />}
							<span>
								{aiStatus.busy
									? aiStatus.label
									: paused
										? '已暂停整理'
										: aiStatus.label || '监听中'}
							</span>
						</span>
					}
				>
					<div className="scroll workspace-scroll" role="document" onMouseUp={composer.onMouseUp}>
						<WorkspaceDoc
							nodes={meeting.workspace.timelineNodes}
							summary={meeting.workspace.executiveSummary}
							entities={meeting.workspace.entities ?? []}
							focus={aiStatus.focusId ?? null}
							onToggle={(actionId) => void onToggleAction(meeting.id, actionId)}
							onNote={(targetId, quote, element) =>
								composer.openFor({ scope: 'workspace', targetId, quote }, element)
							}
						/>
					</div>
				</Panel>

				<Panel
					className="rail-panel"
					title={
						<SegmentedControl
							aria-label="辅助面板"
							size="sm"
							value={rail}
							onValueChange={(value) => setRail(value as 'notes' | 'copilot')}
							items={[
								{ value: 'notes', label: pendingCount ? `批注 · ${pendingCount}` : '批注' },
								{ value: 'copilot', label: 'Copilot' },
							]}
						/>
					}
				>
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
				</Panel>
			</div>

			{composer.target ? (
				<NoteComposer
					target={composer.target}
					onSubmit={(note) => void submitNote(note)}
					onCancel={composer.close}
				/>
			) : null}

			<Dialog
				open={confirmEnd}
				onOpenChange={setConfirmEnd}
				title="结束这场会议？"
				description="选择「结束并成稿」将封口双轨音频、生成终版 notes.md 并自动定稿会议标题；也可以选择「放弃录制」，直接丢弃本次录音与记录。"
				actions={
					<>
						<Button
							variant="filled"
							loading={busyAction}
							onClick={() => {
								setConfirmEnd(false)
								void onEnd(meeting.id).then(() => {
									notify('会议已结束 · 音频已封存，notes.md 与终版标题已生成')
								})
							}}
						>
							结束并成稿
						</Button>
						<Button
							destructive
							loading={busyAction}
							onClick={() => {
								setConfirmEnd(false)
								void onDiscard(meeting.id).then(() => {
									notify('已放弃本次录制，未保存音频与纪要')
								})
							}}
						>
							放弃录制
						</Button>
						<Button onClick={() => setConfirmEnd(false)}>继续开会</Button>
					</>
				}
			/>
		</div>
	)
}

function TranscriptList({
	turns,
	interimTurns,
	interimChunksByTrack,
	recentCommittedTurnIds,
	translate,
	focus,
	paused,
	glossary,
	onMouseUp,
	onQuickNote,
}: {
	turns: TranscriptTurn[]
	interimTurns: TranscriptTurn[]
	interimChunksByTrack: Partial<Record<'mic' | 'remote', StreamChunk[]>>
	recentCommittedTurnIds: string[]
	translate: boolean
	focus: string | null
	paused: boolean
	glossary: string[]
	onMouseUp: () => void
	onQuickNote: (turnId: string, quote: string, el: HTMLElement) => void
}) {
	const ref = useRef<HTMLDivElement>(null)
	const pinned = useRef(true)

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

	useEffect(() => {
		const element = ref.current
		if (element && pinned.current) element.scrollTop = element.scrollHeight
	})

	return (
		<div
			ref={ref}
			className="scroll transcript"
			role="document"
			onMouseUp={onMouseUp}
			onScroll={(event) => {
				const element = event.currentTarget
				pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40
			}}
		>
			{turns.length === 0 && interimTurns.length === 0 ? (
				<p className="list-empty">正在监听音频输入，说话后将实时呈现双轨逐字稿…</p>
			) : null}
			{turns.map((turn) => (
				<article
					key={turn.id}
					className={`turn ${speakerTone(turn.track, turn.speaker)} ${focus === turn.id ? 'flash' : ''} ${recentCommittedSet.has(turn.id) ? 'just-committed' : ''}`}
					data-target={`transcript:${turn.id}`}
				>
					<header>
						<span className="speaker">{turn.speaker}</span>
						<span className="mono">{turn.at}</span>
					</header>
					<p>
						{glossaryRegex
							? turn.text.split(glossaryRegex).map((part, idx) =>
									glossarySet.has(part) ? (
										<mark key={`${part}-${String(idx)}`} className="term">
											{part}
										</mark>
									) : (
										part
									),
								)
							: turn.text}
					</p>
					{translate && turn.translation ? <p className="translation">{turn.translation}</p> : null}
					<button
						type="button"
						className="block-note"
						aria-label={`批注 ${turn.id}`}
						title="写 Note"
						onClick={(e) => onQuickNote(turn.id, turn.text.slice(0, 60), e.currentTarget)}
					>
						<MessageSquarePlus strokeWidth={1.75} />
					</button>
				</article>
			))}
			{interimTurns.map((interim) => {
				const chunks = interimChunksByTrack[interim.track] ?? []
				const hypothesis = interim.hypothesisText ?? ''
				const hasSplit = chunks.length > 0 || hypothesis.length > 0
				return (
					<article
						key={interim.id}
						className={`turn interim ${speakerTone(interim.track, interim.speaker)}`}
					>
						<header>
							<span className="speaker">{interim.speaker}</span>
							<span className="live-badge mono">实时 · {interim.at}</span>
						</header>
						<p>
							{hasSplit ? (
								<>
									{chunks.map((chunk) => (
										<span key={chunk.id} className="stream-chunk">
											{chunk.text}
										</span>
									))}
									{hypothesis ? <span className="stream-hypothesis">{hypothesis}</span> : null}
								</>
							) : (
								interim.text
							)}
							<span className="caret" />
						</p>
					</article>
				)
			})}
			{paused ? (
				<div className="paused-note">已暂停 · 音频推流已挂起，继续后追加到同一 WAV</div>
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
		<div className="scroll rail">
			{annotations.length === 0 ? (
				<div className="rail-empty">
					<MessageSquarePlus strokeWidth={1.5} />
					<h3>划选文字，写一句 Note</h3>
					<p>
						在转录或 Workspace 中选中任意文字，或点块右上角的批注按钮。AI
						会插队执行修订，你只负责阅读。
					</p>
					<Button size="sm" onClick={onTry}>
						写第一条批注
					</Button>
				</div>
			) : (
				annotations.map((item) => (
					<article key={item.id} className={`note-card ${item.status}`}>
						<header>
							<Chip
								tone={
									item.status === 'applied' ? 'ok' : item.status === 'revising' ? 'accent' : 'mute'
								}
							>
								{item.status === 'revising' ? <Spinner size="sm" /> : null}
								{STATUS_TEXT[item.status]}
							</Chip>
							<span className="mono">{item.targetId}</span>
						</header>
						{item.quote ? <blockquote>{item.quote}</blockquote> : null}
						<p>{item.note}</p>
						{item.result ? (
							<code className="tool-line">
								<CornerDownRight strokeWidth={1.75} />
								{item.result}
							</code>
						) : null}
					</article>
				))
			)}
			{glossary.length > 0 ? (
				<div className="glossary-adds">
					<span>热词表 ({glossary.length})</span>
					{glossary.slice(-5).map((word) => (
						<Chip key={word} tone="accent">
							{word}
						</Chip>
					))}
				</div>
			) : null}
		</div>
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
		<div className="copilot">
			<div ref={ref} className="scroll rail">
				{messages.length === 0 ? (
					<div className="rail-empty">
						<Sparkles strokeWidth={1.5} />
						<h3>会中随问随答</h3>
						<p>
							只读当前 Workspace、转录与 context.md 作答，不会改动文档。需要时一键交给 AI
							写入时间线。
						</p>
					</div>
				) : (
					messages.map((message) => (
						<div key={message.id} className={`bubble ${message.role}`}>
							<p>{message.text}</p>
							{message.role === 'ai' ? (
								<Button size="sm" icon={<Plus />} onClick={() => void onAdd(message.text)}>
									加入时间线
								</Button>
							) : null}
						</div>
					))
				)}
			</div>
			<div className="prompt-chips">
				{QUICK_PROMPTS.map((prompt) => (
					<button
						key={prompt}
						type="button"
						className="prompt-chip"
						disabled={asking}
						onClick={() => void ask(prompt)}
					>
						{prompt}
					</button>
				))}
			</div>
			<form
				className="copilot-input"
				onSubmit={(event) => {
					event.preventDefault()
					void ask(draft)
				}}
			>
				<Input
					size="md"
					aria-label="提问"
					placeholder="问问这场会…"
					value={draft}
					onValueChange={setDraft}
				/>
				<Button
					size="md"
					variant="filled"
					type="submit"
					icon={<ArrowUp />}
					aria-label="发送"
					loading={asking}
					disabled={!draft.trim()}
				/>
			</form>
		</div>
	)
}
