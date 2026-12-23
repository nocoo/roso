import { Avatar, AvatarFallback, AvatarImage, Badge, Button, Text } from '@nocoo/basalt'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@nocoo/basalt/components/hover-card'
import { ArrowUpRight, CalendarDays, Mail, Users } from '@nocoo/basalt/icons'
import { memo, type ReactNode, useEffect, useState } from 'react'
import type { CandyAvatarTone, MeetingAttendee, PersonProfile } from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	getPersonInitials,
	getPersonSeed,
	hashCandyAvatarTone,
	type ResolvedPersonCardData,
	toResolvedPersonCard,
} from '../viewmodels/peopleState.ts'

export type PersonAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

const SIZE_CLASSES: Record<PersonAvatarSize, { root: string; text: string }> = {
	xs: { root: 'size-[18px]', text: 'text-[9px]' },
	sm: { root: 'size-6', text: 'text-[10px]' },
	md: { root: 'size-8', text: 'text-basalt-xs' },
	lg: { root: 'size-10', text: 'text-basalt-sm' },
	xl: { root: 'size-12', text: 'text-basalt-base' },
}

export const PersonAvatar = memo(function PersonAvatar({
	name,
	avatar,
	personId,
	email,
	color,
	size = 'md',
	className = '',
}: {
	name: string
	avatar?: string
	personId?: string
	email?: string
	color?: CandyAvatarTone | null
	size?: PersonAvatarSize
	className?: string
}) {
	const [imgFailed, setImgFailed] = useState(false)
	const cleanAvatar = avatar?.trim() ?? ''

	useEffect(() => {
		setImgFailed(false)
	}, [cleanAvatar])

	const seed = getPersonSeed({ personId, email, name })
	const tone = hashCandyAvatarTone(seed, color)
	const initials = getPersonInitials(name)
	const sizeSpec = SIZE_CLASSES[size]
	const showImg = Boolean(cleanAvatar) && !imgFailed

	return (
		<Avatar
			data-testid="person-avatar"
			data-candy-tone={tone}
			data-has-photo={showImg ? 'true' : 'false'}
			className={`${sizeSpec.root} shrink-0 ${className}`}
		>
			{showImg ? (
				<AvatarImage
					src={cleanAvatar}
					alt={name}
					className="object-cover"
					onError={() => setImgFailed(true)}
				/>
			) : null}
			<AvatarFallback data-candy-tone={tone} className={`roso-candy-fallback ${sizeSpec.text}`}>
				{initials}
			</AvatarFallback>
		</Avatar>
	)
})

export function PersonHoverCardBody({
	person,
	directoryById,
	onOpenPerson,
}: {
	person: ResolvedPersonCardData | PersonProfile | MeetingAttendee
	directoryById?: ReadonlyMap<string, PersonProfile>
	onOpenPerson?: (personId: string) => void
}) {
	const { t } = useI18n()
	const resolved: ResolvedPersonCardData =
		'fromDirectory' in person ? person : toResolvedPersonCard(person, directoryById)

	return (
		<div className="space-y-basalt-space-sm">
			<div className="flex items-start gap-basalt-space-md">
				<PersonAvatar
					name={resolved.name}
					avatar={resolved.avatar}
					personId={resolved.personId}
					email={resolved.email}
					color={resolved.color}
					size="lg"
				/>
				<div className="min-w-0 flex-1 space-y-1">
					<div className="flex flex-wrap items-center gap-1.5">
						<Text size="sm" bold className="truncate">
							{resolved.name}
						</Text>
						{resolved.fromDirectory ? (
							<Badge tone="info" className="roso-inspector-badge">
								{t('人物目录', 'Directory')}
							</Badge>
						) : null}
					</div>
					{resolved.title ? (
						<Text size="xs" tone="muted" className="block break-words font-medium">
							{resolved.title}
						</Text>
					) : null}
					{resolved.aliases.length > 0 ? (
						<Text size="xs" tone="muted" className="block truncate">
							{t('别名', 'Also')}: {resolved.aliases.join(' · ')}
						</Text>
					) : null}
				</div>
			</div>

			{resolved.background ? (
				<Text
					size="xs"
					className="block whitespace-pre-wrap break-words rounded-basalt-sm bg-basalt-muted/35 px-basalt-space-sm py-basalt-space-xs leading-relaxed text-basalt-foreground/90"
				>
					{resolved.background}
				</Text>
			) : null}

			<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm border-t border-basalt-border/70 pt-basalt-space-sm text-basalt-xs text-basalt-muted-foreground">
				<div className="flex min-w-0 flex-col gap-0.5">
					{resolved.email ? (
						<span className="inline-flex min-w-0 items-center gap-1 font-basalt-mono">
							<Mail className="size-3 shrink-0" />
							<span className="truncate">{resolved.email}</span>
						</span>
					) : null}
					{resolved.meetingCount !== undefined ? (
						<span className="inline-flex items-center gap-1">
							<CalendarDays className="size-3 shrink-0" />
							{t(
								`已关联 ${resolved.meetingCount} 场会议`,
								`Linked to ${resolved.meetingCount} meeting${resolved.meetingCount === 1 ? '' : 's'}`,
							)}
						</span>
					) : !resolved.email ? (
						<span className="inline-flex items-center gap-1">
							<Users className="size-3 shrink-0" />
							{t('本场人物', 'In this meeting')}
						</span>
					) : null}
				</div>

				{resolved.personId && onOpenPerson ? (
					<Button
						size="sm"
						variant="ghost"
						icon={<ArrowUpRight />}
						className="-my-basalt-space-sm -mr-basalt-space-sm shrink-0 whitespace-nowrap"
						onClick={() => onOpenPerson(resolved.personId as string)}
					>
						{t('查看档案', 'Profile')}
					</Button>
				) : null}
			</div>
		</div>
	)
}

