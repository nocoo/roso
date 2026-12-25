import { z } from 'zod'
import {
	COMPUTE_TRANSCRIBE_ENGINES,
	type ComputeTranscribeEngine,
	MEETING_DOC_KINDS,
	type MeetingDocKind,
} from './types.ts'

export class SubstrateHttpError extends Error {
	readonly status: number
	readonly code: string
	readonly currentRevision?: number
	readonly details?: unknown

	constructor(
		status: number,
		code: string,
		message: string,
		options?: { currentRevision?: number; details?: unknown },
	) {
		super(message)
		this.name = 'SubstrateHttpError'
		this.status = status
		this.code = code
		this.currentRevision = options?.currentRevision
		this.details = options?.details
	}

	toJSON(): {
		error: string
		message: string
		status: number
		currentRevision?: number
		details?: unknown
	} {
		return {
			error: this.code,
			message: this.message,
			status: this.status,
			...(this.currentRevision !== undefined ? { currentRevision: this.currentRevision } : {}),
			...(this.details !== undefined ? { details: this.details } : {}),
		}
	}
}

export const ComputeEngineSchema = z.enum(
	COMPUTE_TRANSCRIBE_ENGINES as unknown as [ComputeTranscribeEngine, ...ComputeTranscribeEngine[]],
)

export const MeetingDocKindSchema = z.enum(
	MEETING_DOC_KINDS as unknown as [MeetingDocKind, ...MeetingDocKind[]],
)

export const ComputeTranscribeRequestSchema = z
	.object({
		track: z.enum(['mic', 'remote']),
		engine: ComputeEngineSchema,
		fromMs: z.number().finite().min(0).optional(),
		toMs: z.number().finite().min(0).optional(),
		hotwords: z.array(z.string().max(120)).max(10_000).optional(),
		language: z.string().trim().min(1).max(32).optional(),
	})
	.strict()

const TurnParalinguisticsSchema = z.object({
	emotion: z.enum(['calm', 'angry', 'happy', 'anxious']),
	emotionLabel: z.string().max(64),
	emotionConfidence: z.number().min(0).max(1),
	conflictScore: z.number().min(0).max(1),
	hesitationScore: z.number().min(0).max(1).optional(),
	urgencyScore: z.number().min(0).max(1).optional(),
	language: z.string().max(32).optional(),
	languageConfidence: z.number().min(0).max(1).optional(),
	latencyMs: z.number().finite().min(0).optional(),
	model: z.string().max(120).optional(),
})

export const TranscriptTurnInputSchema = z.object({
	id: z.string().trim().min(1).max(120),
	at: z.string().max(32).optional(),
	track: z.enum(['mic', 'remote']),
	speaker: z.string().trim().min(1).max(120),
	text: z.string().trim().min(1),
	translation: z.string().optional(),
	startMs: z.number().finite().min(0),
	endMs: z.number().finite().min(0),
	final: z.boolean().optional(),
	refined: z.boolean().optional(),
	overlap: z.boolean().optional(),
	paralinguistics: TurnParalinguisticsSchema.optional(),
})

export const PutTranscriptRequestSchema = z
	.object({
		ifMatchRevision: z.number().int().min(0),
		completeSnapshot: z.literal(true),
		allowTrackDrop: z.boolean().optional(),
		turns: z.array(TranscriptTurnInputSchema),
	})
	.strict()

export const PatchTranscriptOpSchema = z.discriminatedUnion('op', [
	z
		.object({
			op: z.literal('update_turn'),
			turnId: z.string().trim().min(1).max(120),
			patch: z
				.object({
					text: z.string().trim().min(1).optional(),
					speaker: z.string().trim().min(1).max(120).optional(),
					translation: z.string().nullable().optional(),
					startMs: z.number().finite().min(0).optional(),
					endMs: z.number().finite().min(0).optional(),
					overlap: z.boolean().optional(),
					paralinguistics: TurnParalinguisticsSchema.nullable().optional(),
				})
				.strict(),
		})
		.strict(),
	z
		.object({
			op: z.literal('delete_turn'),
			turnId: z.string().trim().min(1).max(120),
		})
		.strict(),
	z
		.object({
			op: z.literal('insert_turn'),
			turn: TranscriptTurnInputSchema,
		})
		.strict(),
	z
		.object({
			op: z.literal('replace_window'),
			track: z.enum(['mic', 'remote']),
			fromMs: z.number().finite().min(0),
			toMs: z.number().finite().min(0),
			turns: z.array(TranscriptTurnInputSchema),
		})
		.strict(),
])

export const PatchTranscriptRequestSchema = z
	.object({
		ifMatchRevision: z.number().int().min(0).optional(),
		ops: z.array(PatchTranscriptOpSchema).min(1).max(500),
	})
	.strict()

export const NotesActionInputSchema = z.object({
	id: z.string().trim().min(1).max(120).optional(),
	text: z.string().trim().min(1),
	owner: z.string().max(120).optional(),
	done: z.boolean().optional(),
	dismissed: z.boolean().optional(),
})

export const PutNotesRequestSchema = z
	.object({
		ifMatchRevision: z.number().int().min(0),
		overview: z.string(),
		decisions: z.array(z.string()),
		actions: z.array(NotesActionInputSchema),
		risks: z.array(z.string()).optional(),
		chapters: z
			.array(
				z.object({
					at: z.number().finite().min(0),
					label: z.string().trim().min(1),
				}),
			)
			.optional(),
		sourceTranscriptRevision: z.number().int().min(0).optional(),
	})
	.strict()

export const ComputeFusePhraseInputSchema = z.object({
	speaker: z.number().int().min(0).default(1),
	locale: z.string().max(32).default(''),
	startMs: z.number().finite().min(0),
	endMs: z.number().finite().min(0),
	durationMs: z.number().finite().min(0),
	text: z.string().trim().min(1),
	timed: z.boolean().default(true),
})

export const ComputeFuseTranscriptRequestSchema = z
	.object({
		track: z.enum(['mic', 'remote']),
		candidates: z
			.array(
				z.object({
					engine: ComputeEngineSchema,
					phrases: z.array(ComputeFusePhraseInputSchema).max(2000),
				}),
			)
			.min(1)
			.max(4),
		baseTurns: z.array(TranscriptTurnInputSchema).max(2000).optional(),
		locale: z.enum(['zh', 'en']).optional(),
	})
	.strict()

export const PutDocumentRequestSchema = z
	.object({
		kind: MeetingDocKindSchema,
		title: z.string().max(200).optional(),
		content: z.string(),
		source: z.string().max(120).optional(),
		sortOrder: z.number().int().optional(),
		sourceTranscriptRevision: z.number().int().min(0).optional(),
		ifMatchRevision: z.number().int().min(0).optional(),
	})
	.strict()
