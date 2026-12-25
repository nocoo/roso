import { existsSync } from 'node:fs'
import type { AudioDestinationPolicy, AudioTrack } from '../../../shared/types.ts'
import { repairUnsealedWavHeader } from '../../wavWriter.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { CalibrationWorkerController } from './calibrationWorkerFsm.ts'
import type { StopGapRecoveryController } from './stopGapRecoveryFsm.ts'
import type { TimelineStore } from './timelineStore.ts'
import type { TranslationWorkerController } from './translationWorkerFsm.ts'
import type { WorkspaceAgentController } from './workspaceAgentFsm.ts'

export type RehydrateTrigger = 'boot' | 'draining' | 'mailbox_overflow'

export interface PipelineSupervisorOptions {
	readonly pipelineBus: PipelineBus
	readonly timelineStore: TimelineStore
	readonly calibrationWorker: CalibrationWorkerController
	readonly stopGapRecovery: StopGapRecoveryController
	readonly translationWorker: TranslationWorkerController
	readonly workspaceAgent: WorkspaceAgentController
	readonly getSessionEpoch: (meetingId: string) => number
	readonly isLiveRecordingOrPaused: (meetingId: string) => boolean
	readonly resolveEffectiveDestinationPolicy?: (meetingId: string) => AudioDestinationPolicy
}

/**
 * Sole owner of D2 5-domain persisted state rehydration (`docs/07` §4.4):
 * 1. Unresolved capture gaps (`StopGapRecoveryFSM`)
 * 2. Pending / retrying (< 3) Workflow-B1 calibrations (`CalibrationWorkerFSM` / `StopGapRecoveryFSM`)
 * 3. Enabled & missing turn translations (`TranslationWorkerFSM`)
 * 4. Paralinguistics: NEVER rescans historical meetings on boot (zero unexpected cloud billing)
 * 5. Stale revising/pending annotations & stale completed-meeting notes (`WorkspaceAgentFSM`)
 */
export class PipelineSupervisor {
	private readonly opts: PipelineSupervisorOptions
	private readonly unsubscribers: Array<() => void> = []
	private readonly inFlightRehydrations = new Map<string, Promise<void>>()
	private readonly pendingFollowups = new Map<string, RehydrateTrigger>()
	private readonly overflowTriggerCounts = new Map<string, number>()

	constructor(options: PipelineSupervisorOptions) {
		this.opts = options

		this.opts.pipelineBus.setOverflowRehydrateHandler((meetingId) => {
			this.overflowTriggerCounts.set(
				meetingId,
				(this.overflowTriggerCounts.get(meetingId) ?? 0) + 1,
			)
			void this.rehydrate(meetingId, 'mailbox_overflow')
		})

		this.unsubscribers.push(
			this.opts.pipelineBus.subscribe(
				'session.phase_changed',
				'PipelineSupervisor',
				(ev) => {
					if (ev.payload.phase === 'draining') {
						void this.rehydrate(ev.meetingId, 'draining')
					}
				},
				{
					kind: 'persistent',
					capacity: 64,
					rehydrateLowWatermark: 32,
				},
			),
		)
	}

	getOverflowTriggerCount(meetingId: string): number {
		return this.overflowTriggerCounts.get(meetingId) ?? 0
	}

	rehydrate(meetingId: string, trigger: RehydrateTrigger): Promise<void> {
		const existing = this.inFlightRehydrations.get(meetingId)
		if (existing) {
			// Coalesce concurrent multi-domain overflow triggers into at most one follow-up pass.
			const prevPending = this.pendingFollowups.get(meetingId)
			if (!prevPending || trigger === 'draining' || trigger === 'boot') {
				this.pendingFollowups.set(meetingId, trigger)
			}
			return existing
		}

		const run = (async () => {
			let currentTrigger: RehydrateTrigger | undefined = trigger
			while (currentTrigger) {
				const trig = currentTrigger
				currentTrigger = undefined
				await this.runRehydrate(meetingId, trig)
				const next = this.pendingFollowups.get(meetingId)
				if (next) {
					this.pendingFollowups.delete(meetingId)
					currentTrigger = next
				}
			}
		})().finally(() => {
			if (this.inFlightRehydrations.get(meetingId) === run) {
				this.inFlightRehydrations.delete(meetingId)
			}
		})
		this.inFlightRehydrations.set(meetingId, run)
		return run
	}

	async rehydrateAllOnBoot(): Promise<void> {
		const candidateIds = this.opts.timelineStore.vault.listMeetingIdsNeedingBootRehydration()
		for (const meetingId of candidateIds) {
			await this.rehydrate(meetingId, 'boot')
		}
	}

