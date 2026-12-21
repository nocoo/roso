import type { MeetingAttendee, PersonProfile, WorkspaceEntity } from '../../shared/types.ts'
import { type ResolvedSpeakerDisplay, resolveSpeakerDisplay } from '../viewmodels/peopleState.ts'

export interface SpeakerDisplayLookup {
	resolve(rawSpeaker: string): ResolvedSpeakerDisplay
	readonly directoryById: ReadonlyMap<string, PersonProfile>
}

/**
 * Memoized O(1) speaker display lookup scoped to (attendees, people, entities).
 * Eliminates O(N * (P + A + E)) repeated scans across large transcript lists.
 */
export function createSpeakerDisplayLookup(
	attendees: readonly MeetingAttendee[],
	people: readonly PersonProfile[],
	entities: readonly WorkspaceEntity[],
): SpeakerDisplayLookup {
	const cache = new Map<string, ResolvedSpeakerDisplay>()
	const directoryById = new Map<string, PersonProfile>()
	for (const person of people) {
		directoryById.set(person.id, person)
	}

	return {
		directoryById,
		resolve(rawSpeaker: string): ResolvedSpeakerDisplay {
			const cached = cache.get(rawSpeaker)
			if (cached) return cached
			const computed = resolveSpeakerDisplay(rawSpeaker, attendees, people, entities)
			cache.set(rawSpeaker, computed)
			return computed
		},
	}
}

export interface CompiledGlossaryHighlighter {
	readonly regex: RegExp | null
	readonly set: ReadonlySet<string>
}

const EMPTY_GLOSSARY_SET: ReadonlySet<string> = new Set()

export function compileGlossaryHighlighter(
	glossary: readonly string[],
): CompiledGlossaryHighlighter {
	if (glossary.length === 0) {
		return { regex: null, set: EMPTY_GLOSSARY_SET }
	}
	const valid: string[] = []
	const seen = new Set<string>()
	for (const raw of glossary) {
		const clean = raw.trim()
		if (clean.length >= 2 && !seen.has(clean)) {
			seen.add(clean)
			valid.push(clean)
		}
	}
	if (valid.length === 0) {
		return { regex: null, set: EMPTY_GLOSSARY_SET }
	}
	// Longest terms first so multi-word phrases win over shorter substrings
	valid.sort((a, b) => b.length - a.length)
	const escaped = valid.map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
	return {
		regex: new RegExp(`(${escaped.join('|')})`, 'g'),
		set: seen,
	}
}
