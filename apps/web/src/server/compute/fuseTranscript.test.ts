import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TranscriptTurn } from '../../shared/types.ts'
import type { LlmProvider } from '../providers.ts'
import {
	buildDeterministicFallbackTurns,
	fuseTranscriptCandidates,
	parseFusedTurnsFromLlm,
} from './fuseTranscript.ts'

describe('fuseTranscript stateless compute', () => {
	const baseTurns: TranscriptTurn[] = [
		{
			id: 'b-1',
			at: '00:00',
			track: 'remote',
			speaker: 'Alice',
			text: 'Original garbled live turn',
			startMs: 0,
			endMs: 2000,
			final: true,
		},
	]

	const candidates = [
		{
			engine: 'kiwy' as const,
			phrases: [
				{
					speaker: 1,
					locale: 'en-US',
					startMs: 50,
					endMs: 1950,
					durationMs: 1900,
					text: 'Clean Kiwy secondary transcription with full domain accuracy.',
					timed: true,
				},
			],
		},
		{
			engine: 'mai' as const,
			phrases: [
				{
					speaker: 1,
					locale: 'en-US',
					startMs: 80,
					endMs: 1900,
					durationMs: 1820,
					text: 'Clean MAI secondary transcription with full accuracy.',
					timed: true,
				},
			],
		},
	]

	it('fuses multiple candidates via LLM JSON response and preserves speaker attribution', async () => {
		const stubLlm: LlmProvider = {
			id: 'stub-llm',
			modelName: 'stub-model',
			async generateText(opts) {
				opts.onUsage?.({
					inputTokens: 120,
					outputTokens: 32,
					cachedTokens: 0,
					httpRequests: 1,
					estimated: false,
				})
				return '```json\n{"turns":[{"startMs":50,"endMs":1950,"text":"Clean fused secondary transcription with full domain accuracy."}]}\n```'
			},
			async generateWithTools() {
				return { text: '', toolCalls: [] }
			},
		}

		const result = await fuseTranscriptCandidates({
			llmProvider: stubLlm,
			meetingTitle: 'Design Review',
			track: 'remote',
			candidates,
			baseTurns,
			hotwords: ['Rosō', 'Kiwy'],
		})
		assert.equal(result.fallbackUsed, false)
		assert.equal(result.turns.length, 1)
		assert.equal(result.turns[0]?.speaker, 'Alice')
		assert.equal(
			result.turns[0]?.text,
			'Clean fused secondary transcription with full domain accuracy.',
		)
		assert.equal(result.inputTokens, 120)
	})

	it('falls back deterministically when LLM returns invalid JSON, collapsed text, or throws', async () => {
		const collapsed = parseFusedTurnsFromLlm(
			JSON.stringify({ turns: [{ startMs: 0, endMs: 100, text: 'Ok' }] }),
			'remote',
			baseTurns,
			candidates,
		)
		assert.equal(collapsed, null)
		assert.equal(parseFusedTurnsFromLlm('not json', 'remote', baseTurns, candidates), null)
		assert.equal(
			parseFusedTurnsFromLlm(
				JSON.stringify({ turns: [{ startMs: 500, endMs: 100, text: 'Bad window' }] }),
				'remote',
				baseTurns,
				candidates,
			),
			null,
		)

		const failingLlm: LlmProvider = {
			id: 'fail-llm',
			async generateText() {
				throw new Error('Upstream 503')
			},
			async generateWithTools() {
				return { text: '', toolCalls: [] }
			},
		}
		const fallbackRes = await fuseTranscriptCandidates({
			llmProvider: failingLlm,
			meetingTitle: 'Design Review',
			track: 'remote',
			candidates,
			baseTurns,
		})
		assert.equal(fallbackRes.fallbackUsed, true)
		assert.equal(fallbackRes.turns[0]?.speaker, 'Alice')
		assert.match(fallbackRes.turns[0]?.text ?? '', /Clean Kiwy/)

		// Empty candidates fall back to existing base track turns
		const emptyFallback = buildDeterministicFallbackTurns('remote', [], baseTurns)
		assert.equal(emptyFallback.length, 1)
		assert.equal(emptyFallback[0]?.id, 'b-1')
	})

	it('propagates abort signal cleanly', async () => {
		const ac = new AbortController()
		ac.abort()
		const stubLlm: LlmProvider = {
			id: 'stub-llm',
			async generateText() {
				return '{}'
			},
			async generateWithTools() {
				return { text: '', toolCalls: [] }
			},
		}
		await assert.rejects(
			() =>
				fuseTranscriptCandidates({
					llmProvider: stubLlm,
					meetingTitle: 'Aborted',
					track: 'mic',
					candidates,
					baseTurns: [],
					signal: ac.signal,
				}),
			/aborted/i,
		)
	})
})
