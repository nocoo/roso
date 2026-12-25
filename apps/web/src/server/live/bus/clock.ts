export interface ClockTimerHandle {
	readonly id: number
}

export interface ClockPort {
	now(): number
	perfNow(): number
	setTimeout(fn: () => void, delayMs: number): ClockTimerHandle
	clearTimeout(handle: ClockTimerHandle | null | undefined): void
	setInterval(fn: () => void, intervalMs: number): ClockTimerHandle
	clearInterval(handle: ClockTimerHandle | null | undefined): void
	yieldToMacrotask(): Promise<void>
	checkpoint(checkpointName: string): void
}

export class SystemClock implements ClockPort {
	private nextId = 1
	private readonly timers = new Map<number, ReturnType<typeof setTimeout>>()

	now(): number {
		return Date.now()
	}

	perfNow(): number {
		return performance.now()
	}

	setTimeout(fn: () => void, delayMs: number): ClockTimerHandle {
		const id = this.nextId++
		const handle = setTimeout(
			() => {
				this.timers.delete(id)
				fn()
			},
			Math.max(0, delayMs),
		)
		handle.unref?.()
		this.timers.set(id, handle)
		return { id }
	}

	clearTimeout(handle: ClockTimerHandle | null | undefined): void {
		if (!handle) return
		const native = this.timers.get(handle.id)
		if (native !== undefined) {
			this.timers.delete(handle.id)
			clearTimeout(native)
		}
	}

	setInterval(fn: () => void, intervalMs: number): ClockTimerHandle {
		const id = this.nextId++
		const handle = setInterval(fn, Math.max(1, intervalMs))
		handle.unref?.()
		this.timers.set(id, handle)
		return { id }
	}

	clearInterval(handle: ClockTimerHandle | null | undefined): void {
		if (!handle) return
		const native = this.timers.get(handle.id)
		if (native !== undefined) {
			this.timers.delete(handle.id)
			clearInterval(native)
		}
	}

	yieldToMacrotask(): Promise<void> {
		return new Promise((resolve) => {
			setImmediate(resolve)
		})
	}

	checkpoint(_checkpointName: string): void {}
}

interface FakeTimerEntry {
	id: number
	dueAtMs: number
	intervalMs: number | null
	seq: number
	fn: () => void
	cancelled: boolean
}

interface FakeCompletionEntry {
	id: number
	label: string
	run: () => void
}

export class SimulatedCrashError extends Error {
	readonly checkpointName: string

	constructor(checkpointName: string, message?: string) {
		super(message ?? `Simulated crash at checkpoint '${checkpointName}'`)
		this.name = 'SimulatedCrashError'
		this.checkpointName = checkpointName
	}
}

export class FakeClock implements ClockPort {
	private currentMs: number
	private nextId = 1
	private nextSeq = 1
	private readonly timers = new Map<number, FakeTimerEntry>()
	private readonly macrotasks: Array<() => void> = []
	private readonly completions: FakeCompletionEntry[] = []
	private readonly crashHooks = new Map<string, { once: boolean; error?: Error }>()

	constructor(initialNowMs = 1_700_000_000_000) {
		this.currentMs = initialNowMs
	}

	now(): number {
		return this.currentMs
	}

	perfNow(): number {
		return this.currentMs
	}

	setNow(ms: number): void {
		if (ms < this.currentMs) {
			throw new Error(`FakeClock cannot move backwards (${ms} < ${this.currentMs})`)
		}
		this.currentMs = ms
	}

	setTimeout(fn: () => void, delayMs: number): ClockTimerHandle {
		const id = this.nextId++
		this.timers.set(id, {
			id,
			dueAtMs: this.currentMs + Math.max(0, delayMs),
			intervalMs: null,
			seq: this.nextSeq++,
			fn,
			cancelled: false,
		})
		return { id }
	}

	clearTimeout(handle: ClockTimerHandle | null | undefined): void {
		if (!handle) return
		const entry = this.timers.get(handle.id)
		if (entry && entry.intervalMs === null) {
			entry.cancelled = true
			this.timers.delete(handle.id)
		}
	}

	setInterval(fn: () => void, intervalMs: number): ClockTimerHandle {
		const id = this.nextId++
		const step = Math.max(1, intervalMs)
		this.timers.set(id, {
			id,
			dueAtMs: this.currentMs + step,
			intervalMs: step,
			seq: this.nextSeq++,
			fn,
			cancelled: false,
		})
		return { id }
	}

	clearInterval(handle: ClockTimerHandle | null | undefined): void {
		if (!handle) return
		const entry = this.timers.get(handle.id)
		if (entry && entry.intervalMs !== null) {
			entry.cancelled = true
			this.timers.delete(handle.id)
		}
	}

	yieldToMacrotask(): Promise<void> {
		return new Promise((resolve) => {
			this.macrotasks.push(resolve)
		})
	}

	enqueueCompletion(label: string, run: () => void): number {
		const id = this.nextId++
		this.completions.push({ id, label, run })
		return id
	}

	releaseNextCompletion(): boolean {
		const entry = this.completions.shift()
		if (!entry) return false
		entry.run()
		return true
	}

