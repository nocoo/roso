import { Button, Glass, Input } from 'glisse'
import { ArrowUp, Check, ChevronDown, Plus, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { AudioTrack, MeetingSeries, WorkspaceTag } from '../../shared/types.ts'

export interface SelectItem {
	value: string
	label: string
	disabled?: boolean
}

export function FieldSelect({
	value,
	onValueChange,
	items,
	size,
	disabled,
	className,
	'aria-label': ariaLabel,
}: {
	value: string
	onValueChange: (value: string) => void
	items: SelectItem[]
	size?: 'sm' | 'md' | 'lg'
	disabled?: boolean
	className?: string
	'aria-label'?: string
}) {
	const currentLabel = items.find((item) => item.value === value)?.label ?? value
	return (
		<span
			className={`field-select ${className ?? ''}`}
			data-size={size}
			data-disabled={disabled ? '' : undefined}
		>
			<span className="field-select-label">{currentLabel}</span>
			<ChevronDown className="field-select-icon" strokeWidth={1.9} aria-hidden="true" />
			<select
				aria-label={ariaLabel}
				value={value}
				disabled={disabled}
				onChange={(event) => onValueChange(event.target.value)}
			>
				{items.map((item) => (
					<option key={item.value} value={item.value} disabled={item.disabled}>
						{item.label}
					</option>
				))}
			</select>
		</span>
	)
}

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
		return (
			<div className="series-picker creating">
				<Input
					size={size}
					aria-label="新系列名称"
					placeholder="输入系列名称，回车创建并关联"
					value={draft}
					onValueChange={setDraft}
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
					size={size}
					variant="filled"
					icon={<Check />}
					aria-label="确认创建系列"
					loading={submitting}
					disabled={!draft.trim()}
					onClick={() => void handleCreate()}
				/>
				<Button
					size={size}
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
		<div className="series-picker">
			<FieldSelect
				size={size}
				aria-label={ariaLabel}
				value={value ?? ''}
				onValueChange={(next) => onChange(next || null)}
				items={[
					{ value: '', label: '未归属系列' },
					...series.map((s) => ({ value: s.id, label: s.name })),
				]}
			/>
			<Button size={size} icon={<Plus />} aria-label="新建系列" onClick={() => setCreating(true)}>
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
		return <span className="dim tag-empty-hint">{emptyHint}</span>
	}
	const selectedSet = new Set(selectedIds)
	const toggle = (tagId: string) => {
		const next = new Set(selectedSet)
		if (next.has(tagId)) next.delete(tagId)
		else next.add(tagId)
		onChange(tags.filter((t) => next.has(t.id)).map((t) => t.id))
	}

	return (
		<fieldset className="tag-picker" aria-label="会议标签">
			{tags.map((tag) => {
				const active = selectedSet.has(tag.id)
				return (
					<button
						key={tag.id}
						type="button"
						className={`tag-pill selectable ${active ? 'active' : ''}`}
						data-color={tag.color}
						aria-pressed={active}
						onClick={() => toggle(tag.id)}
					>
						<span className="tag-dot" aria-hidden="true" />
						<span>{tag.name}</span>
						{active ? <Check className="tag-check" strokeWidth={2.2} /> : null}
					</button>
				)
			})}
		</fieldset>
	)
}

export interface Toast {
	id: number
	text: string
}

export function Toasts({ toasts }: { toasts: Toast[] }) {
	return (
		<div className="toasts" aria-live="polite">
			{toasts.map((toast) => (
				<Glass key={toast.id} variant="regular" className="toast">
					<Check strokeWidth={2} />
					<span>{toast.text}</span>
				</Glass>
			))}
		</div>
	)
}

export function Panel({
	title,
	meta,
	actions,
	children,
	className,
}: {
	title?: ReactNode
	meta?: ReactNode
	actions?: ReactNode
	children: ReactNode
	className?: string
}) {
	return (
		<Glass variant="regular" className={`panel ${className ?? ''}`}>
			<div className="panel-inner" data-glisse-refraction="off">
				{title ? (
					<header className="panel-head">
						<div className="panel-title">
							<div className="panel-h">{title}</div>
							{meta ? <span className="panel-meta">{meta}</span> : null}
						</div>
						{actions ? <div className="panel-actions">{actions}</div> : null}
					</header>
				) : null}
				{children}
			</div>
		</Glass>
	)
}

export function Chip({
	children,
	tone,
}: {
	children: ReactNode
	tone?: 'accent' | 'rec' | 'ok' | 'warn' | 'mute'
}) {
	return <span className={`chip ${tone ?? ''}`}>{children}</span>
}

export function speakerTone(track: AudioTrack, speaker: string) {
	if (track === 'mic') return 'me'
	return speaker.includes('2') ? 'remote-b' : 'remote-a'
}

export function Meter({
	active,
	bars = 5,
	label,
}: {
	active: boolean
	bars?: number
	label: string
}) {
	return (
		<span className={`meter ${active ? 'on' : ''}`} role="img" aria-label={label}>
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

	const left = Math.min(Math.max(12, target.x - 180), window.innerWidth - 384)
	const top = Math.min(target.y + 10, window.innerHeight - (isEntityTarget ? 216 : 176))

	return (
		<Glass ref={ref} variant="regular" className="composer" style={{ left, top }}>
			<div className="composer-head">
				<span>{isEntityTarget ? '批注名称 · AI 联动修正全文' : '写 Note · AI 修改'}</span>
				<Button size="sm" icon={<X />} aria-label="取消" onClick={onCancel} />
			</div>
			<blockquote className="composer-quote">{target.quote}</blockquote>
			{isEntityTarget ? (
				<div className="composer-intents">
					{ENTITY_QUICK_INTENTS.map((intent) => (
						<button
							key={intent.label}
							type="button"
							className="composer-intent"
							onClick={() => {
								setNote((prev) =>
									prev.trim() ? `${prev.trim()}，${intent.prefix}` : intent.prefix,
								)
								ref.current?.querySelector('input')?.focus()
							}}
						>
							{intent.label}
						</button>
					))}
				</div>
			) : null}
			<form
				className="composer-row"
				onSubmit={(event) => {
					event.preventDefault()
					if (note.trim()) onSubmit(note.trim())
				}}
			>
				<Input
					size="md"
					aria-label="批注"
					placeholder={placeholder}
					value={note}
					onValueChange={setNote}
				/>
				<Button
					size="md"
					variant="filled"
					icon={<ArrowUp />}
					aria-label="提交批注"
					type="submit"
					disabled={!note.trim()}
				/>
			</form>
		</Glass>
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
