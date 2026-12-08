import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type WebSocket from 'ws'
import {
	AzCliTokenProvider,
	AzureMaiSttProvider,
	dedupeHypothesis,
	isAllowedAzureAiHost,
	MagpieLlmProvider,
	MockLlmProvider,
	MockSttProvider,
	SilenceSegmenter,
	type SttTranscriptEvent,
} from './providers.ts'

class FakeWs extends EventEmitter {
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
							type: 'conversation.item.input_audio_transcription.delta',
							delta: 'Hello Roso',
						}),
					),
				)
				this.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							type: 'conversation.item.input_audio_transcription.completed',
							transcript: 'Hello Roso!',
						}),
					),
				)
				this.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							type: 'error',
							error: { code: 'input_audio_buffer_commit_empty', message: 'empty' },
						}),
					),
				)
				this.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							type: 'transcription.failed',
							error: { code: 'rate_limit', message: 'throttled' },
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
	it('validates Azure AI hosts, caches Entra tokens, and runs SilenceSegmenter', async () => {
		assert.equal(isAllowedAzureAiHost('demo.services.ai.azure.com'), true)
		assert.equal(isAllowedAzureAiHost('demo.openai.azure.com.'), true)
		assert.equal(isAllowedAzureAiHost(''), false)
		assert.equal(isAllowedAzureAiHost('evil.example.com'), false)
		assert.equal(isAllowedAzureAiHost('demo.services.ai.azure.com:443'), false)

		let calls = 0
		const tokenProvider = new AzCliTokenProvider('tenant-1', async () => {
			calls++
			return `tok-${calls}`
		})
		assert.equal(await tokenProvider.getToken(), 'tok-1')
		assert.equal(await tokenProvider.getToken(), 'tok-1')
		assert.equal(calls, 1)

		const seg = new SilenceSegmenter(16000, 100, 300, 200)
		assert.equal(seg.push(new Int16Array(1600).fill(0)), false)
		assert.equal(seg.push(new Int16Array(800).fill(1200)), false)
		assert.equal(seg.push(new Int16Array(400).fill(0)), false)
		assert.equal(seg.push(new Int16Array(1500).fill(0)), true)
		// Continuous speech hits maxSpeechMs cap
		assert.equal(seg.push(new Int16Array(2000).fill(1200)), false)
		assert.equal(seg.push(new Int16Array(2000).fill(1200)), true)

		assert.equal(dedupeHypothesis('今天我们讨论', '讨论 release 进度'), ' release 进度')
		assert.equal(dedupeHypothesis('abc', 'xyz'), 'xyz')
		assert.equal(dedupeHypothesis('', 'xyz'), 'xyz')
	})

	it('streams MAI Realtime WS, handles host/HTTP errors, and calls MAI-Transcribe-2.5 Fast Transcription', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-mai-test-'))
		try {
			const wavPath = join(dir, 'sample.wav')
			writeFileSync(wavPath, Buffer.alloc(64))

			const invalidHostMai = new AzureMaiSttProvider({
				host: 'bad.host.local',
				tenantId: '',
				streamingDeployment: '',
				fastModel: '',
			})
			await assert.rejects(() =>
				invalidHostMai.createStreamSession({ track: 'mic', onEvent: () => {} }),
			)
			await assert.rejects(() => invalidHostMai.transcribeFile({ wavPath }))
			const badProbe = await invalidHostMai.probeConnection()
			assert.equal(badProbe.ok, false)

			const failingWsMai = new AzureMaiSttProvider({
				host: 'demo.services.ai.azure.com',
				tenantId: 't-1',
				streamingDeployment: 'mai-transcribe-2-streaming',
				fastModel: 'MAI-Transcribe-2.5',
				tokenProvider: new AzCliTokenProvider('t-1', async () => 'tok'),
				createWebSocket: () => {
					const ws = new FakeWs()
					setImmediate(() => ws.emit('error', new Error('ws handshake failed')))
					return ws as unknown as WebSocket
				},
				fetchImpl: (async () => new Response('Bad Request', { status: 400 })) as typeof fetch,
			})
			const errProbe = await failingWsMai.probeConnection()
			assert.equal(errProbe.ok, false)
			await assert.rejects(() => failingWsMai.transcribeFile({ wavPath }), /HTTP 400/)

			let capturedDef: Record<string, unknown> | null = null
			const tokenProvider = new AzCliTokenProvider('t-1', async () => 'entra-bearer')
			const sockets: FakeWs[] = []
			const mai = new AzureMaiSttProvider({
				host: 'demo.services.ai.azure.com',
				tenantId: 't-1',
				streamingDeployment: 'mai-transcribe-2-streaming',
				fastModel: 'MAI-Transcribe-2.5',
				tokenProvider,
				createWebSocket: () => {
					const ws = new FakeWs()
					sockets.push(ws)
					setImmediate(() => ws.emit('open'))
					return ws as unknown as WebSocket
				},
				fetchImpl: (async (_url, init) => {
					const body = init?.body as FormData
					capturedDef = JSON.parse(String(body.get('definition'))) as Record<string, unknown>
					return new Response(
						JSON.stringify({
							phrases: [
								{ text: '   ' },
								{ text: '默认字段短语' },
								{
									speaker: 0,
									locale: 'zh',
									offsetMilliseconds: 40,
									durationMilliseconds: 1800,
									text: '你好 Magpie',
								},
							],
						}),
						{ status: 200 },
					)
				}) as typeof fetch,
			})

			const events: SttTranscriptEvent[] = []
			const stream = await mai.createStreamSession({
				track: 'remote',
				onEvent: (ev) => events.push(ev),
			})
			// Multi-chunk streaming deltas accumulate progressively and dedupe intermediate hypotheses
			sockets[0]?.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.delta',
						delta: '我们',
					}),
				),
			)
			sockets[0]?.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.delta',
						delta: '讨论 ',
					}),
				),
			)
			sockets[0]?.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.intermediate',
						intermediate: '讨论 release 进度',
					}),
				),
			)
			sockets[0]?.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.delta',
						delta: 'release',
					}),
				),
			)
			sockets[0]?.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.completed',
						transcript: '',
					}),
				),
			)
			sockets[0]?.emit(
				'message',
				Buffer.from(
					JSON.stringify({ type: 'audio.intermediate', transcript: 'Intermediate Roso' }),
				),
			)
			stream.pushPcm('remote', new Int16Array(800).fill(2000), 500)
			stream.commit()
			await stream.close()

			assert.ok(
				events.some(
					(e) =>
						e.type === 'interim' &&
						e.confirmedText === '我们讨论 ' &&
						e.hypothesisText === 'release 进度' &&
						e.text === '我们讨论 release 进度',
				),
			)
			assert.ok(
				events.some(
					(e) =>
						e.type === 'interim' &&
						e.confirmedText === '我们讨论 release' &&
						e.hypothesisText === ' 进度' &&
						e.text === '我们讨论 release 进度',
				),
			)
			assert.ok(events.some((e) => e.type === 'final' && e.text === '我们讨论 release'))
			assert.ok(events.some((e) => e.type === 'interim' && e.text === 'Intermediate Roso'))
			assert.ok(events.some((e) => e.type === 'interim' && e.text === 'Hello Roso'))
			assert.ok(events.some((e) => e.type === 'final' && e.text === 'Hello Roso!'))
			assert.ok(events.some((e) => e.type === 'error' && e.message === 'throttled'))

			const noHotwordsPhrases = await mai.transcribeFile({ wavPath })
			assert.equal(noHotwordsPhrases.length, 2)
			const phrases = await mai.transcribeFile({ wavPath, hotwords: ['Magpie', 'Rosō'] })
			assert.equal(phrases.length, 2)
			assert.equal(phrases[1]?.text, '你好 Magpie')
			assert.ok(capturedDef)
			assert.equal('locales' in (capturedDef as Record<string, unknown>), false)
			assert.deepEqual((capturedDef as Record<string, unknown>).diarization, { enabled: true })

			const probe = await mai.probeConnection()
			assert.equal(probe.ok, true)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('executes MagpieLlmProvider text, error paths, multi-step tool loop, and all mock provider branches', async () => {
		const errMagpie = new MagpieLlmProvider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			model: '',
			apiKey: '',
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
		assert.equal(toolRes.toolCalls.length, 1)
		assert.equal(toolRes.text, 'done tools')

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
})
