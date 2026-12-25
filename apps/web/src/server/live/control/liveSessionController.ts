import { OpenPlatformConflictError } from '../../../shared/contextSections.ts'
import {
	clampLiveTranslateVolume,
	normalizeLiveTranslateLanguage,
	normalizeLiveTranslateOutputRoute,
	normalizeLiveTranslateProfile,
	normalizeLiveTranslateSourceTrack,
	normalizeLiveTranslateVoice,
} from '../../../shared/liveTranslate.ts'
import { sanitizeSpeakerLabel } from '../../../shared/peopleMatch.ts'
import { shouldTranslateText } from '../../../shared/translationPolicy.ts'
import type {
	AiTelemetryEntry,
	AudioDestinationPolicy,
	AudioTrack,
	LiveTranslateSettings,
	LiveWsEvent,
	MeetingDetail,
	MeetingLifecycleFlags,
	MeetingStatus,
	MeetingSummary,
	PostMeetingNotes,
	RecordingMode,
	RosoProgressState,
	TranscriptTurn,
	TranslationSettings,
	WorkspaceEntity,
} from '../../../shared/types.ts'
import { isPostMeetingNotesPopulated } from '../../../shared/workspaceMarkdown.ts'
import { ROOM_MIC_UNKNOWN_SPEAKER } from '../../compute/batchWindowPlanner.ts'
import type { LiveBatchProvider, SttProvider } from '../../providers.ts'
import type { WorkspaceVault } from '../../vault.ts'
import { IncrementalWavWriter, readWavDurationMs } from '../../wavWriter.ts'
import {
	formatMsClock,
	formatSpeakerWithEntities,
	isCrossTrackEcho,
	resolveTargetSpeakerDisplay,
} from '../../workspaceTools.ts'
import type { ClockPort } from '../bus/clock.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type {
	CalibrationCompletedInfo,
	CalibrationWorkerController,
} from '../pipeline/calibrationWorkerFsm.ts'
import type { ParalinguisticsWorkerController } from '../pipeline/paralinguisticsWorkerFsm.ts'
import type { StopGapRecoveryController } from '../pipeline/stopGapRecoveryFsm.ts'
import {
	computeTimelineWindowHash,
	type SettledRealtimeProposalResult,
	type TimelineStore,
} from '../pipeline/timelineStore.ts'
import type { TranslationWorkerController } from '../pipeline/translationWorkerFsm.ts'
import type { TurnLifecycleTracker } from '../pipeline/turnLifecycleTracker.ts'
import type { WorkspaceAgentController } from '../pipeline/workspaceAgentFsm.ts'
import { type AudioIngestController, isTrackEnabledInMode } from '../realtime/audioIngestFsm.ts'
import type { DiarizerController } from '../realtime/diarizerFsm.ts'
import type {
	LiveStageCaption,
	LiveStageProjectionController,
} from '../realtime/liveStageProjection.ts'
import type { LiveTranslateController } from '../realtime/liveTranslateFsm.ts'
import type { StreamSttController } from '../realtime/streamSttFsm.ts'
import type { TrackAdmissionController } from '../realtime/trackAdmissionFsm.ts'
import type { AutoEndGuardController } from './autoEndGuardFsm.ts'
import type { SessionLifecycleController } from './sessionLifecycleFsm.ts'

export interface ActiveSession {
	meetingId: string
	sessionEpoch: number
	captureGeneration: number
	destinationPolicy: AudioDestinationPolicy
	mode: RecordingMode
	startedAtMs: number
	accumulatedMs: number
	paused: boolean
	turnSeq: number
	dirtyTurnsSinceTick: number
	diarTrack: AudioTrack
	speakerOverrides: Record<AudioTrack, Map<string, string>>
	lastRawSpeakerByTrack: Partial<Record<AudioTrack, string>>
	lastRemoteInterim: { text: string; updatedAtMs: number } | null
}

export interface ActiveCaptureToken {
	generation: number
	phase: 'starting' | 'recording' | 'paused' | 'draining' | 'finalizing'
	endPromise?: Promise<MeetingDetail>
}

export interface LiveSessionControllerDeps {
	readonly vault: WorkspaceVault
	readonly clock: ClockPort
	readonly pipelineBus: PipelineBus
	readonly sessionLifecycle: SessionLifecycleController
	readonly timelineStore: TimelineStore
	readonly turnTracker: TurnLifecycleTracker
	readonly autoEndGuard: AutoEndGuardController
	readonly audioIngest: AudioIngestController
	readonly streamStt: StreamSttController
	readonly diarizer: DiarizerController
	readonly liveStage: LiveStageProjectionController
	readonly trackAdmission: TrackAdmissionController
	readonly liveTranslate: LiveTranslateController
	readonly calibrationWorker: CalibrationWorkerController
	readonly stopGapRecovery: StopGapRecoveryController
	readonly translationWorker: TranslationWorkerController
	readonly paralinguisticsWorker: ParalinguisticsWorkerController
	readonly workspaceAgent: WorkspaceAgentController
	readonly getStt: () => SttProvider
	readonly getLiveTranslateDefaults?: () => LiveTranslateSettings
	readonly resolveEffectiveDestinationPolicy: (meetingId: string) => AudioDestinationPolicy
	readonly resolveLiveBatchProvider: (
		policy: AudioDestinationPolicy,
		stt: SttProvider,
	) => LiveBatchProvider | null
	readonly buildMeetingHotwords: (detail?: MeetingDetail | null) => string[]
	readonly triggerExtractMeetingHotwords: (meetingId: string) => void
	readonly recoverEmptyRemoteTranscriptIfAvailable: (
		meetingId: string,
		captureGen?: number,
	) => Promise<void>
	readonly isRegenerating: (meetingId: string) => boolean
	readonly emitWs: (event: LiveWsEvent) => void
	readonly emitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
}

export class LiveSessionController {
	private readonly deps: LiveSessionControllerDeps
	readonly sessions = new Map<string, ActiveSession>()
	readonly activeCaptures = new Map<string, ActiveCaptureToken>()
	readonly finalizing = new Map<string, Promise<void>>()
	readonly discarded = new Set<string>()
	readonly finalizeFailed = new Set<string>()
	private readonly lifecycleLocks = new Map<string, Promise<void>>()
	private captureGenerationSeq = 0

