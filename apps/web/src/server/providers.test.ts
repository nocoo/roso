import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type WebSocket from 'ws'
import {
	buildGeminiLiveWsUrl,
	buildLarkyMaiBatchUrl,
	buildLarkyMaiRealtimeWsUrl,
	buildRealtimeHotwordPrompt,
	GeminiSttProvider,
	groupKiwyWords,
	groupWordAnnotations,
	isValidLarkyGatewayUrl,
	KiwyBatchSttProvider,
	LarkyMaiSttProvider,
	LlmToolLoopError,
	MagpieLlmProvider,
	MockLlmProvider,
	MockSttProvider,
	normalizeCjkSpacing,
	normalizeGeminiModelName,
	parseDurationToMs,
	type SttTranscriptEvent,
	supportsMaiRealtimePrompt,
} from './providers.ts'
import type { LlmTokenUsage } from './usageStats.ts'

class FakeGeminiWs extends EventEmitter {
	readyState = 1
	sent: Array<Record<string, unknown>> = []

	send(data: string) {
		const parsed = JSON.parse(data) as Record<string, unknown>
		this.sent.push(parsed)
		if (parsed.setup) {
			setImmediate(() => {
				this.emit('message', Buffer.from('not-json'))
				this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} })))
			})
		} else if (
			parsed.realtimeInput &&
			(parsed.realtimeInput as Record<string, unknown>).audioStreamEnd === true
		) {
			setImmediate(() => {
				this.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							serverContent: {
								interimInputTranscription: { text: 'Hello Roso' },
							},
						}),
					),
				)
				this.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							serverContent: {
								inputTranscription: { text: 'Hello Roso!' },
							},
						}),
					),
				)
				this.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							error: { status: 'RESOURCE_EXHAUSTED', message: 'throttled' },
						}),
					),
				)
			})
		}
	}

	close() {
		this.readyState = 3
	}

	terminate() {
		this.readyState = 3
	}
}

