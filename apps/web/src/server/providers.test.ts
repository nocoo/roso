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
	dedupeHypothesis,
	endsWithSentenceBoundary,
	GeminiSttProvider,
	groupKiwyWords,
	groupWordAnnotations,
	isValidLarkyGatewayUrl,
	joinTranscriptSegment,
	KiwyBatchSttProvider,
	LarkyMaiSttProvider,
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
	splitAtClauseBoundary,
	splitAtSentenceBoundary,
	stripGraduatedPrefix,
	trimConsumedHypothesis,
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
		assert.equal(trimConsumedHypothesis('今天，', '，', '我们来讨论这个方案'), '我们来讨论这个方案')
		assert.equal(trimConsumedHypothesis('今天，', '今天，', '今天我们来讨论'), '我们来讨论')
		assert.equal(trimConsumedHypothesis('在', '在', '再讨论一下方案细节'), '再讨论一下方案细节')
		assert.equal(trimConsumedHypothesis('已经确认了整段话', '已经确认了整段话', '短尾'), '')
		assert.equal(trimConsumedHypothesis('你好', '你好', ''), '')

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

	it('graduates paragraphs non-disruptively via settled periods, Jev semantic gate, and backstops', async () => {
		// 1. Unit-test sentence/clause boundary helpers (CJK, Latin, decimals, abbreviations, quotes)
		assert.deepEqual(splitAtSentenceBoundary('第一句结束了。第二句还在说'), {
			head: '第一句结束了。',
			tail: '第二句还在说',
			sentenceCount: 1,
		})
		assert.deepEqual(
			splitAtSentenceBoundary('Gemini 3.5 costs $0.50 per e.g. 1M tokens. Dr. Smith agrees! Next'),
			{
				head: 'Gemini 3.5 costs $0.50 per e.g. 1M tokens. Dr. Smith agrees!',
				tail: 'Next',
				sentenceCount: 2,
			},
		)
		assert.equal(splitAtSentenceBoundary('app.sqlite v0.1.0 还没说完'), null)
		assert.equal(endsWithSentenceBoundary('他说“没问题。”'), true)
		assert.equal(endsWithSentenceBoundary('他说没问题，然后'), false)
		assert.deepEqual(splitAtClauseBoundary('前面这一段非常长但没有句号，后面还有一点尾巴'), {
			head: '前面这一段非常长但没有句号，',
			tail: '后面还有一点尾巴',
		})
		assert.equal(stripGraduatedPrefix('今天讨论架构方案', '方案'), '')
		assert.equal(stripGraduatedPrefix('今天讨论架构方案', '架构方案然后下一步'), '然后下一步')
		assert.equal(
			stripGraduatedPrefix(
				'we can transform, right? And capability is very important.',
				'We can transform, right? And capability is very important. Next sentence starts',
			),
			'Next sentence starts',
		)
		// Real-world Gemini Live revision cases: tail rewrite, inserted word/comma, suffix overlap, mid-string echo
		assert.equal(
			stripGraduatedPrefix(
				'Yes. There are a lot of these categories, like watching these 10-plus-million lines of Lean formal verifications the machines can just spit out in a few hours or whatever. Right.',
				"Yes. There are a lot of these categories, like watching these 10-plus-million lines of Lean formal verifications the machines can just spit out in a few hours or whatever. It's like, oh, there is…",
			),
			"It's like, oh, there is…",
		)
		assert.equal(
			stripGraduatedPrefix(
				'If this was the year of math breakthroughs, do you think next year biology, medicine, science—what could that look like? Yeah, I would…',
				"If this was the year of math breakthroughs, do you think next year, biology, medicine, science—what could that look like? I think I've heard experts.",
			),
			"I think I've heard experts.",
		)
		assert.equal(
			stripGraduatedPrefix(
				'I think a lot of people who lived through Industrial Revolution found it interesting and strange and terrifying, and were very happy to have the material abundance and quality of life improvements you talked about. Yeah.',
				'I think a lot of people who lived through the Industrial Revolution found it interesting and strange and terrifying, and were very happy to have the material abundance and quality of life improvements you talked about. But maybe their day-to-day felt less human.',
			),
			'But maybe their day-to-day felt less human.',
		)
		assert.equal(
			stripGraduatedPrefix(
				"Yeah. Wow. It's extremely exciting. I've been reading a lot about the Industrial Revolution because it's kind of the best analogy.",
				"It's extremely exciting. I've been reading a lot about the Industrial Revolution because it's kind of the best analogy.",
			),
			'',
		)
		assert.equal(
			stripGraduatedPrefix(
				"It means that everybody, no matter how rich or successful you are, half your family's going to die.",
				"Then, pre-Industrial Revolution, it was much rougher. It means that everybody, no matter how rich or successful you are, half your family's going to die. And then I was reading about J.P.",
			),
			'And then I was reading about J.P.',
		)
		assert.equal(
			stripGraduatedPrefix(
				'我们今天重点讨论一下分布式架构的容灾方案和灰度策略，对吧。',
				'我们今天重点讨论一下分布式架构的容灾方案，以及灰度策略。接下来看具体排期。',
			),
			'接下来看具体排期。',
		)

		// 2. MagpieJevSegmentDecider semantic prompt & fail-open outcomes
		const deciderRequests: Array<Record<string, unknown>> = []
		let nextReply: { status: number; body: unknown } = {
			status: 200,
			body: {
				answers: {
					segment_action: { choice: 'wait', probabilities: { split: 0.08, wait: 0.92 } },
				},
			},
		}
		const deciderStarts: string[] = []
		const deciderOutcomes: string[] = []
		const decider = new MagpieJevSegmentDecider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			apiKey: 'magpie',
			timeoutMs: 500,
			fetchImpl: (async (_url, init) => {
				deciderRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
				return new Response(JSON.stringify(nextReply.body), { status: nextReply.status })
			}) as typeof fetch,
			onDecisionStart: (meta) => deciderStarts.push(meta.id),
			onDecision: (meta) => deciderOutcomes.push(meta.outcome),
		})
		assert.equal(
			await decider.decideSplit({
				track: 'remote',
				text: 'First, let me explain why this happened.',
				followingText: 'Because the cache expired',
				sentenceCount: 1,
				silenceMs: 0,
				speechDurationMs: 3200,
				waitCount: 0,
			}),
			'wait',
		)
		assert.equal(deciderRequests[0]?.model, 'typesafe/jev-latest')
		assert.equal(
			(deciderRequests[0]?.state as Record<string, unknown> | undefined)?.following_context,
			'Because the cache expired',
		)

		nextReply = {
			status: 200,
			body: {
				answers: {
					segment_action: { choice: 'split', probabilities: { split: 0.94, wait: 0.06 } },
				},
			},
		}
		assert.equal(
			await decider.decideSplit({
				track: 'remote',
				text: 'First, let me explain why this happened. Because the cache expired across all regions.',
				followingText: 'Now turning to Q3 budget',
				sentenceCount: 2,
				silenceMs: 0,
				speechDurationMs: 6400,
				waitCount: 1,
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
				text: '低置信度等待。',
				silenceMs: 0,
				speechDurationMs: 3000,
				waitCount: 0,
			}),
			'split',
		)
		nextReply = { status: 503, body: { error: 'down' } }
		assert.equal(
			await decider.decideSplit({
				track: 'mic',
				text: '服务端异常兜底。',
				silenceMs: 0,
				speechDurationMs: 3000,
				waitCount: 0,
			}),
			'split',
		)
		assert.equal(deciderStarts.length, 4)
		assert.deepEqual(deciderOutcomes, ['wait', 'split', 'fallback', 'fallback'])

		const failingDecider = new MagpieJevSegmentDecider({
			baseUrl: 'http://127.0.0.1:3425/v1',
			fetchImpl: (async () => {
				throw new Error('network down')
			}) as typeof fetch,
		})
		assert.equal(
			await failingDecider.decideSplit({
				track: 'mic',
				text: '断网兜底。',
				silenceMs: 0,
				speechDurationMs: 2000,
				waitCount: 0,
			}),
			'split',
		)

		// 3. Full live stream flow: period settle dwell -> Jev 'wait' -> accumulate -> Jev 'split' -> backstops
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

		const deciderCalls: Array<{ text: string; followingText?: string; waitCount: number }> = []
		const scriptedDecider: SegmentDecider = {
			async decideSplit(input) {
				deciderCalls.push({
					text: input.text,
					followingText: input.followingText,
					waitCount: input.waitCount,
				})
				return deciderCalls.length === 1 ? 'wait' : 'split'
			},
		}

		let ctrlWs!: ControlledGeminiWs
		const events: SttTranscriptEvent[] = []
		const gemini = new GeminiSttProvider({
			apiKey: 'test-key',
			segmentDecider: scriptedDecider,
			sentenceSettleMs: 300,
			sentenceRecentGraceMs: 100,
			minParagraphChars: 35,
			hardParagraphChars: 140,
			jevCooldownMs: 200,
			maxJevWaits: 2,
			longPauseMs: 400,
			maxParagraphMs: 900,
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
		const countAudioStreamEnds = () =>
			ctrlWs.sent.filter(
				(m) => (m.realtimeInput as Record<string, unknown> | undefined)?.audioStreamEnd === true,
			).length

		// Short sentence below minParagraphChars does NOT split or call Jev while speaker continues
		session.pushPcm('mic', speech, 100)
		ctrlWs.pushServerTranscription('final', '好的。')
		session.pushPcm('mic', speech, 400)
		assert.equal(deciderCalls.length, 0)
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Period arrives with enough length (>= 35 weighted units): must STILL wait sentenceSettleMs (300ms)!
		ctrlWs.pushServerTranscription('final', '先说明一下今天评审的核心架构背景。下一句刚开头')
		assert.equal(deciderCalls.length, 0)
		session.pushPcm('mic', speech, 500)
		session.pushPcm('mic', speech, 600)
		assert.equal(deciderCalls.length, 0)

		// At t=700 (300ms after period observed at t=400): Jev is called and returns 'wait' -> keeps accumulating!
		session.pushPcm('mic', speech, 700)
		await new Promise((r) => setTimeout(r, 15))
		assert.equal(deciderCalls.length, 1)
		assert.equal(deciderCalls[0]?.text, '好的。先说明一下今天评审的核心架构背景。')
		assert.equal(deciderCalls[0]?.followingText, '下一句刚开头')
		assert.equal(events.filter((e) => e.type === 'final').length, 0)
		assert.equal(countAudioStreamEnds(), 0)

		// Speaker finishes 2nd sentence + starts 3rd sentence; after cooldown (200ms) + recent grace (100ms) -> Jev returns 'split'
		session.pushPcm('mic', speech, 800)
		ctrlWs.pushServerTranscription('final', '因为缓存层过期触发了全区重试。接下来看改进措施')
		session.pushPcm('mic', speech, 900)
		await new Promise((r) => setTimeout(r, 15))
		assert.equal(deciderCalls.length, 2)
		const finals1 = events.filter((e) => e.type === 'final')
		assert.equal(finals1.length, 1)
		assert.equal(
			finals1[0]?.text,
			'好的。先说明一下今天评审的核心架构背景。下一句刚开头因为缓存层过期触发了全区重试。',
		)
		const tailInterim = [...events].reverse().find((e) => e.type === 'interim')
		assert.equal(tailInterim?.text, '接下来看改进措施')
		assert.equal(countAudioStreamEnds(), 0)

		// Backstop 1: long pause (>= 400ms silence) graduates remaining unpunctuated tail cleanly + dedupes late echo
		session.pushPcm('mic', silence, 1000)
		session.pushPcm('mic', silence, 1100)
		session.pushPcm('mic', silence, 1200)
		assert.equal(events.filter((e) => e.type === 'final').length, 1)
		session.pushPcm('mic', silence, 1300)
		const finals2 = events.filter((e) => e.type === 'final')
		assert.equal(finals2.length, 2)
		assert.equal(finals2[1]?.text, '接下来看改进措施')
		ctrlWs.pushServerTranscription('final', '看改进措施')
		assert.equal(events.filter((e) => e.type === 'final').length, 2)
		assert.equal(countAudioStreamEnds(), 0)

		// Backstop 2: hardParagraphChars cap (140) graduates settled cumulative interim immediately without blocking on Jev
		session.pushPcm('mic', speech, 1400)
		ctrlWs.pushServerTranscription(
			'interim',
			'We should focus on system reliability first and verify every regional failover path carefully. Then we can measure real customer impact across all tenants. Next we will review',
		)
		const finals3 = events.filter((e) => e.type === 'final')
		assert.equal(finals3.length, 3)
		assert.equal(
			finals3[2]?.text,
			'We should focus on system reliability first and verify every regional failover path carefully. Then we can measure real customer impact across all tenants.',
		)
		ctrlWs.pushServerTranscription(
			'interim',
			'We should focus on system reliability first, and verify every regional failover path carefully. Then we can measure real customer impact across all tenants. Next we will review rollout',
		)
		const strippedInterim = [...events].reverse().find((e) => e.type === 'interim')
		assert.equal(strippedInterim?.text, 'Next we will review rollout')
		assert.equal(countAudioStreamEnds(), 0)

		// Backstop 3: maxParagraphMs with zero periods splits cleanly at Chinese comma keeping trailing clause live
		ctrlWs.pushServerTranscription('final', 'Next we will review rollout')
		for (let t = 1500; t <= 2400; t += 100) {
			session.pushPcm('mic', speech, t)
			if (t === 1500) {
				ctrlWs.pushServerTranscription('final', '，这是一段没有句号的超长连续口述，后面留着尾巴')
			}
		}
		const finals4 = events.filter((e) => e.type === 'final')
		assert.equal(finals4.length, 4)
		assert.equal(finals4[3]?.text, 'Next we will review rollout，这是一段没有句号的超长连续口述，')
		assert.equal(countAudioStreamEnds(), 0)

		// Speaker change forceSplit graduates stabilized text under old speaker and keeps new hypothesis under new speaker
		ctrlWs.pushServerTranscription('interim', '新发言人的开场')
		session.forceSplit?.({ reason: 'speaker_change', nextSpeakerLabel: '远端-2' })
		const finals5 = events.filter((e) => e.type === 'final')
		assert.equal(finals5.length, 5)
		assert.equal(finals5[4]?.text, '后面留着尾巴')
		assert.equal(finals5[4]?.speakerLabel, '我')
		assert.equal(countAudioStreamEnds(), 0)

		// Late duplicate final echo of an earlier long graduated paragraph is suppressed completely
		ctrlWs.pushServerTranscription(
			'final',
			'We should focus on system reliability first, and verify every regional failover path carefully. Then we can measure real customer impact across all tenants.',
		)
		assert.equal(events.filter((e) => e.type === 'final').length, 5)

		// Tiny unfinished 1-word fragment on forceSplit is NOT emitted as a stray turn
		const prevCount = events.filter((e) => e.type === 'final').length
		ctrlWs.pushServerTranscription('interim', 'But')
		session.forceSplit?.({ reason: 'speaker_change', nextSpeakerLabel: '远端-3' })
		assert.equal(events.filter((e) => e.type === 'final').length, prevCount)

		// Explicit close sends audioStreamEnd once and flushes remaining hypothesis under new speaker
		await session.close()
		const afterCloseFinals = events.filter((e) => e.type === 'final')
		assert.equal(afterCloseFinals.length, 6)
		assert.equal(afterCloseFinals[5]?.text, 'But')
		assert.equal(afterCloseFinals[5]?.speakerLabel, '远端-3')
		assert.equal(countAudioStreamEnds(), 1)
	})

	it('streams MAI-Transcribe-2 via Larky Gateway api-key, supports forceSplit, and calibrates via MAI-Transcribe-2.5', async () => {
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
				events.some((e) => e.type === 'interim' && e.text === 'Hello MAI!'),
				true,
			)

			// Identical repeated intermediate does not emit redundant interim flicker
			const countBeforeRepeat = events.length
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.intermediate',
						intermediate: 'Hello MAI!',
					}),
				),
			)
			assert.equal(events.length, countBeforeRepeat)

			// Punctuation-only delta does not wipe an active unconfirmed hypothesis tail
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.delta',
						delta: ',',
					}),
				),
			)
			const afterPunct = events[events.length - 1]
			assert.equal(afterPunct?.type, 'interim')
			assert.ok(afterPunct?.hypothesisText?.includes('MAI!'))

			// Intermediate absorbed by committed clears stale hypothesis cleanly
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.intermediate',
						intermediate: 'Hello,',
					}),
				),
			)
			assert.equal(events[events.length - 1]?.hypothesisText, '')

			// Speaker switch forceSplit graduates confirmed text under old speaker and switches label
			session.forceSplit?.({ reason: 'speaker_change', nextSpeakerLabel: '远端-2' })
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.delta',
						delta: '新发言人发言',
					}),
				),
			)
			assert.equal(
				events.some(
					(e) => e.type === 'interim' && e.speakerLabel === '远端-2' && e.text.includes('新发言人'),
				),
				true,
			)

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

			// Completed event without transcript falls back to buffered text
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'conversation.item.input_audio_transcription.completed',
					}),
				),
			)

			session.commit()
			await new Promise((r) => setTimeout(r, 40))
			await session.close()
			assert.equal(
				events.some((e) => e.type === 'final'),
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
			assert.deepEqual(capturedBatchDefs[0]?.enhancedMode, { enabled: true })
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

	it('flushes buffered speech and notifies onClose on Gemini goAway and unexpected WS closes (Gemini & MAI)', async () => {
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

		// 1. Gemini goAway flushes buffered partial under overridden speaker and fires onClose(goAway)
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
		const s1 = await gem1.createStreamSession({
			track: 'remote',
			onEvent: (ev) => gemEvents1.push(ev),
			onClose: (info) => gemCloses1.push(info),
		})
		s1.setSpeakerLabel?.('远端-2 (Xiaolin)')
		gemWs1.emit(
			'message',
			Buffer.from(
				JSON.stringify({ serverContent: { inputTranscription: { text: '准备切到新会话' } } }),
			),
		)
		gemWs1.emit('message', Buffer.from(JSON.stringify({ goAway: { timeLeft: '5s' } })))
		await new Promise((r) => setTimeout(r, 25))
		assert.equal(gemEvents1.filter((e) => e.type === 'final')[0]?.text, '准备切到新会话')
		assert.equal(gemEvents1.filter((e) => e.type === 'final')[0]?.speakerLabel, '远端-2 (Xiaolin)')
		assert.equal(gemCloses1.length, 1)
		assert.equal(gemCloses1[0]?.intentional, false)
		assert.equal(gemCloses1[0]?.reason, 'goAway')

		// 2. Gemini unexpected close (1011) flushes remaining text and notifies onClose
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
		assert.equal(gemEvents2.filter((e) => e.type === 'final')[0]?.text, '断线前最后一句话')
		assert.equal(gemCloses2.length, 1)
		assert.equal(gemCloses2[0]?.code, 1011)
		assert.equal(gemCloses2[0]?.intentional, false)

		// 3. Larky MAI unexpected close flushes remaining text and notifies onClose + setSpeakerLabel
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
		const maiSess = await mai.createStreamSession({
			track: 'remote',
			onEvent: (ev) => maiEvents.push(ev),
			onClose: (info) => maiCloses.push(info),
		})
		maiSess.setSpeakerLabel?.('远端-2 (Xiaolin)')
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
		assert.equal(maiEvents.filter((e) => e.type === 'final')[0]?.text, 'MAI 断线前的残留')
		assert.equal(maiEvents.filter((e) => e.type === 'final')[0]?.speakerLabel, '远端-2 (Xiaolin)')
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
})
