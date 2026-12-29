import { Badge, Button, Checkbox, Input, Separator, Text } from '@nocoo/basalt'
import { Popover, PopoverContent, PopoverTrigger } from '@nocoo/basalt/components/popover'
import { Check, Search, UserCheck } from '@nocoo/basalt/icons'
import { memo, type ReactElement, useEffect, useMemo, useRef, useState } from 'react'
import type {
	AudioTrack,
	MeetingAttendee,
	PersonProfile,
	WorkspaceEntity,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	buildSpeakerDisplayForPerson,
	matchPersonInDirectory,
	type ResolvedPersonCardData,
	resolveSpeakerDisplay,
	searchPeopleDirectory,
} from '../viewmodels/peopleState.ts'
import type { SpeakerCandidate } from '../viewmodels/sessionState.ts'
import { PersonAvatar, PersonHoverCard } from './PersonAvatar.tsx'
import { speakerTone } from './ui.tsx'

export type SpeakerAssignMode = 'live-banner' | 'live-turn' | 'review-turn' | 'review-speaker'

export interface SpeakerAssignSubmitInput {
	track: AudioTrack
	currentSpeaker?: string
	targetSpeaker: string
	applyToRecentRun?: boolean
	scope?: 'recent_run' | 'all_matching' | 'single_turn' | 'future_only'
	turnId?: string
	personId?: string
}

interface SpeakerAssignPopoverProps {
	mode: SpeakerAssignMode
	track: AudioTrack
	currentSpeaker: string
	turnId?: string
	candidates?: readonly SpeakerCandidate[]
	attendees?: readonly MeetingAttendee[]
	people?: readonly PersonProfile[]
	entities?: readonly WorkspaceEntity[]
	speakerOrderMap: ReadonlyMap<string, number>
	resolvedPerson?: ResolvedPersonCardData | null
	side?: 'top' | 'right' | 'bottom' | 'left'
	hoverSide?: 'top' | 'right' | 'bottom' | 'left'
	showHoverCard?: boolean
	onSubmit: (input: SpeakerAssignSubmitInput) => Promise<void>
	onOpenPerson?: (personId: string) => void
	onOpenChange?: (open: boolean) => void
	trigger: ReactElement
}

const EMPTY_CANDIDATES: readonly SpeakerCandidate[] = []
const EMPTY_ATTENDEES: readonly MeetingAttendee[] = []
const EMPTY_PEOPLE: readonly PersonProfile[] = []
const EMPTY_ENTITIES: readonly WorkspaceEntity[] = []

