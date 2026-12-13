import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getSceneLabel, getSceneTemplate } from './sceneTemplates.ts'
import { MEETING_SCENES, type WorkspaceDocument } from './types.ts'
import {
	formatClock,
	formatDefaultMeetingTitle,
	formatDuration,
	parseGlossaryMarkdown,
	serializeContextToMarkdown,
	serializeGlossaryMarkdown,
	serializeNotesToMarkdown,
	serializeTranscriptToMarkdown,
	serializeWorkspaceToMarkdown,
} from './workspaceMarkdown.ts'

describe('workspaceMarkdown serializers', () => {
	it('formats clocks, durations, and glossary markdown cleanly', () => {
		assert.equal(formatClock(125), '00:02:05')
		assert.equal(formatClock(-5), '00:00:00')
		assert.equal(formatDefaultMeetingTitle(new Date(2026, 11, 8, 10, 52)), '2026-12-08 10:52 会议')
		assert.equal(formatDuration(0), '0 分钟')
		assert.equal(formatDuration(180), '3 分钟')

		const md = serializeGlossaryMarkdown(['Rosō', 'Magpie', 'Rosō', '  '])
		assert.deepEqual(parseGlossaryMarkdown(md), ['Rosō', 'Magpie'])
	})

	it('serializes empty and populated workspace documents', () => {
		const emptyDoc: WorkspaceDocument = {
			meetingId: 'm-1',
			revision: 1,
			executiveSummary: { overview: '', decisions: [], actions: [] },
			entities: [],
			timelineNodes: [],
		}
		const emptyMd = serializeWorkspaceToMarkdown(emptyDoc)
		assert.match(emptyMd, /_暂无总览_/)
		assert.match(emptyMd, /_暂无待办_/)
		assert.match(emptyMd, /_等待 AI 周期性梳理结构\.\.\._/)

		const fullDoc: WorkspaceDocument = {
			meetingId: 'm-2',
			revision: 3,
			executiveSummary: {
				overview: 'Aligned on dual-engine MAI.',
				decisions: ['Route MAI traffic via Larky Gateway'],
				actions: [
					{ id: 'a-1', text: 'Wire MAI 2.5', owner: '我', done: false },
					{ id: 'a-2', text: 'Ship UI', done: true },
				],
			},
			entities: [
				{
					id: 'ent-01',
					name: '刘伟',
					kind: 'person',
					aliases: ['刘为'],
					speakerLabel: '远端-1',
					relation: '负责 OMTS',
				},
			],
			timelineNodes: [
				{
					id: 'node-01',
					time: '14:00 - 14:10',
					title: 'Architecture',
					blocks: [
						{
							id: 'b-1',
							type: 'markdown',
							content: 'Daemon streams audio.',
							anchors: ['t-1'],
							revision: 1,
						},
						{
							id: 'b-2',
							type: 'list',
							style: 'ordered',
							items: [{ text: 'Step A' }, { text: 'Step B' }],
							anchors: [],
							revision: 1,
						},
						{
							id: 'b-3',
							type: 'list',
							style: 'checklist',
							items: [
								{ text: 'Checked', checked: true },
								{ text: 'Pending', checked: false },
							],
							anchors: [],
							revision: 1,
						},
						{
							id: 'b-4',
							type: 'list',
							style: 'bullet',
							items: [{ text: 'Bullet' }],
							anchors: [],
							revision: 1,
						},
						{
							id: 'b-5',
							type: 'diagram',
							caption: 'Pipeline',
							code: '',
							steps: ['Mic', 'Daemon', 'Vault'],
							anchors: ['t-2'],
							revision: 2,
						},
						{
							id: 'b-6',
							type: 'wireframe',
							title: 'Split View',
							layout: { cols: 3 },
							anchors: [],
							revision: 1,
						},
					],
				},
			],
		}

		const md = serializeWorkspaceToMarkdown(fullDoc)
		assert.match(md, /## 关键决策/)
		assert.match(md, /## 人物与名称/)
		assert.match(md, /\*\*刘伟\*\* \(person · 说话人: 远端-1 · 别名: 刘为\) — 负责 OMTS/)
		assert.match(md, /- \[ \] Wire MAI 2\.5 \(@我\)/)
		assert.match(md, /1\. Step A/)
		assert.match(md, /- \[x\] Checked/)
		assert.match(md, /```mermaid/)
		assert.match(md, /_Pipeline_/)
		assert.match(md, /```wireframe/)
	})

	it('serializes transcript, notes, and context markdown', () => {
		const transcriptMd = serializeTranscriptToMarkdown('Sync', [
			{
				id: 'turn-1',
				at: '00:00:10',
				track: 'remote',
				speaker: '远端-1',
				text: 'Hello Roso',
				translation: '你好 Roso',
				startMs: 10000,
				endMs: 12000,
				final: true,
			},
		])
		assert.match(transcriptMd, /> 译：你好 Roso/)

		const notesMd = serializeNotesToMarkdown('Sync', {
			overview: 'Done',
			decisions: ['D1'],
			actions: [{ id: 'a1', text: 'Act', owner: 'Lena', done: true }],
			risks: ['Network jitter'],
			chapters: [{ at: 0, label: 'Intro' }],
		})
		assert.match(notesMd, /1\. D1/)
		assert.match(notesMd, /- \[x\] Act \(@Lena\)/)
		assert.match(notesMd, /Network jitter/)

		const emptyNotes = serializeNotesToMarkdown('Empty', {
			overview: '',
			decisions: [],
			actions: [],
			risks: [],
			chapters: [],
		})
		assert.match(emptyNotes, /_暂无决策_/)

		const ctxMd = serializeContextToMarkdown({
			title: 'Sync',
			scene: '技术评审',
			agenda: '1. Storage',
			parentTitle: 'Prev Sync',
			annotations: [
				{
					id: 'n1',
					meetingId: 'm1',
					scope: 'transcript',
					targetId: 'turn-1',
					quote: 'Magpy',
					note: '是 Magpie 不是 Magpy',
					status: 'applied',
					result: 'fixed',
					createdAt: '00:01:00',
				},
			],
		})
		assert.match(ctxMd, /关联前序会议：Prev Sync/)
		assert.match(ctxMd, /是 Magpie 不是 Magpy/)
	})

	it('resolves tailored scene templates across all meeting scenes in zh and en', () => {
		for (const scene of MEETING_SCENES) {
			const tpl = getSceneTemplate(scene)
			assert.ok(tpl.overviewTitle.length > 0)
			assert.ok(tpl.promptGuidance.length > 0)
			const tplEn = getSceneTemplate(scene, 'en')
			assert.ok(tplEn.overviewTitle.length > 0)
			assert.ok(tplEn.promptGuidance.length > 0)
			assert.ok(getSceneLabel(scene, 'en').length > 0)
		}
		assert.equal(getSceneTemplate('学习课程').showActions, false)
		assert.equal(getSceneTemplate('学习课程').overviewTitle, '课程摘要')
		assert.equal(getSceneTemplate('学习课程').decisionsTitle, '核心知识点')
		assert.equal(getSceneTemplate('讲座').showActions, false)
		assert.equal(getSceneTemplate('医疗问诊').actionsTitle, '用药与复查事项')
		assert.equal(getSceneTemplate('技术评审').actionsTitle, 'Action Items')
		assert.equal(getSceneTemplate('未知场景').overviewTitle, '全局总览')

		assert.equal(getSceneLabel('技术评审', 'en'), 'Tech Review')
		assert.equal(getSceneLabel('未知场景', 'en'), '未知场景')
		assert.equal(getSceneTemplate('学习课程', 'en').overviewTitle, 'Course Summary')
		assert.equal(getSceneTemplate('学习课程', 'en').showActions, false)
		assert.equal(getSceneTemplate('医疗问诊', 'en').actionsTitle, 'Medication & Follow-up')
		assert.equal(getSceneTemplate('未知场景', 'en').overviewTitle, 'Executive Overview')
	})
})
