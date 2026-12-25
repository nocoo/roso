import { createHash } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { basename, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import webPkg from '../../package.json' with { type: 'json' }
import { createMcpDaemonClient } from '../mcp/daemonClient.ts'
import { handleMcpHttpRequest } from '../mcp/httpTransport.ts'
import { RosoMcpServer } from '../mcp/server.ts'
import {
	MAX_CONTEXT_WRITE_BYTES,
	MAX_GLOSSARY_ADD_BATCH,
	OpenPlatformConflictError,
	OpenPlatformError,
} from '../shared/contextSections.ts'
import {
	type AiTelemetryEntry,
	type AudioIntelHealth,
	type AudioIntelSettings,
	type AudioTrack,
	CANDY_AVATAR_TONES,
	type CandyAvatarTone,
	COMPUTE_TRANSCRIBE_ENGINES,
	type ComputeTranscribeEngine,
	type LiveWsEvent,
	MEETING_ATTENDANCES,
	MEETING_SCENES,
	type MeetingAttendance,
	type MeetingScene,
	type MeetingStatus,
	type PublicAppSettings,
	SERIES_COLORS,
	type StatsRange,
	TAG_COLORS,
	type TagColor,
} from '../shared/types.ts'
import { renderWhiteboardPreviewSvg } from '../shared/whiteboard/previewSvg.ts'
import {
	WHITEBOARD_SCHEMA_VERSION,
	WHITEBOARD_VIEWER_ID,
	WhiteboardArtifactSchema,
} from '../shared/whiteboard/types.ts'
import { AppSettingsStore, type UpdateAppSettingsInput } from './appSettings.ts'
import { GeminiDecision2Client } from './compute/decision2Client.ts'
import {
	DEFAULT_LITERAL_CLEANUP_MODEL,
	MagpieLiteralCleanupClient,
} from './compute/literalCleanup.ts'
import {
	type ComputeBatchSttProvider,
	ComputeTranscribeRunner,
} from './compute/transcribeCompute.ts'
import { handleSubstrateRoute } from './substrate/routes.ts'
import { SubstrateValidationError } from './substrate/validators.ts'
import {
	connectDiarizationStream,
	extractWavClipBuffer,
	isDecision2ParalinguisticsEnabled,
	offlineAudioIntelHealth,
	probeKiwyAudioIntel,
	resolveParalinguisticClipWindow,
} from './audioIntel.ts'
import {
	encodeBrowserAudioPacket,
	GeminiLiveTranslateSession,
	MockLiveTranslateSession,
	probeGeminiLiveTranslate,
} from './liveTranslate.ts'
import { MeetingOrchestrator } from './orchestrator.ts'
import { PluginHost, resolveSafeArtifactPath } from './pluginHost.ts'
import {
	GeminiSttProvider,
	isLoopbackUrl,
	isValidLarkyGatewayUrl,
	KiwyBatchSttProvider,
	LarkyMaiSttProvider,
	type LlmProvider,
	MagpieLlmProvider,
	MockLlmProvider,
	MockSttProvider,
	type SttProvider,
} from './providers.ts'
import { type AudioTranscoder, CloudSyncEngine } from './syncEngine.ts'
import { WorkspaceVault } from './vault.ts'

const BUILTIN_PLUGINS_DIR = fileURLToPath(new URL('../../plugins', import.meta.url))

const AttendeeSchema = z.object({
	personId: z.string().max(120).optional(),
	name: z.string().trim().min(1).max(120),
	avatar: z.string().max(3_000_000).optional(),
	avatarBase64: z.string().max(3_000_000).optional(),
	avatarMimeType: z.string().max(64).optional(),
	title: z.string().max(256).optional(),
	background: z.string().max(1000).optional(),
	email: z.string().max(256).optional(),
})

const CandyToneSchema = z.enum(
	CANDY_AVATAR_TONES as unknown as [CandyAvatarTone, ...CandyAvatarTone[]],
)

const UpsertPersonSchema = z.object({
	personId: z.string().max(120).optional(),
	name: z.string().trim().min(1).max(120),
	aliases: z.array(z.string().max(120)).max(20).optional(),
	avatar: z.string().max(3_000_000).nullable().optional(),
	avatarBase64: z.string().max(3_000_000).optional(),
	avatarMimeType: z.string().max(64).optional(),
	title: z.string().max(256).optional(),
	background: z.string().max(1000).optional(),
	email: z.string().max(256).optional(),
	color: CandyToneSchema.nullable().optional(),
})

const UpdatePersonSchema = z
	.object({
		name: z.string().trim().min(1).max(120).optional(),
		aliases: z.array(z.string().max(120)).max(20).optional(),
		avatar: z.string().max(3_000_000).nullable().optional(),
		avatarBase64: z.string().max(3_000_000).optional(),
		avatarMimeType: z.string().max(64).optional(),
		title: z.string().max(256).optional(),
		background: z.string().max(1000).optional(),
		email: z.string().max(256).optional(),
		color: CandyToneSchema.nullable().optional(),
	})
	.refine(
		(v) =>
			v.name !== undefined ||
			v.aliases !== undefined ||
			v.avatar !== undefined ||
			v.avatarBase64 !== undefined ||
			v.title !== undefined ||
			v.background !== undefined ||
			v.email !== undefined ||
			v.color !== undefined,
		{ message: 'At least one field is required to update a person' },
	)

const MergePersonSchema = z.object({
	targetId: z.string().trim().min(1).max(120),
})

const LinkMeetingPersonSchema = z.object({
	personId: z.string().trim().min(1).max(120),
})

const AttendanceSchema = z.enum(
	MEETING_ATTENDANCES as unknown as [MeetingAttendance, ...MeetingAttendance[]],
)

const SeriesColorSchema = z.enum(SERIES_COLORS as unknown as [TagColor, ...TagColor[]])

const ContextSectionPatchSchema = z.object({
	content: z
		.string()
		.min(1)
		.max(MAX_CONTEXT_WRITE_BYTES * 2),
	mode: z.enum(['upsert_section', 'append', 'replace']).optional(),
	sectionId: z.string().max(120).optional(),
	title: z.string().max(200).optional(),
})

const UpsertMeetingSchema = z.object({
	externalKey: z.string().trim().min(1).max(256),
	title: z.string().max(200).optional(),
	scene: z.enum(MEETING_SCENES as unknown as [MeetingScene, ...MeetingScene[]]).optional(),
	status: z.enum(['pre', 'completed']).optional(),
	mode: z.enum(['dual', 'mic', 'remote']).optional(),
	seriesId: z.string().max(120).nullable().optional(),
	seriesName: z.string().trim().min(1).max(80).optional(),
	tagIds: z.array(z.string().max(120)).optional(),
	tagNames: z.array(z.string().trim().min(1).max(32)).max(30).optional(),
	agenda: z.string().max(20_000).optional(),
	description: z.string().max(4000).optional(),
	scheduledStartAt: z.string().max(64).optional(),
	scheduledEndAt: z.string().max(64).optional(),
	attendance: AttendanceSchema.optional(),
	attendees: z.array(AttendeeSchema).optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
	ifMatchRevision: z.number().int().min(0).optional(),
})

const CreateMeetingSchema = z.object({
	title: z.string().max(200).optional(),
	scene: z.enum(MEETING_SCENES as unknown as [MeetingScene, ...MeetingScene[]]).optional(),
	mode: z.enum(['dual', 'mic', 'remote']).optional(),
	parentMeetingId: z.string().max(120).optional(),
	seriesId: z.string().max(120).optional(),
	tagIds: z.array(z.string().max(120)).optional(),
	agenda: z.string().max(20_000).optional(),
	description: z.string().max(4000).optional(),
	scheduledStartAt: z.string().max(64).optional(),
	scheduledEndAt: z.string().max(64).optional(),
	attendance: AttendanceSchema.optional(),
	externalKey: z.string().max(256).optional(),
	attendees: z.array(AttendeeSchema).optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
	translation: z
		.object({
			enabled: z.boolean().optional(),
			targetLang: z.enum(['zh', 'en', 'ja']).optional(),
			scope: z.enum(['remote', 'all', 'auto']).optional(),
		})
		.optional(),
})

const UpdateMeetingSchema = z.object({
	title: z.string().trim().min(1).max(200).optional(),
	scene: z.enum(MEETING_SCENES as unknown as [MeetingScene, ...MeetingScene[]]).optional(),
	status: z.enum(['pre', 'completed']).optional(),
	mode: z.enum(['dual', 'mic', 'remote']).optional(),
	seriesId: z.string().max(120).nullable().optional(),
	seriesName: z.string().trim().min(1).max(80).optional(),
	tagIds: z.array(z.string().max(120)).optional(),
	tagNames: z.array(z.string().trim().min(1).max(32)).max(30).optional(),
	agenda: z.string().max(20_000).optional(),
	description: z.string().max(4000).optional(),
	scheduledStartAt: z.string().max(64).nullable().optional(),
	scheduledEndAt: z.string().max(64).nullable().optional(),
	attendance: AttendanceSchema.optional(),
	attendees: z.array(AttendeeSchema).optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
	context: ContextSectionPatchSchema.optional(),
	ifMatchRevision: z.number().int().min(0).optional(),
})

const GlossaryTermsAddSchema = z.object({
	terms: z.array(z.string()).max(MAX_GLOSSARY_ADD_BATCH + 1),
})

const ActionStatusPatchSchema = z
	.object({
		done: z.boolean().optional(),
		dismissed: z.boolean().optional(),
	})
	.refine((v) => v.done !== undefined || v.dismissed !== undefined, {
		message: 'At least one of done or dismissed is required',
	})

const BatchActionStatusPatchSchema = z
	.object({
		done: z.boolean().optional(),
		dismissed: z.boolean().optional(),
		actionIds: z.array(z.string().trim().min(1)).max(500).optional(),
		onlyOpen: z.boolean().optional(),
	})
	.refine((v) => v.done !== undefined || v.dismissed !== undefined, {
		message: 'At least one of done or dismissed is required',
	})

const CreateTagSchema = z.object({
	name: z.string().trim().min(1).max(32),
	color: z.enum(TAG_COLORS as unknown as [TagColor, ...TagColor[]]).optional(),
})

const UpdateTagSchema = z
	.object({
		name: z.string().trim().min(1).max(32).optional(),
		color: z.enum(TAG_COLORS as unknown as [TagColor, ...TagColor[]]).optional(),
	})
	.refine((v) => v.name !== undefined || v.color !== undefined, {
		message: 'At least one of name or color is required',
	})

const ReorderTagsSchema = z.object({
	ids: z.array(z.string().min(1)),
})

const CreateSeriesSchema = z.object({
	name: z.string().trim().min(1).max(80),
	color: SeriesColorSchema.optional(),
	description: z.string().max(1000).optional(),
})

const UpdateSeriesSchema = z
	.object({
		name: z.string().trim().min(1).max(80).optional(),
		color: SeriesColorSchema.optional(),
		description: z.string().max(1000).optional(),
	})
	.refine((v) => v.name !== undefined || v.color !== undefined || v.description !== undefined, {
		message: 'At least one of name, color, or description is required',
	})

const AnnotationInputSchema = z.object({
	scope: z.enum(['transcript', 'workspace', 'notes']),
	targetId: z.string().min(1).max(160),
	quote: z.string().max(4000).default(''),
	note: z.string().min(1).max(4000),
})

const TranslationPatchSchema = z.object({
	enabled: z.boolean().optional(),
	targetLang: z.enum(['zh', 'en', 'ja']).optional(),
	scope: z.enum(['remote', 'all', 'auto']).optional(),
})

const LiveTranslatePatchSchema = z.object({
	enabled: z.boolean().optional(),
	profile: z
		.enum(['gemini-4-live-translate', 'gemini-4-live-translate-native', 'gemini-4-live'])
		.optional(),
	voiceName: z.enum(['Charon', 'Puck', 'Kore', 'Fenrir', 'Aoede']).optional(),
	targetLanguage: z.enum(['zh-CN', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'ru']).optional(),
	sourceTrack: z.enum(['remote', 'mic', 'both']).optional(),
	outputRoute: z.enum(['auto', 'helper', 'browser']).optional(),
	volume: z.number().min(0).max(1.5).optional(),
	muted: z.boolean().optional(),
})

const ModePatchSchema = z.object({
	mode: z.enum(['dual', 'mic', 'remote']),
})

const SpeakerOverrideSchema = z.object({
	track: z.enum(['mic', 'remote']),
	currentSpeaker: z.string().trim().max(120).optional(),
	targetSpeaker: z.string().trim().min(1).max(120),
	applyToRecentRun: z.boolean().optional(),
	scope: z.enum(['recent_run', 'all_matching', 'single_turn', 'future_only']).optional(),
	turnId: z.string().trim().max(120).optional(),
	personId: z.string().trim().max(120).optional(),
})

const PluginRunInputSchema = z.object({
	commandId: z.string().min(1).max(120),
	scope: z.enum(['meeting', 'workspace']),
	meetingIds: z.array(z.string().min(1)).min(1),
	inputs: z.record(z.string(), z.unknown()).optional(),
	async: z.boolean().optional(),
})

const VaultAiScopePatchSchema = z.object({
	range: z.enum(['7d', '30d', '90d', 'all']).optional(),
	scene: z
		.enum(MEETING_SCENES as unknown as [MeetingScene, ...MeetingScene[]])
		.nullable()
		.optional(),
	seriesId: z.string().max(120).nullable().optional(),
	tagIds: z.array(z.string().max(120)).optional(),
	meetingIds: z.array(z.string().max(120)).optional(),
})

const CreateVaultAiThreadSchema = z.object({
	title: z.string().max(120).optional(),
	pinned: z.boolean().optional(),
	mode: z.enum(['qa', 'compare', 'actions', 'timeline']).optional(),
	reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
	scope: VaultAiScopePatchSchema.optional(),
})

const UpdateVaultAiThreadSchema = z.object({
	title: z.string().trim().min(1).max(120).optional(),
	pinned: z.boolean().optional(),
	mode: z.enum(['qa', 'compare', 'actions', 'timeline']).optional(),
	reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
	scope: VaultAiScopePatchSchema.optional(),
})

const SendVaultAiMessageSchema = z.object({
	question: z.string().trim().min(1).max(8000),
	mode: z.enum(['qa', 'compare', 'actions', 'timeline']).optional(),
	reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
	scope: VaultAiScopePatchSchema.optional(),
})

const RegenerateVaultAiMessageSchema = z.object({
	messageId: z.string().max(120).optional(),
	mode: z.enum(['qa', 'compare', 'actions', 'timeline']).optional(),
	reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
	scope: VaultAiScopePatchSchema.optional(),
})

const IngestPcmSchema = z.object({
	track: z.enum(['mic', 'remote']),
	pcmBase64: z.string().min(1),
})

const ApplyLocalizedAsrTakeSchema = z.object({
	previewId: z.string().trim().min(1).max(160),
	expectedRevision: z.number().int().nonnegative(),
})

const MIME_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
	'.wav': 'audio/wav',
	'.m4a': 'audio/mp4',
	'.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	'.pdf': 'application/pdf',
	'.md': 'text/markdown; charset=utf-8',
}

