import { sanitizeSpeakerLabel } from '../../../shared/peopleMatch.ts'
import type {
	AiTelemetryEntry,
	AudioTrack,
	RecordingMode,
	UsageEventInput,
} from '../../../shared/types.ts'
import type { DiarizationEvent, DiarizationStreamClient } from '../../audioIntel.ts'
import {
	type DiarActivity,
	type DiarAssignment,
	type DiarSnapshot,
	intersectSpans,
	normalizeSpans,
	type SampleSpan,
	TIMELINE_SAMPLE_RATE,
	totalSpanDuration,
} from '../../timeline.ts'
import type { LiveSessionPhase } from '../bus/events.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

const MAX_RETAINED_COVERAGE = 800
const MAX_RETAINED_ACTIVITY = 1200
const DIAR_SWITCH_SUSTAIN_SAMPLES = 1 * TIMELINE_SAMPLE_RATE // 1.0s

export interface DiarBatchAcceptResult {
	readonly accepted: boolean
	readonly speakerHint: string | null
	readonly coveredSpan: SampleSpan | null
	readonly scopedActivity: readonly DiarActivity[]
	readonly scopedAssignments: readonly DiarAssignment[]
	readonly speakerSwitch: {
		switchSample: number
		prevVoice: string
		nextVoice: string
	} | null
}

/**
 * Pure per-track interval-set Kiwy diarization tracker.
 * Preserves honest forward coverage gaps (`diarCoveredSpans`), rejects replayed/out-of-order `seq`
 * and beyond-written future ranges, enforces epoch-scoped monotonic `远端-N` voice allocation,
 * and handles R3-R6 multi-interval peer revocations deterministically.
 */
export class TrackDiarizationTracker {
	diarEnabled: boolean
	private observerEpoch = 0
	private expectedSeq = 1
	private lastHi = 0
	private coveredSpans: SampleSpan[] = []
	private activity: DiarActivity[] = []
	private readonly assignments = new Map<string, string | null>()
	private readonly epochVoiceMap = new Map<string, string>()
	private readonly usedVoices = new Set<string>()
	private readonly prefixNextSeq = new Map<string, number>()
	private latestCleanSpeakerHint: { run: string; voice: string } | null = null
	private confirmedSpeaker: string | null = null
	private candidateSpeaker: { voice: string; startSample: number } | null = null

	constructor(options?: { initialSample?: number; diarEnabled?: boolean }) {
		this.lastHi = Math.max(0, Math.round(options?.initialSample ?? 0))
		this.diarEnabled = Boolean(options?.diarEnabled)
	}

	get diarObserverEpoch(): number {
		return this.observerEpoch
	}

	get diarFrontierSamples(): number {
		return this.lastHi
	}

	get covered(): readonly SampleSpan[] {
		return this.coveredSpans
	}

	setEnabled(enabled: boolean): void {
		this.diarEnabled = enabled
		if (!enabled) {
			this.latestCleanSpeakerHint = null
			this.candidateSpeaker = null
		}
	}

	syncCursor(writtenSamples: number): void {
		this.lastHi = Math.max(this.lastHi, Math.round(writtenSamples))
	}

	advanceObserverEpoch(currentWrittenSamples: number): void {
		this.observerEpoch += 1
		this.expectedSeq = 1
		this.lastHi = Math.max(0, Math.round(currentWrittenSamples))
		this.latestCleanSpeakerHint = null
		this.candidateSpeaker = null
		this.confirmedSpeaker = null
	}

	getCurrentSpeakerHint(): string | null {
		return this.latestCleanSpeakerHint?.voice ?? null
	}

