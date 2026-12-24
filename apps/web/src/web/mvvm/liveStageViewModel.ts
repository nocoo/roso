import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	AudioTrack,
	MeetingAttendee,
	MeetingDetail,
	PersonProfile,
	TranscriptTurn,
	WorkspaceEntity,
} from '../../shared/types.ts'
import type { ResolvedSpeakerDisplay } from '../viewmodels/peopleState.ts'
import {
	collectSpeakerCandidates,
	type LiveAgentCapsuleKey,
	type LiveStageModelChip,
	type LiveStageModelsSummary,
	type SpeakerCandidate,
} from '../viewmodels/sessionState.ts'
import { createSpeakerDisplayLookup, type SpeakerDisplayLookup } from './speakerIndex.ts'

export const DEFAULT_LIVE_STAGE_HOLD_MS = 6000
export const DEFAULT_HYPOTHESIS_HOLD_MS = 240
export const MAX_VISIBLE_STAGE_ROWS = 3
const CANDY_SPEAKER_COUNT = 12

const graphemeSegmenter =
	typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
		? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
		: null

function splitGraphemes(text: string): string[] {
	if (!text) return []
	if (graphemeSegmenter) {
		const out: string[] = []
		for (const seg of graphemeSegmenter.segment(text)) {
			out.push(seg.segment)
		}
		return out
	}
	return Array.from(text)
}

export function longestCommonGraphemePrefix(prev: string, next: string): string {
	if (!prev || !next) return ''
	if (prev === next) return next
	const a = splitGraphemes(prev)
	const b = splitGraphemes(next)
	const limit = Math.min(a.length, b.length)
	let matchCount = 0
	while (matchCount < limit && a[matchCount] === b[matchCount]) {
		matchCount += 1
	}
	if (matchCount === 0) return ''
	return a.slice(0, matchCount).join('')
}

/**
 * When a committed prefix is trimmed from the left of the live stage buffer,
 * find the longest grapheme suffix of `prev` that matches the prefix of `next`
 * so already-displayed text stays rock-solid instead of re-flashing.
 */
function longestOverlapSuffixPrefix(prev: string, next: string): string {
	if (!prev || !next) return ''
	if (prev.endsWith(next)) return next
	const a = splitGraphemes(prev)
	const b = splitGraphemes(next)
	const maxLen = Math.min(a.length, b.length)
	for (let len = maxLen; len >= 2; len -= 1) {
		let matches = true
		const aStart = a.length - len
		for (let i = 0; i < len; i += 1) {
			if (a[aStart + i] !== b[i]) {
				matches = false
				break
			}
		}
		if (matches) return b.slice(0, len).join('')
	}
	return ''
}

interface RowPresentationState {
	prevConfirmed: string
	stablePrefix: string
	freshTail: string
	refineSeq: number
	heldHypothesis: string
	hypothesisTimerId: ReturnType<typeof setTimeout> | null
}

export type LiveStageRowDensity = 'idle' | 'single' | 'dual' | 'dense'

export interface StageTimerPort {
	setTimeout(cb: () => void, ms: number): ReturnType<typeof setTimeout>
	clearTimeout(id: ReturnType<typeof setTimeout>): void
}

const DEFAULT_TIMER_PORT: StageTimerPort = {
	setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
	clearTimeout: (id) => globalThis.clearTimeout(id),
}

export interface LiveStageInput {
	meetingId: string
	meetingStatus: MeetingDetail['status']
	paused: boolean
	interimTurns: readonly TranscriptTurn[]
	latestCommittedTurn: TranscriptTurn | null
	turns: readonly TranscriptTurn[]
	entities: readonly WorkspaceEntity[]
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	speakerOrderMap: ReadonlyMap<string, number>
	stageModels: LiveStageModelsSummary
	telemetry: readonly AiTelemetryEntry[]
}

export interface LiveStageRow {
	readonly key: string
	readonly turn: TranscriptTurn
	readonly tone: string
	readonly speakerDisplay: ResolvedSpeakerDisplay
	readonly showCaret: boolean
	readonly isLingering: boolean
	readonly stablePrefix: string
	readonly freshTail: string
	readonly hypothesisTail: string
	readonly refineSeq: number
}

