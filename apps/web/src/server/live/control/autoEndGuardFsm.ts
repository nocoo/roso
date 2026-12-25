import type { AiTelemetryEntry, LiveWsEvent, TranscriptTurn } from '../../../shared/types.ts'
import type { ClockPort, ClockTimerHandle } from '../bus/clock.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

const FAREWELL_ZH_RE =
	/(?:拜拜|再见|散会|先这样|今天就到这|到这儿|下周见|明天见|回头见|辛苦了|先挂了|挂了啊?|那先散|就先到这|感谢大家|谢谢大家)/
const FAREWELL_EN_RE =
	/\b(?:bye|goodbye|see you|see ya|talk soon|talk to you later|catch you later|thanks everyone|thank you (?:all|everyone)|that'?s (?:all|a wrap)|wrap(?:ping)? up|have a (?:good|great|nice) (?:day|one|evening|weekend)|take care|signing off|gotta (?:go|run))\b/i

export function hasFarewellSignal(turns: readonly Pick<TranscriptTurn, 'text'>[]): boolean {
	if (turns.length === 0) return false
	const recent = turns
		.slice(-2)
		.map((t) => t.text.trim())
		.filter(Boolean)
	if (recent.length === 0) return false
	const last = recent[recent.length - 1] ?? ''
	const tailLimit = /[\u4e00-\u9fff]/.test(last) ? 48 : 100
	const tailWindow = last.length > tailLimit ? last.slice(-tailLimit) : recent.join(' ')
	return FAREWELL_ZH_RE.test(tailWindow) || FAREWELL_EN_RE.test(tailWindow)
}

export interface AutoEndGuardConfig {
	readonly idleWarningMs: number
	readonly idleAutoEndMs: number
	readonly idleCheckIntervalMs: number
	readonly aiEndSilenceMs: number
	readonly aiAutoEndCountdownMs: number
	readonly aiAutoEndCooldownMs: number
	readonly cancelSpeechFrames: number
}

export type AutoEndGuardPhase =
	| 'inactive'
	| 'monitoring'
	| 'idle_warning'
	| 'farewell_pending'
	| 'prompt_open'
	| 'cooldown'
	| 'stop_requested'

export interface AutoEndGuardState {
	readonly meetingId: string
	readonly sessionEpoch: number
	readonly sessionPhase: LiveSessionPhase
	readonly guardPhase: AutoEndGuardPhase
	readonly lastAudioActivityAtMs: number
	readonly lastTranscriptActivityAtMs: number
	readonly turnSeq: number
	readonly dirtyTurnsSinceTick: number
	readonly idleWarningEmitted: boolean
	readonly farewellCueAtMs: number | null
	readonly pendingAiEnd: { reason: string; detectedAtMs: number; turnSeq: number } | null
	readonly prompt: { reason: string; autoEndAtMs: number } | null
	readonly speechFrames: number
	readonly cooldownUntilMs: number
	readonly dismissedTurnSeq: number
}

export type AutoEndGuardInput =
	| {
			type: 'phase_changed'
			phase: LiveSessionPhase
			sessionEpoch: number
	  }
	| {
			type: 'pcm_frame'
			speechFrame: boolean
	  }
	| {
			type: 'transcript_activity'
			turnSeq: number
			dirtyTurnDelta: number
			farewellDetected: boolean
	  }
	| {
			type: 'ai_farewell_suggested'
			reason: string
			turnSeq?: number
	  }
	| {
			type: 'workspace_tick_completed'
	  }
	| {
			type: 'keep_alive'
	  }
	| {
			type: 'timer.idle_check'
	  }
	| {
			type: 'timer.farewell_check'
	  }
	| {
			type: 'timer.countdown_expired'
	  }

export type AutoEndGuardEffect =
	| { type: 'arm_idle_interval'; intervalMs: number }
	| { type: 'clear_idle_interval' }
	| { type: 'arm_farewell_interval'; intervalMs: number }
	| { type: 'clear_farewell_interval' }
	| { type: 'arm_countdown_timeout'; delayMs: number }
	| { type: 'clear_countdown_timeout' }
	| { type: 'emit_ws'; event: LiveWsEvent }
	| {
			type: 'emit_telemetry'
			entry: Omit<AiTelemetryEntry, 'id' | 'at'>
	  }
	| { type: 'request_workspace_farewell_tick' }
	| {
			type: 'publish_stop_requested'
			reason: 'idle_timeout' | 'ai_farewell'
			idleSec: number
			summaryReason?: string
	  }

export function createInitialAutoEndGuardState(
	meetingId: string,
	nowMs: number,
	sessionEpoch = 0,
): AutoEndGuardState {
	return {
		meetingId,
		sessionEpoch,
		sessionPhase: 'idle',
		guardPhase: 'inactive',
		lastAudioActivityAtMs: nowMs,
		lastTranscriptActivityAtMs: nowMs,
		turnSeq: 0,
		dirtyTurnsSinceTick: 0,
		idleWarningEmitted: false,
		farewellCueAtMs: null,
		pendingAiEnd: null,
		prompt: null,
		speechFrames: 0,
		cooldownUntilMs: 0,
		dismissedTurnSeq: 0,
	}
}

function deriveGuardPhase(
	state: Omit<AutoEndGuardState, 'guardPhase'>,
	nowMs: number,
): AutoEndGuardPhase {
	if (state.sessionPhase !== 'recording') return 'inactive'
	if (state.prompt) return 'prompt_open'
	if (state.pendingAiEnd || state.farewellCueAtMs !== null) return 'farewell_pending'
	if (state.idleWarningEmitted) return 'idle_warning'
	if (nowMs < state.cooldownUntilMs) return 'cooldown'
	return 'monitoring'
}

function clearPromptAndFarewellTimers(
	state: AutoEndGuardState,
	emitCleared: boolean,
	effects: AutoEndGuardEffect[],
): AutoEndGuardState {
	effects.push({ type: 'clear_farewell_interval' }, { type: 'clear_countdown_timeout' })
	if (emitCleared && state.prompt) {
		effects.push({
			type: 'emit_ws',
			event: { type: 'auto_end_cleared', meetingId: state.meetingId },
		})
	}
	return {
		...state,
		farewellCueAtMs: null,
		pendingAiEnd: null,
		prompt: null,
		speechFrames: 0,
	}
}

function openPromptInState(
	state: AutoEndGuardState,
	reason: string,
	nowMs: number,
	cfg: AutoEndGuardConfig,
	effects: AutoEndGuardEffect[],
): AutoEndGuardState {
	if (state.sessionPhase !== 'recording' || state.prompt) return state
	const countdownSec = Math.max(1, Math.ceil(cfg.aiAutoEndCountdownMs / 1000))
	const autoEndAtMs = nowMs + cfg.aiAutoEndCountdownMs
	effects.push(
		{ type: 'clear_farewell_interval' },
		{
			type: 'emit_ws',
			event: {
				type: 'auto_end_prompt',
				meetingId: state.meetingId,
				reason,
				countdownSec,
				autoEndAtMs,
			},
		},
		{
			type: 'emit_telemetry',
			entry: {
				kind: 'workspace',
				status: 'wait',
				label: 'AI 检测到会议结束',
				detail: reason.slice(0, 80),
				meetingId: state.meetingId,
			},
		},
		{
			type: 'arm_countdown_timeout',
			delayMs: cfg.aiAutoEndCountdownMs,
		},
	)
	const nextBase = {
		...state,
		prompt: { reason, autoEndAtMs },
		speechFrames: 0,
		pendingAiEnd: null,
		farewellCueAtMs: null,
	}
	return { ...nextBase, guardPhase: deriveGuardPhase(nextBase, nowMs) }
}

export function stepAutoEndGuard(
	state: AutoEndGuardState,
	input: AutoEndGuardInput,
	nowMs: number,
	cfg: AutoEndGuardConfig,
): { state: AutoEndGuardState; effects: AutoEndGuardEffect[] } {
	const effects: AutoEndGuardEffect[] = []

	switch (input.type) {
		case 'phase_changed': {
			const epochChanged = input.sessionEpoch !== state.sessionEpoch && input.sessionEpoch > 0
			if (input.phase === 'recording') {
				const base = {
					...(epochChanged
						? createInitialAutoEndGuardState(state.meetingId, nowMs, input.sessionEpoch)
						: state),
					sessionEpoch: input.sessionEpoch,
					sessionPhase: 'recording' as const,
					lastAudioActivityAtMs: nowMs,
					lastTranscriptActivityAtMs: nowMs,
					idleWarningEmitted: false,
					farewellCueAtMs: null,
					pendingAiEnd: null,
					prompt: null,
					speechFrames: 0,
				}
				effects.push(
					{ type: 'clear_farewell_interval' },
					{ type: 'clear_countdown_timeout' },
					{ type: 'clear_idle_interval' },
				)
				if (cfg.idleWarningMs > 0 && cfg.idleAutoEndMs > 0) {
					effects.push({ type: 'arm_idle_interval', intervalMs: cfg.idleCheckIntervalMs })
				}
				return {
					state: { ...base, guardPhase: deriveGuardPhase(base, nowMs) },
					effects,
				}
			}

			// Any non-recording phase (paused, sealing, draining, finalizing, discarded) clears warnings & countdowns
			let cleared = clearPromptAndFarewellTimers(state, true, effects)
			effects.push({ type: 'clear_idle_interval' })
			if (cleared.idleWarningEmitted && input.phase !== 'discarded') {
				effects.push({
					type: 'emit_ws',
					event: { type: 'idle_cleared', meetingId: state.meetingId },
				})
			}
			cleared = {
				...cleared,
				sessionEpoch: input.sessionEpoch || cleared.sessionEpoch,
				sessionPhase: input.phase,
				idleWarningEmitted: false,
				guardPhase: 'inactive',
			}
			return { state: cleared, effects }
		}

		case 'pcm_frame': {
			if (state.sessionPhase !== 'recording') return { state, effects }
			if (input.speechFrame) {
				let next: AutoEndGuardState = {
					...state,
					lastAudioActivityAtMs: nowMs,
				}
				if (next.prompt) {
					const nextFrames = next.speechFrames + 1
					if (nextFrames >= cfg.cancelSpeechFrames) {
						next = clearPromptAndFarewellTimers(next, true, effects)
						effects.push({
							type: 'emit_telemetry',
							entry: {
								kind: 'workspace',
								status: 'ok',
								label: '检测到继续发言 · 已取消自动结束',
								meetingId: state.meetingId,
							},
						})
					} else {
						next = { ...next, speechFrames: nextFrames }
					}
				}
				return { state: { ...next, guardPhase: deriveGuardPhase(next, nowMs) }, effects }
			}
			if (state.prompt && state.speechFrames > 0) {
				const next = { ...state, speechFrames: Math.max(0, state.speechFrames - 1) }
				return { state: { ...next, guardPhase: deriveGuardPhase(next, nowMs) }, effects }
			}
			return { state, effects }
		}

		case 'transcript_activity': {
			if (state.sessionPhase !== 'recording') {
				const nextSeq = Math.max(state.turnSeq, input.turnSeq)
				return {
					state: {
						...state,
						turnSeq: nextSeq,
						dirtyTurnsSinceTick: state.dirtyTurnsSinceTick + Math.max(0, input.dirtyTurnDelta),
					},
					effects,
				}
			}

			let next: AutoEndGuardState = {
				...state,
				lastTranscriptActivityAtMs: nowMs,
				lastAudioActivityAtMs: nowMs,
				turnSeq: Math.max(state.turnSeq, input.turnSeq),
				dirtyTurnsSinceTick: state.dirtyTurnsSinceTick + Math.max(0, input.dirtyTurnDelta),
			}
			if (next.idleWarningEmitted) {
				next = { ...next, idleWarningEmitted: false }
				effects.push({
					type: 'emit_ws',
					event: { type: 'idle_cleared', meetingId: state.meetingId },
				})
			}
			if (next.prompt) {
				next = clearPromptAndFarewellTimers(next, true, effects)
			}

			if (cfg.aiEndSilenceMs > 0) {
				if (
					input.farewellDetected &&
					nowMs >= next.cooldownUntilMs &&
					next.turnSeq > next.dismissedTurnSeq
				) {
					next = { ...next, farewellCueAtMs: nowMs }
					const intervalMs = Math.min(1000, Math.max(25, Math.floor(cfg.aiEndSilenceMs / 4)))
					effects.push({ type: 'arm_farewell_interval', intervalMs })
				} else {
					next = {
						...next,
						farewellCueAtMs: null,
						pendingAiEnd:
							next.pendingAiEnd && next.turnSeq > next.pendingAiEnd.turnSeq
								? null
								: next.pendingAiEnd,
					}
				}
			}

			return { state: { ...next, guardPhase: deriveGuardPhase(next, nowMs) }, effects }
		}

		case 'workspace_tick_completed': {
			const next = { ...state, dirtyTurnsSinceTick: 0 }
			return { state: { ...next, guardPhase: deriveGuardPhase(next, nowMs) }, effects }
		}

		case 'ai_farewell_suggested': {
			if (state.sessionPhase !== 'recording' || cfg.aiEndSilenceMs <= 0) {
				return { state, effects }
			}
			const effectiveTurnSeq = Math.max(state.turnSeq, input.turnSeq ?? state.turnSeq)
			const withSeq = { ...state, turnSeq: effectiveTurnSeq }
			if (
				nowMs < withSeq.cooldownUntilMs ||
				effectiveTurnSeq <= withSeq.dismissedTurnSeq ||
				effectiveTurnSeq <= 0 ||
				withSeq.prompt
			) {
				return { state: withSeq, effects }
			}
			const silentMs =
				nowMs - Math.max(withSeq.lastAudioActivityAtMs, withSeq.lastTranscriptActivityAtMs)
			if (silentMs >= cfg.aiEndSilenceMs) {
				const opened = openPromptInState(withSeq, input.reason, nowMs, cfg, effects)
				return { state: opened, effects }
			}
			const intervalMs = Math.min(1000, Math.max(25, Math.floor(cfg.aiEndSilenceMs / 4)))
			effects.push({ type: 'arm_farewell_interval', intervalMs })
			const nextBase = {
				...withSeq,
				pendingAiEnd: {
					reason: input.reason,
					detectedAtMs: nowMs,
					turnSeq: effectiveTurnSeq,
				},
			}
			return { state: { ...nextBase, guardPhase: deriveGuardPhase(nextBase, nowMs) }, effects }
		}

		case 'keep_alive': {
			if (state.sessionPhase !== 'recording') return { state, effects }
			let next = clearPromptAndFarewellTimers(state, true, effects)
			if (next.idleWarningEmitted) {
				effects.push({
					type: 'emit_ws',
					event: { type: 'idle_cleared', meetingId: state.meetingId },
				})
			}
			next = {
				...next,
				lastAudioActivityAtMs: nowMs,
				lastTranscriptActivityAtMs: nowMs,
				idleWarningEmitted: false,
				cooldownUntilMs: nowMs + cfg.aiAutoEndCooldownMs,
				dismissedTurnSeq: next.turnSeq,
			}
			return { state: { ...next, guardPhase: deriveGuardPhase(next, nowMs) }, effects }
		}

		case 'timer.idle_check': {
			if (state.sessionPhase !== 'recording' || cfg.idleAutoEndMs <= 0 || cfg.idleWarningMs <= 0) {
				effects.push({ type: 'clear_idle_interval' })
				return { state, effects }
			}
			const idleMs = nowMs - state.lastTranscriptActivityAtMs
			if (idleMs >= cfg.idleAutoEndMs) {
				const idleSec = Math.round(idleMs / 1000)
				let next = clearPromptAndFarewellTimers(state, false, effects)
				effects.push(
					{ type: 'clear_idle_interval' },
					{
						type: 'emit_ws',
						event: {
							type: 'meeting_auto_ended',
							meetingId: state.meetingId,
							reason: 'idle_timeout',
							idleSec,
						},
					},
					{
						type: 'emit_telemetry',
						entry: {
							kind: 'stt',
							status: 'fallback',
							label: '静默超时 · 自动结束会议',
							detail: `连续 ${Math.max(1, Math.round(idleSec / 60))} 分钟无新转录`,
							meetingId: state.meetingId,
						},
					},
					{
						type: 'publish_stop_requested',
						reason: 'idle_timeout',
						idleSec,
					},
				)
				next = {
					...next,
					idleWarningEmitted: false,
					guardPhase: 'stop_requested',
				}
				return { state: next, effects }
			}
			if (idleMs >= cfg.idleWarningMs) {
				const idleSec = Math.round(idleMs / 1000)
				const autoEndAtMs = state.lastTranscriptActivityAtMs + cfg.idleAutoEndMs
				const autoEndInSec = Math.max(1, Math.ceil((autoEndAtMs - nowMs) / 1000))
				effects.push({
					type: 'emit_ws',
					event: {
						type: 'idle_warning',
						meetingId: state.meetingId,
						idleSec,
						autoEndInSec,
						autoEndAtMs,
					},
				})
				const next = { ...state, idleWarningEmitted: true }
				return { state: { ...next, guardPhase: deriveGuardPhase(next, nowMs) }, effects }
			}
			return { state, effects }
		}

		case 'timer.farewell_check': {
			if (state.sessionPhase !== 'recording') {
				effects.push({ type: 'clear_farewell_interval' })
				return { state, effects }
			}
			if (!state.pendingAiEnd && state.farewellCueAtMs === null) {
				effects.push({ type: 'clear_farewell_interval' })
				return { state, effects }
			}
			const silentMs =
				nowMs - Math.max(state.lastAudioActivityAtMs, state.lastTranscriptActivityAtMs)
			if (silentMs < cfg.aiEndSilenceMs) {
				return { state, effects }
			}

			if (state.pendingAiEnd) {
				const pending = state.pendingAiEnd
				const clearedPending = {
					...state,
					pendingAiEnd: null,
					farewellCueAtMs: null,
				}
				effects.push({ type: 'clear_farewell_interval' })
				if (
					nowMs >= clearedPending.cooldownUntilMs &&
					clearedPending.turnSeq > clearedPending.dismissedTurnSeq &&
					!clearedPending.prompt
				) {
					return {
						state: openPromptInState(clearedPending, pending.reason, nowMs, cfg, effects),
						effects,
					}
				}
				return {
					state: { ...clearedPending, guardPhase: deriveGuardPhase(clearedPending, nowMs) },
					effects,
				}
			}

			if (state.farewellCueAtMs !== null) {
				const clearedCue = { ...state, farewellCueAtMs: null }
				effects.push({ type: 'clear_farewell_interval' })
				if (
					clearedCue.dirtyTurnsSinceTick > 0 &&
					nowMs >= clearedCue.cooldownUntilMs &&
					clearedCue.turnSeq > clearedCue.dismissedTurnSeq &&
					!clearedCue.prompt
				) {
					effects.push({ type: 'request_workspace_farewell_tick' })
				}
				return {
					state: { ...clearedCue, guardPhase: deriveGuardPhase(clearedCue, nowMs) },
					effects,
				}
			}
			return { state, effects }
		}

		case 'timer.countdown_expired': {
			if (state.sessionPhase !== 'recording' || !state.prompt) {
				return { state, effects }
			}
			const activeReason = state.prompt.reason
			const idleSec = Math.max(
				1,
				Math.round(
					(nowMs - Math.max(state.lastAudioActivityAtMs, state.lastTranscriptActivityAtMs)) / 1000,
				),
			)
			let next = clearPromptAndFarewellTimers(state, false, effects)
			effects.push(
				{ type: 'clear_idle_interval' },
				{
					type: 'emit_ws',
					event: {
						type: 'meeting_auto_ended',
						meetingId: state.meetingId,
						reason: 'ai_farewell',
						idleSec,
						summaryReason: activeReason,
					},
				},
				{
					type: 'emit_telemetry',
					entry: {
						kind: 'workspace',
						status: 'ok',
						label: 'AI 自动结束并总结会议',
						detail: activeReason.slice(0, 80),
						meetingId: state.meetingId,
					},
				},
				{
					type: 'publish_stop_requested',
					reason: 'ai_farewell',
					idleSec,
					summaryReason: activeReason,
				},
			)
			next = {
				...next,
				idleWarningEmitted: false,
				guardPhase: 'stop_requested',
			}
			return { state: next, effects }
		}
	}
}

interface ActiveGuardTimers {
	idleInterval: ClockTimerHandle | null
	farewellInterval: ClockTimerHandle | null
	countdownTimeout: ClockTimerHandle | null
}

export interface AutoEndGuardControllerOptions {
	readonly clock: ClockPort
	readonly realtimeBus: RealtimeBus
	readonly pipelineBus: PipelineBus
	readonly config: AutoEndGuardConfig
	readonly getMaxTurnSeq: (meetingId: string) => number
	readonly getRecentTurns: (meetingId: string) => readonly TranscriptTurn[]
	readonly hasRunFirstWorkspaceTick: (meetingId: string) => boolean
	readonly onRequestWorkspaceFarewellTick: (meetingId: string) => void
	readonly onEmitWs: (event: LiveWsEvent) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'>) => void
}

export class AutoEndGuardController {
	private readonly opts: AutoEndGuardControllerOptions
	private readonly states = new Map<string, AutoEndGuardState>()
	private readonly timers = new Map<string, ActiveGuardTimers>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: AutoEndGuardControllerOptions) {
		this.opts = options

		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'AutoEndGuardFSM', (ev) => {
				this.dispatch(ev.meetingId, {
					type: 'phase_changed',
					phase: ev.payload.phase,
					sessionEpoch: ev.sessionEpoch,
				})
			}),
			this.opts.realtimeBus.subscribe('audio.pcm_written', 'AutoEndGuardFSM', (ev) => {
				if (ev.payload.muted) return
				this.dispatch(ev.meetingId, {
					type: 'pcm_frame',
					speechFrame: ev.payload.speechFrame,
				})
			}),
			this.opts.pipelineBus.subscribe('window.settled', 'AutoEndGuardFSM', (ev) => {
				if (ev.payload.committedTurns.length === 0) return
				const isPendingDraft =
					ev.payload.owner === 'realtime_take0' && ev.payload.calibrationStatus === 'pending'
				const dirtyDelta =
					!isPendingDraft || !this.opts.hasRunFirstWorkspaceTick(ev.meetingId)
						? ev.payload.committedTurns.length
						: 0
				const recent = this.opts.getRecentTurns(ev.meetingId)
				const tail = recent.length > 0 ? recent.slice(-2) : ev.payload.committedTurns.slice(-2)
				this.dispatch(ev.meetingId, {
					type: 'transcript_activity',
					turnSeq: this.opts.getMaxTurnSeq(ev.meetingId),
					dirtyTurnDelta: dirtyDelta,
					farewellDetected: hasFarewellSignal(tail),
				})
			}),
			this.opts.pipelineBus.subscribe('turns.calibrated', 'AutoEndGuardFSM', (ev) => {
				if (ev.payload.updatedTurns.length === 0) return
				const tail =
					ev.payload.allTurns.length > 0
						? ev.payload.allTurns.slice(-2)
						: ev.payload.updatedTurns.slice(-2)
				this.dispatch(ev.meetingId, {
					type: 'transcript_activity',
					turnSeq: this.opts.getMaxTurnSeq(ev.meetingId),
					dirtyTurnDelta: ev.payload.updatedTurns.length,
					farewellDetected: hasFarewellSignal(tail),
				})
			}),
			this.opts.pipelineBus.subscribe('workspace.updated', 'AutoEndGuardFSM', (ev) => {
				this.dispatch(ev.meetingId, { type: 'workspace_tick_completed' })
				if (ev.payload.farewellSuggestion?.reason) {
					this.dispatch(ev.meetingId, {
						type: 'ai_farewell_suggested',
						reason: ev.payload.farewellSuggestion.reason,
						turnSeq: this.opts.getMaxTurnSeq(ev.meetingId),
					})
				}
			}),
		)
	}

	private getTimers(meetingId: string): ActiveGuardTimers {
		let entry = this.timers.get(meetingId)
		if (!entry) {
			entry = { idleInterval: null, farewellInterval: null, countdownTimeout: null }
			this.timers.set(meetingId, entry)
		}
		return entry
	}

	getState(meetingId: string): AutoEndGuardState | undefined {
		return this.states.get(meetingId)
	}

	markTranscriptActivity(
		meetingId: string,
		info?: { turnSeq?: number; dirtyTurnDelta?: number; farewellDetected?: boolean },
	): void {
		const cur = this.states.get(meetingId)
		if (!cur) return
		this.dispatch(meetingId, {
			type: 'transcript_activity',
			turnSeq: info?.turnSeq ?? this.opts.getMaxTurnSeq(meetingId),
			dirtyTurnDelta: info?.dirtyTurnDelta ?? 0,
			farewellDetected: info?.farewellDetected ?? false,
		})
	}

	notifyWorkspaceFarewellSuggestion(meetingId: string, reason: string, turnSeq?: number): void {
		this.dispatch(meetingId, {
			type: 'ai_farewell_suggested',
			reason,
			turnSeq: turnSeq ?? this.opts.getMaxTurnSeq(meetingId),
		})
	}

	notifyWorkspaceTickCompleted(meetingId: string): void {
		if (!this.states.has(meetingId)) return
		this.dispatch(meetingId, { type: 'workspace_tick_completed' })
	}

	keepAlive(meetingId: string): boolean {
		const cur = this.states.get(meetingId)
		if (!cur || cur.sessionPhase !== 'recording') return false
		this.dispatch(meetingId, { type: 'keep_alive' })
		return true
	}

	listActivePrompts(): Array<Extract<LiveWsEvent, { type: 'auto_end_prompt' }>> {
		const now = this.opts.clock.now()
		const out: Array<Extract<LiveWsEvent, { type: 'auto_end_prompt' }>> = []
		for (const state of this.states.values()) {
			if (state.sessionPhase !== 'recording' || !state.prompt) continue
			const countdownSec = Math.max(1, Math.ceil((state.prompt.autoEndAtMs - now) / 1000))
			out.push({
				type: 'auto_end_prompt',
				meetingId: state.meetingId,
				reason: state.prompt.reason,
				countdownSec,
				autoEndAtMs: state.prompt.autoEndAtMs,
			})
		}
		return out
	}

	dispatch(meetingId: string, input: AutoEndGuardInput): AutoEndGuardState {
		const now = this.opts.clock.now()
		const current = this.states.get(meetingId) ?? createInitialAutoEndGuardState(meetingId, now)
		const { state, effects } = stepAutoEndGuard(current, input, now, this.opts.config)
		this.states.set(meetingId, state)

		const t = this.getTimers(meetingId)
		for (const eff of effects) {
			switch (eff.type) {
				case 'arm_idle_interval':
					this.opts.clock.clearInterval(t.idleInterval)
					t.idleInterval = this.opts.clock.setInterval(() => {
						this.dispatch(meetingId, { type: 'timer.idle_check' })
					}, eff.intervalMs)
					break
				case 'clear_idle_interval':
					this.opts.clock.clearInterval(t.idleInterval)
					t.idleInterval = null
					break
				case 'arm_farewell_interval':
					if (!t.farewellInterval) {
						t.farewellInterval = this.opts.clock.setInterval(() => {
							this.dispatch(meetingId, { type: 'timer.farewell_check' })
						}, eff.intervalMs)
					}
					break
				case 'clear_farewell_interval':
					this.opts.clock.clearInterval(t.farewellInterval)
					t.farewellInterval = null
					break
				case 'arm_countdown_timeout':
					this.opts.clock.clearTimeout(t.countdownTimeout)
					t.countdownTimeout = this.opts.clock.setTimeout(() => {
						t.countdownTimeout = null
						this.dispatch(meetingId, { type: 'timer.countdown_expired' })
					}, eff.delayMs)
					break
				case 'clear_countdown_timeout':
					this.opts.clock.clearTimeout(t.countdownTimeout)
					t.countdownTimeout = null
					break
				case 'emit_ws':
					this.opts.onEmitWs(eff.event)
					break
				case 'emit_telemetry':
					this.opts.onEmitTelemetry(eff.entry)
					break
				case 'request_workspace_farewell_tick':
					this.opts.onRequestWorkspaceFarewellTick(meetingId)
					break
				case 'publish_stop_requested':
					this.opts.pipelineBus.publish(
						{
							meetingId,
							sessionEpoch: state.sessionEpoch,
							type: 'session.stop_requested',
							payload: {
								reason: eff.reason,
								idleSec: eff.idleSec,
								...(eff.summaryReason ? { summaryReason: eff.summaryReason } : {}),
								sessionEpoch: state.sessionEpoch,
							},
						},
						'AutoEndGuardFSM',
					)
					break
			}
		}

		if (state.sessionPhase === 'completed' || state.sessionPhase === 'discarded') {
			this.clearMeeting(meetingId)
		}

		return state
	}

	clearMeeting(meetingId: string): void {
		const t = this.timers.get(meetingId)
		if (t) {
			this.opts.clock.clearInterval(t.idleInterval)
			this.opts.clock.clearInterval(t.farewellInterval)
			this.opts.clock.clearTimeout(t.countdownTimeout)
			this.timers.delete(meetingId)
		}
		this.states.delete(meetingId)
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const meetingId of [...this.timers.keys()]) {
			this.clearMeeting(meetingId)
		}
		this.states.clear()
	}
}
