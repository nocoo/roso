export const DEFAULT_LITERAL_CLEANUP_MODEL = 'group/fast'
export const LITERAL_CLEANUP_TIMEOUT_MS = 8_000
export const DECISION2_DISFLUENCY_THRESHOLD = 1.4
export const DECISION2_HOMOPHONE_THRESHOLD = 0.45
export const DECISION2_NOISE_ONLY_THRESHOLD = 0.82

export interface LiteralCleanupInputItem {
	id: string
	speaker: string
	text: string
}

export interface LiteralCleanupResultItem {
	id: string
	text: string
	changed: boolean
	guardRejected?: boolean
	guardReason?: string
}

export interface LiteralCleanupBatchResponse {
	items: LiteralCleanupResultItem[]
	latencyMs: number
	inputTokens: number
	outputTokens: number
	model: string
}

export interface LiteralCleanupClient {
	readonly model: string
	cleanTurns(options: {
		items: readonly LiteralCleanupInputItem[]
		glossary?: readonly string[]
		signal?: AbortSignal
	}): Promise<LiteralCleanupBatchResponse>
}

const ENGLISH_FILLER_HEURISTIC_RE =
	/\b(?:um+|uh+|er+|ah+|you know|i mean|kind of like|sort of like)\b|\blike,/gi
