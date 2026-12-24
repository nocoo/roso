import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parseExternalContextSections, pickNextSeriesColor } from '../shared/contextSections.ts'
import {
	type AudioTrack,
	type MeetingAttendee,
	type MeetingDocRecord,
	type PluginRunRecord,
	type PostMeetingNotes,
	SERIES_COLORS,
	type TranscriptTurn,
	type TurnParalinguistics,
	type UserAnnotation,
	type WorkspaceDocument,
} from '../shared/types.ts'
import {
	DOC_SLUG_PATTERN,
	reconcileHistoricalActions,
	serializeMeetingDocToMarkdown,
} from './substrate/validators.ts'
import {
	synthesizeTimelineFromLegacyTurns,
	TIMELINE_SAMPLE_RATE,
	type TimelineAsset,
} from './timeline.ts'

export const VAULT_SCHEMA_VERSION = 14

export function extractWorkspaceTextLines(ws: Partial<WorkspaceDocument> | undefined): string[] {
	if (!ws) return []
	const lines: string[] = []
	if (ws.executiveSummary?.overview) lines.push(ws.executiveSummary.overview)
	for (const d of ws.executiveSummary?.decisions ?? []) lines.push(d)
	for (const a of ws.executiveSummary?.actions ?? []) {
		lines.push(a.owner ? `${a.text} @${a.owner}` : a.text)
	}
	for (const e of ws.entities ?? []) {
		lines.push(
			[e.name, ...(e.aliases ?? []), e.speakerLabel ?? '', e.relation ?? '']
				.filter(Boolean)
				.join(' '),
		)
	}
	for (const node of ws.timelineNodes ?? []) {
		if (node.title) lines.push(node.title)
		for (const block of node.blocks ?? []) {
			if (block.type === 'markdown') lines.push(block.content)
			else if (block.type === 'list') lines.push(...block.items.map((it) => it.text))
			else if (block.type === 'diagram') lines.push(block.caption, ...block.steps)
			else if (block.type === 'wireframe') lines.push(block.title)
		}
	}
	return lines.filter(Boolean)
}

export function extractNotesTextLines(notes: Partial<PostMeetingNotes> | undefined): string[] {
	if (!notes) return []
	const lines: string[] = []
	if (notes.overview) lines.push(notes.overview)
	for (const d of notes.decisions ?? []) lines.push(d)
	for (const a of notes.actions ?? []) lines.push(a.owner ? `${a.text} @${a.owner}` : a.text)
	for (const r of notes.risks ?? []) lines.push(r)
	for (const c of notes.chapters ?? []) lines.push(c.label)
	return lines.filter(Boolean)
}

export function configureSqlitePragmas(db: DatabaseSync): void {
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		PRAGMA foreign_keys = ON;
		PRAGMA busy_timeout = 5000;
		PRAGMA temp_store = MEMORY;
		PRAGMA cache_size = -4000;
	`)
}

export function getUserVersion(db: DatabaseSync): number {
	const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
	return Number(row?.user_version ?? 0)
}

export function createVaultSchemaV2(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS meeting_series (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE COLLATE NOCASE,
			color TEXT NOT NULL DEFAULT 'violet',
			description TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL DEFAULT ''
		);
		CREATE INDEX IF NOT EXISTS idx_meeting_series_created
			ON meeting_series (created_at DESC);

		CREATE TABLE IF NOT EXISTS tags (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE COLLATE NOCASE,
			color TEXT NOT NULL,
			sort_order INTEGER NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_tags_order
			ON tags (sort_order ASC, created_at ASC);

		CREATE TABLE IF NOT EXISTS meetings (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			scene TEXT NOT NULL,
			status TEXT NOT NULL,
			mode TEXT NOT NULL,
			languages TEXT NOT NULL,
			dir_name TEXT NOT NULL UNIQUE,
			parent_meeting_id TEXT REFERENCES meetings(id) ON DELETE SET NULL,
			series_id TEXT REFERENCES meeting_series(id) ON DELETE SET NULL,
			agenda TEXT NOT NULL DEFAULT '',
			description TEXT NOT NULL DEFAULT '',
			duration_sec INTEGER NOT NULL DEFAULT 0,
			turn_count INTEGER NOT NULL DEFAULT 0,
			artifact_count INTEGER NOT NULL DEFAULT 0,
			snippet TEXT NOT NULL DEFAULT '',
			overview TEXT NOT NULL DEFAULT '',
			decisions_json TEXT NOT NULL DEFAULT '[]',
			translation_json TEXT NOT NULL,
			source_device_id TEXT NOT NULL DEFAULT '',
			source_device_name TEXT NOT NULL DEFAULT '',
			scheduled_start_at TEXT,
			scheduled_end_at TEXT,
			attendance TEXT NOT NULL DEFAULT 'attending',
			external_key TEXT,
			attendees_json TEXT NOT NULL DEFAULT '[]',
			metadata_json TEXT NOT NULL DEFAULT '{}',
			meta_revision INTEGER NOT NULL DEFAULT 1,
			transcript_revision INTEGER NOT NULL DEFAULT 0,
			doc_generation INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_meetings_created
			ON meetings (created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_meetings_series_created
			ON meetings (series_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_meetings_status_created
			ON meetings (status, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_meetings_scene_created
			ON meetings (scene, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_meetings_parent
			ON meetings (parent_meeting_id);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_meetings_external_key
			ON meetings (external_key)
			WHERE external_key IS NOT NULL;
		CREATE INDEX IF NOT EXISTS idx_meetings_scheduled
			ON meetings (scheduled_start_at ASC)
			WHERE scheduled_start_at IS NOT NULL;

		CREATE TABLE IF NOT EXISTS meeting_documents (
			meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
			workspace_json TEXT NOT NULL,
			notes_json TEXT NOT NULL,
			roso_progress_json TEXT NOT NULL DEFAULT '{}',
			notes_revision INTEGER NOT NULL DEFAULT 0,
			workspace_revision INTEGER NOT NULL DEFAULT 1,
			updated_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS meeting_tags (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
			PRIMARY KEY (meeting_id, tag_id)
		);
		CREATE INDEX IF NOT EXISTS idx_meeting_tags_tag
			ON meeting_tags (tag_id, meeting_id);

		CREATE TABLE IF NOT EXISTS transcript_turns (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			track TEXT NOT NULL,
			speaker TEXT NOT NULL,
			at_clock TEXT NOT NULL,
			start_ms INTEGER NOT NULL,
			end_ms INTEGER NOT NULL,
			text TEXT NOT NULL,
			translation TEXT,
			is_final INTEGER NOT NULL DEFAULT 1,
			refined INTEGER NOT NULL DEFAULT 0,
			overlap INTEGER NOT NULL DEFAULT 0,
			paralinguistics_json TEXT,
			PRIMARY KEY (meeting_id, id)
		);
		CREATE INDEX IF NOT EXISTS idx_turns_meeting_seq
			ON transcript_turns (meeting_id, seq ASC);
		CREATE INDEX IF NOT EXISTS idx_turns_meeting_time
			ON transcript_turns (meeting_id, start_ms ASC);
		CREATE INDEX IF NOT EXISTS idx_turns_meeting_speaker
			ON transcript_turns (meeting_id, speaker);

		CREATE TABLE IF NOT EXISTS meeting_media_blocks (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			track TEXT NOT NULL CHECK(track IN ('mic', 'remote')),
			region INTEGER NOT NULL,
			first_piece INTEGER NOT NULL,
			lo_sample INTEGER NOT NULL,
			hi_sample INTEGER NOT NULL,
			pieces_json TEXT NOT NULL,
			est_json TEXT NOT NULL,
			PRIMARY KEY (meeting_id, seq),
			UNIQUE (meeting_id, track, first_piece)
		);

		CREATE TABLE IF NOT EXISTS meeting_timeline_lanes (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			track TEXT NOT NULL CHECK(track IN ('mic', 'remote')),
			lane TEXT NOT NULL,
			clip_key TEXT NOT NULL,
			basis TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			PRIMARY KEY (meeting_id, track, lane, clip_key)
		) WITHOUT ROWID;

		CREATE TABLE IF NOT EXISTS meeting_capture_journal (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			track TEXT NOT NULL CHECK(track IN ('mic', 'remote')),
			region INTEGER NOT NULL,
			lo_sample INTEGER NOT NULL,
			hi_sample INTEGER NOT NULL,
			window_hash TEXT NOT NULL,
			outcome TEXT NOT NULL CHECK(outcome IN ('committed', 'silence', 'muted', 'unresolved')),
			settled_to_sample INTEGER NOT NULL,
			seq_start INTEGER,
			seq_end INTEGER,
			turn_ids_json TEXT NOT NULL DEFAULT '[]',
			destination_policy TEXT NOT NULL CHECK(destination_policy IN ('cloud_allowed', 'local_only')),
			calibration_status TEXT NOT NULL DEFAULT 'done' CHECK(calibration_status IN ('pending', 'retrying', 'done', 'skipped_fenced', 'failed')),
			retry_count INTEGER NOT NULL DEFAULT 0,
			owner TEXT NOT NULL DEFAULT 'batch' CHECK(owner IN ('realtime_take0', 'batch', 'silence', 'muted', 'unresolved')),
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (meeting_id, track, region, lo_sample, hi_sample)
		);
		CREATE INDEX IF NOT EXISTS idx_capture_journal_meeting_track
			ON meeting_capture_journal (meeting_id, track, settled_to_sample DESC);
		CREATE INDEX IF NOT EXISTS idx_capture_journal_calibration
			ON meeting_capture_journal (meeting_id, calibration_status, track, lo_sample);

		CREATE TABLE IF NOT EXISTS annotations (
			id TEXT PRIMARY KEY,
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			scope TEXT NOT NULL,
			target_id TEXT NOT NULL,
			quote TEXT NOT NULL DEFAULT '',
			note TEXT NOT NULL,
			status TEXT NOT NULL,
			result TEXT,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_annotations_meeting_seq
			ON annotations (meeting_id, seq DESC);
		CREATE INDEX IF NOT EXISTS idx_annotations_meeting_status
			ON annotations (meeting_id, status);

		CREATE TABLE IF NOT EXISTS plugin_runs (
			run_id TEXT PRIMARY KEY,
			plugin_id TEXT NOT NULL,
			command_id TEXT NOT NULL,
			scope TEXT NOT NULL,
			status TEXT NOT NULL,
			file_count INTEGER NOT NULL DEFAULT 0,
			run_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_plugin_runs_created
			ON plugin_runs (created_at DESC);

		CREATE TABLE IF NOT EXISTS plugin_run_meetings (
			run_id TEXT NOT NULL REFERENCES plugin_runs(run_id) ON DELETE CASCADE,
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			PRIMARY KEY (run_id, meeting_id)
		);
		CREATE INDEX IF NOT EXISTS idx_plugin_run_meetings_meeting
			ON plugin_run_meetings (meeting_id, run_id);

		CREATE VIRTUAL TABLE IF NOT EXISTS meetings_fts USING fts5(
			meeting_id UNINDEXED,
			title,
			body_text,
			tokenize='trigram'
		);
	`)
	createVaultSyncTables(db)
	createVaultUsageTables(db)
	createVaultAiTables(db)
	createVaultPeopleTable(db)
	createVaultMeetingDocsTables(db)
}

