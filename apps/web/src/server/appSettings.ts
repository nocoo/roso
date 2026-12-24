import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	clampLiveTranslateVolume,
	normalizeLiveTranslateLanguage,
	normalizeLiveTranslateOutputRoute,
	normalizeLiveTranslateProfile,
	normalizeLiveTranslateSourceTrack,
	normalizeLiveTranslateVoice,
} from '../shared/liveTranslate.ts'
import type {
	AppSettings,
	AudioDestinationPolicy,
	AudioIntelProfile,
	BatchSttProviderType,
	CloudSyncAudioPolicy,
	LiveTranslateApiKeySource,
	MaiConfigSource,
	ParalinguisticProvider,
	PublicAppSettings,
	SttApiKeySource,
	SttProviderType,
	UiLocale,
} from '../shared/types.ts'
import {
	DEFAULT_GEMINI_API_BASE_URL,
	DEFAULT_GEMINI_BATCH_MODEL,
	DEFAULT_GEMINI_STREAMING_MODEL,
	DEFAULT_KIWY_BASE_URL,
	DEFAULT_KIWY_STT_MODEL,
	DEFAULT_MAI_FAST_MODEL,
	DEFAULT_MAI_STREAMING_DEPLOYMENT,
} from './providers.ts'

const DEFAULT_ENABLED_PLUGINS = ['pptx-deck', 'pdf-report', 'transcript-export', 'weekly-report']
const DEFAULT_GEMINI_BASE_URL = DEFAULT_GEMINI_API_BASE_URL
const LEGACY_GEMINI_STREAMING_MODELS = new Set(['gemini-3.5-transcribe-live'])
const LEGACY_GEMINI_BATCH_MODELS = new Set(['gemini-3.5-transcribe'])
const DEFAULT_DIARIZATION_MODEL = 'diarization/default'
const DEFAULT_AUDIO_JEV_MODEL = 'audio-decision/default'
export const DEFAULT_MAGPIE_PROVIDERS_PATH = join(homedir(), '.config', 'magpie', 'providers.json')
export const DEFAULT_LARKY_ENV_PATH = join(homedir(), '.config', 'larky', 'keys', 'roso.env')
export const DEFAULT_CLOUD_SYNC_ENDPOINT = 'https://roso-sync.worker.hexly.ai'

const VALID_STT_PROVIDERS = new Set<SttProviderType>(['gemini', 'mai', 'mock'])
const VALID_BATCH_STT_PROVIDERS = new Set<BatchSttProviderType>(['auto', 'kiwy'])
const VALID_PRIVACY_ROUTES = new Set<AudioDestinationPolicy>(['cloud_allowed', 'local_only'])
const VALID_CLOUD_SYNC_AUDIO_POLICIES = new Set<CloudSyncAudioPolicy>(['compressed', 'wav', 'off'])

function normalizePrivacyRoute(
	raw: unknown,
	fallback: AudioDestinationPolicy = 'cloud_allowed',
): AudioDestinationPolicy {
	return typeof raw === 'string' && VALID_PRIVACY_ROUTES.has(raw as AudioDestinationPolicy)
		? (raw as AudioDestinationPolicy)
		: fallback
}

function normalizeCloudSyncAudioPolicy(
	raw: unknown,
	fallback: CloudSyncAudioPolicy = 'compressed',
): CloudSyncAudioPolicy {
	return typeof raw === 'string' && VALID_CLOUD_SYNC_AUDIO_POLICIES.has(raw as CloudSyncAudioPolicy)
		? (raw as CloudSyncAudioPolicy)
		: fallback
}

function normalizeSttProvider(raw: unknown, fallback: SttProviderType): SttProviderType {
	return typeof raw === 'string' && VALID_STT_PROVIDERS.has(raw as SttProviderType)
		? (raw as SttProviderType)
		: fallback
}

function normalizeBatchSttProvider(
	raw: unknown,
	fallback: BatchSttProviderType,
): BatchSttProviderType {
	return typeof raw === 'string' && VALID_BATCH_STT_PROVIDERS.has(raw as BatchSttProviderType)
		? (raw as BatchSttProviderType)
		: fallback
}

function normalizeUiLocale(raw: unknown, fallback: UiLocale = 'zh'): UiLocale {
	return raw === 'en' ? 'en' : raw === 'zh' ? 'zh' : fallback
}

const VALID_AUDIO_INTEL_PROFILES = new Set<AudioIntelProfile>(['off', 'diarization', 'full'])

function normalizeAudioIntelProfile(
	raw: unknown,
	fallback: AudioIntelProfile = 'full',
): AudioIntelProfile {
	if (raw === 'lite') return 'diarization'
	return typeof raw === 'string' && VALID_AUDIO_INTEL_PROFILES.has(raw as AudioIntelProfile)
		? (raw as AudioIntelProfile)
		: fallback
}

