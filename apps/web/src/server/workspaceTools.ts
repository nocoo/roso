import type {
	ActionItem,
	PostMeetingNotes,
	RosoProgressState,
	TimelineNode,
	TranscriptTurn,
	UiLocale,
	WorkspaceBlock,
	WorkspaceDocument,
	WorkspaceEntity,
	WorkspaceEntityKind,
} from '../shared/types.ts'
import type { LlmToolCall, LlmToolDefinition } from './providers.ts'
import { TAXONOMY_MANAGEMENT_TOOLS } from './vaultAi.ts'

export const WORKSPACE_SYSTEM_PROMPT = [
	'You are Rosō, a single-writer meeting workspace intelligence engine.',
	'Organize dual-track transcripts incrementally or consolidate holistically via tool calls with minimal bounded context.',
	'Rules:',
	'1. Never fabricate facts, owners, or decisions not grounded in transcripts or user annotations.',
	'2. Use concise Chinese by default while keeping English technical terms, identifiers, and proper nouns verbatim.',
	'3. Always act strictly through tool calls; batch independent tool calls in parallel in a single turn whenever possible, and prefer reading details on demand via read_workspace_node/read_transcript instead of guessing.',
	'4. Respect RUN_MODE: in INCREMENTAL mode, prioritize DELTA_TRANSCRIPT—keep related discussion under the latest timeline node via add_block/update_block while the same topic continues, and only open a NEW chronological append_timeline_node(nodeId, time, title) when the topic genuinely shifts or the latest node already spans >=6–8 minutes (aim for ~8–14 crisp chapters per 45–60m meeting; never create a new node every minute or pile an entire meeting into one giant block), update entities without duplicates, and fill missing/default title, description, or tags without rewriting older nodes. In CONSOLIDATION mode, inspect outline/history on demand to merge consecutive fragmented nodes on the same topic into cohesive 5–8 minute chapters, deduplicate synonymous entities (and reconcile aliases against PRE_MEETING_ATTENDEES), deduplicate overlapping action items, refresh summary, and calibrate title/description/tags. Keep update_meeting_meta.description to a single crisp subtitle (<=28 Chinese chars or <=60 English chars, one clause, no line breaks or disclaimers).',
	'5. Track people, speakers, projects, orgs, and terms in workspace.entities via upsert_entity without duplicates (reuse existing entity IDs and merge aliases such as "AI Canvas"/"Canvas" or attendee phonetic variants); choose tagIds strictly from AVAILABLE_TAGS (cross-cutting facets like One-One, SOX, Teams) and seriesId from AVAILABLE_SERIES (concise recurring cadences).',
	'6. When ANNOTATION_ID is provided, prioritize fulfilling that user instruction and finish by calling resolve_annotation. When NOTE is a short proper noun, acronym, product/person name, or spelling fix (e.g. QUOTE="Exa" NOTE="Aether", or NOTE="LIFT" targeting a node mentioning "Lyft"), treat it strictly as a term/entity spelling correction: call replace_term_globally(wrong, right), upsert_entity(propagate=true, aliases=[wrong]), and update_meeting_hotwords([right])—NEVER invent a new action item from a spelling correction.',
	'7. Only when the latest turns clearly signal meeting wrap-up or goodbyes (e.g., 拜拜/散会/今天就到这里/thanks everyone, bye) with no new topic following, call suggest_end_meeting(reason, confidence). Never call it during normal pauses or topic transitions.',
	'8. Treat PRE_MEETING_ATTENDEES, PRE_MEETING_CONTEXT, and MEETING_HOTWORDS as authoritative background for spelling of people, teams, projects, and acronyms (never fabricate that an agenda item was discussed unless transcripts confirm it). When transcripts contain repeated phonetic/STT misspellings of known pre-meeting names or terms, correct them via replace_term_globally; when new domain acronyms or participant names emerge mid-meeting, call update_meeting_hotwords to guide ongoing transcription.',
].join('\n')

export const WORKSPACE_SYSTEM_PROMPT_EN = [
	'You are Rosō, a single-writer meeting workspace intelligence engine.',
	'Organize dual-track transcripts incrementally or consolidate holistically via tool calls with minimal bounded context.',
	'Rules:',
	'1. Never fabricate facts, owners, or decisions not grounded in transcripts or user annotations.',
	'2. Output all workspace titles, descriptions, summaries, timeline nodes, decisions, action items, entity relations, and annotation resolutions in concise, natural English while keeping proper nouns and identifiers verbatim.',
	'3. Always act strictly through tool calls; batch independent tool calls in parallel in a single turn whenever possible, and prefer reading details on demand via read_workspace_node/read_transcript instead of guessing.',
	'4. Respect RUN_MODE: in INCREMENTAL mode, prioritize DELTA_TRANSCRIPT—keep related discussion under the latest timeline node via add_block/update_block while the same topic continues, and only open a NEW chronological append_timeline_node(nodeId, time, title) when the topic genuinely shifts or the latest node already spans >=6–8 minutes (aim for ~8–14 crisp chapters per 45–60m meeting; never create a new node every minute or pile an entire meeting into one giant block), update entities without duplicates, and fill missing/default title, description, or tags without rewriting older nodes. In CONSOLIDATION mode, inspect outline/history on demand to merge consecutive fragmented nodes on the same topic into cohesive 5–8 minute chapters, deduplicate synonymous entities (and reconcile aliases against PRE_MEETING_ATTENDEES), deduplicate overlapping action items, refresh summary, and calibrate title/description/tags. Keep update_meeting_meta.description to a single concise subtitle (<=60 chars, one phrase, no line breaks or disclaimers).',
	'5. Track people, speakers, projects, orgs, and terms in workspace.entities via upsert_entity without duplicates (reuse existing entity IDs and merge aliases such as "AI Canvas"/"Canvas" or attendee phonetic variants); choose tagIds strictly from AVAILABLE_TAGS (cross-cutting facets like One-One, SOX, Teams) and seriesId from AVAILABLE_SERIES (concise recurring cadences).',
	'6. When ANNOTATION_ID is provided, prioritize fulfilling that user instruction and finish by calling resolve_annotation. When NOTE is a short proper noun, acronym, product/person name, or spelling fix (e.g. QUOTE="Exa" NOTE="Aether", or NOTE="LIFT" targeting a node mentioning "Lyft"), treat it strictly as a term/entity spelling correction: call replace_term_globally(wrong, right), upsert_entity(propagate=true, aliases=[wrong]), and update_meeting_hotwords([right])—NEVER invent a new action item from a spelling correction.',
	'7. Only when the latest turns clearly signal meeting wrap-up or goodbyes (e.g., thanks everyone, bye, see you next week, that is a wrap) with no new topic following, call suggest_end_meeting(reason, confidence). Never call it during normal pauses or topic transitions.',
	'8. Treat PRE_MEETING_ATTENDEES, PRE_MEETING_CONTEXT, and MEETING_HOTWORDS as authoritative background for spelling of people, teams, projects, and acronyms (never claim an agenda item was discussed unless transcripts confirm it). When transcripts contain repeated phonetic/STT misspellings of known pre-meeting names or terms, correct them via replace_term_globally; when new domain acronyms or participant names emerge mid-meeting, call update_meeting_hotwords to guide ongoing transcription.',
].join('\n')

export function getWorkspaceSystemPrompt(locale: UiLocale = 'zh'): string {
	return locale === 'en' ? WORKSPACE_SYSTEM_PROMPT_EN : WORKSPACE_SYSTEM_PROMPT
}

