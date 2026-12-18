import type { WhiteboardBoard, WhiteboardConnector, WhiteboardShape } from './types.ts'

export interface GeometryIssue {
	code:
		| 'DUPLICATE_ID'
		| 'NON_FINITE'
		| 'INVALID_PARENT'
		| 'FRAME_CYCLE'
		| 'FRAME_ESCAPE'
		| 'SIBLING_OVERLAP'
		| 'MISSING_ENDPOINT'
		| 'CONNECTOR_CROSSES_SHAPE'
	message: string
	ids: string[]
}

export interface RectBox {
	left: number
	top: number
	right: number
	bottom: number
}

export const FRAME_HEADER_ALLOWANCE = 40

export function shapeOuterBounds(shape: WhiteboardShape): RectBox {
	const topOffset = shape.type === 'frame' ? FRAME_HEADER_ALLOWANCE : 0
	return {
		left: shape.x,
		top: shape.y - topOffset,
		right: shape.x + shape.w,
		bottom: shape.y + shape.h,
	}
}

export function shapeInnerBounds(shape: WhiteboardShape): RectBox {
	return {
		left: shape.x,
		top: shape.y,
		right: shape.x + shape.w,
		bottom: shape.y + shape.h,
	}
}

export function rectsIntersectStrict(a: RectBox, b: RectBox): boolean {
	return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

export function rectContains(outer: RectBox, inner: RectBox): boolean {
	return (
		inner.left >= outer.left &&
		inner.top >= outer.top &&
		inner.right <= outer.right &&
		inner.bottom <= outer.bottom
	)
}

function isFinitePositive(n: number): boolean {
	return Number.isFinite(n) && n > 0
}

function segmentIntersectsRectInterior(
	p1: { x: number; y: number },
	p2: { x: number; y: number },
	rect: RectBox,
): boolean {
	const minX = Math.min(p1.x, p2.x)
	const maxX = Math.max(p1.x, p2.x)
	const minY = Math.min(p1.y, p2.y)
	const maxY = Math.max(p1.y, p2.y)
	if (maxX <= rect.left || minX >= rect.right || maxY <= rect.top || minY >= rect.bottom) {
		return false
	}

	// Axis-aligned segments
	if (Math.abs(p1.x - p2.x) < 1e-6) {
		return p1.x > rect.left && p1.x < rect.right && maxY > rect.top && minY < rect.bottom
	}
	if (Math.abs(p1.y - p2.y) < 1e-6) {
		return p1.y > rect.top && p1.y < rect.bottom && maxX > rect.left && minX < rect.right
	}

	// Liang-Barsky clip for diagonal segments
	const dx = p2.x - p1.x
	const dy = p2.y - p1.y
	let t0 = 0
	let t1 = 1
	const checks: Array<[number, number]> = [
		[-dx, p1.x - rect.left],
		[dx, rect.right - p1.x],
		[-dy, p1.y - rect.top],
		[dy, rect.bottom - p1.y],
	]
	for (const [p, q] of checks) {
		if (Math.abs(p) < 1e-9) {
			if (q <= 0) return false
		} else {
			const r = q / p
			if (p < 0) {
				if (r > t1) return false
				if (r > t0) t0 = r
			} else {
				if (r < t0) return false
				if (r < t1) t1 = r
			}
		}
	}
	return t0 < t1
}

function hasParentCycle(startId: string, byId: ReadonlyMap<string, WhiteboardShape>): boolean {
	const visited = new Set<string>()
	let cur: string | undefined = startId
	while (cur) {
		if (visited.has(cur)) return true
		visited.add(cur)
		cur = byId.get(cur)?.frameId
	}
	return false
}

function isDescendant(
	childId: string,
	ancestorId: string,
	byId: ReadonlyMap<string, WhiteboardShape>,
): boolean {
	let cur = byId.get(childId)?.frameId
	const visited = new Set<string>()
	while (cur && !visited.has(cur)) {
		if (cur === ancestorId) return true
		visited.add(cur)
		cur = byId.get(cur)?.frameId
	}
	return false
}

function connectorCrossesShape(
	conn: WhiteboardConnector,
	shape: WhiteboardShape,
	byId: ReadonlyMap<string, WhiteboardShape>,
): boolean {
	if (shape.id === conn.from || shape.id === conn.to) return false
	if (shape.type === 'frame') {
		if (isDescendant(conn.from, shape.id, byId) || isDescendant(conn.to, shape.id, byId)) {
			return false
		}
	}
	const box = shapeInnerBounds(shape)
	for (let i = 0; i < conn.points.length - 1; i++) {
		const a = conn.points[i]
		const b = conn.points[i + 1]
		if (a && b && segmentIntersectsRectInterior(a, b, box)) {
			return true
		}
	}
	return false
}

export function validateWhiteboardGeometry(board: WhiteboardBoard): GeometryIssue[] {
	const issues: GeometryIssue[] = []
	const byId = new Map<string, WhiteboardShape>()

	for (const shape of board.shapes) {
		if (byId.has(shape.id)) {
			issues.push({
				code: 'DUPLICATE_ID',
				message: `Duplicate shape id: ${shape.id}`,
				ids: [shape.id],
			})
			continue
		}
		byId.set(shape.id, shape)

		if (
			!Number.isFinite(shape.x) ||
			!Number.isFinite(shape.y) ||
			!isFinitePositive(shape.w) ||
			!isFinitePositive(shape.h)
		) {
			issues.push({
				code: 'NON_FINITE',
				message: `Shape ${shape.id} has non-finite or non-positive geometry`,
				ids: [shape.id],
			})
		}
	}

	const connIds = new Set<string>()
	for (const conn of board.connectors) {
		if (byId.has(conn.id) || connIds.has(conn.id)) {
			issues.push({
				code: 'DUPLICATE_ID',
				message: `Duplicate connector id: ${conn.id}`,
				ids: [conn.id],
			})
		}
		connIds.add(conn.id)
		for (const pt of conn.points) {
			if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
				issues.push({
					code: 'NON_FINITE',
					message: `Connector ${conn.id} has non-finite point`,
					ids: [conn.id],
				})
				break
			}
		}
	}

	for (const shape of board.shapes) {
		if (!shape.frameId) continue
		const parent = byId.get(shape.frameId)
		if (parent?.type !== 'frame') {
			issues.push({
				code: 'INVALID_PARENT',
				message: `Shape ${shape.id} references missing or non-frame parent ${shape.frameId}`,
				ids: [shape.id, shape.frameId],
			})
			continue
		}
		if (hasParentCycle(shape.id, byId)) {
			issues.push({
				code: 'FRAME_CYCLE',
				message: `Frame parent cycle detected at ${shape.id}`,
				ids: [shape.id],
			})
			continue
		}
		const parentBox = shapeInnerBounds(parent)
		const childBox = shapeOuterBounds(shape)
		if (!rectContains(parentBox, childBox)) {
			issues.push({
				code: 'FRAME_ESCAPE',
				message: `Shape ${shape.id} escapes parent frame ${parent.id}`,
				ids: [shape.id, parent.id],
			})
		}
	}

	// Strict zero-overlap check across all non-parent-child pairs (including frame 40px header)
	for (let i = 0; i < board.shapes.length; i++) {
		const a = board.shapes[i]
		if (!a) continue
		const boxA = shapeOuterBounds(a)
		for (let j = i + 1; j < board.shapes.length; j++) {
			const b = board.shapes[j]
			if (!b) continue
			if (isDescendant(a.id, b.id, byId) || isDescendant(b.id, a.id, byId)) {
				continue
			}
			const boxB = shapeOuterBounds(b)
			if (rectsIntersectStrict(boxA, boxB)) {
				issues.push({
					code: 'SIBLING_OVERLAP',
					message: `Shapes ${a.id} and ${b.id} overlap`,
					ids: [a.id, b.id],
				})
			}
		}
	}

	for (const conn of board.connectors) {
		const fromShape = byId.get(conn.from)
		const toShape = byId.get(conn.to)
		if (!fromShape || !toShape) {
			issues.push({
				code: 'MISSING_ENDPOINT',
				message: `Connector ${conn.id} references missing endpoint (${conn.from} -> ${conn.to})`,
				ids: [conn.id, conn.from, conn.to],
			})
			continue
		}
		for (const shape of board.shapes) {
			if (connectorCrossesShape(conn, shape, byId)) {
				issues.push({
					code: 'CONNECTOR_CROSSES_SHAPE',
					message: `Connector ${conn.id} crosses non-endpoint shape ${shape.id}`,
					ids: [conn.id, shape.id],
				})
			}
		}
	}

	return issues
}