const VALID_PARALINGUISTIC_PROVIDERS = new Set<ParalinguisticProvider>([
	'decision2',
	'audio_jev',
	'off',
])

function normalizeParalinguisticProvider(
	raw: unknown,
	fallback: ParalinguisticProvider = 'decision2',
): ParalinguisticProvider {
	return typeof raw === 'string' &&
		VALID_PARALINGUISTIC_PROVIDERS.has(raw as ParalinguisticProvider)
		? (raw as ParalinguisticProvider)
		: fallback
}

interface MagpieProviderEntry {
	id?: string
	preset?: string
	key?: string
	off?: boolean
}

export function resolveMagpieGeminiApiKey(
	providersPath?: string | null,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (providersPath === null || env.ROSO_AI_MOCK === '1') return ''
	const targetPath =
		providersPath ?? env.MAGPIE_PROVIDERS_PATH?.trim() ?? DEFAULT_MAGPIE_PROVIDERS_PATH
	if (!targetPath || !existsSync(targetPath)) return ''

	try {
		const raw = JSON.parse(readFileSync(targetPath, 'utf8')) as {
			providers?: MagpieProviderEntry[] | Record<string, MagpieProviderEntry>
		}
		const list: MagpieProviderEntry[] = Array.isArray(raw.providers)
			? raw.providers
			: raw.providers && typeof raw.providers === 'object'
				? Object.values(raw.providers)
				: []
		const match = list.find(
			(entry) =>
				entry &&
				!entry.off &&
				(entry.id === 'google' || entry.preset === 'google') &&
				typeof entry.key === 'string' &&
				entry.key.trim().length > 0,
		)
		return match?.key?.trim() ?? ''
	} catch {
		return ''
	}
}

export function resolveGeminiSttAuth(
	stt: AppSettings['stt'],
	env: NodeJS.ProcessEnv = process.env,
	magpieProvidersPath?: string | null,
): { apiKey: string; source: SttApiKeySource } {
	if (stt.apiKey.trim()) {
		return { apiKey: stt.apiKey.trim(), source: 'custom' }
	}
	const envKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || ''
	if (envKey) {
		return { apiKey: envKey, source: 'env' }
	}
	const magpieKey = resolveMagpieGeminiApiKey(magpieProvidersPath, env)
	if (magpieKey) {
		return { apiKey: magpieKey, source: 'magpie' }
	}
	return { apiKey: '', source: 'none' }
}

export function resolveLiveTranslateAuth(
	liveTranslate: AppSettings['liveTranslate'],
	stt: AppSettings['stt'],
	env: NodeJS.ProcessEnv = process.env,
	magpieProvidersPath?: string | null,
): { apiKey: string; source: LiveTranslateApiKeySource } {
	if (liveTranslate.apiKey.trim()) {
		return { apiKey: liveTranslate.apiKey.trim(), source: 'custom' }
	}
	if (stt.apiKey.trim()) {
		return { apiKey: stt.apiKey.trim(), source: 'stt' }
	}
	const envKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || ''
	if (envKey) {
		return { apiKey: envKey, source: 'env' }
	}
	const magpieKey = resolveMagpieGeminiApiKey(magpieProvidersPath, env)
	if (magpieKey) {
		return { apiKey: magpieKey, source: 'magpie' }
	}
	return { apiKey: '', source: 'none' }
}

export function resolveLarkyEnvFile(
	larkyEnvPath?: string | null,
	env: NodeJS.ProcessEnv = process.env,
): { baseUrl: string; apiKey: string } {
	if (larkyEnvPath === null || env.ROSO_AI_MOCK === '1') {
		return { baseUrl: '', apiKey: '' }
	}
	const targetPath =
		larkyEnvPath ??
		(env.LARKY_ENV_PATH?.trim() ||
			(env.LARKY_CONFIG_DIR?.trim()
				? join(env.LARKY_CONFIG_DIR.trim(), 'keys', 'roso.env')
				: DEFAULT_LARKY_ENV_PATH))
	if (!targetPath || !existsSync(targetPath)) {
		return { baseUrl: '', apiKey: '' }
	}
	try {
		const parsed: Record<string, string> = {}
		for (const rawLine of readFileSync(targetPath, 'utf8').split(/\r?\n/)) {
			const line = rawLine.trim()
			if (!line || line.startsWith('#')) continue
			const eq = line.indexOf('=')
			if (eq <= 0) continue
			const key = line
				.slice(0, eq)
				.replace(/^export\s+/, '')
				.trim()
			let val = line.slice(eq + 1).trim()
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1)
			}
			parsed[key] = val
		}
		return {
			baseUrl: (parsed.LARKY_MAI_BASE_URL?.trim() || '').replace(/\/+$/, ''),
			apiKey: parsed.LARKY_API_KEY?.trim() || '',
		}
	} catch {
		return { baseUrl: '', apiKey: '' }
	}
}

