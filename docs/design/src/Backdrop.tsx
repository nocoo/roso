import { useEffect, useRef } from 'react'
import type { Theme } from './App.tsx'

const palettes: Record<Theme, { base: string; blobs: Array<[number, number, number, string]> }> = {
	light: {
		base: 'oklch(0.975 0.01 290)',
		blobs: [
			[0.08, 0.02, 0.62, 'oklch(0.88 0.08 296 / 0.75)'],
			[0.92, 0.12, 0.55, 'oklch(0.9 0.07 205 / 0.6)'],
			[0.42, 1.04, 0.62, 'oklch(0.92 0.06 25 / 0.55)'],
			[0.88, 0.96, 0.5, 'oklch(0.93 0.07 110 / 0.4)'],
		],
	},
	dark: {
		base: 'oklch(0.165 0.022 282)',
		blobs: [
			[0.08, 0.02, 0.62, 'oklch(0.32 0.12 292 / 0.55)'],
			[0.92, 0.12, 0.55, 'oklch(0.3 0.09 222 / 0.45)'],
			[0.42, 1.04, 0.62, 'oklch(0.28 0.09 345 / 0.35)'],
			[0.88, 0.96, 0.5, 'oklch(0.27 0.07 175 / 0.3)'],
		],
	},
}

export function Backdrop({ theme }: { theme: Theme }) {
	const ref = useRef<HTMLCanvasElement>(null)

	useEffect(() => {
		const canvas = ref.current
		if (!canvas) return
		const draw = () => {
			const ratio = Math.min(window.devicePixelRatio || 1, 2)
			const width = window.innerWidth
			const height = window.innerHeight
			canvas.width = Math.round(width * ratio)
			canvas.height = Math.round(height * ratio)
			const context = canvas.getContext('2d')
			if (!context) return
			context.setTransform(ratio, 0, 0, ratio, 0, 0)
			const palette = palettes[theme]
			context.fillStyle = palette.base
			context.fillRect(0, 0, width, height)
			const span = Math.max(width, height)
			for (const [x, y, size, color] of palette.blobs) {
				const radius = span * size
				const gradient = context.createRadialGradient(
					x * width,
					y * height,
					0,
					x * width,
					y * height,
					radius,
				)
				gradient.addColorStop(0, color)
				gradient.addColorStop(1, 'transparent')
				context.fillStyle = gradient
				context.fillRect(0, 0, width, height)
			}
		}
		draw()
		window.addEventListener('resize', draw)
		return () => window.removeEventListener('resize', draw)
	}, [theme])

	return <canvas ref={ref} className="backdrop" data-glisse-backdrop="" />
}
