import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MeetingMetadata, MeetingScenario, WorkspaceDocument } from '../shared/types.ts'
import { serializeWorkspaceToMarkdown } from '../shared/workspaceMarkdown.ts'

export interface CreateMeetingInput {
	title: string
	scenario?: MeetingScenario
	agenda?: string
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

		const glossaryPath = join(rootDir, 'glossary.md')
		try {
			readFileSync(glossaryPath, 'utf8')
		} catch {
			writeFileSync(glossaryPath, '# 个人热词与术语表\n\n', 'utf8')
		}

		this.db = new DatabaseSync(join(rootDir, '.roso', 'index.sqlite'))
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS meetings (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				scenario TEXT NOT NULL,
				status TEXT NOT NULL,
				dir_name TEXT NOT NULL,
				translation_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE VIRTUAL TABLE IF NOT EXISTS meetings_fts USING fts5(
				meeting_id UNINDEXED,
				title,
				transcript_text,
				notes_text
			);
		`)
	}

	createMeeting(input: CreateMeetingInput): MeetingMetadata {
		const title = input.title.trim() || '未命名会议'
		const scenario: MeetingScenario = input.scenario ?? 'general'
		const now = new Date()
		const iso = now.toISOString()
		const id = `mtg-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
		const dirName = `${formatDirStamp(now)}_${slugifyTitle(title)}_${id.slice(-4)}`
		const meetingDir = join(this.rootDir, 'meetings', dirName)

		mkdirSync(join(meetingDir, 'audio'), { recursive: true })

		const metadata: MeetingMetadata = {
			id,
			title,
			scenario,
			status: 'pre',
			createdAt: iso,
			updatedAt: iso,
			dirName,
			translation: {
				enabled: false,
				targetLang: 'zh-CN',
				scope: 'remote-only',
				skipSameLanguage: true,
			},
		}

		writeFileSync(join(meetingDir, 'meta.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
		writeFileSync(
			join(meetingDir, 'context.md'),
			`# 会前上下文：${title}\n\n- 场景：${scenario}\n\n## 议程与背景\n\n${(input.agenda ?? '').trim() || '_暂未填写_'}\n`,
			'utf8',
		)
		writeFileSync(join(meetingDir, 'transcript.md'), `# 实时逐字稿：${title}\n\n`, 'utf8')
		writeFileSync(join(meetingDir, 'notes.md'), `# 会议纪要：${title}\n\n`, 'utf8')

		const initialWorkspace: WorkspaceDocument = {
			meetingId: id,
			revision: 1,
			executiveSummary: {
				overview: '',
				decisions: [],
				actionItems: [],
			},
			timelineNodes: [],
		}
		writeFileSync(
			join(meetingDir, 'workspace.md'),
			serializeWorkspaceToMarkdown(initialWorkspace),
			'utf8',
		)

		this.db
			.prepare(
				`INSERT INTO meetings (id, title, scenario, status, dir_name, translation_json, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				metadata.id,
				metadata.title,
				metadata.scenario,
				metadata.status,
				metadata.dirName,
				JSON.stringify(metadata.translation),
				metadata.createdAt,
				metadata.updatedAt,
			)

		this.db
			.prepare(
				`INSERT INTO meetings_fts (meeting_id, title, transcript_text, notes_text)
				 VALUES (?, ?, ?, ?)`,
			)
			.run(metadata.id, metadata.title, '', input.agenda ?? '')

		return metadata
	}

	listMeetings(): MeetingMetadata[] {
		const rows = this.db
			.prepare(
				`SELECT id, title, scenario, status, dir_name, translation_json, created_at, updated_at
				 FROM meetings ORDER BY created_at DESC`,
			)
			.all() as Array<{
			id: string
			title: string
			scenario: MeetingScenario
			status: MeetingMetadata['status']
			dir_name: string
			translation_json: string
			created_at: string
			updated_at: string
		}>

		return rows.map((row) => ({
			id: row.id,
			title: row.title,
			scenario: row.scenario,
			status: row.status,
			dirName: row.dir_name,
			translation: JSON.parse(row.translation_json) as MeetingMetadata['translation'],
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		}))
	}

	close(): void {
		this.db.close()
	}
}