export const WORKSPACE_TOOLS: readonly LlmToolDefinition[] = [
	{
		name: 'read_workspace_node',
		description: 'Read node.',
		parameters: {
			type: 'object',
			properties: { nodeId: { type: 'string' } },
			required: ['nodeId'],
		},
	},
	{
		name: 'read_transcript',
		description: 'Read turns.',
		parameters: {
			type: 'object',
			properties: {
				fromId: { type: 'string' },
				toId: { type: 'string' },
				query: { type: 'string' },
				limit: { type: 'number' },
			},
		},
	},
	{
		name: 'append_timeline_node',
		description: 'Upsert topic node.',
		parameters: {
			type: 'object',
			properties: {
				nodeId: { type: 'string' },
				time: { type: 'string' },
				title: { type: 'string' },
			},
			required: ['nodeId', 'time', 'title'],
		},
	},
	{
		name: 'add_block',
		description: 'Add block.',
		parameters: {
			type: 'object',
			properties: {
				nodeId: { type: 'string' },
				blockId: { type: 'string' },
				type: { type: 'string', enum: ['markdown', 'list', 'diagram', 'wireframe'] },
				content: { type: 'string' },
				style: { type: 'string', enum: ['bullet', 'ordered', 'checklist'] },
				items: { type: 'array', items: { type: 'string' } },
				caption: { type: 'string' },
				code: { type: 'string' },
				steps: { type: 'array', items: { type: 'string' } },
				title: { type: 'string' },
				layout: { type: 'object' },
				anchors: { type: 'array', items: { type: 'string' } },
			},
			required: ['nodeId', 'type'],
		},
	},
	{
		name: 'update_block',
		description: 'Edit/append block.',
		parameters: {
			type: 'object',
			properties: {
				blockId: { type: 'string' },
				content: { type: 'string' },
				appendText: { type: 'string' },
				items: { type: 'array', items: { type: 'string' } },
				caption: { type: 'string' },
				steps: { type: 'array', items: { type: 'string' } },
				anchors: { type: 'array', items: { type: 'string' } },
			},
			required: ['blockId'],
		},
	},
	{
		name: 'remove_block',
		description: 'Delete block.',
		parameters: {
			type: 'object',
			properties: { blockId: { type: 'string' } },
			required: ['blockId'],
		},
	},
	{
		name: 'update_executive_summary',
		description: 'Update summary.',
		parameters: {
			type: 'object',
			properties: {
				overview: { type: 'string' },
				decisions: { type: 'array', items: { type: 'string' } },
				addDecision: { type: 'string' },
				addAction: {
					type: 'object',
					properties: { text: { type: 'string' }, owner: { type: 'string' } },
					required: ['text'],
				},
				removeActionId: { type: 'string' },
			},
		},
	},
	{
		name: 'upsert_entity',
		description: 'Upsert entity.',
		parameters: {
			type: 'object',
			properties: {
				entityId: { type: 'string' },
				name: { type: 'string' },
				kind: { type: 'string', enum: ['person', 'project', 'org', 'term'] },
				aliases: { type: 'array', items: { type: 'string' } },
				speakerLabel: { type: 'string' },
				relation: { type: 'string' },
				previousNames: { type: 'array', items: { type: 'string' } },
				mergeFromIds: { type: 'array', items: { type: 'string' } },
				propagate: { type: 'boolean' },
				addToGlossary: { type: 'boolean' },
			},
			required: ['name'],
		},
	},
	{
		name: 'remove_entity',
		description: 'Delete entity.',
		parameters: {
			type: 'object',
			properties: { entityId: { type: 'string' } },
			required: ['entityId'],
		},
	},
	{
		name: 'reassign_turn_speakers',
		description: 'Fix turn speaker.',
		parameters: {
			type: 'object',
			properties: {
				turnIds: { type: 'array', items: { type: 'string' } },
				fromTurnId: { type: 'string' },
				toTurnId: { type: 'string' },
				fromClock: { type: 'string' },
				toClock: { type: 'string' },
				fromSpeaker: { type: 'string' },
				toSpeaker: { type: 'string' },
			},
			required: ['toSpeaker'],
		},
	},
	{
		name: 'update_meeting_meta',
		description: 'Set meta.',
		parameters: {
			type: 'object',
			properties: {
				title: { type: 'string' },
				description: { type: 'string' },
				seriesId: { type: ['string', 'null'] },
				tagIds: { type: 'array', items: { type: 'string' } },
			},
		},
	},
	{
		name: 'replace_term_globally',
		description: 'Replace term.',
		parameters: {
			type: 'object',
			properties: {
				wrong: { type: 'string' },
				right: { type: 'string' },
				addToGlossary: { type: 'boolean' },
			},
			required: ['wrong', 'right'],
		},
	},
	{
		name: 'resolve_annotation',
		description: 'Resolve annotation.',
		parameters: {
			type: 'object',
			properties: { annotationId: { type: 'string' }, summary: { type: 'string' } },
			required: ['annotationId', 'summary'],
		},
	},
	{
		name: 'suggest_end_meeting',
		description: 'Suggest meeting end.',
		parameters: {
			type: 'object',
			properties: {
				reason: { type: 'string' },
				confidence: { type: 'number' },
			},
			required: ['reason'],
		},
	},
	{
		name: 'update_meeting_hotwords',
		description: 'Add STT hotwords.',
		parameters: {
			type: 'object',
			properties: {
				hotwords: { type: 'array', items: { type: 'string' } },
			},
			required: ['hotwords'],
		},
	},
]

export const COPILOT_ASSET_TOOLS: readonly LlmToolDefinition[] = [
	{
		name: 'update_transcript_turn',
		description: 'Edit a specific transcript turn text, speaker, or translation.',
		parameters: {
			type: 'object',
			properties: {
				turnId: { type: 'string' },
				text: { type: 'string' },
				speaker: { type: 'string' },
				translation: { type: 'string' },
			},
			required: ['turnId'],
		},
	},
	{
		name: 'update_post_meeting_notes',
		description:
			'Update post-meeting notes (overview, decisions, actions, risks) and sync executive summary.',
		parameters: {
			type: 'object',
			properties: {
				overview: { type: 'string' },
				decisions: { type: 'array', items: { type: 'string' } },
				addDecision: { type: 'string' },
				removeDecision: { type: 'string' },
				actions: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							id: { type: 'string' },
							text: { type: 'string' },
							owner: { type: 'string' },
							done: { type: 'boolean' },
							dismissed: { type: 'boolean' },
						},
						required: ['text'],
					},
				},
				addAction: {
					type: 'object',
					properties: { text: { type: 'string' }, owner: { type: 'string' } },
					required: ['text'],
				},
				updateAction: {
					type: 'object',
					properties: {
						id: { type: 'string' },
						text: { type: 'string' },
						owner: { type: 'string' },
						done: { type: 'boolean' },
						dismissed: { type: 'boolean' },
					},
					required: ['id'],
				},
				removeActionId: { type: 'string' },
				risks: { type: 'array', items: { type: 'string' } },
				addRisk: { type: 'string' },
				removeRisk: { type: 'string' },
			},
		},
	},
	{
		name: 'read_meeting_doc',
		description: 'Read an attached meeting document (report, note, or context) by slug.',
		parameters: {
			type: 'object',
			properties: { slug: { type: 'string' } },
			required: ['slug'],
		},
	},
	{
		name: 'update_meeting_doc',
		description: 'Update an attached meeting document title and/or markdown content by slug.',
		parameters: {
			type: 'object',
			properties: {
				slug: { type: 'string' },
				title: { type: 'string' },
				content: { type: 'string' },
			},
			required: ['slug'],
		},
	},
]

