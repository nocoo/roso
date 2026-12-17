import type {
	StatsDailyPoint,
	StatsMeetingRow,
	UiLocale,
	UsageCategory,
	UsageCategoryBreakdown,
} from '../../shared/types.ts'

export type UsageMetricMode = 'requests' | 'tokens' | 'latency' | 'audio'
export type DailyChartMetric = 'requests' | 'tokens' | 'duration' | 'meetings'
export type StatsMeetingSortKey = 'recent' | 'duration' | 'requests' | 'tokens' | 'chars'

export const USAGE_CATEGORY_ORDER: readonly UsageCategory[] = [
	'llm_workspace',
	'llm_notes',
	'llm_translation',
	'llm_copilot',
	'llm_plugin',
	'stt_stream',
	'stt_batch',
	'live_translate',
	'diarization',
	'turn_detection',
	'audio_jev',
]

export interface UsageCategoryMeta {
	category: UsageCategory
	label: string
	shortLabel: string
	group: 'llm' | 'speech' | 'audio_intel'
	colorIndex: number
}

const CATEGORY_META_TABLE: Record<
	UsageCategory,
	{
		zh: string
		en: string
		shortZh: string
		shortEn: string
		group: 'llm' | 'speech' | 'audio_intel'
		colorIndex: number
	}
> = {
	llm_workspace: {
		zh: 'Workspace 编排',
		en: 'Workspace AI',
		shortZh: '编排',
		shortEn: 'Work',
		group: 'llm',
		colorIndex: 0,
	},
	llm_notes: {
		zh: '纪要成稿 / 重写',
		en: 'Notes Synthesis',
		shortZh: '纪要',
		shortEn: 'Notes',
		group: 'llm',
		colorIndex: 3,
	},
	llm_translation: {
		zh: '逐句文本翻译',
		en: 'Text Translation',
		shortZh: '翻译',
		shortEn: 'Trans',
		group: 'llm',
		colorIndex: 2,
	},
	llm_copilot: {
		zh: 'Copilot 问答',
		en: 'Copilot Chat',
		shortZh: '问答',
		shortEn: 'Chat',
		group: 'llm',
		colorIndex: 7,
	},
	llm_plugin: {
		zh: '插件交付物 LLM',
		en: 'Plugin LLM',
		shortZh: '插件',
		shortEn: 'Plugin',
		group: 'llm',
		colorIndex: 6,
	},
	stt_stream: {
		zh: '实时流式转录',
		en: 'Streaming STT',
		shortZh: '流式STT',
		shortEn: 'Stream',
		group: 'speech',
		colorIndex: 8,
	},
	stt_batch: {
		zh: '批量精修校准',
		en: 'Batch STT',
		shortZh: '校准STT',
		shortEn: 'Batch',
		group: 'speech',
		colorIndex: 4,
	},
	live_translate: {
		zh: '实时语音同传',
		en: 'Live Interpret',
		shortZh: '同传',
		shortEn: 'LiveTr',
		group: 'speech',
		colorIndex: 1,
	},
	diarization: {
		zh: '说话人分离',
		en: 'Diarization',
		shortZh: '分离',
		shortEn: 'Diar',
		group: 'audio_intel',
		colorIndex: 5,
	},
	turn_detection: {
		zh: 'ATD 轮次分段',
		en: 'ATD Turn Split',
		shortZh: 'ATD',
		shortEn: 'ATD',
		group: 'audio_intel',
		colorIndex: 9,
	},
	audio_jev: {
		zh: 'Audio-Jev 语调',
		en: 'Audio-Jev Tone',
		shortZh: '声学',
		shortEn: 'Jev',
		group: 'audio_intel',
		colorIndex: 10,
	},
}

export function getUsageCategoryMeta(
	category: UsageCategory,
	locale: UiLocale = 'zh',
): UsageCategoryMeta {
	const entry = CATEGORY_META_TABLE[category]
	const en = locale === 'en'
	return {
		category,
		label: en ? entry.en : entry.zh,
		shortLabel: en ? entry.shortEn : entry.shortZh,
		group: entry.group,
		colorIndex: entry.colorIndex,
	}
}

