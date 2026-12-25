import {
	applyActionStatusTarget,
	isActionOpen,
	normalizeActionStatusTarget,
} from '../../shared/actionStatus.ts'
import type {
	ActionStatusFilter,
	ActionStatusPatch,
	AggregatedActionItem,
	AudioIntelHealth,
	AudioTrack,
	BatchActionStatusPatch,
	CANDY_AVATAR_TONES,
	CloudSyncDevice,
	CloudSyncOverviewPayload,
	CloudSyncStatus,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	LiveWsEvent,
	MeetingAttendance,
	MeetingAttendee,
	MeetingAudioInfo,
	MeetingDetail,
	MeetingDocKind,
	MeetingDocRecord,
	MeetingDocSummary,
	MeetingLiveTranslateState,
	MeetingScene,
	MeetingSeries,
	MeetingSummary,
	MeetingUsageSummary,
	PersonProfile,
	PluginManifest,
	PluginRunRecord,
	PluginScope,
	PublicAppSettings,
	ReasoningEffort,
	RecordingMode,
	StatsRange,
	TagColor,
	TranscriptTurn,
	TranslationSettings,
	UpdateMeetingLiveTranslateInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	VaultSearchHit,
	WorkspaceDocument,
	WorkspaceEntity,
	WorkspaceTag,
	WorkspaceUsageStats,
} from '../../shared/types.ts'
import { compileWhiteboardBoard } from '../../shared/whiteboard/layout.ts'
import {
	WHITEBOARD_ENGINE_VERSION,
	WHITEBOARD_SCHEMA_VERSION,
	WHITEBOARD_VIEWER_ID,
	type WhiteboardArtifact,
} from '../../shared/whiteboard/types.ts'
import { filterMeetingsForView } from '../viewmodels/sessionState.ts'
import type {
	BootstrapWorkspacePayload,
	ConnectionTestTarget,
	LiveEventStreamHandlers,
	LiveHealthPayload,
	MeetingTransportPort,
	SaveSettingsPatch,
	SpeakerOverrideInput,
	SpeakerOverrideResult,
	UpdatePersonPayload,
	UpsertPersonPayload,
} from './types.d.ts'

const CANDY_TONES: ReadonlyArray<(typeof CANDY_AVATAR_TONES)[number]> = [
	'berry',
	'peach',
	'honey',
	'mint',
	'sky',
	'cobalt',
	'lavender',
	'orchid',
	'lime',
	'coral',
]

function formatMsClock(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000))
	const mins = Math.floor(totalSec / 60)
	const secs = totalSec % 60
	return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function toSummary(detail: MeetingDetail): MeetingSummary {
	const {
		turns: _t,
		workspace: _w,
		annotations: _a,
		notes: _n,
		docs: _docs,
		pluginRuns: _p,
		hasAudio: _ha,
		rosoProgress: _rp,
		...summary
	} = detail
	return summary
}

export interface ExtremeWorkloadOptions {
	turnCount?: number
	entityCount?: number
	glossaryCount?: number
	peopleCount?: number
	meetingCount?: number
	liveStatus?: boolean
}

export interface ExtremeWorkloadFixture {
	meetings: MeetingDetail[]
	people: PersonProfile[]
	tags: WorkspaceTag[]
	series: MeetingSeries[]
	glossary: string[]
	primaryMeetingId: string
}

