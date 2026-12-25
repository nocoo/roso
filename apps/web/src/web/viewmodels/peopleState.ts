import {
	buildSpeakerDisplayForPerson,
	extractNamesFromSpeakerLabel,
	isGenericSpeakerSlot,
	matchPersonInDirectory,
	normalizePersonLookupKey,
	sanitizeSpeakerLabel,
	searchPeopleDirectory,
} from '../../shared/peopleMatch.ts'
import {
	CANDY_AVATAR_TONES,
	type CandyAvatarTone,
	type MeetingAttendee,
	type PersonProfile,
	type UiLocale,
	type WorkspaceEntity,
} from '../../shared/types.ts'

export {
	buildSpeakerDisplayForPerson,
	extractNamesFromSpeakerLabel,
	isGenericSpeakerSlot,
	matchPersonInDirectory,
	sanitizeSpeakerLabel,
	searchPeopleDirectory,
}

export interface ResolvedPersonCardData {
	personId?: string
	name: string
	aliases: string[]
	avatar?: string
	title?: string
	background?: string
	email?: string
	color: CandyAvatarTone
	meetingCount?: number
	fromDirectory: boolean
}

const CANDY_LABELS_ZH: Record<CandyAvatarTone, string> = {
	berry: '草莓粉',
	peach: '蜜桃橙',
	honey: '蜂蜜黄',
	mint: '薄荷青',
	sky: '海盐蓝',
	cobalt: '晴空蓝',
	lavender: '薰衣草',
	orchid: '丁香紫',
	lime: '青提绿',
	coral: '珊瑚红',
}

const CANDY_LABELS_EN: Record<CandyAvatarTone, string> = {
	berry: 'Berry',
	peach: 'Peach',
	honey: 'Honey',
	mint: 'Mint',
	sky: 'Sky',
	cobalt: 'Cobalt',
	lavender: 'Lavender',
	orchid: 'Orchid',
	lime: 'Lime',
	coral: 'Coral',
}

export function getCandyToneLabel(tone: CandyAvatarTone, locale: UiLocale = 'zh'): string {
	return locale === 'en' ? CANDY_LABELS_EN[tone] : CANDY_LABELS_ZH[tone]
}

/**
 * Deterministic FNV-1a hash mapping a person's stable identity (personId, email, or name)
 * to one of the 10 candy avatar tones. Returns explicit override when provided.
 */
export function hashCandyAvatarTone(
	seed: string,
	explicit?: CandyAvatarTone | null,
): CandyAvatarTone {
	if (explicit && (CANDY_AVATAR_TONES as readonly string[]).includes(explicit)) {
		return explicit
	}
	const normalized = seed.trim().toLowerCase()
	if (!normalized) return CANDY_AVATAR_TONES[0] ?? 'berry'
	let hash = 2166136261
	for (let i = 0; i < normalized.length; i += 1) {
		hash ^= normalized.charCodeAt(i)
		hash = Math.imul(hash, 16777619)
	}
	const idx = (hash >>> 0) % CANDY_AVATAR_TONES.length
	return CANDY_AVATAR_TONES[idx] ?? 'berry'
}

export function getPersonSeed(input: {
	personId?: string
	id?: string
	email?: string
	name: string
}): string {
	return input.personId?.trim() || input.id?.trim() || input.email?.trim() || input.name.trim()
}

export type PersonAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

export type PersonAvatarScript = 'cjk' | 'latin' | 'slot'

export interface FormattedPersonAvatarLabel {
	text: string
	script: PersonAvatarScript
}

const GENERIC_SLOT_WITH_NAME_RE =
	/^(?:远端|Remote|Speaker|说话人|参会者)[-\s]*\d+\s*[（(]([^()（）]+)[)）]\s*$/i
const GENERIC_SLOT_ONLY_RE = /^(?:远端|Remote|Speaker|说话人|参会者)[-\s]*(\d+)$/i
const TRAILING_PAREN_TAG_RE = /\s*[（(][^()（）]*[)）]\s*$/
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g

