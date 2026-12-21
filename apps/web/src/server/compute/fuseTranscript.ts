import type {
	AudioTrack,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	TranscriptTurn,
	UiLocale,
} from '../../shared/types.ts'
import type { LlmProvider } from '../providers.ts'
import { formatTurnClock } from '../substrate/validators.ts'

export interface FuseCandidateInput {
	engine: ComputeTranscribeEngine
	phrases: ComputeTranscribePhrase[]
}

export interface FuseTranscriptComputeInput {
	llmProvider: LlmProvider
	meetingTitle: string
	track: AudioTrack
	candidates: FuseCandidateInput[]
	baseTurns: TranscriptTurn[]
	hotwords?: string[]
	locale?: UiLocale
	signal?: AbortSignal
}

export interface FuseTranscriptComputeResult {
	track: AudioTrack
	turns: TranscriptTurn[]
	fallbackUsed: boolean
	model: string
	provider: string
	inputTokens?: number
	outputTokens?: number
}

function pickSpeakerForWindow(
	track: AudioTrack,
	startMs: number,
	endMs: number,
	baseTrackTurns: readonly TranscriptTurn[],
	speakerIndex: number,
): string {
	let bestSpeaker = ''
	let bestOverlap = -1
	for (const turn of baseTrackTurns) {
		const overlap = Math.min(endMs, turn.endMs) - Math.max(startMs, turn.startMs)
		if (overlap > bestOverlap) {
			bestOverlap = overlap
			bestSpeaker = turn.speaker
		}
	}
	if (bestOverlap > 0 && bestSpeaker) return bestSpeaker
	if (track === 'mic') return '我'
	return speakerIndex > 0 ? `远端-${speakerIndex}` : '远端-1'
}

export function buildDeterministicFallbackTurns(
	track: AudioTrack,
	candidates: readonly FuseCandidateInput[],
	baseTurns: readonly TranscriptTurn[],
): TranscriptTurn[] {
	const baseTrackTurns = baseTurns.filter((t) => t.track === track)
	// Prefer candidate with richest non-empty text coverage
	const ranked = [...candidates].sort((a, b) => {
		const charsA = a.phrases.reduce((sum, p) => sum + p.text.trim().length, 0)
		const charsB = b.phrases.reduce((sum, p) => sum + p.text.trim().length, 0)
		return charsB - charsA
	})
	const best = ranked[0]
	if (!best || best.phrases.length === 0) return [...baseTrackTurns]

	return best.phrases
		.filter((p) => p.text.trim().length > 0)
		.map((p, idx) => {
			const startMs = Math.max(0, Math.round(p.startMs))
			const endMs = Math.max(startMs, Math.round(p.endMs))
			return {
				id: `asr-${best.engine}-${track}-${idx + 1}`,
				at: formatTurnClock(startMs),
				track,
				speaker: pickSpeakerForWindow(track, startMs, endMs, baseTrackTurns, p.speaker),
				text: p.text.trim(),
				startMs,
				endMs,
				final: true,
				refined: true,
			}
		})
}

export function parseFusedTurnsFromLlm(
	rawText: string,
	track: AudioTrack,
	baseTurns: readonly TranscriptTurn[],
	candidates: readonly FuseCandidateInput[],
): TranscriptTurn[] | null {
	const trimmed = rawText.trim()
	if (!trimmed) return null
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
	const jsonCandidate = (fenced?.[1] ?? trimmed).trim()
	const objMatch = jsonCandidate.match(/\{[\s\S]*\}/)
	const arrMatch = jsonCandidate.match(/\[[\s\S]*\]/)
	const rawJson = objMatch?.[0] ?? arrMatch?.[0] ?? jsonCandidate

	let parsed: unknown
	try {
		parsed = JSON.parse(rawJson)
	} catch {
		return null
	}

	const rawList = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === 'object' && Array.isArray((parsed as { turns?: unknown }).turns)
			? ((parsed as { turns: unknown[] }).turns as unknown[])
			: null
	if (!rawList || rawList.length === 0) return null

	const baseTrackTurns = baseTurns.filter((t) => t.track === track)
	const allCandidatePhrases = candidates.flatMap((c) => c.phrases)
	const maxEndMs = Math.max(
		...allCandidatePhrases.map((p) => p.endMs),
		...baseTrackTurns.map((t) => t.endMs),
		1,
	)

	const out: TranscriptTurn[] = []
	for (let i = 0; i < rawList.length; i += 1) {
		const item = rawList[i]
		if (!item || typeof item !== 'object') return null
		const rec = item as Record<string, unknown>
		const text = typeof rec.text === 'string' ? rec.text.trim() : ''
		if (!text) continue
		const startMs =
			typeof rec.startMs === 'number' && Number.isFinite(rec.startMs) && rec.startMs >= 0
				? Math.round(rec.startMs)
				: null
		const endMs =
			typeof rec.endMs === 'number' && Number.isFinite(rec.endMs) && rec.endMs >= 0
				? Math.round(rec.endMs)
				: null
		if (startMs === null || endMs === null || endMs < startMs) return null
		if (startMs > maxEndMs + 60_000) return null
		const rawSpeaker = typeof rec.speaker === 'string' ? rec.speaker.trim() : ''
		const speaker = rawSpeaker || pickSpeakerForWindow(track, startMs, endMs, baseTrackTurns, 1)
		out.push({
			id:
				typeof rec.id === 'string' && rec.id.trim()
					? rec.id.trim().slice(0, 120)
					: `fused-${track}-${i + 1}`,
			at: formatTurnClock(startMs),
			track,
			speaker,
			text,
			startMs,
			endMs,
			final: true,
			refined: true,
		})
	}

	if (out.length === 0) return null

	// Sanity check: do not silently collapse >80% of substantial candidate text
	const maxCandidateChars = Math.max(
		...candidates.map((c) => c.phrases.reduce((sum, p) => sum + p.text.trim().length, 0)),
		0,
	)
	const fusedChars = out.reduce((sum, t) => sum + t.text.length, 0)
	if (maxCandidateChars >= 60 && fusedChars < maxCandidateChars * 0.2) {
		return null
	}

	out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id))
	return out
}