export function SpeakerAssignPopoverBody({
	mode,
	track,
	currentSpeaker,
	turnId,
	candidates,
	attendees,
	people,
	entities,
	speakerOrderMap,
	resolvedPerson,
	onSubmit,
	onClose,
}: {
	mode: SpeakerAssignMode
	track: AudioTrack
	currentSpeaker: string
	turnId?: string
	candidates: readonly SpeakerCandidate[]
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	entities: readonly WorkspaceEntity[]
	speakerOrderMap: ReadonlyMap<string, number>
	resolvedPerson?: ResolvedPersonCardData | null
	onSubmit: (input: SpeakerAssignSubmitInput) => Promise<void>
	onClose: () => void
}) {
	const { t } = useI18n()
	const [query, setQuery] = useState('')
	const [activeIdx, setActiveIdx] = useState(-1)
	const [applyBroad, setApplyBroad] = useState(true)
	const [submitting, setSubmitting] = useState(false)
	const inputRef = useRef<HTMLInputElement | null>(null)

	useEffect(() => {
		const raf = window.requestAnimationFrame(() => {
			inputRef.current?.focus()
		})
		return () => window.cancelAnimationFrame(raf)
	}, [])

	const attendeeIds = useMemo(
		() => new Set(attendees.map((a) => a.personId).filter((v): v is string => Boolean(v))),
		[attendees],
	)

	const filteredPeople = useMemo(
		() => searchPeopleDirectory(people, query, attendeeIds),
		[people, query, attendeeIds],
	)

	const autoMatched = useMemo(
		() => (query.trim() ? matchPersonInDirectory(query, people, attendees) : null),
		[query, people, attendees],
	)

	const computeScope = (): SpeakerAssignSubmitInput['scope'] => {
		if (mode === 'review-speaker') return 'all_matching'
		if (mode === 'live-banner') return applyBroad ? 'recent_run' : 'future_only'
		return applyBroad ? 'all_matching' : 'single_turn'
	}

	const submitTarget = async (targetSpeaker: string, personId?: string) => {
		const clean = targetSpeaker.trim()
		if (!clean || submitting) return
		setSubmitting(true)
		try {
			const scope = computeScope()
			await onSubmit({
				track,
				currentSpeaker,
				targetSpeaker: clean,
				applyToRecentRun: scope === 'recent_run',
				scope,
				...(scope === 'single_turn' && turnId ? { turnId } : {}),
				...(personId ? { personId } : {}),
			})
			setQuery('')
			setActiveIdx(-1)
			onClose()
		} finally {
			setSubmitting(false)
		}
	}

	const submitFromInput = async () => {
		const picked =
			activeIdx >= 0 && activeIdx < filteredPeople.length ? filteredPeople[activeIdx] : undefined
		if (picked) {
			await submitTarget(buildSpeakerDisplayForPerson(currentSpeaker, picked.name), picked.id)
			return
		}
		if (autoMatched) {
			await submitTarget(
				buildSpeakerDisplayForPerson(currentSpeaker, autoMatched.name),
				autoMatched.id,
			)
			return
		}
		const clean = query.trim()
		if (!clean) return
		await submitTarget(clean)
	}

	const heading =
		mode === 'live-banner'
			? t('纠正当前说话人', 'Correct Current Speaker')
			: mode === 'review-speaker'
				? t('关联说话人到人物目录', 'Link Speaker to Directory')
				: t('关联或修正说话人', 'Link or Rename Speaker')

	const showCandidates = candidates.length > 0 && !query.trim()

	return (
		<div className="space-y-basalt-space-lg p-basalt-space-lg">
			<div className="flex items-center justify-between gap-basalt-space-sm">
				<Text size="sm" className="font-semibold">
					{heading}
				</Text>
				<Badge tone="neutral">
					{track === 'mic' ? t('麦克风', 'Mic') : t('远端音轨', 'Remote')}
				</Badge>
			</div>

			<div className="flex items-center gap-basalt-space-sm">
				<div className="relative min-w-0 flex-1">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-basalt-icon-sm -translate-y-1/2 text-basalt-muted-foreground" />
					<Input
						ref={inputRef}
						size="sm"
						data-testid="speaker-assign-input"
						aria-label={t('搜索人物或自定义说话人', 'Search people or custom speaker')}
						placeholder={t(
							'搜索人物（姓名/别名/职位）或输入姓名…',
							'Search people (name/alias/title) or enter name…',
						)}
						value={query}
						disabled={submitting}
						className="pl-8"
						onChange={(e) => {
							setQuery(e.target.value)
							setActiveIdx(-1)
						}}
						onKeyDown={(e) => {
							if (e.key === 'ArrowDown' && filteredPeople.length > 0) {
								e.preventDefault()
								setActiveIdx((prev) => (prev + 1) % filteredPeople.length)
								return
							}
							if (e.key === 'ArrowUp' && filteredPeople.length > 0) {
								e.preventDefault()
								setActiveIdx((prev) => (prev <= 0 ? filteredPeople.length - 1 : prev - 1))
								return
							}
							if (e.key === 'Enter') {
								e.preventDefault()
								void submitFromInput()
							}
						}}
					/>
				</div>
				<Button
					size="sm"
					icon={autoMatched ? <UserCheck /> : undefined}
					loading={submitting}
					disabled={!query.trim()}
					className="shrink-0 whitespace-nowrap"
					onClick={() => void submitFromInput()}
				>
					{autoMatched ? t('关联', 'Link') : t('应用', 'Apply')}
				</Button>
			</div>

			{autoMatched ? (
				<Button
					variant="secondary"
					size="sm"
					disabled={submitting}
					data-testid="speaker-auto-match-hint"
					className="h-auto w-full justify-start gap-basalt-space-sm px-basalt-space-lg py-basalt-space-sm text-left"
					onClick={() =>
						void submitTarget(
							buildSpeakerDisplayForPerson(currentSpeaker, autoMatched.name),
							autoMatched.id,
						)
					}
				>
					<PersonAvatar
						name={autoMatched.name}
						avatar={autoMatched.avatar}
						personId={autoMatched.id}
						email={autoMatched.email}
						color={autoMatched.color}
						size="xs"
					/>
					<div className="min-w-0 flex-1">
						<div className="truncate text-basalt-xs font-medium text-basalt-foreground">
							{autoMatched.name}
						</div>
						{autoMatched.title ? (
							<div className="truncate text-basalt-xs text-basalt-muted-foreground">
								{autoMatched.title}
							</div>
						) : null}
					</div>
					<Badge tone="info" className="shrink-0 whitespace-nowrap">
						{t('自动匹配 · 回车', 'Auto-match')}
					</Badge>
				</Button>
			) : null}

			{showCandidates ? (
				<div className="space-y-1">
					<Text size="xs" bold tone="muted">
						{t('本场说话人', 'In This Meeting')}
					</Text>
					<div className="-mx-1 max-h-28 space-y-1 overflow-y-auto px-1 py-1">
						{candidates.map((item) => {
							const itemTone = speakerTone(item.track, item.label, speakerOrderMap)
							const itemDisplay = resolveSpeakerDisplay(item.label, attendees, people, entities)
							const itemPerson = itemDisplay.person
							const isCurrent = item.label === currentSpeaker
							return (
								<Button
									key={item.label}
									size="sm"
									variant={isCurrent ? 'secondary' : 'ghost'}
									disabled={submitting}
									className={`roso-speaker-option h-auto w-full justify-start ${isCurrent ? 'is-current' : ''}`}
									onClick={() => void submitTarget(item.label, itemPerson?.personId)}
								>
									{itemPerson ? (
										<PersonAvatar
											name={itemPerson.name}
											avatar={itemPerson.avatar}
											personId={itemPerson.personId}
											email={itemPerson.email}
											color={itemPerson.color}
											size="xs"
										/>
									) : (
										<span className={`roso-speaker-swatch ${itemTone}`} aria-hidden="true" />
									)}
									<span className="min-w-0 flex-1 truncate text-left text-basalt-xs font-medium text-basalt-foreground">
										{itemDisplay.displayName}
									</span>
									{item.count > 0 ? (
										<span className="shrink-0 font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
											{item.count}
										</span>
									) : null}
									{isCurrent ? (
										<Check className="size-basalt-icon shrink-0 text-basalt-link" />
									) : null}
								</Button>
							)
						})}
					</div>
				</div>
			) : null}

			{people.length > 0 ? (
				<>
					{showCandidates ? <Separator /> : null}
					<div className="space-y-1">
						<div className="flex items-center justify-between gap-2">
							<Text size="xs" bold tone="muted">
								{t('人物目录', 'People Directory')}
							</Text>
							<Text size="xs" tone="muted" className="font-basalt-mono tabular-nums">
								{filteredPeople.length}/{people.length}
							</Text>
						</div>
						{filteredPeople.length === 0 ? (
							<Text size="xs" tone="muted" className="block py-2 text-center">
								{t(
									`未找到匹配「${query.trim()}」的人物，按回车可直接设为自定义说话人`,
									`No directory match for "${query.trim()}" — press Enter to apply as custom name`,
								)}
							</Text>
						) : (
							<div className="-mx-1 max-h-48 space-y-1 overflow-y-auto px-1 py-1">
								{filteredPeople.map((person, idx) => {
									const targetDisplay = buildSpeakerDisplayForPerson(currentSpeaker, person.name)
									const isBound = resolvedPerson?.personId === person.id
									const isAttendee = attendeeIds.has(person.id)
									const isHighlighted = idx === activeIdx
									return (
										<Button
											key={person.id}
											size="sm"
											variant={isBound || isHighlighted ? 'secondary' : 'ghost'}
											disabled={submitting}
											data-testid="speaker-bind-person-option"
											className={`roso-speaker-option h-auto w-full justify-start ${isBound || isHighlighted ? 'is-current' : ''}`}
											onClick={() => void submitTarget(targetDisplay, person.id)}
										>
											<PersonAvatar
												name={person.name}
												avatar={person.avatar}
												personId={person.id}
												email={person.email}
												color={person.color}
												size="xs"
											/>
											<div className="min-w-0 flex-1 text-left">
												<div className="flex items-center gap-2">
													<span className="truncate text-basalt-xs font-medium text-basalt-foreground">
														{person.name}
													</span>
													{isAttendee ? (
														<Badge tone="neutral" className="shrink-0">
															{t('本场', 'Here')}
														</Badge>
													) : null}
												</div>
												{person.title || person.aliases.length > 0 ? (
													<div className="truncate text-basalt-xs text-basalt-muted-foreground">
														{[person.title, person.aliases.slice(0, 2).join(' · ')]
															.filter(Boolean)
															.join(' · ')}
													</div>
												) : null}
											</div>
											{isBound ? (
												<Check className="size-basalt-icon-sm shrink-0 text-basalt-link" />
											) : null}
										</Button>
									)
								})}
							</div>
						)}
					</div>
				</>
			) : null}

			{mode !== 'review-speaker' ? (
				<>
					<Separator />
					<div className="flex items-center gap-basalt-space-sm text-basalt-xs text-basalt-muted-foreground">
						<Checkbox
							id={`speaker-scope-${mode}-${turnId ?? 'banner'}`}
							checked={applyBroad}
							disabled={submitting}
							onCheckedChange={(checked) => setApplyBroad(checked === true)}
						/>
						<label
							htmlFor={`speaker-scope-${mode}-${turnId ?? 'banner'}`}
							className="min-w-0 flex-1 cursor-pointer select-none truncate"
						>
							{mode === 'live-banner'
								? t('同步修正当前连续发言', 'Also update current consecutive turns')
								: t(
										`替换本场全部「${currentSpeaker}」`,
										`Replace all "${currentSpeaker}" in this meeting`,
									)}
						</label>
					</div>
				</>
			) : null}
		</div>
	)
}

