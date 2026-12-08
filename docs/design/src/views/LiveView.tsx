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
import { useEffect, useRef, useState } from 'react'
import type { View } from '../App.tsx'
import { glossary, liveMeeting, type Turn } from '../data.ts'
import { Chip, Meter, NoteComposer, Panel, speakerTone, useSelectionComposer } from '../ui.tsx'
import type { Annotation, LiveSession } from './useLive.ts'
import { WorkspaceDoc } from './WorkspaceDoc.tsx'

interface CopilotMessage {
	id: string
	role: 'user' | 'ai'
	text: string
	shown: number
}

const languages = [
	{ value: 'zh', label: '中文' },
	{ value: 'en', label: 'English' },
	{ value: 'ja', label: '日本語' },
]

const prompts = ['刚才两种配置方案怎么对比？', 'Lena 主要关心什么？', '还有哪些没定的问题？']

function answerFor(question: string) {
	if (question.includes('对比') || question.includes('配置'))
		return '两种方案：一是全部放 env，部署简单但用户改配置要重启且密钥易随目录同步泄露；二是页面配置写入 app.sqlite（0600），env 只作默认值。会上已选方案二。'
	if (question.includes('Lena'))
		return 'Lena 关注两点：会议目录是否可移植（结论：Markdown 是契约，SQLite 只是索引），以及关闭浏览器是否会中断录制（结论：Daemon 托管，不中断）。'
	return '目前未决：STT 网络抖动时的补发窗口大小、插件 network:external 权限的默认确认方式。建议会后由张三补充方案。'
}

