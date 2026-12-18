import { validateWhiteboardGeometry } from './geometry.ts'
import type {
	MeetingSemanticGraph,
	WhiteboardBoard,
	WhiteboardColorToken,
	WhiteboardConnector,
	WhiteboardLogicEdge,
	WhiteboardLogicNode,
	WhiteboardPoint,
	WhiteboardShape,
	WhiteboardTopic,
	WhiteboardViewpointStance,
} from './types.ts'

export interface SemanticMapRecord {
	kind: 'topic_frame' | 'viewpoint' | 'logic_node' | 'logic_edge' | 'summary_card' | 'actions'
	semanticId: string
	topicId?: string
	speakerKeys?: string[]
}

export interface CompiledWhiteboardResult {
	board: WhiteboardBoard
	shapeToSemanticMap: Record<string, SemanticMapRecord>
}

const STANCE_COLOR: Record<WhiteboardViewpointStance, WhiteboardColorToken> = {
	support: 'green',
	oppose: 'pink',
	question: 'yellow',
	proposal: 'blue',
	constraint: 'ink',
	fact: 'blue',
}

const STANCE_LABEL: Record<WhiteboardViewpointStance, string> = {
	support: '赞成',
	oppose: '反对 / 风险',
	question: '质疑 / 待核',
	proposal: '提议',
	constraint: '约束',
	fact: '事实',
}

const NODE_KIND_COLOR: Record<WhiteboardLogicNode['kind'], WhiteboardColorToken> = {
	concept: 'blue',
	option: 'yellow',
	decision: 'green',
	risk: 'pink',
	milestone: 'ink',
}

const EDGE_RELATION_COLOR: Record<WhiteboardLogicEdge['relation'], WhiteboardColorToken> = {
	causes: 'blue',
	blocks: 'pink',
	supports: 'green',
	contrasts: 'yellow',
	leads_to: 'blue',
}

// Generous column anchors and widths (world px) — ensures wide connector gutters and breathing room
const COL1_X = 100
const NOTE_W = 308
const NOTE_H = 176
const NOTE_GAP_X = 36
const NOTE_GAP_Y = 34
const FRAME_PAD = 48

const COL2_X = 960
const NODE_W = 248
const NODE_H = 92
const NODE_GAP_X = 128
const NODE_GAP_Y = 64
const COL2_FRAME_PAD = 56

const COL3_X = 2200
const SUMMARY_CARD_W = 540

const COL4_X = 2900
const COL4_W = 460

const LANE_GAP_Y = 180
const VIEWPOINT_TEXT_MAX_CHARS = 92

function clipText(text: string, maxChars: number): { shown: string; overflow: boolean } {
	const clean = text.trim()
	if (clean.length <= maxChars) return { shown: clean, overflow: false }
	return { shown: `${clean.slice(0, maxChars - 1)}…`, overflow: true }
}

function estimateSummaryCardHeight(topic: WhiteboardTopic): { height: number; overflow: boolean } {
	const c = topic.summaryCard
	const metricsShown = c.metrics.slice(0, 3)
	const compShown = c.comparisons.slice(0, 3)
	const risksShown = c.risks.slice(0, 3)
	const questionsShown = c.openQuestions.slice(0, 2)
	const overflow =
		c.metrics.length > 3 ||
		c.comparisons.length > 3 ||
		c.risks.length > 3 ||
		c.openQuestions.length > 2 ||
		c.conclusion.length > 240

	let h = 112 // header + headline
	const conclusionLines = Math.max(1, Math.min(4, Math.ceil(c.conclusion.length / 32)))
	h += conclusionLines * 22 + 28
	if (metricsShown.length > 0) h += 92
	if (compShown.length > 0) h += 52 + compShown.length * 46
	if (risksShown.length > 0) h += 44 + risksShown.length * 26
	if (questionsShown.length > 0) h += 44 + questionsShown.length * 26
	if (overflow) h += 36
	return { height: Math.max(240, h + 20), overflow }
}

