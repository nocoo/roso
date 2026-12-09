import {
	Badge,
	Button,
	Input,
	Separator,
	Text,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from '@nocoo/basalt'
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
import { useEffect, useRef, useState } from 'react'
import type {
	AudioTrack,
	MeetingSeries,
	RecordingMode,
	TurnEmotion,
	TurnParalinguistics,
	WorkspaceTag,
} from '../../shared/types.ts'

const NONE_SERIES = '__none__'

export function SeriesPicker({
	value,
	series,
	onChange,
	onCreateSeries,
	size = 'md',
	'aria-label': ariaLabel = '所属系列',
}: {
	value?: string
	series: readonly MeetingSeries[]
	onChange: (seriesId: string | null) => void
	onCreateSeries: (name: string) => Promise<MeetingSeries>
	size?: 'sm' | 'md'
	'aria-label'?: string
}) {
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
					aria-label="新系列名称"
					placeholder="输入系列名称，回车创建并关联"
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
					aria-label="确认创建系列"
					loading={submitting}
					disabled={!draft.trim()}
					onClick={() => void handleCreate()}
				/>
				<Button
					size={iconSize}
					variant="outline"
					icon={<X />}
					aria-label="取消新建系列"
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
					aria-label={ariaLabel}
					className="min-w-32 flex-1 overflow-hidden [&>span]:truncate"
				>
					<SelectValue placeholder="未归属系列" />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value={NONE_SERIES}>未归属系列</SelectItem>
					{series.map((s) => (
						<SelectItem key={s.id} value={s.id}>
							{s.name}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<Button
				size={size}
				variant="outline"
				className="shrink-0 whitespace-nowrap"
				icon={<Plus />}
				aria-label="新建系列"
				onClick={() => setCreating(true)}
			>
				新建系列
			</Button>
		</div>
	)
}

export function TagPicker({
	tags,
	selectedIds,
	onChange,
	emptyHint = '暂无标签 · 前往左侧「标签管理」新建',
}: {
	tags: readonly WorkspaceTag[]
	selectedIds: readonly string[]
	onChange: (nextIds: string[]) => void
	emptyHint?: string
}) {
	if (tags.length === 0) {
		return (
			<Text tone="muted" size="sm">
				{emptyHint}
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
		<div className="flex w-full min-w-0 flex-wrap items-center gap-basalt-space-xs">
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
	if (track === 'mic') return 'me'
	const key = normalizeSpeakerKey(speaker)
	if (orderMap?.has(key)) {
		const idx = orderMap.get(key) ?? 0
		return `remote-${(idx % CANDY_SPEAKER_COUNT) + 1}`
	}
	const match = key.match(/-(\d+)$/)
	if (match?.[1]) {
		const num = Number.parseInt(match[1], 10)
		if (num >= 1) {
			return `remote-${((num - 1) % CANDY_SPEAKER_COUNT) + 1}`
		}
	}
	return 'remote-1'
}

export function recordingModeShortLabel(mode: RecordingMode): string {
	if (mode === 'dual') return 'Mix'
	if (mode === 'mic') return 'Mic'
	return 'Speaker'
}

export function recordingModeLabel(mode: RecordingMode): string {
	if (mode === 'dual') return 'Mix 双轨'
	if (mode === 'mic') return 'Mic 麦克风'
	return 'Speaker 扬声器'
}

const EMOTION_BADGE_META: Record<
	TurnEmotion,
	{ label: string; tone: 'neutral' | 'success' | 'warning' | 'danger' }
> = {
	calm: { label: '平静', tone: 'neutral' },
	happy: { label: '愉悦', tone: 'success' },
	anxious: { label: '紧张', tone: 'warning' },
	angry: { label: '急躁', tone: 'danger' },
}

export function ParalinguisticBadge({
	paralinguistics,
}: {
	paralinguistics?: TurnParalinguistics
}) {
	if (!paralinguistics) return null
	const base = EMOTION_BADGE_META[paralinguistics.emotion] ?? EMOTION_BADGE_META.calm
	const isConflict = paralinguistics.conflictScore >= 0.65
	const tone = isConflict ? 'danger' : base.tone
	const label = isConflict
		? paralinguistics.emotion === 'angry'
			? '急躁 · 冲突'
			: `${base.label} · 冲突`
		: base.label
	const confPct = Math.round(paralinguistics.emotionConfidence * 100)
	const conflictPct = Math.round(paralinguistics.conflictScore * 100)
	const tip = [
		`情绪：${base.label} (${confPct}%)`,
		`冲突倾向：${conflictPct}%`,
		paralinguistics.language ? `语种：${paralinguistics.language}` : null,
	]
		.filter(Boolean)
		.join(' · ')

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex">
					<Badge tone={tone} variant="soft" data-testid="turn-emotion-badge">
						{label}
					</Badge>
				</span>
			</TooltipTrigger>
			<TooltipContent>{tip}</TooltipContent>
		</Tooltip>
	)
}

/**
 * Real-time animated voice-activity bars for mic / remote PCM streams (distinct from capacity Meter).
 */
export function AudioLevelMeter({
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
}

export interface ComposerTarget {
	scope: 'transcript' | 'workspace' | 'notes'
	targetId: string
	quote: string
	x: number
	y: number
}

const ENTITY_QUICK_INTENTS = [
	{ label: '改名', prefix: '改名为 ' },
	{ label: '关联说话人', prefix: '关联为远端-1，' },
	{ label: '补充角色', prefix: '负责 ' },
	{ label: '合并别名', prefix: '合并为 ' },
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
	const [note, setNote] = useState('')
	const ref = useRef<HTMLDivElement>(null)
	const isEntityTarget = target.targetId === 'entities' || target.targetId.startsWith('ent-')
	const placeholder = isEntityTarget
		? '例如：改名为刘伟，关联为远端-1，负责 OMTS'
		: target.scope === 'transcript'
			? '例如：这里是 Magpie 不是 Magpy'
			: '例如：根据这几点补一张流程图'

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
				className="basalt-ui space-y-basalt-space-md rounded-basalt-card p-basalt-card ring-1 ring-basalt-border shadow-basalt-floating"
			>
				<div className="flex items-center justify-between gap-basalt-space-md">
					<Text size="sm" bold>
						{isEntityTarget ? '批注名称 · AI 联动修正全文' : '写 Note · AI 修改'}
					</Text>
					<Button
						variant="ghost"
						size="icon-sm"
						icon={<X />}
						aria-label="取消"
						onClick={onCancel}
					/>
				</div>
				<blockquote className="border-l-2 border-basalt-primary pl-basalt-space-md text-basalt-sm text-basalt-muted-foreground">
					{target.quote}
				</blockquote>
				<Separator />
				{isEntityTarget ? (
					<div className="flex flex-wrap gap-basalt-space-xs">
						{ENTITY_QUICK_INTENTS.map((intent) => (
							<Button
								key={intent.label}
								size="sm"
								variant="outline"
								className="whitespace-nowrap"
								onClick={() => {
									setNote((prev) =>
										prev.trim() ? `${prev.trim()}，${intent.prefix}` : intent.prefix,
									)
									ref.current?.querySelector('input')?.focus()
								}}
							>
								{intent.label}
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
						aria-label="批注"
						placeholder={placeholder}
						value={note}
						className="min-w-0 flex-1"
						onChange={(event) => setNote(event.target.value)}
					/>
					<Button
						size="icon"
						icon={<ArrowUp />}
						aria-label="提交批注"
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
	const onMouseUp = () => {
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
	}
	const openFor = (next: Omit<ComposerTarget, 'x' | 'y'>, element: HTMLElement) => {
		const rect = element.getBoundingClientRect()
		setTarget({ ...next, x: rect.right - 160, y: rect.top + 28 })
	}
	const close = () => {
		setTarget(null)
		window.getSelection()?.removeAllRanges()
	}
	return { target, onMouseUp, openFor, close }
}