export interface LiveStageSnapshot {
	readonly meetingId: string
	readonly paused: boolean
	readonly streaming: boolean
	readonly lingering: boolean
	readonly density: LiveStageRowDensity
	readonly rows: readonly LiveStageRow[]
	readonly totalSpeakerCount: number
	readonly overflowSpeakerCount: number
	readonly capsuleKeys: readonly LiveAgentCapsuleKey[]
	readonly capsulesByKey: Readonly<Partial<Record<LiveAgentCapsuleKey, LiveStageModelChip>>>
	readonly openCapsuleKey: LiveAgentCapsuleKey | null
	readonly translationDialogOpen: boolean
}

export function deriveStageRowDensity(count: number): LiveStageRowDensity {
	if (count <= 0) return 'idle'
	if (count === 1) return 'single'
	if (count === 2) return 'dual'
	return 'dense'
}

function normalizeStageSpeakerKey(speaker: string): string {
	return speaker.replace(/\s*\([^)]*\)\s*$/, '').trim() || speaker.trim()
}

export function resolveSpeakerToneByKey(
	track: AudioTrack,
	key: string,
	orderMap?: ReadonlyMap<string, number>,
): string {
	if (track === 'mic') return 'me'
	if (orderMap?.has(key)) {
		const idx = orderMap.get(key) ?? 0
		return `remote-${(idx % CANDY_SPEAKER_COUNT) + 1}`
	}
	const match = key.match(/-(\d+)$/)
	if (match?.[1]) {
		const num = Number.parseInt(match[1], 10)
		if (num >= 1) {
			return `remote-${((num - 1) % CANDY_SPEAKER_COUNT) + 1}`
		}
	}
	return 'remote-1'
}

export function resolveStageSpeakerTone(
	track: AudioTrack,
	speaker: string,
	orderMap?: ReadonlyMap<string, number>,
): string {
	const baseKey = normalizeStageSpeakerKey(speaker)
	if (track === 'mic' || orderMap?.has(baseKey)) {
		return resolveSpeakerToneByKey(track, baseKey, orderMap)
	}
	const parenMatch = /\(([^)]+)\)\s*$/.exec(speaker.trim())
	const extracted = parenMatch?.[1]?.trim()
	if (extracted && orderMap?.has(extracted)) {
		return resolveSpeakerToneByKey(track, extracted, orderMap)
	}
	return resolveSpeakerToneByKey(track, baseKey, orderMap)
}

function chipEqual(a: LiveStageModelChip | undefined, b: LiveStageModelChip | undefined): boolean {
	if (a === b) return true
	if (!a || !b) return false
	return (
		a.key === b.key &&
		a.telemetryKind === b.telemetryKind &&
		a.label === b.label &&
		a.title === b.title &&
		a.model === b.model &&
		a.state === b.state &&
		a.statusText === b.statusText &&
		a.detail === b.detail &&
		a.meta === b.meta
	)
}

function keysEqual(a: readonly LiveAgentCapsuleKey[], b: readonly LiveAgentCapsuleKey[]): boolean {
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false
	}
	return true
}

function rowEqual(a: LiveStageRow | undefined, b: LiveStageRow | undefined): boolean {
	if (a === b) return true
	if (!a || !b) return false
	return (
		a.key === b.key &&
		a.turn.id === b.turn.id &&
		a.turn.track === b.turn.track &&
		a.turn.speaker === b.turn.speaker &&
		a.turn.text === b.turn.text &&
		a.turn.confirmedText === b.turn.confirmedText &&
		a.turn.hypothesisText === b.turn.hypothesisText &&
		a.tone === b.tone &&
		a.showCaret === b.showCaret &&
		a.isLingering === b.isLingering &&
		a.stablePrefix === b.stablePrefix &&
		a.freshTail === b.freshTail &&
		a.hypothesisTail === b.hypothesisTail &&
		a.refineSeq === b.refineSeq &&
		a.speakerDisplay.displayName === b.speakerDisplay.displayName &&
		a.speakerDisplay.person?.personId === b.speakerDisplay.person?.personId &&
		a.speakerDisplay.person?.avatar === b.speakerDisplay.person?.avatar
	)
}