export function resolveLarkyMaiAuth(
	stt: AppSettings['stt'],
	env: NodeJS.ProcessEnv = process.env,
	larkyEnvPath?: string | null,
): {
	baseUrl: string
	apiKey: string
	baseUrlSource: MaiConfigSource
	apiKeySource: MaiConfigSource
} {
	const customUrl = stt.maiBaseUrl.trim().replace(/\/+$/, '')
	const envUrl = (env.LARKY_MAI_BASE_URL?.trim() || '').replace(/\/+$/, '')
	const customKey = stt.maiApiKey.trim()
	const envKey = env.LARKY_API_KEY?.trim() || ''

	const needFile = (!customUrl && !envUrl) || (!customKey && !envKey)
	const fileCfg = needFile ? resolveLarkyEnvFile(larkyEnvPath, env) : { baseUrl: '', apiKey: '' }

	const baseUrl = customUrl || envUrl || fileCfg.baseUrl
	const baseUrlSource: MaiConfigSource = customUrl
		? 'custom'
		: envUrl
			? 'env'
			: fileCfg.baseUrl
				? 'larky'
				: 'none'
	const apiKey = customKey || envKey || fileCfg.apiKey
	const apiKeySource: MaiConfigSource = customKey
		? 'custom'
		: envKey
			? 'env'
			: fileCfg.apiKey
				? 'larky'
				: 'none'

	return { baseUrl, apiKey, baseUrlSource, apiKeySource }
}

export function defaultAppSettings(env: NodeJS.ProcessEnv = process.env): AppSettings {
	const workspaceRootDir = env.ROSO_WORKSPACE_DIR?.trim() || join(homedir(), 'Documents', 'Roso')
	const magpieBaseUrl = (env.MAGPIE_BASE_URL?.trim() || 'http://127.0.0.1:3425/v1').replace(
		/\/+$/,
		'',
	)
	const magpieApiKey = env.MAGPIE_API_KEY ?? 'magpie'
	return {
		workspaceRootDir: resolve(workspaceRootDir.replace(/^~(?=$|\/)/, homedir())),
		theme: 'light',
		locale: normalizeUiLocale(env.ROSO_UI_LOCALE?.trim(), 'zh'),
		llm: {
			baseUrl: magpieBaseUrl,
			model: env.MAGPIE_MODEL?.trim() || 'group/workflow',
			reasoningEffort: 'medium',
			apiKey: magpieApiKey,
		},
		translationLlm: {
			baseUrl: (env.TRANSLATION_BASE_URL?.trim() || magpieBaseUrl).replace(/\/+$/, ''),
			model: env.TRANSLATION_MODEL?.trim() || 'group/coding',
			reasoningEffort: 'low',
			apiKey: env.TRANSLATION_API_KEY ?? magpieApiKey,
		},
		stt: {
			provider:
				env.ROSO_AI_MOCK === '1'
					? 'mock'
					: normalizeSttProvider(env.ROSO_STT_PROVIDER?.trim(), 'gemini'),
			baseUrl: (env.GEMINI_API_BASE_URL?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, ''),
			apiKey: '',
			streamingModel: env.GEMINI_STT_STREAMING_MODEL?.trim() || DEFAULT_GEMINI_STREAMING_MODEL,
			batchModel: env.GEMINI_STT_BATCH_MODEL?.trim() || DEFAULT_GEMINI_BATCH_MODEL,
			maiBaseUrl: '',
			maiApiKey: '',
			maiStreamingDeployment:
				env.LARKY_MAI_STREAMING_DEPLOYMENT?.trim() || DEFAULT_MAI_STREAMING_DEPLOYMENT,
			maiFastModel: env.LARKY_MAI_FAST_MODEL?.trim() || DEFAULT_MAI_FAST_MODEL,
			batchProvider: normalizeBatchSttProvider(env.ROSO_BATCH_STT_PROVIDER?.trim(), 'auto'),
			privacyRoute: normalizePrivacyRoute(env.ROSO_AUDIO_PRIVACY_ROUTE?.trim(), 'cloud_allowed'),
			kiwyBaseUrl: (env.KIWY_BASE_URL?.trim() || DEFAULT_KIWY_BASE_URL).replace(/\/+$/, ''),
			kiwyModel: env.KIWY_STT_MODEL?.trim() || DEFAULT_KIWY_STT_MODEL,
		},
		audioIntel: {
			enabled: env.ROSO_AUDIO_INTEL_ENABLED === '1',
			profile: normalizeAudioIntelProfile(env.ROSO_AUDIO_INTEL_PROFILE, 'full'),
			diarizationModel: env.ROSO_DIARIZATION_MODEL?.trim() || DEFAULT_DIARIZATION_MODEL,
			audioJevModel: env.ROSO_AUDIO_JEV_MODEL?.trim() || DEFAULT_AUDIO_JEV_MODEL,
			paralinguisticProvider: normalizeParalinguisticProvider(
				env.ROSO_PARALINGUISTIC_PROVIDER?.trim(),
				'decision2',
			),
		},
		translation: {
			enabled: false,
			targetLang: 'zh',
			scope: 'auto',
		},
		liveTranslate: {
			enabledByDefault: false,
			baseUrl: (
				env.GEMINI_LIVE_TRANSLATE_BASE_URL?.trim() ||
				env.GEMINI_API_BASE_URL?.trim() ||
				DEFAULT_GEMINI_BASE_URL
			).replace(/\/+$/, ''),
			apiKey: '',
			profile: normalizeLiveTranslateProfile(
				env.GEMINI_LIVE_TRANSLATE_PROFILE?.trim(),
				'gemini-4-live-translate',
			),
			voiceName: normalizeLiveTranslateVoice(env.GEMINI_LIVE_TRANSLATE_VOICE?.trim(), 'Charon'),
			targetLanguage: normalizeLiveTranslateLanguage(
				env.GEMINI_LIVE_TRANSLATE_LANG?.trim(),
				'zh-CN',
			),
			sourceTrack: normalizeLiveTranslateSourceTrack(
				env.GEMINI_LIVE_TRANSLATE_TRACK?.trim(),
				'remote',
			),
			outputRoute: normalizeLiveTranslateOutputRoute(
				env.GEMINI_LIVE_TRANSLATE_OUTPUT?.trim(),
				'auto',
			),
			volume: clampLiveTranslateVolume(
				env.GEMINI_LIVE_TRANSLATE_VOLUME ? Number(env.GEMINI_LIVE_TRANSLATE_VOLUME) : 1,
				1,
			),
			useGlossary: env.GEMINI_LIVE_TRANSLATE_GLOSSARY !== '0',
		},
		cloudSync: {
			enabled: false,
			endpoint: (env.ROSO_CLOUD_SYNC_URL?.trim() || DEFAULT_CLOUD_SYNC_ENDPOINT).replace(
				/\/+$/,
				'',
			),
			deviceId: env.ROSO_DEVICE_ID?.trim() || `dev-${randomUUID()}`,
			deviceName: (
				env.ROSO_DEVICE_NAME?.trim() ||
				hostname().replace(/\.local$/i, '') ||
				'Mac'
			).slice(0, 80),
			userId: '',
			userEmail: '',
			refreshToken: '',
			audioPolicy: normalizeCloudSyncAudioPolicy(env.ROSO_CLOUD_SYNC_AUDIO_POLICY, 'compressed'),
		},
		enabledPlugins: [...DEFAULT_ENABLED_PLUGINS],
	}
}

