import { randomUUID } from 'node:crypto'
import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenPlatformConflictError, OpenPlatformNotFoundError } from '../shared/contextSections.ts'
import {
	extractAiHotwordsFromMetadata,
	extractDeterministicHotwordsFromBrief,
	type FormattedPreMeetingBrief,
	formatPreMeetingBriefForAi,
	mergeMeetingHotwords,
	parseExtractedHotwordsJson,
} from '../shared/meetingBrief.ts'
import { buildSpeakerDisplayForPerson, matchPersonInDirectory } from '../shared/peopleMatch.ts'
import type {
	ActionStatusPatch,
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	BatchActionStatusPatch,
	LiveWsEvent,
	MeetingDetail,
	MeetingSummary,
	PersonProfile,
	PostMeetingNotes,
	TranscriptTurn,
	UsageEventInput,
	UserAnnotation,
	WorkspaceDocument,
	WorkspaceEntity,
} from '../shared/types.ts'
import { buildLocalizedAsrTake, type LocalizedAsrTakeResult } from './compute/localizedAsr.ts'
import type { ClockPort } from './live/bus/clock.ts'
import type { TimelineStore } from './live/pipeline/timelineStore.ts'
import type { WorkspaceAgentController } from './live/pipeline/workspaceAgentFsm.ts'
import { isLoopbackLocalBatchProvider, type LlmProvider, type SttProvider } from './providers.ts'
import {
	type CutPlan,
	estimatePieceSpans,
	type MediaBlock,
	msToSamples,
	type SampleSpan,
	type TimelineClip,
	tokenizeLosslessPieces,
} from './timeline.ts'
import type { LlmTokenUsage } from './usageStats.ts'
import type { WorkspaceVault } from './vault.ts'
import { readWavDurationMs } from './wavWriter.ts'
import {
	formatMsClock,
	formatSpeakerWithEntities,
	resolveTargetSpeakerDisplay,
} from './workspaceTools.ts'

export interface ActiveSpeakerSessionView {
	speakerOverrides: Record<AudioTrack, Map<string, string>>
	lastRawSpeakerByTrack: Partial<Record<AudioTrack, string>>
	paused: boolean
}

export interface MeetingAuxServicesContext {
	readonly vault: WorkspaceVault
	readonly clock: ClockPort
	readonly timelineStore: TimelineStore
	readonly workspaceAgent: WorkspaceAgentController
	readonly getStt: () => SttProvider
	readonly getBatchStt?: () => Pick<
		SttProvider,
		'id' | 'modelName' | 'endpointUrl' | 'transcribeFile' | 'transcribeBuffer'
	> | null
	readonly resolveEffectiveDestinationPolicy?: (meetingId: string) => AudioDestinationPolicy
	readonly getLlm: () => LlmProvider
	readonly transcribeRepairClip?: (input: {
		wavBuffer: Buffer
		clipLo: number
		clipHi: number
		hotwords?: string[]
		signal?: AbortSignal
	}) => Promise<{ text: string; model?: string } | null>
	readonly isClosed: () => boolean
	readonly isDiscarded: (meetingId: string) => boolean
	readonly isRecordingActive: (meetingId: string) => boolean
	readonly hasSession: (meetingId: string) => boolean
	readonly getSpeakerSession: (meetingId: string) => ActiveSpeakerSessionView | undefined
	readonly isFinalizing: (meetingId: string) => boolean
	readonly getActiveCaptureGeneration: (meetingId: string) => number | undefined
	readonly resolveEffectiveSpeaker: (
		meetingId: string,
		track: AudioTrack,
		rawSpeaker: string,
		entities: readonly WorkspaceEntity[],
	) => string
	readonly markFinalizeFailed: (meetingId: string, failed: boolean) => void
	readonly runWithWriteLock: <T>(meetingId: string, fn: () => Promise<T> | T) => Promise<T>
	readonly emitWs: (event: LiveWsEvent) => void
	readonly emitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
	readonly recordUsage: (input: UsageEventInput) => void
}

interface TakePreviewRecord {
	previewId: string
	meetingId: string
	turnId: string
	expectedRevision: number
	originalText: string
	previewText: string
	clip: TimelineClip
	createdAtMs: number
}

export class MeetingAuxServices {
	private readonly ctx: MeetingAuxServicesContext
	private readonly activeHotwordExtractions = new Map<string, Promise<string[]>>()
	private readonly takePreviews = new Map<string, TakePreviewRecord>()
	private readonly regenerating = new Set<string>()