export const SpeakerAssignPopover = memo(function SpeakerAssignPopover({
	mode,
	track,
	currentSpeaker,
	turnId,
	candidates = EMPTY_CANDIDATES,
	attendees = EMPTY_ATTENDEES,
	people = EMPTY_PEOPLE,
	entities = EMPTY_ENTITIES,
	speakerOrderMap,
	resolvedPerson,
	side = 'bottom',
	hoverSide = 'top',
	showHoverCard = true,
	onSubmit,
	onOpenPerson,
	onOpenChange,
	trigger,
}: SpeakerAssignPopoverProps) {
	const [open, setOpen] = useState(false)

	const handleOpenChange = (nextOpen: boolean) => {
		setOpen(nextOpen)
		onOpenChange?.(nextOpen)
	}

	return (
		<Popover open={open} onOpenChange={handleOpenChange}>
			{showHoverCard && resolvedPerson && !open ? (
				<PersonHoverCard person={resolvedPerson} onOpenPerson={onOpenPerson} side={hoverSide}>
					<PopoverTrigger asChild>{trigger}</PopoverTrigger>
				</PersonHoverCard>
			) : (
				<PopoverTrigger asChild>{trigger}</PopoverTrigger>
			)}

			{open ? (
				<PopoverContent side={side} align="start" sideOffset={6} className="w-84 p-0">
					<SpeakerAssignPopoverBody
						mode={mode}
						track={track}
						currentSpeaker={currentSpeaker}
						turnId={turnId}
						candidates={candidates}
						attendees={attendees}
						people={people}
						entities={entities}
						speakerOrderMap={speakerOrderMap}
						resolvedPerson={resolvedPerson}
						onSubmit={onSubmit}
						onClose={() => setOpen(false)}
					/>
				</PopoverContent>
			) : null}
		</Popover>
	)
})
