import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AudioTrack, TurnEmotion, TurnParalinguistics } from '../../shared/types.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_DECISION2_MODEL = 'gemini-decision-2'
export const DEFAULT_DECISION2_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions'
export const DECISION2_DEFAULT_TIMEOUT_MS = 12_000
export const DECISION2_MAX_BOUNDARIES = 6

export interface Decision2SentenceCandidate {
	index: number
	text: string
	startSec: number
	endSec: number
	maiSpeaker: number | null
}

export interface Decision2WindowInput {
	track: AudioTrack
	currentAudioWav: Buffer
	prevTailAudioWav?: Buffer | null
	prevTailText?: string
	prevTurnChars?: number
	prevTurnDurationSec?: number
	prevTurnOpen?: boolean
	prevSpeakerLabel?: string | null
	sentences: readonly Decision2SentenceCandidate[]
	glossary?: readonly string[]
	signal?: AbortSignal
	audioMeta?: {
		meetingId: string
		loSample: number
		hiSample: number
		prevTailLoSample?: number
		prevTailHiSample?: number
	}
}

export interface Decision2BoundaryVerdict {
	afterSentenceIdx: number
	choice: 'stay' | 'para' | 'spk'
	probabilities: {
		stay: number
		para: number
		spk: number
	}
}

export interface Decision2WindowVerdict {
	sameSpeakerAsPrev: number | null
	mergePrev: number | null
	hasSpeakerSwitch: number
	tailComplete: number
	disfluencyScore: number
	homophoneErr: number
	isNoiseOnly: number
	boundaries: readonly Decision2BoundaryVerdict[]
	latencyMs: number
	inputTokens: number
	inputBytes: number
	model: string
}

export interface Decision2ParalinguisticsInput {
	audioWav: Buffer
	text?: string
	durationSec?: number
	signal?: AbortSignal
}

export interface Decision2ParalinguisticsResult {
	paralinguistics: TurnParalinguistics
	inputTokens: number
	inputBytes: number
}

export interface Decision2Client {
	readonly model: string
	evaluateWindow(input: Decision2WindowInput): Promise<Decision2WindowVerdict>
	analyzeTurnParalinguistics?(
		input: Decision2ParalinguisticsInput,
	): Promise<Decision2ParalinguisticsResult>
}

const DECISION2_EMOTION_LABELS: Record<TurnEmotion, string> = {
	calm: 'Calm / Neutral',
	angry: 'Angry / Frustrated',
	happy: 'Happy / Amused',
	anxious: 'Anxious / Tense',
}

const DECISION2_PARALINGUISTIC_QUESTIONS: Record<string, Record<string, unknown>> = {
	emotion: {
		type: 'choice',
		instructions:
			"Judge the speaker's dominant emotional tone from both voice prosody (pitch, energy, pace, laughter, sighing) and wording in this meeting utterance.",
		criteria: {
			calm: 'Calm, neutral, matter-of-fact explanation, routine check-in, or steady analytical discussion.',
			happy: 'Warm, amused, enthusiastic, joking, laughing, or positively excited.',
			anxious: 'Worried, stressed, self-doubting, concerned about risks/bottlenecks, or uneasy.',
			angry: 'Frustrated, annoyed, sharply challenging, impatient, or confrontational.',
		},
	},
	conflict: {
		type: 'noul',
		instructions:
			'Is the speaker pushing back, correcting someone directly, arguing, confronting, or expressing frustration/disagreement?',
		criteria: {
			true_description:
				'Direct pushback, contradiction, confrontation, irritation, or sharp disagreement.',
			false_description:
				'Collaborative, neutral explanation, routine question, or lighthearted banter.',
		},
	},
	hesitation: {
		type: 'noul',
		instructions:
			'Does the speaker sound hesitant, uncertain, hedging, self-questioning, or reluctant to commit?',
		criteria: {
			true_description:
				'Audible pauses/fillers, hedging, uncertainty, self-doubt, or tentative commitment.',
			false_description: 'Decisive, clear, confident, and direct delivery.',
		},
	},
	urgency: {
		type: 'noul',
		instructions:
			'Listen to vocal energy, stress, and pace alongside the words: is the speaker sounding urgent, emphatic, or strongly stressing a key point?',
		criteria: {
			true_description:
				'Heightened vocal emphasis, firm insistence, accelerated/urgent delivery, or strongly stressing an important conclusion or immediate concern.',
			false_description: 'Relaxed, casual, flat, routine, or low-stakes conversational delivery.',
		},
	},
}

