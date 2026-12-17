import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
	MeetingResourceMetrics,
	MeetingScene,
	MeetingStatus,
	MeetingUsageSummary,
	RecordingMode,
	StatsDailyPoint,
	StatsMeetingRow,
	StatsRange,
	StatsSceneBreakdown,
	UsageCategory,
	UsageCategoryBreakdown,
	UsageEventInput,
	UsageEventRecord,
	UsageEventStatus,
	UsageModelBreakdown,
	UsageTotals,
	WorkspaceUsageOverview,
	WorkspaceUsageStats,
} from '../shared/types.ts'

export interface LlmTokenUsage {
	inputTokens: number
	outputTokens: number
	cachedTokens: number
	estimated: boolean
	httpRequests: number
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/

export function estimateTokenCount(text: string): number {
	const trimmed = text.trim()
	if (!trimmed) return 0
	let score = 0
	for (const ch of trimmed) {
		score += CJK_CHAR_RE.test(ch) ? 0.7 : 0.25
	}
	return Math.max(1, Math.round(score))
}

export function parseOpenAiUsage(
	raw: unknown,
	fallbackInputText: string,
	fallbackOutputText: string,
): LlmTokenUsage {
	if (raw && typeof raw === 'object') {
		const rec = raw as {
			prompt_tokens?: unknown
			completion_tokens?: unknown
			total_tokens?: unknown
			cached_tokens?: unknown
			prompt_tokens_details?: { cached_tokens?: unknown }
		}
		const hasPrompt = typeof rec.prompt_tokens === 'number' && Number.isFinite(rec.prompt_tokens)
		const hasComp =
			typeof rec.completion_tokens === 'number' && Number.isFinite(rec.completion_tokens)
		if (hasPrompt || hasComp) {
			const inputTokens = hasPrompt ? Math.max(0, Math.round(rec.prompt_tokens as number)) : 0
			const outputTokens = hasComp ? Math.max(0, Math.round(rec.completion_tokens as number)) : 0
			const detailCached = rec.prompt_tokens_details?.cached_tokens
			const rawCached =
				typeof detailCached === 'number' && Number.isFinite(detailCached)
					? detailCached
					: typeof rec.cached_tokens === 'number' && Number.isFinite(rec.cached_tokens)
						? rec.cached_tokens
						: 0
			return {
				inputTokens,
				outputTokens,
				cachedTokens: Math.max(0, Math.round(rawCached)),
				estimated: false,
				httpRequests: 1,
			}
		}
	}
	return {
		inputTokens: estimateTokenCount(fallbackInputText),
		outputTokens: estimateTokenCount(fallbackOutputText),
		cachedTokens: 0,
		estimated: true,
		httpRequests: 1,
	}
}

export function computeP95(values: readonly number[]): number {
	const clean = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b)
	if (clean.length === 0) return 0
	const idx = Math.min(clean.length - 1, Math.ceil(clean.length * 0.95) - 1)
	return Math.round(clean[idx] ?? 0)
}

export function computeRangeSinceIso(range: StatsRange, now = new Date()): string | null {
	if (range === 'all') return null
	const days = range === '7d' ? 7 : range === '90d' ? 90 : 30
	return new Date(now.getTime() - days * 86_400_000).toISOString()
}

function fileSizeIfExists(filePath: string): number {
	if (!existsSync(filePath)) return 0
	try {
		const st = statSync(filePath)
		return st.isFile() ? st.size : 0
	} catch {
		return 0
	}
}

function sumDirectoryBytes(dirPath: string): number {
	if (!existsSync(dirPath)) return 0
	let total = 0
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const full = join(dirPath, entry.name)
		if (entry.isDirectory()) {
			total += sumDirectoryBytes(full)
		} else if (entry.isFile()) {
			try {
				total += statSync(full).size
			} catch {
				// Ignore transient/unreadable artifact files
			}
		}
	}
	return total
}

