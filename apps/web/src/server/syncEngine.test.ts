import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import { handleSyncRequest } from '../../../sync/src/handler.ts'
import type {
	D1DatabaseLike,
	D1PreparedStatementLike,
	R2BucketLike,
	R2HttpMetadataLike,
	R2MultipartUploadLike,
	R2ObjectBodyLike,
	R2ObjectLike,
	R2RangeLike,
	R2UploadedPartLike,
	SyncWorkerEnv,
} from '../../../sync/src/types.ts'
import { MAX_METADATA_BYTES } from '../shared/contextSections.ts'
import type { LiveWsEvent } from '../shared/types.ts'
import { AppSettingsStore } from './appSettings.ts'
import { CloudSyncEngine, defaultAfconvertTranscoder } from './syncEngine.ts'
import { WorkspaceVault } from './vault.ts'
import {
	createVaultSchemaV2,
	initializeVaultDatabase,
	VAULT_SCHEMA_VERSION,
} from './vaultSchema.ts'
import { IncrementalWavWriter } from './wavWriter.ts'

const MIGRATION_SQL = [
	readFileSync(new URL('../../../sync/migrations/0001_initial.sql', import.meta.url), 'utf8'),
	readFileSync(new URL('../../../sync/migrations/0002_source_device.sql', import.meta.url), 'utf8'),
	readFileSync(
		new URL('../../../sync/migrations/0003_vault_ai_threads.sql', import.meta.url),
		'utf8',
	),
	readFileSync(new URL('../../../sync/migrations/0004_sync_indexes.sql', import.meta.url), 'utf8'),
	readFileSync(
		new URL('../../../sync/migrations/0005_series_color_desc.sql', import.meta.url),
		'utf8',
	),
].join('\n')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	tempDirs.push(dir)
	return dir
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
})

