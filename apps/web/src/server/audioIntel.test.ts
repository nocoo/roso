import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import { WebSocketServer } from 'ws'
import type { AudioIntelSettings } from '../shared/types.ts'
import {
	AudioIntelSidecarManager,
	analyzeTurnAudio,
	buildDiarizeWsUrl,
	connectDiarizationStream,
	type DiarizationEvent,
	encodeDiarizePcmFrame,
	parseDiarizationEvent,
	resolveDiarizedSpeaker,
} from './audioIntel.ts'

describe('AudioIntel Client & Sidecar Manager', () => {
	it('encodes binary PCM frames, builds WS URLs, parses events, and resolves dominant speakers', () => {
		const pcm = new Int16Array([1000, -1000, 2000])
		const frame = encodeDiarizePcmFrame(1250, pcm)
		assert.equal(frame.byteLength, 8 + 6)
		assert.equal(frame.readBigUInt64LE(0), 1250n)
		assert.equal(frame.readInt16LE(8), 1000)
		assert.equal(frame.readInt16LE(10), -1000)

		const wsUrl = buildDiarizeWsUrl('http://127.0.0.1:57068', {
			meetingId: 'mtg 1',
			track: 'remote',
			prefix: '远端',
			minSwitchMs: 500,
		})
		assert.match(wsUrl, /^ws:\/\/127\.0\.0\.1:57068\/ws\/diarize\/mtg%201\?/)
		assert.match(wsUrl, /minSwitchMs=500/)

		assert.equal(parseDiarizationEvent('invalid-json'), null)
		assert.equal(parseDiarizationEvent('{"type":"unknown"}'), null)
		assert.equal(
			parseDiarizationEvent(
				JSON.stringify({
					type: 'speaker_active',
					atMs: 500,
					localSpeaker: 1,
					globalSpeaker: '远端-2',
					overlap: false,
				}),
			)?.type,
			'speaker_active',
		)
		assert.equal(
			parseDiarizationEvent(
				JSON.stringify({
					type: 'diar_segment',
					startMs: 0,
					endMs: 900,
					localSpeaker: 0,
					globalSpeaker: '远端-1',
					overlap: true,
				}),
			)?.type,
			'diar_segment',
		)
		assert.equal(
			parseDiarizationEvent(
				JSON.stringify({
					type: 'speaker_change',
					atMs: 900,
					fromSpeaker: '远端-1',
					toSpeaker: '远端-2',
				}),
			)?.type,
			'speaker_change',
		)
		assert.equal(
			parseDiarizationEvent(
				JSON.stringify({
					type: 'speaker_merged',
					fromSpeaker: '远端-3',
					intoSpeaker: '远端-1',
					similarity: 0.94,
				}),
			)?.type,
			'speaker_merged',
		)
		assert.deepEqual(
			parseDiarizationEvent(JSON.stringify({ type: 'error', message: 'Metal crash' })),
			{ type: 'error', message: 'Metal crash' },
		)

		// Overlap & nearest fallback resolution
		assert.deepEqual(resolveDiarizedSpeaker({ startMs: 0, endMs: 1000 }, [], '远端'), {
			speaker: '远端',
			overlap: false,
		})
		const segs = [
			{ startMs: 0, endMs: 1000, localSpeaker: 0, globalSpeaker: '远端-1', overlap: false },
			{ startMs: 600, endMs: 2000, localSpeaker: 1, globalSpeaker: '远端-2', overlap: true },
		]
		assert.deepEqual(resolveDiarizedSpeaker({ startMs: 100, endMs: 1800 }, segs, '远端'), {
			speaker: '远端-2',
			overlap: true,
		})
		assert.deepEqual(resolveDiarizedSpeaker({ startMs: 2800, endMs: 3200 }, segs, '远端'), {
			speaker: '远端-2',
			overlap: false,
		})
		assert.deepEqual(resolveDiarizedSpeaker({ startMs: 8000, endMs: 9000 }, segs, '远端'), {
			speaker: '远端',
			overlap: false,
		})
	})

	it('streams binary frames over WS and receives diarization events + flush', async () => {
		const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
		await once(wss, 'listening')
		const addr = wss.address()
		const port = typeof addr === 'object' && addr ? addr.port : 0

		const offsetsReceived: number[] = []
		wss.on('connection', (socket) => {
			socket.on('message', (data, isBinary) => {
				if (isBinary && Buffer.isBuffer(data) && data.byteLength >= 8) {
					offsetsReceived.push(Number(data.readBigUInt64LE(0)))
					socket.send(
						JSON.stringify({
							type: 'diar_segment',
							startMs: 0,
							endMs: 640,
							localSpeaker: 0,
							globalSpeaker: '远端-1',
							overlap: false,
						}),
					)
					socket.send(
						JSON.stringify({
							type: 'speaker_change',
							atMs: 640,
							fromSpeaker: '远端-1',
							toSpeaker: '远端-2',
						}),
					)
				} else if (!isBinary && data.toString().includes('flush')) {
					socket.send(JSON.stringify({ type: 'flushed' }))
				}
			})
		})

		try {
			const events: DiarizationEvent[] = []
			const client = await connectDiarizationStream({
				sidecarUrl: `http://127.0.0.1:${port}`,
				meetingId: 'mtg-ws',
				track: 'remote',
				prefix: '远端',
				onEvent: (ev) => events.push(ev),
			})
			assert.equal(client.isOpen(), true)
			client.pushPcm(new Int16Array(320).fill(500), 1000)
			await new Promise((r) => setTimeout(r, 40))
			await client.flush()
			await client.close()
			assert.equal(client.isOpen(), false)
			assert.deepEqual(offsetsReceived, [1000])
			assert.equal(events.length, 2)
			assert.equal(events[1]?.type, 'speaker_change')
		} finally {
			wss.close()
		}
	})

	it('spawns, probes, restarts on profile change, and stops sidecar process according to settings', async () => {
		// Reserve an ephemeral free port for our lightweight Node mock sidecar process
		const probeSrv = createServer()
		probeSrv.listen(0, '127.0.0.1')
		await once(probeSrv, 'listening')
		const freePort =
			typeof probeSrv.address() === 'object' && probeSrv.address()
				? (probeSrv.address() as { port: number }).port
				: 0
		probeSrv.close()
		await once(probeSrv, 'close')

		const mockServerScript = `
			const http = require('node:http');
			const port = Number(process.argv[1]);
			const profile = process.argv[2];
			const srv = http.createServer((req, res) => {
				if (req.url === '/health') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({
						ok: true,
						profile,
						diarization: { ready: true, model: 'mock-nemotron', activeSessions: 0, vramMb: 102.4 },
						audioJev: { ready: false, model: 'mock-jev', loaded: false, vramMb: 0 },
					}));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			srv.listen(port, '127.0.0.1');
			process.on('SIGTERM', () => srv.close(() => process.exit(0)));
		`

		const baseCfg: AudioIntelSettings = {
			enabled: true,
			profile: 'diarization',
			sidecarUrl: `http://127.0.0.1:${freePort}`,
			diarizationModel: 'mock-nemotron',
			audioJevModel: 'mock-jev',
			idleUnloadSec: 600,
		}

		const manager = new AudioIntelSidecarManager({
			autoSpawn: true,
			readyTimeoutMs: 4000,
			spawnCommand: {
				command: process.execPath,
				args: (cfg) => ['-e', mockServerScript, String(freePort), cfg.profile],
			},
		})

		try {
			// 1. Disabled setting does not spawn
			const offHealth = await manager.syncWithSettings({ ...baseCfg, enabled: false })
			assert.equal(offHealth.reachable, false)
			assert.equal(manager.isManagingProcess(), false)

			// 2. Enabling spawns sidecar and reaches healthy state
			const onHealth = await manager.syncWithSettings(baseCfg)
			assert.equal(onHealth.reachable, true)
			assert.equal(onHealth.managed, true)
			assert.equal(onHealth.profile, 'diarization')
			assert.equal(onHealth.diarization.vramMb, 102.4)
			assert.equal(manager.isManagingProcess(), true)

			// 3. Re-syncing identical config reuses existing managed process
			const sameHealth = await manager.syncWithSettings(baseCfg)
			assert.equal(sameHealth.reachable, true)

			// 4. Changing profile restarts sidecar cleanly with updated profile
			const fullHealth = await manager.syncWithSettings({ ...baseCfg, profile: 'full' })
			assert.equal(fullHealth.reachable, true)
			assert.equal(fullHealth.profile, 'full')

			// 5. Disabling stops managed sidecar cleanly
			const stoppedHealth = await manager.syncWithSettings({ ...baseCfg, enabled: false })
			assert.equal(stoppedHealth.reachable, false)
			assert.equal(manager.isManagingProcess(), false)
		} finally {
			await manager.close()
		}

		// Non-200 HTTP response & autoSpawn=false & already-reachable external sidecar
		const httpErrManager = new AudioIntelSidecarManager({
			autoSpawn: false,
			fetchFn: (async () => new Response('down', { status: 503 })) as typeof fetch,
		})
		const errHealth = await httpErrManager.syncWithSettings(baseCfg)
		assert.equal(errHealth.reachable, false)
		assert.equal(errHealth.error, 'HTTP 503')

		const externalManager = new AudioIntelSidecarManager({
			autoSpawn: false,
			fetchFn: (async () =>
				new Response(
					JSON.stringify({
						ok: true,
						profile: 'unknown-profile',
						diarization: { ready: true },
						audioJev: { ready: false },
					}),
					{ status: 200 },
				)) as typeof fetch,
		})
		const extHealth = await externalManager.syncWithSettings(baseCfg)
		assert.equal(extHealth.reachable, true)
		assert.equal(extHealth.managed, false)
		assert.equal(extHealth.profile, 'diarization')

		// Early crash exit reports cleanly
		const crashManager = new AudioIntelSidecarManager({
			autoSpawn: true,
			readyTimeoutMs: 1500,
			spawnCommand: {
				command: process.execPath,
				args: () => ['-e', 'process.exit(1)'],
			},
		})
		const crashHealth = await crashManager.syncWithSettings({
			...baseCfg,
			sidecarUrl: 'http://127.0.0.1:1',
		})
		assert.equal(crashHealth.reachable, false)
		assert.match(crashHealth.error ?? '', /退出/)

		// Missing python binary gracefully reports offline without throwing
		const missingManager = new AudioIntelSidecarManager({
			autoSpawn: true,
			pythonBin: '/nonexistent/python-bin',
			readyTimeoutMs: 500,
		})
		const missingHealth = await missingManager.syncWithSettings({
			...baseCfg,
			sidecarUrl: 'http://127.0.0.1:1',
		})
		assert.equal(missingHealth.reachable, false)
		assert.match(missingHealth.error ?? '', /Python/)

		// WS connection failure rejects cleanly
		await assert.rejects(
			() =>
				connectDiarizationStream({
					sidecarUrl: 'http://127.0.0.1:1',
					meetingId: 'mtg-fail',
					track: 'remote',
					prefix: '远端',
					connectTimeoutMs: 500,
					onEvent: () => {},
				}),
			/ECONNREFUSED|timeout|connect/i,
		)

		// analyzeTurnAudio success + error contract
		const okPara = await analyzeTurnAudio({
			sidecarUrl: 'http://127.0.0.1:57068',
			wavPath: '/tmp/sample.wav',
			startMs: 1000,
			endMs: 4200,
			profile: 'full',
			fetchFn: (async () =>
				new Response(
					JSON.stringify({
						ok: true,
						result: {
							emotion: 'angry',
							emotionLabel: 'Angry / Frustrated',
							emotionConfidence: 0.89,
							conflictScore: 0.92,
							language: 'English',
							languageConfidence: 0.98,
							latencyMs: 310,
							model: 'mock-jev',
						},
					}),
					{ status: 200 },
				)) as typeof fetch,
		})
		assert.equal(okPara.emotion, 'angry')
		assert.equal(okPara.conflictScore, 0.92)
		assert.equal(okPara.language, 'English')

		await assert.rejects(
			() =>
				analyzeTurnAudio({
					sidecarUrl: 'http://127.0.0.1:57068',
					wavPath: '/tmp/missing.wav',
					startMs: 0,
					endMs: 2000,
					fetchFn: (async () =>
						new Response(JSON.stringify({ ok: false, error: 'WAV not found' }), {
							status: 400,
						})) as typeof fetch,
				}),
			/WAV not found/,
		)

		// restartSidecar triggers /api/shutdown then re-syncs
		const requestedUrls: string[] = []
		const restartMgr = new AudioIntelSidecarManager({
			autoSpawn: false,
			fetchFn: (async (url: string | URL) => {
				requestedUrls.push(String(url))
				return new Response(JSON.stringify({ ok: true }), { status: 200 })
			}) as typeof fetch,
		})
		await restartMgr.restartSidecar(baseCfg)
		assert.ok(requestedUrls.some((u) => u.endsWith('/api/shutdown')))
		assert.ok(requestedUrls.some((u) => u.endsWith('/health')))
	})
})
