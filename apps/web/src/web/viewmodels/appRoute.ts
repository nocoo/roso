import type { UiLocale, WorkspaceTag } from '../../shared/types.ts'
import type { AppViewTab, MeetingSessionState, SettingsTab } from './sessionState.ts'

export interface AppRoute {
	view: AppViewTab
	meetingId: string | null
	tagId: string | null
	threadId?: string | null
	settingsTab?: SettingsTab | null
}

export interface AppBreadcrumbSegment {
	label: string
	href?: string
	truncate?: boolean
}

function safeDecode(segment: string): string {
	try {
		return decodeURIComponent(segment)
	} catch {
		return segment
	}
}

function normalizePathname(pathname: string): string {
	const trimmed = pathname.trim()
	if (!trimmed || trimmed === '/') return '/'
	const collapsed = trimmed.replace(/\/+$/, '')
	return collapsed || '/'
}

const VALID_VIEWS = new Set<AppViewTab>([
	'upcoming',
	'live',
	'meetings',
	'review',
	'actions',
	'vault-ai',
	'people',
	'tags',
	'stats',
	'sync',
	'settings',
])

const VALID_SETTINGS_TABS = new Set<SettingsTab>(['general', 'models', 'audio', 'integrations'])

function parseSettingsTab(raw: string): SettingsTab {
	return VALID_SETTINGS_TABS.has(raw as SettingsTab) ? (raw as SettingsTab) : 'general'
}

export function parseAppRoute(pathname: string, search = ''): AppRoute {
	const cleanPath = normalizePathname(pathname)
	const params = new URLSearchParams(search)

	if (cleanPath === '/' || cleanPath === '/meetings') {
		if (cleanPath === '/') {
			const viewParam = params.get('view')
			if (viewParam && VALID_VIEWS.has(viewParam as AppViewTab) && viewParam !== 'meetings') {
				if (viewParam === 'settings') {
					return {
						view: 'settings',
						meetingId: null,
						tagId: null,
						settingsTab: parseSettingsTab(params.get('tab') ?? ''),
					}
				}
				return { view: viewParam as AppViewTab, meetingId: null, tagId: null }
			}
		}
		const tagId = params.get('tag')?.trim() || null
		return { view: 'meetings', meetingId: null, tagId }
	}

	const parts = cleanPath.slice(1).split('/')
	const root = parts[0]
	const rawId = parts[1] ? safeDecode(parts[1]).trim() : ''
	const meetingId = rawId || null

	if (root === 'upcoming') return { view: 'upcoming', meetingId: null, tagId: null }
	if (root === 'actions') return { view: 'actions', meetingId: null, tagId: null }
	if (root === 'vault-ai') {
		return rawId
			? { view: 'vault-ai', meetingId: null, tagId: null, threadId: rawId }
			: { view: 'vault-ai', meetingId: null, tagId: null }
	}
	if (root === 'live') return { view: 'live', meetingId, tagId: null }
	if (root === 'review') return { view: 'review', meetingId, tagId: null }
	if (root === 'people') return { view: 'people', meetingId: null, tagId: null }
	if (root === 'tags') return { view: 'tags', meetingId: null, tagId: null }
	if (root === 'stats') return { view: 'stats', meetingId: null, tagId: null }
	if (root === 'sync') return { view: 'sync', meetingId: null, tagId: null }
	if (root === 'settings') {
		return {
			view: 'settings',
			meetingId: null,
			tagId: null,
			settingsTab: parseSettingsTab(rawId),
		}
	}

	return { view: 'meetings', meetingId: null, tagId: null }
}

export function formatAppRoute(route: AppRoute): string {
	switch (route.view) {
		case 'upcoming':
			return '/upcoming'
		case 'actions':
			return '/actions'
		case 'meetings':
			return route.tagId ? `/?tag=${encodeURIComponent(route.tagId)}` : '/'
		case 'vault-ai':
			return route.threadId ? `/vault-ai/${encodeURIComponent(route.threadId)}` : '/vault-ai'
		case 'live':
			return route.meetingId ? `/live/${encodeURIComponent(route.meetingId)}` : '/live'
		case 'review':
			return route.meetingId ? `/review/${encodeURIComponent(route.meetingId)}` : '/review'
		case 'people':
			return '/people'
		case 'tags':
			return '/tags'
		case 'stats':
			return '/stats'
		case 'sync':
			return '/sync'
		case 'settings':
			return `/settings/${route.settingsTab ?? 'general'}`
	}
}

export function isExplicitInitialRoute(pathname: string, search = ''): boolean {
	if (normalizePathname(pathname) !== '/') return true
	const params = new URLSearchParams(search)
	return params.has('view') || params.has('tag')
}