function createInMemoryCloudServer() {
	const db = new DatabaseSync(':memory:')
	db.exec('PRAGMA foreign_keys = ON;')
	db.exec(MIGRATION_SQL)

	const d1: D1DatabaseLike = {
		prepare(query: string): D1PreparedStatementLike {
			let bound: SQLInputValue[] = []
			const stmt: D1PreparedStatementLike = {
				bind(...values: unknown[]) {
					bound = values as SQLInputValue[]
					return stmt
				},
				async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
					const row = db.prepare(query).get(...bound) as Record<string, unknown> | undefined
					if (!row) return null
					if (colName) return (row[colName] ?? null) as T | null
					return row as T
				},
				async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
					return { results: db.prepare(query).all(...bound) as T[] }
				},
				async run() {
					const res = db.prepare(query).run(...bound)
					return { success: true, meta: { changes: Number(res.changes ?? 0) } }
				},
			}
			return stmt
		},
		async batch<T = unknown>(
			statements: D1PreparedStatementLike[],
		): Promise<Array<{ results: T[] }>> {
			db.exec('BEGIN IMMEDIATE')
			try {
				const out: Array<{ results: T[] }> = []
				for (const stmt of statements) {
					out.push(await stmt.all<T>())
				}
				db.exec('COMMIT')
				return out
			} catch (err) {
				db.exec('ROLLBACK')
				throw err
			}
		},
	}

	const objects = new Map<
		string,
		{ data: Uint8Array; httpMetadata?: R2HttpMetadataLike; customMetadata?: Record<string, string> }
	>()
	const multiparts = new Map<
		string,
		{
			key: string
			httpMetadata?: R2HttpMetadataLike
			customMetadata?: Record<string, string>
			parts: Map<number, { etag: string; data: Uint8Array }>
		}
	>()

	async function toBytes(
		value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
	): Promise<Uint8Array> {
		if (value === null) return new Uint8Array(0)
		if (typeof value === 'string') return new TextEncoder().encode(value)
		if (value instanceof ArrayBuffer) return new Uint8Array(value)
		if (ArrayBuffer.isView(value)) {
			return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
		}
		const chunks: Uint8Array[] = []
		const reader = value.getReader()
		while (true) {
			const { done, value: chunk } = await reader.read()
			if (done) break
			if (chunk) chunks.push(chunk)
		}
		const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
		const out = new Uint8Array(total)
		let offset = 0
		for (const c of chunks) {
			out.set(c, offset)
			offset += c.byteLength
		}
		return out
	}

	function makeMp(uploadId: string, key: string): R2MultipartUploadLike {
		return {
			key,
			uploadId,
			async uploadPart(partNumber, value): Promise<R2UploadedPartLike> {
				const mp = multiparts.get(uploadId)
				if (!mp) throw new Error('UPLOAD_NOT_FOUND')
				const data = await toBytes(value)
				const etag = `etag-${partNumber}`
				mp.parts.set(partNumber, { etag, data })
				return { partNumber, etag }
			},
			async abort() {
				multiparts.delete(uploadId)
			},
			async complete(parts): Promise<R2ObjectLike> {
				const mp = multiparts.get(uploadId)
				if (!mp) throw new Error('UPLOAD_NOT_FOUND')
				const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber)
				const chunks = sorted.map((p) => mp.parts.get(p.partNumber)?.data ?? new Uint8Array(0))
				const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
				const out = new Uint8Array(total)
				let off = 0
				for (const c of chunks) {
					out.set(c, off)
					off += c.byteLength
				}
				objects.set(mp.key, {
					data: out,
					httpMetadata: mp.httpMetadata,
					customMetadata: mp.customMetadata,
				})
				multiparts.delete(uploadId)
				return { key: mp.key, size: out.byteLength, etag: `mp-${out.byteLength}` }
			},
		}
	}

	const bucket: R2BucketLike = {
		async head(key) {
			const item = objects.get(key)
			if (!item) return null
			return {
				key,
				size: item.data.byteLength,
				etag: `etag-${item.data.byteLength}`,
				httpMetadata: item.httpMetadata,
				customMetadata: item.customMetadata,
			}
		},
		async get(key, options?: { range?: R2RangeLike }): Promise<R2ObjectBodyLike | null> {
			const item = objects.get(key)
			if (!item) return null
			let slice = item.data
			if (options?.range && typeof options.range.offset === 'number') {
				const end =
					typeof options.range.length === 'number'
						? Math.min(item.data.byteLength, options.range.offset + options.range.length)
						: item.data.byteLength
				slice = item.data.subarray(options.range.offset, end)
			}
			return {
				key,
				size: item.data.byteLength,
				etag: `etag-${item.data.byteLength}`,
				httpMetadata: item.httpMetadata,
				customMetadata: item.customMetadata,
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(slice)
						controller.close()
					},
				}),
				async arrayBuffer() {
					return new Uint8Array(slice).buffer
				},
			}
		},
		async put(key, value, options) {
			const data = await toBytes(value)
			objects.set(key, {
				data,
				httpMetadata: options?.httpMetadata,
				customMetadata: options?.customMetadata,
			})
			return { key, size: data.byteLength, etag: `etag-${data.byteLength}` }
		},
		async delete(keys) {
			for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k)
		},
		async list(options) {
			const prefix = options?.prefix ?? ''
			const limit = options?.limit ?? 1000
			const matched = [...objects.keys()]
				.filter((k) => k.startsWith(prefix))
				.slice(0, limit)
				.map((key) => ({ key }))
			return { objects: matched, truncated: false }
		},
		async createMultipartUpload(key, options) {
			const uploadId = `mp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
			multiparts.set(uploadId, {
				key,
				httpMetadata: options?.httpMetadata,
				customMetadata: options?.customMetadata,
				parts: new Map(),
			})
			return makeMp(uploadId, key)
		},
		resumeMultipartUpload(key, uploadId) {
			return makeMp(uploadId, key)
		},
	}

	const env: SyncWorkerEnv = {
		DB: d1,
		BUCKET: bucket,
		CF_ACCESS_TEAM_DOMAIN: 'https://nocoo.cloudflareaccess.com',
		CF_ACCESS_AUD: 'test-aud',
		JWT_SIGNING_SECRET: 'test-jwt-secret-key-for-sync-engine-tests',
	}

	let requestCount = 0
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		requestCount += 1
		const req = input instanceof Request ? input : new Request(String(input), init)
		return handleSyncRequest(req, env, {
			verifyAccessJwt: async () => ({ sub: 'user-1', email: 'architie@gmail.com' }),
		})
	}) as typeof fetch

	return {
		env,
		fetchImpl,
		get requestCount() {
			return requestCount
		},
		close: () => db.close(),
	}
}

async function loginMachine(
	engine: CloudSyncEngine,
	cloud: ReturnType<typeof createInMemoryCloudServer>,
) {
	const { loginUrl } = engine.startLogin({
		callbackOrigin: 'https://roso.dev.hexly.ai',
		returnTo: '/?view=settings&sync=connected',
	})
	const loginRes = await cloud.fetchImpl(loginUrl)
	assert.equal(loginRes.status, 302)
	const callback = new URL(loginRes.headers.get('location') ?? '')
	const code = callback.searchParams.get('code') ?? ''
	const state = callback.searchParams.get('state') ?? ''
	return engine.completeLoginCallback({ code, state })
}

describe('CloudSyncEngine two-Mac end-to-end sync', () => {
	it('stays completely silent and local-only when disabled / signed out', async () => {
		const cloud = createInMemoryCloudServer()
		const root = makeTempDir('roso-sync-off-')
		const settings = new AppSettingsStore(join(root, 'app.sqlite'), {}, null, null)
		const vault = new WorkspaceVault(join(root, 'vault'))
		const events: LiveWsEvent[] = []
		const engine = new CloudSyncEngine({
			settings,
			getVault: () => vault,
			broadcast: (e) => events.push(e),
			fetchImpl: cloud.fetchImpl,
			autoStart: false,
		})

		try {
			assert.equal(engine.getStatus().enabled, false)
			assert.equal(engine.getStatus().connected, false)
			assert.equal(engine.getStatus().phase, 'disabled')

			vault.createMeeting({ title: 'Offline Local Meeting' })
			const st = await engine.syncNow()
			assert.equal(st.phase, 'disabled')
			assert.equal(cloud.requestCount, 0)

			const probe = await engine.probeConnection()
			assert.equal(probe.ok, true)
			assert.match(probe.message, /roso-sync/)

			const offOverview = await engine.getOverview()
			assert.equal(offOverview.remote, null)
			assert.equal(offOverview.remoteError, null)
			assert.equal(offOverview.local.counts.totalMeetings, 1)
			assert.equal(offOverview.local.counts.localMeetings, 1)
			assert.equal(offOverview.local.counts.syncedMeetings, 0)
		} finally {
			engine.close()
			vault.close()
			settings.close()
			cloud.close()
		}
	})

	it('syncs meetings, tags, series, glossary, compressed audio (lazy pull), deletes, conflicts, and device revocation across Mac A and Mac B', async () => {
		const cloud = createInMemoryCloudServer()
		const rootA = makeTempDir('roso-mac-a-')
		const rootB = makeTempDir('roso-mac-b-')

		const settingsA = new AppSettingsStore(
			join(rootA, 'app.sqlite'),
			{ ROSO_DEVICE_ID: 'mac-a', ROSO_DEVICE_NAME: 'MacBook-A' },
			null,
			null,
		)
		const settingsB = new AppSettingsStore(
			join(rootB, 'app.sqlite'),
			{ ROSO_DEVICE_ID: 'mac-b', ROSO_DEVICE_NAME: 'MacBook-B' },
			null,
			null,
		)
		const vaultA = new WorkspaceVault(join(rootA, 'vault'), {
			localDevice: { id: 'mac-a', name: 'MacBook-A' },
		})
		const vaultB = new WorkspaceVault(join(rootB, 'vault'), {
			localDevice: { id: 'mac-b', name: 'MacBook-B' },
		})
		const eventsA: LiveWsEvent[] = []
		const eventsB: LiveWsEvent[] = []

		const fakeTranscoder = async (_src: string, dst: string) => {
			writeFileSync(dst, Buffer.from('FAKE_AAC_M4A_BYTES_123456'))
			return true
		}

		const engineA = new CloudSyncEngine({
			settings: settingsA,
			getVault: () => vaultA,
			broadcast: (e) => eventsA.push(e),
			fetchImpl: cloud.fetchImpl,
			transcodeAudio: fakeTranscoder,
			autoStart: false,
		})
		const engineB = new CloudSyncEngine({
			settings: settingsB,
			getVault: () => vaultB,
			broadcast: (e) => eventsB.push(e),
			fetchImpl: cloud.fetchImpl,
			transcodeAudio: fakeTranscoder,
			autoStart: false,
		})

		try {
			// Mac A creates data BEFORE signing in (tests existing-vault migration on first login!)
			const tagA = vaultA.createTag({ name: 'Architecture', color: 'blue' })
			const seriesA = vaultA.createSeries('Weekly Sync')
			vaultA.setGlossary(['Rosō', 'Cloudflare', 'D1'])
			const mtgA = vaultA.createMeeting({
				title: 'Cloud Sync Kickoff',
				scene: '技术评审',
				tagIds: [tagA.id],
				seriesId: seriesA.id,
				agenda: 'Design D1 + R2 sync',
			})
			vaultA.appendOrUpdateTurn(mtgA.id, {
				id: 'turn-1',
				at: '00:00:05',
				track: 'mic',
				speaker: '我',
				text: 'Let us use Cloudflare Access and R2.',
				startMs: 5000,
				endMs: 9000,
				final: true,
			})
			vaultA.saveNotes(mtgA.id, {
				overview: 'Aligned on D1 ledger + R2 bundles',
				decisions: ['Use roso-sync.worker.hexly.ai'],
				actions: [{ id: 'act-1', text: 'Deploy worker', owner: 'Me', done: false }],
				risks: [],
				chapters: [{ at: 0, label: 'Intro' }],
			})
			// Create local WAV audio + plugin artifact and mark meeting completed
			writeFileSync(vaultA.audioPath(mtgA.dirName, 'mic'), Buffer.from('RIFF_FAKE_WAV_DATA'))
			vaultA.recordCaptureJournalOutcome(mtgA.id, {
				track: 'mic',
				region: 0,
				loSample: 0,
				hiSample: 16_000,
				windowHash: 'sync-test-mic-a',
				outcome: 'committed',
				settledToSample: 16_000,
				destinationPolicy: 'cloud_allowed',
			})
			const artDir = join(vaultA.meetingDir(mtgA.dirName), 'artifacts', 'pptx-deck')
			mkdirSync(artDir, { recursive: true })
			writeFileSync(join(artDir, 'deck.txt'), 'slide 1')
			vaultA.savePluginRun({
				runId: 'run-1',
				pluginId: 'pptx-deck',
				commandId: 'generate',
				scope: 'meeting',
				meetingIds: [mtgA.id],
				status: 'succeeded',
				steps: ['done'],
				currentStep: 0,
				results: [
					{
						kind: 'file',
						title: 'Deck',
						fileName: 'deck.txt',
						mimeType: 'text/plain',
						sizeBytes: 7,
						artifactRelPath: `meetings/${mtgA.dirName}/artifacts/pptx-deck/deck.txt`,
					},
				],
				createdAt: '2026-12-14T00:00:00Z',
			})
			vaultA.updateMeetingStatus(mtgA.id, { status: 'completed', durationSec: 120 })

			// Also create an in-progress live meeting on Mac A (must NOT be pushed while live!)
			const liveMtg = vaultA.createMeeting({ title: 'Active Live Recording' })
			vaultA.updateMeetingStatus(liveMtg.id, { status: 'live' })

			// 1. Mac A logs in and syncs
			const beforeSyncMtg = vaultA.getMeeting(mtgA.id)
			assert.equal(beforeSyncMtg?.syncStatus, 'local')
			assert.equal(beforeSyncMtg?.sourceDeviceName, 'MacBook-A')

			const loginA = await loginMachine(engineA, cloud)
			assert.equal(loginA.userEmail, 'architie@gmail.com')
			const statusA = await engineA.syncNow()
			assert.equal(statusA.phase, 'idle')
			assert.equal(statusA.lastError, null)

			const afterSyncMtg = vaultA.getMeeting(mtgA.id)
			assert.equal(afterSyncMtg?.syncStatus, 'synced')
			assert.equal(afterSyncMtg?.syncVersion, 1)
			assert.equal(vaultA.listMeetingsPage({ syncStatus: 'synced' }).total, 1)
			assert.equal(vaultA.listMeetingsPage({ syncStatus: 'live' }).total, 1)
			assert.equal(vaultA.listMeetingsPage({ syncStatus: 'local' }).total, 0)

			// Cloud overview reports source device & blob counts accurately
			const overviewA = await engineA.getOverview()
			assert.equal(overviewA.remoteError, null)
			assert.ok(overviewA.remote)
			assert.equal(overviewA.remote.counts.meetings, 1)
			assert.equal(overviewA.remote.meetings[0]?.sourceDeviceId, 'mac-a')
			assert.equal(overviewA.remote.meetings[0]?.sourceDeviceName, 'MacBook-A')
			assert.equal(overviewA.remote.meetings[0]?.audioCount, 1)
			assert.equal(overviewA.remote.meetings[0]?.artifactCount, 1)
			assert.equal(overviewA.local.counts.syncedMeetings, 1)
			assert.equal(overviewA.local.counts.liveMeetings, 1)
			assert.equal(overviewA.local.counts.audioBlobs, 1)
			assert.equal(overviewA.local.counts.artifactBlobs, 1)

			// 2. Mac B creates an offline duplicate-name tag ("architecture") before signing in
			const dupTagB = vaultB.createTag({ name: 'architecture', color: 'rose' })
			const dupSeriesB = vaultB.createSeries('weekly sync')
			const localMtgB = vaultB.createMeeting({
				title: 'Mac B Local Note',
				tagIds: [dupTagB.id],
				seriesId: dupSeriesB.id,
			})
			vaultB.updateMeetingStatus(localMtgB.id, { status: 'completed' })

			// Mac B signs in and syncs -> pulls Mac A data, deduplicates tag/series, pushes localMtgB
			await loginMachine(engineB, cloud)
			const statusB = await engineB.syncNow()
			assert.equal(statusB.phase, 'idle')
			assert.equal(statusB.lastError, null)

			// Verify Mac B received Mac A's completed meeting (and NOT the live meeting)
			const syncedOnB = vaultB.getMeeting(mtgA.id)
			assert.ok(syncedOnB)
			assert.equal(syncedOnB.title, 'Cloud Sync Kickoff')
			assert.equal(syncedOnB.sourceDeviceId, 'mac-a')
			assert.equal(syncedOnB.sourceDeviceName, 'MacBook-A')
			assert.equal(syncedOnB.syncStatus, 'synced')
			assert.equal(syncedOnB.turns.length, 1)
			assert.equal(syncedOnB.notes.decisions[0], 'Use roso-sync.worker.hexly.ai')
			assert.equal(vaultB.getMeeting(liveMtg.id), null)

			// Derived Markdown files materialized on Mac B disk & FTS5 searchable!
			assert.equal(existsSync(join(vaultB.meetingDir(syncedOnB.dirName), 'notes.md')), true)
			assert.equal(existsSync(join(vaultB.meetingDir(syncedOnB.dirName), 'transcript.md')), true)
			const hitsOnB = vaultB.searchVault('Cloudflare Access')
			assert.ok(hitsOnB.some((h) => h.meeting.id === mtgA.id))

			// Tag deduplicated on Mac B without crashing!
			assert.equal(vaultB.listTags().length, 1)
			assert.equal(vaultB.listTags()[0]?.id, tagA.id)
			assert.deepEqual(vaultB.getGlossary(), ['Rosō', 'Cloudflare', 'D1'])

			// Lazy audio on Mac B: audio is NOT downloaded yet, but hasAudio.mic is true!
			// Works even when automatic background sync is temporarily paused while still signed in.
			assert.equal(syncedOnB.hasAudio.mic, true)
			assert.equal(vaultB.resolveLocalAudioFile(syncedOnB.dirName, 'mic'), null)
			settingsB.update({ cloudSync: { enabled: false } })
			const lazyAudio = await engineB.ensureAudioAvailable(mtgA.id, 'mic')
			settingsB.update({ cloudSync: { enabled: true } })
			assert.ok(lazyAudio)
			assert.equal(lazyAudio.mimeType, 'audio/mp4')
			assert.equal(readFileSync(lazyAudio.filePath, 'utf8'), 'FAKE_AAC_M4A_BYTES_123456')

			// 3. Mac A pulls Mac B's meeting
			await engineA.syncNow()
			assert.ok(vaultA.getMeeting(localMtgB.id))

			// 4. Offline concurrent edit conflict on mtgA -> merges annotations cleanly without dropping data
			vaultA.upsertAnnotation({
				id: 'ann-a',
				meetingId: mtgA.id,
				scope: 'notes',
				targetId: 'overview',
				quote: 'D1',
				note: 'Note from Mac A',
				status: 'applied',
				createdAt: '2026-12-14T00:10:00Z',
			})
			vaultB.upsertAnnotation({
				id: 'ann-b',
				meetingId: mtgA.id,
				scope: 'notes',
				targetId: 'overview',
				quote: 'R2',
				note: 'Note from Mac B',
				status: 'applied',
				createdAt: '2026-12-14T00:11:00Z',
			})
			await engineA.syncNow()
			await engineB.syncNow()
			await engineA.syncNow()

			const mergedA = vaultA.getMeeting(mtgA.id)
			const mergedB = vaultB.getMeeting(mtgA.id)
			assert.ok(mergedA?.annotations.some((a) => a.id === 'ann-a'))
			assert.ok(mergedA?.annotations.some((a) => a.id === 'ann-b'))
			assert.ok(mergedB?.annotations.some((a) => a.id === 'ann-a'))
			assert.ok(mergedB?.annotations.some((a) => a.id === 'ann-b'))
			// Source machine preserved across conflict merge
			assert.equal(mergedB?.sourceDeviceName, 'MacBook-A')

			// 5. Mandatory cloud delete even when auto-sync is paused while connected
			settingsB.update({ cloudSync: { enabled: false } })
			vaultB.deleteMeeting(localMtgB.id)
			await new Promise((r) => setTimeout(r, 40))
			settingsB.update({ cloudSync: { enabled: true } })
			await engineB.syncNow()
			await engineA.syncNow()
			assert.equal(vaultA.getMeeting(localMtgB.id), null)
			const afterDelOverview = await engineA.getOverview()
			assert.equal(afterDelOverview.remote?.counts.meetings, 1)
			assert.equal(
				afterDelOverview.remote?.meetings.some((m) => m.id === localMtgB.id),
				false,
			)

			// 6. Device list & remote revocation: Mac A revokes Mac B
			const devices = await engineA.listDevices()
			assert.equal(devices.length, 2)
			await engineA.revokeDevice('mac-b')
			const stBAfterRevoke = await engineB.syncNow()
			assert.equal(stBAfterRevoke.connected, false)
			assert.equal(stBAfterRevoke.enabled, false)
			// Local meetings on Mac B remain intact after revocation!
			assert.ok(vaultB.getMeeting(mtgA.id))

			// 7. Clean logout on Mac A keeps local vault intact
			const outA = await engineA.logout()
			assert.equal(outA.connected, false)
			assert.ok(vaultA.getMeeting(mtgA.id))
		} finally {
			engineA.close()
			engineB.close()
			vaultA.close()
			vaultB.close()
			settingsA.close()
			settingsB.close()
			cloud.close()
		}
	})

	it('covers afconvert transcoding, wav/off audio policies, token refresh retry, errors, tag/series deletes, and v2->v3 schema migration', async () => {
		const root = makeTempDir('roso-sync-edge-')

		// 1. Test v2 -> v4 & v3 -> v4 additive migration
		const v2DbPath = join(root, 'v2.sqlite')
		const v2Db = new DatabaseSync(v2DbPath)
		createVaultSchemaV2(v2Db)
		v2Db.exec(
			'DROP TABLE IF EXISTS sync_blobs; DROP TABLE IF EXISTS sync_entities; DROP TABLE IF EXISTS sync_meta; PRAGMA user_version = 2;',
		)
		initializeVaultDatabase(v2Db)
		const uv = v2Db.prepare('PRAGMA user_version').get() as { user_version: number }
		assert.equal(uv.user_version, VAULT_SCHEMA_VERSION)
		const v4Cols = (
			v2Db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>
		).map((c) => c.name)
		assert.equal(v4Cols.includes('source_device_id'), true)
		assert.equal(v4Cols.includes('source_device_name'), true)
		assert.ok(
			v2Db
				.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_events'")
				.get(),
		)
		v2Db.close()

		// Simulate a v3 DB lacking source_device columns
		const v3Db = new DatabaseSync(join(root, 'v3.sqlite'))
		v3Db.exec(`
			CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT NOT NULL);
			PRAGMA user_version = 3;
		`)
		initializeVaultDatabase(v3Db)
		const v3Uv = v3Db.prepare('PRAGMA user_version').get() as { user_version: number }
		assert.equal(v3Uv.user_version, VAULT_SCHEMA_VERSION)
		assert.ok(
			v3Db
				.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_events'")
				.get(),
		)
		const v3Cols = (
			v3Db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>
		).map((c) => c.name)
		assert.equal(v3Cols.includes('source_device_id'), true)
		assert.equal(v3Cols.includes('source_device_name'), true)
		v3Db.close()

		// 2. Test defaultAfconvertTranscoder on real tiny WAV + missing file error path
		const wavFile = join(root, 'tone.wav')
		const writer = new IncrementalWavWriter(wavFile, 16000, 1)
		const pcm = new Int16Array(3200)
		for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i * 0.1) * 6000)
		writer.appendPcm16(pcm)
		writer.close()
		const m4aFile = join(root, 'out', 'tone.m4a')
		const okConvert = await defaultAfconvertTranscoder(wavFile, m4aFile)
		if (process.platform === 'darwin') {
			assert.equal(okConvert, true)
			assert.equal(existsSync(m4aFile), true)
		}
		assert.equal(
			await defaultAfconvertTranscoder(join(root, 'missing.wav'), join(root, 'x.m4a')),
			false,
		)

		// 3. Test login errors, probe failure, wav fallback, audioPolicy=off, tag delete, and network offline error
		const cloud = createInMemoryCloudServer()
		const settings = new AppSettingsStore(
			join(root, 'app.sqlite'),
			{ ROSO_DEVICE_ID: 'mac-edge', ROSO_DEVICE_NAME: 'EdgeMac' },
			null,
			null,
		)
		const vault = new WorkspaceVault(join(root, 'vault'))
		let failNextCall = false
		let force401Once = false
		const flakyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (failNextCall) {
				failNextCall = false
				throw new Error('fetch failed ECONNREFUSED')
			}
			const url =
				typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
			if (force401Once && url.includes('/v1/sync/changes')) {
				force401Once = false
				return new Response('unauthorized', { status: 401 })
			}
			return cloud.fetchImpl(input, init)
		}) as typeof fetch

		const engine = new CloudSyncEngine({
			settings,
			getVault: () => vault,
			broadcast: () => {},
			fetchImpl: flakyFetch,
			transcodeAudio: async () => false,
			pollIntervalMs: 60_000,
			pushDebounceMs: 15,
			autoStart: true,
		})

		try {
			await assert.rejects(
				() => engine.completeLoginCallback({ code: 'bad', state: 'unknown-state' }),
				/过期或无效/,
			)

			// Probe error path
			failNextCall = true
			const badProbe = await engine.probeConnection()
			assert.equal(badProbe.ok, false)

			// Login, verify token 401 refresh retry, transcoder fallback to wav, and tag deletion sync
			await loginMachine(engine, cloud)
			const t1 = vault.createTag({ name: 'TempTag', color: 'amber' })
			const mtg = vault.createMeeting({ title: 'Wav Fallback Test', tagIds: [t1.id] })
			writeFileSync(vault.audioPath(mtg.dirName, 'mic'), readFileSync(wavFile))
			vault.recordCaptureJournalOutcome(mtg.id, {
				track: 'mic',
				region: 0,
				loSample: 0,
				hiSample: 3200,
				windowHash: 'sync-test-wav-fb',
				outcome: 'committed',
				settledToSample: 3200,
				destinationPolicy: 'cloud_allowed',
			})
			vault.updateMeetingStatus(mtg.id, { status: 'completed', durationSec: 1 })
			force401Once = true
			const st1 = await engine.syncNow()
			assert.equal(st1.phase, 'idle')
			const micBlob = vault.getSyncBlob(mtg.id, 'audio', 'mic')
			assert.equal(micBlob?.codec, 'wav')

			// Test audioPolicy = 'wav' and 'off'
			settings.update({ cloudSync: { audioPolicy: 'wav' } })
			vault.deleteTag(t1.id)
			await new Promise((r) => setTimeout(r, 40))
			const st2 = await engine.syncNow()
			assert.equal(st2.phase, 'idle')

			// Offline error handling sets phase = 'offline'
			failNextCall = true
			const stOffline = await engine.syncNow()
			assert.equal(stOffline.phase, 'offline')
			assert.ok(stOffline.lastError)

			// Missing audio / meeting returns null cleanly
			assert.equal(await engine.ensureAudioAvailable('no-such-mtg', 'mic'), null)
			assert.equal(await engine.ensureAudioAvailable(mtg.id, 'remote'), null)
		} finally {
			engine.close()
			vault.close()
			settings.close()
			cloud.close()
		}
	})

	it('covers multipart blob upload, pre-compressed m4a upload, audioPolicy off, self-revoke, and HTTP error branches', async () => {
		const cloud = createInMemoryCloudServer()
		const root = makeTempDir('roso-sync-mp-')
		const settings = new AppSettingsStore(
			join(root, 'app.sqlite'),
			{ ROSO_DEVICE_ID: 'mac-mp', ROSO_DEVICE_NAME: 'MultipartMac' },
			null,
			null,
		)
		const vault = new WorkspaceVault(join(root, 'vault'))
		let overrideResponse: Response | null = null
		const customFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (overrideResponse) {
				const r = overrideResponse
				overrideResponse = null
				return r
			}
			return cloud.fetchImpl(input, init)
		}) as typeof fetch

		const engine = new CloudSyncEngine({
			settings,
			getVault: () => vault,
			broadcast: () => {},
			fetchImpl: customFetch,
			multipartThresholdBytes: 10,
			multipartChunkBytes: 6,
			autoStart: false,
		})

		try {
			// Probe non-200 and non-ok status payload
			overrideResponse = new Response('bad gateway', { status: 502 })
			assert.equal((await engine.probeConnection()).ok, false)
			overrideResponse = new Response(JSON.stringify({ status: 'degraded' }), { status: 200 })
			assert.equal((await engine.probeConnection()).ok, false)

			// Exchange HTTP failure branch
			const { state } = engine.startLogin({ callbackOrigin: 'http://127.0.0.1:37068' })
			overrideResponse = new Response('bad code', { status: 401 })
			await assert.rejects(() => engine.completeLoginCallback({ code: 'x', state }), /HTTP 401/)

			// Proper login
			await loginMachine(engine, cloud)

			// Pre-compressed .m4a > 10 bytes exercises multipart upload path!
			const mtg = vault.createMeeting({ title: 'Multipart Audio Meeting' })
			writeFileSync(
				vault.compressedAudioPath(mtg.dirName, 'mic'),
				Buffer.from('0123456789ABCDEFGH'),
			)
			vault.recordCaptureJournalOutcome(mtg.id, {
				track: 'mic',
				region: 0,
				loSample: 0,
				hiSample: 80_000,
				windowHash: 'sync-test-m4a-mp',
				outcome: 'committed',
				settledToSample: 80_000,
				destinationPolicy: 'cloud_allowed',
			})
			vault.updateMeetingStatus(mtg.id, { status: 'completed', durationSec: 5 })
			const st = await engine.syncNow()
			assert.equal(st.phase, 'idle')
			const blob = vault.getSyncBlob(mtg.id, 'audio', 'mic')
			assert.equal(blob?.sizeBytes, 18)

			// Remove local m4a and verify concurrent ensureAudioAvailable deduplicates and restores exact bytes
			rmSync(vault.compressedAudioPath(mtg.dirName, 'mic'))
			const [dl1, dl2] = await Promise.all([
				engine.ensureAudioAvailable(mtg.id, 'mic'),
				engine.ensureAudioAvailable(mtg.id, 'mic'),
			])
			assert.ok(dl1 && dl2)
			assert.equal(dl1.filePath, dl2.filePath)
			assert.equal(readFileSync(dl1.filePath, 'utf8'), '0123456789ABCDEFGH')

			// Re-syncing identical bundle hits deduplication HEAD fast path
			vault.updateMeetingMeta(mtg.id, { description: 'small note' })
			assert.equal((await engine.syncNow()).phase, 'idle')

			// audioPolicy = 'off' skips audio upload
			settings.update({ cloudSync: { audioPolicy: 'off' } })
			const mtgOff = vault.createMeeting({ title: 'No Audio Sync' })
			writeFileSync(vault.audioPath(mtgOff.dirName, 'mic'), Buffer.from('SKIP_ME'))
			vault.updateMeetingStatus(mtgOff.id, { status: 'completed' })
			await engine.syncNow()
			assert.equal(vault.getSyncBlob(mtgOff.id, 'audio', 'mic'), null)

			// local_only meeting MUST NEVER upload audio blobs even when audioPolicy = 'compressed' or 'wav'!
			settings.update({ cloudSync: { audioPolicy: 'compressed' } })
			const mtgLocalOnly = vault.createMeeting({ title: 'Local Only Never Upload Audio' })
			vault.recordCaptureJournalOutcome(mtgLocalOnly.id, {
				track: 'mic',
				region: 0,
				loSample: 0,
				hiSample: 16_000,
				windowHash: 'local-only-hash',
				outcome: 'silence',
				settledToSample: 16_000,
				destinationPolicy: 'local_only',
			})
			writeFileSync(
				vault.compressedAudioPath(mtgLocalOnly.dirName, 'mic'),
				Buffer.from('SECRET_M4A'),
			)
			writeFileSync(vault.audioPath(mtgLocalOnly.dirName, 'mic'), Buffer.from('SECRET_WAV'))
			vault.updateMeetingStatus(mtgLocalOnly.id, { status: 'completed', durationSec: 5 })
			await engine.syncNow()
			assert.equal(vault.getSyncBlob(mtgLocalOnly.id, 'audio', 'mic'), null)
			settings.update({ cloudSync: { audioPolicy: 'wav' } })
			vault.updateMeetingMeta(mtgLocalOnly.id, { description: 'trigger resync' })
			await engine.syncNow()
			assert.equal(vault.getSyncBlob(mtgLocalOnly.id, 'audio', 'mic'), null)

			// Fail-closed: unjournaled WAV and M4A with an unjournaled middle gap MUST NEVER upload!
			settings.update({ cloudSync: { audioPolicy: 'compressed' } })
			const mtgUnjournaled = vault.createMeeting({ title: 'Unjournaled Fail Closed' })
			writeFileSync(vault.audioPath(mtgUnjournaled.dirName, 'mic'), Buffer.alloc(44 + 32_000))
			vault.updateMeetingStatus(mtgUnjournaled.id, { status: 'completed', durationSec: 1 })

			const mtgM4aGap = vault.createMeeting({ title: 'M4A Middle Gap Fail Closed' })
			vault.recordCaptureJournalOutcome(mtgM4aGap.id, {
				track: 'mic',
				region: 0,
				loSample: 0,
				hiSample: 16_000,
				windowHash: 'gap-head',
				outcome: 'committed',
				settledToSample: 16_000,
				destinationPolicy: 'cloud_allowed',
			})
			vault.recordCaptureJournalOutcome(mtgM4aGap.id, {
				track: 'mic',
				region: 0,
				loSample: 32_000,
				hiSample: 48_000,
				windowHash: 'gap-tail',
				outcome: 'committed',
				settledToSample: 48_000,
				destinationPolicy: 'cloud_allowed',
			})
			writeFileSync(
				vault.compressedAudioPath(mtgM4aGap.dirName, 'mic'),
				Buffer.from('M4A_WITH_1S_UNJOURNALED_MIDDLE_GAP'),
			)
			vault.updateMeetingStatus(mtgM4aGap.id, { status: 'completed', durationSec: 3 })
			await engine.syncNow()
			assert.equal(vault.getSyncBlob(mtgUnjournaled.id, 'audio', 'mic'), null)
			assert.equal(vault.getSyncBlob(mtgM4aGap.id, 'audio', 'mic'), null)

			// Self-revoke automatically logs out locally
			await engine.revokeDevice('mac-mp')
			assert.equal(engine.getStatus().connected, false)
			assert.equal(engine.getStatus().phase, 'disabled')
		} finally {
			engine.close()
			vault.close()
			settings.close()
			cloud.close()
		}
	})

	it('covers wav audioPolicy download, dirName collision, remote tag/series delete, concurrent syncNow dedup, and HTTP 500 error phase', async () => {
		const cloud = createInMemoryCloudServer()
		const rootA = makeTempDir('roso-sync-cov-a-')
		const rootB = makeTempDir('roso-sync-cov-b-')
		const settingsA = new AppSettingsStore(
			join(rootA, 'app.sqlite'),
			{ ROSO_DEVICE_ID: 'cov-a', ROSO_DEVICE_NAME: 'CovA' },
			null,
			null,
		)
		const settingsB = new AppSettingsStore(
			join(rootB, 'app.sqlite'),
			{ ROSO_DEVICE_ID: 'cov-b', ROSO_DEVICE_NAME: 'CovB' },
			null,
			null,
		)
		const vaultA = new WorkspaceVault(join(rootA, 'vault'))
		const vaultB = new WorkspaceVault(join(rootB, 'vault'))

		let injectStatus: number | null = null
		const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (injectStatus !== null) {
				const st = injectStatus
				injectStatus = null
				return new Response('err', { status: st })
			}
			return cloud.fetchImpl(input, init)
		}) as typeof fetch

		const engineA = new CloudSyncEngine({
			settings: settingsA,
			getVault: () => vaultA,
			broadcast: () => {},
			fetchImpl: wrappedFetch,
			autoStart: false,
		})
		const engineB = new CloudSyncEngine({
			settings: settingsB,
			getVault: () => vaultB,
			broadcast: () => {},
			fetchImpl: cloud.fetchImpl,
			autoStart: false,
		})

		try {
			await loginMachine(engineA, cloud)
			await loginMachine(engineB, cloud)

			// audioPolicy = 'wav' uploads WAV and Mac B downloads WAV lazily
			settingsA.update({ cloudSync: { audioPolicy: 'wav' } })
			const tag = vaultA.createTag({ name: 'DeleteMe', color: 'rose' })
			const mtg = vaultA.createMeeting({ title: 'Wav Only Meeting', tagIds: [tag.id] })
			writeFileSync(vaultA.audioPath(mtg.dirName, 'mic'), Buffer.from('RIFF_RAW_WAV_123'))
			vaultA.recordCaptureJournalOutcome(mtg.id, {
				track: 'mic',
				region: 0,
				loSample: 0,
				hiSample: 32_000,
				windowHash: 'sync-test-wav-only',
				outcome: 'committed',
				settledToSample: 32_000,
				destinationPolicy: 'cloud_allowed',
			})
			vaultA.updateMeetingStatus(mtg.id, { status: 'completed', durationSec: 2 })

			// Concurrent syncNow calls deduplicate cleanly
			const [s1, s2] = await Promise.all([engineA.syncNow(), engineA.syncNow()])
			assert.equal(s1.phase, 'idle')
			assert.equal(s2.phase, 'idle')

			await engineB.syncNow()
			const wavOnB = await engineB.ensureAudioAvailable(mtg.id, 'mic')
			assert.ok(wavOnB)
			assert.equal(wavOnB.mimeType, 'audio/wav')
			assert.equal(readFileSync(wavOnB.filePath, 'utf8'), 'RIFF_RAW_WAV_123')

			// Propagate tag delete to Mac B
			vaultA.deleteTag(tag.id)
			await engineA.syncNow()
			await engineB.syncNow()
			assert.equal(
				vaultB.listTags().some((t) => t.id === tag.id),
				false,
			)

			// HTTP 500 during syncNow sets phase = 'error'
			injectStatus = 500
			const errSt = await engineA.syncNow()
			assert.equal(errSt.phase, 'error')
			assert.match(errSt.lastError ?? '', /500/)

			// listDevices / revokeDevice / getOverview HTTP error paths + pending/unsynced filter
			vaultA.setLocalDevice({ id: 'cov-a', name: 'CovMac-A' })
			vaultA.updateMeetingMeta(mtg.id, { title: 'Pending Local Edit' })
			assert.equal(vaultA.listMeetingsPage({ syncStatus: 'pending' }).total, 1)
			assert.equal(vaultA.listMeetingsPage({ syncStatus: 'unsynced' }).total, 1)
			assert.equal(vaultA.listLocalSyncInventory().counts.pendingMeetings, 1)

			injectStatus = 500
			await assert.rejects(() => engineA.listDevices(), /HTTP 500/)
			injectStatus = 500
			await assert.rejects(() => engineA.revokeDevice('cov-b'), /HTTP 500/)
			injectStatus = 500
			const errOverview = await engineA.getOverview()
			assert.equal(errOverview.remote, null)
			assert.match(errOverview.remoteError ?? '', /HTTP 500/)

			// getOverview network throw + ensureMeetingSourceDevice empty no-op + unuploaded blob
			vaultA.ensureMeetingSourceDevice(mtg.id, '', '')
			vaultA.upsertSyncBlob({
				meetingId: mtg.id,
				kind: 'artifact',
				slot: 'pending-art',
				sha256: 'b'.repeat(64),
				mimeType: 'text/plain',
				sizeBytes: 12,
				codec: 'file',
				uploaded: false,
				localRelPath: '',
			})
			assert.equal(vaultA.listLocalSyncInventory().counts.artifactBlobs, 1)
			const throwEngine = new CloudSyncEngine({
				settings: settingsA,
				getVault: () => vaultA,
				broadcast: () => {},
				fetchImpl: (async () => {
					throw new Error('offline overview')
				}) as typeof fetch,
				autoStart: false,
			})
			const throwOv = await throwEngine.getOverview()
			assert.equal(throwOv.remote, null)
			assert.match(throwOv.remoteError ?? '', /offline overview/)
			throwEngine.close()

			// ensureAudioAvailable non-200 download returns null cleanly
			rmSync(vaultB.audioPath(mtg.dirName, 'mic'))
			const badDlEngine = new CloudSyncEngine({
				settings: settingsB,
				getVault: () => vaultB,
				broadcast: () => {},
				fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
					const u =
						typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
					if (u.includes('/v1/blobs/')) return new Response('missing', { status: 404 })
					return cloud.fetchImpl(input, init)
				}) as typeof fetch,
				autoStart: false,
			})
			assert.equal(await badDlEngine.ensureAudioAvailable(mtg.id, 'mic'), null)
			badDlEngine.close()

			// Owner user switch resets cursor cleanly on login
			vaultA.setSyncMeta('owner_user_id', 'different-prev-user')
			vaultA.setSyncMeta('cursor', '999')
			await loginMachine(engineA, cloud)
			assert.equal(
				vaultA.getSyncMeta('cursor') === '0' || Number(vaultA.getSyncMeta('cursor')) < 999,
				true,
			)

			// Direct vault edge helpers: dirName collision, remote series delete, missing delete, same-id remap
			const bundle = vaultA.exportMeetingBundle(mtg.id)
			assert.ok(bundle)
			vaultB.applyRemoteMeetingBundle(
				{ ...bundle, meeting: { ...bundle.meeting, id: 'mtg-dup-dir' } },
				1,
				'a'.repeat(64),
			)
			const dupMtg = vaultB.getMeeting('mtg-dup-dir')
			assert.ok(dupMtg)
			assert.notEqual(dupMtg.dirName, mtg.dirName)
			vaultB.applyRemoteDeleteSeries('ser-missing', 2, new Date().toISOString())
			assert.equal(
				vaultB.applyRemoteDeleteMeeting('mtg-nonexistent', 2, new Date().toISOString()),
				false,
			)
			vaultB.remapTagId(
				'same-t',
				'same-t',
				{ name: 'X', color: 'blue', sortOrder: 1, createdAt: '2026-12-14T00:00:00Z' },
				1,
			)
			vaultB.remapSeriesId('same-s', 'same-s', { name: 'S', createdAt: '2026-12-14T00:00:00Z' }, 1)
		} finally {
			engineA.close()
			engineB.close()
			vaultA.close()
			vaultB.close()
			settingsA.close()
			settingsB.close()
			cloud.close()
		}
	})

	it('syncs Vault AI conversation threads across two Macs, merges offline conflicts, and propagates deletions', async () => {
		const cloud = createInMemoryCloudServer()
		const dirA = makeTempDir('roso-vai-sync-a-')
		const dirB = makeTempDir('roso-vai-sync-b-')
		const settingsA = new AppSettingsStore(join(dirA, 'app.sqlite'))
		const settingsB = new AppSettingsStore(join(dirB, 'app.sqlite'))
		settingsA.update({
			cloudSync: {
				endpoint: 'https://roso-sync.worker.hexly.ai',
				deviceId: 'mac-a',
				deviceName: 'Mac-A',
			},
		})
		settingsB.update({
			cloudSync: {
				endpoint: 'https://roso-sync.worker.hexly.ai',
				deviceId: 'mac-b',
				deviceName: 'Mac-B',
			},
		})
		const vaultA = new WorkspaceVault(join(dirA, 'vault'))
		const vaultB = new WorkspaceVault(join(dirB, 'vault'))
		const eventsA: LiveWsEvent[] = []
		const eventsB: LiveWsEvent[] = []
		const engineA = new CloudSyncEngine({
			settings: settingsA,
			getVault: () => vaultA,
			broadcast: (e) => eventsA.push(e),
			fetchImpl: cloud.fetchImpl,
			autoStart: false,
		})
		const engineB = new CloudSyncEngine({
			settings: settingsB,
			getVault: () => vaultB,
			broadcast: (e) => eventsB.push(e),
			fetchImpl: cloud.fetchImpl,
			autoStart: false,
		})

		try {
			await loginMachine(engineA, cloud)
			await loginMachine(engineB, cloud)

			// Mac A creates a Vault AI thread with user & assistant messages + citations
			const threadA = vaultA.createVaultAiThread({
				title: 'Cross-Meeting Sync Audit',
				pinned: true,
				mode: 'actions',
				reasoningEffort: 'high',
				scope: { range: '30d', scene: '技术评审', tagIds: [], meetingIds: [] },
			})
			vaultA.appendVaultAiMessage(threadA.id, {
				role: 'user',
				content: 'Summarize open actions',
				mode: 'actions',
				scopeMeetingCount: 3,
			})
			vaultA.appendVaultAiMessage(threadA.id, {
				role: 'assistant',
				content: '1. Verify sync worker deployment.',
				mode: 'actions',
				citations: [
					{
						meetingId: 'mtg-1',
						title: 'Sync Architecture',
						scene: '技术评审',
						createdAt: '2026-12-15T10:00:00Z',
						turnAt: '02:15',
						turnStartSec: 135,
					},
				],
				toolTrace: [{ name: 'list_action_items', summary: 'Found 1 action item' }],
				scopeMeetingCount: 3,
				model: 'workflow',
				latencyMs: 650,
				inputTokens: 200,
				outputTokens: 80,
			})

			await engineA.syncNow()
			await engineB.syncNow()

			const syncedOnB = vaultB.getVaultAiThread(threadA.id)
			assert.ok(syncedOnB)
			assert.equal(syncedOnB.title, 'Cross-Meeting Sync Audit')
			assert.equal(syncedOnB.pinned, true)
			assert.equal(syncedOnB.syncStatus, 'synced')
			assert.equal(syncedOnB.messages.length, 2)
			assert.equal(syncedOnB.messages[1]?.citations[0]?.turnStartSec, 135)
			assert.ok(eventsB.some((e) => e.type === 'vault_ai_thread_updated'))

			// Overview counts vaultAiThreads on both local and cloud
			const overviewB = await engineB.getOverview()
			assert.equal(overviewB.local.counts.vaultAiThreads, 1)
			assert.equal(overviewB.remote?.counts.vaultAiThreads, 1)

			// Concurrent offline edits on both Macs merge without dropping messages from either Mac
			vaultA.appendVaultAiMessage(threadA.id, {
				id: 'msg-from-a',
				role: 'user',
				content: 'Follow-up from Mac A',
				createdAt: '2026-12-16T10:01:00Z',
			})
			vaultB.appendVaultAiMessage(threadA.id, {
				id: 'msg-from-b',
				role: 'user',
				content: 'Follow-up from Mac B',
				createdAt: '2026-12-16T10:02:00Z',
			})

			await engineA.syncNow()
			await engineB.syncNow()
			await engineA.syncNow()

			const mergedA = vaultA.getVaultAiThread(threadA.id)
			const mergedB = vaultB.getVaultAiThread(threadA.id)
			assert.equal(mergedA?.messages.length, 4)
			assert.equal(mergedB?.messages.length, 4)
			assert.ok(mergedA?.messages.some((m) => m.id === 'msg-from-a'))
			assert.ok(mergedA?.messages.some((m) => m.id === 'msg-from-b'))

			// Delete on Mac B propagates tombstone to Mac A
			vaultB.deleteVaultAiThread(threadA.id)
			await engineB.syncNow()
			await engineA.syncNow()
			assert.equal(vaultA.getVaultAiThread(threadA.id), null)
			assert.ok(eventsA.some((e) => e.type === 'vault_ai_thread_deleted'))

			// Open-platform 5 fields + externalContextSections + key-level metadata conflict merge across Macs
			const calMtgA = vaultA.upsertMeetingByExternalKey({
				externalKey: 'cal:cross-mac-1',
				title: 'Cross Mac Sync',
				scheduledStartAt: '2026-12-18T10:00:00Z',
				attendees: [{ name: 'Alice' }],
				metadata: { sharedKey: 'from-a', onlyA: 'keep-a' },
			})
			vaultA.updateMeetingOpenMeta(calMtgA.meeting.id, {
				context: { mode: 'upsert_section', sectionId: 'sec-a', content: 'Context from Mac A' },
			})
			await engineA.syncNow()
			await engineB.syncNow()
			const calOnB = vaultB.findMeetingByExternalKey('cal:cross-mac-1')
			assert.equal(calOnB?.scheduledStartAt, '2026-12-18T10:00:00.000Z')
			assert.equal(calOnB?.attendees?.[0]?.name, 'Alice')
			assert.equal(calOnB?.metadata?.onlyA, 'keep-a')
			assert.match(
				vaultB.readMeetingMarkdown(calMtgA.meeting.id, 'context.md')?.content ?? '',
				/Context from Mac A/,
			)

			// Concurrent metadata & external section edits merge without dropping either Mac's keys/sections
			vaultA.updateMeetingOpenMeta(calMtgA.meeting.id, {
				metadata: { fromA2: 'vA' },
				context: { mode: 'upsert_section', sectionId: 'sec-a2', content: 'Note A2' },
			})
			vaultB.updateMeetingOpenMeta(calMtgA.meeting.id, {
				metadata: { fromB2: 'vB' },
				context: { mode: 'upsert_section', sectionId: 'sec-b2', content: 'Note B2' },
			})
			const wsB = vaultB.getMeeting(calMtgA.meeting.id)?.workspace
			if (!wsB) throw new Error('expected workspace on B')
			vaultB.saveWorkspace(calMtgA.meeting.id, { ...wsB, revision: wsB.revision + 5 })

			await engineA.syncNow()
			await engineB.syncNow()
			await engineA.syncNow()

			const mergedCrossA = vaultA.getMeetingSummary(calMtgA.meeting.id)
			assert.equal(mergedCrossA?.metadata?.fromA2, 'vA')
			assert.equal(mergedCrossA?.metadata?.fromB2, 'vB')
			const mergedCtxA = vaultA.readMeetingMarkdown(calMtgA.meeting.id, 'context.md')?.content ?? ''
			assert.match(mergedCtxA, /Note A2/)
			assert.match(mergedCtxA, /Note B2/)

			// Fast-forward section replace/delete on Mac A propagates to clean Mac B
			vaultA.updateMeetingOpenMeta(calMtgA.meeting.id, {
				context: { mode: 'replace', sectionId: 'only-final', content: 'Replaced Tail' },
			})
			await engineA.syncNow()
			await engineB.syncNow()
			const replacedCtxB =
				vaultB.readMeetingMarkdown(calMtgA.meeting.id, 'context.md')?.content ?? ''
			assert.match(replacedCtxB, /Replaced Tail/)
			assert.equal(replacedCtxB.includes('Note B2'), false)

			// Mutation generation guard keeps dirty=1 if entity mutates concurrently during export/markSyncEntitySynced
			vaultA.updateMeetingOpenMeta(calMtgA.meeting.id, { metadata: { gen1: true } })
			const currentCloudVersion =
				vaultA.getSyncEntity('meeting', calMtgA.meeting.id)?.cloudVersion ?? 0
			const capturedGen = vaultA.getSyncMutationGen('meeting', calMtgA.meeting.id)
			vaultA.updateMeetingOpenMeta(calMtgA.meeting.id, { metadata: { gen2: true } })
			vaultA.markSyncEntitySynced(
				'meeting',
				calMtgA.meeting.id,
				currentCloudVersion,
				'sha-concurrent',
				null,
				capturedGen,
			)
			assert.equal(vaultA.getSyncEntity('meeting', calMtgA.meeting.id)?.dirty, true)
			await engineA.syncNow()
			await engineB.syncNow()
			assert.equal(vaultB.getMeetingSummary(calMtgA.meeting.id)?.metadata?.gen2, true)

			// Merged metadata exceeding 64 KiB fails explicitly instead of silently dropping losing side
			vaultA.updateMeetingOpenMeta(calMtgA.meeting.id, {
				metadata: { bigA: 'a'.repeat(MAX_METADATA_BYTES - 1024) },
			})
			await engineA.syncNow()
			vaultB.updateMeetingOpenMeta(calMtgA.meeting.id, {
				metadata: { bigB: 'b'.repeat(MAX_METADATA_BYTES - 1024) },
			})
			const conflictStatus = await engineB.syncNow()
			assert.equal(conflictStatus.phase, 'error')
			assert.match(conflictStatus.lastError ?? '', /exceeds 65536 bytes/)
			assert.ok(vaultB.getMeetingSummary(calMtgA.meeting.id)?.metadata?.bigB)

			// Local delete during pull downloadBundle must not be resurrected by stale pull response (#7)
			const delRaceMtg = vaultA.createMeeting({ title: 'Delete Race Meeting' })
			await engineA.syncNow()
			vaultB.deleteMeeting(calMtgA.meeting.id)
			await engineB.syncNow()
			assert.ok(vaultB.getMeeting(delRaceMtg.id))

			vaultA.updateMeetingOpenMeta(delRaceMtg.id, { agenda: 'Updated before B deletes' })
			await engineA.syncNow()

			let deletedMidDownload = false
			const raceEngineB = new CloudSyncEngine({
				settings: settingsB,
				getVault: () => vaultB,
				broadcast: () => {},
				fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
					const u =
						typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
					const res = await cloud.fetchImpl(input, init)
					if (!deletedMidDownload && u.includes(`/v1/bundles/${delRaceMtg.id}`)) {
						deletedMidDownload = true
						vaultB.deleteMeeting(delRaceMtg.id)
					}
					return res
				}) as typeof fetch,
				autoStart: false,
			})
			await loginMachine(raceEngineB, cloud)
			await raceEngineB.syncNow()
			raceEngineB.close()
			assert.equal(deletedMidDownload, true)
			assert.equal(vaultB.getMeeting(delRaceMtg.id), null)
			assert.ok(vaultB.getSyncEntity('meeting', delRaceMtg.id)?.deletedAt)

			// Conflict merge rejects remote docs: null instead of coercing (#10)
			const mergeErrEngine = new CloudSyncEngine({
				settings: settingsA,
				getVault: () => vaultA,
				broadcast: () => {},
				fetchImpl: cloud.fetchImpl,
				autoStart: false,
			})
			assert.throws(
				() =>
					(
						mergeErrEngine as unknown as {
							mergeMeetingConflict: (a: unknown, b: unknown) => unknown
						}
					).mergeMeetingConflict(vaultA.exportMeetingBundle(delRaceMtg.id), {
						...vaultA.exportMeetingBundle(delRaceMtg.id),
						docs: null,
					}),
				/must be an array/,
			)

			// localOnly whiteboard runs never upload to cloud, never get exported to sync bundle, and mergeMeetingConflict excludes localOnly
			const wbLocalMtg = vaultA.createMeeting({ title: 'Whiteboard Local Sync Isolation' })
			const wbArtDir = join(
				vaultA.meetingDir(wbLocalMtg.dirName),
				'artifacts',
				'meeting-whiteboard',
				'wb-sync-skip',
			)
			mkdirSync(wbArtDir, { recursive: true })
			writeFileSync(join(wbArtDir, 'whiteboard.json'), '{"stub":true}')
			vaultA.savePluginRun({
				runId: 'wb-sync-skip',
				pluginId: 'meeting-whiteboard',
				commandId: 'generate-whiteboard',
				scope: 'meeting',
				meetingIds: [wbLocalMtg.id],
				status: 'succeeded',
				localOnly: true,
				steps: ['done'],
				currentStep: 1,
				results: [
					{
						kind: 'viewer',
						viewerId: 'meeting-whiteboard-v1',
						schemaVersion: 1,
						title: 'AI 逻辑白板',
						dataArtifactRelPath: `meetings/${wbLocalMtg.dirName}/artifacts/meeting-whiteboard/wb-sync-skip/whiteboard.json`,
						previewSvgRelPath: `meetings/${wbLocalMtg.dirName}/artifacts/meeting-whiteboard/wb-sync-skip/preview.svg`,
						sha256: 'd'.repeat(64),
						sizeBytes: 13,
						localOnly: true,
					},
				],
				createdAt: '2026-12-10T04:00:00.000Z',
			})
			await engineA.syncNow()
			await engineB.syncNow()
			const pulledMtgB = vaultB.getMeeting(wbLocalMtg.id)
			assert.ok(pulledMtgB)
			assert.equal(pulledMtgB.pluginRuns.length, 0)

			// mergeMeetingConflict unions non-localOnly pluginRuns by runId and excludes localOnly runs
			const baseBundle = vaultA.exportMeetingBundle(wbLocalMtg.id)
			assert.ok(baseBundle)
			const mergedRunsBundle = (
				mergeErrEngine as unknown as {
					mergeMeetingConflict: (
						local: typeof baseBundle,
						remote: typeof baseBundle,
					) => typeof baseBundle
				}
			).mergeMeetingConflict(
				{
					...baseBundle,
					pluginRuns: [
						{
							runId: 'r-local',
							pluginId: 'pptx-deck',
							commandId: 'export-pptx',
							scope: 'meeting',
							meetingIds: [wbLocalMtg.id],
							status: 'succeeded',
							steps: ['done'],
							currentStep: 1,
							results: [],
							createdAt: '2026-12-10T04:01:00.000Z',
						},
						{
							runId: 'wb-should-drop',
							pluginId: 'meeting-whiteboard',
							commandId: 'generate-whiteboard',
							scope: 'meeting',
							meetingIds: [wbLocalMtg.id],
							status: 'succeeded',
							localOnly: true,
							steps: ['done'],
							currentStep: 1,
							results: [],
							createdAt: '2026-12-10T04:02:00.000Z',
						},
					],
				},
				{
					...baseBundle,
					pluginRuns: [
						{
							runId: 'r-remote',
							pluginId: 'pdf-report',
							commandId: 'export-pdf',
							scope: 'meeting',
							meetingIds: [wbLocalMtg.id],
							status: 'succeeded',
							steps: ['done'],
							currentStep: 1,
							results: [],
							createdAt: '2026-12-10T04:03:00.000Z',
						},
					],
				},
			)
			assert.ok(mergedRunsBundle)
			assert.deepEqual(mergedRunsBundle.pluginRuns.map((r) => r.runId).sort(), [
				'r-local',
				'r-remote',
			])
			mergeErrEngine.close()
		} finally {
			engineA.close()
			engineB.close()
			vaultA.close()
			vaultB.close()
			settingsA.close()
			settingsB.close()
			cloud.close()
		}
	})

	it('protects active recordings from remote delete/upsert and resolves Sync v2 3-way hash merges without losing shortened transcripts or divergent edits', async () => {
		const root = makeTempDir('roso-sync-v2-')
		const cloud = createInMemoryCloudServer()
		const settingsA = new AppSettingsStore(join(root, 'appA.sqlite'))
		const settingsB = new AppSettingsStore(join(root, 'appB.sqlite'))
		const vaultA = new WorkspaceVault(join(root, 'vaultA'))
		const vaultB = new WorkspaceVault(join(root, 'vaultB'))
		const activeIdsA = new Set<string>()
		const eventsA: LiveWsEvent[] = []

		for (const [s, devId, devName] of [
			[settingsA, 'dev-a', 'Mac-A'],
			[settingsB, 'dev-b', 'Mac-B'],
		] as const) {
			s.update({
				cloudSync: {
					endpoint: 'https://roso-sync.worker.hexly.ai',
					deviceId: devId,
					deviceName: devName,
					audioPolicy: 'off',
				},
			})
		}

		const engineA = new CloudSyncEngine({
			settings: settingsA,
			getVault: () => vaultA,
			broadcast: (ev) => eventsA.push(ev),
			isRecordingActive: (id) => activeIdsA.has(id),
			fetchImpl: cloud.fetchImpl,
			autoStart: false,
		})
		const engineB = new CloudSyncEngine({
			settings: settingsB,
			getVault: () => vaultB,
			broadcast: () => {},
			fetchImpl: cloud.fetchImpl,
			autoStart: false,
		})

		try {
			await loginMachine(engineA, cloud)
			await loginMachine(engineB, cloud)
			// 1. Seed a shared meeting on Mac A & sync to Mac B so both hold Sync v2 baseHashes
			const mtg = vaultA.createMeeting({
				title: '3-Way Merge Session',
				status: 'completed',
				metadata: { keepKey: 'base', dropKey: 'to-delete' },
			})
			vaultA.putMeetingTranscript(mtg.id, {
				ifMatchRevision: 0,
				completeSnapshot: true,
				turns: [
					{
						id: 't1',
						at: '00:01',
						track: 'mic',
						speaker: 'Me',
						text: 'Part 1',
						startMs: 1000,
						endMs: 2000,
						final: true,
					},
					{
						id: 't2',
						at: '00:03',
						track: 'mic',
						speaker: 'Me',
						text: 'Part 2',
						startMs: 3000,
						endMs: 4000,
						final: true,
					},
					{
						id: 't3',
						at: '00:05',
						track: 'mic',
						speaker: 'Me',
						text: 'Part 3',
						startMs: 5000,
						endMs: 6000,
						final: true,
					},
				],
			})
			vaultA.putMeetingDoc(mtg.id, {
				slug: 'prep',
				kind: 'context',
				title: 'Prep',
				content: 'Base prep doc',
			})
			await engineA.syncNow()
			await engineB.syncNow()
			assert.equal(vaultB.getMeeting(mtg.id)?.turns.length, 3)

			// 2. Mac B shortens transcript (3 turns -> 1 fused turn) & deletes metadata.dropKey;
			//    Mac A edits only metadata.localOnly (transcript unchanged from base!)
			const revB = vaultB.getMeeting(mtg.id)?.transcriptRevision ?? 0
			vaultB.putMeetingTranscript(mtg.id, {
				ifMatchRevision: revB,
				completeSnapshot: true,
				turns: [
					{
						id: 't-fused',
						at: '00:01',
						track: 'mic',
						speaker: 'Me',
						text: 'Fused single turn',
						startMs: 1000,
						endMs: 6000,
						final: true,
					},
				],
			})
			vaultB.updateMeetingOpenMeta(mtg.id, {
				metadata: { dropKey: null as unknown as string },
			})
			vaultA.updateMeetingOpenMeta(mtg.id, {
				metadata: { localOnly: 'preserved' },
			})
			await engineB.syncNow()
			await engineA.syncNow()

			const mergedA = vaultA.getMeeting(mtg.id)
			assert.equal(mergedA?.turns.length, 1)
			assert.equal(mergedA?.turns[0]?.id, 't-fused')
			assert.equal(mergedA?.metadata?.dropKey, undefined)
			assert.equal(mergedA?.metadata?.localOnly, 'preserved')
			assert.equal(mergedA?.metadata?.keepKey, 'base')
			assert.ok(eventsA.some((e) => e.type === 'transcript_updated' && e.meetingId === mtg.id))
			assert.ok(eventsA.some((e) => e.type === 'documents_updated' && e.meetingId === mtg.id))

			// 3. Divergent transcript edits on BOTH Mac A and Mac B preserve losing snapshot in sync-conflict doc
			// without leaking internal NLE diagnostics, and detach incoherent losing transcript annotations.
			await engineB.syncNow()
			vaultA.patchMeetingTranscript(mtg.id, {
				ops: [{ op: 'update_turn', turnId: 't-fused', patch: { text: 'Mac A divergent edit' } }],
			})
			vaultA.upsertAnnotation({
				id: 'ann-stale-loser',
				meetingId: mtg.id,
				scope: 'transcript',
				targetId: 't-fused',
				quote: 'Mac A divergent',
				note: 'Points only at Mac A wording',
				status: 'pending',
				createdAt: '2026-12-14T00:12:00Z',
			})
			vaultB.patchMeetingTranscript(mtg.id, {
				ops: [{ op: 'update_turn', turnId: 't-fused', patch: { text: 'Mac B divergent edit' } }],
			})
			await engineB.syncNow()
			await engineA.syncNow()
			const afterDivA = vaultA.getMeeting(mtg.id)
			const conflictDoc = afterDivA?.docs?.find((d) => d.slug.startsWith('sync-conflict-'))
			assert.ok(conflictDoc)
			assert.equal(conflictDoc.content.includes('timelineLanes'), false)
			assert.equal(conflictDoc.content.includes('timelineBlocks'), false)
			assert.equal(conflictDoc.content.includes('confidence'), false)
			assert.equal(conflictDoc.content.includes('pcmSha256'), false)
			assert.equal(conflictDoc.content.includes('detachedAnnotations'), true)
			assert.equal(
				afterDivA?.annotations.some((a) => a.id === 'ann-stale-loser'),
				false,
			)

			// 4. Remote delete while Mac A has active capture preserves local meeting & WAV and re-uploads after capture ends
			const liveMtg = vaultA.createMeeting({
				title: 'Active Capture Protection',
				status: 'completed',
			})
			await engineA.syncNow()
			await engineB.syncNow()
			assert.ok(vaultB.getMeeting(liveMtg.id))

			activeIdsA.add(liveMtg.id)
			vaultB.deleteMeeting(liveMtg.id)
			await engineB.syncNow()
			await engineA.syncNow()
			// Mac A MUST NOT delete liveMtg while recording is active!
			assert.ok(vaultA.getMeeting(liveMtg.id))
			assert.equal(vaultA.getSyncEntity('meeting', liveMtg.id)?.dirty, true)

			// 5. Remote upsert while Mac A has active capture defers pull without overwriting until capture releases
			const deferMtg = vaultA.createMeeting({ title: 'Defer Upsert Test', status: 'completed' })
			await engineA.syncNow()
			await engineB.syncNow()
			vaultB.updateMeetingMeta(deferMtg.id, { title: 'Remote Updated During Recording' })
			await engineB.syncNow()

			activeIdsA.add(deferMtg.id)
			await engineA.syncNow()
			// Title must remain local while recordingActive is true
			assert.equal(vaultA.getMeetingSummary(deferMtg.id)?.title, 'Defer Upsert Test')

			activeIdsA.delete(deferMtg.id)
			activeIdsA.delete(liveMtg.id)
			await engineA.syncNow()
			assert.equal(vaultA.getMeetingSummary(deferMtg.id)?.title, 'Remote Updated During Recording')

			// 6. Sync upload validates Sync v3 projection integrity BEFORE uploading corrupted bundles
			const driftMtg = vaultA.createMeeting({ title: 'Projection Guard', status: 'completed' })
			vaultA.admitLiveBlock(driftMtg.id, {
				block: {
					track: 'remote',
					seq: 1,
					region: 0,
					first: 0,
					pcm: [0, 16_000],
					pieces: ['Line one.'],
					est: [[0, 16_000]],
				},
				autoPlan: {
					base: [0, 1],
					starts: [{ id: 't-d1', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
				},
				projectedTurns: [
					{
						id: 't-d1',
						at: '00:00',
						track: 'remote',
						speaker: '远端-1',
						text: 'Line one.',
						startMs: 0,
						endMs: 1000,
						final: true,
					},
				],
			})
			// Simulate corrupted local materialized speaker diverging from stored cut.auto
			;(
				vaultA as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }
			).db
				.prepare('UPDATE transcript_turns SET speaker = ? WHERE meeting_id = ? AND id = ?')
				.run('远端-1 (Drifted)', driftMtg.id, 't-d1')
			const statusBefore = await engineA.syncNow()
			assert.equal(statusBefore.phase, 'error')
			assert.match(statusBefore.lastError ?? '', /projection diverges from stored turns/)
			assert.equal(vaultB.getMeeting(driftMtg.id), null)

			// Restore clean speaker so subsequent sync exercises order-only pubSeq healing cleanly
			;(
				vaultA as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }
			).db
				.prepare('UPDATE transcript_turns SET speaker = ? WHERE meeting_id = ? AND id = ?')
				.run('远端-1', driftMtg.id, 't-d1')

			// 7. Order-only cross-track take.asr pubSeq / seq drift self-heals losslessly before upload
			const orderDriftMtg = vaultA.createMeeting({
				title: 'Order-Only PubSeq Drift',
				status: 'completed',
			})
			vaultA.admitLiveBlock(orderDriftMtg.id, {
				block: {
					track: 'remote',
					seq: 1,
					region: 0,
					first: 0,
					pcm: [980_000, 1_010_000],
					pieces: ['Remote first draft.'],
					est: [[980_000, 1_010_000]],
				},
				autoPlan: {
					base: [0, 1],
					starts: [{ id: 't-018', at: 0, voice: '远端-1', confidence: 0.9, flags: [] }],
				},
				projectedTurns: [
					{
						id: 't-018',
						at: '01:01',
						track: 'remote',
						speaker: '远端-1',
						text: 'Remote first draft.',
						startMs: 61_440,
						endMs: 63_000,
						final: true,
					},
				],
			})
			vaultA.admitLiveBlock(orderDriftMtg.id, {
				block: {
					track: 'mic',
					seq: 2,
					region: 0,
					first: 0,
					pcm: [992_320, 1_008_000],
					pieces: ['Interleaved mic reply.'],
					est: [[992_320, 1_008_000]],
				},
				autoPlan: {
					base: [0, 1],
					starts: [{ id: 't-019', at: 0, voice: '我', confidence: 0.95, flags: [] }],
				},
				projectedTurns: [
					{
						id: 't-019',
						at: '01:02',
						track: 'mic',
						speaker: '我',
						text: 'Interleaved mic reply.',
						startMs: 62_020,
						endMs: 63_000,
						final: true,
					},
				],
			})
			vaultA.admitLiveBlock(orderDriftMtg.id, {
				block: {
					track: 'remote',
					seq: 3,
					region: 0,
					first: 1,
					pcm: [1_050_000, 1_130_000],
					pieces: ['Remote second draft.'],
					est: [[1_050_000, 1_130_000]],
				},
				autoPlan: {
					base: [1, 2],
					starts: [{ id: 't-020', at: 1, voice: '远端-1', confidence: 0.9, flags: [] }],
				},
				projectedTurns: [
					{
						id: 't-020',
						at: '01:05',
						track: 'remote',
						speaker: '远端-1',
						text: 'Remote second draft.',
						startMs: 65_840,
						endMs: 70_000,
						final: true,
					},
				],
			})
			vaultA.updateTurnEnrichment(orderDriftMtg.id, 't-019', {
				translation: '穿插的麦克风回复。',
			})

			// Simulate pre-17d75c1 M->N take.asr lacking pubSeq with colliding transcript_turns.seq
			const rawDbA = (
				vaultA as unknown as {
					db: { prepare: (s: string) => { run: (...a: unknown[]) => void } }
				}
			).db
			const legacyTakePayload = JSON.stringify({
				base: [0, 2],
				pcm: [980_000, 1_130_000],
				pieces: ['Calibrated one.', 'Calibrated two.', 'Calibrated three.'],
				times: [
					[983_040, 1_010_000],
					[1_053_440, 1_090_000],
					[1_115_520, 1_130_000],
				],
				provider: 'mai-batch',
				turns: [
					{ id: 't-018', first: 0, after: 1, speaker: '远端-1', voice: '远端-1', refined: true },
					{ id: 't-020', first: 1, after: 2, speaker: '远端-1', voice: '远端-1', refined: true },
					{
						id: 't-auth-0-2',
						first: 2,
						after: 3,
						speaker: '远端-1',
						voice: '远端-1',
						refined: true,
					},
				],
			})
			rawDbA
				.prepare(
					`INSERT INTO meeting_timeline_lanes (meeting_id, track, lane, clip_key, basis, payload_json)
					 VALUES (?, 'remote', 'take.asr', 'asr-win-0-2', 'legacy-basis', ?)`,
				)
				.run(orderDriftMtg.id, legacyTakePayload)
			rawDbA.prepare('DELETE FROM transcript_turns WHERE meeting_id = ?').run(orderDriftMtg.id)
			const insertLegacyTurn = rawDbA.prepare(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, NULL)`,
			)
			insertLegacyTurn.run(
				orderDriftMtg.id,
				't-018',
				1,
				'remote',
				'远端-1',
				'01:01',
				61_440,
				63_125,
				'Calibrated one.',
				null,
				1,
			)
			insertLegacyTurn.run(
				orderDriftMtg.id,
				't-019',
				2,
				'mic',
				'我',
				'01:02',
				62_020,
				63_000,
				'Interleaved mic reply.',
				'穿插的麦克风回复。',
				0,
			)
			insertLegacyTurn.run(
				orderDriftMtg.id,
				't-020',
				2,
				'remote',
				'远端-1',
				'01:05',
				65_840,
				68_125,
				'Calibrated two.',
				null,
				1,
			)
			insertLegacyTurn.run(
				orderDriftMtg.id,
				't-auth-0-2',
				3,
				'remote',
				'远端-1',
				'01:09',
				69_720,
				70_625,
				'Calibrated three.',
				null,
				1,
			)
			vaultA.invalidateLiveContext(orderDriftMtg.id)

			const healedSyncStatus = await engineA.syncNow()
			assert.equal(healedSyncStatus.phase, 'idle', healedSyncStatus.lastError ?? undefined)
			assert.equal(healedSyncStatus.pendingCount, 0)

			await engineB.syncNow()
			const syncedOrderMtg = vaultB.getMeeting(orderDriftMtg.id)
			assert.ok(syncedOrderMtg)
			assert.deepEqual(
				syncedOrderMtg.turns.map((t) => t.id),
				['t-018', 't-019', 't-020', 't-auth-0-2'],
			)
			assert.equal(
				syncedOrderMtg.turns.find((t) => t.id === 't-019')?.translation,
				'穿插的麦克风回复。',
			)
		} finally {
			engineA.close()
			engineB.close()
			vaultA.close()
			vaultB.close()
			settingsA.close()
			settingsB.close()
			cloud.close()
		}
	})
})
