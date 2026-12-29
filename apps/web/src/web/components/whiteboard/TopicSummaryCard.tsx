import { Badge, Button, Text } from '@nocoo/basalt'
import { memo } from 'react'
import type { WhiteboardShape } from '../../../shared/whiteboard/types.ts'
import { useI18n } from '../../i18n.tsx'

const STATUS_BADGE: Record<
	NonNullable<WhiteboardShape['summaryStatus']>,
	{ zh: string; en: string; tone: 'success' | 'danger' | 'warning' | 'info' }
> = {
	decided: { zh: '已拍板', en: 'Decided', tone: 'success' },
	disputed: { zh: '存在分歧', en: 'Disputed', tone: 'danger' },
	open: { zh: '待确认', en: 'Open', tone: 'warning' },
	info: { zh: '信息同步', en: 'Info', tone: 'info' },
}

export const TopicSummaryCard = memo(function TopicSummaryCard({
	shape,
	onInspectDetail,
}: {
	shape: WhiteboardShape
	onInspectDetail: (shape: WhiteboardShape) => void
}) {
	const { t } = useI18n()

	if (shape.executiveData) {
		const exec = shape.executiveData
		return (
			<div className="roso-wb-summary-card">
				<div className="flex items-center justify-between gap-2">
					<span className="truncate text-basalt-base font-bold">{shape.title}</span>
					<Badge tone="info">{t('全局结论', 'Executive')}</Badge>
				</div>
				<div className="roso-wb-summary-headline">{exec.headline}</div>
				<ul className="list-disc space-y-2 pl-4 text-basalt-md">
					{exec.takeaways.slice(0, 5).map((item, idx) => (
						<li key={`tk-${String(idx)}`} className="line-clamp-2">
							{item}
						</li>
					))}
				</ul>
				{exec.openIssues.length > 0 ? (
					<div className="mt-auto space-y-1 border-t border-basalt-border/60 pt-3">
						<Text size="xs" tone="muted" bold>
							{t('遗留待决', 'Open Issues')}
						</Text>
						<ul className="list-disc space-y-1 pl-4 text-basalt-sm text-basalt-warning">
							{exec.openIssues.slice(0, 4).map((issue, idx) => (
								<li key={`oi-${String(idx)}`} className="line-clamp-1">
									{issue}
								</li>
							))}
						</ul>
					</div>
				) : null}
			</div>
		)
	}

	const data = shape.summaryData
	if (!data) return null
	const badge = STATUS_BADGE[shape.summaryStatus ?? 'info']

	return (
		<div className="roso-wb-summary-card">
			<div className="flex items-center justify-between gap-2">
				<span className="truncate text-basalt-base font-bold">{shape.title}</span>
				<Badge tone={badge.tone}>{t(badge.zh, badge.en)}</Badge>
			</div>

			<div className="roso-wb-summary-headline">{data.headline}</div>

			<p className="line-clamp-3 text-basalt-md opacity-80">{data.conclusion}</p>

			{data.metrics.length > 0 ? (
				<div className="grid grid-cols-3 gap-2">
					{data.metrics.slice(0, 3).map((m, idx) => (
						<div key={`m-${String(idx)}`} className="roso-wb-metric-tile">
							<div className="truncate text-basalt-xs opacity-70">{m.label}</div>
							<div className="truncate font-basalt-mono text-basalt-base font-bold">
								{m.value}
								{m.unit ? <span className="ml-1 text-basalt-xs font-normal">{m.unit}</span> : null}
							</div>
						</div>
					))}
				</div>
			) : null}

			{data.comparisons.length > 0 ? (
				<div className="space-y-2">
					<Text size="xs" tone="muted" bold>
						{t('方案对比', 'Comparisons')}
					</Text>
					{data.comparisons.slice(0, 3).map((c, idx) => (
						<div
							key={`cmp-${String(idx)}`}
							className="rounded-basalt-lg bg-basalt-well px-3 py-2 text-basalt-xs"
						>
							<div className="flex items-center justify-between gap-1 font-semibold">
								<span className="truncate">{c.option}</span>
								{c.verdict ? <Badge tone="neutral">{c.verdict}</Badge> : null}
							</div>
							<div className="mt-1 line-clamp-1 opacity-80">
								+ {c.pros || '—'} / - {c.cons || '—'}
							</div>
						</div>
					))}
				</div>
			) : null}

			{data.risks.length > 0 ? (
				<div className="space-y-1">
					<Text size="xs" tone="muted" bold>
						{t('风险提示', 'Risks')}
					</Text>
					<ul className="list-disc space-y-1 pl-4 text-basalt-sm text-basalt-danger">
						{data.risks.slice(0, 3).map((r, idx) => (
							<li key={`rk-${String(idx)}`} className="line-clamp-1">
								{r}
							</li>
						))}
					</ul>
				</div>
			) : null}

			{data.openQuestions.length > 0 ? (
				<div className="space-y-1">
					<Text size="xs" tone="muted" bold>
						{t('待确认问题', 'Open Questions')}
					</Text>
					<ul className="list-disc space-y-1 pl-4 text-basalt-sm text-basalt-warning">
						{data.openQuestions.slice(0, 2).map((q, idx) => (
							<li key={`oq-${String(idx)}`} className="line-clamp-1">
								{q}
							</li>
						))}
					</ul>
				</div>
			) : null}

			{shape.summaryOverflow ? (
				<div className="pointer-events-auto mt-auto pt-1" data-interactive="true">
					<Button size="sm" variant="ghost" onClick={() => onInspectDetail(shape)}>
						{t('查看完整详情', 'Inspect full summary')}
					</Button>
				</div>
			) : null}
		</div>
	)
})
