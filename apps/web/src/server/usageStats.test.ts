import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
	computeP95,
	computeRangeSinceIso,
	estimateTokenCount,
	measureMeetingDiskBytes,
	parseOpenAiUsage,
} from './usageStats.ts'
import { WorkspaceVault } from './vault.ts'

const tempDirs: string[] = []

function makeVault(): { root: string; vault: WorkspaceVault } {
	const root = mkdtempSync(join(tmpdir(), 'roso-usage-'))
	tempDirs.push(root)
	return { root, vault: new WorkspaceVault(root) }
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
})

describe('usageStats pure helpers', () => {
	it('estimates token counts for empty, CJK, ASCII, and mixed strings', () => {
		assert.equal(estimateTokenCount(''), 0)
		assert.equal(estimateTokenCount('   '), 0)
		assert.equal(estimateTokenCount('a'), 1)
		assert.equal(estimateTokenCount('这是一段中文测试'), 6)
		assert.equal(estimateTokenCount('hello world test'), 4)
		assert.equal(estimateTokenCount('Rosō 会议纪要'), 4)
	})

	it('parses OpenAI usage payloads including cached tokens and falls back to estimates', () => {
		const exact = parseOpenAiUsage(
			{
				prompt_tokens: 1200,
				completion_tokens: 340,
				prompt_tokens_details: { cached_tokens: 800 },
			},
			'in',
			'out',
		)
		assert.deepEqual(exact, {
			inputTokens: 1200,
			outputTokens: 340,
			cachedTokens: 800,
			estimated: false,
			httpRequests: 1,
		})

		const topCached = parseOpenAiUsage({ prompt_tokens: 500, cached_tokens: 120 }, 'in', 'out')
		assert.deepEqual(topCached, {
			inputTokens: 500,
			outputTokens: 0,
			cachedTokens: 120,
			estimated: false,
			httpRequests: 1,
		})

		const compOnly = parseOpenAiUsage({ completion_tokens: 42 }, 'in', 'out')
		assert.equal(compOnly.inputTokens, 0)
		assert.equal(compOnly.outputTokens, 42)
		assert.equal(compOnly.estimated, false)

		const fallback = parseOpenAiUsage(null, '这是输入内容', 'output text')
		assert.equal(fallback.estimated, true)
		assert.equal(fallback.httpRequests, 1)
		assert.ok(fallback.inputTokens >= 1)
		assert.ok(fallback.outputTokens >= 1)
	})

	it('computes P95 latencies and date range boundaries', () => {
		assert.equal(computeP95([]), 0)
		assert.equal(computeP95([0, -1, Number.NaN]), 0)
		assert.equal(computeP95([120]), 120)
		const samples = Array.from({ length: 20 }, (_, i) => (i + 1) * 100)
		assert.equal(computeP95(samples), 1900)

		const now = new Date('2026-12-17T00:00:00.000Z')
		assert.equal(computeRangeSinceIso('all', now), null)
		assert.equal(computeRangeSinceIso('7d', now), '2026-12-10T00:00:00.000Z')
		assert.equal(computeRangeSinceIso('30d', now), '2026-11-17T00:00:00.000Z')
		assert.equal(computeRangeSinceIso('90d', now), '2026-09-18T00:00:00.000Z')
	})

	it('measures audio and nested artifact disk bytes safely', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-disk-'))
		tempDirs.push(root)
		assert.deepEqual(measureMeetingDiskBytes(join(root, 'missing')), {
			micAudioBytes: 0,
			remoteAudioBytes: 0,
			audioBytes: 0,
			artifactBytes: 0,
		})

		const mDir = join(root, 'mtg-1')
		mkdirSync(join(mDir, 'audio'), { recursive: true })
		mkdirSync(join(mDir, 'artifacts', 'pptx-deck'), { recursive: true })
		writeFileSync(join(mDir, 'audio', 'mic.wav'), Buffer.alloc(1024))
		writeFileSync(join(mDir, 'audio', 'remote.m4a'), Buffer.alloc(512))
		writeFileSync(join(mDir, 'artifacts', 'pptx-deck', 'deck.pptx'), Buffer.alloc(2048))

		assert.deepEqual(measureMeetingDiskBytes(mDir), {
			micAudioBytes: 1024,
			remoteAudioBytes: 512,
			audioBytes: 1536,
			artifactBytes: 2048,
		})
	})
})

