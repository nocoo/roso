import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
	applyExternalContextUpdate,
	type ContextUpdateInput,
	canonicalJsonEqual,
	extractExternalSectionsPlainText,
	hasUnclosedCodeFence,
	isDataImageUrl,
	MAX_GLOSSARY_ADD_BATCH,
	MAX_MCP_RESOURCE_BYTES,
	MAX_METADATA_BYTES,
	mergeExternalContextSections,
	normalizeAttendance,
	normalizeAttendees,
	normalizeAvatarField,
	normalizeCandyTone,
	normalizeExternalKey,
	normalizePersonAliases,
	normalizeSeriesColor,
	normalizeUtcIso,
	OpenPlatformConflictError,
	OpenPlatformNotFoundError,
	OpenPlatformPayloadTooLargeError,
	OpenPlatformValidationError,
	parseAvatarImagePayload,
	parseExternalContextSections,
	pickNextSeriesColor,
	serializeExternalContextTail,
	shallowMergeMetadata,
	truncateUtf8WithNotice,
	validateExternalContextSections,
	validateScheduledRange,
} from '../shared/contextSections.ts'
import { mergeMeetingHotwords } from '../shared/meetingBrief.ts'
import type {
	ActionItem,
	AggregatedActionItem,
	AudioTrack,
	CandyAvatarTone,
	ExternalContextSection,
	LocalSyncBlobItem,
	LocalSyncInventory,
	LocalSyncMeetingItem,
	MeetingAttendance,
	MeetingAttendee,
	MeetingDetail,
	MeetingScene,
	MeetingSeries,
	MeetingStatus,
	MeetingSummary,
	MeetingSyncStatus,
	MeetingUsageSummary,
	PersonProfile,
	PluginRunRecord,
	PostMeetingNotes,
	ReasoningEffort,
	RecordingMode,
	RosoProgressState,
	SearchMatchSource,
	SearchScope,
	StatsRange,
	TagColor,
	TranscriptTurn,
	TranslationSettings,
	TurnParalinguistics,
	UsageEventInput,
	UsageEventRecord,
	UserAnnotation,
	VaultAiCitation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	VaultAiThreadSyncStatus,
	VaultAiToolTrace,
	VaultSearchHit,
	WorkspaceDocument,
	WorkspaceTag,
	WorkspaceUsageStats,
} from '../shared/types.ts'
import { MEETING_ATTENDANCES, SERIES_COLORS, TAG_COLORS } from '../shared/types.ts'
import {
	formatDefaultMeetingTitle,
	normalizeMeetingDescription,
	parseGlossaryMarkdown,
	serializeContextToMarkdown,
	serializeGlossaryMarkdown,
	serializeNotesToMarkdown,
	serializeTranscriptToMarkdown,
	serializeWorkspaceToMarkdown,
} from '../shared/workspaceMarkdown.ts'
import { getMeetingUsageSummary, getWorkspaceUsageStats, recordUsageEvent } from './usageStats.ts'
import {
	deleteMeetingFtsRow,
	deleteVaultAiFtsRow,
	extractNotesTextLines,
	extractWorkspaceTextLines,
	initializeVaultDatabase,
	rebuildMeetingFtsRow,
	rebuildVaultAiFtsRow,
} from './vaultSchema.ts'

const DEFAULT_GLOSSARY = [
	'Rosō',
	'Magpie',
	'group/workflow',
	'MAI-Transcribe-2.5',
	'roso.sqlite',
	'app.sqlite',
	'ScreenCaptureKit',
]

export interface CreateSeriesInput {
	name: string
	color?: TagColor
	description?: string
}

export interface UpdateSeriesInput {
	name?: string
	color?: TagColor
	description?: string
}

function parseJson<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== 'string' || !raw.trim()) return fallback
	try {
		return JSON.parse(raw) as T
	} catch {
		return fallback
	}
}

export interface MeetingAttendeeInput extends MeetingAttendee {
	avatarBase64?: string
	avatarMimeType?: string
}

export interface UpsertPersonInput {
	personId?: string
	name: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface UpdatePersonInput {
	name?: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface CreateMeetingInput {
	title?: string
	scene?: MeetingScene
	mode?: RecordingMode
	parentMeetingId?: string
	seriesId?: string
	tagIds?: string[]
	agenda?: string
	description?: string
	translation?: Partial<TranslationSettings>
	scheduledStartAt?: string
	scheduledEndAt?: string
	attendance?: MeetingAttendance
	externalKey?: string
	attendees?: MeetingAttendeeInput[]
	metadata?: Record<string, unknown>
}

export interface UpsertMeetingInput {
	externalKey: string
	title?: string
	scene?: MeetingScene
	mode?: RecordingMode
	seriesId?: string | null
	seriesName?: string
	tagIds?: string[]
	tagNames?: string[]
	agenda?: string
	description?: string
	scheduledStartAt?: string
	scheduledEndAt?: string
	attendance?: MeetingAttendance
	attendees?: MeetingAttendeeInput[]
	metadata?: Record<string, unknown>
}

export interface UpsertMeetingResult {
	created: boolean
	changed: boolean
	skippedFields: string[]
	meeting: MeetingSummary
}

export interface OpenMeetingPatchInput {
	title?: string
	scene?: MeetingScene
	description?: string
	agenda?: string
	mode?: RecordingMode
	seriesId?: string | null
	seriesName?: string
	tagIds?: string[]
	tagNames?: string[]
	scheduledStartAt?: string | null
	scheduledEndAt?: string | null
	attendance?: MeetingAttendance
	attendees?: MeetingAttendeeInput[]
	metadata?: Record<string, unknown>
	context?: ContextUpdateInput
}

export interface OpenMeetingPatchResult {
	changed: boolean
	skippedFields: string[]
	meeting: MeetingDetail
	contextSectionsCount?: number
}

export type MeetingIncludeSection =
	'meta' | 'context' | 'notes' | 'actions' | 'entities' | 'transcript'

export interface ProjectedMeetingResult {
	meeting: Partial<MeetingDetail> & MeetingSummary
	contextMarkdown?: string
	transcriptTotal: number
	transcriptOffset: number
	transcriptLimit: number
}

export interface SetActionStatusResult {
	changed: boolean
	workspaceUpdated: boolean
	notesUpdated: boolean
	meeting: MeetingDetail
}

export interface ListActionsOptions {
	status?: 'open' | 'done' | 'all'
	seriesId?: string
	owner?: string
	updatedSince?: string
	limit?: number
}

export interface ListMeetingsOptions {
	query?: string
	tagId?: string | null
	seriesId?: string | null
	status?: MeetingStatus | null
	scene?: MeetingScene | null
	syncStatus?: MeetingSyncStatus | 'unsynced' | null
	updatedSince?: string | null
	cursor?: string | null
	scheduledFrom?: string | null
	scheduledTo?: string | null
	externalKey?: string | null
	sort?: 'scheduled_asc' | 'updated_asc'
	limit?: number
	offset?: number
}

export interface MeetingsPage {
	meetings: MeetingSummary[]
	total: number
	hasMore: boolean
	nextCursor?: string
}

export interface VaultSqlMetrics {
	totalMeetings: number
	liveCount: number
	completedCount: number
	totalDurationSec: number
	totalTurns: number
	totalDecisions: number
	totalArtifacts: number
	seriesCount: number
	sceneBreakdown: Array<{ scene: MeetingScene; count: number }>
}

export type SyncEntityType = 'meeting' | 'tag' | 'series' | 'glossary' | 'vault_ai_thread'

export interface SyncEntityRow {
	entityType: SyncEntityType
	entityId: string
	cloudVersion: number
	dirty: boolean
	deletedAt: string | null
	contentSha256: string
	updatedAt: string
}

export interface SyncBlobRow {
	meetingId: string
	kind: 'audio' | 'artifact'
	slot: string
	sha256: string
	mimeType: string
	sizeBytes: number
	codec: string
	uploaded: boolean
	localRelPath: string
	updatedAt: string
}

export interface SyncedMeetingBlobRef {
	kind: 'audio' | 'artifact'
	slot: string
	sha256: string
	mimeType: string
	sizeBytes: number
	codec: string
	relPath?: string
}

export interface SyncedMeetingBundle {
	schemaVersion: 1
	meeting: MeetingSummary
	turns: TranscriptTurn[]
	workspace: WorkspaceDocument
	annotations: UserAnnotation[]
	notes: PostMeetingNotes
	pluginRuns: PluginRunRecord[]
	rosoProgress?: RosoProgressState
	externalContextSections?: ExternalContextSection[]
	blobs: SyncedMeetingBlobRef[]
}

export interface SyncedVaultAiThreadBundle {
	schemaVersion: 1
	thread: {
		id: string
		title: string
		pinned: boolean
		mode: VaultAiMode
		reasoningEffort: ReasoningEffort
		scope: VaultAiScope
		createdAt: string
		updatedAt: string
	}
	messages: VaultAiMessage[]
}

export interface VaultSyncMutationEvent {
	entityType: SyncEntityType
	entityId: string
	op: 'upsert' | 'delete'
	immediate: boolean
}

function slugifyTitle(title: string): string {
	const cleaned = title
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40)
	return cleaned || 'meeting'
}

function formatDirStamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`
}

const DEFAULT_TAG_PALETTE: readonly TagColor[] = [
	'rose',
	'amber',
	'teal',
	'blue',
	'violet',
	'slate',
]

function parseRosoProgress(raw: unknown): RosoProgressState | undefined {
	if (typeof raw !== 'string' || !raw.trim() || raw.trim() === '{}') return undefined
	try {
		const parsed = JSON.parse(raw) as Partial<RosoProgressState>
		if (!parsed || typeof parsed !== 'object') return undefined
		return {
			...(typeof parsed.lastProcessedTurnId === 'string' && parsed.lastProcessedTurnId
				? { lastProcessedTurnId: parsed.lastProcessedTurnId }
				: {}),
			lastProcessedTurnSeq:
				typeof parsed.lastProcessedTurnSeq === 'number' ? parsed.lastProcessedTurnSeq : 0,
			incrementalRunsSinceConsolidation:
				typeof parsed.incrementalRunsSinceConsolidation === 'number'
					? parsed.incrementalRunsSinceConsolidation
					: 0,
			turnsSinceConsolidation:
				typeof parsed.turnsSinceConsolidation === 'number' ? parsed.turnsSinceConsolidation : 0,
			charsSinceConsolidation:
				typeof parsed.charsSinceConsolidation === 'number' ? parsed.charsSinceConsolidation : 0,
			annotationsSinceConsolidation:
				typeof parsed.annotationsSinceConsolidation === 'number'
					? parsed.annotationsSinceConsolidation
					: 0,
			...(parsed.notesStale ? { notesStale: true } : {}),
			...(typeof parsed.lastRunAt === 'string' && parsed.lastRunAt
				? { lastRunAt: parsed.lastRunAt }
				: {}),
			...(typeof parsed.lastConsolidatedAt === 'string' && parsed.lastConsolidatedAt
				? { lastConsolidatedAt: parsed.lastConsolidatedAt }
				: {}),
		}
	} catch {
		return undefined
	}
}

const MEETING_SUMMARY_SELECT_COLS = `
	m.id, m.title, m.scene, m.status, m.mode, m.languages, m.dir_name,
	m.parent_meeting_id, p.title AS parent_title,
	m.series_id, s.name AS series_name, s.color AS series_color,
	m.agenda, m.description, m.duration_sec, m.artifact_count,
	m.snippet, m.overview, m.decisions_json, m.translation_json,
	m.source_device_id, m.source_device_name,
	m.scheduled_start_at, m.scheduled_end_at, m.attendance, m.external_key,
	m.attendees_json, m.metadata_json,
	se.cloud_version AS sync_cloud_version, se.dirty AS sync_dirty, se.updated_at AS sync_updated_at,
	m.created_at, m.updated_at
`

function mapTurnRow(row: Record<string, unknown>): TranscriptTurn {
	const turn: TranscriptTurn = {
		id: String(row.id),
		at: String(row.at_clock),
		track: (row.track === 'mic' ? 'mic' : 'remote') as AudioTrack,
		speaker: String(row.speaker),
		text: String(row.text),
		startMs: Number(row.start_ms),
		endMs: Number(row.end_ms),
		final: Number(row.is_final) !== 0,
	}
	if (typeof row.translation === 'string' && row.translation.length > 0) {
		turn.translation = row.translation
	}
	if (Number(row.refined) !== 0) turn.refined = true
	if (Number(row.overlap) !== 0) turn.overlap = true
	if (typeof row.paralinguistics_json === 'string' && row.paralinguistics_json) {
		try {
			turn.paralinguistics = JSON.parse(row.paralinguistics_json) as TurnParalinguistics
		} catch {
			// Ignore malformed optional paralinguistics JSON
		}
	}
	return turn
}

function mapAnnotationRow(row: Record<string, unknown>): UserAnnotation {
	return {
		id: String(row.id),
		meetingId: String(row.meeting_id),
		scope: String(row.scope) as UserAnnotation['scope'],
		targetId: String(row.target_id),
		quote: String(row.quote),
		note: String(row.note),
		status: String(row.status) as UserAnnotation['status'],
		...(typeof row.result === 'string' && row.result ? { result: row.result } : {}),
		createdAt: String(row.created_at),
	}
}

function escapeLike(raw: string): string {
	return `%${raw.replace(/[%_\\]/g, '\\$&')}%`
}

function buildTrigramQuery(raw: string): string | null {
	if ([...raw].length < 3) return null
	return `"${raw.replaceAll('"', '""')}"`
}

export function extractSearchExcerpt(text: string, query: string, maxLen = 96): string {
	const clean = text.replace(/\s+/g, ' ').trim()
	if (!clean) return ''
	const lower = clean.toLowerCase()
	const q = query.trim().toLowerCase()
	const idx = q ? lower.indexOf(q) : -1
	if (idx < 0) return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
	const half = Math.floor((maxLen - q.length) / 2)
	const start = Math.max(0, idx - Math.max(16, half))
	const end = Math.min(clean.length, start + maxLen)
	const prefix = start > 0 ? '…' : ''
	const suffix = end < clean.length ? '…' : ''
	return `${prefix}${clean.slice(start, end)}${suffix}`
}

function computeMeetingSyncStatus(
	status: MeetingStatus,
	cloudVersion: number,
	dirty: number | null,
): MeetingSyncStatus {
	if (status === 'live' || status === 'paused') return 'live'
	if (cloudVersion > 0) return dirty === 0 ? 'synced' : 'pending'
	return 'local'
}

export function isLocalOnlyPluginRun(run: PluginRunRecord): boolean {
	if (run.localOnly) return true
	return run.results.some((r) => r.kind === 'viewer' && r.localOnly !== false)
}

export function countPluginRunDeliverables(run: PluginRunRecord): number {
	const count = run.results.filter((r) => r.kind === 'file' || r.kind === 'viewer').length
	if (count > 0) return count
	return run.status === 'succeeded' ? 1 : 0
}

export class WorkspaceVault {
	readonly rootDir: string
	private readonly db: DatabaseSync
	private txDepth = 0
	private localDevice: { id: string; name: string }
	private readonly mutationListeners = new Set<(event: VaultSyncMutationEvent) => void>()
	private readonly syncMutationGen = new Map<string, number>()

	constructor(rootDir: string, options?: { localDevice?: { id: string; name: string } }) {
		this.rootDir = rootDir
		this.localDevice = {
			id: options?.localDevice?.id ?? '',
			name: options?.localDevice?.name ?? '',
		}
		mkdirSync(join(rootDir, '.roso'), { recursive: true })
		mkdirSync(join(rootDir, '.roso', 'avatars'), { recursive: true })
		mkdirSync(join(rootDir, 'meetings'), { recursive: true })
		mkdirSync(join(rootDir, 'profiles'), { recursive: true })
		mkdirSync(join(rootDir, 'plugins'), { recursive: true })
		mkdirSync(join(rootDir, 'artifacts'), { recursive: true })

		const glossaryPath = join(rootDir, 'glossary.md')
		if (!existsSync(glossaryPath)) {
			writeFileSync(glossaryPath, serializeGlossaryMarkdown(DEFAULT_GLOSSARY), 'utf8')
		}

		this.db = new DatabaseSync(join(rootDir, '.roso', 'roso.sqlite'))
		initializeVaultDatabase(this.db)
		this.failStaleRunningPluginRuns()
	}

	private avatarsDir(): string {
		const dir = join(this.rootDir, '.roso', 'avatars')
		mkdirSync(dir, { recursive: true })
		return dir
	}

	private removePersonAvatarFiles(personId: string): void {
		if (!/^[a-zA-Z0-9_-]+$/.test(personId)) return
		const dir = this.avatarsDir()
		for (const ext of ['png', 'jpg', 'webp', 'gif']) {
			const filePath = join(dir, `${personId}.${ext}`)
			if (existsSync(filePath)) {
				rmSync(filePath, { force: true })
			}
		}
	}

	private savePersonAvatarFile(
		personId: string,
		payload: { buffer: Buffer; mimeType: string; ext: string },
	): string {
		if (!/^[a-zA-Z0-9_-]+$/.test(personId)) {
			throw new OpenPlatformValidationError('INVALID_PERSON_ID', 'Invalid personId')
		}
		this.removePersonAvatarFiles(personId)
		const filePath = join(this.avatarsDir(), `${personId}.${payload.ext}`)
		writeFileSync(filePath, payload.buffer)
		const hash = createHash('sha256').update(payload.buffer).digest('hex').slice(0, 10)
		return `/api/people/${personId}/avatar?v=${hash}`
	}

	getPersonAvatarFile(personId: string): { buffer: Buffer; mimeType: string } | null {
		if (!/^[a-zA-Z0-9_-]+$/.test(personId)) return null
		const dir = this.avatarsDir()
		const candidates: Array<{ ext: string; mimeType: string }> = [
			{ ext: 'png', mimeType: 'image/png' },
			{ ext: 'jpg', mimeType: 'image/jpeg' },
			{ ext: 'webp', mimeType: 'image/webp' },
			{ ext: 'gif', mimeType: 'image/gif' },
		]
		for (const item of candidates) {
			const filePath = join(dir, `${personId}.${item.ext}`)
			if (existsSync(filePath)) {
				return { buffer: readFileSync(filePath), mimeType: item.mimeType }
			}
		}
		return null
	}

	setLocalDevice(device: { id: string; name: string }): void {
		this.localDevice = { id: device.id, name: device.name }
	}

	ensureMeetingSourceDevice(meetingId: string, deviceId: string, deviceName: string): void {
		if (!deviceId && !deviceName) return
		this.db
			.prepare(
				`UPDATE meetings
				 SET source_device_id = CASE WHEN source_device_id = '' THEN ? ELSE source_device_id END,
					 source_device_name = CASE WHEN source_device_name = '' THEN ? ELSE source_device_name END
				 WHERE id = ?`,
			)
			.run(deviceId, deviceName, meetingId)
	}

	private transaction<T>(fn: () => T): T {
		if (this.txDepth > 0) return fn()
		this.txDepth += 1
		this.db.exec('BEGIN IMMEDIATE')
		try {
			const result = fn()
			this.db.exec('COMMIT')
			return result
		} catch (err) {
			this.db.exec('ROLLBACK')
			throw err
		} finally {
			this.txDepth -= 1
		}
	}

	meetingDir(dirName: string): string {
		return join(this.rootDir, 'meetings', dirName)
	}

	audioPath(dirName: string, track: 'mic' | 'remote'): string {
		return join(this.meetingDir(dirName), 'audio', `${track}.wav`)
	}

	compressedAudioPath(dirName: string, track: 'mic' | 'remote'): string {
		return join(this.meetingDir(dirName), 'audio', `${track}.m4a`)
	}

	resolveLocalAudioFile(
		dirName: string,
		track: 'mic' | 'remote',
	): { filePath: string; mimeType: string; codec: 'wav' | 'm4a' } | null {
		const wav = this.audioPath(dirName, track)
		if (existsSync(wav)) return { filePath: wav, mimeType: 'audio/wav', codec: 'wav' }
		const m4a = this.compressedAudioPath(dirName, track)
		if (existsSync(m4a)) return { filePath: m4a, mimeType: 'audio/mp4', codec: 'm4a' }
		return null
	}

	onSyncMutation(listener: (event: VaultSyncMutationEvent) => void): () => void {
		this.mutationListeners.add(listener)
		return () => {
			this.mutationListeners.delete(listener)
		}
	}

	private syncKey(entityType: SyncEntityType, entityId: string): string {
		return `${entityType}:${entityId}`
	}

	getSyncMutationGen(entityType: SyncEntityType, entityId: string): number {
		return this.syncMutationGen.get(this.syncKey(entityType, entityId)) ?? 0
	}

	markEntitySyncDirty(entityType: SyncEntityType, entityId: string, immediate = false): void {
		this.markSyncDirty(entityType, entityId, 'upsert', immediate)
	}

	private markSyncDirty(
		entityType: SyncEntityType,
		entityId: string,
		op: 'upsert' | 'delete',
		immediate = false,
	): void {
		const key = this.syncKey(entityType, entityId)
		this.syncMutationGen.set(key, (this.syncMutationGen.get(key) ?? 0) + 1)
		const nowIso = new Date().toISOString()
		const deletedAt = op === 'delete' ? nowIso : null
		this.db
			.prepare(
				`INSERT INTO sync_entities (entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, updated_at)
				 VALUES (?, ?, 0, 1, ?, '', ?)
				 ON CONFLICT(entity_type, entity_id) DO UPDATE SET
					dirty = 1,
					deleted_at = excluded.deleted_at,
					updated_at = excluded.updated_at`,
			)
			.run(entityType, entityId, deletedAt, nowIso)
		for (const listener of this.mutationListeners) {
			listener({ entityType, entityId, op, immediate })
		}
	}

	getGlossary(): string[] {
		try {
			return parseGlossaryMarkdown(readFileSync(join(this.rootDir, 'glossary.md'), 'utf8'))
		} catch {
			return []
		}
	}

	setGlossary(terms: readonly string[]): string[] {
		const md = serializeGlossaryMarkdown(terms)
		writeFileSync(join(this.rootDir, 'glossary.md'), md, 'utf8')
		this.markSyncDirty('glossary', 'default', 'upsert')
		return parseGlossaryMarkdown(md)
	}

	addGlossaryTerm(term: string): string[] {
		const clean = term.trim()
		const current = this.getGlossary()
		if (!clean || current.includes(clean)) return current
		return this.setGlossary([...current, clean])
	}

	addGlossaryTerms(rawTerms: readonly string[]): { added: string[]; terms: string[] } {
		if (!Array.isArray(rawTerms)) {
			throw new OpenPlatformValidationError('INVALID_GLOSSARY_TERMS', 'terms must be an array')
		}
		if (rawTerms.length > MAX_GLOSSARY_ADD_BATCH) {
			throw new OpenPlatformPayloadTooLargeError(
				'GLOSSARY_BATCH_TOO_LARGE',
				`terms batch cannot exceed ${MAX_GLOSSARY_ADD_BATCH} items`,
			)
		}
		const cleanBatch: string[] = []
		for (const item of rawTerms) {
			const clean = typeof item === 'string' ? item.trim() : ''
			if (!clean || clean.length > 120 || /[\r\n]/.test(clean)) {
				throw new OpenPlatformValidationError(
					'INVALID_GLOSSARY_TERMS',
					'each glossary term must be a non-empty single line up to 120 characters',
				)
			}
			cleanBatch.push(clean)
		}
		const current = this.getGlossary()
		const seen = new Set(current)
		const added: string[] = []
		for (const term of cleanBatch) {
			if (seen.has(term)) continue
			seen.add(term)
			added.push(term)
		}
		if (added.length === 0) {
			return { added: [], terms: current }
		}
		const terms = this.setGlossary([...current, ...added])
		return { added, terms }
	}

	stats(): { meetingCount: number; turnCount: number } {
		const row = this.db
			.prepare(
				'SELECT COUNT(*) AS meeting_count, COALESCE(SUM(turn_count), 0) AS turn_count FROM meetings',
			)
			.get() as { meeting_count: number; turn_count: number }
		return {
			meetingCount: Number(row.meeting_count),
			turnCount: Number(row.turn_count),
		}
	}

	vaultMetrics(): VaultSqlMetrics {
		const agg = this.db
			.prepare(
				`
				SELECT
					COUNT(*) AS total_meetings,
					SUM(CASE WHEN status IN ('live', 'paused') THEN 1 ELSE 0 END) AS live_count,
					SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
					COALESCE(SUM(duration_sec), 0) AS total_duration_sec,
					COALESCE(SUM(turn_count), 0) AS total_turns,
					COALESCE(SUM(json_array_length(decisions_json)), 0) AS total_decisions,
					COALESCE(SUM(artifact_count), 0) AS total_artifacts
				FROM meetings
			`,
			)
			.get() as Record<string, unknown>

		const seriesRow = this.db.prepare('SELECT COUNT(*) AS c FROM meeting_series').get() as {
			c: number
		}

		const sceneRows = this.db
			.prepare('SELECT scene, COUNT(*) AS c FROM meetings GROUP BY scene ORDER BY c DESC')
			.all() as Array<{ scene: string; c: number }>

		return {
			totalMeetings: Number(agg.total_meetings ?? 0),
			liveCount: Number(agg.live_count ?? 0),
			completedCount: Number(agg.completed_count ?? 0),
			totalDurationSec: Number(agg.total_duration_sec ?? 0),
			totalTurns: Number(agg.total_turns ?? 0),
			totalDecisions: Number(agg.total_decisions ?? 0),
			totalArtifacts: Number(agg.total_artifacts ?? 0),
			seriesCount: Number(seriesRow.c ?? 0),
			sceneBreakdown: sceneRows.map((r) => ({
				scene: r.scene as MeetingScene,
				count: Number(r.c),
			})),
		}
	}

	listTags(): WorkspaceTag[] {
		const rows = this.db
			.prepare(
				'SELECT id, name, color, sort_order, created_at FROM tags ORDER BY sort_order ASC, created_at ASC',
			)
			.all() as Array<Record<string, unknown>>
		return rows.map((r) => ({
			id: String(r.id),
			name: String(r.name),
			color: (TAG_COLORS.includes(String(r.color) as TagColor)
				? String(r.color)
				: 'blue') as TagColor,
			sortOrder: Number(r.sort_order),
			createdAt: String(r.created_at),
		}))
	}

