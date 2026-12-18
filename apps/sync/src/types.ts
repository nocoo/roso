export interface D1PreparedStatementLike {
	bind(...values: unknown[]): D1PreparedStatementLike
	first<T = Record<string, unknown>>(colName?: string): Promise<T | null>
	all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
	run(): Promise<{ success: boolean; meta?: { changes?: number } }>
}

export interface D1DatabaseLike {
	prepare(query: string): D1PreparedStatementLike
	batch?<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]>
}

export interface R2HttpMetadataLike {
	contentType?: string
	contentEncoding?: string
}

export interface R2RangeLike {
	offset?: number
	length?: number
	suffix?: number
}

export interface R2ObjectLike {
	key: string
	size: number
	etag: string
	httpMetadata?: R2HttpMetadataLike
	customMetadata?: Record<string, string>
}

export interface R2ObjectBodyLike extends R2ObjectLike {
	body: ReadableStream<Uint8Array> | null
	arrayBuffer(): Promise<ArrayBuffer>
}

export interface R2UploadedPartLike {
	partNumber: number
	etag: string
}

export interface R2MultipartUploadLike {
	key: string
	uploadId: string
	uploadPart(
		partNumber: number,
		value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string,
	): Promise<R2UploadedPartLike>
	abort(): Promise<void>
	complete(uploadedParts: R2UploadedPartLike[]): Promise<R2ObjectLike>
}

export interface R2BucketLike {
	head(key: string): Promise<R2ObjectLike | null>
	get(key: string, options?: { range?: R2RangeLike }): Promise<R2ObjectBodyLike | null>
	put(
		key: string,
		value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
		options?: {
			httpMetadata?: R2HttpMetadataLike
			customMetadata?: Record<string, string>
		},
	): Promise<R2ObjectLike | null>
	delete(keys: string | string[]): Promise<void>
	list?(options?: {
		prefix?: string
		limit?: number
		cursor?: string
	}): Promise<{ objects: Array<{ key: string }>; truncated?: boolean; cursor?: string }>
	createMultipartUpload(
		key: string,
		options?: {
			httpMetadata?: R2HttpMetadataLike
			customMetadata?: Record<string, string>
		},
	): Promise<R2MultipartUploadLike>
	resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadLike
}

export interface SyncWorkerEnv {
	DB: D1DatabaseLike
	BUCKET: R2BucketLike
	CF_ACCESS_TEAM_DOMAIN: string
	CF_ACCESS_AUD: string
	JWT_SIGNING_SECRET: string
}

export interface VerifiedAccessIdentity {
	sub: string
	email: string
}

export interface AccessTokenPayload {
	sub: string
	email: string
	did: string
	iat: number
	exp: number
}

export interface SyncTagRecord {
	id: string
	name: string
	color: string
	sortOrder: number
	createdAt: string
	updatedAt: string
	deletedAt: string | null
	version: number
}

export interface SyncSeriesRecord {
	id: string
	name: string
	createdAt: string
	updatedAt: string
	deletedAt: string | null
	version: number
}

export interface SyncMeetingBlobRef {
	kind: 'audio' | 'artifact'
	track?: 'mic' | 'remote'
	relPath?: string
	sha256: string
	mimeType: string
	sizeBytes: number
	codec?: string
}

export interface SyncMeetingMeta {
	id: string
	title: string
	scene: string
	status: string
	dirName: string
	updatedAt: string
	createdAt: string
	durationSec: number
	sourceDeviceId?: string
	sourceDeviceName?: string
	blobs?: SyncMeetingBlobRef[]
}

export interface SyncVaultAiThreadBundle {
	schemaVersion: 1
	thread: {
		id: string
		title: string
		pinned: boolean
		mode: string
		reasoningEffort: string
		scope: Record<string, unknown>
		createdAt: string
		updatedAt: string
	}
	messages: Array<Record<string, unknown>>
}

export type SyncPushMutation =
	| {
			entityType: 'tag'
			entityId: string
			op: 'upsert' | 'delete'
			baseVersion?: number
			record?: {
				name: string
				color: string
				sortOrder: number
				createdAt: string
			}
	  }
	| {
			entityType: 'series'
			entityId: string
			op: 'upsert' | 'delete'
			baseVersion?: number
			record?: {
				name: string
				color?: string
				description?: string
				createdAt: string
				updatedAt?: string
			}
	  }
	| {
			entityType: 'glossary'
			entityId: 'default'
			op: 'upsert'
			baseVersion?: number
			added?: string[]
			removed?: string[]
	  }
	| {
			entityType: 'meeting'
			entityId: string
			op: 'upsert' | 'delete'
			baseVersion?: number
			bundleKey?: string
			contentSha256?: string
			meta?: SyncMeetingMeta
	  }
	| {
			entityType: 'vault_ai_thread'
			entityId: string
			op: 'upsert' | 'delete'
			baseVersion?: number
			contentSha256?: string
			record?: SyncVaultAiThreadBundle
	  }
