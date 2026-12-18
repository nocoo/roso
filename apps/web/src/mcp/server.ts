import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import webPkg from '../../package.json' with { type: 'json' }
import {
	MAX_CONTEXT_WRITE_BYTES,
	MAX_GLOSSARY_ADD_BATCH,
	MAX_MCP_RESOURCE_BYTES,
	truncateUtf8WithNotice,
} from '../shared/contextSections.ts'
import {
	CANDY_AVATAR_TONES,
	type CandyAvatarTone,
	MEETING_ATTENDANCES,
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
	'Rosō local meeting substrate (Daemon-embedded Streamable HTTP MCP, loopback-only, zero secrets exposed).',
	'People directory & avatars: call list_people / upsert_person / update_person / delete_person to maintain a unified attendee directory; inject avatars via avatar (https/http/data:image/*) or avatarBase64 + avatarMimeType (stored locally and reused automatically across meetings). Missing avatars get deterministic candy-colored fallbacks.',
	'Labels (Tags) + Series taxonomy (prevent series sprawl): call list_tags and list_series first. Use Labels/Tags (list_tags, create_tag, update_tag, delete_tag) for cross-cutting facets like "One-One", "SOX", "Teams", "OPG", "Scrum", "AI Native", "AI学习", and keep Series (list_series, create_series, update_series, delete_series, merge_series) concise & cadence-focused (e.g. "EM Weekly" + tags ["SOX","Teams"]; "Ronnie\'s One One" + tag ["One-One"]). Never create catch-all pseudo-tag series or one-off series per title; pass tagNames/tagIds and seriesId/seriesName on upsert_meeting or update_meeting.',
	'Pre-meeting sync & updates: call upsert_meeting (by externalKey) or update_meeting (by meetingId or externalKey) with UTC ISO timestamps (multi-day supported), scene ("技术评审"|"1v1"|"周会"|"客户交流"|"医疗问诊"|"家庭讨论"|"讲座"|"学习课程"), attendance ("attending"|"tentative"|"declined"), and structured attendees ({ personId?, name, avatar?, avatarBase64?, avatarMimeType?, title?, background?, email? } — never legacy role; attendees auto-deduplicate against the people directory); use append_meeting_context with mode="upsert_section" and a stable sectionId; use update_glossary(action="add") to seed acronyms.',
	'Post-meeting archive & tasks: poll list_meetings(status="completed", updatedSince, cursor) and gate exports strictly on status==="completed" && !lifecycle.finalizing && lifecycle.notesReady; skip meetings already stamped in metadata; call get_meeting (omits full transcript by default), set_action_status, and patch_meeting_metadata (never store tokens/secrets in metadata).',
	'Read resource roso://guide.md for the complete tool table, RSVP mapping, resource URIs, and troubleshooting guide.',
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

const AppendMeetingContextArgs = MeetingTargetSchema.and(
	z.object({
		content: z
			.string()
			.min(1)
			.max(MAX_CONTEXT_WRITE_BYTES * 2),
		sectionId: z.string().max(120).optional(),
		title: z.string().max(200).optional(),
		mode: z.enum(['upsert_section', 'append', 'replace']).optional(),
	}),
)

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
	status: z.enum(['pre', 'live', 'paused', 'completed']).optional(),
	seriesId: z.string().max(120).optional(),
	tagId: z.string().max(120).optional(),
	updatedSince: z.string().max(64).optional(),
	cursor: z.string().max(200).optional(),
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
	status: z.enum(['open', 'done', 'all']).optional(),
	owner: z.string().max(120).optional(),
	seriesId: z.string().max(120).optional(),
	updatedSince: z.string().max(64).optional(),
	limit: z.number().int().min(1).max(500).optional(),
})

const SetActionStatusArgs = z.object({
	meetingId: z.string().trim().min(1),
	actionId: z.string().trim().min(1),
	done: z.boolean(),
})

const PatchMeetingMetadataArgs = MeetingTargetSchema.and(
	z.object({
		patch: z.record(z.string(), z.unknown()),
	}),
)

