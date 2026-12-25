import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import webPkg from '../../package.json' with { type: 'json' }
import {
	MAX_GLOSSARY_ADD_BATCH,
	MAX_MCP_RESOURCE_BYTES,
	truncateUtf8WithNotice,
} from '../shared/contextSections.ts'
import {
	ComputeTranscribeRequestSchema,
	MeetingDocKindSchema,
	PatchTranscriptRequestSchema,
	PutDocumentRequestSchema,
	PutNotesRequestSchema,
	PutTranscriptRequestSchema,
	SubstrateHttpError,
} from '../shared/substrateContract.ts'
import {
	CANDY_AVATAR_TONES,
	type CandyAvatarTone,
	COMPUTE_TRANSCRIBE_ENGINES,
	MEETING_ATTENDANCES,
	MEETING_DOC_KINDS,
	MEETING_SCENES,
	type MeetingAttendance,
	type MeetingScene,
	SERIES_COLORS,
	TAG_COLORS,
	type TagColor,
} from '../shared/types.ts'
import { serializeGlossaryMarkdown } from '../shared/workspaceMarkdown.ts'
import type { McpDaemonClient } from './daemonClient.ts'

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const

export const MCP_SERVER_INSTRUCTIONS = [
	'Rosō local-first stateless meeting substrate (Daemon-embedded Streamable HTTP MCP, loopback-only, zero secrets exposed).',
	'Stage-free resources: metadata, transcript, notes, and typed meeting_docs (context | report | asr-diff | note) are editable whenever recording capture is not active (!lifecycle.recordingActive). Capture lifecycle (start/pause/resume/end/discard) stays owned by Rosō; status toggles between pre and completed are allowed outside capture.',
	'Optimistic concurrency (CAS): pass ifMatchRevision on put_transcript, patch_transcript, put_notes, put_meeting_doc, delete_meeting_doc, and update_meeting. Conflicts return isError=true with JSON { error, status: 409, currentRevision } for deterministic read-modify-write retries.',
	'Stateless secondary ASR compute: call get_meeting_audio to inspect local PCM16 WAV tracks and configured engines, then compute_transcribe (zero DB writes, max 30 min window). Cloud engines (mai, gemini) send audio slices to configured external gateways; kiwy stays on local loopback. Apply fused turns via put_transcript or patch_transcript.',
	'Typed meeting documents: append_meeting_context is retired — use list_meeting_docs, get_meeting_doc, put_meeting_doc, and delete_meeting_doc. External agents running WorkIQ or external KB research should write verified analyses back via put_meeting_doc(kind="report", slug="workiq-deep-report", ...).',
	'People directory & taxonomy: maintain people via list_people / upsert_person / update_person / delete_person (auto-deduplicated with candy fallback avatars); keep Series concise and combine with orthogonal Labels/Tags (list_tags, list_series, merge_series).',
	'Incremental discovery: poll list_meetings with status, createdFrom/createdTo, scheduledFrom/scheduledTo, updatedSince + cursor; check lifecycle.recordingActive and lifecycle.notesReady as informational signals before running evening recap workflows.',
	'Read resource roso://guide.md for the full REST / MCP / CLI parity table, CAS retry pattern, and evening recap workflow.',
].join('\n')

const SKILL_GUIDE_PATH = fileURLToPath(
	new URL('../../../../skills/roso-mcp/SKILL.md', import.meta.url),
)

function loadGuideMarkdown(): string {
	if (!existsSync(SKILL_GUIDE_PATH)) return MCP_SERVER_INSTRUCTIONS
	const raw = readFileSync(SKILL_GUIDE_PATH, 'utf8')
	return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trimStart()
}

export class McpProtocolError extends Error {
	readonly rpcCode: number

	constructor(rpcCode: number, message: string) {
		super(message)
		this.rpcCode = rpcCode
	}
}

export interface McpToolDefinition {
	name: string
	description: string
	inputSchema: Record<string, unknown>
}

export interface McpResourceDefinition {
	uri: string
	name: string
	description: string
	mimeType: string
}

export interface McpResourceTemplateDefinition {
	uriTemplate: string
	name: string
	description: string
	mimeType: string
}

export interface JsonRpcRequest {
	jsonrpc: '2.0'
	id?: string | number | null
	method: string
	params?: unknown
}

export interface JsonRpcResponse {
	jsonrpc: '2.0'
	id: string | number | null
	result?: unknown
	error?: { code: number; message: string; data?: unknown }
}

const AttendeeSchema = z.object({
	personId: z.string().max(120).optional(),
	name: z.string().trim().min(1).max(120),
	avatar: z.string().max(3_000_000).optional(),
	avatarBase64: z.string().max(3_000_000).optional(),
	avatarMimeType: z.string().max(64).optional(),
	title: z.string().max(256).optional(),
	background: z.string().max(1000).optional(),
	email: z.string().max(256).optional(),
})

const CandyToneSchema = z.enum(
	CANDY_AVATAR_TONES as unknown as [CandyAvatarTone, ...CandyAvatarTone[]],
)

const ListPeopleArgs = z.object({
	query: z.string().max(200).optional(),
})

const UpsertPersonArgs = z.object({
	personId: z.string().max(120).optional(),
	name: z.string().trim().min(1).max(120),
	aliases: z.array(z.string().max(120)).max(20).optional(),
	avatar: z.string().max(3_000_000).nullable().optional(),
	avatarBase64: z.string().max(3_000_000).optional(),
	avatarMimeType: z.string().max(64).optional(),
	title: z.string().max(256).optional(),
	background: z.string().max(1000).optional(),
	email: z.string().max(256).optional(),
	color: CandyToneSchema.nullable().optional(),
})

const UpdatePersonArgs = z.object({
	personId: z.string().trim().min(1).max(120),
	name: z.string().trim().min(1).max(120).optional(),
	aliases: z.array(z.string().max(120)).max(20).optional(),
	avatar: z.string().max(3_000_000).nullable().optional(),
	avatarBase64: z.string().max(3_000_000).optional(),
	avatarMimeType: z.string().max(64).optional(),
	title: z.string().max(256).optional(),
	background: z.string().max(1000).optional(),
	email: z.string().max(256).optional(),
	color: CandyToneSchema.nullable().optional(),
})

const DeletePersonArgs = z.object({
	personId: z.string().trim().min(1).max(120),
})

const AttendanceSchema = z.enum(
	MEETING_ATTENDANCES as unknown as [MeetingAttendance, ...MeetingAttendance[]],
)

