import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MeetingDetail } from '../types.ts'
import { validateWhiteboardGeometry } from './geometry.ts'
import { compileWhiteboardBoard } from './layout.ts'
import { renderWhiteboardPreviewSvg } from './previewSvg.ts'
import { buildSpeakerCatalog, makeSpeakerKey } from './speakers.ts'
import {
	type MeetingSemanticGraph,
	MeetingSemanticGraphSchema,
	WHITEBOARD_ENGINE_VERSION,
	WHITEBOARD_SCHEMA_VERSION,
	WHITEBOARD_VIEWER_ID,
	type WhiteboardBoard,
} from './types.ts'

function baseMeeting(): Pick<MeetingDetail, 'id' | 'turns' | 'workspace' | 'attendees'> {
	return {
		id: 'mtg-1',
		attendees: [{ name: 'Alex' }, { name: 'Priya', title: 'Product Lead' }],
		turns: [
			{
				id: 't1',
				track: 'mic',
				speaker: 'Alex',
				text: '我们需要先把 SQLite 读连接池从 16 调整到 8。',
				at: '00:12',
				startMs: 12_000,
				endMs: 16_000,
				final: true,
			},
			{
				id: 't2',
				track: 'remote',
				speaker: 'Alex',
				text: '我担心降到 8 会影响峰值吞吐。',
				at: '00:25',
				startMs: 25_000,
				endMs: 29_000,
				final: true,
			},
			{
				id: 't3',
				track: 'remote',
				speaker: '远端-1',
				text: '转化率目前下降了 3.2pp，需要先排查归因。',
				at: '00:40',
				startMs: 40_000,
				endMs: 44_000,
				final: true,
			},
			{
				id: 't4',
				track: 'remote',
				speaker: '远端-2',
				text: '周三前给出分析报告，周五 22:00 灰度上线。',
				at: '00:55',
				startMs: 55_000,
				endMs: 59_000,
				final: true,
			},
			{
				id: 't5',
				track: 'remote',
				speaker: 'OverlapOnly',
				text: '对的。',
				at: '01:02',
				startMs: 62_000,
				endMs: 63_000,
				final: true,
				overlap: true,
			},
			{
				id: 't6',
				track: 'mic',
				speaker: 'Alex',
				text: '未定稿片段应忽略',
				at: '01:10',
				startMs: 70_000,
				endMs: 71_000,
				final: false,
			},
		],
		workspace: {
			meetingId: 'mtg-1',
			revision: 1,
			executiveSummary: { overview: '', decisions: [], actions: [] },
			entities: [{ id: 'e-priya', kind: 'person', name: 'Priya', aliases: [] }],
			timelineNodes: [],
		},
	}
}

describe('whiteboard speakers & schema', () => {
	it('builds meeting-namespaced speaker identities distinguishing same-track labels, cross-track duplicate names, overlap, and mentioned-only attendees', () => {
		const catalog = buildSpeakerCatalog(baseMeeting())
		const byKey = new Map(catalog.map((s) => [s.speakerKey, s]))

		const micAlex = byKey.get(makeSpeakerKey('mtg-1', 'mic', 'Alex'))
		const remoteAlex = byKey.get(makeSpeakerKey('mtg-1', 'remote', 'Alex'))
		const remote1 = byKey.get(makeSpeakerKey('mtg-1', 'remote', '远端-1'))
		const remote2 = byKey.get(makeSpeakerKey('mtg-1', 'remote', '远端-2'))
		const overlapSp = byKey.get(makeSpeakerKey('mtg-1', 'remote', 'OverlapOnly'))
		const priya = catalog.find((s) => s.displayName === 'Priya')

		assert.ok(micAlex && remoteAlex && remote1 && remote2 && overlapSp && priya)
		assert.notEqual(micAlex.speakerKey, remoteAlex.speakerKey)
		assert.notEqual(micAlex.displayName, remoteAlex.displayName)
		assert.equal(micAlex.identityKind, 'confirmed')
		assert.equal(remoteAlex.identityKind, 'candidate')
		assert.equal(remote1.identityKind, 'unknown_track')
		assert.equal(remote2.identityKind, 'unknown_track')
		assert.notEqual(remote1.speakerKey, remote2.speakerKey)
		assert.equal(overlapSp.identityKind, 'overlap')
		assert.equal(priya.identityKind, 'mentioned_only')
		assert.equal(priya.turnCount, 0)
	})

	it('validates MeetingSemanticGraphSchema strictly and rejects invalid shapes', () => {
		const bad = MeetingSemanticGraphSchema.safeParse({ meetingId: 'm1' })
		assert.equal(bad.success, false)
	})
})

