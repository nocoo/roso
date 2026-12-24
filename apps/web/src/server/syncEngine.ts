import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
	MAX_METADATA_BYTES,
	OpenPlatformPayloadTooLargeError,
	OpenPlatformValidationError,
} from '../shared/contextSections.ts'
import type {
	CloudSyncDevice,
	CloudSyncOverviewPayload,
	CloudSyncPhase,
	CloudSyncStatus,
	LiveWsEvent,
	MeetingDocRecord,
	MeetingDocTombstone,
	MeetingResourceHashes,
	RemoteCloudSyncOverview,
	TagColor,
	TranscriptTurn,
	UserAnnotation,
	WorkspaceTag,
} from '../shared/types.ts'
import type { AppSettingsStore } from './appSettings.ts'
import { MAX_MEETING_DOC_BYTES, MAX_MEETING_DOCS_TOTAL_BYTES } from './substrate/validators.ts'
import {
	computeBundleResourceHashes,
	normalizeIncomingBundleToV3,
	type SyncedMeetingBundle,
	type SyncedVaultAiThreadBundle,
	type WorkspaceVault,
} from './vault.ts'

const execFileAsync = promisify(execFile)

const LOGIN_TTL_MS = 10 * 60_000
const MULTIPART_THRESHOLD_BYTES = 45 * 1024 * 1024
const MULTIPART_CHUNK_BYTES = 20 * 1024 * 1024
const DEFAULT_POLL_INTERVAL_MS = 60_000
const DEFAULT_PUSH_DEBOUNCE_MS = 3_000

export type AudioTranscoder = (srcWavPath: string, dstM4aPath: string) => Promise<boolean>

export async function defaultAfconvertTranscoder(
	srcWavPath: string,
	dstM4aPath: string,
): Promise<boolean> {
	if (process.platform !== 'darwin' || !existsSync('/usr/bin/afconvert')) {
		return false
	}
	const tmpDst = `${dstM4aPath}.tmp-${process.pid}-${Date.now()}`
	try {
		mkdirSync(dirname(dstM4aPath), { recursive: true })
		await execFileAsync(
			'/usr/bin/afconvert',
			['-f', 'm4af', '-d', 'aac', '-b', '48000', srcWavPath, tmpDst],
			{ timeout: 120_000 },
		)
		if (!existsSync(tmpDst) || statSync(tmpDst).size === 0) {
			return false
		}
		renameSync(tmpDst, dstM4aPath)
		return true
	} catch {
		try {
			if (existsSync(tmpDst)) unlinkSync(tmpDst)
		} catch {
			// Ignore cleanup errors
		}
		return false
	}
}

function sha256HexBuf(data: Uint8Array | string): string {
	return createHash('sha256').update(data).digest('hex')
}

