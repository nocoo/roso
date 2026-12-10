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
import { useI18n } from '../i18n.tsx'

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function SlidesPreview({ slides, compact }: { slides: PluginSlide[]; compact?: boolean }) {
	const { t } = useI18n()
	const [index, setIndex] = useState(0)
	const safeIndex = Math.min(index, Math.max(0, slides.length - 1))
	const slide = slides[safeIndex]
	if (!slide) return null

	return (
		<div className="space-y-basalt-space-md">
			<LayerCard outlined padding={compact ? 'md' : 'lg'} className="space-y-basalt-space-md">
				<div className="flex items-center justify-between gap-basalt-space-md">
					<Badge
						variant="outline"
						className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums"
					>
						{String(safeIndex + 1).padStart(2, '0')} / {String(slides.length).padStart(2, '0')}
					</Badge>
					<Toolbar aria-label={t('幻灯片翻页', 'Slide navigation')}>
						<Toolbar.Button
							size="icon-sm"
							icon={<ChevronLeft />}
							aria-label={t('上一页', 'Previous slide')}
							disabled={safeIndex === 0}
							onClick={() => setIndex(safeIndex - 1)}
						/>
						<Toolbar.Button
							size="icon-sm"
							icon={<ChevronRight />}
							aria-label={t('下一页', 'Next slide')}
							disabled={safeIndex === slides.length - 1}
							onClick={() => setIndex(safeIndex + 1)}
						/>
					</Toolbar>
				</div>
				<h3 className="text-basalt-lg font-semibold text-basalt-foreground">{slide.title}</h3>
				<ul className="list-disc space-y-basalt-space-xs pl-basalt-space-lg text-basalt-md text-basalt-foreground">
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
						variant="outline"
						aria-pressed={itemIndex === safeIndex}
						className="shrink-0 whitespace-nowrap"
						onClick={() => setIndex(itemIndex)}
						aria-label={t(`第 ${itemIndex + 1} 页`, `Slide ${itemIndex + 1}`)}
					>
						{item.title}
					</Button>
				))}
			</div>

			{slide.notes ? (
				<LayerCard padding="sm" outlined className="space-y-basalt-space-xs">
					<Text size="xs" tone="muted" bold>
						{t('演讲备注', 'Speaker Notes')}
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
	const { t } = useI18n()
	const handleDownload = () => {
		const link = document.createElement('a')
		link.href = `/api/artifacts/download?path=${encodeURIComponent(artifactRelPath)}`
		link.download = name
		document.body.appendChild(link)
		link.click()
		link.remove()
		notify(t(`已下载 ${name}`, `Downloaded ${name}`))
	}

	const handleReveal = async () => {
		try {
			if (onReveal) {
				const out = await onReveal(artifactRelPath)
				notify(`${t('本地路径：', 'Local path: ')}${out.fullPath}`)
			} else {
				notify(`${t('产物路径：', 'Artifact path: ')}${artifactRelPath}`)
			}
		} catch {
			notify(`${t('产物路径：', 'Artifact path: ')}${artifactRelPath}`)
		}
	}

	return (
		<LayerCard padding="sm" outlined>
			<div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
				<div className="flex min-w-0 flex-1 items-center gap-basalt-space-md">
					{kind === 'pptx' ? (
						<Presentation className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
					) : (
						<FileText className="size-basalt-icon-lg shrink-0 text-basalt-muted-foreground" />
					)}
					<div className="min-w-0 flex-1">
						<Text size="md" bold truncate>
							{name}
						</Text>
						<Text variant="mono" size="xs" tone="muted" className="break-all">
							{size} · {artifactRelPath}
						</Text>
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-basalt-space-xs">
					<Button
						size="icon-sm"
						variant="outline"
						icon={<FolderOpen />}
						aria-label={t('定位本地文件', 'Reveal local file')}
						onClick={() => void handleReveal()}
					/>
					<Button
						size="icon-sm"
						variant="outline"
						icon={<Download />}
						aria-label={t('下载', 'Download')}
						onClick={handleDownload}
					/>
				</div>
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
							<Text className="whitespace-pre-wrap">{res.content}</Text>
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
	const { t } = useI18n()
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
			notify(t(`${pluginId} 执行完成`, `${pluginId} completed`))
			onDone?.(run)
		} catch (err) {
			setRunError(err instanceof Error ? err.message : t('插件运行失败', 'Plugin failed'))
			setPhase('form')
		}
	}

	const title =
		scope === 'meeting'
			? pluginId === 'pptx-deck'
				? t('生成本场 PPTX', 'Generate Meeting PPTX')
				: t('生成跟进邮件', 'Generate Follow-up Email')
			: t(
					`跨 ${meetingTitles.length} 场会议运行插件`,
					`Run Plugin Across ${meetingTitles.length} Meetings`,
				)

	const steps = activeLiveRun?.steps ?? [
		t(`启动插件 ${pluginId}`, `Starting plugin ${pluginId}`),
		t('按权限裁剪会议快照', 'Scoping meeting snapshot by permissions'),
		t('调用 Roso 提炼结构化大纲', 'Distilling structured outline with Rosō'),
		t('写入产物目录与 result.json', 'Writing artifacts and result.json'),
	]
	const stepIdx = activeLiveRun?.currentStep ?? 1

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="lg" closeLabel={t('关闭', 'Close')}>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>
						{t(
							'按插件权限声明裁剪会议上下文后运行，产物保存在工作区 artifacts 目录。',
							'Runs with permission-scoped meeting context. Artifacts are saved under workspace artifacts/.',
						)}
					</DialogDescription>
				</DialogHeader>

				{phase === 'form' ? (
					<div className="mt-basalt-layout space-y-basalt-layout">
						<Field label={t('作用域', 'Scope')}>
							<div className="flex flex-wrap gap-basalt-space-xs">
								{meetingTitles.map((name) => (
									<Badge key={name} tone="neutral">
										{name}
									</Badge>
								))}
							</div>
						</Field>

						{scope === 'workspace' ? (
							<Field label={t('插件', 'Plugin')}>
								<RadioGroup
									aria-label={t('插件', 'Plugin')}
									value={pluginId}
									onValueChange={(v) => setPluginId(v as 'pptx-deck' | 'weekly-report')}
								>
									<Radio.Item value="pptx-deck">
										{t('PPTX 演示文稿生成器 · 合并汇报', 'PPTX Deck Generator · Combined Report')}
									</Radio.Item>
									<Radio.Item value="weekly-report">
										{t('跨会议周报 · Markdown', 'Cross-Meeting Weekly Digest · Markdown')}
									</Radio.Item>
								</RadioGroup>
							</Field>
						) : null}

						{scope === 'workspace' ? (
							<Field label={t('汇报标题', 'Report Title')}>
								<Input
									aria-label={t('汇报标题', 'Report Title')}
									value={deckTitle}
									onChange={(e) => setDeckTitle(e.target.value)}
								/>
							</Field>
						) : pluginId === 'pptx-deck' ? (
							<Field label={t('汇报对象', 'Audience')}>
								<Select value={audience} onValueChange={setAudience}>
									<SelectTrigger aria-label={t('汇报对象', 'Audience')}>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="团队同步">{t('团队同步', 'Team Sync')}</SelectItem>
										<SelectItem value="管理层汇报">{t('管理层汇报', 'Executive Brief')}</SelectItem>
										<SelectItem value="客户方案">{t('客户方案', 'Customer Proposal')}</SelectItem>
									</SelectContent>
								</Select>
							</Field>
						) : null}

						{pluginId === 'pptx-deck' ? (
							<Field
								label={t('页数上限', 'Max Slides')}
								hint={t('支持 3–20 页', 'Supports 3–20 slides')}
							>
								<Input
									type="number"
									aria-label={t('页数上限', 'Max Slides')}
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

						<LayerCard padding="sm">
							<div className="flex flex-wrap items-center gap-basalt-space-xs">
								<Text size="xs" tone="muted">
									{t('申请权限：', 'Permissions:')}
								</Text>
								<Code>meta:read</Code>
								<Code>workspace:read</Code>
								<Code>notes:read</Code>
								<Code>llm:invoke</Code>
								<Code>artifacts:write</Code>
								<Text size="xs" tone="muted">
									{t('· 插件拿不到明文 API Key', '· Plugins never see raw API keys')}
								</Text>
							</div>
						</LayerCard>
					</div>
				) : null}

				{phase === 'running' ? (
					<div className="mt-basalt-layout space-y-basalt-layout">
						<Progress
							aria-label={t('插件进度', 'Plugin progress')}
							value={stepIdx}
							max={steps.length}
						/>
						<ol className="space-y-basalt-space-sm">
							{steps.map((label, index) => {
								const done = index < stepIdx
								const current = index === stepIdx
								return (
									<li
										key={`${label}-${String(index)}`}
										className="flex items-center gap-basalt-space-sm text-basalt-sm"
									>
										<Badge tone={done ? 'success' : current ? 'info' : 'neutral'} dot>
											{done
												? t('完成', 'Done')
												: current
													? t('进行中', 'Running')
													: t('等待', 'Queued')}
										</Badge>
										<span className="font-basalt-mono text-basalt-foreground">{label}</span>
									</li>
								)
							})}
						</ol>
					</div>
				) : null}

				{phase === 'done' && completedRun ? (
					<div className="mt-basalt-layout">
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
						<Button className="shrink-0 whitespace-nowrap" onClick={() => onOpenChange(false)}>
							{t('完成', 'Done')}
						</Button>
					) : (
						<>
							<DialogClose asChild>
								<Button variant="outline" className="shrink-0 whitespace-nowrap">
									{t('取消', 'Cancel')}
								</Button>
							</DialogClose>
							<Button
								loading={phase === 'running'}
								disabled={meetingIds.length === 0}
								className="shrink-0 whitespace-nowrap"
								onClick={() => void handleExecute()}
							>
								{t('运行', 'Run')}
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
