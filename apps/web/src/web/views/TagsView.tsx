import { Button, Field, Input, LayerCard, Text, Toolbar } from '@nocoo/basalt'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import { TagBadge } from '@nocoo/basalt/components/tag-badge'
import { TagColorPicker } from '@nocoo/basalt/components/tag-color-picker'
import { ArrowDown, ArrowUp, Check, Pencil, Plus, Tags, Trash2, X } from '@nocoo/basalt/icons'
import { useState } from 'react'
import {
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
	meetings: readonly MeetingSummary[]
	cloudSyncConnected?: boolean
	onCreateTag: (input: { name: string; color?: TagColor }) => Promise<WorkspaceTag>
	onUpdateTag: (tagId: string, patch: { name?: string; color?: TagColor }) => Promise<WorkspaceTag>
	onReorderTags: (ids: string[]) => Promise<void>
	onDeleteTag: (tagId: string) => Promise<void>
	onFilterByTag: (tagId: string) => void
	notify: (text: string) => void
}

export function TagsView({
	tags,
	meetings,
	cloudSyncConnected = false,
	onCreateTag,
	onUpdateTag,
	onReorderTags,
	onDeleteTag,
	onFilterByTag,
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
				`${tags.length} 个共享标签 · 固定排序 · 删除标签将同步移除云端记录（不可仅本地删除）`,
				`${tags.length} shared tags · Fixed order · Deleting a tag also deletes it in cloud (mandatory)`,
			)
		: t(
				`${tags.length} 个共享标签 · 固定排序 · AI 总结时自动从此范围匹配`,
				`${tags.length} shared tags · Fixed order · AI matches from this catalog`,
			)

	return (
		<div className="w-full max-w-4xl space-y-basalt-layout-lg">
			<PageHeader
				title={t('标签管理', 'Tags')}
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
									'输入标签名称并挑选颜色，支持在会议库与复盘页多选关联。',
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
					'按固定顺序在会议库顶部筛选栏与会议卡片中展示',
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
																	`在会议库中筛选「${tag.name}」`,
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
		</div>
	)
}