const SeriesColorSchema = z.enum(SERIES_COLORS as unknown as [TagColor, ...TagColor[]])
const TagColorSchema = z.enum(TAG_COLORS as unknown as [TagColor, ...TagColor[]])

const UpsertMeetingArgs = z.object({
	externalKey: z.string().trim().min(1).max(256),
	title: z.string().max(200).optional(),
	scene: z.enum(MEETING_SCENES as unknown as [MeetingScene, ...MeetingScene[]]).optional(),
	status: z.enum(['pre', 'completed']).optional(),
	mode: z.enum(['dual', 'mic', 'remote']).optional(),
	scheduledStartAt: z.string().max(64).optional(),
	scheduledEndAt: z.string().max(64).optional(),
	attendance: AttendanceSchema.optional(),
	seriesId: z.string().max(120).nullable().optional(),
	seriesName: z.string().trim().min(1).max(80).optional(),
	tagIds: z.array(z.string().max(120)).optional(),
	tagNames: z.array(z.string().trim().min(1).max(32)).max(30).optional(),
	agenda: z.string().max(20_000).optional(),
	description: z.string().max(4000).optional(),
	attendees: z.array(AttendeeSchema).optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
	ifMatchRevision: z.number().int().min(0).optional(),
})

const MeetingTargetSchema = z
	.object({
		meetingId: z.string().trim().min(1).optional(),
		externalKey: z.string().trim().min(1).optional(),
	})
	.refine((v) => Boolean(v.meetingId || v.externalKey), {
		message: 'Either meetingId or externalKey is required',
	})

const UpdateMeetingArgs = MeetingTargetSchema.and(
	z.object({
		title: z.string().trim().min(1).max(200).optional(),
		scene: z.enum(MEETING_SCENES as unknown as [MeetingScene, ...MeetingScene[]]).optional(),
		status: z.enum(['pre', 'completed']).optional(),
		mode: z.enum(['dual', 'mic', 'remote']).optional(),
		seriesId: z.string().max(120).nullable().optional(),
		seriesName: z.string().trim().min(1).max(80).optional(),
		tagIds: z.array(z.string().max(120)).optional(),
		tagNames: z.array(z.string().trim().min(1).max(32)).max(30).optional(),
		agenda: z.string().max(20_000).optional(),
		description: z.string().max(4000).optional(),
		scheduledStartAt: z.string().max(64).nullable().optional(),
		scheduledEndAt: z.string().max(64).nullable().optional(),
		attendance: AttendanceSchema.optional(),
		attendees: z.array(AttendeeSchema).optional(),
		metadata: z.record(z.string(), z.unknown()).optional(),
		ifMatchRevision: z.number().int().min(0).optional(),
	}),
)

const CreateTagArgs = z.object({
	name: z.string().trim().min(1).max(32),
	color: TagColorSchema.optional(),
})

const UpdateTagArgs = z
	.object({
		tagId: z.string().trim().min(1).max(120),
		name: z.string().trim().min(1).max(32).optional(),
		color: TagColorSchema.optional(),
	})
	.refine((v) => v.name !== undefined || v.color !== undefined, {
		message: 'At least one of name or color is required',
	})

const DeleteTagArgs = z.object({
	tagId: z.string().trim().min(1).max(120),
})

const CreateSeriesArgs = z.object({
	name: z.string().trim().min(1).max(80),
	color: SeriesColorSchema.optional(),
	description: z.string().max(1000).optional(),
})

const UpdateSeriesArgs = z
	.object({
		seriesId: z.string().trim().min(1).max(120),
		name: z.string().trim().min(1).max(80).optional(),
		color: SeriesColorSchema.optional(),
		description: z.string().max(1000).optional(),
	})
	.refine((v) => v.name !== undefined || v.color !== undefined || v.description !== undefined, {
		message: 'At least one of name, color, or description is required',
	})

const DeleteSeriesArgs = z.object({
	seriesId: z.string().trim().min(1).max(120),
})

const MergeSeriesArgs = z.object({
	sourceSeriesId: z.string().trim().min(1).max(120),
	targetSeriesId: z.string().trim().min(1).max(120),
})

const ListUpcomingMeetingsArgs = z.object({
	from: z.string().max(64).optional(),
	to: z.string().max(64).optional(),
	limit: z.number().int().min(1).max(200).optional(),
})

const UpdateGlossaryArgs = z.object({
	action: z.enum(['get', 'add']).default('get'),
	terms: z
		.array(z.string())
		.max(MAX_GLOSSARY_ADD_BATCH + 1)
		.optional(),
})

const ListMeetingsArgs = z.object({
	q: z.string().max(200).optional(),
	status: z.enum(['pre', 'live', 'paused', 'completed']).optional(),
	seriesId: z.string().max(120).optional(),
	tagId: z.string().max(120).optional(),
	scheduledFrom: z.string().max(64).optional(),
	scheduledTo: z.string().max(64).optional(),
	createdFrom: z.string().max(64).optional(),
	createdTo: z.string().max(64).optional(),
	updatedSince: z.string().max(64).optional(),
	cursor: z.string().max(200).optional(),
	sort: z.enum(['scheduled', 'scheduled_asc', 'updated_asc']).optional(),
	limit: z.number().int().min(1).max(200).optional(),
	offset: z.number().int().min(0).optional(),
})

const SearchMeetingsArgs = z.object({
	query: z.string().trim().min(1).max(500),
	scope: z.enum(['all', 'meta', 'content']).optional(),
	limit: z.number().int().min(1).max(50).optional(),
})

const GetMeetingArgs = MeetingTargetSchema.and(
	z.object({
		include: z
			.array(z.enum(['meta', 'context', 'notes', 'actions', 'entities', 'transcript']))
			.optional(),
		transcriptOffset: z.number().int().min(0).optional(),
		transcriptLimit: z.number().int().min(1).max(500).optional(),
	}),
)

const ListActionsArgs = z.object({
	status: z.enum(['open', 'done', 'dismissed', 'all']).optional(),
	owner: z.string().max(120).optional(),
	seriesId: z.string().max(120).optional(),
	updatedSince: z.string().max(64).optional(),
	limit: z.number().int().min(1).max(500).optional(),
})

const SetActionStatusArgs = MeetingTargetSchema.and(
	z
		.object({
			actionId: z.string().trim().min(1),
			done: z.boolean().optional(),
			dismissed: z.boolean().optional(),
		})
		.refine((v) => v.done !== undefined || v.dismissed !== undefined, {
			message: 'At least one of done or dismissed is required',
		}),
)

