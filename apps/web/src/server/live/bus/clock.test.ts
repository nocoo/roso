import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FakeClock, SimulatedCrashError, SystemClock } from './clock.ts'

describe('ClockPort (SystemClock & FakeClock)', () => {
	it('runs FakeClock timers, intervals, macrotask yields, completions, and crash hooks deterministically', async () => {
		const clock = new FakeClock(1000)
		const order: string[] = []

		assert.throws(() => clock.setNow(999), /cannot move backwards/)
		clock.setNow(1050)
		assert.equal(clock.now(), 1050)
		assert.equal(clock.perfNow(), 1050)

		const cancelled = clock.setTimeout(() => order.push('cancelled'), 10)
		clock.clearTimeout(cancelled)

		clock.setTimeout(() => order.push('t+50'), 50)
		clock.setTimeout(() => order.push('t+20-first'), 20)
		clock.setTimeout(() => order.push('t+20-second'), 20)

		let ticks = 0
		const iv = clock.setInterval(() => {
			ticks += 1
			order.push(`iv#${ticks}@${clock.now()}`)
			if (ticks >= 2) {
				clock.clearInterval(iv)
			}
		}, 30)

		void clock.yieldToMacrotask().then(() => {
			order.push(`macro@${clock.now()}`)
		})

		clock.enqueueCompletion('provider-A', () => {
			order.push(`compA@${clock.now()}`)
		})

		assert.equal(clock.inspectPending().completions.length, 1)
		await clock.advanceBy(25)
		assert.deepEqual(order, ['macro@1050', 't+20-first', 't+20-second'])

		await clock.runToIdle()
		assert.ok(order.includes('compA@1075'))
		assert.ok(order.includes('t+50'))

		await clock.advanceBy(60)
		assert.equal(ticks, 2)

		clock.injectCrashAfter('sqlite_commit_before_bus_publish')
		assert.throws(() => clock.checkpoint('sqlite_commit_before_bus_publish'), SimulatedCrashError)
		// Default once=true clears after first throw
		clock.checkpoint('sqlite_commit_before_bus_publish')
	})

	it('triggers FakeClock maxSteps deadlock fuse with diagnostic snapshot', async () => {
		const clock = new FakeClock(0)
		const scheduleForever = () => {
			clock.setTimeout(scheduleForever, 1)
		}
		scheduleForever()

		await assert.rejects(
			() =>
				clock.runToIdle({
					maxSteps: 12,
					onDeadlockSnapshot: () => ({ module: 'loop' }),
				}),
			/exceeded maxSteps \(12\)/,
		)
	})

	it('supports SystemClock timeouts, intervals, and macrotask yield', async () => {
		const sys = new SystemClock()
		assert.ok(sys.now() > 0)
		assert.ok(sys.perfNow() >= 0)

		let fired = false
		sys.setTimeout(() => {
			fired = true
		}, 5)
		const cancelH = sys.setTimeout(() => {
			throw new Error('must not fire')
		}, 50)
		sys.clearTimeout(cancelH)

		let ivTicks = 0
		const ivH = sys.setInterval(() => {
			ivTicks += 1
		}, 5)
		await sys.yieldToMacrotask()
		await new Promise((r) => setTimeout(r, 20))
		sys.clearInterval(ivH)

		assert.equal(fired, true)
		assert.ok(ivTicks >= 1)
	})
})
