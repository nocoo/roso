import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type WebSocket from 'ws'
import { shouldAnalyzeTurnAudio } from '../src/server/audioIntel.ts'
import { planBatchWindowCommit } from '../src/server/compute/batchWindowPlanner.ts'
import { TrackAdmissionEngine } from '../src/server/live/realtime/trackAdmissionFsm.ts'
import {
	LiveSessionHarness,
	synthAmbientNoisePcm,
	synthSilencePcm,
	synthTonePcm,
} from '../src/server/live/testing/liveSessionHarness.ts'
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
			const wmBuf = new TrackAdmissionEngine({ track: 'remote' })
			wmBuf.pushPcm(new Int16Array(16_000), { muted: true })
			wmBuf.pushPcm(new Int16Array(32_000).fill(3200), { muted: false })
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

	// Eval-L6: T4 45-Minute Synthetic Dual-Track Replay Budget Gate (docs/07 §8.4.1)
	{
		const evalL6 = await runSynthetic45mReplayBudgetGate()
		checks.push(evalL6)
	}

	return {
		passed: checks.every((c) => c.passed),
		durationMs: Math.round(performance.now() - t0),
		checks,
	}
}

type SyntheticVoiceKind = 'remote' | 'mic_hao' | 'mic_keyi'

interface DecodedBurst {
	kind: SyntheticVoiceKind
	startMs: number
	endMs: number
}

function decodeSyntheticAudioBuffer(audioBuffer: Buffer): DecodedBurst[] {
	const pcmBytes = Math.max(0, audioBuffer.byteLength - 44)
	const totalSamples = Math.floor(pcmBytes / 2)
	const hopSamples = 800 // 50ms at 16kHz
	const bursts: DecodedBurst[] = []

	for (let offset = 0; offset < totalSamples; offset += hopSamples) {
		const len = Math.min(hopSamples, totalSamples - offset)
		if (len < 160) break
		let sumSq = 0
		let crossings = 0
		let prev = audioBuffer.readInt16LE(44 + offset * 2)
		sumSq += prev * prev
		for (let i = 1; i < len; i++) {
			const s = audioBuffer.readInt16LE(44 + (offset + i) * 2)
			sumSq += s * s
			if ((prev >= 0 && s < 0) || (prev < 0 && s >= 0)) crossings += 1
			prev = s
		}
		const rms = Math.sqrt(sumSq / len) / 32768
		if (rms < 0.04) continue
		const zcr = crossings / len
		const kind: SyntheticVoiceKind = zcr < 0.058 ? 'remote' : zcr < 0.089 ? 'mic_hao' : 'mic_keyi'
		const startMs = Math.round((offset * 1000) / TIMELINE_SAMPLE_RATE)
		const endMs = Math.round(((offset + len) * 1000) / TIMELINE_SAMPLE_RATE)
		const prevBurst = bursts[bursts.length - 1]
		const mergeGapMs = kind === 'remote' ? 600 : 150
		if (prevBurst && prevBurst.kind === kind && startMs - prevBurst.endMs <= mergeGapMs) {
			prevBurst.endMs = endMs
		} else {
			bursts.push({ kind, startMs, endMs })
		}
	}

	return bursts
}