export function createVaultMeetingDocsTables(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS meeting_docs (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			slug TEXT NOT NULL,
			kind TEXT NOT NULL,
			title TEXT NOT NULL DEFAULT '',
			content TEXT NOT NULL DEFAULT '',
			source TEXT NOT NULL DEFAULT '',
			revision INTEGER NOT NULL DEFAULT 1,
			sort_order INTEGER NOT NULL DEFAULT 0,
			source_transcript_revision INTEGER,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (meeting_id, slug)
		);
		CREATE INDEX IF NOT EXISTS idx_meeting_docs_meeting_kind
			ON meeting_docs (meeting_id, kind, sort_order ASC, updated_at DESC);

		CREATE TABLE IF NOT EXISTS meeting_doc_tombstones (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			slug TEXT NOT NULL,
			last_revision INTEGER NOT NULL,
			deleted_at TEXT NOT NULL,
			PRIMARY KEY (meeting_id, slug)
		);
	`)
}

export function createVaultPeopleTable(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS people (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			aliases_json TEXT NOT NULL DEFAULT '[]',
			avatar TEXT NOT NULL DEFAULT '',
			title TEXT NOT NULL DEFAULT '',
			background TEXT NOT NULL DEFAULT '',
			email TEXT NOT NULL DEFAULT '',
			color TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_people_email
			ON people (email COLLATE NOCASE);
		CREATE INDEX IF NOT EXISTS idx_people_name
			ON people (name COLLATE NOCASE);
	`)
}

export function createVaultAiTables(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS vault_ai_threads (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			pinned INTEGER NOT NULL DEFAULT 0,
			mode TEXT NOT NULL DEFAULT 'qa',
			reasoning_effort TEXT NOT NULL DEFAULT 'medium',
			scope_json TEXT NOT NULL DEFAULT '{}',
			message_count INTEGER NOT NULL DEFAULT 0,
			last_message_preview TEXT NOT NULL DEFAULT '',
			last_message_role TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_vault_ai_threads_updated
			ON vault_ai_threads (pinned DESC, updated_at DESC);

		CREATE TABLE IF NOT EXISTS vault_ai_messages (
			id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL REFERENCES vault_ai_threads(id) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			role TEXT NOT NULL,
			content TEXT NOT NULL,
			mode TEXT NOT NULL DEFAULT 'qa',
			citations_json TEXT NOT NULL DEFAULT '[]',
			tool_trace_json TEXT NOT NULL DEFAULT '[]',
			scope_meeting_count INTEGER NOT NULL DEFAULT 0,
			model TEXT NOT NULL DEFAULT '',
			reasoning_effort TEXT NOT NULL DEFAULT '',
			latency_ms INTEGER NOT NULL DEFAULT 0,
			input_tokens INTEGER NOT NULL DEFAULT 0,
			output_tokens INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_ai_messages_thread_seq
			ON vault_ai_messages (thread_id, seq);

		CREATE VIRTUAL TABLE IF NOT EXISTS vault_ai_fts USING fts5(
			thread_id UNINDEXED,
			title,
			content_text,
			tokenize='trigram'
		);
	`)
}

export function createVaultUsageTables(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS usage_events (
			id TEXT PRIMARY KEY,
			meeting_id TEXT REFERENCES meetings(id) ON DELETE CASCADE,
			category TEXT NOT NULL,
			operation TEXT NOT NULL,
			provider TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'ok',
			request_count INTEGER NOT NULL DEFAULT 1,
			tool_calls INTEGER NOT NULL DEFAULT 0,
			input_tokens INTEGER NOT NULL DEFAULT 0,
			output_tokens INTEGER NOT NULL DEFAULT 0,
			cached_tokens INTEGER NOT NULL DEFAULT 0,
			token_estimated INTEGER NOT NULL DEFAULT 0,
			input_chars INTEGER NOT NULL DEFAULT 0,
			output_chars INTEGER NOT NULL DEFAULT 0,
			audio_ms INTEGER NOT NULL DEFAULT 0,
			output_audio_ms INTEGER NOT NULL DEFAULT 0,
			input_bytes INTEGER NOT NULL DEFAULT 0,
			output_bytes INTEGER NOT NULL DEFAULT 0,
			latency_ms INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_usage_events_meeting
			ON usage_events (meeting_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_usage_events_created
			ON usage_events (created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_usage_events_category
			ON usage_events (category, created_at DESC);
	`)
}

export function createVaultSyncTables(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sync_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS sync_entities (
			entity_type TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			cloud_version INTEGER NOT NULL DEFAULT 0,
			dirty INTEGER NOT NULL DEFAULT 1,
			deleted_at TEXT,
			content_sha256 TEXT NOT NULL DEFAULT '',
			base_hashes_json TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL,
			PRIMARY KEY (entity_type, entity_id)
		);
		CREATE INDEX IF NOT EXISTS idx_sync_entities_dirty_pending
			ON sync_entities (entity_type, updated_at ASC)
			WHERE dirty = 1;

		CREATE TABLE IF NOT EXISTS sync_blobs (
			meeting_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			slot TEXT NOT NULL,
			sha256 TEXT NOT NULL,
			mime_type TEXT NOT NULL,
			size_bytes INTEGER NOT NULL,
			codec TEXT NOT NULL DEFAULT '',
			uploaded INTEGER NOT NULL DEFAULT 0,
			local_rel_path TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL,
			PRIMARY KEY (meeting_id, kind, slot)
		);
		CREATE INDEX IF NOT EXISTS idx_sync_blobs_sha
			ON sync_blobs (sha256);
	`)
}

export function ensureMeetingsSourceDeviceColumns(db: DatabaseSync): void {
	const cols = new Set(
		(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map((c) => c.name),
	)
	if (!cols.has('source_device_id')) {
		db.exec("ALTER TABLE meetings ADD COLUMN source_device_id TEXT NOT NULL DEFAULT ''")
	}
	if (!cols.has('source_device_name')) {
		db.exec("ALTER TABLE meetings ADD COLUMN source_device_name TEXT NOT NULL DEFAULT ''")
	}
}

export function ensureV8OpenPlatformColumnsAndIndexes(db: DatabaseSync): void {
	const cols = new Set(
		(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map((c) => c.name),
	)
	if (!cols.has('scheduled_start_at')) {
		db.exec('ALTER TABLE meetings ADD COLUMN scheduled_start_at TEXT')
	}
	if (!cols.has('scheduled_end_at')) {
		db.exec('ALTER TABLE meetings ADD COLUMN scheduled_end_at TEXT')
	}
	if (!cols.has('external_key')) {
		db.exec('ALTER TABLE meetings ADD COLUMN external_key TEXT')
	}
	if (!cols.has('attendees_json')) {
		db.exec("ALTER TABLE meetings ADD COLUMN attendees_json TEXT NOT NULL DEFAULT '[]'")
	}
	if (!cols.has('metadata_json')) {
		db.exec("ALTER TABLE meetings ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'")
	}
	db.exec(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_meetings_external_key
			ON meetings (external_key)
			WHERE external_key IS NOT NULL;
	`)
	if (cols.has('status')) {
		db.exec(`
			CREATE INDEX IF NOT EXISTS idx_meetings_scheduled
				ON meetings (scheduled_start_at ASC)
				WHERE scheduled_start_at IS NOT NULL;
		`)
	}
}

