import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type WebSocket from 'ws'
import { planBatchWindowCommit } from '../src/server/compute/batchWindowPlanner.ts'
import { TrackWatermarkBuffer } from '../src/server/liveBatchCommitter.ts'
import {
	compactTurnsForPrompt,
	MeetingOrchestrator,
	WORKSPACE_SYSTEM_PROMPT,
	WORKSPACE_TOOLS,
} from '../src/server/orchestrator.ts'
import {
	GeminiSttProvider,
	type LlmProvider,
	MockLlmProvider,
	MockSttProvider,
	type SttTranscriptEvent,
} from '../src/server/providers.ts'
import { composeTimeline, TIMELINE_SAMPLE_RATE } from '../src/server/timeline.ts'
import { WorkspaceVault } from '../src/server/vault.ts'
import type { TranscriptTurn, WorkspaceDocument } from '../src/shared/types.ts'
import { serializeWorkspaceToMarkdown } from '../src/shared/workspaceMarkdown.ts'

export interface EvalCheckResult {
	id: string
	name: string
	passed: boolean
	metrics: Record<string, number | string | boolean>
}

export interface PipelineEvalReport {
	passed: boolean
	durationMs: number
	checks: EvalCheckResult[]
}

export async function runPipelineEvaluation(): Promise<PipelineEvalReport> {
	const t0 = performance.now()
	const checks: EvalCheckResult[] = []

	// Eval-L1: Tool Schema Byte Budget & Annotation Priority Preemption
	{
		const schemaBytes = Buffer.byteLength(JSON.stringify(WORKSPACE_TOOLS), 'utf8')
		const dir = mkdtempSync(join(tmpdir(), 'roso-eval-l1-'))
		try {
			const vault = new WorkspaceVault(dir)
			const executionOrder: string[] = []
			const mock = new MockLlmProvider()
			const instrumentedLlm: LlmProvider = {
				id: 'eval-l1-llm',
				generateText: (opts) => mock.generateText(opts),
				async generateWithTools(opts) {
					const isAnn = opts.userPrompt.includes('HIGH_PRIORITY_USER_ANNOTATION')
					executionOrder.push(isAnn ? 'annotation' : 'periodic')
					await new Promise((r) => setTimeout(r, 20))
					return mock.generateWithTools(opts)
				},
			}
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => instrumentedLlm,
			})
			const mtg = vault.createMeeting({ title: 'Eval L1' })
			orch.scheduleWorkspaceTick(mtg.id)
			// Queue second periodic tick + priority annotation while first periodic tick is running
			orch.scheduleWorkspaceTick(mtg.id)
			await orch.submitAnnotation({
				meetingId: mtg.id,
				scope: 'workspace',
				targetId: 'summary',
				quote: 'q',
				note: '插队修订决策',
			})
			const deadline = Date.now() + 2000
			while (executionOrder.length < 3 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 15))
			}
			await new Promise((r) => setTimeout(r, 35))
			await orch.closeAll()
			vault.close()

			const preempted = executionOrder[0] === 'periodic' && executionOrder[1] === 'annotation'
			checks.push({
				id: 'Eval-L1',
				name: 'Tool schema budget & selection-note priority preemption',
				passed: schemaBytes <= 4500 && preempted,
				metrics: {
					schemaBytes,
					executionOrder: executionOrder.join(' -> '),
				},
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}

	// Eval-L2: Byte-Static Magpie Prefix KV Cache & 50-Block Outline Budget
	{
		const dir = mkdtempSync(join(tmpdir(), 'roso-eval-l2-'))
		try {
			const vault = new WorkspaceVault(dir)
			const capturedPrefixes: string[] = []
			const mock = new MockLlmProvider()
			const spyLlm: LlmProvider = {
				id: 'eval-l2-llm',
				generateText: (opts) => mock.generateText(opts),
				generateWithTools(opts) {
					capturedPrefixes.push(`${opts.systemPrompt}\n---\n${JSON.stringify(opts.tools)}`)
					return mock.generateWithTools(opts)
				},
			}
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => spyLlm,
			})
			const mtg = vault.createMeeting({ title: 'Eval L2' })
			await orch.runWorkspaceJob(mtg.id)
			const ann = vault.upsertAnnotation({
				id: 'ann-l2',
				meetingId: mtg.id,
				scope: 'workspace',
				targetId: 'node-01',
				quote: '存储',
				note: '补流程图',
				status: 'pending',
				createdAt: new Date().toISOString(),
			})
			await orch.runWorkspaceJob(mtg.id, ann)
			await orch.runWorkspaceJob(mtg.id, undefined, { forceConsolidation: true })

			const largeDoc: WorkspaceDocument = {
				meetingId: mtg.id,
				revision: 52,
				executiveSummary: {
					overview: '50+ 块稳定性压测',
					decisions: ['保持前缀字节零抖动'],
					actions: [{ id: 'a1', text: '验证大纲体积', done: false }],
				},
				entities: [],
				timelineNodes: Array.from({ length: 10 }, (_, nIdx) => ({
					id: `node-${nIdx + 1}`,
					time: `00:${String(nIdx * 5).padStart(2, '0')}`,
					title: `议题节点 ${nIdx + 1}`,
					blocks: Array.from({ length: 6 }, (__, bIdx) => ({
						id: `b-${nIdx}-${bIdx}`,
						type: 'markdown' as const,
						content: `节点 ${nIdx + 1} 的第 ${bIdx + 1} 条结构化结论与技术要点。`,
						anchors: [`t-${nIdx}`],
						revision: 1,
					})),
				})),
			}
			const mdBytes = Buffer.byteLength(serializeWorkspaceToMarkdown(largeDoc), 'utf8')
			const prefixIdentical =
				capturedPrefixes.length === 3 &&
				capturedPrefixes[0] === capturedPrefixes[1] &&
				capturedPrefixes[1] === capturedPrefixes[2]

			await orch.closeAll()
			vault.close()

			checks.push({
				id: 'Eval-L2',
				name: 'Byte-static KV-cache prefix & 60-block Workspace budget',
				passed: prefixIdentical && mdBytes < 24_000,
				metrics: {
					prefixIdentical,
					blocksTested: 60,
					serializedMarkdownBytes: mdBytes,
				},
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}

	// Eval-L3: 140-Turn Compaction & SQLite/Markdown Rebuild Consistency
	{
		const dir = mkdtempSync(join(tmpdir(), 'roso-eval-l3-'))
		try {
			const vault = new WorkspaceVault(dir)
			const mtg = vault.createMeeting({ title: '长会滚动压缩压测' })
			const turns: TranscriptTurn[] = Array.from({ length: 140 }, (_, i) => ({
				id: `t-${String(i + 1).padStart(3, '0')}`,
				at: `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 === 0 ? '00' : '30'}`,
				track: i % 2 === 0 ? 'mic' : 'remote',
				speaker: i % 2 === 0 ? '我' : '远端-1',
				text: `第 ${i + 1} 轮发言：确认 Magpie group/workflow 与 MAI-Transcribe-2.5 协同。`,
				startMs: i * 30_000,
				endMs: i * 30_000 + 12_000,
				final: true,
			}))
			vault.replaceAllTurns(mtg.id, turns)
			const compacted = compactTurnsForPrompt(turns, 60)
			const compactedBytes = Buffer.byteLength(compacted, 'utf8')
			const rebuilt = vault.rebuildIndexFromFiles()
			const hits = vault.listMeetings({ query: 'MAI-Transcribe-2.5' })
			const diskMd = readFileSync(join(vault.meetingDir(mtg.dirName), 'transcript.md'), 'utf8')
			vault.close()

			checks.push({
				id: 'Eval-L3',
				name: '140-turn compaction & SQLite FTS5 / Markdown parity',
				passed:
					compactedBytes < 12_000 &&
					compacted.includes('t-140') &&
					rebuilt.rebuiltMeetings === 1 &&
					hits.length === 1 &&
					diskMd.includes('t-140'),
				metrics: {
					totalTurns: 140,
					compactedBytes,
					ftsHitsAfterRebuild: hits.length,
				},
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}

	// Eval-L4: Buffer-to-Batch Planner, Muted Isolation, Vault Parity & Gemini Empty-Commit Tolerance
	{
		const dir = mkdtempSync(join(tmpdir(), 'roso-eval-l4-'))
		let admittedTurns: number
		let oracleParity: boolean
		let mutedIsolated: boolean
		let duplicateSeamWords: number
		try {
			const vault = new WorkspaceVault(dir)
			const mtg = vault.createMeeting({ title: 'Eval L4 Buffer-to-Batch', mode: 'dual' })
			vault.updateMeetingStatus(mtg.id, { status: 'live' })

			// 1. Muted span isolation: leading muted [0, 16000) never bridges into authorized voice [16000, 48000)
			const wmBuf = new TrackWatermarkBuffer({ track: 'remote', diarEnabled: false })
			wmBuf.pushMutedZeroPcm(16_000, 16_000)
			wmBuf.pushAuthorizedPcm(new Int16Array(32_000).fill(3200), 48_000, 'remote')
			const seg0 = wmBuf.inspectAuthorizedSegment(0, 48_000, 16_000)
			const seg1 = wmBuf.inspectAuthorizedSegment(16_000, 48_000, 16_000)
			mutedIsolated =
				seg0.kind === 'muted' &&
				seg0.end === 16_000 &&
				seg1.kind === 'authorized' &&
				seg1.sendLo === 16_000 &&
				seg1.segHi === 48_000

			// 2. Two overlapping Buffer->Batch windows with ±20ms re-decoding jitter & cross-speaker seam
			const plan1 = planBatchWindowCommit({
				track: 'remote',
				mode: 'dual',
				region: 1,
				sendLo: 0,
				watermark: 0,
				probeEnd: 12 * TIMELINE_SAMPLE_RATE,
				phrases: [
					{
						speaker: 0,
						text: '我们先确认发布节奏。',
						offsetMs: 400,
						durationMs: 4200,
						words: [
							{ text: '我们先', offsetMs: 400, durationMs: 1400 },
							{ text: '确认', offsetMs: 1800, durationMs: 1200 },
							{ text: '发布节奏。', offsetMs: 3000, durationMs: 1600 },
						],
					},
					{
						speaker: 1,
						text: '好的我这边正在',
						offsetMs: 5600,
						durationMs: 5400,
						words: [
							{ text: '好的', offsetMs: 5600, durationMs: 1600 },
							{ text: '我这边', offsetMs: 7200, durationMs: 1800 },
							{ text: '正在', offsetMs: 9000, durationMs: 2000 },
						],
					},
				],
				timingMode: 'exact_word',
				diarSnapshot: null,
				diarEnabledForTrack: false,
				committedSuffix: [],
				heldHead: [],
				forceCut: false,
				isEndFlush: false,
			})

			const sendLo2 = Math.max(0, plan1.nextWatermark - 2 * TIMELINE_SAMPLE_RATE)
			const sendLo2Ms = Math.round(sendLo2 / 16)
			const plan2 = planBatchWindowCommit({
				track: 'remote',
				mode: 'dual',
				region: 1,
				sendLo: sendLo2,
				watermark: plan1.nextWatermark,
				probeEnd: 18 * TIMELINE_SAMPLE_RATE,
				phrases: [
					{
						speaker: 0,
						text: '发布节奏。',
						offsetMs: 2980 - sendLo2Ms,
						durationMs: 1620,
						words: [{ text: '发布节奏。', offsetMs: 2980 - sendLo2Ms, durationMs: 1620 }],
					},
					{
						speaker: 1,
						text: '好的我这边正在补充灰度校验。',
						offsetMs: 5620 - sendLo2Ms,
						durationMs: 9200,
						words: [
							{ text: '好的', offsetMs: 5620 - sendLo2Ms, durationMs: 1600 },
							{ text: '我这边', offsetMs: 7220 - sendLo2Ms, durationMs: 1800 },
							{ text: '正在', offsetMs: 9020 - sendLo2Ms, durationMs: 2000 },
							{ text: '补充灰度校验。', offsetMs: 11020 - sendLo2Ms, durationMs: 3800 },
						],
					},
				],
				timingMode: 'exact_word',
				diarSnapshot: null,
				diarEnabledForTrack: false,
				committedSuffix: plan1.committedSuffix,
				heldHead: plan1.heldHead,
				forceCut: false,
				isEndFlush: true,
			})

			vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 1,
				loSample: 0,
				hiSample: plan1.nextWatermark,
				windowHash: 'eval-l4-w1',
				settledToSample: plan1.nextWatermark,
				destinationPolicy: 'cloud_allowed',
				plans: plan1.blocks,
			})
			vault.publishLiveBatchWindow(mtg.id, {
				track: 'remote',
				region: 1,
				loSample: plan1.nextWatermark,
				hiSample: plan2.nextWatermark,
				windowHash: 'eval-l4-w2',
				settledToSample: plan2.nextWatermark,
				destinationPolicy: 'cloud_allowed',
				plans: plan2.blocks,
			})

			const persisted = vault.getMeeting(mtg.id)
			const timeline = vault.loadMeetingTimeline(mtg.id)
			const oracle = composeTimeline(timeline.blocks, timeline.clips)
			admittedTurns = persisted?.turns.length ?? 0
			const combinedText = (persisted?.turns ?? []).map((t) => t.text).join('')
			duplicateSeamWords = (combinedText.match(/发布节奏/g) ?? []).length - 1
			oracleParity =
				persisted !== null &&
				persisted.turns.length === oracle.length &&
				persisted.turns.every(
					(t, i) =>
						t.id === oracle[i]?.id &&
						t.text === oracle[i]?.text &&
						t.speaker === oracle[i]?.speaker,
				)
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}

		class EvalWs extends EventEmitter {
			readyState = 1
			send(raw: string) {
				const msg = JSON.parse(raw) as {
					setup?: unknown
					realtimeInput?: { audioStreamEnd?: boolean }
				}
				if (msg.setup) {
					setImmediate(() =>
						this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))),
					)
				} else if (msg.realtimeInput?.audioStreamEnd) {
					setImmediate(() =>
						this.emit(
							'message',
							Buffer.from(
								JSON.stringify({
									serverContent: { inputTranscription: { text: '' } },
								}),
							),
						),
					)
				}
			}
			close() {
				this.readyState = 3
			}
			terminate() {
				this.readyState = 3
			}
		}

		const events: SttTranscriptEvent[] = []
		const gemini = new GeminiSttProvider({
			apiKey: 'eval-gemini-key',
			streamingModel: 'gemini-transcribe-live-1',
			batchModel: 'gemini-transcribe-1',
			createWebSocket: () => {
				const ws = new EvalWs()
				setImmediate(() => ws.emit('open'))
				return ws as unknown as WebSocket
			},
		})
		const stream = await gemini.createStreamSession({
			track: 'mic',
			onEvent: (e) => events.push(e),
		})
		stream.commit()
		await stream.close()

		checks.push({
			id: 'Eval-L4',
			name: 'Buffer-to-Batch planner, muted isolation, vault parity & Gemini empty-commit tolerance',
			passed:
				admittedTurns === 2 &&
				oracleParity &&
				mutedIsolated &&
				duplicateSeamWords === 0 &&
				events.length === 0,
			metrics: {
				admittedTurns,
				oracleParity,
				mutedIsolated,
				duplicateSeamWords,
				spuriousEmptyCommitErrors: events.length,
			},
		})
	}

	// Eval-L5: System Prompt Safety & Single-Writer Invariants
	{
		const hasAntiFabrication = WORKSPACE_SYSTEM_PROMPT.includes('Never fabricate')
		const hasBilingualRule = WORKSPACE_SYSTEM_PROMPT.includes('Chinese')
		const hasToolOnlyRule = WORKSPACE_SYSTEM_PROMPT.includes('tool calls')
		const hasAnnotationRule =
			WORKSPACE_SYSTEM_PROMPT.includes('ANNOTATION_ID') &&
			WORKSPACE_SYSTEM_PROMPT.includes('resolve_annotation')

		checks.push({
			id: 'Eval-L5',
			name: 'Workspace system prompt invariants',
			passed: hasAntiFabrication && hasBilingualRule && hasToolOnlyRule && hasAnnotationRule,
			metrics: {
				hasAntiFabrication,
				hasBilingualRule,
				hasToolOnlyRule,
				hasAnnotationRule,
			},
		})
	}

	return {
		passed: checks.every((c) => c.passed),
		durationMs: Math.round(performance.now() - t0),
		checks,
	}
}

const isEntrypoint =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
	runPipelineEvaluation().then((report) => {
		console.log(JSON.stringify(report, null, 2))
		process.exit(report.passed ? 0 : 1)
	})
}