export const PersonHoverCard = memo(function PersonHoverCard({
	person,
	directoryById,
	onOpenPerson,
	onOpenChange,
	side = 'top',
	align = 'start',
	children,
}: {
	person: ResolvedPersonCardData | PersonProfile | MeetingAttendee
	directoryById?: ReadonlyMap<string, PersonProfile>
	onOpenPerson?: (personId: string) => void
	onOpenChange?: (open: boolean) => void
	side?: 'top' | 'right' | 'bottom' | 'left'
	align?: 'start' | 'center' | 'end'
	children: ReactNode
}) {
	const [open, setOpen] = useState(false)
	const handleOpenChange = (next: boolean) => {
		setOpen(next)
		onOpenChange?.(next)
	}

	return (
		<HoverCard open={open} onOpenChange={handleOpenChange} openDelay={180} closeDelay={120}>
			<HoverCardTrigger asChild>{children}</HoverCardTrigger>
			{open ? (
				<HoverCardContent
					side={side}
					align={align}
					sideOffset={8}
					data-testid="person-hover-card"
					className="w-80 p-basalt-card"
				>
					<PersonHoverCardBody
						person={person}
						directoryById={directoryById}
						onOpenPerson={onOpenPerson}
					/>
				</HoverCardContent>
			) : null}
		</HoverCard>
	)
})

export const InlinePersonTag = memo(function InlinePersonTag({
	person,
	fallbackLabel,
	onOpenPerson,
	side = 'top',
	className = '',
}: {
	person: ResolvedPersonCardData | null
	fallbackLabel: string
	onOpenPerson?: (personId: string) => void
	side?: 'top' | 'right' | 'bottom' | 'left'
	className?: string
}) {
	if (!person) {
		return (
			<span className={`shrink-0 text-basalt-xs text-basalt-muted-foreground ${className}`}>
				{fallbackLabel}
			</span>
		)
	}
	const chip = (
		<span
			data-testid="inline-person-tag"
			className={`inline-flex max-w-44 shrink-0 items-center gap-1.5 rounded-full border border-basalt-border/70 bg-basalt-muted/45 py-0.5 pr-2 pl-0.5 text-basalt-xs font-medium text-basalt-foreground ${className}`}
		>
			<PersonAvatar
				name={person.name}
				avatar={person.avatar}
				personId={person.personId}
				email={person.email}
				color={person.color}
				size="xs"
			/>
			<span className="truncate">{person.name}</span>
		</span>
	)
	return (
		<PersonHoverCard person={person} onOpenPerson={onOpenPerson} side={side}>
			{chip}
		</PersonHoverCard>
	)
})
