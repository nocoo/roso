import { Badge, Button, LayerCard, Spinner, Text } from '@nocoo/basalt'
import { Banner } from '@nocoo/basalt/components/banner'
import {
	Check,
	Map as MapIcon,
	Maximize2,
	Minus,
	Plus,
	RotateCcw,
	Users,
	X,
} from '@nocoo/basalt/icons'
import type React from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { compileWhiteboardBoard } from '../../../shared/whiteboard/layout.ts'
import {
	WHITEBOARD_ENGINE_VERSION,
	type WhiteboardArtifact,
	type WhiteboardBoard,
	type WhiteboardShape,
} from '../../../shared/whiteboard/types.ts'
import { useI18n } from '../../i18n.tsx'
import { useSessionCommands } from '../../viewmodels/useMeetingSessionViewModel.ts'
import { buildRoundedConnectorSvg, computeCanvasGrid, whiteboardJellyStyle } from './micoPalette.ts'
import { TopicSummaryCard } from './TopicSummaryCard.tsx'
import { WhiteboardMinimap, type WhiteboardMinimapHandle } from './WhiteboardMinimap.tsx'
import './whiteboard.css'

const MIN_ZOOM = 0.16
const MAX_ZOOM = 2.4
const WHEEL_COMMIT_DELAY_MS = 120

interface Viewport {
	x: number
	y: number
	zoom: number
}

function clampZoom(z: number): number {
	return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z))
}

function fitViewport(
	shapes: readonly WhiteboardShape[],
	containerWidth: number,
	containerHeight: number,
): { x: number; y: number; zoom: number } {
	if (shapes.length === 0 || containerWidth <= 0 || containerHeight <= 0) {
		return { x: 40, y: 90, zoom: 0.7 }
	}
	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY
	for (const s of shapes) {
		minX = Math.min(minX, s.x)
		minY = Math.min(minY, s.y - (s.type === 'frame' ? 44 : 0))
		maxX = Math.max(maxX, s.x + s.w)
		maxY = Math.max(maxY, s.y + s.h)
	}
	const padX = 64
	const topInset = 84
	const bottomInset = 56
	const spanX = Math.max(120, maxX - minX)
	const spanY = Math.max(120, maxY - minY)
	const availW = Math.max(160, containerWidth - padX * 2)
	const availH = Math.max(160, containerHeight - topInset - bottomInset)
	const zoom = Math.max(MIN_ZOOM, Math.min(1, availW / spanX, availH / spanY))
	const x = (containerWidth - spanX * zoom) / 2 - minX * zoom
	const y = topInset + (availH - spanY * zoom) / 2 - minY * zoom
	return { x, y, zoom }
}

function isShapeDimmed(shape: WhiteboardShape, selectedSpeakerKey: string | null): boolean {
	if (!selectedSpeakerKey) return false
	if (shape.id === 'board-header') return false
	if (shape.type === 'frame') {
		return !(shape.speakerKeys?.includes(selectedSpeakerKey) ?? false)
	}
	if (!shape.speakerKeys || shape.speakerKeys.length === 0) return true
	return !shape.speakerKeys.includes(selectedSpeakerKey)
}

