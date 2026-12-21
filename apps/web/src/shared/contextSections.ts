import {
	CANDY_AVATAR_TONES,
	type CandyAvatarTone,
	type ExternalContextSection,
	MEETING_ATTENDANCES,
	type MeetingAttendance,
	type MeetingAttendee,
	SERIES_COLORS,
	type TagColor,
} from './types.ts'

export const MAX_METADATA_BYTES = 65_536
export const MAX_CONTEXT_WRITE_BYTES = 32_768
export const MAX_CONTEXT_TOTAL_BYTES = 131_072
export const MAX_ATTENDEES = 200
export const MAX_GLOSSARY_ADD_BATCH = 100
export const MAX_MCP_RESOURCE_BYTES = 262_144
export const MAX_AVATAR_IMAGE_BYTES = 2 * 1024 * 1024
export const MAX_PERSON_ALIASES = 20
export const SECTION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

const RESERVED_MARKER_RE = /(?:<!--\s*\/?\s*roso:(?:section|external-sections)\b|-->)/

export class OpenPlatformError extends Error {
	readonly statusCode: number
	readonly code: string

	constructor(statusCode: number, code: string, message: string) {
		super(message)
		this.name = new.target.name
		this.statusCode = statusCode
		this.code = code
	}
}

export class OpenPlatformValidationError extends OpenPlatformError {
	constructor(code: string, message: string) {
		super(400, code, message)
	}
}

export class OpenPlatformNotFoundError extends OpenPlatformError {
	constructor(code: string, message: string) {
		super(404, code, message)
	}
}

export class OpenPlatformConflictError extends OpenPlatformError {
	readonly currentRevision?: number

	constructor(code: string, message: string, currentRevision?: number) {
		super(409, code, message)
		this.currentRevision = currentRevision
	}
}

export class OpenPlatformPayloadTooLargeError extends OpenPlatformError {
	constructor(code: string, message: string) {
		super(413, code, message)
	}
}

export function normalizeUtcIso(raw: string, fieldName = 'timestamp'): string {
	const trimmed = raw.trim()
	if (!trimmed) {
		throw new OpenPlatformValidationError('INVALID_TIMESTAMP', `${fieldName} cannot be empty`)
	}
	const date = new Date(trimmed)
	if (Number.isNaN(date.getTime())) {
		throw new OpenPlatformValidationError(
			'INVALID_TIMESTAMP',
			`${fieldName} must be a valid ISO 8601 timestamp`,
		)
	}
	return date.toISOString()
}

export function validateScheduledRange(
	startRaw?: string,
	endRaw?: string,
): { scheduledStartAt?: string; scheduledEndAt?: string } {
	const scheduledStartAt =
		startRaw !== undefined ? normalizeUtcIso(startRaw, 'scheduledStartAt') : undefined
	const scheduledEndAt =
		endRaw !== undefined ? normalizeUtcIso(endRaw, 'scheduledEndAt') : undefined
	if (scheduledStartAt && scheduledEndAt && scheduledEndAt < scheduledStartAt) {
		throw new OpenPlatformValidationError(
			'INVALID_SCHEDULE_RANGE',
			'scheduledEndAt cannot be earlier than scheduledStartAt',
		)
	}
	return { scheduledStartAt, scheduledEndAt }
}

export function normalizeExternalKey(raw: string): string {
	const trimmed = raw.trim()
	if (!trimmed || trimmed.length > 256 || /[\r\n]/.test(trimmed)) {
		throw new OpenPlatformValidationError(
			'INVALID_EXTERNAL_KEY',
			'externalKey must be a non-empty single-line string up to 256 characters',
		)
	}
	return trimmed
}

export function normalizeAttendance(raw: unknown): MeetingAttendance {
	if (typeof raw !== 'string') {
		throw new OpenPlatformValidationError(
			'INVALID_ATTENDANCE',
			'attendance must be attending, tentative, or declined',
		)
	}
	const trimmed = raw.trim() as MeetingAttendance
	if (!(MEETING_ATTENDANCES as readonly string[]).includes(trimmed)) {
		throw new OpenPlatformValidationError(
			'INVALID_ATTENDANCE',
			`Invalid attendance '${raw}'; expected attending, tentative, or declined`,
		)
	}
	return trimmed
}

export function normalizeSeriesColor(raw: unknown): TagColor {
	if (typeof raw !== 'string') {
		throw new OpenPlatformValidationError('INVALID_SERIES_COLOR', 'series color must be a string')
	}
	const trimmed = raw.trim() as TagColor
	if (!(SERIES_COLORS as readonly string[]).includes(trimmed)) {
		throw new OpenPlatformValidationError(
			'INVALID_SERIES_COLOR',
			`Invalid series color '${raw}'; expected one of ${SERIES_COLORS.join(', ')}`,
		)
	}
	return trimmed
}

