import {
	Button,
	Checkbox,
	Combobox,
	Glass,
	Input,
	Modal,
	SearchField,
	SegmentedControl,
	Select,
	Switch,
	Toolbar,
	ToolbarTitle,
} from 'glisse'
import { ArrowRight, AudioLines, Layers, Plus, Radio, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { View } from '../App.tsx'
import { type Meeting, scenes } from '../data.ts'
import { PluginRunModal } from '../plugins.tsx'
import { Chip, Meter, Panel } from '../ui.tsx'

const lifeScenes = new Set(['医疗问诊', '家庭讨论', '讲座'])

function highlight(text: string, query: string) {
	if (!query) return text
	const index = text.toLowerCase().indexOf(query.toLowerCase())
	if (index < 0) return text
	return (
		<>
			{text.slice(0, index)}
			<mark className="hit">{text.slice(index, index + query.length)}</mark>
			{text.slice(index + query.length)}
		</>
	)
}

export function MeetingsView({
	meetings,
	onOpen,
	onStart,
	notify,
}: {
	meetings: Meeting[]
	onOpen: (view: View) => void
	onStart: () => void
	notify: (text: string) => void
}) {
	const [query, setQuery] = useState('')
	const [filter, setFilter] = useState('all')
	const [selected, setSelected] = useState<string[]>([])
	const [activeId, setActiveId] = useState(meetings[0]?.id)
	const [creating, setCreating] = useState(false)
	const [running, setRunning] = useState(false)

	const visible = useMemo(
		() =>
			meetings.filter((meeting) => {
				if (filter === 'work' && lifeScenes.has(meeting.scene)) return false
				if (filter === 'life' && !lifeScenes.has(meeting.scene)) return false
				if (!query) return true
				const haystack = `${meeting.title}${meeting.snippet}${meeting.overview}`.toLowerCase()
				return haystack.includes(query.toLowerCase())
			}),
		[meetings, filter, query],
	)
	const days = [...new Set(visible.map((meeting) => meeting.day))]
	const active = meetings.find((meeting) => meeting.id === activeId) ?? meetings[0]
	const toggle = (id: string) =>
		setSelected((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]))

	return (
		<div className="meetings">
			<Toolbar
				aria-label="会议库"
				className="page-bar"
				items={[
					<ToolbarTitle
						key="t"
						title="会议库"
						subtitle={`${meetings.length} 场 · roso.sqlite FTS5`}
					/>,
					'spacer',
					<SearchField
						key="s"
						aria-label="跨会议检索"
						placeholder="搜索全部会议的转录与纪要"
						className="bar-search"
						value={query}
						onValueChange={setQuery}
						trailing={<kbd>/</kbd>}
					/>,
					<SegmentedControl
						key="f"
						aria-label="筛选"
						value={filter}
						onValueChange={setFilter}
						items={[
							{ value: 'all', label: '全部' },
							{ value: 'work', label: '工作' },
							{ value: 'life', label: '生活' },
						]}
					/>,
					<Button key="n" variant="filled" icon={<Plus />} onClick={() => setCreating(true)}>
						新建会议
					</Button>,
				]}
			/>

			<div className="meetings-grid">
				<Panel className="list-panel">
					<div className="scroll meeting-list">
						{days.length === 0 ? <p className="list-empty">没有匹配「{query}」的会议</p> : null}
						{days.map((day) => (
							<section key={day}>
								<h3 className="day">{day}</h3>
								{visible
									.filter((meeting) => meeting.day === day)
									.map((meeting) => (
										<div
											key={meeting.id}
											className={`meeting-row ${meeting.id === active?.id ? 'active' : ''} ${selected.includes(meeting.id) ? 'picked' : ''}`}
										>
											<Checkbox
												aria-label={`选择 ${meeting.title}`}
												checked={selected.includes(meeting.id)}
												onCheckedChange={() => toggle(meeting.id)}
											/>
											<button
												type="button"
												className="meeting-main"
												onClick={() => setActiveId(meeting.id)}
											>
												<span className="meeting-time mono">{meeting.time}</span>
												<span className="meeting-text">
													<b>{highlight(meeting.title, query)}</b>
													<small>{highlight(meeting.snippet, query)}</small>
												</span>
												<span className="meeting-side">
													{meeting.status === 'live' ? (
														<Chip tone="rec">
															<span className="rec-dot" />
															录制中
														</Chip>
													) : (
														<span className="mono dim">{meeting.duration}</span>
													)}
													<span className="scene">{meeting.scene}</span>
												</span>
											</button>
										</div>
									))}
							</section>
						))}
					</div>
				</Panel>

				{active ? (
					<Panel
						className="detail-panel"
						title={active.title}
						meta={`${active.day.split(' · ')[0]} ${active.time} · ${active.scene} · ${active.mode} · ${active.languages}`}
					>
						<div className="scroll detail">
							{active.parent ? (
								<p className="parent-link">
									<Layers strokeWidth={1.75} />
									关联前序会议 <b>{active.parent}</b>
								</p>
							) : null}
							<h3 className="eyebrow">总览</h3>
							<p className="detail-lede">{active.overview}</p>
							<h3 className="eyebrow">关键决策</h3>
							<ol className="decisions">
								{active.decisions.map((decision) => (
									<li key={decision}>{decision}</li>
								))}
							</ol>
							<h3 className="eyebrow">文件</h3>
							<ul className="file-tree mono">
								<li>context.md</li>
								<li>transcript.md</li>
								<li>workspace.md</li>
								{active.status === 'completed' ? <li>notes.md</li> : null}
								<li>audio/ mic.wav{active.mode === '双轨' ? ' · remote.wav' : ''}</li>
								{active.artifacts ? <li>artifacts/ {active.artifacts} 个产物</li> : null}
							</ul>
						</div>
						<footer className="detail-foot">
							{active.status === 'live' ? (
								<Button variant="filled" icon={<Radio />} onClick={() => onOpen('live')}>
									回到现场
								</Button>
							) : (
								<>
									<Button onClick={() => setCreating(true)}>新建关联会议</Button>
									<Button variant="filled" icon={<ArrowRight />} onClick={() => onOpen('review')}>
										打开复盘
									</Button>
								</>
							)}
						</footer>
					</Panel>
				) : null}
			</div>

			{selected.length ? (
				<Glass variant="regular" className="select-bar">
					<span className="select-count">
						已选 <b>{selected.length}</b> 场会议
					</span>
					<span className="select-hint">跨会议插件 · scope: workspace</span>
					<Button variant="filled" onClick={() => setRunning(true)}>
						生成汇报 PPTX
					</Button>
					<Button onClick={() => notify('跨会待办汇总已生成 · artifacts/weekly-report/')}>
						汇总待办
					</Button>
					<Button icon={<X />} aria-label="清除选择" onClick={() => setSelected([])} />
				</Glass>
			) : null}

			<NewMeetingModal
				open={creating}
				onOpenChange={setCreating}
				meetings={meetings}
				onStart={() => {
					setCreating(false)
					onStart()
				}}
			/>
			<PluginRunModal
				open={running}
				onOpenChange={setRunning}
				scope="workspace"
				meetingTitles={meetings
					.filter((meeting) => selected.includes(meeting.id))
					.map((meeting) => meeting.title)}
				notify={notify}
			/>
		</div>
	)
}