export function createExtremeWorkloadFixture(
	options?: ExtremeWorkloadOptions,
): ExtremeWorkloadFixture {
	const turnCount = options?.turnCount ?? 2_000
	const entityCount = options?.entityCount ?? 100
	const glossaryCount = options?.glossaryCount ?? 200
	const peopleCount = options?.peopleCount ?? 100
	const meetingCount = options?.meetingCount ?? 24
	const liveStatus = options?.liveStatus ?? true
	const baseIso = '2026-12-21T06:00:00.000Z'

	const tags: WorkspaceTag[] = [
		{ id: 'tag-arch', name: 'Architecture', color: 'violet', sortOrder: 0, createdAt: baseIso },
		{ id: 'tag-perf', name: 'Performance', color: 'teal', sortOrder: 1, createdAt: baseIso },
		{ id: 'tag-one-one', name: 'One-One', color: 'amber', sortOrder: 2, createdAt: baseIso },
	]
	const series: MeetingSeries[] = [
		{
			id: 'ser-arch',
			name: 'Architecture Weekly',
			color: 'violet',
			description: 'Core platform architecture and performance review',
			createdAt: baseIso,
			updatedAt: baseIso,
		},
		{
			id: 'ser-em',
			name: 'EM Weekly',
			color: 'blue',
			description: 'Engineering management sync',
			createdAt: baseIso,
			updatedAt: baseIso,
		},
	]

	const people: PersonProfile[] = Array.from({ length: peopleCount }, (_, idx) => {
		const n = idx + 1
		return {
			id: `person-${String(n).padStart(3, '0')}`,
			name: `Participant ${n}`,
			aliases: [`P${n}`, `Speaker-${n}`],
			title: idx % 3 === 0 ? 'Principal Architect' : idx % 3 === 1 ? 'Staff Engineer' : 'Tech Lead',
			background: `Owns subsystem shard #${n} and latency SLOs.`,
			email: `participant${n}@hexly.ai`,
			color: CANDY_TONES[idx % CANDY_TONES.length],
			meetingCount: 3,
			createdAt: baseIso,
			updatedAt: baseIso,
		}
	})

	const glossary = Array.from(
		{ length: glossaryCount },
		(_, idx) => `HyperToken${String(idx + 1).padStart(3, '0')}`,
	)

	const entities: WorkspaceEntity[] = Array.from({ length: entityCount }, (_, idx) => {
		const n = idx + 1
		const isPerson = idx < 12
		return {
			id: `ent-${String(n).padStart(3, '0')}`,
			name: isPerson ? `Participant ${n}` : `Subsystem-${n}`,
			kind: isPerson ? 'person' : 'project',
			aliases: isPerson ? [`远端-${n}`] : [`Sub-${n}`],
			...(isPerson ? { speakerLabel: `远端-${n}` } : {}),
			relation: isPerson ? 'Core speaker' : 'Performance critical module',
		}
	})

	const turns: TranscriptTurn[] = Array.from({ length: turnCount }, (_, idx) => {
		const startMs = idx * 1800
		const endMs = startMs + 1500
		const isMic = idx % 5 === 0
		const spkIdx = (idx % 12) + 1
		const termA = glossary[idx % glossary.length] ?? 'MVVM'
		const termB = glossary[(idx * 7) % glossary.length] ?? 'SQLite'
		return {
			id: `t-${String(idx + 1).padStart(4, '0')}`,
			at: formatMsClock(startMs),
			track: isMic ? 'mic' : 'remote',
			speaker: isMic ? '我' : `远端-${spkIdx} (Participant ${spkIdx})`,
			text: `Turn ${idx + 1}: Reviewing ${termA} frame budget and ${termB} virtualized viewport isolation so UI stays O(1) under burst loads.`,
			...(idx % 4 === 0
				? {
						translation: `第 ${idx + 1} 轮：复盘 ${termA} 帧预算与 ${termB} 虚拟视口隔离，确保高并发下界面保持 O(1)。`,
					}
				: {}),
			...(idx % 6 === 0
				? {
						paralinguistics: {
							emotion: 'calm',
							emotionLabel: 'Calm / Neutral',
							emotionConfidence: 0.92,
							conflictScore: 0.05,
							hesitationScore: 0.08,
							urgencyScore: idx % 18 === 0 ? 0.72 : 0.14,
						},
					}
				: {}),
			startMs,
			endMs,
			final: true,
			refined: idx % 2 === 0,
			...(idx % 15 === 0 ? { overlap: true } : {}),
		}
	})

	const attendees: MeetingAttendee[] = people.slice(0, Math.min(12, people.length)).map((p) => ({
		personId: p.id,
		name: p.name,
		title: p.title,
		background: p.background,
		email: p.email,
	}))

	const primaryId = 'mtg-offline-primary'
	const workspace: WorkspaceDocument = {
		meetingId: primaryId,
		revision: 12,
		executiveSummary: {
			overview:
				'Full-stack 1/3 resource budget and strict standalone MVVM isolation verified under extreme synthetic load.',
			decisions: [
				'Decouple frontend ViewModels behind MeetingTransportPort with OfflineStandaloneTransport',
				'Bound DOM row count via VirtualHeightIndex and single delegated speaker overlay host',
			],
			actions: [
				{
					id: 'act-1',
					text: 'Ship virtualized transcript viewport',
					owner: 'Participant 1',
					done: false,
				},
				{
					id: 'act-2',
					text: 'Enforce offline torture perf gate in CI',
					owner: 'Participant 2',
					done: true,
				},
			],
		},
		entities,
		timelineNodes: Array.from({ length: 18 }, (_, nIdx) => ({
			id: `node-${nIdx + 1}`,
			time: formatMsClock(nIdx * 180_000),
			title: `Phase ${nIdx + 1}: Architecture & Frame Budget Checkpoint`,
			blocks: [
				{
					id: `blk-${nIdx + 1}`,
					type: 'list',
					style: 'bullet',
					items: [
						{ text: `Validated shard ${nIdx + 1} bounded latency under burst ingress` },
						{ text: 'Zero direct fetch/WebSocket coupling in React Views or ViewModels' },
					],
					anchors: [],
					revision: 1,
				},
			],
		})),
	}

	const primaryDocContent = `# Architecture Brief\n\n${'Detailed pre-meeting performance specification.\n'.repeat(120)}`
	const primaryDetail: MeetingDetail = {
		id: primaryId,
		title: 'Rosō Extreme MVVM Performance Review',
		scene: '技术评审',
		status: liveStatus ? 'live' : 'completed',
		mode: 'dual',
		languages: '中英',
		dirName: '2026-12-21_roso-extreme-mvvm',
		seriesId: 'ser-arch',
		seriesName: 'Architecture Weekly',
		seriesColor: 'violet',
		tagIds: ['tag-arch', 'tag-perf'],
		agenda: '1. Standalone MVVM boundary\n2. Virtualized transcript\n3. 1/3 resource target',
		description: '极端工况离线基准：虚拟滚动、帧预算合并队列与零后端独立运行验证',
		durationSec: Math.max(60, Math.round(turnCount * 1.8)),
		turnCount: turns.length,
		artifactCount: 1,
		snippet: turns[turns.length - 1]?.text.slice(0, 90) ?? '',
		overview: workspace.executiveSummary.overview,
		decisions: workspace.executiveSummary.decisions,
		translation: { enabled: true, targetLang: 'zh', scope: 'remote' },
		attendees,
		metaRevision: 2,
		transcriptRevision: turns.length,
		notesRevision: 1,
		workspaceRevision: workspace.revision,
		docSlugs: ['arch-context', 'deep-report'],
		createdAt: baseIso,
		updatedAt: baseIso,
		turns,
		workspace,
		annotations: [
			{
				id: 'ann-1',
				meetingId: primaryId,
				scope: 'workspace',
				targetId: 'node-1',
				quote: 'Frame Budget Checkpoint',
				note: 'Ensure p95 frame drain stays under 2.5ms',
				status: 'applied',
				result: 'Added explicit p95 < 2.5ms assertion to offline perf gate.',
				createdAt: baseIso,
			},
		],
		notes: {
			overview: workspace.executiveSummary.overview,
			decisions: workspace.executiveSummary.decisions,
			actions: workspace.executiveSummary.actions,
			risks: ['Unbounded DOM growth if virtualization is bypassed'],
			chapters: [
				{ at: 0, label: 'MVVM Transport Isolation' },
				{ at: 120, label: 'Virtualized Transcript & Overlay Host' },
			],
		},
		docs: [
			{
				meetingId: primaryId,
				slug: 'arch-context',
				kind: 'context',
				title: 'Pre-Meeting Architecture Brief',
				content: primaryDocContent,
				byteLength: primaryDocContent.length,
				revision: 1,
				source: 'offline-seed',
				sortOrder: 0,
				createdAt: baseIso,
				updatedAt: baseIso,
			},
		],
		pluginRuns: [],
		hasAudio: { mic: false, remote: false },
	}

	const meetings: MeetingDetail[] = [primaryDetail]
	for (let m = 1; m < meetingCount; m++) {
		const id = `mtg-offline-${String(m + 1).padStart(3, '0')}`
		const isPre = m <= 2
		const scheduledStart = isPre ? new Date(Date.now() + m * 3_600_000).toISOString() : undefined
		const scheduledEnd = isPre
			? new Date(Date.now() + m * 3_600_000 + 1_800_000).toISOString()
			: undefined
		const secondaryDocContent = `${'Large document body retained only on detail view.\n'.repeat(256)}`
		meetings.push({
			id,
			title: isPre ? `Upcoming Design Sync #${m}` : `Completed Sprint Review #${m}`,
			scene: m % 2 === 0 ? '周会' : '技术评审',
			status: isPre ? 'pre' : 'completed',
			mode: 'dual',
			languages: '中英',
			dirName: `2026-12-${String((m % 20) + 1).padStart(2, '0')}_meeting-${m}`,
			seriesId: m % 2 === 0 ? 'ser-em' : 'ser-arch',
			seriesName: m % 2 === 0 ? 'EM Weekly' : 'Architecture Weekly',
			seriesColor: m % 2 === 0 ? 'blue' : 'violet',
			tagIds: [m % 2 === 0 ? 'tag-one-one' : 'tag-perf'],
			agenda: 'Review sprint milestones and action items',
			description: `Archive meeting #${m} for standalone offline browsing`,
			durationSec: isPre ? 0 : 1800,
			turnCount: isPre ? 0 : 4,
			artifactCount: 0,
			snippet: isPre ? '' : 'Confirmed milestone delivery and zero regression gates.',
			overview: isPre ? '' : 'Confirmed milestone delivery and zero regression gates.',
			decisions: isPre ? [] : [`Approve milestone #${m}`],
			translation: { enabled: false, targetLang: 'zh', scope: 'remote' },
			...(scheduledStart ? { scheduledStartAt: scheduledStart } : {}),
			...(scheduledEnd ? { scheduledEndAt: scheduledEnd } : {}),
			attendance: 'attending',
			attendees: attendees.slice(0, 3),
			metaRevision: 1,
			transcriptRevision: isPre ? 0 : 4,
			notesRevision: isPre ? 0 : 1,
			workspaceRevision: 1,
			docSlugs: ['brief'],
			createdAt: new Date(Date.UTC(2026, 11, 21 - (m % 14), 6, 0, 0)).toISOString(),
			updatedAt: new Date(Date.UTC(2026, 11, 21 - (m % 14), 7, 0, 0)).toISOString(),
			turns: isPre
				? []
				: [
						{
							id: 't-001',
							at: '00:02',
							track: 'remote',
							speaker: 'Participant 1',
							text: `Welcome to Sprint Review #${m}. All offline MVVM checks are green.`,
							startMs: 2000,
							endMs: 5200,
							final: true,
							refined: true,
						},
					],
			workspace: {
				meetingId: id,
				revision: 1,
				executiveSummary: {
					overview: isPre ? '' : `Sprint Review #${m} summary.`,
					decisions: isPre ? [] : [`Approve milestone #${m}`],
					actions: isPre
						? []
						: [
								{
									id: `act-m-${m}`,
									text: `Follow up on item #${m}`,
									owner: 'Participant 1',
									done: m % 2 === 0,
								},
							],
				},
				entities: [],
				timelineNodes: [],
			},
			annotations: [],
			notes: {
				overview: isPre ? '' : `Sprint Review #${m} summary.`,
				decisions: isPre ? [] : [`Approve milestone #${m}`],
				actions: isPre
					? []
					: [
							{
								id: `act-m-${m}`,
								text: `Follow up on item #${m}`,
								owner: 'Participant 1',
								done: m % 2 === 0,
							},
						],
				risks: [],
				chapters: [],
			},
			docs: [
				{
					meetingId: id,
					slug: 'brief',
					kind: 'context',
					title: 'Context Brief',
					content: secondaryDocContent,
					byteLength: secondaryDocContent.length,
					revision: 1,
					source: 'offline-seed',
					sortOrder: 0,
					createdAt: baseIso,
					updatedAt: baseIso,
				},
			],
			pluginRuns: [],
			hasAudio: { mic: false, remote: false },
		})
	}

	return {
		meetings,
		people,
		tags,
		series,
		glossary,
		primaryMeetingId: primaryId,
	}
}

export interface OfflineStandaloneTransportOptions {
	fixture?: ExtremeWorkloadFixture
	simulateLivePulsesMs?: number
}

/**
 * 100% standalone in-memory MeetingTransportPort implementation.
 * Operates with zero HTTP/WebSocket dependencies for `?offline=1` standalone browsing and deterministic torture tests.
 */
export class OfflineStandaloneTransport implements MeetingTransportPort {
	readonly mode = 'offline' as const

	private readonly meetings = new Map<string, MeetingDetail>()
	private meetingOrder: string[] = []
	private tags: WorkspaceTag[]
	private series: MeetingSeries[]
	private people: PersonProfile[]
	private glossary: string[]
	private settings: PublicAppSettings
	private plugins: Array<PluginManifest & { enabled: boolean }>
	private pluginRuns: PluginRunRecord[] = []
	private threads = new Map<string, VaultAiThreadDetail>()
	private liveTranslateByMeeting = new Map<string, MeetingLiveTranslateState>()
	private readonly listeners = new Set<LiveEventStreamHandlers>()
	private readonly pulseIntervalMs: number
	private pulseTimer: ReturnType<typeof setInterval> | null = null
	private idSeq = 1000

