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
	Cpu,
	FileText,
	Headphones,
	Languages,
	Mic,
	MicOff,
	Scissors,
	Sparkles,
	Users,
	Volume2,
	VolumeX,
} from '@nocoo/basalt/icons'
import { memo, useMemo, useState } from 'react'
import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	AiTelemetryStatus,
	AudioIntelHealth,
	MeetingSummary,
	PublicAppSettings,
	RecordingMode,
	SubsystemHealth,
	UiLocale,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import { type MeetingSessionState, summarizeSystemMonitor } from '../viewmodels/sessionState.ts'
import { AudioLevelMeter, recordingModeShortLabel } from './ui.tsx'

type FilterKind = 'all' | AiTelemetryKind

const CATEGORY_META: Record<
	AiTelemetryKind,
	{
		label: string
		labelEn: string
		shortLabel: string
		shortLabelEn: string
		icon: typeof Scissors
	}
> = {
	atd: {
		label: 'ATD 分段',
		labelEn: 'ATD Split',
		shortLabel: 'ATD',
		shortLabelEn: 'ATD',
		icon: Scissors,
	},
	diarization: {
		label: '说话人分离',
		labelEn: 'Diarization',
		shortLabel: '分离',
		shortLabelEn: 'Diar',
		icon: Users,
	},
	audio_jev: {
		label: 'Audio-Jev',
		labelEn: 'Audio-Jev',
		shortLabel: '声学',
		shortLabelEn: 'Tone',
		icon: AudioLines,
	},
	workspace: {
		label: 'Workspace',
		labelEn: 'Workspace',
		shortLabel: '梳理',
		shortLabelEn: 'Sync',
		icon: Sparkles,
	},
	translation: {
		label: '翻译',
		labelEn: 'Translation',
		shortLabel: '翻译',
		shortLabelEn: 'Trans',
		icon: Languages,
	},
	live_translate: {
		label: '语音同传',
		labelEn: 'Live Interpret',
		shortLabel: '同传',
		shortLabelEn: 'Live',
		icon: Headphones,
	},
	stt: { label: 'STT', labelEn: 'STT', shortLabel: 'STT', shortLabelEn: 'STT', icon: AudioLines },
	notes: {
		label: '纪要',
		labelEn: 'Notes',
		shortLabel: '纪要',
		shortLabelEn: 'Notes',
		icon: FileText,
	},
	copilot: {
		label: 'Rosō AI',
		labelEn: 'Rosō AI',
		shortLabel: '问答',
		shortLabelEn: 'Chat',
		icon: Bot,
	},
}