const WhiteboardWorld = memo(function WhiteboardWorld({
	board,
	selectedSpeakerKey,
	onJumpToEvidence,
	onInspectDetail,
	t,
}: {
	board: WhiteboardBoard
	selectedSpeakerKey: string | null
	onJumpToEvidence: (turnId: string, quoteExcerpt?: string) => void
	onInspectDetail: (shape: WhiteboardShape) => void
	t: (zh: string, en: string) => string
}) {
	const compiled = useMemo(() => {
		const frames = board.shapes.filter((s) => s.type === 'frame')
		const nonFrames = board.shapes.filter((s) => s.type !== 'frame')
		const connectors = board.connectors
			.map((conn) => {
				const geom = buildRoundedConnectorSvg(conn.points, 16)
				if (!geom.d) return null
				const badgeText = conn.label
					? `${conn.orderBadge ? `[${conn.orderBadge}] ` : ''}${conn.label}`
					: conn.orderBadge
						? `[${conn.orderBadge}]`
						: ''
				return {
					conn,
					geom,
					badgeText,
					pillW: Math.max(38, badgeText.length * 10 + 18),
					jStyle: { ...whiteboardJellyStyle(conn.color), color: 'var(--j-edge)' },
				}
			})
			.filter((item): item is NonNullable<typeof item> => item !== null)
		return { frames, nonFrames, connectors }
	}, [board])

	return (
		<>
			{compiled.frames.map((frame) => {
				const jStyle = whiteboardJellyStyle(frame.color)
				return (
					<g
						key={frame.id}
						className={isShapeDimmed(frame, selectedSpeakerKey) ? 'roso-wb-dimmed' : undefined}
					>
						<foreignObject
							x={frame.x + 6}
							y={frame.y - 36}
							width={Math.max(200, frame.w - 12)}
							height={32}
							pointerEvents="none"
						>
							<div className="roso-wb-frame-label">
								<span className="truncate">{frame.title}</span>
							</div>
						</foreignObject>
						<rect
							x={frame.x}
							y={frame.y + 3}
							width={frame.w}
							height={frame.h}
							rx={18}
							ry={18}
							className="roso-wb-frame-halo"
							style={jStyle}
						/>
						<rect
							x={frame.x}
							y={frame.y}
							width={frame.w}
							height={frame.h}
							rx={18}
							ry={18}
							className="roso-wb-frame-surface"
							style={jStyle}
							vectorEffect="non-scaling-stroke"
						/>
					</g>
				)
			})}

			{compiled.connectors.map(({ conn, geom, badgeText, pillW, jStyle }) => {
				const dimmed =
					selectedSpeakerKey !== null && !(conn.speakerKeys?.includes(selectedSpeakerKey) ?? false)
				return (
					<g key={conn.id} className={dimmed ? 'roso-wb-dimmed' : undefined} style={jStyle}>
						<path
							d={geom.d}
							fill="none"
							stroke="currentColor"
							strokeWidth={2.75}
							strokeLinecap="round"
							strokeLinejoin="round"
							strokeDasharray={conn.dashed ? '7 5' : undefined}
						/>
						{geom.arrowTip ? (
							<path
								d="M0 0L-10 -5.5L-10 5.5Z"
								transform={`translate(${geom.arrowTip.x} ${geom.arrowTip.y}) rotate(${geom.arrowAngleDeg})`}
								fill="currentColor"
								stroke="currentColor"
								strokeWidth={2}
								strokeLinejoin="round"
							/>
						) : null}
						{badgeText && geom.labelPos ? (
							<g transform={`translate(${geom.labelPos.x} ${geom.labelPos.y})`}>
								<rect
									x={-pillW / 2}
									y={-12}
									width={pillW}
									height={22}
									rx={11}
									className="roso-wb-edge-pill"
								/>
								<text
									x={0}
									y={3}
									fontSize={11.5}
									fontWeight={600}
									textAnchor="middle"
									fill="var(--wb-ink-2)"
								>
									{badgeText}
								</text>
							</g>
						) : null}
					</g>
				)
			})}

			{compiled.nonFrames.map((shape) => {
				const dimmed = isShapeDimmed(shape, selectedSpeakerKey)
				const jStyle = whiteboardJellyStyle(shape.color)

				if (shape.type === 'text') {
					return (
						<g key={shape.id} className={dimmed ? 'roso-wb-dimmed' : undefined}>
							<text
								x={shape.x}
								y={shape.y + 34}
								fontSize={shape.fontSize ?? 30}
								fontWeight={shape.fontWeight ?? 700}
								fill="var(--wb-ink)"
							>
								{shape.title}
							</text>
							<text x={shape.x} y={shape.y + 66} fontSize={14.5} fill="var(--wb-ink-2)">
								{shape.text}
							</text>
						</g>
					)
				}

				if (shape.type === 'rectangle' || shape.type === 'ellipse') {
					const primaryEvidence = shape.evidenceRefs?.find((r) => Boolean(r.turnId))
					const evTurnId = primaryEvidence?.turnId
					return (
						<foreignObject
							key={shape.id}
							x={shape.x}
							y={shape.y}
							width={shape.w}
							height={shape.h}
							overflow="visible"
							pointerEvents="none"
							className={dimmed ? 'roso-wb-dimmed' : undefined}
						>
							<div className="roso-wb-node" data-shape={shape.type} style={jStyle}>
								<div className="roso-wb-node-title">{shape.text}</div>
								{evTurnId ? (
									<button
										type="button"
										data-interactive="true"
										className="roso-wb-evidence-btn"
										onClick={() => onJumpToEvidence(evTurnId, primaryEvidence?.quoteExcerpt)}
									>
										▶ {primaryEvidence?.at ?? t('溯源', 'Source')}
									</button>
								) : null}
							</div>
						</foreignObject>
					)
				}

				if (shape.type === 'note') {
					const primaryEvidence = shape.evidenceRefs?.find((r) => Boolean(r.turnId))
					const evTurnId = primaryEvidence?.turnId
					return (
						<foreignObject
							key={shape.id}
							x={shape.x}
							y={shape.y}
							width={shape.w}
							height={shape.h}
							overflow="visible"
							pointerEvents="none"
							className={dimmed ? 'roso-wb-dimmed' : undefined}
						>
							<div className="roso-wb-sticky roso-wb-jelly" style={jStyle}>
								<div className="roso-wb-sticky-head">
									<span className="roso-wb-sticky-chip">{shape.label}</span>
									{shape.hasOverflow ? (
										<button
											type="button"
											data-interactive="true"
											className="roso-wb-evidence-btn"
											onClick={() => onInspectDetail(shape)}
										>
											{t('全文', 'Full')}
										</button>
									) : null}
								</div>
								<div className="roso-wb-sticky-body">{shape.text}</div>
								<div className="roso-wb-sticky-foot">
									{evTurnId ? (
										<button
											type="button"
											data-interactive="true"
											data-testid={`wb-jump-${shape.id}`}
											className="roso-wb-evidence-btn"
											onClick={() => onJumpToEvidence(evTurnId, primaryEvidence?.quoteExcerpt)}
										>
											▶ {primaryEvidence?.at ?? t('听原声', 'Play')}
										</button>
									) : (
										<span className="opacity-70">{t('纪要依据', 'From notes')}</span>
									)}
								</div>
							</div>
						</foreignObject>
					)
				}

				if (shape.type === 'summary-card') {
					return (
						<foreignObject
							key={shape.id}
							x={shape.x}
							y={shape.y}
							width={shape.w}
							height={shape.h}
							overflow="visible"
							pointerEvents="none"
							className={dimmed ? 'roso-wb-dimmed' : undefined}
						>
							<TopicSummaryCard shape={shape} onInspectDetail={onInspectDetail} />
						</foreignObject>
					)
				}

				if (shape.type === 'actions') {
					return (
						<foreignObject
							key={shape.id}
							x={shape.x}
							y={shape.y}
							width={shape.w}
							height={shape.h}
							overflow="visible"
							pointerEvents="none"
						>
							<div className="roso-wb-actions roso-wb-jelly" style={whiteboardJellyStyle('green')}>
								<div className="flex items-center justify-between gap-2">
									<span className="text-[14px] font-bold">{shape.title}</span>
									<Badge tone="neutral">{t('快照', 'Snapshot')}</Badge>
								</div>
								{(shape.items ?? []).length === 0 ? (
									<div className="text-[12.5px] opacity-75">
										{t('暂无行动项', 'No action items')}
									</div>
								) : (
									<div className="space-y-1.5">
										{(shape.items ?? []).map((item) => (
											<div key={item.id} className="roso-wb-action-row">
												<span
													className={`roso-wb-action-box${item.done ? ' is-done' : ''}`}
													aria-hidden="true"
												>
													{item.done ? <Check className="size-3" /> : null}
												</span>
												<span className={item.done ? 'line-through opacity-60' : ''}>
													{item.text}
													{item.owner ? ` (@${item.owner})` : ''}
												</span>
											</div>
										))}
									</div>
								)}
								{(shape.itemsOverflowCount ?? 0) > 0 ? (
									<div className="mt-auto text-[11.5px] opacity-75">
										{t(
											`还有 ${shape.itemsOverflowCount} 条未展开，请回复盘页查看`,
											`${shape.itemsOverflowCount} more in Review Notes`,
										)}
									</div>
								) : null}
							</div>
						</foreignObject>
					)
				}

				return null
			})}
		</>
	)
})