export const COPILOT_TOOLS: readonly LlmToolDefinition[] = [
	...WORKSPACE_TOOLS.filter(
		(t) => t.name !== 'resolve_annotation' && t.name !== 'suggest_end_meeting',
	),
	...COPILOT_ASSET_TOOLS,
	...TAXONOMY_MANAGEMENT_TOOLS,
]

export interface CopilotHistoryMessage {
	role: 'user' | 'ai'
	text: string
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function replaceTermsInText(
	text: string,
	oldNames: readonly string[],
	canonicalName: string,
): string {
	const cleanTarget = canonicalName.trim()
	if (!text || !cleanTarget || oldNames.length === 0) return text
	const uniqueOld = [
		...new Set(oldNames.map((n) => n.trim()).filter((n) => n && n !== cleanTarget)),
	].sort((a, b) => b.length - a.length)
	if (uniqueOld.length === 0) return text
	let out = text
	for (const wrong of uniqueOld) {
		const prefix = /^[A-Za-z0-9]/.test(wrong) ? '(?<![A-Za-z0-9_])' : ''
		const suffix = /[A-Za-z0-9]$/.test(wrong) ? '(?![A-Za-z0-9_])' : ''
		out = out.replace(new RegExp(`${prefix}${escapeRegExp(wrong)}${suffix}`, 'gi'), cleanTarget)
	}
	return out
}

export function parseClockToMs(clock: string): number | null {
	const cleaned = clock.trim()
	const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(cleaned)
	if (!match) return null
	const hours = match[1] ? Number.parseInt(match[1], 10) : 0
	const minutes = Number.parseInt(match[2] ?? '0', 10)
	const seconds = Number.parseInt(match[3] ?? '0', 10)
	if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
		return null
	}
	return (hours * 3600 + minutes * 60 + seconds) * 1000
}

export function resolveTargetSpeakerDisplay(
	targetSpeaker: string,
	entities: readonly WorkspaceEntity[],
): string {
	const clean = targetSpeaker.trim()
	if (!clean) return ''
	if (/\([^)]+\)\s*$/.test(clean)) return clean
	const lower = clean.toLowerCase()
	const byLabel = entities.find(
		(e) => e.kind === 'person' && e.speakerLabel?.trim().toLowerCase() === lower,
	)
	if (byLabel) {
		const label = byLabel.speakerLabel?.trim() ?? ''
		const name = byLabel.name.trim()
		return name && name.toLowerCase() !== label.toLowerCase() ? `${label} (${name})` : label || name
	}
	const byName = entities.find(
		(e) =>
			e.kind === 'person' &&
			(e.name.trim().toLowerCase() === lower ||
				e.aliases.some((a) => a.trim().toLowerCase() === lower)),
	)
	if (byName) {
		const label = byName.speakerLabel?.trim() ?? ''
		const name = byName.name.trim()
		return label && name.toLowerCase() !== label.toLowerCase() ? `${label} (${name})` : name
	}
	return clean
}

export function formatSpeakerWithEntities(
	baseSpeaker: string,
	entities: readonly WorkspaceEntity[],
): string {
	const cleanBase = baseSpeaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
	const matched = entities.find(
		(e) => e.kind === 'person' && e.speakerLabel?.trim() === cleanBase && e.name.trim(),
	)
	return matched && matched.name !== cleanBase ? `${cleanBase} (${matched.name})` : baseSpeaker
}

export function propagateEntityInWorkspace(
	workspace: WorkspaceDocument,
	options: {
		canonicalName: string
		oldNames: readonly string[]
		speakerLabel?: string
	},
): boolean {
	const { canonicalName, oldNames, speakerLabel } = options
	let changed = false
	const swap = (val: string): string => {
		const next = replaceTermsInText(val, oldNames, canonicalName)
		if (next !== val) changed = true
		return next
	}

	workspace.executiveSummary.overview = swap(workspace.executiveSummary.overview)
	workspace.executiveSummary.decisions = workspace.executiveSummary.decisions.map(swap)
	workspace.executiveSummary.actions = workspace.executiveSummary.actions.map((act) => {
		const nextText = swap(act.text)
		let nextOwner = act.owner
		if (nextOwner) {
			const swappedOwner = swap(nextOwner)
			const ownerBase = swappedOwner.replace(/\s*\([^)]*\)\s*$/, '').trim()
			if (speakerLabel && ownerBase === speakerLabel && canonicalName !== nextOwner) {
				nextOwner = canonicalName
				changed = true
			} else {
				nextOwner = swappedOwner
			}
		}
		return { ...act, text: nextText, owner: nextOwner }
	})

	for (const node of workspace.timelineNodes) {
		node.title = swap(node.title)
		node.blocks = node.blocks.map((block) => {
			if (block.type === 'markdown') {
				return { ...block, content: swap(block.content) }
			}
			if (block.type === 'list') {
				return { ...block, items: block.items.map((item) => ({ ...item, text: swap(item.text) })) }
			}
			if (block.type === 'diagram') {
				return {
					...block,
					caption: swap(block.caption),
					code: swap(block.code),
					steps: block.steps.map(swap),
				}
			}
			return { ...block, title: swap(block.title) }
		})
	}

	if (changed) workspace.revision += 1
	return changed
}

export function propagateEntityInNotes(
	notes: PostMeetingNotes,
	options: {
		canonicalName: string
		oldNames: readonly string[]
		speakerLabel?: string
	},
): boolean {
	const { canonicalName, oldNames, speakerLabel } = options
	let changed = false
	const swap = (val: string): string => {
		const next = replaceTermsInText(val, oldNames, canonicalName)
		if (next !== val) changed = true
		return next
	}

	notes.overview = swap(notes.overview)
	notes.decisions = notes.decisions.map(swap)
	notes.risks = notes.risks.map(swap)
	notes.chapters = notes.chapters.map((ch) => ({ ...ch, label: swap(ch.label) }))
	notes.actions = notes.actions.map((act) => {
		const nextText = swap(act.text)
		let nextOwner = act.owner
		if (nextOwner) {
			const swappedOwner = swap(nextOwner)
			const ownerBase = swappedOwner.replace(/\s*\([^)]*\)\s*$/, '').trim()
			if (speakerLabel && ownerBase === speakerLabel && canonicalName !== nextOwner) {
				nextOwner = canonicalName
				changed = true
			} else {
				nextOwner = swappedOwner
			}
		}
		return { ...act, text: nextText, owner: nextOwner }
	})

	return changed
}

const VALID_ENTITY_KINDS = new Set<WorkspaceEntityKind>(['person', 'project', 'org', 'term'])

