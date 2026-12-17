import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import { extractSearchExcerpt, WorkspaceVault } from './vault.ts'
import { getUserVersion, VAULT_SCHEMA_VERSION } from './vaultSchema.ts'

const tempDirs: string[] = []

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
})

describe('WorkspaceVault (roso.sqlite + Markdown files)', () => {
	it('manages meetings, turns, workspace, annotations, plugin runs, glossary, FTS5 search, and index rebuild', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-'))
		tempDirs.push(root)

		const vault = new WorkspaceVault(root)
		try {
			assert.equal(existsSync(join(root, '.roso', 'roso.sqlite')), true)
			assert.ok(vault.getGlossary().includes('Rosō'))
			vault.addGlossaryTerm('Northwind')
			assert.ok(vault.getGlossary().includes('Northwind'))

			const parent = vault.createMeeting({
				title: '架构初审',
				scene: '技术评审',
				agenda: '确定 SQLite 与目录方案',
			})
			const child = vault.createMeeting({
				title: '医疗问诊记录',
				scene: '医疗问诊',
				mode: 'mic',
				parentMeetingId: parent.id,
			})
			assert.equal(child.parentTitle, '架构初审')

			vault.appendOrUpdateTurn(parent.id, {
				id: 'turn-1',
				at: '00:00:05',
				track: 'mic',
				speaker: '我',
				text: '讨论 Magpie group/workflow 前缀缓存',
				startMs: 5000,
				endMs: 9000,
				final: true,
			})
			vault.appendOrUpdateTurn(parent.id, {
				id: 'turn-1',
				at: '00:00:05',
				track: 'mic',
				speaker: '我',
				text: '讨论 Magpie group/workflow 前缀缓存 works well',
				translation: 'Discussing Magpie prefix cache',
				startMs: 5000,
				endMs: 9000,
				final: true,
			})

			vault.saveWorkspace(parent.id, {
				meetingId: parent.id,
				revision: 2,
				executiveSummary: {
					overview: '前缀缓存验证完成',
					decisions: ['采用 SQLite 双库'],
					actions: [{ id: 'a1', text: '补单测', owner: '我', done: false }],
				},
				entities: [],
				timelineNodes: [
					{
						id: 'node-1',
						time: '14:00',
						title: '存储架构',
						blocks: [
							{
								id: 'b1',
								type: 'markdown',
								content: 'app.sqlite 存配置',
								anchors: ['turn-1'],
								revision: 1,
							},
						],
					},
				],
			})

			vault.upsertAnnotation({
				id: 'note-1',
				meetingId: parent.id,
				scope: 'workspace',
				targetId: 'b1',
				quote: 'app.sqlite',
				note: '强调 0600 权限',
				status: 'pending',
				createdAt: '00:01:00',
			})
			vault.upsertAnnotation({
				id: 'note-1',
				meetingId: parent.id,
				scope: 'workspace',
				targetId: 'b1',
				quote: 'app.sqlite',
				note: '强调 0600 权限',
				status: 'applied',
				result: 'update_block',
				createdAt: '00:01:00',
			})

			vault.saveNotes(parent.id, {
				overview: '终版总览',
				decisions: ['采用 SQLite 双库'],
				actions: [{ id: 'a1', text: '补单测', owner: '我', done: true }],
				risks: [],
				chapters: [{ at: 0, label: '开场' }],
			})

			vault.updateMeetingStatus(parent.id, { status: 'completed', durationSec: 320 })

			vault.savePluginRun({
				runId: 'run-1',
				pluginId: 'pptx-deck',
				commandId: 'generate-meeting-pptx',
				scope: 'meeting',
				meetingIds: [parent.id],
				status: 'succeeded',
				steps: ['done'],
				currentStep: 1,
				results: [
					{
						kind: 'file',
						title: 'PPTX',
						fileName: 'deck.pptx',
						mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
						sizeBytes: 1024,
						artifactRelPath: 'artifacts/pptx-deck/deck.pptx',
					},
				],
				createdAt: new Date().toISOString(),
			})
			// Re-saving the same runId must keep artifactCount idempotent (1, not 2)
			vault.savePluginRun({
				runId: 'run-1',
				pluginId: 'pptx-deck',
				commandId: 'generate-meeting-pptx',
				scope: 'meeting',
				meetingIds: [parent.id],
				status: 'succeeded',
				steps: ['done'],
				currentStep: 1,
				results: [
					{
						kind: 'file',
						title: 'PPTX',
						fileName: 'deck.pptx',
						mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
						sizeBytes: 1024,
						artifactRelPath: 'artifacts/pptx-deck/deck.pptx',
					},
				],
				createdAt: new Date().toISOString(),
			})

			// Tags & series CRUD, fixed tag ordering, and tag/series filtering
			const tagArch = vault.createTag({ name: '架构评审', color: 'blue' })
			const tagPerf = vault.createTag({ name: '性能优化', color: 'teal' })
			const tagDup = vault.createTag({ name: '架构评审', color: 'rose' })
			assert.equal(tagDup.id, tagArch.id)
			assert.deepEqual(
				vault.listTags().map((t) => t.name),
				['架构评审', '性能优化'],
			)

			const series = vault.createSeries('双周架构例会')
			assert.equal(vault.createSeries('双周架构例会').id, series.id)
			assert.equal(vault.listSeries().length, 1)

			// Pass tagIds in reverse order and confirm vault normalizes to fixed tag sort order, plus description + progress
			const metaUpdated = vault.updateMeetingMeta(parent.id, {
				description: '确定双库权限隔离与标签筛选模型。',
				seriesId: series.id,
				tagIds: [tagPerf.id, tagArch.id, 'nonexistent-tag'],
			})
			assert.ok(metaUpdated)
			assert.equal(metaUpdated.description, '确定双库权限隔离与标签筛选模型。')
			assert.equal(metaUpdated.snippet, '确定双库权限隔离与标签筛选模型。')
			assert.equal(metaUpdated.seriesId, series.id)
			assert.equal(metaUpdated.seriesName, '双周架构例会')
			assert.deepEqual(metaUpdated.tagIds, [tagArch.id, tagPerf.id])
			vault.saveRosoProgress(parent.id, {
				lastProcessedTurnId: 't-1',
				lastProcessedTurnSeq: 1,
				incrementalRunsSinceConsolidation: 2,
				turnsSinceConsolidation: 5,
				charsSinceConsolidation: 210,
				annotationsSinceConsolidation: 1,
				lastRunAt: '2026-12-09T01:00:00.000Z',
			})
			assert.equal(vault.getMeeting(parent.id)?.rosoProgress?.lastProcessedTurnSeq, 1)
			assert.equal(vault.getMeeting(parent.id)?.rosoProgress?.incrementalRunsSinceConsolidation, 2)

			assert.equal(vault.listMeetings({ tagId: tagArch.id }).length, 1)
			assert.equal(vault.listMeetings({ tagId: tagPerf.id }).length, 1)
			assert.equal(vault.listMeetings({ seriesId: series.id }).length, 1)
			assert.equal(vault.listMeetings({ query: 'Magpie' }).length, 1)
			assert.equal(vault.listMeetings({ query: '权限隔离' }).length, 1)

			// Update tag name/color and reorder tags -> meetings' tagIds re-normalize to new fixed order
			const renamedTag = vault.updateTag(tagPerf.id, { name: '性能调优', color: 'amber' })
			assert.equal(renamedTag?.name, '性能调优')
			assert.equal(renamedTag?.color, 'amber')
			assert.equal(vault.updateTag('missing-tag', { name: 'X' }), null)
			assert.throws(() => vault.updateTag(tagPerf.id, { name: '架构评审' }), /already exists/)
			assert.throws(() => vault.updateTag(tagPerf.id, { name: '   ' }), /cannot be empty/)

			const reordered = vault.reorderTags([tagPerf.id, tagArch.id])
			assert.deepEqual(
				reordered.map((t) => t.id),
				[tagPerf.id, tagArch.id],
			)
			assert.deepEqual(vault.getMeeting(parent.id)?.tagIds, [tagPerf.id, tagArch.id])

			// Deleting a tag removes it from meetings as well
			assert.equal(vault.deleteTag(tagPerf.id), true)
			assert.equal(vault.deleteTag('missing-tag'), false)
			assert.deepEqual(vault.getMeeting(parent.id)?.tagIds, [tagArch.id])
			assert.equal(vault.updateMeetingMeta('missing-id', { seriesId: null }), null)

			const loaded = vault.getMeeting(parent.id)
			assert.ok(loaded)
			assert.equal(loaded.status, 'completed')
			assert.equal(loaded.artifactCount, 1)
			assert.equal(loaded.languages, '中英')
			assert.equal(loaded.pluginRuns.length, 1)
			assert.equal(vault.listPluginRuns().length, 1)

			vault.replaceAllTurns(parent.id, loaded.turns)
			assert.equal(vault.stats().meetingCount, 2)
			assert.equal(vault.stats().turnCount, 1)

			const rebuilt = vault.rebuildIndexFromFiles()
			assert.equal(rebuilt.rebuiltMeetings, 2)

			const wsMd = readFileSync(join(vault.meetingDir(parent.dirName), 'workspace.md'), 'utf8')
			assert.match(wsMd, /前缀缓存验证完成/)

			// Edge cases: missing meeting IDs, duplicate glossary term, English-only turns
			assert.equal(vault.getMeeting('missing-id'), null)
			assert.equal(vault.updateMeetingStatus('missing-id', { status: 'paused' }), null)
			const firstTurn = loaded.turns[0]
			assert.ok(firstTurn)
			assert.deepEqual(vault.appendOrUpdateTurn('missing-id', firstTurn), [])
			vault.replaceAllTurns('missing-id', [])
			vault.saveWorkspace('missing-id', loaded.workspace)
			vault.saveNotes('missing-id', loaded.notes)
			vault.addGlossaryTerm('Northwind')
			vault.addGlossaryTerm('   ')

			vault.appendOrUpdateTurn(child.id, {
				id: 'en-1',
				at: '00:01',
				track: 'mic',
				speaker: 'Me',
				text: 'Pure English architecture discussion',
				startMs: 0,
				endMs: 1000,
				final: true,
				refined: true,
				overlap: true,
				paralinguistics: {
					emotion: 'happy',
					emotionLabel: '积极',
					emotionConfidence: 0.91,
					conflictScore: 0.05,
				},
			})
			const childLoaded = vault.getMeeting(child.id)
			assert.equal(childLoaded?.languages, 'English')
			assert.equal(childLoaded?.turns[0]?.refined, true)
			assert.equal(childLoaded?.turns[0]?.overlap, true)
			assert.equal(childLoaded?.turns[0]?.paralinguistics?.emotion, 'happy')

			// Default start-time title, title updates across disk+FTS, and delete cleanup
			const untitled = vault.createMeeting({ scene: '周会' })
			assert.match(untitled.title, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 会议$/)
			assert.equal(vault.updateMeetingTitle(untitled.id, '   '), null)
			assert.equal(vault.updateMeetingTitle('missing-id', '新标题'), null)
			const renamed = vault.updateMeetingTitle(untitled.id, '动态重命名周会')
			assert.equal(renamed?.title, '动态重命名周会')
			assert.equal(vault.listMeetings({ query: '动态重命名周会' }).length, 1)
			assert.equal(vault.deleteMeeting('missing-id'), false)
			assert.equal(vault.deleteMeeting(untitled.id), true)
			assert.equal(vault.getMeeting(untitled.id), null)

			// Deleting a parent meeting clears child.parentMeetingId and single-meeting plugin runs
			assert.equal(vault.getMeeting(child.id)?.parentMeetingId, parent.id)
			assert.equal(vault.deleteMeeting(parent.id), true)
			assert.equal(vault.getMeeting(parent.id), null)
			assert.equal(vault.getMeeting(child.id)?.parentMeetingId, undefined)
			assert.equal(vault.listPluginRuns().length, 0)
		} finally {
			vault.close()
		}
	})

	it('atomically migrates a legacy v1 roso.sqlite vault to normalized v2 schema without data loss', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-v1-migrate-'))
		tempDirs.push(root)
		mkdirSync(join(root, '.roso'), { recursive: true })
		const dbPath = join(root, '.roso', 'roso.sqlite')

		// Seed a genuine legacy v1 database (user_version = 0)
		const legacyDb = new DatabaseSync(dbPath)
		legacyDb.exec(`
			CREATE TABLE meetings (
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
			CREATE TABLE transcript_turns (
				id TEXT NOT NULL,
				meeting_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				turn_json TEXT NOT NULL,
				PRIMARY KEY (meeting_id, id)
			);
			CREATE TABLE annotations (
				id TEXT PRIMARY KEY,
				meeting_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				annotation_json TEXT NOT NULL
			);
			CREATE TABLE plugin_runs (
				run_id TEXT PRIMARY KEY,
				scope TEXT NOT NULL,
				meeting_ids_json TEXT NOT NULL,
				run_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE tags (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				color TEXT NOT NULL,
				sort_order INTEGER NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE meeting_series (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				created_at TEXT NOT NULL
			);
			CREATE VIRTUAL TABLE meetings_fts USING fts5(meeting_id UNINDEXED, title, body_text);
		`)

		legacyDb
			.prepare('INSERT INTO meeting_series (id, name, created_at) VALUES (?, ?, ?)')
			.run('ser-1', '架构例会', '2026-12-01T00:00:00.000Z')
		legacyDb
			.prepare('INSERT INTO tags (id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?)')
			.run('tag-1', '存储重构', 'blue', 1, '2026-12-01T00:00:00.000Z')
		legacyDb
			.prepare(
				`INSERT INTO meetings (
					id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
					series_id, tag_ids_json, agenda, description, duration_sec, artifact_count,
					snippet, overview, decisions_json, translation_json, workspace_json,
					notes_json, roso_progress_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				'mtg-legacy-1',
				'历史遗留会议',
				'技术评审',
				'completed',
				'dual',
				'中英',
				'2026-12-01_legacy_0001',
				null,
				'ser-1',
				JSON.stringify(['tag-1', 'orphan-tag']),
				'迁移验证',
				'验证 v1 -> v2 无损迁移',
				420,
				99,
				'验证 v1 -> v2 无损迁移',
				'v1 概览',
				JSON.stringify(['采用标准化表结构']),
				JSON.stringify({ enabled: false, targetLang: 'zh', scope: 'auto' }),
				JSON.stringify({
					meetingId: 'mtg-legacy-1',
					revision: 4,
					executiveSummary: { overview: 'v1 概览', decisions: ['采用标准化表结构'], actions: [] },
					entities: [{ id: 'e-1', name: 'Alice', kind: 'person', aliases: [] }],
					timelineNodes: [],
				}),
				JSON.stringify({
					overview: 'v1 终版纪要',
					decisions: ['采用标准化表结构'],
					actions: [],
					risks: [],
					chapters: [{ at: 0, label: '开场' }],
				}),
				JSON.stringify({ lastProcessedTurnSeq: 1, incrementalRunsSinceConsolidation: 1 }),
				'2026-12-01T10:00:00.000Z',
				'2026-12-01T10:07:00.000Z',
			)
		legacyDb
			.prepare('INSERT INTO transcript_turns (id, meeting_id, seq, turn_json) VALUES (?, ?, ?, ?)')
			.run(
				't-1',
				'mtg-legacy-1',
				1,
				JSON.stringify({
					id: 't-1',
					at: '00:00:10',
					track: 'remote',
					speaker: 'Alice',
					text: 'We must normalize SQLite for 1000 meetings',
					translation: '我们必须为上千场会议规范化 SQLite',
					startMs: 10_000,
					endMs: 15_000,
					final: true,
					overlap: true,
				}),
			)
		legacyDb
			.prepare('INSERT INTO transcript_turns (id, meeting_id, seq, turn_json) VALUES (?, ?, ?, ?)')
			.run(
				't-2',
				'mtg-legacy-1',
				2,
				JSON.stringify({
					id: 't-2',
					at: '00:00:20',
					track: 'mic',
					speaker: '我',
					text: 'Agree',
					startMs: 20_000,
					endMs: 22_000,
					final: false,
					refined: true,
					paralinguistics: {
						emotion: 'calm',
						emotionLabel: '平静',
						emotionConfidence: 0.9,
						conflictScore: 0,
					},
				}),
			)
		legacyDb
			.prepare('INSERT INTO transcript_turns (id, meeting_id, seq, turn_json) VALUES (?, ?, ?, ?)')
			.run('t-orphan', 'mtg-deleted', 1, '{bad-json')
		legacyDb
			.prepare('INSERT INTO annotations (id, meeting_id, seq, annotation_json) VALUES (?, ?, ?, ?)')
			.run(
				'ann-1',
				'mtg-legacy-1',
				1,
				JSON.stringify({
					id: 'ann-1',
					meetingId: 'mtg-legacy-1',
					scope: 'notes',
					targetId: 'summary',
					quote: 'v1 概览',
					note: '补充索引说明',
					status: 'applied',
					result: 'ok',
					createdAt: '00:02:00',
				}),
			)
		legacyDb
			.prepare('INSERT INTO annotations (id, meeting_id, seq, annotation_json) VALUES (?, ?, ?, ?)')
			.run('ann-orphan', 'mtg-deleted', 1, '{bad-json')
		legacyDb
			.prepare(
				'INSERT INTO plugin_runs (run_id, scope, meeting_ids_json, run_json, created_at) VALUES (?, ?, ?, ?, ?)',
			)
			.run(
				'run-legacy-1',
				'meeting',
				JSON.stringify(['mtg-legacy-1', 'mtg-deleted']),
				JSON.stringify({
					runId: 'run-legacy-1',
					pluginId: 'pptx-deck',
					commandId: 'generate-meeting-pptx',
					scope: 'meeting',
					meetingIds: ['mtg-legacy-1'],
					status: 'succeeded',
					steps: ['done'],
					currentStep: 1,
					results: [
						{
							kind: 'file',
							title: 'Deck',
							fileName: 'legacy.pptx',
							mimeType: 'application/octet-stream',
							sizeBytes: 512,
							artifactRelPath: 'artifacts/legacy.pptx',
						},
					],
					createdAt: '2026-12-01T10:10:00.000Z',
				}),
				'2026-12-01T10:10:00.000Z',
			)
		legacyDb
			.prepare(
				'INSERT INTO plugin_runs (run_id, scope, meeting_ids_json, run_json, created_at) VALUES (?, ?, ?, ?, ?)',
			)
			.run('run-legacy-bad', 'workspace', '[]', '{bad-json', '2026-12-01T10:11:00.000Z')
		legacyDb
			.prepare('INSERT INTO meetings_fts (meeting_id, title, body_text) VALUES (?, ?, ?)')
			.run('mtg-legacy-1', '历史遗留会议', 'normalize SQLite for 1000 meetings')
		legacyDb
			.prepare('INSERT INTO meetings_fts (meeting_id, title, body_text) VALUES (?, ?, ?)')
			.run('mtg-deleted', 'ghost', 'ghost')
		legacyDb.close()

		// Open via WorkspaceVault -> triggers atomic v1 -> v2 migration
		const vault = new WorkspaceVault(root)
		try {
			const detail = vault.getMeeting('mtg-legacy-1')
			assert.ok(detail)
			assert.equal(detail.title, '历史遗留会议')
			assert.equal(detail.seriesName, '架构例会')
			assert.deepEqual(detail.tagIds, ['tag-1'])
			assert.equal(detail.turns.length, 2)
			assert.equal(detail.turns[0]?.speaker, 'Alice')
			assert.equal(detail.turns[0]?.overlap, true)
			assert.equal(detail.turns[0]?.translation, '我们必须为上千场会议规范化 SQLite')
			assert.equal(detail.turns[1]?.track, 'mic')
			assert.equal(detail.turns[1]?.refined, true)
			assert.equal(detail.annotations.length, 1)
			assert.equal(detail.annotations[0]?.note, '补充索引说明')
			assert.equal(detail.pluginRuns.length, 1)
			assert.equal(detail.artifactCount, 1) // recalculated accurately from plugin_run_meetings (not stale 99)
			assert.equal(detail.workspace.entities.length, 1)
			assert.equal(detail.notes.overview, 'v1 终版纪要')
			assert.equal(detail.rosoProgress?.lastProcessedTurnSeq, 1)
			assert.equal(vault.listMeetings({ query: 'normalize' }).length, 1)
			assert.equal(vault.listMeetings({ tagId: 'tag-1' }).length, 1)
		} finally {
			vault.close()
		}

		// Verify schema version and WAL mode on disk
		const verifyDb = new DatabaseSync(dbPath)
		try {
			assert.equal(getUserVersion(verifyDb), VAULT_SCHEMA_VERSION)
			const mode = verifyDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
			assert.equal(mode.journal_mode.toLowerCase(), 'wal')
		} finally {
			verifyDb.close()
		}

		// Also verify migrating a minimal v1 DB that only has a sparse meetings table (no tags/series/turns/fts)
		const minRoot = mkdtempSync(join(tmpdir(), 'roso-vault-v1-min-'))
		tempDirs.push(minRoot)
		mkdirSync(join(minRoot, '.roso'), { recursive: true })
		const minDb = new DatabaseSync(join(minRoot, '.roso', 'roso.sqlite'))
		minDb.exec(`
			CREATE TABLE meetings (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				scene TEXT NOT NULL,
				status TEXT NOT NULL,
				mode TEXT NOT NULL,
				languages TEXT NOT NULL,
				dir_name TEXT NOT NULL,
				workspace_json TEXT,
				notes_json TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
		`)
		minDb
			.prepare(
				`INSERT INTO meetings (id, title, scene, status, mode, languages, dir_name, workspace_json, notes_json, created_at, updated_at)
				 VALUES ('m-min', '极简旧库', '周会', 'completed', 'mic', '中文', 'dir_min', NULL, NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
			)
			.run()
		minDb.close()

		const minVault = new WorkspaceVault(minRoot)
		try {
			const migrated = minVault.getMeeting('m-min')
			assert.ok(migrated)
			assert.equal(migrated.title, '极简旧库')
			assert.deepEqual(migrated.tagIds, [])
			assert.equal(migrated.turns.length, 0)
		} finally {
			minVault.close()
		}
	})

	it('handles 1,500 meetings with fast SQL pagination, filtering, FTS5 search, metrics, and tag cascade', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-scale-'))
		tempDirs.push(root)
		const vault = new WorkspaceVault(root)
		try {
			const tagA = vault.createTag({ name: '工程架构', color: 'blue' })
			const tagB = vault.createTag({ name: '产品评审', color: 'teal' })
			const ser1 = vault.createSeries('每周技术例会')
			const ser2 = vault.createSeries('季度复盘')
			vault.close()

			// Bulk-seed 1,500 meetings with heavy ~12 KB workspace documents directly in v2 schema
			const db = new DatabaseSync(join(root, '.roso', 'roso.sqlite'))
			const heavyBlock = 'x'.repeat(12_000)
			const insertMtg = db.prepare(`
				INSERT INTO meetings (
					id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
					series_id, agenda, description, duration_sec, turn_count, artifact_count,
					snippet, overview, decisions_json, translation_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			const insertDoc = db.prepare(`
				INSERT INTO meeting_documents (meeting_id, workspace_json, notes_json, roso_progress_json, updated_at)
				VALUES (?, ?, ?, '{}', ?)
			`)
			const insertMt = db.prepare('INSERT INTO meeting_tags (meeting_id, tag_id) VALUES (?, ?)')
			const insertFts = db.prepare(
				'INSERT INTO meetings_fts (meeting_id, title, body_text) VALUES (?, ?, ?)',
			)

			db.exec('BEGIN IMMEDIATE')
			const baseTime = Date.parse('2026-01-01T00:00:00.000Z')
			for (let i = 0; i < 1500; i++) {
				const id = `mtg-scale-${String(i).padStart(4, '0')}`
				const iso = new Date(baseTime + i * 60_000).toISOString()
				const scene = i % 3 === 0 ? '周会' : i % 3 === 1 ? '技术评审' : '1:1'
				const status = i === 1499 ? 'live' : 'completed'
				const seriesId = i % 2 === 0 ? ser1.id : ser2.id
				const needle = i === 777 ? 'QuantumNeedleToken' : 'standard discussion'
				insertMtg.run(
					id,
					`规模压测会议 #${i}`,
					scene,
					status,
					'dual',
					'中文',
					`dir_${i}`,
					seriesId,
					'agenda',
					'',
					300,
					10,
					i % 10 === 0 ? 1 : 0,
					needle,
					needle,
					JSON.stringify(['Decision A', 'Decision B']),
					'{"enabled":false,"targetLang":"zh","scope":"auto"}',
					iso,
					iso,
				)
				insertDoc.run(
					id,
					JSON.stringify({
						meetingId: id,
						revision: 1,
						executiveSummary: { overview: heavyBlock, decisions: [], actions: [] },
						entities: [],
						timelineNodes: [],
					}),
					'{"overview":"","decisions":[],"actions":[],"risks":[],"chapters":[]}',
					iso,
				)
				if (i % 4 === 0) insertMt.run(id, tagA.id)
				if (i % 5 === 0) insertMt.run(id, tagB.id)
				insertFts.run(id, `规模压测会议 #${i}`, needle)
			}
			db.exec('COMMIT')
			db.close()

			const reopened = new WorkspaceVault(root)
			try {
				const t0 = performance.now()
				const page1 = reopened.listMeetingsPage({ limit: 50, offset: 0 })
				const pageMs = performance.now() - t0
				assert.equal(page1.total, 1500)
				assert.equal(page1.meetings.length, 50)
				assert.equal(page1.hasMore, true)
				assert.equal(page1.meetings[0]?.id, 'mtg-scale-1499')
				assert.ok(pageMs < 250, `Expected paginated list < 250ms, got ${pageMs.toFixed(1)}ms`)

				const tagFiltered = reopened.listMeetingsPage({ tagId: tagA.id, limit: 25, offset: 0 })
				assert.equal(tagFiltered.total, 375)
				assert.equal(tagFiltered.meetings.length, 25)
				assert.ok(tagFiltered.meetings.every((m) => m.tagIds.includes(tagA.id)))

				const seriesFiltered = reopened.listMeetingsPage({
					seriesId: ser1.id,
					scene: '周会',
					status: 'completed',
					limit: 20,
				})
				assert.ok(seriesFiltered.total > 200)
				assert.ok(
					seriesFiltered.meetings.every(
						(m) => m.seriesId === ser1.id && m.scene === '周会' && m.status === 'completed',
					),
				)

				const searchRes = reopened.listMeetingsPage({ query: 'QuantumNeedleToken', limit: 10 })
				assert.equal(searchRes.total, 1)
				assert.equal(searchRes.meetings[0]?.id, 'mtg-scale-0777')

				// Broad FTS query (>500 matches) + pagination offset + no-hit LIKE fallback
				const broadRes = reopened.listMeetingsPage({
					query: 'standard discussion',
					limit: 50,
					offset: 50,
				})
				assert.equal(broadRes.total, 1499)
				assert.equal(broadRes.meetings.length, 50)
				assert.equal(broadRes.hasMore, true)

				const noHitRes = reopened.listMeetingsPage({ query: 'DefinitelyNoMatchXYZ', limit: 10 })
				assert.equal(noHitRes.total, 0)
				assert.equal(noHitRes.hasMore, false)

				const tMetrics = performance.now()
				const metrics = reopened.vaultMetrics()
				const metricsMs = performance.now() - tMetrics
				assert.equal(metrics.totalMeetings, 1500)
				assert.equal(metrics.liveCount, 1)
				assert.equal(metrics.completedCount, 1499)
				assert.equal(metrics.totalDurationSec, 1500 * 300)
				assert.equal(metrics.totalTurns, 1500 * 10)
				assert.equal(metrics.totalDecisions, 1500 * 2)
				assert.equal(metrics.totalArtifacts, 150)
				assert.equal(metrics.seriesCount, 2)
				assert.equal(metrics.sceneBreakdown.length, 3)
				assert.ok(metricsMs < 150, `Expected SQL metrics < 150ms, got ${metricsMs.toFixed(1)}ms`)

				// Validation & edge cases: partial reorder, >400 meeting tag chunking, failed workspace plugin run, meta clear
				const allScale = reopened.listMeetings({ limit: 500 })
				assert.equal(allScale.length, 500)
				const lastPage = reopened.listMeetingsPage({ limit: 500, offset: 1200 })
				assert.equal(lastPage.meetings.length, 300)
				assert.equal(lastPage.hasMore, false)

				reopened.reorderTags([tagB.id, tagB.id])
				const createdWithMeta = reopened.createMeeting({
					title: '带系列和标签新建',
					seriesId: ser1.id,
					tagIds: [tagB.id],
				})
				assert.equal(createdWithMeta.seriesId, ser1.id)
				assert.deepEqual(createdWithMeta.tagIds, [tagB.id])
				const cleared = reopened.updateMeetingMeta(createdWithMeta.id, {
					seriesId: null,
					tagIds: [],
				})
				assert.equal(cleared?.seriesId, undefined)
				assert.deepEqual(cleared?.tagIds, [])

				reopened.savePluginRun({
					runId: 'run-ws-fail',
					pluginId: 'weekly-report',
					commandId: 'digest',
					scope: 'workspace',
					meetingIds: [createdWithMeta.id, 'missing-id'],
					status: 'failed',
					steps: ['failed'],
					currentStep: 0,
					results: [],
					createdAt: new Date().toISOString(),
				})
				assert.equal(reopened.listPluginRuns(5).length, 1)

				assert.throws(() => reopened.createTag({ name: '   ' }), /cannot be empty/)
				assert.throws(() => reopened.createSeries('   '), /cannot be empty/)
				reopened.upsertAnnotation({
					id: 'ann-missing',
					meetingId: 'mtg-does-not-exist',
					scope: 'workspace',
					targetId: 'summary',
					quote: '',
					note: 'noop',
					status: 'pending',
					createdAt: '00:00:00',
				})

				// Cascade tag delete across 375 meetings in one SQL statement
				const tDel = performance.now()
				assert.equal(reopened.deleteTag(tagA.id), true)
				const delMs = performance.now() - tDel
				assert.equal(reopened.listMeetingsPage({ tagId: tagA.id }).total, 0)
				assert.ok(delMs < 150, `Expected cascade deleteTag < 150ms, got ${delMs.toFixed(1)}ms`)
			} finally {
				reopened.close()
			}
		} finally {
			// Ensure cleanup even if reopened failed
		}
	})

	it('searches across all meeting metadata and content (CJK & English) with source badges and turn jump info', () => {
		assert.equal(extractSearchExcerpt('', 'abc'), '')
		assert.equal(extractSearchExcerpt('short text', ''), 'short text')
		assert.equal(extractSearchExcerpt('short text', 'missing'), 'short text')
		assert.match(extractSearchExcerpt('z'.repeat(120), 'missing', 30), /…$/)
		const longExcerpt = extractSearchExcerpt(
			`${'a'.repeat(80)}TargetKeyword${'b'.repeat(80)}`,
			'TargetKeyword',
			40,
		)
		assert.match(longExcerpt, /^….*TargetKeyword.*…$/)

		const root = mkdtempSync(join(tmpdir(), 'roso-vault-search-'))
		tempDirs.push(root)
		const vault = new WorkspaceVault(root)
		try {
			const tag = vault.createTag({ name: '云原生部署', color: 'violet' })
			const series = vault.createSeries('架构演进双周会')
			const mtg = vault.createMeeting({
				title: '边缘网关方案同步',
				scene: '技术评审',
				seriesId: series.id,
				tagIds: [tag.id],
				agenda: '评审零停机灰度发布策略',
			})
			vault.updateMeetingMeta(mtg.id, { description: '聚焦边缘节点热更新链路' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-search-1',
				at: '00:03:15',
				track: 'remote',
				speaker: '林工',
				text: '我们建议把熔断阈值调到两百毫秒以内避免雪崩效应',
				translation: 'Keep circuit breaker threshold under 200ms',
				startMs: 195_000,
				endMs: 202_000,
				final: true,
			})
			vault.saveWorkspace(mtg.id, {
				meetingId: mtg.id,
				revision: 2,
				executiveSummary: {
					overview: '网关热更新链路已确认',
					decisions: ['引入金丝雀流量镜像'],
					actions: [{ id: 'a-1', text: '补齐压测脚本', owner: '林工', done: false }],
				},
				entities: [{ id: 'e-1', name: 'EnvoyProxy', kind: 'term', aliases: ['边车代理'] }],
				timelineNodes: [
					{
						id: 'n-1',
						time: '00:03',
						title: '熔断策略讨论',
						blocks: [
							{
								id: 'b-1',
								type: 'markdown',
								content: '支持动态下发限流规则',
								anchors: [],
								revision: 1,
							},
							{
								id: 'b-2',
								type: 'list',
								style: 'bullet',
								items: [{ text: '优先灰度华东集群' }],
								anchors: [],
								revision: 1,
							},
							{
								id: 'b-3',
								type: 'diagram',
								caption: '流量切换拓扑',
								code: '',
								steps: ['入口网关', '金丝雀池'],
								anchors: [],
								revision: 1,
							},
							{
								id: 'b-4',
								type: 'wireframe',
								title: '监控大盘草图',
								layout: {},
								anchors: [],
								revision: 1,
							},
						],
					},
				],
			})
			vault.saveNotes(mtg.id, {
				overview: '终版纪要：采用渐进式发布',
				decisions: ['引入金丝雀流量镜像'],
				actions: [{ id: 'a-1', text: '补齐压测脚本', owner: '林工', done: false }],
				risks: ['旧版本回滚兼容窗口'],
				chapters: [{ at: 195, label: '熔断阈值确认' }],
			})
			vault.upsertAnnotation({
				id: 'ann-s1',
				meetingId: mtg.id,
				scope: 'notes',
				targetId: 'summary',
				quote: '渐进式发布',
				note: '需补充回滚演练清单',
				status: 'applied',
				createdAt: '00:04:00',
			})

			assert.deepEqual(vault.searchVault('   '), [])

			// 1. Title & series & tag & meta matches
			const titleHits = vault.searchVault('边缘网关', { scope: 'meta' })
			assert.equal(titleHits.length, 1)
			assert.ok(titleHits[0]?.matchedSources.includes('title'))

			const tagHits = vault.searchVault('云原生', { scope: 'meta' })
			assert.equal(tagHits.length, 1)
			assert.ok(tagHits[0]?.matchedSources.includes('tag'))

			const seriesHits = vault.searchVault('架构演进', { scope: 'meta' })
			assert.equal(seriesHits.length, 1)
			assert.ok(seriesHits[0]?.matchedSources.includes('series'))

			const agendaHits = vault.searchVault('灰度发布', { scope: 'meta' })
			assert.equal(agendaHits.length, 1)
			assert.ok(agendaHits[0]?.matchedSources.includes('meta'))

			// Match by description, overview, decision, scene, speaker, and annotation quote
			assert.ok(
				vault.searchVault('热更新链路', { scope: 'meta' })[0]?.matchedSources.includes('meta'),
			)
			assert.ok(
				vault.searchVault('渐进式发布', { scope: 'meta' })[0]?.matchedSources.includes('meta'),
			)
			assert.ok(
				vault.searchVault('金丝雀流量镜像', { scope: 'meta' })[0]?.matchedSources.includes('meta'),
			)
			assert.ok(
				vault.searchVault('技术评审', { scope: 'meta' })[0]?.matchedSources.includes('meta'),
			)
			assert.ok(
				vault.searchVault('林工', { scope: 'content' })[0]?.matchedSources.includes('transcript'),
			)
			assert.ok(
				vault
					.searchVault('渐进式发布', { scope: 'content' })[0]
					?.matchedSources.includes('annotation'),
			)

			// Score ranking & recency tie-breaker across multiple meetings
			const mtg2 = vault.createMeeting({
				title: '熔断压测复盘',
				scene: '周会',
				agenda: '复盘服务熔断阈值',
			})
			const ranked = vault.searchVault('熔断')
			assert.equal(ranked.length, 2)
			assert.equal(ranked[0]?.meeting.id, mtg2.id) // title match outranks content-only match

			const mtg3 = vault.createMeeting({
				title: '另一场边缘网关同步',
				scene: '技术评审',
			})
			const tied = vault.searchVault('边缘网关', { scope: 'meta' })
			assert.equal(tied.length, 2)
			assert.equal(tied[0]?.meeting.id, mtg3.id) // same score -> newer meeting first

			// 2. CJK transcript substring match + translation match + speaker match
			const cjkTranscriptHits = vault.searchVault('雪崩效应')
			assert.equal(cjkTranscriptHits.length, 1)
			assert.ok(cjkTranscriptHits[0]?.matchedSources.includes('transcript'))
			assert.equal(cjkTranscriptHits[0]?.matchedTurn?.id, 't-search-1')
			assert.equal(cjkTranscriptHits[0]?.matchedTurn?.at, '00:03:15')
			assert.equal(cjkTranscriptHits[0]?.matchedTurn?.speaker, '林工')
			assert.match(cjkTranscriptHits[0]?.excerpt ?? '', /雪崩效应/)

			// listMeetings({ query }) also finds CJK transcript substrings
			assert.equal(vault.listMeetings({ query: '雪崩效应' }).length, 1)

			// Meta-only scope must exclude transcript-only keywords
			assert.equal(vault.searchVault('雪崩效应', { scope: 'meta' }).length, 0)

			// English translation match
			const enHits = vault.searchVault('circuit breaker', { scope: 'content' })
			assert.equal(enHits.length, 1)
			assert.ok(enHits[0]?.matchedSources.includes('transcript'))

			// 3. Notes, Workspace blocks/entities, and Annotation content matches
			const notesHits = vault.searchVault('回滚兼容窗口', { scope: 'content' })
			assert.equal(notesHits.length, 1)
			assert.ok(notesHits[0]?.matchedSources.includes('notes'))
			assert.doesNotMatch(notesHits[0]?.excerpt ?? '', /[{}]/)

			const wsHits = vault.searchVault('华东集群', { scope: 'content' })
			assert.equal(wsHits.length, 1)
			assert.ok(wsHits[0]?.matchedSources.includes('workspace'))

			const entityHits = vault.searchVault('边车代理', { scope: 'content' })
			assert.equal(entityHits.length, 1)
			assert.ok(entityHits[0]?.matchedSources.includes('workspace'))

			const annHits = vault.searchVault('回滚演练清单', { scope: 'content' })
			assert.equal(annHits.length, 1)
			assert.ok(annHits[0]?.matchedSources.includes('annotation'))
		} finally {
			vault.close()
		}
	})

	it('persists, searches, truncates, exports, and applies remote sync for Vault AI threads (schema v6)', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-ai-crud-'))
		tempDirs.push(root)
		const vault = new WorkspaceVault(root)
		try {
			const created = vault.createVaultAiThread({
				title: '架构决策追踪',
				mode: 'compare',
				reasoningEffort: 'high',
				scope: { range: '30d', scene: '技术评审', tagIds: ['tag-a'], meetingIds: ['mtg-1'] },
			})
			assert.equal(created.title, '架构决策追踪')
			assert.equal(created.mode, 'compare')
			assert.equal(created.reasoningEffort, 'high')
			assert.equal(created.syncStatus, 'pending')

			const uMsg = vault.appendVaultAiMessage(created.id, {
				role: 'user',
				content: '对比 SQLite 和 Postgres 方案',
				mode: 'compare',
				scopeMeetingCount: 2,
			})
			const aMsg = vault.appendVaultAiMessage(created.id, {
				role: 'assistant',
				content: 'SQLite 本地优先零运维，已达成一致。',
				mode: 'compare',
				citations: [
					{
						meetingId: 'mtg-1',
						title: '存储评审',
						scene: '技术评审',
						createdAt: '2026-12-15T10:00:00Z',
						turnAt: '05:10',
						turnStartSec: 310,
					},
				],
				toolTrace: [{ name: 'search_meetings', summary: '检索命中 1 场' }],
				scopeMeetingCount: 2,
				model: 'workflow',
				reasoningEffort: 'high',
				latencyMs: 920,
				inputTokens: 400,
				outputTokens: 180,
			})
			assert.equal(uMsg.seq, 1)
			assert.equal(aMsg.seq, 2)

			const fetched = vault.getVaultAiThread(created.id)
			assert.ok(fetched)
			assert.equal(fetched.messageCount, 2)
			assert.equal(fetched.messages.length, 2)
			assert.equal(fetched.messages[1]?.citations[0]?.turnStartSec, 310)
			assert.equal(fetched.messages[1]?.toolTrace.length, 1)

			// Search by message content
			assert.equal(vault.listVaultAiThreads({ query: '零运维' }).length, 1)
			assert.equal(vault.listVaultAiThreads({ query: 'nonexistent-xyz' }).length, 0)

			// Pin & update
			const pinned = vault.updateVaultAiThread(created.id, { pinned: true, title: '置顶架构追踪' })
			assert.equal(pinned?.pinned, true)
			assert.equal(pinned?.title, '置顶架构追踪')
			assert.equal(vault.updateVaultAiThread('missing-id', { pinned: true }), null)

			// Truncate from assistant seq (for regenerate)
			const truncated = vault.truncateVaultAiMessagesFrom(created.id, 2)
			assert.equal(truncated?.messageCount, 1)
			assert.equal(truncated?.lastMessageRole, 'user')
			assert.equal(vault.truncateVaultAiMessagesFrom('missing-id', 1), null)

			// Export & apply remote bundle
			const bundle = vault.exportVaultAiThreadBundle(created.id)
			assert.ok(bundle)
			assert.equal(vault.exportVaultAiThreadBundle('missing-id'), null)
			const applied = vault.applyRemoteVaultAiThread(bundle, 3, 'b'.repeat(64))
			assert.equal(applied.syncStatus, 'synced')
			assert.equal(applied.syncVersion, 3)

			// Inventory count reflects active threads
			assert.equal(vault.listLocalSyncInventory().counts.vaultAiThreads, 1)

			// Delete & remote delete
			assert.equal(vault.deleteVaultAiThread(created.id), true)
			assert.equal(vault.deleteVaultAiThread(created.id), false)
			assert.equal(vault.getVaultAiThread(created.id), null)
			assert.equal(
				vault.applyRemoteDeleteVaultAiThread(created.id, 4, new Date().toISOString()),
				false,
			)
		} finally {
			vault.close()
		}
	})

	it('migrates v6 to v7 trigram FTS5 indexes, enforces indexed query plans, and serves batch Vault AI lookups', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-v6-v7-'))
		tempDirs.push(root)
		mkdirSync(join(root, '.roso'), { recursive: true })
		const dbPath = join(root, '.roso', 'roso.sqlite')

		// Seed a v6 database with legacy unicode61 meetings_fts, old idx_sync_entities_dirty, and no vault_ai_fts
		const v6Vault = new WorkspaceVault(root)
		const tagArch = v6Vault.createTag({ name: '云原生架构', color: 'blue' })
		const seriesWeekly = v6Vault.createSeries('每周研发例会')
		const mtg = v6Vault.createMeeting({
			title: 'Anthropic Messages API 回顾',
			scene: '技术评审',
			seriesId: seriesWeekly.id,
			tagIds: [tagArch.id],
			agenda: '评估流式工具调用延迟',
		})
		v6Vault.appendOrUpdateTurn(mtg.id, {
			id: 't-v6-1',
			at: '00:12',
			track: 'remote',
			speaker: '嘉宾A',
			text: '我们观测到流式缓存命中率提升了三倍。',
			translation: 'Observed a 3x boost in streaming cache hit rate.',
			startMs: 12_000,
			endMs: 18_000,
			final: true,
		})
		v6Vault.saveNotes(mtg.id, {
			overview: '确认采用流式缓存架构。',
			decisions: ['全量接入 Trigram 检索索引'],
			actions: [{ id: 'a1', text: '补齐查询计划验证', owner: 'Alice', done: false }],
			risks: ['旧库升级需原子化事务'],
			chapters: [],
		})
		const thread = v6Vault.createVaultAiThread({ title: '检索性能专项复盘' })
		v6Vault.appendVaultAiMessage(thread.id, {
			role: 'user',
			content: '汇总流式缓存相关的架构决策',
		})
		v6Vault.appendVaultAiMessage(thread.id, {
			role: 'assistant',
			content: '已决定全量接入 Trigram 索引以加速中文子串检索。',
		})
		v6Vault.close()

		// Downgrade on-disk schema to v6 layout (unicode61 meetings_fts, legacy dirty index, no vault_ai_fts)
		const rawDb = new DatabaseSync(dbPath)
		rawDb.exec(`
			DROP TABLE IF EXISTS meetings_fts;
			CREATE VIRTUAL TABLE meetings_fts USING fts5(meeting_id UNINDEXED, title, body_text);
			DROP TABLE IF EXISTS vault_ai_fts;
			DROP INDEX IF EXISTS idx_sync_entities_dirty_pending;
			CREATE INDEX idx_sync_entities_dirty ON sync_entities (dirty, entity_type);
			PRAGMA user_version = 6;
		`)
		rawDb.close()

		// Reopen via WorkspaceVault -> triggers atomic v6 -> v7 upgrade and backfills both trigram FTS tables
		const vault = new WorkspaceVault(root)
		try {
			// CJK & case-insensitive English substring queries work immediately after migration
			assert.equal(vault.listMeetings({ query: '缓存命中率' }).length, 1)
			assert.equal(vault.listMeetings({ query: 'messages api' }).length, 1)
			assert.equal(vault.listMeetings({ query: 'Trigram' }).length, 1)
			assert.equal(vault.searchVault('缓存命中率', { scope: 'content' }).length, 1)
			assert.equal(vault.listVaultAiThreads({ query: '中文子串' }).length, 1)
			// Short (<3 chars) queries use LIKE fallback cleanly
			assert.equal(vault.listMeetings({ query: '回顾' }).length, 1)
			assert.equal(vault.listVaultAiThreads({ query: '专项' }).length, 1)

			// Tag rename & delete reflect immediately in query search without stale FTS entries
			vault.updateTag(tagArch.id, { name: '边缘计算平台' })
			assert.equal(vault.listMeetings({ query: '边缘计算平台' }).length, 1)
			assert.equal(vault.listMeetings({ query: '云原生架构' }).length, 0)
			assert.equal(vault.searchVault('边缘计算平台', { scope: 'meta' }).length, 1)
			assert.equal(vault.deleteTag(tagArch.id), true)
			assert.equal(vault.listMeetings({ query: '边缘计算平台' }).length, 0)

			// Batch helpers used by Vault AI avoid N+1 hydration
			const docsMap = vault.getMeetingDocumentsByIds([mtg.id])
			assert.equal(docsMap.get(mtg.id)?.notes.decisions[0], '全量接入 Trigram 检索索引')
			assert.equal(vault.getMeetingDocumentsByIds([]).size, 0)

			const turnHits = vault.searchTranscriptTurns({
				query: '缓存命中率',
				meetingIds: [mtg.id],
				limit: 5,
			})
			assert.equal(turnHits.length, 1)
			assert.equal(turnHits[0]?.turn.id, 't-v6-1')
			// Short query (<3 chars) transcript search fallback + empty miss
			assert.equal(
				vault.searchTranscriptTurns({ query: '三倍', meetingIds: [mtg.id], limit: 5 }).length,
				1,
			)
			assert.equal(
				vault.searchTranscriptTurns({ query: 'DefinitelyAbsentPhrase', meetingIds: [mtg.id] })
					.length,
				0,
			)
			assert.equal(vault.searchTranscriptTurns({ query: '', meetingIds: [mtg.id] }).length, 0)

			// Rebuild also refreshes vault_ai_fts
			vault.rebuildIndexFromFiles()
			assert.equal(vault.listVaultAiThreads({ query: '中文子串' }).length, 1)
		} finally {
			vault.close()
		}

		// Inspect schema DDL and EXPLAIN QUERY PLAN directly on disk
		const checkDb = new DatabaseSync(dbPath)
		try {
			assert.equal(getUserVersion(checkDb), VAULT_SCHEMA_VERSION)
			const ftsSql = checkDb
				.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'meetings_fts'")
				.get() as { sql: string }
			assert.match(ftsSql.sql, /tokenize='trigram'/i)
			const vaiFtsSql = checkDb
				.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vault_ai_fts'")
				.get() as { sql: string }
			assert.match(vaiFtsSql.sql, /tokenize='trigram'/i)
			const oldIdx = checkDb
				.prepare(
					"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sync_entities_dirty'",
				)
				.get()
			assert.equal(oldIdx, undefined)

			const plan = (sql: string, ...args: (string | number)[]) =>
				(checkDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
					.map((r) => r.detail)
					.join(' | ')

			assert.match(
				plan('SELECT COUNT(*) FROM sync_entities WHERE dirty = 1'),
				/idx_sync_entities_dirty_pending/,
			)
			assert.match(
				plan('SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?', '"缓存命中率"'),
				/meetings_fts VIRTUAL TABLE/,
			)
			assert.match(
				plan('SELECT thread_id FROM vault_ai_fts WHERE vault_ai_fts MATCH ?', '"中文子串"'),
				/vault_ai_fts VIRTUAL TABLE/,
			)
			assert.match(plan('DELETE FROM meetings_fts WHERE rowid = ?', 1), /VIRTUAL TABLE INDEX 0:=/)
		} finally {
			checkDb.close()
		}
	})
})