function NewMeetingModal({
	open,
	onOpenChange,
	meetings,
	onStart,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	meetings: Meeting[]
	onStart: () => void
}) {
	const [mode, setMode] = useState('dual')
	const [translate, setTranslate] = useState(false)
	return (
		<Modal open={open} onOpenChange={onOpenChange} size="md" className="new-modal">
			<Modal.Header>
				<Modal.Title>新建会议</Modal.Title>
				<Modal.Close />
			</Modal.Header>
			<Modal.Body>
				<div className="form">
					<div className="form-row">
						<span className="label">标题</span>
						<Input aria-label="标题" defaultValue="Rosō 插件宿主设计评审" />
					</div>
					<div className="form-row">
						<span className="label">场景模板</span>
						<Select
							aria-label="场景模板"
							items={scenes.map((scene) => ({ value: scene, label: scene }))}
						/>
					</div>
					<div className="form-row">
						<span className="label">关联前序</span>
						<Combobox
							aria-label="关联前序会议"
							placeholder="可选 · parentMeetingId"
							items={meetings.map((meeting) => ({ value: meeting.id, label: meeting.title }))}
						/>
					</div>
					<div className="form-row">
						<span className="label">收音</span>
						<SegmentedControl
							aria-label="收音模式"
							value={mode}
							onValueChange={setMode}
							items={[
								{ value: 'dual', label: '双轨' },
								{ value: 'mic', label: '纯麦' },
							]}
						/>
					</div>
					<div className="form-row">
						<span className="label">实时翻译</span>
						<span className="inline">
							<Switch aria-label="实时翻译" checked={translate} onCheckedChange={setTranslate} />
							<span className="dim">
								{translate ? '远端 → 中文 · 同语种自动跳过' : '默认关闭，会中可随时开启'}
							</span>
						</span>
					</div>
					<label className="form-row top">
						<span className="label">议程</span>
						<textarea
							className="agenda"
							rows={4}
							defaultValue={
								'1. 插件清单与权限模型\n2. stdio JSON-RPC 超时与回收\n3. slides 结果预览'
							}
						/>
					</label>
					<div className="preflight">
						<span>
							<AudioLines strokeWidth={1.75} />
							麦克风 · MacBook Pro 麦克风 <Meter active label="麦克风电平" />
						</span>
						{mode === 'dual' ? (
							<span>
								<AudioLines strokeWidth={1.75} />
								系统音频 · ScreenCaptureKit <Meter active label="系统音频电平" />
							</span>
						) : null}
						<span>
							<span className="status-dot ok" />
							MAI-Transcribe-2.5 连接正常 · 312 ms
						</span>
					</div>
				</div>
			</Modal.Body>
			<Modal.Footer>
				<Modal.Close>取消</Modal.Close>
				<Button variant="filled" icon={<Radio />} onClick={onStart}>
					开始录制
				</Button>
			</Modal.Footer>
		</Modal>
	)
}