function runSchemaMigrationTx(
	db: DatabaseSync,
	ensure: (targetDb: DatabaseSync) => void,
	setVersion: boolean,
	version: number,
): void {
	db.exec('BEGIN IMMEDIATE')
	try {
		ensure(db)
		if (setVersion) {
			db.exec(`PRAGMA user_version = ${version}`)
		}
		db.exec('COMMIT')
	} catch (err) {
		db.exec('ROLLBACK')
		throw err
	}
}

function migrateToV8OpenPlatform(db: DatabaseSync, setVersion: boolean): void {
	runSchemaMigrationTx(db, ensureV8OpenPlatformColumnsAndIndexes, setVersion, VAULT_SCHEMA_VERSION)
}

export function ensureV9SeriesAndCalendarColumns(db: DatabaseSync): void {
	const seriesCols = new Set(
		(db.prepare('PRAGMA table_info(meeting_series)').all() as Array<{ name: string }>).map(
			(c) => c.name,
		),
	)
	if (seriesCols.size > 0) {
		if (!seriesCols.has('color')) {
			db.exec("ALTER TABLE meeting_series ADD COLUMN color TEXT NOT NULL DEFAULT ''")
		}
		if (!seriesCols.has('description')) {
			db.exec("ALTER TABLE meeting_series ADD COLUMN description TEXT NOT NULL DEFAULT ''")
		}
		if (!seriesCols.has('updated_at')) {
			db.exec("ALTER TABLE meeting_series ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''")
		}

		const seriesRows = db
			.prepare(
				'SELECT id, color, created_at, updated_at FROM meeting_series ORDER BY created_at ASC',
			)
			.all() as Array<{ id: string; color: string; created_at: string; updated_at: string }>
		const usedColors: string[] = []
		for (const row of seriesRows) {
			if ((SERIES_COLORS as readonly string[]).includes(row.color)) {
				usedColors.push(row.color)
			}
		}
		const updateSeriesStmt = db.prepare(
			'UPDATE meeting_series SET color = ?, updated_at = ? WHERE id = ?',
		)
		for (const row of seriesRows) {
			const validColor = (SERIES_COLORS as readonly string[]).includes(row.color)
			const nextColor = validColor ? row.color : pickNextSeriesColor(usedColors)
			if (!validColor) usedColors.push(nextColor)
			const nextUpdatedAt = row.updated_at || row.created_at
			if (!validColor || !row.updated_at) {
				updateSeriesStmt.run(nextColor, nextUpdatedAt, row.id)
			}
		}
	}

	const meetingCols = new Set(
		(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map((c) => c.name),
	)
	if (meetingCols.size > 0 && !meetingCols.has('attendance')) {
		db.exec("ALTER TABLE meetings ADD COLUMN attendance TEXT NOT NULL DEFAULT 'attending'")
	}

	if (meetingCols.has('attendees_json')) {
		const rows = db
			.prepare('SELECT id, attendees_json FROM meetings WHERE attendees_json LIKE \'%"role"%\'')
			.all() as Array<{ id: string; attendees_json: string }>
		const updateAttendeesStmt = db.prepare('UPDATE meetings SET attendees_json = ? WHERE id = ?')
		for (const row of rows) {
			const parsed = safeParseJson<Array<Record<string, unknown>>>(row.attendees_json, [])
			let changed = false
			const migrated = parsed.map((entry) => {
				if (!entry || typeof entry !== 'object') return entry
				const role = typeof entry.role === 'string' ? entry.role.trim() : ''
				if (!('role' in entry)) return entry
				changed = true
				const next: Record<string, unknown> = { ...entry }
				delete next.role
				if (role && !next.background) {
					next.background = role
				}
				return next
			})
			if (changed) {
				updateAttendeesStmt.run(JSON.stringify(migrated), row.id)
			}
		}
	}
}

function migrateToV9SeriesAndCalendar(db: DatabaseSync, setVersion: boolean): void {
	runSchemaMigrationTx(db, ensureV9SeriesAndCalendarColumns, setVersion, VAULT_SCHEMA_VERSION)
}

export function ensureV10PeopleDirectory(db: DatabaseSync): void {
	createVaultPeopleTable(db)

	const meetingCols = new Set(
		(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map((c) => c.name),
	)
	if (!meetingCols.has('attendees_json')) return

	const existingPeople = db
		.prepare(
			'SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at FROM people',
		)
		.all() as Array<{
		id: string
		name: string
		aliases_json: string
		avatar: string
		title: string
		background: string
		email: string
		color: string
		created_at: string
		updated_at: string
	}>

	const byId = new Map<string, (typeof existingPeople)[number]>()
	const byEmail = new Map<string, (typeof existingPeople)[number]>()
	const byName = new Map<string, (typeof existingPeople)[number]>()
	const indexPerson = (p: (typeof existingPeople)[number]) => {
		byId.set(p.id, p)
		if (p.email.trim()) byEmail.set(p.email.trim().toLowerCase(), p)
		if (p.name.trim()) byName.set(p.name.trim().toLowerCase(), p)
		for (const alias of safeParseJson<string[]>(p.aliases_json, [])) {
			if (alias.trim()) byName.set(alias.trim().toLowerCase(), p)
		}
	}
	for (const p of existingPeople) indexPerson(p)

	const meetingRows = db
		.prepare("SELECT id, attendees_json FROM meetings WHERE attendees_json != '[]'")
		.all() as Array<{ id: string; attendees_json: string }>

	const insertPersonStmt = db.prepare(
		`INSERT INTO people (id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
	const updatePersonStmt = db.prepare(
		`UPDATE people SET avatar = ?, title = ?, background = ?, email = ?, updated_at = ? WHERE id = ?`,
	)
	const updateMeetingStmt = db.prepare('UPDATE meetings SET attendees_json = ? WHERE id = ?')
	const nowIso = new Date().toISOString()

	for (const row of meetingRows) {
		const attendees = safeParseJson<MeetingAttendee[]>(row.attendees_json, [])
		if (!Array.isArray(attendees) || attendees.length === 0) continue
		let changed = false
		const nextAttendees = attendees.map((att) => {
			if (!att || typeof att !== 'object' || typeof att.name !== 'string' || !att.name.trim()) {
				return att
			}
			const cleanName = att.name.trim()
			const cleanEmail = att.email?.trim() ?? ''
			const cleanAvatar = att.avatar?.trim() ?? ''
			const cleanTitle = att.title?.trim() ?? ''
			const cleanBg = att.background?.trim() ?? ''

			let person =
				(att.personId ? byId.get(att.personId) : undefined) ??
				(cleanEmail ? byEmail.get(cleanEmail.toLowerCase()) : undefined) ??
				byName.get(cleanName.toLowerCase())

			if (!person) {
				person = {
					id: `per-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
					name: cleanName,
					aliases_json: '[]',
					avatar: cleanAvatar,
					title: cleanTitle,
					background: cleanBg,
					email: cleanEmail,
					color: '',
					created_at: nowIso,
					updated_at: nowIso,
				}
				insertPersonStmt.run(
					person.id,
					person.name,
					person.aliases_json,
					person.avatar,
					person.title,
					person.background,
					person.email,
					person.color,
					person.created_at,
					person.updated_at,
				)
				indexPerson(person)
			} else {
				const nextAvatar = person.avatar || cleanAvatar
				const nextTitle = person.title || cleanTitle
				const nextBg = person.background || cleanBg
				const nextEmail = person.email || cleanEmail
				if (
					nextAvatar !== person.avatar ||
					nextTitle !== person.title ||
					nextBg !== person.background ||
					nextEmail !== person.email
				) {
					person.avatar = nextAvatar
					person.title = nextTitle
					person.background = nextBg
					person.email = nextEmail
					person.updated_at = nowIso
					updatePersonStmt.run(nextAvatar, nextTitle, nextBg, nextEmail, nowIso, person.id)
					indexPerson(person)
				}
			}

			const merged: MeetingAttendee = {
				personId: person.id,
				name: cleanName,
				...(cleanAvatar || person.avatar ? { avatar: cleanAvatar || person.avatar } : {}),
				...(cleanTitle || person.title ? { title: cleanTitle || person.title } : {}),
				...(cleanBg || person.background ? { background: cleanBg || person.background } : {}),
				...(cleanEmail || person.email ? { email: cleanEmail || person.email } : {}),
			}
			if (
				merged.personId !== att.personId ||
				merged.avatar !== att.avatar ||
				merged.title !== att.title ||
				merged.background !== att.background ||
				merged.email !== att.email
			) {
				changed = true
			}
			return merged
		})
		if (changed) {
			updateMeetingStmt.run(JSON.stringify(nextAttendees), row.id)
		}
	}
}