	constructor(options?: OfflineStandaloneTransportOptions) {
		const seed =
			options?.fixture ??
			createExtremeWorkloadFixture({
				turnCount: 36,
				entityCount: 8,
				glossaryCount: 16,
				peopleCount: 12,
				meetingCount: 8,
				liveStatus: false,
			})
		for (const mtg of seed.meetings) {
			this.meetings.set(mtg.id, structuredClone(mtg))
			this.meetingOrder.push(mtg.id)
		}
		this.tags = structuredClone(seed.tags)
		this.series = structuredClone(seed.series)
		this.people = structuredClone(seed.people)
		this.glossary = [...seed.glossary]
		this.pulseIntervalMs = options?.simulateLivePulsesMs ?? 0

		this.settings = {
			workspaceRootDir: 'offline://standalone-vault',
			theme: 'light',
			locale: 'zh',
			llm: {
				baseUrl: 'offline://local-model',
				model: 'roso-offline-sim',
				reasoningEffort: 'medium',
				hasApiKey: true,
			},
			translationLlm: {
				baseUrl: 'offline://local-model',
				model: 'roso-offline-fast',
				reasoningEffort: 'low',
				hasApiKey: true,
			},
			stt: {
				provider: 'mock',
				baseUrl: 'offline://stt',
				hasApiKey: true,
				apiKeySource: 'env',
				streamingModel: 'offline-streaming-stt',
				batchModel: 'offline-batch-stt',
				maiBaseUrl: '',
				hasMaiApiKey: false,
				maiApiKeySource: 'none',
				maiStreamingDeployment: 'mai-transcribe-streaming-1',
				maiFastModel: 'mai-transcribe-1',
				batchProvider: 'auto',
				kiwyBaseUrl: 'offline://kiwy',
				kiwyModel: 'stt/default',
			},
			audioIntel: {
				enabled: true,
				diarizationModel: 'diarization/default',
				paralinguisticsEnabled: true,
			},
			translation: {
				enabled: false,
				targetLang: 'zh',
				scope: 'remote',
			},
			liveTranslate: {
				enabledByDefault: false,
				baseUrl: 'offline://live-translate',
				hasApiKey: true,
				apiKeySource: 'env',
				profile: 'gemini-4-live-translate',
				voiceName: 'Charon',
				targetLanguage: 'zh-CN',
				sourceTrack: 'remote',
				outputRoute: 'browser',
				volume: 1,
				useGlossary: true,
			},
			cloudSync: {
				enabled: false,
				connected: false,
				endpoint: 'https://roso-sync.worker.hexly.ai',
				deviceId: 'offline-device',
				deviceName: 'Standalone Mac',
				userEmail: '',
				audioPolicy: 'compressed',
			},
			enabledPlugins: [
				'pptx-deck',
				'pdf-report',
				'transcript-export',
				'weekly-report',
				'meeting-whiteboard',
			],
			stats: {
				meetingCount: this.meetings.size,
				turnCount: [...this.meetings.values()].reduce((s, m) => s + m.turns.length, 0),
			},
		}

		this.plugins = [
			{
				id: 'meeting-whiteboard',
				name: 'AI 逻辑白板',
				version: '1.0.0',
				description: 'Standalone semantic logic whiteboard',
				runtime: { kind: 'node', entry: 'index.mjs' },
				scopes: ['meeting'],
				permissions: ['transcript:read', 'notes:read'],
				commands: [{ id: 'generate-whiteboard', label: '生成逻辑白板', scope: 'meeting' }],
				enabled: true,
			},
			{
				id: 'transcript-export',
				name: '导出文档',
				version: '1.0.0',
				description: 'Standalone transcript & notes export',
				runtime: { kind: 'node', entry: 'index.mjs' },
				scopes: ['meeting'],
				permissions: ['transcript:read', 'notes:read'],
				commands: [{ id: 'export-doc', label: '导出文档', scope: 'meeting' }],
				enabled: true,
			},
		]

		const nowIso = '2026-12-21T07:00:00.000Z'
		this.threads.set('th-offline-1', {
			id: 'th-offline-1',
			title: '独立离线模式架构自检',
			pinned: true,
			mode: 'qa',
			reasoningEffort: 'medium',
			scope: { range: 'all', scene: null, seriesId: null, tagIds: [], meetingIds: [] },
			messageCount: 2,
			lastMessagePreview: '当前处于 Offline Standalone MVVM 模式',
			lastMessageRole: 'assistant',
			createdAt: nowIso,
			updatedAt: nowIso,
			messages: [
				{
					id: 'msg-1',
					threadId: 'th-offline-1',
					seq: 1,
					role: 'user',
					content: '当前前端是否完全脱离后台独立运行？',
					mode: 'qa',
					citations: [],
					toolTrace: [],
					scopeMeetingCount: seed.meetings.length,
					model: 'offline/standalone-mvvm',
					latencyMs: 1,
					inputTokens: 12,
					outputTokens: 0,
					createdAt: nowIso,
				},
				{
					id: 'msg-2',
					threadId: 'th-offline-1',
					seq: 2,
					role: 'assistant',
					content:
						'当前处于 **Offline Standalone MVVM** 模式：所有 View 与 ViewModel 仅通过 `MeetingTransportPort` 通信，无需启动 Daemon 或 macOS Helper 即可离线运行与压测。',
					mode: 'qa',
					citations: [
						{
							meetingId: seed.primaryMeetingId,
							title: seed.meetings[0]?.title ?? 'Primary Meeting',
							createdAt: nowIso,
							scene: '技术评审',
							excerpt: 'Strict standalone MVVM boundary verified.',
						},
					],
					toolTrace: [],
					scopeMeetingCount: seed.meetings.length,
					model: 'offline/standalone-mvvm',
					latencyMs: 2,
					inputTokens: 64,
					outputTokens: 48,
					createdAt: nowIso,
				},
			],
		})
	}

	emitLiveEvent(event: LiveWsEvent): void {
		if (event.type === 'transcript_committed') {
			const mtg = this.meetings.get(event.meetingId)
			if (mtg) {
				const idx = mtg.turns.findIndex((t) => t.id === event.turn.id)
				if (idx >= 0) mtg.turns[idx] = event.turn
				else mtg.turns.push(event.turn)
				mtg.turnCount = mtg.turns.length
				mtg.snippet = event.turn.text.slice(0, 90) || mtg.snippet
				mtg.updatedAt = new Date().toISOString()
			}
		}
		for (const handler of this.listeners) {
			handler.onEvent(event)
		}
	}

	emitBurst(events: readonly LiveWsEvent[]): void {
		for (const ev of events) {
			this.emitLiveEvent(ev)
		}
	}

	triggerReconnect(): void {
		for (const handler of this.listeners) {
			handler.onReconnect?.()
		}
	}

	private buildHealth(): AudioIntelHealth {
		return {
			reachable: true,
			gatewayUrl: 'offline://kiwy',
			diarization: {
				ready: true,
				model: 'nemotron-3-offline',
				activeSessions: 0,
				vramMb: 0,
			},
		}
	}

	private buildCloudSyncStatus(): CloudSyncStatus {
		return {
			enabled: false,
			connected: false,
			phase: 'disabled',
			endpoint: this.settings.cloudSync.endpoint,
			deviceId: this.settings.cloudSync.deviceId,
			deviceName: this.settings.cloudSync.deviceName,
			userEmail: '',
			audioPolicy: this.settings.cloudSync.audioPolicy,
			lastSyncAt: null,
			lastCursor: 0,
			pendingCount: 0,
			lastError: null,
		}
	}

	private listSummaries(): MeetingSummary[] {
		return this.meetingOrder
			.map((id) => this.meetings.get(id))
			.filter((m): m is MeetingDetail => Boolean(m))
			.map(toSummary)
	}

	private countOpenActions(): number {
		let open = 0
		for (const mtg of this.meetings.values()) {
			const actions =
				mtg.notes.actions.length > 0 ? mtg.notes.actions : mtg.workspace.executiveSummary.actions
			for (const a of actions) {
				if (isActionOpen(a)) open += 1
			}
		}
		return open
	}

	async fetchBootstrap(): Promise<BootstrapWorkspacePayload> {
		const threads: VaultAiThreadSummary[] = [...this.threads.values()].map(
			({ messages: _m, ...summary }) => structuredClone(summary),
		)
		return {
			live: await this.fetchLiveHealth(),
			settings: structuredClone(this.settings),
			glossary: [...this.glossary],
			plugins: structuredClone(this.plugins),
			pluginRuns: structuredClone(this.pluginRuns),
			meetings: structuredClone(this.listSummaries()),
			tags: structuredClone(this.tags),
			series: structuredClone(this.series),
			people: structuredClone(this.people),
			vaultAiThreads: threads,
			openActionsTotal: this.countOpenActions(),
		}
	}

	async fetchLiveHealth(): Promise<LiveHealthPayload> {
		return {
			helper: { reachable: true, playback: false },
			audioIntel: this.buildHealth(),
			cloudSync: this.buildCloudSyncStatus(),
			recentTelemetry: [],
			liveTranslateStates: [...this.liveTranslateByMeeting.values()].map((s) => structuredClone(s)),
		}
	}

	async listMeetings(query?: string): Promise<MeetingSummary[]> {
		const all = this.listSummaries()
		return structuredClone(query?.trim() ? filterMeetingsForView(all, { query }) : all)
	}

	async getMeetingDetail(id: string): Promise<MeetingDetail> {
		const found = this.meetings.get(id)
		if (!found) throw new Error(`Meeting not found: ${id}`)
		return structuredClone(found)
	}

