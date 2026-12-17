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
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Input,
	LayerCard,
	SegmentControl,
	Spinner,
	Text,
	Textarea,
	toast,
} from '@nocoo/basalt'
import { ConfirmDialog } from '@nocoo/basalt/components/confirm-dialog'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { TAG_COLORS as BASALT_TAG_COLORS } from '@nocoo/basalt/components/tag-badge'
import { Toggle } from '@nocoo/basalt/components/toggle'
import {
	ArrowRight,
	Check,
	ChevronDown,
	ChevronRight,
	Clock,
	Cloud,
	CloudOff,
	CloudUpload,
	Copy,
	Download,
	ListChecks,
	MessageSquare,
	MoreHorizontal,
	Pencil,
	Pin,
	PinOff,
	Plus,
	RotateCcw,
	Search,
	Send,
	SlidersHorizontal,
	Sparkles,
	Trash2,
	Wrench,
	X,
} from '@nocoo/basalt/icons'
import { useEffect, useMemo, useRef, useState } from 'react'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import {
	MEETING_SCENES,
	type MeetingScene,
	type MeetingSeries,
	type MeetingSummary,
	type ReasoningEffort,
	type StatsRange,
	type VaultAiCitation,
	type VaultAiMessage,
	type VaultAiMode,
	type VaultAiScope,
	type VaultAiThreadDetail,
	type VaultAiThreadSummary,
	type WorkspaceTag,
} from '../../shared/types.ts'
import { MarkdownContent } from '../components/MarkdownContent.tsx'
import { useI18n } from '../i18n.tsx'
import {
	buildVaultAiStarterPrompts,
	EMPTY_VAULT_AI_SCOPE,
	exportVaultAiThreadToMarkdown,
	filterMeetingsByScope,
	formatVaultAiScopeSummary,
	getVaultAiModeLabel,
	getVaultAiRangeLabel,
	isVaultAiScopeFiltered,
	sortAndFilterVaultAiThreads,
} from '../viewmodels/vaultAiState.ts'

function formatThreadTime(iso: string, locale: 'zh' | 'en'): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	const now = new Date()
	const sameDay =
		d.getFullYear() === now.getFullYear() &&
		d.getMonth() === now.getMonth() &&
		d.getDate() === now.getDate()
	if (sameDay) {
		return d.toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', {
			hour: '2-digit',
			minute: '2-digit',
		})
	}
	return d.toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN', {
		month: '2-digit',
		day: '2-digit',
	})
}

function formatLatency(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return ''
	if (ms < 1000) return `${ms}ms`
	return `${(ms / 1000).toFixed(1)}s`
}

