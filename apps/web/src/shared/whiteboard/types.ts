import { z } from 'zod'

export const WHITEBOARD_VIEWER_ID = 'meeting-whiteboard-v1' as const
export const WHITEBOARD_SCHEMA_VERSION = 1 as const
export const WHITEBOARD_ENGINE_VERSION = '1.1.0' as const

export const SPEAKER_IDENTITY_KINDS = [
	'confirmed',
	'candidate',
	'unknown_track',
	'overlap',
	'mentioned_only',
] as const
export type WhiteboardSpeakerIdentityKind = (typeof SPEAKER_IDENTITY_KINDS)[number]

export const VIEWPOINT_STANCES = [
	'support',
	'oppose',
	'question',
	'proposal',
	'constraint',
	'fact',
] as const
export type WhiteboardViewpointStance = (typeof VIEWPOINT_STANCES)[number]

export const LOGIC_PATTERNS = [
	'causal_flow',
	'option_tradeoff',
	'timeline',
	'debate_clash',
] as const
export type WhiteboardLogicPattern = (typeof LOGIC_PATTERNS)[number]

export const LOGIC_NODE_KINDS = ['concept', 'option', 'decision', 'risk', 'milestone'] as const
export type WhiteboardLogicNodeKind = (typeof LOGIC_NODE_KINDS)[number]

export const LOGIC_EDGE_RELATIONS = [
	'causes',
	'blocks',
	'supports',
	'contrasts',
	'leads_to',
] as const
export type WhiteboardLogicEdgeRelation = (typeof LOGIC_EDGE_RELATIONS)[number]

export const TOPIC_STATUSES = ['decided', 'disputed', 'open', 'info'] as const
export type WhiteboardTopicStatus = (typeof TOPIC_STATUSES)[number]

export const EVIDENCE_SOURCE_KINDS = ['turn', 'note', 'action', 'annotation', 'inference'] as const
export type WhiteboardEvidenceSourceKind = (typeof EVIDENCE_SOURCE_KINDS)[number]

export const WhiteboardColorTokenSchema = z.enum(['blue', 'green', 'yellow', 'pink', 'ink'])
export type WhiteboardColorToken = z.infer<typeof WhiteboardColorTokenSchema>

export const WhiteboardSpeakerIdentitySchema = z.object({
	speakerKey: z.string().min(1).max(200),
	displayName: z.string().min(1).max(120),
	track: z.enum(['mic', 'remote', 'unknown']),
	rawSpeaker: z.string().max(120),
	identityKind: z.enum(SPEAKER_IDENTITY_KINDS),
	colorToken: WhiteboardColorTokenSchema,
	turnCount: z.number().int().min(0),
	durationMs: z.number().min(0),
})
export type WhiteboardSpeakerIdentity = z.infer<typeof WhiteboardSpeakerIdentitySchema>

export const WhiteboardEvidenceRefSchema = z.object({
	sourceKind: z.enum(EVIDENCE_SOURCE_KINDS),
	meetingId: z.string().min(1).max(120),
	turnId: z.string().min(1).max(120).optional(),
	track: z.enum(['mic', 'remote']).optional(),
	startMs: z.number().min(0).optional(),
	at: z.string().max(32).optional(),
	quoteExcerpt: z.string().max(240),
})
export type WhiteboardEvidenceRef = z.infer<typeof WhiteboardEvidenceRefSchema>

export const WhiteboardViewpointSchema = z.object({
	id: z.string().min(1).max(80),
	speakerKey: z.string().min(1).max(200),
	stance: z.enum(VIEWPOINT_STANCES),
	claim: z.string().min(1).max(400),
	evidenceRefs: z.array(WhiteboardEvidenceRefSchema).max(6),
	hasConflictSignal: z.boolean().optional(),
})
export type WhiteboardViewpoint = z.infer<typeof WhiteboardViewpointSchema>

export const WhiteboardLogicNodeSchema = z.object({
	id: z.string().min(1).max(80),
	label: z.string().min(1).max(120),
	kind: z.enum(LOGIC_NODE_KINDS),
	speakerKeys: z.array(z.string().min(1).max(200)).max(8).optional(),
	evidenceRefs: z.array(WhiteboardEvidenceRefSchema).max(4).optional(),
})
export type WhiteboardLogicNode = z.infer<typeof WhiteboardLogicNodeSchema>

