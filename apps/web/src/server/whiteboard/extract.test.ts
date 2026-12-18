import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ReasoningEffort, TranscriptTurn, UserAnnotation } from '../../shared/types.ts'
import { buildSpeakerCatalog, makeSpeakerKey } from '../../shared/whiteboard/speakers.ts'
import { MockLlmProvider } from '../providers.ts'
import { estimateTokenCount } from '../usageStats.ts'
import {
	buildWhiteboardSystemPrompt,
	buildWhiteboardUserPrompt,
	computeWhiteboardInputFingerprint,
	DEFAULT_MAX_INPUT_TOKENS,
	generateMeetingWhiteboardArtifact,
	groundAndVerifySemanticGraph,
	isEffectiveAppliedAnnotation,
	normalizeRawWhiteboardGraph,
	parseJsonLenient,
	selectBoundedTranscriptTurns,
	type WhiteboardExtractorSnapshot,
} from './extract.ts'

function makeSnapshot(
	overrides?: Partial<WhiteboardExtractorSnapshot>,
): WhiteboardExtractorSnapshot {
	return {
		meetingId: 'mtg-c14-c15',
		title: '电商转化归因与 SQLite 连接池评审',
		scene: '技术评审',
		createdAt: '2026-12-10T09:00:00.000Z',
		attendees: [
			{ name: '我' },
			{ name: '张工', title: 'SRE' },
			{ name: 'Priya', title: 'Product Lead' },
		],
		turns: [
			{
				id: 'turn-c14',
				track: 'remote',
				speaker: '张工',
				text: '上周结算页转化率下降了 3.2pp，我会在周三前把归因报告发给大家；另外 SQLite 读连接池建议从 16 调到 8。',
				at: '01:15',
				startMs: 75_000,
				endMs: 84_000,
				final: true,
				paralinguistics: {
					emotion: 'anxious',
					emotionLabel: '紧张',
					emotionConfidence: 0.82,
					conflictScore: 0.72,
				},
			},
			{
				id: 'turn-c15',
				track: 'mic',
				speaker: '我',
				text: '同意读池从 16 降到 8，我们先完成周三归因报告核验，然后本周五 22:00 灰度上线。',
				at: '02:05',
				startMs: 125_000,
				endMs: 132_000,
				final: true,
			},
		],
		notes: {
			overview:
				'转化率下降 3.2pp 需在周三前提交归因报告，SQLite 读池从 16 调至 8 并定于周五 22:00 灰度。',
			decisions: ['SQLite 读连接池由 16 调整至 8，周五 22:00 灰度上线'],
			actions: [
				{ id: 'act-1', text: '周三前提交转化率下降 3.2pp 归因报告', owner: '张工', done: false },
				{ id: 'act-2', text: '周五 22:00 执行 SQLite 读池 16->8 灰度', owner: '我', done: false },
			],
			risks: ['转化率下降 3.2pp 尚未完全定位'],
			chapters: [{ at: 0, label: '归因与连接池调整' }],
		},
		workspace: {
			meetingId: 'mtg-c14-c15',
			revision: 1,
			executiveSummary: {
				overview: '转化率与读连接池对齐。',
				decisions: [],
				actions: [],
			},
			entities: [{ id: 'ent-priya', kind: 'person', name: 'Priya', aliases: [] }],
			timelineNodes: [],
		},
		annotations: [
			{
				id: 'ann-ok',
				meetingId: 'mtg-c14-c15',
				scope: 'notes',
				targetId: 'notes:actions',
				quote: '周五灰度',
				note: '确认精确时间为周五 22:00',
				status: 'applied',
				result: '已更新为周五 22:00',
				createdAt: '2026-12-10T09:10:00.000Z',
			},
			{
				id: 'ann-fail',
				meetingId: 'mtg-c14-c15',
				scope: 'notes',
				targetId: 'notes:risks',
				quote: '风险',
				note: '忽略失败批注',
				status: 'applied',
				result: 'AI 修改失败：timeout',
				createdAt: '2026-12-10T09:11:00.000Z',
			},
		],
		...overrides,
	}
}

