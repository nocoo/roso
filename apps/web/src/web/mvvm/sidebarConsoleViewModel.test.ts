import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AiTelemetryEntry, AudioIntelHealth } from '../../shared/types.ts'
import { summarizeSystemMonitor } from '../viewmodels/sessionState.ts'
import {
	buildSparklineGeometry,
	bytesToMb,
	computeNextCaptureMode,
	computeTotalKiwyVramMb,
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
	profile: 'full',
	gatewayUrl: 'http://127.0.0.1:37070/v1',
	diarization: {
		ready: true,
		model: 'nemotron-3-diarization-8bit',
		activeSessions: 1,
		vramMb: 20_480,
	},
	turnDetection: {
		ready: true,
		model: 'fish-atd',
		activeSessions: 1,
		vramMb: 5_120,
	},
	audioJev: {
		ready: true,
		model: 'qwen-audio-3.1-jev',
		loaded: false,
		vramMb: 0,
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
				kind: 'atd',
				status: 'wait',
				label: 'ATD 检测到续说，暂缓分段',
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
					kind: 'atd',
					status: 'fallback',
					label: 'ATD timeout',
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
})