export const MCP_TOOLS: readonly McpToolDefinition[] = [
	{
		name: 'upsert_meeting',
		description:
			'Idempotently create or update a pre-meeting schedule entry by externalKey (including attendance and structured attendees). Locked meetings still update attendance and shallow-merge metadata.',
		inputSchema: {
			type: 'object',
			required: ['externalKey'],
			properties: {
				externalKey: { type: 'string' },
				title: { type: 'string' },
				scene: { type: 'string' },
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
				attendees: {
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
				},
				metadata: { type: 'object' },
			},
		},
	},
	{
		name: 'update_meeting',
		description:
			'Modify an existing meeting by meetingId or externalKey (title, schedule, seriesId, attendance, structured attendees, agenda, description, scene, mode, tags, metadata).',
		inputSchema: {
			type: 'object',
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				title: { type: 'string' },
				scene: { type: 'string' },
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
				attendees: {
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
				},
				metadata: { type: 'object' },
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
		name: 'append_meeting_context',
		description:
			'Write or idempotently update a managed section in meeting context.md (<= 32 KiB per write) and refresh search index.',
		inputSchema: {
			type: 'object',
			required: ['content'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				content: { type: 'string' },
				sectionId: { type: 'string' },
				title: { type: 'string' },
				mode: { type: 'string', enum: ['upsert_section', 'append', 'replace'] },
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
			'List meetings with lifecycle readiness flags (including notesReady) and stable incremental cursor pagination.',
		inputSchema: {
			type: 'object',
			properties: {
				status: { type: 'string', enum: ['pre', 'live', 'paused', 'completed'] },
				seriesId: { type: 'string' },
				tagId: { type: 'string' },
				updatedSince: { type: 'string' },
				cursor: { type: 'string' },
				limit: { type: 'integer' },
				offset: { type: 'integer' },
			},
		},
	},
	{
		name: 'search_meetings',
		description:
			'Full-text Trigram search across meeting titles, metadata, context sections, notes, and transcripts.',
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
				status: { type: 'string', enum: ['open', 'done', 'all'] },
				owner: { type: 'string' },
				seriesId: { type: 'string' },
				updatedSince: { type: 'string' },
				limit: { type: 'integer' },
			},
		},
	},
	{
		name: 'set_action_status',
		description: 'Idempotently set done=true/false for an action item inside a meeting.',
		inputSchema: {
			type: 'object',
			required: ['meetingId', 'actionId', 'done'],
			properties: {
				meetingId: { type: 'string' },
				actionId: { type: 'string' },
				done: { type: 'boolean' },
			},
		},
	},
	{
		name: 'patch_meeting_metadata',
		description:
			'Shallow-merge metadata keys onto a meeting (null deletes key, <= 64 KiB total UTF-8).',
		inputSchema: {
			type: 'object',
			required: ['patch'],
			properties: {
				meetingId: { type: 'string' },
				externalKey: { type: 'string' },
				patch: { type: 'object' },
			},
		},
	},
]

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
	{
		uri: 'roso://guide.md',
		name: 'Rosō MCP Usage Guide',
		description: 'External agent workflows, idempotency rules, and troubleshooting guide',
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
		description: 'Pre-meeting agenda, metadata, annotations, and external injected sections',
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
]

function targetRef(args: { meetingId?: string; externalKey?: string }): string {
	return encodeURIComponent((args.meetingId || args.externalKey || '').trim())
}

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

		const match = uri.match(
			/^roso:\/\/meetings\/([^/]+)\/(context\.md|notes\.md|workspace\.md|transcript\.md)$/,
		)
		if (!match?.[1] || !match[2]) {
			throw new McpProtocolError(-32602, `Unknown resource URI: ${uri}`)
		}
		const target = encodeURIComponent(decodeURIComponent(match[1]))
		const { content } = await this.client.request<{ content: string }>(
			'GET',
			`/api/meetings/${target}/markdown/${match[2]}`,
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
				const { meetingId: _mid, externalKey: _ek, ...patch } = args
				return this.client.request('PATCH', `/api/meetings/${targetRef(args)}`, patch)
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
			case 'append_meeting_context': {
				const args = parseOrThrow(AppendMeetingContextArgs)
				return this.client.request('PATCH', `/api/meetings/${targetRef(args)}`, {
					context: {
						content: args.content,
						mode: args.mode ?? 'upsert_section',
						...(args.sectionId ? { sectionId: args.sectionId } : {}),
						...(args.title ? { title: args.title } : {}),
					},
				})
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
					status: args.status,
					series: args.seriesId,
					tag: args.tagId,
					updatedSince: args.updatedSince,
					cursor: args.cursor,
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
				const include = args.include?.length
					? args.include.join(',')
					: 'meta,context,notes,actions,entities'
				const qs = buildQuery({
					include,
					transcriptOffset: args.transcriptOffset,
					transcriptLimit: args.transcriptLimit ?? 100,
				})
				return this.client.request('GET', `/api/meetings/${targetRef(args)}${qs}`)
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
				return this.client.request(
					'PATCH',
					`/api/meetings/${encodeURIComponent(args.meetingId)}/actions/${encodeURIComponent(args.actionId)}`,
					{ done: args.done },
				)
			}
			case 'patch_meeting_metadata': {
				const args = parseOrThrow(PatchMeetingMetadataArgs)
				return this.client.request('PATCH', `/api/meetings/${targetRef(args)}`, {
					metadata: args.patch,
				})
			}
			default:
				throw new McpProtocolError(-32601, `Unknown tool: ${name}`)
		}
	}
}