	private scopeVoiceToEpoch(rawVoice: string | null): string | null {
		const clean = rawVoice ? sanitizeSpeakerLabel(rawVoice) : ''
		if (!clean) return null
		const epochKey = `${this.observerEpoch}:${clean}`
		const existing = this.epochVoiceMap.get(epochKey)
		if (existing) return existing

		let allocated = clean
		const numbered = clean.match(/^(.*)-(\d+)$/)
		const prefix = numbered ? numbered[1]! : clean
		const parsedNum = numbered ? Number(numbered[2]) : null

		if (!this.usedVoices.has(clean)) {
			if (parsedNum !== null && Number.isInteger(parsedNum)) {
				this.prefixNextSeq.set(prefix, Math.max(this.prefixNextSeq.get(prefix) ?? 0, parsedNum))
			} else {
				this.prefixNextSeq.set(prefix, Math.max(this.prefixNextSeq.get(prefix) ?? 0, 1))
			}
		} else {
			let nextNum = Math.max(2, (this.prefixNextSeq.get(prefix) ?? 1) + 1)
			while (this.usedVoices.has(`${prefix}-${nextNum}`)) {
				nextNum += 1
			}
			allocated = `${prefix}-${nextNum}`
			this.prefixNextSeq.set(prefix, nextNum)
		}

		this.usedVoices.add(allocated)
		this.epochVoiceMap.set(epochKey, allocated)
		return allocated
	}