export function pickNextSeriesColor(existingColors: readonly string[]): TagColor {
	const counts = new Map<TagColor, number>()
	for (const color of SERIES_COLORS) counts.set(color, 0)
	for (const raw of existingColors) {
		if ((SERIES_COLORS as readonly string[]).includes(raw)) {
			const c = raw as TagColor
			counts.set(c, (counts.get(c) ?? 0) + 1)
		}
	}
	let best: TagColor = SERIES_COLORS[0] ?? 'violet'
	let minCount = Number.POSITIVE_INFINITY
	for (const color of SERIES_COLORS) {
		const count = counts.get(color) ?? 0
		if (count < minCount) {
			minCount = count
			best = color
		}
	}
	return best
}

const LOCAL_PERSON_AVATAR_RE = /^\/api\/people\/[a-zA-Z0-9_-]+\/avatar(?:\?[a-zA-Z0-9_=&.-]+)?$/
const DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i

export const ALLOWED_AVATAR_MIMES = new Map<string, string>([
	['image/png', 'png'],
	['image/jpeg', 'jpg'],
	['image/jpg', 'jpg'],
	['image/webp', 'webp'],
	['image/gif', 'gif'],
])

export function parseAvatarImagePayload(input: {
	dataUrl?: string
	base64?: string
	mimeType?: string
}): { buffer: Buffer; mimeType: string; ext: string } {
	let rawMime: string
	let rawB64: string
	if (input.dataUrl !== undefined) {
		const m = input.dataUrl.trim().match(DATA_IMAGE_RE)
		if (!m?.[1] || !m[2]) {
			throw new OpenPlatformValidationError(
				'INVALID_AVATAR',
				'avatar data URL must be a valid base64 png, jpeg, webp, or gif image',
			)
		}
		rawMime = m[1].toLowerCase()
		rawB64 = m[2].replace(/\s+/g, '')
	} else {
		rawMime = (input.mimeType ?? 'image/png').trim().toLowerCase()
		rawB64 = (input.base64 ?? '').trim().replace(/\s+/g, '')
	}

	const ext = ALLOWED_AVATAR_MIMES.get(rawMime)
	if (!ext) {
		throw new OpenPlatformValidationError(
			'INVALID_AVATAR',
			`Unsupported avatar mimeType '${rawMime}'; allowed: image/png, image/jpeg, image/webp, image/gif`,
		)
	}
	const canonicalMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
	if (!rawB64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawB64) || rawB64.length % 4 === 1) {
		throw new OpenPlatformValidationError('INVALID_AVATAR', 'avatarBase64 is not valid base64')
	}
	const buffer = Buffer.from(rawB64, 'base64')
	if (buffer.byteLength === 0) {
		throw new OpenPlatformValidationError('INVALID_AVATAR', 'avatar image payload cannot be empty')
	}
	if (buffer.byteLength > MAX_AVATAR_IMAGE_BYTES) {
		throw new OpenPlatformPayloadTooLargeError(
			'AVATAR_TOO_LARGE',
			`avatar image cannot exceed ${MAX_AVATAR_IMAGE_BYTES} bytes`,
		)
	}
	return { buffer, mimeType: canonicalMime, ext }
}

export function isDataImageUrl(raw: string): boolean {
	return raw.trim().toLowerCase().startsWith('data:image/')
}

export function isSafeAvatarUrl(raw: string): boolean {
	const trimmed = raw.trim()
	if (!trimmed) return false
	if (LOCAL_PERSON_AVATAR_RE.test(trimmed)) return true
	if (isDataImageUrl(trimmed)) {
		return DATA_IMAGE_RE.test(trimmed)
	}
	if (trimmed.length > 2048) return false
	try {
		const parsed = new URL(trimmed)
		return parsed.protocol === 'https:' || parsed.protocol === 'http:'
	} catch {
		return false
	}
}

export function normalizeAvatarField(raw: unknown, fieldName = 'avatar'): string | undefined {
	if (raw === undefined || raw === null) return undefined
	if (typeof raw !== 'string') {
		throw new OpenPlatformValidationError('INVALID_AVATAR', `${fieldName} must be a string`)
	}
	const clean = raw.trim()
	if (!clean) return undefined
	if (isDataImageUrl(clean)) {
		// Validate base64 and size budget (<= 2 MiB decoded)
		parseAvatarImagePayload({ dataUrl: clean })
		return clean
	}
	if (clean.length > 2048 || !isSafeAvatarUrl(clean)) {
		throw new OpenPlatformValidationError(
			'INVALID_AVATAR',
			`${fieldName} must be an http(s) URL (<= 2048 chars), data:image/* base64, or /api/people/<id>/avatar`,
		)
	}
	return clean
}