export interface UpdateAppSettingsInput {
	workspaceRootDir?: string
	theme?: 'light' | 'dark'
	locale?: UiLocale
	llm?: Partial<AppSettings['llm']>
	translationLlm?: Partial<AppSettings['translationLlm']>
	stt?: Partial<AppSettings['stt']>
	audioIntel?: Partial<AppSettings['audioIntel']>
	translation?: Partial<AppSettings['translation']>
	liveTranslate?: Partial<AppSettings['liveTranslate']>
	cloudSync?: Partial<AppSettings['cloudSync']>
	enabledPlugins?: string[]
}

export class AppSettingsStore {
	readonly dbPath: string
	private readonly db: DatabaseSync
	private readonly env: NodeJS.ProcessEnv
	private readonly magpieProvidersPath?: string | null
	private readonly larkyEnvPath?: string | null
	private current: AppSettings

	constructor(
		dbPath?: string,
		env: NodeJS.ProcessEnv = process.env,
		magpieProvidersPath?: string | null,
		larkyEnvPath?: string | null,
	) {
		this.env = env
		this.magpieProvidersPath = magpieProvidersPath
		this.larkyEnvPath = larkyEnvPath
		this.dbPath = dbPath || env.ROSO_APP_DB_PATH?.trim() || join(homedir(), '.roso', 'app.sqlite')
		mkdirSync(dirname(this.dbPath), { recursive: true })
		this.db = new DatabaseSync(this.dbPath)
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;
			PRAGMA busy_timeout = 5000;
		`)
		try {
			chmodSync(this.dbPath, 0o600)
		} catch {
			// Ignore chmod failures on unsupported filesystems
		}

		this.db.exec(`
			CREATE TABLE IF NOT EXISTS app_settings (
				key TEXT PRIMARY KEY,
				value_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
		`)

		const defaults = defaultAppSettings(env)
		const row = this.db
			.prepare('SELECT value_json FROM app_settings WHERE key = ?')
			.get('primary') as { value_json: string } | undefined

		if (row) {
			const saved = JSON.parse(row.value_json) as Partial<AppSettings>
			const savedStt = saved.stt as
				(Partial<AppSettings['stt']> & { provider?: string }) | undefined
			const normalizedProvider = normalizeSttProvider(savedStt?.provider, defaults.stt.provider)
			const rawStreamingModel = savedStt?.streamingModel?.trim()
			const rawBatchModel = savedStt?.batchModel?.trim()
			const upgradedStreaming = Boolean(
				rawStreamingModel && LEGACY_GEMINI_STREAMING_MODELS.has(rawStreamingModel),
			)
			const upgradedBatch = Boolean(rawBatchModel && LEGACY_GEMINI_BATCH_MODELS.has(rawBatchModel))
			const legacyTwoPlugins =
				Array.isArray(saved.enabledPlugins) &&
				saved.enabledPlugins.length === 2 &&
				saved.enabledPlugins.includes('pptx-deck') &&
				saved.enabledPlugins.includes('weekly-report')
			const legacyThreePlugins =
				Array.isArray(saved.enabledPlugins) &&
				saved.enabledPlugins.length === 3 &&
				saved.enabledPlugins.includes('pptx-deck') &&
				saved.enabledPlugins.includes('pdf-report') &&
				saved.enabledPlugins.includes('weekly-report')
			const legacyDefaultPlugins = legacyTwoPlugins || legacyThreePlugins
			this.current = {
				...defaults,
				...saved,
				locale: normalizeUiLocale(saved.locale, defaults.locale),
				llm: { ...defaults.llm, ...saved.llm },
				translationLlm: { ...defaults.translationLlm, ...saved.translationLlm },
				stt: {
					provider: normalizedProvider,
					baseUrl: (savedStt?.baseUrl?.trim() || defaults.stt.baseUrl).replace(/\/+$/, ''),
					apiKey: typeof savedStt?.apiKey === 'string' ? savedStt.apiKey : defaults.stt.apiKey,
					streamingModel:
						!rawStreamingModel || upgradedStreaming
							? defaults.stt.streamingModel
							: rawStreamingModel,
					batchModel: !rawBatchModel || upgradedBatch ? defaults.stt.batchModel : rawBatchModel,
					maiBaseUrl:
						typeof savedStt?.maiBaseUrl === 'string'
							? savedStt.maiBaseUrl.trim().replace(/\/+$/, '')
							: defaults.stt.maiBaseUrl,
					maiApiKey:
						typeof savedStt?.maiApiKey === 'string'
							? savedStt.maiApiKey.trim()
							: defaults.stt.maiApiKey,
					maiStreamingDeployment:
						typeof savedStt?.maiStreamingDeployment === 'string'
							? savedStt.maiStreamingDeployment.trim()
							: defaults.stt.maiStreamingDeployment,
					maiFastModel:
						typeof savedStt?.maiFastModel === 'string'
							? savedStt.maiFastModel.trim()
							: defaults.stt.maiFastModel,
					batchProvider: normalizeBatchSttProvider(
						savedStt?.batchProvider,
						defaults.stt.batchProvider,
					),
					privacyRoute: normalizePrivacyRoute(
						savedStt?.privacyRoute,
						defaults.stt.privacyRoute ?? 'cloud_allowed',
					),
					kiwyBaseUrl: (savedStt?.kiwyBaseUrl?.trim() || defaults.stt.kiwyBaseUrl).replace(
						/\/+$/,
						'',
					),
					kiwyModel: savedStt?.kiwyModel?.trim() || defaults.stt.kiwyModel,
				},
				audioIntel: {
					enabled:
						typeof saved.audioIntel?.enabled === 'boolean'
							? saved.audioIntel.enabled
							: defaults.audioIntel.enabled,
					profile: normalizeAudioIntelProfile(
						saved.audioIntel?.profile,
						defaults.audioIntel.profile,
					),
					diarizationModel:
						saved.audioIntel?.diarizationModel?.trim() || defaults.audioIntel.diarizationModel,
					audioJevModel:
						saved.audioIntel?.audioJevModel?.trim() || defaults.audioIntel.audioJevModel,
					paralinguisticProvider: normalizeParalinguisticProvider(
						saved.audioIntel?.paralinguisticProvider,
						defaults.audioIntel.paralinguisticProvider ?? 'decision2',
					),
				},
				translation: { ...defaults.translation, ...saved.translation },
				liveTranslate: {
					enabledByDefault:
						typeof saved.liveTranslate?.enabledByDefault === 'boolean'
							? saved.liveTranslate.enabledByDefault
							: defaults.liveTranslate.enabledByDefault,
					baseUrl: (saved.liveTranslate?.baseUrl?.trim() || defaults.liveTranslate.baseUrl).replace(
						/\/+$/,
						'',
					),
					apiKey:
						typeof saved.liveTranslate?.apiKey === 'string'
							? saved.liveTranslate.apiKey
							: defaults.liveTranslate.apiKey,
					profile: normalizeLiveTranslateProfile(
						saved.liveTranslate?.profile,
						defaults.liveTranslate.profile,
					),
					voiceName: normalizeLiveTranslateVoice(
						saved.liveTranslate?.voiceName,
						defaults.liveTranslate.voiceName,
					),
					targetLanguage: normalizeLiveTranslateLanguage(
						saved.liveTranslate?.targetLanguage,
						defaults.liveTranslate.targetLanguage,
					),
					sourceTrack: normalizeLiveTranslateSourceTrack(
						saved.liveTranslate?.sourceTrack,
						defaults.liveTranslate.sourceTrack,
					),
					outputRoute: normalizeLiveTranslateOutputRoute(
						saved.liveTranslate?.outputRoute,
						defaults.liveTranslate.outputRoute,
					),
					volume: clampLiveTranslateVolume(
						saved.liveTranslate?.volume,
						defaults.liveTranslate.volume,
					),
					useGlossary:
						typeof saved.liveTranslate?.useGlossary === 'boolean'
							? saved.liveTranslate.useGlossary
							: defaults.liveTranslate.useGlossary,
				},
				cloudSync: {
					enabled:
						typeof saved.cloudSync?.enabled === 'boolean'
							? saved.cloudSync.enabled
							: defaults.cloudSync.enabled,
					endpoint: (saved.cloudSync?.endpoint?.trim() || defaults.cloudSync.endpoint).replace(
						/\/+$/,
						'',
					),
					deviceId: saved.cloudSync?.deviceId?.trim() || defaults.cloudSync.deviceId,
					deviceName: (saved.cloudSync?.deviceName?.trim() || defaults.cloudSync.deviceName).slice(
						0,
						80,
					),
					userId: typeof saved.cloudSync?.userId === 'string' ? saved.cloudSync.userId.trim() : '',
					userEmail:
						typeof saved.cloudSync?.userEmail === 'string' ? saved.cloudSync.userEmail.trim() : '',
					refreshToken:
						typeof saved.cloudSync?.refreshToken === 'string' ? saved.cloudSync.refreshToken : '',
					audioPolicy: normalizeCloudSyncAudioPolicy(
						saved.cloudSync?.audioPolicy,
						defaults.cloudSync.audioPolicy,
					),
				},
				enabledPlugins: legacyDefaultPlugins
					? [...DEFAULT_ENABLED_PLUGINS]
					: (saved.enabledPlugins ?? defaults.enabledPlugins),
			}
			if (
				upgradedStreaming ||
				upgradedBatch ||
				!saved.cloudSync?.deviceId ||
				legacyDefaultPlugins
			) {
				this.persist()
			}
		} else {
			this.current = defaults
			this.persist()
		}
	}

	private persist(): void {
		this.db
			.prepare(
				`INSERT INTO app_settings (key, value_json, updated_at)
				 VALUES ('primary', ?, ?)
				 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
			)
			.run(JSON.stringify(this.current), new Date().toISOString())
	}

