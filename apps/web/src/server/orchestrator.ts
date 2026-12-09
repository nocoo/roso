import { existsSync, statSync } from 'node:fs'
import WebSocket from 'ws'
import { getSceneTemplate } from '../shared/sceneTemplates.ts'
import type {
	ActionItem,
	AiTelemetryEntry,
	AudioTrack,
	LiveWsEvent,
	MeetingChapter,
	MeetingDetail,
	PostMeetingNotes,
	ReasoningEffort,
	TimelineNode,
	TranscriptTurn,
	TranslationSettings,
	UserAnnotation,
	WorkspaceBlock,
	WorkspaceDocument,
	WorkspaceEntity,
	WorkspaceEntityKind,
} from '../shared/types.ts'
import type {
	FastTranscribedPhrase,
	LlmProvider,
	LlmToolCall,
	LlmToolDefinition,
	SttProvider,
	SttStreamSession,
	SttTranscriptEvent,
} from './providers.ts'
import type { WorkspaceVault } from './vault.ts'
import { computePcmRmsLevel, IncrementalWavWriter, readWavDurationMs } from './wavWriter.ts'

export const WORKSPACE_SYSTEM_PROMPT = [
	'You are Rosō, a single-writer meeting workspace intelligence engine.',
	'Maintain an accurate, structured, time-anchored WorkspaceDocument from dual-track meeting transcripts and user selection annotations.',
	'Rules:',
	'1. Never fabricate facts, owners, or decisions not grounded in the transcript or user annotations.',
	'2. Use concise Chinese by default while preserving English technical terms, identifiers, and proper nouns verbatim.',
	'3. Modify the workspace strictly through the provided tool calls; prefer updating existing nodes/blocks over duplicating content.',
	'4. Whenever transcripts mention people, speakers, projects, products, organizations, or key proper nouns, track and maintain them in workspace.entities via upsert_entity without duplicates.',
	'5. When enough discussion context emerges (especially when the meeting title is still a start-time default like YYYY-MM-DD HH:mm 会议 or no longer matches the actual discussion), call update_meeting_title with a concise, accurate title (6-24 characters).',
	'6. When an ANNOTATION_ID is provided in the user prompt, prioritize fulfilling that user instruction and finish by calling resolve_annotation.',
	'7. When a user annotates the names/entities section (renaming, linking a speaker like 远端-1, adding role/relation, or merging aliases), call upsert_entity with previousNames/mergeFromIds and propagate=true so transcripts, speaker labels, summary, and timeline blocks stay consistent, and also update affected blocks or action owners semantically if needed.',
].join('\n')

export const WORKSPACE_TOOLS: readonly LlmToolDefinition[] = [
	{
		name: 'append_timeline_node',
		description: 'Append or update a chronological topic node in the live workspace timeline.',
		parameters: {
			type: 'object',
			properties: {
				nodeId: { type: 'string', description: 'Stable node ID such as node-01' },
				time: { type: 'string', description: 'Time span label such as 00:00 - 00:05' },
				title: { type: 'string', description: 'Concise topic title' },
			},
			required: ['nodeId', 'time', 'title'],
		},
	},
	{
		name: 'add_block',
		description:
			'Add a structured content block (markdown, list, diagram, wireframe) under a timeline node.',
		parameters: {
			type: 'object',
			properties: {
				nodeId: { type: 'string' },
				blockId: { type: 'string' },
				type: { type: 'string', enum: ['markdown', 'list', 'diagram', 'wireframe'] },
				content: { type: 'string' },
				style: { type: 'string', enum: ['bullet', 'ordered', 'checklist'] },
				items: {
					type: 'array',
					items: { type: 'string' },
				},
				caption: { type: 'string' },
				code: { type: 'string' },
				steps: {
					type: 'array',
					items: { type: 'string' },
				},
				title: { type: 'string' },
				layout: { type: 'object' },
				anchors: {
					type: 'array',
					items: { type: 'string' },
				},
			},
			required: ['nodeId', 'type'],
		},
	},
	{
		name: 'update_block',
		description: 'Revise or append content on an existing workspace block by blockId.',
		parameters: {
			type: 'object',
			properties: {
				blockId: { type: 'string' },
				content: { type: 'string' },
				appendText: { type: 'string' },
				items: {
					type: 'array',
					items: { type: 'string' },
				},
				caption: { type: 'string' },
				steps: {
					type: 'array',
					items: { type: 'string' },
				},
				anchors: {
					type: 'array',
					items: { type: 'string' },
				},
			},
			required: ['blockId'],
		},
	},
	{
		name: 'remove_block',
		description: 'Remove an obsolete or duplicate block by blockId.',
		parameters: {
			type: 'object',
			properties: {
				blockId: { type: 'string' },
			},
			required: ['blockId'],
		},
	},
	{
		name: 'update_executive_summary',
		description: 'Update the top executive summary overview, decisions, or action items.',
		parameters: {
			type: 'object',
			properties: {
				overview: { type: 'string' },
				decisions: {
					type: 'array',
					items: { type: 'string' },
				},
				addDecision: { type: 'string' },
				addAction: {
					type: 'object',
					properties: {
						text: { type: 'string' },
						owner: { type: 'string' },
					},
					required: ['text'],
				},
			},
		},
	},
	{
		name: 'update_meeting_title',
		description:
			'Update the meeting title to a concise, accurate title reflecting the topics actually discussed.',
		parameters: {
			type: 'object',
			properties: {
				title: { type: 'string', description: 'Concise meeting title (6-24 characters)' },
			},
			required: ['title'],
		},
	},
	{
		name: 'upsert_entity',
		description:
			'Add, rename, merge, or associate a person, project, organization, or key term encountered in the meeting, and optionally propagate corrections across transcript, speaker labels, summary, and timeline.',
		parameters: {
			type: 'object',
			properties: {
				entityId: { type: 'string', description: 'Existing entity ID such as ent-01' },
				name: { type: 'string', description: 'Canonical display name' },
				kind: { type: 'string', enum: ['person', 'project', 'org', 'term'] },
				aliases: {
					type: 'array',
					items: { type: 'string' },
					description: 'Alternate spellings, nicknames, or misheard variants',
				},
				speakerLabel: {
					type: 'string',
					description: 'Linked transcript speaker label such as 远端-1, 远端-2, or 我',
				},
				relation: {
					type: 'string',
					description: 'Concise role, ownership, or association (e.g. 负责 OMTS)',
				},
				previousNames: {
					type: 'array',
					items: { type: 'string' },
					description: 'Old or misheard names to replace across meeting content',
				},
				mergeFromIds: {
					type: 'array',
					items: { type: 'string' },
					description: 'Duplicate entity IDs to merge into this canonical entity',
				},
				propagate: {
					type: 'boolean',
					description: 'Propagate name and speaker mapping across transcript, workspace, and notes',
				},
				addToGlossary: { type: 'boolean' },
			},
			required: ['name'],
		},
	},
	{
		name: 'remove_entity',
		description: 'Remove a false-positive or obsolete entity from workspace.entities.',
		parameters: {
			type: 'object',
			properties: {
				entityId: { type: 'string' },
			},
			required: ['entityId'],
		},
	},
	{
		name: 'correct_transcript_term',
		description:
			'Replace a misrecognized term across meeting transcript turns and optionally save to glossary.',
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
		description: 'Mark a user selection annotation as applied with a brief summary of changes.',
		parameters: {
			type: 'object',
			properties: {
				annotationId: { type: 'string' },
				summary: { type: 'string' },
			},
			required: ['annotationId', 'summary'],
		},
	},
]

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
		out = out.replace(new RegExp(escapeRegExp(wrong), 'gi'), cleanTarget)
	}
	return out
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

