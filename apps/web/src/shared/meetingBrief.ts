import { stripTrailingRoleTag } from './peopleMatch.ts'
import type { MeetingAttendee, MeetingDocRecord, PersonProfile, WorkspaceEntity } from './types.ts'

const SELF_ALIAS_LOWER = new Set(['我', 'me'])

const SKIP_HOTWORD_LOWER = new Set([
	'http',
	'https',
	'url',
	'utc',
	'iso',
	'html',
	'json',
	'pdf',
	'md',
	'am',
	'pm',
	'fte',
	'ftes',
	'vp',
	'em',
	'ok',
	'id',
	'ai',
	'ui',
	'ux',
	'qa',
	'pr',
	'vs',
	'n/a',
	'tbd',
	'todo',
])

export function cleanHotwordCandidate(raw: string, options?: { allowStopwords?: boolean }): string {
	const clean = raw
		.replace(/[\u2018\u2019]/g, "'")
		.replace(/^[*•\-–—\s`"']+|[.,;:!?，。；：！？`"'\s]+$/g, '')
		.replace(/\s+/g, ' ')
		.trim()
	if (!clean || clean.length > 64) return ''
	if (/^\d+$/.test(clean)) return ''
	if (/^[a-zA-Z]$/.test(clean)) return ''
	if (/^https?:\/\//i.test(clean)) return ''
	const lower = clean.toLowerCase()
	if (SELF_ALIAS_LOWER.has(lower)) return ''
	if (!options?.allowStopwords && SKIP_HOTWORD_LOWER.has(lower)) return ''
	return clean
}

export function extractAiHotwordsFromMetadata(metadata?: Record<string, unknown> | null): string[] {
	const raw = metadata?.aiHotwords
	if (!Array.isArray(raw)) return []
	return mergeMeetingHotwords([raw.filter((v): v is string => typeof v === 'string')], 60)
}

export function stripContextAnnotationsAndMarkers(rawMarkdown: string): string {
	if (!rawMarkdown.trim()) return ''
	// Drop live annotation history block (up to next H2 or external sections marker) to avoid duplication
	let text = rawMarkdown.replace(
		/^##\s+(?:用户划选批注记录|User Annotations)\s*$[\s\S]*?(?=^##\s+|<!--\s*roso:external-sections\s*-->|$(?!\n))/gm,
		'',
	)
	// Strip internal roso HTML markers while keeping section headings and body intact
	text = text.replace(/<!--\s*\/?roso:[^>]*-->/g, '')
	// Strip markdown link URLs (e.g. long Outlook/Teams deep links) while keeping link label
	text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
	text = text.replace(/\n{3,}/g, '\n\n').trim()
	return text
}

function fnv1aHex(input: string): string {
	let hash = 2166136261
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i)
		hash = Math.imul(hash, 16777619)
	}
	return (hash >>> 0).toString(16).padStart(8, '0')
}

export interface FormattedPreMeetingBrief {
	attendeesBlock: string
	contextBlock: string
	hasMaterials: boolean
	fingerprint: string
}

function renderContextDocsMarkdown(
	docs?: readonly Pick<MeetingDocRecord, 'slug' | 'kind' | 'title' | 'content'>[],
): string {
	if (!docs || docs.length === 0) return ''
	const contextOnly = docs.filter((d) => d.kind === 'context' && d.content.trim().length > 0)
	if (contextOnly.length === 0) return ''
	return contextOnly
		.map((d) => {
			const heading = d.title?.trim() ? `### ${d.title.trim()}\n\n` : ''
			return `${heading}${d.content.trim()}`
		})
		.join('\n\n')
}

export function formatPreMeetingBriefForAi(input: {
	title?: string
	agenda?: string
	description?: string
	attendees?: readonly MeetingAttendee[]
	people?: readonly PersonProfile[]
	contextMarkdown?: string
	contextDocs?: readonly Pick<MeetingDocRecord, 'slug' | 'kind' | 'title' | 'content'>[]
	maxContextChars?: number
}): FormattedPreMeetingBrief {
	const dirById = new Map<string, PersonProfile>()
	for (const p of input.people ?? []) dirById.set(p.id, p)

	const attendeeLines: string[] = []
	for (const att of input.attendees ?? []) {
		const linked = att.personId ? dirById.get(att.personId) : undefined
		const name = (att.name || linked?.name || '').trim()
		if (!name) continue
		const aliases = (linked?.aliases ?? []).filter(
			(a) => a.trim() && a.trim().toLowerCase() !== name.toLowerCase() && !/^(?:我|me)$/i.test(a),
		)
		const title = (att.title || linked?.title || '').trim()
		const background = (att.background || linked?.background || '').trim()
		const aliasPart = aliases.length > 0 ? ` [aka: ${aliases.join(', ')}]` : ''
		const titlePart = title ? ` (${title})` : ''
		const bgPart = background ? ` — ${background}` : ''
		attendeeLines.push(`- ${name}${aliasPart}${titlePart}${bgPart}`)
	}

	const cleanedContext = stripContextAnnotationsAndMarkers(input.contextMarkdown ?? '')
	const docsMarkdown = renderContextDocsMarkdown(input.contextDocs)
	const mergedContext =
		cleanedContext && docsMarkdown
			? cleanedContext.includes(docsMarkdown.slice(0, Math.min(80, docsMarkdown.length)))
				? cleanedContext
				: `${cleanedContext}\n\n${docsMarkdown}`
			: cleanedContext || docsMarkdown
	const maxChars = input.maxContextChars ?? 3200
	const contextBlock =
		mergedContext.length > maxChars
			? `${mergedContext.slice(0, maxChars).trimEnd()}\n…`
			: mergedContext

	const attendeesBlock = attendeeLines.join('\n')
	const hasContextDocs = Boolean(
		input.contextDocs?.some((d) => d.kind === 'context' && d.content.trim().length > 0),
	)
	const hasMeaningfulContext =
		Boolean(input.agenda?.trim()) ||
		Boolean(input.description?.trim()) ||
		hasContextDocs ||
		/<!--\s*roso:section\b/.test(input.contextMarkdown ?? '') ||
		cleanedContext.split('\n').filter((line) => line.trim() && !line.startsWith('# ')).length > 4
	const hasMaterials = attendeeLines.length > 0 || hasMeaningfulContext

	const fingerprint = fnv1aHex(
		[
			input.title?.trim() ?? '',
			input.description?.trim() ?? '',
			input.agenda?.trim() ?? '',
			attendeesBlock,
			contextBlock,
		].join('\n---\n'),
	)

	return {
		attendeesBlock,
		contextBlock,
		hasMaterials,
		fingerprint,
	}
}

function splitDelimitedTerms(line: string): string[] {
	return line
		.split(/[、,，;；/|]+/)
		.map((part) => cleanHotwordCandidate(part))
		.filter(Boolean)
}

export function extractDeterministicHotwordsFromBrief(input: {
	title?: string
	agenda?: string
	description?: string
	attendees?: readonly MeetingAttendee[]
	people?: readonly PersonProfile[]
	entities?: readonly WorkspaceEntity[]
	contextMarkdown?: string
	contextDocs?: readonly Pick<MeetingDocRecord, 'slug' | 'kind' | 'title' | 'content'>[]
}): {
	attendeeTerms: string[]
	entityTerms: string[]
	briefTerms: string[]
} {
	const dirById = new Map<string, PersonProfile>()
	for (const p of input.people ?? []) dirById.set(p.id, p)

	const attendeeTerms: string[] = []
	for (const att of input.attendees ?? []) {
		const linked = att.personId ? dirById.get(att.personId) : undefined
		const candidates = [att.name, linked?.name, ...(linked?.aliases ?? [])]
		for (const raw of candidates) {
			if (!raw) continue
			const clean = cleanHotwordCandidate(raw)
			if (clean) attendeeTerms.push(clean)
			const stripped = cleanHotwordCandidate(stripTrailingRoleTag(raw))
			if (stripped && stripped !== clean) attendeeTerms.push(stripped)
		}
	}

	const entityTerms: string[] = []
	for (const ent of input.entities ?? []) {
		if (/^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)$/i.test(ent.name.trim())) continue
		const clean = cleanHotwordCandidate(ent.name)
		if (clean) entityTerms.push(clean)
		for (const alias of ent.aliases ?? []) {
			if (/^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)$/i.test(alias.trim())) continue
			const cleanAlias = cleanHotwordCandidate(alias)
			if (cleanAlias) entityTerms.push(cleanAlias)
		}
	}

	const briefTerms: string[] = []
	const docsMarkdown = renderContextDocsMarkdown(input.contextDocs)
	const rawCleaned = stripContextAnnotationsAndMarkers(input.contextMarkdown ?? '')
	const cleanedContext =
		rawCleaned && docsMarkdown ? `${rawCleaned}\n\n${docsMarkdown}` : rawCleaned || docsMarkdown
	const lines = cleanedContext.split('\n')

	// 1. Parse explicit terminology / glossary / distribution-list lines from context.md
	let inTermSection = false
	for (const rawLine of lines) {
		const line = rawLine.trim()
		if (!line) continue
		if (/^#{2,6}\s+/.test(line)) {
			inTermSection =
				/^#{2,6}\s+(?:术语|关键词|热词|专有名词|(?:Glossary|Terminology|Keywords)\b)/i.test(line)
			continue
		}
		if (inTermSection) {
			briefTerms.push(...splitDelimitedTerms(line.replace(/^[-*•]\s+/, '')))
			continue
		}
		const inlineListMatch = line.match(
			/^(?:[-*•]\s+)?(?:术语|关键词|热词|通讯组|Glossary|Keywords|Terms|Groups)\s*[:：]\s*(.+)$/i,
		)
		if (inlineListMatch?.[1]) {
			briefTerms.push(...splitDelimitedTerms(inlineListMatch[1]))
		}
	}

	// 2. Extract distinct uppercase acronyms & hyphenated/CamelCase technical identifiers from title/agenda/context
	const combinedText = [
		input.title ?? '',
		input.description ?? '',
		input.agenda ?? '',
		cleanedContext,
	].join('\n')
	const acronymMatches = combinedText.match(/\b[A-Z][A-Z0-9]{1,7}\b/g) ?? []
	for (const token of acronymMatches) {
		const clean = cleanHotwordCandidate(token)
		if (clean) briefTerms.push(clean)
	}
	const hyphenTechMatches = combinedText.match(/\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9.]+)+\b/g) ?? []
	for (const token of hyphenTechMatches) {
		// Skip ordinary English hyphenated words (e.g. "Cross-Lang", "Bi-Weekly"); keep technical IDs
		if (!/\d/.test(token) && !/(?:^|-)[A-Z]{2,}(?:-|$)/.test(token) && !/[a-z][A-Z]/.test(token)) {
			continue
		}
		const clean = cleanHotwordCandidate(token)
		if (clean) briefTerms.push(clean)
	}

	return {
		attendeeTerms: mergeMeetingHotwords([attendeeTerms], 60),
		entityTerms: mergeMeetingHotwords([entityTerms], 40),
		briefTerms: mergeMeetingHotwords([briefTerms], 40),
	}
}