	createTag(input: { name: string; color?: TagColor }): WorkspaceTag {
		const clean = input.name.trim().slice(0, 32)
		if (!clean) throw new Error('Tag name cannot be empty')
		const existing = this.db
			.prepare(
				'SELECT id, name, color, sort_order, created_at FROM tags WHERE name = ? COLLATE NOCASE',
			)
			.get(clean) as Record<string, unknown> | undefined
		if (existing) {
			return {
				id: String(existing.id),
				name: String(existing.name),
				color: (TAG_COLORS.includes(String(existing.color) as TagColor)
					? String(existing.color)
					: 'blue') as TagColor,
				sortOrder: Number(existing.sort_order),
				createdAt: String(existing.created_at),
			}
		}

		const countRow = this.db
			.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(sort_order), 0) AS max_order FROM tags')
			.get() as { cnt: number; max_order: number }
		const color: TagColor =
			input.color && TAG_COLORS.includes(input.color)
				? input.color
				: (DEFAULT_TAG_PALETTE[Number(countRow.cnt) % DEFAULT_TAG_PALETTE.length] ?? 'blue')
		const tag: WorkspaceTag = {
			id: `tag-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
			name: clean,
			color,
			sortOrder: Number(countRow.max_order) + 1,
			createdAt: new Date().toISOString(),
		}
		this.db
			.prepare('INSERT INTO tags (id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?)')
			.run(tag.id, tag.name, tag.color, tag.sortOrder, tag.createdAt)
		this.markSyncDirty('tag', tag.id, 'upsert')
		return tag
	}

	updateTag(tagId: string, patch: { name?: string; color?: TagColor }): WorkspaceTag | null {
		const existingRow = this.db
			.prepare('SELECT id, name, color, sort_order, created_at FROM tags WHERE id = ?')
			.get(tagId) as Record<string, unknown> | undefined
		if (!existingRow) return null
		const existing: WorkspaceTag = {
			id: String(existingRow.id),
			name: String(existingRow.name),
			color: (TAG_COLORS.includes(String(existingRow.color) as TagColor)
				? String(existingRow.color)
				: 'blue') as TagColor,
			sortOrder: Number(existingRow.sort_order),
			createdAt: String(existingRow.created_at),
		}
		const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 32) : existing.name
		if (!nextName) throw new Error('Tag name cannot be empty')
		const conflict = this.db
			.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE AND id != ?')
			.get(nextName, tagId) as { id: string } | undefined
		if (conflict) throw new Error('Tag name already exists')
		const nextColor: TagColor =
			patch.color && TAG_COLORS.includes(patch.color) ? patch.color : existing.color
		this.db
			.prepare('UPDATE tags SET name = ?, color = ? WHERE id = ?')
			.run(nextName, nextColor, tagId)
		this.markSyncDirty('tag', tagId, 'upsert')
		return { ...existing, name: nextName, color: nextColor }
	}

	reorderTags(orderedIds: readonly string[]): WorkspaceTag[] {
		const current = this.listTags()
		const byId = new Map(current.map((t) => [t.id, t]))
		const seen = new Set<string>()
		const finalOrder: WorkspaceTag[] = []
		for (const id of orderedIds) {
			const tag = byId.get(id)
			if (tag && !seen.has(id)) {
				seen.add(id)
				finalOrder.push(tag)
			}
		}
		for (const tag of current) {
			if (!seen.has(tag.id)) finalOrder.push(tag)
		}
		this.transaction(() => {
			const stmt = this.db.prepare('UPDATE tags SET sort_order = ? WHERE id = ?')
			finalOrder.forEach((tag, index) => {
				stmt.run(index + 1, tag.id)
				this.markSyncDirty('tag', tag.id, 'upsert')
			})
		})
		return this.listTags()
	}

	deleteTag(tagId: string): boolean {
		const res = this.db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
		const deleted = Number(res.changes) > 0
		if (deleted) {
			this.markSyncDirty('tag', tagId, 'delete', true)
		}
		return deleted
	}

	resolveOrCreateTagIds(tagNames: readonly string[] | undefined): string[] {
		if (!tagNames || tagNames.length === 0) return []
		const ids: string[] = []
		const seen = new Set<string>()
		for (const raw of tagNames) {
			const clean = raw.trim().slice(0, 32)
			if (!clean) continue
			const key = clean.toLowerCase()
			if (seen.has(key)) continue
			seen.add(key)
			ids.push(this.createTag({ name: clean }).id)
		}
		return this.normalizeTagIds(ids)
	}

	listTagsWithCounts(): Array<WorkspaceTag & { meetingCount: number }> {
		const rows = this.db
			.prepare('SELECT tag_id, COUNT(*) AS cnt FROM meeting_tags GROUP BY tag_id')
			.all() as Array<{ tag_id: string; cnt: number }>
		const counts = new Map(rows.map((r) => [r.tag_id, Number(r.cnt)]))
		return this.listTags().map((t) => ({ ...t, meetingCount: counts.get(t.id) ?? 0 }))
	}

	private normalizeTagIds(tagIds: readonly string[] | undefined): string[] {
		if (!tagIds || tagIds.length === 0) return []
		const wanted = new Set(tagIds)
		return this.listTags()
			.filter((t) => wanted.has(t.id))
			.map((t) => t.id)
	}

	private replaceMeetingTags(meetingId: string, tagIds: readonly string[]): void {
		this.db.prepare('DELETE FROM meeting_tags WHERE meeting_id = ?').run(meetingId)
		if (tagIds.length === 0) return
		const stmt = this.db.prepare(
			'INSERT OR IGNORE INTO meeting_tags (meeting_id, tag_id) VALUES (?, ?)',
		)
		for (const tid of tagIds) {
			stmt.run(meetingId, tid)
		}
	}

	private loadTagIdsByMeetings(meetingIds: readonly string[]): Map<string, string[]> {
		const map = new Map<string, string[]>()
		if (meetingIds.length === 0) return map
		// Chunk IN clauses to stay comfortably under SQLite's parameter limit (even for 5,000 meetings)
		const chunkSize = 400
		for (let i = 0; i < meetingIds.length; i += chunkSize) {
			const slice = meetingIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const rows = this.db
				.prepare(
					`SELECT mt.meeting_id, mt.tag_id
					 FROM meeting_tags mt
					 JOIN tags t ON t.id = mt.tag_id
					 WHERE mt.meeting_id IN (${placeholders})
					 ORDER BY t.sort_order ASC, t.created_at ASC`,
				)
				.all(...slice) as Array<{ meeting_id: string; tag_id: string }>
			for (const row of rows) {
				const list = map.get(row.meeting_id)
				if (list) {
					list.push(row.tag_id)
				} else {
					map.set(row.meeting_id, [row.tag_id])
				}
			}
		}
		return map
	}

	private mapSeriesRow(r: Record<string, unknown>): MeetingSeries {
		const rawColor = typeof r.color === 'string' ? r.color : ''
		const color: TagColor = (SERIES_COLORS as readonly string[]).includes(rawColor)
			? (rawColor as TagColor)
			: 'violet'
		const createdAt = String(r.created_at)
		const updatedAt = typeof r.updated_at === 'string' && r.updated_at ? r.updated_at : createdAt
		return {
			id: String(r.id),
			name: String(r.name),
			color,
			description: typeof r.description === 'string' ? r.description : '',
			createdAt,
			updatedAt,
		}
	}

	listSeries(): MeetingSeries[] {
		const rows = this.db
			.prepare(
				'SELECT id, name, color, description, created_at, updated_at FROM meeting_series ORDER BY created_at DESC',
			)
			.all() as Array<Record<string, unknown>>
		return rows.map((r) => this.mapSeriesRow(r))
	}

	getSeries(seriesId: string): MeetingSeries | null {
		const row = this.db
			.prepare(
				'SELECT id, name, color, description, created_at, updated_at FROM meeting_series WHERE id = ?',
			)
			.get(seriesId) as Record<string, unknown> | undefined
		return row ? this.mapSeriesRow(row) : null
	}

	createSeries(input: string | CreateSeriesInput): MeetingSeries {
		const rawName = typeof input === 'string' ? input : input.name
		const clean = rawName.trim().slice(0, 80)
		if (!clean) {
			throw new OpenPlatformValidationError('INVALID_SERIES_NAME', 'Series name cannot be empty')
		}
		const existing = this.db
			.prepare(
				'SELECT id, name, color, description, created_at, updated_at FROM meeting_series WHERE name = ? COLLATE NOCASE',
			)
			.get(clean) as Record<string, unknown> | undefined
		if (existing) {
			return this.mapSeriesRow(existing)
		}

		const requestedColor = typeof input === 'string' ? undefined : input.color
		const color: TagColor =
			requestedColor !== undefined
				? normalizeSeriesColor(requestedColor)
				: pickNextSeriesColor(this.listSeries().map((s) => s.color))
		const description =
			typeof input === 'string' ? '' : (input.description ?? '').trim().slice(0, 1000)
		const nowIso = new Date().toISOString()
		const series: MeetingSeries = {
			id: `ser-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
			name: clean,
			color,
			description,
			createdAt: nowIso,
			updatedAt: nowIso,
		}
		this.db
			.prepare(
				'INSERT INTO meeting_series (id, name, color, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
			)
			.run(
				series.id,
				series.name,
				series.color,
				series.description,
				series.createdAt,
				series.updatedAt,
			)
		this.markSyncDirty('series', series.id, 'upsert')
		return series
	}

	updateSeries(seriesId: string, patch: UpdateSeriesInput): MeetingSeries | null {
		const existing = this.getSeries(seriesId)
		if (!existing) return null

		let nextName = existing.name
		if (patch.name !== undefined) {
			const clean = patch.name.trim().slice(0, 80)
			if (!clean) {
				throw new OpenPlatformValidationError('INVALID_SERIES_NAME', 'Series name cannot be empty')
			}
			const conflict = this.db
				.prepare('SELECT id FROM meeting_series WHERE name = ? COLLATE NOCASE AND id != ?')
				.get(clean, seriesId) as { id: string } | undefined
			if (conflict) {
				throw new OpenPlatformConflictError(
					'SERIES_NAME_CONFLICT',
					`Meeting series '${clean}' already exists`,
				)
			}
			nextName = clean
		}

		const nextColor = patch.color !== undefined ? normalizeSeriesColor(patch.color) : existing.color
		const nextDescription =
			patch.description !== undefined
				? patch.description.trim().slice(0, 1000)
				: existing.description

		if (
			nextName === existing.name &&
			nextColor === existing.color &&
			nextDescription === existing.description
		) {
			return existing
		}

		const updatedAt = new Date().toISOString()
		this.db
			.prepare(
				'UPDATE meeting_series SET name = ?, color = ?, description = ?, updated_at = ? WHERE id = ?',
			)
			.run(nextName, nextColor, nextDescription, updatedAt, seriesId)
		this.markSyncDirty('series', seriesId, 'upsert')
		return {
			...existing,
			name: nextName,
			color: nextColor,
			description: nextDescription,
			updatedAt,
		}
	}

	deleteSeries(seriesId: string): boolean {
		const res = this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(seriesId)
		const deleted = Number(res.changes) > 0
		if (deleted) {
			this.markSyncDirty('series', seriesId, 'delete', true)
		}
		return deleted
	}

	listSeriesWithCounts(): Array<MeetingSeries & { meetingCount: number }> {
		const rows = this.db
			.prepare(
				'SELECT series_id, COUNT(*) AS cnt FROM meetings WHERE series_id IS NOT NULL GROUP BY series_id',
			)
			.all() as Array<{ series_id: string; cnt: number }>
		const counts = new Map(rows.map((r) => [r.series_id, Number(r.cnt)]))
		return this.listSeries().map((s) => ({ ...s, meetingCount: counts.get(s.id) ?? 0 }))
	}

	mergeSeries(
		sourceSeriesId: string,
		targetSeriesId: string,
	): { target: MeetingSeries; movedMeetingIds: string[] } {
		if (sourceSeriesId === targetSeriesId) {
			throw new OpenPlatformValidationError(
				'SERIES_MERGE_SELF',
				'Cannot merge a meeting series into itself',
			)
		}
		const source = this.getSeries(sourceSeriesId)
		if (!source) {
			throw new OpenPlatformNotFoundError(
				'SERIES_NOT_FOUND',
				`Source meeting series not found: ${sourceSeriesId}`,
			)
		}
		const target = this.getSeries(targetSeriesId)
		if (!target) {
			throw new OpenPlatformNotFoundError(
				'SERIES_NOT_FOUND',
				`Target meeting series not found: ${targetSeriesId}`,
			)
		}
		const movedRows = this.db
			.prepare('SELECT id FROM meetings WHERE series_id = ?')
			.all(sourceSeriesId) as Array<{ id: string }>
		const movedMeetingIds = movedRows.map((r) => r.id)
		const nowIso = new Date().toISOString()

		this.transaction(() => {
			if (movedMeetingIds.length > 0) {
				this.db
					.prepare('UPDATE meetings SET series_id = ?, updated_at = ? WHERE series_id = ?')
					.run(targetSeriesId, nowIso, sourceSeriesId)
				for (const meetingId of movedMeetingIds) {
					this.refreshFtsForMeeting(meetingId)
					this.markSyncDirty('meeting', meetingId, 'upsert')
				}
			}
			this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(sourceSeriesId)
			this.markSyncDirty('series', sourceSeriesId, 'delete', true)
		})

		for (const meetingId of movedMeetingIds) {
			const updated = this.getMeetingSummary(meetingId)
			if (updated) {
				this.writeMeetingMetaAndContext(updated, this.loadAnnotationsForMeeting(meetingId))
			}
		}

		return {
			target: (this.getSeries(targetSeriesId) ?? target) as MeetingSeries,
			movedMeetingIds,
		}
	}

	private mapPersonRow(
		row: Record<string, unknown>,
		meetingCounts?: ReadonlyMap<string, number>,
	): PersonProfile {
		const id = String(row.id)
		const aliases = parseJson<string[]>(row.aliases_json, [])
		const avatar = String(row.avatar ?? '').trim()
		const title = String(row.title ?? '').trim()
		const background = String(row.background ?? '').trim()
		const email = String(row.email ?? '').trim()
		const rawColor = String(row.color ?? '').trim()
		return {
			id,
			name: String(row.name),
			aliases: Array.isArray(aliases) ? aliases : [],
			...(avatar ? { avatar } : {}),
			...(title ? { title } : {}),
			...(background ? { background } : {}),
			...(email ? { email } : {}),
			...(rawColor ? { color: rawColor as CandyAvatarTone } : {}),
			...(meetingCounts ? { meetingCount: meetingCounts.get(id) ?? 0 } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		}
	}

	private computePersonMeetingCounts(): Map<string, number> {
		const counts = new Map<string, number>()
		const rows = this.db
			.prepare("SELECT attendees_json FROM meetings WHERE attendees_json != '[]'")
			.all() as Array<{ attendees_json: string }>
		for (const row of rows) {
			const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
			const seen = new Set<string>()
			for (const att of attendees) {
				if (att?.personId && !seen.has(att.personId)) {
					seen.add(att.personId)
					counts.set(att.personId, (counts.get(att.personId) ?? 0) + 1)
				}
			}
		}
		return counts
	}

	listPeople(query?: string): PersonProfile[] {
		const counts = this.computePersonMeetingCounts()
		const rows = this.db
			.prepare(
				`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
				 FROM people
				 ORDER BY updated_at DESC, name COLLATE NOCASE ASC`,
			)
			.all() as Array<Record<string, unknown>>
		const all = rows.map((row) => this.mapPersonRow(row, counts))
		const q = query?.trim().toLowerCase()
		if (!q) return all
		return all.filter((p) => {
			const haystack = [p.name, ...p.aliases, p.title ?? '', p.background ?? '', p.email ?? '']
				.join('\n')
				.toLowerCase()
			return haystack.includes(q)
		})
	}

	getPerson(personId: string): PersonProfile | null {
		const row = this.db
			.prepare(
				`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
				 FROM people
				 WHERE id = ?`,
			)
			.get(personId) as Record<string, unknown> | undefined
		if (!row) return null
		return this.mapPersonRow(row, this.computePersonMeetingCounts())
	}

	private findMatchingPersonRow(criteria: {
		personId?: string
		email?: string
		name?: string
	}): PersonProfile | null {
		if (criteria.personId?.trim()) {
			const byId = this.getPerson(criteria.personId.trim())
			if (byId) return byId
		}
		const cleanEmail = criteria.email?.trim()
		if (cleanEmail) {
			const row = this.db
				.prepare(
					`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
					 FROM people
					 WHERE email = ? COLLATE NOCASE
					 LIMIT 1`,
				)
				.get(cleanEmail) as Record<string, unknown> | undefined
			if (row) return this.mapPersonRow(row)
		}
		const cleanName = criteria.name?.trim()
		if (cleanName) {
			const byExactName = this.db
				.prepare(
					`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
					 FROM people
					 WHERE name = ? COLLATE NOCASE
					 LIMIT 1`,
				)
				.get(cleanName) as Record<string, unknown> | undefined
			if (byExactName) return this.mapPersonRow(byExactName)

			const lower = cleanName.toLowerCase()
			const aliasCandidates = this.db
				.prepare(
					`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
					 FROM people
					 WHERE aliases_json != '[]'`,
				)
				.all() as Array<Record<string, unknown>>
			for (const row of aliasCandidates) {
				const profile = this.mapPersonRow(row)
				if (profile.aliases.some((a) => a.toLowerCase() === lower)) {
					return profile
				}
			}
		}
		return null
	}

	private resolvePersonAvatarValue(
		personId: string,
		input: {
			avatar?: string | null
			avatarBase64?: string
			avatarMimeType?: string
		},
		currentAvatar: string | undefined,
	): string | undefined {
		if (input.avatarBase64?.trim()) {
			const payload = parseAvatarImagePayload({
				base64: input.avatarBase64,
				mimeType: input.avatarMimeType,
			})
			return this.savePersonAvatarFile(personId, payload)
		}
		if (input.avatar === null) {
			this.removePersonAvatarFiles(personId)
			return undefined
		}
		if (input.avatar === undefined) {
			return currentAvatar
		}
		const normalized = normalizeAvatarField(input.avatar, 'avatar')
		if (!normalized) {
			this.removePersonAvatarFiles(personId)
			return undefined
		}
		if (isDataImageUrl(normalized)) {
			const payload = parseAvatarImagePayload({ dataUrl: normalized })
			return this.savePersonAvatarFile(personId, payload)
		}
		if (currentAvatar?.startsWith('/api/people/') && !normalized.startsWith('/api/people/')) {
			this.removePersonAvatarFiles(personId)
		}
		return normalized
	}

	private propagatePersonToMeetings(person: PersonProfile): void {
		const rows = this.db
			.prepare('SELECT id, attendees_json FROM meetings WHERE attendees_json LIKE ?')
			.all(`%${person.id}%`) as Array<{ id: string; attendees_json: string }>
		for (const row of rows) {
			const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
			let changed = false
			const next = attendees.map((att) => {
				if (att.personId !== person.id) return att
				const updated: MeetingAttendee = {
					personId: person.id,
					name: person.name,
					...(person.avatar ? { avatar: person.avatar } : {}),
					...(person.title ? { title: person.title } : {}),
					...(person.background
						? { background: person.background }
						: att.background
							? { background: att.background }
							: {}),
					...(person.email ? { email: person.email } : {}),
				}
				if (!canonicalJsonEqual(att, updated)) {
					changed = true
				}
				return updated
			})
			if (changed) {
				const nowIso = new Date().toISOString()
				this.db
					.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
					.run(JSON.stringify(next), nowIso, row.id)
				this.refreshFtsForMeeting(row.id)
				const summary = this.getMeetingSummary(row.id)
				if (summary) {
					writeFileSync(
						join(this.meetingDir(summary.dirName), 'meta.json'),
						`${JSON.stringify(summary, null, 2)}\n`,
						'utf8',
					)
				}
				this.markSyncDirty('meeting', row.id, 'upsert')
			}
		}
	}

	upsertPerson(input: UpsertPersonInput): {
		created: boolean
		changed: boolean
		person: PersonProfile
	} {
		const cleanName = input.name.trim()
		if (!cleanName || cleanName.length > 120) {
			throw new OpenPlatformValidationError('INVALID_PERSON_NAME', 'name must be 1..120 characters')
		}
		const cleanTitle = input.title !== undefined ? input.title.trim().slice(0, 256) : undefined
		const cleanBackground =
			input.background !== undefined ? input.background.trim().slice(0, 1000) : undefined
		const cleanEmail = input.email !== undefined ? input.email.trim().slice(0, 256) : undefined
		const cleanColor =
			input.color === null
				? null
				: input.color !== undefined
					? normalizeCandyTone(input.color)
					: undefined

		const existing = this.findMatchingPersonRow({
			personId: input.personId,
			email: cleanEmail,
			name: cleanName,
		})

		const nowIso = new Date().toISOString()
		if (!existing) {
			const id = `per-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
			const aliases =
				input.aliases !== undefined ? normalizePersonAliases(input.aliases, cleanName) : []
			const avatar = this.resolvePersonAvatarValue(
				id,
				{
					avatar: input.avatar,
					avatarBase64: input.avatarBase64,
					avatarMimeType: input.avatarMimeType,
				},
				undefined,
			)
			this.db
				.prepare(
					`INSERT INTO people (id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					cleanName,
					JSON.stringify(aliases),
					avatar ?? '',
					cleanTitle ?? '',
					cleanBackground ?? '',
					cleanEmail ?? '',
					cleanColor ?? '',
					nowIso,
					nowIso,
				)
			const created = this.getPerson(id) as PersonProfile
			return { created: true, changed: true, person: created }
		}

		const mergedAliases =
			input.aliases !== undefined
				? normalizePersonAliases([...existing.aliases, ...input.aliases], cleanName)
				: cleanName.toLowerCase() !== existing.name.toLowerCase()
					? normalizePersonAliases([...existing.aliases, existing.name], cleanName)
					: existing.aliases
		const nextAvatar = this.resolvePersonAvatarValue(
			existing.id,
			{
				avatar: input.avatar,
				avatarBase64: input.avatarBase64,
				avatarMimeType: input.avatarMimeType,
			},
			existing.avatar,
		)
		const nextTitle = cleanTitle !== undefined ? cleanTitle : (existing.title ?? '')
		const nextBackground =
			cleanBackground !== undefined ? cleanBackground : (existing.background ?? '')
		const nextEmail =
			cleanEmail !== undefined
				? existing.email && cleanEmail.toLowerCase() === existing.email.toLowerCase()
					? existing.email
					: cleanEmail
				: (existing.email ?? '')
		const nextColor =
			cleanColor === null ? '' : cleanColor !== undefined ? cleanColor : (existing.color ?? '')

		const changed =
			cleanName !== existing.name ||
			!canonicalJsonEqual(existing.aliases, mergedAliases) ||
			(nextAvatar ?? '') !== (existing.avatar ?? '') ||
			nextTitle !== (existing.title ?? '') ||
			nextBackground !== (existing.background ?? '') ||
			nextEmail !== (existing.email ?? '') ||
			nextColor !== (existing.color ?? '')

		if (!changed) {
			return {
				created: false,
				changed: false,
				person: this.getPerson(existing.id) as PersonProfile,
			}
		}

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE people
					 SET name = ?, aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, color = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					cleanName,
					JSON.stringify(mergedAliases),
					nextAvatar ?? '',
					nextTitle,
					nextBackground,
					nextEmail,
					nextColor,
					nowIso,
					existing.id,
				)
			const updated = this.getPerson(existing.id) as PersonProfile
			this.propagatePersonToMeetings(updated)
		})
		return { created: false, changed: true, person: this.getPerson(existing.id) as PersonProfile }
	}

	updatePerson(personId: string, patch: UpdatePersonInput): PersonProfile | null {
		const existing = this.getPerson(personId)
		if (!existing) return null

		const nextName = patch.name !== undefined ? patch.name.trim() : existing.name
		if (!nextName || nextName.length > 120) {
			throw new OpenPlatformValidationError('INVALID_PERSON_NAME', 'name must be 1..120 characters')
		}
		const nextAliases =
			patch.aliases !== undefined
				? normalizePersonAliases(patch.aliases, nextName)
				: normalizePersonAliases(existing.aliases, nextName)
		const nextTitle =
			patch.title !== undefined ? patch.title.trim().slice(0, 256) : (existing.title ?? '')
		const nextBackground =
			patch.background !== undefined
				? patch.background.trim().slice(0, 1000)
				: (existing.background ?? '')
		const nextEmail =
			patch.email !== undefined ? patch.email.trim().slice(0, 256) : (existing.email ?? '')
		const nextColor =
			patch.color === null
				? ''
				: patch.color !== undefined
					? normalizeCandyTone(patch.color)
					: (existing.color ?? '')
		const nextAvatar = this.resolvePersonAvatarValue(
			existing.id,
			{
				avatar: patch.avatar,
				avatarBase64: patch.avatarBase64,
				avatarMimeType: patch.avatarMimeType,
			},
			existing.avatar,
		)

		const changed =
			nextName !== existing.name ||
			!canonicalJsonEqual(existing.aliases, nextAliases) ||
			(nextAvatar ?? '') !== (existing.avatar ?? '') ||
			nextTitle !== (existing.title ?? '') ||
			nextBackground !== (existing.background ?? '') ||
			nextEmail !== (existing.email ?? '') ||
			nextColor !== (existing.color ?? '')

		if (!changed) return existing

		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE people
					 SET name = ?, aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, color = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextName,
					JSON.stringify(nextAliases),
					nextAvatar ?? '',
					nextTitle,
					nextBackground,
					nextEmail,
					nextColor,
					nowIso,
					existing.id,
				)
			const updated = this.getPerson(existing.id) as PersonProfile
			this.propagatePersonToMeetings(updated)
		})
		return this.getPerson(existing.id)
	}

	deletePerson(personId: string): boolean {
		const existing = this.getPerson(personId)
		if (!existing) return false
		this.transaction(() => {
			this.db.prepare('DELETE FROM people WHERE id = ?').run(personId)
			const rows = this.db
				.prepare('SELECT id, attendees_json FROM meetings WHERE attendees_json LIKE ?')
				.all(`%${personId}%`) as Array<{ id: string; attendees_json: string }>
			for (const row of rows) {
				const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
				let changed = false
				const next = attendees.map((att) => {
					if (att.personId !== personId) return att
					changed = true
					const rest: MeetingAttendee = {
						name: att.name,
						...(att.title ? { title: att.title } : {}),
						...(att.background ? { background: att.background } : {}),
						...(att.email ? { email: att.email } : {}),
						...(att.avatar && !att.avatar.startsWith(`/api/people/${personId}/`)
							? { avatar: att.avatar }
							: {}),
					}
					return rest
				})
				if (changed) {
					this.db
						.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
						.run(JSON.stringify(next), new Date().toISOString(), row.id)
					const summary = this.getMeetingSummary(row.id)
					if (summary) {
						writeFileSync(
							join(this.meetingDir(summary.dirName), 'meta.json'),
							`${JSON.stringify(summary, null, 2)}\n`,
							'utf8',
						)
					}
				}
			}
		})
		this.removePersonAvatarFiles(personId)
		return true
	}

	mergePeople(sourceId: string, targetId: string): PersonProfile {
		if (sourceId === targetId) {
			throw new OpenPlatformValidationError(
				'INVALID_MERGE',
				'Cannot merge a person into themselves',
			)
		}
		const source = this.getPerson(sourceId)
		const target = this.getPerson(targetId)
		if (!source || !target) {
			throw new OpenPlatformNotFoundError('PERSON_NOT_FOUND', 'Source or target person not found')
		}

		const mergedAliases = normalizePersonAliases(
			[...target.aliases, source.name, ...source.aliases],
			target.name,
		)
		let mergedAvatar = target.avatar
		if (!mergedAvatar && source.avatar) {
			if (source.avatar.startsWith(`/api/people/${sourceId}/`)) {
				const srcFile = this.getPersonAvatarFile(sourceId)
				if (srcFile) {
					const ext =
						srcFile.mimeType.split('/')[1] === 'jpeg'
							? 'jpg'
							: (srcFile.mimeType.split('/')[1] ?? 'png')
					mergedAvatar = this.savePersonAvatarFile(targetId, {
						buffer: srcFile.buffer,
						mimeType: srcFile.mimeType,
						ext,
					})
				}
			} else {
				mergedAvatar = source.avatar
			}
		}
		const mergedTitle = target.title || source.title || ''
		const mergedBackground = target.background || source.background || ''
		const mergedEmail = target.email || source.email || ''
		const mergedColor = target.color || source.color || ''
		const nowIso = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE people
					 SET aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, color = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					JSON.stringify(mergedAliases),
					mergedAvatar ?? '',
					mergedTitle,
					mergedBackground,
					mergedEmail,
					mergedColor,
					nowIso,
					targetId,
				)

			const rows = this.db
				.prepare('SELECT id, attendees_json FROM meetings WHERE attendees_json LIKE ?')
				.all(`%${sourceId}%`) as Array<{ id: string; attendees_json: string }>
			const updatedTarget = this.getPerson(targetId) as PersonProfile
			for (const row of rows) {
				const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
				const deduped: MeetingAttendee[] = []
				const seenTarget = new Set<string>()
				for (const att of attendees) {
					const pid = att.personId === sourceId ? targetId : att.personId
					if (pid === targetId) {
						if (seenTarget.has(targetId)) continue
						seenTarget.add(targetId)
						deduped.push({
							personId: targetId,
							name: updatedTarget.name,
							...(updatedTarget.avatar ? { avatar: updatedTarget.avatar } : {}),
							...(updatedTarget.title ? { title: updatedTarget.title } : {}),
							...(att.background || updatedTarget.background
								? { background: att.background || updatedTarget.background }
								: {}),
							...(updatedTarget.email ? { email: updatedTarget.email } : {}),
						})
					} else {
						deduped.push(att)
					}
				}
				this.db
					.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
					.run(JSON.stringify(deduped), nowIso, row.id)
				this.refreshFtsForMeeting(row.id)
				const summary = this.getMeetingSummary(row.id)
				if (summary) {
					writeFileSync(
						join(this.meetingDir(summary.dirName), 'meta.json'),
						`${JSON.stringify(summary, null, 2)}\n`,
						'utf8',
					)
				}
				this.markSyncDirty('meeting', row.id, 'upsert')
			}

			this.db.prepare('DELETE FROM people WHERE id = ?').run(sourceId)
		})
		this.removePersonAvatarFiles(sourceId)
		return this.getPerson(targetId) as PersonProfile
	}

	resolveAndSyncMeetingAttendees(rawAttendees: readonly MeetingAttendeeInput[]): MeetingAttendee[] {
		const normalized = normalizeAttendees(rawAttendees)
		const out: MeetingAttendee[] = []
		const nowIso = new Date().toISOString()

		for (let i = 0; i < normalized.length; i += 1) {
			const att = normalized[i] as MeetingAttendee
			const raw = rawAttendees[i]
			const avatarBase64 =
				raw && typeof raw === 'object' && typeof raw.avatarBase64 === 'string'
					? raw.avatarBase64
					: undefined
			const avatarMimeType =
				raw && typeof raw === 'object' && typeof raw.avatarMimeType === 'string'
					? raw.avatarMimeType
					: undefined

			const existing = this.findMatchingPersonRow({
				personId: att.personId,
				email: att.email,
				name: att.name,
			})

			if (!existing) {
				const id = `per-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
				const avatar = this.resolvePersonAvatarValue(
					id,
					{
						avatar: att.avatar,
						avatarBase64,
						avatarMimeType,
					},
					undefined,
				)
				this.db
					.prepare(
						`INSERT INTO people (id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at)
						 VALUES (?, ?, '[]', ?, ?, ?, ?, '', ?, ?)`,
					)
					.run(
						id,
						att.name,
						avatar ?? '',
						att.title ?? '',
						att.background ?? '',
						att.email ?? '',
						nowIso,
						nowIso,
					)
				out.push({
					personId: id,
					name: att.name,
					...(avatar ? { avatar } : {}),
					...(att.title ? { title: att.title } : {}),
					...(att.background ? { background: att.background } : {}),
					...(att.email ? { email: att.email } : {}),
				})
				continue
			}

			const incomingAvatar =
				avatarBase64 || att.avatar
					? this.resolvePersonAvatarValue(
							existing.id,
							{ avatar: att.avatar, avatarBase64, avatarMimeType },
							existing.avatar,
						)
					: existing.avatar
			const nextDirAvatar = incomingAvatar ?? existing.avatar ?? ''
			const nextDirTitle = existing.title || att.title || ''
			const nextDirBg = existing.background || att.background || ''
			const nextDirEmail = existing.email || att.email || ''
			const nextAliases =
				att.name.toLowerCase() !== existing.name.toLowerCase() &&
				!existing.aliases.some((a) => a.toLowerCase() === att.name.toLowerCase())
					? normalizePersonAliases([...existing.aliases, att.name], existing.name)
					: existing.aliases

			if (
				nextDirAvatar !== (existing.avatar ?? '') ||
				nextDirTitle !== (existing.title ?? '') ||
				nextDirBg !== (existing.background ?? '') ||
				nextDirEmail !== (existing.email ?? '') ||
				!canonicalJsonEqual(existing.aliases, nextAliases)
			) {
				this.db
					.prepare(
						`UPDATE people
						 SET aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, updated_at = ?
						 WHERE id = ?`,
					)
					.run(
						JSON.stringify(nextAliases),
						nextDirAvatar,
						nextDirTitle,
						nextDirBg,
						nextDirEmail,
						nowIso,
						existing.id,
					)
			}

			const finalAvatar = incomingAvatar || existing.avatar
			const finalTitle = att.title || existing.title
			const finalBg = att.background || existing.background
			const finalEmail = att.email || existing.email

			out.push({
				personId: existing.id,
				name: existing.name,
				...(finalAvatar ? { avatar: finalAvatar } : {}),
				...(finalTitle ? { title: finalTitle } : {}),
				...(finalBg ? { background: finalBg } : {}),
				...(finalEmail ? { email: finalEmail } : {}),
			})
		}

		return out
	}

	linkPersonToMeeting(meetingId: string, personId: string): MeetingDetail | null {
		const existing = this.getMeetingSummary(meetingId)
		if (!existing) return null
		const person = this.getPerson(personId)
		if (!person) {
			throw new OpenPlatformNotFoundError('PERSON_NOT_FOUND', `Person not found: ${personId}`)
		}
		const current = existing.attendees ?? []
		const idx = current.findIndex(
			(a) =>
				a.personId === person.id ||
				a.name.trim().toLowerCase() === person.name.trim().toLowerCase() ||
				(person.email && a.email?.trim().toLowerCase() === person.email.trim().toLowerCase()),
		)
		const linkedEntry: MeetingAttendee = {
			personId: person.id,
			name: person.name,
			...(person.avatar ? { avatar: person.avatar } : {}),
			...(person.title ? { title: person.title } : {}),
			...(idx >= 0 && current[idx]?.background
				? { background: current[idx]?.background }
				: person.background
					? { background: person.background }
					: {}),
			...(person.email ? { email: person.email } : {}),
		}
		const next = [...current]
		if (idx >= 0) {
			next[idx] = linkedEntry
		} else {
			next.push(linkedEntry)
		}
		if (canonicalJsonEqual(current, next)) {
			return this.getMeeting(meetingId)
		}
		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
				.run(JSON.stringify(next), nowIso, meetingId)
			this.refreshFtsForMeeting(meetingId)
			const updated = this.getMeetingSummary(meetingId) as MeetingSummary
			writeFileSync(
				join(this.meetingDir(updated.dirName), 'meta.json'),
				`${JSON.stringify(updated, null, 2)}\n`,
				'utf8',
			)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})
		return this.getMeeting(meetingId)
	}

	updateMeetingAiHotwords(
		meetingId: string,
		hotwords: readonly string[],
		fingerprint?: string,
	): MeetingSummary | null {
		const existing = this.getMeetingSummary(meetingId)
		if (!existing) return null
		const cleaned = mergeMeetingHotwords([hotwords], 60)
		const prevHotwords = Array.isArray(existing.metadata?.aiHotwords)
			? existing.metadata.aiHotwords
			: []
		const prevFingerprint =
			typeof existing.metadata?.aiHotwordsFingerprint === 'string'
				? existing.metadata.aiHotwordsFingerprint
				: undefined
		const nextFingerprint = fingerprint ?? prevFingerprint
		if (
			canonicalJsonEqual(prevHotwords, cleaned) &&
			(fingerprint === undefined || prevFingerprint === nextFingerprint)
		) {
			return existing
		}
		const nowIso = new Date().toISOString()
		const buildPatch = (terms: string[]): Record<string, unknown> => ({
			aiHotwords: terms,
			...(nextFingerprint ? { aiHotwordsFingerprint: nextFingerprint } : {}),
			aiHotwordsUpdatedAt: nowIso,
		})
		let mergedMeta: Record<string, unknown>
		try {
			mergedMeta = shallowMergeMetadata(
				existing.metadata,
				buildPatch(cleaned),
				MAX_METADATA_BYTES,
			).merged
		} catch {
			// If external metadata is already near MAX_METADATA_BYTES, keep a compact subset without failing
			mergedMeta = shallowMergeMetadata(
				existing.metadata,
				buildPatch(cleaned.slice(0, 15)),
				MAX_METADATA_BYTES,
			).merged
		}
		this.transaction(() => {
			this.db
				.prepare('UPDATE meetings SET metadata_json = ?, updated_at = ? WHERE id = ?')
				.run(JSON.stringify(mergedMeta), nowIso, meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})
		const updated = this.getMeetingSummary(meetingId) as MeetingSummary
		writeFileSync(
			join(this.meetingDir(updated.dirName), 'meta.json'),
			`${JSON.stringify(updated, null, 2)}\n`,
			'utf8',
		)
		return updated
	}

	private queryMeetingsFtsIds(trigramQuery: string): string[] {
		const rows = this.db
			.prepare('SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?')
			.all(trigramQuery) as Array<{ meeting_id: string }>
		return rows.map((r) => r.meeting_id)
	}

	private queryTagMeetingIds(likePattern: string): string[] {
		const rows = this.db
			.prepare(
				`SELECT DISTINCT mt.meeting_id
				 FROM tags t
				 JOIN meeting_tags mt ON mt.tag_id = t.id
				 WHERE t.name LIKE ? ESCAPE '\\'`,
			)
			.all(likePattern) as Array<{ meeting_id: string }>
		return rows.map((r) => r.meeting_id)
	}

	private querySeriesMeetingIds(likePattern: string): string[] {
		const rows = this.db
			.prepare(
				`SELECT m.id
				 FROM meeting_series ms
				 JOIN meetings m ON m.series_id = ms.id
				 WHERE ms.name LIKE ? ESCAPE '\\'`,
			)
			.all(likePattern) as Array<{ id: string }>
		return rows.map((r) => r.id)
	}

	private queryVaultAiFtsIds(trigramQuery: string): string[] {
		const rows = this.db
			.prepare('SELECT thread_id FROM vault_ai_fts WHERE vault_ai_fts MATCH ?')
			.all(trigramQuery) as Array<{ thread_id: string }>
		return rows.map((r) => r.thread_id)
	}

	private refreshVaultAiFts(threadId: string): void {
		rebuildVaultAiFtsRow(this.db, threadId)
	}

	private deleteVaultAiFts(threadId: string): void {
		deleteVaultAiFtsRow(this.db, threadId)
	}

	createMeeting(input: CreateMeetingInput): MeetingDetail {
		const now = new Date()
		const title = input.title?.trim() || formatDefaultMeetingTitle(now)
		const scene: MeetingScene = input.scene ?? '技术评审'
		const mode: RecordingMode = input.mode ?? 'dual'
		const iso = now.toISOString()
		const id = `mtg-${now.getTime().toString(36)}-${randomUUID().slice(0, 8)}`
		const dirName = `${formatDirStamp(now)}_${slugifyTitle(title)}_${id.slice(-4)}`
		const dir = this.meetingDir(dirName)

		const agenda = (input.agenda ?? '').trim()
		const description = input.description ? normalizeMeetingDescription(input.description) : ''
		const { scheduledStartAt, scheduledEndAt } = validateScheduledRange(
			input.scheduledStartAt,
			input.scheduledEndAt,
		)
		const externalKey =
			input.externalKey !== undefined ? normalizeExternalKey(input.externalKey) : undefined
		if (externalKey && this.findMeetingByExternalKey(externalKey)) {
			throw new OpenPlatformConflictError(
				'DUPLICATE_EXTERNAL_KEY',
				`Meeting with externalKey '${externalKey}' already exists`,
			)
		}
		const attendees =
			input.attendees !== undefined ? this.resolveAndSyncMeetingAttendees(input.attendees) : []
		const attendance: MeetingAttendance =
			input.attendance !== undefined ? normalizeAttendance(input.attendance) : 'attending'
		const metadata =
			input.metadata !== undefined
				? shallowMergeMetadata(undefined, input.metadata, MAX_METADATA_BYTES).merged
				: {}

		const parentRow = input.parentMeetingId
			? (this.db
					.prepare('SELECT id, title FROM meetings WHERE id = ?')
					.get(input.parentMeetingId) as { id: string; title: string } | undefined)
			: undefined
		const seriesRow = input.seriesId
			? (this.db
					.prepare('SELECT id, name, color FROM meeting_series WHERE id = ?')
					.get(input.seriesId) as { id: string; name: string; color: string } | undefined)
			: undefined
		const tagIds = this.normalizeTagIds(input.tagIds)
		const tagNameMap = new Map(this.listTags().map((t) => [t.id, t.name]))

		const preRenderedContextMd = this.renderSafeContextMarkdown({
			title,
			scene,
			agenda,
			description,
			parentTitle: parentRow?.title,
			seriesName: seriesRow?.name,
			tagNames: tagIds.map((tid) => tagNameMap.get(tid)).filter((v): v is string => Boolean(v)),
			annotations: [],
		})

		mkdirSync(join(dir, 'audio'), { recursive: true })
		mkdirSync(join(dir, 'artifacts'), { recursive: true })

		const translation: TranslationSettings = {
			enabled: input.translation?.enabled ?? false,
			targetLang: input.translation?.targetLang ?? 'zh',
			scope: input.translation?.scope ?? 'auto',
		}

		const workspace: WorkspaceDocument = {
			meetingId: id,
			revision: 1,
			executiveSummary: {
				overview: '',
				decisions: [],
				actions: [],
			},
			entities: [],
			timelineNodes: [],
		}

		const notes: PostMeetingNotes = {
			overview: '',
			decisions: [],
			actions: [],
			risks: [],
			chapters: [],
		}

		const summary: MeetingSummary = {
			id,
			title,
			scene,
			status: 'pre',
			mode,
			languages: '中文',
			dirName,
			parentMeetingId: parentRow?.id,
			parentTitle: parentRow?.title,
			seriesId: seriesRow?.id,
			seriesName: seriesRow?.name,
			...(seriesRow?.color && (SERIES_COLORS as readonly string[]).includes(seriesRow.color)
				? { seriesColor: seriesRow.color as TagColor }
				: {}),
			tagIds,
			agenda,
			description,
			durationSec: 0,
			artifactCount: 0,
			snippet: (description || agenda).split('\n')[0]?.slice(0, 90) || '等待录制与实时转录...',
			overview: '',
			decisions: [],
			translation,
			...(this.localDevice.id ? { sourceDeviceId: this.localDevice.id } : {}),
			...(this.localDevice.name ? { sourceDeviceName: this.localDevice.name } : {}),
			...(scheduledStartAt ? { scheduledStartAt } : {}),
			...(scheduledEndAt ? { scheduledEndAt } : {}),
			attendance,
			...(externalKey ? { externalKey } : {}),
			...(attendees.length > 0 ? { attendees } : {}),
			...(Object.keys(metadata).length > 0 ? { metadata } : {}),
			syncStatus: 'local',
			createdAt: iso,
			updatedAt: iso,
		}

		writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
		writeFileSync(join(dir, 'context.md'), preRenderedContextMd, 'utf8')
		writeFileSync(join(dir, 'transcript.md'), serializeTranscriptToMarkdown(title, []), 'utf8')
		writeFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(workspace), 'utf8')
		writeFileSync(join(dir, 'notes.md'), serializeNotesToMarkdown(title, notes), 'utf8')

		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO meetings (
						id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
						series_id, agenda, description, duration_sec, turn_count, artifact_count,
						snippet, overview, decisions_json, translation_json, source_device_id, source_device_name,
						scheduled_start_at, scheduled_end_at, attendance, external_key, attendees_json, metadata_json,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					title,
					scene,
					summary.status,
					mode,
					summary.languages,
					dirName,
					parentRow?.id ?? null,
					seriesRow?.id ?? null,
					agenda,
					description,
					0,
					0,
					0,
					summary.snippet,
					'',
					'[]',
					JSON.stringify(translation),
					this.localDevice.id,
					this.localDevice.name,
					scheduledStartAt ?? null,
					scheduledEndAt ?? null,
					attendance,
					externalKey ?? null,
					JSON.stringify(attendees),
					JSON.stringify(metadata),
					iso,
					iso,
				)

			this.db
				.prepare(
					`INSERT INTO meeting_documents (meeting_id, workspace_json, notes_json, roso_progress_json, updated_at)
					 VALUES (?, ?, ?, '{}', ?)`,
				)
				.run(id, JSON.stringify(workspace), JSON.stringify(notes), iso)

			this.replaceMeetingTags(id, tagIds)
			this.refreshFtsForMeeting(id)
			this.markSyncDirty('meeting', id, 'upsert')
		})

		return {
			...summary,
			turns: [],
			workspace,
			annotations: [],
			notes,
			pluginRuns: [],
			hasAudio: { mic: false, remote: false },
		}
	}

	private mapSummaryRow(row: Record<string, unknown>, tagIds: string[]): MeetingSummary {
		const parentId = typeof row.parent_meeting_id === 'string' ? row.parent_meeting_id : undefined
		const parentTitle = typeof row.parent_title === 'string' ? row.parent_title : undefined
		const seriesId = typeof row.series_id === 'string' ? row.series_id : undefined
		const seriesName = typeof row.series_name === 'string' ? row.series_name : undefined
		const rawSeriesColor = typeof row.series_color === 'string' ? row.series_color : undefined
		const seriesColor: TagColor | undefined =
			seriesId &&
			seriesName &&
			rawSeriesColor &&
			(SERIES_COLORS as readonly string[]).includes(rawSeriesColor)
				? (rawSeriesColor as TagColor)
				: undefined
		const rawAttendance = typeof row.attendance === 'string' ? row.attendance : ''
		const attendance: MeetingAttendance = (MEETING_ATTENDANCES as readonly string[]).includes(
			rawAttendance,
		)
			? (rawAttendance as MeetingAttendance)
			: 'attending'
		const status = String(row.status) as MeetingStatus
		const cloudVersion = Number(row.sync_cloud_version ?? 0)
		const dirty =
			row.sync_dirty === null || row.sync_dirty === undefined ? null : Number(row.sync_dirty)
		const syncStatus = computeMeetingSyncStatus(status, cloudVersion, dirty)
		const sourceDeviceId =
			typeof row.source_device_id === 'string' && row.source_device_id
				? row.source_device_id
				: undefined
		const sourceDeviceName =
			typeof row.source_device_name === 'string' && row.source_device_name
				? row.source_device_name
				: undefined
		const syncedAt =
			cloudVersion > 0 && typeof row.sync_updated_at === 'string' && row.sync_updated_at
				? row.sync_updated_at
				: undefined
		const scheduledStartAt =
			typeof row.scheduled_start_at === 'string' && row.scheduled_start_at
				? row.scheduled_start_at
				: undefined
		const scheduledEndAt =
			typeof row.scheduled_end_at === 'string' && row.scheduled_end_at
				? row.scheduled_end_at
				: undefined
		const externalKey =
			typeof row.external_key === 'string' && row.external_key ? row.external_key : undefined
		let attendees: MeetingAttendee[] = []
		if (typeof row.attendees_json === 'string' && row.attendees_json !== '[]') {
			try {
				const parsed = JSON.parse(row.attendees_json)
				if (Array.isArray(parsed)) attendees = parsed as MeetingAttendee[]
			} catch {
				attendees = []
			}
		}
		let metadata: Record<string, unknown> = {}
		if (typeof row.metadata_json === 'string' && row.metadata_json !== '{}') {
			try {
				const parsed = JSON.parse(row.metadata_json)
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					metadata = parsed as Record<string, unknown>
				}
			} catch {
				metadata = {}
			}
		}
		return {
			id: String(row.id),
			title: String(row.title),
			scene: String(row.scene) as MeetingScene,
			status,
			mode: String(row.mode) as RecordingMode,
			languages: String(row.languages),
			dirName: String(row.dir_name),
			parentMeetingId: parentId,
			parentTitle,
			seriesId: seriesId && seriesName ? seriesId : undefined,
			seriesName,
			...(seriesColor ? { seriesColor } : {}),
			tagIds,
			agenda: String(row.agenda),
			description: typeof row.description === 'string' ? row.description : '',
			durationSec: Number(row.duration_sec),
			artifactCount: Number(row.artifact_count),
			snippet: String(row.snippet),
			overview: String(row.overview),
			decisions: JSON.parse(String(row.decisions_json)) as string[],
			translation: JSON.parse(String(row.translation_json)) as TranslationSettings,
			...(sourceDeviceId ? { sourceDeviceId } : {}),
			...(sourceDeviceName ? { sourceDeviceName } : {}),
			...(scheduledStartAt ? { scheduledStartAt } : {}),
			...(scheduledEndAt ? { scheduledEndAt } : {}),
			attendance,
			...(externalKey ? { externalKey } : {}),
			...(attendees.length > 0 ? { attendees } : {}),
			...(Object.keys(metadata).length > 0 ? { metadata } : {}),
			syncStatus,
			...(cloudVersion > 0 ? { syncVersion: cloudVersion } : {}),
			...(syncedAt ? { syncedAt } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		}
	}

	listMeetingsPage(options?: ListMeetingsOptions): MeetingsPage {
		const where: string[] = []
		const params: SQLInputValue[] = []

		if (options?.seriesId) {
			where.push('m.series_id = ?')
			params.push(options.seriesId)
		}
		if (options?.status) {
			where.push('m.status = ?')
			params.push(options.status)
		}
		if (options?.scene) {
			where.push('m.scene = ?')
			params.push(options.scene)
		}
		if (options?.tagId) {
			where.push(
				'EXISTS (SELECT 1 FROM meeting_tags mt WHERE mt.meeting_id = m.id AND mt.tag_id = ?)',
			)
			params.push(options.tagId)
		}
		if (options?.syncStatus === 'synced') {
			where.push(
				"m.status NOT IN ('live', 'paused') AND COALESCE(se.cloud_version, 0) > 0 AND COALESCE(se.dirty, 1) = 0",
			)
		} else if (options?.syncStatus === 'unsynced') {
			where.push(
				"m.status NOT IN ('live', 'paused') AND (COALESCE(se.cloud_version, 0) = 0 OR COALESCE(se.dirty, 1) != 0)",
			)
		} else if (options?.syncStatus === 'pending') {
			where.push(
				"m.status NOT IN ('live', 'paused') AND COALESCE(se.cloud_version, 0) > 0 AND COALESCE(se.dirty, 1) != 0",
			)
		} else if (options?.syncStatus === 'local') {
			where.push("m.status NOT IN ('live', 'paused') AND COALESCE(se.cloud_version, 0) = 0")
		} else if (options?.syncStatus === 'live') {
			where.push("m.status IN ('live', 'paused')")
		}
		if (options?.externalKey) {
			where.push('m.external_key = ?')
			params.push(normalizeExternalKey(options.externalKey))
		}
		if (options?.scheduledFrom) {
			where.push('m.scheduled_start_at IS NOT NULL AND m.scheduled_start_at >= ?')
			params.push(normalizeUtcIso(options.scheduledFrom, 'scheduledFrom'))
		}
		if (options?.scheduledTo) {
			where.push('m.scheduled_start_at IS NOT NULL AND m.scheduled_start_at <= ?')
			params.push(normalizeUtcIso(options.scheduledTo, 'scheduledTo'))
		}
		let cursorUpdate: { updatedAt: string; id: string } | null = null
		if (options?.cursor) {
			const sep = options.cursor.lastIndexOf('|')
			if (sep <= 0 || sep >= options.cursor.length - 1) {
				throw new OpenPlatformValidationError(
					'INVALID_CURSOR',
					'cursor must have format "<updatedAt>|<id>"',
				)
			}
			const cursorUpdatedAt = normalizeUtcIso(options.cursor.slice(0, sep), 'cursor')
			const cursorId = options.cursor.slice(sep + 1)
			cursorUpdate = { updatedAt: cursorUpdatedAt, id: cursorId }
			where.push('(m.updated_at > ? OR (m.updated_at = ? AND m.id > ?))')
			params.push(cursorUpdatedAt, cursorUpdatedAt, cursorId)
		} else if (options?.updatedSince) {
			const since = normalizeUtcIso(options.updatedSince, 'updatedSince')
			where.push('m.updated_at >= ?')
			params.push(since)
		}

		const q = options?.query?.trim()
		if (q) {
			const likePattern = escapeLike(q)
			const trigramQuery = buildTrigramQuery(q)
			if (trigramQuery !== null) {
				const ftsIds = this.queryMeetingsFtsIds(trigramQuery)
				const tagIds = this.queryTagMeetingIds(likePattern)
				const seriesIds = this.querySeriesMeetingIds(likePattern)
				const candidateIds = [...new Set([...ftsIds, ...tagIds, ...seriesIds])]
				if (candidateIds.length === 0) {
					return { meetings: [], total: 0, hasMore: false }
				}
				if (candidateIds.length <= 500) {
					const placeholders = candidateIds.map(() => '?').join(', ')
					where.push(`m.id IN (${placeholders})`)
					params.push(...candidateIds)
				} else if (tagIds.length === 0 && seriesIds.length === 0) {
					where.push('m.id IN (SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?)')
					params.push(trigramQuery)
				} else {
					where.push(
						`m.id IN (
							SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?
							UNION
							SELECT mt.meeting_id FROM tags t JOIN meeting_tags mt ON mt.tag_id = t.id WHERE t.name LIKE ? ESCAPE '\\'
							UNION
							SELECT m2.id FROM meeting_series ms JOIN meetings m2 ON m2.series_id = ms.id WHERE ms.name LIKE ? ESCAPE '\\'
						)`,
					)
					params.push(trigramQuery, likePattern, likePattern)
				}
			} else {
				const metaAndContentClause = [
					"m.title LIKE ? ESCAPE '\\'",
					"m.scene LIKE ? ESCAPE '\\'",
					"m.description LIKE ? ESCAPE '\\'",
					"m.agenda LIKE ? ESCAPE '\\'",
					"m.snippet LIKE ? ESCAPE '\\'",
					"m.overview LIKE ? ESCAPE '\\'",
					"m.decisions_json LIKE ? ESCAPE '\\'",
					"m.attendees_json LIKE ? ESCAPE '\\'",
					"EXISTS (SELECT 1 FROM meeting_series ms WHERE ms.id = m.series_id AND ms.name LIKE ? ESCAPE '\\')",
					"EXISTS (SELECT 1 FROM meeting_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.meeting_id = m.id AND t.name LIKE ? ESCAPE '\\')",
					"EXISTS (SELECT 1 FROM transcript_turns tt WHERE tt.meeting_id = m.id AND (tt.text LIKE ? ESCAPE '\\' OR tt.translation LIKE ? ESCAPE '\\' OR tt.speaker LIKE ? ESCAPE '\\'))",
					"EXISTS (SELECT 1 FROM meeting_documents md WHERE md.meeting_id = m.id AND (md.notes_json LIKE ? ESCAPE '\\' OR md.workspace_json LIKE ? ESCAPE '\\'))",
					"EXISTS (SELECT 1 FROM annotations an WHERE an.meeting_id = m.id AND (an.note LIKE ? ESCAPE '\\' OR an.quote LIKE ? ESCAPE '\\'))",
				].join(' OR ')
				where.push(`(${metaAndContentClause})`)
				params.push(...Array.from({ length: 17 }, () => likePattern))
			}
		}

		const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
		const syncJoin =
			"LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL"
		const totalRow = this.db
			.prepare(`SELECT COUNT(*) AS c FROM meetings m ${syncJoin} ${whereSql}`)
			.get(...params) as { c: number }
		const total = Number(totalRow.c)

		const limit =
			typeof options?.limit === 'number' && options.limit > 0
				? Math.min(500, Math.floor(options.limit))
				: null
		const offset =
			typeof options?.offset === 'number' && options.offset > 0 ? Math.floor(options.offset) : 0

		const incrementalOrder = Boolean(options?.updatedSince || cursorUpdate)
		const explicitSort = options?.sort
		const scheduleOrder =
			!incrementalOrder &&
			(explicitSort === 'scheduled_asc' ||
				(explicitSort !== 'updated_asc' && Boolean(options?.scheduledFrom || options?.scheduledTo)))
		const orderBySql = incrementalOrder
			? 'ORDER BY m.updated_at ASC, m.id ASC'
			: scheduleOrder
				? 'ORDER BY CASE WHEN m.scheduled_start_at IS NULL THEN 1 ELSE 0 END ASC, m.scheduled_start_at ASC, m.id ASC'
				: explicitSort === 'updated_asc'
					? 'ORDER BY m.updated_at ASC, m.id ASC'
					: 'ORDER BY m.created_at DESC, m.id DESC'

		const effectiveOffset = cursorUpdate ? 0 : offset
		const limitSql = limit !== null ? 'LIMIT ? OFFSET ?' : ''
		const queryParams: SQLInputValue[] =
			limit !== null ? [...params, limit, effectiveOffset] : [...params]

		const rows = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 ${syncJoin}
				 ${whereSql}
				 ${orderBySql}
				 ${limitSql}`,
			)
			.all(...queryParams) as Array<Record<string, unknown>>

		const ids = rows.map((r) => String(r.id))
		const tagMap = this.loadTagIdsByMeetings(ids)
		const meetings = rows.map((row) => this.mapSummaryRow(row, tagMap.get(String(row.id)) ?? []))
		const hasMore = limit !== null ? effectiveOffset + meetings.length < total : false
		const lastItem = meetings[meetings.length - 1]
		const nextCursor =
			incrementalOrder && hasMore && lastItem ? `${lastItem.updatedAt}|${lastItem.id}` : undefined

		return {
			meetings,
			total,
			hasMore,
			...(nextCursor ? { nextCursor } : {}),
		}
	}

	listMeetings(options?: ListMeetingsOptions): MeetingSummary[] {
		return this.listMeetingsPage(options).meetings
	}

	searchVault(query: string, options?: { scope?: SearchScope; limit?: number }): VaultSearchHit[] {
		const q = query.trim()
		if (!q) return []
		const scope: SearchScope = options?.scope ?? 'all'
		const limit = Math.max(1, Math.min(50, Math.floor(options?.limit ?? 20)))
		const like = escapeLike(q)
		const lower = q.toLowerCase()
		const trigramQuery = buildTrigramQuery(q)
		const ftsIds = trigramQuery !== null ? this.queryMeetingsFtsIds(trigramQuery) : null

		const buildScopedIdFilter = (
			col: string,
			ids: readonly string[],
			includeSeries = false,
		): { clause: string; args: SQLInputValue[] } => {
			if (ids.length <= 500) {
				return { clause: `${col} IN (${ids.map(() => '?').join(', ')})`, args: [...ids] }
			}
			if (includeSeries) {
				return {
					clause: `${col} IN (
						SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?
						UNION
						SELECT m2.id FROM meeting_series ms JOIN meetings m2 ON m2.series_id = ms.id WHERE ms.name LIKE ? ESCAPE '\\'
					)`,
					args: [trigramQuery as string, like],
				}
			}
			return {
				clause: `${col} IN (SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?)`,
				args: [trigramQuery as string],
			}
		}

		type HitAcc = {
			score: number
			sources: Set<SearchMatchSource>
			excerpt: string
			excerptPriority: number
			matchedTurn?: VaultSearchHit['matchedTurn']
		}
		const accMap = new Map<string, HitAcc>()
		const record = (
			meetingId: string,
			source: SearchMatchSource,
			weight: number,
			excerpt: string,
			priority: number,
			turn?: VaultSearchHit['matchedTurn'],
		) => {
			let acc = accMap.get(meetingId)
			if (!acc) {
				acc = { score: 0, sources: new Set(), excerpt: '', excerptPriority: -1 }
				accMap.set(meetingId, acc)
			}
			if (!acc.sources.has(source)) {
				acc.sources.add(source)
				acc.score += weight
			}
			if (excerpt && priority > acc.excerptPriority) {
				acc.excerpt = excerpt
				acc.excerptPriority = priority
			}
			if (turn && !acc.matchedTurn) {
				acc.matchedTurn = turn
			}
		}

		// 1. Metadata matches: title, scene, description, agenda, overview, decisions, series, tags
		if (scope === 'all' || scope === 'meta') {
			const metaCandidateIds =
				ftsIds !== null ? [...new Set([...ftsIds, ...this.querySeriesMeetingIds(like)])] : null
			const metaRows =
				metaCandidateIds !== null && metaCandidateIds.length === 0
					? []
					: (() => {
							const filter =
								metaCandidateIds !== null
									? buildScopedIdFilter('m.id', metaCandidateIds, true)
									: null
							const prefixWhere = filter ? `${filter.clause} AND ` : ''
							return this.db
								.prepare(
									`SELECT m.id, m.title, m.scene, m.description, m.agenda, m.overview, m.decisions_json, m.attendees_json, s.name AS series_name
									 FROM meetings m
									 LEFT JOIN meeting_series s ON s.id = m.series_id
									 WHERE ${prefixWhere}(
										m.title LIKE ? ESCAPE '\\'
										OR m.scene LIKE ? ESCAPE '\\'
										OR m.description LIKE ? ESCAPE '\\'
										OR m.agenda LIKE ? ESCAPE '\\'
										OR m.overview LIKE ? ESCAPE '\\'
										OR m.decisions_json LIKE ? ESCAPE '\\'
										OR m.attendees_json LIKE ? ESCAPE '\\'
										OR s.name LIKE ? ESCAPE '\\'
									 )
									 ORDER BY m.created_at DESC
									 LIMIT 80`,
								)
								.all(
									...(filter ? filter.args : []),
									like,
									like,
									like,
									like,
									like,
									like,
									like,
									like,
								) as Array<Record<string, unknown>>
						})()

			for (const r of metaRows) {
				const id = String(r.id)
				const title = String(r.title)
				const desc = String(r.description ?? '')
				const agenda = String(r.agenda ?? '')
				const overview = String(r.overview ?? '')
				const scene = String(r.scene ?? '')
				const attendeesRaw = String(r.attendees_json ?? '')
				const seriesName = typeof r.series_name === 'string' ? r.series_name : ''
				const decisions = JSON.parse(String(r.decisions_json || '[]')) as string[]
				const matchedDecision = decisions.find((d) => d.toLowerCase().includes(lower))

				if (title.toLowerCase().includes(lower)) {
					record(id, 'title', 100, extractSearchExcerpt(desc || overview || agenda || title, q), 20)
				}
				if (seriesName.toLowerCase().includes(lower)) {
					record(id, 'series', 65, seriesName, 40)
				}
				if (desc.toLowerCase().includes(lower)) {
					record(id, 'meta', 55, extractSearchExcerpt(desc, q), 60)
				} else if (agenda.toLowerCase().includes(lower)) {
					record(id, 'meta', 50, extractSearchExcerpt(agenda, q), 55)
				} else if (overview.toLowerCase().includes(lower)) {
					record(id, 'meta', 50, extractSearchExcerpt(overview, q), 58)
				} else if (matchedDecision) {
					record(id, 'meta', 52, extractSearchExcerpt(matchedDecision, q), 59)
				} else if (attendeesRaw.toLowerCase().includes(lower)) {
					const parsedAttendees = JSON.parse(attendeesRaw || '[]') as MeetingAttendee[]
					const matchedAtt = parsedAttendees.find((a) =>
						`${a.name} ${a.title ?? ''} ${a.background ?? ''} ${a.email ?? ''}`
							.toLowerCase()
							.includes(lower),
					)
					if (matchedAtt) {
						record(
							id,
							'meta',
							50,
							extractSearchExcerpt(
								[matchedAtt.name, matchedAtt.title, matchedAtt.background, matchedAtt.email]
									.filter(Boolean)
									.join(' '),
								q,
							),
							56,
						)
					}
				} else if (scene.toLowerCase().includes(lower)) {
					record(id, 'meta', 45, scene, 30)
				}
			}

			const tagRows = this.db
				.prepare(
					`SELECT mt.meeting_id, t.name
					 FROM tags t
					 JOIN meeting_tags mt ON mt.tag_id = t.id
					 WHERE t.name LIKE ? ESCAPE '\\'
					 LIMIT 80`,
				)
				.all(like) as Array<{ meeting_id: string; name: string }>
			for (const r of tagRows) {
				record(r.meeting_id, 'tag', 70, `#${r.name}`, 45)
			}
		}

		// 2. Content matches: transcript turns, notes, workspace blocks/entities, annotations
		if ((scope === 'all' || scope === 'content') && (ftsIds === null || ftsIds.length > 0)) {
			const contentFilter = ftsIds !== null ? buildScopedIdFilter('meeting_id', ftsIds) : null
			const prefixWhere = contentFilter ? `${contentFilter.clause} AND ` : ''
			const filterArgs = contentFilter ? contentFilter.args : []

			const turnRows = this.db
				.prepare(
					`SELECT meeting_id, id, at_clock, start_ms, speaker, text, translation
					 FROM transcript_turns
					 WHERE ${prefixWhere}(
						text LIKE ? ESCAPE '\\'
						OR translation LIKE ? ESCAPE '\\'
						OR speaker LIKE ? ESCAPE '\\'
					 )
					 ORDER BY seq ASC
					 LIMIT 200`,
				)
				.all(...filterArgs, like, like, like) as Array<Record<string, unknown>>

			for (const r of turnRows) {
				const mid = String(r.meeting_id)
				const text = String(r.text ?? '')
				const translation = typeof r.translation === 'string' ? r.translation : ''
				const speaker = String(r.speaker ?? '')
				const rawText = text.toLowerCase().includes(lower)
					? text
					: translation.toLowerCase().includes(lower)
						? translation
						: `${speaker}: ${text}`
				record(mid, 'transcript', 45, extractSearchExcerpt(rawText, q), 90, {
					id: String(r.id),
					at: String(r.at_clock),
					startMs: Number(r.start_ms),
					speaker,
				})
			}

			const docRows = this.db
				.prepare(
					`SELECT meeting_id, notes_json, workspace_json
					 FROM meeting_documents
					 WHERE ${prefixWhere}(
						notes_json LIKE ? ESCAPE '\\'
						OR workspace_json LIKE ? ESCAPE '\\'
					 )
					 LIMIT 80`,
				)
				.all(...filterArgs, like, like) as Array<{
				meeting_id: string
				notes_json: string
				workspace_json: string
			}>
			for (const r of docRows) {
				if (r.notes_json.toLowerCase().includes(lower)) {
					const lines = extractNotesTextLines(JSON.parse(r.notes_json) as Partial<PostMeetingNotes>)
					const hitLine = lines.find((line) => line.toLowerCase().includes(lower))
					if (hitLine) {
						record(r.meeting_id, 'notes', 55, extractSearchExcerpt(hitLine, q), 85)
					}
				}
				if (r.workspace_json.toLowerCase().includes(lower)) {
					const lines = extractWorkspaceTextLines(
						JSON.parse(r.workspace_json) as Partial<WorkspaceDocument>,
					)
					const hitLine = lines.find((line) => line.toLowerCase().includes(lower))
					if (hitLine) {
						record(r.meeting_id, 'workspace', 42, extractSearchExcerpt(hitLine, q), 75)
					}
				}
			}

			const annRows = this.db
				.prepare(
					`SELECT meeting_id, quote, note
					 FROM annotations
					 WHERE ${prefixWhere}(note LIKE ? ESCAPE '\\' OR quote LIKE ? ESCAPE '\\')
					 ORDER BY seq DESC
					 LIMIT 80`,
				)
				.all(...filterArgs, like, like) as Array<{
				meeting_id: string
				quote: string
				note: string
			}>
			for (const r of annRows) {
				const raw = r.note.toLowerCase().includes(lower) ? r.note : r.quote
				record(r.meeting_id, 'annotation', 38, extractSearchExcerpt(raw, q), 70)
			}

			const contextCandidates =
				ftsIds !== null
					? (this.db
							.prepare(
								`SELECT id, dir_name FROM meetings WHERE ${buildScopedIdFilter('id', ftsIds).clause}`,
							)
							.all(...buildScopedIdFilter('id', ftsIds).args) as Array<{
							id: string
							dir_name: string
						}>)
					: (this.db
							.prepare('SELECT id, dir_name FROM meetings ORDER BY updated_at DESC LIMIT 80')
							.all() as Array<{ id: string; dir_name: string }>)
			for (const cand of contextCandidates) {
				const parsedCtx = this.readExternalContextState(cand.dir_name)
				if (parsedCtx.status !== 'ok') continue
				const plainLines = extractExternalSectionsPlainText(parsedCtx.sections)
				const matchedLine = plainLines.find((line) => line.toLowerCase().includes(lower))
				if (matchedLine) {
					record(cand.id, 'meta', 52, extractSearchExcerpt(matchedLine, q), 57)
				}
			}
		}

		if (accMap.size === 0) return []

		const candidateIds = [...accMap.keys()]
		const placeholders = candidateIds.map(() => '?').join(', ')
		const rows = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 WHERE m.id IN (${placeholders})`,
			)
			.all(...candidateIds) as Array<Record<string, unknown>>

		const tagMap = this.loadTagIdsByMeetings(candidateIds)
		const hits: VaultSearchHit[] = []
		for (const row of rows) {
			const id = String(row.id)
			const acc = accMap.get(id)
			if (!acc) continue
			const meeting = this.mapSummaryRow(row, tagMap.get(id) ?? [])
			hits.push({
				meeting,
				score: acc.score,
				matchedSources: [...acc.sources],
				excerpt: acc.excerpt || meeting.snippet || meeting.overview,
				...(acc.matchedTurn ? { matchedTurn: acc.matchedTurn } : {}),
			})
		}

		hits.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score
			return b.meeting.createdAt.localeCompare(a.meeting.createdAt)
		})
		return hits.slice(0, limit)
	}

	getMeeting(id: string): MeetingDetail | null {
		const row = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS},
					d.workspace_json, d.notes_json, d.roso_progress_json
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(id) as Record<string, unknown> | undefined
		if (!row) return null

		const tagMap = this.loadTagIdsByMeetings([id])
		const summary = this.mapSummaryRow(row, tagMap.get(id) ?? [])

		const turnRows = this.db
			.prepare(
				`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
					is_final, refined, overlap, paralinguistics_json
				 FROM transcript_turns
				 WHERE meeting_id = ?
				 ORDER BY seq ASC`,
			)
			.all(id) as Array<Record<string, unknown>>
		const turns = turnRows.map(mapTurnRow)

		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations
				 WHERE meeting_id = ?
				 ORDER BY seq DESC`,
			)
			.all(id) as Array<Record<string, unknown>>
		const annotations = annRows.map(mapAnnotationRow)

		const runRows = this.db
			.prepare(
				`SELECT pr.run_json
				 FROM plugin_run_meetings prm
				 JOIN plugin_runs pr ON pr.run_id = prm.run_id
				 WHERE prm.meeting_id = ?
				 ORDER BY pr.created_at DESC`,
			)
			.all(id) as Array<{ run_json: string }>
		const pluginRuns = runRows.map((r) => JSON.parse(r.run_json) as PluginRunRecord)

		const rawWorkspace =
			typeof row.workspace_json === 'string'
				? (JSON.parse(row.workspace_json) as WorkspaceDocument)
				: {
						meetingId: id,
						revision: 1,
						executiveSummary: { overview: '', decisions: [], actions: [] },
						entities: [],
						timelineNodes: [],
					}
		const workspace: WorkspaceDocument = {
			...rawWorkspace,
			entities: Array.isArray(rawWorkspace.entities) ? rawWorkspace.entities : [],
		}
		const notes: PostMeetingNotes =
			typeof row.notes_json === 'string'
				? (JSON.parse(row.notes_json) as PostMeetingNotes)
				: { overview: '', decisions: [], actions: [], risks: [], chapters: [] }
		const rosoProgress = parseRosoProgress(row.roso_progress_json)

		return {
			...summary,
			turns,
			workspace,
			annotations,
			notes,
			pluginRuns,
			hasAudio: {
				mic: Boolean(
					this.resolveLocalAudioFile(summary.dirName, 'mic') ||
					this.getSyncBlob(id, 'audio', 'mic'),
				),
				remote: Boolean(
					this.resolveLocalAudioFile(summary.dirName, 'remote') ||
					this.getSyncBlob(id, 'audio', 'remote'),
				),
			},
			...(rosoProgress ? { rosoProgress } : {}),
		}
	}

	getMeetingDocumentsByIds(
		meetingIds: readonly string[],
	): Map<
		string,
		{ notes: PostMeetingNotes; workspace: WorkspaceDocument; rosoProgress?: RosoProgressState }
	> {
		const map = new Map<
			string,
			{ notes: PostMeetingNotes; workspace: WorkspaceDocument; rosoProgress?: RosoProgressState }
		>()
		if (meetingIds.length === 0) return map
		const chunkSize = 400
		for (let i = 0; i < meetingIds.length; i += chunkSize) {
			const slice = meetingIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const rows = this.db
				.prepare(
					`SELECT meeting_id, workspace_json, notes_json, roso_progress_json
					 FROM meeting_documents
					 WHERE meeting_id IN (${placeholders})`,
				)
				.all(...slice) as Array<{
				meeting_id: string
				workspace_json: string
				notes_json: string
				roso_progress_json?: string
			}>
			for (const row of rows) {
				const id = row.meeting_id
				const rawWorkspace = JSON.parse(row.workspace_json) as WorkspaceDocument
				const workspace: WorkspaceDocument = {
					...rawWorkspace,
					entities: Array.isArray(rawWorkspace.entities) ? rawWorkspace.entities : [],
				}
				const notes = JSON.parse(row.notes_json) as PostMeetingNotes
				const rosoProgress = parseRosoProgress(row.roso_progress_json)
				map.set(id, { notes, workspace, ...(rosoProgress ? { rosoProgress } : {}) })
			}
		}
		return map
	}

	searchTranscriptTurns(options: {
		query: string
		meetingIds: readonly string[]
		limit?: number
	}): Array<{ meetingId: string; turn: TranscriptTurn }> {
		const q = options.query.trim()
		if (!q || options.meetingIds.length === 0) return []
		const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
		const trigramQuery = buildTrigramQuery(q)

		let candidateIds: string[] = [...options.meetingIds]
		if (trigramQuery !== null) {
			const ftsSet = new Set(this.queryMeetingsFtsIds(trigramQuery))
			candidateIds = candidateIds.filter((id) => ftsSet.has(id))
			if (candidateIds.length === 0) return []
		}

		const like = escapeLike(q)
		const orderIndex = new Map(candidateIds.map((id, idx) => [id, idx]))
		const matched: Array<{ meetingId: string; seq: number; turn: TranscriptTurn }> = []
		const chunkSize = 400
		for (let i = 0; i < candidateIds.length; i += chunkSize) {
			const slice = candidateIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const rows = this.db
				.prepare(
					`SELECT meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
						text, translation, is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns
					 WHERE meeting_id IN (${placeholders})
					   AND (text LIKE ? ESCAPE '\\' OR translation LIKE ? ESCAPE '\\')
					 ORDER BY seq ASC`,
				)
				.all(...slice, like, like) as Array<Record<string, unknown>>
			for (const row of rows) {
				matched.push({
					meetingId: String(row.meeting_id),
					seq: Number(row.seq),
					turn: mapTurnRow(row),
				})
			}
		}

		matched.sort((a, b) => {
			const ordA = orderIndex.get(a.meetingId) ?? Number.MAX_SAFE_INTEGER
			const ordB = orderIndex.get(b.meetingId) ?? Number.MAX_SAFE_INTEGER
			if (ordA !== ordB) return ordA - ordB
			return a.seq - b.seq
		})
		return matched.slice(0, limit).map(({ meetingId, turn }) => ({ meetingId, turn }))
	}

	private readExternalContextState(dirName: string) {
		try {
			const md = readFileSync(join(this.meetingDir(dirName), 'context.md'), 'utf8')
			return parseExternalContextSections(md)
		} catch {
			return { status: 'empty' as const, sections: [] as ExternalContextSection[], rawTail: '' }
		}
	}

	private refreshFtsForMeeting(id: string): void {
		const row = this.db.prepare('SELECT dir_name FROM meetings WHERE id = ?').get(id) as
			{ dir_name: string } | undefined
		let extraLines: string[] = []
		if (row?.dir_name) {
			const parsed = this.readExternalContextState(row.dir_name)
			if (parsed.status === 'ok') {
				extraLines = extractExternalSectionsPlainText(parsed.sections)
			}
		}
		rebuildMeetingFtsRow(this.db, id, extraLines)
	}

	private deleteFtsForMeeting(id: string): void {
		deleteMeetingFtsRow(this.db, id)
	}

	private writeRosoNotesStaleFlag(meetingId: string, notesStale: boolean, updatedAt: string): void {
		const row = this.db
			.prepare('SELECT roso_progress_json FROM meeting_documents WHERE meeting_id = ?')
			.get(meetingId) as { roso_progress_json?: string } | undefined
		if (!row) return
		const parsed = parseRosoProgress(row.roso_progress_json) ?? {
			lastProcessedTurnSeq: 0,
			incrementalRunsSinceConsolidation: 0,
			turnsSinceConsolidation: 0,
			charsSinceConsolidation: 0,
			annotationsSinceConsolidation: 0,
		}
		const next: RosoProgressState = notesStale
			? { ...parsed, notesStale: true }
			: (() => {
					const { notesStale: _drop, ...rest } = parsed
					return rest
				})()
		this.db
			.prepare(
				'UPDATE meeting_documents SET roso_progress_json = ?, updated_at = ? WHERE meeting_id = ?',
			)
			.run(JSON.stringify(next), updatedAt, meetingId)
	}

	updateMeetingStatus(
		id: string,
		patch: {
			status?: MeetingStatus
			mode?: RecordingMode
			durationSec?: number
			translation?: TranslationSettings
			languages?: string
		},
		options?: { setNotesStale?: boolean },
	): MeetingSummary | null {
		const row = this.db
			.prepare(
				'SELECT status, mode, duration_sec, translation_json, languages FROM meetings WHERE id = ?',
			)
			.get(id) as Record<string, unknown> | undefined
		if (!row) return null
		const status = patch.status ?? (String(row.status) as MeetingStatus)
		const mode = patch.mode ?? (String(row.mode) as RecordingMode)
		const durationSec = patch.durationSec ?? Number(row.duration_sec)
		const translation =
			patch.translation ?? (JSON.parse(String(row.translation_json)) as TranslationSettings)
		const languages = patch.languages ?? String(row.languages)
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET status = ?, mode = ?, duration_sec = ?, translation_json = ?, languages = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(status, mode, durationSec, JSON.stringify(translation), languages, updatedAt, id)
			if (options?.setNotesStale !== undefined) {
				this.writeRosoNotesStaleFlag(id, options.setNotesStale, updatedAt)
			}
			this.markSyncDirty('meeting', id, 'upsert', status === 'completed')
		})

		const summary = this.getMeetingSummary(id)
		if (summary) {
			writeFileSync(
				join(this.meetingDir(summary.dirName), 'meta.json'),
				`${JSON.stringify(summary, null, 2)}\n`,
				'utf8',
			)
			return summary
		}
		return null
	}

	getMeetingSummary(id: string): MeetingSummary | null {
		const row = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 WHERE m.id = ?`,
			)
			.get(id) as Record<string, unknown> | undefined
		if (!row) return null
		const tagMap = this.loadTagIdsByMeetings([id])
		return this.mapSummaryRow(row, tagMap.get(id) ?? [])
	}

	private renderSafeContextMarkdown(
		options: Parameters<typeof serializeContextToMarkdown>[0],
		expectedSections?: readonly ExternalContextSection[],
		preserveCorruptedTail = false,
	): string {
		const rendered = serializeContextToMarkdown(options)
		if (preserveCorruptedTail) {
			const upperOnly = serializeContextToMarkdown({ ...options, externalTail: undefined })
			if (
				hasUnclosedCodeFence(upperOnly) ||
				parseExternalContextSections(upperOnly).status !== 'empty'
			) {
				throw new OpenPlatformValidationError(
					'INVALID_CONTEXT',
					'Meeting metadata/agenda cannot contain unclosed fences or reserved markers',
				)
			}
			return rendered
		}
		if (hasUnclosedCodeFence(rendered)) {
			throw new OpenPlatformValidationError(
				'UNCLOSED_CODE_FENCE',
				'Context markdown cannot contain an unclosed Markdown code fence',
			)
		}
		const reparsed = parseExternalContextSections(rendered)
		if (expectedSections && expectedSections.length > 0) {
			if (reparsed.status !== 'ok' || !canonicalJsonEqual(reparsed.sections, expectedSections)) {
				throw new OpenPlatformValidationError(
					'INVALID_CONTEXT',
					'Meeting metadata/agenda would break external context sections in context.md',
				)
			}
		} else if (reparsed.status !== 'empty') {
			throw new OpenPlatformValidationError(
				'INVALID_CONTEXT',
				'Meeting metadata/agenda cannot contain reserved external context section markers',
			)
		}
		return rendered
	}

	private writeMeetingMetaAndContext(
		summary: MeetingSummary,
		annotations: UserAnnotation[],
		externalTailOverride?: string,
	): MeetingSummary {
		const dir = this.meetingDir(summary.dirName)
		const tagNameMap = new Map(this.listTags().map((t) => [t.id, t.name]))
		const contextState =
			externalTailOverride === undefined ? this.readExternalContextState(summary.dirName) : null
		const externalTail =
			externalTailOverride !== undefined ? externalTailOverride : (contextState?.rawTail ?? '')
		const externalTailVerbatim = contextState?.status === 'corrupted'
		const expectedSections = externalTailVerbatim
			? undefined
			: externalTailOverride !== undefined
				? parseExternalContextSections(externalTailOverride).sections
				: contextState?.sections
		const renderedContext = this.renderSafeContextMarkdown(
			{
				title: summary.title,
				scene: summary.scene,
				agenda: summary.agenda,
				description: summary.description,
				parentTitle: summary.parentTitle,
				seriesName: summary.seriesName,
				tagNames: summary.tagIds
					.map((tid) => tagNameMap.get(tid))
					.filter((v): v is string => Boolean(v)),
				annotations,
				...(externalTail
					? {
							externalTail,
							...(externalTailVerbatim ? { externalTailVerbatim: true } : {}),
						}
					: {}),
			},
			expectedSections,
			externalTailVerbatim,
		)
		writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
		writeFileSync(join(dir, 'context.md'), renderedContext, 'utf8')
		return summary
	}

	updateMeetingTitle(id: string, title: string): MeetingSummary | null {
		const clean = title.trim().slice(0, 120)
		if (!clean) return null
		return this.updateMeetingMeta(id, { title: clean })
	}

	updateMeetingMeta(
		id: string,
		patch: {
			title?: string
			description?: string
			seriesId?: string | null
			tagIds?: string[]
		},
	): MeetingSummary | null {
		const existing = this.getMeetingSummary(id)
		if (!existing) return null

		const nextTitle =
			typeof patch.title === 'string' && patch.title.trim()
				? patch.title.trim().slice(0, 120)
				: existing.title
		const nextDescription =
			typeof patch.description === 'string'
				? normalizeMeetingDescription(patch.description)
				: existing.description
		const nextSeriesId =
			patch.seriesId === undefined
				? (existing.seriesId ?? null)
				: patch.seriesId === null || patch.seriesId === ''
					? null
					: ((
							this.db.prepare('SELECT id FROM meeting_series WHERE id = ?').get(patch.seriesId) as
								{ id: string } | undefined
						)?.id ?? null)
		const nextTagIds = patch.tagIds === undefined ? null : this.normalizeTagIds(patch.tagIds)
		const nextSnippet = nextDescription ? nextDescription.slice(0, 90) : existing.snippet
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					'UPDATE meetings SET title = ?, description = ?, series_id = ?, snippet = ?, updated_at = ? WHERE id = ?',
				)
				.run(nextTitle, nextDescription, nextSeriesId, nextSnippet, updatedAt, id)

			if (nextTagIds !== null) {
				this.replaceMeetingTags(id, nextTagIds)
			}
			this.refreshFtsForMeeting(id)
			this.markSyncDirty('meeting', id, 'upsert')
		})

		const updatedSummary = this.getMeetingSummary(id)
		if (!updatedSummary) return null

		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations WHERE meeting_id = ? ORDER BY seq DESC`,
			)
			.all(id) as Array<Record<string, unknown>>
		const annotations = annRows.map(mapAnnotationRow)

		this.writeMeetingMetaAndContext(updatedSummary, annotations)
		if (nextTitle !== existing.title) {
			const detail = this.getMeeting(id)
			if (detail) {
				const dir = this.meetingDir(detail.dirName)
				writeFileSync(
					join(dir, 'transcript.md'),
					serializeTranscriptToMarkdown(detail.title, detail.turns),
					'utf8',
				)
				writeFileSync(
					join(dir, 'notes.md'),
					serializeNotesToMarkdown(detail.title, detail.notes),
					'utf8',
				)
			}
		}
		return updatedSummary
	}

	saveRosoProgress(meetingId: string, progress: RosoProgressState): void {
		const row = this.db
			.prepare('SELECT roso_progress_json FROM meeting_documents WHERE meeting_id = ?')
			.get(meetingId) as { roso_progress_json?: string } | undefined
		const existing = row ? parseRosoProgress(row.roso_progress_json) : undefined
		const next: RosoProgressState =
			progress.notesStale === undefined && existing?.notesStale
				? { ...progress, notesStale: true }
				: progress
		this.db
			.prepare(
				'UPDATE meeting_documents SET roso_progress_json = ?, updated_at = ? WHERE meeting_id = ?',
			)
			.run(JSON.stringify(next), new Date().toISOString(), meetingId)
	}

	getRosoProgress(meetingId: string): RosoProgressState | undefined {
		const row = this.db
			.prepare('SELECT roso_progress_json FROM meeting_documents WHERE meeting_id = ?')
			.get(meetingId) as { roso_progress_json?: string } | undefined
		return row ? parseRosoProgress(row.roso_progress_json) : undefined
	}

	findMeetingByExternalKey(externalKey: string): MeetingSummary | null {
		const cleanKey = normalizeExternalKey(externalKey)
		const row = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 WHERE m.external_key = ?`,
			)
			.get(cleanKey) as Record<string, unknown> | undefined
		if (!row) return null
		const id = String(row.id)
		const tagMap = this.loadTagIdsByMeetings([id])
		return this.mapSummaryRow(row, tagMap.get(id) ?? [])
	}

	resolveMeetingIdOrExternalKey(idOrKey: string): MeetingSummary | null {
		const trimmed = idOrKey.trim()
		if (!trimmed) return null
		return this.getMeetingSummary(trimmed) ?? this.findMeetingByExternalKey(trimmed)
	}

	private loadAnnotationsForMeeting(meetingId: string): UserAnnotation[] {
		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations WHERE meeting_id = ? ORDER BY seq DESC`,
			)
			.all(meetingId) as Array<Record<string, unknown>>
		return annRows.map(mapAnnotationRow)
	}

	upsertMeetingByExternalKey(
		input: UpsertMeetingInput,
		options?: { isEditable?: (summary: MeetingSummary) => boolean },
	): UpsertMeetingResult {
		const externalKey = normalizeExternalKey(input.externalKey)
		const existing = this.findMeetingByExternalKey(externalKey)

		if (!existing) {
			validateScheduledRange(input.scheduledStartAt, input.scheduledEndAt)
			if (input.attendees !== undefined) {
				normalizeAttendees(input.attendees)
			}
			if (input.metadata !== undefined) {
				shallowMergeMetadata(undefined, input.metadata, MAX_METADATA_BYTES)
			}
			let seriesId = input.seriesId ?? undefined
			if (!seriesId && input.seriesName?.trim()) {
				seriesId = this.createSeries(input.seriesName).id
			}
			const resolvedTagIds =
				input.tagIds !== undefined || input.tagNames !== undefined
					? this.normalizeTagIds([
							...(input.tagIds ?? []),
							...this.resolveOrCreateTagIds(input.tagNames),
						])
					: undefined
			const created = this.createMeeting({
				title: input.title,
				scene: input.scene,
				mode: input.mode,
				seriesId,
				tagIds: resolvedTagIds,
				agenda: input.agenda,
				description: input.description,
				scheduledStartAt: input.scheduledStartAt,
				scheduledEndAt: input.scheduledEndAt,
				attendance: input.attendance,
				externalKey,
				attendees: input.attendees,
				metadata: input.metadata,
			})
			const summary = this.getMeetingSummary(created.id) as MeetingSummary
			return { created: true, changed: true, skippedFields: [], meeting: summary }
		}

		const editable = options?.isEditable ? options.isEditable(existing) : existing.status === 'pre'
		const skippedFields: string[] = []
		const recordSkipped = (cond: boolean, field: string) => {
			if (cond) skippedFields.push(field)
		}

		if (!editable) {
			recordSkipped(input.title !== undefined, 'title')
			recordSkipped(input.scene !== undefined, 'scene')
			recordSkipped(input.mode !== undefined, 'mode')
			recordSkipped(input.scheduledStartAt !== undefined, 'scheduledStartAt')
			recordSkipped(input.scheduledEndAt !== undefined, 'scheduledEndAt')
			recordSkipped(input.agenda !== undefined, 'agenda')
			recordSkipped(input.description !== undefined, 'description')
			recordSkipped(input.seriesId !== undefined || input.seriesName !== undefined, 'seriesId')
			recordSkipped(input.tagIds !== undefined || input.tagNames !== undefined, 'tagIds')
			recordSkipped(input.attendees !== undefined, 'attendees')

			const nextAttendance =
				input.attendance !== undefined
					? normalizeAttendance(input.attendance)
					: (existing.attendance ?? 'attending')
			const attendanceChanged = nextAttendance !== (existing.attendance ?? 'attending')
			const metaMerge =
				input.metadata !== undefined
					? shallowMergeMetadata(existing.metadata, input.metadata, MAX_METADATA_BYTES)
					: { merged: existing.metadata ?? {}, changed: false }

			if (!metaMerge.changed && !attendanceChanged) {
				return { created: false, changed: false, skippedFields, meeting: existing }
			}
			const updatedAt = new Date().toISOString()
			this.transaction(() => {
				this.db
					.prepare(
						'UPDATE meetings SET attendance = ?, metadata_json = ?, updated_at = ? WHERE id = ?',
					)
					.run(nextAttendance, JSON.stringify(metaMerge.merged), updatedAt, existing.id)
				this.markSyncDirty('meeting', existing.id, 'upsert')
			})
			const updated = this.getMeetingSummary(existing.id) as MeetingSummary
			writeFileSync(
				join(this.meetingDir(updated.dirName), 'meta.json'),
				`${JSON.stringify(updated, null, 2)}\n`,
				'utf8',
			)
			return { created: false, changed: true, skippedFields, meeting: updated }
		}

		const nextTitle =
			typeof input.title === 'string' && input.title.trim()
				? input.title.trim().slice(0, 120)
				: existing.title
		const nextScene = input.scene ?? existing.scene
		const nextMode = input.mode ?? existing.mode
		const nextAgenda = input.agenda !== undefined ? input.agenda.trim() : existing.agenda
		const nextDescription =
			input.description !== undefined
				? normalizeMeetingDescription(input.description)
				: existing.description

		const range = validateScheduledRange(
			input.scheduledStartAt !== undefined ? input.scheduledStartAt : existing.scheduledStartAt,
			input.scheduledEndAt !== undefined ? input.scheduledEndAt : existing.scheduledEndAt,
		)
		const hasTagPatch = input.tagIds !== undefined || input.tagNames !== undefined
		const nextTagIds = hasTagPatch
			? this.normalizeTagIds([
					...(input.tagIds ?? []),
					...this.resolveOrCreateTagIds(input.tagNames),
				])
			: existing.tagIds
		const nextAttendees =
			input.attendees !== undefined
				? this.resolveAndSyncMeetingAttendees(input.attendees)
				: (existing.attendees ?? [])
		const nextAttendance: MeetingAttendance =
			input.attendance !== undefined
				? normalizeAttendance(input.attendance)
				: (existing.attendance ?? 'attending')
		const metaMerge = shallowMergeMetadata(existing.metadata, input.metadata, MAX_METADATA_BYTES)

		let nextSeriesId: string | null = existing.seriesId ?? null
		let nextSeriesName: string | undefined = existing.seriesName
		let pendingSeriesCreateName: string | undefined
		if (input.seriesId === null || input.seriesId === '') {
			nextSeriesId = null
			nextSeriesName = undefined
		} else if (input.seriesId !== undefined) {
			const serRow = this.db
				.prepare('SELECT id, name FROM meeting_series WHERE id = ?')
				.get(input.seriesId) as { id: string; name: string } | undefined
			nextSeriesId = serRow?.id ?? null
			nextSeriesName = serRow?.name
		} else if (input.seriesName?.trim()) {
			const existingSer = this.db
				.prepare('SELECT id, name FROM meeting_series WHERE LOWER(name) = LOWER(?)')
				.get(input.seriesName.trim().slice(0, 80)) as { id: string; name: string } | undefined
			if (existingSer) {
				nextSeriesId = existingSer.id
				nextSeriesName = existingSer.name
			} else {
				pendingSeriesCreateName = input.seriesName
				nextSeriesName = input.seriesName.trim().slice(0, 80)
			}
		}

		const tagNameMapPre = new Map(this.listTags().map((t) => [t.id, t.name]))
		const currentCtxState = this.readExternalContextState(existing.dirName)
		this.renderSafeContextMarkdown(
			{
				title: nextTitle,
				scene: nextScene,
				agenda: nextAgenda,
				description: nextDescription,
				parentTitle: existing.parentTitle,
				seriesName: nextSeriesName,
				tagNames: nextTagIds
					.map((tid) => tagNameMapPre.get(tid))
					.filter((v): v is string => Boolean(v)),
				annotations: this.loadAnnotationsForMeeting(existing.id),
				...(currentCtxState.rawTail
					? {
							externalTail: currentCtxState.rawTail,
							...(currentCtxState.status === 'corrupted' ? { externalTailVerbatim: true } : {}),
						}
					: {}),
			},
			currentCtxState.status === 'corrupted' ? undefined : currentCtxState.sections,
			currentCtxState.status === 'corrupted',
		)
		if (pendingSeriesCreateName) {
			nextSeriesId = this.createSeries(pendingSeriesCreateName).id
		}

		const tagsChanged = hasTagPatch && !canonicalJsonEqual(existing.tagIds, nextTagIds)
		const attendeesChanged =
			input.attendees !== undefined && !canonicalJsonEqual(existing.attendees ?? [], nextAttendees)
		const fieldsChanged =
			nextTitle !== existing.title ||
			nextScene !== existing.scene ||
			nextMode !== existing.mode ||
			nextAgenda !== existing.agenda ||
			nextDescription !== existing.description ||
			(range.scheduledStartAt ?? undefined) !== existing.scheduledStartAt ||
			(range.scheduledEndAt ?? undefined) !== existing.scheduledEndAt ||
			nextAttendance !== (existing.attendance ?? 'attending') ||
			nextSeriesId !== (existing.seriesId ?? null) ||
			tagsChanged ||
			attendeesChanged ||
			metaMerge.changed

		if (!fieldsChanged) {
			return { created: false, changed: false, skippedFields: [], meeting: existing }
		}

		const nextSnippet = nextDescription
			? nextDescription.slice(0, 90)
			: nextAgenda
				? nextAgenda.split('\n')[0]?.slice(0, 90) || existing.snippet
				: existing.snippet
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET title = ?, scene = ?, mode = ?, series_id = ?, agenda = ?, description = ?,
					     snippet = ?, scheduled_start_at = ?, scheduled_end_at = ?, attendance = ?,
					     attendees_json = ?, metadata_json = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextTitle,
					nextScene,
					nextMode,
					nextSeriesId,
					nextAgenda,
					nextDescription,
					nextSnippet,
					range.scheduledStartAt ?? null,
					range.scheduledEndAt ?? null,
					nextAttendance,
					JSON.stringify(nextAttendees),
					JSON.stringify(metaMerge.merged),
					updatedAt,
					existing.id,
				)
			if (hasTagPatch) {
				this.replaceMeetingTags(existing.id, nextTagIds)
			}
			this.refreshFtsForMeeting(existing.id)
			this.markSyncDirty('meeting', existing.id, 'upsert')
		})

		const updated = this.getMeetingSummary(existing.id) as MeetingSummary
		const annotations = this.loadAnnotationsForMeeting(existing.id)
		this.writeMeetingMetaAndContext(updated, annotations)
		if (nextTitle !== existing.title) {
			const detail = this.getMeeting(existing.id)
			if (detail) {
				const dir = this.meetingDir(detail.dirName)
				writeFileSync(
					join(dir, 'transcript.md'),
					serializeTranscriptToMarkdown(detail.title, detail.turns),
					'utf8',
				)
				writeFileSync(
					join(dir, 'notes.md'),
					serializeNotesToMarkdown(detail.title, detail.notes),
					'utf8',
				)
			}
		}
		return { created: false, changed: true, skippedFields: [], meeting: updated }
	}

	updateMeetingOpenMeta(
		idOrKey: string,
		patch: OpenMeetingPatchInput,
		options?: { isEditable?: (summary: MeetingSummary) => boolean },
	): OpenMeetingPatchResult {
		const existing = this.resolveMeetingIdOrExternalKey(idOrKey)
		if (!existing) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${idOrKey}`)
		}
		const editable = options?.isEditable ? options.isEditable(existing) : existing.status === 'pre'
		const skippedFields: string[] = []

		const nextTitle =
			typeof patch.title === 'string' && patch.title.trim()
				? patch.title.trim().slice(0, 120)
				: existing.title
		let nextSeriesId: string | null = existing.seriesId ?? null
		if (patch.seriesId === null || patch.seriesId === '') {
			nextSeriesId = null
		} else if (patch.seriesId !== undefined) {
			nextSeriesId =
				(
					this.db.prepare('SELECT id FROM meeting_series WHERE id = ?').get(patch.seriesId) as
						{ id: string } | undefined
				)?.id ?? null
		} else if (patch.seriesName?.trim()) {
			nextSeriesId = this.createSeries(patch.seriesName).id
		}
		const hasTagPatch = patch.tagIds !== undefined || patch.tagNames !== undefined
		const nextTagIds = hasTagPatch
			? this.normalizeTagIds([
					...(patch.tagIds ?? []),
					...this.resolveOrCreateTagIds(patch.tagNames),
				])
			: existing.tagIds
		const metaMerge = shallowMergeMetadata(existing.metadata, patch.metadata, MAX_METADATA_BYTES)

		let nextScene = existing.scene
		let nextAgenda = existing.agenda
		let nextDescription = existing.description
		let nextMode = existing.mode
		let nextScheduledStart = existing.scheduledStartAt
		let nextScheduledEnd = existing.scheduledEndAt
		let nextAttendees = existing.attendees ?? []
		let attendeesChanged = false
		const nextAttendance: MeetingAttendance =
			patch.attendance !== undefined
				? normalizeAttendance(patch.attendance)
				: (existing.attendance ?? 'attending')

		if (editable) {
			if (patch.scene !== undefined) nextScene = patch.scene
			if (patch.agenda !== undefined) nextAgenda = patch.agenda.trim()
			if (patch.description !== undefined) {
				nextDescription = normalizeMeetingDescription(patch.description)
			}
			if (patch.mode !== undefined) {
				nextMode = patch.mode
			}
			const candidateStart =
				patch.scheduledStartAt === null
					? undefined
					: patch.scheduledStartAt !== undefined
						? patch.scheduledStartAt
						: existing.scheduledStartAt
			const candidateEnd =
				patch.scheduledEndAt === null
					? undefined
					: patch.scheduledEndAt !== undefined
						? patch.scheduledEndAt
						: existing.scheduledEndAt
			const range = validateScheduledRange(candidateStart, candidateEnd)
			nextScheduledStart = range.scheduledStartAt
			nextScheduledEnd = range.scheduledEndAt
			if (patch.attendees !== undefined) {
				nextAttendees = this.resolveAndSyncMeetingAttendees(patch.attendees)
				attendeesChanged = !canonicalJsonEqual(existing.attendees ?? [], nextAttendees)
			}
		} else {
			if (patch.scene !== undefined) skippedFields.push('scene')
			if (patch.agenda !== undefined) skippedFields.push('agenda')
			if (patch.description !== undefined) skippedFields.push('description')
			if (patch.mode !== undefined) skippedFields.push('mode')
			if (patch.scheduledStartAt !== undefined) skippedFields.push('scheduledStartAt')
			if (patch.scheduledEndAt !== undefined) skippedFields.push('scheduledEndAt')
			if (patch.attendees !== undefined) skippedFields.push('attendees')
		}

		let contextUpdate: { rawTail: string; changed: boolean; count: number } | null = null
		if (patch.context !== undefined) {
			let currentContextMd: string
			try {
				currentContextMd = readFileSync(
					join(this.meetingDir(existing.dirName), 'context.md'),
					'utf8',
				)
			} catch {
				currentContextMd = ''
			}
			const applied = applyExternalContextUpdate(currentContextMd, patch.context)
			contextUpdate = {
				rawTail: applied.rawTail,
				changed: applied.changed,
				count: applied.sections.length,
			}
		}

		const tagsChanged = hasTagPatch && !canonicalJsonEqual(existing.tagIds, nextTagIds)
		const dbChanged =
			nextTitle !== existing.title ||
			nextScene !== existing.scene ||
			nextSeriesId !== (existing.seriesId ?? null) ||
			tagsChanged ||
			nextMode !== existing.mode ||
			nextAgenda !== existing.agenda ||
			nextDescription !== existing.description ||
			nextScheduledStart !== existing.scheduledStartAt ||
			nextScheduledEnd !== existing.scheduledEndAt ||
			nextAttendance !== (existing.attendance ?? 'attending') ||
			attendeesChanged ||
			metaMerge.changed
		const anyChanged = dbChanged || Boolean(contextUpdate?.changed)

		if (!anyChanged) {
			const detail = this.getMeeting(existing.id) as MeetingDetail
			return {
				changed: false,
				skippedFields,
				meeting: detail,
				...(contextUpdate ? { contextSectionsCount: contextUpdate.count } : {}),
			}
		}

		const nextSnippet = nextDescription
			? nextDescription.slice(0, 90)
			: nextAgenda
				? nextAgenda.split('\n')[0]?.slice(0, 90) || existing.snippet
				: existing.snippet
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET title = ?, scene = ?, mode = ?, description = ?, agenda = ?, series_id = ?, snippet = ?,
					     scheduled_start_at = ?, scheduled_end_at = ?, attendance = ?, attendees_json = ?,
					     metadata_json = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextTitle,
					nextScene,
					nextMode,
					nextDescription,
					nextAgenda,
					nextSeriesId,
					nextSnippet,
					nextScheduledStart ?? null,
					nextScheduledEnd ?? null,
					nextAttendance,
					JSON.stringify(nextAttendees),
					JSON.stringify(metaMerge.merged),
					updatedAt,
					existing.id,
				)
			if (hasTagPatch) {
				this.replaceMeetingTags(existing.id, nextTagIds)
			}
			const updatedSummary = this.getMeetingSummary(existing.id) as MeetingSummary
			const annotations = this.loadAnnotationsForMeeting(existing.id)
			this.writeMeetingMetaAndContext(
				updatedSummary,
				annotations,
				contextUpdate ? contextUpdate.rawTail : undefined,
			)
			this.refreshFtsForMeeting(existing.id)
			this.markSyncDirty('meeting', existing.id, 'upsert')
		})

		const detail = this.getMeeting(existing.id) as MeetingDetail
		if (nextTitle !== existing.title) {
			const dir = this.meetingDir(detail.dirName)
			writeFileSync(
				join(dir, 'transcript.md'),
				serializeTranscriptToMarkdown(detail.title, detail.turns),
				'utf8',
			)
			writeFileSync(
				join(dir, 'notes.md'),
				serializeNotesToMarkdown(detail.title, detail.notes),
				'utf8',
			)
		}
		return {
			changed: true,
			skippedFields,
			meeting: detail,
			...(contextUpdate ? { contextSectionsCount: contextUpdate.count } : {}),
		}
	}

	getMeetingProjected(
		idOrKey: string,
		options?: {
			include?: readonly MeetingIncludeSection[]
			transcriptOffset?: number
			transcriptLimit?: number
		},
	): ProjectedMeetingResult | null {
		const summary = this.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) return null

		const includeSet = new Set<MeetingIncludeSection>(
			options?.include && options.include.length > 0
				? options.include
				: ['meta', 'context', 'notes', 'actions', 'entities'],
		)
		const transcriptOffset = Math.max(0, Math.floor(options?.transcriptOffset ?? 0))
		const transcriptLimit = Math.min(500, Math.max(1, Math.floor(options?.transcriptLimit ?? 100)))

		const countRow = this.db
			.prepare('SELECT COUNT(*) AS c FROM transcript_turns WHERE meeting_id = ?')
			.get(summary.id) as { c: number }
		const transcriptTotal = Number(countRow.c)

		const docRow =
			includeSet.has('notes') || includeSet.has('actions') || includeSet.has('entities')
				? (this.db
						.prepare(
							'SELECT workspace_json, notes_json, roso_progress_json FROM meeting_documents WHERE meeting_id = ?',
						)
						.get(summary.id) as
						| {
								workspace_json?: string
								notes_json?: string
								roso_progress_json?: string
						  }
						| undefined)
				: undefined

		const workspace =
			docRow?.workspace_json !== undefined
				? (JSON.parse(docRow.workspace_json) as WorkspaceDocument)
				: undefined
		const notes =
			docRow?.notes_json !== undefined
				? (JSON.parse(docRow.notes_json) as PostMeetingNotes)
				: undefined
		const rosoProgress = docRow ? parseRosoProgress(docRow.roso_progress_json) : undefined

		const turns = includeSet.has('transcript')
			? (
					this.db
						.prepare(
							`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
								is_final, refined, overlap, paralinguistics_json
							 FROM transcript_turns
							 WHERE meeting_id = ?
							 ORDER BY seq ASC
							 LIMIT ? OFFSET ?`,
						)
						.all(summary.id, transcriptLimit, transcriptOffset) as Array<Record<string, unknown>>
				).map(mapTurnRow)
			: undefined

		let contextMarkdown: string | undefined
		if (includeSet.has('context')) {
			try {
				contextMarkdown = readFileSync(join(this.meetingDir(summary.dirName), 'context.md'), 'utf8')
			} catch {
				contextMarkdown = ''
			}
		}

		const projected: Partial<MeetingDetail> & MeetingSummary = { ...summary }
		if (includeSet.has('notes') && notes) projected.notes = notes
		if ((includeSet.has('actions') || includeSet.has('entities')) && workspace) {
			projected.workspace = {
				...workspace,
				entities: includeSet.has('entities')
					? Array.isArray(workspace.entities)
						? workspace.entities
						: []
					: [],
				timelineNodes: includeSet.has('entities') ? workspace.timelineNodes : [],
			}
			if (!includeSet.has('notes') && notes) {
				projected.notes = notes
			}
		}
		if (turns) projected.turns = turns
		if (rosoProgress) projected.rosoProgress = rosoProgress

		return {
			meeting: projected,
			...(contextMarkdown !== undefined ? { contextMarkdown } : {}),
			transcriptTotal,
			transcriptOffset,
			transcriptLimit,
		}
	}

	readMeetingMarkdown(
		idOrKey: string,
		doc: 'context.md' | 'notes.md' | 'workspace.md' | 'transcript.md',
		options?: { maxBytes?: number; maxTurns?: number },
	): { content: string; truncated: boolean; meetingId: string } | null {
		const summary = this.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) return null
		const maxBytes = options?.maxBytes ?? MAX_MCP_RESOURCE_BYTES
		const maxTurns = options?.maxTurns ?? 500

		let raw: string
		let turnTruncated = false
		if (doc === 'transcript.md') {
			const countRow = this.db
				.prepare('SELECT COUNT(*) AS c FROM transcript_turns WHERE meeting_id = ?')
				.get(summary.id) as { c: number }
			const totalTurns = Number(countRow.c)
			const turnRows = this.db
				.prepare(
					`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
						is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns
					 WHERE meeting_id = ?
					 ORDER BY seq ASC
					 LIMIT ?`,
				)
				.all(summary.id, maxTurns) as Array<Record<string, unknown>>
			turnTruncated = totalTurns > turnRows.length
			raw = serializeTranscriptToMarkdown(summary.title, turnRows.map(mapTurnRow))
			if (turnTruncated) {
				raw = `${raw.trimEnd()}\n\n> [truncated: showing first ${turnRows.length} of ${totalTurns} turns; use get_meeting with transcriptOffset/transcriptLimit for remaining turns]\n`
			}
		} else {
			try {
				raw = readFileSync(join(this.meetingDir(summary.dirName), doc), 'utf8')
			} catch {
				raw = ''
			}
		}

		const notice = `\n\n> [truncated at ${maxBytes} bytes; use get_meeting tool for paginated access]\n`
		const result = truncateUtf8WithNotice(raw, maxBytes, notice)
		return {
			content: result.content,
			truncated: turnTruncated || result.truncated,
			meetingId: summary.id,
		}
	}

	listAggregatedActions(
		options?: ListActionsOptions & {
			isNotesReady?: (input: {
				meetingId: string
				status: MeetingStatus
				notes: PostMeetingNotes
				rosoProgress?: RosoProgressState
			}) => boolean
		},
	): AggregatedActionItem[] {
		const statusFilter = options?.status ?? 'open'
		const ownerFilter = options?.owner?.trim().toLowerCase()
		const limit = Math.min(500, Math.max(1, Math.floor(options?.limit ?? 100)))
		const where: string[] = []
		const params: SQLInputValue[] = []

		if (options?.seriesId) {
			where.push('m.series_id = ?')
			params.push(options.seriesId)
		}
		if (options?.updatedSince) {
			where.push('m.updated_at >= ?')
			params.push(normalizeUtcIso(options.updatedSince, 'updatedSince'))
		}
		const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''

		const rows = this.db
			.prepare(
				`SELECT m.id, m.title, m.status, m.series_id, s.name AS series_name, m.updated_at,
					d.notes_json, d.workspace_json, d.roso_progress_json
				 FROM meetings m
				 JOIN meeting_documents d ON d.meeting_id = m.id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 ${whereSql}
				 ORDER BY m.updated_at DESC, m.id ASC`,
			)
			.all(...params) as Array<{
			id: string
			title: string
			status: MeetingStatus
			series_id: string | null
			series_name: string | null
			updated_at: string
			notes_json: string
			workspace_json: string
			roso_progress_json: string
		}>

		const items: AggregatedActionItem[] = []
		for (const row of rows) {
			let parsedNotes: PostMeetingNotes = {
				overview: '',
				decisions: [],
				actions: [],
				risks: [],
				chapters: [],
			}
			let notesActions: ActionItem[]
			let wsActions: ActionItem[] = []
			let rosoProgress: RosoProgressState | undefined
			try {
				const notes = JSON.parse(row.notes_json) as Partial<PostMeetingNotes>
				parsedNotes = {
					overview: notes.overview ?? '',
					decisions: Array.isArray(notes.decisions) ? notes.decisions : [],
					actions: Array.isArray(notes.actions) ? notes.actions : [],
					risks: Array.isArray(notes.risks) ? notes.risks : [],
					chapters: Array.isArray(notes.chapters) ? notes.chapters : [],
				}
				notesActions = parsedNotes.actions
			} catch {
				notesActions = []
			}
			try {
				const ws = JSON.parse(row.workspace_json) as Partial<WorkspaceDocument>
				if (Array.isArray(ws.executiveSummary?.actions)) wsActions = ws.executiveSummary.actions
			} catch {
				wsActions = []
			}
			if (row.roso_progress_json) {
				try {
					const rp = JSON.parse(row.roso_progress_json) as RosoProgressState
					if (rp && typeof rp === 'object') rosoProgress = rp
				} catch {
					rosoProgress = undefined
				}
			}

			const hasPopulatedNotes =
				parsedNotes.overview.trim().length > 0 ||
				parsedNotes.decisions.length > 0 ||
				parsedNotes.actions.length > 0 ||
				parsedNotes.risks.length > 0 ||
				parsedNotes.chapters.length > 0
			const notesReady = options?.isNotesReady
				? options.isNotesReady({
						meetingId: row.id,
						status: row.status,
						notes: parsedNotes,
						...(rosoProgress ? { rosoProgress } : {}),
					})
				: row.status === 'completed' && !rosoProgress?.notesStale && hasPopulatedNotes

			const merged = new Map<
				string,
				{ action: ActionItem; source: 'notes' | 'workspace' | 'both' }
			>()
			if (notesReady) {
				for (const act of notesActions) {
					if (!act?.id) continue
					merged.set(act.id, { action: act, source: 'notes' })
				}
				for (const act of wsActions) {
					if (!act?.id) continue
					const prev = merged.get(act.id)
					if (prev) {
						prev.source = 'both'
					} else {
						merged.set(act.id, { action: act, source: 'workspace' })
					}
				}
			} else {
				for (const act of wsActions) {
					if (!act?.id) continue
					merged.set(act.id, { action: act, source: 'workspace' })
				}
				for (const act of notesActions) {
					if (!act?.id) continue
					const prev = merged.get(act.id)
					if (prev) {
						prev.source = 'both'
					} else {
						merged.set(act.id, { action: act, source: 'notes' })
					}
				}
			}

			for (const entry of merged.values()) {
				if (statusFilter === 'open' && entry.action.done) continue
				if (statusFilter === 'done' && !entry.action.done) continue
				if (ownerFilter) {
					const ownerText = (entry.action.owner ?? '').trim().toLowerCase()
					if (!ownerText.includes(ownerFilter)) continue
				}
				items.push({
					meetingId: row.id,
					meetingTitle: row.title,
					...(row.series_id && row.series_name
						? { seriesId: row.series_id, seriesName: row.series_name }
						: {}),
					meetingUpdatedAt: row.updated_at,
					action: entry.action,
					source: entry.source,
				})
				if (items.length >= limit) return items
			}
		}
		return items
	}

	setActionItemStatus(meetingId: string, actionId: string, done: boolean): SetActionStatusResult {
		const row = this.db
			.prepare(
				`SELECT m.title, m.status, m.dir_name, m.overview, m.decisions_json, d.workspace_json, d.notes_json, d.roso_progress_json
				 FROM meetings m
				 JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(meetingId) as
			| {
					title: string
					status: MeetingStatus
					dir_name: string
					overview: string
					decisions_json: string
					workspace_json: string
					notes_json: string
					roso_progress_json: string | null
			  }
			| undefined
		if (!row) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		const workspace = JSON.parse(row.workspace_json) as WorkspaceDocument
		const notes = JSON.parse(row.notes_json) as PostMeetingNotes
		const wsMatches = workspace.executiveSummary.actions.filter((a) => a.id === actionId)
		const notesMatches = notes.actions.filter((a) => a.id === actionId)

		if (wsMatches.length === 0 && notesMatches.length === 0) {
			throw new OpenPlatformNotFoundError(
				'ACTION_NOT_FOUND',
				`Action item '${actionId}' not found in meeting '${meetingId}'`,
			)
		}

		const wsText = wsMatches[0]?.text.trim().toLowerCase()
		const notesText = notesMatches[0]?.text.trim().toLowerCase()
		let updateWorkspace = wsMatches.length > 0
		let updateNotes = notesMatches.length > 0
		if (wsText !== undefined && notesText !== undefined && wsText !== notesText) {
			// Notes synthesis / regeneration often rewrites action phrasing under the same sequential ID.
			// Update only the authoritative source (matching listAggregatedActions) instead of failing.
			let notesStale = false
			if (row.roso_progress_json) {
				try {
					const parsed = JSON.parse(row.roso_progress_json) as RosoProgressState
					notesStale = Boolean(parsed.notesStale)
				} catch {
					notesStale = false
				}
			}
			const notesAuthoritative = row.status === 'completed' && !notesStale
			updateNotes = notesAuthoritative
			updateWorkspace = !notesAuthoritative
		}

		const wsNeedsUpdate = updateWorkspace && wsMatches.some((a) => a.done !== done)
		const notesNeedsUpdate = updateNotes && notesMatches.some((a) => a.done !== done)

		if (!wsNeedsUpdate && !notesNeedsUpdate) {
			return {
				changed: false,
				workspaceUpdated: false,
				notesUpdated: false,
				meeting: this.getMeeting(meetingId) as MeetingDetail,
			}
		}

		const updatedAt = new Date().toISOString()
		const nextWorkspace: WorkspaceDocument = wsNeedsUpdate
			? {
					...workspace,
					revision: workspace.revision + 1,
					executiveSummary: {
						...workspace.executiveSummary,
						actions: workspace.executiveSummary.actions.map((a) =>
							a.id === actionId ? { ...a, done } : a,
						),
					},
				}
			: workspace
		const nextNotes: PostMeetingNotes = notesNeedsUpdate
			? {
					...notes,
					actions: notes.actions.map((a) => (a.id === actionId ? { ...a, done } : a)),
				}
			: notes

		this.transaction(() => {
			this.db.prepare('UPDATE meetings SET updated_at = ? WHERE id = ?').run(updatedAt, meetingId)
			this.db
				.prepare(
					'UPDATE meeting_documents SET workspace_json = ?, notes_json = ?, updated_at = ? WHERE meeting_id = ?',
				)
				.run(JSON.stringify(nextWorkspace), JSON.stringify(nextNotes), updatedAt, meetingId)
			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		const dir = this.meetingDir(row.dir_name)
		if (wsNeedsUpdate) {
			writeFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(nextWorkspace), 'utf8')
		}
		if (notesNeedsUpdate) {
			writeFileSync(join(dir, 'notes.md'), serializeNotesToMarkdown(row.title, nextNotes), 'utf8')
		}

		return {
			changed: true,
			workspaceUpdated: wsNeedsUpdate,
			notesUpdated: notesNeedsUpdate,
			meeting: this.getMeeting(meetingId) as MeetingDetail,
		}
	}

	deleteMeeting(id: string): boolean {
		const row = this.db.prepare('SELECT dir_name FROM meetings WHERE id = ?').get(id) as
			{ dir_name: string } | undefined
		if (!row) return false

		this.transaction(() => {
			this.db
				.prepare(
					`DELETE FROM plugin_runs
					 WHERE scope = 'meeting'
					   AND run_id IN (SELECT run_id FROM plugin_run_meetings WHERE meeting_id = ?)`,
				)
				.run(id)
			this.deleteFtsForMeeting(id)
			this.db.prepare('DELETE FROM sync_blobs WHERE meeting_id = ?').run(id)
			this.db.prepare('DELETE FROM meetings WHERE id = ?').run(id)
			this.markSyncDirty('meeting', id, 'delete', true)
		})

		rmSync(this.meetingDir(row.dir_name), { recursive: true, force: true })
		return true
	}

	appendOrUpdateTurn(meetingId: string, turn: TranscriptTurn): TranscriptTurn[] {
		const meta = this.db
			.prepare('SELECT title, dir_name, snippet FROM meetings WHERE id = ?')
			.get(meetingId) as { title: string; dir_name: string; snippet: string } | undefined
		if (!meta) return []

		const nextTurns = this.transaction(() => {
			const existing = this.db
				.prepare('SELECT seq FROM transcript_turns WHERE meeting_id = ? AND id = ?')
				.get(meetingId, turn.id) as { seq: number } | undefined

			if (existing) {
				this.db
					.prepare(
						`UPDATE transcript_turns
						 SET track = ?, speaker = ?, at_clock = ?, start_ms = ?, end_ms = ?,
							 text = ?, translation = ?, is_final = ?, refined = ?, overlap = ?, paralinguistics_json = ?
						 WHERE meeting_id = ? AND id = ?`,
					)
					.run(
						turn.track,
						turn.speaker,
						turn.at,
						turn.startMs,
						turn.endMs,
						turn.text,
						turn.translation ?? null,
						turn.final ? 1 : 0,
						turn.refined ? 1 : 0,
						turn.overlap ? 1 : 0,
						turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
						meetingId,
						turn.id,
					)
			} else {
				const maxRow = this.db
					.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_turns WHERE meeting_id = ?')
					.get(meetingId) as { m: number }
				this.db
					.prepare(
						`INSERT INTO transcript_turns (
							meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
							text, translation, is_final, refined, overlap, paralinguistics_json
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						meetingId,
						turn.id,
						Number(maxRow.m) + 1,
						turn.track,
						turn.speaker,
						turn.at,
						turn.startMs,
						turn.endMs,
						turn.text,
						turn.translation ?? null,
						turn.final ? 1 : 0,
						turn.refined ? 1 : 0,
						turn.overlap ? 1 : 0,
						turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
					)
			}

			const turnRows = this.db
				.prepare(
					`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
						is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns WHERE meeting_id = ? ORDER BY seq ASC`,
				)
				.all(meetingId) as Array<Record<string, unknown>>
			const turns = turnRows.map(mapTurnRow)

			const snippet = turn.text.slice(0, 90) || meta.snippet
			const hasEn = turns.some((t) => /[a-zA-Z]{4,}/.test(t.text))
			const hasZh = turns.some((t) => /[\u4e00-\u9fff]/.test(t.text))
			const languages = hasEn && hasZh ? '中英' : hasEn ? 'English' : '中文'

			this.db
				.prepare(
					'UPDATE meetings SET snippet = ?, languages = ?, turn_count = ?, updated_at = ? WHERE id = ?',
				)
				.run(snippet, languages, turns.length, new Date().toISOString(), meetingId)

			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
			return turns
		})

		writeFileSync(
			join(this.meetingDir(meta.dir_name), 'transcript.md'),
			serializeTranscriptToMarkdown(meta.title, nextTurns),
			'utf8',
		)
		return nextTurns
	}

	replaceAllTurns(meetingId: string, turns: readonly TranscriptTurn[]): void {
		const meta = this.db
			.prepare('SELECT title, dir_name FROM meetings WHERE id = ?')
			.get(meetingId) as { title: string; dir_name: string } | undefined
		if (!meta) return

		this.transaction(() => {
			this.db.prepare('DELETE FROM transcript_turns WHERE meeting_id = ?').run(meetingId)
			const stmt = this.db.prepare(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			turns.forEach((turn, idx) => {
				stmt.run(
					meetingId,
					turn.id,
					idx + 1,
					turn.track,
					turn.speaker,
					turn.at,
					turn.startMs,
					turn.endMs,
					turn.text,
					turn.translation ?? null,
					turn.final ? 1 : 0,
					turn.refined ? 1 : 0,
					turn.overlap ? 1 : 0,
					turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
				)
			})
			this.db
				.prepare('UPDATE meetings SET turn_count = ?, updated_at = ? WHERE id = ?')
				.run(turns.length, new Date().toISOString(), meetingId)
			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		writeFileSync(
			join(this.meetingDir(meta.dir_name), 'transcript.md'),
			serializeTranscriptToMarkdown(meta.title, turns),
			'utf8',
		)
	}

	saveWorkspace(meetingId: string, workspace: WorkspaceDocument): void {
		const meta = this.db
			.prepare('SELECT dir_name, description, overview, snippet FROM meetings WHERE id = ?')
			.get(meetingId) as
			{ dir_name: string; description: string; overview: string; snippet: string } | undefined
		if (!meta) return

		const overview = workspace.executiveSummary.overview || meta.overview
		const decisions = workspace.executiveSummary.decisions
		const snippet = meta.description || overview.slice(0, 90) || meta.snippet
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET overview = ?, decisions_json = ?, snippet = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(overview, JSON.stringify(decisions), snippet, updatedAt, meetingId)

			this.db
				.prepare(
					'UPDATE meeting_documents SET workspace_json = ?, updated_at = ? WHERE meeting_id = ?',
				)
				.run(JSON.stringify(workspace), updatedAt, meetingId)

			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		writeFileSync(
			join(this.meetingDir(meta.dir_name), 'workspace.md'),
			serializeWorkspaceToMarkdown(workspace),
			'utf8',
		)
	}

	saveNotes(
		meetingId: string,
		notes: PostMeetingNotes,
		options?: { clearNotesStale?: boolean; setNotesStale?: boolean },
	): void {
		const meta = this.db
			.prepare('SELECT title, dir_name, overview, decisions_json FROM meetings WHERE id = ?')
			.get(meetingId) as
			{ title: string; dir_name: string; overview: string; decisions_json: string } | undefined
		if (!meta) return

		const existingDecisions = JSON.parse(meta.decisions_json || '[]') as string[]
		const overview = notes.overview || meta.overview
		const decisions = notes.decisions.length > 0 ? notes.decisions : existingDecisions
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET overview = ?, decisions_json = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(overview, JSON.stringify(decisions), updatedAt, meetingId)

			this.db
				.prepare('UPDATE meeting_documents SET notes_json = ?, updated_at = ? WHERE meeting_id = ?')
				.run(JSON.stringify(notes), updatedAt, meetingId)

			if (options?.clearNotesStale) {
				this.writeRosoNotesStaleFlag(meetingId, false, updatedAt)
			} else if (options?.setNotesStale) {
				this.writeRosoNotesStaleFlag(meetingId, true, updatedAt)
			}

			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		writeFileSync(
			join(this.meetingDir(meta.dir_name), 'notes.md'),
			serializeNotesToMarkdown(meta.title, notes),
			'utf8',
		)
	}

	upsertAnnotation(annotation: UserAnnotation): UserAnnotation {
		const summary = this.getMeetingSummary(annotation.meetingId)
		if (!summary) return annotation

		this.transaction(() => {
			const exists = this.db
				.prepare('SELECT id FROM annotations WHERE id = ?')
				.get(annotation.id) as { id: string } | undefined

			if (exists) {
				this.db
					.prepare(
						`UPDATE annotations
						 SET scope = ?, target_id = ?, quote = ?, note = ?, status = ?, result = ?
						 WHERE id = ?`,
					)
					.run(
						annotation.scope,
						annotation.targetId,
						annotation.quote,
						annotation.note,
						annotation.status,
						annotation.result ?? null,
						annotation.id,
					)
			} else {
				const maxRow = this.db
					.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM annotations WHERE meeting_id = ?')
					.get(annotation.meetingId) as { m: number }
				this.db
					.prepare(
						`INSERT INTO annotations (
							id, meeting_id, seq, scope, target_id, quote, note, status, result, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						annotation.id,
						annotation.meetingId,
						Number(maxRow.m) + 1,
						annotation.scope,
						annotation.targetId,
						annotation.quote,
						annotation.note,
						annotation.status,
						annotation.result ?? null,
						annotation.createdAt,
					)
			}
			this.refreshFtsForMeeting(annotation.meetingId)
			this.markSyncDirty('meeting', annotation.meetingId, 'upsert')
		})

		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations WHERE meeting_id = ? ORDER BY seq DESC`,
			)
			.all(annotation.meetingId) as Array<Record<string, unknown>>
		this.writeMeetingMetaAndContext(summary, annRows.map(mapAnnotationRow))
		return annotation
	}

	savePluginRun(run: PluginRunRecord): void {
		const fileCount = countPluginRunDeliverables(run)
		const localOnly = isLocalOnlyPluginRun(run)
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO plugin_runs (
						run_id, plugin_id, command_id, scope, status, file_count, run_json, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(run_id) DO UPDATE SET
						status = excluded.status,
						file_count = excluded.file_count,
						run_json = excluded.run_json`,
				)
				.run(
					run.runId,
					run.pluginId,
					run.commandId,
					run.scope,
					run.status,
					fileCount,
					JSON.stringify(run),
					run.createdAt,
				)

			this.db.prepare('DELETE FROM plugin_run_meetings WHERE run_id = ?').run(run.runId)
			const insertLink = this.db.prepare(
				'INSERT OR IGNORE INTO plugin_run_meetings (run_id, meeting_id) VALUES (?, ?)',
			)
			const existsStmt = this.db.prepare('SELECT id FROM meetings WHERE id = ?')
			const linkedIds: string[] = []
			for (const meetingId of run.meetingIds) {
				if (existsStmt.get(meetingId)) {
					insertLink.run(run.runId, meetingId)
					linkedIds.push(meetingId)
				}
			}

			if (run.scope === 'meeting') {
				const recalcStmt = this.db.prepare(`
					UPDATE meetings
					SET artifact_count = COALESCE((
						SELECT SUM(pr.file_count)
						FROM plugin_run_meetings prm
						JOIN plugin_runs pr ON pr.run_id = prm.run_id
						WHERE prm.meeting_id = ?
						  AND pr.status = 'succeeded'
						  AND pr.scope = 'meeting'
					), 0)
					WHERE id = ?
				`)
				for (const meetingId of linkedIds) {
					recalcStmt.run(meetingId, meetingId)
					if (!localOnly) {
						this.markSyncDirty('meeting', meetingId, 'upsert')
					}
				}
			}
		})
	}

	getPluginRun(runId: string): PluginRunRecord | null {
		const row = this.db.prepare('SELECT run_json FROM plugin_runs WHERE run_id = ?').get(runId) as
			| { run_json: string }
			| undefined
		if (!row) return null
		try {
			return JSON.parse(row.run_json) as PluginRunRecord
		} catch {
			return null
		}
	}

	failStaleRunningPluginRuns(): number {
		const rows = this.db
			.prepare("SELECT run_id, run_json FROM plugin_runs WHERE status IN ('running', 'queued')")
			.all() as Array<{ run_id: string; run_json: string }>
		if (rows.length === 0) return 0
		let updated = 0
		this.transaction(() => {
			for (const row of rows) {
				try {
					const parsed = JSON.parse(row.run_json) as PluginRunRecord
					const failed: PluginRunRecord = {
						...parsed,
						status: 'failed',
						cancelled: true,
						results: [],
						error: parsed.error || 'Interrupted by daemon restart',
					}
					this.db
						.prepare(
							`UPDATE plugin_runs
							 SET status = 'failed', file_count = 0, run_json = ?
							 WHERE run_id = ?`,
						)
						.run(JSON.stringify(failed), row.run_id)
					updated += 1
				} catch {
					// Skip unparseable rows
				}
			}
		})
		return updated
	}

	listPluginRuns(limit = 200): PluginRunRecord[] {
		const rows = this.db
			.prepare('SELECT run_json FROM plugin_runs ORDER BY created_at DESC LIMIT ?')
			.all(Math.max(1, limit)) as Array<{ run_json: string }>
		return rows.map((r) => JSON.parse(r.run_json) as PluginRunRecord)
	}

	rebuildIndexFromFiles(): { rebuiltMeetings: number } {
		const meetingsRoot = join(this.rootDir, 'meetings')
		if (!existsSync(meetingsRoot)) return { rebuiltMeetings: 0 }
		let count = 0

		this.transaction(() => {
			for (const entry of readdirSync(meetingsRoot, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue
				const dir = join(meetingsRoot, entry.name)
				const metaPath = join(dir, 'meta.json')
				if (!existsSync(metaPath)) continue
				try {
					const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as MeetingSummary
					const exists = this.db.prepare('SELECT 1 FROM meetings WHERE id = ?').get(meta.id)
					if (exists) {
						this.refreshFtsForMeeting(meta.id)
					} else {
						const transcriptText = existsSync(join(dir, 'transcript.md'))
							? readFileSync(join(dir, 'transcript.md'), 'utf8')
							: ''
						const notesText = existsSync(join(dir, 'notes.md'))
							? readFileSync(join(dir, 'notes.md'), 'utf8')
							: ''
						this.db.prepare('DELETE FROM meetings_fts WHERE meeting_id = ?').run(meta.id)
						this.db
							.prepare('INSERT INTO meetings_fts (meeting_id, title, body_text) VALUES (?, ?, ?)')
							.run(
								meta.id,
								meta.title,
								`${meta.description ?? ''}\n${meta.agenda}\n${transcriptText}\n${notesText}`,
							)
					}
					count++
				} catch {
					// Skip malformed directories
				}
			}

			const threadRows = this.db.prepare('SELECT id FROM vault_ai_threads').all() as Array<{
				id: string
			}>
			for (const row of threadRows) {
				this.refreshVaultAiFts(row.id)
			}
		})
		return { rebuiltMeetings: count }
	}

	getSyncMeta(key: string): string | null {
		const row = this.db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key) as
			{ value: string } | undefined
		return row ? String(row.value) : null
	}

	setSyncMeta(key: string, value: string): void {
		this.db
			.prepare(
				`INSERT INTO sync_meta (key, value) VALUES (?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			)
			.run(key, value)
	}

	getSyncEntity(entityType: SyncEntityType, entityId: string): SyncEntityRow | null {
		const row = this.db
			.prepare(
				`SELECT entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, updated_at
				 FROM sync_entities WHERE entity_type = ? AND entity_id = ?`,
			)
			.get(entityType, entityId) as Record<string, unknown> | undefined
		if (!row) return null
		return {
			entityType: String(row.entity_type) as SyncEntityType,
			entityId: String(row.entity_id),
			cloudVersion: Number(row.cloud_version),
			dirty: Number(row.dirty) !== 0,
			deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null,
			contentSha256: String(row.content_sha256 ?? ''),
			updatedAt: String(row.updated_at),
		}
	}

	listDirtySyncEntities(): SyncEntityRow[] {
		const rows = this.db
			.prepare(
				`SELECT entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, updated_at
				 FROM sync_entities
				 WHERE dirty = 1
				 ORDER BY
					CASE entity_type
						WHEN 'tag' THEN 1
						WHEN 'series' THEN 2
						WHEN 'glossary' THEN 3
						WHEN 'meeting' THEN 4
						ELSE 5
					END ASC,
					updated_at ASC`,
			)
			.all() as Array<Record<string, unknown>>
		return rows.map((row) => ({
			entityType: String(row.entity_type) as SyncEntityType,
			entityId: String(row.entity_id),
			cloudVersion: Number(row.cloud_version),
			dirty: true,
			deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null,
			contentSha256: String(row.content_sha256 ?? ''),
			updatedAt: String(row.updated_at),
		}))
	}

	countDirtySyncEntities(): number {
		const row = this.db
			.prepare('SELECT COUNT(*) AS c FROM sync_entities WHERE dirty = 1')
			.get() as { c: number }
		return Number(row.c ?? 0)
	}

	markSyncEntitySynced(
		entityType: SyncEntityType,
		entityId: string,
		cloudVersion: number,
		contentSha256 = '',
		deletedAt: string | null = null,
		expectedMutationGen?: number,
	): void {
		const mutatedSinceRead =
			expectedMutationGen !== undefined &&
			this.getSyncMutationGen(entityType, entityId) !== expectedMutationGen
				? 1
				: 0
		const nowIso = new Date().toISOString()
		this.db
			.prepare(
				`INSERT INTO sync_entities (entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(entity_type, entity_id) DO UPDATE SET
					cloud_version = excluded.cloud_version,
					dirty = excluded.dirty,
					deleted_at = CASE WHEN excluded.dirty = 1 THEN sync_entities.deleted_at ELSE excluded.deleted_at END,
					content_sha256 = CASE WHEN excluded.content_sha256 != '' THEN excluded.content_sha256 ELSE sync_entities.content_sha256 END,
					updated_at = CASE WHEN excluded.dirty = 1 THEN sync_entities.updated_at ELSE excluded.updated_at END`,
			)
			.run(entityType, entityId, cloudVersion, mutatedSinceRead, deletedAt, contentSha256, nowIso)
	}

	seedUntrackedEntitiesForSync(): number {
		const nowIso = new Date().toISOString()
		let seeded = 0
		this.transaction(() => {
			const insert = this.db.prepare(
				`INSERT OR IGNORE INTO sync_entities
				 (entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, updated_at)
				 VALUES (?, ?, 0, 1, NULL, '', ?)`,
			)
			for (const tag of this.listTags()) {
				const r = insert.run('tag', tag.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
			for (const ser of this.listSeries()) {
				const r = insert.run('series', ser.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
			if (this.getGlossary().length > 0) {
				const r = insert.run('glossary', 'default', nowIso)
				seeded += Number(r.changes ?? 0)
			}
			const mtgRows = this.db.prepare('SELECT id FROM meetings').all() as Array<{ id: string }>
			for (const m of mtgRows) {
				const r = insert.run('meeting', m.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
			const threadRows = this.db.prepare('SELECT id FROM vault_ai_threads').all() as Array<{
				id: string
			}>
			for (const th of threadRows) {
				const r = insert.run('vault_ai_thread', th.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
		})
		return seeded
	}

	upsertSyncBlob(blob: Omit<SyncBlobRow, 'updatedAt'>): void {
		const nowIso = new Date().toISOString()
		this.db
			.prepare(
				`INSERT INTO sync_blobs (
					meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(meeting_id, kind, slot) DO UPDATE SET
					sha256 = excluded.sha256,
					mime_type = excluded.mime_type,
					size_bytes = excluded.size_bytes,
					codec = excluded.codec,
					uploaded = excluded.uploaded,
					local_rel_path = CASE WHEN excluded.local_rel_path != '' THEN excluded.local_rel_path ELSE sync_blobs.local_rel_path END,
					updated_at = excluded.updated_at`,
			)
			.run(
				blob.meetingId,
				blob.kind,
				blob.slot,
				blob.sha256,
				blob.mimeType,
				blob.sizeBytes,
				blob.codec,
				blob.uploaded ? 1 : 0,
				blob.localRelPath,
				nowIso,
			)
	}

	getSyncBlob(meetingId: string, kind: 'audio' | 'artifact', slot: string): SyncBlobRow | null {
		const row = this.db
			.prepare(
				`SELECT meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				 FROM sync_blobs WHERE meeting_id = ? AND kind = ? AND slot = ?`,
			)
			.get(meetingId, kind, slot) as Record<string, unknown> | undefined
		if (!row) return null
		return {
			meetingId: String(row.meeting_id),
			kind: String(row.kind) as 'audio' | 'artifact',
			slot: String(row.slot),
			sha256: String(row.sha256),
			mimeType: String(row.mime_type),
			sizeBytes: Number(row.size_bytes),
			codec: String(row.codec ?? ''),
			uploaded: Number(row.uploaded) !== 0,
			localRelPath: String(row.local_rel_path ?? ''),
			updatedAt: String(row.updated_at),
		}
	}

	listMeetingSyncBlobs(meetingId: string): SyncBlobRow[] {
		const rows = this.db
			.prepare(
				`SELECT meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				 FROM sync_blobs WHERE meeting_id = ? ORDER BY kind ASC, slot ASC`,
			)
			.all(meetingId) as Array<Record<string, unknown>>
		return rows.map((row) => ({
			meetingId: String(row.meeting_id),
			kind: String(row.kind) as 'audio' | 'artifact',
			slot: String(row.slot),
			sha256: String(row.sha256),
			mimeType: String(row.mime_type),
			sizeBytes: Number(row.size_bytes),
			codec: String(row.codec ?? ''),
			uploaded: Number(row.uploaded) !== 0,
			localRelPath: String(row.local_rel_path ?? ''),
			updatedAt: String(row.updated_at),
		}))
	}

	remapTagId(
		oldId: string,
		canonicalId: string,
		canonicalRecord: { name: string; color: TagColor; sortOrder: number; createdAt: string },
		cloudVersion: number,
	): void {
		if (oldId === canonicalId) {
			this.markSyncEntitySynced('tag', canonicalId, cloudVersion)
			return
		}
		this.transaction(() => {
			this.db
				.prepare('DELETE FROM tags WHERE id != ? AND name = ? COLLATE NOCASE')
				.run(canonicalId, canonicalRecord.name)
			const safeColor: TagColor = TAG_COLORS.includes(canonicalRecord.color)
				? canonicalRecord.color
				: 'blue'
			this.db
				.prepare(
					`INSERT INTO tags (id, name, color, sort_order, created_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						sort_order = excluded.sort_order`,
				)
				.run(
					canonicalId,
					canonicalRecord.name,
					safeColor,
					canonicalRecord.sortOrder,
					canonicalRecord.createdAt,
				)
			const linkedMeetings = this.db
				.prepare('SELECT meeting_id FROM meeting_tags WHERE tag_id = ?')
				.all(oldId) as Array<{ meeting_id: string }>
			const ins = this.db.prepare(
				'INSERT OR IGNORE INTO meeting_tags (meeting_id, tag_id) VALUES (?, ?)',
			)
			for (const row of linkedMeetings) {
				ins.run(row.meeting_id, canonicalId)
			}
			this.db.prepare('DELETE FROM tags WHERE id = ?').run(oldId)
			this.db
				.prepare("DELETE FROM sync_entities WHERE entity_type = 'tag' AND entity_id = ?")
				.run(oldId)
			this.markSyncEntitySynced('tag', canonicalId, cloudVersion)
		})
	}

	remapSeriesId(
		oldId: string,
		canonicalId: string,
		canonicalRecord: {
			name: string
			color?: TagColor
			description?: string
			createdAt: string
			updatedAt?: string
		},
		cloudVersion: number,
	): void {
		if (oldId === canonicalId) {
			this.markSyncEntitySynced('series', canonicalId, cloudVersion)
			return
		}
		this.transaction(() => {
			const existingLocal = this.getSeries(oldId) ?? this.getSeries(canonicalId)
			const safeColor: TagColor =
				canonicalRecord.color &&
				(SERIES_COLORS as readonly string[]).includes(canonicalRecord.color)
					? canonicalRecord.color
					: (existingLocal?.color ?? pickNextSeriesColor(this.listSeries().map((s) => s.color)))
			const safeDesc = canonicalRecord.description ?? existingLocal?.description ?? ''
			const safeUpdatedAt = canonicalRecord.updatedAt || canonicalRecord.createdAt
			this.db
				.prepare('DELETE FROM meeting_series WHERE id != ? AND name = ? COLLATE NOCASE')
				.run(canonicalId, canonicalRecord.name)
			this.db
				.prepare(
					`INSERT INTO meeting_series (id, name, color, description, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						description = excluded.description,
						updated_at = excluded.updated_at`,
				)
				.run(
					canonicalId,
					canonicalRecord.name,
					safeColor,
					safeDesc,
					canonicalRecord.createdAt,
					safeUpdatedAt,
				)
			this.db
				.prepare('UPDATE meetings SET series_id = ? WHERE series_id = ?')
				.run(canonicalId, oldId)
			this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(oldId)
			this.db
				.prepare("DELETE FROM sync_entities WHERE entity_type = 'series' AND entity_id = ?")
				.run(oldId)
			this.markSyncEntitySynced('series', canonicalId, cloudVersion)
		})
	}

	applyRemoteTag(tag: WorkspaceTag, cloudVersion: number): void {
		const safeColor: TagColor = TAG_COLORS.includes(tag.color) ? tag.color : 'blue'
		this.transaction(() => {
			const conflict = this.db
				.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE AND id != ?')
				.get(tag.name, tag.id) as { id: string } | undefined
			if (conflict) {
				this.remapTagId(
					conflict.id,
					tag.id,
					{ name: tag.name, color: safeColor, sortOrder: tag.sortOrder, createdAt: tag.createdAt },
					cloudVersion,
				)
				return
			}
			this.db
				.prepare(
					`INSERT INTO tags (id, name, color, sort_order, created_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						sort_order = excluded.sort_order`,
				)
				.run(tag.id, tag.name, safeColor, tag.sortOrder, tag.createdAt)
			this.markSyncEntitySynced('tag', tag.id, cloudVersion)
		})
	}

	applyRemoteDeleteTag(tagId: string, cloudVersion: number, deletedAt: string): void {
		this.transaction(() => {
			this.db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
			this.markSyncEntitySynced('tag', tagId, cloudVersion, '', deletedAt)
		})
	}

	applyRemoteSeries(
		series: {
			id: string
			name: string
			color?: TagColor
			description?: string
			createdAt: string
			updatedAt?: string
		},
		cloudVersion: number,
	): void {
		this.transaction(() => {
			const conflict = this.db
				.prepare('SELECT id FROM meeting_series WHERE name = ? COLLATE NOCASE AND id != ?')
				.get(series.name, series.id) as { id: string } | undefined
			if (conflict) {
				this.remapSeriesId(
					conflict.id,
					series.id,
					{
						name: series.name,
						color: series.color,
						description: series.description,
						createdAt: series.createdAt,
						updatedAt: series.updatedAt,
					},
					cloudVersion,
				)
				return
			}
			const existing = this.getSeries(series.id)
			const safeColor: TagColor =
				series.color && (SERIES_COLORS as readonly string[]).includes(series.color)
					? series.color
					: (existing?.color ?? pickNextSeriesColor(this.listSeries().map((s) => s.color)))
			const safeDesc =
				series.description !== undefined ? series.description : (existing?.description ?? '')
			const safeUpdatedAt = series.updatedAt || series.createdAt
			this.db
				.prepare(
					`INSERT INTO meeting_series (id, name, color, description, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						description = excluded.description,
						updated_at = excluded.updated_at`,
				)
				.run(series.id, series.name, safeColor, safeDesc, series.createdAt, safeUpdatedAt)
			this.markSyncEntitySynced('series', series.id, cloudVersion)
		})
	}

	applyRemoteDeleteSeries(seriesId: string, cloudVersion: number, deletedAt: string): void {
		this.transaction(() => {
			this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(seriesId)
			this.markSyncEntitySynced('series', seriesId, cloudVersion, '', deletedAt)
		})
	}

	applyRemoteGlossary(terms: readonly string[], cloudVersion: number): string[] {
		const md = serializeGlossaryMarkdown(terms)
		writeFileSync(join(this.rootDir, 'glossary.md'), md, 'utf8')
		const normalized = parseGlossaryMarkdown(md)
		this.setSyncMeta('glossary_synced_terms_json', JSON.stringify(normalized))
		this.markSyncEntitySynced('glossary', 'default', cloudVersion)
		return normalized
	}

	exportMeetingBundle(meetingId: string): SyncedMeetingBundle | null {
		const detail = this.getMeeting(meetingId)
		if (!detail) return null
		const contextState = this.readExternalContextState(detail.dirName)
		if (contextState.status === 'corrupted') {
			throw new OpenPlatformConflictError(
				'CORRUPTED_EXTERNAL_SECTIONS',
				`Cannot export meeting '${meetingId}' with corrupted context.md tail: ${contextState.reason}`,
			)
		}
		const {
			turns,
			workspace,
			annotations,
			notes,
			pluginRuns,
			hasAudio: _ha,
			rosoProgress,
			lifecycle: _lc,
			...summary
		} = detail
		const syncableRuns = pluginRuns.filter(
			(run) => run.scope === 'meeting' && run.status === 'succeeded' && !isLocalOnlyPluginRun(run),
		)
		const syncableArtifactCount = syncableRuns.reduce(
			(sum, run) => sum + countPluginRunDeliverables(run),
			0,
		)
		const blobs = this.listMeetingSyncBlobs(meetingId).map((b) => ({
			kind: b.kind,
			slot: b.slot,
			sha256: b.sha256,
			mimeType: b.mimeType,
			sizeBytes: b.sizeBytes,
			codec: b.codec,
			...(b.localRelPath ? { relPath: b.localRelPath } : {}),
		}))
		return {
			schemaVersion: 1,
			meeting: {
				...summary,
				artifactCount: syncableArtifactCount,
			},
			turns,
			workspace,
			annotations,
			notes,
			pluginRuns: syncableRuns,
			...(rosoProgress ? { rosoProgress } : {}),
			...(contextState.sections.length > 0
				? { externalContextSections: contextState.sections }
				: {}),
			blobs,
		}
	}

	private tryAttachConflictKey(
		meta: Record<string, unknown>,
		conflictKey: string,
	): Record<string, unknown> {
		const candidate = { ...meta, conflictExternalKey: conflictKey }
		if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_METADATA_BYTES) {
			return candidate
		}
		console.warn(
			`Skipping conflictExternalKey metadata note for '${conflictKey}': exceeds ${MAX_METADATA_BYTES} bytes`,
		)
		return meta
	}

	applyRemoteMeetingBundle(
		bundle: SyncedMeetingBundle,
		cloudVersion: number,
		contentSha256: string,
		options?: { isConflictMerge?: boolean },
	): MeetingDetail {
		const m = bundle.meeting
		const range = validateScheduledRange(m.scheduledStartAt, m.scheduledEndAt)
		let effectiveExternalKey =
			m.externalKey !== undefined ? normalizeExternalKey(m.externalKey) : undefined
		const normalizedAttendees =
			m.attendees !== undefined ? this.resolveAndSyncMeetingAttendees(m.attendees) : []
		const normalizedAttendance: MeetingAttendance =
			m.attendance !== undefined ? normalizeAttendance(m.attendance) : 'attending'
		let effectiveMetadata =
			m.metadata !== undefined
				? shallowMergeMetadata(undefined, m.metadata, MAX_METADATA_BYTES).merged
				: {}

		const existingDirRow = this.db
			.prepare('SELECT dir_name FROM meetings WHERE id = ?')
			.get(m.id) as { dir_name: string } | undefined
		let dirName = existingDirRow?.dir_name || m.dirName
		const dirCollision = this.db
			.prepare('SELECT id FROM meetings WHERE dir_name = ? AND id != ?')
			.get(dirName, m.id) as { id: string } | undefined
		if (dirCollision) {
			dirName = `${dirName}_${m.id.slice(-4)}`
		}

		const localContextState = existingDirRow
			? this.readExternalContextState(existingDirRow.dir_name)
			: ({ status: 'empty', sections: [], rawTail: '' } as const)
		const validatedRemoteSections =
			bundle.externalContextSections === undefined
				? []
				: validateExternalContextSections(bundle.externalContextSections)
		let expectedSections: ExternalContextSection[]
		let externalTailOverride: string | undefined
		if (localContextState.status === 'corrupted') {
			throw new OpenPlatformConflictError(
				'CORRUPTED_EXTERNAL_SECTIONS',
				`Cannot apply remote meeting '${m.id}' with corrupted local context.md tail: ${localContextState.reason}`,
			)
		} else if (options?.isConflictMerge) {
			expectedSections = mergeExternalContextSections(
				validatedRemoteSections,
				localContextState.sections,
			)
			externalTailOverride = serializeExternalContextTail(expectedSections)
		} else {
			expectedSections = validatedRemoteSections
			externalTailOverride = serializeExternalContextTail(validatedRemoteSections)
		}

		const parentRow = m.parentMeetingId
			? (this.db.prepare('SELECT id, title FROM meetings WHERE id = ?').get(m.parentMeetingId) as
					{ id: string; title: string } | undefined)
			: undefined
		const seriesRow = m.seriesId
			? (this.db.prepare('SELECT id, name FROM meeting_series WHERE id = ?').get(m.seriesId) as
					{ id: string; name: string } | undefined)
			: undefined
		const parentExists = Boolean(parentRow)
		const seriesExists = Boolean(seriesRow)
		const validTagIds = this.normalizeTagIds(m.tagIds)
		const tagNameMapPre = new Map(this.listTags().map((t) => [t.id, t.name]))
		this.renderSafeContextMarkdown(
			{
				title: m.title,
				scene: m.scene,
				agenda: m.agenda,
				description: m.description,
				parentTitle: parentRow?.title,
				seriesName: seriesRow?.name,
				tagNames: validTagIds
					.map((tid) => tagNameMapPre.get(tid))
					.filter((v): v is string => Boolean(v)),
				annotations: bundle.annotations ?? [],
				...(externalTailOverride ? { externalTail: externalTailOverride } : {}),
			},
			expectedSections,
		)
		let demotedLocalMeetingId: string | null = null

		this.transaction(() => {
			if (effectiveExternalKey) {
				const keyCollision = this.db
					.prepare(
						`SELECT id, status, duration_sec, turn_count, created_at, metadata_json
						 FROM meetings WHERE external_key = ? AND id != ?`,
					)
					.get(effectiveExternalKey, m.id) as
					| {
							id: string
							status: string
							duration_sec: number
							turn_count: number
							created_at: string
							metadata_json: string
					  }
					| undefined
				if (keyCollision) {
					const localActive =
						keyCollision.status !== 'pre' ||
						Number(keyCollision.duration_sec) > 0 ||
						Number(keyCollision.turn_count) > 0
					const remoteActive = m.status !== 'pre' || m.durationSec > 0 || bundle.turns.length > 0
					const localWins =
						localActive !== remoteActive
							? localActive
							: keyCollision.created_at !== m.createdAt
								? keyCollision.created_at < m.createdAt
								: keyCollision.id < m.id
					if (localWins) {
						effectiveMetadata = this.tryAttachConflictKey(effectiveMetadata, effectiveExternalKey)
						effectiveExternalKey = undefined
					} else {
						let localMeta: Record<string, unknown> = {}
						try {
							const parsed = JSON.parse(keyCollision.metadata_json || '{}')
							if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
								localMeta = parsed as Record<string, unknown>
							}
						} catch {
							localMeta = {}
						}
						const nextLocalMeta = this.tryAttachConflictKey(localMeta, effectiveExternalKey)
						const demotedUpdatedAt = new Date().toISOString()
						this.db
							.prepare(
								'UPDATE meetings SET external_key = NULL, metadata_json = ?, updated_at = ? WHERE id = ?',
							)
							.run(JSON.stringify(nextLocalMeta), demotedUpdatedAt, keyCollision.id)
						this.markSyncDirty('meeting', keyCollision.id, 'upsert')
						demotedLocalMeetingId = keyCollision.id
					}
				}
			}

			this.db
				.prepare(
					`INSERT INTO meetings (
						id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
						series_id, agenda, description, duration_sec, turn_count, artifact_count,
						snippet, overview, decisions_json, translation_json, source_device_id, source_device_name,
						scheduled_start_at, scheduled_end_at, attendance, external_key, attendees_json, metadata_json,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(id) DO UPDATE SET
						title = excluded.title,
						scene = excluded.scene,
						status = excluded.status,
						mode = excluded.mode,
						languages = excluded.languages,
						parent_meeting_id = excluded.parent_meeting_id,
						series_id = excluded.series_id,
						agenda = excluded.agenda,
						description = excluded.description,
						duration_sec = excluded.duration_sec,
						turn_count = excluded.turn_count,
						artifact_count = excluded.artifact_count,
						snippet = excluded.snippet,
						overview = excluded.overview,
						decisions_json = excluded.decisions_json,
						translation_json = excluded.translation_json,
						source_device_id = CASE WHEN excluded.source_device_id != '' THEN excluded.source_device_id ELSE meetings.source_device_id END,
						source_device_name = CASE WHEN excluded.source_device_name != '' THEN excluded.source_device_name ELSE meetings.source_device_name END,
						scheduled_start_at = excluded.scheduled_start_at,
						scheduled_end_at = excluded.scheduled_end_at,
						attendance = excluded.attendance,
						external_key = excluded.external_key,
						attendees_json = excluded.attendees_json,
						metadata_json = excluded.metadata_json,
						updated_at = excluded.updated_at`,
				)
				.run(
					m.id,
					m.title,
					m.scene,
					m.status,
					m.mode,
					m.languages,
					dirName,
					parentExists ? (m.parentMeetingId ?? null) : null,
					seriesExists ? (m.seriesId ?? null) : null,
					m.agenda,
					m.description,
					m.durationSec,
					bundle.turns.length,
					m.artifactCount,
					m.snippet,
					m.overview,
					JSON.stringify(m.decisions ?? []),
					JSON.stringify(m.translation),
					m.sourceDeviceId ?? '',
					m.sourceDeviceName ?? '',
					range.scheduledStartAt ?? null,
					range.scheduledEndAt ?? null,
					normalizedAttendance,
					effectiveExternalKey ?? null,
					JSON.stringify(normalizedAttendees),
					JSON.stringify(effectiveMetadata),
					m.createdAt,
					m.updatedAt,
				)

			this.db
				.prepare(
					`INSERT INTO meeting_documents (meeting_id, workspace_json, notes_json, roso_progress_json, updated_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(meeting_id) DO UPDATE SET
						workspace_json = excluded.workspace_json,
						notes_json = excluded.notes_json,
						roso_progress_json = excluded.roso_progress_json,
						updated_at = excluded.updated_at`,
				)
				.run(
					m.id,
					JSON.stringify(bundle.workspace),
					JSON.stringify(bundle.notes),
					JSON.stringify(bundle.rosoProgress ?? {}),
					m.updatedAt,
				)

			this.replaceMeetingTags(m.id, validTagIds)

			this.db.prepare('DELETE FROM transcript_turns WHERE meeting_id = ?').run(m.id)
			const insertTurn = this.db.prepare(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			bundle.turns.forEach((turn, idx) => {
				insertTurn.run(
					m.id,
					turn.id,
					idx + 1,
					turn.track,
					turn.speaker,
					turn.at,
					turn.startMs,
					turn.endMs,
					turn.text,
					turn.translation ?? null,
					turn.final ? 1 : 0,
					turn.refined ? 1 : 0,
					turn.overlap ? 1 : 0,
					turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
				)
			})

			this.db.prepare('DELETE FROM annotations WHERE meeting_id = ?').run(m.id)
			const insertAnn = this.db.prepare(
				`INSERT INTO annotations (
					id, meeting_id, seq, scope, target_id, quote, note, status, result, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			const chronologicalAnns = [...bundle.annotations].reverse()
			chronologicalAnns.forEach((ann, idx) => {
				insertAnn.run(
					ann.id,
					m.id,
					idx + 1,
					ann.scope,
					ann.targetId,
					ann.quote,
					ann.note,
					ann.status,
					ann.result ?? null,
					ann.createdAt,
				)
			})

			for (const run of bundle.pluginRuns ?? []) {
				if (isLocalOnlyPluginRun(run)) continue
				const fileCount = countPluginRunDeliverables(run)
				this.db
					.prepare(
						`INSERT INTO plugin_runs (
							run_id, plugin_id, command_id, scope, status, file_count, run_json, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT(run_id) DO UPDATE SET
							status = excluded.status,
							file_count = excluded.file_count,
							run_json = excluded.run_json`,
					)
					.run(
						run.runId,
						run.pluginId,
						run.commandId,
						run.scope,
						run.status,
						fileCount,
						JSON.stringify(run),
						run.createdAt,
					)
				this.db
					.prepare('INSERT OR IGNORE INTO plugin_run_meetings (run_id, meeting_id) VALUES (?, ?)')
					.run(run.runId, m.id)
			}

			// Recompute artifact_count from merged SQLite runs so local-only whiteboards remain preserved
			this.db
				.prepare(
					`UPDATE meetings
					 SET artifact_count = COALESCE((
						SELECT SUM(pr.file_count)
						FROM plugin_run_meetings prm
						JOIN plugin_runs pr ON pr.run_id = prm.run_id
						WHERE prm.meeting_id = ?
						  AND pr.status = 'succeeded'
						  AND pr.scope = 'meeting'
					 ), 0)
					 WHERE id = ?`,
				)
				.run(m.id, m.id)

			for (const b of bundle.blobs ?? []) {
				this.upsertSyncBlob({
					meetingId: m.id,
					kind: b.kind,
					slot: b.slot,
					sha256: b.sha256,
					mimeType: b.mimeType,
					sizeBytes: b.sizeBytes,
					codec: b.codec,
					uploaded: true,
					localRelPath: b.relPath ?? '',
				})
			}

			this.refreshFtsForMeeting(m.id)
			this.markSyncEntitySynced('meeting', m.id, cloudVersion, contentSha256)
		})

		// Materialize local readable directory + derived Markdown files
		if (demotedLocalMeetingId) {
			const demotedSummary = this.getMeetingSummary(demotedLocalMeetingId)
			if (demotedSummary) {
				writeFileSync(
					join(this.meetingDir(demotedSummary.dirName), 'meta.json'),
					`${JSON.stringify(demotedSummary, null, 2)}\n`,
					'utf8',
				)
			}
		}
		const dir = this.meetingDir(dirName)
		mkdirSync(join(dir, 'audio'), { recursive: true })
		mkdirSync(join(dir, 'artifacts'), { recursive: true })
		const hydrated = this.getMeeting(m.id)
		if (!hydrated) {
			throw new Error(`Failed to hydrate synced meeting: ${m.id}`)
		}
		const {
			turns: _t,
			workspace: _w,
			annotations: _a,
			notes: _n,
			pluginRuns: _p,
			hasAudio: _h,
			rosoProgress: _rp,
			lifecycle: _lc,
			...summary
		} = hydrated
		this.writeMeetingMetaAndContext(summary, hydrated.annotations, externalTailOverride)
		// Refresh FTS after context.md (including merged external sections) hits disk
		this.refreshFtsForMeeting(m.id)
		writeFileSync(
			join(dir, 'transcript.md'),
			serializeTranscriptToMarkdown(hydrated.title, hydrated.turns),
			'utf8',
		)
		writeFileSync(
			join(dir, 'workspace.md'),
			serializeWorkspaceToMarkdown(hydrated.workspace),
			'utf8',
		)
		writeFileSync(
			join(dir, 'notes.md'),
			serializeNotesToMarkdown(hydrated.title, hydrated.notes),
			'utf8',
		)
		return hydrated
	}

	applyRemoteDeleteMeeting(meetingId: string, cloudVersion: number, deletedAt: string): boolean {
		const row = this.db.prepare('SELECT dir_name FROM meetings WHERE id = ?').get(meetingId) as
			{ dir_name: string } | undefined
		this.transaction(() => {
			if (row) {
				this.db
					.prepare(
						`DELETE FROM plugin_runs
						 WHERE scope = 'meeting'
						   AND run_id IN (SELECT run_id FROM plugin_run_meetings WHERE meeting_id = ?)`,
					)
					.run(meetingId)
				this.deleteFtsForMeeting(meetingId)
				this.db.prepare('DELETE FROM sync_blobs WHERE meeting_id = ?').run(meetingId)
				this.db.prepare('DELETE FROM meetings WHERE id = ?').run(meetingId)
			}
			this.markSyncEntitySynced('meeting', meetingId, cloudVersion, '', deletedAt)
		})
		if (row) {
			rmSync(this.meetingDir(row.dir_name), { recursive: true, force: true })
			return true
		}
		return false
	}

	listLocalSyncInventory(): LocalSyncInventory {
		const meetingRows = this.db
			.prepare(
				`SELECT
					m.id, m.title, m.scene, m.status, m.duration_sec,
					m.source_device_id, m.source_device_name,
					m.created_at, m.updated_at,
					se.cloud_version AS sync_cloud_version,
					se.dirty AS sync_dirty,
					se.updated_at AS sync_updated_at
				 FROM meetings m
				 LEFT JOIN sync_entities se
				   ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 ORDER BY m.created_at DESC`,
			)
			.all() as Array<Record<string, unknown>>

		const blobRows = this.db
			.prepare(
				`SELECT meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				 FROM sync_blobs
				 ORDER BY kind ASC, slot ASC`,
			)
			.all() as Array<Record<string, unknown>>

		const blobsByMeeting = new Map<string, LocalSyncBlobItem[]>()
		let audioBlobs = 0
		let artifactBlobs = 0
		let totalBlobBytes = 0
		for (const row of blobRows) {
			const item: LocalSyncBlobItem = {
				kind: String(row.kind) as 'audio' | 'artifact',
				slot: String(row.slot),
				sha256: String(row.sha256),
				mimeType: String(row.mime_type),
				sizeBytes: Number(row.size_bytes),
				codec: String(row.codec ?? ''),
				uploaded: Number(row.uploaded) !== 0,
				localRelPath: String(row.local_rel_path ?? ''),
				updatedAt: String(row.updated_at),
			}
			const mid = String(row.meeting_id)
			const list = blobsByMeeting.get(mid)
			if (list) list.push(item)
			else blobsByMeeting.set(mid, [item])
			if (item.kind === 'audio') audioBlobs += 1
			else artifactBlobs += 1
			totalBlobBytes += item.sizeBytes
		}

		let syncedMeetings = 0
		let pendingMeetings = 0
		let localMeetings = 0
		let liveMeetings = 0

		const meetings: LocalSyncMeetingItem[] = meetingRows.map((row) => {
			const id = String(row.id)
			const status = String(row.status) as MeetingStatus
			const cloudVersion = Number(row.sync_cloud_version ?? 0)
			const dirty =
				row.sync_dirty === null || row.sync_dirty === undefined ? null : Number(row.sync_dirty)
			const syncStatus = computeMeetingSyncStatus(status, cloudVersion, dirty)
			if (syncStatus === 'synced') syncedMeetings += 1
			else if (syncStatus === 'pending') pendingMeetings += 1
			else if (syncStatus === 'live') liveMeetings += 1
			else localMeetings += 1

			const blobs = blobsByMeeting.get(id) ?? []
			let audioUploadedCount = 0
			let artifactUploadedCount = 0
			let blobBytes = 0
			for (const b of blobs) {
				blobBytes += b.sizeBytes
				if (b.uploaded) {
					if (b.kind === 'audio') audioUploadedCount += 1
					else artifactUploadedCount += 1
				}
			}

			return {
				id,
				title: String(row.title),
				scene: String(row.scene) as MeetingScene,
				status,
				durationSec: Number(row.duration_sec),
				createdAt: String(row.created_at),
				updatedAt: String(row.updated_at),
				sourceDeviceId: String(row.source_device_id ?? ''),
				sourceDeviceName: String(row.source_device_name ?? ''),
				syncStatus,
				cloudVersion,
				syncedAt:
					cloudVersion > 0 && typeof row.sync_updated_at === 'string' ? row.sync_updated_at : null,
				blobCount: blobs.length,
				audioUploadedCount,
				artifactUploadedCount,
				blobBytes,
				blobs,
			}
		})

		const tagCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS c FROM tags').get() as { c: number }).c ?? 0,
		)
		const seriesCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS c FROM meeting_series').get() as { c: number }).c ?? 0,
		)
		const vaultAiThreadCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS c FROM vault_ai_threads').get() as { c: number }).c ?? 0,
		)

		return {
			counts: {
				totalMeetings: meetings.length,
				syncedMeetings,
				pendingMeetings,
				localMeetings,
				liveMeetings,
				tags: tagCount,
				series: seriesCount,
				glossaryTerms: this.getGlossary().length,
				vaultAiThreads: vaultAiThreadCount,
				audioBlobs,
				artifactBlobs,
				totalBlobBytes,
			},
			meetings,
		}
	}

	private normalizeVaultAiScope(input?: Partial<VaultAiScope> | null): VaultAiScope {
		const rawRange = input?.range
		const range: StatsRange =
			rawRange === '7d' || rawRange === '30d' || rawRange === '90d' || rawRange === 'all'
				? rawRange
				: 'all'
		const scene =
			typeof input?.scene === 'string' && input.scene.trim()
				? (input.scene.trim() as MeetingScene)
				: null
		const seriesId =
			typeof input?.seriesId === 'string' && input.seriesId.trim() ? input.seriesId.trim() : null
		const tagIds = Array.isArray(input?.tagIds)
			? [...new Set(input.tagIds.filter((x): x is string => typeof x === 'string' && x.length > 0))]
			: []
		const meetingIds = Array.isArray(input?.meetingIds)
			? [
					...new Set(
						input.meetingIds.filter((x): x is string => typeof x === 'string' && x.length > 0),
					),
				]
			: []
		return { range, scene, seriesId, tagIds, meetingIds }
	}

	private normalizeVaultAiMode(value: unknown): VaultAiMode {
		if (value === 'compare' || value === 'actions' || value === 'timeline') return value
		return 'qa'
	}

	private normalizeVaultAiEffort(value: unknown): ReasoningEffort {
		if (value === 'low' || value === 'high') return value
		return 'medium'
	}

	private computeVaultAiSyncStatus(
		cloudVersion: number,
		dirty: number | null,
	): VaultAiThreadSyncStatus {
		if (cloudVersion > 0 && dirty === 0) return 'synced'
		if (dirty === 1) return 'pending'
		return 'local'
	}

	private hydrateVaultAiThreadSummary(row: Record<string, unknown>): VaultAiThreadSummary {
		let parsedScope: Partial<VaultAiScope> | null
		try {
			parsedScope = JSON.parse(String(row.scope_json || '{}')) as Partial<VaultAiScope>
		} catch {
			parsedScope = null
		}
		const cloudVersion = Number(row.sync_cloud_version ?? 0)
		const dirty =
			row.sync_dirty === null || row.sync_dirty === undefined ? null : Number(row.sync_dirty)
		const rawRole = row.last_message_role
		const lastMessageRole = rawRole === 'user' || rawRole === 'assistant' ? rawRole : null
		return {
			id: String(row.id),
			title: String(row.title),
			pinned: Number(row.pinned ?? 0) !== 0,
			mode: this.normalizeVaultAiMode(row.mode),
			reasoningEffort: this.normalizeVaultAiEffort(row.reasoning_effort),
			scope: this.normalizeVaultAiScope(parsedScope),
			messageCount: Number(row.message_count ?? 0),
			lastMessagePreview: String(row.last_message_preview ?? ''),
			lastMessageRole,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
			syncStatus: this.computeVaultAiSyncStatus(cloudVersion, dirty),
			syncVersion: cloudVersion,
			syncedAt:
				cloudVersion > 0 && typeof row.sync_updated_at === 'string' ? row.sync_updated_at : null,
		}
	}

	private hydrateVaultAiMessage(row: Record<string, unknown>): VaultAiMessage {
		let citations: VaultAiCitation[] = []
		let toolTrace: VaultAiToolTrace[] = []
		try {
			const parsed = JSON.parse(String(row.citations_json || '[]'))
			if (Array.isArray(parsed)) citations = parsed as VaultAiCitation[]
		} catch {
			citations = []
		}
		try {
			const parsed = JSON.parse(String(row.tool_trace_json || '[]'))
			if (Array.isArray(parsed)) toolTrace = parsed as VaultAiToolTrace[]
		} catch {
			toolTrace = []
		}
		const rawEffort = String(row.reasoning_effort ?? '')
		const reasoningEffort =
			rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' ? rawEffort : undefined
		return {
			id: String(row.id),
			threadId: String(row.thread_id),
			seq: Number(row.seq),
			role: String(row.role) === 'user' ? 'user' : 'assistant',
			content: String(row.content ?? ''),
			mode: this.normalizeVaultAiMode(row.mode),
			citations,
			toolTrace,
			scopeMeetingCount: Number(row.scope_meeting_count ?? 0),
			model: String(row.model ?? ''),
			...(reasoningEffort ? { reasoningEffort } : {}),
			latencyMs: Number(row.latency_ms ?? 0),
			inputTokens: Number(row.input_tokens ?? 0),
			outputTokens: Number(row.output_tokens ?? 0),
			createdAt: String(row.created_at),
		}
	}

	listVaultAiThreads(options?: { query?: string; limit?: number }): VaultAiThreadSummary[] {
		const limit = Math.max(1, Math.min(500, options?.limit ?? 200))
		const q = options?.query?.trim() ?? ''
		const baseSelect = `SELECT
				t.id, t.title, t.pinned, t.mode, t.reasoning_effort, t.scope_json,
				t.message_count, t.last_message_preview, t.last_message_role,
				t.created_at, t.updated_at,
				se.cloud_version AS sync_cloud_version,
				se.dirty AS sync_dirty,
				se.updated_at AS sync_updated_at
			 FROM vault_ai_threads t
			 LEFT JOIN sync_entities se
			   ON se.entity_type = 'vault_ai_thread' AND se.entity_id = t.id AND se.deleted_at IS NULL`

		let rows: Array<Record<string, unknown>>
		if (!q) {
			rows = this.db
				.prepare(`${baseSelect} ORDER BY t.pinned DESC, t.updated_at DESC LIMIT ?`)
				.all(limit) as Array<Record<string, unknown>>
		} else {
			const trigramQuery = buildTrigramQuery(q)
			if (trigramQuery !== null) {
				const ftsIds = this.queryVaultAiFtsIds(trigramQuery)
				if (ftsIds.length === 0) return []
				if (ftsIds.length <= 500) {
					const placeholders = ftsIds.map(() => '?').join(', ')
					rows = this.db
						.prepare(
							`${baseSelect}
							 WHERE t.id IN (${placeholders})
							 ORDER BY t.pinned DESC, t.updated_at DESC
							 LIMIT ?`,
						)
						.all(...ftsIds, limit) as Array<Record<string, unknown>>
				} else {
					rows = this.db
						.prepare(
							`${baseSelect}
							 WHERE t.id IN (SELECT thread_id FROM vault_ai_fts WHERE vault_ai_fts MATCH ?)
							 ORDER BY t.pinned DESC, t.updated_at DESC
							 LIMIT ?`,
						)
						.all(trigramQuery, limit) as Array<Record<string, unknown>>
				}
			} else {
				const like = escapeLike(q)
				rows = this.db
					.prepare(
						`${baseSelect}
						 WHERE LOWER(t.title) LIKE LOWER(?) ESCAPE '\\'
							OR LOWER(t.last_message_preview) LIKE LOWER(?) ESCAPE '\\'
							OR EXISTS (
								SELECT 1 FROM vault_ai_messages m
								WHERE m.thread_id = t.id AND LOWER(m.content) LIKE LOWER(?) ESCAPE '\\'
							)
						 ORDER BY t.pinned DESC, t.updated_at DESC
						 LIMIT ?`,
					)
					.all(like, like, like, limit) as Array<Record<string, unknown>>
			}
		}
		return rows.map((r) => this.hydrateVaultAiThreadSummary(r))
	}

	getVaultAiThread(threadId: string): VaultAiThreadDetail | null {
		const row = this.db
			.prepare(
				`SELECT
					t.id, t.title, t.pinned, t.mode, t.reasoning_effort, t.scope_json,
					t.message_count, t.last_message_preview, t.last_message_role,
					t.created_at, t.updated_at,
					se.cloud_version AS sync_cloud_version,
					se.dirty AS sync_dirty,
					se.updated_at AS sync_updated_at
				 FROM vault_ai_threads t
				 LEFT JOIN sync_entities se
				   ON se.entity_type = 'vault_ai_thread' AND se.entity_id = t.id AND se.deleted_at IS NULL
				 WHERE t.id = ?`,
			)
			.get(threadId) as Record<string, unknown> | undefined
		if (!row) return null
		const msgRows = this.db
			.prepare(
				`SELECT
					id, thread_id, seq, role, content, mode, citations_json, tool_trace_json,
					scope_meeting_count, model, reasoning_effort, latency_ms,
					input_tokens, output_tokens, created_at
				 FROM vault_ai_messages
				 WHERE thread_id = ?
				 ORDER BY seq ASC, created_at ASC`,
			)
			.all(threadId) as Array<Record<string, unknown>>
		return {
			...this.hydrateVaultAiThreadSummary(row),
			messages: msgRows.map((m) => this.hydrateVaultAiMessage(m)),
		}
	}

	createVaultAiThread(input?: {
		id?: string
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): VaultAiThreadDetail {
		const id = input?.id?.trim() || `vai-${randomUUID().slice(0, 12)}`
		const nowIso = new Date().toISOString()
		const title = (input?.title ?? '').trim().slice(0, 120) || '新知识库对话'
		const pinned = input?.pinned ? 1 : 0
		const mode = this.normalizeVaultAiMode(input?.mode)
		const reasoningEffort = this.normalizeVaultAiEffort(input?.reasoningEffort)
		const scope = this.normalizeVaultAiScope(input?.scope)
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO vault_ai_threads (
						id, title, pinned, mode, reasoning_effort, scope_json,
						message_count, last_message_preview, last_message_role,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, 0, '', NULL, ?, ?)`,
				)
				.run(id, title, pinned, mode, reasoningEffort, JSON.stringify(scope), nowIso, nowIso)
			this.refreshVaultAiFts(id)
			this.markSyncDirty('vault_ai_thread', id, 'upsert')
		})
		return this.getVaultAiThread(id) as VaultAiThreadDetail
	}

	updateVaultAiThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): VaultAiThreadDetail | null {
		const existing = this.getVaultAiThread(threadId)
		if (!existing) return null
		const nextTitle =
			patch.title !== undefined
				? patch.title.trim().slice(0, 120) || existing.title
				: existing.title
		const nextPinned = patch.pinned !== undefined ? patch.pinned : existing.pinned
		const nextMode =
			patch.mode !== undefined ? this.normalizeVaultAiMode(patch.mode) : existing.mode
		const nextEffort =
			patch.reasoningEffort !== undefined
				? this.normalizeVaultAiEffort(patch.reasoningEffort)
				: existing.reasoningEffort
		const nextScope =
			patch.scope !== undefined
				? this.normalizeVaultAiScope({ ...existing.scope, ...patch.scope })
				: existing.scope
		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE vault_ai_threads
					 SET title = ?, pinned = ?, mode = ?, reasoning_effort = ?, scope_json = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextTitle,
					nextPinned ? 1 : 0,
					nextMode,
					nextEffort,
					JSON.stringify(nextScope),
					nowIso,
					threadId,
				)
			this.refreshVaultAiFts(threadId)
			this.markSyncDirty('vault_ai_thread', threadId, 'upsert')
		})
		return this.getVaultAiThread(threadId)
	}

	appendVaultAiMessage(
		threadId: string,
		input: {
			id?: string
			role: 'user' | 'assistant'
			content: string
			mode?: VaultAiMode
			citations?: VaultAiCitation[]
			toolTrace?: VaultAiToolTrace[]
			scopeMeetingCount?: number
			model?: string
			reasoningEffort?: ReasoningEffort
			latencyMs?: number
			inputTokens?: number
			outputTokens?: number
			createdAt?: string
		},
	): VaultAiMessage {
		const existing = this.getVaultAiThread(threadId)
		if (!existing) {
			throw new Error(`VAULT_AI_THREAD_NOT_FOUND:${threadId}`)
		}
		const id = input.id?.trim() || `vmsg-${randomUUID().slice(0, 12)}`
		const createdAt = input.createdAt || new Date().toISOString()
		const seqRow = this.db
			.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM vault_ai_messages WHERE thread_id = ?')
			.get(threadId) as { max_seq: number }
		const seq = Number(seqRow.max_seq ?? 0) + 1
		const mode = this.normalizeVaultAiMode(input.mode ?? existing.mode)
		const citations = Array.isArray(input.citations) ? input.citations : []
		const toolTrace = Array.isArray(input.toolTrace) ? input.toolTrace : []
		const preview = input.content.replace(/\s+/g, ' ').trim().slice(0, 140)
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO vault_ai_messages (
						id, thread_id, seq, role, content, mode, citations_json, tool_trace_json,
						scope_meeting_count, model, reasoning_effort, latency_ms,
						input_tokens, output_tokens, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					threadId,
					seq,
					input.role,
					input.content,
					mode,
					JSON.stringify(citations),
					JSON.stringify(toolTrace),
					Math.max(0, Math.round(input.scopeMeetingCount ?? 0)),
					input.model ?? '',
					input.reasoningEffort ?? '',
					Math.max(0, Math.round(input.latencyMs ?? 0)),
					Math.max(0, Math.round(input.inputTokens ?? 0)),
					Math.max(0, Math.round(input.outputTokens ?? 0)),
					createdAt,
				)
			this.db
				.prepare(
					`UPDATE vault_ai_threads
					 SET message_count = (SELECT COUNT(*) FROM vault_ai_messages WHERE thread_id = ?),
						last_message_preview = ?,
						last_message_role = ?,
						updated_at = ?
					 WHERE id = ?`,
				)
				.run(threadId, preview, input.role, createdAt, threadId)
			this.refreshVaultAiFts(threadId)
		})
		this.markSyncDirty('vault_ai_thread', threadId, 'upsert')
		return {
			id,
			threadId,
			seq,
			role: input.role,
			content: input.content,
			mode,
			citations,
			toolTrace,
			scopeMeetingCount: Math.max(0, Math.round(input.scopeMeetingCount ?? 0)),
			model: input.model ?? '',
			...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
			latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
			inputTokens: Math.max(0, Math.round(input.inputTokens ?? 0)),
			outputTokens: Math.max(0, Math.round(input.outputTokens ?? 0)),
			createdAt,
		}
	}

	truncateVaultAiMessagesFrom(threadId: string, fromSeq: number): VaultAiThreadDetail | null {
		const existing = this.getVaultAiThread(threadId)
		if (!existing) return null
		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare('DELETE FROM vault_ai_messages WHERE thread_id = ? AND seq >= ?')
				.run(threadId, fromSeq)
			const lastRow = this.db
				.prepare(
					`SELECT role, content FROM vault_ai_messages
					 WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`,
				)
				.get(threadId) as { role?: string; content?: string } | undefined
			const preview = lastRow?.content
				? String(lastRow.content).replace(/\s+/g, ' ').trim().slice(0, 140)
				: ''
			const lastRole =
				lastRow?.role === 'user' || lastRow?.role === 'assistant' ? lastRow.role : null
			this.db
				.prepare(
					`UPDATE vault_ai_threads
					 SET message_count = (SELECT COUNT(*) FROM vault_ai_messages WHERE thread_id = ?),
						last_message_preview = ?,
						last_message_role = ?,
						updated_at = ?
					 WHERE id = ?`,
				)
				.run(threadId, preview, lastRole, nowIso, threadId)
			this.refreshVaultAiFts(threadId)
		})
		this.markSyncDirty('vault_ai_thread', threadId, 'upsert')
		return this.getVaultAiThread(threadId)
	}

	deleteVaultAiThread(threadId: string): boolean {
		const existing = this.db
			.prepare('SELECT id FROM vault_ai_threads WHERE id = ?')
			.get(threadId) as { id: string } | undefined
		if (!existing) return false
		this.transaction(() => {
			this.deleteVaultAiFts(threadId)
			this.db.prepare('DELETE FROM vault_ai_threads WHERE id = ?').run(threadId)
			this.markSyncDirty('vault_ai_thread', threadId, 'delete', true)
		})
		return true
	}

	exportVaultAiThreadBundle(threadId: string): SyncedVaultAiThreadBundle | null {
		const detail = this.getVaultAiThread(threadId)
		if (!detail) return null
		return {
			schemaVersion: 1,
			thread: {
				id: detail.id,
				title: detail.title,
				pinned: detail.pinned,
				mode: detail.mode,
				reasoningEffort: detail.reasoningEffort,
				scope: detail.scope,
				createdAt: detail.createdAt,
				updatedAt: detail.updatedAt,
			},
			messages: detail.messages,
		}
	}

	applyRemoteVaultAiThread(
		bundle: SyncedVaultAiThreadBundle,
		cloudVersion: number,
		contentSha256 = '',
	): VaultAiThreadDetail {
		const t = bundle.thread
		const scope = this.normalizeVaultAiScope(t.scope)
		const mode = this.normalizeVaultAiMode(t.mode)
		const effort = this.normalizeVaultAiEffort(t.reasoningEffort)
		const sortedMessages = [...(bundle.messages ?? [])].sort((a, b) =>
			a.seq !== b.seq ? a.seq - b.seq : a.createdAt.localeCompare(b.createdAt),
		)
		const lastMsg = sortedMessages[sortedMessages.length - 1]
		const preview = lastMsg ? lastMsg.content.replace(/\s+/g, ' ').trim().slice(0, 140) : ''
		const lastRole = lastMsg ? lastMsg.role : null
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO vault_ai_threads (
						id, title, pinned, mode, reasoning_effort, scope_json,
						message_count, last_message_preview, last_message_role,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(id) DO UPDATE SET
						title = excluded.title,
						pinned = excluded.pinned,
						mode = excluded.mode,
						reasoning_effort = excluded.reasoning_effort,
						scope_json = excluded.scope_json,
						message_count = excluded.message_count,
						last_message_preview = excluded.last_message_preview,
						last_message_role = excluded.last_message_role,
						updated_at = excluded.updated_at`,
				)
				.run(
					t.id,
					t.title.trim().slice(0, 120) || '新知识库对话',
					t.pinned ? 1 : 0,
					mode,
					effort,
					JSON.stringify(scope),
					sortedMessages.length,
					preview,
					lastRole,
					t.createdAt,
					t.updatedAt,
				)
			this.db.prepare('DELETE FROM vault_ai_messages WHERE thread_id = ?').run(t.id)
			const insertMsg = this.db.prepare(
				`INSERT INTO vault_ai_messages (
					id, thread_id, seq, role, content, mode, citations_json, tool_trace_json,
					scope_meeting_count, model, reasoning_effort, latency_ms,
					input_tokens, output_tokens, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			for (let idx = 0; idx < sortedMessages.length; idx++) {
				const msg = sortedMessages[idx]
				if (!msg) continue
				insertMsg.run(
					msg.id,
					t.id,
					idx + 1,
					msg.role === 'user' ? 'user' : 'assistant',
					msg.content,
					this.normalizeVaultAiMode(msg.mode),
					JSON.stringify(Array.isArray(msg.citations) ? msg.citations : []),
					JSON.stringify(Array.isArray(msg.toolTrace) ? msg.toolTrace : []),
					Math.max(0, Math.round(msg.scopeMeetingCount ?? 0)),
					msg.model ?? '',
					msg.reasoningEffort ?? '',
					Math.max(0, Math.round(msg.latencyMs ?? 0)),
					Math.max(0, Math.round(msg.inputTokens ?? 0)),
					Math.max(0, Math.round(msg.outputTokens ?? 0)),
					msg.createdAt,
				)
			}
			this.refreshVaultAiFts(t.id)
		})
		this.markSyncEntitySynced('vault_ai_thread', t.id, cloudVersion, contentSha256)
		return this.getVaultAiThread(t.id) as VaultAiThreadDetail
	}

	applyRemoteDeleteVaultAiThread(
		threadId: string,
		cloudVersion: number,
		deletedAt: string,
	): boolean {
		const existing = this.db
			.prepare('SELECT id FROM vault_ai_threads WHERE id = ?')
			.get(threadId) as { id: string } | undefined
		this.transaction(() => {
			if (existing) {
				this.deleteVaultAiFts(threadId)
				this.db.prepare('DELETE FROM vault_ai_threads WHERE id = ?').run(threadId)
			}
			this.markSyncEntitySynced('vault_ai_thread', threadId, cloudVersion, '', deletedAt)
		})
		return Boolean(existing)
	}

	recordUsage(input: UsageEventInput): UsageEventRecord | null {
		return recordUsageEvent(this.db, input)
	}

	getMeetingUsage(meetingId: string): MeetingUsageSummary | null {
		return getMeetingUsageSummary(this.db, this.rootDir, meetingId)
	}

	getWorkspaceUsageStats(options?: {
		range?: StatsRange
		scene?: MeetingScene | null
	}): WorkspaceUsageStats {
		return getWorkspaceUsageStats(this.db, this.rootDir, options)
	}

	close(): void {
		this.db.close()
	}
}