export function measureMeetingDiskBytes(meetingDir: string): {
	micAudioBytes: number
	remoteAudioBytes: number
	audioBytes: number
	artifactBytes: number
} {
	const micWav = fileSizeIfExists(join(meetingDir, 'audio', 'mic.wav'))
	const micM4a = fileSizeIfExists(join(meetingDir, 'audio', 'mic.m4a'))
	const remoteWav = fileSizeIfExists(join(meetingDir, 'audio', 'remote.wav'))
	const remoteM4a = fileSizeIfExists(join(meetingDir, 'audio', 'remote.m4a'))
	const micAudioBytes = micWav + micM4a
	const remoteAudioBytes = remoteWav + remoteM4a
	const artifactBytes = sumDirectoryBytes(join(meetingDir, 'artifacts'))
	return {
		micAudioBytes,
		remoteAudioBytes,
		audioBytes: micAudioBytes + remoteAudioBytes,
		artifactBytes,
	}
}

function clampNonNegInt(n: number | undefined, fallback = 0): number {
	if (typeof n !== 'number' || !Number.isFinite(n)) return fallback
	return Math.max(0, Math.round(n))
}

function mapUsageRow(row: Record<string, unknown>): UsageEventRecord {
	return {
		id: String(row.id),
		meetingId: typeof row.meeting_id === 'string' && row.meeting_id ? row.meeting_id : null,
		category: String(row.category) as UsageCategory,
		operation: String(row.operation),
		provider: String(row.provider ?? ''),
		model: String(row.model ?? ''),
		status: (String(row.status ?? 'ok') as UsageEventStatus) || 'ok',
		requestCount: Number(row.request_count ?? 0),
		toolCalls: Number(row.tool_calls ?? 0),
		inputTokens: Number(row.input_tokens ?? 0),
		outputTokens: Number(row.output_tokens ?? 0),
		cachedTokens: Number(row.cached_tokens ?? 0),
		tokenEstimated: Number(row.token_estimated ?? 0) !== 0,
		inputChars: Number(row.input_chars ?? 0),
		outputChars: Number(row.output_chars ?? 0),
		audioMs: Number(row.audio_ms ?? 0),
		outputAudioMs: Number(row.output_audio_ms ?? 0),
		inputBytes: Number(row.input_bytes ?? 0),
		outputBytes: Number(row.output_bytes ?? 0),
		latencyMs: Number(row.latency_ms ?? 0),
		createdAt: String(row.created_at),
	}
}

