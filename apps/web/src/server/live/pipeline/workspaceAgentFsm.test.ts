import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { UserAnnotation } from '../../../shared/types.ts'
import type { LlmProvider } from '../../providers.ts'
import { WorkspaceVault } from '../../vault.ts'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import { TimelineStore } from './timelineStore.ts'
import {
	createInitialWorkspaceAgentFsmState,
	stepWorkspaceAgentFsm,
	WorkspaceAgentController,
} from './workspaceAgentFsm.ts'

describe('T1 WorkspaceAgentFSM', () => {
	it('prioritizes annotations over periodic ticks and final notes, handles idle skip vs hasPendingDbTurns, and drops stale runIds', () => {
		let state = createInitialWorkspaceAgentFsmState('m-1')
		const now = 10_000

		// Enter recording without initial content -> arms periodic timer
		const r1 = stepWorkspaceAgentFsm(
			state,
			{
				type: 'session_phase_changed',
				sessionPhase: 'recording',
				sessionEpoch: 1,
				hasInitialContent: false,
				firstTickDelayMs: 5_000,
				periodicIntervalMs: 30_000,
			},
			now,
		)
		state = r1.state
		assert.equal(state.phase, 'waiting_tick')
		assert.ok(r1.effects.some((e) => e.type === 'arm_periodic_timer' && e.delayMs === 30_000))

		// Idle periodic timer with 0 dirty turns and no DB turns skips work & re-arms
		const rIdle = stepWorkspaceAgentFsm(
			state,
			{
				type: 'periodic_timer_fired',
				periodicIntervalMs: 30_000,
				shouldConsolidateNow: false,
				hasPendingDbTurns: false,
			},
			now + 30_000,
		)
		state = rIdle.state
		assert.equal(state.phase, 'waiting_tick')
		assert.equal(state.activeRunId, null)

		// First turn arrival shortens timer to firstTickDelayMs
		const rTurn = stepWorkspaceAgentFsm(
			state,
			{
				type: 'turns_updated',
				turnCount: 1,
				firstTickDelayMs: 5_000,
				periodicIntervalMs: 30_000,
			},
			now + 31_000,
		)
		state = rTurn.state
		assert.ok(rTurn.effects.some((e) => e.type === 'arm_periodic_timer' && e.delayMs === 5_000))

		// Periodic timer fires -> starts incremental run 1
		const rRun1 = stepWorkspaceAgentFsm(
			state,
			{
				type: 'periodic_timer_fired',
				periodicIntervalMs: 30_000,
				shouldConsolidateNow: false,
				hasPendingDbTurns: true,
			},
			now + 36_000,
		)
		state = rRun1.state
		assert.equal(state.phase, 'running_incremental')
		const run1 = state.activeRunId!

		// While run 1 is active, enqueue BOTH a periodic tick, final notes, AND a user annotation
		const ann: UserAnnotation = {
			id: 'ann-prio',
			meetingId: 'm-1',
			scope: 'transcript',
			targetId: 't-1',
			quote: 'Magpy',
			note: 'Magpie',
			status: 'pending',
			createdAt: new Date(now).toISOString(),
		}
		state = stepWorkspaceAgentFsm(state, { type: 'schedule_tick' }, now + 37_000).state
		state = stepWorkspaceAgentFsm(state, { type: 'request_final_notes' }, now + 37_100).state
		state = stepWorkspaceAgentFsm(
			state,
			{ type: 'enqueue_annotation', annotation: ann, highPriority: true },
			now + 37_200,
		).state

		// Stale runId completion is ignored
		const stale = stepWorkspaceAgentFsm(
			state,
			{
				type: 'run_completed',
				runId: run1 + 99,
				periodicIntervalMs: 30_000,
				shouldConsolidateNow: false,
			},
			now + 37_500,
		)
		assert.equal(stale.state.activeRunId, run1)

		// Completing run 1 MUST dequeue annotation FIRST (Priority 1 > Periodic > FinalNotes)
		const after1 = stepWorkspaceAgentFsm(
			state,
			{
				type: 'run_completed',
				runId: run1,
				periodicIntervalMs: 30_000,
				shouldConsolidateNow: false,
			},
			now + 38_000,
		)
		state = after1.state
		assert.equal(state.phase, 'running_annotation')
		const run2 = state.activeRunId!
		assert.ok(
			after1.effects.some((e) => e.type === 'start_workspace_job' && e.mode === 'annotation'),
		)

		// Completing annotation dequeues periodic tick SECOND
		const after2 = stepWorkspaceAgentFsm(
			state,
			{
				type: 'run_completed',
				runId: run2,
				periodicIntervalMs: 30_000,
				shouldConsolidateNow: false,
			},
			now + 39_000,
		)
		state = after2.state
		assert.equal(state.phase, 'running_incremental')
		const run3 = state.activeRunId!

		// Completing periodic tick dequeues final notes THIRD
		const after3 = stepWorkspaceAgentFsm(
			state,
			{
				type: 'run_completed',
				runId: run3,
				periodicIntervalMs: 30_000,
				shouldConsolidateNow: false,
			},
			now + 40_000,
		)
		assert.equal(after3.state.phase, 'finalizing_notes')
		assert.ok(after3.effects.some((e) => e.type === 'start_finalizing_notes'))
	})

	it('recovers stale revising annotations on boot (already-applied vs 1-retry vs cap) and gates final notes on unresolved capture gaps', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-t1-wsagent-'))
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

		try {
			const mtg = vault.createMeeting({ title: 'Boot Recovery & Gate', mode: 'remote' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-1',
				at: '00:01',
				track: 'remote',
				speaker: '远端-1',
				text: '我们已经切到 Magpie 网关了。',
				startMs: 0,
				endMs: 2000,
				final: true,
			})

			// Annotation 1: already reflected in target turn text -> boot recovery marks applied WITHOUT calling LLM!
			vault.upsertAnnotation({
				id: 'ann-already-applied',
				meetingId: mtg.id,
				scope: 'transcript',
				targetId: 't-1',
				quote: 'Magpy',
				note: 'Magpie',
				status: 'revising',
				createdAt: new Date(clock.now()).toISOString(),
			})
			// Annotation 2: NOT yet reflected -> boot recovery retries at most once; LLM fails -> marks failed
			vault.upsertAnnotation({
				id: 'ann-needs-retry',
				meetingId: mtg.id,
				scope: 'workspace',
				targetId: 'node-1',
				quote: '旧标题',
				note: '请补充风险结论并重写',
				status: 'revising',
				createdAt: new Date(clock.now()).toISOString(),
			})

			let llmCalls = 0
			const failingLlm: LlmProvider = {
				id: 'fail-llm',
				async generateText() {
					llmCalls += 1
					throw new Error('upstream 502')
				},
				async generateWithTools() {
					llmCalls += 1
					throw new Error('upstream 502')
				},
			}

			const ctrl = new WorkspaceAgentController({
				clock,
				pipelineBus,
				timelineStore: store,
				getLlm: () => failingLlm,
				getEffort: () => 'low',
				getLocale: () => 'zh',
				getPreMeetingBrief: () => ({
					attendeesBlock: '',
					contextBlock: '',
					hasMaterials: false,
					fingerprint: 'empty',
				}),
				buildMeetingHotwords: () => [],
				runWithWriteLock: async (_mId, fn) => await fn(),
				isSessionLiveAndUnpaused: () => false,
				getActiveSessionTurnSeq: () => 1,
				getLastRawSpeaker: () => undefined,
				applySessionSpeakerOverride: () => {},
				getAutoEndActivitySnapshot: () => null,
				notifyAutoEndWorkspaceTickCompleted: () => {},
				notifyAutoEndFarewellSuggestion: () => {},
				onEmitWs: () => {},
				onEmitTelemetry: () => 'tel-1',
				onRecordUsage: () => {},
			})

			await ctrl.rehydrateFromStore(mtg.id, 'boot')
			const afterBoot = vault.getMeeting(mtg.id)!
			assert.equal(
				afterBoot.annotations.find((a) => a.id === 'ann-already-applied')?.status,
				'applied',
			)
			assert.equal(afterBoot.annotations.find((a) => a.id === 'ann-needs-retry')?.status, 'failed')
			assert.equal(llmCalls, 1, 'already-applied annotation must not call LLM')

			// Integrity gate: unresolved journal gap blocks final notes synthesis and sets notesStale=true
			vault.recordCaptureJournalOutcome(mtg.id, {
				track: 'remote',
				region: 0,
				loSample: 0,
				hiSample: 16_000,
				windowHash: 'unres-gate',
				outcome: 'unresolved',
				settledToSample: 16_000,
				destinationPolicy: 'cloud_allowed',
			})
			const finalRes = await ctrl.requestFinalNotesAndWait(mtg.id, { durationSec: 10 })
			assert.equal(finalRes.notesReady, false)
			assert.equal(finalRes.pendingRecovery, true)
			assert.equal(vault.getMeeting(mtg.id)?.rosoProgress?.notesStale, true)

			ctrl.dispose()
		} finally {
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
