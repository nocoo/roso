import syncPkg from '../package.json' with { type: 'json' }
import {
	extractCfAccessToken,
	isAllowedRedirectUri,
	randomToken,
	sha256Hex,
	signHs256Jwt,
	timingSafeEqual,
	verifyCfAccessJwt,
	verifyHs256Jwt,
	verifyPkceS256,
} from './crypto.ts'
import type {
	AccessTokenPayload,
	R2RangeLike,
	SyncMeetingMeta,
	SyncPushMutation,
	SyncWorkerEnv,
	VerifiedAccessIdentity,
} from './types.ts'

const SHA256_RE = /^[a-f0-9]{64}$/
const ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,120}$/
const AUTH_CODE_TTL_MS = 60_000
const ACCESS_TOKEN_TTL_SEC = 3600
const LIVE_TIMEOUT_MS = 2_000
const LIVE_HEADERS = {
	'X-Content-Type-Options': 'nosniff',
	'X-Robots-Tag': 'noindex',
}

export interface SyncHandlerDeps {
	verifyAccessJwt?: (request: Request, env: SyncWorkerEnv) => Promise<VerifiedAccessIdentity | null>
	nowMs?: () => number
	liveTimeoutMs?: number
}

// Limits handler wait time against a shared deadline; does not cancel in-flight D1 queries.
async function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
	const remaining = deadline - Date.now()
	if (remaining <= 0) throw new Error('live_timeout')
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('live_timeout')), remaining)
			}),
		])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

function jsonResponse(
	body: unknown,
	status = 200,
	extraHeaders?: Record<string, string>,
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			...extraHeaders,
		},
	})
}

async function readJson<T>(request: Request): Promise<T | null> {
	try {
		return (await request.json()) as T
	} catch {
		return null
	}
}

function parseRangeHeader(raw: string | null): R2RangeLike | undefined {
	if (!raw?.startsWith('bytes=')) return undefined
	const spec = raw.slice('bytes='.length).split(',')[0]?.trim()
	if (!spec) return undefined
	const [startStr, endStr] = spec.split('-')
	if (!startStr && endStr) {
		const suffix = Number.parseInt(endStr, 10)
		return Number.isFinite(suffix) && suffix > 0 ? { suffix } : undefined
	}
	const start = Number.parseInt(startStr ?? '', 10)
	if (!Number.isFinite(start) || start < 0) return undefined
	if (!endStr) {
		return { offset: start }
	}
	const end = Number.parseInt(endStr, 10)
	if (!Number.isFinite(end) || end < start) return undefined
	return { offset: start, length: end - start + 1 }
}

async function appendSyncEvent(
	env: SyncWorkerEnv,
	params: {
		userId: string
		entityType: 'meeting' | 'tag' | 'series' | 'glossary' | 'vault_ai_thread'
		entityId: string
		op: 'upsert' | 'delete'
		version: number
		payload: unknown
		nowIso: string
	},
): Promise<number> {
	const [seqRes] = await env.DB.batch<{ next_sync_seq: number }>([
		env.DB.prepare(
			'UPDATE users SET next_sync_seq = next_sync_seq + 1, updated_at = ? WHERE id = ? RETURNING next_sync_seq',
		).bind(params.nowIso, params.userId),
		env.DB.prepare(
			`INSERT INTO sync_events (user_id, seq, entity_type, entity_id, op, version, payload_json, created_at)
			 SELECT ?, next_sync_seq, ?, ?, ?, ?, ?, ?
			 FROM users WHERE id = ?`,
		).bind(
			params.userId,
			params.entityType,
			params.entityId,
			params.op,
			params.version,
			JSON.stringify(params.payload),
			params.nowIso,
			params.userId,
		),
	])
	const row = seqRes?.results?.[0]
	if (!row) throw new Error('USER_NOT_FOUND')
	return Number(row.next_sync_seq)
}