const BatchSetActionsStatusArgs = MeetingTargetSchema.and(
	z
		.object({
			done: z.boolean().optional(),
			dismissed: z.boolean().optional(),
			actionIds: z.array(z.string().trim().min(1)).max(500).optional(),
			onlyOpen: z.boolean().optional(),
		})
		.refine((v) => v.done !== undefined || v.dismissed !== undefined, {
			message: 'At least one of done or dismissed is required',
		}),
)

const PatchMeetingMetadataArgs = MeetingTargetSchema.and(
	z.object({
		patch: z.record(z.string(), z.unknown()),
		ifMatchRevision: z.number().int().min(0).optional(),
	}),
)

const GetMeetingAudioArgs = MeetingTargetSchema

const ComputeTranscribeArgs = MeetingTargetSchema.and(ComputeTranscribeRequestSchema)

const GetTranscriptArgs = MeetingTargetSchema.and(
	z.object({
		offset: z.number().int().min(0).optional(),
		limit: z.number().int().min(1).max(1000).optional(),
		track: z.enum(['mic', 'remote']).optional(),
	}),
)

const PutTranscriptArgs = MeetingTargetSchema.and(PutTranscriptRequestSchema)

const PatchTranscriptArgs = MeetingTargetSchema.and(PatchTranscriptRequestSchema)

const GetNotesArgs = MeetingTargetSchema

const PutNotesArgs = MeetingTargetSchema.and(PutNotesRequestSchema)

const ListMeetingDocsArgs = MeetingTargetSchema.and(
	z.object({
		kind: MeetingDocKindSchema.optional(),
	}),
)

const GetMeetingDocArgs = MeetingTargetSchema.and(
	z.object({
		slug: z.string().trim().min(1).max(64),
	}),
)

const PutMeetingDocArgs = MeetingTargetSchema.and(
	z.object({
		slug: z.string().trim().min(1).max(64),
	}),
).and(PutDocumentRequestSchema)

const DeleteMeetingDocArgs = MeetingTargetSchema.and(
	z.object({
		slug: z.string().trim().min(1).max(64),
		ifMatchRevision: z.number().int().min(0),
	}),
)

const ATTENDEE_JSON_SCHEMA = {
	type: 'array',
	items: {
		type: 'object',
		required: ['name'],
		properties: {
			personId: { type: 'string' },
			name: { type: 'string' },
			avatar: { type: 'string' },
			avatarBase64: { type: 'string' },
			avatarMimeType: { type: 'string' },
			title: { type: 'string' },
			background: { type: 'string' },
			email: { type: 'string' },
		},
	},
}

