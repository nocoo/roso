import { existsSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { OpenPlatformConflictError } from '../../shared/contextSections.ts'
import {
	ComputeFuseTranscriptRequestSchema,
	ComputeTranscribeRequestSchema,
	PatchTranscriptRequestSchema,
	PutDocumentRequestSchema,
	PutNotesRequestSchema,
	PutTranscriptRequestSchema,
} from '../../shared/substrateContract.ts'
import type {
	AudioTrack,
	ComputeTranscribeEngine,
	LiveWsEvent,
	MeetingDocKind,
	TranscriptTurn,
} from '../../shared/types.ts'
import { fuseTranscriptCandidates } from '../compute/fuseTranscript.ts'
import type { ComputeTranscribeRunner } from '../compute/transcribeCompute.ts'
import { inspectMeetingAudio } from '../compute/wavSlice.ts'
import type { MeetingOrchestrator } from '../orchestrator.ts'
import type { LlmProvider } from '../providers.ts'
import type { TranscriptPatchOp, WorkspaceVault } from '../vault.ts'
import { formatTurnClock, SubstrateValidationError, validateDocKind } from './validators.ts'

export interface SubstrateRouteContext {
	getVault: () => WorkspaceVault
	getOrchestrator: () => MeetingOrchestrator
	getLlmProvider?: () => LlmProvider
	getConfiguredComputeEngines: () => ComputeTranscribeEngine[]
	computeRunner: ComputeTranscribeRunner
	broadcast: (event: LiveWsEvent) => void
	readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>
	sendJson: (res: ServerResponse, status: number, payload: unknown) => void
}

function normalizeTurnInputs(
	turns: Array<{
		id: string
		at?: string
		track: AudioTrack
		speaker: string
		text: string
		translation?: string
		startMs: number
		endMs: number
		final?: boolean
		refined?: boolean
		overlap?: boolean
		paralinguistics?: TranscriptTurn['paralinguistics']
	}>,
): TranscriptTurn[] {
	return turns.map((t) => ({
		id: t.id,
		at: t.at?.trim() || formatTurnClock(t.startMs),
		track: t.track,
		speaker: t.speaker,
		text: t.text,
		...(t.translation ? { translation: t.translation } : {}),
		startMs: t.startMs,
		endMs: t.endMs,
		final: t.final !== false,
		...(t.refined ? { refined: true } : {}),
		...(t.overlap ? { overlap: true } : {}),
		...(t.paralinguistics ? { paralinguistics: t.paralinguistics } : {}),
	}))
}

export async function handleSubstrateRoute(
	ctx: SubstrateRouteContext,
	req: IncomingMessage,
	res: ServerResponse,
	method: string,
	url: URL,
): Promise<boolean> {
	const path = url.pathname
	const vault = ctx.getVault()
	const orchestrator = ctx.getOrchestrator()

	// 1. Safe external-key resolution (handles slashes/colons/percent cleanly via query string)
	if (method === 'GET' && path === '/api/meetings/by-external-key') {
		const rawKey = url.searchParams.get('key')?.trim() ?? ''
		if (!rawKey) {
			ctx.sendJson(res, 400, {
				error: 'MISSING_EXTERNAL_KEY',
				message: 'Query parameter "key" is required',
			})
			return true
		}
		const summary = vault.findMeetingByExternalKey(rawKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found for externalKey: ${rawKey}`,
			})
			return true
		}
		const enriched = orchestrator.enrichMeetingSummariesWithLifecycle([summary])[0] ?? summary
		ctx.sendJson(res, 200, { meeting: enriched })
		return true
	}

	// 2. Audio track descriptor (playable vs computable PCM16 WAV, zero lazy download)
	const audioInfoMatch = path.match(/^\/api\/meetings\/([^/]+)\/audio$/)
	if (method === 'GET' && audioInfoMatch?.[1]) {
		const idOrKey = decodeURIComponent(audioInfoMatch[1])
		const summary = vault.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found: ${idOrKey}`,
			})
			return true
		}
		const info = await inspectMeetingAudio({
			vault,
			meetingId: summary.id,
			recordingActive: orchestrator.isRecordingActive(summary.id),
			configuredEngines: ctx.getConfiguredComputeEngines(),
		})
		ctx.sendJson(res, 200, info)
		return true
	}

	// 3. Stateless bounded transcription compute (zero meeting/transcript/sync mutations)
	const computeTranscribeMatch = path.match(/^\/api\/meetings\/([^/]+)\/compute\/transcribe$/)
	if (method === 'POST' && computeTranscribeMatch?.[1]) {
		const idOrKey = decodeURIComponent(computeTranscribeMatch[1])
		const summary = vault.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found: ${idOrKey}`,
			})
			return true
		}
		const parsed = ComputeTranscribeRequestSchema.safeParse(await ctx.readJsonBody(req))
		if (!parsed.success) {
			ctx.sendJson(res, 400, {
				error: 'INVALID_COMPUTE_REQUEST',
				message: parsed.error.issues.map((i) => i.message).join('; '),
				details: parsed.error.issues,
			})
			return true
		}
		const isCloudEngine = parsed.data.engine === 'mai' || parsed.data.engine === 'gemini'
		if (isCloudEngine) {
			const detailForPolicy = vault.getMeeting(summary.id)
			const wavPathForPolicy = detailForPolicy
				? vault.audioPath(detailForPolicy.dirName, parsed.data.track)
				: null
			const wavSamples =
				wavPathForPolicy && existsSync(wavPathForPolicy)
					? Math.max(0, Math.floor((statSync(wavPathForPolicy).size - 44) / 2))
					: undefined
			const loSample =
				typeof parsed.data.fromMs === 'number'
					? Math.max(0, Math.round((parsed.data.fromMs / 1000) * 16_000))
					: 0
			const hiSample =
				typeof parsed.data.toMs === 'number'
					? Math.max(loSample, Math.round((parsed.data.toMs / 1000) * 16_000))
					: wavSamples
			if (
				!vault.isCloudAudioAllowedForMeeting(summary.id, {
					track: parsed.data.track,
					loSample,
					...(hiSample !== undefined ? { hiSample } : { requireTrackAuthorization: true }),
				})
			) {
				ctx.sendJson(res, 403, {
					error: 'AUDIO_CLOUD_FORBIDDEN',
					message:
						'Cloud audio transcription is blocked for this meeting because the requested audio span is not positively authorized for cloud egress',
				})
				return true
			}
		}
		const ac = new AbortController()
		const onResClose = () => {
			if (!res.writableEnded) ac.abort()
		}
		res.on('close', onResClose)
		try {
			const detail = vault.getMeeting(summary.id)
			const mergedHotwords = parsed.data.hotwords ?? orchestrator.buildMeetingHotwords(detail)
			const result = await ctx.computeRunner.run({
				vault,
				meetingId: summary.id,
				recordingActive: orchestrator.isRecordingActive(summary.id),
				track: parsed.data.track,
				engine: parsed.data.engine,
				fromMs: parsed.data.fromMs,
				toMs: parsed.data.toMs,
				hotwords: mergedHotwords,
				language: parsed.data.language,
				signal: ac.signal,
			})
			ctx.sendJson(res, 200, result)
		} finally {
			res.off('close', onResClose)
		}
		return true
	}

	// 3b. Stateless LLM transcript fusion compute (zero meeting/transcript/sync mutations)
	const computeFuseMatch = path.match(/^\/api\/meetings\/([^/]+)\/compute\/fuse-transcript$/)
	if (method === 'POST' && computeFuseMatch?.[1]) {
		const idOrKey = decodeURIComponent(computeFuseMatch[1])
		const summary = vault.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found: ${idOrKey}`,
			})
			return true
		}
		if (orchestrator.isRecordingActive(summary.id)) {
			throw new OpenPlatformConflictError(
				'RECORDING_ACTIVE',
				'Cannot fuse transcript while recording capture is active',
			)
		}
		const parsed = ComputeFuseTranscriptRequestSchema.safeParse(
			await ctx.readJsonBody(req, 4 * 1024 * 1024),
		)
		if (!parsed.success) {
			ctx.sendJson(res, 400, {
				error: 'INVALID_FUSE_REQUEST',
				message: parsed.error.issues.map((i) => i.message).join('; '),
				details: parsed.error.issues,
			})
			return true
		}
		const llmProvider = ctx.getLlmProvider?.()
		if (!llmProvider) {
			throw new SubstrateValidationError('LLM_NOT_CONFIGURED', 'LLM provider is not configured', {
				status: 400,
			})
		}
		const ac = new AbortController()
		const onResClose = () => {
			if (!res.writableEnded) ac.abort()
		}
		res.on('close', onResClose)
		const startedAt = Date.now()
		try {
			const detail = vault.getMeeting(summary.id)
			const baseTurns = parsed.data.baseTurns
				? normalizeTurnInputs(parsed.data.baseTurns)
				: (detail?.turns ?? [])
			const result = await fuseTranscriptCandidates({
				llmProvider,
				meetingTitle: summary.title,
				track: parsed.data.track,
				candidates: parsed.data.candidates,
				baseTurns,
				hotwords: orchestrator.buildMeetingHotwords(detail),
				locale: parsed.data.locale,
				signal: ac.signal,
			})
			vault.recordUsage({
				meetingId: summary.id,
				category: 'llm_notes',
				operation: 'compute_fuse_transcript',
				provider: result.provider,
				model: result.model,
				latencyMs: Math.max(0, Date.now() - startedAt),
				inputTokens: result.inputTokens,
				outputTokens: result.outputTokens,
				status: 'ok',
			})
			ctx.broadcast({ type: 'usage_updated', meetingId: summary.id })
			ctx.sendJson(res, 200, { meetingId: summary.id, ...result })
		} finally {
			res.off('close', onResClose)
		}
		return true
	}

	// 4. Versioned Transcript sub-resource (GET / PUT / PATCH)
	const transcriptMatch = path.match(/^\/api\/meetings\/([^/]+)\/transcript$/)
	if (transcriptMatch?.[1]) {
		const idOrKey = decodeURIComponent(transcriptMatch[1])
		const summary = vault.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found: ${idOrKey}`,
			})
			return true
		}

		if (method === 'GET') {
			const rawOffset = url.searchParams.get('offset')
			const rawLimit = url.searchParams.get('limit')
			const rawTrack = url.searchParams.get('track')
			const track: AudioTrack | undefined =
				rawTrack === 'mic' || rawTrack === 'remote' ? rawTrack : undefined
			const page = vault.getMeetingTranscriptPage(summary.id, {
				offset: rawOffset ? Number.parseInt(rawOffset, 10) : undefined,
				limit: rawLimit ? Number.parseInt(rawLimit, 10) : undefined,
				track,
			})
			ctx.sendJson(res, 200, { meetingId: summary.id, ...page })
			return true
		}

		if (method === 'PUT') {
			const parsed = PutTranscriptRequestSchema.safeParse(
				await ctx.readJsonBody(req, 8 * 1024 * 1024),
			)
			if (!parsed.success) {
				ctx.sendJson(res, 400, {
					error: 'INVALID_TRANSCRIPT_PUT',
					message: parsed.error.issues.map((i) => i.message).join('; '),
					details: parsed.error.issues,
				})
				return true
			}
			const result = await orchestrator.runWithMeetingWriteLock(summary.id, () => {
				if (orchestrator.isRecordingActive(summary.id)) {
					throw new OpenPlatformConflictError(
						'RECORDING_ACTIVE',
						'Cannot replace transcript while recording capture is active',
					)
				}
				return vault.putMeetingTranscript(summary.id, {
					ifMatchRevision: parsed.data.ifMatchRevision,
					completeSnapshot: parsed.data.completeSnapshot,
					allowTrackDrop: parsed.data.allowTrackDrop,
					turns: normalizeTurnInputs(parsed.data.turns),
				})
			})
			ctx.broadcast({ type: 'transcript_updated', meetingId: summary.id, turns: result.turns })
			const refreshed = vault.getMeetingSummary(summary.id)
			if (refreshed) {
				const enriched =
					orchestrator.enrichMeetingSummariesWithLifecycle([refreshed])[0] ?? refreshed
				ctx.broadcast({ type: 'meeting_status', meeting: enriched })
			}
			ctx.sendJson(res, 200, { meetingId: summary.id, ...result })
			return true
		}

		if (method === 'PATCH') {
			const parsed = PatchTranscriptRequestSchema.safeParse(
				await ctx.readJsonBody(req, 8 * 1024 * 1024),
			)
			if (!parsed.success) {
				ctx.sendJson(res, 400, {
					error: 'INVALID_TRANSCRIPT_PATCH',
					message: parsed.error.issues.map((i) => i.message).join('; '),
					details: parsed.error.issues,
				})
				return true
			}
			const ops: TranscriptPatchOp[] = parsed.data.ops.map((op) => {
				if (op.op === 'insert_turn') {
					return { op: 'insert_turn', turn: normalizeTurnInputs([op.turn])[0] as TranscriptTurn }
				}
				if (op.op === 'replace_window') {
					return {
						op: 'replace_window',
						track: op.track,
						fromMs: op.fromMs,
						toMs: op.toMs,
						turns: normalizeTurnInputs(op.turns),
					}
				}
				return op
			})
			const result = await orchestrator.runWithMeetingWriteLock(summary.id, () => {
				if (orchestrator.isRecordingActive(summary.id)) {
					throw new OpenPlatformConflictError(
						'RECORDING_ACTIVE',
						'Cannot patch transcript while recording capture is active',
					)
				}
				return orchestrator.timelineStore.commitUserTranscriptPatch(summary.id, {
					ifMatchRevision: parsed.data.ifMatchRevision,
					ops,
				})
			})
			ctx.broadcast({ type: 'transcript_updated', meetingId: summary.id, turns: result.turns })
			const refreshed = vault.getMeetingSummary(summary.id)
			if (refreshed) {
				const enriched =
					orchestrator.enrichMeetingSummariesWithLifecycle([refreshed])[0] ?? refreshed
				ctx.broadcast({ type: 'meeting_status', meeting: enriched })
			}
			ctx.sendJson(res, 200, { meetingId: summary.id, ...result })
			return true
		}
	}

	// 5. Versioned Notes sub-resource (GET / PUT)
	const notesMatch = path.match(/^\/api\/meetings\/([^/]+)\/notes$/)
	if (notesMatch?.[1]) {
		const idOrKey = decodeURIComponent(notesMatch[1])
		const summary = vault.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found: ${idOrKey}`,
			})
			return true
		}
		if (method === 'GET') {
			const detail = vault.getMeeting(summary.id)
			if (!detail) {
				ctx.sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
				return true
			}
			ctx.sendJson(res, 200, {
				meetingId: detail.id,
				notesRevision: detail.notesRevision ?? 0,
				workspaceRevision: detail.workspaceRevision ?? 1,
				notes: detail.notes,
				workspaceSummary: detail.workspace.executiveSummary,
			})
			return true
		}
		if (method === 'PUT') {
			const parsed = PutNotesRequestSchema.safeParse(await ctx.readJsonBody(req))
			if (!parsed.success) {
				ctx.sendJson(res, 400, {
					error: 'INVALID_NOTES_PUT',
					message: parsed.error.issues.map((i) => i.message).join('; '),
					details: parsed.error.issues,
				})
				return true
			}
			const result = await orchestrator.runWithMeetingWriteLock(summary.id, () => {
				if (orchestrator.isRecordingActive(summary.id)) {
					throw new OpenPlatformConflictError(
						'RECORDING_ACTIVE',
						'Cannot replace notes while recording capture is active',
					)
				}
				return vault.putMeetingNotes(summary.id, parsed.data, { clearNotesStale: true })
			})
			ctx.broadcast({
				type: 'notes_updated',
				meetingId: summary.id,
				notes: result.notes,
				notesRevision: result.notesRevision,
			})
			ctx.broadcast({
				type: 'workspace_updated',
				meetingId: summary.id,
				workspace: result.workspace,
			})
			const refreshed = vault.getMeetingSummary(summary.id)
			if (refreshed) {
				const enriched =
					orchestrator.enrichMeetingSummariesWithLifecycle([refreshed])[0] ?? refreshed
				ctx.broadcast({ type: 'meeting_status', meeting: enriched })
			}
			ctx.sendJson(res, 200, { meetingId: summary.id, ...result })
			return true
		}
	}

	// 6. Versioned Meeting Documents sub-resource (GET list / GET /:slug / PUT /:slug / DELETE /:slug)
	const docsListMatch = path.match(/^\/api\/meetings\/([^/]+)\/documents$/)
	if (method === 'GET' && docsListMatch?.[1]) {
		const idOrKey = decodeURIComponent(docsListMatch[1])
		const summary = vault.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found: ${idOrKey}`,
			})
			return true
		}
		const rawKind = url.searchParams.get('kind')
		const kind: MeetingDocKind | undefined = rawKind ? validateDocKind(rawKind) : undefined
		const docs = vault.listMeetingDocSummaries(summary.id, { kind })
		ctx.sendJson(res, 200, { meetingId: summary.id, docs })
		return true
	}

	const docItemMatch = path.match(/^\/api\/meetings\/([^/]+)\/documents\/([^/]+)$/)
	if (docItemMatch?.[1] && docItemMatch[2]) {
		const idOrKey = decodeURIComponent(docItemMatch[1])
		const slug = decodeURIComponent(docItemMatch[2])
		const summary = vault.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) {
			ctx.sendJson(res, 404, {
				error: 'MEETING_NOT_FOUND',
				message: `Meeting not found: ${idOrKey}`,
			})
			return true
		}

		if (method === 'GET') {
			const doc = vault.getMeetingDoc(summary.id, slug)
			if (!doc) {
				ctx.sendJson(res, 404, {
					error: 'DOC_NOT_FOUND',
					message: `Document '${slug}' not found`,
				})
				return true
			}
			ctx.sendJson(res, 200, { doc })
			return true
		}

		if (method === 'PUT') {
			const parsed = PutDocumentRequestSchema.safeParse(await ctx.readJsonBody(req))
			if (!parsed.success) {
				ctx.sendJson(res, 400, {
					error: 'INVALID_DOC_PUT',
					message: parsed.error.issues.map((i) => i.message).join('; '),
					details: parsed.error.issues,
				})
				return true
			}
			const result = await orchestrator.runWithMeetingWriteLock(summary.id, () =>
				vault.putMeetingDoc(summary.id, {
					slug,
					...parsed.data,
				}),
			)
			if (result.changed) {
				if (result.doc.kind === 'context' && orchestrator.isRecordingActive(summary.id)) {
					orchestrator.refreshSessionHotwords(summary.id)
				}
				ctx.broadcast({
					type: 'documents_updated',
					meetingId: summary.id,
					docs: vault.listMeetingDocSummaries(summary.id),
				})
				const refreshed = vault.getMeetingSummary(summary.id)
				if (refreshed) {
					const enriched =
						orchestrator.enrichMeetingSummariesWithLifecycle([refreshed])[0] ?? refreshed
					ctx.broadcast({ type: 'meeting_status', meeting: enriched })
				}
			}
			ctx.sendJson(res, result.created ? 201 : 200, result)
			return true
		}

		if (method === 'DELETE') {
			const rawQueryRev = url.searchParams.get('ifMatchRevision')
			let ifMatchRevision: number | undefined
			if (rawQueryRev !== null && rawQueryRev.trim() !== '') {
				const parsedRev = Number(rawQueryRev)
				if (Number.isInteger(parsedRev) && parsedRev >= 0) {
					ifMatchRevision = parsedRev
				}
			} else {
				const body = (await ctx.readJsonBody(req).catch(() => ({}))) as {
					ifMatchRevision?: unknown
				}
				if (
					typeof body?.ifMatchRevision === 'number' &&
					Number.isInteger(body.ifMatchRevision) &&
					body.ifMatchRevision >= 0
				) {
					ifMatchRevision = body.ifMatchRevision
				}
			}
			if (ifMatchRevision === undefined) {
				throw new SubstrateValidationError(
					'MISSING_IF_MATCH_REVISION',
					'DELETE /documents/:slug requires integer ifMatchRevision query parameter or body field',
				)
			}
			const result = await orchestrator.runWithMeetingWriteLock(summary.id, () =>
				vault.deleteMeetingDoc(summary.id, slug, { ifMatchRevision }),
			)
			ctx.broadcast({
				type: 'documents_updated',
				meetingId: summary.id,
				docs: vault.listMeetingDocSummaries(summary.id),
			})
			const refreshed = vault.getMeetingSummary(summary.id)
			if (refreshed) {
				const enriched =
					orchestrator.enrichMeetingSummariesWithLifecycle([refreshed])[0] ?? refreshed
				ctx.broadcast({ type: 'meeting_status', meeting: enriched })
			}
			ctx.sendJson(res, 200, result)
			return true
		}
	}

	return false
}