	peek(): Readonly<AppSettings> {
		return this.current
	}

	get(): AppSettings {
		return structuredClone(this.current)
	}

	resolveSttAuth(): { apiKey: string; source: SttApiKeySource } {
		return resolveGeminiSttAuth(this.current.stt, this.env, this.magpieProvidersPath)
	}

	resolveMaiAuth(): {
		baseUrl: string
		apiKey: string
		baseUrlSource: MaiConfigSource
		apiKeySource: MaiConfigSource
	} {
		return resolveLarkyMaiAuth(this.current.stt, this.env, this.larkyEnvPath)
	}

	resolveLiveTranslateAuth(): { apiKey: string; source: LiveTranslateApiKeySource } {
		return resolveLiveTranslateAuth(
			this.current.liveTranslate,
			this.current.stt,
			this.env,
			this.magpieProvidersPath,
		)
	}

	getPublic(stats: { meetingCount: number; turnCount: number }): PublicAppSettings {
		const sttAuth = this.resolveSttAuth()
		const maiAuth = this.resolveMaiAuth()
		const liveTranslateAuth = this.resolveLiveTranslateAuth()
		return {
			workspaceRootDir: this.current.workspaceRootDir,
			theme: this.current.theme,
			locale: this.current.locale,
			llm: {
				baseUrl: this.current.llm.baseUrl,
				model: this.current.llm.model,
				reasoningEffort: this.current.llm.reasoningEffort,
				hasApiKey: Boolean(this.current.llm.apiKey.trim()),
			},
			translationLlm: {
				baseUrl: this.current.translationLlm.baseUrl,
				model: this.current.translationLlm.model,
				reasoningEffort: this.current.translationLlm.reasoningEffort,
				hasApiKey: Boolean(this.current.translationLlm.apiKey.trim()),
			},
			stt: {
				provider: this.current.stt.provider,
				baseUrl: this.current.stt.baseUrl,
				hasApiKey: Boolean(sttAuth.apiKey),
				apiKeySource: sttAuth.source,
				streamingModel: this.current.stt.streamingModel,
				batchModel: this.current.stt.batchModel,
				maiBaseUrl: maiAuth.baseUrl,
				hasMaiApiKey: Boolean(maiAuth.apiKey),
				maiApiKeySource: maiAuth.apiKeySource,
				maiStreamingDeployment: this.current.stt.maiStreamingDeployment,
				maiFastModel: this.current.stt.maiFastModel,
				batchProvider: this.current.stt.batchProvider,
				privacyRoute: this.current.stt.privacyRoute ?? 'cloud_allowed',
				kiwyBaseUrl: this.current.stt.kiwyBaseUrl,
				kiwyModel: this.current.stt.kiwyModel,
			},
			audioIntel: { ...this.current.audioIntel },
			translation: { ...this.current.translation },
			liveTranslate: {
				enabledByDefault: this.current.liveTranslate.enabledByDefault,
				baseUrl: this.current.liveTranslate.baseUrl,
				hasApiKey: Boolean(liveTranslateAuth.apiKey),
				apiKeySource: liveTranslateAuth.source,
				profile: this.current.liveTranslate.profile,
				voiceName: this.current.liveTranslate.voiceName,
				targetLanguage: this.current.liveTranslate.targetLanguage,
				sourceTrack: this.current.liveTranslate.sourceTrack,
				outputRoute: this.current.liveTranslate.outputRoute,
				volume: this.current.liveTranslate.volume,
				useGlossary: this.current.liveTranslate.useGlossary,
			},
			cloudSync: {
				enabled: this.current.cloudSync.enabled,
				connected: Boolean(
					this.current.cloudSync.refreshToken.trim() && this.current.cloudSync.userEmail.trim(),
				),
				endpoint: this.current.cloudSync.endpoint,
				deviceId: this.current.cloudSync.deviceId,
				deviceName: this.current.cloudSync.deviceName,
				userEmail: this.current.cloudSync.userEmail,
				audioPolicy: this.current.cloudSync.audioPolicy,
			},
			enabledPlugins: [...this.current.enabledPlugins],
			stats,
		}
	}

