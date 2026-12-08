import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { AppSettingsStore, defaultAppSettings } from './appSettings.ts'

describe('AppSettingsStore (~/.roso/app.sqlite)', () => {
	it('computes clean defaults for empty env and ROSO_AI_MOCK=1', () => {
		const def = defaultAppSettings({})
		assert.equal(def.stt.provider, 'mai')
		assert.equal(def.llm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(def.llm.model, 'group/workflow')
		assert.equal(def.llm.reasoningEffort, 'medium')
		assert.equal(def.translationLlm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(def.translationLlm.model, 'group/coding')
		assert.equal(def.translationLlm.reasoningEffort, 'low')
		assert.equal(def.translationLlm.apiKey, 'magpie')
		assert.equal(def.workspaceRootDir, join(homedir(), 'Documents', 'Roso'))

		const mockDef = defaultAppSettings({
			ROSO_AI_MOCK: '1',
			ROSO_WORKSPACE_DIR: '~/CustomRoso',
			MAGPIE_BASE_URL: 'http://127.0.0.1:3425/v1///',
			MAGPIE_API_KEY: '',
			TRANSLATION_BASE_URL: 'http://127.0.0.1:4555/v1//',
			TRANSLATION_MODEL: 'group/fast-translate',
			TRANSLATION_API_KEY: 'trans-secret',
			AZURE_TENANT_ID: 't-id',
			AZURE_MAI_STREAMING_DEPLOYMENT: 'custom-stream',
			AZURE_MAI_FAST_MODEL: 'custom-fast',
		})
		assert.equal(mockDef.stt.provider, 'mock')
		assert.equal(mockDef.workspaceRootDir, join(homedir(), 'CustomRoso'))
		assert.equal(mockDef.llm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(mockDef.llm.apiKey, '')
		assert.equal(mockDef.translationLlm.baseUrl, 'http://127.0.0.1:4555/v1')
		assert.equal(mockDef.translationLlm.model, 'group/fast-translate')
		assert.equal(mockDef.translationLlm.reasoningEffort, 'low')
		assert.equal(mockDef.translationLlm.apiKey, 'trans-secret')
	})

	it('seeds from env defaults, persists updates across reopens, masks API keys, and backfills legacy rows', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-appsettings-'))
		try {
			const dbPath = join(dir, 'app.sqlite')
			const store = new AppSettingsStore(undefined, {
				ROSO_APP_DB_PATH: dbPath,
				ROSO_WORKSPACE_DIR: join(dir, 'vault'),
				MAGPIE_MODEL: 'group/workflow',
				MAGPIE_API_KEY: 'secret-token',
				AZURE_MAI_HOST: 'demo.services.ai.azure.com',
			})

			const pub = store.getPublic({ meetingCount: 3, turnCount: 42 })
			assert.equal(pub.llm.model, 'group/workflow')
			assert.equal(pub.llm.hasApiKey, true)
			assert.equal('apiKey' in pub.llm, false)
			assert.equal(pub.translationLlm.baseUrl, 'http://127.0.0.1:3425/v1')
			assert.equal(pub.translationLlm.model, 'group/coding')
			assert.equal(pub.translationLlm.reasoningEffort, 'low')
			assert.equal(pub.translationLlm.hasApiKey, true)
			assert.equal('apiKey' in pub.translationLlm, false)
			assert.equal(pub.translation.enabled, false)

			store.update({
				workspaceRootDir: '~/NextVault',
				theme: 'dark',
				llm: { baseUrl: 'http://127.0.0.1:3425/v1/', model: 'group/workflow', apiKey: '' },
				translationLlm: {
					baseUrl: 'http://127.0.0.1:3425/v1/',
					model: 'group/coding-mini',
					reasoningEffort: 'medium',
					apiKey: '',
				},
				stt: {
					maiHost: 'next.services.ai.azure.com',
					streamingDeployment: 'mai-transcribe-2-streaming',
					azureTenantId: 'tenant-1',
				},
				translation: { enabled: true, targetLang: 'en' },
				enabledPlugins: ['pptx-deck'],
			})
			const pubAfter = store.getPublic({ meetingCount: 0, turnCount: 0 })
			assert.equal(pubAfter.llm.hasApiKey, false)
			assert.equal(pubAfter.translationLlm.hasApiKey, false)
			// Empty patch preserves existing values across all fallback branches
			const unchanged = store.update({})
			assert.equal(unchanged.theme, 'dark')
			assert.equal(unchanged.translationLlm.model, 'group/coding-mini')
			assert.equal(unchanged.translationLlm.reasoningEffort, 'medium')
			store.close()

			const reopened = new AppSettingsStore(dbPath, {})
			const loaded = reopened.get()
			assert.equal(loaded.theme, 'dark')
			assert.equal(loaded.workspaceRootDir, join(homedir(), 'NextVault'))
			assert.equal(loaded.llm.apiKey, '')
			assert.equal(loaded.translationLlm.baseUrl, 'http://127.0.0.1:3425/v1')
			assert.equal(loaded.translationLlm.model, 'group/coding-mini')
			assert.equal(loaded.translationLlm.reasoningEffort, 'medium')
			assert.equal(loaded.translationLlm.apiKey, '')
			assert.equal(loaded.stt.maiHost, 'next.services.ai.azure.com')
			assert.equal(loaded.stt.azureTenantId, 'tenant-1')
			assert.equal(loaded.translation.enabled, true)
			assert.deepEqual(loaded.enabledPlugins, ['pptx-deck'])
			reopened.close()

			// Legacy row without translationLlm backfills Magpie group/coding low defaults
			const rawDb = new DatabaseSync(dbPath)
			const { translationLlm: _omitted, ...legacyPayload } = loaded
			rawDb
				.prepare("UPDATE app_settings SET value_json = ? WHERE key = 'primary'")
				.run(JSON.stringify(legacyPayload))
			rawDb.close()

			const migrated = new AppSettingsStore(dbPath, {})
			const backfilled = migrated.get()
			assert.equal(backfilled.translationLlm.baseUrl, 'http://127.0.0.1:3425/v1')
			assert.equal(backfilled.translationLlm.model, 'group/coding')
			assert.equal(backfilled.translationLlm.reasoningEffort, 'low')
			assert.equal(backfilled.translationLlm.apiKey, 'magpie')
			migrated.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
