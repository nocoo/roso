import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type WebSocket from 'ws'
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
import { TrackCaptureController } from '../src/server/trackCapture.ts'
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

	// Eval-L4: NLE TrackCapture Admission & Gemini Empty-Commit Tolerance
	{
		let seq = 0
		const capture = new TrackCaptureController({
			track: 'mic',
			diarizationEnabled: false,
			nextBlockSeq: () => ++seq,
		})
		let admittedCount = 0
		for (let burst = 0; burst < 3; burst++) {
			admittedCount += capture.pushPcm(new Int16Array(16_000).fill(1800)).length
			admittedCount += capture.pushStableText(`第 ${burst + 1} 轮发言结束。`).length
			admittedCount += capture.pushPcm(new Int16Array(32_000).fill(0)).length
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
			name: 'NLE TrackCapture admission & Gemini empty-commit tolerance',
			passed: admittedCount === 3 && events.length === 0,
			metrics: {
				admittedBlocks: admittedCount,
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
