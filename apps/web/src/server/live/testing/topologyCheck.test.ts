import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { MeetingOrchestrator } from '../../orchestrator.ts'
import { MockLlmProvider, MockSttProvider } from '../../providers.ts'
import { WorkspaceVault } from '../../vault.ts'
import { FakeClock } from '../bus/clock.ts'
import {
	EVENT_DICTIONARY,
	type LiveModuleId,
	MODULE_TOPOLOGY_MANIFEST,
	type ModuleTopologySpec,
	TopologyViolationError,
} from '../bus/events.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus, type RealtimeFaultNotification } from '../bus/realtimeBus.ts'
import {
	assertRuntimeTopologyMatchesManifest,
	validateStaticTopologyManifest,
} from './topologyCheck.ts'

describe('T2 Dual-Bus Semantics & Topology Contract Gates', () => {
	it('validates static 17-module manifest ownership, persistence outcomes, and cross-bus DAG whitelist', () => {
		const res = validateStaticTopologyManifest()
		assert.equal(res.valid, true, res.violations.join('\n'))

		const clock = new FakeClock()
		const rtBus = new RealtimeBus({ clock })
		const pipeBus = new PipelineBus({ clock })

		for (const [rawMod, spec] of Object.entries(MODULE_TOPOLOGY_MANIFEST)) {
			const mod = rawMod as LiveModuleId
			for (const rtEv of spec.consumesRealtime) {
				rtBus.subscribe(rtEv, mod, () => {})
			}
			for (const pEv of spec.consumesPipeline) {
				pipeBus.subscribe(pEv, mod, () => {})
			}
		}

		assert.doesNotThrow(() =>
			assertRuntimeTopologyMatchesManifest({
				realtimeBus: rtBus,
				pipelineBus: pipeBus,
			}),
		)

		// Undeclared runtime subscription must fail closed
		const unsubIllegal = pipeBus.subscribe('notes.ready', 'TranslationWorkerFSM', () => {})
		assert.throws(
			() =>
				assertRuntimeTopologyMatchesManifest({
					realtimeBus: rtBus,
					pipelineBus: pipeBus,
				}),
			TopologyViolationError,
		)
		unsubIllegal()

		// Negative counterexample 1: explicit cycle between two pipeline modules MUST fail DFS DAG gate
		const cyclicManifest: Record<string, ModuleTopologySpec> = {
			...MODULE_TOPOLOGY_MANIFEST,
			CalibrationWorkerFSM: {
				...MODULE_TOPOLOGY_MANIFEST.CalibrationWorkerFSM,
				consumesPipeline: [
					...MODULE_TOPOLOGY_MANIFEST.CalibrationWorkerFSM.consumesPipeline,
					'recovery.converged',
				],
			},
			StopGapRecoveryFSM: {
				...MODULE_TOPOLOGY_MANIFEST.StopGapRecoveryFSM,
				consumesPipeline: [
					...MODULE_TOPOLOGY_MANIFEST.StopGapRecoveryFSM.consumesPipeline,
					'calibration.state_changed',
				],
			},
		}
		const cycleRes = validateStaticTopologyManifest(cyclicManifest, EVENT_DICTIONARY)
		assert.equal(cycleRes.valid, false)
		assert.ok(
			cycleRes.violations.some((v) => v.includes('Cycle detected in module event DAG')),
			`Expected DAG cycle violation, got: ${cycleRes.violations.join('; ')}`,
		)

		// Negative counterexample 2: forbidden Pipeline -> Realtime reverse edge MUST fail static gate
		const reverseEdgeManifest: Record<string, ModuleTopologySpec> = {
			...MODULE_TOPOLOGY_MANIFEST,
			TranslationWorkerFSM: {
				...MODULE_TOPOLOGY_MANIFEST.TranslationWorkerFSM,
				consumesRealtime: ['audio.pcm_written'],
			},
		}
		const revRes = validateStaticTopologyManifest(reverseEdgeManifest, EVENT_DICTIONARY)
		assert.equal(revRes.valid, false)
		assert.ok(
			revRes.violations.some((v) => v.includes('must not subscribe directly to RealtimeBus')),
			`Expected reverse-edge violation, got: ${revRes.violations.join('; ')}`,
		)
	})

	it('enforces sole-owner publisher authorization across RealtimeBus and PipelineBus', () => {
		const clock = new FakeClock()
		const rtBus = new RealtimeBus({ clock })
		const pipeBus = new PipelineBus({ clock })

		assert.throws(
			() =>
				rtBus.publish(
					{
						meetingId: 'm1',
						sessionEpoch: 1,
						type: 'watermark.advanced',
						payload: { track: 'mic', region: 0, settledThrough: 16_000, committedSuffix: [] },
					},
					'TrackAdmissionFSM',
				),
			TopologyViolationError,
		)

		assert.throws(
			() =>
				pipeBus.publish(
					{
						meetingId: 'm1',
						sessionEpoch: 1,
						type: 'turns.calibrated',
						payload: {
							track: 'remote',
							updatedTurns: [],
							removedTurnIds: [],
							skippedTurnIds: [],
							allTurns: [],
							destinationPolicy: 'cloud_allowed',
						},
					},
					'CalibrationWorkerFSM',
				),
			TopologyViolationError,
		)
	})

	it('delivers RealtimeBus events in breadth-first causal FIFO order, coalesces ephemerals, and isolates faults', () => {
		const clock = new FakeClock(1000)
		const faults: RealtimeFaultNotification[] = []
		const rtBus = new RealtimeBus({
			clock,
			audioLevelMinIntervalMs: 66,
			onFault: (f) => faults.push(f),
		})

		const trace: string[] = []

		// Sub 1 derives stt.delta while handling audio.pcm_written; Sub 2 MUST still see audio.pcm_written BEFORE stt.delta!
		rtBus.subscribe('audio.pcm_written', 'StreamSttFSM', (ev) => {
			trace.push(`stt:pcm:${ev.payload.hiSample}`)
			rtBus.publish(
				{
					meetingId: ev.meetingId,
					sessionEpoch: ev.sessionEpoch,
					type: 'stt.delta',
					payload: {
						track: 'remote',
						streamEpoch: 1,
						text: 'hello',
						audioSample: ev.payload.hiSample,
					},
				},
				'StreamSttFSM',
			)
			// Queue multiple ephemeral hypotheses during the same synchronous frame -> coalesced to latest!
			rtBus.publish(
				{
					meetingId: ev.meetingId,
					sessionEpoch: ev.sessionEpoch,
					type: 'stt.hypothesis',
					payload: { track: 'remote', streamEpoch: 1, text: 'hel' },
				},
				'StreamSttFSM',
			)
			rtBus.publish(
				{
					meetingId: ev.meetingId,
					sessionEpoch: ev.sessionEpoch,
					type: 'stt.hypothesis',
					payload: { track: 'remote', streamEpoch: 1, text: 'hello world' },
				},
				'StreamSttFSM',
			)
		})

		// Sidecar throws -> isolated fault, critical false
		rtBus.subscribe('audio.pcm_written', 'LiveTranslateFSM', () => {
			throw new Error('sidecar boom')
		})

		// Critical subscriber still receives audio.pcm_written BEFORE derived stt.delta!
		rtBus.subscribe('audio.pcm_written', 'TrackAdmissionFSM', (ev) => {
			trace.push(`admit:pcm:${ev.payload.hiSample}`)
		})
		rtBus.subscribe('stt.delta', 'TrackAdmissionFSM', (ev) => {
			trace.push(`admit:delta:${ev.payload.text}`)
		})
		rtBus.subscribe('stt.hypothesis', 'LiveStageProjection', (ev) => {
			trace.push(`stage:hyp:${ev.payload.text}`)
		})

		rtBus.publish(
			{
				meetingId: 'm1',
				sessionEpoch: 1,
				type: 'audio.pcm_written',
				payload: {
					track: 'remote',
					pcm16: new Int16Array(160),
					loSample: 0,
					hiSample: 160,
					rms: 0.1,
					peak: 0.3,
					speechFrame: true,
					muted: false,
					ambientFloorRms: 0.005,
					liveEgressAllowed: true,
				},
			},
			'AudioIngestFSM',
		)

		assert.deepEqual(trace, [
			'stt:pcm:160',
			'admit:pcm:160',
			'admit:delta:hello',
			'stage:hyp:hello world',
		])
		assert.equal(faults.length, 1)
		assert.equal(faults[0]?.module, 'LiveTranslateFSM')
		assert.equal(faults[0]?.critical, false)

		// 15Hz audio.level throttling
		let levelCount = 0
		rtBus.subscribe('audio.level', 'TelemetryAndWsGateway', () => {
			levelCount += 1
		})
		rtBus.publish(
			{ meetingId: 'm1', sessionEpoch: 1, type: 'audio.level', payload: { mic: 0.2, remote: 0.3 } },
			'AudioIngestFSM',
		)
		rtBus.publish(
			{ meetingId: 'm1', sessionEpoch: 1, type: 'audio.level', payload: { mic: 0.4, remote: 0.5 } },
			'AudioIngestFSM',
		)
		assert.equal(levelCount, 1)
	})

	it('drains PipelineBus in cooperative slices, marks 65+ overflow for rehydration without silent loss, and purges on discard', async () => {
		const clock = new FakeClock(5000)
		const pipeBus = new PipelineBus({
			clock,
			defaultCapacity: 64,
			defaultLowWatermark: 32,
			maxSliceEvents: 8,
		})

		let delivered = 0
		const rehydratedMeetings: string[] = []

		pipeBus.subscribe(
			'gap.recorded',
			'StopGapRecoveryFSM',
			() => {
				delivered += 1
			},
			{
				kind: 'persistent',
				capacity: 64,
				rehydrateLowWatermark: 32,
				onOverflowRehydrate: (mId) => {
					rehydratedMeetings.push(mId)
				},
			},
		)

		for (let i = 0; i < 70; i++) {
			pipeBus.publish(
				{
					meetingId: 'm-overflow',
					sessionEpoch: 1,
					type: 'gap.recorded',
					payload: {
						track: 'remote',
						region: 0,
						loSample: i * 16_000,
						hiSample: (i + 1) * 16_000,
						destinationPolicy: 'cloud_allowed',
					},
				},
				'TimelineStore',
			)
		}

		assert.equal(pipeBus.isOverflowDirty('StopGapRecoveryFSM', 'm-overflow'), true)
		await clock.runToIdle()
		await pipeBus.waitForIdle()

		assert.equal(delivered, 64)
		assert.deepEqual(rehydratedMeetings, ['m-overflow'])
		assert.equal(pipeBus.isOverflowDirty('StopGapRecoveryFSM', 'm-overflow'), false)

		// Hard discard purges queued work and triggers registered abort callbacks
		let aborted = false
		pipeBus.registerMeetingAbortCallback('m-discard', () => {
			aborted = true
		})
		for (let i = 0; i < 10; i++) {
			pipeBus.publish(
				{
					meetingId: 'm-discard',
					sessionEpoch: 2,
					type: 'gap.recorded',
					payload: {
						track: 'mic',
						region: 0,
						loSample: 0,
						hiSample: 16_000,
						destinationPolicy: 'cloud_allowed',
					},
				},
				'TimelineStore',
			)
		}
		pipeBus.publish(
			{
				meetingId: 'm-discard',
				sessionEpoch: 2,
				type: 'session.phase_changed',
				payload: {
					phase: 'discarded',
					prevPhase: 'recording',
					sessionEpoch: 2,
					captureGeneration: 3,
					region: 0,
					mode: 'mic',
					destinationPolicy: 'cloud_allowed',
				},
			},
			'SessionLifecycleFSM',
		)
		await clock.runToIdle()
		assert.equal(aborted, true)
		assert.equal(delivered, 64)
	})

	it('verifies MeetingOrchestrator runtime bus subscriptions match ALL 17 modules in MODULE_TOPOLOGY_MANIFEST', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-topo-orch-'))
		const vault = new WorkspaceVault(dir)
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => new MockLlmProvider(),
		})
		try {
			assert.doesNotThrow(() =>
				assertRuntimeTopologyMatchesManifest({
					realtimeBus: orch.realtimeBus,
					pipelineBus: orch.pipelineBus,
				}),
			)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
