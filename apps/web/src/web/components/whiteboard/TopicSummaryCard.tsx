import { Badge, Button, Text } from '@nocoo/basalt'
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

export function TopicSummaryCard({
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
			<div className="roso-wb-card">
				<div className="flex items-center justify-between gap-2">
					<span className="truncate text-[13px] font-bold">{shape.title}</span>
					<Badge tone="info">{t('全局', 'Global')}</Badge>
				</div>
				<div className="rounded-lg bg-basalt-bg/70 px-2.5 py-2 text-[12px] font-semibold">
					{exec.headline}
				</div>
				<ul className="list-disc space-y-1 pl-4 text-[12px]">
					{exec.takeaways.slice(0, 5).map((item, idx) => (
						<li key={`tk-${String(idx)}`} className="line-clamp-2">
							{item}
						</li>
					))}
				</ul>
				{exec.openIssues.length > 0 ? (
					<div className="mt-auto border-t border-basalt-border pt-1.5 text-[11.5px] text-basalt-muted-foreground">
						<span className="font-semibold">{t('未决事项：', 'Open: ')}</span>
						{exec.openIssues.slice(0, 3).join('；')}
					</div>
				) : null}
			</div>
		)
	}

	const data = shape.summaryData
	if (!data) return null
	const statusCfg = shape.summaryStatus ? STATUS_BADGE[shape.summaryStatus] : STATUS_BADGE.info

	return (
		<div className="roso-wb-card">
			<div className="flex items-center justify-between gap-2">
				<span className="truncate text-[13.5px] font-bold">{shape.title}</span>
				<Badge tone={statusCfg.tone}>{t(statusCfg.zh, statusCfg.en)}</Badge>
			</div>

			<div className="rounded-lg bg-basalt-bg/70 px-2.5 py-2">
				<div className="text-[12.5px] font-semibold">{data.headline}</div>
				<p className="mt-0.5 line-clamp-4 text-[12px] text-basalt-muted-foreground">
					{data.conclusion}
				</p>
			</div>

			{data.metrics.length > 0 ? (
				<div className="grid grid-cols-3 gap-1.5">
					{data.metrics.slice(0, 3).map((m, idx) => (
						<div
							key={`m-${String(idx)}`}
							className="rounded-md border border-basalt-border px-2 py-1"
						>
							<div className="truncate text-[13px] font-bold">
								{m.value}
								{m.unit ? <span className="ml-0.5 text-[10.5px] font-normal">{m.unit}</span> : null}
							</div>
							<div className="truncate text-[10.5px] text-basalt-muted-foreground">{m.label}</div>
						</div>
					))}
				</div>
			) : null}

			{data.comparisons.length > 0 ? (
				<table className="w-full border-collapse text-[11.5px]">
					<thead>
						<tr className="border-b border-basalt-border text-left text-basalt-muted-foreground">
							<th className="py-1 pr-2 font-semibold">{t('方案', 'Option')}</th>
							<th className="py-1 pr-2 font-semibold">{t('收益', 'Pros')}</th>
							<th className="py-1 font-semibold">{t('代价', 'Cons')}</th>
						</tr>
					</thead>
					<tbody>
						{data.comparisons.slice(0, 3).map((row, idx) => (
							<tr key={`cmp-${String(idx)}`} className="border-b border-basalt-border/60">
								<td className="py-1 pr-2 font-medium">{row.option}</td>
								<td className="py-1 pr-2">{row.pros}</td>
								<td className="py-1">{row.cons}</td>
							</tr>
						))}
					</tbody>
				</table>
			) : null}

			{data.risks.length > 0 ? (
				<div className="text-[11.5px] text-rose-600 dark:text-rose-300">
					<span className="font-semibold">{t('风险：', 'Risks: ')}</span>
					{data.risks.slice(0, 3).join('；')}
				</div>
			) : null}

			{data.openQuestions.length > 0 ? (
				<div className="text-[11.5px] text-amber-700 dark:text-amber-300">
					<span className="font-semibold">{t('待确认：', 'Open: ')}</span>
					{data.openQuestions.slice(0, 2).join('；')}
				</div>
			) : null}

			{shape.summaryOverflow ? (
				<div className="mt-auto flex justify-end pt-1">
					<Button size="sm" variant="ghost" onClick={() => onInspectDetail(shape)}>
						{t('查看完整细节', 'View Full Detail')}
					</Button>
				</div>
			) : (
				<div className="mt-auto flex justify-end pt-1">
					<Text size="xs" tone="muted">
						{t('只读受控摘要卡', 'Read-only summary')}
					</Text>
				</div>
			)}
		</div>
	)
}
