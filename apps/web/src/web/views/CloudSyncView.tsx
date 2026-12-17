import {
	Badge,
	Button,
	Field,
	Input,
	LayerCard,
	SegmentControl,
	Separator,
	Spinner,
	Switch,
	Text,
	toast,
} from '@nocoo/basalt'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { TagBadge } from '@nocoo/basalt/components/tag-badge'
import {
	AlertCircle,
	ArrowRight,
	CheckCircle2,
	Clock,
	Cloud,
	CloudOff,
	CloudUpload,
	FileAudio,
	HardDrive,
	Laptop,
	LogIn,
	LogOut,
	Radio,
	RefreshCw,
	ShieldCheck,
	Trash2,
} from '@nocoo/basalt/icons'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import type {
	AppSettings,
	CloudSyncAudioPolicy,
	CloudSyncDevice,
	CloudSyncOverviewPayload,
	CloudSyncStatus,
	MeetingScene,
	MeetingSyncStatus,
	PublicAppSettings,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	type AppViewTab,
	formatDurationClock,
	sceneAccentColor,
} from '../viewmodels/sessionState.ts'

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDateTime(iso: string | null | undefined, locale: 'zh' | 'en'): string {
	if (!iso) return '—'
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return '—'
	return d.toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', {
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
	})
}

function syncStatusMeta(
	status: MeetingSyncStatus,
	t: (zh: string, en: string) => string,
): { label: string; tone: 'success' | 'warning' | 'neutral' | 'danger' } {
	switch (status) {
		case 'synced':
			return { label: t('已同步', 'Synced'), tone: 'success' }
		case 'pending':
			return { label: t('待同步', 'Pending'), tone: 'warning' }
		case 'live':
			return { label: t('录制中', 'Live'), tone: 'danger' }
		default:
			return { label: t('未同步', 'Local only'), tone: 'neutral' }
	}
}

