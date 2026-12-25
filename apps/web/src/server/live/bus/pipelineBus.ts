import type { ClockPort } from './clock.ts'
import {
	assertAuthorizedPublisher,
	type ExtractPipelineEvent,
	type LiveModuleId,
	type LivePublisherId,
	type PipelineEvent,
	type PipelineEventType,
} from './events.ts'

export type PipelineHandler<T extends PipelineEventType = PipelineEventType> = (
	event: ExtractPipelineEvent<T>,
) => void | Promise<void>

export type PipelineMailboxKind = 'persistent' | 'best_effort' | 'observer'

export interface PipelineSubscribeOptions<T extends PipelineEventType = PipelineEventType> {
	readonly kind?: PipelineMailboxKind
	readonly capacity?: number
	readonly rehydrateLowWatermark?: number
	readonly coalesceKey?: (event: ExtractPipelineEvent<T>) => string | null
	readonly onOverflowRehydrate?: (meetingId: string, sessionEpoch: number) => void | Promise<void>
}

interface MailboxItem {
	readonly event: PipelineEvent
	readonly coalesceKey: string | null
}

interface SubscriberMailbox {
	readonly id: number
	readonly moduleId: LiveModuleId
	readonly kind: PipelineMailboxKind
	readonly capacity: number
	readonly rehydrateLowWatermark: number
	readonly handlers: Map<
		PipelineEventType,
		{
			handler: (event: PipelineEvent) => void | Promise<void>
			coalesceKey?: (event: PipelineEvent) => string | null
		}
	>
	readonly onOverflowRehydrate?: (meetingId: string, sessionEpoch: number) => void | Promise<void>
	readonly queue: MailboxItem[]
	readonly overflowDirtyMeetings: Map<string, number>
}

export interface PipelineBusOptions {
	readonly clock: ClockPort
	readonly defaultCapacity?: number
	readonly defaultLowWatermark?: number
	readonly maxSliceEvents?: number
	readonly maxSliceDurationMs?: number
	readonly isEpochActive?: (meetingId: string, sessionEpoch: number) => boolean
}

export class PipelineBus {
	private readonly clock: ClockPort
	private readonly defaultCapacity: number
	private readonly defaultLowWatermark: number
	private readonly maxSliceEvents: number
	private readonly maxSliceDurationMs: number
	private readonly isEpochActive?: (meetingId: string, sessionEpoch: number) => boolean

	private nextMailboxId = 1
	private readonly mailboxesByModule = new Map<LiveModuleId, SubscriberMailbox>()
	private readonly orderedMailboxes: SubscriberMailbox[] = []
	private readonly discardCallbacks = new Map<string, Set<() => void>>()
	private readonly discardedEpochs = new Map<string, number>()

	private pumpScheduled = false
	private pumping = false
	private roundRobinCursor = 0
	private idleWaiters: Array<() => void> = []
	private overflowRehydrateHandler:
		| ((meetingId: string, moduleId: LiveModuleId, sessionEpoch: number) => void | Promise<void>)
		| null = null

	constructor(options: PipelineBusOptions) {
		this.clock = options.clock
		this.defaultCapacity = options.defaultCapacity ?? 64
		this.defaultLowWatermark = options.defaultLowWatermark ?? 32
		this.maxSliceEvents = options.maxSliceEvents ?? 8
		this.maxSliceDurationMs = options.maxSliceDurationMs ?? 2
		this.isEpochActive = options.isEpochActive
	}

	/**
	 * Registers the single bus-wide overflow rehydration handler (owned by PipelineSupervisor).
	 * When set, any persistent mailbox overflow routes exclusively through this handler.
	 */
	setOverflowRehydrateHandler(
		handler:
			| ((meetingId: string, moduleId: LiveModuleId, sessionEpoch: number) => void | Promise<void>)
			| null,
	): void {
		this.overflowRehydrateHandler = handler
	}

	private getOrCreateMailbox(
		moduleId: LiveModuleId,
		options?: PipelineSubscribeOptions<PipelineEventType>,
	): SubscriberMailbox {
		let box = this.mailboxesByModule.get(moduleId)
		if (!box) {
			box = {
				id: this.nextMailboxId++,
				moduleId,
				kind: options?.kind ?? 'observer',
				capacity: options?.capacity ?? this.defaultCapacity,
				rehydrateLowWatermark: options?.rehydrateLowWatermark ?? this.defaultLowWatermark,
				handlers: new Map(),
				onOverflowRehydrate: options?.onOverflowRehydrate,
				queue: [],
				overflowDirtyMeetings: new Map(),
			}
			this.mailboxesByModule.set(moduleId, box)
			this.orderedMailboxes.push(box)
		}
		return box
	}

