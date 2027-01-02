import {
	Badge,
	Button,
	Combobox,
	Input,
	Separator,
	Text,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from '@nocoo/basalt'
import type { ComboboxOption } from '@nocoo/basalt/components/combobox'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { TAG_COLORS as BASALT_TAG_COLORS } from '@nocoo/basalt/components/tag-badge'
import { Toggle } from '@nocoo/basalt/components/toggle'
import { ArrowUp, Check, Plus, X } from '@nocoo/basalt/icons'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveSpeakerToneByKey } from '../mvvm/liveStageViewModel.ts'
import type {
	AudioTrack,
	MeetingSeries,
	RecordingMode,
	TurnParalinguistics,
	UiLocale,
	WorkspaceTag,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import { formatParalinguisticBadge } from '../viewmodels/sessionState.ts'

const NONE_SERIES = '__none__'

export function SeriesPicker({
	value,
	series,
	onChange,
	onCreateSeries,
	size = 'md',
	'aria-label': ariaLabel,
}: {
	value?: string | null
	series: readonly MeetingSeries[]
	onChange: (seriesId: string | null) => void
	onCreateSeries: (name: string) => Promise<MeetingSeries>
	size?: 'sm' | 'md'
	'aria-label'?: string
}) {
	const { t } = useI18n()
	const resolvedAriaLabel = ariaLabel ?? t('所属系列', 'Series')
	const [creating, setCreating] = useState(false)
	const [draft, setDraft] = useState('')
	const [submitting, setSubmitting] = useState(false)

	const handleCreate = async () => {
		const clean = draft.trim()
		if (!clean || submitting) return
		setSubmitting(true)
		try {
			const created = await onCreateSeries(clean)
			onChange(created.id)
			setDraft('')
			setCreating(false)
		} finally {
			setSubmitting(false)
		}
	}

	if (creating) {
		const iconSize = size === 'sm' ? 'icon-sm' : 'icon'
		return (
			<div className="flex min-w-0 flex-1 items-center gap-basalt-space-sm">
				<Input
					size={size}
					aria-label={t('新系列名称', 'New series name')}
					placeholder={t('输入系列名称，回车创建并关联', 'Series name, press Enter to create')}
					value={draft}
					className="min-w-0 flex-1"
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === 'Enter') {
							event.preventDefault()
							void handleCreate()
						} else if (event.key === 'Escape') {
							setCreating(false)
							setDraft('')
						}
					}}
				/>
				<Button
					size={iconSize}
					icon={<Check />}
					aria-label={t('确认创建系列', 'Confirm create series')}
					loading={submitting}
					disabled={!draft.trim()}
					onClick={() => void handleCreate()}
				/>
				<Button
					size={iconSize}
					variant="ghost"
					icon={<X />}
					aria-label={t('取消新建系列', 'Cancel create series')}
					onClick={() => {
						setCreating(false)
						setDraft('')
					}}
				/>
			</div>
		)
	}

	return (
		<div className="flex w-full min-w-0 flex-wrap items-center gap-basalt-space-sm">
			<Select
				value={value || NONE_SERIES}
				onValueChange={(next) => onChange(next === NONE_SERIES ? null : next)}
			>
				<SelectTrigger
					size={size}
					aria-label={resolvedAriaLabel}
					className="min-w-32 flex-1 overflow-hidden [&>span]:truncate"
				>
					<SelectValue placeholder={t('未归属系列', 'No series')} />
				</SelectTrigger>
				<SelectContent className="flex max-h-[min(20rem,calc(var(--radix-select-content-available-height,70dvh)-0.5rem))] w-auto min-w-[var(--radix-select-trigger-width)] max-w-[min(22rem,calc(100vw-2rem))] flex-col [&_[data-radix-select-viewport]]:min-h-0 [&_[data-radix-select-viewport]]:flex-1 [&_[data-radix-select-viewport]]:overflow-y-auto">
					<SelectItem value={NONE_SERIES}>{t('未归属系列', 'No series')}</SelectItem>
					{series.map((s) => (
						<SelectItem key={s.id} value={s.id}>
							<span className="inline-flex min-w-0 items-center gap-2" data-series-color={s.color}>
								<span className="roso-series-dot shrink-0" />
								<span className="truncate">{s.name}</span>
							</span>
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<Button
				size={size}
				variant="outline"
				icon={<Plus />}
				aria-label={t('新建系列', 'New series')}
				onClick={() => setCreating(true)}
			>
				{t('新建系列', 'New Series')}
			</Button>
		</div>
	)
}

export function SeriesFilterCombobox({
	series,
	value,
	onChange,
	size = 'md',
	className,
	'aria-label': ariaLabel,
}: {
	series: readonly MeetingSeries[]
	value: string | null
	onChange: (seriesId: string | null) => void
	size?: 'sm' | 'md'
	className?: string
	'aria-label'?: string
}) {
	const { t } = useI18n()
	const options = useMemo<ComboboxOption[]>(
		() =>
			series.map((s) => ({
				value: s.id,
				label: s.name,
				...(s.description ? { description: s.description } : {}),
				keywords: s.description ? [s.name, s.description] : [s.name],
				leading: (
					<span className="inline-flex items-center" data-series-color={s.color}>
						<span className="roso-series-dot" />
					</span>
				),
			})),
		[series],
	)

	return (
		<Combobox
			size={size}
			label={ariaLabel ?? t('按系列筛选', 'Filter by series')}
			placeholder={t('全部系列', 'All series')}
			searchPlaceholder={t('搜索系列…', 'Search series…')}
			emptyLabel={t('未找到匹配系列', 'No matching series')}
			clearable
			clearLabel={t('清除系列筛选', 'Clear series filter')}
			value={value ?? ''}
			onValueChange={(next) => {
				const selected = typeof next === 'string' ? next : (next[0] ?? '')
				onChange(selected || null)
			}}
			options={options}
			className={className}
		/>
	)
}

export function TagPicker({
	tags,
	selectedIds,
	onChange,
	emptyHint,
}: {
	tags: readonly WorkspaceTag[]
	selectedIds: readonly string[]
	onChange: (nextIds: string[]) => void
	emptyHint?: string
}) {
	const { t } = useI18n()
	const resolvedEmpty =
		emptyHint ?? t('暂无标签 · 前往左侧「标签与系列」新建', 'No tags yet · create in Tags & Series')
	if (tags.length === 0) {
		return (
			<Text tone="muted" size="sm">
				{resolvedEmpty}
			</Text>
		)
	}
	const selectedSet = new Set(selectedIds)
	const toggle = (tagId: string) => {
		const next = new Set(selectedSet)
		if (next.has(tagId)) next.delete(tagId)
		else next.add(tagId)
		onChange(tags.filter((t) => next.has(t.id)).map((t) => t.id))
	}

	return (
		<div className="flex w-full min-w-0 flex-wrap items-center gap-basalt-space-lg">
			{tags.map((tag) => {
				const active = selectedSet.has(tag.id)
				return (
					<Toggle
						key={tag.id}
						size="sm"
						variant="outline"
						pressed={active}
						onPressedChange={() => toggle(tag.id)}
						className="max-w-full whitespace-nowrap gap-basalt-control-gap"
					>
						<span
							aria-hidden="true"
							className={`size-2 shrink-0 rounded-full border ${BASALT_TAG_COLORS[tag.color].className}`}
						/>
						<span className="truncate">{tag.name}</span>
						{active ? <Check className="size-basalt-icon-sm shrink-0" /> : null}
					</Toggle>
				)
			})}
		</div>
	)
}

export const CANDY_SPEAKER_COUNT = 12

export function normalizeSpeakerKey(speaker: string): string {
	return speaker.replace(/\s*\([^)]*\)\s*$/, '').trim() || speaker.trim()
}

export function buildSpeakerOrderMap(
	turns: ReadonlyArray<{ track: AudioTrack; speaker: string }>,
): Map<string, number> {
	const map = new Map<string, number>()
	for (const turn of turns) {
		if (turn.track !== 'remote') continue
		const key = normalizeSpeakerKey(turn.speaker)
		if (key && !map.has(key)) {
			map.set(key, map.size)
		}
	}
	return map
}

export function speakerTone(
	track: AudioTrack,
	speaker: string,
	orderMap?: ReadonlyMap<string, number>,
): string {
	return resolveSpeakerToneByKey(track, normalizeSpeakerKey(speaker), orderMap)
}

export function recordingModeShortLabel(mode: RecordingMode): string {
	if (mode === 'dual') return 'Mix'
	if (mode === 'mic') return 'Mic'
	return 'Speaker'
}

export function recordingModeLabel(mode: RecordingMode, locale: UiLocale = 'zh'): string {
	if (locale === 'en') {
		if (mode === 'dual') return 'Mix Dual'
		if (mode === 'mic') return 'Mic Only'
		return 'Speaker Only'
	}
	if (mode === 'dual') return 'Mix 双轨'
	if (mode === 'mic') return 'Mic 麦克风'
	return 'Speaker 扬声器'
}

export const ParalinguisticBadge = memo(function ParalinguisticBadge({
	paralinguistics,
}: {
	paralinguistics?: TurnParalinguistics
}) {
	const { locale, t } = useI18n()
	const [tooltipActive, setTooltipActive] = useState(false)
	if (!paralinguistics) return null
	const { baseLabel, label, tone } = formatParalinguisticBadge(paralinguistics, locale)
	const confPct = Math.round(paralinguistics.emotionConfidence * 100)
	const conflictPct = Math.round(paralinguistics.conflictScore * 100)
	const tip = [
		`${t('情绪', 'Emotion')}: ${baseLabel} (${confPct}%)`,
		`${t('冲突倾向', 'Tension')}: ${conflictPct}%`,
		paralinguistics.hesitationScore !== undefined
			? `${t('犹豫', 'Hesitation')}: ${Math.round(paralinguistics.hesitationScore * 100)}%`
			: null,
		paralinguistics.urgencyScore !== undefined
			? `${t('紧迫', 'Urgency')}: ${Math.round(paralinguistics.urgencyScore * 100)}%`
			: null,
		paralinguistics.language ? `${t('语种', 'Lang')}: ${paralinguistics.language}` : null,
	]
		.filter(Boolean)
		.join(' · ')

	const badgeEl = (
		<span
			className="inline-flex shrink-0"
			title={tooltipActive ? undefined : tip}
			onPointerEnter={() => setTooltipActive(true)}
			onFocus={() => setTooltipActive(true)}
		>
			<Badge tone={tone} variant="soft" data-testid="turn-emotion-badge">
				{label}
			</Badge>
		</span>
	)

	if (!tooltipActive) {
		return badgeEl
	}

	return (
		<Tooltip defaultOpen onOpenChange={(open) => !open && setTooltipActive(false)}>
			<TooltipTrigger asChild>{badgeEl}</TooltipTrigger>
			<TooltipContent>{tip}</TooltipContent>
		</Tooltip>
	)
})

/**
 * Real-time animated voice-activity bars for mic / remote PCM streams (distinct from capacity Meter).
 */
export const AudioLevelMeter = memo(function AudioLevelMeter({
	active,
	bars = 5,
	label,
}: {
	active: boolean
	bars?: number
	label: string
}) {
	return (
		<span className={`roso-audio-bars ${active ? 'on' : ''}`} role="img" aria-label={label}>
			{Array.from({ length: bars }, (_, index) => (
				<i
					key={`${label}-${String(index)}`}
					style={{ animationDelay: `${(index * 137) % 600}ms` }}
				/>
			))}
		</span>
	)
})

export interface ComposerTarget {
	scope: 'transcript' | 'workspace' | 'notes'
	targetId: string
	quote: string
	x: number
	y: number
}

const ENTITY_QUICK_INTENTS = [
	{ label: '改名', labelEn: 'Rename', prefix: '改名为 ', prefixEn: 'Rename to ' },
	{
		label: '关联说话人',
		labelEn: 'Link speaker',
		prefix: '关联为远端-1，',
		prefixEn: 'Link to 远端-1, ',
	},
	{ label: '补充角色', labelEn: 'Add role', prefix: '负责 ', prefixEn: 'Role: ' },
	{ label: '合并别名', labelEn: 'Merge alias', prefix: '合并为 ', prefixEn: 'Merge into ' },
]

export function NoteComposer({
	target,
	onSubmit,
	onCancel,
}: {
	target: ComposerTarget
	onSubmit: (note: string) => void
	onCancel: () => void
}) {
	const { locale, t } = useI18n()
	const [note, setNote] = useState('')
	const ref = useRef<HTMLDivElement>(null)
	const isEntityTarget = target.targetId === 'entities' || target.targetId.startsWith('ent-')
	const placeholder = isEntityTarget
		? t(
				'例如：改名为刘伟，关联为远端-1，负责 OMTS',
				'e.g. Rename to Alex, link to 远端-1, owns backend',
			)
		: target.scope === 'transcript'
			? t('例如：这里是 Magpie 不是 Magpy', 'e.g. Replace Magpy with Magpie')
			: t('例如：根据这几点补一张流程图', 'e.g. Add a sequence diagram for these steps')

	useEffect(() => {
		ref.current?.querySelector('input')?.focus()
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') onCancel()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [onCancel])

	const left = Math.min(Math.max(12, target.x - 190), window.innerWidth - 396)
	const top = Math.min(target.y + 10, window.innerHeight - (isEntityTarget ? 236 : 196))

	return (
		<div ref={ref} className="fixed z-50 w-96 max-w-[calc(100vw-24px)]" style={{ left, top }}>
			<div
				data-basalt-surface-root=""
				data-basalt-floating=""
				className="basalt-ui space-y-basalt-space-lg rounded-basalt-card p-basalt-card ring-1 ring-basalt-border shadow-basalt-floating"
			>
				<div className="flex items-center justify-between gap-basalt-space-lg">
					<Text size="sm" bold>
						{isEntityTarget
							? t('批注名称 · AI 联动修正全文', 'Annotate Entity · Global AI Sync')
							: t('写 Note · AI 修改', 'Write Note · AI Revision')}
					</Text>
					<Button
						variant="ghost"
						size="icon-sm"
						icon={<X />}
						aria-label={t('取消', 'Cancel')}
						onClick={onCancel}
					/>
				</div>
				<blockquote className="border-l-2 border-basalt-link pl-basalt-space-lg text-basalt-sm text-basalt-muted-foreground">
					{target.quote}
				</blockquote>
				<Separator />
				{isEntityTarget ? (
					<div className="flex flex-wrap gap-basalt-space-lg">
						{ENTITY_QUICK_INTENTS.map((intent) => (
							<Button
								key={intent.label}
								size="sm"
								variant="outline"
								className="whitespace-nowrap"
								onClick={() => {
									const pref = locale === 'en' ? intent.prefixEn : intent.prefix
									const sep = locale === 'en' ? ', ' : '，'
									setNote((prev) => (prev.trim() ? `${prev.trim()}${sep}${pref}` : pref))
									ref.current?.querySelector('input')?.focus()
								}}
							>
								{locale === 'en' ? intent.labelEn : intent.label}
							</Button>
						))}
					</div>
				) : null}
				<form
					className="flex items-center gap-basalt-space-sm"
					onSubmit={(event) => {
						event.preventDefault()
						if (note.trim()) onSubmit(note.trim())
					}}
				>
					<Input
						aria-label={t('批注', 'Note')}
						placeholder={placeholder}
						value={note}
						className="min-w-0 flex-1"
						onChange={(event) => setNote(event.target.value)}
					/>
					<Button
						size="icon"
						icon={<ArrowUp />}
						aria-label={t('提交批注', 'Submit note')}
						type="submit"
						disabled={!note.trim()}
					/>
				</form>
			</div>
		</div>
	)
}

export function useSelectionComposer(defaultScope: ComposerTarget['scope']) {
	const [target, setTarget] = useState<ComposerTarget | null>(null)
	const onMouseUp = useCallback(() => {
		const selection = window.getSelection()
		const quote = selection?.toString().trim()
		if (!selection || !quote || selection.rangeCount === 0) return
		const range = selection.getRangeAt(0)
		const node = range.commonAncestorContainer
		const element = node instanceof Element ? node : node.parentElement
		const host = element?.closest<HTMLElement>('[data-target]')
		if (!host?.dataset.target) return
		const rect = range.getBoundingClientRect()
		const [hostScope, targetId = 'summary'] = host.dataset.target.split(':')
		setTarget({
			scope:
				hostScope === 'transcript' || hostScope === 'workspace' || hostScope === 'notes'
					? hostScope
					: defaultScope,
			targetId,
			quote: quote.length > 120 ? `${quote.slice(0, 120)}…` : quote,
			x: rect.left + rect.width / 2,
			y: rect.bottom,
		})
	}, [defaultScope])
	const openFor = useCallback((next: Omit<ComposerTarget, 'x' | 'y'>, element: HTMLElement) => {
		const rect = element.getBoundingClientRect()
		setTarget({ ...next, x: rect.right - 160, y: rect.top + 28 })
	}, [])
	const close = useCallback(() => {
		setTarget(null)
		window.getSelection()?.removeAllRanges()
	}, [])
	return { target, onMouseUp, openFor, close }
}
