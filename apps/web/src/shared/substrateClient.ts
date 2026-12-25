import { SubstrateHttpError } from './substrateContract.ts'
import type {
	ActionStatusFilter,
	ActionStatusPatch,
	AudioTrack,
	BatchActionStatusPatch,
	ComputeTranscribeEngine,
	ComputeTranscribeResult,
	MeetingAudioInfo,
	MeetingDetail,
	MeetingDocKind,
	MeetingDocRecord,
	MeetingDocSummary,
	MeetingStatus,
	MeetingSummary,
	PostMeetingNotes,
	TranscriptTurn,
	WorkspaceDocument,
} from './types.ts'

export interface SubstrateClientOptions {
	baseUrl: string
	fetchImpl?: typeof fetch
	assertAllowedPath?: (method: string, pathAndQuery: string) => void
}

function buildQuery(entries: Record<string, string | number | boolean | undefined>): string {
	const params = new URLSearchParams()
	for (const [key, val] of Object.entries(entries)) {
		if (val !== undefined && val !== '') params.set(key, String(val))
	}
	const qs = params.toString()
	return qs ? `?${qs}` : ''
}

export class SubstrateClient {
	readonly baseUrl: string
	private readonly fetchImpl: typeof fetch
	private readonly assertAllowedPath?: (method: string, pathAndQuery: string) => void