export function recordUsageEvent(
	db: DatabaseSync,
	input: UsageEventInput,
): UsageEventRecord | null {
	const meetingId =
		typeof input.meetingId === 'string' && input.meetingId.trim() ? input.meetingId.trim() : null
	if (meetingId) {
		const exists = db.prepare('SELECT 1 FROM meetings WHERE id = ?').get(meetingId)
		if (!exists) return null
	}

	const record: UsageEventRecord = {
		id: `usg-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
		meetingId,
		category: input.category,
		operation: input.operation.trim() || 'call',
		provider: (input.provider ?? '').trim(),
		model: (input.model ?? '').trim(),
		status: input.status ?? 'ok',
		requestCount: clampNonNegInt(input.requestCount, 1),
		toolCalls: clampNonNegInt(input.toolCalls, 0),
		inputTokens: clampNonNegInt(input.inputTokens, 0),
		outputTokens: clampNonNegInt(input.outputTokens, 0),
		cachedTokens: clampNonNegInt(input.cachedTokens, 0),
		tokenEstimated: Boolean(input.tokenEstimated),
		inputChars: clampNonNegInt(input.inputChars, 0),
		outputChars: clampNonNegInt(input.outputChars, 0),
		audioMs: clampNonNegInt(input.audioMs, 0),
		outputAudioMs: clampNonNegInt(input.outputAudioMs, 0),
		inputBytes: clampNonNegInt(input.inputBytes, 0),
		outputBytes: clampNonNegInt(input.outputBytes, 0),
		latencyMs: clampNonNegInt(input.latencyMs, 0),
		createdAt: input.createdAt ?? new Date().toISOString(),
	}

	db.prepare(
		`INSERT INTO usage_events (
			id, meeting_id, category, operation, provider, model, status,
			request_count, tool_calls, input_tokens, output_tokens, cached_tokens, token_estimated,
			input_chars, output_chars, audio_ms, output_audio_ms, input_bytes, output_bytes,
			latency_ms, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		record.id,
		record.meetingId,
		record.category,
		record.operation,
		record.provider,
		record.model,
		record.status,
		record.requestCount,
		record.toolCalls,
		record.inputTokens,
		record.outputTokens,
		record.cachedTokens,
		record.tokenEstimated ? 1 : 0,
		record.inputChars,
		record.outputChars,
		record.audioMs,
		record.outputAudioMs,
		record.inputBytes,
		record.outputBytes,
		record.latencyMs,
		record.createdAt,
	)

	return record
}

function aggregateUsageRows(events: readonly UsageEventRecord[]): {
	totals: UsageTotals
	byCategory: UsageCategoryBreakdown[]
	byModel: UsageModelBreakdown[]
} {
	const catMap = new Map<UsageCategory, UsageCategoryBreakdown & { _latencyCount: number }>()
	const modelMap = new Map<
		string,
		UsageModelBreakdown & { _totalLatency: number; _latencyCount: number }
	>()

	let requests = 0
	let errors = 0
	let toolCalls = 0
	let inputTokens = 0
	let outputTokens = 0
	let cachedTokens = 0
	let hasEstimatedTokens = false
	let inputChars = 0
	let outputChars = 0
	let audioMs = 0
	let outputAudioMs = 0
	let inputBytes = 0
	let outputBytes = 0
	let totalLatencyMs = 0
	const latencySamples: number[] = []

	for (const ev of events) {
		const isError = ev.status === 'error' ? 1 : 0
		requests += ev.requestCount
		errors += isError
		toolCalls += ev.toolCalls
		inputTokens += ev.inputTokens
		outputTokens += ev.outputTokens
		cachedTokens += ev.cachedTokens
		if (ev.tokenEstimated && (ev.inputTokens > 0 || ev.outputTokens > 0)) {
			hasEstimatedTokens = true
		}
		inputChars += ev.inputChars
		outputChars += ev.outputChars
		audioMs += ev.audioMs
		outputAudioMs += ev.outputAudioMs
		inputBytes += ev.inputBytes
		outputBytes += ev.outputBytes
		totalLatencyMs += ev.latencyMs
		if (ev.latencyMs > 0) latencySamples.push(ev.latencyMs)

		let cat = catMap.get(ev.category)
		if (!cat) {
			cat = {
				category: ev.category,
				requests: 0,
				errors: 0,
				toolCalls: 0,
				inputTokens: 0,
				outputTokens: 0,
				cachedTokens: 0,
				totalTokens: 0,
				estimatedTokens: false,
				inputChars: 0,
				outputChars: 0,
				audioMs: 0,
				outputAudioMs: 0,
				inputBytes: 0,
				outputBytes: 0,
				totalLatencyMs: 0,
				avgLatencyMs: 0,
				maxLatencyMs: 0,
				_latencyCount: 0,
			}
			catMap.set(ev.category, cat)
		}
		cat.requests += ev.requestCount
		cat.errors += isError
		cat.toolCalls += ev.toolCalls
		cat.inputTokens += ev.inputTokens
		cat.outputTokens += ev.outputTokens
		cat.cachedTokens += ev.cachedTokens
		cat.totalTokens += ev.inputTokens + ev.outputTokens
		if (ev.tokenEstimated && (ev.inputTokens > 0 || ev.outputTokens > 0)) {
			cat.estimatedTokens = true
		}
		cat.inputChars += ev.inputChars
		cat.outputChars += ev.outputChars
		cat.audioMs += ev.audioMs
		cat.outputAudioMs += ev.outputAudioMs
		cat.inputBytes += ev.inputBytes
		cat.outputBytes += ev.outputBytes
		cat.totalLatencyMs += ev.latencyMs
		if (ev.latencyMs > 0) {
			cat._latencyCount += 1
			if (ev.latencyMs > cat.maxLatencyMs) cat.maxLatencyMs = ev.latencyMs
		}

		const modelKey = `${ev.provider}::${ev.model}::${ev.category}`
		let mod = modelMap.get(modelKey)
		if (!mod) {
			mod = {
				provider: ev.provider || 'unknown',
				model: ev.model || 'default',
				category: ev.category,
				requests: 0,
				errors: 0,
				inputTokens: 0,
				outputTokens: 0,
				cachedTokens: 0,
				totalTokens: 0,
				audioMs: 0,
				avgLatencyMs: 0,
				_totalLatency: 0,
				_latencyCount: 0,
			}
			modelMap.set(modelKey, mod)
		}
		mod.requests += ev.requestCount
		mod.errors += isError
		mod.inputTokens += ev.inputTokens
		mod.outputTokens += ev.outputTokens
		mod.cachedTokens += ev.cachedTokens
		mod.totalTokens += ev.inputTokens + ev.outputTokens
		mod.audioMs += ev.audioMs
		if (ev.latencyMs > 0) {
			mod._totalLatency += ev.latencyMs
			mod._latencyCount += 1
		}
	}

	const byCategory: UsageCategoryBreakdown[] = [...catMap.values()]
		.map(({ _latencyCount, ...rest }) => ({
			...rest,
			avgLatencyMs: _latencyCount > 0 ? Math.round(rest.totalLatencyMs / _latencyCount) : 0,
		}))
		.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)

	const byModel: UsageModelBreakdown[] = [...modelMap.values()]
		.map(({ _totalLatency, _latencyCount, ...rest }) => ({
			...rest,
			avgLatencyMs: _latencyCount > 0 ? Math.round(_totalLatency / _latencyCount) : 0,
		}))
		.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)

	const totals: UsageTotals = {
		requests,
		errors,
		toolCalls,
		inputTokens,
		outputTokens,
		cachedTokens,
		totalTokens: inputTokens + outputTokens,
		hasEstimatedTokens,
		inputChars,
		outputChars,
		audioMs,
		outputAudioMs,
		inputBytes,
		outputBytes,
		totalLatencyMs,
		avgLatencyMs:
			latencySamples.length > 0 ? Math.round(totalLatencyMs / latencySamples.length) : 0,
		p95LatencyMs: computeP95(latencySamples),
	}

	return { totals, byCategory, byModel }
}