export default function WhiteboardViewerModal({
	open,
	onOpenChange,
	meetingId,
	runId,
	title,
	onJumpToEvidence,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	meetingId: string
	runId: string
	title: string
	onJumpToEvidence: (turnId: string, quoteExcerpt?: string) => void
}) {
	const { t } = useI18n()
	const { fetchWhiteboardArtifact } = useSessionCommands()
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [artifact, setArtifact] = useState<WhiteboardArtifact | null>(null)
	const [selectedSpeakerKey, setSelectedSpeakerKey] = useState<string | null>(null)
	const [detailShape, setDetailShape] = useState<WhiteboardShape | null>(null)
	const [showMinimap, setShowMinimap] = useState(true)
	const [spacePressed, setSpacePressed] = useState(false)
	const [viewport, setViewport] = useState<Viewport>({ x: 40, y: 90, zoom: 0.65 })
	const [containerSize, setContainerSize] = useState(() => ({
		width: typeof window !== 'undefined' ? window.innerWidth : 1280,
		height: typeof window !== 'undefined' ? window.innerHeight : 800,
	}))
	const [panning, setPanning] = useState(false)
	const pointerIdRef = useRef<number | null>(null)
	const dragStartRef = useRef<{ clientX: number; clientY: number; vx: number; vy: number } | null>(
		null,
	)
	const containerRef = useRef<HTMLDivElement>(null)
	const containerRectRef = useRef<{ left: number; top: number; width: number; height: number }>({
		left: 0,
		top: 0,
		width: typeof window !== 'undefined' ? window.innerWidth : 1280,
		height: typeof window !== 'undefined' ? window.innerHeight : 800,
	})
	const gridRef = useRef<HTMLDivElement>(null)
	const stageRef = useRef<HTMLDivElement>(null)
	const vpGroupRef = useRef<SVGGElement>(null)
	const zoomPctRef = useRef<HTMLButtonElement>(null)
	const minimapRef = useRef<WhiteboardMinimapHandle>(null)
	const liveViewportRef = useRef<Viewport>({ x: 40, y: 90, zoom: 0.65 })
	const committedViewportRef = useRef<Viewport>({ x: 40, y: 90, zoom: 0.65 })
	const rafRef = useRef<number | null>(null)
	const wheelCommitTimerRef = useRef<number | null>(null)

	const cancelPendingWheelCommit = useCallback(() => {
		if (wheelCommitTimerRef.current !== null) {
			window.clearTimeout(wheelCommitTimerRef.current)
			wheelCommitTimerRef.current = null
		}
	}, [])

	const applyGridVars = useCallback((vp: Viewport) => {
		const gridEl = gridRef.current
		if (!gridEl) return
		const grid = computeCanvasGrid(vp)
		gridEl.style.setProperty('--wb-grid-size', `${grid.spacing}px`)
		gridEl.style.setProperty('--wb-grid-x', `${grid.offsetX}px`)
		gridEl.style.setProperty('--wb-grid-y', `${grid.offsetY}px`)
	}, [])

	const flushLiveTransform = useCallback(() => {
		rafRef.current = null
		const live = liveViewportRef.current
		const committed = committedViewportRef.current
		applyGridVars(live)
		if (zoomPctRef.current) {
			zoomPctRef.current.textContent = `${Math.round(live.zoom * 100)}%`
		}
		if (stageRef.current) {
			// GPU delta transform avoids SVG layout/paint and React re-render during 120Hz pan/zoom
			const s = live.zoom / committed.zoom
			const tx = live.x - committed.x * s
			const ty = live.y - committed.y * s
			stageRef.current.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${s})`
		}
		minimapRef.current?.updateViewportRect(live)
	}, [applyGridVars])

	const scheduleLiveViewport = useCallback(
		(next: Viewport) => {
			liveViewportRef.current = next
			if (rafRef.current === null) {
				rafRef.current = requestAnimationFrame(flushLiveTransform)
			}
		},
		[flushLiveTransform],
	)

	const commitViewport = useCallback(
		(next: Viewport) => {
			cancelPendingWheelCommit()
			if (rafRef.current !== null) {
				cancelAnimationFrame(rafRef.current)
				rafRef.current = null
			}
			liveViewportRef.current = next
			committedViewportRef.current = next
			if (stageRef.current) {
				stageRef.current.style.transform = ''
			}
			if (vpGroupRef.current) {
				vpGroupRef.current.setAttribute(
					'transform',
					`translate(${next.x} ${next.y}) scale(${next.zoom})`,
				)
			}
			applyGridVars(next)
			if (zoomPctRef.current) {
				zoomPctRef.current.textContent = `${Math.round(next.zoom * 100)}%`
			}
			setViewport(next)
		},
		[applyGridVars, cancelPendingWheelCommit],
	)

	const scheduleWheelCommit = useCallback(() => {
		cancelPendingWheelCommit()
		wheelCommitTimerRef.current = window.setTimeout(() => {
			wheelCommitTimerRef.current = null
			commitViewport(liveViewportRef.current)
		}, WHEEL_COMMIT_DELAY_MS)
	}, [cancelPendingWheelCommit, commitViewport])

	useEffect(() => {
		return () => {
			cancelPendingWheelCommit()
			if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
		}
	}, [cancelPendingWheelCommit])

	// Automatically upgrade layout spacing for whiteboards generated with earlier engineVersion
	const displayBoard = useMemo(() => {
		if (!artifact) return null
		if (artifact.engineVersion === WHITEBOARD_ENGINE_VERSION) return artifact.board
		try {
			return compileWhiteboardBoard(artifact.semanticGraph).board
		} catch {
			return artifact.board
		}
	}, [artifact])

	useEffect(() => {
		if (!open) return
		const controller = new AbortController()
		setLoading(true)
		setError(null)
		setArtifact(null)
		setSelectedSpeakerKey(null)
		setDetailShape(null)

		void fetchWhiteboardArtifact(meetingId, runId, controller.signal)
			.then((parsedData) => {
				if (controller.signal.aborted) return
				setArtifact(parsedData)
				const nextBoard =
					parsedData.engineVersion === WHITEBOARD_ENGINE_VERSION
						? parsedData.board
						: (() => {
								try {
									return compileWhiteboardBoard(parsedData.semanticGraph).board
								} catch {
									return parsedData.board
								}
							})()
				const rect = containerRef.current?.getBoundingClientRect()
				const w = rect?.width || window.innerWidth || 1280
				const h = rect?.height || window.innerHeight || 800
				containerRectRef.current = {
					left: rect?.left ?? 0,
					top: rect?.top ?? 0,
					width: w,
					height: h,
				}
				setContainerSize({ width: w, height: h })
				const fitted = fitViewport(nextBoard.shapes, w, h)
				commitViewport(fitted)
			})
			.catch((err) => {
				if (controller.signal.aborted) return
				setError(
					err instanceof Error ? err.message : t('白板加载失败', 'Failed to load whiteboard'),
				)
			})
			.finally(() => {
				if (!controller.signal.aborted) setLoading(false)
			})

		return () => {
			controller.abort()
		}
	}, [open, meetingId, runId, fetchWhiteboardArtifact, commitViewport, t])

	useEffect(() => {
		const el = containerRef.current
		if (!el || !open) return
		const updateSize = () => {
			const rect = el.getBoundingClientRect()
			if (rect.width > 0 && rect.height > 0) {
				containerRectRef.current = {
					left: rect.left,
					top: rect.top,
					width: rect.width,
					height: rect.height,
				}
				setContainerSize({ width: rect.width, height: rect.height })
			}
		}
		updateSize()
		if (typeof ResizeObserver === 'function') {
			const obs = new ResizeObserver(updateSize)
			obs.observe(el)
			return () => obs.disconnect()
		}
		window.addEventListener('resize', updateSize)
		return () => window.removeEventListener('resize', updateSize)
	}, [open])

	// Lock background page scroll while full-screen whiteboard is open
	useEffect(() => {
		if (!open) return
		const prevOverflow = document.body.style.overflow
		document.body.style.overflow = 'hidden'
		return () => {
			document.body.style.overflow = prevOverflow
		}
	}, [open])

	const zoomAtClientPoint = useCallback(
		(factor: number, clientX: number, clientY: number) => {
			const rect = containerRectRef.current
			const anchorX = clientX - rect.left
			const anchorY = clientY - rect.top
			const prev = liveViewportRef.current
			const nextZoom = clampZoom(prev.zoom * factor)
			const scale = nextZoom / prev.zoom
			scheduleLiveViewport({
				x: anchorX - (anchorX - prev.x) * scale,
				y: anchorY - (anchorY - prev.y) * scale,
				zoom: nextZoom,
			})
			scheduleWheelCommit()
		},
		[scheduleLiveViewport, scheduleWheelCommit],
	)

	const zoomAroundCenter = useCallback(
		(factor: number) => {
			const cx = containerRectRef.current.width / 2
			const cy = containerRectRef.current.height / 2
			const prev = liveViewportRef.current
			const nextZoom = clampZoom(prev.zoom * factor)
			const scale = nextZoom / prev.zoom
			commitViewport({
				x: cx - (cx - prev.x) * scale,
				y: cy - (cy - prev.y) * scale,
				zoom: nextZoom,
			})
		},
		[commitViewport],
	)

	const resetTo100 = useCallback(() => {
		const cx = containerRectRef.current.width / 2
		const cy = containerRectRef.current.height / 2
		const prev = liveViewportRef.current
		const scale = 1 / prev.zoom
		commitViewport({
			x: cx - (cx - prev.x) * scale,
			y: cy - (cy - prev.y) * scale,
			zoom: 1,
		})
	}, [commitViewport])

	const handleFit = useCallback(() => {
		if (!displayBoard) return
		commitViewport(
			fitViewport(
				displayBoard.shapes,
				containerRectRef.current.width,
				containerRectRef.current.height,
			),
		)
	}, [displayBoard, commitViewport])

	// Non-passive native wheel listener: smooth Mico exponential zoom + natural trackpad 2-finger pan
	useEffect(() => {
		const container = containerRef.current
		if (!container || !open) return
		const onWheel = (e: WheelEvent) => {
			const target = e.target as HTMLElement | null
			if (target?.closest('[data-wb-scrollable="true"]')) return
			e.preventDefault()
			const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
			const dx = e.deltaX * unit
			const dy = e.deltaY * unit

			if (e.ctrlKey || e.metaKey) {
				const clampedDy = Math.max(-100, Math.min(100, dy))
				zoomAtClientPoint(Math.exp(-clampedDy * 0.004), e.clientX, e.clientY)
				return
			}

			if (e.shiftKey) {
				const panDelta = Math.abs(dx) > Math.abs(dy) ? dx : dy
				const prev = liveViewportRef.current
				scheduleLiveViewport({ ...prev, x: prev.x - panDelta })
				scheduleWheelCommit()
				return
			}

			// Trackpad horizontal/diagonal swipe pans smoothly; plain vertical wheel zooms gently like Mico
			if (Math.abs(dx) > 0.5 && Math.abs(dx) > Math.abs(dy) * 0.35) {
				const prev = liveViewportRef.current
				scheduleLiveViewport({ ...prev, x: prev.x - dx, y: prev.y - dy })
				scheduleWheelCommit()
				return
			}

			const clampedDy = Math.max(-120, Math.min(120, dy))
			zoomAtClientPoint(Math.exp(-clampedDy * 0.0014), e.clientX, e.clientY)
		}

		container.addEventListener('wheel', onWheel, { passive: false })
		return () => container.removeEventListener('wheel', onWheel)
	}, [open, zoomAtClientPoint, scheduleLiveViewport, scheduleWheelCommit])

	// Keyboard shortcuts: Escape, Fit (F), 100% (0), Zoom (+/-), Space pan, Arrow pan
	useEffect(() => {
		if (!open) return
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.defaultPrevented) return
			const tag = (e.target as HTMLElement | null)?.tagName
			if (tag === 'INPUT' || tag === 'TEXTAREA') return
			if (e.key === 'Escape') {
				e.preventDefault()
				if (detailShape) setDetailShape(null)
				else onOpenChange(false)
			} else if (e.key === ' ') {
				e.preventDefault()
				setSpacePressed(true)
			} else if (e.key === 'f' || e.key === 'F') {
				e.preventDefault()
				handleFit()
			} else if (e.key === '0') {
				e.preventDefault()
				resetTo100()
			} else if (e.key === '+' || e.key === '=') {
				e.preventDefault()
				zoomAroundCenter(1.15)
			} else if (e.key === '-' || e.key === '_') {
				e.preventDefault()
				zoomAroundCenter(0.87)
			} else if (e.key === 'ArrowLeft') {
				const prev = liveViewportRef.current
				commitViewport({ ...prev, x: prev.x + 80 })
			} else if (e.key === 'ArrowRight') {
				const prev = liveViewportRef.current
				commitViewport({ ...prev, x: prev.x - 80 })
			} else if (e.key === 'ArrowUp') {
				const prev = liveViewportRef.current
				commitViewport({ ...prev, y: prev.y + 80 })
			} else if (e.key === 'ArrowDown') {
				const prev = liveViewportRef.current
				commitViewport({ ...prev, y: prev.y - 80 })
			}
		}
		const onKeyUp = (e: KeyboardEvent) => {
			if (e.key === ' ') setSpacePressed(false)
		}
		window.addEventListener('keydown', onKeyDown)
		window.addEventListener('keyup', onKeyUp)
		return () => {
			window.removeEventListener('keydown', onKeyDown)
			window.removeEventListener('keyup', onKeyUp)
		}
	}, [open, detailShape, handleFit, onOpenChange, resetTo100, zoomAroundCenter, commitViewport])

	const activeSpeakers = useMemo(() => {
		if (!artifact) return []
		return artifact.semanticGraph.participants.filter((p) => p.identityKind !== 'mentioned_only')
	}, [artifact])

	const handleInspectDetail = useCallback((shape: WhiteboardShape) => {
		setDetailShape(shape)
	}, [])

	const finishPan = useCallback(
		(el: SVGSVGElement | null) => {
			const pid = pointerIdRef.current
			pointerIdRef.current = null
			dragStartRef.current = null
			setPanning(false)
			commitViewport(liveViewportRef.current)
			if (el && pid !== null && el.hasPointerCapture(pid)) {
				el.releasePointerCapture(pid)
			}
		},
		[commitViewport],
	)

	const handlePointerDown = useCallback(
		(e: React.PointerEvent<SVGSVGElement>) => {
			const isMiddleButton = e.button === 1
			if (e.button !== 0 && !isMiddleButton) return
			const target = e.target as HTMLElement | null
			if (
				!isMiddleButton &&
				!spacePressed &&
				target?.closest('button, a, input, [data-interactive="true"]')
			) {
				return
			}
			e.preventDefault()
			cancelPendingWheelCommit()
			if (containerRef.current) {
				const rect = containerRef.current.getBoundingClientRect()
				containerRectRef.current = {
					left: rect.left,
					top: rect.top,
					width: rect.width,
					height: rect.height,
				}
			}
			pointerIdRef.current = e.pointerId
			e.currentTarget.setPointerCapture(e.pointerId)
			setPanning(true)
			const cur = liveViewportRef.current
			dragStartRef.current = {
				clientX: e.clientX,
				clientY: e.clientY,
				vx: cur.x,
				vy: cur.y,
			}
		},
		[cancelPendingWheelCommit, spacePressed],
	)

	const handlePointerMove = useCallback(
		(e: React.PointerEvent<SVGSVGElement>) => {
			const start = dragStartRef.current
			if (e.pointerId !== pointerIdRef.current || !start) return
			const dx = e.clientX - start.clientX
			const dy = e.clientY - start.clientY
			scheduleLiveViewport({
				x: start.vx + dx,
				y: start.vy + dy,
				zoom: liveViewportRef.current.zoom,
			})
		},
		[scheduleLiveViewport],
	)

	if (!open || typeof document === 'undefined') return null

	const grid = computeCanvasGrid(viewport)
	const gridStyle = {
		'--wb-grid-size': `${grid.spacing}px`,
		'--wb-grid-x': `${grid.offsetX}px`,
		'--wb-grid-y': `${grid.offsetY}px`,
	} as React.CSSProperties
	const svgCursorStyle = {
		cursor: panning ? 'grabbing' : 'grab',
	} as React.CSSProperties

	const content = (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={title}
			className="roso-wb-fullscreen"
			data-testid="whiteboard-fullscreen-dialog"
		>
			{/* Mico Aurora + Static Tiled Grain Backdrop */}
			<div className="roso-wb-backdrop" aria-hidden="true">
				<div className="roso-wb-aurora">
					<i />
					<i />
					<i />
					<i />
				</div>
				<div className="roso-wb-grain" />
			</div>

			{/* Floating Glass Top HUD */}
			<div className="roso-wb-hud-top">
				<div className="roso-wb-glass-pill max-w-[min(42vw,520px)]">
					<div className="min-w-0">
						<div className="flex items-center gap-2">
							<span className="truncate text-[14px] font-bold">{title}</span>
							{artifact?.coverage.mode === 'truncated' ? (
								<Badge tone="warning">
									{t(
										`采样 ${artifact.coverage.includedTurns}/${artifact.coverage.totalTurns}`,
										`${artifact.coverage.includedTurns}/${artifact.coverage.totalTurns}`,
									)}
								</Badge>
							) : null}
							{artifact?.coverage.mode === 'notes_only' ? (
								<Badge tone="info">{t('仅纪要', 'Notes-only')}</Badge>
							) : null}
						</div>
						<div className="truncate text-[11px] opacity-65">
							{t(
								'拖动画布平移 · 滚轮/捏合缩放 · 点击便签时间听原声',
								'Drag to pan · Scroll/pinch to zoom · Click timestamp to play audio',
							)}
						</div>
					</div>
				</div>

				{activeSpeakers.length > 0 ? (
					<div
						className="roso-wb-glass-pill max-w-[min(44vw,640px)] flex-wrap"
						data-testid="whiteboard-speaker-filter"
					>
						<Users className="size-3.5 shrink-0 opacity-65" />
						<Button
							size="sm"
							variant={selectedSpeakerKey === null ? 'default' : 'ghost'}
							onClick={() => setSelectedSpeakerKey(null)}
						>
							{t('全部人物', 'All')}
						</Button>
						{activeSpeakers.map((sp) => (
							<Button
								key={sp.speakerKey}
								size="sm"
								variant={selectedSpeakerKey === sp.speakerKey ? 'default' : 'ghost'}
								onClick={() =>
									setSelectedSpeakerKey((cur) => (cur === sp.speakerKey ? null : sp.speakerKey))
								}
							>
								<span
									className="mr-1 inline-block size-2 rounded-full"
									style={{
										...whiteboardJellyStyle(sp.colorToken),
										background: 'var(--j-edge)',
									}}
									aria-hidden="true"
								/>
								{sp.displayName}
								{sp.identityKind === 'unknown_track' ? t(' (未校准)', ' (?)') : ''}
							</Button>
						))}
					</div>
				) : null}

				<div className="roso-wb-glass-pill">
					<Button
						size="icon-sm"
						variant={showMinimap ? 'secondary' : 'ghost'}
						icon={<MapIcon />}
						aria-label={t('显示/隐藏小地图', 'Toggle minimap')}
						title={t('小地图', 'Minimap')}
						onClick={() => setShowMinimap((v) => !v)}
					/>
					<Button
						size="sm"
						variant="ghost"
						icon={<Maximize2 />}
						title={t('适配画布 (F)', 'Fit to screen (F)')}
						onClick={handleFit}
					>
						{t('适配', 'Fit')}
					</Button>
					<Button
						size="icon-sm"
						variant="ghost"
						icon={<X />}
						aria-label={t('关闭白板', 'Close whiteboard')}
						data-testid="whiteboard-close-btn"
						onClick={() => onOpenChange(false)}
					/>
				</div>
			</div>

			{/* Full-bleed Canvas Area */}
			<div ref={containerRef} className="roso-wb-canvas-area" data-testid="whiteboard-canvas-root">
				{loading ? (
					<div className="flex h-full w-full items-center justify-center gap-2 text-sm opacity-75">
						<Spinner />
						<span>{t('正在加载白板数据…', 'Loading whiteboard…')}</span>
					</div>
				) : error ? (
					<div className="mx-auto mt-24 max-w-lg p-6">
						<Banner tone="danger" description={error} />
					</div>
				) : artifact && displayBoard ? (
					<>
						<div ref={gridRef} className="roso-wb-grid" style={gridStyle} aria-hidden="true" />
						<div ref={stageRef} className="roso-wb-stage">
							<svg
								className="roso-wb-svg"
								style={svgCursorStyle}
								aria-label={t('会议逻辑白板画布', 'Meeting logic whiteboard canvas')}
								onPointerDown={handlePointerDown}
								onPointerMove={handlePointerMove}
								onPointerUp={(e) => {
									if (e.pointerId === pointerIdRef.current) finishPan(e.currentTarget)
								}}
								onPointerCancel={(e) => {
									if (e.pointerId === pointerIdRef.current) finishPan(e.currentTarget)
								}}
								onLostPointerCapture={(e) => {
									if (e.pointerId === pointerIdRef.current) finishPan(e.currentTarget)
								}}
							>
								<g
									ref={vpGroupRef}
									data-testid="whiteboard-viewport-group"
									transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.zoom})`}
								>
									<WhiteboardWorld
										board={displayBoard}
										selectedSpeakerKey={selectedSpeakerKey}
										onJumpToEvidence={onJumpToEvidence}
										onInspectDetail={handleInspectDetail}
										t={t}
									/>
								</g>
							</svg>
						</div>

						{showMinimap ? (
							<WhiteboardMinimap
								ref={minimapRef}
								shapes={displayBoard.shapes}
								viewport={viewport}
								containerSize={containerSize}
								onViewportChange={commitViewport}
							/>
						) : null}

						{/* Bottom-Right Floating Zoom Pill */}
						<div className="roso-wb-hud-bottom-right">
							<div className="roso-wb-glass-pill">
								<Button
									size="icon-sm"
									variant="ghost"
									icon={<Minus />}
									aria-label={t('缩小', 'Zoom out')}
									data-testid="whiteboard-zoom-out"
									onClick={() => zoomAroundCenter(0.87)}
								/>
								<button
									ref={zoomPctRef}
									type="button"
									data-testid="whiteboard-zoom-pct"
									className="min-w-12 cursor-pointer rounded-md border-0 bg-transparent px-1 py-1 text-center font-basalt-mono text-xs font-semibold tabular-nums hover:bg-black/5 dark:hover:bg-white/10"
									title={t('重置为 100% (0)', 'Reset to 100% (0)')}
									onClick={resetTo100}
								>
									{Math.round(viewport.zoom * 100)}%
								</button>
								<Button
									size="icon-sm"
									variant="ghost"
									icon={<Plus />}
									aria-label={t('放大', 'Zoom in')}
									data-testid="whiteboard-zoom-in"
									onClick={() => zoomAroundCenter(1.15)}
								/>
								<Button
									size="icon-sm"
									variant="ghost"
									icon={<RotateCcw />}
									aria-label={t('重置视图', 'Reset 100%')}
									title="100%"
									onClick={resetTo100}
								/>
							</div>
						</div>

						{detailShape ? (
							<div
								className="absolute top-20 right-5 z-25 w-96 max-w-[90vw]"
								data-interactive="true"
								data-wb-scrollable="true"
							>
								<LayerCard padding="md" className="shadow-2xl">
									<div className="mb-2 flex items-center justify-between gap-2">
										<Text bold>
											{detailShape.title || detailShape.label || t('详情', 'Detail')}
										</Text>
										<Button
											size="icon-sm"
											variant="ghost"
											icon={<X />}
											aria-label={t('关闭详情', 'Close detail')}
											onClick={() => setDetailShape(null)}
										/>
									</div>
									{detailShape.fullText ? (
										<p className="text-sm leading-relaxed">{detailShape.fullText}</p>
									) : null}
									{detailShape.summaryData ? (
										<div className="space-y-2 text-xs">
											<p className="font-semibold">{detailShape.summaryData.headline}</p>
											<p className="text-basalt-muted-foreground">
												{detailShape.summaryData.conclusion}
											</p>
											{detailShape.summaryData.risks.length > 0 ? (
												<div>
													<strong>{t('全部风险：', 'All Risks: ')}</strong>
													{detailShape.summaryData.risks.join('；')}
												</div>
											) : null}
											{detailShape.summaryData.openQuestions.length > 0 ? (
												<div>
													<strong>{t('全部待确认：', 'Open Questions: ')}</strong>
													{detailShape.summaryData.openQuestions.join('；')}
												</div>
											) : null}
										</div>
									) : null}
								</LayerCard>
							</div>
						) : null}
					</>
				) : null}
			</div>
		</div>
	)

	return createPortal(content, document.body)
}
