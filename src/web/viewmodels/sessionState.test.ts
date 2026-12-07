import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	applyTranscriptTurn,
	applyWorkspacePatch,
	createInitialSessionState,
} from './sessionState.ts'

describe('sessionState ViewModel logic', () => {
	it('merges interim and committed transcript turns per track without cross-track clobbering', () => {
		let state = createInitialSessionState()
		assert.equal(state.translation.enabled, false)

		state = applyTranscriptTurn(state, {
			turnId: 't-1',
			track: 'mic',
			speakerLabel: 'Me',
			text: 'Drafting...',
			startMs: 0,
			endMs: 300,
			final: false,
		})
		assert.equal(state.turns.length, 0)
		assert.equal(state.interimByTrack.mic?.text, 'Drafting...')

		state = applyTranscriptTurn(state, {
			turnId: 't-1',
			track: 'mic',
			speakerLabel: 'Me',
			text: 'Finalized thought',
			startMs: 0,
			endMs: 900,
			final: true,
		})
		assert.equal(state.interimByTrack.mic, undefined)
		assert.equal(state.turns.length, 1)

		state = applyTranscriptTurn(state, {
			turnId: 't-1',
			track: 'mic',
			speakerLabel: 'Me',
			text: 'Finalized thought (edited)',
			startMs: 0,
			endMs: 900,
			final: true,
		})
		assert.equal(state.turns.length, 1)
		assert.equal(state.turns[0]?.text, 'Finalized thought (edited)')
	})

	it('applies AI workspace patches and blocks edits to user-locked nodes or blocks', () => {
		let doc = createInitialSessionState().workspace

		const appendRes = applyWorkspacePatch(doc, {
			op: 'append_node',
			nodeId: 'node-1',
			timeLabel: '14:00',
			title: 'Kickoff',
		})
		assert.equal(appendRes.rejectedReason, undefined)
		doc = appendRes.doc

		const dupRes = applyWorkspacePatch(doc, {
			op: 'append_node',
			nodeId: 'node-1',
			timeLabel: '14:00',
			title: 'Duplicate',
		})
		assert.match(dupRes.rejectedReason ?? '', /Duplicate nodeId/)

		const missingNodeRes = applyWorkspacePatch(doc, {
			op: 'add_block',
			nodeId: 'missing',
			block: {
				blockId: 'b-0',
				type: 'markdown',
				content: 'x',
				anchors: [],
				authoredBy: 'ai',
				lockedByUser: false,
				revision: 1,
			},
		})
		assert.match(missingNodeRes.rejectedReason ?? '', /Missing nodeId/)

		const addMarkdown = applyWorkspacePatch(doc, {
			op: 'add_block',
			nodeId: 'node-1',
			block: {
				blockId: 'b-1',
				type: 'markdown',
				content: 'Initial bullet',
				anchors: ['t-1'],
				authoredBy: 'ai',
				lockedByUser: false,
				revision: 1,
			},
		})
		doc = addMarkdown.doc

		const addList = applyWorkspacePatch(doc, {
			op: 'add_block',
			nodeId: 'node-1',
			block: {
				blockId: 'b-2',
				type: 'list',
				style: 'checklist',
				items: [{ text: 'First', checked: false }],
				anchors: [],
				authoredBy: 'user',
				lockedByUser: true,
				revision: 1,
			},
		})
		doc = addList.doc

		const updateOk = applyWorkspacePatch(doc, {
			op: 'update_block',
			nodeId: 'node-1',
			blockId: 'b-1',
			content: 'Enriched summary',
		})
		assert.equal(updateOk.rejectedReason, undefined)
		assert.equal(
			updateOk.doc.timelineNodes[0]?.blocks[0]?.type === 'markdown'
				? updateOk.doc.timelineNodes[0].blocks[0].content
				: '',
			'Enriched summary',
		)

		const updateLockedBlock = applyWorkspacePatch(updateOk.doc, {
			op: 'update_block',
			nodeId: 'node-1',
			blockId: 'b-2',
			items: [{ text: 'Overwrite', checked: true }],
		})
		assert.match(updateLockedBlock.rejectedReason ?? '', /locked by user/)

		const updateMissingBlock = applyWorkspacePatch(updateOk.doc, {
			op: 'update_block',
			nodeId: 'node-1',
			blockId: 'nope',
			content: 'x',
		})
		assert.match(updateMissingBlock.rejectedReason ?? '', /Missing blockId/)

		const listUpdateOk = applyWorkspacePatch(
			{
				...updateOk.doc,
				timelineNodes: updateOk.doc.timelineNodes.map((n) => ({
					...n,
					blocks: n.blocks.map((b) => (b.blockId === 'b-2' ? { ...b, lockedByUser: false } : b)),
				})),
			},
			{
				op: 'update_block',
				nodeId: 'node-1',
				blockId: 'b-2',
				items: [{ text: 'Updated', checked: true }],
			},
		)
		assert.equal(listUpdateOk.rejectedReason, undefined)

		const lockedNodeDoc = {
			...listUpdateOk.doc,
			timelineNodes: listUpdateOk.doc.timelineNodes.map((n) => ({ ...n, lockedByUser: true })),
		}
		const updateLockedNode = applyWorkspacePatch(lockedNodeDoc, {
			op: 'update_block',
			nodeId: 'node-1',
			blockId: 'b-1',
			content: 'Blocked',
		})
		assert.match(updateLockedNode.rejectedReason ?? '', /Node node-1 is locked/)
	})
})