export interface DaemonOptions {
	port?: number
	webPort?: number
	host?: string
	workspaceDir?: string
	appDbPath?: string
	useGlobalAppDb?: boolean
	magpieProvidersPath?: string | null
	larkyEnvPath?: string | null
	staticDir?: string
	helperHttpUrl?: string
	helperWsUrl?: string
	builtinPluginsDir?: string
	sttProvider?: SttProvider
	batchSttProvider?: Pick<
		SttProvider,
		'id' | 'modelName' | 'endpointUrl' | 'transcribeFile' | 'transcribeBuffer' | 'probeConnection'
	>
	computeSttProviders?: Partial<Record<ComputeTranscribeEngine, ComputeBatchSttProvider>>
	llmProvider?: LlmProvider
	translationLlmProvider?: LlmProvider
	probeAudioIntel?: (cfg: AudioIntelSettings, kiwyBaseUrl: string) => Promise<AudioIntelHealth>
	periodicIntervalMs?: number
	firstTickDelayMs?: number
	mockAutoPulseMs?: number
	idleWarningMs?: number
	idleAutoEndMs?: number
	idleCheckIntervalMs?: number
	aiEndSilenceMs?: number
	aiAutoEndCountdownMs?: number
	syncFetchImpl?: typeof fetch
	syncTranscodeAudio?: AudioTranscoder
	syncAutoStart?: boolean
	healthCacheTtlMs?: number
}

export interface DaemonInstance {
	server: Server
	webServer: Server | null
	readonly vault: WorkspaceVault
	readonly settings: AppSettingsStore
	readonly orchestrator: MeetingOrchestrator
	readonly syncEngine: CloudSyncEngine
	broadcast(event: LiveWsEvent): void
	close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const json = JSON.stringify(body)
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(json),
	})
	res.end(json)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = []
	let total = 0
	for await (const chunk of req) {
		const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
		total += buf.byteLength
		if (total > 8 * 1024 * 1024) {
			throw new Error('PAYLOAD_TOO_LARGE')
		}
		chunks.push(buf)
	}
	const raw = Buffer.concat(chunks).toString('utf8').trim()
	return raw ? JSON.parse(raw) : {}
}

function isAllowedOrigin(origin: string | undefined): boolean {
	if (!origin) return true
	try {
		const url = new URL(origin)
		return (
			url.hostname === '127.0.0.1' ||
			url.hostname === 'localhost' ||
			url.hostname === '::1' ||
			url.hostname.endsWith('.dev.hexly.ai') ||
			url.hostname.endsWith('.work.hexly.ai')
		)
	} catch {
		return false
	}
}

function serveAudioFile(
	filePath: string,
	req: IncomingMessage,
	res: ServerResponse,
	mimeType = 'audio/wav',
): void {
	if (!existsSync(filePath)) {
		sendJson(res, 404, { error: 'AUDIO_NOT_FOUND' })
		return
	}
	const total = statSync(filePath).size
	const range = req.headers.range
	if (range?.startsWith('bytes=')) {
		const [startStr = '0', endStr = ''] = range.replace('bytes=', '').split('-')
		const start = Math.max(0, Number.parseInt(startStr, 10) || 0)
		const end = endStr ? Math.min(total - 1, Number.parseInt(endStr, 10)) : total - 1
		if (start >= total || end < start) {
			res.writeHead(416, { 'Content-Range': `bytes */${total}` })
			res.end()
			return
		}
		res.writeHead(206, {
			'Content-Type': mimeType,
			'Accept-Ranges': 'bytes',
			'Content-Range': `bytes ${start}-${end}/${total}`,
			'Content-Length': end - start + 1,
		})
		createReadStream(filePath, { start, end }).pipe(res)
		return
	}

	res.writeHead(200, {
		'Content-Type': mimeType,
		'Accept-Ranges': 'bytes',
		'Content-Length': total,
	})
	createReadStream(filePath).pipe(res)
}

function tryServeStatic(
	staticDir: string | undefined,
	urlPath: string,
	res: ServerResponse,
): boolean {
	if (!staticDir || !existsSync(staticDir)) return false
	const cleanPath = urlPath.split('?')[0] ?? '/'
	const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '')
	const resolved = resolve(staticDir, normalize(rel))
	const root = resolve(staticDir)
	if (!resolved.startsWith(`${root}/`) && resolved !== root) return false

	let target = resolved
	if (!existsSync(target) || statSync(target).isDirectory()) {
		target = join(staticDir, 'index.html')
	}
	if (!existsSync(target)) return false

	const ext = extname(target)
	res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' })
	res.end(readFileSync(target))
	return true
}

function decodeBase64Pcm16(b64: string): Int16Array {
	const buf = Buffer.from(b64, 'base64')
	const samples = Math.floor(buf.byteLength / 2)
	const pcm = new Int16Array(samples)
	for (let i = 0; i < samples; i++) {
		pcm[i] = buf.readInt16LE(i * 2)
	}
	return pcm
}