const TRANSCRIPT_TURN_JSON_SCHEMA = {
	type: 'object',
	required: ['id', 'track', 'speaker', 'text', 'startMs', 'endMs'],
	properties: {
		id: { type: 'string' },
		at: { type: 'string' },
		track: { type: 'string', enum: ['mic', 'remote'] },
		speaker: { type: 'string' },
		text: { type: 'string' },
		translation: { type: 'string' },
		startMs: { type: 'number' },
		endMs: { type: 'number' },
		final: { type: 'boolean' },
		refined: { type: 'boolean' },
		overlap: { type: 'boolean' },
		paralinguistics: { type: 'object' },
	},
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
	{
		name: 'upsert_meeting',
		description:
			'Idempotently create or update a meeting by externalKey (stage-free: all metadata fields editable whenever recording capture is not active; only mode is skipped during active capture). Supports optional ifMatchRevision CAS.',
		inputSchema: {
			type: 'object',
			required: ['externalKey'],
			properties: {
				externalKey: { type: 'string' },
				title: { type: 'string' },
				scene: { type: 'string' },
				status: { type: 'string', enum: ['pre', 'completed'] },
				mode: { type: 'string', enum: ['dual', 'mic', 'remote'] },
				scheduledStartAt: { type: 'string' },
				scheduledEndAt: { type: 'string' },
				attendance: { type: 'string', enum: ['attending', 'tentative', 'declined'] },
				seriesId: { type: ['string', 'null'] },
				seriesName: { type: 'string' },
				tagIds: { type: 'array', items: { type: 'string' } },
				tagNames: {
					type: 'array',
					items: { type: 'string' },
					description:
						'Label/tag names (auto-resolved or created idempotently, e.g. ["SOX", "Teams"]).',
				},
				agenda: { type: 'string' },
				description: { type: 'string' },
				attendees: ATTENDEE_JSON_SCHEMA,
				metadata: { type: 'object' },
				ifMatchRevision: { type: 'integer' },
			},
		},
	},
	{
		name: 'update_meeting',
		description:
			'Modify an existing meeting by meetingId or externalKey (stage-free outside active recording capture; supports status pre|completed and optional ifMatchRevision CAS).',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				title: { type: 'string' },
				scene: { type: 'string' },
				status: { type: 'string', enum: ['pre', 'completed'] },
				mode: { type: 'string', enum: ['dual', 'mic', 'remote'] },
				seriesId: { type: ['string', 'null'] },
				seriesName: { type: 'string' },
				tagIds: { type: 'array', items: { type: 'string' } },
				tagNames: {
					type: 'array',
					items: { type: 'string' },
					description: 'Label/tag names (auto-resolved or created idempotently).',
				},
				scheduledStartAt: { type: ['string', 'null'] },
				scheduledEndAt: { type: ['string', 'null'] },
				attendance: { type: 'string', enum: ['attending', 'tentative', 'declined'] },
				agenda: { type: 'string' },
				description: { type: 'string' },
				attendees: ATTENDEE_JSON_SCHEMA,
				metadata: { type: 'object' },
				ifMatchRevision: { type: 'integer' },
			},
		},
	},
	{
		name: 'list_people',
		description:
			'List or search the unified people/attendee directory (returns id, name, aliases, avatar, title, background, email, color, meetingCount).',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string' },
			},
		},
	},
	{
		name: 'upsert_person',
		description:
			'Idempotently create or update a person in the unified directory (matched by personId, email, or name/alias). Supports injecting avatars via avatar URL, data:image/* base64, or avatarBase64 + avatarMimeType.',
		inputSchema: {
			type: 'object',
			required: ['name'],
			properties: {
				personId: { type: 'string' },
				name: { type: 'string' },
				aliases: { type: 'array', items: { type: 'string' } },
				avatar: { type: ['string', 'null'] },
				avatarBase64: { type: 'string' },
				avatarMimeType: {
					type: 'string',
					enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
				},
				title: { type: 'string' },
				background: { type: 'string' },
				email: { type: 'string' },
				color: {
					type: ['string', 'null'],
					enum: [...CANDY_AVATAR_TONES, null],
				},
			},
		},
	},
	{
		name: 'update_person',
		description:
			'Update an existing person in the unified directory by personId (propagates updated avatar, name, title, background, email to linked meetings).',
		inputSchema: {
			type: 'object',
			required: ['personId'],
			properties: {
				personId: { type: 'string' },
				name: { type: 'string' },
				aliases: { type: 'array', items: { type: 'string' } },
				avatar: { type: ['string', 'null'] },
				avatarBase64: { type: 'string' },
				avatarMimeType: {
					type: 'string',
					enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
				},
				title: { type: 'string' },
				background: { type: 'string' },
				email: { type: 'string' },
				color: {
					type: ['string', 'null'],
					enum: [...CANDY_AVATAR_TONES, null],
				},
			},
		},
	},
	{
		name: 'delete_person',
		description:
			'Delete a person from the unified directory (linked meetings keep attendee names intact with personId cleared).',
		inputSchema: {
			type: 'object',
			required: ['personId'],
			properties: {
				personId: { type: 'string' },
			},
		},
	},
	{
		name: 'list_tags',
		description: 'List all workspace labels/tags with their id, name, color, and sortOrder.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'create_tag',
		description:
			'Create a workspace label/tag (idempotent on case-insensitive name) for cross-cutting facets like One-One, SOX, Teams, Scrum.',
		inputSchema: {
			type: 'object',
			required: ['name'],
			properties: {
				name: { type: 'string' },
				color: { type: 'string', enum: [...TAG_COLORS] },
			},
		},
	},
	{
		name: 'update_tag',
		description: 'Rename or recolor an existing workspace label/tag by tagId.',
		inputSchema: {
			type: 'object',
			required: ['tagId'],
			properties: {
				tagId: { type: 'string' },
				name: { type: 'string' },
				color: { type: 'string', enum: [...TAG_COLORS] },
			},
		},
	},
	{
		name: 'delete_tag',
		description: 'Delete a workspace label/tag by tagId (meetings stay intact).',
		inputSchema: {
			type: 'object',
			required: ['tagId'],
			properties: {
				tagId: { type: 'string' },
			},
		},
	},
	{
		name: 'list_series',
		description: 'List all meeting series with their id, name, color, description, and timestamps.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'create_series',
		description:
			'Create a concise recurring meeting series (idempotent on case-insensitive name) with optional color and description. Use tags for org/domain facets instead of spawning sprawling series.',
		inputSchema: {
			type: 'object',
			required: ['name'],
			properties: {
				name: { type: 'string' },
				color: { type: 'string', enum: [...SERIES_COLORS] },
				description: { type: 'string' },
			},
		},
	},
	{
		name: 'update_series',
		description: 'Update an existing meeting series name, color, or description by seriesId.',
		inputSchema: {
			type: 'object',
			required: ['seriesId'],
			properties: {
				seriesId: { type: 'string' },
				name: { type: 'string' },
				color: { type: 'string', enum: [...SERIES_COLORS] },
				description: { type: 'string' },
			},
		},
	},
	{
		name: 'delete_series',
		description:
			'Delete a meeting series by seriesId (meetings remain intact with seriesId cleared).',
		inputSchema: {
			type: 'object',
			required: ['seriesId'],
			properties: {
				seriesId: { type: 'string' },
			},
		},
	},
	{
		name: 'merge_series',
		description:
			'Atomically move all meetings from sourceSeriesId into targetSeriesId and delete sourceSeriesId to eliminate duplicate or sprawling series.',
		inputSchema: {
			type: 'object',
			required: ['sourceSeriesId', 'targetSeriesId'],
			properties: {
				sourceSeriesId: { type: 'string' },
				targetSeriesId: { type: 'string' },
			},
		},
	},
	{
		name: 'list_upcoming_meetings',
		description: 'List upcoming scheduled pre-meetings sorted by scheduledStartAt ascending.',
		inputSchema: {
			type: 'object',
			properties: {
				from: { type: 'string' },
				to: { type: 'string' },
				limit: { type: 'integer' },
			},
		},
	},
	{
		name: 'update_glossary',
		description:
			'Get personal STT/translation glossary terms or atomically append deduplicated terms.',
		inputSchema: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['get', 'add'] },
				terms: { type: 'array', items: { type: 'string' } },
			},
		},
	},
	{
		name: 'list_meetings',
		description:
			'List meetings with lifecycle flags (recordingActive, finalizing, notesReady), revisions, date filters (scheduledFrom/To, createdFrom/To), and stable updatedSince cursor pagination.',
		inputSchema: {
			type: 'object',
			properties: {
				q: { type: 'string' },
				status: { type: 'string', enum: ['pre', 'live', 'paused', 'completed'] },
				seriesId: { type: 'string' },
				tagId: { type: 'string' },
				scheduledFrom: { type: 'string' },
				scheduledTo: { type: 'string' },
				createdFrom: { type: 'string' },
				createdTo: { type: 'string' },
				updatedSince: { type: 'string' },
				cursor: { type: 'string' },
				sort: { type: 'string', enum: ['scheduled', 'scheduled_asc', 'updated_asc'] },
				limit: { type: 'integer' },
				offset: { type: 'integer' },
			},
		},
	},
	{
		name: 'search_meetings',
		description:
			'Full-text Trigram search across meeting titles, metadata, typed meeting_docs, notes, and transcripts.',
		inputSchema: {
			type: 'object',
			required: ['query'],
			properties: {
				query: { type: 'string' },
				scope: { type: 'string', enum: ['all', 'meta', 'content'] },
				limit: { type: 'integer' },
			},
		},
	},
	{
		name: 'get_meeting',
		description:
			'Fetch projected meeting details; defaults to omitting transcript turns unless explicitly included with pagination.',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				include: {
					type: 'array',
					items: {
						type: 'string',
						enum: ['meta', 'context', 'notes', 'actions', 'entities', 'transcript'],
					},
				},
				transcriptOffset: { type: 'integer' },
				transcriptLimit: { type: 'integer' },
			},
		},
	},
	{
		name: 'list_actions',
		description:
			'Aggregate deduplicated action items across meetings filtered by status, owner, seriesId, or updatedSince.',
		inputSchema: {
			type: 'object',
			properties: {
				status: { type: 'string', enum: ['open', 'done', 'dismissed', 'all'] },
				owner: { type: 'string' },
				seriesId: { type: 'string' },
				updatedSince: { type: 'string' },
				limit: { type: 'integer' },
			},
		},
	},
	{
		name: 'set_action_status',
		description:
			'Idempotently set done or dismissed status for an action item inside a meeting (by meetingId or externalKey).',
		inputSchema: {
			type: 'object',
			required: ['actionId'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				actionId: { type: 'string' },
				done: { type: 'boolean' },
				dismissed: { type: 'boolean' },
			},
		},
	},
	{
		name: 'batch_set_actions_status',
		description:
			'Atomically complete, dismiss, or restore multiple action items inside a meeting in one transaction (by meetingId or externalKey).',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				done: { type: 'boolean' },
				dismissed: { type: 'boolean' },
				actionIds: { type: 'array', items: { type: 'string' } },
				onlyOpen: { type: 'boolean' },
			},
		},
	},
	{
		name: 'patch_meeting_metadata',
		description:
			'Shallow-merge metadata keys onto a meeting (null deletes key, <= 64 KiB total UTF-8). Supports optional ifMatchRevision CAS.',
		inputSchema: {
			type: 'object',
			required: ['patch'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				patch: { type: 'object' },
				ifMatchRevision: { type: 'integer' },
			},
		},
	},
	{
		name: 'get_meeting_audio',
		description:
			'Inspect meeting audio track readiness (local PCM16 WAV computable vs M4A/remote_blob/missing, durationMs, audioEtag, configuredEngines) without triggering lazy downloads. Note: mai and gemini send slices to configured cloud gateways; kiwy stays on local loopback.',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
			},
		},
	},
	{
		name: 'compute_transcribe',
		description:
			'Stateless pure-compute transcription over a local PCM16 16kHz WAV track (max 30 min window, <= 10 MiB slices, zero DB or transcript writes). Cloud engines (mai, gemini) send audio slices to configured external gateways; kiwy stays on local loopback.',
		inputSchema: {
			type: 'object',
			required: ['track', 'engine'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				track: { type: 'string', enum: ['mic', 'remote'] },
				engine: { type: 'string', enum: [...COMPUTE_TRANSCRIBE_ENGINES] },
				fromMs: { type: 'number' },
				toMs: { type: 'number' },
				hotwords: { type: 'array', items: { type: 'string' } },
				language: { type: 'string' },
			},
		},
	},
	{
		name: 'get_transcript',
		description:
			'Read paginated transcript turns with current transcript revision (use revision as ifMatchRevision for put_transcript / patch_transcript).',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				offset: { type: 'integer' },
				limit: { type: 'integer' },
				track: { type: 'string', enum: ['mic', 'remote'] },
			},
		},
	},
	{
		name: 'put_transcript',
		description:
			'Atomically replace the full meeting transcript snapshot with optimistic CAS (requires ifMatchRevision and completeSnapshot=true; rejected while recording capture is active). Set allowTrackDrop=true only when intentionally dropping an existing track.',
		inputSchema: {
			type: 'object',
			required: ['ifMatchRevision', 'completeSnapshot', 'turns'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				ifMatchRevision: { type: 'integer' },
				completeSnapshot: { type: 'boolean', const: true },
				allowTrackDrop: { type: 'boolean' },
				turns: { type: 'array', items: TRANSCRIPT_TURN_JSON_SCHEMA },
			},
		},
	},
	{
		name: 'patch_transcript',
		description:
			'Apply targeted transcript patch ops (update_turn, delete_turn, insert_turn, replace_window) atomically with optional ifMatchRevision CAS (rejected while recording capture is active).',
		inputSchema: {
			type: 'object',
			required: ['ops'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				ifMatchRevision: { type: 'integer' },
				ops: { type: 'array', items: { type: 'object' } },
			},
		},
	},
	{
		name: 'get_notes',
		description:
			'Read structured post-meeting notes with notesRevision and workspaceRevision (use notesRevision as ifMatchRevision for put_notes).',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
			},
		},
	},
	{
		name: 'put_notes',
		description:
			'Atomically replace structured post-meeting notes (overview, decisions, actions, risks, chapters) with ifMatchRevision CAS, syncing workspace executiveSummary and clearing notesStale.',
		inputSchema: {
			type: 'object',
			required: ['ifMatchRevision', 'overview', 'decisions', 'actions'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				ifMatchRevision: { type: 'integer' },
				overview: { type: 'string' },
				decisions: { type: 'array', items: { type: 'string' } },
				actions: {
					type: 'array',
					items: {
						type: 'object',
						required: ['text'],
						properties: {
							id: { type: 'string' },
							text: { type: 'string' },
							owner: { type: 'string' },
							done: { type: 'boolean' },
						},
					},
				},
				risks: { type: 'array', items: { type: 'string' } },
				chapters: {
					type: 'array',
					items: {
						type: 'object',
						required: ['at', 'label'],
						properties: {
							at: { type: 'number' },
							label: { type: 'string' },
						},
					},
				},
				sourceTranscriptRevision: { type: 'integer' },
			},
		},
	},
	{
		name: 'list_meeting_docs',
		description:
			'List lightweight summaries of typed documents attached to a meeting (omits content body; filterable by kind: context | report | asr-diff | note).',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				kind: { type: 'string', enum: [...MEETING_DOC_KINDS] },
			},
		},
	},
	{
		name: 'get_meeting_doc',
		description:
			'Fetch a single typed meeting document including full Markdown content and revision.',
		inputSchema: {
			type: 'object',
			required: ['slug'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				slug: { type: 'string' },
			},
		},
	},
	{
		name: 'put_meeting_doc',
		description:
			'Idempotently create or update a typed meeting document by slug (kind: context | report | asr-diff | note; <= 128 KiB per doc, <= 512 KiB per meeting; supports optional ifMatchRevision CAS). Use kind="context" for prep briefs and kind="report" for external verified deep reports.',
		inputSchema: {
			type: 'object',
			required: ['slug', 'kind', 'content'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				slug: { type: 'string' },
				kind: { type: 'string', enum: [...MEETING_DOC_KINDS] },
				title: { type: 'string' },
				content: { type: 'string' },
				source: { type: 'string' },
				sortOrder: { type: 'integer' },
				sourceTranscriptRevision: { type: 'integer' },
				ifMatchRevision: { type: 'integer' },
			},
		},
	},
	{
		name: 'delete_meeting_doc',
		description:
			'Delete a typed meeting document by slug with required ifMatchRevision CAS (creates a sync tombstone to prevent resurrection).',
		inputSchema: {
			type: 'object',
			required: ['slug', 'ifMatchRevision'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				slug: { type: 'string' },
				ifMatchRevision: { type: 'integer' },
			},
		},
	},
]

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
	{
		uri: 'roso://guide.md',
		name: 'Rosō MCP Usage Guide',
		description:
			'External agent workflows, CAS rules, REST/MCP/CLI parity, and troubleshooting guide',
		mimeType: 'text/markdown',
	},
	{
		uri: 'roso://glossary.md',
		name: 'Personal Glossary',
		description: 'Workspace global vocabulary and hotwords Markdown file',
		mimeType: 'text/markdown',
	},
]