export function normalizeCandyTone(raw: unknown): CandyAvatarTone {
	if (typeof raw !== 'string') {
		throw new OpenPlatformValidationError('INVALID_PERSON_COLOR', 'person color must be a string')
	}
	const clean = raw.trim() as CandyAvatarTone
	if (!(CANDY_AVATAR_TONES as readonly string[]).includes(clean)) {
		throw new OpenPlatformValidationError(
			'INVALID_PERSON_COLOR',
			`Invalid person color '${raw}'; expected one of ${CANDY_AVATAR_TONES.join(', ')}`,
		)
	}
	return clean
}

export function normalizePersonAliases(raw: unknown, excludeName?: string): string[] {
	if (!Array.isArray(raw)) {
		throw new OpenPlatformValidationError('INVALID_ALIASES', 'aliases must be an array of strings')
	}
	if (raw.length > MAX_PERSON_ALIASES) {
		throw new OpenPlatformValidationError(
			'INVALID_ALIASES',
			`aliases cannot exceed ${MAX_PERSON_ALIASES} entries`,
		)
	}
	const seen = new Set<string>()
	const primaryLower = excludeName?.trim().toLowerCase() ?? ''
	const out: string[] = []
	for (const entry of raw) {
		if (typeof entry !== 'string') {
			throw new OpenPlatformValidationError('INVALID_ALIASES', 'each alias must be a string')
		}
		const clean = entry.trim()
		if (!clean) continue
		if (clean.length > 120) {
			throw new OpenPlatformValidationError('INVALID_ALIASES', 'each alias must be <= 120 chars')
		}
		const lower = clean.toLowerCase()
		if (lower === primaryLower || seen.has(lower)) continue
		seen.add(lower)
		out.push(clean)
	}
	return out
}

export function normalizeAttendees(raw: unknown): MeetingAttendee[] {
	if (!Array.isArray(raw)) {
		throw new OpenPlatformValidationError('INVALID_ATTENDEES', 'attendees must be an array')
	}
	if (raw.length > MAX_ATTENDEES) {
		throw new OpenPlatformPayloadTooLargeError(
			'ATTENDEES_TOO_MANY',
			`attendees cannot exceed ${MAX_ATTENDEES} entries`,
		)
	}
	const result: MeetingAttendee[] = []
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new OpenPlatformValidationError('INVALID_ATTENDEES', 'attendee must be an object')
		}
		const rec = entry as Record<string, unknown>
		const name = typeof rec.name === 'string' ? rec.name.trim() : ''
		if (!name || name.length > 120) {
			throw new OpenPlatformValidationError(
				'INVALID_ATTENDEES',
				'attendee.name must be 1..120 characters',
			)
		}
		const attendee: MeetingAttendee = { name }
		if (rec.personId !== undefined && rec.personId !== null) {
			if (typeof rec.personId !== 'string' || rec.personId.trim().length > 120) {
				throw new OpenPlatformValidationError(
					'INVALID_ATTENDEES',
					'attendee.personId must be a string <= 120 characters',
				)
			}
			const cleanPersonId = rec.personId.trim()
			if (cleanPersonId) attendee.personId = cleanPersonId
		}
		if (rec.avatar !== undefined) {
			try {
				const cleanAvatar = normalizeAvatarField(rec.avatar, 'attendee.avatar')
				if (cleanAvatar) attendee.avatar = cleanAvatar
			} catch (err) {
				if (err instanceof OpenPlatformPayloadTooLargeError) throw err
				throw new OpenPlatformValidationError(
					'INVALID_ATTENDEES',
					err instanceof Error ? err.message : 'invalid attendee.avatar',
				)
			}
		}
		if (rec.title !== undefined) {
			if (typeof rec.title !== 'string' || rec.title.trim().length > 256) {
				throw new OpenPlatformValidationError(
					'INVALID_ATTENDEES',
					'attendee.title must be <= 256 characters',
				)
			}
			const cleanTitle = rec.title.trim()
			if (cleanTitle) attendee.title = cleanTitle
		}
		if (rec.background !== undefined) {
			if (typeof rec.background !== 'string' || rec.background.trim().length > 1000) {
				throw new OpenPlatformValidationError(
					'INVALID_ATTENDEES',
					'attendee.background must be <= 1000 characters',
				)
			}
			const cleanBackground = rec.background.trim()
			if (cleanBackground) attendee.background = cleanBackground
		}
		if (rec.email !== undefined) {
			if (typeof rec.email !== 'string' || rec.email.trim().length > 256) {
				throw new OpenPlatformValidationError(
					'INVALID_ATTENDEES',
					'attendee.email must be <= 256 characters',
				)
			}
			const cleanEmail = rec.email.trim()
			if (cleanEmail) attendee.email = cleanEmail
		}
		result.push(attendee)
	}
	return result
}

function stableSortValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stableSortValue)
	}
	if (value && typeof value === 'object') {
		const rec = value as Record<string, unknown>
		const out: Record<string, unknown> = {}
		for (const key of Object.keys(rec).sort()) {
			const v = rec[key]
			if (v !== undefined) {
				out[key] = stableSortValue(v)
			}
		}
		return out
	}
	return value
}

export function canonicalJsonEqual(a: unknown, b: unknown): boolean {
	return JSON.stringify(stableSortValue(a)) === JSON.stringify(stableSortValue(b))
}

export function assertPlainMetadataRecord(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new OpenPlatformValidationError('INVALID_METADATA', 'metadata must be a JSON object')
	}
	return raw as Record<string, unknown>
}

export function shallowMergeMetadata(
	existing: Record<string, unknown> | undefined,
	patch: Record<string, unknown> | undefined,
	maxBytes = MAX_METADATA_BYTES,
): { merged: Record<string, unknown>; changed: boolean; byteLength: number } {
	const base = existing ? { ...existing } : {}
	if (!patch) {
		const serialized = JSON.stringify(base)
		const byteLength = Buffer.byteLength(serialized, 'utf8')
		if (byteLength > maxBytes) {
			throw new OpenPlatformPayloadTooLargeError(
				'METADATA_TOO_LARGE',
				`metadata exceeds ${maxBytes} bytes limit`,
			)
		}
		return { merged: base, changed: false, byteLength }
	}
	assertPlainMetadataRecord(patch)
	const next: Record<string, unknown> = { ...base }
	for (const [key, val] of Object.entries(patch)) {
		if (val === undefined) continue
		if (val === null) {
			delete next[key]
		} else {
			next[key] = val
		}
	}
	const serialized = JSON.stringify(next)
	const byteLength = Buffer.byteLength(serialized, 'utf8')
	if (byteLength > maxBytes) {
		throw new OpenPlatformPayloadTooLargeError(
			'METADATA_TOO_LARGE',
			`metadata exceeds ${maxBytes} bytes limit (got ${byteLength})`,
		)
	}
	return {
		merged: next,
		changed: !canonicalJsonEqual(base, next),
		byteLength,
	}
}

export type ParsedExternalSections =
	| { status: 'empty'; sections: []; rawTail: '' }
	| { status: 'ok'; sections: ExternalContextSection[]; rawTail: string }
	| { status: 'corrupted'; sections: []; rawTail: string; reason: string }

function unescapeAttr(value: string): string {
	return value.replaceAll('&quot;', '"').replaceAll('&amp;', '&')
}

function escapeAttr(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
}

type FenceState = { char: '`' | '~'; length: number }