	subscribe<T extends PipelineEventType>(
		eventType: T,
		moduleId: LiveModuleId,
		handler: PipelineHandler<T>,
		options?: PipelineSubscribeOptions<T>,
	): () => void {
		const box = this.getOrCreateMailbox(
			moduleId,
			options as PipelineSubscribeOptions<PipelineEventType> | undefined,
		)
		box.handlers.set(eventType, {
			handler: handler as (event: PipelineEvent) => void | Promise<void>,
			coalesceKey: options?.coalesceKey as ((event: PipelineEvent) => string | null) | undefined,
		})
		return () => {
			box.handlers.delete(eventType)
		}
	}

	registerMeetingAbortCallback(meetingId: string, onAbort: () => void): () => void {
		let set = this.discardCallbacks.get(meetingId)
		if (!set) {
			set = new Set()
			this.discardCallbacks.set(meetingId, set)
		}
		set.add(onAbort)
		return () => {
			const cur = this.discardCallbacks.get(meetingId)
			if (!cur) return
			cur.delete(onAbort)
			if (cur.size === 0) this.discardCallbacks.delete(meetingId)
		}
	}

	private isStaleEvent(event: PipelineEvent): boolean {
		if (event.type === 'telemetry.fault' || event.type === 'api_call.lifecycle') {
			return false
		}
		const discardedEpoch = this.discardedEpochs.get(event.meetingId)
		if (
			discardedEpoch !== undefined &&
			event.sessionEpoch <= discardedEpoch &&
			!(event.type === 'session.phase_changed' && event.payload.phase === 'discarded')
		) {
			return true
		}
		if (
			this.isEpochActive &&
			event.sessionEpoch > 0 &&
			!(event.type === 'session.phase_changed' && event.payload.phase === 'discarded') &&
			!this.isEpochActive(event.meetingId, event.sessionEpoch)
		) {
			return true
		}
		return false
	}

	publish(event: PipelineEvent, publisher: LivePublisherId): void {
		assertAuthorizedPublisher(event.type, publisher, 'pipeline')

		if (event.type === 'session.phase_changed' && event.payload.phase === 'discarded') {
			this.discardedEpochs.set(event.meetingId, event.sessionEpoch)
			this.purgeMeetingQueues(event.meetingId)
			const aborts = this.discardCallbacks.get(event.meetingId)
			if (aborts) {
				for (const fn of [...aborts]) {
					try {
						fn()
					} catch {
						// Ignore abort callback errors during hard discard
					}
				}
				this.discardCallbacks.delete(event.meetingId)
			}
		}

		if (this.isStaleEvent(event)) {
			return
		}

		let enqueuedAny = false
		for (let i = 0; i < this.orderedMailboxes.length; i++) {
			const box = this.orderedMailboxes[i]!
			const reg = box.handlers.get(event.type)
			if (!reg) continue

			const cKey = reg.coalesceKey ? reg.coalesceKey(event) : null
			if (cKey !== null) {
				const existingIdx = box.queue.findIndex((item) => item.coalesceKey === cKey)
				if (existingIdx >= 0) {
					box.queue[existingIdx] = { event, coalesceKey: cKey }
					enqueuedAny = true
					continue
				}
			}

			const isLifecycleBypass =
				event.type === 'session.phase_changed' ||
				event.type === 'session.mode_changed' ||
				event.type === 'translation.toggled'

			if (box.kind === 'observer' || isLifecycleBypass || box.queue.length < box.capacity) {
				box.queue.push({ event, coalesceKey: cKey })
				enqueuedAny = true
				continue
			}

			if (box.kind === 'persistent') {
				box.overflowDirtyMeetings.set(event.meetingId, event.sessionEpoch)
				enqueuedAny = true
			} else if (box.kind === 'best_effort') {
				const dropIdx = box.queue.findIndex(
					(item) =>
						item.event.type !== 'session.phase_changed' &&
						item.event.type !== 'session.mode_changed',
				)
				if (dropIdx >= 0) {
					box.queue.splice(dropIdx, 1)
				} else {
					box.queue.shift()
				}
				box.queue.push({ event, coalesceKey: cKey })
				enqueuedAny = true
			}
		}

		if (enqueuedAny) {
			this.schedulePump()
		}
	}

	private purgeMeetingQueues(meetingId: string): void {
		for (const box of this.orderedMailboxes) {
			box.overflowDirtyMeetings.delete(meetingId)
			for (let i = box.queue.length - 1; i >= 0; i--) {
				if (box.queue[i]!.event.meetingId === meetingId) {
					box.queue.splice(i, 1)
				}
			}
		}
	}

	private hasPendingWork(): boolean {
		for (const box of this.orderedMailboxes) {
			if (box.queue.length > 0 || box.overflowDirtyMeetings.size > 0) return true
		}
		return false
	}

	private schedulePump(): void {
		if (this.pumpScheduled || this.pumping) return
		this.pumpScheduled = true
		void Promise.resolve().then(() => {
			this.pumpScheduled = false
			void this.pumpLoop()
		})
	}