function estimateExecutiveCardHeight(
	exec: NonNullable<MeetingSemanticGraph['executiveSummary']>,
): number {
	const takeaways = (exec.takeaways ?? []).slice(0, 5)
	const openIssues = (exec.openIssues ?? []).slice(0, 4)
	return (
		112 +
		Math.max(1, takeaways.length) * 28 +
		(openIssues.length > 0 ? 48 + openIssues.length * 26 : 0) +
		32
	)
}

function estimateActionsCardHeight(actionsCount: number): number {
	const shown = Math.min(8, actionsCount)
	return Math.max(140, 88 + shown * 38 + (actionsCount > 8 ? 36 : 0))
}

interface DagLayoutResult {
	nodeLayers: Map<string, { layer: number; row: number }>
	backEdgeIds: Set<string>
	edgeOrderBadges: Map<string, number>
}

function layoutDagWithCycleBreak(
	nodes: readonly WhiteboardLogicNode[],
	edges: readonly WhiteboardLogicEdge[],
	pattern: WhiteboardTopic['pattern'],
): DagLayoutResult {
	const nodeIds = new Set(nodes.map((n) => n.id))
	const validEdges = edges.filter(
		(e) => nodeIds.has(e.from) && nodeIds.has(e.to) && e.from !== e.to,
	)

	// Break cycles using DFS coloring so topological layering never loops infinitely.
	const state = new Map<string, 0 | 1 | 2>() // 0=unvisited, 1=visiting, 2=done
	const adj = new Map<string, WhiteboardLogicEdge[]>()
	for (const id of nodeIds) adj.set(id, [])
	for (const edge of validEdges) {
		adj.get(edge.from)?.push(edge)
	}

	const backEdgeIds = new Set<string>()
	const dfs = (u: string) => {
		state.set(u, 1)
		for (const edge of adj.get(u) ?? []) {
			const vState = state.get(edge.to) ?? 0
			if (vState === 1) {
				backEdgeIds.add(edge.id)
			} else if (vState === 0) {
				dfs(edge.to)
			}
		}
		state.set(u, 2)
	}
	for (const node of nodes) {
		if ((state.get(node.id) ?? 0) === 0) dfs(node.id)
	}

	const forwardEdges = validEdges.filter((e) => !backEdgeIds.has(e.id))
	const inDegree = new Map<string, number>()
	const outAdj = new Map<string, string[]>()
	for (const n of nodes) {
		inDegree.set(n.id, 0)
		outAdj.set(n.id, [])
	}
	for (const e of forwardEdges) {
		inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1)
		outAdj.get(e.from)?.push(e.to)
	}

	const layerById = new Map<string, number>()
	const queue: string[] = []
	for (const n of nodes) {
		if ((inDegree.get(n.id) ?? 0) === 0) {
			queue.push(n.id)
			layerById.set(n.id, 0)
		}
	}

	while (queue.length > 0) {
		const u = queue.shift()
		if (!u) continue
		const uLayer = layerById.get(u) ?? 0
		for (const v of outAdj.get(u) ?? []) {
			const candidateLayer = uLayer + 1
			if (candidateLayer > (layerById.get(v) ?? 0)) {
				layerById.set(v, candidateLayer)
			}
			const nextDeg = (inDegree.get(v) ?? 1) - 1
			inDegree.set(v, nextDeg)
			if (nextDeg <= 0) {
				queue.push(v)
			}
		}
	}

	for (const n of nodes) {
		if (!layerById.has(n.id)) layerById.set(n.id, 0)
	}

	// Keep option/debate patterns compact (max 3 columns)
	const maxCols = pattern === 'option_tradeoff' || pattern === 'debate_clash' ? 3 : 3
	const columns = new Map<number, string[]>()
	for (const n of nodes) {
		const rawLayer = layerById.get(n.id) ?? 0
		const col = Math.min(maxCols - 1, rawLayer)
		const list = columns.get(col) ?? []
		list.push(n.id)
		columns.set(col, list)
	}

	const nodeLayers = new Map<string, { layer: number; row: number }>()
	for (const [col, ids] of columns.entries()) {
		ids.forEach((id, row) => {
			nodeLayers.set(id, { layer: col, row })
		})
	}

	const edgeOrderBadges = new Map<string, number>()
	let badgeNum = 1
	for (const e of validEdges) {
		if (backEdgeIds.has(e.id)) {
			edgeOrderBadges.set(e.id, badgeNum)
			badgeNum += 1
		}
	}

	return { nodeLayers, backEdgeIds, edgeOrderBadges }
}