export function matchPhraseForTurn(
	turn: { startMs: number; endMs: number },
	phrases: readonly FastTranscribedPhrase[],
): FastTranscribedPhrase | null {
	let bestOverlap = 0
	let bestMatch: FastTranscribedPhrase | null = null
	let nearestGap = Number.POSITIVE_INFINITY
	let nearestPhrase: FastTranscribedPhrase | null = null

	for (const phrase of phrases) {
		const pStart = phrase.offsetMs
		const pEnd = phrase.offsetMs + Math.max(200, phrase.durationMs)
		const overlap = Math.min(turn.endMs, pEnd) - Math.max(turn.startMs, pStart)
		if (overlap > bestOverlap) {
			bestOverlap = overlap
			bestMatch = phrase
		}
		const gap = turn.endMs < pStart ? pStart - turn.endMs : Math.max(0, turn.startMs - pEnd)
		if (gap < nearestGap) {
			nearestGap = gap
			nearestPhrase = phrase
		}
	}

	if (bestMatch) return bestMatch
	return nearestGap <= 2500 ? nearestPhrase : null
}

export function isSafeTranscriptRefinement(original: string, refined: string): boolean {
	const cleanRefined = refined.trim()
	if (!cleanRefined) return false
	const origLen = original.replace(/\s+/g, '').length
	const refLen = cleanRefined.replace(/\s+/g, '').length
	if (origLen === 0) return false
	return (
		refLen >= Math.max(10, Math.floor(origLen * 0.45)) && refLen <= Math.ceil(origLen * 1.35) + 20
	)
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
				const nextAnchors = Array.isArray(args.anchors) ? args.anchors.map(String) : block.anchors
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
		if (typeof args.addAction === 'object' && args.addAction !== null) {
			const actObj = args.addAction as { text?: unknown; owner?: unknown }
			const text = typeof actObj.text === 'string' ? actObj.text.trim() : ''
			if (text && !workspace.executiveSummary.actions.some((a) => a.text === text)) {
				workspace.executiveSummary.actions.push({
					id: `act-${workspace.executiveSummary.actions.length + 1}`,
					text,
					owner: typeof actObj.owner === 'string' ? actObj.owner : undefined,
					done: false,
				})
			}
		}
		workspace.revision += 1
		return { focusId: 'summary' }
	}

	return {}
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
		return turns.map((t) => `[${t.id} | ${t.at} | ${t.speaker}] ${t.text}`).join('\n')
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

	const recentLines = recent.map((t) => `[${t.id} | ${t.at} | ${t.speaker}] ${t.text}`)
	return [...digestLines, '--- recent verbatim turns ---', ...recentLines].join('\n')
}

