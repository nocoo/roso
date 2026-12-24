import type { TranscriptTurn } from '../../shared/types.ts'

export interface VirtualWindowRange {
	startIndex: number
	endIndex: number
	topPaddingPx: number
	bottomPaddingPx: number
	totalHeightPx: number
	firstVisibleIndex: number
	lastVisibleIndex: number
}

const BASE_ROW_HEIGHT_PX = 84
const LINE_HEIGHT_PX = 22
const CHARS_PER_LINE = 56
const PARAGRAPH_GAP_PX = 10
export const DEFAULT_MAX_VIRTUAL_ROWS = 48
export const DEFAULT_VIRTUAL_OVERSCAN_PX = 320

function buildTurnContentSig(turn: TranscriptTurn, showTranslation: boolean): string {
	if (showTranslation && turn.translation) {
		return `T:${turn.translation.length}`
	}
	return `S:${turn.text.length}`
}

export function estimateTranscriptTurnHeight(
	turn: TranscriptTurn,
	showTranslation: boolean,
): number {
	const activeText = showTranslation && turn.translation ? turn.translation : turn.text
	const textLen = activeText.length
	let paragraphBreaks = 0
	for (let i = 0; i < textLen - 1; i++) {
		if (activeText.charCodeAt(i) === 10 && activeText.charCodeAt(i + 1) === 10) {
			paragraphBreaks += 1
		}
	}
	const textLines = Math.max(1, Math.ceil(textLen / CHARS_PER_LINE) + paragraphBreaks)
	return BASE_ROW_HEIGHT_PX + (textLines - 1) * LINE_HEIGHT_PX + paragraphBreaks * PARAGRAPH_GAP_PX
}

/**
 * Variable-height virtual list prefix-sum index with incremental tail extension and O(log N) lookup.
 * Bounds mounted DOM rows strictly to <= maxRows regardless of total turn count (100 or 20,000+).
 */
export class VirtualHeightIndex {
	private heights = new Float64Array(64)
	private offsets = new Float64Array(65)
	private turnIds: string[] = []
	private contentSigs: string[] = []
	private count = 0
	private dirtyFrom = 0
	private lastShowTranslation = false

	get length(): number {
		return this.count
	}

	syncTurns(turns: readonly TranscriptTurn[], showTranslation: boolean): void {
		const nextCount = turns.length
		if (nextCount === 0) {
			this.count = 0
			this.turnIds.length = 0
			this.contentSigs.length = 0
			this.offsets[0] = 0
			this.dirtyFrom = 1
			this.lastShowTranslation = showTranslation
			return
		}

		this.ensureCapacity(nextCount)
		const translationToggled = showTranslation !== this.lastShowTranslation
		this.lastShowTranslation = showTranslation

		// Fast path: pure tail append or in-place content refinement (calibration / translation arrival)
		const prefixCheckIdx = Math.max(0, this.count - 2)
		const isSamePrefix =
			!translationToggled &&
			nextCount >= this.count &&
			this.count > 0 &&
			this.turnIds[0] === turns[0]?.id &&
			this.turnIds[prefixCheckIdx] === turns[prefixCheckIdx]?.id

		if (isSamePrefix) {
			let earliestDirty = this.dirtyFrom
			for (let i = 0; i < nextCount; i++) {
				const turn = turns[i] as TranscriptTurn
				const nextSig = buildTurnContentSig(turn, showTranslation)
				if (i >= this.count || this.turnIds[i] !== turn.id || this.contentSigs[i] !== nextSig) {
					this.turnIds[i] = turn.id
					this.contentSigs[i] = nextSig
					this.heights[i] = estimateTranscriptTurnHeight(turn, showTranslation)
					if (i < earliestDirty) earliestDirty = i
				}
			}
			this.dirtyFrom = earliestDirty
			this.count = nextCount
			this.turnIds.length = nextCount
			this.contentSigs.length = nextCount
			return
		}

		// Preserve measured heights by turn.id when filtering/reordering and content signature matches
		const prevMeasured = new Map<string, { height: number; sig: string }>()
		if (!translationToggled && this.count > 0) {
			for (let i = 0; i < this.count; i++) {
				const id = this.turnIds[i]
				if (id) {
					prevMeasured.set(id, {
						height: this.heights[i] ?? BASE_ROW_HEIGHT_PX,
						sig: this.contentSigs[i] ?? '',
					})
				}
			}
		}

		this.turnIds.length = nextCount
		this.contentSigs.length = nextCount
		for (let i = 0; i < nextCount; i++) {
			const turn = turns[i] as TranscriptTurn
			const nextSig = buildTurnContentSig(turn, showTranslation)
			this.turnIds[i] = turn.id
			this.contentSigs[i] = nextSig
			const prev = prevMeasured.get(turn.id)
			this.heights[i] =
				prev && prev.sig === nextSig
					? prev.height
					: estimateTranscriptTurnHeight(turn, showTranslation)
		}
		this.count = nextCount
		this.dirtyFrom = 0
	}