export function deriveRouteFromState(
	state: Pick<
		MeetingSessionState,
		| 'activeView'
		| 'settingsTab'
		| 'activeMeetingId'
		| 'activeDetail'
		| 'meetings'
		| 'selectedTagId'
		| 'activeVaultAiThreadId'
	>,
): AppRoute {
	switch (state.activeView) {
		case 'meetings':
			return { view: 'meetings', meetingId: null, tagId: state.selectedTagId }
		case 'vault-ai':
			return state.activeVaultAiThreadId
				? {
						view: 'vault-ai',
						meetingId: null,
						tagId: null,
						threadId: state.activeVaultAiThreadId,
					}
				: { view: 'vault-ai', meetingId: null, tagId: null }
		case 'live': {
			const detailLive =
				state.activeDetail &&
				(state.activeDetail.status === 'live' || state.activeDetail.status === 'paused')
					? state.activeDetail.id
					: null
			if (detailLive) return { view: 'live', meetingId: detailLive, tagId: null }
			const listLive =
				state.activeMeetingId &&
				state.meetings.some(
					(m) => m.id === state.activeMeetingId && (m.status === 'live' || m.status === 'paused'),
				)
					? state.activeMeetingId
					: null
			return { view: 'live', meetingId: listLive, tagId: null }
		}
		case 'review': {
			const meetingId = state.activeDetail?.id ?? state.activeMeetingId ?? null
			return { view: 'review', meetingId, tagId: null }
		}
		case 'upcoming':
		case 'actions':
		case 'people':
		case 'tags':
		case 'stats':
		case 'sync':
			return { view: state.activeView, meetingId: null, tagId: null }
		case 'settings':
			return { view: 'settings', meetingId: null, tagId: null, settingsTab: state.settingsTab }
	}
}

export function buildAppBreadcrumbs(input: {
	activeView: AppViewTab
	locale: UiLocale
	settingsTab?: SettingsTab
	activeMeetingTitle?: string | null
	activeMeetingIsLive?: boolean
	selectedTag?: Pick<WorkspaceTag, 'id' | 'name'> | null
	activeVaultAiThreadTitle?: string | null
}): AppBreadcrumbSegment[] {
	const en = input.locale === 'en'
	const prepare = en ? 'Prepare' : '筹备'
	const liveGroup = en ? 'Live' : '现场'
	const vault = en ? 'Vault' : '沉淀'
	const system = en ? 'System' : '系统'
	const upcoming = en ? 'Upcoming' : '待开日程'
	const live = en ? 'Live Session' : '实时录制'
	const meetings = en ? 'Meetings' : '会议记录'
	const review = en ? 'Meeting Review' : '会议复盘'
	const actions = en ? 'Actions' : '行动待办'
	const vaultAi = en ? 'Vault AI' : '知识库 AI'
	const peopleLabel = en ? 'People' : '人物目录'
	const tags = en ? 'Tags & Series' : '标签与系列'
	const stats = en ? 'Usage Stats' : '用量统计'
	const sync = en ? 'Cloud Sync' : '云端同步'
	const settingsLabel =
		input.settingsTab === 'models'
			? en
				? 'Models & Translation'
				: '模型与翻译'
			: input.settingsTab === 'audio'
				? en
					? 'Speech & Audio'
					: '语音与音频'
				: input.settingsTab === 'integrations'
					? en
						? 'AI Integrations'
						: 'AI 接入'
					: en
						? 'General'
						: '通用设置'
	const title = input.activeMeetingTitle?.trim() || ''
	const threadTitle = input.activeVaultAiThreadTitle?.trim() || ''

	switch (input.activeView) {
		case 'upcoming':
			return [{ label: prepare }, { label: upcoming }]
		case 'live':
			if (input.activeMeetingIsLive && title) {
				return [
					{ label: liveGroup },
					{ label: live, href: '/live' },
					{ label: title, truncate: true },
				]
			}
			return [{ label: liveGroup }, { label: live }]
		case 'meetings':
			if (input.selectedTag) {
				return [
					{ label: vault },
					{ label: meetings, href: '/' },
					{ label: input.selectedTag.name, truncate: true },
				]
			}
			return [{ label: vault }, { label: meetings }]
		case 'review':
			if (title) {
				return [{ label: vault }, { label: meetings, href: '/' }, { label: title, truncate: true }]
			}
			return [{ label: vault }, { label: meetings, href: '/' }, { label: review }]
		case 'actions':
			return [{ label: vault }, { label: actions }]
		case 'vault-ai':
			if (threadTitle) {
				return [
					{ label: vault },
					{ label: vaultAi, href: '/vault-ai' },
					{ label: threadTitle, truncate: true },
				]
			}
			return [{ label: vault }, { label: vaultAi }]
		case 'people':
			return [{ label: vault }, { label: peopleLabel }]
		case 'tags':
			return [{ label: vault }, { label: tags }]
		case 'stats':
			return [{ label: system }, { label: stats }]
		case 'sync':
			return [{ label: system }, { label: sync }]
		case 'settings':
			return [{ label: system }, { label: settingsLabel }]
	}
}
