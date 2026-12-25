import { createHash, randomUUID } from 'node:crypto'
import {
	type ActionItem,
	MEETING_DOC_KINDS,
	type MeetingDocKind,
	type MeetingDocRecord,
	type MeetingResourceHashes,
	type PostMeetingNotes,
	type RosoProgressState,
	type TranscriptTurn,
} from '../../shared/types.ts'

export const DOC_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const MAX_MEETING_DOC_BYTES = 131_072
export const MAX_MEETING_DOCS_TOTAL_BYTES = 524_288
export const MAX_DOC_TITLE_CHARS = 200
export const MAX_DOC_SOURCE_CHARS = 120
export const MAX_TRANSCRIPT_TURNS_PER_WRITE = 10_000

export class SubstrateValidationError extends Error {
	readonly code: string
	readonly status: number
	readonly currentRevision?: number
	readonly details?: unknown

	constructor(
		code: string,
		message: string,
		options?: { status?: number; currentRevision?: number; details?: unknown },
	) {
		super(message)
		this.name = 'SubstrateValidationError'
		this.code = code
		this.status = options?.status ?? 400
		this.currentRevision = options?.currentRevision
		this.details = options?.details
	}
}

export function validateDocSlug(raw: string): string {
	const slug = raw.trim()
	if (!DOC_SLUG_PATTERN.test(slug)) {
		throw new SubstrateValidationError(
			'INVALID_DOC_SLUG',
			`Document slug '${raw}' must match ${DOC_SLUG_PATTERN.source}`,
		)
	}
	return slug
}

export function validateDocKind(raw: string): MeetingDocKind {
	const kind = raw.trim() as MeetingDocKind
	if (!MEETING_DOC_KINDS.includes(kind)) {
		throw new SubstrateValidationError(
			'INVALID_DOC_KIND',
			`Document kind '${raw}' must be one of: ${MEETING_DOC_KINDS.join(', ')}`,
		)
	}
	return kind
}

export function validateDocWriteInput(input: {
	slug: string
	kind: string
	title?: string
	content: string
	source?: string
	sourceTranscriptRevision?: number
	existingOtherBytes?: number
}): {
	slug: string
	kind: MeetingDocKind
	title: string
	content: string
	source: string
	byteLength: number
	sourceTranscriptRevision?: number
} {
	const slug = validateDocSlug(input.slug)
	const kind = validateDocKind(input.kind)
	if (typeof input.content !== 'string') {
		throw new SubstrateValidationError('INVALID_DOC_CONTENT', 'Document content must be a string')
	}
	const content = input.content.replace(/\r\n/g, '\n')
	const byteLength = Buffer.byteLength(content, 'utf8')
	if (byteLength > MAX_MEETING_DOC_BYTES) {
		throw new SubstrateValidationError(
			'DOC_TOO_LARGE',
			`Document '${slug}' exceeds ${MAX_MEETING_DOC_BYTES} UTF-8 bytes (${byteLength})`,
			{ status: 413 },
		)
	}
	const totalBytes = (input.existingOtherBytes ?? 0) + byteLength
	if (totalBytes > MAX_MEETING_DOCS_TOTAL_BYTES) {
		throw new SubstrateValidationError(
			'DOCS_QUOTA_EXCEEDED',
			`Total documents for meeting exceed ${MAX_MEETING_DOCS_TOTAL_BYTES} UTF-8 bytes (${totalBytes})`,
			{ status: 413 },
		)
	}
	const title = (input.title ?? '').trim().slice(0, MAX_DOC_TITLE_CHARS) || slug
	const source = (input.source ?? '').trim().slice(0, MAX_DOC_SOURCE_CHARS)
	const sourceTranscriptRevision =
		typeof input.sourceTranscriptRevision === 'number' &&
		Number.isInteger(input.sourceTranscriptRevision) &&
		input.sourceTranscriptRevision >= 0
			? input.sourceTranscriptRevision
			: undefined

	return {
		slug,
		kind,
		title,
		content,
		source,
		byteLength,
		...(sourceTranscriptRevision !== undefined ? { sourceTranscriptRevision } : {}),
	}
}

