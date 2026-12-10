import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import { WorkspaceVault } from './vault.ts'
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
})