describe('whiteboard extractor & grounding', () => {
	it('filters out failed applied annotations cleanly', () => {
		const snap = makeSnapshot()
		const validAnn = snap.annotations[0]
		const fakeAppliedErr = snap.annotations[1]
		assert.ok(validAnn && fakeAppliedErr)
		const pendingAnn: UserAnnotation = { ...validAnn, id: 'ann-pend', status: 'pending' }
		assert.equal(isEffectiveAppliedAnnotation(validAnn), true)
		assert.equal(isEffectiveAppliedAnnotation(fakeAppliedErr), false)
		assert.equal(isEffectiveAppliedAnnotation(pendingAnn), false)
	})

	it('enforces bounded token selection and notes_only fallback', () => {
		const emptySel = selectBoundedTranscriptTurns([], 6000, true)
		assert.equal(emptySel.coverage.mode, 'notes_only')
		assert.equal(emptySel.coverage.notesStale, true)
		assert.equal(emptySel.selectedTurns.length, 0)

		const longTurns: TranscriptTurn[] = Array.from({ length: 40 }, (_, i) => ({
			id: `long-${i}`,
			track: i % 2 === 0 ? 'mic' : 'remote',
			speaker: i % 2 === 0 ? '我' : '张工',
			text: `第 ${i} 段讨论内容：我们需要评估系统吞吐量、慢查询比例以及灰度的风险与回滚预案 ${'详情'.repeat(40)}`,
			at: `00:${String(i).padStart(2, '0')}`,
			startMs: i * 1000,
			endMs: i * 1000 + 800,
			final: true,
			paralinguistics:
				i === 15
					? {
							emotion: 'anxious',
							emotionLabel: '紧张',
							emotionConfidence: 0.88,
							conflictScore: 0.85,
						}
					: undefined,
		}))
		const bounded = selectBoundedTranscriptTurns(longTurns, 600, false)
		assert.equal(bounded.coverage.mode, 'truncated')
		assert.ok(bounded.coverage.includedTurns < 40)
		assert.ok(bounded.selectedTurns.some((t) => t.id === 'long-15')) // high-conflict kept
		assert.ok(bounded.selectedTurns.some((t) => t.id === 'long-39')) // tail kept
	})

	it('downgrades fabricated turnIds, respects notes_only without timestamps, and strips mentioned_only speakers', () => {
		const snap = makeSnapshot()
		const participants = buildSpeakerCatalog({
			id: snap.meetingId,
			turns: snap.turns,
			workspace: snap.workspace,
			attendees: snap.attendees,
		})
		const priya = participants.find((p) => p.displayName === 'Priya')
		assert.ok(priya && priya.identityKind === 'mentioned_only')

		const verified = groundAndVerifySemanticGraph(
			{
				meetingId: snap.meetingId,
				title: snap.title,
				scene: snap.scene,
				createdAt: snap.createdAt,
				participants: [],
				topics: [
					{
						id: 't1',
						slug: 'conversion-and-pool',
						title: '转化与读池',
						pattern: 'option_tradeoff',
						status: 'decided',
						viewpoints: [
							{
								id: 'v-real',
								speakerKey: makeSpeakerKey(snap.meetingId, 'remote', '张工'),
								stance: 'proposal',
								claim: '转化率下降 3.2pp，周三前出报告，读池 16->8',
								evidenceRefs: [
									{
										sourceKind: 'turn',
										meetingId: snap.meetingId,
										turnId: 'turn-c14',
										quoteExcerpt: '转化率下降了 3.2pp',
									},
									{
										sourceKind: 'turn',
										meetingId: snap.meetingId,
										turnId: 'fabricated-turn-999',
										quoteExcerpt: '捏造的原文',
									},
								],
							},
							{
								id: 'v-priya-fake',
								speakerKey: priya.speakerKey,
								stance: 'support',
								claim: 'Priya 并没有实际发言，应被剔除',
								evidenceRefs: [],
							},
						],
						logicNodes: [
							{
								id: 'n1',
								kind: 'decision',
								label: '周五 22:00 灰度上线',
								speakerKeys: [makeSpeakerKey(snap.meetingId, 'mic', '我'), priya.speakerKey],
								evidenceRefs: [
									{
										sourceKind: 'turn',
										meetingId: snap.meetingId,
										turnId: 'turn-c15',
										quoteExcerpt: '周五 22:00 灰度上线',
									},
								],
							},
						],
						logicEdges: [],
						summaryCard: {
							headline: '转化率 -3.2pp；读池 16->8 周五 22:00 灰度',
							conclusion: '周三前提交归因报告后上线。',
							metrics: [],
							comparisons: [],
							risks: [],
							openQuestions: [],
						},
					},
				],
				crossLinks: [],
				actionsSnapshot: [],
			},
			{
				snap,
				participants,
				coverage: { mode: 'full', includedTurns: 2, totalTurns: 2, notesStale: false },
			},
		)

		const topic0 = verified.topics[0]
		assert.ok(topic0)
		const vps = topic0.viewpoints
		assert.equal(vps.length, 1) // Priya viewpoint stripped
		assert.equal(vps[0]?.evidenceRefs[0]?.sourceKind, 'turn')
		assert.equal(vps[0]?.evidenceRefs[0]?.at, '01:15')
		assert.equal(vps[0]?.evidenceRefs[1]?.sourceKind, 'inference')
		assert.equal(vps[0]?.evidenceRefs[1]?.turnId, undefined)

		// notes_only mode strips fake turn timestamps
		const notesOnlyGraph = groundAndVerifySemanticGraph(verified, {
			snap: makeSnapshot({ turns: [] }),
			participants,
			coverage: { mode: 'notes_only', includedTurns: 0, totalTurns: 0, notesStale: false },
		})
		assert.equal(notesOnlyGraph.topics[0]?.viewpoints[0]?.evidenceRefs[0]?.sourceKind, 'note')
		assert.equal(notesOnlyGraph.topics[0]?.viewpoints[0]?.evidenceRefs[0]?.at, undefined)
	})

	it('generates full artifact via MockLlmProvider and repairs malformed first output', async () => {
		const snap = makeSnapshot()
		const mock = new MockLlmProvider()
		const fp1 = computeWhiteboardInputFingerprint(snap)
		const fp2 = computeWhiteboardInputFingerprint(makeSnapshot({ title: 'Changed Title' }))
		assert.notEqual(fp1, fp2)

		// First attempt returns broken JSON, second attempt returns MockLlmProvider valid JSON
		let calls = 0
		const res = await generateMeetingWhiteboardArtifact({
			snapshot: snap,
			runId: 'wb-run-1',
			invokeLlm: async (req) => {
				calls += 1
				if (calls === 1) return '{broken json'
				return mock.generateText({
					systemPrompt: 'Return MECE semantic graph. Marker: MEETING_WHITEBOARD_EXTRACTOR_V1',
					userPrompt: req.userPrompt,
				})
			},
		})
		assert.equal(calls, 2)
		assert.equal(res.artifact.runId, 'wb-run-1')
		assert.equal(res.artifact.schemaVersion, 1)
		assert.ok(res.previewSvg.startsWith('<svg '))
		assert.ok(res.artifact.board.shapes.length > 0)
		// Mentioned-only Priya is not classified as speaker
		const priya = res.artifact.semanticGraph.participants.find((p) => p.displayName === 'Priya')
		assert.equal(priya?.identityKind, 'mentioned_only')

		// Both attempts failing throws clean error
		await assert.rejects(
			() =>
				generateMeetingWhiteboardArtifact({
					snapshot: snap,
					runId: 'wb-run-fail',
					invokeLlm: async () => 'not valid json',
				}),
			/Whiteboard semantic extraction failed/,
		)
	})

	it('bounds 158-turn hour-long meetings strictly, tolerates compact/synonym/truncated outputs, and rescues primary timeouts via fast path', async () => {
		const bigTurns: TranscriptTurn[] = Array.from({ length: 158 }, (_, i) => ({
			id: `turn-big-${i}`,
			track: i % 3 === 0 ? 'mic' : 'remote',
			speaker: i % 3 === 0 ? '我' : i % 3 === 1 ? '张工' : '李敏',
			text: `第 ${i + 1} 轮讨论：围绕 SOX 合规排期、转化率波动归因、SQLite 连接池参数以及灰度验证节奏进行详细对齐 ${'补充说明'.repeat(24)}`,
			at: `${String(Math.floor(i / 3)).padStart(2, '0')}:${String((i % 3) * 20).padStart(2, '0')}`,
			startMs: i * 20_000,
			endMs: i * 20_000 + 15_000,
			final: true,
			paralinguistics:
				i === 70
					? {
							emotion: 'anxious',
							emotionLabel: '紧张',
							emotionConfidence: 0.9,
							conflictScore: 0.86,
						}
					: undefined,
		}))
		const bigSnap = makeSnapshot({ turns: bigTurns })
		const participants = buildSpeakerCatalog({
			id: bigSnap.meetingId,
			turns: bigSnap.turns,
			workspace: bigSnap.workspace,
			attendees: bigSnap.attendees,
		})

		// 1. Strict total budget on 158-turn meeting (was 58KB / 20k tokens; now <= 4600 tokens)
		const promptData = buildWhiteboardUserPrompt({ snap: bigSnap, participants })
		assert.equal(promptData.coverage.mode, 'truncated')
		assert.ok(
			estimateTokenCount(promptData.userPrompt) <= DEFAULT_MAX_INPUT_TOKENS + 400,
			`expected bounded prompt tokens, got ${estimateTokenCount(promptData.userPrompt)}`,
		)
		assert.ok(promptData.userPrompt.length < 18_000)
		assert.ok(promptData.selectedTurns.some((t) => t.id === 'turn-big-70')) // conflict turn kept
		assert.ok(promptData.selectedTurns.some((t) => t.id === 'turn-big-157')) // tail kept

		// System prompt explicitly documents exact schema & enum literals
		const sysPrompt = buildWhiteboardSystemPrompt(true)
		assert.ok(sysPrompt.includes('"decided|disputed|open|info"'))
		assert.ok(sysPrompt.includes('"support|oppose|question|proposal|constraint|fact"'))

		// 2. Lenient JSON parser strips trailing commas and recovers truncated JSON
		const withTrailing = parseJsonLenient('```json\n{"topics":[{"title":"A",},],}\n```') as {
			topics: Array<{ title: string }>
		}
		assert.equal(withTrailing.topics[0]?.title, 'A')

		const truncatedParsed = parseJsonLenient(
			'{"topics":[{"title":"归因排查","status":"resolved","pattern":"debate","viewpoints":[{"s":"S1","stance":"agree","claim":"同意周三交报告","t":["T1"],"q":"周三前"}],"nodes":[{"id":"n1","kind":"blocker","label":"转化下降"}],"edges":[],"summary":{"headline":"先归因后灰度","conclusion":"周三给报告"}}],"crossLinks":[{"from":0,"to":',
		) as { topics: Array<{ title: string }> }
		assert.equal(truncatedParsed.topics[0]?.title, '归因排查')

		// 3. Normalizer coerces synonyms, synthesizes missing host fields/ids/slugs, rejects mentioned_only
		const normalized = normalizeRawWhiteboardGraph(
			{
				topics: [
					{
						title: '转化与读池',
						status: 'resolved',
						pattern: 'compare',
						viewpoints: [
							{ s: 'S1', stance: 'agree', claim: '同意先出归因报告', t: ['T1'], q: '归因' },
							{ s: 'Priya', stance: 'pro', claim: '未发言人员应过滤', t: ['T1'] },
						],
						nodes: [
							{ id: 'n1', kind: 'blocker', label: '转化率波动', s: ['S1'], t: 'T1' },
							{ id: 'n2', kind: 'agreed', label: '周五 22:00 灰度', s: ['S2'] },
						],
						edges: [{ from: 'n1', to: 'n2', rel: 'triggers', label: '推动' }],
						summary: {
							headline: '先定位归因再灰度',
							conclusion: '周三给报告，周五 22:00 上线。',
							metrics: [{ label: '转化率', value: '-3.2pp' }],
							comparisons: [{ option: '读池 8', pros: '降锁争用', cons: '长尾排队' }],
						},
					},
					{
						title: '合规排期',
						status: 'pending',
						pattern: 'roadmap',
						viewpoints: [{ s: '张工', stance: 'concern', claim: '担心跨区同步延迟', t: ['T2'] }],
						nodes: [{ kind: 'deadline', label: '周三交付' }],
						edges: [],
						summary: { headline: '周三同步进展' },
					},
				],
				crossLinks: [{ from: 0, to: 1, label: '依赖' }],
				executiveSummary: { headline: '两项主线同步推进', takeaways: ['周三归因', '周五灰度'] },
			},
			{
				snap: makeSnapshot({ scene: '', createdAt: '' }),
				participants,
				speakerAliases: promptData.speakerAliases,
				turnAliasToId: promptData.turnAliasToId,
			},
		)
		assert.equal(normalized.scene, '常规会议')
		assert.ok(normalized.createdAt.length > 0)
		assert.equal(normalized.topics.length, 2)
		assert.equal(normalized.topics[0]?.status, 'decided')
		assert.equal(normalized.topics[0]?.pattern, 'option_tradeoff')
		assert.equal(normalized.topics[0]?.viewpoints.length, 1) // Priya filtered
		assert.equal(normalized.topics[0]?.viewpoints[0]?.stance, 'support')
		assert.equal(normalized.topics[0]?.logicNodes[0]?.kind, 'risk')
		assert.equal(normalized.topics[0]?.logicNodes[1]?.kind, 'decision')
		assert.equal(normalized.topics[0]?.logicEdges[0]?.relation, 'causes')
		assert.equal(normalized.topics[1]?.status, 'open')
		assert.equal(normalized.topics[1]?.pattern, 'timeline')
		assert.equal(normalized.crossLinks.length, 1)

		// 4. Primary timeout automatically falls back to fast=true, reasoningEffort='low' rescue and succeeds
		const seenCalls: Array<{ fast?: boolean; effort?: ReasoningEffort; promptLen: number }> = []
		const mock = new MockLlmProvider()
		const rescued = await generateMeetingWhiteboardArtifact({
			snapshot: bigSnap,
			runId: 'wb-rescue-1',
			primaryTimeoutMs: 40,
			rescueTimeoutMs: 2000,
			invokeLlm: async (req) => {
				seenCalls.push({
					fast: req.fast,
					effort: req.reasoningEffort,
					promptLen: req.userPrompt.length,
				})
				if (seenCalls.length === 1) {
					return await new Promise<string>((_, reject) => {
						req.signal?.addEventListener('abort', () => reject(new Error('Primary timeout')))
					})
				}
				return mock.generateText({ systemPrompt: req.systemPrompt, userPrompt: req.userPrompt })
			},
		})
		assert.equal(seenCalls.length, 2)
		assert.equal(seenCalls[0]?.fast, false)
		assert.equal(seenCalls[0]?.effort, 'low')
		assert.equal(seenCalls[1]?.fast, true)
		assert.equal(seenCalls[1]?.effort, 'low')
		assert.ok((seenCalls[1]?.promptLen ?? 0) <= (seenCalls[0]?.promptLen ?? 0))
		assert.ok(rescued.artifact.board.shapes.length > 0)

		// 5. Explicit user cancel aborts immediately without running rescue
		const userController = new AbortController()
		let cancelCalls = 0
		await assert.rejects(
			() =>
				generateMeetingWhiteboardArtifact({
					snapshot: makeSnapshot(),
					runId: 'wb-cancel-1',
					signal: userController.signal,
					invokeLlm: async () => {
						cancelCalls += 1
						userController.abort(new Error('User cancelled'))
						throw new Error('aborted')
					},
				}),
			/Whiteboard generation cancelled/,
		)
		assert.equal(cancelCalls, 1)

		// 6. Full enum synonym coverage + full-format evidenceRefs + empty-topics rescue
		const fullEnumNorm = normalizeRawWhiteboardGraph(
			{
				topics: [
					{
						title: '全枚举核验',
						status: 'contested',
						pattern: 'clash',
						viewpoints: [
							{
								speakerKey: 'S1',
								stance: 'doubt',
								claim: '提问',
								evidenceRefs: [{ sourceKind: 'note', quoteExcerpt: '笔记' }],
							},
							{ speakerKey: 'S1', stance: 'suggest', claim: '提议', t: 'T1' },
							{ speakerKey: 'S1', stance: 'limit', claim: '约束' },
							{ speakerKey: 'S1', stance: 'unknown-raw', claim: '事实' },
						],
						logicNodes: [
							{ id: 'x1', kind: 'choice', label: '备选' },
							{ id: 'x2', kind: 'other', label: '概念' },
							{ id: 'x2', kind: 'option', label: '重名节点自动去重' },
						],
						logicEdges: [
							{ from: 'x1', to: 'x2', rel: 'prevents' },
							{ from: 'x2', to: 'x1', rel: 'enables' },
							{ from: 'x1', to: 'x2-3', rel: 'versus' },
							{ from: 'x2-3', to: 'x1', rel: 'next' },
						],
						summaryCard: { headline: '核验', conclusion: '完成' },
					},
					{
						title: '信息同步',
						status: 'fyi',
						pattern: 'other',
						viewpoints: [],
						logicNodes: [],
						logicEdges: [],
						summary: {},
					},
				],
			},
			{
				snap: makeSnapshot(),
				participants,
				speakerAliases: promptData.speakerAliases,
				turnAliasToId: promptData.turnAliasToId,
			},
		)
		assert.equal(fullEnumNorm.topics[0]?.status, 'disputed')
		assert.equal(fullEnumNorm.topics[0]?.pattern, 'debate_clash')
		assert.equal(fullEnumNorm.topics[0]?.viewpoints[0]?.stance, 'question')
		assert.equal(fullEnumNorm.topics[0]?.viewpoints[1]?.stance, 'proposal')
		assert.equal(fullEnumNorm.topics[0]?.viewpoints[2]?.stance, 'constraint')
		assert.equal(fullEnumNorm.topics[0]?.viewpoints[3]?.stance, 'fact')
		assert.equal(fullEnumNorm.topics[0]?.logicNodes[0]?.kind, 'option')
		assert.equal(fullEnumNorm.topics[0]?.logicNodes[1]?.kind, 'concept')
		assert.equal(fullEnumNorm.topics[0]?.logicEdges[0]?.relation, 'blocks')
		assert.equal(fullEnumNorm.topics[0]?.logicEdges[1]?.relation, 'supports')
		assert.equal(fullEnumNorm.topics[0]?.logicEdges[2]?.relation, 'contrasts')
		assert.equal(fullEnumNorm.topics[0]?.logicEdges[3]?.relation, 'leads_to')
		assert.equal(fullEnumNorm.topics[1]?.status, 'info')
		assert.equal(fullEnumNorm.topics[1]?.pattern, 'causal_flow')
		assert.throws(() => parseJsonLenient('plain text without braces'), /No JSON object/)
		assert.throws(
			() =>
				normalizeRawWhiteboardGraph('not-an-object', {
					snap: makeSnapshot(),
					participants,
					speakerAliases: promptData.speakerAliases,
					turnAliasToId: promptData.turnAliasToId,
				}),
			/must be a JSON object/,
		)
		assert.throws(
			() =>
				normalizeRawWhiteboardGraph(
					{},
					{
						snap: makeSnapshot(),
						participants,
						speakerAliases: promptData.speakerAliases,
						turnAliasToId: promptData.turnAliasToId,
					},
				),
			/missing topics array/,
		)
	})
})
