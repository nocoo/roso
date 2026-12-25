import type { ClockPort } from './clock.ts'
import {
	assertAuthorizedPublisher,
	type ExtractRealtimeEvent,
	type LiveModuleId,
	type LivePublisherId,
	MODULE_TOPOLOGY_MANIFEST,
	type RealtimeEvent,
	type RealtimeEventType,
} from './events.ts'

export type RealtimeHandler<T extends RealtimeEventType = RealtimeEventType> = (
	event: ExtractRealtimeEvent<T>,
) => void

interface RealtimeSubscriber {
	readonly moduleId: LiveModuleId
	readonly eventType: RealtimeEventType
	readonly critical: boolean
	readonly handler: (event: RealtimeEvent) => void
}

export interface RealtimeFaultNotification {
	readonly meetingId: string
	readonly sessionEpoch: number
	readonly module: LiveModuleId
	readonly critical: boolean
	readonly error: string
	readonly sourceEvent: RealtimeEvent
}

export interface RealtimeBusOptions {
	readonly clock: ClockPort
	readonly audioLevelMinIntervalMs?: number
	readonly onFault?: (fault: RealtimeFaultNotification) => void
}

function ephemeralCoalesceKey(event: RealtimeEvent): string | null {
	switch (event.type) {
		case 'audio.level':
			return `${event.meetingId}:audio.level`
		case 'stt.hypothesis':
			return `${event.meetingId}:stt.hypothesis:${event.payload.track}`
		case 'stage.caption_updated':
			return `${event.meetingId}:stage.caption_updated:${event.payload.track}`
		default:
			return null
	}
}

export class RealtimeBus {
	private readonly clock: ClockPort
	private readonly audioLevelMinIntervalMs: number
	private readonly onFault?: (fault: RealtimeFaultNotification) => void
	private readonly subscribersByType = new Map<RealtimeEventType, RealtimeSubscriber[]>()
	private readonly queue: Array<RealtimeEvent | null> = []
	private readonly pendingEphemeralIndex = new Map<string, number>()
	private readonly lastAudioLevelEmitAt = new Map<string, number>()
	private draining = false
	private headIdx = 0

	constructor(options: RealtimeBusOptions) {
		this.clock = options.clock
		this.audioLevelMinIntervalMs = options.audioLevelMinIntervalMs ?? 66
		this.onFault = options.onFault
	}

	subscribe<T extends RealtimeEventType>(
		eventType: T,
		moduleId: LiveModuleId,
		handler: RealtimeHandler<T>,
		options?: { critical?: boolean },
	): () => void {
		const manifest = MODULE_TOPOLOGY_MANIFEST[moduleId]
		const critical = options?.critical ?? Boolean(manifest?.realtimeCritical)
		const entry: RealtimeSubscriber = {
			moduleId,
			eventType,
			critical,
			handler: handler as (event: RealtimeEvent) => void,
		}
		let list = this.subscribersByType.get(eventType)
		if (!list) {
			list = []
			this.subscribersByType.set(eventType, list)
		}
		list.push(entry)
		return () => {
			const cur = this.subscribersByType.get(eventType)
			if (!cur) return
			const idx = cur.indexOf(entry)
			if (idx >= 0) cur.splice(idx, 1)
		}
	}

	publish(event: RealtimeEvent, publisher: LivePublisherId): void {
		const spec = assertAuthorizedPublisher(event.type, publisher, 'realtime')

		if (event.type === 'session.phase_changed' && event.payload.phase === 'discarded') {
			this.lastAudioLevelEmitAt.delete(event.meetingId)
		}

		if (event.type === 'audio.level' && this.audioLevelMinIntervalMs > 0) {
			const now = this.clock.now()
			const last = this.lastAudioLevelEmitAt.get(event.meetingId)
			if (last !== undefined && now - last < this.audioLevelMinIntervalMs) {
				const existingKey = ephemeralCoalesceKey(event)
				if (existingKey !== null) {
					const existingIdx = this.pendingEphemeralIndex.get(existingKey)
					if (existingIdx !== undefined && existingIdx >= this.headIdx) {
						this.queue[existingIdx] = event
					}
				}
				return
			}
			this.lastAudioLevelEmitAt.set(event.meetingId, now)
		}

		if (spec.ephemeral) {
			const ephKey = ephemeralCoalesceKey(event)
			if (ephKey !== null) {
				const existingIdx = this.pendingEphemeralIndex.get(ephKey)
				if (existingIdx !== undefined && existingIdx >= this.headIdx) {
					this.queue[existingIdx] = event
					return
				}
				const newIdx = this.queue.length
				this.queue.push(event)
				this.pendingEphemeralIndex.set(ephKey, newIdx)
			} else {
				this.queue.push(event)
			}
		} else {
			this.queue.push(event)
		}

		if (!this.draining) {
			this.drainQueue()
		}
	}

	private drainQueue(): void {
		this.draining = true
		try {
			while (this.headIdx < this.queue.length) {
				const idx = this.headIdx++
				const event = this.queue[idx]
				this.queue[idx] = null
				if (!event) continue

				const ephKey = ephemeralCoalesceKey(event)
				if (ephKey !== null && this.pendingEphemeralIndex.get(ephKey) === idx) {
					this.pendingEphemeralIndex.delete(ephKey)
				}

				const subs = this.subscribersByType.get(event.type)
				if (!subs || subs.length === 0) continue

				const snapshot = subs.length === 1 ? subs : [...subs]
				for (let i = 0; i < snapshot.length; i++) {
					const sub = snapshot[i]!
					try {
						sub.handler(event)
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err)
						this.onFault?.({
							meetingId: event.meetingId,
							sessionEpoch: event.sessionEpoch,
							module: sub.moduleId,
							critical: sub.critical,
							error: message,
							sourceEvent: event,
						})
					}
				}
			}
		} finally {
			this.queue.length = 0
			this.headIdx = 0
			this.pendingEphemeralIndex.clear()
			this.draining = false
		}
	}

	getRuntimeSubscriptions(): Map<LiveModuleId, Set<RealtimeEventType>> {
		const out = new Map<LiveModuleId, Set<RealtimeEventType>>()
		for (const [eventType, subs] of this.subscribersByType) {
			for (const sub of subs) {
				let set = out.get(sub.moduleId)
				if (!set) {
					set = new Set()
					out.set(sub.moduleId, set)
				}
				set.add(eventType)
			}
		}
		return out
	}
}
