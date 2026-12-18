import type { KeyboardEvent, PointerEvent } from 'react'
import { useMemo, useRef, useState } from 'react'
import type { WhiteboardShape } from '../../../shared/whiteboard/types.ts'
import { whiteboardJellyStyle } from './micoPalette.ts'

const OVERVIEW_W = 194
const OVERVIEW_H = 126
const OVERVIEW_PAD = 12

interface Projection {
	minX: number
	minY: number
	scale: number
	offsetX: number
	offsetY: number
}

function visibleWorldRect(
	viewport: { x: number; y: number; zoom: number },
	container: { width: number; height: number },
) {
	const left = -viewport.x / viewport.zoom
	const top = -viewport.y / viewport.zoom
	const width = container.width / viewport.zoom
	const height = container.height / viewport.zoom
	return { left, top, right: left + width, bottom: top + height, width, height }
}

function computeProjection(
	blocks: readonly WhiteboardShape[],
	visible: { left: number; top: number; right: number; bottom: number },
): Projection {
	let minX = visible.left
	let minY = visible.top
	let maxX = visible.right
	let maxY = visible.bottom

	for (const s of blocks) {
		minX = Math.min(minX, s.x)
		minY = Math.min(minY, s.y - (s.type === 'frame' ? 40 : 0))
		maxX = Math.max(maxX, s.x + s.w)
		maxY = Math.max(maxY, s.y + s.h)
	}

	const spanX = Math.max(100, maxX - minX)
	const spanY = Math.max(100, maxY - minY)
	const availW = OVERVIEW_W - OVERVIEW_PAD * 2
	const availH = OVERVIEW_H - OVERVIEW_PAD * 2
	const scale = Math.min(availW / spanX, availH / spanY)
	const offsetX = OVERVIEW_PAD + (availW - spanX * scale) / 2
	const offsetY = OVERVIEW_PAD + (availH - spanY * scale) / 2
	return { minX, minY, scale, offsetX, offsetY }
}

function overviewToWorld(proj: Projection, ox: number, oy: number): { x: number; y: number } {
	return {
		x: proj.minX + (ox - proj.offsetX) / proj.scale,
		y: proj.minY + (oy - proj.offsetY) / proj.scale,
	}
}