function matchFenceOpen(trimmed: string): FenceState | null {
	const bt = trimmed.match(/^(```+)(.*)$/)
	if (bt?.[1] && !bt[2]?.includes('`')) {
		return { char: '`', length: bt[1].length }
	}
	const tilde = trimmed.match(/^(~~~+)(.*)$/)
	if (tilde?.[1]) {
		return { char: '~', length: tilde[1].length }
	}
	return null
}

function isFenceClose(trimmed: string, active: FenceState): boolean {
	const m = trimmed.match(/^(`+|~+)\s*$/)
	if (!m?.[1]) return false
	return m[1][0] === active.char && m[1].length >= active.length
}

function splitLinesWithOffsets(text: string): Array<{ line: string; startOffset: number }> {
	const out: Array<{ line: string; startOffset: number }> = []
	let pos = 0
	const len = text.length
	while (pos <= len) {
		const nl = text.indexOf('\n', pos)
		if (nl < 0) {
			out.push({ line: text.slice(pos), startOffset: pos })
			break
		}
		const lineEnd = nl > pos && text[nl - 1] === '\r' ? nl - 1 : nl
		out.push({ line: text.slice(pos, lineEnd), startOffset: pos })
		pos = nl + 1
	}
	return out
}

const ZONE_START_RE = /^<!--\s*roso:external-sections\s*-->$/
const ZONE_END_RE = /^<!--\s*\/roso:external-sections\s*-->$/
const SECTION_START_RE =
	/^<!--\s*roso:section\s+id="([^"]+)"(?:\s+title="([^"]*)")?(?:\s+updatedAt="([^"]*)")?\s*-->$/
const SECTION_END_RE = /^<!--\s*\/roso:section\s*-->$/
const ANY_ROSO_MARKER_RE = /^<!--\s*\/?\s*roso:(?:section|external-sections)\b/

export function parseExternalContextSections(markdown: string): ParsedExternalSections {
	if (!markdown) return { status: 'empty', sections: [], rawTail: '' }
	const entries = splitLinesWithOffsets(markdown)
	let activeFence: FenceState | null = null
	let firstMarkerLine = -1
	let inZone = false
	let zoneStartCount = 0
	let zoneEndCount = 0
	let currentSection: {
		id: string
		title?: string
		updatedAt: string
		bodyLines: string[]
	} | null = null
	const seenIds = new Set<string>()
	const sections: ExternalContextSection[] = []

	const fail = (lineIdx: number, reason: string): ParsedExternalSections => {
		const start = firstMarkerLine >= 0 ? firstMarkerLine : lineIdx
		const startOffset = entries[start]?.startOffset ?? 0
		return {
			status: 'corrupted',
			sections: [],
			rawTail: markdown.slice(startOffset),
			reason,
		}
	}

	for (let i = 0; i < entries.length; i += 1) {
		const line = entries[i]?.line ?? ''
		const trimmed = line.trim()
		if (activeFence !== null) {
			if (isFenceClose(trimmed, activeFence)) activeFence = null
			if (currentSection) currentSection.bodyLines.push(line)
			continue
		}
		const opened = matchFenceOpen(trimmed)
		if (opened) {
			activeFence = opened
			if (currentSection) currentSection.bodyLines.push(line)
			continue
		}

		if (ZONE_START_RE.test(trimmed)) {
			if (firstMarkerLine < 0) firstMarkerLine = i
			if (inZone || zoneStartCount > 0) {
				return fail(i, 'Duplicate or nested external-sections zone marker')
			}
			inZone = true
			zoneStartCount += 1
			continue
		}

		if (ZONE_END_RE.test(trimmed)) {
			if (firstMarkerLine < 0) firstMarkerLine = i
			if (!inZone) {
				return fail(i, 'Unexpected closing external-sections marker outside zone')
			}
			if (currentSection) {
				return fail(i, `Unclosed section '${currentSection.id}' before closing zone`)
			}
			inZone = false
			zoneEndCount += 1
			continue
		}

		if (SECTION_START_RE.test(trimmed)) {
			if (firstMarkerLine < 0) firstMarkerLine = i
			if (!inZone) {
				return fail(i, 'Section marker found outside external-sections zone')
			}
			if (currentSection) {
				return fail(i, `Nested section marker inside '${currentSection.id}'`)
			}
			const match = trimmed.match(SECTION_START_RE)
			const id = match?.[1] ?? ''
			if (!SECTION_ID_RE.test(id)) {
				return fail(i, `Invalid section id '${id}'`)
			}
			if (seenIds.has(id)) {
				return fail(i, `Duplicate section id '${id}'`)
			}
			seenIds.add(id)
			currentSection = {
				id,
				...(match?.[2] ? { title: unescapeAttr(match[2]) } : {}),
				updatedAt: match?.[3] ? unescapeAttr(match[3]) : '',
				bodyLines: [],
			}
			continue
		}

		if (SECTION_END_RE.test(trimmed)) {
			if (firstMarkerLine < 0) firstMarkerLine = i
			if (!inZone || !currentSection) {
				return fail(i, 'Unexpected closing section marker')
			}
			let content = currentSection.bodyLines.join('\n').trim()
			if (currentSection.title) {
				const headingPrefix = `### ${currentSection.title}`
				if (content === headingPrefix) {
					content = ''
				} else if (content.startsWith(`${headingPrefix}\n`)) {
					content = content.slice(headingPrefix.length + 1).trim()
				}
			}
			sections.push({
				id: currentSection.id,
				...(currentSection.title ? { title: currentSection.title } : {}),
				content,
				updatedAt: currentSection.updatedAt,
			})
			currentSection = null
			continue
		}

		if (ANY_ROSO_MARKER_RE.test(trimmed)) {
			if (firstMarkerLine < 0) firstMarkerLine = i
			return fail(i, `Malformed roso marker line: ${trimmed}`)
		}

		if (currentSection) {
			currentSection.bodyLines.push(line)
		} else if (inZone && trimmed.length > 0) {
			return fail(i, 'Unexpected stray text inside external-sections zone outside section markers')
		} else if (zoneEndCount > 0 && trimmed.length > 0) {
			return fail(i, 'Unexpected trailing content after closing external-sections marker')
		}
	}

	if (inZone || currentSection || zoneStartCount !== zoneEndCount) {
		return fail(Math.max(0, firstMarkerLine), 'Unclosed external-sections zone or section marker')
	}

	if (zoneStartCount === 0) {
		return { status: 'empty', sections: [], rawTail: '' }
	}

	return {
		status: 'ok',
		sections,
		rawTail: serializeExternalContextTail(sections),
	}
}