	releaseAllCompletions(): number {
		let count = 0
		while (this.completions.length > 0) {
			this.releaseNextCompletion()
			count += 1
		}
		return count
	}

	injectCrashAfter(checkpointName: string, options?: { once?: boolean; error?: Error }): void {
		this.crashHooks.set(checkpointName, {
			once: options?.once ?? true,
			error: options?.error,
		})
	}

	clearCrashHooks(): void {
		this.crashHooks.clear()
	}

	checkpoint(checkpointName: string): void {
		const hook = this.crashHooks.get(checkpointName)
		if (!hook) return
		if (hook.once) {
			this.crashHooks.delete(checkpointName)
		}
		throw hook.error ?? new SimulatedCrashError(checkpointName)
	}

	async drainMicrotasks(rounds = 8): Promise<void> {
		for (let i = 0; i < rounds; i++) {
			await Promise.resolve()
		}
	}

	drainMacrotasks(limit = 256): number {
		let executed = 0
		while (this.macrotasks.length > 0 && executed < limit) {
			const task = this.macrotasks.shift()!
			executed += 1
			task()
		}
		return executed
	}

	private pickNextDueTimer(upToMs: number): FakeTimerEntry | null {
		let best: FakeTimerEntry | null = null
		for (const entry of this.timers.values()) {
			if (entry.cancelled || entry.dueAtMs > upToMs) continue
			if (
				!best ||
				entry.dueAtMs < best.dueAtMs ||
				(entry.dueAtMs === best.dueAtMs && entry.seq < best.seq)
			) {
				best = entry
			}
		}
		return best
	}

	private pickEarliestTimer(includeIntervals = false): FakeTimerEntry | null {
		let best: FakeTimerEntry | null = null
		for (const entry of this.timers.values()) {
			if (entry.cancelled) continue
			if (!includeIntervals && entry.intervalMs !== null) continue
			if (
				!best ||
				entry.dueAtMs < best.dueAtMs ||
				(entry.dueAtMs === best.dueAtMs && entry.seq < best.seq)
			) {
				best = entry
			}
		}
		return best
	}

	private fireTimer(entry: FakeTimerEntry): void {
		if (entry.cancelled) return
		this.currentMs = Math.max(this.currentMs, entry.dueAtMs)
		if (entry.intervalMs !== null) {
			entry.dueAtMs = this.currentMs + entry.intervalMs
			entry.seq = this.nextSeq++
		} else {
			this.timers.delete(entry.id)
		}
		entry.fn()
	}

	async advanceBy(ms: number): Promise<void> {
		if (ms < 0) throw new Error(`advanceBy expects non-negative ms, got ${ms}`)
		const targetMs = this.currentMs + ms
		while (true) {
			await this.drainMicrotasks()
			if (this.macrotasks.length > 0) {
				this.drainMacrotasks(1)
				continue
			}
			const due = this.pickNextDueTimer(targetMs)
			if (!due) break
			this.fireTimer(due)
		}
		this.currentMs = targetMs
		await this.drainMicrotasks()
	}

	async advanceToNextTimer(options?: { includeIntervals?: boolean }): Promise<boolean> {
		const next = this.pickEarliestTimer(options?.includeIntervals ?? false)
		if (!next) return false
		await this.advanceBy(Math.max(0, next.dueAtMs - this.currentMs))
		return true
	}

	inspectPending(): {
		nowMs: number
		oneShotTimers: number
		intervalTimers: number
		macrotasks: number
		completions: string[]
	} {
		let oneShotTimers = 0
		let intervalTimers = 0
		for (const t of this.timers.values()) {
			if (t.cancelled) continue
			if (t.intervalMs === null) oneShotTimers += 1
			else intervalTimers += 1
		}
		return {
			nowMs: this.currentMs,
			oneShotTimers,
			intervalTimers,
			macrotasks: this.macrotasks.length,
			completions: this.completions.map((c) => c.label),
		}
	}

	async runToIdle(options?: {
		maxSteps?: number
		advanceTimers?: boolean
		onDeadlockSnapshot?: () => unknown
	}): Promise<number> {
		const maxSteps = options?.maxSteps ?? 10_000
		const advanceTimers = options?.advanceTimers ?? true
		let steps = 0

		while (true) {
			if (steps >= maxSteps) {
				const extra = options?.onDeadlockSnapshot ? options.onDeadlockSnapshot() : undefined
				throw new Error(
					`FakeClock.runToIdle exceeded maxSteps (${maxSteps}): ${JSON.stringify({
						clock: this.inspectPending(),
						snapshot: extra,
					})}`,
				)
			}
			await this.drainMicrotasks()

			if (this.macrotasks.length > 0) {
				this.drainMacrotasks(1)
				steps += 1
				continue
			}

			if (this.completions.length > 0) {
				this.releaseNextCompletion()
				steps += 1
				continue
			}

			if (advanceTimers) {
				const nextOneShot = this.pickEarliestTimer(false)
				if (nextOneShot) {
					this.fireTimer(nextOneShot)
					steps += 1
					continue
				}
			}

			await this.drainMicrotasks()
			if (
				this.macrotasks.length === 0 &&
				this.completions.length === 0 &&
				(!advanceTimers || this.pickEarliestTimer(false) === null)
			) {
				break
			}
		}

		return steps
	}
}
