import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { LiveWsEvent } from '../../../shared/types.ts'
import { WorkspaceVault } from '../../vault.ts'
import { FakeClock } from '../bus/clock.ts'
import { PipelineBus } from '../bus/pipelineBus.ts'
import { RealtimeBus } from '../bus/realtimeBus.ts'
import { assertRuntimeTopologyMatchesManifest } from '../testing/topologyCheck.ts'
import { TelemetryAndWsGateway } from './telemetryWsGateway.ts'

describe('T1 TelemetryAndWsGateway', () => {
	it('matches MODULE_TOPOLOGY_MANIFEST subscriptions, tracks 3-node api_call.lifecycle spans, records usage, and surfaces bus faults', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-t1-gateway-'))
		const vault = new WorkspaceVault(dir)
		const clock = new FakeClock(1_700_000_000_000)
		const realtimeBus = new RealtimeBus({ clock })
		const pipelineBus = new PipelineBus({ clock })
		const wsEvents: LiveWsEvent[] = []

		const gateway = new TelemetryAndWsGateway({
			clock,
			realtimeBus,
			pipelineBus,
			vault,
			onEmitWs: (ev) => wsEvents.push(ev),
		})

		try {
			// Exact manifest subscription verification for TelemetryAndWsGateway
			assert.doesNotThrow(() =>
				assertRuntimeTopologyMatchesManifest({
					realtimeBus,
					pipelineBus,
					activeModules: ['TelemetryAndWsGateway'],
				}),
			)

			// 1. Successful decorated API call emits start -> end telemetry with matching callId
			const mtg = vault.createMeeting({ title: 'Gateway Test', mode: 'remote' })
			const result = await gateway.runWithApiCallLifecycle(
				{
					meetingId: mtg.id,
					sessionEpoch: 1,
					lane: 'batch',
					model: 'MAI-Transcribe-2.5',
					label: 'Batch 精校',
				},
				async () => {
					clock.setNow(clock.now() + 240)
					return 'ok-payload'
				},
			)
			assert.equal(result, 'ok-payload')
			await clock.advanceBy(0)
			await pipelineBus.waitForIdle()

			const recent = gateway.getRecentApiCalls()
			assert.equal(recent.length, 1)
			assert.equal(recent[0]?.status, 'ok')
			assert.equal(recent[0]?.latencyMs, 240)
			assert.equal(gateway.getActiveApiCalls().length, 0)

			const telForCall = wsEvents.filter(
				(e): e is Extract<LiveWsEvent, { type: 'telemetry_event' }> =>
					e.type === 'telemetry_event' && e.entry.id === recent[0]!.callId,
			)
			assert.equal(telForCall.length, 2)
			assert.equal(telForCall[0]?.entry.status, 'running')
			assert.equal(telForCall[1]?.entry.status, 'ok')

			// 2. Failing decorated API call records error status and rethrows
			await assert.rejects(
				() =>
					gateway.runWithApiCallLifecycle(
						{
							meetingId: mtg.id,
							sessionEpoch: 1,
							lane: 'llm',
							model: 'gpt-test',
							label: 'LLM 整理',
						},
						async () => {
							throw new Error('upstream 502')
						},
					),
				/upstream 502/,
			)
			await clock.advanceBy(0)
			await pipelineBus.waitForIdle()
			assert.equal(gateway.getRecentApiCalls().at(-1)?.status, 'error')

			// 3. Usage recording persists to vault & emits usage_updated
			gateway.recordUsage({
				meetingId: mtg.id,
				category: 'llm_workspace',
				operation: 'incremental',
				provider: 'test',
				model: 'gpt-test',
				status: 'ok',
				requestCount: 1,
				latencyMs: 50,
			})
			assert.ok(wsEvents.some((e) => e.type === 'usage_updated' && e.meetingId === mtg.id))

			// 4. Bus fault isolation publishes telemetry.fault -> surfaced as error telemetry without throwing
			pipelineBus.publish(
				{
					meetingId: mtg.id,
					sessionEpoch: 1,
					type: 'telemetry.fault',
					payload: {
						module: 'WorkspaceAgentFSM',
						bus: 'pipeline',
						critical: false,
						error: 'simulated fault',
					},
				},
				'BusFaultIsolation',
			)
			await clock.advanceBy(0)
			await pipelineBus.waitForIdle()
			assert.equal(gateway.getFaultCount(), 1)
			assert.ok(
				wsEvents.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.status === 'error' &&
						e.entry.detail?.includes('simulated fault'),
				),
			)
		} finally {
			gateway.dispose()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
