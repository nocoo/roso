import type { TimelineNode } from '../../shared/types.ts'
import type { MeetingTimelineBin, MeetingTimelineNodeMarker } from '../viewmodels/sessionState.ts'

export const DEFAULT_MARKER_LOOKAHEAD_MS = 15_000
export const DEFAULT_VISIBLE_TIMELINE_NODES = 40

export interface CachedNodeOffset {
	nodeId: string
	startMs: number
	offsetTop: number
}

export interface TimelineLens {
	topPct: number
	heightPct: number
}

export interface VisibleTimelineNodesResult {
	visible: readonly TimelineNode[]
	hiddenCount: number
}

export function computeTrackRatio(clientY: number, rectTop: number, rectHeight: number): number {
	if (
		!Number.isFinite(clientY) ||
		!Number.isFinite(rectTop) ||
		!Number.isFinite(rectHeight) ||
		rectHeight <= 0
	) {
		return 0
	}
	return Math.max(0, Math.min(1, (clientY - rectTop) / rectHeight))
}

export function findActiveTimelineBin(
	bins: readonly MeetingTimelineBin[],
	ratio: number | null,
): MeetingTimelineBin | null {
	if (ratio === null || bins.length === 0 || !Number.isFinite(ratio)) {
		return null
	}
	const idx = Math.min(bins.length - 1, Math.max(0, Math.floor(ratio * bins.length)))
	return bins[idx] ?? null
}

/** Binary-searches ascending startMs markers for the last one at or before activeMs + lookaheadMs. */
export function findActiveNodeMarker(
	markers: readonly MeetingTimelineNodeMarker[],
	activeMs: number,
	lookaheadMs = DEFAULT_MARKER_LOOKAHEAD_MS,
): MeetingTimelineNodeMarker | null {
	if (markers.length === 0) return null
	const target = activeMs + lookaheadMs
	let lo = 0
	let hi = markers.length - 1
	let best = -1
	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		const marker = markers[mid]
		if (marker && marker.startMs <= target) {
			best = mid
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	return markers[best >= 0 ? best : 0] ?? null
}

export function computeTimelineLens(viewportSpan: { start: number; end: number }): TimelineLens {
	const topPct = Math.max(0, Math.min(92, viewportSpan.start * 100))
	const heightPct = Math.max(
		8,
		Math.min(100 - topPct, (viewportSpan.end - viewportSpan.start) * 100),
	)
	return { topPct, heightPct }
}

/** Binary-searches ascending offsetTop node entries for the node closest to probeY. */
export function findClosestNodeMsByOffset(
	offsets: readonly CachedNodeOffset[],
	probeY: number,
): number | null {
	if (offsets.length === 0 || !Number.isFinite(probeY)) return null
	if (offsets.length === 1) return offsets[0]?.startMs ?? null
	let lo = 0
	let hi = offsets.length
	while (lo < hi) {
		const mid = (lo + hi) >> 1
		const entry = offsets[mid]
		if (entry && entry.offsetTop < probeY) {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if (lo === 0) return offsets[0]?.startMs ?? null
	if (lo >= offsets.length) return offsets[offsets.length - 1]?.startMs ?? null
	const prev = offsets[lo - 1]
	const curr = offsets[lo]
	if (!prev) return curr?.startMs ?? null
	if (!curr) return prev.startMs
	return Math.abs(prev.offsetTop - probeY) <= Math.abs(curr.offsetTop - probeY)
		? prev.startMs
		: curr.startMs
}

export function selectVisibleTimelineNodes(
	nodes: readonly TimelineNode[],
	options: {
		expanded: boolean
		limit?: number
		focusId?: string | null
		activeNodeId?: string | null
	},
): VisibleTimelineNodesResult {
	const limit = options.limit ?? DEFAULT_VISIBLE_TIMELINE_NODES
	if (options.expanded || nodes.length <= limit) {
		return { visible: nodes, hiddenCount: 0 }
	}
	const startIdx = Math.max(0, nodes.length - limit)
	const focusId = options.focusId ?? null
	const activeNodeId = options.activeNodeId ?? null
	const pinned: TimelineNode[] = []
	if (focusId !== null || activeNodeId !== null) {
		for (let i = 0; i < startIdx; i++) {
			const node = nodes[i]
			if (!node) continue
			const matchesFocus =
				focusId !== null && (node.id === focusId || node.blocks.some((b) => b.id === focusId))
			const matchesActive = activeNodeId !== null && node.id === activeNodeId
			if (matchesFocus || matchesActive) {
				pinned.push(node)
			}
		}
	}
	const visible = pinned.length > 0 ? [...pinned, ...nodes.slice(startIdx)] : nodes.slice(startIdx)
	return {
		visible,
		hiddenCount: Math.max(0, nodes.length - visible.length),
	}
}
