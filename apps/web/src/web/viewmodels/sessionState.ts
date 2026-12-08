import type {
	MeetingMetadata,
	TranscriptTurn,
	TranslationSettings,
	WorkspaceBlock,
	WorkspaceDocument,
} from '../../shared/types.ts'

export interface MeetingSessionState {
	meetings: MeetingMetadata[]
	activeMeetingId: string | null
	turns: TranscriptTurn[]
	interimByTrack: Partial<Record<'mic' | 'remote', TranscriptTurn>>
	translation: TranslationSettings
	workspace: WorkspaceDocument
}

export type WorkspacePatchOp =
	| {
			op: 'append_node'
			nodeId: string
			timeLabel: string
			title: string
	  }
	| {
			op: 'add_block'
			nodeId: string
			block: WorkspaceBlock
	  }
	| {
			op: 'update_block'
			nodeId: string
			blockId: string
			content?: string
			items?: Array<{ text: string; checked?: boolean }>
	  }

export function createInitialSessionState(): MeetingSessionState {
	return {
		meetings: [],
		activeMeetingId: null,
		turns: [],
		interimByTrack: {},
		translation: {
			enabled: false,
			targetLang: 'zh-CN',
			scope: 'remote-only',
			skipSameLanguage: true,
		},
		workspace: {
			meetingId: '',
			revision: 0,
			executiveSummary: {
				overview: '',
				decisions: [],
				actionItems: [],
			},
			timelineNodes: [],
		},
	}
}

export function applyTranscriptTurn(
	state: MeetingSessionState,
	turn: TranscriptTurn,
): MeetingSessionState {
	if (!turn.final) {
		return {
			...state,
			interimByTrack: {
				...state.interimByTrack,
				[turn.track]: turn,
			},
		}
	}

	const nextInterim = { ...state.interimByTrack }
	delete nextInterim[turn.track]

	const existingIdx = state.turns.findIndex((t) => t.turnId === turn.turnId)
	const nextTurns =
		existingIdx >= 0
			? state.turns.map((t, idx) => (idx === existingIdx ? turn : t))
			: [...state.turns, turn]

	return {
		...state,
		turns: nextTurns,
		interimByTrack: nextInterim,
	}
}

export function applyWorkspacePatch(
	doc: WorkspaceDocument,
	patch: WorkspacePatchOp,
): { doc: WorkspaceDocument; rejectedReason?: string } {
	if (patch.op === 'append_node') {
		if (doc.timelineNodes.some((node) => node.nodeId === patch.nodeId)) {
			return { doc, rejectedReason: `Duplicate nodeId: ${patch.nodeId}` }
		}
		return {
			doc: {
				...doc,
				revision: doc.revision + 1,
				timelineNodes: [
					...doc.timelineNodes,
					{
						nodeId: patch.nodeId,
						timeLabel: patch.timeLabel,
						title: patch.title,
						lockedByUser: false,
						blocks: [],
					},
				],
			},
		}
	}

	const nodeIdx = doc.timelineNodes.findIndex((node) => node.nodeId === patch.nodeId)
	if (nodeIdx < 0) {
		return { doc, rejectedReason: `Missing nodeId: ${patch.nodeId}` }
	}
	const targetNode = doc.timelineNodes[nodeIdx]
	if (!targetNode) {
		return { doc, rejectedReason: `Missing nodeId: ${patch.nodeId}` }
	}

	if (patch.op === 'add_block') {
		const updatedNode = {
			...targetNode,
			blocks: [...targetNode.blocks, patch.block],
		}
		return {
			doc: {
				...doc,
				revision: doc.revision + 1,
				timelineNodes: doc.timelineNodes.map((n, i) => (i === nodeIdx ? updatedNode : n)),
			},
		}
	}

	if (targetNode.lockedByUser) {
		return { doc, rejectedReason: `Node ${patch.nodeId} is locked by user` }
	}

	const blockIdx = targetNode.blocks.findIndex((b) => b.blockId === patch.blockId)
	if (blockIdx < 0) {
		return { doc, rejectedReason: `Missing blockId: ${patch.blockId}` }
	}
	const existing = targetNode.blocks[blockIdx]
	if (!existing) {
		return { doc, rejectedReason: `Missing blockId: ${patch.blockId}` }
	}
	if (existing.lockedByUser) {
		return { doc, rejectedReason: `Block ${patch.blockId} is locked by user` }
	}

	let updatedBlock: WorkspaceBlock = existing
	if (existing.type === 'markdown' && patch.content !== undefined) {
		updatedBlock = { ...existing, content: patch.content, revision: existing.revision + 1 }
	} else if (existing.type === 'list' && patch.items !== undefined) {
		updatedBlock = { ...existing, items: patch.items, revision: existing.revision + 1 }
	}

	const updatedNode = {
		...targetNode,
		blocks: targetNode.blocks.map((b, i) => (i === blockIdx ? updatedBlock : b)),
	}
	return {
		doc: {
			...doc,
			revision: doc.revision + 1,
			timelineNodes: doc.timelineNodes.map((n, i) => (i === nodeIdx ? updatedNode : n)),
		},
	}
}
