import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { WebSocketServer } from 'ws'
import { OpenPlatformConflictError, OpenPlatformNotFoundError } from '../shared/contextSections.ts'
import type { LiveWsEvent, TranscriptTurn, WorkspaceDocument } from '../shared/types.ts'
import type { DiarizationEvent } from './audioIntel.ts'
import type { LiveTranslateStreamCallbacks, LiveTranslateStreamSession } from './liveTranslate.ts'
import {
	applyWorkspaceToolCall,
	buildWorkspaceOutline,
	compactTurnsForPrompt,
	createDefaultRosoProgress,
	extractJsonObject,
	formatMsClock,
	formatSpeakerWithEntities,
	hasFarewellSignal,
	isCrossTrackEcho,
	MeetingOrchestrator,
	normalizeRosoProgress,
	parseClockToMs,
	propagateEntityInNotes,
	propagateEntityInWorkspace,
	replaceTermsInText,
	resolveTargetSpeakerDisplay,
	selectDeltaTurnsForPrompt,
	shouldConsolidateRoso,
	shouldTranslateText,
	WORKSPACE_SYSTEM_PROMPT,
} from './orchestrator.ts'
import {
	type LlmProvider,
	type LlmToolCall,
	MockLlmProvider,
	MockSttProvider,
	type SttProvider,
	type SttTranscriptEvent,
} from './providers.ts'
import { tokenizeLosslessPieces } from './timeline.ts'
import { normalizeIncomingBundleToV3, WorkspaceVault } from './vault.ts'
import { IncrementalWavWriter } from './wavWriter.ts'

function createTone(samples = 1600): Int16Array {
	const arr = new Int16Array(samples)
	for (let i = 0; i < samples; i++) {
		arr[i] = Math.round(Math.sin(i * 0.2) * 8000)
	}
	return arr
}

