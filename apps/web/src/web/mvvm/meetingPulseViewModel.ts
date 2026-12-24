import type {
	ActionItem,
	AudioTrack,
	MeetingDetail,
	PersonProfile,
	TimelineNode,
	TranscriptTurn,
	UiLocale,
	WorkspaceBlock,
	WorkspaceEntity,
} from '../../shared/types.ts'
import type { ResolvedPersonCardData } from '../viewmodels/peopleState.ts'
import { formatDurationClock } from '../viewmodels/sessionState.ts'
import { resolveStageSpeakerTone } from './liveStageViewModel.ts'
import { createSpeakerDisplayLookup, type SpeakerDisplayLookup } from './speakerIndex.ts'

export const MAX_PULSE_LANES = 8
export const MAX_INLINE_OPINIONS = 3
export const OTHER_LANE_ID = '__other__'

export type PulseCapsulePart = 'none' | 'single' | 'start' | 'middle' | 'end' | 'bridge'

export interface PulseSpeakerLane {
	readonly id: string
	readonly rawSpeakers: readonly string[]
	readonly track: AudioTrack
	readonly tone: string
	readonly displayName: string
	readonly shortName: string
	readonly person: ResolvedPersonCardData | null
	readonly sharePct: number
	readonly turnCount: number
	readonly totalDurationMs: number
	readonly isOther?: boolean
}

export interface PulseOpinionItem {
	readonly id: string
	readonly laneIds: readonly string[]
	readonly primarySpeakerName: string
	readonly summary: string
	readonly detail: string
	readonly timeLabel: string
	readonly startMs: number
	readonly track: AudioTrack
	readonly turnId: string | null
	readonly source: 'workspace' | 'transcript'
}

export interface PulseLaneCell {
	readonly laneId: string
	readonly active: boolean
	readonly primary: boolean
	readonly capsule: PulseCapsulePart
	readonly turnCount: number
}

export interface PulseTimelineRow {
	readonly id: string
	readonly index: number
	readonly timeLabel: string
	readonly endTimeLabel: string
	readonly startMs: number
	readonly endMs: number
	readonly track: AudioTrack
	readonly primaryTurnId: string | null
	readonly topicTitle: string
	readonly chapterLabel: string | null
	readonly cells: readonly PulseLaneCell[]
	readonly firstActiveLaneIndex: number
	readonly opinions: readonly PulseOpinionItem[]
	readonly inlineOpinions: readonly PulseOpinionItem[]
	readonly overflowCount: number
	readonly linkedDecisions: readonly string[]
	readonly linkedActions: readonly ActionItem[]
	readonly turnCount: number
}

export interface MeetingPulseModel {
	readonly meetingId: string
	readonly lanes: readonly PulseSpeakerLane[]
	readonly rows: readonly PulseTimelineRow[]
	readonly totalTurns: number
	readonly totalDurationMs: number
	readonly hasDecisionOrActionRows: boolean
	readonly sourceKind: 'workspace' | 'chapters' | 'turns' | 'empty'
}

export interface PulseFilterOptions {
	readonly focusedLaneId?: string | null
	readonly isolateFocused?: boolean
	readonly onlyKeyMoments?: boolean
	readonly query?: string
}

const BARE_UNKNOWN_SPEAKERS = new Set(['远端', 'remote', '未知', 'unknown', '未区分'])
const FALLBACK_BUCKET_MS = 180_000 // 3 minutes
const FALLBACK_BUCKET_MAX_TURNS = 10
const SECONDARY_SPEAKER_MIN_CHARS = 28

export function parseClockTextToMs(clock: string | undefined | null): number | null {
	if (!clock) return null
	const parts = clock
		.trim()
		.split(':')
		.map((part) => Number(part))
	if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null
	if (parts.length === 2) {
		return (parts[0]! * 60 + parts[1]!) * 1000
	}
	if (parts.length === 3) {
		return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000
	}
	return null
}

function isBareUnknownSpeaker(rawSpeaker: string): boolean {
	return BARE_UNKNOWN_SPEAKERS.has(rawSpeaker.trim().toLowerCase())
}

function compactShortName(displayName: string): string {
	const clean = displayName.trim()
	if (!clean) return '?'
	// For "First Last" English names, keep first name if total exceeds 10 chars
	if (/^[A-Za-z][A-Za-z0-9 ._-]*$/.test(clean) && clean.length > 10) {
		const first = clean.split(/\s+/)[0] ?? clean
		return first.slice(0, 12)
	}
	return clean.length > 10 ? `${clean.slice(0, 9)}…` : clean
}

function stripMarkdownNoise(raw: string): string {
	return raw
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/__([^_]+)__/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/^\s*[-*•]\s+/gm, '')
		.replace(/\s+/g, ' ')
		.trim()
}

