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
	dedupeHypothesis,
	endsWithSentenceBoundary,
	GeminiSttProvider,
	groupKiwyWords,
	groupWordAnnotations,
	isValidLarkyGatewayUrl,
	joinTranscriptSegment,
	KiwyBatchSttProvider,
	LarkyMaiSttProvider,
	MagpieLlmProvider,
	MockLlmProvider,
	MockSttProvider,
	normalizeCjkSpacing,
	normalizeGeminiModelName,
	parseDurationToMs,
	SilenceSegmenter,
	type SttTranscriptEvent,
	splitAtClauseBoundary,
	splitAtSentenceBoundary,
	stripGraduatedPrefix,
	supportsMaiRealtimePrompt,
	trimConsumedHypothesis,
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

	class ControlledGeminiWs extends EventEmitter {
		readyState = 1
		sent: Array<Record<string, unknown>> = []
		send(raw: string) {
			const parsed = JSON.parse(raw) as Record<string, unknown>
			this.sent.push(parsed)
			if (parsed.setup) {
				setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))))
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

	it('graduates paragraphs non-disruptively via Fish ATD turn signals, settled periods, and backstops', async () => {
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

		// 2. Full live stream flow with ATD acoustic turn gating + period/silence/cap backstops
		let ctrlWs!: ControlledGeminiWs
		const events: SttTranscriptEvent[] = []
		const gemini = new GeminiSttProvider({
			apiKey: 'test-key',
			sentenceSettleMs: 300,
			sentenceRecentGraceMs: 100,
			minParagraphChars: 35,
			hardParagraphChars: 140,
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

		// Short sentence below minParagraphChars stays buffered while speaker continues
		session.pushPcm('mic', speech, 100)
		session.notifyTurnSignal?.({ type: 'turn_start', atMs: 100 })
		ctrlWs.pushServerTranscription('final', '好的。')
		session.pushPcm('mic', speech, 400)
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Period arrives with enough length (>= 35 weighted units): ATD active speaking HOLDS premature period split!
		ctrlWs.pushServerTranscription('final', '先说明一下今天评审的核心架构背景。下一句刚开头')
		session.pushPcm('mic', speech, 500)
		session.pushPcm('mic', speech, 600)
		session.pushPcm('mic', speech, 700)
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Speaker resumes then finishes with turn_end -> graduates accumulated speech cleanly
		session.notifyTurnSignal?.({ type: 'eager', atMs: 750 })
		session.notifyTurnSignal?.({ type: 'resumed', atMs: 780 })
		session.notifyTurnSignal?.({ type: 'backchannel', atMs: 790 })
		assert.equal(events.filter((e) => e.type === 'final').length, 0)
		session.pushPcm('mic', speech, 800)
		ctrlWs.pushServerTranscription('final', '因为缓存层过期触发了全区重试。')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 900, pEot: 0.92 })
		const finals1 = events.filter((e) => e.type === 'final')
		assert.equal(finals1.length, 1)
		assert.equal(
			finals1[0]?.text,
			'好的。先说明一下今天评审的核心架构背景。下一句刚开头因为缓存层过期触发了全区重试。',
		)
		assert.equal(countAudioStreamEnds(), 0)

		// Eager still holds while ATD speaking is active; turn_end without trailing period holds to drain, then graduates
		session.pushPcm('mic', speech, 910)
		session.notifyTurnSignal?.({ type: 'turn_start', atMs: 910 })
		ctrlWs.pushServerTranscription(
			'final',
			'第二部分我们快速对齐一下灰度上线窗口以及回滚策略的具体负责人。尾巴',
		)
		session.pushPcm('mic', speech, 1250)
		session.notifyTurnSignal?.({ type: 'eager', atMs: 1260 })
		assert.equal(events.filter((e) => e.type === 'final').length, 1)
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 1270 })
		assert.equal(events.filter((e) => e.type === 'final').length, 1)
		session.pushPcm('mic', silence, 1800)
		assert.equal(events.filter((e) => e.type === 'final').length, 2)

		// Backstop 1: offline fallback / long pause (>= 400ms silence) graduates unpunctuated speech cleanly
		session.pushPcm('mic', speech, 1900)
		ctrlWs.pushServerTranscription('final', '接下来看改进措施')
		session.pushPcm('mic', silence, 2000)
		session.pushPcm('mic', silence, 2100)
		session.pushPcm('mic', silence, 2200)
		assert.equal(events.filter((e) => e.type === 'final').length, 2)
		session.pushPcm('mic', silence, 2300)
		const finals2 = events.filter((e) => e.type === 'final')
		assert.equal(finals2.length, 3)
		assert.equal(finals2[2]?.text, '接下来看改进措施')
		ctrlWs.pushServerTranscription('final', '看改进措施')
		assert.equal(events.filter((e) => e.type === 'final').length, 3)
		assert.equal(countAudioStreamEnds(), 0)

		// Backstop 2: hardParagraphChars cap (140) graduates settled cumulative interim immediately
		session.pushPcm('mic', speech, 2400)
		ctrlWs.pushServerTranscription(
			'interim',
			'We should focus on system reliability first and verify every regional failover path carefully. Then we can measure real customer impact across all tenants. Next we will review',
		)
		const finals3 = events.filter((e) => e.type === 'final')
		assert.equal(finals3.length, 4)
		assert.equal(
			finals3[3]?.text,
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
		for (let t = 2500; t <= 3400; t += 100) {
			session.pushPcm('mic', speech, t)
			if (t === 2500) {
				ctrlWs.pushServerTranscription('final', '，这是一段没有句号的超长连续口述，后面留着尾巴')
			}
		}
		const finals4 = events.filter((e) => e.type === 'final')
		assert.equal(finals4.length, 5)
		assert.equal(finals4[4]?.text, 'Next we will review rollout，这是一段没有句号的超长连续口述，')
		assert.equal(countAudioStreamEnds(), 0)

		// Speaker change forceSplit drains briefly then graduates stabilized text under old speaker and keeps new hypothesis under new speaker
		ctrlWs.pushServerTranscription('interim', '新发言人的开场')
		session.forceSplit?.({ reason: 'speaker_change', atMs: 3400, nextSpeakerLabel: '远端-2' })
		session.pushPcm('mic', silence, 4400)
		const finals5 = events.filter((e) => e.type === 'final')
		assert.equal(finals5.length, 6)
		assert.equal(finals5[5]?.text, '后面留着尾巴')
		assert.equal(finals5[5]?.speakerLabel, '我')
		assert.equal(countAudioStreamEnds(), 0)

		// Late duplicate final echo of an earlier long graduated paragraph is suppressed completely
		ctrlWs.pushServerTranscription(
			'final',
			'We should focus on system reliability first, and verify every regional failover path carefully. Then we can measure real customer impact across all tenants.',
		)
		assert.equal(events.filter((e) => e.type === 'final').length, 6)

		// Tiny unfinished 1-word fragment on forceSplit is NOT emitted as a stray turn even after drain
		const prevCount = events.filter((e) => e.type === 'final').length
		ctrlWs.pushServerTranscription('interim', 'But')
		session.forceSplit?.({ reason: 'speaker_change', atMs: 4500, nextSpeakerLabel: '远端-3' })
		session.pushPcm('mic', silence, 5500)
		assert.equal(events.filter((e) => e.type === 'final').length, prevCount)

		// Explicit close sends audioStreamEnd once and flushes remaining hypothesis under new speaker
		await session.close()
		const afterCloseFinals = events.filter((e) => e.type === 'final')
		assert.equal(afterCloseFinals.length, 7)
		assert.equal(afterCloseFinals[6]?.text, 'But')
		assert.equal(afterCloseFinals[6]?.speakerLabel, '远端-3')
		assert.equal(countAudioStreamEnds(), 1)
	})

	it('defers ATD turn_end and Nemotron speaker_change cuts until STT drains and aligns timestamps by lag', async () => {
		const events: SttTranscriptEvent[] = []
		let ctrlWs!: ControlledGeminiWs
		const gemini = new GeminiSttProvider({
			apiKey: 'gm_test_key',
			sentenceSettleMs: 120,
			sentenceRecentGraceMs: 40,
			minParagraphChars: 20,
			hardParagraphChars: 240,
			longPauseMs: 5000,
			maxParagraphMs: 30_000,
			flushGraceMs: 25,
			drainMinMs: 200,
			drainMaxMs: 1400,
			drainQuietMs: 350,
			initialSttLagMs: 600,
			createWebSocket: () => {
				const ws = new ControlledGeminiWs()
				ctrlWs = ws
				setImmediate(() => ws.emit('open'))
				return ws as unknown as WebSocket
			},
		})
		const session = await gemini.createStreamSession({
			track: 'remote',
			onEvent: (ev) => events.push(ev),
		})
		session.setSpeakerLabel?.('远端-1')
		const speech = new Int16Array(1600).fill(1500)
		const silence = new Int16Array(1600).fill(0)

		// 1. ATD turn_end mid-sentence holds instead of chopping, then delayed period completes the sentence
		session.pushPcm('remote', speech, 100)
		session.notifyTurnSignal?.({ type: 'turn_start', atMs: 100 })
		session.pushPcm('remote', speech, 1000)
		ctrlWs.pushServerTranscription('final', '这个接口')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 1000 })
		assert.equal(events.filter((e) => e.type === 'final').length, 0)
		session.pushPcm('remote', silence, 1250)
		ctrlWs.pushServerTranscription('final', '明天上线。')
		const finalsAfterDrain = events.filter((e) => e.type === 'final')
		assert.equal(finalsAfterDrain.length, 1)
		assert.equal(finalsAfterDrain[0]?.text, '这个接口明天上线。')
		assert.ok((finalsAfterDrain[0]?.endMs ?? 9999) <= 1000)

		// 2. False ATD turn_end + resumed cancels pending cut cleanly without splitting mid-sentence
		session.pushPcm('remote', speech, 1500)
		session.notifyTurnSignal?.({ type: 'turn_start', atMs: 1500 })
		ctrlWs.pushServerTranscription('final', '我们先把')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 1800 })
		assert.equal(events.filter((e) => e.type === 'final').length, 1)
		session.notifyTurnSignal?.({ type: 'resumed', atMs: 2100 })
		assert.equal(events.filter((e) => e.type === 'final').length, 1)
		ctrlWs.pushServerTranscription('final', '监控补齐。')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 2400 })
		assert.equal(events.filter((e) => e.type === 'final').length, 2)
		assert.equal(events.filter((e) => e.type === 'final')[1]?.text, '我们先把监控补齐。')

		// 3. Deferred speaker_change splits two-speaker buffer at lag-aligned sentence boundary
		session.pushPcm('remote', speech, 3000)
		ctrlWs.pushServerTranscription('final', '第一人先看指标。')
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 3200,
			fromSpeakerLabel: '远端-1',
			nextSpeakerLabel: '远端-2',
		})
		// While draining, late speaker label overwrite is ignored and first sentence is still held
		session.setSpeakerLabel?.('远端-2')
		assert.equal(events.filter((e) => e.type === 'final').length, 2)
		session.pushPcm('remote', speech, 3950)
		ctrlWs.pushServerTranscription('final', '第二人来接管。')
		assert.equal(events.filter((e) => e.type === 'final').length, 3)
		const turnA = events.filter((e) => e.type === 'final')[2]
		assert.equal(turnA?.text, '第一人先看指标。')
		assert.equal(turnA?.speakerLabel, '远端-1')
		assert.ok((turnA?.endMs ?? 9999) <= 3200)
		// Remaining sentence B stays in live buffer under 远端-2 until turn_end
		const interimB = [...events].reverse().find((e) => e.type === 'interim')
		assert.equal(interimB?.speakerLabel, '远端-2')
		assert.equal(interimB?.text, '第二人来接管。')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 4200 })
		const turnB = events.filter((e) => e.type === 'final')[3]
		assert.equal(turnB?.text, '第二人来接管。')
		assert.equal(turnB?.speakerLabel, '远端-2')
		assert.ok((turnB?.startMs ?? 0) >= 3200)

		// 4. ATD turn_end + Nemotron speaker_change within 1.5s merge into a single cut
		session.pushPcm('remote', speech, 5000)
		ctrlWs.pushServerTranscription('final', '合并边界验证。')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 5000 })
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 5150,
			fromSpeakerLabel: '远端-2',
			nextSpeakerLabel: '远端-3',
		})
		session.pushPcm('remote', silence, 5800)
		assert.equal(events.filter((e) => e.type === 'final').length, 5)
		assert.equal(events.filter((e) => e.type === 'final')[4]?.speakerLabel, '远端-2')

		// 5. Slow STT lag updates calibrated timestamps closer to speech onset than arrival clock
		session.pushPcm('remote', speech, 6000)
		session.pushPcm('remote', speech, 7200)
		ctrlWs.pushServerTranscription('final', '滞后校准验证。')
		session.pushPcm('remote', silence, 7300)
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 7400 })
		const laggedTurn = events.filter((e) => e.type === 'final')[5]
		assert.equal(laggedTurn?.text, '滞后校准验证。')
		assert.ok((laggedTurn?.startMs ?? 9999) < 6200)

		// 6. Empty buffer speaker_change & multi-sentence interior boundary pick & rapid A->B->C switch
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 7500,
			fromSpeakerLabel: '远端-3',
			nextSpeakerLabel: '远端-4',
		})
		session.pushPcm('remote', silence, 8500)
		session.pushPcm('remote', speech, 9000)
		session.notifyTurnSignal?.({ type: 'turn_start', atMs: 9000 })
		ctrlWs.pushServerTranscription('final', '第三人首句。第三人第二句？')
		session.pushPcm('remote', speech, 10500)
		ctrlWs.pushServerTranscription('final', '第四人抢话。”')
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 9600,
			fromSpeakerLabel: '远端-4',
			nextSpeakerLabel: '远端-5',
		})
		// Rapid switch before silence drain completes preserves 远端-5 attribution cleanly
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 10600,
			fromSpeakerLabel: '远端-5',
			nextSpeakerLabel: '远端-6',
		})
		session.pushPcm('remote', silence, 11800)
		const turn4 = events.filter((e) => e.type === 'final')[6]
		assert.equal(turn4?.text, '第三人首句。第三人第二句？')
		assert.equal(turn4?.speakerLabel, '远端-4')
		const turn5 = events.filter((e) => e.type === 'final')[7]
		assert.equal(turn5?.text, '第四人抢话。”')
		assert.equal(turn5?.speakerLabel, '远端-5')

		// 7. Timed-out turn_end during active speech cancels false cut when unpunctuated; speaker_change committed_only flush
		session.pushPcm('remote', speech, 12000)
		session.notifyTurnSignal?.({ type: 'turn_start', atMs: 12000 })
		ctrlWs.pushServerTranscription('final', '未完待续的话没有标点')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 12100 })
		session.pushPcm('remote', speech, 13700)
		// Still active after drainMaxMs -> only committedText flushes on later speaker_change committed_only
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 13700,
			fromSpeakerLabel: '远端-6',
			nextSpeakerLabel: '远端-7',
		})
		session.pushPcm('remote', silence, 15000)
		const turn6 = events.filter((e) => e.type === 'final')[8]
		assert.equal(turn6?.text, '未完待续的话没有标点')
		assert.equal(turn6?.speakerLabel, '远端-6')

		await session.close()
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

			// Speaker switch forceSplit drains confirmed text under old speaker and switches label
			session.forceSplit?.({ reason: 'speaker_change', atMs: 100, nextSpeakerLabel: '远端-2' })
			session.pushPcm('remote', new Int16Array(1600).fill(0), 1100)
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

	it('prevents mid-word dedupe corruption, spurious MAI commits, noisy ATD cuts, and speaker-cut sentence theft', async () => {
		// 1. Word-boundary & single-CJK dedupe guards (fixes "makes ense" / "grab ag" / "a pple")
		assert.equal(dedupeHypothesis('makes', 'sense'), 'sense')
		assert.equal(dedupeHypothesis('a', 'apple'), 'apple')
		assert.equal(
			joinTranscriptSegment('the shell makes', 'sense because'),
			'the shell makes sense because',
		)
		assert.equal(joinTranscriptSegment('a grab', 'bag of tricks'), 'a grab bag of tricks')
		assert.equal(joinTranscriptSegment('foo bar', 'bar baz'), 'foo bar baz')
		assert.equal(joinTranscriptSegment('我觉得', '得看看细节'), '我觉得得看看细节')
		assert.equal(joinTranscriptSegment('我觉得不错', '得不错啊'), '我觉得不错啊')

		// 2. Single-word token is never eaten by a prior turn ending with the same word
		assert.equal(stripGraduatedPrefix('we really liked it.', 'It', 5), 'It')
		assert.equal(stripGraduatedPrefix('we really liked it.', 'liked it.', 5), '')

		// 3. MAI live session: no mid-session commit, spontaneous completed merges, ATD noise ignored,
		//    and speaker_change aligns to terminal period without stealing speaker A's last sentence.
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
			sentenceSettleMs: 300,
			sentenceRecentGraceMs: 250,
			minParagraphChars: 20,
			hardParagraphChars: 900,
			maxParagraphMs: 60_000,
			drainMinMs: 250,
			drainMaxMs: 1200,
			drainQuietMs: 400,
			initialSttLagMs: 400,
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
		const emitDelta = (delta: string) => {
			activeWs.emit(
				'message',
				Buffer.from(
					JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', delta }),
				),
			)
		}

		// Continuous speech with ATD third_party must NOT chop at sentenceSettleMs
		session.pushPcm('remote', speech, 100)
		session.notifyTurnSignal?.({ type: 'third_party', atMs: 100, pEot: 0.01, pSpeak: 0.9 })
		emitDelta('First sentence finishes cleanly here.')
		for (let t = 200; t <= 900; t += 100) {
			session.pushPcm('remote', speech, t)
		}
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Low-confidence ATD turn_end (pEot < 0.55) is ignored
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 950, pEot: 0.0028, pSpeak: 0.8 })
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// High-confidence turn_end without trailing period, canceled by resumed -> stays buffered
		emitDelta(' Continuing the thought without ending yet')
		session.notifyTurnSignal?.({ type: 'turn_end', atMs: 1000, pEot: 0.85, pSpeak: 0.1 })
		session.notifyTurnSignal?.({ type: 'resumed', atMs: 1100, pEot: 0.1, pSpeak: 0.9 })
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Spontaneous server completed event during live speech merges into buffer instead of emitting a shard
		activeWs.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					type: 'conversation.item.input_audio_transcription.completed',
					transcript: 'and adding a clause',
				}),
			),
		)
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Speaker change cut arrives slightly before the terminal period finishes arriving:
		// must hold past caughtUp while deltas are still streaming, then align cleanly to terminal idx === cleaned.length!
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 1200,
			fromSpeakerLabel: '远端-1',
			nextSpeakerLabel: '远端-2',
		})
		// Mid-sentence delta arrives at t=1450 -> keeps quietMs < drainQuietMs while advancing past lagTargetMs (400ms)
		session.pushPcm('remote', speech, 1450)
		emitDelta(' still speaking')
		session.pushPcm('remote', speech, 1650)
		assert.equal(events.filter((e) => e.type === 'final').length, 0)

		// Terminal period arrives -> immediately graduates ENTIRE speaker A turn cleanly!
		emitDelta(' right before handoff.')
		const finalsAfterSplit = events.filter((e) => e.type === 'final')
		assert.equal(finalsAfterSplit.length, 1)
		assert.equal(finalsAfterSplit[0]?.speakerLabel, '远端-1')
		assert.match(finalsAfterSplit[0]?.text ?? '', /right before handoff\.$/)

		// Speaker B speaks, then rapid back-to-back forceSplit flushes pending speaker_change cleanly
		session.pushPcm('remote', speech, 1800)
		emitDelta('Speaker B replies clearly.')
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 1900,
			fromSpeakerLabel: '远端-2',
			nextSpeakerLabel: '远端-1',
		})
		session.forceSplit?.({
			reason: 'speaker_change',
			atMs: 1950,
			fromSpeakerLabel: '远端-1',
			nextSpeakerLabel: '远端-2',
		})
		const finalsAfterSecondSplit = events.filter((e) => e.type === 'final')
		assert.equal(finalsAfterSecondSplit.length, 2)
		assert.equal(finalsAfterSecondSplit[1]?.speakerLabel, '远端-2')
		assert.equal(finalsAfterSecondSplit[1]?.text, 'Speaker B replies clearly.')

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
})
