import type React from 'react'
import type { WhiteboardColorToken, WhiteboardPoint } from '../../../shared/whiteboard/types.ts'

type JellyFamily = readonly [hue: number, chroma: string]
export type JellyStyleVars = React.CSSProperties & Record<`--j-${string}`, string>

function familyStyle([hue, chroma]: JellyFamily): JellyStyleVars {
	return Object.freeze({
		'--j-a': `light-dark(oklch(0.968 calc(${chroma} * 0.5) ${hue} / 0.94), oklch(0.41 calc(${chroma} * 0.95) ${hue} / 0.84))`,
		'--j-b': `light-dark(oklch(0.902 ${chroma} ${hue} / 0.94), oklch(0.305 ${chroma} ${hue} / 0.88))`,
		'--j-edge': `light-dark(oklch(0.72 calc(${chroma} * 1.48) ${hue}), oklch(0.74 calc(${chroma} * 1.38) ${hue}))`,
		'--j-ink': `light-dark(oklch(0.32 calc(${chroma} * 0.95) ${hue}), oklch(0.95 calc(${chroma} * 0.42) ${hue}))`,
		'--j-glow': `light-dark(oklch(0.68 calc(${chroma} * 1.5) ${hue} / 0.42), oklch(0.62 calc(${chroma} * 1.5) ${hue} / 0.34))`,
	})
}

// Ported directly from Mico's Candy Jelly oklch families
const JELLY_FAMILIES: Record<WhiteboardColorToken, JellyStyleVars> = {
	blue: familyStyle([236, '0.088']), // Sky
	green: familyStyle([162, '0.095']), // Mint
	yellow: familyStyle([96, '0.12']), // Lemon
	pink: familyStyle([8, '0.105']), // Rose Pink
	ink: familyStyle([286, '0.075']), // Soft Grape / Slate
}

export function whiteboardJellyStyle(color: WhiteboardColorToken): JellyStyleVars {
	return JELLY_FAMILIES[color] ?? JELLY_FAMILIES.blue
}

export const GRID_WORLD = 24
export const GRID_MIN_SCREEN = 14
export const GRID_MAX_SCREEN = 56

export function computeCanvasGrid(viewport: { x: number; y: number; zoom: number }): {
	spacing: number
	offsetX: number
	offsetY: number
} {
	const safeZoom = Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1
	let spacing = GRID_WORLD * safeZoom
	while (spacing < GRID_MIN_SCREEN) spacing *= 2
	while (spacing > GRID_MAX_SCREEN) spacing /= 2
	return {
		spacing,
		offsetX: Number.isFinite(viewport.x) ? viewport.x : 0,
		offsetY: Number.isFinite(viewport.y) ? viewport.y : 0,
	}
}

/**
 * Converts orthogonal polyline points into a smooth Mico-style SVG path with rounded corners
 * and computes the arrowhead tip + rotation angle on the final segment.
 */
export function buildRoundedConnectorSvg(
	points: readonly WhiteboardPoint[],
	cornerRadius = 16,
): {
	d: string
	arrowTip: WhiteboardPoint | null
	arrowAngleDeg: number
	labelPos: WhiteboardPoint | null
} {
	if (points.length < 2) {
		return { d: '', arrowTip: null, arrowAngleDeg: 0, labelPos: null }
	}

	// Deduplicate zero-length consecutive points
	const pts: WhiteboardPoint[] = []
	for (const pt of points) {
		const prev = pts[pts.length - 1]
		if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 0.5) {
			pts.push(pt)
		}
	}
	if (pts.length < 2) {
		return { d: '', arrowTip: null, arrowAngleDeg: 0, labelPos: null }
	}

	const first = pts[0]
	const last = pts[pts.length - 1]
	const beforeLast = pts[pts.length - 2]

	// Shorten the very end by 4px so the Mico arrowhead sits flush on the target edge without line poke-through
	const endDx = last.x - beforeLast.x
	const endDy = last.y - beforeLast.y
	const endLen = Math.hypot(endDx, endDy)
	const arrowAngleDeg = (Math.atan2(endDy, endDx) * 180) / Math.PI
	const pullBack = Math.min(5, endLen * 0.35)
	const lineEnd: WhiteboardPoint = {
		x: last.x - (endDx / endLen) * pullBack,
		y: last.y - (endDy / endLen) * pullBack,
	}

	const renderPts = [...pts.slice(0, -1), lineEnd]
	const cmds: string[] = [`M ${first.x} ${first.y}`]

	for (let i = 1; i < renderPts.length - 1; i++) {
		const pPrev = renderPts[i - 1]
		const pCur = renderPts[i]
		const pNext = renderPts[i + 1]

		const v1x = pCur.x - pPrev.x
		const v1y = pCur.y - pPrev.y
		const len1 = Math.hypot(v1x, v1y)
		const v2x = pNext.x - pCur.x
		const v2y = pNext.y - pCur.y
		const len2 = Math.hypot(v2x, v2y)

		const r = Math.min(cornerRadius, len1 / 2, len2 / 2)
		if (r < 1) {
			cmds.push(`L ${pCur.x} ${pCur.y}`)
			continue
		}
		const inX = pCur.x - (v1x / len1) * r
		const inY = pCur.y - (v1y / len1) * r
		const outX = pCur.x + (v2x / len2) * r
		const outY = pCur.y + (v2y / len2) * r
		cmds.push(`L ${inX} ${inY} Q ${pCur.x} ${pCur.y} ${outX} ${outY}`)
	}

	cmds.push(`L ${lineEnd.x} ${lineEnd.y}`)

	// Place label at the midpoint of the longest segment so it sits cleanly in open gutter space
	let bestLen = -1
	let labelPos: WhiteboardPoint = {
		x: (first.x + last.x) / 2,
		y: (first.y + last.y) / 2,
	}
	for (let i = 0; i < pts.length - 1; i++) {
		const a = pts[i]
		const b = pts[i + 1]
		const segLen = Math.hypot(b.x - a.x, b.y - a.y)
		if (segLen > bestLen) {
			bestLen = segLen
			labelPos = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
		}
	}

	return {
		d: cmds.join(' '),
		arrowTip: last,
		arrowAngleDeg,
		labelPos,
	}
}
