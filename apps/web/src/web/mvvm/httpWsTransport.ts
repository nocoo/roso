import { SubstrateHttpError } from '../../shared/substrateContract.ts'
import type {
	ActionStatusFilter,
	ActionStatusPatch,
	AggregatedActionItem,
	AudioIntelHealth,
	AudioTrack,
	BatchActionStatusPatch,
	CloudSyncDevice,
	CloudSyncOverviewPayload,
	CloudSyncStatus,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	LiveWsEvent,
	MeetingAttendance,
	MeetingAttendee,
	MeetingAudioInfo,
	MeetingDetail,
	MeetingDocKind,
	MeetingDocRecord,
	MeetingDocSummary,
	MeetingLiveTranslateState,
	MeetingScene,
	MeetingSeries,
	MeetingSummary,
	MeetingUsageSummary,
	PersonProfile,
	PluginManifest,
	PluginRunRecord,
	PluginScope,
	PublicAppSettings,
	ReasoningEffort,
	RecordingMode,
	SearchScope,
	StatsRange,
	TagColor,
	TranscriptTurn,
	TranslationSettings,
	UpdateMeetingLiveTranslateInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	VaultSearchHit,
	WorkspaceTag,
	WorkspaceUsageStats,
} from '../../shared/types.ts'
import { type WhiteboardArtifact, WhiteboardArtifactSchema } from '../../shared/whiteboard/types.ts'
import type {
	BootstrapWorkspacePayload,
	ConnectionTestTarget,
	LiveEventStreamHandlers,
	LiveHealthPayload,
	MeetingTransportPort,
	SaveSettingsPatch,
	SpeakerOverrideInput,
	SpeakerOverrideResult,
	UpdatePersonPayload,
	UpsertPersonPayload,
} from './types.d.ts'

async function readErrorMessage(res: Response): Promise<string> {
	const errBody = (await res.json().catch(() => ({}))) as {
		message?: string
		error?: string
	}
	return errBody.message || errBody.error || `HTTP ${res.status}`
}

interface HttpRequestOptions {
	method?: string
	body?: unknown
	signal?: AbortSignal
	errorMode?: 'status' | 'message'
}

function buildFetchInit(opts?: HttpRequestOptions): RequestInit | undefined {
	const init: RequestInit = {}
	if (opts?.method) init.method = opts.method
	if (opts?.body !== undefined) {
		init.headers = { 'Content-Type': 'application/json' }
		init.body = JSON.stringify(opts.body)
	}
	if (opts?.signal) init.signal = opts.signal
	return Object.keys(init).length > 0 ? init : undefined
}

async function reqJson<T>(url: string, opts?: HttpRequestOptions): Promise<T> {
	const res = await fetch(url, buildFetchInit(opts))
	if (!res.ok) {
		throw new Error(
			opts?.errorMode === 'message' ? await readErrorMessage(res) : `HTTP ${res.status}`,
		)
	}
	return (await res.json()) as T
}

async function reqVoid(url: string, opts?: HttpRequestOptions): Promise<void> {
	const res = await fetch(url, buildFetchInit(opts))
	if (!res.ok) {
		throw new Error(
			opts?.errorMode === 'message' ? await readErrorMessage(res) : `HTTP ${res.status}`,
		)
	}
}

async function reqSubstrateJson<T>(
	url: string,
	opts?: HttpRequestOptions & { includeDetails?: boolean; includeCurrentRevision?: boolean },
): Promise<T> {
	const res = await fetch(url, buildFetchInit(opts))
	if (!res.ok) {
		const errBody = (await res.json().catch(() => ({}))) as {
			message?: string
			error?: string
			details?: unknown
			currentRevision?: number
		}
		const extra =
			opts?.includeDetails || opts?.includeCurrentRevision
				? {
						...(opts.includeDetails ? { details: errBody.details } : {}),
						...(opts.includeCurrentRevision && typeof errBody.currentRevision === 'number'
							? { currentRevision: errBody.currentRevision }
							: {}),
					}
				: undefined
		throw new SubstrateHttpError(
			res.status,
			errBody.error || `HTTP_${res.status}`,
			errBody.message || errBody.error || `HTTP ${res.status}`,
			extra,
		)
	}
	return (await res.json()) as T
}

async function reqMeeting(url: string, opts?: HttpRequestOptions): Promise<MeetingDetail> {
	const data = await reqJson<{ meeting: MeetingDetail }>(url, opts)
	return data.meeting
}