export function formatCompactNumber(n: number): string {
	const safe = Number.isFinite(n) ? Math.max(0, n) : 0
	if (safe < 1000) return String(Math.round(safe))
	if (safe < 10_000) return `${(safe / 1000).toFixed(1).replace(/\.0$/, '')}k`
	if (safe < 1_000_000) return `${Math.round(safe / 1000)}k`
	return `${(safe / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
}

export function formatCompactBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
	if (bytes < 1024) return `${Math.round(bytes)} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatAudioLength(ms: number, locale: UiLocale = 'zh'): string {
	const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0
	if (safeMs === 0) return locale === 'en' ? '0s' : '0秒'
	if (safeMs < 1000) return `${Math.round(safeMs)}ms`
	const totalSec = Math.round(safeMs / 1000)
	return formatDurationSummary(totalSec, locale)
}

export function formatDurationSummary(sec: number, locale: UiLocale = 'zh'): string {
	const safe = Number.isFinite(sec) ? Math.max(0, Math.round(sec)) : 0
	const en = locale === 'en'
	if (safe < 60) return en ? `${safe}s` : `${safe}秒`
	const mins = Math.floor(safe / 60)
	const remSec = safe % 60
	if (mins < 60) {
		return remSec > 0 && mins < 10
			? en
				? `${mins}m ${remSec}s`
				: `${mins}分${remSec}秒`
			: en
				? `${mins}m`
				: `${mins}分钟`
	}
	const hrs = Math.floor(mins / 60)
	const remMin = mins % 60
	return remMin > 0
		? en
			? `${hrs}h ${remMin}m`
			: `${hrs}小时${remMin}分`
		: en
			? `${hrs}h`
			: `${hrs}小时`
}

export function formatLatencyMs(ms: number): string {
	const safe = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0
	if (safe === 0) return '—'
	if (safe < 1000) return `${safe}ms`
	return `${(safe / 1000).toFixed(1)}s`
}

export interface UsageSegmentItem {
	category: UsageCategory
	label: string
	shortLabel: string
	value: number
	sharePct: number
	colorIndex: number
	formattedValue: string
}

export function buildUsageSegments(
	byCategory: readonly UsageCategoryBreakdown[],
	metric: UsageMetricMode,
	locale: UiLocale = 'zh',
): UsageSegmentItem[] {
	const orderRank = new Map(USAGE_CATEGORY_ORDER.map((c, idx) => [c, idx]))
	const metricValue = (item: UsageCategoryBreakdown): number => {
		switch (metric) {
			case 'tokens':
				return item.totalTokens
			case 'latency':
				return item.totalLatencyMs
			case 'audio':
				return item.audioMs + item.outputAudioMs
			case 'requests':
				return item.requests
		}
	}

	const positive = byCategory
		.map((item) => ({ item, value: metricValue(item) }))
		.filter((entry) => entry.value > 0)
		.sort(
			(a, b) =>
				b.value - a.value ||
				(orderRank.get(a.item.category) ?? 99) - (orderRank.get(b.item.category) ?? 99),
		)

	const total = positive.reduce((sum, entry) => sum + entry.value, 0)
	if (total <= 0) return []

	return positive.map(({ item, value }) => {
		const meta = getUsageCategoryMeta(item.category, locale)
		const formattedValue =
			metric === 'tokens'
				? formatCompactNumber(value)
				: metric === 'latency'
					? formatLatencyMs(value)
					: metric === 'audio'
						? formatAudioLength(value, locale)
						: String(value)
		return {
			category: item.category,
			label: meta.label,
			shortLabel: meta.shortLabel,
			value,
			sharePct: Math.max(1, Math.round((value / total) * 100)),
			colorIndex: meta.colorIndex,
			formattedValue,
		}
	})
}

export function sortStatsMeetings(
	rows: readonly StatsMeetingRow[],
	sortBy: StatsMeetingSortKey,
): StatsMeetingRow[] {
	const copy = [...rows]
	copy.sort((a, b) => {
		switch (sortBy) {
			case 'duration':
				return b.durationSec - a.durationSec || b.createdAt.localeCompare(a.createdAt)
			case 'requests':
				return b.requests - a.requests || b.totalTokens - a.totalTokens
			case 'tokens':
				return b.totalTokens - a.totalTokens || b.requests - a.requests
			case 'chars':
				return b.transcriptChars - a.transcriptChars || b.durationSec - a.durationSec
			default:
				return b.createdAt.localeCompare(a.createdAt)
		}
	})
	return copy
}

export interface DailyChartBarItem {
	date: string
	shortDate: string
	value: number
	pct: number
	formattedValue: string
}

export function computeDailyChartBars(
	points: readonly StatsDailyPoint[],
	metric: DailyChartMetric,
	locale: UiLocale = 'zh',
): DailyChartBarItem[] {
	if (points.length === 0) return []
	const metricValue = (p: StatsDailyPoint): number => {
		switch (metric) {
			case 'tokens':
				return p.totalTokens
			case 'duration':
				return p.durationSec
			case 'meetings':
				return p.meetings
			case 'requests':
				return p.requests
		}
	}
	const values = points.map(metricValue)
	const maxVal = Math.max(1, ...values)
	return points.map((p, idx) => {
		const value = values[idx] ?? 0
		const formattedValue =
			metric === 'tokens'
				? formatCompactNumber(value)
				: metric === 'duration'
					? formatDurationSummary(value, locale)
					: String(value)
		return {
			date: p.date,
			shortDate: p.date.slice(5),
			value,
			pct: value > 0 ? Math.max(6, Math.round((value / maxVal) * 100)) : 0,
			formattedValue,
		}
	})
}
