import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { WebSocketServer } from 'ws'
import type { AudioIntelSettings } from '../shared/types.ts'
import {
	alignAudioClip,
	type AtdTickEvent,
	analyzeTurnAudio,
	buildDiarizeWsUrl,
	buildTurnDetectionWsUrl,
	connectDiarizationStream,
	connectTurnDetectionStream,
	type DiarizationEvent,
	diarizeAudioClip,
	encodeDiarizePcmFrame,
	extractWavClipBuffer,
	kiwyOriginFromBaseUrl,
	normalizeKiwyV1BaseUrl,
	offlineAudioIntelHealth,
	parseAtdTickEvent,
	parseDiarizationEvent,
	probeKiwyAudioIntel,
	shouldAnalyzeTurnAudio,
} from './audioIntel.ts'

function makeTestWav(
	durationMs: number,
	options: { sampleRate?: number; junkChunk?: boolean; streamingDataSize?: boolean } = {},
): Buffer {
	const sampleRate = options.sampleRate ?? 16000
	const sampleCount = Math.max(1, Math.round((durationMs / 1000) * sampleRate))
	const pcm = Buffer.alloc(sampleCount * 2)
	for (let i = 0; i < sampleCount; i += 1) {
		pcm.writeInt16LE((i % 200) * 50 - 5000, i * 2)
	}
	const fmt = Buffer.alloc(24)
	fmt.write('fmt ', 0, 'ascii')
	fmt.writeUInt32LE(16, 4)
	fmt.writeUInt16LE(1, 8)
	fmt.writeUInt16LE(1, 10)
	fmt.writeUInt32LE(sampleRate, 12)
	fmt.writeUInt32LE(sampleRate * 2, 16)
	fmt.writeUInt16LE(2, 20)
	fmt.writeUInt16LE(16, 22)

	const junk = options.junkChunk
		? Buffer.concat([Buffer.from('JUNK'), Buffer.from([5, 0, 0, 0]), Buffer.alloc(6)])
		: Buffer.alloc(0)
	const dataHeader = Buffer.alloc(8)
	dataHeader.write('data', 0, 'ascii')
	dataHeader.writeUInt32LE(options.streamingDataSize ? 0xffffffff : pcm.byteLength, 4)

	const body = Buffer.concat([fmt, junk, dataHeader, pcm])
	const riff = Buffer.alloc(12)
	riff.write('RIFF', 0, 'ascii')
	riff.writeUInt32LE(4 + body.byteLength, 4)
	riff.write('WAVE', 8, 'ascii')
	return Buffer.concat([riff, body])
}

