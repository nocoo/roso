import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AiTelemetryEntry, TranscriptTurn } from '../../shared/types.ts'
import type { LiveStageModelsSummary } from '../viewmodels/sessionState.ts'
import {
	DEFAULT_HYPOTHESIS_HOLD_MS,
	deriveStageRowDensity,
	type LiveStageInput,
	LiveStageStore,
	longestCommonGraphemePrefix,
	resolveStageSpeakerTone,
	type StageTimerPort,
} from './liveStageViewModel.ts'

function createFakeTimers() {
	let nextId = 1
	const pending = new Map<number, { cb: () => void; ms: number }>()
	const timer: StageTimerPort = {
		setTimeout(cb, ms) {
			const id = nextId++
			pending.set(id, { cb, ms })
			return id as unknown as ReturnType<typeof setTimeout>
		},
		clearTimeout(id) {
			pending.delete(id as unknown as number)
		},
	}
	return {
		timer,
		count: () => pending.size,
		flushNext() {
			const first = pending.entries().next().value
			if (!first) return false
			pending.delete(first[0])
			first[1].cb()
			return true
		},
	}
}

function makeTurn(overrides: Partial<TranscriptTurn> & { id: string }): TranscriptTurn {
	return {
		at: '00:10',
		track: 'remote',
		speaker: '远端-1',
		text: `Line for ${overrides.id}`,
		startMs: 1000,
		endMs: 2000,
		final: false,
		...overrides,
	}
}

function makeModels(overrides?: Partial<LiveStageModelsSummary>): LiveStageModelsSummary {
	return {
		stt: {
			key: 'stt',
			telemetryKind: 'stt',
			label: '转录',
			title: 'STT Agent',
			model: 'gemini-transcribe-live-1',
			state: 'busy',
			statusText: '实时识别中',
		},
		batch: {
			key: 'batch',
			telemetryKind: 'batch',
			label: '精校',
			title: 'Batch Agent',
			model: 'MAI-Transcribe-2.5',
			state: 'ok',
			statusText: '就绪',
		},
		workspace: {
			key: 'workspace',
			telemetryKind: 'workspace',
			label: '整理',
			title: 'Workspace Agent',
			model: 'group/workflow',
			state: 'ok',
			statusText: '监听中',
		},
		translation: {
			key: 'translation',
			telemetryKind: 'translation',
			label: '翻译',
			title: 'Translation Agent',
			model: 'group/coding',
			state: 'idle',
			statusText: '已关闭',
		},
		...overrides,
	}
}

function makeInput(overrides?: Partial<LiveStageInput>): LiveStageInput {
	return {
		meetingId: 'mtg-1',
		meetingStatus: 'live',
		paused: false,
		interimTurns: [],
		latestCommittedTurn: null,
		turns: [],
		entities: [],
		attendees: [],
		people: [],
		speakerOrderMap: new Map(),
		stageModels: makeModels(),
		telemetry: [],
		...overrides,
	}
}

