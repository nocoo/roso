import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	AiTelemetryStatus,
	AudioIntelHealth,
	RecordingMode,
	SubsystemHealth,
	UiLocale,
} from '../../shared/types.ts'
import { isRecentTelemetry, type SystemMonitorSummary } from '../viewmodels/sessionState.ts'

const REALTIME_LATENCY_KINDS: ReadonlySet<AiTelemetryKind> = new Set([
	'stt',
	'diarization',
	'live_translate',
])

const ASYNC_BATCH_LATENCY_KINDS: ReadonlySet<AiTelemetryKind> = new Set(['batch', 'decision'])

export type ApiTimelineLaneKey = 'llm' | 'decision' | 'batch' | 'translation'

export interface ApiTimelineBar {
	id: string
	lane: ApiTimelineLaneKey
	startPct: number
	endPct: number
	widthPct: number
	slot: 0 | 1 | 2
	status: AiTelemetryStatus
	running: boolean
	label: string
	model: string
	latencyMs?: number
	durationMs: number
}

export interface ApiTimelineLane {
	key: ApiTimelineLaneKey
	code: string
	label: string
	activeCount: number
	totalInWindow: number
	hasOverlap: boolean
	hasTripleOverlap?: boolean
	bars: ApiTimelineBar[]
}

export interface ApiCallTimelineView {
	windowSec: number
	inFlightCount: number
	totalInWindow: number
	lanes: ApiTimelineLane[]
}

const API_TIMELINE_LANES: ReadonlyArray<{
	key: ApiTimelineLaneKey
	code: string
	labelZh: string
	labelEn: string
}> = [
	{ key: 'llm', code: 'LLM', labelZh: 'LLM 整理/问答', labelEn: 'LLM Calls' },
	{ key: 'decision', code: 'D2', labelZh: 'Decision 2', labelEn: 'Decision 2' },
	{ key: 'batch', code: 'BCH', labelZh: 'Batch 精校', labelEn: 'Batch STT' },
	{ key: 'translation', code: 'TR', labelZh: '翻译/同传', labelEn: 'Translation' },
]

function mapTelemetryToTimelineLane(kind: AiTelemetryKind): ApiTimelineLaneKey | null {
	switch (kind) {
		case 'workspace':
		case 'notes':
		case 'copilot':
			return 'llm'
		case 'decision':
		case 'audio_jev':
			return 'decision'
		case 'batch':
			return 'batch'
		case 'translation':
		case 'live_translate':
			return 'translation'
		default:
			return null
	}
}