describe('STT and LLM Providers', () => {
	it('builds Gemini Live URLs, parses durations/word annotations, and normalizes CJK spacing', () => {
		assert.equal(
			normalizeGeminiModelName('gemini-transcribe-live-1'),
			'models/gemini-transcribe-live-1',
		)
		assert.equal(normalizeGeminiModelName('models/custom'), 'models/custom')
		assert.equal(normalizeGeminiModelName(''), 'models/gemini-transcribe-live-1')

		assert.equal(
			buildGeminiLiveWsUrl('https://generativelanguage.googleapis.com/v1beta', 'k-1'),
			'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=k-1',
		)
		assert.equal(
			buildGeminiLiveWsUrl('http://127.0.0.1:8080/v1beta', 'k-2').startsWith(
				'ws://127.0.0.1:8080/',
			),
			true,
		)
		assert.throws(() => buildGeminiLiveWsUrl('not a url', 'k'))
		assert.throws(() => buildGeminiLiveWsUrl('ftp://example.com', 'k'))

		assert.equal(parseDurationToMs('0.250s'), 250)
		assert.equal(parseDurationToMs('12s'), 12000)
		assert.equal(parseDurationToMs('bad'), 0)
		assert.equal(parseDurationToMs(undefined), 0)

		const grouped = groupWordAnnotations([
			{ text: 'Hello', speaker: 'spk_1', start_offset: '0.100s', end_offset: '0.400s' },
			{ text: 'world!', speaker: 'spk_1', start_offset: '0.500s', end_offset: '0.800s' },
			{ text: '你', speaker: 'spk_2', start_offset: '1.000s', end_offset: '1.200s' },
			{ text: '好', speaker: 'spk_2', start_offset: '1.250s', end_offset: '1.500s' },
			{ text: 'Magpie', speaker: 'spk_2', start_offset: '4.000s', end_offset: '4.500s' },
			{ text: 'custom', speaker: 'alice', start_offset: '4.600s', end_offset: '5.000s' },
		])
		assert.equal(grouped.length, 4)
		assert.equal(grouped[0]?.speaker, 0)
		assert.equal(grouped[0]?.text, 'Hello world!')
		assert.equal(grouped[0]?.offsetMs, 100)
		assert.equal(grouped[0]?.durationMs, 700)
		assert.equal(grouped[1]?.speaker, 1)
		assert.equal(grouped[1]?.text, '你好')
		assert.equal(grouped[1]?.locale, 'zh')
		assert.equal(grouped[2]?.text, 'Magpie')
		assert.equal(grouped[3]?.text, 'custom')

		assert.equal(
			normalizeCjkSpacing('我 们 今 天 讨论 GPT 方案 ， 这个也是 done 。（ 测试 ）'),
			'我们今天讨论 GPT 方案，这个也是 done。（测试）',
		)
	})

	it('streams Gemini Transcribe Live 1 WS, handles auth/HTTP errors, and calls Gemini Transcribe 1 batch API', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-gemini-test-'))
		try {
			const wavPath = join(dir, 'sample.wav')
			writeFileSync(wavPath, Buffer.alloc(64))

			const missingKeyGemini = new GeminiSttProvider({ apiKey: '' })
			await assert.rejects(() =>
				missingKeyGemini.createStreamSession({ track: 'mic', onEvent: () => {} }),
			)
			await assert.rejects(() => missingKeyGemini.transcribeFile({ wavPath }))
			const badProbe = await missingKeyGemini.probeConnection()
			assert.equal(badProbe.ok, false)

			const failingGemini = new GeminiSttProvider({
				apiKey: 'test-key',
				createWebSocket: () => {
					const ws = new FakeGeminiWs()
					setImmediate(() => ws.emit('error', new Error('ws handshake failed')))
					return ws as unknown as WebSocket
				},
				fetchImpl: (async () => new Response('Bad Request', { status: 400 })) as typeof fetch,
			})
			await assert.rejects(() =>
				failingGemini.createStreamSession({ track: 'mic', onEvent: () => {} }),
			)
			const errProbe = await failingGemini.probeConnection()
			assert.equal(errProbe.ok, false)
			await assert.rejects(() => failingGemini.transcribeFile({ wavPath }), /HTTP 400/)

			const netErrGemini = new GeminiSttProvider({
				apiKey: 'test-key',
				fetchImpl: (async () => {
					throw new Error('offline')
				}) as typeof fetch,
			})
			assert.equal((await netErrGemini.probeConnection()).ok, false)

			const capturedBodies: Array<Record<string, unknown>> = []
			let returnWordInfo = true
			const sockets: FakeGeminiWs[] = []
			const gemini = new GeminiSttProvider({
				apiKey: 'gemini-key',
				streamingModel: 'gemini-transcribe-live-1',
				batchModel: 'gemini-transcribe-1',
				createWebSocket: () => {
					const ws = new FakeGeminiWs()
					sockets.push(ws)
					setImmediate(() => ws.emit('open'))
					return ws as unknown as WebSocket
				},
				fetchImpl: (async (url, init) => {
					const target = String(url)
					if (target.includes('/models/')) {
						return new Response(JSON.stringify({ name: 'models/gemini-transcribe-live-1' }), {
							status: 200,
						})
					}
					capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
					if (!returnWordInfo) {
						return new Response(
							JSON.stringify({
								steps: [{ content: [{ type: 'text', text: '纯文本兜底转写' }] }],
							}),
							{ status: 200 },
						)
					}
					return new Response(
						JSON.stringify({
							steps: [
								{
									content: [
										{
											type: 'text',
											text: '你好 Magpie',
											annotations: [
												{
													type: 'word_info',
													text: '你好',
													speaker: 'spk_1',
													start_offset: '0.040s',
													end_offset: '0.500s',
												},
												{
													type: 'word_info',
													text: 'Magpie',
													speaker: 'spk_1',
													start_offset: '0.550s',
													end_offset: '1.100s',
												},
												{
													type: 'word_info',
													text: 'Confirmed',
													speaker: 'spk_2',
													start_offset: '1.300s',
													end_offset: '1.840s',
												},
											],
										},
									],
								},
							],
						}),
						{ status: 200 },
					)
				}) as typeof fetch,
			})

			const events: SttTranscriptEvent[] = []
			const stream = await gemini.createStreamSession({
				track: 'remote',
				language: 'zh-CN',
				hotwords: ['Rosō', 'Magpie'],
				onEvent: (ev) => events.push(ev),
			})
			const setupMsg = sockets[0]?.sent[0] as {
				setup?: {
					inputAudioTranscription?: { customVocabulary?: string[]; languageCodes?: string[] }
				}
			}
			assert.deepEqual(setupMsg.setup?.inputAudioTranscription?.customVocabulary, [
				'Rosō',
				'Magpie',
			])
			assert.deepEqual(setupMsg.setup?.inputAudioTranscription?.languageCodes, ['zh-CN'])

			stream.pushPcm('remote', new Int16Array(800).fill(2000), 500)
			stream.commit()
			sockets[0]?.emit('error', new Error('transient socket error'))
			await stream.close()

			assert.ok(events.some((e) => e.type === 'hypothesis' && e.text === 'Hello Roso'))
			assert.ok(events.some((e) => e.type === 'delta' && e.text === 'Hello Roso!'))
			assert.ok(events.some((e) => e.type === 'error' && e.message === 'throttled'))
			assert.ok(events.some((e) => e.type === 'error' && e.message === 'transient socket error'))

			const phrases = await gemini.transcribeFile({ wavPath, hotwords: ['Magpie', 'Rosō'] })
			assert.equal(phrases.length, 2)
			assert.equal(phrases[0]?.text, '你好Magpie')
			assert.equal(phrases[0]?.speaker, 0)
			assert.equal(phrases[1]?.text, 'Confirmed')
			assert.equal(phrases[1]?.speaker, 1)
			const shortBody = capturedBodies[0]
			assert.ok(shortBody)
			assert.equal(shortBody.model, 'gemini-transcribe-1')
			const shortMode = (
				(shortBody.generation_config as Record<string, unknown>)?.transcription_config as Record<
					string,
					unknown
				>
			)?.mode as Record<string, unknown>
			assert.equal(shortMode?.diarization_mode, 'speaker')

			// Recordings >= 15 min omit diarization_mode (Gemini Transcribe 1 limit) while preserving word timestamps
			const longWavPath = join(dir, 'long-sample.wav')
			writeFileSync(longWavPath, Buffer.alloc(44 + 32000)) // 1s WAV @ 16kHz
			let longCaptured: Record<string, unknown> | null = null
			const cappedGemini = new GeminiSttProvider({
				apiKey: 'gemini-key',
				diarizationMaxMs: 500,
				fetchImpl: (async (_url, init) => {
					longCaptured = JSON.parse(String(init?.body)) as Record<string, unknown>
					return new Response(JSON.stringify({ output_text: '长音频转写结果' }), { status: 200 })
				}) as typeof fetch,
			})
			await cappedGemini.transcribeFile({ wavPath: longWavPath })
			const longMode = (
				(
					(longCaptured as Record<string, unknown> | null)?.generation_config as Record<
						string,
						unknown
					>
				)?.transcription_config as Record<string, unknown>
			)?.mode as Record<string, unknown>
			assert.equal(longMode?.diarization_mode, undefined)
			assert.deepEqual(longMode?.timestamp_granularities, ['word'])

			returnWordInfo = false
			const plainPhrases = await gemini.transcribeFile({ wavPath })
			assert.equal(plainPhrases.length, 1)
			assert.equal(plainPhrases[0]?.text, '纯文本兜底转写')

			const probe = await gemini.probeConnection()
			assert.equal(probe.ok, true)
			assert.match(probe.message, /gemini-transcribe-live-1/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('executes MagpieLlmProvider text, error paths, multi-step tool loop, and all mock provider branches', async () => {
		const errMagpie = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			model: '',
			apiKey: '',
			retryDelayMs: 0,
			fetchImpl: (async () => new Response('Server Error', { status: 502 })) as typeof fetch,
		})
		assert.equal((await errMagpie.probeConnection()).ok, false)
		await assert.rejects(() => errMagpie.generateText({ systemPrompt: 's', userPrompt: 'u' }))
		await assert.rejects(() =>
			errMagpie.generateWithTools({
				systemPrompt: 's',
				userPrompt: 'u',
				tools: [],
				executeTool: async () => ({}),
			}),
		)

		const netFailMagpie = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			model: 'group/workflow',
			apiKey: 'k',
			fetchImpl: (async () => {
				throw new Error('ECONNREFUSED')
			}) as typeof fetch,
		})
		assert.equal((await netFailMagpie.probeConnection()).ok, false)

		const inlineErrMagpie = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			model: 'group/workflow',
			apiKey: 'magpie',
			fetchImpl: (async () =>
				new Response(JSON.stringify({ error: { message: 'upstream connection refused' } }), {
					status: 200,
				})) as typeof fetch,
		})
		await assert.rejects(
			() => inlineErrMagpie.generateText({ systemPrompt: 's', userPrompt: 'u' }),
			/upstream connection refused/,
		)
		await assert.rejects(
			() =>
				inlineErrMagpie.generateWithTools({
					systemPrompt: 's',
					userPrompt: 'u',
					tools: [],
					executeTool: async () => ({}),
				}),
			/upstream connection refused/,
		)

		let step = 0
		const magpie = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			model: 'group/workflow',
			apiKey: 'magpie',
			fetchImpl: (async (url) => {
				if (String(url).endsWith('/models')) {
					return new Response(JSON.stringify({ data: [] }), { status: 200 })
				}
				step++
				if (step === 1) {
					return new Response(
						JSON.stringify({ choices: [{ message: { content: 'plain answer' } }] }),
						{ status: 200 },
					)
				}
				if (step === 2) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										content: null,
										tool_calls: [
											{
												id: 'call-1',
												function: {
													name: 'append_timeline_node',
													arguments: '{invalid-json',
												},
											},
										],
									},
								},
							],
						}),
						{ status: 200 },
					)
				}
				return new Response(JSON.stringify({ choices: [{ message: { content: 'done tools' } }] }), {
					status: 200,
				})
			}) as typeof fetch,
		})

		assert.equal((await magpie.probeConnection()).ok, true)
		assert.equal(
			await magpie.generateText({
				systemPrompt: 'sys',
				userPrompt: 'hello',
				reasoningEffort: 'low',
			}),
			'plain answer',
		)

		const toolRes = await magpie.generateWithTools({
			systemPrompt: 'sys',
			userPrompt: 'organize',
			reasoningEffort: 'medium',
			tools: [{ name: 'append_timeline_node', description: 'add', parameters: {} }],
			executeTool: async () => null,
		})
		// Invalid JSON arguments must NOT invoke executeTool; model receives structured error and recovers
		assert.equal(toolRes.toolCalls.length, 0)
		assert.equal(toolRes.text, 'done tools')

		// Sanitizes raw assistant message fields, retries transient 502 once before tool side-effects,
		// and exposes executedToolCalls when a later step fails
		const seenPayloads: Array<{ messages: Array<Record<string, unknown>> }> = []
		let hardStep = 0
		const hardMagpie = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			model: 'group/workflow',
			apiKey: 'magpie',
			retryDelayMs: 0,
			fetchImpl: (async (_url, init) => {
				const parsed = JSON.parse(String(init?.body ?? '{}')) as {
					messages: Array<Record<string, unknown>>
				}
				seenPayloads.push(parsed)
				hardStep += 1
				if (hardStep === 1) {
					return new Response('Bad Gateway', { status: 502 })
				}
				if (hardStep === 2) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										role: 'assistant',
										content: null,
										item_id: 'conn-scoped-item-123',
										reasoning_content: 'hidden',
										tool_calls: [
											{
												id: 'call-clean-1',
												type: 'function',
												extra_field: 'strip-me',
												function: {
													name: 'append_timeline_node',
													arguments: '{"title":"OK"}',
												},
											},
										],
									},
								},
							],
						}),
						{ status: 200 },
					)
				}
				// Step 2 fails permanently (500 x2 after retry)
				return new Response('Internal Server Error', { status: 500 })
			}) as typeof fetch,
		})
		const executedNames: string[] = []
		let capturedUsageRequests = 0
		await assert.rejects(
			() =>
				hardMagpie.generateWithTools({
					systemPrompt: 'sys',
					userPrompt: 'u',
					tools: [{ name: 'append_timeline_node', description: 'add', parameters: {} }],
					executeTool: async (c) => {
						executedNames.push(c.name)
						return { ok: true }
					},
					onUsage: (u) => {
						capturedUsageRequests = u.httpRequests
					},
				}),
			(err: unknown) =>
				err instanceof Error &&
				/LLM tool HTTP 500/.test(err.message) &&
				(err as { executedToolCalls?: number }).executedToolCalls === 1,
		)
		assert.deepEqual(executedNames, ['append_timeline_node'])
		assert.equal(capturedUsageRequests, 1)
		// Step 2 payload must have stripped provider-specific item_id / reasoning_content / extra_field
		const step2Assistant = seenPayloads[2]?.messages.find((m) => m.role === 'assistant')
		assert.ok(step2Assistant)
		assert.equal('item_id' in step2Assistant, false)
		assert.equal('reasoning_content' in step2Assistant, false)
		const tc0 = (step2Assistant.tool_calls as Array<Record<string, unknown>>)?.[0]
		assert.equal(tc0?.id, 'call-clean-1')
		assert.equal('extra_field' in (tc0 ?? {}), false)

		const mockStt = new MockSttProvider()
		assert.equal((await mockStt.probeConnection()).ok, true)
		const mockEvents: SttTranscriptEvent[] = []
		const mockSession = await mockStt.createStreamSession({
			track: 'remote',
			onEvent: (e) => mockEvents.push(e),
		})
		mockSession.pushPcm('remote', new Int16Array([1, 2]), 100)
		mockSession.commit()
		await mockSession.close()
		assert.equal(mockEvents.length, 1)
		assert.equal((await mockStt.transcribeFile()).length, 2)

		const mockLlm = new MockLlmProvider()
		assert.equal((await mockLlm.probeConnection()).ok, true)
		assert.match(
			await mockLlm.generateText({ systemPrompt: 'Translate', userPrompt: 'hi' }),
			/已对齐/,
		)
		assert.match(await mockLlm.generateText({ systemPrompt: 'JSON', userPrompt: 'hi' }), /overview/)
		assert.match(
			await mockLlm.generateText({ systemPrompt: 'QA', userPrompt: 'hi' }),
			/app\.sqlite/,
		)
		const refinerOut = await mockLlm.generateText({
			systemPrompt: 'TRANSCRIPT_REFINER',
			userPrompt:
				'TURNS_JSON: [{"id":"t-1","text":"呃、今天我们主要来看一下新版本的架构设计，接下来再同步一下各个子系统的具体进度。"}]',
		})
		assert.match(refinerOut, /\\n\\n/)
		assert.ok(!refinerOut.includes('呃、'))

		for (const prompt of [
			'ANNOTATION_ID=n1 SCOPE=transcript TARGET=t1 NOTE=是 Magpie 不是 Magpy',
			'ANNOTATION_ID=n2 SCOPE=workspace TARGET=summary NOTE=新增结论',
			'ANNOTATION_ID=n3 SCOPE=workspace TARGET=node-01 NOTE=画一张流程图',
			'ANNOTATION_ID=n4 SCOPE=workspace TARGET=b-1 NOTE=补充细节',
		]) {
			const r = await mockLlm.generateWithTools({
				userPrompt: prompt,
				executeTool: async () => ({ ok: true }),
			})
			assert.ok(r.toolCalls.length >= 2)
		}
	})

	it('streams MAI-Transcribe-2 via Larky Gateway api-key as a thin pipe and calibrates via MAI-Transcribe-2.5', async () => {
		assert.equal(isValidLarkyGatewayUrl('https://larky.example.com/mai'), true)
		assert.equal(isValidLarkyGatewayUrl('https://larky.example.com/mai/'), true)
		assert.equal(isValidLarkyGatewayUrl('http://127.0.0.1:37071/mai'), true)
		assert.equal(isValidLarkyGatewayUrl('http://localhost:8080/mai'), true)
		assert.equal(isValidLarkyGatewayUrl('http://[::1]:8080/mai'), true)
		assert.equal(isValidLarkyGatewayUrl('http://larky.example.com/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('ftp://larky.example.com/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('https://user:pass@larky.example.com/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('https://larky.example.com/mai?foo=1'), false)
		assert.equal(isValidLarkyGatewayUrl('https://larky.example.com/mai#frag'), false)
		assert.equal(isValidLarkyGatewayUrl('https://169.254.169.254/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('http://169.254.169.254/latest'), false)
		assert.equal(isValidLarkyGatewayUrl('https://[::ffff:169.254.169.254]/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('https://[fe80::1]/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('https://[fd00:ec2::254]/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('https://0.0.0.0/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('https://metadata.google.internal/mai'), false)
		assert.equal(isValidLarkyGatewayUrl('not-a-url'), false)
		assert.equal(isValidLarkyGatewayUrl(''), false)

		assert.equal(
			buildLarkyMaiBatchUrl('https://larky.example.com/mai///'),
			'https://larky.example.com/mai/speechtotext/transcriptions:transcribe?api-version=2025-10-15',
		)
		assert.equal(
			buildLarkyMaiRealtimeWsUrl('https://larky.example.com/mai/'),
			'wss://larky.example.com/mai/mai/v1/realtime?intent=transcription',
		)
		assert.equal(
			buildLarkyMaiRealtimeWsUrl('http://127.0.0.1:37071/mai/'),
			'ws://127.0.0.1:37071/mai/mai/v1/realtime?intent=transcription',
		)

		class FakeMaiWs extends EventEmitter {
			readyState = 1
			sent: Array<Record<string, unknown>> = []
			send(data: string) {
				const parsed = JSON.parse(data) as Record<string, unknown>
				this.sent.push(parsed)
				if (parsed.type === 'session.update') {
					setImmediate(() => {
						this.emit('message', Buffer.from('not-json'))
						this.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' })))
					})
				} else if (parsed.type === 'input_audio_buffer.commit') {
					setImmediate(() => {
						this.emit(
							'message',
							Buffer.from(
								JSON.stringify({
									type: 'error',
									error: { code: 'input_audio_buffer_commit_empty', message: 'buffer is empty' },
								}),
							),
						)
						this.emit(
							'message',
							Buffer.from(
								JSON.stringify({
									type: 'conversation.item.input_audio_transcription.completed',
									transcript: 'Hello MAI!',
								}),
							),
						)
					})
				}
			}
			close() {
				this.readyState = 3
			}
			terminate() {
				this.readyState = 3
			}
		}

		const capturedHeaders: Record<string, string>[] = []
		const sockets: FakeMaiWs[] = []
		const dir = mkdtempSync(join(tmpdir(), 'roso-mai-test-'))
		try {
			const wavPath = join(dir, 'sample.wav')
			writeFileSync(wavPath, Buffer.from('RIFF0000WAVEfmt '))

			let fetchCalls = 0
			const mai = new LarkyMaiSttProvider({
				baseUrl: 'https://larky.example.com/mai/',
				apiKey: 'lky_test_secret',
				streamingDeployment: 'mai-transcribe-2-streaming',
				fastModel: 'MAI-Transcribe-2.5',
				flushGraceMs: 25,
				createWebSocket: (url, headers) => {
					assert.equal(url, 'wss://larky.example.com/mai/mai/v1/realtime?intent=transcription')
					capturedHeaders.push(headers)
					const ws = new FakeMaiWs()
					sockets.push(ws)
					setImmediate(() => ws.emit('open'))
					return ws as unknown as WebSocket
				},
				fetchImpl: (async (url, init) => {
					fetchCalls += 1
					assert.equal(
						String(url),
						'https://larky.example.com/mai/speechtotext/transcriptions:transcribe?api-version=2025-10-15',
					)
					const hdrs = init?.headers as Record<string, string>
					assert.equal(hdrs['api-key'], 'lky_test_secret')
					assert.equal(init?.redirect, 'manual')
					if (fetchCalls === 1) {
						return new Response(
							JSON.stringify({
								phrases: [
									{
										speaker: 2,
										locale: 'zh-CN',
										offsetMilliseconds: 1000,
										durationMilliseconds: 2500,
										text: '已启用 MAI-Transcribe-2.5 校准',
									},
									{ speaker: 1, text: '   ' },
								],
							}),
							{ status: 200 },
						)
					}
					return new Response('unauthorized', { status: 401 })
				}) as typeof fetch,
			})

			const events: SttTranscriptEvent[] = []
			const session = await mai.createStreamSession({
				track: 'remote',
				language: 'zh',
				onEvent: (ev) => events.push(ev),
			})
			assert.equal(capturedHeaders[0]?.['api-key'], 'lky_test_secret')
			const activeWs = sockets[0]
			assert.ok(activeWs)
			const setupMsg = activeWs.sent.find((m) => m.type === 'session.update') as {
				session?: { audio?: { input?: { transcription?: { model?: string; language?: string } } } }
			}
			assert.equal(
				setupMsg?.session?.audio?.input?.transcription?.model,
				'mai-transcribe-2-streaming',
			)
			assert.equal(setupMsg?.session?.audio?.input?.transcription?.language, 'zh')

			const speech = new Int16Array(1600).fill(2000)
			session.pushPcm('remote', speech, 100)
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.delta',
						delta: 'Hello ',
					}),
				),
			)
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.intermediate',
						intermediate: 'Hello MAI!',
					}),
				),
			)
			assert.equal(
				events.some((e) => e.type === 'delta' && e.text === 'Hello '),
				true,
			)
			assert.equal(
				events.some((e) => e.type === 'hypothesis' && e.text === 'Hello MAI!'),
				true,
			)

			// Completed extending previous deltas emits only the unemitted suffix and clears hypothesis
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.completed',
						transcript: 'Hello MAI!',
					}),
				),
			)
			assert.equal(
				events.some((e) => e.type === 'delta' && e.text.trim() === 'MAI!'),
				true,
			)
			assert.equal(events[events.length - 1]?.type, 'hypothesis')
			assert.equal(events[events.length - 1]?.text, '')

			// Real error event propagates; empty buffer error is ignored; WS runtime error after ready emits error
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'error',
						error: { code: 'rate_limit', message: 'slow down' },
					}),
				),
			)
			activeWs.emit('error', new Error('mai socket drop'))
			assert.equal(
				events.some((e) => e.type === 'error' && e.message === 'slow down'),
				true,
			)
			assert.equal(
				events.some((e) => e.type === 'error' && e.message === 'mai socket drop'),
				true,
			)

			// Commit triggers server completed with no prior deltas -> emits full delta cleanly
			session.commit()
			await new Promise((r) => setTimeout(r, 40))
			await session.close()
			assert.equal(
				events.some((e) => e.type === 'delta' && e.text === 'Hello MAI!'),
				true,
			)

			// Batch MAI-Transcribe-2.5 calibration + HTTP error path
			const phrases = await mai.transcribeFile({
				wavPath,
				hotwords: ['Rosō', 'MAI-Transcribe-2.5'],
			})
			assert.equal(phrases.length, 1)
			assert.equal(phrases[0]?.speaker, 2)
			assert.equal(phrases[0]?.text, '已启用 MAI-Transcribe-2.5 校准')
			await assert.rejects(() => mai.transcribeFile({ wavPath }), /MAI-Transcribe-2\.5 HTTP 401/)

			// Gateway-managed defaults (blank deployment/model): omit transcription when no language,
			// omit model when language is set, omit enhancedMode.model in batch multipart, and use generic error label
			const defaultSockets: FakeMaiWs[] = []
			const capturedBatchDefs: Array<Record<string, unknown>> = []
			let defaultBatchCalls = 0
			const gatewayManagedMai = new LarkyMaiSttProvider({
				baseUrl: 'https://larky.example.com/mai',
				apiKey: 'lky_test_secret',
				flushGraceMs: 15,
				createWebSocket: () => {
					const ws = new FakeMaiWs()
					defaultSockets.push(ws)
					setImmediate(() => ws.emit('open'))
					return ws as unknown as WebSocket
				},
				fetchImpl: (async (_url, init) => {
					defaultBatchCalls += 1
					const form = init?.body as FormData
					capturedBatchDefs.push(
						JSON.parse(String(form.get('definition'))) as Record<string, unknown>,
					)
					if (defaultBatchCalls === 1) {
						return new Response(JSON.stringify({ phrases: [] }), { status: 200 })
					}
					return new Response('bad gateway', { status: 502 })
				}) as typeof fetch,
			})

			const noLangSession = await gatewayManagedMai.createStreamSession({
				track: 'mic',
				onEvent: () => {},
			})
			const noLangSetup = defaultSockets[0]?.sent.find((m) => m.type === 'session.update') as {
				session?: { audio?: { input?: Record<string, unknown> } }
			}
			assert.equal('transcription' in (noLangSetup?.session?.audio?.input ?? {}), false)
			await noLangSession.close()

			const langOnlySession = await gatewayManagedMai.createStreamSession({
				track: 'remote',
				language: 'zh',
				onEvent: () => {},
			})
			const langOnlySetup = defaultSockets[1]?.sent.find((m) => m.type === 'session.update') as {
				session?: { audio?: { input?: { transcription?: Record<string, unknown> } } }
			}
			assert.deepEqual(langOnlySetup?.session?.audio?.input?.transcription, { language: 'zh' })
			await langOnlySession.close()

			await gatewayManagedMai.transcribeFile({ wavPath })
			assert.deepEqual(capturedBatchDefs[0]?.enhancedMode, {
				enabled: true,
				modelOptions: { timestamps: 'word', transcribeStyle: 'clean' },
			})
			await assert.rejects(
				() => gatewayManagedMai.transcribeFile({ wavPath }),
				/MAI batch HTTP 502/,
			)

			// Probe success, probe failure on WS error, missing key, & invalid URL failure
			const probeOk = await mai.probeConnection()
			assert.equal(probeOk.ok, true)
			assert.match(probeOk.message, /Larky MAI/)

			const failingWsMai = new LarkyMaiSttProvider({
				baseUrl: 'https://larky.example.com/mai',
				apiKey: 'lky_test_secret',
				createWebSocket: () => {
					const ws = new EventEmitter() as EventEmitter & { terminate: () => void }
					ws.terminate = () => {}
					setImmediate(() => ws.emit('error', new Error('gateway refused')))
					return ws as unknown as WebSocket
				},
			})
			const probeFail = await failingWsMai.probeConnection()
			assert.equal(probeFail.ok, false)
			assert.match(probeFail.message, /gateway refused/)

			const missingKeyMai = new LarkyMaiSttProvider({
				baseUrl: 'https://larky.example.com/mai',
				apiKey: '',
			})
			const probeNoKey = await missingKeyMai.probeConnection()
			assert.equal(probeNoKey.ok, false)
			await assert.rejects(
				() => missingKeyMai.createStreamSession({ track: 'mic', onEvent: () => {} }),
				/Missing Larky API key/,
			)
			await assert.rejects(() => missingKeyMai.transcribeFile({ wavPath }), /Missing Larky API key/)

			const invalidUrlMai = new LarkyMaiSttProvider({
				baseUrl: 'http://169.254.169.254/mai',
				apiKey: 'lky_test_secret',
			})
			const probeBad = await invalidUrlMai.probeConnection()
			assert.equal(probeBad.ok, false)
			await assert.rejects(
				() => invalidUrlMai.createStreamSession({ track: 'mic', onEvent: () => {} }),
				/Invalid Larky gateway URL/,
			)
			await assert.rejects(
				() => invalidUrlMai.transcribeFile({ wavPath }),
				/Invalid Larky gateway URL/,
			)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('notifies onClose cleanly on Gemini goAway and unexpected WS closes (Gemini & MAI) without fabricating final turns', async () => {
		class DropWs extends EventEmitter {
			readyState = 1
			sent: Array<Record<string, unknown>> = []
			send(raw: string) {
				const parsed = JSON.parse(raw) as Record<string, unknown>
				this.sent.push(parsed)
				if (parsed.setup) {
					setImmediate(() =>
						this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))),
					)
				} else if (parsed.type === 'session.update') {
					setImmediate(() =>
						this.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' }))),
					)
				}
			}
			close() {
				if (this.readyState === 3) return
				this.readyState = 3
				setImmediate(() => this.emit('close', 1000, Buffer.from('normal')))
			}
			terminate() {
				this.readyState = 3
			}
		}

		// 1. Gemini emits delta and fires onClose(goAway)
		let gemWs1!: DropWs
		const gemEvents1: SttTranscriptEvent[] = []
		const gemCloses1: Array<{ code: number; reason: string; intentional: boolean }> = []
		const gem1 = new GeminiSttProvider({
			apiKey: 'k',
			flushGraceMs: 15,
			createWebSocket: () => {
				gemWs1 = new DropWs()
				setImmediate(() => gemWs1.emit('open'))
				return gemWs1 as unknown as WebSocket
			},
		})
		await gem1.createStreamSession({
			track: 'remote',
			onEvent: (ev) => gemEvents1.push(ev),
			onClose: (info) => gemCloses1.push(info),
		})
		gemWs1.emit(
			'message',
			Buffer.from(
				JSON.stringify({ serverContent: { inputTranscription: { text: '准备切到新会话' } } }),
			),
		)
		gemWs1.emit('message', Buffer.from(JSON.stringify({ goAway: { timeLeft: '5s' } })))
		await new Promise((r) => setTimeout(r, 25))
		assert.equal(gemEvents1.filter((e) => e.type === 'delta')[0]?.text, '准备切到新会话')
		assert.equal(gemCloses1.length, 1)
		assert.equal(gemCloses1[0]?.intentional, false)
		assert.equal(gemCloses1[0]?.reason, 'goAway')

		// 2. Gemini unexpected close (1011) keeps interim as ephemeral hypothesis and notifies onClose
		let gemWs2!: DropWs
		const gemEvents2: SttTranscriptEvent[] = []
		const gemCloses2: Array<{ code: number; reason: string; intentional: boolean }> = []
		const gem2 = new GeminiSttProvider({
			apiKey: 'k',
			flushGraceMs: 15,
			createWebSocket: () => {
				gemWs2 = new DropWs()
				setImmediate(() => gemWs2.emit('open'))
				return gemWs2 as unknown as WebSocket
			},
		})
		await gem2.createStreamSession({
			track: 'remote',
			onEvent: (ev) => gemEvents2.push(ev),
			onClose: (info) => gemCloses2.push(info),
		})
		gemWs2.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					serverContent: { interimInputTranscription: { text: '断线前最后一句话' } },
				}),
			),
		)
		gemWs2.readyState = 3
		gemWs2.emit('close', 1011, Buffer.from('session limit'))
		assert.equal(gemEvents2.filter((e) => e.type === 'hypothesis')[0]?.text, '断线前最后一句话')
		assert.equal(gemEvents2.filter((e) => e.type === 'delta').length, 0)
		assert.equal(gemCloses2.length, 1)
		assert.equal(gemCloses2[0]?.code, 1011)
		assert.equal(gemCloses2[0]?.intentional, false)

		// 3. Larky MAI emits delta immediately and notifies onClose on unexpected drop
		let maiWs!: DropWs
		const maiEvents: SttTranscriptEvent[] = []
		const maiCloses: Array<{ code: number; reason: string; intentional: boolean }> = []
		const mai = new LarkyMaiSttProvider({
			baseUrl: 'https://larky.example.com/mai',
			apiKey: 'lky_test_secret',
			flushGraceMs: 15,
			createWebSocket: () => {
				maiWs = new DropWs()
				setImmediate(() => maiWs.emit('open'))
				return maiWs as unknown as WebSocket
			},
		})
		await mai.createStreamSession({
			track: 'remote',
			onEvent: (ev) => maiEvents.push(ev),
			onClose: (info) => maiCloses.push(info),
		})
		maiWs.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					type: 'conversation.item.input_audio_transcription.delta',
					delta: 'MAI 断线前的残留',
				}),
			),
		)
		maiWs.readyState = 3
		maiWs.emit('close', 1006, Buffer.from('abnormal'))
		assert.equal(maiEvents.filter((e) => e.type === 'delta')[0]?.text, 'MAI 断线前的残留')
		assert.equal(maiCloses.length, 1)
		assert.equal(maiCloses[0]?.intentional, false)
	})

	it('transcribes offline WAV via KiwyBatchSttProvider and handles 503 memory_budget_exceeded & connection errors', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-kiwy-test-'))
		try {
			const wavPath = join(dir, 'remote.wav')
			writeFileSync(wavPath, Buffer.alloc(64))

			let capturedUrl = ''
			let capturedCaller = ''
			let capturedForm: FormData | null = null
			let callCount = 0

			const kiwy = new KiwyBatchSttProvider({
				baseUrl: 'http://127.0.0.1:37070/v1/',
				model: 'stt/default',
				fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
					capturedUrl = String(url)
					const headers = (init?.headers ?? {}) as Record<string, string>
					capturedCaller = headers['X-Kiwy-Caller'] ?? ''
					capturedForm = init?.body instanceof FormData ? init.body : null
					callCount += 1

					if (capturedUrl.endsWith('/models')) {
						if (callCount === 1) {
							return new Response(
								JSON.stringify({
									data: [
										{ id: 'whisper-large-v3-turbo', kiwy: { task: 'stt' } },
										{ id: 'fish-drama-3', kiwy: { task: 'tts' } },
									],
								}),
								{ status: 200 },
							)
						}
						if (callCount === 2) {
							return new Response(JSON.stringify({ data: [] }), { status: 200 })
						}
						return new Response('down', { status: 502 })
					}

					if (callCount === 4) {
						return new Response(
							JSON.stringify({
								task: 'transcribe',
								language: 'zh',
								duration: 4.5,
								text: '你好世界 下一句',
								words: [
									{ word: '  ', start: 0.0, end: 0.1 },
									{ word: '你好', start: 0.1, end: 0.5 },
									{ word: '世界', start: 0.55, end: 0.9 },
									{ word: '下一句', start: 3.0, end: 3.8 },
								],
							}),
							{ status: 200 },
						)
					}
					if (callCount === 5) {
						return new Response(
							JSON.stringify({
								text: 'Hello plain fallback',
								duration: 2.25,
								words: [],
							}),
							{ status: 200 },
						)
					}
					if (callCount === 6) {
						return new Response(JSON.stringify({ text: '   ' }), { status: 200 })
					}
					if (callCount === 7) {
						return new Response(
							JSON.stringify({
								error: {
									code: 'memory_budget_exceeded',
									message: 'Not enough unified memory',
									availableMb: 4096,
									requiredMb: 12000,
								},
							}),
							{ status: 503 },
						)
					}
					if (callCount === 8) {
						return new Response(
							JSON.stringify({
								error: { code: 'memory_budget_exceeded' },
							}),
							{ status: 503 },
						)
					}
					if (callCount === 9) {
						return new Response('service unavailable', { status: 503 })
					}
					return new Response('model not found', { status: 404 })
				}) as typeof globalThis.fetch,
			})

			assert.equal(kiwy.id, 'kiwy-batch-stt')
			assert.equal(kiwy.capabilities.supportsStreaming, false)

			// Probe success with STT model count, without STT models, and HTTP 502
			const probe1 = await kiwy.probeConnection()
			assert.equal(probe1.ok, true)
			assert.match(probe1.message, /1 STT 模型/)
			assert.equal(capturedCaller, 'roso')

			const probe2 = await kiwy.probeConnection()
			assert.equal(probe2.ok, true)
			assert.doesNotMatch(probe2.message, /STT 模型/)

			const probe3 = await kiwy.probeConnection()
			assert.equal(probe3.ok, false)
			assert.match(probe3.message, /HTTP 502/)

			// Transcribe with word timestamps + hotwords + language
			const phrases = await kiwy.transcribeFile({
				wavPath,
				hotwords: ['Rosō', 'Kiwy'],
				language: 'zh',
			})
			assert.equal(capturedUrl, 'http://127.0.0.1:37070/v1/audio/transcriptions')
			assert.equal(capturedCaller, 'roso')
			const form = capturedForm as FormData | null
			assert.ok(form)
			assert.equal(form.get('model'), 'stt/default')
			assert.equal(form.get('response_format'), 'verbose_json')
			assert.deepEqual(form.getAll('timestamp_granularities[]'), ['word'])
			assert.equal(form.get('language'), 'zh')
			assert.equal(form.get('prompt'), 'Rosō, Kiwy')
			assert.equal(phrases.length, 2)
			assert.equal(phrases[0]?.text, '你好世界')
			assert.equal(phrases[0]?.offsetMs, 100)
			assert.equal(phrases[0]?.durationMs, 800)
			assert.equal(phrases[1]?.text, '下一句')
			assert.equal(phrases[1]?.offsetMs, 3000)

			// Fallback to plain text when words[] is empty
			const plainPhrases = await kiwy.transcribeFile({ wavPath })
			assert.equal(plainPhrases.length, 1)
			assert.equal(plainPhrases[0]?.text, 'Hello plain fallback')
			assert.equal(plainPhrases[0]?.locale, 'en')
			assert.equal(plainPhrases[0]?.durationMs, 2250)

			// Blank text returns []
			assert.deepEqual(await kiwy.transcribeFile({ wavPath }), [])

			// 503 memory_budget_exceeded (with & without MB details) + plain 503 + 404
			await assert.rejects(
				() => kiwy.transcribeFile({ wavPath }),
				/memory_budget_exceeded \(available 4096 MB < required 12000 MB\): Not enough unified memory/,
			)
			await assert.rejects(
				() => kiwy.transcribeFile({ wavPath }),
				/memory_budget_exceeded: unload idle models/,
			)
			await assert.rejects(() => kiwy.transcribeFile({ wavPath }), /Kiwy STT HTTP 503/)
			await assert.rejects(() => kiwy.transcribeFile({ wavPath }), /Kiwy STT HTTP 404/)

			// Connection refused error paths (ECONNREFUSED cause + generic error)
			const connRefusedErr = new Error('fetch failed') as Error & { cause?: { code?: string } }
			connRefusedErr.cause = { code: 'ECONNREFUSED' }
			const downKiwy = new KiwyBatchSttProvider({
				baseUrl: 'http://127.0.0.1:37070/v1',
				fetchImpl: (async () => {
					throw connRefusedErr
				}) as typeof globalThis.fetch,
			})
			await assert.rejects(() => downKiwy.transcribeFile({ wavPath }), /Kiwy gateway unreachable/)
			const downProbe = await downKiwy.probeConnection()
			assert.equal(downProbe.ok, false)
			assert.match(downProbe.message, /Kiwy 网关未启动/)

			const timeoutKiwy = new KiwyBatchSttProvider({
				fetchImpl: (async () => {
					throw new Error('Request timed out')
				}) as typeof globalThis.fetch,
			})
			await assert.rejects(() => timeoutKiwy.transcribeFile({ wavPath }), /Request timed out/)
			const timeoutProbe = await timeoutKiwy.probeConnection()
			assert.equal(timeoutProbe.ok, false)
			assert.match(timeoutProbe.message, /Request timed out/)

			// Invalid URL rejected cleanly
			const badUrlKiwy = new KiwyBatchSttProvider({ baseUrl: 'http://169.254.169.254/v1' })
			await assert.rejects(() => badUrlKiwy.transcribeFile({ wavPath }), /Invalid Kiwy gateway URL/)
			const badProbe = await badUrlKiwy.probeConnection()
			assert.equal(badProbe.ok, false)
			assert.match(badProbe.message, /合法的 Kiwy Gateway URL/)

			// groupKiwyWords handles English words and missing timestamps
			const groupedEn = groupKiwyWords([{ word: 'Hello' }, { word: 'world', start: 0.2, end: 0.6 }])
			assert.equal(groupedEn.length, 1)
			assert.equal(groupedEn[0]?.text, 'Hello world')
			assert.equal(groupedEn[0]?.locale, 'en')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('deduplicates MAI completed transcripts against already-emitted deltas without spurious commits', async () => {
		class RegressMaiWs extends EventEmitter {
			readyState = 1
			sent: Array<Record<string, unknown>> = []
			send(data: string) {
				const parsed = JSON.parse(data) as Record<string, unknown>
				this.sent.push(parsed)
				if (parsed.type === 'session.update') {
					setImmediate(() => {
						this.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' })))
					})
				} else if (parsed.type === 'input_audio_buffer.commit') {
					setImmediate(() => {
						this.emit(
							'message',
							Buffer.from(
								JSON.stringify({
									type: 'conversation.item.input_audio_transcription.completed',
									transcript: '',
								}),
							),
						)
					})
				}
			}
			close() {
				this.readyState = 3
			}
			terminate() {
				this.readyState = 3
			}
		}

		let activeWs!: RegressMaiWs
		const mai = new LarkyMaiSttProvider({
			baseUrl: 'https://larky.example.com/mai/',
			apiKey: 'lky_test_secret',
			flushGraceMs: 20,
			createWebSocket: () => {
				activeWs = new RegressMaiWs()
				setImmediate(() => activeWs.emit('open'))
				return activeWs as unknown as WebSocket
			},
		})

		const events: SttTranscriptEvent[] = []
		const session = await mai.createStreamSession({
			track: 'remote',
			onEvent: (ev) => events.push(ev),
		})
		const speech = new Int16Array(1600).fill(2000)
		session.pushPcm('remote', speech, 100)

		// Stream two deltas, then receive matching completed -> must NOT duplicate text
		activeWs.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					type: 'conversation.item.input_audio_transcription.delta',
					delta: 'First sentence ',
				}),
			),
		)
		activeWs.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					type: 'conversation.item.input_audio_transcription.delta',
					delta: 'finishes cleanly.',
				}),
			),
		)
		activeWs.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					type: 'conversation.item.input_audio_transcription.completed',
					transcript: 'First sentence finishes cleanly.',
				}),
			),
		)
		assert.deepEqual(
			events.filter((e) => e.type === 'delta').map((e) => e.text),
			['First sentence ', 'finishes cleanly.'],
		)

		// Completed with unemitted tail suffix emits only the suffix
		activeWs.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					type: 'conversation.item.input_audio_transcription.delta',
					delta: 'Second sentence',
				}),
			),
		)
		activeWs.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					type: 'conversation.item.input_audio_transcription.completed',
					transcript: 'Second sentence right before handoff.',
				}),
			),
		)
		assert.deepEqual(
			events.filter((e) => e.type === 'delta').map((e) => e.text),
			['First sentence ', 'finishes cleanly.', 'Second sentence', ' right before handoff.'],
		)

		// Zero spurious input_audio_buffer.commit calls were sent before close()
		assert.equal(activeWs.sent.filter((m) => m.type === 'input_audio_buffer.commit').length, 0)

		await session.close()
	})

	it('exposes modelName and reports token usage via onUsage in MagpieLlmProvider and MockLlmProvider', async () => {
		const gem = new GeminiSttProvider({ apiKey: 'k', streamingModel: 'gemini-live-test' })
		assert.equal(gem.modelName, 'gemini-live-test')
		const mai = new LarkyMaiSttProvider({
			baseUrl: 'https://larky.example.com/mai',
			apiKey: 'lky_123',
			streamingDeployment: 'MAI-2-Stream',
		})
		assert.equal(mai.modelName, 'MAI-2-Stream')
		const kiwy = new KiwyBatchSttProvider({ model: 'stt/whisper' })
		assert.equal(kiwy.modelName, 'stt/whisper')
		assert.equal(new MockSttProvider().modelName, 'mock-stt')

		let step = 0
		const magpie = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			model: 'group/workflow',
			apiKey: 'key',
			fetchImpl: async () => {
				step += 1
				if (step === 1) {
					return new Response(
						JSON.stringify({
							choices: [{ message: { content: 'exact response' } }],
							usage: {
								prompt_tokens: 120,
								completion_tokens: 30,
								prompt_tokens_details: { cached_tokens: 40 },
							},
						}),
						{ status: 200 },
					)
				}
				if (step === 2) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										content: null,
										tool_calls: [{ id: 'c1', function: { name: 't1', arguments: '{}' } }],
									},
								},
							],
							usage: { prompt_tokens: 200, completion_tokens: 25 },
						}),
						{ status: 200 },
					)
				}
				return new Response(
					JSON.stringify({
						choices: [{ message: { content: 'done' } }],
					}),
					{ status: 200 },
				)
			},
		})
		assert.equal(magpie.modelName, 'group/workflow')

		let textUsage: LlmTokenUsage | undefined
		await magpie.generateText({
			systemPrompt: 'sys',
			userPrompt: 'usr',
			onUsage: (u) => {
				textUsage = u
			},
		})
		assert.deepEqual(textUsage, {
			inputTokens: 120,
			outputTokens: 30,
			cachedTokens: 40,
			estimated: false,
			httpRequests: 1,
		})

		let toolUsage: LlmTokenUsage | undefined
		await magpie.generateWithTools({
			systemPrompt: 'sys',
			userPrompt: 'usr',
			tools: [],
			executeTool: async () => ({ ok: true }),
			onUsage: (u) => {
				toolUsage = u
			},
		})
		assert.ok(toolUsage)
		assert.equal(toolUsage.httpRequests, 2)
		assert.equal(toolUsage.estimated, true)
		assert.ok(toolUsage.inputTokens > 200)

		const mockLlm = new MockLlmProvider()
		assert.equal(mockLlm.modelName, 'mock-llm')
		let mockUsage: LlmTokenUsage | undefined
		await mockLlm.generateText({
			systemPrompt: 's',
			userPrompt: 'hello',
			onUsage: (u) => {
				mockUsage = u
			},
		})
		assert.equal(mockUsage?.estimated, true)
		assert.ok((mockUsage?.inputTokens ?? 0) >= 1)
	})

	it('handles Larky MAI realtime hotword prompts, live updateHotwords, and invalid_value fallback', async () => {
		assert.equal(supportsMaiRealtimePrompt(''), false)
		assert.equal(supportsMaiRealtimePrompt('MAI-Transcribe-2-Streaming'), false)
		assert.equal(supportsMaiRealtimePrompt('mai-transcribe-2'), false)
		assert.equal(supportsMaiRealtimePrompt('gpt-4o-transcribe'), true)
		assert.equal(supportsMaiRealtimePrompt('MAI-Transcribe-2.5-Streaming'), true)

		assert.equal(buildRealtimeHotwordPrompt([]), undefined)
		assert.equal(buildRealtimeHotwordPrompt(['   ']), undefined)
		const prompt = buildRealtimeHotwordPrompt(['SOX', 'Silvermoon', 'Alice Chen'])
		assert.equal(prompt, 'Domain terms and participant names: SOX, Silvermoon, Alice Chen.')
		const huge = buildRealtimeHotwordPrompt(
			Array.from({ length: 100 }, (_, i) => `LongTermName_${i}`),
		)
		assert.ok(huge && huge.length <= 660)

		// 1. MAI-Transcribe-2-Streaming must NOT send prompt and ignores updateHotwords
		const sentMai2: Array<Record<string, unknown>> = []
		const mai2 = new LarkyMaiSttProvider({
			baseUrl: 'https://larky.example.com/mai',
			apiKey: 'lky_test',
			streamingDeployment: 'MAI-Transcribe-2-Streaming',
			createWebSocket: () => {
				const ws = new EventEmitter() as EventEmitter & {
					readyState: number
					send: (data: string) => void
					close: () => void
					terminate: () => void
				}
				ws.readyState = 1
				ws.send = (data: string) => {
					const msg = JSON.parse(data) as Record<string, unknown>
					sentMai2.push(msg)
					if (msg.type === 'session.update') {
						setImmediate(() =>
							ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' }))),
						)
					}
				}
				ws.close = () => {
					ws.readyState = 3
				}
				ws.terminate = ws.close
				setImmediate(() => ws.emit('open'))
				return ws as unknown as WebSocket
			},
		})
		const s1 = await mai2.createStreamSession({
			track: 'remote',
			hotwords: ['SOX', 'Silvermoon'],
			onEvent: () => {},
		})
		const initialTrans1 = (
			((sentMai2[0]?.session as Record<string, unknown>)?.audio as Record<string, unknown>)
				?.input as Record<string, unknown>
		)?.transcription as Record<string, unknown>
		assert.equal(initialTrans1.prompt, undefined)
		s1.updateHotwords?.(['SOX', 'OPG'])
		assert.equal(sentMai2.filter((m) => m.type === 'session.update').length, 1)
		await s1.close()

		// 2. Prompt-capable deployment sends initial prompt & live session.update via updateHotwords (deduped)
		const sentGpt: Array<Record<string, unknown>> = []
		const gptProvider = new LarkyMaiSttProvider({
			baseUrl: 'https://larky.example.com/mai',
			apiKey: 'lky_test',
			streamingDeployment: 'gpt-4o-transcribe',
			createWebSocket: () => {
				const ws = new EventEmitter() as EventEmitter & {
					readyState: number
					send: (data: string) => void
					close: () => void
					terminate: () => void
				}
				ws.readyState = 1
				ws.send = (data: string) => {
					const msg = JSON.parse(data) as Record<string, unknown>
					sentGpt.push(msg)
					if (msg.type === 'session.update') {
						setImmediate(() =>
							ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' }))),
						)
					}
				}
				ws.close = () => {
					ws.readyState = 3
				}
				ws.terminate = ws.close
				setImmediate(() => ws.emit('open'))
				return ws as unknown as WebSocket
			},
		})
		const s2 = await gptProvider.createStreamSession({
			track: 'remote',
			language: 'en',
			hotwords: ['SOX'],
			onEvent: () => {},
		})
		s2.updateHotwords?.(['SOX']) // duplicate -> ignored
		s2.updateHotwords?.(['SOX', 'Silvermoon']) // new -> sends session.update
		const updates2 = sentGpt.filter((m) => m.type === 'session.update')
		assert.equal(updates2.length, 2)
		const prompt1 = (
			((updates2[0]?.session as Record<string, unknown>)?.audio as Record<string, unknown>)
				?.input as Record<string, unknown>
		)?.transcription as Record<string, unknown>
		const prompt2 = (
			((updates2[1]?.session as Record<string, unknown>)?.audio as Record<string, unknown>)
				?.input as Record<string, unknown>
		)?.transcription as Record<string, unknown>
		assert.match(String(prompt1.prompt), /SOX/)
		assert.match(String(prompt2.prompt), /Silvermoon/)
		await s2.close()

		// 3. Server rejecting transcription.prompt triggers clean automatic retry without prompt
		const sentFallback: Array<Record<string, unknown>> = []
		const emittedErrors: SttTranscriptEvent[] = []
		const fallbackProvider = new LarkyMaiSttProvider({
			baseUrl: 'https://larky.example.com/mai',
			apiKey: 'lky_test',
			streamingDeployment: 'future-transcribe-model',
			createWebSocket: () => {
				const ws = new EventEmitter() as EventEmitter & {
					readyState: number
					send: (data: string) => void
					close: () => void
					terminate: () => void
				}
				ws.readyState = 1
				ws.send = (data: string) => {
					const msg = JSON.parse(data) as Record<string, unknown>
					sentFallback.push(msg)
					if (msg.type === 'session.update') {
						const trans = (
							((msg.session as Record<string, unknown>)?.audio as Record<string, unknown>)
								?.input as Record<string, unknown>
						)?.transcription as Record<string, unknown>
						setImmediate(() => {
							if (trans?.prompt) {
								ws.emit(
									'message',
									Buffer.from(
										JSON.stringify({
											type: 'error',
											error: {
												code: 'invalid_value',
												param: 'session.audio.input.transcription.prompt',
												message: "The 'prompt' parameter is not supported for this model.",
											},
										}),
									),
								)
							} else {
								ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' })))
							}
						})
					}
				}
				ws.close = () => {
					ws.readyState = 3
				}
				ws.terminate = ws.close
				setImmediate(() => ws.emit('open'))
				return ws as unknown as WebSocket
			},
		})
		const s3 = await fallbackProvider.createStreamSession({
			track: 'mic',
			hotwords: ['Silvermoon'],
			onEvent: (ev) => {
				if (ev.type === 'error') emittedErrors.push(ev)
			},
		})
		assert.equal(emittedErrors.length, 0)
		assert.equal(sentFallback.filter((m) => m.type === 'session.update').length, 2)
		s3.updateHotwords?.(['NewTerm']) // disabled after fallback
		assert.equal(sentFallback.filter((m) => m.type === 'session.update').length, 2)
		await s3.close()
	})

	it('throws LlmToolLoopError when maxSteps exhausts on unresolved malformed tool call arguments', async () => {
		// Reproduces P1 #5: repeated malformed JSON tool args up to maxSteps must throw instead of succeeding with empty text
		let calls = 0
		const llm = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			apiKey: 'test-key',
			model: 'group/workflow',
			retryDelayMs: 0,
			fetchImpl: async () => {
				calls += 1
				return new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									role: 'assistant',
									content: '',
									tool_calls: [
										{
											id: `bad-${calls}`,
											type: 'function',
											function: { name: 'update_summary', arguments: '{not-valid-json' },
										},
									],
								},
							},
						],
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				)
			},
		})

		let executed = 0
		await assert.rejects(
			() =>
				llm.generateWithTools({
					systemPrompt: 'sys',
					userPrompt: 'usr',
					tools: [
						{
							name: 'update_summary',
							description: 'update',
							parameters: { type: 'object', properties: {} },
						},
					],
					maxSteps: 3,
					executeTool: async () => {
						executed += 1
						return { ok: true }
					},
				}),
			(err: unknown) =>
				err instanceof LlmToolLoopError && err.executedToolCalls === 0 && err.stepsCompleted === 3,
		)
		assert.equal(executed, 0)
		assert.equal(calls, 3)
	})
})