function base64Url(buf: Buffer): string {
	return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function computePkceChallenge(verifier: string): string {
	return base64Url(createHash('sha256').update(verifier).digest())
}

interface PendingLogin {
	codeVerifier: string
	returnTo: string
	endpoint: string
	createdAtMs: number
}

interface RemoteSyncEvent {
	seq: number
	entityType: 'meeting' | 'tag' | 'series' | 'glossary' | 'vault_ai_thread'
	entityId: string
	op: 'upsert' | 'delete'
	version: number
	payload: Record<string, unknown>
	createdAt: string
}

export interface SyncEngineOptions {
	settings: AppSettingsStore
	getVault: () => WorkspaceVault
	broadcast: (event: LiveWsEvent) => void
	isRecordingActive?: (meetingId: string) => boolean
	withMeetingMutationBoundary?: <T>(meetingId: string, fn: () => Promise<T> | T) => Promise<T>
	fetchImpl?: typeof fetch
	transcodeAudio?: AudioTranscoder
	pollIntervalMs?: number
	pushDebounceMs?: number
	autoStart?: boolean
	multipartThresholdBytes?: number
	multipartChunkBytes?: number
}

export class CloudSyncEngine {
	private readonly settings: AppSettingsStore
	private readonly getVault: () => WorkspaceVault
	private readonly broadcast: (event: LiveWsEvent) => void
	private readonly isRecordingActive: (meetingId: string) => boolean
	private readonly withMeetingMutationBoundary: <T>(
		meetingId: string,
		fn: () => Promise<T> | T,
	) => Promise<T>
	private readonly fetchImpl: typeof fetch
	private readonly transcodeAudio: AudioTranscoder
	private readonly pollIntervalMs: number
	private readonly pushDebounceMs: number
	private readonly multipartThresholdBytes: number
	private readonly multipartChunkBytes: number

	private readonly pendingLogins = new Map<string, PendingLogin>()
	private readonly audioDownloads = new Map<string, Promise<string | null>>()
	private accessToken: string | null = null
	private accessTokenExpiresAtMs = 0
	private phase: CloudSyncPhase = 'disabled'
	private lastError: string | null = null
	private syncInFlight: Promise<CloudSyncStatus> | null = null
	private pollTimer: ReturnType<typeof setInterval> | null = null
	private debounceTimer: ReturnType<typeof setTimeout> | null = null
	private unsubscribeVault: (() => void) | null = null
	private closed = false

	constructor(options: SyncEngineOptions) {
		this.settings = options.settings
		this.getVault = options.getVault
		this.broadcast = options.broadcast
		this.isRecordingActive = options.isRecordingActive ?? (() => false)
		this.withMeetingMutationBoundary =
			options.withMeetingMutationBoundary ?? ((_id, fn) => Promise.resolve(fn()))
		this.fetchImpl = options.fetchImpl ?? fetch
		this.transcodeAudio = options.transcodeAudio ?? defaultAfconvertTranscoder
		this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
		this.pushDebounceMs = options.pushDebounceMs ?? DEFAULT_PUSH_DEBOUNCE_MS
		this.multipartThresholdBytes = options.multipartThresholdBytes ?? MULTIPART_THRESHOLD_BYTES
		this.multipartChunkBytes = options.multipartChunkBytes ?? MULTIPART_CHUNK_BYTES
		this.attachVault(this.getVault())
		if (options.autoStart !== false) {
			this.reconfigureScheduler()
		}
	}

	attachVault(vault: WorkspaceVault): void {
		this.unsubscribeVault?.()
		this.unsubscribeVault = vault.onSyncMutation((ev) => {
			const cfg = this.settings.peek().cloudSync
			const connected = Boolean(cfg.refreshToken.trim() && cfg.userEmail.trim())
			if (!connected) return
			if (!cfg.enabled) {
				if (ev.op === 'delete') {
					void this.pushDirty(true).catch(() => {})
				}
				return
			}
			if (ev.immediate) {
				this.clearDebounce()
				void this.syncNow().catch(() => {})
				return
			}
			if (
				ev.entityType === 'meeting' &&
				ev.op === 'upsert' &&
				this.isRecordingActive(ev.entityId)
			) {
				return
			}
			this.schedulePush()
		})
	}

	private clearDebounce(): void {
		if (this.debounceTimer !== null) {
			clearTimeout(this.debounceTimer)
			this.debounceTimer = null
		}
	}

	private schedulePush(): void {
		if (this.closed) return
		this.clearDebounce()
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = null
			void this.syncNow().catch(() => {})
		}, this.pushDebounceMs)
		this.debounceTimer.unref?.()
	}

	reconfigureScheduler(): void {
		if (this.pollTimer !== null) {
			clearInterval(this.pollTimer)
			this.pollTimer = null
		}
		const cfg = this.settings.get().cloudSync
		const active = Boolean(cfg.enabled && cfg.refreshToken.trim() && cfg.userEmail.trim())
		if (!active) {
			this.phase = 'disabled'
			this.lastError = null
			this.emitStatus()
			return
		}
		if (this.phase === 'disabled') {
			this.phase = 'idle'
		}
		if (!this.closed && this.pollIntervalMs > 0) {
			this.pollTimer = setInterval(() => {
				void this.syncNow().catch(() => {})
			}, this.pollIntervalMs)
			this.pollTimer.unref?.()
		}
		this.emitStatus()
	}

	getStatus(): CloudSyncStatus {
		const cfg = this.settings.get().cloudSync
		const vault = this.getVault()
		const connected = Boolean(cfg.refreshToken.trim() && cfg.userEmail.trim())
		const active = cfg.enabled && connected
		const lastSyncAt = vault.getSyncMeta('last_sync_at')
		const lastCursor = Number.parseInt(vault.getSyncMeta('cursor') ?? '0', 10) || 0
		return {
			enabled: cfg.enabled,
			connected,
			endpoint: cfg.endpoint,
			userEmail: cfg.userEmail,
			deviceId: cfg.deviceId,
			deviceName: cfg.deviceName,
			audioPolicy: cfg.audioPolicy,
			phase: active ? (this.phase === 'disabled' ? 'idle' : this.phase) : 'disabled',
			lastSyncAt,
			lastCursor,
			pendingCount: active ? vault.countDirtySyncEntities() : 0,
			lastError: active ? this.lastError : null,
		}
	}

	private emitStatus(): void {
		this.broadcast({ type: 'sync_status', status: this.getStatus() })
	}

	private pruneExpiredLogins(): void {
		const cutoff = Date.now() - LOGIN_TTL_MS
		for (const [state, entry] of this.pendingLogins) {
			if (entry.createdAtMs < cutoff) {
				this.pendingLogins.delete(state)
			}
		}
	}

	startLogin(options: { callbackOrigin: string; returnTo?: string; endpoint?: string }): {
		loginUrl: string
		state: string
	} {
		this.pruneExpiredLogins()
		const cfg = this.settings.get().cloudSync
		const endpoint = (options.endpoint?.trim() || cfg.endpoint).replace(/\/+$/, '')
		const codeVerifier = base64Url(randomBytes(48))
		const codeChallenge = computePkceChallenge(codeVerifier)
		const state = base64Url(randomBytes(24))
		const returnTo = options.returnTo?.startsWith('/') ? options.returnTo : '/?sync=connected'
		this.pendingLogins.set(state, {
			codeVerifier,
			returnTo,
			endpoint,
			createdAtMs: Date.now(),
		})
		const callbackOrigin = options.callbackOrigin.replace(/\/+$/, '')
		const loginUrl = new URL(`${endpoint}/auth/login`)
		loginUrl.searchParams.set('code_challenge', codeChallenge)
		loginUrl.searchParams.set('state', state)
		loginUrl.searchParams.set('redirect_uri', `${callbackOrigin}/api/sync/auth/callback`)
		loginUrl.searchParams.set('device_name', cfg.deviceName)
		return { loginUrl: loginUrl.toString(), state }
	}

	async completeLoginCallback(options: {
		code: string
		state: string
	}): Promise<{ ok: true; userEmail: string; returnTo: string }> {
		this.pruneExpiredLogins()
		const pending = this.pendingLogins.get(options.state)
		if (!pending) {
			throw new Error('登录状态已过期或无效，请重新发起登录。')
		}
		this.pendingLogins.delete(options.state)

		const cfg = this.settings.get().cloudSync
		const res = await this.fetchImpl(`${pending.endpoint}/v1/auth/exchange`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				code: options.code,
				code_verifier: pending.codeVerifier,
				device_id: cfg.deviceId,
				device_name: cfg.deviceName,
				platform: process.platform,
			}),
		})
		if (!res.ok) {
			const detail = await res.text().catch(() => '')
			throw new Error(`云端换取设备凭据失败 (HTTP ${res.status}): ${detail.slice(0, 180)}`)
		}
		const body = (await res.json()) as {
			access_token: string
			expires_in: number
			refresh_token: string
			user: { id: string; email: string }
		}
		this.accessToken = body.access_token
		this.accessTokenExpiresAtMs = Date.now() + Math.max(60, body.expires_in - 60) * 1000
		this.lastError = null

		this.settings.update({
			cloudSync: {
				enabled: true,
				endpoint: pending.endpoint,
				userId: body.user.id,
				userEmail: body.user.email,
				refreshToken: body.refresh_token,
			},
		})

		const vault = this.getVault()
		const prevOwner = vault.getSyncMeta('owner_user_id')
		if (prevOwner && prevOwner !== body.user.id) {
			vault.setSyncMeta('cursor', '0')
		}
		vault.setSyncMeta('owner_user_id', body.user.id)
		vault.seedUntrackedEntitiesForSync()

		this.reconfigureScheduler()
		void this.syncNow().catch(() => {})

		return {
			ok: true,
			userEmail: body.user.email,
			returnTo: pending.returnTo,
		}
	}

	async probeConnection(endpointOverride?: string): Promise<{
		ok: boolean
		latencyMs: number
		message: string
	}> {
		const endpoint = (endpointOverride?.trim() || this.settings.get().cloudSync.endpoint).replace(
			/\/+$/,
			'',
		)
		const t0 = performance.now()
		try {
			const res = await this.fetchImpl(`${endpoint}/api/live`, {
				signal: AbortSignal.timeout(5000),
			})
			const latencyMs = Math.round(performance.now() - t0)
			if (!res.ok) {
				return { ok: false, latencyMs, message: `云端同步网关异常 (HTTP ${res.status})` }
			}
			const data = (await res.json().catch(() => ({}))) as { service?: string; status?: string }
			return {
				ok: data.status === 'ok',
				latencyMs,
				message:
					data.status === 'ok'
						? `Cloudflare 同步服务就绪 (${data.service ?? 'roso-sync'})`
						: '云端同步返回格式异常',
			}
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			return {
				ok: false,
				latencyMs,
				message: err instanceof Error ? err.message : '无法连接云端同步网关',
			}
		}
	}

	private async ensureAccessToken(forceRefresh = false): Promise<string> {
		if (!forceRefresh && this.accessToken && Date.now() < this.accessTokenExpiresAtMs) {
			return this.accessToken
		}
		const cfg = this.settings.get().cloudSync
		if (!cfg.refreshToken.trim()) {
			throw new Error('CLOUD_SYNC_NOT_CONNECTED')
		}
		const res = await this.fetchImpl(`${cfg.endpoint}/v1/auth/refresh`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				device_id: cfg.deviceId,
				refresh_token: cfg.refreshToken,
			}),
		})
		if (res.status === 401) {
			this.accessToken = null
			this.accessTokenExpiresAtMs = 0
			this.settings.update({
				cloudSync: {
					enabled: false,
					refreshToken: '',
				},
			})
			this.phase = 'disabled'
			this.lastError = '设备登录已失效或被吊销，请重新登录。'
			this.reconfigureScheduler()
			throw new Error('CLOUD_SYNC_REVOKED')
		}
		if (!res.ok) {
			throw new Error(`TOKEN_REFRESH_FAILED_${res.status}`)
		}
		const data = (await res.json()) as {
			access_token: string
			expires_in: number
			refresh_token: string
		}
		this.accessToken = data.access_token
		this.accessTokenExpiresAtMs = Date.now() + Math.max(60, data.expires_in - 60) * 1000
		this.settings.update({
			cloudSync: {
				refreshToken: data.refresh_token,
			},
		})
		return data.access_token
	}

	private async fetchAuthed(path: string, init: RequestInit = {}): Promise<Response> {
		const endpoint = this.settings.get().cloudSync.endpoint
		const doCall = async (token: string) => {
			const headers = new Headers(init.headers)
			headers.set('Authorization', `Bearer ${token}`)
			return this.fetchImpl(`${endpoint}${path}`, { ...init, headers })
		}
		let token = await this.ensureAccessToken(false)
		let res = await doCall(token)
		if (res.status === 401) {
			token = await this.ensureAccessToken(true)
			res = await doCall(token)
		}
		return res
	}

	async listDevices(): Promise<CloudSyncDevice[]> {
		const res = await this.fetchAuthed('/v1/devices')
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = (await res.json()) as { devices: CloudSyncDevice[] }
		return data.devices ?? []
	}

	async getOverview(): Promise<CloudSyncOverviewPayload> {
		const status = this.getStatus()
		const local = this.getVault().listLocalSyncInventory()
		if (!status.connected) {
			return { status, local, remote: null, remoteError: null }
		}
		try {
			const res = await this.fetchAuthed('/v1/sync/overview')
			if (!res.ok) {
				return { status: this.getStatus(), local, remote: null, remoteError: `HTTP ${res.status}` }
			}
			const remote = (await res.json()) as RemoteCloudSyncOverview
			return { status: this.getStatus(), local, remote, remoteError: null }
		} catch (err) {
			return {
				status: this.getStatus(),
				local,
				remote: null,
				remoteError: err instanceof Error ? err.message : '无法获取云端同步详情',
			}
		}
	}

	async revokeDevice(deviceId: string): Promise<void> {
		const res = await this.fetchAuthed(`/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {
			method: 'POST',
		})
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		if (deviceId === this.settings.get().cloudSync.deviceId) {
			await this.logout({ revokeRemote: false })
		}
	}

	async logout(options?: { revokeRemote?: boolean }): Promise<CloudSyncStatus> {
		const cfg = this.settings.get().cloudSync
		if (options?.revokeRemote !== false && cfg.refreshToken.trim()) {
			try {
				await this.fetchAuthed(`/v1/devices/${encodeURIComponent(cfg.deviceId)}/revoke`, {
					method: 'POST',
				})
			} catch {
				// Best-effort remote revoke; always clear local credentials
			}
		}
		this.clearDebounce()
		this.accessToken = null
		this.accessTokenExpiresAtMs = 0
		this.lastError = null
		this.phase = 'disabled'
		this.settings.update({
			cloudSync: {
				enabled: false,
				userId: '',
				userEmail: '',
				refreshToken: '',
			},
		})
		this.reconfigureScheduler()
		return this.getStatus()
	}

	async syncNow(): Promise<CloudSyncStatus> {
		const cfg = this.settings.get().cloudSync
		if (!cfg.enabled || !cfg.refreshToken.trim() || !cfg.userEmail.trim()) {
			this.phase = 'disabled'
			return this.getStatus()
		}
		if (this.syncInFlight) return this.syncInFlight

		const run = (async (): Promise<CloudSyncStatus> => {
			this.phase = 'syncing'
			this.lastError = null
			this.emitStatus()
			try {
				await this.pullChanges()
				const hadConflicts = await this.pushDirty()
				if (hadConflicts) {
					await this.pullChanges()
					await this.pushDirty()
				}
				this.getVault().setSyncMeta('last_sync_at', new Date().toISOString())
				this.phase = 'idle'
				this.lastError = null
			} catch (err) {
				const msg = err instanceof Error ? err.message : '同步失败'
				if (msg === 'CLOUD_SYNC_REVOKED' || msg === 'CLOUD_SYNC_NOT_CONNECTED') {
					this.phase = 'disabled'
				} else {
					this.phase = msg.includes('fetch') || msg.includes('ECONN') ? 'offline' : 'error'
					this.lastError = msg
				}
			} finally {
				this.syncInFlight = null
				this.emitStatus()
			}
			return this.getStatus()
		})()

		this.syncInFlight = run
		return run
	}

	private async downloadBundle(meetingId: string, sha256: string): Promise<SyncedMeetingBundle> {
		const res = await this.fetchAuthed(`/v1/bundles/${encodeURIComponent(meetingId)}/${sha256}`)
		if (!res.ok) {
			throw new Error(`BUNDLE_DOWNLOAD_FAILED_${res.status}`)
		}
		const buf = Buffer.from(await res.arrayBuffer())
		const raw = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf
		return normalizeIncomingBundleToV3(JSON.parse(raw.toString('utf8')))
	}

	private async uploadBundle(meetingId: string, bundle: SyncedMeetingBundle): Promise<string> {
		const validated = normalizeIncomingBundleToV3(bundle)
		const jsonStr = JSON.stringify(validated)
		const sha256 = sha256HexBuf(jsonStr)
		const headRes = await this.fetchAuthed(
			`/v1/bundles/${encodeURIComponent(meetingId)}/${sha256}`,
			{ method: 'HEAD' },
		)
		if (headRes.ok) return sha256

		const gz = gzipSync(Buffer.from(jsonStr, 'utf8'))
		const putRes = await this.fetchAuthed(
			`/v1/bundles/${encodeURIComponent(meetingId)}/${sha256}`,
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/gzip' },
				body: gz,
			},
		)
		if (!putRes.ok) {
			throw new Error(`BUNDLE_UPLOAD_FAILED_${putRes.status}`)
		}
		return sha256
	}

	private async uploadBlobFile(options: {
		filePath: string
		kind: 'audio' | 'artifact'
		mimeType: string
		meetingId: string
		sourceDeviceId?: string
		sourceDeviceName?: string
	}): Promise<{ sha256: string; sizeBytes: number }> {
		const bytes = readFileSync(options.filePath)
		const sha256 = sha256HexBuf(bytes)
		const sizeBytes = bytes.byteLength

		const headRes = await this.fetchAuthed(`/v1/blobs/${sha256}`, { method: 'HEAD' })
		if (headRes.ok) {
			return { sha256, sizeBytes }
		}

		if (sizeBytes <= this.multipartThresholdBytes) {
			const qs = new URLSearchParams({
				kind: options.kind,
				meetingId: options.meetingId,
			})
			if (options.sourceDeviceId) qs.set('sourceDeviceId', options.sourceDeviceId)
			if (options.sourceDeviceName) qs.set('sourceDeviceName', options.sourceDeviceName)
			const putRes = await this.fetchAuthed(`/v1/blobs/${sha256}?${qs.toString()}`, {
				method: 'PUT',
				headers: { 'Content-Type': options.mimeType },
				body: bytes,
			})
			if (!putRes.ok) throw new Error(`BLOB_UPLOAD_FAILED_${putRes.status}`)
			return { sha256, sizeBytes }
		}

		const initRes = await this.fetchAuthed(`/v1/blobs/${sha256}/multipart`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: options.kind,
				mimeType: options.mimeType,
				meetingId: options.meetingId,
				...(options.sourceDeviceId ? { sourceDeviceId: options.sourceDeviceId } : {}),
				...(options.sourceDeviceName ? { sourceDeviceName: options.sourceDeviceName } : {}),
			}),
		})
		if (!initRes.ok) throw new Error(`BLOB_MP_INIT_FAILED_${initRes.status}`)
		const initData = (await initRes.json()) as { exists?: boolean; uploadId?: string }
		if (initData.exists || !initData.uploadId) {
			return { sha256, sizeBytes }
		}

		const parts: Array<{ partNumber: number; etag: string }> = []
		let partNumber = 1
		for (let offset = 0; offset < sizeBytes; offset += this.multipartChunkBytes) {
			const chunk = bytes.subarray(offset, Math.min(sizeBytes, offset + this.multipartChunkBytes))
			const partRes = await this.fetchAuthed(
				`/v1/blobs/${sha256}/multipart/${encodeURIComponent(initData.uploadId)}/parts/${partNumber}`,
				{ method: 'PUT', body: chunk },
			)
			if (!partRes.ok) throw new Error(`BLOB_MP_PART_FAILED_${partRes.status}`)
			const partData = (await partRes.json()) as { partNumber: number; etag: string }
			parts.push(partData)
			partNumber += 1
		}

		const compRes = await this.fetchAuthed(
			`/v1/blobs/${sha256}/multipart/${encodeURIComponent(initData.uploadId)}/complete`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					parts,
					kind: options.kind,
					mimeType: options.mimeType,
					meetingId: options.meetingId,
					...(options.sourceDeviceId ? { sourceDeviceId: options.sourceDeviceId } : {}),
					...(options.sourceDeviceName ? { sourceDeviceName: options.sourceDeviceName } : {}),
				}),
			},
		)
		if (!compRes.ok) throw new Error(`BLOB_MP_COMPLETE_FAILED_${compRes.status}`)
		return { sha256, sizeBytes }
	}

	private async prepareAndUploadMeetingBlobs(meetingId: string): Promise<void> {
		const vault = this.getVault()
		const detail = vault.getMeeting(meetingId)
		if (detail?.status !== 'completed') return

		const cfg = this.settings.get().cloudSync
		const sourceDeviceId = detail.sourceDeviceId || cfg.deviceId
		const sourceDeviceName = detail.sourceDeviceName || cfg.deviceName
		if (!detail.sourceDeviceId || !detail.sourceDeviceName) {
			vault.ensureMeetingSourceDevice(meetingId, sourceDeviceId, sourceDeviceName)
		}

		const audioPolicy = cfg.audioPolicy
		if (audioPolicy !== 'off' && vault.isCloudAudioAllowedForMeeting(meetingId)) {
			for (const track of ['mic', 'remote'] as const) {
				const existingBlob = vault.getSyncBlob(meetingId, 'audio', track)
				const wavPath = vault.audioPath(detail.dirName, track)
				const m4aPath = vault.compressedAudioPath(detail.dirName, track)
				const wavSamples = existsSync(wavPath)
					? Math.max(0, Math.floor((statSync(wavPath).size - 44) / 2))
					: undefined
				if (
					!vault.isCloudAudioAllowedForMeeting(meetingId, {
						track,
						...(wavSamples !== undefined ? { wavSamples } : { requireTrackAuthorization: true }),
					})
				) {
					continue
				}

				let uploadPath: string | null = null
				let mimeType = 'audio/wav'
				let codec = 'wav'

				if (audioPolicy === 'compressed') {
					if (existsSync(wavPath)) {
						if (!existsSync(m4aPath) || statSync(m4aPath).mtimeMs < statSync(wavPath).mtimeMs) {
							const converted = await this.transcodeAudio(wavPath, m4aPath)
							if (converted && existsSync(m4aPath)) {
								uploadPath = m4aPath
								mimeType = 'audio/mp4'
								codec = 'aac-m4a'
							} else {
								uploadPath = wavPath
								mimeType = 'audio/wav'
								codec = 'wav'
							}
						} else {
							uploadPath = m4aPath
							mimeType = 'audio/mp4'
							codec = 'aac-m4a'
						}
					} else if (existsSync(m4aPath)) {
						uploadPath = m4aPath
						mimeType = 'audio/mp4'
						codec = 'aac-m4a'
					}
				} else if (existsSync(wavPath)) {
					uploadPath = wavPath
					mimeType = 'audio/wav'
					codec = 'wav'
				}

				if (!uploadPath) continue
				const localSize = statSync(uploadPath).size
				if (
					existingBlob?.uploaded &&
					existingBlob.codec === codec &&
					existingBlob.sizeBytes === localSize
				) {
					continue
				}
				const uploaded = await this.uploadBlobFile({
					filePath: uploadPath,
					kind: 'audio',
					mimeType,
					meetingId,
					sourceDeviceId,
					sourceDeviceName,
				})
				vault.upsertSyncBlob({
					meetingId,
					kind: 'audio',
					slot: track,
					sha256: uploaded.sha256,
					mimeType,
					sizeBytes: uploaded.sizeBytes,
					codec,
					uploaded: true,
					localRelPath: `meetings/${detail.dirName}/audio/${track}.${codec === 'aac-m4a' ? 'm4a' : 'wav'}`,
				})
			}
		}

		// Sync single-meeting plugin artifacts (exclude local-only runs such as whiteboard)
		for (const run of detail.pluginRuns) {
			if (run.scope !== 'meeting' || run.status !== 'succeeded' || run.localOnly) continue
			for (const result of run.results) {
				if (result.kind !== 'file' || !result.artifactRelPath) continue
				const fullPath = join(vault.rootDir, result.artifactRelPath)
				if (!existsSync(fullPath)) continue
				const existing = vault.getSyncBlob(meetingId, 'artifact', result.artifactRelPath)
				const localSize = statSync(fullPath).size
				if (existing?.uploaded && existing.sizeBytes === localSize) continue
				const uploaded = await this.uploadBlobFile({
					filePath: fullPath,
					kind: 'artifact',
					mimeType: result.mimeType || 'application/octet-stream',
					meetingId,
					sourceDeviceId,
					sourceDeviceName,
				})
				vault.upsertSyncBlob({
					meetingId,
					kind: 'artifact',
					slot: result.artifactRelPath,
					sha256: uploaded.sha256,
					mimeType: result.mimeType || 'application/octet-stream',
					sizeBytes: uploaded.sizeBytes,
					codec: 'file',
					uploaded: true,
					localRelPath: result.artifactRelPath,
				})
			}
		}
	}

	async ensureAudioAvailable(
		meetingId: string,
		track: 'mic' | 'remote',
	): Promise<{ filePath: string; mimeType: string } | null> {
		const vault = this.getVault()
		const detail = vault.getMeeting(meetingId)
		if (!detail) return null
		const local = vault.resolveLocalAudioFile(detail.dirName, track)
		if (local) return { filePath: local.filePath, mimeType: local.mimeType }

		const blob = vault.getSyncBlob(meetingId, 'audio', track)
		if (!blob) return null
		const cfg = this.settings.get().cloudSync
		if (!cfg.refreshToken.trim()) return null

		const key = `${meetingId}:${track}:${blob.sha256}`
		let inflight = this.audioDownloads.get(key)
		if (!inflight) {
			inflight = (async () => {
				const res = await this.fetchAuthed(`/v1/blobs/${blob.sha256}`)
				if (!res.ok) return null
				const bytes = Buffer.from(await res.arrayBuffer())
				const targetPath =
					blob.codec === 'wav' || blob.mimeType === 'audio/wav'
						? vault.audioPath(detail.dirName, track)
						: vault.compressedAudioPath(detail.dirName, track)
				mkdirSync(dirname(targetPath), { recursive: true })
				const tmpPath = `${targetPath}.dl-${process.pid}-${Date.now()}`
				writeFileSync(tmpPath, bytes)
				renameSync(tmpPath, targetPath)
				return targetPath
			})().finally(() => {
				this.audioDownloads.delete(key)
			})
			this.audioDownloads.set(key, inflight)
		}

		const downloadedPath = await inflight
		if (!downloadedPath) return null
		return {
			filePath: downloadedPath,
			mimeType: blob.mimeType || (downloadedPath.endsWith('.wav') ? 'audio/wav' : 'audio/mp4'),
		}
	}

	private extractBundleDocs(bundle: SyncedMeetingBundle): MeetingDocRecord[] {
		if (!Array.isArray(bundle.docs)) {
			throw new OpenPlatformValidationError('INVALID_BUNDLE_DOCS', 'docs must be an array')
		}
		return bundle.docs
	}

	private mergeMeetingConflict(
		local: SyncedMeetingBundle,
		remote: SyncedMeetingBundle,
		baseHashes?: MeetingResourceHashes,
		meetingDirPath?: string,
	): SyncedMeetingBundle {
		const localHashes = computeBundleResourceHashes(local)
		const remoteHashes = computeBundleResourceHashes(remote)
		const preferRemote =
			remote.meeting.updatedAt !== local.meeting.updatedAt
				? remote.meeting.updatedAt > local.meeting.updatedAt
				: remote.workspace.revision >= local.workspace.revision

		const mergedTags = [...new Set([...remote.meeting.tagIds, ...local.meeting.tagIds])]
		const mergedBlobsMap = new Map(remote.blobs.map((b) => [`${b.kind}:${b.slot}`, b]))
		for (const b of local.blobs) {
			mergedBlobsMap.set(`${b.kind}:${b.slot}`, b)
		}

		const conflictLosingSnapshots: Record<string, unknown> = {}

		// 1. 3-way metadata key merge using per-key base hashes
		const localMeta = local.meeting.metadata ?? {}
		const remoteMeta = remote.meeting.metadata ?? {}
		const allMetaKeys = new Set([
			...Object.keys(baseHashes?.metaKeyHashes ?? {}),
			...Object.keys(localMeta),
			...Object.keys(remoteMeta),
		])
		const mergedMetaRecord: Record<string, unknown> = {}
		for (const key of allMetaKeys) {
			const baseHash = baseHashes?.metaKeyHashes[key]
			const lHash = localHashes.metaKeyHashes[key]
			const rHash = remoteHashes.metaKeyHashes[key]
			if (baseHashes) {
				const lChanged = lHash !== baseHash
				const rChanged = rHash !== baseHash
				if (!lChanged && rChanged) {
					if (rHash !== undefined) mergedMetaRecord[key] = remoteMeta[key]
				} else if (lChanged && !rChanged) {
					if (lHash !== undefined) mergedMetaRecord[key] = localMeta[key]
				} else if (lHash === rHash) {
					if (lHash !== undefined) mergedMetaRecord[key] = localMeta[key]
				} else {
					const winnerVal = preferRemote ? remoteMeta[key] : localMeta[key]
					if (winnerVal !== undefined) mergedMetaRecord[key] = winnerVal
				}
			} else {
				const val = preferRemote
					? remoteMeta[key] !== undefined
						? remoteMeta[key]
						: localMeta[key]
					: localMeta[key] !== undefined
						? localMeta[key]
						: remoteMeta[key]
				if (val !== undefined) mergedMetaRecord[key] = val
			}
		}
		if (
			Object.keys(mergedMetaRecord).length > 0 &&
			Buffer.byteLength(JSON.stringify(mergedMetaRecord), 'utf8') > MAX_METADATA_BYTES
		) {
			throw new OpenPlatformPayloadTooLargeError(
				'METADATA_TOO_LARGE',
				`Merged metadata for meeting '${local.meeting.id}' exceeds ${MAX_METADATA_BYTES} bytes`,
			)
		}

		// 2. 3-way scalar meta merge
		let scalarWinner: SyncedMeetingBundle
		if (baseHashes) {
			const lScalarChanged = localHashes.metaScalarHash !== baseHashes.metaScalarHash
			const rScalarChanged = remoteHashes.metaScalarHash !== baseHashes.metaScalarHash
			if (!lScalarChanged && rScalarChanged) {
				scalarWinner = remote
			} else if (lScalarChanged && !rScalarChanged) {
				scalarWinner = local
			} else {
				scalarWinner = preferRemote ? remote : local
			}
		} else {
			scalarWinner = preferRemote ? remote : local
		}

		// 3. 3-way coherent NLE transcript merge (blocks + lanes + turns move as ONE atomic resource)
		// Never embed internal timelineLanes/diagnostics into user-visible conflict docs;
		// archive the complete raw losing bundle privately in sync_meta when both sides diverged.
		const summarizeLosingTurnsForConflictNote = (turns: readonly TranscriptTurn[]) =>
			turns.map((t) => ({
				id: t.id,
				at: t.at,
				track: t.track,
				speaker: t.speaker,
				text: t.text,
				startMs: t.startMs,
				endMs: t.endMs,
			}))
		let transcriptWinner: SyncedMeetingBundle
		let privateLosingTranscriptBundle: {
			turns: TranscriptTurn[]
			timelineBlocks?: SyncedMeetingBundle['timelineBlocks']
			timelineLanes?: SyncedMeetingBundle['timelineLanes']
		} | null = null
		if (localHashes.transcriptHash === remoteHashes.transcriptHash) {
			transcriptWinner = local
		} else if (baseHashes) {
			const lTurnsChanged = localHashes.transcriptHash !== baseHashes.transcriptHash
			const rTurnsChanged = remoteHashes.transcriptHash !== baseHashes.transcriptHash
			if (!lTurnsChanged && rTurnsChanged) {
				transcriptWinner = remote
			} else if (lTurnsChanged && !rTurnsChanged) {
				transcriptWinner = local
			} else {
				transcriptWinner = preferRemote ? remote : local
				const loser = preferRemote ? local : remote
				conflictLosingSnapshots.transcript = summarizeLosingTurnsForConflictNote(loser.turns)
				privateLosingTranscriptBundle = {
					turns: loser.turns,
					timelineBlocks: loser.timelineBlocks,
					timelineLanes: loser.timelineLanes,
				}
			}
		} else {
			transcriptWinner = preferRemote ? remote : local
			const loser = preferRemote ? local : remote
			conflictLosingSnapshots.transcript = summarizeLosingTurnsForConflictNote(loser.turns)
			privateLosingTranscriptBundle = {
				turns: loser.turns,
				timelineBlocks: loser.timelineBlocks,
				timelineLanes: loser.timelineLanes,
			}
		}

		// Merge annotations without silently retargeting transcript citations to deleted or repurposed IDs
		const winningTurnById = new Map(transcriptWinner.turns.map((t) => [t.id, t]))
		const secondaryBundle = transcriptWinner === remote ? local : remote
		const secondaryTurnById = new Map(secondaryBundle.turns.map((t) => [t.id, t]))
		const mergedAnnsMap = new Map<string, UserAnnotation>()
		const droppedLosingAnnotations: UserAnnotation[] = []
		const addAnnotationIfCoherent = (ann: UserAnnotation, fromNonWinningTranscript: boolean) => {
			if (mergedAnnsMap.has(ann.id)) return
			if (fromNonWinningTranscript && ann.scope === 'transcript') {
				const target = winningTurnById.get(ann.targetId)
				const sourceTurn = secondaryTurnById.get(ann.targetId)
				if (!target || !sourceTurn) {
					droppedLosingAnnotations.push(ann)
					return
				}
				const sameAnchor =
					target.track === sourceTurn.track &&
					target.startMs === sourceTurn.startMs &&
					target.endMs === sourceTurn.endMs
				if (!sameAnchor) {
					droppedLosingAnnotations.push(ann)
					return
				}
				const trimmedQuote = ann.quote.trim()
				if (trimmedQuote) {
					if (!target.text.includes(trimmedQuote)) {
						droppedLosingAnnotations.push(ann)
						return
					}
				} else if (target.text !== sourceTurn.text) {
					droppedLosingAnnotations.push(ann)
					return
				}
			}
			mergedAnnsMap.set(ann.id, ann)
		}
		for (const ann of transcriptWinner.annotations) {
			addAnnotationIfCoherent(ann, false)
		}
		const transcriptChangedAcrossSides = localHashes.transcriptHash !== remoteHashes.transcriptHash
		for (const ann of secondaryBundle.annotations) {
			addAnnotationIfCoherent(ann, transcriptChangedAcrossSides)
		}
		if (droppedLosingAnnotations.length > 0) {
			conflictLosingSnapshots.detachedAnnotations = droppedLosingAnnotations
		}

		// 4. 3-way notes & workspace merge
		let notesWinner: SyncedMeetingBundle
		if (localHashes.notesHash === remoteHashes.notesHash) {
			notesWinner = preferRemote ? remote : local
		} else if (baseHashes) {
			const lNotesChanged = localHashes.notesHash !== baseHashes.notesHash
			const rNotesChanged = remoteHashes.notesHash !== baseHashes.notesHash
			if (!lNotesChanged && rNotesChanged) {
				notesWinner = remote
			} else if (lNotesChanged && !rNotesChanged) {
				notesWinner = local
			} else {
				notesWinner = preferRemote ? remote : local
				conflictLosingSnapshots.notes = preferRemote ? local.notes : remote.notes
			}
		} else {
			notesWinner = preferRemote ? remote : local
			conflictLosingSnapshots.notes = preferRemote ? local.notes : remote.notes
		}

		// 5. 3-way docs & docTombstones merge per slug
		const localDocs = this.extractBundleDocs(local)
		const remoteDocs = this.extractBundleDocs(remote)
		const localDocMap = new Map(localDocs.map((d) => [d.slug, d]))
		const remoteDocMap = new Map(remoteDocs.map((d) => [d.slug, d]))
		const localTombMap = new Map((local.docTombstones ?? []).map((t) => [t.slug, t]))
		const remoteTombMap = new Map((remote.docTombstones ?? []).map((t) => [t.slug, t]))
		const allDocSlugs = new Set([
			...localDocMap.keys(),
			...remoteDocMap.keys(),
			...localTombMap.keys(),
			...remoteTombMap.keys(),
			...Object.keys(baseHashes?.docHashes ?? {}),
		])

		const mergedDocs: MeetingDocRecord[] = []
		const mergedTombstones: MeetingDocTombstone[] = []
		const losingDocs: MeetingDocRecord[] = []

		for (const slug of allDocSlugs) {
			const lDoc = localDocMap.get(slug)
			const rDoc = remoteDocMap.get(slug)
			const lTomb = localTombMap.get(slug)
			const rTomb = remoteTombMap.get(slug)
			const bHash = baseHashes?.docHashes[slug]
			const lHash = localHashes.docHashes[slug]
			const rHash = remoteHashes.docHashes[slug]

			if (lDoc && rDoc) {
				if (lHash === rHash) {
					mergedDocs.push(lDoc.revision >= rDoc.revision ? lDoc : rDoc)
				} else if (baseHashes && lHash === bHash) {
					mergedDocs.push(rDoc)
				} else if (baseHashes && rHash === bHash) {
					mergedDocs.push(lDoc)
				} else {
					const remoteWinsDoc =
						rDoc.updatedAt !== lDoc.updatedAt ? rDoc.updatedAt > lDoc.updatedAt : preferRemote
					mergedDocs.push(remoteWinsDoc ? rDoc : lDoc)
					losingDocs.push(remoteWinsDoc ? lDoc : rDoc)
				}
			} else if (lDoc && !rDoc) {
				if (baseHashes && bHash !== undefined) {
					// Remote deleted slug
					if (lHash === bHash) {
						mergedTombstones.push(
							rTomb ?? {
								slug,
								lastRevision: lDoc.revision,
								deletedAt: remote.meeting.updatedAt,
							},
						)
					} else {
						// Local modified while remote deleted: keep local doc to avoid silent edit loss
						mergedDocs.push(lDoc)
					}
				} else if (rTomb && rTomb.deletedAt > lDoc.updatedAt) {
					mergedTombstones.push(rTomb)
				} else {
					mergedDocs.push(lDoc)
				}
			} else if (!lDoc && rDoc) {
				if (baseHashes && bHash !== undefined) {
					// Local deleted slug
					if (rHash === bHash) {
						mergedTombstones.push(
							lTomb ?? {
								slug,
								lastRevision: rDoc.revision,
								deletedAt: local.meeting.updatedAt,
							},
						)
					} else {
						// Remote modified while local deleted: keep remote doc
						mergedDocs.push(rDoc)
					}
				} else if (lTomb && lTomb.deletedAt > rDoc.updatedAt) {
					mergedTombstones.push(lTomb)
				} else {
					mergedDocs.push(rDoc)
				}
			} else if (lTomb || rTomb) {
				const maxRev = Math.max(lTomb?.lastRevision ?? 0, rTomb?.lastRevision ?? 0)
				const latestDel =
					(lTomb?.deletedAt ?? '') >= (rTomb?.deletedAt ?? '')
						? (lTomb?.deletedAt ?? new Date().toISOString())
						: (rTomb?.deletedAt ?? new Date().toISOString())
				mergedTombstones.push({ slug, lastRevision: Math.max(1, maxRev), deletedAt: latestDel })
			}
		}

		if (losingDocs.length > 0) {
			conflictLosingSnapshots.docs = losingDocs
		}

		// Preserve losing edits losslessly without exceeding meeting_docs quotas
		if (privateLosingTranscriptBundle) {
			const archiveStamp = `${new Date().toISOString()}-${randomUUID().slice(0, 8)}`
			this.getVault().setSyncMeta(
				`conflict_nle_archive:${local.meeting.id}:${archiveStamp}`,
				JSON.stringify({
					capturedAt: new Date().toISOString(),
					winnerSide: preferRemote ? 'remote' : 'local',
					losing: privateLosingTranscriptBundle,
				}),
			)
		}
		if (Object.keys(conflictLosingSnapshots).length > 0) {
			const nowIso = new Date().toISOString()
			const conflictSlug = `sync-conflict-${Date.now().toString(36)}`
			const rawJson = JSON.stringify(
				{
					capturedAt: nowIso,
					meetingId: local.meeting.id,
					winnerSide: preferRemote ? 'remote' : 'local',
					losing: conflictLosingSnapshots,
				},
				null,
				2,
			)
			const inlineContent = `# Sync Conflict Backup (${nowIso})\n\n\`\`\`json\n${rawJson}\n\`\`\`\n`
			const inlineBytes = Buffer.byteLength(inlineContent, 'utf8')
			const currentDocsBytes = mergedDocs.reduce((sum, d) => sum + d.byteLength, 0)

			if (
				inlineBytes <= MAX_MEETING_DOC_BYTES &&
				currentDocsBytes + inlineBytes <= MAX_MEETING_DOCS_TOTAL_BYTES
			) {
				mergedDocs.push({
					meetingId: local.meeting.id,
					slug: conflictSlug,
					kind: 'note',
					title: `Sync Conflict Backup (${nowIso.slice(0, 19)}Z)`,
					content: inlineContent,
					source: 'sync-conflict',
					revision: 1,
					sortOrder: mergedDocs.length + 1,
					byteLength: inlineBytes,
					createdAt: nowIso,
					updatedAt: nowIso,
				})
			} else {
				const overflowFileName = `${conflictSlug}.full.json`
				if (meetingDirPath) {
					const docsDir = join(meetingDirPath, 'docs')
					mkdirSync(docsDir, { recursive: true })
					writeFileSync(join(docsDir, overflowFileName), `${rawJson}\n`, 'utf8')
				}
				const pointerContent = [
					`# Sync Conflict Backup (${nowIso})`,
					'',
					`Losing snapshot exceeded inline quota (${inlineBytes} UTF-8 bytes) and was written losslessly to \`docs/${overflowFileName}\`.`,
					`Conflicting sections: ${Object.keys(conflictLosingSnapshots).join(', ')}.`,
				].join('\n')
				const pointerBytes = Buffer.byteLength(pointerContent, 'utf8')
				if (currentDocsBytes + pointerBytes <= MAX_MEETING_DOCS_TOTAL_BYTES) {
					mergedDocs.push({
						meetingId: local.meeting.id,
						slug: conflictSlug,
						kind: 'note',
						title: `Sync Conflict Pointer (${nowIso.slice(0, 19)}Z)`,
						content: pointerContent,
						source: 'sync-conflict',
						revision: 1,
						sortOrder: mergedDocs.length + 1,
						byteLength: pointerBytes,
						createdAt: nowIso,
						updatedAt: nowIso,
					})
				}
			}
		}

		const { metadata: _dropMeta, ...scalarMeetingWithoutMeta } = scalarWinner.meeting
		const mergedWorkspace = {
			...notesWinner.workspace,
			executiveSummary: {
				overview: notesWinner.notes.overview || notesWinner.workspace.executiveSummary.overview,
				decisions: notesWinner.notes.decisions,
				actions: notesWinner.notes.actions,
			},
		}

		return {
			schemaVersion: 3,
			meeting: {
				...scalarMeetingWithoutMeta,
				...(Object.keys(mergedMetaRecord).length > 0 ? { metadata: mergedMetaRecord } : {}),
				overview: notesWinner.notes.overview,
				decisions: notesWinner.notes.decisions,
				sourceDeviceId: remote.meeting.sourceDeviceId || local.meeting.sourceDeviceId,
				sourceDeviceName: remote.meeting.sourceDeviceName || local.meeting.sourceDeviceName,
				tagIds: mergedTags,
				updatedAt: new Date().toISOString(),
			},
			turns: transcriptWinner.turns,
			timelineBlocks: transcriptWinner.timelineBlocks,
			timelineLanes: transcriptWinner.timelineLanes,
			workspace: mergedWorkspace,
			annotations: [...mergedAnnsMap.values()],
			notes: notesWinner.notes,
			pluginRuns: (() => {
				const mergedRuns = new Map<string, (typeof remote.pluginRuns)[number]>()
				for (const r of remote.pluginRuns) {
					if (!r.localOnly) mergedRuns.set(r.runId, r)
				}
				for (const r of local.pluginRuns) {
					if (!r.localOnly && !mergedRuns.has(r.runId)) mergedRuns.set(r.runId, r)
				}
				return [...mergedRuns.values()]
			})(),
			rosoProgress: notesWinner.rosoProgress,
			revisions: {
				meta: Math.max(local.revisions?.meta ?? 1, remote.revisions?.meta ?? 1),
				transcript: Math.max(local.revisions?.transcript ?? 0, remote.revisions?.transcript ?? 0),
				notes: Math.max(local.revisions?.notes ?? 0, remote.revisions?.notes ?? 0),
			},
			docs: mergedDocs,
			docTombstones: mergedTombstones,
			blobs: [...mergedBlobsMap.values()],
		}
	}

	private mergeVaultAiThreadConflict(
		local: SyncedVaultAiThreadBundle,
		remote: SyncedVaultAiThreadBundle,
	): SyncedVaultAiThreadBundle {
		const preferRemote = remote.thread.updatedAt >= local.thread.updatedAt
		const base = preferRemote ? remote.thread : local.thread
		const msgById = new Map(remote.messages.map((m) => [m.id, m]))
		for (const msg of local.messages) {
			if (!msgById.has(msg.id)) {
				msgById.set(msg.id, msg)
			}
		}
		const mergedMessages = [...msgById.values()]
			.sort((a, b) =>
				a.createdAt !== b.createdAt ? a.createdAt.localeCompare(b.createdAt) : a.seq - b.seq,
			)
			.map((m, idx) => ({ ...m, seq: idx + 1 }))
		return {
			schemaVersion: 1,
			thread: {
				...base,
				pinned: remote.thread.pinned || local.thread.pinned,
				updatedAt: new Date().toISOString(),
			},
			messages: mergedMessages,
		}
	}

	private async pullChanges(): Promise<number> {
		const vault = this.getVault()
		let cursor = Number.parseInt(vault.getSyncMeta('cursor') ?? '0', 10) || 0
		let appliedCount = 0
		let tagsChanged = false
		let seriesChanged = false
		let glossaryChanged = false
		let vaultAiThreadsChanged = false

		while (true) {
			const res = await this.fetchAuthed(`/v1/sync/changes?cursor=${cursor}&limit=200`)
			if (!res.ok) throw new Error(`SYNC_PULL_FAILED_${res.status}`)
			const page = (await res.json()) as {
				nextCursor: number
				hasMore: boolean
				events: RemoteSyncEvent[]
			}

			let blockedByActiveCapture = false
			let lastCommittedSeq = cursor

			for (const ev of page.events) {
				const localSync = vault.getSyncEntity(ev.entityType, ev.entityId)
				if (localSync && ev.version <= localSync.cloudVersion) {
					lastCommittedSeq = Math.max(lastCommittedSeq, Number(ev.seq ?? lastCommittedSeq))
					continue
				}
				if (ev.entityType === 'tag') {
					if (ev.op === 'delete') {
						vault.applyRemoteDeleteTag(
							ev.entityId,
							ev.version,
							String(ev.payload.deletedAt ?? ev.createdAt),
						)
					} else {
						vault.applyRemoteTag(
							{
								id: ev.entityId,
								name: String(ev.payload.name ?? ''),
								color: String(ev.payload.color ?? 'blue') as TagColor,
								sortOrder: Number(ev.payload.sortOrder ?? 1),
								createdAt: String(ev.payload.createdAt ?? ev.createdAt),
							} as WorkspaceTag,
							ev.version,
						)
					}
					tagsChanged = true
					appliedCount += 1
				} else if (ev.entityType === 'series') {
					if (ev.op === 'delete') {
						vault.applyRemoteDeleteSeries(
							ev.entityId,
							ev.version,
							String(ev.payload.deletedAt ?? ev.createdAt),
						)
					} else {
						vault.applyRemoteSeries(
							{
								id: ev.entityId,
								name: String(ev.payload.name ?? ''),
								...(typeof ev.payload.color === 'string'
									? { color: ev.payload.color as TagColor }
									: {}),
								...(typeof ev.payload.description === 'string'
									? { description: ev.payload.description }
									: {}),
								createdAt: String(ev.payload.createdAt ?? ev.createdAt),
								...(typeof ev.payload.updatedAt === 'string'
									? { updatedAt: ev.payload.updatedAt }
									: {}),
							},
							ev.version,
						)
					}
					seriesChanged = true
					appliedCount += 1
				} else if (ev.entityType === 'glossary') {
					const terms = Array.isArray(ev.payload.terms)
						? ev.payload.terms.map(String)
						: vault.getGlossary()
					vault.applyRemoteGlossary(terms, ev.version)
					glossaryChanged = true
					appliedCount += 1
				} else if (ev.entityType === 'meeting') {
					if (ev.op === 'delete') {
						const removed = await this.withMeetingMutationBoundary(ev.entityId, () => {
							const latestSync = vault.getSyncEntity('meeting', ev.entityId)
							const localSummary = vault.getMeetingSummary(ev.entityId)
							const active =
								this.isRecordingActive(ev.entityId) ||
								localSummary?.status === 'live' ||
								localSummary?.status === 'paused'
							if (active || (latestSync?.dirty && !latestSync.deletedAt)) {
								vault.preserveActiveRecordingOnRemoteDelete(ev.entityId, ev.version)
								return false
							}
							return vault.applyRemoteDeleteMeeting(
								ev.entityId,
								ev.version,
								String(ev.payload.deletedAt ?? ev.createdAt),
							)
						})
						if (removed) {
							this.broadcast({ type: 'meeting_deleted', meetingId: ev.entityId })
						}
						appliedCount += 1
					} else {
						const sha = String(ev.payload.contentSha256 ?? '')
						const remoteBundle = await this.downloadBundle(ev.entityId, sha)
						const outcome = await this.withMeetingMutationBoundary(ev.entityId, () => {
							if (this.isRecordingActive(ev.entityId)) {
								return { status: 'deferred' as const }
							}
							const latestSync = vault.getSyncEntity('meeting', ev.entityId)
							if (latestSync && ev.version <= latestSync.cloudVersion) {
								return { status: 'skipped' as const }
							}
							if (latestSync?.dirty && latestSync.deletedAt) {
								return { status: 'skipped' as const }
							}
							let hydrated: ReturnType<typeof vault.applyRemoteMeetingBundle>
							if (latestSync?.dirty && !latestSync.deletedAt) {
								const localBundle = vault.exportMeetingBundle(ev.entityId)
								if (localBundle) {
									const merged = this.mergeMeetingConflict(
										localBundle,
										remoteBundle,
										latestSync.baseHashes,
										vault.meetingDir(localBundle.meeting.dirName),
									)
									const remoteHashes = computeBundleResourceHashes(remoteBundle)
									hydrated = vault.applyRemoteMeetingBundle(merged, ev.version, sha, {
										isConflictMerge: true,
										baseHashes: remoteHashes,
									})
									vault.markEntitySyncDirty('meeting', ev.entityId)
								} else {
									hydrated = vault.applyRemoteMeetingBundle(remoteBundle, ev.version, sha, {
										isConflictMerge: false,
									})
								}
							} else {
								hydrated = vault.applyRemoteMeetingBundle(remoteBundle, ev.version, sha, {
									isConflictMerge: false,
								})
							}
							return { status: 'applied' as const, hydrated }
						})

						if (outcome.status === 'deferred') {
							blockedByActiveCapture = true
							break
						}
						if (outcome.status === 'skipped') {
							lastCommittedSeq = Math.max(lastCommittedSeq, Number(ev.seq ?? lastCommittedSeq))
							continue
						}
						const hydrated = outcome.hydrated
						const {
							turns: _t,
							workspace: _w,
							annotations: _a,
							notes: _n,
							docs: _d,
							pluginRuns: _p,
							hasAudio: _h,
							rosoProgress: _rp,
							...summary
						} = hydrated
						this.broadcast({ type: 'meeting_status', meeting: summary })
						this.broadcast({
							type: 'transcript_updated',
							meetingId: hydrated.id,
							turns: hydrated.turns,
						})
						this.broadcast({
							type: 'workspace_updated',
							meetingId: hydrated.id,
							workspace: hydrated.workspace,
						})
						this.broadcast({
							type: 'notes_updated',
							meetingId: hydrated.id,
							notes: hydrated.notes,
							...(hydrated.notesRevision !== undefined
								? { notesRevision: hydrated.notesRevision }
								: {}),
						})
						this.broadcast({
							type: 'documents_updated',
							meetingId: hydrated.id,
							docs: (hydrated.docs ?? []).map(({ content: _c, ...meta }) => meta),
						})
						appliedCount += 1
					}
				} else if (ev.entityType === 'vault_ai_thread') {
					if (ev.op === 'delete') {
						const removed = vault.applyRemoteDeleteVaultAiThread(
							ev.entityId,
							ev.version,
							String(ev.payload.deletedAt ?? ev.createdAt),
						)
						if (removed) {
							this.broadcast({ type: 'vault_ai_thread_deleted', threadId: ev.entityId })
						}
						vaultAiThreadsChanged = true
						appliedCount += 1
					} else {
						const sha = String(ev.payload.contentSha256 ?? '')
						const remoteBundle = ev.payload.record as SyncedVaultAiThreadBundle | undefined
						if (!remoteBundle?.thread) continue
						if (localSync?.dirty && !localSync.deletedAt) {
							const localBundle = vault.exportVaultAiThreadBundle(ev.entityId)
							if (localBundle) {
								const merged = this.mergeVaultAiThreadConflict(localBundle, remoteBundle)
								vault.applyRemoteVaultAiThread(merged, ev.version, sha)
								const updated = vault.updateVaultAiThread(ev.entityId, {
									title: merged.thread.title,
								})
								if (updated) {
									this.broadcast({ type: 'vault_ai_thread_updated', thread: updated })
								}
								vaultAiThreadsChanged = true
								appliedCount += 1
								lastCommittedSeq = Math.max(lastCommittedSeq, Number(ev.seq ?? lastCommittedSeq))
								continue
							}
						}
						const hydrated = vault.applyRemoteVaultAiThread(remoteBundle, ev.version, sha)
						this.broadcast({ type: 'vault_ai_thread_updated', thread: hydrated })
						vaultAiThreadsChanged = true
						appliedCount += 1
					}
				}
				lastCommittedSeq = Math.max(lastCommittedSeq, Number(ev.seq ?? lastCommittedSeq))
			}

			if (blockedByActiveCapture) {
				cursor = Math.max(cursor, lastCommittedSeq)
				vault.setSyncMeta('cursor', String(cursor))
				break
			}
			cursor = Math.max(cursor, Number(page.nextCursor ?? cursor))
			vault.setSyncMeta('cursor', String(cursor))
			if (!page.hasMore || page.events.length === 0) break
		}

		if (tagsChanged) {
			this.broadcast({ type: 'tags_updated', tags: vault.listTags() })
		}
		if (seriesChanged) {
			this.broadcast({ type: 'series_updated', series: vault.listSeries() })
		}
		if (glossaryChanged) {
			this.broadcast({ type: 'glossary_updated', terms: vault.getGlossary() })
		}
		if (vaultAiThreadsChanged) {
			this.broadcast({ type: 'vault_ai_threads_updated', threads: vault.listVaultAiThreads() })
		}

		return appliedCount
	}

	private async pushDirty(deletesOnly = false): Promise<boolean> {
		const vault = this.getVault()
		const dirtyRows = vault
			.listDirtySyncEntities()
			.filter((r) => !deletesOnly || Boolean(r.deletedAt))
		if (dirtyRows.length === 0) return false

		const tagsById = new Map(vault.listTags().map((t) => [t.id, t]))
		const seriesById = new Map(vault.listSeries().map((s) => [s.id, s]))

		const mutations: Array<Record<string, unknown>> = []
		const meetingShaById = new Map<string, string>()
		const meetingHashesById = new Map<string, MeetingResourceHashes>()
		const vaultAiShaById = new Map<string, string>()
		const genByEntity = new Map<string, number>()

		for (const row of dirtyRows) {
			const entityKey = `${row.entityType}:${row.entityId}`
			const gen = vault.getSyncMutationGen(row.entityType, row.entityId)
			if (row.entityType === 'tag') {
				if (row.deletedAt) {
					genByEntity.set(entityKey, gen)
					mutations.push({
						entityType: 'tag',
						entityId: row.entityId,
						op: 'delete',
						baseVersion: row.cloudVersion,
					})
				} else {
					const tag = tagsById.get(row.entityId)
					if (!tag) continue
					genByEntity.set(entityKey, gen)
					mutations.push({
						entityType: 'tag',
						entityId: tag.id,
						op: 'upsert',
						baseVersion: row.cloudVersion,
						record: {
							name: tag.name,
							color: tag.color,
							sortOrder: tag.sortOrder,
							createdAt: tag.createdAt,
						},
					})
				}
			} else if (row.entityType === 'series') {
				if (row.deletedAt) {
					genByEntity.set(entityKey, gen)
					mutations.push({
						entityType: 'series',
						entityId: row.entityId,
						op: 'delete',
						baseVersion: row.cloudVersion,
					})
				} else {
					const ser = seriesById.get(row.entityId)
					if (!ser) continue
					genByEntity.set(entityKey, gen)
					mutations.push({
						entityType: 'series',
						entityId: ser.id,
						op: 'upsert',
						baseVersion: row.cloudVersion,
						record: {
							name: ser.name,
							color: ser.color,
							description: ser.description,
							createdAt: ser.createdAt,
							updatedAt: ser.updatedAt,
						},
					})
				}
			} else if (row.entityType === 'glossary') {
				genByEntity.set(entityKey, gen)
				const currentTerms = vault.getGlossary()
				const prevSyncedRaw = vault.getSyncMeta('glossary_synced_terms_json')
				const prevTerms = prevSyncedRaw ? (JSON.parse(prevSyncedRaw) as string[]) : []
				const prevSet = new Set(prevTerms)
				const currSet = new Set(currentTerms)
				const added = currentTerms.filter((t) => !prevSet.has(t))
				const removed = prevTerms.filter((t) => !currSet.has(t))
				mutations.push({
					entityType: 'glossary',
					entityId: 'default',
					op: 'upsert',
					baseVersion: row.cloudVersion,
					added: added.length > 0 ? added : currentTerms,
					removed,
				})
			} else if (row.entityType === 'meeting') {
				if (row.deletedAt) {
					genByEntity.set(entityKey, gen)
					mutations.push({
						entityType: 'meeting',
						entityId: row.entityId,
						op: 'delete',
						baseVersion: row.cloudVersion,
					})
					continue
				}
				if (this.isRecordingActive(row.entityId)) {
					continue
				}
				const detail = vault.getMeeting(row.entityId)
				if (!detail) continue
				// Never push actively recording, paused, draining, or finalizing meetings until they settle
				if (
					this.isRecordingActive(detail.id) ||
					detail.status === 'live' ||
					detail.status === 'paused'
				) {
					continue
				}

				await this.prepareAndUploadMeetingBlobs(detail.id)
				const snapshot = await this.withMeetingMutationBoundary(detail.id, () => {
					if (this.isRecordingActive(detail.id)) return null
					const latest = vault.getMeeting(detail.id)
					if (!latest || latest.status === 'live' || latest.status === 'paused') return null
					const cfg = this.settings.get().cloudSync
					const sourceDeviceId = latest.sourceDeviceId || cfg.deviceId
					const sourceDeviceName = latest.sourceDeviceName || cfg.deviceName
					if (!latest.sourceDeviceId || !latest.sourceDeviceName) {
						vault.ensureMeetingSourceDevice(latest.id, sourceDeviceId, sourceDeviceName)
					}
					const snapGen = vault.getSyncMutationGen('meeting', latest.id)
					const bundle = vault.exportMeetingBundle(latest.id)
					if (!bundle) return null
					return {
						gen: snapGen,
						bundle,
						hashes: computeBundleResourceHashes(bundle),
						sourceDeviceId,
						sourceDeviceName,
					}
				})
				if (!snapshot) continue
				genByEntity.set(entityKey, snapshot.gen)
				const sha256 = await this.uploadBundle(detail.id, snapshot.bundle)
				meetingShaById.set(detail.id, sha256)
				meetingHashesById.set(detail.id, snapshot.hashes)
				const bm = snapshot.bundle.meeting
				mutations.push({
					entityType: 'meeting',
					entityId: detail.id,
					op: 'upsert',
					baseVersion: row.cloudVersion,
					contentSha256: sha256,
					meta: {
						id: bm.id,
						title: bm.title,
						scene: bm.scene,
						status: bm.status,
						dirName: bm.dirName,
						createdAt: bm.createdAt,
						updatedAt: bm.updatedAt,
						durationSec: bm.durationSec,
						sourceDeviceId: snapshot.sourceDeviceId,
						sourceDeviceName: snapshot.sourceDeviceName,
					},
				})
			} else if (row.entityType === 'vault_ai_thread') {
				if (row.deletedAt) {
					genByEntity.set(entityKey, gen)
					mutations.push({
						entityType: 'vault_ai_thread',
						entityId: row.entityId,
						op: 'delete',
						baseVersion: row.cloudVersion,
					})
					continue
				}
				genByEntity.set(entityKey, gen)
				const bundle = vault.exportVaultAiThreadBundle(row.entityId)
				if (!bundle) continue
				const sha256 = sha256HexBuf(JSON.stringify(bundle))
				vaultAiShaById.set(row.entityId, sha256)
				mutations.push({
					entityType: 'vault_ai_thread',
					entityId: row.entityId,
					op: 'upsert',
					baseVersion: row.cloudVersion,
					contentSha256: sha256,
					record: bundle,
				})
			}
		}

		if (mutations.length === 0) return false

		const res = await this.fetchAuthed('/v1/sync/push', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ mutations }),
		})
		if (!res.ok) throw new Error(`SYNC_PUSH_FAILED_${res.status}`)

		const result = (await res.json()) as {
			applied: Array<{
				entityType: 'meeting' | 'tag' | 'series' | 'glossary' | 'vault_ai_thread'
				entityId: string
				op?: string
				version: number
				status?: string
				canonicalId?: string
				record?: Record<string, unknown>
				terms?: string[]
			}>
			conflicts: Array<{
				entityType: string
				entityId: string
				reason: string
			}>
		}

		let tagsChanged = false
		let seriesChanged = false
		let vaultAiThreadsChanged = false
		for (const item of result.applied) {
			if (
				item.entityType === 'tag' &&
				item.status === 'merged' &&
				item.canonicalId &&
				item.record
			) {
				vault.remapTagId(
					item.entityId,
					item.canonicalId,
					{
						name: String(item.record.name ?? ''),
						color: String(item.record.color ?? 'blue') as TagColor,
						sortOrder: Number(item.record.sortOrder ?? 1),
						createdAt: String(item.record.createdAt ?? new Date().toISOString()),
					},
					item.version,
				)
				tagsChanged = true
			} else if (
				item.entityType === 'series' &&
				item.status === 'merged' &&
				item.canonicalId &&
				item.record
			) {
				vault.remapSeriesId(
					item.entityId,
					item.canonicalId,
					{
						name: String(item.record.name ?? ''),
						...(typeof item.record.color === 'string'
							? { color: item.record.color as TagColor }
							: {}),
						...(typeof item.record.description === 'string'
							? { description: item.record.description }
							: {}),
						createdAt: String(item.record.createdAt ?? new Date().toISOString()),
						...(typeof item.record.updatedAt === 'string'
							? { updatedAt: item.record.updatedAt }
							: {}),
					},
					item.version,
				)
				seriesChanged = true
			} else if (item.entityType === 'glossary') {
				const glossaryGen = genByEntity.get('glossary:default')
				if (
					glossaryGen !== undefined &&
					vault.getSyncMutationGen('glossary', 'default') !== glossaryGen
				) {
					vault.markSyncEntitySynced('glossary', 'default', item.version, '', null, glossaryGen)
				} else if (Array.isArray(item.terms)) {
					vault.applyRemoteGlossary(item.terms, item.version)
					this.broadcast({ type: 'glossary_updated', terms: item.terms })
				} else {
					vault.markSyncEntitySynced('glossary', 'default', item.version, '', null, glossaryGen)
				}
			} else {
				const sha =
					item.entityType === 'meeting'
						? (meetingShaById.get(item.entityId) ?? '')
						: item.entityType === 'vault_ai_thread'
							? (vaultAiShaById.get(item.entityId) ?? '')
							: ''
				vault.markSyncEntitySynced(
					item.entityType,
					item.entityId,
					item.version,
					sha,
					item.op === 'delete' ? new Date().toISOString() : null,
					genByEntity.get(`${item.entityType}:${item.entityId}`),
					item.entityType === 'meeting' && item.op !== 'delete'
						? meetingHashesById.get(item.entityId)
						: undefined,
				)
				if (item.entityType === 'vault_ai_thread') {
					vaultAiThreadsChanged = true
					if (item.op !== 'delete') {
						const refreshed = vault.getVaultAiThread(item.entityId)
						if (refreshed) {
							this.broadcast({ type: 'vault_ai_thread_updated', thread: refreshed })
						}
					}
				}
				if (item.entityType === 'meeting' && item.op !== 'delete') {
					const refreshed = vault.getMeeting(item.entityId)
					if (refreshed) {
						const {
							turns: _t,
							workspace: _w,
							annotations: _a,
							notes: _n,
							pluginRuns: _p,
							hasAudio: _h,
							rosoProgress: _rp,
							...summary
						} = refreshed
						this.broadcast({ type: 'meeting_status', meeting: summary })
					}
				}
			}
		}

		if (tagsChanged) {
			this.broadcast({ type: 'tags_updated', tags: vault.listTags() })
		}
		if (seriesChanged) {
			this.broadcast({ type: 'series_updated', series: vault.listSeries() })
		}
		if (vaultAiThreadsChanged) {
			this.broadcast({ type: 'vault_ai_threads_updated', threads: vault.listVaultAiThreads() })
		}

		return result.conflicts.length > 0
	}

	close(): void {
		this.closed = true
		this.clearDebounce()
		if (this.pollTimer !== null) {
			clearInterval(this.pollTimer)
			this.pollTimer = null
		}
		this.unsubscribeVault?.()
		this.unsubscribeVault = null
	}
}
