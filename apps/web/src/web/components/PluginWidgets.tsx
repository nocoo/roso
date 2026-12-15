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
	Switch,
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
	ExternalLink,
	FileText,
	FolderOpen,
	Globe,
	Presentation,
} from '@nocoo/basalt/icons'
import { useEffect, useState } from 'react'
import type { PluginResult, PluginRunRecord, PluginScope, PluginSlide } from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import { MarkdownContent } from './MarkdownContent.tsx'

export type BuiltinPluginId = 'pptx-deck' | 'pdf-report' | 'transcript-export' | 'weekly-report'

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
		<div className="space-y-basalt-layout-sm">
			<LayerCard outlined padding={compact ? 'md' : 'lg'} className="space-y-basalt-layout-sm">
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
				<h3 className="text-basalt-lg font-semibold leading-snug text-basalt-foreground">
					{slide.title}
				</h3>
				<ul className="list-disc space-y-basalt-space-md pl-5 text-basalt-base leading-relaxed text-basalt-foreground">
					{slide.bullets.map((bullet, idx) => (
						<li key={`${bullet}-${String(idx)}`}>{bullet}</li>
					))}
				</ul>
			</LayerCard>

			<div className="flex flex-wrap gap-basalt-space-md">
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
				<LayerCard padding="md" outlined className="space-y-basalt-space-sm">
					<Text size="xs" tone="muted" bold>
						{t('演讲备注', 'Speaker Notes')}
					</Text>
					<Text size="sm" className="leading-relaxed">
						{slide.notes}
					</Text>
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
	kind: 'pptx' | 'pdf' | 'html' | 'md'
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

	const handlePreviewPdf = () => {
		window.open(
			`/api/artifacts/download?path=${encodeURIComponent(artifactRelPath)}&inline=1`,
			'_blank',
			'noopener,noreferrer',
		)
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

	const accentClass =
		kind === 'pptx'
			? 'is-amber'
			: kind === 'pdf'
				? 'is-rose'
				: kind === 'html'
					? 'is-emerald'
					: 'is-indigo'

	return (
		<LayerCard padding="md" outlined>
			<div className="flex flex-wrap items-center justify-between gap-basalt-layout-sm">
				<div className="flex min-w-0 flex-1 items-center gap-basalt-layout-sm">
					<span className={`roso-file-icon ${accentClass}`} aria-hidden="true">
						{kind === 'pptx' ? (
							<Presentation className="size-basalt-icon-lg shrink-0" />
						) : kind === 'html' ? (
							<Globe className="size-basalt-icon-lg shrink-0" />
						) : (
							<FileText className="size-basalt-icon-lg shrink-0" />
						)}
					</span>
					<div className="min-w-0 flex-1 space-y-basalt-space-xs">
						<Text size="md" bold truncate>
							{name}
						</Text>
						<Text variant="mono" size="xs" tone="muted" className="break-all">
							{size} · {artifactRelPath}
						</Text>
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-basalt-space-md">
					{kind === 'pdf' || kind === 'html' ? (
						<Button
							size="icon-sm"
							variant="outline"
							icon={<ExternalLink />}
							aria-label={
								kind === 'html'
									? t('浏览器预览网页', 'Preview HTML in browser')
									: t('浏览器预览 PDF', 'Preview PDF in browser')
							}
							title={
								kind === 'html'
									? t('浏览器预览网页', 'Preview HTML in browser')
									: t('浏览器预览 PDF', 'Preview PDF in browser')
							}
							onClick={handlePreviewPdf}
						/>
					) : null}
					<Button
						size="icon-sm"
						variant="outline"
						icon={<FolderOpen />}
						aria-label={t('定位本地文件', 'Reveal local file')}
						title={t('定位本地文件', 'Reveal local file')}
						onClick={() => void handleReveal()}
					/>
					<Button
						size="icon-sm"
						variant="outline"
						icon={<Download />}
						aria-label={t('下载', 'Download')}
						title={t('下载', 'Download')}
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
		<div className="space-y-basalt-layout-sm">
			{results.map((res, idx) => {
				if (res.kind === 'slides') {
					return (
						<SlidesPreview key={`slides-${String(idx)}`} slides={res.slides} compact={compact} />
					)
				}
				if (res.kind === 'file') {
					const lowerName = res.fileName.toLowerCase()
					const kind = lowerName.endsWith('.pptx')
						? 'pptx'
						: lowerName.endsWith('.pdf')
							? 'pdf'
							: lowerName.endsWith('.html') || lowerName.endsWith('.htm')
								? 'html'
								: 'md'
					return (
						<FileCard
							key={`file-${res.artifactRelPath}`}
							name={res.fileName}
							size={formatBytes(res.sizeBytes)}
							artifactRelPath={res.artifactRelPath}
							kind={kind}
							notify={notify}
							onReveal={onReveal}
						/>
					)
				}
				if (res.kind === 'markdown') {
					return (
						<LayerCard
							key={`md-${String(idx)}`}
							padding="md"
							outlined
							className="space-y-basalt-space-md"
						>
							<h4 className="text-basalt-sm font-semibold text-basalt-muted-foreground">
								{res.title}
							</h4>
							<MarkdownContent content={res.content} />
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
	defaultPluginId?: BuiltinPluginId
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
	const [pluginId, setPluginId] = useState<BuiltinPluginId>(defaultPluginId)
	const [audience, setAudience] = useState('客户方案')
	const [pdfStyle, setPdfStyle] = useState('标准纪要')
	const [transcriptFormat, setTranscriptFormat] = useState<'pdf' | 'html' | 'md' | 'all'>('pdf')
	const [transcriptPolishMode, setTranscriptPolishMode] = useState<
		'clean' | 'structured' | 'verbatim'
	>('clean')
	const [transcriptIncludeTimestamps, setTranscriptIncludeTimestamps] = useState(true)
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
				: pluginId === 'pdf-report'
					? scope === 'meeting'
						? 'generate-meeting-pdf'
						: 'generate-multi-pdf'
					: pluginId === 'transcript-export'
						? 'export-transcript'
						: scope === 'meeting'
							? 'follow-up-email'
							: 'weekly-digest'

		const inputs =
			pluginId === 'pptx-deck'
				? scope === 'meeting'
					? { audience, maxSlides }
					: { deckTitle, maxSlides }
				: pluginId === 'pdf-report'
					? scope === 'meeting'
						? { style: pdfStyle }
						: { reportTitle: deckTitle, style: pdfStyle }
					: pluginId === 'transcript-export'
						? {
								format: transcriptFormat,
								polishMode: transcriptPolishMode,
								includeTimestamps: transcriptIncludeTimestamps,
							}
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
				: pluginId === 'pdf-report'
					? t('生成本场 PDF 报告', 'Generate Meeting PDF Report')
					: pluginId === 'transcript-export'
						? t('整理并导出逐字稿', 'Polish & Export Transcript')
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
							<div className="flex flex-wrap gap-basalt-space-md">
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
									onValueChange={(v) => setPluginId(v as BuiltinPluginId)}
								>
									<Radio.Item value="pptx-deck">
										{t('PPTX 演示文稿生成器 · 合并汇报', 'PPTX Deck Generator · Combined Report')}
									</Radio.Item>
									<Radio.Item value="pdf-report">
										{t('PDF 会议报告生成器 · 排版归档', 'PDF Report Generator · Print Ready')}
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

						{pluginId === 'pdf-report' ? (
							<Field label={t('报告版式', 'Report Layout')}>
								<Select value={pdfStyle} onValueChange={setPdfStyle}>
									<SelectTrigger aria-label={t('报告版式', 'Report Layout')}>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="标准纪要">{t('标准纪要', 'Standard Minutes')}</SelectItem>
										<SelectItem value="高管一页纸">{t('高管一页纸', 'Executive Brief')}</SelectItem>
										<SelectItem value="完整复盘">{t('完整复盘', 'Full Review')}</SelectItem>
									</SelectContent>
								</Select>
							</Field>
						) : null}

						{pluginId === 'transcript-export' ? (
							<div className="space-y-basalt-layout">
								<Field label={t('导出格式', 'Export Format')}>
									<Select
										value={transcriptFormat}
										onValueChange={(v) => setTranscriptFormat(v as 'pdf' | 'html' | 'md' | 'all')}
									>
										<SelectTrigger aria-label={t('导出格式', 'Export Format')}>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="pdf">
												{t('PDF 出版版式 (.pdf)', 'Editorial PDF (.pdf)')}
											</SelectItem>
											<SelectItem value="html">
												{t('单页 HTML (.html)', 'Single-Page HTML (.html)')}
											</SelectItem>
											<SelectItem value="md">
												{t('Markdown 文档 (.md)', 'Markdown (.md)')}
											</SelectItem>
											<SelectItem value="all">
												{t('全部导出 (PDF + HTML + MD)', 'All Formats (PDF + HTML + MD)')}
											</SelectItem>
										</SelectContent>
									</Select>
								</Field>
								<Field label={t('整理方式', 'Polish Mode')}>
									<Select
										value={transcriptPolishMode}
										onValueChange={(v) =>
											setTranscriptPolishMode(v as 'clean' | 'structured' | 'verbatim')
										}
									>
										<SelectTrigger aria-label={t('整理方式', 'Polish Mode')}>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="clean">
												{t('顺句去口癖（推荐）', 'Clean Fillers & Smooth (Recommended)')}
											</SelectItem>
											<SelectItem value="structured">
												{t('分节精编（含议题标题）', 'Topic Sections & Polish')}
											</SelectItem>
											<SelectItem value="verbatim">
												{t('原貌整理（仅合并断句）', 'Verbatim Merge Only')}
											</SelectItem>
										</SelectContent>
									</Select>
								</Field>
								<div className="flex items-center justify-between gap-basalt-layout-sm pt-basalt-space-xs">
									<div className="min-w-0">
										<Text size="sm" bold>
											{t('显示时间戳', 'Include Timestamps')}
										</Text>
										<Text size="xs" tone="muted">
											{t(
												'在每位发言人旁标注说话起始时间',
												'Show utterance start timestamp beside each speaker',
											)}
										</Text>
									</div>
									<Switch
										aria-label={t('显示时间戳', 'Include Timestamps')}
										checked={transcriptIncludeTimestamps}
										onCheckedChange={setTranscriptIncludeTimestamps}
									/>
								</div>
							</div>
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
							<div className="flex flex-wrap items-center gap-basalt-space-md">
								<Text size="xs" tone="muted">
									{t('申请权限：', 'Permissions:')}
								</Text>
								<Code>meta:read</Code>
								{pluginId === 'transcript-export' ? (
									<Code>transcript:read</Code>
								) : (
									<>
										<Code>workspace:read</Code>
										<Code>notes:read</Code>
									</>
								)}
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
						<ol className="space-y-basalt-space-md">
							{steps.map((label, index) => {
								const done = index < stepIdx
								const current = index === stepIdx
								return (
									<li
										key={`${label}-${String(index)}`}
										className="flex items-center gap-basalt-space-lg text-basalt-sm"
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
