import { toast } from '@nocoo/basalt'
import { useCallback, useEffect, useRef, useState } from 'react'
import { SubstrateHttpError } from '../../shared/substrateContract.ts'
import type {
	AggregatedActionItem,
	AiTelemetryEntry,
	AppSettings,
	AudioIntelHealth,
	AudioTrack,
	CandyAvatarTone,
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
	SearchScope,
	StatsRange,
	TagColor,
	TranscriptTurn,
	TranslationSettings,
	UiLocale,
	UpdateMeetingLiveTranslateInput,
	UserAnnotation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	VaultSearchHit,
	WorkspaceTag,
	WorkspaceUsageStats,
} from '../../shared/types.ts'
import {
	type AppRoute,
	deriveRouteFromState,
	formatAppRoute,
	isExplicitInitialRoute,
	parseAppRoute,
} from './appRoute.ts'
import {
	type AppViewTab,
	applyOptimisticActionStatus,
	applyOptimisticLiveTranslatePatch,
	applyOptimisticMeetingPatch,
	applyOptimisticSpeakerOverride,
	applyOptimisticTagReorder,
	applyOptimisticTranslationPatch,
	createInitialSessionState,
	hydrateMeetingDetail,
	type MeetingSessionState,
	mergeTelemetryEntries,
	reduceLiveWsEvent,
	type SettingsTab,
} from './sessionState.ts'