	constructor(ctx: MeetingAuxServicesContext) {
		this.ctx = ctx
	}

	isRegenerating(meetingId: string): boolean {
		return this.regenerating.has(meetingId)
	}

	clearMeetingState(meetingId: string): void {
		this.regenerating.delete(meetingId)
		for (const [key, preview] of this.takePreviews) {
			if (preview.meetingId === meetingId) this.takePreviews.delete(key)
		}
	}

	async closeAll(markDiscarded: (meetingId: string) => void): Promise<void> {
		const pendingHotwords = [...this.activeHotwordExtractions.values()]
		this.activeHotwordExtractions.clear()
		if (pendingHotwords.length > 0) {
			await Promise.allSettled(pendingHotwords)
		}
		for (const meetingId of this.regenerating) {
			markDiscarded(meetingId)
		}
		this.regenerating.clear()
	}

	getPreMeetingBrief(
		detail: Pick<MeetingSummary, 'id' | 'title' | 'agenda'> &
			Partial<Pick<MeetingSummary, 'description' | 'attendees'>>,
		maxContextChars = 3200,
	): FormattedPreMeetingBrief {
		const contextDoc = this.ctx.vault.readMeetingMarkdown(detail.id, 'context.md', {
			maxBytes: 24_000,
		})
		const contextDocs = this.ctx.vault.listMeetingDocs(detail.id, { kind: 'context' })
		const people = detail.attendees?.length ? this.ctx.vault.listPeople() : []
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
		const glossary = this.ctx.vault.getGlossary()
		if (!detail) return glossary
		const aiHotwords = extractAiHotwordsFromMetadata(detail.metadata)
		const contextDoc = detail.id
			? this.ctx.vault.readMeetingMarkdown(detail.id, 'context.md', { maxBytes: 24_000 })
			: null
		const contextDocs = detail.id
			? this.ctx.vault.listMeetingDocs(detail.id, { kind: 'context' })
			: []
		const people = detail.attendees?.length ? this.ctx.vault.listPeople() : []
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
		const detail = this.ctx.vault.getMeeting(meetingId)
		const hotwords = this.buildMeetingHotwords(detail)
		if (this.ctx.hasSession(meetingId)) {
			this.ctx.timelineStore.publishHotwordsUpdated(meetingId, hotwords)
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
		if (this.ctx.isClosed() || this.ctx.isDiscarded(meetingId)) return []
		const detail = this.ctx.vault.getMeeting(meetingId)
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

		const contextDoc = this.ctx.vault.readMeetingMarkdown(detail.id, 'context.md', {
			maxBytes: 24_000,
		})
		const contextDocs = this.ctx.vault.listMeetingDocs(detail.id, { kind: 'context' })
		const people = detail.attendees?.length ? this.ctx.vault.listPeople() : []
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

		const telemetryId = this.ctx.emitTelemetry({
			kind: 'workspace',
			status: 'running',
			label: '提取会议热词…',
			meetingId,
		})
		const t0 = performance.now()
		const llm = this.ctx.getLlm()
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
			this.ctx.recordUsage({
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
			this.ctx.recordUsage({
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
			this.ctx.emitTelemetry({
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
		if (this.ctx.isClosed() || this.ctx.isDiscarded(meetingId)) return merged

		if (merged.length > 0) {
			const updated = this.ctx.vault.updateMeetingAiHotwords(meetingId, merged, brief.fingerprint)
			if (updated) {
				this.ctx.emitWs({ type: 'meeting_status', meeting: updated })
			}
		}
		if (!failed) {
			this.ctx.emitTelemetry({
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
		const detail = this.ctx.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const cleanTarget = input.targetSpeaker.trim()
		if (!cleanTarget) {
			throw new Error('Target speaker is required')
		}

		const people = this.ctx.vault.listPeople()
		const explicitPerson = input.personId?.trim()
			? (this.ctx.vault.getPerson(input.personId.trim()) ?? null)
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

		const session = this.ctx.getSpeakerSession(meetingId)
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
				const lastRaw = session.lastRawSpeakerByTrack[input.track]?.trim() || ''
				const lastBase = lastRaw.replace(/\s*\([^)]*\)\s*$/, '').trim()
				const lastResolved = lastRaw
					? this.ctx.resolveEffectiveSpeaker(
							meetingId,
							input.track,
							lastRaw,
							detail.workspace.entities,
						)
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
				const persisted = this.ctx.timelineStore.commitTurnSpeakersBatch(
					meetingId,
					speakerUpdates,
					{
						deferDerived: Boolean(session && !session.paused),
						source: 'user',
						fenceReason: 'speaker_override',
					},
				)
				this.ctx.emitWs({ type: 'transcript_updated', meetingId, turns: persisted })
			}
		}

		if (session && touchedTail) {
			const trackOverrides = session.speakerOverrides[input.track]
			for (const key of overrideKeysToUpdate) {
				trackOverrides.set(key, targetDisplay)
			}
		}

		if (matchedPerson) {
			this.ctx.vault.linkPersonToMeeting(meetingId, matchedPerson.id)
			this.refreshSessionHotwords(meetingId)
		}

		return {
			meeting: this.ctx.vault.getMeeting(meetingId) as MeetingDetail,
			updatedCount,
			targetSpeaker: targetDisplay,
			...(matchedPerson ? { matchedPerson } : {}),
		}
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
		const detail = this.ctx.vault.getMeeting(meetingId)
		if (!detail) return { ok: false, error: 'MEETING_NOT_FOUND' }
		if (this.ctx.isRecordingActive(meetingId)) return { ok: false, error: 'RECORDING_ACTIVE' }

		const expectedRevision = detail.transcriptRevision ?? 0
		const timeline = this.ctx.vault.loadMeetingTimeline(meetingId)
		const fencedTurnIds = this.ctx.vault.getFencedTurnIds(meetingId)
		const targetTurn = detail.turns.find((t) => t.id === turnId)
		if (!targetTurn) return { ok: false, error: 'ROW_NOT_FOUND' }

		const targetLoSample = Math.max(0, Math.round((targetTurn.startMs / 1000) * 16_000))
		const targetHiSample = Math.max(
			targetLoSample + 1,
			Math.round((targetTurn.endMs / 1000) * 16_000),
		)
		const effectivePolicy =
			this.ctx.resolveEffectiveDestinationPolicy?.(meetingId) ??
			(this.ctx.vault.hasMeetingLocalOnlyPolicy(meetingId) ? 'local_only' : 'cloud_allowed')
		const hasJournalRecords = this.ctx.vault.getCaptureJournalState(meetingId).hasAnyRecord
		const cloudAllowedForTurn =
			effectivePolicy === 'cloud_allowed' &&
			this.ctx.vault.isCloudAudioAllowedForMeeting(meetingId, {
				track: targetTurn.track,
				loSample: targetLoSample,
				hiSample: targetHiSample,
				requirePositiveJournal: true,
			})
		const repairClipAllowed =
			effectivePolicy === 'cloud_allowed' &&
			!this.ctx.vault.hasMeetingLocalOnlyPolicy(meetingId) &&
			(!hasJournalRecords || cloudAllowedForTurn)
		const hotwords = this.buildMeetingHotwords(detail)
		const transcribeClip = this.ctx.transcribeRepairClip
			? !repairClipAllowed
				? null
				: async (req: { wavBuffer: Buffer; clipLo: number; clipHi: number }) => {
						const curPolicy =
							this.ctx.resolveEffectiveDestinationPolicy?.(meetingId) ??
							(this.ctx.vault.hasMeetingLocalOnlyPolicy(meetingId) ? 'local_only' : 'cloud_allowed')
						if (
							curPolicy !== 'cloud_allowed' ||
							this.ctx.vault.hasMeetingLocalOnlyPolicy(meetingId) ||
							(hasJournalRecords &&
								!this.ctx.vault.isCloudAudioAllowedForMeeting(meetingId, {
									track: targetTurn.track,
									loSample: req.clipLo,
									hiSample: req.clipHi,
									requirePositiveJournal: true,
								}))
						) {
							throw new Error('CLOUD_AUDIO_DENIED')
						}
						const res = await this.ctx.transcribeRepairClip?.({ ...req, hotwords })
						if (!res) throw new Error('transcribeRepairClip unavailable')
						return res
					}
			: (() => {
					const stt = this.ctx.getBatchStt?.() ?? this.ctx.getStt()
					if (!stt?.transcribeFile) return null
					const isVerifiedLocal = isLoopbackLocalBatchProvider(stt)
					if (!cloudAllowedForTurn && !isVerifiedLocal) return null
					const transcribeFile = stt.transcribeFile.bind(stt)
					return async (req: { wavBuffer: Buffer; clipLo: number; clipHi: number }) => {
						const curPolicy =
							this.ctx.resolveEffectiveDestinationPolicy?.(meetingId) ??
							(this.ctx.vault.hasMeetingLocalOnlyPolicy(meetingId) ? 'local_only' : 'cloud_allowed')
						if (
							!isVerifiedLocal &&
							(curPolicy !== 'cloud_allowed' ||
								!this.ctx.vault.isCloudAudioAllowedForMeeting(meetingId, {
									track: targetTurn.track,
									loSample: req.clipLo,
									hiSample: req.clipHi,
									requirePositiveJournal: true,
								}))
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
				wavPath: this.ctx.vault.audioPath(detail.dirName, targetTurn.track),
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

		return this.ctx.runWithWriteLock(meetingId, () => {
			if (this.ctx.isRecordingActive(meetingId)) {
				throw new OpenPlatformConflictError(
					'RECORDING_ACTIVE',
					'Cannot apply localized ASR take while recording is active',
				)
			}
			const latest = this.ctx.vault.getMeeting(meetingId)
			if (!latest) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			const entities = latest.workspace.entities
			const edited = this.ctx.vault.applyTimelineClipEdits(meetingId, {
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
			this.ctx.timelineStore.publishTurnFenced({
				meetingId,
				turnIds: [preview.turnId],
				reason: 'user_edit',
			})
			this.ctx.emitWs({ type: 'transcript_updated', meetingId, turns: edited.turns })
			return {
				ok: true as const,
				meetingId,
				turnId: preview.turnId,
				revision: edited.revision,
				turns: edited.turns,
			}
		})
	}

	async recoverEmptyRemoteTranscriptIfAvailable(
		meetingId: string,
		captureGen?: number,
	): Promise<void> {
		const stt = this.ctx.getBatchStt?.() ?? this.ctx.getStt()
		if (!stt.transcribeFile) return
		const isVerifiedLocal = isLoopbackLocalBatchProvider(stt)
		const detail = this.ctx.vault.getMeeting(meetingId)
		if (!detail || (detail.mode !== 'dual' && detail.mode !== 'remote')) return
		if (detail.turns.some((t) => t.track === 'remote')) return
		const beforeTranscriptRev = detail.transcriptRevision ?? 0

		const remoteWav = this.ctx.vault.audioPath(detail.dirName, 'remote')
		if (!existsSync(remoteWav)) return
		const wavSize = statSync(remoteWav).size
		if (wavSize <= 1600) return
		const wavSamples = Math.max(0, Math.floor((wavSize - 44) / 2))
		const effectivePolicy =
			this.ctx.resolveEffectiveDestinationPolicy?.(meetingId) ??
			(this.ctx.vault.hasMeetingLocalOnlyPolicy(meetingId) ? 'local_only' : 'cloud_allowed')
		if (
			!isVerifiedLocal &&
			(effectivePolicy !== 'cloud_allowed' ||
				!this.ctx.vault.isCloudAudioAllowedForMeeting(meetingId, {
					track: 'remote',
					wavSamples,
					requirePositiveJournal: true,
					allowUnresolvedRecovery: true,
				}))
		) {
			return
		}
		if (wavSize > 25 * 1024 * 1024) {
			this.ctx.emitTelemetry({
				kind: 'stt',
				status: 'fallback',
				label: '跳过远端空稿恢复',
				detail: `远端音频 ${(wavSize / (1024 * 1024)).toFixed(1)} MB 超出单次直传上限`,
				model: stt.id,
				meetingId,
			})
			return
		}

		const telemetryId = this.ctx.emitTelemetry({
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
			this.ctx.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'ok',
				label: '远端逐字稿已恢复',
				detail: `${phrases.length} 段`,
				model: stt.id,
				latencyMs,
				meetingId,
			})
			this.ctx.recordUsage({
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

			await this.ctx.runWithWriteLock(meetingId, () => {
				if (this.ctx.isDiscarded(meetingId)) return
				if (
					captureGen !== undefined &&
					this.ctx.getActiveCaptureGeneration(meetingId) !== captureGen
				) {
					return
				}
				const latest = this.ctx.vault.getMeeting(meetingId)
				if (!latest || (latest.transcriptRevision ?? 0) !== beforeTranscriptRev) return
				if (latest.turns.some((t) => t.track === 'remote')) return

				const defaultRemoteSpeaker = formatSpeakerWithEntities('远端', latest.workspace.entities)
				let nextBlockSeq = this.ctx.vault.getMaxMediaBlockSeq(meetingId)
				let nextPiece = this.ctx.vault.getTrackNextPieceIndex(meetingId, 'remote')
				const nextRegion = this.ctx.vault.getTrackNextRegion(meetingId, 'remote')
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
					this.ctx.vault.admitLiveBlocksBatch(meetingId, batchEntries)
				}
				const refreshed = this.ctx.vault.getMeeting(meetingId)
				if (refreshed) {
					this.ctx.emitWs({ type: 'transcript_updated', meetingId, turns: refreshed.turns })
				}
			})
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.ctx.emitTelemetry({
				id: telemetryId,
				kind: 'stt',
				status: 'fallback',
				label: '保留现有逐字稿',
				detail: err instanceof Error ? err.message : undefined,
				model: stt.id,
				latencyMs,
				meetingId,
			})
			this.ctx.recordUsage({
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

	async toggleActionItem(meetingId: string, actionId: string): Promise<MeetingDetail> {
		const res = await this.ctx.runWithWriteLock(meetingId, () => {
			const detail = this.ctx.vault.getMeeting(meetingId)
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
			return this.ctx.vault.setActionItemStatus(meetingId, actionId, !existing.done)
		})
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.ctx.emitWs({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.ctx.emitWs({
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
		const res = await this.ctx.runWithWriteLock(meetingId, () =>
			this.ctx.vault.setActionItemStatus(meetingId, actionId, input),
		)
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.ctx.emitWs({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.ctx.emitWs({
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
		const res = await this.ctx.runWithWriteLock(meetingId, () =>
			this.ctx.vault.batchSetActionItemsStatus(meetingId, patch),
		)
		if (res.changed) {
			if (res.workspaceUpdated) {
				this.ctx.emitWs({ type: 'workspace_updated', meetingId, workspace: res.meeting.workspace })
			}
			if (res.notesUpdated) {
				this.ctx.emitWs({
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
		const detail = this.ctx.vault.getMeeting(input.meetingId)
		if (!detail) throw new Error(`Meeting not found: ${input.meetingId}`)

		const annotation: UserAnnotation = {
			id: `ann-${this.ctx.clock.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			meetingId: input.meetingId,
			scope: input.scope,
			targetId: input.targetId || 'summary',
			quote: input.quote.trim(),
			note: input.note.trim(),
			status: 'pending',
			createdAt: new Date(this.ctx.clock.now()).toISOString(),
		}
		this.ctx.workspaceAgent.enqueueAnnotation(input.meetingId, annotation, true)
		this.ctx.timelineStore.submitAnnotation(input.meetingId, annotation)
		this.ctx.emitWs({ type: 'annotation_updated', meetingId: input.meetingId, annotation })
		return annotation
	}

	async regeneratePostMeetingNotes(meetingId: string, focus?: string): Promise<MeetingDetail> {
		const snapshot = await this.ctx.runWithWriteLock(meetingId, () => {
			const detail = this.ctx.vault.getMeeting(meetingId)
			if (!detail) {
				throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
			}
			if (
				detail.status !== 'completed' ||
				this.ctx.isRecordingActive(meetingId) ||
				this.ctx.hasSession(meetingId) ||
				this.ctx.isFinalizing(meetingId)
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
			const { notes, synthesized } = await this.ctx.workspaceAgent.synthesizePostMeetingNotes(
				snapshot.detail,
				focus,
			)
			return await this.ctx.runWithWriteLock(meetingId, () => {
				const latest = this.ctx.vault.getMeeting(meetingId)
				if (
					latest?.status !== 'completed' ||
					this.ctx.isDiscarded(meetingId) ||
					this.ctx.isRecordingActive(meetingId) ||
					this.ctx.hasSession(meetingId) ||
					this.ctx.isFinalizing(meetingId) ||
					(latest.notesRevision ?? 0) !== snapshot.beforeNotesRev
				) {
					throw new OpenPlatformConflictError(
						'MEETING_STATE_CHANGED',
						'Meeting state changed during notes regeneration',
					)
				}
				if (synthesized) {
					this.ctx.vault.saveNotes(meetingId, notes, { clearNotesStale: true })
					this.ctx.markFinalizeFailed(meetingId, false)
				} else {
					this.ctx.vault.saveNotes(meetingId, notes, { setNotesStale: true })
					this.ctx.markFinalizeFailed(meetingId, true)
				}
				const updated = this.ctx.vault.getMeeting(meetingId)
				if (!updated) throw new Error(`Meeting not found after regenerate: ${meetingId}`)
				this.ctx.emitWs({
					type: 'notes_updated',
					meetingId,
					notes: updated.notes,
					...(updated.notesRevision !== undefined ? { notesRevision: updated.notesRevision } : {}),
				})
				this.ctx.emitWs({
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
}

export type { PostMeetingNotes }
