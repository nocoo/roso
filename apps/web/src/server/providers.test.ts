import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MockLlmProvider, MockSttProvider, type SttTranscriptEvent } from './providers.ts'

describe('Mock providers', () => {
	it('emits track-scoped transcript events and deterministic LLM text', async () => {
		const stt = new MockSttProvider()
		assert.equal(stt.capabilities.supportsStreaming, true)
		assert.equal(stt.capabilities.supportsDiarization, true)

		const events: SttTranscriptEvent[] = []
		const session = await stt.createStreamSession({
			onEvent: (ev) => events.push(ev),
		})
		session.pushPcm('mic', new Int16Array([1, 2]), 100)
		session.pushPcm('remote', new Int16Array([3, 4]), 600)
		await session.close()

		assert.equal(events.length, 2)
		assert.equal(events[0]?.speakerLabel, 'Me')
		assert.equal(events[1]?.speakerLabel, 'Remote-1')

		const llm = new MockLlmProvider()
		const reply = await llm.generateText({
			systemPrompt: 'sys',
			userPrompt: 'summarize meeting',
			modelProfile: 'summarizer',
		})
		assert.match(reply, /\[mock:summarizer\] summarize meeting/)
	})
})
