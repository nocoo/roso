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

	constructor(options: PipelineSupervisorOptions) {
		this.opts = options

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
					onOverflowRehydrate: (meetingId) => {
						void this.rehydrate(meetingId, 'mailbox_overflow')
					},
				},
			),
		)
	}

	rehydrate(meetingId: string, trigger: RehydrateTrigger): Promise<void> {
		const prev = this.inFlightRehydrations.get(meetingId) ?? Promise.resolve()
		const run = prev
			.then(() => this.runRehydrate(meetingId, trigger))
			.catch(() => {})
			.finally(() => {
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

	private async runRehydrate(meetingId: string, trigger: RehydrateTrigger): Promise<void> {
		const detail = this.opts.timelineStore.getMeeting(meetingId)
		if (!detail) return
		const epoch = this.opts.getSessionEpoch(meetingId)
		const isLive = this.opts.isLiveRecordingOrPaused(meetingId)

		// Domain 1 & 2: Unresolved gaps & pending B1 calibrations
		if (isLive && trigger !== 'draining') {
			this.opts.calibrationWorker.rehydrateFromStore(meetingId, epoch)
			this.opts.stopGapRecovery.rehydrateFromStore(meetingId, epoch, trigger)
		} else if (trigger === 'draining') {
			this.opts.stopGapRecovery.rehydrateFromStore(meetingId, epoch, 'draining')
		} else if (detail.status === 'completed') {
			const journal = this.opts.timelineStore.vault.getCaptureJournalState(meetingId)
			if (journal.hasUnresolved || journal.hasPendingCalibration) {
				await this.opts.stopGapRecovery.runStopRecoveryAndWait(meetingId, epoch)
			}
		}

		// Domain 3: Text translation (zero scan if translation.enabled === false)
		if (detail.translation?.enabled) {
			this.opts.translationWorker.rehydrateFromStore(meetingId, epoch)
		}

		// Domain 4: Paralinguistics intentionally does zero historical boot rescan (docs/07 §4.4 #4)

		// Domain 5: Annotations (sole owner of stale `revising` boot recovery) & stale final notes
		if (trigger === 'boot' || trigger === 'mailbox_overflow') {
			await this.opts.workspaceAgent.rehydrateFromStore(meetingId, trigger)
		}
	}

	dispose(): void {
		for (const unsub of this.unsubscribers) unsub()
		this.unsubscribers.length = 0
	}
}