export function VaultAiView({
	threads,
	activeThread,
	meetings,
	tags,
	series,
	cloudSyncConnected,
	onSelectThread,
	onCreateThread,
	onUpdateThread,
	onDeleteThread,
	onSendMessage,
	onRegenerateMessage,
	onOpenCitation,
	notify,
}: {
	threads: VaultAiThreadSummary[]
	activeThread: VaultAiThreadDetail | null
	meetings: MeetingSummary[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	cloudSyncConnected: boolean
	onSelectThread: (threadId: string | null) => Promise<VaultAiThreadDetail | null>
	onCreateThread: (input?: {
		title?: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}) => Promise<VaultAiThreadDetail>
	onUpdateThread: (
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	) => Promise<VaultAiThreadDetail>
	onDeleteThread: (threadId: string) => Promise<void>
	onSendMessage: (input: {
		threadId?: string | null
		question: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}) => Promise<{
		thread: VaultAiThreadDetail
		userMessage: VaultAiMessage
		assistantMessage: VaultAiMessage
	}>
	onRegenerateMessage: (
		threadId: string,
		options?: {
			messageId?: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	) => Promise<{ thread: VaultAiThreadDetail; assistantMessage: VaultAiMessage }>
	onOpenCitation: (citation: VaultAiCitation) => void
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const [threadQuery, setThreadQuery] = useState('')
	const [draftMode, setDraftMode] = useState<VaultAiMode>('qa')
	const [draftEffort, setDraftEffort] = useState<ReasoningEffort>('medium')
	const [draftScope, setDraftScope] = useState<VaultAiScope>(EMPTY_VAULT_AI_SCOPE)
	const [scopeExpanded, setScopeExpanded] = useState(false)
	const [meetingPickerOpen, setMeetingPickerOpen] = useState(false)
	const [meetingPickerQuery, setMeetingPickerQuery] = useState('')
	const [questionDraft, setQuestionDraft] = useState('')
	const [pendingQuestion, setPendingQuestion] = useState<string | null>(null)
	const [sending, setSending] = useState(false)
	const [copiedId, setCopiedId] = useState<string | null>(null)
	const [expandedTraceIds, setExpandedTraceIds] = useState<Record<string, boolean>>({})
	const [renamingThread, setRenamingThread] = useState<VaultAiThreadSummary | null>(null)
	const [renameDraft, setRenameDraft] = useState('')
	const [deletingThread, setDeletingThread] = useState<VaultAiThreadSummary | null>(null)
	const scrollBottomRef = useRef<HTMLDivElement>(null)

	// Sync local controls whenever user switches active thread
	useEffect(() => {
		if (!activeThread) return
		setDraftMode(activeThread.mode)
		setDraftEffort(activeThread.reasoningEffort)
		setDraftScope(activeThread.scope)
		if (isVaultAiScopeFiltered(activeThread.scope)) {
			setScopeExpanded(true)
		}
	}, [activeThread?.id, activeThread?.mode, activeThread?.reasoningEffort, activeThread?.scope])

	const messages = activeThread?.messages ?? []

	useEffect(() => {
		scrollBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
	}, [messages.length, pendingQuestion])

	const filteredThreads = useMemo(
		() => sortAndFilterVaultAiThreads(threads, threadQuery),
		[threads, threadQuery],
	)
	const pinnedThreads = useMemo(() => filteredThreads.filter((th) => th.pinned), [filteredThreads])
	const recentThreads = useMemo(() => filteredThreads.filter((th) => !th.pinned), [filteredThreads])

	const scopedMeetings = useMemo(
		() => filterMeetingsByScope(meetings, draftScope),
		[meetings, draftScope],
	)
	const scopeFiltered = isVaultAiScopeFiltered(draftScope)
	const scopeSummary = useMemo(
		() => formatVaultAiScopeSummary(draftScope, { tags, series }, locale),
		[draftScope, tags, series, locale],
	)
	const starterPrompts = useMemo(
		() => buildVaultAiStarterPrompts(draftMode, locale),
		[draftMode, locale],
	)

	const pickerMeetings = useMemo(() => {
		const q = meetingPickerQuery.trim().toLowerCase()
		if (!q) return meetings
		return meetings.filter(
			(m) =>
				m.title.toLowerCase().includes(q) ||
				m.scene.toLowerCase().includes(q) ||
				(m.seriesName ?? '').toLowerCase().includes(q),
		)
	}, [meetings, meetingPickerQuery])

	const persistThreadControls = async (patch: {
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: VaultAiScope
	}) => {
		if (!activeThread) return
		try {
			await onUpdateThread(activeThread.id, patch)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('更新对话设置失败', 'Failed to update thread'),
			)
		}
	}

	const handleModeChange = (nextMode: VaultAiMode) => {
		setDraftMode(nextMode)
		void persistThreadControls({ mode: nextMode })
	}

	const handleEffortChange = (nextEffort: ReasoningEffort) => {
		setDraftEffort(nextEffort)
		void persistThreadControls({ reasoningEffort: nextEffort })
	}

	const handleScopeChange = (nextScope: VaultAiScope) => {
		setDraftScope(nextScope)
		void persistThreadControls({ scope: nextScope })
	}

	const handleNewThread = async () => {
		setQuestionDraft('')
		setDraftMode('qa')
		setDraftEffort('medium')
		setDraftScope(EMPTY_VAULT_AI_SCOPE)
		setScopeExpanded(false)
		try {
			await onCreateThread({
				mode: 'qa',
				reasoningEffort: 'medium',
				scope: EMPTY_VAULT_AI_SCOPE,
			})
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('创建对话失败', 'Failed to create chat'))
		}
	}

	const submitQuestion = async (rawText: string, modeOverride?: VaultAiMode) => {
		const clean = rawText.trim()
		if (!clean || sending) return
		const effectiveMode = modeOverride ?? draftMode
		if (modeOverride && modeOverride !== draftMode) {
			setDraftMode(modeOverride)
		}
		setSending(true)
		setPendingQuestion(clean)
		setQuestionDraft('')
		try {
			await onSendMessage({
				threadId: activeThread?.id ?? null,
				question: clean,
				mode: effectiveMode,
				reasoningEffort: draftEffort,
				scope: draftScope,
			})
		} catch (err) {
			setQuestionDraft(clean)
			toast.danger(
				err instanceof Error
					? err.message
					: t('知识库 AI 回复失败，请检查模型配置', 'Vault AI failed to respond'),
			)
		} finally {
			setSending(false)
			setPendingQuestion(null)
		}
	}

	const handleRegenerate = async (messageId?: string) => {
		if (!activeThread || sending) return
		setSending(true)
		try {
			await onRegenerateMessage(activeThread.id, {
				messageId,
				mode: draftMode,
				reasoningEffort: draftEffort,
				scope: draftScope,
			})
			notify(t('已重新生成回答', 'Response regenerated'))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('重新生成失败', 'Failed to regenerate response'),
			)
		} finally {
			setSending(false)
		}
	}

	const handleCopyMarkdown = async (id: string, content: string) => {
		try {
			await navigator.clipboard.writeText(content)
			setCopiedId(id)
			notify(t('已复制到剪贴板', 'Copied to clipboard'))
			window.setTimeout(() => {
				setCopiedId((cur) => (cur === id ? null : cur))
			}, 1600)
		} catch {
			toast.danger(t('复制失败', 'Failed to copy'))
		}
	}

	const handleExportThread = () => {
		if (!activeThread || activeThread.messages.length === 0) return
		const md = exportVaultAiThreadToMarkdown(activeThread, locale)
		const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
		const url = URL.createObjectURL(blob)
		const a = document.createElement('a')
		const safeName =
			activeThread.title
				.replace(/[/\\?%*:|"<>]/g, '-')
				.replace(/\s+/g, '-')
				.slice(0, 48) || 'vault-ai-chat'
		a.href = url
		a.download = `${safeName}.md`
		document.body.appendChild(a)
		a.click()
		a.remove()
		URL.revokeObjectURL(url)
		notify(t('已导出对话 Markdown', 'Exported conversation Markdown'))
	}

	const handleConfirmRename = async () => {
		if (!renamingThread) return
		const clean = renameDraft.trim()
		if (!clean) return
		try {
			await onUpdateThread(renamingThread.id, { title: clean })
			notify(t('已更新对话标题', 'Conversation renamed'))
			setRenamingThread(null)
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('重命名失败', 'Rename failed'))
		}
	}

	const handleConfirmDelete = async () => {
		if (!deletingThread) return
		try {
			await onDeleteThread(deletingThread.id)
			notify(t('已删除对话记录', 'Conversation deleted'))
			setDeletingThread(null)
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('删除失败', 'Delete failed'))
		}
	}

	const renderSyncStatusBadge = (status: VaultAiThreadSummary['syncStatus']) => {
		if (!cloudSyncConnected) {
			return (
				<Badge tone="neutral">
					<CloudOff className="size-basalt-icon-xs" />
					{t('本地保存', 'Local')}
				</Badge>
			)
		}
		if (status === 'synced') {
			return (
				<Badge tone="success">
					<Cloud className="size-basalt-icon-xs" />
					{t('已同步', 'Synced')}
				</Badge>
			)
		}
		return (
			<Badge tone="warning">
				<CloudUpload className="size-basalt-icon-xs" />
				{t('待同步', 'Pending')}
			</Badge>
		)
	}

	const renderThreadRow = (th: VaultAiThreadSummary) => {
		const isActive = activeThread?.id === th.id
		return (
			<div
				key={th.id}
				data-testid="vault-ai-thread-item"
				data-active={isActive ? 'true' : 'false'}
				className={`group flex items-start gap-basalt-space-xs rounded-basalt-md border px-basalt-space-sm py-basalt-space-sm transition-colors ${
					isActive
						? 'border-basalt-link/45 bg-basalt-accent/70'
						: 'border-transparent hover:border-basalt-border/70 hover:bg-basalt-accent/40'
				}`}
			>
				<button
					type="button"
					className="min-w-0 flex-1 text-left focus-visible:outline-none"
					onClick={() => void onSelectThread(th.id)}
				>
					<div className="flex items-center gap-1.5">
						{th.pinned ? (
							<Pin className="size-3 shrink-0 text-basalt-link" aria-hidden="true" />
						) : (
							<MessageSquare
								className={`size-3 shrink-0 ${isActive ? 'text-basalt-link' : 'text-basalt-muted-foreground'}`}
								aria-hidden="true"
							/>
						)}
						<span
							className={`truncate text-basalt-sm font-medium ${
								isActive ? 'text-basalt-foreground' : 'text-basalt-foreground/90'
							}`}
							title={th.title}
						>
							{th.title}
						</span>
					</div>
					{th.lastMessagePreview ? (
						<p className="mt-1 line-clamp-1 text-basalt-xs text-basalt-muted-foreground">
							{th.lastMessagePreview}
						</p>
					) : null}
					<div className="mt-1.5 flex items-center gap-2 text-[11px] text-basalt-muted-foreground">
						<span>{getVaultAiModeLabel(th.mode, locale)}</span>
						<span aria-hidden="true">·</span>
						<span className="tabular-nums">
							{t(`${th.messageCount} 条`, `${th.messageCount} msgs`)}
						</span>
						<span aria-hidden="true">·</span>
						<span className="tabular-nums">{formatThreadTime(th.updatedAt, locale)}</span>
						{cloudSyncConnected ? (
							<span
								className={`ml-auto inline-block size-1.5 shrink-0 rounded-full ${
									th.syncStatus === 'synced' ? 'bg-basalt-success' : 'bg-basalt-warning'
								}`}
								title={
									th.syncStatus === 'synced'
										? t('已同步到云端', 'Synced')
										: t('待同步', 'Pending sync')
								}
							/>
						) : null}
					</div>
				</button>

				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							size="icon-sm"
							variant="ghost"
							icon={<MoreHorizontal />}
							aria-label={t('对话操作', 'Thread actions')}
							className="size-7 shrink-0 opacity-70 group-hover:opacity-100"
						/>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						<DropdownMenuItem
							onSelect={() => {
								void onUpdateThread(th.id, { pinned: !th.pinned }).then(() => {
									notify(
										th.pinned
											? t('已取消置顶', 'Unpinned conversation')
											: t('已置顶对话', 'Pinned conversation'),
									)
								})
							}}
						>
							{th.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
							{th.pinned ? t('取消置顶', 'Unpin') : t('置顶对话', 'Pin')}
						</DropdownMenuItem>
						<DropdownMenuItem
							onSelect={() => {
								setRenamingThread(th)
								setRenameDraft(th.title)
							}}
						>
							<Pencil className="size-4" />
							{t('重命名', 'Rename')}
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							onSelect={() => setDeletingThread(th)}
							className="text-basalt-danger focus:text-basalt-danger"
						>
							<Trash2 className="size-4" />
							{t('删除对话', 'Delete')}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		)
	}

	return (
		<div className="roso-view-split" data-testid="vault-ai-view">
			<PageHeader
				title={t('知识库 AI', 'Vault AI')}
				description={t(
					`跨会议深度检索与综合分析 · 当前范围覆盖 ${scopedMeetings.length} / ${meetings.length} 场会议 · 历史对话自动保存与同步`,
					`Agentic cross-meeting intelligence · ${scopedMeetings.length} / ${meetings.length} meetings in scope · History persisted & synced`,
				)}
				actions={
					<div className="flex flex-wrap items-center gap-basalt-space-sm">
						{activeThread ? renderSyncStatusBadge(activeThread.syncStatus) : null}
						{activeThread && activeThread.messages.length > 0 ? (
							<Button
								variant="outline"
								icon={<Download />}
								className="shrink-0 whitespace-nowrap"
								onClick={handleExportThread}
							>
								{t('导出 Markdown', 'Export MD')}
							</Button>
						) : null}
						<Button
							icon={<Plus />}
							data-testid="vault-ai-new-thread"
							className="shrink-0 whitespace-nowrap"
							onClick={() => void handleNewThread()}
						>
							{t('新建对话', 'New Chat')}
						</Button>
					</div>
				}
			/>

			<div className="flex min-h-0 flex-1 flex-col gap-basalt-layout-md lg:flex-row">
				{/* Left History Rail */}
				<LayerCard className="flex max-h-60 shrink-0 flex-col lg:max-h-none lg:w-72">
					<LayerCard.Header className="flex items-center justify-between gap-basalt-space-sm py-basalt-space-sm">
						<div className="flex items-center gap-1.5">
							<Text size="sm" className="font-semibold">
								{t('历史对话', 'History')}
							</Text>
							<Badge tone="neutral">{threads.length}</Badge>
						</div>
						<Button
							size="icon-sm"
							variant="ghost"
							icon={<Plus />}
							aria-label={t('新建对话', 'New Chat')}
							onClick={() => void handleNewThread()}
						/>
					</LayerCard.Header>
					<div className="border-b border-basalt-border/70 px-basalt-space-sm pb-basalt-space-sm">
						<div className="relative">
							<Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-basalt-muted-foreground" />
							<Input
								value={threadQuery}
								onChange={(e) => setThreadQuery(e.target.value)}
								placeholder={t('搜索历史对话…', 'Search chats…')}
								className="pl-8 pr-7"
								aria-label={t('搜索历史对话', 'Search chats')}
							/>
							{threadQuery ? (
								<button
									type="button"
									aria-label={t('清空搜索', 'Clear search')}
									className="absolute right-2 top-1/2 -translate-y-1/2 text-basalt-muted-foreground hover:text-basalt-foreground"
									onClick={() => setThreadQuery('')}
								>
									<X className="size-3.5" />
								</button>
							) : null}
						</div>
					</div>
					<div className="min-h-0 flex-1 overflow-y-auto p-basalt-space-sm">
						{filteredThreads.length === 0 ? (
							<div className="py-8 text-center">
								<Text size="sm" tone="muted">
									{threads.length === 0
										? t(
												'暂无历史对话，右侧提问即自动保存',
												'No saved chats yet. Ask a question to begin.',
											)
										: t('无匹配的对话记录', 'No matching chats')}
								</Text>
							</div>
						) : (
							<div className="space-y-basalt-space-md">
								{pinnedThreads.length > 0 ? (
									<div className="space-y-1">
										<div className="px-1 text-[11px] font-medium text-basalt-muted-foreground">
											{t('置顶对话', 'Pinned')}
										</div>
										{pinnedThreads.map(renderThreadRow)}
									</div>
								) : null}
								{recentThreads.length > 0 ? (
									<div className="space-y-1">
										{pinnedThreads.length > 0 ? (
											<div className="px-1 text-[11px] font-medium text-basalt-muted-foreground">
												{t('最近对话', 'Recent')}
											</div>
										) : null}
										{recentThreads.map(renderThreadRow)}
									</div>
								) : null}
							</div>
						)}
					</div>
				</LayerCard>

				{/* Right Main Workspace */}
				<div className="flex min-h-0 min-w-0 flex-1 flex-col gap-basalt-space-md">
					{/* Mode & Scope Bar */}
					<LayerCard className="shrink-0">
						<LayerCard.Body className="space-y-basalt-space-sm py-basalt-space-sm">
							<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
								<SegmentControl
									aria-label={t('分析模式', 'Analysis mode')}
									data-testid="vault-ai-mode-control"
									value={draftMode}
									onValueChange={(v) => handleModeChange(v as VaultAiMode)}
									options={[
										{ value: 'qa', label: t('综合问答', 'Q&A') },
										{ value: 'compare', label: t('跨会对比', 'Compare') },
										{ value: 'actions', label: t('待办追踪', 'Actions') },
										{ value: 'timeline', label: t('演进脉络', 'Timeline') },
									]}
								/>

								<div className="flex flex-wrap items-center gap-basalt-space-sm">
									<Select
										value={draftEffort}
										onValueChange={(v) => handleEffortChange(v as ReasoningEffort)}
									>
										<SelectTrigger
											className="h-8 w-auto min-w-[7.5rem] text-basalt-xs"
											aria-label={t('推理深度', 'Reasoning effort')}
										>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="low">{t('快速推理', 'Fast (Low)')}</SelectItem>
											<SelectItem value="medium">{t('均衡推理', 'Balanced (Med)')}</SelectItem>
											<SelectItem value="high">{t('深度推理', 'Deep (High)')}</SelectItem>
										</SelectContent>
									</Select>

									<Button
										size="sm"
										variant={scopeExpanded || scopeFiltered ? 'secondary' : 'outline'}
										icon={<SlidersHorizontal />}
										data-testid="vault-ai-scope-toggle"
										className="shrink-0 whitespace-nowrap"
										onClick={() => setScopeExpanded((prev) => !prev)}
									>
										{t('检索范围', 'Scope')}
										<Badge
											tone={
												scopedMeetings.length === 0 ? 'danger' : scopeFiltered ? 'info' : 'neutral'
											}
											className="ml-1"
										>
											{scopedMeetings.length}/{meetings.length}
										</Badge>
									</Button>
								</div>
							</div>

							{scopeExpanded ? (
								<div
									data-testid="vault-ai-scope-panel"
									className="space-y-basalt-space-sm border-t border-basalt-border/70 pt-basalt-space-sm"
								>
									<div className="flex flex-wrap items-center gap-basalt-space-sm">
										<Select
											value={draftScope.range}
											onValueChange={(v) =>
												handleScopeChange({ ...draftScope, range: v as StatsRange })
											}
										>
											<SelectTrigger
												className="h-8 w-auto min-w-[7rem] text-basalt-xs"
												aria-label={t('时间范围', 'Time range')}
											>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="all">{getVaultAiRangeLabel('all', locale)}</SelectItem>
												<SelectItem value="7d">{getVaultAiRangeLabel('7d', locale)}</SelectItem>
												<SelectItem value="30d">{getVaultAiRangeLabel('30d', locale)}</SelectItem>
												<SelectItem value="90d">{getVaultAiRangeLabel('90d', locale)}</SelectItem>
											</SelectContent>
										</Select>

										<Select
											value={draftScope.scene ?? '__all__'}
											onValueChange={(v) =>
												handleScopeChange({
													...draftScope,
													scene: v === '__all__' ? null : (v as MeetingScene),
												})
											}
										>
											<SelectTrigger
												className="h-8 w-auto min-w-[7.5rem] text-basalt-xs"
												aria-label={t('按场景筛选', 'Filter by scene')}
											>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="__all__">{t('全部场景', 'All scenes')}</SelectItem>
												{MEETING_SCENES.map((sc) => (
													<SelectItem key={sc} value={sc}>
														{getSceneLabel(sc, locale)}
													</SelectItem>
												))}
											</SelectContent>
										</Select>

										{series.length > 0 ? (
											<Select
												value={draftScope.seriesId ?? '__all__'}
												onValueChange={(v) =>
													handleScopeChange({
														...draftScope,
														seriesId: v === '__all__' ? null : v,
													})
												}
											>
												<SelectTrigger
													className="h-8 w-auto min-w-[8rem] text-basalt-xs"
													aria-label={t('按系列筛选', 'Filter by series')}
												>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="__all__">{t('全部系列', 'All series')}</SelectItem>
													{series.map((s) => (
														<SelectItem key={s.id} value={s.id}>
															{s.name}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										) : null}

										<Button
											size="sm"
											variant={draftScope.meetingIds.length > 0 ? 'secondary' : 'outline'}
											icon={<ListChecks />}
											data-testid="vault-ai-pick-meetings-btn"
											className="shrink-0 whitespace-nowrap"
											onClick={() => setMeetingPickerOpen(true)}
										>
											{draftScope.meetingIds.length > 0
												? t(
														`已指定 ${draftScope.meetingIds.length} 场会议`,
														`${draftScope.meetingIds.length} meetings picked`,
													)
												: t('指定会议', 'Pick Meetings')}
										</Button>

										{scopeFiltered ? (
											<Button
												size="sm"
												variant="ghost"
												icon={<X />}
												onClick={() => handleScopeChange(EMPTY_VAULT_AI_SCOPE)}
											>
												{t('重置范围', 'Reset')}
											</Button>
										) : null}
									</div>

									{tags.length > 0 ? (
										<div className="flex flex-wrap items-center gap-1.5">
											<span className="text-basalt-xs text-basalt-muted-foreground">
												{t('标签：', 'Tags:')}
											</span>
											{tags.map((tag) => {
												const active = draftScope.tagIds.includes(tag.id)
												return (
													<Toggle
														key={tag.id}
														variant="outline"
														pressed={active}
														className="h-7 gap-1.5 px-2 text-basalt-xs"
														onPressedChange={() => {
															const nextTagIds = active
																? draftScope.tagIds.filter((id) => id !== tag.id)
																: [...draftScope.tagIds, tag.id]
															handleScopeChange({ ...draftScope, tagIds: nextTagIds })
														}}
													>
														<span
															aria-hidden="true"
															className={`size-2 shrink-0 rounded-full border ${BASALT_TAG_COLORS[tag.color].className}`}
														/>
														{tag.name}
													</Toggle>
												)
											})}
										</div>
									) : null}
								</div>
							) : null}
						</LayerCard.Body>
					</LayerCard>

					{/* Scrollable Conversation Area */}
					<LayerCard className="flex min-h-0 flex-1 flex-col">
						{activeThread ? (
							<LayerCard.Header className="flex items-center justify-between gap-basalt-space-sm py-basalt-space-sm">
								<div className="flex min-w-0 items-center gap-basalt-space-sm">
									<Sparkles className="size-4 shrink-0 text-basalt-link" aria-hidden="true" />
									<span className="truncate text-basalt-sm font-semibold text-basalt-foreground">
										{activeThread.title}
									</span>
									<Badge tone="neutral" className="hidden shrink-0 sm:inline-flex">
										{scopeSummary}
									</Badge>
								</div>
								<div className="flex shrink-0 items-center gap-1">
									<Button
										size="icon-sm"
										variant="ghost"
										icon={activeThread.pinned ? <Pin className="text-basalt-link" /> : <Pin />}
										aria-label={activeThread.pinned ? t('取消置顶', 'Unpin') : t('置顶对话', 'Pin')}
										onClick={() =>
											void onUpdateThread(activeThread.id, { pinned: !activeThread.pinned })
										}
									/>
									<Button
										size="icon-sm"
										variant="ghost"
										icon={<Pencil />}
										aria-label={t('重命名对话', 'Rename chat')}
										onClick={() => {
											setRenamingThread(activeThread)
											setRenameDraft(activeThread.title)
										}}
									/>
								</div>
							</LayerCard.Header>
						) : null}

						<div className="min-h-0 flex-1 overflow-y-auto px-basalt-card-px py-basalt-card-py">
							{messages.length === 0 && !pendingQuestion ? (
								<div className="mx-auto flex max-w-3xl flex-col items-center justify-center py-6">
									<div className="mb-3 flex size-11 items-center justify-center rounded-basalt-lg border border-basalt-link/30 bg-basalt-link/10 text-basalt-link">
										<Sparkles className="size-5" />
									</div>
									<h2 className="text-center text-basalt-lg font-semibold text-basalt-foreground">
										{t('跨会议知识库 AI 分析师', 'Cross-Meeting Vault AI Analyst')}
									</h2>
									<Text size="sm" tone="muted" className="mt-1.5 max-w-xl text-center">
										{meetings.length === 0
											? t(
													'知识库目前还没有会议记录。录制或导入会议后，即可在此跨会议检索、对比与追踪行动项。',
													'Your vault has no meetings yet. Record a meeting to unlock cross-meeting synthesis and tracking.',
												)
											: t(
													`已就绪 · 当前范围覆盖 ${scopedMeetings.length} 场会议。支持多轮追问、自动调用工具查证逐字稿原话，所有问答与引用自动落盘并同步。`,
													`Ready across ${scopedMeetings.length} scoped meetings. Multi-turn Q&A with live tool retrieval, verbatim quote jumps, persistence, and sync.`,
												)}
									</Text>

									{meetings.length > 0 ? (
										<div className="mt-6 grid w-full grid-cols-1 gap-basalt-space-sm sm:grid-cols-2">
											{starterPrompts.map((item) => (
												<button
													key={item.id}
													type="button"
													data-testid="vault-ai-starter-card"
													disabled={sending || scopedMeetings.length === 0}
													onClick={() => void submitQuestion(item.prompt, item.mode)}
													className="group flex flex-col items-start rounded-basalt-lg border border-basalt-border/80 bg-basalt-surface/40 p-basalt-space-md text-left transition-colors hover:border-basalt-link/50 hover:bg-basalt-accent/40 disabled:cursor-not-allowed disabled:opacity-50"
												>
													<div className="flex w-full items-center justify-between gap-2">
														<span className="text-basalt-sm font-medium text-basalt-foreground group-hover:text-basalt-link">
															{item.title}
														</span>
														<ArrowRight className="size-3.5 shrink-0 text-basalt-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-basalt-link" />
													</div>
													<span className="mt-1 text-basalt-xs text-basalt-muted-foreground">
														{item.description}
													</span>
												</button>
											))}
										</div>
									) : null}
								</div>
							) : (
								<div className="mx-auto max-w-4xl space-y-basalt-layout-md">
									{messages.map((msg) => {
										if (msg.role === 'user') {
											return (
												<div
													key={msg.id}
													className="flex justify-end"
													data-testid="vault-ai-user-message"
												>
													<div className="max-w-[85%] rounded-basalt-lg border border-basalt-link/30 bg-basalt-accent/70 px-basalt-space-md py-basalt-space-sm">
														<div className="mb-1 flex items-center justify-end gap-2 text-[11px] text-basalt-muted-foreground">
															<span>{getVaultAiModeLabel(msg.mode, locale)}</span>
															<span aria-hidden="true">·</span>
															<span className="tabular-nums">
																{formatThreadTime(msg.createdAt, locale)}
															</span>
														</div>
														<div className="whitespace-pre-wrap text-basalt-sm text-basalt-foreground">
															{msg.content}
														</div>
													</div>
												</div>
											)
										}

										const traceOpen = Boolean(expandedTraceIds[msg.id])
										return (
											<div
												key={msg.id}
												data-testid="vault-ai-assistant-message"
												className="space-y-basalt-space-md rounded-basalt-lg border border-basalt-border/80 bg-basalt-surface/40 p-basalt-space-md"
											>
												<div className="flex flex-wrap items-center justify-between gap-2 border-b border-basalt-border/60 pb-basalt-space-xs">
													<div className="flex flex-wrap items-center gap-2">
														<span className="inline-flex items-center gap-1.5 text-basalt-xs font-semibold text-basalt-link">
															<Sparkles className="size-3.5" aria-hidden="true" />
															{t('Rosō 知识库 AI', 'Rosō Vault AI')}
														</span>
														<Badge tone="neutral">{getVaultAiModeLabel(msg.mode, locale)}</Badge>
														{msg.scopeMeetingCount > 0 ? (
															<span className="text-basalt-xs text-basalt-muted-foreground">
																{t(
																	`覆盖 ${msg.scopeMeetingCount} 场会议`,
																	`${msg.scopeMeetingCount} meetings`,
																)}
															</span>
														) : null}
													</div>
													<div className="flex items-center gap-2 text-[11px] text-basalt-muted-foreground tabular-nums">
														{msg.model ? (
															<span className="hidden sm:inline">{msg.model}</span>
														) : null}
														{msg.latencyMs > 0 ? <span>{formatLatency(msg.latencyMs)}</span> : null}
														{msg.inputTokens + msg.outputTokens > 0 ? (
															<span>{`${msg.inputTokens + msg.outputTokens} tok`}</span>
														) : null}
													</div>
												</div>

												{msg.toolTrace.length > 0 ? (
													<div className="rounded-basalt-md border border-basalt-border/70 bg-basalt-card/60 px-basalt-space-sm py-1.5">
														<button
															type="button"
															data-testid="vault-ai-trace-toggle"
															className="flex w-full items-center gap-1.5 text-left text-basalt-xs text-basalt-muted-foreground hover:text-basalt-foreground"
															onClick={() =>
																setExpandedTraceIds((prev) => ({
																	...prev,
																	[msg.id]: !prev[msg.id],
																}))
															}
														>
															{traceOpen ? (
																<ChevronDown className="size-3.5 shrink-0" />
															) : (
																<ChevronRight className="size-3.5 shrink-0" />
															)}
															<Wrench className="size-3 shrink-0 text-basalt-link" />
															<span>
																{t(
																	`已执行 ${msg.toolTrace.length} 步知识库查证`,
																	`${msg.toolTrace.length} retrieval step(s)`,
																)}
															</span>
														</button>
														{traceOpen ? (
															<ul className="mt-1.5 space-y-1 border-t border-basalt-border/50 pt-1.5 text-basalt-xs text-basalt-muted-foreground">
																{msg.toolTrace.map((step, idx) => (
																	<li
																		key={`${msg.id}-step-${idx}`}
																		className="flex items-center gap-1.5"
																	>
																		<span className="font-basalt-mono text-[11px] text-basalt-link">
																			{idx + 1}.
																		</span>
																		<span>{step.summary}</span>
																	</li>
																))}
															</ul>
														) : null}
													</div>
												) : null}

												<div data-testid="vault-ai-answer">
													<MarkdownContent content={msg.content} />
												</div>

												{msg.citations.length > 0 ? (
													<div className="space-y-1.5 border-t border-basalt-border/60 pt-basalt-space-sm">
														<div className="text-[11px] font-medium text-basalt-muted-foreground">
															{t(
																`引用来源（${msg.citations.length} 场会议 · 点击直达复盘）`,
																`Cited Sources (${msg.citations.length} meetings · click to open Review)`,
															)}
														</div>
														<div className="flex flex-wrap gap-1.5">
															{msg.citations.map((c) => (
																<button
																	key={`${msg.id}-${c.meetingId}`}
																	type="button"
																	data-testid="vault-ai-citation-btn"
																	onClick={() => onOpenCitation(c)}
																	className="inline-flex max-w-full items-center gap-1.5 rounded-basalt-md border border-basalt-border bg-basalt-card px-2.5 py-1 text-left text-basalt-xs text-basalt-foreground transition-colors hover:border-basalt-link/60 hover:text-basalt-link"
																	title={c.excerpt || c.title}
																>
																	<span className="truncate font-medium max-w-[16rem]">
																		{c.title}
																	</span>
																	<span className="shrink-0 font-basalt-mono text-[11px] text-basalt-muted-foreground">
																		{c.createdAt.slice(5, 10)}
																	</span>
																	{c.turnAt ? (
																		<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-basalt-link/12 px-1 py-0.5 font-basalt-mono text-[10px] text-basalt-link">
																			<Clock className="size-2.5" />
																			{c.turnAt}
																		</span>
																	) : null}
																</button>
															))}
														</div>
													</div>
												) : null}

												<div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
													<Button
														size="sm"
														variant="ghost"
														icon={copiedId === msg.id ? <Check /> : <Copy />}
														onClick={() => void handleCopyMarkdown(msg.id, msg.content)}
													>
														{copiedId === msg.id ? t('已复制', 'Copied') : t('复制', 'Copy')}
													</Button>
													<Button
														size="sm"
														variant="ghost"
														icon={<RotateCcw />}
														disabled={sending}
														data-testid="vault-ai-regenerate-btn"
														onClick={() => void handleRegenerate(msg.id)}
													>
														{t('重新生成', 'Regenerate')}
													</Button>
												</div>
											</div>
										)
									})}

									{sending ? (
										<div className="space-y-basalt-space-md">
											{pendingQuestion &&
											!messages.some((m) => m.role === 'user' && m.content === pendingQuestion) ? (
												<div className="flex justify-end">
													<div className="max-w-[85%] rounded-basalt-lg border border-basalt-link/30 bg-basalt-accent/70 px-basalt-space-md py-basalt-space-sm">
														<div className="whitespace-pre-wrap text-basalt-sm text-basalt-foreground">
															{pendingQuestion}
														</div>
													</div>
												</div>
											) : null}
											<div className="flex items-center gap-basalt-space-sm rounded-basalt-lg border border-basalt-border/80 bg-basalt-surface/40 p-basalt-space-md">
												<Spinner size="sm" />
												<Text size="sm" tone="muted">
													{t(
														`AI 正在跨 ${scopedMeetings.length} 场会议检索纪要、待办与逐字稿原话…`,
														`Searching notes, actions, and transcripts across ${scopedMeetings.length} meetings…`,
													)}
												</Text>
											</div>
										</div>
									) : null}

									<div ref={scrollBottomRef} />
								</div>
							)}
						</div>
					</LayerCard>

					{/* Sticky Composer */}
					<LayerCard className="shrink-0">
						<LayerCard.Body className="space-y-basalt-space-xs py-basalt-space-sm">
							<div className="flex items-end gap-basalt-space-sm">
								<Textarea
									rows={2}
									value={questionDraft}
									onChange={(e) => setQuestionDraft(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
											e.preventDefault()
											void submitQuestion(questionDraft)
										}
									}}
									data-testid="vault-ai-composer"
									aria-label={t('向知识库 AI 提问', 'Ask Vault AI')}
									placeholder={
										draftMode === 'compare'
											? t(
													'输入想跨会议对比的主题、方案或指标…（Enter 发送，Shift+Enter 换行）',
													'Ask to compare proposals, decisions, or metrics across meetings… (Enter to send)',
												)
											: draftMode === 'actions'
												? t(
														'输入想追踪的负责人、项目待办或决议核查…（Enter 发送）',
														'Ask to audit open actions, owners, or binding decisions… (Enter to send)',
													)
												: draftMode === 'timeline'
													? t(
															'输入想追溯演进脉络的议题、项目或风险…（Enter 发送）',
															'Ask to trace how a topic, project, or risk evolved over time… (Enter to send)',
														)
													: t(
															'向跨会议知识库提问，支持多轮追问与原话查证…（Enter 发送，Shift+Enter 换行）',
															'Ask anything across your meeting vault… (Enter to send, Shift+Enter for newline)',
														)
									}
									disabled={sending || meetings.length === 0}
									className="min-h-[3.25rem] flex-1 resize-none"
								/>
								<Button
									icon={<Send />}
									loading={sending}
									disabled={sending || !questionDraft.trim() || meetings.length === 0}
									data-testid="vault-ai-send-btn"
									className="shrink-0 whitespace-nowrap"
									onClick={() => void submitQuestion(questionDraft)}
								>
									{t('发送', 'Send')}
								</Button>
							</div>
							<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-basalt-muted-foreground">
								<span>
									{t(
										`范围：${scopeSummary}（${scopedMeetings.length} 场）`,
										`Scope: ${scopeSummary} (${scopedMeetings.length} meetings)`,
									)}
								</span>
								<span>
									{t('支持多轮上下文追问 · 历史自动保存', 'Multi-turn memory · Auto-saved')}
								</span>
							</div>
						</LayerCard.Body>
					</LayerCard>
				</div>
			</div>

			{/* Pick Specific Meetings Dialog */}
			<Dialog open={meetingPickerOpen} onOpenChange={setMeetingPickerOpen}>
				<DialogContent className="flex max-h-[80vh] max-w-xl flex-col">
					<DialogHeader>
						<DialogTitle>{t('指定分析会议范围', 'Pick Meetings for Scope')}</DialogTitle>
						<DialogDescription>
							{t(
								'勾选具体会议后，AI 将严格只在已选会议内检索与回答；不勾选则按上方筛选条件覆盖全部会议。',
								'Select specific meetings to restrict Vault AI strictly to them. Leave empty to search all matching meetings.',
							)}
						</DialogDescription>
					</DialogHeader>
					<div className="relative">
						<Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-basalt-muted-foreground" />
						<Input
							value={meetingPickerQuery}
							onChange={(e) => setMeetingPickerQuery(e.target.value)}
							placeholder={t(
								'按标题、场景或系列筛选会议…',
								'Filter meetings by title, scene, or series…',
							)}
							className="pl-9"
						/>
					</div>
					<div className="min-h-0 flex-1 overflow-y-auto rounded-basalt-md border border-basalt-border/70 p-basalt-space-xs">
						{pickerMeetings.length === 0 ? (
							<Empty
								title={t('没有匹配的会议', 'No matching meetings')}
								description={t('换一个关键词试试', 'Try a different keyword')}
							/>
						) : (
							<div className="space-y-1">
								{pickerMeetings.map((m) => {
									const checked = draftScope.meetingIds.includes(m.id)
									const toggleMeeting = () => {
										const nextIds = checked
											? draftScope.meetingIds.filter((id) => id !== m.id)
											: [...draftScope.meetingIds, m.id]
										handleScopeChange({ ...draftScope, meetingIds: nextIds })
									}
									return (
										<div
											key={m.id}
											className="flex items-center gap-basalt-space-sm rounded-basalt-sm px-2 py-1.5 hover:bg-basalt-accent/50"
										>
											<Checkbox
												aria-label={t(`选择 ${m.title}`, `Select ${m.title}`)}
												checked={checked}
												onCheckedChange={toggleMeeting}
											/>
											<button
												type="button"
												onClick={toggleMeeting}
												className="min-w-0 flex-1 text-left focus-visible:outline-none"
											>
												<div className="truncate text-basalt-sm font-medium text-basalt-foreground">
													{m.title}
												</div>
												<div className="flex items-center gap-2 text-[11px] text-basalt-muted-foreground">
													<span>{m.createdAt.slice(0, 10)}</span>
													<span>·</span>
													<span>{getSceneLabel(m.scene, locale)}</span>
													{m.seriesName ? (
														<>
															<span>·</span>
															<span className="truncate">{m.seriesName}</span>
														</>
													) : null}
												</div>
											</button>
										</div>
									)
								})}
							</div>
						)}
					</div>
					<DialogFooter className="flex items-center justify-between sm:justify-between">
						<Button
							size="sm"
							variant="ghost"
							disabled={draftScope.meetingIds.length === 0}
							onClick={() => handleScopeChange({ ...draftScope, meetingIds: [] })}
						>
							{t('清空已选', 'Clear selection')}
						</Button>
						<DialogClose asChild>
							<Button>{t('完成', 'Done')}</Button>
						</DialogClose>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* Rename Thread Dialog */}
			<Dialog
				open={Boolean(renamingThread)}
				onOpenChange={(open) => {
					if (!open) setRenamingThread(null)
				}}
			>
				<DialogContent className="max-w-md">
					<DialogHeader>
						<DialogTitle>{t('重命名对话', 'Rename Conversation')}</DialogTitle>
						<DialogDescription>
							{t('输入一个便于检索的对话名称。', 'Enter a clear title for this Vault AI thread.')}
						</DialogDescription>
					</DialogHeader>
					<Input
						value={renameDraft}
						onChange={(e) => setRenameDraft(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
								e.preventDefault()
								void handleConfirmRename()
							}
						}}
						aria-label={t('对话标题', 'Conversation title')}
					/>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="outline">{t('取消', 'Cancel')}</Button>
						</DialogClose>
						<Button disabled={!renameDraft.trim()} onClick={() => void handleConfirmRename()}>
							{t('保存', 'Save')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* Delete Confirmation */}
			<ConfirmDialog
				open={Boolean(deletingThread)}
				onOpenChange={(open) => {
					if (!open) setDeletingThread(null)
				}}
				title={t('删除对话记录？', 'Delete conversation?')}
				description={t(
					`将永久删除「${deletingThread?.title ?? ''}」及其全部消息与引用记录（如已开启云端同步也会同步删除）。`,
					`This permanently deletes "${deletingThread?.title ?? ''}" and all its messages (and syncs deletion if Cloud Sync is enabled).`,
				)}
				confirmLabel={t('删除', 'Delete')}
				cancelLabel={t('取消', 'Cancel')}
				variant="destructive"
				onConfirm={() => void handleConfirmDelete()}
			/>
		</div>
	)
}