export function getMeetingUsageSummary(
	db: DatabaseSync,
	rootDir: string,
	meetingId: string,
): MeetingUsageSummary | null {
	const meetingRow = db
		.prepare(
			`SELECT
				m.id, m.title, m.scene, m.status, m.mode, m.dir_name,
				m.duration_sec, m.turn_count, m.artifact_count, m.created_at,
				COALESCE(LENGTH(d.workspace_json), 0) AS workspace_chars,
				COALESCE(LENGTH(d.notes_json), 0) AS notes_chars
			 FROM meetings m
			 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
			 WHERE m.id = ?`,
		)
		.get(meetingId) as Record<string, unknown> | undefined
	if (!meetingRow) return null

	const turnAgg = db
		.prepare(
			`SELECT
				COUNT(*) AS turn_count,
				COALESCE(SUM(LENGTH(text)), 0) AS transcript_chars,
				COALESCE(SUM(CASE WHEN translation IS NOT NULL THEN LENGTH(translation) ELSE 0 END), 0) AS translation_chars
			 FROM transcript_turns
			 WHERE meeting_id = ?`,
		)
		.get(meetingId) as { turn_count: number; transcript_chars: number; translation_chars: number }

	const annCount = Number(
		(
			db.prepare('SELECT COUNT(*) AS c FROM annotations WHERE meeting_id = ?').get(meetingId) as {
				c: number
			}
		).c ?? 0,
	)

	const pluginRunCount = Number(
		(
			db
				.prepare('SELECT COUNT(*) AS c FROM plugin_run_meetings WHERE meeting_id = ?')
				.get(meetingId) as { c: number }
		).c ?? 0,
	)

	const disk = measureMeetingDiskBytes(join(rootDir, 'meetings', String(meetingRow.dir_name)))
	const resources: MeetingResourceMetrics = {
		durationSec: Number(meetingRow.duration_sec ?? 0),
		turnCount: Number(turnAgg.turn_count ?? meetingRow.turn_count ?? 0),
		transcriptChars: Number(turnAgg.transcript_chars ?? 0),
		translationChars: Number(turnAgg.translation_chars ?? 0),
		annotationCount: annCount,
		pluginRunCount,
		artifactCount: Number(meetingRow.artifact_count ?? 0),
		micAudioBytes: disk.micAudioBytes,
		remoteAudioBytes: disk.remoteAudioBytes,
		audioBytes: disk.audioBytes,
		artifactBytes: disk.artifactBytes,
		workspaceChars: Number(meetingRow.workspace_chars ?? 0),
		notesChars: Number(meetingRow.notes_chars ?? 0),
	}

	const eventRows = db
		.prepare('SELECT * FROM usage_events WHERE meeting_id = ? ORDER BY created_at DESC')
		.all(meetingId) as Array<Record<string, unknown>>
	const events = eventRows.map(mapUsageRow)
	const { totals, byCategory, byModel } = aggregateUsageRows(events)

	return {
		meetingId,
		title: String(meetingRow.title),
		scene: String(meetingRow.scene) as MeetingScene,
		status: String(meetingRow.status) as MeetingStatus,
		mode: String(meetingRow.mode) as RecordingMode,
		createdAt: String(meetingRow.created_at),
		resources,
		totals,
		byCategory,
		byModel,
		recentEvents: events.slice(0, 50),
	}
}

