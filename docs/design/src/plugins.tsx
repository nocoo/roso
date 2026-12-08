import { Button, Input, Modal, Progress, RadioGroup, Select, Stepper } from 'glisse'
import {
	ChevronLeft,
	ChevronRight,
	Download,
	FileText,
	FolderOpen,
	Presentation,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { deckSlides, type Slide } from './data.ts'

export function SlidesPreview({ slides, compact }: { slides: Slide[]; compact?: boolean }) {
	const [index, setIndex] = useState(0)
	const slide = slides[index]
	return (
		<div className={`slides ${compact ? 'compact' : ''}`}>
			<div className="slide-stage">
				<div className="slide">
					<span className="slide-index mono">
						{String(index + 1).padStart(2, '0')} / {String(slides.length).padStart(2, '0')}
					</span>
					<h3>{slide.title}</h3>
					<ul>
						{slide.bullets.map((bullet) => (
							<li key={bullet}>{bullet}</li>
						))}
					</ul>
				</div>
				<div className="slide-nav">
					<Button
						size="sm"
						icon={<ChevronLeft />}
						aria-label="上一页"
						disabled={index === 0}
						onClick={() => setIndex(index - 1)}
					/>
					<Button
						size="sm"
						icon={<ChevronRight />}
						aria-label="下一页"
						disabled={index === slides.length - 1}
						onClick={() => setIndex(index + 1)}
					/>
				</div>
			</div>
			<div className="slide-thumbs">
				{slides.map((item, itemIndex) => (
					<button
						type="button"
						key={item.title}
						className={`thumb ${itemIndex === index ? 'active' : ''}`}
						onClick={() => setIndex(itemIndex)}
						aria-label={`第 ${itemIndex + 1} 页`}
					>
						<b>{item.title}</b>
					</button>
				))}
			</div>
			<p className="speaker-notes">
				<span>演讲备注</span>
				{slide.notes}
			</p>
		</div>
	)
}

export function FileCard({
	name,
	size,
	path,
	kind,
	notify,
}: {
	name: string
	size: string
	path: string
	kind: 'pptx' | 'md'
	notify: (text: string) => void
}) {
	return (
		<div className="file-card">
			<span className={`file-icon ${kind}`}>
				{kind === 'pptx' ? <Presentation /> : <FileText />}
			</span>
			<span className="file-meta">
				<b>{name}</b>
				<small className="mono">
					{size} · {path}
				</small>
			</span>
			<Button
				size="sm"
				icon={<FolderOpen />}
				aria-label="在 Finder 中显示"
				onClick={() => notify('已在 Finder 中显示')}
			/>
			<Button
				size="sm"
				icon={<Download />}
				aria-label="下载"
				onClick={() => notify(`已下载 ${name}`)}
			/>
		</div>
	)
}

type Phase = 'form' | 'running' | 'done'

const steps = [
	'拉起子进程 python3 main.py',
	'roso.getMeetingSnapshots · 按权限裁剪快照',
	'roso.invokeLlm · group/workflow 生成大纲',
	'python-pptx 排版 5 页',
	'写入 artifactDir 与 result.json',
]

export function PluginRunModal({
	open,
	onOpenChange,
	scope,
	meetingTitles,
	notify,
	onDone,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	scope: 'meeting' | 'workspace'
	meetingTitles: string[]
	notify: (text: string) => void
	onDone?: () => void
}) {
	const [phase, setPhase] = useState<Phase>('form')
	const [step, setStep] = useState(0)
	const [plugin, setPlugin] = useState('pptx-deck')

	useEffect(() => {
		if (!open) {
			setPhase('form')
			setStep(0)
		}
	}, [open])

	useEffect(() => {
		if (phase !== 'running') return
		if (step >= steps.length) {
			setPhase('done')
			onDone?.()
			return
		}
		const timer = window.setTimeout(() => setStep(step + 1), 700)
		return () => window.clearTimeout(timer)
	}, [phase, step, onDone])

	const title = scope === 'meeting' ? '生成本场 PPTX' : `跨 ${meetingTitles.length} 场会议运行插件`
	const artifactPath =
		scope === 'meeting'
			? 'meetings/2026-12-07_1500_northwind/artifacts/pptx-deck/'
			: 'artifacts/pptx-deck/run-1208-01/'

	return (
		<Modal open={open} onOpenChange={onOpenChange} size="md" className="plugin-modal">
			<Modal.Header>
				<Modal.Title>{title}</Modal.Title>
				<Modal.Close />
			</Modal.Header>
			<Modal.Body>
				{phase === 'form' ? (
					<div className="form">
						<div className="form-scope">
							<span className="label">作用域</span>
							<div className="scope-list">
								{meetingTitles.map((name) => (
									<span key={name} className="scope-item">
										{name}
									</span>
								))}
							</div>
						</div>
						{scope === 'workspace' ? (
							<div className="form-row">
								<span className="label">插件</span>
								<RadioGroup
									aria-label="插件"
									value={plugin}
									onValueChange={setPlugin}
									items={[
										{ value: 'pptx-deck', label: 'PPTX 演示文稿生成器 · 合并汇报' },
										{ value: 'weekly-report', label: '跨会议周报 · Markdown' },
									]}
								/>
							</div>
						) : null}
						{scope === 'workspace' ? (
							<div className="form-row">
								<span className="label">汇报标题</span>
								<Input aria-label="汇报标题" defaultValue="W50 阶段性会议复盘" />
							</div>
						) : (
							<div className="form-row">
								<span className="label">汇报对象</span>
								<Select
									aria-label="汇报对象"
									defaultValue="客户方案"
									items={[
										{ value: '团队同步', label: '团队同步' },
										{ value: '管理层汇报', label: '管理层汇报' },
										{ value: '客户方案', label: '客户方案' },
									]}
								/>
							</div>
						)}
						<div className="form-row">
							<span className="label">页数上限</span>
							<Stepper aria-label="页数上限" defaultValue={12} min={3} max={30} />
						</div>
						<p className="perm-line">
							申请权限 <code>meta:read</code> <code>workspace:read</code> <code>notes:read</code>{' '}
							<code>llm:invoke</code> <code>artifacts:write</code> · 插件拿不到明文 API Key
						</p>
					</div>
				) : null}
				{phase === 'running' ? (
					<div className="run">
						<Progress aria-label="插件进度" value={step} max={steps.length} />
						<ol className="run-steps">
							{steps.map((label, index) => (
								<li key={label} className={index < step ? 'done' : index === step ? 'now' : ''}>
									<span className="run-dot" />
									<span className="mono">{label}</span>
								</li>
							))}
						</ol>
					</div>
				) : null}
				{phase === 'done' ? (
					<div className="run-done">
						<SlidesPreview slides={deckSlides} compact />
						<FileCard
							name={scope === 'meeting' ? 'northwind-poc.pptx' : 'w50-review.pptx'}
							size="2.4 MB"
							path={artifactPath}
							kind="pptx"
							notify={notify}
						/>
					</div>
				) : null}
			</Modal.Body>
			<Modal.Footer>
				{phase === 'done' ? (
					<Button variant="filled" onClick={() => onOpenChange(false)}>
						完成
					</Button>
				) : (
					<>
						<Modal.Close>取消</Modal.Close>
						<Button
							variant="filled"
							loading={phase === 'running'}
							onClick={() => setPhase('running')}
						>
							运行
						</Button>
					</>
				)}
			</Modal.Footer>
		</Modal>
	)
}