export function serializeMeetingDocToMarkdown(doc: MeetingDocRecord): string {
	const frontmatter = [
		'---',
		`slug: ${JSON.stringify(doc.slug)}`,
		`kind: ${JSON.stringify(doc.kind)}`,
		`title: ${JSON.stringify(doc.title)}`,
		...(doc.source ? [`source: ${JSON.stringify(doc.source)}`] : []),
		`revision: ${doc.revision}`,
		...(doc.sourceTranscriptRevision !== undefined
			? [`sourceTranscriptRevision: ${doc.sourceTranscriptRevision}`]
			: []),
		`updatedAt: ${JSON.stringify(doc.updatedAt)}`,
		'---',
		'',
	].join('\n')
	const body = doc.content.endsWith('\n') ? doc.content : `${doc.content}\n`
	return `${frontmatter}${body}`
}

export function formatTurnClock(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000))
	const hours = Math.floor(totalSec / 3600)
	const mins = Math.floor((totalSec % 3600) / 60)
	const secs = totalSec % 60
	if (hours > 0) {
		return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
	}
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function validateTranscriptTurns(
	rawTurns: readonly TranscriptTurn[],
	options?: {
		existingTurns?: readonly TranscriptTurn[]
		allowTrackDrop?: boolean
	},
): TranscriptTurn[] {
	if (!Array.isArray(rawTurns)) {
		throw new SubstrateValidationError('INVALID_TRANSCRIPT', 'turns must be an array')
	}
	if (rawTurns.length > MAX_TRANSCRIPT_TURNS_PER_WRITE) {
		throw new SubstrateValidationError(
			'TRANSCRIPT_TOO_LARGE',
			`turns exceeds limit of ${MAX_TRANSCRIPT_TURNS_PER_WRITE}`,
			{ status: 413 },
		)
	}

	const seenIds = new Set<string>()
	const normalized: TranscriptTurn[] = []

	for (let i = 0; i < rawTurns.length; i++) {
		const raw = rawTurns[i]
		if (!raw || typeof raw !== 'object') {
			throw new SubstrateValidationError('INVALID_TURN', `Turn at index ${i} must be an object`)
		}
		const id = typeof raw.id === 'string' ? raw.id.trim() : ''
		if (!id || id.length > 120) {
			throw new SubstrateValidationError('INVALID_TURN_ID', `Invalid turn id at index ${i}`)
		}
		if (seenIds.has(id)) {
			throw new SubstrateValidationError('DUPLICATE_TURN_ID', `Duplicate turn id '${id}'`)
		}
		seenIds.add(id)

		if (raw.track !== 'mic' && raw.track !== 'remote') {
			throw new SubstrateValidationError(
				'INVALID_TURN_TRACK',
				`Turn '${id}' has invalid track '${String(raw.track)}'`,
			)
		}
		if (
			typeof raw.startMs !== 'number' ||
			!Number.isFinite(raw.startMs) ||
			raw.startMs < 0 ||
			typeof raw.endMs !== 'number' ||
			!Number.isFinite(raw.endMs) ||
			raw.endMs < raw.startMs
		) {
			throw new SubstrateValidationError(
				'INVALID_TURN_TIMING',
				`Turn '${id}' has invalid startMs/endMs (${raw.startMs}..${raw.endMs})`,
			)
		}
		const speaker = typeof raw.speaker === 'string' ? raw.speaker.trim().slice(0, 120) : ''
		if (!speaker) {
			throw new SubstrateValidationError('INVALID_TURN_SPEAKER', `Turn '${id}' requires speaker`)
		}
		const text = typeof raw.text === 'string' ? raw.text.trim() : ''
		if (!text) {
			throw new SubstrateValidationError(
				'INVALID_TURN_TEXT',
				`Turn '${id}' requires non-empty text`,
			)
		}
		const startMs = Math.round(raw.startMs)
		const endMs = Math.round(raw.endMs)
		const at =
			typeof raw.at === 'string' && raw.at.trim() ? raw.at.trim() : formatTurnClock(startMs)

		normalized.push({
			id,
			at,
			track: raw.track,
			speaker,
			text,
			...(typeof raw.translation === 'string' && raw.translation.trim()
				? { translation: raw.translation.trim() }
				: {}),
			startMs,
			endMs,
			final: raw.final !== false,
			...(raw.refined ? { refined: true } : {}),
			...(raw.overlap ? { overlap: true } : {}),
			...(raw.paralinguistics ? { paralinguistics: raw.paralinguistics } : {}),
		})
	}

	if (options?.existingTurns && !options.allowTrackDrop) {
		const hadMic = options.existingTurns.some((t) => t.track === 'mic')
		const hadRemote = options.existingTurns.some((t) => t.track === 'remote')
		if (hadMic && hadRemote && normalized.length > 0) {
			const hasMic = normalized.some((t) => t.track === 'mic')
			const hasRemote = normalized.some((t) => t.track === 'remote')
			if (!hasMic || !hasRemote) {
				const missing = !hasMic ? 'mic' : 'remote'
				throw new SubstrateValidationError(
					'TRACK_OMITTED',
					`Full transcript PUT omits existing '${missing}' track turns; pass allowTrackDrop=true or use PATCH`,
				)
			}
		}
	}

	normalized.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id))
	return normalized
}

