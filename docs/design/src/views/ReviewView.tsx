import { Button, Checkbox, Menu, SegmentedControl, Slider, Toolbar, ToolbarTitle } from 'glisse'
import { BookPlus, Mail, MoreHorizontal, Pause, Play, Presentation, Share } from 'lucide-react'
import { useEffect, useState } from 'react'
import { deckSlides, reviewMeeting } from '../data.ts'
import { FileCard, PluginRunModal, SlidesPreview } from '../plugins.tsx'
import { Chip, NoteComposer, Panel, speakerTone, useSelectionComposer } from '../ui.tsx'

function clock(seconds: number) {
	const m = Math.floor(seconds / 60)
	const s = Math.floor(seconds % 60)
	return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function toSeconds(stamp: string) {
	const [h, m, s] = stamp.split(':').map(Number)
	return h * 3600 + m * 60 + s
}

export function ReviewView({ notify }: { notify: (text: string) => void }) {
	const meeting = reviewMeeting
	const [tab, setTab] = useState('notes')
	const [position, setPosition] = useState(9 * 60 + 12)
	const [playing, setPlaying] = useState(false)
	const [actions, setActions] = useState(meeting.notes.actions)
	const [extra, setExtra] = useState<string[]>([])
	const [revising, setRevising] = useState<string | null>(null)
	const [running, setRunning] = useState(false)
	const [suggestion, setSuggestion] = useState(true)
	const composer = useSelectionComposer('notes')

	useEffect(() => {
		if (!playing) return
		const timer = window.setInterval(
			() => setPosition((value) => Math.min(meeting.durationSec, value + 1)),
			1000,
		)
		return () => window.clearInterval(timer)
	}, [playing])

	const chapter = [...meeting.chapters].reverse().find((item) => item.at <= position)

	const submitNote = (note: string) => {
		composer.close()
		setRevising(note)
		window.setTimeout(() => {
			setExtra((list) => [...list, note])
			setRevising(null)
			notify('update_block · notes.md 已按批注修订')
		}, 2200)
	}

	return (
		<div className="review">
			<Toolbar
				aria-label="复盘"
				className="page-bar"
				items={[
					<ToolbarTitle
						key="t"
						title={meeting.title}
						subtitle={`${meeting.date} · ${meeting.scene} · 已完成`}
					/>,
					'spacer',
					<SegmentedControl
						key="tab"
						aria-label="视图"
						value={tab}
						onValueChange={setTab}
						items={[
							{ value: 'notes', label: '纪要' },
							{ value: 'transcript', label: '逐字稿' },
							{ value: 'artifacts', label: '产物' },
						]}
					/>,
					<Button
						key="ppt"
						variant="filled"
						icon={<Presentation />}
						onClick={() => setRunning(true)}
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
								label: '生成客户跟进邮件',
								icon: <Mail />,
								onSelect: () => notify('follow-up-email.md 已生成'),
							},
							{ label: '导出到飞书文档', icon: <Share />, disabled: true },
							'separator',
							{
								label: '新建关联会议',
								icon: <BookPlus />,
								onSelect: () => notify('已创建关联会议草稿'),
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
								<section data-target="notes:overview">
									<h3 className="eyebrow">总览</h3>
									<p className="detail-lede">{meeting.notes.overview}</p>
								</section>
								<section data-target="notes:decisions">
									<h3 className="eyebrow">关键决策</h3>
									<ol className="decisions">
										{meeting.notes.decisions.map((item) => (
											<li key={item}>{item}</li>
										))}
										{extra.map((item) => (
											<li key={item} className="flash">
												{item}
											</li>
										))}
									</ol>
								</section>
								{revising ? (
									<p className="revising-line">
										<Chip tone="accent">AI 修订中</Chip>
										{revising}
									</p>
								) : null}
								<section data-target="notes:actions">
									<h3 className="eyebrow">Action Items</h3>
									<ul className="actions">
										{actions.map((item) => (
											<li key={item.id} className={item.done ? 'done' : ''}>
												<div className="action-label">
													<Checkbox
														aria-label={item.text}
														checked={item.done}
														onCheckedChange={(done) =>
															setActions((list) =>
																list.map((entry) =>
																	entry.id === item.id ? { ...entry, done } : entry,
																),
															)
														}
													/>
													<span>{item.text}</span>
												</div>
												<span className="owner">@{item.owner}</span>
											</li>
										))}
									</ul>
								</section>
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
							</article>
						</div>
					) : null}
					{tab === 'transcript' ? (
						<div className="scroll reading transcript">
							{meeting.transcript.map((turn) => (
								<article key={turn.id} className={`turn ${speakerTone(turn.track, turn.speaker)}`}>
									<header>
										<span className="speaker">{turn.speaker}</span>
										<button
											type="button"
											className="seek mono"
											onClick={() => setPosition(toSeconds(turn.at))}
										>
											{turn.at}
										</button>
									</header>
									<p>{turn.text}</p>
									{turn.translation ? <p className="translation">{turn.translation}</p> : null}
								</article>
							))}
						</div>
					) : null}
					{tab === 'artifacts' ? (
						<div className="scroll reading">
							<div className="artifacts">
								<section>
									<h3 className="eyebrow">pptx-deck · slides</h3>
									<SlidesPreview slides={deckSlides} />
									<FileCard
										name="northwind-poc.pptx"
										size="2.4 MB"
										path="artifacts/pptx-deck/"
										kind="pptx"
										notify={notify}
									/>
								</section>
								<section>
									<h3 className="eyebrow">follow-up-email · file</h3>
									<FileCard
										name="follow-up-email.md"
										size="3 KB"
										path="artifacts/follow-up-email/"
										kind="md"
										notify={notify}
									/>
								</section>
							</div>
						</div>
					) : null}
				</Panel>

				<div className="review-side">
					<Panel className="audio-panel" title="回听" meta="mic.wav · remote.wav">
						<div className="player">
							<Button
								variant="filled"
								icon={playing ? <Pause /> : <Play />}
								aria-label={playing ? '暂停' : '播放'}
								onClick={() => setPlaying(!playing)}
							/>
							<div className="player-track">
								<div className="player-chapters" aria-hidden="true">
									{meeting.chapters.map((item) => (
										<i
											key={item.label}
											style={{ left: `${(item.at / meeting.durationSec) * 100}%` }}
										/>
									))}
								</div>
								<Slider
									aria-label="播放进度"
									min={0}
									max={meeting.durationSec}
									value={position}
									onValueChange={setPosition}
								/>
								<div className="player-time mono">
									<span>{clock(position)}</span>
									<span>{chapter?.label}</span>
									<span>{clock(meeting.durationSec)}</span>
								</div>
							</div>
						</div>
						<ol className="chapters">
							{meeting.chapters.map((item) => (
								<li key={item.label}>
									<button
										type="button"
										className={chapter?.label === item.label ? 'active' : ''}
										onClick={() => setPosition(item.at)}
									>
										<span className="mono">{clock(item.at)}</span>
										{item.label}
									</button>
								</li>
							))}
						</ol>
					</Panel>

					{suggestion ? (
						<Panel className="suggest-panel" title="修订建议" meta="term-cards · note-suggestion">
							<p className="suggest">
								「Northwind」在转录中出现 3 种写法，建议统一并加入 <code>glossary.md</code>。
							</p>
							<div className="suggest-actions">
								<Button size="sm" onClick={() => setSuggestion(false)}>
									忽略
								</Button>
								<Button
									size="sm"
									variant="filled"
									onClick={() => {
										setSuggestion(false)
										notify('已交由 AI 修改 · correct_transcript_term')
									}}
								>
									交由 AI 修改
								</Button>
							</div>
						</Panel>
					) : null}
				</div>
			</div>

			{composer.target ? (
				<NoteComposer target={composer.target} onSubmit={submitNote} onCancel={composer.close} />
			) : null}

			<PluginRunModal
				open={running}
				onOpenChange={setRunning}
				scope="meeting"
				meetingTitles={[meeting.title]}
				notify={notify}
				onDone={() => setTab('artifacts')}
			/>
		</div>
	)
}
