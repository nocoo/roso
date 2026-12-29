import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { describe, it } from 'node:test'
import syncPkg from '../package.json' with { type: 'json' }
import {
	base64UrlEncode,
	clearJwksCache,
	computePkceChallenge,
	isAllowedRedirectUri,
	randomToken,
	sha256Hex,
	verifyCfAccessJwt,
} from './crypto.ts'
import { handleSyncRequest } from './handler.ts'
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
} from './types.ts'

const MIGRATION_SQL = [
	readFileSync(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8'),
	readFileSync(new URL('../migrations/0002_source_device.sql', import.meta.url), 'utf8'),
	readFileSync(new URL('../migrations/0003_vault_ai_threads.sql', import.meta.url), 'utf8'),
	readFileSync(new URL('../migrations/0004_sync_indexes.sql', import.meta.url), 'utf8'),
	readFileSync(new URL('../migrations/0005_series_color_desc.sql', import.meta.url), 'utf8'),
].join('\n')

function createMockD1(): { d1: D1DatabaseLike; db: DatabaseSync } {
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
					const rows = db.prepare(query).all(...bound) as T[]
					return { results: rows }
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
	return { d1, db }
}

function createMockR2(): R2BucketLike {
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

	function makeMultipart(uploadId: string, key: string): R2MultipartUploadLike {
		return {
			key,
			uploadId,
			async uploadPart(partNumber, value): Promise<R2UploadedPartLike> {
				const mp = multiparts.get(uploadId)
				if (!mp) throw new Error('UPLOAD_NOT_FOUND')
				const bytes = await toBytes(value)
				const etag = `etag-${partNumber}-${bytes.byteLength}`
				mp.parts.set(partNumber, { etag, data: bytes })
				return { partNumber, etag }
			},
			async abort() {
				multiparts.delete(uploadId)
			},
			async complete(uploadedParts): Promise<R2ObjectLike> {
				const mp = multiparts.get(uploadId)
				if (!mp) throw new Error('UPLOAD_NOT_FOUND')
				const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber)
				const chunks = sorted.map((p) => {
					const found = mp.parts.get(p.partNumber)
					if (!found || found.etag !== p.etag) throw new Error('PART_MISMATCH')
					return found.data
				})
				const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
				const out = new Uint8Array(total)
				let offset = 0
				for (const c of chunks) {
					out.set(c, offset)
					offset += c.byteLength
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

	return {
		async head(key: string): Promise<R2ObjectLike | null> {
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
		async get(key: string, options?: { range?: R2RangeLike }): Promise<R2ObjectBodyLike | null> {
			const item = objects.get(key)
			if (!item) return null
			let slice = item.data
			if (options?.range) {
				const { offset = 0, length, suffix } = options.range
				if (typeof suffix === 'number') {
					slice = item.data.subarray(Math.max(0, item.data.byteLength - suffix))
				} else {
					const end =
						typeof length === 'number'
							? Math.min(item.data.byteLength, offset + length)
							: item.data.byteLength
					slice = item.data.subarray(offset, end)
				}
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
		async put(key, value, options): Promise<R2ObjectLike> {
			const data = await toBytes(value)
			objects.set(key, {
				data,
				httpMetadata: options?.httpMetadata,
				customMetadata: options?.customMetadata,
			})
			return {
				key,
				size: data.byteLength,
				etag: `etag-${data.byteLength}`,
				httpMetadata: options?.httpMetadata,
				customMetadata: options?.customMetadata,
			}
		},
		async delete(keys) {
			for (const k of Array.isArray(keys) ? keys : [keys]) {
				objects.delete(k)
			}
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
			const uploadId = `mp-${randomToken(8)}`
			multiparts.set(uploadId, {
				key,
				httpMetadata: options?.httpMetadata,
				customMetadata: options?.customMetadata,
				parts: new Map(),
			})
			return makeMultipart(uploadId, key)
		},
		resumeMultipartUpload(key, uploadId) {
			return makeMultipart(uploadId, key)
		},
	}
}

function createTestEnv(): { env: SyncWorkerEnv; close: () => void } {
	const { d1, db } = createMockD1()
	const env: SyncWorkerEnv = {
		DB: d1,
		BUCKET: createMockR2(),
		CF_ACCESS_TEAM_DOMAIN: 'https://nocoo.cloudflareaccess.com',
		CF_ACCESS_AUD: 'test-aud-tag',
		JWT_SIGNING_SECRET: 'super-secret-signing-key-for-unit-tests-only',
	}
	return { env, close: () => db.close() }
}

describe('roso-sync crypto & redirect allowlist', () => {
	it('validates redirect_uri allowlist strictly', () => {
		assert.equal(isAllowedRedirectUri('http://127.0.0.1:37068/api/sync/auth/callback'), true)
		assert.equal(isAllowedRedirectUri('http://localhost:7068/api/sync/auth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://roso.dev.hexly.ai/api/sync/auth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://roso.work.hexly.ai/api/sync/auth/callback'), true)

		assert.equal(isAllowedRedirectUri('https://evil.example.com/api/sync/auth/callback'), false)
		assert.equal(isAllowedRedirectUri('https://roso.dev.hexly.ai/other'), false)
		assert.equal(
			isAllowedRedirectUri('https://user:pass@roso.dev.hexly.ai/api/sync/auth/callback'),
			false,
		)
		assert.equal(isAllowedRedirectUri('https://dev.hexly.ai/api/sync/auth/callback'), false)
		assert.equal(isAllowedRedirectUri('http://127.0.0.1:37068/api/sync/auth/callback?x=1'), false)
	})

	it('verifies RS256 Cloudflare Access JWT against JWKS and rejects bad claims', async () => {
		clearJwksCache()
		const pair = await crypto.subtle.generateKey(
			{
				name: 'RSASSA-PKCS1-v1_5',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['sign', 'verify'],
		)
		const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey & {
			kid?: string
		}
		pubJwk.kid = 'kid-1'

		const makeJwt = async (payload: Record<string, unknown>, kid = 'kid-1') => {
			const h = base64UrlEncode(JSON.stringify({ alg: 'RS256', kid }))
			const p = base64UrlEncode(JSON.stringify(payload))
			const sig = await crypto.subtle.sign(
				'RSASSA-PKCS1-v1_5',
				pair.privateKey,
				new TextEncoder().encode(`${h}.${p}`),
			)
			return `${h}.${p}.${base64UrlEncode(new Uint8Array(sig))}`
		}

		let jwksHits = 0
		const mockFetch = (async () => {
			jwksHits += 1
			return new Response(JSON.stringify({ keys: [pubJwk] }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			})
		}) as unknown as typeof fetch

		const nowSec = 1_800_000_000
		const goodJwt = await makeJwt({
			iss: 'https://nocoo.cloudflareaccess.com',
			aud: ['test-aud-tag'],
			exp: nowSec + 3600,
			email: 'Architie@Gmail.com',
			sub: 'cf-sub-123',
		})

		const verified = await verifyCfAccessJwt(goodJwt, {
			teamDomain: 'https://nocoo.cloudflareaccess.com',
			aud: 'test-aud-tag',
			fetchImpl: mockFetch,
			nowSec,
		})
		assert.deepEqual(verified, { sub: 'cf-sub-123', email: 'architie@gmail.com' })
		assert.equal(jwksHits, 1)

		const wrongAud = await makeJwt({
			iss: 'https://nocoo.cloudflareaccess.com',
			aud: ['wrong-aud'],
			exp: nowSec + 3600,
			email: 'a@b.com',
		})
		assert.equal(
			await verifyCfAccessJwt(wrongAud, {
				teamDomain: 'https://nocoo.cloudflareaccess.com',
				aud: 'test-aud-tag',
				fetchImpl: mockFetch,
				nowSec,
			}),
			null,
		)

		const expired = await makeJwt({
			iss: 'https://nocoo.cloudflareaccess.com',
			aud: ['test-aud-tag'],
			exp: nowSec - 10,
			email: 'a@b.com',
		})
		assert.equal(
			await verifyCfAccessJwt(expired, {
				teamDomain: 'https://nocoo.cloudflareaccess.com',
				aud: 'test-aud-tag',
				fetchImpl: mockFetch,
				nowSec,
			}),
			null,
		)
	})
})

describe('roso-sync Worker HTTP end-to-end', () => {
	it('handles /api/live, PKCE login -> exchange -> refresh rotation -> device revocation', async () => {
		const { env, close } = createTestEnv()
		try {
			const liveRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/api/live'),
				env,
			)
			assert.equal(liveRes.status, 200)
			assert.equal(liveRes.headers.get('content-type'), 'application/json; charset=utf-8')
			assert.equal(liveRes.headers.get('cache-control'), 'no-store')
			assert.equal(liveRes.headers.get('x-robots-tag'), 'noindex')
			assert.equal(liveRes.headers.get('x-content-type-options'), 'nosniff')
			const liveJson = (await liveRes.json()) as {
				status: string
				service: string
				version: string
				checks: { db: string; bucket: string }
			}
			assert.equal(liveJson.status, 'ok')
			assert.equal(liveJson.service, 'roso-sync')
			assert.equal(liveJson.version, syncPkg.version)
			assert.deepEqual(liveJson.checks, { db: 'ok', bucket: 'ok' })

			const verifier = randomToken(48)
			const challenge = await computePkceChallenge(verifier)
			const state = randomToken(24)
			const loginUrl = new URL('https://roso-sync.worker.hexly.ai/auth/login')
			loginUrl.searchParams.set('code_challenge', challenge)
			loginUrl.searchParams.set('state', state)
			loginUrl.searchParams.set('redirect_uri', 'https://roso.dev.hexly.ai/api/sync/auth/callback')
			loginUrl.searchParams.set('device_name', 'MacBook-Pro')

			const loginRes = await handleSyncRequest(new Request(loginUrl), env, {
				verifyAccessJwt: async () => ({ sub: 'sub-1', email: 'architie@gmail.com' }),
			})
			assert.equal(loginRes.status, 302)
			const loc = new URL(loginRes.headers.get('location') ?? '')
			assert.equal(loc.origin, 'https://roso.dev.hexly.ai')
			assert.equal(loc.searchParams.get('state'), state)
			const authCode = loc.searchParams.get('code') ?? ''
			assert.ok(authCode.length > 20)

			// Exchange with wrong verifier fails
			const badEx = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/auth/exchange', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						code: authCode,
						code_verifier: randomToken(48),
						device_id: 'dev-mac-1',
					}),
				}),
				env,
			)
			assert.equal(badEx.status, 401)

			// Exchange with valid verifier succeeds
			const exRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/auth/exchange', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						code: authCode,
						code_verifier: verifier,
						device_id: 'dev-mac-1',
						device_name: 'MacBook-Pro',
					}),
				}),
				env,
			)
			assert.equal(exRes.status, 200)
			const session = (await exRes.json()) as {
				access_token: string
				refresh_token: string
				user: { id: string; email: string }
			}
			assert.equal(session.user.email, 'architie@gmail.com')

			// Reusing authCode fails
			const reuseEx = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/auth/exchange', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						code: authCode,
						code_verifier: verifier,
						device_id: 'dev-mac-1',
					}),
				}),
				env,
			)
			assert.equal(reuseEx.status, 401)

			// Refresh rotates token
			const refRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/auth/refresh', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						device_id: 'dev-mac-1',
						refresh_token: session.refresh_token,
					}),
				}),
				env,
			)
			assert.equal(refRes.status, 200)
			const rotated = (await refRes.json()) as { access_token: string; refresh_token: string }
			assert.notEqual(rotated.refresh_token, session.refresh_token)

			// List devices & revoke self
			const devRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/devices', {
					headers: { Authorization: `Bearer ${rotated.access_token}` },
				}),
				env,
			)
			assert.equal(devRes.status, 200)
			const devList = (await devRes.json()) as { devices: Array<{ id: string; current: boolean }> }
			assert.equal(devList.devices.length, 1)
			assert.equal(devList.devices[0]?.current, true)

			const revRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/devices/dev-mac-1/revoke', {
					method: 'POST',
					headers: { Authorization: `Bearer ${rotated.access_token}` },
				}),
				env,
			)
			assert.equal(revRes.status, 200)

			// Revoked device token is immediately rejected
			const meAfterRevoke = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/auth/me', {
					headers: { Authorization: `Bearer ${rotated.access_token}` },
				}),
				env,
			)
			assert.equal(meAfterRevoke.status, 401)
		} finally {
			close()
		}
	})

	it('syncs tags (with dedup), series, glossary, meetings (CAS conflict + R2 bundle), and blobs (single + multipart + Range)', async () => {
		const { env, close } = createTestEnv()
		try {
			const verifier = randomToken(48)
			const challenge = await computePkceChallenge(verifier)
			const loginUrl = `https://roso-sync.worker.hexly.ai/auth/login?code_challenge=${challenge}&state=${randomToken(20)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:37068/api/sync/auth/callback')}`
			const loginRes = await handleSyncRequest(new Request(loginUrl), env, {
				verifyAccessJwt: async () => ({ sub: 'u1', email: 'dev@example.com' }),
			})
			const code = new URL(loginRes.headers.get('location') ?? '').searchParams.get('code') ?? ''
			const exRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/auth/exchange', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ code, code_verifier: verifier, device_id: 'mac-a' }),
				}),
				env,
			)
			const { access_token: token } = (await exRes.json()) as { access_token: string }
			const authHeaders = {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
			}

			// 1. Push tag + duplicate case-insensitive tag -> merged canonicalId
			const tagPush = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'tag',
								entityId: 'tag-1',
								op: 'upsert',
								record: {
									name: 'Arch',
									color: 'blue',
									sortOrder: 1,
									createdAt: '2026-12-14T00:00:00Z',
								},
							},
							{
								entityType: 'tag',
								entityId: 'tag-dup',
								op: 'upsert',
								record: {
									name: 'arch',
									color: 'rose',
									sortOrder: 2,
									createdAt: '2026-12-14T00:00:01Z',
								},
							},
							{
								entityType: 'series',
								entityId: 'ser-1',
								op: 'upsert',
								record: { name: 'Weekly', createdAt: '2026-12-14T00:00:00Z' },
							},
							{
								entityType: 'glossary',
								entityId: 'default',
								op: 'upsert',
								added: ['Rosō', 'Magpie'],
								removed: [],
							},
						],
					}),
				}),
				env,
			)
			assert.equal(tagPush.status, 200)
			const tagPushJson = (await tagPush.json()) as {
				applied: Array<{ entityId: string; canonicalId?: string; status?: string }>
			}
			const merged = tagPushJson.applied.find((a) => a.entityId === 'tag-dup')
			assert.equal(merged?.canonicalId, 'tag-1')
			assert.equal(merged?.status, 'merged')

			// 2. Upload meeting bundle to R2, then push meeting metadata
			const bundleBytes = new TextEncoder().encode('{"fakeGzip":true,"meeting":"mtg-1"}')
			const sha = await sha256Hex(bundleBytes)
			const putBundle = await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/bundles/mtg-1/${sha}`, {
					method: 'PUT',
					headers: { Authorization: `Bearer ${token}` },
					body: bundleBytes,
				}),
				env,
			)
			assert.equal(putBundle.status, 201)

			const mtgPush = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'meeting',
								entityId: 'mtg-1',
								op: 'upsert',
								baseVersion: 0,
								contentSha256: sha,
								meta: {
									id: 'mtg-1',
									title: 'Sync Kickoff',
									scene: '技术评审',
									status: 'completed',
									dirName: '2026-12-14_sync',
									createdAt: '2026-12-14T00:00:00Z',
									updatedAt: '2026-12-14T00:10:00Z',
									durationSec: 600,
								},
							},
						],
					}),
				}),
				env,
			)
			assert.equal(mtgPush.status, 200)

			// 3. Stale baseVersion with different bundle triggers VERSION_CONFLICT
			const bundle2 = new TextEncoder().encode('{"fakeGzip":true,"v":2}')
			const sha2 = await sha256Hex(bundle2)
			await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/bundles/mtg-1/${sha2}`, {
					method: 'PUT',
					headers: { Authorization: `Bearer ${token}` },
					body: bundle2,
				}),
				env,
			)
			const conflictRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'meeting',
								entityId: 'mtg-1',
								op: 'upsert',
								baseVersion: 0,
								contentSha256: sha2,
								meta: {
									id: 'mtg-1',
									title: 'Conflicting Edit',
									scene: '技术评审',
									status: 'completed',
									dirName: '2026-12-14_sync',
									createdAt: '2026-12-14T00:00:00Z',
									updatedAt: '2026-12-14T00:12:00Z',
									durationSec: 600,
								},
							},
						],
					}),
				}),
				env,
			)
			const conflictJson = (await conflictRes.json()) as {
				conflicts: Array<{ reason: string; cloudVersion: number }>
			}
			assert.equal(conflictJson.conflicts[0]?.reason, 'VERSION_CONFLICT')
			assert.equal(conflictJson.conflicts[0]?.cloudVersion, 1)

			// 4. Pull changes from cursor=0
			const pullRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/changes?cursor=0&limit=10', {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
			)
			const pullJson = (await pullRes.json()) as {
				nextCursor: number
				events: Array<{ entityType: string; entityId: string }>
			}
			assert.equal(pullJson.events.length, 4)
			assert.equal(pullJson.nextCursor, 4)

			// 5. Download bundle back
			const getBundle = await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/bundles/mtg-1/${sha}`, {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
			)
			assert.equal(getBundle.status, 200)
			assert.equal(await getBundle.text(), '{"fakeGzip":true,"meeting":"mtg-1"}')

			// 6. Blob single upload + Range read + Multipart upload
			const audioBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
			const audioSha = await sha256Hex(audioBytes)
			const putBlob = await handleSyncRequest(
				new Request(
					`https://roso-sync.worker.hexly.ai/v1/blobs/${audioSha}?kind=audio&meetingId=mtg-1`,
					{
						method: 'PUT',
						headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/mp4' },
						body: audioBytes,
					},
				),
				env,
			)
			assert.equal(putBlob.status, 201)

			const rangeRes = await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/blobs/${audioSha}`, {
					headers: { Authorization: `Bearer ${token}`, Range: 'bytes=2-5' },
				}),
				env,
			)
			assert.equal(rangeRes.status, 206)
			assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-5/10')
			assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), new Uint8Array([2, 3, 4, 5]))

			const mpData = new Uint8Array([10, 20, 30, 40, 50, 60])
			const mpSha = await sha256Hex(mpData)
			const initMp = await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/blobs/${mpSha}/multipart`, {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({ kind: 'audio', mimeType: 'audio/mp4', meetingId: 'mtg-1' }),
				}),
				env,
			)
			assert.equal(initMp.status, 201)
			const { uploadId } = (await initMp.json()) as { uploadId: string }
			const p1 = (await (
				await handleSyncRequest(
					new Request(
						`https://roso-sync.worker.hexly.ai/v1/blobs/${mpSha}/multipart/${uploadId}/parts/1`,
						{
							method: 'PUT',
							headers: { Authorization: `Bearer ${token}` },
							body: mpData.subarray(0, 3),
						},
					),
					env,
				)
			).json()) as { partNumber: number; etag: string }
			const p2 = (await (
				await handleSyncRequest(
					new Request(
						`https://roso-sync.worker.hexly.ai/v1/blobs/${mpSha}/multipart/${uploadId}/parts/2`,
						{
							method: 'PUT',
							headers: { Authorization: `Bearer ${token}` },
							body: mpData.subarray(3),
						},
					),
					env,
				)
			).json()) as { partNumber: number; etag: string }
			const comp = await handleSyncRequest(
				new Request(
					`https://roso-sync.worker.hexly.ai/v1/blobs/${mpSha}/multipart/${uploadId}/complete`,
					{
						method: 'POST',
						headers: authHeaders,
						body: JSON.stringify({
							parts: [p1, p2],
							kind: 'audio',
							mimeType: 'audio/mp4',
							meetingId: 'mtg-1',
						}),
					},
				),
				env,
			)
			assert.equal(comp.status, 200)
			const getMp = await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/blobs/${mpSha}`, {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
			)
			assert.deepEqual(new Uint8Array(await getMp.arrayBuffer()), mpData)

			// 7. Overview reports meetings with source device + blob totals
			const overviewRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/overview', {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
			)
			assert.equal(overviewRes.status, 200)
			const overviewJson = (await overviewRes.json()) as {
				counts: {
					meetings: number
					tags: number
					series: number
					glossaryTerms: number
					blobs: number
					totalBlobBytes: number
				}
				meetings: Array<{
					id: string
					sourceDeviceId: string
					sourceDeviceName: string
					blobCount: number
					blobBytes: number
					audioCount: number
				}>
				devices: Array<{ id: string; name: string; current: boolean }>
			}
			assert.equal(overviewJson.counts.meetings, 1)
			assert.equal(overviewJson.counts.tags, 1)
			assert.equal(overviewJson.counts.series, 1)
			assert.equal(overviewJson.counts.glossaryTerms, 2)
			assert.equal(overviewJson.counts.blobs, 2)
			assert.equal(overviewJson.counts.totalBlobBytes, 16)
			assert.equal(overviewJson.meetings[0]?.id, 'mtg-1')
			assert.equal(overviewJson.meetings[0]?.sourceDeviceName, 'Mac')
			assert.equal(overviewJson.meetings[0]?.blobCount, 2)
			assert.equal(overviewJson.meetings[0]?.audioCount, 2)
			assert.equal(overviewJson.devices[0]?.current, true)

			// 8. Deleting a meeting purges its R2 bundle & R2 blobs + D1 blobs rows
			const delRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [{ entityType: 'meeting', entityId: 'mtg-1', op: 'delete' }],
					}),
				}),
				env,
			)
			assert.equal(delRes.status, 200)
			const deletedBundle = await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/bundles/mtg-1/${sha}`, {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
			)
			assert.equal(deletedBundle.status, 404)
			const deletedBlob = await handleSyncRequest(
				new Request(`https://roso-sync.worker.hexly.ai/v1/blobs/${audioSha}`, {
					headers: { Authorization: `Bearer ${token}` },
				}),
				env,
			)
			assert.equal(deletedBlob.status, 404)
			const afterDelOverview = (await (
				await handleSyncRequest(
					new Request('https://roso-sync.worker.hexly.ai/v1/sync/overview', {
						headers: { Authorization: `Bearer ${token}` },
					}),
					env,
				)
			).json()) as { counts: { meetings: number; blobs: number } }
			assert.equal(afterDelOverview.counts.meetings, 0)
			assert.equal(afterDelOverview.counts.blobs, 0)

			// 9. Vault AI thread push, dedupe, conflict, overview count, and soft-delete tombstone
			const threadRecord = {
				schemaVersion: 1 as const,
				thread: {
					id: 'vai-thread-1',
					title: 'Weekly Synthesis',
					pinned: true,
					mode: 'qa',
					reasoningEffort: 'medium',
					scope: { range: 'all', scene: null, seriesId: null, tagIds: [], meetingIds: [] },
					createdAt: '2026-12-16T00:00:00Z',
					updatedAt: '2026-12-16T00:01:00Z',
				},
				messages: [
					{
						id: 'vm-1',
						role: 'user',
						content: 'Key takeaways?',
						seq: 1,
						createdAt: '2026-12-16T00:00:30Z',
					},
				],
			}
			const threadSha = await sha256Hex(JSON.stringify(threadRecord))
			const pushThreadRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'vault_ai_thread',
								entityId: 'vai-thread-1',
								op: 'upsert',
								baseVersion: 0,
								contentSha256: threadSha,
								record: threadRecord,
							},
						],
					}),
				}),
				env,
			)
			assert.equal(pushThreadRes.status, 200)
			const pushThreadJson = (await pushThreadRes.json()) as {
				applied: Array<{ entityType: string; version: number }>
				conflicts: unknown[]
			}
			assert.equal(pushThreadJson.applied[0]?.entityType, 'vault_ai_thread')
			assert.equal(pushThreadJson.applied[0]?.version, 1)

			// Same sha dedupes cleanly even with stale baseVersion
			const dedupeRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'vault_ai_thread',
								entityId: 'vai-thread-1',
								op: 'upsert',
								baseVersion: 0,
								contentSha256: threadSha,
								record: threadRecord,
							},
						],
					}),
				}),
				env,
			)
			const dedupeJson = (await dedupeRes.json()) as {
				applied: Array<{ version: number }>
				conflicts: unknown[]
			}
			assert.equal(dedupeJson.applied[0]?.version, 1)
			assert.equal(dedupeJson.conflicts.length, 0)

			// Stale baseVersion with different sha returns VERSION_CONFLICT
			const threadConflictRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'vault_ai_thread',
								entityId: 'vai-thread-1',
								op: 'upsert',
								baseVersion: 0,
								contentSha256: 'c'.repeat(64),
								record: threadRecord,
							},
						],
					}),
				}),
				env,
			)
			const threadConflictJson = (await threadConflictRes.json()) as {
				conflicts: Array<{ reason: string }>
			}
			assert.equal(threadConflictJson.conflicts[0]?.reason, 'VERSION_CONFLICT')

			// Invalid payload rejected gracefully as conflict
			const invalidRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'vault_ai_thread',
								entityId: 'vai-thread-2',
								op: 'upsert',
								contentSha256: 'bad-sha',
							},
						],
					}),
				}),
				env,
			)
			const invalidJson = (await invalidRes.json()) as {
				conflicts: Array<{ reason: string }>
			}
			assert.equal(invalidJson.conflicts[0]?.reason, 'INVALID_VAULT_AI_THREAD')

			// Overview reports vaultAiThreads = 1
			const withThreadOv = (await (
				await handleSyncRequest(
					new Request('https://roso-sync.worker.hexly.ai/v1/sync/overview', {
						headers: { Authorization: `Bearer ${token}` },
					}),
					env,
				)
			).json()) as { counts: { vaultAiThreads: number } }
			assert.equal(withThreadOv.counts.vaultAiThreads, 1)

			// Delete thread + idempotent second delete
			const delThreadRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [{ entityType: 'vault_ai_thread', entityId: 'vai-thread-1', op: 'delete' }],
					}),
				}),
				env,
			)
			assert.equal(delThreadRes.status, 200)
			const delAgainRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/v1/sync/push', {
					method: 'POST',
					headers: authHeaders,
					body: JSON.stringify({
						mutations: [{ entityType: 'vault_ai_thread', entityId: 'vai-thread-1', op: 'delete' }],
					}),
				}),
				env,
			)
			assert.equal(delAgainRes.status, 200)
		} finally {
			close()
		}
	})

	it('uses partial active-row and covering D1 indexes across sync hot queries (0004)', () => {
		const { db } = createMockD1()
		try {
			const planText = (sql: string, ...params: SQLInputValue[]) =>
				(
					db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
						detail: string
					}>
				)
					.map((r) => r.detail)
					.join(' | ')

			assert.match(
				planText(
					'SELECT id FROM meetings WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC',
					'usr_1',
				),
				/idx_meetings_user_active_updated/,
			)
			assert.match(
				planText(
					'SELECT id FROM tags WHERE user_id = ? AND name_lower = ? AND deleted_at IS NULL',
					'usr_1',
					'arch',
				),
				/idx_tags_user_active_name/,
			)
			assert.match(
				planText('SELECT COUNT(*) FROM tags WHERE user_id = ? AND deleted_at IS NULL', 'usr_1'),
				// SQLite 3.55 reports COVERING INDEX for partial indexes; 3.54 reports INDEX.
				/(?:COVERING )?INDEX idx_tags_user_active_name/,
			)
			assert.match(
				planText(
					'SELECT id FROM meeting_series WHERE user_id = ? AND name_lower = ? AND deleted_at IS NULL',
					'usr_1',
					'weekly',
				),
				/idx_series_user_active_name/,
			)
			assert.match(
				planText(
					'SELECT COUNT(*) FROM vault_ai_threads WHERE user_id = ? AND deleted_at IS NULL',
					'usr_1',
				),
				/(?:COVERING )?INDEX idx_vault_ai_threads_user_active/,
			)
			assert.match(
				planText('SELECT r2_key FROM blobs WHERE user_id = ? AND meeting_id = ?', 'usr_1', 'mtg-1'),
				/COVERING INDEX idx_blobs_user_meeting_r2/,
			)
		} finally {
			db.close()
		}
	})

	it('publishes sync_events atomically via D1 batch so sequence allocation rolls back on insert failure', async () => {
		const { d1, db } = createMockD1()
		const batchCalls: number[] = []
		const origBatch = d1.batch.bind(d1)
		let failNextInsert = false
		d1.batch = async <T = unknown>(statements: D1PreparedStatementLike[]) => {
			batchCalls.push(statements.length)
			if (failNextInsert) {
				failNextInsert = false
				const wrapped = statements.map((stmt, idx) =>
					idx === 1
						? {
								...stmt,
								async all() {
									throw new Error('SIMULATED_INSERT_FAILURE')
								},
							}
						: stmt,
				)
				return origBatch<T>(wrapped)
			}
			return origBatch<T>(statements)
		}
		const env: SyncWorkerEnv = {
			DB: d1,
			BUCKET: createMockR2(),
			JWT_SIGNING_SECRET: 'super-secret-signing-key-for-unit-tests-only',
			CF_ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com',
			CF_ACCESS_AUD: 'aud-test',
		}
		try {
			const now = new Date().toISOString()
			db.prepare(
				'INSERT INTO users (id, email, next_sync_seq, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
			).run('usr_atomic', 'atomic@example.com', now, now)
			db.prepare(
				'INSERT INTO devices (id, user_id, name, refresh_token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
			).run('dev_1', 'usr_atomic', 'Mac', 'hash_1', now, now)

			// Exercise push path directly with a valid signed session token
			const payload = {
				sub: 'usr_atomic',
				email: 'atomic@example.com',
				did: 'dev_1',
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 300,
			}
			const enc = (obj: unknown) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)))
			const unsigned = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`
			const key = await crypto.subtle.importKey(
				'raw',
				new TextEncoder().encode(env.JWT_SIGNING_SECRET),
				{ name: 'HMAC', hash: 'SHA-256' },
				false,
				['sign'],
			)
			const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned))
			const token = `${unsigned}.${base64UrlEncode(new Uint8Array(sig))}`

			failNextInsert = true
			await assert.rejects(
				() =>
					handleSyncRequest(
						new Request('https://sync.test/v1/sync/push', {
							method: 'POST',
							headers: {
								authorization: `Bearer ${token}`,
								'content-type': 'application/json',
							},
							body: JSON.stringify({
								mutations: [
									{
										entityType: 'tag',
										entityId: 'tag-1',
										op: 'upsert',
										record: { name: 'Arch', color: 'blue', sortOrder: 0, createdAt: now },
									},
								],
							}),
						}),
						env,
					),
				/SIMULATED_INSERT_FAILURE/,
			)
			const seqAfterRollback = db
				.prepare('SELECT next_sync_seq FROM users WHERE id = ?')
				.get('usr_atomic') as { next_sync_seq: number }
			assert.equal(seqAfterRollback.next_sync_seq, 0)
			assert.deepEqual(batchCalls, [2])

			const okPush = await handleSyncRequest(
				new Request('https://sync.test/v1/sync/push', {
					method: 'POST',
					headers: {
						authorization: `Bearer ${token}`,
						'content-type': 'application/json',
					},
					body: JSON.stringify({
						mutations: [
							{
								entityType: 'tag',
								entityId: 'tag-2',
								op: 'upsert',
								record: { name: 'Design', color: 'pink', sortOrder: 1, createdAt: now },
							},
						],
					}),
				}),
				env,
			)
			assert.equal(okPush.status, 200)
			const changes = (await (
				await handleSyncRequest(
					new Request('https://sync.test/v1/sync/changes?cursor=0', {
						headers: { authorization: `Bearer ${token}` },
					}),
					env,
				)
			).json()) as { nextCursor: number; events: Array<{ seq: number; entityId: string }> }
			assert.equal(changes.nextCursor, 1)
			assert.deepEqual(
				changes.events.map((e) => [e.seq, e.entityId]),
				[[1, 'tag-2']],
			)
			assert.deepEqual(batchCalls, [2, 2])
		} finally {
			db.close()
		}
	})

	it('enforces system1-live contract on /api/live (missing bindings, errors, deadline timeout, no 200 logs)', async () => {
		const { env, close } = createTestEnv()
		const logs: unknown[][] = []
		const infos: unknown[][] = []
		const errors: unknown[][] = []
		const origLog = console.log
		const origInfo = console.info
		const origError = console.error
		console.log = (...args) => {
			logs.push(args)
		}
		console.info = (...args) => {
			infos.push(args)
		}
		console.error = (...args) => {
			errors.push(args)
		}
		try {
			const okRes = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/api/live'),
				env,
			)
			assert.equal(okRes.status, 200)
			assert.equal(okRes.headers.get('content-type'), 'application/json; charset=utf-8')
			assert.equal(okRes.headers.get('cache-control'), 'no-store')
			assert.equal(okRes.headers.get('x-robots-tag'), 'noindex')
			assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff')
			const okText = await okRes.text()
			assert.ok(okText.length <= 4096)
			assert.equal(logs.length, 0)
			assert.equal(infos.length, 0)
			assert.equal(errors.length, 0)

			const noDb = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/api/live'),
				{ ...env, DB: undefined as unknown as D1DatabaseLike },
			)
			assert.equal(noDb.status, 503)
			assert.deepEqual(((await noDb.json()) as { checks: unknown }).checks, {
				db: 'error',
				bucket: 'ok',
			})

			const noBucket = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/api/live'),
				{ ...env, BUCKET: undefined as unknown as R2BucketLike },
			)
			assert.equal(noBucket.status, 503)
			assert.deepEqual(((await noBucket.json()) as { checks: unknown }).checks, {
				db: 'ok',
				bucket: 'error',
			})

			const dbErrorEnv: SyncWorkerEnv = {
				...env,
				DB: {
					prepare: () => ({
						bind: () => {
							throw new Error('unused')
						},
						first: () => Promise.reject(new Error('secret d1 detail')),
						all: () => Promise.resolve({ results: [] }),
						run: () => Promise.resolve({ success: true }),
					}),
					batch: () => Promise.resolve([]),
				},
			}
			const failed = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/api/live'),
				dbErrorEnv,
			)
			assert.equal(failed.status, 503)
			const failedText = await failed.text()
			assert.ok(!failedText.includes('secret d1 detail'))
			assert.equal((JSON.parse(failedText) as { status: string }).status, 'down')

			const never = new Promise<never>(() => {})
			const slowEnv: SyncWorkerEnv = {
				...env,
				DB: {
					prepare: () => ({
						bind: () => {
							throw new Error('unused')
						},
						first: () => never,
						all: () => Promise.resolve({ results: [] }),
						run: () => Promise.resolve({ success: true }),
					}),
					batch: () => Promise.resolve([]),
				},
			}
			const timedOut = await handleSyncRequest(
				new Request('https://roso-sync.worker.hexly.ai/api/live'),
				slowEnv,
				{ liveTimeoutMs: 15 },
			)
			assert.equal(timedOut.status, 503)
			assert.equal(((await timedOut.json()) as { status: string }).status, 'down')
			assert.ok(errors.length >= 4)
		} finally {
			console.log = origLog
			console.info = origInfo
			console.error = origError
			close()
		}
	})
})