function extractBaseVoiceLabel(speaker: string): string | null {
	const trimmed = speaker.trim()
	const m = /^(远端-\d+|Remote-\d+)(?:\s*\([^)]+\))?$/i.exec(trimmed)
	return m ? m[1]!.toLowerCase() : null
}

function isCosmeticSpeakerLabelUpdate(prevSpeaker: string, nextSpeaker: string): boolean {
	if (prevSpeaker === nextSpeaker) return true
	const a = extractBaseVoiceLabel(prevSpeaker)
	const b = extractBaseVoiceLabel(nextSpeaker)
	return a !== null && b !== null && a === b
}

export function rewindProgressForTranscriptEdit(
	previousTurns: readonly TranscriptTurn[],
	nextTurns: readonly TranscriptTurn[],
	progress: RosoProgressState | undefined,
): RosoProgressState | undefined {
	if (!progress) return undefined

	const sameLength = previousTurns.length === nextTurns.length
	let sameIds = sameLength
	const substantiveDiffIndices: number[] = []
	const minLen = Math.min(previousTurns.length, nextTurns.length)
	for (let i = 0; i < minLen; i++) {
		const prev = previousTurns[i]
		const next = nextTurns[i]
		if (!prev || !next || prev.id !== next.id) {
			sameIds = false
			substantiveDiffIndices.push(i)
			break
		}
		const sameContent =
			prev.track === next.track &&
			prev.text === next.text &&
			prev.startMs === next.startMs &&
			prev.endMs === next.endMs
		if (!sameContent || !isCosmeticSpeakerLabelUpdate(prev.speaker, next.speaker)) {
			substantiveDiffIndices.push(i)
		}
	}

	if (sameLength && sameIds && substantiveDiffIndices.length === 0) {
		return progress
	}

	const firstDiff = substantiveDiffIndices[0] ?? minLen
	const currentSeq = progress.lastProcessedTurnSeq
	const maxDirtyQueue = 24

	// Localized in-place historical edit strictly behind the active tail:
	// record dirty turn IDs instead of rewinding the entire meeting cursor back to early turns.
	// On queue overflow (> maxDirtyQueue), rewind cursor back to the earliest dirty/edited turn so nothing is dropped.
	let overflowEarliestIdx: number | null = null
	if (
		sameIds &&
		substantiveDiffIndices.length > 0 &&
		substantiveDiffIndices.length <= 20 &&
		currentSeq > 10 &&
		substantiveDiffIndices[substantiveDiffIndices.length - 1]! < currentSeq - 5
	) {
		const mergedDirty = new Set<string>(progress.dirtyTurnIds ?? [])
		for (const idx of substantiveDiffIndices) {
			const id = nextTurns[idx]?.id
			if (id) mergedDirty.add(id)
		}
		if (mergedDirty.size <= maxDirtyQueue) {
			return {
				...progress,
				dirtyTurnIds: Array.from(mergedDirty),
			}
		}
		const idxById = new Map<string, number>()
		nextTurns.forEach((t, i) => idxById.set(t.id, i))
		let earliest = firstDiff
		for (const dirtyId of mergedDirty) {
			const idx = idxById.get(dirtyId)
			if (idx !== undefined && idx < earliest) earliest = idx
		}
		overflowEarliestIdx = earliest
	}

	// Rewind to the last unchanged prefix turn BEFORE the earliest edited/deleted turn,
	// preserving any earlier pending dirtyTurnIds that remain strictly inside the unchanged prefix.
	const maxUnchangedSeq = overflowEarliestIdx ?? firstDiff
	const { dirtyTurnIds: _clearedDirty, ...progressWithoutDirty } = progress
	const prefixIdSet = new Set(nextTurns.slice(0, maxUnchangedSeq).map((t) => t.id))
	const preservedDirty = (progress.dirtyTurnIds ?? []).filter((id) => prefixIdSet.has(id))
	const dirtyField = preservedDirty.length > 0 ? { dirtyTurnIds: preservedDirty } : {}

	if (currentSeq <= maxUnchangedSeq) {
		if (maxUnchangedSeq === 0) {
			return { ...progressWithoutDirty, lastProcessedTurnId: undefined, lastProcessedTurnSeq: 0 }
		}
		return progress
	}

	if (maxUnchangedSeq === 0) {
		return {
			...progressWithoutDirty,
			lastProcessedTurnId: undefined,
			lastProcessedTurnSeq: 0,
		}
	}
	const prefixTurn = nextTurns[maxUnchangedSeq - 1]
	return {
		...progressWithoutDirty,
		...dirtyField,
		lastProcessedTurnId: prefixTurn?.id,
		lastProcessedTurnSeq: maxUnchangedSeq,
	}
}