export function deriveApiCallTimeline(
	telemetry: readonly AiTelemetryEntry[],
	nowMs: number,
	windowMs = 60_000,
	locale: UiLocale = 'zh',
): ApiCallTimelineView {
	const safeWindowMs = Math.max(5_000, windowMs)
	const windowStart = nowMs - safeWindowMs
	const en = locale === 'en'
	const laneBuckets: Record<ApiTimelineLaneKey, ApiTimelineBar[]> = {
		llm: [],
		decision: [],
		batch: [],
		translation: [],
	}
	const activeByLane: Record<ApiTimelineLaneKey, number> = {
		llm: 0,
		decision: 0,
		batch: 0,
		translation: 0,
	}

	const MAX_BARS_PER_LANE = 100
	const MIN_VISUAL_GAP_PCT = 2.4
	for (const entry of telemetry) {
		const lane = mapTelemetryToTimelineLane(entry.kind)
		if (!lane) continue
		const atMs = Date.parse(entry.at)
		if (!Number.isFinite(atMs)) continue

		const running = entry.status === 'running'
		let startMs: number
		let endMs: number
		let durationMs: number
		if (running) {
			if (nowMs - atMs > safeWindowMs * 2) continue
			startMs = Math.min(atMs, nowMs)
			endMs = nowMs
			durationMs = Math.max(0, endMs - startMs)
		} else {
			endMs = atMs
			durationMs =
				typeof entry.latencyMs === 'number' &&
				Number.isFinite(entry.latencyMs) &&
				entry.latencyMs >= 0
					? entry.latencyMs
					: 400
			startMs = endMs - durationMs
		}

		if (endMs < windowStart || startMs > nowMs + 1000) continue
		const clampedStart = Math.max(windowStart, Math.min(nowMs, startMs))
		const clampedEnd = Math.max(clampedStart, Math.min(nowMs, endMs))
		const rawStartPct = ((clampedStart - windowStart) / safeWindowMs) * 100
		const rawEndPct = ((clampedEnd - windowStart) / safeWindowMs) * 100
		const boundedStart = Math.max(0, Math.min(100, rawStartPct))
		const boundedEnd = Math.max(boundedStart, Math.min(100, rawEndPct))
		const widthPct = Math.min(100, Math.max(0.4, boundedEnd - boundedStart))
		const startPct = Math.max(0, Math.min(100 - widthPct, boundedStart))
		const endPct = Math.min(100, startPct + widthPct)

		if (running) {
			activeByLane[lane] += 1
		}
		laneBuckets[lane].push({
			id: entry.id,
			lane,
			startPct: Number(startPct.toFixed(2)),
			endPct: Number(endPct.toFixed(2)),
			widthPct: Number(widthPct.toFixed(2)),
			slot: 0,
			status: entry.status,
			running,
			label: entry.label,
			model: entry.model ?? '',
			latencyMs: entry.latencyMs,
			durationMs: Math.round(durationMs),
		})
	}

	let inFlightCount = 0
	let totalInWindow = 0
	const lanes: ApiTimelineLane[] = API_TIMELINE_LANES.map((meta) => {
		const rawBars = laneBuckets[meta.key]
		// telemetry is newest-first; keep newest 100 and sort chronologically left-to-right
		const chronological = rawBars
			.slice(0, MAX_BARS_PER_LANE)
			.reverse()
			.sort((a, b) => a.startPct - b.startPct || a.endPct - b.endPct)
		const slotEnd: [number, number, number] = [-Infinity, -Infinity, -Infinity]
		let hasOverlap = false
		let hasTripleOverlap = false
		const bars = chronological.map((bar) => {
			let slot: 0 | 1 | 2
			if (bar.startPct >= slotEnd[0] + MIN_VISUAL_GAP_PCT) {
				slot = 0
			} else if (bar.startPct >= slotEnd[1] + MIN_VISUAL_GAP_PCT) {
				slot = 1
			} else if (bar.startPct >= slotEnd[2] + MIN_VISUAL_GAP_PCT) {
				slot = 2
			} else {
				slot =
					slotEnd[0] <= slotEnd[1] && slotEnd[0] <= slotEnd[2]
						? 0
						: slotEnd[1] <= slotEnd[2]
							? 1
							: 2
			}
			const renderedEnd = Math.max(bar.endPct, bar.startPct + bar.widthPct)
			slotEnd[slot] = Math.max(slotEnd[slot], renderedEnd)
			if (slot >= 1) hasOverlap = true
			if (slot === 2) hasTripleOverlap = true
			return slot === bar.slot ? bar : { ...bar, slot }
		})
		const activeCount = activeByLane[meta.key]
		inFlightCount += activeCount
		totalInWindow += rawBars.length
		return {
			key: meta.key,
			code: meta.code,
			label: en ? meta.labelEn : meta.labelZh,
			activeCount,
			totalInWindow: rawBars.length,
			hasOverlap,
			...(hasTripleOverlap ? { hasTripleOverlap: true } : {}),
			bars,
		}
	})

	return {
		windowSec: Math.round(safeWindowMs / 1000),
		inFlightCount,
		totalInWindow,
		lanes,
	}
}

export type ConsoleFilterKind = 'all' | AiTelemetryKind
export type MetricSeverity = 'ok' | 'warn' | 'danger'

export interface DaemonMemoryStats {
	rssBytes: number
	heapUsedBytes: number
}

export interface StoreQueueMetrics {
	depth: number
	capacity: number
	lastDrainMs: number
	totalTurns: number
}

export interface PerfSampleSnapshot {
	fps: number | null
	frameMs: number | null
	p95FrameMs: number | null
	heapMb: number | null
	heapLimitMb: number | null
	domNodes: number | null
	renderedRows: number
	totalTurns: number
	queueDepth: number
	queueCapacity: number
	lastDrainMs: number
	daemonRssMb: number | null
	daemonHeapMb: number | null
}

export interface SparklineGeometry {
	linePoints: string
	areaPoints: string
	maxMs: number
}

export interface PerfTileView {
	value: string
	aux: string
	severity: MetricSeverity
	fillPct: number
}

