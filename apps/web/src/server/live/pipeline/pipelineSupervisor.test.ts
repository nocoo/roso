import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { WorkspaceVault } from '../../vault.ts'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import type { CalibrationWorkerController } from './calibrationWorkerFsm.ts'
import { PipelineSupervisor } from './pipelineSupervisor.ts'
import type { StopGapRecoveryController } from './stopGapRecoveryFsm.ts'
import { TimelineStore } from './timelineStore.ts'
import type { TranslationWorkerController } from './translationWorkerFsm.ts'
import type { WorkspaceAgentController } from './workspaceAgentFsm.ts'

describe('T1 PipelineSupervisor (D2 5-domain rehydration)', () => {
	it('routes boot, draining, and mailbox_overflow across D2 domains without scanning disabled translations or historical paralinguistics', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-t1-supervisor-'))
		const vault = new WorkspaceVault(dir)
		const clock = new FakeClock(1_700_000_000_000)
		const realtimeBus = new RealtimeBus({ clock })
		const pipelineBus = new PipelineBus({ clock })
		const store = new TimelineStore({
			vault,
			clock,
			realtimeBus,
			pipelineBus,
			getSessionEpoch: () => 1,
			isRecordingActive: () => false,
		})

		const calls: string[] = []
		let liveMeetingId: string | null = null

		const fakeCal = {
			rehydrateFromStore(mId: string, epoch: number) {
				calls.push(`cal:${mId}:${epoch}`)
			},
		} as unknown as CalibrationWorkerController
		const fakeStopGap = {
			rehydrateFromStore(mId: string, epoch: number, trigger: string) {
				calls.push(`stopgap-rehydrate:${mId}:${epoch}:${trigger}`)
			},
			async runStopRecoveryAndWait(mId: string, epoch: number) {
				calls.push(`stopgap-run:${mId}:${epoch}`)
				return { hasRemainingGaps: false, reason: 'all_clear' as const }
			},
		} as unknown as StopGapRecoveryController
		const fakeTr = {
			rehydrateFromStore(mId: string, epoch: number) {
				calls.push(`tr:${mId}:${epoch}`)
			},
		} as unknown as TranslationWorkerController
		const fakeWs = {
			async rehydrateFromStore(mId: string, trigger: string) {
				calls.push(`ws:${mId}:${trigger}`)
			},
		} as unknown as WorkspaceAgentController

		const supervisor = new PipelineSupervisor({
			pipelineBus,
			timelineStore: store,
			calibrationWorker: fakeCal,
			stopGapRecovery: fakeStopGap,
			translationWorker: fakeTr,
			workspaceAgent: fakeWs,
			getSessionEpoch: () => 2,
			isLiveRecordingOrPaused: (mId) => mId === liveMeetingId,
		})

		try {
			// Meeting A: completed with unresolved gap + translation DISABLED -> boot recovers gap & ws, skips translation
			const mtgA = vault.createMeeting({
				title: 'Completed Gap No Translation',
				mode: 'remote',
				translation: { enabled: false, targetLang: 'zh', scope: 'remote' },
			})
			vault.updateMeetingStatus(mtgA.id, { status: 'completed', durationSec: 12 })
			vault.recordCaptureJournalOutcome(mtgA.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 16_000,
				windowHash: 'boot-gap-a',
				outcome: 'unresolved',
				settledToSample: 16_000,
				destinationPolicy: 'cloud_allowed',
			})

			// Meeting B: completed with stale revising annotation + translation ENABLED
			const mtgB = vault.createMeeting({
				title: 'Stale Annotation With Translation',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'zh', scope: 'remote' },
			})
			vault.updateMeetingStatus(mtgB.id, { status: 'completed', durationSec: 12 })
			vault.upsertAnnotation({
				id: 'ann-b-1',
				meetingId: mtgB.id,
				scope: 'workspace',
				targetId: 'n-1',
				quote: 'a',
				note: 'b',
				status: 'revising',
				createdAt: new Date(clock.now()).toISOString(),
			})

			await supervisor.rehydrateAllOnBoot()
			assert.ok(calls.includes(`stopgap-run:${mtgA.id}:2`))
			assert.ok(calls.includes(`ws:${mtgA.id}:boot`))
			assert.equal(
				calls.some((c) => c.startsWith(`tr:${mtgA.id}`)),
				false,
				'disabled translation must not rescan',
			)
			assert.ok(calls.includes(`tr:${mtgB.id}:2`))
			assert.ok(calls.includes(`ws:${mtgB.id}:boot`))

			// Live meeting receiving mailbox_overflow rehydrates calibration + stopGap + translation + ws
			calls.length = 0
			liveMeetingId = mtgB.id
			await supervisor.rehydrate(mtgB.id, 'mailbox_overflow')
			assert.deepEqual(calls, [
				`cal:${mtgB.id}:2`,
				`stopgap-rehydrate:${mtgB.id}:2:mailbox_overflow`,
				`tr:${mtgB.id}:2`,
				`ws:${mtgB.id}:mailbox_overflow`,
			])

			// Draining phase_changed event triggers draining rehydration automatically
			calls.length = 0
			liveMeetingId = null
			pipelineBus.publish(
				{
					meetingId: mtgA.id,
					sessionEpoch: 2,
					type: 'session.phase_changed',
					payload: {
						prevPhase: 'sealing',
						phase: 'draining',
						sessionEpoch: 2,
						mode: 'remote',
						destinationPolicy: 'cloud_allowed',
						captureGeneration: 1,
						region: 0,
					},
				},
				'SessionLifecycleFSM',
			)
			await pipelineBus.waitForIdle()
			assert.deepEqual(calls, [`stopgap-rehydrate:${mtgA.id}:2:draining`])
		} finally {
			supervisor.dispose()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