	pushBatch(
		batch: {
			seq?: number
			lo: number
			hi: number
			activity: readonly DiarActivity[]
			assignments: readonly DiarAssignment[]
		},
		writtenThrough: number,
	): DiarBatchAcceptResult {
		const reject: DiarBatchAcceptResult = {
			accepted: false,
			speakerHint: this.getCurrentSpeakerHint(),
			coveredSpan: null,
			scopedActivity: [],
			scopedAssignments: [],
			speakerSwitch: null,
		}

		if (
			!Number.isFinite(batch.lo) ||
			!Number.isFinite(batch.hi) ||
			batch.lo < 0 ||
			batch.hi < batch.lo
		) {
			return reject
		}
		const lo = Math.round(batch.lo)
		const hi = Math.round(batch.hi)

		if (batch.seq !== undefined) {
			if (!Number.isInteger(batch.seq) || batch.seq !== this.expectedSeq) {
				return reject
			}
		}
		if (hi > writtenThrough) {
			return reject
		}

		if (hi === lo) {
			if (lo !== this.lastHi || batch.activity.length > 0) {
				return reject
			}
		} else {
			if (lo < this.lastHi) {
				return reject
			}
			for (const [aLo, aHi, run] of batch.activity) {
				if (
					!run ||
					!Number.isFinite(aLo) ||
					!Number.isFinite(aHi) ||
					Math.round(aHi) <= Math.round(aLo) ||
					Math.round(aLo) < lo ||
					Math.round(aHi) > hi
				) {
					return reject
				}
			}
		}

		if (batch.seq !== undefined) {
			this.expectedSeq = batch.seq + 1
		}
		if (hi > lo) {
			this.coveredSpans.push([lo, hi])
			this.coveredSpans = normalizeSpans(this.coveredSpans)
			if (this.coveredSpans.length > MAX_RETAINED_COVERAGE) {
				this.coveredSpans.splice(0, this.coveredSpans.length - MAX_RETAINED_COVERAGE)
			}
			this.lastHi = hi
		}

		const ns = (run: string) => `o${this.observerEpoch}:${run}`
		const priorVoiceByRun = new Map<string, string | null>()
		const revokedVoiceByRun = new Map<string, string>()
		const scopedAssignments: DiarAssignment[] = []

		for (const [run, voice] of batch.assignments) {
			if (!run) continue
			const namespaced = ns(run)
			const prevVoice = this.assignments.get(namespaced) ?? null
			if (!priorVoiceByRun.has(namespaced)) {
				priorVoiceByRun.set(namespaced, prevVoice)
			}
			const scopedVoice = this.scopeVoiceToEpoch(voice)
			this.assignments.set(namespaced, scopedVoice)
			scopedAssignments.push([namespaced, scopedVoice])
			if (scopedVoice === null && prevVoice !== null) {
				revokedVoiceByRun.set(namespaced, prevVoice)
			}
			if (this.latestCleanSpeakerHint?.run === namespaced) {
				this.latestCleanSpeakerHint = scopedVoice ? { run: namespaced, voice: scopedVoice } : null
			}
		}

		const pendingRevoked = new Map(revokedVoiceByRun)
		const events: Array<{ pos: number; delta: 1 | -1; run: string }> = []
		const scopedActivity: DiarActivity[] = []

		for (const [aLo, aHi, run] of batch.activity) {
			const s0 = Math.round(aLo)
			const s1 = Math.round(aHi)
			const namespaced = ns(run)
			const act: DiarActivity = [s0, s1, namespaced]
			this.activity.push(act)
			scopedActivity.push(act)
			events.push({ pos: s0, delta: 1, run: namespaced })
			events.push({ pos: s1, delta: -1, run: namespaced })
		}
		events.sort((a, b) => a.pos - b.pos || a.delta - b.delta || a.run.localeCompare(b.run))

		const activeRuns = new Set<string>()
		let speakerSwitch: DiarBatchAcceptResult['speakerSwitch'] = null
		let evIdx = 0

		while (evIdx < events.length) {
			const curPos = events[evIdx]!.pos
			while (evIdx < events.length && events[evIdx]!.pos === curPos) {
				const ev = events[evIdx]!
				if (ev.delta === 1) activeRuns.add(ev.run)
				else activeRuns.delete(ev.run)
				evIdx += 1
			}
			const nextPos = evIdx < events.length ? events[evIdx]!.pos : curPos
			if (nextPos <= curPos || activeRuns.size === 0) continue

			if (activeRuns.size >= 2) {
				const peersByPriorVoice = new Map<string, string[]>()
				for (const activeRun of activeRuns) {
					const pv = priorVoiceByRun.has(activeRun)
						? (priorVoiceByRun.get(activeRun) ?? null)
						: (this.assignments.get(activeRun) ?? null)
					if (!pv) continue
					const list = peersByPriorVoice.get(pv)
					if (list) list.push(activeRun)
					else peersByPriorVoice.set(pv, [activeRun])
				}
				for (const [conflictVoice, peers] of peersByPriorVoice) {
					if (peers.length < 2) continue
					for (const activeRun of peers) {
						const revokedVoice = pendingRevoked.get(activeRun)
						if (!revokedVoice || revokedVoice !== conflictVoice) continue
						pendingRevoked.delete(activeRun)
						if (
							this.latestCleanSpeakerHint?.run === activeRun ||
							this.latestCleanSpeakerHint?.voice === revokedVoice
						) {
							this.latestCleanSpeakerHint = null
						}
					}
				}
			} else {
				const [onlyRun] = activeRuns
				if (!onlyRun) continue
				const assigned = this.assignments.get(onlyRun) ?? null
				if (assigned) {
					this.latestCleanSpeakerHint = { run: onlyRun, voice: assigned }
					if (!this.confirmedSpeaker) {
						this.confirmedSpeaker = assigned
						this.candidateSpeaker = null
					} else if (assigned === this.confirmedSpeaker) {
						this.candidateSpeaker = null
					} else {
						if (!this.candidateSpeaker || this.candidateSpeaker.voice !== assigned) {
							this.candidateSpeaker = { voice: assigned, startSample: curPos }
						}
						if (nextPos - this.candidateSpeaker.startSample >= DIAR_SWITCH_SUSTAIN_SAMPLES) {
							const prevVoice = this.confirmedSpeaker
							this.confirmedSpeaker = assigned
							speakerSwitch = {
								switchSample: this.candidateSpeaker.startSample,
								prevVoice,
								nextVoice: assigned,
							}
							this.candidateSpeaker = null
						}
					}
				} else if (this.latestCleanSpeakerHint?.run === onlyRun) {
					this.latestCleanSpeakerHint = null
				}
			}
		}

		for (const [revokedRun, revokedVoice] of pendingRevoked) {
			if (
				this.latestCleanSpeakerHint?.run === revokedRun ||
				this.latestCleanSpeakerHint?.voice === revokedVoice
			) {
				this.latestCleanSpeakerHint = null
			}
		}

		if (this.activity.length > MAX_RETAINED_ACTIVITY) {
			this.activity.splice(0, this.activity.length - MAX_RETAINED_ACTIVITY)
		}

		return {
			accepted: true,
			speakerHint: this.getCurrentSpeakerHint(),
			coveredSpan: hi > lo ? [lo, hi] : [lo, lo],
			scopedActivity,
			scopedAssignments,
			speakerSwitch,
		}
	}

	/**
	 * Exact interval-set coverage check: honestly rejects forward gaps in [lo, hi).
	 */
	isWindowCovered(lo: number, hi: number, toleranceSamples = 0): boolean {
		if (!this.diarEnabled || hi <= lo) return true
		const targetHi = Math.max(lo, hi - toleranceSamples)
		if (targetHi <= lo) return true
		const needed = targetHi - lo
		const covered = totalSpanDuration(intersectSpans(this.coveredSpans, [[lo, targetHi]]))
		return covered + toleranceSamples >= needed
	}