function migrateToV10PeopleDirectory(db: DatabaseSync, setVersion: boolean): void {
	runSchemaMigrationTx(db, ensureV10PeopleDirectory, setVersion, 10)
}

function isNotesPopulated(notes: Partial<PostMeetingNotes> | undefined): boolean {
	if (!notes) return false
	return (
		Boolean(notes.overview?.trim()) ||
		(Array.isArray(notes.decisions) && notes.decisions.length > 0) ||
		(Array.isArray(notes.actions) && notes.actions.length > 0) ||
		(Array.isArray(notes.risks) && notes.risks.length > 0) ||
		(Array.isArray(notes.chapters) && notes.chapters.length > 0)
	)
}

interface PendingLegacyDocImport {
	meetingId: string
	dirName: string
	contextPath: string
	backupPath: string
	docs: MeetingDocRecord[]
}

export function ensureV11StatelessSubstrateColumns(db: DatabaseSync): void {
	createVaultMeetingDocsTables(db)

	const meetingCols = new Set(
		(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map((c) => c.name),
	)
	if (meetingCols.size > 0) {
		if (!meetingCols.has('meta_revision')) {
			db.exec('ALTER TABLE meetings ADD COLUMN meta_revision INTEGER NOT NULL DEFAULT 1')
		}
		if (!meetingCols.has('transcript_revision')) {
			db.exec('ALTER TABLE meetings ADD COLUMN transcript_revision INTEGER NOT NULL DEFAULT 0')
		}
		if (!meetingCols.has('doc_generation')) {
			db.exec('ALTER TABLE meetings ADD COLUMN doc_generation INTEGER NOT NULL DEFAULT 0')
		}
		if (meetingCols.has('scheduled_start_at')) {
			db.exec(`
				DROP INDEX IF EXISTS idx_meetings_scheduled;
				CREATE INDEX IF NOT EXISTS idx_meetings_scheduled
					ON meetings (scheduled_start_at ASC)
					WHERE scheduled_start_at IS NOT NULL;
			`)
		}
	}

	const docCols = new Set(
		(db.prepare('PRAGMA table_info(meeting_documents)').all() as Array<{ name: string }>).map(
			(c) => c.name,
		),
	)
	if (docCols.size > 0) {
		if (!docCols.has('notes_revision')) {
			db.exec('ALTER TABLE meeting_documents ADD COLUMN notes_revision INTEGER NOT NULL DEFAULT 0')
		}
		if (!docCols.has('workspace_revision')) {
			db.exec(
				'ALTER TABLE meeting_documents ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 1',
			)
		}
	}

	const syncCols = new Set(
		(db.prepare('PRAGMA table_info(sync_entities)').all() as Array<{ name: string }>).map(
			(c) => c.name,
		),
	)
	if (syncCols.size > 0 && !syncCols.has('base_hashes_json')) {
		db.exec("ALTER TABLE sync_entities ADD COLUMN base_hashes_json TEXT NOT NULL DEFAULT ''")
	}
}

function preflightLegacyContextImports(
	db: DatabaseSync,
	vaultRootDir: string,
): PendingLegacyDocImport[] {
	const meetingCols = new Set(
		(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map((c) => c.name),
	)
	if (!meetingCols.has('dir_name')) return []

	const meetings = db
		.prepare('SELECT id, dir_name, created_at, updated_at FROM meetings')
		.all() as Array<{ id: string; dir_name: string; created_at: string; updated_at: string }>

	const pending: PendingLegacyDocImport[] = []
	for (const mtg of meetings) {
		const meetingDir = join(vaultRootDir, 'meetings', mtg.dir_name)
		const contextPath = join(meetingDir, 'context.md')
		let raw: string
		try {
			raw = readFileSync(contextPath, 'utf8')
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
			throw new Error(
				`v11 migration aborted: failed reading ${contextPath}: ${err instanceof Error ? err.message : String(err)}`,
				{ cause: err },
			)
		}

		// Parse unconditionally and branch explicitly on empty / ok / corrupted
		const parsed = parseExternalContextSections(raw)
		if (parsed.status === 'empty') continue

		const backupPath = join(meetingDir, 'context.v10.bak')
		writeFileSync(backupPath, raw, 'utf8')
		const verifiedBackup = readFileSync(backupPath, 'utf8')
		if (verifiedBackup !== raw) {
			throw new Error(`v11 migration aborted: backup verification mismatch for ${backupPath}`)
		}

		const fallbackTs = mtg.updated_at || mtg.created_at || new Date().toISOString()
		const docs: MeetingDocRecord[] = []
		if (parsed.status === 'ok') {
			const seen = new Set<string>()
			for (let idx = 0; idx < parsed.sections.length; idx++) {
				const sec = parsed.sections[idx]
				if (!sec) continue
				const rawSlug = sec.id.trim().toLowerCase()
				const slug =
					DOC_SLUG_PATTERN.test(rawSlug) && !seen.has(rawSlug)
						? rawSlug
						: `legacy-context-${idx + 1}`
				seen.add(slug)
				const content = sec.content.replace(/\r\n/g, '\n')
				const updatedAt = sec.updatedAt?.trim() || fallbackTs
				docs.push({
					meetingId: mtg.id,
					slug,
					kind: 'context',
					title: sec.title?.trim() || slug,
					content,
					source: 'legacy-context',
					revision: 1,
					sortOrder: idx + 1,
					byteLength: Buffer.byteLength(content, 'utf8'),
					createdAt: updatedAt,
					updatedAt,
				})
			}
		} else {
			const losslessContent = (parsed.rawTail || raw).replace(/\r\n/g, '\n')
			docs.push({
				meetingId: mtg.id,
				slug: 'legacy-context-raw',
				kind: 'context',
				title: 'Imported Legacy Context',
				content: losslessContent,
				source: 'legacy-context-corrupted',
				revision: 1,
				sortOrder: 1,
				byteLength: Buffer.byteLength(losslessContent, 'utf8'),
				createdAt: fallbackTs,
				updatedAt: fallbackTs,
			})
		}

		if (docs.length > 0) {
			pending.push({
				meetingId: mtg.id,
				dirName: mtg.dir_name,
				contextPath,
				backupPath,
				docs,
			})
		}
	}
	return pending
}

function migrateToV11StatelessSubstrate(
	db: DatabaseSync,
	setVersion: boolean,
	vaultRootDir?: string,
): void {
	const pendingImports = vaultRootDir ? preflightLegacyContextImports(db, vaultRootDir) : []
	const affectedMeetingIds = new Set<string>()

	db.exec('BEGIN IMMEDIATE')
	try {
		ensureV11StatelessSubstrateColumns(db)

		const meetingColsAfter = new Set(
			(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map(
				(c) => c.name,
			),
		)
		const hasTurnsTable = Boolean(
			db
				.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transcript_turns'")
				.get(),
		)
		if (meetingColsAfter.has('turn_count') && hasTurnsTable) {
			// Reconcile meetings.turn_count and backfill transcript_revision from actual transcript_turns
			db.exec(`
				UPDATE meetings
				SET
					turn_count = (SELECT COUNT(*) FROM transcript_turns t WHERE t.meeting_id = meetings.id),
					transcript_revision = CASE
						WHEN transcript_revision > 0 THEN transcript_revision
						WHEN EXISTS (SELECT 1 FROM transcript_turns t WHERE t.meeting_id = meetings.id) THEN 1
						ELSE 0
					END
			`)
		}

		// Backfill notes_revision & reconcile historical divergent actions across notes_json and workspace_json
		const hasMeetingDocsTable = Boolean(
			db
				.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meeting_documents'")
				.get(),
		)
		const docRows = hasMeetingDocsTable
			? (db
					.prepare(
						'SELECT meeting_id, workspace_json, notes_json, notes_revision, workspace_revision FROM meeting_documents',
					)
					.all() as Array<{
					meeting_id: string
					workspace_json: string
					notes_json: string
					notes_revision: number
					workspace_revision: number
				}>)
			: []
		const updateDocRow = hasMeetingDocsTable
			? db.prepare(
					`UPDATE meeting_documents
					 SET workspace_json = ?, notes_json = ?, notes_revision = ?, workspace_revision = ?
					 WHERE meeting_id = ?`,
				)
			: null
		for (const row of docRows) {
			const ws = safeParseJson<WorkspaceDocument | undefined>(row.workspace_json, undefined)
			const notes = safeParseJson<PostMeetingNotes | undefined>(row.notes_json, undefined)
			const populated = isNotesPopulated(notes)
			const nextNotesRev = row.notes_revision > 0 ? row.notes_revision : populated ? 1 : 0
			const nextWsRev = Math.max(1, row.workspace_revision, ws?.revision ?? 1)

			let nextWsJson = row.workspace_json
			let nextNotesJson = row.notes_json
			if (ws && notes) {
				const wsActions = Array.isArray(ws.executiveSummary?.actions)
					? ws.executiveSummary.actions
					: []
				const noteActions = Array.isArray(notes.actions) ? notes.actions : []
				const reconciled = reconcileHistoricalActions(noteActions, wsActions, populated)
				const wsStr = JSON.stringify(wsActions)
				const notesStr = JSON.stringify(noteActions)
				const recStr = JSON.stringify(reconciled)
				if (wsStr !== recStr || (populated && notesStr !== recStr)) {
					const updatedWs: WorkspaceDocument = {
						...ws,
						executiveSummary: {
							...(ws.executiveSummary ?? { overview: '', decisions: [], actions: [] }),
							actions: reconciled,
						},
					}
					nextWsJson = JSON.stringify(updatedWs)
					if (populated) {
						nextNotesJson = JSON.stringify({ ...notes, actions: reconciled })
					}
					affectedMeetingIds.add(row.meeting_id)
				}
			}

			if (
				updateDocRow &&
				(nextWsJson !== row.workspace_json ||
					nextNotesJson !== row.notes_json ||
					nextNotesRev !== row.notes_revision ||
					nextWsRev !== row.workspace_revision)
			) {
				updateDocRow.run(nextWsJson, nextNotesJson, nextNotesRev, nextWsRev, row.meeting_id)
			}
		}

		// Insert preflighted legacy external context sections losslessly into meeting_docs
		const insertDoc = db.prepare(
			`INSERT OR IGNORE INTO meeting_docs (
				meeting_id, slug, kind, title, content, source, revision, sort_order,
				source_transcript_revision, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
		)
		for (const item of pendingImports) {
			for (const doc of item.docs) {
				insertDoc.run(
					doc.meetingId,
					doc.slug,
					doc.kind,
					doc.title,
					doc.content,
					doc.source,
					doc.revision,
					doc.sortOrder,
					doc.createdAt,
					doc.updatedAt,
				)
			}
			affectedMeetingIds.add(item.meetingId)
		}

		for (const mid of affectedMeetingIds) {
			rebuildMeetingFtsRow(db, mid)
		}

		if (setVersion) {
			db.exec(`PRAGMA user_version = ${VAULT_SCHEMA_VERSION}`)
		}
		db.exec('COMMIT')
	} catch (err) {
		db.exec('ROLLBACK')
		throw err
	}

	// Post-commit: stage docs/<slug>.md atomically and verify before removing backups
	for (const item of pendingImports) {
		if (!vaultRootDir) continue
		const docsDir = join(vaultRootDir, 'meetings', item.dirName, 'docs')
		mkdirSync(docsDir, { recursive: true })
		let allVerified = true
		for (const doc of item.docs) {
			const rowCheck = db
				.prepare('SELECT content FROM meeting_docs WHERE meeting_id = ? AND slug = ?')
				.get(doc.meetingId, doc.slug) as { content: string } | undefined
			if (!rowCheck || rowCheck.content !== doc.content) {
				allVerified = false
				continue
			}
			const targetPath = join(docsDir, `${doc.slug}.md`)
			const tmpPath = join(docsDir, `.${doc.slug}.${randomUUID().slice(0, 8)}.tmp`)
			const serialized = serializeMeetingDocToMarkdown(doc)
			writeFileSync(tmpPath, serialized, 'utf8')
			renameSync(tmpPath, targetPath)
			if (readFileSync(targetPath, 'utf8') !== serialized) {
				allVerified = false
			}
		}
		if (allVerified && existsSync(item.backupPath)) {
			try {
				unlinkSync(item.backupPath)
			} catch {
				// Leave backup if unlink fails
			}
		}
	}
}

function hasLegacyMeetingsTable(db: DatabaseSync): boolean {
	const table = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meetings'")
		.get() as { name?: string } | undefined
	if (!table?.name) return false
	const cols = (db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map(
		(c) => c.name,
	)
	return cols.includes('workspace_json') || cols.includes('tag_ids_json')
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== 'string' || !raw.trim()) return fallback
	try {
		return JSON.parse(raw) as T
	} catch {
		return fallback
	}
}

function asStr(raw: unknown, fallback = ''): string {
	return typeof raw === 'string' ? raw : fallback
}

function asNum(raw: unknown, fallback = 0): number {
	return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
}

function selectIfTableExists(
	db: DatabaseSync,
	table: string,
	sql: string,
): Array<Record<string, unknown>> {
	const exists = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(table)
	return exists ? (db.prepare(sql).all() as Array<Record<string, unknown>>) : []
}

function migrateV1ToV2(db: DatabaseSync): void {
	const oldSeries = selectIfTableExists(
		db,
		'meeting_series',
		'SELECT id, name, created_at FROM meeting_series',
	)
	const oldTags = selectIfTableExists(
		db,
		'tags',
		'SELECT id, name, color, sort_order, created_at FROM tags',
	)
	const oldMeetings = db.prepare('SELECT * FROM meetings').all() as Array<Record<string, unknown>>
	const oldTurns = selectIfTableExists(
		db,
		'transcript_turns',
		'SELECT id, meeting_id, seq, turn_json FROM transcript_turns',
	)
	const oldAnnotations = selectIfTableExists(
		db,
		'annotations',
		'SELECT id, meeting_id, seq, annotation_json FROM annotations',
	)
	const oldPluginRuns = selectIfTableExists(
		db,
		'plugin_runs',
		'SELECT run_id, scope, meeting_ids_json, run_json, created_at FROM plugin_runs',
	)

	db.exec('PRAGMA foreign_keys = OFF')
	db.exec('BEGIN IMMEDIATE')
	try {
		db.exec(`
			DROP TABLE IF EXISTS meetings_fts;
			DROP TABLE IF EXISTS plugin_run_meetings;
			DROP TABLE IF EXISTS plugin_runs;
			DROP TABLE IF EXISTS annotations;
			DROP TABLE IF EXISTS transcript_turns;
			DROP TABLE IF EXISTS meeting_tags;
			DROP TABLE IF EXISTS meeting_documents;
			DROP TABLE IF EXISTS meetings;
			DROP TABLE IF EXISTS tags;
			DROP TABLE IF EXISTS meeting_series;
		`)

		createVaultSchemaV2(db)

		const validSeriesIds = new Set<string>()
		const insertSeries = db.prepare(
			'INSERT OR IGNORE INTO meeting_series (id, name, color, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
		)
		const usedColors: string[] = []
		for (const s of oldSeries) {
			const id = String(s.id)
			const createdAt = String(s.created_at)
			const color = pickNextSeriesColor(usedColors)
			usedColors.push(color)
			insertSeries.run(id, String(s.name), color, '', createdAt, createdAt)
			validSeriesIds.add(id)
		}

		const validTagIds = new Set<string>()
		const insertTag = db.prepare(
			'INSERT OR IGNORE INTO tags (id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?)',
		)
		for (const t of oldTags) {
			const id = String(t.id)
			insertTag.run(id, String(t.name), String(t.color), Number(t.sort_order), String(t.created_at))
			validTagIds.add(id)
		}

		const validMeetingIds = new Set(oldMeetings.map((m) => String(m.id)))
		const turnCountByMeeting = new Map<string, number>()
		for (const tr of oldTurns) {
			const mid = String(tr.meeting_id)
			turnCountByMeeting.set(mid, (turnCountByMeeting.get(mid) ?? 0) + 1)
		}

		const insertMeeting = db.prepare(`
			INSERT INTO meetings (
				id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
				series_id, agenda, description, duration_sec, turn_count, artifact_count,
				snippet, overview, decisions_json, translation_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
		const insertDoc = db.prepare(`
			INSERT INTO meeting_documents (meeting_id, workspace_json, notes_json, roso_progress_json, updated_at)
			VALUES (?, ?, ?, ?, ?)
		`)
		const insertMeetingTag = db.prepare(
			'INSERT OR IGNORE INTO meeting_tags (meeting_id, tag_id) VALUES (?, ?)',
		)

		for (const m of oldMeetings) {
			const id = String(m.id)
			const parentRaw = asStr(m.parent_meeting_id)
			const seriesRaw = asStr(m.series_id)
			const updatedAt = String(m.updated_at)

			insertMeeting.run(
				id,
				String(m.title),
				String(m.scene),
				String(m.status),
				String(m.mode),
				String(m.languages),
				String(m.dir_name),
				validMeetingIds.has(parentRaw) ? parentRaw : null,
				validSeriesIds.has(seriesRaw) ? seriesRaw : null,
				asStr(m.agenda),
				asStr(m.description),
				asNum(m.duration_sec),
				turnCountByMeeting.get(id) ?? 0,
				asNum(m.artifact_count),
				asStr(m.snippet),
				asStr(m.overview),
				asStr(m.decisions_json, '[]'),
				asStr(m.translation_json, '{"enabled":false,"targetLang":"zh","scope":"auto"}'),
				String(m.created_at),
				updatedAt,
			)

			insertDoc.run(
				id,
				asStr(
					m.workspace_json,
					JSON.stringify({
						meetingId: id,
						revision: 1,
						executiveSummary: { overview: '', decisions: [], actions: [] },
						entities: [],
						timelineNodes: [],
					}),
				),
				asStr(m.notes_json, '{"overview":"","decisions":[],"actions":[],"risks":[],"chapters":[]}'),
				asStr(m.roso_progress_json, '{}'),
				updatedAt,
			)

			for (const tid of safeParseJson<string[]>(m.tag_ids_json, [])) {
				if (validTagIds.has(tid)) insertMeetingTag.run(id, tid)
			}
		}

		const insertTurn = db.prepare(`
			INSERT OR REPLACE INTO transcript_turns (
				meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
				text, translation, is_final, refined, overlap, paralinguistics_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
		for (const row of oldTurns) {
			const meetingId = String(row.meeting_id)
			if (!validMeetingIds.has(meetingId)) continue
			const turn = safeParseJson<Partial<TranscriptTurn>>(row.turn_json, {})
			insertTurn.run(
				meetingId,
				String(row.id),
				asNum(row.seq, 1),
				turn.track === 'mic' ? 'mic' : 'remote',
				asStr(turn.speaker, '远端'),
				asStr(turn.at, '00:00:00'),
				asNum(turn.startMs),
				asNum(turn.endMs),
				asStr(turn.text),
				typeof turn.translation === 'string' ? turn.translation : null,
				turn.final === false ? 0 : 1,
				turn.refined ? 1 : 0,
				turn.overlap ? 1 : 0,
				turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
			)
		}

		const insertAnn = db.prepare(`
			INSERT OR REPLACE INTO annotations (
				id, meeting_id, seq, scope, target_id, quote, note, status, result, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
		for (const row of oldAnnotations) {
			const meetingId = String(row.meeting_id)
			if (!validMeetingIds.has(meetingId)) continue
			const ann = safeParseJson<Partial<UserAnnotation>>(row.annotation_json, {})
			insertAnn.run(
				String(row.id),
				meetingId,
				asNum(row.seq, 1),
				asStr(ann.scope, 'workspace'),
				asStr(ann.targetId, 'summary'),
				asStr(ann.quote),
				asStr(ann.note),
				asStr(ann.status, 'pending'),
				typeof ann.result === 'string' ? ann.result : null,
				asStr(ann.createdAt, new Date().toISOString()),
			)
		}

		const insertRun = db.prepare(`
			INSERT OR REPLACE INTO plugin_runs (
				run_id, plugin_id, command_id, scope, status, file_count, run_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`)
		const insertRunMeeting = db.prepare(
			'INSERT OR IGNORE INTO plugin_run_meetings (run_id, meeting_id) VALUES (?, ?)',
		)
		for (const row of oldPluginRuns) {
			const run = safeParseJson<Partial<PluginRunRecord>>(row.run_json, {})
			const runId = String(row.run_id)
			const fileCount = Array.isArray(run.results)
				? run.results.filter((r) => r.kind === 'file').length || 1
				: 0
			insertRun.run(
				runId,
				asStr(run.pluginId, 'unknown'),
				asStr(run.commandId, 'run'),
				String(row.scope),
				asStr(run.status, 'succeeded'),
				fileCount,
				String(row.run_json),
				String(row.created_at),
			)
			for (const mid of safeParseJson<string[]>(row.meeting_ids_json, [])) {
				if (validMeetingIds.has(mid)) insertRunMeeting.run(runId, mid)
			}
		}

		db.exec(`
			UPDATE meetings
			SET artifact_count = COALESCE((
				SELECT SUM(pr.file_count)
				FROM plugin_run_meetings prm
				JOIN plugin_runs pr ON pr.run_id = prm.run_id
				WHERE prm.meeting_id = meetings.id
				  AND pr.status = 'succeeded'
				  AND pr.scope = 'meeting'
			), 0)
		`)

		for (const mid of validMeetingIds) {
			rebuildMeetingFtsRow(db, mid)
		}

		db.exec('PRAGMA user_version = 10')
		db.exec('COMMIT')
	} catch (err) {
		db.exec('ROLLBACK')
		throw err
	} finally {
		db.exec('PRAGMA foreign_keys = ON')
	}
}

export function rebuildMeetingFtsRow(
	db: DatabaseSync,
	meetingId: string,
	extraBodyLines: readonly string[] = [],
): void {
	const row = db
		.prepare(
			`SELECT m.rowid AS row_id, m.title, m.scene, m.description, m.agenda, m.snippet,
				m.overview, m.decisions_json, m.attendees_json, d.workspace_json, d.notes_json
			 FROM meetings m
			 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
			 WHERE m.id = ?`,
		)
		.get(meetingId) as Record<string, unknown> | undefined
	if (!row) return

	const rowId = Number(row.row_id)
	const turnRows = db
		.prepare(
			'SELECT speaker, text, translation FROM transcript_turns WHERE meeting_id = ? ORDER BY seq ASC',
		)
		.all(meetingId) as Array<{ speaker: string; text: string; translation: string | null }>

	const annRows = db
		.prepare('SELECT quote, note FROM annotations WHERE meeting_id = ? ORDER BY seq DESC')
		.all(meetingId) as Array<{ quote: string; note: string }>

	const hasDocsTable = Boolean(
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meeting_docs'").get(),
	)
	const docRows = hasDocsTable
		? (db
				.prepare(
					'SELECT title, content FROM meeting_docs WHERE meeting_id = ? ORDER BY sort_order ASC, updated_at DESC',
				)
				.all(meetingId) as Array<{ title: string; content: string }>)
		: []

	const decisions = safeParseJson<string[]>(row.decisions_json, [])
	const attendees = safeParseJson<MeetingAttendee[]>(row.attendees_json, [])
	const workspace = safeParseJson<Partial<WorkspaceDocument> | undefined>(
		row.workspace_json,
		undefined,
	)
	const notes = safeParseJson<Partial<PostMeetingNotes> | undefined>(row.notes_json, undefined)

	const body = [
		asStr(row.scene),
		asStr(row.description),
		asStr(row.agenda),
		asStr(row.snippet),
		asStr(row.overview),
		...decisions,
		...attendees.map((a) =>
			[a.name, a.title ?? '', a.background ?? '', a.email ?? ''].filter(Boolean).join(' '),
		),
		...docRows.map((d) => (d.title ? `${d.title}\n${d.content}` : d.content)),
		...extraBodyLines,
		...extractWorkspaceTextLines(workspace),
		...extractNotesTextLines(notes),
		...turnRows.map((t) =>
			t.translation ? `${t.speaker} ${t.text} ${t.translation}` : `${t.speaker} ${t.text}`,
		),
		...annRows.map((a) => `${a.quote} ${a.note}`),
	]
		.filter(Boolean)
		.join('\n')

	db.prepare('DELETE FROM meetings_fts WHERE rowid = ?').run(rowId)
	db.prepare(
		'INSERT INTO meetings_fts (rowid, meeting_id, title, body_text) VALUES (?, ?, ?, ?)',
	).run(rowId, meetingId, asStr(row.title), body)
}

export function deleteMeetingFtsRow(db: DatabaseSync, meetingId: string): void {
	const row = db.prepare('SELECT rowid AS row_id FROM meetings WHERE id = ?').get(meetingId) as
		{ row_id: number } | undefined
	if (row) {
		db.prepare('DELETE FROM meetings_fts WHERE rowid = ?').run(Number(row.row_id))
	} else {
		db.prepare('DELETE FROM meetings_fts WHERE meeting_id = ?').run(meetingId)
	}
}

export function rebuildVaultAiFtsRow(db: DatabaseSync, threadId: string): void {
	const row = db
		.prepare('SELECT rowid AS row_id, title FROM vault_ai_threads WHERE id = ?')
		.get(threadId) as { row_id: number; title: string } | undefined
	if (!row) return

	const msgRows = db
		.prepare('SELECT content FROM vault_ai_messages WHERE thread_id = ? ORDER BY seq ASC')
		.all(threadId) as Array<{ content: string }>

	const contentText = msgRows.map((m) => m.content).join('\n')
	db.prepare('DELETE FROM vault_ai_fts WHERE rowid = ?').run(Number(row.row_id))
	db.prepare(
		'INSERT INTO vault_ai_fts (rowid, thread_id, title, content_text) VALUES (?, ?, ?, ?)',
	).run(Number(row.row_id), threadId, row.title, contentText)
}

export function deleteVaultAiFtsRow(db: DatabaseSync, threadId: string): void {
	const row = db
		.prepare('SELECT rowid AS row_id FROM vault_ai_threads WHERE id = ?')
		.get(threadId) as { row_id: number } | undefined
	if (row) {
		db.prepare('DELETE FROM vault_ai_fts WHERE rowid = ?').run(Number(row.row_id))
	} else {
		db.prepare('DELETE FROM vault_ai_fts WHERE thread_id = ?').run(threadId)
	}
}

function migrateToV7Indexes(db: DatabaseSync): void {
	db.exec('BEGIN IMMEDIATE')
	try {
		db.exec(`
			DROP INDEX IF EXISTS idx_sync_entities_dirty;
			DROP TABLE IF EXISTS meetings_fts;
			CREATE VIRTUAL TABLE meetings_fts USING fts5(
				meeting_id UNINDEXED,
				title,
				body_text,
				tokenize='trigram'
			);
			DROP TABLE IF EXISTS vault_ai_fts;
			CREATE VIRTUAL TABLE vault_ai_fts USING fts5(
				thread_id UNINDEXED,
				title,
				content_text,
				tokenize='trigram'
			);
		`)

		const meetingRows = db.prepare('SELECT id FROM meetings').all() as Array<{ id: string }>
		for (const row of meetingRows) {
			rebuildMeetingFtsRow(db, row.id)
		}

		const threadRows = db.prepare('SELECT id FROM vault_ai_threads').all() as Array<{ id: string }>
		for (const row of threadRows) {
			rebuildVaultAiFtsRow(db, row.id)
		}

		db.exec('PRAGMA user_version = 10')
		db.exec('COMMIT')
	} catch (err) {
		db.exec('ROLLBACK')
		throw err
	}
}

function ensureV12NleTimelineTables(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS meeting_media_blocks (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			track TEXT NOT NULL CHECK(track IN ('mic', 'remote')),
			region INTEGER NOT NULL,
			first_piece INTEGER NOT NULL,
			lo_sample INTEGER NOT NULL,
			hi_sample INTEGER NOT NULL,
			pieces_json TEXT NOT NULL,
			est_json TEXT NOT NULL,
			PRIMARY KEY (meeting_id, seq),
			UNIQUE (meeting_id, track, first_piece)
		);

		CREATE TABLE IF NOT EXISTS meeting_timeline_lanes (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			track TEXT NOT NULL CHECK(track IN ('mic', 'remote')),
			lane TEXT NOT NULL,
			clip_key TEXT NOT NULL,
			basis TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			PRIMARY KEY (meeting_id, track, lane, clip_key)
		) WITHOUT ROWID;

		CREATE TABLE IF NOT EXISTS meeting_capture_journal (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			track TEXT NOT NULL CHECK(track IN ('mic', 'remote')),
			region INTEGER NOT NULL,
			lo_sample INTEGER NOT NULL,
			hi_sample INTEGER NOT NULL,
			window_hash TEXT NOT NULL,
			outcome TEXT NOT NULL CHECK(outcome IN ('committed', 'silence', 'muted', 'unresolved')),
			settled_to_sample INTEGER NOT NULL,
			seq_start INTEGER,
			seq_end INTEGER,
			turn_ids_json TEXT NOT NULL DEFAULT '[]',
			destination_policy TEXT NOT NULL CHECK(destination_policy IN ('cloud_allowed', 'local_only')),
			calibration_status TEXT NOT NULL DEFAULT 'done' CHECK(calibration_status IN ('pending', 'retrying', 'done', 'skipped_fenced', 'failed')),
			retry_count INTEGER NOT NULL DEFAULT 0,
			owner TEXT NOT NULL DEFAULT 'batch' CHECK(owner IN ('realtime_take0', 'batch', 'silence', 'muted', 'unresolved')),
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (meeting_id, track, region, lo_sample, hi_sample)
		);
		CREATE INDEX IF NOT EXISTS idx_capture_journal_meeting_track
			ON meeting_capture_journal (meeting_id, track, settled_to_sample DESC);
	`)
}

function readWavPcmAssetForMigration(wavPath: string): TimelineAsset | undefined {
	if (!existsSync(wavPath)) return undefined
	try {
		const raw = readFileSync(wavPath)
		if (raw.byteLength < 44) return undefined
		const pcm = raw.subarray(44)
		const samples = Math.floor(pcm.byteLength / 2)
		const pcmSha256 = createHash('sha256').update(pcm).digest('hex')
		return { samples, sampleRate: TIMELINE_SAMPLE_RATE, pcmSha256 }
	} catch {
		return undefined
	}
}

function migrateToV12NleTimeline(
	db: DatabaseSync,
	stampVersion: boolean,
	vaultRootDir?: string,
): void {
	db.exec('BEGIN IMMEDIATE')
	try {
		ensureV12NleTimelineTables(db)

		const hasTurnsTable = Boolean(
			db
				.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transcript_turns'")
				.get(),
		)
		const meetingCols = new Set(
			(db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map(
				(c) => c.name,
			),
		)
		const meetingRows =
			hasTurnsTable && meetingCols.has('id')
				? (db
						.prepare(
							meetingCols.has('dir_name')
								? 'SELECT id, dir_name FROM meetings'
								: "SELECT id, '' AS dir_name FROM meetings",
						)
						.all() as Array<{ id: string; dir_name: string }>)
				: []
		const hasBlocksStmt = db.prepare(
			'SELECT 1 FROM meeting_media_blocks WHERE meeting_id = ? LIMIT 1',
		)
		const loadTurnsStmt = hasTurnsTable
			? db.prepare(
					`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
						is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns
					 WHERE meeting_id = ?
					 ORDER BY seq ASC`,
				)
			: null
		const insertBlockStmt = db.prepare(
			`INSERT OR IGNORE INTO meeting_media_blocks (
				meeting_id, seq, track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		const insertLaneStmt = db.prepare(
			`INSERT OR REPLACE INTO meeting_timeline_lanes (
				meeting_id, track, lane, clip_key, basis, payload_json
			) VALUES (?, ?, ?, ?, ?, ?)`,
		)
		const markDirtyStmt = db.prepare(
			`INSERT INTO sync_entities (entity_type, entity_id, cloud_version, dirty, updated_at)
			 VALUES ('meeting', ?, 0, 1, ?)
			 ON CONFLICT(entity_type, entity_id) DO UPDATE SET dirty = 1, updated_at = excluded.updated_at`,
		)
		const nowIso = new Date().toISOString()

		for (const mtg of meetingRows) {
			if (!loadTurnsStmt || hasBlocksStmt.get(mtg.id)) continue
			const turnRows = loadTurnsStmt.all(mtg.id) as Array<Record<string, unknown>>
			if (turnRows.length === 0) continue

			const turns: TranscriptTurn[] = turnRows.map((row) => {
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
						// Ignore malformed historical paralinguistics JSON
					}
				}
				return turn
			})

			const assets: Partial<Record<AudioTrack, TimelineAsset>> = {}
			if (vaultRootDir && mtg.dir_name) {
				const audioDir = join(vaultRootDir, 'meetings', mtg.dir_name, 'audio')
				const micAsset = readWavPcmAssetForMigration(join(audioDir, 'mic.wav'))
				if (micAsset) assets.mic = micAsset
				const remoteAsset = readWavPcmAssetForMigration(join(audioDir, 'remote.wav'))
				if (remoteAsset) assets.remote = remoteAsset
			}

			const { blocks, clips } = synthesizeTimelineFromLegacyTurns(turns, assets)
			for (const blk of blocks) {
				insertBlockStmt.run(
					mtg.id,
					blk.seq,
					blk.track,
					blk.region,
					blk.first,
					blk.pcm[0],
					blk.pcm[1],
					JSON.stringify(blk.pieces),
					JSON.stringify(blk.est),
				)
			}
			for (const clip of clips) {
				insertLaneStmt.run(
					mtg.id,
					clip.track,
					clip.kind,
					clip.key,
					clip.basis,
					JSON.stringify(clip.value),
				)
			}
			markDirtyStmt.run(mtg.id, nowIso)
		}

		if (stampVersion) {
			db.exec(`PRAGMA user_version = ${VAULT_SCHEMA_VERSION}`)
		}
		db.exec('COMMIT')
	} catch (err) {
		db.exec('ROLLBACK')
		throw err
	}
}

export function ensureV13CaptureJournalTable(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS meeting_capture_journal (
			meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
			track TEXT NOT NULL CHECK(track IN ('mic', 'remote')),
			region INTEGER NOT NULL,
			lo_sample INTEGER NOT NULL,
			hi_sample INTEGER NOT NULL,
			window_hash TEXT NOT NULL,
			outcome TEXT NOT NULL CHECK(outcome IN ('committed', 'silence', 'muted', 'unresolved')),
			settled_to_sample INTEGER NOT NULL,
			seq_start INTEGER,
			seq_end INTEGER,
			turn_ids_json TEXT NOT NULL DEFAULT '[]',
			destination_policy TEXT NOT NULL CHECK(destination_policy IN ('cloud_allowed', 'local_only')),
			calibration_status TEXT NOT NULL DEFAULT 'done' CHECK(calibration_status IN ('pending', 'retrying', 'done', 'skipped_fenced', 'failed')),
			retry_count INTEGER NOT NULL DEFAULT 0,
			owner TEXT NOT NULL DEFAULT 'batch' CHECK(owner IN ('realtime_take0', 'batch', 'silence', 'muted', 'unresolved')),
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (meeting_id, track, region, lo_sample, hi_sample)
		);
		CREATE INDEX IF NOT EXISTS idx_capture_journal_meeting_track
			ON meeting_capture_journal (meeting_id, track, settled_to_sample DESC);
	`)
}

export function ensureV14CaptureCalibrationColumns(db: DatabaseSync): void {
	ensureV13CaptureJournalTable(db)
	const cols = new Set(
		(db.prepare('PRAGMA table_info(meeting_capture_journal)').all() as Array<{ name: string }>).map(
			(c) => c.name,
		),
	)
	if (!cols.has('calibration_status')) {
		db.exec(
			`ALTER TABLE meeting_capture_journal ADD COLUMN calibration_status TEXT NOT NULL DEFAULT 'done'`,
		)
	}
	if (!cols.has('retry_count')) {
		db.exec(`ALTER TABLE meeting_capture_journal ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`)
	}
	if (!cols.has('owner')) {
		db.exec(`ALTER TABLE meeting_capture_journal ADD COLUMN owner TEXT NOT NULL DEFAULT 'batch'`)
	}
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_capture_journal_calibration
			ON meeting_capture_journal (meeting_id, calibration_status, track, lo_sample);
	`)
}

export function migrateToV14CaptureCalibration(db: DatabaseSync, stampVersion = true): void {
	db.exec('BEGIN IMMEDIATE')
	try {
		ensureV14CaptureCalibrationColumns(db)
		if (stampVersion) {
			db.exec(`PRAGMA user_version = ${VAULT_SCHEMA_VERSION}`)
		}
		db.exec('COMMIT')
	} catch (err) {
		db.exec('ROLLBACK')
		throw err
	}
}

export function migrateToV13CaptureJournal(db: DatabaseSync, stampVersion = true): void {
	db.exec('BEGIN IMMEDIATE')
	try {
		ensureV13CaptureJournalTable(db)
		if (stampVersion) {
			db.exec('PRAGMA user_version = 13')
		}
		db.exec('COMMIT')
	} catch (err) {
		db.exec('ROLLBACK')
		throw err
	}
}

export function initializeVaultDatabase(db: DatabaseSync, vaultRootDir?: string): void {
	configureSqlitePragmas(db)
	const version = getUserVersion(db)
	if (version > VAULT_SCHEMA_VERSION) {
		throw new Error(
			`Unsupported vault database schema version ${version} (max supported: ${VAULT_SCHEMA_VERSION}); upgrade Rosō before opening this workspace`,
		)
	}
	if (version === VAULT_SCHEMA_VERSION) {
		createVaultSchemaV2(db)
		ensureMeetingsSourceDeviceColumns(db)
		ensureV8OpenPlatformColumnsAndIndexes(db)
		ensureV9SeriesAndCalendarColumns(db)
		ensureV10PeopleDirectory(db)
		ensureV11StatelessSubstrateColumns(db)
		ensureV12NleTimelineTables(db)
		ensureV14CaptureCalibrationColumns(db)
		return
	}
	if (version >= 2 && version < VAULT_SCHEMA_VERSION) {
		createVaultSyncTables(db)
		createVaultUsageTables(db)
		createVaultAiTables(db)
		ensureMeetingsSourceDeviceColumns(db)
		migrateToV8OpenPlatform(db, false)
		migrateToV9SeriesAndCalendar(db, false)
		migrateToV10PeopleDirectory(db, false)
		if (version < 7) {
			migrateToV7Indexes(db)
		}
		if (version < 11) {
			migrateToV11StatelessSubstrate(db, false, vaultRootDir)
		} else {
			ensureV11StatelessSubstrateColumns(db)
		}
		if (version < 12) {
			migrateToV12NleTimeline(db, false, vaultRootDir)
		} else {
			ensureV12NleTimelineTables(db)
		}
		if (version < 13) {
			migrateToV13CaptureJournal(db, false)
		}
		migrateToV14CaptureCalibration(db, true)
		return
	}
	if (hasLegacyMeetingsTable(db)) {
		migrateV1ToV2(db)
		migrateToV11StatelessSubstrate(db, false, vaultRootDir)
		migrateToV12NleTimeline(db, false, vaultRootDir)
		migrateToV13CaptureJournal(db, false)
		migrateToV14CaptureCalibration(db, true)
		return
	}
	createVaultSchemaV2(db)
	db.exec(`PRAGMA user_version = ${VAULT_SCHEMA_VERSION}`)
}
