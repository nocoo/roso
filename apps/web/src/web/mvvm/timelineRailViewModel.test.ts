import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TimelineNode } from '../../shared/types.ts'
import type { MeetingTimelineBin, MeetingTimelineNodeMarker } from '../viewmodels/sessionState.ts'
import {
	type CachedNodeOffset,
	computeTimelineLens,
	computeTrackRatio,
	DEFAULT_VISIBLE_TIMELINE_NODES,
	findActiveNodeMarker,
	findActiveTimelineBin,
	findClosestNodeMsByOffset,
	selectVisibleTimelineNodes,
} from './timelineRailViewModel.ts'

function makeBin(index: number): MeetingTimelineBin {
	return {
		index,
		startMs: index * 1000,
		endMs: (index + 1) * 1000,
		density: 0.5,
		turnCount: 1,
		dominantSpeaker: 'Alice',
		dominantTrack: 'remote',
		nodeId: null,
		nodeTitle: null,
		firstTurnId: `t-${index}`,
	}
}

function makeMarker(index: number, startMs: number): MeetingTimelineNodeMarker {
	return {
		nodeId: `n-${index}`,
		title: `Node ${index}`,
		time: `00:${String(Math.floor(startMs / 1000)).padStart(2, '0')}`,
		startMs,
		ratio: index / 10,
	}
}

