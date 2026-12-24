import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	type Decision2SentenceCandidate,
	encodeWavToM4a24k,
	GeminiDecision2Client,
	selectCandidateBoundaryIndices,
} from './decision2Client.ts'

describe('decision2Client', () => {
	it('prioritizes speaker transitions and pauses when capping boundary candidates', () => {
		const sentences: Decision2SentenceCandidate[] = [
			{ index: 0, text: 'First sentence.', startSec: 0, endSec: 2, maiSpeaker: 1 },
			{ index: 1, text: 'Second sentence.', startSec: 2.1, endSec: 4, maiSpeaker: 1 },
			{ index: 2, text: 'Speaker two replies.', startSec: 4.1, endSec: 6, maiSpeaker: 2 },
			{ index: 3, text: 'After a long pause.', startSec: 7.4, endSec: 9, maiSpeaker: 2 },
			{ index: 4, text: 'Another clause.', startSec: 9.1, endSec: 11, maiSpeaker: 2 },
			{ index: 5, text: 'Back to speaker one.', startSec: 11.2, endSec: 13, maiSpeaker: 1 },
			{ index: 6, text: 'Closing thought.', startSec: 13.3, endSec: 15, maiSpeaker: 1 },
			{ index: 7, text: 'Extra line.', startSec: 15.4, endSec: 17, maiSpeaker: 1 },
		]
		assert.deepEqual(selectCandidateBoundaryIndices([], 6), [])
		assert.deepEqual(selectCandidateBoundaryIndices(sentences.slice(0, 3), 6), [0, 1])

		const picked = selectCandidateBoundaryIndices(sentences, 3)
		assert.equal(picked.length, 3)
		// Must include speaker transitions (idx 1 -> 2 and idx 4 -> 5) and pause (idx 2 -> 3)
		assert.ok(picked.includes(1))
		assert.ok(picked.includes(4))
		assert.ok(picked.includes(2))
	})

	it('sends multimodal audio + text questions and parses calibrated Decision 2 verdicts', async () => {
		let capturedUrl = ''
		let capturedKey = ''
		let capturedBody: Record<string, unknown> = {}

		const mockFetch = (async (url: string | URL, init?: RequestInit) => {
			capturedUrl = String(url)
			capturedKey = (init?.headers as Record<string, string>)['x-goog-api-key'] ?? ''
			capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
			return new Response(
				JSON.stringify({
					usage: { total_input_tokens: 1420 },
					answers: {
						same_spk: { type: 'noul', noul: 0.94, confidence: 0.94 },
						merge_prev: { type: 'noul', noul: 0.91, confidence: 0.91 },
						has_speaker_switch: { type: 'noul', noul: 0.88, confidence: 0.88 },
						tail_complete: { type: 'noul', noul: 0.12, confidence: 0.88 },
						disfluency: { type: 'score', score: 1.82, confidence: 0.65 },
						homophone_err: { type: 'noul', noul: 0.08, confidence: 0.92 },
						is_noise_only: { type: 'noul', noul: 0.01, confidence: 0.99 },
						B0: {
							type: 'choice',
							choice: 'spk',
							probabilities: { stay: 0.04, para: 0.05, spk: 0.91 },
						},
					},
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			)
		}) as unknown as typeof fetch

		const client = new GeminiDecision2Client({
			apiKey: 'test-gemini-key',
			fetchImpl: mockFetch,
			encodeAudio: async (buf) => ({ buffer: buf, mimeType: 'audio/mp4' }),
		})

		const verdict = await client.evaluateWindow({
			track: 'remote',
			currentAudioWav: Buffer.alloc(1200, 1),
			prevTailAudioWav: Buffer.alloc(400, 2),
			prevTailText: 'I remember when I first set up OpenClaw',
			prevTurnChars: 39,
			prevTurnDurationSec: 4.5,
			prevTurnOpen: true,
			prevSpeakerLabel: 'Jacob Andreou',
			sentences: [
				{ index: 0, text: 'at home back in January.', startSec: 0, endSec: 2.2, maiSpeaker: 1 },
				{
					index: 1,
					text: 'This episode is brought to you by Exa.',
					startSec: 2.5,
					endSec: 5.5,
					maiSpeaker: 2,
				},
			],
			glossary: ['OpenClaw', 'Exa', 'Jacob Andreou'],
		})

		assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/decisions')
		assert.equal(capturedKey, 'test-gemini-key')
		assert.equal(capturedBody.model, 'gemini-decision-2')
		const qMap = capturedBody.questions as Record<string, Record<string, unknown>>
		assert.ok(
			qMap.B0?.criteria && !qMap.B0?.options,
			'ChoiceQuestion MUST use criteria, not options',
		)
		const inputParts = capturedBody.input as Array<Record<string, unknown>>
		assert.equal(inputParts.filter((p) => p.type === 'audio').length, 2)
		assert.equal(verdict.sameSpeakerAsPrev, 0.94)
		assert.equal(verdict.mergePrev, 0.91)
		assert.equal(verdict.hasSpeakerSwitch, 0.88)
		assert.equal(verdict.tailComplete, 0.12)
		assert.equal(verdict.disfluencyScore, 1.82)
		assert.equal(verdict.homophoneErr, 0.08)
		assert.equal(verdict.isNoiseOnly, 0.01)
		assert.equal(verdict.inputTokens, 1420)
		assert.equal(verdict.boundaries.length, 1)
		assert.equal(verdict.boundaries[0]!.afterSentenceIdx, 0)
		assert.equal(verdict.boundaries[0]!.choice, 'spk')
		assert.equal(verdict.boundaries[0]!.probabilities.spk, 0.91)
	})

	it('throws on missing key or HTTP error and safely falls back on tiny WAV in encodeWavToM4a24k', async () => {
		const tiny = await encodeWavToM4a24k(Buffer.alloc(128))
		assert.equal(tiny.mimeType, 'audio/wav')

		const noKeyClient = new GeminiDecision2Client({ apiKey: '' })
		await assert.rejects(
			() =>
				noKeyClient.evaluateWindow({
					track: 'remote',
					currentAudioWav: Buffer.alloc(64),
					sentences: [],
				}),
			/API key is required/,
		)

		const errClient = new GeminiDecision2Client({
			apiKey: 'k',
			encodeAudio: async (buf) => ({ buffer: buf, mimeType: 'audio/wav' }),
			fetchImpl: (async () =>
				new Response('rate limit', { status: 429 })) as unknown as typeof fetch,
		})
		await assert.rejects(
			() =>
				errClient.evaluateWindow({
					track: 'remote',
					currentAudioWav: Buffer.alloc(64),
					sentences: [{ index: 0, text: 'Hello.', startSec: 0, endSec: 1, maiSpeaker: 1 }],
				}),
			/HTTP 429/,
		)
	})
})