export type AudioEncoderFn = (
	wavBuffer: Buffer,
) => Promise<{ buffer: Buffer; mimeType: 'audio/mp4' | 'audio/wav' }>

/**
 * Compress 16kHz PCM WAV (~640KB / 20s) to 24kbps AAC M4A (~64KB / 20s) via macOS `afconvert`,
 * preserving Gemini Decision 2 audio fidelity (~30 tokens/sec) at 1/10th upload bandwidth.
 * Falls back transparently to raw WAV if `afconvert` is unavailable (e.g., Linux CI).
 */
export async function encodeWavToM4a24k(
	wavBuffer: Buffer,
): Promise<{ buffer: Buffer; mimeType: 'audio/mp4' | 'audio/wav' }> {
	if (wavBuffer.byteLength < 1024) {
		return { buffer: wavBuffer, mimeType: 'audio/wav' }
	}
	const dir = await mkdtemp(join(tmpdir(), 'roso-d2-m4a-'))
	const inPath = join(dir, 'in.wav')
	const outPath = join(dir, 'out.m4a')
	try {
		await writeFile(inPath, wavBuffer)
		await execFileAsync('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '24000', inPath, outPath], {
			timeout: 4_000,
		})
		const encoded = await readFile(outPath)
		if (encoded.byteLength > 256) {
			return { buffer: encoded, mimeType: 'audio/mp4' }
		}
		return { buffer: wavBuffer, mimeType: 'audio/wav' }
	} catch {
		return { buffer: wavBuffer, mimeType: 'audio/wav' }
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {})
	}
}

/**
 * Select up to `maxBoundaries` highest-value candidate split indices between consecutive sentences,
 * prioritizing MAI speaker changes and longer acoustic pauses before filling evenly across the window.
 */
export function selectCandidateBoundaryIndices(
	sentences: readonly Decision2SentenceCandidate[],
	maxBoundaries = DECISION2_MAX_BOUNDARIES,
): number[] {
	const count = sentences.length - 1
	if (count <= 0 || maxBoundaries <= 0) return []
	if (count <= maxBoundaries) {
		return Array.from({ length: count }, (_, idx) => idx)
	}

	const scored = Array.from({ length: count }, (_, idx) => {
		const left = sentences[idx]!
		const right = sentences[idx + 1]!
		const spkChanged =
			left.maiSpeaker !== null && right.maiSpeaker !== null && left.maiSpeaker !== right.maiSpeaker
		const pauseSec = Math.max(0, right.startSec - left.endSec)
		let priority = 0
		if (spkChanged) priority += 100
		if (pauseSec >= 0.45) priority += Math.min(40, pauseSec * 20)
		// Slight preference for balanced interior positions
		const relPos = (idx + 1) / sentences.length
		priority += (1 - Math.abs(relPos - 0.5) * 2) * 5
		return { idx, priority }
	})

	scored.sort((a, b) => b.priority - a.priority || a.idx - b.idx)
	return scored
		.slice(0, maxBoundaries)
		.map((s) => s.idx)
		.sort((a, b) => a - b)
}

function clamp01(val: unknown, fallback: number): number {
	const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback
	return Math.max(0, Math.min(1, n))
}

function clampScore(val: unknown, fallback: number, maxScore = 3): number {
	const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback
	return Math.max(0, Math.min(maxScore, n))
}

function buildWindowContextText(
	input: Decision2WindowInput,
	boundaryIndices: readonly number[],
): string {
	const lines: string[] = []
	const glossary = (input.glossary ?? [])
		.map((t) => t.trim())
		.filter(Boolean)
		.slice(0, 32)
	if (glossary.length > 0) {
		lines.push(`<glossary>${glossary.join(', ')}</glossary>`)
	}
	if (input.prevTailText?.trim()) {
		const tail = input.prevTailText.trim().slice(-140)
		lines.push(
			`PREV_TURN: speaker=${input.prevSpeakerLabel ?? 'unknown'}, chars=${input.prevTurnChars ?? tail.length}, dur=${(input.prevTurnDurationSec ?? 0).toFixed(1)}s, open_mid_sentence=${input.prevTurnOpen ? 'yes' : 'no'}`,
		)
		lines.push(`PREV_TURN_TAIL_TEXT: "${tail}"`)
	}
	lines.push('CURRENT_WINDOW_SENTENCES:')
	const boundaryLookup = new Map<number, string>()
	boundaryIndices.forEach((sentIdx, bIdx) => {
		boundaryLookup.set(sentIdx, `B${bIdx}`)
	})
	for (let i = 0; i < input.sentences.length; i++) {
		const s = input.sentences[i]!
		const spkTag = s.maiSpeaker !== null ? ` asr_spk=${s.maiSpeaker}` : ''
		lines.push(`S${i} [${s.startSec.toFixed(1)}s-${s.endSec.toFixed(1)}s${spkTag}]: ${s.text}`)
		const bTag = boundaryLookup.get(i)
		if (bTag) {
			lines.push(`--- ${bTag} (boundary between S${i} and S${i + 1}) ---`)
		}
	}
	return lines.join('\n')
}

