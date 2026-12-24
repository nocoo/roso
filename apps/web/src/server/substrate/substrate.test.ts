import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { SubstrateClient } from '../../shared/substrateClient.ts'
import { SubstrateHttpError } from '../../shared/substrateContract.ts'
import type { TranscriptTurn } from '../../shared/types.ts'
import type { ComputeBatchSttProvider } from '../compute/transcribeCompute.ts'
import { createDaemon } from '../index.ts'
import { MockLlmProvider, MockSttProvider } from '../providers.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()
		if (fn) await fn()
	}
})

function writePcm16MonoWav(filePath: string, durationMs: number): void {
	const sampleRate = 16_000
	const numSamples = Math.floor((sampleRate * durationMs) / 1000)
	const dataBytes = numSamples * 2
	const buf = Buffer.alloc(44 + dataBytes)
	buf.write('RIFF', 0)
	buf.writeUInt32LE(36 + dataBytes, 4)
	buf.write('WAVE', 8)
	buf.write('fmt ', 12)
	buf.writeUInt32LE(16, 16)
	buf.writeUInt16LE(1, 20)
	buf.writeUInt16LE(1, 22)
	buf.writeUInt32LE(sampleRate, 24)
	buf.writeUInt32LE(sampleRate * 2, 28)
	buf.writeUInt16LE(2, 32)
	buf.writeUInt16LE(16, 34)
	buf.write('data', 36)
	buf.writeUInt32LE(dataBytes, 40)
	for (let i = 0; i < numSamples; i += 1) {
		const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000)
		buf.writeInt16LE(val, 44 + i * 2)
	}
	mkdirSync(dirname(filePath), { recursive: true })
	writeFileSync(filePath, buf)
}

async function startTestDaemon(options?: {
	computeSttProviders?: Partial<Record<'mai' | 'kiwy' | 'gemini', ComputeBatchSttProvider>>
}) {
	const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-substrate-test-'))
	const daemon = createDaemon({
		workspaceDir,
		sttProvider: new MockSttProvider(),
		llmProvider: new MockLlmProvider(),
		translationLlmProvider: new MockLlmProvider(),
		computeSttProviders: options?.computeSttProviders,
		helperHttpUrl: 'http://127.0.0.1:1',
		helperWsUrl: 'ws://127.0.0.1:1',
	})
	daemon.server.listen(0, '127.0.0.1')
	await once(daemon.server, 'listening')
	cleanups.push(async () => {
		await daemon.close()
		rmSync(workspaceDir, { recursive: true, force: true })
	})
	const addr = daemon.server.address()
	assert.ok(addr && typeof addr !== 'string')
	const baseUrl = `http://127.0.0.1:${addr.port}`
	return { daemon, baseUrl, client: new SubstrateClient({ baseUrl }) }
}

