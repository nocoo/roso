import {
	CANDY_AVATAR_TONES,
	type CandyAvatarTone,
	type MeetingAttendee,
	type PersonProfile,
	type UiLocale,
} from '../../shared/types.ts'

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

export function getPersonInitials(name: string): string {
	const clean = name.trim()
	if (!clean) return '?'
	if (/^[\u4e00-\u9fff]/.test(clean)) {
		return clean.slice(-2)
	}
	const parts = clean.split(/[\s._-]+/).filter(Boolean)
	if (parts.length >= 2) {
		return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase()
	}
	return clean.slice(0, 2).toUpperCase()
}

/**
 * Extracts candidate person names from a live/review speaker label such as:
 * - "远端-1 (Shuo Wang)" -> ["Shuo Wang", "远端-1 (Shuo Wang)"]
 * - "Shuo Wang" -> ["Shuo Wang"]
 * - "远端-1" -> [] (generic unlabeled slot)
 */
export function extractNamesFromSpeakerLabel(speakerLabel: string): string[] {
	const clean = speakerLabel.trim()
	if (!clean) return []
	const out: string[] = []
	const parenMatch = clean.match(/\(([^()]+)\)\s*$/)
	if (parenMatch?.[1]) {
		const inner = parenMatch[1].trim()
		if (inner) out.push(inner)
	}
	if (!/^(?:远端-\d+|Remote-\d+|Speaker\s*\d+|说话人\s*\d+)$/i.test(clean)) {
		out.push(clean)
	}
	return out
}

export function buildSpeakerDisplayForPerson(currentSpeaker: string, personName: string): string {
	const cleanName = personName.trim()
	if (!cleanName) return currentSpeaker
	const cleanCurrent = currentSpeaker.trim()
	const slotMatch = cleanCurrent.match(/^((?:远端-\d+|Remote-\d+|我|Me))(?:\s|\(|$)/i)
	if (slotMatch?.[1]) {
		return `${slotMatch[1]} (${cleanName})`
	}
	return cleanName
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
 * Resolves a speaker label (e.g. "远端-1 (Shuo Wang)" or "Shuo Wang") to a unified
 * person card from the meeting's attendees first, then the global people directory.
 */
export function resolvePersonForSpeaker(
	speakerLabel: string,
	attendees: readonly MeetingAttendee[] = [],
	people: readonly PersonProfile[] = [],
): ResolvedPersonCardData | null {
	const probes = extractNamesFromSpeakerLabel(speakerLabel)
	if (probes.length === 0) return null
	const probeSet = new Set(probes.map((p) => p.toLowerCase()))

	const dirById = new Map<string, PersonProfile>()
	for (const person of people) dirById.set(person.id, person)

	for (const att of attendees) {
		const linked = att.personId ? dirById.get(att.personId) : undefined
		const namesToCheck = [att.name, linked?.name, ...(linked?.aliases ?? [])]
			.filter((v): v is string => Boolean(v?.trim()))
			.map((v) => v.trim().toLowerCase())
		if (namesToCheck.some((n) => probeSet.has(n))) {
			return toResolvedPersonCard(att, dirById)
		}
	}

	for (const person of people) {
		const namesToCheck = [person.name, ...person.aliases]
			.filter((v) => Boolean(v.trim()))
			.map((v) => v.trim().toLowerCase())
		if (namesToCheck.some((n) => probeSet.has(n))) {
			return toResolvedPersonCard(person, dirById)
		}
	}

	return null
}

export function filterPeopleDirectory(
	people: readonly PersonProfile[],
	query: string,
): PersonProfile[] {
	const q = query.trim().toLowerCase()
	const filtered = q
		? people.filter((p) => {
				const haystack = [p.name, ...p.aliases, p.title ?? '', p.background ?? '', p.email ?? '']
					.join('\n')
					.toLowerCase()
				return haystack.includes(q)
			})
		: [...people]

	return filtered.sort((a, b) => {
		const countDiff = (b.meetingCount ?? 0) - (a.meetingCount ?? 0)
		if (countDiff !== 0) return countDiff
		return a.name.localeCompare(b.name)
	})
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