function buildConnectorPath(
	fromShape: WhiteboardShape,
	toShape: WhiteboardShape,
	backEdgeChannelY: number | null,
	allNodesInFrame: readonly WhiteboardShape[],
	channelSlot = 0,
	topChannelY: number | null = null,
): WhiteboardPoint[] {
	const fromCenterX = fromShape.x + fromShape.w / 2
	const fromCenterY = fromShape.y + fromShape.h / 2
	const toCenterX = toShape.x + toShape.w / 2
	const toCenterY = toShape.y + toShape.h / 2

	// Back-edge or cyclic routing via wide vertical gutters + bottom corridor
	if (backEdgeChannelY !== null) {
		const gutterStep = (channelSlot % 2) * 12
		const fromGutter = fromShape.x + fromShape.w + 28 + gutterStep
		const toGutter = toShape.x - 28 - gutterStep
		return [
			{ x: fromShape.x + fromShape.w, y: fromCenterY },
			{ x: fromGutter, y: fromCenterY },
			{ x: fromGutter, y: backEdgeChannelY },
			{ x: toGutter, y: backEdgeChannelY },
			{ x: toGutter, y: toCenterY },
			{ x: toShape.x, y: toCenterY },
		]
	}

	// Same column: direct vertical if no intervening node; otherwise route through right gutter
	if (Math.abs(fromShape.x - toShape.x) < 16) {
		const minY = Math.min(fromShape.y, toShape.y)
		const maxY = Math.max(fromShape.y, toShape.y)
		const hasIntervening = allNodesInFrame.some(
			(n) =>
				n.id !== fromShape.id &&
				n.id !== toShape.id &&
				Math.abs(n.x - fromShape.x) < 16 &&
				n.y > minY &&
				n.y < maxY,
		)
		if (hasIntervening) {
			const gutterX = fromShape.x + fromShape.w + 30 + (channelSlot % 2) * 12
			return [
				{ x: fromShape.x + fromShape.w, y: fromCenterY },
				{ x: gutterX, y: fromCenterY },
				{ x: gutterX, y: toCenterY },
				{ x: toShape.x + toShape.w, y: toCenterY },
			]
		}
		if (toCenterY >= fromCenterY) {
			return [
				{ x: fromCenterX, y: fromShape.y + fromShape.h },
				{ x: toCenterX, y: toShape.y },
			]
		}
		return [
			{ x: fromCenterX, y: fromShape.y },
			{ x: toCenterX, y: toShape.y + toShape.h },
		]
	}

	// Left-to-right orthogonal corridor in the wide gutter between adjacent columns
	const startX = toShape.x >= fromShape.x ? fromShape.x + fromShape.w : fromShape.x
	const endX = toShape.x >= fromShape.x ? toShape.x : toShape.x + toShape.w
	const startY = fromCenterY
	const endY = toCenterY

	const spansMultipleCols = Math.abs(toShape.x - fromShape.x) > NODE_W + NODE_GAP_X + 20
	if (!spansMultipleCols) {
		const staggerPattern = [0, -18, 18, -32, 32]
		const offset = staggerPattern[channelSlot % staggerPattern.length] ?? 0
		const minMid = Math.min(startX, endX) + 26
		const maxMid = Math.max(startX, endX) - 26
		const midX = Math.max(minMid, Math.min(maxMid, Math.round((startX + endX) / 2) + offset))
		return [
			{ x: startX, y: startY },
			{ x: midX, y: startY },
			{ x: midX, y: endY },
			{ x: endX, y: endY },
		]
	}

	// Multi-column forward edge: exit to vertical gutter -> clear top corridor -> target left gutter
	const minTop = Math.min(...allNodesInFrame.map((n) => n.y))
	const safeChannelY = topChannelY ?? minTop - 26
	const gutterStep = (channelSlot % 3) * 14
	const fromGutter = fromShape.x + fromShape.w + 32 + gutterStep
	const toGutter = toShape.x - 32 - gutterStep
	return [
		{ x: fromShape.x + fromShape.w, y: fromCenterY },
		{ x: fromGutter, y: fromCenterY },
		{ x: fromGutter, y: safeChannelY },
		{ x: toGutter, y: safeChannelY },
		{ x: toGutter, y: toCenterY },
		{ x: toShape.x, y: toCenterY },
	]
}