const CHINESE_FILLER_HEURISTIC_RE = /(?:就是说|那个那个|就是就是|然后就是|呃|嗯，|啊，)/g
const REPEATED_WORD_RE = /\b([a-z]{2,12})\s+\1\b/gi
const META_PREAMBLE_RE =
	/^(?:here\s+(?:is|are)\s+the|cleaned\s+transcript|sure[,!]|certainly[,!]|以下(?:是|为)|整理后|作为\s*ai|sorry[,!]\s+i\s+can'?t)/i
const MIXED_CJK_LATIN_UNSPACED_RE = /(?:[\u4e00-\u9fff][A-Za-z0-9]|[A-Za-z0-9][\u4e00-\u9fff])/

export interface CleanupGateInput {
	text: string
	isOpenTail?: boolean
	disfluencyScore?: number | null
	homophoneErr?: number | null
	isNoiseOnly?: number | null
}

/**
 * Pure gating decision for Workflow B1b literal cleanup:
 * - Never cleans open mid-sentence tails (wait until closed to avoid premature edits).
 * - Never cleans noise-only fragments.
 * - Uses Decision 2 calibrated thresholds when available; falls back to lightweight filler/spacing heuristics.
 */
export function shouldRunLiteralCleanup(input: CleanupGateInput): boolean {
	const clean = input.text.trim()
	if (!clean || clean.length < 12) return false
	if (input.isOpenTail) return false
	if (
		typeof input.isNoiseOnly === 'number' &&
		input.isNoiseOnly >= DECISION2_NOISE_ONLY_THRESHOLD
	) {
		return false
	}

	const hasD2 = typeof input.disfluencyScore === 'number' || typeof input.homophoneErr === 'number'
	if (hasD2) {
		if (
			typeof input.disfluencyScore === 'number' &&
			input.disfluencyScore >= DECISION2_DISFLUENCY_THRESHOLD
		) {
			return true
		}
		if (
			typeof input.homophoneErr === 'number' &&
			input.homophoneErr >= DECISION2_HOMOPHONE_THRESHOLD
		) {
			return true
		}
		return false
	}

	// Deterministic fallback when Decision 2 is unavailable (e.g., local_only or missing key)
	const enFillers = clean.match(ENGLISH_FILLER_HEURISTIC_RE)?.length ?? 0
	const zhFillers = clean.match(CHINESE_FILLER_HEURISTIC_RE)?.length ?? 0
	const repeats = clean.match(REPEATED_WORD_RE)?.length ?? 0
	if (enFillers >= 2 || zhFillers >= 2 || repeats >= 1) return true
	if (MIXED_CJK_LATIN_UNSPACED_RE.test(clean) && clean.length >= 24) return true
	return false
}

function countContentChars(text: string): number {
	return text.replace(/[\s,，.。?？!！;；:：、…"'“”‘’()（）[\]【】\-—~]/g, '').length
}

/**
 * Quill-style zero-hallucination safety guard for literal cleanup output.
 * Ensures the model only removed disfluency/fixed obvious homophones & formatting
 * without summarizing, dropping substantive speech, hallucinating new content, or returning meta-talk.
 */
export function applyLiteralSafetyGuard(
	original: string,
	candidate: string,
): { text: string; accepted: boolean; reason?: string } {
	const orig = original.trim()
	const cand = candidate.trim()
	if (!orig) return { text: '', accepted: true }
	if (!cand) return { text: orig, accepted: false, reason: 'empty_output' }
	if (META_PREAMBLE_RE.test(cand) && !META_PREAMBLE_RE.test(orig)) {
		return { text: orig, accepted: false, reason: 'meta_preamble' }
	}
	if (/```/.test(cand) && !/```/.test(orig)) {
		return { text: orig, accepted: false, reason: 'markdown_fence' }
	}

	const origLen = countContentChars(orig)
	const candLen = countContentChars(cand)
	if (origLen >= 25) {
		const ratio = candLen / Math.max(1, origLen)
		if (ratio < 0.45) {
			return { text: orig, accepted: false, reason: `truncated_${ratio.toFixed(2)}` }
		}
		if (ratio > 1.25) {
			return { text: orig, accepted: false, reason: `expanded_${ratio.toFixed(2)}` }
		}
	} else if (origLen >= 10) {
		const ratio = candLen / Math.max(1, origLen)
		if (ratio < 0.35 || ratio > 1.4) {
			return { text: orig, accepted: false, reason: `short_ratio_${ratio.toFixed(2)}` }
		}
	}

	// Reject sudden script flip (e.g. English transcript translated into Chinese!)
	const origHasCjk = /[\u4e00-\u9fff]/.test(orig)
	const candCjkCount = (cand.match(/[\u4e00-\u9fff]/g) ?? []).length
	if (!origHasCjk && candCjkCount >= Math.max(4, Math.floor(candLen * 0.2))) {
		return { text: orig, accepted: false, reason: 'unexpected_translation' }
	}

	return { text: cand, accepted: true }
}

const CLEANUP_SYSTEM_PROMPT = [
	'You are a strict literal speech transcript cleaner.',
	'Rules:',
	'1. Preserve EVERY fact, detail, speaker meaning, and original language verbatim. NEVER summarize, paraphrase, translate, or add anything not spoken.',
	'2. Remove ONLY spoken disfluencies: filler words ("um", "uh", "like", "you know", "I mean", "kind of like", "呃", "嗯", "那个", "就是说"), stutters, and repeated false starts.',
	'3. Fix clear ASR homophone/proper-noun errors ONLY when strongly supported by <glossary> or surrounding context.',
	'4. Fix capitalization, natural sentence punctuation, and add single spaces between Chinese and English/numbers.',
	'5. Return ONLY a strict JSON array: [{"id":"...","text":"..."}] matching the exact input IDs and order, with no markdown fences or commentary.',
].join('\n')

function extractJsonArray(raw: string): Array<{ id?: unknown; text?: unknown }> | null {
	const trimmed = raw.trim()
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim() ?? trimmed
	const start = fenced.indexOf('[')
	const end = fenced.lastIndexOf(']')
	if (start < 0 || end <= start) return null
	try {
		const parsed = JSON.parse(fenced.slice(start, end + 1))
		return Array.isArray(parsed) ? parsed : null
	} catch {
		return null
	}
}

export class MagpieLiteralCleanupClient implements LiteralCleanupClient {
	readonly model: string
	private readonly baseUrl: string
	private readonly apiKey: string
	private readonly timeoutMs: number
	private readonly fetchImpl: typeof fetch

	constructor(options: {
		baseUrl: string
		model?: string
		apiKey?: string
		timeoutMs?: number
		fetchImpl?: typeof fetch
	}) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, '')
		this.model = options.model?.trim() || DEFAULT_LITERAL_CLEANUP_MODEL
		this.apiKey = options.apiKey?.trim() || ''
		this.timeoutMs = options.timeoutMs ?? LITERAL_CLEANUP_TIMEOUT_MS
		this.fetchImpl = options.fetchImpl ?? fetch
	}

	async cleanTurns(options: {
		items: readonly LiteralCleanupInputItem[]
		glossary?: readonly string[]
		signal?: AbortSignal
	}): Promise<LiteralCleanupBatchResponse> {
		const t0 = performance.now()
		if (options.items.length === 0) {
			return { items: [], latencyMs: 0, inputTokens: 0, outputTokens: 0, model: this.model }
		}

		const glossary = (options.glossary ?? [])
			.map((t) => t.trim())
			.filter(Boolean)
			.slice(0, 40)
		const userPrompt = [
			glossary.length > 0 ? `<glossary>${glossary.join(', ')}</glossary>` : '',
			'Clean each turn strictly literally and return JSON array [{"id":"...","text":"..."}]:',
			JSON.stringify(
				options.items.map((it) => ({
					id: it.id,
					text: it.text,
				})),
			),
		]
			.filter(Boolean)
			.join('\n')

		const controller = new AbortController()
		const onExternalAbort = () => controller.abort()
		options.signal?.addEventListener('abort', onExternalAbort, { once: true })
		const timer = setTimeout(() => controller.abort(), this.timeoutMs)
		timer.unref?.()

		try {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
			}
			if (this.apiKey) {
				headers.Authorization = `Bearer ${this.apiKey}`
			}
			const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
				method: 'POST',
				headers,
				body: JSON.stringify({
					model: this.model,
					temperature: 0.1,
					reasoning_effort: 'none',
					messages: [
						{ role: 'system', content: CLEANUP_SYSTEM_PROMPT },
						{ role: 'user', content: userPrompt },
					],
				}),
				signal: controller.signal,
			})
			if (!res.ok) {
				const errText = await res.text().catch(() => '')
				throw new Error(
					`Literal cleanup HTTP ${res.status}${errText ? `: ${errText.slice(0, 160)}` : ''}`,
				)
			}
			const json = (await res.json()) as {
				choices?: Array<{ message?: { content?: string } }>
				usage?: { prompt_tokens?: number; completion_tokens?: number }
			}
			const content = json.choices?.[0]?.message?.content ?? ''
			const parsed = extractJsonArray(content)
			const byId = new Map<string, string>()
			if (parsed) {
				for (const row of parsed) {
					if (typeof row?.id === 'string' && typeof row?.text === 'string') {
						byId.set(row.id, row.text)
					}
				}
			}

			const items: LiteralCleanupResultItem[] = options.items.map((orig) => {
				const cand = byId.get(orig.id)
				if (!cand) {
					return {
						id: orig.id,
						text: orig.text.trim(),
						changed: false,
						guardRejected: true,
						guardReason: 'missing_id',
					}
				}
				const guarded = applyLiteralSafetyGuard(orig.text, cand)
				return {
					id: orig.id,
					text: guarded.text,
					changed: guarded.accepted && guarded.text !== orig.text.trim(),
					...(guarded.accepted ? {} : { guardRejected: true, guardReason: guarded.reason }),
				}
			})

			return {
				items,
				latencyMs: Math.round(performance.now() - t0),
				inputTokens: Number(json.usage?.prompt_tokens ?? 0),
				outputTokens: Number(json.usage?.completion_tokens ?? 0),
				model: this.model,
			}
		} finally {
			clearTimeout(timer)
			options.signal?.removeEventListener('abort', onExternalAbort)
		}
	}
}