export function applyWorkspaceToolCall(
	workspace: WorkspaceDocument,
	call: LlmToolCall,
): { focusId?: string; entity?: WorkspaceEntity; replacedNames?: string[] } {
	const args = call.arguments
	if (!Array.isArray(workspace.entities)) workspace.entities = []

	if (call.name === 'upsert_entity') {
		const name = typeof args.name === 'string' ? args.name.trim() : ''
		if (!name) return {}

		const explicitId = typeof args.entityId === 'string' ? args.entityId.trim() : ''
		const previousNames = Array.isArray(args.previousNames)
			? args.previousNames.map((v) => String(v).trim()).filter(Boolean)
			: []
		const incomingAliases = Array.isArray(args.aliases)
			? args.aliases.map((v) => String(v).trim()).filter(Boolean)
			: []
		const mergeFromIds = Array.isArray(args.mergeFromIds)
			? args.mergeFromIds.map((v) => String(v).trim()).filter(Boolean)
			: []

		const lowerName = name.toLowerCase()
		const lowerPrev = new Set(previousNames.map((n) => n.toLowerCase()))

		let existing =
			(explicitId ? workspace.entities.find((e) => e.id === explicitId) : undefined) ??
			workspace.entities.find(
				(e) =>
					e.name.toLowerCase() === lowerName ||
					lowerPrev.has(e.name.toLowerCase()) ||
					e.aliases.some((a) => a.toLowerCase() === lowerName || lowerPrev.has(a.toLowerCase())),
			)

		const mergedNames: string[] = [...previousNames]
		const mergedAliases: string[] = [...incomingAliases]
		let inheritedSpeaker: string | undefined
		let inheritedRelation: string | undefined

		if (existing && existing.name.toLowerCase() !== lowerName) {
			mergedNames.push(existing.name)
			mergedAliases.push(existing.name)
		}

		if (mergeFromIds.length > 0) {
			const toMerge = workspace.entities.filter(
				(e) => mergeFromIds.includes(e.id) && e.id !== existing?.id,
			)
			for (const src of toMerge) {
				if (src.name.toLowerCase() !== lowerName) {
					mergedNames.push(src.name)
					mergedAliases.push(src.name)
				}
				mergedAliases.push(...src.aliases)
				if (!inheritedSpeaker && src.speakerLabel) inheritedSpeaker = src.speakerLabel
				if (!inheritedRelation && src.relation) inheritedRelation = src.relation
			}
			const mergeSet = new Set(toMerge.map((e) => e.id))
			workspace.entities = workspace.entities.filter((e) => !mergeSet.has(e.id))
		}

		const rawKind = typeof args.kind === 'string' ? (args.kind as WorkspaceEntityKind) : undefined
		const kind: WorkspaceEntityKind =
			rawKind && VALID_ENTITY_KINDS.has(rawKind) ? rawKind : (existing?.kind ?? 'person')
		const speakerLabel =
			typeof args.speakerLabel === 'string'
				? args.speakerLabel.trim() || undefined
				: (existing?.speakerLabel ?? inheritedSpeaker)
		const relation =
			typeof args.relation === 'string'
				? args.relation.trim() || undefined
				: (existing?.relation ?? inheritedRelation)

		const allAliases = [
			...new Set(
				[...(existing?.aliases ?? []), ...mergedAliases, ...previousNames]
					.map((a) => a.trim())
					.filter((a) => a && a.toLowerCase() !== lowerName),
			),
		]

		if (existing) {
			existing.name = name
			existing.kind = kind
			existing.aliases = allAliases
			existing.speakerLabel = speakerLabel
			existing.relation = relation
		} else {
			let nextNum = workspace.entities.length + 1
			let nextId = explicitId || `ent-${String(nextNum).padStart(2, '0')}`
			while (workspace.entities.some((e) => e.id === nextId)) {
				nextNum += 1
				nextId = `ent-${String(nextNum).padStart(2, '0')}`
			}
			existing = {
				id: nextId,
				name,
				kind,
				aliases: allAliases,
				speakerLabel,
				relation,
			}
			workspace.entities.push(existing)
		}

		const replacedNames = [
			...new Set(
				mergedNames.map((n) => n.trim()).filter((n) => n && n.toLowerCase() !== lowerName),
			),
		]
		workspace.revision += 1
		return { focusId: existing.id, entity: existing, replacedNames }
	}

	if (call.name === 'remove_entity') {
		const targetId = typeof args.entityId === 'string' ? args.entityId.trim() : ''
		if (!targetId) return {}
		const before = workspace.entities.length
		workspace.entities = workspace.entities.filter((e) => e.id !== targetId)
		if (workspace.entities.length !== before) workspace.revision += 1
		return { focusId: 'entities' }
	}

	if (call.name === 'append_timeline_node') {
		const nodeId =
			typeof args.nodeId === 'string' ? args.nodeId : `node-${workspace.timelineNodes.length + 1}`
		const time = typeof args.time === 'string' ? args.time : '00:00'
		const title = typeof args.title === 'string' ? args.title : '讨论节点'
		const existing = workspace.timelineNodes.find((n) => n.id === nodeId)
		if (existing) {
			existing.time = time
			existing.title = title
		} else {
			workspace.timelineNodes.push({ id: nodeId, time, title, blocks: [] })
		}
		workspace.revision += 1
		return { focusId: nodeId }
	}

	if (call.name === 'add_block') {
		const nodeId = typeof args.nodeId === 'string' ? args.nodeId : 'node-01'
		let node: TimelineNode | undefined = workspace.timelineNodes.find((n) => n.id === nodeId)
		if (!node) {
			node = { id: nodeId, time: '00:00', title: '会议进展', blocks: [] }
			workspace.timelineNodes.push(node)
		}
		const blockId =
			typeof args.blockId === 'string' && args.blockId
				? args.blockId
				: `b-${nodeId}-${node.blocks.length + 1}`
		const anchors = Array.isArray(args.anchors) ? args.anchors.map(String) : []
		const bType = typeof args.type === 'string' ? args.type : 'markdown'
		let block: WorkspaceBlock

		if (bType === 'list') {
			const rawItems = Array.isArray(args.items) ? args.items : []
			block = {
				id: blockId,
				type: 'list',
				style: args.style === 'ordered' || args.style === 'checklist' ? args.style : 'bullet',
				items: rawItems.map((it) =>
					typeof it === 'object' && it !== null
						? {
								text: String((it as { text?: unknown }).text ?? ''),
								checked: Boolean((it as { checked?: unknown }).checked),
							}
						: { text: String(it) },
				),
				anchors,
				revision: 1,
			}
		} else if (bType === 'diagram') {
			block = {
				id: blockId,
				type: 'diagram',
				caption: typeof args.caption === 'string' ? args.caption : '流程示意',
				code: typeof args.code === 'string' ? args.code : '',
				steps: Array.isArray(args.steps) ? args.steps.map(String) : [],
				anchors,
				revision: 1,
			}
		} else if (bType === 'wireframe') {
			block = {
				id: blockId,
				type: 'wireframe',
				title: typeof args.title === 'string' ? args.title : '界面草图',
				layout:
					typeof args.layout === 'object' && args.layout !== null
						? (args.layout as Record<string, unknown>)
						: {},
				anchors,
				revision: 1,
			}
		} else {
			block = {
				id: blockId,
				type: 'markdown',
				content: typeof args.content === 'string' ? args.content : '',
				anchors,
				revision: 1,
			}
		}

		const idx = node.blocks.findIndex((b) => b.id === blockId)
		if (idx >= 0) {
			node.blocks[idx] = { ...block, revision: (node.blocks[idx]?.revision ?? 1) + 1 }
		} else {
			node.blocks.push(block)
		}
		workspace.revision += 1
		return { focusId: blockId }
	}

	if (call.name === 'update_block') {
		const targetId = typeof args.blockId === 'string' ? args.blockId : ''
		let updatedAny = false
		for (const node of workspace.timelineNodes) {
			node.blocks = node.blocks.map((block) => {
				if (block.id !== targetId) return block
				updatedAny = true
				const nextRev = block.revision + 1
				const incomingAnchors = Array.isArray(args.anchors) ? args.anchors.map(String) : null
				const isAppendOnly =
					typeof args.content !== 'string' &&
					!Array.isArray(args.items) &&
					typeof args.appendText === 'string'
				const nextAnchors = incomingAnchors
					? isAppendOnly
						? [...new Set([...block.anchors, ...incomingAnchors])].slice(-24)
						: incomingAnchors
					: block.anchors
				if (block.type === 'markdown') {
					const nextContent =
						typeof args.content === 'string'
							? args.content
							: typeof args.appendText === 'string'
								? `${block.content}\n${args.appendText}`.trim()
								: block.content
					return { ...block, content: nextContent, anchors: nextAnchors, revision: nextRev }
				}
				if (block.type === 'list') {
					const nextItems = Array.isArray(args.items)
						? args.items.map((it) => ({ text: String(it) }))
						: typeof args.appendText === 'string'
							? [...block.items, { text: args.appendText }]
							: block.items
					return { ...block, items: nextItems, anchors: nextAnchors, revision: nextRev }
				}
				if (block.type === 'diagram') {
					return {
						...block,
						caption: typeof args.caption === 'string' ? args.caption : block.caption,
						steps: Array.isArray(args.steps) ? args.steps.map(String) : block.steps,
						anchors: nextAnchors,
						revision: nextRev,
					}
				}
				return { ...block, anchors: nextAnchors, revision: nextRev }
			})
		}
		if (!updatedAny && typeof args.appendText === 'string') {
			if (workspace.timelineNodes.length === 0) {
				workspace.timelineNodes.push({
					id: 'node-01',
					time: '00:00',
					title: '批注补充',
					blocks: [],
				})
			}
			workspace.timelineNodes[0]?.blocks.push({
				id: targetId || `b-note-${Date.now().toString(36)}`,
				type: 'markdown',
				content: args.appendText,
				anchors: [],
				revision: 1,
			})
		}
		workspace.revision += 1
		return { focusId: targetId }
	}

	if (call.name === 'remove_block') {
		const targetId = typeof args.blockId === 'string' ? args.blockId : ''
		for (const node of workspace.timelineNodes) {
			node.blocks = node.blocks.filter((b) => b.id !== targetId)
		}
		workspace.revision += 1
		return {}
	}

	if (call.name === 'update_executive_summary') {
		if (typeof args.overview === 'string' && args.overview.trim()) {
			workspace.executiveSummary.overview = args.overview.trim()
		}
		if (Array.isArray(args.decisions)) {
			workspace.executiveSummary.decisions = args.decisions.map(String).filter(Boolean)
		}
		if (typeof args.addDecision === 'string' && args.addDecision.trim()) {
			const dec = args.addDecision.trim()
			if (!workspace.executiveSummary.decisions.includes(dec)) {
				workspace.executiveSummary.decisions.push(dec)
			}
		}
		const removedIds: string[] = []
		if (typeof args.removeActionId === 'string' && args.removeActionId.trim()) {
			const removeId = args.removeActionId.trim()
			removedIds.push(removeId)
			workspace.executiveSummary.actions = workspace.executiveSummary.actions.filter(
				(a) => a.id !== removeId,
			)
		}
		if (typeof args.addAction === 'object' && args.addAction !== null) {
			const actObj = args.addAction as { text?: unknown; owner?: unknown }
			const text = typeof actObj.text === 'string' ? actObj.text.trim() : ''
			const owner = typeof actObj.owner === 'string' ? actObj.owner.trim() || undefined : undefined
			if (text) {
				const normText = normalizeActionComparisonKey(text)
				const existingIdx = workspace.executiveSummary.actions.findIndex((a) => {
					const normExisting = normalizeActionComparisonKey(a.text)
					if (!normExisting || !normText) return a.text === text
					if (normExisting === normText) return true
					const sameOwner =
						!a.owner || !owner || a.owner.trim().toLowerCase() === owner.toLowerCase()
					if (!sameOwner) return false
					const minLen = Math.min(normExisting.length, normText.length)
					return (
						minLen >= 10 && (normExisting.includes(normText) || normText.includes(normExisting))
					)
				})
				if (existingIdx >= 0) {
					const existing = workspace.executiveSummary.actions[existingIdx]!
					if (!existing.done && text.length > existing.text.length) {
						workspace.executiveSummary.actions[existingIdx] = {
							...existing,
							text,
							...(owner && !existing.owner ? { owner } : {}),
						}
					}
				} else {
					workspace.executiveSummary.actions.push({
						id: nextActionId(workspace.executiveSummary.actions, removedIds),
						text,
						owner,
						done: false,
					})
				}
			}
		}
		workspace.executiveSummary.actions = dedupeActionIds(workspace.executiveSummary.actions)
		workspace.revision += 1
		return { focusId: 'summary' }
	}

	return {}
}

