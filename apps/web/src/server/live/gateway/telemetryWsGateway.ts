import { randomUUID } from 'node:crypto'
import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	AudioTrack,
	LiveWsEvent,
	RecordingMode,
	UsageEventInput,
} from '../../../shared/types.ts'
import type { WorkspaceVault } from '../../vault.ts'
import type { ClockPort } from '../bus/clock.ts'
import type { AnyLiveEventType, LiveSessionPhase } from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

export type ApiCallLane = 'llm' | 'decision' | 'batch' | 'translation'

export interface ApiCallLifecycleRunMeta<T> {
	readonly meetingId: string
	readonly sessionEpoch: number
	readonly lane: ApiCallLane
	readonly kind?: AiTelemetryKind
	readonly model: string
	readonly label: string
	readonly detail?: string
	readonly signal?: AbortSignal
	readonly formatResult?: (res: T) => {
		status?: 'ok' | 'fallback' | 'error'
		label?: string
		detail?: string
		model?: string
	} | void
	readonly formatError?: (err: unknown) => {
		status?: 'ok' | 'fallback' | 'error'
		label?: string
		detail?: string
	} | void
}

export type RunWithApiCallLifecycleFn = <T>(
	meta: ApiCallLifecycleRunMeta<T>,
	fn: () => Promise<T>,
) => Promise<T>

export interface ApiCallLifecycleSpan {
	readonly callId: string
	readonly meetingId: string
	readonly lane: ApiCallLane
	readonly model: string
	readonly label: string
	readonly startedAtMs: number
	readonly endedAtMs?: number
	readonly status: 'running' | 'ok' | 'error' | 'fallback'
	readonly latencyMs?: number
	readonly detail?: string
}

export interface GatewayMeetingDiagnostics {
	phase: LiveSessionPhase
	mode?: RecordingMode
	outageCount: number
	unresolvedGapCount: number
	fencedTurnCount: number
	calibratedBatchCount: number
	backfilledBatchCount: number
	translatedTurnCount: number
	translationFailureCount: number
	toneAnalyzedCount: number
	workspaceUpdateCount: number
	lastRecovery?: { hasRemainingGaps: boolean; reason?: string }
	lastNotesReady?: { notesReady: boolean; pendingRecovery: boolean }
	lastLevelEmitMs: number
	lastStageCaptionByTrack: Partial<Record<AudioTrack, string>>
	liveTranslateEventCount: number
}

export interface TelemetryAndWsGatewayOptions {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
	readonly vault: WorkspaceVault
	readonly isDiscarded?: (meetingId: string) => boolean
	readonly isRecordingActive?: (meetingId: string) => boolean
	readonly onEmitWs?: (event: LiveWsEvent) => void
}

function mapLaneToTelemetryKind(lane: ApiCallLane): AiTelemetryKind {
	switch (lane) {
		case 'batch':
			return 'batch'
		case 'translation':
			return 'translation'
		case 'decision':
			return 'decision'
		case 'llm':
			return 'workspace'
	}
}

/**
 * Read-only dual-bus observer gateway (`docs/07` §2.3 & §7):
 * - Subscribes to the exact 6 RealtimeBus + 19 PipelineBus events declared in MODULE_TOPOLOGY_MANIFEST
 * - Projects realtime & pipeline domain events into authoritative WS messages, `AiTelemetryEntry`
 *   lifecycle entries, `usage_events`, and per-meeting diagnostics.
 * - Owns `runWithApiCallLifecycle` (`api_call.lifecycle` via `'ApiCallDecorator'`).
 * - Strictly read-only: NEVER writes to TimelineStore or mutates FSM state.
 */
export class TelemetryAndWsGateway {
	private readonly opts: TelemetryAndWsGatewayOptions
	private readonly unsubscribers: Array<() => void> = []
	private readonly activeCalls = new Map<string, ApiCallLifecycleSpan>()
	private readonly recentCalls: ApiCallLifecycleSpan[] = []
	private readonly maxRecentCalls = 120
	private readonly eventCounts = new Map<AnyLiveEventType, number>()
	private readonly diagnosticsByMeeting = new Map<string, GatewayMeetingDiagnostics>()
	private lastFaultCount = 0

