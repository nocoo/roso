import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
	MeetingSeries,
	MeetingSummary,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	WorkspaceTag,
} from '../../shared/types.ts'
import {
	buildVaultAiStarterPrompts,
	EMPTY_VAULT_AI_SCOPE,
	exportVaultAiThreadToMarkdown,
	filterMeetingsByScope,
	formatVaultAiScopeSummary,
	getVaultAiModeLabel,
	getVaultAiRangeLabel,
	isVaultAiScopeFiltered,
	sortAndFilterVaultAiThreads,
	stripMarkdownPreview,
} from './vaultAiState.ts'

function makeMeeting(overrides: Partial<MeetingSummary> & { id: string }): MeetingSummary {
	return {
		title: 'Meeting',
		scene: '技术评审',
		status: 'completed',
		mode: 'dual',
		languages: 'zh',
		dirName: 'm',
		agenda: '',
		description: '',
		durationSec: 600,
		artifactCount: 0,
		snippet: '',
		overview: '',
		decisions: [],
		translation: { enabled: false, targetLang: 'en', scope: 'auto' },
		tagIds: [],
		createdAt: '2026-12-15T10:00:00Z',
		updatedAt: '2026-12-15T10:00:00Z',
		...overrides,
	}
}

describe('vaultAiState pure viewmodel helpers', () => {
	it('filters meetings across scope dimensions and formats scope summary labels', () => {
		const tags: WorkspaceTag[] = [
			{ id: 't1', name: 'Infra', color: 'blue', sortOrder: 1, createdAt: '2026-12-01T00:00:00Z' },
			{ id: 't2', name: 'AI', color: 'violet', sortOrder: 2, createdAt: '2026-12-01T00:00:00Z' },
			{ id: 't3', name: 'Ops', color: 'teal', sortOrder: 3, createdAt: '2026-12-01T00:00:00Z' },
		]
		const series: MeetingSeries[] = [
			{
				id: 's1',
				name: 'Weekly Arch',
				color: 'blue',
				description: '',
				createdAt: '2026-12-01T00:00:00Z',
				updatedAt: '2026-12-01T00:00:00Z',
			},
		]
		const meetings = [
			makeMeeting({
				id: 'm1',
				title: 'Recent Arch',
				scene: '技术评审',
				seriesId: 's1',
				tagIds: ['t1'],
				createdAt: '2026-12-16T08:00:00Z',
			}),
			makeMeeting({
				id: 'm2',
				title: 'Old Standup',
				scene: '周会',
				tagIds: ['t2'],
				createdAt: '2026-08-01T08:00:00Z',
			}),
		]
		const nowMs = Date.parse('2026-12-17T00:00:00Z')

		assert.equal(isVaultAiScopeFiltered(EMPTY_VAULT_AI_SCOPE), false)
		assert.equal(
			formatVaultAiScopeSummary(EMPTY_VAULT_AI_SCOPE, { tags, series }, 'zh'),
			'全部会议',
		)
		assert.equal(
			formatVaultAiScopeSummary(EMPTY_VAULT_AI_SCOPE, { tags, series }, 'en'),
			'All meetings in vault',
		)

		assert.equal(
			filterMeetingsByScope(meetings, { ...EMPTY_VAULT_AI_SCOPE, range: '7d' }, nowMs).length,
			1,
		)
		assert.equal(
			filterMeetingsByScope(meetings, { ...EMPTY_VAULT_AI_SCOPE, range: '30d' }, nowMs).length,
			1,
		)
		assert.equal(
			filterMeetingsByScope(meetings, { ...EMPTY_VAULT_AI_SCOPE, range: '90d' }, nowMs).length,
			1,
		)
		assert.equal(
			filterMeetingsByScope(meetings, { ...EMPTY_VAULT_AI_SCOPE, scene: '周会' }, nowMs).length,
			1,
		)
		assert.equal(
			filterMeetingsByScope(meetings, { ...EMPTY_VAULT_AI_SCOPE, seriesId: 's1' }, nowMs).length,
			1,
		)
		assert.equal(
			filterMeetingsByScope(meetings, { ...EMPTY_VAULT_AI_SCOPE, tagIds: ['t2'] }, nowMs).length,
			1,
		)
		assert.equal(
			filterMeetingsByScope(meetings, { ...EMPTY_VAULT_AI_SCOPE, meetingIds: ['m2'] }, nowMs)
				.length,
			1,
		)

		const richScope = {
			range: '30d' as const,
			scene: '技术评审' as const,
			seriesId: 's1',
			tagIds: ['t1', 't2', 't3'],
			meetingIds: ['m1'],
		}
		assert.equal(isVaultAiScopeFiltered(richScope), true)
		const zhSummary = formatVaultAiScopeSummary(richScope, { tags, series }, 'zh')
		assert.match(zhSummary, /指定 1 场/)
		assert.match(zhSummary, /近 30 天/)
		assert.match(zhSummary, /Weekly Arch/)
		assert.match(zhSummary, /Infra \+2/)

		const enSummary = formatVaultAiScopeSummary(
			{ ...EMPTY_VAULT_AI_SCOPE, range: '7d', tagIds: ['t1', 't2'] },
			{ tags, series },
			'en',
		)
		assert.match(enSummary, /Last 7d/)
		assert.match(enSummary, /Infra \/ AI/)
	})

	it('sorts pinned threads first, filters by query, returns mode/range labels, starter prompts, and Markdown export', () => {
		const threads: VaultAiThreadSummary[] = [
			{
				id: 'th-1',
				title: 'Older Pinned',
				pinned: true,
				mode: 'qa',
				reasoningEffort: 'medium',
				scope: EMPTY_VAULT_AI_SCOPE,
				messageCount: 2,
				lastMessagePreview: 'consensus on storage',
				lastMessageRole: 'assistant',
				createdAt: '2026-12-10T00:00:00Z',
				updatedAt: '2026-12-10T01:00:00Z',
			},
			{
				id: 'th-2',
				title: 'Newest Normal',
				pinned: false,
				mode: 'compare',
				reasoningEffort: 'high',
				scope: EMPTY_VAULT_AI_SCOPE,
				messageCount: 4,
				lastMessagePreview: 'compared Q3 vs Q4',
				lastMessageRole: 'assistant',
				createdAt: '2026-12-16T00:00:00Z',
				updatedAt: '2026-12-16T05:00:00Z',
			},
			{
				id: 'th-3',
				title: 'Older Normal',
				pinned: false,
				mode: 'actions',
				reasoningEffort: 'low',
				scope: EMPTY_VAULT_AI_SCOPE,
				messageCount: 1,
				lastMessagePreview: 'open actions',
				lastMessageRole: 'user',
				createdAt: '2026-12-12T00:00:00Z',
				updatedAt: '2026-12-12T01:00:00Z',
			},
		]

		assert.deepEqual(
			sortAndFilterVaultAiThreads(threads, '').map((t) => t.id),
			['th-1', 'th-2', 'th-3'],
		)
		assert.deepEqual(
			sortAndFilterVaultAiThreads(threads, 'Q4').map((t) => t.id),
			['th-2'],
		)

		for (const mode of ['qa', 'compare', 'actions', 'timeline'] as const) {
			assert.ok(getVaultAiModeLabel(mode, 'zh').length > 0)
			assert.ok(getVaultAiModeLabel(mode, 'en').length > 0)
			assert.ok(buildVaultAiStarterPrompts(mode, 'zh').length >= 2)
			assert.ok(buildVaultAiStarterPrompts(mode, 'en').length >= 2)
		}
		for (const range of ['7d', '30d', '90d', 'all'] as const) {
			assert.ok(getVaultAiRangeLabel(range, 'zh').length > 0)
			assert.ok(getVaultAiRangeLabel(range, 'en').length > 0)
		}

		const firstThread = threads[0]
		assert.ok(firstThread)
		const detail: VaultAiThreadDetail = {
			...firstThread,
			messages: [
				{
					id: 'm1',
					threadId: 'th-1',
					seq: 1,
					role: 'user',
					content: 'What was decided?',
					mode: 'qa',
					citations: [],
					toolTrace: [],
					scopeMeetingCount: 1,
					model: '',
					latencyMs: 0,
					inputTokens: 0,
					outputTokens: 0,
					createdAt: '2026-12-10T01:00:00Z',
				},
				{
					id: 'm2',
					threadId: 'th-1',
					seq: 2,
					role: 'assistant',
					content: 'We chose SQLite.',
					mode: 'qa',
					citations: [
						{
							meetingId: 'mtg-1',
							title: 'Arch Review',
							scene: '技术评审',
							createdAt: '2026-12-09T09:00:00Z',
							turnAt: '04:20',
							turnStartSec: 260,
						},
					],
					toolTrace: [],
					scopeMeetingCount: 1,
					model: 'workflow',
					latencyMs: 800,
					inputTokens: 100,
					outputTokens: 50,
					createdAt: '2026-12-10T01:00:05Z',
				},
			],
		}

		const mdZh = exportVaultAiThreadToMarkdown(detail, 'zh')
		assert.match(mdZh, /# Older Pinned/)
		assert.match(mdZh, /引用来源/)
		assert.match(mdZh, /Arch Review.*@ 04:20/)

		const mdEn = exportVaultAiThreadToMarkdown(detail, 'en')
		assert.match(mdEn, /Sources/)
		assert.match(mdEn, /Rosō Vault AI/)

		assert.equal(
			stripMarkdownPreview('### 标题\n- 在 **14 场会议**中参考 [文档](https://example.com) `code`'),
			'标题 在 14 场会议中参考 文档 code',
		)

		// qa starter prompts include schedule-aware briefing prompt
		assert.ok(buildVaultAiStarterPrompts('qa', 'zh').some((p) => p.id === 'qa-schedule'))
		assert.ok(buildVaultAiStarterPrompts('qa', 'en').some((p) => p.id === 'qa-schedule'))

		// filterMeetingsByScope uses scheduledStartAt when present so upcoming meetings stay in 7d range
		const nowMs = Date.parse('2026-12-18T10:00:00Z')
		const upcomingFromOldSync = makeMeeting({
			id: 'm-up',
			title: 'Upcoming Review',
			scene: '周会',
			status: 'pre',
			durationSec: 0,
			createdAt: '2026-12-01T00:00:00Z',
			updatedAt: '2026-12-01T00:00:00Z',
			scheduledStartAt: '2026-12-20T09:00:00Z',
			scheduledEndAt: '2026-12-20T09:30:00Z',
		})
		assert.equal(
			filterMeetingsByScope([upcomingFromOldSync], { ...EMPTY_VAULT_AI_SCOPE, range: '7d' }, nowMs)
				.length,
			1,
		)
	})
})
