import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	applyLiteralSafetyGuard,
	MagpieLiteralCleanupClient,
	shouldRunLiteralCleanup,
} from './literalCleanup.ts'

describe('literalCleanup', () => {
	it('gates cleanup strictly on closed non-noise turns and Decision 2 / fallback signals', () => {
		// Open tail or noise-only never triggers cleanup
		assert.equal(
			shouldRunLiteralCleanup({
				text: 'I remember when I like first set up OpenClaw',
				isOpenTail: true,
				disfluencyScore: 2.5,
			}),
			false,
		)
		assert.equal(
			shouldRunLiteralCleanup({
				text: 'Yeah, uh-huh, okay.',
				isNoiseOnly: 0.91,
				disfluencyScore: 2.2,
			}),
			false,
		)
		// Decision 2 clean turn skips LLM
		assert.equal(
			shouldRunLiteralCleanup({
				text: 'Microsoft Code runs inside isolated tenant cloud sandboxes.',
				disfluencyScore: 0.4,
				homophoneErr: 0.05,
			}),
			false,
		)
		// Decision 2 high disfluency or homophone error triggers cleanup
		assert.equal(
			shouldRunLiteralCleanup({
				text: 'I remember when I like first set up OpenClaw, like, back in January.',
				disfluencyScore: 1.65,
				homophoneErr: 0.05,
			}),
			true,
		)
		assert.equal(
			shouldRunLiteralCleanup({
				text: '我们在product上做了测试。',
				disfluencyScore: 0.8,
				homophoneErr: 0.92,
			}),
			true,
		)
		// Fallback heuristic when Decision 2 is absent
		assert.equal(
			shouldRunLiteralCleanup({
				text: 'I was like, um, trying to set up the server.',
			}),
			true,
		)
		assert.equal(
			shouldRunLiteralCleanup({
				text: 'We shipped the update yesterday morning.',
			}),
			false,
		)
	})

	it('enforces Quill-style safety guard against truncation, expansion, meta-talk, and translation', () => {
		assert.equal(applyLiteralSafetyGuard('Hello world test text here.', '').accepted, false)
		assert.equal(
			applyLiteralSafetyGuard(
				'I remember when I like first set up OpenClaw at home back in January.',
				'Here is the cleaned transcript: I first set up OpenClaw.',
			).accepted,
			false,
		)
		// Truncation > 55% rejected
		assert.equal(
			applyLiteralSafetyGuard(
				'I remember when I first set up OpenClaw at home back in January and it surprised everyone on the team.',
				'I set up OpenClaw.',
			).accepted,
			false,
		)
		// Expansion > 25% rejected
		assert.equal(
			applyLiteralSafetyGuard(
				'I first set up OpenClaw at home in January.',
				'I first set up OpenClaw at home in January and then wrote a long essay about enterprise security architecture and compliance.',
			).accepted,
			false,
		)
		// Unexpected English -> Chinese translation rejected
		assert.equal(
			applyLiteralSafetyGuard(
				'Microsoft Code runs inside a secure tenant sandbox.',
				'微软代码在安全租户沙箱中运行。',
			).accepted,
			false,
		)
		// Legitimate literal disfluency removal accepted
		const ok = applyLiteralSafetyGuard(
			'I remember when I like first set up OpenClaw at home, you know, back in January.',
			'I remember when I first set up OpenClaw at home back in January.',
		)
		assert.equal(ok.accepted, true)
		assert.equal(ok.text, 'I remember when I first set up OpenClaw at home back in January.')
	})

	it('batches multiple turns into one Magpie group/fast call with reasoning_effort=none and guards every item', async () => {
		let capturedBody: Record<string, unknown> = {}
		const client = new MagpieLiteralCleanupClient({
			baseUrl: 'http://127.0.0.1:3425/v1',
			fetchImpl: (async (_url: string | URL, init?: RequestInit) => {
				capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
				return new Response(
					JSON.stringify({
						usage: { prompt_tokens: 210, completion_tokens: 65 },
						choices: [
							{
								message: {
									content: JSON.stringify([
										{
											id: 't-1',
											text: 'I remember when I first set up OpenClaw at home back in January.',
										},
										{
											id: 't-2',
											text: '总结：用户讨论了安全问题。', // Bad translation/summary -> must be rejected by guard!
										},
									]),
								},
							},
						],
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				)
			}) as unknown as typeof fetch,
		})

		const res = await client.cleanTurns({
			items: [
				{
					id: 't-1',
					speaker: 'Jacob Andreou',
					text: 'I remember when I like first set up OpenClaw at home, like, back in January.',
				},
				{
					id: 't-2',
					speaker: 'Claire Vo',
					text: 'We should definitely evaluate enterprise security boundaries before deploying autonomous agents.',
				},
			],
			glossary: ['OpenClaw', 'Exa'],
		})

		assert.equal(capturedBody.model, 'group/fast')
		assert.equal(capturedBody.reasoning_effort, 'none')
		assert.equal(res.items.length, 2)
		assert.equal(res.items[0]!.changed, true)
		assert.equal(
			res.items[0]!.text,
			'I remember when I first set up OpenClaw at home back in January.',
		)
		assert.equal(res.items[1]!.changed, false)
		assert.equal(res.items[1]!.guardRejected, true)
		assert.equal(
			res.items[1]!.text,
			'We should definitely evaluate enterprise security boundaries before deploying autonomous agents.',
		)

		// Empty items short-circuit cleanly, and non-200 HTTP throws cleanly
		const emptyRes = await client.cleanTurns({ items: [] })
		assert.equal(emptyRes.items.length, 0)

		const errClient = new MagpieLiteralCleanupClient({
			baseUrl: 'http://127.0.0.1:3425/v1',
			apiKey: 'secret-token',
			fetchImpl: (async () =>
				new Response('upstream error', { status: 502 })) as unknown as typeof fetch,
		})
		await assert.rejects(
			() =>
				errClient.cleanTurns({
					items: [{ id: 't-1', speaker: 'A', text: 'I was like um testing this.' }],
				}),
			/HTTP 502/,
		)
	})
})
