import {
	Badge,
	Button,
	Popover,
	PopoverContent,
	PopoverTrigger,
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
	X,
} from '@nocoo/basalt/icons'
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import {
	type ApiCallTimelineView,
	bytesToMb,
	computeNextCaptureMode,
	type ConsoleFilterKind,
	type DaemonMemoryStats,
	deriveApiCallTimeline,
	deriveConsolePerfView,
	FRAME_SAMPLE_CAPACITY,
	type PerfSampleSnapshot,
	pushFrameTimeSample,
	type StoreQueueMetrics,
	summarizeFrameSamples,
} from '../mvvm/sidebarConsoleViewModel.ts'
import { type MeetingSessionState, summarizeSystemMonitor } from '../viewmodels/sessionState.ts'
import { AudioLevelMeter, recordingModeShortLabel } from './ui.tsx'

interface ChromiumMemoryInfo {
	usedJSHeapSize: number
	jsHeapSizeLimit: number
}

interface PerformanceWithMemory extends Performance {
	memory?: ChromiumMemoryInfo
}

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
	batch: {
		label: 'Batch 精校',
		labelEn: 'Batch Calibrate',
		shortLabel: '精校',
		shortLabelEn: 'Batch',
		icon: Scissors,
	},
	decision: {
		label: 'Decision 2',
		labelEn: 'Decision 2',
		shortLabel: '决策',
		shortLabelEn: 'D2',
		icon: Cpu,
	},
	diarization: {
		label: '说话人分离',
		labelEn: 'Diarization',
		shortLabel: '分离',
		shortLabelEn: 'Diar',
		icon: Users,
	},
	audio_jev: {
		label: '语调分析',
		labelEn: 'Tone Intel',
		shortLabel: '语调',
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

const FILTER_ORDER: readonly ConsoleFilterKind[] = [
	'all',
	'batch',
	'decision',
	'diarization',
	'audio_jev',
	'workspace',
	'translation',
	'live_translate',
	'stt',
	'notes',
	'copilot',
]

const CAPTURE_MODES: ReadonlyArray<{ value: RecordingMode; label: string; title: string }> = [
	{ value: 'mic', label: 'Mic', title: '仅采集麦克风' },
	{ value: 'dual', label: 'Mix', title: '同时采集麦克风与扬声器' },
	{ value: 'remote', label: 'Speaker', title: '仅采集系统扬声器' },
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
		case '已上屏':
			return '上屏'
		case '精校中':
			return '精校'
		case '流式降级':
			return '降级'
		case '待恢复':
			return '恢复'
		case 'Settled':
			return 'OK'
		case 'Calibrating':
			return 'Run'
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

function apiTimelineBarTone(status: AiTelemetryStatus): string {
	switch (status) {
		case 'running':
			return 'is-running'
		case 'error':
			return 'is-danger'
		case 'wait':
		case 'fallback':
			return 'is-warn'
		default:
			return 'is-ok'
	}
}

const ApiCallTimelineCard = memo(function ApiCallTimelineCard({
	timeline,
	expanded = false,
}: {
	timeline: ApiCallTimelineView
	expanded?: boolean
}) {
	const { t } = useI18n()
	return (
		<div
			className={`roso-console-seq ${expanded ? 'is-expanded' : ''}`}
			data-testid={expanded ? 'console-api-timeline-expanded' : 'console-api-timeline'}
			aria-label={t('API 调用时序', 'API call sequence')}
		>
			<div className="roso-console-seq-head font-basalt-mono">
				<span className="roso-console-seq-title">
					{expanded
						? t(`API 调用序列 · 近 ${timeline.windowSec}s`, `API SEQUENCE · ${timeline.windowSec}s`)
						: t(`API · ${timeline.windowSec}s`, `API · ${timeline.windowSec}s`)}
				</span>
				<span
					className={`roso-console-seq-status ${timeline.inFlightCount > 0 ? 'is-running' : ''}`}
				>
					{timeline.inFlightCount > 0
						? t(`${timeline.inFlightCount} 请求中`, `${timeline.inFlightCount} active`)
						: timeline.totalInWindow > 0
							? t(`${timeline.totalInWindow} 次`, `${timeline.totalInWindow} calls`)
							: t('空闲', 'idle')}
				</span>
			</div>

			<div className="roso-console-seq-lanes">
				{timeline.lanes.map((lane) => (
					<div
						key={lane.key}
						className={`roso-console-seq-lane ${lane.activeCount > 0 ? 'is-active' : ''} ${lane.hasOverlap ? 'is-stacked' : ''} ${lane.hasTripleOverlap ? 'is-triple' : ''}`}
						title={`${lane.label} · ${lane.activeCount > 0 ? t(`${lane.activeCount} 进行中`, `${lane.activeCount} active`) : t(`近 ${timeline.windowSec}s 共 ${lane.totalInWindow} 次`, `${lane.totalInWindow} calls`)}`}
					>
						<span className="roso-console-seq-code font-basalt-mono">{lane.code}</span>
						<div className="roso-console-seq-track">
							<span className="roso-console-seq-tick" style={{ left: '25%' }} aria-hidden="true" />
							<span className="roso-console-seq-tick" style={{ left: '50%' }} aria-hidden="true" />
							<span className="roso-console-seq-tick" style={{ left: '75%' }} aria-hidden="true" />
							<div className="roso-console-seq-plot">
								{lane.bars.map((bar) => (
									<span
										key={bar.id}
										className={`roso-console-seq-call ${apiTimelineBarTone(bar.status)} ${lane.hasOverlap ? `is-slot-${bar.slot}` : 'is-centered'}`}
										data-testid="console-api-call"
										data-lane={bar.lane}
										data-running={bar.running ? 'true' : 'false'}
										style={{
											left: `${bar.startPct}%`,
											width: `${bar.widthPct}%`,
										}}
										title={`${bar.label}${bar.model ? ` (${bar.model})` : ''} · ${bar.running ? t(`等待中 ${(bar.durationMs / 1000).toFixed(1)}s`, `waiting ${(bar.durationMs / 1000).toFixed(1)}s`) : `${bar.latencyMs ?? bar.durationMs}ms`}`}
									>
										<span
											className="roso-console-seq-node is-start"
											data-phase="start"
											aria-hidden="true"
										/>
										<span className="roso-console-seq-stem" data-phase="wait" aria-hidden="true" />
										<span
											className="roso-console-seq-node is-end"
											data-phase="end"
											aria-hidden="true"
										/>
									</span>
								))}
							</div>
							<span className="roso-console-seq-now" aria-hidden="true" />
						</div>
						<span className="roso-console-seq-count font-basalt-mono">
							{lane.totalInWindow > 0 ? lane.totalInWindow : '·'}
						</span>
					</div>
				))}
			</div>

			{expanded ? (
				<div className="roso-console-seq-footer font-basalt-mono">
					<div className="roso-console-seq-legend" aria-hidden="true">
						<span className="roso-console-seq-legend-sample is-ok">
							<span className="roso-console-seq-node is-start" />
							<span className="roso-console-seq-stem" />
							<span className="roso-console-seq-node is-end" />
						</span>
						<span>{t('发起 — 等待 — 结束', 'Start — Wait — End')}</span>
					</div>
					<div className="roso-console-seq-axis" aria-hidden="true">
						<span>-{timeline.windowSec}s</span>
						<span>-{Math.round(timeline.windowSec / 2)}s</span>
						<span>NOW</span>
					</div>
				</div>
			) : null}
		</div>
	)
})

function formatTelemetryClock(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return ''
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

function readBrowserPerfSnapshot(
	daemonMemory: DaemonMemoryStats | null,
	queue: StoreQueueMetrics,
	frameSamples: readonly number[],
): PerfSampleSnapshot {
	const frameSummary = summarizeFrameSamples(frameSamples)
	const domNodes =
		typeof document !== 'undefined' ? document.getElementsByTagName('*').length : null
	const renderedRows =
		typeof document !== 'undefined' && queue.totalTurns > 0
			? document.querySelectorAll('[data-turn-id]').length
			: 0
	const mem =
		typeof performance !== 'undefined' ? (performance as PerformanceWithMemory).memory : undefined
	return {
		fps: frameSummary.fps,
		frameMs: frameSummary.avgMs,
		p95FrameMs: frameSummary.p95Ms,
		heapMb: mem ? bytesToMb(mem.usedJSHeapSize) : null,
		heapLimitMb: mem ? bytesToMb(mem.jsHeapSizeLimit) : null,
		domNodes,
		renderedRows,
		totalTurns: queue.totalTurns,
		queueDepth: queue.depth,
		queueCapacity: queue.capacity,
		lastDrainMs: queue.lastDrainMs,
		daemonRssMb: bytesToMb(daemonMemory?.rssBytes),
		daemonHeapMb: bytesToMb(daemonMemory?.heapUsedBytes),
	}
}

/**
 * Samples DOM, memory, queue depth, and frame times without forcing a continuous background rAF loop.
 * Continuous rAF accumulation runs only while the expanded Performance tab is actively open and visible;
 * closed sidebar mode uses short 6-frame bursts on a relaxed interval and pauses completely when hidden.
 */
function useConsolePerfMetrics(options: {
	active: boolean
	continuousRaf: boolean
	isLive: boolean
	daemonMemory: DaemonMemoryStats | null
	getQueueMetrics: () => StoreQueueMetrics
}): { metrics: PerfSampleSnapshot; frameSamples: number[] } {
	const { active, continuousRaf, isLive, daemonMemory, getQueueMetrics } = options
	const daemonMemRef = useRef(daemonMemory)
	daemonMemRef.current = daemonMemory
	const queueReaderRef = useRef(getQueueMetrics)
	queueReaderRef.current = getQueueMetrics
	const samplesRef = useRef<number[]>([])

	const [snapshot, setSnapshot] = useState<{
		metrics: PerfSampleSnapshot
		frameSamples: number[]
	}>(() => ({
		metrics: readBrowserPerfSnapshot(daemonMemory, getQueueMetrics(), []),
		frameSamples: [],
	}))

	useEffect(() => {
		setSnapshot((prev) => ({
			...prev,
			metrics: {
				...prev.metrics,
				daemonRssMb: bytesToMb(daemonMemory?.rssBytes),
				daemonHeapMb: bytesToMb(daemonMemory?.heapUsedBytes),
			},
		}))
	}, [daemonMemory])

	useEffect(() => {
		if (!active || typeof window === 'undefined' || typeof document === 'undefined') return

		let disposed = false
		let rafId: number | null = null
		let timerId: ReturnType<typeof setInterval> | null = null

		const stopRaf = () => {
			if (rafId !== null) {
				window.cancelAnimationFrame(rafId)
				rafId = null
			}
		}

		const commit = () => {
			if (disposed || document.hidden) return
			const nextSamples = samplesRef.current
			const queue = queueReaderRef.current()
			setSnapshot({
				metrics: readBrowserPerfSnapshot(daemonMemRef.current, queue, nextSamples),
				frameSamples: nextSamples,
			})
		}

		const runBurst = () => {
			if (disposed || document.hidden || rafId !== null) return
			let lastTs = 0
			let frames = 0
			const step = (ts: number) => {
				if (disposed || document.hidden) {
					rafId = null
					return
				}
				if (lastTs > 0) {
					samplesRef.current = pushFrameTimeSample(
						samplesRef.current,
						ts - lastTs,
						FRAME_SAMPLE_CAPACITY,
					)
				}
				lastTs = ts
				frames += 1
				if (frames < 6) {
					rafId = window.requestAnimationFrame(step)
				} else {
					rafId = null
					commit()
				}
			}
			rafId = window.requestAnimationFrame(step)
		}

		const startContinuous = () => {
			stopRaf()
			let lastTs = 0
			const loop = (ts: number) => {
				if (disposed || document.hidden) {
					rafId = null
					return
				}
				if (lastTs > 0) {
					samplesRef.current = pushFrameTimeSample(
						samplesRef.current,
						ts - lastTs,
						FRAME_SAMPLE_CAPACITY,
					)
				}
				lastTs = ts
				rafId = window.requestAnimationFrame(loop)
			}
			rafId = window.requestAnimationFrame(loop)
		}

		const start = () => {
			stopRaf()
			if (timerId !== null) {
				clearInterval(timerId)
				timerId = null
			}
			if (document.hidden) return
			if (continuousRaf) {
				commit()
				startContinuous()
				timerId = setInterval(commit, 1000)
			} else {
				commit()
				runBurst()
				timerId = setInterval(runBurst, isLive ? 2500 : 5000)
			}
		}

		const onVisibility = () => {
			if (document.hidden) {
				stopRaf()
				if (timerId !== null) {
					clearInterval(timerId)
					timerId = null
				}
			} else {
				start()
			}
		}

		start()
		document.addEventListener('visibilitychange', onVisibility)
		return () => {
			disposed = true
			document.removeEventListener('visibilitychange', onVisibility)
			stopRaf()
			if (timerId !== null) clearInterval(timerId)
		}
	}, [active, continuousRaf, isLive])

	return snapshot
}

/**
 * Isolated audio capture section inside the unified console card.
 * Subscribes only to audio slice in parent leaf so 15Hz level updates never re-render telemetry or perf tiles.
 */
export const ConsoleAudioSection = memo(function ConsoleAudioSection({
	collapsed,
	mode,
	paused,
	audioLevels,
	hasError = false,
	onChangeMode,
}: {
	collapsed: boolean
	mode: RecordingMode
	paused: boolean
	audioLevels: { mic: number; remote: number }
	hasError?: boolean
	onChangeMode: (next: RecordingMode) => void
}) {
	const { t } = useI18n()
	const micOn = mode === 'dual' || mode === 'mic'
	const speakerOn = mode === 'dual' || mode === 'remote'

	const handleToggleMic = useCallback(() => {
		onChangeMode(computeNextCaptureMode(mode, 'toggle_mic'))
	}, [mode, onChangeMode])

	const handleToggleSpeaker = useCallback(() => {
		onChangeMode(computeNextCaptureMode(mode, 'toggle_speaker'))
	}, [mode, onChangeMode])

	const handleCycle = useCallback(() => {
		onChangeMode(computeNextCaptureMode(mode, 'cycle'))
	}, [mode, onChangeMode])

	if (collapsed) {
		const shortMode = mode === 'dual' ? 'MIX' : mode === 'mic' ? 'MIC' : 'SPK'
		return (
			<Tooltip delayDuration={0}>
				<TooltipTrigger asChild>
					<button
						type="button"
						aria-label={t(
							`收音模式 ${recordingModeShortLabel(mode)}，点击切换`,
							`Audio mode ${recordingModeShortLabel(mode)}, click to switch`,
						)}
						data-testid="audio-capture-dock-collapsed"
						onClick={handleCycle}
						className="roso-console-rail-mode font-basalt-mono"
					>
						<span>{shortMode}</span>
						<span
							aria-hidden="true"
							className={`roso-monitor-led roso-console-rail-dot ${
								hasError ? 'error' : paused ? 'idle' : 'busy'
							}`}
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
		<div
			className={`roso-console-audio ${paused ? 'is-paused' : ''}`}
			data-testid="audio-capture-dock"
			aria-label={t('收音通道控制', 'Audio capture channels')}
		>
			<div className="roso-console-ch-row">
				<button
					type="button"
					aria-pressed={micOn}
					aria-label={t('切换麦克风通道', 'Toggle microphone channel')}
					title={
						micOn
							? t('点击关闭麦克风，切至仅 Speaker', 'Mute mic and switch to Speaker only')
							: t('点击开启麦克风，切至 Mix', 'Enable mic and switch to Mix')
					}
					className={`roso-console-ch ${micOn ? 'is-on' : ''}`}
					onClick={handleToggleMic}
				>
					<span className="inline-flex items-center gap-1">
						{micOn ? (
							<Mic className="size-basalt-icon-sm shrink-0" />
						) : (
							<MicOff className="size-basalt-icon-sm shrink-0" />
						)}
						<span className="font-basalt-mono">Mic</span>
					</span>
					<AudioLevelMeter
						active={!paused && micOn && audioLevels.mic > 0.03}
						bars={4}
						label={t('麦克风电平', 'Mic level')}
					/>
				</button>

				<button
					type="button"
					aria-pressed={speakerOn}
					aria-label={t('切换扬声器通道', 'Toggle speaker channel')}
					title={
						speakerOn
							? t('点击关闭扬声器，切至仅 Mic', 'Mute speaker and switch to Mic only')
							: t('点击开启扬声器，切至 Mix', 'Enable speaker and switch to Mix')
					}
					className={`roso-console-ch ${speakerOn ? 'is-on' : ''}`}
					onClick={handleToggleSpeaker}
				>
					<span className="inline-flex items-center gap-1">
						{speakerOn ? (
							<Volume2 className="size-basalt-icon-sm shrink-0" />
						) : (
							<VolumeX className="size-basalt-icon-sm shrink-0" />
						)}
						<span className="font-basalt-mono">Spk</span>
					</span>
					<AudioLevelMeter
						active={!paused && speakerOn && audioLevels.remote > 0.03}
						bars={4}
						label={t('系统音频电平', 'System audio level')}
					/>
				</button>
			</div>

			<div className="roso-console-seg" role="group" aria-label={t('收音模式', 'Capture mode')}>
				{CAPTURE_MODES.map((item) => {
					const active = mode === item.value
					return (
						<button
							key={item.value}
							type="button"
							aria-pressed={active}
							title={item.title}
							data-testid={`capture-mode-${item.value}`}
							className={`roso-console-seg-btn font-basalt-mono ${active ? 'is-active' : ''}`}
							onClick={() => {
								if (!active) onChangeMode(item.value)
							}}
						>
							{item.label}
						</button>
					)
				})}
			</div>
		</div>
	)
})

/**
 * Unified Basalt frosted-glass sidebar console card combining live audio controls,
 * subsystem health, real-time performance metrics, and expandable 2-tab inspector popover.
 */
export const SystemMonitorPanel = memo(function SystemMonitorPanel({
	collapsed,
	meetings,
	settings,
	helperReachable,
	audioIntelHealth = null,
	daemonMemory = null,
	daemonError,
	telemetry,
	aiStatus,
	isLive = false,
	paused = false,
	mode = 'dual',
	audioSection = null,
	getQueueMetrics,
}: {
	collapsed: boolean
	meetings: readonly MeetingSummary[]
	settings: PublicAppSettings | null
	helperReachable: boolean
	audioIntelHealth?: AudioIntelHealth | null
	daemonMemory?: DaemonMemoryStats | null
	daemonError: string | null
	telemetry: readonly AiTelemetryEntry[]
	aiStatus: MeetingSessionState['aiStatus']
	isLive?: boolean
	paused?: boolean
	mode?: RecordingMode
	audioSection?: ReactNode
	getQueueMetrics?: () => StoreQueueMetrics
}) {
	const { locale, t } = useI18n()
	const [open, setOpen] = useState(false)
	const [filter, setFilter] = useState<ConsoleFilterKind>('all')

	const defaultQueueReader = useCallback<() => StoreQueueMetrics>(
		() => ({ depth: 0, capacity: 1024, lastDrainMs: 0, totalTurns: 0 }),
		[],
	)
	const perf = useConsolePerfMetrics({
		active: true,
		continuousRaf: open,
		isLive,
		daemonMemory,
		getQueueMetrics: getQueueMetrics ?? defaultQueueReader,
	})

	const hasInFlightCall = useMemo(
		() => telemetry.some((entry) => entry.status === 'running'),
		[telemetry],
	)
	const [timelineTick, setTimelineTick] = useState(0)

	useEffect(() => {
		if (collapsed || (!hasInFlightCall && !open)) return
		if (typeof window === 'undefined') return
		const intervalMs = hasInFlightCall ? 500 : 2000
		const id = window.setInterval(() => {
			if (!document.hidden) {
				setTimelineTick((v) => v + 1)
			}
		}, intervalMs)
		return () => window.clearInterval(id)
	}, [collapsed, hasInFlightCall, open])

	const nowMs = useMemo(() => {
		void perf.metrics
		void timelineTick
		void telemetry
		return Date.now()
	}, [perf.metrics, timelineTick, telemetry])

	const apiTimeline = useMemo(
		() => deriveApiCallTimeline(telemetry, nowMs, 60_000, locale),
		[telemetry, nowMs, locale],
	)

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
				nowMs,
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
			nowMs,
		],
	)

	const perfView = useMemo(
		() =>
			deriveConsolePerfView({
				metrics: perf.metrics,
				frameSamples: perf.frameSamples,
				telemetry,
				summary,
				audioIntelHealth,
				mode,
				isLive,
				paused,
				locale,
				nowMs,
			}),
		[
			perf.metrics,
			perf.frameSamples,
			telemetry,
			summary,
			audioIntelHealth,
			mode,
			isLive,
			paused,
			locale,
			nowMs,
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

	const batchStats = summary.categoryStats.batch
	const latestIconMeta = summary.latestEntry ? CATEGORY_META[summary.latestEntry.kind] : null
	const sparkTone =
		perfView.fpsSeverity === 'danger' ? 'danger' : perfView.fpsSeverity === 'warn' ? 'warn' : 'ok'

	return (
		<Popover open={open} onOpenChange={setOpen}>
			{collapsed ? (
				<div className="flex flex-col items-center pt-basalt-space-sm">
					<div className={`roso-console-rail ${perfView.hasAlert ? 'is-alert' : ''}`}>
						{audioSection}
						<Tooltip delayDuration={0}>
							<TooltipTrigger asChild>
								<PopoverTrigger asChild>
									<button
										type="button"
										aria-label={
											daemonError
												? t('系统监控 · Daemon 异常', 'System Monitor · Daemon Error')
												: `${t('系统监控', 'System Monitor')} · ${summary.subsystems.daemon.label}`
										}
										className="roso-console-rail-fps font-basalt-mono"
									>
										{!audioSection ? (
											<span
												aria-hidden="true"
												className={`roso-monitor-led roso-console-rail-dot ${healthDotClass(
													perfView.topLed,
												)}`}
											/>
										) : null}
										<b>{perfView.railFpsText}</b>
										<span>FPS</span>
									</button>
								</PopoverTrigger>
							</TooltipTrigger>
							<TooltipContent side="right">
								{`${summary.subsystems.daemon.label} · ${perfView.fpsSummary} · Helper ${summary.subsystems.helper.label} · Kiwy ${summary.subsystems.audioIntel.label}`}
							</TooltipContent>
						</Tooltip>
					</div>
				</div>
			) : (
				<section
					className={`roso-console mt-basalt-space-sm w-full ${
						perfView.hasAlert ? 'is-alert' : ''
					}`}
					aria-label={t('Rosō 统一收音与性能控制台', 'Rosō Unified Capture & Performance Console')}
				>
					<div className="roso-console-head">
						<div className="roso-console-brand">
							<span
								aria-hidden="true"
								className={`roso-monitor-led shrink-0 ${healthDotClass(perfView.topLed)}`}
							/>
							<span className="roso-console-title">{summary.subsystems.daemon.label}</span>
						</div>
						<div className="roso-console-head-right">
							<span className={`roso-console-chip is-${perfView.chip.tone} font-basalt-mono`}>
								{perfView.chip.label}
							</span>
							<button
								type="button"
								className="roso-console-expand font-basalt-mono"
								onClick={() => setOpen((prev) => !prev)}
								title={t('展开监控详情', 'Open monitor details')}
								aria-label={t('展开监控详情', 'Open monitor details')}
							>
								<span>{telemetry.length > 0 ? telemetry.length : 'SQL'}</span>
								<ChevronRight className="size-basalt-icon-sm shrink-0" />
							</button>
						</div>
					</div>

					{audioSection}

					<PopoverTrigger asChild>
						<button
							type="button"
							aria-label={t('系统与 AI 监控面板', 'System & AI Monitor')}
							className="roso-console-body basalt-focus w-full text-left"
						>
							<div className="roso-console-tiles">
								{(
									[
										{ key: 'helper', code: 'HLP', name: 'Helper', node: summary.subsystems.helper },
										{ key: 'stt', code: 'STT', name: 'STT', node: summary.subsystems.stt },
										{ key: 'llm', code: 'LLM', name: 'LLM', node: summary.subsystems.llm },
										{ key: 'batch', code: 'BCH', name: 'Batch', node: summary.subsystems.batch },
									] as const
								).map((item) => (
									<div
										key={item.key}
										className={`roso-console-tile is-${healthDotClass(item.node.status)}`}
										title={`${item.name}: ${item.node.label} (${item.node.meta})`}
									>
										<span className="roso-console-tile-code font-basalt-mono">{item.code}</span>
										<span className="roso-console-tile-val">
											{compactNodeLabel(item.node.label)}
										</span>
									</div>
								))}
							</div>

							<div
								className="roso-console-kiwy"
								title={`Kiwy: ${summary.subsystems.audioIntel.label} (${summary.subsystems.audioIntel.meta})`}
							>
								<div className="roso-console-kiwy-top font-basalt-mono">
									<span className="roso-console-kiwy-name">Kiwy</span>
									<span className="roso-console-kiwy-val">{perfView.kiwyLabel}</span>
								</div>
								<div className="roso-console-meter">
									<div
										className={`roso-console-meter-fill is-${perfView.kiwySeverity}`}
										style={{ width: `${perfView.kiwyPct}%` }}
									/>
								</div>
							</div>

							<div className="roso-console-perf-grid">
								<div className="roso-console-perf-tile">
									<div className="roso-console-perf-head font-basalt-mono">
										<span>FPS</span>
										<span className={`roso-console-pip is-${perfView.fpsTile.severity}`} />
									</div>
									<div className="roso-console-perf-val-row font-basalt-mono">
										<span className="roso-console-perf-num">{perfView.fpsTile.value}</span>
										<span className="roso-console-perf-aux">{perfView.fpsTile.aux}</span>
									</div>
									<svg
										className={`roso-console-spark is-${sparkTone}`}
										viewBox="0 0 80 12"
										preserveAspectRatio="none"
										aria-hidden="true"
									>
										<polyline
											fill="none"
											stroke="currentColor"
											strokeWidth="1.5"
											points={perfView.miniSpark.linePoints}
										/>
									</svg>
								</div>

								<div className="roso-console-perf-tile">
									<div className="roso-console-perf-head font-basalt-mono">
										<span>DOM</span>
										<span className={`roso-console-pip is-${perfView.domTile.severity}`} />
									</div>
									<div className="roso-console-perf-val-row font-basalt-mono">
										<span className="roso-console-perf-num">{perfView.domTile.value}</span>
										<span className="roso-console-perf-aux">{perfView.domTile.aux}</span>
									</div>
									<div className="roso-console-meter roso-console-meter-tight">
										<div
											className={`roso-console-meter-fill is-${perfView.domTile.severity}`}
											style={{ width: `${perfView.domTile.fillPct}%` }}
										/>
									</div>
								</div>

								<div className="roso-console-perf-tile">
									<div className="roso-console-perf-head font-basalt-mono">
										<span>MEM</span>
										<span className={`roso-console-pip is-${perfView.memTile.severity}`} />
									</div>
									<div className="roso-console-perf-val-row font-basalt-mono">
										<span className="roso-console-perf-num">{perfView.memTile.value}</span>
										<span className="roso-console-perf-aux">{perfView.memTile.aux}</span>
									</div>
									<div className="roso-console-meter roso-console-meter-tight">
										<div
											className={`roso-console-meter-fill is-${perfView.memTile.severity}`}
											style={{ width: `${perfView.memTile.fillPct}%` }}
										/>
									</div>
								</div>

								<div className="roso-console-perf-tile">
									<div className="roso-console-perf-head font-basalt-mono">
										<span>LAT</span>
										<span className={`roso-console-pip is-${perfView.latTile.severity}`} />
									</div>
									<div className="roso-console-perf-val-row font-basalt-mono">
										<span className="roso-console-perf-num">{perfView.latTile.value}</span>
										<span className="roso-console-perf-aux">{perfView.latTile.aux}</span>
									</div>
									<div className="roso-console-meter roso-console-meter-tight">
										<div
											className={`roso-console-meter-fill is-${perfView.latTile.severity}`}
											style={{ width: `${perfView.latTile.fillPct}%` }}
										/>
									</div>
								</div>
							</div>

							<ApiCallTimelineCard timeline={apiTimeline} />

							<div
								className={`roso-console-ticker ${summary.latestEntryIsAlert ? 'is-alert' : ''}`}
							>
								{summary.latestEntry && latestIconMeta ? (
									<>
										<span className="roso-console-ticker-tag font-basalt-mono">
											{locale === 'en' ? latestIconMeta.shortLabelEn : latestIconMeta.shortLabel}
										</span>
										<span className="roso-console-ticker-msg">{summary.latestEntry.label}</span>
										{typeof summary.latestEntry.latencyMs === 'number' ? (
											<span className="roso-console-ticker-ms font-basalt-mono">
												{summary.latestEntry.latencyMs}ms
											</span>
										) : null}
									</>
								) : (
									<>
										<Activity className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
										<span className="roso-console-ticker-msg text-basalt-muted-foreground">
											{t('等待信号 · 点击查看性能与遥测', 'Waiting · click for perf & telemetry')}
										</span>
									</>
								)}
							</div>
						</button>
					</PopoverTrigger>
				</section>
			)}

			{open ? (
				<PopoverContent
					side="right"
					align="end"
					sideOffset={10}
					collisionPadding={16}
					data-testid="system-monitor-popover"
					className="roso-console-pop w-[880px] max-w-[calc(100vw-2rem)] p-0"
				>
					<div className="roso-console-pop-inner">
						<div className="roso-console-pop-head">
							<div className="min-w-0 flex-1 space-y-1">
								<div className="flex flex-wrap items-center gap-2">
									<span
										aria-hidden="true"
										className={`roso-monitor-led shrink-0 ${healthDotClass(perfView.topLed)}`}
									/>
									<Text size="sm" className="min-w-0 truncate font-semibold">
										{t('系统与 AI 实时监控', 'System & AI Telemetry')}
									</Text>
									<span className={`roso-console-chip is-${perfView.chip.tone} font-basalt-mono`}>
										{perfView.chip.label}
									</span>
								</div>
								<Text
									size="xs"
									tone="muted"
									variant="mono"
									className="block truncate"
									title={perfView.headerSubtitle}
								>
									{perfView.headerSubtitle}
								</Text>
							</div>
							<Button
								size="icon-sm"
								variant="ghost"
								icon={<X />}
								aria-label={t('关闭监控面板', 'Close monitor panel')}
								className="-mr-1 shrink-0 text-basalt-muted-foreground hover:text-basalt-foreground"
								onClick={() => setOpen(false)}
							/>
						</div>

						<div className="roso-console-pop-split">
							<section
								className="roso-console-pop-col"
								data-testid="system-monitor-perf-section"
								aria-label={t('性能监控', 'Performance')}
							>
								<div className="roso-console-pop-col-head">
									<span className="roso-console-pop-col-title">{t('性能监控', 'Performance')}</span>
									<span className="roso-console-pop-col-meta font-basalt-mono">
										{t('帧率 · 内存 · 子系统', 'FPS · Memory · Subsystems')}
									</span>
								</div>

								<div className="roso-console-chart">
									<div className="roso-console-chart-head font-basalt-mono">
										<strong>{t('FRAME TIME · 近 30 采样', 'FRAME TIME · LAST 30')}</strong>
										<span className={`is-${sparkTone}`}>{perfView.fpsSummary}</span>
									</div>
									<svg
										viewBox="0 0 420 62"
										className={`roso-console-chart-svg is-${sparkTone}`}
										aria-hidden="true"
									>
										<line x1="0" y1="15" x2="420" y2="15" className="roso-console-chart-grid" />
										<line x1="0" y1="31" x2="420" y2="31" className="roso-console-chart-grid" />
										<line x1="0" y1="47" x2="420" y2="47" className="roso-console-chart-grid" />
										<polygon
											points={perfView.popSpark.areaPoints}
											className="roso-console-chart-area"
										/>
										<polyline
											points={perfView.popSpark.linePoints}
											className="roso-console-chart-line"
										/>
									</svg>
								</div>

								<div className="roso-console-kpi-grid">
									<div className="roso-console-kpi">
										<div className="roso-console-kpi-label">
											{t('前端 JS Heap', 'Frontend JS Heap')}
										</div>
										<div className="roso-console-kpi-val font-basalt-mono">
											{perfView.heapKpiValue}
										</div>
										<div className="roso-console-kpi-sub font-basalt-mono">
											{perfView.heapKpiSub}
										</div>
										<div className="roso-console-meter roso-console-kpi-bar">
											<div
												className={`roso-console-meter-fill is-${perfView.heapSeverity}`}
												style={{ width: `${perfView.heapKpiPct}%` }}
											/>
										</div>
									</div>

									<div className="roso-console-kpi">
										<div className="roso-console-kpi-label">Daemon RSS</div>
										<div className="roso-console-kpi-val font-basalt-mono">
											{perfView.rssKpiValue}
										</div>
										<div className="roso-console-kpi-sub font-basalt-mono">
											{perfView.rssKpiSub}
										</div>
										<div className="roso-console-meter roso-console-kpi-bar">
											<div
												className={`roso-console-meter-fill is-${perfView.rssSeverity}`}
												style={{ width: `${perfView.rssKpiPct}%` }}
											/>
										</div>
									</div>

									<div className="roso-console-kpi">
										<div className="roso-console-kpi-label">{t('Kiwy 显存', 'Kiwy VRAM')}</div>
										<div className="roso-console-kpi-val font-basalt-mono">
											{perfView.vramKpiValue}
										</div>
										<div className="roso-console-kpi-sub font-basalt-mono">
											{perfView.vramKpiSub}
										</div>
										<div className="roso-console-meter roso-console-kpi-bar">
											<div
												className={`roso-console-meter-fill is-${perfView.kiwySeverity}`}
												style={{ width: `${perfView.kiwyPct}%` }}
											/>
										</div>
									</div>

									<div className="roso-console-kpi">
										<div className="roso-console-kpi-label">
											{t('DOM 节点 / 行数', 'DOM Nodes / Rows')}
										</div>
										<div className="roso-console-kpi-val font-basalt-mono">
											{perfView.domKpiValue}
										</div>
										<div className="roso-console-kpi-sub font-basalt-mono">
											{perfView.domKpiSub}
										</div>
										<div className="roso-console-meter roso-console-kpi-bar">
											<div
												className={`roso-console-meter-fill is-${perfView.domTile.severity}`}
												style={{ width: `${perfView.domTile.fillPct}%` }}
											/>
										</div>
									</div>

									<div className="roso-console-kpi">
										<div className="roso-console-kpi-label">{t('WS 准入队列', 'WS Queue')}</div>
										<div className="roso-console-kpi-val font-basalt-mono">
											{perfView.queueKpiValue}
										</div>
										<div className="roso-console-kpi-sub font-basalt-mono">
											{perfView.queueKpiSub}
										</div>
										<div className="roso-console-meter roso-console-kpi-bar">
											<div
												className={`roso-console-meter-fill is-${perfView.queueSeverity}`}
												style={{ width: `${perfView.queueKpiPct}%` }}
											/>
										</div>
									</div>

									<div className="roso-console-kpi">
										<div className="roso-console-kpi-label">
											{t('Interim SQL 查询', 'Interim SQL')}
										</div>
										<div className="roso-console-kpi-val font-basalt-mono">0 / hr</div>
										<div className="roso-console-kpi-sub font-basalt-mono">
											{t('延迟写入 15s 批刷', 'Deferred 15s flush')}
										</div>
										<div className="roso-console-meter roso-console-kpi-bar">
											<div className="roso-console-meter-fill is-ok" style={{ width: '2%' }} />
										</div>
									</div>
								</div>

								<div className="roso-console-subsys-grid">
									{perfView.subsystems.map((item) => (
										<div key={item.key} className="roso-console-subsys-item">
											<div className="roso-console-subsys-top">
												<span className="inline-flex shrink-0 items-center gap-1.5">
													<span
														aria-hidden="true"
														className={`roso-console-subsys-dot is-${item.dot}`}
													/>
													<span className="whitespace-nowrap">{item.title}</span>
												</span>
												<span className="min-w-0 truncate font-basalt-mono">{item.meta}</span>
											</div>
											<div
												className={`roso-console-subsys-val truncate ${
													item.textTone !== 'default' ? `is-${item.textTone}` : ''
												}`}
											>
												{item.label}
											</div>
										</div>
									))}
								</div>
							</section>

							<section
								className="roso-console-pop-col roso-console-pop-col-telem"
								data-testid="system-monitor-telemetry-section"
								aria-label={t('AI 遥测', 'AI Telemetry')}
							>
								<div className="roso-console-pop-col-head">
									<span className="roso-console-pop-col-title">{t('AI 遥测', 'AI Telemetry')}</span>
									<span className="roso-console-pop-col-meta font-basalt-mono">
										{t(`${telemetry.length} 条记录`, `${telemetry.length} events`)}
									</span>
								</div>

								<ApiCallTimelineCard timeline={apiTimeline} expanded />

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

								{(filter === 'all' || filter === 'batch') && batchStats.total > 0 ? (
									<div className="flex flex-wrap items-center gap-1.5 rounded-basalt-md bg-basalt-muted/40 px-2.5 py-1.5 text-basalt-xs">
										<Scissors className="size-basalt-icon-sm shrink-0 text-basalt-link" />
										<span className="font-medium text-basalt-foreground">
											{t('Batch 精校上屏', 'Batch Timeline Calibration')}
										</span>
										<Badge tone="success">
											{t('精校上屏', 'Settled')} {batchStats.ok}
										</Badge>
										{batchStats.fallback > 0 ? (
											<Badge tone="warning">
												{t('流式降级', 'Fallback')} {batchStats.fallback}
											</Badge>
										) : null}
										{batchStats.error > 0 ? (
											<Badge tone="danger">
												{t('待恢复', 'Unresolved')} {batchStats.error}
											</Badge>
										) : null}
									</div>
								) : null}

								<div className="roso-console-pop-feed">
									{filteredEntries.length === 0 ? (
										<div className="rounded-basalt-md border border-dashed border-basalt-border/80 px-3 py-6 text-center text-basalt-xs text-basalt-muted-foreground">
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
							</section>
						</div>
					</div>
				</PopoverContent>
			) : null}
		</Popover>
	)
})