export class GeminiDecision2Client implements Decision2Client {
	readonly model: string
	private readonly apiKey: string
	private readonly endpointUrl: string
	private readonly timeoutMs: number
	private readonly fetchImpl: typeof fetch
	private readonly encodeAudio: AudioEncoderFn

	constructor(options: {
		apiKey: string
		model?: string
		endpointUrl?: string
		timeoutMs?: number
		fetchImpl?: typeof fetch
		encodeAudio?: AudioEncoderFn
	}) {
		this.apiKey = options.apiKey.trim()
		this.model = options.model?.trim() || DEFAULT_DECISION2_MODEL
		this.endpointUrl = options.endpointUrl?.trim() || DEFAULT_DECISION2_URL
		this.timeoutMs = options.timeoutMs ?? DECISION2_DEFAULT_TIMEOUT_MS
		this.fetchImpl = options.fetchImpl ?? fetch
		this.encodeAudio = options.encodeAudio ?? encodeWavToM4a24k
	}

	async evaluateWindow(input: Decision2WindowInput): Promise<Decision2WindowVerdict> {
		if (!this.apiKey) {
			throw new Error('Gemini API key is required for Decision 2')
		}
		const t0 = performance.now()
		const hasPrevTail = Boolean(input.prevTailAudioWav && input.prevTailAudioWav.byteLength > 44)
		const [encodedCur, encodedPrev] = await Promise.all([
			this.encodeAudio(input.currentAudioWav),
			hasPrevTail && input.prevTailAudioWav
				? this.encodeAudio(input.prevTailAudioWav)
				: Promise.resolve(null),
		])

		const boundaryIndices = selectCandidateBoundaryIndices(
			input.sentences,
			DECISION2_MAX_BOUNDARIES,
		)

		const inputParts: Array<Record<string, unknown>> = []
		if (encodedPrev) {
			inputParts.push({
				type: 'text',
				text: 'Audio clip 1 — PREVIOUS_TURN_TAIL_AUDIO (last ~2.5s of the immediately preceding turn):',
			})
			inputParts.push({
				type: 'audio',
				data: encodedPrev.buffer.toString('base64'),
				mime_type: encodedPrev.mimeType,
			})
		}
		inputParts.push({
			type: 'text',
			text: encodedPrev
				? 'Audio clip 2 — CURRENT_WINDOW_AUDIO (the new speech window being segmented):'
				: 'Audio clip — CURRENT_WINDOW_AUDIO (the speech window being segmented):',
		})
		inputParts.push({
			type: 'audio',
			data: encodedCur.buffer.toString('base64'),
			mime_type: encodedCur.mimeType,
		})
		inputParts.push({
			type: 'text',
			text: buildWindowContextText(input, boundaryIndices),
		})

		const questions: Record<string, Record<string, unknown>> = {
			has_speaker_switch: {
				type: 'noul',
				instructions:
					'Listen to CURRENT_WINDOW_AUDIO. Does a different human speaker take over speaking at any point inside CURRENT_WINDOW_AUDIO?',
				criteria: {
					true_description: 'Two or more distinct voices take turns speaking inside this window.',
					false_description:
						'Only one voice speaks throughout this window (ignoring brief background noise).',
				},
			},
			tail_complete: {
				type: 'noul',
				instructions:
					'Look at the final sentence of CURRENT_WINDOW_SENTENCES and listen to the end of CURRENT_WINDOW_AUDIO. Does the window end at a complete grammatical sentence/thought?',
				criteria: {
					true_description:
						'The final clause finishes a complete sentence or natural conversational turn.',
					false_description:
						'The speaker is cut off mid-sentence, mid-clause, or mid-word and continues speaking right after.',
				},
			},
			disfluency: {
				type: 'score',
				instructions:
					'Rate how much spoken disfluency (filler words like "like/um/uh/you know/kind of/就是/那个/呃", stutters, repeated false starts, or broken punctuation/spacing) is present in CURRENT_WINDOW_SENTENCES.',
				criteria: [
					'Clean fluent text with natural punctuation; publish as-is.',
					'Minor conversational fillers only; already readable as-is.',
					'Noticeable fillers, stutters, false starts, or missing punctuation/spacing; benefits from literal cleanup.',
					'Heavy disfluency, repeated restarts, or messy phrasing; strongly needs literal cleanup.',
				],
			},
			homophone_err: {
				type: 'noul',
				instructions:
					'Compare CURRENT_WINDOW_AUDIO against CURRENT_WINDOW_SENTENCES and <glossary>. Is there a clear ASR misrecognition, homophone error, or wrong proper noun/technical term in the transcript?',
				criteria: {
					true_description:
						'At least one spoken word, name, or technical term was mis-transcribed as a wrong homophone or garbled token.',
					false_description: 'All words, names, and technical terms accurately match the audio.',
				},
			},
			is_noise_only: {
				type: 'noul',
				instructions:
					'Is CURRENT_WINDOW_AUDIO purely non-substantive noise, microphone clicks, laughter, or empty backchannel ("嗯"/"uh-huh") with no meaningful spoken content?',
				criteria: {
					true_description: 'Pure noise, silence, or meaningless single filler/punctuation only.',
					false_description: 'Contains real spoken words or meaningful reply.',
				},
			},
		}

		if (encodedPrev || input.prevTailText?.trim()) {
			questions.same_spk = {
				type: 'noul',
				instructions: encodedPrev
					? 'Compare the voice at the end of PREVIOUS_TURN_TAIL_AUDIO with the opening voice of CURRENT_WINDOW_AUDIO. Is it the exact same human speaker?'
					: 'Based on PREV_TURN_TAIL_TEXT and CURRENT_WINDOW_SENTENCES, is S0 spoken by the same speaker as PREV_TURN?',
				criteria: {
					true_description:
						'Same person/voice continues speaking at the start of CURRENT_WINDOW_AUDIO.',
					false_description: 'A different speaker takes over at the start of CURRENT_WINDOW_AUDIO.',
				},
			}
			questions.merge_prev = {
				type: 'noul',
				instructions:
					'Should S0 of CURRENT_WINDOW_SENTENCES be merged into PREV_TURN as a continuous utterance (especially if PREV_TURN ended mid-sentence or mid-thought by the same speaker)?',
				criteria: {
					true_description:
						'Same speaker continuing an unfinished sentence or tightly linked thought from PREV_TURN.',
					false_description:
						'Different speaker, or clearly a new distinct topic/paragraph after a completed previous turn.',
				},
			}
		}

		boundaryIndices.forEach((sentIdx, bIdx) => {
			questions[`B${bIdx}`] = {
				type: 'choice',
				instructions: `Evaluate boundary B${bIdx} between S${sentIdx} and S${sentIdx + 1} using both CURRENT_WINDOW_AUDIO (voice identity & pauses) and CURRENT_WINDOW_SENTENCES.`,
				criteria: {
					stay: 'Same speaker continuing the same point or paragraph; keep together.',
					para: 'Same speaker shifting to a clearly new topic/sub-point after finishing a thought; start a new paragraph turn.',
					spk:
						'A different human speaker starts speaking at S' +
						String(sentIdx + 1) +
						'; must split.',
				},
			}
		})

		const json = await this.postDecisions(inputParts, questions, input.signal)
		const answers = json.answers ?? {}
		const readNoul = (key: string, fallback: number): number =>
			clamp01(answers[key]?.noul, fallback)

		const boundaries: Decision2BoundaryVerdict[] = boundaryIndices.map((sentIdx, bIdx) => {
			const ans = answers[`B${bIdx}`]
			const probs = ans?.probabilities ?? {}
			const stay = clamp01(probs.stay, ans?.choice === 'stay' ? 1 : 0)
			const para = clamp01(probs.para, ans?.choice === 'para' ? 1 : 0)
			const spk = clamp01(probs.spk, ans?.choice === 'spk' ? 1 : 0)
			const choice: 'stay' | 'para' | 'spk' =
				ans?.choice === 'spk' || ans?.choice === 'para' || ans?.choice === 'stay'
					? ans.choice
					: spk >= para && spk >= stay
						? 'spk'
						: para >= stay
							? 'para'
							: 'stay'
			return {
				afterSentenceIdx: sentIdx,
				choice,
				probabilities: { stay, para, spk },
			}
		})

		return {
			sameSpeakerAsPrev:
				encodedPrev || input.prevTailText?.trim() ? readNoul('same_spk', 0.5) : null,
			mergePrev: encodedPrev || input.prevTailText?.trim() ? readNoul('merge_prev', 0.5) : null,
			hasSpeakerSwitch: readNoul('has_speaker_switch', 0),
			tailComplete: readNoul('tail_complete', 0.5),
			disfluencyScore: clampScore(answers.disfluency?.score, 0, 3),
			homophoneErr: readNoul('homophone_err', 0),
			isNoiseOnly: readNoul('is_noise_only', 0),
			boundaries,
			latencyMs: Math.round(performance.now() - t0),
			inputTokens: Number(json.usage?.total_input_tokens ?? json.usage?.total_tokens ?? 0),
			inputBytes: encodedCur.buffer.byteLength + (encodedPrev?.buffer.byteLength ?? 0),
			model: this.model,
		}
	}