function makeNode(index: number, blockIds: string[] = []): TimelineNode {
	return {
		id: `node-${index}`,
		time: `${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
		title: `Topic ${index}`,
		blocks: blockIds.map((id) => ({
			id,
			type: 'markdown',
			content: `content-${id}`,
			anchors: [],
			revision: 1,
		})),
	}
}

describe('computeTrackRatio', () => {
	it('maps pointer Y into clamped [0, 1] range', () => {
		assert.equal(computeTrackRatio(100, 100, 200), 0)
		assert.equal(computeTrackRatio(200, 100, 200), 0.5)
		assert.equal(computeTrackRatio(300, 100, 200), 1)
		assert.equal(computeTrackRatio(50, 100, 200), 0)
		assert.equal(computeTrackRatio(450, 100, 200), 1)
	})

	it('returns 0 for degenerate or non-finite geometry', () => {
		assert.equal(computeTrackRatio(100, 100, 0), 0)
		assert.equal(computeTrackRatio(100, 100, -10), 0)
		assert.equal(computeTrackRatio(Number.NaN, 100, 200), 0)
		assert.equal(computeTrackRatio(100, Number.POSITIVE_INFINITY, 200), 0)
		assert.equal(computeTrackRatio(100, 100, Number.NaN), 0)
	})
})

describe('findActiveTimelineBin', () => {
	const bins = [makeBin(0), makeBin(1), makeBin(2), makeBin(3)]

	it('returns null when ratio is null, non-finite, or bins are empty', () => {
		assert.equal(findActiveTimelineBin(bins, null), null)
		assert.equal(findActiveTimelineBin(bins, Number.NaN), null)
		assert.equal(findActiveTimelineBin([], 0.5), null)
	})

	it('returns clamped bin matching ratio', () => {
		assert.equal(findActiveTimelineBin(bins, -0.5)?.index, 0)
		assert.equal(findActiveTimelineBin(bins, 0)?.index, 0)
		assert.equal(findActiveTimelineBin(bins, 0.26)?.index, 1)
		assert.equal(findActiveTimelineBin(bins, 0.99)?.index, 3)
		assert.equal(findActiveTimelineBin(bins, 1)?.index, 3)
		assert.equal(findActiveTimelineBin(bins, 2)?.index, 3)
	})
})

describe('findActiveNodeMarker', () => {
	const markers = [
		makeMarker(0, 30_000),
		makeMarker(1, 90_000),
		makeMarker(2, 180_000),
		makeMarker(3, 240_000),
	]

	it('returns null for empty markers', () => {
		assert.equal(findActiveNodeMarker([], 10_000), null)
	})

	it('falls back to first marker when all markers are beyond lookahead', () => {
		assert.equal(findActiveNodeMarker(markers, 0)?.nodeId, 'n-0')
		assert.equal(findActiveNodeMarker(markers, 14_999)?.nodeId, 'n-0')
	})

	it('matches exact linear reverse-find behavior with 15s lookahead', () => {
		assert.equal(findActiveNodeMarker(markers, 75_000)?.nodeId, 'n-1')
		assert.equal(findActiveNodeMarker(markers, 74_999)?.nodeId, 'n-0')
		assert.equal(findActiveNodeMarker(markers, 165_000)?.nodeId, 'n-2')
		assert.equal(findActiveNodeMarker(markers, 500_000)?.nodeId, 'n-3')
	})

	it('supports custom lookaheadMs and duplicate timestamps', () => {
		const dupes = [makeMarker(0, 10_000), makeMarker(1, 10_000), makeMarker(2, 50_000)]
		assert.equal(findActiveNodeMarker(dupes, 10_000, 0)?.nodeId, 'n-1')
		assert.equal(findActiveNodeMarker(dupes, 45_000, 5_000)?.nodeId, 'n-2')
	})
})

describe('computeTimelineLens', () => {
	it('computes clamped lens percentage bounds', () => {
		assert.deepEqual(computeTimelineLens({ start: 0.72, end: 1 }), { topPct: 72, heightPct: 28 })
		assert.deepEqual(computeTimelineLens({ start: 0.99, end: 1 }), { topPct: 92, heightPct: 8 })
		assert.deepEqual(computeTimelineLens({ start: -0.2, end: 0.02 }), { topPct: 0, heightPct: 22 })
		assert.deepEqual(computeTimelineLens({ start: 0.4, end: 0.41 }), { topPct: 40, heightPct: 8 })
	})
})

describe('findClosestNodeMsByOffset', () => {
	const offsets: CachedNodeOffset[] = [
		{ nodeId: 'n-0', startMs: 0, offsetTop: 100 },
		{ nodeId: 'n-1', startMs: 60_000, offsetTop: 300 },
		{ nodeId: 'n-2', startMs: 120_000, offsetTop: 700 },
		{ nodeId: 'n-3', startMs: 180_000, offsetTop: 1000 },
	]

	it('returns null for empty offsets or non-finite probeY', () => {
		assert.equal(findClosestNodeMsByOffset([], 100), null)
		assert.equal(findClosestNodeMsByOffset(offsets, Number.NaN), null)
	})

	it('handles single offset', () => {
		assert.equal(
			findClosestNodeMsByOffset([{ nodeId: 'only', startMs: 42_000, offsetTop: 10 }], 999),
			42_000,
		)
	})

	it('finds closest node across boundaries and prefers earlier node on exact ties', () => {
		assert.equal(findClosestNodeMsByOffset(offsets, 0), 0)
		assert.equal(findClosestNodeMsByOffset(offsets, 200), 0)
		assert.equal(findClosestNodeMsByOffset(offsets, 201), 60_000)
		assert.equal(findClosestNodeMsByOffset(offsets, 500), 60_000)
		assert.equal(findClosestNodeMsByOffset(offsets, 501), 120_000)
		assert.equal(findClosestNodeMsByOffset(offsets, 950), 180_000)
		assert.equal(findClosestNodeMsByOffset(offsets, 5000), 180_000)
	})
})

describe('selectVisibleTimelineNodes', () => {
	const nodes = Array.from({ length: 50 }, (_, i) => makeNode(i, [`blk-${i}`]))

	it('returns all nodes when within limit or expanded', () => {
		const short = nodes.slice(0, DEFAULT_VISIBLE_TIMELINE_NODES)
		assert.deepEqual(selectVisibleTimelineNodes(short, { expanded: false }), {
			visible: short,
			hiddenCount: 0,
		})
		assert.deepEqual(selectVisibleTimelineNodes(nodes, { expanded: true }), {
			visible: nodes,
			hiddenCount: 0,
		})
	})

	it('caps to latest nodes by default when collapsed', () => {
		const result = selectVisibleTimelineNodes(nodes, { expanded: false })
		assert.equal(result.visible.length, DEFAULT_VISIBLE_TIMELINE_NODES)
		assert.equal(result.hiddenCount, 10)
		assert.equal(result.visible[0]?.id, 'node-10')
		assert.equal(result.visible[result.visible.length - 1]?.id, 'node-49')
	})

	it('pins hidden focused node, focused block owner, and active node in chronological order', () => {
		const byNode = selectVisibleTimelineNodes(nodes, {
			expanded: false,
			focusId: 'node-2',
			activeNodeId: 'node-5',
		})
		assert.deepEqual(
			byNode.visible.slice(0, 3).map((n) => n.id),
			['node-2', 'node-5', 'node-10'],
		)
		assert.equal(byNode.hiddenCount, 8)

		const byBlock = selectVisibleTimelineNodes(nodes, {
			expanded: false,
			focusId: 'blk-3',
		})
		assert.equal(byBlock.visible[0]?.id, 'node-3')
		assert.equal(byBlock.visible[1]?.id, 'node-10')
		assert.equal(byBlock.hiddenCount, 9)

		const samePinned = selectVisibleTimelineNodes(nodes, {
			expanded: false,
			focusId: 'node-4',
			activeNodeId: 'node-4',
		})
		assert.equal(samePinned.visible[0]?.id, 'node-4')
		assert.equal(samePinned.visible[1]?.id, 'node-10')
		assert.equal(samePinned.hiddenCount, 9)
	})
})