export function normalizeAndValidateNotes(input: {
	overview: string
	decisions: readonly string[]
	actions: readonly Partial<ActionItem>[]
	risks?: readonly string[]
	chapters?: ReadonlyArray<{ at: number; label: string }>
}): PostMeetingNotes {
	const overview = typeof input.overview === 'string' ? input.overview.trim() : ''
	const decisions = (Array.isArray(input.decisions) ? input.decisions : [])
		.filter((d): d is string => typeof d === 'string')
		.map((d) => d.trim())
		.filter(Boolean)
	const risks = (Array.isArray(input.risks) ? input.risks : [])
		.filter((r): r is string => typeof r === 'string')
		.map((r) => r.trim())
		.filter(Boolean)
	const chapters = (Array.isArray(input.chapters) ? input.chapters : [])
		.filter(
			(c): c is { at: number; label: string } =>
				Boolean(c) &&
				typeof c.at === 'number' &&
				Number.isFinite(c.at) &&
				c.at >= 0 &&
				typeof c.label === 'string' &&
				Boolean(c.label.trim()),
		)
		.map((c) => ({ at: Math.round(c.at), label: c.label.trim() }))

	const seenActionIds = new Set<string>()
	const actions: ActionItem[] = []
	for (let i = 0; i < (Array.isArray(input.actions) ? input.actions.length : 0); i++) {
		const raw = input.actions[i]
		if (!raw || typeof raw !== 'object') {
			throw new SubstrateValidationError('INVALID_ACTION', `Action at index ${i} must be an object`)
		}
		const text = typeof raw.text === 'string' ? raw.text.trim() : ''
		if (!text) {
			throw new SubstrateValidationError(
				'INVALID_ACTION_TEXT',
				`Action at index ${i} requires text`,
			)
		}
		const id =
			typeof raw.id === 'string' && raw.id.trim()
				? raw.id.trim().slice(0, 120)
				: `act-${randomUUID().slice(0, 8)}`
		if (seenActionIds.has(id)) {
			throw new SubstrateValidationError('DUPLICATE_ACTION_ID', `Duplicate action id '${id}'`)
		}
		seenActionIds.add(id)
		const owner = typeof raw.owner === 'string' && raw.owner.trim() ? raw.owner.trim() : undefined
		const dismissed = Boolean(raw.dismissed)
		actions.push({
			id,
			text,
			...(owner ? { owner } : {}),
			done: dismissed ? false : Boolean(raw.done),
			...(dismissed ? { dismissed: true } : {}),
		})
	}

	return { overview, decisions, actions, risks, chapters }
}

