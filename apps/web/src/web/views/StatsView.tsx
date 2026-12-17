import { Badge, Button, LayerCard, SegmentControl, Spinner, Text, toast } from '@nocoo/basalt'
import { ChartFrame, getChartColor } from '@nocoo/basalt/components/chart'
import { Empty } from '@nocoo/basalt/components/empty'
import { Meter } from '@nocoo/basalt/components/meter'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { StatCard, StatGrid } from '@nocoo/basalt/components/stat-card'
import { TagBadge } from '@nocoo/basalt/components/tag-badge'
import {
	Activity,
	BarChart3,
	Clock,
	Cpu,
	FileText,
	HardDrive,
	RefreshCw,
} from '@nocoo/basalt/icons'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getSceneLabel } from '../../shared/sceneTemplates.ts'
import {
	MEETING_SCENES,
	type MeetingScene,
	type StatsRange,
	type WorkspaceUsageStats,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import { type AppViewTab, sceneAccentColor } from '../viewmodels/sessionState.ts'
import {
	buildUsageSegments,
	computeDailyChartBars,
	type DailyChartMetric,
	formatAudioLength,
	formatCompactBytes,
	formatCompactNumber,
	formatDurationSummary,
	formatLatencyMs,
	getUsageCategoryMeta,
	type StatsMeetingSortKey,
	sortStatsMeetings,
	type UsageMetricMode,
} from '../viewmodels/usageStatsState.ts'

const ALL_SCENES = '__all__'

export function StatsView({
	usageRevision,
	onFetchStats,
	onSelectMeeting,
}: {
	usageRevision: number
	onFetchStats: (range: StatsRange, scene: MeetingScene | null) => Promise<WorkspaceUsageStats>
	onSelectMeeting: (id: string, switchView?: AppViewTab) => Promise<void>
}) {
	const { locale, t } = useI18n()
	const [range, setRange] = useState<StatsRange>('30d')
	const [scene, setScene] = useState<MeetingScene | null>(null)
	const [stats, setStats] = useState<WorkspaceUsageStats | null>(null)
	const [loading, setLoading] = useState(true)
	const [categoryMetric, setCategoryMetric] = useState<UsageMetricMode>('requests')
	const [trendMetric, setTrendMetric] = useState<DailyChartMetric>('requests')
	const [sortBy, setSortBy] = useState<StatsMeetingSortKey>('recent')

	const refresh = useCallback(async () => {
		setLoading(true)
		try {
			const data = await onFetchStats(range, scene)
			setStats(data)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('加载用量统计失败', 'Failed to load usage stats'),
			)
		} finally {
			setLoading(false)
		}
	}, [onFetchStats, range, scene, t])

	useEffect(() => {
		void refresh()
	}, [refresh, usageRevision])

	const segments = useMemo(
		() => (stats ? buildUsageSegments(stats.byCategory, categoryMetric, locale) : []),
		[stats, categoryMetric, locale],
	)

	const maxCategoryValue = useMemo(() => {
		if (!stats || stats.byCategory.length === 0) return 1
		return Math.max(
			1,
			...stats.byCategory.map((c) => {
				if (categoryMetric === 'tokens') return c.totalTokens
				if (categoryMetric === 'latency') return c.totalLatencyMs
				if (categoryMetric === 'audio') return c.audioMs + c.outputAudioMs
				return c.requests
			}),
		)
	}, [stats, categoryMetric])

	const dailyBars = useMemo(
		() => (stats ? computeDailyChartBars(stats.dailyTrend, trendMetric, locale) : []),
		[stats, trendMetric, locale],
	)

	const sortedMeetings = useMemo(
		() => (stats ? sortStatsMeetings(stats.meetings, sortBy) : []),
		[stats, sortBy],
	)

	const ov = stats?.overview
	const totalDiskBytes = (ov?.totalAudioBytes ?? 0) + (ov?.totalArtifactBytes ?? 0)

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-basalt-layout" data-testid="stats-view">
			<PageHeader
				title={t('用量统计', 'Usage Stats')}
				description={t(
					'汇总全部会议的时长、逐字稿与译文长度、音频产物占用、各模型 API 请求与 Token 消耗',
					'Aggregate meeting durations, transcript length, disk footprint, API requests, and token consumption',
				)}
				actions={
					<div className="flex flex-wrap items-center gap-basalt-space-md">
						<SegmentControl
							aria-label={t('统计时间范围', 'Stats time range')}
							value={range}
							onValueChange={(v) => setRange(v as StatsRange)}
							options={[
								{ value: '7d', label: t('7 天', '7D') },
								{ value: '30d', label: t('30 天', '30D') },
								{ value: '90d', label: t('90 天', '90D') },
								{ value: 'all', label: t('全部', 'All') },
							]}
						/>
						<Select
							value={scene ?? ALL_SCENES}
							onValueChange={(v) => setScene(v === ALL_SCENES ? null : (v as MeetingScene))}
						>
							<SelectTrigger aria-label={t('按场景筛选', 'Filter by scene')} className="w-36">
								<SelectValue placeholder={t('全部场景', 'All scenes')} />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={ALL_SCENES}>{t('全部场景', 'All scenes')}</SelectItem>
								{MEETING_SCENES.map((s) => (
									<SelectItem key={s} value={s}>
										{getSceneLabel(s, locale)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Button
							variant="outline"
							icon={<RefreshCw className={loading ? 'animate-spin' : undefined} />}
							disabled={loading}
							className="shrink-0 whitespace-nowrap"
							onClick={() => void refresh()}
						>
							{t('刷新', 'Refresh')}
						</Button>
					</div>
				}
			/>

			{loading && !stats ? (
				<LayerCard className="flex flex-1 items-center justify-center py-12">
					<Spinner />
				</LayerCard>
			) : ov && stats ? (
				<div
					className="relative -mx-2 min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pt-1 pb-basalt-layout-lg"
					data-testid="stats-scroll-body"
				>
					<div className="space-y-basalt-layout">
						<StatGrid columns={4} data-testid="stats-kpi-grid">
							<StatCard
								title={t('会议与总时长', 'Meetings & Duration')}
								value={ov.meetingsCount}
								subtitle={t(
									`累计 ${formatDurationSummary(ov.totalDurationSec, locale)} · 已完成 ${ov.completedCount} 场`,
									`${formatDurationSummary(ov.totalDurationSec, locale)} total · ${ov.completedCount} completed`,
								)}
								icon={<Clock className="size-basalt-icon" />}
							/>
							<StatCard
								title={t('API 请求与耗时', 'API Requests')}
								value={ov.requests}
								subtitle={t(
									`均耗时 ${formatLatencyMs(ov.avgLatencyMs)} · P95 ${formatLatencyMs(ov.p95LatencyMs)}${ov.errors > 0 ? ` · ${ov.errors} 失败` : ''}`,
									`Avg ${formatLatencyMs(ov.avgLatencyMs)} · P95 ${formatLatencyMs(ov.p95LatencyMs)}${ov.errors > 0 ? ` · ${ov.errors} err` : ''}`,
								)}
								icon={<Activity className="size-basalt-icon" />}
							/>
							<StatCard
								title={t('Token 总消耗', 'Token Usage')}
								value={`${ov.hasEstimatedTokens ? '~' : ''}${formatCompactNumber(ov.totalTokens)}`}
								subtitle={t(
									`输入 ${formatCompactNumber(ov.inputTokens)} · 输出 ${formatCompactNumber(ov.outputTokens)}${ov.cachedTokens > 0 ? ` · 缓存 ${formatCompactNumber(ov.cachedTokens)}` : ''}`,
									`In ${formatCompactNumber(ov.inputTokens)} · Out ${formatCompactNumber(ov.outputTokens)}${ov.cachedTokens > 0 ? ` · Hit ${formatCompactNumber(ov.cachedTokens)}` : ''}`,
								)}
								icon={<Cpu className="size-basalt-icon" />}
							/>
							<StatCard
								title={t('文本长度与存储', 'Content & Storage')}
								value={formatCompactBytes(totalDiskBytes)}
								subtitle={t(
									`逐字稿 ${formatCompactNumber(ov.totalTranscriptChars)} 字 (${ov.totalTurns} 段) · 音频 ${formatCompactBytes(ov.totalAudioBytes)}`,
									`${formatCompactNumber(ov.totalTranscriptChars)} chars (${ov.totalTurns} turns) · Audio ${formatCompactBytes(ov.totalAudioBytes)}`,
								)}
								icon={<HardDrive className="size-basalt-icon" />}
							/>
						</StatGrid>

						<div className="grid grid-cols-1 gap-basalt-layout lg:grid-cols-2">
							<LayerCard data-testid="stats-category-card">
								<LayerCard.Header>
									<div className="min-w-0 flex-1 space-y-basalt-space-xs">
										<LayerCard.Title>
											{t('各服务 / API 消耗分布', 'API & Pipeline Breakdown')}
										</LayerCard.Title>
										<LayerCard.Description>
											{t(
												`累计流式音频 ${formatAudioLength(ov.audioMs, locale)} · 工具调用 ${ov.toolCalls} 次`,
												`${formatAudioLength(ov.audioMs, locale)} audio processed · ${ov.toolCalls} tool calls`,
											)}
										</LayerCard.Description>
									</div>
									<SegmentControl
										aria-label={t('分类统计维度', 'Category metric')}
										value={categoryMetric}
										onValueChange={(v) => setCategoryMetric(v as UsageMetricMode)}
										options={[
											{ value: 'requests', label: t('请求', 'Calls') },
											{ value: 'tokens', label: 'Tokens' },
											{ value: 'audio', label: t('音频', 'Audio') },
											{ value: 'latency', label: t('耗时', 'Time') },
										]}
									/>
								</LayerCard.Header>
								<LayerCard.Body className="space-y-basalt-space-md">
									{stats.byCategory.length === 0 ? (
										<Empty
											size="sm"
											icon={<BarChart3 />}
											title={t('暂无 API 消耗记录', 'No API usage recorded yet')}
											description={t(
												'开始录制会议、调用 AI 编排、翻译或运行插件后将自动统计。',
												'Start recording, running Workspace AI, translating, or running plugins to collect telemetry.',
											)}
										/>
									) : (
										<>
											{segments.length > 0 ? (
												<div
													className="roso-usage-bar"
													role="img"
													aria-label={t('API 分类占比条', 'Category share bar')}
												>
													{segments.map((seg) => (
														<div
															key={seg.category}
															title={`${seg.label}: ${seg.formattedValue} (${seg.sharePct}%)`}
															style={{
																flexGrow: Math.max(1, seg.sharePct),
																backgroundColor: getChartColor(seg.colorIndex),
															}}
															className="roso-usage-segment"
														/>
													))}
												</div>
											) : null}

											<div className="space-y-basalt-space-md">
												{stats.byCategory.map((item) => {
													const meta = getUsageCategoryMeta(item.category, locale)
													const rawVal =
														categoryMetric === 'tokens'
															? item.totalTokens
															: categoryMetric === 'latency'
																? item.totalLatencyMs
																: categoryMetric === 'audio'
																	? item.audioMs + item.outputAudioMs
																	: item.requests
													const pct = Math.min(100, Math.round((rawVal / maxCategoryValue) * 100))
													const metricText =
														categoryMetric === 'tokens'
															? `${item.estimatedTokens ? '~' : ''}${formatCompactNumber(item.totalTokens)} tok`
															: categoryMetric === 'latency'
																? formatLatencyMs(item.totalLatencyMs)
																: categoryMetric === 'audio'
																	? formatAudioLength(item.audioMs + item.outputAudioMs, locale)
																	: `${item.requests} ${t('次', 'calls')}`
													return (
														<div key={item.category} className="space-y-1">
															<div className="flex items-center justify-between gap-2 text-basalt-xs">
																<span className="inline-flex min-w-0 items-center gap-1.5">
																	<span
																		aria-hidden="true"
																		className="size-2 shrink-0 rounded-full"
																		style={{ backgroundColor: getChartColor(meta.colorIndex) }}
																	/>
																	<span className="truncate font-medium text-basalt-foreground">
																		{meta.label}
																	</span>
																	{item.errors > 0 ? (
																		<Badge tone="danger" variant="soft">
																			{item.errors} {t('失败', 'err')}
																		</Badge>
																	) : null}
																</span>
																<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-muted-foreground tabular-nums">
																	{metricText} · {t('均', 'avg')}{' '}
																	{formatLatencyMs(item.avgLatencyMs)}
																</span>
															</div>
															<Meter
																size="sm"
																aria-label={meta.label}
																value={pct}
																hideValue
																tone={item.errors > 0 ? 'warning' : 'default'}
															/>
														</div>
													)
												})}
											</div>
										</>
									)}
								</LayerCard.Body>
							</LayerCard>

							<LayerCard data-testid="stats-trend-card">
								<LayerCard.Header>
									<div className="min-w-0 flex-1 space-y-basalt-space-xs">
										<LayerCard.Title>{t('每日消耗趋势', 'Daily Usage Trend')}</LayerCard.Title>
										<LayerCard.Description>
											{t(
												`共 ${stats.dailyTrend.length} 个活跃日`,
												`${stats.dailyTrend.length} active days in range`,
											)}
										</LayerCard.Description>
									</div>
									<SegmentControl
										aria-label={t('趋势图表指标', 'Trend chart metric')}
										value={trendMetric}
										onValueChange={(v) => setTrendMetric(v as DailyChartMetric)}
										options={[
											{ value: 'requests', label: t('请求', 'Calls') },
											{ value: 'tokens', label: 'Tokens' },
											{ value: 'duration', label: t('时长', 'Time') },
											{ value: 'meetings', label: t('场次', 'Mtgs') },
										]}
									/>
								</LayerCard.Header>
								<LayerCard.Body>
									{dailyBars.length === 0 ? (
										<Empty
											size="sm"
											icon={<BarChart3 />}
											title={t('所选范围暂无趋势数据', 'No activity in selected range')}
										/>
									) : (
										<ChartFrame
											ariaLabel={t(
												'每日资源与 API 消耗趋势图',
												'Daily resource and API usage trend',
											)}
											size="sm"
											summary={t(
												`最近 ${dailyBars.length} 天累计 ${ov.requests} 次请求、${formatCompactNumber(ov.totalTokens)} Tokens`,
												`${ov.requests} requests and ${formatCompactNumber(ov.totalTokens)} tokens across ${dailyBars.length} days`,
											)}
										>
											<div className="flex h-full items-end gap-1.5 px-1 pt-2 pb-1">
												{dailyBars.slice(-14).map((bar) => (
													<div
														key={bar.date}
														title={`${bar.date}: ${bar.formattedValue}`}
														className="flex min-w-0 flex-1 flex-col items-center justify-end gap-1 h-full"
													>
														<div className="flex w-full flex-1 items-end justify-center">
															<div
																className="w-full max-w-8 rounded-t-basalt-sm transition-all"
																style={{
																	height: `${Math.max(bar.value > 0 ? 8 : 2, bar.pct)}%`,
																	backgroundColor:
																		bar.value > 0
																			? getChartColor(
																					trendMetric === 'tokens'
																						? 3
																						: trendMetric === 'duration'
																							? 2
																							: 0,
																				)
																			: 'hsl(var(--basalt-border) / 0.5)',
																}}
															/>
														</div>
														<span className="truncate font-basalt-mono text-[11px] text-basalt-muted-foreground tabular-nums">
															{bar.shortDate}
														</span>
													</div>
												))}
											</div>
										</ChartFrame>
									)}
								</LayerCard.Body>
							</LayerCard>
						</div>

						<div className="grid grid-cols-1 gap-basalt-layout lg:grid-cols-2">
							<LayerCard data-testid="stats-models-card">
								<LayerCard.Header>
									<LayerCard.Title>{t('模型与网关明细', 'Providers & Models')}</LayerCard.Title>
								</LayerCard.Header>
								<LayerCard.Body>
									{stats.byModel.length === 0 ? (
										<Text size="sm" tone="muted">
											{t('暂无模型调用明细', 'No model calls recorded yet')}
										</Text>
									) : (
										<div className="overflow-x-auto">
											<table className="w-full text-left text-basalt-xs">
												<thead>
													<tr className="border-b border-basalt-border text-basalt-muted-foreground">
														<th className="py-1.5 pr-2 font-medium">{t('模型 / 网关', 'Model')}</th>
														<th className="py-1.5 pr-2 font-medium">{t('用途', 'Category')}</th>
														<th className="py-1.5 pr-2 text-right font-medium">
															{t('请求', 'Calls')}
														</th>
														<th className="py-1.5 pr-2 text-right font-medium">
															Tokens / {t('音频', 'Audio')}
														</th>
														<th className="py-1.5 text-right font-medium">{t('均耗时', 'Avg')}</th>
													</tr>
												</thead>
												<tbody>
													{stats.byModel.map((m) => {
														const meta = getUsageCategoryMeta(m.category, locale)
														return (
															<tr
																key={`${m.provider}-${m.model}-${m.category}`}
																className="border-b border-basalt-border/50 last:border-b-0"
															>
																<td className="py-2 pr-2">
																	<div className="font-basalt-mono font-medium text-basalt-foreground">
																		{m.model}
																	</div>
																	<div className="text-basalt-muted-foreground">{m.provider}</div>
																</td>
																<td className="py-2 pr-2">
																	<Badge tone="neutral" variant="soft">
																		{meta.shortLabel}
																	</Badge>
																</td>
																<td className="py-2 pr-2 text-right font-basalt-mono tabular-nums">
																	{m.requests}
																	{m.errors > 0 ? (
																		<span className="ml-1 text-basalt-danger">({m.errors})</span>
																	) : null}
																</td>
																<td className="py-2 pr-2 text-right font-basalt-mono tabular-nums">
																	{m.totalTokens > 0
																		? formatCompactNumber(m.totalTokens)
																		: m.audioMs > 0
																			? formatAudioLength(m.audioMs, locale)
																			: '—'}
																</td>
																<td className="py-2 text-right font-basalt-mono text-basalt-muted-foreground tabular-nums">
																	{formatLatencyMs(m.avgLatencyMs)}
																</td>
															</tr>
														)
													})}
												</tbody>
											</table>
										</div>
									)}
								</LayerCard.Body>
							</LayerCard>

							<LayerCard data-testid="stats-scenes-card">
								<LayerCard.Header>
									<LayerCard.Title>{t('按会议场景统计', 'Breakdown by Scene')}</LayerCard.Title>
								</LayerCard.Header>
								<LayerCard.Body>
									{stats.byScene.length === 0 ? (
										<Text size="sm" tone="muted">
											{t('暂无会议场景数据', 'No meetings in selected range')}
										</Text>
									) : (
										<div className="overflow-x-auto">
											<table className="w-full text-left text-basalt-xs">
												<thead>
													<tr className="border-b border-basalt-border text-basalt-muted-foreground">
														<th className="py-1.5 pr-2 font-medium">{t('场景', 'Scene')}</th>
														<th className="py-1.5 pr-2 text-right font-medium">
															{t('场次', 'Mtgs')}
														</th>
														<th className="py-1.5 pr-2 text-right font-medium">
															{t('总时长', 'Duration')}
														</th>
														<th className="py-1.5 pr-2 text-right font-medium">
															{t('逐字稿', 'Chars')}
														</th>
														<th className="py-1.5 pr-2 text-right font-medium">
															{t('请求', 'Calls')}
														</th>
														<th className="py-1.5 text-right font-medium">Tokens</th>
													</tr>
												</thead>
												<tbody>
													{stats.byScene.map((s) => (
														<tr
															key={s.scene}
															className="border-b border-basalt-border/50 last:border-b-0"
														>
															<td className="py-2 pr-2">
																<TagBadge
																	name={getSceneLabel(s.scene, locale)}
																	color={sceneAccentColor(s.scene)}
																	size="sm"
																/>
															</td>
															<td className="py-2 pr-2 text-right font-basalt-mono tabular-nums">
																{s.meetings}
															</td>
															<td className="py-2 pr-2 text-right font-basalt-mono tabular-nums">
																{formatDurationSummary(s.durationSec, locale)}
															</td>
															<td className="py-2 pr-2 text-right font-basalt-mono tabular-nums">
																{formatCompactNumber(s.transcriptChars)}
															</td>
															<td className="py-2 pr-2 text-right font-basalt-mono tabular-nums">
																{s.requests}
															</td>
															<td className="py-2 text-right font-basalt-mono tabular-nums">
																{formatCompactNumber(s.totalTokens)}
															</td>
														</tr>
													))}
												</tbody>
											</table>
										</div>
									)}
								</LayerCard.Body>
							</LayerCard>
						</div>

						<LayerCard data-testid="stats-meetings-table">
							<LayerCard.Header>
								<div className="min-w-0 flex-1 space-y-basalt-space-xs">
									<LayerCard.Title>
										{t('单场会议消耗明细', 'Per-Meeting Resource Usage')}
									</LayerCard.Title>
									<LayerCard.Description>
										{t(
											'点击任意会议行可跳转至复盘页查看详细消费拆解',
											'Click any meeting row to open Review and inspect detailed breakdown',
										)}
									</LayerCard.Description>
								</div>
								<SegmentControl
									aria-label={t('会议排序方式', 'Sort meetings by')}
									value={sortBy}
									onValueChange={(v) => setSortBy(v as StatsMeetingSortKey)}
									options={[
										{ value: 'recent', label: t('最新', 'Recent') },
										{ value: 'duration', label: t('时长', 'Duration') },
										{ value: 'requests', label: t('请求', 'Calls') },
										{ value: 'tokens', label: 'Tokens' },
										{ value: 'chars', label: t('字数', 'Chars') },
									]}
								/>
							</LayerCard.Header>
							<LayerCard.Body>
								{sortedMeetings.length === 0 ? (
									<Empty
										size="sm"
										icon={<FileText />}
										title={t('暂无符合条件的会议', 'No meetings in selected range')}
									/>
								) : (
									<div className="overflow-x-auto">
										<table className="w-full min-w-[640px] text-left text-basalt-xs">
											<thead>
												<tr className="border-b border-basalt-border text-basalt-muted-foreground">
													<th className="py-2 pr-3 font-medium">{t('会议标题', 'Meeting')}</th>
													<th className="py-2 pr-3 font-medium">{t('场景', 'Scene')}</th>
													<th className="py-2 pr-3 text-right font-medium">
														{t('时长', 'Duration')}
													</th>
													<th className="py-2 pr-3 text-right font-medium">
														{t('逐字稿', 'Transcript')}
													</th>
													<th className="py-2 pr-3 text-right font-medium">{t('存储', 'Disk')}</th>
													<th className="py-2 pr-3 text-right font-medium">
														{t('API 请求', 'Calls')}
													</th>
													<th className="py-2 pr-3 text-right font-medium">Tokens</th>
													<th className="py-2 text-right font-medium">{t('均耗时', 'Avg')}</th>
												</tr>
											</thead>
											<tbody>
												{sortedMeetings.map((row) => (
													<tr
														key={row.id}
														className="border-b border-basalt-border/50 transition-colors hover:bg-basalt-hover/60 last:border-b-0"
													>
														<td className="py-2 pr-3">
															<Button
																variant="ghost"
																size="sm"
																className="h-auto justify-start px-1 py-0.5 text-left font-medium text-basalt-foreground"
																onClick={() =>
																	void onSelectMeeting(
																		row.id,
																		row.status === 'live' || row.status === 'paused'
																			? 'live'
																			: 'review',
																	)
																}
															>
																<span className="max-w-56 truncate">{row.title}</span>
															</Button>
														</td>
														<td className="py-2 pr-3">
															<TagBadge
																name={getSceneLabel(row.scene, locale)}
																color={sceneAccentColor(row.scene)}
																size="sm"
															/>
														</td>
														<td className="py-2 pr-3 text-right font-basalt-mono tabular-nums">
															{formatDurationSummary(row.durationSec, locale)}
														</td>
														<td className="py-2 pr-3 text-right font-basalt-mono tabular-nums">
															{formatCompactNumber(row.transcriptChars)} {t('字', 'c')}
														</td>
														<td className="py-2 pr-3 text-right font-basalt-mono tabular-nums">
															{formatCompactBytes(row.audioBytes + row.artifactBytes)}
														</td>
														<td className="py-2 pr-3 text-right font-basalt-mono tabular-nums">
															{row.requests}
															{row.errors > 0 ? (
																<span className="ml-1 text-basalt-danger">({row.errors})</span>
															) : null}
														</td>
														<td className="py-2 pr-3 text-right font-basalt-mono tabular-nums">
															{formatCompactNumber(row.totalTokens)}
														</td>
														<td className="py-2 text-right font-basalt-mono text-basalt-muted-foreground tabular-nums">
															{formatLatencyMs(row.avgLatencyMs)}
														</td>
													</tr>
												))}
											</tbody>
										</table>
									</div>
								)}
							</LayerCard.Body>
						</LayerCard>
					</div>
				</div>
			) : null}
		</div>
	)
}
