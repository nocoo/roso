import {
	Badge,
	Button,
	Checkbox,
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
	SegmentControl,
	Separator,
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

export type ExportDocumentSectionKey =
	| 'overview'
	| 'analytics'
	| 'entities'
	| 'decisions'
	| 'actions'
	| 'risks'
	| 'chapters'
	| 'emotionHighlights'
	| 'transcript'

export type ExportTranslationLang = 'none' | 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'es'

const ALL_EXPORT_SECTIONS: Record<ExportDocumentSectionKey, boolean> = {
	overview: true,
	analytics: true,
	entities: true,
	decisions: true,
	actions: true,
	risks: true,
	chapters: true,
	emotionHighlights: true,
	transcript: true,
}

const REVIEW_ONLY_SECTIONS: Record<ExportDocumentSectionKey, boolean> = {
	overview: true,
	analytics: true,
	entities: true,
	decisions: true,
	actions: true,
	risks: true,
	chapters: true,
	emotionHighlights: true,
	transcript: false,
}

const TRANSCRIPT_ONLY_SECTIONS: Record<ExportDocumentSectionKey, boolean> = {
	overview: false,
	analytics: false,
	entities: false,
	decisions: false,
	actions: false,
	risks: false,
	chapters: false,
	emotionHighlights: false,
	transcript: true,
}

const EXPORT_SECTION_META: ReadonlyArray<{
	key: ExportDocumentSectionKey
	labelZh: string
	labelEn: string
	hintZh: string
	hintEn: string
}> = [
	{
		key: 'overview',
		labelZh: '会议总览',
		labelEn: 'Overview',
		hintZh: '复盘终版总览结论',
		hintEn: 'Final review overview',
	},
	{
		key: 'analytics',
		labelZh: '发言统计与洞察',
		labelEn: 'Speaker Insights',
		hintZh: '说话人占比、待办进度',
		hintEn: 'Speaker share & action progress',
	},
	{
		key: 'entities',
		labelZh: '人物与名称',
		labelEn: 'People & Terms',
		hintZh: '人名、项目、组织与术语',
		hintEn: 'People, projects & glossary',
	},
	{
		key: 'decisions',
		labelZh: '关键决策',
		labelEn: 'Key Decisions',
		hintZh: '编号结论与共识列表',
		hintEn: 'Numbered conclusions',
	},
	{
		key: 'actions',
		labelZh: '行动项',
		labelEn: 'Action Items',
		hintZh: '勾选状态与责任人',
		hintEn: 'Checklist & @owners',
	},
	{
		key: 'risks',
		labelZh: '风险与待确认',
		labelEn: 'Risks & Open Items',
		hintZh: '遗留风险与后续核实',
		hintEn: 'Blockers & open questions',
	},
	{
		key: 'chapters',
		labelZh: '议程与章节',
		labelEn: 'Chapters & Timeline',
		hintZh: '章节时间线与要点脉络',
		hintEn: 'Chronological chapters',
	},
	{
		key: 'emotionHighlights',
		labelZh: '语气与情绪高光',
		labelEn: 'Vocal Highlights',
		hintZh: '关键情绪与重音时刻',
		hintEn: 'Notable emotion moments',
	},
	{
		key: 'transcript',
		labelZh: '会议逐字稿',
		labelEn: 'Transcript',
		hintZh: '完整发言记录与时间戳',
		hintEn: 'Full speaker transcript',
	},
]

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
			<LayerCard outlined padding={compact ? 'sm' : 'md'} className="space-y-basalt-layout-sm">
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

	const handlePreviewInline = () => {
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
							onClick={handlePreviewInline}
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

function DocumentPreviewPanel({
	htmlPreview,
	markdownPreview,
}: {
	htmlPreview: { title: string; artifactRelPath: string }
	markdownPreview?: { title: string; content: string }
}) {
	const { t } = useI18n()
	const [mode, setMode] = useState<'html' | 'md'>('html')
	const previewUrl = `/api/artifacts/download?path=${encodeURIComponent(htmlPreview.artifactRelPath)}&inline=1`

	return (
		<LayerCard
			padding="md"
			outlined
			className="space-y-basalt-space-md"
			data-testid="doc-preview-card"
		>
			<div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
				<Text size="sm" bold>
					{t('文档预览', 'Document Preview')}
				</Text>
				<div className="flex items-center gap-basalt-space-md">
					{markdownPreview ? (
						<SegmentControl
							aria-label={t('预览视图', 'Preview mode')}
							value={mode}
							onValueChange={(v) => setMode(v as 'html' | 'md')}
							options={[
								{ value: 'html', label: t('版式预览', 'Styled') },
								{ value: 'md', label: 'Markdown' },
							]}
						/>
					) : null}
					<Button
						size="sm"
						variant="outline"
						icon={<ExternalLink />}
						className="shrink-0 whitespace-nowrap"
						onClick={() => window.open(previewUrl, '_blank', 'noopener,noreferrer')}
					>
						{t('新标签页打开', 'Open in Tab')}
					</Button>
				</div>
			</div>

			{mode === 'html' ? (
				<iframe
					title={htmlPreview.title}
					src={previewUrl}
					sandbox="allow-scripts allow-modals"
					className="roso-doc-preview-frame"
					data-testid="doc-preview-iframe"
				/>
			) : markdownPreview ? (
				<div className="-mx-1 max-h-[46vh] overflow-y-auto px-1 py-0.5">
					<MarkdownContent content={markdownPreview.content} />
				</div>
			) : null}
		</LayerCard>
	)
}

export function PluginResultsList({
	results,
	compact,
	showHtmlPreview = false,
	run,
	meetingId,
	whiteboardEnabled = false,
	onOpenViewer,
	notify,
	onReveal,
}: {
	results: PluginResult[]
	compact?: boolean
	showHtmlPreview?: boolean
	run?: PluginRunRecord
	meetingId?: string
	whiteboardEnabled?: boolean
	onOpenViewer?: (args: { runId: string; meetingId: string; title: string }) => void
	notify: (text: string) => void
	onReveal?: (relPath: string) => Promise<{ fullPath: string }>
}) {
	const { t } = useI18n()
	const htmlPreview = showHtmlPreview
		? results.find(
				(r): r is Extract<PluginResult, { kind: 'html-preview' }> => r.kind === 'html-preview',
			)
		: undefined
	const firstMarkdown = htmlPreview
		? results.find((r): r is Extract<PluginResult, { kind: 'markdown' }> => r.kind === 'markdown')
		: undefined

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
				if (res.kind === 'html-preview') {
					if (!showHtmlPreview) return null
					return (
						<DocumentPreviewPanel
							key={`preview-${res.artifactRelPath}`}
							htmlPreview={res}
							markdownPreview={firstMarkdown}
						/>
					)
				}
				if (res.kind === 'markdown') {
					if (htmlPreview && res === firstMarkdown) return null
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
				if (res.kind === 'viewer') {
					const targetMeetingId = meetingId ?? run?.meetingIds[0]
					const previewSrc =
						whiteboardEnabled && run && targetMeetingId && res.previewSvgRelPath
							? `/api/meetings/${encodeURIComponent(targetMeetingId)}/whiteboard/${encodeURIComponent(run.runId)}/preview.svg`
							: null
					return (
						<LayerCard
							key={`viewer-${run?.runId ?? String(idx)}`}
							padding="md"
							outlined
							className="space-y-basalt-space-md"
							data-testid="whiteboard-result-card"
						>
							<div className="flex flex-wrap items-start justify-between gap-basalt-space-md">
								<div className="min-w-0 flex-1 space-y-basalt-space-xs">
									<div className="flex flex-wrap items-center gap-basalt-space-sm">
										<Text bold>{res.title}</Text>
										<Badge tone="neutral">{t('仅本机', 'Local Only')}</Badge>
										{res.stats?.truncated ? (
											<Badge tone="warning">{t('长会截断采样', 'Truncated')}</Badge>
										) : null}
									</div>
									{res.stats ? (
										<Text size="xs" tone="muted">
											{t(
												`${res.stats.topics} 议题 · ${res.stats.speakers} 位发言人 · ${res.stats.viewpoints} 条观点 · ${res.stats.nodes} 个节点`,
												`${res.stats.topics} topics · ${res.stats.speakers} speakers · ${res.stats.viewpoints} viewpoints · ${res.stats.nodes} nodes`,
											)}
										</Text>
									) : null}
								</div>
								{whiteboardEnabled && run && targetMeetingId && onOpenViewer ? (
									<Button
										size="sm"
										data-testid="open-whiteboard-viewer-btn"
										onClick={() =>
											onOpenViewer({
												runId: run.runId,
												meetingId: targetMeetingId,
												title: res.title,
											})
										}
									>
										{t('打开白板', 'Open Whiteboard')}
									</Button>
								) : (
									<Badge tone="neutral">
										{t('请先在设置中启用白板插件', 'Enable whiteboard plugin in Settings')}
									</Badge>
								)}
							</div>
							{previewSrc ? (
								<div className="overflow-hidden rounded-basalt-md border border-basalt-border bg-basalt-surface p-2">
									<img
										src={previewSrc}
										alt={res.title}
										className="h-36 w-full object-contain"
										loading="lazy"
									/>
								</div>
							) : null}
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
	const { isEn, t } = useI18n()
	const [phase, setPhase] = useState<'form' | 'running' | 'done'>('form')
	const [pluginId, setPluginId] = useState<BuiltinPluginId>(defaultPluginId)
	const [audience, setAudience] = useState('客户方案')
	const [pdfStyle, setPdfStyle] = useState('标准纪要')
	const [exportFormat, setExportFormat] = useState<'pdf' | 'html' | 'md' | 'all'>('pdf')
	const [exportPolishMode, setExportPolishMode] = useState<'clean' | 'structured' | 'verbatim'>(
		'clean',
	)
	const [exportIncludeAiSummary, setExportIncludeAiSummary] = useState(true)
	const [exportTranslationLang, setExportTranslationLang] = useState<ExportTranslationLang>('none')
	const [exportIncludeTimestamps, setExportIncludeTimestamps] = useState(true)
	const [exportSections, setExportSections] = useState<Record<ExportDocumentSectionKey, boolean>>(
		() => ({ ...ALL_EXPORT_SECTIONS }),
	)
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
	const isExportDoc = pluginId === 'transcript-export'

	const toggleExportSection = (key: ExportDocumentSectionKey, checked: boolean) => {
		setExportSections((prev) => ({ ...prev, [key]: checked }))
	}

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
								format: exportFormat,
								polishMode: exportPolishMode,
								includeAiSummary: exportIncludeAiSummary,
								translationLang: exportTranslationLang,
								includeTimestamps: exportIncludeTimestamps,
								sections: exportSections,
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
			notify(
				isExportDoc
					? t('文档导出完成', 'Document exported')
					: t(`${pluginId} 执行完成`, `${pluginId} completed`),
			)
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
						? t('导出文档', 'Export Document')
						: t('生成跟进邮件', 'Generate Follow-up Email')
			: t(
					`跨 ${meetingTitles.length} 场会议运行插件`,
					`Run Plugin Across ${meetingTitles.length} Meetings`,
				)

	const description = isExportDoc
		? t(
				'自由组合会议元数据、开头 AI 总结、复盘各模块与逐字稿，以 Rosō 统一视觉版式导出并支持弹窗内预览。',
				'Compose metadata, top AI summary, review modules, and transcript into a Rosō-styled document with in-dialog preview.',
			)
		: t(
				'按插件权限声明裁剪会议上下文后运行，产物保存在工作区 artifacts 目录。',
				'Runs with permission-scoped meeting context. Artifacts are saved under workspace artifacts/.',
			)

	const steps = activeLiveRun?.steps ?? [
		t(`启动插件 ${pluginId}`, `Starting plugin ${pluginId}`),
		t('按权限裁剪会议快照', 'Scoping meeting snapshot by permissions'),
		t('调用 Roso 提炼结构化内容', 'Distilling structured content with Rosō'),
		t('写入产物目录与 result.json', 'Writing artifacts and result.json'),
	]
	const stepIdx = activeLiveRun?.currentStep ?? 1
	const selectedModuleCount = 1 + Object.values(exportSections).filter(Boolean).length

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				size={isExportDoc ? 'xl' : 'lg'}
				className={
					isExportDoc
						? 'flex max-h-[85dvh] flex-col overflow-hidden sm:w-[56rem]'
						: 'flex max-h-[85dvh] flex-col overflow-hidden'
				}
				closeLabel={t('关闭', 'Close')}
			>
				<DialogHeader className="shrink-0">
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>

				<div
					className="-mx-2 mt-basalt-layout-sm min-h-0 flex-1 overflow-y-auto px-2 py-2"
					data-testid="plugin-modal-body"
				>
					{phase === 'form' ? (
						<div className="space-y-basalt-layout">
							<Field label={t('会议范围', 'Scope')}>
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
											<SelectItem value="管理层汇报">
												{t('管理层汇报', 'Executive Brief')}
											</SelectItem>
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
											<SelectItem value="高管一页纸">
												{t('高管一页纸', 'Executive Brief')}
											</SelectItem>
											<SelectItem value="完整复盘">{t('完整复盘', 'Full Review')}</SelectItem>
										</SelectContent>
									</Select>
								</Field>
							) : null}

							{isExportDoc ? (
								<div className="space-y-basalt-layout">
									<div className="grid gap-basalt-layout sm:grid-cols-2">
										<Field label={t('导出格式', 'Export Format')}>
											<Select
												value={exportFormat}
												onValueChange={(v) => setExportFormat(v as 'pdf' | 'html' | 'md' | 'all')}
											>
												<SelectTrigger aria-label={t('导出格式', 'Export Format')}>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="pdf">
														{t('PDF 排版文档 (.pdf)', 'PDF Document (.pdf)')}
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

										<Field
											label={t('逐字稿整理模式', 'Transcript Polish Mode')}
											hint={
												!exportSections.transcript
													? t('已取消勾选逐字稿模块', 'Transcript module is unchecked')
													: undefined
											}
										>
											<Select
												disabled={!exportSections.transcript}
												value={exportPolishMode}
												onValueChange={(v) =>
													setExportPolishMode(v as 'clean' | 'structured' | 'verbatim')
												}
											>
												<SelectTrigger aria-label={t('逐字稿整理模式', 'Transcript Polish Mode')}>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="clean">
														{t('精简顺句（推荐）', 'Editorial Polish (Recommended)')}
													</SelectItem>
													<SelectItem value="structured">
														{t('分节精编（含议题标题）', 'Sectioned & Polished')}
													</SelectItem>
													<SelectItem value="verbatim">
														{t('原貌合并（仅合并断句）', 'Verbatim Merge Only')}
													</SelectItem>
												</SelectContent>
											</Select>
										</Field>
									</div>

									<LayerCard padding="md" outlined className="space-y-basalt-layout-sm">
										<div className="flex items-center justify-between gap-basalt-layout-sm">
											<div className="min-w-0">
												<Text size="sm" bold>
													{t('开头包含 AI 总结', 'Include AI Summary at Top')}
												</Text>
												<Text size="xs" tone="muted">
													{t(
														'在元数据下方自动提炼一段执行摘要与核心要点',
														'Generate a concise executive summary right below metadata',
													)}
												</Text>
											</div>
											<Switch
												aria-label={t('开头包含 AI 总结', 'Include AI Summary at Top')}
												checked={exportIncludeAiSummary}
												onCheckedChange={setExportIncludeAiSummary}
											/>
										</div>

										<Separator />

										<div className="flex flex-col gap-basalt-space-sm sm:flex-row sm:items-center sm:justify-between sm:gap-basalt-layout-sm">
											<div className="min-w-0 flex-1">
												<Text size="sm" bold>
													{t('导出翻译', 'Export Translation')}
												</Text>
												<Text size="xs" tone="muted">
													{t(
														'无论会议是否开启过实时翻译，均可选择目标语言统一生成双语对照导出',
														'Translate exported content into any target language even if live translation was off',
													)}
												</Text>
											</div>
											<div className="w-full shrink-0 sm:w-48">
												<Select
													value={exportTranslationLang}
													onValueChange={(v) =>
														setExportTranslationLang(v as ExportTranslationLang)
													}
												>
													<SelectTrigger
														aria-label={t('导出翻译目标语言', 'Translation Target Language')}
													>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="none">
															{t('不导出翻译', 'No Translation')}
														</SelectItem>
														<SelectItem value="zh">简体中文</SelectItem>
														<SelectItem value="en">English</SelectItem>
														<SelectItem value="ja">日本語</SelectItem>
														<SelectItem value="ko">한국어</SelectItem>
														<SelectItem value="fr">Français</SelectItem>
														<SelectItem value="de">Deutsch</SelectItem>
														<SelectItem value="es">Español</SelectItem>
													</SelectContent>
												</Select>
											</div>
										</div>

										<Separator />

										<div className="flex items-center justify-between gap-basalt-layout-sm">
											<div className="min-w-0">
												<Text size="sm" bold>
													{t('显示时间戳', 'Include Timestamps')}
												</Text>
												<Text size="xs" tone="muted">
													{t(
														'在逐字稿每位发言人旁标注说话起始时间（默认开启）',
														'Show utterance start timestamp beside each speaker (on by default)',
													)}
												</Text>
											</div>
											<Switch
												aria-label={t('显示时间戳', 'Include Timestamps')}
												checked={exportIncludeTimestamps}
												onCheckedChange={setExportIncludeTimestamps}
											/>
										</div>
									</LayerCard>

									<LayerCard
										padding="md"
										outlined
										className="space-y-basalt-layout-sm"
										data-testid="export-modules-card"
									>
										<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
											<div className="flex items-center gap-basalt-space-sm">
												<Text size="sm" bold>
													{t('导出内容模块', 'Document Modules')}
												</Text>
												<Badge tone="neutral" className="font-basalt-mono tabular-nums">
													{t(
														`已选 ${selectedModuleCount}/10`,
														`${selectedModuleCount}/10 selected`,
													)}
												</Badge>
											</div>
											<div className="flex items-center gap-basalt-space-sm">
												<Button
													size="sm"
													variant="ghost"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setExportSections({ ...ALL_EXPORT_SECTIONS })}
												>
													{t('全选', 'All')}
												</Button>
												<Button
													size="sm"
													variant="ghost"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setExportSections({ ...REVIEW_ONLY_SECTIONS })}
												>
													{t('仅复盘', 'Review Only')}
												</Button>
												<Button
													size="sm"
													variant="ghost"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setExportSections({ ...TRANSCRIPT_ONLY_SECTIONS })}
												>
													{t('仅逐字稿', 'Transcript Only')}
												</Button>
											</div>
										</div>

										<div className="grid gap-basalt-space-md sm:grid-cols-2 lg:grid-cols-3">
											<div className="roso-export-module is-selected is-required">
												<Checkbox
													aria-label={t('元数据（必备）', 'Metadata (Required)')}
													checked
													disabled
													className="mt-0.5 shrink-0"
												/>
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-basalt-space-sm">
														<span className="truncate text-basalt-sm font-medium text-basalt-foreground">
															{t('元数据', 'Metadata')}
														</span>
														<Badge tone="info">{t('必备', 'Required')}</Badge>
													</div>
													<Text size="xs" tone="muted" truncate>
														{t(
															'时间、时长、场景、发言人与标签',
															'Date, duration, scene, speakers & tags',
														)}
													</Text>
												</div>
											</div>

											{EXPORT_SECTION_META.map((item) => {
												const checked = exportSections[item.key]
												const label = isEn ? item.labelEn : item.labelZh
												const hint = isEn ? item.hintEn : item.hintZh
												const controlId = `export-mod-${item.key}`
												return (
													<label
														key={item.key}
														htmlFor={controlId}
														className={`roso-export-module ${checked ? 'is-selected' : ''}`}
													>
														<Checkbox
															id={controlId}
															aria-label={label}
															checked={checked}
															className="mt-0.5 shrink-0"
															onCheckedChange={(next) =>
																toggleExportSection(item.key, next === true)
															}
														/>
														<div className="min-w-0 flex-1">
															<span className="block truncate text-basalt-sm font-medium text-basalt-foreground">
																{label}
															</span>
															<Text size="xs" tone="muted" truncate>
																{hint}
															</Text>
														</div>
													</label>
												)
											})}
										</div>
									</LayerCard>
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
									<Code>workspace:read</Code>
									<Code>notes:read</Code>
									{isExportDoc ? <Code>transcript:read</Code> : null}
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
						<div className="space-y-basalt-layout">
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
						<PluginResultsList
							results={completedRun.results}
							compact
							showHtmlPreview
							notify={notify}
							onReveal={onReveal}
						/>
					) : null}
				</div>

				<DialogFooter className="mt-basalt-layout shrink-0 border-t border-basalt-border pt-basalt-space-lg">
					{phase === 'done' ? (
						<>
							{isExportDoc ? (
								<Button
									variant="outline"
									className="shrink-0 whitespace-nowrap"
									onClick={() => setPhase('form')}
								>
									{t('调整选项', 'Adjust Options')}
								</Button>
							) : null}
							<Button className="shrink-0 whitespace-nowrap" onClick={() => onOpenChange(false)}>
								{t('完成', 'Done')}
							</Button>
						</>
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
								{isExportDoc ? t('导出文档', 'Export') : t('运行', 'Run')}
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
