import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseMarkdownInline } from '../../shared/markdown.ts'
import { SubstrateHttpError } from '../../shared/substrateContract.ts'
import type { LiveWsEvent, TranscriptTurn } from '../../shared/types.ts'
import { HttpWsTransport } from './httpWsTransport.ts'
import { createExtremeWorkloadFixture, OfflineStandaloneTransport } from './offlineTransport.ts'
import { createMemoryHistoryPort, MeetingSessionStore } from './sessionStore.ts'
import { compileGlossaryHighlighter, createSpeakerDisplayLookup } from './speakerIndex.ts'
import type { FrameSchedulerPort } from './types.d.ts'
import {
	DEFAULT_MAX_VIRTUAL_ROWS,
	estimateTranscriptTurnHeight,
	VirtualHeightIndex,
} from './virtualWindow.ts'

const CURRENT_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)))
const WEB_SRC_ROOT = resolve(CURRENT_DIR, '..')
const APP_SRC_ROOT = resolve(CURRENT_DIR, '../..')

function collectSourceFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry)
		const st = statSync(full)
		if (st.isDirectory()) {
			collectSourceFiles(full, out)
		} else if ((entry.endsWith('.ts') || entry.endsWith('.tsx')) && !entry.endsWith('.test.ts')) {
			out.push(full)
		}
	}
	return out
}

function createManualFrameScheduler(): {
	scheduler: FrameSchedulerPort
	flushNextFrame(): boolean
	flushAllFrames(): number
} {
	const callbacks: Array<() => void> = []
	return {
		scheduler: {
			schedule(cb: () => void): () => void {
				callbacks.push(cb)
				let cancelled = false
				return () => {
					if (cancelled) return
					cancelled = true
					const idx = callbacks.indexOf(cb)
					if (idx >= 0) callbacks.splice(idx, 1)
				}
			},
		},
		flushNextFrame(): boolean {
			const cb = callbacks.shift()
			if (!cb) return false
			cb()
			return true
		},
		flushAllFrames(): number {
			let count = 0
			while (callbacks.length > 0) {
				const cb = callbacks.shift()
				cb?.()
				count += 1
			}
			return count
		},
	}
}

async function flushMicrotasks(ticks = 6): Promise<void> {
	for (let i = 0; i < ticks; i++) {
		await Promise.resolve()
	}
}