	async createMeeting(input: {
		title?: string
		scene: MeetingScene
		mode: RecordingMode
		parentMeetingId?: string
		seriesId?: string
		tagIds?: string[]
		agenda?: string
		description?: string
		scheduledStartAt?: string
		scheduledEndAt?: string
		attendance?: MeetingAttendance
		attendees?: MeetingAttendee[]
		translation?: { enabled?: boolean }
	}): Promise<MeetingDetail> {
		const id = `mtg-offline-${++this.idSeq}`
		const nowIso = new Date().toISOString()
		const matchedSeries = input.seriesId
			? this.series.find((s) => s.id === input.seriesId)
			: undefined
		const isScheduled = Boolean(input.scheduledStartAt)
		const detail: MeetingDetail = {
			id,
			title: input.title?.trim() || `离线会议 #${this.idSeq}`,
			scene: input.scene,
			status: 'pre',
			mode: input.mode,
			languages: '中文',
			dirName: `offline_${id}`,
			...(input.parentMeetingId ? { parentMeetingId: input.parentMeetingId } : {}),
			...(matchedSeries
				? {
						seriesId: matchedSeries.id,
						seriesName: matchedSeries.name,
						seriesColor: matchedSeries.color,
					}
				: {}),
			tagIds: [...(input.tagIds ?? [])],
			agenda: input.agenda ?? '',
			description: input.description ?? (isScheduled ? '离线待开日程' : '独立离线录制会话'),
			durationSec: 0,
			turnCount: 0,
			artifactCount: 0,
			snippet: '',
			overview: '',
			decisions: [],
			translation: {
				enabled: Boolean(input.translation?.enabled),
				targetLang: 'zh',
				scope: 'remote',
			},
			...(input.scheduledStartAt ? { scheduledStartAt: input.scheduledStartAt } : {}),
			...(input.scheduledEndAt ? { scheduledEndAt: input.scheduledEndAt } : {}),
			attendance: input.attendance ?? 'attending',
			attendees: structuredClone(input.attendees ?? []),
			metaRevision: 1,
			transcriptRevision: 0,
			notesRevision: 0,
			workspaceRevision: 1,
			docSlugs: [],
			createdAt: nowIso,
			updatedAt: nowIso,
			turns: [],
			workspace: {
				meetingId: id,
				revision: 1,
				executiveSummary: { overview: '', decisions: [], actions: [] },
				entities: [],
				timelineNodes: [],
			},
			annotations: [],
			notes: { overview: '', decisions: [], actions: [], risks: [], chapters: [] },
			docs: [],
			pluginRuns: [],
			hasAudio: { mic: false, remote: false },
		}
		this.meetings.set(id, detail)
		this.meetingOrder.unshift(id)
		return structuredClone(detail)
	}

	private ensurePulseTimer(liveMeetingId: string): void {
		this.stopPulseTimer()
		if (this.pulseIntervalMs <= 0) return
		let seq = (this.meetings.get(liveMeetingId)?.turns.length ?? 0) + 1
		this.pulseTimer = setInterval(() => {
			const mtg = this.meetings.get(liveMeetingId)
			if (!mtg || mtg.status !== 'live') {
				this.stopPulseTimer()
				return
			}
			const startMs = seq * 2200
			const turn: TranscriptTurn = {
				id: `t-sim-${String(seq++).padStart(4, '0')}`,
				at: formatMsClock(startMs),
				track: seq % 2 === 0 ? 'remote' : 'mic',
				speaker: seq % 2 === 0 ? 'Participant 1' : '我',
				text: `Standalone simulated turn #${seq - 1}: verifying frame-coalesced MVVM store and virtualized row window.`,
				startMs,
				endMs: startMs + 1700,
				final: true,
			}
			this.emitLiveEvent({
				type: 'transcript_committed',
				meetingId: liveMeetingId,
				turn,
				tail: { track: turn.track, turn: null },
			})
		}, this.pulseIntervalMs)
	}

	private stopPulseTimer(): void {
		if (this.pulseTimer !== null) {
			clearInterval(this.pulseTimer)
			this.pulseTimer = null
		}
	}

	async startMeeting(id: string): Promise<MeetingDetail> {
		const mtg = this.meetings.get(id)
		if (!mtg) throw new Error(`Meeting not found: ${id}`)
		mtg.status = 'live'
		mtg.updatedAt = new Date().toISOString()
		this.ensurePulseTimer(id)
		this.emitLiveEvent({ type: 'meeting_status', meeting: structuredClone(toSummary(mtg)) })
		return structuredClone(mtg)
	}

	async pauseMeeting(id: string): Promise<MeetingDetail> {
		const mtg = this.meetings.get(id)
		if (!mtg) throw new Error(`Meeting not found: ${id}`)
		mtg.status = 'paused'
		mtg.updatedAt = new Date().toISOString()
		this.stopPulseTimer()
		this.emitLiveEvent({ type: 'meeting_status', meeting: structuredClone(toSummary(mtg)) })
		return structuredClone(mtg)
	}

	async resumeMeeting(id: string): Promise<MeetingDetail> {
		return this.startMeeting(id)
	}

	async endMeeting(id: string): Promise<MeetingDetail> {
		const mtg = this.meetings.get(id)
		if (!mtg) throw new Error(`Meeting not found: ${id}`)
		this.stopPulseTimer()
		mtg.status = 'completed'
		mtg.durationSec = Math.max(mtg.durationSec, Math.max(15, mtg.turns.length * 2))
		if (!mtg.notes.overview) {
			mtg.notes.overview =
				mtg.workspace.executiveSummary.overview ||
				`离线总结已完成（共 ${mtg.turns.length} 条发言）。`
			mtg.notes.decisions =
				mtg.workspace.executiveSummary.decisions.length > 0
					? [...mtg.workspace.executiveSummary.decisions]
					: ['离线总结归档完成']
			mtg.overview = mtg.notes.overview
			mtg.decisions = [...mtg.notes.decisions]
		}
		mtg.notesRevision = (mtg.notesRevision ?? 0) + 1
		mtg.updatedAt = new Date().toISOString()
		this.emitLiveEvent({ type: 'meeting_status', meeting: structuredClone(toSummary(mtg)) })
		return structuredClone(mtg)
	}

	async discardMeeting(id: string): Promise<void> {
		await this.deleteMeeting(id)
	}

	async deleteMeeting(id: string): Promise<void> {
		this.stopPulseTimer()
		this.meetings.delete(id)
		this.meetingOrder = this.meetingOrder.filter((item) => item !== id)
		this.liveTranslateByMeeting.delete(id)
		this.emitLiveEvent({ type: 'meeting_deleted', meetingId: id })
	}

	async patchMeeting(id: string, patch: Record<string, unknown>): Promise<MeetingDetail> {
		const mtg = this.meetings.get(id)
		if (!mtg) throw new Error(`Meeting not found: ${id}`)
		if (typeof patch.title === 'string') mtg.title = patch.title.trim() || mtg.title
		if (typeof patch.scene === 'string') mtg.scene = patch.scene as MeetingScene
		if (typeof patch.mode === 'string') mtg.mode = patch.mode as RecordingMode
		if (typeof patch.agenda === 'string') mtg.agenda = patch.agenda
		if (typeof patch.description === 'string') mtg.description = patch.description
		if (patch.seriesId === null) {
			delete mtg.seriesId
			delete mtg.seriesName
			delete mtg.seriesColor
		} else if (typeof patch.seriesId === 'string') {
			const ser = this.series.find((s) => s.id === patch.seriesId)
			if (ser) {
				mtg.seriesId = ser.id
				mtg.seriesName = ser.name
				mtg.seriesColor = ser.color
			}
		}
		if (Array.isArray(patch.tagIds)) {
			mtg.tagIds = patch.tagIds.filter((v): v is string => typeof v === 'string')
		}
		if (patch.scheduledStartAt === null) delete mtg.scheduledStartAt
		else if (typeof patch.scheduledStartAt === 'string')
			mtg.scheduledStartAt = patch.scheduledStartAt
		if (patch.scheduledEndAt === null) delete mtg.scheduledEndAt
		else if (typeof patch.scheduledEndAt === 'string') mtg.scheduledEndAt = patch.scheduledEndAt
		if (typeof patch.attendance === 'string') mtg.attendance = patch.attendance as MeetingAttendance
		if (Array.isArray(patch.attendees)) {
			mtg.attendees = structuredClone(patch.attendees as MeetingAttendee[])
		}
		mtg.metaRevision = (mtg.metaRevision ?? 1) + 1
		mtg.updatedAt = new Date().toISOString()
		return structuredClone(mtg)
	}

	async keepAliveMeeting(_id: string): Promise<void> {}

	async updateMeetingMode(id: string, mode: RecordingMode): Promise<MeetingDetail> {
		return this.patchMeeting(id, { mode })
	}

	async updateMeetingTranslation(
		id: string,
		patch: Partial<TranslationSettings>,
	): Promise<MeetingDetail> {
		const mtg = this.meetings.get(id)
		if (!mtg) throw new Error(`Meeting not found: ${id}`)
		mtg.translation = { ...mtg.translation, ...patch }
		mtg.updatedAt = new Date().toISOString()
		return structuredClone(mtg)
	}