describe('Stateless Meeting Substrate REST & SubstrateClient', () => {
	it('handles by-external-key with slashes, audio inspect, stateless compute transcribe, and CAS on transcript/notes/docs', async () => {
		let computeCalls = 0
		const kiwyStub: ComputeBatchSttProvider = {
			id: 'kiwy-batch-test',
			async transcribeFile(opts) {
				computeCalls += 1
				if (opts.signal?.aborted) throw new Error('Aborted')
				return [
					{
						speaker: 1,
						locale: opts.language ?? 'en-US',
						text: 'Secondary Kiwy line one',
						offsetMs: 100,
						durationMs: 900,
					},
					{
						speaker: 1,
						locale: opts.language ?? 'en-US',
						text: 'Secondary Kiwy line two',
						offsetMs: 1200,
						durationMs: 800,
					},
				]
			},
		}

		const { daemon, client, baseUrl } = await startTestDaemon({
			computeSttProviders: { kiwy: kiwyStub },
		})

		// Upsert meeting with slash & colon in externalKey
		const slashKey = 'org/teams:cal/2026-12-21#weekly'
		const upserted = (await client.upsertMeeting({
			externalKey: slashKey,
			title: 'Architecture Sync',
			status: 'completed',
			agenda: 'Review substrate API',
		})) as { created: boolean; meeting: { id: string; status: string; metaRevision?: number } }
		assert.equal(upserted.created, true)
		assert.equal(upserted.meeting.status, 'completed')
		const meetingId = upserted.meeting.id

		// Resolve via safe query endpoint + SubstrateClient helpers
		const resolved = await client.getMeetingByExternalKey(slashKey)
		assert.equal(resolved.meeting.id, meetingId)
		assert.equal(await client.resolveMeetingId({ externalKey: slashKey }), meetingId)
		assert.equal(await client.resolveMeetingId({ meetingId }), meetingId)
		assert.equal(await client.resolveIdOrExternalKey(slashKey), meetingId)
		assert.equal(await client.resolveIdOrExternalKey(meetingId), meetingId)
		await assert.rejects(
			() => client.resolveMeetingId({}),
			(err: unknown) => err instanceof SubstrateHttpError && err.code === 'MISSING_MEETING_TARGET',
		)
		await assert.rejects(
			() => client.resolveIdOrExternalKey('   '),
			(err: unknown) => err instanceof SubstrateHttpError && err.code === 'MISSING_MEETING_TARGET',
		)
		await assert.rejects(
			() => client.request('GET', '/api/meetings/by-external-key'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 400,
		)
		await assert.rejects(
			() => client.getMeetingByExternalKey('nonexistent/key'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)

		// Stage-free metadata update on completed meeting + CAS check
		const detail = daemon.vault.getMeeting(meetingId)
		assert.ok(detail)
		const metaRev = detail.metaRevision ?? 1
		await assert.rejects(
			() => client.updateMeeting(meetingId, { title: 'Stale', ifMatchRevision: metaRev + 9 }),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 409 && err.currentRevision === metaRev,
		)
		const updatedMeta = (await client.updateMeeting(meetingId, {
			title: 'Architecture Sync v2',
			agenda: 'Updated even when completed',
			ifMatchRevision: metaRev,
		})) as { changed: boolean; meeting: { title: string; agenda?: string } }
		assert.equal(updatedMeta.changed, true)
		assert.equal(updatedMeta.meeting.title, 'Architecture Sync v2')

		// Write local PCM16 WAV on remote track & inspect audio
		const remoteWavPath = daemon.vault.audioPath(detail.dirName, 'remote')
		writePcm16MonoWav(remoteWavPath, 2500)

		const audioInfo = await client.getMeetingAudio(meetingId)
		assert.equal(audioInfo.meetingId, meetingId)
		assert.equal(audioInfo.recordingActive, false)
		assert.ok(audioInfo.configuredEngines.includes('kiwy'))
		const remoteTrack = audioInfo.tracks.find((t) => t.track === 'remote')
		const micTrack = audioInfo.tracks.find((t) => t.track === 'mic')
		assert.equal(remoteTrack?.transcribable, true)
		assert.equal(remoteTrack?.storage, 'local_wav')
		assert.equal(micTrack?.transcribable, false)
		assert.equal(micTrack?.storage, 'missing')

		// Stateless compute transcribe: zero DB/transcript mutations
		const beforeTranscript = await client.getTranscript(meetingId)
		assert.equal(beforeTranscript.revision, 0)
		assert.equal(beforeTranscript.totalTurns, 0)

		const computed = await client.computeTranscribe(meetingId, {
			track: 'remote',
			engine: 'kiwy',
			language: 'en',
		})
		assert.equal(computeCalls, 1)
		assert.equal(computed.engine, 'kiwy')
		assert.equal(computed.phrases.length, 2)
		assert.equal(computed.phrases[0]?.text, 'Secondary Kiwy line one')

		const afterComputeTranscript = await client.getTranscript(meetingId)
		assert.equal(afterComputeTranscript.revision, 0)
		assert.equal(afterComputeTranscript.totalTurns, 0)

		// Validation error on bad compute request
		await assert.rejects(
			() =>
				client.request('POST', `/api/meetings/${meetingId}/compute/transcribe`, {
					track: 'invalid',
					engine: 'kiwy',
				}),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 400,
		)

		// PUT transcript with CAS, track-drop guard, and PATCH transcript
		const seedTurns: TranscriptTurn[] = [
			{
				id: 't-1',
				at: '00:00',
				track: 'remote',
				speaker: 'Alice',
				text: 'First line',
				startMs: 0,
				endMs: 1000,
				final: true,
			},
			{
				id: 't-2',
				at: '00:02',
				track: 'mic',
				speaker: 'Me',
				text: 'Second line',
				startMs: 2000,
				endMs: 3000,
				final: true,
			},
		]
		const putTx = await client.putTranscript(meetingId, {
			ifMatchRevision: 0,
			completeSnapshot: true,
			turns: seedTurns,
		})
		assert.equal(putTx.revision, 1)
		assert.equal(putTx.turnCount, 2)

		// Stale revision returns 409 with currentRevision
		await assert.rejects(
			() =>
				client.putTranscript(meetingId, {
					ifMatchRevision: 0,
					completeSnapshot: true,
					turns: seedTurns,
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 409 && err.currentRevision === 1,
		)

		// Dropping mic track without allowTrackDrop rejected with 400
		await assert.rejects(
			() =>
				client.putTranscript(meetingId, {
					ifMatchRevision: 1,
					completeSnapshot: true,
					turns: [seedTurns[0] as TranscriptTurn],
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 400 && err.code === 'TRACK_OMITTED',
		)

		// PATCH transcript: update_turn, insert_turn, replace_window, delete_turn
		const patchedTx = await client.patchTranscript(meetingId, {
			ifMatchRevision: 1,
			ops: [
				{
					op: 'update_turn',
					turnId: 't-1',
					patch: { text: 'First line corrected', speaker: 'Alice Chen' },
				},
				{
					op: 'insert_turn',
					turn: {
						id: 't-3',
						track: 'remote',
						speaker: 'Bob',
						text: 'Third line',
						startMs: 4000,
						endMs: 5000,
					},
				},
				{
					op: 'replace_window',
					track: 'mic',
					fromMs: 1500,
					toMs: 3500,
					turns: [
						{
							id: 't-2b',
							track: 'mic',
							speaker: 'Me',
							text: 'Replaced mic line',
							startMs: 2100,
							endMs: 2900,
						},
					],
				},
			],
		})
		assert.equal(patchedTx.revision, 2)
		assert.equal(patchedTx.turnCount, 3)

		const remotePage = await client.getTranscript(meetingId, {
			track: 'remote',
			offset: 0,
			limit: 1,
		})
		assert.equal(remotePage.totalTurns, 2)
		assert.equal(remotePage.turns.length, 1)
		assert.equal(remotePage.complete, false)

		// Notes GET & PUT with CAS
		const notesBefore = await client.getNotes(meetingId)
		assert.equal(notesBefore.notesRevision, 0)
		const putNotesRes = await client.putNotes(meetingId, {
			ifMatchRevision: 0,
			overview: 'Synthesized via stateless substrate',
			decisions: ['Adopt Schema v11'],
			actions: [{ id: 'act-sub-1', text: 'Ship Phase 3', owner: 'Alice', done: false }],
			risks: ['Monitor latency'],
			chapters: [{ at: 0, label: 'Opening' }],
			sourceTranscriptRevision: 2,
		})
		assert.equal(putNotesRes.notesRevision, 1)
		assert.equal(putNotesRes.notes.overview, 'Synthesized via stateless substrate')

		await assert.rejects(
			() =>
				client.putNotes(meetingId, {
					ifMatchRevision: 0,
					overview: 'Stale write',
					decisions: [],
					actions: [],
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 409 && err.currentRevision === 1,
		)

		// Action toggle via SubstrateClient
		const actionSet = await client.setActionStatus(meetingId, 'act-sub-1', true)
		assert.equal(actionSet.changed, true)
		const listedActions = (await client.listActions({ status: 'done' })) as {
			actions: Array<{ action: { id: string } }>
		}
		assert.ok(listedActions.actions.some((a) => a.action.id === 'act-sub-1'))

		// Typed meeting documents: context + report + asr-diff + CAS delete tombstone
		const ctxDoc = await client.putDocument(meetingId, 'prep-brief', {
			kind: 'context',
			title: 'Pre-Meeting Brief',
			content: 'Key glossary term: SubstrateAlpha',
			source: 'test-suite',
		})
		assert.equal(ctxDoc.created, true)
		assert.equal(ctxDoc.doc.revision, 1)

		const reportDoc = await client.putDocument(meetingId, 'workiq-deep-report', {
			kind: 'report',
			title: 'WorkIQ Verified Deep Report',
			content: '# Verified Findings\n\nConfirmed roadmap alignment.',
			source: 'workiq-agent',
			sourceTranscriptRevision: 2,
		})
		assert.equal(reportDoc.created, true)

		const allDocs = await client.listDocuments(meetingId)
		assert.equal(allDocs.docs.length, 2)
		const onlyReports = await client.listDocuments(meetingId, { kind: 'report' })
		assert.equal(onlyReports.docs.length, 1)
		assert.equal(onlyReports.docs[0]?.slug, 'workiq-deep-report')

		const fetchedReport = await client.getDocument(meetingId, 'workiq-deep-report')
		assert.match(fetchedReport.doc.content, /Confirmed roadmap alignment/)

		// Markdown read includes context doc but NOT report doc
		const ctxMd = await client.readMarkdown(meetingId, 'context.md')
		assert.match(ctxMd.content, /SubstrateAlpha/)
		assert.doesNotMatch(ctxMd.content, /Confirmed roadmap alignment/)

		// Delete doc requires valid ifMatchRevision
		await assert.rejects(
			() => client.request('DELETE', `/api/meetings/${meetingId}/documents/workiq-deep-report`),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.code === 'MISSING_IF_MATCH_REVISION',
		)
		await assert.rejects(
			() => client.deleteDocument(meetingId, 'workiq-deep-report', 99),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 409 && err.currentRevision === 1,
		)
		const deleted = await client.deleteDocument(meetingId, 'workiq-deep-report', 1)
		assert.equal(deleted.deleted, true)
		assert.equal(deleted.lastRevision, 1)

		// Delete via JSON body ifMatchRevision also works
		const tempDoc = await client.putDocument(meetingId, 'temp-note', {
			kind: 'note',
			content: 'Short brief',
		})
		const delByBody = await client.request<{ deleted: boolean }>(
			'DELETE',
			`/api/meetings/${meetingId}/documents/temp-note`,
			{ ifMatchRevision: tempDoc.doc.revision },
		)
		assert.equal(delByBody.deleted, true)

		await assert.rejects(
			() => client.getDocument(meetingId, 'workiq-deep-report'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)

		// Listing with createdFrom/createdTo and getMeeting
		const listed = await client.listMeetings({
			createdFrom: '2020-01-01T00:00:00Z',
			createdTo: '2099-01-01T00:00:00Z',
		})
		assert.ok(listed.meetings.some((m) => m.id === meetingId))
		const got = (await client.getMeeting(meetingId, { include: ['meta', 'notes'] })) as {
			meeting: { id: string }
		}
		assert.equal(got.meeting.id, meetingId)

		// Missing meeting 404 checks across substrate routes
		await assert.rejects(
			() => client.getMeetingAudio('mtg-missing'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)
		await assert.rejects(
			() => client.computeTranscribe('mtg-missing', { track: 'remote', engine: 'kiwy' }),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)
		await assert.rejects(
			() => client.getTranscript('mtg-missing'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)
		await assert.rejects(
			() => client.getNotes('mtg-missing'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)
		await assert.rejects(
			() => client.listDocuments('mtg-missing'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)
		await assert.rejects(
			() => client.getDocument('mtg-missing', 'slug'),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 404,
		)

		// Validation 400 checks on PUT/PATCH transcript, PUT notes, PUT doc
		await assert.rejects(
			() => client.request('PUT', `/api/meetings/${meetingId}/transcript`, { bad: true }),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 400,
		)
		await assert.rejects(
			() => client.request('PATCH', `/api/meetings/${meetingId}/transcript`, { ops: [] }),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 400,
		)
		await assert.rejects(
			() => client.request('PUT', `/api/meetings/${meetingId}/notes`, { bad: true }),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 400,
		)
		await assert.rejects(
			() =>
				client.request('PUT', `/api/meetings/${meetingId}/documents/bad-doc`, { kind: 'invalid' }),
			(err: unknown) => err instanceof SubstrateHttpError && err.status === 400,
		)

		// Recording-active guards on transcript PUT/PATCH and notes PUT, while context doc PUT refreshes hotwords
		await client.request('POST', `/api/meetings/${meetingId}/start`)
		await assert.rejects(
			() =>
				client.putTranscript(meetingId, {
					ifMatchRevision: 2,
					completeSnapshot: true,
					turns: seedTurns,
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 409 && err.code === 'RECORDING_ACTIVE',
		)
		await assert.rejects(
			() =>
				client.patchTranscript(meetingId, {
					ops: [{ op: 'delete_turn', turnId: 't-1' }],
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 409 && err.code === 'RECORDING_ACTIVE',
		)
		await assert.rejects(
			() =>
				client.putNotes(meetingId, {
					ifMatchRevision: 1,
					overview: 'blocked during capture',
					decisions: [],
					actions: [],
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError && err.status === 409 && err.code === 'RECORDING_ACTIVE',
		)
		const liveCtxDoc = await client.putDocument(meetingId, 'live-hotwords', {
			kind: 'context',
			title: 'Hotwords',
			content: 'Terms: ZymurgyEngine',
		})
		assert.equal(liveCtxDoc.created, true)
		await client.request('POST', `/api/meetings/${meetingId}/end`)

		// Redirect rejection & SubstrateHttpError.toJSON coverage
		const redirServer = createServer((_req, res) => {
			res.writeHead(302, { Location: `${baseUrl}/api/live` })
			res.end()
		})
		redirServer.listen(0, '127.0.0.1')
		await once(redirServer, 'listening')
		cleanups.push(() => new Promise<void>((resolve) => redirServer.close(() => resolve())))
		const redirAddr = redirServer.address()
		assert.ok(redirAddr && typeof redirAddr !== 'string')
		const redirClient = new SubstrateClient({ baseUrl: `http://127.0.0.1:${redirAddr.port}` })
		await assert.rejects(
			() => redirClient.request('GET', '/api/live'),
			(err: unknown) => {
				assert.ok(err instanceof SubstrateHttpError)
				assert.equal(err.code, 'REDIRECT_REJECTED')
				const json = err.toJSON()
				assert.equal(json.status, 302)
				assert.equal(json.error, 'REDIRECT_REJECTED')
				return true
			},
		)
	})

	it('isolates context:read plugin snapshots to kind=context docs only and feeds meetingBrief hotwords', async () => {
		const { daemon, client } = await startTestDaemon()
		const mtg = daemon.vault.createMeeting({ title: 'Brief & Plugin Isolation' })

		await client.putDocument(mtg.id, 'prep-brief', {
			kind: 'context',
			title: 'Prep Glossary',
			content: 'Glossary: NebulaRouter',
		})
		await client.putDocument(mtg.id, 'workiq-report', {
			kind: 'report',
			title: 'Confidential External Report',
			content: 'SecretExternalReportToken',
		})

		// Deterministic hotwords pick up short kind=context doc but not report doc
		const hotwords = daemon.orchestrator.buildMeetingHotwords(daemon.vault.getMeeting(mtg.id))
		assert.ok(hotwords.includes('NebulaRouter'))
		assert.ok(!hotwords.includes('SecretExternalReportToken'))

		// Plugin run with weekly-report succeeds & snapshot stays clean
		const runRes = await client.request<{ run: { status: string } }>(
			'POST',
			'/api/plugins/weekly-report/run',
			{ commandId: 'follow-up-email', scope: 'meeting', meetingIds: [mtg.id] },
		)
		assert.equal(runRes.run.status, 'succeeded')

		// Stateless LLM transcript fusion compute (zero DB mutation, supports fallback)
		const fused = await client.request<{
			meetingId: string
			track: string
			turns: TranscriptTurn[]
			fallbackUsed: boolean
		}>('POST', `/api/meetings/${mtg.id}/compute/fuse-transcript`, {
			track: 'remote',
			candidates: [
				{
					engine: 'kiwy',
					phrases: [
						{
							speaker: 1,
							locale: 'en-US',
							startMs: 0,
							endMs: 1200,
							durationMs: 1200,
							text: 'Fused secondary ASR sentence from Kiwy.',
							timed: true,
						},
					],
				},
			],
		})
		assert.equal(fused.meetingId, mtg.id)
		assert.equal(fused.track, 'remote')
		assert.equal(fused.turns.length, 1)
		assert.equal(fused.turns[0]?.text, 'Fused secondary ASR sentence from Kiwy.')
		assert.equal(daemon.vault.getMeetingTranscriptPage(mtg.id)?.totalTurns, 0)
	})

	it('blocks cloud compute/transcribe engines (mai/gemini) with HTTP 403 AUDIO_CLOUD_FORBIDDEN for local_only meetings', async () => {
		const { daemon, client } = await startTestDaemon()
		const mtg = daemon.vault.createMeeting({
			title: 'Confidential Local Only',
			status: 'completed',
		})
		daemon.vault.recordCaptureJournalOutcome(mtg.id, {
			track: 'remote',
			region: 0,
			loSample: 0,
			hiSample: 16_000,
			windowHash: 'local-only-compute',
			outcome: 'silence',
			settledToSample: 16_000,
			destinationPolicy: 'local_only',
		})

		await assert.rejects(
			() =>
				client.request('POST', `/api/meetings/${mtg.id}/compute/transcribe`, {
					track: 'remote',
					engine: 'mai',
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError &&
				err.status === 403 &&
				err.code === 'AUDIO_CLOUD_FORBIDDEN',
		)
		await assert.rejects(
			() =>
				client.request('POST', `/api/meetings/${mtg.id}/compute/transcribe`, {
					track: 'remote',
					engine: 'gemini',
				}),
			(err: unknown) =>
				err instanceof SubstrateHttpError &&
				err.status === 403 &&
				err.code === 'AUDIO_CLOUD_FORBIDDEN',
		)
	})
})
