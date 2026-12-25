import { Badge, Button, Field, Input, LayerCard, Text, Toolbar } from '@nocoo/basalt'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import { TagBadge } from '@nocoo/basalt/components/tag-badge'
import { TagColorPicker } from '@nocoo/basalt/components/tag-color-picker'
import {
	ArrowDown,
	ArrowUp,
	Check,
	Layers,
	Pencil,
	Plus,
	Tags,
	Trash2,
	X,
} from '@nocoo/basalt/icons'
import { useState } from 'react'
import {
	type MeetingSeries,
	type MeetingSummary,
	TAG_COLORS,
	type TagColor,
	type WorkspaceTag,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'

const COLOR_LABELS_ZH: Record<TagColor, string> = {
	rose: '草莓粉',
	amber: '柠檬黄',
	teal: '青瓷绿',
	blue: '晴空蓝',
	violet: '紫罗兰',
	slate: '岩板灰',
	success: '翠绿',
	warning: '琥珀',
	danger: '朱红',
	info: '蔚蓝',
}

const COLOR_LABELS_EN: Record<TagColor, string> = {
	rose: 'Rose',
	amber: 'Amber',
	teal: 'Teal',
	blue: 'Sky Blue',
	violet: 'Violet',
	slate: 'Slate',
	success: 'Emerald',
	warning: 'Gold',
	danger: 'Crimson',
	info: 'Azure',
}

interface TagsViewProps {
	tags: readonly WorkspaceTag[]
	series: readonly MeetingSeries[]
	meetings: readonly MeetingSummary[]
	cloudSyncConnected?: boolean
	onCreateTag: (input: { name: string; color?: TagColor }) => Promise<WorkspaceTag>
	onUpdateTag: (tagId: string, patch: { name?: string; color?: TagColor }) => Promise<WorkspaceTag>
	onReorderTags: (ids: string[]) => Promise<void>
	onDeleteTag: (tagId: string) => Promise<void>
	onCreateSeries: (
		input: string | { name: string; color?: TagColor; description?: string },
	) => Promise<MeetingSeries>
	onUpdateSeries: (
		seriesId: string,
		patch: { name?: string; color?: TagColor; description?: string },
	) => Promise<MeetingSeries>
	onDeleteSeries: (seriesId: string) => Promise<void>
	onFilterByTag: (tagId: string) => void
	onFilterBySeries: (seriesId: string) => void
	notify: (text: string) => void
}

export function TagsView({
	tags,
	series,
	meetings,
	cloudSyncConnected = false,
	onCreateTag,
	onUpdateTag,
	onReorderTags,
	onDeleteTag,
	onCreateSeries,
	onUpdateSeries,
	onDeleteSeries,
	onFilterByTag,
	onFilterBySeries,
	notify,
}: TagsViewProps) {
	const { locale, t } = useI18n()
	const colorLabels = locale === 'en' ? COLOR_LABELS_EN : COLOR_LABELS_ZH
	const [nameDraft, setNameDraft] = useState('')
	const [colorDraft, setColorDraft] = useState<TagColor>(
		() => TAG_COLORS[tags.length % 6] ?? 'rose',
	)
	const [creating, setCreating] = useState(false)

	const [editingId, setEditingId] = useState<string | null>(null)
	const [editName, setEditName] = useState('')
	const [editColor, setEditColor] = useState<TagColor>('rose')
	const [savingEdit, setSavingEdit] = useState(false)

	const [seriesDraft, setSeriesDraft] = useState('')
	const [seriesColorDraft, setSeriesColorDraft] = useState<TagColor>(
		() => TAG_COLORS[series.length % TAG_COLORS.length] ?? 'violet',
	)
	const [seriesDescDraft, setSeriesDescDraft] = useState('')
	const [creatingSeries, setCreatingSeries] = useState(false)

	const [editingSeriesId, setEditingSeriesId] = useState<string | null>(null)
	const [editSeriesName, setEditSeriesName] = useState('')
	const [editSeriesColor, setEditSeriesColor] = useState<TagColor>('violet')
	const [editSeriesDesc, setEditSeriesDesc] = useState('')
	const [savingSeriesEdit, setSavingSeriesEdit] = useState(false)
	const [seriesQuery, setSeriesQuery] = useState('')

	const handleCreateSeries = async (event: React.FormEvent) => {
		event.preventDefault()
		const clean = seriesDraft.trim()
		if (!clean || creatingSeries) return
		setCreatingSeries(true)
		try {
			const created = await onCreateSeries({
				name: clean,
				color: seriesColorDraft,
				description: seriesDescDraft.trim() || undefined,
			})
			setSeriesDraft('')
			setSeriesDescDraft('')
			setSeriesColorDraft(TAG_COLORS[(series.length + 1) % TAG_COLORS.length] ?? 'violet')
			notify(t(`已创建系列「${created.name}」`, `Created series "${created.name}"`))
		} catch (err) {
			notify(`${t('创建失败：', 'Create failed: ')}${(err as Error).message}`)
		} finally {
			setCreatingSeries(false)
		}
	}

	const startEditSeries = (item: MeetingSeries) => {
		setEditingSeriesId(item.id)
		setEditSeriesName(item.name)
		setEditSeriesColor(item.color)
		setEditSeriesDesc(item.description)
	}

	const handleSaveSeriesEdit = async (seriesId: string) => {
		const clean = editSeriesName.trim()
		if (!clean || savingSeriesEdit) return
		setSavingSeriesEdit(true)
		try {
			const updated = await onUpdateSeries(seriesId, {
				name: clean,
				color: editSeriesColor,
				description: editSeriesDesc.trim(),
			})
			setEditingSeriesId(null)
			notify(t(`已更新系列「${updated.name}」`, `Updated series "${updated.name}"`))
		} catch (err) {
			notify(`${t('更新失败：', 'Update failed: ')}${(err as Error).message}`)
		} finally {
			setSavingSeriesEdit(false)
		}
	}

	const handleCreate = async (event: React.FormEvent) => {
		event.preventDefault()
		const clean = nameDraft.trim()
		if (!clean || creating) return
		setCreating(true)
		try {
			const created = await onCreateTag({ name: clean, color: colorDraft })
			setNameDraft('')
			setColorDraft(TAG_COLORS[(tags.length + 1) % 6] ?? 'rose')
			notify(t(`已创建标签「${created.name}」`, `Created tag "${created.name}"`))
		} catch (err) {
			notify(`${t('创建失败：', 'Create failed: ')}${(err as Error).message}`)
		} finally {
			setCreating(false)
		}
	}

	const startEdit = (tag: WorkspaceTag) => {
		setEditingId(tag.id)
		setEditName(tag.name)
		setEditColor(tag.color)
	}

	const handleSaveEdit = async (tagId: string) => {
		const clean = editName.trim()
		if (!clean || savingEdit) return
		setSavingEdit(true)
		try {
			const updated = await onUpdateTag(tagId, { name: clean, color: editColor })
			setEditingId(null)
			notify(t(`已更新标签「${updated.name}」`, `Updated tag "${updated.name}"`))
		} catch (err) {
			notify(`${t('更新失败：', 'Update failed: ')}${(err as Error).message}`)
		} finally {
			setSavingEdit(false)
		}
	}

	const moveTag = async (index: number, delta: -1 | 1) => {
		const target = index + delta
		if (target < 0 || target >= tags.length) return
		const next = [...tags]
		const [moved] = next.splice(index, 1)
		if (!moved) return
		next.splice(target, 0, moved)
		await onReorderTags(next.map((t) => t.id))
	}

	const headerDescription = cloudSyncConnected
		? t(
				`${tags.length} 个共享标签 · ${series.length} 个会议系列 · 删除标签将同步移除云端记录`,
				`${tags.length} shared tags · ${series.length} meeting series · Deleting a tag also removes it from cloud`,
			)
		: t(
				`${tags.length} 个共享标签 · ${series.length} 个会议系列 · AI 总结时自动匹配标签并延续系列上下文`,
				`${tags.length} shared tags · ${series.length} meeting series · AI auto-tags and links series context`,
			)

	const normalizedSeriesQuery = seriesQuery.trim().toLowerCase()
	const filteredSeries = normalizedSeriesQuery
		? series.filter(
				(item) =>
					item.name.toLowerCase().includes(normalizedSeriesQuery) ||
					(item.description ?? '').toLowerCase().includes(normalizedSeriesQuery),
			)
		: series

	return (
		<div className="w-full max-w-4xl shrink-0 space-y-basalt-layout-lg pb-basalt-layout-lg">
			<PageHeader
				title={t('标签与系列', 'Tags & Series')}
				description={
					<span className="block truncate" title={headerDescription}>
						{headerDescription}
					</span>
				}
			/>

			<SectionRule
				title={t('新建标签', 'New Tag')}
				hint={t(
					'跨所有会议共享，会议结束时 Roso 会自动从已有标签中匹配',
					'Shared across meetings; Rosō auto-assigns from existing tags',
				)}
			>
				<LayerCard>
					<LayerCard.Header>
						<div className="min-w-0 space-y-basalt-space-xs">
							<LayerCard.Title>{t('创建共享标签', 'Create Shared Tag')}</LayerCard.Title>
							<LayerCard.Description>
								{t(
									'输入标签名称并挑选颜色，支持在会议记录与复盘页多选关联。',
									'Pick a name and color to organize and filter meetings.',
								)}
							</LayerCard.Description>
						</div>
					</LayerCard.Header>
					<LayerCard.Body>
						<form className="space-y-basalt-layout" onSubmit={(e) => void handleCreate(e)}>
							<div className="flex flex-wrap items-end gap-basalt-space-lg">
								<Field label={t('新标签名称', 'Tag Name')} className="min-w-60 flex-1">
									<Input
										aria-label={t('新标签名称', 'Tag Name')}
										placeholder={t(
											'例如：架构评审、周会、客户访谈、招聘…',
											'e.g. Architecture, Weekly, Customer, Hiring…',
										)}
										value={nameDraft}
										onChange={(e) => setNameDraft(e.target.value)}
										maxLength={32}
									/>
								</Field>
								<div className="flex items-center gap-basalt-space-md">
									<TagBadge
										name={nameDraft.trim() || t('标签预览', 'Preview')}
										color={colorDraft}
									/>
									<Button
										type="submit"
										icon={<Plus />}
										loading={creating}
										disabled={!nameDraft.trim()}
										className="shrink-0 whitespace-nowrap"
									>
										{t('添加标签', 'Add Tag')}
									</Button>
								</div>
							</div>

							<Field label={t('标签颜色', 'Color')}>
								<TagColorPicker
									label={t('选择标签颜色', 'Pick tag color')}
									value={colorDraft}
									onValueChange={setColorDraft}
									labels={colorLabels}
								/>
							</Field>
						</form>
					</LayerCard.Body>
				</LayerCard>
			</SectionRule>

			<SectionRule
				title={t('全部标签', 'All Tags')}
				hint={t(
					'按固定顺序在会议记录顶部筛选栏与会议卡片中展示',
					'Shown in this exact order in the filter bar and meeting cards',
				)}
			>
				<LayerCard>
					{tags.length === 0 ? (
						<LayerCard.Body className="flex min-h-56 items-center justify-center">
							<Empty
								icon={<Tags />}
								title={t('还没有任何标签', 'No tags yet')}
								description={t(
									'在上方输入名称并挑选颜色即可创建首个共享标签。',
									'Enter a name and color above to create your first shared tag.',
								)}
							/>
						</LayerCard.Body>
					) : (
						<>
							<LayerCard.Header>
								<LayerCard.Title>{t('固定排序与编辑', 'Order & Edit')}</LayerCard.Title>
							</LayerCard.Header>
							<LayerCard.Body>
								<ul className="divide-y divide-basalt-border">
									{tags.map((tag, index) => {
										const count = meetings.filter((m) => m.tagIds.includes(tag.id)).length
										const isEditing = editingId === tag.id
										return (
											<li
												key={tag.id}
												className="flex flex-wrap items-center justify-between gap-basalt-space-md py-basalt-space-md first:pt-0 last:pb-0"
											>
												<Toolbar aria-label={t(`调整 ${tag.name} 顺序`, `Reorder ${tag.name}`)}>
													<Toolbar.Button
														icon={<ArrowUp />}
														aria-label={t(`上移 ${tag.name}`, `Move ${tag.name} up`)}
														disabled={index === 0}
														onClick={() => void moveTag(index, -1)}
													/>
													<Toolbar.Button
														icon={<ArrowDown />}
														aria-label={t(`下移 ${tag.name}`, `Move ${tag.name} down`)}
														disabled={index === tags.length - 1}
														onClick={() => void moveTag(index, 1)}
													/>
												</Toolbar>

												{isEditing ? (
													<div className="flex min-w-0 flex-1 flex-col gap-basalt-space-md">
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
															<Input
																aria-label={t('编辑标签名称', 'Edit tag name')}
																value={editName}
																onChange={(e) => setEditName(e.target.value)}
																maxLength={32}
																className="max-w-xs min-w-40 flex-1"
																onKeyDown={(event) => {
																	if (event.key === 'Enter') {
																		event.preventDefault()
																		void handleSaveEdit(tag.id)
																	} else if (event.key === 'Escape') {
																		setEditingId(null)
																	}
																}}
															/>
															<Button
																icon={<Check />}
																aria-label={t('保存标签修改', 'Save tag')}
																loading={savingEdit}
																disabled={!editName.trim()}
																className="shrink-0 whitespace-nowrap"
																onClick={() => void handleSaveEdit(tag.id)}
															>
																{t('保存', 'Save')}
															</Button>
															<Button
																variant="outline"
																icon={<X />}
																aria-label={t('取消编辑标签', 'Cancel edit')}
																className="shrink-0 whitespace-nowrap"
																onClick={() => setEditingId(null)}
															>
																{t('取消', 'Cancel')}
															</Button>
														</div>
														<TagColorPicker
															label={t('编辑标签颜色', 'Edit tag color')}
															value={editColor}
															onValueChange={setEditColor}
															labels={colorLabels}
														/>
													</div>
												) : (
													<>
														<div className="flex min-w-0 flex-1 items-center gap-basalt-space-md">
															<TagBadge name={tag.name} color={tag.color} />
															<Text size="sm" tone="muted">
																{colorLabels[tag.color]}
															</Text>
														</div>

														<div className="flex shrink-0 items-center gap-basalt-space-md">
															<Button
																variant="ghost"
																className="shrink-0 whitespace-nowrap font-basalt-mono tabular-nums"
																onClick={() => onFilterByTag(tag.id)}
																title={t(
																	`在会议记录中筛选「${tag.name}」`,
																	`Filter by "${tag.name}"`,
																)}
															>
																{t(`${count} 场会议`, `${count} meetings`)}
															</Button>
															<Button
																variant="outline"
																icon={<Pencil />}
																aria-label={t(`编辑标签 ${tag.name}`, `Edit tag ${tag.name}`)}
																className="shrink-0 whitespace-nowrap"
																onClick={() => startEdit(tag)}
															>
																{t('编辑', 'Edit')}
															</Button>
															<Button
																variant="outline"
																icon={<Trash2 />}
																aria-label={t(`删除标签 ${tag.name}`, `Delete tag ${tag.name}`)}
																className="shrink-0 whitespace-nowrap"
																onClick={() =>
																	void onDeleteTag(tag.id).then(() =>
																		notify(
																			t(`已删除标签「${tag.name}」`, `Deleted tag "${tag.name}"`),
																		),
																	)
																}
															>
																{t('删除', 'Delete')}
															</Button>
														</div>
													</>
												)}
											</li>
										)
									})}
								</ul>
							</LayerCard.Body>
						</>
					)}
				</LayerCard>
			</SectionRule>

			<SectionRule
				title={t('会议系列', 'Meeting Series')}
				hint={t(
					'同一系列的例会与专题会可连续追踪行动待办并共享上下文',
					'Group recurring meetings to track actions and share context across sessions',
				)}
			>
				<LayerCard>
					<LayerCard.Header divided>
						<form
							className="flex w-full flex-col gap-basalt-space-md"
							onSubmit={(e) => void handleCreateSeries(e)}
						>
							<div className="flex flex-wrap items-center gap-basalt-space-md">
								<Input
									aria-label={t('新会议系列名称', 'New meeting series name')}
									placeholder={t(
										'例如：周会同步、架构评审双周会、Q1 冲刺…',
										'e.g. Weekly Sync, Architecture Biweekly, Q1 Sprint…',
									)}
									value={seriesDraft}
									onChange={(e) => setSeriesDraft(e.target.value)}
									maxLength={80}
									className="min-w-52 flex-1"
								/>
								<Input
									aria-label={t('新会议系列说明', 'New meeting series description')}
									placeholder={t('系列说明（可选）', 'Series description (optional)')}
									value={seriesDescDraft}
									onChange={(e) => setSeriesDescDraft(e.target.value)}
									maxLength={300}
									className="min-w-48 flex-1"
								/>
								<Button
									type="submit"
									variant="outline"
									icon={<Plus />}
									loading={creatingSeries}
									disabled={!seriesDraft.trim()}
									className="shrink-0 whitespace-nowrap"
								>
									{t('新建系列', 'New Series')}
								</Button>
							</div>
							<TagColorPicker
								label={t('新会议系列配色', 'New series color')}
								colors={TAG_COLORS}
								value={seriesColorDraft}
								onValueChange={setSeriesColorDraft}
								labels={colorLabels}
							/>
						</form>
					</LayerCard.Header>
					{series.length === 0 ? (
						<LayerCard.Body className="flex min-h-40 items-center justify-center">
							<Empty
								size="sm"
								icon={<Layers />}
								title={t('还没有会议系列', 'No meeting series yet')}
								description={t(
									'在上方创建一个系列，或通过 MCP 同步周期例会时自动归组。',
									'Create a series above or let MCP group recurring meetings automatically.',
								)}
							/>
						</LayerCard.Body>
					) : (
						<LayerCard.Body className="space-y-basalt-space-md">
							{series.length > 8 ? (
								<div className="flex items-center gap-basalt-space-sm">
									<Input
										size="sm"
										aria-label={t('搜索会议系列', 'Search meeting series')}
										placeholder={t(
											`搜索 ${series.length} 个会议系列…`,
											`Filter ${series.length} meeting series…`,
										)}
										value={seriesQuery}
										onChange={(e) => setSeriesQuery(e.target.value)}
										className="max-w-sm flex-1"
									/>
									{seriesQuery.trim() ? (
										<Button size="sm" variant="ghost" onClick={() => setSeriesQuery('')}>
											{t('清除', 'Clear')}
										</Button>
									) : null}
								</div>
							) : null}
							{filteredSeries.length === 0 ? (
								<Empty
									size="sm"
									icon={<Layers />}
									title={t('未找到匹配的会议系列', 'No matching series')}
									description={t(
										'试试调整搜索关键词，或清空筛选查看全部系列。',
										'Try a different keyword or clear the search filter.',
									)}
								/>
							) : (
								<ul className="divide-y divide-basalt-border">
									{filteredSeries.map((item) => {
										const count = meetings.filter((m) => m.seriesId === item.id).length
										const isEditing = editingSeriesId === item.id
										return (
											<li
												key={item.id}
												data-testid="series-list-item"
												className="flex flex-wrap items-center justify-between gap-basalt-space-md py-basalt-space-md first:pt-0 last:pb-0"
											>
												{isEditing ? (
													<div className="flex w-full flex-col gap-basalt-space-md">
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
															<Input
																aria-label={t('编辑系列名称', 'Edit series name')}
																value={editSeriesName}
																onChange={(e) => setEditSeriesName(e.target.value)}
																maxLength={80}
																className="min-w-44 flex-1"
															/>
															<Input
																aria-label={t('编辑系列说明', 'Edit series description')}
																placeholder={t('系列说明（可选）', 'Description (optional)')}
																value={editSeriesDesc}
																onChange={(e) => setEditSeriesDesc(e.target.value)}
																maxLength={300}
																className="min-w-48 flex-1"
															/>
															<Button
																size="sm"
																icon={<Check />}
																loading={savingSeriesEdit}
																disabled={!editSeriesName.trim()}
																onClick={() => void handleSaveSeriesEdit(item.id)}
															>
																{t('保存', 'Save')}
															</Button>
															<Button
																size="sm"
																variant="ghost"
																icon={<X />}
																onClick={() => setEditingSeriesId(null)}
															>
																{t('取消', 'Cancel')}
															</Button>
														</div>
														<TagColorPicker
															label={t('编辑系列配色', 'Edit series color')}
															colors={TAG_COLORS}
															value={editSeriesColor}
															onValueChange={setEditSeriesColor}
															labels={colorLabels}
														/>
													</div>
												) : (
													<>
														<div className="flex min-w-0 flex-1 items-center gap-basalt-space-md">
															<span
																className="roso-series-pill shrink-0"
																data-series-color={item.color}
															>
																<span className="roso-series-dot" />
																<span>{item.name}</span>
															</span>
															{item.description ? (
																<Text size="xs" tone="muted" className="min-w-0 flex-1 truncate">
																	{item.description}
																</Text>
															) : null}
														</div>
														<div className="flex shrink-0 items-center gap-basalt-space-sm">
															<Badge tone="neutral" className="font-basalt-mono tabular-nums">
																{t(`${count} 场`, `${count}`)}
															</Badge>
															<Button
																size="sm"
																variant="ghost"
																className="shrink-0 whitespace-nowrap"
																onClick={() => onFilterBySeries(item.id)}
															>
																{t('查看会议', 'View Meetings')}
															</Button>
															<Button
																size="sm"
																variant="outline"
																icon={<Pencil />}
																aria-label={t(`编辑系列 ${item.name}`, `Edit series ${item.name}`)}
																onClick={() => startEditSeries(item)}
															>
																{t('编辑', 'Edit')}
															</Button>
															<Button
																size="sm"
																variant="outline"
																icon={<Trash2 />}
																aria-label={t(
																	`删除系列 ${item.name}`,
																	`Delete series ${item.name}`,
																)}
																onClick={() =>
																	void onDeleteSeries(item.id).then(() =>
																		notify(
																			t(
																				`已删除系列「${item.name}」`,
																				`Deleted series "${item.name}"`,
																			),
																		),
																	)
																}
															>
																{t('删除', 'Delete')}
															</Button>
														</div>
													</>
												)}
											</li>
										)
									})}
								</ul>
							)}
						</LayerCard.Body>
					)}
				</LayerCard>
			</SectionRule>
		</div>
	)
}
