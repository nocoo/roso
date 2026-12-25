import {
	Button,
	ConfirmDialog,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Field,
	Input,
	LayerCard,
	Text,
	Textarea,
	toast,
} from '@nocoo/basalt'
import { Empty } from '@nocoo/basalt/components/empty'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import {
	CalendarDays,
	Check,
	GitMerge,
	Mail,
	Pencil,
	Search,
	Sparkles,
	Trash2,
	Upload,
	UserPlus,
	Users,
	X,
} from '@nocoo/basalt/icons'
import { type ChangeEvent, type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import { CANDY_AVATAR_TONES, type CandyAvatarTone, type PersonProfile } from '../../shared/types.ts'
import { PersonAvatar, PersonHoverCard } from '../components/PersonAvatar.tsx'
import { useI18n } from '../i18n.tsx'
import {
	filterPeopleDirectory,
	getCandyToneLabel,
	getPersonSeed,
	hashCandyAvatarTone,
	parseAliasesInput,
} from '../viewmodels/peopleState.ts'
import type {
	UpdatePersonPayload,
	UpsertPersonPayload,
} from '../viewmodels/useMeetingSessionViewModel.ts'

export function PeopleView({
	people,
	focusPersonId,
	onConsumeFocusPerson,
	onUpsertPerson,
	onUpdatePerson,
	onDeletePerson,
	onMergePeople,
	notify,
}: {
	people: readonly PersonProfile[]
	focusPersonId?: string | null
	onConsumeFocusPerson?: () => void
	onUpsertPerson: (input: UpsertPersonPayload) => Promise<PersonProfile>
	onUpdatePerson: (personId: string, patch: UpdatePersonPayload) => Promise<PersonProfile>
	onDeletePerson: (personId: string) => Promise<void>
	onMergePeople: (sourceId: string, targetId: string) => Promise<PersonProfile>
	notify: (message: string) => void
}) {
	const { locale, t } = useI18n()
	const [query, setQuery] = useState('')
	const [dialogMode, setDialogMode] = useState<'create' | 'edit' | null>(null)
	const [editingPerson, setEditingPerson] = useState<PersonProfile | null>(null)
	const [deleteTarget, setDeleteTarget] = useState<PersonProfile | null>(null)
	const [mergeSource, setMergeSource] = useState<PersonProfile | null>(null)
	const [mergeTargetId, setMergeTargetId] = useState<string>('')
	const [busy, setBusy] = useState(false)
	const [highlightedId, setHighlightedId] = useState<string | null>(null)

	useEffect(() => {
		if (!focusPersonId) return
		const hit = people.find((p) => p.id === focusPersonId)
		if (hit) {
			setHighlightedId(hit.id)
			setEditingPerson(hit)
			setDialogMode('edit')
		}
		onConsumeFocusPerson?.()
	}, [focusPersonId, people, onConsumeFocusPerson])

	const filtered = useMemo(() => filterPeopleDirectory(people, query), [people, query])
	const withPhotoCount = useMemo(() => people.filter((p) => Boolean(p.avatar)).length, [people])

	const openCreate = () => {
		setEditingPerson(null)
		setDialogMode('create')
	}

	const openEdit = (person: PersonProfile) => {
		setEditingPerson(person)
		setDialogMode('edit')
	}

	const handleConfirmDelete = async () => {
		if (!deleteTarget || busy) return
		setBusy(true)
		try {
			await onDeletePerson(deleteTarget.id)
			notify(t(`已从人物目录移除「${deleteTarget.name}」`, `Removed "${deleteTarget.name}"`))
			setDeleteTarget(null)
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('删除失败', 'Delete failed'))
		} finally {
			setBusy(false)
		}
	}

	const handleConfirmMerge = async () => {
		if (!mergeSource || !mergeTargetId || busy) return
		setBusy(true)
		try {
			const merged = await onMergePeople(mergeSource.id, mergeTargetId)
			notify(
				t(
					`已将「${mergeSource.name}」合并到「${merged.name}」`,
					`Merged "${mergeSource.name}" into "${merged.name}"`,
				),
			)
			setMergeSource(null)
			setMergeTargetId('')
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('合并失败', 'Merge failed'))
		} finally {
			setBusy(false)
		}
	}

	return (
		<div className="roso-view-split" data-testid="people-view">
			<PageHeader
				title={t('人物目录', 'People Directory')}
				description={t(
					`共 ${people.length} 位参会人（${withPhotoCount} 位已配照片头像）· 跨会议自动复用档案、头像与糖果色标识`,
					`${people.length} people (${withPhotoCount} with photo avatars) · Shared profiles, avatars & candy badges across meetings`,
				)}
				actions={
					<Button
						icon={<UserPlus />}
						data-testid="new-person-btn"
						className="shrink-0 whitespace-nowrap"
						onClick={openCreate}
					>
						{t('新建人物', 'Add Person')}
					</Button>
				}
			/>

			<div className="flex flex-wrap items-center gap-basalt-space-sm">
				<div className="relative min-w-56 flex-1 max-w-md">
					<Search className="pointer-events-none absolute top-1/2 left-3 size-basalt-icon-sm -translate-y-1/2 text-basalt-muted-foreground" />
					<Input
						aria-label={t('搜索人物目录', 'Search people directory')}
						data-testid="people-search-input"
						placeholder={t(
							'按姓名、别名、职位、邮箱或背景筛选…',
							'Filter by name, alias, title, email, or background…',
						)}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						className="pl-9"
					/>
				</div>
				{query ? (
					<Button size="sm" variant="ghost" icon={<X />} onClick={() => setQuery('')}>
						{t('清空', 'Clear')}
					</Button>
				) : null}
			</div>

			<div
				className="roso-split-scroll -mx-3 -mt-1.5 px-3 pt-1.5 pb-basalt-layout"
				data-testid="people-scroll-body"
			>
				{people.length === 0 ? (
					<LayerCard className="flex min-h-72 items-center justify-center">
						<Empty
							icon={<Users />}
							title={t('人物目录暂无记录', 'No people yet')}
							description={t(
								'日程与 MCP 注入的参会人会自动沉淀到这里；也可手动新建人物并上传头像，所有会议与实时发言自动复用。',
								'Attendees from schedules and MCP sync are automatically saved here. Add people manually or upload avatars to reuse across every meeting.',
							)}
							action={
								<Button icon={<UserPlus />} onClick={openCreate}>
									{t('新建第一位人物', 'Add First Person')}
								</Button>
							}
						/>
					</LayerCard>
				) : filtered.length === 0 ? (
					<LayerCard className="flex min-h-56 items-center justify-center">
						<Empty
							size="sm"
							icon={<Search />}
							title={t(`未找到匹配「${query}」的人物`, `No people matching "${query}"`)}
							description={t(
								'试试姓名、别名、职位或邮箱关键词。',
								'Try searching by name, alias, title, or email.',
							)}
							action={
								<Button size="sm" variant="outline" onClick={() => setQuery('')}>
									{t('查看全部', 'Show All')}
								</Button>
							}
						/>
					</LayerCard>
				) : (
					<div
						className="grid grid-cols-1 gap-basalt-layout sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
						data-testid="people-grid"
					>
						{filtered.map((person) => {
							const tone = hashCandyAvatarTone(getPersonSeed(person), person.color)
							const isHighlighted = highlightedId === person.id
							return (
								<LayerCard
									key={person.id}
									padding="none"
									data-testid="person-directory-card"
									data-person-id={person.id}
									className={`group flex flex-col justify-between gap-basalt-layout-sm p-basalt-layout transition-shadow ${
										isHighlighted ? 'ring-2 ring-basalt-link' : ''
									}`}
								>
									<div className="space-y-basalt-space-lg">
										<div className="flex items-start gap-basalt-layout-sm">
											<PersonHoverCard person={person}>
												<button
													type="button"
													className="shrink-0 rounded-full focus:outline-none"
													onClick={() => openEdit(person)}
												>
													<PersonAvatar
														name={person.name}
														avatar={person.avatar}
														personId={person.id}
														email={person.email}
														color={person.color}
														size="md"
													/>
												</button>
											</PersonHoverCard>

											<div className="min-w-0 flex-1 space-y-basalt-space-xs">
												<div className="flex items-center gap-basalt-space-md">
													<Text size="sm" bold className="truncate leading-tight">
														{person.name}
													</Text>
													<span
														data-candy-tone={tone}
														title={getCandyToneLabel(tone, locale)}
														className="roso-candy-swatch inline-block size-2 shrink-0 rounded-full"
													/>
												</div>
												{person.title ? (
													<Text
														size="xs"
														tone="muted"
														className="block truncate leading-snug font-medium"
													>
														{person.title}
													</Text>
												) : null}
												{person.aliases.length > 0 ? (
													<Text size="xs" tone="muted" className="block truncate leading-snug">
														{t('别名', 'Also')}: {person.aliases.join(' · ')}
													</Text>
												) : null}
											</div>
										</div>

										{person.background ? (
											<Text size="xs" tone="muted" className="line-clamp-2 block leading-snug">
												{person.background}
											</Text>
										) : null}
									</div>

									<div className="flex items-center justify-between gap-basalt-space-lg border-t border-basalt-border/60 pt-basalt-space-lg">
										<div className="flex min-w-0 items-center gap-basalt-space-lg text-basalt-xs text-basalt-muted-foreground">
											<span className="inline-flex shrink-0 items-center gap-basalt-space-sm whitespace-nowrap font-basalt-mono tabular-nums">
												<CalendarDays className="size-3 shrink-0" />
												{t(`${person.meetingCount ?? 0} 场`, `${person.meetingCount ?? 0} mtgs`)}
											</span>
											{person.email ? (
												<span
													title={person.email}
													className="inline-flex min-w-0 items-center gap-basalt-space-sm truncate font-basalt-mono"
												>
													<Mail className="size-3 shrink-0" />
													<span className="truncate">{person.email}</span>
												</span>
											) : null}
										</div>

										<div className="-my-basalt-space-md -mr-basalt-space-lg flex shrink-0 items-center">
											<Button
												size="icon-sm"
												variant="ghost"
												icon={<Pencil />}
												aria-label={t(`编辑 ${person.name}`, `Edit ${person.name}`)}
												data-testid="edit-person-btn"
												onClick={() => openEdit(person)}
											/>
											{people.length > 1 ? (
												<Button
													size="icon-sm"
													variant="ghost"
													icon={<GitMerge />}
													aria-label={t(`合并 ${person.name}`, `Merge ${person.name}`)}
													title={t('合并重复人物', 'Merge duplicate person')}
													onClick={() => {
														setMergeSource(person)
														const firstOther = people.find((p) => p.id !== person.id)
														setMergeTargetId(firstOther?.id ?? '')
													}}
												/>
											) : null}
											<Button
												size="icon-sm"
												variant="ghost"
												icon={<Trash2 />}
												aria-label={t(`删除 ${person.name}`, `Delete ${person.name}`)}
												className="text-basalt-muted-foreground hover:text-basalt-danger"
												onClick={() => setDeleteTarget(person)}
											/>
										</div>
									</div>
								</LayerCard>
							)
						})}
					</div>
				)}
			</div>

			<PersonEditorDialog
				open={dialogMode !== null}
				mode={dialogMode ?? 'create'}
				person={dialogMode === 'edit' ? editingPerson : null}
				onOpenChange={(open) => {
					if (!open) {
						setDialogMode(null)
						setEditingPerson(null)
					}
				}}
				onSave={async (payload) => {
					if (dialogMode === 'edit' && editingPerson) {
						const updated = await onUpdatePerson(editingPerson.id, payload)
						notify(t(`已更新「${updated.name}」的档案`, `Updated "${updated.name}"`))
					} else {
						const created = await onUpsertPerson({
							name: payload.name ?? '',
							aliases: payload.aliases,
							avatar: payload.avatar,
							avatarBase64: payload.avatarBase64,
							avatarMimeType: payload.avatarMimeType,
							title: payload.title,
							background: payload.background,
							email: payload.email,
							color: payload.color,
						})
						notify(t(`已保存「${created.name}」到人物目录`, `Saved "${created.name}" to directory`))
					}
				}}
			/>

			<Dialog
				open={Boolean(mergeSource)}
				onOpenChange={(open) => {
					if (!open) {
						setMergeSource(null)
						setMergeTargetId('')
					}
				}}
			>
				<DialogContent size="md" closeLabel={t('关闭', 'Close')}>
					<DialogHeader>
						<DialogTitle>{t('合并重复人物', 'Merge Duplicate Person')}</DialogTitle>
						<DialogDescription>
							{mergeSource
								? t(
										`将「${mergeSource.name}」的别名、缺失字段与所有关联会议合并到目标人物，并移除原重复条目。`,
										`Merge "${mergeSource.name}" aliases, missing fields, and linked meetings into the target profile.`,
									)
								: ''}
						</DialogDescription>
					</DialogHeader>
					<Field label={t('合并到目标人物', 'Target Person')}>
						<Select value={mergeTargetId} onValueChange={setMergeTargetId}>
							<SelectTrigger aria-label={t('目标人物', 'Target person')}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{people
									.filter((p) => p.id !== mergeSource?.id)
									.map((p) => (
										<SelectItem key={p.id} value={p.id}>
											{p.name}
											{p.title ? ` · ${p.title}` : ''}
										</SelectItem>
									))}
							</SelectContent>
						</Select>
					</Field>
					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="outline">
								{t('取消', 'Cancel')}
							</Button>
						</DialogClose>
						<Button
							type="button"
							icon={<GitMerge />}
							loading={busy}
							disabled={!mergeTargetId}
							onClick={() => void handleConfirmMerge()}
						>
							{t('确认合并', 'Confirm Merge')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={Boolean(deleteTarget)}
				onOpenChange={(open) => {
					if (!open) setDeleteTarget(null)
				}}
				variant="destructive"
				title={t('移除人物档案？', 'Remove Person Profile?')}
				description={
					deleteTarget
						? t(
								`确定从人物目录移除「${deleteTarget.name}」？已关联的历史会议仍会保留参会人姓名，但不再共享此档案与头像。`,
								`Remove "${deleteTarget.name}" from the directory? Existing meetings keep the attendee name without this shared profile.`,
							)
						: ''
				}
				confirmLabel={t('确认移除', 'Remove')}
				cancelLabel={t('取消', 'Cancel')}
				onConfirm={() => void handleConfirmDelete()}
			/>
		</div>
	)
}