export function WhiteboardMinimap({
	shapes,
	viewport,
	containerSize,
	onViewportChange,
}: {
	shapes: readonly WhiteboardShape[]
	viewport: { x: number; y: number; zoom: number }
	containerSize: { width: number; height: number }
	onViewportChange: (next: { x: number; y: number; zoom: number }) => void
}) {
	const [dragging, setDragging] = useState(false)
	const frozenProjRef = useRef<Projection | null>(null)
	const pointerIdRef = useRef<number | null>(null)
	const dragStartRef = useRef<{
		ox: number
		oy: number
		clientX: number
		clientY: number
		startViewport: { x: number; y: number; zoom: number }
		moved: boolean
	} | null>(null)

	const blocks = useMemo(() => {
		const nonText = shapes.filter((s) => s.type !== 'text')
		return [
			...nonText.filter((s) => s.type === 'frame'),
			...nonText.filter((s) => s.type !== 'frame'),
		]
	}, [shapes])

	if (blocks.length === 0) return null

	const visible = visibleWorldRect(viewport, containerSize)
	const liveProjection = computeProjection(blocks, visible)
	const proj = dragging && frozenProjRef.current ? frozenProjRef.current : liveProjection

	const centerAtWorld = (
		world: { x: number; y: number },
		zoom = viewport.zoom,
	): { x: number; y: number; zoom: number } => ({
		x: containerSize.width / 2 - world.x * zoom,
		y: containerSize.height / 2 - world.y * zoom,
		zoom,
	})

	const pointInSvg = (e: PointerEvent<SVGSVGElement>): { ox: number; oy: number } => {
		const rect = e.currentTarget.getBoundingClientRect()
		return {
			ox: ((e.clientX - rect.left) / Math.max(1, rect.width)) * OVERVIEW_W,
			oy: ((e.clientY - rect.top) / Math.max(1, rect.height)) * OVERVIEW_H,
		}
	}

	const finishDrag = (el: SVGSVGElement | null) => {
		const pid = pointerIdRef.current
		pointerIdRef.current = null
		frozenProjRef.current = null
		dragStartRef.current = null
		setDragging(false)
		if (el && pid !== null && el.hasPointerCapture(pid)) {
			el.releasePointerCapture(pid)
		}
	}

	const handlePointerDown = (e: PointerEvent<SVGSVGElement>) => {
		if (e.button !== 0 || pointerIdRef.current !== null) return
		e.preventDefault()
		e.stopPropagation()
		const pt = pointInSvg(e)
		frozenProjRef.current = liveProjection
		pointerIdRef.current = e.pointerId
		dragStartRef.current = {
			ox: pt.ox,
			oy: pt.oy,
			clientX: e.clientX,
			clientY: e.clientY,
			startViewport: { ...viewport },
			moved: false,
		}
		setDragging(true)
		e.currentTarget.setPointerCapture(e.pointerId)
	}

	const handlePointerMove = (e: PointerEvent<SVGSVGElement>) => {
		const start = dragStartRef.current
		const activeProj = frozenProjRef.current
		if (e.pointerId !== pointerIdRef.current || !start || !activeProj) return
		e.stopPropagation()
		if (!start.moved && Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < 3) {
			return
		}
		start.moved = true
		const cur = pointInSvg(e)
		const startWorld = overviewToWorld(activeProj, start.ox, start.oy)
		const curWorld = overviewToWorld(activeProj, cur.ox, cur.oy)
		const startVis = visibleWorldRect(start.startViewport, containerSize)
		const nextCenter = {
			x: (startVis.left + startVis.right) / 2 + (curWorld.x - startWorld.x),
			y: (startVis.top + startVis.bottom) / 2 + (curWorld.y - startWorld.y),
		}
		onViewportChange(centerAtWorld(nextCenter, start.startViewport.zoom))
	}

	const handlePointerUp = (e: PointerEvent<SVGSVGElement>) => {
		if (e.pointerId !== pointerIdRef.current) return
		e.stopPropagation()
		const activeProj = frozenProjRef.current
		if (activeProj && !dragStartRef.current?.moved) {
			const pt = pointInSvg(e)
			onViewportChange(centerAtWorld(overviewToWorld(activeProj, pt.ox, pt.oy)))
		}
		finishDrag(e.currentTarget)
	}

	const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
		const stepMap = {
			ArrowLeft: [-0.15, 0],
			ArrowRight: [0.15, 0],
			ArrowUp: [0, -0.15],
			ArrowDown: [0, 0.15],
		} as const
		const step = stepMap[e.key as keyof typeof stepMap]
		if (!step) return
		e.preventDefault()
		onViewportChange(
			centerAtWorld({
				x: (visible.left + visible.right) / 2 + visible.width * step[0],
				y: (visible.top + visible.bottom) / 2 + visible.height * step[1],
			}),
		)
	}

	const vx = proj.offsetX + (visible.left - proj.minX) * proj.scale
	const vy = proj.offsetY + (visible.top - proj.minY) * proj.scale
	const vw = Math.max(12, visible.width * proj.scale)
	const vh = Math.max(10, visible.height * proj.scale)

	return (
		<button
			type="button"
			data-testid="whiteboard-minimap"
			className={`roso-wb-minimap${dragging ? ' is-dragging' : ''}`}
			aria-label="Whiteboard minimap. Click or drag to pan, or use arrow keys."
			onKeyDown={handleKeyDown}
		>
			<svg
				className="roso-wb-minimap-svg"
				viewBox={`0 0 ${OVERVIEW_W} ${OVERVIEW_H}`}
				aria-hidden="true"
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={(e) => {
					if (e.pointerId === pointerIdRef.current) finishDrag(e.currentTarget)
				}}
				onLostPointerCapture={(e) => {
					if (e.pointerId === pointerIdRef.current) finishDrag(e.currentTarget)
				}}
			>
				{blocks.map((s) => {
					const bx = proj.offsetX + (s.x - proj.minX) * proj.scale
					const by = proj.offsetY + (s.y - proj.minY) * proj.scale
					const bw = Math.max(3, s.w * proj.scale)
					const bh = Math.max(2.5, s.h * proj.scale)
					const cls = `roso-wb-minimap-block${s.type === 'frame' ? ' is-frame' : ''}`
					const style = whiteboardJellyStyle(s.color)
					if (s.type === 'ellipse') {
						return (
							<ellipse
								key={s.id}
								cx={bx + bw / 2}
								cy={by + bh / 2}
								rx={bw / 2}
								ry={bh / 2}
								className={cls}
								style={style}
							/>
						)
					}
					return (
						<rect
							key={s.id}
							x={bx}
							y={by}
							width={bw}
							height={bh}
							rx={s.type === 'frame' ? 2.5 : 1.5}
							className={cls}
							style={style}
						/>
					)
				})}
				<rect x={vx} y={vy} width={vw} height={vh} rx={3} className="roso-wb-minimap-viewport" />
			</svg>
		</button>
	)
}
