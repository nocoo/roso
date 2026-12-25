import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BatchPhraseWindow } from '../providers.ts'
import { type DiarSnapshot, TIMELINE_SAMPLE_RATE } from '../timeline.ts'
import {
	extractAuthoritativeSentences,
	planAuthoritativeWindow,
	type PreviousAuthoritativeTurnState,
} from './authoritativeWindowPlanner.ts'
import type { Decision2WindowVerdict } from './decision2Client.ts'

function s(sec: number): number {
	return Math.round(sec * TIMELINE_SAMPLE_RATE)
}

function makeVerdict(overrides: Partial<Decision2WindowVerdict> = {}): Decision2WindowVerdict {
	return {
		sameSpeakerAsPrev: null,
		mergePrev: null,
		hasSpeakerSwitch: 0.02,
		tailComplete: 0.95,
		disfluencyScore: 0.4,
		homophoneErr: 0.04,
		isNoiseOnly: 0.01,
		boundaries: [],
		latencyMs: 480,
		inputTokens: 1350,
		inputBytes: 64000,
		model: 'gemini-decision-2',
		...overrides,
	}
}

describe('authoritativeWindowPlanner', () => {
	it('reconciles overlapping windows without duplicating end-of-meeting phrases and splits speaker boundaries cleanly', () => {
		const phrases: BatchPhraseWindow[] = [
			{
				text: 'I remember when I like first set up OpenClaw at home back in January.',
				offsetMs: 0,
				durationMs: 4200,
				speaker: 1,
				words: [
					{ text: 'I', offsetMs: 0, durationMs: 150 },
					{ text: 'remember', offsetMs: 160, durationMs: 400 },
					{ text: 'when', offsetMs: 570, durationMs: 220 },
					{ text: 'I', offsetMs: 800, durationMs: 120 },
					{ text: 'like', offsetMs: 930, durationMs: 250 },
					{ text: 'first', offsetMs: 1190, durationMs: 300 },
					{ text: 'set', offsetMs: 1500, durationMs: 250 },
					{ text: 'up', offsetMs: 1760, durationMs: 180 },
					{ text: 'OpenClaw', offsetMs: 1950, durationMs: 550 },
					{ text: 'at', offsetMs: 2510, durationMs: 140 },
					{ text: 'home', offsetMs: 2660, durationMs: 300 },
					{ text: 'back', offsetMs: 2970, durationMs: 280 },
					{ text: 'in', offsetMs: 3260, durationMs: 150 },
					{ text: 'January.', offsetMs: 3420, durationMs: 650 },
				],
			},
			{
				text: 'This episode is brought to you by Exa, the web search engine built for AI.',
				offsetMs: 4600,
				durationMs: 4400,
				speaker: 2,
				words: [
					{ text: 'This', offsetMs: 4600, durationMs: 250 },
					{ text: 'episode', offsetMs: 4860, durationMs: 450 },
					{ text: 'is', offsetMs: 5320, durationMs: 150 },
					{ text: 'brought', offsetMs: 5480, durationMs: 350 },
					{ text: 'to', offsetMs: 5840, durationMs: 120 },
					{ text: 'you', offsetMs: 5970, durationMs: 180 },
					{ text: 'by', offsetMs: 6160, durationMs: 150 },
					{ text: 'Exa,', offsetMs: 6320, durationMs: 420 },
					{ text: 'the', offsetMs: 6750, durationMs: 140 },
					{ text: 'web', offsetMs: 6900, durationMs: 260 },
					{ text: 'search', offsetMs: 7170, durationMs: 380 },
					{ text: 'engine', offsetMs: 7560, durationMs: 420 },
					{ text: 'built', offsetMs: 7990, durationMs: 300 },
					{ text: 'for', offsetMs: 8300, durationMs: 200 },
					{ text: 'AI.', offsetMs: 8510, durationMs: 400 },
				],
			},
		]

		const extracted = extractAuthoritativeSentences({
			track: 'remote',
			phrases,
			timingMode: 'exact_word',
			sendLo: s(10),
			sendHi: s(20),
			windowHi: s(20),
			authWatermark: s(10),
			committedSuffix: [],
			heldHead: [],
			isEndFlush: false,
		})
		assert.equal(extracted.sentences.length, 2)
		assert.equal(
			extracted.sentences[0]!.text,
			'I remember when I like first set up OpenClaw at home back in January.',
		)
		assert.equal(
			extracted.sentences[1]!.text,
			'This episode is brought to you by Exa, the web search engine built for AI.',
		)

		const diar: DiarSnapshot = {
			covered: [[s(10), s(20)]],
			activity: [
				[s(10), s(14.5), 'r1'],
				[s(14.5), s(20), 'r2'],
			],
			assignments: [
				['r1', '远端-1'],
				['r2', '远端-2'],
			],
		}

		const plan = planAuthoritativeWindow({
			track: 'remote',
			mode: 'dual',
			sentences: extracted.sentences,
			prevTurn: null,
			verdict: makeVerdict({
				hasSpeakerSwitch: 0.97,
				disfluencyScore: 1.75,
				boundaries: [
					{
						afterSentenceIdx: 0,
						choice: 'spk',
						probabilities: { stay: 0.02, para: 0.02, spk: 0.96 },
					},
				],
			}),
			diarSnapshot: diar,
			diarEnabledForTrack: true,
			isEndFlush: false,
		})

		assert.equal(plan.droppedAsNoise, false)
		assert.equal(plan.newSegments.length, 2)
		assert.equal(plan.newSegments[0]!.voice, '远端-1')
		assert.equal(plan.newSegments[1]!.voice, '远端-2')
		assert.equal(plan.newSegments[0]!.needsCleanup, true)
		assert.equal(plan.newSegments[0]!.isOpen, false)

		// Simulated end-flush trailing 2.5s window re-receiving the exact already-committed tail words -> 0 duplicate sentences!
		const endFlush = extractAuthoritativeSentences({
			track: 'remote',
			phrases: [phrases[1]!],
			timingMode: 'exact_word',
			sendLo: s(10),
			sendHi: s(22),
			windowHi: s(22),
			authWatermark: extracted.nextAuthWatermark,
			committedSuffix: extracted.committedSuffix,
			heldHead: extracted.heldHead,
			isEndFlush: true,
		})
		assert.equal(endFlush.sentences.length, 0)
	})

	it('stitches an open mid-sentence tail across adjacent windows and closes it for literal cleanup', () => {
		const prevTurn: PreviousAuthoritativeTurnState = {
			turnId: 't-prev-1',
			clipKey: 'asr-win-0-6',
			track: 'remote',
			region: 0,
			speaker: '远端-1 (Jacob Andreou)',
			voice: '远端-1',
			text: 'I was mentioning to someone earlier that we',
			startMs: 10_000,
			endMs: 14_000,
			chars: 43,
			durationSec: 4,
			isOpen: true,
			maiSpeaker: 1,
		}

		const extracted = extractAuthoritativeSentences({
			track: 'remote',
			phrases: [
				{
					text: 'built Microsoft Code inside a secure tenant cloud sandbox.',
					offsetMs: 0,
					durationMs: 3600,
					speaker: 1,
				},
				{
					text: 'And what about agent identity and Clippy?',
					offsetMs: 4200,
					durationMs: 2800,
					speaker: 2,
				},
			],
			timingMode: 'estimated_phrase',
			sendLo: s(14),
			sendHi: s(22),
			windowHi: s(22),
			authWatermark: s(14),
			committedSuffix: [],
			heldHead: [],
			isEndFlush: false,
		})

		const plan = planAuthoritativeWindow({
			track: 'remote',
			mode: 'dual',
			sentences: extracted.sentences,
			prevTurn,
			verdict: makeVerdict({
				sameSpeakerAsPrev: 0.93,
				mergePrev: 0.95,
				hasSpeakerSwitch: 0.94,
				tailComplete: 0.96,
				disfluencyScore: 1.6,
				boundaries: [
					{
						afterSentenceIdx: 0,
						choice: 'spk',
						probabilities: { stay: 0.03, para: 0.03, spk: 0.94 },
					},
				],
			}),
			diarSnapshot: {
				covered: [[s(14), s(22)]],
				activity: [
					[s(14), s(17.8), 'r1'],
					[s(18.0), s(21.5), 'r2'],
				],
				assignments: [
					['r1', '远端-1'],
					['r2', '远端-2'],
				],
			},
			diarEnabledForTrack: true,
			isEndFlush: false,
		})

		assert.ok(plan.appendToPrev)
		assert.equal(plan.appendToPrev.turnId, 't-prev-1')
		assert.equal(
			plan.appendToPrev.mergedText,
			'I was mentioning to someone earlier that we built Microsoft Code inside a secure tenant cloud sandbox.',
		)
		assert.equal(plan.appendToPrev.closedPrev, true)
		assert.equal(plan.appendToPrev.needsCleanup, true)
		assert.equal(plan.newSegments.length, 1)
		assert.equal(plan.newSegments[0]!.voice, '远端-2')
		assert.equal(plan.newSegments[0]!.text, 'And what about agent identity and Clippy?')
	})

	it('drops pure backchannel noise and avoids premature same-speaker splits below paragraph threshold', () => {
		const noiseExtracted = extractAuthoritativeSentences({
			track: 'remote',
			phrases: [{ text: '嗯。', offsetMs: 0, durationMs: 400, speaker: 1 }],
			timingMode: 'estimated_phrase',
			sendLo: s(0),
			sendHi: s(2),
			windowHi: s(2),
			authWatermark: s(0),
			committedSuffix: [],
			heldHead: [],
			isEndFlush: false,
		})
		const noisePlan = planAuthoritativeWindow({
			track: 'remote',
			mode: 'dual',
			sentences: noiseExtracted.sentences,
			prevTurn: null,
			verdict: makeVerdict({ isNoiseOnly: 0.93 }),
			diarSnapshot: null,
			diarEnabledForTrack: false,
			isEndFlush: false,
		})
		assert.equal(noisePlan.droppedAsNoise, true)
		assert.equal(noisePlan.newSegments.length, 0)

		// Short same-speaker para verdict (< 120 chars & < 20s) stays merged into one cohesive turn
		const shortMono = extractAuthoritativeSentences({
			track: 'remote',
			phrases: [
				{ text: 'First short sentence.', offsetMs: 0, durationMs: 2000, speaker: 1 },
				{ text: 'Second short sentence.', offsetMs: 2200, durationMs: 2000, speaker: 1 },
			],
			timingMode: 'estimated_phrase',
			sendLo: s(0),
			sendHi: s(6),
			windowHi: s(6),
			authWatermark: s(0),
			committedSuffix: [],
			heldHead: [],
			isEndFlush: true,
		})
		const monoPlan = planAuthoritativeWindow({
			track: 'remote',
			mode: 'dual',
			sentences: shortMono.sentences,
			prevTurn: null,
			verdict: makeVerdict({
				boundaries: [
					{
						afterSentenceIdx: 0,
						choice: 'para',
						probabilities: { stay: 0.2, para: 0.78, spk: 0.02 },
					},
				],
			}),
			diarSnapshot: null,
			diarEnabledForTrack: false,
			isEndFlush: true,
		})
		assert.equal(monoPlan.newSegments.length, 1)
		assert.equal(monoPlan.newSegments[0]!.text, 'First short sentence. Second short sentence.')
	})

	it('deduplicates window-local MAI speaker seams, suppresses mid-monologue backchannels, repairs edge periods, and anchors uncovered Kiwy gaps', () => {
		// 1. Window-local MAI speaker flip (speaker 2 -> speaker 1) MUST still deduplicate seam word "humans"
		const win1 = extractAuthoritativeSentences({
			track: 'remote',
			phrases: [
				{
					text: 'Agents now search the web more than humans.',
					offsetMs: 0,
					durationMs: 3000,
					speaker: 2,
					words: [
						{ text: 'Agents', offsetMs: 0, durationMs: 400 },
						{ text: 'now', offsetMs: 450, durationMs: 250 },
						{ text: 'search', offsetMs: 750, durationMs: 400 },
						{ text: 'the', offsetMs: 1200, durationMs: 200 },
						{ text: 'web', offsetMs: 1450, durationMs: 300 },
						{ text: 'more', offsetMs: 1800, durationMs: 300 },
						{ text: 'than', offsetMs: 2150, durationMs: 250 },
						{ text: 'humans.', offsetMs: 2450, durationMs: 550 },
					],
				},
			],
			timingMode: 'exact_word',
			sendLo: s(44),
			sendHi: s(47.3),
			windowHi: s(47.3),
			authWatermark: s(44),
			committedSuffix: [],
			heldHead: [],
			isEndFlush: false,
		})

		const win2 = extractAuthoritativeSentences({
			track: 'remote',
			phrases: [
				{
					text: 'humans do, but the way they search is outdated.',
					offsetMs: 1200,
					durationMs: 3200,
					speaker: 1, // Local MAI speaker ID reset to 1!
					words: [
						{ text: 'humans', offsetMs: 1200, durationMs: 450 },
						{ text: 'do,', offsetMs: 1700, durationMs: 300 },
						{ text: 'but', offsetMs: 2050, durationMs: 250 },
						{ text: 'the', offsetMs: 2350, durationMs: 200 },
						{ text: 'way', offsetMs: 2600, durationMs: 250 },
						{ text: 'they', offsetMs: 2900, durationMs: 250 },
						{ text: 'search', offsetMs: 3200, durationMs: 400 },
						{ text: 'is', offsetMs: 3650, durationMs: 200 },
						{ text: 'outdated.', offsetMs: 3900, durationMs: 500 },
					],
				},
				{
					text: 'Mm-hmm.',
					offsetMs: 4500,
					durationMs: 300,
					speaker: 2,
				},
				{
					text: 'Exa fixes this from the ground up.',
					offsetMs: 4900,
					durationMs: 2200,
					speaker: 1,
				},
			],
			timingMode: 'exact_word',
			sendLo: s(45.8),
			sendHi: s(54),
			windowHi: s(54),
			authWatermark: win1.nextAuthWatermark,
			committedSuffix: win1.committedSuffix,
			heldHead: win1.heldHead,
			isEndFlush: false,
		})

		// "humans" deduplicated across speaker 2 -> 1 reset, and 0.3s "Mm-hmm." backchannel suppressed!
		assert.equal(win2.sentences.length, 2)
		assert.equal(win2.sentences[0]!.text, 'do, but the way they search is outdated.')
		assert.equal(win2.sentences[1]!.text, 'Exa fixes this from the ground up.')

		const prevTurn: PreviousAuthoritativeTurnState = {
			turnId: 't-exa-1',
			clipKey: 'asr-win-0-10',
			track: 'remote',
			region: 0,
			speaker: '远端-2',
			voice: '远端-2',
			text: 'Agents now search the web more than humans.',
			startMs: 44_000,
			endMs: 47_000,
			chars: 43,
			durationSec: 3,
			isOpen: false,
			maiSpeaker: 2,
		}
		const stitched = planAuthoritativeWindow({
			track: 'remote',
			mode: 'remote',
			sentences: win2.sentences,
			prevTurn,
			verdict: makeVerdict({ sameSpeakerAsPrev: 0.96, mergePrev: 0.95, tailComplete: 0.96 }),
			diarSnapshot: { covered: [], activity: [], assignments: [] },
			diarEnabledForTrack: true,
			isEndFlush: false,
		})
		assert.ok(stitched.appendToPrev)
		assert.equal(
			stitched.appendToPrev.mergedText,
			'Agents now search the web more than humans do, but the way they search is outdated. Exa fixes this from the ground up.',
		)

		// Uncovered Kiwy gap with sameSpeakerAsPrev=0.57 anchors cleanly to prevTurn.voice instead of bare '远端'
		const uncoveredPlan = planAuthoritativeWindow({
			track: 'remote',
			mode: 'remote',
			sentences: [
				{
					index: 0,
					text: 'we also run in secure tenant sandboxes.',
					pieces: ['we ', 'also ', 'run ', 'in ', 'secure ', 'tenant ', 'sandboxes.'],
					times: Array.from({ length: 7 }, (_, i) => [s(60 + i), s(61 + i)] as const),
					loSample: s(60),
					hiSample: s(67),
					maiSpeaker: 1,
					endsSentence: true,
				},
			],
			prevTurn: { ...prevTurn, voice: '远端-1', endMs: 55_000, chars: 500, durationSec: 35 },
			verdict: makeVerdict({ sameSpeakerAsPrev: 0.57, mergePrev: 0.25 }),
			diarSnapshot: { covered: [], activity: [], assignments: [] },
			diarEnabledForTrack: true,
			isEndFlush: true,
		})
		assert.equal(uncoveredPlan.newSegments.length, 1)
		assert.equal(uncoveredPlan.newSegments[0]!.voice, '远端-1')
		assert.equal(uncoveredPlan.newSegments[0]!.text, 'We also run in secure tenant sandboxes.')

		// Open prevTurn MUST NOT stretch across a long silence gap (e.g. 143s) into a later turn
		const wideGapPlan = planAuthoritativeWindow({
			track: 'remote',
			mode: 'dual',
			sentences: [
				{
					index: 0,
					text: '好了，我们继续看下一个议题。',
					pieces: ['好了，', '我们', '继续', '看', '下一个', '议题。'],
					times: Array.from({ length: 6 }, (_, i) => [s(400 + i), s(401 + i)] as const),
					loSample: s(400),
					hiSample: s(406),
					maiSpeaker: 1,
					endsSentence: true,
				},
			],
			prevTurn: {
				...prevTurn,
				startMs: 250_000,
				endMs: 261_500,
				durationSec: 11.5,
				isOpen: true,
			},
			verdict: makeVerdict({ sameSpeakerAsPrev: 0.9, mergePrev: 0.8 }),
			diarSnapshot: null,
			diarEnabledForTrack: false,
			isEndFlush: false,
		})
		assert.equal(wideGapPlan.appendToPrev, null, 'open prevTurn must not bridge a 138s gap')
		assert.equal(wideGapPlan.newSegments.length, 1)
		assert.equal(wideGapPlan.newSegments[0]!.text, '好了，我们继续看下一个议题。')
	})
})