function PersonEditorDialog({
	open,
	mode,
	person,
	onOpenChange,
	onSave,
}: {
	open: boolean
	mode: 'create' | 'edit'
	person: PersonProfile | null
	onOpenChange: (open: boolean) => void
	onSave: (patch: UpdatePersonPayload) => Promise<void>
}) {
	const { locale, t } = useI18n()
	const [name, setName] = useState('')
	const [aliasesRaw, setAliasesRaw] = useState('')
	const [title, setTitle] = useState('')
	const [email, setEmail] = useState('')
	const [background, setBackground] = useState('')
	const [avatarUrl, setAvatarUrl] = useState('')
	const [avatarPreview, setAvatarPreview] = useState<string | undefined>(undefined)
	const [uploadedBase64, setUploadedBase64] = useState<string | undefined>(undefined)
	const [uploadedMime, setUploadedMime] = useState<string | undefined>(undefined)
	const [avatarCleared, setAvatarCleared] = useState(false)
	const [color, setColor] = useState<CandyAvatarTone | null>(null)
	const [submitting, setSubmitting] = useState(false)
	const fileInputRef = useRef<HTMLInputElement>(null)

	useEffect(() => {
		if (!open) return
		if (mode === 'edit' && person) {
			setName(person.name)
			setAliasesRaw(person.aliases.join(', '))
			setTitle(person.title ?? '')
			setEmail(person.email ?? '')
			setBackground(person.background ?? '')
			setAvatarUrl(person.avatar ?? '')
			setAvatarPreview(person.avatar)
			setUploadedBase64(undefined)
			setUploadedMime(undefined)
			setAvatarCleared(false)
			setColor(person.color ?? null)
			return
		}
		setName('')
		setAliasesRaw('')
		setTitle('')
		setEmail('')
		setBackground('')
		setAvatarUrl('')
		setAvatarPreview(undefined)
		setUploadedBase64(undefined)
		setUploadedMime(undefined)
		setAvatarCleared(false)
		setColor(null)
	}, [open, mode, person])

	const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0]
		event.target.value = ''
		if (!file) return
		if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) {
			toast.danger(
				t(
					'仅支持 PNG、JPEG、WebP 或 GIF 图片',
					'Only PNG, JPEG, WebP, or GIF images are supported',
				),
			)
			return
		}
		if (file.size > 2 * 1024 * 1024) {
			toast.danger(t('头像图片不能超过 2 MB', 'Avatar image cannot exceed 2 MB'))
			return
		}
		const reader = new FileReader()
		reader.onload = () => {
			const dataUrl = typeof reader.result === 'string' ? reader.result : ''
			const commaIdx = dataUrl.indexOf(',')
			if (commaIdx < 0) return
			setUploadedBase64(dataUrl.slice(commaIdx + 1))
			setUploadedMime(file.type.toLowerCase())
			setAvatarPreview(dataUrl)
			setAvatarUrl('')
			setAvatarCleared(false)
		}
		reader.readAsDataURL(file)
	}

	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault()
		const cleanName = name.trim()
		if (!cleanName || submitting) return
		setSubmitting(true)
		try {
			const payload: UpdatePersonPayload = {
				name: cleanName,
				aliases: parseAliasesInput(aliasesRaw),
				title: title.trim(),
				email: email.trim(),
				background: background.trim(),
				color,
			}
			if (uploadedBase64) {
				payload.avatarBase64 = uploadedBase64
				payload.avatarMimeType = uploadedMime
			} else if (avatarCleared) {
				payload.avatar = null
			} else if (avatarUrl.trim() !== (person?.avatar ?? '')) {
				payload.avatar = avatarUrl.trim() || null
			}
			await onSave(payload)
			onOpenChange(false)
		} catch (err) {
			toast.danger(err instanceof Error ? err.message : t('保存失败', 'Failed to save person'))
		} finally {
			setSubmitting(false)
		}
	}

	const autoTone = hashCandyAvatarTone(
		getPersonSeed({ personId: person?.id, email, name: name || 'New' }),
		null,
	)

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				size="lg"
				closeLabel={t('关闭', 'Close')}
				data-testid="person-editor-dialog"
				className="max-h-[88vh] overflow-y-auto"
			>
				<form onSubmit={(e) => void handleSubmit(e)} className="space-y-basalt-layout">
					<DialogHeader>
						<DialogTitle>
							{mode === 'edit'
								? t('编辑人物档案', 'Edit Person Profile')
								: t('新建人物', 'Add Person')}
						</DialogTitle>
						<DialogDescription>
							{t(
								'修改头像、职位、背景或糖果色后，所有关联会议与会中身份卡片会自动同步更新。',
								'Avatar, title, background, and candy color automatically sync to linked meetings and live hover cards.',
							)}
						</DialogDescription>
					</DialogHeader>

					<div className="space-y-basalt-space-md">
						<div className="flex flex-wrap items-center gap-basalt-space-md rounded-basalt-md border border-basalt-border/75 bg-basalt-muted/20 p-basalt-space-md">
							<PersonAvatar
								name={name || '?'}
								avatar={avatarCleared ? undefined : avatarPreview || avatarUrl || undefined}
								personId={person?.id}
								email={email}
								color={color}
								size="xl"
							/>
							<div className="min-w-0 flex-1 space-y-1.5">
								<div className="flex flex-wrap items-center gap-basalt-space-xs">
									<input
										ref={fileInputRef}
										type="file"
										accept="image/png,image/jpeg,image/webp,image/gif"
										className="hidden"
										onChange={handleFileChange}
									/>
									<Button
										type="button"
										size="sm"
										variant="outline"
										icon={<Upload />}
										onClick={() => fileInputRef.current?.click()}
									>
										{t('上传图片', 'Upload Photo')}
									</Button>
									{!avatarCleared && (avatarPreview || avatarUrl) ? (
										<Button
											type="button"
											size="sm"
											variant="ghost"
											icon={<X />}
											onClick={() => {
												setAvatarPreview(undefined)
												setAvatarUrl('')
												setUploadedBase64(undefined)
												setUploadedMime(undefined)
												setAvatarCleared(true)
											}}
										>
											{t('恢复糖果头像', 'Use Candy Avatar')}
										</Button>
									) : null}
								</div>
								<Input
									aria-label={t('人物头像 URL', 'Person avatar URL')}
									placeholder={t('或粘贴图片链接 https://...', 'Or paste image URL https://...')}
									value={avatarUrl}
									onChange={(e) => {
										setAvatarUrl(e.target.value)
										setAvatarPreview(e.target.value.trim() || undefined)
										setUploadedBase64(undefined)
										setAvatarCleared(false)
									}}
									className="font-basalt-mono"
								/>
							</div>
						</div>

						<div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2">
							<Field label={t('姓名', 'Name')} required>
								<Input
									aria-label={t('人物姓名', 'Person name')}
									placeholder={t('例如：Scott Wei', 'e.g. Scott Wei')}
									value={name}
									onChange={(e) => setName(e.target.value)}
									required
								/>
							</Field>
							<Field label={t('职位 / Title', 'Title')}>
								<Input
									aria-label={t('人物职位', 'Person title')}
									placeholder={t('例如：Principal PM', 'e.g. Principal PM')}
									value={title}
									onChange={(e) => setTitle(e.target.value)}
								/>
							</Field>
						</div>

						<div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2">
							<Field label={t('邮箱（跨会去重主键）', 'Email (dedup key)')}>
								<Input
									aria-label={t('人物邮箱', 'Person email')}
									placeholder="name@company.com"
									value={email}
									onChange={(e) => setEmail(e.target.value)}
									className="font-basalt-mono"
								/>
							</Field>
							<Field label={t('别名（逗号分隔，便于发言人匹配）', 'Aliases (comma separated)')}>
								<Input
									aria-label={t('人物别名', 'Person aliases')}
									placeholder={t('例如：Pag Wang, 王启宏', 'e.g. Pag Wang, Qihong')}
									value={aliasesRaw}
									onChange={(e) => setAliasesRaw(e.target.value)}
								/>
							</Field>
						</div>

						<Field label={t('背景说明', 'Background')}>
							<Textarea
								rows={3}
								aria-label={t('人物背景', 'Person background')}
								placeholder={t(
									'所在团队、汇报关系、关注方向或个人简介…',
									'Team, reporting line, focus areas, or bio…',
								)}
								value={background}
								onChange={(e) => setBackground(e.target.value)}
							/>
						</Field>

						<Field label={t('默认糖果色头像', 'Candy Avatar Color')}>
							<div className="flex flex-wrap items-center gap-2">
								<button
									type="button"
									onClick={() => setColor(null)}
									className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-basalt-xs font-medium transition-colors ${
										color === null
											? 'border-basalt-link bg-basalt-link/10 text-basalt-link'
											: 'border-basalt-border text-basalt-muted-foreground hover:text-basalt-foreground'
									}`}
								>
									<Sparkles className="size-3" />
									{t(
										`自动 (${getCandyToneLabel(autoTone, locale)})`,
										`Auto (${getCandyToneLabel(autoTone, locale)})`,
									)}
								</button>
								{CANDY_AVATAR_TONES.map((tone) => {
									const selected = color === tone
									return (
										<button
											key={tone}
											type="button"
											data-candy-tone={tone}
											aria-label={getCandyToneLabel(tone, locale)}
											title={getCandyToneLabel(tone, locale)}
											onClick={() => setColor(tone)}
											className={`roso-candy-swatch inline-flex size-7 items-center justify-center rounded-full transition-transform ${
												selected
													? 'scale-110 ring-2 ring-basalt-link ring-offset-1'
													: 'hover:scale-105'
											}`}
										>
											{selected ? <Check className="size-3.5" /> : null}
										</button>
									)
								})}
							</div>
						</Field>
					</div>

					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="outline">
								{t('取消', 'Cancel')}
							</Button>
						</DialogClose>
						<Button type="submit" loading={submitting} data-testid="person-editor-submit-btn">
							{mode === 'edit' ? t('保存档案', 'Save Profile') : t('创建人物', 'Create Person')}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