	update(patch: UpdateAppSettingsInput): AppSettings {
		const nextRoot = patch.workspaceRootDir?.trim()
			? resolve(patch.workspaceRootDir.trim().replace(/^~(?=$|\/)/, homedir()))
			: this.current.workspaceRootDir

		this.current = {
			...this.current,
			workspaceRootDir: nextRoot,
			theme: patch.theme ?? this.current.theme,
			locale:
				patch.locale !== undefined
					? normalizeUiLocale(patch.locale, this.current.locale)
					: this.current.locale,
			llm: {
				...this.current.llm,
				...patch.llm,
				baseUrl: (patch.llm?.baseUrl?.trim() || this.current.llm.baseUrl).replace(/\/+$/, ''),
				model: patch.llm?.model?.trim() || this.current.llm.model,
				apiKey: patch.llm?.apiKey !== undefined ? patch.llm.apiKey : this.current.llm.apiKey,
			},
			translationLlm: {
				...this.current.translationLlm,
				...patch.translationLlm,
				baseUrl: (
					patch.translationLlm?.baseUrl?.trim() || this.current.translationLlm.baseUrl
				).replace(/\/+$/, ''),
				model: patch.translationLlm?.model?.trim() || this.current.translationLlm.model,
				apiKey:
					patch.translationLlm?.apiKey !== undefined
						? patch.translationLlm.apiKey
						: this.current.translationLlm.apiKey,
			},
			stt: {
				...this.current.stt,
				...patch.stt,
				provider: normalizeSttProvider(patch.stt?.provider, this.current.stt.provider),
				baseUrl: (patch.stt?.baseUrl?.trim() || this.current.stt.baseUrl).replace(/\/+$/, ''),
				apiKey: patch.stt?.apiKey !== undefined ? patch.stt.apiKey : this.current.stt.apiKey,
				streamingModel: patch.stt?.streamingModel?.trim() || this.current.stt.streamingModel,
				batchModel: patch.stt?.batchModel?.trim() || this.current.stt.batchModel,
				maiBaseUrl:
					patch.stt?.maiBaseUrl !== undefined
						? patch.stt.maiBaseUrl.trim().replace(/\/+$/, '')
						: this.current.stt.maiBaseUrl,
				maiApiKey:
					patch.stt?.maiApiKey !== undefined
						? patch.stt.maiApiKey.trim()
						: this.current.stt.maiApiKey,
				maiStreamingDeployment:
					patch.stt?.maiStreamingDeployment !== undefined
						? patch.stt.maiStreamingDeployment.trim()
						: this.current.stt.maiStreamingDeployment,
				maiFastModel:
					patch.stt?.maiFastModel !== undefined
						? patch.stt.maiFastModel.trim()
						: this.current.stt.maiFastModel,
				batchProvider: normalizeBatchSttProvider(
					patch.stt?.batchProvider,
					this.current.stt.batchProvider,
				),
				privacyRoute: normalizePrivacyRoute(
					patch.stt?.privacyRoute,
					this.current.stt.privacyRoute ?? 'cloud_allowed',
				),
				kiwyBaseUrl: (patch.stt?.kiwyBaseUrl?.trim() || this.current.stt.kiwyBaseUrl).replace(
					/\/+$/,
					'',
				),
				kiwyModel: patch.stt?.kiwyModel?.trim() || this.current.stt.kiwyModel,
			},
			audioIntel: {
				enabled:
					typeof patch.audioIntel?.enabled === 'boolean'
						? patch.audioIntel.enabled
						: this.current.audioIntel.enabled,
				profile: normalizeAudioIntelProfile(
					patch.audioIntel?.profile,
					this.current.audioIntel.profile,
				),
				diarizationModel:
					patch.audioIntel?.diarizationModel?.trim() || this.current.audioIntel.diarizationModel,
				audioJevModel:
					patch.audioIntel?.audioJevModel?.trim() || this.current.audioIntel.audioJevModel,
				paralinguisticProvider: normalizeParalinguisticProvider(
					patch.audioIntel?.paralinguisticProvider,
					this.current.audioIntel.paralinguisticProvider ?? 'decision2',
				),
			},
			translation: {
				...this.current.translation,
				...patch.translation,
			},
			liveTranslate: {
				enabledByDefault:
					typeof patch.liveTranslate?.enabledByDefault === 'boolean'
						? patch.liveTranslate.enabledByDefault
						: this.current.liveTranslate.enabledByDefault,
				baseUrl: (
					patch.liveTranslate?.baseUrl?.trim() || this.current.liveTranslate.baseUrl
				).replace(/\/+$/, ''),
				apiKey:
					patch.liveTranslate?.apiKey !== undefined
						? patch.liveTranslate.apiKey
						: this.current.liveTranslate.apiKey,
				profile: normalizeLiveTranslateProfile(
					patch.liveTranslate?.profile,
					this.current.liveTranslate.profile,
				),
				voiceName: normalizeLiveTranslateVoice(
					patch.liveTranslate?.voiceName,
					this.current.liveTranslate.voiceName,
				),
				targetLanguage: normalizeLiveTranslateLanguage(
					patch.liveTranslate?.targetLanguage,
					this.current.liveTranslate.targetLanguage,
				),
				sourceTrack: normalizeLiveTranslateSourceTrack(
					patch.liveTranslate?.sourceTrack,
					this.current.liveTranslate.sourceTrack,
				),
				outputRoute: normalizeLiveTranslateOutputRoute(
					patch.liveTranslate?.outputRoute,
					this.current.liveTranslate.outputRoute,
				),
				volume:
					patch.liveTranslate?.volume !== undefined
						? clampLiveTranslateVolume(
								patch.liveTranslate.volume,
								this.current.liveTranslate.volume,
							)
						: this.current.liveTranslate.volume,
				useGlossary:
					typeof patch.liveTranslate?.useGlossary === 'boolean'
						? patch.liveTranslate.useGlossary
						: this.current.liveTranslate.useGlossary,
			},
			cloudSync: {
				enabled:
					typeof patch.cloudSync?.enabled === 'boolean'
						? patch.cloudSync.enabled
						: this.current.cloudSync.enabled,
				endpoint: (patch.cloudSync?.endpoint?.trim() || this.current.cloudSync.endpoint).replace(
					/\/+$/,
					'',
				),
				deviceId: patch.cloudSync?.deviceId?.trim() || this.current.cloudSync.deviceId,
				deviceName: (
					patch.cloudSync?.deviceName?.trim() || this.current.cloudSync.deviceName
				).slice(0, 80),
				userId:
					patch.cloudSync?.userId !== undefined
						? patch.cloudSync.userId.trim()
						: this.current.cloudSync.userId,
				userEmail:
					patch.cloudSync?.userEmail !== undefined
						? patch.cloudSync.userEmail.trim()
						: this.current.cloudSync.userEmail,
				refreshToken:
					patch.cloudSync?.refreshToken !== undefined
						? patch.cloudSync.refreshToken
						: this.current.cloudSync.refreshToken,
				audioPolicy: normalizeCloudSyncAudioPolicy(
					patch.cloudSync?.audioPolicy,
					this.current.cloudSync.audioPolicy,
				),
			},
			enabledPlugins: patch.enabledPlugins ?? this.current.enabledPlugins,
		}
		this.persist()
		return this.get()
	}

	close(): void {
		this.db.close()
	}
}