export interface UpsertPersonPayload {
	personId?: string
	name: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface UpdatePersonPayload {
	name?: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface CreateMeetingFormInput {
	title: string
	scene: MeetingScene
	mode: RecordingMode
	parentMeetingId?: string
	seriesId?: string
	tagIds?: string[]
	agenda: string
	translationEnabled: boolean
}

export interface CreateScheduledMeetingInput {
	title: string
	scene: MeetingScene
	mode: RecordingMode
	seriesId?: string
	tagIds?: string[]
	agenda?: string
	description?: string
	scheduledStartAt?: string
	scheduledEndAt?: string
	attendance?: MeetingAttendance
	attendees?: MeetingAttendee[]
	translationEnabled?: boolean
}

export interface UpdateMeetingDetailsPatch {
	title?: string
	scene?: MeetingScene
	mode?: RecordingMode
	seriesId?: string | null
	tagIds?: string[]
	agenda?: string
	description?: string
	scheduledStartAt?: string | null
	scheduledEndAt?: string | null
	attendance?: MeetingAttendance
	attendees?: MeetingAttendee[]
}

function readWindowLocation(): { pathname: string; search: string; rosoIdx: number } {
	if (typeof window === 'undefined') {
		return { pathname: '/', search: '', rosoIdx: 0 }
	}
	const rawState = window.history.state as { rosoIdx?: unknown } | null
	return {
		pathname: window.location.pathname,
		search: window.location.search,
		rosoIdx: typeof rawState?.rosoIdx === 'number' ? rawState.rosoIdx : 0,
	}
}

export function useMeetingSessionViewModel() {
	const initialWindowRef = useRef<{
		route: AppRoute
		explicit: boolean
		rosoIdx: number
	} | null>(null)
	if (!initialWindowRef.current) {
		const loc = readWindowLocation()
		initialWindowRef.current = {
			route: parseAppRoute(loc.pathname, loc.search),
			explicit: isExplicitInitialRoute(loc.pathname, loc.search),
			rosoIdx: loc.rosoIdx,
		}
	}

	const [state, setState] = useState<MeetingSessionState>(() => {
		const base = createInitialSessionState()
		const init = initialWindowRef.current?.route
		if (!init) return base
		return {
			...base,
			activeView: init.view,
			settingsTab: init.settingsTab ?? 'general',
			activeMeetingId: init.meetingId,
			selectedTagId: init.tagId,
			activeVaultAiThreadId: init.threadId ?? null,
		}
	})
	const [loading, setLoading] = useState(true)
	const [busyAction, setBusyAction] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const wsRef = useRef<WebSocket | null>(null)
	const stateRef = useRef<MeetingSessionState>(state)
	stateRef.current = state
	const activeMeetingIdRef = useRef<string | null>(null)
	activeMeetingIdRef.current = state.activeMeetingId
	const explicitInitialRouteRef = useRef(initialWindowRef.current.explicit)
	const initialRouteRef = useRef(initialWindowRef.current.route)
	const historyIdxRef = useRef(initialWindowRef.current.rosoIdx)
	const navSeqRef = useRef(0)
	const optimisticSeqRef = useRef(0)
	const pendingMeetingOverridesRef = useRef<
		Map<
			string,
			{
				mode?: { value: RecordingMode; seq: number }
				status?: { value: MeetingDetail['status']; seq: number }
			}
		>
	>(new Map())
	const audioActivityRef = useRef<{
		meetingId: string | null
		micActive: boolean
		remoteActive: boolean
	}>({ meetingId: null, micActive: false, remoteActive: false })

	const commitHistory = useCallback((route: AppRoute, mode: 'push' | 'replace') => {
		if (typeof window === 'undefined') return
		const nextUrl = formatAppRoute(route)
		const currentUrl = `${window.location.pathname}${window.location.search}`
		const rawState = window.history.state as { rosoIdx?: unknown } | null
		const hasIdx = typeof rawState?.rosoIdx === 'number'
		if (mode === 'push') {
			if (currentUrl === nextUrl) {
				if (!hasIdx) {
					window.history.replaceState({ rosoIdx: historyIdxRef.current }, '', nextUrl)
				}
				return
			}
			historyIdxRef.current += 1
			window.history.pushState({ rosoIdx: historyIdxRef.current }, '', nextUrl)
			return
		}
		if (currentUrl !== nextUrl || !hasIdx) {
			window.history.replaceState({ rosoIdx: historyIdxRef.current }, '', nextUrl)
		}
	}, [])

	const fetchMeetingDetail = useCallback(async (id: string, switchView?: AppViewTab) => {
		const res = await fetch(`/api/meetings/${encodeURIComponent(id)}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meeting: MeetingDetail }
		setState((prev) => hydrateMeetingDetail(prev, data.meeting, switchView))
		return data.meeting
	}, [])

	const fetchVaultAiThread = useCallback(async (threadId: string) => {
		const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(threadId)}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { thread: VaultAiThreadDetail }
		setState((prev) => ({
			...prev,
			activeVaultAiThreadId: data.thread.id,
			activeVaultAiThread: data.thread,
		}))
		return data.thread
	}, [])

	const refreshOpenActionsCount = useCallback(async () => {
		try {
			const res = await fetch('/api/actions?status=open')
			if (!res.ok) return
			const data = (await res.json()) as { total: number }
			setState((prev) => ({ ...prev, openActionsCount: data.total }))
		} catch {
			// Ignore background badge refresh errors
		}
	}, [])

	const applyRoute = useCallback(
		(route: AppRoute, mode: 'push' | 'replace' | 'pop') => {
			const seq = ++navSeqRef.current
			if (mode !== 'pop') {
				commitHistory(route, mode)
			}

			if (route.view === 'meetings') {
				setState((prev) => ({
					...prev,
					activeView: 'meetings',
					selectedTagId: route.tagId,
				}))
				return
			}

			if (route.view === 'vault-ai') {
				const targetThreadId = route.threadId ?? null
				if (!targetThreadId) {
					setState((prev) => ({
						...prev,
						activeView: 'vault-ai',
						activeVaultAiThreadId: null,
						activeVaultAiThread: null,
					}))
					return
				}
				setState((prev) => ({
					...prev,
					activeView: 'vault-ai',
					activeVaultAiThreadId: targetThreadId,
				}))
				if (stateRef.current.activeVaultAiThread?.id !== targetThreadId) {
					void fetch(`/api/vault-ai/threads/${encodeURIComponent(targetThreadId)}`)
						.then(async (res) => {
							if (!res.ok) throw new Error(`HTTP ${res.status}`)
							return (await res.json()) as { thread: VaultAiThreadDetail }
						})
						.then(
							(data) => {
								if (navSeqRef.current !== seq) return
								setState((prev) => ({
									...prev,
									activeView: 'vault-ai',
									activeVaultAiThreadId: data.thread.id,
									activeVaultAiThread: data.thread,
								}))
							},
							() => {
								if (navSeqRef.current !== seq) return
								setState((prev) => ({
									...prev,
									activeView: 'vault-ai',
									activeVaultAiThreadId: null,
									activeVaultAiThread: null,
								}))
								commitHistory({ view: 'vault-ai', meetingId: null, tagId: null }, 'replace')
							},
						)
				}
				return
			}

			if (
				route.view === 'upcoming' ||
				route.view === 'actions' ||
				route.view === 'tags' ||
				route.view === 'stats' ||
				route.view === 'sync'
			) {
				setState((prev) => ({
					...prev,
					activeView: route.view,
				}))
				return
			}

			if (route.view === 'settings') {
				setState((prev) => ({
					...prev,
					activeView: 'settings',
					settingsTab: route.settingsTab ?? 'general',
				}))
				return
			}

			if (route.view === 'review') {
				if (!route.meetingId) {
					setState((prev) => ({
						...prev,
						activeView: 'review',
						activeMeetingId: null,
						activeDetail: null,
					}))
					return
				}
				const targetId = route.meetingId
				setState((prev) => ({
					...prev,
					activeView: 'review',
					activeMeetingId: targetId,
				}))
				if (stateRef.current.activeDetail?.id !== targetId) {
					void fetch(`/api/meetings/${encodeURIComponent(targetId)}`)
						.then(async (res) => {
							if (!res.ok) throw new Error(`HTTP ${res.status}`)
							return (await res.json()) as { meeting: MeetingDetail }
						})
						.then(
							(data) => {
								if (navSeqRef.current !== seq) return
								setState((prev) => hydrateMeetingDetail(prev, data.meeting, 'review'))
							},
							() => {
								if (navSeqRef.current !== seq) return
								setState((prev) => ({
									...prev,
									activeView: 'review',
									activeMeetingId: null,
									activeDetail: null,
								}))
								commitHistory({ view: 'review', meetingId: null, tagId: null }, 'replace')
							},
						)
				}
				return
			}

			// route.view === 'live'
			if (!route.meetingId) {
				setState((prev) => ({
					...prev,
					activeView: 'live',
				}))
				return
			}
			const targetId = route.meetingId
			setState((prev) => ({
				...prev,
				activeView: 'live',
				activeMeetingId: targetId,
			}))
			if (stateRef.current.activeDetail?.id !== targetId) {
				void fetch(`/api/meetings/${encodeURIComponent(targetId)}`)
					.then(async (res) => {
						if (!res.ok) throw new Error(`HTTP ${res.status}`)
						return (await res.json()) as { meeting: MeetingDetail }
					})
					.then(
						(data) => {
							if (navSeqRef.current !== seq) return
							setState((prev) => hydrateMeetingDetail(prev, data.meeting, 'live'))
						},
						() => {
							if (navSeqRef.current !== seq) return
							setState((prev) => ({
								...prev,
								activeView: 'live',
								activeMeetingId: null,
								activeDetail: null,
							}))
							commitHistory({ view: 'live', meetingId: null, tagId: null }, 'replace')
						},
					)
			}
		},
		[commitHistory],
	)

	const bootstrap = useCallback(
		async (options?: { preserveView?: boolean }) => {
			try {
				const [
					liveRes,
					settingsRes,
					glossaryRes,
					pluginsRes,
					meetingsRes,
					tagsRes,
					seriesRes,
					peopleRes,
					vaultAiRes,
					actionsRes,
				] = await Promise.all([
					fetch('/api/live'),
					fetch('/api/settings'),
					fetch('/api/glossary'),
					fetch('/api/plugins'),
					fetch('/api/meetings'),
					fetch('/api/tags'),
					fetch('/api/series'),
					fetch('/api/people'),
					fetch('/api/vault-ai/threads'),
					fetch('/api/actions?status=open'),
				])

				const liveData = liveRes.ok
					? ((await liveRes.json()) as {
							helper?: { reachable?: boolean; playback?: boolean }
							audioIntel?: AudioIntelHealth
							cloudSync?: CloudSyncStatus
							recentTelemetry?: AiTelemetryEntry[]
							liveTranslateStates?: MeetingLiveTranslateState[]
						})
					: {}
				const settingsData = settingsRes.ok
					? ((await settingsRes.json()) as { settings: PublicAppSettings })
					: null
				const glossaryData = glossaryRes.ok
					? ((await glossaryRes.json()) as { terms: string[] })
					: { terms: [] }
				const pluginsData = pluginsRes.ok
					? ((await pluginsRes.json()) as {
							plugins: Array<PluginManifest & { enabled: boolean }>
							runs: PluginRunRecord[]
						})
					: { plugins: [], runs: [] }
				const meetingsData = meetingsRes.ok
					? ((await meetingsRes.json()) as { meetings: MeetingSummary[] })
					: { meetings: [] }
				const tagsData = tagsRes.ok
					? ((await tagsRes.json()) as { tags: WorkspaceTag[] })
					: { tags: [] }
				const seriesData = seriesRes.ok
					? ((await seriesRes.json()) as { series: MeetingSeries[] })
					: { series: [] }
				const peopleData = peopleRes.ok
					? ((await peopleRes.json()) as { people: PersonProfile[] })
					: { people: [] }
				const vaultAiData = vaultAiRes.ok
					? ((await vaultAiRes.json()) as { threads: VaultAiThreadSummary[] })
					: { threads: [] }
				const actionsData = actionsRes.ok
					? ((await actionsRes.json()) as { actions: AggregatedActionItem[]; total: number })
					: { actions: [], total: 0 }

				const liveMtg = meetingsData.meetings.find(
					(m) => m.status === 'live' || m.status === 'paused',
				)
				const targetId = liveMtg?.id ?? meetingsData.meetings[0]?.id ?? null
				const initRoute = initialRouteRef.current
				const explicitInit = explicitInitialRouteRef.current
				const hasPendingSyncQuery =
					typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('sync')

				const liveTranslateMap: Record<string, MeetingLiveTranslateState> = {}
				for (const item of liveData.liveTranslateStates ?? []) {
					liveTranslateMap[item.meetingId] = item
				}

				setState((prev) => ({
					...prev,
					meetings: meetingsData.meetings,
					settings: settingsData?.settings ?? prev.settings,
					glossary: glossaryData.terms,
					tags: tagsData.tags,
					series: seriesData.series,
					people: peopleData.people,
					vaultAiThreads: vaultAiData.threads,
					openActionsCount: actionsData.total,
					plugins: pluginsData.plugins,
					pluginRuns: pluginsData.runs,
					helperReachable: Boolean(liveData.helper?.reachable),
					helperPlaybackSupported: Boolean(liveData.helper?.playback),
					audioIntelHealth: liveData.audioIntel ?? prev.audioIntelHealth,
					cloudSync: liveData.cloudSync ?? prev.cloudSync,
					telemetry: mergeTelemetryEntries(prev.telemetry, liveData.recentTelemetry ?? []),
					liveTranslateByMeeting: {
						...prev.liveTranslateByMeeting,
						...liveTranslateMap,
					},
					activeView:
						options?.preserveView || explicitInit ? prev.activeView : liveMtg ? 'live' : 'meetings',
				}))

				if (!options?.preserveView) {
					if (explicitInit) {
						if (initRoute.meetingId) {
							try {
								await fetchMeetingDetail(initRoute.meetingId, initRoute.view)
								if (!hasPendingSyncQuery) {
									commitHistory(initRoute, 'replace')
								}
							} catch {
								setState((prev) => ({
									...prev,
									activeView: initRoute.view,
									activeMeetingId: null,
									activeDetail: null,
								}))
								if (!hasPendingSyncQuery) {
									commitHistory({ view: initRoute.view, meetingId: null, tagId: null }, 'replace')
								}
							}
						} else if (initRoute.view === 'live' && liveMtg) {
							await fetchMeetingDetail(liveMtg.id, 'live')
							if (!hasPendingSyncQuery) {
								commitHistory({ view: 'live', meetingId: liveMtg.id, tagId: null }, 'replace')
							}
						} else if (initRoute.view === 'vault-ai') {
							const threadId = initRoute.threadId ?? vaultAiData.threads[0]?.id ?? null
							if (threadId) {
								try {
									await fetchVaultAiThread(threadId)
									if (!hasPendingSyncQuery) {
										commitHistory(
											{ view: 'vault-ai', meetingId: null, tagId: null, threadId },
											'replace',
										)
									}
								} catch {
									setState((prev) => ({
										...prev,
										activeView: 'vault-ai',
										activeVaultAiThreadId: null,
										activeVaultAiThread: null,
									}))
									if (!hasPendingSyncQuery) {
										commitHistory({ view: 'vault-ai', meetingId: null, tagId: null }, 'replace')
									}
								}
							} else if (!hasPendingSyncQuery) {
								commitHistory(initRoute, 'replace')
							}
							if (targetId) {
								await fetchMeetingDetail(targetId).catch(() => {})
							}
						} else {
							if (initRoute.view !== 'review' && targetId) {
								await fetchMeetingDetail(targetId)
							}
							if (!hasPendingSyncQuery) {
								commitHistory(initRoute, 'replace')
							}
						}
					} else if (liveMtg) {
						await fetchMeetingDetail(liveMtg.id, 'live')
						if (!hasPendingSyncQuery) {
							commitHistory({ view: 'live', meetingId: liveMtg.id, tagId: null }, 'replace')
						}
					} else {
						if (targetId) {
							await fetchMeetingDetail(targetId)
						}
						if (!hasPendingSyncQuery) {
							commitHistory({ view: 'meetings', meetingId: null, tagId: null }, 'replace')
						}
					}
				} else if (targetId) {
					await fetchMeetingDetail(targetId)
				}
				setError(null)
			} catch (err) {
				setError(err instanceof Error ? err.message : '加载工作区失败')
			} finally {
				setLoading(false)
			}
		},
		[commitHistory, fetchMeetingDetail, fetchVaultAiThread],
	)

	useEffect(() => {
		const onPopState = (event: PopStateEvent) => {
			const rawState = event.state as { rosoIdx?: unknown } | null
			historyIdxRef.current = typeof rawState?.rosoIdx === 'number' ? rawState.rosoIdx : 0
			const nextRoute = parseAppRoute(window.location.pathname, window.location.search)
			applyRoute(nextRoute, 'pop')
		}
		window.addEventListener('popstate', onPopState)
		return () => window.removeEventListener('popstate', onPopState)
	}, [applyRoute])

	useEffect(() => {
		void bootstrap()
	}, [bootstrap])

	const syncLiveSnapshot = useCallback(
		async (includeActiveMeeting = false) => {
			try {
				const activeId = activeMeetingIdRef.current
				const [liveRes, meetingsRes] = await Promise.all([
					fetch('/api/live'),
					includeActiveMeeting ? fetch('/api/meetings') : Promise.resolve(null),
				])
				if (!liveRes.ok) throw new Error(`HTTP ${liveRes.status}`)
				const liveData = (await liveRes.json()) as {
					helper?: { reachable?: boolean; playback?: boolean }
					audioIntel?: AudioIntelHealth
					cloudSync?: CloudSyncStatus
					recentTelemetry?: AiTelemetryEntry[]
					liveTranslateStates?: MeetingLiveTranslateState[]
				}
				const meetingsData = meetingsRes?.ok
					? ((await meetingsRes.json()) as { meetings: MeetingSummary[] })
					: null
				const liveTranslatePatch: Record<string, MeetingLiveTranslateState> = {}
				for (const item of liveData.liveTranslateStates ?? []) {
					liveTranslatePatch[item.meetingId] = item
				}
				setState((prev) => ({
					...prev,
					...(meetingsData ? { meetings: meetingsData.meetings } : {}),
					helperReachable: Boolean(liveData.helper?.reachable),
					helperPlaybackSupported: Boolean(liveData.helper?.playback),
					audioIntelHealth: liveData.audioIntel ?? prev.audioIntelHealth,
					cloudSync: liveData.cloudSync ?? prev.cloudSync,
					telemetry: liveData.recentTelemetry
						? mergeTelemetryEntries(prev.telemetry, liveData.recentTelemetry)
						: prev.telemetry,
					liveTranslateByMeeting: {
						...prev.liveTranslateByMeeting,
						...liveTranslatePatch,
					},
				}))
				if (includeActiveMeeting && activeId) {
					await fetchMeetingDetail(activeId).catch(() => {})
				}
				setError(null)
			} catch (err) {
				setError(err instanceof Error ? err.message : 'Daemon 连接中断')
			}
		},
		[fetchMeetingDetail],
	)

	useEffect(() => {
		const timer = window.setInterval(() => {
			if (document.hidden) return
			void syncLiveSnapshot(false)
		}, 15_000)
		return () => window.clearInterval(timer)
	}, [syncLiveSnapshot])

	useEffect(() => {
		let disposed = false
		let retryTimer: number | undefined
		let interimFlushTimer: number | undefined
		let pendingInterims: Partial<
			Record<AudioTrack, Extract<LiveWsEvent, { type: 'transcript_interim' }>>
		> = {}
		let hasOpenedOnce = false
		let lastHiddenAtMs = 0

		const clearRetry = () => {
			if (retryTimer !== undefined) {
				window.clearTimeout(retryTimer)
				retryTimer = undefined
			}
		}

		const flushPendingInterims = () => {
			if (interimFlushTimer !== undefined) {
				window.clearTimeout(interimFlushTimer)
				interimFlushTimer = undefined
			}
			const events = Object.values(pendingInterims).filter(
				(e): e is Extract<LiveWsEvent, { type: 'transcript_interim' }> => Boolean(e),
			)
			if (events.length === 0) return
			pendingInterims = {}
			setState((prev) => {
				let next = prev
				for (const item of events) {
					next = reduceLiveWsEvent(next, item)
				}
				return next
			})
		}

		const clearPendingInterimTrack = (track?: AudioTrack) => {
			if (!track) {
				pendingInterims = {}
				if (interimFlushTimer !== undefined) {
					window.clearTimeout(interimFlushTimer)
					interimFlushTimer = undefined
				}
				return
			}
			delete pendingInterims[track]
		}

		const connect = () => {
			if (disposed) return
			clearRetry()
			const current = wsRef.current
			if (
				current &&
				(current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING)
			) {
				return
			}
			const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
			const ws = new WebSocket(`${proto}//${window.location.host}/api/ws`)
			wsRef.current = ws

			ws.onopen = () => {
				if (disposed || wsRef.current !== ws) return
				const isReconnect = hasOpenedOnce
				hasOpenedOnce = true
				if (isReconnect) {
					void syncLiveSnapshot(true)
				}
			}

			ws.onmessage = (ev) => {
				try {
					const parsed = JSON.parse(String(ev.data)) as LiveWsEvent
					const prevSnap = stateRef.current
					// Hysteresis on audio_level (>0.04 enter, <0.015 exit) prevents chatter on room noise
					if (parsed.type === 'audio_level') {
						if (prevSnap.activeMeetingId !== parsed.meetingId) return
						const last = audioActivityRef.current
						const sameMtg = last.meetingId === parsed.meetingId
						const micActive = sameMtg && last.micActive ? parsed.mic >= 0.015 : parsed.mic > 0.04
						const remoteActive =
							sameMtg && last.remoteActive ? parsed.remote >= 0.015 : parsed.remote > 0.04
						if (sameMtg && last.micActive === micActive && last.remoteActive === remoteActive) {
							return
						}
						audioActivityRef.current = {
							meetingId: parsed.meetingId,
							micActive,
							remoteActive,
						}
					}
					// Coalesce rapid partial STT frames (~12fps max) so bursts don't hammer React reconciliation
					if (parsed.type === 'transcript_interim') {
						if (prevSnap.activeDetail?.id !== parsed.meetingId) return
						pendingInterims[parsed.turn.track] = parsed
						if (interimFlushTimer === undefined) {
							interimFlushTimer = window.setTimeout(flushPendingInterims, 80)
						}
						return
					}
					if (parsed.type === 'transcript_committed') {
						clearPendingInterimTrack(parsed.turn.track)
					} else if (parsed.type === 'meeting_status' || parsed.type === 'meeting_deleted') {
						clearPendingInterimTrack()
					}
					setState((prev) => {
						let next = reduceLiveWsEvent(prev, parsed)
						if (parsed.type === 'meeting_status') {
							const pending = pendingMeetingOverridesRef.current.get(parsed.meeting.id)
							if (pending && (pending.mode || pending.status)) {
								next = applyOptimisticMeetingPatch(next, parsed.meeting.id, {
									...(pending.mode ? { mode: pending.mode.value } : {}),
									...(pending.status ? { status: pending.status.value } : {}),
								})
							}
						}
						return next
					})
					if (
						parsed.type === 'meeting_deleted' &&
						prevSnap.activeMeetingId === parsed.meetingId &&
						(prevSnap.activeView === 'live' || prevSnap.activeView === 'review')
					) {
						commitHistory(
							{ view: 'meetings', meetingId: null, tagId: prevSnap.selectedTagId },
							'replace',
						)
					}
					if (parsed.type === 'notes_updated' || parsed.type === 'meeting_deleted') {
						void refreshOpenActionsCount()
					}
					if (parsed.type === 'meeting_auto_ended') {
						const isEn = typeof document !== 'undefined' && document.documentElement.lang === 'en'
						if (parsed.reason === 'ai_farewell') {
							toast.info(
								isEn
									? `AI detected meeting wrap-up (${parsed.summaryReason || 'closing remarks'}); meeting ended and summarizing`
									: `AI 检测到会议结束（${parsed.summaryReason || '参会者已告别'}），已自动结束并开始总结`,
							)
						} else {
							const mins = Math.max(1, Math.round(parsed.idleSec / 60))
							toast.warning(
								isEn
									? `No new transcript for ${mins} min; meeting auto-ended`
									: `已连续 ${mins} 分钟未检测到新转录，会议已自动结束`,
							)
						}
						void fetchMeetingDetail(parsed.meetingId, 'review')
							.then(() => {
								commitHistory(
									{ view: 'review', meetingId: parsed.meetingId, tagId: null },
									'replace',
								)
							})
							.catch(() => {})
					}
				} catch {
					// Ignore malformed WS payloads
				}
			}

			ws.onclose = () => {
				if (wsRef.current === ws) {
					wsRef.current = null
				}
				if (!disposed) {
					retryTimer = window.setTimeout(connect, 1500)
				}
			}
		}

		const onVisibilityOrWake = () => {
			if (disposed) return
			if (document.visibilityState === 'hidden') {
				lastHiddenAtMs = Date.now()
				return
			}
			const ws = wsRef.current
			const needsReconnect =
				!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)
			if (needsReconnect) {
				connect()
			}
			// Returning from a background/occluded tab or wake: immediately catch up missed live state.
			if (needsReconnect || (lastHiddenAtMs > 0 && Date.now() - lastHiddenAtMs >= 1000)) {
				lastHiddenAtMs = 0
				void syncLiveSnapshot(true)
			}
		}

		const onOnline = () => {
			if (disposed) return
			connect()
			void syncLiveSnapshot(true)
		}

		connect()
		document.addEventListener('visibilitychange', onVisibilityOrWake)
		window.addEventListener('focus', onVisibilityOrWake)
		window.addEventListener('online', onOnline)
		return () => {
			disposed = true
			clearRetry()
			clearPendingInterimTrack()
			document.removeEventListener('visibilitychange', onVisibilityOrWake)
			window.removeEventListener('focus', onVisibilityOrWake)
			window.removeEventListener('online', onOnline)
			wsRef.current?.close()
		}
	}, [commitHistory, fetchMeetingDetail, refreshOpenActionsCount, syncLiveSnapshot])

	const setView = useCallback(
		(view: AppViewTab) => {
			const snap = stateRef.current
			if (view === 'live') {
				const liveMtg = snap.meetings.find((m) => m.status === 'live' || m.status === 'paused')
				if (liveMtg && snap.activeDetail?.id !== liveMtg.id) {
					setState((prev) => ({ ...prev, activeView: 'live', activeMeetingId: liveMtg.id }))
					commitHistory({ view: 'live', meetingId: liveMtg.id, tagId: null }, 'push')
					void fetchMeetingDetail(liveMtg.id, 'live').catch(() => {})
					return
				}
				const nextRoute = deriveRouteFromState({ ...snap, activeView: 'live' })
				setState((prev) => ({ ...prev, activeView: 'live' }))
				commitHistory(nextRoute, 'push')
				return
			}
			if (view === 'vault-ai') {
				const existingId = snap.activeVaultAiThreadId ?? snap.vaultAiThreads[0]?.id ?? null
				if (existingId && snap.activeVaultAiThread?.id !== existingId) {
					setState((prev) => ({
						...prev,
						activeView: 'vault-ai',
						activeVaultAiThreadId: existingId,
					}))
					commitHistory(
						{ view: 'vault-ai', meetingId: null, tagId: null, threadId: existingId },
						'push',
					)
					void fetchVaultAiThread(existingId).catch(() => {})
					return
				}
				const nextRoute = deriveRouteFromState({ ...snap, activeView: 'vault-ai' })
				setState((prev) => ({ ...prev, activeView: 'vault-ai' }))
				commitHistory(nextRoute, 'push')
				return
			}
			const nextRoute = deriveRouteFromState({ ...snap, activeView: view })
			setState((prev) => ({ ...prev, activeView: view }))
			commitHistory(nextRoute, 'push')
		},
		[commitHistory, fetchMeetingDetail, fetchVaultAiThread],
	)

	const setSettingsTab = useCallback(
		(tab: SettingsTab) => {
			setState((prev) => ({ ...prev, activeView: 'settings', settingsTab: tab }))
			commitHistory({ view: 'settings', meetingId: null, tagId: null, settingsTab: tab }, 'push')
		},
		[commitHistory],
	)

	const setSelectedTagId = useCallback(
		(tagId: string | null, switchToMeetings = false) => {
			const snap = stateRef.current
			setState((prev) => ({
				...prev,
				selectedTagId: tagId,
				...(switchToMeetings ? { activeView: 'meetings' as const } : {}),
			}))
			if (switchToMeetings || snap.activeView === 'meetings') {
				commitHistory({ view: 'meetings', meetingId: null, tagId }, 'push')
			}
		},
		[commitHistory],
	)

	const selectMeeting = useCallback(
		async (meetingId: string, switchView?: AppViewTab) => {
			await fetchMeetingDetail(meetingId, switchView)
			if (switchView) {
				commitHistory({ view: switchView, meetingId, tagId: null }, 'push')
			}
		},
		[commitHistory, fetchMeetingDetail],
	)

	const navigateToUrl = useCallback(
		(href: string) => {
			if (typeof window === 'undefined') return
			const url = new URL(href, window.location.origin)
			applyRoute(parseAppRoute(url.pathname, url.search), 'push')
		},
		[applyRoute],
	)

	const replaceRoute = useCallback(
		(route: AppRoute) => {
			applyRoute(route, 'replace')
		},
		[applyRoute],
	)

	const goBack = useCallback(() => {
		if (typeof window !== 'undefined' && historyIdxRef.current > 0) {
			window.history.back()
			return
		}
		applyRoute({ view: 'meetings', meetingId: null, tagId: null }, 'push')
	}, [applyRoute])

	const createAndStartMeeting = useCallback(
		async (input: CreateMeetingFormInput) => {
			setBusyAction(true)
			try {
				const createRes = await fetch('/api/meetings', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						...(input.title.trim() ? { title: input.title.trim() } : {}),
						scene: input.scene,
						mode: input.mode,
						parentMeetingId: input.parentMeetingId || undefined,
						seriesId: input.seriesId || undefined,
						tagIds: input.tagIds,
						agenda: input.agenda,
						translation: { enabled: input.translationEnabled },
					}),
				})
				if (!createRes.ok) {
					const errBody = (await createRes.json().catch(() => ({}))) as {
						message?: string
						error?: string
					}
					throw new Error(errBody.message || errBody.error || `HTTP ${createRes.status}`)
				}
				const { meeting: created } = (await createRes.json()) as { meeting: MeetingDetail }

				const startRes = await fetch(`/api/meetings/${encodeURIComponent(created.id)}/start`, {
					method: 'POST',
				})
				if (!startRes.ok) {
					const errBody = (await startRes.json().catch(() => ({}))) as {
						message?: string
						error?: string
					}
					await fetch(`/api/meetings/${encodeURIComponent(created.id)}/discard`, {
						method: 'POST',
					}).catch(() => {})
					throw new Error(errBody.message || errBody.error || `HTTP ${startRes.status}`)
				}
				const { meeting: started } = (await startRes.json()) as { meeting: MeetingDetail }
				setState((prev) => hydrateMeetingDetail(prev, started, 'live'))
				commitHistory({ view: 'live', meetingId: started.id, tagId: null }, 'push')
				return started
			} finally {
				setBusyAction(false)
			}
		},
		[commitHistory],
	)

	const pauseOrResumeLive = useCallback(async (meetingId: string, currentStatus: string) => {
		const action = currentStatus === 'paused' ? 'resume' : 'pause'
		const nextStatus: MeetingDetail['status'] = action === 'pause' ? 'paused' : 'live'
		const prevStatus: MeetingDetail['status'] = currentStatus === 'paused' ? 'paused' : 'live'
		const seq = ++optimisticSeqRef.current
		const existing = pendingMeetingOverridesRef.current.get(meetingId) ?? {}
		pendingMeetingOverridesRef.current.set(meetingId, {
			...existing,
			status: { value: nextStatus, seq },
		})
		setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { status: nextStatus }))
		try {
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/${action}`, {
				method: 'POST',
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const { meeting } = (await res.json()) as { meeting: MeetingDetail }
			const cur = pendingMeetingOverridesRef.current.get(meetingId)
			if (cur?.status?.seq === seq) {
				delete cur.status
				if (!cur.mode) pendingMeetingOverridesRef.current.delete(meetingId)
				setState((prev) => hydrateMeetingDetail(prev, meeting))
			}
			return meeting
		} catch (err) {
			const cur = pendingMeetingOverridesRef.current.get(meetingId)
			if (cur?.status?.seq === seq) {
				delete cur.status
				if (!cur.mode) pendingMeetingOverridesRef.current.delete(meetingId)
				setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { status: prevStatus }))
			}
			throw err
		}
	}, [])

	const resumeMeeting = useCallback(
		async (meetingId: string) => {
			setBusyAction(true)
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/resume`, {
					method: 'POST',
				})
				if (!res.ok) {
					const errBody = (await res.json().catch(() => ({}))) as {
						message?: string
						error?: string
					}
					throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
				}
				const { meeting } = (await res.json()) as { meeting: MeetingDetail }
				setState((prev) => hydrateMeetingDetail(prev, meeting, 'live'))
				commitHistory({ view: 'live', meetingId: meeting.id, tagId: null }, 'replace')
				return meeting
			} finally {
				setBusyAction(false)
			}
		},
		[commitHistory],
	)

	const endLiveMeeting = useCallback(
		async (meetingId: string) => {
			setBusyAction(true)
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/end?async=1`, {
					method: 'POST',
				})
				if (!res.ok) {
					const errBody = (await res.json().catch(() => ({}))) as {
						message?: string
						error?: string
					}
					throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
				}
				const { meeting } = (await res.json()) as { meeting: MeetingDetail }
				setState((prev) => hydrateMeetingDetail(prev, meeting, 'review'))
				commitHistory({ view: 'review', meetingId: meeting.id, tagId: null }, 'replace')
				return meeting
			} finally {
				setBusyAction(false)
			}
		},
		[commitHistory],
	)

	const discardLiveMeeting = useCallback(
		async (meetingId: string) => {
			setBusyAction(true)
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/discard`, {
					method: 'POST',
				})
				if (!res.ok) throw new Error(`HTTP ${res.status}`)
				const snap = stateRef.current
				setState((prev) => reduceLiveWsEvent(prev, { type: 'meeting_deleted', meetingId }))
				if (
					snap.activeMeetingId === meetingId &&
					(snap.activeView === 'live' || snap.activeView === 'review')
				) {
					commitHistory({ view: 'meetings', meetingId: null, tagId: snap.selectedTagId }, 'replace')
				}
			} finally {
				setBusyAction(false)
			}
		},
		[commitHistory],
	)

	const deleteMeeting = useCallback(
		async (meetingId: string) => {
			setBusyAction(true)
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}`, {
					method: 'DELETE',
				})
				if (!res.ok) throw new Error(`HTTP ${res.status}`)
				const snap = stateRef.current
				setState((prev) => reduceLiveWsEvent(prev, { type: 'meeting_deleted', meetingId }))
				if (
					snap.activeMeetingId === meetingId &&
					(snap.activeView === 'live' || snap.activeView === 'review')
				) {
					commitHistory({ view: 'meetings', meetingId: null, tagId: snap.selectedTagId }, 'replace')
				}
			} finally {
				setBusyAction(false)
			}
		},
		[commitHistory],
	)

	const renameMeeting = useCallback(async (meetingId: string, title: string) => {
		const clean = title.trim()
		if (!clean) throw new Error('标题不能为空')
		const prevSnap = stateRef.current
		const prevTitle =
			(prevSnap.activeDetail?.id === meetingId
				? prevSnap.activeDetail.title
				: prevSnap.meetings.find((m) => m.id === meetingId)?.title) ?? ''
		setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { title: clean }))
		try {
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ title: clean }),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const { meeting } = (await res.json()) as { meeting: MeetingDetail }
			setState((prev) => hydrateMeetingDetail(prev, meeting))
			return meeting
		} catch (err) {
			if (prevTitle) {
				setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { title: prevTitle }))
			}
			throw err
		}
	}, [])

	const updateMeetingMeta = useCallback(
		async (meetingId: string, patch: { seriesId?: string | null; tagIds?: string[] }) => {
			const prevSnap = stateRef.current
			const prevMeeting =
				prevSnap.activeDetail?.id === meetingId
					? prevSnap.activeDetail
					: prevSnap.meetings.find((m) => m.id === meetingId)
			const rollback = prevMeeting
				? {
						...(patch.seriesId !== undefined ? { seriesId: prevMeeting.seriesId ?? null } : {}),
						...(patch.tagIds !== undefined ? { tagIds: [...prevMeeting.tagIds] } : {}),
					}
				: null
			setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, patch))
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(patch),
				})
				if (!res.ok) throw new Error(`HTTP ${res.status}`)
				const { meeting } = (await res.json()) as { meeting: MeetingDetail }
				setState((prev) => hydrateMeetingDetail(prev, meeting))
				return meeting
			} catch (err) {
				if (rollback) {
					setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, rollback))
				}
				throw err
			}
		},
		[],
	)

	const createTag = useCallback(async (input: { name: string; color?: TagColor }) => {
		const res = await fetch('/api/tags', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { tag: WorkspaceTag; tags: WorkspaceTag[] }
		setState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags: data.tags }))
		return data.tag
	}, [])

	const deleteTag = useCallback(async (tagId: string) => {
		const prevTags = stateRef.current.tags
		setState((prev) =>
			reduceLiveWsEvent(prev, {
				type: 'tags_updated',
				tags: prev.tags.filter((t) => t.id !== tagId),
			}),
		)
		try {
			const res = await fetch(`/api/tags/${encodeURIComponent(tagId)}`, { method: 'DELETE' })
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { tags: WorkspaceTag[] }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags: data.tags }))
		} catch (err) {
			setState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags: prevTags }))
			throw err
		}
	}, [])

	const updateTag = useCallback(
		async (tagId: string, patch: { name?: string; color?: TagColor }) => {
			const res = await fetch(`/api/tags/${encodeURIComponent(tagId)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(patch),
			})
			if (!res.ok) {
				const err = (await res.json().catch(() => ({}))) as { error?: string }
				throw new Error(err.error ?? `HTTP ${res.status}`)
			}
			const data = (await res.json()) as { tag: WorkspaceTag; tags: WorkspaceTag[] }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags: data.tags }))
			return data.tag
		},
		[],
	)

	const reorderTags = useCallback(async (ids: string[]) => {
		const prevTags = stateRef.current.tags
		setState((prev) => applyOptimisticTagReorder(prev, ids))
		try {
			const res = await fetch('/api/tags/reorder', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ids }),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { tags: WorkspaceTag[] }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags: data.tags }))
		} catch (err) {
			setState((prev) => reduceLiveWsEvent(prev, { type: 'tags_updated', tags: prevTags }))
			throw err
		}
	}, [])

	const createSeries = useCallback(
		async (input: string | { name: string; color?: TagColor; description?: string }) => {
			const payload = typeof input === 'string' ? { name: input } : input
			const res = await fetch('/api/series', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { seriesItem: MeetingSeries; series: MeetingSeries[] }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'series_updated', series: data.series }))
			return data.seriesItem
		},
		[],
	)

	const updateSeries = useCallback(
		async (seriesId: string, patch: { name?: string; color?: TagColor; description?: string }) => {
			const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(patch),
			})
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					message?: string
					error?: string
				}
				throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
			}
			const data = (await res.json()) as { seriesItem: MeetingSeries; series: MeetingSeries[] }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'series_updated', series: data.series }))
			return data.seriesItem
		},
		[],
	)

	const deleteSeries = useCallback(async (seriesId: string) => {
		const prevSeries = stateRef.current.series
		setState((prev) =>
			reduceLiveWsEvent(prev, {
				type: 'series_updated',
				series: prev.series.filter((s) => s.id !== seriesId),
			}),
		)
		try {
			const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}`, {
				method: 'DELETE',
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { series: MeetingSeries[] }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'series_updated', series: data.series }))
		} catch (err) {
			setState((prev) => reduceLiveWsEvent(prev, { type: 'series_updated', series: prevSeries }))
			throw err
		}
	}, [])

	const upsertPerson = useCallback(async (input: UpsertPersonPayload) => {
		const res = await fetch('/api/people', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
		})
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as {
				message?: string
				error?: string
			}
			throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
		}
		const data = (await res.json()) as { person: PersonProfile; people: PersonProfile[] }
		setState((prev) => reduceLiveWsEvent(prev, { type: 'people_updated', people: data.people }))
		return data.person
	}, [])

	const updatePerson = useCallback(async (personId: string, patch: UpdatePersonPayload) => {
		const res = await fetch(`/api/people/${encodeURIComponent(personId)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(patch),
		})
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as {
				message?: string
				error?: string
			}
			throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
		}
		const data = (await res.json()) as { person: PersonProfile; people: PersonProfile[] }
		setState((prev) => reduceLiveWsEvent(prev, { type: 'people_updated', people: data.people }))
		return data.person
	}, [])

	const deletePerson = useCallback(async (personId: string) => {
		const prevPeople = stateRef.current.people
		setState((prev) =>
			reduceLiveWsEvent(prev, {
				type: 'people_updated',
				people: prev.people.filter((p) => p.id !== personId),
			}),
		)
		try {
			const res = await fetch(`/api/people/${encodeURIComponent(personId)}`, {
				method: 'DELETE',
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { people: PersonProfile[] }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'people_updated', people: data.people }))
		} catch (err) {
			setState((prev) => reduceLiveWsEvent(prev, { type: 'people_updated', people: prevPeople }))
			throw err
		}
	}, [])

	const mergePeople = useCallback(async (sourceId: string, targetId: string) => {
		const res = await fetch(`/api/people/${encodeURIComponent(sourceId)}/merge`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ targetId }),
		})
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as {
				message?: string
				error?: string
			}
			throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
		}
		const data = (await res.json()) as { person: PersonProfile; people: PersonProfile[] }
		setState((prev) => reduceLiveWsEvent(prev, { type: 'people_updated', people: data.people }))
		return data.person
	}, [])

	const linkPersonToMeeting = useCallback(async (meetingId: string, personId: string) => {
		const prevSnap = stateRef.current
		const person = prevSnap.people.find((p) => p.id === personId)
		const prevMeeting =
			prevSnap.activeDetail?.id === meetingId
				? prevSnap.activeDetail
				: prevSnap.meetings.find((m) => m.id === meetingId)
		const prevAttendees = prevMeeting?.attendees ? [...prevMeeting.attendees] : undefined
		if (person && prevMeeting && !prevMeeting.attendees?.some((a) => a.personId === personId)) {
			setState((prev) =>
				applyOptimisticMeetingPatch(prev, meetingId, {
					attendees: [
						...(prevAttendees ?? []),
						{
							personId: person.id,
							name: person.name,
							avatar: person.avatar,
							title: person.title,
							background: person.background,
							email: person.email,
						},
					],
				}),
			)
		}
		try {
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/attendees/link`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ personId }),
			})
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					message?: string
					error?: string
				}
				throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
			}
			const data = (await res.json()) as { meeting: MeetingDetail }
			setState((prev) => hydrateMeetingDetail(prev, data.meeting))
			return data.meeting
		} catch (err) {
			if (prevAttendees) {
				setState((prev) =>
					applyOptimisticMeetingPatch(prev, meetingId, { attendees: prevAttendees }),
				)
			}
			throw err
		}
	}, [])

	const updateMeetingTranslation = useCallback(
		async (meetingId: string, patch: Partial<TranslationSettings>) => {
			const prevSnap = stateRef.current
			const prevMeeting =
				prevSnap.activeDetail?.id === meetingId
					? prevSnap.activeDetail
					: prevSnap.meetings.find((m) => m.id === meetingId)
			const prevTranslation = prevMeeting ? { ...prevMeeting.translation } : null
			setState((prev) => applyOptimisticTranslationPatch(prev, meetingId, patch))
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/translation`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(patch),
				})
				if (!res.ok) throw new Error(`HTTP ${res.status}`)
				const { meeting } = (await res.json()) as { meeting: MeetingDetail }
				setState((prev) => hydrateMeetingDetail(prev, meeting))
			} catch (err) {
				if (prevTranslation) {
					setState((prev) => applyOptimisticTranslationPatch(prev, meetingId, prevTranslation))
				}
				throw err
			}
		},
		[],
	)

	const updateMeetingLiveTranslate = useCallback(
		async (meetingId: string, patch: UpdateMeetingLiveTranslateInput) => {
			const prevLt = stateRef.current.liveTranslateByMeeting[meetingId]
			setState((prev) => applyOptimisticLiveTranslatePatch(prev, meetingId, patch))
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/live-translate`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(patch),
				})
				if (!res.ok) {
					const errBody = (await res.json().catch(() => ({}))) as {
						error?: string
						message?: string
					}
					throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
				}
				const { state: ltState } = (await res.json()) as { state: MeetingLiveTranslateState }
				setState((prev) =>
					reduceLiveWsEvent(prev, {
						type: 'live_translate_status',
						meetingId,
						state: ltState,
					}),
				)
				return ltState
			} catch (err) {
				if (prevLt) {
					setState((prev) =>
						reduceLiveWsEvent(prev, {
							type: 'live_translate_status',
							meetingId,
							state: prevLt,
						}),
					)
				}
				throw err
			}
		},
		[],
	)

	const flushMeetingLiveTranslate = useCallback(async (meetingId: string) => {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/live-translate/flush`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const { state: ltState } = (await res.json()) as { state: MeetingLiveTranslateState }
		setState((prev) =>
			reduceLiveWsEvent(reduceLiveWsEvent(prev, { type: 'live_translate_flush', meetingId }), {
				type: 'live_translate_status',
				meetingId,
				state: ltState,
			}),
		)
		return ltState
	}, [])

	const updateMeetingMode = useCallback(async (meetingId: string, mode: RecordingMode) => {
		const prevSnap = stateRef.current
		const prevMode =
			(prevSnap.activeDetail?.id === meetingId
				? prevSnap.activeDetail.mode
				: prevSnap.meetings.find((m) => m.id === meetingId)?.mode) ?? 'dual'
		const seq = ++optimisticSeqRef.current
		const existing = pendingMeetingOverridesRef.current.get(meetingId) ?? {}
		pendingMeetingOverridesRef.current.set(meetingId, {
			...existing,
			mode: { value: mode, seq },
		})
		setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { mode }))
		try {
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/mode`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ mode }),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const { meeting } = (await res.json()) as { meeting: MeetingDetail }
			const cur = pendingMeetingOverridesRef.current.get(meetingId)
			if (cur?.mode?.seq === seq) {
				delete cur.mode
				if (!cur.status) pendingMeetingOverridesRef.current.delete(meetingId)
				setState((prev) => hydrateMeetingDetail(prev, meeting))
			}
			return meeting
		} catch (err) {
			const cur = pendingMeetingOverridesRef.current.get(meetingId)
			if (cur?.mode?.seq === seq) {
				delete cur.mode
				if (!cur.status) pendingMeetingOverridesRef.current.delete(meetingId)
				setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, { mode: prevMode }))
			}
			throw err
		}
	}, [])

	const keepAliveMeeting = useCallback(async (meetingId: string) => {
		setState((prev) =>
			reduceLiveWsEvent(reduceLiveWsEvent(prev, { type: 'idle_cleared', meetingId }), {
				type: 'auto_end_cleared',
				meetingId,
			}),
		)
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/keep-alive`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
	}, [])

	const overrideLiveSpeaker = useCallback(
		async (
			meetingId: string,
			input: {
				track: AudioTrack
				currentSpeaker?: string
				targetSpeaker: string
				applyToRecentRun?: boolean
				scope?: 'recent_run' | 'all_matching' | 'single_turn' | 'future_only'
				turnId?: string
				personId?: string
			},
		) => {
			const prevDetail =
				stateRef.current.activeDetail?.id === meetingId ? stateRef.current.activeDetail : null
			const prevInterim = stateRef.current.interimByTrack[input.track]
			setState((prev) => applyOptimisticSpeakerOverride(prev, meetingId, input))
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/speaker-override`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(input),
				})
				if (!res.ok) {
					const errBody = (await res.json().catch(() => ({}))) as { error?: string }
					throw new Error(errBody.error || `HTTP ${res.status}`)
				}
				const data = (await res.json()) as {
					meeting: MeetingDetail
					updatedCount: number
					targetSpeaker: string
					matchedPerson?: PersonProfile
				}
				setState((prev) => {
					const hydrated = hydrateMeetingDetail(prev, data.meeting)
					const currentInterim = hydrated.interimByTrack[input.track]
					if (!currentInterim) return hydrated
					return {
						...hydrated,
						interimByTrack: {
							...hydrated.interimByTrack,
							[input.track]: {
								...currentInterim,
								speaker: data.targetSpeaker,
							},
						},
					}
				})
				return data
			} catch (err) {
				setState((prev) => {
					let next = prevDetail ? hydrateMeetingDetail(prev, prevDetail) : prev
					if (prevInterim) {
						next = {
							...next,
							interimByTrack: {
								...next.interimByTrack,
								[input.track]: prevInterim,
							},
						}
					}
					return next
				})
				throw err
			}
		},
		[],
	)

	const createScheduledMeeting = useCallback(async (input: CreateScheduledMeetingInput) => {
		setBusyAction(true)
		try {
			const res = await fetch('/api/meetings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...(input.title.trim() ? { title: input.title.trim() } : {}),
					scene: input.scene,
					mode: input.mode,
					seriesId: input.seriesId || undefined,
					tagIds: input.tagIds,
					agenda: input.agenda,
					description: input.description,
					scheduledStartAt: input.scheduledStartAt || undefined,
					scheduledEndAt: input.scheduledEndAt || undefined,
					attendance: input.attendance,
					attendees: input.attendees && input.attendees.length > 0 ? input.attendees : undefined,
					...(input.translationEnabled !== undefined
						? { translation: { enabled: input.translationEnabled } }
						: {}),
				}),
			})
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					message?: string
					error?: string
				}
				throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
			}
			const { meeting } = (await res.json()) as { meeting: MeetingDetail }
			setState((prev) => hydrateMeetingDetail(prev, meeting))
			return meeting
		} finally {
			setBusyAction(false)
		}
	}, [])

	const updateMeetingDetails = useCallback(
		async (meetingId: string, patch: UpdateMeetingDetailsPatch) => {
			const prevSnap = stateRef.current
			const prevMeeting =
				prevSnap.activeDetail?.id === meetingId
					? prevSnap.activeDetail
					: prevSnap.meetings.find((m) => m.id === meetingId)
			const rollback = prevMeeting
				? {
						...(patch.title !== undefined ? { title: prevMeeting.title } : {}),
						...(patch.scene !== undefined ? { scene: prevMeeting.scene } : {}),
						...(patch.mode !== undefined ? { mode: prevMeeting.mode } : {}),
						...(patch.seriesId !== undefined ? { seriesId: prevMeeting.seriesId ?? null } : {}),
						...(patch.tagIds !== undefined ? { tagIds: [...prevMeeting.tagIds] } : {}),
						...(patch.agenda !== undefined ? { agenda: prevMeeting.agenda } : {}),
						...(patch.description !== undefined ? { description: prevMeeting.description } : {}),
						...(patch.scheduledStartAt !== undefined
							? { scheduledStartAt: prevMeeting.scheduledStartAt ?? null }
							: {}),
						...(patch.scheduledEndAt !== undefined
							? { scheduledEndAt: prevMeeting.scheduledEndAt ?? null }
							: {}),
						...(patch.attendance !== undefined ? { attendance: prevMeeting.attendance } : {}),
						...(patch.attendees !== undefined
							? { attendees: [...(prevMeeting.attendees ?? [])] }
							: {}),
					}
				: null
			setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, patch))
			try {
				const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(patch),
				})
				if (!res.ok) {
					const errBody = (await res.json().catch(() => ({}))) as {
						message?: string
						error?: string
					}
					throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
				}
				const { meeting } = (await res.json()) as { meeting: MeetingDetail }
				setState((prev) => hydrateMeetingDetail(prev, meeting))
				return meeting
			} catch (err) {
				if (rollback) {
					setState((prev) => applyOptimisticMeetingPatch(prev, meetingId, rollback))
				}
				throw err
			}
		},
		[],
	)

	const fetchMeetingContextMarkdown = useCallback(async (meetingId: string) => {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/markdown/context.md`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { content: string }
		return data.content
	}, [])

	const listMeetingDocuments = useCallback(
		async (meetingId: string, kind?: MeetingDocKind): Promise<MeetingDocSummary[]> => {
			const qs = kind ? `?kind=${encodeURIComponent(kind)}` : ''
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/documents${qs}`)
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { docs: MeetingDocSummary[] }
			return data.docs
		},
		[],
	)

	const getMeetingDocument = useCallback(
		async (meetingId: string, slug: string): Promise<MeetingDocRecord> => {
			const res = await fetch(
				`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
			)
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { doc: MeetingDocRecord }
			return data.doc
		},
		[],
	)

	const putMeetingDocument = useCallback(
		async (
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
		): Promise<{ created: boolean; changed: boolean; doc: MeetingDocRecord }> => {
			const res = await fetch(
				`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}`,
				{
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(payload),
				},
			)
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					message?: string
					error?: string
				}
				throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
			}
			return (await res.json()) as { created: boolean; changed: boolean; doc: MeetingDocRecord }
		},
		[],
	)

	const deleteMeetingDocument = useCallback(
		async (meetingId: string, slug: string, ifMatchRevision: number): Promise<void> => {
			const res = await fetch(
				`/api/meetings/${encodeURIComponent(meetingId)}/documents/${encodeURIComponent(slug)}?ifMatchRevision=${ifMatchRevision}`,
				{ method: 'DELETE' },
			)
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					message?: string
					error?: string
				}
				throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
			}
		},
		[],
	)

	const inspectMeetingAudio = useCallback(async (meetingId: string): Promise<MeetingAudioInfo> => {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/audio`)
		if (!res.ok) {
			const errBody = (await res.json().catch(() => ({}))) as { message?: string; error?: string }
			throw new SubstrateHttpError(
				res.status,
				errBody.error || `HTTP_${res.status}`,
				errBody.message || errBody.error || `HTTP ${res.status}`,
			)
		}
		return (await res.json()) as MeetingAudioInfo
	}, [])

	const computeMeetingTranscribe = useCallback(
		async (
			meetingId: string,
			input: { track: AudioTrack; engine: ComputeTranscribeEngine },
			signal?: AbortSignal,
		): Promise<ComputeTranscribeResult> => {
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/compute/transcribe`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(input),
				...(signal ? { signal } : {}),
			})
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					message?: string
					error?: string
					details?: unknown
				}
				throw new SubstrateHttpError(
					res.status,
					errBody.error || `HTTP_${res.status}`,
					errBody.message || errBody.error || `HTTP ${res.status}`,
					{ details: errBody.details },
				)
			}
			return (await res.json()) as ComputeTranscribeResult
		},
		[],
	)

	const computeFuseTranscript = useCallback(
		async (
			meetingId: string,
			input: {
				track: AudioTrack
				candidates: Array<{ engine: ComputeTranscribeEngine; phrases: ComputeTranscribePhrase[] }>
				baseTurns: TranscriptTurn[]
				locale: 'zh' | 'en'
			},
			signal?: AbortSignal,
		): Promise<{ turns: TranscriptTurn[]; fallbackUsed: boolean }> => {
			const res = await fetch(
				`/api/meetings/${encodeURIComponent(meetingId)}/compute/fuse-transcript`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(input),
					...(signal ? { signal } : {}),
				},
			)
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as { message?: string; error?: string }
				throw new SubstrateHttpError(
					res.status,
					errBody.error || `HTTP_${res.status}`,
					errBody.message || errBody.error || `HTTP ${res.status}`,
				)
			}
			return (await res.json()) as { turns: TranscriptTurn[]; fallbackUsed: boolean }
		},
		[],
	)

	const getMeetingTranscriptRevision = useCallback(
		async (meetingId: string): Promise<{ revision: number; turns: TranscriptTurn[] }> => {
			const res = await fetch(
				`/api/meetings/${encodeURIComponent(meetingId)}/transcript?limit=5000`,
			)
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			return (await res.json()) as { revision: number; turns: TranscriptTurn[] }
		},
		[],
	)

	const putMeetingTranscript = useCallback(
		async (
			meetingId: string,
			payload: {
				ifMatchRevision: number
				completeSnapshot: true
				turns: TranscriptTurn[]
			},
		): Promise<{ revision: number; turns: TranscriptTurn[] }> => {
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/transcript`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
			})
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					message?: string
					error?: string
					currentRevision?: number
				}
				throw new SubstrateHttpError(
					res.status,
					errBody.error || `HTTP_${res.status}`,
					errBody.message || errBody.error || `HTTP ${res.status}`,
					{
						...(typeof errBody.currentRevision === 'number'
							? { currentRevision: errBody.currentRevision }
							: {}),
					},
				)
			}
			const data = (await res.json()) as { revision: number; turns: TranscriptTurn[] }
			setState((prev) =>
				prev.activeDetail?.id === meetingId
					? {
							...prev,
							activeDetail: {
								...prev.activeDetail,
								turns: data.turns,
								transcriptRevision: data.revision,
							},
						}
					: prev,
			)
			return data
		},
		[],
	)

	const fetchActions = useCallback(
		async (options?: {
			status?: 'open' | 'done' | 'all'
			seriesId?: string
			owner?: string
			limit?: number
		}) => {
			const params = new URLSearchParams()
			if (options?.status) params.set('status', options.status)
			if (options?.seriesId) params.set('seriesId', options.seriesId)
			if (options?.owner?.trim()) params.set('owner', options.owner.trim())
			if (options?.limit) params.set('limit', String(options.limit))
			const qs = params.toString()
			const res = await fetch(`/api/actions${qs ? `?${qs}` : ''}`)
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { actions: AggregatedActionItem[]; total: number }
			if (
				(!options?.status || options.status === 'open') &&
				!options?.seriesId &&
				!options?.owner?.trim() &&
				!options?.limit
			) {
				setState((prev) => ({ ...prev, openActionsCount: data.total }))
			}
			return data.actions
		},
		[],
	)

	const setActionStatus = useCallback(
		async (meetingId: string, actionId: string, done: boolean) => {
			const prevDetail =
				stateRef.current.activeDetail?.id === meetingId ? stateRef.current.activeDetail : null
			const prevOpenCount = stateRef.current.openActionsCount
			setState((prev) => applyOptimisticActionStatus(prev, meetingId, actionId, done))
			try {
				const res = await fetch(
					`/api/meetings/${encodeURIComponent(meetingId)}/actions/${encodeURIComponent(actionId)}`,
					{
						method: 'PATCH',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ done }),
					},
				)
				if (!res.ok) {
					const errBody = (await res.json().catch(() => ({}))) as { error?: string }
					throw new Error(errBody.error || `HTTP ${res.status}`)
				}
				const data = (await res.json()) as { meeting?: MeetingDetail }
				if (data.meeting) {
					const updated = data.meeting
					setState((prev) =>
						prev.activeDetail?.id === updated.id ? hydrateMeetingDetail(prev, updated) : prev,
					)
				}
				void refreshOpenActionsCount()
			} catch (err) {
				setState((prev) => ({
					...(prevDetail ? hydrateMeetingDetail(prev, prevDetail) : prev),
					openActionsCount: prevOpenCount,
				}))
				throw err
			}
		},
		[refreshOpenActionsCount],
	)

	const toggleAction = useCallback(
		async (meetingId: string, actionId: string) => {
			const prevDetail =
				stateRef.current.activeDetail?.id === meetingId ? stateRef.current.activeDetail : null
			const prevOpenCount = stateRef.current.openActionsCount
			setState((prev) => applyOptimisticActionStatus(prev, meetingId, actionId))
			try {
				const res = await fetch(
					`/api/meetings/${encodeURIComponent(meetingId)}/actions/${encodeURIComponent(actionId)}/toggle`,
					{ method: 'POST' },
				)
				if (!res.ok) throw new Error(`HTTP ${res.status}`)
				const { meeting } = (await res.json()) as { meeting: MeetingDetail }
				setState((prev) => hydrateMeetingDetail(prev, meeting))
				void refreshOpenActionsCount()
			} catch (err) {
				setState((prev) => ({
					...(prevDetail ? hydrateMeetingDetail(prev, prevDetail) : prev),
					openActionsCount: prevOpenCount,
				}))
				throw err
			}
		},
		[refreshOpenActionsCount],
	)

	const submitAnnotation = useCallback(
		async (input: {
			meetingId: string
			scope: UserAnnotation['scope']
			targetId: string
			quote: string
			note: string
		}) => {
			const res = await fetch(`/api/meetings/${encodeURIComponent(input.meetingId)}/annotations`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					scope: input.scope,
					targetId: input.targetId,
					quote: input.quote,
					note: input.note,
				}),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const { annotation } = (await res.json()) as { annotation: UserAnnotation }
			setState((prev) =>
				reduceLiveWsEvent(prev, {
					type: 'annotation_updated',
					meetingId: input.meetingId,
					annotation,
				}),
			)
			return annotation
		},
		[],
	)

	const askCopilot = useCallback(async (meetingId: string, question: string) => {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/copilot`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ question }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { answer: string }
		return data.answer
	}, [])

	const runPlugin = useCallback(
		async (input: {
			pluginId: string
			commandId: string
			scope: PluginScope
			meetingIds: string[]
			inputs?: Record<string, unknown>
		}) => {
			const res = await fetch(`/api/plugins/${encodeURIComponent(input.pluginId)}/run`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					commandId: input.commandId,
					scope: input.scope,
					meetingIds: input.meetingIds,
					inputs: input.inputs,
				}),
			})
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as { error?: string }
				throw new Error(errBody.error ?? `HTTP ${res.status}`)
			}
			const { run } = (await res.json()) as { run: PluginRunRecord }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'plugin_run', run }))
			if (input.scope === 'meeting' && input.meetingIds[0]) {
				await fetchMeetingDetail(input.meetingIds[0])
			}
			return run
		},
		[fetchMeetingDetail],
	)

	const startWhiteboardRun = useCallback(
		async (meetingId: string) => {
			const res = await fetch('/api/plugins/meeting-whiteboard/run', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					commandId: 'generate-whiteboard',
					scope: 'meeting',
					meetingIds: [meetingId],
					async: true,
				}),
			})
			if (!res.ok) {
				const errBody = (await res.json().catch(() => ({}))) as {
					error?: string
					message?: string
				}
				throw new Error(errBody.message || errBody.error || `HTTP ${res.status}`)
			}
			const { run } = (await res.json()) as { run: PluginRunRecord }
			setState((prev) => reduceLiveWsEvent(prev, { type: 'plugin_run', run }))
			if (run.status === 'running') {
				void (async () => {
					for (let attempt = 0; attempt < 125; attempt++) {
						await new Promise((r) => setTimeout(r, 1200))
						const pollRes = await fetch(`/api/plugins/runs/${encodeURIComponent(run.runId)}`).catch(
							() => null,
						)
						if (!pollRes?.ok) break
						const polled = (await pollRes.json().catch(() => null)) as {
							run?: PluginRunRecord
						} | null
						if (!polled?.run) break
						const latest = polled.run
						setState((prev) => reduceLiveWsEvent(prev, { type: 'plugin_run', run: latest }))
						if (latest.status !== 'running') {
							void fetchMeetingDetail(meetingId)
							break
						}
					}
				})()
			}
			return run
		},
		[fetchMeetingDetail],
	)

	const cancelPluginRun = useCallback(async (runId: string) => {
		const res = await fetch(`/api/plugins/runs/${encodeURIComponent(runId)}/cancel`, {
			method: 'POST',
		})
		if (!res.ok) {
			throw new Error(`HTTP ${res.status}`)
		}
		const data = (await res.json()) as { run?: PluginRunRecord | null }
		const nextRun = data.run
		if (nextRun) {
			setState((prev) => reduceLiveWsEvent(prev, { type: 'plugin_run', run: nextRun }))
		}
	}, [])

	const saveSettings = useCallback(
		async (patch: {
			workspaceRootDir?: string
			theme?: 'light' | 'dark'
			locale?: UiLocale
			llm?: Partial<AppSettings['llm']>
			translationLlm?: Partial<AppSettings['translationLlm']>
			stt?: Partial<AppSettings['stt']>
			audioIntel?: Partial<AppSettings['audioIntel']>
			translation?: Partial<AppSettings['translation']>
			liveTranslate?: Partial<AppSettings['liveTranslate']>
			cloudSync?: Partial<AppSettings['cloudSync']>
			enabledPlugins?: string[]
		}) => {
			const res = await fetch('/api/settings', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(patch),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as {
				settings: PublicAppSettings
				audioIntel?: AudioIntelHealth
				cloudSync?: CloudSyncStatus
			}
			const pluginsRes = await fetch('/api/plugins')
			const pluginsData = pluginsRes.ok
				? ((await pluginsRes.json()) as {
						plugins: Array<PluginManifest & { enabled: boolean }>
						runs: PluginRunRecord[]
					})
				: null
			setState((prev) => ({
				...prev,
				settings: data.settings,
				audioIntelHealth: data.audioIntel ?? prev.audioIntelHealth,
				cloudSync: data.cloudSync ?? prev.cloudSync,
				plugins: pluginsData?.plugins ?? prev.plugins,
			}))
			return data.settings
		},
		[],
	)

	const testConnection = useCallback(
		async (
			target:
				'llm' | 'translationLlm' | 'stt' | 'kiwy' | 'audioIntel' | 'liveTranslate' | 'cloudSync',
		) => {
			const res = await fetch('/api/settings/test', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ target }),
			})
			const data = (await res.json()) as {
				ok: boolean
				latencyMs: number
				message: string
				health?: AudioIntelHealth
			}
			if (target === 'audioIntel' && data.health) {
				const health = data.health
				setState((prev) => ({ ...prev, audioIntelHealth: health }))
			}
			return data
		},
		[],
	)

	const saveGlossary = useCallback(async (terms: string[]) => {
		const res = await fetch('/api/glossary', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ terms }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { terms: string[] }
		setState((prev) => ({ ...prev, glossary: data.terms }))
		return data.terms
	}, [])

	const rebuildIndex = useCallback(async () => {
		const res = await fetch('/api/workspace/rebuild', { method: 'POST' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const out = (await res.json()) as { rebuiltMeetings: number }
		await bootstrap({ preserveView: true })
		return out
	}, [bootstrap])

	const searchMeetings = useCallback(async (query: string) => {
		const clean = query.trim()
		const qs = clean ? `?q=${encodeURIComponent(clean)}` : ''
		const res = await fetch(`/api/meetings${qs}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { meetings: MeetingSummary[] }
		return data.meetings
	}, [])

	const searchVault = useCallback(async (query: string, scope: SearchScope = 'all') => {
		const clean = query.trim()
		if (!clean) return [] as VaultSearchHit[]
		const qs = `?q=${encodeURIComponent(clean)}&scope=${encodeURIComponent(scope)}&limit=20`
		const res = await fetch(`/api/search${qs}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { hits: VaultSearchHit[] }
		return data.hits
	}, [])

	const revealArtifact = useCallback(async (relPath: string) => {
		const res = await fetch('/api/artifacts/reveal', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: relPath }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		return (await res.json()) as { ok: boolean; fullPath: string }
	}, [])

	const selectVaultAiThread = useCallback(
		async (threadId: string | null) => {
			if (!threadId) {
				setState((prev) => ({
					...prev,
					activeView: 'vault-ai',
					activeVaultAiThreadId: null,
					activeVaultAiThread: null,
				}))
				commitHistory({ view: 'vault-ai', meetingId: null, tagId: null }, 'push')
				return null
			}
			setState((prev) => ({
				...prev,
				activeView: 'vault-ai',
				activeVaultAiThreadId: threadId,
			}))
			commitHistory({ view: 'vault-ai', meetingId: null, tagId: null, threadId }, 'push')
			return fetchVaultAiThread(threadId)
		},
		[commitHistory, fetchVaultAiThread],
	)

	const createVaultAiThread = useCallback(
		async (input?: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		}) => {
			const res = await fetch('/api/vault-ai/threads', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(input ?? {}),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const { thread } = (await res.json()) as { thread: VaultAiThreadDetail }
			const { messages: _m, ...summary } = thread
			setState((prev) => ({
				...prev,
				activeView: 'vault-ai',
				activeVaultAiThreadId: thread.id,
				activeVaultAiThread: thread,
				vaultAiThreads: [summary, ...prev.vaultAiThreads.filter((t) => t.id !== thread.id)],
			}))
			commitHistory({ view: 'vault-ai', meetingId: null, tagId: null, threadId: thread.id }, 'push')
			return thread
		},
		[commitHistory],
	)

	const updateVaultAiThread = useCallback(
		async (
			threadId: string,
			patch: {
				title?: string
				pinned?: boolean
				mode?: VaultAiMode
				reasoningEffort?: ReasoningEffort
				scope?: Partial<VaultAiScope>
			},
		) => {
			const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(threadId)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(patch),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const { thread } = (await res.json()) as { thread: VaultAiThreadDetail }
			const { messages: _m, ...summary } = thread
			setState((prev) => ({
				...prev,
				vaultAiThreads: prev.vaultAiThreads.map((t) => (t.id === thread.id ? summary : t)),
				activeVaultAiThread:
					prev.activeVaultAiThreadId === thread.id ? thread : prev.activeVaultAiThread,
			}))
			return thread
		},
		[],
	)

	const deleteVaultAiThread = useCallback(
		async (threadId: string) => {
			const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(threadId)}`, {
				method: 'DELETE',
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			let nextActiveId: string | null = null
			setState((prev) => {
				const remaining = prev.vaultAiThreads.filter((t) => t.id !== threadId)
				const removedActive = prev.activeVaultAiThreadId === threadId
				nextActiveId = removedActive ? (remaining[0]?.id ?? null) : prev.activeVaultAiThreadId
				return {
					...prev,
					vaultAiThreads: remaining,
					activeVaultAiThreadId: nextActiveId,
					activeVaultAiThread: removedActive ? null : prev.activeVaultAiThread,
				}
			})
			if (stateRef.current.activeView === 'vault-ai') {
				commitHistory(
					nextActiveId
						? { view: 'vault-ai', meetingId: null, tagId: null, threadId: nextActiveId }
						: { view: 'vault-ai', meetingId: null, tagId: null },
					'replace',
				)
				if (nextActiveId) {
					void fetchVaultAiThread(nextActiveId).catch(() => {})
				}
			}
		},
		[commitHistory, fetchVaultAiThread],
	)

	const sendVaultAiMessage = useCallback(
		async (input: {
			threadId?: string | null
			question: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		}) => {
			const targetId = input.threadId || 'new'
			const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(targetId)}/messages`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					question: input.question,
					...(input.mode ? { mode: input.mode } : {}),
					...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
					...(input.scope ? { scope: input.scope } : {}),
				}),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as {
				thread: VaultAiThreadDetail
				userMessage: VaultAiMessage
				assistantMessage: VaultAiMessage
			}
			const { messages: _m, ...summary } = data.thread
			setState((prev) => ({
				...prev,
				activeVaultAiThreadId: data.thread.id,
				activeVaultAiThread: data.thread,
				vaultAiThreads: [summary, ...prev.vaultAiThreads.filter((t) => t.id !== data.thread.id)],
			}))
			if (stateRef.current.activeView === 'vault-ai') {
				commitHistory(
					{ view: 'vault-ai', meetingId: null, tagId: null, threadId: data.thread.id },
					targetId === 'new' ? 'push' : 'replace',
				)
			}
			return data
		},
		[commitHistory],
	)

	const regenerateVaultAiMessage = useCallback(
		async (
			threadId: string,
			options?: {
				messageId?: string
				mode?: VaultAiMode
				reasoningEffort?: ReasoningEffort
				scope?: Partial<VaultAiScope>
			},
		) => {
			const res = await fetch(`/api/vault-ai/threads/${encodeURIComponent(threadId)}/regenerate`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(options ?? {}),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as {
				thread: VaultAiThreadDetail
				assistantMessage: VaultAiMessage
			}
			const { messages: _m, ...summary } = data.thread
			setState((prev) => ({
				...prev,
				activeVaultAiThreadId: data.thread.id,
				activeVaultAiThread: data.thread,
				vaultAiThreads: [summary, ...prev.vaultAiThreads.filter((t) => t.id !== data.thread.id)],
			}))
			return data
		},
		[],
	)

	const regenerateNotes = useCallback(async (meetingId: string, focus?: string) => {
		setBusyAction(true)
		try {
			const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/regenerate-notes`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(focus ? { focus } : {}),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const { meeting } = (await res.json()) as { meeting: MeetingDetail }
			setState((prev) => hydrateMeetingDetail(prev, meeting))
			return meeting
		} finally {
			setBusyAction(false)
		}
	}, [])

	const startCloudSyncLogin = useCallback(
		(endpoint?: string, returnTo = '/?view=sync&sync=connected') => {
			const params = new URLSearchParams({
				origin: window.location.origin,
				returnTo,
			})
			if (endpoint?.trim()) {
				params.set('endpoint', endpoint.trim())
			}
			window.location.assign(`/api/sync/auth/start?${params.toString()}`)
		},
		[],
	)

	const fetchCloudSyncOverview = useCallback(async () => {
		const res = await fetch('/api/sync/overview')
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as CloudSyncOverviewPayload
		setState((prev) => reduceLiveWsEvent(prev, { type: 'sync_status', status: data.status }))
		return data
	}, [])

	const triggerCloudSyncNow = useCallback(async () => {
		const res = await fetch('/api/sync/now', { method: 'POST' })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { status: CloudSyncStatus }
		setState((prev) => reduceLiveWsEvent(prev, { type: 'sync_status', status: data.status }))
		return data.status
	}, [])

	const logoutCloudSync = useCallback(async (revokeRemote = true) => {
		const res = await fetch('/api/sync/logout', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ revokeRemote }),
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { status: CloudSyncStatus; settings: PublicAppSettings }
		setState((prev) => ({
			...prev,
			cloudSync: data.status,
			settings: data.settings,
		}))
		return data.status
	}, [])

	const listCloudSyncDevices = useCallback(async () => {
		const res = await fetch('/api/sync/devices')
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { devices: CloudSyncDevice[] }
		return data.devices
	}, [])

	const revokeCloudSyncDevice = useCallback(async (deviceId: string) => {
		const res = await fetch(`/api/sync/devices/${encodeURIComponent(deviceId)}/revoke`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as {
			status: CloudSyncStatus
			settings: PublicAppSettings
			devices: CloudSyncDevice[]
		}
		setState((prev) => ({
			...prev,
			cloudSync: data.status,
			settings: data.settings,
		}))
		return data.devices
	}, [])

	const fetchWorkspaceStats = useCallback(async (range: StatsRange, scene: MeetingScene | null) => {
		const params = new URLSearchParams({ range })
		if (scene) params.set('scene', scene)
		const res = await fetch(`/api/stats?${params.toString()}`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { stats: WorkspaceUsageStats }
		return data.stats
	}, [])

	const fetchMeetingUsage = useCallback(async (meetingId: string) => {
		const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/usage`)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { usage: MeetingUsageSummary }
		return data.usage
	}, [])

	return {
		state,
		loading,
		busyAction,
		error,
		setView,
		setSettingsTab,
		setSelectedTagId,
		selectMeeting,
		navigateToUrl,
		replaceRoute,
		goBack,
		createAndStartMeeting,
		createScheduledMeeting,
		pauseOrResumeLive,
		resumeMeeting,
		endLiveMeeting,
		discardLiveMeeting,
		deleteMeeting,
		renameMeeting,
		updateMeetingMeta,
		updateMeetingDetails,
		fetchMeetingContextMarkdown,
		listMeetingDocuments,
		getMeetingDocument,
		putMeetingDocument,
		deleteMeetingDocument,
		inspectMeetingAudio,
		computeMeetingTranscribe,
		computeFuseTranscript,
		getMeetingTranscriptRevision,
		putMeetingTranscript,
		fetchActions,
		setActionStatus,
		refreshOpenActionsCount,
		createTag,
		updateTag,
		reorderTags,
		deleteTag,
		createSeries,
		updateSeries,
		deleteSeries,
		upsertPerson,
		updatePerson,
		deletePerson,
		mergePeople,
		linkPersonToMeeting,
		updateMeetingTranslation,
		updateMeetingLiveTranslate,
		flushMeetingLiveTranslate,
		updateMeetingMode,
		keepAliveMeeting,
		overrideLiveSpeaker,
		toggleAction,
		submitAnnotation,
		askCopilot,
		selectVaultAiThread,
		createVaultAiThread,
		updateVaultAiThread,
		deleteVaultAiThread,
		sendVaultAiMessage,
		regenerateVaultAiMessage,
		regenerateNotes,
		runPlugin,
		startWhiteboardRun,
		cancelPluginRun,
		saveSettings,
		testConnection,
		saveGlossary,
		rebuildIndex,
		searchMeetings,
		searchVault,
		revealArtifact,
		startCloudSyncLogin,
		fetchCloudSyncOverview,
		triggerCloudSyncNow,
		logoutCloudSync,
		listCloudSyncDevices,
		revokeCloudSyncDevice,
		fetchWorkspaceStats,
		fetchMeetingUsage,
	}
}