export function LiveView({
	session,
	live,
	onEnd,
	notify,
	onOpen,
}: {
	session: LiveSession
	live: boolean
	onEnd: () => void
	notify: (text: string) => void
	onOpen: (view: View) => void
}) {
	const [translate, setTranslate] = useState(false)
	const [target, setTarget] = useState('zh')
	const [rail, setRail] = useState<'notes' | 'copilot'>('notes')
	const [confirmEnd, setConfirmEnd] = useState(false)
	const composer = useSelectionComposer('transcript')

	if (!live) {
		return (
			<div className="stage-empty">
				<Glass variant="regular" className="empty-card">
					<h2>当前没有进行中的会议</h2>
					<p>开始一场会议后，Daemon 会在后台托管录制与转录，关掉网页也不会中断。</p>
					<Button variant="filled" icon={<Plus />} onClick={() => onOpen('meetings')}>
						去会议库新建
					</Button>
				</Glass>
			</div>
		)
	}

	const paused = session.record === 'paused'
	const pendingCount = session.annotations.filter((item) => item.status !== 'applied').length

	const submitNote = (note: string) => {
		if (!composer.target) return
		const { scope, targetId, quote } = composer.target
		session.addAnnotation({
			scope: scope === 'transcript' ? 'transcript' : 'workspace',
			targetId,
			quote,
			note,
		})
		composer.close()
		setRail('notes')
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
						<span className="rec-time">{session.elapsed}</span>
					</Glass>,
					<ToolbarTitle
						key="title"
						title={liveMeeting.title}
						subtitle={`${liveMeeting.scene} · 关联 ${liveMeeting.parent}`}
					/>,
					'spacer',
					<Glass key="audio" className="bar-capsule audio">
						<span className="track" title="我 · MacBook Pro 麦克风">
							<Mic strokeWidth={1.75} />
							<Meter active={!paused} bars={6} label="麦克风电平" />
						</span>
						<i className="bar-sep" />
						<span className="track" title="远端 · 系统音频">
							<Volume2 strokeWidth={1.75} />
							<Meter active={!paused} bars={6} label="系统音频电平" />
						</span>
					</Glass>,
					<Glass key="tr" className={`bar-capsule translate ${translate ? 'on' : ''}`}>
						<button
							type="button"
							role="switch"
							aria-checked={translate}
							className="tr-toggle"
							title={translate ? '关闭实时翻译' : '开启实时翻译'}
							onClick={() => setTranslate(!translate)}
						>
							<Languages strokeWidth={1.75} />
							<span>{translate ? '翻译中' : '翻译'}</span>
						</button>
						{translate ? (
							<>
								<i className="bar-sep" />
								<label className="tr-lang">
									<span>{languages.find((item) => item.value === target)?.label}</span>
									<ChevronDown strokeWidth={2} />
									<select
										aria-label="目标语言"
										value={target}
										onChange={(event) => setTarget(event.target.value)}
									>
										{languages.map((item) => (
											<option key={item.value} value={item.value}>
												{item.label}
											</option>
										))}
									</select>
								</label>
							</>
						) : null}
					</Glass>,
					[
						{
							label: paused ? '继续录制' : '暂停录制',
							icon: paused ? <Play /> : <Pause />,
							onSelect: () => session.setRecord(paused ? 'live' : 'paused'),
						},
					],
					<Button
						key="end"
						tint="oklch(0.6 0.21 22)"
						icon={<Square />}
						onClick={() => setConfirmEnd(true)}
					>
						结束
					</Button>,
				]}
			/>

			<div className="live-grid">
				<Panel className="transcript-panel" title="实时转录" meta="MAI-Transcribe-2.5 · 双轨">
					<TranscriptList
						turns={session.turns}
						interim={session.interim}
						translate={translate}
						focus={session.focus}
						paused={paused}
						onMouseUp={composer.onMouseUp}
					/>
				</Panel>

				<Panel
					className="workspace-panel"
					title="Live Workspace"
					meta="workspace.md · AI 单写者"
					actions={
						<span className={`ai-status ${session.ai.busy ? 'busy' : ''}`}>
							{session.ai.busy ? <Spinner size="sm" /> : <Sparkles strokeWidth={1.75} />}
							<span>
								{session.ai.busy
									? session.ai.label
									: paused
										? '已暂停整理'
										: `下一轮整理 ${session.ai.countdown}s`}
							</span>
						</span>
					}
				>
					<div className="scroll workspace-scroll" role="document" onMouseUp={composer.onMouseUp}>
						<WorkspaceDoc
							nodes={session.nodes}
							summary={session.summary}
							focus={session.focus}
							onToggle={session.toggleAction}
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
							annotations={session.annotations}
							glossaryAdds={session.glossaryAdds}
							onTry={() =>
								composer.openFor(
									{ scope: 'transcript', targetId: 'turn-005', quote: 'Magpy' },
									document.querySelector<HTMLElement>('[data-target="transcript:turn-005"]') ??
										document.body,
								)
							}
						/>
					) : (
						<CopilotRail
							onAdd={(text) => {
								const last = session.nodes[session.nodes.length - 1]
								session.addAnnotation({
									scope: 'workspace',
									targetId: last.id,
									quote: 'Copilot 回答',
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
				<NoteComposer target={composer.target} onSubmit={submitNote} onCancel={composer.close} />
			) : null}

			<Dialog
				open={confirmEnd}
				onOpenChange={setConfirmEnd}
				title="结束这场会议？"
				description="将封口音频、收尾未决批注并生成终版 notes.md。结束后不能续录，继续讨论请新建关联会议。"
				actions={
					<>
						<Button onClick={() => setConfirmEnd(false)}>继续开会</Button>
						<Button
							destructive
							variant="filled"
							onClick={() => {
								setConfirmEnd(false)
								onEnd()
							}}
						>
							结束并成稿
						</Button>
					</>
				}
			/>
		</div>
	)
}

function TranscriptList({
	turns,
	interim,
	translate,
	focus,
	paused,
	onMouseUp,
}: {
	turns: Turn[]
	interim: { turn: Turn; shown: number } | null
	translate: boolean
	focus: string | null
	paused: boolean
	onMouseUp: () => void
}) {
	const ref = useRef<HTMLDivElement>(null)
	const pinned = useRef(true)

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
			{turns.map((turn) => (
				<TurnRow key={turn.id} turn={turn} translate={translate} focus={focus === turn.id} />
			))}
			{interim ? (
				<article
					className={`turn interim ${speakerTone(interim.turn.track, interim.turn.speaker)}`}
				>
					<header>
						<span className="speaker">{interim.turn.speaker}</span>
						<span className="mono">草稿</span>
					</header>
					<p>
						{interim.turn.text.slice(0, interim.shown)}
						<span className="caret" />
					</p>
				</article>
			) : null}
			{paused ? (
				<div className="paused-note">已暂停 · 音频推流已挂起，继续后追加到同一 WAV</div>
			) : null}
		</div>
	)
}