export const WhiteboardLogicEdgeSchema = z.object({
	id: z.string().min(1).max(80),
	from: z.string().min(1).max(80),
	to: z.string().min(1).max(80),
	relation: z.enum(LOGIC_EDGE_RELATIONS),
	label: z.string().max(48).optional(),
})
export type WhiteboardLogicEdge = z.infer<typeof WhiteboardLogicEdgeSchema>

export const WhiteboardTopicSummaryCardSchema = z.object({
	headline: z.string().min(1).max(180),
	conclusion: z.string().min(1).max(400),
	metrics: z
		.array(
			z.object({
				label: z.string().min(1).max(60),
				value: z.string().min(1).max(40),
				unit: z.string().max(24).optional(),
			}),
		)
		.max(6)
		.default([]),
	comparisons: z
		.array(
			z.object({
				option: z.string().min(1).max(80),
				pros: z.string().max(160),
				cons: z.string().max(160),
				verdict: z.string().max(60).optional(),
			}),
		)
		.max(6)
		.default([]),
	risks: z.array(z.string().min(1).max(200)).max(6).default([]),
	openQuestions: z.array(z.string().min(1).max(200)).max(6).default([]),
})
export type WhiteboardTopicSummaryCard = z.infer<typeof WhiteboardTopicSummaryCardSchema>

export const WhiteboardTopicSchema = z.object({
	id: z.string().min(1).max(80),
	slug: z.string().min(1).max(80),
	title: z.string().min(1).max(120),
	status: z.enum(TOPIC_STATUSES),
	pattern: z.enum(LOGIC_PATTERNS),
	viewpoints: z.array(WhiteboardViewpointSchema).max(16),
	logicNodes: z.array(WhiteboardLogicNodeSchema).max(12),
	logicEdges: z.array(WhiteboardLogicEdgeSchema).max(24),
	summaryCard: WhiteboardTopicSummaryCardSchema,
})
export type WhiteboardTopic = z.infer<typeof WhiteboardTopicSchema>

export const MeetingSemanticGraphSchema = z.object({
	meetingId: z.string().min(1).max(120),
	title: z.string().min(1).max(200),
	scene: z.string().min(1).max(60),
	createdAt: z.string().min(1).max(64),
	participants: z.array(WhiteboardSpeakerIdentitySchema).max(40),
	topics: z.array(WhiteboardTopicSchema).max(8),
	crossLinks: z
		.array(
			z.object({
				id: z.string().min(1).max(80),
				fromTopicId: z.string().min(1).max(80),
				toTopicId: z.string().min(1).max(80),
				label: z.string().min(1).max(80),
			}),
		)
		.max(16)
		.default([]),
	executiveSummary: z
		.object({
			headline: z.string().min(1).max(200),
			takeaways: z.array(z.string().min(1).max(240)).max(8),
			openIssues: z.array(z.string().min(1).max(240)).max(8),
		})
		.optional(),
	actionsSnapshot: z
		.array(
			z.object({
				id: z.string().min(1).max(120),
				text: z.string().min(1).max(320),
				owner: z.string().max(120).optional(),
				done: z.boolean(),
			}),
		)
		.max(40)
		.default([]),
})
export type MeetingSemanticGraph = z.infer<typeof MeetingSemanticGraphSchema>

export const WhiteboardPointSchema = z.object({
	x: z.number().finite(),
	y: z.number().finite(),
})
export type WhiteboardPoint = z.infer<typeof WhiteboardPointSchema>

export const WhiteboardActionEntrySchema = z.object({
	id: z.string().min(1).max(120),
	text: z.string().min(1).max(320),
	owner: z.string().max(120).optional(),
	done: z.boolean(),
})