export const MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplateDefinition[] = [
	{
		uriTemplate: 'roso://meetings/{id}/context.md',
		name: 'Meeting Context Markdown',
		description: 'Pre-meeting agenda, metadata, annotations, and context documents',
		mimeType: 'text/markdown',
	},
	{
		uriTemplate: 'roso://meetings/{id}/notes.md',
		name: 'Meeting Notes Markdown',
		description: 'Post-meeting summary, decisions, actions, risks, and chapters',
		mimeType: 'text/markdown',
	},
	{
		uriTemplate: 'roso://meetings/{id}/workspace.md',
		name: 'Meeting Workspace Markdown',
		description: 'Live timeline workspace Markdown view',
		mimeType: 'text/markdown',
	},
	{
		uriTemplate: 'roso://meetings/{id}/transcript.md',
		name: 'Meeting Transcript Markdown',
		description: 'Meeting transcript Markdown (capped at 500 turns / 256 KiB)',
		mimeType: 'text/markdown',
	},
	{
		uriTemplate: 'roso://meetings/{id}/docs/{slug}.md',
		name: 'Meeting Document Markdown',
		description: 'Typed meeting document (context, report, asr-diff, note) by slug',
		mimeType: 'text/markdown',
	},
]

function buildQuery(entries: Record<string, string | number | undefined>): string {
	const params = new URLSearchParams()
	for (const [k, v] of Object.entries(entries)) {
		if (v !== undefined && v !== '') params.set(k, String(v))
	}
	const qs = params.toString()
	return qs ? `?${qs}` : ''
}

