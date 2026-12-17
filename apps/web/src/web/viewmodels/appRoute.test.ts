import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MeetingDetail } from '../../shared/types.ts'
import {
	buildAppBreadcrumbs,
	deriveRouteFromState,
	formatAppRoute,
	isExplicitInitialRoute,
	parseAppRoute,
} from './appRoute.ts'
import { createInitialSessionState } from './sessionState.ts'

function makeSampleDetail(
	id: string,
	status: MeetingDetail['status'] = 'completed',
): MeetingDetail {
	return {
		id,
		title: 'Sample',
		scene: '周会',
		status,
		mode: 'dual',
		languages: 'zh',
		dirName: 'd',
		agenda: '',
		description: '',
		durationSec: 10,
		artifactCount: 0,
		snippet: '',
		overview: '',
		decisions: [],
		translation: { enabled: false, targetLang: 'en', scope: 'auto' },
		tagIds: [],
		createdAt: '2026-12-10T00:00:00Z',
		updatedAt: '2026-12-10T00:00:00Z',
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
		hasAudio: { mic: false, remote: false },
	}
}

describe('appRoute helpers', () => {
	it('parses and formats all route shapes including encoded IDs and legacy query redirects', () => {
		assert.deepEqual(parseAppRoute('/'), { view: 'meetings', meetingId: null, tagId: null })
		assert.deepEqual(parseAppRoute(''), { view: 'meetings', meetingId: null, tagId: null })
		assert.deepEqual(parseAppRoute('/meetings/'), {
			view: 'meetings',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/', '?tag=tag-1'), {
			view: 'meetings',
			meetingId: null,
			tagId: 'tag-1',
		})
		assert.deepEqual(parseAppRoute('/', '?tag=%20'), {
			view: 'meetings',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/', '?view=sync&sync=connected'), {
			view: 'sync',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/', '?view=settings'), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'general',
		})
		assert.deepEqual(parseAppRoute('/', '?view=settings&tab=audio'), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'audio',
		})
		assert.deepEqual(parseAppRoute('/', '?view=meetings&tag=t2'), {
			view: 'meetings',
			meetingId: null,
			tagId: 't2',
		})
		assert.deepEqual(parseAppRoute('/upcoming'), {
			view: 'upcoming',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/actions'), {
			view: 'actions',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/live'), { view: 'live', meetingId: null, tagId: null })
		assert.deepEqual(parseAppRoute('/live/mtg%201/'), {
			view: 'live',
			meetingId: 'mtg 1',
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/review'), { view: 'review', meetingId: null, tagId: null })
		assert.deepEqual(parseAppRoute('/review/mtg-42'), {
			view: 'review',
			meetingId: 'mtg-42',
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/review/%E0%A4%A'), {
			view: 'review',
			meetingId: '%E0%A4%A',
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/tags'), { view: 'tags', meetingId: null, tagId: null })
		assert.deepEqual(parseAppRoute('/stats'), { view: 'stats', meetingId: null, tagId: null })
		assert.deepEqual(parseAppRoute('/sync'), { view: 'sync', meetingId: null, tagId: null })
		assert.deepEqual(parseAppRoute('/settings'), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'general',
		})
		assert.deepEqual(parseAppRoute('/settings/models'), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'models',
		})
		assert.deepEqual(parseAppRoute('/settings/audio'), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'audio',
		})
		assert.deepEqual(parseAppRoute('/settings/integrations'), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'integrations',
		})
		assert.deepEqual(parseAppRoute('/settings/unknown'), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'general',
		})
		assert.deepEqual(parseAppRoute('/unknown/path'), {
			view: 'meetings',
			meetingId: null,
			tagId: null,
		})

		assert.equal(formatAppRoute({ view: 'upcoming', meetingId: null, tagId: null }), '/upcoming')
		assert.equal(formatAppRoute({ view: 'actions', meetingId: null, tagId: null }), '/actions')
		assert.equal(formatAppRoute({ view: 'meetings', meetingId: null, tagId: null }), '/')
		assert.equal(
			formatAppRoute({ view: 'meetings', meetingId: null, tagId: 'tag 1' }),
			'/?tag=tag%201',
		)
		assert.equal(formatAppRoute({ view: 'live', meetingId: null, tagId: null }), '/live')
		assert.equal(formatAppRoute({ view: 'live', meetingId: 'mtg 1', tagId: null }), '/live/mtg%201')
		assert.equal(formatAppRoute({ view: 'review', meetingId: null, tagId: null }), '/review')
		assert.equal(
			formatAppRoute({ view: 'review', meetingId: 'mtg-42', tagId: null }),
			'/review/mtg-42',
		)
		assert.equal(formatAppRoute({ view: 'tags', meetingId: null, tagId: null }), '/tags')
		assert.equal(formatAppRoute({ view: 'stats', meetingId: null, tagId: null }), '/stats')
		assert.equal(formatAppRoute({ view: 'sync', meetingId: null, tagId: null }), '/sync')
		assert.equal(
			formatAppRoute({ view: 'settings', meetingId: null, tagId: null }),
			'/settings/general',
		)
		assert.equal(
			formatAppRoute({ view: 'settings', meetingId: null, tagId: null, settingsTab: 'models' }),
			'/settings/models',
		)
		assert.equal(
			formatAppRoute({
				view: 'settings',
				meetingId: null,
				tagId: null,
				settingsTab: 'integrations',
			}),
			'/settings/integrations',
		)
	})

	it('detects explicit initial routes accurately', () => {
		assert.equal(isExplicitInitialRoute('/'), false)
		assert.equal(isExplicitInitialRoute('/', '?sync=connected'), false)
		assert.equal(isExplicitInitialRoute('/review/mtg-1'), true)
		assert.equal(isExplicitInitialRoute('/tags'), true)
		assert.equal(isExplicitInitialRoute('/', '?tag=t1'), true)
		assert.equal(isExplicitInitialRoute('/', '?view=sync&sync=connected'), true)
	})

	it('derives routes from session state for every view', () => {
		const base = createInitialSessionState()
		assert.deepEqual(deriveRouteFromState({ ...base, selectedTagId: 't1' }), {
			view: 'meetings',
			meetingId: null,
			tagId: 't1',
		})
		assert.deepEqual(
			deriveRouteFromState({
				...base,
				activeView: 'live',
				activeMeetingId: 'm-live',
				meetings: [makeSampleDetail('m-live', 'paused')],
			}),
			{ view: 'live', meetingId: 'm-live', tagId: null },
		)
		assert.deepEqual(
			deriveRouteFromState({
				...base,
				activeView: 'live',
				activeMeetingId: 'm-done',
				activeDetail: makeSampleDetail('m-done', 'completed'),
			}),
			{ view: 'live', meetingId: null, tagId: null },
		)
		assert.deepEqual(
			deriveRouteFromState({
				...base,
				activeView: 'live',
				activeDetail: makeSampleDetail('m-act', 'live'),
			}),
			{ view: 'live', meetingId: 'm-act', tagId: null },
		)
		assert.deepEqual(
			deriveRouteFromState({ ...base, activeView: 'review', activeMeetingId: 'm-rev' }),
			{ view: 'review', meetingId: 'm-rev', tagId: null },
		)
		assert.deepEqual(deriveRouteFromState({ ...base, activeView: 'review' }), {
			view: 'review',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(deriveRouteFromState({ ...base, activeView: 'upcoming' }), {
			view: 'upcoming',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(deriveRouteFromState({ ...base, activeView: 'actions' }), {
			view: 'actions',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(deriveRouteFromState({ ...base, activeView: 'tags' }), {
			view: 'tags',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(deriveRouteFromState({ ...base, activeView: 'stats' }), {
			view: 'stats',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(deriveRouteFromState({ ...base, activeView: 'sync' }), {
			view: 'sync',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(deriveRouteFromState({ ...base, activeView: 'settings' }), {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: 'general',
		})
		assert.deepEqual(
			deriveRouteFromState({ ...base, activeView: 'settings', settingsTab: 'audio' }),
			{
				view: 'settings',
				meetingId: null,
				tagId: null,
				settingsTab: 'audio',
			},
		)
	})

	it('builds accurate breadcrumbs across all views and locales', () => {
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'upcoming', locale: 'zh' }), [
			{ label: '筹备' },
			{ label: '待开日程' },
		])
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'upcoming', locale: 'en' }), [
			{ label: 'Prepare' },
			{ label: 'Upcoming' },
		])
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'meetings', locale: 'zh' }), [
			{ label: '沉淀' },
			{ label: '会议记录' },
		])
		assert.deepEqual(
			buildAppBreadcrumbs({
				activeView: 'meetings',
				locale: 'en',
				selectedTag: { id: 't1', name: 'Architecture' },
			}),
			[
				{ label: 'Vault' },
				{ label: 'Meetings', href: '/' },
				{ label: 'Architecture', truncate: true },
			],
		)
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'actions', locale: 'zh' }), [
			{ label: '沉淀' },
			{ label: '行动待办' },
		])
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'actions', locale: 'en' }), [
			{ label: 'Vault' },
			{ label: 'Actions' },
		])
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'live', locale: 'zh' }), [
			{ label: '现场' },
			{ label: '实时录制' },
		])
		assert.deepEqual(
			buildAppBreadcrumbs({
				activeView: 'live',
				locale: 'en',
				activeMeetingTitle: 'Weekly Sync',
				activeMeetingIsLive: true,
			}),
			[
				{ label: 'Live' },
				{ label: 'Live Session', href: '/live' },
				{ label: 'Weekly Sync', truncate: true },
			],
		)
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'review', locale: 'en' }), [
			{ label: 'Vault' },
			{ label: 'Meetings', href: '/' },
			{ label: 'Meeting Review' },
		])
		assert.deepEqual(
			buildAppBreadcrumbs({
				activeView: 'review',
				locale: 'zh',
				activeMeetingTitle: 'Q4 架构评审',
			}),
			[
				{ label: '沉淀' },
				{ label: '会议记录', href: '/' },
				{ label: 'Q4 架构评审', truncate: true },
			],
		)
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'tags', locale: 'zh' }), [
			{ label: '沉淀' },
			{ label: '标签与系列' },
		])
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'stats', locale: 'zh' }), [
			{ label: '系统' },
			{ label: '用量统计' },
		])
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'stats', locale: 'en' }), [
			{ label: 'System' },
			{ label: 'Usage Stats' },
		])
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'sync', locale: 'en' }), [
			{ label: 'System' },
			{ label: 'Cloud Sync' },
		])
		assert.deepEqual(parseAppRoute('/vault-ai'), {
			view: 'vault-ai',
			meetingId: null,
			tagId: null,
		})
		assert.deepEqual(parseAppRoute('/vault-ai/vai-abc'), {
			view: 'vault-ai',
			meetingId: null,
			tagId: null,
			threadId: 'vai-abc',
		})
		assert.equal(formatAppRoute({ view: 'vault-ai', meetingId: null, tagId: null }), '/vault-ai')
		assert.equal(
			formatAppRoute({ view: 'vault-ai', meetingId: null, tagId: null, threadId: 'vai-abc' }),
			'/vault-ai/vai-abc',
		)
		assert.deepEqual(
			deriveRouteFromState({
				...createInitialSessionState(),
				activeView: 'vault-ai',
				activeVaultAiThreadId: 'vai-abc',
			}),
			{ view: 'vault-ai', meetingId: null, tagId: null, threadId: 'vai-abc' },
		)
		assert.deepEqual(
			deriveRouteFromState({
				...createInitialSessionState(),
				activeView: 'vault-ai',
				activeVaultAiThreadId: null,
			}),
			{ view: 'vault-ai', meetingId: null, tagId: null },
		)
		assert.deepEqual(buildAppBreadcrumbs({ activeView: 'vault-ai', locale: 'zh' }), [
			{ label: '沉淀' },
			{ label: '知识库 AI' },
		])
		assert.deepEqual(
			buildAppBreadcrumbs({
				activeView: 'vault-ai',
				locale: 'en',
				activeVaultAiThreadTitle: 'Architecture Audit',
			}),
			[
				{ label: 'Vault' },
				{ label: 'Vault AI', href: '/vault-ai' },
				{ label: 'Architecture Audit', truncate: true },
			],
		)
		assert.deepEqual(
			buildAppBreadcrumbs({ activeView: 'settings', settingsTab: 'general', locale: 'zh' }),
			[{ label: '系统' }, { label: '通用设置' }],
		)
		assert.deepEqual(
			buildAppBreadcrumbs({ activeView: 'settings', settingsTab: 'models', locale: 'en' }),
			[{ label: 'System' }, { label: 'Models & Translation' }],
		)
		assert.deepEqual(
			buildAppBreadcrumbs({ activeView: 'settings', settingsTab: 'audio', locale: 'zh' }),
			[{ label: '系统' }, { label: '语音与音频' }],
		)
		assert.deepEqual(
			buildAppBreadcrumbs({ activeView: 'settings', settingsTab: 'integrations', locale: 'en' }),
			[{ label: 'System' }, { label: 'AI Integrations' }],
		)
	})
})