export interface ConsoleChipView {
	label: string
	tone: 'live' | 'paused' | 'ok' | 'alert'
}

export interface ConsoleSubsystemItem {
	key: 'helper' | 'stt' | 'llm' | 'translation' | 'batch' | 'audioIntel'
	title: string
	meta: string
	label: string
	dot: 'ok' | 'busy' | 'warn' | 'danger' | 'idle'
	textTone: 'default' | 'warn' | 'danger'
}

export interface SidebarConsolePerfView {
	hasAlert: boolean
	topLed: SubsystemHealth
	chip: ConsoleChipView
	headerSubtitle: string
	railModeText: 'MIC' | 'MIX' | 'SPK'
	railFpsText: string
	kiwyLabel: string
	kiwyPct: number
	kiwySeverity: MetricSeverity
	fpsSummary: string
	fpsSeverity: MetricSeverity
	fpsTile: PerfTileView
	domTile: PerfTileView
	memTile: PerfTileView
	latTile: PerfTileView
	heapKpiValue: string
	heapKpiSub: string
	heapKpiPct: number
	heapSeverity: MetricSeverity
	rssKpiValue: string
	rssKpiSub: string
	rssKpiPct: number
	rssSeverity: MetricSeverity
	vramKpiValue: string
	vramKpiSub: string
	domKpiValue: string
	domKpiSub: string
	queueKpiValue: string
	queueKpiSub: string
	queueKpiPct: number
	queueSeverity: MetricSeverity
	miniSpark: SparklineGeometry
	popSpark: SparklineGeometry
	subsystems: ConsoleSubsystemItem[]
}

export const FRAME_SAMPLE_CAPACITY = 30
const UNIFIED_MEMORY_BUDGET_MB = 64 * 1024
const RSS_TARGET_MB = 138
const RSS_WARN_MB = 200
const RSS_DANGER_MB = 350
const HEAP_WARN_MB = 512
const HEAP_DANGER_MB = 1024
const DOM_WARN_COUNT = 4000
const DOM_DANGER_COUNT = 6000
const LATENCY_WARN_MS = 500
const LATENCY_DANGER_MS = 1500
const BATCH_LATENCY_WARN_MS = 6000
const BATCH_LATENCY_DANGER_MS = 12000
const QUEUE_WARN_DEPTH = 64
const QUEUE_DANGER_DEPTH = 256
const FRAME_WARN_MS = 20
const FRAME_DANGER_MS = 40

export function computeNextCaptureMode(
	current: RecordingMode,
	action: 'toggle_mic' | 'toggle_speaker' | 'cycle' | RecordingMode,
): RecordingMode {
	switch (action) {
		case 'toggle_mic':
			return current === 'remote' ? 'dual' : 'remote'
		case 'toggle_speaker':
			return current === 'mic' ? 'dual' : 'mic'
		case 'cycle':
			return current === 'dual' ? 'mic' : current === 'mic' ? 'remote' : 'dual'
		default:
			return action
	}
}

export function pushFrameTimeSample(
	buffer: number[],
	sampleMs: number,
	maxSamples = FRAME_SAMPLE_CAPACITY,
): number[] {
	if (!Number.isFinite(sampleMs) || sampleMs < 0) return buffer
	const clamped = Math.min(200, sampleMs)
	const next =
		buffer.length >= maxSamples ? buffer.slice(buffer.length - maxSamples + 1) : buffer.slice()
	next.push(clamped)
	return next
}

export function summarizeFrameSamples(samples: readonly number[]): {
	fps: number | null
	avgMs: number | null
	p95Ms: number | null
	severity: MetricSeverity
} {
	if (samples.length === 0) {
		return { fps: null, avgMs: null, p95Ms: null, severity: 'ok' }
	}
	let sum = 0
	for (const value of samples) sum += value
	const avgMs = sum / samples.length
	const sorted = [...samples].sort((a, b) => a - b)
	const p95Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
	const p95Ms = sorted[p95Index] ?? avgMs
	const fps = avgMs > 0 ? Math.min(240, Math.max(1, Math.round(1000 / avgMs))) : null
	const severity: MetricSeverity =
		p95Ms >= FRAME_DANGER_MS && avgMs >= 20 ? 'danger' : p95Ms >= FRAME_WARN_MS ? 'warn' : 'ok'
	return {
		fps,
		avgMs: Number(avgMs.toFixed(1)),
		p95Ms: Number(p95Ms.toFixed(1)),
		severity,
	}
}