export class RosoMcpServer {
	private readonly client: McpDaemonClient

	constructor(client: McpDaemonClient) {
		this.client = client
	}

	async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
		if (req.id === undefined) {
			return null
		}
		const id = req.id
		try {
			const result = await this.dispatch(req.method, req.params)
			return { jsonrpc: '2.0', id, result }
		} catch (err) {
			const code = err instanceof McpProtocolError ? err.rpcCode : -32603
			const message = err instanceof Error ? err.message : 'Internal MCP error'
			return { jsonrpc: '2.0', id, error: { code, message } }
		}
	}

	private async resolveMeetingId(args: {
		meetingId?: string
		externalKey?: string
	}): Promise<string> {
		const mid = args.meetingId?.trim()
		if (mid) return mid
		const key = args.externalKey?.trim()
		if (!key) {
			throw new McpProtocolError(-32602, 'Either meetingId or externalKey is required')
		}
		const qs = buildQuery({ key })
		const res = await this.client.request<{ meeting: { id: string } }>(
			'GET',
			`/api/meetings/by-external-key${qs}`,
		)
		return res.meeting.id
	}

	private async resolveResourceMeetingId(rawRef: string): Promise<string> {
		const decoded = decodeURIComponent(rawRef).trim()
		if (!decoded) {
			throw new McpProtocolError(-32602, 'Empty meeting identifier in resource URI')
		}
		if (/^mtg-[a-z0-9-]+$/i.test(decoded)) return decoded
		const qs = buildQuery({ key: decoded })
		const res = await this.client.request<{ meeting: { id: string } }>(
			'GET',
			`/api/meetings/by-external-key${qs}`,
		)
		return res.meeting.id
	}

	private async dispatch(method: string, params: unknown): Promise<unknown> {
		if (method === 'initialize') {
			const requestedVersion =
				params && typeof params === 'object' && 'protocolVersion' in params
					? (params as { protocolVersion?: unknown }).protocolVersion
					: undefined
			const protocolVersion =
				typeof requestedVersion === 'string' &&
				(SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
					? requestedVersion
					: '2025-03-26'
			return {
				protocolVersion,
				capabilities: { tools: {}, resources: {} },
				serverInfo: { name: 'roso-mcp', version: webPkg.version },
				instructions: MCP_SERVER_INSTRUCTIONS,
			}
		}
		if (method === 'ping') return {}
		if (method === 'tools/list') return { tools: MCP_TOOLS }
		if (method === 'resources/list') return { resources: MCP_RESOURCES }
		if (method === 'resources/templates/list') return { resourceTemplates: MCP_RESOURCE_TEMPLATES }

		if (method === 'resources/read') {
			const parsed = z.object({ uri: z.string().min(1) }).safeParse(params)
			if (!parsed.success) {
				throw new McpProtocolError(-32602, 'resources/read requires non-empty uri')
			}
			return this.readResource(parsed.data.uri)
		}

		if (method === 'tools/call') {
			const parsed = z
				.object({
					name: z.string().min(1),
					arguments: z.record(z.string(), z.unknown()).optional(),
				})
				.safeParse(params)
			if (!parsed.success) {
				throw new McpProtocolError(-32602, 'tools/call requires valid tool name and arguments')
			}
			return this.callTool(parsed.data.name, parsed.data.arguments ?? {})
		}

		throw new McpProtocolError(-32601, `Method not found: ${method}`)
	}

	private async readResource(uri: string): Promise<{
		contents: Array<{ uri: string; mimeType: string; text: string }>
	}> {
		if (uri === 'roso://guide.md') {
			const { content: text } = truncateUtf8WithNotice(
				loadGuideMarkdown(),
				MAX_MCP_RESOURCE_BYTES,
				'\n\n> [truncated at 256 KiB]\n',
			)
			return { contents: [{ uri, mimeType: 'text/markdown', text }] }
		}

		if (uri === 'roso://glossary.md') {
			const { terms } = await this.client.request<{ terms: string[] }>('GET', '/api/glossary')
			const raw = serializeGlossaryMarkdown(terms)
			const { content: text } = truncateUtf8WithNotice(
				raw,
				MAX_MCP_RESOURCE_BYTES,
				'\n\n> [truncated at 256 KiB]\n',
			)
			return { contents: [{ uri, mimeType: 'text/markdown', text }] }
		}

		const docMatch = uri.match(/^roso:\/\/meetings\/([^/]+)\/docs\/([^/]+)\.md$/)
		if (docMatch?.[1] && docMatch[2]) {
			const meetingId = await this.resolveResourceMeetingId(docMatch[1])
			const slug = decodeURIComponent(docMatch[2])
			const { doc } = await this.client.request<{ doc: { content: string } }>(
				'GET',
				`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
			)
			const { content: text } = truncateUtf8WithNotice(
				doc.content,
				MAX_MCP_RESOURCE_BYTES,
				'\n\n> [truncated at 256 KiB]\n',
			)
			return { contents: [{ uri, mimeType: 'text/markdown', text }] }
		}

		const match = uri.match(
			/^roso:\/\/meetings\/([^/]+)\/(context\.md|notes\.md|workspace\.md|transcript\.md)$/,
		)
		if (!match?.[1] || !match[2]) {
			throw new McpProtocolError(-32602, `Unknown resource URI: ${uri}`)
		}
		const meetingId = await this.resolveResourceMeetingId(match[1])
		const { content } = await this.client.request<{ content: string }>(
			'GET',
			`/api/meetings/${encodeURIComponent(meetingId)}/markdown/${match[2]}`,
		)
		return { contents: [{ uri, mimeType: 'text/markdown', text: content }] }
	}

	private async callTool(
		name: string,
		rawArgs: Record<string, unknown>,
	): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
		try {
			const payload = await this.executeTool(name, rawArgs)
			return {
				content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
			}
		} catch (err) {
			if (err instanceof McpProtocolError) throw err
			if (err instanceof SubstrateHttpError) {
				return {
					isError: true,
					content: [{ type: 'text', text: JSON.stringify(err.toJSON(), null, 2) }],
				}
			}
			const message = err instanceof Error ? err.message : 'Tool execution error'
			return {
				isError: true,
				content: [{ type: 'text', text: message }],
			}
		}
	}

	private async executeTool(name: string, rawArgs: Record<string, unknown>): Promise<unknown> {
		const parseOrThrow = <T>(schema: z.ZodType<T>): T => {
			const parsed = schema.safeParse(rawArgs)
			if (!parsed.success) {
				throw new McpProtocolError(
					-32602,
					`Invalid arguments for '${name}': ${parsed.error.issues.map((i) => i.message).join('; ')}`,
				)
			}
			return parsed.data
		}

		switch (name) {
			case 'upsert_meeting': {
				const args = parseOrThrow(UpsertMeetingArgs)
				return this.client.request('PUT', '/api/meetings/upsert', args)
			}
			case 'update_meeting': {
				const args = parseOrThrow(UpdateMeetingArgs)
				const id = await this.resolveMeetingId(args)
				const { meetingId: _mid, externalKey: _ek, ...patch } = args
				return this.client.request('PATCH', `/api/meetings/${encodeURIComponent(id)}`, patch)
			}
			case 'list_tags': {
				return this.client.request('GET', '/api/tags')
			}
			case 'create_tag': {
				const args = parseOrThrow(CreateTagArgs)
				return this.client.request('POST', '/api/tags', args)
			}
			case 'update_tag': {
				const args = parseOrThrow(UpdateTagArgs)
				const { tagId, ...patch } = args
				return this.client.request('PATCH', `/api/tags/${encodeURIComponent(tagId)}`, patch)
			}
			case 'delete_tag': {
				const args = parseOrThrow(DeleteTagArgs)
				return this.client.request('DELETE', `/api/tags/${encodeURIComponent(args.tagId)}`)
			}
			case 'list_series': {
				return this.client.request('GET', '/api/series')
			}
			case 'create_series': {
				const args = parseOrThrow(CreateSeriesArgs)
				return this.client.request('POST', '/api/series', args)
			}
			case 'update_series': {
				const args = parseOrThrow(UpdateSeriesArgs)
				const { seriesId, ...patch } = args
				return this.client.request('PATCH', `/api/series/${encodeURIComponent(seriesId)}`, patch)
			}
			case 'delete_series': {
				const args = parseOrThrow(DeleteSeriesArgs)
				return this.client.request('DELETE', `/api/series/${encodeURIComponent(args.seriesId)}`)
			}
			case 'merge_series': {
				const args = parseOrThrow(MergeSeriesArgs)
				return this.client.request(
					'POST',
					`/api/series/${encodeURIComponent(args.sourceSeriesId)}/merge`,
					{ targetSeriesId: args.targetSeriesId },
				)
			}
			case 'list_people': {
				const args = parseOrThrow(ListPeopleArgs)
				const qs = buildQuery({ q: args.query })
				return this.client.request('GET', `/api/people${qs}`)
			}
			case 'upsert_person': {
				const args = parseOrThrow(UpsertPersonArgs)
				return this.client.request('POST', '/api/people', args)
			}
			case 'update_person': {
				const args = parseOrThrow(UpdatePersonArgs)
				const { personId, ...patch } = args
				return this.client.request('PATCH', `/api/people/${encodeURIComponent(personId)}`, patch)
			}
			case 'delete_person': {
				const args = parseOrThrow(DeletePersonArgs)
				return this.client.request('DELETE', `/api/people/${encodeURIComponent(args.personId)}`)
			}
			case 'list_upcoming_meetings': {
				const args = parseOrThrow(ListUpcomingMeetingsArgs)
				const qs = buildQuery({
					status: 'pre',
					sort: 'scheduled',
					scheduledFrom: args.from,
					scheduledTo: args.to,
					limit: args.limit ?? 50,
				})
				return this.client.request('GET', `/api/meetings${qs}`)
			}
			case 'update_glossary': {
				const args = parseOrThrow(UpdateGlossaryArgs)
				if (args.action === 'add') {
					return this.client.request('POST', '/api/glossary/terms', {
						terms: args.terms ?? [],
					})
				}
				return this.client.request('GET', '/api/glossary')
			}
			case 'list_meetings': {
				const args = parseOrThrow(ListMeetingsArgs)
				const qs = buildQuery({
					q: args.q,
					status: args.status,
					series: args.seriesId,
					tag: args.tagId,
					scheduledFrom: args.scheduledFrom,
					scheduledTo: args.scheduledTo,
					createdFrom: args.createdFrom,
					createdTo: args.createdTo,
					updatedSince: args.updatedSince,
					cursor: args.cursor,
					sort: args.sort,
					limit: args.limit ?? 50,
					offset: args.offset,
				})
				return this.client.request('GET', `/api/meetings${qs}`)
			}
			case 'search_meetings': {
				const args = parseOrThrow(SearchMeetingsArgs)
				const qs = buildQuery({
					q: args.query,
					scope: args.scope,
					limit: args.limit ?? 20,
				})
				return this.client.request('GET', `/api/search${qs}`)
			}
			case 'get_meeting': {
				const args = parseOrThrow(GetMeetingArgs)
				const id = await this.resolveMeetingId(args)
				const include = args.include?.length
					? args.include.join(',')
					: 'meta,context,notes,actions,entities'
				const qs = buildQuery({
					include,
					transcriptOffset: args.transcriptOffset,
					transcriptLimit: args.transcriptLimit ?? 100,
				})
				return this.client.request('GET', `/api/meetings/${encodeURIComponent(id)}${qs}`)
			}
			case 'list_actions': {
				const args = parseOrThrow(ListActionsArgs)
				const qs = buildQuery({
					status: args.status ?? 'open',
					owner: args.owner,
					seriesId: args.seriesId,
					updatedSince: args.updatedSince,
					limit: args.limit ?? 100,
				})
				return this.client.request('GET', `/api/actions${qs}`)
			}
			case 'set_action_status': {
				const args = parseOrThrow(SetActionStatusArgs)
				const id = await this.resolveMeetingId(args)
				return this.client.request(
					'PATCH',
					`/api/meetings/${encodeURIComponent(id)}/actions/${encodeURIComponent(args.actionId)}`,
					{
						...(args.done !== undefined ? { done: args.done } : {}),
						...(args.dismissed !== undefined ? { dismissed: args.dismissed } : {}),
					},
				)
			}
			case 'batch_set_actions_status': {
				const args = parseOrThrow(BatchSetActionsStatusArgs)
				const id = await this.resolveMeetingId(args)
				return this.client.request('PATCH', `/api/meetings/${encodeURIComponent(id)}/actions`, {
					...(args.done !== undefined ? { done: args.done } : {}),
					...(args.dismissed !== undefined ? { dismissed: args.dismissed } : {}),
					...(args.actionIds !== undefined ? { actionIds: args.actionIds } : {}),
					...(args.onlyOpen !== undefined ? { onlyOpen: args.onlyOpen } : {}),
				})
			}
			case 'patch_meeting_metadata': {
				const args = parseOrThrow(PatchMeetingMetadataArgs)
				const id = await this.resolveMeetingId(args)
				return this.client.request('PATCH', `/api/meetings/${encodeURIComponent(id)}`, {
					metadata: args.patch,
					...(args.ifMatchRevision !== undefined ? { ifMatchRevision: args.ifMatchRevision } : {}),
				})
			}
			case 'get_meeting_audio': {
				const args = parseOrThrow(GetMeetingAudioArgs)
				const id = await this.resolveMeetingId(args)
				return this.client.request('GET', `/api/meetings/${encodeURIComponent(id)}/audio`)
			}
			case 'compute_transcribe': {
				const args = parseOrThrow(ComputeTranscribeArgs)
				const id = await this.resolveMeetingId(args)
				const { meetingId: _mid, externalKey: _ek, ...body } = args
				return this.client.request(
					'POST',
					`/api/meetings/${encodeURIComponent(id)}/compute/transcribe`,
					body,
				)
			}
			case 'get_transcript': {
				const args = parseOrThrow(GetTranscriptArgs)
				const id = await this.resolveMeetingId(args)
				const qs = buildQuery({
					offset: args.offset,
					limit: args.limit,
					track: args.track,
				})
				return this.client.request('GET', `/api/meetings/${encodeURIComponent(id)}/transcript${qs}`)
			}
			case 'put_transcript': {
				const args = parseOrThrow(PutTranscriptArgs)
				const id = await this.resolveMeetingId(args)
				const { meetingId: _mid, externalKey: _ek, ...body } = args
				return this.client.request(
					'PUT',
					`/api/meetings/${encodeURIComponent(id)}/transcript`,
					body,
				)
			}
			case 'patch_transcript': {
				const args = parseOrThrow(PatchTranscriptArgs)
				const id = await this.resolveMeetingId(args)
				const { meetingId: _mid, externalKey: _ek, ...body } = args
				return this.client.request(
					'PATCH',
					`/api/meetings/${encodeURIComponent(id)}/transcript`,
					body,
				)
			}
			case 'get_notes': {
				const args = parseOrThrow(GetNotesArgs)
				const id = await this.resolveMeetingId(args)
				return this.client.request('GET', `/api/meetings/${encodeURIComponent(id)}/notes`)
			}
			case 'put_notes': {
				const args = parseOrThrow(PutNotesArgs)
				const id = await this.resolveMeetingId(args)
				const { meetingId: _mid, externalKey: _ek, ...body } = args
				return this.client.request('PUT', `/api/meetings/${encodeURIComponent(id)}/notes`, body)
			}
			case 'list_meeting_docs': {
				const args = parseOrThrow(ListMeetingDocsArgs)
				const id = await this.resolveMeetingId(args)
				const qs = buildQuery({ kind: args.kind })
				return this.client.request('GET', `/api/meetings/${encodeURIComponent(id)}/documents${qs}`)
			}
			case 'get_meeting_doc': {
				const args = parseOrThrow(GetMeetingDocArgs)
				const id = await this.resolveMeetingId(args)
				return this.client.request(
					'GET',
					`/api/meetings/${encodeURIComponent(id)}/documents/${encodeURIComponent(args.slug)}`,
				)
			}
			case 'put_meeting_doc': {
				const args = parseOrThrow(PutMeetingDocArgs)
				const id = await this.resolveMeetingId(args)
				const { meetingId: _mid, externalKey: _ek, slug, ...body } = args
				return this.client.request(
					'PUT',
					`/api/meetings/${encodeURIComponent(id)}/documents/${encodeURIComponent(slug)}`,
					body,
				)
			}
			case 'delete_meeting_doc': {
				const args = parseOrThrow(DeleteMeetingDocArgs)
				const id = await this.resolveMeetingId(args)
				const qs = buildQuery({ ifMatchRevision: args.ifMatchRevision })
				return this.client.request(
					'DELETE',
					`/api/meetings/${encodeURIComponent(id)}/documents/${encodeURIComponent(args.slug)}${qs}`,
				)
			}
			default:
				throw new McpProtocolError(-32601, `Unknown tool: ${name}`)
		}
	}
}
