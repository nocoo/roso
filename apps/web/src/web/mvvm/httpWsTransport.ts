import { SubstrateHttpError } from '../../shared/substrateContract.ts'
import type {
	AggregatedActionItem,
	AudioIntelHealth,
	AudioTrack,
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

	async fetchLiveHealth(signal?: AbortSignal): Promise<LiveHealthPayload> {
		const res = await fetch('/api/live', signal ? { signal } : undefined)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as LiveHealthPayload
	}

	async listMeetings(query?: string, signal?: AbortSignal): Promise<MeetingSummary[]> {
		const clean = query?.trim() ?? ''
		const qs = clean ? `?q=${encodeURIComponent(clean)}` : ''
		const res = await fetch(`/api/meetings${qs}`, signal ? { signal } : undefined)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meetings: MeetingSummary[] }
		return data.meetings
	}

	async getMeetingDetail(id: string, signal?: AbortSignal): Promise<MeetingDetail> {
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(id)}`,
			signal ? { signal } : undefined,
		)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async createMeeting(input: {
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
		const res = await fetch('/api/meetings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async startMeeting(id: string): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/start`, { method: 'POST' })
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async pauseMeeting(id: string): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/pause`, { method: 'POST' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async resumeMeeting(id: string): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/resume`, { method: 'POST' })
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async endMeeting(id: string): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/end?async=1`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async discardMeeting(id: string): Promise<void> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/discard`, { method: 'POST' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
	}

	async deleteMeeting(id: string): Promise<void> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}`, { method: 'DELETE' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
	}

	async patchMeeting(id: string, patch: Record<string, unknown>): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async keepAliveMeeting(id: string): Promise<void> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/keep-alive`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
	}

	async updateMeetingMode(id: string, mode: RecordingMode): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/mode`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ mode }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async updateMeetingTranslation(
		id: string,
		patch: Partial<TranslationSettings>,
	): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/translation`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async updateMeetingLiveTranslate(
		id: string,
		patch: UpdateMeetingLiveTranslateInput,
	): Promise<MeetingLiveTranslateState> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/live-translate`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { state: MeetingLiveTranslateState }
		return data.state
	}

	async flushMeetingLiveTranslate(id: string): Promise<MeetingLiveTranslateState> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/live-translate/flush`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { state: MeetingLiveTranslateState }
		return data.state
	}

	async overrideLiveSpeaker(
		id: string,
		input: SpeakerOverrideInput,
	): Promise<SpeakerOverrideResult> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/speaker-override`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as SpeakerOverrideResult
	}

	async linkPersonToMeeting(meetingId: string, personId: string): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/attendees/link`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ personId }),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async regenerateNotes(meetingId: string, focus?: string): Promise<MeetingDetail> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/regenerate-notes`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(focus ? { focus } : {}),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async fetchMeetingContextMarkdown(meetingId: string): Promise<string> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/markdown/context.md`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { content: string }
		return data.content
	}

	async listMeetingDocuments(
		meetingId: string,
		kind?: MeetingDocKind,
	): Promise<MeetingDocSummary[]> {
		const qs = kind ? `?kind=${encodeURIComponent(kind)}` : ''
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/documents${qs}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { docs: MeetingDocSummary[] }
		return data.docs
	}

	async getMeetingDocument(meetingId: string, slug: string): Promise<MeetingDocRecord> {
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
		)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { doc: MeetingDocRecord }
		return data.doc
	}

	async putMeetingDocument(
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
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
			},
		)
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as { created: boolean; changed: boolean; doc: MeetingDocRecord }
	}

	async deleteMeetingDocument(
		meetingId: string,
		slug: string,
		ifMatchRevision: number,
	): Promise<void> {
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}?ifMatchRevision=${ifMatchRevision}`,
			{ method: 'DELETE' },
		)
		if (!res.ok) throw new Error(await readErrorMessage(res))
	}

	async inspectMeetingAudio(meetingId: string): Promise<MeetingAudioInfo> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/audio`)
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as { message?: string; error?: string }
			throw new SubstrateHttpError(
				res.status,
				errBody.error || `HTTP_${res.status}`,
				errBody.message || errBody.error || `HTTP ${res.status}`,
			)
		}
		return (await res.json()) as MeetingAudioInfo
	}

	async computeMeetingTranscribe(
		meetingId: string,
		input: { track: AudioTrack; engine: ComputeTranscribeEngine },
		signal?: AbortSignal,
	): Promise<ComputeTranscribeResult> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/compute/transcribe`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
			...(signal ? { signal } : {}),
		})
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as {
				message?: string
				error?: string
				details?: unknown
			}
			throw new SubstrateHttpError(
				res.status,
				errBody.error || `HTTP_${res.status}`,
				errBody.message || errBody.error || `HTTP ${res.status}`,
				{ details: errBody.details },
			)
		}
		return (await res.json()) as ComputeTranscribeResult
	}

	async computeFuseTranscript(
		meetingId: string,
		input: {
			track: AudioTrack
			candidates: Array<{ engine: ComputeTranscribeEngine; phrases: ComputeTranscribePhrase[] }>
			baseTurns: TranscriptTurn[]
			locale: 'zh' | 'en'
		},
		signal?: AbortSignal,
	): Promise<{ turns: TranscriptTurn[]; fallbackUsed: boolean }> {
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/compute/fuse-transcript`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(input),
				...(signal ? { signal } : {}),
			},
		)
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as { message?: string; error?: string }
			throw new SubstrateHttpError(
				res.status,
				errBody.error || `HTTP_${res.status}`,
				errBody.message || errBody.error || `HTTP ${res.status}`,
			)
		}
		return (await res.json()) as { turns: TranscriptTurn[]; fallbackUsed: boolean }
	}

	async getMeetingTranscriptRevision(
		meetingId: string,
	): Promise<{ revision: number; turns: TranscriptTurn[] }> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/transcript?limit=5000`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { revision: number; turns: TranscriptTurn[] }
	}

	async putMeetingTranscript(
		meetingId: string,
		payload: {
			ifMatchRevision: number
			completeSnapshot: true
			turns: TranscriptTurn[]
		},
	): Promise<{ revision: number; turns: TranscriptTurn[] }> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/transcript`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		})
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as {
				message?: string
				error?: string
				currentRevision?: number
			}
			throw new SubstrateHttpError(
				res.status,
				errBody.error || `HTTP_${res.status}`,
				errBody.message || errBody.error || `HTTP ${res.status}`,
				{
					...(typeof errBody.currentRevision === 'number'
						? { currentRevision: errBody.currentRevision }
						: {}),
				},
			)
		}
		return (await res.json()) as { revision: number; turns: TranscriptTurn[] }
	}

	async fetchActions(options?: {
		status?: 'open' | 'done' | 'all'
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
		const res = await fetch(`/api/actions${qs ? `?${qs}` : ''}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { actions: AggregatedActionItem[]; total: number }
	}

	async setActionStatus(
		meetingId: string,
		actionId: string,
		done: boolean,
	): Promise<{ meeting?: MeetingDetail }> {
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/actions/${encodeURIComponent(actionId)}`,
			{
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ done }),
			},
		)
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as { meeting?: MeetingDetail }
	}

	async toggleAction(meetingId: string, actionId: string): Promise<MeetingDetail> {
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/actions/${encodeURIComponent(actionId)}/toggle`,
			{ method: 'POST' },
		)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meeting: MeetingDetail }
		return data.meeting
	}

	async submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(input.meetingId)}/annotations`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				scope: input.scope,
				targetId: input.targetId,
				quote: input.quote,
				note: input.note,
			}),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { annotation: UserAnnotation }
		return data.annotation
	}

	async askCopilot(meetingId: string, question: string): Promise<string> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/copilot`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ question }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { answer: string }
		return data.answer
	}

	async createTag(input: {
		name: string
		color?: TagColor
	}): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }> {
		const res = await fetch('/api/tags', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { tag: WorkspaceTag; tags: WorkspaceTag[] }
	}

	async updateTag(
		tagId: string,
		patch: { name?: string; color?: TagColor },
	): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }> {
		const res = await fetch(`/api/tags/${encodeURIComponent(tagId)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as { tag: WorkspaceTag; tags: WorkspaceTag[] }
	}

	async reorderTags(ids: string[]): Promise<WorkspaceTag[]> {
		const res = await fetch('/api/tags/reorder', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ids }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { tags: WorkspaceTag[] }
		return data.tags
	}

	async deleteTag(tagId: string): Promise<WorkspaceTag[]> {
		const res = await fetch(`/api/tags/${encodeURIComponent(tagId)}`, { method: 'DELETE' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { tags: WorkspaceTag[] }
		return data.tags
	}

	async createSeries(input: {
		name: string
		color?: TagColor
		description?: string
	}): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }> {
		const res = await fetch('/api/series', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { seriesItem: MeetingSeries; series: MeetingSeries[] }
	}

	async updateSeries(
		seriesId: string,
		patch: { name?: string; color?: TagColor; description?: string },
	): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }> {
		const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as { seriesItem: MeetingSeries; series: MeetingSeries[] }
	}

	async deleteSeries(seriesId: string): Promise<MeetingSeries[]> {
		const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}`, { method: 'DELETE' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { series: MeetingSeries[] }
		return data.series
	}

	async upsertPerson(
		input: UpsertPersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		const res = await fetch('/api/people', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as { person: PersonProfile; people: PersonProfile[] }
	}

	async updatePerson(
		personId: string,
		patch: UpdatePersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		const res = await fetch(`/api/people/${encodeURIComponent(personId)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as { person: PersonProfile; people: PersonProfile[] }
	}

	async deletePerson(personId: string): Promise<PersonProfile[]> {
		const res = await fetch(`/api/people/${encodeURIComponent(personId)}`, { method: 'DELETE' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { people: PersonProfile[] }
		return data.people
	}

	async mergePeople(
		sourceId: string,
		targetId: string,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		const res = await fetch(`/api/people/${encodeURIComponent(sourceId)}/merge`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ targetId }),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		return (await res.json()) as { person: PersonProfile; people: PersonProfile[] }
	}

	async runPlugin(input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
		async?: boolean
	}): Promise<PluginRunRecord> {
		const res = await fetch(`/api/plugins/${encodeURIComponent(input.pluginId)}/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: input.commandId,
				scope: input.scope,
				meetingIds: input.meetingIds,
				...(input.inputs ? { inputs: input.inputs } : {}),
				...(input.async !== undefined ? { async: input.async } : {}),
			}),
		})
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const data = (await res.json()) as { run: PluginRunRecord }
		return data.run
	}

	async getPluginRun(runId: string): Promise<PluginRunRecord | null> {
		const res = await fetch(`/api/plugins/runs/${encodeURIComponent(runId)}`)
		if (!res.ok) return null
		const data = (await res.json().catch(() => null)) as { run?: PluginRunRecord } | null
		return data?.run ?? null
	}

	async cancelPluginRun(runId: string): Promise<PluginRunRecord | null> {
		const res = await fetch(`/api/plugins/runs/${encodeURIComponent(runId)}/cancel`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { run?: PluginRunRecord | null }
		return data.run ?? null
	}

	async fetchWhiteboardArtifact(
		meetingId: string,
		runId: string,
		signal?: AbortSignal,
	): Promise<WhiteboardArtifact> {
		const res = await fetch(
			`/api/meetings/${encodeURIComponent(meetingId)}/whiteboard/${encodeURIComponent(runId)}`,
			signal ? { signal } : undefined,
		)
		if (!res.ok) throw new Error(await readErrorMessage(res))
		const json = (await res.json()) as unknown
		const parsed = WhiteboardArtifactSchema.safeParse(json)
		if (!parsed.success) {
			throw new Error('WHITEBOARD_SCHEMA_MISMATCH')
		}
		return parsed.data
	}

	async revealArtifact(relPath: string): Promise<{ ok: boolean; fullPath: string }> {
		const res = await fetch('/api/artifacts/reveal', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: relPath }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { ok: boolean; fullPath: string }
	}

	async saveSettings(patch: SaveSettingsPatch): Promise<{
		settings: PublicAppSettings
		audioIntel?: AudioIntelHealth
		cloudSync?: CloudSyncStatus
		plugins?: Array<PluginManifest & { enabled: boolean }>
	}> {
		const res = await fetch('/api/settings', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as {
			settings: PublicAppSettings
			audioIntel?: AudioIntelHealth
			cloudSync?: CloudSyncStatus
		}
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
		const res = await fetch('/api/glossary', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ terms }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { terms: string[] }
		return data.terms
	}

	async rebuildIndex(): Promise<{ rebuiltMeetings: number }> {
		const res = await fetch('/api/workspace/rebuild', { method: 'POST' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { rebuiltMeetings: number }
	}

	async searchVault(
		query: string,
		scope: SearchScope = 'all',
		signal?: AbortSignal,
	): Promise<VaultSearchHit[]> {
		const clean = query.trim()
		if (!clean) return []
		const qs = `?q=${encodeURIComponent(clean)}&scope=${encodeURIComponent(scope)}&limit=20`
		const res = await fetch(`/api/search${qs}`, signal ? { signal } : undefined)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { hits: VaultSearchHit[] }
		return data.hits
	}

	async getVaultAiThread(threadId: string, signal?: AbortSignal): Promise<VaultAiThreadDetail> {
		const res = await fetch(
			`/api/vault-ai/threads/${encodeURIComponent(threadId)}`,
			signal ? { signal } : undefined,
		)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { thread: VaultAiThreadDetail }
		return data.thread
	}

	async createVaultAiThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<VaultAiThreadDetail> {
		const res = await fetch('/api/vault-ai/threads', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input ?? {}),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { thread: VaultAiThreadDetail }
		return data.thread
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
		const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(threadId)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { thread: VaultAiThreadDetail }
		return data.thread
	}

	async deleteVaultAiThread(threadId: string): Promise<void> {
		const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(threadId)}`, {
			method: 'DELETE',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
	}

	async sendVaultAiMessage(input: {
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
		const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(targetId)}/messages`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				question: input.question,
				...(input.mode ? { mode: input.mode } : {}),
				...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
				...(input.scope ? { scope: input.scope } : {}),
			}),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as {
			thread: VaultAiThreadDetail
			userMessage: VaultAiMessage
			assistantMessage: VaultAiMessage
		}
	}

	async regenerateVaultAiMessage(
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
		const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(threadId)}/regenerate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(options ?? {}),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as {
			thread: VaultAiThreadDetail
			assistantMessage: VaultAiMessage
		}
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

	async fetchCloudSyncOverview(): Promise<CloudSyncOverviewPayload> {
		const res = await fetch('/api/sync/overview')
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as CloudSyncOverviewPayload
	}

	async triggerCloudSyncNow(): Promise<CloudSyncStatus> {
		const res = await fetch('/api/sync/now', { method: 'POST' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { status: CloudSyncStatus }
		return data.status
	}

	async logoutCloudSync(
		revokeRemote = true,
	): Promise<{ status: CloudSyncStatus; settings: PublicAppSettings }> {
		const res = await fetch('/api/sync/logout', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ revokeRemote }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { status: CloudSyncStatus; settings: PublicAppSettings }
	}

	async listCloudSyncDevices(): Promise<CloudSyncDevice[]> {
		const res = await fetch('/api/sync/devices')
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { devices: CloudSyncDevice[] }
		return data.devices
	}

	async revokeCloudSyncDevice(deviceId: string): Promise<{
		status: CloudSyncStatus
		settings: PublicAppSettings
		devices: CloudSyncDevice[]
	}> {
		const res = await fetch(`/api/sync/devices/${encodeURIComponent(deviceId)}/revoke`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as {
			status: CloudSyncStatus
			settings: PublicAppSettings
			devices: CloudSyncDevice[]
		}
	}

	async fetchWorkspaceStats(
		range: StatsRange,
		scene: MeetingScene | null,
	): Promise<WorkspaceUsageStats> {
		const params = new URLSearchParams({ range })
		if (scene) params.set('scene', scene)
		const res = await fetch(`/api/stats?${params.toString()}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { stats: WorkspaceUsageStats }
		return data.stats
	}

	async fetchMeetingUsage(meetingId: string): Promise<MeetingUsageSummary> {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/usage`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { usage: MeetingUsageSummary }
		return data.usage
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