describe('AudioIntel Kiwy Client & Health Probe', () => {
	it('normalizes Kiwy URLs, encodes PCM frames, parses events, and resolves dominant speakers', () => {
		assert.equal(normalizeKiwyV1BaseUrl('http://127.0.0.1:37070/'), 'http://127.0.0.1:37070/v1')
		assert.equal(normalizeKiwyV1BaseUrl('http://127.0.0.1:37070/v1/'), 'http://127.0.0.1:37070/v1')
		assert.equal(normalizeKiwyV1BaseUrl(''), 'http://127.0.0.1:37070/v1')
		assert.equal(kiwyOriginFromBaseUrl('http://127.0.0.1:37070/v1'), 'http://127.0.0.1:37070')

		const pcm = new Int16Array([1000, -1000, 2000])
		const frame = encodeDiarizePcmFrame(1250, pcm)
		assert.equal(frame.byteLength, 8 + 6)
		assert.equal(frame.readBigUInt64LE(0), 1250n)
		assert.equal(frame.readInt16LE(8), 1000)
		assert.equal(frame.readInt16LE(10), -1000)

		const wsUrl = buildDiarizeWsUrl('http://127.0.0.1:37070/v1', {
			meetingId: 'mtg 1',
			track: 'remote',
			prefix: '远端',
			model: 'diarization/default',
		})
		assert.match(wsUrl, /^ws:\/\/127\.0\.0\.1:37070\/v1\/audio\/diarization\/realtime\?/)
		assert.match(wsUrl, /model=diarization%2Fdefault/)
		assert.match(wsUrl, /session_id=mtg\+1%3Aremote/)
		assert.equal(wsUrl.includes('minSwitchMs'), false)

		const wssUrl = buildDiarizeWsUrl('https://kiwy.dev.hexly.ai', {
			meetingId: 'mtg2',
			track: 'mic',
			prefix: 'speaker',
		})
		assert.match(wssUrl, /^wss:\/\/kiwy\.dev\.hexly\.ai\/v1\/audio\/diarization\/realtime\?/)

		assert.equal(parseDiarizationEvent('invalid-json'), null)
		assert.equal(parseDiarizationEvent('{"type":"unknown"}'), null)
		assert.equal(
			parseDiarizationEvent(
				JSON.stringify({
					type: 'diar_segment',
					startMs: 0,
					endMs: 900,
					globalSpeaker: '远端-1',
				}),
			),
			null,
		)
		const parsedBatch = parseDiarizationEvent(
			JSON.stringify({
				type: 'batch',
				seq: 1,
				lo: 0,
				hi: 14400,
				activity: [
					[0, 14400, 'e0:s0'],
					[4800, 9600, 'e0:s1'],
				],
				assignments: [
					['e0:s0', '远端-1'],
					['e0:s1', null],
				],
			}),
		)
		assert.deepEqual(parsedBatch, {
			type: 'batch',
			seq: 1,
			lo: 0,
			hi: 14400,
			activity: [
				[0, 14400, 'e0:s0'],
				[4800, 9600, 'e0:s1'],
			],
			assignments: [
				['e0:s0', '远端-1'],
				['e0:s1', null],
			],
		})
		assert.equal(
			parseDiarizationEvent(
				JSON.stringify({ type: 'batch', seq: 0, lo: 0, hi: 100, activity: [], assignments: [] }),
			),
			null,
		)
		assert.deepEqual(
			parseDiarizationEvent(JSON.stringify({ type: 'error', message: 'Metal crash' })),
			{ type: 'error', message: 'Metal crash' },
		)
	})

	it('slices RIFF WAV files cleanly and calls Kiwy /v1/audio/decisions', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-audio-intel-'))
		try {
			const wavPath = join(dir, 'meeting.wav')
			writeFileSync(wavPath, makeTestWav(15_000, { junkChunk: true, streamingDataSize: true }))

			// Long slice >12s is capped cleanly to 12s (takes the trailing 12s window [3_000..15_000])
			const capped = extractWavClipBuffer(wavPath, 0, 15_000, 12)
			assert.equal(capped.toString('ascii', 0, 4), 'RIFF')
			assert.equal(capped.readUInt32LE(40), 12 * 16000 * 2)
			const expectedFirstFrameIdx = 3 * 16000
			assert.equal(capped.readInt16LE(44), (expectedFirstFrameIdx % 200) * 50 - 5000)

			// Positioned window slice verifies exact sample offset without reading whole WAV
			const midSlice = extractWavClipBuffer(wavPath, 2_500, 3_500, 12)
			assert.equal(midSlice.readUInt32LE(40), 16000 * 2)
			const midStartIdx = Math.floor(2.5 * 16000)
			assert.equal(midSlice.readInt16LE(44), (midStartIdx % 200) * 50 - 5000)

			const badWavPath = join(dir, 'bad.wav')
			writeFileSync(badWavPath, Buffer.from('not-a-wav'))
			assert.throws(() => extractWavClipBuffer(badWavPath, 0, 1000), /Invalid RIFF WAVE/)

			const noDataWavPath = join(dir, 'nodata.wav')
			const noData = Buffer.alloc(12)
			noData.write('RIFF', 0, 'ascii')
			noData.writeUInt32LE(4, 4)
			noData.write('WAVE', 8, 'ascii')
			writeFileSync(noDataWavPath, noData)
			assert.throws(() => extractWavClipBuffer(noDataWavPath, 0, 1000), /missing required/)

			const emptyWavPath = join(dir, 'empty.wav')
			const emptyWav = makeTestWav(100)
			emptyWav.writeUInt32LE(0, 40)
			writeFileSync(emptyWavPath, emptyWav.subarray(0, 44))
			assert.throws(() => extractWavClipBuffer(emptyWavPath, 0, 1000), /no audio frames/)

			// Full profile decision call to Kiwy
			let capturedUrl = ''
			let capturedCaller = ''
			assert.equal(
				shouldAnalyzeTurnAudio({ startMs: 0, endMs: 1200, text: '你好世界今天天气不错啊' }),
				false,
			)
			assert.equal(shouldAnalyzeTurnAudio({ startMs: 0, endMs: 4000, text: '嗯嗯好的' }), false)
			assert.equal(
				shouldAnalyzeTurnAudio({
					startMs: 0,
					endMs: 4000,
					text: '这是一个超过八个字的句子',
					lowValueAcoustic: true,
				}),
				false,
			)
			assert.equal(
				shouldAnalyzeTurnAudio({ startMs: 0, endMs: 4000, text: '我们需要重新评估发布窗口与风险' }),
				true,
			)

			const okPara = await analyzeTurnAudio({
				kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
				model: 'audio-decision/default',
				wavPath,
				startMs: 1000,
				endMs: 4200,
				fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
					capturedUrl = String(url)
					capturedCaller = (init?.headers as Record<string, string>)?.['X-Kiwy-Caller'] ?? ''
					return new Response(
						JSON.stringify({
							task: 'audio_decision',
							model: 'qwen-audio-3.1-jev-4bit',
							duration: 3.2,
							results: [
								{
									id: 'emotion',
									task: 'choice',
									choice: 'Angry / Frustrated',
									probabilities: { 'Angry / Frustrated': 0.89 },
								},
								{ id: 'conflict', task: 'noul', noul: 0.92 },
								{ id: 'hesitation', task: 'noul', noul: 0.34 },
								{ id: 'urgency', task: 'noul', noul: 0.88 },
							],
						}),
						{ status: 200, headers: { 'X-Decode-Ms': '310.4' } },
					)
				}) as typeof fetch,
			})
			assert.equal(capturedUrl, 'http://127.0.0.1:37070/v1/audio/decisions')
			assert.equal(capturedCaller, 'roso')
			assert.equal(okPara.emotion, 'angry')
			assert.equal(okPara.emotionConfidence, 0.89)
			assert.equal(okPara.conflictScore, 0.92)
			assert.equal(okPara.hesitationScore, 0.34)
			assert.equal(okPara.urgencyScore, 0.88)
			assert.equal(okPara.latencyMs, 310)
			assert.equal(okPara.model, 'qwen-audio-3.1-jev-4bit')

			// Minimal fallback defaults when optional scores omitted
			const fallbackPara = await analyzeTurnAudio({
				kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
				wavPath,
				startMs: 0,
				endMs: 1000,
				fetchFn: (async () =>
					new Response(
						JSON.stringify({
							task: 'audio_decision',
							results: [
								{ id: 'emotion', task: 'choice', choice: 'Calm / Neutral', probabilities: {} },
								{ id: 'conflict', task: 'noul', noul: 0.05 },
							],
						}),
						{ status: 200 },
					)) as typeof fetch,
			})
			assert.equal(fallbackPara.emotion, 'calm')
			assert.equal(fallbackPara.hesitationScore, 0)
			assert.equal(fallbackPara.urgencyScore, 0)

			await assert.rejects(
				() =>
					analyzeTurnAudio({
						kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
						wavPath,
						startMs: 0,
						endMs: 2000,
						fetchFn: (async () =>
							new Response(JSON.stringify({ error: { message: 'Audio too long' } }), {
								status: 400,
							})) as typeof fetch,
					}),
				/Audio too long/,
			)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('streams binary frames over Kiwy WS and probes Kiwy /v1/models + /api/runtimes health', async () => {
		const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
		await once(wss, 'listening')
		const addr = wss.address()
		const port = typeof addr === 'object' && addr ? addr.port : 0

		const offsetsReceived: number[] = []
		let seenCaller = ''
		wss.on('connection', (socket, req) => {
			seenCaller = String(req.headers['x-kiwy-caller'] ?? '')
			socket.on('message', (data, isBinary) => {
				if (isBinary && Buffer.isBuffer(data) && data.byteLength >= 8) {
					offsetsReceived.push(Number(data.readBigUInt64LE(0)))
					socket.send(
						JSON.stringify({
							type: 'batch',
							seq: 1,
							lo: 16000,
							hi: 16320,
							activity: [[16000, 16320, 'e0:s0']],
							assignments: [['e0:s0', '远端-1']],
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
				kiwyBaseUrl: `http://127.0.0.1:${port}/v1`,
				model: 'diarization/default',
				meetingId: 'mtg-ws',
				track: 'remote',
				prefix: '远端',
				onEvent: (ev) => events.push(ev),
			})
			assert.equal(client.isOpen(), true)
			client.pushPcm(new Int16Array(320).fill(500), 16000)
			await new Promise((r) => setTimeout(r, 40))
			await client.flush()
			await client.close()
			assert.equal(client.isOpen(), false)
			assert.equal(seenCaller, 'roso')
			assert.deepEqual(offsetsReceived, [16000])
			assert.equal(events.length, 1)
			assert.equal(events[0]?.type, 'batch')
			if (events[0]?.type === 'batch') {
				assert.equal(events[0].lo, 16000)
				assert.equal(events[0].hi, 16320)
			}
		} finally {
			wss.close()
		}

		await assert.rejects(
			() =>
				connectDiarizationStream({
					kiwyBaseUrl: 'http://127.0.0.1:1/v1',
					meetingId: 'mtg-fail',
					track: 'remote',
					prefix: '远端',
					connectTimeoutMs: 500,
					onEvent: () => {},
				}),
			/ECONNREFUSED|timeout|connect/i,
		)

		const baseCfg: AudioIntelSettings = {
			enabled: true,
			profile: 'full',
			diarizationModel: 'diarization/default',
			turnDetectionModel: 'turn-detection/default',
			audioJevModel: 'audio-decision/default',
		}

		// ATD URL builder, tick parser & raw PCM WS streaming
		const atdUrl = buildTurnDetectionWsUrl('http://127.0.0.1:37070/v1', {
			meetingId: 'mtg-atd',
			track: 'remote',
		})
		assert.match(atdUrl, /^ws:\/\/127\.0\.0\.1:37070\/v1\/audio\/turn-detection\/realtime\?/)
		assert.match(atdUrl, /model=turn-detection%2Fdefault/)
		assert.match(atdUrl, /sr=16000/)
		assert.match(atdUrl, /preroll_chunks=4/)
		assert.equal(parseAtdTickEvent('not-json'), null)
		assert.equal(parseAtdTickEvent('{"type":"pong"}'), null)
		const parsedTick = parseAtdTickEvent(
			JSON.stringify({
				type: 'tick',
				k: 12,
				end_ms: 3840,
				token: 'turn_end',
				p_eot: 0.87,
				p_speak: 0.09,
				ms: 28.5,
				events: [{ type: 'turn_end', trigger: 'model', start_ms: 1280 }],
			}),
		)
		assert.equal(parsedTick?.chunk, 12)
		assert.equal(parsedTick?.endMs, 3840)
		assert.equal(parsedTick?.events[0]?.type, 'turn_end')
		assert.equal(parsedTick?.events[0]?.startMs, 1280)

		const atdWss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
		await once(atdWss, 'listening')
		const atdAddr = atdWss.address()
		const atdPort = typeof atdAddr === 'object' && atdAddr ? atdAddr.port : 0
		const atdControls: string[] = []
		let atdBinaryBytes = 0
		atdWss.on('connection', (socket) => {
			socket.on('message', (data, isBinary) => {
				if (isBinary && Buffer.isBuffer(data)) {
					atdBinaryBytes += data.byteLength
					socket.send(
						JSON.stringify({
							type: 'tick',
							k: 1,
							end_ms: 320,
							token: 'turn_end',
							p_eot: 0.91,
							p_speak: 0.04,
							ms: 27.1,
							events: [{ type: 'turn_end', trigger: 'model' }],
						}),
					)
				} else if (!isBinary) {
					atdControls.push(data.toString())
				}
			})
		})
		try {
			const ticks: AtdTickEvent[] = []
			const atdClient = await connectTurnDetectionStream({
				kiwyBaseUrl: `http://127.0.0.1:${atdPort}/v1`,
				meetingId: 'mtg-atd',
				track: 'remote',
				onTick: (t) => ticks.push(t),
			})
			assert.equal(atdClient.isOpen(), true)
			atdClient.pushPcm(new Int16Array(512).fill(300))
			atdClient.reset()
			await new Promise((r) => setTimeout(r, 40))
			await atdClient.close()
			assert.equal(atdClient.isOpen(), false)
			assert.equal(atdBinaryBytes, 1024)
			assert.ok(atdControls.some((c) => c.includes('"playing"') && c.includes('false')))
			assert.ok(atdControls.some((c) => c.includes('"reset"')))
			assert.equal(ticks.length, 1)
			assert.equal(ticks[0]?.pEot, 0.91)
		} finally {
			atdWss.close()
		}

		const healthy = await probeKiwyAudioIntel({
			kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
			audioIntel: baseCfg,
			fetchFn: (async (url: string | URL | Request) => {
				const s = String(url)
				if (s.endsWith('/v1/models')) {
					return new Response(
						JSON.stringify({
							data: [
								{
									id: 'nemotron-3-diarization-8bit',
									kiwy: {
										task: 'diarization',
										runtimeId: 'mlx-audio-diarizer',
										aliases: ['diarization/default'],
									},
								},
								{
									id: 'realtime1-mini-atd-8bit',
									kiwy: {
										task: 'turn_detection',
										runtimeId: 'mlx-fish-atd',
										aliases: ['turn-detection/default'],
									},
								},
								{
									id: 'qwen-audio-3.1-jev-4bit',
									kiwy: {
										task: 'audio_decision',
										runtimeId: 'mlx-audio-jev',
										aliases: ['audio-decision/default'],
									},
								},
							],
						}),
						{ status: 200 },
					)
				}
				return new Response(
					JSON.stringify({
						runtimes: [
							{ id: 'mlx-audio-diarizer', status: 'ready', vramMb: 102.1, activeStreams: 1 },
							{ id: 'mlx-fish-atd', status: 'ready', vramMb: 4855.6, activeStreams: 1 },
							{ id: 'mlx-audio-jev', status: 'ready', vramMb: 20358.9, activeStreams: 0 },
						],
					}),
					{ status: 200 },
				)
			}) as typeof fetch,
		})
		assert.equal(healthy.reachable, true)
		assert.equal(healthy.diarization.ready, true)
		assert.equal(healthy.diarization.model, 'nemotron-3-diarization-8bit')
		assert.equal(healthy.diarization.activeSessions, 1)
		assert.equal(healthy.diarization.vramMb, 102.1)
		assert.equal(healthy.turnDetection.ready, true)
		assert.equal(healthy.turnDetection.model, 'realtime1-mini-atd-8bit')
		assert.equal(healthy.turnDetection.activeSessions, 1)
		assert.equal(healthy.turnDetection.vramMb, 4855.6)
		assert.equal(healthy.audioJev.ready, true)
		assert.equal(healthy.audioJev.loaded, true)
		assert.equal(healthy.audioJev.vramMb, 20358.9)

		const missingModel = await probeKiwyAudioIntel({
			kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
			audioIntel: baseCfg,
			fetchFn: (async () =>
				new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch,
		})
		assert.equal(missingModel.reachable, false)
		assert.match(missingModel.error ?? '', /缺少分离模型/)

		const httpErr = await probeKiwyAudioIntel({
			kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
			audioIntel: baseCfg,
			fetchFn: (async () => new Response('down', { status: 503 })) as typeof fetch,
		})
		assert.equal(httpErr.reachable, false)
		assert.equal(httpErr.error, 'Kiwy HTTP 503')

		const netErr = await probeKiwyAudioIntel({
			kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
			audioIntel: baseCfg,
			fetchFn: (async () => {
				throw new Error('ECONNREFUSED')
			}) as typeof fetch,
		})
		assert.equal(netErr.reachable, false)
		assert.match(netErr.error ?? '', /Kiwy/)

		const off = offlineAudioIntelHealth({ ...baseCfg, enabled: false }, 'http://127.0.0.1:37070/v1')
		assert.equal(off.profile, 'off')
	})

	it('calls Kiwy /v1/audio/diarization and /v1/audio/alignments for targeted post-meeting repair clips', async () => {
		const wav = makeTestWav(2_000)
		const diarRes = await diarizeAudioClip({
			kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
			wavBuffer: wav,
			prefix: '远端',
			fetchFn: (async () =>
				new Response(
					JSON.stringify({
						model: 'nemotron-3-diarization-8bit',
						duration: 2.0,
						sampleRate: 16000,
						samples: 32000,
						activity: [
							[0, 16000, 'e0:s0'],
							[16000, 32000, 'e0:s1'],
						],
						assignments: [
							['e0:s0', '远端-1'],
							['e0:s1', '远端-2'],
						],
					}),
					{ status: 200 },
				)) as typeof fetch,
		})
		assert.equal(diarRes.samples, 32000)
		assert.equal(diarRes.activity.length, 2)
		assert.deepEqual(diarRes.assignments[0], ['e0:s0', '远端-1'])

		await assert.rejects(
			() =>
				diarizeAudioClip({
					kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
					wavBuffer: wav,
					fetchFn: (async () =>
						new Response(JSON.stringify({ error: { message: 'Worker busy' } }), {
							status: 503,
						})) as typeof fetch,
				}),
			/Worker busy/,
		)

		assert.deepEqual(parseDiarizationEvent(JSON.stringify({ type: 'reset_ok' })), {
			type: 'reset_ok',
		})

		const alignRes = await alignAudioClip({
			kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
			wavBuffer: wav,
			units: ['Hello', 'world'],
			language: 'English',
			fetchFn: (async () =>
				new Response(
					JSON.stringify({
						task: 'align',
						model: 'qwen3-forced-aligner-0.6b-bf16',
						duration: 2.0,
						resolutionMs: 80,
						speechOnsetMs: 100,
						speechOffsetMs: 1700,
						words: [
							{ unit: 'Hello', startMs: 100, endMs: 800 },
							{ unit: 'world', startMs: 900, endMs: 1700 },
						],
						diagnostics: {
							unitCount: 2,
							zeroDurationCount: 0,
							clampedCount: 0,
							monotonicRepaired: false,
							healthScore: 1,
						},
					}),
					{ status: 200 },
				)) as typeof fetch,
		})
		assert.equal(alignRes.repaired, false)
		assert.equal(alignRes.resolutionMs, 80)
		assert.equal(alignRes.speechOnsetMs, 100)
		assert.equal(alignRes.speechOffsetMs, 1700)
		assert.equal(alignRes.units.length, 2)
		assert.equal(alignRes.units[0]?.startMs, 100)
		assert.equal(alignRes.units[0]?.startSec, 0.1)
		assert.equal(alignRes.units[1]?.endMs, 1700)
		assert.equal(alignRes.units[1]?.endSec, 1.7)

		const repairedRes = await alignAudioClip({
			kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
			wavBuffer: wav,
			units: ['Hello', 'world'],
			fetchFn: (async () =>
				new Response(
					JSON.stringify({
						task: 'align',
						model: 'qwen3-forced-aligner-0.6b-bf16',
						duration: 2.0,
						resolutionMs: 80,
						words: [
							{ unit: 'Hello', startMs: 100, endMs: 900 },
							{ unit: 'world', startMs: 900, endMs: 900 },
						],
						diagnostics: {
							unitCount: 2,
							zeroDurationCount: 1,
							clampedCount: 1,
							monotonicRepaired: true,
							healthScore: 0.5,
						},
					}),
					{ status: 200 },
				)) as typeof fetch,
		})
		assert.equal(repairedRes.repaired, true)
		assert.equal(repairedRes.diagnostics.monotonicRepaired, true)
		assert.equal(repairedRes.diagnostics.clampedCount, 1)

		await assert.rejects(
			() =>
				alignAudioClip({
					kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
					wavBuffer: wav,
					units: ['Hello'],
					fetchFn: (async () =>
						new Response(JSON.stringify({ error: { message: 'Audio exceeds 300s' } }), {
							status: 400,
						})) as typeof fetch,
				}),
			/Audio exceeds 300s/,
		)
	})
})
