import {
	Badge,
	Button,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Separator,
	Spinner,
	Text,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from '@nocoo/basalt'
import {
	Activity,
	AudioLines,
	Bot,
	ChevronRight,
	FileText,
	Languages,
	Scissors,
	Sparkles,
	Users,
} from '@nocoo/basalt/icons'
import { useMemo, useState } from 'react'
import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	AiTelemetryStatus,
	AudioIntelHealth,
	MeetingSummary,
	PublicAppSettings,
	SubsystemHealth,
} from '../../shared/types.ts'
import { type MeetingSessionState, summarizeSystemMonitor } from '../viewmodels/sessionState.ts'

type FilterKind = 'all' | AiTelemetryKind

const CATEGORY_META: Record<
	AiTelemetryKind,
	{ label: string; shortLabel: string; icon: typeof Scissors }
> = {
	jev: { label: 'Jev 分段', shortLabel: 'Jev', icon: Scissors },
	diarization: { label: '说话人分离', shortLabel: '分离', icon: Users },
	audio_jev: { label: 'Audio-Jev', shortLabel: '声学', icon: AudioLines },
	workspace: { label: 'Workspace', shortLabel: '梳理', icon: Sparkles },
	translation: { label: '翻译', shortLabel: '翻译', icon: Languages },
	stt: { label: 'STT', shortLabel: 'STT', icon: AudioLines },
	notes: { label: '纪要', shortLabel: '纪要', icon: FileText },
	copilot: { label: 'Copilot', shortLabel: '问答', icon: Bot },
}

const FILTER_ORDER: readonly FilterKind[] = [
	'all',
	'jev',
	'diarization',
	'audio_jev',
	'workspace',
	'translation',
	'stt',
	'notes',
	'copilot',
]

function healthDotClass(status: SubsystemHealth): string {
	switch (status) {
		case 'ok':
			return 'ok'
		case 'busy':
			return 'busy'
		case 'error':
			return 'error'
		default:
			return 'idle'
	}
}

function statusBadgeMeta(status: AiTelemetryStatus): {
	tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
	text: string
} {
	switch (status) {
		case 'running':
			return { tone: 'info', text: '进行中' }
		case 'wait':
			return { tone: 'warning', text: '暂不分段' }
		case 'split':
			return { tone: 'success', text: '确认分段' }
		case 'fallback':
			return { tone: 'danger', text: '兜底分段' }
		case 'error':
			return { tone: 'danger', text: '异常' }
		default:
			return { tone: 'success', text: '完成' }
	}
}

