export type AudioTrack = 'mic' | 'remote'

export type MeetingScenario = 'general' | 'tech-review' | 'one-on-one' | 'standup' | 'life'

export type MeetingStatus = 'pre' | 'live' | 'completed'

export interface TranslationSettings {
	enabled: boolean
	targetLang: string
	scope: 'remote-only' | 'all'
	skipSameLanguage: boolean
}

export interface TranscriptTurn {
	turnId: string
	track: AudioTrack
	speakerLabel: string
	text: string
	translation?: string
	startMs: number
	endMs: number
	final: boolean
	highlighted?: boolean
	note?: string
}

export interface ActionItem {
	id: string
	text: string
	owner?: string
	done: boolean
}

export type WorkspaceBlock =
	| {
			blockId: string
			type: 'markdown'
			content: string
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }
	| {
			blockId: string
			type: 'list'
			style: 'bullet' | 'ordered' | 'checklist'
			items: Array<{ text: string; checked?: boolean }>
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }
	| {
			blockId: string
			type: 'diagram'
			syntax: 'mermaid'
			code: string
			caption?: string
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }
	| {
			blockId: string
			type: 'wireframe'
			title: string
			layout: Record<string, unknown>
			anchors: string[]
			authoredBy: 'ai' | 'user'
			lockedByUser: boolean
			revision: number
	  }

export interface TimelineNode {
	nodeId: string
	timeLabel: string
	title: string
	lockedByUser: boolean
	blocks: WorkspaceBlock[]
}

export interface WorkspaceDocument {
	meetingId: string
	revision: number
	executiveSummary: {
		overview: string
		decisions: string[]
		actionItems: ActionItem[]
	}
	timelineNodes: TimelineNode[]
}

export interface MeetingMetadata {
	id: string
	title: string
	scenario: MeetingScenario
	status: MeetingStatus
	createdAt: string
	updatedAt: string
	dirName: string
	translation: TranslationSettings
}
