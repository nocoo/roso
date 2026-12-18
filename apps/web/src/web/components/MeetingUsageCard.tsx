import {
	Badge,
	Button,
	LayerCard,
	SegmentControl,
	Separator,
	Spinner,
	Text,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from '@nocoo/basalt'
import { getChartColor } from '@nocoo/basalt/components/chart'
import { ArrowUpRight } from '@nocoo/basalt/icons'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MeetingUsageSummary } from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	buildUsageSegments,
	formatAudioLength,
	formatCompactBytes,
	formatCompactNumber,
	formatDurationSummary,
	formatLatencyMs,
	getUsageCategoryMeta,
	type UsageMetricMode,
} from '../viewmodels/usageStatsState.ts'

export function MeetingUsageCard({
	meetingId,
	usageRevision,
	lastUsageMeetingId,
	onFetchMeetingUsage,
	onOpenStats,
}: {
	meetingId: string
	usageRevision: number
	lastUsageMeetingId: string | null
	onFetchMeetingUsage: (meetingId: string) => Promise<MeetingUsageSummary>
	onOpenStats: () => void
}) {
	const { locale, t } = useI18n()
	const [usage, setUsage] = useState<MeetingUsageSummary | null>(null)
	const [loading, setLoading] = useState(true)
	const [metric, setMetric] = useState<UsageMetricMode>('requests')
	const loadedMeetingRef = useRef<string | null>(null)
	const appliedRevRef = useRef<number>(0)

	const relevantRevision =
		lastUsageMeetingId === null || lastUsageMeetingId === meetingId
			? usageRevision
			: appliedRevRef.current

	useEffect(() => {
		let cancelled = false
		if (loadedMeetingRef.current !== meetingId) {
			setLoading(true)
		}
		appliedRevRef.current = relevantRevision
		void onFetchMeetingUsage(meetingId)
			.then((data) => {
				if (!cancelled) {
					loadedMeetingRef.current = meetingId
					setUsage(data)
					setLoading(false)
				}
			})
			.catch(() => {
				if (!cancelled) setLoading(false)
			})
		return () => {
			cancelled = true
		}
	}, [meetingId, onFetchMeetingUsage, relevantRevision])

	const segments = useMemo(
		() => (usage ? buildUsageSegments(usage.byCategory, metric, locale) : []),
		[usage, metric, locale],
	)

	const res = usage?.resources
	const totals = usage?.totals
	const totalDiskBytes = (res?.audioBytes ?? 0) + (res?.artifactBytes ?? 0)

	return (
		<LayerCard className="shrink-0" data-testid="review-usage-card">
			<LayerCard.Header>
				<div className="min-w-0 flex-1 space-y-basalt-space-xs">
					<LayerCard.Title>{t('资源消耗', 'Resource Usage')}</LayerCard.Title>
					<LayerCard.Description className="truncate font-basalt-mono tabular-nums">
						{res
							? `${formatDurationSummary(res.durationSec, locale)} · ${formatCompactNumber(res.transcriptChars)} ${t('字', 'chars')}`
							: t('统计中…', 'Loading…')}
					</LayerCard.Description>
				</div>
				<Button
					size="sm"
					variant="ghost"
					className="-my-basalt-space-sm -mr-basalt-space-sm shrink-0 whitespace-nowrap"
					onClick={onOpenStats}
				>
					{t('全部统计', 'All Stats')}
					<ArrowUpRight className="size-basalt-icon-sm shrink-0" />
				</Button>
			</LayerCard.Header>
			<LayerCard.Body className="space-y-basalt-space-md">
				{loading && !usage ? (
					<div className="flex items-center justify-center py-4">
						<Spinner size="sm" />
					</div>
				) : usage && res && totals ? (
					<>
						<div className="grid grid-cols-2 gap-basalt-space-sm">
							<div className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/35 px-2.5 py-2">
								<div className="text-basalt-xs text-basalt-muted-foreground">
									{t('API 请求', 'API Requests')}
								</div>
								<div className="mt-0.5 flex items-baseline gap-1.5">
									<span className="font-basalt-mono text-basalt-base font-semibold tabular-nums text-basalt-foreground">
										{totals.requests}
									</span>
									{totals.errors > 0 ? (
										<Badge tone="danger" variant="soft">
											{totals.errors} {t('错', 'err')}
										</Badge>
									) : totals.avgLatencyMs > 0 ? (
										<span className="font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
											{formatLatencyMs(totals.avgLatencyMs)}
										</span>
									) : null}
								</div>
							</div>

							<Tooltip>
								<TooltipTrigger asChild>
									<div className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/35 px-2.5 py-2">
										<div className="text-basalt-xs text-basalt-muted-foreground">
											{t('Token 消耗', 'Token Usage')}
										</div>
										<div className="mt-0.5 flex items-baseline gap-1.5">
											<span className="font-basalt-mono text-basalt-base font-semibold tabular-nums text-basalt-foreground">
												{totals.hasEstimatedTokens ? '~' : ''}
												{formatCompactNumber(totals.totalTokens)}
											</span>
											{totals.cachedTokens > 0 ? (
												<span className="font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
													{formatCompactNumber(totals.cachedTokens)} {t('缓存', 'hit')}
												</span>
											) : null}
										</div>
									</div>
								</TooltipTrigger>
								<TooltipContent>
									{t(
										`输入 ${totals.inputTokens.toLocaleString()} · 输出 ${totals.outputTokens.toLocaleString()} · 缓存 ${totals.cachedTokens.toLocaleString()}`,
										`In ${totals.inputTokens.toLocaleString()} · Out ${totals.outputTokens.toLocaleString()} · Cached ${totals.cachedTokens.toLocaleString()}`,
									)}
								</TooltipContent>
							</Tooltip>

							<div className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/35 px-2.5 py-2">
								<div className="text-basalt-xs text-basalt-muted-foreground">
									{t('文本长度', 'Text Length')}
								</div>
								<div className="mt-0.5 flex items-baseline gap-1.5">
									<span className="font-basalt-mono text-basalt-base font-semibold tabular-nums text-basalt-foreground">
										{formatCompactNumber(res.transcriptChars + res.translationChars)}
									</span>
									<span className="truncate font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
										{res.turnCount} {t('段', 'turns')}
									</span>
								</div>
							</div>

							<div className="rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/35 px-2.5 py-2">
								<div className="text-basalt-xs text-basalt-muted-foreground">
									{t('音频与产物', 'Disk Footprint')}
								</div>
								<div className="mt-0.5 flex items-baseline gap-1.5">
									<span className="font-basalt-mono text-basalt-base font-semibold tabular-nums text-basalt-foreground">
										{formatCompactBytes(totalDiskBytes)}
									</span>
									{res.artifactCount > 0 ? (
										<span className="font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
											{res.artifactCount} {t('产物', 'files')}
										</span>
									) : null}
								</div>
							</div>
						</div>

						{usage.byCategory.length > 0 ? (
							<>
								<Separator />
								<div className="space-y-basalt-space-sm">
									<div className="flex items-center justify-between gap-2">
										<Text size="xs" tone="muted">
											{t('调用分布', 'API Breakdown')}
										</Text>
										<SegmentControl
											aria-label={t('消耗分布维度', 'Usage breakdown metric')}
											value={metric}
											onValueChange={(v) => setMetric(v as UsageMetricMode)}
											options={[
												{ value: 'requests', label: t('次数', 'Calls') },
												{ value: 'tokens', label: 'Tokens' },
												{ value: 'latency', label: t('耗时', 'Time') },
											]}
										/>
									</div>

									{segments.length > 0 ? (
										<div
											className="roso-usage-bar"
											role="img"
											aria-label={t('API 消耗占比条', 'API usage distribution bar')}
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
									) : (
										<Text size="xs" tone="muted">
											{t('该维度暂无记录', 'No measurements in this metric')}
										</Text>
									)}

									<div className="space-y-1.5">
										{usage.byCategory.slice(0, 6).map((item) => {
											const meta = getUsageCategoryMeta(item.category, locale)
											const secondary =
												item.totalTokens > 0
													? `${item.estimatedTokens ? '~' : ''}${formatCompactNumber(item.totalTokens)} tok`
													: item.audioMs + item.outputAudioMs > 0
														? formatAudioLength(item.audioMs + item.outputAudioMs, locale)
														: item.inputChars + item.outputChars > 0
															? `${formatCompactNumber(item.inputChars + item.outputChars)} ${t('字', 'c')}`
															: formatCompactBytes(item.inputBytes + item.outputBytes)
											return (
												<div
													key={item.category}
													className="flex items-center justify-between gap-2 text-basalt-xs"
												>
													<span className="inline-flex min-w-0 items-center gap-1.5">
														<span
															aria-hidden="true"
															className="size-2 shrink-0 rounded-full"
															style={{ backgroundColor: getChartColor(meta.colorIndex) }}
														/>
														<span className="truncate text-basalt-foreground">{meta.label}</span>
													</span>
													<span className="shrink-0 whitespace-nowrap font-basalt-mono text-basalt-muted-foreground tabular-nums">
														{item.requests}× · {secondary}
														{item.avgLatencyMs > 0
															? ` · ${formatLatencyMs(item.avgLatencyMs)}`
															: ''}
													</span>
												</div>
											)
										})}
									</div>
								</div>
							</>
						) : (
							<Text size="xs" tone="muted">
								{t(
									'暂无该场会议的 API 调用记录（如早期导入或尚未触发 AI 请求）。',
									'No API usage events recorded for this meeting yet.',
								)}
							</Text>
						)}
					</>
				) : null}
			</LayerCard.Body>
		</LayerCard>
	)
}