	private reportDomainFault(
		meetingId: string,
		sessionEpoch: number,
		trigger: RehydrateTrigger,
		domain: string,
		err: unknown,
	): void {
		const msg = err instanceof Error ? err.message : String(err)
		this.opts.pipelineBus.publish(
			{
				meetingId,
				sessionEpoch,
				type: 'telemetry.fault',
				payload: {
					module: 'PipelineSupervisor',
					bus: 'pipeline',
					critical: false,
					error: `[trigger=${trigger} domain=${domain}] ${msg}`,
				},
			},
			'BusFaultIsolation',
		)
	}

	private async runRehydrate(meetingId: string, trigger: RehydrateTrigger): Promise<void> {
		const vault = this.opts.timelineStore.vault
		const detail = this.opts.timelineStore.getMeeting(meetingId)
		if (!detail) return
		const epoch = this.opts.getSessionEpoch(meetingId)
		const isLive = this.opts.isLiveRecordingOrPaused(meetingId)

		// Crash-orphaned live/paused meeting recovery on boot:
		// Enumerate BOTH physical tracks regardless of current detail.mode (handles mid-mode-switch crash!),
		// repair any unsealed streaming WAV headers, reconcile un-journaled WAV tails into unresolved gaps,
		// seal track assets, recover durationSec, and transition to 'completed' (notesStale=true).
		let effectiveStatus = detail.status
		if (!isLive && (detail.status === 'live' || detail.status === 'paused')) {
			try {
				const policy: AudioDestinationPolicy =
					this.opts.resolveEffectiveDestinationPolicy?.(meetingId) ??
					(vault.hasMeetingLocalOnlyPolicy(meetingId) ? 'local_only' : 'cloud_allowed')
				let maxRecoveredAudioMs = 0
				for (const track of ['mic', 'remote'] as AudioTrack[]) {
					const wavPath = vault.audioPath(detail.dirName, track)
					if (!existsSync(wavPath)) continue
					const { samples: wavSamples, durationMs } = repairUnsealedWavHeader(wavPath)
					if (durationMs > maxRecoveredAudioMs) maxRecoveredAudioMs = durationMs
					const nextRegion = vault.getTrackNextRegion(meetingId, track)
					if (wavSamples > 0) {
						this.opts.timelineStore.reconcileStartupTrackJournal({
							meetingId,
							track,
							initialWavSamples: wavSamples,
							initialRegion: nextRegion,
							destinationPolicy: policy,
						})
					}
					vault.sealTrackAsset(meetingId, track, wavPath)
				}
				const recoveredDurationSec =
					maxRecoveredAudioMs > 0
						? Math.max(detail.durationSec, Math.max(1, Math.round(maxRecoveredAudioMs / 1000)))
						: detail.durationSec
				vault.updateMeetingStatus(
					meetingId,
					{ status: 'completed', durationSec: recoveredDurationSec },
					{ setNotesStale: true },
				)
				effectiveStatus = 'completed'
			} catch (err) {
				this.reportDomainFault(meetingId, epoch, trigger, 'crash_reconcile', err)
			}
		}

		// Domain 1 & 2: Unresolved gaps & pending B1 calibrations
		try {
			if (isLive && trigger !== 'draining') {
				this.opts.calibrationWorker.rehydrateFromStore(meetingId, epoch)
				this.opts.stopGapRecovery.rehydrateFromStore(meetingId, epoch, trigger)
			} else if (trigger === 'draining') {
				this.opts.stopGapRecovery.rehydrateFromStore(meetingId, epoch, 'draining')
			} else if (effectiveStatus === 'completed') {
				const journal = vault.getCaptureJournalState(meetingId)
				if (journal.hasUnresolved || journal.hasPendingCalibration) {
					await this.opts.stopGapRecovery.runStopRecoveryAndWait(meetingId, epoch)
				}
			}
		} catch (err) {
			this.reportDomainFault(meetingId, epoch, trigger, 'gaps_and_calibration', err)
		}

		// Domain 3: Text translation (zero scan if translation.enabled === false)
		try {
			const latestForTrans = this.opts.timelineStore.getMeetingSummary(meetingId) ?? detail
			if (latestForTrans.translation?.enabled) {
				this.opts.translationWorker.rehydrateFromStore(meetingId, epoch)
			}
		} catch (err) {
			this.reportDomainFault(meetingId, epoch, trigger, 'translation', err)
		}

		// Domain 4: Paralinguistics intentionally does zero historical boot rescan (docs/07 §4.4 #4)

		// Domain 5: Annotations (sole owner of stale `revising` boot recovery) & stale final notes
		if (trigger === 'boot' || trigger === 'mailbox_overflow') {
			try {
				await this.opts.workspaceAgent.rehydrateFromStore(meetingId, trigger)
			} catch (err) {
				this.reportDomainFault(meetingId, epoch, trigger, 'workspace_and_notes', err)
			}
		}
	}

	dispose(): void {
		this.opts.pipelineBus.setOverflowRehydrateHandler(null)
		for (const unsub of this.unsubscribers) unsub()
		this.unsubscribers.length = 0
		this.pendingFollowups.clear()
	}
}