	async updateMeetingLiveTranslate(
		id: string,
		patch: UpdateMeetingLiveTranslateInput,
	): Promise<MeetingLiveTranslateState> {
		const existing: MeetingLiveTranslateState = this.liveTranslateByMeeting.get(id) ?? {
			meetingId: id,
			enabled: false,
			phase: 'off',
			profile: 'gemini-4-live-translate',
			voiceName: 'Charon',
			targetLanguage: 'zh-CN',
			sourceTrack: 'remote',
			effectiveSourceTrack: 'remote',
			outputRoute: 'browser',
			activeOutputRoute: 'browser',
			volume: 1,
			muted: false,
			latencyMs: null,
			speaking: false,
			level: 0,
			sourceText: '',
			translatedText: '',
			translatedAudioSec: 0,
		}
		const next: MeetingLiveTranslateState = {
			...existing,
			...patch,
			phase: (patch.enabled ?? existing.enabled) ? 'ready' : 'off',
		}
		this.liveTranslateByMeeting.set(id, next)
		return structuredClone(next)
	}

	async flushMeetingLiveTranslate(id: string): Promise<MeetingLiveTranslateState> {
		return this.updateMeetingLiveTranslate(id, {})
	}

	async overrideLiveSpeaker(
		id: string,
		input: SpeakerOverrideInput,
	): Promise<SpeakerOverrideResult> {
		const mtg = this.meetings.get(id)
		if (!mtg) throw new Error(`Meeting not found: ${id}`)
		const matchedPerson = input.personId
			? this.people.find((p) => p.id === input.personId)
			: this.people.find((p) => p.name.toLowerCase() === input.targetSpeaker.trim().toLowerCase())
		const targetSpeaker = matchedPerson ? matchedPerson.name : input.targetSpeaker.trim()
		let updatedCount = 0
		if (input.scope === 'single_turn' && input.turnId) {
			for (const turn of mtg.turns) {
				if (turn.id === input.turnId && turn.speaker !== targetSpeaker) {
					turn.speaker = targetSpeaker
					updatedCount += 1
				}
			}
		} else if (input.scope !== 'future_only') {
			for (const turn of mtg.turns) {
				if (turn.track !== input.track) continue
				if (input.currentSpeaker && turn.speaker !== input.currentSpeaker) continue
				if (turn.speaker !== targetSpeaker) {
					turn.speaker = targetSpeaker
					updatedCount += 1
				}
			}
		}
		mtg.updatedAt = new Date().toISOString()
		return {
			meeting: structuredClone(mtg),
			updatedCount,
			targetSpeaker,
			...(matchedPerson ? { matchedPerson: structuredClone(matchedPerson) } : {}),
		}
	}

	async linkPersonToMeeting(meetingId: string, personId: string): Promise<MeetingDetail> {
		const mtg = this.meetings.get(meetingId)
		const person = this.people.find((p) => p.id === personId)
		if (!mtg || !person) throw new Error('Not found')
		const attendees = mtg.attendees ?? []
		if (!attendees.some((a) => a.personId === personId)) {
			attendees.push({
				personId: person.id,
				name: person.name,
				avatar: person.avatar,
				title: person.title,
				background: person.background,
				email: person.email,
			})
			mtg.attendees = attendees
			mtg.updatedAt = new Date().toISOString()
		}
		return structuredClone(mtg)
	}

