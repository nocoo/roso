import type { MeetingAttendee, PersonProfile } from './types.ts'

const GENERIC_SPEAKER_SLOT_RE =
	/^(?:远端(?:-\d+)?|参会者(?:-\d+)?|未识别|Remote(?:-\d+)?|Speaker\s*\d+|说话人\s*\d+)$/i
const SPEAKER_SLOT_PREFIX_RE =
	/^((?:远端(?:-\d+)?|参会者(?:-\d+)?|Remote(?:-\d+)?|我|Me))(?:\s|\(|$)/i
const INTERNAL_SPEAKER_EPOCH_RE = /@e\d+(?=\s|\(|$)/gi
const NON_FIRST_NAME_PROBES = new Set(['me', '我', 'pm', 'em', 'vp', 'dr', 'mr', 'ms', 'gm'])

/**
 * Strips any legacy internal diarization epoch suffix (e.g. "远端-1@e1" -> "远端-1",
 * "远端-1@e1 (张三)" -> "远端-1 (张三)") before user-facing display, slot checks, or matching.
 */
export function sanitizeSpeakerLabel(raw: string): string {
	return raw
		.replace(INTERNAL_SPEAKER_EPOCH_RE, '')
		.replace(/\s{2,}/g, ' ')
		.trim()
}

export function normalizePersonLookupKey(raw: string): string {
	return sanitizeSpeakerLabel(raw)
		.replace(/[.,。，]+$/g, '')
		.replace(/\s+/g, ' ')
		.toLowerCase()
}

export function stripTrailingRoleTag(name: string): string {
	return sanitizeSpeakerLabel(name)
		.replace(/\s*\([^()]{1,24}\)\s*$/, '')
		.trim()
}

export function isGenericSpeakerSlot(label: string): boolean {
	return GENERIC_SPEAKER_SLOT_RE.test(sanitizeSpeakerLabel(label))
}

/**
 * Extracts candidate person lookup names from a live/review speaker label such as:
 * - "远端-1 (Shuo Wang)" -> ["Shuo Wang", "远端-1 (Shuo Wang)"]
 * - "远端 (Ramesh R.)" -> ["Ramesh R.", "远端 (Ramesh R.)"]
 * - "远端-2 (远端-2)" -> [] (generic duplicated slot)
 * - "远端-1" -> [] (generic unlabeled slot)
 * - "我" -> ["我"]
 */
export function extractNamesFromSpeakerLabel(speakerLabel: string): string[] {
	const clean = sanitizeSpeakerLabel(speakerLabel)
	if (!clean) return []
	const out: string[] = []
	const seen = new Set<string>()
	const push = (value: string) => {
		const trimmed = value.trim()
		if (!trimmed || isGenericSpeakerSlot(trimmed)) return
		const key = normalizePersonLookupKey(trimmed)
		if (!key || seen.has(key)) return
		seen.add(key)
		out.push(trimmed)
	}

	const parenMatch = clean.match(/\(([^()]+)\)\s*$/)
	if (parenMatch?.[1]) {
		const inner = parenMatch[1].trim()
		if (isGenericSpeakerSlot(inner)) {
			const outerPrefix = clean.slice(0, parenMatch.index).trim()
			if (!outerPrefix || isGenericSpeakerSlot(outerPrefix)) return []
		} else {
			push(inner)
		}
	}
	if (!isGenericSpeakerSlot(clean)) {
		push(clean)
	}
	return out
}

export function buildSpeakerDisplayForPerson(currentSpeaker: string, personName: string): string {
	const cleanName = sanitizeSpeakerLabel(personName)
	if (!cleanName) return sanitizeSpeakerLabel(currentSpeaker)
	if (/^(?:我|Me)$/i.test(cleanName)) return cleanName
	const cleanCurrent = sanitizeSpeakerLabel(currentSpeaker)
	const slotMatch = cleanCurrent.match(SPEAKER_SLOT_PREFIX_RE)
	if (slotMatch?.[1]) {
		if (normalizePersonLookupKey(slotMatch[1]) === normalizePersonLookupKey(cleanName)) {
			return slotMatch[1]
		}
		return `${slotMatch[1]} (${cleanName})`
	}
	return cleanName
}

function findExactMatch(
	pool: readonly PersonProfile[],
	probeKey: string,
): PersonProfile | 'ambiguous' | null {
	const directHits: PersonProfile[] = []
	for (const person of pool) {
		const keys = [person.name, ...person.aliases, person.email ?? '']
			.filter(Boolean)
			.map(normalizePersonLookupKey)
		if (keys.includes(probeKey)) {
			directHits.push(person)
		}
	}
	if (directHits.length === 1) return directHits[0] ?? null
	if (directHits.length > 1) return 'ambiguous'

	const strippedHits: PersonProfile[] = []
	for (const person of pool) {
		const stripped = normalizePersonLookupKey(stripTrailingRoleTag(person.name))
		if (stripped && stripped === probeKey) {
			strippedHits.push(person)
		}
	}
	if (strippedHits.length === 1) return strippedHits[0] ?? null
	if (strippedHits.length > 1) return 'ambiguous'
	return null
}

function findUniqueFirstTokenMatch(
	pool: readonly PersonProfile[],
	probeKey: string,
): PersonProfile | 'ambiguous' | null {
	if (probeKey.length < 2 || probeKey.includes(' ') || NON_FIRST_NAME_PROBES.has(probeKey)) {
		return null
	}
	const hits: PersonProfile[] = []
	for (const person of pool) {
		const base = normalizePersonLookupKey(stripTrailingRoleTag(person.name))
		const tokens = base.split(' ').filter(Boolean)
		if (tokens.length >= 2 && tokens[0] === probeKey) {
			hits.push(person)
		}
	}
	if (hits.length === 1) return hits[0] ?? null
	if (hits.length > 1) return 'ambiguous'
	return null
}

/**
 * Deterministically matches a speaker label or user-entered name against the People Directory.
 * Prefers meeting attendees over global directory, and never guesses when multiple people match.
 */
export function matchPersonInDirectory(
	queryOrLabel: string,
	people: readonly PersonProfile[],
	preferredAttendees?: readonly MeetingAttendee[],
): PersonProfile | null {
	if (people.length === 0) return null
	const probes = extractNamesFromSpeakerLabel(queryOrLabel)
	if (probes.length === 0) return null

	const byId = new Map<string, PersonProfile>()
	for (const p of people) byId.set(p.id, p)

	const preferredPool: PersonProfile[] = []
	const preferredSeen = new Set<string>()
	if (preferredAttendees && preferredAttendees.length > 0) {
		for (const att of preferredAttendees) {
			if (att.personId) {
				const linked = byId.get(att.personId)
				if (linked && !preferredSeen.has(linked.id)) {
					preferredSeen.add(linked.id)
					preferredPool.push(linked)
				}
			}
		}
	}

	for (const probe of probes) {
		const key = normalizePersonLookupKey(probe)
		if (!key) continue

		if (preferredPool.length > 0) {
			const prefExact = findExactMatch(preferredPool, key)
			if (prefExact === 'ambiguous') return null
			if (prefExact) return prefExact
		}
		const globalExact = findExactMatch(people, key)
		if (globalExact === 'ambiguous') return null
		if (globalExact) return globalExact

		if (preferredPool.length > 0) {
			const prefToken = findUniqueFirstTokenMatch(preferredPool, key)
			if (prefToken === 'ambiguous') return null
			if (prefToken) return prefToken
		}
		const globalToken = findUniqueFirstTokenMatch(people, key)
		if (globalToken === 'ambiguous') return null
		if (globalToken) return globalToken
	}

	return null
}

/**
 * Multi-token keyword search across the People Directory with ranking:
 * exact match > prefix match > token-prefix match > current meeting attendees > meeting count > name.
 */
export function searchPeopleDirectory(
	people: readonly PersonProfile[],
	query: string,
	preferredAttendeeIds?: ReadonlySet<string>,
): PersonProfile[] {
	const normalizedQuery = normalizePersonLookupKey(query)
	const tokens = normalizedQuery ? normalizedQuery.split(' ').filter(Boolean) : []

	const scored: Array<{ person: PersonProfile; score: number }> = []
	for (const person of people) {
		const nameNorm = normalizePersonLookupKey(person.name)
		const baseNorm = normalizePersonLookupKey(stripTrailingRoleTag(person.name))
		const aliasNorms = person.aliases.map(normalizePersonLookupKey)
		const haystack = [
			nameNorm,
			...aliasNorms,
			(person.title ?? '').toLowerCase(),
			(person.email ?? '').toLowerCase(),
			(person.background ?? '').toLowerCase(),
		].join('\n')

		if (tokens.length > 0 && !tokens.every((tok) => haystack.includes(tok))) {
			continue
		}

		let score = 0
		if (preferredAttendeeIds?.has(person.id)) score += 25
		if (normalizedQuery) {
			if (
				nameNorm === normalizedQuery ||
				baseNorm === normalizedQuery ||
				aliasNorms.includes(normalizedQuery)
			) {
				score += 100
			} else if (
				nameNorm.startsWith(normalizedQuery) ||
				aliasNorms.some((a) => a.startsWith(normalizedQuery))
			) {
				score += 60
			} else if (
				baseNorm.split(' ').some((part) => part.startsWith(normalizedQuery)) ||
				aliasNorms.some((a) => a.split(' ').some((part) => part.startsWith(normalizedQuery)))
			) {
				score += 40
			}
		}
		scored.push({ person, score })
	}

	scored.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score
		const countDiff = (b.person.meetingCount ?? 0) - (a.person.meetingCount ?? 0)
		if (countDiff !== 0) return countDiff
		return a.person.name.localeCompare(b.person.name)
	})
	return scored.map((entry) => entry.person)
}