describe('whiteboard deterministic layout, geometry validator, and preview SVG', () => {
	it('compiles 0 topics without errors', () => {
		const graph: MeetingSemanticGraph = {
			meetingId: 'mtg-empty',
			title: 'Empty Meeting',
			scene: '日常沟通',
			createdAt: '2026-12-01T00:00:00.000Z',
			participants: [],
			topics: [],
			crossLinks: [],
			actionsSnapshot: [],
		}
		const { board } = compileWhiteboardBoard(graph)
		assert.equal(board.shapes.length, 2) // top banner + actions card
		assert.equal(validateWhiteboardGeometry(board).length, 0)
		const svg = renderWhiteboardPreviewSvg(board)
		assert.ok(svg.startsWith('<svg '))
		assert.ok(!svg.includes('<script'))
	})

	it('compiles 1 topic omitting global executive summary and preserving full text on overflow', () => {
		const longClaim =
			'这是一个非常长的观点描述用来验证截断逻辑与溢出保留全文能力，保证摘要不会爆框并且点击全文可以看到完整的陈述内容。'.repeat(
				2,
			)
		const graph: MeetingSemanticGraph = {
			meetingId: 'mtg-1',
			title: '单议题评审',
			scene: '架构评审',
			createdAt: '2026-12-01T00:00:00.000Z',
			participants: buildSpeakerCatalog(baseMeeting()),
			topics: [
				{
					id: 'top-1',
					slug: 'pool-gray-release',
					title: '连接池与灰度策略',
					pattern: 'option_tradeoff',
					status: 'decided',
					viewpoints: Array.from({ length: 8 }, (_, idx) => ({
						id: `vp-${idx}`,
						speakerKey: makeSpeakerKey('mtg-1', idx % 2 === 0 ? 'mic' : 'remote', 'Alex'),
						stance: idx % 2 === 0 ? ('proposal' as const) : ('oppose' as const),
						claim: idx === 0 ? longClaim : `观点陈述 ${idx}`,
						evidenceRefs: [
							{
								sourceKind: 'turn' as const,
								meetingId: 'mtg-1',
								turnId: 't1',
								at: '00:12',
								quoteExcerpt: 'SQLite 读连接池从 16 调整到 8',
							},
						],
					})),
					logicNodes: [
						{ id: 'n1', kind: 'concept', label: '读连接池 16→8' },
						{ id: 'n2', kind: 'option', label: '分批灰度验证' },
						{ id: 'n3', kind: 'decision', label: '周五 22:00 灰度上线' },
						{ id: 'n4', kind: 'risk', label: '长尾查询排队' },
					],
					logicEdges: [
						{ id: 'e1', from: 'n1', to: 'n2', relation: 'leads_to', label: '推进' },
						{ id: 'e2', from: 'n2', to: 'n3', relation: 'supports' },
						// Multi-column forward edge (col 0 -> col 2) & cycle back-edge (col 2 -> col 0) & same-col edge
						{ id: 'e3', from: 'n1', to: 'n3', relation: 'causes' },
						{ id: 'e4', from: 'n3', to: 'n1', relation: 'contrasts', label: '回滚触发' },
						{ id: 'e5', from: 'n1', to: 'n4', relation: 'blocks' },
					],
					summaryCard: {
						headline: '读连接池收敛至 8，周五 22:00 灰度',
						conclusion: '先于周三提交归因报告，再执行 16→8 读池灰度。',
						metrics: [
							{ label: '转化率', value: '-3.2pp' },
							{ label: '读连接池', value: '16 -> 8' },
						],
						comparisons: [
							{ option: '读池配额 16→8', pros: '降低连接争用', cons: '长尾排队', verdict: '采用' },
						],
						risks: ['峰值延迟波动'],
						openQuestions: ['周三前补充长尾压测'],
					},
				},
			],
			crossLinks: [],
			executiveSummary: { headline: '不应渲染', takeaways: ['ignored'], openIssues: [] },
			actionsSnapshot: Array.from({ length: 10 }, (_, idx) => ({
				id: `act-${idx}`,
				text: `行动项 ${idx}`,
				owner: 'Alex',
				done: idx === 0,
			})),
		}

		const { board, shapeToSemanticMap } = compileWhiteboardBoard(graph)
		assert.equal(
			board.shapes.some((s) => s.id === 'global-executive-summary'),
			false,
		)
		const actionsCard = board.shapes.find((s) => s.id === 'global-actions-card')
		assert.equal(actionsCard?.items?.length, 8)
		assert.equal(actionsCard?.itemsOverflowCount, 2)

		const firstVp = board.shapes.find((s) => s.id === 'top-1--vp-vp-0')
		assert.equal(firstVp?.hasOverflow, true)
		assert.equal(firstVp?.fullText, longClaim)

		// Layout renders all viewpoints allowed by schema (max 16) while clamping action items at 8
		const renderedVps = board.shapes.filter((s) => s.frameId === 'top-1--col1-frame')
		assert.equal(renderedVps.length, 8)
		assert.equal(MeetingSemanticGraphSchema.safeParse(graph).success, true)

		// Back-edge marked dashed with orderBadge
		const backConn = board.connectors.find((c) => c.id === 'top-1--edge-e4')
		assert.equal(backConn?.dashed, true)
		assert.equal(backConn?.orderBadge, 1)

		// Generous horizontal spacing between logic columns so connectors have breathing room
		const node1 = board.shapes.find((s) => s.id === 'top-1--node-n1')
		const node2 = board.shapes.find((s) => s.id === 'top-1--node-n2')
		assert.ok(node1 && node2)
		assert.ok(node2.x - (node1.x + node1.w) >= 100)

		assert.ok(shapeToSemanticMap['top-1--summary-card'])
		assert.equal(validateWhiteboardGeometry(board).length, 0)
	})

	it('compiles multi-topic boards with executive summary, clamped cross-links, and zero geometry errors', () => {
		const participants = buildSpeakerCatalog(baseMeeting())
		const mkTopic = (id: string, title: string, status: 'decided' | 'disputed' | 'open') => ({
			id,
			slug: `topic-${id}`,
			title,
			pattern: 'debate_clash' as const,
			status,
			viewpoints: [
				{
					id: 'v1',
					speakerKey: makeSpeakerKey('mtg-1', 'mic', 'Alex'),
					stance: 'support' as const,
					claim: `${title} 支持方案`,
					evidenceRefs: [],
				},
				{
					id: 'v2',
					speakerKey: makeSpeakerKey('mtg-1', 'remote', '远端-1'),
					stance: 'oppose' as const,
					claim: `${title} 反对意见`,
					evidenceRefs: [],
				},
			],
			logicNodes: [
				{ id: 'a', kind: 'concept' as const, label: '起点' },
				{ id: 'b', kind: 'option' as const, label: '中间态' },
				{ id: 'c', kind: 'decision' as const, label: '拍板' },
				{ id: 'd', kind: 'risk' as const, label: '旁路节点' },
			],
			logicEdges: [
				{ id: 'ab', from: 'a', to: 'b', relation: 'leads_to' as const },
				{ id: 'bc', from: 'b', to: 'c', relation: 'supports' as const },
				{ id: 'ad', from: 'a', to: 'd', relation: 'causes' as const },
				{ id: 'ac', from: 'a', to: 'c', relation: 'leads_to' as const },
			],
			summaryCard: {
				headline: `${title} 结论`,
				conclusion: '对齐可执行方案。',
				metrics: [],
				comparisons: [],
				risks: [],
				openQuestions: [],
			},
		})

		const graph: MeetingSemanticGraph = {
			meetingId: 'mtg-1',
			title: '双议题对齐',
			scene: '方案评审',
			createdAt: '2026-12-01T00:00:00.000Z',
			participants,
			topics: [
				mkTopic('t1', '议题一：归因排查', 'disputed'),
				mkTopic('t2', '议题二：架构改造', 'decided'),
			],
			crossLinks: Array.from({ length: 8 }, (_, idx) => ({
				id: `cl-${idx}`,
				fromTopicId: 't1',
				toTopicId: 't2',
				relation: 'depends_on' as const,
				label: `依赖 ${idx}`,
			})),
			executiveSummary: {
				headline: '先排查归因再落地架构灰度',
				takeaways: ['转化率下降 3.2pp 周三前交报告', 'SQLite 读池 16->8 周五 22:00 灰度'],
				openIssues: ['待周三确认归因报告'],
			},
			actionsSnapshot: [],
		}

		const { board } = compileWhiteboardBoard(graph)
		assert.equal(validateWhiteboardGeometry(board).length, 0)
		assert.ok(board.shapes.some((s) => s.id === 'global-executive-summary'))
		const svg = renderWhiteboardPreviewSvg(board)
		assert.ok(svg.includes('<svg '))
		assert.ok(!svg.includes('<script'))
	})

	it('detects every geometry violation (1px overlap, 40px frame header, escape, cycle, missing endpoint, connector crossing)', () => {
		const sibling1px: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{ id: 'a', type: 'note', x: 0, y: 0, w: 100, h: 100, color: 'blue' },
				{ id: 'b', type: 'note', x: 99, y: 0, w: 100, h: 100, color: 'green' },
			],
			connectors: [],
		}
		assert.ok(validateWhiteboardGeometry(sibling1px).some((i) => i.code === 'SIBLING_OVERLAP'))

		const frameHeaderHit: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{ id: 'f1', type: 'frame', x: 100, y: 100, w: 300, h: 200, color: 'blue' },
				{ id: 'hdr', type: 'note', x: 120, y: 40, w: 100, h: 40, color: 'yellow' }, // bottom=80 > 100-40=60
			],
			connectors: [],
		}
		assert.ok(validateWhiteboardGeometry(frameHeaderHit).some((i) => i.code === 'SIBLING_OVERLAP'))

		const frameEscape: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{ id: 'f1', type: 'frame', x: 0, y: 0, w: 100, h: 100, color: 'blue' },
				{ id: 'child', type: 'note', frameId: 'f1', x: 50, y: 50, w: 80, h: 40, color: 'blue' },
			],
			connectors: [],
		}
		assert.ok(validateWhiteboardGeometry(frameEscape).some((i) => i.code === 'FRAME_ESCAPE'))

		const badParentCycle: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{ id: 'f1', type: 'frame', frameId: 'f2', x: 0, y: 0, w: 200, h: 200, color: 'blue' },
				{ id: 'f2', type: 'frame', frameId: 'f1', x: 0, y: 0, w: 200, h: 200, color: 'blue' },
			],
			connectors: [],
		}
		assert.ok(validateWhiteboardGeometry(badParentCycle).some((i) => i.code === 'FRAME_CYCLE'))

		const connCross: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{ id: 'n1', type: 'rectangle', x: 0, y: 0, w: 50, h: 50, color: 'blue' },
				{ id: 'mid', type: 'rectangle', x: 100, y: 0, w: 50, h: 50, color: 'pink' },
				{ id: 'n2', type: 'rectangle', x: 200, y: 0, w: 50, h: 50, color: 'green' },
			],
			connectors: [
				{
					id: 'c1',
					type: 'connector',
					from: 'n1',
					to: 'n2',
					color: 'blue',
					points: [
						{ x: 50, y: 25 },
						{ x: 200, y: 25 },
					],
				},
			],
		}
		assert.ok(
			validateWhiteboardGeometry(connCross).some((i) => i.code === 'CONNECTOR_CROSSES_SHAPE'),
		)

		const diagCross: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{ id: 'n1', type: 'rectangle', x: 0, y: 0, w: 40, h: 40, color: 'blue' },
				{ id: 'mid', type: 'rectangle', x: 80, y: 80, w: 40, h: 40, color: 'pink' },
				{ id: 'n2', type: 'rectangle', x: 160, y: 160, w: 40, h: 40, color: 'green' },
				{
					id: 'n-bad',
					type: 'note',
					frameId: 'nonexistent-frame',
					x: 250,
					y: 0,
					w: 40,
					h: 40,
					color: 'ink',
				},
			],
			connectors: [
				{
					id: 'c-missing',
					type: 'connector',
					from: 'missing',
					to: 'n2',
					color: 'blue',
					points: [
						{ x: 20, y: 20 },
						{ x: 180, y: 180 },
					],
				},
				{
					id: 'c-diag',
					type: 'connector',
					from: 'n1',
					to: 'n2',
					color: 'blue',
					points: [
						{ x: 20, y: 20 },
						{ x: 180, y: 180 },
					],
				},
			],
		}
		const diagIssues = validateWhiteboardGeometry(diagCross)
		assert.ok(diagIssues.some((i) => i.code === 'MISSING_ENDPOINT'))
		assert.ok(diagIssues.some((i) => i.code === 'CONNECTOR_CROSSES_SHAPE'))
		assert.ok(diagIssues.some((i) => i.code === 'INVALID_PARENT'))

		const badMisc: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{ id: 'dup', type: 'note', x: 0, y: 0, w: 50, h: 50, color: 'blue' },
				{ id: 'dup', type: 'note', x: 100, y: 0, w: -5, h: 50, color: 'blue' },
			],
			connectors: [
				{
					id: 'dup',
					type: 'connector',
					from: 'dup',
					to: 'dup',
					color: 'blue',
					points: [{ x: Number.NaN, y: 0 }],
				},
			],
		}
		const miscIssues = validateWhiteboardGeometry(badMisc)
		assert.ok(miscIssues.some((i) => i.code === 'DUPLICATE_ID'))
		assert.ok(miscIssues.some((i) => i.code === 'NON_FINITE'))
	})

	it('bounds large boards in preview SVG and renders empty board safely without scripts or external URLs', () => {
		const emptySvg = renderWhiteboardPreviewSvg({ revision: 1, shapes: [], connectors: [] })
		assert.ok(emptySvg.startsWith('<svg '))
		assert.ok(!emptySvg.includes('<script'))

		const xssTitle = '<script>alert("xss")</script> & "\'quote'
		const board: WhiteboardBoard = {
			revision: 1,
			shapes: [
				{
					id: 'banner',
					type: 'summary-card',
					x: 10,
					y: 10,
					w: 400,
					h: 90,
					color: 'blue',
					title: xssTitle,
					text: xssTitle,
				},
				...Array.from({ length: 250 }, (_, idx) => ({
					id: `s-${idx}`,
					type: 'note' as const,
					x: 10 + (idx % 10) * 120,
					y: 120 + Math.floor(idx / 10) * 80,
					w: 100,
					h: 60,
					color: 'green' as const,
					text: `item ${idx}`,
				})),
			],
			connectors: [],
		}
		const svg = renderWhiteboardPreviewSvg(board)
		assert.ok(svg.startsWith('<svg '))
		assert.ok(!svg.includes('<script'))
		assert.ok(!svg.includes('alert('))
		assert.ok(!svg.replace('xmlns="http://www.w3.org/2000/svg"', '').includes('http://'))
		assert.ok((svg.match(/<rect /g)?.length ?? 0) <= 245)
		assert.equal(WHITEBOARD_SCHEMA_VERSION, 1)
		assert.equal(WHITEBOARD_VIEWER_ID, 'meeting-whiteboard-v1')
		assert.ok(WHITEBOARD_ENGINE_VERSION.length > 0)
	})
})