export function reconcileHistoricalActions(
	notesActions: readonly ActionItem[],
	workspaceActions: readonly ActionItem[],
	notesPopulated: boolean,
): ActionItem[] {
	const primary = notesPopulated ? notesActions : workspaceActions
	const secondary = notesPopulated ? workspaceActions : notesActions
	const seenIds = new Set<string>()
	const seenKeys = new Set<string>()
	const normKey = (a: ActionItem) =>
		`${a.text.trim().toLowerCase()}|${(a.owner ?? '').trim().toLowerCase()}`
	const out: ActionItem[] = []

	for (const item of [...primary, ...secondary]) {
		const text = item.text.trim()
		if (!text) continue
		const id = item.id.trim() || `act-${randomUUID().slice(0, 8)}`
		const key = normKey(item)
		if (seenIds.has(id) || seenKeys.has(key)) continue
		seenIds.add(id)
		seenKeys.add(key)
		const dismissed = Boolean(item.dismissed)
		out.push({
			id,
			text,
			...(item.owner?.trim() ? { owner: item.owner.trim() } : {}),
			done: dismissed ? false : Boolean(item.done),
			...(dismissed ? { dismissed: true } : {}),
		})
	}
	return out
}

export function sha256Hex(value: unknown): string {
	return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 24)
}

export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value)
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableStringify(item)).join(',')}]`
	}
	const keys = Object.keys(value as Record<string, unknown>).sort()
	const entries = keys
		.filter((k) => (value as Record<string, unknown>)[k] !== undefined)
		.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
	return `{${entries.join(',')}}`
}

export function computeMeetingResourceHashes(input: {
	metaScalars: Record<string, unknown>
	metadata?: Record<string, unknown>
	turns: readonly TranscriptTurn[]
	timelineBlocks?: readonly unknown[]
	timelineLanes?: readonly unknown[]
	notes: PostMeetingNotes
	docs: readonly MeetingDocRecord[]
}): MeetingResourceHashes {
	const metaKeyHashes: Record<string, string> = {}
	for (const [k, v] of Object.entries(input.metadata ?? {})) {
		if (v !== undefined) {
			metaKeyHashes[k] = sha256Hex(v)
		}
	}
	const docHashes: Record<string, string> = {}
	for (const doc of input.docs) {
		docHashes[doc.slug] = sha256Hex({
			kind: doc.kind,
			title: doc.title,
			content: doc.content,
			source: doc.source,
		})
	}
	const normalizedTurns = input.turns.map((t) => ({
		id: t.id,
		track: t.track,
		speaker: t.speaker,
		startMs: t.startMs,
		endMs: t.endMs,
		text: t.text,
		translation: t.translation ?? '',
		overlap: Boolean(t.overlap),
		paralinguistics: t.paralinguistics ?? null,
	}))
	const transcriptHash =
		input.timelineBlocks !== undefined || input.timelineLanes !== undefined
			? sha256Hex({
					turns: normalizedTurns,
					blocks: input.timelineBlocks ?? [],
					lanes: input.timelineLanes ?? [],
				})
			: sha256Hex(normalizedTurns)
	return {
		metaScalarHash: sha256Hex(input.metaScalars),
		metaKeyHashes,
		transcriptHash,
		notesHash: sha256Hex(input.notes),
		docHashes,
	}
}