function truncateText(text: string, maxLen: number): string {
	const clean = text.trim()
	if (clean.length <= maxLen) return clean
	return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Strip redundant leading speaker attribution like "Yiwen Wu 认为：" when the pill
 * already displays the speaker's short name badge.
 */
function stripLeadingSpeakerVerb(text: string, candidateNames: readonly string[]): string {
	const out = text.trim()
	for (const name of candidateNames) {
		if (!name || name.length < 2) continue
		const verbPattern = new RegExp(
			`^(?:随后|同时|此前|此外|接着)?\\s*${escapeRegExp(name)}\\s*(?:[:：]|(?:指出|认为|表示|说|提到|强调|建议|分享|补充|呼应|追问|询问|确认|提出|提出要|主张|举例|引述|明确要求|要求|说明|解释|回应|觉得|回顾|转述|请对方明确|将讨论拉回|进一步(?:提出|解释|指出|说明)?|则(?:指出|表示|认为)?|says?|said|notes?|noted|suggests?|suggested|adds?|added|asks?|asked|mentions?|mentioned|explains?|explained|points? out|believes?|emphasizes?)[，,:：]?\\s*)`,
			'i',
		)
		const verbReplaced = out.replace(verbPattern, '').trim()
		if (verbReplaced.length >= 8 && verbReplaced !== out) {
			return verbReplaced
		}
		// Strip plain redundant leading speaker name ("Yiwen Wu 开始讲解文档…" -> "开始讲解文档…")
		const plainPattern = new RegExp(
			`^(?:随后|此外)?\\s*${escapeRegExp(name)}\\s*[,，:：]?\\s*`,
			'i',
		)
		const plainReplaced = out.replace(plainPattern, '').trim()
		if (
			plainReplaced.length >= 8 &&
			plainReplaced !== out &&
			!/^(的|和|与|及|跟|对|向)/.test(plainReplaced)
		) {
			return plainReplaced
		}
	}
	return out
}

interface LaneNameMatcher {
	readonly laneId: string
	readonly displayName: string
	readonly shortName: string
	readonly tokens: readonly string[]
}

function buildLaneMatchers(
	lanes: readonly PulseSpeakerLane[],
	entities: readonly WorkspaceEntity[],
): readonly LaneNameMatcher[] {
	const entityAliasesByName = new Map<string, string[]>()
	for (const entity of entities) {
		if (entity.kind !== 'person') continue
		const key = entity.name.trim().toLowerCase()
		const list = entityAliasesByName.get(key) ?? []
		for (const alias of entity.aliases) {
			const clean = alias.trim()
			if (clean.length >= 2) list.push(clean)
		}
		entityAliasesByName.set(key, list)
	}

	return lanes
		.filter((l) => !l.isOther)
		.map((lane) => {
			const tokenSet = new Set<string>()
			const addToken = (tok: string | undefined) => {
				const clean = tok?.trim()
				if (!clean || clean.length < 2) return
				if (isBareUnknownSpeaker(clean)) return
				tokenSet.add(clean)
			}
			addToken(lane.displayName)
			addToken(lane.person?.name)
			if (lane.person?.aliases) {
				for (const a of lane.person.aliases) addToken(a)
			}
			const entAliases = entityAliasesByName.get(lane.displayName.toLowerCase()) ?? []
			for (const a of entAliases) addToken(a)

			// Also allow unique first name for English two-part names (>= 3 chars)
			const parts = lane.displayName.split(/\s+/).filter(Boolean)
			if (parts.length >= 2 && /^[A-Za-z]{3,}$/.test(parts[0]!)) {
				addToken(parts[0])
			}

			// Longest tokens first so "Qiongfang Zhang" matches before "Qiongfang"
			const tokens = [...tokenSet].sort((a, b) => b.length - a.length)
			return {
				laneId: lane.id,
				displayName: lane.displayName,
				shortName: lane.shortName,
				tokens,
			}
		})
}

function findMentionedLaneIds(text: string, matchers: readonly LaneNameMatcher[]): string[] {
	const hits: Array<{ laneId: string; pos: number }> = []
	const lower = text.toLowerCase()
	for (const matcher of matchers) {
		let bestPos = Infinity
		for (const tok of matcher.tokens) {
			const idx = lower.indexOf(tok.toLowerCase())
			if (idx >= 0 && idx < bestPos) {
				// Avoid matching ASCII substring inside a longer ASCII word
				if (/^[a-z0-9]+$/i.test(tok)) {
					const before = idx > 0 ? lower[idx - 1]! : ''
					const after = idx + tok.length < lower.length ? lower[idx + tok.length]! : ''
					if (/[a-z0-9]/i.test(before) || /[a-z0-9]/i.test(after)) continue
				}
				bestPos = idx
			}
		}
		if (bestPos < Infinity) {
			hits.push({ laneId: matcher.laneId, pos: bestPos })
		}
	}
	hits.sort((a, b) => a.pos - b.pos)
	return hits.map((h) => h.laneId)
}

function splitIntoSentences(text: string): string[] {
	const clean = stripMarkdownNoise(text)
	if (!clean) return []
	return clean
		.split(/(?<=[。！？.!?；;])\s+/)
		.flatMap((chunk) => chunk.split(/(?<=[。！？])(?=\S)/))
		.map((s) => s.trim())
		.filter((s) => s.length >= 4)
}

function buildSpeakerLanes(
	turns: readonly TranscriptTurn[],
	speakerLookup: SpeakerDisplayLookup,
	speakerOrderMap: ReadonlyMap<string, number>,
	locale: UiLocale,
): {
	lanes: PulseSpeakerLane[]
	rawSpeakerToLaneId: Map<string, string>
} {
	interface Bucket {
		id: string
		rawSpeakers: Set<string>
		primaryRaw: string
		track: AudioTrack
		displayName: string
		person: ResolvedPersonCardData | null
		turnCount: number
		totalDurationMs: number
		totalChars: number
		firstSeenIdx: number
		isUnknown: boolean
	}

	const buckets = new Map<string, Bucket>()
	for (let i = 0; i < turns.length; i++) {
		const turn = turns[i]!
		const resolved = speakerLookup.resolve(turn.speaker)
		const unknown = !resolved.person && isBareUnknownSpeaker(turn.speaker)
		const canonicalKey = resolved.person?.personId
			? `person:${resolved.person.personId}`
			: turn.track === 'mic' && (turn.speaker === '我' || turn.speaker === 'Me')
				? 'self'
				: resolved.isIdentified && resolved.displayName.trim()
					? `name:${resolved.displayName.trim().toLowerCase()}`
					: `raw:${turn.speaker.trim().toLowerCase()}`
		const durMs = Math.max(400, turn.endMs - turn.startMs)
		const chars = turn.text.trim().length
		const existing = buckets.get(canonicalKey)
		if (existing) {
			existing.rawSpeakers.add(turn.speaker)
			existing.turnCount += 1
			existing.totalDurationMs += durMs
			existing.totalChars += chars
		} else {
			buckets.set(canonicalKey, {
				id: canonicalKey,
				rawSpeakers: new Set([turn.speaker]),
				primaryRaw: turn.speaker,
				track: turn.track,
				displayName: resolved.displayName,
				person: resolved.person,
				turnCount: 1,
				totalDurationMs: durMs,
				totalChars: chars,
				firstSeenIdx: i,
				isUnknown: unknown,
			})
		}
	}

	const totalWeight = [...buckets.values()].reduce(
		(acc, b) => acc + Math.max(1, b.totalDurationMs),
		0,
	)

	// Named/identified speakers first by speaking share; bare unknown ('远端') placed last
	const sorted = [...buckets.values()].sort((a, b) => {
		if (a.isUnknown !== b.isUnknown) return a.isUnknown ? 1 : -1
		if (b.totalDurationMs !== a.totalDurationMs) return b.totalDurationMs - a.totalDurationMs
		if (b.turnCount !== a.turnCount) return b.turnCount - a.turnCount
		return a.firstSeenIdx - b.firstSeenIdx
	})

	const rawSpeakerToLaneId = new Map<string, string>()
	const primaryBuckets =
		sorted.length <= MAX_PULSE_LANES ? sorted : sorted.slice(0, MAX_PULSE_LANES - 1)
	const overflowBuckets = sorted.length <= MAX_PULSE_LANES ? [] : sorted.slice(MAX_PULSE_LANES - 1)

	const lanes: PulseSpeakerLane[] = primaryBuckets.map((b) => {
		for (const raw of b.rawSpeakers) rawSpeakerToLaneId.set(raw, b.id)
		const sharePct =
			totalWeight > 0 ? Math.max(1, Math.round((b.totalDurationMs / totalWeight) * 100)) : 0
		return {
			id: b.id,
			rawSpeakers: [...b.rawSpeakers],
			track: b.track,
			tone: resolveStageSpeakerTone(b.track, b.primaryRaw, speakerOrderMap),
			displayName: b.displayName,
			shortName: compactShortName(b.displayName),
			person: b.person,
			sharePct,
			turnCount: b.turnCount,
			totalDurationMs: b.totalDurationMs,
		}
	})

	if (overflowBuckets.length > 0) {
		const rawAll: string[] = []
		let turnCount = 0
		let totalDurationMs = 0
		for (const ob of overflowBuckets) {
			for (const raw of ob.rawSpeakers) {
				rawAll.push(raw)
				rawSpeakerToLaneId.set(raw, OTHER_LANE_ID)
			}
			turnCount += ob.turnCount
			totalDurationMs += ob.totalDurationMs
		}
		const sharePct =
			totalWeight > 0 ? Math.max(1, Math.round((totalDurationMs / totalWeight) * 100)) : 0
		const label =
			locale === 'en' ? `Others (${overflowBuckets.length})` : `其他 (${overflowBuckets.length})`
		lanes.push({
			id: OTHER_LANE_ID,
			rawSpeakers: rawAll,
			track: 'remote',
			tone: 'remote-12',
			displayName: label,
			shortName: locale === 'en' ? `+${overflowBuckets.length}` : '其他',
			person: null,
			sharePct,
			turnCount,
			totalDurationMs,
			isOther: true,
		})
	}

	return { lanes, rawSpeakerToLaneId }
}

/**
 * Compute continuous vertical subway capsule parts across rows for each lane,
 * bridging single-row silence gaps so sustained participation arcs stay visually intact.
 */
export function computeSubwayCapsules(
	rowCount: number,
	laneIds: readonly string[],
	activeMatrix: readonly ReadonlySet<string>[],
): PulseCapsulePart[][] {
	const result: PulseCapsulePart[][] = Array.from({ length: rowCount }, () =>
		new Array<PulseCapsulePart>(laneIds.length).fill('none'),
	)
	if (rowCount === 0 || laneIds.length === 0) return result

	for (let l = 0; l < laneIds.length; l++) {
		const laneId = laneIds[l]!
		const active = new Array<boolean>(rowCount)
		for (let r = 0; r < rowCount; r++) {
			active[r] = activeMatrix[r]!.has(laneId)
		}
		const filled = new Array<boolean>(rowCount)
		for (let r = 0; r < rowCount; r++) {
			filled[r] = active[r]! || (r > 0 && r < rowCount - 1 && active[r - 1]! && active[r + 1]!)
		}
		for (let r = 0; r < rowCount; r++) {
			if (!filled[r]) {
				result[r]![l] = 'none'
				continue
			}
			if (!active[r]) {
				result[r]![l] = 'bridge'
				continue
			}
			const hasPrev = r > 0 && filled[r - 1]!
			const hasNext = r < rowCount - 1 && filled[r + 1]!
			if (!hasPrev && !hasNext) result[r]![l] = 'single'
			else if (!hasPrev && hasNext) result[r]![l] = 'start'
			else if (hasPrev && hasNext) result[r]![l] = 'middle'
			else result[r]![l] = 'end'
		}
	}

	return result
}

function splitMarkdownEntries(content: string): string[] {
	const rawLines = content.replace(/\r\n/g, '\n').split('\n')
	const entries: string[] = []
	let buf: string[] = []
	const flush = () => {
		const joined = stripMarkdownNoise(buf.join(' '))
		buf = []
		if (joined) entries.push(joined)
	}
	for (const line of rawLines) {
		const trimmed = line.trim()
		if (!trimmed) {
			flush()
			continue
		}
		if (/^[-*•]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed) || /^#{1,6}\s+/.test(trimmed)) {
			flush()
			buf.push(trimmed)
			continue
		}
		buf.push(trimmed)
	}
	flush()
	if (entries.length <= 1) return entries
	// Merge tiny standalone lead-in headers (e.g. "访谈围绕以下展开：") onto the following entry
	const merged: string[] = []
	for (let i = 0; i < entries.length; i++) {
		const cur = entries[i]!
		if (cur.length < 24 && /[：:]$/.test(cur) && i + 1 < entries.length) {
			entries[i + 1] = `${cur} ${entries[i + 1]!}`
			continue
		}
		merged.push(cur)
	}
	return merged
}