export function CloudSyncView({
	settings,
	cloudSyncStatus,
	onFetchOverview,
	onStartLogin,
	onTriggerSyncNow,
	onLogout,
	onRevokeDevice,
	onSaveSettings,
	onTestConnection,
	onSelectMeeting,
	notify,
}: {
	settings: PublicAppSettings | null
	cloudSyncStatus: CloudSyncStatus | null
	onFetchOverview: () => Promise<CloudSyncOverviewPayload>
	onStartLogin: (endpoint?: string, returnTo?: string) => void
	onTriggerSyncNow: () => Promise<CloudSyncStatus>
	onLogout: (revokeRemote?: boolean) => Promise<CloudSyncStatus>
	onRevokeDevice: (deviceId: string) => Promise<CloudSyncDevice[]>
	onSaveSettings: (patch: {
		cloudSync?: Partial<AppSettings['cloudSync']>
	}) => Promise<PublicAppSettings>
	onTestConnection: (
		target: 'cloudSync',
	) => Promise<{ ok: boolean; latencyMs: number; message: string }>
	onSelectMeeting: (id: string, switchView?: AppViewTab) => Promise<void>
	notify: (text: string) => void
}) {
	const { locale, t } = useI18n()
	const [overview, setOverview] = useState<CloudSyncOverviewPayload | null>(null)
	const [loading, setLoading] = useState(true)
	const [syncingNow, setSyncingNow] = useState(false)
	const [activeTab, setActiveTab] = useState<'local' | 'cloud' | 'devices'>('local')
	const [localFilter, setLocalFilter] = useState<'all' | 'synced' | 'unsynced'>('all')
	const [savingPolicy, setSavingPolicy] = useState(false)
	const [probing, setProbing] = useState(false)
	const [probeResult, setProbeResult] = useState<{
		ok: boolean
		latencyMs: number
		message: string
	} | null>(null)

	const [deviceNameDraft, setDeviceNameDraft] = useState(settings?.cloudSync.deviceName ?? '')
	const [endpointDraft, setEndpointDraft] = useState(
		settings?.cloudSync.endpoint ?? 'https://roso-sync.worker.hexly.ai',
	)

	useEffect(() => {
		if (!settings) return
		setDeviceNameDraft(settings.cloudSync.deviceName)
		setEndpointDraft(settings.cloudSync.endpoint)
	}, [settings])

	const refresh = useCallback(async () => {
		setLoading(true)
		try {
			const data = await onFetchOverview()
			setOverview(data)
		} catch (err) {
			toast.danger(
				err instanceof Error
					? err.message
					: t('获取云端同步详情失败', 'Failed to load sync status'),
			)
		} finally {
			setLoading(false)
		}
	}, [onFetchOverview, t])

	useEffect(() => {
		void refresh()
	}, [
		refresh,
		cloudSyncStatus?.lastSyncAt,
		cloudSyncStatus?.connected,
		cloudSyncStatus?.lastCursor,
	])

	const status = overview?.status ?? cloudSyncStatus
	const local = overview?.local ?? null
	const remote = overview?.remote ?? null
	const connected = Boolean(status?.connected)
	const currentDeviceName = status?.deviceName || settings?.cloudSync.deviceName || ''

	const localMeetingIds = useMemo(
		() => new Set((local?.meetings ?? []).map((m) => m.id)),
		[local?.meetings],
	)

	const filteredLocalMeetings = useMemo(() => {
		const list = local?.meetings ?? []
		if (localFilter === 'synced') return list.filter((m) => m.syncStatus === 'synced')
		if (localFilter === 'unsynced') return list.filter((m) => m.syncStatus !== 'synced')
		return list
	}, [local?.meetings, localFilter])

	const activeDevicesCount = useMemo(
		() => (remote?.devices ?? []).filter((d) => !d.revokedAt).length,
		[remote?.devices],
	)

	const unsyncedCount = (local?.counts.pendingMeetings ?? 0) + (local?.counts.localMeetings ?? 0)

	const phaseBadge = useMemo(() => {
		if (!connected) {
			return { label: t('未登录（纯本地）', 'Signed out (Local only)'), tone: 'neutral' as const }
		}
		switch (status?.phase) {
			case 'syncing':
				return { label: t('同步中…', 'Syncing…'), tone: 'info' as const }
			case 'offline':
				return { label: t('离线待同步', 'Offline'), tone: 'warning' as const }
			case 'error':
				return { label: t('同步异常', 'Sync Error'), tone: 'danger' as const }
			default:
				return status?.enabled
					? { label: t('自动同步已开启', 'Auto-sync active'), tone: 'success' as const }
					: { label: t('已暂停自动同步', 'Auto-sync paused'), tone: 'neutral' as const }
		}
	}, [connected, status?.phase, status?.enabled, t])

	const handleSyncNow = async () => {
		setSyncingNow(true)
		try {
			const next = await onTriggerSyncNow()
			if (next.lastError) {
				toast.danger(next.lastError)
			} else {
				notify(t('云端同步已完成', 'Cloud sync completed'))
			}
			await refresh()
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('同步失败', 'Sync failed'))
		} finally {
			setSyncingNow(false)
		}
	}

	const handleSavePolicy = async (patch: Partial<AppSettings['cloudSync']>) => {
		setSavingPolicy(true)
		try {
			await onSaveSettings({ cloudSync: patch })
			notify(t('云端同步策略已更新', 'Sync policy updated'))
			await refresh()
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('保存策略失败', 'Failed to save policy'))
		} finally {
			setSavingPolicy(false)
		}
	}

	const handleProbe = async () => {
		setProbing(true)
		try {
			const cleanEndpoint = endpointDraft.trim()
			if (cleanEndpoint && cleanEndpoint !== (settings?.cloudSync.endpoint ?? '')) {
				await onSaveSettings({ cloudSync: { endpoint: cleanEndpoint } })
			}
			const res = await onTestConnection('cloudSync')
			setProbeResult(res)
		} finally {
			setProbing(false)
		}
	}

	const headerDescription = connected
		? t(
				`${status?.userEmail ?? ''} · 本机 ${currentDeviceName} · 游标 #${status?.lastCursor ?? 0}${status?.lastSyncAt ? ` · 最近同步 ${formatDateTime(status.lastSyncAt, locale)}` : ''}`,
				`${status?.userEmail ?? ''} · This Mac: ${currentDeviceName} · Cursor #${status?.lastCursor ?? 0}${status?.lastSyncAt ? ` · Last synced ${formatDateTime(status.lastSyncAt, locale)}` : ''}`,
			)
		: t(
				'可选功能 · 通过 Cloudflare Access 登录后自动在多台 Mac 之间同步会议、标签与音频',
				'Optional · Sign in via Cloudflare Access to sync meetings, tags, and audio across Macs',
			)

	return (
		<div className="roso-view-split" data-testid="cloud-sync-view">
			<PageHeader
				title={t('云端同步', 'Cloud Sync')}
				description={
					<span className="block truncate" title={headerDescription}>
						{headerDescription}
					</span>
				}
				actions={
					<div className="flex flex-wrap items-center gap-basalt-space-md">
						<Badge tone={phaseBadge.tone} dot={status?.phase === 'syncing'}>
							{phaseBadge.label}
						</Badge>
						<Button
							variant="outline"
							icon={<RefreshCw className={loading ? 'animate-spin' : undefined} />}
							disabled={loading}
							className="shrink-0 whitespace-nowrap"
							onClick={() => void refresh()}
						>
							{t('刷新', 'Refresh')}
						</Button>
						{connected ? (
							<>
								<Button
									icon={<CloudUpload />}
									loading={syncingNow}
									data-testid="sync-page-now-btn"
									className="shrink-0 whitespace-nowrap"
									onClick={() => void handleSyncNow()}
								>
									{t('立即同步', 'Sync Now')}
								</Button>
								<Button
									variant="outline"
									icon={<LogOut />}
									data-testid="sync-page-logout-btn"
									className="shrink-0 whitespace-nowrap"
									onClick={() => {
										void onLogout(true).then(() => {
											notify(
												t(
													'已退出云端同步，本机数据完整保留',
													'Signed out of Cloud Sync; local vault preserved',
												),
											)
											void refresh()
										})
									}}
								>
									{t('退出登录', 'Sign Out')}
								</Button>
							</>
						) : (
							<Button
								icon={<LogIn />}
								data-testid="sync-page-login-btn"
								className="shrink-0 whitespace-nowrap"
								onClick={() => onStartLogin(endpointDraft, '/?view=sync&sync=connected')}
							>
								{t('一键登录 Cloudflare 同步', 'Sign in with Cloudflare')}
							</Button>
						)}
					</div>
				}
			/>

			<div className="roso-kpi-strip flex-none" data-testid="sync-kpi-strip">
				<div className="roso-kpi-tile is-teal">
					<span className="roso-kpi-icon" aria-hidden="true">
						<CheckCircle2 />
					</span>
					<div className="min-w-0 flex-1 space-y-basalt-space-xs">
						<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
							{t('已同步会议', 'Synced Meetings')}
						</div>
						<div className="flex items-baseline gap-basalt-space-md">
							<span className="font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
								{local ? `${local.counts.syncedMeetings} / ${local.counts.totalMeetings}` : '—'}
							</span>
							{remote ? (
								<span className="truncate text-basalt-xs text-basalt-muted-foreground">
									{t(`云端 ${remote.counts.meetings} 场`, `${remote.counts.meetings} in cloud`)}
								</span>
							) : null}
						</div>
					</div>
				</div>

				<div className="roso-kpi-tile is-amber">
					<span className="roso-kpi-icon" aria-hidden="true">
						<Clock />
					</span>
					<div className="min-w-0 flex-1 space-y-basalt-space-xs">
						<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
							{t('未同步 / 待推送', 'Unsynced / Pending')}
						</div>
						<div className="flex items-baseline gap-basalt-space-md">
							<span className="font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
								{local ? unsyncedCount : '—'}
							</span>
							{local ? (
								<span className="truncate text-basalt-xs text-basalt-muted-foreground">
									{t(
										`${local.counts.pendingMeetings} 待推 · ${local.counts.localMeetings} 仅本地`,
										`${local.counts.pendingMeetings} pending · ${local.counts.localMeetings} local`,
									)}
								</span>
							) : null}
						</div>
					</div>
				</div>

				<div className="roso-kpi-tile is-indigo">
					<span className="roso-kpi-icon" aria-hidden="true">
						<HardDrive />
					</span>
					<div className="min-w-0 flex-1 space-y-basalt-space-xs">
						<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
							{remote
								? t('云端音频与产物 (R2)', 'Cloud Audio & Files (R2)')
								: t('本机已索引音频/产物', 'Indexed Blobs')}
						</div>
						<div className="flex items-baseline gap-basalt-space-md">
							<span className="truncate font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
								{formatBytes(
									remote ? remote.counts.totalBlobBytes : (local?.counts.totalBlobBytes ?? 0),
								)}
							</span>
							<span className="truncate text-basalt-xs text-basalt-muted-foreground">
								{remote
									? t(`${remote.counts.blobs} 个对象`, `${remote.counts.blobs} objects`)
									: t(
											`${local?.counts.audioBlobs ?? 0} 音频 · ${local?.counts.artifactBlobs ?? 0} 产物`,
											`${local?.counts.audioBlobs ?? 0} audio · ${local?.counts.artifactBlobs ?? 0} files`,
										)}
							</span>
						</div>
					</div>
				</div>

				<div className="roso-kpi-tile is-rose">
					<span className="roso-kpi-icon" aria-hidden="true">
						<Laptop />
					</span>
					<div className="min-w-0 flex-1 space-y-basalt-space-xs">
						<div className="text-basalt-sm font-medium text-basalt-muted-foreground">
							{t('已连接设备', 'Connected Devices')}
						</div>
						<div className="flex items-baseline gap-basalt-space-md">
							<span className="truncate font-basalt-mono text-basalt-lg font-semibold tabular-nums text-basalt-foreground">
								{connected && remote ? activeDevicesCount : t('未登录', 'Offline')}
							</span>
							<span className="truncate text-basalt-xs text-basalt-muted-foreground">
								{connected && remote
									? t(`本机：${currentDeviceName}`, `This Mac: ${currentDeviceName}`)
									: currentDeviceName || t('仅本机', 'Local only')}
							</span>
						</div>
					</div>
				</div>
			</div>

			{status?.lastError || overview?.remoteError ? (
				<LayerCard className="flex-none">
					<LayerCard.Body className="flex items-center justify-between gap-basalt-space-md py-basalt-space-sm">
						<div className="flex items-center gap-basalt-space-sm">
							<AlertCircle className="size-basalt-icon-lg shrink-0 text-basalt-danger" />
							<Text size="sm" className="text-basalt-danger">
								{status?.lastError || overview?.remoteError}
							</Text>
						</div>
						<Button size="sm" variant="outline" onClick={() => void refresh()}>
							{t('重试', 'Retry')}
						</Button>
					</LayerCard.Body>
				</LayerCard>
			) : null}

			<div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
				<SegmentControl
					aria-label={t('云端同步视图切换', 'Cloud sync view tabs')}
					value={activeTab}
					onValueChange={(v) => setActiveTab(v as 'local' | 'cloud' | 'devices')}
					options={[
						{
							value: 'local',
							label: t(
								`本机同步明细 (${local?.counts.totalMeetings ?? 0})`,
								`Local Inventory (${local?.counts.totalMeetings ?? 0})`,
							),
						},
						{
							value: 'cloud',
							label: t(
								`云端已存内容 (${remote?.counts.meetings ?? 0})`,
								`Cloud Stored (${remote?.counts.meetings ?? 0})`,
							),
						},
						{
							value: 'devices',
							label: t(
								`设备与策略 (${remote ? activeDevicesCount : 1})`,
								`Devices & Policy (${remote ? activeDevicesCount : 1})`,
							),
						},
					]}
				/>

				<div className="flex items-center gap-basalt-space-md text-basalt-xs text-basalt-muted-foreground">
					<ShieldCheck className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
					<span>
						{t(
							'删除会议或标签将同步永久清理云端与 R2 音频（不可仅本地删除）',
							'Deleting meetings or tags always purges cloud & R2 copies (mandatory)',
						)}
					</span>
				</div>
			</div>

			{activeTab === 'local' ? (
				<LayerCard className="roso-split-pane md:flex-1">
					<LayerCard.Header className="flex-wrap gap-basalt-space-sm">
						<div className="min-w-0 space-y-basalt-space-xs">
							<LayerCard.Title>
								{t('本机会议同步状态', 'Local Meeting Sync Status')}
							</LayerCard.Title>
							<LayerCard.Description>
								{local
									? t(
											`共享标签 ${local.counts.tags} 个 · 系列 ${local.counts.series} 个 · 词库 ${local.counts.glossaryTerms} 词 · 知识库 AI 对话 ${local.counts.vaultAiThreads} 组`,
											`${local.counts.tags} tags · ${local.counts.series} series · ${local.counts.glossaryTerms} glossary terms · ${local.counts.vaultAiThreads} Vault AI chats`,
										)
									: t('正在加载本机同步明细…', 'Loading local sync inventory…')}
							</LayerCard.Description>
						</div>
						<SegmentControl
							aria-label={t('按同步状态筛选', 'Filter by sync status')}
							className="shrink-0"
							value={localFilter}
							onValueChange={(v) => setLocalFilter(v as 'all' | 'synced' | 'unsynced')}
							options={[
								{ value: 'all', label: t('全部', 'All') },
								{
									value: 'synced',
									label: t(
										`已同步 (${local?.counts.syncedMeetings ?? 0})`,
										`Synced (${local?.counts.syncedMeetings ?? 0})`,
									),
								},
								{
									value: 'unsynced',
									label: t(
										`未同步 (${unsyncedCount + (local?.counts.liveMeetings ?? 0)})`,
										`Unsynced (${unsyncedCount + (local?.counts.liveMeetings ?? 0)})`,
									),
								},
							]}
						/>
					</LayerCard.Header>
					<LayerCard.Body className="roso-split-scroll">
						{loading && !local ? (
							<div className="flex min-h-48 items-center justify-center">
								<Spinner />
							</div>
						) : filteredLocalMeetings.length === 0 ? (
							<div className="flex min-h-56 items-center justify-center">
								<Empty
									icon={<Cloud />}
									title={
										localFilter === 'all'
											? t('本机还没有会议记录', 'No local meetings yet')
											: localFilter === 'synced'
												? t('暂无已同步会议', 'No synced meetings yet')
												: t('全部会议均已同步', 'All meetings are synced')
									}
									description={
										localFilter === 'synced' && !connected
											? t(
													'登录后将自动把已完成的会议与录音上传到 Cloudflare 云端。',
													'Sign in to Cloudflare to automatically sync completed meetings and audio.',
												)
											: t(
													'新建并完成录制后，会议会在此显示同步状态与来源设备。',
													'Completed meetings appear here with their sync state and recording machine.',
												)
									}
								/>
							</div>
						) : (
							<ul className="divide-y divide-basalt-border">
								{filteredLocalMeetings.map((m) => {
									const badge = syncStatusMeta(m.syncStatus, t)
									const targetView: AppViewTab =
										m.status === 'live' || m.status === 'paused' ? 'live' : 'review'
									return (
										<li
											key={m.id}
											data-testid="sync-local-meeting-row"
											data-sync-status={m.syncStatus}
											className="flex flex-wrap items-center justify-between gap-basalt-space-md py-basalt-space-md first:pt-0 last:pb-0"
										>
											<div className="min-w-0 flex-1 space-y-basalt-space-sm">
												<div className="flex flex-wrap items-center gap-basalt-space-md">
													<Text size="md" bold className="truncate">
														{m.title}
													</Text>
													<Badge tone={badge.tone} dot={m.syncStatus === 'live'}>
														{badge.label}
														{m.cloudVersion > 0 ? ` v${m.cloudVersion}` : ''}
													</Badge>
													<TagBadge
														name={getSceneLabel(m.scene as MeetingScene, locale)}
														color={sceneAccentColor(m.scene as MeetingScene)}
														size="sm"
													/>
												</div>
												<div className="flex flex-wrap items-center gap-x-basalt-space-lg gap-y-1 text-basalt-xs text-basalt-muted-foreground">
													<span className="inline-flex items-center gap-basalt-space-md">
														<Laptop className="size-basalt-icon-sm shrink-0" />
														{t('录制机器：', 'Recorded on: ')}
														<span className="text-basalt-foreground">
															{m.sourceDeviceName || currentDeviceName || t('本机', 'This Mac')}
														</span>
													</span>
													<span className="font-basalt-mono tabular-nums">
														{formatDurationClock(m.durationSec)}
													</span>
													<span className="inline-flex items-center gap-basalt-space-md">
														<FileAudio className="size-basalt-icon-sm shrink-0" />
														{m.blobCount > 0
															? t(
																	`音频 ${m.audioUploadedCount} 轨 · 产物 ${m.artifactUploadedCount} 个 (${formatBytes(m.blobBytes)})`,
																	`${m.audioUploadedCount} audio · ${m.artifactUploadedCount} files (${formatBytes(m.blobBytes)})`,
																)
															: t('无已上传音频/产物', 'No uploaded audio/files')}
													</span>
													<span className="tabular-nums">
														{m.syncedAt
															? t(
																	`同步于 ${formatDateTime(m.syncedAt, locale)}`,
																	`Synced ${formatDateTime(m.syncedAt, locale)}`,
																)
															: t(
																	`更新于 ${formatDateTime(m.updatedAt, locale)}`,
																	`Updated ${formatDateTime(m.updatedAt, locale)}`,
																)}
													</span>
												</div>
											</div>
											<Button
												size="sm"
												variant="outline"
												icon={<ArrowRight />}
												className="shrink-0 whitespace-nowrap"
												onClick={() => void onSelectMeeting(m.id, targetView)}
											>
												{targetView === 'live' ? t('进入现场', 'Open Live') : t('查看复盘', 'Open')}
											</Button>
										</li>
									)
								})}
							</ul>
						)}
					</LayerCard.Body>
				</LayerCard>
			) : null}

			{activeTab === 'cloud' ? (
				<LayerCard className="roso-split-pane md:flex-1">
					<LayerCard.Header>
						<div className="min-w-0 space-y-basalt-space-xs">
							<LayerCard.Title>
								{t('Cloudflare 云端已存内容', 'Stored in Cloudflare Cloud')}
							</LayerCard.Title>
							<LayerCard.Description>
								{remote
									? t(
											`D1 账本：${remote.counts.meetings} 场会议 · ${remote.counts.tags} 标签 · ${remote.counts.series} 系列 · ${remote.counts.glossaryTerms} 热词 · ${remote.counts.vaultAiThreads ?? 0} 组 AI 对话 · R2 ${remote.counts.blobs} 对象 (${formatBytes(remote.counts.totalBlobBytes)})`,
											`D1 ledger: ${remote.counts.meetings} meetings · ${remote.counts.tags} tags · ${remote.counts.series} series · ${remote.counts.glossaryTerms} terms · ${remote.counts.vaultAiThreads ?? 0} AI chats · R2 ${remote.counts.blobs} objects (${formatBytes(remote.counts.totalBlobBytes)})`,
										)
									: t(
											'登录 Cloudflare Access 后可实时查看 D1 与 R2 中的全部已同步会议及录音来源设备。',
											'Sign in via Cloudflare Access to inspect all meetings and source machines stored in D1 & R2.',
										)}
							</LayerCard.Description>
						</div>
					</LayerCard.Header>
					<LayerCard.Body className="roso-split-scroll">
						{!connected ? (
							<div className="flex min-h-60 items-center justify-center">
								<Empty
									icon={<CloudOff />}
									title={t('尚未登录云端同步', 'Not signed in to Cloud Sync')}
									description={t(
										'云端同步为可选功能。登录后可在此查看所有云端会议、录音来源机器与 R2 存储占用。',
										'Cloud sync is optional. Sign in to view cloud meetings, recording source machines, and R2 storage.',
									)}
									action={
										<Button
											icon={<LogIn />}
											onClick={() => onStartLogin(endpointDraft, '/?view=sync&sync=connected')}
										>
											{t('一键登录 Cloudflare 同步', 'Sign in with Cloudflare')}
										</Button>
									}
								/>
							</div>
						) : loading && !remote ? (
							<div className="flex min-h-48 items-center justify-center">
								<Spinner />
							</div>
						) : !remote || remote.meetings.length === 0 ? (
							<div className="flex min-h-56 items-center justify-center">
								<Empty
									icon={<Radio />}
									title={t('云端暂无已同步会议', 'No meetings in cloud yet')}
									description={t(
										'点击右上角「立即同步」将本机已完成的会议上传至 Cloudflare D1 与 R2。',
										'Click "Sync Now" above to upload completed meetings to Cloudflare D1 & R2.',
									)}
								/>
							</div>
						) : (
							<ul className="divide-y divide-basalt-border">
								{remote.meetings.map((m) => {
									const presentLocally = localMeetingIds.has(m.id)
									return (
										<li
											key={m.id}
											data-testid="sync-remote-meeting-row"
											className="flex flex-wrap items-center justify-between gap-basalt-space-md py-basalt-space-md first:pt-0 last:pb-0"
										>
											<div className="min-w-0 flex-1 space-y-basalt-space-sm">
												<div className="flex flex-wrap items-center gap-basalt-space-md">
													<Text size="md" bold className="truncate">
														{m.title}
													</Text>
													<Badge tone="success">{`v${m.version}`}</Badge>
													<Badge tone={presentLocally ? 'info' : 'warning'}>
														{presentLocally
															? t('本机已同步', 'On this Mac')
															: t('仅在云端（待拉取）', 'Cloud only')}
													</Badge>
												</div>
												<div className="flex flex-wrap items-center gap-x-basalt-space-lg gap-y-1 text-basalt-xs text-basalt-muted-foreground">
													<span className="inline-flex items-center gap-basalt-space-md">
														<Laptop className="size-basalt-icon-sm shrink-0 text-basalt-link" />
														{t('录音来源机器：', 'Recorded on: ')}
														<span className="font-medium text-basalt-foreground">
															{m.sourceDeviceName ||
																m.sourceDeviceId ||
																t('未知设备', 'Unknown Mac')}
														</span>
													</span>
													<span className="font-basalt-mono tabular-nums">
														{formatDurationClock(m.durationSec)}
													</span>
													<span className="inline-flex items-center gap-basalt-space-md">
														<FileAudio className="size-basalt-icon-sm shrink-0" />
														{t(
															`音频 ${m.audioCount} · 产物 ${m.artifactCount} (${formatBytes(m.blobBytes)})`,
															`${m.audioCount} audio · ${m.artifactCount} files (${formatBytes(m.blobBytes)})`,
														)}
													</span>
													<span className="tabular-nums">
														{t(
															`云端更新 ${formatDateTime(m.updatedAt, locale)}`,
															`Updated ${formatDateTime(m.updatedAt, locale)}`,
														)}
													</span>
												</div>
											</div>
											{presentLocally ? (
												<Button
													size="sm"
													variant="outline"
													icon={<ArrowRight />}
													className="shrink-0 whitespace-nowrap"
													onClick={() => void onSelectMeeting(m.id, 'review')}
												>
													{t('查看复盘', 'Open')}
												</Button>
											) : (
												<Button
													size="sm"
													variant="outline"
													icon={<RefreshCw />}
													loading={syncingNow}
													className="shrink-0 whitespace-nowrap"
													onClick={() => void handleSyncNow()}
												>
													{t('拉取到本机', 'Pull Now')}
												</Button>
											)}
										</li>
									)
								})}
							</ul>
						)}
					</LayerCard.Body>
				</LayerCard>
			) : null}

			{activeTab === 'devices' ? (
				<div className="roso-split-grid" data-split="equal">
					<LayerCard className="roso-split-pane">
						<LayerCard.Header>
							<div className="min-w-0 space-y-basalt-space-xs">
								<LayerCard.Title>{t('已连接设备', 'Connected Devices')}</LayerCard.Title>
								<LayerCard.Description>
									{t(
										'每台 Mac 独立签发刷新凭据，录音和会议会自动标记来源设备，支持单机随时吊销。',
										'Each Mac holds its own refresh token and stamps source device metadata on every meeting.',
									)}
								</LayerCard.Description>
							</div>
						</LayerCard.Header>
						<LayerCard.Body className="roso-split-scroll">
							{!connected ? (
								<Empty
									icon={<Laptop />}
									title={currentDeviceName || t('当前 Mac（未登录）', 'This Mac (Signed out)')}
									description={t(
										'登录后即可在此查看和管理所有同步设备。',
										'Sign in to view and manage all synced devices.',
									)}
								/>
							) : (remote?.devices ?? []).length === 0 ? (
								<Empty
									icon={<Laptop />}
									title={t('暂无已连接设备', 'No devices registered')}
									description={t('刷新后将列出当前账号下的同步设备。', 'Refresh to load devices.')}
								/>
							) : (
								<ul className="divide-y divide-basalt-border">
									{(remote?.devices ?? []).map((dev) => (
										<li
											key={dev.id}
											className="flex flex-wrap items-center justify-between gap-basalt-space-sm py-basalt-space-md first:pt-0 last:pb-0"
										>
											<div className="min-w-0 flex-1 space-y-basalt-space-xs">
												<div className="flex flex-wrap items-center gap-basalt-space-md">
													<Laptop className="size-basalt-icon-sm shrink-0 text-basalt-muted-foreground" />
													<Text size="sm" bold className="truncate">
														{dev.name}
													</Text>
													{dev.current ? (
														<Badge tone="info">{t('当前设备', 'This Mac')}</Badge>
													) : null}
													{dev.revokedAt ? (
														<Badge tone="danger">{t('已吊销', 'Revoked')}</Badge>
													) : (
														<Badge tone="success">{t('已授权', 'Active')}</Badge>
													)}
												</div>
												<Text size="xs" tone="muted" className="tabular-nums">
													{`${dev.platform} · ${t('最近活跃', 'Last seen')} ${formatDateTime(dev.lastSeenAt, locale)}`}
												</Text>
											</div>
											{!dev.revokedAt ? (
												<Button
													size="sm"
													variant="outline"
													icon={<Trash2 />}
													className="shrink-0 whitespace-nowrap"
													onClick={() => {
														void onRevokeDevice(dev.id).then(() => {
															notify(t(`已吊销设备「${dev.name}」`, `Revoked "${dev.name}"`))
															void refresh()
														})
													}}
												>
													{t('吊销', 'Revoke')}
												</Button>
											) : null}
										</li>
									))}
								</ul>
							)}
						</LayerCard.Body>
					</LayerCard>

					<LayerCard className="roso-split-pane">
						<LayerCard.Header>
							<div className="min-w-0 space-y-basalt-space-xs">
								<LayerCard.Title>
									{t('同步策略与设备标识', 'Sync Policy & Device Identity')}
								</LayerCard.Title>
								<LayerCard.Description>
									{t(
										'控制后台自动同步、音频压缩上传策略及本机在云端显示的机器名称。',
										'Configure background sync, audio upload policy, and this Mac name shown in cloud.',
									)}
								</LayerCard.Description>
							</div>
						</LayerCard.Header>
						<LayerCard.Body className="space-y-basalt-layout">
							<SectionRule title={t('本机标识与同步开关', 'Device & Background Sync')}>
								<div className="space-y-basalt-space-md">
									{connected ? (
										<div className="flex items-center justify-between gap-basalt-space-md">
											<div className="space-y-0.5">
												<Text size="sm" bold>
													{t('后台自动同步', 'Automatic Background Sync')}
												</Text>
												<Text size="xs" tone="muted">
													{t(
														'会议结束后自动推送并每 60 秒拉取其他机器变更；删除操作始终同步云端。',
														'Auto-push after meetings and pull every 60s; deletes always propagate.',
													)}
												</Text>
											</div>
											<Switch
												checked={Boolean(status?.enabled)}
												disabled={savingPolicy}
												aria-label={t('后台自动同步', 'Automatic Background Sync')}
												onCheckedChange={(checked) => void handleSavePolicy({ enabled: checked })}
											/>
										</div>
									) : null}

									<Field
										label={t('本机设备名称（云端标记录音来源）', 'This Mac Name (Source Label)')}
									>
										<div className="flex items-center gap-basalt-space-md">
											<Input
												aria-label={t('本机设备名称', 'This Mac Name')}
												value={deviceNameDraft}
												onChange={(e) => setDeviceNameDraft(e.target.value)}
												className="min-w-0 flex-1"
											/>
											<Button
												variant="outline"
												loading={savingPolicy}
												disabled={
													!deviceNameDraft.trim() ||
													deviceNameDraft.trim() === (settings?.cloudSync.deviceName ?? '')
												}
												className="shrink-0 whitespace-nowrap"
												onClick={() =>
													void handleSavePolicy({ deviceName: deviceNameDraft.trim() })
												}
											>
												{t('保存名称', 'Save Name')}
											</Button>
										</div>
									</Field>

									<Field label={t('音频云端同步策略', 'Audio Sync Policy')}>
										<Select
											value={
												(status?.audioPolicy ??
													settings?.cloudSync.audioPolicy ??
													'compressed') as CloudSyncAudioPolicy
											}
											onValueChange={(v) =>
												void handleSavePolicy({ audioPolicy: v as CloudSyncAudioPolicy })
											}
										>
											<SelectTrigger aria-label={t('音频云端同步策略', 'Audio Sync Policy')}>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="compressed">
													{t(
														'压缩为 48kbps AAC (.m4a) 后上传（推荐 · 省 95% 流量）',
														'Compress to 48kbps AAC (.m4a) before upload (Recommended)',
													)}
												</SelectItem>
												<SelectItem value="wav">
													{t('上传原始无损 WAV 录音', 'Upload raw lossless WAV')}
												</SelectItem>
												<SelectItem value="off">
													{t('仅同步文字与纪要，不上传音频', 'Text & notes only (no audio upload)')}
												</SelectItem>
											</SelectContent>
										</Select>
									</Field>
								</div>
							</SectionRule>

							<Separator />

							<SectionRule title={t('Cloudflare 同步网关', 'Cloudflare Sync Gateway')}>
								<div className="space-y-basalt-space-sm">
									<Field label={t('同步服务端点', 'Sync Worker Endpoint')}>
										<div className="flex items-center gap-basalt-space-md">
											<Input
												aria-label={t('同步服务端点', 'Sync Worker Endpoint')}
												value={endpointDraft}
												onChange={(e) => setEndpointDraft(e.target.value)}
												className="min-w-0 flex-1 font-basalt-mono text-basalt-xs"
											/>
											<Button
												variant="outline"
												loading={probing}
												className="shrink-0 whitespace-nowrap"
												onClick={() => void handleProbe()}
											>
												{t('检测连通', 'Test')}
											</Button>
										</div>
									</Field>
									{probeResult ? (
										<Text
											size="xs"
											className={probeResult.ok ? 'text-basalt-success' : 'text-basalt-danger'}
										>
											{`${probeResult.message} (${probeResult.latencyMs}ms)`}
										</Text>
									) : null}
								</div>
							</SectionRule>
						</LayerCard.Body>
					</LayerCard>
				</div>
			) : null}
		</div>
	)
}