describe('LiveStageStore pure MVVM view model', () => {
	it('derives row density and speaker tones deterministically', () => {
		assert.equal(deriveStageRowDensity(0), 'idle')
		assert.equal(deriveStageRowDensity(1), 'single')
		assert.equal(deriveStageRowDensity(2), 'dual')
		assert.equal(deriveStageRowDensity(3), 'dense')
		assert.equal(deriveStageRowDensity(6), 'dense')

		const order = new Map([['远端-A', 2]])
		assert.equal(resolveStageSpeakerTone('mic', '我', order), 'me')
		assert.equal(resolveStageSpeakerTone('remote', '远端-A (Alice)', order), 'remote-3')
		assert.equal(resolveStageSpeakerTone('remote', '远端-4'), 'remote-4')
		assert.equal(resolveStageSpeakerTone('remote', 'Guest'), 'remote-1')
	})

	it('preserves unaffected capsule chip references under rapid status/telemetry churn', () => {
		const fake = createFakeTimers()
		const store = new LiveStageStore(makeInput(), { timer: fake.timer })
		let notifications = 0
		store.subscribe(() => {
			notifications += 1
		})

		const s0 = store.getSnapshot()
		const batch0 = s0.capsulesByKey.batch
		const ws0 = s0.capsulesByKey.workspace
		const tr0 = s0.capsulesByKey.translation
		const keys0 = s0.capsuleKeys

		const telemetry: AiTelemetryEntry[] = [
			{
				id: 'tel-1',
				at: new Date().toISOString(),
				kind: 'stt',
				model: 'gemini',
				label: 'Interim',
				status: 'running',
			},
			{
				id: 'tel-2',
				at: new Date().toISOString(),
				kind: 'batch',
				model: 'MAI-Transcribe-2.5',
				label: 'Settled',
				status: 'ok',
			},
		]

		// Only STT changes statusText; Batch/Workspace/Translation MUST keep identical object references
		store.update(
			makeInput({
				telemetry,
				stageModels: makeModels({
					stt: {
						key: 'stt',
						telemetryKind: 'stt',
						label: '转录',
						title: 'STT Agent',
						model: 'gemini-transcribe-live-1',
						state: 'ok',
						statusText: '监听中',
					},
				}),
			}),
		)

		const s1 = store.getSnapshot()
		assert.equal(notifications, 1)
		assert.equal(s1.capsuleKeys, keys0)
		assert.notEqual(s1.capsulesByKey.stt, s0.capsulesByKey.stt)
		assert.equal(s1.capsulesByKey.batch, batch0)
		assert.equal(s1.capsulesByKey.workspace, ws0)
		assert.equal(s1.capsulesByKey.translation, tr0)

		// Identical logical update emits zero subscriber notifications
		store.update(
			makeInput({
				telemetry,
				stageModels: makeModels({
					stt: {
						key: 'stt',
						telemetryKind: 'stt',
						label: '转录',
						title: 'STT Agent',
						model: 'gemini-transcribe-live-1',
						state: 'ok',
						statusText: '监听中',
					},
				}),
			}),
		)
		assert.equal(notifications, 1)

		assert.deepEqual(
			store.getRecentTelemetry('stt', 5).map((e) => e.id),
			['tel-1'],
		)
		assert.deepEqual(
			store.getRecentTelemetry('batch', 5).map((e) => e.id),
			['tel-2'],
		)
		store.dispose()
	})

	it('manages hold/linger transitions, pause clearing, meeting switch, and dispose cleanly', () => {
		const fake = createFakeTimers()
		const liveTurn = makeTurn({ id: 't-live', text: 'Streaming hello' })
		const committedTurn = makeTurn({ id: 't-done', final: true, text: 'Committed fallback' })
		const store = new LiveStageStore(makeInput({ interimTurns: [liveTurn] }), {
			holdMs: 6000,
			timer: fake.timer,
		})

		assert.equal(store.getSnapshot().streaming, true)
		assert.equal(store.getSnapshot().lingering, false)
		assert.equal(store.getSnapshot().rows[0]?.showCaret, true)

		// Interim stops -> holds last turn with lingering flag & starts timer
		store.update(makeInput({ interimTurns: [], latestCommittedTurn: committedTurn }))
		assert.equal(store.getSnapshot().streaming, false)
		assert.equal(store.getSnapshot().lingering, true)
		assert.equal(store.getSnapshot().rows[0]?.turn.id, 't-live')
		assert.equal(store.getSnapshot().rows[0]?.showCaret, false)
		assert.equal(fake.count(), 1)

		// Timer expires -> falls back cleanly to latestCommittedTurn
		assert.equal(fake.flushNext(), true)
		assert.equal(store.getSnapshot().rows[0]?.turn.id, 't-done')
		assert.equal(store.getSnapshot().lingering, true)

		// Switch meeting while holding -> clears previous meeting text immediately
		store.update(makeInput({ meetingId: 'mtg-1', interimTurns: [liveTurn] }))
		store.update(makeInput({ meetingId: 'mtg-2', interimTurns: [] }))
		assert.equal(store.getSnapshot().rows.length, 0)
		assert.equal(fake.count(), 0)

		// Pause cancels active hold timer immediately
		store.update(makeInput({ meetingId: 'mtg-2', interimTurns: [liveTurn] }))
		store.update(makeInput({ meetingId: 'mtg-2', interimTurns: [] }))
		assert.equal(fake.count(), 1)
		store.update(makeInput({ meetingId: 'mtg-2', paused: true, interimTurns: [] }))
		assert.equal(fake.count(), 0)
		assert.equal(store.getSnapshot().rows.length, 0)

		// Dispose clears pending hold timer
		store.update(makeInput({ meetingId: 'mtg-2', interimTurns: [liveTurn] }))
		store.update(makeInput({ meetingId: 'mtg-2', interimTurns: [] }))
		assert.equal(fake.count(), 1)
		store.dispose()
		assert.equal(fake.count(), 0)
	})

	it('caps overflow count cleanly at 3 visible rows and caches speaker candidates across interim updates', () => {
		const fake = createFakeTimers()
		const largeTurns: TranscriptTurn[] = Array.from({ length: 500 }, (_, i) =>
			makeTurn({
				id: `hist-${i}`,
				final: true,
				speaker: i % 2 === 0 ? '远端-1' : '远端-2',
				text: `History turn ${i}`,
			}),
		)
		const sixSimultaneous: TranscriptTurn[] = Array.from({ length: 6 }, (_, i) =>
			makeTurn({
				id: `sim-${i}`,
				track: i === 0 ? 'mic' : 'remote',
				speaker: i === 0 ? '我' : `远端-${i}`,
				text: `Speaker ${i} talking`,
			}),
		)

		const sharedEntities: LiveStageInput['entities'] = []
		const store = new LiveStageStore(
			makeInput({ turns: largeTurns, entities: sharedEntities, interimTurns: sixSimultaneous }),
			{
				timer: fake.timer,
			},
		)
		const snap = store.getSnapshot()
		assert.equal(snap.density, 'dense')
		assert.equal(snap.totalSpeakerCount, 6)
		assert.equal(snap.overflowSpeakerCount, 3)

		const candA = store.getSpeakerCandidates('remote')
		// Updating interim text while turns/entities references stay unchanged MUST reuse cached candidates
		store.update(
			makeInput({
				turns: largeTurns,
				entities: sharedEntities,
				interimTurns: sixSimultaneous.map((t, i) => (i === 5 ? { ...t, text: 'Updated word' } : t)),
			}),
		)
		const candB = store.getSpeakerCandidates('remote')
		assert.equal(candB, candA)

		// UI overlay state toggles cleanly and resets invalid capsule key
		store.setOpenCapsuleKey('stt')
		assert.equal(store.getSnapshot().openCapsuleKey, 'stt')
		store.setOpenCapsuleKey('diarization')
		assert.equal(store.getSnapshot().openCapsuleKey, 'diarization')
		store.update(makeInput({ turns: largeTurns, stageModels: makeModels() }))
		assert.equal(store.getSnapshot().openCapsuleKey, null)

		store.setTranslationDialogOpen(true)
		assert.equal(store.getSnapshot().translationDialogOpen, true)
		store.dispose()
	})

	it('syncs held turn speaker on override and pins active row while assign popover is open', () => {
		const fake = createFakeTimers()
		const interim = makeTurn({ id: 'interim-1', track: 'remote', speaker: '远端-1', text: 'Hi' })
		const committedRemote = makeTurn({
			id: 't-1',
			track: 'remote',
			speaker: '远端-1',
			text: 'Hi',
			final: true,
		})
		const committedMic = makeTurn({
			id: 't-2',
			track: 'mic',
			speaker: '我',
			text: 'Hello',
			final: true,
		})

		const store = new LiveStageStore(makeInput({ interimTurns: [interim] }), {
			holdMs: 6000,
			timer: fake.timer,
		})
		// Interim commits -> lingering heldTurn
		store.update(
			makeInput({
				interimTurns: [],
				turns: [committedRemote],
				latestCommittedTurn: committedRemote,
			}),
		)
		assert.equal(store.getSnapshot().rows[0]?.turn.speaker, '远端-1')

		// Override updates committed turn -> lingering heldTurn speaker MUST sync immediately
		const overriddenRemote = { ...committedRemote, speaker: '远端-1 (Alice Chen)' }
		store.update(
			makeInput({
				interimTurns: [],
				turns: [overriddenRemote],
				latestCommittedTurn: overriddenRemote,
			}),
		)
		assert.equal(store.getSnapshot().rows[0]?.turn.speaker, '远端-1 (Alice Chen)')

		// Open assign popover on lingering committed turn -> incoming mic turn must not swap row while open
		assert.equal(fake.flushNext(), true)
		store.setAssignPopoverOpen(true)
		store.update(
			makeInput({
				interimTurns: [],
				turns: [overriddenRemote, committedMic],
				latestCommittedTurn: committedMic,
			}),
		)
		assert.equal(store.getSnapshot().rows[0]?.turn.id, 't-1')

		// Closing popover resumes normal latestCommittedTurn view
		store.setAssignPopoverOpen(false)
		assert.equal(store.getSnapshot().rows[0]?.turn.id, 't-2')
		store.dispose()
	})

	it('computes grapheme-safe LCP smooth refine tails and per-track 240ms anti-flicker hypothesis holds', () => {
		assert.equal(longestCommonGraphemePrefix('今天天气很好', '今天天气很晴朗'), '今天天气很')
		assert.equal(longestCommonGraphemePrefix('Hi 👨‍👩‍👧‍👦 ok', 'Hi 👨‍👩‍👧‍👦 no'), 'Hi 👨‍👩‍👧‍👦 ')

		const fake = createFakeTimers()
		const store = new LiveStageStore(
			makeInput({
				interimTurns: [
					makeTurn({
						id: 'interim-remote',
						track: 'remote',
						text: '今天天气很好',
						confirmedText: '今天天气',
						hypothesisText: '很好',
					}),
					makeTurn({
						id: 'interim-mic',
						track: 'mic',
						speaker: '我',
						text: '收到',
						confirmedText: '收到',
						hypothesisText: '了',
					}),
				],
			}),
			{ holdMs: 6000, hypothesisHoldMs: DEFAULT_HYPOTHESIS_HOLD_MS, timer: fake.timer },
		)

		const r0 = store.getSnapshot().rows.find((r) => r.turn.track === 'remote')!
		assert.equal(r0.stablePrefix, '')
		assert.equal(r0.freshTail, '今天天气')
		assert.equal(r0.hypothesisTail, '很好')
		assert.equal(r0.refineSeq, 1)

		// 1. Momentary hypothesis blank while confirmed unchanged -> held for 240ms (no flicker!)
		store.update(
			makeInput({
				interimTurns: [
					makeTurn({
						id: 'interim-remote',
						track: 'remote',
						text: '今天天气',
						confirmedText: '今天天气',
						hypothesisText: '',
					}),
					makeTurn({
						id: 'interim-mic',
						track: 'mic',
						speaker: '我',
						text: '收到',
						confirmedText: '收到',
						hypothesisText: '了',
					}),
				],
			}),
		)
		const rHeld = store.getSnapshot().rows.find((r) => r.turn.track === 'remote')!
		assert.equal(rHeld.hypothesisTail, '很好')
		assert.equal(rHeld.refineSeq, 1)
		assert.equal(fake.count(), 1)

		// 2. Hypothesis hold expires -> clears smoothly
		assert.equal(fake.flushNext(), true)
		assert.equal(
			store.getSnapshot().rows.find((r) => r.turn.track === 'remote')?.hypothesisTail,
			'',
		)

		// 3. Incremental append -> LCP keeps stablePrefix solid and animates ONLY freshTail
		store.update(
			makeInput({
				interimTurns: [
					makeTurn({
						id: 'interim-remote',
						track: 'remote',
						text: '今天天气很晴朗',
						confirmedText: '今天天气很晴朗',
						hypothesisText: '我们走',
					}),
					makeTurn({
						id: 'interim-mic',
						track: 'mic',
						speaker: '我',
						text: '收到',
						confirmedText: '收到',
						hypothesisText: '了',
					}),
				],
			}),
		)
		const rGrow = store.getSnapshot().rows.find((r) => r.turn.track === 'remote')!
		assert.equal(rGrow.stablePrefix, '今天天气')
		assert.equal(rGrow.freshTail, '很晴朗')
		assert.equal(rGrow.hypothesisTail, '我们走')
		assert.equal(rGrow.refineSeq, 2)

		// 4. Commit left-trim on remote keeps overlap suffix rock-solid without re-flashing,
		// AND clearing mic track NEVER disturbs remote's presentation state!
		store.update(
			makeInput({
				interimTurns: [
					makeTurn({
						id: 'interim-remote',
						track: 'remote',
						text: '晴朗　出发',
						confirmedText: '晴朗　出发',
						hypothesisText: '',
					}),
				],
			}),
		)
		const rTrim = store.getSnapshot().rows.find((r) => r.turn.track === 'remote')!
		assert.equal(rTrim.stablePrefix, '晴朗')
		assert.equal(rTrim.freshTail, '　出发')
		assert.equal(rTrim.hypothesisTail, '', 'confirmed change drops stale hypothesis immediately')

		// 5. Pure-hypothesis turn (confirmedText === '') renders hypothesis once with zero duplication
		store.update(
			makeInput({
				interimTurns: [
					makeTurn({
						id: 'interim-remote',
						track: 'remote',
						text: '正在识别中',
						confirmedText: '',
						hypothesisText: '正在识别中',
					}),
				],
			}),
		)
		const rPureHyp = store.getSnapshot().rows[0]!
		assert.equal(rPureHyp.stablePrefix, '')
		assert.equal(rPureHyp.freshTail, '')
		assert.equal(rPureHyp.hypothesisTail, '正在识别中')

		// 6. Pause clears all row presentations immediately
		store.update(makeInput({ paused: true, interimTurns: [] }))
		assert.equal(store.getSnapshot().rows.length, 0)
		assert.equal(fake.count(), 0)
		store.dispose()

		// 7. holdMs: 0 (used by TranscriptLiveCache) clears rows synchronously on commit with zero timer
		const cacheStore = new LiveStageStore(makeInput({ interimTurns: [] }), {
			holdMs: 0,
			timer: fake.timer,
		})
		cacheStore.update(
			makeInput({
				interimTurns: [makeTurn({ id: 'cache-1', text: '正在缓存', confirmedText: '正在缓存' })],
			}),
		)
		assert.equal(cacheStore.getSnapshot().rows.length, 1)
		cacheStore.update(makeInput({ interimTurns: [] }))
		assert.equal(cacheStore.getSnapshot().rows.length, 0)
		assert.equal(fake.count(), 0)
		cacheStore.dispose()
	})
})
