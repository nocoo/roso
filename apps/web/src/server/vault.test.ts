import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { WorkspaceVault } from './vault.ts'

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
			})
			assert.equal(vault.getMeeting(child.id)?.languages, 'English')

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
})