	hasSpeechActivity(
		lo: number,
		hi: number,
		minSpeechSamples = Math.round(0.2 * TIMELINE_SAMPLE_RATE),
	): boolean {
		if (!this.diarEnabled || hi <= lo || this.activity.length === 0) return false
		let active = 0
		for (const [aLo, aHi] of this.activity) {
			if (aHi <= lo || aLo >= hi) continue
			active += Math.min(hi, aHi) - Math.max(lo, aLo)
			if (active >= minSpeechSamples) return true
		}
		return false
	}

	snapshotForWindow(window: SampleSpan): DiarSnapshot {
		const [wLo, wHi] = window
		const covered: SampleSpan[] = []
		for (const [lo, hi] of this.coveredSpans) {
			const cLo = Math.max(wLo, lo)
			const cHi = Math.min(wHi, hi)
			if (cHi > cLo) covered.push([cLo, cHi])
		}
		const activity: DiarActivity[] = []
		const referenced = new Set<string>()
		for (const [lo, hi, run] of this.activity) {
			const aLo = Math.max(wLo, lo)
			const aHi = Math.min(wHi, hi)
			if (aHi > aLo) {
				activity.push([aLo, aHi, run])
				referenced.add(run)
			}
		}
		const assignments: DiarAssignment[] = []
		for (const run of referenced) {
			assignments.push([run, this.assignments.get(run) ?? null])
		}
		return { covered, activity, assignments }
	}

	evictBefore(sampleFloor: number): void {
		if (this.activity.length > 64) {
			this.activity = this.activity.filter(([, hi]) => hi > sampleFloor)
		}
		if (this.coveredSpans.length > 64) {
			this.coveredSpans = this.coveredSpans.filter(([, hi]) => hi > sampleFloor)
		}
	}
}

export type DiarizerFsmPhase = 'off' | 'connecting' | 'active' | 'degraded' | 'closed'

export interface DiarizerFsmState {
	readonly meetingId: string
	readonly sessionEpoch: number
	readonly sessionPhase: LiveSessionPhase
	readonly phase: DiarizerFsmPhase
	readonly mode: RecordingMode
	readonly diarTrack: AudioTrack
	readonly diarEpoch: number
	readonly reconnectAttempts: number
}

export type DiarizerFsmInput =
	| { type: 'begin_connect'; mode: RecordingMode }
	| { type: 'connect_result'; diarEpoch: number; connected: boolean }
	| { type: 'client_closed'; diarEpoch: number; intentional: boolean; maxRetries?: number }
	| { type: 'teardown' }

export function createInitialDiarizerFsmState(
	meetingId: string,
	mode: RecordingMode = 'dual',
	sessionEpoch = 0,
): DiarizerFsmState {
	return {
		meetingId,
		sessionEpoch,
		sessionPhase: 'starting',
		phase: 'off',
		mode,
		diarTrack: mode === 'mic' ? 'mic' : 'remote',
		diarEpoch: 0,
		reconnectAttempts: 0,
	}
}

export function stepDiarizerFsm(
	state: DiarizerFsmState,
	input: DiarizerFsmInput,
): { state: DiarizerFsmState; shouldReconnect: boolean } {
	switch (input.type) {
		case 'begin_connect': {
			return {
				state: {
					...state,
					mode: input.mode,
					diarTrack: input.mode === 'mic' ? 'mic' : 'remote',
					phase: 'connecting',
					diarEpoch: state.diarEpoch + 1,
				},
				shouldReconnect: false,
			}
		}

		case 'connect_result': {
			if (input.diarEpoch !== state.diarEpoch) {
				return { state, shouldReconnect: false }
			}
			return {
				state: {
					...state,
					phase: input.connected ? 'active' : 'degraded',
				},
				shouldReconnect: false,
			}
		}

		case 'client_closed': {
			if (input.diarEpoch !== state.diarEpoch) {
				return { state, shouldReconnect: false }
			}
			if (input.intentional || state.sessionPhase !== 'recording') {
				return {
					state: { ...state, phase: 'closed' },
					shouldReconnect: false,
				}
			}
			const maxRetries = input.maxRetries ?? 2
			if (state.reconnectAttempts >= maxRetries) {
				return {
					state: { ...state, phase: 'degraded' },
					shouldReconnect: false,
				}
			}
			return {
				state: {
					...state,
					phase: 'connecting',
					reconnectAttempts: state.reconnectAttempts + 1,
				},
				shouldReconnect: true,
			}
		}

		case 'teardown': {
			return {
				state: {
					...state,
					phase: 'closed',
					diarEpoch: state.diarEpoch + 1,
					reconnectAttempts: 0,
				},
				shouldReconnect: false,
			}
		}
	}
}

