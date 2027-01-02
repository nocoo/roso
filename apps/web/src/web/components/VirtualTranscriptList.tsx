import { Badge, Button, Popover, PopoverContent, PopoverTrigger } from '@nocoo/basalt'
import { Languages, MessageSquarePlus } from '@nocoo/basalt/icons'
import {
	forwardRef,
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { createPortal } from 'react-dom'
import type {
	MeetingAttendee,
	PersonProfile,
	TranscriptTurn,
	TranslationSettings,
	WorkspaceEntity,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import { compileGlossaryHighlighter, createSpeakerDisplayLookup } from '../mvvm/speakerIndex.ts'
import {
	DEFAULT_MAX_VIRTUAL_ROWS,
	DEFAULT_VIRTUAL_OVERSCAN_PX,
	VirtualHeightIndex,
} from '../mvvm/virtualWindow.ts'
import type { ResolvedPersonCardData, ResolvedSpeakerDisplay } from '../viewmodels/peopleState.ts'
import {
	collectSpeakerCandidates,
	resolveTurnCalibrationState,
	type SpeakerCandidate,
} from '../viewmodels/sessionState.ts'
import { PersonAvatar, PersonHoverCardBody } from './PersonAvatar.tsx'
import {
	type SpeakerAssignMode,
	SpeakerAssignPopoverBody,
	type SpeakerAssignSubmitInput,
} from './SpeakerAssignPopover.tsx'
import { TurnCalibrationIndicator } from './TurnCalibrationIndicator.tsx'
import { ParalinguisticBadge, speakerTone } from './ui.tsx'

export interface VirtualTranscriptListHandle {
	readonly scrollElement: HTMLDivElement | null
	scrollToBottom(behavior?: ScrollBehavior): void
	scrollToTurnIndex(index: number, behavior?: ScrollBehavior): void
	getViewportTimeRange(totalMs: number): {
		anchorMs: number
		startRatio: number
		endRatio: number
		nearBottom: boolean
	}
}

interface DelegatedOverlayAnchor {
	top: number
	left: number
	width: number
	height: number
}

interface ActiveAssignOverlay {
	turn: TranscriptTurn
	resolvedPerson: ResolvedPersonCardData | null
	anchor: DelegatedOverlayAnchor
}

interface ActiveHoverOverlay {
	person: ResolvedPersonCardData
	anchor: DelegatedOverlayAnchor
}

const EMPTY_GLOSSARY: readonly string[] = []
const EMPTY_RECENT: readonly string[] = []

const VirtualTranscriptRow = memo(function VirtualTranscriptRow({
	index,
	variant,
	turn,
	tone,
	speakerDisplay,
	isFocused,
	isJustCommitted,
	isPlayingTurn,
	isHighlighted,
	showTranslation,
	translationSettings,
	glossaryRegex,
	glossarySet,
	canAssignSpeaker,
	onMeasureNode,
	onClickSpeaker,
	onHoverSpeakerStart,
	onHoverSpeakerEnd,
	onQuickNote,
	onSeekSec,
}: {
	index: number
	variant: 'live' | 'review'
	turn: TranscriptTurn
	tone: string
	speakerDisplay: ResolvedSpeakerDisplay
	isFocused: boolean
	isJustCommitted: boolean
	isPlayingTurn: boolean
	isHighlighted: boolean
	showTranslation: boolean
	translationSettings?: TranslationSettings | null
	glossaryRegex: RegExp | null
	glossarySet: ReadonlySet<string>
	canAssignSpeaker: boolean
	onMeasureNode: (index: number, el: HTMLElement | null) => void
	onClickSpeaker: (
		turn: TranscriptTurn,
		resolvedPerson: ResolvedPersonCardData | null,
		el: HTMLElement,
	) => void
	onHoverSpeakerStart: (person: ResolvedPersonCardData, el: HTMLElement) => void
	onHoverSpeakerEnd: () => void
	onQuickNote: (turnId: string, quote: string, el: HTMLElement) => void
	onSeekSec?: (sec: number) => void
}) {
	const { t } = useI18n()
	const resolvedPerson = speakerDisplay.person
	const [peekSource, setPeekSource] = useState(false)
	const hasTranslation = Boolean(showTranslation && turn.translation)
	const isTranslatedView = hasTranslation && !peekSource
	const activeText = isTranslatedView ? (turn.translation as string) : turn.text
	const paragraphs = useMemo(() => activeText.split(/\n{2,}/), [activeText])

	const refCallback = useCallback(
		(node: HTMLElement | null) => {
			onMeasureNode(index, node)
		},
		[index, onMeasureNode],
	)

	const renderHighlightedText = (text: string, keyPrefix: string) =>
		glossaryRegex
			? text.split(glossaryRegex).map((part, idx) =>
					glossarySet.has(part) ? (
						<mark key={`${keyPrefix}-${part}-${String(idx)}`} className="roso-term">
							{part}
						</mark>
					) : (
						part
					),
				)
			: text

	const chipInner = (
		<>
			{resolvedPerson ? (
				<PersonAvatar
					name={resolvedPerson.name}
					avatar={resolvedPerson.avatar}
					personId={resolvedPerson.personId}
					email={resolvedPerson.email}
					color={resolvedPerson.color}
					size="xs"
				/>
			) : null}
			<span className="roso-speaker-name">{speakerDisplay.displayName}</span>
		</>
	)

	const speakerChip = canAssignSpeaker ? (
		<button
			type="button"
			data-testid="transcript-speaker-chip"
			title={t(
				`${speakerDisplay.displayName} · 点击搜索人物目录或修正说话人`,
				`${speakerDisplay.displayName} · Click to search directory or rename speaker`,
			)}
			className={`roso-speaker cursor-pointer transition-opacity hover:opacity-90 ${
				resolvedPerson ? 'roso-speaker-with-avatar' : ''
			}`}
			onClick={(e) => onClickSpeaker(turn, resolvedPerson, e.currentTarget)}
			onPointerEnter={
				resolvedPerson ? (e) => onHoverSpeakerStart(resolvedPerson, e.currentTarget) : undefined
			}
			onPointerLeave={resolvedPerson ? onHoverSpeakerEnd : undefined}
		>
			{chipInner}
		</button>
	) : (
		<span
			className={`roso-speaker ${resolvedPerson ? 'roso-speaker-with-avatar' : ''}`}
			title={speakerDisplay.displayName}
			data-testid="transcript-speaker-chip"
			onPointerEnter={
				resolvedPerson ? (e) => onHoverSpeakerStart(resolvedPerson, e.currentTarget) : undefined
			}
			onPointerLeave={resolvedPerson ? onHoverSpeakerEnd : undefined}
		>
			{chipInner}
		</span>
	)

	return (
		<article
			ref={refCallback}
			data-virtual-index={String(index)}
			data-turn-id={turn.id}
			data-turn-start-ms={String(turn.startMs)}
			data-turn-end-ms={String(turn.endMs)}
			data-target={`transcript:${turn.id}`}
			data-highlighted={isHighlighted ? 'true' : undefined}
			className={`roso-turn ${tone} ${isFocused ? 'roso-flash' : ''} ${
				isJustCommitted ? 'roso-just-committed' : ''
			} ${isPlayingTurn ? 'is-playing' : ''} ${
				isHighlighted ? 'ring-2 ring-basalt-link bg-basalt-link/5' : ''
			}`}
		>
			<header className="roso-turn-head">
				{speakerChip}
				<ParalinguisticBadge paralinguistics={turn.paralinguistics} />
				{turn.overlap ? (
					<Badge tone="warning" variant="soft">
						{t('重叠插话', 'Overlap')}
					</Badge>
				) : null}
				{variant === 'review' ? (
					<div className="ml-auto flex shrink-0 items-center gap-1">
						<Button
							size="sm"
							variant="ghost"
							className="font-basalt-mono tabular-nums"
							onClick={() => onSeekSec?.(turn.startMs / 1000)}
						>
							{turn.at}
						</Button>
						{hasTranslation ? (
							<Button
								size="icon-sm"
								variant="ghost"
								className="roso-reveal shrink-0"
								icon={<Languages />}
								aria-pressed={peekSource}
								aria-label={
									peekSource ? t('查看译文', 'Show translation') : t('查看原文', 'Show original')
								}
								title={
									peekSource
										? t('切换回译文', 'Switch to translation')
										: t('查看原文', 'Peek original text')
								}
								onClick={() => setPeekSource((prev) => !prev)}
							/>
						) : null}
						<Button
							size="icon-sm"
							variant="ghost"
							className="roso-reveal shrink-0"
							icon={<MessageSquarePlus />}
							aria-label={t(`批注 ${turn.id}`, `Annotate ${turn.id}`)}
							title={t('写 Note', 'Add Note')}
							onClick={(e) => onQuickNote(turn.id, turn.text.slice(0, 60), e.currentTarget)}
						/>
					</div>
				) : (
					<span className="ml-auto inline-flex shrink-0 items-center gap-2 whitespace-nowrap font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
						<TurnCalibrationIndicator
							status={resolveTurnCalibrationState(turn, translationSettings)}
						/>
						<span>{turn.at}</span>
					</span>
				)}
			</header>

			{variant === 'live' ? (
				<div className="roso-reveal roso-turn-action">
					{hasTranslation ? (
						<Button
							variant="ghost"
							size="icon-sm"
							icon={<Languages />}
							aria-pressed={peekSource}
							aria-label={
								peekSource ? t('查看译文', 'Show translation') : t('查看原文', 'Show original')
							}
							title={
								peekSource
									? t('切换回译文', 'Switch to translation')
									: t('查看原文', 'Peek original text')
							}
							onClick={() => setPeekSource((prev) => !prev)}
						/>
					) : null}
					<Button
						variant="ghost"
						size="icon-sm"
						icon={<MessageSquarePlus />}
						aria-label={t(`批注 ${turn.id}`, `Annotate ${turn.id}`)}
						title={t('写 Note', 'Add Note')}
						onClick={(e) => onQuickNote(turn.id, turn.text.slice(0, 60), e.currentTarget)}
					/>
				</div>
			) : null}

			<div
				className={`roso-turn-paragraphs ${isTranslatedView ? 'roso-translation' : ''}`}
				data-translated={isTranslatedView ? 'true' : undefined}
			>
				{paragraphs.map((para, pIdx) => (
					<p key={`${turn.id}-p-${String(pIdx)}`}>
						{variant === 'live' && !isTranslatedView
							? renderHighlightedText(para, `${turn.id}-p-${String(pIdx)}`)
							: para}
					</p>
				))}
			</div>
		</article>
	)
})

export const VirtualTranscriptList = memo(
	forwardRef<
		VirtualTranscriptListHandle,
		{
			variant: 'live' | 'review'
			turns: readonly TranscriptTurn[]
			allTurnsForCandidates?: readonly TranscriptTurn[]
			entities: readonly WorkspaceEntity[]
			attendees: readonly MeetingAttendee[]
			people: readonly PersonProfile[]
			speakerOrderMap: ReadonlyMap<string, number>
			recentCommittedTurnIds?: readonly string[]
			showTranslation: boolean
			translationSettings?: TranslationSettings | null
			focusedTurnId?: string | null
			highlightedTurnId?: string | null
			playingPositionMs?: number | null
			glossary?: readonly string[]
			stickToBottom?: boolean
			headerSlot?: ReactNode
			footerSlot?: ReactNode
			emptySlot?: ReactNode
			scrollClassName?: string
			onScroll?: () => void
			onAutoFollowScroll?: (scrollTop: number) => void
			onMouseUp?: () => void
			onOverrideSpeaker?: (input: SpeakerAssignSubmitInput) => Promise<void>
			onOpenPerson?: (personId: string) => void
			onQuickNote: (turnId: string, quote: string, el: HTMLElement) => void
			onSeekSec?: (sec: number) => void
		}
	>(function VirtualTranscriptList(
		{
			variant,
			turns,
			allTurnsForCandidates,
			entities,
			attendees,
			people,
			speakerOrderMap,
			recentCommittedTurnIds = EMPTY_RECENT,
			showTranslation,
			translationSettings = null,
			focusedTurnId = null,
			highlightedTurnId = null,
			playingPositionMs = null,
			glossary = EMPTY_GLOSSARY,
			stickToBottom = false,
			headerSlot,
			footerSlot,
			emptySlot,
			scrollClassName = '',
			onScroll,
			onAutoFollowScroll,
			onMouseUp,
			onOverrideSpeaker,
			onOpenPerson,
			onQuickNote,
			onSeekSec,
		},
		ref,
	) {
		const scrollElRef = useRef<HTMLDivElement | null>(null)
		const footerElRef = useRef<HTMLDivElement | null>(null)
		const stickToBottomRef = useRef(stickToBottom)
		const prevStickToBottomRef = useRef(stickToBottom)
		const userDetachedRef = useRef(false)
		if (stickToBottom && !prevStickToBottomRef.current) {
			userDetachedRef.current = false
		}
		prevStickToBottomRef.current = stickToBottom
		if (turns.length === 0) {
			userDetachedRef.current = false
		}
		stickToBottomRef.current = stickToBottom
		const lastProgrammaticScrollTopRef = useRef<number | null>(null)
		const smoothAutoScrollUntilRef = useRef(0)
		const onAutoFollowScrollRef = useRef(onAutoFollowScroll)
		onAutoFollowScrollRef.current = onAutoFollowScroll
		const heightIndexRef = useRef<VirtualHeightIndex | null>(null)
		if (!heightIndexRef.current) {
			heightIndexRef.current = new VirtualHeightIndex()
		}
		const heightIndex = heightIndexRef.current
		heightIndex.syncTurns(turns, showTranslation)

		const [scrollMetric, setScrollMetric] = useState({ scrollTop: 0, viewportHeight: 680 })
		const [measureRevision, setMeasureRevision] = useState(0)
		const scrollRafRef = useRef<number | null>(null)
		const resizeObserverRef = useRef<ResizeObserver | null>(null)
		const observedElementsRef = useRef<Map<number, HTMLElement>>(new Map())

		const snapToBottomIfFollowing = useCallback(() => {
			if (!stickToBottomRef.current || userDetachedRef.current) return
			const el = scrollElRef.current
			if (!el) return
			const targetTop = Math.max(el.scrollHeight, heightIndex.getTotalHeight())
			if (
				el.scrollHeight - el.scrollTop - el.clientHeight <= 1 &&
				el.scrollTop >= targetTop - el.clientHeight - 1
			) {
				return
			}
			el.scrollTop = targetTop
			lastProgrammaticScrollTopRef.current = el.scrollTop
			onAutoFollowScrollRef.current?.(el.scrollTop)
			setScrollMetric((prev) =>
				Math.abs(prev.scrollTop - el.scrollTop) < 1 &&
				Math.abs(prev.viewportHeight - (el.clientHeight || 680)) < 2
					? prev
					: { scrollTop: el.scrollTop, viewportHeight: el.clientHeight || 680 },
			)
		}, [heightIndex])

		const [assignOverlay, setAssignOverlay] = useState<ActiveAssignOverlay | null>(null)
		const [hoverOverlay, setHoverOverlay] = useState<ActiveHoverOverlay | null>(null)
		const hoverOpenTimerRef = useRef<number | null>(null)
		const hoverCloseTimerRef = useRef<number | null>(null)

		const clearHoverTimers = useCallback(() => {
			if (hoverOpenTimerRef.current !== null) {
				window.clearTimeout(hoverOpenTimerRef.current)
				hoverOpenTimerRef.current = null
			}
			if (hoverCloseTimerRef.current !== null) {
				window.clearTimeout(hoverCloseTimerRef.current)
				hoverCloseTimerRef.current = null
			}
		}, [])

		useEffect(() => {
			return () => {
				clearHoverTimers()
				if (scrollRafRef.current !== null) {
					window.cancelAnimationFrame(scrollRafRef.current)
				}
				resizeObserverRef.current?.disconnect()
			}
		}, [clearHoverTimers])

		useLayoutEffect(() => {
			const el = scrollElRef.current
			if (!el) return
			const updateViewport = () => {
				setScrollMetric((prev) => {
					const vh = el.clientHeight || 680
					const st = el.scrollTop
					return Math.abs(prev.scrollTop - st) < 1 && Math.abs(prev.viewportHeight - vh) < 2
						? prev
						: { scrollTop: st, viewportHeight: vh }
				})
			}
			updateViewport()
			if (typeof ResizeObserver === 'function') {
				const vpObserver = new ResizeObserver(updateViewport)
				vpObserver.observe(el)
				return () => vpObserver.disconnect()
			}
		}, [])

		useEffect(() => {
			if (typeof ResizeObserver !== 'function') return
			const observer = new ResizeObserver((entries) => {
				let changed = false
				let footerResized = false
				for (const entry of entries) {
					const target = entry.target as HTMLElement
					if (target.dataset.virtualFooter === 'true') {
						footerResized = true
						continue
					}
					const idxAttr = target.dataset.virtualIndex
					if (!idxAttr) continue
					const idx = Number.parseInt(idxAttr, 10)
					const h = entry.borderBoxSize?.[0]?.blockSize ?? target.offsetHeight
					if (heightIndex.setMeasuredHeight(idx, h)) {
						changed = true
					}
				}
				if (changed) {
					setMeasureRevision((r) => r + 1)
				}
				if ((changed || footerResized) && stickToBottomRef.current) {
					snapToBottomIfFollowing()
				}
			})
			resizeObserverRef.current = observer
			for (const node of observedElementsRef.current.values()) {
				observer.observe(node)
			}
			if (footerElRef.current) {
				observer.observe(footerElRef.current)
			}
			return () => {
				observer.disconnect()
				resizeObserverRef.current = null
			}
		}, [heightIndex, snapToBottomIfFollowing])

		const hasFooterSlot = Boolean(footerSlot)
		useLayoutEffect(() => {
			const node = footerElRef.current
			const observer = resizeObserverRef.current
			if (!node || !observer) return
			observer.observe(node)
			return () => observer.unobserve(node)
		}, [hasFooterSlot])

		useLayoutEffect(() => {
			if (!stickToBottom) return
			snapToBottomIfFollowing()
		}, [
			stickToBottom,
			turns,
			showTranslation,
			measureRevision,
			hasFooterSlot,
			snapToBottomIfFollowing,
		])

		const handleMeasureNode = useCallback(
			(index: number, node: HTMLElement | null) => {
				const prev = observedElementsRef.current.get(index)
				if (prev && prev !== node) {
					resizeObserverRef.current?.unobserve(prev)
					observedElementsRef.current.delete(index)
				}
				if (node) {
					observedElementsRef.current.set(index, node)
					resizeObserverRef.current?.observe(node)
					const h = node.offsetHeight
					if (h > 0) {
						heightIndex.setMeasuredHeight(index, h)
					}
				}
			},
			[heightIndex],
		)

		const hasActiveOverlay = assignOverlay !== null || hoverOverlay !== null
		useEffect(() => {
			if (!hasActiveOverlay) return
			const dismissOverlays = () => {
				clearHoverTimers()
				setHoverOverlay(null)
				setAssignOverlay(null)
			}
			window.addEventListener('resize', dismissOverlays)
			return () => window.removeEventListener('resize', dismissOverlays)
		}, [hasActiveOverlay, clearHoverTimers])

		const handleScroll = useCallback(() => {
			const el = scrollElRef.current
			if (el) {
				const lastProg = lastProgrammaticScrollTopRef.current
				if (lastProg !== null && Math.abs(el.scrollTop - lastProg) <= 4) {
					lastProgrammaticScrollTopRef.current = null
				} else {
					lastProgrammaticScrollTopRef.current = null
					if (performance.now() >= smoothAutoScrollUntilRef.current) {
						const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
						userDetachedRef.current = distFromBottom >= 56
					}
				}
				clearHoverTimers()
				setHoverOverlay(null)
				setAssignOverlay(null)
				if (scrollRafRef.current === null) {
					scrollRafRef.current = window.requestAnimationFrame(() => {
						scrollRafRef.current = null
						const cur = scrollElRef.current
						if (!cur) return
						setScrollMetric((prev) =>
							Math.abs(prev.scrollTop - cur.scrollTop) < 2 &&
							Math.abs(prev.viewportHeight - (cur.clientHeight || 680)) < 2
								? prev
								: { scrollTop: cur.scrollTop, viewportHeight: cur.clientHeight || 680 },
						)
					})
				}
			}
			onScroll?.()
		}, [onScroll, clearHoverTimers])

		useImperativeHandle(
			ref,
			() => ({
				get scrollElement() {
					return scrollElRef.current
				},
				scrollToBottom(behavior: ScrollBehavior = 'auto') {
					const el = scrollElRef.current
					if (!el) return
					userDetachedRef.current = false
					const targetTop = Math.max(el.scrollHeight, heightIndex.getTotalHeight())
					if (behavior === 'auto') {
						const prevTop = el.scrollTop
						el.scrollTop = targetTop
						if (el.scrollTop !== prevTop) {
							lastProgrammaticScrollTopRef.current = el.scrollTop
						}
					} else {
						lastProgrammaticScrollTopRef.current = null
						smoothAutoScrollUntilRef.current = performance.now() + 360
						el.scrollTo({ top: targetTop, behavior })
					}
					setScrollMetric({
						scrollTop: el.scrollTop,
						viewportHeight: el.clientHeight || 680,
					})
				},
				scrollToTurnIndex(index: number, behavior: ScrollBehavior = 'smooth') {
					const el = scrollElRef.current
					if (!el || turns.length === 0 || index < 0) return
					const offset = heightIndex.getOffsetForIndex(index)
					const nextTop = Math.max(0, offset - Math.round((el.clientHeight || 680) * 0.16))
					if (behavior === 'auto') {
						const prevTop = el.scrollTop
						el.scrollTop = nextTop
						if (el.scrollTop !== prevTop) {
							lastProgrammaticScrollTopRef.current = el.scrollTop
						}
					} else {
						lastProgrammaticScrollTopRef.current = null
						smoothAutoScrollUntilRef.current = performance.now() + 360
						el.scrollTo({ top: nextTop, behavior })
					}
					setScrollMetric({
						scrollTop: el.scrollTop,
						viewportHeight: el.clientHeight || 680,
					})
				},
				getViewportTimeRange(totalMs: number) {
					const safeTotal = Math.max(1000, totalMs)
					const el = scrollElRef.current
					if (!el || turns.length === 0) {
						return { anchorMs: safeTotal, startRatio: 0, endRatio: 1, nearBottom: true }
					}
					const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 56
					const win = heightIndex.computeWindow(
						el.scrollTop,
						el.clientHeight || 680,
						DEFAULT_VIRTUAL_OVERSCAN_PX,
						DEFAULT_MAX_VIRTUAL_ROWS,
					)
					const firstTurn = win.firstVisibleIndex >= 0 ? turns[win.firstVisibleIndex] : undefined
					const lastTurn = win.lastVisibleIndex >= 0 ? turns[win.lastVisibleIndex] : undefined
					if (!firstTurn || !lastTurn) {
						return { anchorMs: safeTotal, startRatio: 0, endRatio: 1, nearBottom }
					}
					const firstMs = firstTurn.startMs
					const lastMs = Math.max(lastTurn.startMs, lastTurn.endMs)
					const startRatio = Math.max(0, Math.min(0.96, firstMs / safeTotal))
					const endRatio = Math.max(Math.min(1, startRatio + 0.08), Math.min(1, lastMs / safeTotal))
					return {
						anchorMs: nearBottom ? safeTotal : firstMs,
						startRatio,
						endRatio: nearBottom ? 1 : endRatio,
						nearBottom,
					}
				},
			}),
			[heightIndex, turns],
		)

		const speakerLookup = useMemo(
			() => createSpeakerDisplayLookup(attendees, people, entities),
			[attendees, people, entities],
		)
		const glossaryHighlighter = useMemo(
			() =>
				variant === 'live'
					? compileGlossaryHighlighter(glossary)
					: { regex: null, set: new Set<string>() },
			[variant, glossary],
		)
		const recentCommittedSet = useMemo(
			() => new Set(recentCommittedTurnIds),
			[recentCommittedTurnIds],
		)

		// Compute speaker candidates lazily ONLY when the delegated speaker-assign popover opens
		const activeAssignCandidates: readonly SpeakerCandidate[] = useMemo(() => {
			if (!assignOverlay) return []
			const sourceTurns = allTurnsForCandidates ?? turns
			return collectSpeakerCandidates(sourceTurns, entities, assignOverlay.turn.track)
		}, [assignOverlay, allTurnsForCandidates, turns, entities])

		const handleClickSpeaker = useCallback(
			(turn: TranscriptTurn, resolvedPerson: ResolvedPersonCardData | null, el: HTMLElement) => {
				if (!onOverrideSpeaker) return
				clearHoverTimers()
				setHoverOverlay(null)
				const rect = el.getBoundingClientRect()
				setAssignOverlay({
					turn,
					resolvedPerson,
					anchor: {
						top: rect.top,
						left: rect.left,
						width: rect.width,
						height: rect.height,
					},
				})
			},
			[onOverrideSpeaker, clearHoverTimers],
		)

		const handleHoverSpeakerStart = useCallback(
			(person: ResolvedPersonCardData, el: HTMLElement) => {
				if (assignOverlay) return
				if (hoverCloseTimerRef.current !== null) {
					window.clearTimeout(hoverCloseTimerRef.current)
					hoverCloseTimerRef.current = null
				}
				if (hoverOpenTimerRef.current !== null) {
					window.clearTimeout(hoverOpenTimerRef.current)
				}
				hoverOpenTimerRef.current = window.setTimeout(() => {
					hoverOpenTimerRef.current = null
					const rect = el.getBoundingClientRect()
					if (rect.width === 0 && rect.height === 0) return
					setHoverOverlay({
						person,
						anchor: {
							top: rect.top,
							left: rect.left,
							width: rect.width,
							height: rect.height,
						},
					})
				}, 160)
			},
			[assignOverlay],
		)

		const handleHoverSpeakerEnd = useCallback(() => {
			if (hoverOpenTimerRef.current !== null) {
				window.clearTimeout(hoverOpenTimerRef.current)
				hoverOpenTimerRef.current = null
			}
			if (hoverCloseTimerRef.current !== null) {
				window.clearTimeout(hoverCloseTimerRef.current)
			}
			hoverCloseTimerRef.current = window.setTimeout(() => {
				hoverCloseTimerRef.current = null
				setHoverOverlay(null)
			}, 140)
		}, [])

		const windowRange = heightIndex.computeWindow(
			scrollMetric.scrollTop,
			scrollMetric.viewportHeight,
			DEFAULT_VIRTUAL_OVERSCAN_PX,
			DEFAULT_MAX_VIRTUAL_ROWS,
		)

		const visibleRows: ReactNode[] = []
		for (let i = windowRange.startIndex; i < windowRange.endIndex; i++) {
			const turn = turns[i]
			if (!turn) continue
			const speakerDisplay = speakerLookup.resolve(turn.speaker)
			const isPlayingTurn =
				playingPositionMs !== null &&
				playingPositionMs >= turn.startMs &&
				playingPositionMs <= Math.max(turn.endMs, turn.startMs + 2000)

			visibleRows.push(
				<VirtualTranscriptRow
					key={turn.id}
					index={i}
					variant={variant}
					turn={turn}
					tone={speakerTone(turn.track, turn.speaker, speakerOrderMap)}
					speakerDisplay={speakerDisplay}
					isFocused={focusedTurnId === turn.id}
					isJustCommitted={recentCommittedSet.has(turn.id)}
					isPlayingTurn={isPlayingTurn}
					isHighlighted={highlightedTurnId === turn.id}
					showTranslation={showTranslation}
					translationSettings={translationSettings}
					glossaryRegex={glossaryHighlighter.regex}
					glossarySet={glossaryHighlighter.set}
					canAssignSpeaker={Boolean(onOverrideSpeaker)}
					onMeasureNode={handleMeasureNode}
					onClickSpeaker={handleClickSpeaker}
					onHoverSpeakerStart={handleHoverSpeakerStart}
					onHoverSpeakerEnd={handleHoverSpeakerEnd}
					onQuickNote={onQuickNote}
					onSeekSec={onSeekSec}
				/>,
			)
		}

		const assignMode: SpeakerAssignMode = variant === 'live' ? 'live-turn' : 'review-turn'

		return (
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<div
					ref={scrollElRef}
					onScroll={handleScroll}
					onMouseUp={onMouseUp}
					role="document"
					data-testid={`virtual-transcript-${variant}`}
					className={`min-h-0 flex-1 overflow-y-auto ${footerSlot ? 'pb-0' : 'pb-basalt-space-lg'} ${
						turns.length === 0 && !headerSlot && !footerSlot
							? 'flex flex-col justify-center px-basalt-card'
							: turns.length === 0 && !headerSlot && footerSlot
								? 'flex flex-col'
								: ''
					} ${scrollClassName}`}
				>
					{headerSlot}

					{turns.length === 0 ? (
						footerSlot ? (
							<div className="flex flex-1 flex-col justify-center px-basalt-card">{emptySlot}</div>
						) : (
							emptySlot
						)
					) : (
						<>
							{windowRange.topPaddingPx > 0 ? (
								<div
									aria-hidden="true"
									style={{ height: `${Math.round(windowRange.topPaddingPx)}px` }}
								/>
							) : null}
							{visibleRows}
							{windowRange.bottomPaddingPx > 0 ? (
								<div
									aria-hidden="true"
									style={{ height: `${Math.round(windowRange.bottomPaddingPx)}px` }}
								/>
							) : null}
						</>
					)}

					{footerSlot ? (
						<div
							ref={footerElRef}
							data-virtual-footer="true"
							className="roso-transcript-footer-slot"
						>
							{footerSlot}
						</div>
					) : null}
				</div>

				{assignOverlay && onOverrideSpeaker && typeof document !== 'undefined'
					? createPortal(
							<Popover
								open
								onOpenChange={(open) => {
									if (!open) setAssignOverlay(null)
								}}
							>
								<PopoverTrigger asChild>
									<span
										aria-hidden="true"
										style={{
											position: 'fixed',
											top: `${assignOverlay.anchor.top}px`,
											left: `${assignOverlay.anchor.left}px`,
											width: `${Math.max(1, assignOverlay.anchor.width)}px`,
											height: `${Math.max(1, assignOverlay.anchor.height)}px`,
											pointerEvents: 'none',
										}}
									/>
								</PopoverTrigger>
								<PopoverContent side="bottom" align="start" sideOffset={6} className="w-84 p-0">
									<SpeakerAssignPopoverBody
										mode={assignMode}
										track={assignOverlay.turn.track}
										currentSpeaker={assignOverlay.turn.speaker}
										turnId={assignOverlay.turn.id}
										candidates={activeAssignCandidates}
										attendees={attendees}
										people={people}
										entities={entities}
										speakerOrderMap={speakerOrderMap}
										resolvedPerson={assignOverlay.resolvedPerson}
										onSubmit={onOverrideSpeaker}
										onClose={() => setAssignOverlay(null)}
									/>
								</PopoverContent>
							</Popover>,
							document.body,
						)
					: null}

				{hoverOverlay && !assignOverlay && typeof document !== 'undefined'
					? createPortal(
							<div
								data-testid="person-hover-card"
								style={{
									position: 'fixed',
									top: `${Math.max(12, hoverOverlay.anchor.top - 8)}px`,
									left: `${Math.max(12, Math.min(window.innerWidth - 336, hoverOverlay.anchor.left))}px`,
									transform: 'translateY(-100%)',
									zIndex: 60,
								}}
								className="w-80 rounded-basalt-lg border border-basalt-border bg-basalt-popover p-basalt-card text-basalt-popover-foreground shadow-basalt-lg"
								onPointerEnter={() => {
									if (hoverCloseTimerRef.current !== null) {
										window.clearTimeout(hoverCloseTimerRef.current)
										hoverCloseTimerRef.current = null
									}
								}}
								onPointerLeave={handleHoverSpeakerEnd}
							>
								<PersonHoverCardBody
									person={hoverOverlay.person}
									directoryById={speakerLookup.directoryById}
									onOpenPerson={(personId) => {
										setHoverOverlay(null)
										onOpenPerson?.(personId)
									}}
								/>
							</div>,
							document.body,
						)
					: null}
			</div>
		)
	}),
)