export function createDaemon(options: DaemonOptions): DaemonInstance {
	const resolvedAppDb =
		options.appDbPath ??
		(options.useGlobalAppDb
			? undefined
			: join(options.workspaceDir ?? resolve(process.cwd(), '.roso-vault'), '.roso', 'app.sqlite'))

	const magpieProvidersPath =
		options.magpieProvidersPath !== undefined
			? options.magpieProvidersPath
			: options.useGlobalAppDb
				? undefined
				: process.env.MAGPIE_PROVIDERS_PATH?.trim() || null

	const larkyEnvPath =
		options.larkyEnvPath !== undefined
			? options.larkyEnvPath
			: options.useGlobalAppDb
				? undefined
				: process.env.LARKY_ENV_PATH?.trim() || null

	const settings = new AppSettingsStore(
		resolvedAppDb,
		process.env,
		magpieProvidersPath,
		larkyEnvPath,
	)
	if (options.workspaceDir) {
		settings.update({ workspaceRootDir: options.workspaceDir })
	}

	const currentCloudSync = settings.peek().cloudSync
	let vault = new WorkspaceVault(settings.peek().workspaceRootDir, {
		localDevice: {
			id: currentCloudSync.deviceId,
			name: currentCloudSync.deviceName,
		},
	})
	const staticDir = options.staticDir
	const helperPort = Number(process.env.ROSO_HELPER_PORT ?? 47068)
	const helperHttpUrl = options.helperHttpUrl ?? `http://127.0.0.1:${helperPort}`
	const helperWsUrl = options.helperWsUrl ?? `ws://127.0.0.1:${helperPort}`
	const useMockEnv = process.env.ROSO_AI_MOCK === '1'
	const healthCacheTtlMs = options.healthCacheTtlMs ?? 5_000
	let cachedAudioIntelHealth: { value: AudioIntelHealth; expiresAtMs: number } | null = null
	let inFlightAudioIntelHealth: Promise<AudioIntelHealth> | null = null
	let cachedHelperHealth: {
		value: { reachable: boolean; playback: boolean; url: string }
		expiresAtMs: number
	} | null = null
	let inFlightHelperHealth: Promise<{
		reachable: boolean
		playback: boolean
		url: string
	}> | null = null

	let healthCacheGen = 0
	const invalidateHealthCaches = (): void => {
		healthCacheGen += 1
		cachedAudioIntelHealth = null
		inFlightAudioIntelHealth = null
		cachedHelperHealth = null
		inFlightHelperHealth = null
	}

	const probeAudioIntelUncached = async (probeOpts?: {
		timeoutMs?: number
		signal?: AbortSignal
	}): Promise<AudioIntelHealth> => {
		const snap = settings.peek()
		const cfg = snap.audioIntel
		const kiwyBaseUrl = snap.stt.kiwyBaseUrl
		if (options.probeAudioIntel) {
			return options.probeAudioIntel(cfg, kiwyBaseUrl)
		}
		if (useMockEnv || options.sttProvider?.id === 'mock-stt') {
			return offlineAudioIntelHealth(cfg, kiwyBaseUrl, 'Mock 模式下未连接本机 Kiwy')
		}
		return probeKiwyAudioIntel({
			kiwyBaseUrl,
			audioIntel: cfg,
			timeoutMs: probeOpts?.timeoutMs,
			signal: probeOpts?.signal,
		})
	}

	const checkAudioIntelHealth = async (probeOpts?: {
		force?: boolean
		timeoutMs?: number
		signal?: AbortSignal
	}): Promise<AudioIntelHealth> => {
		const snap = settings.peek()
		const cfg = snap.audioIntel
		const kiwyBaseUrl = snap.stt.kiwyBaseUrl
		const hasCallerDeadline = probeOpts?.timeoutMs !== undefined || probeOpts?.signal !== undefined
		const bypassCache =
			Boolean(probeOpts?.force) || Boolean(options.probeAudioIntel) || healthCacheTtlMs <= 0
		if (!bypassCache && cachedAudioIntelHealth && Date.now() < cachedAudioIntelHealth.expiresAtMs) {
			return cachedAudioIntelHealth.value
		}
		if (
			probeOpts?.signal?.aborted ||
			(probeOpts?.timeoutMs !== undefined && probeOpts.timeoutMs <= 0)
		) {
			return offlineAudioIntelHealth(cfg, kiwyBaseUrl, 'Kiwy 健康检查超时')
		}

		const raceWithCallerDeadline = (
			pending: Promise<AudioIntelHealth>,
		): Promise<AudioIntelHealth> => {
			if (!hasCallerDeadline) return pending
			return new Promise((resolve) => {
				let settled = false
				const fallback = () => {
					if (settled) return
					settled = true
					cleanup()
					resolve(offlineAudioIntelHealth(cfg, kiwyBaseUrl, 'Kiwy 健康检查超时'))
				}
				const timer =
					probeOpts?.timeoutMs !== undefined
						? setTimeout(fallback, Math.max(1, Math.ceil(probeOpts.timeoutMs)))
						: null
				const onAbort = () => fallback()
				const cleanup = () => {
					if (timer) clearTimeout(timer)
					probeOpts?.signal?.removeEventListener('abort', onAbort)
				}
				probeOpts?.signal?.addEventListener('abort', onAbort, { once: true })
				pending.then(
					(val) => {
						if (settled) return
						settled = true
						cleanup()
						resolve(val)
					},
					() => fallback(),
				)
			})
		}

		if (!bypassCache && inFlightAudioIntelHealth) {
			return raceWithCallerDeadline(inFlightAudioIntelHealth)
		}
		const probeGen = healthCacheGen
		const pending = probeAudioIntelUncached(
			hasCallerDeadline
				? { timeoutMs: probeOpts?.timeoutMs, signal: probeOpts?.signal }
				: undefined,
		).then((value) => {
			if (!bypassCache && !hasCallerDeadline && probeGen === healthCacheGen) {
				cachedAudioIntelHealth = { value, expiresAtMs: Date.now() + healthCacheTtlMs }
			}
			return value
		})
		if (!bypassCache && !hasCallerDeadline) {
			inFlightAudioIntelHealth = pending
			void pending.finally(() => {
				if (inFlightAudioIntelHealth === pending) {
					inFlightAudioIntelHealth = null
				}
			})
		}
		return raceWithCallerDeadline(pending)
	}

	const getPublicSettings = (): PublicAppSettings => {
		const pub = settings.getPublic(vault.stats())
		if (useMockEnv || options.sttProvider?.id === 'mock-stt') {
			return {
				...pub,
				stt: {
					...pub.stt,
					provider: 'mock',
				},
			}
		}
		return pub
	}

	const recentTelemetry: AiTelemetryEntry[] = []
	const recordTelemetry = (entry: AiTelemetryEntry): void => {
		const idx = recentTelemetry.findIndex((item) => item.id === entry.id)
		if (idx >= 0) {
			recentTelemetry.splice(idx, 1)
		}
		recentTelemetry.unshift(entry)
		if (recentTelemetry.length > 24) {
			recentTelemetry.length = 24
		}
	}

	const wsClients = new Set<WebSocket>()
	const liveTranslateAudioClients = new Map<string, Set<WebSocket>>()
	const WS_EPHEMERAL_BACKPRESSURE_BYTES = 256 * 1024
	const WS_TERMINATE_BACKPRESSURE_BYTES = 4 * 1024 * 1024
	let lastHelperPlaybackSupported = false

	const broadcastLiveTranslateAudio = (
		meetingId: string,
		pcm16: Int16Array,
		sampleRate: number,
	): void => {
		const clients = liveTranslateAudioClients.get(meetingId)
		if (!clients || clients.size === 0) return
		const packet = encodeBrowserAudioPacket(pcm16, sampleRate)
		for (const client of clients) {
			if (client.readyState !== WebSocket.OPEN) continue
			if (client.bufferedAmount > WS_TERMINATE_BACKPRESSURE_BYTES) {
				clients.delete(client)
				client.terminate()
				continue
			}
			if (client.bufferedAmount > WS_EPHEMERAL_BACKPRESSURE_BYTES) {
				continue
			}
			client.send(packet, { binary: true })
		}
	}

	const broadcast = (event: LiveWsEvent): void => {
		if (event.type === 'telemetry_event') {
			recordTelemetry(event.entry)
		}
		if (wsClients.size === 0) return
		const isEphemeral = event.type === 'audio_level' || event.type === 'transcript_interim'
		let payload: string | null = null
		for (const client of wsClients) {
			if (client.readyState !== WebSocket.OPEN) continue
			if (client.bufferedAmount > WS_TERMINATE_BACKPRESSURE_BYTES) {
				wsClients.delete(client)
				client.terminate()
				continue
			}
			if (isEphemeral && client.bufferedAmount > WS_EPHEMERAL_BACKPRESSURE_BYTES) {
				continue
			}
			payload ??= JSON.stringify(event)
			client.send(payload)
		}
	}

	const getSttProvider = (): SttProvider => {
		if (options.sttProvider) return options.sttProvider
		const cfg = settings.peek().stt
		if (useMockEnv || cfg.provider === 'mock') {
			return new MockSttProvider()
		}
		const { apiKey } = settings.resolveSttAuth()
		if (cfg.provider === 'mai') {
			const maiAuth = settings.resolveMaiAuth()
			return new LarkyMaiSttProvider({
				baseUrl: maiAuth.baseUrl,
				apiKey: maiAuth.apiKey,
				streamingDeployment: cfg.maiStreamingDeployment,
				fastModel: cfg.maiFastModel,
			})
		}
		return new GeminiSttProvider({
			baseUrl: cfg.baseUrl,
			apiKey,
			streamingModel: cfg.streamingModel,
			batchModel: cfg.batchModel,
		})
	}

	const getBatchSttProvider = () => {
		if (options.batchSttProvider) return options.batchSttProvider
		const cfg = settings.peek().stt
		if (!useMockEnv && (cfg.batchProvider === 'kiwy' || cfg.privacyRoute === 'local_only')) {
			return new KiwyBatchSttProvider({
				baseUrl: cfg.kiwyBaseUrl,
				model: cfg.kiwyModel,
			})
		}
		return null
	}

	const resolveComputeSttProvider = (
		engine: ComputeTranscribeEngine,
	): ComputeBatchSttProvider | null => {
		const injected = options.computeSttProviders?.[engine]
		if (injected) return injected
		const cfg = settings.peek().stt
		if (useMockEnv || options.sttProvider?.id === 'mock-stt' || cfg.provider === 'mock') {
			return options.sttProvider ?? new MockSttProvider()
		}
		if (engine === 'mai') {
			const maiAuth = settings.resolveMaiAuth()
			if (!maiAuth.apiKey || !isValidLarkyGatewayUrl(maiAuth.baseUrl)) return null
			return new LarkyMaiSttProvider({
				baseUrl: maiAuth.baseUrl,
				apiKey: maiAuth.apiKey,
				streamingDeployment: cfg.maiStreamingDeployment,
				fastModel: cfg.maiFastModel,
			})
		}
		if (engine === 'kiwy') {
			if (!cfg.kiwyBaseUrl || !isValidLarkyGatewayUrl(cfg.kiwyBaseUrl)) return null
			return new KiwyBatchSttProvider({
				baseUrl: cfg.kiwyBaseUrl,
				model: cfg.kiwyModel,
			})
		}
		if (engine === 'gemini') {
			const { apiKey } = settings.resolveSttAuth()
			if (!apiKey) return null
			return new GeminiSttProvider({
				baseUrl: cfg.baseUrl,
				apiKey,
				streamingModel: cfg.streamingModel,
				batchModel: cfg.batchModel,
			})
		}
		return null
	}

	const getConfiguredComputeEngines = (): ComputeTranscribeEngine[] =>
		COMPUTE_TRANSCRIBE_ENGINES.filter((engine) => resolveComputeSttProvider(engine) !== null)

	const computeRunner = new ComputeTranscribeRunner({
		resolveProvider: resolveComputeSttProvider,
		recordUsage: (usage) => {
			vault.recordUsage(usage)
			if (usage.meetingId) {
				broadcast({ type: 'usage_updated', meetingId: usage.meetingId })
			}
		},
	})

	const getLlmProvider = (): LlmProvider => {
		if (options.llmProvider) return options.llmProvider
		if (useMockEnv) return new MockLlmProvider()
		const cfg = settings.peek().llm
		return new MagpieLlmProvider({
			baseUrl: cfg.baseUrl,
			model: cfg.model,
			apiKey: cfg.apiKey,
		})
	}

	const getTranslationLlmProvider = (): LlmProvider => {
		if (options.translationLlmProvider) return options.translationLlmProvider
		if (useMockEnv) return new MockLlmProvider()
		const cfg = settings.peek().translationLlm
		return new MagpieLlmProvider({
			baseUrl: cfg.baseUrl,
			model: cfg.model,
			apiKey: cfg.apiKey,
		})
	}

	const getDecision2Client = () => {
		if (useMockEnv || options.sttProvider?.id === 'mock-stt') return null
		if ((settings.peek().stt.privacyRoute ?? 'cloud_allowed') === 'local_only') return null
		const auth = settings.resolveSttAuth()
		if (!auth.apiKey) return null
		return new GeminiDecision2Client({ apiKey: auth.apiKey })
	}

	const getLiteralCleanupClient = () => {
		if (useMockEnv || options.llmProvider) return null
		const cfg = settings.peek().llm
		if (!cfg.baseUrl.trim()) return null
		return new MagpieLiteralCleanupClient({
			baseUrl: cfg.baseUrl,
			model: DEFAULT_LITERAL_CLEANUP_MODEL,
			apiKey: cfg.apiKey,
		})
	}

	const createOrchestratorForVault = (targetVault: WorkspaceVault) => {
		const orch = new MeetingOrchestrator({
			vault: targetVault,
			getSttProvider,
			getBatchSttProvider,
			getDecision2Client,
			getLiteralCleanupClient,
			getAudioDestinationPolicy: () => settings.peek().stt.privacyRoute ?? 'cloud_allowed',
			getLlmProvider,
			getTranslationLlmProvider,
			getDiarizationClient: async ({ meetingId, track, prefix, onEvent, onClose }) => {
				const snap = settings.peek()
				const cfg = snap.audioIntel
				if (!cfg.enabled) return null
				const isLocalOnly =
					(snap.stt.privacyRoute ?? 'cloud_allowed') === 'local_only' ||
					targetVault.hasMeetingLocalOnlyPolicy(meetingId)
				if (isLocalOnly && !isLoopbackUrl(snap.stt.kiwyBaseUrl)) return null
				const health = await checkAudioIntelHealth()
				if (!health.reachable) return null
				return connectDiarizationStream({
					kiwyBaseUrl: snap.stt.kiwyBaseUrl,
					model: cfg.diarizationModel,
					meetingId,
					track,
					prefix,
					onEvent,
					onClose,
				})
			},
			isParalinguisticsEnabled: ({ destinationPolicy }) => {
				const snap = settings.peek()
				return isDecision2ParalinguisticsEnabled({
					audioIntel: snap.audioIntel,
					destinationPolicy,
					hasDecision2Key: Boolean(settings.resolveSttAuth().apiKey),
					isMock: useMockEnv || options.sttProvider?.id === 'mock-stt',
				})
			},
			analyzeTurnParalinguistics: async ({
				meetingId,
				destinationPolicy,
				wavPath,
				startMs,
				endMs,
				track,
				text,
				signal,
				onUsage,
			}) => {
				const snap = settings.peek()
				const policy =
					(snap.stt.privacyRoute ?? 'cloud_allowed') === 'local_only' ||
					(meetingId ? targetVault.hasMeetingLocalOnlyPolicy(meetingId) : false)
						? 'local_only'
						: (destinationPolicy ?? 'cloud_allowed')
				const auth = settings.resolveSttAuth()
				if (
					!isDecision2ParalinguisticsEnabled({
						audioIntel: snap.audioIntel,
						destinationPolicy: policy,
						hasDecision2Key: Boolean(auth.apiKey),
						isMock: useMockEnv || options.sttProvider?.id === 'mock-stt',
					})
				) {
					return null
				}
				const { loSample, hiSample } = resolveParalinguisticClipWindow(startMs, endMs, 12, 16_000)
				if (
					!meetingId ||
					!vault.isCloudAudioAllowedForMeeting(meetingId, {
						track,
						loSample,
						hiSample,
						requirePositiveJournal: true,
					})
				) {
					return null
				}
				const clipBytes = extractWavClipBuffer(wavPath, startMs, endMs, 12)
				const client = new GeminiDecision2Client({ apiKey: auth.apiKey })
				const res = await client.analyzeTurnParalinguistics({
					audioWav: clipBytes,
					text,
					durationSec: Math.min(12, Math.max(0.1, (endMs - startMs) / 1000)),
					signal,
				})
				onUsage?.({
					provider: 'gemini',
					inputTokens: res.inputTokens,
					inputBytes: res.inputBytes,
				})
				return res.paralinguistics
			},
			getReasoningEffort: () => settings.peek().llm.reasoningEffort,
			getTranslationReasoningEffort: () => settings.peek().translationLlm.reasoningEffort,
			getUiLocale: () => settings.peek().locale,
			getLiveTranslateDefaults: () => settings.get().liveTranslate,
			isHelperPlaybackAvailable: () => lastHelperPlaybackSupported,
			onLiveTranslateAudio: broadcastLiveTranslateAudio,
			createLiveTranslateSession: ({ profile, targetLanguage, voiceName, glossary, callbacks }) => {
				if (useMockEnv || options.sttProvider?.id === 'mock-stt') {
					return new MockLiveTranslateSession({ targetLanguage, callbacks })
				}
				const cfg = settings.peek().liveTranslate
				const auth = settings.resolveLiveTranslateAuth()
				if (!auth.apiKey) {
					throw new Error(
						'尚未配置 Gemini API Key，请前往「设置 → 语音同传」或「语音转录」填写 Key（或检查本机 Magpie Google 配置）。',
					)
				}
				return new GeminiLiveTranslateSession({
					baseUrl: cfg.baseUrl,
					apiKey: auth.apiKey,
					profile,
					targetLanguage,
					voiceName,
					glossary,
					callbacks,
				})
			},
			onEvent: broadcast,
			helperWsUrl,
			periodicIntervalMs: options.periodicIntervalMs,
			firstTickDelayMs: options.firstTickDelayMs,
			mockAutoPulseMs: options.mockAutoPulseMs ?? (useMockEnv ? 750 : 0),
			idleWarningMs: options.idleWarningMs,
			idleAutoEndMs: options.idleAutoEndMs,
			idleCheckIntervalMs: options.idleCheckIntervalMs,
			aiEndSilenceMs: options.aiEndSilenceMs,
			aiAutoEndCountdownMs: options.aiAutoEndCountdownMs,
		})
		void orch.rehydrateOnBoot().catch((err) => {
			console.error('[roso] boot rehydration failed:', err)
		})
		return orch
	}

	let orchestrator = createOrchestratorForVault(vault)

	const pluginHost = new PluginHost({
		builtinPluginsDir: options.builtinPluginsDir ?? BUILTIN_PLUGINS_DIR,
		onRunUpdate: (run) => broadcast({ type: 'plugin_run', run }),
		onUsageRecorded: (meetingId) => broadcast({ type: 'usage_updated', meetingId }),
	})

	const syncEngine = new CloudSyncEngine({
		settings,
		getVault: () => vault,
		broadcast,
		isRecordingActive: (id) => orchestrator.isRecordingActive(id),
		withMeetingMutationBoundary: (id, fn) => orchestrator.runWithMeetingWriteLock(id, fn),
		fetchImpl: options.syncFetchImpl,
		transcodeAudio: options.syncTranscodeAudio,
		autoStart: options.syncAutoStart ?? !useMockEnv,
	})

	async function probeHelperHealthUncached(): Promise<{
		reachable: boolean
		playback: boolean
		url: string
	}> {
		try {
			const res = await fetch(`${helperHttpUrl}/health`, {
				signal: AbortSignal.timeout(350),
			})
			if (!res.ok) {
				lastHelperPlaybackSupported = false
				return { reachable: false, playback: false, url: helperHttpUrl }
			}
			const body = (await res.json().catch(() => ({}))) as { playback?: boolean }
			const playback = Boolean(body.playback)
			lastHelperPlaybackSupported = playback
			return { reachable: true, playback, url: helperHttpUrl }
		} catch {
			lastHelperPlaybackSupported = false
			return { reachable: false, playback: false, url: helperHttpUrl }
		}
	}

	async function checkHelperHealth(probeOpts?: { force?: boolean }): Promise<{
		reachable: boolean
		playback: boolean
		url: string
	}> {
		const bypassCache = Boolean(probeOpts?.force) || healthCacheTtlMs <= 0
		if (!bypassCache && cachedHelperHealth && Date.now() < cachedHelperHealth.expiresAtMs) {
			return cachedHelperHealth.value
		}
		if (!bypassCache && inFlightHelperHealth) {
			return inFlightHelperHealth
		}
		const probeGen = healthCacheGen
		const pending = probeHelperHealthUncached().then((value) => {
			if (!bypassCache && probeGen === healthCacheGen) {
				cachedHelperHealth = { value, expiresAtMs: Date.now() + healthCacheTtlMs }
			}
			return value
		})
		if (!bypassCache) {
			inFlightHelperHealth = pending
			void pending.finally(() => {
				if (inFlightHelperHealth === pending) {
					inFlightHelperHealth = null
				}
			})
		}
		return pending
	}

	let mcpServer: RosoMcpServer | null = null
	const getMcpServer = (): RosoMcpServer => {
		if (!mcpServer) {
			const addr = server.address()
			const boundPort = typeof addr === 'object' && addr ? addr.port : (options.port ?? 37068)
			const client = createMcpDaemonClient(`http://127.0.0.1:${boundPort}`)
			mcpServer = new RosoMcpServer(client)
		}
		return mcpServer
	}

	const requestListener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const method = req.method ?? 'GET'
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		const path = url.pathname

		if (path === '/mcp') {
			await handleMcpHttpRequest(req, res, getMcpServer())
			return
		}

		const origin = req.headers.origin
		if (!isAllowedOrigin(origin)) {
			sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN' })
			return
		}

		try {
			if (method === 'GET' && path === '/api/live') {
				const [helper, audioIntel] = await Promise.all([
					checkHelperHealth(),
					checkAudioIntelHealth(),
				])
				const mem = process.memoryUsage()
				sendJson(res, 200, {
					status: 'ok',
					service: 'roso-daemon',
					version: webPkg.version,
					workspaceDir: vault.rootDir,
					helper,
					audioIntel,
					cloudSync: syncEngine.getStatus(),
					recentTelemetry,
					liveTranslateStates: orchestrator.listLiveTranslateStates(),
					memory: {
						rssBytes: mem.rss,
						heapUsedBytes: mem.heapUsed,
					},
				})
				return
			}

			if (method === 'GET' && path === '/api/settings') {
				sendJson(res, 200, { settings: getPublicSettings() })
				return
			}

			if (method === 'PUT' && path === '/api/settings') {
				const patch = (await readJsonBody(req)) as UpdateAppSettingsInput
				const prevDir = settings.peek().workspaceRootDir
				const prevPolicy = settings.peek().stt.privacyRoute ?? 'cloud_allowed'
				const prevEnabled = new Set(settings.peek().enabledPlugins)
				const updated = settings.update(patch)
				invalidateHealthCaches()
				const nextPolicy = updated.stt.privacyRoute ?? 'cloud_allowed'
				if (prevPolicy !== 'local_only' && nextPolicy === 'local_only') {
					orchestrator.enforceDestinationPolicyTightening('local_only')
				}
				if (patch.enabledPlugins) {
					const nextEnabled = new Set(updated.enabledPlugins)
					for (const pid of prevEnabled) {
						if (!nextEnabled.has(pid)) {
							await pluginHost.abortMatching({ pluginId: pid })
						}
					}
				}
				if (updated.workspaceRootDir !== prevDir) {
					const oldVaultGen = pluginHost.getVaultGeneration()
					pluginHost.bumpVaultGeneration()
					await pluginHost.abortMatching({ vaultGen: oldVaultGen })
					await orchestrator.closeAll()
					vault.close()
					vault = new WorkspaceVault(updated.workspaceRootDir, {
						localDevice: {
							id: updated.cloudSync.deviceId,
							name: updated.cloudSync.deviceName,
						},
					})
					orchestrator = createOrchestratorForVault(vault)
					syncEngine.attachVault(vault)
				}
				if (patch.cloudSync) {
					vault.setLocalDevice({
						id: updated.cloudSync.deviceId,
						name: updated.cloudSync.deviceName,
					})
					syncEngine.reconfigureScheduler()
					if (updated.cloudSync.enabled && updated.cloudSync.refreshToken) {
						void syncEngine.syncNow().catch(() => {})
					}
				}
				const audioIntel = await checkAudioIntelHealth()
				sendJson(res, 200, {
					settings: getPublicSettings(),
					audioIntel,
					cloudSync: syncEngine.getStatus(),
				})
				return
			}

			if (method === 'POST' && path === '/api/settings/test') {
				const body = (await readJsonBody(req)) as {
					target?:
						'llm' | 'translationLlm' | 'stt' | 'kiwy' | 'audioIntel' | 'liveTranslate' | 'cloudSync'
				}
				if (body.target === 'cloudSync') {
					sendJson(res, 200, await syncEngine.probeConnection())
					return
				}
				if (body.target === 'kiwy') {
					if (options.batchSttProvider?.probeConnection) {
						sendJson(res, 200, await options.batchSttProvider.probeConnection())
						return
					}
					if (useMockEnv || options.sttProvider?.id === 'mock-stt') {
						sendJson(res, 200, {
							ok: true,
							latencyMs: 1,
							message: 'Kiwy 本地批量 STT 模拟就绪 (Mock)',
						})
						return
					}
					const cfg = settings.get().stt
					const provider = new KiwyBatchSttProvider({
						baseUrl: cfg.kiwyBaseUrl,
						model: cfg.kiwyModel,
					})
					sendJson(res, 200, await provider.probeConnection())
					return
				}
				if (body.target === 'liveTranslate') {
					if (useMockEnv || options.sttProvider?.id === 'mock-stt') {
						sendJson(res, 200, {
							ok: true,
							latencyMs: 12,
							message: 'Gemini 4 Live Translate 模拟就绪 (Mock)',
						})
						return
					}
					const cfg = settings.get().liveTranslate
					const auth = settings.resolveLiveTranslateAuth()
					const result = await probeGeminiLiveTranslate({
						baseUrl: cfg.baseUrl,
						apiKey: auth.apiKey,
						profile: cfg.profile,
						targetLanguage: cfg.targetLanguage,
						voiceName: cfg.voiceName,
					})
					sendJson(res, 200, result)
					return
				}
				if (body.target === 'audioIntel') {
					const t0 = performance.now()
					const health = await checkAudioIntelHealth({ force: true })
					const latencyMs = Math.round(performance.now() - t0)
					sendJson(res, 200, {
						ok: health.reachable,
						latencyMs,
						message: health.reachable
							? `Kiwy 声纹分离就绪 (${health.diarization.model} · ${health.diarization.vramMb} MB)`
							: health.error || 'Kiwy 本地网关未运行',
						health,
					})
					return
				}
				if (body.target === 'stt') {
					const provider = getSttProvider()
					const result = provider.probeConnection
						? await provider.probeConnection()
						: { ok: true, latencyMs: 1, message: `${provider.id} ready` }
					sendJson(res, 200, result)
					return
				}
				const provider =
					body.target === 'translationLlm' ? getTranslationLlmProvider() : getLlmProvider()
				const result = provider.probeConnection
					? await provider.probeConnection()
					: { ok: true, latencyMs: 1, message: `${provider.id} ready` }
				sendJson(res, 200, result)
				return
			}

			if (method === 'GET' && path === '/api/sync/status') {
				sendJson(res, 200, { status: syncEngine.getStatus() })
				return
			}

			if (method === 'GET' && path === '/api/sync/overview') {
				const overview = await syncEngine.getOverview()
				sendJson(res, 200, overview)
				return
			}

			if (method === 'GET' && path === '/api/sync/auth/start') {
				const requestedOrigin = (url.searchParams.get('origin') ?? '').trim()
				const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
					.split(',')[0]
					?.trim()
				const forwardedHost = String(req.headers['x-forwarded-host'] ?? '')
					.split(',')[0]
					?.trim()
				const fallbackOrigin = forwardedHost
					? `${forwardedProto || 'https'}://${forwardedHost}`
					: `http://${req.headers.host || '127.0.0.1:37068'}`
				const callbackOrigin =
					requestedOrigin && isAllowedOrigin(requestedOrigin) ? requestedOrigin : fallbackOrigin
				if (!isAllowedOrigin(callbackOrigin)) {
					sendJson(res, 403, { error: 'FORBIDDEN_CALLBACK_ORIGIN' })
					return
				}
				const returnTo = url.searchParams.get('returnTo') ?? '/?view=sync&sync=connected'
				const endpoint = url.searchParams.get('endpoint') ?? undefined
				const { loginUrl } = syncEngine.startLogin({ callbackOrigin, returnTo, endpoint })
				res.writeHead(302, {
					Location: loginUrl,
					'Cache-Control': 'no-store',
				})
				res.end()
				return
			}

			if (method === 'GET' && path === '/api/sync/auth/callback') {
				const code = (url.searchParams.get('code') ?? '').trim()
				const state = (url.searchParams.get('state') ?? '').trim()
				try {
					if (!code || !state) {
						throw new Error('缺少授权参数')
					}
					const out = await syncEngine.completeLoginCallback({ code, state })
					res.writeHead(302, {
						Location: out.returnTo,
						'Cache-Control': 'no-store',
					})
					res.end()
				} catch (err) {
					const msg = err instanceof Error ? err.message : '登录失败'
					res.writeHead(302, {
						Location: `/?view=sync&sync=error&message=${encodeURIComponent(msg)}`,
						'Cache-Control': 'no-store',
					})
					res.end()
				}
				return
			}

			if (method === 'POST' && path === '/api/sync/now') {
				const status = await syncEngine.syncNow()
				sendJson(res, 200, { status })
				return
			}

			if (method === 'POST' && path === '/api/sync/logout') {
				const body = (await readJsonBody(req)) as { revokeRemote?: boolean }
				const status = await syncEngine.logout({ revokeRemote: body.revokeRemote })
				sendJson(res, 200, { status, settings: getPublicSettings() })
				return
			}

			if (method === 'GET' && path === '/api/sync/devices') {
				const devices = await syncEngine.listDevices()
				sendJson(res, 200, { devices })
				return
			}

			const revokeDeviceMatch = path.match(/^\/api\/sync\/devices\/([^/]+)\/revoke$/)
			if (method === 'POST' && revokeDeviceMatch?.[1]) {
				const targetDeviceId = decodeURIComponent(revokeDeviceMatch[1])
				await syncEngine.revokeDevice(targetDeviceId)
				const connected = syncEngine.getStatus().connected
				const devices = connected ? await syncEngine.listDevices().catch(() => []) : []
				sendJson(res, 200, {
					ok: true,
					status: syncEngine.getStatus(),
					settings: getPublicSettings(),
					devices,
				})
				return
			}

			if (method === 'GET' && path === '/api/glossary') {
				sendJson(res, 200, { terms: vault.getGlossary() })
				return
			}

			if (method === 'POST' && path === '/api/glossary/terms') {
				const parsed = GlossaryTermsAddSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_GLOSSARY_TERMS', issues: parsed.error.issues })
					return
				}
				const result = vault.addGlossaryTerms(parsed.data.terms)
				sendJson(res, 200, result)
				return
			}

			if (method === 'PUT' && path === '/api/glossary') {
				const body = (await readJsonBody(req)) as { terms?: unknown }
				const terms = Array.isArray(body.terms) ? body.terms.map(String) : []
				sendJson(res, 200, { terms: vault.setGlossary(terms) })
				return
			}

			if (method === 'POST' && path === '/api/workspace/rebuild') {
				const out = vault.rebuildIndexFromFiles()
				sendJson(res, 200, { ok: true, ...out })
				return
			}

			if (method === 'POST' && path === '/api/helper/open-permissions') {
				try {
					const hRes = await fetch(`${helperHttpUrl}/open-permissions`, {
						method: 'POST',
						signal: AbortSignal.timeout(1500),
					})
					sendJson(res, hRes.ok ? 200 : 502, { ok: hRes.ok })
				} catch {
					sendJson(res, 200, { ok: false, message: 'macOS 音频桥未启动' })
				}
				return
			}

			if (method === 'GET' && path === '/api/tags') {
				sendJson(res, 200, { tags: vault.listTags() })
				return
			}

			if (method === 'POST' && path === '/api/tags') {
				const parsed = CreateTagSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_TAG', issues: parsed.error.issues })
					return
				}
				const tag = vault.createTag(parsed.data)
				const tags = vault.listTags()
				broadcast({ type: 'tags_updated', tags })
				sendJson(res, 201, { tag, tags })
				return
			}

			if (method === 'POST' && path === '/api/tags/reorder') {
				const parsed = ReorderTagsSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_TAG_ORDER', issues: parsed.error.issues })
					return
				}
				const tags = vault.reorderTags(parsed.data.ids)
				broadcast({ type: 'tags_updated', tags })
				sendJson(res, 200, { tags })
				return
			}

			const tagItemMatch = path.match(/^\/api\/tags\/([^/]+)$/)
			if (method === 'PATCH' && tagItemMatch?.[1]) {
				const parsed = UpdateTagSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_TAG', issues: parsed.error.issues })
					return
				}
				const tagId = decodeURIComponent(tagItemMatch[1])
				try {
					const updated = vault.updateTag(tagId, parsed.data)
					if (!updated) {
						sendJson(res, 404, { error: 'NOT_FOUND' })
						return
					}
					const tags = vault.listTags()
					broadcast({ type: 'tags_updated', tags })
					sendJson(res, 200, { tag: updated, tags })
				} catch (err) {
					sendJson(res, 400, { error: (err as Error).message })
				}
				return
			}

			if (method === 'DELETE' && tagItemMatch?.[1]) {
				const tagId = decodeURIComponent(tagItemMatch[1])
				vault.deleteTag(tagId)
				const tags = vault.listTags()
				broadcast({ type: 'tags_updated', tags })
				sendJson(res, 200, { ok: true, tags })
				return
			}

			if (method === 'GET' && path === '/api/series') {
				sendJson(res, 200, { series: vault.listSeries() })
				return
			}

			if (method === 'POST' && path === '/api/series') {
				const parsed = CreateSeriesSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_SERIES', issues: parsed.error.issues })
					return
				}
				const seriesItem = vault.createSeries(parsed.data)
				const series = vault.listSeries()
				broadcast({ type: 'series_updated', series })
				sendJson(res, 201, { seriesItem, series })
				return
			}

			const seriesMergeMatch = path.match(/^\/api\/series\/([^/]+)\/merge$/)
			if (method === 'POST' && seriesMergeMatch?.[1]) {
				const sourceSeriesId = decodeURIComponent(seriesMergeMatch[1])
				const body = (await readJsonBody(req)) as Record<string, unknown>
				const targetSeriesId =
					typeof body?.targetSeriesId === 'string' ? body.targetSeriesId.trim() : ''
				if (!targetSeriesId) {
					sendJson(res, 400, { error: 'INVALID_SERIES_MERGE', message: 'targetSeriesId required' })
					return
				}
				const result = vault.mergeSeries(sourceSeriesId, targetSeriesId)
				const series = vault.listSeries()
				broadcast({ type: 'series_updated', series })
				for (const meetingId of result.movedMeetingIds) {
					const summary = vault.getMeetingSummary(meetingId)
					if (summary) {
						const lifecycle = orchestrator.getMeetingLifecycle(meetingId, { summary })
						broadcast({
							type: 'meeting_status',
							meeting: lifecycle ? { ...summary, lifecycle } : summary,
						})
					}
				}
				sendJson(res, 200, {
					ok: true,
					target: result.target,
					movedCount: result.movedMeetingIds.length,
					movedMeetingIds: result.movedMeetingIds,
					series,
				})
				return
			}

			const seriesItemMatch = path.match(/^\/api\/series\/([^/]+)$/)
			if (method === 'PATCH' && seriesItemMatch?.[1]) {
				const seriesId = decodeURIComponent(seriesItemMatch[1])
				const parsed = UpdateSeriesSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_SERIES_UPDATE', issues: parsed.error.issues })
					return
				}
				const seriesItem = vault.updateSeries(seriesId, parsed.data)
				if (!seriesItem) {
					sendJson(res, 404, { error: 'SERIES_NOT_FOUND' })
					return
				}
				const series = vault.listSeries()
				broadcast({ type: 'series_updated', series })
				sendJson(res, 200, { seriesItem, series })
				return
			}

			if (method === 'DELETE' && seriesItemMatch?.[1]) {
				const seriesId = decodeURIComponent(seriesItemMatch[1])
				const deleted = vault.deleteSeries(seriesId)
				if (!deleted) {
					sendJson(res, 404, { error: 'SERIES_NOT_FOUND' })
					return
				}
				const series = vault.listSeries()
				broadcast({ type: 'series_updated', series })
				sendJson(res, 200, { ok: true, series })
				return
			}

			if (method === 'GET' && path === '/api/people') {
				const q = url.searchParams.get('q') ?? undefined
				const people = vault.listPeople(q)
				sendJson(res, 200, { people, total: people.length })
				return
			}

			if (method === 'POST' && path === '/api/people') {
				const parsed = UpsertPersonSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_PERSON', issues: parsed.error.issues })
					return
				}
				const result = vault.upsertPerson(parsed.data)
				const people = vault.listPeople()
				broadcast({ type: 'people_updated', people })
				sendJson(res, result.created ? 201 : 200, {
					...result,
					people,
				})
				return
			}

			const personAvatarMatch = path.match(/^\/api\/people\/([^/]+)\/avatar$/)
			if (method === 'GET' && personAvatarMatch?.[1]) {
				const personId = decodeURIComponent(personAvatarMatch[1])
				const file = vault.getPersonAvatarFile(personId)
				if (!file) {
					sendJson(res, 404, { error: 'AVATAR_NOT_FOUND' })
					return
				}
				res.writeHead(200, {
					'Content-Type': file.mimeType,
					'Content-Length': file.buffer.byteLength,
					'Cache-Control': 'public, max-age=31536000, immutable',
					'X-Content-Type-Options': 'nosniff',
				})
				res.end(file.buffer)
				return
			}

			const personMergeMatch = path.match(/^\/api\/people\/([^/]+)\/merge$/)
			if (method === 'POST' && personMergeMatch?.[1]) {
				const sourceId = decodeURIComponent(personMergeMatch[1])
				const parsed = MergePersonSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_MERGE', issues: parsed.error.issues })
					return
				}
				const person = vault.mergePeople(sourceId, parsed.data.targetId)
				const people = vault.listPeople()
				broadcast({ type: 'people_updated', people })
				sendJson(res, 200, { person, people })
				return
			}

			const personItemMatch = path.match(/^\/api\/people\/([^/]+)$/)
			if (method === 'GET' && personItemMatch?.[1]) {
				const personId = decodeURIComponent(personItemMatch[1])
				const person = vault.getPerson(personId)
				if (!person) {
					sendJson(res, 404, { error: 'PERSON_NOT_FOUND' })
					return
				}
				sendJson(res, 200, { person })
				return
			}

			if (method === 'PATCH' && personItemMatch?.[1]) {
				const personId = decodeURIComponent(personItemMatch[1])
				const parsed = UpdatePersonSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_PERSON_UPDATE', issues: parsed.error.issues })
					return
				}
				const person = vault.updatePerson(personId, parsed.data)
				if (!person) {
					sendJson(res, 404, { error: 'PERSON_NOT_FOUND' })
					return
				}
				const people = vault.listPeople()
				broadcast({ type: 'people_updated', people })
				sendJson(res, 200, { person, people })
				return
			}

			if (method === 'DELETE' && personItemMatch?.[1]) {
				const personId = decodeURIComponent(personItemMatch[1])
				const deleted = vault.deletePerson(personId)
				if (!deleted) {
					sendJson(res, 404, { error: 'PERSON_NOT_FOUND' })
					return
				}
				const people = vault.listPeople()
				broadcast({ type: 'people_updated', people })
				sendJson(res, 200, { ok: true, people })
				return
			}

			if (method === 'GET' && path === '/api/vault/metrics') {
				sendJson(res, 200, { metrics: vault.vaultMetrics() })
				return
			}

			if (method === 'GET' && path === '/api/stats') {
				const rawRange = url.searchParams.get('range')
				const range: StatsRange =
					rawRange === '7d' || rawRange === '30d' || rawRange === '90d' || rawRange === 'all'
						? rawRange
						: '30d'
				const rawScene = url.searchParams.get('scene')?.trim()
				const scene =
					rawScene && MEETING_SCENES.includes(rawScene as MeetingScene)
						? (rawScene as MeetingScene)
						: null
				sendJson(res, 200, { stats: vault.getWorkspaceUsageStats({ range, scene }) })
				return
			}

			if (method === 'GET' && path === '/api/search') {
				const q = (url.searchParams.get('q') ?? '').trim()
				const rawScope = url.searchParams.get('scope')
				const scope = rawScope === 'meta' || rawScope === 'content' ? rawScope : ('all' as const)
				const rawLimit = url.searchParams.get('limit')
				const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 20
				const hits = vault.searchVault(q, {
					scope,
					limit: Number.isFinite(limit) ? limit : 20,
				})
				sendJson(res, 200, { query: q, scope, total: hits.length, hits })
				return
			}

			if (method === 'GET' && path === '/api/meetings') {
				const query = url.searchParams.get('q') ?? undefined
				const tagId = url.searchParams.get('tag') ?? undefined
				const seriesId = url.searchParams.get('series') ?? undefined
				const rawStatus = url.searchParams.get('status') ?? undefined
				const rawScene = url.searchParams.get('scene') ?? undefined
				const rawSyncStatus = url.searchParams.get('syncStatus') ?? undefined
				const updatedSince = url.searchParams.get('updatedSince') ?? undefined
				const cursor = url.searchParams.get('cursor') ?? undefined
				const scheduledFrom = url.searchParams.get('scheduledFrom') ?? undefined
				const scheduledTo = url.searchParams.get('scheduledTo') ?? undefined
				const createdFrom = url.searchParams.get('createdFrom') ?? undefined
				const createdTo = url.searchParams.get('createdTo') ?? undefined
				const externalKey = url.searchParams.get('externalKey') ?? undefined
				const rawSort = url.searchParams.get('sort')
				const sort =
					rawSort === 'scheduled' || rawSort === 'scheduled_asc'
						? ('scheduled_asc' as const)
						: rawSort === 'updated_asc'
							? ('updated_asc' as const)
							: undefined
				const rawLimit = url.searchParams.get('limit')
				const rawOffset = url.searchParams.get('offset')
				const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined
				const offset = rawOffset ? Number.parseInt(rawOffset, 10) : undefined
				const page = vault.listMeetingsPage({
					query,
					tagId,
					seriesId,
					status: rawStatus as MeetingStatus | undefined,
					scene: rawScene as MeetingScene | undefined,
					syncStatus: rawSyncStatus as
						'synced' | 'unsynced' | 'pending' | 'local' | 'live' | undefined,
					updatedSince,
					cursor,
					scheduledFrom,
					scheduledTo,
					createdFrom,
					createdTo,
					externalKey,
					sort,
					limit: Number.isFinite(limit) ? limit : undefined,
					offset: Number.isFinite(offset) ? offset : undefined,
				})
				sendJson(res, 200, {
					...page,
					meetings: orchestrator.enrichMeetingSummariesWithLifecycle(page.meetings),
				})
				return
			}

			if (
				await handleSubstrateRoute(
					{
						getVault: () => vault,
						getOrchestrator: () => orchestrator,
						getLlmProvider,
						getConfiguredComputeEngines,
						computeRunner,
						broadcast,
						readJsonBody,
						sendJson,
					},
					req,
					res,
					method,
					url,
				)
			) {
				return
			}

			if (method === 'PUT' && path === '/api/meetings/upsert') {
				const parsed = UpsertMeetingSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_MEETING_UPSERT', issues: parsed.error.issues })
					return
				}
				const prevSeriesCount = vault.listSeries().length
				const prevTagCount = vault.listTags().length
				const result = vault.upsertMeetingByExternalKey(parsed.data, {
					isRecordingActive: (s) => orchestrator.isRecordingActive(s.id),
				})
				const nextSeriesList = vault.listSeries()
				if (nextSeriesList.length !== prevSeriesCount) {
					broadcast({ type: 'series_updated', series: nextSeriesList })
				}
				const nextTagList = vault.listTags()
				if (nextTagList.length !== prevTagCount) {
					broadcast({ type: 'tags_updated', tags: nextTagList })
				}
				const lifecycle = orchestrator.getMeetingLifecycle(result.meeting.id, {
					summary: result.meeting,
				})
				const enriched = lifecycle ? { ...result.meeting, lifecycle } : result.meeting
				if (result.created || result.changed) {
					broadcast({ type: 'meeting_status', meeting: enriched })
				}
				if (parsed.data.attendees !== undefined) {
					broadcast({ type: 'people_updated', people: vault.listPeople() })
				}
				sendJson(res, result.created ? 201 : 200, {
					...result,
					meeting: enriched,
				})
				return
			}

			if (method === 'GET' && path === '/api/actions') {
				const rawStatus = url.searchParams.get('status')
				const status =
					rawStatus === 'done' || rawStatus === 'dismissed' || rawStatus === 'all'
						? rawStatus
						: ('open' as const)
				const seriesId = url.searchParams.get('seriesId') ?? undefined
				const owner = url.searchParams.get('owner') ?? undefined
				const updatedSince = url.searchParams.get('updatedSince') ?? undefined
				const rawLimit = url.searchParams.get('limit')
				const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined
				const actions = vault.listAggregatedActions({
					status,
					seriesId,
					owner,
					updatedSince,
					limit: Number.isFinite(limit) ? limit : undefined,
					isNotesReady: ({ meetingId, status: mStatus, notes, rosoProgress }) =>
						orchestrator.isMeetingNotesReady(meetingId, mStatus, notes, rosoProgress),
				})
				sendJson(res, 200, { actions, total: actions.length })
				return
			}

			if (method === 'POST' && path === '/api/meetings') {
				const raw = await readJsonBody(req)
				const parsed = CreateMeetingSchema.safeParse(raw)
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_MEETING_INPUT', issues: parsed.error.issues })
					return
				}
				const defaultTrans = settings.get().translation
				const meeting = vault.createMeeting({
					...parsed.data,
					translation: parsed.data.translation ?? defaultTrans,
				})
				const {
					turns: _t,
					workspace: _w,
					annotations: _a,
					notes: _n,
					pluginRuns: _p,
					hasAudio: _h,
					rosoProgress: _rp,
					lifecycle: _lc,
					...summary
				} = meeting
				broadcast({ type: 'meeting_status', meeting: summary })
				if (parsed.data.attendees !== undefined && parsed.data.attendees.length > 0) {
					broadcast({ type: 'people_updated', people: vault.listPeople() })
				}
				sendJson(res, 201, { meeting })
				return
			}

			const meetingMarkdownMatch = path.match(
				/^\/api\/meetings\/([^/]+)\/markdown\/(context\.md|notes\.md|workspace\.md|transcript\.md)$/,
			)
			if (method === 'GET' && meetingMarkdownMatch?.[1] && meetingMarkdownMatch[2]) {
				const idOrKey = decodeURIComponent(meetingMarkdownMatch[1])
				const doc = meetingMarkdownMatch[2] as
					'context.md' | 'notes.md' | 'workspace.md' | 'transcript.md'
				const result = vault.readMeetingMarkdown(idOrKey, doc)
				if (!result) {
					sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
					return
				}
				sendJson(res, 200, result)
				return
			}

			const meetingUsageMatch = path.match(/^\/api\/meetings\/([^/]+)\/usage$/)
			if (method === 'GET' && meetingUsageMatch?.[1]) {
				const usage = vault.getMeetingUsage(decodeURIComponent(meetingUsageMatch[1]))
				if (!usage) {
					sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
					return
				}
				sendJson(res, 200, { usage })
				return
			}

			const meetingMatch = path.match(/^\/api\/meetings\/([^/]+)$/)
			if (method === 'GET' && meetingMatch?.[1]) {
				const idOrKey = decodeURIComponent(meetingMatch[1])
				const includeParam = url.searchParams.get('include')
				if (includeParam !== null) {
					const allowed = new Set(['meta', 'context', 'notes', 'actions', 'entities', 'transcript'])
					const include = includeParam
						.split(',')
						.map((s) => s.trim())
						.filter(
							(s): s is 'meta' | 'context' | 'notes' | 'actions' | 'entities' | 'transcript' =>
								allowed.has(s),
						)
					const rawTrOffset = url.searchParams.get('transcriptOffset')
					const rawTrLimit = url.searchParams.get('transcriptLimit')
					const transcriptOffset = rawTrOffset ? Number.parseInt(rawTrOffset, 10) : undefined
					const transcriptLimit = rawTrLimit ? Number.parseInt(rawTrLimit, 10) : undefined
					const projected = vault.getMeetingProjected(idOrKey, {
						include,
						transcriptOffset: Number.isFinite(transcriptOffset) ? transcriptOffset : undefined,
						transcriptLimit: Number.isFinite(transcriptLimit) ? transcriptLimit : undefined,
					})
					if (!projected) {
						sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
						return
					}
					const lifecycle = orchestrator.getMeetingLifecycle(projected.meeting.id, {
						summary: projected.meeting,
						notes: projected.meeting.notes,
						rosoProgress: projected.meeting.rosoProgress,
					})
					sendJson(res, 200, {
						...projected,
						meeting: lifecycle ? { ...projected.meeting, lifecycle } : projected.meeting,
					})
					return
				}
				const resolved = vault.resolveMeetingIdOrExternalKey(idOrKey)
				const detail = resolved ? vault.getMeeting(resolved.id) : null
				if (!detail) {
					sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
					return
				}
				const lifecycle = orchestrator.getMeetingLifecycle(detail.id, {
					summary: detail,
					notes: detail.notes,
					rosoProgress: detail.rosoProgress,
				})
				sendJson(res, 200, { meeting: lifecycle ? { ...detail, lifecycle } : detail })
				return
			}
			if (method === 'PATCH' && meetingMatch?.[1]) {
				const idOrKey = decodeURIComponent(meetingMatch[1])
				const parsed = UpdateMeetingSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_MEETING_UPDATE', issues: parsed.error.issues })
					return
				}
				const prevSeriesCount = vault.listSeries().length
				const prevTagCount = vault.listTags().length
				const result = vault.updateMeetingOpenMeta(idOrKey, parsed.data, {
					isRecordingActive: (s) => orchestrator.isRecordingActive(s.id),
				})
				const nextSeriesList = vault.listSeries()
				if (nextSeriesList.length !== prevSeriesCount) {
					broadcast({ type: 'series_updated', series: nextSeriesList })
				}
				const nextTagList = vault.listTags()
				if (nextTagList.length !== prevTagCount) {
					broadcast({ type: 'tags_updated', tags: nextTagList })
				}
				const summary = vault.getMeetingSummary(result.meeting.id)
				const lifecycle = orchestrator.getMeetingLifecycle(result.meeting.id, {
					summary: summary ?? result.meeting,
					notes: result.meeting.notes,
					rosoProgress: result.meeting.rosoProgress,
				})
				const enrichedMeeting = lifecycle ? { ...result.meeting, lifecycle } : result.meeting
				if (result.changed && summary) {
					broadcast({
						type: 'meeting_status',
						meeting: lifecycle ? { ...summary, lifecycle } : summary,
					})
					if (summary.status === 'live') {
						orchestrator.refreshSessionHotwords(result.meeting.id)
						if (
							parsed.data.context !== undefined ||
							parsed.data.attendees !== undefined ||
							parsed.data.agenda !== undefined
						) {
							void orchestrator.extractMeetingHotwords(result.meeting.id).catch(() => {})
						}
					}
				}
				if (parsed.data.attendees !== undefined) {
					broadcast({ type: 'people_updated', people: vault.listPeople() })
				}
				sendJson(res, 200, {
					changed: result.changed,
					skippedFields: result.skippedFields,
					...(result.contextSectionsCount !== undefined
						? { contextSectionsCount: result.contextSectionsCount }
						: {}),
					meeting: enrichedMeeting,
				})
				return
			}
			if (method === 'DELETE' && meetingMatch?.[1]) {
				const id = decodeURIComponent(meetingMatch[1])
				if (!vault.getMeeting(id)) {
					sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
					return
				}
				await pluginHost.abortMatching({ meetingId: id })
				await orchestrator.deleteMeeting(id)
				sendJson(res, 200, { ok: true, meetingId: id })
				return
			}

			const lifecycleMatch = path.match(
				/^\/api\/meetings\/([^/]+)\/(start|pause|resume|end|discard)$/,
			)
			if (method === 'POST' && lifecycleMatch?.[1] && lifecycleMatch[2]) {
				const id = decodeURIComponent(lifecycleMatch[1])
				const action = lifecycleMatch[2]
				if (action === 'discard') {
					await orchestrator.discardMeeting(id)
					sendJson(res, 200, { ok: true, meetingId: id })
					return
				}
				if ((action === 'start' || action === 'resume') && !options.sttProvider && !useMockEnv) {
					const sttCfg = settings.get().stt
					const isLocalOnly =
						sttCfg.privacyRoute === 'local_only' || !vault.isCloudAudioAllowedForMeeting(id)
					if (!isLocalOnly && sttCfg.provider === 'gemini' && !settings.resolveSttAuth().apiKey) {
						sendJson(res, 400, {
							error: 'STT_NOT_CONFIGURED',
							message:
								'尚未配置 Gemini API Key，请先前往「设置 → 语音转录」填写 Key（或检查本机 Magpie 的 Google 配置）。',
						})
						return
					}
					if (!isLocalOnly && sttCfg.provider === 'mai') {
						const maiAuth = settings.resolveMaiAuth()
						if (!isValidLarkyGatewayUrl(maiAuth.baseUrl) || !maiAuth.apiKey) {
							sendJson(res, 400, {
								error: 'STT_NOT_CONFIGURED',
								message:
									'尚未配置合法的 Larky Gateway URL 与 API Key，请先前往「设置 → 语音转录」填写（或检查 ~/.config/larky/keys/roso.env）。',
							})
							return
						}
					}
				}
				const meeting =
					action === 'start'
						? await orchestrator.startMeeting(id)
						: action === 'pause'
							? await orchestrator.pauseMeeting(id)
							: action === 'resume'
								? await orchestrator.resumeMeeting(id)
								: await orchestrator.endMeeting(id, {
										asyncFinalize: url.searchParams.get('async') === '1',
										acknowledgeUnresolved: url.searchParams.get('acknowledgeUnresolved') === '1',
									})
				sendJson(res, 200, { meeting })
				return
			}

			const transMatch = path.match(/^\/api\/meetings\/([^/]+)\/translation$/)
			if (method === 'PUT' && transMatch?.[1]) {
				const id = decodeURIComponent(transMatch[1])
				const parsed = TranslationPatchSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_TRANSLATION_PATCH' })
					return
				}
				const meeting = orchestrator.setTranslation(id, parsed.data)
				sendJson(res, 200, { meeting })
				return
			}

			const liveTransMatch = path.match(/^\/api\/meetings\/([^/]+)\/live-translate$/)
			if (method === 'GET' && liveTransMatch?.[1]) {
				const id = decodeURIComponent(liveTransMatch[1])
				sendJson(res, 200, { state: orchestrator.getLiveTranslateState(id) })
				return
			}
			if (method === 'PUT' && liveTransMatch?.[1]) {
				const id = decodeURIComponent(liveTransMatch[1])
				const parsed = LiveTranslatePatchSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, {
						error: 'INVALID_LIVE_TRANSLATE_PATCH',
						issues: parsed.error.issues,
					})
					return
				}
				if (parsed.data.enabled === true) {
					await checkHelperHealth()
				}
				const state = orchestrator.updateMeetingLiveTranslate(id, parsed.data)
				sendJson(res, 200, { state })
				return
			}

			const liveTransFlushMatch = path.match(/^\/api\/meetings\/([^/]+)\/live-translate\/flush$/)
			if (method === 'POST' && liveTransFlushMatch?.[1]) {
				const id = decodeURIComponent(liveTransFlushMatch[1])
				const state = orchestrator.flushLiveTranslate(id)
				sendJson(res, 200, { state })
				return
			}

			const modeMatch = path.match(/^\/api\/meetings\/([^/]+)\/mode$/)
			if (method === 'PUT' && modeMatch?.[1]) {
				const id = decodeURIComponent(modeMatch[1])
				const parsed = ModePatchSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_MODE_PATCH' })
					return
				}
				const meeting = await orchestrator.setRecordingMode(id, parsed.data.mode)
				sendJson(res, 200, { meeting })
				return
			}

			const keepAliveMatch = path.match(/^\/api\/meetings\/([^/]+)\/keep-alive$/)
			if (method === 'POST' && keepAliveMatch?.[1]) {
				const id = decodeURIComponent(keepAliveMatch[1])
				const ok = orchestrator.keepAliveMeeting(id)
				sendJson(res, 200, { ok })
				return
			}

			const linkAttendeeMatch = path.match(/^\/api\/meetings\/([^/]+)\/attendees\/link$/)
			if (method === 'POST' && linkAttendeeMatch?.[1]) {
				const id = decodeURIComponent(linkAttendeeMatch[1])
				const parsed = LinkMeetingPersonSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_LINK_PERSON', issues: parsed.error.issues })
					return
				}
				const detail = vault.linkPersonToMeeting(id, parsed.data.personId)
				if (!detail) {
					sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
					return
				}
				orchestrator.refreshSessionHotwords(detail.id)
				const summary = vault.getMeetingSummary(detail.id)
				if (summary) {
					const lifecycle = orchestrator.getMeetingLifecycle(detail.id, {
						summary,
						notes: detail.notes,
						rosoProgress: detail.rosoProgress,
					})
					broadcast({
						type: 'meeting_status',
						meeting: lifecycle ? { ...summary, lifecycle } : summary,
					})
				}
				broadcast({ type: 'people_updated', people: vault.listPeople() })
				sendJson(res, 200, { meeting: detail })
				return
			}

			const speakerOverrideMatch = path.match(/^\/api\/meetings\/([^/]+)\/speaker-override$/)
			if (method === 'POST' && speakerOverrideMatch?.[1]) {
				const id = decodeURIComponent(speakerOverrideMatch[1])
				const parsed = SpeakerOverrideSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, {
						error: 'INVALID_SPEAKER_OVERRIDE',
						issues: parsed.error.issues,
					})
					return
				}
				const result = orchestrator.overrideLiveSpeaker(id, parsed.data)
				const summary = vault.getMeetingSummary(result.meeting.id)
				if (summary) {
					const lifecycle = orchestrator.getMeetingLifecycle(result.meeting.id, {
						summary,
						notes: result.meeting.notes,
						rosoProgress: result.meeting.rosoProgress,
					})
					broadcast({
						type: 'meeting_status',
						meeting: lifecycle ? { ...summary, lifecycle } : summary,
					})
				}
				if (result.matchedPerson) {
					broadcast({ type: 'people_updated', people: vault.listPeople() })
				}
				sendJson(res, 200, result)
				return
			}

			const actionToggleMatch = path.match(/^\/api\/meetings\/([^/]+)\/actions\/([^/]+)\/toggle$/)
			if (method === 'POST' && actionToggleMatch?.[1] && actionToggleMatch[2]) {
				const id = decodeURIComponent(actionToggleMatch[1])
				const actionId = decodeURIComponent(actionToggleMatch[2])
				const meeting = await orchestrator.toggleActionItem(id, actionId)
				sendJson(res, 200, { meeting })
				return
			}

			const actionsBatchMatch = path.match(/^\/api\/meetings\/([^/]+)\/actions$/)
			if (method === 'PATCH' && actionsBatchMatch?.[1]) {
				const id = decodeURIComponent(actionsBatchMatch[1])
				const parsed = BatchActionStatusPatchSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, {
						error: 'INVALID_BATCH_ACTION_STATUS',
						issues: parsed.error.issues,
					})
					return
				}
				const result = await orchestrator.batchSetActionItemsStatus(id, parsed.data)
				sendJson(res, 200, result)
				return
			}

			const actionPatchMatch = path.match(/^\/api\/meetings\/([^/]+)\/actions\/([^/]+)$/)
			if (method === 'PATCH' && actionPatchMatch?.[1] && actionPatchMatch[2]) {
				const id = decodeURIComponent(actionPatchMatch[1])
				const actionId = decodeURIComponent(actionPatchMatch[2])
				const parsed = ActionStatusPatchSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_ACTION_STATUS', issues: parsed.error.issues })
					return
				}
				const result = await orchestrator.setActionItemStatus(id, actionId, parsed.data)
				sendJson(res, 200, result)
				return
			}

			const annMatch = path.match(/^\/api\/meetings\/([^/]+)\/annotations$/)
			if (method === 'POST' && annMatch?.[1]) {
				const id = decodeURIComponent(annMatch[1])
				const parsed = AnnotationInputSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_ANNOTATION', issues: parsed.error.issues })
					return
				}
				const annotation = await orchestrator.submitAnnotation({
					meetingId: id,
					...parsed.data,
				})
				sendJson(res, 201, { annotation })
				return
			}

			if (method === 'GET' && path === '/api/vault-ai/threads') {
				const q = url.searchParams.get('q')?.trim() || undefined
				sendJson(res, 200, { threads: orchestrator.listVaultAiThreads(q) })
				return
			}

			if (method === 'POST' && path === '/api/vault-ai/threads') {
				const parsed = CreateVaultAiThreadSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_VAULT_AI_THREAD', issues: parsed.error.issues })
					return
				}
				const thread = orchestrator.createVaultAiThread(parsed.data)
				sendJson(res, 201, { thread })
				return
			}

			const vaultAiMessagesMatch = path.match(/^\/api\/vault-ai\/threads\/([^/]+)\/messages$/)
			if (method === 'POST' && vaultAiMessagesMatch?.[1]) {
				const threadId = decodeURIComponent(vaultAiMessagesMatch[1])
				const parsed = SendVaultAiMessageSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_VAULT_AI_MESSAGE', issues: parsed.error.issues })
					return
				}
				const result = await orchestrator.sendVaultAiMessage({
					threadId,
					...parsed.data,
				})
				sendJson(res, 200, result)
				return
			}

			const vaultAiRegenMatch = path.match(/^\/api\/vault-ai\/threads\/([^/]+)\/regenerate$/)
			if (method === 'POST' && vaultAiRegenMatch?.[1]) {
				const threadId = decodeURIComponent(vaultAiRegenMatch[1])
				const parsed = RegenerateVaultAiMessageSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_VAULT_AI_REGENERATE', issues: parsed.error.issues })
					return
				}
				if (!orchestrator.getVaultAiThread(threadId)) {
					sendJson(res, 404, { error: 'VAULT_AI_THREAD_NOT_FOUND' })
					return
				}
				const result = await orchestrator.regenerateVaultAiMessage(threadId, parsed.data)
				sendJson(res, 200, result)
				return
			}

			const vaultAiThreadMatch = path.match(/^\/api\/vault-ai\/threads\/([^/]+)$/)
			if (vaultAiThreadMatch?.[1]) {
				const threadId = decodeURIComponent(vaultAiThreadMatch[1])
				if (method === 'GET') {
					const thread = orchestrator.getVaultAiThread(threadId)
					if (!thread) {
						sendJson(res, 404, { error: 'VAULT_AI_THREAD_NOT_FOUND' })
						return
					}
					sendJson(res, 200, { thread })
					return
				}
				if (method === 'PATCH') {
					const parsed = UpdateVaultAiThreadSchema.safeParse(await readJsonBody(req))
					if (!parsed.success) {
						sendJson(res, 400, { error: 'INVALID_VAULT_AI_PATCH', issues: parsed.error.issues })
						return
					}
					const thread = orchestrator.updateVaultAiThread(threadId, parsed.data)
					if (!thread) {
						sendJson(res, 404, { error: 'VAULT_AI_THREAD_NOT_FOUND' })
						return
					}
					sendJson(res, 200, { thread })
					return
				}
				if (method === 'DELETE') {
					const ok = orchestrator.deleteVaultAiThread(threadId)
					if (!ok) {
						sendJson(res, 404, { error: 'VAULT_AI_THREAD_NOT_FOUND' })
						return
					}
					sendJson(res, 200, { ok: true })
					return
				}
			}

			const retranscribePreviewMatch = path.match(
				/^\/api\/meetings\/([^/]+)\/turns\/([^/]+)\/retranscribe\/preview$/,
			)
			if (method === 'POST' && retranscribePreviewMatch?.[1] && retranscribePreviewMatch[2]) {
				const id = decodeURIComponent(retranscribePreviewMatch[1])
				const turnId = decodeURIComponent(retranscribePreviewMatch[2])
				const result = await orchestrator.previewLocalizedAsrTake(id, turnId)
				if (!result.ok) {
					const status =
						result.error === 'MEETING_NOT_FOUND' || result.error === 'ROW_NOT_FOUND'
							? 404
							: result.error === 'RECORDING_ACTIVE' ||
								  result.error === 'FENCED_TURN_PROTECTED' ||
								  result.error === 'PROTECTED_ROW'
								? 409
								: result.error === 'STT_UNAVAILABLE'
									? 503
									: 422
					sendJson(res, status, result)
					return
				}
				sendJson(res, 200, result)
				return
			}

			const retranscribeApplyMatch = path.match(
				/^\/api\/meetings\/([^/]+)\/turns\/([^/]+)\/retranscribe\/apply$/,
			)
			if (method === 'POST' && retranscribeApplyMatch?.[1] && retranscribeApplyMatch[2]) {
				const id = decodeURIComponent(retranscribeApplyMatch[1])
				const turnId = decodeURIComponent(retranscribeApplyMatch[2])
				const parsed = ApplyLocalizedAsrTakeSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, {
						error: 'INVALID_RETRANSCRIBE_APPLY',
						issues: parsed.error.issues,
					})
					return
				}
				const result = await orchestrator.applyLocalizedAsrTake(id, {
					...parsed.data,
					turnId,
				})
				sendJson(res, 200, result)
				return
			}

			const regenMatch = path.match(/^\/api\/meetings\/([^/]+)\/regenerate-notes$/)
			if (method === 'POST' && regenMatch?.[1]) {
				const id = decodeURIComponent(regenMatch[1])
				const body = (await readJsonBody(req)) as { focus?: unknown }
				const focus = typeof body.focus === 'string' ? body.focus.trim() : undefined
				const meeting = await orchestrator.regeneratePostMeetingNotes(id, focus)
				sendJson(res, 200, { meeting })
				return
			}

			const copilotMatch = path.match(/^\/api\/meetings\/([^/]+)\/copilot$/)
			if (method === 'POST' && copilotMatch?.[1]) {
				const id = decodeURIComponent(copilotMatch[1])
				const body = (await readJsonBody(req)) as { question?: unknown; history?: unknown }
				const question = typeof body.question === 'string' ? body.question.trim() : ''
				if (!question) {
					sendJson(res, 400, { error: 'EMPTY_QUESTION' })
					return
				}
				const history = Array.isArray(body.history)
					? body.history
							.filter(
								(m): m is { role: 'user' | 'ai'; text: string } =>
									typeof m === 'object' &&
									m !== null &&
									((m as { role?: unknown }).role === 'user' ||
										(m as { role?: unknown }).role === 'ai') &&
									typeof (m as { text?: unknown }).text === 'string',
							)
							.slice(-12)
							.map((m) => ({ role: m.role, text: m.text.trim().slice(0, 2000) }))
							.filter((m) => m.text.length > 0)
					: undefined
				const answer = await orchestrator.askCopilot(id, question, history)
				sendJson(res, 200, { answer })
				return
			}

			const ingestMatch = path.match(/^\/api\/meetings\/([^/]+)\/ingest-pcm$/)
			if (method === 'POST' && ingestMatch?.[1]) {
				const id = decodeURIComponent(ingestMatch[1])
				const parsed = IngestPcmSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_PCM_FRAME' })
					return
				}
				const pcm = decodeBase64Pcm16(parsed.data.pcmBase64)
				orchestrator.ingestPcmFrame(id, parsed.data.track, pcm)
				sendJson(res, 200, { ok: true, samples: pcm.length })
				return
			}

			const audioMatch = path.match(/^\/api\/meetings\/([^/]+)\/audio\/(mic|remote)$/)
			if (method === 'GET' && audioMatch?.[1] && audioMatch[2]) {
				const id = decodeURIComponent(audioMatch[1])
				const track = audioMatch[2] as AudioTrack
				const detail = vault.getMeeting(id)
				if (!detail) {
					sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
					return
				}
				const resolved = await syncEngine.ensureAudioAvailable(id, track)
				if (!resolved) {
					sendJson(res, 404, { error: 'AUDIO_NOT_FOUND' })
					return
				}
				serveAudioFile(resolved.filePath, req, res, resolved.mimeType)
				return
			}

			if (method === 'GET' && path === '/api/plugins') {
				const enabledSet = new Set(settings.get().enabledPlugins)
				const plugins = pluginHost.discover(vault).map((p) => ({
					...p.manifest,
					source: p.source,
					enabled: enabledSet.has(p.manifest.id),
				}))
				sendJson(res, 200, {
					plugins,
					runs: vault.listPluginRuns(),
				})
				return
			}

			const pluginRunCancelMatch = path.match(/^\/api\/plugins\/runs\/([^/]+)\/cancel$/)
			if (method === 'POST' && pluginRunCancelMatch?.[1]) {
				const runId = decodeURIComponent(pluginRunCancelMatch[1])
				const cancelled = pluginHost.cancelRun(runId)
				const existing = vault.getPluginRun(runId)
				sendJson(res, 200, { ok: true, cancelled, run: existing })
				return
			}

			const pluginRunStatusMatch = path.match(/^\/api\/plugins\/runs\/([^/]+)$/)
			if (method === 'GET' && pluginRunStatusMatch?.[1]) {
				const runId = decodeURIComponent(pluginRunStatusMatch[1])
				const run = vault.getPluginRun(runId)
				if (!run) {
					sendJson(res, 404, { error: 'PLUGIN_RUN_NOT_FOUND' })
					return
				}
				sendJson(res, 200, { run })
				return
			}

			const pluginRunMatch = path.match(/^\/api\/plugins\/([^/]+)\/run$/)
			if (method === 'POST' && pluginRunMatch?.[1]) {
				const pluginId = decodeURIComponent(pluginRunMatch[1])
				const parsed = PluginRunInputSchema.safeParse(await readJsonBody(req))
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_PLUGIN_RUN', issues: parsed.error.issues })
					return
				}
				if (pluginId === 'meeting-whiteboard') {
					const discovered = pluginHost
						.discover(vault)
						.find((p) => p.manifest.id === 'meeting-whiteboard')
					if (discovered?.source !== 'builtin') {
						sendJson(res, 403, { error: 'UNTRUSTED_PLUGIN' })
						return
					}
					if (!settings.get().enabledPlugins.includes('meeting-whiteboard')) {
						sendJson(res, 403, { error: 'PLUGIN_DISABLED' })
						return
					}
					if (
						parsed.data.commandId !== 'generate-whiteboard' ||
						parsed.data.scope !== 'meeting' ||
						parsed.data.meetingIds.length !== 1
					) {
						sendJson(res, 400, { error: 'INVALID_WHITEBOARD_COMMAND' })
						return
					}
					const targetId = parsed.data.meetingIds[0]
					const targetDetail = targetId ? vault.getMeeting(targetId) : null
					if (!targetDetail) {
						sendJson(res, 404, { error: 'MEETING_NOT_FOUND' })
						return
					}
					const recordingActive = orchestrator.isRecordingActive(targetDetail.id)
					const hasUsableContent =
						targetDetail.turns.length > 0 ||
						Boolean(targetDetail.notes.overview.trim()) ||
						targetDetail.notes.decisions.length > 0 ||
						targetDetail.notes.actions.length > 0 ||
						targetDetail.workspace.timelineNodes.length > 0
					if (recordingActive || !hasUsableContent) {
						sendJson(res, 409, {
							error: 'MEETING_NOT_READY',
							message: recordingActive
								? '请等待会议录制与收尾完成后再生成逻辑白板。'
								: '会议暂无可用的转录或纪要内容，无法生成逻辑白板。',
						})
						return
					}
				}
				if (parsed.data.async) {
					const { initialRun, done } = pluginHost.startPluginRunAsync({
						vault,
						llm: getLlmProvider(),
						fastLlm: getTranslationLlmProvider(),
						enabledPlugins: settings.get().enabledPlugins,
						pluginId,
						commandId: parsed.data.commandId,
						scope: parsed.data.scope,
						meetingIds: parsed.data.meetingIds,
						inputs: parsed.data.inputs,
					})
					void done.catch(() => {})
					sendJson(res, 202, { run: initialRun })
					return
				}
				const run = await pluginHost.runPlugin({
					vault,
					llm: getLlmProvider(),
					fastLlm: getTranslationLlmProvider(),
					enabledPlugins: settings.get().enabledPlugins,
					pluginId,
					commandId: parsed.data.commandId,
					scope: parsed.data.scope,
					meetingIds: parsed.data.meetingIds,
					inputs: parsed.data.inputs,
				})
				sendJson(res, 200, { run })
				return
			}

			const whiteboardPreviewMatch = path.match(
				/^\/api\/meetings\/([^/]+)\/whiteboard\/([^/]+)\/preview\.svg$/,
			)
			if (method === 'GET' && whiteboardPreviewMatch?.[1] && whiteboardPreviewMatch[2]) {
				const meetingId = decodeURIComponent(whiteboardPreviewMatch[1])
				const runId = decodeURIComponent(whiteboardPreviewMatch[2])
				if (!settings.get().enabledPlugins.includes('meeting-whiteboard')) {
					sendJson(res, 403, { error: 'PLUGIN_DISABLED' })
					return
				}
				const run = vault.getPluginRun(runId)
				const detail = vault.getMeetingSummary(meetingId)
				if (
					!run ||
					!detail ||
					run.pluginId !== 'meeting-whiteboard' ||
					run.scope !== 'meeting' ||
					run.status !== 'succeeded' ||
					run.meetingIds.length !== 1 ||
					run.meetingIds[0] !== meetingId
				) {
					sendJson(res, 404, { error: 'WHITEBOARD_NOT_FOUND' })
					return
				}
				const viewerRes = run.results.find((r) => r.kind === 'viewer')
				if (
					viewerRes?.kind !== 'viewer' ||
					viewerRes.viewerId !== WHITEBOARD_VIEWER_ID ||
					viewerRes.schemaVersion !== WHITEBOARD_SCHEMA_VERSION
				) {
					sendJson(res, 404, { error: 'WHITEBOARD_NOT_FOUND' })
					return
				}
				const runDir = join(
					vault.meetingDir(detail.dirName),
					'artifacts',
					'meeting-whiteboard',
					run.runId,
				)
				const previewPath = resolveSafeArtifactPath(runDir, 'preview.svg')
				let svgText = ''
				if (existsSync(previewPath) && !lstatSync(previewPath).isSymbolicLink()) {
					const st = statSync(previewPath)
					if (st.isFile() && st.size <= 512 * 1024) {
						svgText = readFileSync(previewPath, 'utf8')
					}
				}
				if (!svgText) {
					const dataPath = resolveSafeArtifactPath(runDir, 'whiteboard.json')
					if (!existsSync(dataPath) || lstatSync(dataPath).isSymbolicLink()) {
						sendJson(res, 404, { error: 'WHITEBOARD_ARTIFACT_MISSING' })
						return
					}
					let rawObj: unknown
					try {
						rawObj = JSON.parse(readFileSync(dataPath, 'utf8'))
					} catch {
						sendJson(res, 500, { error: 'WHITEBOARD_ARTIFACT_CORRUPTED' })
						return
					}
					const parsedArt = WhiteboardArtifactSchema.safeParse(rawObj)
					if (!parsedArt.success) {
						sendJson(res, 500, { error: 'WHITEBOARD_ARTIFACT_CORRUPTED' })
						return
					}
					svgText = renderWhiteboardPreviewSvg(parsedArt.data.board)
				}
				res.writeHead(200, {
					'Content-Type': 'image/svg+xml; charset=utf-8',
					'X-Content-Type-Options': 'nosniff',
					'Cache-Control': 'no-store',
					'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
				})
				res.end(svgText)
				return
			}

			const whiteboardDataMatch = path.match(/^\/api\/meetings\/([^/]+)\/whiteboard\/([^/]+)$/)
			if (method === 'GET' && whiteboardDataMatch?.[1] && whiteboardDataMatch[2]) {
				const meetingId = decodeURIComponent(whiteboardDataMatch[1])
				const runId = decodeURIComponent(whiteboardDataMatch[2])
				if (!settings.get().enabledPlugins.includes('meeting-whiteboard')) {
					sendJson(res, 403, { error: 'PLUGIN_DISABLED' })
					return
				}
				const run = vault.getPluginRun(runId)
				const detail = vault.getMeetingSummary(meetingId)
				if (
					!run ||
					!detail ||
					run.pluginId !== 'meeting-whiteboard' ||
					run.scope !== 'meeting' ||
					run.status !== 'succeeded' ||
					run.meetingIds.length !== 1 ||
					run.meetingIds[0] !== meetingId
				) {
					sendJson(res, 404, { error: 'WHITEBOARD_NOT_FOUND' })
					return
				}
				const viewerRes = run.results.find((r) => r.kind === 'viewer')
				if (
					viewerRes?.kind !== 'viewer' ||
					viewerRes.viewerId !== WHITEBOARD_VIEWER_ID ||
					viewerRes.schemaVersion !== WHITEBOARD_SCHEMA_VERSION
				) {
					sendJson(res, 404, { error: 'WHITEBOARD_NOT_FOUND' })
					return
				}
				const runDir = join(
					vault.meetingDir(detail.dirName),
					'artifacts',
					'meeting-whiteboard',
					run.runId,
				)
				const dataPath = resolveSafeArtifactPath(runDir, 'whiteboard.json')
				if (!existsSync(dataPath) || lstatSync(dataPath).isSymbolicLink()) {
					sendJson(res, 404, { error: 'WHITEBOARD_ARTIFACT_MISSING' })
					return
				}
				const st = statSync(dataPath)
				if (!st.isFile() || st.size > 4 * 1024 * 1024) {
					sendJson(res, 404, { error: 'WHITEBOARD_ARTIFACT_INVALID' })
					return
				}
				const rawBytes = readFileSync(dataPath)
				const actualSha = createHash('sha256').update(rawBytes).digest('hex')
				if (actualSha !== viewerRes.sha256) {
					sendJson(res, 500, { error: 'WHITEBOARD_CHECKSUM_MISMATCH' })
					return
				}
				let rawObj: unknown
				try {
					rawObj = JSON.parse(rawBytes.toString('utf8'))
				} catch {
					sendJson(res, 500, { error: 'WHITEBOARD_ARTIFACT_CORRUPTED' })
					return
				}
				const parsedArt = WhiteboardArtifactSchema.safeParse(rawObj)
				if (
					!parsedArt.success ||
					parsedArt.data.meetingId !== meetingId ||
					parsedArt.data.runId !== runId
				) {
					sendJson(res, 500, { error: 'WHITEBOARD_ARTIFACT_CORRUPTED' })
					return
				}
				res.writeHead(200, {
					'Content-Type': 'application/json; charset=utf-8',
					'X-Content-Type-Options': 'nosniff',
					'Cache-Control': 'no-store',
				})
				res.end(rawBytes)
				return
			}

			if (method === 'GET' && path === '/api/artifacts/download') {
				const relPath = url.searchParams.get('path') ?? ''
				if (!relPath) {
					sendJson(res, 400, { error: 'MISSING_PATH' })
					return
				}
				const fullPath = resolveSafeArtifactPath(vault.rootDir, relPath)
				if (!existsSync(fullPath) || statSync(fullPath).isDirectory()) {
					sendJson(res, 404, { error: 'ARTIFACT_NOT_FOUND' })
					return
				}
				const ext = extname(fullPath)
				const fileName = basename(fullPath)
				const inline = url.searchParams.get('inline') === '1'
				const headers: Record<string, string | number> = {
					'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
					'Content-Length': statSync(fullPath).size,
					'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(fileName)}"`,
				}
				if (inline && ext.toLowerCase() === '.html') {
					headers['Content-Security-Policy'] =
						"sandbox allow-scripts allow-modals; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:"
				}
				res.writeHead(200, headers)
				createReadStream(fullPath).pipe(res)
				return
			}

			if (method === 'POST' && path === '/api/artifacts/reveal') {
				const body = (await readJsonBody(req)) as { path?: unknown }
				const relPath = typeof body.path === 'string' ? body.path : ''
				const fullPath = resolveSafeArtifactPath(vault.rootDir, relPath)
				if (!existsSync(fullPath)) {
					sendJson(res, 404, { error: 'ARTIFACT_NOT_FOUND' })
					return
				}
				sendJson(res, 200, { ok: true, fullPath })
				return
			}

			if (!path.startsWith('/api/') && method === 'GET') {
				if (tryServeStatic(staticDir, path, res)) return
			}

			sendJson(res, 404, { error: 'NOT_FOUND' })
		} catch (err) {
			if (err instanceof OpenPlatformError) {
				sendJson(res, err.statusCode, {
					error: err.code,
					message: err.message,
					...(err instanceof OpenPlatformConflictError && err.currentRevision !== undefined
						? { currentRevision: err.currentRevision }
						: {}),
				})
				return
			}
			if (err instanceof SubstrateValidationError) {
				sendJson(res, err.status, {
					error: err.code,
					message: err.message,
					...(err.currentRevision !== undefined ? { currentRevision: err.currentRevision } : {}),
					...(err.details !== undefined ? { details: err.details } : {}),
				})
				return
			}
			const message = err instanceof Error ? err.message : 'INTERNAL_ERROR'
			const status =
				message.includes('not found') || message.includes('Not found')
					? 404
					: message.includes('traversal') || message.includes('disabled')
						? 403
						: message.includes('sealed') ||
							  message.includes('SyntaxError') ||
							  message.includes('after completion') ||
							  message.includes('cannot be empty') ||
							  message.includes('not configured')
							? 400
							: 500
			sendJson(res, status, { error: message })
		}
	}

	const wss = new WebSocketServer({ noServer: true })
	const wsKeepaliveTimer = setInterval(() => {
		for (const client of wsClients) {
			if (client.readyState === WebSocket.OPEN) {
				client.ping()
			}
		}
		for (const clients of liveTranslateAudioClients.values()) {
			for (const client of clients) {
				if (client.readyState === WebSocket.OPEN) {
					client.ping()
				}
			}
		}
	}, 25_000)
	wsKeepaliveTimer.unref?.()

	const server = createServer(requestListener)
	const webServer =
		options.webPort && options.webPort !== (options.port ?? 37068)
			? createServer(requestListener)
			: null

	const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
		if (!isAllowedOrigin(req.headers.origin)) {
			socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
			socket.destroy()
			return
		}
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		if (url.pathname === '/api/ws/live-translate-audio') {
			const meetingId = (url.searchParams.get('meetingId') ?? '').trim()
			if (!meetingId) {
				socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
				socket.destroy()
				return
			}
			wss.handleUpgrade(req, socket, head, (ws) => {
				let set = liveTranslateAudioClients.get(meetingId)
				if (!set) {
					set = new Set()
					liveTranslateAudioClients.set(meetingId, set)
				}
				set.add(ws)
				ws.on('error', () => {})
				ws.on('close', () => {
					set?.delete(ws)
					if (set && set.size === 0) {
						liveTranslateAudioClients.delete(meetingId)
					}
				})
			})
			return
		}
		if (url.pathname !== '/api/ws') {
			socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
			socket.destroy()
			return
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			wsClients.add(ws)
			for (const prompt of orchestrator.listActiveAutoEndPrompts()) {
				ws.send(JSON.stringify(prompt))
			}
			ws.on('error', () => {})
			ws.on('close', () => wsClients.delete(ws))
		})
	}

	server.on('upgrade', handleUpgrade)
	webServer?.on('upgrade', handleUpgrade)

	return {
		server,
		webServer,
		get vault() {
			return vault
		},
		get settings() {
			return settings
		},
		get orchestrator() {
			return orchestrator
		},
		get syncEngine() {
			return syncEngine
		},
		broadcast,
		async close() {
			syncEngine.close()
			pluginHost.bumpVaultGeneration()
			await pluginHost.drainActiveRuns()
			clearInterval(wsKeepaliveTimer)
			for (const client of wsClients) {
				client.terminate()
			}
			wsClients.clear()
			for (const clients of liveTranslateAudioClients.values()) {
				for (const client of clients) {
					client.terminate()
				}
			}
			liveTranslateAudioClients.clear()
			await orchestrator.closeAll()
			await new Promise<void>((resolveClose) => {
				wss.close(() => {
					const closeHttp = (s: Server | null) =>
						new Promise<void>((done) => {
							if (s?.listening) {
								s.close(() => done())
							} else {
								done()
							}
						})
					void Promise.all([closeHttp(webServer), closeHttp(server)]).then(() => resolveClose())
				})
			})
			vault.close()
			settings.close()
		},
	}
}