interface DiarizerRuntime {
	state: DiarizerFsmState
	client: DiarizationStreamClient | null
	trackers: Record<AudioTrack, TrackDiarizationTracker>
	writtenThrough: Record<AudioTrack, number>
	usage: {
		audioMs: number
		inputBytes: number
		sessionsOpened: number
		errors: number
		model: string
	}
}

export interface DiarizerControllerOptions {
	readonly realtimeBus: RealtimeBus
	readonly getDiarizationClient?: (input: {
		meetingId: string
		track: AudioTrack
		prefix: string
		onEvent: (event: DiarizationEvent) => void
		onClose?: (info: { code: number; intentional: boolean }) => void
	}) => Promise<DiarizationStreamClient | null>
	readonly isEndpointAllowed?: (
		meetingId: string,
		endpointUrl: string | undefined,
		phase: 'pre_connect' | 'connected',
	) => boolean
	readonly onDiarEnabledChanged?: (meetingId: string, track: AudioTrack, enabled: boolean) => void
	readonly onDiarObserverEpochAdvanced?: (meetingId: string, track: AudioTrack) => void
	readonly onAfterDiarBatch?: (info: {
		meetingId: string
		track: AudioTrack
		rawBatch: {
			seq?: number
			lo: number
			hi: number
			activity: readonly DiarActivity[]
			assignments: readonly DiarAssignment[]
		}
		speakerHint: string | null
	}) => void
	readonly onEmitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'>) => void
	readonly onRecordUsage: (input: UsageEventInput) => void
}

export class DiarizerController {
	private readonly opts: DiarizerControllerOptions
	private readonly sessions = new Map<string, DiarizerRuntime>()
	private readonly unsubscribers: Array<() => void> = []

