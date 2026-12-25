import { randomUUID } from 'node:crypto'
import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { OpenPlatformConflictError, OpenPlatformNotFoundError } from '../shared/contextSections.ts'
import {
	appendLiveTranslateTranscript,
	clampLiveTranslateVolume,
	getLiveTranslateLanguage,
	normalizeLiveTranslateLanguage,
	normalizeLiveTranslateOutputRoute,
	normalizeLiveTranslateProfile,
	normalizeLiveTranslateSourceTrack,
	normalizeLiveTranslateVoice,
} from '../shared/liveTranslate.ts'
import {
	extractAiHotwordsFromMetadata,
	extractDeterministicHotwordsFromBrief,
	type FormattedPreMeetingBrief,
	formatPreMeetingBriefForAi,
	mergeMeetingHotwords,
	parseExtractedHotwordsJson,
} from '../shared/meetingBrief.ts'
import {
	buildSpeakerDisplayForPerson,
	matchPersonInDirectory,
	sanitizeSpeakerLabel,
} from '../shared/peopleMatch.ts'
import { getSceneTemplate } from '../shared/sceneTemplates.ts'
import { shouldTranslateText } from '../shared/translationPolicy.ts'
export { shouldTranslateText }
import type {
	ActionItem,
	ActionStatusPatch,
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	BatchActionStatusPatch,
	LiveTranslateLanguageCode,
	LiveTranslateOutputRoute,
	LiveTranslatePhase,
	LiveTranslateProfile,
	LiveTranslateSettings,
	LiveTranslateSourceTrack,
	LiveTranslateVoiceName,
	LiveWsEvent,
	MeetingChapter,
	MeetingDetail,
	MeetingLifecycleFlags,
	MeetingLiveTranslateState,
	MeetingStatus,
	MeetingSummary,
	PersonProfile,
	PostMeetingNotes,
	ReasoningEffort,
	RecordingMode,
	RosoProgressState,
	TimelineNode,
	TranscriptTurn,
	TranslationSettings,
	TurnEmotion,
	TurnParalinguistics,
	UiLocale,
	UpdateMeetingLiveTranslateInput,
	UsageEventInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	WorkspaceBlock,
	WorkspaceDocument,
	WorkspaceEntity,
	WorkspaceEntityKind,
} from '../shared/types.ts'
import {
	isPostMeetingNotesPopulated,
	normalizeMeetingDescription,
} from '../shared/workspaceMarkdown.ts'
import {
	type DiarizationEvent,
	type DiarizationStreamClient,
	resolveParalinguisticClipWindow,
	shouldAnalyzeTurnAudio,
} from './audioIntel.ts'
import { isAcousticSilenceFromPcm16 } from './compute/acousticSilence.ts'
import {
	extractAuthoritativeSentences,
	type PreviousAuthoritativeTurnState,
	planAuthoritativeWindow,
} from './compute/authoritativeWindowPlanner.ts'
import {
	type CalibrationTargetTurn,
	planBatchWindowCommit,
	ROOM_MIC_UNKNOWN_SPEAKER,
	type SeamTokenEvidence,
} from './compute/batchWindowPlanner.ts'
import type { Decision2Client, Decision2WindowVerdict } from './compute/decision2Client.ts'
import type { LiteralCleanupClient } from './compute/literalCleanup.ts'
import { buildLocalizedAsrTake, type LocalizedAsrTakeResult } from './compute/localizedAsr.ts'
import { readOpenWavSampleSliceAsync } from './compute/wavSlice.ts'
import {
	type CalibratedTurnsEvent,
	computeCaptureWindowHash,
	type LiveBatchProvider,
	type LiveStageCaption,
	MeetingBatchCoordinator,
	type PublishedWindowEvent,
} from './liveBatchCommitter.ts'
import {
	analyzePcm16,
	encodeHelperPlaybackFlush,
	encodeHelperPlaybackPcm,
	encodeHelperPlaybackVolume,
	type LiveTranslateStreamCallbacks,
	type LiveTranslateStreamSession,
	mixPcm16Frames,
} from './liveTranslate.ts'
import {
	type LlmProvider,
	type LlmToolCall,
	type LlmToolDefinition,
	LlmToolLoopError,
	type SttCloseInfo,
	type SttProvider,
	type SttStreamSession,
	type SttTranscriptEvent,
} from './providers.ts'
import {
	composeTimeline,
	computeClipBasis,
	type CutPlan,
	estimatePieceSpans,
	type MediaBlock,
	TIMELINE_SAMPLE_RATE,
	msToSamples,
	planContinuousTrackCuts,
	type SampleSpan,
	type TimelineClip,
	tokenizeLosslessPieces,
} from './timeline.ts'
import {
	type AdmittedMediaBatch,
	TrackCaptureController,
	type TrackCaptionSnapshot,
} from './trackCapture.ts'
import type { LlmTokenUsage } from './usageStats.ts'
import type { WorkspaceVault } from './vault.ts'
import {
	deriveVaultAiThreadTitle,
	executeTaxonomyTool,
	filterMeetingsByVaultAiScope,
	runVaultAiTurn,
	TAXONOMY_MANAGEMENT_TOOLS,
	type TaxonomyChangeSignal,
} from './vaultAi.ts'
import { computePcmRmsLevel, IncrementalWavWriter, readWavDurationMs } from './wavWriter.ts'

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
		// Guard ASCII alphanumeric terms with word-char boundaries so "Exa" never corrupts "example"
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

function nextActionId(actions: readonly ActionItem[], excludeIds: readonly string[] = []): string {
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

function dedupeActionIds(actions: readonly ActionItem[]): ActionItem[] {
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

const EMOTION_ZH_LABELS: Record<TurnEmotion, string> = {
	calm: '平静',
	angry: '急躁',
	happy: '愉悦',
	anxious: '紧张',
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

const FAREWELL_ZH_RE =
	/(?:拜拜|再见|散会|先这样|今天就到这|到这儿|下周见|明天见|回头见|辛苦了|先挂了|挂了啊?|那先散|就先到这|感谢大家|谢谢大家)/
const FAREWELL_EN_RE =
	/\b(?:bye|goodbye|see you|see ya|talk soon|talk to you later|catch you later|thanks everyone|thank you (?:all|everyone)|that'?s (?:all|a wrap)|wrap(?:ping)? up|have a (?:good|great|nice) (?:day|one|evening|weekend)|take care|signing off|gotta (?:go|run))\b/i

export function hasFarewellSignal(turns: readonly Pick<TranscriptTurn, 'text'>[]): boolean {
	if (turns.length === 0) return false
	const recent = turns
		.slice(-2)
		.map((t) => t.text.trim())
		.filter(Boolean)
	if (recent.length === 0) return false
	const last = recent[recent.length - 1] ?? ''
	// Only inspect the tail of a long monologue so mid-paragraph quotes don't false-trigger
	const tailLimit = /[\u4e00-\u9fff]/.test(last) ? 48 : 100
	const tailWindow = last.length > tailLimit ? last.slice(-tailLimit) : recent.join(' ')
	return FAREWELL_ZH_RE.test(tailWindow) || FAREWELL_EN_RE.test(tailWindow)
}

const DEFAULT_IDLE_WARNING_MS = 180_000
const DEFAULT_IDLE_AUTO_END_MS = 300_000
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 5_000
const DEFAULT_AI_END_SILENCE_MS = 8_000
const DEFAULT_AI_AUTO_END_COUNTDOWN_MS = 20_000
const DEFAULT_AI_AUTO_END_COOLDOWN_MS = 120_000
const AI_END_SPEECH_RMS_THRESHOLD = 0.025
const AI_END_CANCEL_SPEECH_FRAMES = 4
const DEFAULT_STT_RECONNECT_BASE_MS = 500
const MAX_STT_RECONNECT_ATTEMPTS = 8
const MAX_PENDING_RECONNECT_FRAMES = 60

interface PendingPcmFrame {
	pcm16: Int16Array
	endMs: number
}

interface LiveTranslateRuntime {
	enabled: boolean
	phase: LiveTranslatePhase
	profile: LiveTranslateProfile
	voiceName: LiveTranslateVoiceName
	targetLanguage: LiveTranslateLanguageCode
	sourceTrack: LiveTranslateSourceTrack
	outputRoute: LiveTranslateOutputRoute
	volume: number
	muted: boolean
	useGlossary: boolean
	stream: LiveTranslateStreamSession | null
	firstStreamSentAtMs: number
	latencyMs: number | null
	translatedAudioSec: number
	lastSpeechAtMs: number
	speaking: boolean
	level: number
	sourceText: string
	translatedText: string
	error?: string
	reconnectAttempts: number
	reconnectTimer: ReturnType<typeof setTimeout> | null
	speakDecayTimer: ReturnType<typeof setTimeout> | null
	lastAudioEmitMs: number
	bothMicPending: Int16Array[]
	bothRemotePending: Int16Array[]
}

interface ActiveSession {
	meetingId: string
	captureGeneration: number
	destinationPolicy: AudioDestinationPolicy
	inputMuted: Record<AudioTrack, boolean>
	streamingJournaledThrough: Record<AudioTrack, number>
	batchCoordinator: MeetingBatchCoordinator | null
	mode: RecordingMode
	helperStreamMode: RecordingMode
	helperPlaybackSupported: boolean
	startedAtMs: number
	accumulatedMs: number
	paused: boolean
	micWriter: IncrementalWavWriter | null
	remoteWriter: IncrementalWavWriter | null
	micStt: SttStreamSession | null
	remoteStt: SttStreamSession | null
	micReconnecting: boolean
	remoteReconnecting: boolean
	micReconnectAttempts: number
	remoteReconnectAttempts: number
	micPendingPcm: PendingPcmFrame[]
	remotePendingPcm: PendingPcmFrame[]
	sttReconnectTimers: Set<ReturnType<typeof setTimeout>>
	helperWs: WebSocket | null
	helperReconnectTimer: ReturnType<typeof setTimeout> | null
	helperReconnectAttempts: number
	mockPulseTimer: ReturnType<typeof setInterval> | null
	micLevel: number
	remoteLevel: number
	lastLevelEmitMs: number
	turnSeq: number
	blockSeq: number
	captures: Record<AudioTrack, TrackCaptureController>
	streamEpoch: Record<AudioTrack, number>
	diarEpoch: number
	dirtyTurnsSinceTick: number
	periodicTimer: ReturnType<typeof setTimeout> | null
	hasRunFirstTick: boolean
	nextTickAtMs: number
	diarTrack: AudioTrack
	diarizer: DiarizationStreamClient | null
	diarReconnectAttempts: number
	speakerOverrides: Record<AudioTrack, Map<string, string>>
	lastRawSpeakerByTrack: Partial<Record<AudioTrack, string>>
	lastRemoteInterim: { text: string; updatedAtMs: number } | null
	lastTranscriptActivityAtMs: number
	lastAudioActivityAtMs: number
	idleWarningEmitted: boolean
	idleTimer: ReturnType<typeof setInterval> | null
	farewellCueAtMs: number | null
	pendingAiEnd: { reason: string; detectedAtMs: number; turnSeq: number } | null
	autoEndPrompt: { reason: string; autoEndAtMs: number } | null
	autoEndTimer: ReturnType<typeof setTimeout> | null
	farewellCheckTimer: ReturnType<typeof setInterval> | null
	autoEndSpeechFrames: number
	aiAutoEndCooldownUntilMs: number
	aiAutoEndDismissedTurnSeq: number
	liveTranslate: LiveTranslateRuntime
	sttUsage: Record<
		AudioTrack,
		{
			audioMs: number
			inputBytes: number
			outputChars: number
			sessionsOpened: number
			errors: number
			provider: string
			model: string
		}
	>
	diarUsage: {
		audioMs: number
		inputBytes: number
		sessionsOpened: number
		errors: number
		model: string
	}
	liveTranslateUsage: {
		audioMs: number
		inputBytes: number
		outputAudioMs: number
		outputBytes: number
		inputChars: number
		outputChars: number
		sessionsOpened: number
		errors: number
		latencyMsSum: number
		latencyCount: number
		model: string
	}
}

interface ParalinguisticJob {
	turnId: string
	wavPath: string
	text: string
	startMs: number
	endMs: number
	track: AudioTrack
	speaker: string
	destinationPolicy: AudioDestinationPolicy
	generation: number
}

interface ParalinguisticLane {
	generation: number
	active: number
	activeControllers: Set<AbortController>
	activeTurnIds: Set<string>
	inFlightSignatures: Set<string>
	analyzedSignatures: Set<string>
	pending: ParalinguisticJob[]
}

interface AiQueueState {
	running: boolean
	periodicScheduled: boolean
	forceConsolidation: boolean
	annotations: UserAnnotation[]
}

interface TranslationJob {
	turnId: string
	track: AudioTrack
	sourceText: string
	startMs: number
	endMs: number
	settings: TranslationSettings
	generation: number
	attempt?: number
}

interface TranslationLane {
	generation: number
	active: number
	pending: TranslationJob[]
	retryTimers: Set<ReturnType<typeof setTimeout>>
}

export interface OrchestratorOptions {
	vault: WorkspaceVault
	getSttProvider: () => SttProvider
	getBatchSttProvider?: () => Pick<
		SttProvider,
		'id' | 'modelName' | 'transcribeFile' | 'transcribeBuffer'
	> | null
	getLiveBatchSttProvider?: () => LiveBatchProvider | null
	getDecision2Client?: () => Decision2Client | null
	getLiteralCleanupClient?: () => LiteralCleanupClient | null
	getAudioDestinationPolicy?: () => AudioDestinationPolicy
	batchDeadlineMs?: number
	batchDiarWaitMaxMs?: number
	batchBarrierMaxWaitMs?: number
	getLlmProvider: () => LlmProvider
	getTranslationLlmProvider?: () => LlmProvider
	getDiarizationClient?: (input: {
		meetingId: string
		track: AudioTrack
		prefix: string
		onEvent: (event: DiarizationEvent) => void
		onClose?: (info: { code: number; intentional: boolean }) => void
	}) => Promise<DiarizationStreamClient | null>
	isParalinguisticsEnabled?: (input: {
		meetingId: string
		destinationPolicy: AudioDestinationPolicy
	}) => boolean
	analyzeTurnParalinguistics?: (input: {
		meetingId?: string
		destinationPolicy?: AudioDestinationPolicy
		wavPath: string
		startMs: number
		endMs: number
		track: AudioTrack
		speaker: string
		text?: string
		signal?: AbortSignal
		onUsage?: (info: { provider: string; inputTokens?: number; inputBytes?: number }) => void
	}) => Promise<TurnParalinguistics | null>
	transcribeRepairClip?: (input: {
		wavBuffer: Buffer
		clipLo: number
		clipHi: number
		hotwords?: string[]
		signal?: AbortSignal
	}) => Promise<{ text: string; model?: string } | null>
	getReasoningEffort?: () => ReasoningEffort
	getTranslationReasoningEffort?: () => ReasoningEffort
	getUiLocale?: () => UiLocale
	getLiveTranslateDefaults?: () => LiveTranslateSettings
	createLiveTranslateSession?: (input: {
		meetingId: string
		profile: LiveTranslateProfile
		targetLanguage: LiveTranslateLanguageCode
		voiceName: LiveTranslateVoiceName
		glossary: readonly string[]
		callbacks: LiveTranslateStreamCallbacks
	}) => LiveTranslateStreamSession
	isHelperPlaybackAvailable?: () => boolean
	onLiveTranslateAudio?: (meetingId: string, pcm16: Int16Array, sampleRate: number) => void
	translationConcurrency?: number
	onEvent?: (event: LiveWsEvent) => void
	helperWsUrl?: string
	periodicIntervalMs?: number
	firstTickDelayMs?: number
	mockAutoPulseMs?: number
	idleWarningMs?: number
	idleAutoEndMs?: number
	idleCheckIntervalMs?: number
	aiEndSilenceMs?: number
	aiAutoEndCountdownMs?: number
	aiAutoEndCooldownMs?: number
	sttReconnectBaseMs?: number
	maxSttReconnectAttempts?: number
}

export class MeetingOrchestrator {
	private readonly vault: WorkspaceVault
	private readonly getStt: () => SttProvider
	private readonly getBatchStt?: () => Pick<
		SttProvider,
		'id' | 'modelName' | 'transcribeFile' | 'transcribeBuffer'
	> | null
	private readonly getLiveBatchStt?: () => LiveBatchProvider | null
	private readonly getDecision2Client?: () => Decision2Client | null
	private readonly getLiteralCleanupClient?: () => LiteralCleanupClient | null
	private readonly getAudioDestinationPolicy?: () => AudioDestinationPolicy
	private readonly batchDeadlineMs?: number
	private readonly batchDiarWaitMaxMs?: number
	private readonly batchBarrierMaxWaitMs?: number
	private readonly getLlm: () => LlmProvider
	private readonly getTranslationLlm: () => LlmProvider
	private readonly getDiarizationClient?: OrchestratorOptions['getDiarizationClient']
	private readonly isParalinguisticsEnabledFn?: OrchestratorOptions['isParalinguisticsEnabled']
	private readonly analyzeTurnParalinguistics?: OrchestratorOptions['analyzeTurnParalinguistics']
	private readonly transcribeRepairClip?: OrchestratorOptions['transcribeRepairClip']
	private readonly getEffort: () => ReasoningEffort
	private readonly getTranslationEffort: () => ReasoningEffort
	private readonly getLocale: () => UiLocale
	private readonly getLiveTranslateDefaults?: () => LiveTranslateSettings
	private readonly createLiveTranslateSession?: OrchestratorOptions['createLiveTranslateSession']
	private readonly isHelperPlaybackAvailable?: () => boolean
	private readonly onLiveTranslateAudio?: (
		meetingId: string,
		pcm16: Int16Array,
		sampleRate: number,
	) => void
	private readonly translationConcurrency: number
	private readonly emit: (event: LiveWsEvent) => void
	private readonly helperWsUrl?: string
	private readonly periodicIntervalMs: number
	private readonly firstTickDelayMs: number
	private readonly mockAutoPulseMs: number
	private readonly idleWarningMs: number
	private readonly idleAutoEndMs: number
	private readonly idleCheckIntervalMs: number
	private readonly aiEndSilenceMs: number
	private readonly aiAutoEndCountdownMs: number
	private readonly aiAutoEndCooldownMs: number
	private readonly sttReconnectBaseMs: number
	private readonly maxSttReconnectAttempts: number
	private readonly sessions = new Map<string, ActiveSession>()
	private readonly activeCaptures = new Map<
		string,
		{
			generation: number
			phase: 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing'
			endPromise?: Promise<MeetingDetail>
		}
	>()
	private captureGenerationSeq = 0
	private readonly queues = new Map<string, AiQueueState>()
	private readonly translationLanes = new Map<string, TranslationLane>()
	private readonly paralinguisticLanes = new Map<string, ParalinguisticLane>()
	private readonly finalizing = new Map<string, Promise<void>>()
	private readonly discarded = new Set<string>()
	private readonly writeLocks = new Map<string, Promise<void>>()
	private readonly lifecycleLocks = new Map<string, Promise<void>>()
	private readonly finalizeFailed = new Set<string>()
	private readonly regenerating = new Set<string>()
	private readonly activeHotwordExtractions = new Map<string, Promise<string[]>>()
	private readonly takePreviews = new Map<
		string,
		{
			previewId: string
			meetingId: string
			turnId: string
			expectedRevision: number
			originalText: string
			previewText: string
			clip: TimelineClip
			createdAtMs: number
		}
	>()
	private closed = false
	private telemetrySeq = 0

	isRecordingActive(meetingId: string): boolean {
		return this.activeCaptures.has(meetingId)
	}

	runWithMeetingWriteLock<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
		return this.runWithWriteLock(meetingId, fn)
	}

	private runWithWriteLock<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
		const prev = this.writeLocks.get(meetingId) ?? Promise.resolve()
		const run = prev.then(fn, fn)
		const settled = run.then(
			() => undefined,
			() => undefined,
		)
		this.writeLocks.set(meetingId, settled)
		void settled.then(() => {
			if (this.writeLocks.get(meetingId) === settled) this.writeLocks.delete(meetingId)
		})
		return run
	}

	private runSerializedLifecycle<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
		const prev = this.lifecycleLocks.get(meetingId) ?? Promise.resolve()
		const run = prev.then(fn, fn)
		const settled = run.then(
			() => undefined,
			() => undefined,
		)
		this.lifecycleLocks.set(meetingId, settled)
		void settled.then(() => {
			if (this.lifecycleLocks.get(meetingId) === settled) this.lifecycleLocks.delete(meetingId)
		})
		return run
	}

	resolveEffectiveDestinationPolicy(meetingId: string): AudioDestinationPolicy {
		if (!this.vault.isCloudAudioAllowedForMeeting(meetingId)) {
			return 'local_only'
		}
		return this.getAudioDestinationPolicy?.() ?? 'cloud_allowed'
	}

	private resolveLiveBatchProvider(
		destinationPolicy: AudioDestinationPolicy,
		stt: SttProvider,
	): LiveBatchProvider | null {
		const isLocalProviderId = (id: string) =>
			id === 'kiwy-batch-stt' || id === 'kiwy' || id === 'kiwy-batch'
		const explicit = this.getLiveBatchStt?.() ?? null
		const batch = this.getBatchStt?.() ?? null
		const candidate: LiveBatchProvider | null =
			explicit ??
			(batch?.transcribeBuffer
				? (batch as LiveBatchProvider)
				: stt.transcribeBuffer && stt.id !== 'mock-stt'
					? (stt as LiveBatchProvider)
					: null)
		if (!candidate) return null
		if (destinationPolicy === 'local_only' && !isLocalProviderId(candidate.id)) {
			// Also check fallback local batch provider if primary stt was cloud
			if (batch?.transcribeBuffer && isLocalProviderId(batch.id)) {
				return batch as LiveBatchProvider
			}
			return null
		}
		return candidate
	}

	setInputMuted(meetingId: string, track: AudioTrack, muted: boolean): boolean {
		const session = this.sessions.get(meetingId)
		if (!session) return false
		session.inputMuted[track] = muted
		if (muted) {
			if (track === 'mic') session.micLevel = 0
			else session.remoteLevel = 0
			this.emit({
				type: 'audio_level',
				meetingId,
				mic: session.micLevel,
				remote: session.remoteLevel,
			})
		}
		return true
	}

	private getPreMeetingBrief(
		detail: Pick<MeetingSummary, 'id' | 'title' | 'agenda' | 'description' | 'attendees'>,
		maxContextChars = 3200,
	): FormattedPreMeetingBrief {
		const contextDoc = this.vault.readMeetingMarkdown(detail.id, 'context.md', {
			maxBytes: 24_000,
		})
		const contextDocs = this.vault.listMeetingDocs(detail.id, { kind: 'context' })
		const people = detail.attendees?.length ? this.vault.listPeople() : []
		return formatPreMeetingBriefForAi({
			title: detail.title,
			agenda: detail.agenda,
			description: detail.description,
			attendees: detail.attendees,
			people,
			contextMarkdown: contextDoc?.content ?? '',
			contextDocs,
			maxContextChars,
		})
	}

	buildMeetingHotwords(
		detail?:
			| (Partial<
					Pick<MeetingSummary, 'id' | 'title' | 'agenda' | 'description' | 'attendees' | 'metadata'>
			  > & {
					workspace?: Pick<WorkspaceDocument, 'entities'>
			  })
			| null,
	): string[] {
		const glossary = this.vault.getGlossary()
		if (!detail) return glossary
		const aiHotwords = extractAiHotwordsFromMetadata(detail.metadata)
		const contextDoc = detail.id
			? this.vault.readMeetingMarkdown(detail.id, 'context.md', { maxBytes: 24_000 })
			: null
		const contextDocs = detail.id ? this.vault.listMeetingDocs(detail.id, { kind: 'context' }) : []
		const people = detail.attendees?.length ? this.vault.listPeople() : []
		const deterministic = extractDeterministicHotwordsFromBrief({
			title: detail.title,
			agenda: detail.agenda,
			description: detail.description,
			attendees: detail.attendees,
			people,
			entities: detail.workspace?.entities,
			contextMarkdown: contextDoc?.content ?? '',
			contextDocs,
		})
		return mergeMeetingHotwords(
			[
				aiHotwords,
				deterministic.attendeeTerms,
				deterministic.entityTerms,
				deterministic.briefTerms,
				glossary,
			],
			200,
			{ allowStopwords: true },
		)
	}

	refreshSessionHotwords(meetingId: string): string[] {
		const detail = this.vault.getMeeting(meetingId)
		const hotwords = this.buildMeetingHotwords(detail)
		const session = this.sessions.get(meetingId)
		if (session) {
			session.micStt?.updateHotwords?.(hotwords)
			session.remoteStt?.updateHotwords?.(hotwords)
		}
		return hotwords
	}

	extractMeetingHotwords(meetingId: string, options?: { force?: boolean }): Promise<string[]> {
		const existing = this.activeHotwordExtractions.get(meetingId)
		if (existing && !options?.force) return existing
		const run = this.runExtractMeetingHotwords(meetingId, options).finally(() => {
			if (this.activeHotwordExtractions.get(meetingId) === run) {
				this.activeHotwordExtractions.delete(meetingId)
			}
		})
		this.activeHotwordExtractions.set(meetingId, run)
		return run
	}

	private async runExtractMeetingHotwords(
		meetingId: string,
		options?: { force?: boolean },
	): Promise<string[]> {
		if (this.closed || this.discarded.has(meetingId)) return []
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return []
		const brief = this.getPreMeetingBrief(detail, 3200)
		const existingAiHotwords = extractAiHotwordsFromMetadata(detail.metadata)
		const prevFingerprint =
			typeof detail.metadata?.aiHotwordsFingerprint === 'string'
				? detail.metadata.aiHotwordsFingerprint
				: undefined
		if (!brief.hasMaterials) return existingAiHotwords
		if (!options?.force && existingAiHotwords.length > 0 && prevFingerprint === brief.fingerprint) {
			this.refreshSessionHotwords(meetingId)
			return existingAiHotwords
		}

		const contextDoc = this.vault.readMeetingMarkdown(detail.id, 'context.md', {
			maxBytes: 24_000,
		})
		const contextDocs = this.vault.listMeetingDocs(detail.id, { kind: 'context' })
		const people = detail.attendees?.length ? this.vault.listPeople() : []
		const deterministic = extractDeterministicHotwordsFromBrief({
			title: detail.title,
			agenda: detail.agenda,
			description: detail.description,
			attendees: detail.attendees,
			people,
			entities: detail.workspace.entities,
			contextMarkdown: contextDoc?.content ?? '',
			contextDocs,
		})

		const systemPrompt =
			'Extract high-signal speech-recognition (STT) hotwords from pre-meeting materials and attendee roster. Output STRICT JSON only: {"hotwords": string[]}. Include participant full names and English/Chinese aliases or first names likely spoken aloud, product/project/team codenames, internal acronyms, domain jargon, and organization names (max 40 items, ordered by transcription difficulty/importance). Exclude generic words, dates, URLs, and full sentences.'
		const userPrompt = [
			`Meeting Title: ${detail.title}`,
			...(detail.description ? [`Description: ${detail.description}`] : []),
			...(detail.agenda ? [`Agenda: ${detail.agenda}`] : []),
			...(brief.attendeesBlock ? [`Attendees:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`Pre-Meeting Context:\n${brief.contextBlock}`] : []),
		].join('\n\n')

		const telemetryId = this.emitTelemetry({
			kind: 'workspace',
			status: 'running',
			label: '提取会议热词…',
			meetingId,
		})
		const t0 = performance.now()
		const llm = this.getLlm()
		let llmUsage: LlmTokenUsage | undefined
		let llmTerms: string[] = []
		let failed = false
		try {
			const raw = await llm.generateText({
				systemPrompt,
				userPrompt,
				reasoningEffort: 'low',
				onUsage: (u) => {
					llmUsage = u
				},
			})
			llmTerms = parseExtractedHotwordsJson(raw)
			const latencyMs = Math.round(performance.now() - t0)
			this.recordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: 'extract_hotwords',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: llmTerms.length > 0 ? 'ok' : 'fallback',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				outputChars: raw.length,
				latencyMs,
			})
		} catch (err) {
			failed = true
			const latencyMs = Math.round(performance.now() - t0)
			this.recordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: 'extract_hotwords',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputChars: systemPrompt.length + userPrompt.length,
				latencyMs,
			})
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'fallback',
				label: '热词提取降级为本地规则',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
				meetingId,
			})
		}

		const merged = mergeMeetingHotwords(
			[llmTerms, deterministic.attendeeTerms, deterministic.briefTerms, existingAiHotwords],
			50,
		)
		if (this.closed || this.discarded.has(meetingId)) return merged

		if (merged.length > 0) {
			const updated = this.vault.updateMeetingAiHotwords(meetingId, merged, brief.fingerprint)
			if (updated) {
				this.emit({ type: 'meeting_status', meeting: updated })
			}
		}
		if (!failed) {
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'ok',
				label: merged.length > 0 ? `已提取 ${merged.length} 个会议热词` : '无额外会议热词',
				detail: merged.slice(0, 6).join(', ') || undefined,
				latencyMs: Math.round(performance.now() - t0),
				meetingId,
			})
		}
		this.refreshSessionHotwords(meetingId)
		return merged
	}

	isMeetingNotesReady(
		meetingId: string,
		status: MeetingStatus,
		notes: PostMeetingNotes | undefined,
		rosoProgress?: RosoProgressState,
	): boolean {
		return (
			status === 'completed' &&
			!this.activeCaptures.has(meetingId) &&
			!this.sessions.has(meetingId) &&
			!this.finalizing.has(meetingId) &&
			!this.regenerating.has(meetingId) &&
			!this.finalizeFailed.has(meetingId) &&
			!rosoProgress?.notesStale &&
			isPostMeetingNotesPopulated(notes)
		)
	}

	getMeetingLifecycle(
		meetingId: string,
		preloaded?: {
			summary?: MeetingSummary
			notes?: PostMeetingNotes
			rosoProgress?: RosoProgressState
		},
	): MeetingLifecycleFlags | null {
		const summary = preloaded?.summary ?? this.vault.getMeetingSummary(meetingId)
		if (!summary) return null
		let notes = preloaded?.notes
		let rosoProgress = preloaded?.rosoProgress
		if (notes === undefined) {
			const doc = this.vault.getMeetingDocumentsByIds([meetingId]).get(meetingId)
			notes = doc?.notes
			rosoProgress = rosoProgress ?? doc?.rosoProgress
		}
		const capture = this.activeCaptures.get(meetingId)
		const hasSession = this.sessions.has(meetingId) || capture?.phase === 'starting'
		const starting = capture?.phase === 'starting' || (hasSession && summary.status === 'pre')
		const finalizing =
			capture?.phase === 'draining' ||
			capture?.phase === 'finalizing' ||
			this.finalizing.has(meetingId) ||
			this.regenerating.has(meetingId)
		const notesReady = this.isMeetingNotesReady(meetingId, summary.status, notes, rosoProgress)
		const editableForPreSync = !this.activeCaptures.has(meetingId) && !finalizing
		return {
			starting,
			finalizing,
			notesReady,
			editableForPreSync,
		}
	}

	enrichMeetingSummariesWithLifecycle(summaries: readonly MeetingSummary[]): MeetingSummary[] {
		if (summaries.length === 0) return []
		const docs = this.vault.getMeetingDocumentsByIds(summaries.map((s) => s.id))
		return summaries.map((summary) => {
			const doc = docs.get(summary.id)
			const lifecycle = this.getMeetingLifecycle(summary.id, {
				summary,
				notes: doc?.notes,
				rosoProgress: doc?.rosoProgress,
			})
			const recordingActive = this.isRecordingActive(summary.id)
			return lifecycle
				? { ...summary, recordingActive, lifecycle }
				: { ...summary, recordingActive }
		})
	}

	constructor(options: OrchestratorOptions) {
		this.vault = options.vault
		this.getStt = options.getSttProvider
		this.getBatchStt = options.getBatchSttProvider
		this.getLiveBatchStt = options.getLiveBatchSttProvider
		this.getDecision2Client = options.getDecision2Client
		this.getLiteralCleanupClient = options.getLiteralCleanupClient
		this.getAudioDestinationPolicy = options.getAudioDestinationPolicy
		this.batchDeadlineMs = options.batchDeadlineMs
		this.batchDiarWaitMaxMs = options.batchDiarWaitMaxMs
		this.batchBarrierMaxWaitMs = options.batchBarrierMaxWaitMs
		this.getLlm = options.getLlmProvider
		this.getTranslationLlm = options.getTranslationLlmProvider ?? options.getLlmProvider
		this.getDiarizationClient = options.getDiarizationClient
		this.isParalinguisticsEnabledFn = options.isParalinguisticsEnabled
		this.analyzeTurnParalinguistics = options.analyzeTurnParalinguistics
		this.transcribeRepairClip = options.transcribeRepairClip
		this.getEffort = options.getReasoningEffort ?? (() => 'medium')
		this.getTranslationEffort = options.getTranslationReasoningEffort ?? (() => 'low')
		this.getLocale = options.getUiLocale ?? (() => 'zh')
		this.getLiveTranslateDefaults = options.getLiveTranslateDefaults
		this.createLiveTranslateSession = options.createLiveTranslateSession
		this.isHelperPlaybackAvailable = options.isHelperPlaybackAvailable
		this.onLiveTranslateAudio = options.onLiveTranslateAudio
		this.translationConcurrency = Math.max(1, options.translationConcurrency ?? 3)
		this.emit = options.onEvent ?? (() => {})
		this.helperWsUrl = options.helperWsUrl
		this.periodicIntervalMs = Math.max(50, options.periodicIntervalMs ?? DEFAULT_ROSO_PERIODIC_MS)
		this.firstTickDelayMs = Math.max(25, options.firstTickDelayMs ?? DEFAULT_ROSO_FIRST_DELAY_MS)
		this.mockAutoPulseMs = options.mockAutoPulseMs ?? 0
		this.idleWarningMs = Math.max(0, options.idleWarningMs ?? DEFAULT_IDLE_WARNING_MS)
		this.idleAutoEndMs = Math.max(
			this.idleWarningMs > 0 ? this.idleWarningMs + 20 : 0,
			options.idleAutoEndMs ?? DEFAULT_IDLE_AUTO_END_MS,
		)
		this.idleCheckIntervalMs = Math.max(
			15,
			options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_INTERVAL_MS,
		)
		this.aiEndSilenceMs = Math.max(0, options.aiEndSilenceMs ?? DEFAULT_AI_END_SILENCE_MS)
		this.aiAutoEndCountdownMs = Math.max(
			50,
			options.aiAutoEndCountdownMs ?? DEFAULT_AI_AUTO_END_COUNTDOWN_MS,
		)
		this.aiAutoEndCooldownMs = Math.max(
			0,
			options.aiAutoEndCooldownMs ?? DEFAULT_AI_AUTO_END_COOLDOWN_MS,
		)
		this.sttReconnectBaseMs = Math.max(
			10,
			options.sttReconnectBaseMs ?? DEFAULT_STT_RECONNECT_BASE_MS,
		)
		this.maxSttReconnectAttempts = Math.max(
			1,
			options.maxSttReconnectAttempts ?? MAX_STT_RECONNECT_ATTEMPTS,
		)
	}

	private clearPeriodicTimer(session: ActiveSession): void {
		if (session.periodicTimer) {
			clearTimeout(session.periodicTimer)
			session.periodicTimer = null
		}
	}

	private clearIdleTimer(session: ActiveSession): void {
		if (session.idleTimer) {
			clearInterval(session.idleTimer)
			session.idleTimer = null
		}
	}

	private clearAutoEndState(session: ActiveSession, emitCleared = false): void {
		if (session.autoEndTimer) {
			clearTimeout(session.autoEndTimer)
			session.autoEndTimer = null
		}
		if (session.farewellCheckTimer) {
			clearInterval(session.farewellCheckTimer)
			session.farewellCheckTimer = null
		}
		const hadPrompt = session.autoEndPrompt !== null
		session.farewellCueAtMs = null
		session.pendingAiEnd = null
		session.autoEndPrompt = null
		session.autoEndSpeechFrames = 0
		if (emitCleared && hadPrompt) {
			this.emit({ type: 'auto_end_cleared', meetingId: session.meetingId })
		}
	}

	private armFarewellCheckTimer(session: ActiveSession): void {
		if (this.aiEndSilenceMs <= 0 || session.farewellCheckTimer) return
		const intervalMs = Math.min(1000, Math.max(25, Math.floor(this.aiEndSilenceMs / 4)))
		session.farewellCheckTimer = setInterval(() => {
			if (
				session.paused ||
				this.discarded.has(session.meetingId) ||
				this.sessions.get(session.meetingId) !== session
			) {
				this.clearAutoEndState(session, false)
				return
			}
			if (!session.pendingAiEnd && session.farewellCueAtMs === null) {
				if (session.farewellCheckTimer) {
					clearInterval(session.farewellCheckTimer)
					session.farewellCheckTimer = null
				}
				return
			}
			const now = Date.now()
			const silentMs =
				now - Math.max(session.lastAudioActivityAtMs, session.lastTranscriptActivityAtMs)
			if (silentMs < this.aiEndSilenceMs) return

			if (session.pendingAiEnd) {
				const pending = session.pendingAiEnd
				session.pendingAiEnd = null
				session.farewellCueAtMs = null
				if (session.farewellCheckTimer) {
					clearInterval(session.farewellCheckTimer)
					session.farewellCheckTimer = null
				}
				if (
					now >= session.aiAutoEndCooldownUntilMs &&
					session.turnSeq > session.aiAutoEndDismissedTurnSeq &&
					!session.autoEndPrompt
				) {
					this.openAutoEndPrompt(session, pending.reason)
				}
				return
			}

			if (session.farewellCueAtMs !== null) {
				session.farewellCueAtMs = null
				if (session.farewellCheckTimer) {
					clearInterval(session.farewellCheckTimer)
					session.farewellCheckTimer = null
				}
				if (
					session.dirtyTurnsSinceTick > 0 &&
					now >= session.aiAutoEndCooldownUntilMs &&
					session.turnSeq > session.aiAutoEndDismissedTurnSeq &&
					!session.autoEndPrompt
				) {
					this.scheduleWorkspaceTick(session.meetingId)
				}
			}
		}, intervalMs)
		session.farewellCheckTimer.unref?.()
	}

	private openAutoEndPrompt(session: ActiveSession, reason: string): void {
		if (
			session.paused ||
			session.autoEndPrompt ||
			this.discarded.has(session.meetingId) ||
			this.sessions.get(session.meetingId) !== session
		) {
			return
		}
		const now = Date.now()
		const countdownSec = Math.max(1, Math.ceil(this.aiAutoEndCountdownMs / 1000))
		const autoEndAtMs = now + this.aiAutoEndCountdownMs
		session.autoEndPrompt = { reason, autoEndAtMs }
		session.autoEndSpeechFrames = 0
		session.pendingAiEnd = null
		session.farewellCueAtMs = null
		if (session.farewellCheckTimer) {
			clearInterval(session.farewellCheckTimer)
			session.farewellCheckTimer = null
		}
		this.emit({
			type: 'auto_end_prompt',
			meetingId: session.meetingId,
			reason,
			countdownSec,
			autoEndAtMs,
		})
		this.emitTelemetry({
			kind: 'workspace',
			status: 'wait',
			label: 'AI 检测到会议结束',
			detail: reason.slice(0, 80),
			meetingId: session.meetingId,
		})
		session.autoEndTimer = setTimeout(() => {
			session.autoEndTimer = null
			if (
				session.paused ||
				!session.autoEndPrompt ||
				this.discarded.has(session.meetingId) ||
				this.sessions.get(session.meetingId) !== session
			) {
				return
			}
			const activeReason = session.autoEndPrompt.reason
			const idleSec = Math.max(
				1,
				Math.round(
					(Date.now() -
						Math.max(session.lastAudioActivityAtMs, session.lastTranscriptActivityAtMs)) /
						1000,
				),
			)
			this.clearAutoEndState(session, false)
			this.clearIdleTimer(session)
			session.idleWarningEmitted = false
			this.emit({
				type: 'meeting_auto_ended',
				meetingId: session.meetingId,
				reason: 'ai_farewell',
				idleSec,
				summaryReason: activeReason,
			})
			this.emitTelemetry({
				kind: 'workspace',
				status: 'ok',
				label: 'AI 自动结束并总结会议',
				detail: activeReason.slice(0, 80),
				meetingId: session.meetingId,
			})
			void this.endMeeting(session.meetingId, { asyncFinalize: true }).catch(() => {})
		}, this.aiAutoEndCountdownMs)
		session.autoEndTimer.unref?.()
	}

	private clearSttReconnectTimers(session: ActiveSession): void {
		for (const timer of session.sttReconnectTimers) {
			clearTimeout(timer)
		}
		session.sttReconnectTimers.clear()
		session.micReconnecting = false
		session.remoteReconnecting = false
		session.micPendingPcm.length = 0
		session.remotePendingPcm.length = 0
	}

	private clearHelperReconnectTimer(session: ActiveSession): void {
		if (session.helperReconnectTimer) {
			clearTimeout(session.helperReconnectTimer)
			session.helperReconnectTimer = null
		}
		session.helperReconnectAttempts = 0
	}

	private armIdleTimer(session: ActiveSession): void {
		this.clearIdleTimer(session)
		if (this.idleWarningMs <= 0 || this.idleAutoEndMs <= 0) return
		session.idleTimer = setInterval(() => {
			if (
				session.paused ||
				this.discarded.has(session.meetingId) ||
				this.sessions.get(session.meetingId) !== session
			) {
				this.clearIdleTimer(session)
				return
			}
			const now = Date.now()
			const idleMs = now - session.lastTranscriptActivityAtMs
			if (idleMs >= this.idleAutoEndMs) {
				this.clearIdleTimer(session)
				session.idleWarningEmitted = false
				const idleSec = Math.round(idleMs / 1000)
				this.emit({
					type: 'meeting_auto_ended',
					meetingId: session.meetingId,
					reason: 'idle_timeout',
					idleSec,
				})
				this.emitTelemetry({
					kind: 'stt',
					status: 'fallback',
					label: '静默超时 · 自动结束会议',
					detail: `连续 ${Math.max(1, Math.round(idleSec / 60))} 分钟无新转录`,
					meetingId: session.meetingId,
				})
				void this.endMeeting(session.meetingId, { asyncFinalize: true }).catch(() => {})
				return
			}
			if (idleMs >= this.idleWarningMs) {
				session.idleWarningEmitted = true
				const idleSec = Math.round(idleMs / 1000)
				const autoEndAtMs = session.lastTranscriptActivityAtMs + this.idleAutoEndMs
				const autoEndInSec = Math.max(1, Math.ceil((autoEndAtMs - now) / 1000))
				this.emit({
					type: 'idle_warning',
					meetingId: session.meetingId,
					idleSec,
					autoEndInSec,
					autoEndAtMs,
				})
			}
		}, this.idleCheckIntervalMs)
		session.idleTimer.unref?.()
	}

	private markTranscriptActivity(session: ActiveSession): void {
		const now = Date.now()
		session.lastTranscriptActivityAtMs = now
		session.lastAudioActivityAtMs = now
		if (session.idleWarningEmitted) {
			session.idleWarningEmitted = false
			this.emit({ type: 'idle_cleared', meetingId: session.meetingId })
		}
		if (session.autoEndPrompt) {
			this.clearAutoEndState(session, true)
		}
	}

	keepAliveMeeting(meetingId: string): boolean {
		const session = this.sessions.get(meetingId)
		if (!session || session.paused) return false
		this.markTranscriptActivity(session)
		this.clearAutoEndState(session, true)
		session.aiAutoEndCooldownUntilMs = Date.now() + this.aiAutoEndCooldownMs
		session.aiAutoEndDismissedTurnSeq = session.turnSeq
		return true
	}

	listActiveAutoEndPrompts(): Array<Extract<LiveWsEvent, { type: 'auto_end_prompt' }>> {
		const out: Array<Extract<LiveWsEvent, { type: 'auto_end_prompt' }>> = []
		const now = Date.now()
		for (const session of this.sessions.values()) {
			if (session.paused || !session.autoEndPrompt) continue
			const remainingSec = Math.max(1, Math.ceil((session.autoEndPrompt.autoEndAtMs - now) / 1000))
			out.push({
				type: 'auto_end_prompt',
				meetingId: session.meetingId,
				reason: session.autoEndPrompt.reason,
				countdownSec: remainingSec,
				autoEndAtMs: session.autoEndPrompt.autoEndAtMs,
			})
		}
		return out
	}

	private resolveEffectiveSpeaker(
		session: ActiveSession | undefined,
		track: AudioTrack,
		rawSpeaker: string,
		entities: readonly WorkspaceEntity[],
	): string {
		const cleanRaw = sanitizeSpeakerLabel(rawSpeaker)
		const cleanBase = cleanRaw.replace(/\s*\([^)]*\)\s*$/, '').trim()
		if (session) {
			const trackOverrides = session.speakerOverrides[track]
			const direct = trackOverrides.get(cleanRaw) ?? trackOverrides.get(cleanBase)
			if (direct) {
				return resolveTargetSpeakerDisplay(direct, entities)
			}
		}
		return formatSpeakerWithEntities(cleanRaw, entities)
	}

	overrideLiveSpeaker(
		meetingId: string,
		input: {
			track: AudioTrack
			currentSpeaker?: string
			targetSpeaker: string
			applyToRecentRun?: boolean
			scope?: 'recent_run' | 'all_matching' | 'single_turn' | 'future_only'
			turnId?: string
			personId?: string
		},
	): {
		meeting: MeetingDetail
		updatedCount: number
		targetSpeaker: string
		matchedPerson?: PersonProfile
	} {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const cleanTarget = input.targetSpeaker.trim()
		if (!cleanTarget) {
			throw new Error('Target speaker is required')
		}

		const people = this.vault.listPeople()
		const explicitPerson = input.personId?.trim()
			? (this.vault.getPerson(input.personId.trim()) ?? null)
			: null
		const matchedPerson =
			explicitPerson ?? matchPersonInDirectory(cleanTarget, people, detail.attendees)

		let targetDisplay: string
		if (matchedPerson) {
			if (/^(?:我|Me)$/i.test(cleanTarget)) {
				targetDisplay = cleanTarget
			} else if (/^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(cleanTarget)) {
				targetDisplay = buildSpeakerDisplayForPerson(cleanTarget, matchedPerson.name)
			} else if (
				input.currentSpeaker?.trim() &&
				/^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\(|$)/i.test(input.currentSpeaker.trim())
			) {
				targetDisplay = buildSpeakerDisplayForPerson(input.currentSpeaker, matchedPerson.name)
			} else {
				targetDisplay = resolveTargetSpeakerDisplay(matchedPerson.name, detail.workspace.entities)
			}
		} else {
			targetDisplay = resolveTargetSpeakerDisplay(cleanTarget, detail.workspace.entities)
		}
		if (!targetDisplay) {
			throw new Error('Target speaker is required')
		}

		const session = this.sessions.get(meetingId)
		const effectiveScope =
			input.scope ??
			(input.turnId
				? 'single_turn'
				: input.applyToRecentRun === false
					? 'future_only'
					: session
						? 'recent_run'
						: 'all_matching')

		const explicitDisplay = input.currentSpeaker?.trim() || ''
		const explicitBase = explicitDisplay.replace(/\s*\([^)]*\)\s*$/, '').trim()
		const overrideKeysToUpdate = new Set<string>()
		if (session) {
			const trackOverrides = session.speakerOverrides[input.track]
			if (explicitDisplay) {
				// Prefer the active raw voice on THIS track when its rendered display matches explicitDisplay
				const lastRaw = session.lastRawSpeakerByTrack[input.track]?.trim() || ''
				const lastBase = lastRaw.replace(/\s*\([^)]*\)\s*$/, '').trim()
				const lastResolved = lastRaw
					? this.resolveEffectiveSpeaker(session, input.track, lastRaw, detail.workspace.entities)
					: ''
				const lastMatches =
					Boolean(lastRaw) &&
					(lastRaw === explicitDisplay ||
						lastBase === explicitBase ||
						lastResolved === explicitDisplay ||
						lastResolved === explicitBase)

				if (explicitBase && trackOverrides.has(explicitBase)) {
					overrideKeysToUpdate.add(explicitBase)
				} else if (lastMatches && effectiveScope !== 'all_matching') {
					overrideKeysToUpdate.add(lastRaw)
					if (lastBase) overrideKeysToUpdate.add(lastBase)
				} else {
					const matchedTrackKeys: string[] = []
					for (const [k, mapped] of trackOverrides.entries()) {
						const mappedResolved = resolveTargetSpeakerDisplay(mapped, detail.workspace.entities)
						if (
							mapped === explicitDisplay ||
							mapped === explicitBase ||
							mappedResolved === explicitDisplay ||
							mappedResolved === explicitBase
						) {
							matchedTrackKeys.push(k)
						}
					}
					if (matchedTrackKeys.length > 0) {
						if (effectiveScope === 'all_matching') {
							for (const k of matchedTrackKeys) overrideKeysToUpdate.add(k)
						} else {
							overrideKeysToUpdate.add(matchedTrackKeys[matchedTrackKeys.length - 1]!)
						}
					}
					if (lastMatches) {
						overrideKeysToUpdate.add(lastRaw)
						if (lastBase) overrideKeysToUpdate.add(lastBase)
					}
					if (overrideKeysToUpdate.size === 0 && explicitBase) {
						overrideKeysToUpdate.add(explicitBase)
					}
				}
			} else {
				const activeRaw =
					session.lastRawSpeakerByTrack[input.track]?.trim() ||
					(input.track === 'mic' ? '我' : '远端')
				const activeBase = activeRaw.replace(/\s*\([^)]*\)\s*$/, '').trim()
				if (activeRaw) overrideKeysToUpdate.add(activeRaw)
				if (activeBase) overrideKeysToUpdate.add(activeBase)
			}
		}

		let updatedCount = 0
		let touchedTail = effectiveScope === 'future_only' || effectiveScope === 'recent_run'

		if (effectiveScope !== 'future_only' && detail.turns.length > 0) {
			const nextTurns = [...detail.turns]
			const speakerUpdates: Array<{ id: string; speaker: string }> = []
			const lastTrackIdx = (() => {
				for (let i = nextTurns.length - 1; i >= 0; i--) {
					if (nextTurns[i]?.track === input.track) return i
				}
				return -1
			})()

			if (effectiveScope === 'single_turn' && input.turnId) {
				const idx = nextTurns.findIndex((t) => t.id === input.turnId)
				const turn = idx >= 0 ? nextTurns[idx] : undefined
				if (turn) {
					if (idx === lastTrackIdx) touchedTail = true
					if (turn.speaker !== targetDisplay) {
						nextTurns[idx] = { ...turn, speaker: targetDisplay }
						speakerUpdates.push({ id: turn.id, speaker: targetDisplay })
						updatedCount = 1
					}
				}
			} else if (effectiveScope === 'all_matching') {
				const matchSpeaker = input.currentSpeaker?.trim()
				for (let i = 0; i < nextTurns.length; i++) {
					const turn = nextTurns[i]
					if (!turn || turn.track !== input.track) continue
					if (matchSpeaker && turn.speaker !== matchSpeaker) continue
					if (i === lastTrackIdx) touchedTail = true
					if (turn.speaker !== targetDisplay) {
						nextTurns[i] = { ...turn, speaker: targetDisplay }
						speakerUpdates.push({ id: turn.id, speaker: targetDisplay })
						updatedCount += 1
					}
				}
			} else {
				const matchSpeaker = input.currentSpeaker?.trim()
				let targetOldSpeaker = matchSpeaker || ''
				for (let i = nextTurns.length - 1; i >= 0; i--) {
					const turn = nextTurns[i]
					if (!turn || turn.track !== input.track) continue
					if (!targetOldSpeaker) {
						targetOldSpeaker = turn.speaker
					}
					const turnBase = turn.speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
					const oldBase = targetOldSpeaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
					const sameRun =
						turn.speaker === targetOldSpeaker || (Boolean(oldBase) && turnBase === oldBase)
					if (!sameRun) break
					if (turn.speaker !== targetDisplay) {
						nextTurns[i] = { ...turn, speaker: targetDisplay }
						speakerUpdates.push({ id: turn.id, speaker: targetDisplay })
						updatedCount += 1
					}
				}
			}

			if (updatedCount > 0) {
				const persisted = this.vault.updateTurnSpeakersBatch(meetingId, speakerUpdates, {
					deferDerived: Boolean(session && !session.paused),
				})
				this.emit({ type: 'transcript_updated', meetingId, turns: persisted })
			}
		}

		if (session && touchedTail) {
			const trackOverrides = session.speakerOverrides[input.track]
			for (const key of overrideKeysToUpdate) {
				trackOverrides.set(key, targetDisplay)
			}
		}

		if (matchedPerson) {
			this.vault.linkPersonToMeeting(meetingId, matchedPerson.id)
			this.refreshSessionHotwords(meetingId)
		}

		return {
			meeting: this.vault.getMeeting(meetingId) as MeetingDetail,
			updatedCount,
			targetSpeaker: targetDisplay,
			...(matchedPerson ? { matchedPerson } : {}),
		}
	}

	private armPeriodicTimer(session: ActiveSession, delayMs: number): void {
		this.clearPeriodicTimer(session)
		const safeDelay = Math.max(25, delayMs)
		session.nextTickAtMs = Date.now() + safeDelay
		session.periodicTimer = setTimeout(() => {
			session.periodicTimer = null
			this.handlePeriodicTimer(session.meetingId)
		}, safeDelay)
		session.periodicTimer.unref?.()
	}

	private computeCountdownSec(meetingId: string): number {
		const session = this.sessions.get(meetingId)
		if (!session || session.paused || session.nextTickAtMs <= 0) {
			return Math.max(1, Math.round(this.periodicIntervalMs / 1000))
		}
		return Math.max(0, Math.ceil((session.nextTickAtMs - Date.now()) / 1000))
	}

	private handlePeriodicTimer(meetingId: string): void {
		if (this.discarded.has(meetingId)) return
		const session = this.sessions.get(meetingId)
		if (!session || session.paused) return

		this.armPeriodicTimer(session, this.periodicIntervalMs)

		if (session.dirtyTurnsSinceTick === 0 && !this.vault.hasPendingWorkspaceWork(meetingId)) {
			this.emit({
				type: 'ai_status',
				meetingId,
				busy: false,
				label: '监听中',
				countdown: this.computeCountdownSec(meetingId),
			})
			return
		}

		session.hasRunFirstTick = true
		session.dirtyTurnsSinceTick = 0
		this.scheduleWorkspaceTick(meetingId)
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

	private recordUsage(input: UsageEventInput): void {
		if (input.meetingId && this.discarded.has(input.meetingId)) return
		const saved = this.vault.recordUsage(input)
		if (saved) {
			this.emit({ type: 'usage_updated', meetingId: saved.meetingId })
		}
	}

	private flushSttUsage(session: ActiveSession, targetTrack?: AudioTrack): void {
		const tracks: AudioTrack[] = targetTrack ? [targetTrack] : ['mic', 'remote']
		for (const track of tracks) {
			const acc = session.sttUsage[track]
			if (
				acc.sessionsOpened === 0 &&
				acc.audioMs === 0 &&
				acc.outputChars === 0 &&
				acc.errors === 0
			) {
				continue
			}
			const snapshot = { ...acc }
			acc.audioMs = 0
			acc.inputBytes = 0
			acc.outputChars = 0
			acc.sessionsOpened = 0
			acc.errors = 0
			this.recordUsage({
				meetingId: session.meetingId,
				category: 'stt_stream',
				operation: `stream_${track}`,
				provider: snapshot.provider,
				model: snapshot.model,
				status: snapshot.errors > 0 && snapshot.outputChars === 0 ? 'error' : 'ok',
				requestCount: Math.max(1, snapshot.sessionsOpened),
				outputChars: snapshot.outputChars,
				audioMs: snapshot.audioMs,
				inputBytes: snapshot.inputBytes,
			})
		}
	}

	private flushDiarUsage(session: ActiveSession): void {
		const acc = session.diarUsage
		if (acc.sessionsOpened === 0 && acc.audioMs === 0 && acc.errors === 0) return
		const snapshot = { ...acc }
		acc.audioMs = 0
		acc.inputBytes = 0
		acc.sessionsOpened = 0
		acc.errors = 0
		this.recordUsage({
			meetingId: session.meetingId,
			category: 'diarization',
			operation: `diarize_${session.diarTrack}`,
			provider: 'kiwy',
			model: snapshot.model,
			status: snapshot.errors > 0 && snapshot.audioMs === 0 ? 'error' : 'ok',
			requestCount: Math.max(1, snapshot.sessionsOpened),
			audioMs: snapshot.audioMs,
			inputBytes: snapshot.inputBytes,
		})
	}

	private flushLiveTranslateUsage(session: ActiveSession): void {
		const acc = session.liveTranslateUsage
		if (
			acc.sessionsOpened === 0 &&
			acc.audioMs === 0 &&
			acc.outputAudioMs === 0 &&
			acc.outputChars === 0 &&
			acc.errors === 0
		) {
			return
		}
		const snapshot = { ...acc }
		acc.audioMs = 0
		acc.inputBytes = 0
		acc.outputAudioMs = 0
		acc.outputBytes = 0
		acc.inputChars = 0
		acc.outputChars = 0
		acc.sessionsOpened = 0
		acc.errors = 0
		acc.latencyMsSum = 0
		acc.latencyCount = 0
		this.recordUsage({
			meetingId: session.meetingId,
			category: 'live_translate',
			operation: 'live_interpret',
			provider: 'gemini',
			model: snapshot.model,
			status: snapshot.errors > 0 && snapshot.outputAudioMs === 0 ? 'error' : 'ok',
			requestCount: Math.max(1, snapshot.sessionsOpened),
			inputChars: snapshot.inputChars,
			outputChars: snapshot.outputChars,
			audioMs: snapshot.audioMs,
			outputAudioMs: snapshot.outputAudioMs,
			inputBytes: snapshot.inputBytes,
			outputBytes: snapshot.outputBytes,
			latencyMs:
				snapshot.latencyCount > 0 ? Math.round(snapshot.latencyMsSum / snapshot.latencyCount) : 0,
		})
	}

	isRecording(meetingId: string): boolean {
		const s = this.sessions.get(meetingId)
		return Boolean(s && !s.paused)
	}

	async startMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.startMeetingInner(meetingId))
	}

	private async startMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (this.regenerating.has(meetingId)) {
			throw new OpenPlatformConflictError(
				'NOTES_REGENERATION_IN_PROGRESS',
				'Cannot start recording while post-meeting notes are regenerating',
			)
		}
		const existingCapture = this.activeCaptures.get(meetingId)
		if (existingCapture?.phase === 'draining' || existingCapture?.phase === 'finalizing') {
			throw new OpenPlatformConflictError(
				'CAPTURE_FINALIZING',
				'Cannot start recording while previous capture is finalizing',
			)
		}
		this.discarded.delete(meetingId)
		const existing = this.sessions.get(meetingId)
		if (existing) {
			if (existing.paused) return this.resumeMeetingInner(meetingId)
			return detail
		}
		if (existingCapture?.phase === 'starting') {
			return detail
		}

		const captureToken = {
			generation: ++this.captureGenerationSeq,
			phase: 'starting' as 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing',
		}
		this.activeCaptures.set(meetingId, captureToken)

		let micWriter: IncrementalWavWriter | null = null
		let remoteWriter: IncrementalWavWriter | null = null
		let session: ActiveSession | null = null
		let stt!: SttProvider
		try {
			const destinationPolicy = this.resolveEffectiveDestinationPolicy(meetingId)
			if (destinationPolicy === 'local_only') {
				// Stamp persisted local_only anchor in BOTH meeting_capture_journal & meeting metadata (fail-closed across restarts/sync)
				this.vault.stampMeetingLocalOnlyPolicy(meetingId)
				this.vault.recordCaptureJournalOutcome(meetingId, {
					track: detail.mode === 'mic' ? 'mic' : 'remote',
					region: 0,
					loSample: 0,
					hiSample: 0,
					windowHash: computeCaptureWindowHash({
						track: detail.mode === 'mic' ? 'mic' : 'remote',
						region: 0,
						loSample: 0,
						hiSample: 0,
						outcome: 'muted',
					}),
					outcome: 'muted',
					settledToSample: 0,
					destinationPolicy: 'local_only',
				})
			}

			stt = this.getStt()
			const hotwords = this.buildMeetingHotwords(detail)
			const shouldAppendAudio =
				detail.status === 'completed' ||
				detail.status === 'paused' ||
				detail.durationSec > 0 ||
				detail.turns.length > 0
			micWriter =
				detail.mode === 'dual' || detail.mode === 'mic'
					? new IncrementalWavWriter(this.vault.audioPath(detail.dirName, 'mic'), 16000, 1, {
							append: shouldAppendAudio,
						})
					: null
			remoteWriter =
				detail.mode === 'dual' || detail.mode === 'remote'
					? new IncrementalWavWriter(this.vault.audioPath(detail.dirName, 'remote'), 16000, 1, {
							append: shouldAppendAudio,
						})
					: null

			const maxTurnSeq = Math.max(detail.turns.length, this.vault.getMaxTurnSeq(meetingId))
			const lastTurnEndMs = detail.turns.reduce((max, t) => Math.max(max, t.endMs), 0)
			const existingAudioMs = Math.max(micWriter?.durationMs ?? 0, remoteWriter?.durationMs ?? 0)
			const accumulatedMs = Math.max(detail.durationSec * 1000, existingAudioMs, lastTurnEndMs)

			const ltDefaults = this.getLiveTranslateDefaults?.()
			const ltEnabled =
				destinationPolicy === 'cloud_allowed' && Boolean(ltDefaults?.enabledByDefault)
			const liveTranslate: LiveTranslateRuntime = {
				enabled: ltEnabled,
				phase: ltEnabled ? 'connecting' : 'off',
				profile: normalizeLiveTranslateProfile(ltDefaults?.profile, 'gemini-4-live-translate'),
				voiceName: normalizeLiveTranslateVoice(ltDefaults?.voiceName, 'Charon'),
				targetLanguage: normalizeLiveTranslateLanguage(ltDefaults?.targetLanguage, 'zh-CN'),
				sourceTrack: normalizeLiveTranslateSourceTrack(ltDefaults?.sourceTrack, 'remote'),
				outputRoute: normalizeLiveTranslateOutputRoute(ltDefaults?.outputRoute, 'auto'),
				volume: clampLiveTranslateVolume(ltDefaults?.volume, 1),
				muted: false,
				useGlossary: ltDefaults?.useGlossary !== false,
				stream: null,
				firstStreamSentAtMs: 0,
				latencyMs: null,
				translatedAudioSec: 0,
				lastSpeechAtMs: 0,
				speaking: false,
				level: 0,
				sourceText: '',
				translatedText: '',
				reconnectAttempts: 0,
				reconnectTimer: null,
				speakDecayTimer: null,
				lastAudioEmitMs: 0,
				bothMicPending: [],
				bothRemotePending: [],
			}

			const initialBlockSeq = this.vault.getMaxMediaBlockSeq(meetingId)
			const allocateBlockSeq = () => {
				const dbMax = this.vault.getMaxMediaBlockSeq(meetingId)
				createdSession.blockSeq = Math.max(createdSession.blockSeq, dbMax) + 1
				return createdSession.blockSeq
			}
			const createdSession: ActiveSession = {
				meetingId,
				captureGeneration: captureToken.generation,
				destinationPolicy,
				inputMuted: { mic: false, remote: false },
				streamingJournaledThrough: {
					mic: micWriter?.samplesWritten ?? 0,
					remote: remoteWriter?.samplesWritten ?? 0,
				},
				batchCoordinator: null,
				mode: detail.mode,
				helperStreamMode: detail.mode,
				helperPlaybackSupported: Boolean(this.isHelperPlaybackAvailable?.()),
				startedAtMs: Date.now(),
				accumulatedMs,
				paused: false,
				micWriter,
				remoteWriter,
				micStt: null,
				remoteStt: null,
				micReconnecting: false,
				remoteReconnecting: false,
				micReconnectAttempts: 0,
				remoteReconnectAttempts: 0,
				micPendingPcm: [],
				remotePendingPcm: [],
				sttReconnectTimers: new Set(),
				helperWs: null,
				helperReconnectTimer: null,
				helperReconnectAttempts: 0,
				mockPulseTimer: null,
				micLevel: 0,
				remoteLevel: 0,
				lastLevelEmitMs: 0,
				turnSeq: maxTurnSeq,
				blockSeq: initialBlockSeq,
				captures: {
					mic: new TrackCaptureController({
						track: 'mic',
						initialSamples: micWriter?.samplesWritten ?? 0,
						initialNextPiece: this.vault.getTrackNextPieceIndex(meetingId, 'mic'),
						initialRegion: this.vault.getTrackNextRegion(meetingId, 'mic'),
						diarizationEnabled: false,
						nextBlockSeq: allocateBlockSeq,
						getMinNextPiece: () => this.vault.getTrackNextPieceIndex(meetingId, 'mic'),
					}),
					remote: new TrackCaptureController({
						track: 'remote',
						initialSamples: remoteWriter?.samplesWritten ?? 0,
						initialNextPiece: this.vault.getTrackNextPieceIndex(meetingId, 'remote'),
						initialRegion: this.vault.getTrackNextRegion(meetingId, 'remote'),
						diarizationEnabled: false,
						nextBlockSeq: allocateBlockSeq,
						getMinNextPiece: () => this.vault.getTrackNextPieceIndex(meetingId, 'remote'),
					}),
				},
				streamEpoch: { mic: 0, remote: 0 },
				diarEpoch: 0,
				dirtyTurnsSinceTick: 0,
				periodicTimer: null,
				hasRunFirstTick: detail.turns.length > 0 || detail.workspace.timelineNodes.length > 0,
				nextTickAtMs: 0,
				diarTrack: detail.mode === 'mic' ? 'mic' : 'remote',
				diarizer: null,
				diarReconnectAttempts: 0,
				speakerOverrides: { mic: new Map(), remote: new Map() },
				lastRawSpeakerByTrack: {},
				lastRemoteInterim: null,
				lastTranscriptActivityAtMs: Date.now(),
				lastAudioActivityAtMs: Date.now(),
				idleWarningEmitted: false,
				idleTimer: null,
				farewellCueAtMs: null,
				pendingAiEnd: null,
				autoEndPrompt: null,
				autoEndTimer: null,
				farewellCheckTimer: null,
				autoEndSpeechFrames: 0,
				aiAutoEndCooldownUntilMs: 0,
				aiAutoEndDismissedTurnSeq: 0,
				liveTranslate,
				sttUsage: {
					mic: {
						audioMs: 0,
						inputBytes: 0,
						outputChars: 0,
						sessionsOpened: 0,
						errors: 0,
						provider: stt.id,
						model: stt.modelName ?? stt.id,
					},
					remote: {
						audioMs: 0,
						inputBytes: 0,
						outputChars: 0,
						sessionsOpened: 0,
						errors: 0,
						provider: stt.id,
						model: stt.modelName ?? stt.id,
					},
				},
				diarUsage: {
					audioMs: 0,
					inputBytes: 0,
					sessionsOpened: 0,
					errors: 0,
					model: 'nemotron-3-8bit',
				},
				liveTranslateUsage: {
					audioMs: 0,
					inputBytes: 0,
					outputAudioMs: 0,
					outputBytes: 0,
					inputChars: 0,
					outputChars: 0,
					sessionsOpened: 0,
					errors: 0,
					latencyMsSum: 0,
					latencyCount: 0,
					model: liveTranslate.profile,
				},
			}
			session = createdSession
			const useLiveBatch =
				destinationPolicy === 'local_only' ||
				this.resolveLiveBatchProvider(destinationPolicy, stt) !== null
			if (useLiveBatch) {
				createdSession.batchCoordinator = new MeetingBatchCoordinator({
					meetingId,
					vault: this.vault,
					captureGeneration: captureToken.generation,
					getMode: () => createdSession.mode,
					getPhase: () => this.activeCaptures.get(meetingId)?.phase ?? 'finalizing',
					isDiscarded: () => this.discarded.has(meetingId),
					getDestinationPolicy: () => createdSession.destinationPolicy,
					getBatchProvider: () =>
						this.resolveLiveBatchProvider(createdSession.destinationPolicy, this.getStt()),
					getDecision2Client: () => this.getDecision2Client?.() ?? null,
					getLiteralCleanupClient: () => this.getLiteralCleanupClient?.() ?? null,
					getWavWriter: (track) =>
						track === 'mic' ? createdSession.micWriter : createdSession.remoteWriter,
					getHotwordsBase: () => {
						const latest = this.vault.getMeeting(meetingId)
						return {
							rawTerms: this.buildMeetingHotwords(latest),
							attendeeNames: (latest?.attendees ?? []).map((a) => a.name).filter(Boolean),
						}
					},
					resolveSpeaker: ({ track, voice, speakerOverride }) => {
						const liveCtx = this.vault.getLiveTurnContext(meetingId)
						const rawSpeaker =
							speakerOverride?.trim() || voice?.trim() || (track === 'mic' ? '我' : '远端')
						return this.resolveEffectiveSpeaker(
							createdSession,
							track,
							rawSpeaker,
							liveCtx?.entities ?? [],
						)
					},
					isEchoBlock: ({ track, text, startMs, endMs }) => {
						if (createdSession.mode !== 'dual' || track !== 'mic') return false
						const liveCtx = this.vault.getLiveTurnContext(meetingId)
						const recentRemoteTurns = liveCtx
							? liveCtx.recentFinalByTrack.remote.slice(-6).map((entry) => entry.turn)
							: []
						return isCrossTrackEcho(
							text,
							startMs,
							endMs,
							recentRemoteTurns,
							createdSession.lastRemoteInterim
								? { ...createdSession.lastRemoteInterim, nowMs: Date.now() }
								: null,
						)
					},
					onPublished: (event) => this.handlePublishedBatchWindow(createdSession, event),
					onCalibrated: (event) => this.handleCalibratedBatchTurns(createdSession, event),
					onCalibrationSkipped: (info) => this.handleSkippedCalibrationTurns(createdSession, info),
					onCalibrationState: ({ turnIds, status }) => {
						if (this.discarded.has(meetingId) || turnIds.length === 0) return
						this.emit({
							type: 'transcript_calibration_state',
							meetingId,
							turnIds,
							status,
						})
					},
					onDecision2Usage: (info) => {
						if (this.discarded.has(meetingId)) return
						this.recordUsage({
							meetingId,
							category: 'turn_detection',
							operation: 'live_decision2_window',
							provider: 'gemini-decision-2',
							model: info.model,
							status: info.status,
							requestCount: 1,
							inputTokens: info.inputTokens,
							inputBytes: info.inputBytes,
							latencyMs: info.latencyMs,
						})
					},
					onLiteralCleanupUsage: (info) => {
						if (this.discarded.has(meetingId)) return
						this.recordUsage({
							meetingId,
							category: 'stt_batch',
							operation: 'live_literal_cleanup',
							provider: 'magpie',
							model: info.model,
							status: info.status,
							requestCount: 1,
							inputTokens: info.inputTokens,
							outputTokens: info.outputTokens,
							latencyMs: info.latencyMs,
						})
					},
					onTelemetry: (info) =>
						this.emitTelemetry({
							...(info.id ? { id: info.id } : {}),
							kind: info.kind ?? 'batch',
							status: info.status,
							label: info.label,
							detail: info.detail,
							model: info.model,
							latencyMs: info.latencyMs,
							meetingId,
						}),
					initialSamples: {
						mic: micWriter?.samplesWritten ?? 0,
						remote: remoteWriter?.samplesWritten ?? 0,
					},
					initialRegions: {
						mic: this.vault.getTrackNextRegion(meetingId, 'mic'),
						remote: this.vault.getTrackNextRegion(meetingId, 'remote'),
					},
					batchDeadlineMs: this.batchDeadlineMs,
					diarWaitMaxMs: this.batchDiarWaitMaxMs,
					barrierMaxWaitMs: this.batchBarrierMaxWaitMs,
				})
			}

			this.sessions.set(meetingId, createdSession)

			if (destinationPolicy === 'cloud_allowed') {
				await this.attachSttStreams(createdSession, stt, detail.mode, hotwords)
			} else {
				this.emitTelemetry({
					kind: 'batch',
					status: 'ok',
					label: '本地隐私模式已就绪',
					detail: '已禁止云端音频外发',
					meetingId,
				})
			}
		} catch (err) {
			session?.batchCoordinator?.dispose()
			this.sessions.delete(meetingId)
			if (this.activeCaptures.get(meetingId) === captureToken) {
				this.activeCaptures.delete(meetingId)
			}
			if (session) {
				this.clearSttReconnectTimers(session)
				await session.micStt?.close().catch(() => {})
				await session.remoteStt?.close().catch(() => {})
			}
			micWriter?.close()
			remoteWriter?.close()
			throw err
		}
		await this.attachDiarizerIfAvailable(session, detail.mode)
		session.startedAtMs = Date.now()
		session.lastTranscriptActivityAtMs = Date.now()
		if (this.activeCaptures.get(meetingId) === captureToken) {
			captureToken.phase = 'recording'
		}
		this.connectHelperOrMockPulse(session, stt, detail.mode)
		if (session.liveTranslate.enabled) {
			this.openLiveTranslateStream(session)
		}
		this.armPeriodicTimer(session, this.periodicIntervalMs)
		this.armIdleTimer(session)

		const summary = this.vault.updateMeetingStatus(
			meetingId,
			{ status: 'live' },
			{ setNotesStale: true },
		)
		const resumedCapture = this.activeCaptures.get(meetingId)
		if (resumedCapture && resumedCapture.phase === 'starting') {
			resumedCapture.phase = 'recording'
		}
		this.finalizeFailed.delete(meetingId)
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		void this.extractMeetingHotwords(meetingId).catch(() => {})
		this.emitLiveTranslateState(session)
		this.emit({
			type: 'ai_status',
			meetingId,
			busy: false,
			label: '监听中',
			countdown: this.computeCountdownSec(meetingId),
		})
		this.sweepMissingTranslations(session)

		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private async openTrackSttStream(
		session: ActiveSession,
		stt: SttProvider,
		track: AudioTrack,
		hotwords: string[],
	): Promise<{ stream: SttStreamSession; epoch: number }> {
		const epoch = ++session.streamEpoch[track]
		const stream = await stt.createStreamSession({
			track,
			hotwords,
			onEvent: (ev) => {
				if (session.streamEpoch[track] !== epoch) return
				this.handleSttEvent(session, ev)
			},
			onClose: (info) => {
				if (session.streamEpoch[track] !== epoch) return
				this.handleSttClose(session, track, info)
			},
		})
		if (
			session.streamEpoch[track] !== epoch ||
			this.sessions.get(session.meetingId) !== session ||
			session.paused ||
			this.discarded.has(session.meetingId)
		) {
			await stream.close().catch(() => {})
			throw new Error(`Stale STT stream open for ${track}`)
		}
		session.sttUsage[track].provider = stt.id
		session.sttUsage[track].model = stt.modelName ?? stt.id
		session.sttUsage[track].sessionsOpened += 1
		return { stream, epoch }
	}

	private async attachSttStreams(
		session: ActiveSession,
		stt: SttProvider,
		mode: RecordingMode,
		hotwords: string[],
	): Promise<void> {
		if (mode === 'dual' || mode === 'mic') {
			session.micStt = (await this.openTrackSttStream(session, stt, 'mic', hotwords)).stream
		}
		if (mode === 'dual' || mode === 'remote') {
			session.remoteStt = (await this.openTrackSttStream(session, stt, 'remote', hotwords)).stream
		}
		const modeLabel =
			mode === 'dual' ? 'Mix · mic + speaker' : mode === 'mic' ? 'Mic · 麦克风' : 'Speaker · 扬声器'
		this.emitTelemetry({
			kind: 'stt',
			status: 'ok',
			label: 'STT 流已连接',
			detail: modeLabel,
			model: stt.id,
			meetingId: session.meetingId,
		})
	}

	private handleSttClose(session: ActiveSession, track: AudioTrack, info: SttCloseInfo): void {
		if (info.intentional || session.paused || this.discarded.has(session.meetingId)) return
		if (this.sessions.get(session.meetingId) !== session) return
		const wantsTrack =
			track === 'mic'
				? session.mode === 'dual' || session.mode === 'mic'
				: session.mode === 'dual' || session.mode === 'remote'
		if (!wantsTrack) return

		if (track === 'mic') {
			session.micStt = null
			if (session.micReconnecting) return
			session.micReconnecting = true
			session.micPendingPcm.length = 0
		} else {
			session.remoteStt = null
			if (session.remoteReconnecting) return
			session.remoteReconnecting = true
			session.remotePendingPcm.length = 0
		}

		this.closeCaptureRegionAndCommit(session, track)
		this.scheduleTrackSttReconnect(session, track, info)
	}

	private scheduleTrackSttReconnect(
		session: ActiveSession,
		track: AudioTrack,
		info: SttCloseInfo,
	): void {
		const attempts =
			track === 'mic' ? session.micReconnectAttempts : session.remoteReconnectAttempts
		if (attempts >= this.maxSttReconnectAttempts) {
			if (track === 'mic') {
				session.micReconnecting = false
				session.micPendingPcm.length = 0
			} else {
				session.remoteReconnecting = false
				session.remotePendingPcm.length = 0
			}
			this.emitTelemetry({
				kind: 'stt',
				status: 'error',
				label: 'STT 重连次数已耗尽',
				detail: `${track} · WS ${info.code}${info.reason ? ` (${info.reason})` : ''}`,
				meetingId: session.meetingId,
			})
			return
		}

		const nextAttempt = attempts + 1
		if (track === 'mic') {
			session.micReconnectAttempts = nextAttempt
		} else {
			session.remoteReconnectAttempts = nextAttempt
		}
		const delayMs = Math.min(10_000, this.sttReconnectBaseMs * 2 ** attempts)

		this.emitTelemetry({
			kind: 'stt',
			status: 'running',
			label: `STT 流断连 · 自动重连中 (${nextAttempt}/${this.maxSttReconnectAttempts})`,
			detail: `${track} · WS ${info.code}${info.reason ? ` ${info.reason}` : ''}`,
			meetingId: session.meetingId,
		})

		const timer = setTimeout(() => {
			session.sttReconnectTimers.delete(timer)
			void this.runTrackSttReconnect(session, track, info)
		}, delayMs)
		timer.unref?.()
		session.sttReconnectTimers.add(timer)
	}

	private async runTrackSttReconnect(
		session: ActiveSession,
		track: AudioTrack,
		info: SttCloseInfo,
	): Promise<void> {
		if (session.paused || this.discarded.has(session.meetingId)) return
		if (this.sessions.get(session.meetingId) !== session) return
		const wantsTrack =
			track === 'mic'
				? session.mode === 'dual' || session.mode === 'mic'
				: session.mode === 'dual' || session.mode === 'remote'
		if (!wantsTrack) return

		const stt = this.getStt()
		const hotwords = this.buildMeetingHotwords(this.vault.getMeetingSummary(session.meetingId))
		const reconnectBeforeEpoch = session.streamEpoch[track]
		try {
			const { stream, epoch } = await this.openTrackSttStream(session, stt, track, hotwords)
			const stillWantsTrack =
				track === 'mic'
					? session.mode === 'dual' || session.mode === 'mic'
					: session.mode === 'dual' || session.mode === 'remote'
			if (
				session.streamEpoch[track] !== epoch ||
				session.paused ||
				this.discarded.has(session.meetingId) ||
				this.sessions.get(session.meetingId) !== session ||
				!stillWantsTrack
			) {
				await stream.close().catch(() => {})
				return
			}
			if (track === 'mic') {
				session.micStt = stream
				session.micReconnecting = false
				session.micReconnectAttempts = 0
				// Replay only audio captured AFTER the broken region closed during this reconnect window
				for (const frame of session.micPendingPcm.splice(0)) {
					stream.pushPcm('mic', frame.pcm16, frame.endMs)
				}
			} else {
				session.remoteStt = stream
				session.remoteReconnecting = false
				session.remoteReconnectAttempts = 0
				for (const frame of session.remotePendingPcm.splice(0)) {
					stream.pushPcm('remote', frame.pcm16, frame.endMs)
				}
			}
			this.emitTelemetry({
				kind: 'stt',
				status: 'ok',
				label: 'STT 流已自动重连',
				detail: `${track} · 无缝续接`,
				model: stt.id,
				meetingId: session.meetingId,
			})
		} catch (err) {
			const stillWantsTrack =
				track === 'mic'
					? session.mode === 'dual' || session.mode === 'mic'
					: session.mode === 'dual' || session.mode === 'remote'
			if (
				session.streamEpoch[track] > reconnectBeforeEpoch + 1 ||
				session.paused ||
				this.discarded.has(session.meetingId) ||
				this.sessions.get(session.meetingId) !== session ||
				!stillWantsTrack
			) {
				return
			}
			this.scheduleTrackSttReconnect(session, track, {
				code: info.code,
				reason: err instanceof Error ? err.message.slice(0, 80) : info.reason,
				intentional: false,
			})
		}
	}

	private async attachDiarizerIfAvailable(
		session: ActiveSession,
		mode: RecordingMode,
		reconnect = false,
	): Promise<void> {
		if (!this.getDiarizationClient) return
		const diarTrack = session.diarTrack
		const epoch = ++session.diarEpoch
		const prefix = mode === 'mic' ? '参会者' : '远端'
		try {
			const client = await this.getDiarizationClient({
				meetingId: session.meetingId,
				track: diarTrack,
				prefix,
				onEvent: (ev) => {
					if (session.diarEpoch !== epoch || session.diarTrack !== diarTrack) return
					this.handleDiarizationEvent(session, ev)
				},
				onClose: (info) => {
					if (session.diarEpoch !== epoch) return
					this.handleDiarizerClose(session, mode, info)
				},
			})
			if (
				session.diarEpoch !== epoch ||
				this.sessions.get(session.meetingId) !== session ||
				session.paused ||
				this.discarded.has(session.meetingId) ||
				session.diarTrack !== diarTrack
			) {
				await client?.close().catch(() => {})
				return
			}
			if (!client) {
				session.batchCoordinator?.setDiarizationEnabled(diarTrack, false)
				const unblocked = session.captures[diarTrack].setDiarizationEnabled(false)
				if (unblocked.length > 0) this.commitAdmittedBatches(session, diarTrack, unblocked)
				return
			}
			session.diarizer = client
			session.batchCoordinator?.advanceDiarObserverEpoch(diarTrack)
			session.captures[diarTrack].advanceDiarObserverEpoch()
			if (reconnect) {
				session.lastRawSpeakerByTrack[diarTrack] = ''
			}
			session.batchCoordinator?.setDiarizationEnabled(diarTrack, true)
			session.captures[diarTrack].setDiarizationEnabled(true)
			session.diarUsage.sessionsOpened += 1
			this.emitTelemetry({
				kind: 'diarization',
				status: 'ok',
				label: reconnect ? 'Nemotron 分离已重连' : 'Nemotron 分离已连接',
				detail: `${diarTrack} · Very-Low RT`,
				model: 'nemotron-3-8bit',
				meetingId: session.meetingId,
			})
		} catch (err) {
			if (session.diarEpoch !== epoch) return
			session.diarizer = null
			session.batchCoordinator?.setDiarizationEnabled(diarTrack, false)
			const unblocked = session.captures[diarTrack].setDiarizationEnabled(false)
			if (unblocked.length > 0) this.commitAdmittedBatches(session, diarTrack, unblocked)
			session.diarUsage.errors += 1
			this.emitTelemetry({
				kind: 'diarization',
				status: 'error',
				label: 'Nemotron 分离未连接',
				detail: err instanceof Error ? err.message : undefined,
				model: 'nemotron-3-8bit',
				meetingId: session.meetingId,
			})
		}
	}

	private handleDiarizerClose(
		session: ActiveSession,
		mode: RecordingMode,
		info: { code: number; intentional: boolean },
	): void {
		if (info.intentional || session.paused || this.discarded.has(session.meetingId)) return
		if (this.sessions.get(session.meetingId) !== session) return
		session.diarizer = null
		session.diarUsage.errors += 1
		const willRetry = session.diarReconnectAttempts < 2
		this.emitTelemetry({
			kind: 'diarization',
			status: 'error',
			label: willRetry ? 'Nemotron 分离断连 · 重连中' : 'Nemotron 分离断连',
			detail: `WS ${info.code}`,
			model: 'nemotron-3-8bit',
			meetingId: session.meetingId,
		})
		if (!willRetry) {
			session.batchCoordinator?.setDiarizationEnabled(session.diarTrack, false)
			const unblocked = session.captures[session.diarTrack].setDiarizationEnabled(false)
			if (unblocked.length > 0) this.commitAdmittedBatches(session, session.diarTrack, unblocked)
			return
		}
		session.diarReconnectAttempts += 1
		void this.attachDiarizerIfAvailable(session, mode, true)
	}

	private handleDiarizationEvent(session: ActiveSession, ev: DiarizationEvent): void {
		if (this.discarded.has(session.meetingId)) return

		if (ev.type === 'error') {
			this.emitTelemetry({
				kind: 'diarization',
				status: 'error',
				label: 'Nemotron 推理异常',
				detail: ev.message.slice(0, 120),
				model: 'nemotron-3-8bit',
				meetingId: session.meetingId,
			})
			return
		}

		if (ev.type === 'reset_ok') {
			session.batchCoordinator?.advanceDiarObserverEpoch(session.diarTrack)
			session.captures[session.diarTrack].advanceDiarObserverEpoch()
			session.lastRawSpeakerByTrack[session.diarTrack] = ''
			return
		}

		if (ev.type === 'batch') {
			const diarTrack = session.diarTrack
			if (session.batchCoordinator) {
				const prevHint = session.batchCoordinator.buffers[diarTrack].getCurrentSpeakerHint()
				const { speakerHint: nextHint } = session.batchCoordinator.pushDiarBatch(diarTrack, ev)
				if (nextHint !== prevHint && (prevHint || nextHint)) {
					if (!prevHint || session.lastRawSpeakerByTrack[diarTrack] === prevHint) {
						session.lastRawSpeakerByTrack[diarTrack] =
							nextHint ?? (diarTrack === 'mic' ? '我' : '远端')
					}
					const stageSnap = session.batchCoordinator.stages[diarTrack].getSnapshot(Date.now())
					if (stageSnap) this.emitLiveStageCaption(session, diarTrack, stageSnap)
				}
				return
			}
			const cap = session.captures[diarTrack]
			const prevHint = cap.getCurrentSpeakerHint()
			const admitted = cap.pushDiarBatch(ev)
			const nextHint = cap.getCurrentSpeakerHint()
			if (prevHint && nextHint !== prevHint) {
				if (session.lastRawSpeakerByTrack[diarTrack] === prevHint) {
					session.lastRawSpeakerByTrack[diarTrack] =
						nextHint ?? (diarTrack === 'mic' ? '我' : '远端')
				}
				if (admitted.length === 0 && cap.getResidualCaption()) {
					this.emitResidualCaption(session, diarTrack)
				}
			}
			if (admitted.length > 0) {
				this.commitAdmittedBatches(session, diarTrack, admitted)
			}
		}
	}

	private connectHelperOrMockPulse(
		session: ActiveSession,
		stt: SttProvider,
		mode: RecordingMode,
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
					const activeMode = session.mode
					const track: AudioTrack =
						activeMode === 'remote'
							? 'remote'
							: activeMode === 'dual' && tick % 2 === 0
								? 'remote'
								: 'mic'
					this.ingestPcmFrame(session.meetingId, track, samples)
				}, this.mockAutoPulseMs)
			}
		}

		const helperMode: RecordingMode = mode
		session.helperStreamMode = helperMode
		if (session.helperReconnectTimer) {
			clearTimeout(session.helperReconnectTimer)
			session.helperReconnectTimer = null
		}

		if (!this.helperWsUrl) {
			startMockPulsesIfConfigured()
			return
		}

		try {
			const ws = new WebSocket(
				`${this.helperWsUrl.replace(/\/+$/, '')}/stream?mode=${helperMode}`,
				{
					handshakeTimeout: 1500,
				},
			)
			session.helperWs = ws
			let opened = false
			ws.on('open', () => {
				if (session.helperWs !== ws) return
				opened = true
				session.helperReconnectAttempts = 0
				session.helperPlaybackSupported = Boolean(this.isHelperPlaybackAvailable?.())
				if (session.liveTranslate.enabled && this.resolveActiveOutputRoute(session) === 'helper') {
					this.syncHelperPlaybackVolume(session)
				}
				this.emitLiveTranslateState(session)
			})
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
				if (session.helperWs === ws) {
					session.helperWs = null
					session.helperPlaybackSupported = false
					this.emitLiveTranslateState(session)
				}
				startMockPulsesIfConfigured()
			})
			ws.on('close', () => {
				if (session.helperWs !== ws) return
				session.helperWs = null
				session.helperPlaybackSupported = false
				this.emitLiveTranslateState(session)
				if (
					opened &&
					!session.paused &&
					this.sessions.get(session.meetingId) === session &&
					session.helperReconnectAttempts < 8
				) {
					const attempt = session.helperReconnectAttempts + 1
					session.helperReconnectAttempts = attempt
					const delayMs = Math.min(5000, this.sttReconnectBaseMs * attempt)
					this.emitTelemetry({
						kind: 'stt',
						status: 'running',
						label: '音频采集桥接重连中…',
						detail: `第 ${attempt} 次重连`,
						meetingId: session.meetingId,
					})
					const timer = setTimeout(() => {
						session.helperReconnectTimer = null
						if (session.paused || this.sessions.get(session.meetingId) !== session) return
						this.connectHelperOrMockPulse(session, this.getStt(), session.mode)
					}, delayMs)
					timer.unref?.()
					session.helperReconnectTimer = timer
				}
			})
		} catch {
			startMockPulsesIfConfigured()
		}
	}

	ingestPcmFrame(meetingId: string, track: AudioTrack, pcm16: Int16Array): void {
		const session = this.sessions.get(meetingId)
		if (!session || session.paused || pcm16.length === 0) return

		const frameMs = Math.round((pcm16.length / 16000) * 1000)
		const writer = track === 'mic' ? session.micWriter : session.remoteWriter
		if (
			!writer ||
			(track === 'mic' && session.mode === 'remote') ||
			(track === 'remote' && session.mode === 'mic')
		) {
			if (track === 'mic') session.micLevel = 0
			else session.remoteLevel = 0
			return
		}

		// Input mute: explicitly zero PCM written to WAV and exclude from authorizedSpans / STT / Diar / LiveTranslate
		if (session.inputMuted[track]) {
			if (!writer.isBroken) {
				try {
					writer.appendZeroSilence(pcm16.length)
					session.batchCoordinator?.pushMutedZeroPcm(track, pcm16.length, writer.samplesWritten)
				} catch {
					// Writer marks itself broken on short/failed write; do not advance watermark
				}
			}
			if (track === 'mic') session.micLevel = 0
			else session.remoteLevel = 0
			return
		}

		const level = computePcmRmsLevel(pcm16)

		if (track === 'mic') {
			if (!writer.isBroken) {
				try {
					writer.appendPcm16(pcm16)
				} catch {
					// Keep writtenThrough strictly at last durably written sample
				}
			}
			session.micLevel = level
			if (!writer.isBroken) {
				if (session.batchCoordinator) {
					session.batchCoordinator.pushAuthorizedPcm('mic', pcm16, writer.samplesWritten)
				} else {
					const admitted = session.captures.mic.pushPcm(pcm16, writer.samplesWritten)
					if (admitted.length > 0) {
						this.commitAdmittedBatches(session, 'mic', admitted)
					}
				}
			}
			const endMs = writer.durationMs
			if (session.micStt && session.destinationPolicy === 'cloud_allowed') {
				session.micStt.pushPcm('mic', pcm16, endMs)
				session.sttUsage.mic.audioMs += frameMs
				session.sttUsage.mic.inputBytes += pcm16.byteLength
			} else if (session.micReconnecting && session.destinationPolicy === 'cloud_allowed') {
				session.micPendingPcm.push({ pcm16: new Int16Array(pcm16), endMs })
				if (session.micPendingPcm.length > MAX_PENDING_RECONNECT_FRAMES) {
					session.micPendingPcm.shift()
				}
			}
			if (session.diarTrack === 'mic' && session.diarizer && !writer.isBroken) {
				const startSample = Math.max(0, writer.samplesWritten - pcm16.length)
				session.diarizer.pushPcm(pcm16, startSample)
				session.diarUsage.audioMs += frameMs
				session.diarUsage.inputBytes += pcm16.byteLength
			}
		} else {
			if (!writer.isBroken) {
				try {
					writer.appendPcm16(pcm16)
				} catch {
					// Keep writtenThrough strictly at last durably written sample
				}
			}
			session.remoteLevel = level
			if (!writer.isBroken) {
				if (session.batchCoordinator) {
					session.batchCoordinator.pushAuthorizedPcm('remote', pcm16, writer.samplesWritten)
				} else {
					const admitted = session.captures.remote.pushPcm(pcm16, writer.samplesWritten)
					if (admitted.length > 0) {
						this.commitAdmittedBatches(session, 'remote', admitted)
					}
				}
			}
			const endMs = writer.durationMs
			if (session.remoteStt && session.destinationPolicy === 'cloud_allowed') {
				session.remoteStt.pushPcm('remote', pcm16, endMs)
				session.sttUsage.remote.audioMs += frameMs
				session.sttUsage.remote.inputBytes += pcm16.byteLength
			} else if (session.remoteReconnecting && session.destinationPolicy === 'cloud_allowed') {
				session.remotePendingPcm.push({ pcm16: new Int16Array(pcm16), endMs })
				if (session.remotePendingPcm.length > MAX_PENDING_RECONNECT_FRAMES) {
					session.remotePendingPcm.shift()
				}
			}
			if (session.diarTrack === 'remote' && session.diarizer && !writer.isBroken) {
				const startSample = Math.max(0, writer.samplesWritten - pcm16.length)
				session.diarizer.pushPcm(pcm16, startSample)
				session.diarUsage.audioMs += frameMs
				session.diarUsage.inputBytes += pcm16.byteLength
			}
		}

		if (session.destinationPolicy === 'cloud_allowed') {
			this.feedLiveTranslatePcm(session, track, pcm16)
		}

		const now = Date.now()
		if (level >= AI_END_SPEECH_RMS_THRESHOLD) {
			session.lastAudioActivityAtMs = now
			if (session.autoEndPrompt) {
				session.autoEndSpeechFrames += 1
				if (session.autoEndSpeechFrames >= AI_END_CANCEL_SPEECH_FRAMES) {
					this.clearAutoEndState(session, true)
					this.emitTelemetry({
						kind: 'workspace',
						status: 'ok',
						label: '检测到继续发言 · 已取消自动结束',
						meetingId: session.meetingId,
					})
				}
			}
		} else if (session.autoEndPrompt && session.autoEndSpeechFrames > 0) {
			session.autoEndSpeechFrames = Math.max(0, session.autoEndSpeechFrames - 1)
		}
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

	private buildResidualInterimTurn(
		session: ActiveSession,
		track: AudioTrack,
		caption: LiveStageCaption | TrackCaptionSnapshot | null,
		entities: readonly WorkspaceEntity[],
		fallback?: { speaker?: string; startMs?: number; endMs?: number },
	): TranscriptTurn | null {
		if (!caption || !caption.text.trim()) return null
		const startMs =
			caption.startMs === 0 && caption.endMs === 0 && fallback?.startMs !== undefined
				? Math.max(0, fallback.startMs)
				: caption.startMs
		const endMs =
			caption.startMs === 0 && caption.endMs === 0 && fallback?.endMs !== undefined
				? Math.max(startMs, fallback.endMs)
				: caption.endMs
		const liveDiarHint = session.batchCoordinator?.buffers[track].diarEnabled
			? session.batchCoordinator.buffers[track].getCurrentSpeakerHint()
			: null
		const captionHint = caption.speakerHint?.trim() || ''
		const captionIsGeneric = /^(?:远端|remote|我|me|未识别|未知|unknown|未区分)$/i.test(captionHint)
		const baseSpeaker =
			(captionHint && !captionIsGeneric ? captionHint : null) ||
			liveDiarHint ||
			captionHint ||
			fallback?.speaker?.trim() ||
			(track === 'mic' ? '我' : '远端')
		session.lastRawSpeakerByTrack[track] = baseSpeaker
		const speaker = this.resolveEffectiveSpeaker(session, track, baseSpeaker, entities)
		return {
			id: `interim-${track}`,
			at: formatMsClock(startMs),
			track,
			speaker,
			text: caption.text,
			confirmedText: caption.confirmedText,
			hypothesisText: caption.hypothesisText,
			startMs,
			endMs,
			final: false,
		}
	}

	private emitResidualCaption(
		session: ActiveSession,
		track: AudioTrack,
		fallback?: { speaker?: string; startMs?: number; endMs?: number },
	): void {
		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const caption = session.captures[track].getResidualCaption()
		const turn = this.buildResidualInterimTurn(session, track, caption, currentEntities, fallback)
		if (!turn) {
			if (track === 'remote') session.lastRemoteInterim = null
			return
		}
		if (track === 'remote') {
			session.lastRemoteInterim = { text: turn.text, updatedAtMs: Date.now() }
		} else if (session.mode === 'dual') {
			const recentRemoteTurns = liveCtx
				? liveCtx.recentFinalByTrack.remote.slice(-6).map((entry) => entry.turn)
				: []
			if (
				isCrossTrackEcho(
					turn.text,
					turn.startMs,
					turn.endMs,
					recentRemoteTurns,
					session.lastRemoteInterim ? { ...session.lastRemoteInterim, nowMs: Date.now() } : null,
				)
			) {
				return
			}
		}
		this.emit({
			type: 'transcript_interim',
			meetingId: session.meetingId,
			turn,
		})
	}

	private recordStreamingOnlyJournalSpan(session: ActiveSession, track: AudioTrack): void {
		if (session.batchCoordinator || this.discarded.has(session.meetingId)) return
		const writer = track === 'mic' ? session.micWriter : session.remoteWriter
		const written = writer?.samplesWritten ?? 0
		if (written <= 0) return
		const prev = session.streamingJournaledThrough[track]
		if (written <= prev) return
		this.vault.recordCaptureJournalOutcome(session.meetingId, {
			track,
			region: 0,
			loSample: prev,
			hiSample: written,
			windowHash: `stream:${prev}:${written}`,
			outcome: 'committed',
			settledToSample: written,
			destinationPolicy: session.destinationPolicy,
			calibrationStatus: 'done',
			owner: 'realtime_take0',
		})
		session.streamingJournaledThrough[track] = written
	}

	private closeCaptureRegionAndCommit(session: ActiveSession, track: AudioTrack): void {
		const capture = session.captures[track]
		const hadCaption = capture.getResidualCaption() !== null
		const batches = capture.closeRegion()
		if (batches.length > 0) {
			this.commitAdmittedBatches(session, track, batches)
			return
		}
		if (track === 'remote') {
			session.lastRemoteInterim = null
		}
		if (hadCaption && !this.discarded.has(session.meetingId)) {
			const detail = this.vault.getMeeting(session.meetingId)
			if (detail) {
				this.emit({
					type: 'transcript_updated',
					meetingId: session.meetingId,
					turns: detail.turns,
					tails: [{ track, turn: null }],
				})
			}
		}
	}

	private commitAdmittedBatches(
		session: ActiveSession,
		track: AudioTrack,
		batches: readonly AdmittedMediaBatch[],
		options?: { syntheticFallbackSpeaker?: string; skipCrossTrackBarrier?: boolean },
	): void {
		if (this.discarded.has(session.meetingId) || batches.length === 0) return

		// Before committing on `track` in dual mode, arm & drain any eligible open tail on the opposite track
		// and re-assign the pooled block seqs strictly in publication order so SQLite row order === composeTimeline(blocks, clips).
		if (session.mode === 'dual' && !options?.skipCrossTrackBarrier) {
			const otherTrack: AudioTrack = track === 'mic' ? 'remote' : 'mic'
			const sealedOther = session.captures[otherTrack].flushTailForCrossTrackBarrier()
			if (sealedOther.length > 0) {
				const allocatedSeqs = [...batches, ...sealedOther]
					.map((b) => b.block.seq)
					.sort((a, b) => a - b)
				const merged: Array<{ track: AudioTrack; batch: AdmittedMediaBatch }> = []
				let iCur = 0
				let iOther = 0
				while (iCur < batches.length && iOther < sealedOther.length) {
					const curB = batches[iCur]!
					const othB = sealedOther[iOther]!
					if (othB.block.pcm[0] <= curB.block.pcm[0]) {
						merged.push({ track: otherTrack, batch: othB })
						iOther += 1
					} else {
						merged.push({ track, batch: curB })
						iCur += 1
					}
				}
				while (iOther < sealedOther.length) {
					merged.push({ track: otherTrack, batch: sealedOther[iOther]! })
					iOther += 1
				}
				while (iCur < batches.length) {
					merged.push({ track, batch: batches[iCur]! })
					iCur += 1
				}
				for (let idx = 0; idx < merged.length; idx++) {
					const item = merged[idx]!
					const renumbered: AdmittedMediaBatch = {
						...item.batch,
						block: { ...item.batch.block, seq: allocatedSeqs[idx]! },
					}
					this.commitAdmittedBatches(session, item.track, [renumbered], {
						...(item.track === track && options?.syntheticFallbackSpeaker
							? { syntheticFallbackSpeaker: options.syntheticFallbackSpeaker }
							: {}),
						skipCrossTrackBarrier: true,
					})
				}
				return
			}
		}

		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const recentRemoteTurns =
			session.mode === 'dual' && track === 'mic' && liveCtx
				? liveCtx.recentFinalByTrack.remote.slice(-6).map((entry) => entry.turn)
				: []

		for (const batch of batches) {
			const rawText = batch.block.pieces.join('').trim()
			if (!rawText) continue

			const autoPlan = planContinuousTrackCuts({
				blocks: [batch.block],
				diar: batch.diar,
				voicedSpans: batch.voicedSpans,
				prevTail: batch.prevTail,
				isDedicatedSingleSourceMic: session.mode === 'dual' && track === 'mic',
				allocateId: () => `t-${String(++session.turnSeq).padStart(3, '0')}`,
			})

			const blockStartMs = Math.floor((batch.block.pcm[0] * 1000) / 16000)
			const blockEndMs = Math.ceil((batch.block.pcm[1] * 1000) / 16000)
			if (
				session.mode === 'dual' &&
				track === 'mic' &&
				isCrossTrackEcho(
					rawText,
					blockStartMs,
					blockEndMs,
					recentRemoteTurns,
					session.lastRemoteInterim ? { ...session.lastRemoteInterim, nowMs: Date.now() } : null,
				)
			) {
				// Persist immutable RAW block masked non-destructively so Take 0 piece indexing stays dense
				this.vault.admitLiveBlock(session.meetingId, {
					block: batch.block,
					autoPlan,
					diarSnapshot: batch.diar,
					projectedTurns: [],
					suppressedEcho: true,
					deferDerived: true,
				})
				this.emitTelemetry({
					kind: 'stt',
					status: 'ok',
					label: '已抑制外放回声',
					detail: rawText.slice(0, 60),
					meetingId: session.meetingId,
				})
				continue
			}

			const resolvedAutoPlan: CutPlan = {
				base: autoPlan.base,
				starts: autoPlan.starts.map((st) => {
					const rawSpeaker =
						st.speakerOverride?.trim() ||
						st.voice?.trim() ||
						options?.syntheticFallbackSpeaker?.trim() ||
						(track === 'mic' ? '我' : '远端')
					const resolved = this.resolveEffectiveSpeaker(session, track, rawSpeaker, currentEntities)
					const defaultRendered = st.voice?.trim() || (track === 'mic' ? '我' : '远端')
					return resolved !== defaultRendered ? { ...st, speakerOverride: resolved } : st
				}),
			}

			const projectedTurns = composeTimeline(
				[batch.block],
				[
					{
						track,
						kind: 'cut.auto',
						key: `b-${batch.block.seq}`,
						basis: computeClipBasis({ seq: batch.block.seq, base: resolvedAutoPlan.base }),
						value: resolvedAutoPlan,
					},
				],
			)
			if (projectedTurns.length === 0) continue

			const persisted = this.vault.admitLiveBlock(session.meetingId, {
				block: batch.block,
				autoPlan: resolvedAutoPlan,
				diarSnapshot: batch.diar,
				projectedTurns,
				deferDerived: true,
			})
			if (!persisted.inserted) continue

			const lastStart = autoPlan.starts[autoPlan.starts.length - 1]
			const rawLastSpeaker =
				lastStart?.voice ||
				options?.syntheticFallbackSpeaker?.trim() ||
				(track === 'mic' ? '我' : '远端')
			session.lastRawSpeakerByTrack[track] = rawLastSpeaker
			session.sttUsage[track].outputChars += rawText.length

			const tailTurn = this.buildResidualInterimTurn(
				session,
				track,
				batch.residualCaption,
				currentEntities,
			)
			if (track === 'remote') {
				session.lastRemoteInterim = tailTurn
					? { text: tailTurn.text, updatedAtMs: Date.now() }
					: null
			}

			const postCtx = this.vault.getLiveTurnContext(session.meetingId)

			for (let idx = 0; idx < projectedTurns.length; idx++) {
				const turn = projectedTurns[idx]!
				const isLastInBatch = idx === projectedTurns.length - 1
				this.emit({
					type: 'transcript_committed',
					meetingId: session.meetingId,
					turn,
					...(isLastInBatch ? { tail: { track, turn: tailTurn } } : {}),
				})

				if (postCtx && shouldTranslateText(turn.text, turn.track, postCtx.translation)) {
					this.enqueueTranslation(session.meetingId, turn, postCtx.translation)
				}
				if (!turn.paralinguistics) {
					this.maybeEnqueueLiveParalinguistics(session.meetingId, turn, session.destinationPolicy)
				}

				session.dirtyTurnsSinceTick += 1
				if (this.aiEndSilenceMs > 0) {
					const recentTurns =
						postCtx && postCtx.recentTurns.length > 0 ? postCtx.recentTurns.slice(-2) : [turn]
					const nowMs = Date.now()
					if (
						hasFarewellSignal(recentTurns) &&
						nowMs >= session.aiAutoEndCooldownUntilMs &&
						session.turnSeq > session.aiAutoEndDismissedTurnSeq
					) {
						session.farewellCueAtMs = nowMs
						this.armFarewellCheckTimer(session)
					} else {
						session.farewellCueAtMs = null
						if (session.pendingAiEnd && session.turnSeq > session.pendingAiEnd.turnSeq) {
							session.pendingAiEnd = null
						}
					}
				}
			}

			if (
				!session.hasRunFirstTick &&
				this.firstTickDelayMs < this.periodicIntervalMs &&
				session.nextTickAtMs - Date.now() > this.firstTickDelayMs
			) {
				this.armPeriodicTimer(session, this.firstTickDelayMs)
				this.emit({
					type: 'ai_status',
					meetingId: session.meetingId,
					busy: false,
					label: '监听中',
					countdown: this.computeCountdownSec(session.meetingId),
				})
			}
		}
	}

	private emitLiveStageCaption(
		session: ActiveSession,
		track: AudioTrack,
		caption: LiveStageCaption | null,
		fallback?: { speaker?: string; startMs?: number; endMs?: number },
	): void {
		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const turn = this.buildResidualInterimTurn(session, track, caption, currentEntities, fallback)
		if (!turn) {
			if (track === 'remote') session.lastRemoteInterim = null
			return
		}
		if (track === 'remote') {
			session.lastRemoteInterim = { text: turn.text, updatedAtMs: Date.now() }
		} else if (session.mode === 'dual') {
			const recentRemoteTurns = liveCtx
				? liveCtx.recentFinalByTrack.remote.slice(-6).map((entry) => entry.turn)
				: []
			if (
				isCrossTrackEcho(
					turn.text,
					turn.startMs,
					turn.endMs,
					recentRemoteTurns,
					session.lastRemoteInterim ? { ...session.lastRemoteInterim, nowMs: Date.now() } : null,
				)
			) {
				return
			}
		}
		this.emit({
			type: 'transcript_interim',
			meetingId: session.meetingId,
			turn,
		})
	}

	private handlePublishedBatchWindow(session: ActiveSession, event: PublishedWindowEvent): void {
		if (this.discarded.has(session.meetingId)) return
		const { proposal, committedTurns, suppressedEchoTexts, stageCaption } = event
		const track = proposal.fence.track

		if (proposal.providerId && proposal.audioMs && proposal.audioMs > 0) {
			this.recordUsage({
				meetingId: session.meetingId,
				category: 'stt_batch',
				operation: `live_batch_${proposal.triggerReason}`,
				provider: proposal.providerId,
				model: proposal.providerModel ?? proposal.providerId,
				status:
					proposal.outcome === 'unresolved'
						? 'error'
						: proposal.triggerReason === 'fallback'
							? 'fallback'
							: 'ok',
				requestCount: 1,
				outputChars: proposal.committedDisplayText.length,
				audioMs: proposal.audioMs,
				inputBytes: proposal.inputBytes ?? 0,
				latencyMs: proposal.latencyMs ?? 0,
			})
		}

		for (const echoText of suppressedEchoTexts) {
			this.emitTelemetry({
				kind: 'stt',
				status: 'ok',
				label: '已抑制外放回声',
				detail: echoText.slice(0, 60),
				meetingId: session.meetingId,
			})
		}

		const liveCtx = this.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const tailTurn = this.buildResidualInterimTurn(session, track, stageCaption, currentEntities)
		if (track === 'remote') {
			session.lastRemoteInterim = tailTurn ? { text: tailTurn.text, updatedAtMs: Date.now() } : null
		}

		if (committedTurns.length === 0) {
			if (stageCaption === null) {
				const detail = this.vault.getMeeting(session.meetingId)
				if (detail) {
					this.emit({
						type: 'transcript_updated',
						meetingId: session.meetingId,
						turns: detail.turns,
						tails: [{ track, turn: null }],
					})
				}
			}
			return
		}

		const lastTurn = committedTurns[committedTurns.length - 1]!
		session.lastRawSpeakerByTrack[track] = lastTurn.speaker
		session.turnSeq = Math.max(session.turnSeq, this.vault.getMaxTurnSeq(session.meetingId))
		const isRecordingPhase = this.activeCaptures.get(session.meetingId)?.phase === 'recording'

		const isPendingDraft =
			proposal.owner === 'realtime_take0' && proposal.calibrationStatus === 'pending'
		for (let idx = 0; idx < committedTurns.length; idx++) {
			const rawTurn = committedTurns[idx]!
			const needsImmediateTranslate =
				!isPendingDraft &&
				Boolean(
					liveCtx &&
					!rawTurn.translation &&
					shouldTranslateText(rawTurn.text, rawTurn.track, liveCtx.translation),
				)
			const turn: TranscriptTurn = isPendingDraft
				? { ...rawTurn, calibrationStatus: 'draft' }
				: needsImmediateTranslate
					? { ...rawTurn, calibrationStatus: 'translating' }
					: rawTurn.refined
						? { ...rawTurn, calibrationStatus: 'calibrated' }
						: rawTurn
			const isLast = idx === committedTurns.length - 1
			this.emit({
				type: 'transcript_committed',
				meetingId: session.meetingId,
				turn,
				...(isLast ? { tail: { track, turn: tailTurn } } : {}),
			})

			if (!isPendingDraft) {
				if (needsImmediateTranslate && liveCtx) {
					this.enqueueTranslation(session.meetingId, turn, liveCtx.translation)
				}
				if (!turn.paralinguistics) {
					this.maybeEnqueueLiveParalinguistics(session.meetingId, turn, session.destinationPolicy)
				}
			}

			// Wait for calibrated turns on periodic ticks once cold-start title/tags have run (cuts Workspace LLM calls ~45%)
			if (!isPendingDraft || !session.hasRunFirstTick) {
				session.dirtyTurnsSinceTick += 1
			}
			if (isRecordingPhase && this.aiEndSilenceMs > 0) {
				const recentTurns =
					liveCtx && liveCtx.recentTurns.length > 0 ? liveCtx.recentTurns.slice(-2) : [turn]
				const nowMs = Date.now()
				if (
					hasFarewellSignal(recentTurns) &&
					nowMs >= session.aiAutoEndCooldownUntilMs &&
					session.turnSeq > session.aiAutoEndDismissedTurnSeq
				) {
					session.farewellCueAtMs = nowMs
					this.armFarewellCheckTimer(session)
				} else {
					session.farewellCueAtMs = null
					if (session.pendingAiEnd && session.turnSeq > session.pendingAiEnd.turnSeq) {
						session.pendingAiEnd = null
					}
				}
			}
		}

		if (
			isRecordingPhase &&
			!session.hasRunFirstTick &&
			this.firstTickDelayMs < this.periodicIntervalMs &&
			session.nextTickAtMs - Date.now() > this.firstTickDelayMs
		) {
			this.armPeriodicTimer(session, this.firstTickDelayMs)
			this.emit({
				type: 'ai_status',
				meetingId: session.meetingId,
				busy: false,
				label: '监听中',
				countdown: this.computeCountdownSec(session.meetingId),
			})
		}
	}

	private resolveLiveTurnCalibrationStatus(
		session: ActiveSession,
		turn: TranscriptTurn,
		translation: TranslationSettings | null | undefined,
	): 'draft' | 'calibrating' | 'translating' | 'calibrated' {
		const coordinator = session.batchCoordinator
		if (coordinator?.isCalibratingTurn(turn.id)) return 'calibrating'
		if (coordinator?.hasPendingCalibrationTurn(turn.id)) return 'draft'
		if (
			translation &&
			!turn.translation &&
			shouldTranslateText(turn.text, turn.track, translation)
		) {
			return 'translating'
		}
		return 'calibrated'
	}

	private handleSkippedCalibrationTurns(
		session: ActiveSession,
		info: { track: AudioTrack; turnIds: readonly string[] },
	): void {
		if (this.discarded.has(session.meetingId) || info.turnIds.length === 0) return
		const detail = this.vault.getMeeting(session.meetingId)
		if (!detail) return
		const targetSet = new Set(info.turnIds)
		const translatingIds: string[] = []
		const settledIds: string[] = []
		for (const turn of detail.turns) {
			if (!targetSet.has(turn.id)) continue
			if (!turn.translation && shouldTranslateText(turn.text, turn.track, detail.translation)) {
				translatingIds.push(turn.id)
				this.enqueueTranslation(session.meetingId, turn, detail.translation)
			} else {
				settledIds.push(turn.id)
			}
			if (!turn.paralinguistics) {
				this.maybeEnqueueLiveParalinguistics(
					session.meetingId,
					turn,
					session.destinationPolicy,
					detail.dirName,
				)
			}
		}
		if (translatingIds.length > 0) {
			this.emit({
				type: 'transcript_calibration_state',
				meetingId: session.meetingId,
				turnIds: translatingIds,
				status: 'translating',
			})
		}
		if (settledIds.length > 0) {
			this.emit({
				type: 'transcript_calibration_state',
				meetingId: session.meetingId,
				turnIds: settledIds,
				status: 'calibrated',
			})
		}
	}

	private sweepMissingTranslations(session: ActiveSession): void {
		if (this.discarded.has(session.meetingId)) return
		const detail = this.vault.getMeeting(session.meetingId)
		if (!detail || !detail.translation.enabled) return
		const coordinator = session.batchCoordinator
		const translatingIds: string[] = []
		for (const turn of detail.turns) {
			if (coordinator?.hasPendingCalibrationTurn(turn.id)) continue
			if (!turn.translation && shouldTranslateText(turn.text, turn.track, detail.translation)) {
				translatingIds.push(turn.id)
				this.enqueueTranslation(session.meetingId, turn, detail.translation)
			}
		}
		if (translatingIds.length > 0) {
			this.emit({
				type: 'transcript_calibration_state',
				meetingId: session.meetingId,
				turnIds: translatingIds,
				status: 'translating',
			})
		}
	}

	private handleCalibratedBatchTurns(session: ActiveSession, event: CalibratedTurnsEvent): void {
		if (this.discarded.has(session.meetingId)) return
		if (event.audioMs > 0) {
			this.recordUsage({
				meetingId: session.meetingId,
				category: 'stt_batch',
				operation: 'live_batch_calibrate',
				provider: event.providerId,
				model: event.providerModel,
				status: 'ok',
				requestCount: 1,
				outputChars: event.updatedTurns.reduce((sum, t) => sum + t.text.length, 0),
				audioMs: event.audioMs,
				inputBytes: event.inputBytes,
				latencyMs: event.latencyMs,
			})
		}
		if (
			event.updatedTurns.length === 0 &&
			event.removedTurnIds.length === 0 &&
			event.skippedTurnIds.length === 0
		) {
			return
		}

		const detail = this.vault.getMeeting(session.meetingId)
		const translationSettings = detail?.translation ?? null

		// When M Take 0 drafts collapse into N authoritative turns (removedTurnIds > 0), broadcast the reconciled
		// turn array omitting `tails` so LiveCaptionStage stays undisturbed while replaced drafts disappear atomically.
		if (event.removedTurnIds.length > 0 && event.allTurns.length > 0) {
			this.emit({
				type: 'transcript_updated',
				meetingId: session.meetingId,
				turns: event.allTurns.map((t) => ({
					...t,
					calibrationStatus: this.resolveLiveTurnCalibrationStatus(session, t, translationSettings),
				})),
			})
		} else {
			// O(K) incremental WS delivery: omit `tail` so LiveCaptionStage is never disturbed
			for (const turn of event.updatedTurns) {
				this.emit({
					type: 'transcript_committed',
					meetingId: session.meetingId,
					turn: {
						...turn,
						calibrationStatus: this.resolveLiveTurnCalibrationStatus(
							session,
							turn,
							translationSettings,
						),
					},
				})
			}
		}

		if (event.updatedTurns.length > 0) {
			session.dirtyTurnsSinceTick += event.updatedTurns.length
		}

		if (detail && event.updatedTurns.length > 0) {
			const prog = normalizeRosoProgress(detail.rosoProgress)
			const dirtySet = new Set(prog.dirtyTurnIds ?? [])
			for (const t of event.updatedTurns) dirtySet.add(t.id)
			this.vault.saveRosoProgress(session.meetingId, {
				...prog,
				dirtyTurnIds: [...dirtySet],
			})
			for (const turn of event.updatedTurns) {
				if (shouldTranslateText(turn.text, turn.track, detail.translation)) {
					this.enqueueTranslation(session.meetingId, turn, detail.translation)
				}
				if (!turn.paralinguistics) {
					this.maybeEnqueueLiveParalinguistics(
						session.meetingId,
						turn,
						session.destinationPolicy,
						detail.dirName,
					)
				}
			}
		}

		if (event.skippedTurnIds.length > 0) {
			this.handleSkippedCalibrationTurns(session, {
				track: event.track,
				turnIds: event.skippedTurnIds,
			})
		}
	}

	private checkParalinguisticsEnabled(
		meetingId: string,
		destinationPolicy?: AudioDestinationPolicy,
	): { enabled: boolean; destinationPolicy: AudioDestinationPolicy } {
		const policy = destinationPolicy ?? this.resolveEffectiveDestinationPolicy(meetingId)
		if (!this.analyzeTurnParalinguistics) {
			return { enabled: false, destinationPolicy: policy }
		}
		if (!this.isParalinguisticsEnabledFn) {
			return { enabled: true, destinationPolicy: policy }
		}
		return {
			enabled: this.isParalinguisticsEnabledFn({ meetingId, destinationPolicy: policy }),
			destinationPolicy: policy,
		}
	}

	private maybeEnqueueLiveParalinguistics(
		meetingId: string,
		turn: TranscriptTurn,
		destinationPolicy: AudioDestinationPolicy,
		dirName?: string,
	): void {
		if (this.discarded.has(meetingId)) return
		const check = this.checkParalinguisticsEnabled(meetingId, destinationPolicy)
		if (!check.enabled) return
		if (
			!shouldAnalyzeTurnAudio({
				startMs: turn.startMs,
				endMs: turn.endMs,
				text: turn.text,
				overlap: turn.overlap,
			})
		) {
			return
		}
		const targetDirName = dirName ?? this.vault.getMeeting(meetingId)?.dirName
		if (!targetDirName) return
		const wavPath = this.vault.audioPath(targetDirName, turn.track)
		if (existsSync(wavPath)) {
			this.enqueueParalinguistics(meetingId, turn, wavPath, check.destinationPolicy)
		}
	}

	private schedulePostMeetingParalinguistics(meetingId: string): void {
		if (!this.analyzeTurnParalinguistics || this.discarded.has(meetingId)) return
		const check = this.checkParalinguisticsEnabled(meetingId)
		if (!check.enabled) return
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return
		const eligible = detail.turns
			.filter(
				(turn) =>
					!turn.paralinguistics &&
					shouldAnalyzeTurnAudio({
						startMs: turn.startMs,
						endMs: turn.endMs,
						text: turn.text,
						overlap: turn.overlap,
					}),
			)
			.slice(0, 40)
		for (const turn of eligible) {
			const wavPath = this.vault.audioPath(detail.dirName, turn.track)
			if (existsSync(wavPath)) {
				this.enqueueParalinguistics(meetingId, turn, wavPath, check.destinationPolicy)
			}
		}
	}

	private async recoverUnresolvedCaptureGaps(
		meetingId: string,
		captureGeneration: number,
	): Promise<void> {
		const isAborted = () =>
			this.discarded.has(meetingId) ||
			this.sessions.has(meetingId) ||
			this.activeCaptures.get(meetingId)?.generation !== captureGeneration
		const journalState = this.vault.getCaptureJournalState(meetingId)
		if (!journalState.hasUnresolved && !journalState.hasPendingCalibration) return

		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return
		const destinationPolicy: AudioDestinationPolicy = journalState.hasLocalOnlyPolicy
			? 'local_only'
			: this.resolveEffectiveDestinationPolicy(meetingId)
		const provider = this.resolveLiveBatchProvider(destinationPolicy, this.getStt())
		if (!provider) return
		const isLocalProvider =
			provider.id === 'kiwy-batch-stt' || provider.id === 'kiwy' || provider.id === 'kiwy-batch'
		const hotwords = this.buildMeetingHotwords(detail)
		let mutated = false
		const updatedTurnsForRefresh: TranscriptTurn[] = []

		const makeAcousticSilenceChecker = (wavBuffer: Buffer, sendLo: number) => {
			const pcmSamples = Math.max(0, Math.floor((wavBuffer.byteLength - 44) / 2))
			const pcmView = new Int16Array(pcmSamples)
			for (let i = 0; i < pcmSamples; i++) {
				pcmView[i] = wavBuffer.readInt16LE(44 + i * 2)
			}
			return (lo: number, hi: number): boolean => {
				const relLo = Math.max(0, Math.min(pcmSamples, Math.round(lo - sendLo)))
				const relHi = Math.max(relLo, Math.min(pcmSamples, Math.round(hi - sendLo)))
				if (relHi <= relLo) return true
				return isAcousticSilenceFromPcm16(pcmView.subarray(relLo, relHi), {
					mode: 'post_empty_asr',
				})
			}
		}

		// Infer a single unambiguous remote speaker for recovered gaps (e.g. 1v1 meeting with 1 known remote participant)
		const distinctNamedRemoteSpeakers = [
			...new Set(
				detail.turns
					.filter(
						(t) =>
							t.track === 'remote' &&
							t.speaker.trim().length > 0 &&
							!/^(?:远端(?:-\d+)?|remote(?:-\d+)?|未知|未识别|unknown)$/i.test(t.speaker.trim()),
					)
					.map((t) => t.speaker.trim()),
			),
		]
		const singleAttendeeName = (() => {
			const people = this.vault.listPeople()
			const micSpeakers = new Set(
				detail.turns.filter((t) => t.track === 'mic').map((t) => t.speaker.trim().toLowerCase()),
			)
			const remoteAttendees = (detail.attendees ?? [])
				.map((a) => {
					const matched = matchPersonInDirectory(a.name, people)
					const resolved = (matched?.name ?? a.name).trim()
					if (!resolved || /^(?:我|me)$/i.test(resolved)) return null
					if (micSpeakers.has(resolved.toLowerCase())) return null
					return resolved
				})
				.filter((n): n is string => Boolean(n))
			const unique = [...new Set(remoteAttendees)]
			return unique.length === 1 ? unique[0]! : null
		})()
		const inferredRemoteFallbackSpeaker =
			distinctNamedRemoteSpeakers.length === 1
				? distinctNamedRemoteSpeakers[0]!
				: singleAttendeeName
					? `远端-1 (${singleAttendeeName})`
					: null

		const resolveRecoverySpeaker = ({
			track,
			voice,
			speakerOverride,
		}: {
			track: AudioTrack
			voice: string | null
			speakerOverride?: string
		}) => {
			const isRoomMic = track === 'mic' && detail.mode === 'mic'
			const rawLabel =
				speakerOverride?.trim() ||
				voice?.trim() ||
				(isRoomMic ? ROOM_MIC_UNKNOWN_SPEAKER : track === 'mic' ? '我' : '远端')
			if (
				track === 'remote' &&
				inferredRemoteFallbackSpeaker &&
				/^(?:远端(?:-\d+)?|remote(?:-\d+)?)$/i.test(rawLabel)
			) {
				return this.resolveEffectiveSpeaker(
					undefined,
					track,
					inferredRemoteFallbackSpeaker,
					detail.workspace.entities,
				)
			}
			return this.resolveEffectiveSpeaker(undefined, track, rawLabel, detail.workspace.entities)
		}

		// 1. Recover unresolved capture gaps against the sealed WAV
		for (const gap of journalState.unresolved) {
			if (isAborted()) return
			if (gap.hiSample <= gap.loSample) continue
			const wavPath = this.vault.audioPath(detail.dirName, gap.track)
			if (!existsSync(wavPath)) continue
			const wavSize = statSync(wavPath).size
			const totalSamples = Math.max(0, Math.floor((wavSize - 44) / 2))
			const clampedHi = Math.min(totalSamples, gap.hiSample)
			if (clampedHi <= gap.loSample) continue
			// Verify full physical read span [sendLo, clampedHi) for cloud egress (including left context!).
			// Allow recovering this explicit unresolved gap ONLY when the gap itself was positively authorized cloud_allowed.
			const desiredSendLo = Math.max(0, gap.loSample - 16_000)
			const sendLo =
				!isLocalProvider &&
				!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
					track: gap.track,
					loSample: desiredSendLo,
					hiSample: clampedHi,
					requirePositiveJournal: true,
					allowUnresolvedRecovery: true,
				})
					? gap.loSample
					: desiredSendLo
			if (
				!isLocalProvider &&
				!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
					track: gap.track,
					loSample: sendLo,
					hiSample: clampedHi,
					requirePositiveJournal: true,
					allowUnresolvedRecovery: true,
				})
			) {
				continue
			}

			const telemetryId = this.emitTelemetry({
				kind: 'batch',
				status: 'running',
				label: `停录自动补录 (${gap.track === 'mic' ? '我' : '远端'})`,
				detail: `${((clampedHi - gap.loSample) / 16_000).toFixed(1)}s`,
				model: provider.modelName ?? provider.id,
				meetingId,
			})
			const t0 = performance.now()
			let telemetryClosed = false
			const closeTel = (status: 'ok' | 'error', label: string, detailText?: string) => {
				if (telemetryClosed) return
				telemetryClosed = true
				this.emitTelemetry({
					id: telemetryId,
					kind: 'batch',
					status,
					label,
					detail: detailText,
					latencyMs: Math.round(performance.now() - t0),
					model: provider.modelName ?? provider.id,
					meetingId,
				})
			}
			try {
				const slice = await readOpenWavSampleSliceAsync({
					filePath: wavPath,
					loSample: sendLo,
					hiSample: clampedHi,
					publishedSamples: totalSamples,
				})
				if (isAborted()) {
					closeTel('ok', `补录已中止 (${gap.track === 'mic' ? '我' : '远端'})`, '会话已重置')
					return
				}
				const isAcousticSilence = makeAcousticSilenceChecker(slice.wavBuffer, sendLo)
				const res = await provider.transcribeBuffer({
					audioBuffer: slice.wavBuffer,
					mimeType: 'audio/wav',
					hotwords,
					enableDiarization: gap.track === 'remote' || detail.mode === 'mic',
					timeoutMs: Math.max(this.batchDeadlineMs ?? 18_000, 20_000),
				})
				if (isAborted()) {
					closeTel('ok', `补录已中止 (${gap.track === 'mic' ? '我' : '远端'})`, '会话已重置')
					return
				}
				const planned = planBatchWindowCommit({
					track: gap.track,
					mode: detail.mode,
					region: gap.region,
					sendLo,
					watermark: gap.loSample,
					probeEnd: clampedHi,
					phrases: res.phrases,
					timingMode: res.timingMode,
					diarSnapshot: null,
					diarEnabledForTrack: false,
					committedSuffix: [],
					heldHead: [],
					forceCut: true,
					isEndFlush: true,
					isAcousticSilence,
				})
				const resolvedHi = Math.min(clampedHi, Math.max(gap.loSample, planned.nextWatermark))
				if (
					planned.outcome === 'committed' &&
					planned.blocks.length > 0 &&
					resolvedHi > gap.loSample
				) {
					// If planner stopped early (e.g. unrecognized voiced tail or truncated WAV), split gap atomically first!
					if (resolvedHi < gap.hiSample) {
						this.vault.splitUnresolvedCaptureGap(meetingId, {
							track: gap.track,
							region: gap.region,
							gapLoSample: gap.loSample,
							gapHiSample: gap.hiSample,
							resolvedHiSample: resolvedHi,
							destinationPolicy: gap.destinationPolicy,
							remainderHash: computeCaptureWindowHash({
								track: gap.track,
								region: gap.region,
								loSample: resolvedHi,
								hiSample: gap.hiSample,
								outcome: 'unresolved',
							}),
						})
					}
					const windowHash = computeCaptureWindowHash({
						track: gap.track,
						region: gap.region,
						loSample: gap.loSample,
						hiSample: resolvedHi,
						outcome: 'committed',
						plans: planned.blocks,
					})
					const pub = this.vault.publishLiveBatchWindow(meetingId, {
						track: gap.track,
						region: gap.region,
						loSample: gap.loSample,
						hiSample: resolvedHi,
						windowHash,
						settledToSample: resolvedHi,
						destinationPolicy: gap.destinationPolicy,
						calibrationStatus: 'done',
						owner: 'batch',
						plans: planned.blocks,
						deferDerived: true,
						insertChronologically: true,
						resolveSpeaker: resolveRecoverySpeaker,
					})
					updatedTurnsForRefresh.push(...pub.committedTurns)
					mutated = true
				} else if (planned.outcome === 'silence' && resolvedHi > gap.loSample) {
					if (resolvedHi < gap.hiSample) {
						this.vault.splitUnresolvedCaptureGap(meetingId, {
							track: gap.track,
							region: gap.region,
							gapLoSample: gap.loSample,
							gapHiSample: gap.hiSample,
							resolvedHiSample: resolvedHi,
							destinationPolicy: gap.destinationPolicy,
							remainderHash: computeCaptureWindowHash({
								track: gap.track,
								region: gap.region,
								loSample: resolvedHi,
								hiSample: gap.hiSample,
								outcome: 'unresolved',
							}),
						})
					}
					const windowHash = computeCaptureWindowHash({
						track: gap.track,
						region: gap.region,
						loSample: gap.loSample,
						hiSample: resolvedHi,
						outcome: 'silence',
						plans: [],
					})
					this.vault.recordCaptureJournalOutcome(meetingId, {
						track: gap.track,
						region: gap.region,
						loSample: gap.loSample,
						hiSample: resolvedHi,
						windowHash,
						outcome: 'silence',
						settledToSample: resolvedHi,
						destinationPolicy: gap.destinationPolicy,
					})
					mutated = true
				}
				closeTel(
					planned.outcome === 'hold' ? 'error' : 'ok',
					planned.outcome === 'hold'
						? `补录返回空识别 (${gap.track === 'mic' ? '我' : '远端'})`
						: `补录完成 (${gap.track === 'mic' ? '我' : '远端'})`,
					`${planned.blocks.length} 块`,
				)
			} catch (err) {
				closeTel(
					'error',
					`补录失败 (${gap.track === 'mic' ? '我' : '远端'})`,
					err instanceof Error ? err.message.slice(0, 120) : String(err),
				)
			} finally {
				if (!telemetryClosed) {
					closeTel('error', `补录未完成 (${gap.track === 'mic' ? '我' : '远端'})`)
				}
			}
		}

		// 2. Recover persisted pending/retrying/failed Workflow-B1 calibrations against sealed WAV
		if (journalState.hasPendingCalibration && !isAborted()) {
			const emptyPendingKeys = journalState.pendingCalibration
				.filter((w) => w.turnIds.length === 0)
				.map((w) => ({
					track: w.track,
					region: w.region,
					loSample: w.loSample,
					hiSample: w.hiSample,
				}))
			if (emptyPendingKeys.length > 0) {
				this.vault.updateCaptureJournalCalibration(meetingId, emptyPendingKeys, {
					status: 'done',
				})
				mutated = true
			}
			const timeline = this.vault.loadMeetingTimeline(meetingId)
			const turnsById = new Map(detail.turns.map((t) => [t.id, t]))
			const maxCalWindowSamples = 28 * 16_000
			for (const track of ['remote', 'mic'] as const) {
				const pendingForTrack = journalState.pendingCalibration
					.filter((w) => w.track === track && w.turnIds.length > 0)
					.sort((a, b) => a.loSample - b.loSample)
				if (pendingForTrack.length === 0) continue

				const wavPath = this.vault.audioPath(detail.dirName, track)
				if (!existsSync(wavPath)) continue
				const wavSize = statSync(wavPath).size
				const totalSamples = Math.max(0, Math.floor((wavSize - 44) / 2))
				if (totalSamples <= 0) continue

				const trackBlocks = timeline.blocks.filter((b) => b.track === track)
				const cutClips = timeline.clips.filter(
					(c): c is Extract<TimelineClip, { kind: 'cut.auto' | 'cut.ai' }> =>
						c.track === track && (c.kind === 'cut.auto' || c.kind === 'cut.ai'),
				)
				// Merge persisted acoustic.diar clips on this track so stop-time recovery preserves exact speaker voices
				const trackDiarClips = timeline.clips.filter(
					(c): c is Extract<TimelineClip, { kind: 'acoustic.diar' }> =>
						c.track === track && c.kind === 'acoustic.diar',
				)
				const mergedDiarSnapshot =
					trackDiarClips.length > 0
						? {
								covered: trackDiarClips.flatMap((c) => c.value.covered),
								activity: trackDiarClips.flatMap((c) => c.value.activity),
								assignments: trackDiarClips.flatMap((c) => c.value.assignments),
							}
						: null
				const existingAsrTakes = timeline.clips
					.filter(
						(c): c is Extract<TimelineClip, { kind: 'take.asr' }> =>
							c.track === track && c.kind === 'take.asr' && !c.value.deleted,
					)
					.sort((a, b) => a.value.base[0] - b.value.base[0])

				const resolveWindowTargets = (
					w: (typeof pendingForTrack)[number],
				): Array<
					CalibrationTargetTurn & {
						windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number }
					}
				> => {
					const out: Array<
						CalibrationTargetTurn & {
							windowKey: { track: AudioTrack; region: number; loSample: number; hiSample: number }
						}
					> = []
					for (const turnId of w.turnIds) {
						const turn = turnsById.get(turnId)
						if (!turn) continue
						let chosen: Extract<TimelineClip, { kind: 'cut.auto' | 'cut.ai' }> | null = null
						let stIdx = -1
						for (const clip of cutClips) {
							const idx = clip.value.starts.findIndex((s) => s.id === turnId)
							if (idx < 0) continue
							const candSt = clip.value.starts[idx]!
							const candBlock = trackBlocks.find(
								(b) => b.first <= candSt.at && candSt.at < b.first + b.pieces.length,
							)
							const overlapsWindow =
								candBlock !== undefined &&
								candBlock.pcm[0] < w.hiSample &&
								w.loSample < candBlock.pcm[1]
							if (overlapsWindow && (!chosen || clip.kind === 'cut.ai')) {
								chosen = clip
								stIdx = idx
							} else if (!chosen) {
								chosen = clip
								stIdx = idx
							}
						}
						if (!chosen || stIdx < 0) continue
						const st = chosen.value.starts[stIdx]!
						const nextSt = chosen.value.starts[stIdx + 1]
						const base: [number, number] = [st.at, nextSt ? nextSt.at : chosen.value.base[1]]
						const block = trackBlocks.find(
							(b) => b.first <= base[0] && base[1] <= b.first + b.pieces.length,
						)
						if (!block) continue
						const firstIdx = Math.max(0, base[0] - block.first)
						const lastIdx = Math.max(
							firstIdx,
							Math.min(block.est.length - 1, base[1] - 1 - block.first),
						)
						const pcmLo = block.est[firstIdx]?.[0] ?? block.pcm[0]
						const pcmHi = block.est[lastIdx]?.[1] ?? block.pcm[1]
						out.push({
							turnId,
							blockSeq: block.seq,
							track,
							region: block.region,
							base,
							pcm: [pcmLo, Math.max(pcmLo + 1, pcmHi)],
							speaker: turn.speaker,
							voice: st.voice,
							take0Text: turn.text,
							windowKey: {
								track: w.track,
								region: w.region,
								loSample: w.loSample,
								hiSample: w.hiSample,
							},
						})
					}
					return out
				}

				let idx = 0
				let committedSuffix: SeamTokenEvidence[] = []
				let heldHead: SeamTokenEvidence[] = []
				let authWatermark: number | null = null
				let authRegion: number | null = null
				let prevTurnState: PreviousAuthoritativeTurnState | null = null
				while (idx < pendingForTrack.length && !isAborted()) {
					const group: typeof pendingForTrack = [pendingForTrack[idx]!]
					const groupLo = group[0]!.loSample
					let groupHi = group[0]!.hiSample
					idx += 1
					while (idx < pendingForTrack.length) {
						const next = pendingForTrack[idx]!
						if (next.region !== group[0]!.region) break
						if (next.loSample > groupHi) break
						if (next.hiSample - groupLo > maxCalWindowSamples) break
						group.push(next)
						groupHi = Math.max(groupHi, next.hiSample)
						idx += 1
					}

					const rawTargets = group.flatMap(resolveWindowTargets)
					const windowKeys = group.map((w) => ({
						track: w.track,
						region: w.region,
						loSample: w.loSample,
						hiSample: w.hiSample,
					}))
					if (rawTargets.length === 0) {
						this.vault.updateCaptureJournalCalibration(meetingId, windowKeys, { status: 'done' })
						continue
					}

					// Filter out fenced targets cleanly without spanning across human edits/annotations
					const fencedIds = this.vault.getCalibrationFencedTurnIds(meetingId, rawTargets)
					const targets = rawTargets.filter((t) => !fencedIds.has(t.turnId))
					if (targets.length === 0) {
						this.vault.updateCaptureJournalCalibration(meetingId, windowKeys, {
							status: 'skipped_fenced',
						})
						prevTurnState = null
						heldHead = []
						continue
					}

					// Seed prevTurnState & authWatermark from immediately preceding live `take.asr` clip so stop-time
					// tail windows stitch open mid-sentence tails and drop duplicate trailing Take 0 boxes cleanly!
					const groupRegion = group[0]!.region
					if (authRegion !== groupRegion) {
						authWatermark = null
						prevTurnState = null
						committedSuffix = []
						heldHead = []
						const firstBaseLo = targets[0]!.base[0]
						const prevTake = [...existingAsrTakes]
							.reverse()
							.find((c) => c.value.base[1] <= firstBaseLo && (c.value.turns?.length ?? 0) > 0)
						if (prevTake && prevTake.value.turns && prevTake.value.turns.length > 0) {
							const lastTt = prevTake.value.turns[prevTake.value.turns.length - 1]!
							const lastText = prevTake.value.pieces
								.slice(lastTt.first, lastTt.after)
								.join('')
								.trim()
							if (lastText) {
								const lastStartMs =
									lastTt.startMs ?? Math.round((prevTake.value.pcm[0] * 1000) / 16_000)
								const lastEndMs =
									lastTt.endMs ?? Math.round((prevTake.value.pcm[1] * 1000) / 16_000)
								authWatermark = Math.max(groupLo, prevTake.value.pcm[1])
								prevTurnState = {
									turnId: lastTt.id,
									clipKey: prevTake.key,
									track,
									region: groupRegion,
									speaker: lastTt.speaker,
									voice: lastTt.voice ?? null,
									text: lastText,
									startMs: lastStartMs,
									endMs: lastEndMs,
									chars: lastText.length,
									durationSec: Math.max(0, (lastEndMs - lastStartMs) / 1000),
									isOpen: !/[.。?？!！…]["”’」』》】）)\]]*\s*$/.test(lastText),
									maiSpeaker: null,
								}
								const tailStart = Math.max(lastTt.first, lastTt.after - 24)
								committedSuffix = []
								for (let pi = tailStart; pi < lastTt.after; pi++) {
									const piece = prevTake.value.pieces[pi] ?? ''
									const span = prevTake.value.times[pi] ?? prevTake.value.pcm
									committedSuffix.push({
										track,
										speakerHint: null,
										normText: piece
											.toLowerCase()
											.replace(
												/[\s,，、.。?？!！;；:：…·—\-~～'"”’“‘」』》】）)\](（【《「『]+/g,
												'',
											),
										loSample: span[0],
										hiSample: span[1],
										piece,
									})
								}
							}
						}
					}

					const clampedHi = Math.min(totalSamples, groupHi)
					if (clampedHi <= groupLo) continue
					const effectiveAuthW =
						authWatermark !== null ? Math.max(0, Math.min(clampedHi, authWatermark)) : groupLo
					const desiredSendLo = Math.max(0, Math.min(groupLo, effectiveAuthW) - 24_000)
					const sendLo =
						!isLocalProvider &&
						!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
							track,
							loSample: desiredSendLo,
							hiSample: clampedHi,
							requirePositiveJournal: true,
						})
							? groupLo
							: desiredSendLo
					if (
						!isLocalProvider &&
						!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
							track,
							loSample: sendLo,
							hiSample: clampedHi,
							requirePositiveJournal: true,
						})
					) {
						this.vault.updateCaptureJournalCalibration(meetingId, windowKeys, {
							status: 'skipped_fenced',
						})
						continue
					}

					const telemetryId = this.emitTelemetry({
						kind: 'batch',
						status: 'running',
						label: `停录精校收敛 (${track === 'mic' ? '我' : '远端'})`,
						detail: `${targets.length} 段 · ${((clampedHi - groupLo) / 16_000).toFixed(1)}s`,
						model: provider.modelName ?? provider.id,
						meetingId,
					})
					const t0 = performance.now()
					let telemetryClosed = false
					const closeTel = (status: 'ok' | 'error', label: string, detailText?: string) => {
						if (telemetryClosed) return
						telemetryClosed = true
						this.emitTelemetry({
							id: telemetryId,
							kind: 'batch',
							status,
							label,
							detail: detailText,
							latencyMs: Math.round(performance.now() - t0),
							model: provider.modelName ?? provider.id,
							meetingId,
						})
					}
					try {
						const slice = await readOpenWavSampleSliceAsync({
							filePath: wavPath,
							loSample: sendLo,
							hiSample: clampedHi,
							publishedSamples: totalSamples,
						})
						if (isAborted()) {
							closeTel('ok', `停录精校已中止 (${track === 'mic' ? '我' : '远端'})`, '会话已重置')
							return
						}
						const res = await provider.transcribeBuffer({
							audioBuffer: slice.wavBuffer,
							mimeType: 'audio/wav',
							hotwords,
							enableDiarization: track === 'remote' || detail.mode === 'mic',
							timeoutMs: Math.max(this.batchDeadlineMs ?? 18_000, 20_000),
						})
						if (isAborted()) {
							closeTel('ok', `停录精校已中止 (${track === 'mic' ? '我' : '远端'})`, '会话已重置')
							return
						}

						const isFinalGroup = idx >= pendingForTrack.length
						const extracted = extractAuthoritativeSentences({
							track,
							phrases: res.phrases,
							timingMode: res.timingMode,
							sendLo,
							sendHi: clampedHi,
							windowHi: clampedHi,
							authWatermark: effectiveAuthW,
							committedSuffix,
							heldHead,
							isEndFlush: isFinalGroup,
						})

						let verdict: Decision2WindowVerdict | null = null
						const d2Client =
							!isLocalProvider && extracted.sentences.length > 0
								? (this.getDecision2Client?.() ?? null)
								: null
						if (d2Client) {
							try {
								const d2Lo = Math.max(
									sendLo,
									Math.min(effectiveAuthW, extracted.sentences[0]!.loSample),
								)
								const d2Hi = Math.min(
									clampedHi,
									Math.max(
										clampedHi,
										extracted.sentences[extracted.sentences.length - 1]!.hiSample,
									),
								)
								const curAudioSlice =
									d2Hi > d2Lo
										? await readOpenWavSampleSliceAsync({
												filePath: wavPath,
												loSample: d2Lo,
												hiSample: d2Hi,
												publishedSamples: totalSamples,
											})
										: slice
								let prevTailWav: Buffer | null = null
								if (prevTurnState && prevTurnState.endMs > 0) {
									const prevEndS = Math.min(
										totalSamples,
										Math.round((prevTurnState.endMs * 16_000) / 1000),
									)
									const prevLoS = Math.max(0, prevEndS - Math.round(2.5 * 16_000))
									if (prevEndS - prevLoS >= Math.round(0.35 * 16_000)) {
										const pSlice = await readOpenWavSampleSliceAsync({
											filePath: wavPath,
											loSample: prevLoS,
											hiSample: prevEndS,
											publishedSamples: totalSamples,
										}).catch(() => null)
										prevTailWav = pSlice?.wavBuffer ?? null
									}
								}
								verdict = await d2Client.evaluateWindow({
									track,
									currentAudioWav: curAudioSlice.wavBuffer,
									prevTailAudioWav: prevTailWav,
									prevTailText: prevTurnState?.text,
									prevTurnChars: prevTurnState?.chars,
									prevTurnDurationSec: prevTurnState?.durationSec,
									prevTurnOpen: prevTurnState?.isOpen,
									prevSpeakerLabel: prevTurnState?.speaker,
									sentences: extracted.d2Candidates,
									glossary: hotwords,
								})
								this.recordUsage({
									meetingId,
									category: 'turn_detection',
									operation: 'live_decision2_window',
									provider: 'gemini-decision-2',
									model: verdict.model,
									status: 'ok',
									requestCount: 1,
									inputTokens: verdict.inputTokens,
									inputBytes: verdict.inputBytes,
									latencyMs: verdict.latencyMs,
								})
							} catch {
								verdict = null
							}
						}

						const plan = planAuthoritativeWindow({
							track,
							mode: detail.mode,
							sentences: extracted.sentences,
							prevTurn: prevTurnState,
							verdict,
							diarSnapshot: mergedDiarSnapshot,
							diarEnabledForTrack: mergedDiarSnapshot !== null,
							isEndFlush: isFinalGroup,
						})

						const cleanupMap = new Map<string, string>()
						const cleanupClient = this.getLiteralCleanupClient?.() ?? null
						if (cleanupClient && !plan.droppedAsNoise) {
							const cleanupItems: Array<{ id: string; speaker: string; text: string }> = []
							if (
								plan.appendToPrev?.closedPrev &&
								plan.appendToPrev.needsCleanup &&
								prevTurnState
							) {
								cleanupItems.push({
									id: '__prev__',
									speaker: prevTurnState.speaker,
									text: plan.appendToPrev.mergedText,
								})
							}
							plan.newSegments.forEach((sItem, sIdx) => {
								if (!sItem.isOpen && sItem.needsCleanup) {
									cleanupItems.push({
										id: `seg-${sIdx}`,
										speaker: sItem.voice ?? (track === 'mic' ? '我' : '远端'),
										text: sItem.text,
									})
								}
							})
							if (cleanupItems.length > 0) {
								try {
									const cleanedRes = await cleanupClient.cleanTurns({
										items: cleanupItems,
										glossary: hotwords,
									})
									for (const item of cleanedRes.items) {
										if (item.changed && item.text.trim()) {
											cleanupMap.set(item.id, item.text.trim())
										}
									}
									this.recordUsage({
										meetingId,
										category: 'stt_batch',
										operation: 'live_literal_cleanup',
										provider: 'magpie',
										model: cleanedRes.model,
										status: 'ok',
										requestCount: 1,
										inputTokens: cleanedRes.inputTokens,
										outputTokens: cleanedRes.outputTokens,
										latencyMs: cleanedRes.latencyMs,
									})
								} catch {
									// preserve MAI-2.5 text on cleanup error
								}
							}
						}

						const committed = this.vault.applyAuthoritativeBatchWindow(meetingId, {
							track,
							draftRows: targets.map((t) => ({
								turnId: t.turnId,
								blockSeq: t.blockSeq,
								base: t.base,
							})),
							windowPcm: [Math.min(groupLo, effectiveAuthW), clampedHi],
							appendToPrev:
								plan.appendToPrev && prevTurnState
									? {
											turnId: plan.appendToPrev.turnId,
											clipKey: plan.appendToPrev.clipKey,
											expectedText: prevTurnState.text,
											pieces: plan.appendToPrev.pieces,
											times: plan.appendToPrev.times,
											...(cleanupMap.has('__prev__')
												? { cleanedText: cleanupMap.get('__prev__') }
												: {}),
											hiSample: plan.appendToPrev.hiSample,
											endMs: plan.appendToPrev.endMs,
											voice: prevTurnState.voice,
										}
									: null,
							newSegments: plan.droppedAsNoise
								? []
								: plan.newSegments.map((sItem, sIdx) => ({
										pieces: sItem.pieces,
										times: sItem.times,
										...(cleanupMap.has(`seg-${sIdx}`)
											? { cleanedText: cleanupMap.get(`seg-${sIdx}`) }
											: {}),
										loSample: sItem.loSample,
										hiSample: sItem.hiSample,
										voice: sItem.voice,
										...(sItem.speakerOverride ? { speakerOverride: sItem.speakerOverride } : {}),
										...(sItem.overlap ? { overlap: true } : {}),
									})),
							journalUpdates: windowKeys.map((w) => ({ ...w, status: 'done' as const })),
							resolveSpeaker: resolveRecoverySpeaker,
							deferDerived: true,
						})

						if (committed.updatedTurns.length > 0 || committed.removedTurnIds.length > 0) {
							updatedTurnsForRefresh.push(...committed.updatedTurns)
							mutated = true
						}

						authWatermark = extracted.nextAuthWatermark
						authRegion = groupRegion
						committedSuffix = extracted.committedSuffix
						heldHead = extracted.heldHead
						if (committed.lastTurnInfo) {
							const lastSegOpen =
								plan.newSegments.length > 0
									? plan.newSegments[plan.newSegments.length - 1]!.isOpen
									: plan.appendToPrev
										? !plan.appendToPrev.closedPrev
										: false
							prevTurnState = {
								...committed.lastTurnInfo,
								track,
								region: groupRegion,
								chars: committed.lastTurnInfo.text.length,
								durationSec: Math.max(
									0,
									(committed.lastTurnInfo.endMs - committed.lastTurnInfo.startMs) / 1000,
								),
								isOpen: lastSegOpen,
								maiSpeaker:
									plan.newSegments[plan.newSegments.length - 1]?.maiSpeaker ??
									extracted.sentences[extracted.sentences.length - 1]?.maiSpeaker ??
									null,
							}
						}

						closeTel(
							'ok',
							`停录精校完成 (${track === 'mic' ? '我' : '远端'})`,
							`${targets.length}→${committed.updatedTurns.length} 段`,
						)
					} catch (err) {
						this.vault.updateCaptureJournalCalibration(meetingId, windowKeys, {
							status: 'failed',
							incrementRetry: true,
						})
						closeTel(
							'error',
							`停录精校失败 (${track === 'mic' ? '我' : '远端'})`,
							err instanceof Error ? err.message.slice(0, 120) : String(err),
						)
					} finally {
						if (!telemetryClosed) {
							closeTel('error', `停录精校未完成 (${track === 'mic' ? '我' : '远端'})`)
						}
					}
				}
			}
		}

		if (mutated) {
			this.vault.flushDerivedMeetingState(meetingId)
			const refreshed = this.vault.getMeeting(meetingId)
			if (refreshed) {
				if (updatedTurnsForRefresh.length > 0) {
					const prog = normalizeRosoProgress(refreshed.rosoProgress)
					const dirtySet = new Set(prog.dirtyTurnIds ?? [])
					for (const t of updatedTurnsForRefresh) dirtySet.add(t.id)
					this.vault.saveRosoProgress(meetingId, {
						...prog,
						dirtyTurnIds: [...dirtySet],
					})
					for (const t of updatedTurnsForRefresh) {
						if (shouldTranslateText(t.text, t.track, refreshed.translation)) {
							this.enqueueTranslation(meetingId, t, refreshed.translation)
						}
					}
				}
				this.emit({
					type: 'transcript_updated',
					meetingId,
					turns: refreshed.turns,
				})
			}
		}
	}

	private handleSttEvent(session: ActiveSession, ev: SttTranscriptEvent): void {
		if (this.discarded.has(session.meetingId)) return
		if (ev.type === 'error') {
			session.sttUsage[ev.track].errors += 1
			this.emitTelemetry({
				kind: 'stt',
				status: 'error',
				label: 'STT 流异常',
				detail: ev.message || ev.speakerLabel,
				meetingId: session.meetingId,
			})
			return
		}

		if (session.batchCoordinator) {
			if (ev.type === 'hypothesis' || ev.type === 'interim') {
				const hadCaption =
					session.batchCoordinator.stages[ev.track].getSnapshot(Date.now()) !== null
				const snap = session.batchCoordinator.pushStreamHypothesis(ev.track, ev.text, {
					speaker: ev.speakerLabel,
					startMs: ev.startMs,
					endMs: ev.endMs,
				})
				if (snap) {
					if (ev.text.trim()) this.markTranscriptActivity(session)
					// Always emit when snap is non-null (even when hypothesis clears to '' while confirmed remains)
					// so LiveStageStore receives hypothesisText='' and applies its 240ms anti-flicker hold cleanly.
					this.emitLiveStageCaption(session, ev.track, snap, {
						speaker: ev.speakerLabel,
						startMs: ev.startMs,
						endMs: ev.endMs,
					})
				} else if (hadCaption) {
					if (ev.track === 'remote') session.lastRemoteInterim = null
					const detail = this.vault.getMeeting(session.meetingId)
					if (detail) {
						this.emit({
							type: 'transcript_updated',
							meetingId: session.meetingId,
							turns: detail.turns,
							tails: [{ track: ev.track, turn: null }],
						})
					}
				}
				return
			}

			if (ev.type === 'delta') {
				if (ev.text.length === 0) return
				if (ev.text.trim()) this.markTranscriptActivity(session)
				const snap = session.batchCoordinator.pushStreamDelta(
					ev.track,
					ev.text,
					session.streamEpoch[ev.track],
					{ speaker: ev.speakerLabel, startMs: ev.startMs, endMs: ev.endMs },
				)
				if (snap) {
					this.emitLiveStageCaption(session, ev.track, snap, {
						speaker: ev.speakerLabel,
						startMs: ev.startMs,
						endMs: ev.endMs,
					})
				}
				return
			}
		}

		if (ev.type === 'hypothesis' || ev.type === 'interim') {
			const hadCaption = session.captures[ev.track].getResidualCaption() !== null
			session.captures[ev.track].setHypothesis(ev.text)
			if (ev.text.trim()) {
				this.markTranscriptActivity(session)
				this.emitResidualCaption(
					session,
					ev.track,
					ev.type === 'interim'
						? { speaker: ev.speakerLabel, startMs: ev.startMs, endMs: ev.endMs }
						: undefined,
				)
			} else if (hadCaption) {
				const remaining = session.captures[ev.track].getResidualCaption()
				if (remaining) {
					this.emitResidualCaption(session, ev.track)
				} else {
					if (ev.track === 'remote') session.lastRemoteInterim = null
					const detail = this.vault.getMeeting(session.meetingId)
					if (detail) {
						this.emit({
							type: 'transcript_updated',
							meetingId: session.meetingId,
							turns: detail.turns,
							tails: [{ track: ev.track, turn: null }],
						})
					}
				}
			}
			return
		}

		if (ev.type === 'delta') {
			if (ev.text.length === 0) return
			if (ev.text.trim()) this.markTranscriptActivity(session)
			const admitted = session.captures[ev.track].pushStableText(ev.text)
			if (admitted.length > 0) {
				this.commitAdmittedBatches(session, ev.track, admitted)
			} else if (ev.text.trim()) {
				this.emitResidualCaption(session, ev.track)
			}
			return
		}

		if (!ev.text.trim()) return
		this.markTranscriptActivity(session)

		// Synthetic pre-segmented final turn (MockSttProvider / offline fixtures)
		const startMs = Math.max(0, ev.startMs)
		const endMs = Math.max(startMs, ev.endMs)
		const batch = session.captures[ev.track].admitSyntheticBlock({
			text: ev.text,
			startMs,
			endMs,
		})
		if (batch) {
			this.commitAdmittedBatches(session, ev.track, [batch], {
				syntheticFallbackSpeaker: ev.speakerLabel,
			})
		}
	}

	private getOrCreateTranslationLane(meetingId: string): TranslationLane {
		let lane = this.translationLanes.get(meetingId)
		if (!lane) {
			lane = { generation: 0, active: 0, pending: [], retryTimers: new Set() }
			this.translationLanes.set(meetingId, lane)
		}
		return lane
	}

	private clearTranslationRetryTimers(lane: TranslationLane): void {
		for (const timer of lane.retryTimers) clearTimeout(timer)
		lane.retryTimers.clear()
	}

	private scheduleTranslationRetry(
		meetingId: string,
		lane: TranslationLane,
		job: TranslationJob,
	): void {
		const nextAttempt = (job.attempt ?? 0) + 1
		if (nextAttempt > 1 || this.discarded.has(meetingId) || lane.generation !== job.generation) {
			return
		}
		const timer = setTimeout(() => {
			lane.retryTimers.delete(timer)
			if (this.discarded.has(meetingId) || lane.generation !== job.generation) return
			const retryJob: TranslationJob = { ...job, attempt: nextAttempt }
			const existingIdx = lane.pending.findIndex((item) => item.turnId === job.turnId)
			if (existingIdx >= 0) {
				lane.pending[existingIdx] = retryJob
			} else {
				lane.pending.push(retryJob)
			}
			this.pumpTranslationLane(meetingId, lane)
		}, 1200)
		timer.unref?.()
		lane.retryTimers.add(timer)
	}

	private enqueueTranslation(
		meetingId: string,
		turn: TranscriptTurn,
		settings: TranslationSettings,
	): void {
		const lane = this.getOrCreateTranslationLane(meetingId)
		const job: TranslationJob = {
			turnId: turn.id,
			track: turn.track,
			sourceText: turn.text,
			startMs: turn.startMs,
			endMs: turn.endMs,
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
		const translationLlm = this.getTranslationLlm()
		let llmUsage: LlmTokenUsage | undefined
		try {
			const langLabel =
				job.settings.targetLang === 'zh'
					? 'Simplified Chinese'
					: job.settings.targetLang === 'en'
						? 'English'
						: 'Japanese'
			const glossary = this.buildMeetingHotwords(this.vault.getMeetingSummary(meetingId))
			const glossaryHint =
				glossary.length > 0
					? ` Keep these domain terms accurate: ${glossary.slice(0, 40).join(', ')}.`
					: ''
			const systemPrompt = `Translate the user's meeting utterance accurately into ${langLabel}.${glossaryHint} Output ONLY the translated text without quotes or commentary.`
			const translated = await translationLlm.generateText({
				systemPrompt,
				userPrompt: job.sourceText,
				reasoningEffort: this.getTranslationEffort(),
				onUsage: (u) => {
					llmUsage = u
				},
			})
			const clean = translated.trim()
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'translation',
				status: 'ok',
				label: '翻译完成',
				detail: `→ ${job.settings.targetLang}`,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_translation',
				operation: `translate_${job.settings.targetLang}`,
				provider: translationLlm.id,
				model: translationLlm.modelName ?? translationLlm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + job.sourceText.length,
				outputChars: clean.length,
				latencyMs,
			})
			if (this.discarded.has(meetingId) || lane.generation !== job.generation) return
			if (!clean) {
				this.scheduleTranslationRetry(meetingId, lane, job)
				return
			}
			const currentSummary = this.vault.getMeetingSummary(meetingId)
			if (
				!currentSummary ||
				!currentSummary.translation.enabled ||
				currentSummary.translation.targetLang !== job.settings.targetLang ||
				!shouldTranslateText(job.sourceText, job.track, currentSummary.translation)
			) {
				return
			}
			const recordingNow = this.isRecordingActive(meetingId)
			const updated = this.vault.updateTurnEnrichment(
				meetingId,
				job.turnId,
				{ translation: clean },
				{
					expectedTrack: job.track,
					expectedText: job.sourceText,
					expectedStartMs: job.startMs,
					expectedEndMs: job.endMs,
					deferDerived: recordingNow,
				},
			)
			if (updated) {
				this.emit({
					type: 'transcript_committed',
					meetingId,
					turn: recordingNow ? { ...updated, calibrationStatus: 'calibrated' } : updated,
				})
			}
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'translation',
				status: 'error',
				label: '翻译失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_translation',
				operation: `translate_${job.settings.targetLang}`,
				provider: translationLlm.id,
				model: translationLlm.modelName ?? translationLlm.id,
				status: 'error',
				requestCount: 1,
				inputChars: job.sourceText.length,
				latencyMs,
			})
			this.scheduleTranslationRetry(meetingId, lane, job)
		}
	}

	private getOrCreateParalinguisticLane(meetingId: string): ParalinguisticLane {
		let lane = this.paralinguisticLanes.get(meetingId)
		if (!lane) {
			lane = {
				generation: 0,
				active: 0,
				activeControllers: new Set(),
				activeTurnIds: new Set(),
				inFlightSignatures: new Set(),
				analyzedSignatures: new Set(),
				pending: [],
			}
			this.paralinguisticLanes.set(meetingId, lane)
		}
		return lane
	}

	private buildParalinguisticSignature(track: AudioTrack, startMs: number, endMs: number): string {
		return `${track}:${Math.round(startMs / 500)}:${Math.round(endMs / 500)}`
	}

	private enqueueParalinguistics(
		meetingId: string,
		turn: TranscriptTurn,
		wavPath: string,
		destinationPolicy: AudioDestinationPolicy,
	): void {
		const lane = this.getOrCreateParalinguisticLane(meetingId)
		const sig = this.buildParalinguisticSignature(turn.track, turn.startMs, turn.endMs)
		if (lane.analyzedSignatures.has(sig) || lane.inFlightSignatures.has(sig)) {
			return
		}
		const job: ParalinguisticJob = {
			turnId: turn.id,
			wavPath,
			text: turn.text,
			startMs: turn.startMs,
			endMs: turn.endMs,
			track: turn.track,
			speaker: turn.speaker,
			destinationPolicy,
			generation: lane.generation,
		}
		const existingIdx = lane.pending.findIndex((p) => p.turnId === turn.id)
		if (existingIdx >= 0) {
			lane.pending[existingIdx] = job
		} else {
			if (lane.pending.length >= 48) {
				lane.pending.shift()
			}
			lane.pending.push(job)
		}
		this.pumpParalinguisticLane(meetingId, lane)
	}

	private pumpParalinguisticLane(meetingId: string, lane: ParalinguisticLane): void {
		while (lane.pending.length > 0 && lane.active < 2) {
			let pickIdx = -1
			for (let i = 0; i < lane.pending.length; i++) {
				const cand = lane.pending[i]!
				const candSig = this.buildParalinguisticSignature(cand.track, cand.startMs, cand.endMs)
				if (lane.analyzedSignatures.has(candSig)) {
					lane.pending.splice(i, 1)
					i -= 1
					continue
				}
				if (lane.activeTurnIds.has(cand.turnId) || lane.inFlightSignatures.has(candSig)) {
					continue
				}
				pickIdx = i
				break
			}
			if (pickIdx < 0) break
			const job = lane.pending.splice(pickIdx, 1)[0]!
			const sig = this.buildParalinguisticSignature(job.track, job.startMs, job.endMs)
			lane.active += 1
			lane.activeTurnIds.add(job.turnId)
			lane.inFlightSignatures.add(sig)
			void this.runParalinguisticJob(meetingId, lane, job).finally(() => {
				lane.active -= 1
				lane.activeTurnIds.delete(job.turnId)
				lane.inFlightSignatures.delete(sig)
				this.pumpParalinguisticLane(meetingId, lane)
			})
		}
	}

	private async runParalinguisticJob(
		meetingId: string,
		lane: ParalinguisticLane,
		job: ParalinguisticJob,
	): Promise<void> {
		const analyzer = this.analyzeTurnParalinguistics
		if (!analyzer || !existsSync(job.wavPath)) return
		if (job.destinationPolicy === 'local_only' || this.vault.hasMeetingLocalOnlyPolicy(meetingId)) {
			return
		}
		const { loSample, hiSample } = resolveParalinguisticClipWindow(
			job.startMs,
			job.endMs,
			12,
			TIMELINE_SAMPLE_RATE,
		)
		const activeSess = this.sessions.get(meetingId)
		const requiresJournalGate =
			Boolean(activeSess?.batchCoordinator) ||
			this.vault.getCaptureJournalState(meetingId).hasAnyRecord
		if (
			requiresJournalGate &&
			!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
				track: job.track,
				loSample,
				hiSample,
				requirePositiveJournal: true,
			})
		) {
			return
		}
		const defaultModel = 'gemini-decision-2'
		const telemetryId = this.emitTelemetry({
			kind: 'audio_jev',
			status: 'running',
			label: 'Decision 2 语调分析…',
			detail: job.speaker,
			model: defaultModel,
			meetingId,
		})
		const t0 = performance.now()
		const clipMs = Math.min(12_000, Math.max(0, job.endMs - job.startMs))
		const clipBytes = 44 + Math.round((clipMs / 1000) * 16000) * 2
		const ac = new AbortController()
		lane.activeControllers.add(ac)
		let usageMeta: { provider: string; inputTokens?: number; inputBytes?: number } | null = null
		try {
			const para = await analyzer({
				meetingId,
				destinationPolicy: job.destinationPolicy,
				wavPath: job.wavPath,
				startMs: job.startMs,
				endMs: job.endMs,
				track: job.track,
				speaker: job.speaker,
				text: job.text,
				signal: ac.signal,
				onUsage: (info) => {
					usageMeta = info
				},
			})
			if (ac.signal.aborted || lane.generation !== job.generation) {
				this.emitTelemetry({
					id: telemetryId,
					kind: 'audio_jev',
					status: 'ok',
					label: 'Decision 2 已取消',
					detail: job.speaker,
					latencyMs: Math.round(performance.now() - t0),
					model: defaultModel,
					meetingId,
				})
				return
			}
			if (!para) {
				this.emitTelemetry({
					id: telemetryId,
					kind: 'audio_jev',
					status: 'ok',
					label: 'Decision 2 已跳过',
					detail: job.speaker,
					latencyMs: Math.round(performance.now() - t0),
					model: defaultModel,
					meetingId,
				})
				return
			}
			const latencyMs = para.latencyMs ?? Math.round(performance.now() - t0)
			const modelUsed = para.model || defaultModel
			const emoZh = EMOTION_ZH_LABELS[para.emotion] ?? para.emotionLabel
			const confPct = Math.round(para.emotionConfidence * 100)
			const conflictPct = Math.round(para.conflictScore * 100)
			const isConflict = para.conflictScore >= 0.48
			const cueParts: string[] = []
			if (isConflict) cueParts.push(`冲突 ${conflictPct}%`)
			if ((para.hesitationScore ?? 0) >= 0.6) {
				cueParts.push(`犹豫 ${Math.round((para.hesitationScore ?? 0) * 100)}%`)
			}
			if ((para.urgencyScore ?? 0) >= 0.48) {
				cueParts.push(`紧迫 ${Math.round((para.urgencyScore ?? 0) * 100)}%`)
			}
			const cueSuffix = cueParts.length > 0 ? ` · ${cueParts.join(' · ')}` : ''
			this.emitTelemetry({
				id: telemetryId,
				kind: 'audio_jev',
				status: isConflict ? 'fallback' : 'ok',
				label: isConflict ? '语气冲突预警' : '声学副语言已标注',
				detail: `${job.speaker} · ${emoZh} ${confPct}%${cueSuffix}`,
				latencyMs,
				model: modelUsed,
				meetingId,
			})
			const resolvedMeta = usageMeta as {
				provider: string
				inputTokens?: number
				inputBytes?: number
			} | null
			this.recordUsage({
				meetingId,
				category: 'audio_jev',
				operation: `analyze_${job.track}`,
				provider: resolvedMeta?.provider ?? 'gemini',
				model: modelUsed,
				status: 'ok',
				requestCount: 1,
				...(typeof resolvedMeta?.inputTokens === 'number' && resolvedMeta.inputTokens > 0
					? { inputTokens: resolvedMeta.inputTokens }
					: {}),
				audioMs: clipMs,
				inputBytes: resolvedMeta?.inputBytes ?? clipBytes,
				latencyMs,
			})
			if (this.discarded.has(meetingId) || lane.generation !== job.generation) return
			const recordingNow = this.isRecordingActive(meetingId)
			const updated = this.vault.updateTurnEnrichment(
				meetingId,
				job.turnId,
				{ paralinguistics: para },
				{
					expectedTrack: job.track,
					expectedText: job.text,
					expectedStartMs: job.startMs,
					expectedEndMs: job.endMs,
					deferDerived: recordingNow,
				},
			)
			if (updated) {
				const sig = this.buildParalinguisticSignature(job.track, job.startMs, job.endMs)
				lane.analyzedSignatures.add(sig)
				if (lane.analyzedSignatures.size > 512) {
					const oldest = lane.analyzedSignatures.values().next().value
					if (oldest !== undefined) lane.analyzedSignatures.delete(oldest)
				}
				this.emit({
					type: 'transcript_committed',
					meetingId,
					turn:
						recordingNow && updated.refined
							? { ...updated, calibrationStatus: 'calibrated' }
							: updated,
				})
			}
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			if (ac.signal.aborted || lane.generation !== job.generation) {
				this.emitTelemetry({
					id: telemetryId,
					kind: 'audio_jev',
					status: 'ok',
					label: 'Decision 2 已取消',
					detail: job.speaker,
					latencyMs,
					model: defaultModel,
					meetingId,
				})
				return
			}
			this.emitTelemetry({
				id: telemetryId,
				kind: 'audio_jev',
				status: 'error',
				label: 'Decision 2 分析失败',
				detail: err instanceof Error ? err.message.slice(0, 120) : undefined,
				latencyMs,
				model: defaultModel,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'audio_jev',
				operation: `analyze_${job.track}`,
				provider: 'gemini',
				model: defaultModel,
				status: 'error',
				requestCount: 1,
				audioMs: clipMs,
				inputBytes: clipBytes,
				latencyMs,
			})
		} finally {
			lane.activeControllers.delete(ac)
		}
	}

	async pauseMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.pauseMeetingInner(meetingId))
	}

	private async pauseMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const session = this.sessions.get(meetingId)
		if (session && !session.paused) {
			session.paused = true
			const capture = this.activeCaptures.get(meetingId)
			if (capture) capture.phase = 'paused'
			session.accumulatedMs += Date.now() - session.startedAtMs
			this.clearPeriodicTimer(session)
			this.clearIdleTimer(session)
			this.clearAutoEndState(session, true)
			this.clearSttReconnectTimers(session)
			this.teardownLiveTranslate(session, { nextPhase: 'paused' })
			if (session.idleWarningEmitted) {
				session.idleWarningEmitted = false
				this.emit({ type: 'idle_cleared', meetingId })
			}
			if (session.mockPulseTimer) {
				clearInterval(session.mockPulseTimer)
				session.mockPulseTimer = null
			}
			this.clearHelperReconnectTimer(session)
			const pausingHelper = session.helperWs
			session.helperWs = null
			pausingHelper?.close()
			session.micPendingPcm.length = 0
			session.remotePendingPcm.length = 0
			const pausingMicStt = session.micStt
			const pausingRemoteStt = session.remoteStt
			const pausingDiar = session.diarizer
			session.micStt = null
			session.remoteStt = null
			session.diarizer = null
			// Drain final STT/diar commits while the closing epoch is still active, THEN invalidate epochs
			await pausingMicStt?.close().catch(() => {})
			await pausingRemoteStt?.close().catch(() => {})
			await pausingDiar?.flush().catch(() => {})
			await pausingDiar?.close().catch(() => {})
			session.streamEpoch.mic += 1
			session.streamEpoch.remote += 1
			session.diarEpoch += 1
			// Close and publish residual regions BEFORE disabling diarization so evidence is used and nothing is dropped
			if (session.batchCoordinator) {
				await session.batchCoordinator.drainAll(['paused', 'draining'])
				session.batchCoordinator.setDiarizationEnabled('mic', false)
				session.batchCoordinator.setDiarizationEnabled('remote', false)
				if (session.lastRemoteInterim) {
					session.lastRemoteInterim = null
					const refreshed = this.vault.getMeeting(meetingId)
					if (refreshed) {
						this.emit({
							type: 'transcript_updated',
							meetingId,
							turns: refreshed.turns,
							tails: [
								{ track: 'mic', turn: null },
								{ track: 'remote', turn: null },
							],
						})
					}
				}
			} else {
				this.closeCaptureRegionAndCommit(session, 'mic')
				this.closeCaptureRegionAndCommit(session, 'remote')
				this.recordStreamingOnlyJournalSpan(session, 'mic')
				this.recordStreamingOnlyJournalSpan(session, 'remote')
			}
			session.captures.mic.setDiarizationEnabled(false)
			session.captures.remote.setDiarizationEnabled(false)
			this.vault.flushDerivedMeetingState(meetingId)
			this.flushSttUsage(session)
			this.flushDiarUsage(session)
		}
		const audioMs = session
			? Math.max(session.micWriter?.durationMs ?? 0, session.remoteWriter?.durationMs ?? 0)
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
		return this.runSerializedLifecycle(meetingId, () => this.resumeMeetingInner(meetingId))
	}

	private async resumeMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const session = this.sessions.get(meetingId)
		if (!session) {
			return this.startMeetingInner(meetingId)
		}
		if (session.paused) {
			session.paused = false
			const capture = this.activeCaptures.get(meetingId)
			if (capture) capture.phase = 'starting'
			session.destinationPolicy = this.resolveEffectiveDestinationPolicy(meetingId)
			session.mode = detail.mode
			session.diarTrack = detail.mode === 'mic' ? 'mic' : 'remote'
			session.startedAtMs = Date.now()
			if ((detail.mode === 'dual' || detail.mode === 'mic') && !session.micWriter) {
				const micPath = this.vault.audioPath(detail.dirName, 'mic')
				session.micWriter = new IncrementalWavWriter(micPath, 16000, 1, {
					append: existsSync(micPath),
				})
				session.streamingJournaledThrough.mic = session.micWriter.samplesWritten
				session.captures.mic.syncSampleCursor(session.micWriter.samplesWritten)
				session.batchCoordinator?.buffers.mic.syncCursor(session.micWriter.samplesWritten)
			}
			if ((detail.mode === 'dual' || detail.mode === 'remote') && !session.remoteWriter) {
				const remotePath = this.vault.audioPath(detail.dirName, 'remote')
				session.remoteWriter = new IncrementalWavWriter(remotePath, 16000, 1, {
					append: existsSync(remotePath),
				})
				session.streamingJournaledThrough.remote = session.remoteWriter.samplesWritten
				session.captures.remote.syncSampleCursor(session.remoteWriter.samplesWritten)
				session.batchCoordinator?.buffers.remote.syncCursor(session.remoteWriter.samplesWritten)
			}
			const stt = this.getStt()
			const nowResume = Date.now()
			session.lastTranscriptActivityAtMs = nowResume
			session.lastAudioActivityAtMs = nowResume
			session.idleWarningEmitted = false
			this.clearAutoEndState(session, false)
			if (session.destinationPolicy === 'cloud_allowed') {
				await this.attachSttStreams(session, stt, detail.mode, this.buildMeetingHotwords(detail))
			} else {
				session.liveTranslate.enabled = false
			}
			await this.attachDiarizerIfAvailable(session, detail.mode)
			this.connectHelperOrMockPulse(session, stt, detail.mode)
			if (session.liveTranslate.enabled && session.destinationPolicy === 'cloud_allowed') {
				this.openLiveTranslateStream(session)
			}
			this.armPeriodicTimer(session, this.periodicIntervalMs)
			this.armIdleTimer(session)
		}
		const summary = this.vault.updateMeetingStatus(
			meetingId,
			{ status: 'live' },
			{ setNotesStale: true },
		)
		const resumedCapture = this.activeCaptures.get(meetingId)
		if (resumedCapture && resumedCapture.phase === 'starting') {
			resumedCapture.phase = 'recording'
		}
		this.finalizeFailed.delete(meetingId)
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })
		if (session) {
			this.emitLiveTranslateState(session)
			this.sweepMissingTranslations(session)
		}
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async setRecordingMode(meetingId: string, mode: RecordingMode): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.setRecordingModeInner(meetingId, mode))
	}

	private async setRecordingModeInner(
		meetingId: string,
		mode: RecordingMode,
	): Promise<MeetingDetail> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const prevMode = detail.mode
		if (prevMode === mode) return detail

		const summary = this.vault.updateMeetingStatus(meetingId, { mode })
		if (summary) this.emit({ type: 'meeting_status', meeting: summary })

		const session = this.sessions.get(meetingId)
		if (!session) {
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}

		session.mode = mode
		if (mode === 'remote') session.micLevel = 0
		if (mode === 'mic') session.remoteLevel = 0
		this.emit({
			type: 'audio_level',
			meetingId,
			mic: session.micLevel,
			remote: session.remoteLevel,
		})

		if (session.paused) {
			session.diarTrack = mode === 'mic' ? 'mic' : 'remote'
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}

		const stt = this.getStt()
		const hotwords = this.buildMeetingHotwords(detail)
		const wantMic = mode === 'dual' || mode === 'mic'
		const wantRemote = mode === 'dual' || mode === 'remote'

		if (wantMic && !session.micWriter) {
			const micPath = this.vault.audioPath(detail.dirName, 'mic')
			session.micWriter = new IncrementalWavWriter(micPath, 16000, 1, {
				append: existsSync(micPath),
			})
			session.streamingJournaledThrough.mic = session.micWriter.samplesWritten
			session.captures.mic.syncSampleCursor(session.micWriter.samplesWritten)
			session.batchCoordinator?.buffers.mic.syncCursor(session.micWriter.samplesWritten)
		}
		if (wantRemote && !session.remoteWriter) {
			const remotePath = this.vault.audioPath(detail.dirName, 'remote')
			session.remoteWriter = new IncrementalWavWriter(remotePath, 16000, 1, {
				append: existsSync(remotePath),
			})
			session.streamingJournaledThrough.remote = session.remoteWriter.samplesWritten
			session.captures.remote.syncSampleCursor(session.remoteWriter.samplesWritten)
			session.batchCoordinator?.buffers.remote.syncCursor(session.remoteWriter.samplesWritten)
		}

		const nextDiarTrack: AudioTrack = mode === 'mic' ? 'mic' : 'remote'
		const diarTrackChanging = session.diarTrack !== nextDiarTrack
		const prevDiarTrack = session.diarTrack
		const tracksToCloseRegion = new Set<AudioTrack>()

		// Drain closing STT streams and closing diarizer FIRST so final commits + diar flushes land before closing regions ONCE
		if (!wantMic) {
			session.micReconnecting = false
			session.micPendingPcm.length = 0
			if (session.micStt) {
				const closing = session.micStt
				session.micStt = null
				await closing.close().catch(() => {})
			}
			session.streamEpoch.mic += 1
			tracksToCloseRegion.add('mic')
			this.flushSttUsage(session, 'mic')
		}

		if (!wantRemote) {
			session.remoteReconnecting = false
			session.remotePendingPcm.length = 0
			if (session.remoteStt) {
				const closing = session.remoteStt
				session.remoteStt = null
				await closing.close().catch(() => {})
			}
			session.streamEpoch.remote += 1
			tracksToCloseRegion.add('remote')
			this.flushSttUsage(session, 'remote')
		}

		if (diarTrackChanging) {
			const oldDiar = session.diarizer
			session.diarizer = null
			await oldDiar?.flush().catch(() => {})
			await oldDiar?.close().catch(() => {})
			session.diarEpoch += 1
			tracksToCloseRegion.add(prevDiarTrack)
		}

		for (const tr of tracksToCloseRegion) {
			if (session.batchCoordinator) {
				await session.batchCoordinator.drainTrack(tr, ['recording', 'draining'])
			} else {
				this.closeCaptureRegionAndCommit(session, tr)
			}
		}

		if (diarTrackChanging) {
			session.batchCoordinator?.setDiarizationEnabled(prevDiarTrack, false)
			const unblocked = session.captures[prevDiarTrack].setDiarizationEnabled(false)
			if (unblocked.length > 0) this.commitAdmittedBatches(session, prevDiarTrack, unblocked)
			this.flushDiarUsage(session)
			session.diarTrack = nextDiarTrack
		}

		if (session.destinationPolicy === 'cloud_allowed') {
			if (wantMic && !session.micStt) {
				session.micStt = (await this.openTrackSttStream(session, stt, 'mic', hotwords)).stream
			}
			if (wantRemote && !session.remoteStt) {
				session.remoteStt = (await this.openTrackSttStream(session, stt, 'remote', hotwords)).stream
			}
		}

		if (session.helperStreamMode !== mode && this.helperWsUrl) {
			this.clearHelperReconnectTimer(session)
			const prevHelper = session.helperWs
			session.helperWs = null
			prevHelper?.close()
			this.connectHelperOrMockPulse(session, stt, mode)
		}

		if (diarTrackChanging) {
			await this.attachDiarizerIfAvailable(session, mode)
		}

		this.emitLiveTranslateState(session)

		const modeLabel =
			mode === 'dual' ? 'Mix · mic + speaker' : mode === 'mic' ? 'Mic · 麦克风' : 'Speaker · 扬声器'
		this.emitTelemetry({
			kind: 'stt',
			status: 'ok',
			label: '已切换收音模式',
			detail: modeLabel,
			model: stt.id,
			meetingId,
		})

		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	async endMeeting(
		meetingId: string,
		options?: { asyncFinalize?: boolean; acknowledgeUnresolved?: boolean },
	): Promise<MeetingDetail> {
		const existingCaptureNow = this.activeCaptures.get(meetingId)
		if (existingCaptureNow?.endPromise) {
			if (!options?.asyncFinalize) {
				await existingCaptureNow.endPromise
			}
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}
		const inflightNow = this.finalizing.get(meetingId)
		if (inflightNow) {
			if (!options?.asyncFinalize) {
				await inflightNow
			}
			return this.vault.getMeeting(meetingId) as MeetingDetail
		}
		const { finalizeTask } = await this.runSerializedLifecycle(meetingId, () =>
			this.endMeetingBeginInner(meetingId, options),
		)
		if (!options?.asyncFinalize && finalizeTask) {
			await finalizeTask
		}
		return this.vault.getMeeting(meetingId) as MeetingDetail
	}

	private async endMeetingBeginInner(
		meetingId: string,
		options?: { asyncFinalize?: boolean; acknowledgeUnresolved?: boolean },
	): Promise<{ finalizeTask: Promise<void> | null }> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const existingCapture = this.activeCaptures.get(meetingId)
		if (existingCapture?.endPromise) {
			return { finalizeTask: existingCapture.endPromise.then(() => undefined) }
		}

		const inflight = this.finalizing.get(meetingId)
		if (inflight) {
			return { finalizeTask: inflight }
		}

		// Acquire or transition capture ownership synchronously BEFORE the first await
		const captureToken = existingCapture ?? {
			generation: ++this.captureGenerationSeq,
			phase: 'draining' as 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing',
		}
		captureToken.phase = 'draining'
		this.activeCaptures.set(meetingId, captureToken)

		let resolveEnd!: (value: MeetingDetail) => void
		let rejectEnd!: (err: unknown) => void
		const endPromise = new Promise<MeetingDetail>((resolve, reject) => {
			resolveEnd = resolve
			rejectEnd = reject
		})
		// Prevent unhandled rejection when caller passes asyncFinalize: true
		void endPromise.catch(() => {})
		captureToken.endPromise = endPromise

		const releaseCaptureIfOwned = () => {
			if (this.activeCaptures.get(meetingId) === captureToken) {
				this.activeCaptures.delete(meetingId)
			}
		}

		const session = this.sessions.get(meetingId)
		const hadDirtyTurns = Boolean(session && session.dirtyTurnsSinceTick > 0)
		let durationSec = detail.durationSec
		const skipLegacyEmptyRemoteRecovery =
			Boolean(session?.batchCoordinator) ||
			(!session && this.vault.getCaptureJournalState(meetingId).hasAnyRecord)

		try {
			if (session) {
				this.sessions.delete(meetingId)
				this.clearPeriodicTimer(session)
				this.clearIdleTimer(session)
				this.clearAutoEndState(session, true)
				this.clearSttReconnectTimers(session)
				this.teardownLiveTranslate(session, { nextPhase: 'off', disable: true })
				if (session.idleWarningEmitted) {
					session.idleWarningEmitted = false
					this.emit({ type: 'idle_cleared', meetingId })
				}
				if (session.mockPulseTimer) clearInterval(session.mockPulseTimer)
				this.clearHelperReconnectTimer(session)
				const endingHelper = session.helperWs
				session.helperWs = null
				endingHelper?.close()
				session.micPendingPcm.length = 0
				session.remotePendingPcm.length = 0
				const endingMicStt = session.micStt
				const endingRemoteStt = session.remoteStt
				const endingDiar = session.diarizer
				session.micStt = null
				session.remoteStt = null
				session.diarizer = null
				// Drain final STT/diar commits while the closing epoch is still active, THEN invalidate epochs
				await endingMicStt?.close().catch(() => {})
				await endingRemoteStt?.close().catch(() => {})
				await endingDiar?.flush().catch(() => {})
				await endingDiar?.close().catch(() => {})
				session.streamEpoch.mic += 1
				session.streamEpoch.remote += 1
				session.diarEpoch += 1
				// Close and commit Workflow A Take 0 immediately, cancel & join any in-flight live B1 request
				// so finalizeTask recovery never duplicates it, then seal WAV immediately!
				if (session.batchCoordinator) {
					await session.batchCoordinator.drainAll(['draining', 'paused', 'recording'])
					session.batchCoordinator.setDiarizationEnabled('mic', false)
					session.batchCoordinator.setDiarizationEnabled('remote', false)
					await session.batchCoordinator.cancelAndAwaitCalibration()
					session.batchCoordinator.dispose()
				} else {
					this.closeCaptureRegionAndCommit(session, 'mic')
					this.closeCaptureRegionAndCommit(session, 'remote')
					this.recordStreamingOnlyJournalSpan(session, 'mic')
					this.recordStreamingOnlyJournalSpan(session, 'remote')
				}
				session.captures.mic.setDiarizationEnabled(false)
				session.captures.remote.setDiarizationEnabled(false)
				this.vault.flushDerivedMeetingState(meetingId)
				this.flushSttUsage(session)
				this.flushDiarUsage(session)

				const wallMs = session.paused
					? session.accumulatedMs
					: session.accumulatedMs + (Date.now() - session.startedAtMs)
				const audioMs = Math.max(
					session.micWriter?.durationMs ?? 0,
					session.remoteWriter?.durationMs ?? 0,
				)
				session.micWriter?.close()
				session.remoteWriter?.close()
				this.vault.sealTrackAsset(meetingId, 'mic', this.vault.audioPath(detail.dirName, 'mic'))
				this.vault.sealTrackAsset(
					meetingId,
					'remote',
					this.vault.audioPath(detail.dirName, 'remote'),
				)
				durationSec =
					audioMs > 0
						? Math.max(1, Math.round(audioMs / 1000))
						: Math.max(detail.durationSec, 1, Math.round(wallMs / 1000))
			} else {
				const diskAudioMs = Math.max(
					readWavDurationMs(this.vault.audioPath(detail.dirName, 'mic')),
					detail.mode === 'dual' || detail.mode === 'remote'
						? readWavDurationMs(this.vault.audioPath(detail.dirName, 'remote'))
						: 0,
				)
				if (diskAudioMs > 0) {
					durationSec = Math.max(detail.durationSec, Math.round(diskAudioMs / 1000))
				}
			}
		} catch (err) {
			releaseCaptureIfOwned()
			rejectEnd(err)
			throw err
		}

		captureToken.phase = 'finalizing'
		// Seal recording status immediately so stopping never blocks on long post-meeting LLM jobs
		const sealedSummary = this.vault.updateMeetingStatus(meetingId, {
			status: 'completed',
			durationSec,
		})
		if (sealedSummary) {
			this.emit({
				type: 'meeting_status',
				meeting: { ...sealedSummary, recordingActive: true },
			})
		}

		const finalizeTask = (async () => {
			if (options?.asyncFinalize) {
				await new Promise<void>((resolve) => setImmediate(resolve))
			}
			const isAborted = () =>
				this.discarded.has(meetingId) ||
				this.sessions.has(meetingId) ||
				this.activeCaptures.get(meetingId) !== captureToken
			let finalSummaryToEmit: MeetingSummary | null = null
			try {
				if (isAborted()) return
				if (!skipLegacyEmptyRemoteRecovery) {
					await this.recoverEmptyRemoteTranscriptIfAvailable(meetingId, captureToken.generation)
				}
				if (isAborted()) return
				await this.recoverUnresolvedCaptureGaps(meetingId, captureToken.generation)
				if (isAborted()) return

				const current = this.vault.getMeeting(meetingId)
				if (!current) return
				const endProgress = normalizeRosoProgress(current.rosoProgress)
				const hasPendingForClose =
					(current.turns.length > 0 && current.workspace.timelineNodes.length === 0) ||
					hadDirtyTurns ||
					current.turns.length > endProgress.lastProcessedTurnSeq ||
					endProgress.incrementalRunsSinceConsolidation > 0
				if (hasPendingForClose) {
					await this.runWorkspaceJob(meetingId, undefined, { forceConsolidation: true })
				}
				if (isAborted()) return

				// Capture convergence gate: defer authoritative final notes until unresolved gaps AND pending calibrations converge
				const captureJournalState = this.vault.getCaptureJournalState(meetingId)
				if (
					(captureJournalState.hasUnresolved || captureJournalState.hasPendingCalibration) &&
					!options?.acknowledgeUnresolved
				) {
					const latestProg = normalizeRosoProgress(this.vault.getMeeting(meetingId)?.rosoProgress)
					this.vault.saveRosoProgress(meetingId, { ...latestProg, notesStale: true })
					this.emitTelemetry({
						kind: 'notes',
						status: 'fallback',
						label: captureJournalState.hasUnresolved
							? '存在待恢复录音区间 · 暂缓签发终版纪要'
							: '存在未收敛 Batch 精校区间 · 暂缓签发终版纪要',
						detail: captureJournalState.hasUnresolved
							? `${captureJournalState.unresolved.length} 段待恢复`
							: `${captureJournalState.pendingCalibration.length} 段待精校`,
						meetingId,
					})
					finalSummaryToEmit = this.vault.updateMeetingStatus(meetingId, {
						status: 'completed',
						durationSec,
					})
					return
				}

				// Short-critical-section notes synthesis: snapshot outside lock, commit inside lock
				const afterWs = this.vault.getMeeting(meetingId)
				if (!afterWs || isAborted()) return
				const beforeNotesRev = afterWs.notesRevision ?? 0
				const { notes, suggestedTitle, suggestedTagIds, synthesized } =
					await this.synthesizePostMeetingNotes(afterWs)
				if (isAborted()) return

				await this.runWithWriteLock(meetingId, () => {
					const latest = this.vault.getMeeting(meetingId)
					if (!latest || isAborted()) return
					if ((latest.notesRevision ?? 0) !== beforeNotesRev) {
						return
					}
					if (synthesized) {
						this.vault.saveNotes(meetingId, notes, { clearNotesStale: true })
						this.finalizeFailed.delete(meetingId)
					} else {
						this.vault.saveNotes(meetingId, notes, { setNotesStale: true })
						this.finalizeFailed.add(meetingId)
					}
					const afterSave = this.vault.getMeeting(meetingId)
					this.emit({
						type: 'notes_updated',
						meetingId,
						notes: afterSave?.notes ?? notes,
						...(afterSave?.notesRevision !== undefined
							? { notesRevision: afterSave.notesRevision }
							: {}),
					})
					if (afterSave) {
						this.emit({
							type: 'workspace_updated',
							meetingId,
							workspace: afterSave.workspace,
						})
					}

					if (suggestedTitle) {
						this.vault.updateMeetingTitle(meetingId, suggestedTitle)
					}
					if (suggestedTagIds.length > 0) {
						const mergedTags = [...new Set([...latest.tagIds, ...suggestedTagIds])]
						this.vault.updateMeetingMeta(meetingId, { tagIds: mergedTags })
					}
				})
				if (isAborted()) return

				finalSummaryToEmit = this.vault.updateMeetingStatus(meetingId, {
					status: 'completed',
					durationSec,
				})
				// Sweep any tail turns settled during stop-time recovery
				this.schedulePostMeetingParalinguistics(meetingId)
			} catch (err) {
				this.finalizeFailed.add(meetingId)
				rejectEnd(err)
				throw err
			} finally {
				this.finalizing.delete(meetingId)
				releaseCaptureIfOwned()
				const emittedSummary = finalSummaryToEmit ?? this.vault.getMeetingSummary(meetingId)
				if (emittedSummary && !this.discarded.has(meetingId)) {
					this.emit({
						type: 'meeting_status',
						meeting: { ...emittedSummary, recordingActive: this.isRecordingActive(meetingId) },
					})
				}
			}
			const finished = this.vault.getMeeting(meetingId)
			if (finished) {
				resolveEnd(finished)
			}
		})()

		this.finalizing.set(meetingId, finalizeTask)
		if (options?.asyncFinalize) {
			void finalizeTask.catch(() => {})
		}
		return { finalizeTask }
	}

	private invalidateMeetingLanes(meetingId: string): void {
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
			this.clearTranslationRetryTimers(lane)
		}
		const pLane = this.paralinguisticLanes.get(meetingId)
		if (pLane) {
			pLane.generation += 1
			pLane.pending.length = 0
			for (const ac of pLane.activeControllers) ac.abort()
			pLane.activeControllers.clear()
			pLane.activeTurnIds.clear()
			pLane.analyzedSignatures.clear()
		}
	}

	async discardMeeting(meetingId: string): Promise<void> {
		return this.runSerializedLifecycle(meetingId, () => this.discardMeetingInner(meetingId))
	}

	private async discardMeetingInner(meetingId: string): Promise<void> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status === 'completed') {
			throw new Error('Completed meeting is sealed and cannot be discarded')
		}

		this.invalidateMeetingLanes(meetingId)

		const session = this.sessions.get(meetingId)
		if (session) {
			await session.batchCoordinator?.cancelAndAwaitCalibration()
			session.batchCoordinator?.dispose()
			this.sessions.delete(meetingId)
			this.clearPeriodicTimer(session)
			this.clearIdleTimer(session)
			this.clearAutoEndState(session, true)
			this.clearSttReconnectTimers(session)
			this.teardownLiveTranslate(session, { nextPhase: 'off', disable: true })
			if (session.mockPulseTimer) clearInterval(session.mockPulseTimer)
			this.clearHelperReconnectTimer(session)
			const closingHelper = session.helperWs
			session.helperWs = null
			closingHelper?.close()
			await session.diarizer?.close().catch(() => {})
			await session.micStt?.close().catch(() => {})
			await session.remoteStt?.close().catch(() => {})
			session.micWriter?.close()
			session.remoteWriter?.close()
		}

		this.vault.deleteMeeting(meetingId)
		this.activeCaptures.delete(meetingId)
		this.emit({ type: 'meeting_deleted', meetingId })
	}

	async deleteMeeting(meetingId: string): Promise<void> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status !== 'completed') {
			await this.discardMeeting(meetingId)
			return
		}

		this.invalidateMeetingLanes(meetingId)

		this.vault.deleteMeeting(meetingId)
		this.activeCaptures.delete(meetingId)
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

	async previewLocalizedAsrTake(
		meetingId: string,
		turnId: string,
	): Promise<
		| {
				ok: true
				previewId: string
				meetingId: string
				turnId: string
				expectedRevision: number
				originalText: string
				previewText: string
		  }
		| {
				ok: false
				error:
					| Extract<LocalizedAsrTakeResult, { ok: false }>['error']
					| 'MEETING_NOT_FOUND'
					| 'RECORDING_ACTIVE'
					| 'STT_UNAVAILABLE'
		  }
	> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) return { ok: false, error: 'MEETING_NOT_FOUND' }
		if (this.isRecordingActive(meetingId)) return { ok: false, error: 'RECORDING_ACTIVE' }

		const expectedRevision = detail.transcriptRevision ?? 0
		const timeline = this.vault.loadMeetingTimeline(meetingId)
		const fencedTurnIds = this.vault.getFencedTurnIds(meetingId)
		const targetTurn = detail.turns.find((t) => t.id === turnId)
		if (!targetTurn) return { ok: false, error: 'ROW_NOT_FOUND' }

		const isLocalProviderId = (id: string) =>
			id === 'kiwy-batch-stt' || id === 'kiwy' || id === 'kiwy-batch'
		const targetLoSample = Math.max(0, Math.round((targetTurn.startMs / 1000) * 16_000))
		const targetHiSample = Math.max(
			targetLoSample + 1,
			Math.round((targetTurn.endMs / 1000) * 16_000),
		)
		const cloudAllowedForTurn = this.vault.isCloudAudioAllowedForMeeting(meetingId, {
			track: targetTurn.track,
			loSample: targetLoSample,
			hiSample: targetHiSample,
			requirePositiveJournal: true,
		})
		const hotwords = this.buildMeetingHotwords(detail)
		const transcribeClip = this.transcribeRepairClip
			? async (req: { wavBuffer: Buffer; clipLo: number; clipHi: number }) => {
					const res = await this.transcribeRepairClip?.({ ...req, hotwords })
					if (!res) throw new Error('transcribeRepairClip unavailable')
					return res
				}
			: (() => {
					const stt = this.getBatchStt?.() ?? this.getStt()
					if (!stt?.transcribeFile) return null
					if (!cloudAllowedForTurn && !isLocalProviderId(stt.id)) return null
					const transcribeFile = stt.transcribeFile.bind(stt)
					return async (req: { wavBuffer: Buffer; clipLo: number; clipHi: number }) => {
						if (
							!isLocalProviderId(stt.id) &&
							!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
								track: targetTurn.track,
								loSample: req.clipLo,
								hiSample: req.clipHi,
								requirePositiveJournal: true,
							})
						) {
							throw new Error('CLOUD_AUDIO_DENIED')
						}
						const tmpPath = join(tmpdir(), `roso-take-${randomUUID()}.wav`)
						writeFileSync(tmpPath, req.wavBuffer)
						try {
							const phrases = await transcribeFile({ wavPath: tmpPath, hotwords })
							return {
								text: phrases
									.map((p) => p.text.trim())
									.filter(Boolean)
									.join(' '),
								model: stt.modelName ?? stt.id,
							}
						} finally {
							try {
								unlinkSync(tmpPath)
							} catch {
								// Ignore temp cleanup failure
							}
						}
					}
				})()

		if (!transcribeClip) return { ok: false, error: 'STT_UNAVAILABLE' }

		let result: LocalizedAsrTakeResult
		try {
			result = await buildLocalizedAsrTake({
				turnId,
				blocks: timeline.blocks,
				clips: timeline.clips,
				fencedTurnIds,
				wavPath: this.vault.audioPath(detail.dirName, targetTurn.track),
				transcribeClip,
			})
		} catch {
			return { ok: false, error: 'STT_UNAVAILABLE' }
		}
		if (!result.ok) return result

		const nowMs = Date.now()
		for (const [key, entry] of this.takePreviews) {
			if (nowMs - entry.createdAtMs > 10 * 60_000) this.takePreviews.delete(key)
		}
		while (this.takePreviews.size >= 32) {
			const oldest = this.takePreviews.keys().next().value
			if (!oldest) break
			this.takePreviews.delete(oldest)
		}

		const previewId = `take-${randomUUID()}`
		this.takePreviews.set(previewId, {
			previewId,
			meetingId,
			turnId,
			expectedRevision,
			originalText: result.originalText,
			previewText: result.previewText,
			clip: result.clip,
			createdAtMs: nowMs,
		})
		return {
			ok: true,
			previewId,
			meetingId,
			turnId,
			expectedRevision,
			originalText: result.originalText,
			previewText: result.previewText,
		}
	}

	async applyLocalizedAsrTake(
		meetingId: string,
		input: { previewId: string; expectedRevision: number; turnId?: string },
	): Promise<{
		ok: true
		meetingId: string
		turnId: string
		revision: number
		turns: TranscriptTurn[]
	}> {
		const preview = this.takePreviews.get(input.previewId)
		if (
			!preview ||
			preview.meetingId !== meetingId ||
			(input.turnId !== undefined && preview.turnId !== input.turnId) ||
			Date.now() - preview.createdAtMs > 10 * 60_000
		) {
			if (preview) this.takePreviews.delete(input.previewId)
			throw new OpenPlatformNotFoundError(
				'TAKE_PREVIEW_NOT_FOUND',
				`Localized re-ASR preview not found or expired: ${input.previewId}`,
			)
		}
		if (input.expectedRevision !== preview.expectedRevision) {
			throw new OpenPlatformConflictError(
				'STALE_REVISION',
				`Expected revision ${input.expectedRevision} does not match preview revision ${preview.expectedRevision}`,
			)
		}

		return this.runWithWriteLock(meetingId, () => {
			if (this.isRecordingActive(meetingId)) {
				throw new OpenPlatformConflictError(
					'RECORDING_ACTIVE',
					'Cannot apply localized ASR take while recording is active',
				)
			}
			const latest = this.vault.getMeeting(meetingId)
			if (!latest) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			const entities = latest.workspace.entities
			const edited = this.vault.applyTimelineClipEdits(meetingId, {
				upserts: [preview.clip],
				source: 'user',
				enforceFences: true,
				expectedRevision: input.expectedRevision,
				rewindProgress: true,
				resolveSpeaker: ({ track, voice, speakerOverride }) => {
					if (speakerOverride?.trim()) return speakerOverride.trim()
					const base = voice?.trim() || (track === 'mic' ? '我' : '远端')
					return formatSpeakerWithEntities(base, entities)
				},
			})
			if (!edited) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			this.takePreviews.delete(input.previewId)
			this.emit({ type: 'transcript_updated', meetingId, turns: edited.turns })
			return {
				ok: true as const,
				meetingId,
				turnId: preview.turnId,
				revision: edited.revision,
				turns: edited.turns,
			}
		})
	}

	private async recoverEmptyRemoteTranscriptIfAvailable(
		meetingId: string,
		captureGen?: number,
	): Promise<void> {
		const stt = this.getBatchStt?.() ?? this.getStt()
		if (!stt.transcribeFile) return
		const isLocalProviderId = (id: string) =>
			id === 'kiwy-batch-stt' || id === 'kiwy' || id === 'kiwy-batch'
		const detail = this.vault.getMeeting(meetingId)
		if (!detail || (detail.mode !== 'dual' && detail.mode !== 'remote')) return
		if (detail.turns.some((t) => t.track === 'remote')) return
		const beforeTranscriptRev = detail.transcriptRevision ?? 0

		const remoteWav = this.vault.audioPath(detail.dirName, 'remote')
		if (!existsSync(remoteWav)) return
		const wavSize = statSync(remoteWav).size
		if (wavSize <= 1600) return
		const wavSamples = Math.max(0, Math.floor((wavSize - 44) / 2))
		if (
			!isLocalProviderId(stt.id) &&
			!this.vault.isCloudAudioAllowedForMeeting(meetingId, {
				track: 'remote',
				wavSamples,
				requirePositiveJournal: true,
			})
		) {
			return
		}
		if (wavSize > 25 * 1024 * 1024) {
			this.emitTelemetry({
				kind: 'stt',
				status: 'fallback',
				label: '跳过远端空稿恢复',
				detail: `远端音频 ${(wavSize / (1024 * 1024)).toFixed(1)} MB 超出单次直传上限`,
				model: stt.id,
				meetingId,
			})
			return
		}

		const telemetryId = this.emitTelemetry({
			kind: 'stt',
			status: 'running',
			label: '远端逐字稿恢复中…',
			model: stt.id,
			meetingId,
		})
		const t0 = performance.now()
		const audioMs = readWavDurationMs(remoteWav)
		try {
			const phrases = await stt.transcribeFile({
				wavPath: remoteWav,
				hotwords: this.buildMeetingHotwords(detail),
			})
			const latencyMs = Math.round(performance.now() - t0)
			const outputChars = phrases.reduce((sum, p) => sum + p.text.length, 0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'ok',
				label: '远端逐字稿已恢复',
				detail: `${phrases.length} 段`,
				model: stt.id,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'stt_batch',
				operation: 'recover_empty_remote',
				provider: stt.id,
				model: stt.modelName ?? stt.id,
				status: 'ok',
				requestCount: 1,
				outputChars,
				audioMs,
				inputBytes: wavSize,
				latencyMs,
			})
			if (phrases.length === 0) return

			await this.runWithWriteLock(meetingId, () => {
				if (this.discarded.has(meetingId)) return
				if (
					captureGen !== undefined &&
					this.activeCaptures.get(meetingId)?.generation !== captureGen
				) {
					return
				}
				const latest = this.vault.getMeeting(meetingId)
				if (!latest || (latest.transcriptRevision ?? 0) !== beforeTranscriptRev) return
				if (latest.turns.some((t) => t.track === 'remote')) return

				const defaultRemoteSpeaker = formatSpeakerWithEntities('远端', latest.workspace.entities)
				let nextBlockSeq = this.vault.getMaxMediaBlockSeq(meetingId)
				let nextPiece = this.vault.getTrackNextPieceIndex(meetingId, 'remote')
				const nextRegion = this.vault.getTrackNextRegion(meetingId, 'remote')
				const batchRunId = Date.now().toString(36)
				const batchEntries: Array<{
					block: MediaBlock
					autoPlan: CutPlan
					diarSnapshot: null
					projectedTurns: TranscriptTurn[]
				}> = []

				for (let idx = 0; idx < phrases.length; idx++) {
					const p = phrases[idx]!
					if (!p.text.trim()) continue
					const pieces = tokenizeLosslessPieces(p.text)
					if (pieces.length === 0) continue
					nextBlockSeq += 1
					const startMs = Math.max(0, p.offsetMs)
					const endMs = startMs + Math.max(1, p.durationMs)
					const lo = msToSamples(startMs)
					const hi = Math.max(lo + 1, msToSamples(endMs))
					const est: SampleSpan[] = estimatePieceSpans(pieces, [], [lo, hi])
					const block: MediaBlock = {
						track: 'remote',
						seq: nextBlockSeq,
						region: nextRegion,
						first: nextPiece,
						pcm: [lo, hi],
						pieces,
						est,
					}
					const turnId = `t-rec-${batchRunId}-${idx + 1}`
					const autoPlan: CutPlan = {
						base: [nextPiece, nextPiece + pieces.length],
						starts: [
							{
								id: turnId,
								at: nextPiece,
								voice: null,
								...(defaultRemoteSpeaker !== '远端'
									? { speakerOverride: defaultRemoteSpeaker }
									: {}),
								confidence: 0,
								flags: ['uncovered'],
							},
						],
					}
					nextPiece += pieces.length
					const turn: TranscriptTurn = {
						id: turnId,
						at: formatMsClock(startMs),
						track: 'remote',
						speaker: defaultRemoteSpeaker,
						text: p.text.trim(),
						startMs,
						endMs,
						final: true,
					}
					batchEntries.push({
						block,
						autoPlan,
						diarSnapshot: null,
						projectedTurns: [turn],
					})
				}
				if (batchEntries.length > 0) {
					this.vault.admitLiveBlocksBatch(meetingId, batchEntries)
				}
				const refreshed = this.vault.getMeeting(meetingId)
				if (refreshed) {
					this.emit({ type: 'transcript_updated', meetingId, turns: refreshed.turns })
				}
			})
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'fallback',
				label: '保留现有逐字稿',
				detail: err instanceof Error ? err.message : undefined,
				model: stt.id,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'stt_batch',
				operation: 'recover_empty_remote',
				provider: stt.id,
				model: stt.modelName ?? stt.id,
				status: 'fallback',
				requestCount: 1,
				audioMs,
				inputBytes: wavSize,
				latencyMs,
			})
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

	private reconcileSynthesizedActions(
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

	private async synthesizePostMeetingNotes(
		detail: MeetingDetail,
		focus?: string,
	): Promise<{
		notes: PostMeetingNotes
		suggestedTitle?: string
		suggestedTagIds: string[]
		synthesized: boolean
	}> {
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
			return { notes: fallback, suggestedTagIds: [], synthesized: true }
		}

		const telemetryId = this.emitTelemetry({
			kind: 'notes',
			status: 'running',
			label: '生成终版纪要…',
			meetingId: detail.id,
		})
		const t0 = performance.now()
		const locale = this.getLocale()
		const notesSystemPrompt =
			locale === 'en'
				? 'Synthesize post-meeting notes from the provided meeting workspace and transcript. Use Pre-Meeting Attendees and Pre-Meeting Context for accurate spelling of names, roles, and domain terms, but only report decisions/actions/topics actually grounded in the meeting. Output strict JSON with keys: title (string, concise final meeting title 3-10 words reflecting the actual discussion), tags (string[], optional 0-3 tags chosen STRICTLY from Available Tags by exact name or id — never invent tags not in Available Tags), overview (string), decisions (string[]), actions (Array<{id:string,text:string,owner?:string,done:boolean}>), risks (string[]), chapters (Array<{at:number,label:string}>). Output all prose in concise, natural English while keeping proper nouns and identifiers verbatim.'
				: 'Synthesize post-meeting notes from the provided meeting workspace and transcript. Use Pre-Meeting Attendees and Pre-Meeting Context for accurate spelling of names, roles, and domain terms, but only report decisions/actions/topics actually grounded in the meeting. Output strict JSON with keys: title (string, concise final meeting title 6-24 chars reflecting the actual discussion), tags (string[], optional 0-3 tags chosen STRICTLY from Available Tags by exact name or id — never invent tags not in Available Tags), overview (string), decisions (string[]), actions (Array<{id:string,text:string,owner?:string,done:boolean}>), risks (string[]), chapters (Array<{at:number,label:string}>). Use Chinese while keeping technical identifiers verbatim.'
		const llm = this.getLlm()
		const operation = focus?.trim() ? 'regenerate_notes' : 'synthesize_notes'
		const brief = this.getPreMeetingBrief(detail, 2400)
		const userPrompt = [
			`Meeting: ${detail.title} (${detail.scene})`,
			`Scene Guidance: ${getSceneTemplate(detail.scene, locale).promptGuidance}`,
			...(focus?.trim() ? [`User Rewrite Focus: ${focus.trim()}`] : []),
			`Agenda: ${detail.agenda || 'N/A'}`,
			...(brief.attendeesBlock ? [`Pre-Meeting Attendees:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`Pre-Meeting Context:\n${brief.contextBlock}`] : []),
			`Available Tags: ${JSON.stringify(availableTags.map((t) => ({ id: t.id, name: t.name })))}`,
			`Entities: ${JSON.stringify(detail.workspace.entities)}`,
			`Live Executive Summary: ${JSON.stringify(detail.workspace.executiveSummary)}`,
			`Transcript:\n${compactTurnsForPrompt(detail.turns)}`,
		].join('\n\n')
		let llmUsage: LlmTokenUsage | undefined
		try {
			const raw = await llm.generateText({
				systemPrompt: notesSystemPrompt,
				userPrompt,
				reasoningEffort: this.getEffort(),
				onUsage: (u) => {
					llmUsage = u
				},
			})

			const latencyMs = Math.round(performance.now() - t0)
			const parsed = extractJsonObject(raw)
			const parsedOverview =
				parsed && typeof parsed.overview === 'string' ? parsed.overview.trim() : ''
			const parsedDecisions =
				parsed && Array.isArray(parsed.decisions)
					? parsed.decisions
							.filter((d): d is string => typeof d === 'string')
							.map((d) => d.trim())
							.filter(Boolean)
					: []
			const parsedActions: Array<{ id?: string; text: string; owner?: string; done: boolean }> =
				parsed && Array.isArray(parsed.actions)
					? parsed.actions
							.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
							.filter((a) => typeof a.text === 'string' && a.text.trim().length > 0)
							.map((a) => ({
								...(typeof a.id === 'string' && a.id.trim() ? { id: a.id.trim() } : {}),
								text: String(a.text).trim(),
								owner: typeof a.owner === 'string' ? a.owner : undefined,
								done: Boolean(a.done),
							}))
					: []
			const parsedRisks =
				parsed && Array.isArray(parsed.risks)
					? parsed.risks
							.filter((r): r is string => typeof r === 'string')
							.map((r) => r.trim())
							.filter(Boolean)
					: []
			const parsedChapters: MeetingChapter[] =
				parsed && Array.isArray(parsed.chapters)
					? parsed.chapters
							.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
							.filter((c) => typeof c.label === 'string' && c.label.trim().length > 0)
							.map((c, idx) => ({
								at: typeof c.at === 'number' ? Math.max(0, Math.round(c.at)) : idx * 60,
								label: String(c.label).trim(),
							}))
							.sort((a, b) => a.at - b.at)
					: []
			const hasValidModelContent =
				Boolean(parsed) &&
				(parsedOverview.length > 0 ||
					parsedDecisions.length > 0 ||
					parsedActions.length > 0 ||
					parsedRisks.length > 0 ||
					parsedChapters.length > 0)
			if (!parsed || !hasValidModelContent) {
				this.emitTelemetry({
					id: telemetryId,
					kind: 'notes',
					status: 'fallback',
					label: '纪要兜底成稿',
					latencyMs,
					meetingId: detail.id,
				})
				this.recordUsage({
					meetingId: detail.id,
					category: 'llm_notes',
					operation,
					provider: llm.id,
					model: llm.modelName ?? llm.id,
					status: 'fallback',
					requestCount: llmUsage?.httpRequests ?? 1,
					inputTokens: llmUsage?.inputTokens ?? 0,
					outputTokens: llmUsage?.outputTokens ?? 0,
					cachedTokens: llmUsage?.cachedTokens ?? 0,
					tokenEstimated: llmUsage?.estimated ?? false,
					inputChars: notesSystemPrompt.length + userPrompt.length,
					outputChars: raw.length,
					latencyMs,
				})
				return { notes: fallback, suggestedTagIds: [], synthesized: false }
			}
			this.emitTelemetry({
				id: telemetryId,
				kind: 'notes',
				status: 'ok',
				label: '终版纪要已生成',
				latencyMs,
				meetingId: detail.id,
			})
			this.recordUsage({
				meetingId: detail.id,
				category: 'llm_notes',
				operation,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: notesSystemPrompt.length + userPrompt.length,
				outputChars: raw.length,
				latencyMs,
			})

			const suggestedTitle =
				typeof parsed.title === 'string' && parsed.title.trim()
					? parsed.title.trim().slice(0, 120)
					: undefined

			const suggestedTagIds: string[] = []
			if (Array.isArray(parsed.tags) && availableTags.length > 0) {
				for (const rawTag of parsed.tags) {
					if (typeof rawTag !== 'string') continue
					const clean = rawTag.trim().toLowerCase()
					if (!clean) continue
					const matched = availableTags.find(
						(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
					)
					if (matched && !suggestedTagIds.includes(matched.id)) {
						suggestedTagIds.push(matched.id)
					}
				}
			}

			const actions = this.reconcileSynthesizedActions(
				parsedActions.length > 0 ? parsedActions : fallback.actions,
				detail.notes.actions,
				detail.workspace.executiveSummary.actions,
				Boolean(detail.rosoProgress?.notesStale),
			)

			return {
				suggestedTitle,
				suggestedTagIds,
				synthesized: true,
				notes: {
					overview: parsedOverview || fallback.overview,
					decisions: parsedDecisions.length > 0 ? parsedDecisions : fallback.decisions,
					actions,
					risks: parsedRisks.length > 0 ? parsedRisks : fallback.risks,
					chapters: parsedChapters.length > 0 ? parsedChapters : fallback.chapters,
				},
			}
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'notes',
				status: 'fallback',
				label: '纪要兜底成稿',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
				meetingId: detail.id,
			})
			this.recordUsage({
				meetingId: detail.id,
				category: 'llm_notes',
				operation,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: notesSystemPrompt.length + userPrompt.length,
				latencyMs,
			})
			return { notes: fallback, suggestedTagIds: [], synthesized: false }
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
		const scopeChanged = next.scope !== detail.translation.scope
		if (!next.enabled || langChanged || scopeChanged) {
			lane.generation += 1
			lane.pending.length = 0
			this.clearTranslationRetryTimers(lane)
		}

		if (next.enabled) {
			const activeSession = this.sessions.get(meetingId)
			const coordinator = activeSession?.batchCoordinator
			const translatingIds: string[] = []
			for (const turn of detail.turns) {
				// Respect turn state machine: wait for B1 calibration + Decision 2 merge before translating pending drafts
				if (coordinator?.hasPendingCalibrationTurn(turn.id)) continue
				if (
					(langChanged || !turn.translation) &&
					shouldTranslateText(turn.text, turn.track, next)
				) {
					translatingIds.push(turn.id)
					this.enqueueTranslation(meetingId, turn, next)
				}
			}
			if (translatingIds.length > 0 && activeSession) {
				this.emit({
					type: 'transcript_calibration_state',
					meetingId,
					turnIds: translatingIds,
					status: 'translating',
				})
			}
		}
		return this.vault.getMeeting(meetingId) ?? detail
	}

	async toggleActionItem(meetingId: string, actionId: string): Promise<MeetingDetail> {
		const res = await this.runWithWriteLock(meetingId, () => {
			const detail = this.vault.getMeeting(meetingId)
			if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
			const existing =
				detail.notes.actions.find((a) => a.id === actionId) ??
				detail.workspace.executiveSummary.actions.find((a) => a.id === actionId)
			if (!existing) {
				return {
					changed: false,
					workspaceUpdated: false,
					notesUpdated: false,
					meeting: detail,
				}
			}
			return this.vault.setActionItemStatus(meetingId, actionId, !existing.done)
		})
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.emit({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: res.meeting.notes,
					...(res.meeting.notesRevision !== undefined
						? { notesRevision: res.meeting.notesRevision }
						: {}),
				})
			}
		}
		return res.meeting
	}

	async setActionItemStatus(
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	): Promise<{
		changed: boolean
		workspaceUpdated: boolean
		notesUpdated: boolean
		meeting: MeetingDetail
	}> {
		const res = await this.runWithWriteLock(meetingId, () =>
			this.vault.setActionItemStatus(meetingId, actionId, input),
		)
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.emit({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: res.meeting.notes,
					...(res.meeting.notesRevision !== undefined
						? { notesRevision: res.meeting.notesRevision }
						: {}),
				})
			}
		}
		return res
	}

	async batchSetActionItemsStatus(
		meetingId: string,
		patch: BatchActionStatusPatch,
	): Promise<{
		changed: boolean
		updatedCount: number
		workspaceUpdated: boolean
		notesUpdated: boolean
		meeting: MeetingDetail
	}> {
		const res = await this.runWithWriteLock(meetingId, () =>
			this.vault.batchSetActionItemsStatus(meetingId, patch),
		)
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.emit({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: res.meeting.notes,
					...(res.meeting.notesRevision !== undefined
						? { notesRevision: res.meeting.notesRevision }
						: {}),
				})
			}
		}
		return res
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

	scheduleWorkspaceTick(meetingId: string, options?: { forceConsolidation?: boolean }): void {
		const q = this.getOrCreateQueue(meetingId)
		q.periodicScheduled = true
		if (options?.forceConsolidation) {
			q.forceConsolidation = true
		}
		void this.drainQueue(meetingId)
	}

	private getOrCreateQueue(meetingId: string): AiQueueState {
		let q = this.queues.get(meetingId)
		if (!q) {
			q = {
				running: false,
				periodicScheduled: false,
				forceConsolidation: false,
				annotations: [],
			}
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
					const forceConsolidation = q.forceConsolidation
					q.periodicScheduled = false
					q.forceConsolidation = false
					await this.runWorkspaceJob(meetingId, undefined, { forceConsolidation })
				}
			}
		} finally {
			q.running = false
			this.emit({
				type: 'ai_status',
				meetingId,
				busy: false,
				label: '监听中',
				countdown: this.computeCountdownSec(meetingId),
			})
		}
	}

	async runWorkspaceJob(
		meetingId: string,
		annotation?: UserAnnotation,
		options?: { forceConsolidation?: boolean },
	): Promise<void> {
		// Phase 1 (short write lock): capture consistent read-only snapshot & mark annotation revising
		const snap = await this.runWithWriteLock(meetingId, () => {
			if (this.discarded.has(meetingId)) return null
			const detail = this.vault.getMeeting(meetingId)
			if (!detail) return null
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
			const progress = normalizeRosoProgress(detail.rosoProgress)
			const runMode: 'annotation' | 'consolidation' | 'incremental' = activeAnnotation
				? 'annotation'
				: shouldConsolidateRoso(progress, { force: options?.forceConsolidation })
					? 'consolidation'
					: 'incremental'
			const availableTags = this.vault.listTags().map((t) => ({ id: t.id, name: t.name }))
			const availableSeries = this.vault.listSeries().map((s) => ({ id: s.id, name: s.name }))
			const peopleDirectory = this.vault.listPeople()
			const brief = this.getPreMeetingBrief(detail, 2800)
			const meetingHotwords = this.buildMeetingHotwords(detail)
			return {
				detail,
				activeAnnotation,
				progress,
				runMode,
				availableTags,
				availableSeries,
				peopleDirectory,
				brief,
				meetingHotwords,
				startWorkspaceRev: detail.workspace.revision,
				startNotesRev: detail.notesRevision ?? 0,
			}
		})
		if (!snap) return

		const {
			detail,
			activeAnnotation,
			progress,
			runMode,
			availableTags,
			availableSeries,
			peopleDirectory,
			brief,
			meetingHotwords,
			startWorkspaceRev,
			startNotesRev,
		} = snap

		this.emit({
			type: 'ai_status',
			meetingId,
			busy: true,
			label:
				runMode === 'annotation'
					? `Roso · 正在按批注修订 (${activeAnnotation?.targetId})`
					: runMode === 'consolidation'
						? 'Roso · 全面整理中'
						: 'Roso · 增量整理中',
			countdown: 0,
		})

		// Phase 2 (completely OUTSIDE write lock): stage all tool mutations in memory (zero DB/WS side effects)
		const workspace = structuredClone(detail.workspace)
		let notes = structuredClone(detail.notes)
		const stagedTurns = structuredClone(detail.turns)
		const snapshotTurnsById = new Map(detail.turns.map((t) => [t.id, t] as const))
		const stagedTextUpdates = new Map<
			string,
			{ id: string; text: string; translation?: string | null; refined?: boolean }
		>()
		const stagedSpeakerUpdates = new Map<string, { id: string; speaker: string }>()
		const stagedGlossaryAdds = new Set<string>()
		const stagedPersonLinks = new Set<string>()
		const stagedSpeakerOverrides: Array<{ track: AudioTrack; rawKey: string; display: string }> = []
		const stagedHotwords: string[] = []
		let stagedMetaPatch: {
			title?: string
			description?: string
			seriesId?: string | null
			tagIds?: string[]
		} | null = null
		let stagedAutoEndSuggestion: { reason: string; confidence: number } | null = null
		let workspaceTouched = false
		let notesTouched = false
		let lastWorkspaceFocusId: string | undefined
		let lastWorkspaceToolLabel: string | undefined
		let annotationResolved = false
		let annotationPersisted = false
		let stagedAnnotationSummary = ''

		const delta = selectDeltaTurnsForPrompt(detail.turns, progress)
		const outline = buildWorkspaceOutline(workspace)

		const promptSections = [
			`RUN_MODE: ${runMode.toUpperCase()}`,
			`MEETING_TITLE: ${detail.title}`,
			`MEETING_SCENE: ${detail.scene}`,
			`MEETING_DESCRIPTION: ${detail.description || '(none)'}`,
			`CURRENT_SERIES_ID: ${detail.seriesId ?? '(none)'}`,
			`AVAILABLE_SERIES: ${JSON.stringify(availableSeries)}`,
			`CURRENT_TAG_IDS: ${JSON.stringify(detail.tagIds)}`,
			`AVAILABLE_TAGS: ${JSON.stringify(availableTags)}`,
			`SCENE_TEMPLATE_GUIDANCE: ${getSceneTemplate(detail.scene, this.getLocale()).promptGuidance}`,
			`AGENDA: ${detail.agenda || '(none)'}`,
			...(brief.attendeesBlock ? [`PRE_MEETING_ATTENDEES:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`PRE_MEETING_CONTEXT:\n${brief.contextBlock}`] : []),
			`MEETING_HOTWORDS: ${meetingHotwords.slice(0, 60).join(', ')}`,
			`ROSO_PROGRESS: ${JSON.stringify(progress)}`,
			...(this.sessions.has(meetingId)
				? [
						`AUDIO_SILENCE_SEC: ${Math.max(
							0,
							Math.floor(
								(Date.now() -
									Math.max(
										this.sessions.get(meetingId)?.lastAudioActivityAtMs ?? Date.now(),
										this.sessions.get(meetingId)?.lastTranscriptActivityAtMs ?? Date.now(),
									)) /
									1000,
							),
						)}`,
					]
				: []),
			`WORKSPACE_OUTLINE_JSON:\n${JSON.stringify(outline)}`,
			`DELTA_TRANSCRIPT:\n${delta.promptText}`,
		]

		if (activeAnnotation) {
			promptSections.push(
				[
					'HIGH_PRIORITY_USER_ANNOTATION:',
					`ANNOTATION_ID=${activeAnnotation.id}`,
					`SCOPE=${activeAnnotation.scope}`,
					`TARGET=${activeAnnotation.targetId}`,
					`QUOTE=${JSON.stringify(activeAnnotation.quote)}`,
					`NOTE=${activeAnnotation.note}`,
					'GUIDANCE: If NOTE is a short name/acronym/term correction (e.g. fixing ASR misspelling like QUOTE="Exa" NOTE="Aether" or NOTE="LIFT" for "Lyft"), fix the spelling globally via replace_term_globally + upsert_entity(propagate=true, aliases=[wrong]) + update_meeting_hotwords([right]) without creating an action item. Always finish by calling resolve_annotation.',
				].join('\n'),
			)
		} else if (runMode === 'consolidation') {
			promptSections.push(
				'TASK: Consolidate workspace holistically using read_workspace_node/read_transcript on demand: merge consecutive fragmented timeline nodes on the same topic into cohesive 5–8 minute chapters (aim for ~8–14 nodes on a 45–60m meeting), deduplicate synonymous entities (reconciling PRE_MEETING_ATTENDEES aliases), deduplicate overlapping actions, refresh summary, and calibrate title/description/tagIds.',
			)
		} else {
			promptSections.push(
				'TASK: Incrementally process DELTA_TRANSCRIPT: append/update bullets in the latest timeline node while the same topic continues within ~6–8 minutes, and only create a NEW chronological append_timeline_node when the topic genuinely shifts or the latest node already spans >=6–8 minutes (never spawn a new node every minute), update entities without duplicates, and fill missing/default title, description, or tagIds without rewriting older nodes.',
			)
		}

		const jobTools: readonly LlmToolDefinition[] = WORKSPACE_TOOLS

		const executeTool = async (call: LlmToolCall): Promise<unknown> => {
			if (this.discarded.has(meetingId)) return { ok: false, discarded: true }
			const args = call.arguments
			let focusId: string | undefined

			if (call.name === 'read_workspace_node') {
				const nodeId = typeof args.nodeId === 'string' ? args.nodeId.trim() : ''
				const node = workspace.timelineNodes.find((n) => n.id === nodeId)
				return node ? { ok: true, node } : { ok: false, error: 'node_not_found' }
			}

			if (call.name === 'read_transcript') {
				const fromId = typeof args.fromId === 'string' ? args.fromId.trim() : ''
				const toId = typeof args.toId === 'string' ? args.toId.trim() : ''
				const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
				const limit = Math.min(
					20,
					Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 12),
				)
				let startIdx = 0
				if (fromId) {
					const idx = stagedTurns.findIndex((t) => t.id === fromId)
					if (idx >= 0) startIdx = idx
				}
				let endIdx = stagedTurns.length - 1
				if (toId) {
					const idx = stagedTurns.findIndex((t) => t.id === toId)
					if (idx >= startIdx) endIdx = idx
				}
				const sliced = stagedTurns
					.slice(startIdx, endIdx + 1)
					.filter(
						(t) =>
							!query ||
							t.text.toLowerCase().includes(query) ||
							t.speaker.toLowerCase().includes(query),
					)
					.slice(0, limit)
				return {
					totalTurns: stagedTurns.length,
					returned: sliced.length,
					turns: sliced.map((t) => ({ id: t.id, at: t.at, speaker: t.speaker, text: t.text })),
				}
			}

			if (call.name === 'update_meeting_meta') {
				const nextTitle =
					typeof args.title === 'string' && args.title.trim()
						? args.title.trim().slice(0, 120)
						: undefined
				const nextDescription =
					typeof args.description === 'string'
						? normalizeMeetingDescription(args.description)
						: undefined
				let nextTagIds: string[] | undefined
				if (Array.isArray(args.tagIds)) {
					const resolvedIds: string[] = []
					for (const raw of args.tagIds) {
						const clean = String(raw ?? '')
							.trim()
							.toLowerCase()
						if (!clean) continue
						const match = availableTags.find(
							(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
						)
						if (match && !resolvedIds.includes(match.id)) {
							resolvedIds.push(match.id)
						}
					}
					const currentTags = stagedMetaPatch?.tagIds ?? detail.tagIds
					nextTagIds =
						runMode === 'incremental' ? [...new Set([...currentTags, ...resolvedIds])] : resolvedIds
				}
				let nextSeriesId: string | null | undefined
				if (args.seriesId === null || args.seriesId === '') {
					nextSeriesId = null
				} else if (typeof args.seriesId === 'string' && args.seriesId.trim()) {
					const cleanSeries = args.seriesId.trim().toLowerCase()
					const matchedSeries = availableSeries.find(
						(s) => s.id.toLowerCase() === cleanSeries || s.name.toLowerCase() === cleanSeries,
					)
					if (matchedSeries) nextSeriesId = matchedSeries.id
				}
				stagedMetaPatch = {
					...(stagedMetaPatch ?? {}),
					...(nextTitle ? { title: nextTitle } : {}),
					...(nextDescription !== undefined ? { description: nextDescription } : {}),
					...(nextSeriesId !== undefined ? { seriesId: nextSeriesId } : {}),
					...(nextTagIds !== undefined ? { tagIds: nextTagIds } : {}),
				}
				return {
					ok: true,
					title: stagedMetaPatch.title ?? detail.title,
					description: stagedMetaPatch.description ?? detail.description,
					tagIds: stagedMetaPatch.tagIds ?? detail.tagIds,
				}
			}

			if (call.name === 'reassign_turn_speakers') {
				const rawToSpeaker = typeof args.toSpeaker === 'string' ? args.toSpeaker.trim() : ''
				if (!rawToSpeaker) return { ok: false, error: 'missing_target_speaker' }
				const dirMatched = matchPersonInDirectory(rawToSpeaker, peopleDirectory, detail.attendees)
				const resolvedRaw =
					dirMatched && !/^(?:我|Me)$/i.test(rawToSpeaker)
						? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawToSpeaker)
							? buildSpeakerDisplayForPerson(rawToSpeaker, dirMatched.name)
							: dirMatched.name
						: rawToSpeaker
				const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
				if (stagedTurns.length === 0) {
					if (dirMatched) stagedPersonLinks.add(dirMatched.id)
					return { ok: true, updatedCount: 0, targetSpeaker: targetDisplay }
				}

				const idSet = Array.isArray(args.turnIds)
					? new Set(
							args.turnIds
								.filter((v): v is string => typeof v === 'string')
								.map((v) => v.trim())
								.filter(Boolean),
						)
					: null
				const fromTurnId = typeof args.fromTurnId === 'string' ? args.fromTurnId.trim() : ''
				const toTurnId = typeof args.toTurnId === 'string' ? args.toTurnId.trim() : ''
				const fromIdx = fromTurnId ? stagedTurns.findIndex((t) => t.id === fromTurnId) : -1
				const toIdx = toTurnId ? stagedTurns.findIndex((t) => t.id === toTurnId) : -1
				const fromMs = typeof args.fromClock === 'string' ? parseClockToMs(args.fromClock) : null
				const toMs = typeof args.toClock === 'string' ? parseClockToMs(args.toClock) : null
				const fromSpeakerFilter =
					typeof args.fromSpeaker === 'string' ? args.fromSpeaker.trim().toLowerCase() : ''

				const hasRangeCriteria = Boolean(
					(idSet && idSet.size > 0) ||
					fromIdx >= 0 ||
					toIdx >= 0 ||
					fromMs !== null ||
					toMs !== null ||
					fromSpeakerFilter,
				)
				if (!hasRangeCriteria) {
					return { ok: false, error: 'missing_turn_selector' }
				}

				let updatedCount = 0
				let touchedTail = false
				let lastMatchedTurn: TranscriptTurn | null = null
				stagedTurns.forEach((turn, idx) => {
					if (idSet && idSet.size > 0 && !idSet.has(turn.id)) return
					if (fromIdx >= 0 && idx < fromIdx) return
					if (toIdx >= 0 && idx > toIdx) return
					if (fromMs !== null && turn.endMs < fromMs) return
					if (toMs !== null && turn.startMs > toMs) return
					if (fromSpeakerFilter) {
						const fullLower = turn.speaker.toLowerCase()
						const baseLower = turn.speaker
							.replace(/\s*\([^)]*\)\s*$/, '')
							.trim()
							.toLowerCase()
						if (
							fullLower !== fromSpeakerFilter &&
							baseLower !== fromSpeakerFilter &&
							!fullLower.includes(`(${fromSpeakerFilter})`)
						) {
							return
						}
					}
					lastMatchedTurn = turn
					if (idx === stagedTurns.length - 1) touchedTail = true
					if (turn.speaker === targetDisplay) return
					turn.speaker = targetDisplay
					stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: targetDisplay })
					updatedCount += 1
				})

				if (dirMatched) stagedPersonLinks.add(dirMatched.id)
				if (touchedTail && lastMatchedTurn) {
					const matchedTrack = (lastMatchedTurn as TranscriptTurn).track
					const activeSess = this.sessions.get(meetingId)
					const rawKey =
						activeSess?.lastRawSpeakerByTrack[matchedTrack] ||
						(lastMatchedTurn as TranscriptTurn).speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
					if (rawKey) {
						stagedSpeakerOverrides.push({ track: matchedTrack, rawKey, display: targetDisplay })
					}
				}
				return { ok: true, updatedCount, targetSpeaker: targetDisplay }
			}

			if (call.name === 'replace_term_globally') {
				const wrong = typeof args.wrong === 'string' ? args.wrong.trim() : ''
				const right = typeof args.right === 'string' ? args.right.trim() : ''
				if (!wrong || !right || wrong === right) {
					return { ok: false, error: 'invalid_term_replacement' }
				}

				let turnsUpdated = 0
				for (const t of stagedTurns) {
					const nextText = replaceTermsInText(t.text, [wrong], right)
					const nextTranslation = t.translation
						? replaceTermsInText(t.translation, [wrong], right)
						: undefined
					if (nextText !== t.text || nextTranslation !== t.translation) {
						t.text = nextText
						if (nextTranslation !== undefined) t.translation = nextTranslation
						const prev = stagedTextUpdates.get(t.id)
						stagedTextUpdates.set(t.id, {
							id: t.id,
							text: nextText,
							...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
							...(prev?.refined ? { refined: true } : {}),
						})
						turnsUpdated += 1
					}
				}
				if (args.addToGlossary !== false) {
					stagedGlossaryAdds.add(right)
				}

				const wsChangedByProp = propagateEntityInWorkspace(workspace, {
					canonicalName: right,
					oldNames: [wrong],
				})
				let entChanged = false
				for (const ent of workspace.entities) {
					const nextEntName = replaceTermsInText(ent.name, [wrong], right)
					const nextAliases = ent.aliases.map((a) =>
						a.trim().toLowerCase() === wrong.toLowerCase()
							? a
							: replaceTermsInText(a, [wrong], right),
					)
					if (nextEntName !== ent.name) {
						if (!nextAliases.some((a) => a.trim().toLowerCase() === wrong.toLowerCase())) {
							nextAliases.push(wrong)
						}
					}
					if (
						nextEntName !== ent.name ||
						nextAliases.length !== ent.aliases.length ||
						nextAliases.some((a, idx) => a !== ent.aliases[idx])
					) {
						ent.name = nextEntName
						ent.aliases = [...new Set(nextAliases)]
						entChanged = true
					}
				}
				const workspaceUpdated = wsChangedByProp || entChanged
				if (workspaceUpdated) {
					if (entChanged && !wsChangedByProp) workspace.revision += 1
					workspaceTouched = true
					lastWorkspaceToolLabel = `replace_term_globally(${wrong} -> ${right})`
				}

				let notesUpdated = false
				const hasNotesContent =
					Boolean(notes.overview) ||
					notes.decisions.length > 0 ||
					notes.actions.length > 0 ||
					notes.risks.length > 0
				if (hasNotesContent) {
					notesUpdated = propagateEntityInNotes(notes, {
						canonicalName: right,
						oldNames: [wrong],
					})
					if (notesUpdated) notesTouched = true
				}
				stagedHotwords.push(right)
				return { ok: true, wrong, right, turnsUpdated, workspaceUpdated, notesUpdated }
			}

			if (call.name === 'update_meeting_hotwords') {
				const rawTerms = Array.isArray(args.hotwords)
					? args.hotwords.filter((item): item is string => typeof item === 'string')
					: []
				stagedHotwords.push(...rawTerms)
				return { ok: true, count: rawTerms.length, activeCount: rawTerms.length }
			}

			if (call.name === 'suggest_end_meeting') {
				const rawReason = typeof args.reason === 'string' ? args.reason.trim() : ''
				const reason =
					rawReason ||
					(this.getLocale() === 'en' ? 'Closing remarks detected' : '检测到会议告别与结束语义')
				const confidence = typeof args.confidence === 'number' ? args.confidence : 0.85
				const activeSession = this.sessions.get(meetingId)
				if (!activeSession || activeSession.paused || this.aiEndSilenceMs <= 0) {
					return { ok: false, skipped: 'not_live' }
				}
				if (confidence < 0.7) {
					return { ok: false, skipped: 'low_confidence' }
				}
				const now = Date.now()
				if (
					now < activeSession.aiAutoEndCooldownUntilMs ||
					activeSession.turnSeq <= activeSession.aiAutoEndDismissedTurnSeq ||
					activeSession.turnSeq === 0
				) {
					return { ok: false, skipped: 'cooldown_or_empty' }
				}
				if (activeSession.autoEndPrompt || stagedAutoEndSuggestion) {
					return { ok: true, status: 'prompt_already_open' }
				}
				stagedAutoEndSuggestion = { reason, confidence }
				const silentMs =
					now -
					Math.max(activeSession.lastAudioActivityAtMs, activeSession.lastTranscriptActivityAtMs)
				if (silentMs >= this.aiEndSilenceMs) {
					return {
						ok: true,
						status: 'prompt_opened',
						countdownSec: Math.max(1, Math.ceil(this.aiAutoEndCountdownMs / 1000)),
					}
				}
				return { ok: true, status: 'waiting_for_silence' }
			}

			if (call.name === 'resolve_annotation') {
				const annId = String(args.annotationId || activeAnnotation?.id || '')
				const summary = typeof args.summary === 'string' ? args.summary : '已按批注完成修订'
				if (activeAnnotation && annId === activeAnnotation.id) {
					annotationResolved = true
					stagedAnnotationSummary = summary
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
					const changedIds = new Set<string>()
					for (const turn of stagedTurns) {
						const nextText = replaceTermsInText(turn.text, replacedNames, entity.name)
						const nextTranslation = turn.translation
							? replaceTermsInText(turn.translation, replacedNames, entity.name)
							: undefined
						const nextSpeaker =
							entity.kind === 'person' && entity.speakerLabel
								? formatSpeakerWithEntities(turn.speaker, workspace.entities)
								: turn.speaker
						if (nextText !== turn.text || nextTranslation !== turn.translation) {
							turn.text = nextText
							if (nextTranslation !== undefined) turn.translation = nextTranslation
							const prev = stagedTextUpdates.get(turn.id)
							stagedTextUpdates.set(turn.id, {
								id: turn.id,
								text: nextText,
								...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
								...(prev?.refined ? { refined: true } : {}),
							})
							changedIds.add(turn.id)
						}
						if (nextSpeaker !== turn.speaker) {
							turn.speaker = nextSpeaker
							stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: nextSpeaker })
							changedIds.add(turn.id)
						}
					}
					turnsUpdated = changedIds.size
					if (args.addToGlossary !== false) {
						stagedGlossaryAdds.add(entity.name)
					}
					if (entity.kind === 'person' && entity.speakerLabel) {
						const dirMatched = matchPersonInDirectory(
							entity.name,
							peopleDirectory,
							detail.attendees,
						)
						if (dirMatched) stagedPersonLinks.add(dirMatched.id)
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
						if (notesUpdated) notesTouched = true
					}
				}

				workspaceTouched = true
				lastWorkspaceFocusId = focusId
				lastWorkspaceToolLabel = `${call.name}(${entity?.name ?? focusId ?? ''})`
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
								? dedupeActionIds(workspace.executiveSummary.actions)
								: dedupeActionIds(notes.actions),
					}
					notesTouched = true
				}
			}

			workspaceTouched = true
			lastWorkspaceFocusId = focusId
			lastWorkspaceToolLabel = `${call.name}(${focusId ?? ''})`
			return { ok: true, revision: workspace.revision }
		}

		const telemetryId = this.emitTelemetry({
			kind: 'workspace',
			status: 'running',
			label:
				runMode === 'annotation'
					? '批注修订中…'
					: runMode === 'consolidation'
						? '全面整理中…'
						: '增量整理中…',
			detail: activeAnnotation ? activeAnnotation.targetId : `${delta.deltaCount} 条增量`,
			meetingId,
		})
		const t0 = performance.now()
		const llm = this.getLlm()
		const systemPrompt = getWorkspaceSystemPrompt(this.getLocale())
		const userPrompt = promptSections.join('\n\n')
		let llmUsage: LlmTokenUsage | undefined
		try {
			const res = await llm.generateWithTools({
				systemPrompt,
				userPrompt,
				tools: jobTools,
				reasoningEffort: this.getEffort(),
				maxSteps: 8,
				executeTool,
				onUsage: (u) => {
					llmUsage = u
				},
			})
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'ok',
				label:
					runMode === 'annotation'
						? '批注修订完成'
						: runMode === 'consolidation'
							? '全面整理完成'
							: '增量整理完成',
				detail: `${res.toolCalls.length} 次工具调用`,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: runMode,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				toolCalls: res.toolCalls.length,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				outputChars: res.text.length,
				latencyMs,
			})

			// Phase 3 (short write lock): CAS validate & atomically commit staged mutations, then emit ONCE
			await this.runWithWriteLock(meetingId, () => {
				if (this.discarded.has(meetingId)) return
				const latest = this.vault.getMeeting(meetingId)
				if (!latest) return

				const currentTurnsById = new Map(latest.turns.map((t) => [t.id, t] as const))
				const validSpeakerUpdates: Array<{ id: string; speaker: string }> = []
				for (const upd of stagedSpeakerUpdates.values()) {
					const cur = currentTurnsById.get(upd.id)
					const orig = snapshotTurnsById.get(upd.id)
					if (cur && orig && cur.speaker === orig.speaker && cur.speaker !== upd.speaker) {
						validSpeakerUpdates.push(upd)
					}
				}
				const validTextUpdates: Array<{
					id: string
					text: string
					translation?: string | null
					refined?: boolean
				}> = []
				for (const upd of stagedTextUpdates.values()) {
					const cur = currentTurnsById.get(upd.id)
					const orig = snapshotTurnsById.get(upd.id)
					if (cur && orig && cur.text === orig.text) {
						validTextUpdates.push(upd)
					}
				}

				const glossaryAdds: string[] = []
				for (const term of stagedGlossaryAdds) {
					this.vault.addGlossaryTerm(term)
					glossaryAdds.push(term)
				}

				let persistedTurns = latest.turns
				const transcriptChanged = validSpeakerUpdates.length > 0 || validTextUpdates.length > 0
				if (validSpeakerUpdates.length > 0) {
					persistedTurns = this.vault.updateTurnSpeakersBatch(meetingId, validSpeakerUpdates, {
						deferDerived: this.isRecordingActive(meetingId),
						source: runMode === 'annotation' ? 'user' : 'ai',
					})
				}
				if (validTextUpdates.length > 0) {
					persistedTurns = this.vault.updateTurnsTextBatch(meetingId, validTextUpdates, {
						deferDerived: this.isRecordingActive(meetingId),
						source: runMode === 'annotation' ? 'user' : 'ai',
					})
				}
				if (transcriptChanged || glossaryAdds.length > 0) {
					this.emit({
						type: 'transcript_updated',
						meetingId,
						turns: persistedTurns,
						...(glossaryAdds.length > 0 ? { glossaryAdds } : {}),
					})
				}

				if (stagedPersonLinks.size > 0) {
					for (const personId of stagedPersonLinks) {
						this.vault.linkPersonToMeeting(meetingId, personId)
					}
					this.emit({ type: 'people_updated', people: this.vault.listPeople() })
				}
				const activeSess = this.sessions.get(meetingId)
				if (activeSess && stagedSpeakerOverrides.length > 0) {
					for (const ov of stagedSpeakerOverrides) {
						activeSess.speakerOverrides[ov.track].set(ov.rawKey, ov.display)
						activeSess.speakerOverrides[ov.track].set(
							ov.rawKey.replace(/\s*\([^)]*\)\s*$/, '').trim(),
							ov.display,
						)
					}
				}

				if (stagedMetaPatch) {
					const updatedSummary = this.vault.updateMeetingMeta(meetingId, stagedMetaPatch)
					if (updatedSummary) {
						this.emit({ type: 'meeting_status', meeting: updatedSummary })
					}
				}

				if (stagedHotwords.length > 0) {
					const currentSummary = this.vault.getMeetingSummary(meetingId)
					const prevHotwords = extractAiHotwordsFromMetadata(currentSummary?.metadata)
					const nextHotwords = mergeMeetingHotwords([stagedHotwords, prevHotwords], 60)
					const updatedSummary = this.vault.updateMeetingAiHotwords(meetingId, nextHotwords)
					if (updatedSummary) this.emit({ type: 'meeting_status', meeting: updatedSummary })
				}

				// Workspace CAS: only commit if no concurrent external/user edit incremented workspace.revision
				if (workspaceTouched && latest.workspace.revision === startWorkspaceRev) {
					this.vault.saveWorkspace(meetingId, workspace)
					this.emit({
						type: 'workspace_updated',
						meetingId,
						workspace: structuredClone(workspace),
						...(lastWorkspaceFocusId ? { focusId: lastWorkspaceFocusId } : {}),
						...(lastWorkspaceToolLabel ? { toolLabel: lastWorkspaceToolLabel } : {}),
					})
				}

				// Notes CAS: only commit if no concurrent edit incremented notesRevision
				if (notesTouched && (latest.notesRevision ?? 0) === startNotesRev) {
					this.vault.saveNotes(meetingId, notes)
					this.emit({ type: 'notes_updated', meetingId, notes })
				}

				if (workspaceTouched || stagedHotwords.length > 0) {
					this.refreshSessionHotwords(meetingId)
				}

				if (
					stagedAutoEndSuggestion &&
					activeSess &&
					!activeSess.paused &&
					this.aiEndSilenceMs > 0
				) {
					const now = Date.now()
					if (
						now >= activeSess.aiAutoEndCooldownUntilMs &&
						activeSess.turnSeq > activeSess.aiAutoEndDismissedTurnSeq &&
						activeSess.turnSeq > 0 &&
						!activeSess.autoEndPrompt
					) {
						const silentMs =
							now -
							Math.max(activeSess.lastAudioActivityAtMs, activeSess.lastTranscriptActivityAtMs)
						if (silentMs >= this.aiEndSilenceMs) {
							this.openAutoEndPrompt(activeSess, stagedAutoEndSuggestion.reason)
						} else {
							activeSess.pendingAiEnd = {
								reason: stagedAutoEndSuggestion.reason,
								detectedAtMs: now,
								turnSeq: activeSess.turnSeq,
							}
							this.armFarewellCheckTimer(activeSess)
						}
					}
				}

				if (activeAnnotation) {
					const applied: UserAnnotation = {
						...activeAnnotation,
						status: 'applied',
						result: annotationResolved ? stagedAnnotationSummary : res.text || '已完成修订',
					}
					this.vault.upsertAnnotation(applied)
					annotationPersisted = true
					this.emit({ type: 'annotation_updated', meetingId, annotation: applied })
				}

				const nowIso = new Date().toISOString()
				const latestPersistedProgress = normalizeRosoProgress(
					this.vault.getMeeting(meetingId)?.rosoProgress,
				)
				const ackedDirty = new Set(delta.sentDirtyTurnIds)
				const remainingDirty = (latestPersistedProgress.dirtyTurnIds ?? []).filter(
					(id) => !ackedDirty.has(id),
				)
				let nextProgress: RosoProgressState
				if (runMode === 'annotation') {
					const { dirtyTurnIds: _prevDirty, ...baseProg } = progress
					nextProgress = {
						...baseProg,
						annotationsSinceConsolidation: progress.annotationsSinceConsolidation + 1,
						lastRunAt: nowIso,
						...(latestPersistedProgress.dirtyTurnIds?.length
							? { dirtyTurnIds: latestPersistedProgress.dirtyTurnIds }
							: {}),
						...(latestPersistedProgress.notesStale ? { notesStale: true } : {}),
					}
				} else if (runMode === 'consolidation') {
					nextProgress = {
						lastProcessedTurnId: delta.processedThroughTurn?.id ?? progress.lastProcessedTurnId,
						lastProcessedTurnSeq: Math.max(
							progress.lastProcessedTurnSeq,
							delta.processedThroughSeq,
						),
						incrementalRunsSinceConsolidation: 0,
						turnsSinceConsolidation: 0,
						charsSinceConsolidation: 0,
						annotationsSinceConsolidation: 0,
						lastRunAt: nowIso,
						lastConsolidatedAt: nowIso,
						...(remainingDirty.length > 0 ? { dirtyTurnIds: remainingDirty } : {}),
						...(latestPersistedProgress.notesStale ? { notesStale: true } : {}),
					}
				} else {
					const { dirtyTurnIds: _prevDirty, ...baseProg } = progress
					nextProgress = {
						...baseProg,
						lastProcessedTurnId: delta.processedThroughTurn?.id ?? progress.lastProcessedTurnId,
						lastProcessedTurnSeq: Math.max(
							progress.lastProcessedTurnSeq,
							delta.processedThroughSeq,
						),
						incrementalRunsSinceConsolidation: progress.incrementalRunsSinceConsolidation + 1,
						turnsSinceConsolidation: progress.turnsSinceConsolidation + delta.deltaCount,
						charsSinceConsolidation: progress.charsSinceConsolidation + delta.deltaChars,
						lastRunAt: nowIso,
						...(remainingDirty.length > 0 ? { dirtyTurnIds: remainingDirty } : {}),
						...(latestPersistedProgress.notesStale ? { notesStale: true } : {}),
					}
				}
				this.vault.saveRosoProgress(meetingId, nextProgress)
			})
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'workspace',
				status: 'error',
				label: 'Workspace 编排失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_workspace',
				operation: runMode,
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				toolCalls: err instanceof LlmToolLoopError ? err.executedToolCalls : 0,
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				latencyMs,
			})
			if (activeAnnotation && !annotationPersisted && !this.discarded.has(meetingId)) {
				await this.runWithWriteLock(meetingId, () => {
					if (this.discarded.has(meetingId)) return
					const failed: UserAnnotation = {
						...activeAnnotation,
						status: 'failed',
						result: err instanceof Error ? `修订失败：${err.message}` : '修订未完成',
					}
					this.vault.upsertAnnotation(failed)
					this.emit({ type: 'annotation_updated', meetingId, annotation: failed })
				})
			}
		}
	}

	private emitTaxonomyChanges(signal: TaxonomyChangeSignal): void {
		if (signal.tagsChanged) {
			this.emit({ type: 'tags_updated', tags: this.vault.listTags() })
		}
		if (signal.seriesChanged) {
			this.emit({ type: 'series_updated', series: this.vault.listSeries() })
		}
		for (const mid of signal.updatedMeetingIds ?? []) {
			const summary = this.vault.getMeetingSummary(mid)
			if (summary) {
				this.emit({ type: 'meeting_status', meeting: summary })
			}
		}
	}

	async askCopilot(
		meetingId: string,
		question: string,
		history?: readonly CopilotHistoryMessage[],
	): Promise<string> {
		const detail = this.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const telemetryId = this.emitTelemetry({
			kind: 'copilot',
			status: 'running',
			label: 'Rosō AI 思考中…',
			meetingId,
		})
		const t0 = performance.now()
		const locale = this.getLocale()
		const llm = this.getLlm()
		const systemPrompt =
			locale === 'en'
				? [
						'You are Rosō meeting copilot and review editor.',
						'Answer concisely in English grounded ONLY in the provided pre-meeting materials, meeting workspace, post-meeting notes, attached docs, and transcript.',
						'CRITICAL ASSET-SYNC RULE: Whenever the user points out ANY error (ASR/spelling mistake, wrong term/name, wrong transcript wording, wrong speaker attribution, inaccurate summary/decision/action/risk in notes, wrong workspace node/entity, wrong meeting title/description/tags/series, or an error in an attached doc) or asks you to revise/correct anything, you MUST immediately call the provided mutation tools to synchronize ALL affected assets—NEVER just acknowledge the error in text without updating the stored assets:',
						'- For spelling/term/name mistakes (e.g. "Exa should be Aether", "Lyft -> LIFT"): call replace_term_globally(wrong, right) (which propagates across transcript, workspace, post-meeting notes, attached docs, title/description, glossary & hotwords) and upsert_entity(propagate=true) if needed.',
						'- For a specific transcript turn error: call update_transcript_turn(turnId, ...) AND update affected notes/workspace blocks.',
						'- For wrong speaker attribution: call reassign_turn_speakers(...) AND fix affected owners/mentions in notes/workspace.',
						'- For post-meeting notes errors (overview, decisions, actions, risks): call update_post_meeting_notes(...) (which keeps notes.md and workspace executiveSummary in sync) AND fix any corresponding workspace timeline block.',
						'- For attached meeting doc errors: inspect via read_meeting_doc(slug) and patch via update_meeting_doc(slug, ...).',
						'- For tags/series changes: call the taxonomy tools.',
						'After executing mutation tools, clearly report in your reply which assets were synchronized.',
					].join('\n')
				: [
						'You are Rosō meeting copilot and review editor.',
						'Answer concisely in Chinese (keeping English technical terms/proper nouns verbatim) grounded ONLY in the provided pre-meeting materials, meeting workspace, post-meeting notes, attached docs, and transcript.',
						'CRITICAL ASSET-SYNC RULE: 只要用户指出任何错误（ASR 拼写错误、专有名词/人名错误、某条逐字稿识别有误、说话人归属错误、终版纪要摘要/结论/待办/风险错误、工作区节点/实体错误、会议标题/简介/标签/系列错误，或会议文档资产错误）或要求修订，你必须立即调用工具把修正同步写入所有受影响的会议资产——绝不能只在聊天里口头致歉或口头更正而不落盘：',
						'- 专有名词/拼写错误（如 “Exa 错了，应该是 Aether”、“Lyft -> LIFT”）：调用 replace_term_globally(wrong, right)（自动同步修改逐字稿、终版纪要 notes.md、工作区、实体别名、会议文档、标题/简介、术语表与热词），必要时再配合 upsert_entity(propagate=true)。',
						'- 单条逐字稿措辞/译文错误：调用 update_transcript_turn(turnId, ...)，并同步修正引用了该句的终版纪要或工作区块。',
						'- 说话人归属错误：调用 reassign_turn_speakers(...)，并同步修正纪要/待办中对应的责任人。',
						'- 终版纪要（概述、结论、待办、风险）错误：调用 update_post_meeting_notes(...)（自动同步 notes.md 与工作区执行摘要），并按需同步修改对应的工作区节点块。',
						'- 会议扩展文档（docs）错误：先 read_meeting_doc(slug) 核对，再 update_meeting_doc(slug, ...) 落盘。',
						'- 标签/系列调整：调用分类管理工具。',
						'若用户只是纯问答，则直接回答，不要做无关修改。完成修改后，在回复中简明列出已同步更新的资产（如逐字稿、终版纪要、工作区、文档、实体、术语表等）。',
					].join('\n')

		const brief = this.getPreMeetingBrief(detail, 3200)
		const allTags = this.vault.listTags()
		const allSeries = this.vault.listSeries()
		const peopleDirectory = this.vault.listPeople()
		const meetingDocs = this.vault.listMeetingDocs(meetingId)
		const startWorkspaceRev = detail.workspace.revision
		const startNotesRev = detail.notesRevision ?? 0
		const startTitle = detail.title
		const startDescription = detail.description ?? ''
		const startSeriesId = detail.seriesId ?? null
		const startTagIdsKey = [...detail.tagIds].sort().join(',')

		const tagNameById = new Map(allTags.map((t) => [t.id, t.name]))
		const currentTagNames = detail.tagIds
			.map((id) => tagNameById.get(id))
			.filter((v): v is string => Boolean(v))

		const cleanHistory = (history ?? [])
			.filter(
				(m): m is CopilotHistoryMessage =>
					(m.role === 'user' || m.role === 'ai') &&
					typeof m.text === 'string' &&
					m.text.trim().length > 0,
			)
			.slice(-10)

		const outline = buildWorkspaceOutline(detail.workspace)
		const userPrompt = [
			`Meeting: ${detail.title} (${detail.scene}) [id=${detail.id}] [status=${detail.status}]`,
			`Current Series: ${detail.seriesName || '(none)'}`,
			`Current Tags: ${currentTagNames.length > 0 ? currentTagNames.join(', ') : '(none)'}`,
			`Available Tags: ${JSON.stringify(allTags.map((t) => ({ id: t.id, name: t.name })))}`,
			`Available Series: ${JSON.stringify(allSeries.map((s) => ({ id: s.id, name: s.name })))}`,
			...(detail.description ? [`Description: ${detail.description}`] : []),
			...(detail.agenda ? [`Agenda: ${detail.agenda}`] : []),
			...(brief.attendeesBlock ? [`Pre-Meeting Attendees:\n${brief.attendeesBlock}`] : []),
			...(brief.contextBlock ? [`Pre-Meeting Context:\n${brief.contextBlock}`] : []),
			...(meetingDocs.length > 0
				? [
						`Meeting Docs: ${JSON.stringify(meetingDocs.map((d) => ({ slug: d.slug, kind: d.kind, title: d.title })))}`,
					]
				: []),
			`Workspace Outline: ${JSON.stringify(outline)}`,
			`Entities: ${JSON.stringify(detail.workspace.entities)}`,
			`Executive Summary: ${JSON.stringify(detail.workspace.executiveSummary)}`,
			`Post-Meeting Notes: ${JSON.stringify(detail.notes)}`,
			`Transcript:\n${compactTurnsForPrompt(detail.turns)}`,
			...(cleanHistory.length > 0
				? [
						`Recent Conversation:\n${cleanHistory
							.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.slice(0, 1200)}`)
							.join('\n')}`,
					]
				: []),
			`Question: ${question.trim()}`,
		].join('\n\n')

		// Stage all asset mutations in memory outside the write lock (same CAS discipline as runWorkspaceJob)
		const workspace = structuredClone(detail.workspace)
		const notes = structuredClone(detail.notes)
		const stagedTurns = structuredClone(detail.turns)
		const snapshotTurnsById = new Map(detail.turns.map((t) => [t.id, t] as const))
		const stagedDocsBySlug = new Map(meetingDocs.map((d) => [d.slug, structuredClone(d)] as const))
		const dirtyDocSlugs = new Set<string>()
		const stagedTextUpdates = new Map<
			string,
			{ id: string; text: string; translation?: string | null; refined?: boolean }
		>()
		const stagedSpeakerUpdates = new Map<string, { id: string; speaker: string }>()
		const stagedGlossaryAdds = new Set<string>()
		const stagedPersonLinks = new Set<string>()
		const stagedSpeakerOverrides: Array<{ track: AudioTrack; rawKey: string; display: string }> = []
		const stagedHotwords: string[] = []
		let stagedMetaPatch: {
			title?: string
			description?: string
			seriesId?: string | null
			tagIds?: string[]
		} | null = null
		let workspaceTouched = false
		let notesTouched = false
		let lastWorkspaceFocusId: string | undefined
		let lastWorkspaceToolLabel: string | undefined
		let taxonomyTouched = false

		const propagateTermAcrossDocsAndMeta = (oldNames: readonly string[], right: string) => {
			let docsUpdated = 0
			for (const [slug, doc] of stagedDocsBySlug) {
				const nextTitle = replaceTermsInText(doc.title, oldNames, right)
				const nextContent = replaceTermsInText(doc.content, oldNames, right)
				if (nextTitle !== doc.title || nextContent !== doc.content) {
					doc.title = nextTitle
					doc.content = nextContent
					dirtyDocSlugs.add(slug)
					docsUpdated += 1
				}
			}
			const curTitle = stagedMetaPatch?.title ?? detail.title
			const nextTitle = replaceTermsInText(curTitle, oldNames, right)
			const curDesc = stagedMetaPatch?.description ?? detail.description
			const nextDesc = replaceTermsInText(curDesc, oldNames, right)
			let metaUpdated = false
			if (nextTitle !== curTitle || nextDesc !== curDesc) {
				stagedMetaPatch = {
					...(stagedMetaPatch ?? {}),
					...(nextTitle !== curTitle ? { title: nextTitle } : {}),
					...(nextDesc !== curDesc ? { description: nextDesc } : {}),
				}
				metaUpdated = true
			}
			return { docsUpdated, metaUpdated }
		}

		let llmUsage: LlmTokenUsage | undefined
		let toolCallsCount = 0
		try {
			let reply = ''
			let toolsFailed = false
			try {
				const toolRes = await llm.generateWithTools({
					systemPrompt,
					userPrompt,
					tools: COPILOT_TOOLS,
					reasoningEffort: this.getEffort(),
					maxSteps: 10,
					executeTool: async (call) => {
						toolCallsCount += 1
						if (this.discarded.has(meetingId)) return { ok: false, discarded: true }
						const args = call.arguments

						const taxHandled = executeTaxonomyTool({
							vault: this.vault,
							call,
							locale,
							defaultMeetingId: meetingId,
							onTaxonomyChanged: (sig) => {
								taxonomyTouched = true
								this.emitTaxonomyChanges(sig)
							},
						})
						if (taxHandled.handled) return taxHandled.result

						if (call.name === 'read_workspace_node') {
							const nodeId = typeof args.nodeId === 'string' ? args.nodeId.trim() : ''
							const node = workspace.timelineNodes.find((n) => n.id === nodeId)
							return node ? { ok: true, node } : { ok: false, error: 'node_not_found' }
						}

						if (call.name === 'read_meeting_doc') {
							const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
							const doc = stagedDocsBySlug.get(slug)
							return doc
								? {
										ok: true,
										slug: doc.slug,
										kind: doc.kind,
										title: doc.title,
										content: doc.content,
									}
								: { ok: false, error: 'doc_not_found' }
						}

						if (call.name === 'update_meeting_doc') {
							const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
							const doc = stagedDocsBySlug.get(slug)
							if (!doc) return { ok: false, error: 'doc_not_found' }
							let changed = false
							if (
								typeof args.title === 'string' &&
								args.title.trim() &&
								args.title.trim() !== doc.title
							) {
								doc.title = args.title.trim()
								changed = true
							}
							if (typeof args.content === 'string' && args.content !== doc.content) {
								doc.content = args.content
								changed = true
							}
							if (changed) dirtyDocSlugs.add(slug)
							return { ok: true, slug, changed }
						}

						if (call.name === 'read_transcript') {
							const fromId = typeof args.fromId === 'string' ? args.fromId.trim() : ''
							const toId = typeof args.toId === 'string' ? args.toId.trim() : ''
							const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
							const limit = Math.min(
								30,
								Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 15),
							)
							let startIdx = 0
							if (fromId) {
								const idx = stagedTurns.findIndex((t) => t.id === fromId)
								if (idx >= 0) startIdx = idx
							}
							let endIdx = stagedTurns.length - 1
							if (toId) {
								const idx = stagedTurns.findIndex((t) => t.id === toId)
								if (idx >= 0) endIdx = idx
							}
							let sliced = stagedTurns.slice(startIdx, endIdx + 1)
							if (query) {
								sliced = sliced.filter(
									(t) =>
										t.text.toLowerCase().includes(query) ||
										t.speaker.toLowerCase().includes(query) ||
										(t.translation?.toLowerCase().includes(query) ?? false),
								)
							}
							sliced = sliced.slice(0, limit)
							return {
								totalTurns: stagedTurns.length,
								returned: sliced.length,
								turns: sliced.map((t) => ({
									id: t.id,
									at: t.at,
									speaker: t.speaker,
									text: t.text,
									...(t.translation ? { translation: t.translation } : {}),
								})),
							}
						}

						if (call.name === 'update_transcript_turn') {
							const turnId = typeof args.turnId === 'string' ? args.turnId.trim() : ''
							const turn = stagedTurns.find((t) => t.id === turnId)
							if (!turn) return { ok: false, error: 'turn_not_found' }
							let textChanged = false
							let speakerChanged = false
							if (
								typeof args.text === 'string' &&
								args.text.trim() &&
								args.text.trim() !== turn.text
							) {
								turn.text = args.text.trim()
								textChanged = true
							}
							let explicitTranslationPatch: string | null | undefined
							if (args.translation === null) {
								if (turn.translation !== undefined) {
									turn.translation = undefined
									explicitTranslationPatch = null
									textChanged = true
								}
							} else if (typeof args.translation === 'string') {
								const trimmedTr = args.translation.trim()
								if (trimmedTr !== (turn.translation ?? '')) {
									turn.translation = trimmedTr || undefined
									explicitTranslationPatch = trimmedTr || null
									textChanged = true
								}
							}
							if (textChanged) {
								const prev = stagedTextUpdates.get(turn.id)
								const effectiveTranslation =
									explicitTranslationPatch !== undefined
										? explicitTranslationPatch
										: prev?.translation !== undefined
											? prev.translation
											: turn.translation
								stagedTextUpdates.set(turn.id, {
									id: turn.id,
									text: turn.text,
									...(effectiveTranslation !== undefined
										? { translation: effectiveTranslation }
										: {}),
									...(prev?.refined ? { refined: true } : {}),
								})
							}
							if (typeof args.speaker === 'string' && args.speaker.trim()) {
								const rawSpk = args.speaker.trim()
								const dirMatched = matchPersonInDirectory(rawSpk, peopleDirectory, detail.attendees)
								const resolvedRaw =
									dirMatched && !/^(?:我|Me)$/i.test(rawSpk)
										? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawSpk)
											? buildSpeakerDisplayForPerson(rawSpk, dirMatched.name)
											: dirMatched.name
										: rawSpk
								const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
								if (dirMatched) stagedPersonLinks.add(dirMatched.id)
								if (targetDisplay && targetDisplay !== turn.speaker) {
									turn.speaker = targetDisplay
									stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: targetDisplay })
									speakerChanged = true
								}
							}
							return { ok: true, turnId, textChanged, speakerChanged }
						}

						if (call.name === 'update_post_meeting_notes') {
							const resNotes = applyPostMeetingNotesToolCall(notes, workspace, args)
							if (resNotes.changed) notesTouched = true
							if (resNotes.workspaceChanged) {
								workspaceTouched = true
								lastWorkspaceFocusId = 'summary'
								lastWorkspaceToolLabel = 'update_post_meeting_notes'
							}
							return {
								ok: true,
								changed: resNotes.changed,
								workspaceSynced: resNotes.workspaceChanged,
							}
						}

						if (call.name === 'update_meeting_meta') {
							const nextTitle =
								typeof args.title === 'string' && args.title.trim()
									? args.title.trim().slice(0, 120)
									: undefined
							const nextDescription =
								typeof args.description === 'string'
									? normalizeMeetingDescription(args.description)
									: undefined
							let nextTagIds: string[] | undefined
							if (Array.isArray(args.tagIds)) {
								const resolvedIds: string[] = []
								for (const raw of args.tagIds) {
									const clean = String(raw ?? '')
										.trim()
										.toLowerCase()
									if (!clean) continue
									const match = allTags.find(
										(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
									)
									if (match && !resolvedIds.includes(match.id)) resolvedIds.push(match.id)
								}
								nextTagIds = resolvedIds
							}
							let nextSeriesId: string | null | undefined
							if (args.seriesId === null || args.seriesId === '') {
								nextSeriesId = null
							} else if (typeof args.seriesId === 'string' && args.seriesId.trim()) {
								const cleanSeries = args.seriesId.trim().toLowerCase()
								const matchedSeries = allSeries.find(
									(s) => s.id.toLowerCase() === cleanSeries || s.name.toLowerCase() === cleanSeries,
								)
								if (matchedSeries) nextSeriesId = matchedSeries.id
							}
							stagedMetaPatch = {
								...(stagedMetaPatch ?? {}),
								...(nextTitle ? { title: nextTitle } : {}),
								...(nextDescription !== undefined ? { description: nextDescription } : {}),
								...(nextSeriesId !== undefined ? { seriesId: nextSeriesId } : {}),
								...(nextTagIds !== undefined ? { tagIds: nextTagIds } : {}),
							}
							return {
								ok: true,
								title: stagedMetaPatch.title ?? detail.title,
								description: stagedMetaPatch.description ?? detail.description,
							}
						}

						if (call.name === 'reassign_turn_speakers') {
							const rawToSpeaker = typeof args.toSpeaker === 'string' ? args.toSpeaker.trim() : ''
							if (!rawToSpeaker) return { ok: false, error: 'missing_target_speaker' }
							const dirMatched = matchPersonInDirectory(
								rawToSpeaker,
								peopleDirectory,
								detail.attendees,
							)
							const resolvedRaw =
								dirMatched && !/^(?:我|Me)$/i.test(rawToSpeaker)
									? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawToSpeaker)
										? buildSpeakerDisplayForPerson(rawToSpeaker, dirMatched.name)
										: dirMatched.name
									: rawToSpeaker
							const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
							const idSet = Array.isArray(args.turnIds)
								? new Set(
										args.turnIds
											.filter((v): v is string => typeof v === 'string')
											.map((v) => v.trim())
											.filter(Boolean),
									)
								: null
							const fromTurnId = typeof args.fromTurnId === 'string' ? args.fromTurnId.trim() : ''
							const toTurnId = typeof args.toTurnId === 'string' ? args.toTurnId.trim() : ''
							const fromIdx = fromTurnId ? stagedTurns.findIndex((t) => t.id === fromTurnId) : -1
							const toIdx = toTurnId ? stagedTurns.findIndex((t) => t.id === toTurnId) : -1
							const fromMs =
								typeof args.fromClock === 'string' ? parseClockToMs(args.fromClock) : null
							const toMs = typeof args.toClock === 'string' ? parseClockToMs(args.toClock) : null
							const fromSpeakerFilter =
								typeof args.fromSpeaker === 'string' ? args.fromSpeaker.trim().toLowerCase() : ''

							if (!(
								(idSet && idSet.size > 0) ||
								fromIdx >= 0 ||
								toIdx >= 0 ||
								fromMs !== null ||
								toMs !== null ||
								fromSpeakerFilter
							)) {
								return { ok: false, error: 'missing_turn_selector' }
							}

							let updatedCount = 0
							let touchedTail = false
							let lastMatchedTurn: TranscriptTurn | null = null
							stagedTurns.forEach((turn, idx) => {
								if (idSet && idSet.size > 0 && !idSet.has(turn.id)) return
								if (fromIdx >= 0 && idx < fromIdx) return
								if (toIdx >= 0 && idx > toIdx) return
								if (fromMs !== null && turn.endMs < fromMs) return
								if (toMs !== null && turn.startMs > toMs) return
								if (fromSpeakerFilter) {
									const fullLower = turn.speaker.toLowerCase()
									const baseLower = turn.speaker
										.replace(/\s*\([^)]*\)\s*$/, '')
										.trim()
										.toLowerCase()
									if (
										fullLower !== fromSpeakerFilter &&
										baseLower !== fromSpeakerFilter &&
										!fullLower.includes(`(${fromSpeakerFilter})`)
									) {
										return
									}
								}
								lastMatchedTurn = turn
								if (idx === stagedTurns.length - 1) touchedTail = true
								if (turn.speaker === targetDisplay) return
								turn.speaker = targetDisplay
								stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: targetDisplay })
								updatedCount += 1
							})
							if (dirMatched) stagedPersonLinks.add(dirMatched.id)
							if (touchedTail && lastMatchedTurn) {
								const matchedTrack = (lastMatchedTurn as TranscriptTurn).track
								const activeSess = this.sessions.get(meetingId)
								const rawKey =
									activeSess?.lastRawSpeakerByTrack[matchedTrack] ||
									(lastMatchedTurn as TranscriptTurn).speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
								if (rawKey) {
									stagedSpeakerOverrides.push({
										track: matchedTrack,
										rawKey,
										display: targetDisplay,
									})
								}
							}
							return { ok: true, updatedCount, targetSpeaker: targetDisplay }
						}

						if (call.name === 'replace_term_globally') {
							const wrong = typeof args.wrong === 'string' ? args.wrong.trim() : ''
							const right = typeof args.right === 'string' ? args.right.trim() : ''
							if (!wrong || !right || wrong === right) {
								return { ok: false, error: 'invalid_term_replacement' }
							}

							let turnsUpdated = 0
							for (const t of stagedTurns) {
								const nextText = replaceTermsInText(t.text, [wrong], right)
								const nextTranslation = t.translation
									? replaceTermsInText(t.translation, [wrong], right)
									: undefined
								if (nextText !== t.text || nextTranslation !== t.translation) {
									t.text = nextText
									if (nextTranslation !== undefined) t.translation = nextTranslation
									const prev = stagedTextUpdates.get(t.id)
									stagedTextUpdates.set(t.id, {
										id: t.id,
										text: nextText,
										...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
										...(prev?.refined ? { refined: true } : {}),
									})
									turnsUpdated += 1
								}
							}
							if (args.addToGlossary !== false) {
								stagedGlossaryAdds.add(right)
							}

							const wsChangedByProp = propagateEntityInWorkspace(workspace, {
								canonicalName: right,
								oldNames: [wrong],
							})
							let entChanged = false
							for (const ent of workspace.entities) {
								const nextEntName = replaceTermsInText(ent.name, [wrong], right)
								const nextAliases = ent.aliases.map((a) =>
									a.trim().toLowerCase() === wrong.toLowerCase()
										? a
										: replaceTermsInText(a, [wrong], right),
								)
								if (nextEntName !== ent.name) {
									if (!nextAliases.some((a) => a.trim().toLowerCase() === wrong.toLowerCase())) {
										nextAliases.push(wrong)
									}
								}
								if (
									nextEntName !== ent.name ||
									nextAliases.length !== ent.aliases.length ||
									nextAliases.some((a, idx) => a !== ent.aliases[idx])
								) {
									ent.name = nextEntName
									ent.aliases = [...new Set(nextAliases)]
									entChanged = true
								}
							}
							const workspaceUpdated = wsChangedByProp || entChanged
							if (workspaceUpdated) {
								if (entChanged && !wsChangedByProp) workspace.revision += 1
								workspaceTouched = true
								lastWorkspaceToolLabel = `replace_term_globally(${wrong} -> ${right})`
							}

							let notesUpdated = false
							if (
								Boolean(notes.overview) ||
								notes.decisions.length > 0 ||
								notes.actions.length > 0 ||
								notes.risks.length > 0
							) {
								notesUpdated = propagateEntityInNotes(notes, {
									canonicalName: right,
									oldNames: [wrong],
								})
								if (notesUpdated) notesTouched = true
							}

							const { docsUpdated, metaUpdated } = propagateTermAcrossDocsAndMeta([wrong], right)
							stagedHotwords.push(right)
							return {
								ok: true,
								wrong,
								right,
								turnsUpdated,
								workspaceUpdated,
								notesUpdated,
								docsUpdated,
								metaUpdated,
							}
						}

						if (call.name === 'update_meeting_hotwords') {
							const rawTerms = Array.isArray(args.hotwords)
								? args.hotwords.filter((item): item is string => typeof item === 'string')
								: []
							stagedHotwords.push(...rawTerms)
							return { ok: true, count: rawTerms.length }
						}

						if (call.name === 'upsert_entity') {
							const applied = applyWorkspaceToolCall(workspace, call)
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
							let docsUpdated = 0
							if (entity && shouldPropagate) {
								workspaceUpdated = propagateEntityInWorkspace(workspace, {
									canonicalName: entity.name,
									oldNames: replacedNames,
									speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
								})
								const changedIds = new Set<string>()
								for (const turn of stagedTurns) {
									const nextText = replaceTermsInText(turn.text, replacedNames, entity.name)
									const nextTranslation = turn.translation
										? replaceTermsInText(turn.translation, replacedNames, entity.name)
										: undefined
									const nextSpeaker =
										entity.kind === 'person' && entity.speakerLabel
											? formatSpeakerWithEntities(turn.speaker, workspace.entities)
											: turn.speaker
									if (nextText !== turn.text || nextTranslation !== turn.translation) {
										turn.text = nextText
										if (nextTranslation !== undefined) turn.translation = nextTranslation
										const prev = stagedTextUpdates.get(turn.id)
										stagedTextUpdates.set(turn.id, {
											id: turn.id,
											text: nextText,
											...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
											...(prev?.refined ? { refined: true } : {}),
										})
										changedIds.add(turn.id)
									}
									if (nextSpeaker !== turn.speaker) {
										turn.speaker = nextSpeaker
										stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: nextSpeaker })
										changedIds.add(turn.id)
									}
								}
								turnsUpdated = changedIds.size
								if (args.addToGlossary !== false) stagedGlossaryAdds.add(entity.name)
								if (entity.kind === 'person' && entity.speakerLabel) {
									const dirMatched = matchPersonInDirectory(
										entity.name,
										peopleDirectory,
										detail.attendees,
									)
									if (dirMatched) stagedPersonLinks.add(dirMatched.id)
								}
								if (
									Boolean(notes.overview) ||
									notes.decisions.length > 0 ||
									notes.actions.length > 0 ||
									notes.risks.length > 0
								) {
									notesUpdated = propagateEntityInNotes(notes, {
										canonicalName: entity.name,
										oldNames: replacedNames,
										speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
									})
									if (notesUpdated) notesTouched = true
								}
								if (replacedNames.length > 0) {
									docsUpdated = propagateTermAcrossDocsAndMeta(
										replacedNames,
										entity.name,
									).docsUpdated
								}
							}
							workspaceTouched = true
							lastWorkspaceFocusId = applied.focusId
							lastWorkspaceToolLabel = `upsert_entity(${entity?.name ?? applied.focusId ?? ''})`
							return {
								ok: true,
								revision: workspace.revision,
								entity,
								propagated: { turnsUpdated, workspaceUpdated, notesUpdated, docsUpdated },
							}
						}

						if (
							call.name === 'append_timeline_node' ||
							call.name === 'add_block' ||
							call.name === 'update_block' ||
							call.name === 'remove_block' ||
							call.name === 'remove_entity' ||
							call.name === 'update_executive_summary'
						) {
							const applied = applyWorkspaceToolCall(workspace, call)
							workspaceTouched = true
							lastWorkspaceFocusId = applied.focusId
							lastWorkspaceToolLabel = `${call.name}(${applied.focusId ?? ''})`
							if (call.name === 'update_executive_summary') {
								notes.overview = workspace.executiveSummary.overview || notes.overview
								if (workspace.executiveSummary.decisions.length > 0) {
									notes.decisions = [...workspace.executiveSummary.decisions]
								}
								if (workspace.executiveSummary.actions.length > 0) {
									notes.actions = dedupeActionIds(workspace.executiveSummary.actions)
								}
								notesTouched = true
							}
							return { ok: true, revision: workspace.revision, focusId: applied.focusId }
						}

						return { ok: false, error: `UNKNOWN_TOOL:${call.name}` }
					},
					onUsage: (u) => {
						llmUsage = u
					},
				})
				reply = toolRes.text.trim()
			} catch {
				toolsFailed = true
				reply = ''
			}

			// Phase 3 (short write lock): atomically commit all staged cross-asset mutations & broadcast WS updates
			const hasStagedMutations =
				!toolsFailed &&
				(stagedSpeakerUpdates.size > 0 ||
					stagedTextUpdates.size > 0 ||
					stagedGlossaryAdds.size > 0 ||
					stagedPersonLinks.size > 0 ||
					stagedSpeakerOverrides.length > 0 ||
					stagedHotwords.length > 0 ||
					stagedMetaPatch !== null ||
					dirtyDocSlugs.size > 0 ||
					workspaceTouched ||
					notesTouched)

			const syncedSummaryParts: string[] = []
			if (hasStagedMutations && !this.discarded.has(meetingId)) {
				await this.runWithWriteLock(meetingId, () => {
					if (this.discarded.has(meetingId)) return
					const pendingEmits: LiveWsEvent[] = []
					let committedTx = false

					this.vault.runInTransaction(() => {
						const latest = this.vault.getMeeting(meetingId)
						if (!latest) return

						const currentTurnsById = new Map(latest.turns.map((t) => [t.id, t] as const))
						const currentDocsBySlug = new Map(
							this.vault.listMeetingDocs(meetingId).map((d) => [d.slug, d] as const),
						)

						// Pre-validate ALL touched cross-asset CAS snapshots atomically; abort whole batch on any conflict
						const workspaceCasOk =
							!workspaceTouched || latest.workspace.revision === startWorkspaceRev
						const notesCasOk = !notesTouched || (latest.notesRevision ?? 0) === startNotesRev
						const docsCasOk = [...dirtyDocSlugs].every((slug) => {
							const stagedDoc = stagedDocsBySlug.get(slug)
							const curDoc = currentDocsBySlug.get(slug)
							return Boolean(stagedDoc && curDoc && curDoc.revision === stagedDoc.revision)
						})
						const metaCasOk =
							!stagedMetaPatch ||
							((stagedMetaPatch.title === undefined || latest.title === startTitle) &&
								(stagedMetaPatch.description === undefined ||
									(latest.description ?? '') === startDescription) &&
								(stagedMetaPatch.seriesId === undefined ||
									(latest.seriesId ?? null) === startSeriesId) &&
								(stagedMetaPatch.tagIds === undefined ||
									[...latest.tagIds].sort().join(',') === startTagIdsKey))
						const speakersCasOk = [...stagedSpeakerUpdates.values()].every((upd) => {
							const cur = currentTurnsById.get(upd.id)
							const orig = snapshotTurnsById.get(upd.id)
							return Boolean(cur && orig && cur.speaker === orig.speaker)
						})
						const textsCasOk = [...stagedTextUpdates.values()].every((upd) => {
							const cur = currentTurnsById.get(upd.id)
							const orig = snapshotTurnsById.get(upd.id)
							return Boolean(
								cur &&
								orig &&
								cur.text === orig.text &&
								(cur.translation ?? null) === (orig.translation ?? null),
							)
						})
						if (
							!workspaceCasOk ||
							!notesCasOk ||
							!docsCasOk ||
							!metaCasOk ||
							!speakersCasOk ||
							!textsCasOk
						) {
							return
						}

						const validSpeakerUpdates = [...stagedSpeakerUpdates.values()].filter((upd) => {
							const cur = currentTurnsById.get(upd.id)
							return Boolean(cur && cur.speaker !== upd.speaker)
						})
						const validTextUpdates = [...stagedTextUpdates.values()]

						const glossaryAdds: string[] = []
						for (const term of stagedGlossaryAdds) {
							this.vault.addGlossaryTerm(term)
							glossaryAdds.push(term)
						}

						let persistedTurns = latest.turns
						const transcriptChanged = validSpeakerUpdates.length > 0 || validTextUpdates.length > 0
						if (validSpeakerUpdates.length > 0) {
							persistedTurns = this.vault.updateTurnSpeakersBatch(meetingId, validSpeakerUpdates, {
								deferDerived: this.isRecordingActive(meetingId),
								source: 'user',
							})
						}
						if (validTextUpdates.length > 0) {
							persistedTurns = this.vault.updateTurnsTextBatch(meetingId, validTextUpdates, {
								deferDerived: this.isRecordingActive(meetingId),
								source: 'user',
							})
						}
						if (transcriptChanged || glossaryAdds.length > 0) {
							pendingEmits.push({
								type: 'transcript_updated',
								meetingId,
								turns: persistedTurns,
								...(glossaryAdds.length > 0 ? { glossaryAdds } : {}),
							})
						}
						if (transcriptChanged) {
							const affectedTurnIds = new Set([
								...validSpeakerUpdates.map((u) => u.id),
								...validTextUpdates.map((u) => u.id),
							])
							syncedSummaryParts.push(
								locale === 'en'
									? `transcript (${affectedTurnIds.size} turns)`
									: `逐字稿（${affectedTurnIds.size} 处）`,
							)
						}
						if (glossaryAdds.length > 0) {
							syncedSummaryParts.push(locale === 'en' ? 'glossary' : '术语表')
						}

						if (stagedPersonLinks.size > 0) {
							for (const personId of stagedPersonLinks) {
								this.vault.linkPersonToMeeting(meetingId, personId)
							}
							pendingEmits.push({ type: 'people_updated', people: this.vault.listPeople() })
						}

						if (stagedMetaPatch) {
							const updatedSummary = this.vault.updateMeetingMeta(meetingId, stagedMetaPatch)
							if (updatedSummary) {
								pendingEmits.push({ type: 'meeting_status', meeting: updatedSummary })
								syncedSummaryParts.push(locale === 'en' ? 'meeting metadata' : '会议信息')
							}
						}

						if (stagedHotwords.length > 0) {
							const currentSummary = this.vault.getMeetingSummary(meetingId)
							const prevHotwords = extractAiHotwordsFromMetadata(currentSummary?.metadata)
							const nextHotwords = mergeMeetingHotwords([stagedHotwords, prevHotwords], 60)
							const updatedSummary = this.vault.updateMeetingAiHotwords(meetingId, nextHotwords)
							if (updatedSummary)
								pendingEmits.push({ type: 'meeting_status', meeting: updatedSummary })
						}

						let committedDocs = 0
						for (const slug of dirtyDocSlugs) {
							const stagedDoc = stagedDocsBySlug.get(slug)
							if (!stagedDoc) continue
							this.vault.putMeetingDoc(meetingId, {
								slug: stagedDoc.slug,
								kind: stagedDoc.kind,
								title: stagedDoc.title,
								content: stagedDoc.content,
								source: stagedDoc.source,
								ifMatchRevision: stagedDoc.revision,
							})
							committedDocs += 1
						}
						if (committedDocs > 0) {
							pendingEmits.push({
								type: 'documents_updated',
								meetingId,
								docs: this.vault.listMeetingDocSummaries(meetingId),
							})
							syncedSummaryParts.push(
								locale === 'en' ? `${committedDocs} doc(s)` : `会议文档（${committedDocs} 篇）`,
							)
						}

						if (workspaceTouched) {
							this.vault.saveWorkspace(meetingId, workspace)
							pendingEmits.push({
								type: 'workspace_updated',
								meetingId,
								workspace: structuredClone(workspace),
								...(lastWorkspaceFocusId ? { focusId: lastWorkspaceFocusId } : {}),
								...(lastWorkspaceToolLabel ? { toolLabel: lastWorkspaceToolLabel } : {}),
							})
							syncedSummaryParts.push(locale === 'en' ? 'workspace & entities' : '工作区与实体')
						}

						if (notesTouched) {
							this.vault.saveNotes(meetingId, notes)
							pendingEmits.push({ type: 'notes_updated', meetingId, notes })
							syncedSummaryParts.push(locale === 'en' ? 'post-meeting notes' : '终版纪要')
						}

						committedTx = true
					})

					if (committedTx) {
						const activeSess = this.sessions.get(meetingId)
						if (activeSess && stagedSpeakerOverrides.length > 0) {
							for (const ov of stagedSpeakerOverrides) {
								activeSess.speakerOverrides[ov.track].set(ov.rawKey, ov.display)
								activeSess.speakerOverrides[ov.track].set(
									ov.rawKey.replace(/\s*\([^)]*\)\s*$/, '').trim(),
									ov.display,
								)
							}
						}
						for (const ev of pendingEmits) {
							this.emit(ev)
						}
					}
				})
			}

			if (!reply) {
				if (syncedSummaryParts.length > 0 || taxonomyTouched) {
					const items =
						syncedSummaryParts.length > 0
							? syncedSummaryParts.join(locale === 'en' ? ', ' : '、')
							: locale === 'en'
								? 'tags/series'
								: '标签与系列'
					reply =
						locale === 'en'
							? `Synchronized corrections across: ${items}.`
							: `已同步修正以下资产：${items}。`
				} else {
					reply = await llm.generateText({
						systemPrompt,
						userPrompt,
						reasoningEffort: this.getEffort(),
						onUsage: (u) => {
							llmUsage = u
						},
					})
				}
			}
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'ok',
				label: syncedSummaryParts.length > 0 ? 'Rosō AI 已同步修正资产' : 'Rosō AI 已回复',
				...(syncedSummaryParts.length > 0 ? { detail: syncedSummaryParts.join(' · ') } : {}),
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_copilot',
				operation: 'meeting_copilot',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'ok',
				requestCount: llmUsage?.httpRequests ?? 1,
				...(toolCallsCount > 0 ? { toolCalls: toolCallsCount } : {}),
				inputTokens: llmUsage?.inputTokens ?? 0,
				outputTokens: llmUsage?.outputTokens ?? 0,
				cachedTokens: llmUsage?.cachedTokens ?? 0,
				tokenEstimated: llmUsage?.estimated ?? false,
				inputChars: systemPrompt.length + userPrompt.length,
				outputChars: reply.length,
				latencyMs,
			})
			return reply
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'error',
				label: 'Rosō AI 请求失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
				meetingId,
			})
			this.recordUsage({
				meetingId,
				category: 'llm_copilot',
				operation: 'meeting_copilot',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputChars: systemPrompt.length + userPrompt.length,
				latencyMs,
			})
			throw err
		}
	}

	async regeneratePostMeetingNotes(meetingId: string, focus?: string): Promise<MeetingDetail> {
		const snapshot = await this.runWithWriteLock(meetingId, () => {
			const detail = this.vault.getMeeting(meetingId)
			if (!detail) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			if (
				detail.status !== 'completed' ||
				this.isRecordingActive(meetingId) ||
				this.sessions.has(meetingId) ||
				this.finalizing.has(meetingId)
			) {
				throw new OpenPlatformConflictError(
					'MEETING_NOT_COMPLETED',
					'Post-meeting notes can only be regenerated for settled completed meetings',
				)
			}
			if (this.regenerating.has(meetingId)) {
				throw new OpenPlatformConflictError(
					'NOTES_REGENERATION_IN_PROGRESS',
					'Post-meeting notes regeneration is already in progress',
				)
			}
			this.regenerating.add(meetingId)
			return {
				detail,
				beforeNotesRev: detail.notesRevision ?? 0,
			}
		})

		try {
			const { notes, synthesized } = await this.synthesizePostMeetingNotes(snapshot.detail, focus)
			return await this.runWithWriteLock(meetingId, () => {
				const latest = this.vault.getMeeting(meetingId)
				if (
					latest?.status !== 'completed' ||
					this.discarded.has(meetingId) ||
					this.isRecordingActive(meetingId) ||
					this.sessions.has(meetingId) ||
					this.finalizing.has(meetingId) ||
					(latest.notesRevision ?? 0) !== snapshot.beforeNotesRev
				) {
					throw new OpenPlatformConflictError(
						'MEETING_STATE_CHANGED',
						'Meeting state changed during notes regeneration',
					)
				}
				if (synthesized) {
					this.vault.saveNotes(meetingId, notes, { clearNotesStale: true })
					this.finalizeFailed.delete(meetingId)
				} else {
					this.vault.saveNotes(meetingId, notes, { setNotesStale: true })
					this.finalizeFailed.add(meetingId)
				}
				const updated = this.vault.getMeeting(meetingId)
				if (!updated) throw new Error(`Meeting not found after regenerate: ${meetingId}`)
				this.emit({
					type: 'notes_updated',
					meetingId,
					notes: updated.notes,
					...(updated.notesRevision !== undefined ? { notesRevision: updated.notesRevision } : {}),
				})
				this.emit({
					type: 'workspace_updated',
					meetingId,
					workspace: updated.workspace,
				})
				return updated
			})
		} finally {
			this.regenerating.delete(meetingId)
		}
	}

	listVaultAiThreads(query?: string): VaultAiThreadSummary[] {
		return this.vault.listVaultAiThreads({ query })
	}

	getVaultAiThread(threadId: string): VaultAiThreadDetail | null {
		return this.vault.getVaultAiThread(threadId)
	}

	createVaultAiThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): VaultAiThreadDetail {
		const locale = this.getLocale()
		const defaultTitle = locale === 'en' ? 'New Vault AI Chat' : '新知识库对话'
		const thread = this.vault.createVaultAiThread({
			...input,
			title: input?.title?.trim() || defaultTitle,
		})
		this.emit({ type: 'vault_ai_thread_updated', thread })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return thread
	}

	updateVaultAiThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): VaultAiThreadDetail | null {
		const updated = this.vault.updateVaultAiThread(threadId, patch)
		if (!updated) return null
		this.emit({ type: 'vault_ai_thread_updated', thread: updated })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return updated
	}

	deleteVaultAiThread(threadId: string): boolean {
		const ok = this.vault.deleteVaultAiThread(threadId)
		if (!ok) return false
		this.emit({ type: 'vault_ai_thread_deleted', threadId })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return true
	}

	async sendVaultAiMessage(input: {
		threadId?: string
		question: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<{
		thread: VaultAiThreadDetail
		userMessage: VaultAiMessage
		assistantMessage: VaultAiMessage
	}> {
		const clean = input.question.trim()
		if (!clean) throw new Error('Question is required')
		const locale = this.getLocale()

		let thread: VaultAiThreadDetail | null = input.threadId
			? this.vault.getVaultAiThread(input.threadId)
			: null
		const isFirstMessage = !thread || thread.messages.length === 0
		if (!thread) {
			thread = this.vault.createVaultAiThread({
				title: deriveVaultAiThreadTitle(clean, locale),
				mode: input.mode ?? 'qa',
				reasoningEffort: input.reasoningEffort ?? 'medium',
				scope: input.scope,
			})
		} else {
			const shouldAutoTitle =
				isFirstMessage && (thread.title === '新知识库对话' || thread.title === 'New Vault AI Chat')
			const patched = this.vault.updateVaultAiThread(thread.id, {
				...(shouldAutoTitle ? { title: deriveVaultAiThreadTitle(clean, locale) } : {}),
				...(input.mode !== undefined ? { mode: input.mode } : {}),
				...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
				...(input.scope !== undefined ? { scope: input.scope } : {}),
			})
			if (patched) thread = patched
		}

		const priorHistory = thread.messages
		const activeMode = thread.mode
		const activeEffort = thread.reasoningEffort
		const activeScope = thread.scope
		const allMeetings = this.vault.listMeetings({ limit: 1000 })
		const scopedMeetings = filterMeetingsByVaultAiScope(allMeetings, activeScope)

		const userMessage = this.vault.appendVaultAiMessage(thread.id, {
			role: 'user',
			content: clean,
			mode: activeMode,
			scopeMeetingCount: scopedMeetings.length,
			reasoningEffort: activeEffort,
		})
		const afterUser = this.vault.getVaultAiThread(thread.id)
		if (afterUser) {
			this.emit({ type: 'vault_ai_thread_updated', thread: afterUser })
			this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		}

		const assistantMessage = await this.executeVaultAiReply({
			threadId: thread.id,
			question: clean,
			priorHistory,
			scopedMeetings,
			mode: activeMode,
			reasoningEffort: activeEffort,
			scope: activeScope,
		})

		const finalThread = this.vault.getVaultAiThread(thread.id) as VaultAiThreadDetail
		this.emit({ type: 'vault_ai_thread_updated', thread: finalThread })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return { thread: finalThread, userMessage, assistantMessage }
	}

	async regenerateVaultAiMessage(
		threadId: string,
		options?: {
			messageId?: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<{ thread: VaultAiThreadDetail; assistantMessage: VaultAiMessage }> {
		let thread = this.vault.getVaultAiThread(threadId)
		if (!thread) throw new Error(`Vault AI thread not found: ${threadId}`)

		if (
			options?.mode !== undefined ||
			options?.reasoningEffort !== undefined ||
			options?.scope !== undefined
		) {
			const patched = this.vault.updateVaultAiThread(threadId, {
				...(options.mode !== undefined ? { mode: options.mode } : {}),
				...(options.reasoningEffort !== undefined
					? { reasoningEffort: options.reasoningEffort }
					: {}),
				...(options.scope !== undefined ? { scope: options.scope } : {}),
			})
			if (patched) thread = patched
		}

		let targetIdx = -1
		if (options?.messageId) {
			targetIdx = thread.messages.findIndex((m) => m.id === options.messageId)
		} else {
			for (let i = thread.messages.length - 1; i >= 0; i--) {
				if (thread.messages[i]?.role === 'assistant') {
					targetIdx = i
					break
				}
			}
		}

		let userMsg: VaultAiMessage | undefined
		let truncateFromSeq: number | null = null
		if (targetIdx >= 0) {
			const target = thread.messages[targetIdx]
			if (target?.role === 'assistant') {
				truncateFromSeq = target.seq
				for (let i = targetIdx - 1; i >= 0; i--) {
					if (thread.messages[i]?.role === 'user') {
						userMsg = thread.messages[i]
						break
					}
				}
			} else if (target?.role === 'user') {
				userMsg = target
				const nextMsg = thread.messages[targetIdx + 1]
				if (nextMsg) truncateFromSeq = nextMsg.seq
			}
		} else {
			for (let i = thread.messages.length - 1; i >= 0; i--) {
				if (thread.messages[i]?.role === 'user') {
					userMsg = thread.messages[i]
					break
				}
			}
		}

		if (!userMsg) {
			throw new Error('NO_USER_MESSAGE_TO_REGENERATE')
		}

		if (truncateFromSeq !== null) {
			const truncated = this.vault.truncateVaultAiMessagesFrom(threadId, truncateFromSeq)
			if (truncated) thread = truncated
		}

		const priorHistory = thread.messages.filter((m) => m.seq < userMsg.seq)
		const allMeetings = this.vault.listMeetings({ limit: 1000 })
		const scopedMeetings = filterMeetingsByVaultAiScope(allMeetings, thread.scope)

		const assistantMessage = await this.executeVaultAiReply({
			threadId: thread.id,
			question: userMsg.content,
			priorHistory,
			scopedMeetings,
			mode: thread.mode,
			reasoningEffort: thread.reasoningEffort,
			scope: thread.scope,
		})

		const finalThread = this.vault.getVaultAiThread(thread.id) as VaultAiThreadDetail
		this.emit({ type: 'vault_ai_thread_updated', thread: finalThread })
		this.emit({ type: 'vault_ai_threads_updated', threads: this.vault.listVaultAiThreads() })
		return { thread: finalThread, assistantMessage }
	}

	private async executeVaultAiReply(options: {
		threadId: string
		question: string
		priorHistory: readonly VaultAiMessage[]
		scopedMeetings: ReturnType<WorkspaceVault['listMeetings']>
		mode: VaultAiMode
		reasoningEffort: ReasoningEffort
		scope: VaultAiScope
	}): Promise<VaultAiMessage> {
		const telemetryId = this.emitTelemetry({
			kind: 'copilot',
			status: 'running',
			label: '知识库 AI 深度检索中…',
			detail: `${options.scopedMeetings.length} 场会议`,
		})
		const t0 = performance.now()
		const locale = this.getLocale()
		const llm = this.getLlm()
		const glossary = this.vault.getGlossary()
		const scopedMeetingId =
			options.scope.meetingIds.length === 1 ? (options.scope.meetingIds[0] ?? null) : null
		try {
			const result = await runVaultAiTurn({
				vault: this.vault,
				llm,
				scopedMeetings: options.scopedMeetings,
				mode: options.mode,
				reasoningEffort: options.reasoningEffort,
				scope: options.scope,
				history: options.priorHistory,
				question: options.question,
				locale,
				glossary,
				onTaxonomyChanged: (sig) => this.emitTaxonomyChanges(sig),
			})
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'ok',
				label: '知识库 AI 已回复',
				detail:
					result.toolTrace.length > 0
						? `${result.toolTrace.length} 步检索 · ${result.citations.length} 场引用`
						: `${result.citations.length} 场引用`,
				model: result.model,
				latencyMs: result.latencyMs,
			})
			this.recordUsage({
				meetingId: scopedMeetingId,
				category: 'llm_copilot',
				operation: 'vault_ai_chat',
				provider: llm.id,
				model: result.model,
				status: 'ok',
				requestCount: Math.max(1, result.usage.httpRequests),
				toolCalls: result.toolCallCount,
				inputTokens: result.usage.inputTokens,
				outputTokens: result.usage.outputTokens,
				cachedTokens: result.usage.cachedTokens,
				tokenEstimated: result.usage.estimated,
				inputChars: options.question.length,
				outputChars: result.answer.length,
				latencyMs: result.latencyMs,
			})
			return this.vault.appendVaultAiMessage(options.threadId, {
				role: 'assistant',
				content: result.answer,
				mode: options.mode,
				citations: result.citations,
				toolTrace: result.toolTrace,
				scopeMeetingCount: result.scopeMeetingCount,
				model: result.model,
				reasoningEffort: options.reasoningEffort,
				latencyMs: result.latencyMs,
				inputTokens: result.usage.inputTokens,
				outputTokens: result.usage.outputTokens,
			})
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'error',
				label: '知识库 AI 失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
			})
			this.recordUsage({
				meetingId: scopedMeetingId,
				category: 'llm_copilot',
				operation: 'vault_ai_chat',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: 1,
				inputChars: options.question.length,
				latencyMs,
			})
			throw err
		}
	}

	private resolveEffectiveSourceTrack(session: ActiveSession): LiveTranslateSourceTrack {
		const desired = session.liveTranslate.sourceTrack
		if (session.mode === 'mic') return 'mic'
		if (session.mode === 'remote') return 'remote'
		return desired
	}

	private resolveActiveOutputRoute(session: ActiveSession): 'helper' | 'browser' {
		const route = session.liveTranslate.outputRoute
		if (route === 'browser') return 'browser'
		const helperReady =
			session.helperWs !== null &&
			session.helperWs.readyState === WebSocket.OPEN &&
			session.helperPlaybackSupported
		if (route === 'helper') {
			return helperReady ? 'helper' : 'browser'
		}
		return helperReady && session.mode !== 'mic' ? 'helper' : 'browser'
	}

	private buildLiveTranslateSnapshot(session: ActiveSession): MeetingLiveTranslateState {
		const lt = session.liveTranslate
		return {
			meetingId: session.meetingId,
			enabled: lt.enabled,
			phase: lt.phase,
			profile: lt.profile,
			voiceName: lt.voiceName,
			targetLanguage: lt.targetLanguage,
			sourceTrack: lt.sourceTrack,
			effectiveSourceTrack: this.resolveEffectiveSourceTrack(session),
			outputRoute: lt.outputRoute,
			activeOutputRoute: this.resolveActiveOutputRoute(session),
			volume: lt.volume,
			muted: lt.muted,
			latencyMs: lt.latencyMs,
			speaking: lt.speaking,
			level: lt.level,
			sourceText: lt.sourceText,
			translatedText: lt.translatedText,
			translatedAudioSec: Math.round(lt.translatedAudioSec * 10) / 10,
			...(lt.error ? { error: lt.error } : {}),
		}
	}

	private emitLiveTranslateState(session: ActiveSession): void {
		this.emit({
			type: 'live_translate_status',
			meetingId: session.meetingId,
			state: this.buildLiveTranslateSnapshot(session),
		})
	}

	private syncHelperPlaybackVolume(session: ActiveSession): void {
		if (
			!session.helperWs ||
			session.helperWs.readyState !== WebSocket.OPEN ||
			!session.helperPlaybackSupported
		) {
			return
		}
		const effectiveVol = session.liveTranslate.muted ? 0 : session.liveTranslate.volume
		session.helperWs.send(encodeHelperPlaybackVolume(effectiveVol))
	}

	private flushLiveTranslateOutputs(session: ActiveSession): void {
		if (
			session.helperWs &&
			session.helperWs.readyState === WebSocket.OPEN &&
			session.helperPlaybackSupported
		) {
			session.helperWs.send(encodeHelperPlaybackFlush())
		}
		this.emit({ type: 'live_translate_flush', meetingId: session.meetingId })
	}

	private teardownLiveTranslate(
		session: ActiveSession,
		options?: { nextPhase?: LiveTranslatePhase; disable?: boolean; clearText?: boolean },
	): void {
		const lt = session.liveTranslate
		if (lt.reconnectTimer) {
			clearTimeout(lt.reconnectTimer)
			lt.reconnectTimer = null
		}
		if (lt.speakDecayTimer) {
			clearTimeout(lt.speakDecayTimer)
			lt.speakDecayTimer = null
		}
		lt.bothMicPending.length = 0
		lt.bothRemotePending.length = 0
		const prevStream = lt.stream
		lt.stream = null
		prevStream?.close()
		this.flushLiveTranslateUsage(session)
		this.flushLiveTranslateOutputs(session)
		if (options?.disable) {
			lt.enabled = false
		}
		lt.speaking = false
		lt.level = 0
		lt.firstStreamSentAtMs = 0
		if (options?.clearText !== false) {
			lt.sourceText = ''
			lt.translatedText = ''
		}
		lt.phase = options?.nextPhase ?? (lt.enabled ? 'paused' : 'off')
		this.emitLiveTranslateState(session)
	}

	private openLiveTranslateStream(session: ActiveSession): void {
		const lt = session.liveTranslate
		if (session.paused || !lt.enabled || this.discarded.has(session.meetingId)) return
		if (
			session.destinationPolicy === 'local_only' ||
			!this.vault.isCloudAudioAllowedForMeeting(session.meetingId)
		) {
			lt.enabled = false
			lt.phase = 'off'
			lt.error = '当前会议为仅本地隐私模式，已禁止云端音频外发'
			this.emitLiveTranslateState(session)
			return
		}

		if (lt.reconnectTimer) {
			clearTimeout(lt.reconnectTimer)
			lt.reconnectTimer = null
		}
		const prev = lt.stream
		lt.stream = null
		prev?.close()
		lt.bothMicPending.length = 0
		lt.bothRemotePending.length = 0
		lt.firstStreamSentAtMs = 0
		lt.latencyMs = null
		lt.speaking = false
		lt.level = 0
		lt.sourceText = ''
		lt.translatedText = ''
		lt.error = undefined
		lt.phase = 'connecting'
		this.emitLiveTranslateState(session)

		if (!this.createLiveTranslateSession) {
			lt.phase = 'error'
			lt.error = 'Live Translate 未配置'
			this.emitLiveTranslateState(session)
			return
		}

		const glossary = lt.useGlossary
			? this.buildMeetingHotwords(this.vault.getMeetingSummary(session.meetingId))
			: []
		const lang = getLiveTranslateLanguage(lt.targetLanguage)
		const telemetryId = this.emitTelemetry({
			kind: 'live_translate',
			status: 'running',
			label: `连接语音同传 → ${lang.label}`,
			detail: lt.profile,
			model: lt.profile,
			meetingId: session.meetingId,
		})
		const t0 = performance.now()

		try {
			session.liveTranslateUsage.model = lt.profile
			session.liveTranslateUsage.sessionsOpened += 1
			const stream = this.createLiveTranslateSession({
				meetingId: session.meetingId,
				profile: lt.profile,
				targetLanguage: lt.targetLanguage,
				voiceName: lt.voiceName,
				glossary,
				callbacks: {
					onReady: () => {
						if (lt.stream !== stream || session.paused || !lt.enabled) return
						lt.reconnectAttempts = 0
						lt.phase = 'ready'
						lt.error = undefined
						if (this.resolveActiveOutputRoute(session) === 'helper') {
							this.syncHelperPlaybackVolume(session)
						}
						this.emitTelemetry({
							id: telemetryId,
							kind: 'live_translate',
							status: 'ok',
							label: `语音同传就绪 → ${lang.label}`,
							detail: `${lt.profile} · ${this.resolveActiveOutputRoute(session)}`,
							model: lt.profile,
							latencyMs: Math.round(performance.now() - t0),
							meetingId: session.meetingId,
						})
						this.emitLiveTranslateState(session)
					},
					onInputTranscript: (text) => {
						if (lt.stream !== stream || session.paused || !lt.enabled) return
						session.liveTranslateUsage.inputChars += text.length
						lt.sourceText = appendLiveTranslateTranscript(lt.sourceText, text).slice(-260)
						this.emitLiveTranslateState(session)
					},
					onOutputTranscript: (text) => {
						if (lt.stream !== stream || session.paused || !lt.enabled) return
						session.liveTranslateUsage.outputChars += text.length
						lt.translatedText = appendLiveTranslateTranscript(lt.translatedText, text).slice(-320)
						this.emitLiveTranslateState(session)
					},
					onAudio: (pcm16, sampleRate) => {
						if (lt.stream !== stream || session.paused || !lt.enabled) return
						const info = analyzePcm16(pcm16)
						if (info.isIdlePadding) return

						const now = Date.now()
						const chunkOutMs = Math.round((pcm16.length / Math.max(1, sampleRate)) * 1000)
						session.liveTranslateUsage.outputAudioMs += chunkOutMs
						session.liveTranslateUsage.outputBytes += pcm16.byteLength
						if (info.isSpeech) {
							lt.lastSpeechAtMs = now
							lt.speaking = true
							lt.phase = 'speaking'
							lt.translatedAudioSec += pcm16.length / sampleRate
							if (lt.latencyMs === null && lt.firstStreamSentAtMs > 0) {
								lt.latencyMs = Math.max(1, now - lt.firstStreamSentAtMs)
								session.liveTranslateUsage.latencyMsSum += lt.latencyMs
								session.liveTranslateUsage.latencyCount += 1
							}
							if (lt.speakDecayTimer) clearTimeout(lt.speakDecayTimer)
							lt.speakDecayTimer = setTimeout(() => {
								if (lt.stream !== stream) return
								lt.speaking = false
								lt.level = 0
								if (lt.phase === 'speaking') lt.phase = 'ready'
								this.emitLiveTranslateState(session)
							}, 900)
							lt.speakDecayTimer.unref?.()
						}
						lt.level = Math.min(1, Math.round(info.peak * 3.5 * 100) / 100)

						if (!lt.muted) {
							const activeRoute = this.resolveActiveOutputRoute(session)
							if (
								activeRoute === 'helper' &&
								session.helperWs &&
								session.helperWs.readyState === WebSocket.OPEN &&
								session.helperPlaybackSupported
							) {
								session.helperWs.send(encodeHelperPlaybackPcm(pcm16, sampleRate))
							} else {
								this.onLiveTranslateAudio?.(session.meetingId, pcm16, sampleRate)
							}
						}

						if (now - lt.lastAudioEmitMs >= 120) {
							lt.lastAudioEmitMs = now
							this.emitLiveTranslateState(session)
						}
					},
					onTurnComplete: () => {
						if (lt.stream !== stream || session.paused || !lt.enabled) return
						lt.sourceText = ''
						lt.translatedText = ''
						this.emitLiveTranslateState(session)
					},
					onError: (err) => {
						if (lt.stream !== stream) return
						session.liveTranslateUsage.errors += 1
						lt.error = err.message
						lt.phase = 'error'
						this.emitTelemetry({
							id: telemetryId,
							kind: 'live_translate',
							status: 'error',
							label: '语音同传异常',
							detail: err.message,
							model: lt.profile,
							meetingId: session.meetingId,
						})
						this.emitLiveTranslateState(session)
					},
					onClose: (info) => {
						if (lt.stream !== stream) return
						lt.stream = null
						lt.speaking = false
						lt.level = 0
						if (
							info.intentional ||
							session.paused ||
							!lt.enabled ||
							this.discarded.has(session.meetingId)
						) {
							return
						}
						if (lt.reconnectAttempts >= 4) {
							lt.phase = 'error'
							lt.error = info.reason || `同传连接断开 (${info.code})`
							this.emitLiveTranslateState(session)
							return
						}
						lt.reconnectAttempts += 1
						const delayMs = Math.min(
							5000,
							this.sttReconnectBaseMs * 2 ** (lt.reconnectAttempts - 1),
						)
						lt.phase = 'connecting'
						lt.error = undefined
						this.emitLiveTranslateState(session)
						lt.reconnectTimer = setTimeout(() => {
							lt.reconnectTimer = null
							if (
								this.sessions.get(session.meetingId) === session &&
								!session.paused &&
								lt.enabled
							) {
								this.openLiveTranslateStream(session)
							}
						}, delayMs)
						lt.reconnectTimer.unref?.()
					},
				},
			})
			lt.stream = stream
		} catch (err) {
			session.liveTranslateUsage.errors += 1
			lt.phase = 'error'
			lt.error = err instanceof Error ? err.message : '启动语音同传失败'
			this.emitTelemetry({
				id: telemetryId,
				kind: 'live_translate',
				status: 'error',
				label: '语音同传启动失败',
				detail: lt.error,
				model: lt.profile,
				meetingId: session.meetingId,
			})
			this.emitLiveTranslateState(session)
		}
	}

	private feedLiveTranslatePcm(session: ActiveSession, track: AudioTrack, pcm16: Int16Array): void {
		const lt = session.liveTranslate
		if (!lt.enabled || !lt.stream || session.paused) return
		const effective = this.resolveEffectiveSourceTrack(session)
		if (effective === 'mic' && track !== 'mic') return
		if (effective === 'remote' && track !== 'remote') return

		if (effective === 'both') {
			if (track === 'mic') {
				lt.bothMicPending.push(pcm16)
				if (lt.bothMicPending.length > 8) lt.bothMicPending.shift()
			} else {
				lt.bothRemotePending.push(pcm16)
				if (lt.bothRemotePending.length > 8) lt.bothRemotePending.shift()
			}
			if (lt.bothMicPending.length > 0 && lt.bothRemotePending.length > 0) {
				const a = lt.bothMicPending.shift() as Int16Array
				const b = lt.bothRemotePending.shift() as Int16Array
				if (!lt.firstStreamSentAtMs) lt.firstStreamSentAtMs = Date.now()
				const mixed = mixPcm16Frames(a, b)
				lt.stream.sendPcm16(mixed)
				session.liveTranslateUsage.audioMs += Math.round((mixed.length / 16000) * 1000)
				session.liveTranslateUsage.inputBytes += mixed.byteLength
			} else if (lt.bothMicPending.length >= 4) {
				const a = lt.bothMicPending.shift() as Int16Array
				if (!lt.firstStreamSentAtMs) lt.firstStreamSentAtMs = Date.now()
				lt.stream.sendPcm16(a)
				session.liveTranslateUsage.audioMs += Math.round((a.length / 16000) * 1000)
				session.liveTranslateUsage.inputBytes += a.byteLength
			} else if (lt.bothRemotePending.length >= 4) {
				const b = lt.bothRemotePending.shift() as Int16Array
				if (!lt.firstStreamSentAtMs) lt.firstStreamSentAtMs = Date.now()
				lt.stream.sendPcm16(b)
				session.liveTranslateUsage.audioMs += Math.round((b.length / 16000) * 1000)
				session.liveTranslateUsage.inputBytes += b.byteLength
			}
			return
		}

		if (!lt.firstStreamSentAtMs) lt.firstStreamSentAtMs = Date.now()
		lt.stream.sendPcm16(pcm16)
		session.liveTranslateUsage.audioMs += Math.round((pcm16.length / 16000) * 1000)
		session.liveTranslateUsage.inputBytes += pcm16.byteLength
	}

	getLiveTranslateState(meetingId: string): MeetingLiveTranslateState | null {
		const session = this.sessions.get(meetingId)
		return session ? this.buildLiveTranslateSnapshot(session) : null
	}

	listLiveTranslateStates(): MeetingLiveTranslateState[] {
		return [...this.sessions.values()].map((s) => this.buildLiveTranslateSnapshot(s))
	}

	flushLiveTranslate(meetingId: string): MeetingLiveTranslateState {
		const session = this.sessions.get(meetingId)
		if (!session) throw new Error(`Active meeting session not found: ${meetingId}`)
		this.flushLiveTranslateOutputs(session)
		return this.buildLiveTranslateSnapshot(session)
	}

	updateMeetingLiveTranslate(
		meetingId: string,
		patch: UpdateMeetingLiveTranslateInput,
	): MeetingLiveTranslateState {
		const session = this.sessions.get(meetingId)
		if (!session) throw new Error(`Active meeting session not found: ${meetingId}`)
		const lt = session.liveTranslate

		const prevEnabled = lt.enabled
		const prevProfile = lt.profile
		const prevVoice = lt.voiceName
		const prevLang = lt.targetLanguage
		const prevTrack = lt.sourceTrack
		const prevRoute = lt.outputRoute

		if (typeof patch.enabled === 'boolean') lt.enabled = patch.enabled
		if (patch.profile !== undefined) {
			lt.profile = normalizeLiveTranslateProfile(patch.profile, lt.profile)
		}
		if (patch.voiceName !== undefined) {
			lt.voiceName = normalizeLiveTranslateVoice(patch.voiceName, lt.voiceName)
		}
		if (patch.targetLanguage !== undefined) {
			lt.targetLanguage = normalizeLiveTranslateLanguage(patch.targetLanguage, lt.targetLanguage)
		}
		if (patch.sourceTrack !== undefined) {
			lt.sourceTrack = normalizeLiveTranslateSourceTrack(patch.sourceTrack, lt.sourceTrack)
		}
		if (patch.outputRoute !== undefined) {
			lt.outputRoute = normalizeLiveTranslateOutputRoute(patch.outputRoute, lt.outputRoute)
		}
		if (patch.volume !== undefined) {
			lt.volume = clampLiveTranslateVolume(patch.volume, lt.volume)
		}
		if (typeof patch.muted === 'boolean') {
			lt.muted = patch.muted
		}

		const routeChanged = lt.outputRoute !== prevRoute
		const needsReconnect =
			lt.enabled &&
			(!prevEnabled ||
				lt.profile !== prevProfile ||
				lt.voiceName !== prevVoice ||
				lt.targetLanguage !== prevLang ||
				lt.sourceTrack !== prevTrack)

		if (!lt.enabled) {
			this.teardownLiveTranslate(session, { nextPhase: 'off', disable: true })
			return this.buildLiveTranslateSnapshot(session)
		}

		if (session.paused) {
			lt.phase = 'paused'
			this.emitLiveTranslateState(session)
			return this.buildLiveTranslateSnapshot(session)
		}

		if (needsReconnect) {
			this.flushLiveTranslateOutputs(session)
			this.openLiveTranslateStream(session)
			return this.buildLiveTranslateSnapshot(session)
		}

		if (routeChanged) {
			this.flushLiveTranslateOutputs(session)
		}
		if (this.resolveActiveOutputRoute(session) === 'helper') {
			this.syncHelperPlaybackVolume(session)
		}
		this.emitLiveTranslateState(session)
		return this.buildLiveTranslateSnapshot(session)
	}

	async closeAll(): Promise<void> {
		this.closed = true
		for (const [meetingId, queue] of this.queues) {
			this.discarded.add(meetingId)
			queue.annotations.length = 0
			queue.periodicScheduled = false
			queue.forceConsolidation = false
		}
		this.queues.clear()
		const pendingHotwords = [...this.activeHotwordExtractions.values()]
		this.activeHotwordExtractions.clear()
		if (pendingHotwords.length > 0) {
			await Promise.allSettled(pendingHotwords)
		}
		for (const lane of this.translationLanes.values()) {
			lane.generation += 1
			lane.pending.length = 0
			this.clearTranslationRetryTimers(lane)
		}
		this.translationLanes.clear()
		for (const meetingId of this.finalizing.keys()) {
			this.discarded.add(meetingId)
		}
		this.finalizing.clear()
		for (const meetingId of this.regenerating) {
			this.discarded.add(meetingId)
		}
		this.regenerating.clear()
		for (const [, session] of this.sessions) {
			this.clearPeriodicTimer(session)
			this.clearIdleTimer(session)
			this.clearAutoEndState(session, false)
			this.clearSttReconnectTimers(session)
			this.teardownLiveTranslate(session, { nextPhase: 'off', disable: true })
			if (session.mockPulseTimer) clearInterval(session.mockPulseTimer)
			this.clearHelperReconnectTimer(session)
			const closingHelper = session.helperWs
			session.helperWs = null
			closingHelper?.close()
			await session.diarizer?.close().catch(() => {})
			await session.micStt?.close().catch(() => {})
			await session.remoteStt?.close().catch(() => {})
			this.flushSttUsage(session)
			this.flushDiarUsage(session)
			session.micWriter?.close()
			session.remoteWriter?.close()
		}
		this.sessions.clear()
		this.activeCaptures.clear()
	}
}