const FILTER_ORDER: readonly FilterKind[] = [
	'all',
	'atd',
	'diarization',
	'audio_jev',
	'workspace',
	'translation',
	'live_translate',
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

function statusBadgeMeta(
	status: AiTelemetryStatus,
	kind: AiTelemetryKind | undefined,
	locale: UiLocale,
): {
	tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
	text: string
} {
	const en = locale === 'en'
	switch (status) {
		case 'running':
			return { tone: 'info', text: en ? 'Running' : '进行中' }
		case 'wait':
			return { tone: 'warning', text: en ? 'Hold' : '暂不分段' }
		case 'split':
			return { tone: 'success', text: en ? 'Split' : '确认分段' }
		case 'fallback':
			return kind === 'audio_jev'
				? { tone: 'danger', text: en ? 'Tension' : '冲突预警' }
				: { tone: 'danger', text: en ? 'Fallback' : '兜底分段' }
		case 'error':
			return { tone: 'danger', text: en ? 'Error' : '异常' }
		default:
			return { tone: 'success', text: en ? 'Done' : '完成' }
	}
}

function compactNodeLabel(label: string): string {
	switch (label) {
		case '已连接':
			return '在线'
		case '流异常':
			return '异常'
		case '未配置':
			return '缺参'
		case '运行中':
			return '运行'
		case '翻译中':
			return '翻译'
		case '模拟跳过':
			return '模拟'
		case '评估中':
			return '评估'
		case '暂不分段':
			return '暂缓'
		case '已分段':
			return '分段'
		case '兜底分段':
		case '规则兜底':
			return '兜底'
		case '声学就绪':
			return '就绪'
		case '续说暂缓':
			return '续说'
		case '短应答':
			return '应答'
		case 'ATD Ready':
			return 'Ready'
		case 'Resumed':
			return 'Hold'
		case 'Rule Fallback':
			return 'Rule'
		case 'Connected':
			return 'On'
		case 'Standby':
			return 'Idle'
		case 'Running':
			return 'Run'
		case 'Evaluating':
			return 'Eval'
		case 'Stream Err':
			return 'Err'
		default:
			return label
	}
}

function formatTelemetryClock(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

export const SystemMonitorPanel = memo(function SystemMonitorPanel({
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
	const { locale, t } = useI18n()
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
				locale,
			}),
		[
			meetings,
			settings,
			helperReachable,
			audioIntelHealth,
			daemonError,
			telemetry,
			aiStatus,
			locale,
		],
	)

	const filteredEntries = useMemo(
		() =>
			!open
				? []
				: filter === 'all'
					? telemetry
					: telemetry.filter((entry) => entry.kind === filter),
		[open, telemetry, filter],
	)

	const topLedState: SubsystemHealth =
		summary.subsystems.daemon.status === 'error' ? 'error' : summary.anyBusy ? 'busy' : 'ok'

	const atdStats = summary.categoryStats.atd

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
											? t('系统监控 · Daemon 异常', 'System Monitor · Daemon Error')
											: `${t('系统监控', 'System Monitor')} · ${summary.subsystems.daemon.label}`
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
							{`${summary.subsystems.daemon.label} · Helper ${summary.subsystems.helper.label} · Kiwy ${summary.subsystems.audioIntel.label} · ATD ${summary.subsystems.atd.label}`}
						</TooltipContent>
					</Tooltip>
				</div>
			) : (
				<PopoverTrigger asChild>
					<button
						type="button"
						aria-label={t('系统与 AI 监控面板', 'System & AI Monitor')}
						className={`roso-monitor-dock basalt-focus mt-basalt-space-sm w-full text-left ${
							summary.anyBusy ? 'is-active' : ''
						} ${summary.hasError ? 'is-alert' : ''}`}
					>
						<div className="roso-hud-head">
							<span className="inline-flex min-w-0 items-center gap-2">
								<span
									aria-hidden="true"
									className={`roso-monitor-led shrink-0 ${healthDotClass(topLedState)}`}
								/>
								<span className="truncate text-basalt-xs font-semibold tracking-tight text-basalt-foreground">
									{summary.subsystems.daemon.label}
								</span>
							</span>
							<span className="inline-flex shrink-0 items-center gap-1.5">
								<span
									aria-hidden="true"
									className={`roso-hud-wave ${summary.anyBusy ? 'is-active' : ''}`}
								>
									<i />
									<i />
									<i />
									<i />
								</span>
								<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
									{telemetry.length > 0 ? telemetry.length : 'SQL'}
								</span>
								<ChevronRight className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
							</span>
						</div>

						<div className="roso-hud-nodes">
							{(
								[
									{ key: 'helper', code: 'HLP', name: 'Helper', node: summary.subsystems.helper },
									{ key: 'stt', code: 'STT', name: 'STT', node: summary.subsystems.stt },
									{ key: 'llm', code: 'LLM', name: 'LLM', node: summary.subsystems.llm },
									{ key: 'atd', code: 'ATD', name: 'ATD', node: summary.subsystems.atd },
								] as const
							).map((item) => (
								<div
									key={item.key}
									className={`roso-hud-node is-${healthDotClass(item.node.status)}`}
									title={`${item.name}: ${item.node.label} (${item.node.meta})`}
								>
									<span className="roso-hud-node-code font-basalt-mono">{item.code}</span>
									<span className="roso-hud-node-state">{compactNodeLabel(item.node.label)}</span>
								</div>
							))}
						</div>

						<div
							className={`roso-hud-kiwy is-${healthDotClass(summary.subsystems.audioIntel.status)}`}
							title={`Kiwy: ${summary.subsystems.audioIntel.label} (${summary.subsystems.audioIntel.meta})`}
						>
							<span className="inline-flex min-w-0 items-center gap-1.5">
								<Cpu className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
								<span className="font-basalt-mono text-basalt-xs font-medium text-basalt-muted-foreground">
									Kiwy
								</span>
							</span>
							<span className="inline-flex min-w-0 items-center gap-1.5">
								<span className="truncate font-basalt-mono text-basalt-xs font-medium tabular-nums text-basalt-foreground">
									{summary.subsystems.audioIntel.status === 'ok' ||
									summary.subsystems.audioIntel.status === 'busy'
										? `${summary.subsystems.audioIntel.label} · ${summary.subsystems.audioIntel.meta}`
										: summary.subsystems.audioIntel.label}
								</span>
								<span
									aria-hidden="true"
									className={`roso-monitor-dot ${healthDotClass(summary.subsystems.audioIntel.status)}`}
								/>
							</span>
						</div>

						<div className="roso-monitor-ticker">
							{summary.latestEntry ? (
								<>
									{(() => {
										const CategoryIcon = CATEGORY_META[summary.latestEntry.kind].icon
										return (
											<CategoryIcon className="size-basalt-icon-sm shrink-0 text-basalt-link" />
										)
									})()}
									<span className="min-w-0 flex-1 truncate text-basalt-xs text-basalt-foreground">
										{summary.latestEntry.label}
									</span>
									{typeof summary.latestEntry.latencyMs === 'number' ? (
										<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
											{summary.latestEntry.latencyMs}ms
										</span>
									) : null}
								</>
							) : (
								<>
									<Activity className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
									<span className="min-w-0 flex-1 truncate text-basalt-xs text-basalt-muted-foreground">
										{t('等待信号 · 点击展开遥测', 'Waiting for signal · click for telemetry')}
									</span>
								</>
							)}
						</div>
					</button>
				</PopoverTrigger>
			)}

			{open ? (
				<PopoverContent side="right" align="end" sideOffset={10} className="w-[360px] p-0">
					<div className="space-y-basalt-space-md p-basalt-space-lg">
						<div className="flex items-start justify-between gap-basalt-space-sm">
							<div className="min-w-0">
								<Text size="sm" className="font-semibold">
									{t('系统与 AI 实时监控', 'System & AI Telemetry')}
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
									? t('存在异常', 'Degraded')
									: summary.activeSessions > 0
										? t(`${summary.activeSessions} 场录制中`, `${summary.activeSessions} live`)
										: t('全链路正常', 'All Healthy')}
							</Badge>
						</div>

						<div className="grid grid-cols-2 gap-basalt-space-sm">
							{(
								[
									{
										key: 'helper',
										title: t('Helper 音频', 'Audio Helper'),
										node: summary.subsystems.helper,
									},
									{ key: 'stt', title: t('STT 引擎', 'STT Engine'), node: summary.subsystems.stt },
									{ key: 'llm', title: t('LLM 编排', 'LLM Engine'), node: summary.subsystems.llm },
									{
										key: 'translation',
										title: t('翻译引擎', 'Translation'),
										node: summary.subsystems.translation,
									},
									{
										key: 'atd',
										title: t('ATD 声学分段', 'ATD Splitter'),
										node: summary.subsystems.atd,
									},
									{
										key: 'audioIntel',
										title: t('本地音频智能', 'Audio-Intel'),
										node: summary.subsystems.audioIntel,
									},
								] as const
							).map((item) => (
								<div key={item.key} className="roso-monitor-subcard">
									<div className="flex items-center justify-between gap-1">
										<span className="inline-flex items-center gap-1.5 text-basalt-xs text-basalt-muted-foreground">
											<span
												aria-hidden="true"
												className={`roso-monitor-dot ${healthDotClass(item.node.status)}`}
											/>
											{item.title}
										</span>
										<span className="font-basalt-mono text-basalt-xs text-basalt-muted-foreground">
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
									const count =
										kind === 'all' ? telemetry.length : summary.categoryStats[kind].total
									const label =
										kind === 'all'
											? t('全部', 'All')
											: locale === 'en'
												? CATEGORY_META[kind].shortLabelEn
												: CATEGORY_META[kind].shortLabel
									const active = filter === kind
									return (
										<Button
											key={kind}
											size="sm"
											variant={active ? 'secondary' : 'ghost'}
											className="h-6 px-2 text-basalt-xs"
											onClick={() => setFilter(kind)}
										>
											{count > 0 ? `${label} ${count}` : label}
										</Button>
									)
								})}
							</div>

							{(filter === 'all' || filter === 'atd') && atdStats.total > 0 ? (
								<div className="flex flex-wrap items-center gap-1.5 rounded-basalt-md bg-basalt-muted/40 px-2.5 py-1.5 text-basalt-xs">
									<Scissors className="size-basalt-icon-sm shrink-0 text-basalt-link" />
									<span className="font-medium text-basalt-foreground">
										{t('ATD 分段决策', 'ATD Turn Detection')}
									</span>
									<Badge tone="success">
										{t('完句分段', 'Split')} {atdStats.split}
									</Badge>
									<Badge tone="warning">
										{t('续说暂缓', 'Resumed')} {atdStats.wait}
									</Badge>
									{atdStats.error > 0 || atdStats.fallback > 0 ? (
										<Badge tone="danger">
											{t('兜底', 'Fallback')} {atdStats.error + atdStats.fallback}
										</Badge>
									) : null}
								</div>
							) : null}

							<div className="-mx-1 max-h-60 space-y-1.5 overflow-y-auto px-1 py-0.5">
								{filteredEntries.length === 0 ? (
									<div className="rounded-basalt-md border border-dashed border-basalt-border/80 px-3 py-5 text-center text-basalt-xs text-basalt-muted-foreground">
										{t(
											'暂无该分类的 AI 请求记录，开始录制或对话后实时刷新。',
											'No AI events in this category yet. Start recording to stream telemetry.',
										)}
									</div>
								) : (
									filteredEntries.map((entry) => {
										const CategoryIcon = CATEGORY_META[entry.kind].icon
										const badge = statusBadgeMeta(entry.status, entry.kind, locale)
										return (
											<div key={entry.id} className="roso-monitor-row">
												<div className="flex items-center justify-between gap-2">
													<span className="inline-flex min-w-0 items-center gap-basalt-space-md">
														<CategoryIcon className="size-basalt-icon shrink-0 text-basalt-muted-foreground" />
														<span className="truncate text-basalt-xs font-medium text-basalt-foreground">
															{entry.label}
														</span>
													</span>
													<Badge tone={badge.tone} className="shrink-0">
														{entry.status === 'running' ? <Spinner size="sm" /> : null}
														{badge.text}
													</Badge>
												</div>
												<div className="mt-0.5 flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
													<span className="min-w-0 truncate">
														{entry.detail || entry.model || CATEGORY_META[entry.kind].label}
													</span>
													<span className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums">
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
			) : null}
		</Popover>
	)
})

const CAPTURE_MODES: ReadonlyArray<{ value: RecordingMode; label: string; title: string }> = [
	{ value: 'mic', label: 'Mic', title: '仅采集麦克风' },
	{ value: 'dual', label: 'Mix', title: '同时采集麦克风与扬声器' },
	{ value: 'remote', label: 'Speaker', title: '仅采集系统扬声器' },
]

export const AudioCaptureDock = memo(function AudioCaptureDock({
	collapsed,
	mode,
	paused,
	audioLevels,
	switching = false,
	onChangeMode,
}: {
	collapsed: boolean
	mode: RecordingMode
	paused: boolean
	audioLevels: { mic: number; remote: number }
	switching?: boolean
	onChangeMode: (next: RecordingMode) => void
}) {
	const { t } = useI18n()
	const micOn = mode === 'dual' || mode === 'mic'
	const speakerOn = mode === 'dual' || mode === 'remote'

	const toggleMic = () => {
		if (switching) return
		if (mode === 'dual') onChangeMode('remote')
		else onChangeMode('dual')
	}

	const toggleSpeaker = () => {
		if (switching) return
		if (mode === 'dual') onChangeMode('mic')
		else onChangeMode('dual')
	}

	const cycleMode = () => {
		if (switching) return
		const next: RecordingMode = mode === 'dual' ? 'mic' : mode === 'mic' ? 'remote' : 'dual'
		onChangeMode(next)
	}

	if (collapsed) {
		return (
			<Tooltip delayDuration={0}>
				<TooltipTrigger asChild>
					<button
						type="button"
						disabled={switching}
						aria-label={t(
							`收音模式 ${recordingModeShortLabel(mode)}，点击切换`,
							`Audio mode ${recordingModeShortLabel(mode)}, click to switch`,
						)}
						data-testid="audio-capture-dock-collapsed"
						onClick={cycleMode}
						className="relative flex size-10 items-center justify-center rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/45 text-basalt-foreground transition-colors hover:bg-basalt-accent"
					>
						{mode === 'remote' ? (
							<Volume2 className="size-basalt-icon-lg shrink-0 text-basalt-link" />
						) : (
							<Mic className="size-basalt-icon-lg shrink-0 text-basalt-link" />
						)}
						<span
							aria-hidden="true"
							className={`roso-monitor-led roso-monitor-led-float ${paused ? 'idle' : 'busy'}`}
						/>
					</button>
				</TooltipTrigger>
				<TooltipContent side="right">
					{t(
						`收音：${recordingModeShortLabel(mode)}（点击切换 Mic / Mix / Speaker）`,
						`Capture: ${recordingModeShortLabel(mode)} (click to cycle Mic / Mix / Speaker)`,
					)}
				</TooltipContent>
			</Tooltip>
		)
	}

	return (
		<section
			className={`roso-capture-dock ${paused ? 'is-paused' : ''}`}
			data-testid="audio-capture-dock"
			aria-label={t('收音通道控制', 'Audio capture channels')}
		>
			<div className="roso-capture-channels">
				<button
					type="button"
					disabled={switching}
					aria-pressed={micOn}
					aria-label={t('切换麦克风通道', 'Toggle microphone channel')}
					title={
						micOn
							? t('点击关闭麦克风，切至仅 Speaker', 'Mute mic and switch to Speaker only')
							: t('点击开启麦克风，切至 Mix', 'Enable mic and switch to Mix')
					}
					className={`roso-capture-ch ${micOn ? 'is-on' : 'is-off'}`}
					onClick={toggleMic}
				>
					{micOn ? (
						<Mic className="size-basalt-icon shrink-0 text-basalt-link" />
					) : (
						<MicOff className="size-basalt-icon shrink-0 text-basalt-muted-foreground" />
					)}
					<span className="font-basalt-mono text-basalt-xs font-medium">Mic</span>
					<span className="ml-auto">
						<AudioLevelMeter
							active={!paused && micOn && audioLevels.mic > 0.03}
							bars={4}
							label={t('麦克风电平', 'Mic level')}
						/>
					</span>
				</button>

				<button
					type="button"
					disabled={switching}
					aria-pressed={speakerOn}
					aria-label={t('切换扬声器通道', 'Toggle speaker channel')}
					title={
						speakerOn
							? t('点击关闭扬声器，切至仅 Mic', 'Mute speaker and switch to Mic only')
							: t('点击开启扬声器，切至 Mix', 'Enable speaker and switch to Mix')
					}
					className={`roso-capture-ch ${speakerOn ? 'is-on' : 'is-off'}`}
					onClick={toggleSpeaker}
				>
					{speakerOn ? (
						<Volume2 className="size-basalt-icon shrink-0 text-basalt-link" />
					) : (
						<VolumeX className="size-basalt-icon shrink-0 text-basalt-muted-foreground" />
					)}
					<span className="font-basalt-mono text-basalt-xs font-medium">Spk</span>
					<span className="ml-auto">
						<AudioLevelMeter
							active={!paused && speakerOn && audioLevels.remote > 0.03}
							bars={4}
							label={t('系统音频电平', 'System audio level')}
						/>
					</span>
				</button>
			</div>

			<div className="roso-capture-modes">
				{CAPTURE_MODES.map((item) => {
					const active = mode === item.value
					return (
						<button
							key={item.value}
							type="button"
							disabled={switching}
							aria-pressed={active}
							title={item.title}
							data-testid={`capture-mode-${item.value}`}
							className={`roso-capture-mode-btn font-basalt-mono ${active ? 'is-active' : ''}`}
							onClick={() => {
								if (!active) onChangeMode(item.value)
							}}
						>
							{item.label}
						</button>
					)
				})}
			</div>
		</section>
	)
})
