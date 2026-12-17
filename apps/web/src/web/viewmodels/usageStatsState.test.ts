import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
	StatsDailyPoint,
	StatsMeetingRow,
	UsageCategoryBreakdown,
} from '../../shared/types.ts'
import {
	buildUsageSegments,
	computeDailyChartBars,
	formatAudioLength,
	formatCompactBytes,
	formatCompactNumber,
	formatDurationSummary,
	formatLatencyMs,
	getUsageCategoryMeta,
	sortStatsMeetings,
	USAGE_CATEGORY_ORDER,
} from './usageStatsState.ts'

describe('usageStatsState pure ViewModel helpers', () => {
	it('returns localized metadata for every UsageCategory in zh and en', () => {
		for (const cat of USAGE_CATEGORY_ORDER) {
			const zh = getUsageCategoryMeta(cat, 'zh')
			const en = getUsageCategoryMeta(cat, 'en')
			assert.equal(zh.category, cat)
			assert.ok(zh.label.length > 0)
			assert.ok(zh.shortLabel.length > 0)
			assert.ok(en.label.length > 0)
			assert.ok(en.shortLabel.length > 0)
			assert.ok(zh.colorIndex >= 0)
		}
		assert.equal(getUsageCategoryMeta('llm_copilot', 'zh').label, 'Rosō AI 问答')
		assert.equal(getUsageCategoryMeta('llm_copilot', 'en').label, 'Rosō AI Chat')
	})

	it('formats compact numbers, bytes, audio length, duration, and latencies', () => {
		assert.equal(formatCompactNumber(-5), '0')
		assert.equal(formatCompactNumber(420), '420')
		assert.equal(formatCompactNumber(1500), '1.5k')
		assert.equal(formatCompactNumber(2000), '2k')
		assert.equal(formatCompactNumber(42_500), '43k')
		assert.equal(formatCompactNumber(1_250_000), '1.25M')

		assert.equal(formatCompactBytes(0), '0 B')
		assert.equal(formatCompactBytes(512), '512 B')
		assert.equal(formatCompactBytes(1536), '1.5 KB')
		assert.equal(formatCompactBytes(2 * 1024 * 1024), '2.0 MB')
		assert.equal(formatCompactBytes(1.5 * 1024 * 1024 * 1024), '1.50 GB')

		assert.equal(formatAudioLength(0, 'zh'), '0秒')
		assert.equal(formatAudioLength(0, 'en'), '0s')
		assert.equal(formatAudioLength(450, 'zh'), '450ms')
		assert.equal(formatAudioLength(95_000, 'zh'), '1分35秒')
		assert.equal(formatAudioLength(95_000, 'en'), '1m 35s')

		assert.equal(formatDurationSummary(45, 'zh'), '45秒')
		assert.equal(formatDurationSummary(45, 'en'), '45s')
		assert.equal(formatDurationSummary(1200, 'zh'), '20分钟')
		assert.equal(formatDurationSummary(1200, 'en'), '20m')
		assert.equal(formatDurationSummary(3600, 'zh'), '1小时')
		assert.equal(formatDurationSummary(3600, 'en'), '1h')
		assert.equal(formatDurationSummary(5400, 'zh'), '1小时30分')
		assert.equal(formatDurationSummary(5400, 'en'), '1h 30m')

		assert.equal(formatLatencyMs(0), '—')
		assert.equal(formatLatencyMs(340), '340ms')
		assert.equal(formatLatencyMs(1850), '1.9s')
	})

	it('builds proportional usage segments across requests, tokens, latency, and audio metrics', () => {
		const categories: UsageCategoryBreakdown[] = [
			{
				category: 'llm_workspace',
				requests: 3,
				errors: 0,
				toolCalls: 4,
				inputTokens: 1500,
				outputTokens: 500,
				cachedTokens: 300,
				totalTokens: 2000,
				estimatedTokens: false,
				inputChars: 3000,
				outputChars: 800,
				audioMs: 0,
				outputAudioMs: 0,
				inputBytes: 0,
				outputBytes: 0,
				totalLatencyMs: 1500,
				avgLatencyMs: 500,
				maxLatencyMs: 700,
			},
			{
				category: 'stt_stream',
				requests: 2,
				errors: 0,
				toolCalls: 0,
				inputTokens: 0,
				outputTokens: 0,
				cachedTokens: 0,
				totalTokens: 0,
				estimatedTokens: false,
				inputChars: 0,
				outputChars: 600,
				audioMs: 120_000,
				outputAudioMs: 0,
				inputBytes: 3_840_000,
				outputBytes: 0,
				totalLatencyMs: 0,
				avgLatencyMs: 0,
				maxLatencyMs: 0,
			},
		]

		const byReq = buildUsageSegments(categories, 'requests', 'zh')
		assert.equal(byReq.length, 2)
		assert.equal(byReq[0]?.category, 'llm_workspace')
		assert.equal(byReq[0]?.sharePct, 60)

		const byTok = buildUsageSegments(categories, 'tokens', 'en')
		assert.equal(byTok.length, 1)
		assert.equal(byTok[0]?.formattedValue, '2k')

		const byLat = buildUsageSegments(categories, 'latency', 'zh')
		assert.equal(byLat.length, 1)
		assert.equal(byLat[0]?.formattedValue, '1.5s')

		const byAudio = buildUsageSegments(categories, 'audio', 'zh')
		assert.equal(byAudio.length, 1)
		assert.equal(byAudio[0]?.category, 'stt_stream')
		assert.equal(byAudio[0]?.formattedValue, '2分钟')

		assert.deepEqual(buildUsageSegments([], 'requests', 'zh'), [])
	})

	it('sorts stats meetings and computes daily chart bars cleanly', () => {
		const rows: StatsMeetingRow[] = [
			{
				id: 'm1',
				title: 'A',
				scene: '周会',
				status: 'completed',
				mode: 'dual',
				durationSec: 120,
				turnCount: 4,
				transcriptChars: 300,
				audioBytes: 1000,
				artifactBytes: 0,
				requests: 8,
				errors: 0,
				totalTokens: 900,
				audioMs: 120_000,
				avgLatencyMs: 300,
				createdAt: '2026-12-10T10:00:00Z',
			},
			{
				id: 'm2',
				title: 'B',
				scene: '技术评审',
				status: 'completed',
				mode: 'mic',
				durationSec: 600,
				turnCount: 10,
				transcriptChars: 1200,
				audioBytes: 5000,
				artifactBytes: 200,
				requests: 3,
				errors: 0,
				totalTokens: 2500,
				audioMs: 600_000,
				avgLatencyMs: 400,
				createdAt: '2026-12-12T10:00:00Z',
			},
		]

		assert.equal(sortStatsMeetings(rows, 'recent')[0]?.id, 'm2')
		assert.equal(sortStatsMeetings(rows, 'duration')[0]?.id, 'm2')
		assert.equal(sortStatsMeetings(rows, 'requests')[0]?.id, 'm1')
		assert.equal(sortStatsMeetings(rows, 'tokens')[0]?.id, 'm2')
		assert.equal(sortStatsMeetings(rows, 'chars')[0]?.id, 'm2')

		assert.deepEqual(computeDailyChartBars([], 'requests', 'zh'), [])
		const points: StatsDailyPoint[] = [
			{
				date: '2026-12-15',
				meetings: 1,
				durationSec: 120,
				requests: 0,
				errors: 0,
				totalTokens: 500,
				audioMs: 0,
			},
			{
				date: '2026-12-16',
				meetings: 3,
				durationSec: 600,
				requests: 10,
				errors: 1,
				totalTokens: 2000,
				audioMs: 600_000,
			},
		]
		const reqBars = computeDailyChartBars(points, 'requests', 'zh')
		assert.equal(reqBars[0]?.pct, 0)
		assert.equal(reqBars[1]?.pct, 100)
		assert.equal(reqBars[1]?.shortDate, '12-16')

		assert.equal(computeDailyChartBars(points, 'tokens', 'en')[1]?.formattedValue, '2k')
		assert.equal(computeDailyChartBars(points, 'duration', 'en')[1]?.formattedValue, '10m')
		assert.equal(computeDailyChartBars(points, 'meetings', 'zh')[1]?.formattedValue, '3')
	})
})