export function buildSparklineGeometry(
	samples: readonly number[],
	width: number,
	height: number,
	maxMs: number,
	bottomPad = 4,
	topPad = 4,
): SparklineGeometry {
	const safeMax = Math.max(1, maxMs)
	const usableHeight = Math.max(1, height - bottomPad - topPad)
	const baseline = height - bottomPad
	if (samples.length === 0) {
		const y = baseline.toFixed(1)
		return {
			linePoints: `0,${y} ${width},${y}`,
			areaPoints: `0,${height} 0,${y} ${width},${y} ${width},${height}`,
			maxMs: safeMax,
		}
	}
	const series = samples.length === 1 ? [samples[0] ?? 0, samples[0] ?? 0] : samples
	const step = width / (series.length - 1)
	const points = series.map((ms, idx) => {
		const x = idx * step
		const ratio = Math.min(1, Math.max(0, ms / safeMax))
		const y = baseline - ratio * usableHeight
		return `${x.toFixed(1)},${y.toFixed(1)}`
	})
	const linePoints = points.join(' ')
	return {
		linePoints,
		areaPoints: `0,${height} ${linePoints} ${width},${height}`,
		maxMs: safeMax,
	}
}

export function formatCountCompact(count: number | null): string {
	if (count === null || !Number.isFinite(count)) return '—'
	if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
	return String(Math.round(count))
}

export function formatMbCompact(mb: number | null): string {
	if (mb === null || !Number.isFinite(mb)) return '—'
	if (mb >= 1024) return `${(mb / 1024).toFixed(1)}G`
	return `${Math.round(mb)}M`
}

export function formatMbDetailed(mb: number | null): string {
	if (mb === null || !Number.isFinite(mb)) return '—'
	if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
	return `${mb.toFixed(1)} MB`
}

export function bytesToMb(bytes: number | null | undefined): number | null {
	if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
	return bytes / (1024 * 1024)
}

export function formatMsCompact(ms: number | null | undefined): string {
	if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
	if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
	return `${Math.round(ms)}ms`
}

function clampPct(value: number): number {
	if (!Number.isFinite(value)) return 0
	return Math.max(0, Math.min(100, Math.round(value)))
}

function severityRank(severity: MetricSeverity): number {
	return severity === 'danger' ? 2 : severity === 'warn' ? 1 : 0
}

function worstSeverity(a: MetricSeverity, b: MetricSeverity): MetricSeverity {
	if (a === 'danger' || b === 'danger') return 'danger'
	if (a === 'warn' || b === 'warn') return 'warn'
	return 'ok'
}

export function computeTotalKiwyVramMb(audioIntelHealth: AudioIntelHealth | null): number {
	if (!audioIntelHealth?.reachable) return 0
	return Math.round(audioIntelHealth.diarization.vramMb || 0)
}

function mapSubsystemDot(status: SubsystemHealth): ConsoleSubsystemItem['dot'] {
	switch (status) {
		case 'ok':
			return 'ok'
		case 'busy':
			return 'busy'
		case 'error':
			return 'danger'
		default:
			return 'idle'
	}
}

