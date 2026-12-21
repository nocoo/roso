import type { KeyboardEvent, PointerEvent } from 'react'
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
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

interface WorldBounds {
	minX: number
	minY: number
	maxX: number
	maxY: number
}

export interface WhiteboardMinimapHandle {
	updateViewportRect: (viewport: { x: number; y: number; zoom: number }) => void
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

function computeProjectionFromBounds(
	bounds: WorldBounds,
	visible: { left: number; top: number; right: number; bottom: number },
): Projection {
	const minX = Math.min(bounds.minX, visible.left)
	const minY = Math.min(bounds.minY, visible.top)
	const maxX = Math.max(bounds.maxX, visible.right)
	const maxY = Math.max(bounds.maxY, visible.bottom)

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

export const WhiteboardMinimap = memo(function WhiteboardMinimap({
	ref,
	shapes,
	viewport,
	containerSize,
	onViewportChange,
}: {
	ref?: React.Ref<WhiteboardMinimapHandle>
	shapes: readonly WhiteboardShape[]
	viewport: { x: number; y: number; zoom: number }
	containerSize: { width: number; height: number }
	onViewportChange: (next: { x: number; y: number; zoom: number }) => void
}) {
	const [dragging, setDragging] = useState(false)
	const frozenProjRef = useRef<Projection | null>(null)
	const liveProjRef = useRef<Projection | null>(null)
	const pointerIdRef = useRef<number | null>(null)
	const svgRectRef = useRef<DOMRect | null>(null)
	const vpRectRef = useRef<SVGRectElement>(null)
	const pendingViewportRef = useRef<{ x: number; y: number; zoom: number } | null>(null)
	const rafRef = useRef<number | null>(null)
	const dragStartRef = useRef<{
		ox: number
		oy: number
		clientX: number
		clientY: number
		startViewport: { x: number; y: number; zoom: number }
		moved: boolean
	} | null>(null)

	const { blocks, worldBounds } = useMemo(() => {
		const nonText = shapes.filter((s) => s.type !== 'text')
		const ordered = [
			...nonText.filter((s) => s.type === 'frame'),
			...nonText.filter((s) => s.type !== 'frame'),
		]
		let minX = Number.POSITIVE_INFINITY
		let minY = Number.POSITIVE_INFINITY
		let maxX = Number.NEGATIVE_INFINITY
		let maxY = Number.NEGATIVE_INFINITY
		for (const s of ordered) {
			minX = Math.min(minX, s.x)
			minY = Math.min(minY, s.y - (s.type === 'frame' ? 40 : 0))
			maxX = Math.max(maxX, s.x + s.w)
			maxY = Math.max(maxY, s.y + s.h)
		}
		return {
			blocks: ordered,
			worldBounds: { minX, minY, maxX, maxY },
		}
	}, [shapes])

	useEffect(() => {
		return () => {
			if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
		}
	}, [])

	const applyViewportRect = useCallback(
		(nextViewport: { x: number; y: number; zoom: number }, proj: Projection) => {
			const rectEl = vpRectRef.current
			if (!rectEl) return
			const vis = visibleWorldRect(nextViewport, containerSize)
			rectEl.setAttribute('x', String(proj.offsetX + (vis.left - proj.minX) * proj.scale))
			rectEl.setAttribute('y', String(proj.offsetY + (vis.top - proj.minY) * proj.scale))
			rectEl.setAttribute('width', String(Math.max(12, vis.width * proj.scale)))
			rectEl.setAttribute('height', String(Math.max(10, vis.height * proj.scale)))
		},
		[containerSize],
	)

	useImperativeHandle(
		ref,
		() => ({
			updateViewportRect(nextViewport) {
				const proj = dragging ? frozenProjRef.current : liveProjRef.current
				if (proj) applyViewportRect(nextViewport, proj)
			},
		}),
		[applyViewportRect, dragging],
	)

	const visible = visibleWorldRect(viewport, containerSize)
	const liveProjection =
		blocks.length > 0 ? computeProjectionFromBounds(worldBounds, visible) : null
	const proj = dragging && frozenProjRef.current ? frozenProjRef.current : liveProjection
	liveProjRef.current = proj

	const blockElements = useMemo(() => {
		if (!proj) return null
		return blocks.map((s) => {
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
		})
	}, [blocks, proj])

	if (blocks.length === 0 || !proj) return null

	const centerAtWorld = (
		world: { x: number; y: number },
		zoom = viewport.zoom,
	): { x: number; y: number; zoom: number } => ({
		x: containerSize.width / 2 - world.x * zoom,
		y: containerSize.height / 2 - world.y * zoom,
		zoom,
	})

	const pointInSvg = (e: PointerEvent<SVGSVGElement>): { ox: number; oy: number } => {
		const rect = svgRectRef.current ?? e.currentTarget.getBoundingClientRect()
		return {
			ox: ((e.clientX - rect.left) / Math.max(1, rect.width)) * OVERVIEW_W,
			oy: ((e.clientY - rect.top) / Math.max(1, rect.height)) * OVERVIEW_H,
		}
	}

	const flushPendingViewport = () => {
		rafRef.current = null
		const next = pendingViewportRef.current
		pendingViewportRef.current = null
		if (next) onViewportChange(next)
	}

	const finishDrag = (el: SVGSVGElement | null) => {
		if (rafRef.current !== null) {
			cancelAnimationFrame(rafRef.current)
			rafRef.current = null
		}
		if (pendingViewportRef.current) {
			const next = pendingViewportRef.current
			pendingViewportRef.current = null
			onViewportChange(next)
		}
		const pid = pointerIdRef.current
		pointerIdRef.current = null
		frozenProjRef.current = null
		dragStartRef.current = null
		svgRectRef.current = null
		setDragging(false)
		if (el && pid !== null && el.hasPointerCapture(pid)) {
			el.releasePointerCapture(pid)
		}
	}

	const handlePointerDown = (e: PointerEvent<SVGSVGElement>) => {
		if (e.button !== 0 || pointerIdRef.current !== null) return
		e.preventDefault()
		e.stopPropagation()
		svgRectRef.current = e.currentTarget.getBoundingClientRect()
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
		const nextVp = centerAtWorld(nextCenter, start.startViewport.zoom)
		pendingViewportRef.current = nextVp
		applyViewportRect(nextVp, activeProj)
		if (rafRef.current === null) {
			rafRef.current = requestAnimationFrame(flushPendingViewport)
		}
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
				{blockElements}
				<rect
					ref={vpRectRef}
					x={vx}
					y={vy}
					width={vw}
					height={vh}
					rx={3}
					className="roso-wb-minimap-viewport"
				/>
			</svg>
		</button>
	)
})
