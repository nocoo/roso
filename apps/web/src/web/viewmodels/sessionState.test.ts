import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MeetingDetail } from '../../shared/types.ts'
import {
	applyOptimisticActionStatus,
	applyOptimisticBatchActionStatus,
	applyOptimisticLiveTranslatePatch,
	applyOptimisticMeetingPatch,
	applyOptimisticSpeakerOverride,
	applyOptimisticTagReorder,
	applyOptimisticTranslationPatch,
	buildMeetingTimeline,
	collectSpeakerCandidates,
	createInitialSessionState,
	deriveLiveStageModels,
	filterMeetingsForView,
	filterUpNextMeetings,
	findMatchingNodeIdByMs,
	findNearestTurnIndexByMs,
	formatCompactDuration,
	formatDocumentTitle,
	formatDurationClock,
	formatNotesAsMarkdown,
	formatParalinguisticBadge,
	formatScheduledWindow,
	groupUpcomingMeetings,
	hydrateMeetingDetail,
	mergeTelemetryEntries,
	paralinguisticThresholds,
	parseTimelineNodeStartMs,
	partitionUpcomingMeetings,
	reduceLiveWsEvent,
	resolveTurnCalibrationState,
	sceneAccentColor,
	summarizeMeetingReview,
	summarizeSystemMonitor,
	summarizeVaultMetrics,
} from './sessionState.ts'

function makeSampleDetail(id = 'mtg-1'): MeetingDetail {
	return {
		id,
		title: '存储架构评审',
		scene: '技术评审',
		status: 'live',
		mode: 'dual',
		languages: '中英',
		dirName: '2026-12-08_1000_storage',
		agenda: '确定 SQLite 双库设计',
		description: '',
		durationSec: 120,
		artifactCount: 0,
		snippet: '初始片段',
		overview: '',
		decisions: [],
		translation: { enabled: false, targetLang: 'zh', scope: 'auto' },
		tagIds: [],
		createdAt: '2026-12-08T02:00:00.000Z',
		updatedAt: '2026-12-08T02:00:00.000Z',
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
		pluginRuns: [],
		hasAudio: { mic: true, remote: true },
	}
}