export function serializeExternalContextTail(sections: readonly ExternalContextSection[]): string {
	if (sections.length === 0) return ''
	const lines: string[] = ['<!-- roso:external-sections -->']
	for (const sec of sections) {
		const attrs = [`id="${sec.id}"`]
		if (sec.title) attrs.push(`title="${escapeAttr(sec.title)}"`)
		if (sec.updatedAt) attrs.push(`updatedAt="${escapeAttr(sec.updatedAt)}"`)
		lines.push(`<!-- roso:section ${attrs.join(' ')} -->`)
		if (sec.title) {
			lines.push(`### ${sec.title}`)
			if (sec.content.trim()) {
				lines.push('', sec.content.trim())
			}
		} else if (sec.content.trim()) {
			lines.push(sec.content.trim())
		}
		lines.push('<!-- /roso:section -->')
	}
	lines.push('<!-- /roso:external-sections -->')
	return `${lines.join('\n')}\n`
}

export function extractExternalSectionsPlainText(
	sections: readonly ExternalContextSection[],
): string[] {
	const lines: string[] = []
	for (const sec of sections) {
		if (sec.title) lines.push(sec.title)
		if (sec.content.trim()) lines.push(sec.content.trim())
	}
	return lines
}

export function hasUnclosedCodeFence(text: string): boolean {
	let activeFence: FenceState | null = null
	for (const { line } of splitLinesWithOffsets(text)) {
		const trimmed = line.trim()
		if (activeFence !== null) {
			if (isFenceClose(trimmed, activeFence)) activeFence = null
		} else {
			const opened = matchFenceOpen(trimmed)
			if (opened) activeFence = opened
		}
	}
	return activeFence !== null
}

function validateSectionText(content: string, title?: string): { content: string; title?: string } {
	const cleanContent = content.trim()
	if (!cleanContent) {
		throw new OpenPlatformValidationError('INVALID_CONTEXT', 'context.content cannot be empty')
	}
	if (RESERVED_MARKER_RE.test(cleanContent)) {
		throw new OpenPlatformValidationError(
			'INVALID_CONTEXT',
			'context.content cannot contain reserved roso marker syntax or HTML comment closings',
		)
	}
	if (hasUnclosedCodeFence(cleanContent)) {
		throw new OpenPlatformValidationError(
			'UNCLOSED_CODE_FENCE',
			'context.content cannot contain an unclosed Markdown code fence',
		)
	}
	let cleanTitle: string | undefined
	if (title !== undefined) {
		const trimmedTitle = title.trim()
		if (trimmedTitle) {
			if (
				trimmedTitle.length > 160 ||
				/[\r\n]/.test(trimmedTitle) ||
				RESERVED_MARKER_RE.test(trimmedTitle)
			) {
				throw new OpenPlatformValidationError(
					'INVALID_CONTEXT',
					'context.title must be a single line <= 160 chars without reserved markers',
				)
			}
			cleanTitle = trimmedTitle
		}
	}
	const writeBytes =
		Buffer.byteLength(cleanContent, 'utf8') +
		(cleanTitle ? Buffer.byteLength(cleanTitle, 'utf8') : 0)
	if (writeBytes > MAX_CONTEXT_WRITE_BYTES) {
		throw new OpenPlatformPayloadTooLargeError(
			'CONTEXT_WRITE_TOO_LARGE',
			`context write exceeds ${MAX_CONTEXT_WRITE_BYTES} bytes limit`,
		)
	}
	return { content: cleanContent, ...(cleanTitle ? { title: cleanTitle } : {}) }
}

export interface ContextUpdateInput {
	content: string
	mode?: 'upsert_section' | 'append' | 'replace'
	sectionId?: string
	title?: string
}