function rowsEqual(a: readonly LiveStageRow[], b: readonly LiveStageRow[]): boolean {
	if (a === b) return true
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (!rowEqual(a[i], b[i])) return false
	}
	return true
}

function collectModelChips(summary: LiveStageModelsSummary): LiveStageModelChip[] {
	return [
		summary.stt,
		...(summary.diarization ? [summary.diarization] : []),
		...(summary.audioJev ? [summary.audioJev] : []),
		summary.batch,
		summary.workspace,
		summary.translation,
	]
}

const EMPTY_ROWS: readonly LiveStageRow[] = []
const EMPTY_TELEMETRY: readonly AiTelemetryEntry[] = []

function findTurnByIdTail(
	turns: readonly TranscriptTurn[],
	id: string,
): TranscriptTurn | undefined {
	for (let i = turns.length - 1; i >= 0; i--) {
		const turn = turns[i]
		if (turn?.id === id) return turn
	}
	return undefined
}

function findLastTurnOnTrack(
	turns: readonly TranscriptTurn[],
	track: AudioTrack,
): TranscriptTurn | undefined {
	for (let i = turns.length - 1; i >= 0; i--) {
		const turn = turns[i]
		if (turn?.track === track) return turn
	}
	return undefined
}

function syncHeldTurnsSpeaker(
	heldTurns: readonly TranscriptTurn[],
	prevTurns: readonly TranscriptTurn[],
	nextTurns: readonly TranscriptTurn[],
): readonly TranscriptTurn[] {
	let changed = false
	const next = heldTurns.map((held) => {
		const byId = findTurnByIdTail(nextTurns, held.id)
		if (byId && byId.speaker !== held.speaker) {
			changed = true
			return { ...held, speaker: byId.speaker }
		}
		const prevTail = findLastTurnOnTrack(prevTurns, held.track)
		const nextTail = findLastTurnOnTrack(nextTurns, held.track)
		if (!nextTail || nextTail.speaker === held.speaker) return held
		const heldKey = normalizeStageSpeakerKey(held.speaker)
		const tailSpeakerChanged =
			prevTail !== undefined &&
			prevTail.speaker !== nextTail.speaker &&
			heldKey === normalizeStageSpeakerKey(prevTail.speaker)
		const sameBaseSpeaker = heldKey === normalizeStageSpeakerKey(nextTail.speaker)
		if (tailSpeakerChanged || sameBaseSpeaker) {
			changed = true
			return { ...held, speaker: nextTail.speaker }
		}
		return held
	})
	return changed ? next : heldTurns
}

function findUpdatedTurn(
	pinnedTurn: TranscriptTurn,
	input: LiveStageInput,
): TranscriptTurn | undefined {
	const interim = input.interimTurns.find(
		(t) => t.id === pinnedTurn.id || t.track === pinnedTurn.track,
	)
	if (interim && interim.id === pinnedTurn.id) return interim
	const byId = findTurnByIdTail(input.turns, pinnedTurn.id)
	if (byId) return byId
	const trackTail = findLastTurnOnTrack(input.turns, pinnedTurn.track)
	if (
		trackTail &&
		trackTail.speaker !== pinnedTurn.speaker &&
		normalizeStageSpeakerKey(trackTail.speaker) === normalizeStageSpeakerKey(pinnedTurn.speaker)
	) {
		return { ...pinnedTurn, speaker: trackTail.speaker }
	}
	return undefined
}

/**
 * Pure MVVM ViewModel store for LiveCaptionStage.
 * - Preserves per-capsule chip references so unaffected status pills never re-render.
 * - Owns hold/linger timer state synchronously without React effect double-renders.
 * - Caches speaker display lookup and track candidates so interim bursts never rescan large transcripts.
 */
export class LiveStageStore {
	private readonly listeners = new Set<() => void>()
	private readonly timer: StageTimerPort
	private readonly holdMs: number
	private readonly hypothesisHoldMs: number
	private holdTimerId: ReturnType<typeof setTimeout> | null = null
	private heldMeetingId: string | null = null
	private heldTurns: readonly TranscriptTurn[] = []
	private prevTurns: readonly TranscriptTurn[] = []
	private assignPopoverOpenCount = 0
	private lastInput: LiveStageInput | null = null
	private telemetryRef: readonly AiTelemetryEntry[] = EMPTY_TELEMETRY
	private readonly rowPresentations = new Map<string, RowPresentationState>()