describe('sessionState ViewModel reducer', () => {
	it('formats clocks and filters meetings by tag, series, and query', () => {
		assert.equal(formatDurationClock(65), '01:05')
		assert.equal(formatDurationClock(3665), '1:01:05')

		const m1 = {
			...makeSampleDetail('m1'),
			seriesId: 'ser-1',
			tagIds: ['tag-1'],
			syncStatus: 'synced' as const,
			sourceDeviceName: 'MacBook-A',
		}
		const m2 = {
			...makeSampleDetail('m2'),
			title: '儿科复诊',
			scene: '医疗问诊' as const,
			tagIds: ['tag-2'],
			syncStatus: 'local' as const,
			sourceDeviceName: 'MacBook-B',
		}

		assert.equal(filterMeetingsForView([m1, m2]).length, 2)
		assert.equal(filterMeetingsForView([m1, m2], { tagId: 'tag-1' }).length, 1)
		assert.equal(filterMeetingsForView([m1, m2], { tagId: 'tag-2' })[0]?.id, 'm2')
		assert.equal(filterMeetingsForView([m1, m2], { seriesId: 'ser-1' })[0]?.id, 'm1')
		assert.equal(filterMeetingsForView([m1, m2], { query: '儿科' })[0]?.id, 'm2')
		assert.equal(filterMeetingsForView([m1, m2], { syncFilter: 'synced' })[0]?.id, 'm1')
		assert.equal(filterMeetingsForView([m1, m2], { syncFilter: 'unsynced' })[0]?.id, 'm2')

		let s = createInitialSessionState()
		s = reduceLiveWsEvent(s, {
			type: 'tags_updated',
			tags: [
				{
					id: 'tag-1',
					name: '架构',
					color: 'blue',
					sortOrder: 0,
					createdAt: '2026-12-08T02:00:00.000Z',
				},
			],
		})
		s = { ...s, selectedTagId: 'tag-1' }
		assert.equal(s.tags.length, 1)
		// Removing selected tag resets selectedTagId to null
		s = reduceLiveWsEvent(s, { type: 'tags_updated', tags: [] })
		assert.equal(s.selectedTagId, null)

		s = reduceLiveWsEvent(s, {
			type: 'series_updated',
			series: [
				{
					id: 'ser-1',
					name: '双周架构例会',
					color: 'violet',
					description: '',
					createdAt: '2026-12-08T02:00:00.000Z',
					updatedAt: '2026-12-08T02:00:00.000Z',
				},
			],
		})
		assert.equal(s.series.length, 1)
	})

	it('hydrates detail and reduces all LiveWsEvent variants immutably', () => {
		let state = createInitialSessionState()
		const detail = makeSampleDetail('mtg-1')
		state = hydrateMeetingDetail(state, detail, 'live')
		assert.equal(state.activeView, 'live')
		assert.equal(state.meetings.length, 1)

		// Audio levels (ignored for other meeting, applied for active)
		state = reduceLiveWsEvent(state, {
			type: 'audio_level',
			meetingId: 'other',
			mic: 0.9,
			remote: 0.9,
		})
		assert.equal(state.audioLevels.mic, 0)

		state = reduceLiveWsEvent(state, {
			type: 'audio_level',
			meetingId: 'mtg-1',
			mic: 0.42,
			remote: 0.61,
		})
		assert.equal(state.audioLevels.mic, 0.42)

		// Interim progressive deltas -> identical event returns same state reference -> Committed -> Updated turn
		state = reduceLiveWsEvent(state, {
			type: 'transcript_interim',
			meetingId: 'mtg-1',
			turn: {
				id: 'interim-mic',
				at: '00:01',
				track: 'mic',
				speaker: '我',
				text: '草稿...',
				confirmedText: '草稿',
				hypothesisText: '...',
				startMs: 0,
				endMs: 400,
				final: false,
			},
		})
		assert.equal(state.interimByTrack.mic?.text, '草稿...')

		// Repeated identical interim does not mutate state or trigger spurious re-render
		const sameState = reduceLiveWsEvent(state, {
			type: 'transcript_interim',
			meetingId: 'mtg-1',
			turn: {
				id: 'interim-mic',
				at: '00:01',
				track: 'mic',
				speaker: '我',
				text: '草稿...',
				confirmedText: '草稿',
				hypothesisText: '...',
				startMs: 0,
				endMs: 500,
				final: false,
			},
		})
		assert.equal(sameState, state)

		state = reduceLiveWsEvent(state, {
			type: 'transcript_interim',
			meetingId: 'mtg-1',
			turn: {
				id: 'interim-mic',
				at: '00:01',
				track: 'mic',
				speaker: '我',
				text: '草稿变长了',
				confirmedText: '草稿变长',
				hypothesisText: '了',
				startMs: 0,
				endMs: 700,
				final: false,
			},
		})
		assert.equal(state.interimByTrack.mic?.confirmedText, '草稿变长')
		assert.equal(state.interimByTrack.mic?.hypothesisText, '了')

		// Metadata/enrichment commit without explicit tail must NOT erase active live speech caption
		state = reduceLiveWsEvent(state, {
			type: 'transcript_committed',
			meetingId: 'mtg-1',
			turn: {
				id: 't-001',
				at: '00:01',
				track: 'mic',
				speaker: '我',
				text: '正式句子',
				startMs: 0,
				endMs: 900,
				final: true,
			},
		})
		assert.equal(state.interimByTrack.mic?.text, '草稿变长了')
		assert.deepEqual(state.recentCommittedTurnIds, ['t-001'])
		assert.equal(state.activeDetail?.turns.length, 1)

		// Live publication commit with explicit residual tail updates caption atomically
		state = reduceLiveWsEvent(state, {
			type: 'transcript_committed',
			meetingId: 'mtg-1',
			turn: {
				id: 't-001',
				at: '00:01',
				track: 'mic',
				speaker: '我',
				text: '正式句子',
				translation: 'Formal sentence',
				startMs: 0,
				endMs: 900,
				final: true,
			},
			tail: {
				track: 'mic',
				turn: {
					id: 'interim-mic',
					at: '00:02',
					track: 'mic',
					speaker: '我',
					text: '下一句残余',
					startMs: 900,
					endMs: 1200,
					final: false,
				},
			},
		})
		assert.equal(state.activeDetail?.turns[0]?.translation, 'Formal sentence')
		assert.equal(state.interimByTrack.mic?.text, '下一句残余')

		// Bulk transcript update with explicit null tail clears caption cleanly
		state = reduceLiveWsEvent(state, {
			type: 'transcript_updated',
			meetingId: 'mtg-1',
			turns: state.activeDetail?.turns ?? [],
			tails: [{ track: 'mic', turn: null }],
			glossaryAdds: ['Rosō'],
		})
		assert.equal(state.interimByTrack.mic, undefined)
		assert.deepEqual(state.glossary, ['Rosō'])

		// Workspace & AI status
		state = reduceLiveWsEvent(state, {
			type: 'ai_status',
			meetingId: 'mtg-1',
			busy: true,
			label: '梳理中',
			countdown: 0,
		})
		assert.equal(state.aiStatus.busy, true)

		state = reduceLiveWsEvent(state, {
			type: 'workspace_updated',
			meetingId: 'mtg-1',
			focusId: 'summary',
			toolLabel: 'update_executive_summary',
			workspace: {
				meetingId: 'mtg-1',
				revision: 2,
				executiveSummary: {
					overview: '新总览',
					decisions: ['定稿双库'],
					actions: [],
				},
				entities: [],
				timelineNodes: [],
			},
		})
		assert.equal(state.activeDetail?.overview, '新总览')
		assert.equal(state.aiStatus.focusId, 'summary')

		// Annotations (insert + update)
		state = reduceLiveWsEvent(state, {
			type: 'annotation_updated',
			meetingId: 'mtg-1',
			annotation: {
				id: 'ann-1',
				meetingId: 'mtg-1',
				scope: 'workspace',
				targetId: 'summary',
				quote: '双库',
				note: '加 0600 说明',
				status: 'pending',
				createdAt: '2026-12-08T02:01:00.000Z',
			},
		})
		state = reduceLiveWsEvent(state, {
			type: 'annotation_updated',
			meetingId: 'mtg-1',
			annotation: {
				id: 'ann-1',
				meetingId: 'mtg-1',
				scope: 'workspace',
				targetId: 'summary',
				quote: '双库',
				note: '加 0600 说明',
				status: 'applied',
				result: '已补充',
				createdAt: '2026-12-08T02:01:00.000Z',
			},
		})
		assert.equal(state.activeDetail?.annotations[0]?.status, 'applied')
		// Out-of-order pending HTTP response must not regress applied WS state
		state = reduceLiveWsEvent(state, {
			type: 'annotation_updated',
			meetingId: 'mtg-1',
			annotation: {
				id: 'ann-1',
				meetingId: 'mtg-1',
				scope: 'workspace',
				targetId: 'summary',
				quote: '双库',
				note: '加 0600 说明',
				status: 'pending',
				createdAt: '2026-12-08T02:01:00.000Z',
			},
		})
		assert.equal(state.activeDetail?.annotations[0]?.status, 'applied')

		// Notes, Meeting Status & Plugin Run
		state = reduceLiveWsEvent(state, {
			type: 'notes_updated',
			meetingId: 'mtg-1',
			notes: {
				overview: '会后定稿',
				decisions: ['D1'],
				actions: [],
				risks: [],
				chapters: [{ at: 0, label: '开场' }],
			},
		})
		assert.equal(state.activeDetail?.notes.overview, '会后定稿')

		state = reduceLiveWsEvent(state, {
			type: 'meeting_status',
			meeting: {
				...detail,
				title: '终版自动标题',
				overview: '会后定稿',
				status: 'completed',
				durationSec: 300,
			},
		})
		assert.equal(state.activeDetail?.status, 'completed')
		assert.equal(state.activeDetail?.title, '终版自动标题')

		state = reduceLiveWsEvent(state, {
			type: 'plugin_run',
			run: {
				runId: 'run-1',
				pluginId: 'pptx-deck',
				commandId: 'export-pptx',
				scope: 'meeting',
				meetingIds: ['mtg-1'],
				status: 'running',
				steps: ['Step 1'],
				currentStep: 0,
				results: [],
				createdAt: '2026-12-08T02:05:00.000Z',
			},
		})
		state = reduceLiveWsEvent(state, {
			type: 'plugin_run',
			run: {
				runId: 'run-1',
				pluginId: 'pptx-deck',
				commandId: 'export-pptx',
				scope: 'meeting',
				meetingIds: ['mtg-1'],
				status: 'succeeded',
				steps: ['Step 1'],
				currentStep: 1,
				results: [{ kind: 'markdown', title: 'Deck', content: '# Slide 1' }],
				createdAt: '2026-12-08T02:05:00.000Z',
			},
		})
		assert.equal(state.pluginRuns[0]?.status, 'succeeded')
		assert.equal(state.activeDetail?.pluginRuns[0]?.status, 'succeeded')

		// Events targeting non-active meetings do not mutate activeDetail
		const untouched = reduceLiveWsEvent(state, {
			type: 'workspace_updated',
			meetingId: 'other-mtg',
			workspace: detail.workspace,
		})
		assert.equal(untouched.activeDetail?.overview, '会后定稿')
		const untouchedNotes = reduceLiveWsEvent(state, {
			type: 'notes_updated',
			meetingId: 'other-mtg',
			notes: detail.notes,
		})
		assert.equal(untouchedNotes.activeDetail?.notes.overview, '会后定稿')
		const firstAnn = state.activeDetail?.annotations[0]
		assert.ok(firstAnn)
		const untouchedAnn = reduceLiveWsEvent(state, {
			type: 'annotation_updated',
			meetingId: 'other-mtg',
			annotation: firstAnn,
		})
		assert.equal(untouchedAnn.activeDetail?.annotations.length, 1)
		const untouchedAi = reduceLiveWsEvent(state, {
			type: 'ai_status',
			meetingId: 'other-mtg',
			busy: false,
			label: 'idle',
			countdown: 10,
		})
		assert.equal(untouchedAi.aiStatus.busy, true)
		const newMtgState = reduceLiveWsEvent(state, {
			type: 'meeting_status',
			meeting: { ...detail, id: 'mtg-new', title: '新会议' },
		})
		assert.equal(newMtgState.meetings.length, 2)

		// Re-hydrating same meeting preserves interim map; non-active turn & transcript_updated branches
		const rehydrated = hydrateMeetingDetail(newMtgState, detail)
		assert.equal(rehydrated.activeMeetingId, 'mtg-1')
		const ignoredTurn = reduceLiveWsEvent(rehydrated, {
			type: 'transcript_committed',
			meetingId: 'other-mtg',
			turn: {
				id: 't-x',
				at: '00:02',
				track: 'mic',
				speaker: '我',
				text: 'x',
				startMs: 0,
				endMs: 100,
				final: true,
			},
		})
		assert.equal(ignoredTurn.activeDetail?.turns.length, 0)
		const nonActiveBulk = reduceLiveWsEvent(rehydrated, {
			type: 'transcript_updated',
			meetingId: 'other-mtg',
			turns: [],
		})
		assert.equal(nonActiveBulk.activeDetail?.id, 'mtg-1')
		const otherPluginRun = reduceLiveWsEvent(rehydrated, {
			type: 'plugin_run',
			run: {
				runId: 'run-other',
				pluginId: 'weekly-report',
				commandId: 'weekly-digest',
				scope: 'workspace',
				meetingIds: ['other-mtg'],
				status: 'succeeded',
				steps: ['s'],
				currentStep: 1,
				results: [],
				createdAt: '2026-12-08T02:06:00.000Z',
			},
		})
		assert.equal(otherPluginRun.pluginRuns.length, 2)

		// Deleting non-active and active meetings via meeting_deleted WS event
		const afterOtherDel = reduceLiveWsEvent(otherPluginRun, {
			type: 'meeting_deleted',
			meetingId: 'mtg-new',
		})
		assert.equal(afterOtherDel.meetings.length, 1)
		assert.equal(afterOtherDel.activeMeetingId, 'mtg-1')

		const afterActiveDel = reduceLiveWsEvent(afterOtherDel, {
			type: 'meeting_deleted',
			meetingId: 'mtg-1',
		})
		assert.equal(afterActiveDel.meetings.length, 0)
		assert.equal(afterActiveDel.activeMeetingId, null)
		assert.equal(afterActiveDel.activeDetail, null)
		assert.equal(afterActiveDel.activeView, 'meetings')

		// Telemetry reducer & summarizeSystemMonitor
		let telState = createInitialSessionState()
		for (let i = 0; i < 45; i++) {
			telState = reduceLiveWsEvent(telState, {
				type: 'telemetry_event',
				entry: {
					id: `t-${i}`,
					at: `2026-12-09T00:00:${String(i).padStart(2, '0')}.000Z`,
					kind: 'workspace',
					status: 'ok',
					label: `tick-${i}`,
				},
			})
		}
		assert.equal(telState.telemetry.length, 40)

		telState = reduceLiveWsEvent(telState, {
			type: 'telemetry_event',
			entry: {
				id: 'tr-1',
				at: '2026-12-09T01:00:00.000Z',
				kind: 'translation',
				status: 'running',
				label: '实时翻译中…',
			},
		})
		const summaryBusy = summarizeSystemMonitor({
			meetings: [makeSampleDetail('m-live')],
			settings: null,
			helperReachable: true,
			daemonError: null,
			telemetry: telState.telemetry,
			aiStatus: telState.aiStatus,
		})
		assert.equal(summaryBusy.subsystems.translation.label, '翻译中')
		assert.equal(summaryBusy.subsystems.helper.status, 'ok')
		assert.equal(summaryBusy.anyBusy, true)

		telState = reduceLiveWsEvent(telState, {
			type: 'telemetry_event',
			entry: {
				id: 'tr-1',
				at: '2026-12-09T01:00:01.000Z',
				kind: 'translation',
				status: 'ok',
				label: '翻译完成',
				latencyMs: 185,
			},
		})
		assert.equal(telState.telemetry[0]?.id, 'tr-1')
		assert.equal(telState.telemetry[0]?.status, 'ok')

		const summaryReady = summarizeSystemMonitor({
			meetings: [
				{
					...makeSampleDetail('m-live-tr'),
					translation: { enabled: true, targetLang: 'zh', scope: 'auto' },
				},
			],
			settings: null,
			helperReachable: false,
			daemonError: null,
			telemetry: telState.telemetry,
			aiStatus: telState.aiStatus,
		})
		assert.equal(summaryReady.subsystems.translation.label, '就绪')
		assert.equal(summaryReady.categoryStats.translation.ok, 1)

		const summaryErr = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: false,
			daemonError: 'offline',
			telemetry: mergeTelemetryEntries(
				[],
				[
					{
						id: 'tr-err',
						at: '2026-12-09T01:02:00.000Z',
						kind: 'translation',
						status: 'error',
						label: '翻译失败',
					},
				],
			),
			aiStatus: telState.aiStatus,
		})
		assert.equal(summaryErr.subsystems.translation.label, '异常')
		assert.equal(summaryErr.subsystems.daemon.status, 'error')
		assert.equal(summaryErr.hasError, true)

		const summaryBatchRun = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: false,
			daemonError: null,
			telemetry: [
				{
					id: 'batch-1',
					at: '2026-12-09T01:03:00.000Z',
					kind: 'batch',
					status: 'running',
					label: 'Batch 精校中',
				},
			],
			aiStatus: telState.aiStatus,
		})
		assert.equal(summaryBatchRun.subsystems.batch.label, '精校中')
		const summaryBatchOk = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: false,
			daemonError: null,
			telemetry: [
				{
					id: 'batch-2',
					at: '2026-12-09T01:04:00.000Z',
					kind: 'batch',
					status: 'ok',
					label: 'Batch 精校上屏',
				},
			],
			aiStatus: telState.aiStatus,
		})
		assert.equal(summaryBatchOk.subsystems.batch.label, '已上屏')
		const summaryBatchFb = summarizeSystemMonitor({
			meetings: [],
			settings: null,
			helperReachable: false,
			daemonError: null,
			telemetry: [
				{
					id: 'batch-3',
					at: '2026-12-09T01:05:00.000Z',
					kind: 'batch',
					status: 'fallback',
					label: '流式降级落盘',
				},
			],
			aiStatus: telState.aiStatus,
		})
		assert.equal(summaryBatchFb.subsystems.batch.label, '流式降级')
	})

	it('derives live stage model chips with request-active blinking states', () => {
		const geminiSettings = {
			workspaceRootDir: '/tmp/vault',
			theme: 'light' as const,
			locale: 'zh' as const,
			llm: {
				baseUrl: 'http://127.0.0.1:3425/v1',
				model: 'group/workflow',
				reasoningEffort: 'medium' as const,
				hasApiKey: true,
			},
			translationLlm: {
				baseUrl: 'http://127.0.0.1:3425/v1',
				model: 'group/coding-fast',
				reasoningEffort: 'low' as const,
				hasApiKey: true,
			},
			stt: {
				provider: 'gemini' as const,
				baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
				hasApiKey: true,
				apiKeySource: 'env' as const,
				streamingModel: 'gemini-transcribe-live-1',
				batchModel: 'gemini-transcribe-1',
				maiBaseUrl: '',
				hasMaiApiKey: false,
				maiApiKeySource: 'none' as const,
				maiStreamingDeployment: 'mai-transcribe-2-streaming',
				maiFastModel: 'MAI-Transcribe-2.5',
				batchProvider: 'auto' as const,
				kiwyBaseUrl: 'http://127.0.0.1:37070/v1',
				kiwyModel: 'stt/default',
			},
			audioIntel: {
				enabled: false,
				diarizationModel: 'diarization/default',
				paralinguisticsEnabled: true,
			},
			translation: { enabled: false, targetLang: 'zh' as const, scope: 'auto' as const },
			liveTranslate: {
				enabledByDefault: false,
				baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
				hasApiKey: true,
				apiKeySource: 'magpie' as const,
				profile: 'gemini-4-live-translate' as const,
				voiceName: 'Charon' as const,
				targetLanguage: 'zh-CN' as const,
				sourceTrack: 'remote' as const,
				outputRoute: 'auto' as const,
				volume: 1,
				useGlossary: true,
			},
			cloudSync: {
				enabled: false,
				connected: false,
				endpoint: 'https://roso-sync.worker.hexly.ai',
				deviceId: 'dev-test',
				deviceName: 'TestMac',
				userEmail: '',
				audioPolicy: 'compressed' as const,
			},
			enabledPlugins: [],
			stats: { meetingCount: 0, turnCount: 0 },
		}

		// Active interim audio + Batch running + translation running
		const busy = deriveLiveStageModels({
			settings: geminiSettings,
			telemetry: [
				{
					id: 'batch-run',
					at: '2026-12-09T01:05:00.000Z',
					kind: 'batch',
					status: 'running',
					label: 'Batch 精校中…',
					model: 'MAI-Transcribe-2.5',
				},
				{
					id: 'tr-run',
					at: '2026-12-09T01:04:59.000Z',
					kind: 'translation',
					status: 'running',
					label: '实时翻译中…',
					model: 'mock-llm',
				},
			],
			paused: false,
			interimActive: true,
			audioActive: false,
			translateEnabled: true,
		})
		assert.equal(busy.stt.model, 'gemini-transcribe-live-1')
		assert.equal(busy.stt.state, 'busy')
		assert.equal(busy.batch.model, 'MAI-Transcribe-2.5')
		assert.equal(busy.batch.state, 'busy')
		assert.equal(busy.translation.model, 'group/coding-fast')
		assert.equal(busy.translation.state, 'busy')

		// STT error + Batch fallback + translation error
		const errState = deriveLiveStageModels({
			settings: geminiSettings,
			telemetry: [
				{
					id: 'batch-fb',
					at: '2026-12-09T01:06:00.000Z',
					kind: 'batch',
					status: 'fallback',
					label: '流式降级落盘',
				},
				{
					id: 'tr-err',
					at: '2026-12-09T01:05:55.000Z',
					kind: 'translation',
					status: 'error',
					label: '翻译失败',
				},
				{
					id: 'stt-err',
					at: '2026-12-09T01:05:50.000Z',
					kind: 'stt',
					status: 'error',
					label: 'STT 流异常',
				},
			],
			paused: false,
			interimActive: false,
			audioActive: false,
			translateEnabled: true,
		})
		assert.equal(errState.stt.state, 'error')
		assert.equal(errState.batch.state, 'wait')
		assert.equal(errState.translation.state, 'error')

		const mockIdle = deriveLiveStageModels({
			settings: { ...geminiSettings, stt: { ...geminiSettings.stt, provider: 'mock' } },
			telemetry: [
				{
					id: 'batch-ok',
					at: '2026-12-09T01:07:00.000Z',
					kind: 'batch',
					status: 'ok',
					label: 'Batch 精校上屏',
				},
				{
					id: 'tr-ok',
					at: '2026-12-09T01:06:58.000Z',
					kind: 'translation',
					status: 'ok',
					label: '翻译完成',
				},
			],
			paused: false,
			interimActive: false,
			audioActive: false,
			translateEnabled: false,
		})
		assert.equal(mockIdle.stt.model, 'mock-stt')
		assert.equal(mockIdle.stt.state, 'ok')
		assert.equal(mockIdle.batch.state, 'ok')
		assert.equal(mockIdle.translation.state, 'idle')

		const pausedState = deriveLiveStageModels({
			settings: null,
			telemetry: [],
			paused: true,
			interimActive: true,
			audioActive: true,
			translateEnabled: true,
		})
		assert.equal(pausedState.stt.model, 'gemini-transcribe-live-1')
		assert.equal(pausedState.stt.state, 'idle')
		assert.equal(pausedState.batch.state, 'idle')
		assert.equal(pausedState.translation.state, 'idle')

		const activeDefault = deriveLiveStageModels({
			settings: null,
			telemetry: [
				{
					id: 'batch-err',
					at: '2026-12-09T01:08:00.000Z',
					kind: 'batch',
					status: 'error',
					label: '区间待恢复',
				},
			],
			paused: false,
			interimActive: false,
			audioActive: true,
			translateEnabled: true,
		})
		assert.equal(activeDefault.stt.state, 'busy')
		assert.equal(activeDefault.batch.state, 'error')
		assert.equal(activeDefault.translation.state, 'ok')
		assert.equal(activeDefault.diarization, undefined)

		// Audio-Intel enabled: diarization + Batch + Decision 2 tone chips & monitor subsystem states
		const enabledSettings = {
			...geminiSettings,
			audioIntel: { ...geminiSettings.audioIntel, enabled: true, paralinguisticsEnabled: true },
		}
		const reachableHealth = {
			reachable: true,
			gatewayUrl: 'http://127.0.0.1:37070/v1',
			diarization: {
				ready: true,
				model: 'nemotron-3-diarization-8bit',
				activeSessions: 0,
				vramMb: 102.4,
			},
		}
		const unreachableHealth = {
			...reachableHealth,
			reachable: false,
			error: 'connection refused',
		}

		const diarReady = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: reachableHealth,
			telemetry: [],
			paused: false,
			interimActive: false,
			audioActive: false,
			remoteAudioActive: false,
			translateEnabled: false,
		})
		assert.equal(diarReady.diarization?.model, 'nemotron-3-diarization-8bit')
		assert.equal(diarReady.diarization?.state, 'ok')
		assert.equal(diarReady.diarization?.meta, '102 MB VRAM')
		assert.equal(diarReady.audioJev?.model, 'gemini-decision-2')
		assert.equal(diarReady.audioJev?.state, 'ok')
		assert.equal(diarReady.audioJev?.statusText, '准实时待命')
		assert.equal(diarReady.audioJev?.meta, '云端多模态 · 实时')
		assert.equal(diarReady.batch.model, 'gemini-transcribe-1')
		assert.equal(diarReady.batch.state, 'ok')
		assert.equal(diarReady.batch.statusText, '水位待命')
		assert.equal(diarReady.workspace.label, '整理')
		assert.equal(diarReady.workspace.state, 'ok')

		const toneWarnStates = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: reachableHealth,
			telemetry: [
				{
					id: 'aj-warn',
					at: '2026-12-09T01:12:00.000Z',
					kind: 'audio_jev',
					status: 'fallback',
					label: '语气冲突预警',
					detail: '远端-1 · 急躁 88%',
					model: 'gemini-decision-2',
				},
			],
			aiStatus: { busy: true, label: '正在梳理…', countdown: 0 },
			paused: false,
			interimActive: false,
			audioActive: false,
			remoteAudioActive: false,
			translateEnabled: false,
		})
		assert.equal(toneWarnStates.audioJev?.label, '语调')
		assert.equal(toneWarnStates.audioJev?.state, 'wait')
		assert.equal(toneWarnStates.audioJev?.meta, '云端多模态 · 实时')
		assert.equal(toneWarnStates.workspace.state, 'busy')
		assert.equal(toneWarnStates.workspace.statusText, '正在梳理…')

		const localOnlyNoTone = deriveLiveStageModels({
			settings: {
				...enabledSettings,
				stt: { ...enabledSettings.stt, privacyRoute: 'local_only' as const },
			},
			audioIntelHealth: reachableHealth,
			telemetry: [],
			paused: false,
			interimActive: false,
			audioActive: true,
			remoteAudioActive: false,
			translateEnabled: false,
		})
		assert.equal(localOnlyNoTone.audioJev, undefined)
		assert.equal(localOnlyNoTone.batch.state, 'busy')

		const toneRunningAndCountdown = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: reachableHealth,
			telemetry: [
				{
					id: 'aj-run',
					at: '2026-12-09T01:13:00.000Z',
					kind: 'audio_jev',
					status: 'running',
					label: 'Decision 2 语调分析…',
					model: 'gemini-decision-2',
				},
				{
					id: 'stt-ok',
					at: '2026-12-09T01:13:01.000Z',
					kind: 'stt',
					status: 'ok',
					label: 'STT 流已连接',
				},
				{
					id: 'diar-ok',
					at: '2026-12-09T01:13:02.000Z',
					kind: 'diarization',
					status: 'ok',
					label: 'Nemotron 分离已连接',
				},
				{
					id: 'batch-ok',
					at: '2026-12-09T01:13:03.000Z',
					kind: 'batch',
					status: 'ok',
					label: 'Batch 精校上屏',
				},
				{
					id: 'ws-ok',
					at: '2026-12-09T01:13:04.000Z',
					kind: 'workspace',
					status: 'ok',
					label: '增量整理完成',
				},
				{
					id: 'tr-err',
					at: '2026-12-09T01:13:05.000Z',
					kind: 'translation',
					status: 'error',
					label: '翻译失败',
				},
			],
			aiStatus: { busy: false, label: '监听中', countdown: 42 },
			paused: false,
			interimActive: false,
			audioActive: false,
			remoteAudioActive: false,
			translateEnabled: true,
		})
		assert.equal(toneRunningAndCountdown.audioJev?.state, 'busy')
		assert.equal(toneRunningAndCountdown.audioJev?.statusText, '分析中')
		assert.equal(toneRunningAndCountdown.batch.state, 'ok')
		assert.equal(toneRunningAndCountdown.workspace.statusText, '监听中 · 42s')
		assert.equal(toneRunningAndCountdown.translation.state, 'error')

		const toneErrorAndWsError = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: reachableHealth,
			telemetry: [
				{
					id: 'aj-err',
					at: '2026-12-09T01:14:00.000Z',
					kind: 'audio_jev',
					status: 'error',
					label: 'Decision 2 分析失败',
					detail: 'HTTP 429',
					model: 'gemini-decision-2',
				},
				{
					id: 'ws-err',
					at: '2026-12-09T01:14:01.000Z',
					kind: 'workspace',
					status: 'error',
					label: '整理失败',
				},
			],
			paused: false,
			interimActive: false,
			audioActive: false,
			translateEnabled: false,
		})
		assert.equal(toneErrorAndWsError.audioJev?.state, 'error')
		assert.equal(toneErrorAndWsError.workspace.state, 'error')

		// Decision 2 paralinguistics chip shows even when local Kiwy diarization is disabled
		const d2LiveTone = deriveLiveStageModels({
			settings: {
				...enabledSettings,
				audioIntel: {
					...enabledSettings.audioIntel,
					enabled: false,
					paralinguisticsEnabled: true,
				},
			},
			telemetry: [
				{
					id: 'd2-tone-warn',
					at: '2026-12-09T01:14:10.000Z',
					kind: 'audio_jev',
					status: 'fallback',
					label: '语气冲突预警',
					detail: '远端-1 · 平静 51% · 冲突 57%',
					model: 'gemini-decision-2',
				},
			],
			paused: false,
			interimActive: false,
			audioActive: true,
			translateEnabled: false,
		})
		assert.equal(d2LiveTone.diarization, undefined)
		assert.equal(d2LiveTone.audioJev?.model, 'gemini-decision-2')
		assert.equal(d2LiveTone.audioJev?.state, 'wait')
		assert.equal(d2LiveTone.audioJev?.statusText, '冲突预警')
		assert.equal(d2LiveTone.audioJev?.meta, '云端多模态 · 实时')

		// Turning paralinguistics off hides the tone chip
		const d2Off = deriveLiveStageModels({
			settings: {
				...enabledSettings,
				audioIntel: { ...enabledSettings.audioIntel, paralinguisticsEnabled: false },
			},
			audioIntelHealth: reachableHealth,
			telemetry: [],
			paused: false,
			interimActive: false,
			audioActive: false,
			translateEnabled: false,
		})
		assert.equal(d2Off.audioJev, undefined)

		const allPaused = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: reachableHealth,
			telemetry: [],
			paused: true,
			interimActive: false,
			audioActive: false,
			translateEnabled: false,
		})
		assert.equal(allPaused.audioJev?.state, 'idle')
		assert.equal(allPaused.workspace.state, 'idle')
		assert.equal(allPaused.workspace.statusText, '已暂停整理')

		const diarBusy = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: reachableHealth,
			telemetry: [],
			paused: false,
			interimActive: false,
			audioActive: true,
			remoteAudioActive: true,
			translateEnabled: false,
		})
		assert.equal(diarBusy.diarization?.state, 'busy')

		const diarError = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: unreachableHealth,
			telemetry: [],
			paused: false,
			interimActive: false,
			audioActive: false,
			remoteAudioActive: false,
			translateEnabled: false,
		})
		assert.equal(diarError.diarization?.state, 'error')
		assert.equal(diarError.diarization?.detail, 'connection refused')

		const diarPaused = deriveLiveStageModels({
			settings: enabledSettings,
			audioIntelHealth: reachableHealth,
			telemetry: [],
			paused: true,
			interimActive: false,
			audioActive: true,
			remoteAudioActive: true,
			translateEnabled: false,
		})
		assert.equal(diarPaused.diarization?.state, 'idle')

		const monOff = summarizeSystemMonitor({
			meetings: [],
			settings: geminiSettings,
			helperReachable: false,
			audioIntelHealth: null,
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monOff.subsystems.audioIntel.status, 'idle')
		assert.equal(monOff.subsystems.audioIntel.label, '未开启')

		const monReady = summarizeSystemMonitor({
			meetings: [],
			settings: enabledSettings,
			helperReachable: true,
			audioIntelHealth: reachableHealth,
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monReady.subsystems.audioIntel.status, 'ok')
		assert.equal(monReady.subsystems.audioIntel.meta, '102MB')
		assert.equal(monReady.subsystems.batch.label, '就绪')
		assert.equal(monReady.hasError, false)

		const monBusy = summarizeSystemMonitor({
			meetings: [],
			settings: enabledSettings,
			helperReachable: true,
			audioIntelHealth: {
				...reachableHealth,
				diarization: { ...reachableHealth.diarization, activeSessions: 1, vramMb: 0 },
			},
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monBusy.subsystems.audioIntel.status, 'busy')
		assert.equal(monBusy.subsystems.audioIntel.label, '分离中')
		assert.equal(monBusy.subsystems.audioIntel.meta, 'diar')

		const monUnreachable = summarizeSystemMonitor({
			meetings: [],
			settings: enabledSettings,
			helperReachable: true,
			audioIntelHealth: unreachableHealth,
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monUnreachable.subsystems.audioIntel.status, 'error')
		assert.equal(monUnreachable.hasError, true)

		const monProbing = summarizeSystemMonitor({
			meetings: [],
			settings: enabledSettings,
			helperReachable: true,
			audioIntelHealth: null,
			daemonError: null,
			telemetry: [
				{
					id: 'diar-err',
					at: '2026-12-09T01:10:00.000Z',
					kind: 'diarization',
					status: 'error',
					label: '分离流断开',
				},
			],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monProbing.subsystems.audioIntel.status, 'idle')
		assert.equal(monProbing.subsystems.audioIntel.label, '探测中')

		const monDiarErr = summarizeSystemMonitor({
			meetings: [],
			settings: enabledSettings,
			helperReachable: true,
			audioIntelHealth: reachableHealth,
			daemonError: null,
			telemetry: [
				{
					id: 'diar-err',
					at: '2026-12-09T01:10:00.000Z',
					kind: 'diarization',
					status: 'error',
					label: '分离流断开',
				},
			],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monDiarErr.subsystems.audioIntel.status, 'error')
		assert.equal(monDiarErr.hasError, true)

		const monDiarBusy = summarizeSystemMonitor({
			meetings: [],
			settings: enabledSettings,
			helperReachable: true,
			audioIntelHealth: {
				...reachableHealth,
				diarization: { ...reachableHealth.diarization, activeSessions: 1, vramMb: 142 },
			},
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monDiarBusy.subsystems.audioIntel.status, 'busy')
		assert.equal(monDiarBusy.subsystems.audioIntel.label, '分离中')
		assert.equal(monDiarBusy.subsystems.audioIntel.meta, '142MB')

		// Larky MAI provider monitor + live stage model derivation
		const maiUnconfigured = {
			...geminiSettings,
			stt: {
				...geminiSettings.stt,
				provider: 'mai' as const,
				maiBaseUrl: '',
				hasMaiApiKey: false,
				maiApiKeySource: 'none' as const,
			},
		}
		const monMaiUnconfigured = summarizeSystemMonitor({
			meetings: [],
			settings: maiUnconfigured,
			helperReachable: true,
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monMaiUnconfigured.subsystems.stt.status, 'error')
		assert.equal(monMaiUnconfigured.subsystems.stt.label, '未配置')
		assert.equal(monMaiUnconfigured.subsystems.stt.meta, 'MAI')

		const maiMissingKey = {
			...geminiSettings,
			stt: {
				...geminiSettings.stt,
				provider: 'mai' as const,
				maiBaseUrl: 'https://larky.example.com/mai',
				hasMaiApiKey: false,
				maiApiKeySource: 'none' as const,
			},
		}
		const monMaiMissingKey = summarizeSystemMonitor({
			meetings: [],
			settings: maiMissingKey,
			helperReachable: true,
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monMaiMissingKey.subsystems.stt.status, 'error')

		const maiConfigured = {
			...geminiSettings,
			stt: {
				...geminiSettings.stt,
				provider: 'mai' as const,
				maiBaseUrl: 'https://larky.example.com/mai',
				hasMaiApiKey: true,
				maiApiKeySource: 'larky' as const,
				maiStreamingDeployment: 'mai-transcribe-2-streaming',
			},
		}
		const monMaiReady = summarizeSystemMonitor({
			meetings: [],
			settings: maiConfigured,
			helperReachable: true,
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
		})
		assert.equal(monMaiReady.subsystems.stt.status, 'ok')
		assert.equal(monMaiReady.subsystems.stt.meta, 'MAI')

		const maiStage = deriveLiveStageModels({
			settings: maiConfigured,
			telemetry: [],
			paused: false,
			interimActive: true,
			audioActive: true,
			translateEnabled: false,
		})
		assert.equal(maiStage.stt.model, 'mai-transcribe-2-streaming')
		assert.equal(maiStage.stt.meta, 'Larky · 16kHz')
		assert.equal(maiStage.stt.state, 'busy')

		const maiGatewayManagedStage = deriveLiveStageModels({
			settings: {
				...maiConfigured,
				stt: { ...maiConfigured.stt, maiStreamingDeployment: '', maiFastModel: '' },
			},
			telemetry: [],
			paused: false,
			interimActive: false,
			audioActive: false,
			translateEnabled: false,
		})
		assert.equal(maiGatewayManagedStage.stt.model, 'MAI Realtime')
		assert.equal(maiGatewayManagedStage.stt.meta, 'Larky · 16kHz')

		// English locale derives English labels across monitor and live stage chips
		const enMonitor = summarizeSystemMonitor({
			meetings: [],
			settings: { ...maiConfigured, locale: 'en' },
			helperReachable: false,
			daemonError: null,
			telemetry: [],
			aiStatus: createInitialSessionState().aiStatus,
			locale: 'en',
		})
		assert.equal(enMonitor.subsystems.daemon.label, 'Daemon Online')
		assert.equal(enMonitor.subsystems.helper.label, 'Standby')
		assert.equal(enMonitor.subsystems.stt.label, 'Ready')

		const enStage = deriveLiveStageModels({
			settings: { ...maiConfigured, locale: 'en' },
			telemetry: [],
			paused: false,
			interimActive: false,
			audioActive: false,
			translateEnabled: false,
			locale: 'en',
		})
		assert.equal(enStage.stt.label, 'STT')
		assert.equal(enStage.stt.statusText, 'Listening')
		assert.equal(enStage.translation.statusText, 'Off')
	})

	it('tracks idle_warning lifecycle and computes vertical meeting timeline bins, synced nodes, and speaker candidates', () => {
		let state = hydrateMeetingDetail(createInitialSessionState(), makeSampleDetail('mtg-idle'))
		state = reduceLiveWsEvent(state, {
			type: 'idle_warning',
			meetingId: 'mtg-idle',
			idleSec: 180,
			autoEndInSec: 120,
			autoEndAtMs: 999_000,
		})
		assert.equal(state.idleWarning?.meetingId, 'mtg-idle')
		assert.equal(state.idleWarning?.idleSec, 180)

		// Ignored idle_cleared for another meeting
		state = reduceLiveWsEvent(state, { type: 'idle_cleared', meetingId: 'other' })
		assert.equal(state.idleWarning?.meetingId, 'mtg-idle')

		// Cleared by matching idle_cleared
		state = reduceLiveWsEvent(state, { type: 'idle_cleared', meetingId: 'mtg-idle' })
		assert.equal(state.idleWarning, null)

		// Re-warned then cleared by meeting_auto_ended
		state = reduceLiveWsEvent(state, {
			type: 'idle_warning',
			meetingId: 'mtg-idle',
			idleSec: 185,
			autoEndInSec: 115,
			autoEndAtMs: 999_000,
		})
		state = reduceLiveWsEvent(state, {
			type: 'meeting_auto_ended',
			meetingId: 'mtg-idle',
			reason: 'idle_timeout',
			idleSec: 300,
		})
		assert.equal(state.idleWarning, null)

		// Re-warned then cleared when live transcript arrives
		state = reduceLiveWsEvent(state, {
			type: 'idle_warning',
			meetingId: 'mtg-idle',
			idleSec: 180,
			autoEndInSec: 120,
			autoEndAtMs: 999_000,
		})
		state = reduceLiveWsEvent(state, {
			type: 'transcript_committed',
			meetingId: 'mtg-idle',
			turn: {
				id: 't1',
				at: '00:10',
				track: 'remote',
				speaker: '远端-2 (Xiaolin)',
				text: '继续讨论 Agent 协作的整体架构与编排方案。',
				startMs: 10_000,
				endMs: 25_000,
				final: true,
			},
		})
		assert.equal(state.idleWarning, null)

		// Re-warned then cleared on meeting_status(paused) and meeting_deleted
		state = reduceLiveWsEvent(state, {
			type: 'idle_warning',
			meetingId: 'mtg-idle',
			idleSec: 180,
			autoEndInSec: 120,
			autoEndAtMs: 999_000,
		})
		state = reduceLiveWsEvent(state, {
			type: 'meeting_status',
			meeting: { ...makeSampleDetail('mtg-idle'), status: 'paused' },
		})
		assert.equal(state.idleWarning, null)

		state = reduceLiveWsEvent(state, {
			type: 'idle_warning',
			meetingId: 'mtg-idle',
			idleSec: 180,
			autoEndInSec: 120,
			autoEndAtMs: 999_000,
		})
		state = reduceLiveWsEvent(state, {
			type: 'transcript_interim',
			meetingId: 'mtg-idle',
			turn: {
				id: 't-int',
				at: '00:11',
				track: 'mic',
				speaker: '我',
				text: 'speaking...',
				startMs: 11_000,
				endMs: 12_000,
				final: false,
			},
		})
		assert.equal(state.idleWarning, null)

		state = reduceLiveWsEvent(state, {
			type: 'idle_warning',
			meetingId: 'mtg-idle',
			idleSec: 180,
			autoEndInSec: 120,
			autoEndAtMs: 999_000,
		})
		state = reduceLiveWsEvent(state, { type: 'meeting_deleted', meetingId: 'mtg-idle' })
		assert.equal(state.idleWarning, null)

		// auto_end_prompt lifecycle: set, hydrate keep/clear, clear on auto_end_cleared, transcript, status change, and meeting_auto_ended
		const liveDetailForAutoEnd = makeSampleDetail('mtg-ai-end')
		state = hydrateMeetingDetail(createInitialSessionState(), liveDetailForAutoEnd, 'live')
		state = reduceLiveWsEvent(state, {
			type: 'auto_end_prompt',
			meetingId: 'mtg-ai-end',
			reason: '参会者已告别结束会议',
			countdownSec: 20,
			autoEndAtMs: 888_000,
		})
		assert.equal(state.autoEndPrompt?.meetingId, 'mtg-ai-end')
		assert.equal(state.autoEndPrompt?.countdownSec, 20)
		// Preserved across live detail re-hydration, cleared on non-live detail
		state = hydrateMeetingDetail(state, liveDetailForAutoEnd)
		assert.equal(state.autoEndPrompt?.meetingId, 'mtg-ai-end')
		// Cleared by auto_end_cleared (and ignored for other meetingId)
		state = reduceLiveWsEvent(state, { type: 'auto_end_cleared', meetingId: 'other-mtg' })
		assert.equal(state.autoEndPrompt?.meetingId, 'mtg-ai-end')
		state = reduceLiveWsEvent(state, { type: 'auto_end_cleared', meetingId: 'mtg-ai-end' })
		assert.equal(state.autoEndPrompt, null)
		// Cleared by new interim or final transcript turn
		state = reduceLiveWsEvent(state, {
			type: 'auto_end_prompt',
			meetingId: 'mtg-ai-end',
			reason: 'bye',
			countdownSec: 20,
			autoEndAtMs: 888_000,
		})
		state = reduceLiveWsEvent(state, {
			type: 'transcript_interim',
			meetingId: 'mtg-ai-end',
			turn: {
				id: 't-int-2',
				at: '00:10',
				track: 'remote',
				speaker: '远端-1',
				text: '补充一句',
				startMs: 10_000,
				endMs: 11_000,
				final: false,
			},
		})
		assert.equal(state.autoEndPrompt, null)
		// Cleared by meeting_auto_ended (ai_farewell)
		state = reduceLiveWsEvent(state, {
			type: 'auto_end_prompt',
			meetingId: 'mtg-ai-end',
			reason: 'bye',
			countdownSec: 20,
			autoEndAtMs: 888_000,
		})
		state = reduceLiveWsEvent(state, {
			type: 'meeting_auto_ended',
			meetingId: 'mtg-ai-end',
			reason: 'ai_farewell',
			idleSec: 28,
			summaryReason: 'bye',
		})
		assert.equal(state.autoEndPrompt, null)
		// Cleared when meeting status changes away from live
		state = reduceLiveWsEvent(state, {
			type: 'auto_end_prompt',
			meetingId: 'mtg-ai-end',
			reason: 'bye',
			countdownSec: 20,
			autoEndAtMs: 888_000,
		})
		state = reduceLiveWsEvent(state, {
			type: 'meeting_status',
			meeting: { ...liveDetailForAutoEnd, status: 'paused' },
		})
		assert.equal(state.autoEndPrompt, null)

		// parseTimelineNodeStartMs
		assert.equal(parseTimelineNodeStartMs('00:00 - 04:20'), 0)
		assert.equal(parseTimelineNodeStartMs('11:52'), 712_000)
		assert.equal(parseTimelineNodeStartMs('1:02:05'), 3_725_000)
		assert.equal(parseTimelineNodeStartMs('无时间戳'), null)

		// Empty timeline defaults cleanly
		const emptyTimeline = buildMeetingTimeline([], [], 0, 8)
		assert.equal(emptyTimeline.bins.length, 12)
		assert.equal(emptyTimeline.totalMs, 1000)
		assert.equal(emptyTimeline.nodeMarkers.length, 0)

		// buildMeetingTimeline, findNearestTurnIndexByMs, findMatchingNodeIdByMs
		const turns = [
			{
				id: 't-1',
				at: '00:05',
				track: 'remote' as const,
				speaker: '远端-1 (Gavin)',
				text: 'Gavin 简短开场介绍背景。',
				startMs: 5_000,
				endMs: 18_000,
				final: true,
			},
			{
				id: 't-1b',
				at: '00:10',
				track: 'remote' as const,
				speaker: '远端-1 (Gavin)',
				text: '补充同一时间窗的更多背景说明。',
				startMs: 10_000,
				endMs: 22_000,
				final: true,
			},
			{
				id: 't-2',
				at: '01:00',
				track: 'remote' as const,
				speaker: '远端-2 (Xiaolin)',
				text: 'Xiaolin 展开介绍多 Agent 协作与工具路由的详细设计，包含状态隔离与上下文压缩机制。',
				startMs: 60_000,
				endMs: 95_000,
				final: true,
			},
			{
				id: 't-3',
				at: '02:30',
				track: 'mic' as const,
				speaker: '我',
				text: '我补充一下本地权限和评测闭环的约束。',
				startMs: 150_000,
				endMs: 170_000,
				final: true,
			},
		]
		const nodes = [
			{ id: 'n-1', time: '00:00 - 00:55', title: '开场背景', blocks: [] },
			{ id: 'n-skip', time: '无时间', title: '跳过无时间节点', blocks: [] },
			{ id: 'n-2', time: '01:00 - 02:20', title: 'Agent 编排方案', blocks: [] },
			{ id: 'n-3', time: '02:30', title: '评测与收尾', blocks: [] },
		]

		const timeline = buildMeetingTimeline(turns, nodes, 180, 24)
		assert.equal(timeline.bins.length, 24)
		assert.equal(timeline.totalMs, 180_000)
		assert.equal(timeline.nodeMarkers.length, 3)
		assert.ok(timeline.bins.some((b) => b.dominantSpeaker === '远端-2 (Xiaolin)' && b.density > 0))
		assert.ok(timeline.bins.some((b) => b.dominantTrack === 'mic' && b.dominantSpeaker === '我'))
		assert.ok(timeline.bins.some((b) => b.density === 0))

		assert.equal(findNearestTurnIndexByMs([], 1000), -1)
		assert.equal(findNearestTurnIndexByMs(turns, 70_000), 2)
		assert.equal(findNearestTurnIndexByMs(turns, 165_000), 3)
		assert.equal(findNearestTurnIndexByMs(turns, 200_000), 3)

		assert.equal(findMatchingNodeIdByMs([], 0), null)
		assert.equal(findMatchingNodeIdByMs(nodes, 10_000), 'n-1')
		assert.equal(findMatchingNodeIdByMs(nodes, 75_000), 'n-2')
		assert.equal(findMatchingNodeIdByMs(nodes, 160_000), 'n-3')
		assert.equal(
			findMatchingNodeIdByMs([{ id: 'n-x', time: 'no-clock', title: 'X', blocks: [] }], 10_000),
			'n-x',
		)

		// collectSpeakerCandidates (person with & without speakerLabel, mic vs remote sorting)
		const candidates = collectSpeakerCandidates(
			turns,
			[
				{ id: 'e-1', name: 'Xiaolin', kind: 'person', aliases: [], speakerLabel: '远端-2' },
				{ id: 'e-4', name: 'Sam', kind: 'person', aliases: [] },
				{ id: 'e-2', name: 'Rosō', kind: 'project', aliases: [] },
				{ id: 'e-3', name: '我', kind: 'person', aliases: [], speakerLabel: '我' },
			],
			'remote',
		)
		assert.equal(candidates[0]?.label, '远端-2 (Xiaolin)')
		assert.ok(candidates.some((c) => c.label === 'Sam' && c.fromEntity))
		assert.ok(candidates.some((c) => c.label === '远端-1 (Gavin)' && c.count === 2))
		assert.ok(candidates.some((c) => c.label === '我' && c.track === 'mic'))

		const micCandidates = collectSpeakerCandidates(turns, [], 'mic')
		assert.equal(micCandidates[0]?.label, '我')
	})

	it('computes colorful vault KPIs, scene accents, review analytics, and markdown export', () => {
		assert.equal(sceneAccentColor('技术评审'), 'blue')
		assert.equal(sceneAccentColor('周会'), 'teal')
		assert.equal(sceneAccentColor('头脑风暴'), 'amber')
		assert.equal(sceneAccentColor('1:1'), 'rose')
		assert.equal(sceneAccentColor('学习课程'), 'violet')
		assert.equal(sceneAccentColor('讲座'), 'info')
		assert.equal(sceneAccentColor('客户沟通'), 'success')
		assert.equal(sceneAccentColor('医疗问诊'), 'danger')
		assert.equal(sceneAccentColor('其他'), 'slate')

		assert.equal(formatCompactDuration(3720, 'zh'), '1 小时 2 分')
		assert.equal(formatCompactDuration(3720, 'en'), '1h 2m')
		assert.equal(formatCompactDuration(180, 'zh'), '3 分钟')
		assert.equal(formatCompactDuration(180, 'en'), '3m')
		assert.equal(formatCompactDuration(25, 'zh'), '25 秒')
		assert.equal(formatCompactDuration(25, 'en'), '25s')

		const m1 = makeSampleDetail('m-1')
		const m2: MeetingDetail = {
			...makeSampleDetail('m-2'),
			status: 'completed',
			scene: '周会',
			durationSec: 600,
			decisions: ['D1', 'D2'],
			artifactCount: 2,
		}
		const metrics = summarizeVaultMetrics([m1, m2], 3)
		assert.equal(metrics.totalMeetings, 2)
		assert.equal(metrics.liveCount, 1)
		assert.equal(metrics.completedCount, 1)
		assert.equal(metrics.totalDecisions, 2)
		assert.equal(metrics.totalArtifacts, 2)
		assert.equal(metrics.seriesCount, 3)
		assert.equal(metrics.sceneBreakdown.length, 2)

		const reviewDetail: MeetingDetail = {
			...m2,
			turns: [
				{
					id: 't1',
					at: '00:00:05',
					track: 'mic',
					speaker: '我',
					text: '我们先看结论',
					startMs: 0,
					endMs: 10_000,
					final: true,
				},
				{
					id: 't2',
					at: '00:00:15',
					track: 'remote',
					speaker: 'Alice',
					text: '完全同意！',
					startMs: 10_000,
					endMs: 30_000,
					final: true,
					overlap: true,
					paralinguistics: {
						emotion: 'happy',
						emotionLabel: 'Happy / Amused',
						emotionConfidence: 0.9,
						conflictScore: 0.1,
					},
				},
				{
					id: 't3',
					at: '00:00:35',
					track: 'remote',
					speaker: 'Bob',
					text: '这里风险太高了！',
					startMs: 30_000,
					endMs: 42_000,
					final: true,
					paralinguistics: {
						emotion: 'angry',
						emotionLabel: 'Angry / Frustrated',
						emotionConfidence: 0.85,
						conflictScore: 0.72,
					},
				},
				{
					id: 't4',
					at: '00:00:45',
					track: 'mic',
					speaker: '我',
					text: '也许我们可以再确认下',
					startMs: 42_000,
					endMs: 52_000,
					final: true,
					paralinguistics: {
						emotion: 'anxious',
						emotionLabel: 'Anxious / Tense',
						emotionConfidence: 0.8,
						conflictScore: 0.2,
						urgencyScore: 0.7,
						hesitationScore: 0.68,
					},
				},
				{
					id: 't5',
					at: '00:00:55',
					track: 'remote',
					speaker: 'Alice',
					text: '不能再拖了',
					startMs: 52_000,
					endMs: 60_000,
					final: true,
					paralinguistics: {
						emotion: 'calm',
						emotionLabel: 'Calm / Neutral',
						emotionConfidence: 0.75,
						conflictScore: 0.68,
					},
				},
				{
					id: 't6',
					at: '00:01:02',
					track: 'mic',
					speaker: '我',
					text: '好的收到',
					startMs: 60_000,
					endMs: 65_000,
					final: true,
					paralinguistics: {
						emotion: 'calm',
						emotionLabel: 'Calm / Neutral',
						emotionConfidence: 0.95,
						conflictScore: 0.1,
					},
				},
			],
			notes: {
				overview: 'Aligned on Q4 plan.',
				decisions: ['Ship bilingual UI'],
				actions: [
					{ id: 'a1', text: 'Polish review view', owner: '我', done: true },
					{ id: 'a2', text: 'Ship v0.2', done: false },
				],
				risks: ['Scope creep'],
				chapters: [{ at: 0, label: 'Intro' }],
			},
		}
		const analytics = summarizeMeetingReview(reviewDetail, 'zh')
		assert.equal(analytics.speakers.length, 3)
		assert.equal(analytics.speakers[0]?.speaker, 'Alice')
		assert.equal(analytics.actionStats.done, 1)
		assert.equal(analytics.actionStats.total, 2)
		assert.equal(analytics.actionStats.pct, 50)
		assert.equal(analytics.overlapCount, 1)
		assert.equal(analytics.emotionHighlights.length, 4)
		assert.deepEqual(
			analytics.emotionHighlights.map((h) => ({
				turnId: h.turnId,
				label: h.label,
				tone: h.tone,
			})),
			[
				{ turnId: 't2', label: '愉悦', tone: 'success' },
				{ turnId: 't3', label: '急躁 · 冲突', tone: 'danger' },
				{ turnId: 't4', label: '紧张 · 紧迫 · 犹豫', tone: 'warning' },
				{ turnId: 't5', label: '平静 · 冲突', tone: 'danger' },
			],
		)

		const analyticsEn = summarizeMeetingReview(reviewDetail, 'en')
		assert.deepEqual(
			analyticsEn.emotionHighlights.map((h) => ({
				turnId: h.turnId,
				label: h.label,
				tone: h.tone,
			})),
			[
				{ turnId: 't2', label: 'Upbeat', tone: 'success' },
				{ turnId: 't3', label: 'Heated · Conflict', tone: 'danger' },
				{ turnId: 't4', label: 'Tense · Urgent · Hesitant', tone: 'warning' },
				{ turnId: 't5', label: 'Calm · Conflict', tone: 'danger' },
			],
		)

		assert.deepEqual(
			formatParalinguisticBadge(
				{
					emotion: 'unknown' as unknown as 'calm',
					emotionLabel: 'Unknown',
					emotionConfidence: 0.5,
					conflictScore: 0.1,
				},
				'zh',
			),
			{ baseLabel: '平静', label: '平静', tone: 'neutral' },
		)
		assert.deepEqual(
			formatParalinguisticBadge(
				{
					emotion: 'unknown' as unknown as 'calm',
					emotionLabel: 'Unknown',
					emotionConfidence: 0.5,
					conflictScore: 0.1,
				},
				'en',
			),
			{ baseLabel: 'Calm', label: 'Calm', tone: 'neutral' },
		)
		// Decision 2 calibrated thresholds (0.48 conflict / 0.48 urgency) vs Audio-Jev (0.65)
		assert.deepEqual(paralinguisticThresholds('gemini-decision-2'), {
			conflict: 0.48,
			urgency: 0.48,
			hesitation: 0.65,
		})
		assert.deepEqual(paralinguisticThresholds('qwen-audio-3.1-jev-4bit'), {
			conflict: 0.65,
			urgency: 0.65,
			hesitation: 0.65,
		})
		assert.deepEqual(
			formatParalinguisticBadge(
				{
					emotion: 'calm',
					emotionLabel: 'Calm / Neutral',
					emotionConfidence: 0.51,
					conflictScore: 0.56,
					urgencyScore: 0.5,
					model: 'gemini-decision-2',
				},
				'zh',
			),
			{ baseLabel: '平静', label: '平静 · 冲突 · 紧迫', tone: 'danger' },
		)
		assert.deepEqual(
			formatParalinguisticBadge(
				{
					emotion: 'calm',
					emotionLabel: 'Calm / Neutral',
					emotionConfidence: 0.51,
					conflictScore: 0.56,
					urgencyScore: 0.5,
					model: 'qwen-audio-3.1-jev-4bit',
				},
				'zh',
			),
			{ baseLabel: '平静', label: '平静', tone: 'neutral' },
		)
		assert.equal(resolveTurnCalibrationState({}), null)
		assert.equal(resolveTurnCalibrationState({ calibrationStatus: 'draft' }), 'draft')
		assert.equal(
			resolveTurnCalibrationState({ calibrationStatus: 'draft', refined: true }),
			'calibrated',
		)
		assert.equal(
			resolveTurnCalibrationState({ calibrationStatus: 'calibrating', refined: true }),
			'calibrating',
		)
		assert.equal(resolveTurnCalibrationState({ calibrationStatus: 'calibrated' }), 'calibrated')
		assert.equal(resolveTurnCalibrationState({ refined: true }), 'calibrated')

		// Translation state-machine integration: green check only after translation finishes when enabled
		const trAutoZh = { enabled: true, targetLang: 'zh' as const, scope: 'auto' as const }
		const trRemoteZh = { enabled: true, targetLang: 'zh' as const, scope: 'remote' as const }
		assert.equal(
			resolveTurnCalibrationState(
				{ refined: true, track: 'remote', text: 'Post-quantum cryptography migration.' },
				trAutoZh,
			),
			'translating',
		)
		assert.equal(
			resolveTurnCalibrationState(
				{
					refined: true,
					track: 'remote',
					text: 'Post-quantum cryptography migration.',
					translation: '后量子加密迁移。',
				},
				trAutoZh,
			),
			'calibrated',
		)
		assert.equal(
			resolveTurnCalibrationState(
				{ refined: true, track: 'remote', text: '这句已经是中文不需要翻译。' },
				trAutoZh,
			),
			'calibrated',
		)
		assert.equal(
			resolveTurnCalibrationState(
				{ refined: true, track: 'mic', text: 'English on local mic.' },
				trRemoteZh,
			),
			'calibrated',
		)
		assert.equal(
			resolveTurnCalibrationState(
				{
					calibrationStatus: 'translating',
					track: 'remote',
					text: 'Already translated',
					translation: '已翻译',
				},
				trAutoZh,
			),
			'calibrated',
		)
		assert.equal(
			resolveTurnCalibrationState(
				{ calibrationStatus: 'translating', track: 'remote', text: 'Still pending translation' },
				trAutoZh,
			),
			'translating',
		)
		assert.equal(
			resolveTurnCalibrationState(
				{ calibrationStatus: 'translating', track: 'remote', text: 'Translation disabled' },
				{ enabled: false, targetLang: 'zh', scope: 'auto' },
			),
			'calibrated',
		)
		assert.equal(analytics.decisionCount, 1)
		assert.equal(analytics.riskCount, 1)

		const mdZh = formatNotesAsMarkdown(reviewDetail, 'zh')
		assert.match(mdZh, /## 总览/)
		assert.match(mdZh, /## 关键决策/)
		assert.match(mdZh, /- \[x\] Polish review view \(@我\)/)
		assert.match(mdZh, /## 风险与待确认/)

		const mdEn = formatNotesAsMarkdown(reviewDetail, 'en')
		assert.match(mdEn, /## Overview/)
		assert.match(mdEn, /## Action Items/)
		assert.match(mdEn, /## Risks & Open Questions/)

		// Stale HTTP hydrate snapshot must not overwrite newer WS activeDetail/meetings state
		const newerState = hydrateMeetingDetail(createInitialSessionState(), {
			...reviewDetail,
			title: 'WS Finalized Title',
			updatedAt: '2026-12-10T12:00:10.000Z',
		})
		const afterStaleHttp = hydrateMeetingDetail(
			newerState,
			{
				...reviewDetail,
				title: 'Stale Pre-Finalize Title',
				updatedAt: '2026-12-10T12:00:00.000Z',
			},
			'review',
		)
		assert.equal(afterStaleHttp.activeView, 'review')
		assert.equal(afterStaleHttp.activeDetail?.title, 'WS Finalized Title')
		assert.equal(afterStaleHttp.meetings[0]?.title, 'WS Finalized Title')
	})

	it('reduces live_translate_status, live_translate_flush, and clears state on meeting_deleted', () => {
		let state = createInitialSessionState()
		state = reduceLiveWsEvent(state, {
			type: 'live_translate_status',
			meetingId: 'mtg-lt',
			state: {
				meetingId: 'mtg-lt',
				enabled: true,
				phase: 'speaking',
				profile: 'gemini-4-live-translate',
				voiceName: 'Charon',
				targetLanguage: 'zh-CN',
				sourceTrack: 'remote',
				effectiveSourceTrack: 'remote',
				outputRoute: 'auto',
				activeOutputRoute: 'browser',
				volume: 1,
				muted: false,
				latencyMs: 410,
				speaking: true,
				level: 0.5,
				sourceText: 'Hello everyone',
				translatedText: '大家好',
				translatedAudioSec: 2.4,
			},
		})
		assert.equal(state.liveTranslateByMeeting['mtg-lt']?.translatedText, '大家好')
		assert.equal(state.liveTranslateFlushSeq, 0)

		state = reduceLiveWsEvent(state, { type: 'live_translate_flush', meetingId: 'mtg-lt' })
		assert.equal(state.liveTranslateFlushSeq, 1)

		state = reduceLiveWsEvent(state, { type: 'meeting_deleted', meetingId: 'mtg-lt' })
		assert.equal(state.liveTranslateByMeeting['mtg-lt'], undefined)

		const syncStatus = {
			enabled: true,
			connected: true,
			endpoint: 'https://roso-sync.worker.hexly.ai',
			userEmail: 'architie@gmail.com',
			deviceId: 'dev-1',
			deviceName: 'MacBook',
			audioPolicy: 'compressed' as const,
			phase: 'idle' as const,
			lastSyncAt: '2026-12-14T00:00:00.000Z',
			lastCursor: 5,
			pendingCount: 0,
			lastError: null,
		}
		state = reduceLiveWsEvent(state, { type: 'sync_status', status: syncStatus })
		assert.equal(state.cloudSync?.userEmail, 'architie@gmail.com')

		state = {
			...state,
			settings: {
				workspaceRootDir: '/tmp/roso',
				theme: 'light',
				locale: 'zh',
				llm: {
					baseUrl: 'http://127.0.0.1:3425/v1',
					model: 'group/workflow',
					reasoningEffort: 'medium',
					hasApiKey: true,
				},
				translationLlm: {
					baseUrl: 'http://127.0.0.1:3425/v1',
					model: 'group/coding',
					reasoningEffort: 'low',
					hasApiKey: true,
				},
				stt: {
					provider: 'mock',
					baseUrl: '',
					hasApiKey: false,
					apiKeySource: 'none',
					streamingModel: '',
					batchModel: '',
					maiBaseUrl: '',
					hasMaiApiKey: false,
					maiApiKeySource: 'none',
					maiStreamingDeployment: '',
					maiFastModel: '',
					batchProvider: 'auto',
					kiwyBaseUrl: '',
					kiwyModel: '',
				},
				audioIntel: {
					enabled: false,
					diarizationModel: '',
					paralinguisticsEnabled: false,
				},
				translation: { enabled: false, targetLang: 'zh', scope: 'auto' },
				liveTranslate: {
					enabledByDefault: false,
					baseUrl: '',
					hasApiKey: false,
					apiKeySource: 'none',
					profile: 'gemini-4-live-translate',
					voiceName: 'Charon',
					targetLanguage: 'zh-CN',
					sourceTrack: 'remote',
					outputRoute: 'auto',
					volume: 1,
					useGlossary: true,
				},
				cloudSync: {
					enabled: false,
					connected: false,
					endpoint: 'https://roso-sync.worker.hexly.ai',
					deviceId: 'dev-1',
					deviceName: 'MacBook',
					userEmail: '',
					audioPolicy: 'compressed',
				},
				enabledPlugins: [],
				stats: { meetingCount: 0, turnCount: 0 },
			},
		}
		state = reduceLiveWsEvent(state, { type: 'sync_status', status: syncStatus })
		assert.equal(state.settings?.cloudSync.connected, true)

		state = reduceLiveWsEvent(state, { type: 'glossary_updated', terms: ['Rosō', 'D1'] })
		assert.deepEqual(state.glossary, ['Rosō', 'D1'])
	})

	it('formats bilingual HTML document titles for live, paused, and all views', () => {
		assert.equal(
			formatDocumentTitle({
				activeView: 'live',
				locale: 'zh',
				liveMeeting: { title: '架构周会', status: 'live' },
			}),
			'● 录制中 · 架构周会 — Rosō',
		)
		assert.equal(
			formatDocumentTitle({
				activeView: 'meetings',
				locale: 'en',
				liveMeeting: { title: 'Design Sync', status: 'paused' },
			}),
			'❚❚ Paused · Design Sync — Rosō',
		)
		assert.equal(formatDocumentTitle({ activeView: 'upcoming', locale: 'zh' }), '待开日程 — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'upcoming', locale: 'en' }), 'Upcoming — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'actions', locale: 'zh' }), '行动待办 — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'actions', locale: 'en' }), 'Actions — Rosō')
		assert.equal(
			formatDocumentTitle({ activeView: 'review', locale: 'zh', activeTitle: 'Q4 规划' }),
			'Q4 规划 · 会议复盘 — Rosō',
		)
		assert.equal(
			formatDocumentTitle({ activeView: 'review', locale: 'en', activeTitle: null }),
			'Meeting Review — Rosō',
		)
		assert.equal(
			formatDocumentTitle({ activeView: 'meetings', locale: 'zh' }),
			'会议记录 — Rosō · 个人会议智能工作台',
		)
		assert.equal(
			formatDocumentTitle({ activeView: 'meetings', locale: 'en' }),
			'Meetings — Rosō · Meeting Intelligence Workspace',
		)
		assert.equal(formatDocumentTitle({ activeView: 'live', locale: 'zh' }), '实时录制 — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'live', locale: 'en' }), 'Live Session — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'tags', locale: 'zh' }), '标签与系列 — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'tags', locale: 'en' }), 'Tags & Series — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'stats', locale: 'zh' }), '用量统计 — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'stats', locale: 'en' }), 'Usage Stats — Rosō')
		assert.equal(formatDocumentTitle({ activeView: 'vault-ai', locale: 'zh' }), '知识库 AI — Rosō')
		assert.equal(
			formatDocumentTitle({ activeView: 'vault-ai', locale: 'en', activeTitle: 'Q4 Audit' }),
			'Q4 Audit · Vault AI — Rosō',
		)
		assert.equal(formatDocumentTitle({ activeView: 'sync', locale: 'zh' }), '云端同步 — Rosō')
		assert.equal(
			formatDocumentTitle({ activeView: 'settings', settingsTab: 'general', locale: 'zh' }),
			'通用设置 — Rosō',
		)
		assert.equal(
			formatDocumentTitle({ activeView: 'settings', settingsTab: 'general', locale: 'en' }),
			'General Settings — Rosō',
		)
		assert.equal(
			formatDocumentTitle({ activeView: 'settings', settingsTab: 'models', locale: 'zh' }),
			'模型与翻译 — Rosō',
		)
		assert.equal(
			formatDocumentTitle({ activeView: 'settings', settingsTab: 'audio', locale: 'en' }),
			'Speech & Audio — Rosō',
		)
		assert.equal(
			formatDocumentTitle({ activeView: 'settings', settingsTab: 'integrations', locale: 'zh' }),
			'AI 接入 — Rosō',
		)

		let nextState = createInitialSessionState()
		nextState = reduceLiveWsEvent(nextState, { type: 'usage_updated', meetingId: 'mtg-1' })
		assert.equal(nextState.usageRevision, 1)
		assert.equal(nextState.lastUsageMeetingId, 'mtg-1')

		const sampleThread = {
			id: 'vai-1',
			title: 'Consensus Check',
			pinned: false,
			mode: 'qa' as const,
			reasoningEffort: 'medium' as const,
			scope: { range: 'all' as const, scene: null, seriesId: null, tagIds: [], meetingIds: [] },
			messageCount: 1,
			lastMessagePreview: 'What was decided?',
			lastMessageRole: 'user' as const,
			createdAt: '2026-12-16T00:00:00Z',
			updatedAt: '2026-12-16T00:00:00Z',
			messages: [],
		}
		nextState = { ...nextState, activeVaultAiThreadId: 'vai-1' }
		nextState = reduceLiveWsEvent(nextState, {
			type: 'vault_ai_thread_updated',
			thread: sampleThread,
		})
		assert.equal(nextState.vaultAiThreads.length, 1)
		assert.equal(nextState.activeVaultAiThread?.id, 'vai-1')

		nextState = reduceLiveWsEvent(nextState, {
			type: 'vault_ai_threads_updated',
			threads: [{ ...sampleThread, title: 'Renamed Thread' }],
		})
		assert.equal(nextState.vaultAiThreads[0]?.title, 'Renamed Thread')

		nextState = reduceLiveWsEvent(nextState, {
			type: 'vault_ai_thread_deleted',
			threadId: 'vai-1',
		})
		assert.equal(nextState.vaultAiThreads.length, 0)
		assert.equal(nextState.activeVaultAiThread, null)
		assert.equal(nextState.activeVaultAiThreadId, null)
	})

	it('partitions upcoming pre meetings sorted by schedule and formats scheduled windows', () => {
		const base = makeSampleDetail('m-done')
		const done: MeetingDetail = { ...base, status: 'completed', createdAt: '2026-12-18T08:00:00Z' }
		const preLate: MeetingDetail = {
			...base,
			id: 'm-pre-2',
			status: 'pre',
			scheduledStartAt: '2026-12-18T11:00:00Z',
			createdAt: '2026-12-18T06:00:00Z',
		}
		const preEarly: MeetingDetail = {
			...base,
			id: 'm-pre-1',
			status: 'pre',
			scheduledStartAt: '2026-12-18T09:00:00Z',
			createdAt: '2026-12-18T07:00:00Z',
		}
		const preUnscheduled: MeetingDetail = {
			...base,
			id: 'm-pre-3',
			status: 'pre',
			createdAt: '2026-12-18T05:00:00Z',
		}
		const { upcoming, history } = partitionUpcomingMeetings([
			done,
			preLate,
			preUnscheduled,
			preEarly,
		])
		assert.deepEqual(
			upcoming.map((m) => m.id),
			['m-pre-1', 'm-pre-2', 'm-pre-3'],
		)
		assert.deepEqual(
			history.map((m) => m.id),
			['m-done'],
		)

		// Up Next window strictly retains unrecorded pre meetings within [now - 12h, now + 12h]
		const refNow = new Date('2026-12-25T10:00:00Z').getTime()
		const preBase: MeetingDetail = { ...base, status: 'pre', durationSec: 0, turnCount: 0 }
		const upNextSamples: MeetingDetail[] = [
			{
				...preBase,
				id: 'm-expired-13h',
				scheduledStartAt: new Date(refNow - 13 * 3600_000).toISOString(),
			},
			{
				...preBase,
				id: 'm-past-6h-unrecorded',
				scheduledStartAt: new Date(refNow - 6 * 3600_000).toISOString(),
			},
			{
				...preBase,
				id: 'm-past-2h-recorded',
				durationSec: 120,
				turnCount: 3,
				scheduledStartAt: new Date(refNow - 2 * 3600_000).toISOString(),
			},
			{
				...preBase,
				id: 'm-future-10h',
				scheduledStartAt: new Date(refNow + 10 * 3600_000).toISOString(),
			},
			{
				...preBase,
				id: 'm-future-14h',
				scheduledStartAt: new Date(refNow + 14 * 3600_000).toISOString(),
			},
			{
				...preBase,
				id: 'm-unsched-recent',
				scheduledStartAt: undefined,
				createdAt: new Date(refNow - 3 * 3600_000).toISOString(),
			},
			{
				...preBase,
				id: 'm-unsched-old',
				scheduledStartAt: undefined,
				createdAt: new Date(refNow - 20 * 3600_000).toISOString(),
			},
		]
		assert.deepEqual(
			filterUpNextMeetings(upNextSamples, refNow).map((m) => m.id),
			['m-past-6h-unrecorded', 'm-future-10h', 'm-unsched-recent'],
		)

		assert.equal(formatScheduledWindow(undefined), '')
		assert.equal(formatScheduledWindow('invalid'), '')
		assert.match(formatScheduledWindow('2026-12-18T09:30:00Z'), /^\d{2}:\d{2}$/)
		assert.match(formatScheduledWindow('2026-12-18T09:30:00Z', 'bad'), /^\d{2}:\d{2}$/)
		assert.match(
			formatScheduledWindow('2026-12-18T09:30:00Z', '2026-12-18T10:15:00Z'),
			/^\d{2}:\d{2}–\d{2}:\d{2}$/,
		)

		const now = new Date(2026, 11, 18, 9, 0, 0)
		const preToday: MeetingDetail = {
			...base,
			id: 'm-today',
			status: 'pre',
			scheduledStartAt: new Date(2026, 11, 18, 14, 0, 0).toISOString(),
		}
		const preLater: MeetingDetail = {
			...base,
			id: 'm-later',
			status: 'pre',
			scheduledStartAt: new Date(2026, 11, 20, 10, 0, 0).toISOString(),
		}
		const preInvalid: MeetingDetail = {
			...base,
			id: 'm-bad',
			status: 'pre',
			scheduledStartAt: 'not-a-date',
		}
		const grouped = groupUpcomingMeetings([preToday, preLater, preUnscheduled, preInvalid], now)
		assert.deepEqual(
			grouped.today.map((m) => m.id),
			['m-today'],
		)
		assert.deepEqual(
			grouped.later.map((m) => m.id),
			['m-later'],
		)
		assert.deepEqual(
			grouped.unscheduled.map((m) => m.id),
			['m-pre-3', 'm-bad'],
		)

		// meeting_status syncs updated mode, metadata (aiHotwords), attendees, agenda, and description to activeDetail
		let s = createInitialSessionState()
		s = {
			...s,
			activeDetail: { ...base, mode: 'remote', updatedAt: '2026-12-10T12:00:00.000Z' },
			meetings: [{ ...base, mode: 'remote', updatedAt: '2026-12-10T12:00:00.000Z' }],
		}
		s = reduceLiveWsEvent(s, {
			type: 'meeting_status',
			meeting: {
				...base,
				mode: 'dual',
				updatedAt: '2026-12-10T12:00:05.000Z',
				description: 'Updated subtitle',
				agenda: 'Review Silvermoon',
				attendees: [{ name: 'Alice Chen' }],
				metadata: { aiHotwords: ['Silvermoon', 'SOX'] },
			},
		})
		assert.equal(s.activeDetail?.mode, 'dual')
		assert.equal(s.activeDetail?.description, 'Updated subtitle')
		assert.equal(s.activeDetail?.agenda, 'Review Silvermoon')
		assert.deepEqual(s.activeDetail?.metadata?.aiHotwords, ['Silvermoon', 'SOX'])
		assert.equal(s.activeDetail?.attendees?.[0]?.name, 'Alice Chen')

		// A stale-updatedAt HTTP hydrate response must keep the synced mode from meeting_status
		const afterStaleModeHttp = hydrateMeetingDetail(s, {
			...base,
			mode: 'remote',
			updatedAt: '2026-12-10T12:00:02.000Z',
		})
		assert.equal(afterStaleModeHttp.activeDetail?.mode, 'dual')
	})

	it('applies optimistic meeting, action, translation, live-translate, tag-reorder, and speaker-override patches cleanly', () => {
		const base = makeSampleDetail('mtg-opt')
		let s = hydrateMeetingDetail(createInitialSessionState(), {
			...base,
			turns: [
				{
					id: 't1',
					at: '00:01',
					track: 'remote',
					speaker: '远端-1',
					text: 'Hello',
					startMs: 1000,
					endMs: 2000,
					final: true,
				},
			],
			workspace: {
				...base.workspace,
				executiveSummary: {
					...base.workspace.executiveSummary,
					actions: [{ id: 'a1', text: 'Ship', owner: '我', done: false }],
				},
			},
			notes: {
				...base.notes,
				actions: [{ id: 'a1', text: 'Ship', owner: '我', done: false }],
			},
		})
		s = {
			...s,
			openActionsCount: 1,
			series: [
				{
					id: 'ser-1',
					name: 'EM Weekly',
					color: 'teal',
					description: '',
					createdAt: '2026-12-10T00:00:00Z',
					updatedAt: '2026-12-10T00:00:00Z',
				},
			],
			tags: [
				{
					id: 't-a',
					name: 'A',
					color: 'blue',
					sortOrder: 0,
					createdAt: '2026-12-10T00:00:00Z',
				},
				{
					id: 't-b',
					name: 'B',
					color: 'rose',
					sortOrder: 1,
					createdAt: '2026-12-10T00:00:00Z',
				},
			],
			interimByTrack: {
				remote: {
					id: 'int-1',
					at: '00:03',
					track: 'remote',
					speaker: '远端-1',
					text: 'Live',
					startMs: 3000,
					endMs: 3500,
					final: false,
				},
			},
		}

		// Mode, status, title, series, tags, attendance, schedule, agenda, description, attendees
		s = applyOptimisticMeetingPatch(s, 'mtg-opt', {
			mode: 'remote',
			status: 'paused',
			title: 'Optimistic Title',
			scene: '周会',
			seriesId: 'ser-1',
			tagIds: ['t-a'],
			attendance: 'tentative',
			agenda: 'New agenda',
			description: 'Desc',
			scheduledStartAt: '2026-12-22T01:00:00Z',
			scheduledEndAt: '2026-12-22T02:00:00Z',
			attendees: [{ name: 'Alice' }],
		})
		assert.equal(s.activeDetail?.mode, 'remote')
		assert.equal(s.activeDetail?.status, 'paused')
		assert.equal(s.activeDetail?.seriesName, 'EM Weekly')
		assert.equal(s.meetings[0]?.mode, 'remote')
		assert.equal(applyOptimisticMeetingPatch(s, 'unknown', { mode: 'mic' }), s)

		// Action toggle + explicit set + dismiss + batch + no-op
		s = applyOptimisticActionStatus(s, 'mtg-opt', 'a1')
		assert.equal(s.activeDetail?.notes.actions[0]?.done, true)
		assert.equal(s.openActionsCount, 0)
		assert.equal(applyOptimisticActionStatus(s, 'mtg-opt', 'a1', true), s)
		s = applyOptimisticActionStatus(s, 'mtg-opt', 'a1', false)
		assert.equal(s.activeDetail?.workspace.executiveSummary.actions[0]?.done, false)
		assert.equal(s.openActionsCount, 1)
		s = applyOptimisticActionStatus(s, 'mtg-opt', 'a1', { dismissed: true })
		assert.equal(s.activeDetail?.notes.actions[0]?.dismissed, true)
		assert.equal(s.activeDetail?.notes.actions[0]?.done, false)
		assert.equal(s.openActionsCount, 0)
		s = applyOptimisticBatchActionStatus(s, 'mtg-opt', { dismissed: false, done: false })
		assert.equal(s.activeDetail?.notes.actions[0]?.dismissed, undefined)
		assert.equal(s.openActionsCount, 1)
		s = applyOptimisticBatchActionStatus(s, 'mtg-other', { dismissed: true }, -1)
		assert.equal(s.openActionsCount, 0)
		s = applyOptimisticBatchActionStatus(s, 'mtg-other', { dismissed: false }, 1)
		assert.equal(s.openActionsCount, 1)

		// Translation & live-translate optimistic patches
		s = applyOptimisticTranslationPatch(s, 'mtg-opt', { enabled: true, targetLang: 'en' })
		assert.equal(s.activeDetail?.translation.enabled, true)
		assert.equal(s.activeDetail?.translation.targetLang, 'en')
		s = applyOptimisticLiveTranslatePatch(s, 'mtg-opt', { enabled: true, muted: true, volume: 0.6 })
		assert.equal(s.liveTranslateByMeeting['mtg-opt']?.enabled, true)
		assert.equal(s.liveTranslateByMeeting['mtg-opt']?.phase, 'connecting')
		assert.equal(s.liveTranslateByMeeting['mtg-opt']?.muted, true)
		s = applyOptimisticLiveTranslatePatch(s, 'mtg-opt', { enabled: false })
		assert.equal(s.liveTranslateByMeeting['mtg-opt']?.phase, 'off')

		// Tag reorder
		s = applyOptimisticTagReorder(s, ['t-b'])
		assert.deepEqual(
			s.tags.map((t) => t.id),
			['t-b', 't-a'],
		)

		// Speaker override (all_matching, single_turn & recent_run)
		s = applyOptimisticSpeakerOverride(s, 'mtg-opt', {
			track: 'remote',
			currentSpeaker: '远端-1',
			targetSpeaker: 'Alice',
			scope: 'all_matching',
		})
		assert.equal(s.activeDetail?.turns[0]?.speaker, 'Alice')
		assert.equal(s.interimByTrack.remote?.speaker, 'Alice')
		s = applyOptimisticSpeakerOverride(s, 'mtg-opt', {
			track: 'remote',
			currentSpeaker: 'Alice',
			targetSpeaker: '远端-1 (Alice Chen)',
			scope: 'recent_run',
		})
		assert.equal(s.activeDetail?.turns[0]?.speaker, '远端-1 (Alice Chen)')
		s = applyOptimisticSpeakerOverride(s, 'mtg-opt', {
			track: 'remote',
			targetSpeaker: 'Bob',
			scope: 'single_turn',
			turnId: 't1',
		})
		assert.equal(s.activeDetail?.turns[0]?.speaker, 'Bob')

		// Identical ai_status returns same reference
		const sameAi = reduceLiveWsEvent(s, {
			type: 'ai_status',
			meetingId: 'mtg-opt',
			busy: s.aiStatus.busy,
			label: s.aiStatus.label,
			countdown: s.aiStatus.countdown,
		})
		assert.equal(sameAi, s)

		// Delayed live transcript_committed turn with earlier startMs inserts chronologically
		let ord = reduceLiveWsEvent(s, {
			type: 'transcript_committed',
			meetingId: 'mtg-opt',
			turn: {
				id: 't-late-remote',
				at: '01:10',
				track: 'remote',
				speaker: 'Alice',
				text: 'Later remote turn.',
				startMs: 70_000,
				endMs: 74_000,
				final: true,
			},
		})
		ord = reduceLiveWsEvent(ord, {
			type: 'transcript_committed',
			meetingId: 'mtg-opt',
			turn: {
				id: 't-earlier-mic',
				at: '01:05',
				track: 'mic',
				speaker: '我',
				text: 'Earlier mic turn arriving 2s later.',
				startMs: 65_000,
				endMs: 68_000,
				final: true,
			},
		})
		const ids = ord.activeDetail?.turns.map((t) => t.id) ?? []
		assert.ok(
			ids.indexOf('t-earlier-mic') < ids.indexOf('t-late-remote'),
			'earlier startMs turn must insert before later turn',
		)
	})
})