function highlightGlossary(text: string) {
	const pattern = new RegExp(
		`(${glossary.map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})`,
		'g',
	)
	return text.split(pattern).map((part, index) =>
		glossary.includes(part) ? (
			<mark key={`${part}-${String(index)}`} className="term">
				{part}
			</mark>
		) : (
			part
		),
	)
}

function TurnRow({ turn, translate, focus }: { turn: Turn; translate: boolean; focus: boolean }) {
	return (
		<article
			className={`turn ${speakerTone(turn.track, turn.speaker)} ${focus ? 'flash' : ''}`}
			data-target={`transcript:${turn.id}`}
		>
			<header>
				<span className="speaker">{turn.speaker}</span>
				<span className="mono">{turn.at}</span>
			</header>
			<p>{highlightGlossary(turn.text)}</p>
			{translate && turn.translation ? <p className="translation">{turn.translation}</p> : null}
		</article>
	)
}

const statusText: Record<Annotation['status'], string> = {
	pending: '排队中',
	revising: 'AI 修订中',
	applied: '已应用',
}

function NotesRail({
	annotations,
	glossaryAdds,
	onTry,
}: {
	annotations: Annotation[]
	glossaryAdds: string[]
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
						试一试：纠正「Magpy」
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
								{statusText[item.status]}
							</Chip>
							<span className="mono">{item.createdAt}</span>
						</header>
						<blockquote>{item.quote}</blockquote>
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
			{glossaryAdds.length ? (
				<div className="glossary-adds">
					<span>已沉淀到 glossary.md</span>
					{glossaryAdds.map((word) => (
						<Chip key={word} tone="accent">
							{word}
						</Chip>
					))}
				</div>
			) : null}
		</div>
	)
}

function CopilotRail({ onAdd }: { onAdd: (text: string) => void }) {
	const [messages, setMessages] = useState<CopilotMessage[]>([])
	const [draft, setDraft] = useState('')
	const ref = useRef<HTMLDivElement>(null)
	const streaming = messages.find(
		(message) => message.role === 'ai' && message.shown < message.text.length,
	)

	useEffect(() => {
		if (!streaming) return
		const timer = window.setTimeout(() => {
			setMessages((list) =>
				list.map((message) =>
					message.id === streaming.id ? { ...message, shown: message.shown + 3 } : message,
				),
			)
		}, 30)
		return () => window.clearTimeout(timer)
	}, [streaming])

	useEffect(() => {
		ref.current?.scrollTo({ top: ref.current.scrollHeight })
	})

	const ask = (question: string) => {
		if (!question.trim() || streaming) return
		const id = String(Date.now())
		setMessages((list) => [
			...list,
			{ id: `${id}-q`, role: 'user', text: question, shown: question.length },
			{ id: `${id}-a`, role: 'ai', text: answerFor(question), shown: 0 },
		])
		setDraft('')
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
							<p>{message.text.slice(0, message.shown)}</p>
							{message.role === 'ai' && message.shown >= message.text.length ? (
								<Button size="sm" icon={<Plus />} onClick={() => onAdd(message.text)}>
									加入时间线
								</Button>
							) : null}
						</div>
					))
				)}
			</div>
			<div className="prompt-chips">
				{prompts.map((prompt) => (
					<button key={prompt} type="button" className="prompt-chip" onClick={() => ask(prompt)}>
						{prompt}
					</button>
				))}
			</div>
			<form
				className="copilot-input"
				onSubmit={(event) => {
					event.preventDefault()
					ask(draft)
				}}
			>
				<Input aria-label="提问" placeholder="问问这场会…" value={draft} onValueChange={setDraft} />
				<Button
					variant="filled"
					type="submit"
					icon={<ArrowUp />}
					aria-label="发送"
					disabled={!draft.trim()}
				/>
			</form>
		</div>
	)
}