	setMeasuredHeight(index: number, heightPx: number): boolean {
		if (index < 0 || index >= this.count || !Number.isFinite(heightPx) || heightPx <= 0) {
			return false
		}
		const current = this.heights[index] ?? 0
		if (Math.abs(current - heightPx) < 1) {
			return false
		}
		this.heights[index] = heightPx
		if (index < this.dirtyFrom) {
			this.dirtyFrom = index
		}
		return true
	}

	getTotalHeight(): number {
		this.flushOffsets()
		return this.offsets[this.count] ?? 0
	}

	getOffsetForIndex(index: number): number {
		if (this.count === 0 || index <= 0) return 0
		this.flushOffsets()
		const clamped = Math.min(this.count - 1, index)
		return this.offsets[clamped] ?? 0
	}

	getHeightForIndex(index: number): number {
		if (index < 0 || index >= this.count) return 0
		return this.heights[index] ?? BASE_ROW_HEIGHT_PX
	}

	findIndexAtOffset(offsetPx: number): number {
		if (this.count === 0) return -1
		this.flushOffsets()
		const total = this.offsets[this.count] ?? 0
		if (offsetPx <= 0) return 0
		if (offsetPx >= total) return this.count - 1

		let lo = 0
		let hi = this.count - 1
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1
			const top = this.offsets[mid] ?? 0
			const bottom = this.offsets[mid + 1] ?? total
			if (offsetPx < top) {
				hi = mid - 1
			} else if (offsetPx >= bottom) {
				lo = mid + 1
			} else {
				return mid
			}
		}
		return Math.max(0, Math.min(this.count - 1, lo))
	}

	computeWindow(
		scrollTop: number,
		viewportHeight: number,
		overscanPx = DEFAULT_VIRTUAL_OVERSCAN_PX,
		maxRows = DEFAULT_MAX_VIRTUAL_ROWS,
	): VirtualWindowRange {
		if (this.count === 0) {
			return {
				startIndex: 0,
				endIndex: 0,
				topPaddingPx: 0,
				bottomPaddingPx: 0,
				totalHeightPx: 0,
				firstVisibleIndex: -1,
				lastVisibleIndex: -1,
			}
		}

		this.flushOffsets()
		const totalHeightPx = this.offsets[this.count] ?? 0
		const safeViewport = Math.max(240, viewportHeight || 640)
		const clampedScrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeightPx - 1)))
		const viewBottom = clampedScrollTop + safeViewport

		const firstVisibleIndex = this.findIndexAtOffset(clampedScrollTop)
		const lastVisibleIndex = Math.max(
			firstVisibleIndex,
			this.findIndexAtOffset(Math.max(clampedScrollTop, viewBottom - 1)),
		)

		let startIndex = this.findIndexAtOffset(Math.max(0, clampedScrollTop - overscanPx))
		let endIndex = Math.min(this.count, this.findIndexAtOffset(viewBottom + overscanPx) + 1)

		const safeMaxRows = Math.max(8, maxRows)
		if (endIndex - startIndex > safeMaxRows) {
			const visibleSpan = lastVisibleIndex - firstVisibleIndex + 1
			if (visibleSpan >= safeMaxRows) {
				startIndex = firstVisibleIndex
				endIndex = Math.min(this.count, startIndex + safeMaxRows)
			} else {
				const spare = safeMaxRows - visibleSpan
				const before = Math.floor(spare / 2)
				startIndex = Math.max(0, firstVisibleIndex - before)
				endIndex = Math.min(this.count, startIndex + safeMaxRows)
				if (endIndex - startIndex < safeMaxRows) {
					startIndex = Math.max(0, endIndex - safeMaxRows)
				}
			}
		}

		const topPaddingPx = this.offsets[startIndex] ?? 0
		const bottomEdge = this.offsets[endIndex] ?? totalHeightPx
		const bottomPaddingPx = Math.max(0, totalHeightPx - bottomEdge)

		return {
			startIndex,
			endIndex,
			topPaddingPx,
			bottomPaddingPx,
			totalHeightPx,
			firstVisibleIndex,
			lastVisibleIndex,
		}
	}

	private ensureCapacity(required: number): void {
		if (required <= this.heights.length) return
		let cap = this.heights.length
		while (cap < required) {
			cap *= 2
		}
		const nextHeights = new Float64Array(cap)
		nextHeights.set(this.heights.subarray(0, this.count))
		const nextOffsets = new Float64Array(cap + 1)
		nextOffsets.set(this.offsets.subarray(0, this.count + 1))
		this.heights = nextHeights
		this.offsets = nextOffsets
	}

	private flushOffsets(): void {
		if (this.dirtyFrom > this.count) return
		const start = Math.max(0, this.dirtyFrom)
		if (start === 0) {
			this.offsets[0] = 0
		}
		let running = this.offsets[start] ?? 0
		for (let i = start; i < this.count; i++) {
			running += this.heights[i] ?? BASE_ROW_HEIGHT_PX
			this.offsets[i + 1] = running
		}
		this.dirtyFrom = this.count + 1
	}
}
