import { randomUUID } from 'node:crypto'
import type {
	AiTelemetryEntry,
	AiTelemetryKind,
	LiveWsEvent,
	UsageEventInput,
} from '../../../shared/types.ts'
import type { WorkspaceVault } from '../../vault.ts'
import type { ClockPort } from '../bus/clock.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

export type ApiCallLane = 'llm' | 'decision' | 'batch' | 'translation'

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

export interface TelemetryAndWsGatewayOptions {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
	readonly vault: WorkspaceVault
	readonly isDiscarded?: (meetingId: string) => boolean
	readonly onEmitWs?: (event: LiveWsEvent) => void
}

function mapLaneToTelemetryKind(lane: ApiCallLane): AiTelemetryKind {
	switch (lane) {
		case 'batch':
			return 'batch'
		case 'translation':
			return 'translation'
		case 'decision':
			return 'batch'
		case 'llm':
			return 'workspace'
	}
}

/**
 * Read-only dual-bus observer gateway (`docs/07` §2.3 & §7):
 * - Subscribes to the exact 6 RealtimeBus + 19 PipelineBus events declared in MODULE_TOPOLOGY_MANIFEST
 * - Owns authoritative WS event dispatch, `AiTelemetryEntry` lifecycle projection, `usage_events`
 *   recording, and the `runWithApiCallLifecycle` decorator (`api_call.lifecycle` via `'ApiCallDecorator'`).
 * - Strictly read-only: NEVER writes to TimelineStore or mutates FSM state.
 */
export class TelemetryAndWsGateway {
	private readonly opts: TelemetryAndWsGatewayOptions
	private readonly unsubscribers: Array<() => void> = []
	private readonly activeCalls = new Map<string, ApiCallLifecycleSpan>()
	private readonly recentCalls: ApiCallLifecycleSpan[] = []
	private readonly maxRecentCalls = 120
	private lastFaultCount = 0

	constructor(options: TelemetryAndWsGatewayOptions) {
		this.opts = options
		const observerOpts = { kind: 'observer' as const, capacity: 64 }

		// --- 6 RealtimeBus observer subscriptions (exact match with MODULE_TOPOLOGY_MANIFEST) ---
		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'TelemetryAndWsGateway', () => {}),
			this.opts.realtimeBus.subscribe('session.mode_changed', 'TelemetryAndWsGateway', () => {}),
			this.opts.realtimeBus.subscribe('audio.level', 'TelemetryAndWsGateway', () => {}),
			this.opts.realtimeBus.subscribe('stt.outage', 'TelemetryAndWsGateway', () => {}),
			this.opts.realtimeBus.subscribe('stage.caption_updated', 'TelemetryAndWsGateway', () => {}),
			this.opts.realtimeBus.subscribe('live_translate.event', 'TelemetryAndWsGateway', () => {}),
		)

		// --- 19 PipelineBus observer subscriptions (exact match with MODULE_TOPOLOGY_MANIFEST) ---
		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'translation.toggled',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'session.stop_requested',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'window.settled',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'gap.recorded',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.fenced',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'calibration.state_changed',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibrated',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.calibration_skipped',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turns.backfilled',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'recovery.converged',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.translated',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.translation_failed',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'turn.tone_analyzed',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'annotation.submitted',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'annotation.resolved',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'workspace.updated',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'notes.ready',
				'TelemetryAndWsGateway',
				() => {},
				observerOpts,
			),
			this.opts.pipelineBus.subscribe(
				'api_call.lifecycle',
				'TelemetryAndWsGateway',
				(ev) => {
					const { callId, lane, phase, status, model, label, detail, latencyMs } = ev.payload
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
							kind: mapLaneToTelemetryKind(lane),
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
							kind: mapLaneToTelemetryKind(lane),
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
		meta: {
			meetingId: string
			sessionEpoch: number
			lane: ApiCallLane
			model: string
			label: string
			detail?: string
		},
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
					phase: 'start',
					status: 'running',
					model: meta.model,
					label: meta.label,
					...(meta.detail !== undefined ? { detail: meta.detail } : {}),
				},
			},
			'ApiCallDecorator',
		)
		try {
			const res = await fn()
			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			this.opts.pipelineBus.publish(
				{
					meetingId: meta.meetingId,
					sessionEpoch: meta.sessionEpoch,
					type: 'api_call.lifecycle',
					payload: {
						callId,
						lane: meta.lane,
						phase: 'end',
						status: 'ok',
						model: meta.model,
						label: meta.label,
						latencyMs,
					},
				},
				'ApiCallDecorator',
			)
			return res
		} catch (err) {
			const latencyMs = Math.max(0, Math.round(this.opts.clock.perfNow() - t0))
			this.opts.pipelineBus.publish(
				{
					meetingId: meta.meetingId,
					sessionEpoch: meta.sessionEpoch,
					type: 'api_call.lifecycle',
					payload: {
						callId,
						lane: meta.lane,
						phase: 'end',
						status: 'error',
						model: meta.model,
						label: meta.label,
						detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
						latencyMs,
					},
				},
				'ApiCallDecorator',
			)
			throw err
		}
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
	}
}