export class HttpWsTransport implements MeetingTransportPort {
	readonly mode = 'daemon' as const

	async fetchBootstrap(signal?: AbortSignal): Promise<BootstrapWorkspacePayload> {
		const init = signal ? { signal } : undefined
		const [
			liveRes,
			settingsRes,
			glossaryRes,
			pluginsRes,
			meetingsRes,
			tagsRes,
			seriesRes,
			peopleRes,
			vaultAiRes,
			actionsRes,
		] = await Promise.all([
			fetch('/api/live', init),
			fetch('/api/settings', init),
			fetch('/api/glossary', init),
			fetch('/api/plugins', init),
			fetch('/api/meetings', init),
			fetch('/api/tags', init),
			fetch('/api/series', init),
			fetch('/api/people', init),
			fetch('/api/vault-ai/threads', init),
			fetch('/api/actions?status=open', init),
		])

		const live = liveRes.ok ? ((await liveRes.json()) as LiveHealthPayload) : {}
		const settingsData = settingsRes.ok
			? ((await settingsRes.json()) as { settings: PublicAppSettings })
			: null
		const glossaryData = glossaryRes.ok
			? ((await glossaryRes.json()) as { terms: string[] })
			: { terms: [] }
		const pluginsData = pluginsRes.ok
			? ((await pluginsRes.json()) as {
					plugins: Array<PluginManifest & { enabled: boolean }>
					runs: PluginRunRecord[]
				})
			: { plugins: [], runs: [] }
		const meetingsData = meetingsRes.ok
			? ((await meetingsRes.json()) as { meetings: MeetingSummary[] })
			: { meetings: [] }
		const tagsData = tagsRes.ok
			? ((await tagsRes.json()) as { tags: WorkspaceTag[] })
			: { tags: [] }
		const seriesData = seriesRes.ok
			? ((await seriesRes.json()) as { series: MeetingSeries[] })
			: { series: [] }
		const peopleData = peopleRes.ok
			? ((await peopleRes.json()) as { people: PersonProfile[] })
			: { people: [] }
		const vaultAiData = vaultAiRes.ok
			? ((await vaultAiRes.json()) as { threads: VaultAiThreadSummary[] })
			: { threads: [] }
		const actionsData = actionsRes.ok
			? ((await actionsRes.json()) as { actions: AggregatedActionItem[]; total: number })
			: { actions: [], total: 0 }

		return {
			live,
			settings: settingsData?.settings ?? null,
			glossary: glossaryData.terms,
			plugins: pluginsData.plugins,
			pluginRuns: pluginsData.runs,
			meetings: meetingsData.meetings,
			tags: tagsData.tags,
			series: seriesData.series,
			people: peopleData.people,
			vaultAiThreads: vaultAiData.threads,
			openActionsTotal: actionsData.total,
		}
	}

	fetchLiveHealth(signal?: AbortSignal): Promise<LiveHealthPayload> {
		return reqJson<LiveHealthPayload>('/api/live', { signal })
	}

	async listMeetings(query?: string, signal?: AbortSignal): Promise<MeetingSummary[]> {
		const clean = query?.trim() ?? ''
		const qs = clean ? `?q=${encodeURIComponent(clean)}` : ''
		return (await reqJson<{ meetings: MeetingSummary[] }>(`/api/meetings${qs}`, { signal }))
			.meetings
	}