function extractBlockTexts(block: WorkspaceBlock): string[] {
	if (block.type === 'markdown') {
		return splitMarkdownEntries(block.content)
	}
	if (block.type === 'list') {
		return block.items.map((it) => stripMarkdownNoise(it.text)).filter(Boolean)
	}
	if (block.type === 'diagram') {
		const cap = stripMarkdownNoise(block.caption)
		const steps = block.steps.map(stripMarkdownNoise).filter(Boolean).join(' → ')
		const merged = cap && steps ? `${cap}：${steps}` : cap || steps
		return merged ? [merged] : []
	}
	return []
}

function extractMatchTokens(text: string): string[] {
	const clean = text.toLowerCase()
	const tokens = new Set<string>()
	// English words >= 3 chars
	for (const m of clean.matchAll(/[a-z][a-z0-9_-]{2,}/g)) {
		tokens.add(m[0])
	}
	// CJK 2-char bigrams (skip common stop chars)
	const cjkRuns = clean.match(/[\u4e00-\u9fff]{2,}/g) ?? []
	for (const run of cjkRuns) {
		for (let i = 0; i < run.length - 1; i++) {
			tokens.add(run.slice(i, i + 2))
		}
	}
	return [...tokens]
}

function matchDecisionOrActionRowIndex(
	text: string,
	rowTokenSets: readonly ReadonlySet<string>[],
): number {
	const needle = extractMatchTokens(text)
	if (needle.length === 0) return -1
	let bestIdx = -1
	let bestScore = 0
	for (let i = 0; i < rowTokenSets.length; i++) {
		const hay = rowTokenSets[i]!
		let overlap = 0
		for (const tok of needle) {
			if (hay.has(tok)) overlap += 1
		}
		if (overlap > bestScore) {
			bestScore = overlap
			bestIdx = i
		}
	}
	return bestScore >= 3 ? bestIdx : -1
}