	constructor(options: SubstrateClientOptions) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, '')
		this.fetchImpl = options.fetchImpl ?? fetch
		this.assertAllowedPath = options.assertAllowedPath
	}

	async request<T = unknown>(
		method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
		pathAndQuery: string,
		body?: unknown,
		options?: { signal?: AbortSignal },
	): Promise<T> {
		this.assertAllowedPath?.(method, pathAndQuery)
		const headers: Record<string, string> = {}
		if (body !== undefined) {
			headers['Content-Type'] = 'application/json'
		}
		const res = await this.fetchImpl(`${this.baseUrl}${pathAndQuery}`, {
			method,
			headers,
			body: body !== undefined ? JSON.stringify(body) : undefined,
			redirect: 'manual',
			...(options?.signal ? { signal: options.signal } : {}),
		})
		if (res.status >= 300 && res.status < 400) {
			throw new SubstrateHttpError(
				res.status,
				'REDIRECT_REJECTED',
				`Rejected HTTP redirect (${res.status}) from ${pathAndQuery}`,
			)
		}
		const text = await res.text()
		let parsed: unknown
		try {
			parsed = text ? JSON.parse(text) : {}
		} catch {
			parsed = { raw: text }
		}
		if (!res.ok) {
			const obj =
				parsed && typeof parsed === 'object'
					? (parsed as {
							error?: string
							message?: string
							currentRevision?: number
							details?: unknown
							issues?: unknown
						})
					: {}
			const code = typeof obj.error === 'string' && obj.error ? obj.error : `HTTP_${res.status}`
			const message =
				typeof obj.message === 'string' && obj.message
					? obj.message
					: typeof obj.error === 'string' && obj.error
						? obj.error
						: `Daemon HTTP ${res.status} on ${method} ${pathAndQuery}`
			throw new SubstrateHttpError(res.status, code, message, {
				...(typeof obj.currentRevision === 'number'
					? { currentRevision: obj.currentRevision }
					: {}),
				...(obj.details !== undefined
					? { details: obj.details }
					: obj.issues !== undefined
						? { details: obj.issues }
						: {}),
			})
		}
		return parsed as T
	}

	async resolveMeetingId(target: { meetingId?: string; externalKey?: string }): Promise<string> {
		if (target.meetingId?.trim()) return target.meetingId.trim()
		const key = target.externalKey?.trim()
		if (!key) {
			throw new SubstrateHttpError(
				400,
				'MISSING_MEETING_TARGET',
				'Either meetingId or externalKey is required',
			)
		}
		const { meeting } = await this.getMeetingByExternalKey(key)
		return meeting.id
	}

	async resolveIdOrExternalKey(idOrKey: string): Promise<string> {
		const trimmed = idOrKey.trim()
		if (!trimmed) {
			throw new SubstrateHttpError(400, 'MISSING_MEETING_TARGET', 'Meeting id or key is required')
		}
		if (/^mtg-[a-z0-9-]+$/i.test(trimmed)) return trimmed
		const { meeting } = await this.getMeetingByExternalKey(trimmed)
		return meeting.id
	}

	getMeetingByExternalKey(externalKey: string): Promise<{ meeting: MeetingSummary }> {
		const qs = buildQuery({ key: externalKey })
		return this.request('GET', `/api/meetings/by-external-key${qs}`)
	}

	listMeetings(filter?: {
		q?: string
		status?: MeetingStatus
		scene?: string
		seriesId?: string
		tagId?: string
		scheduledFrom?: string
		scheduledTo?: string
		createdFrom?: string
		createdTo?: string
		updatedSince?: string
		cursor?: string
		externalKey?: string
		sort?: 'scheduled' | 'scheduled_asc' | 'updated_asc'
		limit?: number
		offset?: number
	}): Promise<{
		meetings: MeetingSummary[]
		total: number
		hasMore: boolean
		nextCursor?: string
	}> {
		const qs = buildQuery({
			q: filter?.q,
			status: filter?.status,
			scene: filter?.scene,
			series: filter?.seriesId,
			tag: filter?.tagId,
			scheduledFrom: filter?.scheduledFrom,
			scheduledTo: filter?.scheduledTo,
			createdFrom: filter?.createdFrom,
			createdTo: filter?.createdTo,
			updatedSince: filter?.updatedSince,
			cursor: filter?.cursor,
			externalKey: filter?.externalKey,
			sort: filter?.sort,
			limit: filter?.limit,
			offset: filter?.offset,
		})
		return this.request('GET', `/api/meetings${qs}`)
	}

	getMeeting(
		meetingId: string,
		options?: { include?: string[]; transcriptOffset?: number; transcriptLimit?: number },
	): Promise<unknown> {
		const qs = buildQuery({
			include: options?.include?.length ? options.include.join(',') : undefined,
			transcriptOffset: options?.transcriptOffset,
			transcriptLimit: options?.transcriptLimit,
		})
		return this.request('GET', `/api/meetings/${encodeURIComponent(meetingId)}${qs}`)
	}

	upsertMeeting(payload: Record<string, unknown>): Promise<unknown> {
		return this.request('PUT', '/api/meetings/upsert', payload)
	}

	updateMeeting(meetingId: string, patch: Record<string, unknown>): Promise<unknown> {
		return this.request('PATCH', `/api/meetings/${encodeURIComponent(meetingId)}`, patch)
	}

	getMeetingAudio(meetingId: string): Promise<MeetingAudioInfo> {
		return this.request('GET', `/api/meetings/${encodeURIComponent(meetingId)}/audio`)
	}

	computeTranscribe(
		meetingId: string,
		input: {
			track: AudioTrack
			engine: ComputeTranscribeEngine
			fromMs?: number
			toMs?: number
			hotwords?: string[]
			language?: string
		},
		options?: { signal?: AbortSignal },
	): Promise<ComputeTranscribeResult> {
		return this.request(
			'POST',
			`/api/meetings/${encodeURIComponent(meetingId)}/compute/transcribe`,
			input,
			options,
		)
	}

	getTranscript(
		meetingId: string,
		options?: { offset?: number; limit?: number; track?: AudioTrack },
	): Promise<{
		meetingId: string
		revision: number
		totalTurns: number
		offset: number
		limit: number
		complete: boolean
		turns: TranscriptTurn[]
	}> {
		const qs = buildQuery({
			offset: options?.offset,
			limit: options?.limit,
			track: options?.track,
		})
		return this.request('GET', `/api/meetings/${encodeURIComponent(meetingId)}/transcript${qs}`)
	}

	putTranscript(
		meetingId: string,
		payload: {
			ifMatchRevision: number
			completeSnapshot: true
			allowTrackDrop?: boolean
			turns: TranscriptTurn[]
		},
	): Promise<{
		meetingId: string
		revision: number
		turnCount: number
		progressRewound: boolean
		turns: TranscriptTurn[]
	}> {
		return this.request('PUT', `/api/meetings/${encodeURIComponent(meetingId)}/transcript`, payload)
	}

	patchTranscript(
		meetingId: string,
		payload: { ifMatchRevision?: number; ops: unknown[] },
	): Promise<{
		meetingId: string
		revision: number
		turnCount: number
		progressRewound: boolean
		turns: TranscriptTurn[]
	}> {
		return this.request(
			'PATCH',
			`/api/meetings/${encodeURIComponent(meetingId)}/transcript`,
			payload,
		)
	}

	getNotes(meetingId: string): Promise<{
		meetingId: string
		notesRevision: number
		workspaceRevision: number
		notes: PostMeetingNotes
		workspaceSummary: WorkspaceDocument['executiveSummary']
	}> {
		return this.request('GET', `/api/meetings/${encodeURIComponent(meetingId)}/notes`)
	}

	putNotes(
		meetingId: string,
		payload: {
			ifMatchRevision: number
			overview: string
			decisions: string[]
			actions: Array<{ id?: string; text: string; owner?: string; done?: boolean }>
			risks?: string[]
			chapters?: Array<{ at: number; label: string }>
			sourceTranscriptRevision?: number
		},
	): Promise<{
		meetingId: string
		notesRevision: number
		workspaceRevision: number
		notes: PostMeetingNotes
		workspace: WorkspaceDocument
	}> {
		return this.request('PUT', `/api/meetings/${encodeURIComponent(meetingId)}/notes`, payload)
	}

	listDocuments(
		meetingId: string,
		options?: { kind?: MeetingDocKind },
	): Promise<{ meetingId: string; docs: MeetingDocSummary[] }> {
		const qs = buildQuery({ kind: options?.kind })
		return this.request('GET', `/api/meetings/${encodeURIComponent(meetingId)}/documents${qs}`)
	}

	getDocument(meetingId: string, slug: string): Promise<{ doc: MeetingDocRecord }> {
		return this.request(
			'GET',
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
		)
	}

	putDocument(
		meetingId: string,
		slug: string,
		payload: {
			kind: MeetingDocKind
			title?: string
			content: string
			source?: string
			sortOrder?: number
			sourceTranscriptRevision?: number
			ifMatchRevision?: number
		},
	): Promise<{ created: boolean; changed: boolean; doc: MeetingDocRecord }> {
		return this.request(
			'PUT',
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
			payload,
		)
	}

	deleteDocument(
		meetingId: string,
		slug: string,
		ifMatchRevision: number,
	): Promise<{ deleted: boolean; slug: string; lastRevision: number }> {
		const qs = buildQuery({ ifMatchRevision })
		return this.request(
			'DELETE',
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}${qs}`,
		)
	}

	listActions(options?: {
		status?: ActionStatusFilter
		owner?: string
		seriesId?: string
		updatedSince?: string
		limit?: number
	}): Promise<unknown> {
		const qs = buildQuery({
			status: options?.status,
			owner: options?.owner,
			seriesId: options?.seriesId,
			updatedSince: options?.updatedSince,
			limit: options?.limit,
		})
		return this.request('GET', `/api/actions${qs}`)
	}

	setActionStatus(
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	): Promise<{
		changed: boolean
		workspaceUpdated: boolean
		notesUpdated: boolean
		meeting: MeetingDetail
	}> {
		const body = typeof input === 'boolean' ? { done: input } : input
		return this.request(
			'PATCH',
			`/api/meetings/${encodeURIComponent(meetingId)}/actions/${encodeURIComponent(actionId)}`,
			body,
		)
	}

	batchSetActionsStatus(
		meetingId: string,
		patch: BatchActionStatusPatch,
	): Promise<{
		changed: boolean
		updatedCount: number
		workspaceUpdated: boolean
		notesUpdated: boolean
		meeting: MeetingDetail
	}> {
		return this.request('PATCH', `/api/meetings/${encodeURIComponent(meetingId)}/actions`, patch)
	}

	readMarkdown(
		meetingId: string,
		doc: 'context.md' | 'notes.md' | 'workspace.md' | 'transcript.md',
	): Promise<{ content: string; truncated: boolean; meetingId: string }> {
		return this.request('GET', `/api/meetings/${encodeURIComponent(meetingId)}/markdown/${doc}`)
	}
}