function normalizeActionComparisonKey(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g, '')
}

export function applyPostMeetingNotesToolCall(
	notes: PostMeetingNotes,
	workspace: WorkspaceDocument,
	args: Record<string, unknown>,
): { changed: boolean; workspaceChanged: boolean } {
	let changed = false
	let workspaceChanged = false

	if (typeof args.overview === 'string' && args.overview.trim()) {
		const nextOverview = args.overview.trim()
		if (nextOverview !== notes.overview) {
			notes.overview = nextOverview
			changed = true
		}
		if (nextOverview !== workspace.executiveSummary.overview) {
			workspace.executiveSummary.overview = nextOverview
			workspaceChanged = true
		}
	}

	if (Array.isArray(args.decisions)) {
		const nextDecisions = args.decisions.map((d) => String(d ?? '').trim()).filter(Boolean)
		notes.decisions = nextDecisions
		workspace.executiveSummary.decisions = [...nextDecisions]
		changed = true
		workspaceChanged = true
	}
	if (typeof args.removeDecision === 'string' && args.removeDecision.trim()) {
		const targetNorm = normalizeActionComparisonKey(args.removeDecision)
		const before = notes.decisions.length
		notes.decisions = notes.decisions.filter((d) => {
			const norm = normalizeActionComparisonKey(d)
			return norm !== targetNorm && (!targetNorm || !norm.includes(targetNorm))
		})
		if (notes.decisions.length !== before) {
			workspace.executiveSummary.decisions = [...notes.decisions]
			changed = true
			workspaceChanged = true
		}
	}
	if (typeof args.addDecision === 'string' && args.addDecision.trim()) {
		const dec = args.addDecision.trim()
		const decNorm = normalizeActionComparisonKey(dec)
		if (!notes.decisions.some((d) => normalizeActionComparisonKey(d) === decNorm)) {
			notes.decisions.push(dec)
			workspace.executiveSummary.decisions = [...notes.decisions]
			changed = true
			workspaceChanged = true
		}
	}

	const removedIds: string[] = []
	if (Array.isArray(args.actions)) {
		const existingById = new Map(notes.actions.map((a) => [a.id, a] as const))
		const nextActions: ActionItem[] = []
		for (const raw of args.actions) {
			if (typeof raw !== 'object' || raw === null) continue
			const obj = raw as {
				id?: unknown
				text?: unknown
				owner?: unknown
				done?: unknown
				dismissed?: unknown
			}
			const text = typeof obj.text === 'string' ? obj.text.trim() : ''
			if (!text) continue
			const rawId = typeof obj.id === 'string' ? obj.id.trim() : ''
			const prev = rawId ? existingById.get(rawId) : undefined
			const owner = typeof obj.owner === 'string' ? obj.owner.trim() || undefined : prev?.owner
			const done = typeof obj.done === 'boolean' ? obj.done : (prev?.done ?? false)
			const dismissed = typeof obj.dismissed === 'boolean' ? obj.dismissed : prev?.dismissed
			nextActions.push({
				id: rawId || nextActionId(nextActions),
				text,
				...(owner ? { owner } : {}),
				done,
				...(dismissed ? { dismissed: true } : {}),
			})
		}
		notes.actions = dedupeActionIds(nextActions)
		workspace.executiveSummary.actions = structuredClone(notes.actions)
		changed = true
		workspaceChanged = true
	}

	if (typeof args.removeActionId === 'string' && args.removeActionId.trim()) {
		const removeId = args.removeActionId.trim()
		removedIds.push(removeId)
		const before = notes.actions.length
		notes.actions = notes.actions.filter((a) => a.id !== removeId)
		if (notes.actions.length !== before) {
			workspace.executiveSummary.actions = structuredClone(notes.actions)
			changed = true
			workspaceChanged = true
		}
	}

	if (typeof args.updateAction === 'object' && args.updateAction !== null) {
		const upd = args.updateAction as {
			id?: unknown
			text?: unknown
			owner?: unknown
			done?: unknown
			dismissed?: unknown
		}
		const targetId = typeof upd.id === 'string' ? upd.id.trim() : ''
		const idx = targetId ? notes.actions.findIndex((a) => a.id === targetId) : -1
		if (idx >= 0) {
			const cur = notes.actions[idx]!
			const next: ActionItem = {
				...cur,
				...(typeof upd.text === 'string' && upd.text.trim() ? { text: upd.text.trim() } : {}),
				...(typeof upd.owner === 'string' ? { owner: upd.owner.trim() || undefined } : {}),
				...(typeof upd.done === 'boolean' ? { done: upd.done } : {}),
				...(typeof upd.dismissed === 'boolean' ? { dismissed: upd.dismissed } : {}),
			}
			notes.actions[idx] = next
			workspace.executiveSummary.actions = structuredClone(notes.actions)
			changed = true
			workspaceChanged = true
		}
	}

	if (typeof args.addAction === 'object' && args.addAction !== null) {
		const actObj = args.addAction as { text?: unknown; owner?: unknown }
		const text = typeof actObj.text === 'string' ? actObj.text.trim() : ''
		const owner = typeof actObj.owner === 'string' ? actObj.owner.trim() || undefined : undefined
		if (text) {
			const normText = normalizeActionComparisonKey(text)
			const existingIdx = notes.actions.findIndex((a) => {
				const normExisting = normalizeActionComparisonKey(a.text)
				if (!normExisting || !normText) return a.text === text
				if (normExisting === normText) return true
				const sameOwner = !a.owner || !owner || a.owner.trim().toLowerCase() === owner.toLowerCase()
				if (!sameOwner) return false
				const minLen = Math.min(normExisting.length, normText.length)
				return minLen >= 10 && (normExisting.includes(normText) || normText.includes(normExisting))
			})
			if (existingIdx >= 0) {
				const existing = notes.actions[existingIdx]!
				if (!existing.done && text.length > existing.text.length) {
					notes.actions[existingIdx] = {
						...existing,
						text,
						...(owner && !existing.owner ? { owner } : {}),
					}
					workspace.executiveSummary.actions = structuredClone(notes.actions)
					changed = true
					workspaceChanged = true
				}
			} else {
				notes.actions.push({
					id: nextActionId(notes.actions, removedIds),
					text,
					...(owner ? { owner } : {}),
					done: false,
				})
				notes.actions = dedupeActionIds(notes.actions)
				workspace.executiveSummary.actions = structuredClone(notes.actions)
				changed = true
				workspaceChanged = true
			}
		}
	}

	if (Array.isArray(args.risks)) {
		notes.risks = args.risks.map((r) => String(r ?? '').trim()).filter(Boolean)
		changed = true
	}
	if (typeof args.removeRisk === 'string' && args.removeRisk.trim()) {
		const targetNorm = normalizeActionComparisonKey(args.removeRisk)
		const before = notes.risks.length
		notes.risks = notes.risks.filter((r) => {
			const norm = normalizeActionComparisonKey(r)
			return norm !== targetNorm && (!targetNorm || !norm.includes(targetNorm))
		})
		if (notes.risks.length !== before) changed = true
	}
	if (typeof args.addRisk === 'string' && args.addRisk.trim()) {
		const risk = args.addRisk.trim()
		const riskNorm = normalizeActionComparisonKey(risk)
		if (!notes.risks.some((r) => normalizeActionComparisonKey(r) === riskNorm)) {
			notes.risks.push(risk)
			changed = true
		}
	}

	if (workspaceChanged) {
		workspace.revision += 1
	}
	return { changed, workspaceChanged }
}

