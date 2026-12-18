import type { WhiteboardShape } from '../../../shared/whiteboard/types.ts'

export function WhiteboardMinimap({
	shapes,
	viewport,
	containerSize,
	onCenterAt,
}: {
	shapes: readonly WhiteboardShape[]
	viewport: { x: number; y: number; zoom: number }
	containerSize: { width: number; height: number }
	onCenterAt: (worldX: number, worldY: number) => void
}) {
	const blocks = shapes.filter((s) => s.type !== 'text').slice(0, 240)
	if (blocks.length === 0) return null

	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY
	for (const s of blocks) {
		minX = Math.min(minX, s.x)
		minY = Math.min(minY, s.y - (s.type === 'frame' ? 40 : 0))
		maxX = Math.max(maxX, s.x + s.w)
		maxY = Math.max(maxY, s.y + s.h)
	}

	const mapW = 168
	const mapH = 104
	const pad = 8
	const spanX = Math.max(1, maxX - minX)
	const spanY = Math.max(1, maxY - minY)
	const scale = Math.min((mapW - pad * 2) / spanX, (mapH - pad * 2) / spanY)
	const offsetX = pad + (mapW - pad * 2 - spanX * scale) / 2
	const offsetY = pad + (mapH - pad * 2 - spanY * scale) / 2

	const viewWorldLeft = -viewport.x / viewport.zoom
	const viewWorldTop = -viewport.y / viewport.zoom
	const viewWorldW = containerSize.width / viewport.zoom
	const viewWorldH = containerSize.height / viewport.zoom

	const vx = offsetX + (viewWorldLeft - minX) * scale
	const vy = offsetY + (viewWorldTop - minY) * scale
	const vw = Math.max(10, viewWorldW * scale)
	const vh = Math.max(10, viewWorldH * scale)

	const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
		const rect = e.currentTarget.getBoundingClientRect()
		const px = e.clientX - rect.left
		const py = e.clientY - rect.top
		const worldX = minX + (px - offsetX) / scale
		const worldY = minY + (py - offsetY) / scale
		onCenterAt(worldX, worldY)
	}

	return (
		<div className="pointer-events-auto absolute bottom-3 left-3 z-10 hidden rounded-basalt-md border border-basalt-border bg-basalt-surface/90 p-1 shadow-md backdrop-blur-sm md:block">
			<button
				type="button"
				className="block cursor-pointer border-0 bg-transparent p-0"
				aria-label="Whiteboard minimap"
				onClick={handleClick}
			>
				<svg width={mapW} height={mapH} viewBox={`0 0 ${mapW} ${mapH}`} aria-hidden="true">
					{blocks.map((s) => (
						<rect
							key={s.id}
							x={offsetX + (s.x - minX) * scale}
							y={offsetY + (s.y - minY) * scale}
							width={Math.max(2, s.w * scale)}
							height={Math.max(2, s.h * scale)}
							rx={s.type === 'frame' ? 2 : 1}
							fill={s.type === 'frame' ? 'none' : 'currentColor'}
							fillOpacity={s.type === 'frame' ? 0 : 0.45}
							stroke="currentColor"
							strokeOpacity={s.type === 'frame' ? 0.35 : 0.7}
							strokeWidth={0.75}
							className="text-basalt-muted-foreground"
						/>
					))}
					<rect
						x={vx}
						y={vy}
						width={vw}
						height={vh}
						rx={2}
						fill="rgba(0, 162, 225, 0.12)"
						stroke="#00a2e1"
						strokeWidth={1.2}
					/>
				</svg>
			</button>
		</div>
	)
}