function formatLatinAvatarLetters(letters: string, size: PersonAvatarSize): string {
	const chars = Array.from(letters).filter(Boolean)
	if (chars.length === 0) return '?'
	const first = (chars[0] ?? '').toUpperCase()
	if (size === 'xs' || chars.length === 1) return first
	const second = chars[1] ?? ''
	if (size === 'sm') {
		return `${first}${second.toLowerCase()}`
	}
	return `${first}${second.toUpperCase()}`
}

/**
 * Formats avatar fallback text according to avatar size & script:
 * - `xs` (18px): single uppercase Latin initial or single CJK char for maximum legibility
 * - `sm` (24px): 2-letter Title Case for Latin (softer footprint inside tight ring), single CJK char
 * - `md` / `lg` / `xl` (32-48px): 2-letter UPPERCASE Latin monogram or up to 2 CJK chars
 */
export function formatPersonAvatarLabel(
	name: string,
	size: PersonAvatarSize = 'md',
): FormattedPersonAvatarLabel {
	let clean = sanitizeSpeakerLabel(name)
	if (!clean) return { text: '?', script: 'latin' }

	const slotWithName = GENERIC_SLOT_WITH_NAME_RE.exec(clean)
	if (slotWithName?.[1]?.trim()) {
		clean = slotWithName[1].trim()
	}

	const slotNum = GENERIC_SLOT_ONLY_RE.exec(clean)
	if (slotNum?.[1]) {
		return { text: slotNum[1].slice(-2), script: 'slot' }
	}

	const withoutTag = clean.replace(TRAILING_PAREN_TAG_RE, '').trim()
	if (withoutTag) clean = withoutTag

	const cjkChars = clean.match(CJK_CHAR_RE) ?? []
	const latinWords = clean.match(/[A-Za-z0-9]+/g) ?? []

	// Treat as CJK when there are >=2 Han characters or it is a pure single-character CJK name (e.g. "我", "明").
	// Mixed phrases with a lone CJK prefix like "各 Scrum team" fall through to clean Latin initials.
	if (cjkChars.length >= 2 || (cjkChars.length === 1 && latinWords.length === 0)) {
		const isSingle = size === 'xs' || size === 'sm'
		const text = isSingle ? (cjkChars[0] ?? '?') : cjkChars.slice(-2).join('')
		return { text, script: 'cjk' }
	}

	if (latinWords.length >= 2) {
		const pair = `${latinWords[0]?.[0] ?? ''}${latinWords[1]?.[0] ?? ''}`
		return { text: formatLatinAvatarLetters(pair, size), script: 'latin' }
	}

	if (latinWords.length === 1) {
		const word = latinWords[0] ?? ''
		return { text: formatLatinAvatarLetters(word.slice(0, 2), size), script: 'latin' }
	}

	const fallbackChars = Array.from(clean.replace(/[\s()（）[\]{}@#._-]+/g, ''))
	if (fallbackChars.length === 0) return { text: '?', script: 'latin' }
	return {
		text: formatLatinAvatarLetters(fallbackChars.slice(0, 2).join(''), size),
		script: 'latin',
	}
}

export function getPersonInitials(name: string, size: PersonAvatarSize = 'md'): string {
	return formatPersonAvatarLabel(name, size).text
}

export function toResolvedPersonCard(
	source: PersonProfile | MeetingAttendee,
	directoryById?: ReadonlyMap<string, PersonProfile>,
): ResolvedPersonCardData {
	const isProfile = 'id' in source && 'aliases' in source
	if (isProfile) {
		return {
			personId: source.id,
			name: source.name,
			aliases: source.aliases,
			avatar: source.avatar,
			title: source.title,
			background: source.background,
			email: source.email,
			color: hashCandyAvatarTone(getPersonSeed(source), source.color),
			meetingCount: source.meetingCount,
			fromDirectory: true,
		}
	}
	const linked = source.personId ? directoryById?.get(source.personId) : undefined
	const mergedName = source.name || linked?.name || ''
	const seed = getPersonSeed({
		personId: linked?.id ?? source.personId,
		email: source.email ?? linked?.email,
		name: mergedName,
	})
	return {
		personId: linked?.id ?? source.personId,
		name: mergedName,
		aliases: linked?.aliases ?? [],
		avatar: source.avatar || linked?.avatar,
		title: source.title || linked?.title,
		background: source.background || linked?.background,
		email: source.email || linked?.email,
		color: hashCandyAvatarTone(seed, linked?.color),
		meetingCount: linked?.meetingCount,
		fromDirectory: Boolean(linked),
	}
}

/**
 * Resolves a speaker label (e.g. "远端-1 (Shuo Wang)", "远端-3 (Qiongfang)", or "我") to a unified
 * person card from the meeting's attendees first, then the global people directory.
 */
export function resolvePersonForSpeaker(
	speakerLabel: string,
	attendees: readonly MeetingAttendee[] = [],
	people: readonly PersonProfile[] = [],
): ResolvedPersonCardData | null {
	const probes = extractNamesFromSpeakerLabel(speakerLabel)
	if (probes.length === 0) return null
	const probeSet = new Set(probes.map(normalizePersonLookupKey))

	const dirById = new Map<string, PersonProfile>()
	for (const person of people) dirById.set(person.id, person)

	for (const att of attendees) {
		const linked = att.personId ? dirById.get(att.personId) : undefined
		const namesToCheck = [att.name, linked?.name, ...(linked?.aliases ?? [])]
			.filter((v): v is string => Boolean(v?.trim()))
			.map(normalizePersonLookupKey)
		if (namesToCheck.some((n) => probeSet.has(n))) {
			return toResolvedPersonCard(att, dirById)
		}
	}

	const dirMatched = matchPersonInDirectory(speakerLabel, people, attendees)
	if (dirMatched) {
		const attOverlay = attendees.find((a) => a.personId === dirMatched.id)
		return toResolvedPersonCard(attOverlay ?? dirMatched, dirById)
	}

	return null
}

export interface ResolvedSpeakerDisplay {
	displayName: string
	person: ResolvedPersonCardData | null
	isIdentified: boolean
}

const SELF_ONLY_RE = /^(?:我|Me)$/i

function overlayEntityContext(
	base: ResolvedPersonCardData,
	entity?: WorkspaceEntity,
): ResolvedPersonCardData {
	if (!entity) return base
	const existingAliases = new Set([
		normalizePersonLookupKey(base.name),
		...base.aliases.map(normalizePersonLookupKey),
	])
	const extraAliases = entity.aliases.filter((a) => {
		const key = normalizePersonLookupKey(a)
		return Boolean(key) && !existingAliases.has(key) && !isGenericSpeakerSlot(a)
	})
	return {
		...base,
		aliases: extraAliases.length > 0 ? [...base.aliases, ...extraAliases] : base.aliases,
		background: base.background || entity.relation?.trim() || undefined,
	}
}

function synthesizePersonCard(
	name: string,
	options?: { aliases?: readonly string[]; background?: string },
): ResolvedPersonCardData {
	const cleanName = name.trim()
	const aliases = (options?.aliases ?? []).filter(
		(a) =>
			Boolean(a.trim()) &&
			normalizePersonLookupKey(a) !== normalizePersonLookupKey(cleanName) &&
			!isGenericSpeakerSlot(a),
	)
	return {
		name: cleanName,
		aliases,
		background: options?.background?.trim() || undefined,
		color: hashCandyAvatarTone(cleanName),
		fromDirectory: false,
	}
}

/**
 * Resolves a speaker label (e.g. "远端-1 (Shuo Wang)", "远端-1 (Mitchell Hashimoto)", "我")
 * into a clean display name (stripping generic "远端-N" prefixes once identified) plus a
 * unified contact card for avatar + hover card rendering.
 */
export function resolveSpeakerDisplay(
	speakerLabel: string,
	attendees: readonly MeetingAttendee[] = [],
	people: readonly PersonProfile[] = [],
	entities: readonly WorkspaceEntity[] = [],
): ResolvedSpeakerDisplay {
	const raw = sanitizeSpeakerLabel(speakerLabel)
	if (!raw) return { displayName: '', person: null, isIdentified: false }

	const probes = extractNamesFromSpeakerLabel(raw)
	const probeKeys = new Set(probes.map(normalizePersonLookupKey))
	const rawKey = normalizePersonLookupKey(raw)

	const matchedEntity = entities.find((ent) => {
		if (ent.kind !== 'person') return false
		if (ent.speakerLabel && normalizePersonLookupKey(ent.speakerLabel) === rawKey) return true
		const entKeys = [ent.name, ...ent.aliases].map(normalizePersonLookupKey).filter(Boolean)
		return entKeys.some((k) => probeKeys.has(k))
	})

	const directPerson = resolvePersonForSpeaker(raw, attendees, people)
	if (directPerson) {
		const enriched = overlayEntityContext(directPerson, matchedEntity)
		return { displayName: enriched.name, person: enriched, isIdentified: true }
	}

	if (
		matchedEntity &&
		!isGenericSpeakerSlot(matchedEntity.name) &&
		!SELF_ONLY_RE.test(matchedEntity.name.trim())
	) {
		const entityPerson = resolvePersonForEntity(matchedEntity, attendees, people)
		if (entityPerson) {
			return { displayName: entityPerson.name, person: entityPerson, isIdentified: true }
		}
	}

	const extractedName = probes.find((p) => !isGenericSpeakerSlot(p) && !SELF_ONLY_RE.test(p))
	if (extractedName) {
		return {
			displayName: extractedName,
			person: synthesizePersonCard(extractedName, {
				aliases: matchedEntity?.aliases,
				background: matchedEntity?.relation,
			}),
			isIdentified: true,
		}
	}

	return { displayName: raw, person: null, isIdentified: false }
}

/**
 * Resolves a WorkspaceEntity (kind === 'person') into a unified contact card for avatar + hover
 * card rendering in "人物与名称" (People & Terms). Returns null for non-person or unnamed slots.
 */
export function resolvePersonForEntity(
	entity: WorkspaceEntity,
	attendees: readonly MeetingAttendee[] = [],
	people: readonly PersonProfile[] = [],
): ResolvedPersonCardData | null {
	if (entity.kind !== 'person') return null
	const cleanName = entity.name.trim()
	const candidates = [cleanName, ...entity.aliases, entity.speakerLabel ?? '']
	for (const probe of candidates) {
		if (!probe.trim()) continue
		const resolved = resolvePersonForSpeaker(probe, attendees, people)
		if (resolved) return overlayEntityContext(resolved, entity)
	}
	if (!cleanName || isGenericSpeakerSlot(cleanName) || SELF_ONLY_RE.test(cleanName)) {
		return null
	}
	return synthesizePersonCard(cleanName, {
		aliases: entity.aliases,
		background: entity.relation,
	})
}

export function filterPeopleDirectory(
	people: readonly PersonProfile[],
	query: string,
	preferredAttendeeIds?: ReadonlySet<string>,
): PersonProfile[] {
	return searchPeopleDirectory(people, query, preferredAttendeeIds)
}

export function parseAliasesInput(raw: string): string[] {
	const seen = new Set<string>()
	const out: string[] = []
	for (const part of raw.split(/[,，;\n]+/)) {
		const clean = part.trim()
		if (!clean) continue
		const lower = clean.toLowerCase()
		if (seen.has(lower)) continue
		seen.add(lower)
		out.push(clean)
	}
	return out
}
