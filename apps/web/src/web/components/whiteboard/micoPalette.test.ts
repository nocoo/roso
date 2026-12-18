import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { WhiteboardColorToken } from '../../../shared/whiteboard/types.ts'
import {
	buildRoundedConnectorSvg,
	computeCanvasGrid,
	GRID_MAX_SCREEN,
	GRID_MIN_SCREEN,
	whiteboardJellyStyle,
} from './micoPalette.ts'

describe('micoPalette helpers', () => {
	it('returns distinct Candy Jelly CSS variables for every color token and falls back safely', () => {
		const tokens: WhiteboardColorToken[] = ['blue', 'green', 'yellow', 'pink', 'ink']
		const edges = new Set<string>()
		for (const token of tokens) {
			const style = whiteboardJellyStyle(token)
			assert.ok(style['--j-a'].includes('light-dark('))
			assert.ok(style['--j-b'].includes('oklch('))
			assert.ok(style['--j-edge'].includes('oklch('))
			assert.ok(style['--j-ink'].includes('oklch('))
			assert.ok(style['--j-glow'].includes('oklch('))
			edges.add(style['--j-edge'])
		}
		assert.equal(edges.size, tokens.length)

		const fallback = whiteboardJellyStyle('unknown' as WhiteboardColorToken)
		assert.equal(fallback['--j-edge'], whiteboardJellyStyle('blue')['--j-edge'])
	})

	it('computes adaptive canvas dot grid spacing clamped to screen bounds across zoom levels', () => {
		const low = computeCanvasGrid({ x: -120, y: 40, zoom: 0.16 })
		assert.ok(low.spacing >= GRID_MIN_SCREEN && low.spacing <= GRID_MAX_SCREEN)
		assert.equal(low.offsetX, -120)
		assert.equal(low.offsetY, 40)

		const normal = computeCanvasGrid({ x: 10, y: 20, zoom: 1 })
		assert.equal(normal.spacing, 24)

		const high = computeCanvasGrid({ x: 0, y: 0, zoom: 3.5 })
		assert.ok(high.spacing >= GRID_MIN_SCREEN && high.spacing <= GRID_MAX_SCREEN)

		const bad = computeCanvasGrid({ x: Number.NaN, y: Number.POSITIVE_INFINITY, zoom: 0 })
		assert.equal(bad.spacing, 24)
		assert.equal(bad.offsetX, 0)
		assert.equal(bad.offsetY, 0)
	})

	it('builds smooth rounded orthogonal SVG connector paths, arrowheads, and longest-segment label anchors', () => {
		assert.deepEqual(buildRoundedConnectorSvg([]), {
			d: '',
			arrowTip: null,
			arrowAngleDeg: 0,
			labelPos: null,
		})
		assert.deepEqual(
			buildRoundedConnectorSvg([
				{ x: 10, y: 10 },
				{ x: 10.1, y: 10.1 },
			]),
			{ d: '', arrowTip: null, arrowAngleDeg: 0, labelPos: null },
		)

		const straight = buildRoundedConnectorSvg([
			{ x: 0, y: 50 },
			{ x: 100, y: 50 },
		])
		assert.ok(straight.d.startsWith('M 0 50 L 95 50'))
		assert.deepEqual(straight.arrowTip, { x: 100, y: 50 })
		assert.equal(straight.arrowAngleDeg, 0)
		assert.deepEqual(straight.labelPos, { x: 50, y: 50 })

		// Orthogonal polyline with 2 corners + longest middle segment
		const ortho = buildRoundedConnectorSvg(
			[
				{ x: 0, y: 0 },
				{ x: 40, y: 0 },
				{ x: 40, y: 200 },
				{ x: 100, y: 200 },
			],
			16,
		)
		assert.ok(ortho.d.includes('Q 40 0'))
		assert.ok(ortho.d.includes('Q 40 200'))
		assert.deepEqual(ortho.arrowTip, { x: 100, y: 200 })
		assert.equal(ortho.arrowAngleDeg, 0)
		assert.deepEqual(ortho.labelPos, { x: 40, y: 100 })

		// Short segment triggers sharp-corner fallback (r < 1)
		const tinyCorner = buildRoundedConnectorSvg(
			[
				{ x: 0, y: 0 },
				{ x: 1.2, y: 0 },
				{ x: 1.2, y: 50 },
			],
			16,
		)
		assert.ok(tinyCorner.d.includes('L 1.2 0'))
		assert.equal(tinyCorner.arrowAngleDeg, 90)
	})
})