	private cachedLookupDeps: {
		attendees: readonly MeetingAttendee[]
		people: readonly PersonProfile[]
		entities: readonly WorkspaceEntity[]
		lookup: SpeakerDisplayLookup
	} | null = null

	private cachedCandidatesDeps: {
		turns: readonly TranscriptTurn[]
		entities: readonly WorkspaceEntity[]
		byTrack: Partial<Record<AudioTrack, readonly SpeakerCandidate[]>>
	} | null = null

	private snapshot: LiveStageSnapshot

	constructor(
		initialInput: LiveStageInput,
		options?: { holdMs?: number; hypothesisHoldMs?: number; timer?: StageTimerPort },
	) {
		this.holdMs = options?.holdMs ?? DEFAULT_LIVE_STAGE_HOLD_MS
		this.hypothesisHoldMs = options?.hypothesisHoldMs ?? DEFAULT_HYPOTHESIS_HOLD_MS
		this.timer = options?.timer ?? DEFAULT_TIMER_PORT
		this.snapshot = this.computeSnapshot(initialInput, {
			capsuleKeys: [],
			capsulesByKey: {},
			rows: EMPTY_ROWS,
			openCapsuleKey: null,
			translationDialogOpen: false,
		})
		this.lastInput = initialInput
		this.prevTurns = initialInput.turns
		this.telemetryRef = initialInput.telemetry
		if (!initialInput.paused && initialInput.interimTurns.length > 0) {
			this.heldMeetingId = initialInput.meetingId
			this.heldTurns = initialInput.interimTurns
		}
	}

	getSnapshot = (): LiveStageSnapshot => this.snapshot

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	update(input: LiveStageInput): void {
		this.lastInput = input
		this.telemetryRef = input.telemetry

		const meetingChanged = input.meetingId !== this.heldMeetingId && this.heldMeetingId !== null
		if (input.paused || (this.snapshot.meetingId && input.meetingId !== this.snapshot.meetingId)) {
			this.assignPopoverOpenCount = 0
		}
		if (input.paused) {
			this.clearHoldTimer()
			this.heldMeetingId = null
			this.heldTurns = []
		} else if (input.interimTurns.length > 0) {
			this.clearHoldTimer()
			this.heldMeetingId = input.meetingId
			this.heldTurns = input.interimTurns
		} else if (meetingChanged) {
			this.clearHoldTimer()
			this.heldMeetingId = null
			this.heldTurns = []
		} else if (this.heldTurns.length > 0 && this.holdTimerId === null) {
			if (this.holdMs <= 0) {
				this.heldMeetingId = null
				this.heldTurns = []
			} else {
				this.scheduleHoldExpiry(input.meetingId)
			}
		}

		if (
			this.heldTurns.length > 0 &&
			input.interimTurns.length === 0 &&
			input.turns !== this.prevTurns
		) {
			this.heldTurns = syncHeldTurnsSpeaker(this.heldTurns, this.prevTurns, input.turns)
		}
		this.prevTurns = input.turns

		const next = this.computeSnapshot(input, this.snapshot)
		if (next !== this.snapshot) {
			this.snapshot = next
			this.emit()
		}
	}

	setOpenCapsuleKey = (key: LiveAgentCapsuleKey | null): void => {
		if (this.snapshot.openCapsuleKey === key) return
		this.snapshot = { ...this.snapshot, openCapsuleKey: key }
		this.emit()
	}

	setTranslationDialogOpen = (open: boolean): void => {
		if (this.snapshot.translationDialogOpen === open) return
		this.snapshot = { ...this.snapshot, translationDialogOpen: open }
		this.emit()
	}

	setAssignPopoverOpen = (open: boolean): void => {
		const nextCount = Math.max(0, this.assignPopoverOpenCount + (open ? 1 : -1))
		if (nextCount === this.assignPopoverOpenCount) return
		this.assignPopoverOpenCount = nextCount
		if (nextCount === 0 && this.lastInput) {
			const next = this.computeSnapshot(this.lastInput, this.snapshot)
			if (next !== this.snapshot) {
				this.snapshot = next
				this.emit()
			}
		}
	}