	constructor(options: DiarizerControllerOptions) {
		this.opts = options

		this.unsubscribers.push(
			this.opts.realtimeBus.subscribe('session.phase_changed', 'DiarizerFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				rt.state = {
					...rt.state,
					sessionEpoch: ev.sessionEpoch,
					sessionPhase: ev.payload.phase,
					mode: ev.payload.mode,
					diarTrack: ev.payload.mode === 'mic' ? 'mic' : 'remote',
				}
				if (
					ev.payload.phase === 'paused' ||
					ev.payload.phase === 'draining' ||
					ev.payload.phase === 'finalizing' ||
					ev.payload.phase === 'completed' ||
					ev.payload.phase === 'discarded'
				) {
					void this.closeClient(rt, {
						flushBeforeClose: ev.payload.phase !== 'discarded',
						flushUsage: ev.payload.phase !== 'discarded',
					})
					if (
						ev.payload.phase === 'draining' ||
						ev.payload.phase === 'finalizing' ||
						ev.payload.phase === 'completed' ||
						ev.payload.phase === 'discarded'
					) {
						this.sessions.delete(ev.meetingId)
					}
				}
			}),
			this.opts.realtimeBus.subscribe('session.mode_changed', 'DiarizerFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				rt.state = {
					...rt.state,
					mode: ev.payload.mode,
					diarTrack: ev.payload.diarTrack,
				}
			}),
			this.opts.realtimeBus.subscribe('audio.pcm_written', 'DiarizerFSM', (ev) => {
				const rt = this.sessions.get(ev.meetingId)
				if (!rt) return
				const track = ev.payload.track
				rt.writtenThrough[track] = Math.max(rt.writtenThrough[track], ev.payload.hiSample)
				if (ev.payload.muted) return
				if (rt.state.diarTrack === track && rt.client && rt.state.phase === 'active') {
					if (
						this.opts.isEndpointAllowed &&
						!this.opts.isEndpointAllowed(ev.meetingId, rt.client.endpointUrl, 'connected')
					) {
						rt.trackers[track].setEnabled(false)
						this.opts.onDiarEnabledChanged?.(ev.meetingId, track, false)
						void this.closeClient(rt, { flushBeforeClose: false, flushUsage: false })
						return
					}
					const frameMs = Math.round((ev.payload.pcm16.length / 16000) * 1000)
					rt.client.pushPcm(ev.payload.pcm16, ev.payload.loSample)
					rt.usage.audioMs += frameMs
					rt.usage.inputBytes += ev.payload.pcm16.byteLength
				}
			}),
		)
	}

	initMeeting(input: {
		meetingId: string
		sessionEpoch: number
		mode: RecordingMode
		initialSamples?: Partial<Record<AudioTrack, number>>
	}): void {
		const prev = this.sessions.get(input.meetingId)
		if (prev) {
			void this.closeClient(prev, { flushBeforeClose: false, flushUsage: false })
		}
		const micSample = Math.max(0, input.initialSamples?.mic ?? 0)
		const remoteSample = Math.max(0, input.initialSamples?.remote ?? 0)
		this.sessions.set(input.meetingId, {
			state: createInitialDiarizerFsmState(input.meetingId, input.mode, input.sessionEpoch),
			client: null,
			trackers: {
				mic: new TrackDiarizationTracker({ initialSample: micSample, diarEnabled: false }),
				remote: new TrackDiarizationTracker({ initialSample: remoteSample, diarEnabled: false }),
			},
			writtenThrough: { mic: micSample, remote: remoteSample },
			usage: {
				audioMs: 0,
				inputBytes: 0,
				sessionsOpened: 0,
				errors: 0,
				model: 'nemotron-3-8bit',
			},
		})
	}

	getTracker(meetingId: string, track: AudioTrack): TrackDiarizationTracker | undefined {
		return this.sessions.get(meetingId)?.trackers[track]
	}

	syncWrittenCursor(meetingId: string, track: AudioTrack, samples: number): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		rt.writtenThrough[track] = Math.max(rt.writtenThrough[track], samples)
		rt.trackers[track].syncCursor(samples)
	}

	async attachIfAvailable(
		meetingId: string,
		mode: RecordingMode,
		reconnect = false,
	): Promise<void> {
		const rt = this.sessions.get(meetingId)
		if (!rt || !this.opts.getDiarizationClient) return
		if (
			this.opts.isEndpointAllowed &&
			!this.opts.isEndpointAllowed(meetingId, undefined, 'pre_connect')
		) {
			const diarTrack = mode === 'mic' ? 'mic' : 'remote'
			rt.trackers[diarTrack].setEnabled(false)
			this.opts.onDiarEnabledChanged?.(meetingId, diarTrack, false)
			return
		}

		const begin = stepDiarizerFsm(rt.state, { type: 'begin_connect', mode })
		rt.state = begin.state
		const epoch = rt.state.diarEpoch
		const diarTrack = rt.state.diarTrack
		const prefix = mode === 'mic' ? '参会者' : '远端'

		try {
			const client = await this.opts.getDiarizationClient({
				meetingId,
				track: diarTrack,
				prefix,
				onEvent: (ev) => {
					if (this.sessions.get(meetingId) !== rt) return
					if (rt.state.diarEpoch !== epoch || rt.state.diarTrack !== diarTrack) return
					this.handleClientEvent(rt, diarTrack, epoch, ev)
				},
				onClose: (info) => {
					if (this.sessions.get(meetingId) !== rt) return
					if (rt.state.diarEpoch !== epoch) return
					this.handleClientClose(rt, mode, epoch, info)
				},
			})

			if (
				this.sessions.get(meetingId) !== rt ||
				rt.state.diarEpoch !== epoch ||
				rt.state.diarTrack !== diarTrack ||
				rt.state.sessionPhase === 'paused' ||
				rt.state.sessionPhase === 'draining' ||
				rt.state.sessionPhase === 'discarded' ||
				(client &&
					this.opts.isEndpointAllowed &&
					!this.opts.isEndpointAllowed(meetingId, client.endpointUrl, 'connected'))
			) {
				await client?.close().catch(() => {})
				if (this.sessions.get(meetingId) === rt && rt.state.diarEpoch === epoch) {
					rt.state = stepDiarizerFsm(rt.state, {
						type: 'connect_result',
						diarEpoch: epoch,
						connected: false,
					}).state
					rt.trackers[diarTrack].setEnabled(false)
					this.opts.onDiarEnabledChanged?.(meetingId, diarTrack, false)
				}
				return
			}

			if (!client) {
				rt.state = stepDiarizerFsm(rt.state, {
					type: 'connect_result',
					diarEpoch: epoch,
					connected: false,
				}).state
				rt.trackers[diarTrack].setEnabled(false)
				this.opts.onDiarEnabledChanged?.(meetingId, diarTrack, false)
				return
			}

			rt.client = client
			rt.state = stepDiarizerFsm(rt.state, {
				type: 'connect_result',
				diarEpoch: epoch,
				connected: true,
			}).state
			rt.trackers[diarTrack].advanceObserverEpoch(rt.writtenThrough[diarTrack])
			rt.trackers[diarTrack].setEnabled(true)
			this.opts.onDiarObserverEpochAdvanced?.(meetingId, diarTrack)
			this.opts.onDiarEnabledChanged?.(meetingId, diarTrack, true)
			rt.usage.sessionsOpened += 1
			this.opts.onEmitTelemetry({
				kind: 'diarization',
				status: 'ok',
				label: reconnect ? 'Nemotron 分离已重连' : 'Nemotron 分离已连接',
				detail: `${diarTrack} · Very-Low RT`,
				model: 'nemotron-3-8bit',
				meetingId,
			})
		} catch (err) {
			if (this.sessions.get(meetingId) !== rt || rt.state.diarEpoch !== epoch) return
			rt.client = null
			rt.state = stepDiarizerFsm(rt.state, {
				type: 'connect_result',
				diarEpoch: epoch,
				connected: false,
			}).state
			rt.trackers[diarTrack].setEnabled(false)
			this.opts.onDiarEnabledChanged?.(meetingId, diarTrack, false)
			rt.usage.errors += 1
			this.opts.onEmitTelemetry({
				kind: 'diarization',
				status: 'error',
				label: 'Nemotron 分离未连接',
				detail: err instanceof Error ? err.message : undefined,
				model: 'nemotron-3-8bit',
				meetingId,
			})
		}
	}

	private handleClientEvent(
		rt: DiarizerRuntime,
		diarTrack: AudioTrack,
		diarEpoch: number,
		ev: DiarizationEvent,
	): void {
		if (ev.type === 'error') {
			this.opts.onEmitTelemetry({
				kind: 'diarization',
				status: 'error',
				label: 'Nemotron 推理异常',
				detail: ev.message.slice(0, 120),
				model: 'nemotron-3-8bit',
				meetingId: rt.state.meetingId,
			})
			return
		}

		if (ev.type === 'reset_ok') {
			rt.trackers[diarTrack].advanceObserverEpoch(rt.writtenThrough[diarTrack])
			this.opts.onDiarObserverEpochAdvanced?.(rt.state.meetingId, diarTrack)
			return
		}

		if (ev.type === 'batch') {
			const tracker = rt.trackers[diarTrack]
			const res = tracker.pushBatch(ev, rt.writtenThrough[diarTrack])
			if (!res.accepted || !res.coveredSpan) return

			this.opts.onAfterDiarBatch?.({
				meetingId: rt.state.meetingId,
				track: diarTrack,
				rawBatch: ev,
				speakerHint: res.speakerHint,
			})

			this.opts.realtimeBus.publish(
				{
					meetingId: rt.state.meetingId,
					sessionEpoch: rt.state.sessionEpoch,
					type: 'diar.batch',
					payload: {
						track: diarTrack,
						diarEpoch,
						seq: ev.seq ?? 0,
						lo: Math.round(ev.lo),
						hi: Math.round(ev.hi),
						coveredSpan: res.coveredSpan,
						activity: res.scopedActivity,
						assignments: res.scopedAssignments,
						speakerHint: res.speakerHint,
					},
				},
				'DiarizerFSM',
			)

			if (res.speakerSwitch) {
				this.opts.realtimeBus.publish(
					{
						meetingId: rt.state.meetingId,
						sessionEpoch: rt.state.sessionEpoch,
						type: 'diar.speaker_switch',
						payload: {
							track: diarTrack,
							diarEpoch,
							switchSample: res.speakerSwitch.switchSample,
							prevVoice: res.speakerSwitch.prevVoice,
							nextVoice: res.speakerSwitch.nextVoice,
						},
					},
					'DiarizerFSM',
				)
			}
		}
	}

	private handleClientClose(
		rt: DiarizerRuntime,
		mode: RecordingMode,
		epoch: number,
		info: { code: number; intentional: boolean },
	): void {
		const isIntentional = Boolean(info.intentional) || rt.client === null
		rt.client = null
		if (isIntentional || rt.state.sessionPhase !== 'recording') return
		rt.usage.errors += 1
		const stepped = stepDiarizerFsm(rt.state, {
			type: 'client_closed',
			diarEpoch: epoch,
			intentional: info.intentional,
		})
		rt.state = stepped.state
		this.opts.onEmitTelemetry({
			kind: 'diarization',
			status: 'error',
			label: stepped.shouldReconnect ? 'Nemotron 分离断连 · 重连中' : 'Nemotron 分离断连',
			detail: `WS ${info.code}`,
			model: 'nemotron-3-8bit',
			meetingId: rt.state.meetingId,
		})
		if (!stepped.shouldReconnect) {
			rt.trackers[rt.state.diarTrack].setEnabled(false)
			this.opts.onDiarEnabledChanged?.(rt.state.meetingId, rt.state.diarTrack, false)
			return
		}
		void this.attachIfAvailable(rt.state.meetingId, mode, true)
	}

	async flushAndClose(
		meetingId: string,
		options?: { flushBeforeClose?: boolean; flushUsage?: boolean },
	): Promise<void> {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		await this.closeClient(rt, {
			flushBeforeClose: options?.flushBeforeClose ?? true,
			flushUsage: options?.flushUsage ?? true,
		})
	}

	disableTrackDiarization(meetingId: string, track: AudioTrack): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		rt.trackers[track].setEnabled(false)
		this.opts.onDiarEnabledChanged?.(meetingId, track, false)
	}

	enforcePolicyTightening(meetingId: string): void {
		const rt = this.sessions.get(meetingId)
		if (!rt) return
		const client = rt.client
		if (!this.opts.isEndpointAllowed) return
		if (!this.opts.isEndpointAllowed(meetingId, client?.endpointUrl, 'connected')) {
			rt.trackers[rt.state.diarTrack].setEnabled(false)
			this.opts.onDiarEnabledChanged?.(meetingId, rt.state.diarTrack, false)
			void this.closeClient(rt, { flushBeforeClose: false, flushUsage: false })
		}
	}

	private async closeClient(
		rt: DiarizerRuntime,
		options: { flushBeforeClose: boolean; flushUsage: boolean },
	): Promise<void> {
		const closing = rt.client
		rt.client = null
		if (closing) {
			if (options.flushBeforeClose) {
				await closing.flush().catch(() => {})
			}
			await closing.close().catch(() => {})
		}
		rt.state = stepDiarizerFsm(rt.state, { type: 'teardown' }).state
		if (options.flushUsage) {
			this.flushRuntimeUsage(rt)
		}
	}

	private flushRuntimeUsage(rt: DiarizerRuntime): void {
		const acc = rt.usage
		if (acc.sessionsOpened === 0 && acc.audioMs === 0 && acc.errors === 0) return
		const snap = { ...acc }
		acc.audioMs = 0
		acc.inputBytes = 0
		acc.sessionsOpened = 0
		acc.errors = 0
		this.opts.onRecordUsage({
			meetingId: rt.state.meetingId,
			category: 'diarization',
			operation: `diarize_${rt.state.diarTrack}`,
			provider: 'kiwy',
			model: snap.model,
			status: snap.errors > 0 && snap.audioMs === 0 ? 'error' : 'ok',
			requestCount: Math.max(1, snap.sessionsOpened),
			audioMs: snap.audioMs,
			inputBytes: snap.inputBytes,
		})
	}

	dispose(): void {
		for (const unsub of this.unsubscribers.splice(0)) unsub()
		for (const rt of this.sessions.values()) {
			void this.closeClient(rt, { flushBeforeClose: false, flushUsage: false })
		}
		this.sessions.clear()
	}
}
