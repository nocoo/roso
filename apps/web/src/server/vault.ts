import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
	MeetingDetail,
	MeetingScene,
	MeetingSeries,
	MeetingStatus,
	MeetingSummary,
	PluginRunRecord,
	PostMeetingNotes,
	RecordingMode,
	RosoProgressState,
	TagColor,
	TranscriptTurn,
	TranslationSettings,
	UserAnnotation,
	WorkspaceDocument,
	WorkspaceTag,
} from '../shared/types.ts'
import { TAG_COLORS } from '../shared/types.ts'
import {
	formatDefaultMeetingTitle,
	parseGlossaryMarkdown,
	serializeContextToMarkdown,
	serializeGlossaryMarkdown,
	serializeNotesToMarkdown,
	serializeTranscriptToMarkdown,
	serializeWorkspaceToMarkdown,
} from '../shared/workspaceMarkdown.ts'

const DEFAULT_GLOSSARY = [
	'Rosō',
	'Magpie',
	'group/workflow',
	'MAI-Transcribe-2.5',
	'roso.sqlite',
	'app.sqlite',
	'ScreenCaptureKit',
]

export interface CreateMeetingInput {
	title?: string
	scene?: MeetingScene
	mode?: RecordingMode
	parentMeetingId?: string
	seriesId?: string
	tagIds?: string[]
	agenda?: string
	translation?: Partial<TranslationSettings>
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

export class WorkspaceVault {
	readonly rootDir: string
	private readonly db: DatabaseSync