function buildOpinionsFromNode(input: {
	node: TimelineNode
	nodeStartMs: number
	windowTurns: readonly TranscriptTurn[]
	turnById: ReadonlyMap<string, TranscriptTurn>
	rawSpeakerToLaneId: ReadonlyMap<string, string>
	laneById: ReadonlyMap<string, PulseSpeakerLane>
	matchers: readonly LaneNameMatcher[]
}): PulseOpinionItem[] {
	const { node, nodeStartMs, windowTurns, turnById, rawSpeakerToLaneId, laneById, matchers } = input
	const items: PulseOpinionItem[] = []
	const coveredLanes = new Set<string>()

	const laneInfoFor = (laneId: string | undefined) => {
		if (!laneId) return null
		return laneById.get(laneId) ?? null
	}

	const firstTurnForLane = (laneId: string, preferredTurns: readonly TranscriptTurn[]) => {
		return (
			preferredTurns.find((t) => rawSpeakerToLaneId.get(t.speaker) === laneId) ??
			windowTurns.find((t) => rawSpeakerToLaneId.get(t.speaker) === laneId) ??
			preferredTurns[0] ??
			windowTurns[0] ??
			null
		)
	}

	const pushOpinion = (opts: {
		id: string
		laneIds: string[]
		text: string
		preferredTurns: readonly TranscriptTurn[]
		source: 'workspace' | 'transcript'
	}) => {
		const cleanDetail = stripMarkdownNoise(opts.text)
		if (!cleanDetail) return
		const uniqueLanes = [...new Set(opts.laneIds.filter((id) => laneById.has(id)))]
		const primaryLane = laneInfoFor(uniqueLanes[0])
		const matcher = primaryLane ? matchers.find((m) => m.laneId === primaryLane.id) : undefined
		const stripped = matcher ? stripLeadingSpeakerVerb(cleanDetail, matcher.tokens) : cleanDetail
		const anchorTurn = uniqueLanes[0]
			? firstTurnForLane(uniqueLanes[0], opts.preferredTurns)
			: (opts.preferredTurns[0] ?? windowTurns[0] ?? null)
		const startMs = anchorTurn?.startMs ?? nodeStartMs

		for (const lid of uniqueLanes) coveredLanes.add(lid)
		items.push({
			id: opts.id,
			laneIds: uniqueLanes,
			primarySpeakerName: primaryLane?.shortName ?? '',
			summary: truncateText(stripped, 64),
			detail: cleanDetail,
			timeLabel: anchorTurn?.at || formatDurationClock(Math.floor(startMs / 1000)),
			startMs,
			track: anchorTurn?.track ?? 'remote',
			turnId: anchorTurn?.id ?? null,
			source: opts.source,
		})
	}

	let opSeq = 0
	for (const block of node.blocks) {
		const anchoredTurns = block.anchors
			.map((aid) => turnById.get(aid))
			.filter((t): t is TranscriptTurn => Boolean(t))
		const blockTurns = anchoredTurns.length > 0 ? anchoredTurns : windowTurns

		// Rank speakers active in this block's anchors by char volume
		const blockLaneWeights = new Map<string, number>()
		for (const t of blockTurns) {
			const lid = rawSpeakerToLaneId.get(t.speaker)
			if (!lid) continue
			blockLaneWeights.set(lid, (blockLaneWeights.get(lid) ?? 0) + Math.max(1, t.text.length))
		}
		const rankedBlockLanes = [...blockLaneWeights.entries()]
			.sort((a, b) => b[1] - a[1])
			.map(([lid]) => lid)

		const blockTexts = extractBlockTexts(block)
		for (const rawText of blockTexts) {
			const sentences = splitIntoSentences(rawText)
			// Try per-speaker sentence grouping if distinct speakers are explicitly named across sentences
			const groups: Array<{ laneId: string; sentences: string[] }> = []
			const explicitLanes = new Set<string>()
			for (const sent of sentences) {
				const mentioned = findMentionedLaneIds(sent, matchers)
				const leadLane = mentioned[0]
				if (leadLane) {
					explicitLanes.add(leadLane)
					const prev = groups[groups.length - 1]
					if (prev && prev.laneId === leadLane) {
						prev.sentences.push(sent)
					} else {
						groups.push({ laneId: leadLane, sentences: [sent] })
					}
				} else if (groups.length > 0) {
					groups[groups.length - 1]!.sentences.push(sent)
				}
			}

			if (explicitLanes.size >= 2 && groups.length >= 2) {
				for (const g of groups) {
					pushOpinion({
						id: `${node.id}-op-${++opSeq}`,
						laneIds: [g.laneId],
						text: g.sentences.join(' '),
						preferredTurns: blockTurns,
						source: 'workspace',
					})
				}
			} else {
				const mentioned = findMentionedLaneIds(rawText, matchers)
				const primaryLanes =
					mentioned.length > 0
						? [...new Set([...mentioned, ...rankedBlockLanes.slice(0, 1)])]
						: rankedBlockLanes.slice(0, 2)
				pushOpinion({
					id: `${node.id}-op-${++opSeq}`,
					laneIds: primaryLanes,
					text: rawText,
					preferredTurns: blockTurns,
					source: 'workspace',
				})
			}
		}
	}

	// Ensure any other speaker who spoke substantially in this node's window gets represented
	const speakerTurnsByLane = new Map<string, TranscriptTurn[]>()
	for (const t of windowTurns) {
		const lid = rawSpeakerToLaneId.get(t.speaker)
		if (!lid) continue
		const lane = laneById.get(lid)
		if (lane?.isOther || isBareUnknownSpeaker(t.speaker)) continue
		const list = speakerTurnsByLane.get(lid)
		if (list) list.push(t)
		else speakerTurnsByLane.set(lid, [t])
	}
	for (const [lid, laneTurns] of speakerTurnsByLane) {
		if (coveredLanes.has(lid)) continue
		const totalChars = laneTurns.reduce((s, t) => s + t.text.trim().length, 0)
		if (totalChars < SECONDARY_SPEAKER_MIN_CHARS) continue
		const richestTurn = [...laneTurns].sort((a, b) => b.text.length - a.text.length)[0]!
		pushOpinion({
			id: `${node.id}-tr-${++opSeq}`,
			laneIds: [lid],
			text: richestTurn.text,
			preferredTurns: laneTurns,
			source: 'transcript',
		})
	}

	// Merge multiple items for the same single primary lane inside the same row if there are > 4 items
	items.sort((a, b) => a.startMs - b.startMs)
	return items
}