	getRecentTelemetry = (kind: AiTelemetryKind, limit = 6): readonly AiTelemetryEntry[] => {
		const out: AiTelemetryEntry[] = []
		for (const entry of this.telemetryRef) {
			if (entry.kind !== kind) continue
			out.push(entry)
			if (out.length >= limit) break
		}
		return out
	}

	getSpeakerCandidates = (track: AudioTrack): readonly SpeakerCandidate[] => {
		const input = this.lastInput
		if (!input) return []
		if (
			!this.cachedCandidatesDeps ||
			this.cachedCandidatesDeps.turns !== input.turns ||
			this.cachedCandidatesDeps.entities !== input.entities
		) {
			this.cachedCandidatesDeps = {
				turns: input.turns,
				entities: input.entities,
				byTrack: {},
			}
		}
		const existing = this.cachedCandidatesDeps.byTrack[track]
		if (existing) return existing
		const computed = collectSpeakerCandidates(input.turns, input.entities, track)
		this.cachedCandidatesDeps.byTrack[track] = computed
		return computed
	}

	dispose(): void {
		this.clearHoldTimer()
		this.clearAllRowPresentations()
	}

	private clearRowPresentation(rowKey: string): void {
		const state = this.rowPresentations.get(rowKey)
		if (!state) return
		if (state.hypothesisTimerId !== null) {
			this.timer.clearTimeout(state.hypothesisTimerId)
			state.hypothesisTimerId = null
		}
		this.rowPresentations.delete(rowKey)
	}

	private clearAllRowPresentations(): void {
		for (const state of this.rowPresentations.values()) {
			if (state.hypothesisTimerId !== null) {
				this.timer.clearTimeout(state.hypothesisTimerId)
				state.hypothesisTimerId = null
			}
		}
		this.rowPresentations.clear()
	}

	private resolveRowPresentation(
		rowKey: string,
		turn: TranscriptTurn,
		isLiveStreaming: boolean,
	): {
		stablePrefix: string
		freshTail: string
		hypothesisTail: string
		refineSeq: number
	} {
		const confirmed = turn.confirmedText !== undefined ? turn.confirmedText : turn.text
		const rawHypothesis = turn.hypothesisText ?? ''

		if (!isLiveStreaming) {
			this.clearRowPresentation(rowKey)
			return {
				stablePrefix: confirmed,
				freshTail: '',
				hypothesisTail: '',
				refineSeq: 0,
			}
		}

		const prev = this.rowPresentations.get(rowKey)
		if (!prev) {
			const nextState: RowPresentationState = {
				prevConfirmed: confirmed,
				stablePrefix: '',
				freshTail: confirmed,
				refineSeq: confirmed.length > 0 ? 1 : 0,
				heldHypothesis: rawHypothesis,
				hypothesisTimerId: null,
			}
			this.rowPresentations.set(rowKey, nextState)
			return {
				stablePrefix: nextState.stablePrefix,
				freshTail: nextState.freshTail,
				hypothesisTail: rawHypothesis,
				refineSeq: nextState.refineSeq,
			}
		}

		const confirmedChanged = confirmed !== prev.prevConfirmed
		if (confirmedChanged) {
			let stablePrefix = longestCommonGraphemePrefix(prev.prevConfirmed, confirmed)
			if (stablePrefix.length === 0 && prev.prevConfirmed.length > 0 && confirmed.length > 0) {
				stablePrefix = longestOverlapSuffixPrefix(prev.prevConfirmed, confirmed)
			}
			const freshTail = confirmed.slice(stablePrefix.length)
			prev.prevConfirmed = confirmed
			prev.stablePrefix = stablePrefix
			prev.freshTail = freshTail
			if (freshTail.length > 0) {
				prev.refineSeq += 1
			}
		}

		let effectiveHypothesis = rawHypothesis
		if (rawHypothesis.length > 0) {
			if (prev.hypothesisTimerId !== null) {
				this.timer.clearTimeout(prev.hypothesisTimerId)
				prev.hypothesisTimerId = null
			}
			prev.heldHypothesis = rawHypothesis
		} else if (confirmedChanged) {
			// Confirmed grew (absorbed hypothesis) or shrank (left-trimmed on commit): drop stale hypothesis immediately
			if (prev.hypothesisTimerId !== null) {
				this.timer.clearTimeout(prev.hypothesisTimerId)
				prev.hypothesisTimerId = null
			}
			prev.heldHypothesis = ''
			effectiveHypothesis = ''
		} else if (prev.heldHypothesis.length > 0) {
			// Momentary hypothesis blank while confirmed text is unchanged: hold briefly to prevent flicker
			effectiveHypothesis = prev.heldHypothesis
			if (prev.hypothesisTimerId === null) {
				prev.hypothesisTimerId = this.timer.setTimeout(() => {
					const cur = this.rowPresentations.get(rowKey)
					if (!cur) return
					cur.hypothesisTimerId = null
					cur.heldHypothesis = ''
					if (!this.lastInput) return
					const next = this.computeSnapshot(this.lastInput, this.snapshot)
					if (next !== this.snapshot) {
						this.snapshot = next
						this.emit()
					}
				}, this.hypothesisHoldMs)
			}
		}

		return {
			stablePrefix: prev.stablePrefix,
			freshTail: prev.freshTail,
			hypothesisTail: effectiveHypothesis,
			refineSeq: prev.refineSeq,
		}
	}

