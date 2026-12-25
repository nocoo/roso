import assert from 'node:assert/strict'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import {
	MAX_METADATA_BYTES,
	OpenPlatformConflictError,
	OpenPlatformNotFoundError,
	OpenPlatformPayloadTooLargeError,
	OpenPlatformValidationError,
} from '../shared/contextSections.ts'
import { composeTimeline } from './timeline.ts'
import { extractSearchExcerpt, normalizeIncomingBundleToV3, WorkspaceVault } from './vault.ts'
import { getUserVersion, initializeVaultDatabase, VAULT_SCHEMA_VERSION } from './vaultSchema.ts'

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
			assert.match(wsMd, /终版总览/)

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

	it('upgrades v7 database to Schema v8 cleanly and runs open-platform upsert/context/actions/projection flows', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-v8-'))
		tempDirs.push(root)

		// 1. Seed a genuine v7 DB lacking v8 columns & partial indexes
		const legacyDbPath = join(root, 'v7-legacy.sqlite')
		const v7Db = new DatabaseSync(legacyDbPath)
		v7Db.exec(`
			CREATE TABLE meeting_series (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at TEXT NOT NULL);
			CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, color TEXT NOT NULL, sort_order INTEGER NOT NULL, created_at TEXT NOT NULL);
			CREATE TABLE meetings (
				id TEXT PRIMARY KEY, title TEXT NOT NULL, scene TEXT NOT NULL, status TEXT NOT NULL,
				mode TEXT NOT NULL, languages TEXT NOT NULL, dir_name TEXT NOT NULL UNIQUE,
				parent_meeting_id TEXT, series_id TEXT, agenda TEXT NOT NULL DEFAULT '',
				description TEXT NOT NULL DEFAULT '', duration_sec INTEGER NOT NULL DEFAULT 0,
				turn_count INTEGER NOT NULL DEFAULT 0, artifact_count INTEGER NOT NULL DEFAULT 0,
				snippet TEXT NOT NULL DEFAULT '', overview TEXT NOT NULL DEFAULT '',
				decisions_json TEXT NOT NULL DEFAULT '[]', translation_json TEXT NOT NULL,
				source_device_id TEXT NOT NULL DEFAULT '', source_device_name TEXT NOT NULL DEFAULT '',
				created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			);
			CREATE TABLE meeting_documents (
				meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
				workspace_json TEXT NOT NULL, notes_json TEXT NOT NULL,
				roso_progress_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
			);
			CREATE TABLE meeting_tags (meeting_id TEXT NOT NULL, tag_id TEXT NOT NULL, PRIMARY KEY (meeting_id, tag_id));
			CREATE TABLE transcript_turns (meeting_id TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, track TEXT NOT NULL, speaker TEXT NOT NULL, at_clock TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, text TEXT NOT NULL, translation TEXT, is_final INTEGER NOT NULL, refined INTEGER NOT NULL, overlap INTEGER NOT NULL, paralinguistics_json TEXT, PRIMARY KEY (meeting_id, id));
			CREATE TABLE annotations (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, seq INTEGER NOT NULL, scope TEXT NOT NULL, target_id TEXT NOT NULL, quote TEXT NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL);
			CREATE TABLE plugin_runs (run_id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, command_id TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, file_count INTEGER NOT NULL, run_json TEXT NOT NULL, created_at TEXT NOT NULL);
			CREATE TABLE plugin_run_meetings (run_id TEXT NOT NULL, meeting_id TEXT NOT NULL, PRIMARY KEY (run_id, meeting_id));
			CREATE VIRTUAL TABLE meetings_fts USING fts5(meeting_id UNINDEXED, title, body_text, tokenize='trigram');
			CREATE TABLE vault_ai_threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL, reasoning_effort TEXT NOT NULL, scope_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
			CREATE TABLE vault_ai_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, citations_json TEXT NOT NULL DEFAULT '[]', tool_trace_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
			CREATE VIRTUAL TABLE vault_ai_fts USING fts5(thread_id UNINDEXED, title, content_text, tokenize='trigram');
			INSERT INTO meetings (id, title, scene, status, mode, languages, dir_name, translation_json, created_at, updated_at)
			VALUES ('mtg-old', 'Legacy Meeting', '周会', 'completed', 'dual', '中文', 'legacy_dir', '{"enabled":false,"targetLang":"zh","scope":"auto"}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
			PRAGMA user_version = 7;
		`)
		initializeVaultDatabase(v7Db)
		assert.equal(getUserVersion(v7Db), VAULT_SCHEMA_VERSION)
		const v8Cols = new Set(
			(v7Db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>).map(
				(c) => c.name,
			),
		)
		for (const col of [
			'scheduled_start_at',
			'scheduled_end_at',
			'external_key',
			'attendees_json',
			'metadata_json',
		]) {
			assert.equal(v8Cols.has(col), true, `Missing v8 column ${col}`)
		}
		const rowOld = v7Db
			.prepare('SELECT external_key, attendees_json, metadata_json FROM meetings WHERE id = ?')
			.get('mtg-old') as Record<string, unknown>
		assert.equal(rowOld.external_key, null)
		assert.equal(rowOld.attendees_json, '[]')
		assert.equal(rowOld.metadata_json, '{}')
		v7Db.close()

		// 2. Open real Vault for v8 open-platform flows
		const vault = new WorkspaceVault(join(root, 'vault'))
		try {
			const tag = vault.createTag({ name: 'Platform', color: 'teal' })

			// Upsert create
			const u1 = vault.upsertMeetingByExternalKey({
				externalKey: '  cal:sync-101  ',
				title: 'Architecture Review',
				scene: '技术评审',
				scheduledStartAt: '2026-12-18T10:00:00+08:00',
				scheduledEndAt: '2026-12-18T11:00:00+08:00',
				seriesName: 'Weekly Arch',
				tagIds: [tag.id],
				agenda: '1. Review Schema v8',
				attendees: [
					{
						name: 'Alice Zhang',
						title: 'Lead',
						background: 'Core architecture',
						email: 'alice@example.com',
					},
				],
				attendance: 'tentative',
				metadata: { joinUrl: 'https://meet.example.com/101', source: 'gcal' },
			})
			assert.equal(u1.created, true)
			assert.equal(u1.changed, true)
			assert.equal(u1.meeting.externalKey, 'cal:sync-101')
			assert.equal(u1.meeting.scheduledStartAt, '2026-12-18T02:00:00.000Z')
			assert.equal(u1.meeting.seriesName, 'Weekly Arch')
			assert.equal(u1.meeting.attendance, 'tentative')
			assert.ok(u1.meeting.seriesColor)

			// Series CRUD: create, update color/description/name, conflict check, delete
			const ser2 = vault.createSeries({
				name: 'Design Crit',
				color: 'rose',
				description: 'Weekly UI reviews',
			})
			assert.equal(ser2.color, 'rose')
			assert.equal(ser2.description, 'Weekly UI reviews')
			const ser2Updated = vault.updateSeries(ser2.id, {
				name: 'Design Critiques',
				color: 'teal',
				description: 'Updated UI reviews',
			})
			assert.equal(ser2Updated?.name, 'Design Critiques')
			assert.equal(ser2Updated?.color, 'teal')
			assert.throws(
				() => vault.updateSeries(ser2.id, { name: 'weekly arch' }),
				OpenPlatformConflictError,
			)
			assert.equal(vault.deleteSeries(ser2.id), true)
			assert.equal(vault.deleteSeries('ser-missing'), false)

			// Canonical no-op upsert does not bump updatedAt
			await new Promise((r) => setTimeout(r, 10))
			const uNoop = vault.upsertMeetingByExternalKey({
				externalKey: 'cal:sync-101',
				title: 'Architecture Review',
				scheduledStartAt: '2026-12-18T02:00:00.000Z',
				scheduledEndAt: '2026-12-18T03:00:00.000Z',
				attendance: 'tentative',
				attendees: [
					{
						name: 'Alice Zhang',
						title: 'Lead',
						background: 'Core architecture',
						email: 'alice@example.com',
					},
				],
				metadata: { source: 'gcal', joinUrl: 'https://meet.example.com/101' },
			})
			assert.equal(uNoop.created, false)
			assert.equal(uNoop.changed, false)
			assert.equal(uNoop.meeting.updatedAt, u1.meeting.updatedAt)

			// Duplicate createMeeting with same externalKey rejects 409
			assert.throws(
				() => vault.createMeeting({ title: 'Dup', externalKey: 'cal:sync-101' }),
				OpenPlatformConflictError,
			)

			// Context sections inject + preserve across meta/annotation rewrites + index in FTS
			const p1 = vault.updateMeetingOpenMeta('cal:sync-101', {
				context: {
					mode: 'upsert_section',
					sectionId: 'prep-brief',
					title: '会前背景',
					content: '上一季度遗留项: QuarkTokenMigration',
				},
			})
			assert.equal(p1.changed, true)
			assert.equal(p1.contextSectionsCount, 1)
			assert.equal(vault.searchVault('QuarkTokenMigration').length, 1)
			assert.equal(vault.searchVault('Alice Zhang').length, 1)

			// Metadata update rewrites context.md while keeping external section intact
			vault.updateMeetingMeta(u1.meeting.id, { title: 'Architecture Review v2' })
			const ctxAfterRename = readFileSync(
				join(root, 'vault', 'meetings', u1.meeting.dirName, 'context.md'),
				'utf8',
			)
			assert.match(ctxAfterRename, /Architecture Review v2/)
			assert.match(ctxAfterRename, /QuarkTokenMigration/)

			// SQLite meeting_docs is authoritative for context projection; direct disk edits are overwritten cleanly
			const ctxPath = join(root, 'vault', 'meetings', u1.meeting.dirName, 'context.md')
			writeFileSync(
				ctxPath,
				`${ctxAfterRename}\n<!-- roso:external-sections -->\n<!-- roso:section id="broken" -->\nunclosed`,
				'utf8',
			)
			vault.updateMeetingMeta(u1.meeting.id, { description: 'Projected from SQLite docs' })
			assert.match(readFileSync(ctxPath, 'utf8'), /QuarkTokenMigration/)

			// Active capture skips only `mode`, allowing stage-free metadata/title/agenda updates
			const liveUpsert = vault.upsertMeetingByExternalKey(
				{
					externalKey: 'cal:sync-101',
					title: 'Architecture Review v2',
					mode: 'mic',
					metadata: { archivedAt: '2026-12-18T12:00:00Z', source: null as unknown as string },
				},
				{ isRecordingActive: true },
			)
			assert.equal(liveUpsert.changed, true)
			assert.deepEqual(liveUpsert.skippedFields, ['mode'])
			assert.equal(liveUpsert.meeting.title, 'Architecture Review v2')
			assert.equal(liveUpsert.meeting.metadata?.archivedAt, '2026-12-18T12:00:00Z')
			assert.equal(liveUpsert.meeting.metadata?.source, undefined)

			// Atomic glossary append
			const gRes1 = vault.addGlossaryTerms(['Rosō', 'OAuth2', 'WebSocket'])
			assert.deepEqual(gRes1.added, ['OAuth2', 'WebSocket'])
			const gRes2 = vault.addGlossaryTerms(['OAuth2'])
			assert.deepEqual(gRes2.added, [])
			assert.throws(() => vault.addGlossaryTerms(['']), OpenPlatformValidationError)

			// Cursor pagination + updatedSince + externalKey + scheduledFrom/To filters
			vault.upsertMeetingByExternalKey({
				externalKey: 'cal:sync-102',
				title: 'Design Sync',
				scheduledStartAt: '2026-12-18T04:00:00.000Z',
			})
			const page1 = vault.listMeetingsPage({
				updatedSince: '2026-01-01T00:00:00Z',
				limit: 1,
			})
			assert.equal(page1.meetings.length, 1)
			assert.equal(page1.hasMore, true)
			assert.ok(page1.nextCursor)
			const page2 = vault.listMeetingsPage({
				updatedSince: '2026-01-01T00:00:00Z',
				cursor: page1.nextCursor,
				limit: 1,
			})
			assert.equal(page2.meetings.length, 1)
			assert.notEqual(page2.meetings[0]?.id, page1.meetings[0]?.id)
			assert.equal(vault.listMeetings({ externalKey: 'cal:sync-102' }).length, 1)
			assert.equal(
				vault.listMeetings({
					scheduledFrom: '2026-12-18T00:00:00Z',
					scheduledTo: '2026-12-18T23:59:59Z',
				}).length,
				2,
			)

			// Projected read + bounded transcript markdown
			vault.saveWorkspace(u1.meeting.id, {
				meetingId: u1.meeting.id,
				revision: 2,
				executiveSummary: {
					overview: 'Summary',
					decisions: [],
					actions: [
						{ id: 'act-1', text: 'Publish spec', owner: 'Alice', done: false },
						{ id: 'act-ws-only', text: 'Setup CI', done: false },
					],
				},
				entities: [],
				timelineNodes: [],
			})
			vault.saveNotes(
				u1.meeting.id,
				{
					overview: 'Final Overview',
					decisions: ['Ship v8'],
					actions: [
						{ id: 'act-1', text: 'Publish spec', owner: 'Alice', done: false },
						{ id: 'act-notes-only', text: 'Send recap', done: true },
					],
					risks: [],
					chapters: [],
				},
				{ clearNotesStale: true },
			)
			for (let i = 0; i < 6; i += 1) {
				vault.appendOrUpdateTurn(u1.meeting.id, {
					id: `t-${i + 1}`,
					at: `00:0${i}`,
					track: 'mic',
					speaker: 'Me',
					text: `Turn content line ${i + 1} `.repeat(30),
					startMs: i * 1000,
					endMs: (i + 1) * 1000,
					final: true,
				})
			}

			const projected = vault.getMeetingProjected(u1.meeting.id, {
				include: ['meta', 'notes'],
				transcriptLimit: 2,
			})
			assert.equal(projected?.meeting.notes?.overview, 'Final Overview')
			assert.equal(projected?.meeting.turns, undefined)
			assert.equal(projected?.transcriptTotal, 6)

			const projectedWithTurns = vault.getMeetingProjected('cal:sync-101', {
				include: ['transcript'],
				transcriptOffset: 2,
				transcriptLimit: 2,
			})
			assert.equal(projectedWithTurns?.meeting.turns?.length, 2)
			assert.equal(projectedWithTurns?.meeting.turns?.[0]?.id, 't-3')

			const mdBounded = vault.readMeetingMarkdown(u1.meeting.id, 'transcript.md', {
				maxTurns: 3,
				maxBytes: 256,
			})
			assert.equal(mdBounded?.truncated, true)
			assert.match(mdBounded?.content ?? '', /truncated/)

			// Actions aggregation & idempotent status updates
			const openActions = vault.listAggregatedActions({ status: 'open', owner: 'alice' })
			assert.equal(openActions.length, 1)
			assert.equal(openActions[0]?.source, 'both')

			assert.throws(
				() => vault.setActionItemStatus(u1.meeting.id, 'nonexistent', true),
				OpenPlatformNotFoundError,
			)
			assert.throws(
				() => vault.setActionItemStatus('missing-mtg', 'act-1', true),
				OpenPlatformNotFoundError,
			)

			const actDone = vault.setActionItemStatus(u1.meeting.id, 'act-1', true)
			assert.equal(actDone.changed, true)
			assert.equal(actDone.workspaceUpdated, true)
			assert.equal(actDone.notesUpdated, true)
			const revAfterChange = actDone.meeting.workspace.revision

			// Repeating same state is a strict no-op (no revision bump!)
			const actNoop = vault.setActionItemStatus(u1.meeting.id, 'act-1', true)
			assert.equal(actNoop.changed, false)
			assert.equal(actNoop.meeting.workspace.revision, revAfterChange)

			// Dismiss single action + batch complete / dismiss / restore per meeting
			const batchMtg = vault.createMeeting({ title: 'Batch Actions Meeting' })
			vault.updateMeetingStatus(batchMtg.id, { status: 'completed' })
			vault.saveNotes(batchMtg.id, {
				overview: 'Batch test',
				decisions: [],
				actions: [
					{ id: 'b-1', text: 'Already done task', owner: 'Alice', done: true },
					{ id: 'b-2', text: 'Open task one', owner: 'Bob', done: false },
					{ id: 'b-3', text: 'Open task two', owner: 'Cara', done: false },
				],
				risks: [],
				chapters: [],
			})
			vault.saveWorkspace(batchMtg.id, {
				meetingId: batchMtg.id,
				revision: 2,
				executiveSummary: {
					overview: 'Batch test',
					decisions: [],
					actions: [
						{ id: 'b-1', text: 'Already done task', owner: 'Alice', done: true },
						{ id: 'b-2', text: 'Open task one', owner: 'Bob', done: false },
						{ id: 'b-3', text: 'Open task two', owner: 'Cara', done: false },
					],
				},
				entities: [],
				timelineNodes: [],
			})

			// Batch dismiss defaults to open items only -> preserves b-1 done=true
			const batchDismiss = vault.batchSetActionItemsStatus(batchMtg.id, { dismissed: true })
			assert.equal(batchDismiss.changed, true)
			assert.equal(batchDismiss.updatedCount, 2)
			assert.equal(batchDismiss.meeting.notes.actions[0]?.done, true)
			assert.equal(batchDismiss.meeting.notes.actions[0]?.dismissed, undefined)
			assert.equal(batchDismiss.meeting.notes.actions[1]?.dismissed, true)
			assert.equal(batchDismiss.meeting.notes.actions[1]?.done, false)
			assert.equal(batchDismiss.meeting.notes.actions[2]?.dismissed, true)
			const dismissedOnly = vault.listAggregatedActions({ status: 'dismissed' })
			assert.deepEqual(
				dismissedOnly.filter((x) => x.meetingId === batchMtg.id).map((x) => x.action.id),
				['b-2', 'b-3'],
			)
			assert.equal(
				vault.listAggregatedActions({ status: 'open' }).filter((x) => x.meetingId === batchMtg.id)
					.length,
				0,
			)

			// Batch restore returns dismissed items to open, then batch complete marks them done
			const batchRestore = vault.batchSetActionItemsStatus(batchMtg.id, {
				dismissed: false,
				done: false,
			})
			assert.equal(batchRestore.changed, true)
			assert.equal(batchRestore.updatedCount, 2)
			const batchComplete = vault.batchSetActionItemsStatus(batchMtg.id, {
				done: true,
				actionIds: ['b-2', 'b-3'],
			})
			assert.equal(batchComplete.changed, true)
			assert.equal(batchComplete.updatedCount, 2)
			assert.equal(
				vault.listAggregatedActions({ status: 'done' }).filter((x) => x.meetingId === batchMtg.id)
					.length,
				3,
			)
			const batchNoop = vault.batchSetActionItemsStatus(batchMtg.id, { done: true })
			assert.equal(batchNoop.changed, false)
			assert.equal(batchNoop.updatedCount, 0)

			// Rewritten notes text sharing the same sequential action ID updates only the authoritative store
			const rewrittenMtg = vault.createMeeting({ title: 'Rewritten Notes Action' })
			vault.updateMeetingStatus(rewrittenMtg.id, { status: 'completed' })
			vault.saveWorkspace(rewrittenMtg.id, {
				meetingId: rewrittenMtg.id,
				revision: 2,
				executiveSummary: {
					overview: 'Live',
					decisions: [],
					actions: [{ id: 'act-1', text: 'Rough live action', done: false }],
				},
				entities: [],
				timelineNodes: [],
			})
			vault.saveNotes(rewrittenMtg.id, {
				overview: 'Final',
				decisions: [],
				actions: [{ id: 'act-1', text: 'Polished final action', done: false }],
				risks: [],
				chapters: [],
			})
			const rewrittenRes = vault.setActionItemStatus(rewrittenMtg.id, 'act-1', true)
			assert.equal(rewrittenRes.changed, true)
			assert.equal(rewrittenRes.notesUpdated, true)
			assert.equal(rewrittenRes.workspaceUpdated, true)
			assert.equal(rewrittenRes.meeting.notes.actions[0]?.done, true)
			assert.equal(rewrittenRes.meeting.workspace.executiveSummary.actions[0]?.done, true)
			assert.equal(
				rewrittenRes.meeting.workspace.executiveSummary.actions[0]?.text,
				'Polished final action',
			)

			// notesStale persistence across saveRosoProgress & saveNotes
			vault.updateMeetingStatus(u1.meeting.id, { status: 'live' }, { setNotesStale: true })
			assert.equal(vault.getRosoProgress(u1.meeting.id)?.notesStale, true)
			vault.saveRosoProgress(u1.meeting.id, {
				lastProcessedTurnSeq: 5,
				incrementalRunsSinceConsolidation: 1,
				turnsSinceConsolidation: 0,
				charsSinceConsolidation: 0,
				annotationsSinceConsolidation: 0,
			})
			assert.equal(vault.getRosoProgress(u1.meeting.id)?.notesStale, true)
			vault.saveNotes(u1.meeting.id, actNoop.meeting.notes, { clearNotesStale: true })
			assert.equal(vault.getRosoProgress(u1.meeting.id)?.notesStale, undefined)

			// Bundle export/import (v3 NLE) & externalKey collision handling across Macs
			const exported = vault.exportMeetingBundle(u1.meeting.id)
			assert.equal(exported?.schemaVersion, 3)
			assert.ok(exported?.docs?.length)
			if (!exported) throw new Error('expected exported bundle')

			// Importing another remote meeting with different ID colliding on cal:sync-101 where local is active -> remote loses externalKey
			const remoteBundle = {
				...exported,
				meeting: {
					...exported.meeting,
					id: 'mtg-remote-dup',
					status: 'pre' as const,
					durationSec: 0,
					metadata: { remoteTag: 'kept', oversize: 'm'.repeat(MAX_METADATA_BYTES - 60) },
				},
				turns: [],
				timelineBlocks: [],
				timelineLanes: [],
			}
			const appliedRemoteLoser = vault.applyRemoteMeetingBundle(remoteBundle, 2, 'sha-remote')
			assert.equal(appliedRemoteLoser.externalKey, undefined)
			assert.equal(appliedRemoteLoser.metadata?.remoteTag, 'kept')
			assert.equal(appliedRemoteLoser.metadata?.conflictExternalKey, undefined)
			assert.equal(vault.findMeetingByExternalKey('cal:sync-101')?.id, u1.meeting.id)

			// Local idle pre meeting loses to active remote meeting with same externalKey
			const localIdle = vault.upsertMeetingByExternalKey({
				externalKey: 'cal:sync-202',
				title: 'Idle Local',
			})
			const remoteWinner = {
				...exported,
				meeting: {
					...exported.meeting,
					id: 'mtg-remote-winner',
					externalKey: 'cal:sync-202',
					status: 'completed' as const,
					durationSec: 120,
					metadata: { winner: true },
				},
			}
			const appliedWinner = vault.applyRemoteMeetingBundle(remoteWinner, 3, 'sha-win')
			assert.equal(appliedWinner.externalKey, 'cal:sync-202')
			const demotedLocal = vault.getMeeting(localIdle.meeting.id)
			assert.equal(demotedLocal?.externalKey, undefined)
			assert.equal(demotedLocal?.metadata?.conflictExternalKey, 'cal:sync-202')
			assert.ok(vault.listDirtySyncEntities().some((e) => e.entityId === localIdle.meeting.id))
			const demotedMetaDisk = JSON.parse(
				readFileSync(join(vault.meetingDir(localIdle.meeting.dirName), 'meta.json'), 'utf8'),
			) as { externalKey?: string; metadata?: Record<string, unknown> }
			assert.equal(demotedMetaDisk.externalKey, undefined)
			assert.equal(demotedMetaDisk.metadata?.conflictExternalKey, 'cal:sync-202')

			// Oversized metadata rejected cleanly without creating orphan directories or series
			const seriesBefore = vault.listSeries().length
			const dirsBefore = readdirSync(join(vault.rootDir, 'meetings')).length
			assert.throws(
				() =>
					vault.upsertMeetingByExternalKey({
						externalKey: 'cal:too-big',
						seriesName: 'ShouldNotExistSeries',
						metadata: { blob: 'x'.repeat(MAX_METADATA_BYTES) },
					}),
				OpenPlatformPayloadTooLargeError,
			)
			assert.equal(vault.listSeries().length, seriesBefore)
			assert.equal(readdirSync(join(vault.rootDir, 'meetings')).length, dirsBefore)

			// Fast-forward remote v3 bundle propagates doc deletions; v2 bundle upgrades cleanly at ingress; v1 is retired
			const ffClean = vault.applyRemoteMeetingBundle({ ...exported, docs: [] }, 4, 'sha-ff-empty')
			assert.equal(
				vault
					.readMeetingMarkdown(ffClean.id, 'context.md')
					?.content.includes('<!-- roso:external-sections -->'),
				false,
			)
			const afterV2Upgrade = vault.applyRemoteMeetingBundle(
				{
					...exported,
					schemaVersion: 2 as unknown as 3,
					timelineBlocks: undefined as unknown as [],
					timelineLanes: undefined as unknown as [],
					turns: [
						{
							id: 't-v2-1',
							at: '00:01',
							track: 'remote',
							speaker: '远端-1',
							text: 'Transition v2 bundle turn.',
							startMs: 1_000,
							endMs: 3_000,
							final: true,
						},
					],
				},
				5,
				'sha-v2-upgrade',
			)
			assert.equal(afterV2Upgrade.turns.length, 1)
			assert.equal(afterV2Upgrade.turns[0]?.text, 'Transition v2 bundle turn.')
			assert.equal(vault.loadMeetingTimeline(ffClean.id).blocks.length, 1)
			assert.throws(
				() =>
					vault.applyRemoteMeetingBundle(
						{ ...exported, schemaVersion: 1 as unknown as 3 },
						6,
						'sha-v1-retired',
					),
				OpenPlatformValidationError,
			)

			// Stale notes in listAggregatedActions prioritize fresh workspace actions
			const staleMtg = vault.createMeeting({ title: 'Stale Notes Actions' })
			vault.saveNotes(
				staleMtg.id,
				{
					overview: 'Old notes',
					decisions: [],
					actions: [{ id: 'act-stale-check', text: 'Old Notes Text', done: false }],
					risks: [],
					chapters: [],
				},
				{ setNotesStale: true },
			)
			vault.updateMeetingStatus(staleMtg.id, { status: 'completed' }, { setNotesStale: true })
			vault.saveWorkspace(staleMtg.id, {
				meetingId: staleMtg.id,
				revision: 2,
				executiveSummary: {
					overview: 'Live',
					decisions: [],
					actions: [{ id: 'act-stale-check', text: 'Fresh Workspace Text', done: true }],
				},
				entities: [],
				timelineNodes: [],
			})
			const openStale = vault.listAggregatedActions({ status: 'open' })
			assert.equal(
				openStale.some((a) => a.meetingId === staleMtg.id && a.action.id === 'act-stale-check'),
				false,
			)
			const doneStale = vault.listAggregatedActions({ status: 'done' })
			const matchedDone = doneStale.find(
				(a) => a.meetingId === staleMtg.id && a.action.id === 'act-stale-check',
			)
			assert.equal(matchedDone?.action.text, 'Fresh Workspace Text')

			// sort: 'scheduled_asc' puts scheduled meetings in ascending time with unscheduled last
			const sortedPage = vault.listMeetingsPage({ sort: 'scheduled_asc', limit: 20 })
			const scheduledIds = sortedPage.meetings
				.filter((m) => Boolean(m.scheduledStartAt))
				.map((m) => m.scheduledStartAt as string)
			for (let i = 1; i < scheduledIds.length; i += 1) {
				assert.ok((scheduledIds[i - 1] ?? '') <= (scheduledIds[i] ?? ''))
			}
			const firstUnscheduledIdx = sortedPage.meetings.findIndex((m) => !m.scheduledStartAt)
			if (firstUnscheduledIdx >= 0) {
				assert.equal(
					sortedPage.meetings.slice(firstUnscheduledIdx).every((m) => !m.scheduledStartAt),
					true,
				)
			}

			// Unclosed fence in agenda is rejected cleanly before saving so external sections cannot be swallowed (#6)
			const guardedMtg = vault.upsertMeetingByExternalKey({
				externalKey: 'cal:fence-guard',
				title: 'Fence Guarded',
			})
			vault.updateMeetingOpenMeta(guardedMtg.meeting.id, {
				context: { mode: 'upsert_section', sectionId: 'sec-keep', content: 'Must survive' },
			})
			assert.throws(
				() =>
					vault.updateMeetingOpenMeta(guardedMtg.meeting.id, {
						agenda: '```ts\nconst unclosed = true',
					}),
				OpenPlatformValidationError,
			)
			assert.match(
				vault.readMeetingMarkdown(guardedMtg.meeting.id, 'context.md')?.content ?? '',
				/Must survive/,
			)
			assert.throws(
				() =>
					vault.applyRemoteMeetingBundle(
						{
							...exported,
							timelineLanes: [
								{
									track: 'remote',
									kind: 'bogus.lane' as never,
									key: 'x',
									basis: 'x',
									value: {} as never,
								},
							],
						},
						6,
						'sha-bad-lane',
					),
				OpenPlatformValidationError,
			)

			// Remote bundle with unclosed fence in agenda fails BEFORE touching DB/cloudVersion (#6)
			const syncVersionBefore =
				vault.getSyncEntity('meeting', guardedMtg.meeting.id)?.cloudVersion ?? 0
			const guardedBundle = vault.exportMeetingBundle(guardedMtg.meeting.id)
			assert.ok(guardedBundle)
			assert.throws(
				() =>
					vault.applyRemoteMeetingBundle(
						{
							...guardedBundle,
							meeting: { ...guardedBundle.meeting, agenda: '```ts\nconst unclosed = true' },
						},
						syncVersionBefore + 10,
						'sha-remote-fence',
					),
				OpenPlatformValidationError,
			)
			assert.equal(
				vault.getSyncEntity('meeting', guardedMtg.meeting.id)?.cloudVersion ?? 0,
				syncVersionBefore,
			)
			assert.equal(vault.getMeetingSummary(guardedMtg.meeting.id)?.agenda, '')
		} finally {
			vault.close()
		}
	})

	it('manages unified people directory, local base64 avatars, cross-meeting reuse, merge, and live linking (schema v10)', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-vault-people-'))
		const vault = new WorkspaceVault(dir)
		const tinyPngB64 =
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII='

		try {
			// Upsert person with raw base64 PNG avatar -> stored locally with deterministic content hash
			const p1 = vault.upsertPerson({
				name: 'Scott Wei',
				aliases: ['Scott'],
				title: 'Principal PM',
				background: 'Suzhou Win in China',
				email: 'scott@example.com',
				avatarBase64: tinyPngB64,
				avatarMimeType: 'image/png',
				color: 'mint',
			})
			assert.equal(p1.created, true)
			assert.equal(p1.changed, true)
			assert.match(p1.person.avatar ?? '', /^\/api\/people\/per-.*\/avatar\?v=[a-f0-9]{10}$/)

			const avatarFile = vault.getPersonAvatarFile(p1.person.id)
			assert.ok(avatarFile)
			assert.equal(avatarFile.mimeType, 'image/png')
			assert.ok(avatarFile.buffer.byteLength > 10)

			// Re-upserting identical base64 avatar is 100% idempotent
			const p1Again = vault.upsertPerson({
				name: 'Scott Wei',
				email: 'SCOTT@EXAMPLE.COM',
				avatarBase64: tinyPngB64,
				avatarMimeType: 'image/png',
			})
			assert.equal(p1Again.created, false)
			assert.equal(p1Again.changed, false)
			assert.equal(p1Again.person.id, p1.person.id)

			// Meeting referencing only { name: "Scott" } (by alias) auto-links and inherits avatar, title, background, email
			const mtg1 = vault.upsertMeetingByExternalKey({
				externalKey: 'cal:people-1',
				title: 'AI Native Session',
				attendees: [
					{ name: 'Scott' },
					{ name: 'Hill Zhang', title: 'Principal SWE', email: 'hill@example.com' },
				],
			})
			assert.equal(mtg1.meeting.attendees?.length, 2)
			assert.equal(mtg1.meeting.attendees?.[0]?.personId, p1.person.id)
			assert.equal(mtg1.meeting.attendees?.[0]?.name, 'Scott Wei')
			assert.equal(mtg1.meeting.attendees?.[0]?.avatar, p1.person.avatar)
			assert.equal(mtg1.meeting.attendees?.[0]?.title, 'Principal PM')

			// Hill Zhang was auto-created in the directory and reused in a second meeting
			const hill = vault.listPeople('hill')[0]
			assert.ok(hill)
			assert.equal(hill.meetingCount, 1)

			// Updating directory person propagates new title across linked meetings
			const updatedScott = vault.updatePerson(p1.person.id, { title: 'Partner PM' })
			assert.equal(updatedScott?.title, 'Partner PM')
			assert.equal(vault.getMeetingSummary(mtg1.meeting.id)?.attendees?.[0]?.title, 'Partner PM')

			// Link another person live during a meeting
			const suki = vault.upsertPerson({
				name: 'Suki Su',
				title: 'Product Manager',
				background: 'Today Agent founding team',
			})
			const linkedDetail = vault.linkPersonToMeeting(mtg1.meeting.id, suki.person.id)
			assert.equal(linkedDetail?.attendees?.length, 3)
			assert.ok(linkedDetail?.attendees?.some((a) => a.personId === suki.person.id))

			// Merge duplicate person into Scott Wei
			const dupScott = vault.upsertPerson({ name: 'Scott W.' })
			vault.linkPersonToMeeting(mtg1.meeting.id, dupScott.person.id)
			const merged = vault.mergePeople(dupScott.person.id, p1.person.id)
			assert.ok(merged.aliases.includes('Scott W.'))
			assert.equal(vault.getPerson(dupScott.person.id), null)
			assert.equal(
				vault
					.getMeetingSummary(mtg1.meeting.id)
					?.attendees?.filter((a) => a.personId === p1.person.id).length,
				1,
			)

			// Delete person clears local avatar and unlinks personId while keeping name snapshot
			assert.equal(vault.deletePerson(p1.person.id), true)
			assert.equal(vault.getPersonAvatarFile(p1.person.id), null)
			const afterDelete = vault.getMeetingSummary(mtg1.meeting.id)?.attendees?.[0]
			assert.equal(afterDelete?.name, 'Scott Wei')
			assert.equal(afterDelete?.personId, undefined)
		} finally {
			vault.close()
		}
	})

	it('manages orthogonal tags and concise series: resolveOrCreateTagIds, counts, mergeSeries, and upsert/patch by name', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-vault-taxonomy-'))
		tempDirs.push(dir)
		const vault = new WorkspaceVault(dir)
		try {
			const ids = vault.resolveOrCreateTagIds(['One-One', 'SOX', 'one-one', '   ', 'Teams'])
			assert.equal(ids.length, 3)
			// Canonical sort_order ordering ensures case-insensitive/order-independent idempotency
			assert.deepEqual(vault.resolveOrCreateTagIds(['sox', 'ONE-ONE']), [ids[0], ids[1]])

			const u1 = vault.upsertMeetingByExternalKey({
				externalKey: 'cal:tax-em-1',
				title: 'SOX Teams EM weekly meeting',
				seriesName: 'SOX Teams EM weekly meeting',
				tagNames: ['SOX', 'Teams'],
			})
			assert.equal(u1.created, true)
			assert.equal(u1.meeting.seriesName, 'SOX Teams EM weekly meeting')
			assert.equal(u1.meeting.tagIds.length, 2)

			// Idempotent re-upsert with identical tagNames produces changed=false
			const u1Repeat = vault.upsertMeetingByExternalKey({
				externalKey: 'cal:tax-em-1',
				title: 'SOX Teams EM weekly meeting',
				seriesName: 'SOX Teams EM weekly meeting',
				tagNames: ['sox', 'teams'],
			})
			assert.equal(u1Repeat.created, false)
			assert.equal(u1Repeat.changed, false)

			// Second meeting in target concise series
			const emSeries = vault.createSeries({ name: 'EM Weekly', color: 'blue' })
			const u2 = vault.createMeeting({
				title: 'EM Weekly #2',
				seriesId: emSeries.id,
				tagIds: [ids[1] ?? '', ids[2] ?? ''],
			})

			// Counts reflect accurate meeting associations
			const tagsWithCounts = vault.listTagsWithCounts()
			assert.equal(tagsWithCounts.find((t) => t.name === 'SOX')?.meetingCount, 2)
			assert.equal(tagsWithCounts.find((t) => t.name === 'One-One')?.meetingCount, 0)
			const seriesWithCounts = vault.listSeriesWithCounts()
			assert.equal(seriesWithCounts.find((s) => s.id === u1.meeting.seriesId)?.meetingCount, 1)
			assert.equal(seriesWithCounts.find((s) => s.id === emSeries.id)?.meetingCount, 1)

			// Merge sprawling series into EM Weekly
			assert.throws(() => vault.mergeSeries(emSeries.id, emSeries.id), /itself/)
			assert.throws(() => vault.mergeSeries('missing-src', emSeries.id), /not found/)
			assert.throws(() => vault.mergeSeries(emSeries.id, 'missing-dst'), /not found/)

			const merged = vault.mergeSeries(u1.meeting.seriesId ?? '', emSeries.id)
			assert.equal(merged.target.id, emSeries.id)
			assert.deepEqual(merged.movedMeetingIds, [u1.meeting.id])
			assert.equal(vault.getMeetingSummary(u1.meeting.id)?.seriesId, emSeries.id)
			assert.equal(vault.getMeetingSummary(u1.meeting.id)?.seriesName, 'EM Weekly')
			assert.equal(vault.listSeriesWithCounts().find((s) => s.id === emSeries.id)?.meetingCount, 2)
			assert.equal(
				vault.listSeries().some((s) => s.id === u1.meeting.seriesId),
				false,
			)
			// FTS updated so searching by new series name finds the moved meeting
			assert.ok(vault.searchVault('EM Weekly').some((h) => h.meeting.id === u1.meeting.id))

			// updateMeetingOpenMeta accepts seriesName + tagNames
			const patched = vault.updateMeetingOpenMeta(u2.id, {
				seriesName: "Ronnie's One One",
				tagNames: ['One-One', 'Leadership'],
			})
			assert.equal(patched.changed, true)
			assert.equal(patched.meeting.seriesName, "Ronnie's One One")
			assert.equal(patched.meeting.tagIds.length, 2)
			assert.ok(vault.listTags().some((t) => t.name === 'Leadership'))
		} finally {
			vault.close()
		}
	})

	it('isolates localOnly whiteboard runs from cloud export, preserves them on remote pull, and marks stale running runs failed on boot', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-wb-local-'))
		tempDirs.push(root)
		const vault = new WorkspaceVault(root)
		try {
			const mtg = vault.createMeeting({ title: 'Whiteboard Vault Isolation' })
			vault.savePluginRun({
				runId: 'run-file-1',
				pluginId: 'pptx-deck',
				commandId: 'export-pptx',
				scope: 'meeting',
				meetingIds: [mtg.id],
				status: 'succeeded',
				steps: ['done'],
				currentStep: 1,
				results: [
					{
						kind: 'file',
						title: 'PPTX Deck',
						fileName: 'deck.pptx',
						mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
						sizeBytes: 120,
						artifactRelPath: `meetings/${mtg.dirName}/artifacts/pptx-deck/deck.pptx`,
					},
				],
				createdAt: '2026-12-10T01:00:00.000Z',
			})
			vault.savePluginRun({
				runId: 'wb-local-1',
				pluginId: 'meeting-whiteboard',
				commandId: 'generate-whiteboard',
				scope: 'meeting',
				meetingIds: [mtg.id],
				status: 'succeeded',
				localOnly: true,
				steps: ['done'],
				currentStep: 1,
				results: [
					{
						kind: 'viewer',
						viewerId: 'meeting-whiteboard-v1',
						schemaVersion: 1,
						title: 'AI 逻辑白板',
						dataArtifactRelPath: `meetings/${mtg.dirName}/artifacts/meeting-whiteboard/wb-local-1/whiteboard.json`,
						previewSvgRelPath: `meetings/${mtg.dirName}/artifacts/meeting-whiteboard/wb-local-1/preview.svg`,
						sha256: 'a'.repeat(64),
						sizeBytes: 512,
						localOnly: true,
					},
				],
				createdAt: '2026-12-10T02:00:00.000Z',
			})
			vault.savePluginRun({
				runId: 'wb-stale-running',
				pluginId: 'meeting-whiteboard',
				commandId: 'generate-whiteboard',
				scope: 'meeting',
				meetingIds: [mtg.id],
				status: 'running',
				localOnly: true,
				steps: ['running'],
				currentStep: 0,
				results: [],
				createdAt: '2026-12-10T03:00:00.000Z',
			})

			// Mixed deliverables count = 2 (1 file + 1 viewer)
			assert.equal(vault.getMeetingSummary(mtg.id)?.artifactCount, 2)

			// Export bundle excludes localOnly runs
			const bundle = vault.exportMeetingBundle(mtg.id)
			assert.ok(bundle)
			assert.equal(
				bundle.pluginRuns.some((r) => r.runId === 'wb-local-1'),
				false,
			)
			assert.equal(
				bundle.pluginRuns.some((r) => r.runId === 'run-file-1'),
				true,
			)

			// Applying remote bundle preserves localOnly whiteboard and recomputes artifact_count
			vault.applyRemoteMeetingBundle(
				{
					...bundle,
					meeting: {
						...bundle.meeting,
						title: 'Remote Updated Title',
					},
					pluginRuns: bundle.pluginRuns,
				},
				2,
				'c'.repeat(64),
			)
			const afterPull = vault.getMeeting(mtg.id)
			assert.ok(afterPull)
			assert.equal(afterPull.title, 'Remote Updated Title')
			assert.equal(
				afterPull.pluginRuns.some((r) => r.runId === 'wb-local-1'),
				true,
			)
			assert.equal(vault.getMeetingSummary(mtg.id)?.artifactCount, 2)
		} finally {
			vault.close()
		}

		// Reopening marks leftover 'running' plugin runs as failed + cancelled
		const reopened = new WorkspaceVault(root)
		try {
			const stale = reopened.getPluginRun('wb-stale-running')
			assert.equal(stale?.status, 'failed')
			assert.equal(stale?.cancelled, true)
		} finally {
			reopened.close()
		}
	})

	it('migrates Schema v10 to v11 losslessly (ok, corrupted, rollback on non-ENOENT, future version guard) and runs stateless substrate CRUD', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-v11-substrate-'))
		try {
			// 1. Seed a realistic v10 vault with valid context.md, corrupted context.md, turns, and divergent actions
			const vaultDir = join(root, 'v10-vault')
			mkdirSync(join(vaultDir, '.roso'), { recursive: true })
			mkdirSync(join(vaultDir, 'meetings', 'dir-ok'), { recursive: true })
			mkdirSync(join(vaultDir, 'meetings', 'dir-corrupt'), { recursive: true })

			const dbPath = join(vaultDir, '.roso', 'roso.sqlite')
			const v10Db = new DatabaseSync(dbPath)
			initializeVaultDatabase(v10Db)
			v10Db.exec(`
				DROP TABLE IF EXISTS meeting_docs;
				DROP TABLE IF EXISTS meeting_doc_tombstones;
				INSERT INTO meetings (
					id, title, scene, status, mode, languages, dir_name, agenda, description,
					duration_sec, turn_count, artifact_count, snippet, overview, decisions_json,
					translation_json, created_at, updated_at
				) VALUES
					('mtg-ok', 'OK Legacy', '技术评审', 'completed', 'dual', '中文', 'dir-ok', '', '', 60, 99, 0, '', 'Final', '[]', '{}', '2026-12-20T00:00:00.000Z', '2026-12-20T01:00:00.000Z'),
					('mtg-corrupt', 'Corrupt Legacy', '技术评审', 'pre', 'dual', '中文', 'dir-corrupt', '', '', 0, 0, 0, '', '', '[]', '{}', '2026-12-20T00:00:00.000Z', '2026-12-20T01:00:00.000Z');
				INSERT INTO transcript_turns (meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms, text, is_final)
				VALUES ('mtg-ok', 't-1', 1, 'mic', '我', '00:01', 1000, 2000, 'Reconcile turn count', 1);
				INSERT INTO meeting_documents (meeting_id, workspace_json, notes_json, roso_progress_json, updated_at)
				VALUES
					('mtg-ok', '{"meetingId":"mtg-ok","revision":2,"executiveSummary":{"overview":"Live","decisions":[],"actions":[{"id":"a1","text":"Rough live","done":false},{"id":"a2","text":"WS only","done":false}]},"entities":[],"timelineNodes":[]}', '{"overview":"Final","decisions":["D1"],"actions":[{"id":"a1","text":"Polished final","done":true}],"risks":[],"chapters":[]}', '{}', '2026-12-20T01:00:00.000Z'),
					('mtg-corrupt', '{"meetingId":"mtg-corrupt","revision":1,"executiveSummary":{"overview":"","decisions":[],"actions":[]},"entities":[],"timelineNodes":[]}', '{"overview":"","decisions":[],"actions":[],"risks":[],"chapters":[]}', '{}', '2026-12-20T01:00:00.000Z');
				UPDATE meetings SET transcript_revision = 0;
				UPDATE meeting_documents SET notes_revision = 0;
				PRAGMA user_version = 10;
			`)
			v10Db.close()

			writeFileSync(
				join(vaultDir, 'meetings', 'dir-ok', 'context.md'),
				[
					'# OK Legacy',
					'',
					'<!-- roso:external-sections -->',
					'<!-- roso:section id="prep-1" title="Prep Brief" updatedAt="2026-12-20T00:30:00.000Z" -->',
					'### Prep Brief',
					'',
					'Important pre-meeting material',
					'<!-- /roso:section -->',
					'<!-- /roso:external-sections -->',
					'',
				].join('\n'),
				'utf8',
			)
			writeFileSync(
				join(vaultDir, 'meetings', 'dir-corrupt', 'context.md'),
				'# Corrupt Legacy\n\n<!-- roso:external-sections -->\n<!-- roso:section id="broken" -->\nUnclosed payload preserved losslessly\n',
				'utf8',
			)

			const v11Vault = new WorkspaceVault(vaultDir)
			try {
				const okDetail = v11Vault.getMeeting('mtg-ok')
				assert.ok(okDetail)
				assert.equal(okDetail.turnCount, 1)
				assert.equal(okDetail.transcriptRevision, 1)
				assert.equal(okDetail.notesRevision, 1)
				// Reconciled historical actions: notes wins on a1 + unions a2 from workspace
				assert.equal(okDetail.notes.actions.length, 2)
				assert.equal(okDetail.notes.actions[0]?.text, 'Polished final')
				assert.equal(okDetail.workspace.executiveSummary.actions.length, 2)
				// Valid external section imported into meeting_docs + projected to docs/prep-1.md + backup cleaned
				const prepDoc = v11Vault.getMeetingDoc('mtg-ok', 'prep-1')
				assert.equal(prepDoc?.kind, 'context')
				assert.match(prepDoc?.content ?? '', /Important pre-meeting material/)
				assert.equal(existsSync(join(vaultDir, 'meetings', 'dir-ok', 'docs', 'prep-1.md')), true)
				assert.equal(existsSync(join(vaultDir, 'meetings', 'dir-ok', 'context.v10.bak')), false)

				// Corrupted context.md imported losslessly into legacy-context-raw
				const corruptDoc = v11Vault.getMeetingDoc('mtg-corrupt', 'legacy-context-raw')
				assert.equal(corruptDoc?.kind, 'context')
				assert.equal(corruptDoc?.source, 'legacy-context-corrupted')
				assert.match(corruptDoc?.content ?? '', /Unclosed payload preserved losslessly/)
				assert.equal(
					existsSync(join(vaultDir, 'meetings', 'dir-corrupt', 'docs', 'legacy-context-raw.md')),
					true,
				)

				// 2. meeting_docs CRUD + tombstone monotonic revision floor + CAS 409 + FTS
				const put1 = v11Vault.putMeetingDoc('mtg-ok', {
					slug: 'workiq-report',
					kind: 'report',
					title: 'WorkIQ Verified Deep Report',
					content: 'UniqueTokenQuantumFusion validated via WorkIQ.',
					source: 'workiq-agent',
					sourceTranscriptRevision: 1,
					ifMatchRevision: 0,
				})
				assert.equal(put1.created, true)
				assert.equal(put1.doc.revision, 1)
				assert.equal(v11Vault.searchVault('UniqueTokenQuantumFusion').length, 1)

				// Stale ifMatchRevision throws 409 with currentRevision
				assert.throws(
					() =>
						v11Vault.putMeetingDoc('mtg-ok', {
							slug: 'workiq-report',
							kind: 'report',
							content: 'Stale write',
							ifMatchRevision: 0,
						}),
					(err: unknown) => err instanceof OpenPlatformConflictError && err.currentRevision === 1,
				)

				const put2 = v11Vault.putMeetingDoc('mtg-ok', {
					slug: 'workiq-report',
					kind: 'report',
					content: 'Updated Deep Report v2',
					source: 'workiq-agent',
					ifMatchRevision: 1,
				})
				assert.equal(put2.doc.revision, 2)

				// Delete writes tombstone and removes disk file; recreate starts at rev = lastRevision + 1 = 3
				const del = v11Vault.deleteMeetingDoc('mtg-ok', 'workiq-report', { ifMatchRevision: 2 })
				assert.equal(del.lastRevision, 2)
				assert.equal(v11Vault.listMeetingDocTombstones('mtg-ok')[0]?.lastRevision, 2)
				assert.equal(
					existsSync(join(vaultDir, 'meetings', 'dir-ok', 'docs', 'workiq-report.md')),
					false,
				)
				const recreated = v11Vault.putMeetingDoc('mtg-ok', {
					slug: 'workiq-report',
					kind: 'report',
					content: 'Recreated after delete',
					ifMatchRevision: 0,
				})
				assert.equal(recreated.doc.revision, 3)

				// 3. Stage-free metadata mutations on completed meeting + non-capture status toggle
				const stageFree = v11Vault.updateMeetingOpenMeta('mtg-ok', {
					title: 'Updated Completed Title',
					agenda: 'Added post-hoc agenda',
					mode: 'mic',
					status: 'pre',
					ifMatchRevision: okDetail.metaRevision,
				})
				assert.equal(stageFree.changed, true)
				assert.equal(stageFree.skippedFields.length, 0)
				assert.equal(stageFree.meeting.status, 'pre')
				assert.equal(stageFree.meeting.mode, 'mic')
				assert.throws(
					() =>
						v11Vault.updateMeetingOpenMeta('mtg-ok', {
							status: 'live' as unknown as 'pre',
						}),
					OpenPlatformValidationError,
				)
				assert.throws(
					() =>
						v11Vault.updateMeetingOpenMeta(
							'mtg-ok',
							{ status: 'completed' },
							{ isRecordingActive: true },
						),
					OpenPlatformConflictError,
				)

				// 4. Transcript PUT (completeSnapshot, CAS, track-drop guard, cursor rewind) & PATCH (replace_window)
				v11Vault.saveRosoProgress('mtg-ok', {
					lastProcessedTurnId: 't-1',
					lastProcessedTurnSeq: 1,
					incrementalRunsSinceConsolidation: 0,
					turnsSinceConsolidation: 0,
					charsSinceConsolidation: 0,
					annotationsSinceConsolidation: 0,
				})
				const putTx = v11Vault.putMeetingTranscript('mtg-ok', {
					ifMatchRevision: 1,
					completeSnapshot: true,
					turns: [
						{
							id: 't-1',
							at: '00:01',
							track: 'mic',
							speaker: '我',
							text: 'Reconcile turn count',
							startMs: 1000,
							endMs: 2000,
							final: true,
						},
						{
							id: 't-2',
							at: '00:05',
							track: 'remote',
							speaker: 'Alice',
							text: 'Remote utterance',
							startMs: 5000,
							endMs: 7000,
							final: true,
						},
					],
				})
				assert.equal(putTx.revision, 2)
				assert.equal(putTx.turnCount, 2)

				// Track-drop guard rejects dropping remote track without allowTrackDrop
				assert.throws(
					() =>
						v11Vault.putMeetingTranscript('mtg-ok', {
							ifMatchRevision: 2,
							completeSnapshot: true,
							turns: [putTx.turns[0] as (typeof putTx.turns)[number]],
						}),
					/TRACK_OMITTED|omits existing/,
				)

				// PATCH replace_window replaces remote window while preserving mic track + rewinds cursor
				const patchTx = v11Vault.patchMeetingTranscript('mtg-ok', {
					ifMatchRevision: 2,
					ops: [
						{
							op: 'update_turn',
							turnId: 't-1',
							patch: { text: 'Edited first turn' },
						},
						{
							op: 'replace_window',
							track: 'remote',
							fromMs: 4000,
							toMs: 8000,
							turns: [
								{
									id: 't-2-fused',
									at: '00:05',
									track: 'remote',
									speaker: 'Alice',
									text: 'Fused high-accuracy remote turn',
									startMs: 5000,
									endMs: 7000,
									final: true,
								},
							],
						},
					],
				})
				assert.equal(patchTx.revision, 3)
				assert.equal(patchTx.progressRewound, true)
				assert.equal(v11Vault.getRosoProgress('mtg-ok')?.lastProcessedTurnSeq, 0)
				assert.equal(
					v11Vault.getMeetingTranscriptPage('mtg-ok', { track: 'remote' })?.turns[0]?.id,
					't-2-fused',
				)

				// 5. PUT /notes explicit clear actually clears meetings.overview, decisions, notes, and workspace summary
				const cleared = v11Vault.putMeetingNotes('mtg-ok', {
					ifMatchRevision: 1,
					overview: '',
					decisions: [],
					actions: [],
					risks: [],
					chapters: [],
				})
				assert.equal(cleared.notesRevision, 2)
				const afterClear = v11Vault.getMeeting('mtg-ok')
				assert.equal(afterClear?.overview, '')
				assert.deepEqual(afterClear?.decisions, [])
				assert.deepEqual(afterClear?.notes.actions, [])
				assert.deepEqual(afterClear?.workspace.executiveSummary.actions, [])
				assert.equal(afterClear?.workspace.executiveSummary.overview, '')
			} finally {
				v11Vault.close()
			}

			// 6. Future schema version guard rejects opening a DB newer than VAULT_SCHEMA_VERSION
			const futureDb = new DatabaseSync(join(root, 'future.sqlite'))
			futureDb.exec('PRAGMA user_version = 99;')
			assert.throws(
				() => initializeVaultDatabase(futureDb),
				/Unsupported vault database schema version 99/,
			)
			futureDb.close()

			// 7. Non-ENOENT read error on context.md aborts v11 migration before stamping user_version = 11
			const badDir = join(root, 'v10-bad-io')
			mkdirSync(join(badDir, '.roso'), { recursive: true })
			// Make context.md a directory so readFileSync throws EISDIR (non-ENOENT)
			mkdirSync(join(badDir, 'meetings', 'dir-eisdir', 'context.md'), { recursive: true })
			const badDbPath = join(badDir, '.roso', 'roso.sqlite')
			const badDb = new DatabaseSync(badDbPath)
			initializeVaultDatabase(badDb)
			badDb.exec(`
				INSERT INTO meetings (
					id, title, scene, status, mode, languages, dir_name, agenda, description,
					duration_sec, turn_count, artifact_count, snippet, overview, decisions_json,
					translation_json, created_at, updated_at
				) VALUES ('mtg-io', 'IO Fail', '技术评审', 'pre', 'dual', '中文', 'dir-eisdir', '', '', 0, 0, 0, '', '', '[]', '{}', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z');
				PRAGMA user_version = 10;
			`)
			assert.throws(() => initializeVaultDatabase(badDb, badDir), /v11 migration aborted/)
			const uvRow = badDb.prepare('PRAGMA user_version').get() as { user_version: number }
			assert.equal(uvRow.user_version, 10)
			badDb.close()
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('supports O(1) live turn upserts, deferred FTS/markdown flushes, and batch speaker updates', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-live-upsert-'))
		const vault = new WorkspaceVault(root)
		try {
			const mtg = vault.createMeeting({ title: 'Live Upsert Bench', mode: 'dual' })
			vault.updateMeetingStatus(mtg.id, { status: 'live' })
			assert.equal(vault.hasPendingWorkspaceWork(mtg.id), false)
			assert.equal(
				vault.upsertLiveTurn('missing-id', {
					id: 't-x',
					at: '00:01',
					track: 'mic',
					speaker: '我',
					text: 'noop',
					startMs: 0,
					endMs: 500,
					final: true,
				}),
				false,
			)

			assert.equal(
				vault.upsertLiveTurn(
					mtg.id,
					{
						id: 't-001',
						at: '00:01',
						track: 'remote',
						speaker: '远端-1',
						text: '这是一条延迟刷新 FTS 的关键语句 HyperCacheToken',
						startMs: 1000,
						endMs: 3200,
						final: true,
					},
					{ deferDerived: true },
				),
				true,
			)
			assert.equal(vault.getTurnById(mtg.id, 't-001')?.speaker, '远端-1')
			assert.equal(vault.getTurnById(mtg.id, 'missing'), null)
			assert.equal(vault.hasPendingWorkspaceWork(mtg.id), true)

			// FTS search flushes pending deferred FTS transparently (read-your-writes)
			const hits = vault.searchVault('HyperCacheToken')
			assert.equal(
				hits.some((h) => h.meeting.id === mtg.id),
				true,
			)

			// Batch speaker update mutates only targeted turns and keeps live context coherent
			const afterSpeakers = vault.updateTurnSpeakersBatch(
				mtg.id,
				[{ id: 't-001', speaker: 'Alice Chen' }],
				{ deferDerived: true },
			)
			assert.equal(afterSpeakers[0]?.speaker, 'Alice Chen')
			assert.equal(vault.getLiveTurnContext(mtg.id)?.recentTurns[0]?.speaker, 'Alice Chen')
			assert.equal(vault.getLiveTurnContext(mtg.id)?.hasEn, true)
			assert.equal(vault.getLiveTurnContext(mtg.id)?.hasZh, true)
			assert.equal(vault.getMeetingSummary(mtg.id)?.languages, '中英')

			// Appending 26 more final turns evicts t-001 from the 8-final & 24-recent tail windows;
			// a late translation update on evicted t-001 must NOT re-append t-001 as newest in cache
			for (let idx = 2; idx <= 27; idx++) {
				vault.upsertLiveTurn(
					mtg.id,
					{
						id: `t-${String(idx).padStart(3, '0')}`,
						at: '00:10',
						track: 'remote',
						speaker: 'Alice Chen',
						text: `Follow-up live turn #${idx}`,
						startMs: idx * 2000,
						endMs: idx * 2000 + 1500,
						final: true,
					},
					{ deferDerived: true },
				)
			}
			const evictedTurn = vault.getTurnById(mtg.id, 't-001')
			assert.ok(evictedTurn)
			vault.upsertLiveTurn(
				mtg.id,
				{ ...evictedTurn, translation: 'Late translation for evicted turn 1' },
				{ deferDerived: true },
			)
			const liveCtx = vault.getLiveTurnContext(mtg.id)
			assert.equal(liveCtx?.turnCount, 27)
			assert.equal(liveCtx?.recentTurns[liveCtx.recentTurns.length - 1]?.id, 't-027')
			assert.equal(
				liveCtx?.recentFinalByTrack.remote[liveCtx.recentFinalByTrack.remote.length - 1]?.turn.id,
				't-027',
			)
			assert.equal(
				liveCtx?.recentFinalByTrack.remote.some((item) => item.turn.id === 't-001'),
				false,
			)

			// Transitioning out of live flushes deferred transcript.md to disk immediately
			vault.updateMeetingStatus(mtg.id, { status: 'completed', durationSec: 12 })
			const mdOnDisk = readFileSync(join(vault.meetingDir(mtg.dirName), 'transcript.md'), 'utf8')
			assert.match(mdOnDisk, /Alice Chen/)
			assert.match(mdOnDisk, /HyperCacheToken/)
		} finally {
			vault.close()
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('migrates v11 meetings to v12 NLE tables, supports O(1) admitLiveBlock, guarded enrichments, and preserves Take 0 under MCP edits', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-v12-nle-'))
		try {
			const vaultDir = join(root, 'vault')
			const vault = new WorkspaceVault(vaultDir)
			const mtg = vault.createMeeting({ title: 'NLE Migration & MCP Preservation' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-hist-1',
				at: '00:01',
				track: 'remote',
				speaker: '远端-1',
				text: '历史会议原话内容。',
				startMs: 1_000,
				endMs: 4_000,
				final: true,
			})
			// Create a real 44-byte WAV header + 3200 bytes PCM (100ms @ 16kHz)
			const audioDir = join(vault.meetingDir(mtg.dirName), 'audio')
			mkdirSync(audioDir, { recursive: true })
			const wavBuf = Buffer.alloc(44 + 3200)
			wavBuf.write('RIFF', 0, 'ascii')
			wavBuf.write('WAVE', 8, 'ascii')
			wavBuf.fill(0x2a, 44)
			writeFileSync(join(audioDir, 'remote.wav'), wavBuf)
			vault.close()

			// Downgrade DB schema marker to v11 and drop NLE tables to simulate upgrading an existing user vault
			const rawDb = new DatabaseSync(join(vaultDir, '.roso', 'roso.sqlite'))
			rawDb.exec(
				'DROP TABLE IF EXISTS meeting_timeline_lanes; DROP TABLE IF EXISTS meeting_media_blocks; PRAGMA user_version = 11;',
			)
			rawDb.close()

			const upgraded = new WorkspaceVault(vaultDir)
			try {
				const tl = upgraded.loadMeetingTimeline(mtg.id)
				assert.equal(tl.blocks.length, 1)
				assert.equal(tl.blocks[0]?.pieces.join(''), '历史会议原话内容。')
				const asset = tl.clips.find((c) => c.kind === 'asset' && c.track === 'remote')
				assert.ok(asset && asset.kind === 'asset')
				assert.equal(asset.value.samples, 1600)
				assert.equal(typeof asset.value.pcmSha256, 'string')
				assert.equal(asset.value.pcmSha256?.length, 64)
				assert.equal(upgraded.getSyncEntity('meeting', mtg.id)?.dirty, true)

				// O(1) admitLiveBlock + guarded updateTurnEnrichment
				const liveMtg = upgraded.createMeeting({ title: 'Live NLE Admission' })
				const admitted = upgraded.admitLiveBlock(liveMtg.id, {
					block: {
						track: 'remote',
						seq: 1,
						region: 0,
						first: 0,
						pcm: [0, 32_000],
						pieces: ['测', '试', '内', '容。'],
						est: [
							[0, 8_000],
							[8_000, 16_000],
							[16_000, 24_000],
							[24_000, 32_000],
						],
					},
					autoPlan: {
						base: [0, 4],
						starts: [{ id: 'cut-1', at: 0, voice: '远端-1', confidence: 0.95, flags: [] }],
					},
					projectedTurns: [
						{
							id: 'cut-1',
							at: '00:00',
							track: 'remote',
							speaker: '远端-1',
							text: '测试内容。',
							startMs: 0,
							endMs: 2_000,
							final: true,
						},
					],
					deferDerived: true,
				})
				assert.equal(admitted.revision, 1)

				// Guarded enrichment drops mismatched text and applies matching text
				const dropped = upgraded.updateTurnEnrichment(
					liveMtg.id,
					'cut-1',
					{ translation: 'Stale' },
					{ expectedText: '不匹配文本' },
				)
				assert.equal(dropped, null)
				const appliedEnr = upgraded.updateTurnEnrichment(
					liveMtg.id,
					'cut-1',
					{ translation: 'Test content.' },
					{ expectedText: '测试内容。', expectedStartMs: 0, expectedEndMs: 2_000 },
				)
				assert.equal(appliedEnr?.translation, 'Test content.')

				// Apply non-destructive text.user clip via applyTimelineClipEdits
				const edited = upgraded.applyTimelineClipEdits(liveMtg.id, {
					upserts: [
						{
							track: 'remote',
							kind: 'text.user',
							key: 'fix-0-2',
							basis: 'fix',
							value: { base: [0, 2], display: '校验' },
						},
					],
				})
				assert.equal(edited?.turns[0]?.text, '校验内容。')
				assert.equal(edited?.turns[0]?.refined, true)
				// Translation dropped cleanly because text changed
				assert.equal(edited?.turns[0]?.translation, undefined)

				// MCP PUT replaces projection via take.external while preserving immutable Take 0 blocks underneath
				const rev = upgraded.getMeetingRevisions(liveMtg.id)?.transcriptRevision ?? 0
				const mcpPut = upgraded.putMeetingTranscript(liveMtg.id, {
					ifMatchRevision: rev,
					completeSnapshot: true,
					turns: [
						{
							id: 'mcp-1',
							at: '00:00',
							track: 'remote',
							speaker: 'Alice',
							text: 'External fused transcript.',
							startMs: 0,
							endMs: 2_000,
							final: true,
						},
					],
				})
				assert.equal(mcpPut.turns[0]?.text, 'External fused transcript.')
				const tlAfterMcp = upgraded.loadMeetingTimeline(liveMtg.id)
				assert.equal(tlAfterMcp.blocks.length, 1)
				assert.equal(tlAfterMcp.blocks[0]?.pieces.join(''), '测试内容。')
				assert.ok(tlAfterMcp.clips.some((c) => c.kind === 'take.external'))

				// Hardening checks: admitLiveBlock replay/conflict, protected cut.auto delete, scoped PATCH, malformed v3 rejection
				const m2 = upgraded.createMeeting({ title: 'Hardening NLE' })
				const blk1 = {
					track: 'remote' as const,
					seq: 1,
					region: 0,
					first: 0,
					pcm: [0, 16_000] as const,
					pieces: ['第一句。'],
					est: [[0, 16_000] as const],
				}
				const plan1 = {
					base: [0, 1] as const,
					starts: [{ id: 't-h1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
				}
				const turn1 = {
					id: 't-h1',
					at: '00:00',
					track: 'remote' as const,
					speaker: '远端-1',
					text: '第一句。',
					startMs: 0,
					endMs: 1000,
					final: true,
				}
				const firstAdmit = upgraded.admitLiveBlock(m2.id, {
					block: blk1,
					autoPlan: plan1,
					projectedTurns: [turn1],
					deferDerived: false,
				})
				assert.equal(firstAdmit.inserted, true)
				// Identical retry -> idempotent inserted: false
				const replayAdmit = upgraded.admitLiveBlock(m2.id, {
					block: blk1,
					autoPlan: plan1,
					projectedTurns: [turn1],
					deferDerived: false,
				})
				assert.equal(replayAdmit.inserted, false)
				assert.equal(replayAdmit.turns.length, 0)
				// Divergent payload on same seq -> throws conflict
				assert.throws(
					() =>
						upgraded.admitLiveBlock(m2.id, {
							block: { ...blk1, pieces: ['篡改。'] },
							autoPlan: plan1,
							projectedTurns: [turn1],
						}),
					/already exists with different payload/,
				)
				// Deleting or upserting cut.auto is rejected
				assert.throws(
					() =>
						upgraded.applyTimelineClipEdits(m2.id, {
							deletes: [{ track: 'remote', kind: 'cut.auto', key: 'b-1' }],
						}),
					/Cannot delete immutable timeline lane/,
				)
				assert.throws(
					() =>
						upgraded.applyTimelineClipEdits(m2.id, {
							upserts: [
								{
									track: 'remote',
									kind: 'cut.auto',
									key: 'b-1',
									basis: 'forged',
									value: plan1,
								},
							],
						}),
					/Cannot modify immutable timeline lane/,
				)
				// Scoped user speaker edit writes cut.user without mutating cut.auto; AI speaker merge respects cut.user & fenced annotations!
				upgraded.updateTurnSpeakersBatch(m2.id, [{ id: 't-h1', speaker: 'Alice' }], {
					source: 'user',
				})
				upgraded.updateTurnSpeakersBatch(m2.id, [{ id: 't-h1', speaker: '远端-2' }], {
					source: 'ai',
				})
				assert.equal(upgraded.getMeeting(m2.id)?.turns[0]?.speaker, 'Alice')
				// Scoped MCP PATCH update_turn preserves cut.user without wiping it!
				const hRev = upgraded.getMeetingRevisions(m2.id)?.transcriptRevision ?? 0
				upgraded.patchMeetingTranscript(m2.id, {
					ifMatchRevision: hRev,
					ops: [{ op: 'update_turn', turnId: 't-h1', patch: { text: '第一句修订。' } }],
				})
				const tlAfterPatch = upgraded.loadMeetingTimeline(m2.id)
				assert.ok(tlAfterPatch.clips.some((c) => c.kind === 'cut.user'))
				assert.ok(tlAfterPatch.clips.some((c) => c.kind === 'text.user'))
				assert.equal(tlAfterPatch.blocks[0]?.pieces.join(''), '第一句。')
				// Malformed v3 bundle or tampered turn text is rejected (never silently wiped or installed with contradictory SQL)
				const exp2 = upgraded.exportMeetingBundle(m2.id)!
				assert.throws(
					() =>
						upgraded.applyRemoteMeetingBundle(
							{ ...exp2, timelineLanes: null as unknown as typeof exp2.timelineLanes },
							1,
							'bad-sha',
						),
					/requires both timelineBlocks and timelineLanes/,
				)
				assert.throws(
					() =>
						upgraded.applyRemoteMeetingBundle(
							{ ...exp2, docs: null as unknown as typeof exp2.docs },
							1,
							'bad-sha-2',
						),
					/docs must be an array/,
				)
				assert.throws(
					() =>
						upgraded.applyRemoteMeetingBundle(
							{
								...exp2,
								turns: exp2.turns.map((t, i) => (i === 0 ? { ...t, text: '被篡改的文本' } : t)),
							},
							1,
							'bad-sha-3',
						),
					/projection diverges from stored turns/,
				)
			} finally {
				upgraded.close()
			}
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('persists resolved speaker overrides on cut.ai edits without drifting untouched cut.auto rows or breaking Sync v3 validation', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-sync-v3-proj-'))
		try {
			const vault = new WorkspaceVault(root)
			try {
				const mtg = vault.createMeeting({ title: 'Projection Consistency Test' })
				vault.admitLiveBlock(mtg.id, {
					block: {
						track: 'remote',
						seq: 1,
						region: 0,
						first: 0,
						pcm: [0, 16_000],
						pieces: ['Hello ', 'world.'],
						est: [
							[0, 8_000],
							[8_000, 16_000],
						],
					},
					autoPlan: {
						base: [0, 2],
						starts: [{ id: 't-001', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
					},
					projectedTurns: [
						{
							id: 't-001',
							at: '00:00',
							track: 'remote',
							speaker: '远端-1',
							text: 'Hello world.',
							startMs: 0,
							endMs: 1000,
							final: true,
						},
					],
				})
				vault.admitLiveBlock(mtg.id, {
					block: {
						track: 'remote',
						seq: 2,
						region: 0,
						first: 2,
						pcm: [16_000, 32_000],
						pieces: ['Second ', 'turn.'],
						est: [
							[16_000, 24_000],
							[24_000, 32_000],
						],
					},
					autoPlan: {
						base: [2, 4],
						starts: [{ id: 't-002', at: 2, voice: '远端-3', confidence: 0.9, flags: [] }],
					},
					projectedTurns: [
						{
							id: 't-002',
							at: '00:01',
							track: 'remote',
							speaker: '远端-3',
							text: 'Second turn.',
							startMs: 1000,
							endMs: 2000,
							final: true,
						},
					],
				})

				const rev = vault.getMeetingRevisions(mtg.id)?.transcriptRevision ?? 0
				const edited = vault.applyTimelineClipEdits(mtg.id, {
					source: 'ai',
					expectedRevision: rev,
					upserts: [
						{
							track: 'remote',
							kind: 'cut.ai',
							key: 'ai-0-2',
							basis: 'repair',
							value: {
								base: [0, 2],
								starts: [{ id: 't-001', at: 0, voice: '远端-1', confidence: 0.95, flags: [] }],
							},
						},
					],
					resolveSpeaker: ({ voice, speakerOverride }) => {
						if (speakerOverride?.trim()) return speakerOverride.trim()
						if (voice === '远端-1') return '远端-1 (Ramesh R)'
						if (voice === '远端-3') return '远端-3 (Frank Zhang)'
						return voice ?? '远端'
					},
				})
				assert.ok(edited)
				assert.equal(edited.turns[0]?.speaker, '远端-1 (Ramesh R)')
				// Untouched cut.auto row must NOT silently diverge from its stored lane clip
				assert.equal(edited.turns[1]?.speaker, '远端-3')

				// Exported Sync v3 bundle MUST pass normalizeIncomingBundleToV3 with zero projection drift
				const bundle = vault.exportMeetingBundle(mtg.id)
				assert.ok(bundle)
				const normalized = normalizeIncomingBundleToV3(bundle)
				assert.equal(normalized.turns[0]?.speaker, '远端-1 (Ramesh R)')
				assert.equal(normalized.turns[1]?.speaker, '远端-3')

				// Editing turn text via updateTurnsTextBatch without a new translation clears stale translation
				vault.updateTurnEnrichment(mtg.id, 't-002', { translation: '旧译文' })
				assert.equal(vault.getTurnById(mtg.id, 't-002')?.translation, '旧译文')
				vault.updateTurnsTextBatch(mtg.id, [{ id: 't-002', text: 'Second turn revised.' }])
				assert.equal(vault.getTurnById(mtg.id, 't-002')?.translation, undefined)
			} finally {
				vault.close()
			}
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('migrates Schema v13 to v14 idempotently and commits O(1) applyBatchCalibrationEdits with fences and multi-turn cut.ai parity', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-v14-cal-'))
		try {
			// 1. Seed a genuine Schema v13 database missing calibration_status/retry_count/owner
			const dbDir = join(root, '.roso')
			mkdirSync(dbDir, { recursive: true })
			const v13Vault = new WorkspaceVault(root)
			const seedMtg = v13Vault.createMeeting({ title: 'V13 Legacy Meeting', mode: 'remote' })
			v13Vault.close()

			const rawDb = new DatabaseSync(join(dbDir, 'roso.sqlite'))
			rawDb.exec('DROP TABLE meeting_capture_journal')
			rawDb.exec(`
				CREATE TABLE meeting_capture_journal (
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
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					PRIMARY KEY (meeting_id, track, region, lo_sample, hi_sample)
				);
			`)
			rawDb
				.prepare(
					`INSERT INTO meeting_capture_journal (
						meeting_id, track, region, lo_sample, hi_sample, window_hash,
						outcome, settled_to_sample, seq_start, seq_end, turn_ids_json,
						destination_policy, created_at, updated_at
					) VALUES (?, 'remote', 0, 0, 16000, 'h-legacy', 'committed', 16000, 1, 1, '[]', 'cloud_allowed', '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z')`,
				)
				.run(seedMtg.id)
			// Add a pre-v14 completed meeting with empty metadata '{}' and an asset clip (NO cloud sync blob):
			// v14 migration MUST NOT fabricate cloud_allowed for it!
			rawDb
				.prepare(
					`INSERT INTO meetings (
						id, title, scene, status, mode, languages, dir_name, translation_json,
						metadata_json, created_at, updated_at
					) VALUES ('mtg-v13-no-evidence', 'Legacy No Cloud Evidence', '技术评审', 'completed', 'remote', '["zh"]', 'legacy-no-ev', '{}', '{}', '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z')`,
				)
				.run()
			rawDb
				.prepare(
					`INSERT INTO meeting_timeline_lanes (meeting_id, track, lane, clip_key, basis, payload_json)
					 VALUES ('mtg-v13-no-evidence', 'remote', 'asset', 'asset', 'pcm', '{"samples":32000,"sampleRate":16000}')`,
				)
				.run()
			rawDb
				.prepare(
					`INSERT INTO sync_blobs (meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at)
					 VALUES ('mtg-v13-no-evidence', 'audio', 'remote', 'old-1s-sha', 'audio/wav', 32044, 'wav', 1, '', '2026-12-24T00:00:00Z')`,
				)
				.run()
			rawDb.exec('PRAGMA user_version = 13')
			rawDb.close()

			// Re-opening upgrades cleanly to v14 preserving existing rows with calibration_status='done'
			const vault = new WorkspaceVault(root)
			try {
				const st = vault.getCaptureJournalState(seedMtg.id)
				assert.equal(st.settledThrough.remote, 16_000)
				assert.equal(st.hasPendingCalibration, false)
				assert.equal(
					vault.isCloudAudioAllowedForMeeting('mtg-v13-no-evidence', {
						track: 'remote',
						wavSamples: 16_000,
					}),
					false,
					'v14 migration must not fabricate cloud_allowed without trusted historical cloud evidence',
				)

				// 2. Publish a single Take 0 block containing TWO turns + a third cited turn to test O(1) calibration + fences
				const mtg = vault.createMeeting({ title: 'O1 Calibration Parity', mode: 'remote' })
				const pub = vault.publishLiveBatchWindow(mtg.id, {
					track: 'remote',
					region: 0,
					loSample: 0,
					hiSample: 64_000,
					windowHash: 'h-take0',
					settledToSample: 64_000,
					destinationPolicy: 'cloud_allowed',
					calibrationStatus: 'pending',
					owner: 'realtime_take0',
					plans: [
						{
							track: 'remote',
							region: 0,
							pcm: [0, 64_000],
							pieces: ['raw1', 'raw2', 'raw3'],
							est: [
								[0, 20_000],
								[20_000, 42_000],
								[42_000, 64_000],
							],
							relativeStarts: [
								{ at: 0, voice: '远端-1', confidence: 0.7, flags: [] },
								{ at: 1, voice: '远端-2', confidence: 0.7, flags: [] },
								{ at: 2, voice: '远端-2', confidence: 0.7, flags: [] },
							],
							overlap: false,
							forcedCut: false,
						},
					],
				})
				assert.equal(pub.admittedRows.length, 3)
				const [row0, row1, row2] = pub.admittedRows

				// Cite row2 in an annotation so calibration MUST fence it off
				vault.upsertAnnotation({
					id: 'ann-fence',
					meetingId: mtg.id,
					scope: 'transcript',
					targetId: row2!.turnId,
					quote: 'raw3',
					note: 'keep raw3',
					status: 'pending',
					createdAt: '00:00:03',
				})

				// Calibrate all 3 rows in one batch, refining voices on BOTH row0 and row1 in the SAME block!
				const cal = vault.applyBatchCalibrationEdits(mtg.id, {
					updates: [
						{
							turnId: row0!.turnId,
							blockSeq: row0!.blockSeq,
							track: 'remote',
							base: row0!.base,
							pcm: row0!.pcm,
							pieces: ['第一句', '精校。'],
							times: [
								[0, 10_000],
								[10_000, 20_000],
							],
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							refinedVoice: '远端-3',
						},
						{
							turnId: row1!.turnId,
							blockSeq: row1!.blockSeq,
							track: 'remote',
							base: row1!.base,
							pcm: row1!.pcm,
							pieces: ['第二句', '精校。'],
							times: [
								[20_000, 31_000],
								[31_000, 42_000],
							],
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							refinedVoice: '远端-4',
						},
						{
							turnId: row2!.turnId,
							blockSeq: row2!.blockSeq,
							track: 'remote',
							base: row2!.base,
							pcm: row2!.pcm,
							pieces: ['不应覆盖被引用行'],
							times: [[42_000, 64_000]],
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
						},
					],
					journalWindows: [{ track: 'remote', region: 0, loSample: 0, hiSample: 64_000 }],
				})

				assert.equal(cal.updatedTurns.length, 2)
				assert.deepEqual(cal.skippedTurnIds, [row2!.turnId])
				assert.equal(vault.getCaptureJournalState(mtg.id).hasPendingCalibration, false)

				// Verify BOTH same-block cut.ai voice refinements survived AND SQL === composeTimeline() === Sync v3!
				const sqlTurns = vault.getMeeting(mtg.id)?.turns ?? []
				assert.equal(sqlTurns[0]?.text, '第一句精校。')
				assert.equal(sqlTurns[0]?.speaker, '远端-3')
				assert.equal(sqlTurns[1]?.text, '第二句精校。')
				assert.equal(sqlTurns[1]?.speaker, '远端-4')
				assert.equal(sqlTurns[2]?.text, 'raw3')

				const tl = vault.loadMeetingTimeline(mtg.id)
				const composed = composeTimeline(tl.blocks, tl.clips)
				assert.deepEqual(
					sqlTurns.map((t) => ({ id: t.id, speaker: t.speaker, text: t.text, refined: t.refined })),
					composed.map((t) => ({ id: t.id, speaker: t.speaker, text: t.text, refined: t.refined })),
				)
				const bundle = vault.exportMeetingBundle(mtg.id)
				assert.ok(bundle)
				assert.doesNotThrow(() => normalizeIncomingBundleToV3(bundle))

				// 3. Fail-closed cloud authorization checks (P0 #1), atomic nudge-group rollback (P1 #5),
				//    voice-change clearing stale speakerOverride (P1 #10), and clearing stale enrichments (P2 #16)
				assert.equal(
					vault.isCloudAudioAllowedForMeeting(mtg.id, {
						track: 'mic',
						loSample: 0,
						hiSample: 16_000,
					}),
					false,
					'missing track rows on journaled meeting must fail closed',
				)
				assert.equal(
					vault.isCloudAudioAllowedForMeeting(mtg.id, {
						track: 'mic',
						requireTrackAuthorization: true,
					}),
					false,
					'M4A-only check on unrecorded track of journaled meeting must fail closed',
				)
				const freshUnjournaled = vault.createMeeting({ title: 'No Journal', mode: 'remote' })
				assert.equal(
					vault.isCloudAudioAllowedForMeeting(freshUnjournaled.id, {
						track: 'remote',
						loSample: 0,
						hiSample: 16_000,
						requirePositiveJournal: true,
					}),
					false,
				)
				// Unresolved spans MUST fail closed for WAV, M4A, and explicit spans unless allowUnresolvedRecovery is set!
				vault.recordCaptureJournalOutcome(freshUnjournaled.id, {
					track: 'remote',
					region: 0,
					loSample: 0,
					hiSample: 16_000,
					windowHash: 'unres-span',
					outcome: 'unresolved',
					settledToSample: 16_000,
					destinationPolicy: 'cloud_allowed',
				})
				assert.equal(
					vault.isCloudAudioAllowedForMeeting(freshUnjournaled.id, {
						track: 'remote',
						wavSamples: 16_000,
					}),
					false,
				)
				assert.equal(
					vault.isCloudAudioAllowedForMeeting(freshUnjournaled.id, {
						track: 'remote',
						loSample: 0,
						hiSample: 16_000,
					}),
					false,
				)
				assert.equal(
					vault.isCloudAudioAllowedForMeeting(freshUnjournaled.id, {
						track: 'remote',
						requireTrackAuthorization: true,
					}),
					false,
				)
				assert.equal(
					vault.isCloudAudioAllowedForMeeting(freshUnjournaled.id, {
						track: 'remote',
						loSample: 0,
						hiSample: 16_000,
						allowUnresolvedRecovery: true,
					}),
					true,
				)

				const mtgNudge = vault.createMeeting({
					title: 'Atomic Nudge & Clear Enrichments',
					mode: 'remote',
				})
				const pub2 = vault.publishLiveBatchWindow(mtgNudge.id, {
					track: 'remote',
					region: 0,
					loSample: 0,
					hiSample: 48_000,
					windowHash: 'h-nudge',
					settledToSample: 48_000,
					destinationPolicy: 'cloud_allowed',
					calibrationStatus: 'pending',
					owner: 'realtime_take0',
					plans: [
						{
							track: 'remote',
							region: 0,
							pcm: [0, 48_000],
							pieces: ['a1', 'a2', 'a3'],
							est: [
								[0, 16_000],
								[16_000, 32_000],
								[32_000, 48_000],
							],
							relativeStarts: [
								{ at: 0, voice: '远端-1', speakerOverride: 'Alice', confidence: 0.7, flags: [] },
								{ at: 1, voice: '远端-1', confidence: 0.7, flags: [] },
								{ at: 2, voice: '远端-1', confidence: 0.7, flags: [] },
							],
							overlap: false,
							forcedCut: false,
						},
					],
				})
				const [n0, n1, n2] = pub2.admittedRows
				// Seed stale translation + paralinguistics on n0
				vault.updateTurnEnrichment(mtgNudge.id, n0!.turnId, {
					translation: 'stale translation',
					paralinguistics: {
						emotion: 'calm',
						emotionLabel: 'Calm',
						emotionConfidence: 0.9,
						conflictScore: 0.1,
						hesitationScore: 0.1,
						urgencyScore: 0.1,
					},
				})
				// Cite n2 in an annotation so nudgeGroup [n1, n2] MUST reject BOTH atomically!
				vault.upsertAnnotation({
					id: 'ann-n2',
					meetingId: mtgNudge.id,
					scope: 'transcript',
					targetId: n2!.turnId,
					quote: 'a3',
					note: 'pin n2',
					status: 'pending',
					createdAt: '00:00:02',
				})
				const cal2 = vault.applyBatchCalibrationEdits(mtgNudge.id, {
					updates: [
						{
							turnId: n0!.turnId,
							blockSeq: n0!.blockSeq,
							track: 'remote',
							base: n0!.base,
							pcm: [1_000, 15_000],
							pieces: ['updated a1'],
							times: [[1_000, 15_000]],
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							refinedVoice: '远端-2',
						},
						{
							turnId: n1!.turnId,
							blockSeq: n1!.blockSeq,
							track: 'remote',
							base: n1!.base,
							pcm: n1!.pcm,
							pieces: ['n1 borrowed from n2'],
							times: [n1!.pcm],
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							nudgeGroup: [n1!.turnId, n2!.turnId],
						},
						{
							turnId: n2!.turnId,
							blockSeq: n2!.blockSeq,
							track: 'remote',
							base: n2!.base,
							pcm: n2!.pcm,
							pieces: ['n2 remaining'],
							times: [n2!.pcm],
							provider: 'larky-mai',
							model: 'MAI-Transcribe-2.5',
							nudgeGroup: [n1!.turnId, n2!.turnId],
						},
					],
				})
				assert.equal(cal2.updatedTurns.length, 1)
				assert.deepEqual(cal2.skippedTurnIds, [n1!.turnId, n2!.turnId])
				const afterN0 = vault.getTurnById(mtgNudge.id, n0!.turnId)
				assert.equal(
					afterN0?.speaker,
					'远端-2',
					'voice change must drop stale speakerOverride Alice',
				)
				assert.equal(afterN0?.translation, undefined, 'text change must clear stale translation')
				assert.equal(
					afterN0?.paralinguistics,
					undefined,
					'timing change must clear stale paralinguistics',
				)
				assert.equal(
					vault.getTurnById(mtgNudge.id, n1!.turnId)?.text,
					'a2',
					'atomic nudge-group rollback keeps n1 untouched',
				)
			} finally {
				vault.close()
			}
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})