export function mergeMeetingHotwords(
	groups: readonly (readonly string[])[],
	limit = 120,
	options?: { allowStopwords?: boolean },
): string[] {
	const seen = new Set<string>()
	const out: string[] = []
	for (const group of groups) {
		for (const raw of group) {
			const clean = cleanHotwordCandidate(raw, options)
			if (!clean) continue
			const key = clean.toLowerCase()
			if (seen.has(key)) continue
			seen.add(key)
			out.push(clean)
			if (out.length >= limit) return out
		}
	}
	return out
}

export function parseExtractedHotwordsJson(raw: string): string[] {
	const trimmed = raw.trim()
	if (!trimmed) return []
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
	const candidate = (fenced?.[1] ?? trimmed).trim()

	const tryParse = (str: string): unknown => {
		try {
			return JSON.parse(str)
		} catch {
			return null
		}
	}

	let parsed = tryParse(candidate)
	if (!parsed) {
		const objMatch = candidate.match(/\{[\s\S]*\}/)
		if (objMatch) parsed = tryParse(objMatch[0])
	}
	if (!parsed) {
		const arrMatch = candidate.match(/\[[\s\S]*\]/)
		if (arrMatch) parsed = tryParse(arrMatch[0])
	}
	if (!parsed) return []

	let list: unknown[] | null = null
	if (Array.isArray(parsed)) {
		list = parsed
	} else if (typeof parsed === 'object' && parsed !== null) {
		const rec = parsed as Record<string, unknown>
		if (Array.isArray(rec.hotwords)) list = rec.hotwords
		else if (Array.isArray(rec.terms)) list = rec.terms
	}
	if (!list) return []

	const strings = list.filter((item): item is string => typeof item === 'string')
	return mergeMeetingHotwords([strings], 50)
}
