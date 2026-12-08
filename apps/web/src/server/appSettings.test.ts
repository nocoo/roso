import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { AppSettingsStore, defaultAppSettings } from './appSettings.ts'

describe('AppSettingsStore (~/.roso/app.sqlite)', () => {
	it('computes clean defaults for empty env and ROSO_AI_MOCK=1', () => {
		const def = defaultAppSettings({})
		assert.equal(def.stt.provider, 'mai')
		assert.equal(def.llm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(def.llm.model, 'group/workflow')
		assert.equal(def.workspaceRootDir, join(homedir(), 'Documents', 'Roso'))

		const mockDef = defaultAppSettings({
			ROSO_AI_MOCK: '1',
			ROSO_WORKSPACE_DIR: '~/CustomRoso',
			MAGPIE_BASE_URL: 'http://127.0.0.1:3425/v1///',
			MAGPIE_API_KEY: '',
			AZURE_TENANT_ID: 't-id',
			AZURE_MAI_STREAMING_DEPLOYMENT: 'custom-stream',
			AZURE_MAI_FAST_MODEL: 'custom-fast',
		})
		assert.equal(mockDef.stt.provider, 'mock')
		assert.equal(mockDef.workspaceRootDir, join(homedir(), 'CustomRoso'))
		assert.equal(mockDef.llm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(mockDef.llm.apiKey, '')
	})

	it('seeds from env defaults, persists updates across reopens, and masks API keys', () => {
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
			assert.equal(pub.translation.enabled, false)

			store.update({
				workspaceRootDir: '~/NextVault',
				theme: 'dark',
				llm: { baseUrl: 'http://127.0.0.1:3425/v1/', model: 'group/workflow', apiKey: '' },
				stt: {
					maiHost: 'next.services.ai.azure.com',
					streamingDeployment: 'mai-transcribe-2-streaming',
					azureTenantId: 'tenant-1',
				},
				translation: { enabled: true, targetLang: 'en' },
				enabledPlugins: ['pptx-deck'],
			})
			assert.equal(store.getPublic({ meetingCount: 0, turnCount: 0 }).llm.hasApiKey, false)
			// Empty patch preserves existing values across all fallback branches
			const unchanged = store.update({})
			assert.equal(unchanged.theme, 'dark')
			store.close()

			const reopened = new AppSettingsStore(dbPath, {})
			const loaded = reopened.get()
			assert.equal(loaded.theme, 'dark')
			assert.equal(loaded.workspaceRootDir, join(homedir(), 'NextVault'))
			assert.equal(loaded.llm.apiKey, '')
			assert.equal(loaded.stt.maiHost, 'next.services.ai.azure.com')
			assert.equal(loaded.stt.azureTenantId, 'tenant-1')
			assert.equal(loaded.translation.enabled, true)
			assert.deepEqual(loaded.enabledPlugins, ['pptx-deck'])
			reopened.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