function formatTelemetryClock(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

export function SystemMonitorPanel({
	collapsed,
	meetings,
	settings,
	helperReachable,
	audioIntelHealth = null,
	daemonError,
	telemetry,
	aiStatus,
}: {
	collapsed: boolean
	meetings: readonly MeetingSummary[]
	settings: PublicAppSettings | null
	helperReachable: boolean
	audioIntelHealth?: AudioIntelHealth | null
	daemonError: string | null
	telemetry: readonly AiTelemetryEntry[]
	aiStatus: MeetingSessionState['aiStatus']
}) {
	const [open, setOpen] = useState(false)
	const [filter, setFilter] = useState<FilterKind>('all')

	const summary = useMemo(
		() =>
			summarizeSystemMonitor({
				meetings,
				settings,
				helperReachable,
				audioIntelHealth,
				daemonError,
				telemetry,
				aiStatus,
			}),
		[meetings, settings, helperReachable, audioIntelHealth, daemonError, telemetry, aiStatus],
	)

	const filteredEntries = useMemo(
		() => (filter === 'all' ? telemetry : telemetry.filter((entry) => entry.kind === filter)),
		[telemetry, filter],
	)

	const topLedState: SubsystemHealth =
		summary.subsystems.daemon.status === 'error' ? 'error' : summary.anyBusy ? 'busy' : 'ok'

	const jevStats = summary.categoryStats.jev

	return (
		<Popover open={open} onOpenChange={setOpen}>
			{collapsed ? (
				<div className="flex flex-col items-center pt-basalt-space-sm">
					<Tooltip delayDuration={0}>
						<TooltipTrigger asChild>
							<PopoverTrigger asChild>
								<Button
									variant="ghost"
									size="icon"
									aria-label={
										daemonError
											? '系统监控 · Daemon 异常'
											: `系统监控 · ${summary.subsystems.daemon.label}`
									}
									className="relative"
								>
									<Activity className="size-basalt-icon" />
									<span
										aria-hidden="true"
										className={`roso-monitor-led roso-monitor-led-float ${healthDotClass(
											summary.hasError ? 'error' : summary.anyBusy ? 'busy' : 'ok',
										)}`}
									/>
								</Button>
							</PopoverTrigger>
						</TooltipTrigger>
						<TooltipContent side="right">
							{`${summary.subsystems.daemon.label} · Helper ${summary.subsystems.helper.label} · Sidecar ${summary.subsystems.audioIntel.label} · Jev ${summary.subsystems.jev.label}`}
						</TooltipContent>
					</Tooltip>
				</div>
			) : (
				<PopoverTrigger asChild>
					<button
						type="button"
						aria-label="系统与 AI 监控面板"
						className="roso-monitor-dock basalt-focus mt-basalt-space-sm w-full text-left"
					>
						<div className="flex items-center justify-between gap-basalt-space-xs">
							<span className="inline-flex min-w-0 items-center gap-1.5">
								<span
									aria-hidden="true"
									className={`roso-monitor-led shrink-0 ${healthDotClass(topLedState)}`}
								/>
								<span className="truncate text-basalt-xs font-medium text-basalt-foreground">
									{summary.subsystems.daemon.label}
								</span>
							</span>
							<span className="inline-flex shrink-0 items-center gap-1">
								{summary.anyBusy ? (
									<Badge tone="info" variant="soft">
										<Spinner size="sm" />
										处理中
									</Badge>
								) : telemetry.length > 0 ? (
									<Badge tone="neutral" variant="soft" className="font-basalt-mono tabular-nums">
										{telemetry.length}
									</Badge>
								) : (
									<span className="font-basalt-mono text-[11px] text-basalt-muted-foreground">
										SQLite
									</span>
								)}
								<ChevronRight className="size-3.5 text-basalt-muted-foreground" />
							</span>
						</div>

						<div className="roso-monitor-grid">
							<div className="roso-monitor-cell">
								<span className="inline-flex items-center gap-1 text-basalt-muted-foreground">
									<span
										aria-hidden="true"
										className={`roso-monitor-dot ${healthDotClass(summary.subsystems.helper.status)}`}
									/>
									Helper
								</span>
								<span className="truncate font-basalt-mono tabular-nums text-basalt-foreground">
									{summary.subsystems.helper.label}
								</span>
							</div>

							<div className="roso-monitor-cell">
								<span className="inline-flex items-center gap-1 text-basalt-muted-foreground">
									<span
										aria-hidden="true"
										className={`roso-monitor-dot ${healthDotClass(summary.subsystems.stt.status)}`}
									/>
									STT
								</span>
								<span className="truncate font-basalt-mono tabular-nums text-basalt-foreground">
									{summary.subsystems.stt.label}
								</span>
							</div>

							<div className="roso-monitor-cell">
								<span className="inline-flex items-center gap-1 text-basalt-muted-foreground">
									<span
										aria-hidden="true"
										className={`roso-monitor-dot ${healthDotClass(summary.subsystems.llm.status)}`}
									/>
									LLM
								</span>
								<span className="truncate font-basalt-mono tabular-nums text-basalt-foreground">
									{summary.subsystems.llm.label}
								</span>
							</div>

							<div className="roso-monitor-cell">
								<span className="inline-flex items-center gap-1 text-basalt-muted-foreground">
									<span
										aria-hidden="true"
										className={`roso-monitor-dot ${healthDotClass(summary.subsystems.jev.status)}`}
									/>
									Jev
								</span>
								<span className="truncate font-basalt-mono tabular-nums text-basalt-foreground">
									{summary.subsystems.jev.label}
								</span>
							</div>

							<div className="roso-monitor-cell col-span-2 border-t border-basalt-border/50 pt-1">
								<span className="inline-flex items-center gap-1 text-basalt-muted-foreground">
									<span
										aria-hidden="true"
										className={`roso-monitor-dot ${healthDotClass(summary.subsystems.audioIntel.status)}`}
									/>
									Sidecar
								</span>
								<span className="truncate font-basalt-mono tabular-nums text-basalt-foreground">
									{summary.subsystems.audioIntel.status === 'ok' ||
									summary.subsystems.audioIntel.status === 'busy'
										? `${summary.subsystems.audioIntel.label} · ${summary.subsystems.audioIntel.meta}`
										: summary.subsystems.audioIntel.label}
								</span>
							</div>
						</div>

						<div className="roso-monitor-ticker">
							{summary.latestEntry ? (
								<>
									{(() => {
										const CategoryIcon = CATEGORY_META[summary.latestEntry.kind].icon
										return <CategoryIcon className="size-3 shrink-0 text-basalt-primary" />
									})()}
									<span className="min-w-0 flex-1 truncate text-[11px] text-basalt-foreground">
										{summary.latestEntry.label}
									</span>
									{typeof summary.latestEntry.latencyMs === 'number' ? (
										<span className="shrink-0 font-basalt-mono text-[11px] text-basalt-muted-foreground tabular-nums">
											{summary.latestEntry.latencyMs}ms
										</span>
									) : null}
								</>
							) : (
								<>
									<Activity className="size-3 shrink-0 text-basalt-muted-foreground" />
									<span className="min-w-0 flex-1 truncate text-[11px] text-basalt-muted-foreground">
										等待 AI 请求 · 点击查看详情
									</span>
								</>
							)}
						</div>
					</button>
				</PopoverTrigger>
			)}

			<PopoverContent side="right" align="end" sideOffset={10} className="w-[360px] p-0">
				<div className="space-y-basalt-space-md p-basalt-space-lg">
					<div className="flex items-start justify-between gap-basalt-space-sm">
						<div className="min-w-0">
							<Text size="sm" className="font-semibold">
								系统与 AI 实时监控
							</Text>
							<Text size="xs" tone="muted" variant="mono" className="truncate">
								Daemon SQLite · Helper {summary.subsystems.helper.meta}
							</Text>
						</div>
						<Badge
							tone={summary.hasError ? 'danger' : summary.activeSessions > 0 ? 'info' : 'success'}
							dot
						>
							{summary.hasError
								? '存在异常'
								: summary.activeSessions > 0
									? `${summary.activeSessions} 场录制中`
									: '全链路正常'}
						</Badge>
					</div>

					<div className="grid grid-cols-2 gap-basalt-space-sm">
						{(
							[
								{ key: 'helper', title: 'Helper 音频', node: summary.subsystems.helper },
								{ key: 'stt', title: 'STT 引擎', node: summary.subsystems.stt },
								{ key: 'llm', title: 'LLM 编排', node: summary.subsystems.llm },
								{ key: 'jev', title: 'Jev 分段模型', node: summary.subsystems.jev },
								{ key: 'audioIntel', title: '本地音频智能', node: summary.subsystems.audioIntel },
							] as const
						).map((item) => (
							<div
								key={item.key}
								className={`roso-monitor-subcard ${item.key === 'audioIntel' ? 'col-span-2' : ''}`}
							>
								<div className="flex items-center justify-between gap-1">
									<span className="inline-flex items-center gap-1.5 text-[11px] text-basalt-muted-foreground">
										<span
											aria-hidden="true"
											className={`roso-monitor-dot ${healthDotClass(item.node.status)}`}
										/>
										{item.title}
									</span>
									<span className="font-basalt-mono text-[11px] text-basalt-muted-foreground">
										{item.node.meta}
									</span>
								</div>
								<div className="truncate pt-0.5 text-basalt-xs font-medium text-basalt-foreground">
									{item.node.label}
								</div>
							</div>
						))}
					</div>

					<Separator />

					<div className="space-y-basalt-space-sm">
						<div className="flex flex-wrap gap-1">
							{FILTER_ORDER.map((kind) => {
								const count = kind === 'all' ? telemetry.length : summary.categoryStats[kind].total
								const label = kind === 'all' ? '全部' : CATEGORY_META[kind].shortLabel
								const active = filter === kind
								return (
									<Button
										key={kind}
										size="sm"
										variant={active ? 'secondary' : 'ghost'}
										className="h-6 px-2 text-[11px]"
										onClick={() => setFilter(kind)}
									>
										{count > 0 ? `${label} ${count}` : label}
									</Button>
								)
							})}
						</div>

						{(filter === 'all' || filter === 'jev') && jevStats.total > 0 ? (
							<div className="flex flex-wrap items-center gap-1.5 rounded-basalt-md bg-basalt-muted/40 px-2.5 py-1.5 text-[11px]">
								<Scissors className="size-3 shrink-0 text-basalt-primary" />
								<span className="font-medium text-basalt-foreground">Jev 决策分布</span>
								<Badge tone="success">确认分段 {jevStats.split}</Badge>
								<Badge tone="warning">暂不分段 {jevStats.wait}</Badge>
								{jevStats.fallback > 0 ? (
									<Badge tone="danger">兜底 {jevStats.fallback}</Badge>
								) : null}
							</div>
						) : null}

						<div className="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
							{filteredEntries.length === 0 ? (
								<div className="rounded-basalt-md border border-dashed border-basalt-border/80 px-3 py-5 text-center text-basalt-xs text-basalt-muted-foreground">
									暂无该分类的 AI 请求记录，开始录制或对话后实时刷新。
								</div>
							) : (
								filteredEntries.map((entry) => {
									const CategoryIcon = CATEGORY_META[entry.kind].icon
									const badge = statusBadgeMeta(entry.status)
									return (
										<div key={entry.id} className="roso-monitor-row">
											<div className="flex items-center justify-between gap-2">
												<span className="inline-flex min-w-0 items-center gap-1.5">
													<CategoryIcon className="size-3.5 shrink-0 text-basalt-muted-foreground" />
													<span className="truncate text-basalt-xs font-medium text-basalt-foreground">
														{entry.label}
													</span>
												</span>
												<Badge tone={badge.tone} className="shrink-0">
													{entry.status === 'running' ? <Spinner size="sm" /> : null}
													{badge.text}
												</Badge>
											</div>
											<div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-basalt-muted-foreground">
												<span className="min-w-0 truncate">
													{entry.detail || entry.model || CATEGORY_META[entry.kind].label}
												</span>
												<span className="shrink-0 font-basalt-mono tabular-nums">
													{typeof entry.latencyMs === 'number' ? `${entry.latencyMs}ms · ` : ''}
													{formatTelemetryClock(entry.at)}
												</span>
											</div>
										</div>
									)
								})
							)}
						</div>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}