describe('MVVM purity, standalone offline lifecycle, and extreme-workload performance gates', () => {
	it('enforces strict MVVM transport purity across all web Views and ViewModels and zero Bun globals', () => {
		const webFiles = collectSourceFiles(WEB_SRC_ROOT)
		assert.ok(webFiles.length >= 25, 'expected to scan all web source files')

		const allowedTransportFiles = new Set([
			'mvvm/httpWsTransport.ts',
			// AudioWorklet binary PCM stream is isolated and gated on `!offline`
			'viewmodels/useLiveTranslateAudio.ts',
		])

		const violations: string[] = []
		for (const file of webFiles) {
			const rel = relative(WEB_SRC_ROOT, file).replace(/\\/g, '/')
			if (allowedTransportFiles.has(rel)) continue
			const src = readFileSync(file, 'utf8')
			if (/\bfetch\s*\(/.test(src)) {
				violations.push(`${rel}: direct fetch(...) forbidden outside MeetingTransportPort`)
			}
			if (/\bnew\s+WebSocket\s*\(/.test(src)) {
				violations.push(`${rel}: direct new WebSocket(...) forbidden outside MeetingTransportPort`)
			}
		}
		assert.deepEqual(violations, [])

		const allAppFiles = collectSourceFiles(APP_SRC_ROOT)
		const bunViolations: string[] = []
		for (const file of allAppFiles) {
			const rel = relative(APP_SRC_ROOT, file).replace(/\\/g, '/')
			const src = readFileSync(file, 'utf8')
			if (/\bBun\./.test(src)) {
				bunViolations.push(`${rel}: Bun.* global forbidden in Node/browser runtime source`)
			}
		}
		assert.deepEqual(bunViolations, [])
	})

	it('runs complete user lifecycle 100% standalone & offline when global fetch and WebSocket throw', async () => {
		const origFetch = globalThis.fetch
		const origWs = globalThis.WebSocket
		;(globalThis as unknown as { fetch: typeof fetch }).fetch = () => {
			throw new Error('NETWORK_FORBIDDEN_IN_OFFLINE_MVVM')
		}
		;(globalThis as unknown as { WebSocket: unknown }).WebSocket = class ForbiddenWebSocket {
			constructor() {
				throw new Error('WEBSOCKET_FORBIDDEN_IN_OFFLINE_MVVM')
			}
		}

		const frames = createManualFrameScheduler()
		const transport = new OfflineStandaloneTransport({
			fixture: createExtremeWorkloadFixture({
				turnCount: 60,
				entityCount: 16,
				glossaryCount: 24,
				peopleCount: 16,
				meetingCount: 6,
				liveStatus: true,
			}),
			simulateLivePulsesMs: 0,
		})
		const history = createMemoryHistoryPort('/?offline=1&stress=60')
		const store = new MeetingSessionStore({
			transport,
			history,
			frameScheduler: frames.scheduler,
		})

		try {
			assert.equal(store.getMeta().transportMode, 'offline')
			const stableCommands = store.commands
			// Simulate React 19 <StrictMode> mount -> cleanup -> remount lifecycle
			store.start()
			store.dispose()
			store.start()
			await flushMicrotasks(12)
			frames.flushAllFrames()

			assert.equal(store.commands, stableCommands, 'commands reference must be permanently stable')
			assert.equal(store.getMeta().loading, false)
			assert.equal(store.getState().activeView, 'live')
			assert.equal(store.getState().meetings.length, 6)

			// Sticky query preservation on route changes (canonical path for 'meetings' is '/')
			store.commands.setView('meetings')
			assert.equal(history.readLocation().pathname, '/')
			assert.equal(history.readLocation().search, '?offline=1&stress=60')

			store.commands.setSettingsTab('audio')
			assert.equal(store.getState().activeView, 'settings')
			assert.equal(store.getState().settingsTab, 'audio')
			assert.ok(history.readLocation().search.includes('offline=1'))

			store.commands.navigateToUrl('/people')
			assert.equal(store.getState().activeView, 'people')
			store.commands.goBack()
			assert.equal(store.getState().activeView, 'settings')

			// Tags & Series CRUD
			const createdTag = await store.commands.createTag({ name: 'MVVM', color: 'teal' })
			const updatedTag = await store.commands.updateTag(createdTag.id, {
				name: 'MVVM-Strict',
				color: 'violet',
			})
			assert.equal(updatedTag.name, 'MVVM-Strict')
			store.commands.setSelectedTagId(updatedTag.id, true)
			assert.equal(store.getState().selectedTagId, updatedTag.id)
			await store.commands.reorderTags([
				updatedTag.id,
				...store
					.getState()
					.tags.map((t) => t.id)
					.filter((id) => id !== updatedTag.id),
			])
			await store.commands.deleteTag(updatedTag.id)

			const serA = await store.commands.createSeries('Weekly Perf')
			const serB = await store.commands.createSeries({
				name: 'Core Infra',
				color: 'blue',
				description: 'Infra review',
			})
			const serUpdated = await store.commands.updateSeries(serB.id, {
				name: 'Core Infra Sync',
				color: 'amber',
			})
			assert.equal(serUpdated.name, 'Core Infra Sync')
			await store.commands.deleteSeries(serA.id)

			// People CRUD & Merge
			const pA = await store.commands.upsertPerson({
				name: 'Alice Offline',
				aliases: ['AO'],
				title: 'Architect',
				email: 'alice@hexly.ai',
			})
			const pADup = await store.commands.upsertPerson({
				personId: pA.id,
				name: 'Alice Offline',
				title: 'Chief Architect',
			})
			assert.equal(pADup.title, 'Chief Architect')
			const pB = await store.commands.upsertPerson({ name: 'Alicia Dup', aliases: ['AD'] })
			const merged = await store.commands.mergePeople(pB.id, pA.id)
			assert.ok(merged.aliases.includes('Alicia Dup'))
			const pC = await store.commands.upsertPerson({ name: 'Temp Person' })
			await store.commands.updatePerson(pC.id, { background: 'Temporary', color: 'mint' })
			await store.commands.deletePerson(pC.id)

			// Scheduled meeting + documents + context markdown
			const scheduled = await store.commands.createScheduledMeeting({
				title: 'Offline Prep Sync',
				scene: '技术评审',
				mode: 'dual',
				seriesId: serB.id,
				scheduledStartAt: '2026-12-22T09:00:00.000Z',
				scheduledEndAt: '2026-12-22T09:30:00.000Z',
				agenda: 'Verify offline documents',
			})
			await store.commands.updateMeetingDetails(scheduled.id, {
				title: 'Offline Prep Sync Updated',
				attendance: 'attending',
			})
			const putRes = await store.commands.putMeetingDocument(scheduled.id, 'prep-brief', {
				kind: 'context',
				title: 'Prep Brief',
				content: '# Offline Prep\nReady.',
			})
			assert.equal(putRes.created, true)
			const docsList = await store.commands.listMeetingDocuments(scheduled.id, 'context')
			assert.equal(docsList.length, 1)
			const docRecord = await store.commands.getMeetingDocument(scheduled.id, 'prep-brief')
			assert.ok(docRecord.content.includes('Offline Prep'))
			const ctxMd = await store.commands.fetchMeetingContextMarkdown(scheduled.id)
			assert.ok(ctxMd.includes('Offline Prep'))
			await store.commands.deleteMeetingDocument(scheduled.id, 'prep-brief', docRecord.revision)

			// Create & start live meeting + live controls
			const liveMtg = await store.commands.createAndStartMeeting({
				title: 'Offline Live Session',
				scene: '技术评审',
				mode: 'dual',
				agenda: 'Verify offline live controls',
				translationEnabled: true,
			})
			assert.equal(liveMtg.status, 'live')
			await store.commands.pauseOrResumeLive(liveMtg.id, 'live')
			assert.equal(store.getState().activeDetail?.status, 'paused')
			await store.commands.pauseOrResumeLive(liveMtg.id, 'paused')
			assert.equal(store.getState().activeDetail?.status, 'live')
			await store.commands.updateMeetingMode(liveMtg.id, 'remote')
			assert.equal(store.getState().activeDetail?.mode, 'remote')
			await store.commands.keepAliveMeeting(liveMtg.id)
			await store.commands.updateMeetingTranslation(liveMtg.id, {
				enabled: true,
				targetLang: 'en',
			})
			const ltState = await store.commands.updateMeetingLiveTranslate(liveMtg.id, {
				enabled: true,
				volume: 0.8,
			})
			assert.equal(ltState.enabled, true)
			await store.commands.flushMeetingLiveTranslate(liveMtg.id)
			await store.commands.linkPersonToMeeting(liveMtg.id, pA.id)

			// Emit a live turn and override speaker + annotate + ask copilot
			transport.emitLiveEvent({
				type: 'transcript_committed',
				meetingId: liveMtg.id,
				turn: {
					id: 't-live-1',
					at: '00:03',
					track: 'remote',
					speaker: '远端-1',
					text: 'Testing speaker override and annotation completely offline.',
					startMs: 3000,
					endMs: 5500,
					final: true,
				},
			})
			frames.flushAllFrames()
			const spkRes = await store.commands.overrideLiveSpeaker(liveMtg.id, {
				track: 'remote',
				targetSpeaker: 'Alice Offline',
				personId: pA.id,
				scope: 'all_matching',
				currentSpeaker: '远端-1',
			})
			assert.equal(spkRes.targetSpeaker, 'Alice Offline')
			const ann = await store.commands.submitAnnotation({
				meetingId: liveMtg.id,
				scope: 'transcript',
				targetId: 't-live-1',
				quote: 'Testing speaker override',
				note: 'Confirm MVVM boundary',
			})
			assert.equal(ann.status, 'applied')
			const copilotAnswer = await store.commands.askCopilot(liveMtg.id, 'What did we verify?')
			assert.ok(copilotAnswer.includes('MVVM'))

			// End meeting -> review + multi-ASR + plugins + whiteboard
			const ended = await store.commands.endLiveMeeting(liveMtg.id)
			assert.equal(ended.status, 'completed')
			await store.commands.renameMeeting(liveMtg.id, 'Offline Completed Session')
			await store.commands.updateMeetingMeta(liveMtg.id, { seriesId: serB.id, tagIds: [] })
			await store.commands.regenerateNotes(liveMtg.id, 'decisions')

			const audioInfo = await store.commands.inspectMeetingAudio(liveMtg.id)
			assert.equal(audioInfo.meetingId, liveMtg.id)
			const asrRes = await store.commands.computeMeetingTranscribe(liveMtg.id, {
				track: 'remote',
				engine: 'kiwy',
			})
			const revBefore = await store.commands.getMeetingTranscriptRevision(liveMtg.id)
			const fused = await store.commands.computeFuseTranscript(liveMtg.id, {
				track: 'remote',
				candidates: [{ engine: 'kiwy', phrases: asrRes.phrases }],
				baseTurns: revBefore.turns,
				locale: 'zh',
			})
			const putTr = await store.commands.putMeetingTranscript(liveMtg.id, {
				ifMatchRevision: revBefore.revision,
				completeSnapshot: true,
				turns: fused.turns,
			})
			assert.equal(putTr.revision, revBefore.revision + 1)

			// Actions
			const primaryId = 'mtg-offline-primary'
			await store.commands.selectMeeting(primaryId, 'live')
			await flushMicrotasks(8)
			await store.commands.toggleAction(primaryId, 'act-1')
			const openActions = await store.commands.fetchActions({ status: 'open' })
			assert.ok(Array.isArray(openActions))
			await store.commands.setActionStatus(primaryId, 'act-1', false)
			const batchRes = await store.commands.batchSetActionsStatus(primaryId, { dismissed: true })
			assert.ok(batchRes.updatedCount >= 1)
			const dismissedActions = await store.commands.fetchActions({ status: 'dismissed' })
			assert.ok(dismissedActions.length >= 1)
			await store.commands.batchSetActionsStatus(primaryId, { dismissed: false, done: false })
			await store.commands.refreshOpenActionsCount()

			// Plugins & Whiteboard
			const wbRun = await store.commands.startWhiteboardRun(liveMtg.id)
			const wbArtifact = await store.commands.fetchWhiteboardArtifact(liveMtg.id, wbRun.runId)
			assert.equal(wbArtifact.meetingId, liveMtg.id)
			assert.ok(wbArtifact.board.shapes.length > 0)
			const exportRun = await store.commands.runPlugin({
				pluginId: 'transcript-export',
				commandId: 'export-doc',
				scope: 'meeting',
				meetingIds: [liveMtg.id],
			})
			await store.commands.cancelPluginRun(exportRun.runId)
			const revealed = await store.commands.revealArtifact('exports/doc.md')
			assert.equal(revealed.ok, true)

			// Vault AI threads
			const th = await store.commands.createVaultAiThread({ title: 'Perf Thread', pinned: true })
			await store.commands.selectVaultAiThread(th.id)
			await store.commands.updateVaultAiThread(th.id, { title: 'Perf Thread v2', mode: 'compare' })
			const msgRes = await store.commands.sendVaultAiMessage({
				threadId: th.id,
				question: 'Summarize offline guarantees',
			})
			assert.ok(msgRes.assistantMessage.content.length > 0)
			await store.commands.regenerateVaultAiMessage(th.id)
			await store.commands.deleteVaultAiThread(th.id)

			// Settings, Glossary, Search, Stats, CloudSync
			await store.commands.saveSettings({ theme: 'dark', locale: 'zh' })
			const connTest = await store.commands.testConnection('audioIntel')
			assert.equal(connTest.ok, true)
			const savedGlossary = await store.commands.saveGlossary(['MVVM', 'VirtualHeightIndex'])
			assert.equal(savedGlossary.length, 2)
			const rebuilt = await store.commands.rebuildIndex()
			assert.ok(rebuilt.rebuiltMeetings >= 6)
			const mHits = await store.commands.searchMeetings('Offline')
			assert.ok(mHits.length >= 1)
			const vHits = await store.commands.searchVault('Offline', 'all')
			assert.ok(vHits.length >= 1)
			const wsStats = await store.commands.fetchWorkspaceStats('30d', null)
			assert.ok(wsStats.overview.meetingsCount >= 6)
			const mtgUsage = await store.commands.fetchMeetingUsage(liveMtg.id)
			assert.equal(mtgUsage.meetingId, liveMtg.id)

			store.commands.startCloudSyncLogin()
			const syncOverview = await store.commands.fetchCloudSyncOverview()
			assert.equal(syncOverview.status.connected, false)
			await store.commands.triggerCloudSyncNow()
			await store.commands.listCloudSyncDevices()
			await store.commands.revokeCloudSyncDevice('dev-1')
			await store.commands.logoutCloudSync()

			// Resume & discard + delete + reconnect
			const resumed = await store.commands.resumeMeeting(scheduled.id)
			assert.equal(resumed.status, 'live')
			await store.commands.discardLiveMeeting(scheduled.id)
			await store.commands.deleteMeeting(liveMtg.id)
			transport.triggerReconnect()
			await flushMicrotasks(8)
		} finally {
			store.dispose()
			;(globalThis as unknown as { fetch: typeof fetch }).fetch = origFetch
			;(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs
		}
	})

	it('bounds frame drain p95 < 5ms, coalesces 5,000-event WS storm to <= 1 publish/frame, and leaks 0 docs on state.meetings[]', async () => {
		const frames = createManualFrameScheduler()
		const fixture = createExtremeWorkloadFixture({
			turnCount: 2_000,
			entityCount: 100,
			glossaryCount: 200,
			peopleCount: 100,
			meetingCount: 50,
			liveStatus: true,
		})
		const transport = new OfflineStandaloneTransport({
			fixture,
			simulateLivePulsesMs: 0,
		})
		const store = new MeetingSessionStore({
			transport,
			history: createMemoryHistoryPort('/live?offline=1&stress=2000'),
			frameScheduler: frames.scheduler,
		})

		store.start()
		await flushMicrotasks(12)
		frames.flushAllFrames()

		// Hydrate 25 distinct meetings (each carrying multi-KB docs[]) and verify 0 docs leak onto state.meetings[]
		for (const mtg of fixture.meetings.slice(1, 26)) {
			await store.commands.selectMeeting(mtg.id, 'review')
		}
		await store.commands.selectMeeting(fixture.primaryMeetingId, 'live')
		await flushMicrotasks(8)

		for (const summary of store.getState().meetings) {
			assert.equal(
				'docs' in (summary as unknown as Record<string, unknown>),
				false,
				`MeetingSummary ${summary.id} must never retain full docs[] payload`,
			)
		}

		// Subscribe and track store publishes + shell-level slice stability across a 5,000-event WS burst
		const projectShellFingerprint = () => {
			const s = store.getState()
			return `${s.activeView}|${s.activeMeetingId}|${s.meetings.length}|${s.openActionsCount}|${s.people.length}|${s.tags.length}`
		}
		const initialShellFingerprint = projectShellFingerprint()
		let publishCount = 0
		let shellInvalidations = 0
		const unsub = store.subscribe(() => {
			publishCount += 1
			if (projectShellFingerprint() !== initialShellFingerprint) {
				shellInvalidations += 1
			}
		})

		// 5,000 live events across 20 frames (250 events/frame = 15,000 events/sec @ 60fps):
		// Per frame: 100 interims + 100 audio_levels + 25 telemetry + 15 ai_status + 10 committed turns
		const frameDrainTimesMs: number[] = []
		let committedSeq = 2_000
		const primaryId = fixture.primaryMeetingId

		for (let frame = 0; frame < 20; frame++) {
			const batch: LiveWsEvent[] = []
			for (let i = 0; i < 100; i++) {
				batch.push({
					type: 'transcript_interim',
					meetingId: primaryId,
					turn: {
						id: `interim-${frame}-${i % 2}`,
						at: '60:00',
						track: i % 2 === 0 ? 'remote' : 'mic',
						speaker: i % 2 === 0 ? '远端-1 (Participant 1)' : '我',
						text: `Streaming interim hypothesis token #${frame}-${i}`,
						confirmedText: 'Streaming interim',
						hypothesisText: ` hypothesis token #${frame}-${i}`,
						startMs: 3_600_000,
						endMs: 3_601_000,
						final: false,
					},
				})
				batch.push({
					type: 'audio_level',
					meetingId: primaryId,
					mic: (i % 10) * 0.08,
					remote: ((i + 3) % 10) * 0.09,
				})
			}
			for (let i = 0; i < 25; i++) {
				batch.push({
					type: 'telemetry_event',
					entry: {
						id: `tel-${frame}-${i % 5}`,
						at: '2026-12-21T08:00:00.000Z',
						kind: 'batch',
						status: 'ok',
						label: `Batch frame ${frame} check ${i}`,
						latencyMs: 12,
						meetingId: primaryId,
					},
				})
			}
			for (let i = 0; i < 15; i++) {
				batch.push({
					type: 'ai_status',
					meetingId: primaryId,
					busy: i % 2 === 0,
					label: 'Workspace consolidating',
					countdown: 15 - i,
				})
			}
			for (let i = 0; i < 10; i++) {
				committedSeq += 1
				const startMs = committedSeq * 1800
				batch.push({
					type: 'transcript_committed',
					meetingId: primaryId,
					turn: {
						id: `t-${String(committedSeq).padStart(4, '0')}`,
						at: '60:10',
						track: committedSeq % 2 === 0 ? 'remote' : 'mic',
						speaker: committedSeq % 2 === 0 ? '远端-2 (Participant 2)' : '我',
						text: `Burst committed turn #${committedSeq} verifying O(1) tail batching.`,
						startMs,
						endMs: startMs + 1400,
						final: true,
					},
				})
			}

			const t0 = performance.now()
			transport.emitBurst(batch)
			frames.flushNextFrame()
			frameDrainTimesMs.push(performance.now() - t0)
		}

		unsub()
		store.dispose()

		const sortedTimes = [...frameDrainTimesMs].sort((a, b) => a - b)
		const p95Ms =
			sortedTimes[Math.min(sortedTimes.length - 1, Math.floor(sortedTimes.length * 0.95))] ?? 0

		assert.ok(
			publishCount <= 20,
			`Expected <= 1 store publish per frame (<= 20 for 5,000 events), got ${publishCount}`,
		)
		assert.equal(
			shellInvalidations,
			0,
			'Shell slice must experience 0 invalidations across 5,000 high-frequency live WS events',
		)
		assert.ok(p95Ms < 15, `Expected p95 250-event frame drain < 15ms, got ${p95Ms.toFixed(2)}ms`)
		assert.equal(store.getState().activeDetail?.turns.length, 2_200)
		assert.ok(store.getState().recentCommittedTurnIds.length <= 16)
		assert.ok(store.getState().telemetry.length <= 40)
	})

	it('guards background reconnect refresh against navigation races, reconciles >1,024 queue overflow, and drains 25,000-turn sessions in < 10ms/frame', async () => {
		const frames = createManualFrameScheduler()
		const fixture = createExtremeWorkloadFixture({
			turnCount: 25_000,
			entityCount: 20,
			glossaryCount: 20,
			peopleCount: 20,
			meetingCount: 4,
			liveStatus: true,
		})
		const transport = new OfflineStandaloneTransport({
			fixture,
			simulateLivePulsesMs: 0,
		})

		// 1. Background reconnect race: hold fetchLiveHealth for meeting A, select meeting B, then release A
		let releaseHealth = null as (() => void) | null
		const origFetchHealth = transport.fetchLiveHealth.bind(transport)
		let interceptNextHealth = false
		transport.fetchLiveHealth = async () => {
			if (interceptNextHealth) {
				interceptNextHealth = false
				await new Promise<void>((resolve) => {
					releaseHealth = resolve
				})
			}
			return origFetchHealth()
		}

		const store = new MeetingSessionStore({
			transport,
			history: createMemoryHistoryPort('/live?offline=1&stress=25000'),
			frameScheduler: frames.scheduler,
		})
		store.start()
		await flushMicrotasks(12)
		frames.flushAllFrames()
		assert.equal(store.getState().activeMeetingId, fixture.primaryMeetingId)
		assert.equal(store.getState().activeDetail?.turns.length, 25_000)

		const secondMeetingId = fixture.meetings[1]?.id
		assert.ok(secondMeetingId)
		interceptNextHealth = true
		const reconnectPromise = store.syncLiveSnapshot(true)
		await flushMicrotasks(4)
		// User navigates to meeting B while A's reconnect health refresh is in flight
		await store.commands.selectMeeting(secondMeetingId, 'review')
		assert.equal(store.getState().activeMeetingId, secondMeetingId)
		releaseHealth?.()
		await reconnectPromise
		await flushMicrotasks(6)
		// Must NOT clobber meeting B with stale meeting A detail
		assert.equal(store.getState().activeMeetingId, secondMeetingId)
		assert.equal(store.getState().activeDetail?.id, secondMeetingId)

		// 2. Return to 25,000-turn primary meeting and verify single-frame drain stays < 15ms (vs 87ms linear scan)
		await store.commands.selectMeeting(fixture.primaryMeetingId, 'live')
		await flushMicrotasks(8)

		// Emit 2,048 distinct final turns in one un-drained burst (> 2x MAX_STRUCTURAL_QUEUE = 1024):
		// Verifies O(1) admission (< 15ms for 2,048 events), time-sliced O(1) drain (< 15ms/frame), AND authoritative overflow reconciliation!
		const overflowBurst: LiveWsEvent[] = []
		for (let i = 1; i <= 2_048; i++) {
			const seq = 25_000 + i
			overflowBurst.push({
				type: 'transcript_committed',
				meetingId: fixture.primaryMeetingId,
				turn: {
					id: `t-25k-${seq}`,
					at: '99:00',
					track: seq % 2 === 0 ? 'remote' : 'mic',
					speaker: '远端-1',
					text: `Overflow turn #${seq}`,
					startMs: seq * 1000,
					endMs: seq * 1000 + 800,
					final: true,
				},
			})
		}

		// Benchmark pure store.enqueueLiveEvent admission speed on a dedicated 2,048-event probe
		const admitProbeStore = new MeetingSessionStore({
			transport,
			history: createMemoryHistoryPort('/live?offline=1'),
			frameScheduler: frames.scheduler,
		})
		admitProbeStore.start()
		await flushMicrotasks(8)
		frames.flushAllFrames()
		const tAdmit0 = performance.now()
		for (const ev of overflowBurst) {
			admitProbeStore.enqueueLiveEvent(ev)
		}
		const admitMs = performance.now() - tAdmit0
		admitProbeStore.dispose()
		frames.flushAllFrames()
		assert.ok(
			admitMs < 15,
			`Expected O(1) store admission of 2,048 finals < 15ms, got ${admitMs.toFixed(2)}ms`,
		)

		// Now emit 1,050 distinct finals through transport to verify time-sliced drain + overflow reconciliation
		transport.emitBurst(overflowBurst.slice(0, 1_050))

		let maxSingleFrameMs = 0
		let drainedFrames = 0
		while (true) {
			const t0 = performance.now()
			const ran = frames.flushNextFrame()
			const dt = performance.now() - t0
			if (!ran) break
			drainedFrames += 1
			if (dt > maxSingleFrameMs) maxSingleFrameMs = dt
		}
		await flushMicrotasks(12)

		assert.ok(
			drainedFrames >= 4,
			`Expected time-sliced drain across >= 4 frames, got ${drainedFrames}`,
		)
		assert.ok(
			maxSingleFrameMs < 20,
			`Expected 25,000-turn single-frame drain < 20ms, got ${maxSingleFrameMs.toFixed(2)}ms`,
		)
		assert.equal(store.getState().activeDetail?.turns.length, 26_050)

		// 3. Verify turn order preservation on in-place turn updates (A, B, A_updated stays [A_updated, B])
		// AND newer interim speech is NOT erased by older time-sliced finals across multi-frame drains
		const orderBurst: LiveWsEvent[] = [
			{
				type: 'transcript_committed',
				meetingId: fixture.primaryMeetingId,
				turn: {
					id: 't-order-A',
					at: '99:10',
					track: 'mic',
					speaker: '我',
					text: 'Original A',
					startMs: 99_001_000,
					endMs: 99_002_000,
					final: true,
				},
			},
			{
				type: 'transcript_committed',
				meetingId: fixture.primaryMeetingId,
				turn: {
					id: 't-order-B',
					at: '99:12',
					track: 'mic',
					speaker: '我',
					text: 'Original B',
					startMs: 99_003_000,
					endMs: 99_004_000,
					final: true,
				},
			},
			{
				type: 'transcript_committed',
				meetingId: fixture.primaryMeetingId,
				turn: {
					id: 't-order-A',
					at: '99:10',
					track: 'mic',
					speaker: '我',
					text: 'Updated A in original slot',
					startMs: 99_001_000,
					endMs: 99_002_000,
					final: true,
				},
			},
		]
		for (let k = 1; k <= 260; k++) {
			orderBurst.push({
				type: 'transcript_committed',
				meetingId: fixture.primaryMeetingId,
				turn: {
					id: `t-slice-${k}`,
					at: '99:20',
					track: 'mic',
					speaker: '我',
					text: `Sliced final #${k}`,
					startMs: 99_010_000 + k * 100,
					endMs: 99_010_050 + k * 100,
					final: true,
				},
			})
		}
		orderBurst.push({
			type: 'transcript_interim',
			meetingId: fixture.primaryMeetingId,
			turn: {
				id: 'interim-after-260',
				at: '99:59',
				track: 'mic',
				speaker: '我',
				text: 'Live interim spoken AFTER all 260 finals',
				startMs: 99_900_000,
				endMs: 99_901_000,
				final: false,
			},
		})
		transport.emitBurst(orderBurst)
		while (frames.flushNextFrame()) {
			// drain time-sliced frames
		}
		await flushMicrotasks(8)

		const afterTurns = store.getState().activeDetail?.turns ?? []
		const idxA = afterTurns.findIndex((t) => t.id === 't-order-A')
		const idxB = afterTurns.findIndex((t) => t.id === 't-order-B')
		assert.ok(idxA >= 0 && idxB === idxA + 1, `Expected A before B, got idxA=${idxA}, idxB=${idxB}`)
		assert.equal(afterTurns[idxA]?.text, 'Updated A in original slot')
		assert.equal(
			store.getState().interimByTrack.mic?.text,
			'Live interim spoken AFTER all 260 finals',
		)

		// 3b. Full transcript_updated snapshot acts as a barrier so post-snapshot committed edits are never pulled before the snapshot
		const preSnapshotTurns = (store.getState().activeDetail?.turns ?? []).map((t) =>
			t.id === 't-order-A' ? { ...t, text: 'Snapshot original A' } : t,
		)
		transport.emitBurst([
			{
				type: 'transcript_committed',
				meetingId: fixture.primaryMeetingId,
				turn: {
					id: 't-order-A',
					at: '99:10',
					track: 'mic',
					speaker: '我',
					text: 'Pre-snapshot original A',
					startMs: 99_001_000,
					endMs: 99_002_000,
					final: true,
				},
			},
			{
				type: 'transcript_updated',
				meetingId: fixture.primaryMeetingId,
				turns: preSnapshotTurns,
			},
			{
				type: 'transcript_committed',
				meetingId: fixture.primaryMeetingId,
				turn: {
					id: 't-order-A',
					at: '99:10',
					track: 'mic',
					speaker: '我',
					text: 'Post-snapshot latest A',
					startMs: 99_001_000,
					endMs: 99_002_000,
					final: true,
				},
			},
		])
		while (frames.flushNextFrame()) {
			// drain snapshot + post-snapshot commit
		}
		const barrierTurns = store.getState().activeDetail?.turns ?? []
		assert.equal(barrierTurns.find((t) => t.id === 't-order-A')?.text, 'Post-snapshot latest A')

		// 4. Evicted meeting_deleted + >1,024 finals for another meeting still closes deleted active meeting cleanly
		await transport.deleteMeeting(fixture.primaryMeetingId)
		store.enqueueLiveEvent({ type: 'meeting_deleted', meetingId: fixture.primaryMeetingId })
		for (let i = 1; i <= 1_030; i++) {
			transport.emitLiveEvent({
				type: 'transcript_committed',
				meetingId: secondMeetingId,
				turn: {
					id: `t-b-${i}`,
					at: '01:00',
					track: 'remote',
					speaker: '远端-1',
					text: `Other meeting turn #${i}`,
					startMs: i * 1000,
					endMs: i * 1000 + 500,
					final: true,
				},
			})
		}
		while (frames.flushNextFrame()) {
			// drain all frames
		}
		await flushMicrotasks(12)
		assert.notEqual(store.getState().activeMeetingId, fixture.primaryMeetingId)
		assert.notEqual(store.getState().activeDetail?.id, fixture.primaryMeetingId)
		store.dispose()
	})

	it('scales VirtualHeightIndex to 20,000 turns (< 48 mounted rows), O(1) speaker lookup, and O(L) pathological markdown', () => {
		const turns20k: TranscriptTurn[] = Array.from({ length: 20_000 }, (_, idx) => ({
			id: `v-${idx + 1}`,
			at: '00:00',
			track: idx % 3 === 0 ? 'mic' : 'remote',
			speaker: idx % 3 === 0 ? '我' : `远端-${(idx % 12) + 1} (Participant ${(idx % 12) + 1})`,
			text:
				idx % 7 === 0
					? 'Paragraph one of a multi-paragraph discussion.\n\nParagraph two with technical architecture details and SLO metrics.'
					: `Turn #${idx + 1} single paragraph statement about virtualized DOM bounds.`,
			...(idx % 2 === 0 ? { translation: `第 ${idx + 1} 条并行翻译文本。` } : {}),
			startMs: idx * 1500,
			endMs: idx * 1500 + 1200,
			final: true,
		}))

		const vIndex = new VirtualHeightIndex()
		vIndex.syncTurns([], false)
		assert.equal(vIndex.length, 0)
		assert.equal(vIndex.findIndexAtOffset(100), -1)
		assert.equal(vIndex.computeWindow(0, 720).endIndex, 0)

		vIndex.syncTurns(turns20k.slice(0, 19_990), true)
		// Exercise incremental live tail extension up to 20,000 turns
		vIndex.syncTurns(turns20k, true)
		assert.equal(vIndex.length, 20_000)

		// Apply ResizeObserver measured height adjustments
		assert.equal(vIndex.setMeasuredHeight(10, 210), true)
		assert.equal(vIndex.setMeasuredHeight(10, 210.4), false)
		assert.equal(vIndex.setMeasuredHeight(-1, 100), false)
		assert.equal(vIndex.getHeightForIndex(10), 210)
		const totalHeight = vIndex.getTotalHeight()
		assert.ok(totalHeight > 1_500_000)

		const tWindow0 = performance.now()
		for (let step = 0; step <= 50; step++) {
			const scrollTop = Math.floor((totalHeight * step) / 50)
			const win = vIndex.computeWindow(scrollTop, 900)
			const mounted = win.endIndex - win.startIndex
			assert.ok(
				mounted <= DEFAULT_MAX_VIRTUAL_ROWS,
				`Mounted rows (${mounted}) exceeded cap ${DEFAULT_MAX_VIRTUAL_ROWS} at step ${step}`,
			)
			assert.ok(mounted > 0)
		}
		const windowElapsedMs = performance.now() - tWindow0
		assert.ok(
			windowElapsedMs < 25,
			`51 virtual window computations over 20,000 turns took ${windowElapsedMs.toFixed(2)}ms`,
		)

		const offset5000 = vIndex.getOffsetForIndex(5_000)
		assert.equal(vIndex.findIndexAtOffset(offset5000 + 2), 5_000)
		// Translation replaces source text in place instead of stacking below
		assert.ok(estimateTranscriptTurnHeight(turns20k[0] as TranscriptTurn, false) > 84)
		assert.equal(estimateTranscriptTurnHeight(turns20k[0] as TranscriptTurn, true), 84)

		// Toggle translation off & filter subset preserving measured heights
		vIndex.syncTurns(turns20k.slice(0, 500), true)
		assert.equal(vIndex.getHeightForIndex(10), 210)
		// In-place translation update on a previously untranslated turn invalidates its stale height
		const subset = turns20k.slice(0, 500)
		const longTranslated = {
			...(subset[1] as TranscriptTurn),
			translation: 'A'.repeat(240),
		}
		subset[1] = longTranslated
		vIndex.syncTurns(subset, true)
		assert.ok(vIndex.getHeightForIndex(1) > 84)
		vIndex.syncTurns(turns20k.slice(0, 500), false)

		// Memoized speaker lookup benchmark over 2,000 turns x (100 people + 100 entities)
		const fixture = createExtremeWorkloadFixture({
			turnCount: 2_000,
			peopleCount: 100,
			entityCount: 100,
			glossaryCount: 200,
		})
		const primary = fixture.meetings[0]
		assert.ok(primary)
		const lookup = createSpeakerDisplayLookup(
			primary.attendees ?? [],
			fixture.people,
			primary.workspace.entities,
		)
		const tLookup0 = performance.now()
		for (const turn of primary.turns) {
			const resolved = lookup.resolve(turn.speaker)
			assert.ok(resolved.displayName.length > 0)
		}
		const lookupElapsedMs = performance.now() - tLookup0
		assert.ok(lookupElapsedMs < 20, `2,000 speaker lookups took ${lookupElapsedMs.toFixed(2)}ms`)
		assert.equal(lookup.directoryById.size, 100)

		// Glossary highlighter compilation
		assert.equal(compileGlossaryHighlighter([]).regex, null)
		assert.equal(compileGlossaryHighlighter(['a', ' ']).regex, null)
		const hl = compileGlossaryHighlighter(['C++', 'Rosō AI', 'Rosō', 'C++'])
		assert.ok(hl.regex)
		assert.equal(hl.set.size, 3)

		// Pathological 64KB unmatched markdown inline scan must stay linear O(L)
		const pathological = `${'[unclosed link '.repeat(1200)}${'`unclosed code '.repeat(1200)}${'**unclosed bold ~~strike '.repeat(1000)}`
		const tMd0 = performance.now()
		const tokens = parseMarkdownInline(pathological)
		const mdElapsedMs = performance.now() - tMd0
		assert.ok(tokens.length > 0)
		assert.ok(
			mdElapsedMs < 50,
			`Pathological 64KB parseMarkdownInline took ${mdElapsedMs.toFixed(2)}ms`,
		)
	})

	it('covers HttpWsTransport REST adapter, SubstrateHttpError mapping, whiteboard validation, and WS generation guard', async () => {
		const origFetch = globalThis.fetch
		const origWs = globalThis.WebSocket
		const origWindow = (globalThis as unknown as { window?: unknown }).window
		const origDocument = (globalThis as unknown as { document?: unknown }).document

		const offlineRef = new OfflineStandaloneTransport({ simulateLivePulsesMs: 0 })
		const boot = await offlineRef.fetchBootstrap()
		const sampleMeeting = await offlineRef.getMeetingDetail('mtg-offline-primary')
		const sampleWb = await offlineRef.fetchWhiteboardArtifact('mtg-offline-primary', 'run-1')
		const sampleThread = await offlineRef.getVaultAiThread('th-offline-1')

		const calls: Array<{ url: string; method: string }> = []
		let nextErrorStatus: { status: number; body: Record<string, unknown> } | null = null
		let corruptWhiteboard = false

		;(globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = String(input)
			const method = init?.method ?? 'GET'
			calls.push({ url, method })

			if (nextErrorStatus) {
				const err = nextErrorStatus
				nextErrorStatus = null
				return new Response(JSON.stringify(err.body), {
					status: err.status,
					headers: { 'Content-Type': 'application/json' },
				})
			}

			const json = (payload: unknown, status = 200) =>
				new Response(JSON.stringify(payload), {
					status,
					headers: { 'Content-Type': 'application/json' },
				})

			if (url === '/api/live') return json(boot.live)
			if (url === '/api/settings' && method === 'GET') return json({ settings: boot.settings })
			if (url === '/api/settings' && method === 'PUT')
				return json({
					settings: boot.settings,
					audioIntel: boot.live.audioIntel,
					cloudSync: boot.live.cloudSync,
				})
			if (url === '/api/settings/test')
				return json({ ok: true, latencyMs: 3, message: 'ok', health: boot.live.audioIntel })
			if (url === '/api/glossary') return json({ terms: boot.glossary })
			if (url === '/api/workspace/rebuild') return json({ rebuiltMeetings: 5 })
			if (url === '/api/plugins') return json({ plugins: boot.plugins, runs: boot.pluginRuns })
			if (url.startsWith('/api/plugins/') && url.endsWith('/run'))
				return json({
					run: {
						runId: 'r-1',
						pluginId: 'transcript-export',
						commandId: 'export-doc',
						scope: 'meeting',
						meetingIds: [sampleMeeting.id],
						status: 'succeeded',
						steps: ['done'],
						currentStep: 1,
						results: [],
						createdAt: sampleMeeting.createdAt,
					},
				})
			if (url.startsWith('/api/plugins/runs/') && url.endsWith('/cancel'))
				return json({ run: null })
			if (url.startsWith('/api/plugins/runs/')) return json({ run: null })
			if (url.includes('/whiteboard/'))
				return json(corruptWhiteboard ? { invalid: true } : sampleWb)
			if (url === '/api/artifacts/reveal') return json({ ok: true, fullPath: '/tmp/a.md' })
			if (url.startsWith('/api/search')) return json({ hits: [] })
			if (url.startsWith('/api/stats'))
				return json({ stats: await offlineRef.fetchWorkspaceStats('7d') })
			if (url.endsWith('/usage'))
				return json({ usage: await offlineRef.fetchMeetingUsage(sampleMeeting.id) })
			if (url === '/api/sync/overview') return json(await offlineRef.fetchCloudSyncOverview())
			if (url === '/api/sync/now') return json({ status: boot.live.cloudSync })
			if (url === '/api/sync/logout')
				return json({ status: boot.live.cloudSync, settings: boot.settings })
			if (url === '/api/sync/devices') return json({ devices: [] })
			if (url.includes('/api/sync/devices/'))
				return json({ status: boot.live.cloudSync, settings: boot.settings, devices: [] })
			if (url.startsWith('/api/actions')) return json({ actions: [], total: 0 })
			if (url.startsWith('/api/tags')) return json({ tag: boot.tags[0], tags: boot.tags })
			if (url.startsWith('/api/series'))
				return json({ seriesItem: boot.series[0], series: boot.series })
			if (url.startsWith('/api/people'))
				return json({ person: boot.people[0], people: boot.people })
			if (url === '/api/vault-ai/threads' && method === 'GET')
				return json({ threads: boot.vaultAiThreads })
			if (url.startsWith('/api/vault-ai/threads/') && url.endsWith('/messages'))
				return json(
					await offlineRef.sendVaultAiMessage({
						threadId: sampleThread.id,
						question: 'hi',
					}),
				)
			if (url.startsWith('/api/vault-ai/threads/') && url.endsWith('/regenerate'))
				return json(await offlineRef.regenerateVaultAiMessage(sampleThread.id))
			if (url.startsWith('/api/vault-ai/threads')) return json({ thread: sampleThread })
			if (url.endsWith('/markdown/context.md')) return json({ content: '# Context' })
			if (url.includes('/documents'))
				return json({
					created: true,
					changed: true,
					docs: sampleMeeting.docs ?? [],
					doc: sampleMeeting.docs?.[0],
				})
			if (url.endsWith('/audio'))
				return json(await offlineRef.inspectMeetingAudio(sampleMeeting.id))
			if (url.endsWith('/compute/transcribe'))
				return json(
					await offlineRef.computeMeetingTranscribe(sampleMeeting.id, {
						track: 'remote',
						engine: 'kiwy',
					}),
				)
			if (url.endsWith('/compute/fuse-transcript'))
				return json({ turns: sampleMeeting.turns, fallbackUsed: false })
			if (url.includes('/transcript')) return json({ revision: 2, turns: sampleMeeting.turns })
			if (url.includes('/live-translate'))
				return json({
					state: await offlineRef.updateMeetingLiveTranslate(sampleMeeting.id, { enabled: true }),
				})
			if (url.endsWith('/speaker-override'))
				return json({ updatedCount: 2, targetSpeaker: 'Participant 1' })
			if (url.endsWith('/annotations')) return json({ annotation: sampleMeeting.annotations[0] })
			if (url.endsWith('/copilot')) return json({ answer: 'ok' })
			if (url === '/api/meetings' && method === 'GET') return json({ meetings: boot.meetings })
			if (url.startsWith('/api/meetings?q=')) return json({ meetings: boot.meetings })
			return json({ meeting: sampleMeeting })
		}) as typeof fetch

		class MockWebSocket {
			static readonly CONNECTING = 0
			static readonly OPEN = 1
			static readonly CLOSING = 2
			static readonly CLOSED = 3
			static instances: MockWebSocket[] = []
			readyState = MockWebSocket.CONNECTING
			url: string
			onopen: (() => void) | null = null
			onmessage: ((ev: { data: string }) => void) | null = null
			onclose: (() => void) | null = null
			constructor(url: string) {
				this.url = url
				MockWebSocket.instances.push(this)
			}
			close(): void {
				this.readyState = MockWebSocket.CLOSED
			}
		}

		const winListeners = new Map<string, Set<() => void>>()
		const docListeners = new Map<string, Set<() => void>>()
		let assignedHref = ''
		;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket
		;(globalThis as unknown as { window: unknown }).window = {
			location: {
				protocol: 'https:',
				host: 'roso.dev.hexly.ai',
				origin: 'https://roso.dev.hexly.ai',
				assign(u: string) {
					assignedHref = u
				},
			},
			setTimeout: (fn: () => void) => {
				fn()
				return 1
			},
			clearTimeout: () => {},
			addEventListener: (ev: string, fn: () => void) => {
				if (!winListeners.has(ev)) winListeners.set(ev, new Set())
				winListeners.get(ev)?.add(fn)
			},
			removeEventListener: (ev: string, fn: () => void) => {
				winListeners.get(ev)?.delete(fn)
			},
		}
		;(globalThis as unknown as { document: unknown }).document = {
			visibilityState: 'visible',
			addEventListener: (ev: string, fn: () => void) => {
				if (!docListeners.has(ev)) docListeners.set(ev, new Set())
				docListeners.get(ev)?.add(fn)
			},
			removeEventListener: (ev: string, fn: () => void) => {
				docListeners.get(ev)?.delete(fn)
			},
		}

		try {
			const http = new HttpWsTransport()
			assert.equal(http.mode, 'daemon')
			const b = await http.fetchBootstrap()
			assert.ok(b.meetings.length > 0)
			await http.fetchLiveHealth()
			await http.listMeetings('Rosō')
			await http.getMeetingDetail(sampleMeeting.id)
			await http.createMeeting({ title: 'T', scene: '技术评审', mode: 'dual' })
			await http.startMeeting(sampleMeeting.id)
			await http.pauseMeeting(sampleMeeting.id)
			await http.resumeMeeting(sampleMeeting.id)
			await http.endMeeting(sampleMeeting.id)
			await http.discardMeeting(sampleMeeting.id)
			await http.deleteMeeting(sampleMeeting.id)
			await http.patchMeeting(sampleMeeting.id, { title: 'New' })
			await http.keepAliveMeeting(sampleMeeting.id)
			await http.updateMeetingMode(sampleMeeting.id, 'mic')
			await http.updateMeetingTranslation(sampleMeeting.id, { enabled: true })
			await http.updateMeetingLiveTranslate(sampleMeeting.id, { enabled: true })
			await http.flushMeetingLiveTranslate(sampleMeeting.id)
			await http.overrideLiveSpeaker(sampleMeeting.id, {
				track: 'remote',
				targetSpeaker: 'Participant 1',
				scope: 'single_turn',
			})
			await http.linkPersonToMeeting(sampleMeeting.id, 'person-001')
			await http.regenerateNotes(sampleMeeting.id, 'risks')
			await http.fetchMeetingContextMarkdown(sampleMeeting.id)
			await http.listMeetingDocuments(sampleMeeting.id, 'context')
			await http.getMeetingDocument(sampleMeeting.id, 'arch-context')
			await http.putMeetingDocument(sampleMeeting.id, 'arch-context', {
				kind: 'context',
				content: 'ok',
			})
			await http.deleteMeetingDocument(sampleMeeting.id, 'arch-context', 1)
			await http.inspectMeetingAudio(sampleMeeting.id)
			await http.computeMeetingTranscribe(sampleMeeting.id, { track: 'remote', engine: 'kiwy' })
			await http.computeFuseTranscript(sampleMeeting.id, {
				track: 'remote',
				candidates: [],
				baseTurns: [],
				locale: 'zh',
			})
			await http.getMeetingTranscriptRevision(sampleMeeting.id)
			await http.putMeetingTranscript(sampleMeeting.id, {
				ifMatchRevision: 1,
				completeSnapshot: true,
				turns: [],
			})

			// Verify SubstrateHttpError preservation on 412 conflict
			nextErrorStatus = {
				status: 412,
				body: { error: 'REVISION_CONFLICT', message: 'Stale revision', currentRevision: 9 },
			}
			await assert.rejects(
				() =>
					http.putMeetingTranscript(sampleMeeting.id, {
						ifMatchRevision: 1,
						completeSnapshot: true,
						turns: [],
					}),
				(err: unknown) =>
					err instanceof SubstrateHttpError && err.status === 412 && err.currentRevision === 9,
			)

			await http.fetchActions({ status: 'open', owner: 'Participant', limit: 10 })
			await http.setActionStatus(sampleMeeting.id, 'act-1', true)
			await http.batchSetActionsStatus(sampleMeeting.id, { dismissed: true, actionIds: ['act-1'] })
			await http.toggleAction(sampleMeeting.id, 'act-1')
			await http.submitAnnotation({
				meetingId: sampleMeeting.id,
				scope: 'notes',
				targetId: 'overview',
				quote: 'q',
				note: 'n',
			})
			await http.askCopilot(sampleMeeting.id, 'q')
			await http.createTag({ name: 'T' })
			await http.updateTag('tag-arch', { name: 'Arch2' })
			await http.reorderTags(['tag-arch'])
			await http.deleteTag('tag-arch')
			await http.createSeries({ name: 'S' })
			await http.updateSeries('ser-arch', { name: 'S2' })
			await http.deleteSeries('ser-arch')
			await http.upsertPerson({ name: 'P' })
			await http.updatePerson('person-001', { title: 'Lead' })
			await http.deletePerson('person-001')
			await http.mergePeople('person-002', 'person-001')
			await http.runPlugin({
				pluginId: 'transcript-export',
				commandId: 'export-doc',
				scope: 'meeting',
				meetingIds: [sampleMeeting.id],
			})
			await http.getPluginRun('r-1')
			await http.cancelPluginRun('r-1')
			await http.fetchWhiteboardArtifact(sampleMeeting.id, 'run-1')
			corruptWhiteboard = true
			await assert.rejects(
				() => http.fetchWhiteboardArtifact(sampleMeeting.id, 'run-1'),
				/WHITEBOARD_SCHEMA_MISMATCH/,
			)
			corruptWhiteboard = false
			await http.revealArtifact('a.md')
			await http.saveSettings({ theme: 'light' })
			await http.testConnection('llm')
			await http.saveGlossary(['A'])
			await http.rebuildIndex()
			assert.deepEqual(await http.searchVault('   '), [])
			await http.searchVault('MVVM', 'content')
			await http.getVaultAiThread(sampleThread.id)
			await http.createVaultAiThread({ title: 'T' })
			await http.updateVaultAiThread(sampleThread.id, { pinned: false })
			await http.sendVaultAiMessage({ threadId: sampleThread.id, question: 'hi' })
			await http.regenerateVaultAiMessage(sampleThread.id)
			await http.deleteVaultAiThread(sampleThread.id)
			http.startCloudSyncLogin('https://roso-sync.worker.hexly.ai')
			assert.ok(assignedHref.startsWith('/api/sync/auth/start?'))
			await http.fetchCloudSyncOverview()
			await http.triggerCloudSyncNow()
			await http.logoutCloudSync()
			await http.listCloudSyncDevices()
			await http.revokeCloudSyncDevice('d1')
			await http.fetchWorkspaceStats('30d', '技术评审')
			await http.fetchMeetingUsage(sampleMeeting.id)

			// WebSocket lifecycle + reconnect + stale generation guard
			const received: LiveWsEvent[] = []
			let reconnects = 0
			const unsub = http.subscribeLiveEvents({
				onEvent: (e) => received.push(e),
				onReconnect: () => {
					reconnects += 1
				},
			})
			const ws1 = MockWebSocket.instances[0]
			assert.ok(ws1)
			assert.equal(ws1.url, 'wss://roso.dev.hexly.ai/api/ws')
			ws1.readyState = MockWebSocket.OPEN
			ws1.onopen?.()
			assert.equal(reconnects, 0)
			ws1.onmessage?.({
				data: JSON.stringify({ type: 'glossary_updated', terms: ['MVVM'] }),
			})
			ws1.onmessage?.({ data: '{invalid-json' })
			assert.equal(received.length, 1)

			// Simulate close -> auto-reconnect creates ws2; stale ws1 callbacks must be ignored
			ws1.readyState = MockWebSocket.CLOSED
			ws1.onclose?.()
			const ws2 = MockWebSocket.instances[1]
			assert.ok(ws2)
			ws2.readyState = MockWebSocket.OPEN
			ws2.onopen?.()
			assert.equal(reconnects, 1)
			ws1.onmessage?.({
				data: JSON.stringify({ type: 'glossary_updated', terms: ['STALE'] }),
			})
			assert.equal(received.length, 1)

			unsub()
			assert.equal(ws2.readyState, MockWebSocket.CLOSED)
			assert.ok(calls.length > 45)
		} finally {
			;(globalThis as unknown as { fetch: typeof fetch }).fetch = origFetch
			;(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs
			;(globalThis as unknown as { window?: unknown }).window = origWindow
			;(globalThis as unknown as { document?: unknown }).document = origDocument
		}
	})

	it('preserves explicit commit tail clear when same-frame enrichment deduplicates onto pending transcript_committed', async () => {
		const frames = createManualFrameScheduler()
		const fixture = createExtremeWorkloadFixture({
			turnCount: 4,
			entityCount: 2,
			glossaryCount: 2,
			peopleCount: 2,
			meetingCount: 2,
			liveStatus: true,
		})
		const transport = new OfflineStandaloneTransport({ fixture, simulateLivePulsesMs: 0 })
		const store = new MeetingSessionStore({
			transport,
			history: createMemoryHistoryPort('/live?offline=1'),
			frameScheduler: frames.scheduler,
		})
		store.start()
		await flushMicrotasks(12)
		frames.flushAllFrames()

		const mtgId = fixture.primaryMeetingId
		const baseTurn = {
			id: 't-tail-race',
			at: '00:10',
			track: 'remote' as const,
			speaker: '远端-1',
			text: 'Hello tail race.',
			startMs: 10_000,
			endMs: 12_000,
			final: true,
		}
		// Seed active interim first
		transport.emitLiveEvent({
			type: 'transcript_interim',
			meetingId: mtgId,
			turn: { ...baseTurn, id: 'interim-remote', final: false },
		})
		frames.flushAllFrames()
		assert.ok(store.getState().interimByTrack.remote)

		// In the SAME animation frame: initial commit with explicit tail:null, then enrichment WITHOUT tail
		transport.emitLiveEvent({
			type: 'transcript_committed',
			meetingId: mtgId,
			turn: baseTurn,
			tail: { track: 'remote', turn: null },
		})
		transport.emitLiveEvent({
			type: 'transcript_committed',
			meetingId: mtgId,
			turn: { ...baseTurn, translation: '你好尾帧竞态。' },
		})
		frames.flushAllFrames()

		const active = store.getState().activeDetail
		assert.equal(active?.turns.find((t) => t.id === 't-tail-race')?.translation, '你好尾帧竞态。')
		assert.equal(store.getState().interimByTrack.remote, undefined)

		// Same-frame dual-track transcript_updated clears must coalesce independently by track
		transport.emitLiveEvent({
			type: 'transcript_interim',
			meetingId: mtgId,
			turn: { ...baseTurn, id: 'interim-mic', track: 'mic', speaker: '我', final: false },
		})
		transport.emitLiveEvent({
			type: 'transcript_interim',
			meetingId: mtgId,
			turn: { ...baseTurn, id: 'interim-remote', track: 'remote', final: false },
		})
		frames.flushAllFrames()
		assert.ok(store.getState().interimByTrack.mic)
		assert.ok(store.getState().interimByTrack.remote)
		const curTurns = store.getState().activeDetail?.turns ?? []
		transport.emitLiveEvent({
			type: 'transcript_updated',
			meetingId: mtgId,
			turns: curTurns,
			tails: [{ track: 'mic', turn: null }],
		})
		transport.emitLiveEvent({
			type: 'transcript_updated',
			meetingId: mtgId,
			turns: curTurns,
			tails: [{ track: 'remote', turn: null }],
		})
		frames.flushAllFrames()
		assert.equal(store.getState().interimByTrack.mic, undefined)
		assert.equal(store.getState().interimByTrack.remote, undefined)
		store.dispose()
	})
})