	constructor(rootDir: string) {
		this.rootDir = rootDir
		mkdirSync(join(rootDir, '.roso'), { recursive: true })
		mkdirSync(join(rootDir, 'meetings'), { recursive: true })
		mkdirSync(join(rootDir, 'profiles'), { recursive: true })
		mkdirSync(join(rootDir, 'plugins'), { recursive: true })
		mkdirSync(join(rootDir, 'artifacts'), { recursive: true })

		const glossaryPath = join(rootDir, 'glossary.md')
		if (!existsSync(glossaryPath)) {
			writeFileSync(glossaryPath, serializeGlossaryMarkdown(DEFAULT_GLOSSARY), 'utf8')
		}

		this.db = new DatabaseSync(join(rootDir, '.roso', 'roso.sqlite'))
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS meetings (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				scene TEXT NOT NULL,
				status TEXT NOT NULL,
				mode TEXT NOT NULL,
				languages TEXT NOT NULL,
				dir_name TEXT NOT NULL,
				parent_meeting_id TEXT,
				series_id TEXT,
				tag_ids_json TEXT NOT NULL DEFAULT '[]',
				agenda TEXT NOT NULL,
				description TEXT NOT NULL DEFAULT '',
				duration_sec INTEGER NOT NULL DEFAULT 0,
				artifact_count INTEGER NOT NULL DEFAULT 0,
				snippet TEXT NOT NULL DEFAULT '',
				overview TEXT NOT NULL DEFAULT '',
				decisions_json TEXT NOT NULL DEFAULT '[]',
				translation_json TEXT NOT NULL,
				workspace_json TEXT NOT NULL,
				notes_json TEXT NOT NULL,
				roso_progress_json TEXT NOT NULL DEFAULT '{}',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS transcript_turns (
				id TEXT NOT NULL,
				meeting_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				turn_json TEXT NOT NULL,
				PRIMARY KEY (meeting_id, id)
			);
			CREATE TABLE IF NOT EXISTS annotations (
				id TEXT PRIMARY KEY,
				meeting_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				annotation_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS plugin_runs (
				run_id TEXT PRIMARY KEY,
				scope TEXT NOT NULL,
				meeting_ids_json TEXT NOT NULL,
				run_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS tags (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				color TEXT NOT NULL,
				sort_order INTEGER NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS meeting_series (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				created_at TEXT NOT NULL
			);
			CREATE VIRTUAL TABLE IF NOT EXISTS meetings_fts USING fts5(
				meeting_id UNINDEXED,
				title,
				body_text
			);
		`)

		const cols = (
			this.db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>
		).map((c) => c.name)
		if (!cols.includes('series_id')) {
			this.db.exec('ALTER TABLE meetings ADD COLUMN series_id TEXT')
		}
		if (!cols.includes('tag_ids_json')) {
			this.db.exec("ALTER TABLE meetings ADD COLUMN tag_ids_json TEXT NOT NULL DEFAULT '[]'")
		}
		if (!cols.includes('description')) {
			this.db.exec("ALTER TABLE meetings ADD COLUMN description TEXT NOT NULL DEFAULT ''")
		}
		if (!cols.includes('roso_progress_json')) {
			this.db.exec("ALTER TABLE meetings ADD COLUMN roso_progress_json TEXT NOT NULL DEFAULT '{}'")
		}
	}

	meetingDir(dirName: string): string {
		return join(this.rootDir, 'meetings', dirName)
	}

	audioPath(dirName: string, track: 'mic' | 'remote'): string {
		return join(this.meetingDir(dirName), 'audio', `${track}.wav`)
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
		return parseGlossaryMarkdown(md)
	}

	addGlossaryTerm(term: string): string[] {
		const clean = term.trim()
		const current = this.getGlossary()
		if (!clean || current.includes(clean)) return current
		return this.setGlossary([...current, clean])
	}

	stats(): { meetingCount: number; turnCount: number } {
		const mRow = this.db.prepare('SELECT COUNT(*) AS c FROM meetings').get() as { c: number }
		const tRow = this.db.prepare('SELECT COUNT(*) AS c FROM transcript_turns').get() as {
			c: number
		}
		return { meetingCount: mRow.c, turnCount: tRow.c }
	}

	listTags(): WorkspaceTag[] {
		const rows = this.db
			.prepare('SELECT * FROM tags ORDER BY sort_order ASC, created_at ASC')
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
		const existing = this.listTags().find((t) => t.name.toLowerCase() === clean.toLowerCase())
		if (existing) return existing

		const all = this.listTags()
		const maxOrder = all.reduce((max, t) => Math.max(max, t.sortOrder), 0)
		const color: TagColor =
			input.color && TAG_COLORS.includes(input.color)
				? input.color
				: (DEFAULT_TAG_PALETTE[all.length % DEFAULT_TAG_PALETTE.length] ?? 'blue')
		const tag: WorkspaceTag = {
			id: `tag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			name: clean,
			color,
			sortOrder: maxOrder + 1,
			createdAt: new Date().toISOString(),
		}
		this.db
			.prepare('INSERT INTO tags (id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?)')
			.run(tag.id, tag.name, tag.color, tag.sortOrder, tag.createdAt)
		return tag
	}

	updateTag(tagId: string, patch: { name?: string; color?: TagColor }): WorkspaceTag | null {
		const existing = this.listTags().find((t) => t.id === tagId)
		if (!existing) return null
		const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 32) : existing.name
		if (!nextName) throw new Error('Tag name cannot be empty')
		const conflict = this.listTags().find(
			(t) => t.id !== tagId && t.name.toLowerCase() === nextName.toLowerCase(),
		)
		if (conflict) throw new Error('Tag name already exists')
		const nextColor: TagColor =
			patch.color && TAG_COLORS.includes(patch.color) ? patch.color : existing.color
		this.db
			.prepare('UPDATE tags SET name = ?, color = ? WHERE id = ?')
			.run(nextName, nextColor, tagId)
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
		const stmt = this.db.prepare('UPDATE tags SET sort_order = ? WHERE id = ?')
		finalOrder.forEach((tag, index) => {
			stmt.run(index + 1, tag.id)
		})
		// Re-normalize stored tag_ids_json on all meetings to match the updated fixed order
		const rows = this.db.prepare('SELECT id, tag_ids_json FROM meetings').all() as Array<{
			id: string
			tag_ids_json: string
		}>
		const updateMtg = this.db.prepare('UPDATE meetings SET tag_ids_json = ? WHERE id = ?')
		for (const row of rows) {
			const ids = JSON.parse(String(row.tag_ids_json || '[]')) as string[]
			if (ids.length > 1) {
				const normalized = this.normalizeTagIds(ids)
				updateMtg.run(JSON.stringify(normalized), row.id)
			}
		}
		return this.listTags()
	}

	deleteTag(tagId: string): boolean {
		const res = this.db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
		if (Number(res.changes) === 0) return false
		const rows = this.db.prepare('SELECT id, tag_ids_json FROM meetings').all() as Array<{
			id: string
			tag_ids_json: string
		}>
		for (const row of rows) {
			const ids = JSON.parse(String(row.tag_ids_json || '[]')) as string[]
			if (ids.includes(tagId)) {
				const filtered = ids.filter((id) => id !== tagId)
				this.db
					.prepare('UPDATE meetings SET tag_ids_json = ? WHERE id = ?')
					.run(JSON.stringify(filtered), row.id)
			}
		}
		return true
	}

	private normalizeTagIds(tagIds: readonly string[] | undefined): string[] {
		if (!tagIds || tagIds.length === 0) return []
		const wanted = new Set(tagIds)
		return this.listTags()
			.filter((t) => wanted.has(t.id))
			.map((t) => t.id)
	}

	listSeries(): MeetingSeries[] {
		const rows = this.db
			.prepare('SELECT * FROM meeting_series ORDER BY created_at DESC')
			.all() as Array<Record<string, unknown>>
		return rows.map((r) => ({
			id: String(r.id),
			name: String(r.name),
			createdAt: String(r.created_at),
		}))
	}

	createSeries(name: string): MeetingSeries {
		const clean = name.trim().slice(0, 80)
		if (!clean) throw new Error('Series name cannot be empty')
		const existing = this.listSeries().find((s) => s.name.toLowerCase() === clean.toLowerCase())
		if (existing) return existing

		const series: MeetingSeries = {
			id: `ser-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			name: clean,
			createdAt: new Date().toISOString(),
		}
		this.db
			.prepare('INSERT INTO meeting_series (id, name, created_at) VALUES (?, ?, ?)')
			.run(series.id, series.name, series.createdAt)
		return series
	}

	private updateFts(meetingId: string, title: string, bodyText: string): void {
		this.db.prepare('DELETE FROM meetings_fts WHERE meeting_id = ?').run(meetingId)
		this.db
			.prepare('INSERT INTO meetings_fts (meeting_id, title, body_text) VALUES (?, ?, ?)')
			.run(meetingId, title, bodyText)
	}

	createMeeting(input: CreateMeetingInput): MeetingDetail {
		const now = new Date()
		const title = input.title?.trim() || formatDefaultMeetingTitle(now)
		const scene: MeetingScene = input.scene ?? '技术评审'
		const mode: RecordingMode = input.mode ?? 'dual'
		const iso = now.toISOString()
		const id = `mtg-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
		const dirName = `${formatDirStamp(now)}_${slugifyTitle(title)}_${id.slice(-4)}`
		const dir = this.meetingDir(dirName)

		mkdirSync(join(dir, 'audio'), { recursive: true })
		mkdirSync(join(dir, 'artifacts'), { recursive: true })

		const parent = input.parentMeetingId ? this.getMeeting(input.parentMeetingId) : null
		const series = input.seriesId
			? (this.listSeries().find((s) => s.id === input.seriesId) ?? null)
			: null
		const tagIds = this.normalizeTagIds(input.tagIds)
		const tagNameMap = new Map(this.listTags().map((t) => [t.id, t.name]))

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

		const agenda = (input.agenda ?? '').trim()
		const summary: MeetingSummary = {
			id,
			title,
			scene,
			status: 'pre',
			mode,
			languages: '中文',
			dirName,
			parentMeetingId: parent?.id,
			parentTitle: parent?.title,
			seriesId: series?.id,
			seriesName: series?.name,
			tagIds,
			agenda,
			description: '',
			durationSec: 0,
			artifactCount: 0,
			snippet: agenda.split('\n')[0]?.slice(0, 90) || '等待录制与实时转录...',
			overview: '',
			decisions: [],
			translation,
			createdAt: iso,
			updatedAt: iso,
		}

		writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
		writeFileSync(
			join(dir, 'context.md'),
			serializeContextToMarkdown({
				title,
				scene,
				agenda,
				description: summary.description,
				parentTitle: parent?.title,
				seriesName: series?.name,
				tagNames: tagIds.map((tid) => tagNameMap.get(tid)).filter((v): v is string => Boolean(v)),
				annotations: [],
			}),
			'utf8',
		)
		writeFileSync(join(dir, 'transcript.md'), serializeTranscriptToMarkdown(title, []), 'utf8')
		writeFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(workspace), 'utf8')
		writeFileSync(join(dir, 'notes.md'), serializeNotesToMarkdown(title, notes), 'utf8')

		this.db
			.prepare(
				`INSERT INTO meetings (
					id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
					series_id, tag_ids_json, agenda, description, duration_sec, artifact_count, snippet, overview,
					decisions_json, translation_json, workspace_json, notes_json, roso_progress_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				title,
				scene,
				summary.status,
				mode,
				summary.languages,
				dirName,
				parent?.id ?? null,
				series?.id ?? null,
				JSON.stringify(tagIds),
				agenda,
				'',
				0,
				0,
				summary.snippet,
				'',
				'[]',
				JSON.stringify(translation),
				JSON.stringify(workspace),
				JSON.stringify(notes),
				'{}',
				iso,
				iso,
			)

		this.updateFts(id, title, agenda)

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

	private mapSummaryRow(
		row: Record<string, unknown>,
		parentMap: Map<string, string>,
		seriesMap: Map<string, string>,
		tagOrderMap: Map<string, number>,
	): MeetingSummary {
		const parentId = typeof row.parent_meeting_id === 'string' ? row.parent_meeting_id : undefined
		const seriesId = typeof row.series_id === 'string' ? row.series_id : undefined
		const rawTagIds = JSON.parse(String(row.tag_ids_json || '[]')) as string[]
		const tagIds = rawTagIds
			.filter((tid) => tagOrderMap.has(tid))
			.sort((a, b) => (tagOrderMap.get(a) ?? 0) - (tagOrderMap.get(b) ?? 0))
		return {
			id: String(row.id),
			title: String(row.title),
			scene: String(row.scene) as MeetingScene,
			status: String(row.status) as MeetingStatus,
			mode: String(row.mode) as RecordingMode,
			languages: String(row.languages),
			dirName: String(row.dir_name),
			parentMeetingId: parentId,
			parentTitle: parentId ? parentMap.get(parentId) : undefined,
			seriesId: seriesId && seriesMap.has(seriesId) ? seriesId : undefined,
			seriesName: seriesId ? seriesMap.get(seriesId) : undefined,
			tagIds,
			agenda: String(row.agenda),
			description: typeof row.description === 'string' ? row.description : '',
			durationSec: Number(row.duration_sec),
			artifactCount: Number(row.artifact_count),
			snippet: String(row.snippet),
			overview: String(row.overview),
			decisions: JSON.parse(String(row.decisions_json)) as string[],
			translation: JSON.parse(String(row.translation_json)) as TranslationSettings,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		}
	}

	listMeetings(options?: {
		query?: string
		tagId?: string | null
		seriesId?: string | null
	}): MeetingSummary[] {
		const allRows = this.db
			.prepare('SELECT * FROM meetings ORDER BY created_at DESC')
			.all() as Array<Record<string, unknown>>
		const parentMap = new Map<string, string>()
		for (const r of allRows) parentMap.set(String(r.id), String(r.title))
		const seriesMap = new Map(this.listSeries().map((s) => [s.id, s.name]))
		const tagOrderMap = new Map(this.listTags().map((t) => [t.id, t.sortOrder]))

		let matchedIds: Set<string> | null = null
		const q = options?.query?.trim()
		if (q) {
			const safeFts = `"${q.replaceAll('"', '""')}"*`
			try {
				const ftsRows = this.db
					.prepare('SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?')
					.all(safeFts) as Array<{ meeting_id: string }>
				matchedIds = new Set(ftsRows.map((r) => r.meeting_id))
			} catch {
				matchedIds = new Set()
			}
			const lower = q.toLowerCase()
			for (const r of allRows) {
				const hay =
					`${String(r.title)} ${String(r.description ?? '')} ${String(r.snippet)} ${String(r.overview)}`.toLowerCase()
				if (hay.includes(lower)) matchedIds.add(String(r.id))
			}
		}

		return allRows
			.map((row) => this.mapSummaryRow(row, parentMap, seriesMap, tagOrderMap))
			.filter((m) => {
				if (matchedIds && !matchedIds.has(m.id)) return false
				if (options?.tagId && !m.tagIds.includes(options.tagId)) return false
				if (options?.seriesId && m.seriesId !== options.seriesId) return false
				return true
			})
	}

	getMeeting(id: string): MeetingDetail | null {
		const row = this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined
		if (!row) return null

		const parentMap = new Map<string, string>()
		if (typeof row.parent_meeting_id === 'string') {
			const p = this.db
				.prepare('SELECT title FROM meetings WHERE id = ?')
				.get(row.parent_meeting_id) as { title: string } | undefined
			if (p) parentMap.set(row.parent_meeting_id, p.title)
		}
		const seriesMap = new Map(this.listSeries().map((s) => [s.id, s.name]))
		const tagOrderMap = new Map(this.listTags().map((t) => [t.id, t.sortOrder]))

		const summary = this.mapSummaryRow(row, parentMap, seriesMap, tagOrderMap)
		const turnRows = this.db
			.prepare('SELECT turn_json FROM transcript_turns WHERE meeting_id = ? ORDER BY seq ASC')
			.all(id) as Array<{ turn_json: string }>
		const turns = turnRows.map((r) => JSON.parse(r.turn_json) as TranscriptTurn)

		const annRows = this.db
			.prepare('SELECT annotation_json FROM annotations WHERE meeting_id = ? ORDER BY seq DESC')
			.all(id) as Array<{ annotation_json: string }>
		const annotations = annRows.map((r) => JSON.parse(r.annotation_json) as UserAnnotation)

		const runRows = this.db
			.prepare('SELECT meeting_ids_json, run_json FROM plugin_runs ORDER BY created_at DESC')
			.all() as Array<{ meeting_ids_json: string; run_json: string }>
		const pluginRuns = runRows
			.filter((r) => (JSON.parse(r.meeting_ids_json) as string[]).includes(id))
			.map((r) => JSON.parse(r.run_json) as PluginRunRecord)

		const rawWorkspace = JSON.parse(String(row.workspace_json)) as WorkspaceDocument
		const workspace: WorkspaceDocument = {
			...rawWorkspace,
			entities: Array.isArray(rawWorkspace.entities) ? rawWorkspace.entities : [],
		}
		const notes = JSON.parse(String(row.notes_json)) as PostMeetingNotes
		let rosoProgress: RosoProgressState | undefined
		if (typeof row.roso_progress_json === 'string' && row.roso_progress_json.trim() !== '{}') {
			try {
				const parsed = JSON.parse(row.roso_progress_json) as Partial<RosoProgressState>
				if (parsed && typeof parsed === 'object') {
					rosoProgress = {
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
							typeof parsed.turnsSinceConsolidation === 'number'
								? parsed.turnsSinceConsolidation
								: 0,
						charsSinceConsolidation:
							typeof parsed.charsSinceConsolidation === 'number'
								? parsed.charsSinceConsolidation
								: 0,
						annotationsSinceConsolidation:
							typeof parsed.annotationsSinceConsolidation === 'number'
								? parsed.annotationsSinceConsolidation
								: 0,
						...(typeof parsed.lastRunAt === 'string' && parsed.lastRunAt
							? { lastRunAt: parsed.lastRunAt }
							: {}),
						...(typeof parsed.lastConsolidatedAt === 'string' && parsed.lastConsolidatedAt
							? { lastConsolidatedAt: parsed.lastConsolidatedAt }
							: {}),
					}
				}
			} catch {
				rosoProgress = undefined
			}
		}

		return {
			...summary,
			turns,
			workspace,
			annotations,
			notes,
			pluginRuns,
			hasAudio: {
				mic: existsSync(this.audioPath(summary.dirName, 'mic')),
				remote: existsSync(this.audioPath(summary.dirName, 'remote')),
			},
			...(rosoProgress ? { rosoProgress } : {}),
		}
	}

	private refreshFtsForMeeting(id: string): void {
		const detail = this.getMeeting(id)
		if (!detail) return
		const tagNameMap = new Map(this.listTags().map((t) => [t.id, t.name]))
		const body = [
			detail.description,
			detail.agenda,
			detail.overview,
			detail.seriesName ?? '',
			...detail.tagIds.map((tid) => tagNameMap.get(tid) ?? ''),
			...detail.decisions,
			...detail.workspace.entities.map((e) =>
				[e.name, ...e.aliases, e.speakerLabel ?? '', e.relation ?? ''].join(' '),
			),
			...detail.turns.map((t) => `${t.text} ${t.translation ?? ''}`),
			...detail.notes.decisions,
			detail.notes.overview,
		].join('\n')
		this.updateFts(id, detail.title, body)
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
	): MeetingSummary | null {
		const detail = this.getMeeting(id)
		if (!detail) return null
		const status = patch.status ?? detail.status
		const mode = patch.mode ?? detail.mode
		const durationSec = patch.durationSec ?? detail.durationSec
		const translation = patch.translation ?? detail.translation
		const languages = patch.languages ?? detail.languages
		const updatedAt = new Date().toISOString()

		this.db
			.prepare(
				`UPDATE meetings
				 SET status = ?, mode = ?, duration_sec = ?, translation_json = ?, languages = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(status, mode, durationSec, JSON.stringify(translation), languages, updatedAt, id)

		const updated = this.getMeeting(id)
		if (updated) {
			const {
				turns: _t,
				workspace: _w,
				annotations: _a,
				notes: _n,
				pluginRuns: _p,
				hasAudio: _h,
				...summary
			} = updated
			writeFileSync(
				join(this.meetingDir(updated.dirName), 'meta.json'),
				`${JSON.stringify(summary, null, 2)}\n`,
				'utf8',
			)
			return summary
		}
		return null
	}

	private writeMeetingMetaAndContext(updated: MeetingDetail): MeetingSummary {
		const dir = this.meetingDir(updated.dirName)
		const tagNameMap = new Map(this.listTags().map((t) => [t.id, t.name]))
		const {
			turns: _t,
			workspace: _w,
			annotations: _a,
			notes: _n,
			pluginRuns: _p,
			hasAudio: _h,
			rosoProgress: _rp,
			...summary
		} = updated
		writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
		writeFileSync(
			join(dir, 'context.md'),
			serializeContextToMarkdown({
				title: updated.title,
				scene: updated.scene,
				agenda: updated.agenda,
				description: updated.description,
				parentTitle: updated.parentTitle,
				seriesName: updated.seriesName,
				tagNames: updated.tagIds
					.map((tid) => tagNameMap.get(tid))
					.filter((v): v is string => Boolean(v)),
				annotations: updated.annotations,
			}),
			'utf8',
		)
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
		const detail = this.getMeeting(id)
		if (!detail) return null

		const nextTitle =
			typeof patch.title === 'string' && patch.title.trim()
				? patch.title.trim().slice(0, 120)
				: detail.title
		const nextDescription =
			typeof patch.description === 'string'
				? patch.description.trim().slice(0, 240)
				: detail.description
		const nextSeriesId =
			patch.seriesId === undefined
				? (detail.seriesId ?? null)
				: patch.seriesId === null || patch.seriesId === ''
					? null
					: (this.listSeries().find((s) => s.id === patch.seriesId)?.id ?? null)
		const nextTagIds =
			patch.tagIds === undefined ? detail.tagIds : this.normalizeTagIds(patch.tagIds)
		const nextSnippet = nextDescription ? nextDescription.slice(0, 90) : detail.snippet
		const updatedAt = new Date().toISOString()

		this.db
			.prepare(
				'UPDATE meetings SET title = ?, description = ?, series_id = ?, tag_ids_json = ?, snippet = ?, updated_at = ? WHERE id = ?',
			)
			.run(
				nextTitle,
				nextDescription,
				nextSeriesId,
				JSON.stringify(nextTagIds),
				nextSnippet,
				updatedAt,
				id,
			)

		const updated = this.getMeeting(id)
		if (!updated) return null

		const summary = this.writeMeetingMetaAndContext(updated)
		if (nextTitle !== detail.title) {
			const dir = this.meetingDir(updated.dirName)
			writeFileSync(
				join(dir, 'transcript.md'),
				serializeTranscriptToMarkdown(updated.title, updated.turns),
				'utf8',
			)
			writeFileSync(
				join(dir, 'notes.md'),
				serializeNotesToMarkdown(updated.title, updated.notes),
				'utf8',
			)
		}
		this.refreshFtsForMeeting(id)
		return summary
	}

	saveRosoProgress(meetingId: string, progress: RosoProgressState): void {
		this.db
			.prepare('UPDATE meetings SET roso_progress_json = ? WHERE id = ?')
			.run(JSON.stringify(progress), meetingId)
	}

	deleteMeeting(id: string): boolean {
		const detail = this.getMeeting(id)
		if (!detail) return false

		this.db
			.prepare('UPDATE meetings SET parent_meeting_id = NULL WHERE parent_meeting_id = ?')
			.run(id)
		this.db
			.prepare("DELETE FROM plugin_runs WHERE scope = 'meeting' AND meeting_ids_json = ?")
			.run(JSON.stringify([id]))
		this.db.prepare('DELETE FROM transcript_turns WHERE meeting_id = ?').run(id)
		this.db.prepare('DELETE FROM annotations WHERE meeting_id = ?').run(id)
		this.db.prepare('DELETE FROM meetings_fts WHERE meeting_id = ?').run(id)
		this.db.prepare('DELETE FROM meetings WHERE id = ?').run(id)
		rmSync(this.meetingDir(detail.dirName), { recursive: true, force: true })
		return true
	}

	appendOrUpdateTurn(meetingId: string, turn: TranscriptTurn): TranscriptTurn[] {
		const detail = this.getMeeting(meetingId)
		if (!detail) return []

		const existingIdx = detail.turns.findIndex((t) => t.id === turn.id)
		if (existingIdx >= 0) {
			this.db
				.prepare('UPDATE transcript_turns SET turn_json = ? WHERE meeting_id = ? AND id = ?')
				.run(JSON.stringify(turn), meetingId, turn.id)
		} else {
			this.db
				.prepare(
					'INSERT INTO transcript_turns (id, meeting_id, seq, turn_json) VALUES (?, ?, ?, ?)',
				)
				.run(turn.id, meetingId, detail.turns.length + 1, JSON.stringify(turn))
		}

		const nextTurns =
			existingIdx >= 0
				? detail.turns.map((t, i) => (i === existingIdx ? turn : t))
				: [...detail.turns, turn]

		const snippet = turn.text.slice(0, 90) || detail.snippet
		const hasEn = nextTurns.some((t) => /[a-zA-Z]{4,}/.test(t.text))
		const hasZh = nextTurns.some((t) => /[\u4e00-\u9fff]/.test(t.text))
		const languages = hasEn && hasZh ? '中英' : hasEn ? 'English' : '中文'

		this.db
			.prepare('UPDATE meetings SET snippet = ?, languages = ?, updated_at = ? WHERE id = ?')
			.run(snippet, languages, new Date().toISOString(), meetingId)

		writeFileSync(
			join(this.meetingDir(detail.dirName), 'transcript.md'),
			serializeTranscriptToMarkdown(detail.title, nextTurns),
			'utf8',
		)
		this.refreshFtsForMeeting(meetingId)
		return nextTurns
	}

	replaceAllTurns(meetingId: string, turns: readonly TranscriptTurn[]): void {
		const detail = this.getMeeting(meetingId)
		if (!detail) return
		this.db.prepare('DELETE FROM transcript_turns WHERE meeting_id = ?').run(meetingId)
		const stmt = this.db.prepare(
			'INSERT INTO transcript_turns (id, meeting_id, seq, turn_json) VALUES (?, ?, ?, ?)',
		)
		turns.forEach((turn, idx) => {
			stmt.run(turn.id, meetingId, idx + 1, JSON.stringify(turn))
		})
		writeFileSync(
			join(this.meetingDir(detail.dirName), 'transcript.md'),
			serializeTranscriptToMarkdown(detail.title, turns),
			'utf8',
		)
		this.refreshFtsForMeeting(meetingId)
	}

	saveWorkspace(meetingId: string, workspace: WorkspaceDocument): void {
		const detail = this.getMeeting(meetingId)
		if (!detail) return
		const overview = workspace.executiveSummary.overview || detail.overview
		const decisions = workspace.executiveSummary.decisions
		const snippet = detail.description || overview.slice(0, 90) || detail.snippet

		this.db
			.prepare(
				`UPDATE meetings
				 SET workspace_json = ?, overview = ?, decisions_json = ?, snippet = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(
				JSON.stringify(workspace),
				overview,
				JSON.stringify(decisions),
				snippet,
				new Date().toISOString(),
				meetingId,
			)

		writeFileSync(
			join(this.meetingDir(detail.dirName), 'workspace.md'),
			serializeWorkspaceToMarkdown(workspace),
			'utf8',
		)
		this.refreshFtsForMeeting(meetingId)
	}

	saveNotes(meetingId: string, notes: PostMeetingNotes): void {
		const detail = this.getMeeting(meetingId)
		if (!detail) return
		const overview = notes.overview || detail.overview
		const decisions = notes.decisions.length > 0 ? notes.decisions : detail.decisions

		this.db
			.prepare(
				`UPDATE meetings
				 SET notes_json = ?, overview = ?, decisions_json = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(
				JSON.stringify(notes),
				overview,
				JSON.stringify(decisions),
				new Date().toISOString(),
				meetingId,
			)

		writeFileSync(
			join(this.meetingDir(detail.dirName), 'notes.md'),
			serializeNotesToMarkdown(detail.title, notes),
			'utf8',
		)
		this.refreshFtsForMeeting(meetingId)
	}

	upsertAnnotation(annotation: UserAnnotation): UserAnnotation {
		const detail = this.getMeeting(annotation.meetingId)
		if (!detail) return annotation

		const exists = detail.annotations.some((a) => a.id === annotation.id)
		if (exists) {
			this.db
				.prepare('UPDATE annotations SET annotation_json = ? WHERE id = ?')
				.run(JSON.stringify(annotation), annotation.id)
		} else {
			this.db
				.prepare(
					'INSERT INTO annotations (id, meeting_id, seq, annotation_json) VALUES (?, ?, ?, ?)',
				)
				.run(
					annotation.id,
					annotation.meetingId,
					detail.annotations.length + 1,
					JSON.stringify(annotation),
				)
		}

		const updated = this.getMeeting(annotation.meetingId)
		if (updated) {
			this.writeMeetingMetaAndContext(updated)
		}
		return annotation
	}

	savePluginRun(run: PluginRunRecord): void {
		this.db
			.prepare(
				`INSERT INTO plugin_runs (run_id, scope, meeting_ids_json, run_json, created_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(run_id) DO UPDATE SET run_json = excluded.run_json`,
			)
			.run(run.runId, run.scope, JSON.stringify(run.meetingIds), JSON.stringify(run), run.createdAt)

		if (run.status === 'succeeded' && run.scope === 'meeting') {
			for (const meetingId of run.meetingIds) {
				const fileCount = run.results.filter((r) => r.kind === 'file').length || 1
				this.db
					.prepare('UPDATE meetings SET artifact_count = artifact_count + ? WHERE id = ?')
					.run(fileCount, meetingId)
			}
		}
	}

	listPluginRuns(): PluginRunRecord[] {
		const rows = this.db
			.prepare('SELECT run_json FROM plugin_runs ORDER BY created_at DESC')
			.all() as Array<{ run_json: string }>
		return rows.map((r) => JSON.parse(r.run_json) as PluginRunRecord)
	}

	rebuildIndexFromFiles(): { rebuiltMeetings: number } {
		const meetingsRoot = join(this.rootDir, 'meetings')
		if (!existsSync(meetingsRoot)) return { rebuiltMeetings: 0 }
		let count = 0

		for (const entry of readdirSync(meetingsRoot, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue
			const dir = join(meetingsRoot, entry.name)
			const metaPath = join(dir, 'meta.json')
			if (!existsSync(metaPath)) continue
			try {
				const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as MeetingSummary
				const transcriptText = existsSync(join(dir, 'transcript.md'))
					? readFileSync(join(dir, 'transcript.md'), 'utf8')
					: ''
				const notesText = existsSync(join(dir, 'notes.md'))
					? readFileSync(join(dir, 'notes.md'), 'utf8')
					: ''
				this.updateFts(
					meta.id,
					meta.title,
					`${meta.description ?? ''}\n${meta.agenda}\n${transcriptText}\n${notesText}`,
				)
				count++
			} catch {
				// Skip malformed directories
			}
		}
		return { rebuiltMeetings: count }
	}

	close(): void {
		this.db.close()
	}
}
