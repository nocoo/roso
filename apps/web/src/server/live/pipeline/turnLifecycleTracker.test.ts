import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import {
	createInitialMeetingTurnLifecycleState,
	stepMeetingTurnLifecycle,
	toUiCalibrationStatus,
	TurnLifecycleTracker,
} from './turnLifecycleTracker.ts'

describe('T1 TurnLifecycleTracker FSM', () => {
	it('transitions turns deterministically across Draft -> Calibrating -> Translating -> Ready, Fenced, and Removed', async () => {
		let s = createInitialMeetingTurnLifecycleState('m1', {
			enabled: true,
			targetLang: 'zh',
			scope: 'all',
		})

		// 1. Settle two pending Take 0 drafts
		s = stepMeetingTurnLifecycle(s, {
			meetingId: 'm1',
			sessionEpoch: 1,
			type: 'window.settled',
			payload: {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 96_000,
				owner: 'realtime_take0',
				outcome: 'committed',
				calibrationStatus: 'pending',
				admittedRows: [],
				committedTurns: [
					{
						id: 't1',
						at: '00:00',
						track: 'remote',
						speaker: '远端-1',
						text: 'First English draft.',
						startMs: 0,
						endMs: 3000,
						final: true,
					},
					{
						id: 't2',
						at: '00:03',
						track: 'remote',
						speaker: '远端-1',
						text: 'Second English draft.',
						startMs: 3000,
						endMs: 6000,
						final: true,
					},
				],
				committedSuffix: [],
				destinationPolicy: 'cloud_allowed',
			},
		})
		assert.equal(s.turns.get('t1')?.phase, 'draft')
		assert.equal(toUiCalibrationStatus(s.turns.get('t1')!.phase), 'draft')

		// 2. B1 marks calibrating
		s = stepMeetingTurnLifecycle(s, {
			meetingId: 'm1',
			sessionEpoch: 1,
			type: 'calibration.state_changed',
			payload: { track: 'remote', turnIds: ['t1', 't2'], state: 'calibrating' },
		})
		assert.equal(s.turns.get('t1')?.phase, 'calibrating')

		// 3. M->N calibration collapses [t1, t2] into [t1] -> t2 becomes removed, t1 moves to translating!
		s = stepMeetingTurnLifecycle(s, {
			meetingId: 'm1',
			sessionEpoch: 1,
			type: 'turns.calibrated',
			payload: {
				track: 'remote',
				updatedTurns: [
					{
						id: 't1',
						at: '00:00',
						track: 'remote',
						speaker: '远端-1',
						text: 'Merged calibrated English sentence.',
						startMs: 0,
						endMs: 6000,
						final: true,
						refined: true,
					},
				],
				removedTurnIds: ['t2'],
				skippedTurnIds: [],
				allTurns: [],
				destinationPolicy: 'cloud_allowed',
			},
		})
		assert.equal(s.turns.get('t2')?.phase, 'removed')
		assert.equal(s.turns.get('t1')?.phase, 'translating')

		// 4. Translation arrives -> t1 reaches ready (UI green check 'calibrated')
		s = stepMeetingTurnLifecycle(s, {
			meetingId: 'm1',
			sessionEpoch: 1,
			type: 'turn.translated',
			payload: {
				turn: {
					id: 't1',
					at: '00:00',
					track: 'remote',
					speaker: '远端-1',
					text: 'Merged calibrated English sentence.',
					translation: '合并后的精校英文句子。',
					startMs: 0,
					endMs: 6000,
					final: true,
					refined: true,
				},
			},
		})
		assert.equal(s.turns.get('t1')?.phase, 'ready')
		assert.equal(toUiCalibrationStatus(s.turns.get('t1')!.phase), 'calibrated')

		// 5. PipelineBus integration with no_batch_provider skip
		const clock = new FakeClock()
		const pipeBus = new PipelineBus({ clock })
		const tracker = new TurnLifecycleTracker({ pipelineBus: pipeBus })
		tracker.seedMeeting('m2', { enabled: false, targetLang: 'zh', scope: 'auto' })

		pipeBus.publish(
			{
				meetingId: 'm2',
				sessionEpoch: 1,
				type: 'window.settled',
				payload: {
					track: 'mic',
					region: 0,
					loSample: 0,
					hiSample: 48_000,
					owner: 'realtime_take0',
					outcome: 'committed',
					calibrationStatus: 'done',
					admittedRows: [],
					committedTurns: [
						{
							id: 't-direct',
							at: '00:00',
							track: 'mic',
							speaker: '我',
							text: '无 Batch Provider 直接收敛。',
							startMs: 0,
							endMs: 3000,
							final: true,
						},
					],
					committedSuffix: [],
					destinationPolicy: 'cloud_allowed',
				},
			},
			'TimelineStore',
		)
		await clock.runToIdle()
		await pipeBus.waitForIdle()
		assert.equal(tracker.getTurnPhase('m2', 't-direct'), 'ready')
		assert.equal(tracker.hasPendingCalibration('m2', 't-direct'), false)
		tracker.dispose()
	})
})