export function applyExternalContextUpdate(
	existingMarkdown: string,
	input: ContextUpdateInput,
	nowIso = new Date().toISOString(),
): { sections: ExternalContextSection[]; rawTail: string; changed: boolean } {
	const parsed = parseExternalContextSections(existingMarkdown)
	if (parsed.status === 'corrupted') {
		throw new OpenPlatformConflictError(
			'CORRUPTED_EXTERNAL_SECTIONS',
			`Cannot update external sections: ${parsed.reason}`,
		)
	}

	const mode = input.mode ?? 'upsert_section'
	const { content, title } = validateSectionText(input.content, input.title)
	const existing = [...parsed.sections]
	let nextSections: ExternalContextSection[]

	if (mode === 'upsert_section') {
		const sectionId = input.sectionId?.trim() ?? ''
		if (!SECTION_ID_RE.test(sectionId)) {
			throw new OpenPlatformValidationError(
				'INVALID_SECTION_ID',
				'upsert_section requires sectionId matching ^[a-z0-9][a-z0-9_-]{0,63}$',
			)
		}
		const prevIdx = existing.findIndex((s) => s.id === sectionId)
		const prev = prevIdx >= 0 ? existing[prevIdx] : undefined
		if (prev && prev.content === content && (prev.title ?? undefined) === title) {
			return {
				sections: existing,
				rawTail: serializeExternalContextTail(existing),
				changed: false,
			}
		}
		const entry: ExternalContextSection = {
			id: sectionId,
			...(title ? { title } : {}),
			content,
			updatedAt: nowIso,
		}
		if (prevIdx >= 0) {
			existing[prevIdx] = entry
		} else {
			existing.push(entry)
		}
		nextSections = existing
	} else if (mode === 'append') {
		const baseId = input.sectionId?.trim()
		if (baseId !== undefined && baseId !== '' && !SECTION_ID_RE.test(baseId)) {
			throw new OpenPlatformValidationError(
				'INVALID_SECTION_ID',
				'sectionId must match ^[a-z0-9][a-z0-9_-]{0,63}$',
			)
		}
		const candidate = baseId || `note-${Date.now().toString(36)}`
		let finalId = candidate.slice(0, 64)
		let suffix = 2
		const used = new Set(existing.map((s) => s.id))
		while (used.has(finalId)) {
			const tail = `-${suffix}`
			finalId = `${candidate.slice(0, 64 - tail.length)}${tail}`
			suffix += 1
		}
		nextSections = [
			...existing,
			{
				id: finalId,
				...(title ? { title } : {}),
				content,
				updatedAt: nowIso,
			},
		]
	} else {
		const replaceId = input.sectionId?.trim() || 'external'
		if (!SECTION_ID_RE.test(replaceId)) {
			throw new OpenPlatformValidationError(
				'INVALID_SECTION_ID',
				'sectionId must match ^[a-z0-9][a-z0-9_-]{0,63}$',
			)
		}
		const nextEntry: ExternalContextSection = {
			id: replaceId,
			...(title ? { title } : {}),
			content,
			updatedAt: nowIso,
		}
		if (
			existing.length === 1 &&
			existing[0]?.id === nextEntry.id &&
			existing[0]?.content === nextEntry.content &&
			(existing[0]?.title ?? undefined) === nextEntry.title
		) {
			return {
				sections: existing,
				rawTail: serializeExternalContextTail(existing),
				changed: false,
			}
		}
		nextSections = [nextEntry]
	}

	const rawTail = serializeExternalContextTail(nextSections)
	const totalBytes = Buffer.byteLength(rawTail, 'utf8')
	if (totalBytes > MAX_CONTEXT_TOTAL_BYTES) {
		throw new OpenPlatformPayloadTooLargeError(
			'CONTEXT_TOTAL_TOO_LARGE',
			`external context sections exceed ${MAX_CONTEXT_TOTAL_BYTES} bytes limit`,
		)
	}
	if (nextSections.length > 0 && parseExternalContextSections(rawTail).status !== 'ok') {
		throw new OpenPlatformValidationError(
			'INVALID_CONTEXT',
			'Serialized external context sections failed round-trip validation',
		)
	}
	return { sections: nextSections, rawTail, changed: true }
}