export function deriveConsolePerfView(input: {
	metrics: PerfSampleSnapshot
	frameSamples: readonly number[]
	telemetry: readonly AiTelemetryEntry[]
	summary: SystemMonitorSummary
	audioIntelHealth: AudioIntelHealth | null
	mode: RecordingMode
	isLive: boolean
	paused: boolean
	locale: UiLocale
	nowMs?: number
}): SidebarConsolePerfView {
	const en = input.locale === 'en'
	const t = (zh: string, enText: string) => (en ? enText : zh)
	const { metrics, summary, audioIntelHealth } = input

	const frameSummary = summarizeFrameSamples(input.frameSamples)
	const fpsVal = metrics.fps ?? frameSummary.fps
	const frameMsVal = metrics.frameMs ?? frameSummary.avgMs
	const p95MsVal = metrics.p95FrameMs ?? frameSummary.p95Ms
	const fpsSeverity: MetricSeverity =
		fpsVal === null
			? 'ok'
			: fpsVal < 30 ||
				  (p95MsVal !== null &&
						p95MsVal >= FRAME_DANGER_MS &&
						frameMsVal !== null &&
						frameMsVal >= 20)
				? 'danger'
				: fpsVal < 50 || (p95MsVal !== null && p95MsVal >= FRAME_WARN_MS)
					? 'warn'
					: 'ok'

	const domSeverity: MetricSeverity =
		metrics.domNodes === null
			? 'ok'
			: metrics.domNodes >= DOM_DANGER_COUNT
				? 'danger'
				: metrics.domNodes >= DOM_WARN_COUNT
					? 'warn'
					: 'ok'
	const domPct = metrics.domNodes === null ? 0 : clampPct((metrics.domNodes / 6000) * 100)

	const heapSeverity: MetricSeverity =
		metrics.heapMb === null
			? 'ok'
			: metrics.heapMb >= HEAP_DANGER_MB
				? 'danger'
				: metrics.heapMb >= HEAP_WARN_MB
					? 'warn'
					: 'ok'
	const rssSeverity: MetricSeverity =
		metrics.daemonRssMb === null
			? 'ok'
			: metrics.daemonRssMb >= RSS_DANGER_MB
				? 'danger'
				: metrics.daemonRssMb >= RSS_WARN_MB
					? 'warn'
					: 'ok'
	const memSeverity = worstSeverity(heapSeverity, rssSeverity)
	const heapPct =
		metrics.heapMb === null
			? 0
			: clampPct(
					metrics.heapLimitMb && metrics.heapLimitMb > 0
						? (metrics.heapMb / metrics.heapLimitMb) * 100
						: (metrics.heapMb / 512) * 100,
				)
	const rssPct = metrics.daemonRssMb === null ? 0 : clampPct((metrics.daemonRssMb / 320) * 100)

	const latestEntry = summary.latestEntry
	const latencyPool =
		input.telemetry.length > 0 ? input.telemetry : latestEntry ? [latestEntry] : []
	let recentRt: AiTelemetryEntry | null = null
	let recentRtIndex = Number.POSITIVE_INFINITY
	let recentBatch: AiTelemetryEntry | null = null
	let recentBatchIndex = Number.POSITIVE_INFINITY
	for (let i = 0; i < latencyPool.length; i += 1) {
		const entry = latencyPool[i]
		if (!entry || typeof entry.latencyMs !== 'number' || !isRecentTelemetry(entry, input.nowMs)) {
			continue
		}
		if (!recentRt && REALTIME_LATENCY_KINDS.has(entry.kind)) {
			recentRt = entry
			recentRtIndex = i
		} else if (!recentBatch && ASYNC_BATCH_LATENCY_KINDS.has(entry.kind)) {
			recentBatch = entry
			recentBatchIndex = i
		}
		if (recentRt && recentBatch) break
	}

	const rtLatencyMs = typeof recentRt?.latencyMs === 'number' ? recentRt.latencyMs : null
	const batchLatencyMs = typeof recentBatch?.latencyMs === 'number' ? recentBatch.latencyMs : null
	const rtLatSeverity: MetricSeverity =
		rtLatencyMs === null
			? 'ok'
			: rtLatencyMs >= LATENCY_DANGER_MS
				? 'danger'
				: rtLatencyMs >= LATENCY_WARN_MS
					? 'warn'
					: 'ok'
	const batchLatSeverity: MetricSeverity =
		batchLatencyMs === null
			? 'ok'
			: batchLatencyMs >= BATCH_LATENCY_DANGER_MS
				? 'danger'
				: batchLatencyMs >= BATCH_LATENCY_WARN_MS
					? 'warn'
					: 'ok'
	const latBaseSeverity = worstSeverity(rtLatSeverity, batchLatSeverity)
	const queueSeverity: MetricSeverity =
		metrics.queueDepth >= QUEUE_DANGER_DEPTH
			? 'danger'
			: metrics.queueDepth >= QUEUE_WARN_DEPTH
				? 'warn'
				: 'ok'
	const latSeverity = worstSeverity(latBaseSeverity, queueSeverity)

	let displayLatencyMs: number | null =
		typeof latestEntry?.latencyMs === 'number' ? latestEntry.latencyMs : null
	let latPct =
		metrics.queueDepth > 0 ? clampPct((metrics.queueDepth / metrics.queueCapacity) * 100) : 0
	if (recentRt !== null && recentBatch !== null) {
		const useRt =
			severityRank(rtLatSeverity) > severityRank(batchLatSeverity) ||
			(severityRank(rtLatSeverity) === severityRank(batchLatSeverity) &&
				recentRtIndex <= recentBatchIndex)
		if (useRt && rtLatencyMs !== null) {
			displayLatencyMs = rtLatencyMs
			latPct = clampPct((rtLatencyMs / LATENCY_DANGER_MS) * 100)
		} else if (batchLatencyMs !== null) {
			displayLatencyMs = batchLatencyMs
			latPct = clampPct((batchLatencyMs / BATCH_LATENCY_DANGER_MS) * 100)
		}
	} else if (rtLatencyMs !== null) {
		displayLatencyMs = rtLatencyMs
		latPct = clampPct((rtLatencyMs / LATENCY_DANGER_MS) * 100)
	} else if (batchLatencyMs !== null) {
		displayLatencyMs = batchLatencyMs
		latPct = clampPct((batchLatencyMs / BATCH_LATENCY_DANGER_MS) * 100)
	}
	const queuePct =
		metrics.queueCapacity > 0 ? clampPct((metrics.queueDepth / metrics.queueCapacity) * 100) : 0

	const vramMb = computeTotalKiwyVramMb(audioIntelHealth)
	const kiwyPct = vramMb > 0 ? clampPct((vramMb / UNIFIED_MEMORY_BUDGET_MB) * 100) : 0
	const kiwySeverity: MetricSeverity =
		summary.subsystems.audioIntel.status === 'error'
			? 'danger'
			: kiwyPct >= 88
				? 'danger'
				: kiwyPct >= 72
					? 'warn'
					: 'ok'

	const hasAlert =
		summary.hasError ||
		fpsSeverity === 'danger' ||
		memSeverity === 'danger' ||
		latSeverity === 'danger' ||
		kiwySeverity === 'danger'
	const topLed: SubsystemHealth = hasAlert
		? 'error'
		: summary.anyBusy
			? 'busy'
			: summary.subsystems.daemon.status === 'error'
				? 'error'
				: 'ok'

	const chip: ConsoleChipView = hasAlert
		? { label: t('预警', 'ALERT'), tone: 'alert' }
		: input.paused
			? { label: t('暂停', 'HOLD'), tone: 'paused' }
			: input.isLive
				? { label: 'LIVE', tone: 'live' }
				: { label: t('就绪', 'READY'), tone: 'ok' }

	const sparkMaxMs = fpsSeverity === 'danger' ? 35 : fpsSeverity === 'warn' ? 24 : 16
	const miniSpark = buildSparklineGeometry(input.frameSamples.slice(-16), 80, 12, sparkMaxMs, 1, 1)
	const popSpark = buildSparklineGeometry(input.frameSamples, 420, 62, sparkMaxMs, 4, 4)

	const rssPart =
		metrics.daemonRssMb !== null ? ` · RSS ${formatMbDetailed(metrics.daemonRssMb)}` : ''
	const headerSubtitle = `Daemon SQLite${rssPart} · Helper ${summary.subsystems.helper.meta}`

	const vramDisplay =
		vramMb >= 1024
			? `${(vramMb / 1024).toFixed(1)} GB`
			: vramMb > 0
				? `${vramMb} MB`
				: summary.subsystems.audioIntel.status === 'ok' ||
					  summary.subsystems.audioIntel.status === 'busy'
					? summary.subsystems.audioIntel.meta
					: '—'

	const kiwyCompact =
		summary.subsystems.audioIntel.status === 'ok' || summary.subsystems.audioIntel.status === 'busy'
			? `${summary.subsystems.audioIntel.label} · ${summary.subsystems.audioIntel.meta}`
			: summary.subsystems.audioIntel.label

	const subsystems: ConsoleSubsystemItem[] = (
		[
			{ key: 'helper', title: t('Helper 音频', 'Audio Helper'), node: summary.subsystems.helper },
			{ key: 'stt', title: t('STT 引擎', 'STT Engine'), node: summary.subsystems.stt },
			{ key: 'llm', title: t('LLM 编排', 'LLM Engine'), node: summary.subsystems.llm },
			{
				key: 'translation',
				title: t('翻译引擎', 'Translation'),
				node: summary.subsystems.translation,
			},
			{ key: 'batch', title: t('Batch 精校', 'Batch Calibrate'), node: summary.subsystems.batch },
			{
				key: 'audioIntel',
				title: t('Kiwy 声纹', 'Kiwy Audio'),
				node: summary.subsystems.audioIntel,
			},
		] as const
	).map((item) => ({
		key: item.key,
		title: item.title,
		meta: item.node.meta,
		label: item.node.label,
		dot:
			item.key === 'audioIntel' && kiwySeverity === 'warn' && item.node.status !== 'error'
				? 'warn'
				: mapSubsystemDot(item.node.status),
		textTone:
			item.node.status === 'error'
				? 'danger'
				: item.key === 'audioIntel' && kiwySeverity === 'warn'
					? 'warn'
					: 'default',
	}))

	return {
		hasAlert,
		topLed,
		chip,
		headerSubtitle,
		railModeText: input.mode === 'dual' ? 'MIX' : input.mode === 'mic' ? 'MIC' : 'SPK',
		railFpsText: fpsVal !== null ? String(fpsVal) : '—',
		kiwyLabel: kiwyCompact,
		kiwyPct,
		kiwySeverity,
		fpsSummary:
			fpsVal !== null
				? `${fpsVal} FPS${p95MsVal !== null ? ` · p95 ${p95MsVal.toFixed(1)}ms` : ''}`
				: t('按需采样', 'Idle'),
		fpsSeverity,
		fpsTile: {
			value: fpsVal !== null ? String(fpsVal) : '—',
			aux: frameMsVal !== null ? `${frameMsVal.toFixed(1)}ms` : t('待命', 'idle'),
			severity: fpsSeverity,
			fillPct: fpsVal !== null ? clampPct((fpsVal / 120) * 100) : 0,
		},
		domTile: {
			value: formatCountCompact(metrics.domNodes),
			aux: `${metrics.renderedRows}/${formatCountCompact(metrics.totalTurns)}`,
			severity: domSeverity,
			fillPct: domPct,
		},
		memTile: {
			value: formatMbCompact(metrics.heapMb),
			aux: `D:${formatMbCompact(metrics.daemonRssMb)}`,
			severity: memSeverity,
			fillPct: Math.max(heapPct, Math.min(100, rssPct)),
		},
		latTile: {
			value: formatMsCompact(displayLatencyMs),
			aux: `Q:${metrics.queueDepth}`,
			severity: latSeverity,
			fillPct: latPct,
		},
		heapKpiValue: formatMbDetailed(metrics.heapMb),
		heapKpiSub:
			metrics.heapLimitMb !== null
				? `${t('上限', 'Limit')} ${formatMbDetailed(metrics.heapLimitMb)}`
				: t('仅 Chromium 可读', 'Chromium only'),
		heapKpiPct: metrics.heapMb !== null ? Math.max(4, heapPct) : 0,
		heapSeverity,
		rssKpiValue: formatMbDetailed(metrics.daemonRssMb),
		rssKpiSub: `${t('目标', 'Target')} < ${RSS_TARGET_MB} MB`,
		rssKpiPct: metrics.daemonRssMb !== null ? Math.max(4, rssPct) : 0,
		rssSeverity,
		vramKpiValue: vramDisplay,
		vramKpiSub:
			vramMb > 0
				? t('64 GB 统一内存', '64 GB unified memory')
				: summary.subsystems.audioIntel.label,
		domKpiValue: metrics.domNodes !== null ? metrics.domNodes.toLocaleString() : '—',
		domKpiSub: `${t('虚拟挂载', 'Virtual rows')} ${metrics.renderedRows} / ${metrics.totalTurns.toLocaleString()}`,
		queueKpiValue: `${metrics.queueDepth} / ${metrics.queueCapacity}`,
		queueKpiSub:
			metrics.queueDepth >= QUEUE_WARN_DEPTH
				? `${t('排空', 'Drain')} ${metrics.lastDrainMs.toFixed(1)} ms · ${t('积压', 'Backlog')}`
				: `${t('排空', 'Drain')} ${metrics.lastDrainMs.toFixed(2)} ${t('ms/帧', 'ms/frame')}`,
		queueKpiPct: metrics.queueDepth > 0 ? Math.max(4, queuePct) : 3,
		queueSeverity,
		miniSpark,
		popSpark,
		subsystems,
	}
}
