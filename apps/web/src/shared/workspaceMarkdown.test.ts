import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { WorkspaceDocument } from './types.ts'
import { serializeWorkspaceToMarkdown } from './workspaceMarkdown.ts'

describe('serializeWorkspaceToMarkdown', () => {
	it('serializes empty workspace with placeholder sections', () => {
		const doc: WorkspaceDocument = {
			meetingId: 'm-1',
			revision: 1,
			executiveSummary: {
				overview: '',
				decisions: [],
				actionItems: [],
			},
			timelineNodes: [],
		}

		const md = serializeWorkspaceToMarkdown(doc)
		assert.match(md, /# 全局总览/)
		assert.match(md, /_暂无总览_/)
		assert.match(md, /_暂无待办_/)
		assert.match(md, /_等待 AI 周期性梳理结构\.\.\._/)
	})

	it('serializes decisions, action items, timeline nodes, lists, diagrams, and wireframes', () => {
		const doc: WorkspaceDocument = {
			meetingId: 'm-2',
			revision: 4,
			executiveSummary: {
				overview: 'Aligned on dual-track audio and Markdown-first storage.',
				decisions: ['Keep user workspace as first-class source of truth'],
				actionItems: [
					{ id: 'a-1', text: 'Implement mic + system audio split', owner: 'me', done: false },
					{ id: 'a-2', text: 'Document base-ci slots', done: true },
				],
			},
			timelineNodes: [
				{
					nodeId: 'node-01',
					timeLabel: '14:00 - 14:10',
					title: 'Architecture',
					lockedByUser: true,
					blocks: [
						{
							blockId: 'blk-1',
							type: 'markdown',
							content: 'Local daemon orchestrates STT and Workspace tools.',
							anchors: ['turn-001', 'turn-002'],
							authoredBy: 'ai',
							lockedByUser: false,
							revision: 2,
						},
						{
							blockId: 'blk-2',
							type: 'list',
							style: 'ordered',
							items: [{ text: 'Helper' }, { text: 'Daemon' }],
							anchors: [],
							authoredBy: 'user',
							lockedByUser: true,
							revision: 1,
						},
						{
							blockId: 'blk-3',
							type: 'list',
							style: 'checklist',
							items: [{ text: 'Verify dual track', checked: true }],
							anchors: ['turn-003'],
							authoredBy: 'ai',
							lockedByUser: false,
							revision: 1,
						},
						{
							blockId: 'blk-4',
							type: 'list',
							style: 'bullet',
							items: [{ text: 'Non-invasive capture' }],
							anchors: [],
							authoredBy: 'ai',
							lockedByUser: false,
							revision: 1,
						},
						{
							blockId: 'blk-5',
							type: 'diagram',
							syntax: 'mermaid',
							code: 'flowchart LR\n  Mic --> Daemon',
							caption: 'Audio path',
							anchors: ['turn-004'],
							authoredBy: 'ai',
							lockedByUser: false,
							revision: 1,
						},
						{
							blockId: 'blk-6',
							type: 'wireframe',
							title: 'Live Split Layout',
							layout: { columns: ['Transcript', 'Workspace', 'Copilot'] },
							anchors: ['turn-005'],
							authoredBy: 'ai',
							lockedByUser: false,
							revision: 1,
						},
					],
				},
			],
		}

		const md = serializeWorkspaceToMarkdown(doc)
		assert.match(md, /## 关键决策/)
		assert.match(md, /- \[ \] Implement mic \+ system audio split \(@me\)/)
		assert.match(md, /- \[x\] Document base-ci slots/)
		assert.match(md, /### 14:00 - 14:10 · Architecture \{#node-01\}/)
		assert.match(md, /<!-- roso:node id=node-01 locked=true -->/)
		assert.match(md, /1\. Helper/)
		assert.match(md, /- \[x\] Verify dual track/)
		assert.match(md, /```mermaid/)
		assert.match(md, /_Audio path_/)
		assert.match(md, /```wireframe/)
		assert.match(md, /"Transcript"/)
	})
})
