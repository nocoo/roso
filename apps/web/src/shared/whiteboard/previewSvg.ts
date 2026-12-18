import type { WhiteboardBoard, WhiteboardColorToken } from './types.ts'

export const PREVIEW_WIDTH = 240
export const PREVIEW_HEIGHT = 140

const TOKEN_HEX: Record<WhiteboardColorToken, string> = {
	blue: '#00a2e1',
	green: '#6cb32e',
	yellow: '#d8b400',
	pink: '#e85d88',
	ink: '#475569',
}

function escapeXml(value: string): string {
	let safe = ''
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue
		if (code === 0xfffe || code === 0xffff) continue
		safe += ch
	}
	return safe
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;')
}

function round1(n: number): number {
	return Math.round(n * 10) / 10
}

export function renderWhiteboardPreviewSvg(
	board: WhiteboardBoard,
	options?: { width?: number; height?: number },
): string {
	const width = Math.max(80, Math.min(640, Math.floor(options?.width ?? PREVIEW_WIDTH)))
	const height = Math.max(60, Math.min(480, Math.floor(options?.height ?? PREVIEW_HEIGHT)))
	const padding = 10

	const blocks = board.shapes.filter((s) => s.type !== 'text').slice(0, 240)
	if (blocks.length === 0) {
		return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" rx="6" fill="#f8fafc" stroke="#cbd5e1"/><rect x="32" y="${Math.round(height / 2 - 12)}" width="${width - 64}" height="24" rx="4" fill="#e2e8f0"/></svg>`
	}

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

	const spanX = Math.max(1, maxX - minX)
	const spanY = Math.max(1, maxY - minY)
	const availW = Math.max(1, width - padding * 2)
	const availH = Math.max(1, height - padding * 2)
	const scale = Math.min(1.5, availW / spanX, availH / spanY)
	const offsetX = padding + (availW - spanX * scale) / 2
	const offsetY = padding + (availH - spanY * scale) / 2

	const ordered = [
		...blocks.filter((b) => b.type === 'frame'),
		...blocks.filter((b) => b.type !== 'frame'),
	]

	const parts: string[] = []
	for (const s of ordered) {
		const px = round1(offsetX + (s.x - minX) * scale)
		const py = round1(offsetY + (s.y - minY) * scale)
		const pw = round1(Math.max(3, s.w * scale))
		const ph = round1(Math.max(3, s.h * scale))
		const hex = escapeXml(TOKEN_HEX[s.color] ?? TOKEN_HEX.blue)

		if (s.type === 'ellipse') {
			parts.push(
				`<ellipse cx="${round1(px + pw / 2)}" cy="${round1(py + ph / 2)}" rx="${round1(pw / 2)}" ry="${round1(ph / 2)}" fill="${hex}" fill-opacity="0.72" stroke="${hex}" stroke-width="1"/>`,
			)
		} else if (s.type === 'frame') {
			parts.push(
				`<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="3" fill="${hex}" fill-opacity="0.08" stroke="${hex}" stroke-opacity="0.45" stroke-width="1"/>`,
			)
		} else {
			parts.push(
				`<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="2.5" fill="${hex}" fill-opacity="0.75" stroke="${hex}" stroke-opacity="0.9" stroke-width="0.8"/>`,
			)
		}
	}

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" rx="6" fill="#f8fafc"/><rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="6" fill="none" stroke="#cbd5e1"/>${parts.join('')}</svg>`
}