async function upsertBlobRecord(
	env: SyncWorkerEnv,
	params: {
		userId: string
		sha256: string
		r2Key: string
		kind: 'audio' | 'artifact'
		mimeType: string
		sizeBytes: number
		meetingId: string | null
		sourceDeviceId: string
		sourceDeviceName: string
		nowIso: string
	},
): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO blobs (user_id, sha256, r2_key, kind, mime_type, size_bytes, meeting_id, source_device_id, source_device_name, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(user_id, sha256) DO UPDATE SET
			size_bytes = excluded.size_bytes,
			mime_type = excluded.mime_type`,
	)
		.bind(
			params.userId,
			params.sha256,
			params.r2Key,
			params.kind,
			params.mimeType,
			params.sizeBytes,
			params.meetingId,
			params.sourceDeviceId,
			params.sourceDeviceName,
			params.nowIso,
		)
		.run()
}

async function authenticateBearer(
	request: Request,
	env: SyncWorkerEnv,
	nowSec: number,
): Promise<(AccessTokenPayload & { deviceName: string }) | null> {
	const auth = request.headers.get('authorization') ?? ''
	if (!auth.startsWith('Bearer ')) return null
	const token = auth.slice('Bearer '.length).trim()
	if (!token || !env.JWT_SIGNING_SECRET) return null
	const payload = await verifyHs256Jwt(token, env.JWT_SIGNING_SECRET, nowSec)
	if (!payload) return null
	const device = await env.DB.prepare(
		'SELECT id, name, revoked_at FROM devices WHERE id = ? AND user_id = ?',
	)
		.bind(payload.did, payload.sub)
		.first<{ id: string; name: string; revoked_at: string | null }>()
	if (!device || device.revoked_at) return null
	return { ...payload, deviceName: device.name || 'Mac' }
}

async function defaultVerifyAccess(
	request: Request,
	env: SyncWorkerEnv,
): Promise<VerifiedAccessIdentity | null> {
	const token = extractCfAccessToken(request)
	if (!token) return null
	return verifyCfAccessJwt(token, {
		teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
		aud: env.CF_ACCESS_AUD,
	})
}

export async function handleSyncRequest(
	request: Request,
	env: SyncWorkerEnv,
	deps: SyncHandlerDeps = {},
): Promise<Response> {
	const url = new URL(request.url)
	const path = url.pathname
	const method = request.method.toUpperCase()
	const nowMs = deps.nowMs ?? (() => Date.now())
	const nowIso = new Date(nowMs()).toISOString()
	const nowSec = Math.floor(nowMs() / 1000)

	if (method === 'GET' && path === '/api/live') {
		const deadline = Date.now() + (deps.liveTimeoutMs ?? LIVE_TIMEOUT_MS)
		let dbOk = false
		if (!env?.DB) {
			console.error('live_check_missing_binding', 'DB')
		} else {
			try {
				const row = await withDeadline(
					env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>(),
					deadline,
				)
				if (row?.ok !== 1) throw new Error('unexpected_result')
				dbOk = true
			} catch (err) {
				console.error('live_check_db_failed', err instanceof Error ? err.message : String(err))
			}
		}

		const bucketOk = Boolean(env?.BUCKET)
		if (!bucketOk) {
			console.error('live_check_missing_binding', 'BUCKET')
		}

		const healthy = dbOk && bucketOk
		return jsonResponse(
			{
				status: healthy ? 'ok' : 'down',
				service: 'roso-sync',
				version: syncPkg.version,
				timestamp: nowIso,
				checks: {
					db: dbOk ? 'ok' : 'error',
					bucket: bucketOk ? 'ok' : 'error',
				},
			},
			healthy ? 200 : 503,
			LIVE_HEADERS,
		)
	}

	if (method === 'GET' && path === '/auth/login') {
		const verify = deps.verifyAccessJwt ?? defaultVerifyAccess
		const identity = await verify(request, env)
		if (!identity) {
			return jsonResponse({ error: 'ACCESS_UNAUTHORIZED' }, 401)
		}
		const redirectUri = (url.searchParams.get('redirect_uri') ?? '').trim()
		const codeChallenge = (url.searchParams.get('code_challenge') ?? '').trim()
		const state = (url.searchParams.get('state') ?? '').trim()
		const deviceName = (url.searchParams.get('device_name') ?? '').trim().slice(0, 100)

		if (!isAllowedRedirectUri(redirectUri)) {
			return jsonResponse({ error: 'INVALID_REDIRECT_URI' }, 400)
		}
		if (!codeChallenge || codeChallenge.length < 32 || !state || state.length < 16) {
			return jsonResponse({ error: 'INVALID_AUTH_PARAMS' }, 400)
		}

		const userId = `usr_${(await sha256Hex(identity.email)).slice(0, 24)}`
		await env.DB.prepare(
			`INSERT INTO users (id, email, next_sync_seq, created_at, updated_at)
			 VALUES (?, ?, 0, ?, ?)
			 ON CONFLICT(email) DO UPDATE SET updated_at = excluded.updated_at`,
		)
			.bind(userId, identity.email, nowIso, nowIso)
			.run()

		const userRow = await env.DB.prepare('SELECT id, email FROM users WHERE email = ?')
			.bind(identity.email)
			.first<{ id: string; email: string }>()
		if (!userRow) return jsonResponse({ error: 'USER_UPSERT_FAILED' }, 500)

		const code = randomToken(32)
		const expiresAt = nowMs() + AUTH_CODE_TTL_MS
		await env.DB.prepare(
			`INSERT INTO auth_codes (code, user_id, email, code_challenge, device_name, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		)
			.bind(code, userRow.id, userRow.email, codeChallenge, deviceName, expiresAt)
			.run()

		// Opportunistically clean expired codes
		await env.DB.prepare('DELETE FROM auth_codes WHERE expires_at < ?').bind(nowMs()).run()

		const callbackUrl = new URL(redirectUri)
		callbackUrl.searchParams.set('code', code)
		callbackUrl.searchParams.set('state', state)
		return new Response(null, {
			status: 302,
			headers: {
				Location: callbackUrl.toString(),
				'Cache-Control': 'no-store',
			},
		})
	}

	if (method === 'POST' && path === '/v1/auth/exchange') {
		const body = await readJson<{
			code?: string
			code_verifier?: string
			device_id?: string
			device_name?: string
			platform?: string
		}>(request)
		if (!body?.code || !body.code_verifier || !body.device_id) {
			return jsonResponse({ error: 'INVALID_EXCHANGE_REQUEST' }, 400)
		}
		if (!ENTITY_ID_RE.test(body.device_id)) {
			return jsonResponse({ error: 'INVALID_DEVICE_ID' }, 400)
		}
		const codeRow = await env.DB.prepare(
			'SELECT code, user_id, email, code_challenge, device_name, expires_at, used_at FROM auth_codes WHERE code = ?',
		)
			.bind(body.code)
			.first<{
				code: string
				user_id: string
				email: string
				code_challenge: string
				device_name: string
				expires_at: number
				used_at: number | null
			}>()
		if (!codeRow || codeRow.used_at !== null || Number(codeRow.expires_at) < nowMs()) {
			return jsonResponse({ error: 'INVALID_OR_EXPIRED_CODE' }, 401)
		}
		const pkceOk = await verifyPkceS256(body.code_verifier, codeRow.code_challenge)
		if (!pkceOk) {
			return jsonResponse({ error: 'PKCE_VERIFICATION_FAILED' }, 401)
		}
		const consumeRes = await env.DB.prepare(
			'UPDATE auth_codes SET used_at = ? WHERE code = ? AND used_at IS NULL',
		)
			.bind(nowMs(), codeRow.code)
			.run()
		if (consumeRes.meta?.changes === 0) {
			return jsonResponse({ error: 'CODE_ALREADY_USED' }, 401)
		}

		const refreshToken = `rt_${randomToken(36)}`
		const refreshHash = await sha256Hex(refreshToken)
		const deviceName = (body.device_name || codeRow.device_name || 'Mac').trim().slice(0, 100)
		const platform = (body.platform || 'macos').trim().slice(0, 32)

		await env.DB.prepare(
			`INSERT INTO devices (id, user_id, name, platform, refresh_token_hash, created_at, last_seen_at, revoked_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
			 ON CONFLICT(id) DO UPDATE SET
				user_id = excluded.user_id,
				name = excluded.name,
				platform = excluded.platform,
				refresh_token_hash = excluded.refresh_token_hash,
				last_seen_at = excluded.last_seen_at,
				revoked_at = NULL`,
		)
			.bind(body.device_id, codeRow.user_id, deviceName, platform, refreshHash, nowIso, nowIso)
			.run()

		const accessToken = await signHs256Jwt(
			{ sub: codeRow.user_id, email: codeRow.email, did: body.device_id },
			env.JWT_SIGNING_SECRET,
			ACCESS_TOKEN_TTL_SEC,
			nowSec,
		)
		return jsonResponse({
			access_token: accessToken,
			expires_in: ACCESS_TOKEN_TTL_SEC,
			refresh_token: refreshToken,
			device_id: body.device_id,
			user: {
				id: codeRow.user_id,
				email: codeRow.email,
			},
		})
	}

	if (method === 'POST' && path === '/v1/auth/refresh') {
		const body = await readJson<{ device_id?: string; refresh_token?: string }>(request)
		if (!body?.device_id || !body.refresh_token) {
			return jsonResponse({ error: 'INVALID_REFRESH_REQUEST' }, 400)
		}
		const row = await env.DB.prepare(
			`SELECT d.id, d.user_id, d.refresh_token_hash, d.revoked_at, u.email
			 FROM devices d
			 JOIN users u ON u.id = d.user_id
			 WHERE d.id = ?`,
		)
			.bind(body.device_id)
			.first<{
				id: string
				user_id: string
				refresh_token_hash: string
				revoked_at: string | null
				email: string
			}>()
		if (!row || row.revoked_at) {
			return jsonResponse({ error: 'DEVICE_REVOKED_OR_UNKNOWN' }, 401)
		}
		const providedHash = await sha256Hex(body.refresh_token)
		if (!timingSafeEqual(providedHash, row.refresh_token_hash)) {
			return jsonResponse({ error: 'INVALID_REFRESH_TOKEN' }, 401)
		}

		const nextRefreshToken = `rt_${randomToken(36)}`
		const nextRefreshHash = await sha256Hex(nextRefreshToken)
		await env.DB.prepare(
			'UPDATE devices SET refresh_token_hash = ?, last_seen_at = ? WHERE id = ? AND revoked_at IS NULL',
		)
			.bind(nextRefreshHash, nowIso, row.id)
			.run()

		const accessToken = await signHs256Jwt(
			{ sub: row.user_id, email: row.email, did: row.id },
			env.JWT_SIGNING_SECRET,
			ACCESS_TOKEN_TTL_SEC,
			nowSec,
		)
		return jsonResponse({
			access_token: accessToken,
			expires_in: ACCESS_TOKEN_TTL_SEC,
			refresh_token: nextRefreshToken,
			device_id: row.id,
			user: { id: row.user_id, email: row.email },
		})
	}

	// All remaining /v1/* routes require a valid device Bearer access token
	const session = await authenticateBearer(request, env, nowSec)
	if (!session) {
		return jsonResponse({ error: 'UNAUTHORIZED' }, 401)
	}
	const userId = session.sub

	if (method === 'GET' && path === '/v1/auth/me') {
		const user = await env.DB.prepare('SELECT id, email, next_sync_seq FROM users WHERE id = ?')
			.bind(userId)
			.first<{ id: string; email: string; next_sync_seq: number }>()
		return jsonResponse({
			user: user
				? { id: user.id, email: user.email, latestSeq: Number(user.next_sync_seq) }
				: { id: userId, email: session.email, latestSeq: 0 },
			deviceId: session.did,
		})
	}

	if (method === 'GET' && path === '/v1/devices') {
		const { results } = await env.DB.prepare(
			`SELECT id, name, platform, created_at, last_seen_at, revoked_at
			 FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC`,
		)
			.bind(userId)
			.all<{
				id: string
				name: string
				platform: string
				created_at: string
				last_seen_at: string
				revoked_at: string | null
			}>()
		return jsonResponse({
			devices: results.map((d) => ({
				id: d.id,
				name: d.name,
				platform: d.platform,
				createdAt: d.created_at,
				lastSeenAt: d.last_seen_at,
				revokedAt: d.revoked_at,
				current: d.id === session.did,
			})),
		})
	}

	const revokeMatch = path.match(/^\/v1\/devices\/([^/]+)\/revoke$/)
	if (method === 'POST' && revokeMatch?.[1]) {
		const targetId = decodeURIComponent(revokeMatch[1])
		await env.DB.prepare(
			'UPDATE devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
		)
			.bind(nowIso, targetId, userId)
			.run()
		return jsonResponse({ ok: true, deviceId: targetId })
	}

	if (method === 'GET' && path === '/v1/sync/overview') {
		const userRow = await env.DB.prepare('SELECT id, email, next_sync_seq FROM users WHERE id = ?')
			.bind(userId)
			.first<{ id: string; email: string; next_sync_seq: number }>()
		const { results: meetingRows } = await env.DB.prepare(
			`SELECT id, version, title, scene, status, dir_name, content_sha256, meta_json,
				source_device_id, source_device_name, updated_at
			 FROM meetings
			 WHERE user_id = ? AND deleted_at IS NULL
			 ORDER BY updated_at DESC`,
		)
			.bind(userId)
			.all<{
				id: string
				version: number
				title: string
				scene: string
				status: string
				dir_name: string
				content_sha256: string
				meta_json: string
				source_device_id: string
				source_device_name: string
				updated_at: string
			}>()
		const { results: blobRows } = await env.DB.prepare(
			`SELECT meeting_id, kind, mime_type, size_bytes, source_device_id, source_device_name, created_at
			 FROM blobs WHERE user_id = ?`,
		)
			.bind(userId)
			.all<{
				meeting_id: string | null
				kind: string
				mime_type: string
				size_bytes: number
				source_device_id: string
				source_device_name: string
				created_at: string
			}>()
		const blobsByMeeting = new Map<
			string,
			{ count: number; bytes: number; audioCount: number; artifactCount: number }
		>()
		let totalBlobBytes = 0
		for (const b of blobRows) {
			const sz = Number(b.size_bytes ?? 0)
			totalBlobBytes += sz
			if (b.meeting_id) {
				const cur = blobsByMeeting.get(b.meeting_id) ?? {
					count: 0,
					bytes: 0,
					audioCount: 0,
					artifactCount: 0,
				}
				cur.count += 1
				cur.bytes += sz
				if (b.kind === 'audio') cur.audioCount += 1
				else cur.artifactCount += 1
				blobsByMeeting.set(b.meeting_id, cur)
			}
		}

		const tagCountRow = await env.DB.prepare(
			'SELECT COUNT(*) AS c FROM tags WHERE user_id = ? AND deleted_at IS NULL',
		)
			.bind(userId)
			.first<{ c: number }>()
		const seriesCountRow = await env.DB.prepare(
			'SELECT COUNT(*) AS c FROM meeting_series WHERE user_id = ? AND deleted_at IS NULL',
		)
			.bind(userId)
			.first<{ c: number }>()
		const glossaryRow = await env.DB.prepare(
			'SELECT terms_json FROM glossary_state WHERE user_id = ?',
		)
			.bind(userId)
			.first<{ terms_json: string }>()
		const glossaryTerms = glossaryRow ? (JSON.parse(glossaryRow.terms_json) as string[]) : []
		const vaultAiCountRow = await env.DB.prepare(
			'SELECT COUNT(*) AS c FROM vault_ai_threads WHERE user_id = ? AND deleted_at IS NULL',
		)
			.bind(userId)
			.first<{ c: number }>()

		const { results: deviceRows } = await env.DB.prepare(
			`SELECT id, name, platform, created_at, last_seen_at, revoked_at
			 FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC`,
		)
			.bind(userId)
			.all<{
				id: string
				name: string
				platform: string
				created_at: string
				last_seen_at: string
				revoked_at: string | null
			}>()

		return jsonResponse({
			user: {
				id: userRow?.id ?? userId,
				email: userRow?.email ?? session.email,
				latestSeq: Number(userRow?.next_sync_seq ?? 0),
			},
			counts: {
				meetings: meetingRows.length,
				tags: Number(tagCountRow?.c ?? 0),
				series: Number(seriesCountRow?.c ?? 0),
				glossaryTerms: glossaryTerms.length,
				vaultAiThreads: Number(vaultAiCountRow?.c ?? 0),
				blobs: blobRows.length,
				totalBlobBytes,
			},
			meetings: meetingRows.map((m) => {
				const meta = JSON.parse(m.meta_json || '{}') as Partial<SyncMeetingMeta>
				const blobStats = blobsByMeeting.get(m.id) ?? {
					count: 0,
					bytes: 0,
					audioCount: 0,
					artifactCount: 0,
				}
				return {
					id: m.id,
					title: m.title,
					scene: m.scene,
					status: m.status,
					dirName: m.dir_name,
					version: Number(m.version),
					durationSec: Number(meta.durationSec ?? 0),
					createdAt: meta.createdAt ?? m.updated_at,
					updatedAt: m.updated_at,
					sourceDeviceId: m.source_device_id || meta.sourceDeviceId || '',
					sourceDeviceName: m.source_device_name || meta.sourceDeviceName || '',
					blobCount: blobStats.count,
					blobBytes: blobStats.bytes,
					audioCount: blobStats.audioCount,
					artifactCount: blobStats.artifactCount,
				}
			}),
			devices: deviceRows.map((d) => ({
				id: d.id,
				name: d.name,
				platform: d.platform,
				createdAt: d.created_at,
				lastSeenAt: d.last_seen_at,
				revokedAt: d.revoked_at,
				current: d.id === session.did,
			})),
		})
	}

	if (method === 'GET' && path === '/v1/sync/changes') {
		const cursor = Math.max(0, Number.parseInt(url.searchParams.get('cursor') ?? '0', 10) || 0)
		const limit = Math.max(
			1,
			Math.min(200, Number.parseInt(url.searchParams.get('limit') ?? '200', 10) || 200),
		)
		const { results } = await env.DB.prepare(
			`SELECT seq, entity_type, entity_id, op, version, payload_json, created_at
			 FROM sync_events
			 WHERE user_id = ? AND seq > ?
			 ORDER BY seq ASC
			 LIMIT ?`,
		)
			.bind(userId, cursor, limit + 1)
			.all<{
				seq: number
				entity_type: string
				entity_id: string
				op: string
				version: number
				payload_json: string
				created_at: string
			}>()

		const hasMore = results.length > limit
		const slice = hasMore ? results.slice(0, limit) : results
		const nextCursor = slice.length > 0 ? Number(slice[slice.length - 1]?.seq ?? cursor) : cursor
		await env.DB.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?')
			.bind(nowIso, session.did)
			.run()

		return jsonResponse({
			cursor,
			nextCursor,
			hasMore,
			events: slice.map((e) => ({
				seq: Number(e.seq),
				entityType: e.entity_type,
				entityId: e.entity_id,
				op: e.op,
				version: Number(e.version),
				payload: JSON.parse(e.payload_json),
				createdAt: e.created_at,
			})),
		})
	}

	if (method === 'POST' && path === '/v1/sync/push') {
		const body = await readJson<{ mutations?: SyncPushMutation[] }>(request)
		if (!body || !Array.isArray(body.mutations)) {
			return jsonResponse({ error: 'INVALID_PUSH_BODY' }, 400)
		}

		const applied: Array<Record<string, unknown>> = []
		const conflicts: Array<Record<string, unknown>> = []

		for (const m of body.mutations) {
			if (!m || !ENTITY_ID_RE.test(m.entityId)) {
				conflicts.push({ entityType: m?.entityType, entityId: m?.entityId, reason: 'INVALID_ID' })
				continue
			}

			if (m.entityType === 'tag') {
				if (m.op === 'delete') {
					const existing = await env.DB.prepare(
						'SELECT id, version, deleted_at FROM tags WHERE user_id = ? AND id = ?',
					)
						.bind(userId, m.entityId)
						.first<{ id: string; version: number; deleted_at: string | null }>()
					if (!existing) {
						applied.push({ entityType: 'tag', entityId: m.entityId, op: 'delete', version: 0 })
						continue
					}
					if (existing.deleted_at) {
						applied.push({
							entityType: 'tag',
							entityId: m.entityId,
							op: 'delete',
							version: Number(existing.version),
						})
						continue
					}
					const nextVer = Number(existing.version) + 1
					await env.DB.prepare(
						'UPDATE tags SET deleted_at = ?, updated_at = ?, version = ? WHERE user_id = ? AND id = ?',
					)
						.bind(nowIso, nowIso, nextVer, userId, m.entityId)
						.run()
					const seq = await appendSyncEvent(env, {
						userId,
						entityType: 'tag',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						payload: { deletedAt: nowIso },
						nowIso,
					})
					applied.push({
						entityType: 'tag',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						seq,
					})
					continue
				}

				const rec = m.record
				if (!rec?.name?.trim()) {
					conflicts.push({ entityType: 'tag', entityId: m.entityId, reason: 'EMPTY_NAME' })
					continue
				}
				const cleanName = rec.name.trim().slice(0, 32)
				const nameLower = cleanName.toLowerCase()
				const byName = await env.DB.prepare(
					`SELECT id, name, color, sort_order, version, created_at, updated_at
					 FROM tags WHERE user_id = ? AND name_lower = ? AND deleted_at IS NULL`,
				)
					.bind(userId, nameLower)
					.first<{
						id: string
						name: string
						color: string
						sort_order: number
						version: number
						created_at: string
						updated_at: string
					}>()

				if (byName && byName.id !== m.entityId) {
					applied.push({
						entityType: 'tag',
						entityId: m.entityId,
						canonicalId: byName.id,
						status: 'merged',
						version: Number(byName.version),
						record: {
							id: byName.id,
							name: byName.name,
							color: byName.color,
							sortOrder: Number(byName.sort_order),
							createdAt: byName.created_at,
							updatedAt: byName.updated_at,
						},
					})
					continue
				}

				const existing = await env.DB.prepare(
					'SELECT id, version FROM tags WHERE user_id = ? AND id = ?',
				)
					.bind(userId, m.entityId)
					.first<{ id: string; version: number }>()

				const nextVer = existing ? Number(existing.version) + 1 : 1
				const createdAt = rec.createdAt || nowIso
				await env.DB.prepare(
					`INSERT INTO tags (user_id, id, name, name_lower, color, sort_order, version, created_at, updated_at, deleted_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
					 ON CONFLICT(user_id, id) DO UPDATE SET
						name = excluded.name,
						name_lower = excluded.name_lower,
						color = excluded.color,
						sort_order = excluded.sort_order,
						version = excluded.version,
						updated_at = excluded.updated_at,
						deleted_at = NULL`,
				)
					.bind(
						userId,
						m.entityId,
						cleanName,
						nameLower,
						rec.color || 'blue',
						Number(rec.sortOrder) || 1,
						nextVer,
						createdAt,
						nowIso,
					)
					.run()

				const payload = {
					id: m.entityId,
					name: cleanName,
					color: rec.color || 'blue',
					sortOrder: Number(rec.sortOrder) || 1,
					createdAt,
					updatedAt: nowIso,
				}
				const seq = await appendSyncEvent(env, {
					userId,
					entityType: 'tag',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					payload,
					nowIso,
				})
				applied.push({
					entityType: 'tag',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					seq,
				})
				continue
			}

			if (m.entityType === 'series') {
				if (m.op === 'delete') {
					const existing = await env.DB.prepare(
						'SELECT id, version, deleted_at FROM meeting_series WHERE user_id = ? AND id = ?',
					)
						.bind(userId, m.entityId)
						.first<{ id: string; version: number; deleted_at: string | null }>()
					if (!existing || existing.deleted_at) {
						applied.push({
							entityType: 'series',
							entityId: m.entityId,
							op: 'delete',
							version: Number(existing?.version ?? 0),
						})
						continue
					}
					const nextVer = Number(existing.version) + 1
					await env.DB.prepare(
						'UPDATE meeting_series SET deleted_at = ?, updated_at = ?, version = ? WHERE user_id = ? AND id = ?',
					)
						.bind(nowIso, nowIso, nextVer, userId, m.entityId)
						.run()
					const seq = await appendSyncEvent(env, {
						userId,
						entityType: 'series',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						payload: { deletedAt: nowIso },
						nowIso,
					})
					applied.push({
						entityType: 'series',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						seq,
					})
					continue
				}

				const rec = m.record
				if (!rec?.name?.trim()) {
					conflicts.push({ entityType: 'series', entityId: m.entityId, reason: 'EMPTY_NAME' })
					continue
				}
				const cleanName = rec.name.trim().slice(0, 80)
				const cleanColor =
					typeof rec.color === 'string' && rec.color.trim()
						? rec.color.trim().slice(0, 24)
						: 'violet'
				const cleanDesc =
					typeof rec.description === 'string' ? rec.description.trim().slice(0, 1000) : ''
				const nameLower = cleanName.toLowerCase()
				const byName = await env.DB.prepare(
					`SELECT id, name, color, description, version, created_at, updated_at
					 FROM meeting_series WHERE user_id = ? AND name_lower = ? AND deleted_at IS NULL`,
				)
					.bind(userId, nameLower)
					.first<{
						id: string
						name: string
						color: string
						description: string
						version: number
						created_at: string
						updated_at: string
					}>()

				if (byName && byName.id !== m.entityId) {
					applied.push({
						entityType: 'series',
						entityId: m.entityId,
						canonicalId: byName.id,
						status: 'merged',
						version: Number(byName.version),
						record: {
							id: byName.id,
							name: byName.name,
							color: byName.color || 'violet',
							description: byName.description || '',
							createdAt: byName.created_at,
							updatedAt: byName.updated_at,
						},
					})
					continue
				}

				const existing = await env.DB.prepare(
					'SELECT id, version FROM meeting_series WHERE user_id = ? AND id = ?',
				)
					.bind(userId, m.entityId)
					.first<{ id: string; version: number }>()
				const nextVer = existing ? Number(existing.version) + 1 : 1
				const createdAt = rec.createdAt || nowIso
				await env.DB.prepare(
					`INSERT INTO meeting_series (user_id, id, name, name_lower, color, description, version, created_at, updated_at, deleted_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
					 ON CONFLICT(user_id, id) DO UPDATE SET
						name = excluded.name,
						name_lower = excluded.name_lower,
						color = excluded.color,
						description = excluded.description,
						version = excluded.version,
						updated_at = excluded.updated_at,
						deleted_at = NULL`,
				)
					.bind(
						userId,
						m.entityId,
						cleanName,
						nameLower,
						cleanColor,
						cleanDesc,
						nextVer,
						createdAt,
						nowIso,
					)
					.run()

				const payload = {
					id: m.entityId,
					name: cleanName,
					color: cleanColor,
					description: cleanDesc,
					createdAt,
					updatedAt: nowIso,
				}
				const seq = await appendSyncEvent(env, {
					userId,
					entityType: 'series',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					payload,
					nowIso,
				})
				applied.push({
					entityType: 'series',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					seq,
				})
				continue
			}

			if (m.entityType === 'glossary') {
				const existing = await env.DB.prepare(
					'SELECT version, terms_json, deleted_terms_json FROM glossary_state WHERE user_id = ?',
				)
					.bind(userId)
					.first<{ version: number; terms_json: string; deleted_terms_json: string }>()
				const termSet = new Set<string>(
					existing ? (JSON.parse(existing.terms_json) as string[]) : [],
				)
				const deletedSet = new Set<string>(
					existing ? (JSON.parse(existing.deleted_terms_json) as string[]) : [],
				)
				for (const t of m.added ?? []) {
					const clean = t.trim()
					if (!clean) continue
					termSet.add(clean)
					deletedSet.delete(clean)
				}
				for (const t of m.removed ?? []) {
					const clean = t.trim()
					if (!clean) continue
					termSet.delete(clean)
					deletedSet.add(clean)
				}
				const mergedTerms = [...termSet]
				const mergedDeleted = [...deletedSet]
				const nextVer = existing ? Number(existing.version) + 1 : 1
				await env.DB.prepare(
					`INSERT INTO glossary_state (user_id, version, terms_json, deleted_terms_json, updated_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(user_id) DO UPDATE SET
						version = excluded.version,
						terms_json = excluded.terms_json,
						deleted_terms_json = excluded.deleted_terms_json,
						updated_at = excluded.updated_at`,
				)
					.bind(userId, nextVer, JSON.stringify(mergedTerms), JSON.stringify(mergedDeleted), nowIso)
					.run()
				const seq = await appendSyncEvent(env, {
					userId,
					entityType: 'glossary',
					entityId: 'default',
					op: 'upsert',
					version: nextVer,
					payload: { terms: mergedTerms, deletedTerms: mergedDeleted, updatedAt: nowIso },
					nowIso,
				})
				applied.push({
					entityType: 'glossary',
					entityId: 'default',
					op: 'upsert',
					version: nextVer,
					seq,
					terms: mergedTerms,
				})
				continue
			}

			if (m.entityType === 'meeting') {
				const existing = await env.DB.prepare(
					`SELECT id, version, bundle_key, content_sha256, meta_json, source_device_id, source_device_name, deleted_at
					 FROM meetings WHERE user_id = ? AND id = ?`,
				)
					.bind(userId, m.entityId)
					.first<{
						id: string
						version: number
						bundle_key: string
						content_sha256: string
						meta_json: string
						source_device_id: string
						source_device_name: string
						deleted_at: string | null
					}>()

				if (m.op === 'delete') {
					if (!existing) {
						applied.push({ entityType: 'meeting', entityId: m.entityId, op: 'delete', version: 0 })
						continue
					}
					if (existing.deleted_at) {
						applied.push({
							entityType: 'meeting',
							entityId: m.entityId,
							op: 'delete',
							version: Number(existing.version),
						})
						continue
					}
					const { results: blobKeys } = await env.DB.prepare(
						'SELECT r2_key FROM blobs WHERE user_id = ? AND meeting_id = ?',
					)
						.bind(userId, m.entityId)
						.all<{ r2_key: string }>()
					const keysToPurge = new Set<string>(blobKeys.map((b) => b.r2_key))
					if (existing.bundle_key) keysToPurge.add(existing.bundle_key)
					if (typeof env.BUCKET.list === 'function') {
						try {
							const listed = await env.BUCKET.list({
								prefix: `users/${userId}/meetings/${m.entityId}/`,
								limit: 500,
							})
							for (const obj of listed.objects) keysToPurge.add(obj.key)
						} catch {
							// Fallback to active bundle_key only
						}
					}
					if (keysToPurge.size > 0) {
						try {
							await env.BUCKET.delete([...keysToPurge])
						} catch {
							// Best-effort R2 purge; tombstone still commits cleanly
						}
					}
					await env.DB.prepare('DELETE FROM blobs WHERE user_id = ? AND meeting_id = ?')
						.bind(userId, m.entityId)
						.run()

					const nextVer = Number(existing.version) + 1
					await env.DB.prepare(
						"UPDATE meetings SET deleted_at = ?, bundle_key = '', content_sha256 = '', updated_at = ?, version = ? WHERE user_id = ? AND id = ?",
					)
						.bind(nowIso, nowIso, nextVer, userId, m.entityId)
						.run()
					const seq = await appendSyncEvent(env, {
						userId,
						entityType: 'meeting',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						payload: { deletedAt: nowIso },
						nowIso,
					})
					applied.push({
						entityType: 'meeting',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						seq,
					})
					continue
				}

				const sha = m.contentSha256 ?? ''
				if (!SHA256_RE.test(sha) || !m.meta) {
					conflicts.push({
						entityType: 'meeting',
						entityId: m.entityId,
						reason: 'INVALID_MEETING_MUTATION',
					})
					continue
				}
				const expectedKey = `users/${userId}/meetings/${m.entityId}/${sha}.json.gz`
				if (m.bundleKey && m.bundleKey !== expectedKey) {
					conflicts.push({
						entityType: 'meeting',
						entityId: m.entityId,
						reason: 'INVALID_BUNDLE_KEY',
					})
					continue
				}

				const baseVer = m.baseVersion ?? 0
				if (existing && Number(existing.version) !== baseVer) {
					if (existing.content_sha256 === sha && !existing.deleted_at) {
						applied.push({
							entityType: 'meeting',
							entityId: m.entityId,
							op: 'upsert',
							version: Number(existing.version),
							bundleKey: existing.bundle_key,
						})
						continue
					}
					conflicts.push({
						entityType: 'meeting',
						entityId: m.entityId,
						reason: 'VERSION_CONFLICT',
						cloudVersion: Number(existing.version),
						cloudBundleKey: existing.bundle_key,
						cloudContentSha256: existing.content_sha256,
						cloudMeta: JSON.parse(existing.meta_json) as SyncMeetingMeta,
						cloudDeletedAt: existing.deleted_at,
					})
					continue
				}

				const headObj = await env.BUCKET.head(expectedKey)
				if (!headObj) {
					conflicts.push({
						entityType: 'meeting',
						entityId: m.entityId,
						reason: 'BUNDLE_NOT_UPLOADED',
					})
					continue
				}

				const nextVer = existing ? Number(existing.version) + 1 : 1
				const sourceDeviceId = (
					existing?.source_device_id ||
					m.meta.sourceDeviceId ||
					session.did
				).slice(0, 120)
				const sourceDeviceName = (
					existing?.source_device_name ||
					m.meta.sourceDeviceName ||
					session.deviceName
				).slice(0, 100)
				const meta: SyncMeetingMeta = {
					id: m.entityId,
					title: String(m.meta.title ?? '').slice(0, 200),
					scene: String(m.meta.scene ?? '技术评审').slice(0, 40),
					status: String(m.meta.status ?? 'completed').slice(0, 24),
					dirName: String(m.meta.dirName ?? m.entityId).slice(0, 160),
					createdAt: String(m.meta.createdAt || nowIso),
					updatedAt: String(m.meta.updatedAt || nowIso),
					durationSec: Number(m.meta.durationSec ?? 0) || 0,
					sourceDeviceId,
					sourceDeviceName,
					...(Array.isArray(m.meta.blobs) ? { blobs: m.meta.blobs } : {}),
				}

				await env.DB.prepare(
					`INSERT INTO meetings (
						user_id, id, version, title, scene, status, dir_name,
						bundle_key, content_sha256, meta_json, source_device_id, source_device_name, updated_at, deleted_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
					ON CONFLICT(user_id, id) DO UPDATE SET
						version = excluded.version,
						title = excluded.title,
						scene = excluded.scene,
						status = excluded.status,
						dir_name = excluded.dir_name,
						bundle_key = excluded.bundle_key,
						content_sha256 = excluded.content_sha256,
						meta_json = excluded.meta_json,
						source_device_id = CASE WHEN meetings.source_device_id != '' THEN meetings.source_device_id ELSE excluded.source_device_id END,
						source_device_name = CASE WHEN meetings.source_device_name != '' THEN meetings.source_device_name ELSE excluded.source_device_name END,
						updated_at = excluded.updated_at,
						deleted_at = NULL`,
				)
					.bind(
						userId,
						m.entityId,
						nextVer,
						meta.title,
						meta.scene,
						meta.status,
						meta.dirName,
						expectedKey,
						sha,
						JSON.stringify(meta),
						sourceDeviceId,
						sourceDeviceName,
						nowIso,
					)
					.run()

				const seq = await appendSyncEvent(env, {
					userId,
					entityType: 'meeting',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					payload: {
						bundleKey: expectedKey,
						contentSha256: sha,
						meta,
					},
					nowIso,
				})
				applied.push({
					entityType: 'meeting',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					seq,
					bundleKey: expectedKey,
				})
				continue
			}

			if (m.entityType === 'vault_ai_thread') {
				const existing = await env.DB.prepare(
					`SELECT id, version, content_sha256, record_json, deleted_at
					 FROM vault_ai_threads WHERE user_id = ? AND id = ?`,
				)
					.bind(userId, m.entityId)
					.first<{
						id: string
						version: number
						content_sha256: string
						record_json: string
						deleted_at: string | null
					}>()

				if (m.op === 'delete') {
					if (!existing || existing.deleted_at) {
						applied.push({
							entityType: 'vault_ai_thread',
							entityId: m.entityId,
							op: 'delete',
							version: Number(existing?.version ?? 0),
						})
						continue
					}
					const nextVer = Number(existing.version) + 1
					await env.DB.prepare(
						"UPDATE vault_ai_threads SET deleted_at = ?, content_sha256 = '', record_json = '{}', message_count = 0, updated_at = ?, version = ? WHERE user_id = ? AND id = ?",
					)
						.bind(nowIso, nowIso, nextVer, userId, m.entityId)
						.run()
					const seq = await appendSyncEvent(env, {
						userId,
						entityType: 'vault_ai_thread',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						payload: { deletedAt: nowIso },
						nowIso,
					})
					applied.push({
						entityType: 'vault_ai_thread',
						entityId: m.entityId,
						op: 'delete',
						version: nextVer,
						seq,
					})
					continue
				}

				const rec = m.record
				const sha = m.contentSha256 ?? ''
				if (!rec?.thread || !Array.isArray(rec.messages) || !SHA256_RE.test(sha)) {
					conflicts.push({
						entityType: 'vault_ai_thread',
						entityId: m.entityId,
						reason: 'INVALID_VAULT_AI_THREAD',
					})
					continue
				}

				const baseVer = m.baseVersion ?? 0
				if (existing && Number(existing.version) !== baseVer) {
					if (existing.content_sha256 === sha && !existing.deleted_at) {
						applied.push({
							entityType: 'vault_ai_thread',
							entityId: m.entityId,
							op: 'upsert',
							version: Number(existing.version),
						})
						continue
					}
					conflicts.push({
						entityType: 'vault_ai_thread',
						entityId: m.entityId,
						reason: 'VERSION_CONFLICT',
						cloudVersion: Number(existing.version),
						cloudContentSha256: existing.content_sha256,
						cloudDeletedAt: existing.deleted_at,
					})
					continue
				}

				const nextVer = existing ? Number(existing.version) + 1 : 1
				const cleanTitle =
					String(rec.thread.title ?? '')
						.trim()
						.slice(0, 120) || '新知识库对话'
				const pinned = rec.thread.pinned ? 1 : 0
				const normalizedRecord = {
					schemaVersion: 1 as const,
					thread: {
						...rec.thread,
						id: m.entityId,
						title: cleanTitle,
						pinned: Boolean(rec.thread.pinned),
						updatedAt: String(rec.thread.updatedAt || nowIso),
						createdAt: String(rec.thread.createdAt || nowIso),
					},
					messages: rec.messages,
				}
				const recordJson = JSON.stringify(normalizedRecord)

				await env.DB.prepare(
					`INSERT INTO vault_ai_threads (
						user_id, id, version, title, pinned, message_count, content_sha256, record_json, updated_at, deleted_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
					ON CONFLICT(user_id, id) DO UPDATE SET
						version = excluded.version,
						title = excluded.title,
						pinned = excluded.pinned,
						message_count = excluded.message_count,
						content_sha256 = excluded.content_sha256,
						record_json = excluded.record_json,
						updated_at = excluded.updated_at,
						deleted_at = NULL`,
				)
					.bind(
						userId,
						m.entityId,
						nextVer,
						cleanTitle,
						pinned,
						rec.messages.length,
						sha,
						recordJson,
						nowIso,
					)
					.run()

				const seq = await appendSyncEvent(env, {
					userId,
					entityType: 'vault_ai_thread',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					payload: {
						contentSha256: sha,
						record: normalizedRecord,
					},
					nowIso,
				})
				applied.push({
					entityType: 'vault_ai_thread',
					entityId: m.entityId,
					op: 'upsert',
					version: nextVer,
					seq,
				})
			}
		}

		await env.DB.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?')
			.bind(nowIso, session.did)
			.run()

		const userRow = await env.DB.prepare('SELECT next_sync_seq FROM users WHERE id = ?')
			.bind(userId)
			.first<{ next_sync_seq: number }>()

		return jsonResponse({
			applied,
			conflicts,
			latestSeq: Number(userRow?.next_sync_seq ?? 0),
		})
	}

	const bundleMatch = path.match(/^\/v1\/bundles\/([^/]+)\/([a-f0-9]{64})$/)
	if (bundleMatch?.[1] && bundleMatch[2]) {
		const meetingId = decodeURIComponent(bundleMatch[1])
		const sha256 = bundleMatch[2]
		if (!ENTITY_ID_RE.test(meetingId)) {
			return jsonResponse({ error: 'INVALID_MEETING_ID' }, 400)
		}
		const r2Key = `users/${userId}/meetings/${meetingId}/${sha256}.json.gz`
		if (method === 'HEAD') {
			const head = await env.BUCKET.head(r2Key)
			return new Response(null, { status: head ? 200 : 404 })
		}
		if (method === 'PUT') {
			const existing = await env.BUCKET.head(r2Key)
			if (existing) {
				return jsonResponse({ ok: true, key: r2Key, sizeBytes: existing.size, deduplicated: true })
			}
			const data = await request.arrayBuffer()
			const putObj = await env.BUCKET.put(r2Key, data, {
				httpMetadata: { contentType: 'application/gzip' },
				customMetadata: { meetingId, sha256, userId },
			})
			return jsonResponse({ ok: true, key: r2Key, sizeBytes: putObj?.size ?? data.byteLength }, 201)
		}
		if (method === 'GET') {
			const obj = await env.BUCKET.get(r2Key)
			if (!obj) return jsonResponse({ error: 'BUNDLE_NOT_FOUND' }, 404)
			return new Response(obj.body, {
				status: 200,
				headers: {
					'Content-Type': 'application/octet-stream',
					'Content-Length': String(obj.size),
					'Cache-Control': 'private, max-age=31536000, immutable',
				},
			})
		}
	}

	// Large blob multipart upload endpoints
	const mpInitMatch = path.match(/^\/v1\/blobs\/([a-f0-9]{64})\/multipart$/)
	if (method === 'POST' && mpInitMatch?.[1]) {
		const sha256 = mpInitMatch[1]
		const body = await readJson<{
			mimeType?: string
			kind?: string
			meetingId?: string
			sourceDeviceId?: string
			sourceDeviceName?: string
		}>(request)
		const r2Key = `users/${userId}/blobs/${sha256}`
		const existing = await env.BUCKET.head(r2Key)
		if (existing) {
			return jsonResponse({ exists: true, key: r2Key, sizeBytes: existing.size })
		}
		const sourceDeviceId = (body?.sourceDeviceId || session.did).slice(0, 120)
		const sourceDeviceName = (body?.sourceDeviceName || session.deviceName).slice(0, 100)
		const mp = await env.BUCKET.createMultipartUpload(r2Key, {
			httpMetadata: { contentType: body?.mimeType || 'application/octet-stream' },
			customMetadata: {
				userId,
				sha256,
				kind: body?.kind === 'artifact' ? 'artifact' : 'audio',
				sourceDeviceId,
				sourceDeviceName,
				...(body?.meetingId ? { meetingId: body.meetingId } : {}),
			},
		})
		return jsonResponse({ exists: false, uploadId: mp.uploadId, key: r2Key }, 201)
	}

	const mpPartMatch = path.match(/^\/v1\/blobs\/([a-f0-9]{64})\/multipart\/([^/]+)\/parts\/(\d+)$/)
	if (method === 'PUT' && mpPartMatch?.[1] && mpPartMatch[2] && mpPartMatch[3]) {
		const sha256 = mpPartMatch[1]
		const uploadId = decodeURIComponent(mpPartMatch[2])
		const partNumber = Number.parseInt(mpPartMatch[3], 10)
		if (!Number.isFinite(partNumber) || partNumber < 1 || partNumber > 10_000) {
			return jsonResponse({ error: 'INVALID_PART_NUMBER' }, 400)
		}
		const r2Key = `users/${userId}/blobs/${sha256}`
		const mp = env.BUCKET.resumeMultipartUpload(r2Key, uploadId)
		const data = await request.arrayBuffer()
		const uploaded = await mp.uploadPart(partNumber, data)
		return jsonResponse({ partNumber: uploaded.partNumber, etag: uploaded.etag })
	}

	const mpCompleteMatch = path.match(/^\/v1\/blobs\/([a-f0-9]{64})\/multipart\/([^/]+)\/complete$/)
	if (method === 'POST' && mpCompleteMatch?.[1] && mpCompleteMatch[2]) {
		const sha256 = mpCompleteMatch[1]
		const uploadId = decodeURIComponent(mpCompleteMatch[2])
		const body = await readJson<{
			parts?: Array<{ partNumber: number; etag: string }>
			kind?: string
			mimeType?: string
			meetingId?: string
			sourceDeviceId?: string
			sourceDeviceName?: string
		}>(request)
		if (!body?.parts || body.parts.length === 0) {
			return jsonResponse({ error: 'MISSING_PARTS' }, 400)
		}
		const r2Key = `users/${userId}/blobs/${sha256}`
		const mp = env.BUCKET.resumeMultipartUpload(r2Key, uploadId)
		const completed = await mp.complete(body.parts)
		const kind = body.kind === 'artifact' ? 'artifact' : 'audio'
		const mimeType = body.mimeType || 'application/octet-stream'
		const sourceDeviceId = (body.sourceDeviceId || session.did).slice(0, 120)
		const sourceDeviceName = (body.sourceDeviceName || session.deviceName).slice(0, 100)
		await upsertBlobRecord(env, {
			userId,
			sha256,
			r2Key,
			kind,
			mimeType,
			sizeBytes: completed.size,
			meetingId: body.meetingId ?? null,
			sourceDeviceId,
			sourceDeviceName,
			nowIso,
		})
		return jsonResponse({ ok: true, key: r2Key, sizeBytes: completed.size })
	}

	const blobMatch = path.match(/^\/v1\/blobs\/([a-f0-9]{64})$/)
	if (blobMatch?.[1]) {
		const sha256 = blobMatch[1]
		const r2Key = `users/${userId}/blobs/${sha256}`

		if (method === 'HEAD') {
			const head = await env.BUCKET.head(r2Key)
			if (!head) return new Response(null, { status: 404 })
			return new Response(null, {
				status: 200,
				headers: {
					'Content-Length': String(head.size),
					'Content-Type': head.httpMetadata?.contentType ?? 'application/octet-stream',
				},
			})
		}

		if (method === 'PUT') {
			const kind = url.searchParams.get('kind') === 'artifact' ? 'artifact' : 'audio'
			const mimeType =
				request.headers.get('content-type')?.trim() ||
				url.searchParams.get('mime') ||
				'application/octet-stream'
			const meetingId = url.searchParams.get('meetingId') ?? null
			const sourceDeviceId = (url.searchParams.get('sourceDeviceId') || session.did).slice(0, 120)
			const sourceDeviceName = (
				url.searchParams.get('sourceDeviceName') || session.deviceName
			).slice(0, 100)

			const existing = await env.BUCKET.head(r2Key)
			let sizeBytes = existing?.size ?? 0
			if (!existing) {
				const putObj = await env.BUCKET.put(r2Key, request.body, {
					httpMetadata: { contentType: mimeType },
					customMetadata: {
						userId,
						sha256,
						kind,
						sourceDeviceId,
						sourceDeviceName,
						...(meetingId ? { meetingId } : {}),
					},
				})
				sizeBytes = putObj?.size ?? Number(request.headers.get('content-length') ?? 0)
			}

			await upsertBlobRecord(env, {
				userId,
				sha256,
				r2Key,
				kind,
				mimeType,
				sizeBytes,
				meetingId,
				sourceDeviceId,
				sourceDeviceName,
				nowIso,
			})

			return jsonResponse(
				{ ok: true, key: r2Key, sizeBytes, deduplicated: Boolean(existing) },
				existing ? 200 : 201,
			)
		}

		if (method === 'GET') {
			const range = parseRangeHeader(request.headers.get('range'))
			const obj = await env.BUCKET.get(r2Key, range ? { range } : undefined)
			if (!obj) return jsonResponse({ error: 'BLOB_NOT_FOUND' }, 404)
			const headers: Record<string, string> = {
				'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
				'Accept-Ranges': 'bytes',
				'Cache-Control': 'private, max-age=31536000, immutable',
			}
			if (range && typeof range.offset === 'number') {
				const end =
					typeof range.length === 'number'
						? Math.min(obj.size - 1, range.offset + range.length - 1)
						: obj.size - 1
				headers['Content-Range'] = `bytes ${range.offset}-${end}/${obj.size}`
				headers['Content-Length'] = String(Math.max(0, end - range.offset + 1))
				return new Response(obj.body, { status: 206, headers })
			}
			headers['Content-Length'] = String(obj.size)
			return new Response(obj.body, { status: 200, headers })
		}
	}

	return jsonResponse({ error: 'NOT_FOUND' }, 404)
}