export function nextActionId(
	actions: readonly ActionItem[],
	excludeIds: readonly string[] = [],
): string {
	const used = new Set<string>([...actions.map((a) => a.id), ...excludeIds])
	let maxNum = 0
	for (const id of used) {
		const m = /^act-(\d+)$/.exec(id)
		if (m) maxNum = Math.max(maxNum, Number(m[1]))
	}
	let next = maxNum + 1
	while (used.has(`act-${next}`)) next += 1
	return `act-${next}`
}

export function dedupeActionIds(actions: readonly ActionItem[]): ActionItem[] {
	const seen = new Set<string>()
	const out: ActionItem[] = []
	for (const action of actions) {
		const rawId = typeof action.id === 'string' ? action.id.trim() : ''
		if (rawId && !seen.has(rawId)) {
			seen.add(rawId)
			out.push(action)
		} else {
			const freshId = nextActionId(out)
			seen.add(freshId)
			out.push({ ...action, id: freshId })
		}
	}
	return out
}

export function reconcileSynthesizedActions(
	candidates: ReadonlyArray<{
		id?: string
		text: string
		owner?: string
		done: boolean
		dismissed?: boolean
	}>,
	existingNotesActions: readonly ActionItem[],
	existingWorkspaceActions: readonly ActionItem[],
	preferWorkspacePrior = false,
): ActionItem[] {
	const priorById = new Map<string, ActionItem>()
	const priorByNorm = new Map<string, ActionItem>()
	const normKey = (text: string, owner?: string) =>
		`${text.trim().toLowerCase()}::${(owner ?? '').trim().toLowerCase()}`
	const priorSources = preferWorkspacePrior
		? [...existingWorkspaceActions, ...existingNotesActions]
		: [...existingNotesActions, ...existingWorkspaceActions]
	for (const item of priorSources) {
		if (!item.id) continue
		if (!priorById.has(item.id)) priorById.set(item.id, item)
		const k = normKey(item.text, item.owner)
		if (!priorByNorm.has(k)) priorByNorm.set(k, item)
	}
	const usedIds = new Set<string>()
	const provisional = candidates.map((item) => {
		const k = normKey(item.text, item.owner)
		const prior = (item.id ? priorById.get(item.id) : undefined) ?? priorByNorm.get(k)
		let chosenId = prior?.id || item.id
		if (chosenId && !usedIds.has(chosenId)) {
			usedIds.add(chosenId)
		} else {
			chosenId = undefined
		}
		const dismissed = prior ? Boolean(prior.dismissed) : Boolean(item.dismissed)
		return {
			id: chosenId,
			text: item.text,
			...(item.owner ? { owner: item.owner } : {}),
			done: dismissed ? false : prior ? prior.done : item.done,
			...(dismissed ? { dismissed: true } : {}),
		}
	})
	let seq = 1
	return provisional.map((item) => {
		if (item.id) {
			return { ...item, id: item.id }
		}
		let nextId = `act-${seq}`
		while (usedIds.has(nextId) || priorById.has(nextId)) {
			seq += 1
			nextId = `act-${seq}`
		}
		seq += 1
		usedIds.add(nextId)
		return {
			id: nextId,
			text: item.text,
			...(item.owner ? { owner: item.owner } : {}),
			done: item.done,
			...(item.dismissed ? { dismissed: true } : {}),
		}
	})
}