	constructor(deps: LiveSessionControllerDeps) {
		this.deps = deps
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

	isRecordingActive(meetingId: string): boolean {
		return this.activeCaptures.has(meetingId)
	}

	enforceDestinationPolicyTightening(nextPolicy: AudioDestinationPolicy): void {
		if (nextPolicy !== 'local_only') return
		const impactedIds = new Set<string>([
			...this.sessions.keys(),
			...this.activeCaptures.keys(),
			...this.finalizing.keys(),
		])
		for (const meetingId of impactedIds) {
			this.deps.vault.markMeetingLocalOnlyPolicy(meetingId)
			const sess = this.sessions.get(meetingId)
			if (sess) {
				sess.destinationPolicy = 'local_only'
			}
			this.deps.audioIngest.setDestinationPolicy(meetingId, 'local_only')
			this.deps.trackAdmission.setDestinationPolicy(meetingId, 'local_only')
			void this.deps.streamStt.enforceLocalOnlyPolicy(meetingId).catch(() => {})
			this.deps.diarizer.enforcePolicyTightening(meetingId)
			this.deps.liveTranslate.dispatch(meetingId, { type: 'privacy_blocked' })
			this.deps.calibrationWorker.enforceLocalOnlyPolicy(meetingId)
			this.deps.stopGapRecovery.enforceLocalOnlyPolicy(meetingId)
			this.deps.paralinguisticsWorker.abortMeeting(meetingId)
			this.deps.emitTelemetry({
				kind: 'batch',
				status: 'ok',
				label: '已即时切换至本地隐私模式',
				detail: '已撤销云端音频外发并中止在途请求',
				meetingId,
			})
		}
	}

	isRecording(meetingId: string): boolean {
		const s = this.sessions.get(meetingId)
		return Boolean(s && !s.paused)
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
			!this.deps.isRegenerating(meetingId) &&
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
		const summary = preloaded?.summary ?? this.deps.vault.getMeetingSummary(meetingId)
		if (!summary) return null
		let notes = preloaded?.notes
		let rosoProgress = preloaded?.rosoProgress
		if (notes === undefined) {
			const doc = this.deps.vault.getMeetingDocumentsByIds([meetingId]).get(meetingId)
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
			this.deps.isRegenerating(meetingId)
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
		const docs = this.deps.vault.getMeetingDocumentsByIds(summaries.map((s) => s.id))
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

	resolveEffectiveSpeaker(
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

	resolveSessionTrackSpeaker(
		session: ActiveSession,
		track: AudioTrack,
		voice: string | null,
		speakerOverride?: string,
	): string {
		const liveCtx = this.deps.vault.getLiveTurnContext(session.meetingId)
		const isRoomMic = track === 'mic' && session.mode === 'mic'
		const rawSpeaker =
			speakerOverride?.trim() ||
			voice?.trim() ||
			(isRoomMic ? ROOM_MIC_UNKNOWN_SPEAKER : track === 'mic' ? '我' : '远端')
		return this.resolveEffectiveSpeaker(session, track, rawSpeaker, liveCtx?.entities ?? [])
	}

	private isSessionEchoBlock(
		session: ActiveSession,
		track: AudioTrack,
		text: string,
		startMs: number,
		endMs: number,
	): boolean {
		if (session.mode !== 'dual' || track !== 'mic') return false
		const liveCtx = this.deps.vault.getLiveTurnContext(session.meetingId)
		const recentRemoteTurns = liveCtx
			? liveCtx.recentFinalByTrack.remote.slice(-6).map((entry) => entry.turn)
			: []
		return isCrossTrackEcho(
			text,
			startMs,
			endMs,
			recentRemoteTurns,
			session.lastRemoteInterim
				? { ...session.lastRemoteInterim, nowMs: this.deps.clock.now() }
				: null,
		)
	}

	private registerSessionTimelineHooks(
		session: ActiveSession,
		initialWatermarks: Record<AudioTrack, { region: number; watermark: number }>,
	): void {
		const { meetingId } = session
		this.deps.timelineStore.registerMeetingCommitHooks(
			meetingId,
			{
				getMode: () => session.mode,
				isFenceValid: (fence) => {
					if (this.discarded.has(meetingId)) return false
					if (this.sessions.get(meetingId) !== session) return false
					if (fence.sessionEpoch !== session.sessionEpoch) return false
					const lc = this.deps.sessionLifecycle.getState(meetingId)
					const curGen = lc?.captureGeneration ?? session.captureGeneration
					if (fence.captureGeneration !== curGen) return false
					const curPhase = lc?.phase ?? 'completed'
					return fence.allowedPhases.includes(curPhase)
				},
				flushOppositeReadyTail: (oppositeTrack, beforeSample) => {
					this.deps.trackAdmission.flushReadyTailForBarrier(meetingId, oppositeTrack, beforeSample)
				},
				resolveSpeaker: ({ track, voice, speakerOverride }) =>
					this.resolveSessionTrackSpeaker(session, track, voice, speakerOverride),
				isEchoBlock: ({ track, text, startMs, endMs }) =>
					this.isSessionEchoBlock(session, track, text, startMs, endMs),
				onRealtimeWindowCommitted: (settled) => {
					this.handleSettledRealtimeWindow(session, settled)
				},
			},
			initialWatermarks,
		)
	}

	private buildResidualInterimTurn(
		session: ActiveSession,
		track: AudioTrack,
		caption: LiveStageCaption | null,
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
		const tracker = this.deps.diarizer.getTracker(session.meetingId, track)
		const liveDiarHint = tracker?.diarEnabled ? tracker.getCurrentSpeakerHint() : null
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

	emitLiveStageCaption(
		session: ActiveSession,
		track: AudioTrack,
		caption: LiveStageCaption | null,
		fallback?: { speaker?: string; startMs?: number; endMs?: number },
	): void {
		const liveCtx = this.deps.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const turn = this.buildResidualInterimTurn(session, track, caption, currentEntities, fallback)
		if (!turn) {
			if (track === 'remote') session.lastRemoteInterim = null
			return
		}
		if (track === 'remote') {
			session.lastRemoteInterim = { text: turn.text, updatedAtMs: this.deps.clock.now() }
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
					session.lastRemoteInterim
						? { ...session.lastRemoteInterim, nowMs: this.deps.clock.now() }
						: null,
				)
			) {
				return
			}
		}
		this.deps.emitWs({
			type: 'transcript_interim',
			meetingId: session.meetingId,
			turn,
		})
	}

	private handleSettledRealtimeWindow(
		session: ActiveSession,
		settled: SettledRealtimeProposalResult,
	): void {
		if (this.discarded.has(session.meetingId)) return
		const { proposal, committedTurns, suppressedEchoTexts } = settled
		const track = proposal.fence.track

		if (proposal.committedDisplayText.length > 0) {
			this.deps.streamStt.addOutputChars(
				session.meetingId,
				track,
				proposal.committedDisplayText.length,
			)
		}

		for (const echoText of suppressedEchoTexts) {
			this.deps.emitTelemetry({
				kind: 'stt',
				status: 'ok',
				label: '已抑制外放回声',
				detail: echoText.slice(0, 60),
				meetingId: session.meetingId,
			})
		}

		const stageCaption = this.deps.liveStage.getSnapshot(session.meetingId, track)
		const liveCtx = this.deps.vault.getLiveTurnContext(session.meetingId)
		const currentEntities = liveCtx?.entities ?? []
		const tailTurn = this.buildResidualInterimTurn(session, track, stageCaption, currentEntities)
		if (track === 'remote') {
			session.lastRemoteInterim = tailTurn ? { text: tailTurn.text, updatedAtMs: Date.now() } : null
		}

		if (committedTurns.length === 0) {
			if (stageCaption === null) {
				const detail = this.deps.vault.getMeeting(session.meetingId)
				if (detail) {
					this.deps.emitWs({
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
		session.turnSeq = Math.max(session.turnSeq, this.deps.vault.getMaxTurnSeq(session.meetingId))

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
			this.deps.emitWs({
				type: 'transcript_committed',
				meetingId: session.meetingId,
				turn,
				...(isLast ? { tail: { track, turn: tailTurn } } : {}),
			})

			if (
				!isPendingDraft ||
				!this.deps.workspaceAgent.getState(session.meetingId)?.hasRunFirstTick
			) {
				session.dirtyTurnsSinceTick += 1
				this.deps.workspaceAgent.notifyRealtimeTurnsAdmitted(session.meetingId, 1)
			}
		}
	}

	private resolveLiveTurnCalibrationStatus(
		meetingId: string,
		turn: TranscriptTurn,
		translation: TranslationSettings | null | undefined,
	): 'draft' | 'calibrating' | 'translating' | 'calibrated' {
		if (this.deps.calibrationWorker.isCalibratingTurn(meetingId, turn.id)) return 'calibrating'
		if (this.deps.calibrationWorker.hasPendingCalibrationTurn(meetingId, turn.id)) return 'draft'
		return this.deps.turnTracker.resolveUiCalibrationStatus(meetingId, turn, translation)
	}

	handleCalibratedBatchTurns(info: CalibrationCompletedInfo): void {
		const { meetingId, committed } = info
		if (this.discarded.has(meetingId)) return

		const detail = this.deps.vault.getMeeting(meetingId)
		const translationSettings = detail?.translation ?? null

		if (committed.removedTurnIds.length > 0 && committed.allTurns.length > 0) {
			this.deps.emitWs({
				type: 'transcript_updated',
				meetingId,
				turns: committed.allTurns.map((t) => ({
					...t,
					calibrationStatus: this.resolveLiveTurnCalibrationStatus(
						meetingId,
						t,
						translationSettings,
					),
				})),
			})
		} else {
			for (const turn of committed.updatedTurns) {
				this.deps.emitWs({
					type: 'transcript_committed',
					meetingId,
					turn: {
						...turn,
						calibrationStatus: this.resolveLiveTurnCalibrationStatus(
							meetingId,
							turn,
							translationSettings,
						),
					},
				})
			}
		}

		const sess = this.sessions.get(meetingId)
		if (sess && committed.updatedTurns.length > 0) {
			sess.dirtyTurnsSinceTick += committed.updatedTurns.length
		}
	}

	async startMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.startMeetingInner(meetingId))
	}

	private async startMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.deps.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (this.deps.isRegenerating(meetingId)) {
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

		const captureToken: ActiveCaptureToken = {
			generation: ++this.captureGenerationSeq,
			phase: 'starting',
		}
		this.activeCaptures.set(meetingId, captureToken)

		let micWriter: IncrementalWavWriter | null = null
		let remoteWriter: IncrementalWavWriter | null = null
		let session!: ActiveSession
		try {
			const destinationPolicy = this.deps.resolveEffectiveDestinationPolicy(meetingId)
			if (destinationPolicy === 'local_only') {
				this.deps.vault.stampMeetingLocalOnlyPolicy(meetingId)
				this.deps.vault.recordCaptureJournalOutcome(meetingId, {
					track: detail.mode === 'mic' ? 'mic' : 'remote',
					region: 0,
					loSample: 0,
					hiSample: 0,
					windowHash: computeTimelineWindowHash({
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

			this.deps.getStt()
			const hotwords = this.deps.buildMeetingHotwords(detail)
			const shouldAppendAudio =
				detail.status === 'completed' ||
				detail.status === 'paused' ||
				detail.durationSec > 0 ||
				detail.turns.length > 0
			micWriter =
				detail.mode === 'dual' || detail.mode === 'mic'
					? new IncrementalWavWriter(this.deps.vault.audioPath(detail.dirName, 'mic'), 16000, 1, {
							append: shouldAppendAudio,
						})
					: null
			remoteWriter =
				detail.mode === 'dual' || detail.mode === 'remote'
					? new IncrementalWavWriter(
							this.deps.vault.audioPath(detail.dirName, 'remote'),
							16000,
							1,
							{ append: shouldAppendAudio },
						)
					: null

			const maxTurnSeq = Math.max(detail.turns.length, this.deps.vault.getMaxTurnSeq(meetingId))
			const lastTurnEndMs = detail.turns.reduce((max, t) => Math.max(max, t.endMs), 0)
			const existingAudioMs = Math.max(micWriter?.durationMs ?? 0, remoteWriter?.durationMs ?? 0)
			const accumulatedMs = Math.max(detail.durationSec * 1000, existingAudioMs, lastTurnEndMs)

			const ltDefaults = this.deps.getLiveTranslateDefaults?.()
			const ltSettings: LiveTranslateSettings = {
				enabledByDefault:
					destinationPolicy === 'cloud_allowed' && Boolean(ltDefaults?.enabledByDefault),
				baseUrl: ltDefaults?.baseUrl ?? '',
				apiKey: ltDefaults?.apiKey ?? '',
				profile: normalizeLiveTranslateProfile(ltDefaults?.profile, 'gemini-4-live-translate'),
				voiceName: normalizeLiveTranslateVoice(ltDefaults?.voiceName, 'Charon'),
				targetLanguage: normalizeLiveTranslateLanguage(ltDefaults?.targetLanguage, 'zh-CN'),
				sourceTrack: normalizeLiveTranslateSourceTrack(ltDefaults?.sourceTrack, 'remote'),
				outputRoute: normalizeLiveTranslateOutputRoute(ltDefaults?.outputRoute, 'auto'),
				volume: clampLiveTranslateVolume(ltDefaults?.volume, 1),
				useGlossary: ltDefaults?.useGlossary !== false,
			}
			const sessionEpoch = this.deps.sessionLifecycle.allocateSessionEpoch()
			this.deps.turnTracker.seedMeeting(meetingId, detail.translation, detail.turns)
			this.deps.liveTranslate.initMeeting({
				meetingId,
				sessionEpoch,
				mode: detail.mode,
				destinationPolicy,
				settings: ltSettings,
				hotwords,
			})
			this.deps.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.start',
				sessionEpoch,
				captureGeneration: captureToken.generation,
				region: Math.max(
					this.deps.vault.getTrackNextRegion(meetingId, 'mic'),
					this.deps.vault.getTrackNextRegion(meetingId, 'remote'),
				),
				mode: detail.mode,
				destinationPolicy,
			})

			const micInitialRegion = this.deps.vault.getTrackNextRegion(meetingId, 'mic')
			const remoteInitialRegion = this.deps.vault.getTrackNextRegion(meetingId, 'remote')
			const micReconciled = this.deps.timelineStore.reconcileStartupTrackJournal({
				meetingId,
				track: 'mic',
				initialWavSamples: micWriter?.samplesWritten ?? 0,
				initialRegion: micInitialRegion,
				destinationPolicy,
			})
			const remoteReconciled = this.deps.timelineStore.reconcileStartupTrackJournal({
				meetingId,
				track: 'remote',
				initialWavSamples: remoteWriter?.samplesWritten ?? 0,
				initialRegion: remoteInitialRegion,
				destinationPolicy,
			})

			const createdSession: ActiveSession = {
				meetingId,
				sessionEpoch,
				captureGeneration: captureToken.generation,
				destinationPolicy,
				mode: detail.mode,
				startedAtMs: this.deps.clock.now(),
				accumulatedMs,
				paused: false,
				turnSeq: maxTurnSeq,
				dirtyTurnsSinceTick: 0,
				diarTrack: detail.mode === 'mic' ? 'mic' : 'remote',
				speakerOverrides: { mic: new Map(), remote: new Map() },
				lastRawSpeakerByTrack: {},
				lastRemoteInterim: null,
			}
			session = createdSession

			this.registerSessionTimelineHooks(createdSession, {
				mic: { region: micInitialRegion, watermark: micReconciled.settledThrough },
				remote: { region: remoteInitialRegion, watermark: remoteReconciled.settledThrough },
			})

			this.deps.audioIngest.initMeeting({
				meetingId,
				sessionEpoch,
				captureGeneration: captureToken.generation,
				mode: detail.mode,
				destinationPolicy,
				writers: { mic: micWriter, remote: remoteWriter },
			})
			this.deps.streamStt.initMeeting({
				meetingId,
				sessionEpoch,
				mode: detail.mode,
				destinationPolicy,
				hotwords,
				initialSamples: {
					mic: micWriter?.samplesWritten ?? 0,
					remote: remoteWriter?.samplesWritten ?? 0,
				},
			})
			this.deps.diarizer.initMeeting({
				meetingId,
				sessionEpoch,
				mode: detail.mode,
				initialSamples: {
					mic: micWriter?.samplesWritten ?? 0,
					remote: remoteWriter?.samplesWritten ?? 0,
				},
			})
			this.deps.trackAdmission.initMeeting({
				meetingId,
				sessionEpoch,
				captureGeneration: captureToken.generation,
				mode: detail.mode,
				destinationPolicy,
				initialWatermarks: {
					mic: {
						region: micInitialRegion,
						settledThrough: micReconciled.settledThrough,
						writtenThrough: micWriter?.samplesWritten ?? 0,
					},
					remote: {
						region: remoteInitialRegion,
						settledThrough: remoteReconciled.settledThrough,
						writtenThrough: remoteWriter?.samplesWritten ?? 0,
					},
				},
			})

			this.sessions.set(meetingId, createdSession)

			if (destinationPolicy === 'cloud_allowed') {
				await this.deps.streamStt.attachStreamsForMode(meetingId, detail.mode, hotwords)
			} else {
				this.deps.emitTelemetry({
					kind: 'batch',
					status: 'ok',
					label: '本地隐私模式已就绪',
					detail: '已禁止云端音频外发',
					meetingId,
				})
			}
		} catch (err) {
			this.deps.timelineStore.unregisterMeetingCommitHooks(meetingId)
			await this.deps.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], {
				flushUsage: false,
			})
			await this.deps.diarizer.flushAndClose(meetingId, {
				flushBeforeClose: false,
				flushUsage: false,
			})
			this.deps.audioIngest.closeAndRemoveMeeting(meetingId)
			this.deps.sessionLifecycle.dispatch(meetingId, { type: 'cmd.discard' })
			this.sessions.delete(meetingId)
			if (this.activeCaptures.get(meetingId) === captureToken) {
				this.activeCaptures.delete(meetingId)
			}
			micWriter?.close()
			remoteWriter?.close()
			throw err
		}
		await this.deps.diarizer.attachIfAvailable(meetingId, detail.mode)
		session.startedAtMs = this.deps.clock.now()
		if (this.activeCaptures.get(meetingId) === captureToken) {
			captureToken.phase = 'recording'
		}

		const summary = this.deps.vault.updateMeetingStatus(
			meetingId,
			{ status: 'live' },
			{ setNotesStale: true },
		)
		const resumedCapture = this.activeCaptures.get(meetingId)
		if (resumedCapture && resumedCapture.phase === 'starting') {
			resumedCapture.phase = 'recording'
		}
		this.finalizeFailed.delete(meetingId)
		if (summary) this.deps.emitWs({ type: 'meeting_status', meeting: summary })
		this.deps.sessionLifecycle.dispatch(meetingId, { type: 'cmd.recording_ready' })
		this.deps.triggerExtractMeetingHotwords(meetingId)
		const wsCountdown = this.deps.workspaceAgent.computeCountdownSec(meetingId)
		this.deps.emitWs({
			type: 'ai_status',
			meetingId,
			busy: false,
			label: '监听中',
			countdown: wsCountdown > 0 ? wsCountdown : 1,
		})

		return this.deps.vault.getMeeting(meetingId) as MeetingDetail
	}

	async pauseMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.pauseMeetingInner(meetingId))
	}

	private async pauseMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.deps.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const lcBefore = this.deps.sessionLifecycle.getState(meetingId)
		if (lcBefore?.phase === 'sealing' && lcBefore.sealTarget !== 'paused') {
			throw new Error(`Cannot pause while sealing for ${lcBefore.sealTarget ?? 'unknown'}`)
		}
		if (
			lcBefore?.phase === 'draining' ||
			lcBefore?.phase === 'finalizing' ||
			lcBefore?.phase === 'completed'
		) {
			throw new Error(`Cannot pause while meeting is ${lcBefore.phase}`)
		}
		const session = this.sessions.get(meetingId)
		const isRetryingPauseSeal = lcBefore?.phase === 'sealing' && lcBefore.sealTarget === 'paused'
		if (session && (!session.paused || isRetryingPauseSeal)) {
			const sealingGen = lcBefore?.captureGeneration ?? session.captureGeneration

			await this.deps.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], {
				flushUsage: true,
			})
			await this.deps.diarizer.flushAndClose(meetingId, {
				flushBeforeClose: true,
				flushUsage: true,
			})

			this.deps.sessionLifecycle.dispatch(meetingId, {
				type: isRetryingPauseSeal ? 'cmd.retry_seal' : 'cmd.begin_seal',
				target: 'paused',
			})
			const flushRes = this.deps.timelineStore.flushRealtimeBarrier(meetingId)
			if (!flushRes.ok) {
				throw new Error(
					`Failed to flush realtime barrier on pause (${flushRes.remainingCount} remaining): ${flushRes.error ?? 'unknown'}`,
				)
			}
			this.deps.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.barrier_flushed',
				captureGeneration: sealingGen,
			})
			const afterPauseSealPhase = this.deps.sessionLifecycle.getState(meetingId)?.phase
			if (afterPauseSealPhase !== 'paused') {
				throw new Error(
					`Sealing did not converge to paused (phase=${afterPauseSealPhase ?? 'unknown'})`,
				)
			}
			if (!session.paused) {
				session.paused = true
				session.accumulatedMs += this.deps.clock.now() - session.startedAtMs
			}
			session.captureGeneration =
				this.deps.sessionLifecycle.getState(meetingId)?.captureGeneration ??
				session.captureGeneration
			const capture = this.activeCaptures.get(meetingId)
			if (capture) {
				capture.phase = 'paused'
				capture.generation = session.captureGeneration
			}

			this.deps.diarizer.disableTrackDiarization(meetingId, 'mic')
			this.deps.diarizer.disableTrackDiarization(meetingId, 'remote')

			if (session.lastRemoteInterim) {
				session.lastRemoteInterim = null
				const refreshed = this.deps.vault.getMeeting(meetingId)
				if (refreshed) {
					this.deps.emitWs({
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

			if (session.destinationPolicy === 'local_only') {
				await this.deps.pipelineBus.waitForIdle()
				await this.deps.stopGapRecovery.awaitActiveRun(meetingId)
			}
			this.deps.vault.flushDerivedMeetingState(meetingId)
		}
		const micWriter = this.deps.audioIngest.getWriter(meetingId, 'mic')
		const remoteWriter = this.deps.audioIngest.getWriter(meetingId, 'remote')
		const audioMs = session
			? Math.max(micWriter?.durationMs ?? 0, remoteWriter?.durationMs ?? 0)
			: 0
		const durationSec = session
			? audioMs > 0
				? Math.max(detail.durationSec, Math.round(audioMs / 1000))
				: Math.max(detail.durationSec, Math.round(session.accumulatedMs / 1000))
			: detail.durationSec
		const summary = this.deps.vault.updateMeetingStatus(meetingId, {
			status: 'paused',
			durationSec,
		})
		if (summary) this.deps.emitWs({ type: 'meeting_status', meeting: summary })
		return this.deps.vault.getMeeting(meetingId) as MeetingDetail
	}

	async resumeMeeting(meetingId: string): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.resumeMeetingInner(meetingId))
	}

	private async resumeMeetingInner(meetingId: string): Promise<MeetingDetail> {
		const detail = this.deps.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const session = this.sessions.get(meetingId)
		if (!session) {
			return this.startMeetingInner(meetingId)
		}
		if (session.paused) {
			session.paused = false
			const capture = this.activeCaptures.get(meetingId)
			if (capture) capture.phase = 'starting'
			session.destinationPolicy = this.deps.resolveEffectiveDestinationPolicy(meetingId)
			session.mode = detail.mode
			session.diarTrack = detail.mode === 'mic' ? 'mic' : 'remote'
			session.startedAtMs = this.deps.clock.now()
			this.deps.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.resume_begin',
				mode: detail.mode,
				destinationPolicy: session.destinationPolicy,
			})
			const hotwords = this.deps.buildMeetingHotwords(detail)
			if (session.destinationPolicy === 'cloud_allowed') {
				await this.deps.streamStt.attachStreamsForMode(meetingId, detail.mode, hotwords)
			}
			await this.deps.diarizer.attachIfAvailable(meetingId, detail.mode)
		}
		const summary = this.deps.vault.updateMeetingStatus(
			meetingId,
			{ status: 'live' },
			{ setNotesStale: true },
		)
		const resumedCapture = this.activeCaptures.get(meetingId)
		if (resumedCapture && resumedCapture.phase === 'starting') {
			resumedCapture.phase = 'recording'
		}
		this.finalizeFailed.delete(meetingId)
		if (summary) this.deps.emitWs({ type: 'meeting_status', meeting: summary })
		this.deps.sessionLifecycle.dispatch(meetingId, { type: 'cmd.recording_ready' })
		session.captureGeneration =
			this.deps.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration
		if (resumedCapture) {
			resumedCapture.generation = session.captureGeneration
		}
		return this.deps.vault.getMeeting(meetingId) as MeetingDetail
	}

	async setRecordingMode(meetingId: string, mode: RecordingMode): Promise<MeetingDetail> {
		return this.runSerializedLifecycle(meetingId, () => this.setRecordingModeInner(meetingId, mode))
	}

	private async setRecordingModeInner(
		meetingId: string,
		mode: RecordingMode,
	): Promise<MeetingDetail> {
		const detail = this.deps.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		const lcBefore = this.deps.sessionLifecycle.getState(meetingId)
		if (lcBefore?.phase === 'sealing' && lcBefore.sealTarget !== 'mode_switch') {
			throw new Error(
				`Cannot change recording mode while sealing for ${lcBefore.sealTarget ?? 'unknown'}`,
			)
		}
		if (
			lcBefore?.phase === 'draining' ||
			lcBefore?.phase === 'finalizing' ||
			lcBefore?.phase === 'completed'
		) {
			throw new Error(`Cannot change recording mode while meeting is ${lcBefore.phase}`)
		}
		const isRetryingModeSeal =
			lcBefore?.phase === 'sealing' && lcBefore.sealTarget === 'mode_switch'
		const prevMode = detail.mode
		const session = this.sessions.get(meetingId)
		if (prevMode === mode && (!session || session.mode === mode) && !isRetryingModeSeal) {
			return detail
		}

		if (!session) {
			const summary = this.deps.vault.updateMeetingStatus(meetingId, { mode })
			if (summary) this.deps.emitWs({ type: 'meeting_status', meeting: summary })
			return this.deps.vault.getMeeting(meetingId) as MeetingDetail
		}

		if (session.paused && !isRetryingModeSeal) {
			const summary = this.deps.vault.updateMeetingStatus(meetingId, { mode })
			if (summary) this.deps.emitWs({ type: 'meeting_status', meeting: summary })
			session.mode = mode
			session.diarTrack = mode === 'mic' ? 'mic' : 'remote'
			this.deps.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.set_mode_while_paused',
				mode,
			})
			return this.deps.vault.getMeeting(meetingId) as MeetingDetail
		}

		const stt = this.deps.getStt()
		const wantMic = isTrackEnabledInMode(mode, 'mic')
		const wantRemote = isTrackEnabledInMode(mode, 'remote')
		const nextDiarTrack: AudioTrack = mode === 'mic' ? 'mic' : 'remote'
		const diarTrackChanging = session.diarTrack !== nextDiarTrack
		const prevDiarTrack = session.diarTrack

		const closingTracks: AudioTrack[] = []
		if (!wantMic) closingTracks.push('mic')
		if (!wantRemote) closingTracks.push('remote')
		if (closingTracks.length > 0) {
			await this.deps.streamStt.closeAndFlushTracks(meetingId, closingTracks, { flushUsage: true })
		}
		if (diarTrackChanging) {
			await this.deps.diarizer.flushAndClose(meetingId, {
				flushBeforeClose: true,
				flushUsage: true,
			})
		}

		const sealingGen = lcBefore?.captureGeneration ?? session.captureGeneration
		const needSeal = isRetryingModeSeal || lcBefore?.mode !== mode
		let summary: MeetingSummary | null
		if (needSeal) {
			this.deps.sessionLifecycle.dispatch(meetingId, {
				type: isRetryingModeSeal ? 'cmd.retry_seal' : 'cmd.begin_seal',
				target: 'mode_switch',
				nextMode: mode,
			})
			const modeFlushRes = this.deps.timelineStore.flushRealtimeBarrier(meetingId)
			if (!modeFlushRes.ok) {
				throw new Error(
					`Failed to flush realtime barrier on mode switch (${modeFlushRes.remainingCount} remaining): ${modeFlushRes.error ?? 'unknown'}`,
				)
			}
			const lcSealed = this.deps.sessionLifecycle.getState(meetingId)
			if (!lcSealed || !lcSealed.sealedMic || !lcSealed.sealedRemote) {
				throw new Error(
					`Sealing did not converge to recording on mode switch (phase=${lcSealed?.phase ?? 'unknown'})`,
				)
			}
			// Persist new mode to SQLite + meta.json strictly AFTER sealing/barrier succeeded and BEFORE
			// cmd.barrier_flushed activates the new capture mode in FSM/AudioIngest, so any SQLite or
			// meta.json error keeps FSM in sealing(mode_switch) and remains 100% recoverable on retry!
			summary = this.deps.vault.updateMeetingStatus(meetingId, { mode })
			this.deps.sessionLifecycle.dispatch(meetingId, {
				type: 'cmd.barrier_flushed',
				captureGeneration: sealingGen,
			})
			const afterModeSealPhase = this.deps.sessionLifecycle.getState(meetingId)?.phase
			if (afterModeSealPhase !== 'recording') {
				throw new Error(
					`Sealing did not converge to recording on mode switch (phase=${afterModeSealPhase ?? 'unknown'})`,
				)
			}
		} else {
			summary = this.deps.vault.updateMeetingStatus(meetingId, { mode })
		}
		if (summary) this.deps.emitWs({ type: 'meeting_status', meeting: summary })
		session.mode = mode
		session.captureGeneration =
			this.deps.sessionLifecycle.getState(meetingId)?.captureGeneration ?? session.captureGeneration
		const activeCapture = this.activeCaptures.get(meetingId)
		if (activeCapture) {
			activeCapture.generation = session.captureGeneration
		}

		if (diarTrackChanging) {
			this.deps.diarizer.disableTrackDiarization(meetingId, prevDiarTrack)
			session.diarTrack = nextDiarTrack
		}

		if (session.destinationPolicy === 'cloud_allowed') {
			if (wantMic) await this.deps.streamStt.ensureTrackConnected(meetingId, 'mic')
			if (wantRemote) await this.deps.streamStt.ensureTrackConnected(meetingId, 'remote')
		}

		if (diarTrackChanging) {
			await this.deps.diarizer.attachIfAvailable(meetingId, mode)
		}

		if (session.destinationPolicy === 'local_only') {
			await this.deps.pipelineBus.waitForIdle()
			await this.deps.stopGapRecovery.awaitActiveRun(meetingId)
		}

		const modeLabel =
			mode === 'dual' ? 'Mix · mic + speaker' : mode === 'mic' ? 'Mic · 麦克风' : 'Speaker · 扬声器'
		this.deps.emitTelemetry({
			kind: 'stt',
			status: 'ok',
			label: '已切换收音模式',
			detail: modeLabel,
			model: stt.id,
			meetingId,
		})

		return this.deps.vault.getMeeting(meetingId) as MeetingDetail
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
			return this.deps.vault.getMeeting(meetingId) as MeetingDetail
		}
		const inflightNow = this.finalizing.get(meetingId)
		if (inflightNow) {
			if (!options?.asyncFinalize) {
				await inflightNow
			}
			return this.deps.vault.getMeeting(meetingId) as MeetingDetail
		}
		const { finalizeTask } = await this.runSerializedLifecycle(meetingId, () =>
			this.endMeetingBeginInner(meetingId, options),
		)
		if (!options?.asyncFinalize && finalizeTask) {
			await finalizeTask
		}
		return this.deps.vault.getMeeting(meetingId) as MeetingDetail
	}

	private async endMeetingBeginInner(
		meetingId: string,
		options?: { asyncFinalize?: boolean; acknowledgeUnresolved?: boolean },
	): Promise<{ finalizeTask: Promise<void> | null }> {
		const detail = this.deps.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

		const existingCapture = this.activeCaptures.get(meetingId)
		if (existingCapture?.endPromise) {
			return { finalizeTask: existingCapture.endPromise.then(() => undefined) }
		}

		const inflight = this.finalizing.get(meetingId)
		if (inflight) {
			return { finalizeTask: inflight }
		}

		const captureToken: ActiveCaptureToken = existingCapture ?? {
			generation: ++this.captureGenerationSeq,
			phase: 'draining',
		}
		captureToken.phase = 'draining'
		this.activeCaptures.set(meetingId, captureToken)

		let resolveEnd!: (value: MeetingDetail) => void
		let rejectEnd!: (err: unknown) => void
		const endPromise = new Promise<MeetingDetail>((resolve, reject) => {
			resolveEnd = resolve
			rejectEnd = reject
		})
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
		const effectivePolicy =
			session?.destinationPolicy ?? this.deps.resolveEffectiveDestinationPolicy(meetingId)
		const hasLiveBatchCalibrator =
			this.deps.resolveLiveBatchProvider(effectivePolicy, this.deps.getStt()) !== null
		const skipLegacyEmptyRemoteRecovery =
			effectivePolicy === 'local_only' ||
			this.deps.vault.hasMeetingLocalOnlyPolicy(meetingId) ||
			hasLiveBatchCalibrator ||
			(!session && this.deps.vault.getCaptureJournalState(meetingId).hasAnyRecord)

		try {
			if (session) {
				const sealingGen =
					this.deps.sessionLifecycle.getState(meetingId)?.captureGeneration ??
					session.captureGeneration

				await this.deps.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], {
					flushUsage: true,
				})
				await this.deps.diarizer.flushAndClose(meetingId, {
					flushBeforeClose: true,
					flushUsage: true,
				})

				const endSealPhase = this.deps.sessionLifecycle.getState(meetingId)?.phase
				this.deps.sessionLifecycle.dispatch(meetingId, {
					type: endSealPhase === 'sealing' ? 'cmd.retry_seal' : 'cmd.begin_seal',
					target: 'draining',
				})
				const endFlushRes = this.deps.timelineStore.flushRealtimeBarrier(meetingId)
				if (!endFlushRes.ok) {
					throw new Error(
						`Failed to flush realtime barrier on endMeeting (${endFlushRes.remainingCount} remaining): ${endFlushRes.error ?? 'unknown'}`,
					)
				}
				this.deps.sessionLifecycle.dispatch(meetingId, {
					type: 'cmd.barrier_flushed',
					captureGeneration: sealingGen,
				})
				const afterEndSealPhase = this.deps.sessionLifecycle.getState(meetingId)?.phase
				if (afterEndSealPhase !== 'draining') {
					throw new Error(
						`Sealing did not converge to draining on endMeeting (phase=${afterEndSealPhase ?? 'unknown'})`,
					)
				}

				await this.deps.calibrationWorker.cancelAndAwaitMeeting(meetingId)
				await this.deps.stopGapRecovery.awaitActiveRun(meetingId)

				this.deps.timelineStore.unregisterMeetingCommitHooks(meetingId)
				this.sessions.delete(meetingId)
				this.deps.vault.flushDerivedMeetingState(meetingId)

				const wallMs = session.paused
					? session.accumulatedMs
					: session.accumulatedMs + (this.deps.clock.now() - session.startedAtMs)
				const { maxDurationMs: audioMs } = this.deps.audioIngest.closeAndRemoveMeeting(meetingId)
				this.deps.vault.sealTrackAsset(
					meetingId,
					'mic',
					this.deps.vault.audioPath(detail.dirName, 'mic'),
				)
				this.deps.vault.sealTrackAsset(
					meetingId,
					'remote',
					this.deps.vault.audioPath(detail.dirName, 'remote'),
				)
				durationSec =
					audioMs > 0
						? Math.max(1, Math.round(audioMs / 1000))
						: Math.max(detail.durationSec, 1, Math.round(wallMs / 1000))
			} else {
				const diskAudioMs = Math.max(
					readWavDurationMs(this.deps.vault.audioPath(detail.dirName, 'mic')),
					detail.mode === 'dual' || detail.mode === 'remote'
						? readWavDurationMs(this.deps.vault.audioPath(detail.dirName, 'remote'))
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
		const sealedSummary = this.deps.vault.updateMeetingStatus(meetingId, {
			status: 'completed',
			durationSec,
		})
		if (sealedSummary) {
			this.deps.emitWs({
				type: 'meeting_status',
				meeting: { ...sealedSummary, recordingActive: true },
			})
		}

		const endedEpoch =
			session?.sessionEpoch ?? this.deps.sessionLifecycle.getState(meetingId)?.sessionEpoch ?? 0

		const finalizeTask = (async () => {
			if (options?.asyncFinalize) {
				await this.deps.clock.yieldToMacrotask()
			}
			const isAborted = () =>
				this.discarded.has(meetingId) ||
				this.sessions.has(meetingId) ||
				this.activeCaptures.get(meetingId) !== captureToken
			let finalSummaryToEmit: MeetingSummary | null = null
			try {
				if (isAborted()) return
				if (!skipLegacyEmptyRemoteRecovery) {
					await this.deps.recoverEmptyRemoteTranscriptIfAvailable(
						meetingId,
						captureToken.generation,
					)
				}
				if (isAborted()) return

				if (endedEpoch > 0) {
					this.deps.sessionLifecycle.dispatch(meetingId, {
						type: 'cmd.calibration_drained',
						sessionEpoch: endedEpoch,
					})
				}

				await this.deps.stopGapRecovery.runStopRecoveryAndWait(meetingId, endedEpoch)
				if (isAborted()) return

				await this.deps.workspaceAgent.requestFinalNotesAndWait(meetingId, {
					acknowledgeUnresolved: options?.acknowledgeUnresolved,
					durationSec,
					hadDirtyTurns,
				})
				if (isAborted()) return

				finalSummaryToEmit = this.deps.vault.updateMeetingStatus(meetingId, {
					status: 'completed',
					durationSec,
				})
				if (endedEpoch > 0) {
					this.deps.sessionLifecycle.dispatch(meetingId, {
						type: 'cmd.enter_finalizing',
						sessionEpoch: endedEpoch,
					})
					this.deps.sessionLifecycle.dispatch(meetingId, {
						type: 'cmd.complete',
						sessionEpoch: endedEpoch,
					})
				} else {
					this.deps.paralinguisticsWorker.sweepPostMeeting(meetingId, 0)
				}
				await this.deps.pipelineBus.waitForIdle()
			} catch (err) {
				this.finalizeFailed.add(meetingId)
				rejectEnd(err)
				throw err
			} finally {
				this.finalizing.delete(meetingId)
				releaseCaptureIfOwned()
				const emittedSummary = finalSummaryToEmit ?? this.deps.vault.getMeetingSummary(meetingId)
				if (emittedSummary && !this.discarded.has(meetingId)) {
					this.deps.emitWs({
						type: 'meeting_status',
						meeting: { ...emittedSummary, recordingActive: this.isRecordingActive(meetingId) },
					})
				}
			}
			const finished = this.deps.vault.getMeeting(meetingId)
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

	invalidateMeetingLanes(meetingId: string): void {
		this.discarded.add(meetingId)
		this.deps.sessionLifecycle.dispatch(meetingId, { type: 'cmd.discard' })
		this.deps.translationWorker.abortMeeting(meetingId)
		this.deps.paralinguisticsWorker.abortMeeting(meetingId)
		this.deps.autoEndGuard.clearMeeting(meetingId)
		this.deps.turnTracker.clearMeeting(meetingId)
	}

	async discardMeeting(meetingId: string): Promise<void> {
		return this.runSerializedLifecycle(meetingId, () => this.discardMeetingInner(meetingId))
	}

	private async discardMeetingInner(meetingId: string): Promise<void> {
		const detail = this.deps.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status === 'completed') {
			throw new Error('Completed meeting is sealed and cannot be discarded')
		}

		this.invalidateMeetingLanes(meetingId)

		const session = this.sessions.get(meetingId)
		if (session) {
			await this.deps.calibrationWorker.cancelAndAwaitMeeting(meetingId)
			this.deps.timelineStore.unregisterMeetingCommitHooks(meetingId)
			this.sessions.delete(meetingId)
			await this.deps.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], {
				flushUsage: false,
			})
			await this.deps.diarizer.flushAndClose(meetingId, {
				flushBeforeClose: false,
				flushUsage: false,
			})
			this.deps.audioIngest.closeAndRemoveMeeting(meetingId)
		}

		this.deps.vault.deleteMeeting(meetingId)
		this.activeCaptures.delete(meetingId)
		this.deps.emitWs({ type: 'meeting_deleted', meetingId })
	}

	async deleteMeeting(meetingId: string): Promise<void> {
		const detail = this.deps.vault.getMeeting(meetingId)
		if (!detail) throw new Error(`Meeting not found: ${meetingId}`)
		if (detail.status !== 'completed') {
			await this.discardMeeting(meetingId)
			return
		}

		this.invalidateMeetingLanes(meetingId)

		this.deps.vault.deleteMeeting(meetingId)
		this.activeCaptures.delete(meetingId)
		this.deps.emitWs({ type: 'meeting_deleted', meetingId })
	}

	async closeAllSessions(): Promise<void> {
		for (const meetingId of this.finalizing.keys()) {
			this.discarded.add(meetingId)
		}
		this.finalizing.clear()
		for (const [meetingId] of this.sessions) {
			await this.deps.calibrationWorker.cancelAndAwaitMeeting(meetingId)
			this.deps.timelineStore.unregisterMeetingCommitHooks(meetingId)
			await this.deps.streamStt.closeAndFlushTracks(meetingId, ['mic', 'remote'], {
				flushUsage: true,
			})
			await this.deps.diarizer.flushAndClose(meetingId, {
				flushBeforeClose: false,
				flushUsage: true,
			})
			this.deps.audioIngest.closeAndRemoveMeeting(meetingId)
		}
		this.sessions.clear()
		this.activeCaptures.clear()
	}
}
