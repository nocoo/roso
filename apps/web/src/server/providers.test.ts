import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type WebSocket from 'ws'
import {
	buildGeminiLiveWsUrl,
	dedupeHypothesis,
	GeminiSttProvider,
	groupWordAnnotations,
	joinTranscriptSegment,
	MagpieJevSegmentDecider,
	MagpieLlmProvider,
	MockLlmProvider,
	MockSttProvider,
	normalizeCjkSpacing,
	normalizeGeminiModelName,
	parseDurationToMs,
	type SegmentDecider,
	SilenceSegmenter,
	type SttTranscriptEvent,
} from './providers.ts'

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
	it('builds Gemini Live URLs, parses durations/word annotations, and runs SilenceSegmenter', () => {
		assert.equal(
			normalizeGeminiModelName('gemini-3.5-transcribe-live'),
			'models/gemini-3.5-transcribe-live',
		)
		assert.equal(normalizeGeminiModelName('models/custom'), 'models/custom')
		assert.equal(normalizeGeminiModelName(''), 'models/gemini-3.5-transcribe-live')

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

		assert.equal(joinTranscriptSegment('我们今天', '讨论架构'), '我们今天讨论架构')
		assert.equal(joinTranscriptSegment('Hello', 'world'), 'Hello world')
		assert.equal(joinTranscriptSegment('Hello', ', world'), 'Hello, world')
		assert.equal(joinTranscriptSegment('我们讨论', '我们讨论新方案'), '我们讨论新方案')
		assert.equal(joinTranscriptSegment('alpha', '   '), 'alpha')
		assert.equal(
			normalizeCjkSpacing('我 们 今 天 讨论 GPT 方案 ， 这个也是 done 。（ 测试 ）'),
			'我们今天讨论 GPT 方案，这个也是 done。（测试）',
		)
		assert.equal(joinTranscriptSegment('我们今天', '讨 论 一下 。'), '我们今天讨论一下。')
	})

	it('streams Gemini 3.5 Transcribe Live WS, handles auth/HTTP errors, and calls Gemini 3.5 Transcribe batch API', async () => {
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

			let capturedBody: Record<string, unknown> | null = null
			let returnWordInfo = true
			const sockets: FakeGeminiWs[] = []
			const gemini = new GeminiSttProvider({
				apiKey: 'gemini-key',
				streamingModel: 'gemini-3.5-transcribe-live',
				batchModel: 'gemini-3.5-transcribe',
				createWebSocket: () => {
					const ws = new FakeGeminiWs()
					sockets.push(ws)
					setImmediate(() => ws.emit('open'))
					return ws as unknown as WebSocket
				},
				fetchImpl: (async (url, init) => {
					const target = String(url)
					if (target.includes('/models/')) {
						return new Response(JSON.stringify({ name: 'models/gemini-3.5-transcribe-live' }), {
							status: 200,
						})
					}
					capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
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

			assert.ok(events.some((e) => e.type === 'interim' && e.text === 'Hello Roso'))
			assert.ok(events.some((e) => e.type === 'final' && e.text === 'Hello Roso!'))
			assert.ok(events.some((e) => e.type === 'error' && e.message === 'throttled'))
			assert.ok(events.some((e) => e.type === 'error' && e.message === 'transient socket error'))

			const phrases = await gemini.transcribeFile({ wavPath, hotwords: ['Magpie', 'Rosō'] })
			assert.equal(phrases.length, 2)
			assert.equal(phrases[0]?.text, '你好Magpie')
			assert.equal(phrases[0]?.speaker, 0)
			assert.equal(phrases[1]?.text, 'Confirmed')
			assert.equal(phrases[1]?.speaker, 1)
			assert.ok(capturedBody)

			returnWordInfo = false
			const plainPhrases = await gemini.transcribeFile({ wavPath })
			assert.equal(plainPhrases.length, 1)
			assert.equal(plainPhrases[0]?.text, '纯文本兜底转写')

			const probe = await gemini.probeConnection()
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

	it('decides paragraph boundaries via MagpieJevSegmentDecider and silence-driven Gemini accumulation', async () => {
		const deciderRequests: Array<Record<string, unknown>> = []
		let nextReply: { status: number; body: unknown } = {
			status: 200,
			body: {
				answers: {
					segment_action: { choice: 'wait', probabilities: { split: 0.05, wait: 0.95 } },
				},
			},
		}

		const deciderStarts: Array<{ id: string; track: string }> = []
		const deciderOutcomes: Array<{ id: string; decision: string; outcome: string }> = []

		const decider = new MagpieJevSegmentDecider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			apiKey: 'magpie',
			timeoutMs: 500,
			fetchImpl: (async (_url, init) => {
				deciderRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
				return new Response(JSON.stringify(nextReply.body), { status: nextReply.status })
			}) as typeof fetch,
			onDecisionStart: (meta) => deciderStarts.push({ id: meta.id, track: meta.track }),
			onDecision: (meta) =>
				deciderOutcomes.push({ id: meta.id, decision: meta.decision, outcome: meta.outcome }),
		})

		assert.equal(
			await decider.decideSplit({
				track: 'mic',
				text: '关于这个架构，特别是',
				silenceMs: 1400,
				speechDurationMs: 3000,
				waitCount: 0,
			}),
			'wait',
		)
		assert.equal(deciderRequests[0]?.model, 'typesafe/jev-latest')

		nextReply = {
			status: 200,
			body: {
				answers: {
					segment_action: { choice: 'split', probabilities: { split: 0.96, wait: 0.04 } },
				},
			},
		}
		assert.equal(
			await decider.decideSplit({
				track: 'mic',
				text: '这句话说完了。',
				silenceMs: 1400,
				speechDurationMs: 2800,
				waitCount: 0,
			}),
			'split',
		)

		nextReply = {
			status: 200,
			body: {
				answers: {
					segment_action: { choice: 'wait', probabilities: { split: 0.5, wait: 0.5 } },
				},
			},
		}
		assert.equal(
			await decider.decideSplit({
				track: 'mic',
				text: '低置信度等待',
				silenceMs: 1400,
				speechDurationMs: 2500,
				waitCount: 0,
			}),
			'split',
		)

		nextReply = { status: 503, body: { error: 'unavailable' } }
		assert.equal(
			await decider.decideSplit({
				track: 'remote',
				text: '服务端异常兜底',
				silenceMs: 1400,
				speechDurationMs: 2000,
				waitCount: 0,
			}),
			'split',
		)
		assert.equal(deciderStarts.length, 4)
		assert.deepEqual(
			deciderOutcomes.map((o) => o.outcome),
			['wait', 'split', 'fallback', 'fallback'],
		)

		const failingDecider = new MagpieJevSegmentDecider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			fetchImpl: (async () => {
				throw new Error('network down')
			}) as typeof fetch,
		})
		assert.equal(
			await failingDecider.decideSplit({
				track: 'mic',
				text: '断网兜底',
				silenceMs: 1400,
				speechDurationMs: 1800,
				waitCount: 0,
			}),
			'split',
		)

		class ControlledGeminiWs extends EventEmitter {
			readyState = 1
			sent: Array<Record<string, unknown>> = []
			send(raw: string) {
				const parsed = JSON.parse(raw) as Record<string, unknown>
				this.sent.push(parsed)
				if (parsed.setup) {
					setImmediate(() =>
						this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))),
					)
				}
			}
			pushServerTranscription(kind: 'interim' | 'final', text: string) {
				this.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							serverContent:
								kind === 'interim'
									? { interimInputTranscription: { text } }
									: { inputTranscription: { text } },
						}),
					),
				)
			}
			close() {
				this.readyState = 3
			}
			terminate() {
				this.readyState = 3
			}
		}

		let decisionCall = 0
		const scriptedDecider: SegmentDecider = {
			async decideSplit() {
				decisionCall += 1
				return decisionCall === 1 ? 'wait' : 'split'
			},
		}

		let ctrlWs!: ControlledGeminiWs
		const events: SttTranscriptEvent[] = []
		const gemini = new GeminiSttProvider({
			apiKey: 'test-key',
			segmentDecider: scriptedDecider,
			silenceUnitMs: 100,
			maxWaitUnits: 2,
			maxParagraphMs: 6000,
			flushGraceMs: 25,
			createWebSocket: () => {
				const ws = new ControlledGeminiWs()
				ctrlWs = ws
				setImmediate(() => ws.emit('open'))
				return ws as unknown as WebSocket
			},
		})

		const session = await gemini.createStreamSession({
			track: 'mic',
			onEvent: (ev) => events.push(ev),
		})
		const speech = new Int16Array(1600).fill(1500) // 100ms @ 16kHz
		const silence = new Int16Array(1600).fill(0) // 100ms silence

		// Clause 1 + Clause 2 should accumulate in a single live paragraph (no premature final)
		session.pushPcm('mic', speech, 100)
		ctrlWs.pushServerTranscription('interim', '今天我们')
		ctrlWs.pushServerTranscription('final', '今天我们主要看')
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Pause for 1 silence unit -> scriptedDecider returns 'wait'
		session.pushPcm('mic', silence, 200)
		await new Promise((r) => setTimeout(r, 15))
		assert.equal(decisionCall, 1)
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Speaker resumes mid-sentence -> second clause merges into the same paragraph
		session.pushPcm('mic', speech, 300)
		ctrlWs.pushServerTranscription('interim', '架构方案。')
		ctrlWs.pushServerTranscription('final', '新版本架构方案。')
		assert.equal(events.filter((e) => e.type === 'final').length, 0)
		const lastInterim = [...events].reverse().find((e) => e.type === 'interim')
		assert.equal(lastInterim?.confirmedText, '今天我们主要看新版本架构方案。')

		// Next silence unit -> scriptedDecider returns 'split' -> flushes ONE merged final paragraph
		session.pushPcm('mic', silence, 400)
		await new Promise((r) => setTimeout(r, 60))
		const finals = events.filter((e) => e.type === 'final')
		assert.equal(finals.length, 1)
		assert.equal(finals[0]?.text, '今天我们主要看新版本架构方案。')
		assert.equal(finals[0]?.startMs, 0)
		assert.equal(finals[0]?.endMs, 300)

		// forceSplit on speaker change flushes buffered text immediately and updates speakerLabel
		session.pushPcm('mic', speech, 450)
		ctrlWs.pushServerTranscription('final', '第一位发言人的内容')
		session.forceSplit?.({ reason: 'speaker_change', nextSpeakerLabel: '远端-2' })
		session.pushPcm('mic', speech, 500)
		ctrlWs.pushServerTranscription('interim', '第二位发言人的开场')
		await session.close()
		const afterCloseFinals = events.filter((e) => e.type === 'final')
		assert.equal(afterCloseFinals.length, 3)
		assert.equal(afterCloseFinals[1]?.text, '第一位发言人的内容')
		assert.equal(afterCloseFinals[2]?.text, '第二位发言人的开场')
		assert.equal(afterCloseFinals[2]?.speakerLabel, '远端-2')
	})
})