export function getWorkspaceUsageStats(
	db: DatabaseSync,
	rootDir: string,
	options?: {
		range?: StatsRange
		scene?: MeetingScene | null
		now?: Date
	},
): WorkspaceUsageStats {
	const range: StatsRange = options?.range ?? '30d'
	const scene = options?.scene ?? null
	const sinceIso = computeRangeSinceIso(range, options?.now)

	const meetingConds: string[] = []
	const meetingParams: SQLInputValue[] = []
	if (sinceIso) {
		meetingConds.push('m.created_at >= ?')
		meetingParams.push(sinceIso)
	}
	if (scene) {
		meetingConds.push('m.scene = ?')
		meetingParams.push(scene)
	}
	const meetingWhere = meetingConds.length > 0 ? `WHERE ${meetingConds.join(' AND ')}` : ''

	const meetingRows = db
		.prepare(
			`SELECT
				m.id, m.title, m.scene, m.status, m.mode, m.dir_name,
				m.duration_sec, m.turn_count, m.artifact_count, m.created_at
			 FROM meetings m
			 ${meetingWhere}
			 ORDER BY m.created_at DESC`,
		)
		.all(...meetingParams) as Array<Record<string, unknown>>

	const turnAggByMeeting = new Map<string, { transcriptChars: number; translationChars: number }>()
	const annCountByMeeting = new Map<string, number>()
	if (meetingRows.length > 0) {
		const matchedIds = meetingRows.map((r) => String(r.id))
		const chunkSize = 400
		for (let i = 0; i < matchedIds.length; i += chunkSize) {
			const slice = matchedIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const turnRows = db
				.prepare(
					`SELECT
						meeting_id,
						COALESCE(SUM(LENGTH(text)), 0) AS transcript_chars,
						COALESCE(SUM(CASE WHEN translation IS NOT NULL THEN LENGTH(translation) ELSE 0 END), 0) AS translation_chars
					 FROM transcript_turns
					 WHERE meeting_id IN (${placeholders})
					 GROUP BY meeting_id`,
				)
				.all(...slice) as Array<{
				meeting_id: string
				transcript_chars: number
				translation_chars: number
			}>
			for (const tr of turnRows) {
				turnAggByMeeting.set(tr.meeting_id, {
					transcriptChars: Number(tr.transcript_chars ?? 0),
					translationChars: Number(tr.translation_chars ?? 0),
				})
			}

			const annRows = db
				.prepare(
					`SELECT meeting_id, COUNT(*) AS ann_count
					 FROM annotations
					 WHERE meeting_id IN (${placeholders})
					 GROUP BY meeting_id`,
				)
				.all(...slice) as Array<{ meeting_id: string; ann_count: number }>
			for (const ar of annRows) {
				annCountByMeeting.set(ar.meeting_id, Number(ar.ann_count ?? 0))
			}
		}
	}

	const eventConds: string[] = []
	const eventParams: SQLInputValue[] = []
	if (sinceIso) {
		eventConds.push('ue.created_at >= ?')
		eventParams.push(sinceIso)
	}
	if (scene) {
		eventConds.push('m.scene = ?')
		eventParams.push(scene)
	}
	const eventWhere = eventConds.length > 0 ? `WHERE ${eventConds.join(' AND ')}` : ''
	const eventFrom = scene
		? 'FROM usage_events ue JOIN meetings m ON m.id = ue.meeting_id'
		: 'FROM usage_events ue'

	const eventRows = db
		.prepare(
			`SELECT ue.*
			 ${eventFrom}
			 ${eventWhere}
			 ORDER BY ue.created_at DESC`,
		)
		.all(...eventParams) as Array<Record<string, unknown>>

	const events = eventRows.map(mapUsageRow)
	const { totals, byCategory, byModel } = aggregateUsageRows(events)

	const eventAggByMeeting = new Map<
		string,
		{
			requests: number
			errors: number
			totalTokens: number
			audioMs: number
			latencySum: number
			latencyCount: number
		}
	>()

	const dailyMap = new Map<string, StatsDailyPoint>()
	const ensureDay = (day: string): StatsDailyPoint => {
		let pt = dailyMap.get(day)
		if (!pt) {
			pt = {
				date: day,
				meetings: 0,
				durationSec: 0,
				requests: 0,
				errors: 0,
				totalTokens: 0,
				audioMs: 0,
			}
			dailyMap.set(day, pt)
		}
		return pt
	}

	for (const ev of events) {
		const day = ev.createdAt.slice(0, 10)
		const pt = ensureDay(day)
		pt.requests += ev.requestCount
		if (ev.status === 'error') pt.errors += 1
		pt.totalTokens += ev.inputTokens + ev.outputTokens
		pt.audioMs += ev.audioMs

		if (ev.meetingId) {
			let ma = eventAggByMeeting.get(ev.meetingId)
			if (!ma) {
				ma = {
					requests: 0,
					errors: 0,
					totalTokens: 0,
					audioMs: 0,
					latencySum: 0,
					latencyCount: 0,
				}
				eventAggByMeeting.set(ev.meetingId, ma)
			}
			ma.requests += ev.requestCount
			if (ev.status === 'error') ma.errors += 1
			ma.totalTokens += ev.inputTokens + ev.outputTokens
			ma.audioMs += ev.audioMs
			if (ev.latencyMs > 0) {
				ma.latencySum += ev.latencyMs
				ma.latencyCount += 1
			}
		}
	}

	const sceneMap = new Map<MeetingScene, StatsSceneBreakdown>()
	let liveCount = 0
	let completedCount = 0
	let totalDurationSec = 0
	let totalTurns = 0
	let totalTranscriptChars = 0
	let totalTranslationChars = 0
	let totalAnnotations = 0
	let totalArtifacts = 0
	let totalAudioBytes = 0
	let totalArtifactBytes = 0

	const meetings: StatsMeetingRow[] = []

	for (const row of meetingRows) {
		const id = String(row.id)
		const mScene = String(row.scene) as MeetingScene
		const status = String(row.status) as MeetingStatus
		const durationSec = Number(row.duration_sec ?? 0)
		const turnCount = Number(row.turn_count ?? 0)
		const turnAgg = turnAggByMeeting.get(id)
		const transcriptChars = turnAgg?.transcriptChars ?? 0
		const translationChars = turnAgg?.translationChars ?? 0
		const annCount = annCountByMeeting.get(id) ?? 0
		const artifactCount = Number(row.artifact_count ?? 0)
		const createdAt = String(row.created_at)

		if (status === 'live' || status === 'paused') liveCount += 1
		if (status === 'completed') completedCount += 1
		totalDurationSec += durationSec
		totalTurns += turnCount
		totalTranscriptChars += transcriptChars
		totalTranslationChars += translationChars
		totalAnnotations += annCount
		totalArtifacts += artifactCount

		const disk = measureMeetingDiskBytes(join(rootDir, 'meetings', String(row.dir_name)))
		totalAudioBytes += disk.audioBytes
		totalArtifactBytes += disk.artifactBytes

		const day = createdAt.slice(0, 10)
		const pt = ensureDay(day)
		pt.meetings += 1
		pt.durationSec += durationSec

		const mUsage = eventAggByMeeting.get(id) ?? {
			requests: 0,
			errors: 0,
			totalTokens: 0,
			audioMs: 0,
			latencySum: 0,
			latencyCount: 0,
		}

		let sc = sceneMap.get(mScene)
		if (!sc) {
			sc = {
				scene: mScene,
				meetings: 0,
				durationSec: 0,
				transcriptChars: 0,
				requests: 0,
				totalTokens: 0,
			}
			sceneMap.set(mScene, sc)
		}
		sc.meetings += 1
		sc.durationSec += durationSec
		sc.transcriptChars += transcriptChars
		sc.requests += mUsage.requests
		sc.totalTokens += mUsage.totalTokens

		if (meetings.length < 200) {
			meetings.push({
				id,
				title: String(row.title),
				scene: mScene,
				status,
				mode: String(row.mode) as RecordingMode,
				durationSec,
				turnCount,
				transcriptChars,
				audioBytes: disk.audioBytes,
				artifactBytes: disk.artifactBytes,
				requests: mUsage.requests,
				errors: mUsage.errors,
				totalTokens: mUsage.totalTokens,
				audioMs: mUsage.audioMs,
				avgLatencyMs:
					mUsage.latencyCount > 0 ? Math.round(mUsage.latencySum / mUsage.latencyCount) : 0,
				createdAt,
			})
		}
	}

	const byScene = [...sceneMap.values()].sort(
		(a, b) => b.totalTokens - a.totalTokens || b.meetings - a.meetings,
	)
	const dailyTrend = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date))

	const overview: WorkspaceUsageOverview = {
		meetingsCount: meetingRows.length,
		liveCount,
		completedCount,
		totalDurationSec,
		totalTurns,
		totalTranscriptChars,
		totalTranslationChars,
		totalAnnotations,
		totalArtifacts,
		totalAudioBytes,
		totalArtifactBytes,
		...totals,
	}

	return {
		range,
		scene,
		sinceIso,
		overview,
		byCategory,
		byModel,
		byScene,
		dailyTrend,
		meetings,
	}
}
