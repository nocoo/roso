import {
	Badge,
	Button,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Field,
	Input,
	Label,
	LayerCard,
	Progress,
	Text,
	Toolbar,
} from '@nocoo/basalt'
import { Banner } from '@nocoo/basalt/components/banner'
import { Code } from '@nocoo/basalt/components/code'
import { Radio, RadioGroup } from '@nocoo/basalt/components/radio'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import {
	ChevronLeft,
	ChevronRight,
	Download,
	FileText,
	FolderOpen,
	Presentation,
} from '@nocoo/basalt/icons'
import { useEffect, useState } from 'react'
import type { PluginResult, PluginRunRecord, PluginScope, PluginSlide } from '../../shared/types.ts'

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
		<div className="space-y-basalt-space-md">
			<LayerCard outlined padding={compact ? 'md' : 'lg'} className="space-y-basalt-space-md">
				<div className="flex items-center justify-between gap-basalt-space-md">
					<Badge variant="outline" className="font-mono tabular-nums">
						{String(safeIndex + 1).padStart(2, '0')} / {String(slides.length).padStart(2, '0')}
					</Badge>
					<Toolbar aria-label="幻灯片翻页">
						<Toolbar.Button
							size="icon-sm"
							icon={<ChevronLeft />}
							aria-label="上一页"
							disabled={safeIndex === 0}
							onClick={() => setIndex(safeIndex - 1)}
						/>
						<Toolbar.Button
							size="icon-sm"
							icon={<ChevronRight />}
							aria-label="下一页"
							disabled={safeIndex === slides.length - 1}
							onClick={() => setIndex(safeIndex + 1)}
						/>
					</Toolbar>
				</div>
				<h3 className="text-basalt-lg font-semibold text-basalt-foreground">{slide.title}</h3>
				<ul className="m-0 list-disc space-y-basalt-space-xs pl-basalt-space-lg text-basalt-md text-basalt-foreground">
					{slide.bullets.map((bullet, idx) => (
						<li key={`${bullet}-${String(idx)}`}>{bullet}</li>
					))}
				</ul>
			</LayerCard>

			<div className="flex flex-wrap gap-basalt-space-xs">
				{slides.map((item, itemIndex) => (
					<Button
						key={`${item.title}-${String(itemIndex)}`}
						size="sm"
						variant={itemIndex === safeIndex ? 'secondary' : 'outline'}
						onClick={() => setIndex(itemIndex)}
						aria-label={`第 ${itemIndex + 1} 页`}
					>
						{item.title}
					</Button>
				))}
			</div>

			{slide.notes ? (
				<LayerCard padding="sm" outlined className="space-y-basalt-space-xs">
					<Text size="xs" tone="muted" className="font-semibold uppercase">
						演讲备注
					</Text>
					<Text size="sm">{slide.notes}</Text>
				</LayerCard>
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
		<LayerCard
			padding="sm"
			outlined
			className="flex flex-wrap items-center justify-between gap-basalt-space-md"
		>
			<div className="flex min-w-0 flex-1 items-center gap-basalt-space-md">
				<span className="flex size-9 shrink-0 items-center justify-center rounded-basalt-md border border-basalt-border text-basalt-primary">
					{kind === 'pptx' ? (
						<Presentation className="size-basalt-icon-lg" />
					) : (
						<FileText className="size-basalt-icon-lg" />
					)}
				</span>
				<div className="min-w-0 flex-1">
					<Text size="md" bold truncate>
						{name}
					</Text>
					<Text size="xs" tone="muted" className="font-mono break-all">
						{size} · {artifactRelPath}
					</Text>
				</div>
			</div>
			<div className="flex shrink-0 items-center gap-basalt-space-xs">
				<Button
					size="icon-sm"
					variant="outline"
					icon={<FolderOpen />}
					aria-label="定位本地文件"
					onClick={() => void handleReveal()}
				/>
				<Button
					size="icon-sm"
					variant="outline"
					icon={<Download />}
					aria-label="下载"
					onClick={handleDownload}
				/>
			</div>
		</LayerCard>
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
		<div className="space-y-basalt-space-lg">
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
						<LayerCard
							key={`md-${String(idx)}`}
							padding="sm"
							outlined
							className="space-y-basalt-space-sm"
						>
							<h4 className="text-basalt-sm font-semibold text-basalt-muted-foreground">
								{res.title}
							</h4>
							<pre className="m-0 whitespace-pre-wrap font-sans text-basalt-md leading-basalt-relaxed text-basalt-foreground">
								{res.content}
							</pre>
						</LayerCard>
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
		'调用 Roso 提炼结构化大纲',
		'写入产物目录与 result.json',
	]
	const stepIdx = activeLiveRun?.currentStep ?? 1

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="lg" closeLabel="关闭">
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>
						按插件权限声明裁剪会议上下文后运行，产物保存在工作区 artifacts 目录。
					</DialogDescription>
				</DialogHeader>

				{phase === 'form' ? (
					<div className="space-y-basalt-layout py-basalt-space-md">
						<Field label="作用域">
							<div className="flex flex-wrap gap-basalt-space-xs">
								{meetingTitles.map((name) => (
									<Badge key={name} tone="neutral">
										{name}
									</Badge>
								))}
							</div>
						</Field>

						{scope === 'workspace' ? (
							<Field label="插件">
								<RadioGroup
									aria-label="插件"
									value={pluginId}
									onValueChange={(v) => setPluginId(v as 'pptx-deck' | 'weekly-report')}
									className="grid gap-basalt-space-sm"
								>
									<div className="flex items-center gap-basalt-space-sm">
										<Radio value="pptx-deck" id="plugin-pptx-deck" />
										<Label htmlFor="plugin-pptx-deck">PPTX 演示文稿生成器 · 合并汇报</Label>
									</div>
									<div className="flex items-center gap-basalt-space-sm">
										<Radio value="weekly-report" id="plugin-weekly-report" />
										<Label htmlFor="plugin-weekly-report">跨会议周报 · Markdown</Label>
									</div>
								</RadioGroup>
							</Field>
						) : null}

						{scope === 'workspace' ? (
							<Field label="汇报标题">
								<Input
									aria-label="汇报标题"
									value={deckTitle}
									onChange={(e) => setDeckTitle(e.target.value)}
								/>
							</Field>
						) : pluginId === 'pptx-deck' ? (
							<Field label="汇报对象">
								<Select value={audience} onValueChange={setAudience}>
									<SelectTrigger aria-label="汇报对象">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="团队同步">团队同步</SelectItem>
										<SelectItem value="管理层汇报">管理层汇报</SelectItem>
										<SelectItem value="客户方案">客户方案</SelectItem>
									</SelectContent>
								</Select>
							</Field>
						) : null}

						{pluginId === 'pptx-deck' ? (
							<Field label="页数上限" hint="支持 3–20 页">
								<Input
									type="number"
									aria-label="页数上限"
									min={3}
									max={20}
									value={String(maxSlides)}
									onChange={(e) => {
										const n = Number.parseInt(e.target.value, 10)
										if (!Number.isNaN(n)) {
											setMaxSlides(Math.max(3, Math.min(20, n)))
										}
									}}
								/>
							</Field>
						) : null}

						{runError ? <Banner tone="danger" size="sm" description={runError} /> : null}

						<LayerCard padding="sm" className="flex flex-wrap items-center gap-basalt-space-xs">
							<Text size="xs" tone="muted">
								申请权限：
							</Text>
							<Code>meta:read</Code>
							<Code>workspace:read</Code>
							<Code>notes:read</Code>
							<Code>llm:invoke</Code>
							<Code>artifacts:write</Code>
							<Text size="xs" tone="muted">
								· 插件拿不到明文 API Key
							</Text>
						</LayerCard>
					</div>
				) : null}

				{phase === 'running' ? (
					<div className="space-y-basalt-layout py-basalt-space-md">
						<Progress aria-label="插件进度" value={stepIdx} max={steps.length} />
						<ol className="m-0 list-none space-y-basalt-space-sm p-0">
							{steps.map((label, index) => {
								const done = index < stepIdx
								const current = index === stepIdx
								return (
									<li
										key={`${label}-${String(index)}`}
										className="flex items-center gap-basalt-space-sm text-basalt-sm"
									>
										<Badge tone={done ? 'success' : current ? 'info' : 'neutral'} dot>
											{done ? '完成' : current ? '进行中' : '等待'}
										</Badge>
										<span className="font-mono text-basalt-foreground">{label}</span>
									</li>
								)
							})}
						</ol>
					</div>
				) : null}

				{phase === 'done' && completedRun ? (
					<div className="py-basalt-space-md">
						<PluginResultsList
							results={completedRun.results}
							compact
							notify={notify}
							onReveal={onReveal}
						/>
					</div>
				) : null}

				<DialogFooter>
					{phase === 'done' ? (
						<Button onClick={() => onOpenChange(false)}>完成</Button>
					) : (
						<>
							<DialogClose asChild>
								<Button variant="outline">取消</Button>
							</DialogClose>
							<Button
								loading={phase === 'running'}
								disabled={meetingIds.length === 0}
								onClick={() => void handleExecute()}
							>
								运行
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
