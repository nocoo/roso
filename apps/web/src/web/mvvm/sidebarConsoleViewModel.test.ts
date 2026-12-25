import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AiTelemetryEntry, AudioIntelHealth } from '../../shared/types.ts'
import { summarizeSystemMonitor } from '../viewmodels/sessionState.ts'
import {
	buildSparklineGeometry,
	bytesToMb,
	computeNextCaptureMode,
	computeTotalKiwyVramMb,
	deriveApiCallTimeline,
	deriveConsolePerfView,
	FRAME_SAMPLE_CAPACITY,
	formatCountCompact,
	formatMbCompact,
	formatMbDetailed,
	formatMsCompact,
	pushFrameTimeSample,
	summarizeFrameSamples,
} from './sidebarConsoleViewModel.ts'

const reachableHealth: AudioIntelHealth = {
	reachable: true,
	gatewayUrl: 'http://127.0.0.1:37070/v1',
	diarization: {
		ready: true,
		model: 'nemotron-3-diarization-8bit',
		activeSessions: 1,
		vramMb: 25_600,
	},
}

describe('sidebarConsoleViewModel', () => {
	it('computes optimistic capture mode transitions consistently', () => {
		assert.equal(computeNextCaptureMode('dual', 'toggle_mic'), 'remote')
		assert.equal(computeNextCaptureMode('remote', 'toggle_mic'), 'dual')
		assert.equal(computeNextCaptureMode('mic', 'toggle_mic'), 'remote')

		assert.equal(computeNextCaptureMode('dual', 'toggle_speaker'), 'mic')
		assert.equal(computeNextCaptureMode('mic', 'toggle_speaker'), 'dual')
		assert.equal(computeNextCaptureMode('remote', 'toggle_speaker'), 'mic')

		assert.equal(computeNextCaptureMode('dual', 'cycle'), 'mic')
		assert.equal(computeNextCaptureMode('mic', 'cycle'), 'remote')
		assert.equal(computeNextCaptureMode('remote', 'cycle'), 'dual')

		assert.equal(computeNextCaptureMode('mic', 'remote'), 'remote')
	})

	it('maintains a bounded ring buffer and summarizes frame time stats', () => {
		let buf: number[] = []
		buf = pushFrameTimeSample(buf, -1)
		buf = pushFrameTimeSample(buf, Number.NaN)
		assert.deepEqual(buf, [])

		for (let i = 0; i < FRAME_SAMPLE_CAPACITY + 5; i += 1) {
			buf = pushFrameTimeSample(buf, i === 0 ? 999 : 8.3)
		}
		assert.equal(buf.length, FRAME_SAMPLE_CAPACITY)
		assert.deepEqual(summarizeFrameSamples([]), {
			fps: null,
			avgMs: null,
			p95Ms: null,
			severity: 'ok',
		})

		const ok = summarizeFrameSamples([8, 8.2, 8.4, 8.1])
		assert.equal(ok.fps, 122)
		assert.equal(ok.severity, 'ok')

		const warn = summarizeFrameSamples([15, 16, 20.5, 22])
		assert.equal(warn.severity, 'warn')

		const singleSpike = summarizeFrameSamples([8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 42])
		assert.equal(singleSpike.severity, 'warn')

		const danger = summarizeFrameSamples([28, 36, 42, 46])
		assert.equal(danger.severity, 'danger')
		assert.equal(summarizeFrameSamples([0, 0]).fps, null)
	})

	it('builds SVG sparkline points for empty, single, and multi-sample series', () => {
		const empty = buildSparklineGeometry([], 100, 20, 16)
		assert.equal(empty.linePoints, '0,16.0 100,16.0')
		assert.equal(empty.areaPoints, '0,20 0,16.0 100,16.0 100,20')

		const single = buildSparklineGeometry([8], 100, 20, 16, 2, 2)
		assert.equal(single.linePoints.split(' ').length, 2)

		const multi = buildSparklineGeometry([0, 8, 16, 32], 100, 20, 16, 2, 2)
		assert.equal(multi.linePoints.startsWith('0.0,18.0 '), true)
		assert.equal(multi.linePoints.endsWith('100.0,2.0'), true)
	})

	it('formats byte, count, and duration metrics cleanly', () => {
		assert.equal(bytesToMb(null), null)
		assert.equal(bytesToMb(-5), null)
		assert.equal(Math.abs((bytesToMb(1024 * 1024 * 114.4) ?? 0) - 114.4) < 0.01, true)

		assert.equal(formatCountCompact(null), '—')
		assert.equal(formatCountCompact(412), '412')
		assert.equal(formatCountCompact(1397), '1.4k')

		assert.equal(formatMbCompact(null), '—')
		assert.equal(formatMbCompact(14.4), '14M')
		assert.equal(formatMbCompact(2048), '2.0G')

		assert.equal(formatMbDetailed(null), '—')
		assert.equal(formatMbDetailed(114.44), '114.4 MB')
		assert.equal(formatMbDetailed(2048), '2.00 GB')

		assert.equal(formatMsCompact(null), '—')
		assert.equal(formatMsCompact(82), '82ms')
		assert.equal(formatMsCompact(1240), '1.2s')
	})

	it('computes Kiwy VRAM and derives cohesive live and alert perf views', () => {
		assert.equal(computeTotalKiwyVramMb(null), 0)
		assert.equal(computeTotalKiwyVramMb({ ...reachableHealth, reachable: false }), 0)
		assert.equal(computeTotalKiwyVramMb(reachableHealth), 25_600)

		const telemetry: AiTelemetryEntry[] = [
			{
				id: 't1',
				kind: 'batch',
				status: 'ok',
				label: 'Batch 精校上屏',
				latencyMs: 82,
				at: '2026-12-21T10:00:00.000Z',
			},
		]
		const summary = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: true,
			audioIntelHealth: reachableHealth,
			daemonError: null,
			telemetry,
			aiStatus: { busy: false, label: '待命', countdown: 15 },
			locale: 'zh',
		})

		const liveView = deriveConsolePerfView({
			metrics: {
				fps: 120,
				frameMs: 0.5,
				p95FrameMs: 0.7,
				heapMb: 14.4,
				heapLimitMb: 2048,
				domNodes: 1397,
				renderedRows: 32,
				totalTurns: 2000,
				queueDepth: 0,
				queueCapacity: 1024,
				lastDrainMs: 0.02,
				daemonRssMb: 114.4,
				daemonHeapMb: 42.1,
			},
			frameSamples: [0.4, 0.5, 0.6, 0.5],
			telemetry,
			summary,
			audioIntelHealth: reachableHealth,
			mode: 'remote',
			isLive: true,
			paused: false,
			locale: 'zh',
		})

		assert.equal(liveView.hasAlert, false)
		assert.deepEqual(liveView.chip, { label: 'LIVE', tone: 'live' })
		assert.equal(liveView.railModeText, 'SPK')
		assert.equal(liveView.railFpsText, '120')
		assert.equal(liveView.headerSubtitle, 'Daemon SQLite · RSS 114.4 MB · Helper :47068')
		assert.equal(liveView.memTile.aux, 'D:114M')
		assert.equal(liveView.latTile.value, '82ms')
		assert.equal(liveView.latTile.aux, 'Q:0')
		assert.equal(liveView.vramKpiValue, '25.0 GB')
		assert.equal(liveView.subsystems.length, 6)

		const highVramHealth: AudioIntelHealth = {
			...reachableHealth,
			diarization: { ...reachableHealth.diarization, vramMb: 48_000 },
		}
		const alertSummary = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: false,
			audioIntelHealth: highVramHealth,
			daemonError: 'boom',
			telemetry: [
				{
					id: 't2',
					kind: 'batch',
					status: 'fallback',
					label: 'Batch fallback',
					latencyMs: 1800,
					at: '2026-12-21T10:01:00.000Z',
				},
			],
			aiStatus: { busy: true, label: '运行中', countdown: 5 },
			locale: 'en',
		})

		const alertView = deriveConsolePerfView({
			metrics: {
				fps: 24,
				frameMs: 41.7,
				p95FrameMs: 48.2,
				heapMb: 1200,
				heapLimitMb: 2048,
				domNodes: 6500,
				renderedRows: 48,
				totalTurns: 8000,
				queueDepth: 300,
				queueCapacity: 1024,
				lastDrainMs: 4.5,
				daemonRssMb: 380,
				daemonHeapMb: 210,
			},
			frameSamples: [24, 28, 30, 32],
			telemetry: [],
			summary: alertSummary,
			audioIntelHealth: highVramHealth,
			mode: 'dual',
			isLive: true,
			paused: false,
			locale: 'en',
		})

		assert.equal(alertView.hasAlert, true)
		assert.equal(alertView.topLed, 'error')
		assert.deepEqual(alertView.chip, { label: 'ALERT', tone: 'alert' })
		assert.equal(alertView.railModeText, 'MIX')
		assert.equal(alertView.fpsSeverity, 'danger')
		assert.equal(alertView.domTile.severity, 'danger')
		assert.equal(alertView.memTile.severity, 'danger')
		assert.equal(alertView.latTile.severity, 'danger')
		assert.equal(alertView.queueSeverity, 'danger')
		assert.equal(alertView.queueKpiSub.includes('Backlog'), true)
		assert.equal(alertView.subsystems.find((s) => s.key === 'audioIntel')?.textTone, 'warn')
	})

	it('handles paused, idle, and unavailable Chromium memory metrics gracefully', () => {
		const idleSummary = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: false,
			audioIntelHealth: null,
			daemonError: null,
			telemetry: [],
			aiStatus: { busy: false, label: '待命', countdown: 15 },
			locale: 'zh',
		})
		const pausedView = deriveConsolePerfView({
			metrics: {
				fps: null,
				frameMs: null,
				p95FrameMs: null,
				heapMb: null,
				heapLimitMb: null,
				domNodes: null,
				renderedRows: 0,
				totalTurns: 0,
				queueDepth: 0,
				queueCapacity: 1024,
				lastDrainMs: 0,
				daemonRssMb: null,
				daemonHeapMb: null,
			},
			frameSamples: [],
			telemetry: [],
			summary: idleSummary,
			audioIntelHealth: null,
			mode: 'mic',
			isLive: false,
			paused: true,
			locale: 'zh',
		})
		assert.deepEqual(pausedView.chip, { label: '暂停', tone: 'paused' })
		assert.equal(pausedView.railModeText, 'MIC')
		assert.equal(pausedView.railFpsText, '—')
		assert.equal(pausedView.heapKpiValue, '—')
		assert.equal(pausedView.rssKpiValue, '—')
		assert.equal(pausedView.headerSubtitle, 'Daemon SQLite · Helper :47068')
		assert.equal(
			pausedView.subsystems.every((s) => s.label.length > 0),
			true,
		)

		const readyView = deriveConsolePerfView({
			metrics: {
				fps: 48,
				frameMs: 20.8,
				p95FrameMs: 22.4,
				heapMb: 600,
				heapLimitMb: null,
				domNodes: 4200,
				renderedRows: 0,
				totalTurns: 0,
				queueDepth: 70,
				queueCapacity: 1024,
				lastDrainMs: 1.2,
				daemonRssMb: 210,
				daemonHeapMb: 90,
			},
			frameSamples: [16.6, 16.8],
			telemetry: [],
			summary: idleSummary,
			audioIntelHealth: null,
			mode: 'remote',
			isLive: false,
			paused: false,
			locale: 'en',
		})
		assert.deepEqual(readyView.chip, { label: 'READY', tone: 'ok' })
		assert.equal(readyView.fpsSeverity, 'warn')
		assert.equal(readyView.domTile.severity, 'warn')
		assert.equal(readyView.heapSeverity, 'warn')
		assert.equal(readyView.rssSeverity, 'warn')
		assert.equal(readyView.queueSeverity, 'warn')
		assert.equal(readyView.heapKpiSub, 'Chromium only')
	})

	it('does not stain global console alert for batch LLM latency or expired past telemetry errors', () => {
		const baseNow = Date.parse('2026-12-23T03:00:00.000Z')
		const healthyMetrics = {
			fps: 60,
			frameMs: 16.6,
			p95FrameMs: 16.8,
			heapMb: 20,
			heapLimitMb: 512,
			domNodes: 1000,
			renderedRows: 0,
			totalTurns: 964,
			queueDepth: 0,
			queueCapacity: 1024,
			lastDrainMs: 0,
			daemonRssMb: 161,
			daemonHeapMb: 40,
		}

		// 1. Batch LLM notes completion (13.5s) is healthy, never a global LAT alert
		const notesEntry: AiTelemetryEntry = {
			id: 'notes-1',
			at: '2026-12-23T02:59:55.000Z',
			kind: 'notes',
			status: 'ok',
			label: '终版纪要已生成',
			latencyMs: 13_478,
		}
		const notesSummary = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: true,
			audioIntelHealth: reachableHealth,
			daemonError: null,
			telemetry: [notesEntry],
			aiStatus: { busy: false, label: '待命', countdown: 15 },
			locale: 'zh',
			nowMs: baseNow,
		})
		const notesView = deriveConsolePerfView({
			metrics: healthyMetrics,
			frameSamples: [16.6, 16.6],
			telemetry: [notesEntry],
			summary: notesSummary,
			audioIntelHealth: reachableHealth,
			mode: 'dual',
			isLive: false,
			paused: false,
			locale: 'zh',
			nowMs: baseNow,
		})
		assert.equal(notesSummary.hasError, false)
		assert.equal(notesSummary.latestEntryIsAlert, false)
		assert.equal(notesView.hasAlert, false)
		assert.equal(notesView.latTile.severity, 'ok')
		assert.equal(notesView.latTile.value, '13.5s')
		assert.deepEqual(notesView.chip, { label: '就绪', tone: 'ok' })

		// 2. Stale past error (> 60s old) expires out of global alert
		const staleErr: AiTelemetryEntry = {
			id: 'tr-stale',
			at: '2026-12-23T02:58:00.000Z',
			kind: 'translation',
			status: 'error',
			label: '翻译超时',
			latencyMs: 3200,
		}
		const staleSummary = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: true,
			audioIntelHealth: reachableHealth,
			daemonError: null,
			telemetry: [staleErr],
			aiStatus: { busy: false, label: '待命', countdown: 15 },
			locale: 'zh',
			nowMs: baseNow,
		})
		assert.equal(staleSummary.hasError, false)
		assert.equal(staleSummary.latestEntryIsAlert, false)
		assert.equal(staleSummary.subsystems.translation.status, 'idle')

		// 3. Dual-bucket LAT: normal async Batch (2.1s) and Audio-Jev (3.4s) stay green;
		//    realtime STT spike (1.8s >= 1.5s) and slow Batch (>= 12s) alert independently without masking
		const normalBatch: AiTelemetryEntry = {
			id: 'batch-ok',
			at: '2026-12-23T02:59:52.000Z',
			kind: 'batch',
			status: 'ok',
			label: 'Batch 精校完成',
			latencyMs: 2100,
		}
		const audioJevEntry: AiTelemetryEntry = {
			id: 'jev-1',
			at: '2026-12-23T02:59:53.000Z',
			kind: 'audio_jev',
			status: 'ok',
			label: 'Audio-Jev 会后分析',
			latencyMs: 3400,
		}
		const normalBatchSummary = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: true,
			audioIntelHealth: reachableHealth,
			daemonError: null,
			telemetry: [audioJevEntry, normalBatch],
			aiStatus: { busy: false, label: '待命', countdown: 15 },
			locale: 'zh',
			nowMs: baseNow,
		})
		const normalBatchView = deriveConsolePerfView({
			metrics: healthyMetrics,
			frameSamples: [16.6, 16.6],
			telemetry: [audioJevEntry, normalBatch],
			summary: normalBatchSummary,
			audioIntelHealth: reachableHealth,
			mode: 'dual',
			isLive: true,
			paused: false,
			locale: 'zh',
			nowMs: baseNow,
		})
		assert.equal(normalBatchView.latTile.severity, 'ok')
		assert.equal(normalBatchView.hasAlert, false)

		// Warn & Danger on async batch bucket (6s warn, 12s danger)
		const warnBatch: AiTelemetryEntry = {
			id: 'batch-warn',
			at: '2026-12-23T02:59:54.000Z',
			kind: 'batch',
			status: 'ok',
			label: 'Batch 精校偏慢',
			latencyMs: 7200,
		}
		const warnBatchView = deriveConsolePerfView({
			metrics: healthyMetrics,
			frameSamples: [16.6, 16.6],
			telemetry: [warnBatch],
			summary: normalBatchSummary,
			audioIntelHealth: reachableHealth,
			mode: 'dual',
			isLive: true,
			paused: false,
			locale: 'zh',
			nowMs: baseNow,
		})
		assert.equal(warnBatchView.latTile.severity, 'warn')
		assert.equal(warnBatchView.hasAlert, false)

		const dangerBatch: AiTelemetryEntry = {
			id: 'batch-danger',
			at: '2026-12-23T02:59:54.000Z',
			kind: 'batch',
			status: 'ok',
			label: 'Batch 精校超时',
			latencyMs: 13_000,
		}
		const dangerBatchView = deriveConsolePerfView({
			metrics: healthyMetrics,
			frameSamples: [16.6, 16.6],
			telemetry: [dangerBatch],
			summary: normalBatchSummary,
			audioIntelHealth: reachableHealth,
			mode: 'dual',
			isLive: true,
			paused: false,
			locale: 'zh',
			nowMs: baseNow,
		})
		assert.equal(dangerBatchView.latTile.severity, 'danger')
		assert.equal(dangerBatchView.hasAlert, true)

		// Fresh realtime STT spike triggers alert even when a newer fast Batch entry arrives (no masking!),
		// then clears once > 60s old
		const rtSpike: AiTelemetryEntry = {
			id: 'stt-spike',
			at: '2026-12-23T02:59:50.000Z',
			kind: 'stt',
			status: 'ok',
			label: 'STT 流延迟',
			latencyMs: 1800,
		}
		const freshRtSummary = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: true,
			audioIntelHealth: reachableHealth,
			daemonError: null,
			telemetry: [normalBatch, rtSpike],
			aiStatus: { busy: false, label: '待命', countdown: 15 },
			locale: 'zh',
			nowMs: baseNow,
		})
		const freshRtView = deriveConsolePerfView({
			metrics: healthyMetrics,
			frameSamples: [16.6, 16.6],
			telemetry: [normalBatch, rtSpike],
			summary: freshRtSummary,
			audioIntelHealth: reachableHealth,
			mode: 'dual',
			isLive: true,
			paused: false,
			locale: 'zh',
			nowMs: baseNow,
		})
		assert.equal(freshRtView.latTile.severity, 'danger')
		assert.equal(freshRtView.latTile.value, '1.8s')
		assert.equal(freshRtView.hasAlert, true)

		const expiredRtView = deriveConsolePerfView({
			metrics: healthyMetrics,
			frameSamples: [16.6, 16.6],
			telemetry: [normalBatch, rtSpike],
			summary: freshRtSummary,
			audioIntelHealth: reachableHealth,
			mode: 'dual',
			isLive: true,
			paused: false,
			locale: 'zh',
			nowMs: baseNow + 90_000,
		})
		assert.equal(expiredRtView.latTile.severity, 'ok')
		assert.equal(expiredRtView.hasAlert, false)
	})

	it('derives multi-lane API call timeline bars for in-flight, settled, fallback, and out-of-window calls', () => {
		const nowMs = Date.parse('2026-12-24T06:00:00.000Z')
		const entries: AiTelemetryEntry[] = [
			{
				id: 'llm-run',
				kind: 'workspace',
				status: 'running',
				label: 'Workspace 增量整理',
				model: 'group/workflow',
				at: new Date(nowMs - 6_000).toISOString(),
			},
			{
				id: 'd2-ok',
				kind: 'decision',
				status: 'ok',
				label: 'Decision 2 边界判定',
				model: 'gemini-decision-2',
				latencyMs: 1_800,
				at: new Date(nowMs - 10_000).toISOString(),
			},
			{
				id: 'tone-fallback',
				kind: 'audio_jev',
				status: 'fallback',
				label: '语调情绪预警',
				model: 'gemini-decision-2',
				latencyMs: 600,
				at: new Date(nowMs - 20_000).toISOString(),
			},
			{
				id: 'batch-err',
				kind: 'batch',
				status: 'error',
				label: 'Batch 精校失败',
				model: 'MAI-Transcribe-2.5',
				latencyMs: 3_000,
				at: new Date(nowMs - 30_000).toISOString(),
			},
			{
				id: 'tr-ok',
				kind: 'translation',
				status: 'ok',
				label: '翻译 t-001',
				model: 'group/coding',
				latencyMs: 900,
				at: new Date(nowMs - 5_000).toISOString(),
			},
			{
				id: 'stt-ignored',
				kind: 'stt',
				status: 'running',
				label: 'STT stream',
				at: new Date(nowMs - 2_000).toISOString(),
			},
			{
				id: 'stale-running',
				kind: 'notes',
				status: 'running',
				label: 'Orphaned notes job',
				at: new Date(nowMs - 180_000).toISOString(),
			},
			{
				id: 'old-settled',
				kind: 'copilot',
				status: 'ok',
				label: 'Old question',
				latencyMs: 500,
				at: new Date(nowMs - 90_000).toISOString(),
			},
			{
				id: 'bad-timestamp',
				kind: 'batch',
				status: 'ok',
				label: 'Bad ts',
				at: 'not-a-date',
			},
		]

		const viewZh = deriveApiCallTimeline(entries, nowMs, 60_000, 'zh')
		assert.equal(viewZh.windowSec, 60)
		assert.equal(viewZh.inFlightCount, 1)
		assert.equal(viewZh.totalInWindow, 5)
		assert.deepEqual(
			viewZh.lanes.map((l) => l.code),
			['LLM', 'D2', 'BCH', 'TR'],
		)

		const llmLane = viewZh.lanes.find((l) => l.key === 'llm')!
		assert.equal(llmLane.activeCount, 1)
		assert.equal(llmLane.bars.length, 1)
		assert.equal(llmLane.hasOverlap, false)
		assert.equal(llmLane.bars[0]?.running, true)
		assert.equal(llmLane.bars[0]?.startPct, 90)
		assert.equal(llmLane.bars[0]?.endPct, 100)
		assert.equal(llmLane.bars[0]?.widthPct, 10)
		assert.equal(llmLane.bars[0]?.slot, 0)

		const d2Lane = viewZh.lanes.find((l) => l.key === 'decision')!
		assert.equal(d2Lane.bars.length, 2)
		assert.equal(d2Lane.bars[0]?.id, 'tone-fallback')
		assert.equal(d2Lane.bars[1]?.id, 'd2-ok')
		assert.ok((d2Lane.bars[0]?.widthPct ?? 0) >= 0.4)

		const batchLane = viewZh.lanes.find((l) => l.key === 'batch')!
		assert.equal(batchLane.bars[0]?.status, 'error')

		const trLane = viewZh.lanes.find((l) => l.key === 'translation')!
		assert.equal(trLane.bars[0]?.id, 'tr-ok')

		const viewEn = deriveApiCallTimeline(entries, nowMs, 60_000, 'en')
		assert.equal(viewEn.lanes[0]?.label, 'LLM Calls')

		// Distinguish 100 consecutive short LLM calls vs 1 single long LLM call
		const burstEntries: AiTelemetryEntry[] = Array.from({ length: 100 }, (_, i) => ({
			id: `burst-${i}`,
			kind: 'workspace',
			status: 'ok',
			label: `short-${i}`,
			model: 'group/workflow',
			latencyMs: 350,
			at: new Date(nowMs - i * 500).toISOString(),
		}))
		const burstView = deriveApiCallTimeline(burstEntries, nowMs, 60_000, 'zh')
		const burstLlm = burstView.lanes.find((l) => l.key === 'llm')!
		assert.equal(burstLlm.totalInWindow, 100)
		assert.equal(burstLlm.bars.length, 100)
		assert.equal(burstLlm.hasOverlap, true)
		assert.ok(
			burstLlm.bars.some((b) => b.slot === 1),
			'dense consecutive calls stagger across 2 slots',
		)

		const longView = deriveApiCallTimeline(
			[
				{
					id: 'single-long',
					kind: 'workspace',
					status: 'ok',
					label: 'long consolidation',
					model: 'group/workflow',
					latencyMs: 30_000,
					at: new Date(nowMs - 5_000).toISOString(),
				},
			],
			nowMs,
			60_000,
			'zh',
		)
		const longLlm = longView.lanes.find((l) => l.key === 'llm')!
		assert.equal(longLlm.totalInWindow, 1)
		assert.equal(longLlm.bars.length, 1)
		assert.equal(longLlm.hasOverlap, false)
		assert.equal(longLlm.bars[0]?.widthPct, 50)

		// Right-edge clamp near NOW (<= 100%) and 3-way overlap staggering across slots 0, 1, 2
		const tripleView = deriveApiCallTimeline(
			[
				{
					id: 'near-now',
					kind: 'batch',
					status: 'ok',
					label: 'instant finish at NOW',
					latencyMs: 20,
					at: new Date(nowMs - 10).toISOString(),
				},
				{
					id: 'ov-1',
					kind: 'workspace',
					status: 'running',
					label: 'run 1',
					at: new Date(nowMs - 12_000).toISOString(),
				},
				{
					id: 'ov-2',
					kind: 'notes',
					status: 'running',
					label: 'run 2',
					at: new Date(nowMs - 11_500).toISOString(),
				},
				{
					id: 'ov-3',
					kind: 'copilot',
					status: 'running',
					label: 'run 3',
					at: new Date(nowMs - 11_000).toISOString(),
				},
			],
			nowMs,
			60_000,
			'zh',
		)
		const nearBar = tripleView.lanes.find((l) => l.key === 'batch')!.bars[0]!
		assert.ok(
			nearBar.startPct + nearBar.widthPct <= 100.001,
			'bar near NOW must never overflow 100%',
		)
		const tripleLlm = tripleView.lanes.find((l) => l.key === 'llm')!
		assert.equal(tripleLlm.hasTripleOverlap, true)
		assert.deepEqual(new Set(tripleLlm.bars.map((b) => b.slot)), new Set([0, 1, 2]))
	})
})
