import {
	Badge,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	LayerCard,
	Spinner,
	Text,
} from '@nocoo/basalt'
import { Banner } from '@nocoo/basalt/components/banner'
import { Maximize2, Minus, Plus, RotateCcw, Users, X } from '@nocoo/basalt/icons'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
	type WhiteboardArtifact,
	WhiteboardArtifactSchema,
	type WhiteboardColorToken,
	type WhiteboardShape,
} from '../../../shared/whiteboard/types.ts'
import { useI18n } from '../../i18n.tsx'
import { TopicSummaryCard } from './TopicSummaryCard.tsx'
import { WhiteboardMinimap } from './WhiteboardMinimap.tsx'
import './whiteboard.css'

const STROKE_HEX: Record<WhiteboardColorToken, string> = {
	blue: '#00a2e1',
	green: '#6cb32e',
	yellow: '#ca9e00',
	pink: '#e85d88',
	ink: '#64748b',
}

function fitViewport(
	shapes: readonly WhiteboardShape[],
	containerWidth: number,
	containerHeight: number,
): { x: number; y: number; zoom: number } {
	if (shapes.length === 0 || containerWidth <= 0 || containerHeight <= 0) {
		return { x: 24, y: 24, zoom: 0.7 }
	}
	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY
	for (const s of shapes) {
		minX = Math.min(minX, s.x)
		minY = Math.min(minY, s.y - (s.type === 'frame' ? 40 : 0))
		maxX = Math.max(maxX, s.x + s.w)
		maxY = Math.max(maxY, s.y + s.h)
	}
	const pad = 48
	const spanX = Math.max(100, maxX - minX)
	const spanY = Math.max(100, maxY - minY)
	const zoom = Math.max(
		0.25,
		Math.min(1, (containerWidth - pad * 2) / spanX, (containerHeight - pad * 2) / spanY),
	)
	const x = (containerWidth - spanX * zoom) / 2 - minX * zoom
	const y = (containerHeight - spanY * zoom) / 2 - minY * zoom
	return { x, y, zoom }
}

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
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [artifact, setArtifact] = useState<WhiteboardArtifact | null>(null)
	const [selectedSpeakerKey, setSelectedSpeakerKey] = useState<string | null>(null)
	const [detailShape, setDetailShape] = useState<WhiteboardShape | null>(null)
	const [viewport, setViewport] = useState({ x: 32, y: 32, zoom: 0.68 })
	const [containerSize, setContainerSize] = useState({ width: 1100, height: 680 })
	const [panning, setPanning] = useState(false)
	const dragStartRef = useRef<{ clientX: number; clientY: number; vx: number; vy: number } | null>(
		null,
	)
	const containerRef = useRef<HTMLDivElement>(null)

	useEffect(() => {
		if (!open) return
		const controller = new AbortController()
		setLoading(true)
		setError(null)
		setArtifact(null)
		setSelectedSpeakerKey(null)
		setDetailShape(null)

		void fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/whiteboard/${encodeURIComponent(runId)}`,
			{ signal: controller.signal },
		)
			.then(async (res) => {
				if (!res.ok) {
					const body = (await res.json().catch(() => ({}))) as { error?: string }
					throw new Error(body.error ?? `HTTP ${res.status}`)
				}
				const json = (await res.json()) as unknown
				const parsed = WhiteboardArtifactSchema.safeParse(json)
				if (!parsed.success) {
					throw new Error('WHITEBOARD_SCHEMA_MISMATCH')
				}
				setArtifact(parsed.data)
				const rect = containerRef.current?.getBoundingClientRect()
				const w = rect?.width || 1100
				const h = rect?.height || 680
				setContainerSize({ width: w, height: h })
				setViewport(fitViewport(parsed.data.board.shapes, w, h))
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
	}, [open, meetingId, runId, t])

	useEffect(() => {
		const el = containerRef.current
		if (!el || !open) return
		const updateSize = () => {
			const rect = el.getBoundingClientRect()
			if (rect.width > 0 && rect.height > 0) {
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

	const handleFit = useCallback(() => {
		if (!artifact) return
		setViewport(fitViewport(artifact.board.shapes, containerSize.width, containerSize.height))
	}, [artifact, containerSize])

	useEffect(() => {
		if (!open) return
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'f' || e.key === 'F') {
				handleFit()
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [open, handleFit])

	const activeSpeakers = useMemo(() => {
		if (!artifact) return []
		return artifact.semanticGraph.participants.filter((p) => p.identityKind !== 'mentioned_only')
	}, [artifact])

	const isShapeDimmed = (shape: WhiteboardShape): boolean => {
		if (!selectedSpeakerKey) return false
		if (shape.id === 'board-header') return false
		if (shape.type === 'frame') {
			return !(shape.speakerKeys?.includes(selectedSpeakerKey) ?? false)
		}
		if (!shape.speakerKeys || shape.speakerKeys.length === 0) return true
		return !shape.speakerKeys.includes(selectedSpeakerKey)
	}

	const handleWheel = (e: React.WheelEvent<SVGSVGElement>) => {
		e.preventDefault()
		const rect = e.currentTarget.getBoundingClientRect()
		const mouseX = e.clientX - rect.left
		const mouseY = e.clientY - rect.top
		const factor = e.deltaY < 0 ? 1.12 : 0.89
		setViewport((prev) => {
			const nextZoom = Math.max(0.2, Math.min(2.2, prev.zoom * factor))
			const scale = nextZoom / prev.zoom
			return {
				x: mouseX - (mouseX - prev.x) * scale,
				y: mouseY - (mouseY - prev.y) * scale,
				zoom: nextZoom,
			}
		})
	}

	const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
		const target = e.target as HTMLElement | null
		if (target?.closest('button, a, input')) return
		e.currentTarget.setPointerCapture(e.pointerId)
		setPanning(true)
		dragStartRef.current = {
			clientX: e.clientX,
			clientY: e.clientY,
			vx: viewport.x,
			vy: viewport.y,
		}
	}

	const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
		if (!panning || !dragStartRef.current) return
		const dx = e.clientX - dragStartRef.current.clientX
		const dy = e.clientY - dragStartRef.current.clientY
		setViewport((prev) => ({
			...prev,
			x: (dragStartRef.current?.vx ?? prev.x) + dx,
			y: (dragStartRef.current?.vy ?? prev.y) + dy,
		}))
	}

	const stopPan = () => {
		setPanning(false)
		dragStartRef.current = null
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				size="xl"
				className="flex h-[90dvh] w-[96vw] max-w-[1440px] flex-col overflow-hidden p-0"
				closeLabel={t('关闭', 'Close')}
			>
				<DialogHeader className="shrink-0 border-b border-basalt-border px-4 py-3">
					<div className="flex flex-wrap items-center justify-between gap-2 pr-8">
						<div className="min-w-0">
							<DialogTitle className="truncate">{title}</DialogTitle>
							<DialogDescription className="flex flex-wrap items-center gap-2 text-xs">
								<span>
									{t(
										'只读逻辑白板 · 点击便签时间戳可跳播原声',
										'Read-only whiteboard · Click timestamp to jump to audio',
									)}
								</span>
								{artifact?.coverage.mode === 'truncated' ? (
									<Badge tone="warning">
										{t(
											`长会采样 ${artifact.coverage.includedTurns}/${artifact.coverage.totalTurns} 条发言`,
											`Sampled ${artifact.coverage.includedTurns}/${artifact.coverage.totalTurns} turns`,
										)}
									</Badge>
								) : null}
								{artifact?.coverage.mode === 'notes_only' ? (
									<Badge tone="info">{t('基于纪要生成（无逐字稿）', 'Notes-only mode')}</Badge>
								) : null}
							</DialogDescription>
						</div>

						<div className="flex flex-wrap items-center gap-1.5">
							<Button
								size="sm"
								variant="outline"
								icon={<Minus />}
								aria-label={t('缩小', 'Zoom out')}
								onClick={() => setViewport((p) => ({ ...p, zoom: Math.max(0.2, p.zoom * 0.85) }))}
							/>
							<span className="min-w-12 text-center font-basalt-mono text-xs tabular-nums">
								{Math.round(viewport.zoom * 100)}%
							</span>
							<Button
								size="sm"
								variant="outline"
								icon={<Plus />}
								aria-label={t('放大', 'Zoom in')}
								onClick={() => setViewport((p) => ({ ...p, zoom: Math.min(2.2, p.zoom * 1.18) }))}
							/>
							<Button size="sm" variant="outline" icon={<Maximize2 />} onClick={handleFit}>
								{t('适配', 'Fit')}
							</Button>
							<Button
								size="sm"
								variant="outline"
								icon={<RotateCcw />}
								onClick={() => setViewport((p) => ({ ...p, zoom: 1 }))}
							>
								100%
							</Button>
						</div>
					</div>

					{activeSpeakers.length > 0 ? (
						<div
							className="mt-2 flex flex-wrap items-center gap-1.5"
							data-testid="whiteboard-speaker-filter"
						>
							<Users className="size-3.5 text-basalt-muted-foreground" />
							<Button
								size="sm"
								variant={selectedSpeakerKey === null ? 'default' : 'outline'}
								onClick={() => setSelectedSpeakerKey(null)}
							>
								{t('全部人物', 'All Speakers')}
							</Button>
							{activeSpeakers.map((sp) => (
								<Button
									key={sp.speakerKey}
									size="sm"
									variant={selectedSpeakerKey === sp.speakerKey ? 'default' : 'outline'}
									onClick={() =>
										setSelectedSpeakerKey((cur) => (cur === sp.speakerKey ? null : sp.speakerKey))
									}
								>
									{sp.displayName}
									{sp.identityKind === 'unknown_track' ? t(' (未校准)', ' (Unverified)') : ''}
								</Button>
							))}
						</div>
					) : null}
				</DialogHeader>

				<div ref={containerRef} className="roso-wb-root" data-testid="whiteboard-canvas-root">
					{loading ? (
						<div className="flex flex-1 items-center justify-center gap-2 text-sm text-basalt-muted-foreground">
							<Spinner />
							<span>{t('正在加载白板数据…', 'Loading whiteboard…')}</span>
						</div>
					) : error ? (
						<div className="p-6">
							<Banner tone="danger" description={error} />
						</div>
					) : artifact ? (
						<div className="roso-wb-canvas-area">
							<svg
								className="roso-wb-svg"
								style={{ cursor: panning ? 'grabbing' : 'grab' }}
								aria-label={t('会议逻辑白板画布', 'Meeting logic whiteboard canvas')}
								onWheel={handleWheel}
								onPointerDown={handlePointerDown}
								onPointerMove={handlePointerMove}
								onPointerUp={stopPan}
								onPointerCancel={stopPan}
							>
								<defs>
									<marker
										id="roso-wb-arrow"
										markerWidth="10"
										markerHeight="8"
										refX="8"
										refY="4"
										orient="auto"
									>
										<path d="M0,0 L10,4 L0,8 Z" fill="#64748b" />
									</marker>
								</defs>

								<g transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.zoom})`}>
									{/* Frames */}
									{artifact.board.shapes
										.filter((s) => s.type === 'frame')
										.map((frame) => (
											<g
												key={frame.id}
												className={isShapeDimmed(frame) ? 'roso-wb-dimmed' : undefined}
											>
												<text
													x={frame.x + 8}
													y={frame.y - 12}
													fontSize={16}
													fontWeight={700}
													fill={STROKE_HEX[frame.color]}
												>
													{frame.title}
												</text>
												<rect
													x={frame.x}
													y={frame.y}
													width={frame.w}
													height={frame.h}
													rx={14}
													className="roso-wb-frame-box"
												/>
											</g>
										))}

									{/* Connectors */}
									{artifact.board.connectors.map((conn) => {
										const dimmed =
											selectedSpeakerKey !== null &&
											!(conn.speakerKeys?.includes(selectedSpeakerKey) ?? false)
										const d = conn.points
											.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`)
											.join(' ')
										const midPt = conn.points[Math.floor(conn.points.length / 2)] ?? conn.points[0]
										return (
											<g key={conn.id} className={dimmed ? 'roso-wb-dimmed' : undefined}>
												<path
													d={d}
													fill="none"
													stroke={STROKE_HEX[conn.color]}
													strokeWidth={2}
													strokeDasharray={conn.dashed ? '6 4' : undefined}
													markerEnd="url(#roso-wb-arrow)"
												/>
												{conn.label && midPt ? (
													<text
														x={midPt.x}
														y={midPt.y - 6}
														fontSize={11}
														textAnchor="middle"
														fill="currentColor"
														className="text-basalt-muted-foreground"
													>
														{conn.orderBadge ? `[${conn.orderBadge}] ` : ''}
														{conn.label}
													</text>
												) : null}
											</g>
										)
									})}

									{/* Shapes */}
									{artifact.board.shapes
										.filter((s) => s.type !== 'frame')
										.map((shape) => {
											const dimmed = isShapeDimmed(shape)
											if (shape.type === 'text') {
												return (
													<g key={shape.id} className={dimmed ? 'roso-wb-dimmed' : undefined}>
														<text
															x={shape.x}
															y={shape.y + 30}
															fontSize={shape.fontSize ?? 26}
															fontWeight={shape.fontWeight ?? 700}
															fill="currentColor"
														>
															{shape.title}
														</text>
														<text
															x={shape.x}
															y={shape.y + 58}
															fontSize={14}
															fill="currentColor"
															className="text-basalt-muted-foreground"
														>
															{shape.text}
														</text>
													</g>
												)
											}

											if (shape.type === 'rectangle' || shape.type === 'ellipse') {
												const stroke = STROKE_HEX[shape.color]
												const primaryEvidence = shape.evidenceRefs?.find((r) => Boolean(r.turnId))
												return (
													<g key={shape.id} className={dimmed ? 'roso-wb-dimmed' : undefined}>
														{shape.type === 'ellipse' ? (
															<ellipse
																cx={shape.x + shape.w / 2}
																cy={shape.y + shape.h / 2}
																rx={shape.w / 2}
																ry={shape.h / 2}
																fill="var(--basalt-surface, #fff)"
																stroke={stroke}
																strokeWidth={2}
															/>
														) : (
															<rect
																x={shape.x}
																y={shape.y}
																width={shape.w}
																height={shape.h}
																rx={12}
																fill="var(--basalt-surface, #fff)"
																stroke={stroke}
																strokeWidth={2}
															/>
														)}
														<foreignObject
															x={shape.x + 8}
															y={shape.y + 6}
															width={shape.w - 16}
															height={shape.h - 12}
														>
															<div className="flex h-full flex-col items-center justify-center text-center text-[12.5px] font-medium leading-snug">
																<span className="line-clamp-2">{shape.text}</span>
																{primaryEvidence?.turnId ? (
																	<button
																		type="button"
																		className="mt-1 font-basalt-mono text-[10.5px] text-sky-600 underline dark:text-sky-300"
																		onClick={() => {
																			if (primaryEvidence.turnId) {
																				onJumpToEvidence(
																					primaryEvidence.turnId,
																					primaryEvidence.quoteExcerpt,
																				)
																			}
																		}}
																	>
																		{primaryEvidence.at ?? t('溯源', 'Source')}
																	</button>
																) : null}
															</div>
														</foreignObject>
													</g>
												)
											}

											if (shape.type === 'note') {
												const primaryEvidence = shape.evidenceRefs?.find((r) => Boolean(r.turnId))
												return (
													<foreignObject
														key={shape.id}
														x={shape.x}
														y={shape.y}
														width={shape.w}
														height={shape.h}
														className={dimmed ? 'roso-wb-dimmed' : undefined}
													>
														<div className="roso-wb-note" data-tone={shape.color}>
															<div className="flex items-center justify-between gap-2">
																<span className="truncate rounded-full bg-black/10 px-2 py-0.5 text-[11px] font-bold dark:bg-white/15">
																	{shape.label}
																</span>
																{shape.hasOverflow ? (
																	<button
																		type="button"
																		className="text-[11px] underline opacity-80"
																		onClick={() => setDetailShape(shape)}
																	>
																		{t('全文', 'Full')}
																	</button>
																) : null}
															</div>
															<p className="my-1 line-clamp-3 text-[12.5px]">{shape.text}</p>
															<div className="flex items-center justify-between gap-2 text-[11px] opacity-85">
																{primaryEvidence?.turnId ? (
																	<button
																		type="button"
																		data-testid={`wb-jump-${shape.id}`}
																		className="font-basalt-mono underline"
																		onClick={() => {
																			if (primaryEvidence.turnId) {
																				onJumpToEvidence(
																					primaryEvidence.turnId,
																					primaryEvidence.quoteExcerpt,
																				)
																			}
																		}}
																	>
																		▶ {primaryEvidence.at ?? t('听原声', 'Play')}
																	</button>
																) : (
																	<span>{t('纪要依据', 'From notes')}</span>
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
														className={dimmed ? 'roso-wb-dimmed' : undefined}
													>
														<TopicSummaryCard
															shape={shape}
															onInspectDetail={(s) => setDetailShape(s)}
														/>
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
													>
														<div className="roso-wb-card">
															<div className="flex items-center justify-between gap-2">
																<span className="text-[13.5px] font-bold">{shape.title}</span>
																<Badge tone="neutral">{t('快照', 'Snapshot')}</Badge>
															</div>
															{(shape.items ?? []).length === 0 ? (
																<Text size="xs" tone="muted">
																	{t('暂无行动项', 'No action items')}
																</Text>
															) : (
																<ul className="space-y-1.5 text-[12px]">
																	{(shape.items ?? []).map((item) => (
																		<li key={item.id} className="flex items-start gap-2">
																			<span className="font-basalt-mono">
																				{item.done ? '[x]' : '[ ]'}
																			</span>
																			<span className={item.done ? 'line-through opacity-60' : ''}>
																				{item.text}
																				{item.owner ? ` (@${item.owner})` : ''}
																			</span>
																		</li>
																	))}
																</ul>
															)}
															{(shape.itemsOverflowCount ?? 0) > 0 ? (
																<Text size="xs" tone="muted">
																	{t(
																		`还有 ${shape.itemsOverflowCount} 条未展开，请回复盘页查看全部`,
																		`${shape.itemsOverflowCount} more in Review Notes`,
																	)}
																</Text>
															) : null}
														</div>
													</foreignObject>
												)
											}

											return null
										})}
								</g>
							</svg>

							<WhiteboardMinimap
								shapes={artifact.board.shapes}
								viewport={viewport}
								containerSize={containerSize}
								onCenterAt={(wx, wy) =>
									setViewport((prev) => ({
										...prev,
										x: containerSize.width / 2 - wx * prev.zoom,
										y: containerSize.height / 2 - wy * prev.zoom,
									}))
								}
							/>

							{detailShape ? (
								<div className="absolute top-3 right-3 z-20 w-96 max-w-[90vw]">
									<LayerCard padding="md" className="shadow-xl">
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
						</div>
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	)
}
