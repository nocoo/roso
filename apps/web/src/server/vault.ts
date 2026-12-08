import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
	LIFE_SCENES as LifeScenesType,
	MeetingDetail,
	MeetingScene,
	MeetingStatus,
	MeetingSummary,
	PluginRunRecord,
	PostMeetingNotes,
	RecordingMode,
	TranscriptTurn,
	TranslationSettings,
	UserAnnotation,
	WorkspaceDocument,
} from '../shared/types.ts'
import { LIFE_SCENES } from '../shared/types.ts'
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
				agenda TEXT NOT NULL,
				duration_sec INTEGER NOT NULL DEFAULT 0,
				artifact_count INTEGER NOT NULL DEFAULT 0,
				snippet TEXT NOT NULL DEFAULT '',
				overview TEXT NOT NULL DEFAULT '',
				decisions_json TEXT NOT NULL DEFAULT '[]',
				translation_json TEXT NOT NULL,
				workspace_json TEXT NOT NULL,
				notes_json TEXT NOT NULL,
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
			CREATE VIRTUAL TABLE IF NOT EXISTS meetings_fts USING fts5(
				meeting_id UNINDEXED,
				title,
				body_text
			);
		`)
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
			agenda,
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
				parentTitle: parent?.title,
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
					agenda, duration_sec, artifact_count, snippet, overview, decisions_json,
					translation_json, workspace_json, notes_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
				agenda,
				0,
				0,
				summary.snippet,
				'',
				'[]',
				JSON.stringify(translation),
				JSON.stringify(workspace),
				JSON.stringify(notes),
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
	): MeetingSummary {
		const parentId = typeof row.parent_meeting_id === 'string' ? row.parent_meeting_id : undefined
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
			agenda: String(row.agenda),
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

	listMeetings(options?: { query?: string; filter?: 'all' | 'work' | 'life' }): MeetingSummary[] {
		const allRows = this.db
			.prepare('SELECT * FROM meetings ORDER BY created_at DESC')
			.all() as Array<Record<string, unknown>>
		const parentMap = new Map<string, string>()
		for (const r of allRows) parentMap.set(String(r.id), String(r.title))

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
				const hay = `${String(r.title)} ${String(r.snippet)} ${String(r.overview)}`.toLowerCase()
				if (hay.includes(lower)) matchedIds.add(String(r.id))
			}
		}

		const lifeSet: typeof LifeScenesType = LIFE_SCENES
		return allRows
			.map((row) => this.mapSummaryRow(row, parentMap))
			.filter((m) => {
				if (matchedIds && !matchedIds.has(m.id)) return false
				if (options?.filter === 'work' && lifeSet.has(m.scene)) return false
				if (options?.filter === 'life' && !lifeSet.has(m.scene)) return false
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

		const summary = this.mapSummaryRow(row, parentMap)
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
		}
	}

	private refreshFtsForMeeting(id: string): void {
		const detail = this.getMeeting(id)
		if (!detail) return
		const body = [
			detail.agenda,
			detail.overview,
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
			durationSec?: number
			translation?: TranslationSettings
			languages?: string
		},
	): MeetingSummary | null {
		const detail = this.getMeeting(id)
		if (!detail) return null
		const status = patch.status ?? detail.status
		const durationSec = patch.durationSec ?? detail.durationSec
		const translation = patch.translation ?? detail.translation
		const languages = patch.languages ?? detail.languages
		const updatedAt = new Date().toISOString()

		this.db
			.prepare(
				`UPDATE meetings
				 SET status = ?, duration_sec = ?, translation_json = ?, languages = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(status, durationSec, JSON.stringify(translation), languages, updatedAt, id)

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

	updateMeetingTitle(id: string, title: string): MeetingSummary | null {
		const clean = title.trim().slice(0, 120)
		if (!clean) return null
		const detail = this.getMeeting(id)
		if (!detail) return null

		const updatedAt = new Date().toISOString()
		this.db
			.prepare('UPDATE meetings SET title = ?, updated_at = ? WHERE id = ?')
			.run(clean, updatedAt, id)

		const updated = this.getMeeting(id)
		if (!updated) return null

		const dir = this.meetingDir(updated.dirName)
		const {
			turns: _t,
			workspace: _w,
			annotations: _a,
			notes: _n,
			pluginRuns: _p,
			hasAudio: _h,
			...summary
		} = updated
		writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
		writeFileSync(
			join(dir, 'context.md'),
			serializeContextToMarkdown({
				title: updated.title,
				scene: updated.scene,
				agenda: updated.agenda,
				parentTitle: updated.parentTitle,
				annotations: updated.annotations,
			}),
			'utf8',
		)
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
		this.refreshFtsForMeeting(id)
		return summary
	}

	deleteMeeting(id: string): boolean {
		const detail = this.getMeeting(id)
		if (!detail) return false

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
		const snippet = overview.slice(0, 90) || detail.snippet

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
			writeFileSync(
				join(this.meetingDir(updated.dirName), 'context.md'),
				serializeContextToMarkdown({
					title: updated.title,
					scene: updated.scene,
					agenda: updated.agenda,
					parentTitle: updated.parentTitle,
					annotations: updated.annotations,
				}),
				'utf8',
			)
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
				this.updateFts(meta.id, meta.title, `${meta.agenda}\n${transcriptText}\n${notesText}`)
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