export const WhiteboardShapeSchema = z.object({
	id: z.string().min(1).max(120),
	type: z.enum(['frame', 'note', 'rectangle', 'ellipse', 'text', 'summary-card', 'actions']),
	x: z.number().finite(),
	y: z.number().finite(),
	w: z.number().finite().positive(),
	h: z.number().finite().positive(),
	color: WhiteboardColorTokenSchema,
	frameId: z.string().min(1).max(120).optional(),
	topicId: z.string().min(1).max(80).optional(),
	speakerKeys: z.array(z.string().min(1).max(200)).optional(),
	title: z.string().max(200).optional(),
	label: z.string().max(120).optional(),
	text: z.string().max(800).optional(),
	fullText: z.string().max(1600).optional(),
	hasOverflow: z.boolean().optional(),
	stance: z.enum(VIEWPOINT_STANCES).optional(),
	nodeKind: z.enum(LOGIC_NODE_KINDS).optional(),
	fontSize: z.number().positive().optional(),
	fontWeight: z.number().int().positive().optional(),
	evidenceRefs: z.array(WhiteboardEvidenceRefSchema).optional(),
	summaryData: WhiteboardTopicSummaryCardSchema.optional(),
	summaryStatus: z.enum(TOPIC_STATUSES).optional(),
	summaryOverflow: z.boolean().optional(),
	executiveData: z
		.object({
			headline: z.string(),
			takeaways: z.array(z.string()),
			openIssues: z.array(z.string()),
		})
		.optional(),
	items: z.array(WhiteboardActionEntrySchema).optional(),
	itemsOverflowCount: z.number().int().min(0).optional(),
})
export type WhiteboardShape = z.infer<typeof WhiteboardShapeSchema>

export const WhiteboardConnectorSchema = z.object({
	id: z.string().min(1).max(120),
	type: z.literal('connector'),
	from: z.string().min(1).max(120),
	to: z.string().min(1).max(120),
	color: WhiteboardColorTokenSchema,
	relation: z.enum(LOGIC_EDGE_RELATIONS).optional(),
	label: z.string().max(80).optional(),
	dashed: z.boolean().optional(),
	orderBadge: z.number().int().positive().optional(),
	topicId: z.string().min(1).max(80).optional(),
	speakerKeys: z.array(z.string().min(1).max(200)).optional(),
	points: z.array(WhiteboardPointSchema).min(2),
})
export type WhiteboardConnector = z.infer<typeof WhiteboardConnectorSchema>

export const WhiteboardBoardSchema = z.object({
	revision: z.number().int().min(1),
	shapes: z.array(WhiteboardShapeSchema),
	connectors: z.array(WhiteboardConnectorSchema),
})
export type WhiteboardBoard = z.infer<typeof WhiteboardBoardSchema>

export const WhiteboardCoverageSchema = z.object({
	mode: z.enum(['full', 'truncated', 'notes_only']),
	includedTurns: z.number().int().min(0),
	totalTurns: z.number().int().min(0),
	notesStale: z.boolean(),
})
export type WhiteboardCoverage = z.infer<typeof WhiteboardCoverageSchema>

export const WhiteboardSemanticMapEntrySchema = z.object({
	kind: z.enum(['topic_frame', 'viewpoint', 'logic_node', 'logic_edge', 'summary_card', 'actions']),
	semanticId: z.string().min(1).max(120),
	topicId: z.string().min(1).max(80).optional(),
	speakerKeys: z.array(z.string().min(1).max(200)).optional(),
})

export const WhiteboardArtifactSchema = z.object({
	schemaVersion: z.literal(WHITEBOARD_SCHEMA_VERSION),
	viewerId: z.literal(WHITEBOARD_VIEWER_ID),
	engineVersion: z.string().min(1),
	runId: z.string().min(1).max(120),
	parentRunId: z.string().min(1).max(120).optional(),
	revision: z.number().int().min(1),
	meetingId: z.string().min(1).max(120),
	inputFingerprint: z.string().min(1).max(128),
	generatedAt: z.string().min(1).max(64),
	coverage: WhiteboardCoverageSchema,
	semanticGraph: MeetingSemanticGraphSchema,
	shapeToSemanticMap: z.record(z.string(), WhiteboardSemanticMapEntrySchema),
	userOverrides: z.record(z.string(), z.unknown()).default({}),
	board: WhiteboardBoardSchema,
})
export type WhiteboardArtifact = z.infer<typeof WhiteboardArtifactSchema>