export function shouldTranslateText(
	text: string,
	track: AudioTrack,
	settings: TranslationSettings,
): boolean {
	if (!settings.enabled || !text.trim()) return false
	if (settings.scope === 'remote' && track !== 'remote') return false
	if (settings.scope === 'auto') {
		const hasZh = /[\u4e00-\u9fff]/.test(text)
		const hasJa = /[\u3040-\u30ff]/.test(text)
		const latinWords = (text.match(/[a-zA-Z]{3,}/g) ?? []).length
		if (settings.targetLang === 'zh' && hasZh && latinWords < 4) return false
		if (settings.targetLang === 'en' && !hasZh && !hasJa) return false
		if (settings.targetLang === 'ja' && hasJa) return false
	}
	return true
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

interface ActiveSession {
	meetingId: string
	startedAtMs: number
	accumulatedMs: number
	paused: boolean
	micWriter: IncrementalWavWriter
	remoteWriter: IncrementalWavWriter | null
	micStt: SttStreamSession | null
	remoteStt: SttStreamSession | null
	helperWs: WebSocket | null
	mockPulseTimer: ReturnType<typeof setInterval> | null
	micLevel: number
	remoteLevel: number
	lastLevelEmitMs: number
	turnSeq: number
	dirtyTurnsSinceTick: number
}

interface AiQueueState {
	running: boolean
	periodicScheduled: boolean
	annotations: UserAnnotation[]
}

interface TranslationJob {
	turnId: string
	sourceText: string
	settings: TranslationSettings
	generation: number
}

interface TranslationLane {
	generation: number
	active: number
	pending: TranslationJob[]
}

export interface OrchestratorOptions {
	vault: WorkspaceVault
	getSttProvider: () => SttProvider
	getLlmProvider: () => LlmProvider
	getTranslationLlmProvider?: () => LlmProvider
	getReasoningEffort?: () => ReasoningEffort
	getTranslationReasoningEffort?: () => ReasoningEffort
	translationConcurrency?: number
	onEvent?: (event: LiveWsEvent) => void
	helperWsUrl?: string
	turnsPerWorkspaceTick?: number
	mockAutoPulseMs?: number
}

export class MeetingOrchestrator {
	private readonly vault: WorkspaceVault
	private readonly getStt: () => SttProvider
	private readonly getLlm: () => LlmProvider
	private readonly getTranslationLlm: () => LlmProvider
	private readonly getEffort: () => ReasoningEffort
	private readonly getTranslationEffort: () => ReasoningEffort
	private readonly translationConcurrency: number
	private readonly emit: (event: LiveWsEvent) => void
	private readonly helperWsUrl?: string
	private readonly turnsPerTick: number
	private readonly mockAutoPulseMs: number
	private readonly sessions = new Map<string, ActiveSession>()
	private readonly queues = new Map<string, AiQueueState>()
	private readonly translationLanes = new Map<string, TranslationLane>()
	private readonly discarded = new Set<string>()
	private telemetrySeq = 0

	constructor(options: OrchestratorOptions) {
		this.vault = options.vault
		this.getStt = options.getSttProvider
		this.getLlm = options.getLlmProvider
		this.getTranslationLlm = options.getTranslationLlmProvider ?? options.getLlmProvider
		this.getEffort = options.getReasoningEffort ?? (() => 'medium')
		this.getTranslationEffort = options.getTranslationReasoningEffort ?? (() => 'low')
		this.translationConcurrency = Math.max(1, options.translationConcurrency ?? 3)
		this.emit = options.onEvent ?? (() => {})
		this.helperWsUrl = options.helperWsUrl
		this.turnsPerTick = options.turnsPerWorkspaceTick ?? 2
		this.mockAutoPulseMs = options.mockAutoPulseMs ?? 0
	}

	private emitTelemetry(input: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }): string {
		const id = input.id ?? `tel-${++this.telemetrySeq}`
		this.emit({
			type: 'telemetry_event',
			entry: {
				...input,
				id,
				at: new Date().toISOString(),
			},
		})
		return id
	}

	isRecording(meetingId: string): boolean {
		const s = this.sessions.get(meetingId)
		return Boolean(s && !s.paused)
	}

	async startMeeting(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		this.discarded.delete(meetingId)
		const existing = this.sessions.get(meetingId)
		if (existing) {
			if (existing.paused) return this.resumeMeeting(meetingId)
			return detail
		}

		const stt = this.getStt()
		const hotwords = this.vault.getGlossary()
		const shouldAppendAudio =
			detail.status === 'completed' ||
			detail.status === 'paused' ||
			detail.durationSec > 0 ||
			detail.turns.length > 0
		const micWriter = new IncrementalWavWriter(
			this.vault.audioPath(detail.dirName, 'mic'),
			16000,
			1,
			{
				append: shouldAppendAudio,
			},
		)
		const remoteWriter =
			detail.mode === 'dual'
				? new IncrementalWavWriter(this.vault.audioPath(detail.dirName, 'remote'), 16000, 1, {
						append: shouldAppendAudio,
					})
				: null

		let maxTurnSeq = detail.turns.length
		for (const turn of detail.turns) {
			const match = turn.id.match(/^t-(\d+)$/)
			if (match?.[1]) {
				const parsed = Number.parseInt(match[1], 10)
				if (parsed > maxTurnSeq) maxTurnSeq = parsed
			}
		}
		const lastTurnEndMs = detail.turns.reduce((max, t) => Math.max(max, t.endMs), 0)
		const existingAudioMs = Math.max(micWriter.durationMs, remoteWriter?.durationMs ?? 0)
		const accumulatedMs = Math.max(detail.durationSec * 1000, existingAudioMs, lastTurnEndMs)

		const session: ActiveSession = {
			meetingId,
			startedAtMs: Date.now(),
			accumulatedMs,
			paused: false,
			micWriter,
			remoteWriter,
			micStt: null,
			remoteStt: null,
			helperWs: null,
			mockPulseTimer: null,
			micLevel: 0,
			remoteLevel: 0,
			lastLevelEmitMs: 0,
			turnSeq: maxTurnSeq,
			dirtyTurnsSinceTick: 0,
		}
		this.sessions.set(meetingId, session)

		try {
			await this.attachSttStreams(session, stt, detail.mode, hotwords)
		} catch (err) {
			this.sessions.delete(meetingId)
			await session.micStt?.close().catch(() => {})
			await session.remoteStt?.close().catch(() => {})
			session.micWriter.close()
			session.remoteWriter?.close()
			throw err
		}
		session.startedAtMs = Date.now()
		this.connectHelperOrMockPulse(session, stt, detail.mode)

		const summary = this.vault.updateMeetingStatus(meetingId, { status: 'live' })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		this.emit({
			type: 'ai_status',
			meetingId,
			busy: false,
			label: '监听中',
			countdown: 15,
		})

		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private async attachSttStreams(
		session: ActiveSession,
		stt: SttProvider,
		mode: 'dual' | 'mic',
		hotwords: string[],
	): Promise<void> {
		session.micStt = await stt.createStreamSession({
			track: 'mic',
			hotwords,
			onEvent: (ev) => this.handleSttEvent(session, ev),
		})
		if (mode === 'dual') {
			session.remoteStt = await stt.createStreamSession({
				track: 'remote',
				hotwords,
				onEvent: (ev) => this.handleSttEvent(session, ev),
			})
		}
		this.emitTelemetry({
			kind: 'stt',
			status: 'ok',
			label: 'STT 流已连接',
			detail: mode === 'dual' ? '双轨 · mic + remote' : '纯麦 · mic',
			model: stt.id,
			meetingId: session.meetingId,
		})
	}

	private connectHelperOrMockPulse(
		session: ActiveSession,
		stt: SttProvider,
		mode: 'dual' | 'mic',
	): void {
		const startMockPulsesIfConfigured = () => {
			if (
				this.mockAutoPulseMs > 0 &&
				stt.id === 'mock-stt' &&
				!session.mockPulseTimer &&
				!session.paused
			) {
				let tick = 0
				session.mockPulseTimer = setInterval(() => {
					if (session.paused) return
					tick++
					const samples = new Int16Array(320)
					for (let i = 0; i < samples.length; i++) {
						samples[i] = Math.round(Math.sin((i + tick) * 0.25) * 4200)
					}
					const track: AudioTrack = mode === 'dual' && tick % 2 === 0 ? 'remote' : 'mic'
					this.ingestPcmFrame(session.meetingId, track, samples)
				}, this.mockAutoPulseMs)
			}
		}

		if (!this.helperWsUrl) {
			startMockPulsesIfConfigured()
			return
		}

		try {
			const ws = new WebSocket(`${this.helperWsUrl.replace(/\/+$/, '')}/stream?mode=${mode}`, {
				handshakeTimeout: 1500,
			})
			session.helperWs = ws
			ws.on('message', (data, isBinary) => {
				if (!isBinary) return
				const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
				if (buf.byteLength < 3) return
				const trackByte = buf[0]
				const track: AudioTrack = trackByte === 0x02 ? 'remote' : 'mic'
				const sampleCount = Math.floor((buf.byteLength - 1) / 2)
				const pcm = new Int16Array(sampleCount)
				for (let i = 0; i < sampleCount; i++) {
					pcm[i] = buf.readInt16LE(1 + i * 2)
				}
				this.ingestPcmFrame(session.meetingId, track, pcm)
			})
			ws.on('error', () => {
				session.helperWs = null
				startMockPulsesIfConfigured()
			})
			ws.on('close', () => {
				if (session.helperWs === ws) session.helperWs = null
			})
		} catch {
			startMockPulsesIfConfigured()
		}
	}

	ingestPcmFrame(meetingId: string, track: AudioTrack, pcm16: Int16Array): void {
		const session = this.sessions.get(meetingId)
		if (!session || session.paused || pcm16.length === 0) return

		const level = computePcmRmsLevel(pcm16)

		if (track === 'mic') {
			session.micWriter.appendPcm16(pcm16)
			session.micLevel = level
			session.micStt?.pushPcm('mic', pcm16, session.micWriter.durationMs)
		} else if (session.remoteWriter) {
			session.remoteWriter.appendPcm16(pcm16)
			session.remoteLevel = level
			session.remoteStt?.pushPcm('remote', pcm16, session.remoteWriter.durationMs)
		}

		const now = Date.now()
		if (now - session.lastLevelEmitMs >= 80) {
			session.lastLevelEmitMs = now
			this.emit({
				type: 'audio_level',
				meetingId,
				mic: session.micLevel,
				remote: session.remoteLevel,
			})
		}
	}

	private handleSttEvent(session: ActiveSession, ev: SttTranscriptEvent): void {
		if (this.discarded.has(session.meetingId)) return
		if (ev.type === 'error') {
			this.emitTelemetry({
				kind: 'stt',
				status: 'error',
				label: 'STT 流异常',
				detail: ev.message || ev.speakerLabel,
				meetingId: session.meetingId,
			})
			return
		}
		if (!ev.text.trim()) return

		const startMs = Math.max(0, ev.startMs)
		const endMs = Math.max(startMs + 200, ev.endMs)
		const currentEntities = this.vault.getMeeting(session.meetingId)?.workspace.entities ?? []
		const speaker = formatSpeakerWithEntities(ev.speakerLabel, currentEntities)

		if (ev.type === 'interim') {
			this.emit({
				type: 'transcript_interim',
				meetingId: session.meetingId,
				turn: {
					id: `interim-${ev.track}`,
					at: formatMsClock(startMs),
					track: ev.track,
					speaker,
					text: ev.text.trim(),
					...(ev.confirmedText !== undefined ? { confirmedText: ev.confirmedText } : {}),
					...(ev.hypothesisText !== undefined ? { hypothesisText: ev.hypothesisText } : {}),
					startMs,
					endMs,
					final: false,
				},
			})
			return
		}

		session.turnSeq += 1
		const turn: TranscriptTurn = {
			id: `t-${String(session.turnSeq).padStart(3, '0')}`,
			at: formatMsClock(startMs),
			track: ev.track,
			speaker,
			text: ev.text.trim(),
			startMs,
			endMs,
			final: true,
		}

		this.vault.appendOrUpdateTurn(session.meetingId, turn)
		this.emit({ type: 'transcript_committed', meetingId: session.meetingId, turn })

		const detail = this.vault.getMeeting(session.meetingId)
		if (detail && shouldTranslateText(turn.text, turn.track, detail.translation)) {
			this.enqueueTranslation(session.meetingId, turn, detail.translation)
		}

		session.dirtyTurnsSinceTick += 1
		if (session.dirtyTurnsSinceTick >= this.turnsPerTick) {
			session.dirtyTurnsSinceTick = 0
			this.scheduleWorkspaceTick(session.meetingId)
		}
	}

	private getOrCreateTranslationLane(meetingId: string): TranslationLane {
		let lane = this.translationLanes.get(meetingId)
		if (!lane) {
			lane = { generation: 0, active: 0, pending: [] }
			this.translationLanes.set(meetingId, lane)
		}
		return lane
	}

	private enqueueTranslation(
		meetingId: string,
		turn: TranscriptTurn,
		settings: TranslationSettings,
	): void {
		const lane = this.getOrCreateTranslationLane(meetingId)
		const job: TranslationJob = {
			turnId: turn.id,
			sourceText: turn.text,
			settings: { ...settings },
			generation: lane.generation,
		}
		const existingIdx = lane.pending.findIndex((item) => item.turnId === turn.id)
		if (existingIdx >= 0) {
			lane.pending[existingIdx] = job
		} else {
			lane.pending.push(job)
		}
		this.pumpTranslationLane(meetingId, lane)
	}

	private pumpTranslationLane(meetingId: string, lane: TranslationLane): void {
		while (lane.active < this.translationConcurrency) {
			const job = lane.pending.shift()
			if (!job) break
			lane.active += 1
			void this.runTranslationJob(meetingId, lane, job).finally(() => {
				lane.active -= 1
				this.pumpTranslationLane(meetingId, lane)
			})
		}
	}

	private async runTranslationJob(
		meetingId: string,
		lane: TranslationLane,
		job: TranslationJob,
	): Promise<void> {
		const telemetryId = this.emitTelemetry({
			kind: 'translation',
			status: 'running',
			label: '实时翻译中…',
			detail: `→ ${job.settings.targetLang}`,
			meetingId,
		})
		const t0 = performance.now()
		try {
			const langLabel =
				job.settings.targetLang === 'zh'
					? 'Simplified Chinese'
					: job.settings.targetLang === 'en'
						? 'English'
						: 'Japanese'
			const glossary = this.vault.getGlossary()
			const glossaryHint =
				glossary.length > 0
					? ` Keep these domain terms accurate: ${glossary.slice(0, 40).join(', ')}.`
					: ''
			const translated = await this.getTranslationLlm().generateText({
				systemPrompt: `Translate the user's meeting utterance accurately into ${langLabel}.${glossaryHint} Output ONLY the translated text without quotes or commentary.`,
				userPrompt: job.sourceText,
				reasoningEffort: this.getTranslationEffort(),
			})
			const clean = translated.trim()
			this.emitTelemetry({
				id: telemetryId,
				kind: 'translation',
				status: 'ok',
				label: '翻译完成',
				detail: `→ ${job.settings.targetLang}`,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			if (!clean || this.discarded.has(meetingId) || lane.generation !== job.generation) return
			const latestTurn = this.vault.getMeeting(meetingId)?.turns.find((t) => t.id === job.turnId)
			if (!latestTurn) return
			const updated: TranscriptTurn = { ...latestTurn, translation: clean }
			this.vault.appendOrUpdateTurn(meetingId, updated)
			this.emit({ type: 'transcript_committed', meetingId, turn: updated })
		} catch (err) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'translation',
				status: 'error',
				label: '翻译失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			// Non-fatal translation error leaves source utterance intact
		}
	}

	async pauseMeeting(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const session = this.sessions.get(meetingId)
		if (session && !session.paused) {
			session.paused = true
			session.accumulatedMs += Date.now() - session.startedAtMs
			if (session.mockPulseTimer) {
				clearInterval(session.mockPulseTimer)
				session.mockPulseTimer = null
			}
			session.helperWs?.close()
			session.helperWs = null
			await session.micStt?.close()
			await session.remoteStt?.close()
			session.micStt = null
			session.remoteStt = null
		}
		const audioMs = session
			? Math.max(session.micWriter.durationMs, session.remoteWriter?.durationMs ?? 0)
			: 0
		const durationSec = session
			? audioMs > 0
				? Math.max(detail.durationSec, Math.round(audioMs / 1000))
				: Math.max(detail.durationSec, Math.round(session.accumulatedMs / 1000))
			: detail.durationSec
		const summary = this.vault.updateMeetingStatus(meetingId, { status: 'paused', durationSec })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async resumeMeeting(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const session = this.sessions.get(meetingId)
		if (!session) {
			return this.startMeeting(meetingId)
		}
		if (session.paused) {
			session.paused = false
			session.startedAtMs = Date.now()
			const stt = this.getStt()
			await this.attachSttStreams(session, stt, detail.mode, this.vault.getGlossary())
			this.connectHelperOrMockPulse(session, stt, detail.mode)
		}
		const summary = this.vault.updateMeetingStatus(meetingId, { status: 'live' })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async endMeeting(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const session = this.sessions.get(meetingId)
		const hadDirtyTurns = Boolean(session && session.dirtyTurnsSinceTick > 0)
		let durationSec = detail.durationSec

		if (session) {
			this.sessions.delete(meetingId)
			if (session.mockPulseTimer) clearInterval(session.mockPulseTimer)
			session.helperWs?.close()
			await session.micStt?.close()
			await session.remoteStt?.close()

			const wallMs = session.paused
				? session.accumulatedMs
				: session.accumulatedMs + (Date.now() - session.startedAtMs)
			const audioMs = Math.max(session.micWriter.durationMs, session.remoteWriter?.durationMs ?? 0)
			session.micWriter.close()
			session.remoteWriter?.close()
			durationSec =
				audioMs > 0
					? Math.max(1, Math.round(audioMs / 1000))
					: Math.max(detail.durationSec, 1, Math.round(wallMs / 1000))
		} else {
			const diskAudioMs = Math.max(
				readWavDurationMs(this.vault.audioPath(detail.dirName, 'mic')),
				detail.mode === 'dual'
					? readWavDurationMs(this.vault.audioPath(detail.dirName, 'remote'))
					: 0,
			)
			if (diskAudioMs > 0) {
				durationSec = Math.max(detail.durationSec, Math.round(diskAudioMs / 1000))
			}
		}

		await this.calibrateSpeakersIfAvailable(meetingId)

		const current = this.vault.getMeeting(meetingId) as MeetingDetail
		if (
			(current.turns.length > 0 && current.workspace.timelineNodes.length === 0) ||
			hadDirtyTurns
		) {
			await this.runWorkspaceJob(meetingId)
		}
		await this.refinePendingTranscriptTurns(meetingId)

		const afterWs = this.vault.getMeeting(meetingId) as MeetingDetail
		const { notes, suggestedTitle, suggestedTagIds } =
			await this.synthesizePostMeetingNotes(afterWs)
		this.vault.saveNotes(meetingId, notes)
		this.emit({ type: 'notes_updated', meetingId, notes })

		if (suggestedTitle) {
			this.vault.updateMeetingTitle(meetingId, suggestedTitle)
		}
		if (suggestedTagIds.length > 0) {
			const mergedTags = [...new Set([...afterWs.tagIds, ...suggestedTagIds])]
			this.vault.updateMeetingMeta(meetingId, { tagIds: mergedTags })
		}

		const summary = this.vault.updateMeetingStatus(meetingId, {
			status: 'completed',
			durationSec,
		})
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })

		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async discardMeeting(meetingId: string): Promise<void> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status === 'completed') {
			throw new Error('Completed meeting is sealed and cannot be discarded')
		}

		this.discarded.add(meetingId)
		const queue = this.queues.get(meetingId)
		if (queue) {
			queue.annotations.length = 0
			queue.periodicScheduled = false
		}
		const lane = this.translationLanes.get(meetingId)
		if (lane) {
			lane.generation += 1
			lane.pending.length = 0
		}

		const session = this.sessions.get(meetingId)
		if (session) {
			this.sessions.delete(meetingId)
			if (session.mockPulseTimer) clearInterval(session.mockPulseTimer)
			session.helperWs?.close()
			await session.micStt?.close().catch(() => {})
			await session.remoteStt?.close().catch(() => {})
			session.micWriter.close()
			session.remoteWriter?.close()
		}

		this.vault.deleteMeeting(meetingId)
		this.emit({ type: 'meeting_deleted', meetingId })
	}

	async deleteMeeting(meetingId: string): Promise<void> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status !== 'completed') {
			await this.discardMeeting(meetingId)
			return
		}

		this.discarded.add(meetingId)
		const queue = this.queues.get(meetingId)
		if (queue) {
			queue.annotations.length = 0
			queue.periodicScheduled = false
		}
		const lane = this.translationLanes.get(meetingId)
		if (lane) {
			lane.generation += 1
			lane.pending.length = 0
		}

		this.vault.deleteMeeting(meetingId)
		this.emit({ type: 'meeting_deleted', meetingId })
	}

	renameMeeting(meetingId: string, title: string): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status !== 'completed') {
			throw new Error('Meeting title can only be manually edited after completion')
		}
		const clean = title.trim()
		if (!clean) throw new Error('Meeting title cannot be empty')
		const summary = this.vault.updateMeetingTitle(meetingId, clean)
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private async calibrateSpeakersIfAvailable(meetingId: string): Promise<void> {
		const stt = this.getStt()
		if (!stt.transcribeFile) return
		const detail = this.vault.getMeeting(meetingId)
		if (detail?.mode !== 'dual') return

		const remoteWav = this.vault.audioPath(detail.dirName, 'remote')
		if (!existsSync(remoteWav) || statSync(remoteWav).size <= 1600) return

		const telemetryId = this.emitTelemetry({
			kind: 'stt',
			status: 'running',
			label: '说话人校准中…',
			model: stt.id,
			meetingId,
		})
		const t0 = performance.now()
		try {
			const phrases = await stt.transcribeFile({
				wavPath: remoteWav,
				hotwords: this.vault.getGlossary(),
			})
			this.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'ok',
				label: '校准完成',
				detail: `${phrases.length} 段`,
				model: stt.id,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			if (phrases.length === 0) return

			const remoteTurns = detail.turns.filter((t) => t.track === 'remote')
			if (remoteTurns.length === 0) {
				const calibrated: TranscriptTurn[] = [
					...detail.turns,
					...phrases.map((p, idx) => ({
						id: `t-cal-${idx + 1}`,
						at: formatMsClock(p.offsetMs),
						track: 'remote' as const,
						speaker: formatSpeakerWithEntities(`远端-${p.speaker + 1}`, detail.workspace.entities),
						text: p.text,
						startMs: p.offsetMs,
						endMs: p.offsetMs + Math.max(400, p.durationMs),
						final: true,
					})),
				].sort((a, b) => a.startMs - b.startMs)
				this.vault.replaceAllTurns(meetingId, calibrated)
				this.emit({ type: 'transcript_updated', meetingId, turns: calibrated })
				return
			}

			let changed = false
			const updated = detail.turns.map((turn) => {
				if (turn.track !== 'remote') return turn
				const match = matchPhraseForTurn(turn, phrases)
				if (!match) return turn
				const nextSpeaker = formatSpeakerWithEntities(
					`远端-${match.speaker + 1}`,
					detail.workspace.entities,
				)
				if (nextSpeaker !== turn.speaker) changed = true
				return { ...turn, speaker: nextSpeaker }
			})
			if (changed) {
				this.vault.replaceAllTurns(meetingId, updated)
				this.emit({ type: 'transcript_updated', meetingId, turns: updated })
			}
		} catch (err) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'fallback',
				label: '保留实时逐字稿',
				detail: err instanceof Error ? err.message : undefined,
				model: stt.id,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			// Keep live streaming transcript intact if post-calibration fails
		}
	}

	updateMeetingMeta(
		meetingId: string,
		patch: { seriesId?: string | null; tagIds?: string[] },
	): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const summary = this.vault.updateMeetingMeta(meetingId, patch)
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private async synthesizePostMeetingNotes(
		detail: MeetingDetail,
	): Promise<{ notes: PostMeetingNotes; suggestedTitle?: string; suggestedTagIds: string[] }> {
		const availableTags = this.vault.listTags()
		const fallbackChapters: MeetingChapter[] =
			detail.workspace.timelineNodes.length > 0
				? detail.workspace.timelineNodes.map((node, idx) => ({
						at: idx * 60,
						label: node.title,
					}))
				: [{ at: 0, label: '会议纪要总览' }]

		const fallback: PostMeetingNotes = {
			overview:
				detail.workspace.executiveSummary.overview ||
				detail.turns
					.slice(0, 3)
					.map((t) => t.text)
					.join(' ') ||
				`${detail.title} 会后纪要。`,
			decisions: [...detail.workspace.executiveSummary.decisions],
			actions: [...detail.workspace.executiveSummary.actions],
			risks: [],
			chapters: fallbackChapters,
		}

		if (detail.turns.length === 0 && detail.workspace.timelineNodes.length === 0) {
			return { notes: fallback, suggestedTagIds: [] }
		}

		const telemetryId = this.emitTelemetry({
			kind: 'notes',
			status: 'running',
			label: '生成终版纪要…',
			meetingId: detail.id,
		})
		const t0 = performance.now()
		try {
			const raw = await this.getLlm().generateText({
				systemPrompt:
					'Synthesize post-meeting notes from the provided meeting workspace and transcript. Output strict JSON with keys: title (string, concise final meeting title 6-24 chars reflecting the actual discussion), tags (string[], optional 0-3 tags chosen STRICTLY from Available Tags by exact name or id — never invent tags not in Available Tags), overview (string), decisions (string[]), actions (Array<{id:string,text:string,owner?:string,done:boolean}>), risks (string[]), chapters (Array<{at:number,label:string}>). Use Chinese while keeping technical identifiers verbatim.',
				userPrompt: [
					`Meeting: ${detail.title} (${detail.scene})`,
					`Scene Guidance: ${getSceneTemplate(detail.scene).promptGuidance}`,
					`Agenda: ${detail.agenda || 'N/A'}`,
					`Available Tags: ${JSON.stringify(availableTags.map((t) => ({ id: t.id, name: t.name })))}`,
					`Entities: ${JSON.stringify(detail.workspace.entities)}`,
					`Live Executive Summary: ${JSON.stringify(detail.workspace.executiveSummary)}`,
					`Transcript:\n${compactTurnsForPrompt(detail.turns)}`,
				].join('\n\n'),
				reasoningEffort: this.getEffort(),
			})

			const parsed = extractJsonObject(raw)
			if (!parsed) {
				this.emitTelemetry({
					id: telemetryId,
					kind: 'notes',
					status: 'fallback',
					label: '纪要兜底成稿',
					latencyMs: Math.round(performance.now() - t0),
					meetingId: detail.id,
				})
				return { notes: fallback, suggestedTagIds: [] }
			}
			this.emitTelemetry({
				id: telemetryId,
				kind: 'notes',
				status: 'ok',
				label: '终版纪要已生成',
				latencyMs: Math.round(performance.now() - t0),
				meetingId: detail.id,
			})

			const suggestedTitle =
				typeof parsed.title === 'string' && parsed.title.trim()
					? parsed.title.trim().slice(0, 120)
					: undefined

			const suggestedTagIds: string[] = []
			if (Array.isArray(parsed.tags) && availableTags.length > 0) {
				for (const rawTag of parsed.tags) {
					const clean = String(rawTag ?? '')
						.trim()
						.toLowerCase()
					if (!clean) continue
					const matched = availableTags.find(
						(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
					)
					if (matched && !suggestedTagIds.includes(matched.id)) {
						suggestedTagIds.push(matched.id)
					}
				}
			}

			const actions: ActionItem[] = Array.isArray(parsed.actions)
				? parsed.actions
						.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
						.map((a, idx) => ({
							id: typeof a.id === 'string' && a.id ? a.id : `act-${idx + 1}`,
							text: String(a.text ?? '').trim(),
							owner: typeof a.owner === 'string' ? a.owner : undefined,
							done: Boolean(a.done),
						}))
						.filter((a) => Boolean(a.text))
				: fallback.actions

			const chapters: MeetingChapter[] = Array.isArray(parsed.chapters)
				? parsed.chapters
						.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
						.map((c, idx) => ({
							at: typeof c.at === 'number' ? Math.max(0, Math.round(c.at)) : idx * 60,
							label: String(c.label ?? '').trim(),
						}))
						.filter((c) => Boolean(c.label))
				: fallback.chapters

			return {
				suggestedTitle,
				suggestedTagIds,
				notes: {
					overview:
						typeof parsed.overview === 'string' && parsed.overview.trim()
							? parsed.overview.trim()
							: fallback.overview,
					decisions: Array.isArray(parsed.decisions)
						? parsed.decisions.map((d) => String(d).trim()).filter(Boolean)
						: fallback.decisions,
					actions: actions.length > 0 ? actions : fallback.actions,
					risks: Array.isArray(parsed.risks)
						? parsed.risks.map((r) => String(r).trim()).filter(Boolean)
						: fallback.risks,
					chapters: chapters.length > 0 ? chapters : fallback.chapters,
				},
			}
		} catch (err) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'notes',
				status: 'fallback',
				label: '纪要兜底成稿',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs: Math.round(performance.now() - t0),
				meetingId: detail.id,
			})
			return { notes: fallback, suggestedTagIds: [] }
		}
	}

	setTranslation(meetingId: string, patch: Partial<TranslationSettings>): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const next: TranslationSettings = {
			...detail.translation,
			...patch,
		}
		const summary = this.vault.updateMeetingStatus(meetingId, { translation: next })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })

		const lane = this.getOrCreateTranslationLane(meetingId)
		const langChanged = next.targetLang !== detail.translation.targetLang
		if (!next.enabled || langChanged) {
			lane.generation += 1
			lane.pending.length = 0
		}

		if (next.enabled) {
			for (const turn of detail.turns) {
				if (
					(langChanged || !turn.translation) &&
					shouldTranslateText(turn.text, turn.track, next)
				) {
					this.enqueueTranslation(meetingId, turn, next)
				}
			}
		}
		return this.vault.getMeeting(meetingId) ?? detail
	}

	toggleActionItem(meetingId: string, actionId: string): MeetingDetail {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const toggleList = (items: ActionItem[]) =>
			items.map((item) => (item.id === actionId ? { ...item, done: !item.done } : item))

		const nextWorkspace: WorkspaceDocument = {
			...detail.workspace,
			revision: detail.workspace.revision + 1,
			executiveSummary: {
				...detail.workspace.executiveSummary,
				actions: toggleList(detail.workspace.executiveSummary.actions),
			},
		}
		this.vault.saveWorkspace(meetingId, nextWorkspace)
		this.emit({ type: 'workspace_updated', meetingId, workspace: nextWorkspace })

		if (detail.notes.actions.some((a) => a.id === actionId)) {
			const nextNotes: PostMeetingNotes = {
				...detail.notes,
				actions: toggleList(detail.notes.actions),
			}
			this.vault.saveNotes(meetingId, nextNotes)
			this.emit({ type: 'notes_updated', meetingId, notes: nextNotes })
		}

		return this.vault.getMeeting(meetingId) ?? detail
	}

	async submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation> {
		const detail = this.vault.getMeeting(input.meetingId)
		if (!detail) throw new Error(`Meeting not found: ${input.meetingId}`)

		const annotation: UserAnnotation = {
			id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			meetingId: input.meetingId,
			scope: input.scope,
			targetId: input.targetId || 'summary',
			quote: input.quote.trim(),
			note: input.note.trim(),
			status: 'pending',
			createdAt: new Date().toISOString(),
		}
		this.vault.upsertAnnotation(annotation)
		this.emit({ type: 'annotation_updated', meetingId: input.meetingId, annotation })

		const q = this.getOrCreateQueue(input.meetingId)
		q.annotations.unshift(annotation)
		void this.drainQueue(input.meetingId)
		return annotation
	}

	scheduleWorkspaceTick(meetingId: string): void {
		const q = this.getOrCreateQueue(meetingId)
		q.periodicScheduled = true
		void this.drainQueue(meetingId)
	}

	private getOrCreateQueue(meetingId: string): AiQueueState {
		let q = this.queues.get(meetingId)
		if (!q) {
			q = { running: false, periodicScheduled: false, annotations: [] }
			this.queues.set(meetingId, q)
		}
		return q
	}

	private async drainQueue(meetingId: string): Promise<void> {
		const q = this.getOrCreateQueue(meetingId)
		if (q.running) return
		q.running = true

		try {
			while (q.annotations.length > 0 || q.periodicScheduled) {
				const nextAnn = q.annotations.shift()
				if (nextAnn) {
					await this.runWorkspaceJob(meetingId, nextAnn)
				} else if (q.periodicScheduled) {
					q.periodicScheduled = false
					await this.runWorkspaceJob(meetingId)
				}
			}
		} finally {
			q.running = false
			this.emit({
				type: 'ai_status',
				meetingId,
				busy: false,
				label: '监听中',
				countdown: 15,
			})
		}
	}

	async runWorkspaceJob(meetingId: string, annotation?: UserAnnotation): Promise<void> {
		if (this.discarded.has(meetingId)) return
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return

		let activeAnnotation = annotation
		if (activeAnnotation) {
			activeAnnotation = { ...activeAnnotation, status: 'revising' }
			this.vault.upsertAnnotation(activeAnnotation)
			this.emit({
				type: 'annotation_updated',
				meetingId,
				annotation: activeAnnotation,
			})
		}

		this.emit({
			type: 'ai_status',
			meetingId,
			busy: true,
			label: activeAnnotation
				? `Roso · 正在按批注修订 (${activeAnnotation.targetId})`
				: 'Roso · 梳理时间线',
			countdown: 0,
		})

		const workspace = structuredClone(detail.workspace)
		let notes = structuredClone(detail.notes)
		let annotationResolved = false

		const promptSections = [
			`MEETING_TITLE: ${detail.title}`,
			`MEETING_SCENE: ${detail.scene}`,
			`SCENE_TEMPLATE_GUIDANCE: ${getSceneTemplate(detail.scene).promptGuidance}`,
			`AGENDA: ${detail.agenda || '(none)'}`,
			`GLOSSARY: ${this.vault.getGlossary().join(', ')}`,
			`CURRENT_WORKSPACE_JSON:\n${JSON.stringify(workspace)}`,
			`TRANSCRIPT:\n${compactTurnsForPrompt(detail.turns)}`,
		]

		if (activeAnnotation) {
			promptSections.push(
				[
					`HIGH_PRIORITY_USER_ANNOTATION:`,
					`ANNOTATION_ID=${activeAnnotation.id}`,
					`SCOPE=${activeAnnotation.scope}`,
					`TARGET=${activeAnnotation.targetId}`,
					`QUOTE=${JSON.stringify(activeAnnotation.quote)}`,
					`NOTE=${activeAnnotation.note}`,
				].join('\n'),
			)
		} else {
			promptSections.push(
				'TASK: Incrementally evolve the WorkspaceDocument based on new transcript turns.',
			)
		}

		const executeTool = async (call: LlmToolCall): Promise<unknown> => {
			if (this.discarded.has(meetingId)) return { ok: false, discarded: true }
			const args = call.arguments
			let focusId: string | undefined

			if (call.name === 'update_meeting_title') {
				const nextTitle = typeof args.title === 'string' ? args.title.trim().slice(0, 120) : ''
				if (nextTitle) {
					const updatedSummary = this.vault.updateMeetingTitle(meetingId, nextTitle)
					if (updatedSummary) {
						this.emit({ type: 'meeting_status', meeting: updatedSummary })
					}
					return { ok: true, title: nextTitle }
				}
				return { ok: false }
			}

			if (call.name === 'correct_transcript_term') {
				const wrong = typeof args.wrong === 'string' ? args.wrong.trim() : ''
				const right = typeof args.right === 'string' ? args.right.trim() : ''
				const fresh = wrong && right ? this.vault.getMeeting(meetingId) : null
				if (fresh) {
					const regex = new RegExp(wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
					const replaced = fresh.turns.map((t) => ({
						...t,
						text: t.text.replace(regex, right),
					}))
					this.vault.replaceAllTurns(meetingId, replaced)
					const glossaryAdds: string[] = []
					if (args.addToGlossary !== false) {
						this.vault.addGlossaryTerm(right)
						glossaryAdds.push(right)
					}
					this.emit({
						type: 'transcript_updated',
						meetingId,
						turns: replaced,
						glossaryAdds,
					})
				}
			} else if (call.name === 'resolve_annotation') {
				const annId = String(args.annotationId || activeAnnotation?.id || '')
				const summary = typeof args.summary === 'string' ? args.summary : '已按批注完成修订'
				if (activeAnnotation && annId === activeAnnotation.id) {
					annotationResolved = true
					const applied: UserAnnotation = {
						...activeAnnotation,
						status: 'applied',
						result: summary,
					}
					this.vault.upsertAnnotation(applied)
					this.emit({ type: 'annotation_updated', meetingId, annotation: applied })
				}
				return { ok: true }
			} else if (call.name === 'upsert_entity') {
				const applied = applyWorkspaceToolCall(workspace, call)
				focusId = applied.focusId
				const entity = applied.entity
				const replacedNames = applied.replacedNames ?? []
				const shouldPropagate =
					Boolean(entity) &&
					args.propagate !== false &&
					(replacedNames.length > 0 ||
						Boolean(entity?.speakerLabel && entity.kind === 'person') ||
						args.propagate === true)

				let turnsUpdated = 0
				let workspaceUpdated = false
				let notesUpdated = false

				if (entity && shouldPropagate) {
					workspaceUpdated = propagateEntityInWorkspace(workspace, {
						canonicalName: entity.name,
						oldNames: replacedNames,
						speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
					})

					const fresh = this.vault.getMeeting(meetingId)
					if (fresh) {
						let anyTurnChanged = false
						const nextTurns = fresh.turns.map((turn) => {
							const nextText = replaceTermsInText(turn.text, replacedNames, entity.name)
							const nextTranslation = turn.translation
								? replaceTermsInText(turn.translation, replacedNames, entity.name)
								: undefined
							const nextSpeaker =
								entity.kind === 'person' && entity.speakerLabel
									? formatSpeakerWithEntities(turn.speaker, workspace.entities)
									: turn.speaker
							if (
								nextText !== turn.text ||
								nextTranslation !== turn.translation ||
								nextSpeaker !== turn.speaker
							) {
								anyTurnChanged = true
								turnsUpdated += 1
								return {
									...turn,
									speaker: nextSpeaker,
									text: nextText,
									...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
								}
							}
							return turn
						})
						const glossaryAdds: string[] = []
						if (args.addToGlossary !== false) {
							this.vault.addGlossaryTerm(entity.name)
							glossaryAdds.push(entity.name)
						}
						if (anyTurnChanged) {
							this.vault.replaceAllTurns(meetingId, nextTurns)
						}
						if (anyTurnChanged || glossaryAdds.length > 0) {
							this.emit({
								type: 'transcript_updated',
								meetingId,
								turns: nextTurns,
								glossaryAdds,
							})
						}
					}

					const hasNotesContent =
						Boolean(notes.overview) ||
						notes.decisions.length > 0 ||
						notes.actions.length > 0 ||
						notes.risks.length > 0
					if (hasNotesContent) {
						notesUpdated = propagateEntityInNotes(notes, {
							canonicalName: entity.name,
							oldNames: replacedNames,
							speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
						})
						if (notesUpdated) {
							this.vault.saveNotes(meetingId, notes)
							this.emit({ type: 'notes_updated', meetingId, notes })
						}
					}
				}

				this.vault.saveWorkspace(meetingId, workspace)
				this.emit({
					type: 'workspace_updated',
					meetingId,
					workspace: structuredClone(workspace),
					focusId,
					toolLabel: `${call.name}(${entity?.name ?? focusId ?? ''})`,
				})
				return {
					ok: true,
					revision: workspace.revision,
					entity,
					propagated: { turnsUpdated, workspaceUpdated, notesUpdated },
				}
			} else {
				focusId = applyWorkspaceToolCall(workspace, call).focusId
				if (
					call.name === 'update_executive_summary' &&
					(detail.status === 'completed' || activeAnnotation?.scope === 'notes')
				) {
					notes = {
						...notes,
						overview: workspace.executiveSummary.overview || notes.overview,
						decisions:
							workspace.executiveSummary.decisions.length > 0
								? [...workspace.executiveSummary.decisions]
								: notes.decisions,
						actions:
							workspace.executiveSummary.actions.length > 0
								? [...workspace.executiveSummary.actions]
								: notes.actions,
					}
					this.vault.saveNotes(meetingId, notes)
					this.emit({ type: 'notes_updated', meetingId, notes })
				}
			}

			this.vault.saveWorkspace(meetingId, workspace)
			this.emit({
				type: 'workspace_updated',
				meetingId,
				workspace: structuredClone(workspace),
				focusId,
				toolLabel: `${call.name}(${focusId ?? ''})`,
			})
			return { ok: true, revision: workspace.revision }
		}

		const telemetryId = this.emitTelemetry({
			kind: 'workspace',
			status: 'running',
			label: activeAnnotation ? '批注修订中…' : 'Workspace 梳理中…',
			detail: activeAnnotation ? activeAnnotation.targetId : undefined,
			meetingId,
		})
		const t0 = performance.now()
		try {
			const res = await this.getLlm().generateWithTools({
				systemPrompt: WORKSPACE_SYSTEM_PROMPT,
				userPrompt: promptSections.join('\n\n'),
				tools: WORKSPACE_TOOLS,
				reasoningEffort: this.getEffort(),
				maxSteps: 5,
				executeTool,
			})
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'ok',
				label: activeAnnotation ? '批注修订完成' : 'Workspace 已更新',
				detail: `${res.toolCalls.length} 次工具调用`,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})

			if (activeAnnotation && !annotationResolved && !this.discarded.has(meetingId)) {
				const applied: UserAnnotation = {
					...activeAnnotation,
					status: 'applied',
					result: res.text || '已完成修订',
				}
				this.vault.upsertAnnotation(applied)
				this.emit({ type: 'annotation_updated', meetingId, annotation: applied })
			}
			if (!activeAnnotation) {
				await this.refinePendingTranscriptTurns(meetingId)
			}
		} catch (err) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'error',
				label: 'Workspace 编排失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			if (activeAnnotation && !annotationResolved && !this.discarded.has(meetingId)) {
				const applied: UserAnnotation = {
					...activeAnnotation,
					status: 'applied',
					result: err instanceof Error ? `修订失败：${err.message}` : '修订未完成',
				}
				this.vault.upsertAnnotation(applied)
				this.emit({ type: 'annotation_updated', meetingId, annotation: applied })
			}
		}
	}

	async askCopilot(meetingId: string, question: string): Promise<string> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const telemetryId = this.emitTelemetry({
			kind: 'copilot',
			status: 'running',
			label: 'Copilot 思考中…',
			meetingId,
		})
		const t0 = performance.now()
		try {
			const reply = await this.getLlm().generateText({
				systemPrompt:
					'You are Rosō meeting copilot. Answer concisely in Chinese based ONLY on the provided meeting workspace, post-meeting notes, and transcript. Keep technical identifiers in English.',
				userPrompt: [
					`Meeting: ${detail.title} (${detail.scene})`,
					`Entities: ${JSON.stringify(detail.workspace.entities)}`,
					`Executive Summary: ${JSON.stringify(detail.workspace.executiveSummary)}`,
					`Post-Meeting Notes: ${JSON.stringify(detail.notes)}`,
					`Transcript:\n${compactTurnsForPrompt(detail.turns)}`,
					`Question: ${question.trim()}`,
				].join('\n\n'),
				reasoningEffort: 'low',
			})
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'ok',
				label: 'Copilot 已回复',
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			return reply
		} catch (err) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'error',
				label: 'Copilot 请求失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			throw err
		}
	}

	async refinePendingTranscriptTurns(meetingId: string): Promise<number> {
		if (this.discarded.has(meetingId)) return 0
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return 0

		const candidates = detail.turns
			.filter((t) => t.final && !t.refined && t.text.trim().length >= 36)
			.slice(0, 8)
		if (candidates.length === 0) return 0

		const telemetryId = this.emitTelemetry({
			kind: 'workspace',
			status: 'running',
			label: '转录语义分段中…',
			detail: `${candidates.length} 段`,
			meetingId,
		})
		const t0 = performance.now()
		try {
			const raw = await this.getTranslationLlm().generateText({
				systemPrompt: [
					'You are TRANSCRIPT_REFINER for Rosō.',
					'Clean spoken stumbles/fillers (e.g. 呃、嗯、那个、就是说) and fix punctuation in live transcript turns while preserving the speaker’s exact meaning, facts, and technical terms.',
					'Never summarize, never rewrite into third-person notes, and never add new information.',
					'Split long spoken turns into clean semantic paragraphs separated by double newlines (\\n\\n) at natural subtopic breaks.',
					'Output strict JSON: {"turns":[{"id":"<turnId>","text":"<refined multi-paragraph text>"}]}.',
				].join('\n'),
				userPrompt: `TURNS_JSON: ${JSON.stringify(candidates.map((t) => ({ id: t.id, text: t.text })))}`,
				reasoningEffort: 'low',
			})

			const parsed = extractJsonObject(raw)
			const rawTurns = Array.isArray(parsed?.turns) ? parsed.turns : null
			if (!rawTurns) {
				this.emitTelemetry({
					id: telemetryId,
					kind: 'workspace',
					status: 'fallback',
					label: '保留原始转录',
					latencyMs: Math.round(performance.now() - t0),
					meetingId,
				})
				return 0
			}

			const candidateIds = new Set(candidates.map((c) => c.id))
			const refinedById = new Map<string, string>()
			for (const entry of rawTurns) {
				if (!entry || typeof entry !== 'object') continue
				const rec = entry as { id?: unknown; text?: unknown }
				if (typeof rec.id === 'string' && typeof rec.text === 'string') {
					refinedById.set(rec.id, rec.text.trim())
				}
			}

			const fresh = this.vault.getMeeting(meetingId)
			if (!fresh || this.discarded.has(meetingId)) return 0

			let updatedCount = 0
			const nextTurns = fresh.turns.map((turn) => {
				if (!candidateIds.has(turn.id)) return turn
				const nextText = refinedById.get(turn.id)
				if (nextText && isSafeTranscriptRefinement(turn.text, nextText)) {
					if (nextText !== turn.text) updatedCount += 1
					return { ...turn, text: nextText, refined: true }
				}
				return { ...turn, refined: true }
			})

			this.vault.replaceAllTurns(meetingId, nextTurns)
			this.emit({ type: 'transcript_updated', meetingId, turns: nextTurns })
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'ok',
				label: '转录已分段整理',
				detail: `${updatedCount} 段已分段`,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			return updatedCount
		} catch (err) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'fallback',
				label: '保留原始转录',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
			return 0
		}
	}

	async closeAll(): Promise<void> {
		for (const [meetingId, queue] of this.queues) {
			this.discarded.add(meetingId)
			queue.annotations.length = 0
			queue.periodicScheduled = false
		}
		this.queues.clear()
		for (const lane of this.translationLanes.values()) {
			lane.generation += 1
			lane.pending.length = 0
		}
		this.translationLanes.clear()
		for (const [, session] of this.sessions) {
			if (session.mockPulseTimer) clearInterval(session.mockPulseTimer)
			session.helperWs?.close()
			await session.micStt?.close()
			await session.remoteStt?.close()
			session.micWriter.close()
			session.remoteWriter?.close()
		}
		this.sessions.clear()
	}
}