	getMeetingDetail(id: string, signal?: AbortSignal): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}`, { signal })
	}

	createMeeting(input: {
		title?: string
		scene: MeetingScene
		mode: RecordingMode
		parentMeetingId?: string
		seriesId?: string
		tagIds?: string[]
		agenda?: string
		description?: string
		scheduledStartAt?: string
		scheduledEndAt?: string
		attendance?: MeetingAttendance
		attendees?: MeetingAttendee[]
		translation?: { enabled?: boolean }
	}): Promise<MeetingDetail> {
		return reqMeeting('/api/meetings', { method: 'POST', body: input, errorMode: 'message' })
	}

	startMeeting(id: string): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}/start`, {
			method: 'POST',
			errorMode: 'message',
		})
	}

	pauseMeeting(id: string): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}/pause`, { method: 'POST' })
	}

	resumeMeeting(id: string): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}/resume`, {
			method: 'POST',
			errorMode: 'message',
		})
	}

	endMeeting(id: string): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}/end?async=1`, {
			method: 'POST',
			errorMode: 'message',
		})
	}

	discardMeeting(id: string): Promise<void> {
		return reqVoid(`/api/meetings/${encodeURIComponent(id)}/discard`, { method: 'POST' })
	}

	deleteMeeting(id: string): Promise<void> {
		return reqVoid(`/api/meetings/${encodeURIComponent(id)}`, { method: 'DELETE' })
	}

	patchMeeting(id: string, patch: Record<string, unknown>): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			body: patch,
			errorMode: 'message',
		})
	}

	keepAliveMeeting(id: string): Promise<void> {
		return reqVoid(`/api/meetings/${encodeURIComponent(id)}/keep-alive`, { method: 'POST' })
	}

	updateMeetingMode(id: string, mode: RecordingMode): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}/mode`, {
			method: 'PUT',
			body: { mode },
		})
	}

	updateMeetingTranslation(
		id: string,
		patch: Partial<TranslationSettings>,
	): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(id)}/translation`, {
			method: 'PUT',
			body: patch,
		})
	}

	async updateMeetingLiveTranslate(
		id: string,
		patch: UpdateMeetingLiveTranslateInput,
	): Promise<MeetingLiveTranslateState> {
		return (
			await reqJson<{ state: MeetingLiveTranslateState }>(
				`/api/meetings/${encodeURIComponent(id)}/live-translate`,
				{ method: 'PUT', body: patch, errorMode: 'message' },
			)
		).state
	}

	async flushMeetingLiveTranslate(id: string): Promise<MeetingLiveTranslateState> {
		return (
			await reqJson<{ state: MeetingLiveTranslateState }>(
				`/api/meetings/${encodeURIComponent(id)}/live-translate/flush`,
				{ method: 'POST' },
			)
		).state
	}

	overrideLiveSpeaker(id: string, input: SpeakerOverrideInput): Promise<SpeakerOverrideResult> {
		return reqJson<SpeakerOverrideResult>(
			`/api/meetings/${encodeURIComponent(id)}/speaker-override`,
			{ method: 'POST', body: input, errorMode: 'message' },
		)
	}

	linkPersonToMeeting(meetingId: string, personId: string): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(meetingId)}/attendees/link`, {
			method: 'POST',
			body: { personId },
			errorMode: 'message',
		})
	}

	regenerateNotes(meetingId: string, focus?: string): Promise<MeetingDetail> {
		return reqMeeting(`/api/meetings/${encodeURIComponent(meetingId)}/regenerate-notes`, {
			method: 'POST',
			body: focus ? { focus } : {},
		})
	}

	async fetchMeetingContextMarkdown(meetingId: string): Promise<string> {
		return (
			await reqJson<{ content: string }>(
				`/api/meetings/${encodeURIComponent(meetingId)}/markdown/context.md`,
			)
		).content
	}

	async listMeetingDocuments(
		meetingId: string,
		kind?: MeetingDocKind,
	): Promise<MeetingDocSummary[]> {
		const qs = kind ? `?kind=${encodeURIComponent(kind)}` : ''
		return (
			await reqJson<{ docs: MeetingDocSummary[] }>(
				`/api/meetings/${encodeURIComponent(meetingId)}/documents${qs}`,
			)
		).docs
	}

	async getMeetingDocument(meetingId: string, slug: string): Promise<MeetingDocRecord> {
		return (
			await reqJson<{ doc: MeetingDocRecord }>(
				`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
			)
		).doc
	}

	putMeetingDocument(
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
		return reqJson(
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
			{ method: 'PUT', body: payload, errorMode: 'message' },
		)
	}

	deleteMeetingDocument(meetingId: string, slug: string, ifMatchRevision: number): Promise<void> {
		return reqVoid(
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}?ifMatchRevision=${ifMatchRevision}`,
			{ method: 'DELETE', errorMode: 'message' },
		)
	}

	inspectMeetingAudio(meetingId: string): Promise<MeetingAudioInfo> {
		return reqSubstrateJson<MeetingAudioInfo>(
			`/api/meetings/${encodeURIComponent(meetingId)}/audio`,
		)
	}

	computeMeetingTranscribe(
		meetingId: string,
		input: { track: AudioTrack; engine: ComputeTranscribeEngine },
		signal?: AbortSignal,
	): Promise<ComputeTranscribeResult> {
		return reqSubstrateJson<ComputeTranscribeResult>(
			`/api/meetings/${encodeURIComponent(meetingId)}/compute/transcribe`,
			{ method: 'POST', body: input, signal, includeDetails: true },
		)
	}

	computeFuseTranscript(
		meetingId: string,
		input: {
			track: AudioTrack
			candidates: Array<{ engine: ComputeTranscribeEngine; phrases: ComputeTranscribePhrase[] }>
			baseTurns: TranscriptTurn[]
			locale: 'zh' | 'en'
		},
		signal?: AbortSignal,
	): Promise<{ turns: TranscriptTurn[]; fallbackUsed: boolean }> {
		return reqSubstrateJson(
			`/api/meetings/${encodeURIComponent(meetingId)}/compute/fuse-transcript`,
			{ method: 'POST', body: input, signal },
		)
	}

	getMeetingTranscriptRevision(
		meetingId: string,
	): Promise<{ revision: number; turns: TranscriptTurn[] }> {
		return reqJson(`/api/meetings/${encodeURIComponent(meetingId)}/transcript?limit=5000`)
	}

	putMeetingTranscript(
		meetingId: string,
		payload: {
			ifMatchRevision: number
			completeSnapshot: true
			turns: TranscriptTurn[]
		},
	): Promise<{ revision: number; turns: TranscriptTurn[] }> {
		return reqSubstrateJson(`/api/meetings/${encodeURIComponent(meetingId)}/transcript`, {
			method: 'PUT',
			body: payload,
			includeCurrentRevision: true,
		})
	}

	fetchActions(options?: {
		status?: ActionStatusFilter
		seriesId?: string
		owner?: string
		limit?: number
	}): Promise<{ actions: AggregatedActionItem[]; total: number }> {
		const params = new URLSearchParams()
		if (options?.status) params.set('status', options.status)
		if (options?.seriesId) params.set('seriesId', options.seriesId)
		if (options?.owner?.trim()) params.set('owner', options.owner.trim())
		if (options?.limit) params.set('limit', String(options.limit))
		const qs = params.toString()
		return reqJson(`/api/actions${qs ? `?${qs}` : ''}`)
	}

	setActionStatus(
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	): Promise<{ meeting?: MeetingDetail }> {
		const body = typeof input === 'boolean' ? { done: input } : input
		return reqJson(
			`/api/meetings/${encodeURIComponent(meetingId)}/actions/${encodeURIComponent(actionId)}`,
			{ method: 'PATCH', body, errorMode: 'message' },
		)
	}

	batchSetActionsStatus(
		meetingId: string,
		patch: BatchActionStatusPatch,
	): Promise<{ updatedCount?: number; meeting?: MeetingDetail }> {
		return reqJson(`/api/meetings/${encodeURIComponent(meetingId)}/actions`, {
			method: 'PATCH',
			body: patch,
			errorMode: 'message',
		})
	}

	toggleAction(meetingId: string, actionId: string): Promise<MeetingDetail> {
		return reqMeeting(
			`/api/meetings/${encodeURIComponent(meetingId)}/actions/${encodeURIComponent(actionId)}/toggle`,
			{ method: 'POST' },
		)
	}

	async submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation> {
		return (
			await reqJson<{ annotation: UserAnnotation }>(
				`/api/meetings/${encodeURIComponent(input.meetingId)}/annotations`,
				{
					method: 'POST',
					body: {
						scope: input.scope,
						targetId: input.targetId,
						quote: input.quote,
						note: input.note,
					},
				},
			)
		).annotation
	}

	async askCopilot(
		meetingId: string,
		question: string,
		history?: ReadonlyArray<{ role: 'user' | 'ai'; text: string }>,
	): Promise<string> {
		return (
			await reqJson<{ answer: string }>(`/api/meetings/${encodeURIComponent(meetingId)}/copilot`, {
				method: 'POST',
				body: history && history.length > 0 ? { question, history } : { question },
			})
		).answer
	}

	createTag(input: {
		name: string
		color?: TagColor
	}): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }> {
		return reqJson('/api/tags', { method: 'POST', body: input })
	}

	updateTag(
		tagId: string,
		patch: { name?: string; color?: TagColor },
	): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }> {
		return reqJson(`/api/tags/${encodeURIComponent(tagId)}`, {
			method: 'PATCH',
			body: patch,
			errorMode: 'message',
		})
	}

	async reorderTags(ids: string[]): Promise<WorkspaceTag[]> {
		return (
			await reqJson<{ tags: WorkspaceTag[] }>('/api/tags/reorder', {
				method: 'POST',
				body: { ids },
			})
		).tags
	}

	async deleteTag(tagId: string): Promise<WorkspaceTag[]> {
		return (
			await reqJson<{ tags: WorkspaceTag[] }>(`/api/tags/${encodeURIComponent(tagId)}`, {
				method: 'DELETE',
			})
		).tags
	}

	createSeries(input: {
		name: string
		color?: TagColor
		description?: string
	}): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }> {
		return reqJson('/api/series', { method: 'POST', body: input })
	}

	updateSeries(
		seriesId: string,
		patch: { name?: string; color?: TagColor; description?: string },
	): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }> {
		return reqJson(`/api/series/${encodeURIComponent(seriesId)}`, {
			method: 'PATCH',
			body: patch,
			errorMode: 'message',
		})
	}

	async deleteSeries(seriesId: string): Promise<MeetingSeries[]> {
		return (
			await reqJson<{ series: MeetingSeries[] }>(`/api/series/${encodeURIComponent(seriesId)}`, {
				method: 'DELETE',
			})
		).series
	}

	upsertPerson(
		input: UpsertPersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		return reqJson('/api/people', { method: 'POST', body: input, errorMode: 'message' })
	}

	updatePerson(
		personId: string,
		patch: UpdatePersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		return reqJson(`/api/people/${encodeURIComponent(personId)}`, {
			method: 'PATCH',
			body: patch,
			errorMode: 'message',
		})
	}

	async deletePerson(personId: string): Promise<PersonProfile[]> {
		return (
			await reqJson<{ people: PersonProfile[] }>(`/api/people/${encodeURIComponent(personId)}`, {
				method: 'DELETE',
			})
		).people
	}

	mergePeople(
		sourceId: string,
		targetId: string,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		return reqJson(`/api/people/${encodeURIComponent(sourceId)}/merge`, {
			method: 'POST',
			body: { targetId },
			errorMode: 'message',
		})
	}

	async runPlugin(input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
		async?: boolean
	}): Promise<PluginRunRecord> {
		return (
			await reqJson<{ run: PluginRunRecord }>(
				`/api/plugins/${encodeURIComponent(input.pluginId)}/run`,
				{
					method: 'POST',
					body: {
						commandId: input.commandId,
						scope: input.scope,
						meetingIds: input.meetingIds,
						...(input.inputs ? { inputs: input.inputs } : {}),
						...(input.async !== undefined ? { async: input.async } : {}),
					},
					errorMode: 'message',
				},
			)
		).run
	}

	async getPluginRun(runId: string): Promise<PluginRunRecord | null> {
		const res = await fetch(`/api/plugins/runs/${encodeURIComponent(runId)}`)
		if (!res.ok) return null
		const data = (await res.json().catch(() => null)) as { run?: PluginRunRecord } | null
		return data?.run ?? null
	}

	async cancelPluginRun(runId: string): Promise<PluginRunRecord | null> {
		return (
			(
				await reqJson<{ run?: PluginRunRecord | null }>(
					`/api/plugins/runs/${encodeURIComponent(runId)}/cancel`,
					{ method: 'POST' },
				)
			).run ?? null
		)
	}

	async fetchWhiteboardArtifact(
		meetingId: string,
		runId: string,
		signal?: AbortSignal,
	): Promise<WhiteboardArtifact> {
		const json = await reqJson<unknown>(
			`/api/meetings/${encodeURIComponent(meetingId)}/whiteboard/${encodeURIComponent(runId)}`,
			{ signal, errorMode: 'message' },
		)
		const parsed = WhiteboardArtifactSchema.safeParse(json)
		if (!parsed.success) {
			throw new Error('WHITEBOARD_SCHEMA_MISMATCH')
		}
		return parsed.data
	}

	revealArtifact(relPath: string): Promise<{ ok: boolean; fullPath: string }> {
		return reqJson('/api/artifacts/reveal', { method: 'POST', body: { path: relPath } })
	}

	async saveSettings(patch: SaveSettingsPatch): Promise<{
		settings: PublicAppSettings
		audioIntel?: AudioIntelHealth
		cloudSync?: CloudSyncStatus
		plugins?: Array<PluginManifest & { enabled: boolean }>
	}> {
		const data = await reqJson<{
			settings: PublicAppSettings
			audioIntel?: AudioIntelHealth
			cloudSync?: CloudSyncStatus
		}>('/api/settings', { method: 'PUT', body: patch })
		const pluginsRes = await fetch('/api/plugins')
		const pluginsData = pluginsRes.ok
			? ((await pluginsRes.json()) as {
					plugins: Array<PluginManifest & { enabled: boolean }>
					runs: PluginRunRecord[]
				})
			: null
		return {
			settings: data.settings,
			...(data.audioIntel ? { audioIntel: data.audioIntel } : {}),
			...(data.cloudSync ? { cloudSync: data.cloudSync } : {}),
			...(pluginsData ? { plugins: pluginsData.plugins } : {}),
		}
	}

	async testConnection(target: ConnectionTestTarget): Promise<{
		ok: boolean
		latencyMs: number
		message: string
		health?: AudioIntelHealth
	}> {
		const res = await fetch('/api/settings/test', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ target }),
		})
		return (await res.json()) as {
			ok: boolean
			latencyMs: number
			message: string
			health?: AudioIntelHealth
		}
	}

	async saveGlossary(terms: string[]): Promise<string[]> {
		return (await reqJson<{ terms: string[] }>('/api/glossary', { method: 'PUT', body: { terms } }))
			.terms
	}

	rebuildIndex(): Promise<{ rebuiltMeetings: number }> {
		return reqJson('/api/workspace/rebuild', { method: 'POST' })
	}

	async searchVault(
		query: string,
		scope: SearchScope = 'all',
		signal?: AbortSignal,
	): Promise<VaultSearchHit[]> {
		const clean = query.trim()
		if (!clean) return []
		const qs = `?q=${encodeURIComponent(clean)}&scope=${encodeURIComponent(scope)}&limit=20`
		return (await reqJson<{ hits: VaultSearchHit[] }>(`/api/search${qs}`, { signal })).hits
	}

	async getVaultAiThread(threadId: string, signal?: AbortSignal): Promise<VaultAiThreadDetail> {
		return (
			await reqJson<{ thread: VaultAiThreadDetail }>(
				`/api/vault-ai/threads/${encodeURIComponent(threadId)}`,
				{ signal },
			)
		).thread
	}

	async createVaultAiThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<VaultAiThreadDetail> {
		return (
			await reqJson<{ thread: VaultAiThreadDetail }>('/api/vault-ai/threads', {
				method: 'POST',
				body: input ?? {},
			})
		).thread
	}

	async updateVaultAiThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<VaultAiThreadDetail> {
		return (
			await reqJson<{ thread: VaultAiThreadDetail }>(
				`/api/vault-ai/threads/${encodeURIComponent(threadId)}`,
				{ method: 'PATCH', body: patch },
			)
		).thread
	}

	deleteVaultAiThread(threadId: string): Promise<void> {
		return reqVoid(`/api/vault-ai/threads/${encodeURIComponent(threadId)}`, { method: 'DELETE' })
	}

	sendVaultAiMessage(input: {
		threadId?: string | null
		question: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<{
		thread: VaultAiThreadDetail
		userMessage: VaultAiMessage
		assistantMessage: VaultAiMessage
	}> {
		const targetId = input.threadId || 'new'
		return reqJson(`/api/vault-ai/threads/${encodeURIComponent(targetId)}/messages`, {
			method: 'POST',
			body: {
				question: input.question,
				...(input.mode ? { mode: input.mode } : {}),
				...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
				...(input.scope ? { scope: input.scope } : {}),
			},
		})
	}

	regenerateVaultAiMessage(
		threadId: string,
		options?: {
			messageId?: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<{
		thread: VaultAiThreadDetail
		assistantMessage: VaultAiMessage
	}> {
		return reqJson(`/api/vault-ai/threads/${encodeURIComponent(threadId)}/regenerate`, {
			method: 'POST',
			body: options ?? {},
		})
	}

	startCloudSyncLogin(endpoint?: string, returnTo = '/?view=sync&sync=connected'): void {
		if (typeof window === 'undefined') return
		const params = new URLSearchParams({
			origin: window.location.origin,
			returnTo,
		})
		if (endpoint?.trim()) {
			params.set('endpoint', endpoint.trim())
		}
		window.location.assign(`/api/sync/auth/start?${params.toString()}`)
	}

	fetchCloudSyncOverview(): Promise<CloudSyncOverviewPayload> {
		return reqJson('/api/sync/overview')
	}

	async triggerCloudSyncNow(): Promise<CloudSyncStatus> {
		return (await reqJson<{ status: CloudSyncStatus }>('/api/sync/now', { method: 'POST' })).status
	}

	logoutCloudSync(
		revokeRemote = true,
	): Promise<{ status: CloudSyncStatus; settings: PublicAppSettings }> {
		return reqJson('/api/sync/logout', { method: 'POST', body: { revokeRemote } })
	}

	async listCloudSyncDevices(): Promise<CloudSyncDevice[]> {
		return (await reqJson<{ devices: CloudSyncDevice[] }>('/api/sync/devices')).devices
	}

	revokeCloudSyncDevice(deviceId: string): Promise<{
		status: CloudSyncStatus
		settings: PublicAppSettings
		devices: CloudSyncDevice[]
	}> {
		return reqJson(`/api/sync/devices/${encodeURIComponent(deviceId)}/revoke`, {
			method: 'POST',
		})
	}

	async fetchWorkspaceStats(
		range: StatsRange,
		scene: MeetingScene | null,
	): Promise<WorkspaceUsageStats> {
		const params = new URLSearchParams({ range })
		if (scene) params.set('scene', scene)
		return (await reqJson<{ stats: WorkspaceUsageStats }>(`/api/stats?${params.toString()}`)).stats
	}

	async fetchMeetingUsage(meetingId: string): Promise<MeetingUsageSummary> {
		return (
			await reqJson<{ usage: MeetingUsageSummary }>(
				`/api/meetings/${encodeURIComponent(meetingId)}/usage`,
			)
		).usage
	}

	subscribeLiveEvents(handlers: LiveEventStreamHandlers): () => void {
		if (typeof window === 'undefined' || typeof WebSocket === 'undefined') {
			return () => {}
		}

		let disposed = false
		let ws: WebSocket | null = null
		let socketGen = 0
		let retryTimer: number | undefined
		let hasOpenedOnce = false
		let lastHiddenAtMs = 0

		const clearRetry = () => {
			if (retryTimer !== undefined) {
				window.clearTimeout(retryTimer)
				retryTimer = undefined
			}
		}

		const connect = () => {
			if (disposed) return
			clearRetry()
			if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
				return
			}
			const myGen = ++socketGen
			const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
			const socket = new WebSocket(`${proto}//${window.location.host}/api/ws`)
			ws = socket

			socket.onopen = () => {
				if (disposed || myGen !== socketGen) return
				const isReconnect = hasOpenedOnce
				hasOpenedOnce = true
				if (isReconnect) {
					handlers.onReconnect?.()
				}
			}

			socket.onmessage = (ev) => {
				if (disposed || myGen !== socketGen) return
				try {
					const parsed = JSON.parse(String(ev.data)) as LiveWsEvent
					handlers.onEvent(parsed)
				} catch {
					// Ignore malformed WS payloads
				}
			}

			socket.onclose = () => {
				if (myGen !== socketGen) return
				ws = null
				if (!disposed) {
					retryTimer = window.setTimeout(connect, 1500)
				}
			}
		}

		const onVisibilityOrWake = () => {
			if (disposed) return
			if (document.visibilityState === 'hidden') {
				lastHiddenAtMs = Date.now()
				return
			}
			const needsReconnect =
				!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)
			if (needsReconnect) {
				connect()
			}
			if (needsReconnect || (lastHiddenAtMs > 0 && Date.now() - lastHiddenAtMs >= 1000)) {
				lastHiddenAtMs = 0
				handlers.onReconnect?.()
			}
		}

		const onOnline = () => {
			if (disposed) return
			connect()
			handlers.onReconnect?.()
		}

		connect()
		document.addEventListener('visibilitychange', onVisibilityOrWake)
		window.addEventListener('focus', onVisibilityOrWake)
		window.addEventListener('online', onOnline)

		return () => {
			disposed = true
			socketGen += 1
			clearRetry()
			document.removeEventListener('visibilitychange', onVisibilityOrWake)
			window.removeEventListener('focus', onVisibilityOrWake)
			window.removeEventListener('online', onOnline)
			ws?.close()
			ws = null
		}
	}
}