	async analyzeTurnParalinguistics(
		input: Decision2ParalinguisticsInput,
	): Promise<Decision2ParalinguisticsResult> {
		if (!this.apiKey) {
			throw new Error('Gemini API key is required for Decision 2')
		}
		const t0 = performance.now()
		const encoded = await this.encodeAudio(input.audioWav)
		const inputParts: Array<Record<string, unknown>> = [
			{
				type: 'audio',
				data: encoded.buffer.toString('base64'),
				mime_type: encoded.mimeType,
			},
		]
		const transcript = input.text?.trim()
		if (transcript) {
			const durLabel =
				typeof input.durationSec === 'number' && Number.isFinite(input.durationSec)
					? ` (${input.durationSec.toFixed(1)}s)`
					: ''
			inputParts.push({
				type: 'text',
				text: `Meeting transcript for this clip${durLabel}: "${transcript.slice(0, 600)}"`,
			})
		}

		const json = await this.postDecisions(
			inputParts,
			DECISION2_PARALINGUISTIC_QUESTIONS,
			input.signal,
		)
		const answers = json.answers ?? {}
		const rawChoice = answers.emotion?.choice
		const emotion: TurnEmotion =
			rawChoice === 'angry' ||
			rawChoice === 'happy' ||
			rawChoice === 'anxious' ||
			rawChoice === 'calm'
				? rawChoice
				: 'calm'
		const emotionConfidence = clamp01(answers.emotion?.probabilities?.[emotion], 0)
		const conflictScore = clamp01(answers.conflict?.noul, 0)
		const hesitationScore = clamp01(answers.hesitation?.noul, 0)
		const urgencyScore = clamp01(answers.urgency?.noul, 0)
		const latencyMs = Math.max(1, Math.round(performance.now() - t0))

		return {
			paralinguistics: {
				emotion,
				emotionLabel: DECISION2_EMOTION_LABELS[emotion],
				emotionConfidence: Number(emotionConfidence.toFixed(4)),
				conflictScore: Number(conflictScore.toFixed(4)),
				hesitationScore: Number(hesitationScore.toFixed(4)),
				urgencyScore: Number(urgencyScore.toFixed(4)),
				latencyMs,
				model: this.model,
			},
			inputTokens: Number(json.usage?.total_input_tokens ?? json.usage?.total_tokens ?? 0),
			inputBytes: encoded.buffer.byteLength,
		}
	}

