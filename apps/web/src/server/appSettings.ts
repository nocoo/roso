import { chmodSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AppSettings, PublicAppSettings } from '../shared/types.ts'

const DEFAULT_ENABLED_PLUGINS = ['pptx-deck', 'weekly-report']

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
			provider: env.ROSO_AI_MOCK === '1' ? 'mock' : 'mai',
			maiHost: env.AZURE_MAI_HOST?.trim() || '',
			azureTenantId: env.AZURE_TENANT_ID?.trim() || '',
			streamingDeployment:
				env.AZURE_MAI_STREAMING_DEPLOYMENT?.trim() || 'mai-transcribe-2-streaming',
			fastModel: env.AZURE_MAI_FAST_MODEL?.trim() || 'MAI-Transcribe-2.5',
		},
		translation: {
			enabled: false,
			targetLang: 'zh',
			scope: 'auto',
		},
		enabledPlugins: [...DEFAULT_ENABLED_PLUGINS],
	}
}

export interface UpdateAppSettingsInput {
	workspaceRootDir?: string
	theme?: 'light' | 'dark'
	llm?: Partial<AppSettings['llm']>
	translationLlm?: Partial<AppSettings['translationLlm']>
	stt?: Partial<AppSettings['stt']>
	translation?: Partial<AppSettings['translation']>
	enabledPlugins?: string[]
}

export class AppSettingsStore {
	readonly dbPath: string
	private readonly db: DatabaseSync
	private current: AppSettings

	constructor(dbPath?: string, env: NodeJS.ProcessEnv = process.env) {
		this.dbPath = dbPath || env.ROSO_APP_DB_PATH?.trim() || join(homedir(), '.roso', 'app.sqlite')
		mkdirSync(dirname(this.dbPath), { recursive: true })
		this.db = new DatabaseSync(this.dbPath)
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
			this.current = {
				...defaults,
				...saved,
				llm: { ...defaults.llm, ...saved.llm },
				translationLlm: { ...defaults.translationLlm, ...saved.translationLlm },
				stt: { ...defaults.stt, ...saved.stt },
				translation: { ...defaults.translation, ...saved.translation },
				enabledPlugins: saved.enabledPlugins ?? defaults.enabledPlugins,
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

	get(): AppSettings {
		return structuredClone(this.current)
	}

	getPublic(stats: { meetingCount: number; turnCount: number }): PublicAppSettings {
		return {
			workspaceRootDir: this.current.workspaceRootDir,
			theme: this.current.theme,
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
			stt: { ...this.current.stt },
			translation: { ...this.current.translation },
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
				maiHost:
					patch.stt?.maiHost !== undefined ? patch.stt.maiHost.trim() : this.current.stt.maiHost,
				azureTenantId:
					patch.stt?.azureTenantId !== undefined
						? patch.stt.azureTenantId.trim()
						: this.current.stt.azureTenantId,
			},
			translation: {
				...this.current.translation,
				...patch.translation,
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