describe('WorkspaceVault usage statistics persistence & aggregation', () => {
	it('records valid usage events, clamps invalid numbers, and ignores deleted/missing meetingIds', () => {
		const { vault } = makeVault()
		try {
			// Missing meeting returns null instead of throwing FK error
			assert.equal(
				vault.recordUsage({
					meetingId: 'mtg-nonexistent',
					category: 'llm_notes',
					operation: 'synthesize_notes',
				}),
				null,
			)

			// Global vault event (null meetingId) succeeds
			const globalEv = vault.recordUsage({
				meetingId: null,
				category: 'llm_copilot',
				operation: 'vault_copilot',
				provider: 'magpie',
				model: 'group/workflow',
				inputTokens: -10,
				outputTokens: Number.NaN,
				latencyMs: 145.6,
			})
			assert.ok(globalEv)
			assert.equal(globalEv.meetingId, null)
			assert.equal(globalEv.inputTokens, 0)
			assert.equal(globalEv.outputTokens, 0)
			assert.equal(globalEv.latencyMs, 146)

			assert.equal(vault.getMeetingUsage('mtg-nonexistent'), null)
		} finally {
			vault.close()
		}
	})

	it('aggregates per-meeting usage, resources, disk sizes, and workspace stats across ranges & scenes', () => {
		const { vault } = makeVault()
		try {
			const mtg1 = vault.createMeeting({ title: '架构评审会', scene: '技术评审', mode: 'dual' })
			vault.updateMeetingStatus(mtg1.id, { status: 'completed', durationSec: 900 })
			vault.appendOrUpdateTurn(mtg1.id, {
				id: 't-1',
				at: '00:00:05',
				track: 'mic',
				speaker: '我',
				text: '确定采用 SQLite 双库存储。',
				translation: 'Confirmed dual SQLite storage.',
				startMs: 5000,
				endMs: 9000,
				final: true,
			})
			vault.upsertAnnotation({
				id: 'ann-1',
				meetingId: mtg1.id,
				scope: 'workspace',
				targetId: 'summary',
				quote: '双库',
				note: '补充细节',
				status: 'applied',
				createdAt: new Date().toISOString(),
			})
			const m1Dir = vault.meetingDir(mtg1.dirName)
			writeFileSync(join(m1Dir, 'audio', 'mic.wav'), Buffer.alloc(4096))
			writeFileSync(join(m1Dir, 'artifacts', 'report.pdf'), Buffer.alloc(2048))

			vault.recordUsage({
				meetingId: mtg1.id,
				category: 'stt_stream',
				operation: 'stream_mic',
				provider: 'larky-mai',
				model: 'MAI-Transcribe-2-Streaming',
				requestCount: 1,
				outputChars: 14,
				audioMs: 900_000,
				inputBytes: 28_800_000,
				createdAt: new Date().toISOString(),
			})
			vault.recordUsage({
				meetingId: mtg1.id,
				category: 'llm_workspace',
				operation: 'incremental',
				provider: 'magpie',
				model: 'group/workflow',
				requestCount: 2,
				toolCalls: 3,
				inputTokens: 1500,
				outputTokens: 350,
				cachedTokens: 600,
				inputChars: 4200,
				outputChars: 980,
				latencyMs: 620,
				createdAt: new Date().toISOString(),
			})
			vault.recordUsage({
				meetingId: mtg1.id,
				category: 'llm_notes',
				operation: 'synthesize_notes',
				provider: 'magpie',
				model: 'group/workflow',
				status: 'error',
				requestCount: 1,
				inputTokens: 800,
				outputTokens: 0,
				tokenEstimated: true,
				latencyMs: 1200,
				createdAt: new Date().toISOString(),
			})

			const mtg2 = vault.createMeeting({ title: '周会同步', scene: '周会', mode: 'mic' })
			vault.updateMeetingStatus(mtg2.id, { status: 'completed', durationSec: 300 })
			vault.recordUsage({
				meetingId: mtg2.id,
				category: 'llm_copilot',
				operation: 'meeting_copilot',
				provider: 'magpie',
				model: 'group/coding',
				requestCount: 1,
				inputTokens: 400,
				outputTokens: 100,
				latencyMs: 250,
				createdAt: new Date().toISOString(),
			})

			// Inspect meeting 1 usage summary
			const m1Usage = vault.getMeetingUsage(mtg1.id)
			assert.ok(m1Usage)
			assert.equal(m1Usage.resources.durationSec, 900)
			assert.equal(m1Usage.resources.turnCount, 1)
			assert.equal(m1Usage.resources.transcriptChars, 17)
			assert.equal(m1Usage.resources.translationChars, 30)
			assert.equal(m1Usage.resources.annotationCount, 1)
			assert.equal(m1Usage.resources.micAudioBytes, 4096)
			assert.equal(m1Usage.resources.artifactBytes, 2048)
			assert.equal(m1Usage.totals.requests, 4)
			assert.equal(m1Usage.totals.errors, 1)
			assert.equal(m1Usage.totals.toolCalls, 3)
			assert.equal(m1Usage.totals.inputTokens, 2300)
			assert.equal(m1Usage.totals.outputTokens, 350)
			assert.equal(m1Usage.totals.cachedTokens, 600)
			assert.equal(m1Usage.totals.totalTokens, 2650)
			assert.equal(m1Usage.totals.hasEstimatedTokens, true)
			assert.equal(m1Usage.totals.audioMs, 900_000)
			assert.equal(m1Usage.totals.p95LatencyMs, 1200)
			assert.equal(m1Usage.byCategory.length, 3)
			assert.equal(m1Usage.byModel.length, 3)
			assert.equal(m1Usage.recentEvents.length, 3)

			// Inspect workspace stats (all)
			const allStats = vault.getWorkspaceUsageStats({ range: 'all' })
			assert.equal(allStats.overview.meetingsCount, 2)
			assert.equal(allStats.overview.completedCount, 2)
			assert.equal(allStats.overview.totalDurationSec, 1200)
			assert.equal(allStats.overview.requests, 5)
			assert.equal(allStats.overview.errors, 1)
			assert.equal(allStats.overview.totalTokens, 3150)
			assert.equal(allStats.overview.totalAudioBytes, 4096)
			assert.equal(allStats.overview.totalArtifactBytes, 2048)
			assert.equal(allStats.byScene.length, 2)
			assert.ok(allStats.dailyTrend.length >= 1)
			assert.equal(allStats.meetings.length, 2)

			// Scene filter narrows down to 技术评审 only
			const sceneStats = vault.getWorkspaceUsageStats({ range: '30d', scene: '技术评审' })
			assert.equal(sceneStats.overview.meetingsCount, 1)
			assert.equal(sceneStats.overview.requests, 4)
			assert.equal(sceneStats.meetings[0]?.id, mtg1.id)

			// Missing meeting returns null
			assert.equal(vault.getMeetingUsage('missing-id'), null)
		} finally {
			vault.close()
		}
	})

	it('handles range filters, empty meetings, zero-latency/default-model events, nested artifacts, and parser edge cases', () => {
		assert.equal(
			computeRangeSinceIso('90d', new Date('2026-06-01T00:00:00.000Z')),
			'2026-03-03T00:00:00.000Z',
		)
		assert.equal(computeP95([Number.NaN, -1, 0]), 0)
		assert.deepEqual(parseOpenAiUsage({ prompt_tokens: 12, cached_tokens: 4 }, 'a', 'b'), {
			inputTokens: 12,
			outputTokens: 0,
			cachedTokens: 4,
			estimated: false,
			httpRequests: 1,
		})
		assert.deepEqual(parseOpenAiUsage({ completion_tokens: 9 }, 'a', 'b'), {
			inputTokens: 0,
			outputTokens: 9,
			cachedTokens: 0,
			estimated: false,
			httpRequests: 1,
		})
		assert.deepEqual(parseOpenAiUsage({ prompt_tokens: Number.NaN }, '', ''), {
			inputTokens: 0,
			outputTokens: 0,
			cachedTokens: 0,
			estimated: true,
			httpRequests: 1,
		})

		const rootDir = mkdtempSync(join(tmpdir(), 'roso-usage-edge-'))
		const vault = new WorkspaceVault(rootDir)
		try {
			const liveMtg = vault.createMeeting({ title: '进行中会议', scene: '周会', mode: 'dual' })
			vault.updateMeetingStatus(liveMtg.id, { status: 'live' })
			const pausedMtg = vault.createMeeting({ title: '暂停会议', scene: '周会', mode: 'mic' })
			vault.updateMeetingStatus(pausedMtg.id, { status: 'paused', durationSec: 45 })

			// Create nested artifact dir + m4a files to exercise recursive directory traversal
			const mtgInfo = vault.getMeeting(liveMtg.id)
			assert.ok(mtgInfo)
			const nestedArtifacts = join(rootDir, 'meetings', mtgInfo.dirName, 'artifacts', 'nested')
			mkdirSync(nestedArtifacts, { recursive: true })
			writeFileSync(join(nestedArtifacts, 'slide.txt'), 'abcde')
			writeFileSync(
				join(rootDir, 'meetings', mtgInfo.dirName, 'audio', 'mic.m4a'),
				Buffer.alloc(128),
			)
			writeFileSync(
				join(rootDir, 'meetings', mtgInfo.dirName, 'audio', 'remote.m4a'),
				Buffer.alloc(256),
			)

			// Record default-field, zero-latency, and global (whitespace meetingId -> null) events
			const ev1 = vault.recordUsage({
				meetingId: '   ',
				category: 'llm_copilot',
				operation: '',
				inputTokens: -10,
				latencyMs: 0,
			})
			assert.ok(ev1)
			assert.equal(ev1.meetingId, null)
			assert.equal(ev1.operation, 'call')
			assert.equal(ev1.inputTokens, 0)

			// Same category/model recorded twice with zero latency
			vault.recordUsage({
				meetingId: liveMtg.id,
				category: 'diarization',
				operation: 'diarize_chunk',
				status: 'fallback',
				audioMs: 5000,
				latencyMs: 0,
			})
			vault.recordUsage({
				meetingId: liveMtg.id,
				category: 'diarization',
				operation: 'diarize_chunk',
				status: 'error',
				audioMs: 3000,
				latencyMs: 0,
			})

			const liveSummary = vault.getMeetingUsage(liveMtg.id)
			assert.ok(liveSummary)
			assert.equal(liveSummary.resources.micAudioBytes, 128)
			assert.equal(liveSummary.resources.remoteAudioBytes, 256)
			assert.equal(liveSummary.resources.artifactBytes, 5)
			assert.equal(liveSummary.byModel[0]?.provider, 'unknown')
			assert.equal(liveSummary.byModel[0]?.model, 'default')
			assert.equal(liveSummary.byModel[0]?.avgLatencyMs, 0)

			const stats90 = vault.getWorkspaceUsageStats({ range: '90d', scene: '周会' })
			assert.equal(stats90.overview.meetingsCount, 2)
			assert.equal(stats90.overview.liveCount, 2)
			assert.equal(stats90.byScene.length, 1)
			// pausedMtg had 0 events -> uses empty event fallback row
			const pausedRow = stats90.meetings.find((m) => m.id === pausedMtg.id)
			assert.ok(pausedRow)
			assert.equal(pausedRow.requests, 0)
			assert.equal(pausedRow.avgLatencyMs, 0)
		} finally {
			vault.close()
		}
	})
})