	private async postDecisions(
		inputParts: readonly Record<string, unknown>[],
		questions: Record<string, Record<string, unknown>>,
		signal?: AbortSignal,
	): Promise<{
		answers?: Record<
			string,
			{
				type?: string
				noul?: number
				score?: number
				choice?: string
				probabilities?: Record<string, number>
			}
		>
		usage?: { total_input_tokens?: number; total_tokens?: number }
	}> {
		const payload = JSON.stringify({
			model: this.model,
			input: inputParts,
			questions,
		})

		const controller = new AbortController()
		const onExternalAbort = () => controller.abort()
		signal?.addEventListener('abort', onExternalAbort, { once: true })
		const timer = setTimeout(() => controller.abort(), this.timeoutMs)
		timer.unref?.()

		try {
			const res = await this.fetchImpl(this.endpointUrl, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-goog-api-key': this.apiKey,
				},
				body: payload,
				signal: controller.signal,
			})
			if (!res.ok) {
				const errText = await res.text().catch(() => '')
				throw new Error(
					`Gemini Decision 2 HTTP ${res.status}${errText ? `: ${errText.slice(0, 180)}` : ''}`,
				)
			}
			return (await res.json()) as {
				answers?: Record<
					string,
					{
						type?: string
						noul?: number
						score?: number
						choice?: string
						probabilities?: Record<string, number>
					}
				>
				usage?: { total_input_tokens?: number; total_tokens?: number }
			}
		} finally {
			clearTimeout(timer)
			signal?.removeEventListener('abort', onExternalAbort)
		}
	}
}