describe('MeetingOrchestrator', () => {
	it('compacts transcripts exceeding 120 turns while keeping recent turns verbatim', () => {
		assert.equal(formatMsClock(65_400), '01:05')
		assert.equal(compactTurnsForPrompt([]), '(no committed turns yet)')

		const turns: TranscriptTurn[] = Array.from({ length: 135 }, (_, idx) => ({
			id: `t-${idx + 1}`,
			at: formatMsClock(idx * 2000),
			track: idx % 2 === 0 ? 'mic' : 'remote',
			speaker: idx % 2 === 0 ? '我' : '远端-1',
			text: `Utterance number ${idx + 1} discussing SQLite vault design`,
			startMs: idx * 2000,
			endMs: idx * 2000 + 1500,
			final: true,
		}))

		const compacted = compactTurnsForPrompt(turns, 50)
		assert.match(compacted, /\[compacted 00:00/)
		assert.match(compacted, /--- recent verbatim turns ---/)
		assert.match(compacted, /t-135/)
		assert.doesNotMatch(compacted, /\[t-1 \|/)
	})

	it('manages full meeting lifecycle, dual-track WAV recording, translation, calibration and post-notes', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-test-'))
		try {
			const vault = new WorkspaceVault(dir)
			const events: LiveWsEvent[] = []
			const stt = new MockSttProvider()
			const llm = new MockLlmProvider()
			const systemPromptsSeen: string[] = []

			const wrappedLlm: LlmProvider = {
				id: 'spy-llm',
				generateText: (opts) => llm.generateText(opts),
				generateWithTools: (opts) => {
					systemPromptsSeen.push(opts.systemPrompt)
					return llm.generateWithTools(opts)
				},
			}

			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => stt,
				getLlmProvider: () => wrappedLlm,
				onEvent: (ev) => events.push(ev),
				firstTickDelayMs: 30,
				periodicIntervalMs: 120,
			})

			const tagArch = vault.createTag({ name: '架构评审', color: 'blue' })
			const tagMisc = vault.createTag({ name: '生活杂项', color: 'amber' })
			const series = vault.createSeries('架构双周会')

			const created = vault.createMeeting({
				scene: '技术评审',
				mode: 'dual',
				agenda: '验证 app.sqlite 与 MAI 双擎',
				seriesId: series.id,
			})
			assert.match(created.title, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 会议$/)
			assert.equal(created.seriesId, series.id)

			await orch.startMeeting(created.id)
			assert.equal(orch.isRecording(created.id), true)

			const frame = createTone(1600)
			for (let i = 0; i < 6; i++) {
				orch.ingestPcmFrame(created.id, 'mic', frame)
				orch.ingestPcmFrame(created.id, 'remote', frame)
			}

			// Wait for cold-start workspace tick -> Roso auto-updates live title, description, and matching tag
			await new Promise((r) => setTimeout(r, 90))
			const afterFirstTick = vault.getMeeting(created.id)
			assert.equal(afterFirstTick?.title, 'SQLite 双库与 MAI 双擎评审')
			assert.equal(afterFirstTick?.description, '确定 SQLite 双库配置与无密钥双擎转录方案。')
			assert.ok(afterFirstTick?.tagIds.includes(tagArch.id))
			assert.throws(() => orch.renameMeeting(created.id, '提前改名'), /after completion/)

			orch.setTranslation(created.id, { enabled: true, targetLang: 'zh', scope: 'remote' })
			orch.setTranslation(created.id, { enabled: true, targetLang: 'en', scope: 'all' })
			orch.setTranslation(created.id, { enabled: true, targetLang: 'ja', scope: 'all' })
			await new Promise((r) => setTimeout(r, 40))

			const paused = await orch.pauseMeeting(created.id)
			assert.equal(paused.status, 'paused')
			assert.equal(orch.isRecording(created.id), false)

			const resumed = await orch.resumeMeeting(created.id)
			assert.equal(resumed.status, 'live')

			// Submit selection note correcting a transcript term
			await orch.submitAnnotation({
				meetingId: created.id,
				scope: 'transcript',
				targetId: 't-001',
				quote: 'roso.sqlite',
				note: '术语是 RosoVault.sqlite 不是 roso.sqlite',
			})
			await new Promise((r) => setTimeout(r, 80))

			// Submit selection note adding a diagram
			await orch.submitAnnotation({
				meetingId: created.id,
				scope: 'workspace',
				targetId: 'node-01',
				quote: '双轨独立录音',
				note: '补一张配置流转时序图',
			})
			await new Promise((r) => setTimeout(r, 80))

			// Submit entity rename + speaker link annotation and verify propagation
			await orch.submitAnnotation({
				meetingId: created.id,
				scope: 'workspace',
				targetId: 'ent-02',
				quote: '远端-1 (远端-1)',
				note: '改名为刘伟，关联为远端-1，负责 OMTS',
			})
			await new Promise((r) => setTimeout(r, 80))

			// Verify KV-cache invariance: identical system prompt across periodic tick & selection notes
			assert.ok(systemPromptsSeen.length >= 2)
			for (const sp of systemPromptsSeen) {
				assert.equal(sp, WORKSPACE_SYSTEM_PROMPT)
			}

			const answer = await orch.askCopilot(created.id, '当前达成了什么结论？')
			assert.match(answer, /app\.sqlite/)

			const completed = await orch.endMeeting(created.id)
			assert.equal(completed.status, 'completed')
			assert.equal(completed.title, 'Rosō 双库存储与双擎转录评审定稿')
			assert.ok(completed.tagIds.includes(tagArch.id))
			assert.equal(completed.tagIds.includes(tagMisc.id), false)
			const metaAfter = orch.updateMeetingMeta(created.id, { tagIds: [tagArch.id, tagMisc.id] })
			assert.deepEqual(metaAfter.tagIds, [tagArch.id, tagMisc.id])
			assert.throws(() => orch.updateMeetingMeta('missing', { seriesId: null }), /not found/)
			assert.throws(() => orch.renameMeeting(created.id, '   '), /cannot be empty/)
			const renamed = orch.renameMeeting(created.id, '哥手动确认的最终标题')
			assert.equal(renamed.title, '哥手动确认的最终标题')
			await assert.rejects(() => orch.discardMeeting(created.id), /sealed/)

			// Verify discarding a live recording deletes meeting & files cleanly
			const toDiscard = vault.createMeeting({ scene: '1v1', mode: 'mic' })
			await orch.startMeeting(toDiscard.id)
			orch.ingestPcmFrame(toDiscard.id, 'mic', frame)
			await orch.discardMeeting(toDiscard.id)
			assert.equal(vault.getMeeting(toDiscard.id), null)
			assert.ok(events.some((e) => e.type === 'meeting_deleted' && e.meetingId === toDiscard.id))
			await assert.rejects(() => orch.discardMeeting('missing'), /not found/)
			await assert.rejects(() => orch.deleteMeeting('missing'), /not found/)

			// Verify deleteMeeting deletes both live and completed meetings cleanly
			const liveToDelete = vault.createMeeting({ scene: '1v1', mode: 'mic' })
			await orch.startMeeting(liveToDelete.id)
			await orch.deleteMeeting(liveToDelete.id)
			assert.equal(vault.getMeeting(liveToDelete.id), null)

			const completedToDelete = vault.createMeeting({ scene: '周会', mode: 'mic' })
			await orch.startMeeting(completedToDelete.id)
			await orch.endMeeting(completedToDelete.id)
			await orch.deleteMeeting(completedToDelete.id)
			assert.equal(vault.getMeeting(completedToDelete.id), null)
			assert.ok(
				events.some((e) => e.type === 'meeting_deleted' && e.meetingId === completedToDelete.id),
			)
			assert.throws(() => orch.renameMeeting('missing', 'X'), /not found/)
			assert.equal(completed.hasAudio.mic, true)
			assert.equal(completed.hasAudio.remote, true)
			assert.ok(completed.notes.overview.length > 0)
			assert.ok(completed.annotations.every((a) => a.status === 'applied'))
			assert.ok(vault.getGlossary().includes('RosoVault.sqlite'))
			assert.ok(vault.getGlossary().includes('刘伟'))
			assert.ok(
				completed.workspace.entities.some(
					(e) => e.name === '刘伟' && e.speakerLabel === '远端-1' && e.relation?.includes('OMTS'),
				),
			)
			assert.ok(completed.turns.some((t) => t.speaker === '远端-1 (刘伟)'))

			const firstAction = completed.notes.actions[0]
			if (firstAction) {
				const toggled = await orch.toggleActionItem(created.id, firstAction.id)
				assert.equal(toggled.notes.actions[0]?.done, true)
			}

			const micBeforeBytes = statSync(vault.audioPath(completed.dirName, 'mic')).size
			const remoteBeforeBytes = statSync(vault.audioPath(completed.dirName, 'remote')).size
			const turnCountBefore = completed.turns.length

			const resumedCompleted = await orch.resumeMeeting(created.id)
			assert.equal(resumedCompleted.status, 'live')
			assert.equal(resumedCompleted.turns.length, turnCountBefore)
			// Calling startMeeting while already active returns live session without truncating WAV
			const idempotentLive = await orch.startMeeting(created.id)
			assert.equal(idempotentLive.status, 'live')

			for (let i = 0; i < 6; i++) {
				orch.ingestPcmFrame(created.id, 'mic', frame)
				orch.ingestPcmFrame(created.id, 'remote', frame)
			}
			const reCompleted = await orch.endMeeting(created.id)
			assert.equal(reCompleted.status, 'completed')
			assert.ok(reCompleted.durationSec >= completed.durationSec)
			assert.ok(reCompleted.turns.length > turnCountBefore)
			assert.equal(new Set(reCompleted.turns.map((t) => t.id)).size, reCompleted.turns.length)
			assert.ok(statSync(vault.audioPath(reCompleted.dirName, 'mic')).size > micBeforeBytes)
			assert.ok(statSync(vault.audioPath(reCompleted.dirName, 'remote')).size > remoteBeforeBytes)

			assert.ok(events.some((e) => e.type === 'audio_level'))
			assert.ok(events.some((e) => e.type === 'transcript_committed'))
			assert.ok(events.some((e) => e.type === 'workspace_updated'))
			assert.ok(events.some((e) => e.type === 'notes_updated'))
			for (const kind of ['stt', 'workspace', 'translation', 'notes', 'copilot'] as const) {
				assert.ok(
					events.some((e) => e.type === 'telemetry_event' && e.entry.kind === kind),
					`expected telemetry_event for kind=${kind}`,
				)
			}

			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('exercises wireframe/markdown/remove_block tools, Helper WebSocket binary stream, and fallback annotation resolution', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-ws-'))
		const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
		await once(wss, 'listening')
		const addr = wss.address()
		const port = typeof addr === 'object' && addr ? addr.port : 0

		wss.on('connection', (socket) => {
			socket.send('text-ping')
			socket.send(Buffer.from([0x01]))
			const pcm = createTone(400)
			for (const trackByte of [0x01, 0x02]) {
				const packet = Buffer.alloc(1 + pcm.length * 2)
				packet[0] = trackByte
				for (let i = 0; i < pcm.length; i++) {
					packet.writeInt16LE(pcm[i] ?? 0, 1 + i * 2)
				}
				socket.send(packet)
			}
		})

		try {
			const vault = new WorkspaceVault(dir)
			const customLlm: LlmProvider = {
				id: 'custom-tools-llm',
				async generateText() {
					return '```json\n{"overview":"精简纪要","decisions":["D1"],"actions":[{"id":"a1","text":"T1","done":false}],"risks":["R1"],"chapters":[{"at":0,"label":"开场"}]}\n```'
				},
				async generateWithTools(opts) {
					const calls: LlmToolCall[] = [
						{
							id: 'c1',
							name: 'add_block',
							arguments: {
								nodeId: 'node-w',
								blockId: 'blk-md',
								type: 'markdown',
								content: '初始段落',
							},
						},
						{
							id: 'c2',
							name: 'update_block',
							arguments: { blockId: 'blk-md', appendText: '追加说明' },
						},
						{
							id: 'c3',
							name: 'add_block',
							arguments: {
								nodeId: 'node-w',
								blockId: 'blk-wf',
								type: 'wireframe',
								title: '设置页布局',
								layout: { columns: 2 },
							},
						},
						{
							id: 'c4',
							name: 'remove_block',
							arguments: { blockId: 'blk-wf' },
						},
					]
					for (const c of calls) await opts.executeTool(c)
					// Intentionally omit resolve_annotation to verify safety fallback
					return { text: '自动收尾说明', toolCalls: calls }
				},
			}

			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => customLlm,
				helperWsUrl: `ws://127.0.0.1:${port}`,
			})

			const mtg = vault.createMeeting({ title: 'WS 桥接测试', mode: 'dual' })
			await orch.startMeeting(mtg.id)
			await new Promise((r) => setTimeout(r, 80))

			const ann = await orch.submitAnnotation({
				meetingId: mtg.id,
				scope: 'notes',
				targetId: 'summary',
				quote: '测试',
				note: '补充边界条件',
			})
			await new Promise((r) => setTimeout(r, 80))

			const done = await orch.endMeeting(mtg.id)
			const savedAnn = done.annotations.find((a) => a.id === ann.id)
			assert.equal(savedAnn?.status, 'applied')
			assert.equal(savedAnn?.result, '自动收尾说明')
			assert.equal(done.workspace.timelineNodes[0]?.blocks.length, 1)
			assert.equal(done.notes.overview, '精简纪要')

			await orch.closeAll()
			vault.close()
		} finally {
			wss.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('covers shouldTranslateText, extractJsonObject, mockAutoPulseMs, interim/error STT, zero-turn calibration and error fallbacks', async () => {
		assert.equal(
			shouldTranslateText('纯中文句子', 'remote', {
				enabled: false,
				targetLang: 'en',
				scope: 'all',
			}),
			false,
		)
		assert.equal(
			shouldTranslateText('Hello there', 'mic', {
				enabled: true,
				targetLang: 'zh',
				scope: 'remote',
			}),
			false,
		)
		assert.equal(
			shouldTranslateText('纯中文句子', 'remote', {
				enabled: true,
				targetLang: 'zh',
				scope: 'auto',
			}),
			false,
		)
		assert.equal(
			shouldTranslateText('Pure English words here', 'remote', {
				enabled: true,
				targetLang: 'en',
				scope: 'auto',
			}),
			false,
		)
		assert.equal(
			shouldTranslateText('こんにちは世界', 'remote', {
				enabled: true,
				targetLang: 'ja',
				scope: 'auto',
			}),
			false,
		)
		assert.equal(
			shouldTranslateText('We decided to adopt Magpie today', 'remote', {
				enabled: true,
				targetLang: 'zh',
				scope: 'auto',
			}),
			true,
		)

		assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 })
		assert.deepEqual(extractJsonObject('prefix {"b":2} suffix'), { b: 2 })
		assert.equal(extractJsonObject('prefix {broken} suffix'), null)
		assert.equal(extractJsonObject('no braces at all'), null)

		// Exercise applyWorkspaceToolCall variants & entity merge/propagation directly
		const wsDoc: WorkspaceDocument = {
			meetingId: 'm-tool',
			revision: 1,
			executiveSummary: {
				overview: '刘为 正在评审 Magpy 的发布方案。',
				decisions: ['由 远端-1 跟进 Magpy'],
				actions: [{ id: 'a-1', text: '修复 Magpy 配置', owner: '远端-1', done: false }],
			},
			entities: [],
			timelineNodes: [],
		}
		assert.equal(replaceTermsInText('刘为 和 Magpy', ['刘为'], '刘伟'), '刘伟 和 Magpy')
		assert.equal(replaceTermsInText('unchanged', [], '刘伟'), 'unchanged')
		applyWorkspaceToolCall(wsDoc, {
			id: 'e0',
			name: 'upsert_entity',
			arguments: { name: '   ' },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: 'e1',
			name: 'upsert_entity',
			arguments: {
				entityId: 'ent-01',
				name: '刘为',
				kind: 'person',
				speakerLabel: '远端-1',
				relation: 'OMTS',
			},
		})
		applyWorkspaceToolCall(wsDoc, {
			id: 'e2',
			name: 'upsert_entity',
			arguments: {
				entityId: 'ent-02',
				name: '老刘',
				kind: 'person',
				aliases: ['Wei'],
			},
		})
		const merged = applyWorkspaceToolCall(wsDoc, {
			id: 'e3',
			name: 'upsert_entity',
			arguments: {
				entityId: 'ent-01',
				name: '刘伟',
				kind: 'person',
				mergeFromIds: ['ent-02'],
				relation: '负责 OMTS',
			},
		})
		assert.equal(wsDoc.entities.length, 1)
		assert.equal(wsDoc.entities[0]?.name, '刘伟')
		assert.ok(wsDoc.entities[0]?.aliases.includes('刘为'))
		assert.ok(wsDoc.entities[0]?.aliases.includes('老刘'))
		assert.ok(merged.replacedNames?.includes('刘为'))
		assert.equal(formatSpeakerWithEntities('远端-1', wsDoc.entities), '远端-1 (刘伟)')
		assert.equal(formatSpeakerWithEntities('远端-2', wsDoc.entities), '远端-2')
		applyWorkspaceToolCall(wsDoc, {
			id: 'e4',
			name: 'upsert_entity',
			arguments: { name: '临时噪声词', kind: 'term' },
		})
		const tempId = wsDoc.entities.find((e) => e.name === '临时噪声词')?.id
		assert.ok(tempId)
		applyWorkspaceToolCall(wsDoc, { id: 'e5', name: 'remove_entity', arguments: { entityId: '' } })
		applyWorkspaceToolCall(wsDoc, {
			id: 'e6',
			name: 'remove_entity',
			arguments: { entityId: tempId },
		})
		assert.equal(wsDoc.entities.length, 1)
		applyWorkspaceToolCall(wsDoc, {
			id: '0',
			name: 'update_block',
			arguments: { blockId: 'b-auto', appendText: 'created fallback node' },
		})
		applyWorkspaceToolCall(wsDoc, { id: '1', name: 'append_timeline_node', arguments: {} })
		applyWorkspaceToolCall(wsDoc, {
			id: '2',
			name: 'append_timeline_node',
			arguments: { nodeId: 'node-1', time: '00:10', title: 'Updated' },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '3',
			name: 'add_block',
			arguments: {
				nodeId: 'node-1',
				blockId: 'b-list',
				type: 'list',
				style: 'checklist',
				items: [{ text: 'obj item', checked: true }, 'str item'],
				anchors: ['t-1'],
			},
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '4',
			name: 'add_block',
			arguments: { nodeId: 'node-1', blockId: 'b-list', type: 'list', style: 'ordered' },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '5',
			name: 'update_block',
			arguments: { blockId: 'b-list', items: ['replaced'], anchors: ['t-2'] },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '6',
			name: 'update_block',
			arguments: { blockId: 'b-list', appendText: 'appended' },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '7',
			name: 'add_block',
			arguments: { nodeId: 'node-1', blockId: 'b-diag', type: 'diagram' },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '8',
			name: 'update_block',
			arguments: { blockId: 'b-diag', caption: 'New Cap', steps: ['S1', 'S2'] },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '9',
			name: 'add_block',
			arguments: { nodeId: 'node-1', blockId: 'b-wf', type: 'wireframe' },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '10',
			name: 'update_block',
			arguments: { blockId: 'b-wf', anchors: ['t-3'] },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '11',
			name: 'add_block',
			arguments: { blockId: 'b-md', content: 'Initial', anchors: ['t-10'] },
		})
		applyWorkspaceToolCall(wsDoc, {
			id: '11b',
			name: 'update_block',
			arguments: { blockId: 'b-md', appendText: 'Follow-up', anchors: ['t-11'] },
		})
		const appendedMd = wsDoc.timelineNodes.flatMap((n) => n.blocks).find((b) => b.id === 'b-md')
		assert.deepEqual(appendedMd?.anchors, ['t-10', 't-11'])
		applyWorkspaceToolCall(wsDoc, {
			id: '12',
			name: 'update_block',
			arguments: { blockId: 'b-md', content: 'Replaced content', anchors: ['t-12'] },
		})
		const replacedMd = wsDoc.timelineNodes.flatMap((n) => n.blocks).find((b) => b.id === 'b-md')
		assert.deepEqual(replacedMd?.anchors, ['t-12'])
		applyWorkspaceToolCall(wsDoc, {
			id: '13',
			name: 'update_executive_summary',
			arguments: { decisions: ['D-A', 'D-B'], addDecision: 'D-A', addAction: {} },
		})
		applyWorkspaceToolCall(wsDoc, { id: '14', name: 'unknown_tool', arguments: {} })
		assert.equal(
			propagateEntityInWorkspace(wsDoc, {
				canonicalName: '刘伟',
				oldNames: ['刘为'],
				speakerLabel: '远端-1',
			}),
			true,
		)
		assert.match(wsDoc.executiveSummary.overview, /刘伟/)
		assert.equal(wsDoc.executiveSummary.actions[0]?.owner, '刘伟')
		const sampleNotes = {
			overview: '刘为 确认方案',
			decisions: ['刘为 负责发布'],
			actions: [{ id: 'na-1', text: '刘为 验收', owner: '远端-1', done: false }],
			risks: ['等待 刘为 反馈'],
			chapters: [{ at: 0, label: '刘为 汇报' }],
		}
		assert.equal(
			propagateEntityInNotes(sampleNotes, {
				canonicalName: '刘伟',
				oldNames: ['刘为'],
				speakerLabel: '远端-1',
			}),
			true,
		)
		assert.equal(sampleNotes.actions[0]?.owner, '刘伟')
		assert.match(sampleNotes.overview, /刘伟/)
		assert.ok(wsDoc.revision > 10)

		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-edges-'))
		try {
			const vault = new WorkspaceVault(dir)
			const interimStt: SttProvider = {
				id: 'mock-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: true,
					supportsHotwords: true,
					supportedLanguages: ['zh', 'en'],
				},
				async createStreamSession(opts) {
					return {
						pushPcm(tr, _pcm, ts) {
							opts.onEvent({
								type: 'error',
								track: tr,
								speakerLabel: '我',
								text: '',
								startMs: ts,
								endMs: ts,
							})
							opts.onEvent({
								type: 'interim',
								track: tr,
								speakerLabel: '我',
								text: '草稿中',
								startMs: ts,
								endMs: ts + 100,
							})
						},
						commit() {},
						async close() {},
					}
				},
				async transcribeFile() {
					return [
						{
							speaker: 0,
							locale: 'zh',
							offsetMs: 100,
							durationMs: 900,
							text: '由 2.5 校准补齐的远端发言',
						},
					]
				},
			}

			const throwingLlm: LlmProvider = {
				id: 'throw-llm',
				async generateText() {
					throw new Error('llm offline')
				},
				async generateWithTools() {
					throw new Error('tool loop failed')
				},
			}

			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => interimStt,
				getLlmProvider: () => throwingLlm,
				helperWsUrl: 'ws://127.0.0.1:1',
				mockAutoPulseMs: 25,
			})

			await assert.rejects(() => orch.startMeeting('missing'))
			await assert.rejects(() => orch.pauseMeeting('missing'))
			await assert.rejects(() => orch.resumeMeeting('missing'))
			await assert.rejects(() => orch.endMeeting('missing'))
			assert.throws(() => orch.setTranslation('missing', { enabled: true }))
			await assert.rejects(() => orch.toggleActionItem('missing', 'a1'))
			await assert.rejects(() => orch.askCopilot('missing', 'q'))

			// Empty meeting end fallback
			const emptyMtg = vault.createMeeting({ title: '空会议', mode: 'mic' })
			const endedEmpty = await orch.endMeeting(emptyMtg.id)
			assert.equal(endedEmpty.status, 'completed')

			// Dual meeting started via resumeMeeting with unreachable helperWsUrl -> falls back to mockAutoPulse + zero live remote turns -> calibrated via transcribeFile + throwing LLM fallback
			const dualMtg = vault.createMeeting({ title: '脉冲校准测试', mode: 'dual' })
			await orch.resumeMeeting(dualMtg.id)
			// Duplicate startMeeting returns current detail
			await orch.startMeeting(dualMtg.id)
			orch.ingestPcmFrame(dualMtg.id, 'remote', createTone(1200))
			await new Promise((r) => setTimeout(r, 70))

			const ann = await orch.submitAnnotation({
				meetingId: dualMtg.id,
				scope: 'workspace',
				targetId: 'missing-block',
				quote: 'q',
				note: 'n',
			})
			await new Promise((r) => setTimeout(r, 40))

			const endedDual = await orch.endMeeting(dualMtg.id)
			assert.ok(endedDual.turns.some((t) => t.track === 'remote' && t.speaker === '远端'))
			const failedAnn = endedDual.annotations.find((a) => a.id === ann.id)
			assert.match(failedAnn?.result ?? '', /修订失败/)

			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('runs dedicated translation LLM independently in parallel with main LLM without stale overwrites', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-trans-parallel-'))
		try {
			const vault = new WorkspaceVault(dir)
			vault.setGlossary(['Magpie', 'RosoVault'])
			const events: LiveWsEvent[] = []

			let releaseMainLlm!: () => void
			let mainLlmStarted!: () => void
			const mainLlmStartedPromise = new Promise<void>((r) => {
				mainLlmStarted = r
			})
			const mainLlmGate = new Promise<void>((r) => {
				releaseMainLlm = r
			})
			let mainGenerateTextCalls = 0

			const blockedMainLlm: LlmProvider = {
				id: 'main-llm-blocked',
				async generateText() {
					mainGenerateTextCalls += 1
					return 'main-text'
				},
				async generateWithTools() {
					mainLlmStarted()
					await mainLlmGate
					return { text: 'done', toolCalls: [] }
				},
			}

			const translationCalls: Array<{
				systemPrompt: string
				userPrompt: string
				reasoningEffort?: string
			}> = []
			const pendingResolvers: Array<(value: string) => void> = []

			const dedicatedTranslationLlm: LlmProvider = {
				id: 'translation-llm-coding',
				async generateText(opts) {
					translationCalls.push({
						systemPrompt: opts.systemPrompt,
						userPrompt: opts.userPrompt,
						reasoningEffort: opts.reasoningEffort,
					})
					if (opts.userPrompt.includes('FAIL_ME')) {
						throw new Error('transient translation timeout')
					}
					if (opts.userPrompt.includes('HOLD_ME')) {
						return new Promise<string>((resolve) => {
							pendingResolvers.push(resolve)
						})
					}
					return `译:${opts.userPrompt}`
				},
				async generateWithTools() {
					throw new Error('translation LLM must not run workspace tools')
				},
			}

			let emitRemoteEvent!: (text: string) => void
			const manualStt: SttProvider = {
				id: 'manual-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['en', 'zh'],
				},
				async createStreamSession(opts) {
					if (opts.track === 'remote') {
						let ts = 1000
						emitRemoteEvent = (text: string) => {
							opts.onEvent({
								type: 'final',
								track: 'remote',
								speakerLabel: '远端-1',
								text,
								startMs: ts,
								endMs: ts + 900,
							})
							ts += 1500
						}
					}
					return {
						pushPcm() {},
						commit() {},
						async close() {},
					}
				},
			}

			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => manualStt,
				getLlmProvider: () => blockedMainLlm,
				getTranslationLlmProvider: () => dedicatedTranslationLlm,
				getTranslationReasoningEffort: () => 'low',
				translationConcurrency: 1,
				onEvent: (ev) => events.push(ev),
				firstTickDelayMs: 25,
				periodicIntervalMs: 80,
			})

			const mtg = vault.createMeeting({
				title: 'Parallel Translation Sync',
				mode: 'dual',
				translation: { enabled: true, targetLang: 'zh', scope: 'remote' },
			})
			await orch.startMeeting(mtg.id)

			// 1. Emit a turn that triggers BOTH main workspace tick AND translation lane.
			// Main LLM stays blocked; translation LLM must complete immediately in parallel.
			emitRemoteEvent('We should deploy Magpie with RosoVault today')
			await mainLlmStartedPromise
			await new Promise((r) => setTimeout(r, 30))

			assert.equal(mainGenerateTextCalls, 0)
			assert.equal(translationCalls.length, 1)
			assert.equal(translationCalls[0]?.reasoningEffort, 'low')
			assert.match(translationCalls[0]?.systemPrompt ?? '', /Simplified Chinese/)
			assert.match(translationCalls[0]?.systemPrompt ?? '', /Magpie, RosoVault/)
			const firstTurn = vault.getMeeting(mtg.id)?.turns.find((t) => t.id === 't-001')
			assert.equal(firstTurn?.translation, '译:We should deploy Magpie with RosoVault today')
			assert.ok(
				events.some(
					(e) =>
						e.type === 'transcript_committed' &&
						e.turn.id === 't-001' &&
						e.turn.translation === '译:We should deploy Magpie with RosoVault today',
				),
			)

			// 2. While translation for t-002 is in flight, mutate t-002 speaker (simulating
			// concurrent main-LLM entity rename) and verify resolving translation preserves speaker edit.
			emitRemoteEvent('HOLD_ME concurrent speaker update')
			await new Promise((r) => setTimeout(r, 20))
			const turn2 = vault.getMeeting(mtg.id)?.turns.find((t) => t.id === 't-002')
			assert.ok(turn2)
			vault.updateTurnSpeakersBatch(mtg.id, [{ id: turn2.id, speaker: '远端-1 (刘伟)' }])
			pendingResolvers.shift()?.('译:并发说话人更新')
			await new Promise((r) => setTimeout(r, 20))

			const mergedTurn2 = vault.getMeeting(mtg.id)?.turns.find((t) => t.id === 't-002')
			assert.equal(mergedTurn2?.speaker, '远端-1 (刘伟)')
			assert.equal(mergedTurn2?.text, 'HOLD_ME concurrent speaker update')
			assert.equal(mergedTurn2?.translation, '译:并发说话人更新')

			// Guard check: if text itself changes while translation is in flight, stale translation is dropped
			const staleGuard = vault.updateTurnEnrichment(
				mtg.id,
				turn2.id,
				{ translation: 'STALE_TEXT_MISMATCH' },
				{ expectedText: 'DIFFERENT_SOURCE_TEXT' },
			)
			assert.equal(staleGuard, null)
			assert.equal(
				vault.getMeeting(mtg.id)?.turns.find((t) => t.id === 't-002')?.translation,
				'译:并发说话人更新',
			)

			// 3. Dedup pending turn when concurrency=1, handle non-fatal error, and verify generation invalidation
			emitRemoteEvent('HOLD_ME stale generation check')
			emitRemoteEvent('FAIL_ME translation error should be swallowed')
			// Re-trigger setTranslation without lang change so pending queue deduplicates
			orch.setTranslation(mtg.id, { enabled: true, scope: 'all' })
			await new Promise((r) => setTimeout(r, 20))
			// Switch targetLang mid-flight -> invalidates in-flight HOLD_ME job
			orch.setTranslation(mtg.id, { enabled: true, targetLang: 'ja', scope: 'remote' })
			// Resolve stale in-flight job; it must NOT overwrite with stale Chinese text
			pendingResolvers.shift()?.('STALE_SHOULD_BE_DROPPED')
			await new Promise((r) => setTimeout(r, 20))
			assert.equal(
				vault.getMeeting(mtg.id)?.turns.find((t) => t.id === 't-003')?.translation,
				undefined,
			)
			// Drain queued Japanese HOLD_ME translations (t-002 then t-003 under concurrency=1)
			for (let round = 0; round < 5 && pendingResolvers.length > 0; round++) {
				pendingResolvers.shift()?.('日本語訳')
				await new Promise((r) => setTimeout(r, 20))
			}
			const turn3 = vault.getMeeting(mtg.id)?.turns.find((t) => t.id === 't-003')
			assert.equal(turn3?.translation, '日本語訳')

			// 4. Disable translation mid-flight and discard meeting with active translation lane
			emitRemoteEvent('HOLD_ME disabled mid flight')
			await new Promise((r) => setTimeout(r, 20))
			orch.setTranslation(mtg.id, { enabled: false })
			pendingResolvers.shift()?.('SHOULD_NOT_APPLY_WHEN_DISABLED')
			await new Promise((r) => setTimeout(r, 20))
			const turn5 = vault.getMeeting(mtg.id)?.turns.find((t) => t.id === 't-005')
			assert.equal(turn5?.translation, undefined)

			releaseMainLlm()
			await orch.discardMeeting(mtg.id)
			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('cleans up session state and writers when attachSttStreams fails during startMeeting', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-start-fail-'))
		try {
			const vault = new WorkspaceVault(dir)
			let shouldFail = true
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => ({
					id: 'flaky-stt',
					capabilities: {
						supportsStreaming: true,
						supportsDiarization: false,
						supportsHotwords: false,
						supportedLanguages: ['zh'],
					},
					async createStreamSession() {
						if (shouldFail) throw new Error('Gemini API key is not configured')
						return {
							pushPcm() {},
							commit() {},
							async close() {},
						}
					},
				}),
				getLlmProvider: () => new MockLlmProvider(),
				helperWsUrl: 'ws://127.0.0.1:1',
			})
			const mtg = vault.createMeeting({ title: '失败回滚测试', mode: 'dual' })
			await assert.rejects(() => orch.startMeeting(mtg.id), /not configured/)
			assert.equal(vault.getMeeting(mtg.id)?.status, 'pre')

			shouldFail = false
			const started = await orch.startMeeting(mtg.id)
			assert.equal(started.status, 'live')

			await orch.discardMeeting(mtg.id)
			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('synchronizes STT timestamps to WAV sample clock and recovers on-disk WAV duration', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-clock-'))
		try {
			const vault = new WorkspaceVault(dir)
			const timestampsSeen: number[] = []
			const clockStt: SttProvider = {
				id: 'clock-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				async createStreamSession() {
					return {
						pushPcm(_tr, _pcm, ts) {
							timestampsSeen.push(ts)
						},
						commit() {},
						async close() {},
					}
				},
			}
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => clockStt,
				getLlmProvider: () => new MockLlmProvider(),
				helperWsUrl: 'ws://127.0.0.1:1',
			})

			const mtg = vault.createMeeting({ title: '样本时钟校准', mode: 'mic' })
			await orch.startMeeting(mtg.id)
			await new Promise((r) => setTimeout(r, 80))
			// Two 100ms frames -> STT receives 100ms and 200ms WAV sample offsets, not wall clock
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(1600))
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(1600))
			assert.deepEqual(timestampsSeen, [100, 200])

			const endedActive = await orch.endMeeting(mtg.id)
			assert.equal(endedActive.durationSec, 1)

			// Ending a meeting with no active session (e.g., after daemon restart) recovers durationSec from WAV
			const orphaned = vault.createMeeting({ title: '断点时长恢复', mode: 'mic' })
			const writer = new IncrementalWavWriter(vault.audioPath(orphaned.dirName, 'mic'))
			for (let i = 0; i < 4; i++) {
				writer.appendPcm16(new Int16Array(16000).fill(500))
			}
			writer.close()
			const endedOrphaned = await orch.endMeeting(orphaned.id)
			assert.equal(endedOrphaned.durationSec, 4)

			const cursorMtg = vault.createMeeting({ title: '增量游标推进测试', mode: 'mic' })
			vault.appendOrUpdateTurn(cursorMtg.id, {
				id: 't-long',
				at: '00:00:05',
				track: 'mic',
				speaker: '我',
				text: '今天我们先把本地双库架构的核心设计讲清楚，然后看下一阶段语音识别方案。',
				translation: 'First we clarify dual-sqlite design.',
				startMs: 5000,
				endMs: 12000,
				final: true,
			})
			vault.appendOrUpdateTurn(cursorMtg.id, {
				id: 't-short',
				at: '00:00:14',
				track: 'mic',
				speaker: '我',
				text: '好的收到。',
				startMs: 14000,
				endMs: 15000,
				final: true,
			})

			await orch.runWorkspaceJob(cursorMtg.id)
			const afterCursor = vault.getMeeting(cursorMtg.id)
			assert.equal(afterCursor?.turns[0]?.translation, 'First we clarify dual-sqlite design.')
			assert.equal(afterCursor?.rosoProgress?.lastProcessedTurnId, 't-short')
			assert.equal(afterCursor?.rosoProgress?.incrementalRunsSinceConsolidation, 1)

			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('tracks incremental progress cursors, consolidates at threshold, skips idle ticks, and runs read/meta/replace tools', async () => {
		const defProg = createDefaultRosoProgress()
		assert.equal(defProg.lastProcessedTurnSeq, 0)
		assert.equal(
			normalizeRosoProgress({
				lastProcessedTurnId: 't-2',
				lastProcessedTurnSeq: 2,
				incrementalRunsSinceConsolidation: 4,
				turnsSinceConsolidation: 10,
				charsSinceConsolidation: 500,
				annotationsSinceConsolidation: 1,
				lastRunAt: '2026-12-09T01:00:00.000Z',
				lastConsolidatedAt: '2026-12-09T00:55:00.000Z',
			}).incrementalRunsSinceConsolidation,
			4,
		)
		assert.equal(shouldConsolidateRoso(defProg), false)
		assert.equal(shouldConsolidateRoso({ ...defProg, incrementalRunsSinceConsolidation: 5 }), true)
		assert.equal(shouldConsolidateRoso({ ...defProg, turnsSinceConsolidation: 25 }), true)
		assert.equal(shouldConsolidateRoso({ ...defProg, charsSinceConsolidation: 5000 }), true)
		assert.equal(shouldConsolidateRoso({ ...defProg, annotationsSinceConsolidation: 2 }), true)
		assert.equal(shouldConsolidateRoso(defProg, { force: true }), true)

		const outlineSample = buildWorkspaceOutline({
			meetingId: 'm1',
			revision: 3,
			executiveSummary: {
				overview: 'O',
				decisions: ['D'],
				actions: [{ id: 'act-1', text: 'A1', done: false }],
			},
			entities: [
				{ id: 'ent-1', name: 'Magpie', kind: 'project', aliases: [], relation: 'Gateway' },
			],
			timelineNodes: [
				{
					id: 'node-01',
					time: '00:00',
					title: 'Node 1',
					blocks: [
						{
							id: 'b1',
							type: 'markdown',
							content: 'Long body text here',
							anchors: [],
							revision: 1,
						},
						{
							id: 'b2',
							type: 'list',
							style: 'bullet',
							items: [{ text: 'I1' }],
							anchors: [],
							revision: 1,
						},
						{
							id: 'b3',
							type: 'diagram',
							caption: 'Flow',
							code: '',
							steps: ['A', 'B'],
							anchors: [],
							revision: 1,
						},
						{ id: 'b4', type: 'wireframe', title: 'Mock UI', layout: {}, anchors: [], revision: 1 },
					],
				},
			],
		})
		assert.equal((outlineSample.timelineNodes as unknown[]).length, 1)

		const sampleTurns: TranscriptTurn[] = Array.from({ length: 5 }, (_, idx) => ({
			id: `t-${idx + 1}`,
			at: formatMsClock(idx * 3000),
			track: 'mic',
			speaker: '我',
			text: `第 ${idx + 1} 轮发言内容，这里包含了非常充足的文字量用于验证增量游标与语义切分行为。`,
			startMs: idx * 3000,
			endMs: idx * 3000 + 2000,
			final: true,
			refined: idx < 2,
		}))
		const delta1 = selectDeltaTurnsForPrompt(sampleTurns, {
			...defProg,
			lastProcessedTurnId: 't-2',
			lastProcessedTurnSeq: 2,
		})
		assert.equal(delta1.deltaCount, 3)
		assert.equal(delta1.processedThroughTurn?.id, 't-5')
		assert.match(delta1.promptText, /\[context \| t-1/)
		assert.match(delta1.promptText, /\[t-3 \|/)
		assert.equal(
			selectDeltaTurnsForPrompt(sampleTurns, {
				...defProg,
				lastProcessedTurnId: 't-5',
				lastProcessedTurnSeq: 5,
			}).deltaCount,
			0,
		)
		assert.equal(selectDeltaTurnsForPrompt([], defProg).deltaCount, 0)

		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-periodic-'))
		let vault: WorkspaceVault | null = null
		let orch: MeetingOrchestrator | null = null
		try {
			vault = new WorkspaceVault(dir)
			const promptsSeen: string[] = []
			const toolResults: Array<{ name: string; result: unknown }> = []
			let scriptPhase: 'inc-1' | 'cons' | 'tools-edge' = 'inc-1'

			const scriptedLlm: LlmProvider = {
				id: 'scripted-llm',
				async generateText() {
					return 'translated-refined-turn'
				},
				async generateWithTools(opts) {
					promptsSeen.push(opts.userPrompt)
					const calls: LlmToolCall[] = []
					const runCall = async (call: LlmToolCall) => {
						calls.push(call)
						const res = await opts.executeTool(call)
						toolResults.push({ name: call.name, result: res })
						return res
					}

					if (scriptPhase === 'inc-1') {
						await runCall({
							id: 'c-node',
							name: 'append_timeline_node',
							arguments: { nodeId: 'node-01', time: '00:00 - 00:05', title: '存储节点' },
						})
						await runCall({
							id: 'c-blk',
							name: 'add_block',
							arguments: {
								nodeId: 'node-01',
								blockId: 'b-md-1',
								type: 'markdown',
								content: '使用 magpie 网关',
							},
						})
						await runCall({
							id: 'c-ent',
							name: 'upsert_entity',
							arguments: {
								entityId: 'ent-1',
								name: 'magpie',
								kind: 'project',
								aliases: ['magpie-old'],
							},
						})
						await runCall({
							id: 'c-sum',
							name: 'update_executive_summary',
							arguments: {
								overview: '使用 magpie 处理任务',
								addAction: { text: '临时待办', owner: '我' },
							},
						})
						await runCall({
							id: 'c-meta',
							name: 'update_meeting_meta',
							arguments: {
								title: '增量推进标题',
								description:
									'验证增量整理与元数据更新。\n涵盖大量冗余补充细节、长段背景说明以及未经独立核实的免责声明内容。',
								tagIds: ['架构评审', 'unknown-tag'],
							},
						})
					} else if (scriptPhase === 'cons') {
						await runCall({
							id: 'c-rn1',
							name: 'read_workspace_node',
							arguments: { nodeId: 'node-01' },
						})
						await runCall({
							id: 'c-rn2',
							name: 'read_workspace_node',
							arguments: { nodeId: 'missing' },
						})
						await runCall({
							id: 'c-rt1',
							name: 'read_transcript',
							arguments: { fromId: 't-1', toId: 't-3', query: 'magpie', limit: 5 },
						})
						await runCall({
							id: 'c-rep',
							name: 'replace_term_globally',
							arguments: { wrong: 'magpie', right: 'MagpieGateway', addToGlossary: true },
						})
						await runCall({
							id: 'c-rep-bad',
							name: 'replace_term_globally',
							arguments: { wrong: 'same', right: 'same' },
						})
						await runCall({
							id: 'c-rm-act',
							name: 'update_executive_summary',
							arguments: { removeActionId: 'act-1' },
						})
						await runCall({
							id: 'c-meta-c',
							name: 'update_meeting_meta',
							arguments: { tagIds: ['性能优化'] },
						})
					}
					return { text: 'ok', toolCalls: calls }
				},
			}

			const tagA = vault.createTag({ name: '架构评审', color: 'blue' })
			const tagB = vault.createTag({ name: '性能优化', color: 'amber' })
			const mtg = vault.createMeeting({
				title: '周期与游标验证',
				mode: 'mic',
				translation: { enabled: true, targetLang: 'en', scope: 'all' },
			})
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-1',
				at: '00:01',
				track: 'mic',
				speaker: '我',
				text: 'First turn mentioning magpie architecture.',
				translation: '第一轮提到 magpie 架构。',
				startMs: 0,
				endMs: 2000,
				final: true,
				refined: true,
			})
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-2',
				at: '00:04',
				track: 'mic',
				speaker: '我',
				text: '呃今天把这一句长文本完整切分好了然后包含两段语义内容方便大家在左侧逐字稿区域阅读。',
				startMs: 3000,
				endMs: 9000,
				final: true,
			})

			orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => ({
					id: 'noop-stt',
					capabilities: {
						supportsStreaming: true,
						supportsDiarization: false,
						supportsHotwords: false,
						supportedLanguages: ['zh'],
					},
					async createStreamSession() {
						return { pushPcm() {}, commit() {}, async close() {} }
					},
				}),
				getLlmProvider: () => scriptedLlm,
				periodicIntervalMs: 60,
				firstTickDelayMs: 60,
			})

			// 1. Run INCREMENTAL job -> updates progress cursor to t-2, counter to 1, sets description & tagA
			await orch.runWorkspaceJob(mtg.id)
			const afterInc1 = vault.getMeeting(mtg.id)
			assert.equal(afterInc1?.rosoProgress?.lastProcessedTurnId, 't-2')
			assert.equal(afterInc1?.rosoProgress?.incrementalRunsSinceConsolidation, 1)
			assert.equal(afterInc1?.description, '验证增量整理与元数据更新。')
			assert.deepEqual(afterInc1?.tagIds, [tagA.id])
			assert.match(promptsSeen[0] ?? '', /RUN_MODE: INCREMENTAL/)

			// 2. Append t-3, run INCREMENTAL -> prompt only sees t-3 in deltaTurns, not t-1 as delta
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-3',
				at: '00:12',
				track: 'mic',
				speaker: '我',
				text: 'Third turn discussing magpie routing',
				startMs: 11000,
				endMs: 13000,
				final: true,
				refined: true,
			})
			vault.saveRosoProgress(mtg.id, {
				lastProcessedTurnId: 't-2',
				lastProcessedTurnSeq: 2,
				incrementalRunsSinceConsolidation: 5,
				turnsSinceConsolidation: 3,
				charsSinceConsolidation: 100,
				annotationsSinceConsolidation: 0,
			})
			vault.saveNotes(mtg.id, {
				overview: '使用 magpie 网关',
				decisions: [],
				actions: [],
				risks: [],
				chapters: [],
			})

			// 3. With incrementalRunsSinceConsolidation >= 5 -> RUN_MODE switches to CONSOLIDATION & executes read/refine/replace/meta
			scriptPhase = 'cons'
			await orch.runWorkspaceJob(mtg.id)
			await new Promise((r) => setTimeout(r, 30))

			assert.match(promptsSeen[1] ?? '', /RUN_MODE: CONSOLIDATION/)
			assert.doesNotMatch(promptsSeen[1] ?? '', /\[t-1 \|/)
			const afterCons = vault.getMeeting(mtg.id)
			assert.equal(afterCons?.rosoProgress?.incrementalRunsSinceConsolidation, 0)
			assert.equal(afterCons?.rosoProgress?.turnsSinceConsolidation, 0)
			assert.ok(afterCons?.rosoProgress?.lastConsolidatedAt)
			assert.deepEqual(afterCons?.tagIds, [tagB.id])
			assert.equal(afterCons?.workspace.executiveSummary.actions.length, 0)
			assert.match(afterCons?.turns[0]?.text ?? '', /MagpieGateway/)
			assert.match(afterCons?.turns[0]?.translation ?? '', /MagpieGateway/)
			assert.match(afterCons?.notes.overview ?? '', /MagpieGateway/)
			const readTranscriptResult = toolResults.find((r) => r.name === 'read_transcript')?.result as
				{ returned?: number } | undefined
			assert.equal(readTranscriptResult?.returned, 2)

			// 4. Periodic timer skips when no dirty turns exist after cursor, and wakes up once a new turn arrives
			await orch.startMeeting(mtg.id)
			const runsBeforeIdle = promptsSeen.length
			await new Promise((r) => setTimeout(r, 90))
			assert.equal(promptsSeen.length, runsBeforeIdle)

			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-4',
				at: '00:18',
				track: 'mic',
				speaker: '我',
				text: 'Fourth turn after idle skip',
				startMs: 16000,
				endMs: 18000,
				final: true,
				refined: true,
			})
			await new Promise((r) => setTimeout(r, 90))
			assert.ok(promptsSeen.length > runsBeforeIdle)

			await orch.discardMeeting(mtg.id)
		} finally {
			await orch?.closeAll()
			vault?.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('integrates Nemotron diarization evidence into NLE tracks for speaker assignment, overlap tagging, and retroactive merges', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-diar-'))
		let vault: WorkspaceVault | null = null
		let orch: MeetingOrchestrator | null = null
		try {
			vault = new WorkspaceVault(dir)
			const events: LiveWsEvent[] = []
			const diarPcmOffsets: number[] = []
			let emitDiar!: (ev: DiarizationEvent) => void
			let emitRemoteStt!: (ev: {
				type: 'delta' | 'hypothesis' | 'interim' | 'final'
				track: 'remote'
				speakerLabel: string
				text: string
				startMs: number
				endMs: number
			}) => void

			const manualStt: SttProvider = {
				id: 'diar-test-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				async createStreamSession(opts) {
					if (opts.track === 'remote') {
						emitRemoteStt = opts.onEvent as typeof emitRemoteStt
					}
					return {
						pushPcm() {},
						commit() {},
						async close() {},
					}
				},
			}

			orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => manualStt,
				getLlmProvider: () => new MockLlmProvider(),
				getDiarizationClient: async ({ onEvent }) => {
					emitDiar = onEvent
					return {
						pushPcm(_pcm, offsetMs) {
							diarPcmOffsets.push(offsetMs)
						},
						async flush() {},
						async close() {},
						isOpen: () => true,
					}
				},
				onEvent: (ev) => events.push(ev),
				periodicIntervalMs: 60_000,
			})

			const mtg = vault.createMeeting({ title: '实时说话人分离验证', mode: 'dual' })
			// Seed entity mapping 远端-1 -> 刘伟 to verify alias formatting survives merge
			vault.saveWorkspace(mtg.id, {
				...mtg.workspace,
				entities: [
					{ id: 'ent-1', name: '刘伟', kind: 'person', aliases: [], speakerLabel: '远端-1' },
				],
			})

			await orch.startMeeting(mtg.id)
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(38400))
			assert.deepEqual(diarPcmOffsets, [0])

			// 1. Nemotron reports sample-indexed Batch with clean speech (0..1.2s) and partial simultaneous overlap (1.2..2.4s)
			emitDiar({
				type: 'batch',
				seq: 1,
				lo: 0,
				hi: 19200,
				activity: [[0, 19200, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			})

			// Live hypothesis caption reflects clean diarization speaker hint with entity alias
			emitRemoteStt({
				type: 'hypothesis',
				track: 'remote',
				speakerLabel: '远端',
				text: '先看下分离效果',
				startMs: 100,
				endMs: 800,
			})
			const interimEv = events.find((e) => e.type === 'transcript_interim')
			assert.equal(
				interimEv?.type === 'transcript_interim' ? interimEv.turn.speaker : '',
				'远端-1 (刘伟)',
			)

			// Batch 2: 1.2s..2.4s (19200..38400) has 远端-3 sole-active on 22400..38400 (>70% clean) + brief overlap with e0:s0 on 19200..22400
			emitDiar({
				type: 'batch',
				seq: 2,
				lo: 19200,
				hi: 38400,
				activity: [
					[19200, 38400, 'e0:s1'],
					[19200, 22400, 'e0:s0'],
				],
				assignments: [
					['e0:s0', '远端-1'],
					['e0:s1', '远端-3'],
				],
			})
			assert.ok(events.some((e) => e.type === 'telemetry_event' && e.entry.kind === 'diarization'))

			// 2. Admitted turns align cleanly to sample-indexed Batch evidence + real simultaneous overlap flag
			emitRemoteStt({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: '第一段发言',
				startMs: 100,
				endMs: 1100,
			})
			emitRemoteStt({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: '第二段带重叠插话的发言',
				startMs: 1250,
				endMs: 2300,
			})
			await Promise.resolve()
			const turns = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(turns[0]?.speaker, '远端-1 (刘伟)')
			assert.equal(turns[0]?.overlap, undefined)
			assert.equal(turns[1]?.speaker, '远端-3')
			assert.equal(turns[1]?.overlap, true)

			// 3. Subsequent frame feeds exact sample offset (38400) rather than ms
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(1600))
			assert.deepEqual(diarPcmOffsets, [0, 38400])

			const ended = await orch.endMeeting(mtg.id)
			assert.equal(ended.status, 'completed')
		} finally {
			await orch?.closeAll()
			vault?.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('seals endMeeting immediately with asyncFinalize, deduplicates concurrent calls, and skips calibration when already diarized', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-async-end-'))
		let vault: WorkspaceVault | undefined
		let orch: MeetingOrchestrator | undefined
		try {
			vault = new WorkspaceVault(dir)
			const mtg = vault.createMeeting({ title: '长会议快速结束测试', mode: 'dual' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-1',
				at: '00:10',
				track: 'remote',
				speaker: '远端-1',
				text: '已经通过本地声纹分离的远端发言。',
				startMs: 10_000,
				endMs: 14_000,
				final: true,
			})
			let calibrateCalls = 0
			let notesCalls = 0
			let releaseNotes!: () => void
			const notesGate = new Promise<void>((r) => {
				releaseNotes = r
			})
			const slowLlm: LlmProvider = {
				id: 'slow-mock',
				async generateText() {
					notesCalls += 1
					await notesGate
					return JSON.stringify({
						overview: '后台异步成稿总览',
						decisions: [],
						actions: [],
						risks: [],
						chapters: [],
						title: '异步定稿标题',
					})
				},
				async generateWithTools() {
					return { text: '', toolCalls: [] }
				},
			}
			const sttWithCalibrate: SttProvider = {
				id: 'fake-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: true,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				async createStreamSession() {
					return { pushPcm() {}, commit() {}, async close() {} }
				},
				async transcribeFile() {
					calibrateCalls += 1
					return []
				},
			}

			orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => sttWithCalibrate,
				getLlmProvider: () => slowLlm,
			})

			// asyncFinalize returns immediately with status='completed' before slow LLM resolves
			const sealed = await orch.endMeeting(mtg.id, { asyncFinalize: true })
			assert.equal(sealed.status, 'completed')
			// Concurrent second endMeeting reuses in-flight task rather than spawning duplicates
			const dupAsync = await orch.endMeeting(mtg.id, { asyncFinalize: true })
			assert.equal(dupAsync.status, 'completed')

			const awaiter = orch.endMeeting(mtg.id)
			releaseNotes()
			const finalized = await awaiter
			assert.equal(finalized.status, 'completed')
			assert.equal(finalized.notes.overview, '后台异步成稿总览')
			assert.equal(finalized.title, '异步定稿标题')
			assert.equal(notesCalls, 1)
			assert.equal(calibrateCalls, 0)
		} finally {
			await orch?.closeAll()
			vault?.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('runs Audio-Jev paralinguistic lane, handles diarizer errors/reconnect, and injects tone cues into prompts', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-para-'))
		let vault: WorkspaceVault | undefined
		let orch: MeetingOrchestrator | undefined
		try {
			vault = new WorkspaceVault(dir)
			const mtg = vault.createMeeting({ title: '语调情绪与断连自愈测试', mode: 'dual' })
			const events: LiveWsEvent[] = []
			let sttEmit: ((ev: SttTranscriptEvent) => void) | undefined
			let diarEmit: ((ev: DiarizationEvent) => void) | undefined
			let diarClose: ((info: { code: number; intentional: boolean }) => void) | undefined
			let diarConnectCount = 0
			let analyzeStep = 0

			const fakeStt: SttProvider = {
				id: 'fake-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				async createStreamSession(opts) {
					if (opts.track === 'remote') sttEmit = opts.onEvent
					return { pushPcm() {}, commit() {}, async close() {} }
				},
			}

			orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => fakeStt,
				getLlmProvider: () => new MockLlmProvider(),
				getDiarizationClient: async ({ onEvent, onClose }) => {
					diarConnectCount += 1
					diarEmit = onEvent
					diarClose = onClose
					return { pushPcm() {}, async flush() {}, async close() {}, isOpen: () => true }
				},
				analyzeTurnParalinguistics: async () => {
					analyzeStep += 1
					if (analyzeStep === 1) {
						return {
							emotion: 'angry',
							emotionLabel: 'Angry / Frustrated',
							emotionConfidence: 0.89,
							conflictScore: 0.91,
							hesitationScore: 0.74,
							urgencyScore: 0.86,
							latencyMs: 320,
							model: 'mock-audio-jev',
						}
					}
					if (analyzeStep === 2) return null
					throw new Error('Jev busy')
				},
				onEvent: (ev) => events.push(ev),
				periodicIntervalMs: 60_000,
			})

			await orch.startMeeting(mtg.id)
			// Feed audio so remote.wav exists on disk
			orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(16000 * 3).fill(1200))

			// Contiguous Batch ingestion + diarizer error event + unexpected disconnect reconnect
			diarEmit?.({
				type: 'batch',
				seq: 1,
				lo: 0,
				hi: 19200,
				activity: [[0, 19200, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			})
			diarEmit?.({
				type: 'batch',
				seq: 2,
				lo: 19200,
				hi: 48000,
				activity: [[20800, 48000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			})
			diarEmit?.({ type: 'error', message: 'Metal command buffer error' })
			diarClose?.({ code: 1011, intentional: false })
			await new Promise((r) => setTimeout(r, 30))

			assert.equal(diarConnectCount, 2)
			assert.ok(
				events.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.kind === 'diarization' &&
						e.entry.status === 'ok' &&
						e.entry.label.includes('重连'),
				),
			)
			assert.ok(
				events.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.kind === 'diarization' &&
						e.entry.status === 'error' &&
						e.entry.label.includes('断连'),
				),
			)

			// Emit 3 turns >= 2500ms to cover ok/conflict, null-skip, and error branches
			sttEmit?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Why was this shipped without testing?',
				startMs: 0,
				endMs: 2800,
			})
			sttEmit?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Second turn skipped by analyzer here.',
				startMs: 2900,
				endMs: 5600,
			})
			sttEmit?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Third turn hits analyzer error cleanly.',
				startMs: 5700,
				endMs: 8500,
			})
			await new Promise((r) => setTimeout(r, 60))

			// Decision 2 paralinguistics runs asynchronously during live recording (zero local GPU contention)
			const duringLive = vault.getMeeting(mtg.id)
			assert.equal(duringLive?.turns[0]?.speaker, '远端-1')
			assert.equal(duringLive?.turns[0]?.paralinguistics?.emotion, 'angry')

			// Verify speaker override on pre-reconnect '远端-1' never transfers to a post-reconnect stranger
			orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				currentSpeaker: '远端-1',
				targetSpeaker: 'Alice',
				scope: 'future_only',
			})
			// Feed post-reconnect audio (48_000..80_000) and emit fresh verifier seq=1 voice='远端-1'
			orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(32000).fill(1200))
			diarEmit?.({
				type: 'batch',
				seq: 1,
				lo: 48000,
				hi: 80000,
				activity: [[48000, 80000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			})
			// Emit synthetic turn inside 48_000..80_000 (3000..5000ms) -> must be scoped as '远端-2', NOT 'Alice'
			sttEmit?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Post reconnect stranger utterance.',
				startMs: 3100,
				endMs: 4900,
			})
			await Promise.resolve()
			const postReconnectTurn = vault
				.getMeeting(mtg.id)
				?.turns.find((t) => t.text.includes('Post reconnect stranger'))
			assert.equal(postReconnectTurn?.speaker, '远端-2')
			// Also verify reset_ok advances verifier epoch cleanly without reusing '远端-1' or '远端-2'
			diarEmit?.({ type: 'reset_ok' })
			orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(32000).fill(1200))
			diarEmit?.({
				type: 'batch',
				seq: 1,
				lo: 80000,
				hi: 112000,
				activity: [[80000, 112000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			})
			sttEmit?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Post reset stranger utterance.',
				startMs: 5100,
				endMs: 6900,
			})
			await Promise.resolve()
			const postResetTurn = vault
				.getMeeting(mtg.id)
				?.turns.find((t) => t.text.includes('Post reset stranger'))
			assert.equal(postResetTurn?.speaker, '远端-3')

			// Verify assignment revocation clears live interim caption & prevents override from targeting revoked voice
			sttEmit?.({
				type: 'hypothesis',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Live draft before revocation',
				startMs: 7000,
				endMs: 7500,
			})
			const interimBeforeRevoke = [...events].reverse().find((e) => e.type === 'transcript_interim')
			assert.equal(
				interimBeforeRevoke?.type === 'transcript_interim' ? interimBeforeRevoke.turn.speaker : '',
				'远端-3',
			)
			diarEmit?.({
				type: 'batch',
				seq: 2,
				lo: 112000,
				hi: 112000,
				activity: [],
				assignments: [['e0:s0', null]],
			})
			const interimAfterRevoke = [...events].reverse().find((e) => e.type === 'transcript_interim')
			assert.equal(
				interimAfterRevoke?.type === 'transcript_interim' ? interimAfterRevoke.turn.speaker : '',
				'远端',
			)

			// Consecutive live rename (远端-3 -> Alice -> Bob) resolves underlying voice key on THIS track ONLY,
			// never mutating an identically named speaker ('Alice') on the other track ('mic') (R3 #2 & R4 #2)
			orch.overrideLiveSpeaker(mtg.id, {
				track: 'mic',
				currentSpeaker: '我',
				targetSpeaker: 'Alice',
				scope: 'future_only',
			})
			orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				currentSpeaker: '远端-3',
				targetSpeaker: 'Alice',
				scope: 'future_only',
			})
			orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				currentSpeaker: 'Alice',
				targetSpeaker: 'Bob',
				scope: 'future_only',
			})
			orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(32000).fill(1200))
			diarEmit?.({
				type: 'batch',
				seq: 3,
				lo: 112000,
				hi: 144000,
				activity: [[112000, 144000, 'e0:s0']],
				assignments: [['e0:s0', '远端-1']],
			})
			sttEmit?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Consecutive rename verification turn.',
				startMs: 7100,
				endMs: 8900,
			})
			sttEmit?.({
				type: 'final',
				track: 'mic',
				speakerLabel: '我',
				text: 'Other track Alice must remain untouched.',
				startMs: 9000,
				endMs: 10500,
			})
			await Promise.resolve()
			const renamedTurn = vault
				.getMeeting(mtg.id)
				?.turns.find((t) => t.text.includes('Consecutive rename verification'))
			const micTurn = vault
				.getMeeting(mtg.id)
				?.turns.find((t) => t.text.includes('Other track Alice must remain untouched'))
			assert.equal(renamedTurn?.speaker, 'Bob')
			assert.equal(micTurn?.speaker, 'Alice')

			// Audio-Jev runs asynchronously AFTER endMeeting + notes.md without competing with live recording
			await orch.endMeeting(mtg.id)
			await new Promise((r) => setTimeout(r, 80))

			const updated = vault.getMeeting(mtg.id)
			assert.equal(updated?.turns[0]?.paralinguistics?.emotion, 'angry')
			assert.equal(updated?.turns[0]?.paralinguistics?.conflictScore, 0.91)
			const compacted = compactTurnsForPrompt(updated?.turns ?? [])
			assert.match(compacted, /tone=angry\(89%\) conflict=0\.91 hesitant=0\.74 urgent=0\.86/)
			assert.ok(
				events.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.kind === 'audio_jev' &&
						e.entry.label === '语气冲突预警',
				),
			)
			assert.ok(
				events.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.kind === 'audio_jev' &&
						e.entry.status === 'error',
				),
			)
		} finally {
			await orch?.closeAll()
			vault?.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('supports 3-state recording mode (dual/mic/remote) and live mid-meeting mode toggling', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-mode-'))
		let vault: WorkspaceVault | undefined
		let orch: MeetingOrchestrator | undefined
		let wss: WebSocketServer | undefined
		try {
			vault = new WorkspaceVault(dir)
			const mtg = vault.createMeeting({ title: '三态收音切换测试', mode: 'remote' })
			const tracksCreated: string[] = []
			const tracksClosed: string[] = []
			const pushedTracks: string[] = []
			const diarTracks: string[] = []
			const helperUrls: string[] = []
			const helperSockets: Array<{ close: () => void }> = []
			const server = new WebSocketServer({ port: 0 })
			wss = server
			server.on('connection', (ws, req) => {
				if (req.url) helperUrls.push(req.url)
				helperSockets.push(ws)
				ws.on('error', () => {})
			})
			await new Promise<void>((resolve) => server.once('listening', resolve))
			const helperPort = (server.address() as { port: number }).port

			const fakeStt: SttProvider = {
				id: 'fake-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				async createStreamSession(opts) {
					tracksCreated.push(opts.track)
					return {
						pushPcm(track) {
							pushedTracks.push(track)
						},
						commit() {},
						async close() {
							tracksClosed.push(opts.track)
						},
					}
				},
			}

			orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => fakeStt,
				getLlmProvider: () => new MockLlmProvider(),
				helperWsUrl: `ws://127.0.0.1:${helperPort}`,
				sttReconnectBaseMs: 25,
				getDiarizationClient: async ({ track }) => {
					diarTracks.push(track)
					return { pushPcm() {}, async flush() {}, async close() {}, isOpen: () => true }
				},
				periodicIntervalMs: 60_000,
			})

			await orch.startMeeting(mtg.id)
			await new Promise((r) => setTimeout(r, 40))
			assert.deepEqual(tracksCreated, ['remote'])
			assert.deepEqual(diarTracks, ['remote'])
			assert.equal(helperUrls[0], '/stream?mode=remote')

			// In remote-only mode, mic frames are ignored while remote frames pass through
			const sample = new Int16Array(320).fill(1000)
			orch.ingestPcmFrame(mtg.id, 'mic', sample)
			orch.ingestPcmFrame(mtg.id, 'remote', sample)
			assert.deepEqual(pushedTracks, ['remote'])

			// Live toggle remote -> dual (Mix) attaches mic stream and reconnects helper WS
			const dualDetail = await orch.setRecordingMode(mtg.id, 'dual')
			await new Promise((r) => setTimeout(r, 40))
			assert.equal(dualDetail.mode, 'dual')
			assert.deepEqual(tracksCreated, ['remote', 'mic'])
			assert.ok(helperUrls.includes('/stream?mode=dual'))
			orch.ingestPcmFrame(mtg.id, 'mic', sample)
			assert.deepEqual(pushedTracks, ['remote', 'mic'])

			// Live toggle dual -> mic closes remote stream, switches diarizer track, and reconnects helper WS
			const micDetail = await orch.setRecordingMode(mtg.id, 'mic')
			await new Promise((r) => setTimeout(r, 40))
			assert.equal(micDetail.mode, 'mic')
			assert.ok(tracksClosed.includes('remote'))
			assert.deepEqual(diarTracks, ['remote', 'mic'])
			assert.ok(helperUrls.includes('/stream?mode=mic'))
			orch.ingestPcmFrame(mtg.id, 'remote', sample)
			assert.deepEqual(pushedTracks, ['remote', 'mic'])

			// Unexpected helper WS drop while live auto-reconnects without losing the meeting
			const countBeforeDrop = helperUrls.length
			helperSockets[helperSockets.length - 1]?.close()
			await new Promise((r) => setTimeout(r, 80))
			assert.equal(helperUrls.length, countBeforeDrop + 1)
			assert.equal(helperUrls[helperUrls.length - 1], '/stream?mode=mic')

			// Pause + toggle mode while paused + resume seamlessly restores writers
			await orch.pauseMeeting(mtg.id)
			const pausedSwitch = await orch.setRecordingMode(mtg.id, 'dual')
			assert.equal(pausedSwitch.mode, 'dual')
			await orch.resumeMeeting(mtg.id)
			const ended = await orch.endMeeting(mtg.id)
			assert.equal(ended.status, 'completed')
		} finally {
			await orch?.closeAll()
			wss?.close()
			vault?.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('auto-reconnects dropped STT streams with buffered PCM replay, enforces idle warning/auto-end, and corrects speakers via AI tool & live override', async () => {
		assert.equal(parseClockToMs('11:52'), 712_000)
		assert.equal(parseClockToMs('1:02:03'), 3_723_000)
		assert.equal(parseClockToMs('invalid'), null)
		assert.equal(
			resolveTargetSpeakerDisplay('Xiaolin', [
				{
					id: 'ent-x',
					name: 'Xiaolin Quan',
					kind: 'person',
					aliases: ['Xiaolin'],
					speakerLabel: '远端-2',
				},
			]),
			'远端-2 (Xiaolin Quan)',
		)
		assert.equal(
			resolveTargetSpeakerDisplay('远端-2', [
				{
					id: 'ent-x',
					name: 'Xiaolin Quan',
					kind: 'person',
					aliases: [],
					speakerLabel: '远端-2',
				},
			]),
			'远端-2 (Xiaolin Quan)',
		)
		assert.equal(resolveTargetSpeakerDisplay('远端-2 (Xiaolin)', []), '远端-2 (Xiaolin)')
		assert.equal(resolveTargetSpeakerDisplay('   ', []), '')

		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-resilience-'))
		let vault: WorkspaceVault | null = null
		let orch: MeetingOrchestrator | null = null
		try {
			vault = new WorkspaceVault(dir)
			const events: LiveWsEvent[] = []
			let connectCount = 0
			let failNextConnect = false
			const onCloseByTrack: Partial<
				Record<
					'mic' | 'remote',
					(info: { code: number; reason: string; intentional: boolean }) => void
				>
			> = {}
			const onEventByTrack: Partial<Record<'mic' | 'remote', (ev: SttTranscriptEvent) => void>> = {}
			const replayedFramesBySession: number[] = []

			const flakyStt: SttProvider = {
				id: 'flaky-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				async createStreamSession(opts) {
					if (failNextConnect) {
						failNextConnect = false
						throw new Error('transient dial error')
					}
					const idx = connectCount++
					replayedFramesBySession[idx] = 0
					onCloseByTrack[opts.track] = opts.onClose
					onEventByTrack[opts.track] = opts.onEvent
					return {
						pushPcm() {
							replayedFramesBySession[idx] = (replayedFramesBySession[idx] ?? 0) + 1
						},
						commit() {},
						async close() {},
					}
				},
			}

			const speakerFixLlm: LlmProvider = {
				id: 'speaker-fix-llm',
				async generateText() {
					return '{"overview":"ok","decisions":[],"actions":[],"risks":[],"chapters":[]}'
				},
				async generateWithTools({ executeTool }) {
					const calls: LlmToolCall[] = [
						{
							id: 'sp-1',
							name: 'reassign_turn_speakers',
							arguments: {
								fromClock: '11:52',
								toClock: '12:30',
								fromSpeaker: '远端-1',
								toSpeaker: 'Xiaolin',
							},
						},
						{
							id: 'sp-2',
							name: 'reassign_turn_speakers',
							arguments: {
								turnIds: ['t-early'],
								toSpeaker: 'Gavin',
							},
						},
						{
							id: 'sp-3',
							name: 'reassign_turn_speakers',
							arguments: {
								fromTurnId: 't-late-1',
								toTurnId: 't-late-2',
								toSpeaker: 'Xiaolin',
							},
						},
						{
							id: 'sp-err1',
							name: 'reassign_turn_speakers',
							arguments: { toSpeaker: '' },
						},
						{
							id: 'sp-err2',
							name: 'reassign_turn_speakers',
							arguments: { toSpeaker: 'Xiaolin' },
						},
					]
					const results = []
					for (const c of calls) {
						results.push(await executeTool(c))
					}
					return { text: JSON.stringify(results), toolCalls: calls }
				},
			}

			orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => flakyStt,
				getLlmProvider: () => speakerFixLlm,
				onEvent: (ev) => events.push(ev),
				periodicIntervalMs: 60_000,
				sttReconnectBaseMs: 25,
				idleWarningMs: 150,
				idleAutoEndMs: 320,
				idleCheckIntervalMs: 25,
			})

			const mtg = vault.createMeeting({ title: 'Agent 协作分享', mode: 'dual' })
			vault.saveWorkspace(mtg.id, {
				...mtg.workspace,
				entities: [
					{
						id: 'ent-g',
						name: 'Gavin',
						kind: 'person',
						aliases: [],
						speakerLabel: '远端-1',
					},
					{
						id: 'ent-x',
						name: 'Xiaolin',
						kind: 'person',
						aliases: ['Xiaolin Quan'],
						speakerLabel: '远端-2',
					},
				],
			})
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-early',
				at: '01:00',
				track: 'remote',
				speaker: '远端-1',
				text: 'Gavin 开场介绍。',
				startMs: 60_000,
				endMs: 65_000,
				final: true,
			})
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-late-1',
				at: '11:52',
				track: 'remote',
				speaker: '远端-1 (Gavin)',
				text: '实际上这里是 Xiaolin 在分享。',
				startMs: 712_000,
				endMs: 720_000,
				final: true,
			})
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-late-2',
				at: '12:10',
				track: 'remote',
				speaker: '远端-1 (Gavin)',
				text: '继续讲 Agent 编排。',
				startMs: 730_000,
				endMs: 738_000,
				final: true,
			})

			await orch.startMeeting(mtg.id)
			assert.equal(connectCount, 2)

			// 1. Simulate 10-min Gemini disconnect on both remote & mic -> buffer PCM -> transient dial error -> auto-reconnect -> replay frames
			failNextConnect = true
			onCloseByTrack.remote?.({ code: 1011, reason: 'goAway', intentional: false })
			onCloseByTrack.mic?.({ code: 1006, reason: 'drop', intentional: false })
			const pcm = createTone(1600)
			orch.ingestPcmFrame(mtg.id, 'remote', pcm)
			orch.ingestPcmFrame(mtg.id, 'remote', pcm)
			orch.ingestPcmFrame(mtg.id, 'mic', pcm)
			await new Promise((r) => setTimeout(r, 120))
			assert.equal(connectCount, 4)
			assert.ok(replayedFramesBySession.some((count) => count >= 2))
			assert.ok(replayedFramesBySession.some((count) => count >= 1))
			assert.ok(
				events.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.kind === 'stt' &&
						e.entry.label.includes('已自动重连'),
				),
			)

			// 2. AI tool reassign_turn_speakers via annotation fixes turns >= 11:52 and specific turnIds
			await orch.submitAnnotation({
				meetingId: mtg.id,
				scope: 'transcript',
				targetId: 't-late-1',
				quote: 'Xiaolin',
				note: '11:52 之后全部改成 Xiaolin',
			})
			await new Promise((r) => setTimeout(r, 45))
			const afterTool = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(afterTool[0]?.speaker, '远端-1 (Gavin)')
			assert.equal(afterTool[1]?.speaker, '远端-2 (Xiaolin)')
			assert.equal(afterTool[2]?.speaker, '远端-2 (Xiaolin)')

			// 3. Manual live speaker override remaps active track + updates trailing contiguous run
			const overrideRes = orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				currentSpeaker: '远端-2 (Xiaolin)',
				targetSpeaker: 'Xiaolin Quan',
				applyToRecentRun: true,
			})
			assert.equal(overrideRes.targetSpeaker, '远端-2 (Xiaolin)')

			// Override to a brand-new speaker updates trailing contiguous run (2 turns)
			const renameRes = orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				targetSpeaker: 'Alex',
				applyToRecentRun: true,
			})
			assert.equal(renameRes.updatedCount, 2)
			assert.equal(renameRes.targetSpeaker, 'Alex')

			// Override with applyToRecentRun: false updates future mapping only without changing history
			const futureOnlyRes = orch.overrideLiveSpeaker(mtg.id, {
				track: 'mic',
				targetSpeaker: '我 (Host)',
				applyToRecentRun: false,
			})
			assert.equal(futureOnlyRes.updatedCount, 0)
			assert.throws(
				() => orch?.overrideLiveSpeaker('missing-id', { track: 'remote', targetSpeaker: 'X' }),
				/Meeting not found/,
			)
			assert.throws(
				() => orch?.overrideLiveSpeaker(mtg.id, { track: 'remote', targetSpeaker: '   ' }),
				/Target speaker is required/,
			)

			// New STT final after override inherits overridden speaker
			onEventByTrack.remote?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: '重连后继续转录。',
				startMs: 740_000,
				endMs: 745_000,
			})
			onEventByTrack.mic?.({
				type: 'final',
				track: 'mic',
				speakerLabel: '我',
				text: '本地补充说明。',
				startMs: 746_000,
				endMs: 749_000,
			})
			await Promise.resolve()
			const turnsAfterLive = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(turnsAfterLive[turnsAfterLive.length - 2]?.speaker, 'Alex')
			assert.equal(turnsAfterLive[turnsAfterLive.length - 1]?.speaker, '我 (Host)')

			// 4. Idle warning -> keepAlive clears warning -> next idle window auto-ends meeting
			events.length = 0
			assert.equal(orch.keepAliveMeeting(mtg.id), true)
			await new Promise((r) => setTimeout(r, 195))
			assert.ok(events.some((e) => e.type === 'idle_warning' && e.meetingId === mtg.id))
			assert.equal(orch.keepAliveMeeting(mtg.id), true)
			assert.ok(events.some((e) => e.type === 'idle_cleared' && e.meetingId === mtg.id))

			await new Promise((r) => setTimeout(r, 380))
			assert.ok(
				events.some(
					(e) =>
						e.type === 'meeting_auto_ended' &&
						e.meetingId === mtg.id &&
						e.reason === 'idle_timeout',
				),
			)

			// 5. Post-meeting speaker override auto-matches People Directory, supports all_matching & single_turn
			const qf = vault.upsertPerson({
				name: 'Qiongfang Zhang',
				aliases: ['Qiongfang'],
				title: 'PGEM',
			}).person
			const zheng = vault.upsertPerson({
				name: 'Zheng Li',
				aliases: ['我'],
				title: 'EM',
			}).person

			// Auto-match by first name without explicit personId on completed meeting (default scope: all_matching)
			const autoLinked = orch.overrideLiveSpeaker(mtg.id, {
				track: 'remote',
				currentSpeaker: 'Alex',
				targetSpeaker: 'Qiongfang',
			})
			assert.equal(autoLinked.matchedPerson?.id, qf.id)
			assert.equal(autoLinked.targetSpeaker, 'Qiongfang Zhang')
			assert.ok(autoLinked.updatedCount >= 1)
			assert.ok(autoLinked.meeting.attendees?.some((a) => a.personId === qf.id))

			// Preserves slot prefix when currentSpeaker has a remote slot
			const firstTurn = vault.getMeeting(mtg.id)?.turns[0]
			assert.ok(firstTurn)
			const singleUpdated = orch.overrideLiveSpeaker(mtg.id, {
				track: firstTurn.track,
				currentSpeaker: firstTurn.speaker,
				targetSpeaker: 'Qiongfang',
				scope: 'single_turn',
				turnId: firstTurn.id,
			})
			assert.equal(singleUpdated.updatedCount, 1)
			assert.equal(singleUpdated.targetSpeaker, '远端-1 (Qiongfang Zhang)')

			// Self slot "我" keeps display "我" while auto-linking Zheng Li into attendees
			const micSelf = orch.overrideLiveSpeaker(mtg.id, {
				track: 'mic',
				currentSpeaker: '我 (Host)',
				targetSpeaker: '我',
				scope: 'all_matching',
			})
			assert.equal(micSelf.targetSpeaker, '我')
			assert.equal(micSelf.matchedPerson?.id, zheng.id)
			assert.ok(micSelf.meeting.attendees?.some((a) => a.personId === zheng.id))
			assert.equal(vault.getMeeting(mtg.id)?.status, 'completed')
			assert.equal(orch.keepAliveMeeting(mtg.id), false)

			// 5. Exhausted reconnect retries emit error telemetry and stop cleanly
			const failingSttOrch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => ({
					id: 'always-fail-reconnect',
					capabilities: {
						supportsStreaming: true,
						supportsDiarization: false,
						supportsHotwords: false,
						supportedLanguages: ['zh'],
					},
					async createStreamSession(opts) {
						if (connectCount > 100) throw new Error('hard fail')
						connectCount += 100
						onCloseByTrack.remote = opts.onClose
						return { pushPcm() {}, commit() {}, async close() {} }
					},
				}),
				getLlmProvider: () => new MockLlmProvider(),
				onEvent: (ev) => events.push(ev),
				periodicIntervalMs: 60_000,
				sttReconnectBaseMs: 10,
				maxSttReconnectAttempts: 2,
				idleWarningMs: 0,
				idleAutoEndMs: 0,
			})
			const mtg2 = vault.createMeeting({ title: '重连上限验证', mode: 'remote' })
			await failingSttOrch.startMeeting(mtg2.id)
			onCloseByTrack.remote?.({ code: 1006, reason: 'down', intentional: false })
			await new Promise((r) => setTimeout(r, 90))
			assert.ok(
				events.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.kind === 'stt' &&
						e.entry.status === 'error' &&
						e.entry.label.includes('重连次数已耗尽'),
				),
			)
			await failingSttOrch.discardMeeting(mtg2.id)
			await failingSttOrch.closeAll()
		} finally {
			await orch?.closeAll()
			vault?.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('switches workspace, copilot, and post-meeting AI prompts to English when UI locale is en', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-en-locale-'))
		try {
			const vault = new WorkspaceVault(dir)
			const capturedToolSystemPrompts: string[] = []
			const capturedTextSystemPrompts: string[] = []
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => ({
					id: 'spy-llm',
					async generateText(req) {
						capturedTextSystemPrompts.push(req.systemPrompt)
						if (req.systemPrompt.includes('Synthesize post-meeting notes')) {
							return JSON.stringify({
								title: 'Architecture Sync',
								overview: 'Aligned on bilingual AI output.',
								decisions: ['Output English when UI locale is English'],
								actions: [],
								risks: [],
								chapters: [{ at: 0, label: 'Overview' }],
							})
						}
						return 'English copilot reply'
					},
					async generateWithTools(req) {
						capturedToolSystemPrompts.push(req.systemPrompt)
						if (req.systemPrompt.includes('meeting copilot')) {
							return { text: 'English copilot reply', toolCalls: [] }
						}
						return { text: 'ok', toolCalls: [] }
					},
				}),
				getUiLocale: () => 'en',
				periodicIntervalMs: 60_000,
			})

			const mtg = vault.createMeeting({ title: 'English Sync', scene: '技术评审', mode: 'dual' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-1',
				track: 'remote',
				speaker: 'Alice',
				at: '00:00:05',
				startMs: 0,
				endMs: 5000,
				text: 'Let us ship the English UI mode today.',
				final: true,
			})

			await orch.runWorkspaceJob(mtg.id)
			assert.equal(capturedToolSystemPrompts.length, 1)
			assert.match(capturedToolSystemPrompts[0] ?? '', /in concise, natural English/)

			const copilotAns = await orch.askCopilot(mtg.id, 'What did Alice say?')
			assert.equal(copilotAns, 'English copilot reply')
			assert.ok(capturedToolSystemPrompts.some((p) => p.includes('Answer concisely in English')))

			await orch.startMeeting(mtg.id)
			const ended = await orch.endMeeting(mtg.id)
			assert.equal(ended.notes?.overview, 'Aligned on bilingual AI output.')
			assert.ok(
				capturedTextSystemPrompts.some((p) =>
					p.includes('Output all prose in concise, natural English'),
				),
			)

			// Regenerate post-meeting notes with custom focus instruction
			const regenerated = await orch.regeneratePostMeetingNotes(mtg.id, 'Executive one-pager')
			assert.equal(regenerated.notes.overview, 'Aligned on bilingual AI output.')

			// Cross-meeting Vault AI (persistent thread, scoped & unscoped) returns cited meetings
			const vaultReply = await orch.sendVaultAiMessage({
				question: 'What was decided?',
				scope: { meetingIds: [mtg.id] },
			})
			assert.equal(vaultReply.assistantMessage.content, 'ok')
			assert.equal(vaultReply.assistantMessage.citations.length, 1)
			assert.equal(vaultReply.assistantMessage.citations[0]?.meetingId, mtg.id)
			const vaultUnscoped = await orch.sendVaultAiMessage({
				threadId: vaultReply.thread.id,
				question: 'English Sync',
				scope: { meetingIds: [] },
			})
			assert.equal(vaultUnscoped.thread.messages.length, 4)
			assert.equal(vaultUnscoped.assistantMessage.citations.length, 1)
			assert.ok(capturedToolSystemPrompts.some((p) => p.includes('You are Rosō Vault AI')))

			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('manages Gemini 4 Live Translate lifecycle, PCM routing, hot-swap, flush, mute/volume, pause/resume, and helper playback', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-lt-'))
		try {
			const vault = new WorkspaceVault(dir)
			vault.setGlossary(['Rosō', 'Magpie'])

			// Mock macOS helper WS that records binary playback commands sent by daemon
			const helperPkts: Buffer[] = []
			const helperWss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
			await once(helperWss, 'listening')
			helperWss.on('connection', (ws) => {
				ws.on('message', (data, isBinary) => {
					if (isBinary) {
						helperPkts.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
					}
				})
			})
			const helperAddr = helperWss.address()
			assert.ok(helperAddr && typeof helperAddr !== 'string')

			const createdStreams: Array<{
				profile: string
				targetLanguage: string
				voiceName: string
				glossary: readonly string[]
				callbacks: LiveTranslateStreamCallbacks
				sentFrames: Int16Array[]
				closed: boolean
			}> = []
			const browserAudioChunks: Array<{ meetingId: string; samples: number; rate: number }> = []
			const events: LiveWsEvent[] = []

			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => new MockLlmProvider(),
				helperWsUrl: `ws://127.0.0.1:${helperAddr.port}`,
				isHelperPlaybackAvailable: () => true,
				getLiveTranslateDefaults: () => ({
					enabledByDefault: false,
					baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
					apiKey: '',
					profile: 'gemini-4-live-translate',
					voiceName: 'Charon',
					targetLanguage: 'zh-CN',
					sourceTrack: 'remote',
					outputRoute: 'auto',
					volume: 1,
					useGlossary: true,
				}),
				createLiveTranslateSession: (input): LiveTranslateStreamSession => {
					const rec = {
						profile: input.profile,
						targetLanguage: input.targetLanguage,
						voiceName: input.voiceName,
						glossary: input.glossary,
						callbacks: input.callbacks,
						sentFrames: [] as Int16Array[],
						closed: false,
					}
					createdStreams.push(rec)
					return {
						get ready() {
							return !rec.closed
						},
						sendPcm16(pcm) {
							rec.sentFrames.push(new Int16Array(pcm))
						},
						endAudioStream() {},
						close() {
							rec.closed = true
						},
					}
				},
				onLiveTranslateAudio: (meetingId, pcm16, sampleRate) => {
					browserAudioChunks.push({ meetingId, samples: pcm16.length, rate: sampleRate })
				},
				onEvent: (ev) => events.push(ev),
				periodicIntervalMs: 60_000,
				sttReconnectBaseMs: 20,
			})

			const mtg = vault.createMeeting({ title: 'Cross-Lang Sync', scene: '技术评审', mode: 'dual' })
			await orch.startMeeting(mtg.id)
			await new Promise((r) => setTimeout(r, 40))

			assert.equal(orch.getLiveTranslateState(mtg.id)?.enabled, false)
			assert.equal(orch.listLiveTranslateStates().length, 1)

			// Enable live translate (auto routes to echo-free macOS helper in dual mode)
			const enabled = orch.updateMeetingLiveTranslate(mtg.id, { enabled: true })
			assert.equal(enabled.enabled, true)
			assert.equal(enabled.activeOutputRoute, 'helper')
			assert.equal(createdStreams.length, 1)
			assert.deepEqual(createdStreams[0]?.glossary, ['Rosō', 'Magpie'])

			// Simulate setupComplete + remote PCM + downlink audio (idle filler ignored, voiced forwarded to helper)
			createdStreams[0]?.callbacks.onReady?.()
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(320))
			assert.equal(createdStreams[0]?.sentFrames.length, 0)
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(320))
			assert.equal(createdStreams[0]?.sentFrames.length, 1)

			createdStreams[0]?.callbacks.onInputTranscript?.('Hello team', false)
			createdStreams[0]?.callbacks.onOutputTranscript?.('大家好', false)
			createdStreams[0]?.callbacks.onAudio?.(new Int16Array([0, 1, -2, 0]), 24000)
			createdStreams[0]?.callbacks.onAudio?.(new Int16Array([3000, -3200, 1800, -1500]), 24000)
			await new Promise((r) => setTimeout(r, 30))
			assert.ok(helperPkts.some((p) => p[0] === 0x10))
			assert.equal(browserAudioChunks.length, 0)
			assert.equal(orch.getLiveTranslateState(mtg.id)?.translatedText, '大家好')

			// Switch to browser output without reconnecting Gemini stream
			const browserState = orch.updateMeetingLiveTranslate(mtg.id, {
				outputRoute: 'browser',
				volume: 0.8,
			})
			assert.equal(browserState.activeOutputRoute, 'browser')
			assert.equal(createdStreams.length, 1)
			createdStreams[0]?.callbacks.onAudio?.(new Int16Array([3000, -3000]), 24000)
			assert.equal(browserAudioChunks.length, 1)

			// Mute suppresses audio output without reconnecting
			orch.updateMeetingLiveTranslate(mtg.id, { muted: true })
			createdStreams[0]?.callbacks.onAudio?.(new Int16Array([3000, -3000]), 24000)
			assert.equal(browserAudioChunks.length, 1)
			orch.updateMeetingLiveTranslate(mtg.id, { muted: false })

			// Hot-swap language + profile + sourceTrack = both -> mixes mic & remote
			const swapped = orch.updateMeetingLiveTranslate(mtg.id, {
				targetLanguage: 'en',
				profile: 'gemini-4-live-translate-native',
				voiceName: 'Puck',
				sourceTrack: 'both',
			})
			assert.equal(swapped.targetLanguage, 'en')
			assert.equal(createdStreams.length, 2)
			assert.equal(createdStreams[0]?.closed, true)
			createdStreams[1]?.callbacks.onReady?.()
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(320))
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(320))
			assert.equal(createdStreams[1]?.sentFrames.length, 1)

			// Flush emits live_translate_flush
			orch.flushLiveTranslate(mtg.id)
			assert.ok(events.some((e) => e.type === 'live_translate_flush' && e.meetingId === mtg.id))

			// turnComplete clears streaming caption buffer
			createdStreams[1]?.callbacks.onTurnComplete?.()
			assert.equal(orch.getLiveTranslateState(mtg.id)?.translatedText, '')

			// Unexpected close triggers auto-reconnect
			createdStreams[1]?.callbacks.onClose?.({
				code: 1011,
				reason: 'transient drop',
				intentional: false,
			})
			await new Promise((r) => setTimeout(r, 60))
			assert.equal(createdStreams.length, 3)

			// Error callback marks error state cleanly
			createdStreams[2]?.callbacks.onError?.(new Error('quota hit'))
			assert.equal(orch.getLiveTranslateState(mtg.id)?.phase, 'error')

			// Pause tears down stream, resume re-opens it
			await orch.pauseMeeting(mtg.id)
			assert.equal(orch.getLiveTranslateState(mtg.id)?.phase, 'paused')
			await orch.resumeMeeting(mtg.id)
			assert.equal(createdStreams.length, 4)

			// Switching to mic-only recording auto-adapts effectiveSourceTrack to mic
			await orch.setRecordingMode(mtg.id, 'mic')
			assert.equal(orch.getLiveTranslateState(mtg.id)?.effectiveSourceTrack, 'mic')

			// Disable cleanly
			const disabled = orch.updateMeetingLiveTranslate(mtg.id, { enabled: false })
			assert.equal(disabled.enabled, false)
			assert.equal(disabled.phase, 'off')

			await orch.closeAll()
			helperWss.close()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('handles Live Translate edge cases: enabledByDefault, factory error, missing factory, reconnect exhaustion, and single-side both-track flush', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-lt-edge-'))
		try {
			const vault = new WorkspaceVault(dir)

			// 1. Missing factory surfaces error state cleanly
			const noFactory = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => new MockLlmProvider(),
				getLiveTranslateDefaults: () => ({
					enabledByDefault: true,
					baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
					apiKey: '',
					profile: 'gemini-4-live-translate',
					voiceName: 'Charon',
					targetLanguage: 'zh-CN',
					sourceTrack: 'both',
					outputRoute: 'helper',
					volume: 1,
					useGlossary: false,
				}),
				periodicIntervalMs: 60_000,
			})
			const m1 = vault.createMeeting({ title: 'No Factory', scene: '技术评审', mode: 'dual' })
			await noFactory.startMeeting(m1.id)
			const s1 = noFactory.getLiveTranslateState(m1.id)
			assert.equal(s1?.phase, 'error')
			assert.equal(s1?.activeOutputRoute, 'browser')
			assert.throws(() => noFactory.flushLiveTranslate('missing'))
			assert.throws(() => noFactory.updateMeetingLiveTranslate('missing', { enabled: true }))
			await noFactory.pauseMeeting(m1.id)
			const pausedPatch = noFactory.updateMeetingLiveTranslate(m1.id, {
				enabled: true,
				targetLanguage: 'ja',
			})
			assert.equal(pausedPatch.phase, 'paused')
			await noFactory.closeAll()

			// 2. Throwing factory + reconnect exhaustion + single-side both-track drain
			let shouldThrow = true
			const sent: Int16Array[] = []
			const callbacksList: LiveTranslateStreamCallbacks[] = []
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => new MockLlmProvider(),
				sttReconnectBaseMs: 10,
				periodicIntervalMs: 60_000,
				createLiveTranslateSession: ({ callbacks }) => {
					if (shouldThrow) {
						shouldThrow = false
						throw new Error('Missing Gemini Key')
					}
					callbacksList.push(callbacks)
					return {
						ready: true,
						sendPcm16(pcm) {
							sent.push(pcm)
						},
						endAudioStream() {},
						close() {},
					}
				},
			})

			const m2 = vault.createMeeting({ title: 'Edge Cases', scene: '技术评审', mode: 'dual' })
			await orch.startMeeting(m2.id)
			const errState = orch.updateMeetingLiveTranslate(m2.id, { enabled: true })
			assert.equal(errState.phase, 'error')
			assert.match(errState.error ?? '', /Missing Gemini Key/)

			// Retry succeeds, exercise single-side drain in 'both' mode for both mic & remote
			orch.updateMeetingLiveTranslate(m2.id, { enabled: false })
			orch.updateMeetingLiveTranslate(m2.id, { enabled: true, sourceTrack: 'both' })
			callbacksList[0]?.onReady?.()
			for (let i = 0; i < 5; i++) orch.ingestPcmFrame(m2.id, 'mic', createTone(160))
			for (let i = 0; i < 5; i++) orch.ingestPcmFrame(m2.id, 'remote', createTone(160))
			assert.ok(sent.length >= 2)

			// Exhaust 4 reconnect attempts -> error state
			for (let i = 0; i < 5; i++) {
				const cb = callbacksList[callbacksList.length - 1]
				cb?.onClose?.({ code: 1006, reason: 'dropped', intentional: false })
				await new Promise((r) => setTimeout(r, 95))
			}
			assert.equal(orch.getLiveTranslateState(m2.id)?.phase, 'error')

			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('suppresses cross-track acoustic bleed in dual mode while preserving double-talk and mic mode', async () => {
		const remoteTurns = [
			{ text: '请大家看一下第三季度交付时间表', startMs: 1000, endMs: 4000 },
			{ text: '下周二之前完成联调验收', startMs: 4200, endMs: 6500 },
		]

		// 1. Pure unit checks for isCrossTrackEcho
		assert.equal(isCrossTrackEcho('，。', 1200, 2000, remoteTurns), false)
		assert.equal(isCrossTrackEcho('请大家看一下第三季度交付时间表', 1300, 3800, remoteTurns), true)
		assert.equal(isCrossTrackEcho('看一下第三季度交付', 1500, 3200, remoteTurns), true)
		assert.equal(isCrossTrackEcho('第三季度交付时间表下周二之前', 3600, 5200, remoteTurns), true)
		assert.equal(
			isCrossTrackEcho('请大家看一下第三季度交付时间表现场版', 1100, 3900, remoteTurns),
			true,
		)
		assert.equal(
			isCrossTrackEcho('我们这边也确认一下周二的接口变更', 1200, 3900, remoteTurns),
			false,
		)
		assert.equal(isCrossTrackEcho('好的', 1200, 2000, remoteTurns), false)
		assert.equal(
			isCrossTrackEcho('请大家看一下第三季度交付时间表', 20_000, 22_000, remoteTurns, {
				text: '请大家看一下第三季度',
				updatedAtMs: 5000,
				nowMs: 9000,
			}),
			false,
		)
		assert.equal(
			isCrossTrackEcho('下周二之前完成联调验收并发布', 6200, 7200, remoteTurns, {
				text: '并发布上线',
				updatedAtMs: 6500,
				nowMs: 7000,
			}),
			true,
		)

		// 2. Live orchestrator suppression (interim + final) and telemetry
		const dir = mkdtempSync(join(tmpdir(), 'roso-echo-guard-'))
		try {
			const vault = new WorkspaceVault(dir)
			let emitMic: ((ev: SttTranscriptEvent) => void) | undefined
			let emitRemote: ((ev: SttTranscriptEvent) => void) | undefined
			const fakeStt: SttProvider = {
				id: 'echo-test-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['zh'],
				},
				async createStreamSession(opts) {
					if (opts.track === 'mic') emitMic = opts.onEvent
					else emitRemote = opts.onEvent
					return { pushPcm() {}, commit() {}, async close() {} }
				},
			}

			const events: LiveWsEvent[] = []
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => fakeStt,
				getLlmProvider: () => new MockLlmProvider(),
				onEvent: (ev) => events.push(ev),
				periodicIntervalMs: 60_000,
			})

			const m = vault.createMeeting({ title: '外放回声抑制测试', scene: '周会', mode: 'dual' })
			await orch.startMeeting(m.id)

			emitRemote?.({
				type: 'interim',
				track: 'remote',
				speakerLabel: '远端',
				text: '今天主要同步一下架构',
				startMs: 800,
				endMs: 1800,
			})
			// Interim mic bleed matching remote interim -> suppressed
			emitMic?.({
				type: 'interim',
				track: 'mic',
				speakerLabel: '我',
				text: '今天主要同步一下架构',
				startMs: 900,
				endMs: 1850,
			})
			assert.equal(
				events.some((e) => e.type === 'transcript_interim' && e.turn.track === 'mic'),
				false,
			)

			// Final remote turn, followed by slightly mangled mic echo -> suppressed + telemetry
			emitRemote?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: '今天主要同步一下架构升级方案和排期。',
				startMs: 800,
				endMs: 2800,
			})
			emitMic?.({
				type: 'final',
				track: 'mic',
				speakerLabel: '我',
				text: '今天主要同步一下架构升级方案',
				startMs: 920,
				endMs: 2700,
			})

			// Double-talk: near-end distinct speech passes through cleanly
			emitMic?.({
				type: 'final',
				track: 'mic',
				speakerLabel: '我',
				text: '我这边补充一下客户端的兼容性问题。',
				startMs: 1500,
				endMs: 3200,
			})
			await Promise.resolve()

			const saved = vault.getMeeting(m.id)
			assert.ok(saved)
			assert.equal(saved.turns.length, 2)
			assert.equal(saved.turns[0]?.track, 'remote')
			assert.equal(saved.turns[1]?.track, 'mic')
			assert.match(saved.turns[1]?.text ?? '', /兼容性问题/)
			assert.ok(
				events.some((e) => e.type === 'telemetry_event' && e.entry.label === '已抑制外放回声'),
			)

			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('admits live delta streams through NLE TrackCapture and gates Audio-Jev by duration and text length', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-seg-regress-'))
		try {
			const vault = new WorkspaceVault(dir)
			let emitMic: ((ev: SttTranscriptEvent) => void) | undefined
			let emitRemote: ((ev: SttTranscriptEvent) => void) | undefined
			const fakeStt: SttProvider = {
				id: 'seg-regress-stt',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: false,
					supportedLanguages: ['en', 'zh'],
				},
				async createStreamSession(opts) {
					if (opts.track === 'mic') emitMic = opts.onEvent
					else emitRemote = opts.onEvent
					return {
						pushPcm() {},
						commit() {},
						async close() {},
					}
				},
			}

			const audioJevTracks: Array<'mic' | 'remote'> = []
			const orch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => fakeStt,
				getLlmProvider: () => new MockLlmProvider(),
				analyzeTurnParalinguistics: async ({ track }) => {
					audioJevTracks.push(track)
					return {
						emotion: 'calm',
						emotionLabel: 'Calm / Neutral',
						emotionConfidence: 0.9,
						conflictScore: 0.1,
						hesitationScore: 0.1,
						urgencyScore: 0.1,
					}
				},
				onEvent: () => {},
				periodicIntervalMs: 60_000,
			})

			const m = vault.createMeeting({
				title: '实时入轨与声学过滤回归',
				scene: '周会',
				mode: 'dual',
			})
			await orch.startMeeting(m.id)

			for (let i = 0; i < 30; i++) {
				orch.ingestPcmFrame(m.id, 'remote', createTone(1600))
				orch.ingestPcmFrame(m.id, 'mic', createTone(1600))
			}
			emitRemote?.({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'We migrated the Messages API so latency dropped across every tier.',
				startMs: 0,
				endMs: 3000,
			})
			for (let i = 0; i < 22; i++) {
				orch.ingestPcmFrame(m.id, 'remote', new Int16Array(1600).fill(0))
			}

			// Short backchannel (< 2.5s / < 8 chars) skips Audio-Jev cleanly
			emitMic?.({
				type: 'final',
				track: 'mic',
				speakerLabel: '我',
				text: '嗯嗯好的',
				startMs: 0,
				endMs: 1200,
			})

			await new Promise((r) => setTimeout(r, 40))

			const saved = vault.getMeeting(m.id)
			assert.ok(saved)
			const remoteTurns = saved.turns.filter((t) => t.track === 'remote')
			assert.equal(remoteTurns.length, 1)
			assert.equal(
				remoteTurns[0]?.text,
				'We migrated the Messages API so latency dropped across every tier.',
			)
			assert.equal(remoteTurns[0]?.speaker, '远端')
			const timeline = vault.loadMeetingTimeline(m.id)
			assert.ok(timeline.blocks.some((b) => b.track === 'remote'))
			assert.ok(timeline.clips.some((c) => c.track === 'remote' && c.kind === 'cut.auto'))

			// Decision 2 paralinguistics runs live with duration/text gating (long remote analyzed, short mic skipped)
			await new Promise((r) => setTimeout(r, 60))
			assert.ok(audioJevTracks.includes('remote'))
			assert.equal(audioJevTracks.includes('mic'), false)

			await orch.endMeeting(m.id)
			await orch.closeAll()
			vault.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('records per-meeting API usage across streaming STT, workspace, notes, copilot, and stats aggregation', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-usage-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => new MockLlmProvider(),
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 5000,
		})

		try {
			const mtg = vault.createMeeting({
				title: 'Usage Tracking Sync',
				scene: '技术评审',
				mode: 'dual',
			})
			await orch.startMeeting(mtg.id)
			const pcm = new Int16Array(1600).fill(1800)
			orch.ingestPcmFrame(mtg.id, 'mic', pcm)
			orch.ingestPcmFrame(mtg.id, 'remote', pcm)
			await orch.askCopilot(mtg.id, '总结重点')
			await orch.endMeeting(mtg.id)

			const usage = vault.getMeetingUsage(mtg.id)
			assert.ok(usage)
			assert.ok(usage.totals.requests >= 4)
			assert.ok(usage.totals.totalTokens > 0)
			assert.ok(usage.totals.audioMs >= 200)
			const cats = new Set(usage.byCategory.map((c) => c.category))
			assert.equal(cats.has('stt_stream'), true)
			assert.equal(cats.has('llm_copilot'), true)
			assert.equal(cats.has('llm_workspace'), true)
			assert.equal(cats.has('llm_notes'), true)
			assert.ok(events.some((e) => e.type === 'usage_updated' && e.meetingId === mtg.id))

			const wsStats = vault.getWorkspaceUsageStats({ range: 'all' })
			assert.equal(wsStats.overview.meetingsCount, 1)
			assert.ok(wsStats.overview.requests >= 4)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('detects farewell wrap-up with silence gating, handles speech/keep-alive cancellation, and auto-ends with summary', async () => {
		// 1. Pure farewell cue helper
		assert.equal(hasFarewellSignal([]), false)
		assert.equal(hasFarewellSignal([{ text: '   ' }]), false)
		assert.equal(hasFarewellSignal([{ text: '我们接下来讨论一下数据库分片方案。' }]), false)
		assert.equal(hasFarewellSignal([{ text: '好了今天就到这里，大家拜拜！' }]), true)
		assert.equal(hasFarewellSignal([{ text: 'Thanks everyone, that is a wrap, bye!' }]), true)
		// Mid-monologue mention buried >100 chars before the end does not false-trigger
		const longMidMention = `他说拜拜以后我们又聊了整整半小时关于服务治理、监控告警、灰度和回滚演练的全部具体实施方案以及下个月的性能压测指标，请大家继续看第三页的详细架构图和接口清单以及全链路压测报告。`
		assert.equal(hasFarewellSignal([{ text: longMidMention }]), false)

		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-ai-autoend-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let emitRemote: ((ev: SttTranscriptEvent) => void) | undefined
		const fakeStt: SttProvider = {
			id: 'farewell-stt',
			capabilities: {
				supportsStreaming: true,
				supportsDiarization: false,
				supportsHotwords: false,
				supportedLanguages: ['zh', 'en'],
			},
			async createStreamSession(opts) {
				if (opts.track === 'remote') emitRemote = opts.onEvent
				return { pushPcm() {}, commit() {}, async close() {} }
			},
		}

		let llmMode: 'low_conf' | 'normal' | 'duplicate' = 'low_conf'
		const toolResults: Array<{ name: string; result: unknown }> = []
		const customLlm: LlmProvider = {
			id: 'farewell-llm',
			async generateText() {
				return JSON.stringify({
					title: 'AI 自动结束总结定稿',
					tags: [],
					overview: '会议在参会者道别并静默后由 AI 自动结束并总结。',
					decisions: ['完成本轮评审'],
					actions: [],
					risks: [],
					slides: [],
				})
			},
			async generateWithTools({ executeTool }) {
				if (llmMode === 'low_conf') {
					const call: LlmToolCall = {
						id: 'tc-low',
						name: 'suggest_end_meeting',
						arguments: { reason: '不确定是否结束', confidence: 0.4 },
					}
					toolResults.push({ name: call.name, result: await executeTool(call) })
					return { text: 'low conf', toolCalls: [call] }
				}
				const call: LlmToolCall = {
					id: 'tc-end-1',
					name: 'suggest_end_meeting',
					arguments: { reason: '参会者已说拜拜并宣布散会', confidence: 0.95 },
				}
				toolResults.push({ name: call.name, result: await executeTool(call) })
				if (llmMode === 'duplicate') {
					const dup: LlmToolCall = {
						id: 'tc-end-2',
						name: 'suggest_end_meeting',
						arguments: { reason: '重复提醒', confidence: 0.9 },
					}
					toolResults.push({ name: dup.name, result: await executeTool(dup) })
					return { text: 'dup', toolCalls: [call, dup] }
				}
				return { text: 'end suggested', toolCalls: [call] }
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => fakeStt,
			getLlmProvider: () => customLlm,
			onEvent: (ev) => events.push(ev),
			firstTickDelayMs: 60_000,
			periodicIntervalMs: 60_000,
			idleWarningMs: 0,
			aiEndSilenceMs: 120,
			aiAutoEndCountdownMs: 260,
			aiAutoEndCooldownMs: 400,
		})

		try {
			const mtg = vault.createMeeting({ title: 'AI 自动结束测试', scene: '周会', mode: 'remote' })
			await orch.startMeeting(mtg.id)

			// 2. Low-confidence tool call is ignored cleanly
			emitRemote?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端-1',
				text: '先同步一下背景。',
				startMs: 500,
				endMs: 1500,
			})
			orch.scheduleWorkspaceTick(mtg.id)
			await new Promise((r) => setTimeout(r, 40))
			assert.deepEqual(toolResults[0]?.result, { ok: false, skipped: 'low_confidence' })
			assert.equal(orch.listActiveAutoEndPrompts().length, 0)

			// 3. Tool called while still active (silentMs < aiEndSilenceMs) waits for silence, then opens prompt
			llmMode = 'normal'
			emitRemote?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端-1',
				text: '那我们今天就聊到这里，大家拜拜！',
				startMs: 2000,
				endMs: 3600,
			})
			orch.scheduleWorkspaceTick(mtg.id)
			await new Promise((r) => setTimeout(r, 30))
			assert.deepEqual(toolResults[1]?.result, { ok: true, status: 'waiting_for_silence' })
			assert.equal(
				events.some((e) => e.type === 'auto_end_prompt'),
				false,
			)

			// Wait for silence threshold (120ms) -> prompt opens automatically
			await new Promise((r) => setTimeout(r, 170))
			const prompts1 = events.filter((e) => e.type === 'auto_end_prompt')
			assert.equal(prompts1.length, 1)
			assert.equal(orch.listActiveAutoEndPrompts().length, 1)

			// 4. Voiced speech during countdown (>= 4 frames) cancels auto-end prompt cleanly
			for (let i = 0; i < 4; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(1600))
			}
			assert.equal(orch.listActiveAutoEndPrompts().length, 0)
			assert.ok(events.some((e) => e.type === 'auto_end_cleared'))

			// 5. After silence elapses again, duplicate tool call returns prompt_opened then prompt_already_open
			llmMode = 'duplicate'
			await new Promise((r) => setTimeout(r, 160))
			orch.scheduleWorkspaceTick(mtg.id)
			await new Promise((r) => setTimeout(r, 40))
			const dupResults = toolResults.slice(-2).map((r) => r.result)
			assert.equal((dupResults[0] as { status?: string })?.status, 'prompt_opened')
			assert.deepEqual(dupResults[1], { ok: true, status: 'prompt_already_open' })

			// 6. User clicks "Keep Recording" (keepAliveMeeting) -> clears prompt and enforces cooldown
			assert.equal(orch.keepAliveMeeting(mtg.id), true)
			assert.equal(orch.listActiveAutoEndPrompts().length, 0)
			llmMode = 'normal'
			orch.scheduleWorkspaceTick(mtg.id)
			await new Promise((r) => setTimeout(r, 40))
			assert.deepEqual(toolResults[toolResults.length - 1]?.result, {
				ok: false,
				skipped: 'cooldown_or_empty',
			})

			// 7. After cooldown expires + new farewell turn + silence -> fast-wake triggers MockLlm/AI and 260ms countdown auto-ends & summarizes!
			await new Promise((r) => setTimeout(r, 420))
			emitRemote?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端-1',
				text: '真的散会啦，拜拜！',
				startMs: 8000,
				endMs: 9200,
			})
			// Do NOT call scheduleWorkspaceTick manually — verify farewell fast-wake triggers Roso automatically after silence!
			const deadline = Date.now() + 2500
			while (
				!events.some((e) => e.type === 'meeting_auto_ended' && e.reason === 'ai_farewell') &&
				Date.now() < deadline
			) {
				await new Promise((r) => setTimeout(r, 30))
			}
			const autoEnded = events.find(
				(e): e is Extract<LiveWsEvent, { type: 'meeting_auto_ended' }> =>
					e.type === 'meeting_auto_ended' && e.reason === 'ai_farewell',
			)
			assert.ok(autoEnded)
			assert.equal(autoEnded.meetingId, mtg.id)
			assert.equal(autoEnded.summaryReason, '参会者已说拜拜并宣布散会')

			// Wait for asyncFinalize to seal meeting & generate summary
			const finishDeadline = Date.now() + 2000
			while (
				vault.getMeeting(mtg.id)?.notes.overview !==
					'会议在参会者道别并静默后由 AI 自动结束并总结。' &&
				Date.now() < finishDeadline
			) {
				await new Promise((r) => setTimeout(r, 25))
			}
			const finalMtg = vault.getMeeting(mtg.id)
			assert.equal(finalMtg?.status, 'completed')
			assert.equal(finalMtg?.notes.overview, '会议在参会者道别并静默后由 AI 自动结束并总结。')
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('manages persistent Vault AI threads with tool retrieval, multi-turn history, regenerate, and WS broadcasts', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-vai-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => new MockLlmProvider(),
			onEvent: (ev) => events.push(ev),
		})
		try {
			const mtg = vault.createMeeting({ title: 'Storage Architecture Review', scene: '技术评审' })
			vault.saveNotes(mtg.id, {
				overview: 'Confirmed dual SQLite storage design.',
				decisions: ['Keep app.sqlite separate from roso.sqlite'],
				actions: [{ id: 'a1', text: 'Ship v6 schema migration', owner: '我', done: false }],
				risks: ['Check WAL checkpoint latency'],
				chapters: [],
			})

			// Create thread, verify auto-title on first message, verify MockLlmProvider tool calls & citations
			const created = orch.createVaultAiThread({ mode: 'qa', reasoningEffort: 'medium' })
			assert.equal(orch.listVaultAiThreads().length, 1)
			assert.ok(events.some((e) => e.type === 'vault_ai_thread_updated'))

			const first = await orch.sendVaultAiMessage({
				threadId: created.id,
				question: '总结最近的存储架构核心决策与未完成待办',
				mode: 'actions',
			})
			assert.notEqual(first.thread.title, '新知识库对话')
			assert.equal(first.thread.messages.length, 2)
			assert.ok(first.assistantMessage.toolTrace.length >= 1)
			assert.ok(first.assistantMessage.citations.some((c) => c.meetingId === mtg.id))

			// Follow-up turn in compare mode + update title/pin
			const second = await orch.sendVaultAiMessage({
				threadId: created.id,
				question: '对比双库方案的风险点',
				mode: 'compare',
				reasoningEffort: 'high',
			})
			assert.equal(second.thread.messages.length, 4)

			const updated = orch.updateVaultAiThread(created.id, { title: '存储评审专题', pinned: true })
			assert.equal(updated?.title, '存储评审专题')
			assert.equal(updated?.pinned, true)
			assert.equal(orch.updateVaultAiThread('missing', { pinned: true }), null)

			// Regenerate last assistant message (and by specific messageId)
			const regen = await orch.regenerateVaultAiMessage(created.id, {
				messageId: second.assistantMessage.id,
				mode: 'timeline',
			})
			assert.equal(regen.thread.messages.length, 4)
			assert.notEqual(regen.assistantMessage.id, second.assistantMessage.id)

			// Regenerate from user message ID truncates following assistant reply
			const regenFromUser = await orch.regenerateVaultAiMessage(created.id, {
				messageId: first.userMessage.id,
			})
			assert.equal(regenFromUser.thread.messages.length, 2)

			// Error cases
			const emptyThread = orch.createVaultAiThread({ title: 'Empty' })
			await assert.rejects(
				() => orch.regenerateVaultAiMessage(emptyThread.id),
				/NO_USER_MESSAGE_TO_REGENERATE/,
			)
			await assert.rejects(() => orch.regenerateVaultAiMessage('missing-id'), /not found/)
			await assert.rejects(
				() => orch.sendVaultAiMessage({ question: '   ' }),
				/Question is required/,
			)

			// Delete thread broadcasts vault_ai_thread_deleted
			assert.equal(orch.deleteVaultAiThread(created.id), true)
			assert.equal(orch.deleteVaultAiThread(created.id), false)
			assert.equal(orch.getVaultAiThread(created.id), null)
			assert.ok(events.some((e) => e.type === 'vault_ai_thread_deleted'))
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('merges attendee hotwords, tracks starting/finalizing/notesReady lifecycle, preserves action done, and queues action status', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-open-'))
		const vault = new WorkspaceVault(dir)
		const seenHotwords: string[][] = []
		let releaseStream!: () => void
		const streamGate = new Promise<void>((resolve) => {
			releaseStream = resolve
		})

		const customStt: SttProvider = {
			id: 'custom-mock',
			modelName: 'custom-mock',
			capabilities: new MockSttProvider().capabilities,
			async createStreamSession(options) {
				seenHotwords.push(options.hotwords ?? [])
				await streamGate
				return {
					pushPcm: () => {},
					commit: () => {},
					close: async () => {},
				}
			},
			async transcribeFile() {
				return []
			},
		}

		const customLlm: LlmProvider = {
			id: 'mock-llm',
			modelName: 'mock-llm',
			async generateText() {
				return JSON.stringify({
					overview: 'Post meeting synthesis complete',
					decisions: ['Ship Phase 1'],
					actions: [
						{ id: 'llm-generated-1', text: 'Send recap mail', owner: 'Alice', done: false },
						{ id: 'act-new', text: 'Follow up with vendor', owner: 'Bob', done: false },
					],
					risks: [],
					chapters: [{ at: 0, label: 'Intro' }],
				})
			},
			async generateWithTools() {
				return { text: '', toolCalls: [] }
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => customStt,
			getLlmProvider: () => customLlm,
		})

		try {
			const mtg = vault.createMeeting({
				title: 'Lifecycle Test',
				externalKey: 'cal:orch-1',
				attendees: [{ name: 'Alice Zhang', title: 'PM' }, { name: 'Rosō' }],
			})
			vault.saveNotes(mtg.id, {
				overview: '',
				decisions: [],
				actions: [{ id: 'stable-1', text: 'Send recap mail', owner: 'Alice', done: true }],
				risks: [],
				chapters: [],
			})

			// Pre state
			assert.deepEqual(orch.getMeetingLifecycle(mtg.id), {
				starting: false,
				finalizing: false,
				notesReady: false,
				editableForPreSync: true,
			})
			assert.equal(orch.getMeetingLifecycle('nonexistent'), null)

			// Starting window: session exists while status is still 'pre'
			const startPromise = orch.startMeeting(mtg.id)
			await new Promise((r) => setTimeout(r, 15))
			const startingLifecycle = orch.getMeetingLifecycle(mtg.id)
			assert.equal(startingLifecycle?.starting, true)
			assert.equal(startingLifecycle?.editableForPreSync, false)
			assert.equal(startingLifecycle?.notesReady, false)

			releaseStream()
			await startPromise

			// Attendee hotwords merged cleanly without duplicates
			assert.ok(seenHotwords[0]?.includes('Alice Zhang'))
			assert.equal(seenHotwords[0]?.filter((w) => w === 'Rosō').length, 1)

			// Live state sets persistent notesStale = true
			assert.equal(vault.getRosoProgress(mtg.id)?.notesStale, true)

			// End with asyncFinalize: finalizing = true -> wait -> notesReady = true
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-1',
				at: '00:01',
				track: 'mic',
				speaker: 'Me',
				text: 'We should send recap mail and follow up with vendor.',
				startMs: 0,
				endMs: 1000,
				final: true,
			})
			await orch.endMeeting(mtg.id, { asyncFinalize: true })
			const duringFinalize = orch.getMeetingLifecycle(mtg.id)
			assert.equal(duringFinalize?.finalizing, true)
			assert.equal(duringFinalize?.notesReady, false)

			await orch.endMeeting(mtg.id, { asyncFinalize: false })
			const readyLifecycle = orch.getMeetingLifecycle(mtg.id)
			assert.equal(readyLifecycle?.finalizing, false)
			assert.equal(readyLifecycle?.notesReady, true)
			assert.equal(vault.getRosoProgress(mtg.id)?.notesStale, undefined)

			// Synthesized actions reconciled against prior stable ID + done=true state
			const afterNotes = vault.getMeeting(mtg.id)?.notes
			const matchedRecap = afterNotes?.actions.find((a) => a.text === 'Send recap mail')
			assert.equal(matchedRecap?.id, 'stable-1')
			assert.equal(matchedRecap?.done, true)

			// Queued setActionItemStatus + idempotent no-op
			const s1 = await orch.setActionItemStatus(mtg.id, 'act-new', true)
			assert.equal(s1.changed, true)
			assert.equal(s1.notesUpdated, true)
			const s2 = await orch.setActionItemStatus(mtg.id, 'act-new', true)
			assert.equal(s2.changed, false)

			// Append recording on completed meeting re-arms notesStale -> even if sealed early before new notes save, notesReady is false
			await orch.resumeMeeting(mtg.id)
			assert.equal(vault.getRosoProgress(mtg.id)?.notesStale, true)
			vault.updateMeetingStatus(mtg.id, { status: 'completed' }, { setNotesStale: true })
			// Simulate restart by closing orchestrator session cleanly while notesStale stays persisted
			await orch.closeAll()
			const summaryAfterRestart = vault.getMeetingSummary(mtg.id)
			assert.ok(summaryAfterRestart)
			const enrichedAfterRestart = orch.enrichMeetingSummariesWithLifecycle([summaryAfterRestart])
			assert.equal(enrichedAfterRestart[0]?.lifecycle?.notesReady, false)

			// Manual regenerate clears notesStale again
			await orch.regeneratePostMeetingNotes(mtg.id)
			assert.equal(orch.getMeetingLifecycle(mtg.id)?.notesReady, true)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('preserves notesStale on LLM fallback, blocks regenerate while live/recording, reconciles exact done, and injects attendee hotwords into translation', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-guards-'))
		const vault = new WorkspaceVault(dir)
		const seenTranslatePrompts: string[] = []
		const seenLiveTranslateGlossaries: string[][] = []
		let llmMode: 'throw' | 'bad-json' | 'empty-json' | 'reconcile' | 'gated' = 'throw'
		let releaseRegenGate!: () => void
		let enterRegenGate!: () => void
		const regenGateStarted = new Promise<void>((resolve) => {
			enterRegenGate = resolve
		})
		const regenGateWait = new Promise<void>((resolve) => {
			releaseRegenGate = resolve
		})

		const mainLlm: LlmProvider = {
			id: 'main-mock',
			modelName: 'main-mock',
			async generateText() {
				if (llmMode === 'throw') throw new Error('Simulated LLM outage')
				if (llmMode === 'bad-json') return 'not valid json output'
				if (llmMode === 'empty-json') {
					return JSON.stringify({
						overview: '',
						decisions: [null, { bad: true }],
						actions: [{ text: 123 }],
						risks: [null],
						chapters: [{ label: null }],
					})
				}
				if (llmMode === 'gated') {
					enterRegenGate()
					await regenGateWait
				}
				return JSON.stringify({
					overview: 'Clean final synthesis',
					decisions: ['Approved'],
					actions: [
						{ text: 'Brand new unindexed task', done: true },
						{ text: 'Reopened task', owner: 'Alice Chen', done: true },
					],
					risks: [],
					chapters: [{ at: 0, label: 'Summary' }],
				})
			},
			async generateWithTools() {
				return { text: '', toolCalls: [] }
			},
		}

		const translateLlm: LlmProvider = {
			id: 'trans-mock',
			modelName: 'trans-mock',
			async generateText(opts) {
				seenTranslatePrompts.push(opts.systemPrompt)
				return 'Translated output'
			},
			async generateWithTools() {
				return { text: '', toolCalls: [] }
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => mainLlm,
			getTranslationLlmProvider: () => translateLlm,
			createLiveTranslateSession: (opts): LiveTranslateStreamSession => {
				seenLiveTranslateGlossaries.push([...(opts.glossary ?? [])])
				return {
					ready: true,
					sendPcm16: () => {},
					endAudioStream: () => {},
					close: () => {},
				}
			},
		})

		try {
			const mtg = vault.createMeeting({
				title: 'Guard Checks',
				attendees: [{ name: 'Alice Chen' }, { name: 'Bob Wu' }],
			})
			vault.saveWorkspace(mtg.id, {
				meetingId: mtg.id,
				revision: 2,
				executiveSummary: {
					overview: 'Live ws',
					decisions: [],
					actions: [
						{ id: 'stable-false', text: 'Reopened task', owner: 'Alice Chen', done: false },
						{ id: 'act-1', text: 'Already numbered', owner: 'Bob Wu', done: true },
					],
				},
				entities: [],
				timelineNodes: [],
			})

			// Regenerate rejected before completion
			await assert.rejects(
				() => orch.regeneratePostMeetingNotes('missing-id'),
				OpenPlatformNotFoundError,
			)
			await assert.rejects(() => orch.regeneratePostMeetingNotes(mtg.id), OpenPlatformConflictError)

			await orch.startMeeting(mtg.id)
			// Rejected while active live session exists
			await assert.rejects(() => orch.regeneratePostMeetingNotes(mtg.id), OpenPlatformConflictError)

			// Attendee hotwords appear ahead of a >40 term workspace glossary so translation never slices them off (#17)
			vault.setGlossary(Array.from({ length: 45 }, (_, i) => `GlossaryTerm_${i}`))
			const builtHotwords = orch.buildMeetingHotwords(vault.getMeetingSummary(mtg.id))
			assert.ok(builtHotwords.slice(0, 40).includes('Alice Chen'))

			// Text translation and live translation both receive attendee hotwords
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-tr-1',
				at: '00:01',
				track: 'remote',
				speaker: 'Alice Chen',
				text: 'Please review the Alice Chen proposal today.',
				startMs: 0,
				endMs: 1200,
				final: true,
			})
			orch.setTranslation(mtg.id, { enabled: true, targetLang: 'en', scope: 'all' })
			orch.updateMeetingLiveTranslate(mtg.id, { enabled: true })
			await new Promise((r) => setTimeout(r, 40))
			assert.ok(seenTranslatePrompts.some((p) => p.includes('Alice Chen')))
			assert.ok(seenLiveTranslateGlossaries.some((g) => g.includes('Alice Chen')))

			// End with LLM throwing -> fallback notes MUST keep notesStale=true & notesReady=false even across restart
			llmMode = 'throw'
			await orch.endMeeting(mtg.id, { asyncFinalize: false })
			assert.equal(vault.getRosoProgress(mtg.id)?.notesStale, true)
			assert.equal(orch.getMeetingLifecycle(mtg.id)?.notesReady, false)

			const secondOrch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => mainLlm,
			})
			assert.equal(secondOrch.getMeetingLifecycle(mtg.id)?.notesReady, false)
			await secondOrch.closeAll()

			// Regenerate returning invalid JSON or empty {} JSON still keeps notesStale=true & notesReady=false (#2)
			llmMode = 'bad-json'
			await orch.regeneratePostMeetingNotes(mtg.id)
			assert.equal(vault.getRosoProgress(mtg.id)?.notesStale, true)
			assert.equal(orch.getMeetingLifecycle(mtg.id)?.notesReady, false)

			llmMode = 'empty-json'
			await orch.regeneratePostMeetingNotes(mtg.id)
			assert.equal(vault.getRosoProgress(mtg.id)?.notesStale, true)
			assert.equal(orch.getMeetingLifecycle(mtg.id)?.notesReady, false)

			// Valid synthesis reconciles reordered ID-less actions without flipping reopened done=false to true
			llmMode = 'reconcile'
			const regenerated = await orch.regeneratePostMeetingNotes(mtg.id)
			assert.equal(orch.getMeetingLifecycle(mtg.id)?.notesReady, true)
			const reopened = regenerated.notes.actions.find((a) => a.text === 'Reopened task')
			assert.equal(reopened?.id, 'stable-false')
			assert.equal(reopened?.done, false)
			const freshAction = regenerated.notes.actions.find(
				(a) => a.text === 'Brand new unindexed task',
			)
			assert.ok(freshAction?.id)
			assert.notEqual(freshAction?.id, 'act-1')

			// getMeetingLifecycle returns identical notesReady even when preloaded omits notes
			const summaryOnly = vault.getMeetingSummary(mtg.id)
			assert.ok(summaryOnly)
			assert.equal(orch.getMeetingLifecycle(mtg.id, { summary: summaryOnly })?.notesReady, true)

			// startMeeting is blocked while regeneratePostMeetingNotes is running
			llmMode = 'gated'
			const regenPromise = orch.regeneratePostMeetingNotes(mtg.id)
			await regenGateStarted
			assert.equal(orch.getMeetingLifecycle(mtg.id)?.finalizing, true)
			await assert.rejects(() => orch.startMeeting(mtg.id), OpenPlatformConflictError)
			releaseRegenGate()
			await regenPromise
			assert.equal(orch.getMeetingLifecycle(mtg.id)?.notesReady, true)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('feeds pre-meeting materials & attendees to all Rosō AI surfaces and extracts live STT hotwords', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-brief-'))
		const vault = new WorkspaceVault(dir)
		const seenInitialHotwords: string[][] = []
		const seenUpdatedHotwords: string[][] = []
		const seenWorkspacePrompts: string[] = []
		const seenGenerateTextPrompts: Array<{ systemPrompt: string; userPrompt: string }> = []
		let extractCallCount = 0
		let failExtraction = false

		const customStt: SttProvider = {
			id: 'mock-hotword-stt',
			modelName: 'gpt-4o-transcribe',
			capabilities: {
				supportsStreaming: true,
				supportsDiarization: false,
				supportsHotwords: true,
				supportedLanguages: ['zh', 'en'],
			},
			async createStreamSession(options) {
				seenInitialHotwords.push([...(options.hotwords ?? [])])
				return {
					pushPcm: () => {},
					commit: () => {},
					updateHotwords: (next) => {
						seenUpdatedHotwords.push([...next])
					},
					close: async () => {},
				}
			},
		}

		const customLlm: LlmProvider = {
			id: 'mock-brief-llm',
			modelName: 'mock-brief-llm',
			async generateText(opts) {
				seenGenerateTextPrompts.push({
					systemPrompt: opts.systemPrompt,
					userPrompt: opts.userPrompt,
				})
				if (opts.systemPrompt.includes('speech-recognition (STT) hotwords')) {
					extractCallCount += 1
					if (failExtraction) {
						throw new Error('temporary llm timeout')
					}
					return JSON.stringify({
						hotwords: ['Silvermoon', 'Devil Duck', 'Qihong Wang', 'SOX'],
					})
				}
				if (opts.systemPrompt.includes('Synthesize post-meeting notes')) {
					return JSON.stringify({
						title: 'SOX + OPG Weekly',
						overview: 'Reviewed Silvermoon timeline with Qihong Wang.',
						decisions: ['Adopt Silvermoon in SOX'],
						actions: [],
						risks: [],
						chapters: [{ at: 0, label: 'Silvermoon' }],
					})
				}
				return 'Qihong Wang leads the SOX platform and Silvermoon is on the agenda.'
			},
			async generateWithTools(opts) {
				if (opts.systemPrompt.includes('meeting copilot')) {
					seenGenerateTextPrompts.push({
						systemPrompt: opts.systemPrompt,
						userPrompt: opts.userPrompt,
					})
					return { text: '', toolCalls: [] }
				}
				seenWorkspacePrompts.push(opts.userPrompt)
				const res = await opts.executeTool({
					id: 'tc-hw-1',
					name: 'update_meeting_hotwords',
					arguments: { hotwords: ['KustoX', 'Silvermoon'] },
				})
				assert.equal((res as { ok?: boolean }).ok, true)
				return { text: 'done', toolCalls: [] }
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => customStt,
			getLlmProvider: () => customLlm,
			periodicIntervalMs: 60_000,
		})

		try {
			vault.upsertPerson({
				name: 'Qihong Wang',
				aliases: ['Qihong'],
				title: 'Principal EM',
				background: 'Leads SOX China Eng',
			})
			const mtg = vault.createMeeting({
				title: 'SOX + OPG Weekly',
				agenda: 'Review Silvermoon rollout plan',
				attendees: [{ name: 'Qihong Wang' }, { name: 'Ramesh R', title: 'VP' }],
			})
			vault.updateMeetingOpenMeta(mtg.id, {
				context: {
					mode: 'upsert_section',
					sectionId: 'brief',
					title: '会前背景',
					content: '通讯组：OPG-Core\n#### 术语\nSOX、EPG、Silvermoon',
				},
			})

			// 1. startMeeting passes deterministic brief + attendee/alias hotwords immediately & triggers Rosō AI hotword extraction
			await orch.startMeeting(mtg.id)
			assert.ok(seenInitialHotwords.length > 0)
			assert.ok(seenInitialHotwords[0]?.includes('Qihong Wang'))
			assert.ok(seenInitialHotwords[0]?.includes('Qihong'))
			assert.ok(seenInitialHotwords[0]?.includes('OPG-Core'))
			assert.ok(seenInitialHotwords[0]?.includes('Silvermoon'))

			const extracted = await orch.extractMeetingHotwords(mtg.id)
			assert.ok(extracted.includes('Devil Duck'))
			assert.ok(extracted.includes('Silvermoon'))
			const storedAfterExtract = vault.getMeetingSummary(mtg.id)
			const aiHotwords = storedAfterExtract?.metadata?.aiHotwords
			assert.ok(Array.isArray(aiHotwords))
			assert.ok(aiHotwords.includes('Devil Duck'))
			assert.ok(seenUpdatedHotwords.some((list) => list.includes('Devil Duck')))

			// Fingerprint cache avoids redundant LLM calls when materials are unchanged
			const callsBeforeRepeat = extractCallCount
			await orch.extractMeetingHotwords(mtg.id)
			assert.equal(extractCallCount, callsBeforeRepeat)

			// Force re-extract under LLM error degrades cleanly to deterministic hotwords
			failExtraction = true
			const fallbackExtracted = await orch.extractMeetingHotwords(mtg.id, { force: true })
			assert.ok(fallbackExtracted.includes('Qihong Wang'))
			assert.ok(fallbackExtracted.includes('Silvermoon'))
			failExtraction = false

			// 2. Live Workspace Agent sees PRE_MEETING_ATTENDEES, PRE_MEETING_CONTEXT, MEETING_HOTWORDS and can update hotwords mid-meeting
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-brief-1',
				at: '00:05',
				track: 'remote',
				speaker: '远端-1',
				text: 'Let us check KustoX telemetry for Silvermoon today.',
				startMs: 5000,
				endMs: 9000,
				final: true,
			})
			await orch.submitAnnotation({
				meetingId: mtg.id,
				scope: 'transcript',
				targetId: 't-brief-1',
				quote: 'KustoX',
				note: 'Add KustoX as hotword',
			})
			await new Promise((r) => setTimeout(r, 80))
			assert.ok(seenWorkspacePrompts.length > 0)
			assert.match(seenWorkspacePrompts[0] ?? '', /PRE_MEETING_ATTENDEES:/)
			assert.match(seenWorkspacePrompts[0] ?? '', /Qihong Wang \[aka: Qihong\]/)
			assert.match(seenWorkspacePrompts[0] ?? '', /PRE_MEETING_CONTEXT:/)
			assert.match(seenWorkspacePrompts[0] ?? '', /OPG-Core/)
			assert.match(seenWorkspacePrompts[0] ?? '', /MEETING_HOTWORDS:.*Devil Duck/)
			assert.ok(seenUpdatedHotwords.some((list) => list.includes('KustoX')))

			// 3. Live / Review Rosō AI Chat sees pre-meeting attendees and context
			const reply = await orch.askCopilot(mtg.id, 'Who is Qihong Wang and what is on the agenda?')
			assert.match(reply, /Qihong Wang/)
			const copilotPrompt = seenGenerateTextPrompts.find((p) =>
				p.systemPrompt.includes('meeting copilot'),
			)
			assert.ok(copilotPrompt)
			assert.match(copilotPrompt.userPrompt, /Pre-Meeting Attendees:/)
			assert.match(copilotPrompt.userPrompt, /Qihong Wang \[aka: Qihong\]/)
			assert.match(copilotPrompt.userPrompt, /Pre-Meeting Context:/)
			assert.match(copilotPrompt.userPrompt, /OPG-Core/)

			// 4. Post-meeting notes synthesis also receives pre-meeting attendees and context
			await orch.endMeeting(mtg.id, { asyncFinalize: false })
			const notesPrompt = seenGenerateTextPrompts.find((p) =>
				p.systemPrompt.includes('Synthesize post-meeting notes'),
			)
			assert.ok(notesPrompt)
			assert.match(notesPrompt.userPrompt, /Pre-Meeting Attendees:/)
			assert.match(notesPrompt.userPrompt, /Pre-Meeting Context:/)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('manages series & labels across Live Workspace Agent, Rosō AI Chat (askCopilot), and Vault AI with live WS broadcasts', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-taxonomy-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let workspacePrompts: string[] = []
		let copilotMode: 'assign' | 'throw' = 'assign'
		let workspacePhase: 'set-series' | 'clear-series' = 'set-series'

		const taxonomyLlm: LlmProvider = {
			id: 'taxonomy-test-llm',
			modelName: 'taxonomy-model',
			async generateText() {
				return 'Fallback text copilot answer'
			},
			async generateWithTools(opts) {
				if (opts.systemPrompt.includes('meeting copilot')) {
					if (copilotMode === 'throw') {
						throw new Error('TOOL_UNAVAILABLE')
					}
					assert.match(opts.userPrompt, /Available Tags:/)
					assert.match(opts.userPrompt, /Available Series:/)
					const listed = await opts.executeTool({
						id: 'cop-1',
						name: 'list_tags_and_series',
						arguments: {},
					})
					assert.ok(Array.isArray((listed as { tags: unknown[] }).tags))
					const tagCreated = await opts.executeTool({
						id: 'cop-2',
						name: 'manage_tag',
						arguments: { action: 'create', name: 'One-One', color: 'rose' },
					})
					assert.equal((tagCreated as { ok: boolean }).ok, true)
					const assigned = await opts.executeTool({
						id: 'cop-3',
						name: 'update_meeting_taxonomy',
						arguments: {
							seriesName: "Ronnie's One One",
							setTagNames: ['One-One', 'SOX'],
						},
					})
					assert.equal((assigned as { ok: boolean }).ok, true)
					const unknownRes = await opts.executeTool({
						id: 'cop-4',
						name: 'unknown_tool',
						arguments: {},
					})
					assert.equal((unknownRes as { ok: boolean }).ok, false)
					return {
						text: "已更新为 Ronnie's One One 系列并打上 One-One / SOX 标签。",
						toolCalls: [],
					}
				}
				if (opts.systemPrompt.includes('VAULT_AI_AGENT')) {
					await opts.executeTool({
						id: 'vai-1',
						name: 'manage_series',
						arguments: { action: 'create', name: 'EM Weekly', color: 'blue' },
					})
					return { text: '已创建 EM Weekly 系列。', toolCalls: [] }
				}
				workspacePrompts.push(opts.userPrompt)
				await opts.executeTool({
					id: 'ws-meta',
					name: 'update_meeting_meta',
					arguments:
						workspacePhase === 'set-series'
							? { seriesId: 'EM Weekly', tagIds: ['SOX'] }
							: { seriesId: null },
				})
				return { text: 'ok', toolCalls: [] }
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => taxonomyLlm,
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 60_000,
		})

		try {
			const emSeries = vault.createSeries({ name: 'EM Weekly', color: 'blue' })
			const soxTag = vault.createTag({ name: 'SOX', color: 'violet' })
			const mtg = vault.createMeeting({ title: 'SOX Teams EM weekly meeting', scene: '周会' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-tx-1',
				at: '00:02',
				track: 'remote',
				speaker: '远端-1',
				text: 'Welcome to our weekly EM sync for SOX Teams.',
				startMs: 2000,
				endMs: 5000,
				final: true,
			})

			// 1. Live Workspace Agent sees AVAILABLE_SERIES and assigns/clears seriesId via update_meeting_meta
			await orch.runWorkspaceJob(mtg.id)
			assert.match(workspacePrompts[0] ?? '', /AVAILABLE_SERIES:.*EM Weekly/)
			assert.match(workspacePrompts[0] ?? '', /CURRENT_SERIES_ID: \(none\)/)
			assert.equal(vault.getMeetingSummary(mtg.id)?.seriesId, emSeries.id)
			assert.deepEqual(vault.getMeetingSummary(mtg.id)?.tagIds, [soxTag.id])

			workspacePhase = 'clear-series'
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-tx-2',
				at: '00:10',
				track: 'remote',
				speaker: '远端-1',
				text: 'Actually this is a standalone ad-hoc meeting.',
				startMs: 10_000,
				endMs: 13_000,
				final: true,
			})
			await orch.runWorkspaceJob(mtg.id)
			assert.equal(vault.getMeetingSummary(mtg.id)?.seriesId, undefined)

			// 2. Live / Review Rosō AI Chat (askCopilot) runs taxonomy tools & broadcasts tags_updated/series_updated/meeting_status
			events.length = 0
			const copilotAns = await orch.askCopilot(
				mtg.id,
				'归入 Ronnie 的 One One 系列并打上 One-One 和 SOX 标签',
			)
			assert.match(copilotAns, /Ronnie's One One/)
			const afterCopilot = vault.getMeetingSummary(mtg.id)
			assert.equal(afterCopilot?.seriesName, "Ronnie's One One")
			assert.equal(afterCopilot?.tagIds.length, 2)
			assert.ok(events.some((e) => e.type === 'tags_updated'))
			assert.ok(events.some((e) => e.type === 'series_updated'))
			assert.ok(events.some((e) => e.type === 'meeting_status' && e.meeting.id === mtg.id))

			// askCopilot degrades gracefully to generateText when generateWithTools throws
			copilotMode = 'throw'
			const fallbackAns = await orch.askCopilot(mtg.id, '总结会议')
			assert.equal(fallbackAns, 'Fallback text copilot answer')

			// 3. Vault AI triggers emitTaxonomyChanges -> series_updated broadcast
			events.length = 0
			const vaultRes = await orch.sendVaultAiMessage({
				question: '帮我新建一个 EM Weekly 系列',
				scope: { meetingIds: [mtg.id] },
			})
			assert.match(vaultRes.assistantMessage.content, /EM Weekly/)
			assert.ok(events.some((e) => e.type === 'series_updated'))
		} finally {
			workspacePrompts = []
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('maintains synchronous activeCaptures ownership across endMeeting drain/finalizing and rejects stale regeneratePostMeetingNotes', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-capture-'))
		const vault = new WorkspaceVault(dir)
		let releaseSynth!: () => void
		let synthEntered!: () => void
		const synthEnteredPromise = new Promise<void>((resolve) => {
			synthEntered = resolve
		})
		const synthGate = new Promise<void>((resolve) => {
			releaseSynth = resolve
		})
		const events: LiveWsEvent[] = []
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => ({
				id: 'gated-llm',
				modelName: 'gated-llm',
				async generateText() {
					synthEntered()
					await synthGate
					return JSON.stringify({
						overview: 'Synthesized overview',
						decisions: ['D1'],
						actions: [{ id: 'act-1', text: 'Do thing', done: false }],
						risks: [],
						chapters: [],
					})
				},
				async generateWithTools() {
					return { text: '', toolCalls: [] }
				},
			}),
			onEvent: (ev) => events.push(ev),
			helperWsUrl: 'ws://127.0.0.1:1',
			mockAutoPulseMs: 0,
		})
		try {
			const mtg = vault.createMeeting({ title: 'Capture Drain Ownership', mode: 'mic' })
			assert.equal(orch.isRecordingActive(mtg.id), false)

			await orch.startMeeting(mtg.id)
			assert.equal(orch.isRecordingActive(mtg.id), true)
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-cap-1',
				at: '00:01',
				track: 'mic',
				speaker: '我',
				text: 'We agreed to deploy the new stateless substrate.',
				startMs: 1000,
				endMs: 3000,
				final: true,
			})

			// Start endMeeting and verify activeCaptures stays held continuously during drain/finalize
			const endP1 = orch.endMeeting(mtg.id)
			const endP2 = orch.endMeeting(mtg.id)
			await synthEnteredPromise
			assert.equal(orch.isRecordingActive(mtg.id), true)
			await assert.rejects(() => orch.startMeeting(mtg.id), /finalizing/)

			releaseSynth()
			const [res1, res2] = await Promise.all([endP1, endP2])
			assert.equal(res1.status, 'completed')
			assert.equal(res2.status, 'completed')
			assert.equal(orch.isRecordingActive(mtg.id), false)
			const lastStatus = [...events]
				.reverse()
				.find((e) => e.type === 'meeting_status' && e.meeting.id === mtg.id)
			assert.equal(
				lastStatus?.type === 'meeting_status' ? lastStatus.meeting.recordingActive : true,
				false,
			)

			// Stale revision guard on regeneratePostMeetingNotes: external PUT /notes mid-flight causes 409
			let releaseRegen!: () => void
			let regenEntered!: () => void
			const regenEnteredP = new Promise<void>((r) => {
				regenEntered = r
			})
			const regenGate = new Promise<void>((r) => {
				releaseRegen = r
			})
			const orch2 = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => ({
					id: 'gated-regen-llm',
					modelName: 'gated-regen-llm',
					async generateText() {
						regenEntered()
						await regenGate
						return JSON.stringify({
							overview: 'Stale Regen Result',
							decisions: [],
							actions: [],
							risks: [],
							chapters: [],
						})
					},
					async generateWithTools() {
						return { text: '', toolCalls: [] }
					},
				}),
				helperWsUrl: 'ws://127.0.0.1:1',
				mockAutoPulseMs: 0,
			})
			try {
				const regenP = orch2.regeneratePostMeetingNotes(mtg.id)
				await regenEnteredP
				// External write commits cleanly while LLM call is in flight (lock is NOT held across await)
				const revBefore = vault.getMeeting(mtg.id)?.notesRevision ?? 0
				vault.putMeetingNotes(mtg.id, {
					ifMatchRevision: revBefore,
					overview: 'External Human Notes',
					decisions: ['Human Decision'],
					actions: [],
				})
				releaseRegen()
				await assert.rejects(() => regenP, /Meeting state changed/)
				assert.equal(vault.getMeeting(mtg.id)?.notes.overview, 'External Human Notes')
			} finally {
				await orch2.closeAll()
			}
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('runs end-to-end NLE live pipeline: delayed diar admission, explicit tail on commits, tail-free enrichments, and pause/resume without 200ms collapse', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-nle-live-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let emitRemote!: (ev: SttTranscriptEvent) => void
		let emitDiar!: (ev: DiarizationEvent) => void

		const streamStt: SttProvider = {
			id: 'nle-live-stt',
			capabilities: {
				supportsStreaming: true,
				supportsDiarization: false,
				supportsHotwords: false,
				supportedLanguages: ['zh', 'en'],
			},
			async createStreamSession(opts) {
				if (opts.track === 'remote') emitRemote = opts.onEvent
				return { pushPcm() {}, commit() {}, async close() {} }
			},
		}

		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => streamStt,
			getLlmProvider: () => new MockLlmProvider(),
			getDiarizationClient: async ({ onEvent }) => {
				emitDiar = onEvent
				return { pushPcm() {}, async flush() {}, async close() {}, isOpen: () => true }
			},
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 60_000,
		})

		try {
			const mtg = vault.createMeeting({
				title: 'NLE 实时全链路验证',
				mode: 'remote',
				translation: { enabled: true, targetLang: 'zh', scope: 'remote' },
			})
			await orch.startMeeting(mtg.id)

			// 1. 2s voiced speech + delta ending with period + 2.2s quiet -> still waiting for diar coverage!
			for (let i = 0; i < 20; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(1600))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'First speaker opens the sync.',
				startMs: 0,
				endMs: 2000,
			})
			for (let i = 0; i < 22; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(1600).fill(0))
			}
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 0)

			// 2. Diarization Batch catches up -> immediately admits block with explicit tail and no internal fields exposed
			emitDiar({
				type: 'batch',
				seq: 1,
				lo: 0,
				hi: 35200,
				activity: [[0, 35200, 'e0:s0']],
				assignments: [['e0:s0', '远端-2']],
			})
			await new Promise((r) => setTimeout(r, 30))

			const afterFirst = vault.getMeeting(mtg.id)
			assert.equal(afterFirst?.turns.length, 1)
			assert.equal(afterFirst?.turns[0]?.speaker, '远端-2')
			assert.ok((afterFirst?.turns[0]?.endMs ?? 0) - (afterFirst?.turns[0]?.startMs ?? 0) >= 1500)
			assert.equal('confidence' in (afterFirst?.turns[0] ?? {}), false)
			assert.equal('flags' in (afterFirst?.turns[0] ?? {}), false)

			const commitEvents = events.filter((e) => e.type === 'transcript_committed')
			assert.ok(commitEvents.length >= 2)
			// Initial commit carries explicit tail; async translation writeback omits tail so live caption is never wiped
			assert.ok(
				commitEvents[0]?.type === 'transcript_committed' && commitEvents[0].tail !== undefined,
			)
			const transWriteback = commitEvents.find(
				(e) => e.type === 'transcript_committed' && Boolean(e.turn.translation),
			)
			assert.ok(
				transWriteback?.type === 'transcript_committed' && transWriteback.tail === undefined,
			)

			// 3. Pause + resume + new speech preserves real non-200ms timestamps on Take 0
			await orch.pauseMeeting(mtg.id)
			await orch.resumeMeeting(mtg.id)
			for (let i = 0; i < 20; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(1600))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Resumed after pause without collapsed windows.',
				startMs: 0,
				endMs: 0,
			})
			for (let i = 0; i < 22; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(1600).fill(0))
			}
			emitDiar({
				type: 'batch',
				seq: 1,
				lo: 67200,
				hi: 104000,
				activity: [[67200, 104000, 'e0:s1']],
				assignments: [['e0:s1', '远端-1']],
			})
			await Promise.resolve()
			const afterResume = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(afterResume.length, 2)
			assert.equal(afterResume[1]?.speaker, '远端-1')
			assert.ok(afterResume[1]!.startMs >= 4000)
			assert.ok(afterResume[1]!.endMs - afterResume[1]!.startMs >= 1500)

			// 4. Regression P0-1: pause & end with diarEnabled=true and uncovered 2s-aged sentence MUST NOT drop speech
			for (let i = 0; i < 10; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(1600))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'One.',
				startMs: 0,
				endMs: 0,
			})
			for (let i = 0; i < 22; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(1600).fill(0))
			}
			// Still held because diarization has not covered [6500..7500ms] yet
			assert.equal(vault.getMeeting(mtg.id)?.turns.length, 2)
			await orch.pauseMeeting(mtg.id)
			const afterPause = vault.getMeeting(mtg.id)?.turns ?? []
			assert.equal(afterPause.length, 3)
			assert.equal(afterPause[2]?.text, 'One.')

			// Same guard on endMeeting + WAV asset digest sealed
			await orch.resumeMeeting(mtg.id)
			for (let i = 0; i < 10; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', createTone(1600))
			}
			emitRemote({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Two.',
				startMs: 0,
				endMs: 0,
			})
			for (let i = 0; i < 22; i++) {
				orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(1600).fill(0))
			}
			const ended = await orch.endMeeting(mtg.id)
			assert.equal(ended.turns.length, 4)
			assert.equal(ended.turns[3]?.text, 'Two.')
			const finalTl = vault.loadMeetingTimeline(mtg.id)
			assert.ok(
				finalTl.clips.some(
					(c) =>
						c.kind === 'asset' && c.track === 'remote' && typeof c.value.pcmSha256 === 'string',
				),
			)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('exposes preview/apply localized take.asr with commit guards and protects active take/cut.ai lanes', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-review-tools-'))
		const vault = new WorkspaceVault(dir)
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => new MockLlmProvider(),
			transcribeRepairClip: async () => ({
				text: '可以吗？',
				model: 'stt/default',
			}),
			periodicIntervalMs: 60_000,
		})

		try {
			const mtg = vault.createMeeting({ title: '局部重识别与受保护轨测试', mode: 'remote' })
			const wavPath = vault.audioPath(mtg.dirName, 'remote')
			const pcm = createTone(32_000)
			const wavBuf = Buffer.allocUnsafe(44 + pcm.byteLength)
			wavBuf.write('RIFF', 0, 'ascii')
			wavBuf.writeUInt32LE(36 + pcm.byteLength, 4)
			wavBuf.write('WAVE', 8, 'ascii')
			wavBuf.write('fmt ', 12, 'ascii')
			wavBuf.writeUInt32LE(16, 16)
			wavBuf.writeUInt16LE(1, 20)
			wavBuf.writeUInt16LE(1, 22)
			wavBuf.writeUInt32LE(16_000, 24)
			wavBuf.writeUInt32LE(32_000, 28)
			wavBuf.writeUInt16LE(2, 32)
			wavBuf.writeUInt16LE(16, 34)
			wavBuf.write('data', 36, 'ascii')
			wavBuf.writeUInt32LE(pcm.byteLength, 40)
			for (let i = 0; i < pcm.length; i++) wavBuf.writeInt16LE(pcm[i] ?? 0, 44 + i * 2)
			writeFileSync(wavPath, wavBuf)

			const pieces = tokenizeLosslessPieces('可以吗？可以。')
			vault.admitLiveBlock(mtg.id, {
				block: {
					track: 'remote',
					seq: 1,
					region: 0,
					first: 0,
					pcm: [0, 32_000],
					pieces,
					est: pieces.map((_, i) => [
						Math.round((i * 32_000) / pieces.length),
						Math.round(((i + 1) * 32_000) / pieces.length),
					]),
				},
				autoPlan: {
					base: [0, pieces.length],
					starts: [
						{ id: 't-1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
						{
							id: 't-2',
							at: 3,
							voice: '远端-2',
							confidence: 0.85,
							flags: [],
						},
					],
				},
				projectedTurns: [
					{
						id: 't-1',
						at: '00:00',
						track: 'remote',
						speaker: '远端-1',
						text: '可以吗？',
						startMs: 0,
						endMs: 1000,
						final: true,
					},
					{
						id: 't-2',
						at: '00:01',
						track: 'remote',
						speaker: '远端-2',
						text: '可以。',
						startMs: 1000,
						endMs: 2000,
						final: true,
					},
				],
			})
			vault.sealTrackAsset(mtg.id, 'remote', wavPath)
			vault.updateMeetingStatus(mtg.id, { status: 'completed', durationSec: 2 })

			// On-demand localized re-ASR preview -> stale revision rejected -> fence rejected -> valid apply succeeds
			const preview = await orch.previewLocalizedAsrTake(mtg.id, 't-1')
			assert.equal(preview.ok, true)
			if (preview.ok) {
				assert.equal(preview.originalText, '可以吗？')
				assert.equal(preview.previewText, '可以吗？')
				await assert.rejects(
					() =>
						orch.applyLocalizedAsrTake(mtg.id, {
							previewId: preview.previewId,
							expectedRevision: preview.expectedRevision + 99,
						}),
					/STALE_REVISION|does not match/,
				)
				vault.upsertAnnotation({
					id: 'ann-late-fence',
					meetingId: mtg.id,
					scope: 'transcript',
					targetId: 't-1',
					quote: '可以',
					note: '锁定',
					status: 'pending',
					createdAt: new Date().toISOString(),
				})
				await assert.rejects(
					() =>
						orch.applyLocalizedAsrTake(mtg.id, {
							previewId: preview.previewId,
							expectedRevision: preview.expectedRevision,
						}),
					/FENCED_TURN_PROTECTED|cited/,
				)
				const preview2 = await orch.previewLocalizedAsrTake(mtg.id, 't-2')
				assert.equal(preview2.ok, true)
				if (preview2.ok) {
					const applied = await orch.applyLocalizedAsrTake(mtg.id, {
						previewId: preview2.previewId,
						expectedRevision: preview2.expectedRevision,
					})
					assert.equal(applied.ok, true)
					assert.equal(applied.turns[1]!.text, '可以吗？')
					assert.equal(applied.turns[1]!.refined, true)
					const tlAfter = vault.loadMeetingTimeline(mtg.id)
					assert.ok(tlAfter.clips.some((c) => c.kind === 'take.asr'))
					assert.equal(tlAfter.blocks[0]!.pieces.join(''), '可以吗？可以。')

					assert.throws(
						() =>
							vault.applyTimelineClipEdits(mtg.id, {
								upserts: [
									{
										track: 'remote',
										kind: 'timing.align',
										key: 'al-overlap-take',
										basis: 'b',
										value: {
											base: [3, pieces.length],
											times: pieces
												.slice(3)
												.map((_, i) => [16_000 + i * 2_000, 18_000 + i * 2_000]),
										},
									},
								],
								source: 'ai',
							}),
						(err: unknown) =>
							err instanceof OpenPlatformConflictError && err.code === 'PROTECTED_ROW_OVERLAP',
					)
				}
			}

			// 4. Unfenced cut.ai supporting active take.asr: AI deletion, disjoint-base replacement,
			//    and direct same-key AI overwrite of take.asr MUST all reject with PROTECTED_ROW_OVERLAP
			//    while preserving revision and displayed take!
			const mtgTakeGuard = vault.createMeeting({
				title: '受保护take支撑轨道隔离测试',
				mode: 'remote',
			})
			const guardPieces = tokenizeLosslessPieces('可以吗？可以。')
			vault.admitLiveBlock(mtgTakeGuard.id, {
				block: {
					track: 'remote',
					seq: 1,
					region: 0,
					first: 0,
					pcm: [0, 32_000],
					pieces: guardPieces,
					est: guardPieces.map((_, i) => [
						Math.round((i * 32_000) / guardPieces.length),
						Math.round(((i + 1) * 32_000) / guardPieces.length),
					]),
				},
				autoPlan: {
					base: [0, guardPieces.length],
					starts: [
						{ id: 't-g1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
						{ id: 't-g2', at: 2, voice: '远端-2', confidence: 0.55, flags: ['ambiguous'] },
					],
				},
				projectedTurns: [
					{
						id: 't-g1',
						at: '00:00',
						track: 'remote',
						speaker: '远端-1',
						text: '可以',
						startMs: 0,
						endMs: 800,
						final: true,
					},
					{
						id: 't-g2',
						at: '00:00',
						track: 'remote',
						speaker: '远端-2',
						text: '吗？可以。',
						startMs: 800,
						endMs: 2000,
						final: true,
					},
				],
			})
			// Move second start from 2 -> 3 via cut.ai on [0, 5), then attach take.asr to [3, 5)
			vault.applyTimelineClipEdits(mtgTakeGuard.id, {
				upserts: [
					{
						track: 'remote',
						kind: 'cut.ai',
						key: 'ai-0-5',
						basis: 'ai-shift',
						value: {
							base: [0, guardPieces.length],
							starts: [
								{ id: 't-g1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] },
								{ id: 't-g2', at: 3, voice: '远端-2', confidence: 0.9, flags: [] },
							],
						},
					},
				],
				source: 'ai',
			})
			const takeEdit = vault.applyTimelineClipEdits(mtgTakeGuard.id, {
				upserts: [
					{
						track: 'remote',
						kind: 'take.asr',
						key: 'take-3-5',
						basis: 'take-b',
						value: {
							base: [3, guardPieces.length],
							pcm: [19_200, 32_000],
							pieces: tokenizeLosslessPieces('没问题。'),
							times: [
								[19_200, 23_000],
								[23_000, 27_000],
								[27_000, 32_000],
							],
						},
					},
				],
				source: 'user',
			})
			const expectedGuardRev = takeEdit!.revision
			assert.equal(vault.getMeeting(mtgTakeGuard.id)!.turns[1]!.text, '没问题。')

			// (a) AI deletion of cut.ai supporting take.asr -> PROTECTED_ROW_OVERLAP
			assert.throws(
				() =>
					vault.applyTimelineClipEdits(mtgTakeGuard.id, {
						deletes: [{ track: 'remote', kind: 'cut.ai', key: 'ai-0-5' }],
						source: 'ai',
					}),
				(err: unknown) =>
					err instanceof OpenPlatformConflictError && err.code === 'PROTECTED_ROW_OVERLAP',
			)
			// (b) AI replacement of cut.ai with a disjoint base [0, 2) -> PROTECTED_ROW_OVERLAP
			assert.throws(
				() =>
					vault.applyTimelineClipEdits(mtgTakeGuard.id, {
						upserts: [
							{
								track: 'remote',
								kind: 'cut.ai',
								key: 'ai-0-5',
								basis: 'ai-disjoint',
								value: {
									base: [0, 2],
									starts: [{ id: 't-g1', at: 0, voice: '远端-1', confidence: 0.95, flags: [] }],
								},
							},
						],
						source: 'ai',
					}),
				(err: unknown) =>
					err instanceof OpenPlatformConflictError && err.code === 'PROTECTED_ROW_OVERLAP',
			)
			// (c) Direct same-key AI overwrite of take.asr -> PROTECTED_ROW_OVERLAP
			assert.throws(
				() =>
					vault.applyTimelineClipEdits(mtgTakeGuard.id, {
						upserts: [
							{
								track: 'remote',
								kind: 'take.asr',
								key: 'take-3-5',
								basis: 'ai-hijack',
								value: {
									base: [3, guardPieces.length],
									pcm: [19_200, 32_000],
									pieces: tokenizeLosslessPieces('被篡改。'),
									times: [
										[19_200, 23_000],
										[23_000, 27_000],
										[27_000, 32_000],
									],
								},
							},
						],
						source: 'ai',
					}),
				(err: unknown) =>
					err instanceof OpenPlatformConflictError && err.code === 'PROTECTED_ROW_OVERLAP',
			)
			// Revision and displayed take remain untouched
			const afterGuard = vault.getMeeting(mtgTakeGuard.id)!
			assert.equal(afterGuard.transcriptRevision, expectedGuardRev)
			assert.equal(afterGuard.turns[1]!.text, '没问题。')
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('preserves Sync v3 dual-track block seq ordering when cross-track barrier seals opposite track', async () => {
		// Reproduces P1 #1: mic batch seals while remote has an unsealed ready tail;
		// publication seq order MUST match composeTimeline(blocks, clips) so Sync v3 bundle validates cleanly.
		const dir = mkdtempSync(join(tmpdir(), 'roso-p1-dual-seq-'))
		const vault = new WorkspaceVault(dir)
		const onEventByTrack: Partial<Record<'remote' | 'mic', (ev: SttTranscriptEvent) => void>> = {}
		const fakeStt: SttProvider = {
			id: 'mock',
			capabilities: {
				supportsStreaming: true,
				supportsDiarization: false,
				supportsHotwords: false,
				supportedLanguages: ['en', 'zh'],
			},
			async createStreamSession(opts) {
				onEventByTrack[opts.track] = opts.onEvent
				return {
					pushPcm() {},
					commit() {},
					async flush() {},
					async close() {},
				}
			},
			async probeConnection() {
				return { ok: true, latencyMs: 1, message: 'ok' }
			},
		}
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => fakeStt,
			getLlmProvider: () => new MockLlmProvider(),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({
				title: 'Dual Barrier Sync v3',
				scene: '技术评审',
				mode: 'dual',
			})
			await orch.startMeeting(mtg.id)
			const tone = createTone(16_000) // 1s voiced
			const silence = new Int16Array(16_000) // 1s silence

			// Remote speaks a short ready sentence (<18 words, <10s, stays unsealed until pause/barrier)
			orch.ingestPcmFrame(mtg.id, 'remote', tone)
			orch.ingestPcmFrame(mtg.id, 'mic', silence)
			onEventByTrack.remote?.({
				type: 'delta',
				track: 'remote',
				speakerLabel: '远端',
				text: 'Can you confirm the rollout date?',
				startMs: 0,
				endMs: 1000,
			})
			// Keep remote voiced/active (no 1.8s silence yet) while advancing >2s so remote tail is readyAge-eligible when barrier arms it
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(16_000))
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(16_000))

			// Mic delivers a long sentence (>=18 words) that immediately arms mic; advancing 2.1s seals mic and triggers remote cross-track barrier
			onEventByTrack.mic?.({
				type: 'delta',
				track: 'mic',
				speakerLabel: '我',
				text: 'Yes we confirmed the rollout date with every single engineering manager across the organization earlier this morning and locked the schedule.',
				startMs: 1000,
				endMs: 2000,
			})
			// Advance remote PCM first so remote tail's age (>=2s) is eligible the moment mic seals and triggers the cross-track barrier
			orch.ingestPcmFrame(mtg.id, 'remote', createTone(34_000))
			orch.ingestPcmFrame(mtg.id, 'mic', createTone(34_000))
			await Promise.resolve()

			const bundle = vault.exportMeetingBundle(mtg.id)
			assert.ok(bundle)
			assert.equal(bundle.turns.length, 2)
			assert.equal(bundle.turns[0]?.track, 'remote')
			assert.equal(bundle.turns[1]?.track, 'mic')
			// Sync v3 ingress validation MUST PASS without turn order / speaker mismatch!
			assert.doesNotThrow(() => normalizeIncomingBundleToV3(bundle))
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('persists dirtyTurnIds on localized historical edits and acknowledges only sent dirty turns on LLM runs', async () => {
		// Reproduces P1 #2: vault must persist dirty-only progress updates, and >12 dirty turns must drain cleanly across runs
		const dir = mkdtempSync(join(tmpdir(), 'roso-p1-dirty-'))
		const vault = new WorkspaceVault(dir)
		const seenPrompts: string[] = []
		const fakeLlm: LlmProvider = {
			id: 'mock',
			modelName: 'fake-dirty',
			async generateText() {
				return 'ok'
			},
			async generateWithTools(opts) {
				seenPrompts.push(opts.userPrompt)
				return { text: 'ok', toolCalls: [] }
			},
			async probeConnection() {
				return { ok: true, latencyMs: 1, message: 'ok' }
			},
		}
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => fakeLlm,
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({
				title: 'Dirty Persistence',
				scene: '技术评审',
				mode: 'remote',
			})
			const turns: TranscriptTurn[] = Array.from({ length: 40 }, (_, i) => ({
				id: `t-${i + 1}`,
				at: `00:${String(i).padStart(2, '0')}`,
				track: 'remote',
				speaker: '远端-1',
				text: `Original line ${i + 1}.`,
				startMs: i * 1000,
				endMs: i * 1000 + 800,
				final: true,
			}))
			const r1 = vault.putMeetingTranscript(mtg.id, {
				completeSnapshot: true,
				ifMatchRevision: 0,
				turns,
			})
			vault.saveRosoProgress(mtg.id, {
				lastProcessedTurnId: 't-40',
				lastProcessedTurnSeq: 40,
				incrementalRunsSinceConsolidation: 5,
				turnsSinceConsolidation: 40,
				charsSinceConsolidation: 5000,
				annotationsSinceConsolidation: 0,
			})

			// Edit 13 localized historical turns behind cursor 40 -> vault MUST persist all 13 dirtyTurnIds!
			const edited = turns.map((t, idx) =>
				idx >= 1 && idx <= 13 ? { ...t, text: `Fixed historical line ${idx + 1}.` } : t,
			)
			vault.putMeetingTranscript(mtg.id, {
				completeSnapshot: true,
				ifMatchRevision: r1.revision,
				turns: edited,
			})
			const afterEditProg = vault.getMeeting(mtg.id)?.rosoProgress
			assert.equal(afterEditProg?.lastProcessedTurnSeq, 40)
			assert.equal(afterEditProg?.dirtyTurnIds?.length, 13)

			// Trigger consolidation run -> sends first 12 dirty turns, MUST keep the 13th dirty turn (t-14)!
			await orch.runWorkspaceJob(mtg.id)
			const afterRun1 = vault.getMeeting(mtg.id)?.rosoProgress
			assert.deepEqual(afterRun1?.dirtyTurnIds, ['t-14'])
			assert.ok(seenPrompts[0]?.includes('Fixed historical line 2.'))
			assert.ok(!seenPrompts[0]?.includes('Fixed historical line 14.'))

			// Second run sends t-14 and clears remaining dirtyTurnIds!
			await orch.runWorkspaceJob(mtg.id)
			const afterRun2 = vault.getMeeting(mtg.id)?.rosoProgress
			assert.equal(afterRun2?.dirtyTurnIds, undefined)
			assert.ok(seenPrompts[1]?.includes('Fixed historical line 14.'))
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('allocates monotonic action IDs after removeActionId and deduplicates legacy IDs before saveNotes', async () => {
		// 1. Direct unit test on applyWorkspaceToolCall: deleting act-2 then adding must allocate act-4 (never act-3!)
		const ws: WorkspaceDocument = {
			meetingId: 'mtg-unit',
			revision: 1,
			entities: [],
			executiveSummary: {
				overview: 'Init',
				decisions: [],
				actions: [
					{ id: 'act-1', text: 'A1', done: false },
					{ id: 'act-2', text: 'A2', done: false },
					{ id: 'act-3', text: 'A3', done: false },
				],
			},
			timelineNodes: [],
		}
		applyWorkspaceToolCall(ws, {
			id: 'tc-1',
			name: 'update_executive_summary',
			arguments: { removeActionId: 'act-2' },
		})
		applyWorkspaceToolCall(ws, {
			id: 'tc-2',
			name: 'update_executive_summary',
			arguments: { addAction: { text: 'A4', owner: 'Zheng' } },
		})
		const ids1 = ws.executiveSummary.actions.map((a) => a.id)
		assert.deepEqual(ids1, ['act-1', 'act-3', 'act-4'])

		// Same-call removeActionId + addAction must also never collide
		applyWorkspaceToolCall(ws, {
			id: 'tc-3',
			name: 'update_executive_summary',
			arguments: { removeActionId: 'act-4', addAction: { text: 'A5' } },
		})
		const ids2 = ws.executiveSummary.actions.map((a) => a.id)
		assert.equal(new Set(ids2).size, ids2.length)
		assert.deepEqual(ids2, ['act-1', 'act-3', 'act-5'])

		// 2. Full orchestrator consolidation on a completed meeting with removed + added actions must NOT throw DUPLICATE_ACTION_ID!
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-actid-'))
		const vault = new WorkspaceVault(dir)
		const telemetryErrors: string[] = []
		const fakeActLlm: LlmProvider = {
			id: 'mock-act-llm',
			modelName: 'mock-act',
			async generateText() {
				return ''
			},
			async generateWithTools({ executeTool }) {
				const c1: LlmToolCall = {
					id: 'tc-run-1',
					name: 'update_executive_summary',
					arguments: { removeActionId: 'act-2' },
				}
				const c2: LlmToolCall = {
					id: 'tc-run-2',
					name: 'update_executive_summary',
					arguments: { addAction: { text: 'Follow up with team', owner: 'Alice' } },
				}
				await executeTool(c1)
				await executeTool(c2)
				return { text: 'done', toolCalls: [c1, c2] }
			},
			async probeConnection() {
				return { ok: true, latencyMs: 1, message: 'ok' }
			},
		}
		const orch = new MeetingOrchestrator({
			vault,
			onEvent: (ev) => {
				if (ev.type === 'telemetry_event' && ev.entry.status === 'error') {
					telemetryErrors.push(`${ev.entry.label}: ${ev.entry.detail ?? ''}`)
				}
			},
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => fakeActLlm,
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({
				title: 'Action ID Test',
				scene: '技术评审',
				mode: 'remote',
			})
			vault.putMeetingTranscript(mtg.id, {
				completeSnapshot: true,
				ifMatchRevision: 0,
				turns: [
					{
						id: 't-1',
						at: '00:01',
						track: 'remote',
						speaker: '远端-1',
						text: 'We should follow up with team.',
						startMs: 1000,
						endMs: 3000,
						final: true,
					},
				],
			})
			vault.saveWorkspace(mtg.id, {
				meetingId: mtg.id,
				revision: 2,
				entities: [],
				executiveSummary: {
					overview: 'Init',
					decisions: [],
					actions: [
						{ id: 'act-1', text: 'Keep 1', done: false },
						{ id: 'act-2', text: 'Drop 2', done: false },
						{ id: 'act-3', text: 'Keep 3', done: false },
					],
				},
				timelineNodes: [],
			})
			vault.updateMeetingStatus(mtg.id, { status: 'completed', durationSec: 10 })

			await orch.runWorkspaceJob(mtg.id, undefined, { forceConsolidation: true })
			assert.deepEqual(telemetryErrors, [])
			const after = vault.getMeeting(mtg.id)!
			const actionIds = after.notes.actions.map((a) => a.id)
			assert.equal(new Set(actionIds).size, actionIds.length)
			assert.deepEqual(actionIds, ['act-1', 'act-3', 'act-4'])
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('aborts in-flight post-meeting Audio-Jev when a new live recording starts and resumes it on discardMeeting', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-jev-yield-'))
		const vault = new WorkspaceVault(dir)
		let firstCallStarted!: () => void
		const firstCallStartedP = new Promise<void>((r) => {
			firstCallStarted = r
		})
		let callCount = 0
		let firstAborted = false
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => new MockSttProvider(),
			getLlmProvider: () => new MockLlmProvider(),
			analyzeTurnParalinguistics: async ({ signal }) => {
				callCount += 1
				if (callCount === 1) {
					firstCallStarted()
					return await new Promise((_resolve, reject) => {
						signal?.addEventListener(
							'abort',
							() => {
								firstAborted = true
								reject(new DOMException('aborted', 'AbortError'))
							},
							{ once: true },
						)
					})
				}
				return {
					emotion: 'happy' as const,
					emotionLabel: '积极乐观',
					emotionConfidence: 0.91,
					conflictScore: 0.05,
					hesitationScore: 0.05,
					urgencyScore: 0.2,
				}
			},
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtgA = vault.createMeeting({ title: 'Audio-Jev Yield Source', mode: 'remote' })
			const wavA = vault.audioPath(mtgA.dirName, 'remote')
			const wA = new IncrementalWavWriter(wavA, 16_000, 1)
			wA.appendPcm16(createTone(3 * 16_000))
			wA.close()
			vault.putMeetingTranscript(mtgA.id, {
				completeSnapshot: true,
				ifMatchRevision: 0,
				turns: [
					{
						id: 't-jev-1',
						at: '00:00',
						track: 'remote',
						speaker: '远端-1',
						text: '这是一句足够长用于触发会后副语言情感分析的发言内容。',
						startMs: 0,
						endMs: 3000,
						final: true,
					},
				],
			})
			await orch.endMeeting(mtgA.id)
			await firstCallStartedP

			// Cloud Decision 2 does not contend for local GPU, so starting meeting B keeps mtgA running;
			// deleting mtgA aborts its in-flight request cleanly.
			const mtgB = vault.createMeeting({ title: 'Concurrent Live', mode: 'mic' })
			await orch.startMeeting(mtgB.id)
			assert.equal(
				firstAborted,
				false,
				'cloud Decision 2 fetch must not abort on concurrent live start',
			)
			await orch.deleteMeeting(mtgA.id)
			assert.equal(
				firstAborted,
				true,
				'deleting meeting must abort its in-flight paralinguistic request',
			)
			await orch.discardMeeting(mtgB.id)
			assert.equal(callCount, 1)

			// If startMeeting fails inside MeetingBatchCoordinator init, capture token & writers clean up cleanly so retry succeeds!
			const mtgC = vault.createMeeting({ title: 'Start Init Rollback', mode: 'remote' })
			const wavC = vault.audioPath(mtgC.dirName, 'remote')
			const wC = new IncrementalWavWriter(wavC, 16_000, 1)
			wC.appendPcm16(createTone(16_000))
			wC.close()
			vault.updateMeetingStatus(mtgC.id, { status: 'paused', durationSec: 1 })
			const origRecord = vault.recordCaptureJournalOutcome.bind(vault)
			let failOnce = true
			vault.recordCaptureJournalOutcome = ((...args: Parameters<typeof origRecord>) => {
				if (failOnce) {
					failOnce = false
					throw new Error('SIMULATED_DB_BUSY')
				}
				return origRecord(...args)
			}) as typeof vault.recordCaptureJournalOutcome
			const batchOrch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLiveBatchSttProvider: () => ({
					id: 'larky-mai',
					modelName: 'MAI-Transcribe-2.5',
					async transcribeBuffer() {
						return { provider: 'larky-mai', model: 'MAI', timingMode: 'exact_word', phrases: [] }
					},
				}),
				getLlmProvider: () => new MockLlmProvider(),
				periodicIntervalMs: 600_000,
				idleAutoEndMs: 600_000,
			})
			try {
				await assert.rejects(() => batchOrch.startMeeting(mtgC.id), /SIMULATED_DB_BUSY/)
				assert.equal(batchOrch.isRecordingActive(mtgC.id), false)
				// Subsequent startMeeting MUST succeed (capture token was NOT leaked!)
				const startedC = await batchOrch.startMeeting(mtgC.id)
				assert.equal(startedC.status, 'live')
				assert.equal(batchOrch.isRecordingActive(mtgC.id), true)
			} finally {
				vault.recordCaptureJournalOutcome = origRecord
				await batchOrch.closeAll()
			}
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('runs Decision 2 paralinguistics live during recording without GPU yield and records Gemini token usage', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-orch-d2-para-'))
		const vault = new WorkspaceVault(dir)
		let sttEmit: ((ev: SttTranscriptEvent) => void) | undefined
		const events: LiveWsEvent[] = []
		const capturedInputs: Array<{ text?: string; destinationPolicy?: string }> = []
		const fakeStt: SttProvider = {
			id: 'fake-stt',
			capabilities: {
				supportsStreaming: true,
				supportsDiarization: false,
				supportsHotwords: false,
				supportedLanguages: ['zh'],
			},
			async createStreamSession(opts) {
				if (opts.track === 'remote') sttEmit = opts.onEvent
				return { pushPcm() {}, commit() {}, async close() {} }
			},
		}
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => fakeStt,
			getLlmProvider: () => new MockLlmProvider(),
			isParalinguisticsEnabled: () => true,
			analyzeTurnParalinguistics: async ({ text, destinationPolicy, onUsage }) => {
				capturedInputs.push({ text, destinationPolicy })
				onUsage?.({ provider: 'gemini', inputTokens: 690, inputBytes: 4200 })
				return {
					emotion: 'calm',
					emotionLabel: 'Calm / Neutral',
					emotionConfidence: 0.54,
					conflictScore: 0.56,
					hesitationScore: 0.22,
					urgencyScore: 0.18,
					latencyMs: 520,
					model: 'gemini-decision-2',
				}
			},
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({ title: 'Decision 2 Live Tone Test', mode: 'remote' })
			await orch.startMeeting(mtg.id)
			orch.ingestPcmFrame(mtg.id, 'remote', new Int16Array(16000 * 4).fill(900))
			sttEmit?.({
				type: 'final',
				track: 'remote',
				speakerLabel: '远端',
				text: '错了，一样的呀。那就是说，你也没有东西比啊，是吧？',
				startMs: 0,
				endMs: 3600,
			})
			await new Promise((r) => setTimeout(r, 80))

			const liveDetail = vault.getMeeting(mtg.id)
			assert.equal(capturedInputs.length, 1)
			assert.match(capturedInputs[0]?.text ?? '', /错了，一样的呀/)
			assert.equal(capturedInputs[0]?.destinationPolicy, 'cloud_allowed')
			assert.equal(liveDetail?.turns[0]?.paralinguistics?.model, 'gemini-decision-2')
			assert.equal(liveDetail?.turns[0]?.paralinguistics?.conflictScore, 0.56)
			// Decision 2 calibrated conflict threshold (0.48) fires tension telemetry on 0.56
			assert.ok(
				events.some(
					(e) =>
						e.type === 'telemetry_event' &&
						e.entry.kind === 'audio_jev' &&
						e.entry.status === 'fallback' &&
						e.entry.label === '语气冲突预警',
				),
			)
			const usage = vault.getMeetingUsage(mtg.id)
			const d2Row = usage?.byModel.find((m) => m.model === 'gemini-decision-2')
			assert.ok(d2Row, 'usage stats should record gemini-decision-2')
			assert.equal(d2Row.provider, 'gemini')
			assert.equal(d2Row.inputTokens, 690)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('marks annotation failed if LLM throws after resolve_annotation, recovers stale revising on boot, and deduplicates overlapping actions', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-ann-hardening-'))
		const vault = new WorkspaceVault(dir)
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => ({
				id: 'mock',
				modelName: 'mock',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: true,
					supportedLanguages: ['zh', 'en'],
				},
				createStreamSession: async () => ({
					pushPcm: () => {},
					commit: () => {},
					close: async () => {},
				}),
				transcribeFile: async () => [],
			}),
			getLlmProvider: () => ({
				id: 'flaky-llm',
				modelName: 'group/workflow',
				async generateText() {
					return ''
				},
				async generateWithTools({ userPrompt, executeTool }) {
					const m = /ANNOTATION_ID=(\S+)/.exec(userPrompt)
					// Simulate LLM calling resolve_annotation and then throwing before Phase 3 DB commit
					await executeTool({
						id: 'tc-res',
						name: 'resolve_annotation',
						arguments: { annotationId: m?.[1] ?? '', summary: 'renamed Exa -> Aether' },
					})
					throw new Error('upstream 502 after tool turn')
				},
			}),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			const mtg = vault.createMeeting({ title: 'Annotation Hardening', mode: 'dual' })
			const ann = await orch.submitAnnotation({
				meetingId: mtg.id,
				scope: 'workspace',
				targetId: 'ent-1',
				quote: 'Exa',
				note: 'Aether',
			})
			await new Promise((r) => setTimeout(r, 80))

			const after = vault.getMeeting(mtg.id)?.annotations.find((a) => a.id === ann.id)
			assert.equal(
				after?.status,
				'failed',
				'annotation must transition to failed if error occurs after resolve_annotation',
			)

			// Verify boot recovery clears any stale revising annotations left by a prior crash
			vault.upsertAnnotation({
				id: 'ann-stale-boot',
				meetingId: mtg.id,
				scope: 'workspace',
				targetId: 'ent-2',
				quote: 'Lyft',
				note: 'LIFT',
				status: 'revising',
				createdAt: new Date().toISOString(),
			})
			vault.close()
			const reopened = new WorkspaceVault(dir)
			const bootOrch = new MeetingOrchestrator({
				vault: reopened,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => ({
					id: 'offline-boot-llm',
					async generateText() {
						throw new Error('offline')
					},
					async generateWithTools() {
						throw new Error('offline')
					},
				}),
			})
			try {
				await bootOrch.rehydrateOnBoot()
				const recovered = reopened
					.getMeeting(mtg.id)
					?.annotations.find((a) => a.id === 'ann-stale-boot')
				assert.equal(recovered?.status, 'failed')
				assert.ok(recovered?.result)
			} finally {
				await bootOrch.closeAll()
				reopened.close()
			}

			// Verify update_executive_summary deduplicates punctuation & substring-contained actions
			const ws: import('../shared/types.ts').WorkspaceDocument = {
				meetingId: mtg.id,
				revision: 0,
				executiveSummary: { overview: '', decisions: [], actions: [] },
				entities: [],
				timelineNodes: [],
			}
			applyWorkspaceToolCall(ws, {
				id: 'a1',
				name: 'update_executive_summary',
				arguments: { addAction: { text: '整理 Agent 架构升级路线图', owner: '我' } },
			})
			applyWorkspaceToolCall(ws, {
				id: 'a2',
				name: 'update_executive_summary',
				arguments: { addAction: { text: '整理 Agent 架构升级路线图。', owner: '我' } },
			})
			applyWorkspaceToolCall(ws, {
				id: 'a3',
				name: 'update_executive_summary',
				arguments: {
					addAction: { text: '整理 Agent 架构升级路线图（含 Q2 里程碑）', owner: '我' },
				},
			})
			assert.equal(ws.executiveSummary.actions.length, 1)
			assert.equal(
				ws.executiveSummary.actions[0]!.text,
				'整理 Agent 架构升级路线图（含 Q2 里程碑）',
			)
		} finally {
			await orch.closeAll()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('synchronizes review copilot error corrections across notes, transcript, workspace, entities, docs, meta, and glossary', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-copilot-asset-sync-'))
		const vault = new WorkspaceVault(dir)
		const events: LiveWsEvent[] = []
		let seenPrompt = ''
		const orch = new MeetingOrchestrator({
			vault,
			getSttProvider: () => ({
				id: 'mock',
				modelName: 'mock',
				capabilities: {
					supportsStreaming: true,
					supportsDiarization: false,
					supportsHotwords: true,
					supportedLanguages: ['zh', 'en'],
				},
				createStreamSession: async () => ({
					pushPcm: () => {},
					commit: () => {},
					close: async () => {},
				}),
				transcribeFile: async () => [],
			}),
			getLlmProvider: () => ({
				id: 'copilot-sync-llm',
				modelName: 'group/workflow',
				async generateText() {
					return ''
				},
				async generateWithTools({ userPrompt, executeTool }) {
					seenPrompt = userPrompt
					// Exercise read + full cross-asset correction tools in one copilot turn
					const nodeRes = await executeTool({
						id: 'c-read-node',
						name: 'read_workspace_node',
						arguments: { nodeId: 'node-1' },
					})
					assert.equal((nodeRes as { ok: boolean }).ok, true)
					const trRes = await executeTool({
						id: 'c-read-tr',
						name: 'read_transcript',
						arguments: { query: 'Exa', limit: 5 },
					})
					assert.equal((trRes as { returned: number }).returned, 2)
					const docRes = await executeTool({
						id: 'c-read-doc',
						name: 'read_meeting_doc',
						arguments: { slug: 'deep-dive' },
					})
					assert.equal((docRes as { ok: boolean }).ok, true)

					await executeTool({
						id: 'c-replace',
						name: 'replace_term_globally',
						arguments: { wrong: 'Exa', right: 'Aether' },
					})
					await executeTool({
						id: 'c-turn',
						name: 'update_transcript_turn',
						arguments: {
							turnId: 't-2',
							text: '确认 Q2 上线 Aether 检索网关。',
							speaker: 'Qiongfang Zhang',
						},
					})
					await executeTool({
						id: 'c-notes',
						name: 'update_post_meeting_notes',
						arguments: {
							overview: '确认采用 Aether 引擎并于 Q2 上线。',
							removeDecision: 'Q1 上线',
							addDecision: 'Q2 上线 Aether 检索网关',
							updateAction: {
								id: 'act-1',
								text: 'Q2 完成 Aether 接入验证',
								owner: 'Qiongfang Zhang',
							},
							addRisk: '高并发场景需提前压测',
						},
					})
					await executeTool({
						id: 'c-doc',
						name: 'update_meeting_doc',
						arguments: {
							slug: 'deep-dive',
							content: '# Aether 调研\n\n已修正为 Aether 并补充 Q2 计划。',
						},
					})
					await executeTool({
						id: 'c-meta',
						name: 'update_meeting_meta',
						arguments: { description: '对齐 Aether Q2 上线方案' },
					})
					await executeTool({
						id: 'c-hw',
						name: 'update_meeting_hotwords',
						arguments: { hotwords: ['Aether', 'LIFT'] },
					})
					// Return empty text to verify deterministic asset-sync summary fallback
					return { text: '', toolCalls: [] }
				},
			}),
			onEvent: (ev) => events.push(ev),
			periodicIntervalMs: 600_000,
			idleAutoEndMs: 600_000,
		})
		try {
			// Verify ASCII word boundary safety in replaceTermsInText
			assert.equal(
				replaceTermsInText(
					'We tried Exa as a concrete example and exact match, 用Exa搜索',
					['Exa'],
					'Aether',
				),
				'We tried Aether as a concrete example and exact match, 用Aether搜索',
			)

			const mtg = vault.createMeeting({
				title: 'Exa 架构复盘',
				mode: 'dual',
				attendees: [{ name: 'Qiongfang Zhang' }],
			})
			vault.upsertPerson({ name: 'Qiongfang Zhang', aliases: ['Qiongfang'] })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-1',
				at: '00:05',
				track: 'mic',
				speaker: '我',
				text: 'We evaluated Exa for this exact example.',
				startMs: 5000,
				endMs: 9000,
				final: true,
			})
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-2',
				at: '00:12',
				track: 'remote',
				speaker: '远端-1',
				text: '确认 Q1 上线 Exa 检索网关。',
				startMs: 12_000,
				endMs: 16_000,
				final: true,
			})
			vault.saveWorkspace(mtg.id, {
				meetingId: mtg.id,
				revision: 1,
				executiveSummary: {
					overview: '评估 Exa 检索架构。',
					decisions: ['Q1 上线 Exa'],
					actions: [{ id: 'act-1', text: 'Q1 完成 Exa 接入', owner: '我', done: false }],
				},
				entities: [
					{
						id: 'ent-1',
						name: 'Exa',
						kind: 'project',
						aliases: [],
					},
				],
				timelineNodes: [
					{
						id: 'node-1',
						time: '00:05',
						title: 'Exa 讨论',
						blocks: [
							{
								id: 'blk-1',
								type: 'markdown',
								content: '评估 Exa 架构。',
								anchors: ['t-1'],
								revision: 1,
							},
						],
					},
				],
			})
			vault.saveNotes(mtg.id, {
				overview: '评估 Exa 检索架构。',
				decisions: ['Q1 上线 Exa'],
				actions: [{ id: 'act-1', text: 'Q1 完成 Exa 接入', owner: '我', done: false }],
				risks: ['Exa 配额不足'],
				chapters: [{ at: 5, label: 'Exa 方案评审' }],
			})
			vault.putMeetingDoc(mtg.id, {
				slug: 'deep-dive',
				kind: 'report',
				title: 'Exa 调研报告',
				content: '# Exa\n\n初步评估 Exa 能力。',
				source: 'user',
			})
			vault.updateMeetingStatus(mtg.id, { status: 'completed' })

			const reply = await orch.askCopilot(
				mtg.id,
				'Exa 拼错了应该是 Aether，另外 t-2 是 Qiongfang 说的且改到 Q2 上线，帮我同步改掉全部资产。',
				[
					{ role: 'user', text: '列出刚才的待办' },
					{ role: 'ai', text: '目前只有 Q1 完成 Exa 接入。' },
				],
			)

			assert.match(seenPrompt, /Recent Conversation:/)
			assert.match(reply, /已同步修正以下资产/)
			assert.match(reply, /逐字稿/)
			assert.match(reply, /终版纪要/)
			assert.match(reply, /工作区与实体/)
			assert.match(reply, /会议文档/)

			const updated = vault.getMeeting(mtg.id)!
			// 1. Transcript updated with ASCII boundary intact ("example"/"exact" preserved)
			assert.equal(updated.turns[0]!.text, 'We evaluated Aether for this exact example.')
			assert.equal(updated.turns[1]!.text, '确认 Q2 上线 Aether 检索网关。')
			assert.equal(updated.turns[1]!.speaker, 'Qiongfang Zhang')

			// 2. Post-meeting notes updated across overview, decisions, actions, and risks
			assert.equal(updated.notes.overview, '确认采用 Aether 引擎并于 Q2 上线。')
			assert.deepEqual(updated.notes.decisions, ['Q2 上线 Aether 检索网关'])
			assert.equal(updated.notes.actions[0]!.text, 'Q2 完成 Aether 接入验证')
			assert.equal(updated.notes.actions[0]!.owner, 'Qiongfang Zhang')
			assert.deepEqual(updated.notes.risks, ['Aether 配额不足', '高并发场景需提前压测'])
			assert.equal(updated.notes.chapters[0]!.label, 'Aether 方案评审')

			// 3. Workspace timeline, executive summary, and entity (with old name preserved as alias) synced
			assert.equal(updated.workspace.entities[0]!.name, 'Aether')
			assert.ok(updated.workspace.entities[0]!.aliases.includes('Exa'))
			assert.equal(updated.workspace.timelineNodes[0]!.title, 'Aether 讨论')
			assert.equal(
				updated.workspace.executiveSummary.overview,
				'确认采用 Aether 引擎并于 Q2 上线。',
			)

			// 4. Meeting title, description, attached doc, and glossary all synced
			assert.equal(updated.title, 'Aether 架构复盘')
			assert.equal(updated.description, '对齐 Aether Q2 上线方案')
			const updatedDoc = vault.getMeetingDoc(mtg.id, 'deep-dive')
			assert.equal(updatedDoc?.title, 'Aether 调研报告')
			assert.match(updatedDoc?.content ?? '', /已修正为 Aether 并补充 Q2 计划/)
			assert.ok(vault.getGlossary().includes('Aether'))

			// 5. All live WS broadcasts emitted for instant UI sync
			assert.ok(events.some((e) => e.type === 'transcript_updated'))
			assert.ok(events.some((e) => e.type === 'workspace_updated'))
			assert.ok(events.some((e) => e.type === 'notes_updated'))
			assert.ok(events.some((e) => e.type === 'documents_updated'))
			assert.ok(events.some((e) => e.type === 'meeting_status'))

			// 6. Explicit empty translation clears stale translation even when source text is unchanged,
			//    and concurrent doc revision conflict aborts cross-asset commit atomically!
			vault.updateTurnEnrichment(mtg.id, 't-1', { translation: '旧译文' })
			assert.equal(vault.getMeeting(mtg.id)?.turns[0]?.translation, '旧译文')

			let mode: 'clear_tr' | 'doc_conflict' | 'turn_conflict' = 'clear_tr'
			const casLlm: LlmProvider = {
				id: 'cas-llm',
				modelName: 'group/workflow',
				async generateText() {
					return ''
				},
				async generateWithTools(opts) {
					if (mode === 'clear_tr') {
						await opts.executeTool({
							id: 'c-tr-clear',
							name: 'update_transcript_turn',
							arguments: { turnId: 't-1', translation: '' },
						})
						return { text: '已清空译文。', toolCalls: [] }
					}
					if (mode === 'turn_conflict') {
						await opts.executeTool({
							id: 'c-glob',
							name: 'replace_term_globally',
							arguments: { wrong: 'Aether', right: 'Nova' },
						})
						// Concurrent turn translation enrichment lands while LLM is running -> must abort whole batch!
						vault.updateTurnEnrichment(mtg.id, 't-1', { translation: '后台刚生成的新译文' })
						return { text: '尝试全局替换。', toolCalls: [] }
					}
					await opts.executeTool({
						id: 'c-turn',
						name: 'update_transcript_turn',
						arguments: { turnId: 't-1', text: 'Should rollback on doc CAS conflict.' },
					})
					await opts.executeTool({
						id: 'c-doc',
						name: 'update_meeting_doc',
						arguments: { slug: 'deep-dive', content: 'Stale doc edit' },
					})
					// Simulate concurrent external edit bumping doc revision before Phase 3 commit!
					vault.putMeetingDoc(mtg.id, {
						slug: 'deep-dive',
						kind: 'report',
						title: 'Aether 调研报告',
						content: 'Concurrent newer external revision',
						source: 'user',
					})
					return { text: '尝试提交冲突修改。', toolCalls: [] }
				},
			}
			const casOrch = new MeetingOrchestrator({
				vault,
				getSttProvider: () => new MockSttProvider(),
				getLlmProvider: () => casLlm,
			})
			try {
				await casOrch.askCopilot(mtg.id, '清空 t-1 译文')
				assert.equal(
					vault.getMeeting(mtg.id)?.turns[0]?.translation,
					undefined,
					'explicit empty translation must clear persisted translation',
				)

				mode = 'doc_conflict'
				await casOrch.askCopilot(mtg.id, '修改 t-1 与文档')
				assert.equal(
					vault.getMeeting(mtg.id)?.turns[0]?.text,
					'We evaluated Aether for this exact example.',
					'concurrent doc CAS conflict must abort cross-asset mutation atomically',
				)

				mode = 'turn_conflict'
				await casOrch.askCopilot(mtg.id, '把 Aether 换成 Nova')
				const afterTurnConflict = vault.getMeeting(mtg.id)!
				assert.equal(
					afterTurnConflict.turns[0]?.translation,
					'后台刚生成的新译文',
					'newer concurrent translation must not be wiped',
				)
				assert.equal(
					afterTurnConflict.notes.overview,
					'确认采用 Aether 引擎并于 Q2 上线。',
					'turn CAS conflict must abort global notes/workspace mutation atomically instead of partial commit',
				)
			} finally {
				await casOrch.closeAll()
			}

			// 7. Paralinguistics 30s long turn ([0s, 30s)): checks LAST 12s [18s, 30s) matching extractWavClipBuffer!
			//    Verify all 3 cases via acknowledgeUnresolved: true so execution reaches schedulePostMeetingParalinguistics:
			//    (a) [0, 24s) authorized + [24, 30s) unresolved -> 0 calls;
			//    (b) [0, 30s) fully authorized -> 1 call (control);
			//    (c) [0, 10s) unresolved + [10, 30s) authorized (so last 12s [18, 30s) IS authorized!) -> 1 call & exact 12s clip!
			const { extractWavClipBuffer, resolveParalinguisticClipWindow } =
				await import('./audioIntel.ts')
			const run30sParaCase = async (
				kind: 'tail_gap' | 'all_ok' | 'head_gap_tail_ok',
			): Promise<{ calls: number; clipBytes: number }> => {
				const m = vault.createMeeting({ title: `Para-${kind}`, mode: 'remote' })
				const wavP = vault.audioPath(m.dirName, 'remote')
				const w = new IncrementalWavWriter(wavP, 16_000, 1)
				w.appendPcm16(createTone(30 * 16_000))
				w.close()
				if (kind === 'tail_gap') {
					vault.publishLiveBatchWindow(m.id, {
						track: 'remote',
						region: 0,
						loSample: 0,
						hiSample: 24 * 16_000,
						windowHash: `h-${kind}-1`,
						settledToSample: 24 * 16_000,
						destinationPolicy: 'cloud_allowed',
						owner: 'batch',
						calibrationStatus: 'done',
						plans: [
							{
								track: 'remote',
								region: 0,
								pcm: [0, 30 * 16_000],
								pieces: ['这是一段持续三十秒的长发言前段已授权但最后六秒存在未授权缺口。'],
								est: [[0, 30 * 16_000]],
								relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
								overlap: false,
								forcedCut: false,
							},
						],
					})
					vault.recordCaptureJournalOutcome(m.id, {
						track: 'remote',
						region: 0,
						loSample: 24 * 16_000,
						hiSample: 30 * 16_000,
						windowHash: `h-${kind}-gap`,
						outcome: 'unresolved',
						settledToSample: 30 * 16_000,
						destinationPolicy: 'cloud_allowed',
					})
				} else if (kind === 'all_ok') {
					vault.publishLiveBatchWindow(m.id, {
						track: 'remote',
						region: 0,
						loSample: 0,
						hiSample: 30 * 16_000,
						windowHash: `h-${kind}-1`,
						settledToSample: 30 * 16_000,
						destinationPolicy: 'cloud_allowed',
						owner: 'batch',
						calibrationStatus: 'done',
						plans: [
							{
								track: 'remote',
								region: 0,
								pcm: [0, 30 * 16_000],
								pieces: ['这是一段完整三十秒均已通过正向日志授权的长发言对照组。'],
								est: [[0, 30 * 16_000]],
								relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
								overlap: false,
								forcedCut: false,
							},
						],
					})
				} else {
					vault.recordCaptureJournalOutcome(m.id, {
						track: 'remote',
						region: 0,
						loSample: 0,
						hiSample: 10 * 16_000,
						windowHash: `h-${kind}-gap`,
						outcome: 'unresolved',
						settledToSample: 10 * 16_000,
						destinationPolicy: 'cloud_allowed',
					})
					vault.publishLiveBatchWindow(m.id, {
						track: 'remote',
						region: 0,
						loSample: 10 * 16_000,
						hiSample: 30 * 16_000,
						windowHash: `h-${kind}-ok`,
						settledToSample: 30 * 16_000,
						destinationPolicy: 'cloud_allowed',
						owner: 'batch',
						calibrationStatus: 'done',
						plans: [
							{
								track: 'remote',
								region: 0,
								pcm: [0, 30 * 16_000],
								pieces: ['这是一段前十秒缺口但末尾十八到三十秒完整正向授权的长发言。'],
								est: [[0, 30 * 16_000]],
								relativeStarts: [{ at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
								overlap: false,
								forcedCut: false,
							},
						],
					})
				}
				let calls = 0
				let clipBytes = 0
				const pOrch = new MeetingOrchestrator({
					vault,
					getSttProvider: () => new MockSttProvider(),
					getLlmProvider: () => casLlm,
					isParalinguisticsEnabled: () => true,
					analyzeTurnParalinguistics: async ({ wavPath: wp, startMs, endMs }) => {
						calls += 1
						clipBytes = extractWavClipBuffer(wp, startMs, endMs, 12).byteLength
						return null
					},
				})
				try {
					await pOrch.endMeeting(m.id, { acknowledgeUnresolved: true })
					await new Promise((r) => setTimeout(r, 60))
				} finally {
					await pOrch.closeAll()
				}
				return { calls, clipBytes }
			}

			assert.deepEqual(resolveParalinguisticClipWindow(0, 30_000, 12, 16_000), {
				safeStartMs: 18_000,
				safeEndMs: 30_000,
				loSample: 18 * 16_000,
				hiSample: 30 * 16_000,
			})
			const resTailGap = await run30sParaCase('tail_gap')
			assert.equal(resTailGap.calls, 0, '[24s, 30s) unresolved in last 12s must block cloud call')
			const resAllOk = await run30sParaCase('all_ok')
			assert.equal(resAllOk.calls, 1, 'fully authorized [0, 30s) control must invoke analyzer once')
			const resHeadGap = await run30sParaCase('head_gap_tail_ok')
			assert.equal(
				resHeadGap.calls,
				1,
				'authorized last 12s [18s, 30s) must succeed despite [0, 10s) gap',
			)
			assert.equal(resHeadGap.clipBytes, 44 + 12 * 16_000 * 2)
		} finally {
			await orch.closeAll()
			vault.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