function buildOpinionsFromTurns(input: {
	rowId: string
	windowTurns: readonly TranscriptTurn[]
	rawSpeakerToLaneId: ReadonlyMap<string, string>
	laneById: ReadonlyMap<string, PulseSpeakerLane>
}): PulseOpinionItem[] {
	const { rowId, windowTurns, rawSpeakerToLaneId, laneById } = input
	const byLane = new Map<string, TranscriptTurn[]>()
	const order: string[] = []
	for (const t of windowTurns) {
		const lid = rawSpeakerToLaneId.get(t.speaker)
		if (!lid) continue
		if (!byLane.has(lid)) {
			byLane.set(lid, [])
			order.push(lid)
		}
		byLane.get(lid)!.push(t)
	}

	const items: PulseOpinionItem[] = []
	let seq = 0
	for (const lid of order) {
		const laneTurns = byLane.get(lid)!
		const lane = laneById.get(lid)
		const richest = [...laneTurns].sort((a, b) => b.text.length - a.text.length)[0]!
		const combined = laneTurns
			.map((t) => t.text.trim())
			.filter(Boolean)
			.join(' ')
		if (!combined) continue
		items.push({
			id: `${rowId}-tr-${++seq}`,
			laneIds: [lid],
			primarySpeakerName: lane?.shortName ?? '',
			summary: truncateText(richest.text.trim(), 64),
			detail: truncateText(combined, 280),
			timeLabel: laneTurns[0]!.at || formatDurationClock(Math.floor(laneTurns[0]!.startMs / 1000)),
			startMs: laneTurns[0]!.startMs,
			track: laneTurns[0]!.track,
			turnId: laneTurns[0]!.id,
			source: 'transcript',
		})
	}
	return items
}

/**
 * Pure, deterministic ViewModel builder for the Review Overview ("Crisp Pulse" subway timeline).
 * Zero network or LLM calls: derives multi-speaker vertical subway lanes, continuous participation
 * capsules, and per-speaker horizontal opinion chips directly from MeetingDetail.
 */