	async regenerateNotes(meetingId: string, focus?: string): Promise<MeetingDetail> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		mtg.notes.overview = focus
			? `[离线重生成 · 重点：${focus}] ${mtg.notes.overview || mtg.title}`
			: mtg.notes.overview || `离线生成终版纪要：${mtg.title}`
		mtg.overview = mtg.notes.overview
		mtg.notesRevision = (mtg.notesRevision ?? 0) + 1
		mtg.updatedAt = new Date().toISOString()
		return structuredClone(mtg)
	}

	async fetchMeetingContextMarkdown(meetingId: string): Promise<string> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		return `# ${mtg.title}\n\n${mtg.agenda}`
	}

	async listMeetingDocuments(
		meetingId: string,
		kind?: MeetingDocKind,
	): Promise<MeetingDocSummary[]> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		return (mtg.docs ?? [])
			.filter((d) => !kind || d.kind === kind)
			.map(({ content, ...rest }) => ({
				...rest,
				byteLength: content.length,
			}))
	}

	async getMeetingDocument(meetingId: string, slug: string): Promise<MeetingDocRecord> {
		const mtg = this.meetings.get(meetingId)
		const doc = mtg?.docs?.find((d) => d.slug === slug)
		if (!doc) throw new Error(`Document not found: ${slug}`)
		return structuredClone(doc)
	}

	async putMeetingDocument(
		meetingId: string,
		slug: string,
		payload: {
			kind: MeetingDocKind
			title?: string
			content: string
			source?: string
			sortOrder?: number
			sourceTranscriptRevision?: number
			ifMatchRevision?: number
		},
	): Promise<{ created: boolean; changed: boolean; doc: MeetingDocRecord }> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		const docs = mtg.docs ?? []
		const nowIso = new Date().toISOString()
		const idx = docs.findIndex((d) => d.slug === slug)
		const existing = idx >= 0 ? docs[idx] : undefined
		const record: MeetingDocRecord = {
			meetingId,
			slug,
			kind: payload.kind,
			title: payload.title ?? existing?.title ?? slug,
			content: payload.content,
			byteLength: payload.content.length,
			revision: (existing?.revision ?? 0) + 1,
			source: payload.source ?? existing?.source ?? 'offline',
			sortOrder: payload.sortOrder ?? existing?.sortOrder ?? docs.length,
			...(payload.sourceTranscriptRevision !== undefined
				? { sourceTranscriptRevision: payload.sourceTranscriptRevision }
				: {}),
			createdAt: existing?.createdAt ?? nowIso,
			updatedAt: nowIso,
		}
		if (idx >= 0) docs[idx] = record
		else docs.push(record)
		mtg.docs = docs
		mtg.docSlugs = docs.map((d) => d.slug)
		return { created: !existing, changed: true, doc: structuredClone(record) }
	}

	async deleteMeetingDocument(meetingId: string, slug: string): Promise<void> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		mtg.docs = (mtg.docs ?? []).filter((d) => d.slug !== slug)
		mtg.docSlugs = mtg.docs.map((d) => d.slug)
	}

	async inspectMeetingAudio(meetingId: string): Promise<MeetingAudioInfo> {
		return {
			meetingId,
			recordingActive: false,
			configuredEngines: ['kiwy', 'gemini'],
			tracks: [],
		}
	}

	async computeMeetingTranscribe(
		meetingId: string,
		input: { track: AudioTrack; engine: ComputeTranscribeEngine },
	): Promise<ComputeTranscribeResult> {
		const mtg = this.meetings.get(meetingId)
		const phrases: ComputeTranscribePhrase[] = (mtg?.turns ?? [])
			.filter((t) => t.track === input.track)
			.slice(0, 8)
			.map((t) => ({
				speaker: 1,
				locale: 'zh-CN',
				startMs: t.startMs,
				endMs: t.endMs,
				durationMs: Math.max(0, t.endMs - t.startMs),
				text: t.text,
				timed: true,
			}))
		return {
			meetingId,
			engine: input.engine,
			track: input.track,
			fromMs: 0,
			toMs: 60_000,
			durationMs: 60_000,
			chunkCount: 1,
			audioEtag: 'offline-etag',
			phrases,
		}
	}

	async computeFuseTranscript(
		_meetingId: string,
		input: {
			track: AudioTrack
			candidates: Array<{ engine: ComputeTranscribeEngine; phrases: ComputeTranscribePhrase[] }>
			baseTurns: TranscriptTurn[]
			locale: 'zh' | 'en'
		},
	): Promise<{ turns: TranscriptTurn[]; fallbackUsed: boolean }> {
		return { turns: structuredClone(input.baseTurns), fallbackUsed: false }
	}

	async getMeetingTranscriptRevision(
		meetingId: string,
	): Promise<{ revision: number; turns: TranscriptTurn[] }> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		return {
			revision: mtg.transcriptRevision ?? mtg.turns.length,
			turns: structuredClone(mtg.turns),
		}
	}

	async putMeetingTranscript(
		meetingId: string,
		payload: {
			ifMatchRevision: number
			completeSnapshot: true
			turns: TranscriptTurn[]
		},
	): Promise<{ revision: number; turns: TranscriptTurn[] }> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		mtg.turns = structuredClone(payload.turns)
		mtg.turnCount = mtg.turns.length
		mtg.transcriptRevision = (mtg.transcriptRevision ?? 0) + 1
		mtg.updatedAt = new Date().toISOString()
		return { revision: mtg.transcriptRevision, turns: structuredClone(mtg.turns) }
	}

	async fetchActions(options?: {
		status?: ActionStatusFilter
		seriesId?: string
		owner?: string
		limit?: number
	}): Promise<{ actions: AggregatedActionItem[]; total: number }> {
		const items: AggregatedActionItem[] = []
		const status = options?.status ?? 'open'
		for (const mtg of this.meetings.values()) {
			if (options?.seriesId && mtg.seriesId !== options.seriesId) continue
			const list =
				mtg.notes.actions.length > 0 ? mtg.notes.actions : mtg.workspace.executiveSummary.actions
			for (const a of list) {
				const isDismissed = Boolean(a.dismissed)
				const isDone = !isDismissed && Boolean(a.done)
				if (status === 'open' && (isDone || isDismissed)) continue
				if (status === 'done' && !isDone) continue
				if (status === 'dismissed' && !isDismissed) continue
				if (
					options?.owner?.trim() &&
					!(a.owner ?? '').toLowerCase().includes(options.owner.trim().toLowerCase())
				) {
					continue
				}
				items.push({
					meetingId: mtg.id,
					meetingTitle: mtg.title,
					seriesId: mtg.seriesId,
					seriesName: mtg.seriesName,
					meetingUpdatedAt: mtg.updatedAt,
					action: a,
					source: mtg.notes.actions.length > 0 ? 'notes' : 'workspace',
				})
			}
		}
		const total = items.length
		const sliced = options?.limit ? items.slice(0, options.limit) : items
		return { actions: structuredClone(sliced), total }
	}

	async setActionStatus(
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	): Promise<{ meeting?: MeetingDetail }> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		const target = normalizeActionStatusTarget(input)
		mtg.notes.actions = mtg.notes.actions.map((a) =>
			a.id === actionId ? applyActionStatusTarget(a, target).next : a,
		)
		mtg.workspace.executiveSummary.actions = mtg.workspace.executiveSummary.actions.map((a) =>
			a.id === actionId ? applyActionStatusTarget(a, target).next : a,
		)
		mtg.updatedAt = new Date().toISOString()
		return { meeting: structuredClone(mtg) }
	}

	async batchSetActionsStatus(
		meetingId: string,
		patch: BatchActionStatusPatch,
	): Promise<{ updatedCount?: number; meeting?: MeetingDetail }> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		const target = normalizeActionStatusTarget(patch)
		const explicitIds =
			Array.isArray(patch.actionIds) && patch.actionIds.length > 0 ? new Set(patch.actionIds) : null
		const shouldSelect = (item: { id: string; done: boolean; dismissed?: boolean }): boolean => {
			if (explicitIds) return explicitIds.has(item.id)
			if (patch.onlyOpen === true) return isActionOpen(item)
			if (patch.onlyOpen === false) return true
			if (target.done || target.dismissed) return isActionOpen(item)
			if (patch.dismissed === false) return Boolean(item.dismissed)
			return true
		}
		const changedIds = new Set<string>()
		const applyList = (list: typeof mtg.notes.actions) =>
			list.map((a) => {
				if (!shouldSelect(a)) return a
				const res = applyActionStatusTarget(a, target)
				if (res.changed) changedIds.add(a.id)
				return res.next
			})
		mtg.notes.actions = applyList(mtg.notes.actions)
		mtg.workspace.executiveSummary.actions = applyList(mtg.workspace.executiveSummary.actions)
		if (changedIds.size > 0) {
			mtg.updatedAt = new Date().toISOString()
		}
		return { updatedCount: changedIds.size, meeting: structuredClone(mtg) }
	}

	async toggleAction(meetingId: string, actionId: string): Promise<MeetingDetail> {
		const mtg = this.meetings.get(meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${meetingId}`)
		const current =
			mtg.notes.actions.find((a) => a.id === actionId) ??
			mtg.workspace.executiveSummary.actions.find((a) => a.id === actionId)
		const res = await this.setActionStatus(meetingId, actionId, !current?.done)
		return res.meeting as MeetingDetail
	}

	async submitAnnotation(input: {
		meetingId: string
		scope: UserAnnotation['scope']
		targetId: string
		quote: string
		note: string
	}): Promise<UserAnnotation> {
		const mtg = this.meetings.get(input.meetingId)
		if (!mtg) throw new Error(`Meeting not found: ${input.meetingId}`)
		const ann: UserAnnotation = {
			id: `ann-offline-${++this.idSeq}`,
			meetingId: input.meetingId,
			scope: input.scope,
			targetId: input.targetId,
			quote: input.quote,
			note: input.note,
			status: 'applied',
			result: `离线 AI 已记录批注：${input.note.slice(0, 60)}`,
			createdAt: new Date().toISOString(),
		}
		mtg.annotations.unshift(ann)
		mtg.updatedAt = new Date().toISOString()
		return structuredClone(ann)
	}

	async askCopilot(
		meetingId: string,
		question: string,
		_history?: ReadonlyArray<{ role: 'user' | 'ai'; text: string }>,
	): Promise<string> {
		const mtg = this.meetings.get(meetingId)
		return `[Offline Standalone Rosō AI] 基于「${mtg?.title ?? meetingId}」（共 ${mtg?.turns.length ?? 0} 条发言）回答「${question}」：当前架构处于完全无后端独立 MVVM 模式。`
	}

	async createTag(input: {
		name: string
		color?: TagColor
	}): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }> {
		const tag: WorkspaceTag = {
			id: `tag-offline-${++this.idSeq}`,
			name: input.name.trim(),
			color: input.color ?? 'blue',
			sortOrder: this.tags.length,
			createdAt: new Date().toISOString(),
		}
		this.tags.push(tag)
		return { tag: structuredClone(tag), tags: structuredClone(this.tags) }
	}

	async updateTag(
		tagId: string,
		patch: { name?: string; color?: TagColor },
	): Promise<{ tag: WorkspaceTag; tags: WorkspaceTag[] }> {
		const tag = this.tags.find((t) => t.id === tagId)
		if (!tag) throw new Error(`Tag not found: ${tagId}`)
		if (patch.name) tag.name = patch.name.trim()
		if (patch.color) tag.color = patch.color
		return { tag: structuredClone(tag), tags: structuredClone(this.tags) }
	}

	async reorderTags(ids: string[]): Promise<WorkspaceTag[]> {
		const byId = new Map(this.tags.map((t) => [t.id, t]))
		const next: WorkspaceTag[] = []
		ids.forEach((id, idx) => {
			const item = byId.get(id)
			if (item) {
				item.sortOrder = idx
				next.push(item)
				byId.delete(id)
			}
		})
		for (const rest of byId.values()) {
			rest.sortOrder = next.length
			next.push(rest)
		}
		this.tags = next
		return structuredClone(this.tags)
	}

	async deleteTag(tagId: string): Promise<WorkspaceTag[]> {
		this.tags = this.tags.filter((t) => t.id !== tagId)
		for (const mtg of this.meetings.values()) {
			mtg.tagIds = mtg.tagIds.filter((id) => id !== tagId)
		}
		return structuredClone(this.tags)
	}

	async createSeries(input: {
		name: string
		color?: TagColor
		description?: string
	}): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }> {
		const nowIso = new Date().toISOString()
		const seriesItem: MeetingSeries = {
			id: `ser-offline-${++this.idSeq}`,
			name: input.name.trim(),
			color: input.color ?? 'violet',
			description: input.description ?? '',
			createdAt: nowIso,
			updatedAt: nowIso,
		}
		this.series.unshift(seriesItem)
		return {
			seriesItem: structuredClone(seriesItem),
			series: structuredClone(this.series),
		}
	}

	async updateSeries(
		seriesId: string,
		patch: { name?: string; color?: TagColor; description?: string },
	): Promise<{ seriesItem: MeetingSeries; series: MeetingSeries[] }> {
		const found = this.series.find((s) => s.id === seriesId)
		if (!found) throw new Error(`Series not found: ${seriesId}`)
		if (patch.name) found.name = patch.name.trim()
		if (patch.color) found.color = patch.color
		if (patch.description !== undefined) found.description = patch.description
		found.updatedAt = new Date().toISOString()
		return { seriesItem: structuredClone(found), series: structuredClone(this.series) }
	}

	async deleteSeries(seriesId: string): Promise<MeetingSeries[]> {
		this.series = this.series.filter((s) => s.id !== seriesId)
		return structuredClone(this.series)
	}

	async upsertPerson(
		input: UpsertPersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		const nowIso = new Date().toISOString()
		const existing = input.personId
			? this.people.find((p) => p.id === input.personId)
			: this.people.find((p) => p.name.toLowerCase() === input.name.trim().toLowerCase())
		if (existing) {
			return this.updatePerson(existing.id, input)
		}
		const person: PersonProfile = {
			id: input.personId || `person-offline-${++this.idSeq}`,
			name: input.name.trim(),
			aliases: [...(input.aliases ?? [])],
			...(input.avatar ? { avatar: input.avatar } : {}),
			...(input.title ? { title: input.title } : {}),
			...(input.background ? { background: input.background } : {}),
			...(input.email ? { email: input.email } : {}),
			...(input.color ? { color: input.color } : {}),
			meetingCount: 0,
			createdAt: nowIso,
			updatedAt: nowIso,
		}
		this.people.unshift(person)
		return { person: structuredClone(person), people: structuredClone(this.people) }
	}

	async updatePerson(
		personId: string,
		patch: UpdatePersonPayload,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		const person = this.people.find((p) => p.id === personId)
		if (!person) throw new Error(`Person not found: ${personId}`)
		if (patch.name) person.name = patch.name.trim()
		if (patch.aliases) person.aliases = [...patch.aliases]
		if (patch.avatar === null) delete person.avatar
		else if (typeof patch.avatar === 'string') person.avatar = patch.avatar
		if (patch.title !== undefined) person.title = patch.title
		if (patch.background !== undefined) person.background = patch.background
		if (patch.email !== undefined) person.email = patch.email
		if (patch.color === null) delete person.color
		else if (patch.color) person.color = patch.color
		person.updatedAt = new Date().toISOString()
		return { person: structuredClone(person), people: structuredClone(this.people) }
	}

	async deletePerson(personId: string): Promise<PersonProfile[]> {
		this.people = this.people.filter((p) => p.id !== personId)
		return structuredClone(this.people)
	}

	async mergePeople(
		sourceId: string,
		targetId: string,
	): Promise<{ person: PersonProfile; people: PersonProfile[] }> {
		const src = this.people.find((p) => p.id === sourceId)
		const dst = this.people.find((p) => p.id === targetId)
		if (!src || !dst) throw new Error('Person not found')
		dst.aliases = [...new Set([...dst.aliases, src.name, ...src.aliases])]
		this.people = this.people.filter((p) => p.id !== sourceId)
		return { person: structuredClone(dst), people: structuredClone(this.people) }
	}

	async runPlugin(input: {
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
		async?: boolean
	}): Promise<PluginRunRecord> {
		const nowIso = new Date().toISOString()
		const runId = `run-offline-${++this.idSeq}`
		const run: PluginRunRecord = {
			runId,
			pluginId: input.pluginId,
			commandId: input.commandId,
			scope: input.scope,
			meetingIds: [...input.meetingIds],
			status: 'succeeded',
			steps: ['Completed offline execution'],
			currentStep: 1,
			results:
				input.pluginId === 'meeting-whiteboard'
					? [
							{
								kind: 'viewer',
								viewerId: WHITEBOARD_VIEWER_ID,
								schemaVersion: 1,
								title: 'AI 逻辑白板',
								dataArtifactRelPath: `whiteboard/${runId}.json`,
								sha256: 'offline-sha256',
								sizeBytes: 1024,
								localOnly: true,
							},
						]
					: [
							{
								kind: 'markdown',
								title: `Standalone ${input.pluginId}`,
								content: `Offline output for ${input.pluginId} (${input.commandId})`,
							},
						],
			...(input.pluginId === 'meeting-whiteboard' ? { localOnly: true } : {}),
			createdAt: nowIso,
		}
		this.pluginRuns.unshift(run)
		const targetMtg = input.meetingIds[0] ? this.meetings.get(input.meetingIds[0]) : undefined
		if (targetMtg) {
			targetMtg.pluginRuns.unshift(run)
			targetMtg.artifactCount += 1
		}
		return structuredClone(run)
	}

	async getPluginRun(runId: string): Promise<PluginRunRecord | null> {
		const found = this.pluginRuns.find((r) => r.runId === runId)
		return found ? structuredClone(found) : null
	}

	async cancelPluginRun(runId: string): Promise<PluginRunRecord | null> {
		const found = this.pluginRuns.find((r) => r.runId === runId)
		if (!found) return null
		found.status = 'failed'
		found.cancelled = true
		return structuredClone(found)
	}

	async fetchWhiteboardArtifact(meetingId: string, runId: string): Promise<WhiteboardArtifact> {
		const mtg = this.meetings.get(meetingId)
		const nowIso = new Date().toISOString()
		const firstTurn = mtg?.turns[0]
		const semanticGraph: WhiteboardArtifact['semanticGraph'] = {
			meetingId,
			title: mtg?.title ?? 'Offline Logic Whiteboard',
			scene: mtg?.scene ?? '技术评审',
			createdAt: mtg?.createdAt ?? nowIso,
			participants: [
				{
					speakerKey: 'spk-1',
					displayName: 'Participant 1',
					track: 'remote',
					rawSpeaker: 'Participant 1',
					identityKind: 'confirmed',
					colorToken: 'blue',
					turnCount: 6,
					durationMs: 18_000,
				},
			],
			topics: [
				{
					id: 'topic-1',
					slug: 'mvvm-isolation',
					title: 'MVVM Transport Isolation',
					status: 'decided',
					pattern: 'causal_flow',
					viewpoints: [
						{
							id: 'vp-1',
							speakerKey: 'spk-1',
							stance: 'proposal',
							claim:
								'Decouple React Views behind MeetingTransportPort with OfflineStandaloneTransport.',
							evidenceRefs: firstTurn
								? [
										{
											sourceKind: 'turn',
											meetingId,
											turnId: firstTurn.id,
											track: firstTurn.track,
											startMs: firstTurn.startMs,
											at: firstTurn.at,
											quoteExcerpt: firstTurn.text.slice(0, 80),
										},
									]
								: [],
						},
					],
					logicNodes: [
						{
							id: 'wb-node-1',
							label: 'Dual Transport Adapters',
							kind: 'decision',
							speakerKeys: ['spk-1'],
						},
					],
					logicEdges: [],
					summaryCard: {
						headline: 'Zero direct fetch/WebSocket coupling in React views.',
						conclusion:
							'Frontend runs 100% standalone and offline under deterministic torture loads.',
						metrics: [{ label: 'Max DOM Rows', value: '48', unit: 'rows' }],
						comparisons: [],
						risks: [],
						openQuestions: [],
					},
				},
			],
			crossLinks: [],
			executiveSummary: {
				headline: mtg?.overview || 'Standalone MVVM whiteboard rendered completely offline.',
				takeaways: ['Strict MeetingTransportPort boundary', 'Virtualized transcript viewport'],
				openIssues: [],
			},
			actionsSnapshot: [],
		}
		const compiled = compileWhiteboardBoard(semanticGraph)
		return {
			schemaVersion: WHITEBOARD_SCHEMA_VERSION,
			viewerId: WHITEBOARD_VIEWER_ID,
			engineVersion: WHITEBOARD_ENGINE_VERSION,
			runId,
			revision: 1,
			meetingId,
			inputFingerprint: 'offline-fingerprint',
			generatedAt: nowIso,
			coverage: {
				mode: 'full',
				includedTurns: mtg?.turns.length ?? 0,
				totalTurns: mtg?.turns.length ?? 0,
				notesStale: false,
			},
			semanticGraph,
			shapeToSemanticMap: compiled.shapeToSemanticMap,
			userOverrides: {},
			board: compiled.board,
		}
	}

	async revealArtifact(relPath: string): Promise<{ ok: boolean; fullPath: string }> {
		return { ok: true, fullPath: `offline://${relPath}` }
	}

	async saveSettings(patch: SaveSettingsPatch): Promise<{
		settings: PublicAppSettings
		audioIntel?: AudioIntelHealth
		cloudSync?: CloudSyncStatus
		plugins?: Array<PluginManifest & { enabled: boolean }>
	}> {
		if (patch.theme) this.settings.theme = patch.theme
		if (patch.locale) this.settings.locale = patch.locale
		if (patch.workspaceRootDir) this.settings.workspaceRootDir = patch.workspaceRootDir
		if (patch.enabledPlugins) {
			this.settings.enabledPlugins = [...patch.enabledPlugins]
			const enabled = new Set(patch.enabledPlugins)
			this.plugins = this.plugins.map((p) => ({ ...p, enabled: enabled.has(p.id) }))
		}
		return {
			settings: structuredClone(this.settings),
			audioIntel: this.buildHealth(),
			cloudSync: this.buildCloudSyncStatus(),
			plugins: structuredClone(this.plugins),
		}
	}

	async testConnection(target: ConnectionTestTarget): Promise<{
		ok: boolean
		latencyMs: number
		message: string
		health?: AudioIntelHealth
	}> {
		return {
			ok: true,
			latencyMs: 1,
			message: `Offline standalone ${target} ready`,
			...(target === 'audioIntel' ? { health: this.buildHealth() } : {}),
		}
	}

	async saveGlossary(terms: string[]): Promise<string[]> {
		this.glossary = terms.map((t) => t.trim()).filter(Boolean)
		return [...this.glossary]
	}

	async rebuildIndex(): Promise<{ rebuiltMeetings: number }> {
		return { rebuiltMeetings: this.meetings.size }
	}

	async searchVault(query: string): Promise<VaultSearchHit[]> {
		const matched = filterMeetingsForView(this.listSummaries(), { query })
		return matched.slice(0, 20).map((meeting) => ({
			meeting: structuredClone(meeting),
			score: 90,
			matchedSources: ['title'],
			excerpt: meeting.snippet || meeting.overview,
		}))
	}

	async getVaultAiThread(threadId: string): Promise<VaultAiThreadDetail> {
		const thread = this.threads.get(threadId)
		if (!thread) throw new Error(`Thread not found: ${threadId}`)
		return structuredClone(thread)
	}

	async createVaultAiThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<VaultAiThreadDetail> {
		const nowIso = new Date().toISOString()
		const id = `th-offline-${++this.idSeq}`
		const thread: VaultAiThreadDetail = {
			id,
			title: input?.title?.trim() || '离线知识库对话',
			pinned: Boolean(input?.pinned),
			mode: input?.mode ?? 'qa',
			reasoningEffort: input?.reasoningEffort ?? 'medium',
			scope: {
				range: input?.scope?.range ?? 'all',
				scene: input?.scope?.scene ?? null,
				seriesId: input?.scope?.seriesId ?? null,
				tagIds: [...(input?.scope?.tagIds ?? [])],
				meetingIds: [...(input?.scope?.meetingIds ?? [])],
			},
			messageCount: 0,
			lastMessagePreview: '',
			lastMessageRole: null,
			createdAt: nowIso,
			updatedAt: nowIso,
			messages: [],
		}
		this.threads.set(id, thread)
		return structuredClone(thread)
	}

	async updateVaultAiThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<VaultAiThreadDetail> {
		const thread = this.threads.get(threadId)
		if (!thread) throw new Error(`Thread not found: ${threadId}`)
		if (patch.title) thread.title = patch.title.trim()
		if (patch.pinned !== undefined) thread.pinned = patch.pinned
		if (patch.mode) thread.mode = patch.mode
		if (patch.reasoningEffort) thread.reasoningEffort = patch.reasoningEffort
		if (patch.scope) thread.scope = { ...thread.scope, ...patch.scope }
		thread.updatedAt = new Date().toISOString()
		return structuredClone(thread)
	}

	async deleteVaultAiThread(threadId: string): Promise<void> {
		this.threads.delete(threadId)
	}

	async sendVaultAiMessage(input: {
		threadId?: string | null
		question: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<{
		thread: VaultAiThreadDetail
		userMessage: VaultAiMessage
		assistantMessage: VaultAiMessage
	}> {
		const thread =
			input.threadId && this.threads.has(input.threadId)
				? (this.threads.get(input.threadId) as VaultAiThreadDetail)
				: await this.createVaultAiThread({
						title: input.question.slice(0, 36),
						mode: input.mode,
						reasoningEffort: input.reasoningEffort,
						scope: input.scope,
					})
		const stored = this.threads.get(thread.id) as VaultAiThreadDetail
		const nowIso = new Date().toISOString()
		const nextSeq = stored.messages.length + 1
		const mode = input.mode ?? stored.mode
		const userMessage: VaultAiMessage = {
			id: `msg-u-${++this.idSeq}`,
			threadId: stored.id,
			seq: nextSeq,
			role: 'user',
			content: input.question,
			mode,
			citations: [],
			toolTrace: [],
			scopeMeetingCount: this.meetings.size,
			model: 'offline/standalone-mvvm',
			latencyMs: 1,
			inputTokens: 16,
			outputTokens: 0,
			createdAt: nowIso,
		}
		const assistantMessage: VaultAiMessage = {
			id: `msg-a-${++this.idSeq}`,
			threadId: stored.id,
			seq: nextSeq + 1,
			role: 'assistant',
			content: `离线知识库检索完成（覆盖 ${this.meetings.size} 场本地会议）：针对「${input.question}」，独立前端在无后台工况下工作正常。`,
			mode,
			citations: [],
			toolTrace: [],
			scopeMeetingCount: this.meetings.size,
			model: 'offline/standalone-mvvm',
			latencyMs: 2,
			inputTokens: 48,
			outputTokens: 32,
			createdAt: nowIso,
		}
		stored.messages.push(userMessage, assistantMessage)
		stored.messageCount = stored.messages.length
		stored.lastMessagePreview = assistantMessage.content.slice(0, 90)
		stored.lastMessageRole = 'assistant'
		stored.updatedAt = nowIso
		return {
			thread: structuredClone(stored),
			userMessage: structuredClone(userMessage),
			assistantMessage: structuredClone(assistantMessage),
		}
	}

	async regenerateVaultAiMessage(
		threadId: string,
	): Promise<{ thread: VaultAiThreadDetail; assistantMessage: VaultAiMessage }> {
		const stored = this.threads.get(threadId)
		if (!stored) throw new Error(`Thread not found: ${threadId}`)
		const assistantMessage: VaultAiMessage = {
			id: `msg-a-${++this.idSeq}`,
			threadId: stored.id,
			seq: stored.messages.length + 1,
			role: 'assistant',
			content: '离线重新生成回复已完成。',
			mode: stored.mode,
			citations: [],
			toolTrace: [],
			scopeMeetingCount: this.meetings.size,
			model: 'offline/standalone-mvvm',
			latencyMs: 2,
			inputTokens: 32,
			outputTokens: 16,
			createdAt: new Date().toISOString(),
		}
		stored.messages.push(assistantMessage)
		stored.messageCount = stored.messages.length
		stored.lastMessagePreview = assistantMessage.content
		stored.lastMessageRole = 'assistant'
		return {
			thread: structuredClone(stored),
			assistantMessage: structuredClone(assistantMessage),
		}
	}

	startCloudSyncLogin(): void {}

	async fetchCloudSyncOverview(): Promise<CloudSyncOverviewPayload> {
		return {
			status: this.buildCloudSyncStatus(),
			local: {
				counts: {
					totalMeetings: this.meetings.size,
					syncedMeetings: 0,
					pendingMeetings: 0,
					localMeetings: this.meetings.size,
					liveMeetings: 0,
					tags: this.tags.length,
					series: this.series.length,
					glossaryTerms: this.glossary.length,
					vaultAiThreads: this.threads.size,
					audioBlobs: 0,
					artifactBlobs: 0,
					totalBlobBytes: 0,
				},
				meetings: [],
			},
			remote: null,
			remoteError: null,
		}
	}

	async triggerCloudSyncNow(): Promise<CloudSyncStatus> {
		return this.buildCloudSyncStatus()
	}

	async logoutCloudSync(): Promise<{ status: CloudSyncStatus; settings: PublicAppSettings }> {
		return {
			status: this.buildCloudSyncStatus(),
			settings: structuredClone(this.settings),
		}
	}

	async listCloudSyncDevices(): Promise<CloudSyncDevice[]> {
		return []
	}

	async revokeCloudSyncDevice(): Promise<{
		status: CloudSyncStatus
		settings: PublicAppSettings
		devices: CloudSyncDevice[]
	}> {
		return {
			status: this.buildCloudSyncStatus(),
			settings: structuredClone(this.settings),
			devices: [],
		}
	}

	async fetchWorkspaceStats(range: StatsRange): Promise<WorkspaceUsageStats> {
		const allMeetings = [...this.meetings.values()]
		const totalTurns = allMeetings.reduce((s, m) => s + m.turns.length, 0)
		return {
			range,
			scene: null,
			sinceIso: null,
			overview: {
				meetingsCount: allMeetings.length,
				liveCount: allMeetings.filter((m) => m.status === 'live' || m.status === 'paused').length,
				completedCount: allMeetings.filter((m) => m.status === 'completed').length,
				totalDurationSec: allMeetings.reduce((s, m) => s + m.durationSec, 0),
				totalTurns,
				totalTranscriptChars: 12_000,
				totalTranslationChars: 3_600,
				totalAnnotations: 1,
				totalArtifacts: 1,
				totalAudioBytes: 0,
				totalArtifactBytes: 0,
				requests: 12,
				errors: 0,
				toolCalls: 2,
				inputTokens: 4800,
				outputTokens: 1600,
				cachedTokens: 1200,
				totalTokens: 6400,
				hasEstimatedTokens: false,
				inputChars: 9600,
				outputChars: 3200,
				audioMs: 3_600_000,
				outputAudioMs: 0,
				inputBytes: 0,
				outputBytes: 0,
				totalLatencyMs: 24,
				avgLatencyMs: 2,
				p95LatencyMs: 4,
			},
			byCategory: [],
			byModel: [],
			byScene: [],
			dailyTrend: [],
			meetings: [],
		}
	}

	async fetchMeetingUsage(meetingId: string): Promise<MeetingUsageSummary> {
		const mtg = this.meetings.get(meetingId)
		return {
			meetingId,
			title: mtg?.title ?? meetingId,
			scene: mtg?.scene ?? '技术评审',
			status: mtg?.status ?? 'completed',
			mode: mtg?.mode ?? 'dual',
			createdAt: mtg?.createdAt ?? new Date().toISOString(),
			resources: {
				durationSec: mtg?.durationSec ?? 0,
				turnCount: mtg?.turns.length ?? 0,
				transcriptChars: (mtg?.turns ?? []).reduce((s, t) => s + t.text.length, 0),
				translationChars: 0,
				annotationCount: mtg?.annotations.length ?? 0,
				pluginRunCount: mtg?.pluginRuns.length ?? 0,
				artifactCount: mtg?.artifactCount ?? 0,
				micAudioBytes: 0,
				remoteAudioBytes: 0,
				audioBytes: 0,
				artifactBytes: 0,
				workspaceChars: 0,
				notesChars: 0,
			},
			totals: {
				requests: 4,
				errors: 0,
				toolCalls: 1,
				inputTokens: 1200,
				outputTokens: 420,
				cachedTokens: 300,
				totalTokens: 1620,
				hasEstimatedTokens: false,
				inputChars: 2400,
				outputChars: 840,
				audioMs: (mtg?.durationSec ?? 0) * 1000,
				outputAudioMs: 0,
				inputBytes: 0,
				outputBytes: 0,
				totalLatencyMs: 8,
				avgLatencyMs: 2,
				p95LatencyMs: 4,
			},
			byCategory: [],
			byModel: [],
			recentEvents: [],
		}
	}

	subscribeLiveEvents(handlers: LiveEventStreamHandlers): () => void {
		this.listeners.add(handlers)
		return () => {
			this.listeners.delete(handlers)
			if (this.listeners.size === 0) {
				this.stopPulseTimer()
			}
		}
	}
}
