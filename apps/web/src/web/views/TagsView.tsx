import { Button, Input, Toolbar, ToolbarTitle } from 'glisse'
import { ArrowDown, ArrowUp, Check, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import {
	type MeetingSummary,
	TAG_COLORS,
	type TagColor,
	type WorkspaceTag,
} from '../../shared/types.ts'

const COLOR_LABELS: Record<TagColor, string> = {
	rose: '草莓粉',
	peach: '蜜桃橙',
	amber: '柠檬黄',
	mint: '薄荷绿',
	sky: '天空蓝',
	lavender: '薰衣草',
	lilac: '丁香紫',
	coral: '珊瑚红',
}

interface TagsViewProps {
	tags: readonly WorkspaceTag[]
	meetings: readonly MeetingSummary[]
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
	onCreateTag,
	onUpdateTag,
	onReorderTags,
	onDeleteTag,
	onFilterByTag,
	notify,
}: TagsViewProps) {
	const [nameDraft, setNameDraft] = useState('')
	const [colorDraft, setColorDraft] = useState<TagColor>(
		() => TAG_COLORS[tags.length % TAG_COLORS.length] ?? 'rose',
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
			setColorDraft(TAG_COLORS[(tags.length + 1) % TAG_COLORS.length] ?? 'rose')
			notify(`已创建标签「${created.name}」`)
		} catch (err) {
			notify(`创建失败：${(err as Error).message}`)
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
			notify(`已更新标签「${updated.name}」`)
		} catch (err) {
			notify(`更新失败：${(err as Error).message}`)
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

	return (
		<section className="view tags-view">
			<Toolbar
				className="bar"
				items={[
					<ToolbarTitle
						key="t"
						title="标签管理"
						subtitle={`${tags.length} 个共享标签 · 固定排序 · AI 总结时自动从此范围匹配`}
					/>,
				]}
			/>

			<div className="tags-page">
				<section className="panel tags-card">
					<header className="tags-card-head">
						<div>
							<h3>新建标签</h3>
							<p className="dim">
								选择名称与糖果色，跨所有会议共享，会议结束时 Roso 会自动匹配已有标签
							</p>
						</div>
					</header>

					<form className="tags-create-form" onSubmit={(e) => void handleCreate(e)}>
						<div className="tags-create-row">
							<Input
								aria-label="新标签名称"
								placeholder="例如：架构评审、周会、客户访谈、招聘…"
								value={nameDraft}
								onValueChange={setNameDraft}
								maxLength={32}
							/>
							<span className="tag-pill tags-preview-pill" data-color={colorDraft}>
								<span className="tag-dot" aria-hidden="true" />
								<span>{nameDraft.trim() || '标签预览'}</span>
							</span>
							<Button
								variant="filled"
								type="submit"
								icon={<Plus />}
								loading={creating}
								disabled={!nameDraft.trim()}
							>
								添加标签
							</Button>
						</div>

						<div className="tags-palette-row">
							<span className="tags-palette-label">糖果色</span>
							<fieldset className="candy-swatches tags-swatches" aria-label="选择标签颜色">
								{TAG_COLORS.map((color) => (
									<button
										key={color}
										type="button"
										aria-pressed={colorDraft === color}
										aria-label={`糖果色 ${color}`}
										title={COLOR_LABELS[color]}
										className={`candy-swatch ${colorDraft === color ? 'active' : ''}`}
										data-color={color}
										onClick={() => setColorDraft(color)}
									/>
								))}
							</fieldset>
						</div>
					</form>
				</section>

				<section className="panel tags-card">
					<header className="tags-card-head">
						<div>
							<h3>全部标签</h3>
							<p className="dim">按下方固定顺序在会议库顶部筛选栏与会议卡片中展示</p>
						</div>
					</header>

					{tags.length === 0 ? (
						<div className="tags-empty-state">
							<p>还没有任何标签</p>
							<span className="dim">在上方输入名称并挑选一个糖果色即可创建</span>
						</div>
					) : (
						<ul className="tags-manage-list">
							{tags.map((tag, index) => {
								const count = meetings.filter((m) => m.tagIds.includes(tag.id)).length
								const isEditing = editingId === tag.id
								return (
									<li key={tag.id} className={`tags-manage-row ${isEditing ? 'editing' : ''}`}>
										<div className="tags-order-btns">
											<Button
												size="sm"
												icon={<ArrowUp />}
												aria-label={`上移 ${tag.name}`}
												disabled={index === 0}
												onClick={() => void moveTag(index, -1)}
											/>
											<Button
												size="sm"
												icon={<ArrowDown />}
												aria-label={`下移 ${tag.name}`}
												disabled={index === tags.length - 1}
												onClick={() => void moveTag(index, 1)}
											/>
										</div>

										{isEditing ? (
											<div className="tags-edit-inline">
												<Input
													size="sm"
													aria-label="编辑标签名称"
													value={editName}
													onValueChange={setEditName}
													maxLength={32}
													onKeyDown={(event) => {
														if (event.key === 'Enter') {
															event.preventDefault()
															void handleSaveEdit(tag.id)
														} else if (event.key === 'Escape') {
															setEditingId(null)
														}
													}}
												/>
												<fieldset
													className="candy-swatches tags-swatches"
													aria-label="编辑标签颜色"
												>
													{TAG_COLORS.map((color) => (
														<button
															key={color}
															type="button"
															aria-pressed={editColor === color}
															aria-label={`糖果色 ${color}`}
															title={COLOR_LABELS[color]}
															className={`candy-swatch ${editColor === color ? 'active' : ''}`}
															data-color={color}
															onClick={() => setEditColor(color)}
														/>
													))}
												</fieldset>
												<div className="tags-row-actions">
													<Button
														size="sm"
														variant="filled"
														icon={<Check />}
														aria-label="保存标签修改"
														loading={savingEdit}
														disabled={!editName.trim()}
														onClick={() => void handleSaveEdit(tag.id)}
													>
														保存
													</Button>
													<Button
														size="sm"
														icon={<X />}
														aria-label="取消编辑标签"
														onClick={() => setEditingId(null)}
													>
														取消
													</Button>
												</div>
											</div>
										) : (
											<>
												<div className="tags-manage-main">
													<span className="tag-pill" data-color={tag.color}>
														<span className="tag-dot" aria-hidden="true" />
														<span>{tag.name}</span>
													</span>
													<span className="tags-color-name dim">{COLOR_LABELS[tag.color]}</span>
												</div>

												<button
													type="button"
													className="tags-count-link mono"
													onClick={() => onFilterByTag(tag.id)}
													title={`在会议库中筛选「${tag.name}」`}
												>
													{count} 场会议
												</button>

												<div className="tags-row-actions">
													<Button
														size="sm"
														icon={<Pencil />}
														aria-label={`编辑标签 ${tag.name}`}
														onClick={() => startEdit(tag)}
													>
														编辑
													</Button>
													<Button
														size="sm"
														icon={<Trash2 />}
														aria-label={`删除标签 ${tag.name}`}
														onClick={() =>
															void onDeleteTag(tag.id).then(() =>
																notify(`已删除标签「${tag.name}」`),
															)
														}
													>
														删除
													</Button>
												</div>
											</>
										)}
									</li>
								)
							})}
						</ul>
					)}
				</section>
			</div>
		</section>
	)
}
