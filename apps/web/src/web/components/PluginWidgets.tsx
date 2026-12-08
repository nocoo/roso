import { Button, Input, Modal, Progress, RadioGroup, Stepper } from 'glisse'
import {
	ChevronLeft,
	ChevronRight,
	Download,
	FileText,
	FolderOpen,
	Presentation,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { PluginResult, PluginRunRecord, PluginScope, PluginSlide } from '../../shared/types.ts'
import { FieldSelect } from './ui.tsx'

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function SlidesPreview({ slides, compact }: { slides: PluginSlide[]; compact?: boolean }) {
	const [index, setIndex] = useState(0)
	const safeIndex = Math.min(index, Math.max(0, slides.length - 1))
	const slide = slides[safeIndex]
	if (!slide) return null

	return (
		<div className={`slides ${compact ? 'compact' : ''}`}>
			<div className="slide-stage">
				<div className="slide">
					<span className="slide-index mono">
						{String(safeIndex + 1).padStart(2, '0')} / {String(slides.length).padStart(2, '0')}
					</span>
					<h3>{slide.title}</h3>
					<ul>
						{slide.bullets.map((bullet, idx) => (
							<li key={`${bullet}-${String(idx)}`}>{bullet}</li>
						))}
					</ul>
				</div>
				<div className="slide-nav">
					<Button
						size="sm"
						icon={<ChevronLeft />}
						aria-label="上一页"
						disabled={safeIndex === 0}
						onClick={() => setIndex(safeIndex - 1)}
					/>
					<Button
						size="sm"
						icon={<ChevronRight />}
						aria-label="下一页"
						disabled={safeIndex === slides.length - 1}
						onClick={() => setIndex(safeIndex + 1)}
					/>
				</div>
			</div>
			<div className="slide-thumbs">
				{slides.map((item, itemIndex) => (
					<button
						type="button"
						key={`${item.title}-${String(itemIndex)}`}
						className={`thumb ${itemIndex === safeIndex ? 'active' : ''}`}
						onClick={() => setIndex(itemIndex)}
						aria-label={`第 ${itemIndex + 1} 页`}
					>
						<b>{item.title}</b>
					</button>
				))}
			</div>
			{slide.notes ? (
				<p className="speaker-notes">
					<span>演讲备注</span>
					{slide.notes}
				</p>
			) : null}
		</div>
	)
}

export function FileCard({
	name,
	size,
	artifactRelPath,
	kind,
	notify,
	onReveal,
}: {
	name: string
	size: string
	artifactRelPath: string
	kind: 'pptx' | 'md'
	notify: (text: string) => void
	onReveal?: (relPath: string) => Promise<{ fullPath: string }>
}) {
	const handleDownload = () => {
		const link = document.createElement('a')
		link.href = `/api/artifacts/download?path=${encodeURIComponent(artifactRelPath)}`
		link.download = name
		document.body.appendChild(link)
		link.click()
		link.remove()
		notify(`已下载 ${name}`)
	}

	const handleReveal = async () => {
		try {
			if (onReveal) {
				const out = await onReveal(artifactRelPath)
				notify(`本地路径：${out.fullPath}`)
			} else {
				notify(`产物路径：${artifactRelPath}`)
			}
		} catch {
			notify(`产物路径：${artifactRelPath}`)
		}
	}

	return (
		<div className="file-card">
			<span className={`file-icon ${kind}`}>
				{kind === 'pptx' ? <Presentation /> : <FileText />}
			</span>
			<span className="file-meta">
				<b>{name}</b>
				<small className="mono">
					{size} · {artifactRelPath}
				</small>
			</span>
			<Button
				size="sm"
				icon={<FolderOpen />}
				aria-label="定位本地文件"
				onClick={() => void handleReveal()}
			/>
			<Button size="sm" icon={<Download />} aria-label="下载" onClick={handleDownload} />
		</div>
	)
}

export function PluginResultsList({
	results,
	compact,
	notify,
	onReveal,
}: {
	results: PluginResult[]
	compact?: boolean
	notify: (text: string) => void
	onReveal?: (relPath: string) => Promise<{ fullPath: string }>
}) {
	return (
		<div className="run-done">
			{results.map((res, idx) => {
				if (res.kind === 'slides') {
					return (
						<SlidesPreview key={`slides-${String(idx)}`} slides={res.slides} compact={compact} />
					)
				}
				if (res.kind === 'file') {
					const isPptx = res.fileName.endsWith('.pptx')
					return (
						<FileCard
							key={`file-${res.artifactRelPath}`}
							name={res.fileName}
							size={formatBytes(res.sizeBytes)}
							artifactRelPath={res.artifactRelPath}
							kind={isPptx ? 'pptx' : 'md'}
							notify={notify}
							onReveal={onReveal}
						/>
					)
				}
				if (res.kind === 'markdown') {
					return (
						<div key={`md-${String(idx)}`} className="summary">
							<h4 className="eyebrow">{res.title}</h4>
							<pre
								style={{
									margin: 0,
									whiteSpace: 'pre-wrap',
									fontFamily: 'inherit',
									fontSize: '13px',
									lineHeight: 1.65,
								}}
							>
								{res.content}
							</pre>
						</div>
					)
				}
				return null
			})}
		</div>
	)
}

export function PluginRunModal({
	open,
	onOpenChange,
	scope,
	meetingIds,
	meetingTitles,
	defaultPluginId = 'pptx-deck',
	liveRuns,
	onRunPlugin,
	onReveal,
	notify,
	onDone,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	scope: PluginScope
	meetingIds: string[]
	meetingTitles: string[]
	defaultPluginId?: 'pptx-deck' | 'weekly-report'
	liveRuns: PluginRunRecord[]
	onRunPlugin: (input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
	}) => Promise<PluginRunRecord>
	onReveal?: (relPath: string) => Promise<{ fullPath: string }>
	notify: (text: string) => void
	onDone?: (run: PluginRunRecord) => void
}) {
	const [phase, setPhase] = useState<'form' | 'running' | 'done'>('form')
	const [pluginId, setPluginId] = useState<'pptx-deck' | 'weekly-report'>(defaultPluginId)
	const [audience, setAudience] = useState('客户方案')
	const [deckTitle, setDeckTitle] = useState('阶段性会议复盘')
	const [maxSlides, setMaxSlides] = useState(8)
	const [completedRun, setCompletedRun] = useState<PluginRunRecord | null>(null)
	const [runError, setRunError] = useState<string | null>(null)

	useEffect(() => {
		if (open) {
			setPluginId(defaultPluginId)
			setPhase('form')
			setCompletedRun(null)
			setRunError(null)
		}
	}, [open, defaultPluginId])

	const activeLiveRun = liveRuns.find((r) => r.pluginId === pluginId && r.status === 'running')

	const handleExecute = async () => {
		setPhase('running')
		setRunError(null)
		const commandId =
			pluginId === 'pptx-deck'
				? scope === 'meeting'
					? 'generate-meeting-pptx'
					: 'generate-multi-pptx'
				: scope === 'meeting'
					? 'follow-up-email'
					: 'weekly-digest'

		const inputs =
			pluginId === 'pptx-deck'
				? scope === 'meeting'
					? { audience, maxSlides }
					: { deckTitle, maxSlides }
				: scope === 'meeting'
					? { tone: '简洁行动导向' }
					: { reportTitle: deckTitle }

		try {
			const run = await onRunPlugin({
				pluginId,
				commandId,
				scope,
				meetingIds,
				inputs,
			})
			setCompletedRun(run)
			setPhase('done')
			notify(`${pluginId} 执行完成`)
			onDone?.(run)
		} catch (err) {
			setRunError(err instanceof Error ? err.message : '插件运行失败')
			setPhase('form')
		}
	}

	const title =
		scope === 'meeting'
			? pluginId === 'pptx-deck'
				? '生成本场 PPTX'
				: '生成跟进邮件'
			: `跨 ${meetingTitles.length} 场会议运行插件`

	const steps = activeLiveRun?.steps ?? [
		`启动插件 ${pluginId}`,
		'按权限裁剪会议快照',
		'调用 group/workflow 提炼结构化大纲',
		'写入产物目录与 result.json',
	]
	const stepIdx = activeLiveRun?.currentStep ?? 1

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
									value={pluginId}
									onValueChange={(v) => setPluginId(v as 'pptx-deck' | 'weekly-report')}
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
								<Input aria-label="汇报标题" value={deckTitle} onValueChange={setDeckTitle} />
							</div>
						) : pluginId === 'pptx-deck' ? (
							<div className="form-row">
								<span className="label">汇报对象</span>
								<FieldSelect
									aria-label="汇报对象"
									value={audience}
									onValueChange={setAudience}
									items={[
										{ value: '团队同步', label: '团队同步' },
										{ value: '管理层汇报', label: '管理层汇报' },
										{ value: '客户方案', label: '客户方案' },
									]}
								/>
							</div>
						) : null}
						{pluginId === 'pptx-deck' ? (
							<div className="form-row">
								<span className="label">页数上限</span>
								<Stepper
									aria-label="页数上限"
									value={maxSlides}
									onValueChange={setMaxSlides}
									min={3}
									max={20}
								/>
							</div>
						) : null}
						{runError ? <p className="paused-note">{runError}</p> : null}
						<p className="perm-line">
							申请权限 <code>meta:read</code> <code>workspace:read</code> <code>notes:read</code>{' '}
							<code>llm:invoke</code> <code>artifacts:write</code> · 插件拿不到明文 API Key
						</p>
					</div>
				) : null}
				{phase === 'running' ? (
					<div className="run">
						<Progress aria-label="插件进度" value={stepIdx} max={steps.length} />
						<ol className="run-steps">
							{steps.map((label, index) => (
								<li
									key={`${label}-${String(index)}`}
									className={index < stepIdx ? 'done' : index === stepIdx ? 'now' : ''}
								>
									<span className="run-dot" />
									<span className="mono">{label}</span>
								</li>
							))}
						</ol>
					</div>
				) : null}
				{phase === 'done' && completedRun ? (
					<PluginResultsList
						results={completedRun.results}
						compact
						notify={notify}
						onReveal={onReveal}
					/>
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
							disabled={meetingIds.length === 0}
							onClick={() => void handleExecute()}
						>
							运行
						</Button>
					</>
				)}
			</Modal.Footer>
		</Modal>
	)
}