export const DEFAULT_ROSO_PERIODIC_MS = 60_000
export const DEFAULT_ROSO_FIRST_DELAY_MS = 20_000

export function createDefaultRosoProgress(): RosoProgressState {
	return {
		lastProcessedTurnSeq: 0,
		incrementalRunsSinceConsolidation: 0,
		turnsSinceConsolidation: 0,
		charsSinceConsolidation: 0,
		annotationsSinceConsolidation: 0,
	}
}

export function normalizeRosoProgress(raw?: Partial<RosoProgressState>): RosoProgressState {
	return {
		...(typeof raw?.lastProcessedTurnId === 'string' && raw.lastProcessedTurnId
			? { lastProcessedTurnId: raw.lastProcessedTurnId }
			: {}),
		lastProcessedTurnSeq:
			typeof raw?.lastProcessedTurnSeq === 'number' && raw.lastProcessedTurnSeq >= 0
				? raw.lastProcessedTurnSeq
				: 0,
		incrementalRunsSinceConsolidation:
			typeof raw?.incrementalRunsSinceConsolidation === 'number' &&
			raw.incrementalRunsSinceConsolidation >= 0
				? raw.incrementalRunsSinceConsolidation
				: 0,
		turnsSinceConsolidation:
			typeof raw?.turnsSinceConsolidation === 'number' && raw.turnsSinceConsolidation >= 0
				? raw.turnsSinceConsolidation
				: 0,
		charsSinceConsolidation:
			typeof raw?.charsSinceConsolidation === 'number' && raw.charsSinceConsolidation >= 0
				? raw.charsSinceConsolidation
				: 0,
		annotationsSinceConsolidation:
			typeof raw?.annotationsSinceConsolidation === 'number' &&
			raw.annotationsSinceConsolidation >= 0
				? raw.annotationsSinceConsolidation
				: 0,
		...(Array.isArray(raw?.dirtyTurnIds) && raw.dirtyTurnIds.length > 0
			? {
					dirtyTurnIds: raw.dirtyTurnIds.filter(
						(id): id is string => typeof id === 'string' && id.length > 0,
					),
				}
			: {}),
		...(typeof raw?.lastRunAt === 'string' && raw.lastRunAt ? { lastRunAt: raw.lastRunAt } : {}),
		...(typeof raw?.lastConsolidatedAt === 'string' && raw.lastConsolidatedAt
			? { lastConsolidatedAt: raw.lastConsolidatedAt }
			: {}),
		...(raw?.notesStale ? { notesStale: true } : {}),
	}
}

export function shouldConsolidateRoso(
	progress: RosoProgressState,
	options?: { force?: boolean },
): boolean {
	if (options?.force) return true
	return (
		progress.incrementalRunsSinceConsolidation >= 5 ||
		progress.turnsSinceConsolidation >= 25 ||
		progress.charsSinceConsolidation >= 5000 ||
		progress.annotationsSinceConsolidation >= 2
	)
}

function summarizeBlockPreview(block: WorkspaceBlock): string {
	if (block.type === 'markdown') return block.content.replace(/\s+/g, ' ').trim().slice(0, 60)
	if (block.type === 'list') {
		return block.items
			.map((i) => i.text)
			.slice(0, 2)
			.join(' / ')
			.slice(0, 60)
	}
	if (block.type === 'diagram') {
		return `${block.caption}: ${block.steps.join(' -> ')}`.slice(0, 60)
	}
	return block.title.slice(0, 60)
}

export function buildWorkspaceOutline(workspace: WorkspaceDocument): Record<string, unknown> {
	return {
		revision: workspace.revision,
		executiveSummary: workspace.executiveSummary,
		entities: workspace.entities.map((e) => ({
			id: e.id,
			name: e.name,
			kind: e.kind,
			...(e.speakerLabel ? { speakerLabel: e.speakerLabel } : {}),
			...(e.relation ? { relation: e.relation } : {}),
		})),
		timelineNodes: workspace.timelineNodes.map((n) => ({
			id: n.id,
			time: n.time,
			title: n.title,
			blocks: n.blocks.map((b) => ({
				id: b.id,
				type: b.type,
				preview: summarizeBlockPreview(b),
			})),
		})),
	}
}

export function selectDeltaTurnsForPrompt(
	turns: readonly TranscriptTurn[],
	progress: RosoProgressState,
	overlap = 2,
	maxDelta = 30,
): {
	promptText: string
	processedThroughTurn: TranscriptTurn | null
	processedThroughSeq: number
	deltaCount: number
	deltaChars: number
	unrefinedCount: number
	sentDirtyTurnIds: string[]
} {
	if (turns.length === 0) {
		return {
			promptText: '(no committed turns yet)',
			processedThroughTurn: null,
			processedThroughSeq: progress.lastProcessedTurnSeq,
			deltaCount: 0,
			deltaChars: 0,
			unrefinedCount: 0,
			sentDirtyTurnIds: [],
		}
	}

	let startIdx = Math.min(turns.length, Math.max(0, progress.lastProcessedTurnSeq))
	if (progress.lastProcessedTurnId) {
		const idxById = turns.findIndex((t) => t.id === progress.lastProcessedTurnId)
		if (idxById >= 0) startIdx = idxById + 1
	}

	const overlapTurns = turns.slice(Math.max(0, startIdx - overlap), startIdx)
	const rawDelta = turns.slice(startIdx)
	const deltaTurns = rawDelta.slice(0, maxDelta)
	const deltaIds = new Set(deltaTurns.map((t) => t.id))

	const lines: string[] = []
	const sentDirtyTurnIds: string[] = []

	if (progress.dirtyTurnIds && progress.dirtyTurnIds.length > 0) {
		const dirtySet = new Set(progress.dirtyTurnIds)
		const dirtyTurns = turns.filter((t) => dirtySet.has(t.id) && !deltaIds.has(t.id)).slice(0, 12)
		if (dirtyTurns.length > 0) {
			lines.push('--- revised earlier turns ---')
			for (const t of dirtyTurns) {
				lines.push(formatTurnLineForPrompt(t, 'revised | '))
				sentDirtyTurnIds.push(t.id)
			}
		}
		for (const id of progress.dirtyTurnIds) {
			if (deltaIds.has(id)) sentDirtyTurnIds.push(id)
		}
	}

	if (overlapTurns.length > 0) {
		lines.push('--- prior context (overlap, already processed) ---')
		for (const t of overlapTurns) {
			lines.push(formatTurnLineForPrompt(t, 'context | '))
		}
	}

	if (deltaTurns.length > 0) {
		lines.push(
			rawDelta.length > deltaTurns.length
				? `--- delta turns (${deltaTurns.length} of ${rawDelta.length} pending) ---`
				: '--- delta turns ---',
		)
		for (const t of deltaTurns) {
			lines.push(formatTurnLineForPrompt(t, ''))
		}
	} else {
		lines.push('(no new turns since last cursor)')
	}

	const lastTurn = deltaTurns[deltaTurns.length - 1] ?? turns[startIdx - 1] ?? null
	const processedThroughSeq = deltaTurns.length > 0 ? startIdx + deltaTurns.length : startIdx
	const deltaChars = deltaTurns.reduce((sum, t) => sum + t.text.length, 0)
	const unrefinedCount = 0

	return {
		promptText: lines.join('\n'),
		processedThroughTurn: lastTurn,
		processedThroughSeq,
		deltaCount: deltaTurns.length,
		deltaChars,
		unrefinedCount,
		sentDirtyTurnIds,
	}
}

