import { Badge, Button, LayerCard, Spinner, Text, toast } from '@nocoo/basalt'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import { ChevronDown, ChevronRight, Copy, FileText, Trash2 } from '@nocoo/basalt/icons'
import { useCallback, useEffect, useState } from 'react'
import type { MeetingDocRecord, MeetingDocSummary } from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import { MarkdownContent } from './MarkdownContent.tsx'

export interface ExternalReportsSectionProps {
	meetingId: string
	docsRevision: number
	onListDocuments: (meetingId: string, kind: 'report') => Promise<MeetingDocSummary[]>
	onGetDocument: (meetingId: string, slug: string) => Promise<MeetingDocRecord>
	onDeleteDocument: (meetingId: string, slug: string, ifMatchRevision: number) => Promise<void>
	notify: (text: string) => void
}

export function ExternalReportsSection({
	meetingId,
	docsRevision,
	onListDocuments,
	onGetDocument,
	onDeleteDocument,
	notify,
}: ExternalReportsSectionProps) {
	const { locale, t } = useI18n()
	const [reports, setReports] = useState<MeetingDocSummary[]>([])
	const [expandedSlugs, setExpandedSlugs] = useState<Record<string, boolean>>({})
	const [loadedBodies, setLoadedBodies] = useState<Record<string, MeetingDocRecord>>({})
	const [loadingSlug, setLoadingSlug] = useState<string | null>(null)
	const [deletingSlug, setDeletingSlug] = useState<string | null>(null)

	const refreshList = useCallback(async () => {
		try {
			const list = await onListDocuments(meetingId, 'report')
			setReports(list)
			// Invalidate cached body whenever revision changed
			setLoadedBodies((prev) => {
				const next: Record<string, MeetingDocRecord> = {}
				for (const item of list) {
					const cached = prev[item.slug]
					if (cached && cached.revision === item.revision) {
						next[item.slug] = cached
					}
				}
				return next
			})
		} catch {
			// Keep existing state quietly on transient network hiccup
		}
	}, [meetingId, onListDocuments])

	useEffect(() => {
		setExpandedSlugs({})
		setLoadedBodies({})
	}, [meetingId])

	useEffect(() => {
		void refreshList()
	}, [refreshList, docsRevision])

	const toggleExpand = async (summary: MeetingDocSummary) => {
		const willExpand = !expandedSlugs[summary.slug]
		setExpandedSlugs((prev) => ({ ...prev, [summary.slug]: willExpand }))
		if (!willExpand) return
		const cached = loadedBodies[summary.slug]
		if (cached && cached.revision === summary.revision) return
		setLoadingSlug(summary.slug)
		try {
			const full = await onGetDocument(meetingId, summary.slug)
			setLoadedBodies((prev) => ({ ...prev, [summary.slug]: full }))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('加载外部报告失败', 'Failed to load report'),
			)
		} finally {
			setLoadingSlug((cur) => (cur === summary.slug ? null : cur))
		}
	}

	const handleCopy = async (summary: MeetingDocSummary) => {
		try {
			const doc =
				loadedBodies[summary.slug]?.revision === summary.revision
					? loadedBodies[summary.slug]!
					: await onGetDocument(meetingId, summary.slug)
			setLoadedBodies((prev) => ({ ...prev, [summary.slug]: doc }))
			await navigator.clipboard?.writeText(doc.content)
			notify(t(`已复制「${doc.title || doc.slug}」`, `Copied "${doc.title || doc.slug}"`))
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('复制失败', 'Failed to copy'))
		}
	}

	const handleDelete = async (summary: MeetingDocSummary) => {
		if (deletingSlug) return
		setDeletingSlug(summary.slug)
		try {
			await onDeleteDocument(meetingId, summary.slug, summary.revision)
			setReports((prev) => prev.filter((item) => item.slug !== summary.slug))
			setLoadedBodies((prev) => {
				const copy = { ...prev }
				delete copy[summary.slug]
				return copy
			})
			notify(
				t(
					`已删除报告「${summary.title || summary.slug}」`,
					`Deleted "${summary.title || summary.slug}"`,
				),
			)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('删除报告失败', 'Failed to delete report'),
			)
		} finally {
			setDeletingSlug(null)
		}
	}

	if (reports.length === 0) return null

	return (
		<section data-testid="external-reports-section">
			<SectionRule
				title={t(
					`外部深度报告 (${reports.length})`,
					`External Verified Reports (${reports.length})`,
				)}
			>
				<div className="space-y-basalt-space-sm">
					{reports.map((rep) => {
						const expanded = Boolean(expandedSlugs[rep.slug])
						const loaded = loadedBodies[rep.slug]
						const isLoading = loadingSlug === rep.slug
						const updatedLabel = new Date(rep.updatedAt).toLocaleString(
							locale === 'en' ? 'en-US' : 'zh-CN',
							{ month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
						)
						return (
							<LayerCard
								key={rep.slug}
								padding="sm"
								outlined
								data-testid={`external-report-card-${rep.slug}`}
							>
								<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
									<Button
										size="sm"
										variant="ghost"
										data-testid={`external-report-toggle-${rep.slug}`}
										icon={expanded ? <ChevronDown /> : <ChevronRight />}
										className="min-w-0 flex-1 justify-start text-left"
										onClick={() => void toggleExpand(rep)}
									>
										<FileText className="size-basalt-icon-sm shrink-0 text-basalt-accent" />
										<span className="truncate font-semibold">{rep.title || rep.slug}</span>
									</Button>
									<div className="flex flex-wrap items-center gap-basalt-space-sm">
										{rep.source ? <Badge tone="info">{rep.source}</Badge> : null}
										<Badge tone="neutral" className="font-basalt-mono tabular-nums">
											rev {rep.revision}
										</Badge>
										<Text size="xs" tone="muted" className="hidden sm:inline">
											{updatedLabel}
										</Text>
										<Button
											size="icon-sm"
											variant="ghost"
											icon={<Copy />}
											aria-label={t(
												`复制报告 ${rep.title || rep.slug}`,
												`Copy ${rep.title || rep.slug}`,
											)}
											onClick={() => void handleCopy(rep)}
										/>
										<Button
											size="icon-sm"
											variant="ghost"
											icon={<Trash2 />}
											loading={deletingSlug === rep.slug}
											data-testid={`external-report-delete-${rep.slug}`}
											aria-label={t(
												`删除报告 ${rep.title || rep.slug}`,
												`Delete ${rep.title || rep.slug}`,
											)}
											onClick={() => void handleDelete(rep)}
										/>
									</div>
								</div>

								{expanded ? (
									<div
										className="mt-basalt-space-sm border-t border-basalt-border/60 pt-basalt-space-sm"
										data-testid={`external-report-body-${rep.slug}`}
									>
										{isLoading ? (
											<div className="flex items-center gap-basalt-space-sm py-3 text-basalt-xs text-basalt-muted-foreground">
												<Spinner />
												{t('正在加载报告正文…', 'Loading report body…')}
											</div>
										) : loaded ? (
											<MarkdownContent content={loaded.content} />
										) : null}
									</div>
								) : null}
							</LayerCard>
						)
					})}
				</div>
			</SectionRule>
		</section>
	)
}