export async function fuseTranscriptCandidates(
	input: FuseTranscriptComputeInput,
): Promise<FuseTranscriptComputeResult> {
	const baseTrackTurns = input.baseTurns.filter((t) => t.track === input.track)
	const fallbackTurns = buildDeterministicFallbackTurns(
		input.track,
		input.candidates,
		input.baseTurns,
	)

	if (input.signal?.aborted) {
		throw new Error('Fusion compute aborted')
	}

	const systemPrompt = [
		'You are a precision multi-ASR transcript fusion engine.',
		'Combine the candidate ASR transcripts for a single audio track into one clean, accurate, chronological turn list.',
		'Rules:',
		'1. Preserve every factual statement without inventing or dropping content.',
		'2. Fix obvious ASR mishearings using cross-engine agreement and provided domain hotwords.',
		'3. Keep accurate startMs / endMs timestamps aligned with the source phrases and preserve existing speaker names when available.',
		'4. Output STRICT JSON ONLY: {"turns":[{"speaker":"...","startMs":0,"endMs":1000,"text":"..."}]}.',
	].join('\n')

	const sections: string[] = [
		`Meeting: ${input.meetingTitle}`,
		`Track: ${input.track}`,
		...(input.hotwords?.length ? [`Hotwords: ${input.hotwords.slice(0, 80).join(', ')}`] : []),
	]

	if (baseTrackTurns.length > 0) {
		sections.push(
			`Existing live turns (${baseTrackTurns.length}):\n${baseTrackTurns
				.slice(0, 120)
				.map((t) => `[${t.startMs}-${t.endMs}] ${t.speaker}: ${t.text}`)
				.join('\n')}`,
		)
	}

	for (const cand of input.candidates) {
		sections.push(
			`Candidate engine "${cand.engine}" (${cand.phrases.length} phrases):\n${cand.phrases
				.slice(0, 200)
				.map((p) => `[${Math.round(p.startMs)}-${Math.round(p.endMs)}] S${p.speaker}: ${p.text}`)
				.join('\n')}`,
		)
	}

	try {
		let inputTokens: number | undefined
		let outputTokens: number | undefined
		const content = await input.llmProvider.generateText({
			systemPrompt,
			userPrompt: sections.join('\n\n'),
			signal: input.signal,
			onUsage: (u) => {
				inputTokens = u.inputTokens
				outputTokens = u.outputTokens
			},
		})
		const parsed = parseFusedTurnsFromLlm(content, input.track, input.baseTurns, input.candidates)
		if (parsed) {
			return {
				track: input.track,
				turns: parsed,
				fallbackUsed: false,
				model: input.llmProvider.modelName ?? input.llmProvider.id,
				provider: input.llmProvider.id,
				inputTokens,
				outputTokens,
			}
		}
	} catch (err) {
		if (input.signal?.aborted) throw err
	}

	return {
		track: input.track,
		turns: fallbackTurns,
		fallbackUsed: true,
		model: input.llmProvider.modelName ?? input.llmProvider.id,
		provider: input.llmProvider.id,
	}
}