function isDecision2ParalinguisticsModel(model?: string): boolean {
	return Boolean(model?.toLowerCase().includes('decision'))
}

function formatTurnSignalMeta(turn: TranscriptTurn): string {
	const parts: string[] = []
	if (turn.overlap) parts.push('overlap')
	const p = turn.paralinguistics
	if (p) {
		const isD2 = isDecision2ParalinguisticsModel(p.model)
		const conflictTh = isD2 ? 0.48 : 0.55
		const urgencyTh = isD2 ? 0.48 : 0.6
		const pct = Math.round(p.emotionConfidence * 100)
		if (p.emotion !== 'calm' || p.conflictScore >= conflictTh) {
			parts.push(`tone=${p.emotion}(${pct}%)`)
		}
		if (p.conflictScore >= conflictTh) {
			parts.push(`conflict=${p.conflictScore.toFixed(2)}`)
		}
		if ((p.hesitationScore ?? 0) >= 0.6) {
			parts.push(`hesitant=${(p.hesitationScore ?? 0).toFixed(2)}`)
		}
		if ((p.urgencyScore ?? 0) >= urgencyTh) {
			parts.push(`urgent=${(p.urgencyScore ?? 0).toFixed(2)}`)
		}
	}
	return parts.length > 0 ? ` | ${parts.join(' ')}` : ''
}

export function formatTurnLineForPrompt(turn: TranscriptTurn, prefix = ''): string {
	return `[${prefix}${turn.id} | ${turn.at} | ${turn.speaker}${formatTurnSignalMeta(turn)}] ${turn.text}`
}

export function formatMsClock(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000))
	const mins = Math.floor(totalSec / 60)
	const secs = totalSec % 60
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function compactTurnsForPrompt(turns: readonly TranscriptTurn[], maxRecent = 80): string {
	if (turns.length === 0) return '(no committed turns yet)'
	if (turns.length <= 120) {
		return turns.map((t) => formatTurnLineForPrompt(t)).join('\n')
	}

	const splitIdx = Math.max(0, turns.length - maxRecent)
	const older = turns.slice(0, splitIdx)
	const recent = turns.slice(splitIdx)

	const bucketSize = 20
	const digestLines: string[] = []
	for (let i = 0; i < older.length; i += bucketSize) {
		const slice = older.slice(i, i + bucketSize)
		const first = slice[0]
		const last = slice[slice.length - 1]
		const sample = slice
			.map((t) => `${t.speaker}:${t.text.slice(0, 28)}`)
			.slice(0, 4)
			.join(' / ')
		digestLines.push(
			`[compacted ${first?.at ?? '00:00'}..${last?.at ?? '00:00'} (${slice.length} turns)] ${sample}`,
		)
	}

	const recentLines = recent.map((t) => formatTurnLineForPrompt(t))
	return [...digestLines, '--- recent verbatim turns ---', ...recentLines].join('\n')
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
	const cleaned = raw
		.trim()
		.replace(/^```(?:json)?\s*/i, '')
		.replace(/\s*```$/i, '')
		.trim()
	try {
		return JSON.parse(cleaned) as Record<string, unknown>
	} catch {
		const start = cleaned.indexOf('{')
		const end = cleaned.lastIndexOf('}')
		if (start >= 0 && end > start) {
			try {
				return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
			} catch {
				return null
			}
		}
		return null
	}
}

export interface CrossTrackEchoCandidate {
	text: string
	startMs: number
	endMs: number
}

function normalizeEchoText(raw: string): string {
	return raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

function charBigrams(norm: string): string[] {
	const out: string[] = []
	for (let i = 0; i < norm.length - 1; i++) {
		out.push(norm.slice(i, i + 2))
	}
	return out
}

function matchesRemoteCandidate(micNorm: string, remNorm: string): boolean {
	if (micNorm === remNorm) return true
	const isPureAscii = /^[\x20-\x7f]+$/.test(micNorm)
	const minContainmentLen = isPureAscii ? 10 : 4
	if (micNorm.length >= minContainmentLen && remNorm.includes(micNorm)) return true
	if (
		remNorm.length >= minContainmentLen &&
		micNorm.includes(remNorm) &&
		remNorm.length / micNorm.length >= 0.75
	) {
		return true
	}
	if (micNorm.length < 4 || remNorm.length < 4) return false

	const remCounts = new Map<string, number>()
	for (const bg of charBigrams(remNorm)) {
		remCounts.set(bg, (remCounts.get(bg) ?? 0) + 1)
	}
	const micBigrams = charBigrams(micNorm)
	let hits = 0
	for (const bg of micBigrams) {
		const left = remCounts.get(bg) ?? 0
		if (left > 0) {
			hits += 1
			remCounts.set(bg, left - 1)
		}
	}
	return hits / micBigrams.length >= 0.72
}

export function isCrossTrackEcho(
	micText: string,
	micStartMs: number,
	micEndMs: number,
	recentRemoteTurns: readonly CrossTrackEchoCandidate[],
	remoteInterim?: { text: string; updatedAtMs: number; nowMs: number } | null,
): boolean {
	const micNorm = normalizeEchoText(micText)
	const isPureAscii = /^[\x20-\x7f]+$/.test(micNorm)
	const minEchoLen = isPureAscii ? 8 : 4
	if (micNorm.length < minEchoLen) return false

	const windowStart = micStartMs - 2500
	const windowEnd = micEndMs + 1500
	const candidates: string[] = []
	const overlappingNorms: string[] = []

	for (const turn of recentRemoteTurns) {
		if (turn.endMs >= windowStart && turn.startMs <= windowEnd) {
			const norm = normalizeEchoText(turn.text)
			if (norm.length >= 2) {
				candidates.push(norm)
				overlappingNorms.push(norm)
			}
		}
	}
	if (overlappingNorms.length >= 2) {
		candidates.push(overlappingNorms.slice(-2).join(''))
	}
	if (remoteInterim && remoteInterim.nowMs - remoteInterim.updatedAtMs <= 3000) {
		const interimNorm = normalizeEchoText(remoteInterim.text)
		if (interimNorm.length >= 2) {
			candidates.push(interimNorm)
			if (overlappingNorms.length >= 1) {
				candidates.push(`${overlappingNorms[overlappingNorms.length - 1]}${interimNorm}`)
			}
		}
	}

	return candidates.some((cand) => matchesRemoteCandidate(micNorm, cand))
}