const isEntrypoint =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
	const port = Number(process.env.ROSO_DAEMON_PORT ?? 37068)
	const serveWeb = process.env.ROSO_SERVE_WEB === '1'
	const webPort = serveWeb ? Number(process.env.ROSO_WEB_PORT ?? 7068) : undefined
	const host = '127.0.0.1'
	const staticDir = resolve(process.cwd(), 'dist')
	const daemon = createDaemon({ port, webPort, host, useGlobalAppDb: true, staticDir })
	daemon.server.listen(port, host, () => {
		if (!daemon.webServer) {
			console.log(
				`roso daemon listening on http://${host}:${port} (mcp: http://${host}:${port}/mcp, vault: ${daemon.vault.rootDir})`,
			)
		}
	})
	daemon.webServer?.listen(webPort, host, () => {
		console.log(
			`roso listening -> UI: https://roso.dev.hexly.ai (:${webPort}) | Daemon/MCP: http://${host}:${port} (vault: ${daemon.vault.rootDir})`,
		)
	})
	let shuttingDown = false
	const handleSignal = () => {
		if (shuttingDown) return
		shuttingDown = true
		void daemon.close().finally(() => process.exit(0))
	}
	process.on('SIGINT', handleSignal)
	process.on('SIGTERM', handleSignal)
}
