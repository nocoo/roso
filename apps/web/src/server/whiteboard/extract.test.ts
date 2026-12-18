import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TranscriptTurn, UserAnnotation } from '../../shared/types.ts'
import { buildSpeakerCatalog, makeSpeakerKey } from '../../shared/whiteboard/speakers.ts'
import { MockLlmProvider } from '../providers.ts'
import {
	computeWhiteboardInputFingerprint,
	generateMeetingWhiteboardArtifact,
	groundAndVerifySemanticGraph,
	isEffectiveAppliedAnnotation,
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
})