	constructor(options: TelemetryAndWsGatewayOptions) {
		this.opts = options
		const observerOpts = { kind: 'observer' as const, capacity: 64 }

		// --- 6 RealtimeBus observer subscriptions (exact match with MODULE_TOPOLOGY_MANIFEST) ---
		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'TelemetryAndWsGateway', (ev) => {
				this.bumpEventCount('session.phase_changed')
				const diag = this.getOrCreateDiagnostics(ev.meetingId)
				diag.phase = ev.payload.phase
				diag.mode = ev.payload.mode
				if (ev.payload.phase === 'discarded') {
					this.diagnosticsByMeeting.delete(ev.meetingId)
				}
			}),
			this.opts.realtimeBus.subscribe('session.mode_changed', 'TelemetryAndWsGateway', (ev) => {
				this.bumpEventCount('session.mode_changed')
				const diag = this.getOrCreateDiagnostics(ev.meetingId)
				diag.mode = ev.payload.mode
			}),
			this.opts.realtimeBus.subscribe('audio.level', 'TelemetryAndWsGateway', (ev) => {
				this.bumpEventCount('audio.level')
				if (this.opts.isDiscarded?.(ev.meetingId)) return
				const diag = this.getOrCreateDiagnostics(ev.meetingId)
				const now = this.opts.clock.now()
				if (now - diag.lastLevelEmitMs >= 80 || (ev.payload.mic === 0 && ev.payload.remote === 0)) {
					diag.lastLevelEmitMs = now
					this.emitWs({
						type: 'audio_level',
						meetingId: ev.meetingId,
						mic: ev.payload.mic,
						remote: ev.payload.remote,
					})
				}
			}),
			this.opts.realtimeBus.subscribe('stt.outage', 'TelemetryAndWsGateway', (ev) => {
				this.bumpEventCount('stt.outage')
				const diag = this.getOrCreateDiagnostics(ev.meetingId)
				diag.outageCount += 1
				if (this.opts.isDiscarded?.(ev.meetingId)) return
				this.emitTelemetry({
					kind: 'stt',
					status: 'fallback',
					label: ev.payload.reconnecting ? '流式识别断流 · 缺口保护中' : '流式识别断流',
					detail: `${ev.payload.track}: ${ev.payload.reason.slice(0, 100)}`,
					meetingId: ev.meetingId,
				})
			}),
			this.opts.realtimeBus.subscribe('stage.caption_updated', 'TelemetryAndWsGateway', (ev) => {
				this.bumpEventCount('stage.caption_updated')
				const diag = this.getOrCreateDiagnostics(ev.meetingId)
				if (ev.payload.caption) {
					diag.lastStageCaptionByTrack[ev.payload.track] = ev.payload.caption.displayText
				} else {
					delete diag.lastStageCaptionByTrack[ev.payload.track]
				}
			}),
			this.opts.realtimeBus.subscribe('live_translate.event', 'TelemetryAndWsGateway', (ev) => {
				this.bumpEventCount('live_translate.event')
				const diag = this.getOrCreateDiagnostics(ev.meetingId)
				diag.liveTranslateEventCount += 1
			}),
		)

		// --- 19 PipelineBus observer subscriptions (exact match with MODULE_TOPOLOGY_MANIFEST) ---
		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'translation.toggled',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('translation.toggled')
					this.getOrCreateDiagnostics(ev.meetingId)
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'session.stop_requested',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('session.stop_requested')
					this.getOrCreateDiagnostics(ev.meetingId)
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'window.settled',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('window.settled')
					this.getOrCreateDiagnostics(ev.meetingId)
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'gap.recorded',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('gap.recorded')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.unresolvedGapCount += 1
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.fenced',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('turn.fenced')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.fencedTurnCount += ev.payload.turnIds.length
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'calibration.state_changed',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('calibration.state_changed')
					if (this.opts.isDiscarded?.(ev.meetingId) || ev.payload.turnIds.length === 0) return
					this.emitWs({
						type: 'transcript_calibration_state',
						meetingId: ev.meetingId,
						turnIds: [...ev.payload.turnIds],
						status: ev.payload.state,
					})
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibrated',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('turns.calibrated')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.calibratedBatchCount += 1
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibration_skipped',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('turns.calibration_skipped')
					this.getOrCreateDiagnostics(ev.meetingId)
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.backfilled',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('turns.backfilled')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.backfilledBatchCount += 1
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'recovery.converged',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('recovery.converged')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.lastRecovery = {
						hasRemainingGaps: ev.payload.hasRemainingGaps,
						...(ev.payload.reason ? { reason: ev.payload.reason } : {}),
					}
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.translated',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('turn.translated')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.translatedTurnCount += 1
					if (this.opts.isDiscarded?.(ev.meetingId)) return
					const recordingNow = this.opts.isRecordingActive?.(ev.meetingId) ?? false
					this.emitWs({
						type: 'transcript_committed',
						meetingId: ev.meetingId,
						turn: recordingNow
							? { ...ev.payload.turn, calibrationStatus: 'calibrated' }
							: ev.payload.turn,
					})
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.translation_failed',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('turn.translation_failed')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.translationFailureCount += 1
					if (this.opts.isDiscarded?.(ev.meetingId)) return
					this.emitWs({
						type: 'transcript_calibration_state',
						meetingId: ev.meetingId,
						turnIds: [ev.payload.turnId],
						status: 'calibrated',
					})
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.tone_analyzed',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('turn.tone_analyzed')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.toneAnalyzedCount += 1
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'annotation.submitted',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('annotation.submitted')
					this.getOrCreateDiagnostics(ev.meetingId)
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'annotation.resolved',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('annotation.resolved')
					this.getOrCreateDiagnostics(ev.meetingId)
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'workspace.updated',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('workspace.updated')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.workspaceUpdateCount += 1
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'notes.ready',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('notes.ready')
					const diag = this.getOrCreateDiagnostics(ev.meetingId)
					diag.lastNotesReady = {
						notesReady: ev.payload.notesReady,
						pendingRecovery: ev.payload.pendingRecovery,
					}
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'api_call.lifecycle',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('api_call.lifecycle')
					const { callId, lane, kind, phase, status, model, label, detail, latencyMs } = ev.payload
					const resolvedKind = kind ?? mapLaneToTelemetryKind(lane)
					const nowMs = this.opts.clock.now()
					if (phase === 'start') {
						const span: ApiCallLifecycleSpan = {
							callId,
							meetingId: ev.meetingId,
							lane,
							model,
							label: label ?? `${lane} call`,
							startedAtMs: nowMs,
							status: 'running',
							...(detail !== undefined ? { detail } : {}),
						}
						this.activeCalls.set(callId, span)
						this.emitTelemetry({
							id: callId,
							kind: resolvedKind,
							status: 'running',
							label: span.label,
							detail,
							model,
							meetingId: ev.meetingId,
						})
					} else {
						const prev = this.activeCalls.get(callId)
						this.activeCalls.delete(callId)
						const finalSpan: ApiCallLifecycleSpan = {
							callId,
							meetingId: ev.meetingId,
							lane,
							model,
							label: label ?? prev?.label ?? `${lane} call`,
							startedAtMs: prev?.startedAtMs ?? nowMs,
							endedAtMs: nowMs,
							status,
							latencyMs: latencyMs ?? (prev ? Math.max(0, nowMs - prev.startedAtMs) : undefined),
							...(detail !== undefined ? { detail } : {}),
						}
						this.recentCalls.push(finalSpan)
						if (this.recentCalls.length > this.maxRecentCalls) {
							this.recentCalls.splice(0, this.recentCalls.length - this.maxRecentCalls)
						}
						this.emitTelemetry({
							id: callId,
							kind: resolvedKind,
							status,
							label: finalSpan.label,
							detail,
							model,
							latencyMs: finalSpan.latencyMs,
							meetingId: ev.meetingId,
						})
					}
				},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'telemetry.fault',
				'TelemetryAndWsGateway',
				(ev) => {
					this.bumpEventCount('telemetry.fault')
					this.lastFaultCount += 1
					this.emitTelemetry({
						kind: 'workspace',
						status: 'error',
						label: `总线异常隔离 (${ev.payload.module})`,
						detail: ev.payload.error.slice(0, 140),
						meetingId: ev.meetingId || undefined,
					})
				},
				observerOpts,
			),
		)
	}

	private bumpEventCount(type: AnyLiveEventType): void {
		this.eventCounts.set(type, (this.eventCounts.get(type) ?? 0) + 1)
	}

	private getOrCreateDiagnostics(meetingId: string): GatewayMeetingDiagnostics {
		let diag = this.diagnosticsByMeeting.get(meetingId)
		if (!diag) {
			diag = {
				phase: 'idle',
				outageCount: 0,
				unresolvedGapCount: 0,
				fencedTurnCount: 0,
				calibratedBatchCount: 0,
				backfilledBatchCount: 0,
				translatedTurnCount: 0,
				translationFailureCount: 0,
				toneAnalyzedCount: 0,
				workspaceUpdateCount: 0,
				lastLevelEmitMs: 0,
				lastStageCaptionByTrack: {},
				liveTranslateEventCount: 0,
			}
			this.diagnosticsByMeeting.set(meetingId, diag)
		}
		return diag
	}

	emitWs(event: LiveWsEvent): void {
		this.opts.onEmitWs?.(event)
	}

	emitTelemetry(input: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }): string {
		const id = input.id ?? `tel-${randomUUID().slice(0, 8)}`
		const entry: AiTelemetryEntry = {
			...input,
			id,
			at: new Date(this.opts.clock.now()).toISOString(),
		}
		this.emitWs({ type: 'telemetry_event', entry })
		return id
	}

	recordUsage(input: UsageEventInput): void {
		if (input.meetingId && this.opts.isDiscarded?.(input.meetingId)) return
		try {
			const saved = this.opts.vault.recordUsage(input)
			if (saved) {
				this.emitWs({ type: 'usage_updated', meetingId: saved.meetingId })
			}
		} catch {
			// Best-effort usage telemetry never disrupts meeting recording or finalization
		}
	}

	async runWithApiCallLifecycle<T>(
		meta: ApiCallLifecycleRunMeta<T>,
		fn: () => Promise<T>,
	): Promise<T> {
		const callId = `call-${randomUUID().slice(0, 8)}`
		const t0 = this.opts.clock.perfNow()
		this.opts.pipelineBus.publish(
			{
				meetingId: meta.meetingId,
				sessionEpoch: meta.sessionEpoch,
				type: 'api_call.lifecycle',
				payload: {
					callId,
					lane: meta.lane,
					...(meta.kind ? { kind: meta.kind } : {}),
					phase: 'start',
					status: 'running',
					model: meta.model,
					label: meta.label,
					...(meta.detail !== undefined ? { detail: meta.detail } : {}),
				},
			},
			'ApiCallDecorator',
		)

		let settled = false
		const emitEndOnce = (info: {
			status: 'ok' | 'fallback' | 'error'
			model?: string
			label?: string
			detail?: string
		}) => {
			if (settled) return
			settled = true
			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			this.opts.pipelineBus.publish(
				{
					meetingId: meta.meetingId,
					sessionEpoch: meta.sessionEpoch,
					type: 'api_call.lifecycle',
					payload: {
						callId,
						lane: meta.lane,
						...(meta.kind ? { kind: meta.kind } : {}),
						phase: 'end',
						status: info.status,
						model: info.model ?? meta.model,
						label: info.label ?? meta.label,
						...(info.detail !== undefined ? { detail: info.detail } : {}),
						latencyMs,
					},
				},
				'ApiCallDecorator',
			)
		}

		const onAbort = () => {
			const abortErr = meta.signal?.reason ?? new Error('aborted')
			const formatted = meta.formatError?.(abortErr)
			emitEndOnce({
				status: formatted?.status ?? 'fallback',
				label: formatted?.label ?? meta.label,
				detail: formatted?.detail ?? 'aborted',
			})
		}

		if (meta.signal) {
			if (meta.signal.aborted) {
				onAbort()
			} else {
				meta.signal.addEventListener('abort', onAbort, { once: true })
			}
		}

		try {
			const res = await fn()
			if (!settled) {
				const formatted = meta.formatResult?.(res)
				emitEndOnce({
					status: formatted?.status ?? 'ok',
					model: formatted?.model ?? meta.model,
					label: formatted?.label ?? meta.label,
					...(formatted?.detail !== undefined ? { detail: formatted.detail } : {}),
				})
			}
			return res
		} catch (err) {
			if (!settled) {
				const formatted = meta.formatError?.(err)
				const fallbackDetail = err instanceof Error ? err.message.slice(0, 120) : String(err)
				emitEndOnce({
					status: formatted?.status ?? 'error',
					label: formatted?.label ?? meta.label,
					detail: formatted?.detail ?? fallbackDetail,
				})
			}
			throw err
		} finally {
			meta.signal?.removeEventListener('abort', onAbort)
		}
	}

	getObservedEventCount(type: AnyLiveEventType): number {
		return this.eventCounts.get(type) ?? 0
	}

	getMeetingDiagnostics(meetingId: string): GatewayMeetingDiagnostics | undefined {
		return this.diagnosticsByMeeting.get(meetingId)
	}

	getActiveApiCalls(): ApiCallLifecycleSpan[] {
		return [...this.activeCalls.values()]
	}

	getRecentApiCalls(): ApiCallLifecycleSpan[] {
		return [...this.recentCalls]
	}

	getFaultCount(): number {
		return this.lastFaultCount
	}

	dispose(): void {
		for (const unsub of this.unsubscribers) unsub()
		this.unsubscribers.length = 0
		this.activeCalls.clear()
		this.diagnosticsByMeeting.clear()
	}
}