export function validateExternalContextSections(raw: unknown): ExternalContextSection[] {
	if (!Array.isArray(raw)) {
		throw new OpenPlatformValidationError(
			'INVALID_CONTEXT_SECTIONS',
			'externalContextSections must be an array',
		)
	}
	const seen = new Set<string>()
	const validated: ExternalContextSection[] = []
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new OpenPlatformValidationError(
				'INVALID_CONTEXT_SECTIONS',
				'externalContextSections entry must be an object',
			)
		}
		const rec = entry as Record<string, unknown>
		if (typeof rec.id !== 'string') {
			throw new OpenPlatformValidationError(
				'INVALID_SECTION_ID',
				'externalContextSections[].id must be a string',
			)
		}
		const id = rec.id.trim()
		if (!SECTION_ID_RE.test(id)) {
			throw new OpenPlatformValidationError(
				'INVALID_SECTION_ID',
				`Invalid external context section id '${id}'`,
			)
		}
		if (seen.has(id)) {
			throw new OpenPlatformConflictError(
				'DUPLICATE_SECTION_ID',
				`Duplicate external context section id '${id}'`,
			)
		}
		seen.add(id)
		if (typeof rec.content !== 'string') {
			throw new OpenPlatformValidationError(
				'INVALID_CONTEXT',
				'externalContextSections[].content must be a string',
			)
		}
		if (rec.title !== undefined && typeof rec.title !== 'string') {
			throw new OpenPlatformValidationError(
				'INVALID_CONTEXT',
				'externalContextSections[].title must be a string',
			)
		}
		if (rec.updatedAt !== undefined && typeof rec.updatedAt !== 'string') {
			throw new OpenPlatformValidationError(
				'INVALID_TIMESTAMP',
				'externalContextSections[].updatedAt must be a string',
			)
		}
		const { content, title } = validateSectionText(rec.content, rec.title)
		let updatedAt = ''
		if (typeof rec.updatedAt === 'string') {
			if (!rec.updatedAt.trim()) {
				throw new OpenPlatformValidationError(
					'INVALID_TIMESTAMP',
					'externalContextSections[].updatedAt cannot be empty',
				)
			}
			updatedAt = normalizeUtcIso(rec.updatedAt, 'section.updatedAt')
		}
		validated.push({
			id,
			...(title ? { title } : {}),
			content,
			updatedAt,
		})
	}
	const rendered = serializeExternalContextTail(validated)
	if (Buffer.byteLength(rendered, 'utf8') > MAX_CONTEXT_TOTAL_BYTES) {
		throw new OpenPlatformPayloadTooLargeError(
			'CONTEXT_TOTAL_TOO_LARGE',
			`external context sections exceed ${MAX_CONTEXT_TOTAL_BYTES} bytes limit`,
		)
	}
	return validated
}

export function mergeExternalContextSections(
	primary: readonly ExternalContextSection[],
	secondary: readonly ExternalContextSection[],
): ExternalContextSection[] {
	const cleanSecondary = validateExternalContextSections(secondary)
	const cleanPrimary = validateExternalContextSections(primary)
	const byId = new Map<string, ExternalContextSection>()
	for (const item of cleanSecondary) {
		byId.set(item.id, item)
	}
	for (const item of cleanPrimary) {
		const prev = byId.get(item.id)
		if (!prev || item.updatedAt >= prev.updatedAt) {
			byId.set(item.id, item)
		}
	}
	const merged = [...byId.values()]
	const rendered = serializeExternalContextTail(merged)
	if (Buffer.byteLength(rendered, 'utf8') > MAX_CONTEXT_TOTAL_BYTES) {
		throw new OpenPlatformPayloadTooLargeError(
			'CONTEXT_TOTAL_TOO_LARGE',
			`merged external context sections exceed ${MAX_CONTEXT_TOTAL_BYTES} bytes limit`,
		)
	}
	return merged
}

export function truncateUtf8WithNotice(
	raw: string,
	maxBytes: number,
	notice: string,
): { content: string; truncated: boolean } {
	const buf = Buffer.from(raw, 'utf8')
	if (buf.byteLength <= maxBytes) {
		return { content: raw, truncated: false }
	}
	const noticeBytes = Buffer.byteLength(notice, 'utf8')
	const budget = Math.max(0, maxBytes - noticeBytes)
	let cut = Math.min(buf.byteLength, budget)
	while (cut > 0 && ((buf[cut] ?? 0) & 0b1100_0000) === 0b1000_0000) {
		cut -= 1
	}
	if (cut > 0) {
		const lead = buf[cut - 1] ?? 0
		if (lead >= 0b1100_0000) {
			// Lead byte of an incomplete trailing codepoint when cut == budget or similar; back off unless 1-byte ASCII
			cut -= 1
		}
	}
	// If cutting precisely inside a multi-byte char where lead was earlier than cut - 1: check character boundary cleanly
	let prefix = buf.subarray(0, cut).toString('utf8')
	while (prefix.endsWith('\ufffd') && !raw.slice(0, prefix.length).endsWith('\ufffd') && cut > 0) {
		cut -= 1
		prefix = buf.subarray(0, cut).toString('utf8')
	}
	const lastNewline = prefix.lastIndexOf('\n')
	if (lastNewline > prefix.length * 0.5) {
		prefix = prefix.slice(0, lastNewline)
	}
	let out = `${prefix.trimEnd()}${notice}`
	if (Buffer.byteLength(out, 'utf8') > maxBytes) {
		const hardBudget = Math.max(0, maxBytes - noticeBytes)
		let c = hardBudget
		while (
			c > 0 &&
			Buffer.byteLength(buf.subarray(0, c).toString('utf8') + notice, 'utf8') > maxBytes
		) {
			c -= 1
		}
		out = `${buf.subarray(0, c).toString('utf8')}${notice}`
	}
	return {
		content:
			out.slice(0) && Buffer.byteLength(out, 'utf8') <= maxBytes ? out : notice.slice(0, maxBytes),
		truncated: true,
	}
}