async function runSynthetic45mReplayBudgetGate(): Promise<EvalCheckResult> {
	const TOTAL_SECONDS = 45 * 60 // 2700s (45 minutes)
	const TICK_MS = 500
	const TOTAL_TICKS = (TOTAL_SECONDS * 1000) / TICK_MS

	// 10 >= 200ms short mic responses ("好" / "可以的") spaced across the 45-minute meeting
	const shortResponses: Array<{ sec: number; kind: 'mic_hao' | 'mic_keyi'; text: string }> = [
		{ sec: 180, kind: 'mic_hao', text: '好。' },
		{ sec: 450, kind: 'mic_keyi', text: '可以的。' },
		{ sec: 720, kind: 'mic_hao', text: '好。' },
		{ sec: 990, kind: 'mic_keyi', text: '可以的。' },
		{ sec: 1260, kind: 'mic_hao', text: '好。' },
		{ sec: 1530, kind: 'mic_keyi', text: '可以的。' },
		{ sec: 1800, kind: 'mic_hao', text: '好。' },
		{ sec: 2070, kind: 'mic_keyi', text: '可以的。' },
		{ sec: 2340, kind: 'mic_hao', text: '好。' },
		{ sec: 2550, kind: 'mic_keyi', text: '可以的。' },
	]
	const shortResponseByTick = new Map<number, (typeof shortResponses)[number]>()
	for (const sr of shortResponses) {
		shortResponseByTick.set(sr.sec * 2, sr)
	}

	// 2 remote streaming outages strictly > 22s (26s each) with continuous voiced remote audio
	const remoteOutages: ReadonlyArray<readonly [number, number]> = [
		[660, 686],
		[1740, 1766],
	]
	const isInRemoteOutage = (sec: number): boolean =>
		remoteOutages.some(([lo, hi]) => sec >= lo && sec < hi)

	let inLivePhase = true
	const liveBatchAudioSpansSec: number[] = []
	const drainBatchAudioSpansSec: number[] = []
	let batchRequestsDone = 0

	const harness = new LiveSessionHarness({
		mode: 'dual',
		destinationPolicy: 'cloud_allowed',
		batchProviderKind: 'cloud_mai',
		enableParalinguistics: true,
		firstTickDelayMs: 480_000,
		periodicIntervalMs: 480_000,
		onBatchTranscribe: (req) => {
			batchRequestsDone += 1
			const spanSec = req.audioSamples / TIMELINE_SAMPLE_RATE
			if (inLivePhase) {
				liveBatchAudioSpansSec.push(spanSec)
			} else {
				drainBatchAudioSpansSec.push(spanSec)
			}

			const bursts = decodeSyntheticAudioBuffer(req.audioBuffer)
			const phrases: Array<{
				speaker: number
				offsetMs: number
				durationMs: number
				text: string
				words: Array<{ text: string; offsetMs: number; durationMs: number }>
			}> = []

			for (const b of bursts) {
				if (b.kind === 'mic_hao' || b.kind === 'mic_keyi') {
					const label = b.kind === 'mic_hao' ? '好。' : '可以的。'
					const dur = Math.max(200, b.endMs - b.startMs)
					phrases.push({
						speaker: 0,
						offsetMs: b.startMs,
						durationMs: dur,
						text: label,
						words: [{ text: label, offsetMs: b.startMs, durationMs: dur }],
					})
					continue
				}
				const totalDur = Math.max(800, b.endMs - b.startMs)
				const sliceCount = Math.max(1, Math.round(totalDur / 10_000))
				const sliceMs = Math.floor(totalDur / sliceCount)
				const tokens = ['远端正在', '同步推进', '长会架构', '验证评审。']
				for (let s = 0; s < sliceCount; s++) {
					const segStart = b.startMs + s * sliceMs
					const segEnd = s === sliceCount - 1 ? b.endMs : segStart + sliceMs
					const segDur = Math.max(400, segEnd - segStart)
					const wordDur = Math.max(100, Math.floor(segDur / tokens.length))
					const words = tokens.map((tok, wIdx) => ({
						text: tok,
						offsetMs: segStart + wIdx * wordDur,
						durationMs:
							wIdx === tokens.length - 1 ? Math.max(100, segDur - wIdx * wordDur) : wordDur,
					}))
					phrases.push({
						speaker: 1,
						offsetMs: segStart,
						durationMs: segDur,
						text: tokens.join(''),
						words,
					})
				}
			}

			return {
				provider: 'larky-mai',
				model: 'MAI-Transcribe-2.5',
				timingMode: 'exact_word',
				phrases,
			}
		},
	})

	try {
		const mtgId = harness.createMeeting({ title: 'Eval-L6 45m Synthetic Replay', mode: 'dual' })
		await harness.start(mtgId)

		// Pre-allocated PCM chunks to keep 45-minute synthesis fast with minimal heap churn
		const micAmbient500ms = synthAmbientNoisePcm(8_000, 0.009)
		const micAmbient250ms = synthAmbientNoisePcm(4_000, 0.009)
		const micShortHao250ms = synthTonePcm(4_000, 8_500, 0.25)
		const micShortKeyi250ms = synthTonePcm(4_000, 8_500, 0.31)
		const remoteVoiced500ms = synthTonePcm(8_000, 7_500, 0.11)
		const remoteSilence500ms = synthSilencePcm(8_000)

		for (let tick = 0; tick < TOTAL_TICKS; tick++) {
			const sec = tick * 0.5
			const shortResp = shortResponseByTick.get(tick)

			if (shortResp) {
				harness.orchestrator.ingestPcmFrame(
					mtgId,
					'mic',
					shortResp.kind === 'mic_hao' ? micShortHao250ms : micShortKeyi250ms,
				)
				harness.orchestrator.ingestPcmFrame(mtgId, 'mic', micAmbient250ms)
				harness.emitStreamDelta(mtgId, 'mic', shortResp.text)
			} else {
				harness.orchestrator.ingestPcmFrame(mtgId, 'mic', micAmbient500ms)
			}

			// Remote speaks continuously with a brief 1s pause every 28s, plus 2 >22s streaming outages
			const inOutage = isInRemoteOutage(sec)
			const inBreathPause = !inOutage && Math.floor(sec) % 28 === 27
			if (inBreathPause) {
				harness.orchestrator.ingestPcmFrame(mtgId, 'remote', remoteSilence500ms)
			} else {
				harness.orchestrator.ingestPcmFrame(mtgId, 'remote', remoteVoiced500ms)
				if (!inOutage && tick % 4 === 3) {
					const endSentence = tick % 8 === 7
					harness.emitStreamDelta(
						mtgId,
						'remote',
						endSentence ? '长会架构验证评审。' : '远端正在同步推进',
					)
				}
			}

			await harness.clock.advanceBy(TICK_MS)
			// Yield briefly to libuv threadpool every 15s of simulated time so fs/promises WAV reads finish
			if (tick % 30 === 29) {
				await new Promise((r) => setTimeout(r, 1))
				await harness.clock.drainMicrotasks()
				harness.clock.drainMacrotasks(256)
				await harness.clock.drainMicrotasks()
			}
		}

		// Let in-flight live calibration settle before entering Draining
		await harness.flushCalibrationTimers(3, 7_000)

		const preDrainJournal = harness.vault.getCaptureJournalState(mtgId)
		const micSteadyNoiseFalseGaps = preDrainJournal.unresolved.filter(
			(u) => u.track === 'mic',
		).length
		const remoteOutageUnresolvedBeforeDrain = preDrainJournal.unresolved.filter(
			(u) => u.track === 'remote',
		).length

		inLivePhase = false
		await harness.endMeeting(mtgId)

		harness.assertSessionInvariants(mtgId, {
			checkpoint: 'post_drain',
			expectHealthyProviders: true,
		})

		const detail = harness.vault.getMeeting(mtgId)
		const turns = detail?.turns ?? []

		// Gate 1b: 100% 1-to-1 short-utterance recall (>= 200ms mic "好" / "可以的")
		const micTurns = turns.filter((t) => t.track === 'mic')
		const usedShortTurnIds = new Set<string>()
		let recalledShortCount = 0
		for (const sr of shortResponses) {
			const targetMs = sr.sec * 1000
			const expectedToken = sr.kind === 'mic_hao' ? '好' : '可以的'
			const matchedTurn = micTurns.find(
				(t) =>
					!usedShortTurnIds.has(t.id) &&
					t.text.includes(expectedToken) &&
					t.startMs <= targetMs + 6_000 &&
					t.endMs >= targetMs - 6_000,
			)
			if (matchedTurn) {
				usedShortTurnIds.add(matchedTurn.id)
				recalledShortCount += 1
			}
		}
		const shortUtteranceRecall = recalledShortCount / shortResponses.length

		// Gate 2: Non-drain live_batch_calibrate average covered audio span >= 18s (unrounded float check)
		const rawAvgLiveBatchAudioSpanSec =
			liveBatchAudioSpansSec.length > 0
				? liveBatchAudioSpansSec.reduce((sum, v) => sum + v, 0) / liveBatchAudioSpansSec.length
				: 0
		const avgLiveBatchAudioSpanSec = Number(rawAvgLiveBatchAudioSpanSec.toFixed(2))

		// Gate 3: audio_jev calls <= eligible finalized turns * 1.0
		const eligibleFinalizedTurns = turns.filter((t) => shouldAnalyzeTurnAudio(t)).length
		const paralinguisticsCalls = harness.egress.paralinguisticsCalls
		const paralinguisticsWithinBudget =
			eligibleFinalizedTurns > 0 && paralinguisticsCalls <= eligibleFinalizedTurns

		// Gate 4: Cross-track out-of-order float-up count === 0
		let crossTrackOutOfOrderCount = 0
		for (let i = 1; i < turns.length; i++) {
			if (turns[i]!.startMs < turns[i - 1]!.startMs) {
				crossTrackOutOfOrderCount += 1
			}
		}

		const passed =
			micSteadyNoiseFalseGaps === 0 &&
			remoteOutageUnresolvedBeforeDrain >= 2 &&
			shortUtteranceRecall === 1 &&
			liveBatchAudioSpansSec.length >= 40 &&
			rawAvgLiveBatchAudioSpanSec >= 18 &&
			paralinguisticsWithinBudget &&
			crossTrackOutOfOrderCount === 0

		return {
			id: 'Eval-L6',
			name: '45m synthetic dual-track replay budget gate (T4)',
			passed,
			metrics: {
				simulatedSeconds: TOTAL_SECONDS,
				totalFinalTurns: turns.length,
				micSteadyNoiseFalseGaps,
				remoteOutageUnresolvedBeforeDrain,
				shortUtteranceRecall,
				liveBatchCalls: liveBatchAudioSpansSec.length,
				drainBatchCalls: drainBatchAudioSpansSec.length,
				totalBatchCalls: batchRequestsDone,
				avgLiveBatchAudioSpanSec,
				eligibleFinalizedTurns,
				paralinguisticsCalls,
				crossTrackOutOfOrderCount,
			},
		}
	} finally {
		await harness.dispose()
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