	private clearHoldTimer(): void {
		if (this.holdTimerId !== null) {
			this.timer.clearTimeout(this.holdTimerId)
			this.holdTimerId = null
		}
	}

	private scheduleHoldExpiry(meetingId: string): void {
		this.holdTimerId = this.timer.setTimeout(() => {
			this.holdTimerId = null
			if (this.heldMeetingId !== meetingId) return
			this.heldMeetingId = null
			this.heldTurns = []
			if (!this.lastInput) return
			const next = this.computeSnapshot(this.lastInput, this.snapshot)
			if (next !== this.snapshot) {
				this.snapshot = next
				this.emit()
			}
		}, this.holdMs)
	}

	private getLookup(input: LiveStageInput): SpeakerDisplayLookup {
		if (
			!this.cachedLookupDeps ||
			this.cachedLookupDeps.attendees !== input.attendees ||
			this.cachedLookupDeps.people !== input.people ||
			this.cachedLookupDeps.entities !== input.entities
		) {
			this.cachedLookupDeps = {
				attendees: input.attendees,
				people: input.people,
				entities: input.entities,
				lookup: createSpeakerDisplayLookup(input.attendees, input.people, input.entities),
			}
		}
		return this.cachedLookupDeps.lookup
	}

	private computeSnapshot(
		input: LiveStageInput,
		prev: Pick<
			LiveStageSnapshot,
			'capsuleKeys' | 'capsulesByKey' | 'rows' | 'openCapsuleKey' | 'translationDialogOpen'
		> &
			Partial<
				Pick<
					LiveStageSnapshot,
					| 'meetingId'
					| 'paused'
					| 'streaming'
					| 'lingering'
					| 'density'
					| 'totalSpeakerCount'
					| 'overflowSpeakerCount'
				>
			>,
	): LiveStageSnapshot {
		const rawChips = collectModelChips(input.stageModels)
		const nextKeys = rawChips.map((chip) => chip.key)
		const stableKeys = keysEqual(prev.capsuleKeys, nextKeys) ? prev.capsuleKeys : nextKeys

		let chipsChanged = false
		const nextChipsByKey: Partial<Record<LiveAgentCapsuleKey, LiveStageModelChip>> = {}
		for (const chip of rawChips) {
			const prevChip = prev.capsulesByKey[chip.key]
			if (chipEqual(prevChip, chip)) {
				nextChipsByKey[chip.key] = prevChip
			} else {
				nextChipsByKey[chip.key] = chip
				chipsChanged = true
			}
		}
		const prevKeyCount = Object.keys(prev.capsulesByKey).length
		if (prevKeyCount !== rawChips.length) {
			chipsChanged = true
		}
		const stableChipsByKey = chipsChanged ? nextChipsByKey : prev.capsulesByKey

		const hasLiveInterim = !input.paused && input.interimTurns.length > 0
		const hasHeld =
			!input.paused && this.heldMeetingId === input.meetingId && this.heldTurns.length > 0
		const shouldPinForPopover =
			!input.paused &&
			this.assignPopoverOpenCount > 0 &&
			prev.meetingId === input.meetingId &&
			prev.rows.length > 0
		const activeTurns = shouldPinForPopover
			? prev.rows.map((row) => findUpdatedTurn(row.turn, input) ?? row.turn)
			: hasLiveInterim
				? input.interimTurns
				: hasHeld
					? this.heldTurns
					: !input.paused && input.latestCommittedTurn
						? [input.latestCommittedTurn]
						: []
		const lingering = shouldPinForPopover
			? (prev.lingering ?? (!hasLiveInterim && activeTurns.length > 0))
			: !hasLiveInterim && activeTurns.length > 0
		const primaryTurnId = hasLiveInterim
			? (input.interimTurns[input.interimTurns.length - 1]?.id ?? null)
			: null

		let nextRows: readonly LiveStageRow[] = EMPTY_ROWS
		if (input.paused || (prev.meetingId && prev.meetingId !== input.meetingId) || !hasLiveInterim) {
			this.clearAllRowPresentations()
		}
		if (activeTurns.length > 0) {
			const lookup = this.getLookup(input)
			const activeKeys = new Set<string>()
			nextRows = activeTurns.map((turn) => {
				const rowKey = `${turn.track}-${turn.id}`
				activeKeys.add(rowKey)
				const presentation = this.resolveRowPresentation(
					rowKey,
					turn,
					hasLiveInterim && !shouldPinForPopover,
				)
				return {
					key: rowKey,
					turn,
					tone: resolveStageSpeakerTone(turn.track, turn.speaker, input.speakerOrderMap),
					speakerDisplay: lookup.resolve(turn.speaker),
					showCaret: hasLiveInterim && turn.id === primaryTurnId,
					isLingering: lingering,
					stablePrefix: presentation.stablePrefix,
					freshTail: presentation.freshTail,
					hypothesisTail: presentation.hypothesisTail,
					refineSeq: presentation.refineSeq,
				}
			})
			if (hasLiveInterim && !shouldPinForPopover) {
				for (const existingKey of Array.from(this.rowPresentations.keys())) {
					if (!activeKeys.has(existingKey)) {
						this.clearRowPresentation(existingKey)
					}
				}
			}
		} else {
			this.clearAllRowPresentations()
		}
		const stableRows = rowsEqual(prev.rows, nextRows) ? prev.rows : nextRows
		const totalSpeakerCount = stableRows.length
		const overflowSpeakerCount = Math.max(0, totalSpeakerCount - MAX_VISIBLE_STAGE_ROWS)
		const density = deriveStageRowDensity(totalSpeakerCount)
		const openCapsuleKey =
			prev.openCapsuleKey && stableChipsByKey[prev.openCapsuleKey] ? prev.openCapsuleKey : null

		if (
			prev.meetingId === input.meetingId &&
			prev.paused === input.paused &&
			prev.streaming === hasLiveInterim &&
			prev.lingering === lingering &&
			prev.density === density &&
			prev.totalSpeakerCount === totalSpeakerCount &&
			prev.overflowSpeakerCount === overflowSpeakerCount &&
			stableKeys === prev.capsuleKeys &&
			stableChipsByKey === prev.capsulesByKey &&
			stableRows === prev.rows &&
			openCapsuleKey === prev.openCapsuleKey
		) {
			return prev as LiveStageSnapshot
		}

		return {
			meetingId: input.meetingId,
			paused: input.paused,
			streaming: hasLiveInterim,
			lingering,
			density,
			rows: stableRows,
			totalSpeakerCount,
			overflowSpeakerCount,
			capsuleKeys: stableKeys,
			capsulesByKey: stableChipsByKey,
			openCapsuleKey,
			translationDialogOpen: prev.translationDialogOpen,
		}
	}

	private emit(): void {
		for (const listener of this.listeners) {
			listener()
		}
	}
}