	private async pumpLoop(): Promise<void> {
		if (this.pumping) return
		this.pumping = true
		try {
			while (this.hasPendingWork()) {
				const sliceStart = this.clock.perfNow()
				let processedInSlice = 0

				while (processedInSlice < this.maxSliceEvents && this.orderedMailboxes.length > 0) {
					const nextItem = this.dequeueNextRoundRobin()
					if (!nextItem) break

					const { box, item } = nextItem
					processedInSlice += 1

					if (!this.isStaleEvent(item.event)) {
						const reg = box.handlers.get(item.event.type)
						if (reg) {
							try {
								await reg.handler(item.event)
							} catch (err) {
								this.reportSubscriberFault(box.moduleId, item.event, err)
							}
						}
					}

					if (box.overflowDirtyMeetings.size > 0 && box.queue.length < box.rehydrateLowWatermark) {
						const pendingMeetings = [...box.overflowDirtyMeetings.entries()]
						box.overflowDirtyMeetings.clear()
						const overflowFn = this.overflowRehydrateHandler
							? (mId: string, epoch: number) =>
									this.overflowRehydrateHandler!(mId, box.moduleId, epoch)
							: box.onOverflowRehydrate
						if (overflowFn) {
							for (const [mId, epoch] of pendingMeetings) {
								const discardedEpoch = this.discardedEpochs.get(mId)
								if (discardedEpoch !== undefined && epoch <= discardedEpoch) continue
								try {
									await overflowFn(mId, epoch)
								} catch (err) {
									this.reportSubscriberFault(
										box.moduleId,
										{
											meetingId: mId,
											sessionEpoch: epoch,
											type: 'telemetry.fault',
											payload: {
												module: box.moduleId,
												bus: 'pipeline',
												critical: false,
												error: 'rehydrate',
											},
										},
										err,
									)
								}
							}
						}
					}

					if (this.clock.perfNow() - sliceStart >= this.maxSliceDurationMs) {
						break
					}
				}

				if (this.hasPendingWork()) {
					await this.clock.yieldToMacrotask()
				}
			}
		} finally {
			this.pumping = false
			if (this.hasPendingWork()) {
				this.schedulePump()
			} else {
				const waiters = this.idleWaiters.splice(0, this.idleWaiters.length)
				for (const resolve of waiters) resolve()
			}
		}
	}

	private dequeueNextRoundRobin(): { box: SubscriberMailbox; item: MailboxItem } | null {
		const total = this.orderedMailboxes.length
		for (let offset = 0; offset < total; offset++) {
			const idx = (this.roundRobinCursor + offset) % total
			const box = this.orderedMailboxes[idx]!
			if (box.queue.length > 0) {
				this.roundRobinCursor = (idx + 1) % total
				return { box, item: box.queue.shift()! }
			}
			const overflowFn = this.overflowRehydrateHandler
				? (mId: string, epoch: number) => this.overflowRehydrateHandler!(mId, box.moduleId, epoch)
				: box.onOverflowRehydrate
			if (box.overflowDirtyMeetings.size > 0 && overflowFn) {
				this.roundRobinCursor = (idx + 1) % total
				const [mId, epoch] = box.overflowDirtyMeetings.entries().next().value as [string, number]
				box.overflowDirtyMeetings.delete(mId)
				void Promise.resolve(overflowFn(mId, epoch)).catch((err) => {
					this.reportSubscriberFault(
						box.moduleId,
						{
							meetingId: mId,
							sessionEpoch: epoch,
							type: 'telemetry.fault',
							payload: {
								module: box.moduleId,
								bus: 'pipeline',
								critical: false,
								error: 'rehydrate',
							},
						},
						err,
					)
				})
			}
		}
		return null
	}

	private reportSubscriberFault(
		moduleId: LiveModuleId,
		sourceEvent: PipelineEvent,
		err: unknown,
	): void {
		if (sourceEvent.type === 'telemetry.fault') return
		const message = err instanceof Error ? err.message : String(err)
		this.publish(
			{
				meetingId: sourceEvent.meetingId,
				sessionEpoch: sourceEvent.sessionEpoch,
				type: 'telemetry.fault',
				payload: {
					module: moduleId,
					bus: 'pipeline',
					critical: false,
					error: message,
				},
			},
			'BusFaultIsolation',
		)
	}

	waitForIdle(): Promise<void> {
		if (!this.pumping && !this.pumpScheduled && !this.hasPendingWork()) {
			return Promise.resolve()
		}
		return new Promise((resolve) => {
			this.idleWaiters.push(resolve)
		})
	}

	isOverflowDirty(moduleId: LiveModuleId, meetingId?: string): boolean {
		const box = this.mailboxesByModule.get(moduleId)
		if (!box) return false
		if (meetingId) return box.overflowDirtyMeetings.has(meetingId)
		return box.overflowDirtyMeetings.size > 0
	}

	getRuntimeSubscriptions(): Map<LiveModuleId, Set<PipelineEventType>> {
		const out = new Map<LiveModuleId, Set<PipelineEventType>>()
		for (const box of this.orderedMailboxes) {
			if (box.handlers.size === 0) continue
			out.set(box.moduleId, new Set(box.handlers.keys()))
		}
		return out
	}
}