export function compileWhiteboardBoard(graph: MeetingSemanticGraph): CompiledWhiteboardResult {
	const shapes: WhiteboardShape[] = []
	const connectors: WhiteboardConnector[] = []
	const shapeToSemanticMap: Record<string, SemanticMapRecord> = {}

	const speakerByKey = new Map(graph.participants.map((p) => [p.speakerKey, p]))
	const activeSpeakers = graph.participants.filter((p) => p.identityKind !== 'mentioned_only')

	// Top header banner
	const bannerH = activeSpeakers.length > 4 ? 116 : 92
	const speakerLine =
		activeSpeakers.length > 0
			? activeSpeakers
					.slice(0, 8)
					.map((p) => `${p.displayName}${p.identityKind === 'unknown_track' ? ' (未校准)' : ''}`)
					.join(' · ')
			: '未识别发言人'
	shapes.push({
		id: 'board-header',
		type: 'text',
		x: COL1_X,
		y: 32,
		w: 2100,
		h: bannerH,
		color: 'ink',
		title: graph.title,
		text: `${graph.scene} · ${graph.createdAt.slice(0, 10)} · 发言人: ${speakerLine}`,
		fontSize: 28,
		fontWeight: 700,
		speakerKeys: activeSpeakers.map((p) => p.speakerKey),
	})

	let curY = 32 + bannerH + 72

	if (graph.topics.length === 0) {
		shapes.push({
			id: 'empty-topics-card',
			type: 'note',
			x: COL1_X,
			y: curY,
			w: 560,
			h: 168,
			color: 'blue',
			label: '提示',
			text: '本场会议未识别出实质性讨论议题。请检查逐字稿或纪要内容后再生成逻辑白板。',
			fullText: '本场会议未识别出实质性讨论议题。请检查逐字稿或纪要内容后再生成逻辑白板。',
		})

		if (graph.actionsSnapshot.length > 0) {
			const actionsH = estimateActionsCardHeight(graph.actionsSnapshot.length)
			shapes.push({
				id: 'global-actions-card',
				type: 'actions',
				x: 720,
				y: curY,
				w: COL4_W,
				h: actionsH,
				color: 'green',
				title: '行动项快照',
				items: graph.actionsSnapshot.slice(0, 8),
				itemsOverflowCount: Math.max(0, graph.actionsSnapshot.length - 8),
			})
			shapeToSemanticMap['global-actions-card'] = {
				kind: 'actions',
				semanticId: 'global-actions',
			}
		}

		const board: WhiteboardBoard = { revision: 1, shapes, connectors }
		const issues = validateWhiteboardGeometry(board)
		if (issues.length > 0) {
			throw new Error(`Whiteboard geometry validation failed: ${issues[0]?.message}`)
		}
		return { board, shapeToSemanticMap }
	}

	const laneTopY = curY
	const topicSummaryShapeIds = new Map<string, string>()

	for (const topic of graph.topics) {
		const contentTopY = curY + FRAME_PAD

		// Column 1: Viewpoint notes (2 columns)
		const vpNodes: WhiteboardShape[] = []
		const vpSpeakerKeys = new Set<string>()
		topic.viewpoints.forEach((vp, idx) => {
			const col = idx % 2
			const row = Math.floor(idx / 2)
			const x = COL1_X + FRAME_PAD + col * (NOTE_W + NOTE_GAP_X)
			const y = contentTopY + row * (NOTE_H + NOTE_GAP_Y)
			const speaker = speakerByKey.get(vp.speakerKey)
			const speakerName = speaker?.displayName ?? vp.speakerKey
			const stanceText = STANCE_LABEL[vp.stance]
			const clipped = clipText(vp.claim, VIEWPOINT_TEXT_MAX_CHARS)
			const noteId = `${topic.id}--vp-${vp.id}`
			vpSpeakerKeys.add(vp.speakerKey)

			const shape: WhiteboardShape = {
				id: noteId,
				type: 'note',
				x,
				y,
				w: NOTE_W,
				h: NOTE_H,
				color: STANCE_COLOR[vp.stance],
				frameId: `${topic.id}--col1-frame`,
				topicId: topic.id,
				speakerKeys: [vp.speakerKey],
				label: `${speakerName} · ${stanceText}`,
				text: clipped.shown,
				fullText: vp.claim,
				hasOverflow: clipped.overflow,
				stance: vp.stance,
				evidenceRefs: vp.evidenceRefs,
			}
			vpNodes.push(shape)
			shapeToSemanticMap[noteId] = {
				kind: 'viewpoint',
				semanticId: vp.id,
				topicId: topic.id,
				speakerKeys: [vp.speakerKey],
			}
		})

		const vpRows = Math.max(1, Math.ceil(vpNodes.length / 2))
		const col1InnerW = NOTE_W * 2 + NOTE_GAP_X
		const col1InnerH = vpNodes.length > 0 ? vpRows * NOTE_H + (vpRows - 1) * NOTE_GAP_Y : 120

		const col1Frame: WhiteboardShape = {
			id: `${topic.id}--col1-frame`,
			type: 'frame',
			x: COL1_X,
			y: curY,
			w: col1InnerW + FRAME_PAD * 2,
			h: col1InnerH + FRAME_PAD * 2,
			color: 'blue',
			topicId: topic.id,
			speakerKeys: [...vpSpeakerKeys],
			title: `${topic.title} · 人物观点`,
		}
		shapes.push(col1Frame, ...vpNodes)
		shapeToSemanticMap[col1Frame.id] = {
			kind: 'topic_frame',
			semanticId: topic.id,
			topicId: topic.id,
			speakerKeys: [...vpSpeakerKeys],
		}

		// Column 2: Logic DAG
		const dag = layoutDagWithCycleBreak(topic.logicNodes, topic.logicEdges, topic.pattern)
		const multiColForwardCount = topic.logicEdges.filter((e) => {
			if (dag.backEdgeIds.has(e.id)) return false
			const fp = dag.nodeLayers.get(e.from)
			const tp = dag.nodeLayers.get(e.to)
			return Boolean(fp && tp && Math.abs(tp.layer - fp.layer) > 1)
		}).length
		const extraTopCorridor = multiColForwardCount > 0 ? 22 + multiColForwardCount * 16 : 0
		const col2ContentTopY = curY + COL2_FRAME_PAD + extraTopCorridor

		const logicShapes: WhiteboardShape[] = []
		const logicShapeById = new Map<string, WhiteboardShape>()
		const logicSpeakerKeys = new Set<string>()
		let maxLayer = 0
		let maxRow = 0

		for (const node of topic.logicNodes) {
			const pos = dag.nodeLayers.get(node.id) ?? { layer: 0, row: 0 }
			maxLayer = Math.max(maxLayer, pos.layer)
			maxRow = Math.max(maxRow, pos.row)
			const x = COL2_X + COL2_FRAME_PAD + pos.layer * (NODE_W + NODE_GAP_X)
			const y = col2ContentTopY + pos.row * (NODE_H + NODE_GAP_Y)
			const nodeShapeId = `${topic.id}--node-${node.id}`
			const clipped = clipText(node.label, 38)
			const keys = node.speakerKeys ?? []
			for (const k of keys) logicSpeakerKeys.add(k)

			const shape: WhiteboardShape = {
				id: nodeShapeId,
				type: node.kind === 'option' || node.kind === 'decision' ? 'ellipse' : 'rectangle',
				x,
				y,
				w: NODE_W,
				h: NODE_H,
				color: NODE_KIND_COLOR[node.kind],
				frameId: `${topic.id}--col2-frame`,
				topicId: topic.id,
				speakerKeys: keys,
				text: clipped.shown,
				fullText: node.label,
				hasOverflow: clipped.overflow,
				nodeKind: node.kind,
				evidenceRefs: node.evidenceRefs,
			}
			logicShapes.push(shape)
			logicShapeById.set(node.id, shape)
			shapeToSemanticMap[nodeShapeId] = {
				kind: 'logic_node',
				semanticId: node.id,
				topicId: topic.id,
				speakerKeys: keys,
			}
		}

		const hasBackEdges = dag.backEdgeIds.size > 0
		const extraBottomCorridor = hasBackEdges ? 48 + dag.backEdgeIds.size * 22 : 0
		const col2InnerW = Math.max(NODE_W, (maxLayer + 1) * NODE_W + maxLayer * NODE_GAP_X)
		const col2InnerH =
			logicShapes.length > 0
				? extraTopCorridor + (maxRow + 1) * NODE_H + maxRow * NODE_GAP_Y + extraBottomCorridor
				: 140

		const col2Frame: WhiteboardShape = {
			id: `${topic.id}--col2-frame`,
			type: 'frame',
			x: COL2_X,
			y: curY,
			w: col2InnerW + COL2_FRAME_PAD * 2,
			h: col2InnerH + COL2_FRAME_PAD * 2,
			color: 'ink',
			topicId: topic.id,
			speakerKeys: [...logicSpeakerKeys],
			title: `${topic.title} · 逻辑推演`,
		}
		shapes.push(col2Frame, ...logicShapes)

		let backChannelOffset = 0
		let topChannelOffset = 0
		const gutterUsage = new Map<string, number>()
		const baseChannelY = col2ContentTopY + (maxRow + 1) * NODE_H + maxRow * NODE_GAP_Y + 30
		for (const edge of topic.logicEdges) {
			const fromS = logicShapeById.get(edge.from)
			const toS = logicShapeById.get(edge.to)
			if (!fromS || !toS || fromS.id === toS.id) continue
			const isBack = dag.backEdgeIds.has(edge.id)
			const backChannelY = isBack ? baseChannelY + backChannelOffset * 22 : null
			if (isBack) backChannelOffset += 1

			const isMultiColForward = !isBack && Math.abs(toS.x - fromS.x) > NODE_W + NODE_GAP_X + 20
			const topChannelY = isMultiColForward ? col2ContentTopY - 24 - topChannelOffset * 16 : null
			if (isMultiColForward) topChannelOffset += 1

			const bucketKey = `${Math.round(fromS.x)}->${Math.round(toS.x)}`
			const slot = gutterUsage.get(bucketKey) ?? 0
			gutterUsage.set(bucketKey, slot + 1)

			const connId = `${topic.id}--edge-${edge.id}`
			const combinedKeys = [...new Set([...(fromS.speakerKeys ?? []), ...(toS.speakerKeys ?? [])])]
			connectors.push({
				id: connId,
				type: 'connector',
				from: fromS.id,
				to: toS.id,
				color: EDGE_RELATION_COLOR[edge.relation],
				relation: edge.relation,
				label: edge.label,
				dashed: isBack || edge.relation === 'contrasts',
				orderBadge: dag.edgeOrderBadges.get(edge.id),
				topicId: topic.id,
				speakerKeys: combinedKeys,
				points: buildConnectorPath(
					fromS,
					toS,
					backChannelY,
					logicShapes,
					isBack ? backChannelOffset - 1 : slot,
					topChannelY,
				),
			})
			shapeToSemanticMap[connId] = {
				kind: 'logic_edge',
				semanticId: edge.id,
				topicId: topic.id,
				speakerKeys: combinedKeys,
			}
		}

		// Column 3: Controlled topic summary card
		const summaryMeasure = estimateSummaryCardHeight(topic)
		const summaryCardId = `${topic.id}--summary-card`
		const summaryShape: WhiteboardShape = {
			id: summaryCardId,
			type: 'summary-card',
			x: COL3_X,
			y: curY,
			w: SUMMARY_CARD_W,
			h: summaryMeasure.height,
			color:
				topic.status === 'decided'
					? 'green'
					: topic.status === 'disputed'
						? 'pink'
						: topic.status === 'open'
							? 'yellow'
							: 'blue',
			topicId: topic.id,
			speakerKeys: [...new Set([...vpSpeakerKeys, ...logicSpeakerKeys])],
			title: topic.title,
			summaryStatus: topic.status,
			summaryData: topic.summaryCard,
			summaryOverflow: summaryMeasure.overflow,
		}
		shapes.push(summaryShape)
		topicSummaryShapeIds.set(topic.id, summaryCardId)
		shapeToSemanticMap[summaryCardId] = {
			kind: 'summary_card',
			semanticId: topic.id,
			topicId: topic.id,
			speakerKeys: summaryShape.speakerKeys,
		}

		const laneHeight = Math.max(col1Frame.h, col2Frame.h, summaryShape.h)
		curY += laneHeight + LANE_GAP_Y
	}

	// Cross-topic links routed cleanly along the right edge of Col 3 gutter
	let crossOffset = 0
	for (const link of graph.crossLinks) {
		const fromId = topicSummaryShapeIds.get(link.fromTopicId)
		const toId = topicSummaryShapeIds.get(link.toTopicId)
		if (!fromId || !toId || fromId === toId) continue
		const fromShape = shapes.find((s) => s.id === fromId)
		const toShape = shapes.find((s) => s.id === toId)
		if (!fromShape || !toShape) continue
		const gutterX = Math.min(COL4_X - 24, COL3_X + SUMMARY_CARD_W + 32 + crossOffset * 18)
		crossOffset += 1
		connectors.push({
			id: `cross--${link.id}`,
			type: 'connector',
			from: fromId,
			to: toId,
			color: 'blue',
			label: link.label,
			dashed: true,
			points: [
				{ x: fromShape.x + fromShape.w, y: fromShape.y + fromShape.h / 2 },
				{ x: gutterX, y: fromShape.y + fromShape.h / 2 },
				{ x: gutterX, y: toShape.y + toShape.h / 2 },
				{ x: toShape.x + toShape.w, y: toShape.y + toShape.h / 2 },
			],
		})
	}

	// Column 4: Global executive summary (>=2 topics) + readonly actions card
	let col4Y = laneTopY
	if (graph.topics.length >= 2 && graph.executiveSummary) {
		const execH = estimateExecutiveCardHeight(graph.executiveSummary)
		shapes.push({
			id: 'global-executive-summary',
			type: 'summary-card',
			x: COL4_X,
			y: col4Y,
			w: COL4_W,
			h: execH,
			color: 'blue',
			title: '全会核心结论',
			executiveData: graph.executiveSummary,
			summaryStatus: 'decided',
		})
		col4Y += execH + 56
	}

	const actionsH = estimateActionsCardHeight(graph.actionsSnapshot.length)
	shapes.push({
		id: 'global-actions-card',
		type: 'actions',
		x: COL4_X,
		y: col4Y,
		w: COL4_W,
		h: actionsH,
		color: 'green',
		title: '行动项快照（只读）',
		items: graph.actionsSnapshot.slice(0, 8),
		itemsOverflowCount: Math.max(0, graph.actionsSnapshot.length - 8),
	})
	shapeToSemanticMap['global-actions-card'] = {
		kind: 'actions',
		semanticId: 'global-actions',
	}

	const board: WhiteboardBoard = { revision: 1, shapes, connectors }
	const issues = validateWhiteboardGeometry(board)
	if (issues.length > 0) {
		throw new Error(`Whiteboard geometry validation failed: ${issues[0]?.message}`)
	}

	return { board, shapeToSemanticMap }
}