export function buildMeetingPulseModel(
	meeting: MeetingDetail,
	people: readonly PersonProfile[] = [],
	speakerOrderMap?: ReadonlyMap<string, number>,
	locale: UiLocale = 'zh',
): MeetingPulseModel {
	const turns = meeting.turns ?? []
	const entities = meeting.workspace.entities ?? []
	const speakerLookup = createSpeakerDisplayLookup(meeting.attendees ?? [], people, entities)

	const derivedOrderMap =
		speakerOrderMap ??
		(() => {
			const map = new Map<string, number>()
			let idx = 0
			for (const t of turns) {
				if (t.track === 'remote' && !map.has(t.speaker)) {
					map.set(t.speaker, idx++)
				}
			}
			return map
		})()

	const { lanes, rawSpeakerToLaneId } = buildSpeakerLanes(
		turns,
		speakerLookup,
		derivedOrderMap,
		locale,
	)
	const laneById = new Map(lanes.map((l) => [l.id, l]))
	const laneIds = lanes.map((l) => l.id)
	const matchers = buildLaneMatchers(lanes, entities)
	const turnById = new Map(turns.map((t) => [t.id, t]))

	const maxTurnEndMs = turns.reduce((m, t) => Math.max(m, t.endMs), 0)
	const totalDurationMs = Math.max(meeting.durationSec * 1000, maxTurnEndMs)

	const sortedChapters = [...(meeting.notes.chapters ?? [])].sort((a, b) => a.at - b.at)
	// Merge near-simultaneous chapters (< 15s apart, e.g. LLM timestamp jitter) into one station
	const chapters: Array<{ at: number; label: string }> = []
	for (const ch of sortedChapters) {
		const prev = chapters[chapters.length - 1]
		if (prev && ch.at - prev.at < 15) {
			if (!prev.label.includes(ch.label)) {
				prev.label = `${prev.label} · ${ch.label}`
			}
		} else {
			chapters.push({ at: ch.at, label: ch.label })
		}
	}
	const findChapterForMs = (ms: number): string | null => {
		const sec = ms / 1000
		let label: string | null = null
		for (const ch of chapters) {
			if (ch.at <= sec + 1) label = ch.label
			else break
		}
		return label
	}

	interface RawRowSpec {
		id: string
		topicTitle: string
		startMs: number
		endMs: number
		windowTurns: TranscriptTurn[]
		opinions: PulseOpinionItem[]
	}

	const rawRows: RawRowSpec[] = []
	let sourceKind: MeetingPulseModel['sourceKind'] = 'empty'

	// Source 1: AI-curated non-empty workspace.timelineNodes
	const validNodes = (meeting.workspace.timelineNodes ?? []).filter(
		(node) => node.blocks.length > 0,
	)

	const nodeEntries = validNodes
		.map((node, origIdx) => {
			const anchoredTurns = node.blocks
				.flatMap((b) => b.anchors)
				.map((id) => turnById.get(id))
				.filter((t): t is TranscriptTurn => Boolean(t))
			const parsedClock = parseClockTextToMs(node.time)
			const earliestAnchorMs =
				anchoredTurns.length > 0 ? Math.min(...anchoredTurns.map((t) => t.startMs)) : null
			const latestAnchorMs =
				anchoredTurns.length > 0 ? Math.max(...anchoredTurns.map((t) => t.endMs)) : null
			const startMs = parsedClock ?? earliestAnchorMs ?? origIdx * 60_000
			return { node, anchoredTurns, startMs, latestAnchorMs, origIdx }
		})
		.sort((a, b) => a.startMs - b.startMs || a.origIdx - b.origIdx)

	// Detect under-segmented workspace.timelineNodes (e.g. live LLM appended 18 min into one early 01:55 mega-node)
	// when notes.chapters provides far broader chronological coverage across the meeting.
	const lastNodeStartMs = nodeEntries.length > 0 ? nodeEntries[nodeEntries.length - 1]!.startMs : -1
	const laterChaptersAfterLastNode =
		lastNodeStartMs >= 0 ? chapters.filter((ch) => ch.at * 1000 > lastNodeStartMs + 45_000) : []
	const isWorkspaceUnderSegmented =
		nodeEntries.length > 0 &&
		turns.length > 0 &&
		chapters.length > nodeEntries.length &&
		laterChaptersAfterLastNode.length >= 2 &&
		totalDurationMs >= 180_000 &&
		totalDurationMs - lastNodeStartMs > totalDurationMs * 0.45

	if (nodeEntries.length > 0 && !isWorkspaceUnderSegmented) {
		sourceKind = 'workspace'
		for (let i = 0; i < nodeEntries.length; i++) {
			const cur = nodeEntries[i]!
			const nextStartMs =
				i + 1 < nodeEntries.length
					? nodeEntries[i + 1]!.startMs
					: Math.max(totalDurationMs, cur.startMs + 1000)
			const windowHiMs = Math.max(cur.latestAnchorMs ?? cur.startMs, nextStartMs)

			const windowTurnSet = new Map<string, TranscriptTurn>()
			for (const t of cur.anchoredTurns) windowTurnSet.set(t.id, t)
			for (const t of turns) {
				if (t.startMs >= cur.startMs && t.startMs < nextStartMs) {
					windowTurnSet.set(t.id, t)
				}
			}
			const windowTurns = [...windowTurnSet.values()].sort((a, b) => a.startMs - b.startMs)
			const endMs =
				windowTurns.length > 0
					? Math.max(...windowTurns.map((t) => t.endMs))
					: Math.max(cur.startMs, windowHiMs)

			const opinions = buildOpinionsFromNode({
				node: cur.node,
				nodeStartMs: cur.startMs,
				windowTurns,
				turnById,
				rawSpeakerToLaneId,
				laneById,
				matchers,
			})

			rawRows.push({
				id: cur.node.id,
				topicTitle: cur.node.title.trim() || findChapterForMs(cur.startMs) || cur.node.time,
				startMs: cur.startMs,
				endMs,
				windowTurns,
				opinions,
			})
		}
	} else if (chapters.length > 0 && turns.length > 0) {
		// Source 2: Notes chapters bucketing turns (also promoted when workspace.timelineNodes is under-segmented,
		// projecting curated workspace bullets onto their matching chapter rows so both timeline & summaries are rich).
		sourceKind = 'chapters'
		const chapterSpecs: Array<{
			rowId: string
			label: string
			startMs: number
			nextStartMs: number
			endMs: number
			windowTurns: TranscriptTurn[]
			tokens: Set<string>
			matchedWorkspaceBlocks: WorkspaceBlock[]
		}> = []
		for (let i = 0; i < chapters.length; i++) {
			const ch = chapters[i]!
			const startMs = ch.at * 1000
			const nextStartMs =
				i + 1 < chapters.length ? chapters[i + 1]!.at * 1000 : Number.POSITIVE_INFINITY
			const windowTurns = turns.filter((t) =>
				i === 0 ? t.startMs < nextStartMs : t.startMs >= startMs && t.startMs < nextStartMs,
			)
			if (windowTurns.length === 0 && chapters.length > 1) continue
			const endMs = windowTurns.length > 0 ? Math.max(...windowTurns.map((t) => t.endMs)) : startMs
			const rowId = `ch-${i + 1}`
			const combined = [ch.label, ...windowTurns.slice(0, 24).map((t) => t.text)].join(' ')
			chapterSpecs.push({
				rowId,
				label: ch.label,
				startMs,
				nextStartMs,
				endMs,
				windowTurns,
				tokens: new Set(extractMatchTokens(combined)),
				matchedWorkspaceBlocks: [],
			})
		}

		if (isWorkspaceUnderSegmented && chapterSpecs.length > 0) {
			const chapterTokenSets = chapterSpecs.map((c) => c.tokens)
			let wsEntrySeq = 0
			for (const entry of nodeEntries) {
				const isMegaNode =
					entry === nodeEntries[nodeEntries.length - 1] &&
					totalDurationMs - entry.startMs > totalDurationMs * 0.45
				for (const block of entry.node.blocks) {
					const texts = extractBlockTexts(block)
					const blockAnchors = block.anchors
						.map((aid) => turnById.get(aid))
						.filter((t): t is TranscriptTurn => Boolean(t))
					for (const text of texts) {
						let targetIdx = -1
						if (!isMegaNode) {
							const refMs = blockAnchors[0]?.startMs ?? entry.startMs
							targetIdx = chapterSpecs.findIndex(
								(c) => refMs >= c.startMs - 5_000 && refMs < c.nextStartMs,
							)
						}
						if (targetIdx < 0) {
							const needle = extractMatchTokens(text)
							let bestScore = 0
							for (let ci = 0; ci < chapterTokenSets.length; ci++) {
								const hay = chapterTokenSets[ci]!
								let score = 0
								for (const tok of needle) {
									if (hay.has(tok)) score += 1
								}
								if (score > bestScore) {
									bestScore = score
									targetIdx = ci
								}
							}
							if (bestScore < 2) targetIdx = -1
						}
						if (targetIdx >= 0) {
							const target = chapterSpecs[targetIdx]!
							const matchedAnchors = blockAnchors
								.filter((t) => t.startMs >= target.startMs && t.startMs < target.nextStartMs)
								.map((t) => t.id)
							target.matchedWorkspaceBlocks.push({
								id: `ws-proj-${++wsEntrySeq}`,
								type: 'markdown',
								content: text,
								anchors: matchedAnchors,
								revision: 1,
							})
						}
					}
				}
			}
		}

		for (const cs of chapterSpecs) {
			const opinions =
				cs.matchedWorkspaceBlocks.length > 0
					? buildOpinionsFromNode({
							node: {
								id: cs.rowId,
								time: formatDurationClock(Math.floor(cs.startMs / 1000)),
								title: cs.label,
								blocks: cs.matchedWorkspaceBlocks,
							},
							nodeStartMs: cs.startMs,
							windowTurns: cs.windowTurns,
							turnById,
							rawSpeakerToLaneId,
							laneById,
							matchers,
						})
					: buildOpinionsFromTurns({
							rowId: cs.rowId,
							windowTurns: cs.windowTurns,
							rawSpeakerToLaneId,
							laneById,
						})
			rawRows.push({
				id: cs.rowId,
				topicTitle: cs.label,
				startMs: cs.startMs,
				endMs: cs.endMs,
				windowTurns: cs.windowTurns,
				opinions,
			})
		}
	} else if (turns.length > 0) {
		// Source 3: Deterministic time/turn buckets when neither timelineNodes nor chapters exist
		sourceKind = 'turns'
		let bucketStartIdx = 0
		let bucketSeq = 0
		while (bucketStartIdx < turns.length) {
			const first = turns[bucketStartIdx]!
			let endIdx = bucketStartIdx + 1
			while (
				endIdx < turns.length &&
				endIdx - bucketStartIdx < FALLBACK_BUCKET_MAX_TURNS &&
				turns[endIdx]!.startMs - first.startMs < FALLBACK_BUCKET_MS
			) {
				endIdx += 1
			}
			const windowTurns = turns.slice(bucketStartIdx, endIdx)
			const rowId = `seg-${++bucketSeq}`
			const topicTitle = truncateText(windowTurns[0]!.text.trim(), 38)
			rawRows.push({
				id: rowId,
				topicTitle,
				startMs: first.startMs,
				endMs: windowTurns[windowTurns.length - 1]!.endMs,
				windowTurns,
				opinions: buildOpinionsFromTurns({
					rowId,
					windowTurns,
					rawSpeakerToLaneId,
					laneById,
				}),
			})
			bucketStartIdx = endIdx
		}
	}

	if (rawRows.length === 0) {
		return {
			meetingId: meeting.id,
			lanes,
			rows: [],
			totalTurns: turns.length,
			totalDurationMs,
			hasDecisionOrActionRows: false,
			sourceKind: 'empty',
		}
	}

	// Build active lane matrix & per-row turn counts per lane
	const activeMatrix: Set<string>[] = []
	const primaryMatrix: Set<string>[] = []
	const laneTurnCounts: Map<string, number>[] = []

	for (const rr of rawRows) {
		const active = new Set<string>()
		const primary = new Set<string>()
		const counts = new Map<string, number>()

		for (const t of rr.windowTurns) {
			const lid = rawSpeakerToLaneId.get(t.speaker)
			if (!lid) continue
			active.add(lid)
			counts.set(lid, (counts.get(lid) ?? 0) + 1)
		}
		for (const op of rr.opinions) {
			for (const lid of op.laneIds) {
				active.add(lid)
				primary.add(lid)
			}
		}
		activeMatrix.push(active)
		primaryMatrix.push(primary)
		laneTurnCounts.push(counts)
	}

	// Match decisions & actions onto their most relevant discussion row
	const rowTokenSets = rawRows.map((rr) => {
		const combined = [rr.topicTitle, ...rr.opinions.map((o) => o.detail)].join(' ')
		return new Set(extractMatchTokens(combined))
	})
	const decisionsByRow: string[][] = rawRows.map(() => [])
	const actionsByRow: ActionItem[][] = rawRows.map(() => [])

	for (const decision of meeting.notes.decisions ?? []) {
		const idx = matchDecisionOrActionRowIndex(decision, rowTokenSets)
		if (idx >= 0) decisionsByRow[idx]!.push(decision)
	}
	for (const action of meeting.notes.actions ?? []) {
		const idx = matchDecisionOrActionRowIndex(`${action.owner ?? ''} ${action.text}`, rowTokenSets)
		if (idx >= 0) actionsByRow[idx]!.push(action)
	}

	// Compute continuous subway capsules across rows
	const capsuleGrid = computeSubwayCapsules(rawRows.length, laneIds, activeMatrix)

	function selectInlineOpinions(
		opinions: readonly PulseOpinionItem[],
		limit: number,
	): PulseOpinionItem[] {
		if (opinions.length <= limit) return [...opinions]
		// Prefer showing distinct speakers first (workspace-curated before transcript excerpts)
		// so multi-speaker discussions visibly display multiple viewpoints on the same row.
		const picked: PulseOpinionItem[] = []
		const pickedIds = new Set<string>()
		const seenPrimaryLanes = new Set<string>()

		const passOrder = [
			(op: PulseOpinionItem) => op.source === 'workspace',
			(op: PulseOpinionItem) => op.source !== 'workspace',
		]
		for (const match of passOrder) {
			for (const op of opinions) {
				if (picked.length >= limit) break
				if (pickedIds.has(op.id) || !match(op)) continue
				const primary = op.laneIds[0] ?? ''
				if (primary && seenPrimaryLanes.has(primary)) continue
				if (primary) seenPrimaryLanes.add(primary)
				picked.push(op)
				pickedIds.add(op.id)
			}
		}
		for (const op of opinions) {
			if (picked.length >= limit) break
			if (pickedIds.has(op.id)) continue
			picked.push(op)
			pickedIds.add(op.id)
		}
		return picked.sort((a, b) => a.startMs - b.startMs)
	}

	let hasDecisionOrActionRows = false
	const rows: PulseTimelineRow[] = rawRows.map((rr, rIdx) => {
		const cells: PulseLaneCell[] = laneIds.map((laneId, lIdx) => ({
			laneId,
			active: activeMatrix[rIdx]!.has(laneId),
			primary: primaryMatrix[rIdx]!.has(laneId),
			capsule: capsuleGrid[rIdx]![lIdx]!,
			turnCount: laneTurnCounts[rIdx]!.get(laneId) ?? 0,
		}))
		const firstActiveLaneIndex = cells.findIndex((c) => c.active)
		const inlineOpinions = selectInlineOpinions(rr.opinions, MAX_INLINE_OPINIONS)
		const overflowCount = Math.max(0, rr.opinions.length - inlineOpinions.length)
		const linkedDecisions = decisionsByRow[rIdx]!
		const linkedActions = actionsByRow[rIdx]!
		if (linkedDecisions.length > 0 || linkedActions.length > 0) {
			hasDecisionOrActionRows = true
		}
		const primaryTurn = rr.opinions[0]?.turnId
			? (turnById.get(rr.opinions[0].turnId) ?? rr.windowTurns[0] ?? null)
			: (rr.windowTurns[0] ?? null)

		return {
			id: rr.id,
			index: rIdx,
			timeLabel: formatDurationClock(Math.floor(rr.startMs / 1000)),
			endTimeLabel: formatDurationClock(Math.floor(rr.endMs / 1000)),
			startMs: rr.startMs,
			endMs: rr.endMs,
			track: primaryTurn?.track ?? 'remote',
			primaryTurnId: primaryTurn?.id ?? null,
			topicTitle: rr.topicTitle,
			chapterLabel: findChapterForMs(rr.startMs),
			cells,
			firstActiveLaneIndex,
			opinions: rr.opinions,
			inlineOpinions,
			overflowCount,
			linkedDecisions,
			linkedActions,
			turnCount: rr.windowTurns.length,
		}
	})

	return {
		meetingId: meeting.id,
		lanes,
		rows,
		totalTurns: turns.length,
		totalDurationMs,
		hasDecisionOrActionRows,
		sourceKind,
	}
}

export function filterPulseRows(
	rows: readonly PulseTimelineRow[],
	options: PulseFilterOptions,
): readonly PulseTimelineRow[] {
	const focused = options.focusedLaneId ?? null
	const isolate = Boolean(options.isolateFocused && focused)
	const onlyKey = Boolean(options.onlyKeyMoments)
	const q = (options.query ?? '').trim().toLowerCase()

	if (!isolate && !onlyKey && !q) return rows

	return rows.filter((row) => {
		if (isolate && !row.cells.some((c) => c.laneId === focused && c.active)) {
			return false
		}
		if (onlyKey && row.linkedDecisions.length === 0 && row.linkedActions.length === 0) {
			return false
		}
		if (q) {
			const hay = [
				row.topicTitle,
				row.timeLabel,
				row.chapterLabel ?? '',
				...row.opinions.map((o) => `${o.primarySpeakerName} ${o.detail}`),
				...row.linkedDecisions,
				...row.linkedActions.map((a) => `${a.owner ?? ''} ${a.text}`),
			]
				.join(' ')
				.toLowerCase()
			if (!hay.includes(q)) return false
		}
		return true
	})
}
