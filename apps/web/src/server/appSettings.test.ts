import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
	AppSettingsStore,
	defaultAppSettings,
	resolveGeminiSttAuth,
	resolveLarkyEnvFile,
	resolveLarkyMaiAuth,
	resolveLiveTranslateAuth,
	resolveMagpieGeminiApiKey,
} from './appSettings.ts'

describe('AppSettingsStore (~/.roso/app.sqlite)', () => {
	it('computes clean defaults for empty env and ROSO_AI_MOCK=1', () => {
		const def = defaultAppSettings({})
		assert.deepEqual(def.enabledPlugins, [
			'pptx-deck',
			'pdf-report',
			'transcript-export',
			'weekly-report',
		])
		assert.equal(def.stt.provider, 'gemini')
		assert.equal(def.stt.baseUrl, 'https://generativelanguage.googleapis.com/v1beta')
		assert.equal(def.stt.streamingModel, 'gemini-transcribe-live-1')
		assert.equal(def.stt.batchModel, 'gemini-transcribe-1')
		assert.equal(def.stt.maiStreamingDeployment, '')
		assert.equal(def.stt.maiFastModel, '')
		assert.equal(def.llm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(def.llm.model, 'group/workflow')
		assert.equal(def.llm.reasoningEffort, 'medium')
		assert.equal(def.translationLlm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(def.translationLlm.model, 'group/coding')
		assert.equal(def.translationLlm.reasoningEffort, 'low')
		assert.equal(def.translationLlm.apiKey, 'magpie')
		assert.equal(def.locale, 'zh')
		assert.equal(def.workspaceRootDir, join(homedir(), 'Documents', 'Roso'))

		const mockDef = defaultAppSettings({
			ROSO_AI_MOCK: '1',
			ROSO_UI_LOCALE: 'en',
			ROSO_WORKSPACE_DIR: '~/CustomRoso',
			MAGPIE_BASE_URL: 'http://127.0.0.1:3425/v1///',
			MAGPIE_API_KEY: '',
			TRANSLATION_BASE_URL: 'http://127.0.0.1:4555/v1//',
			TRANSLATION_MODEL: 'group/fast-translate',
			TRANSLATION_API_KEY: 'trans-secret',
			GEMINI_API_BASE_URL: 'https://proxy.example.com/v1beta///',
			GEMINI_STT_STREAMING_MODEL: 'custom-live',
			GEMINI_STT_BATCH_MODEL: 'custom-batch',
		})
		assert.equal(mockDef.stt.provider, 'mock')
		assert.equal(mockDef.stt.baseUrl, 'https://proxy.example.com/v1beta')
		assert.equal(mockDef.stt.streamingModel, 'custom-live')
		assert.equal(mockDef.stt.batchModel, 'custom-batch')
		assert.equal(mockDef.workspaceRootDir, join(homedir(), 'CustomRoso'))
		assert.equal(mockDef.llm.baseUrl, 'http://127.0.0.1:3425/v1')
		assert.equal(mockDef.llm.apiKey, '')
		assert.equal(mockDef.translationLlm.baseUrl, 'http://127.0.0.1:4555/v1')
		assert.equal(mockDef.translationLlm.model, 'group/fast-translate')
		assert.equal(mockDef.translationLlm.reasoningEffort, 'low')
		assert.equal(mockDef.translationLlm.apiKey, 'trans-secret')
		assert.equal(mockDef.locale, 'en')
	})

	it('resolves Gemini API key from custom -> env -> Magpie providers.json -> none', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-magpie-key-'))
		try {
			const magpiePath = join(dir, 'providers.json')
			writeFileSync(
				magpiePath,
				JSON.stringify({
					providers: [
						{ id: 'google', preset: 'google', key: 'disabled-key', off: true },
						{ id: 'google-active', preset: 'google', key: 'magpie-google-key' },
					],
				}),
			)
			assert.equal(resolveMagpieGeminiApiKey(magpiePath, {}), 'magpie-google-key')
			assert.equal(resolveMagpieGeminiApiKey(magpiePath, { ROSO_AI_MOCK: '1' }), '')
			assert.equal(resolveMagpieGeminiApiKey(null, {}), '')
			assert.equal(resolveMagpieGeminiApiKey(join(dir, 'missing.json'), {}), '')

			const objPath = join(dir, 'providers-obj.json')
			writeFileSync(
				objPath,
				JSON.stringify({ providers: { google: { id: 'google', key: 'obj-google-key' } } }),
			)
			assert.equal(resolveMagpieGeminiApiKey(objPath, {}), 'obj-google-key')

			const brokenPath = join(dir, 'broken.json')
			writeFileSync(brokenPath, '{not-json')
			assert.equal(resolveMagpieGeminiApiKey(brokenPath, {}), '')

			const baseStt = defaultAppSettings({}).stt
			assert.deepEqual(resolveGeminiSttAuth({ ...baseStt, apiKey: 'custom-k' }, {}, magpiePath), {
				apiKey: 'custom-k',
				source: 'custom',
			})
			assert.deepEqual(resolveGeminiSttAuth(baseStt, { GEMINI_API_KEY: 'env-k' }, magpiePath), {
				apiKey: 'env-k',
				source: 'env',
			})
			assert.deepEqual(resolveGeminiSttAuth(baseStt, {}, magpiePath), {
				apiKey: 'magpie-google-key',
				source: 'magpie',
			})
			assert.deepEqual(resolveGeminiSttAuth(baseStt, {}, null), {
				apiKey: '',
				source: 'none',
			})

			// Larky MAI env file & auth fallback chain: custom -> env -> larky file -> none
			const larkyDir = join(dir, 'larky-cfg')
			const larkyKeysDir = join(larkyDir, 'keys')
			mkdirSync(larkyKeysDir, { recursive: true })
			const larkyEnvPath = join(larkyKeysDir, 'roso.env')
			writeFileSync(
				larkyEnvPath,
				[
					'# Larky gateway config',
					'export LARKY_MAI_BASE_URL="https://larky.example.com/mai/"',
					"LARKY_API_KEY='lky_file_secret'",
					'INVALID_LINE_WITHOUT_EQ',
				].join('\n'),
			)
			assert.deepEqual(resolveLarkyEnvFile(larkyEnvPath, {}), {
				baseUrl: 'https://larky.example.com/mai',
				apiKey: 'lky_file_secret',
			})
			assert.deepEqual(resolveLarkyEnvFile(undefined, { LARKY_ENV_PATH: larkyEnvPath }), {
				baseUrl: 'https://larky.example.com/mai',
				apiKey: 'lky_file_secret',
			})
			assert.deepEqual(resolveLarkyEnvFile(undefined, { LARKY_CONFIG_DIR: larkyDir }), {
				baseUrl: 'https://larky.example.com/mai',
				apiKey: 'lky_file_secret',
			})
			assert.deepEqual(resolveLarkyEnvFile(larkyEnvPath, { ROSO_AI_MOCK: '1' }), {
				baseUrl: '',
				apiKey: '',
			})
			assert.deepEqual(resolveLarkyEnvFile(null, {}), { baseUrl: '', apiKey: '' })
			assert.deepEqual(resolveLarkyEnvFile(join(dir, 'missing.env'), {}), {
				baseUrl: '',
				apiKey: '',
			})
			assert.deepEqual(resolveLarkyEnvFile(larkyKeysDir, {}), { baseUrl: '', apiKey: '' })

			assert.deepEqual(
				resolveLarkyMaiAuth(
					{ ...baseStt, maiBaseUrl: 'https://custom.example.com/mai/', maiApiKey: 'lky_custom' },
					{ LARKY_MAI_BASE_URL: 'https://env.example.com/mai', LARKY_API_KEY: 'lky_env' },
					larkyEnvPath,
				),
				{
					baseUrl: 'https://custom.example.com/mai',
					apiKey: 'lky_custom',
					baseUrlSource: 'custom',
					apiKeySource: 'custom',
				},
			)
			assert.deepEqual(
				resolveLarkyMaiAuth(
					baseStt,
					{ LARKY_MAI_BASE_URL: 'https://env.example.com/mai/', LARKY_API_KEY: 'lky_env' },
					larkyEnvPath,
				),
				{
					baseUrl: 'https://env.example.com/mai',
					apiKey: 'lky_env',
					baseUrlSource: 'env',
					apiKeySource: 'env',
				},
			)
			assert.deepEqual(resolveLarkyMaiAuth(baseStt, {}, larkyEnvPath), {
				baseUrl: 'https://larky.example.com/mai',
				apiKey: 'lky_file_secret',
				baseUrlSource: 'larky',
				apiKeySource: 'larky',
			})
			assert.deepEqual(resolveLarkyMaiAuth(baseStt, {}, null), {
				baseUrl: '',
				apiKey: '',
				baseUrlSource: 'none',
				apiKeySource: 'none',
			})
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('seeds from env defaults, persists updates across reopens, masks API keys, and normalizes legacy rows', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-appsettings-'))
		try {
			const dbPath = join(dir, 'app.sqlite')
			const magpiePath = join(dir, 'magpie-providers.json')
			writeFileSync(
				magpiePath,
				JSON.stringify({ providers: [{ id: 'google', preset: 'google', key: 'magpie-k' }] }),
			)

			const store = new AppSettingsStore(
				undefined,
				{
					ROSO_APP_DB_PATH: dbPath,
					ROSO_WORKSPACE_DIR: join(dir, 'vault'),
					MAGPIE_MODEL: 'group/workflow',
					MAGPIE_API_KEY: 'secret-token',
				},
				magpiePath,
				null,
			)

			const pub = store.getPublic({ meetingCount: 3, turnCount: 42 })
			assert.equal(pub.llm.model, 'group/workflow')
			assert.equal(pub.llm.hasApiKey, true)
			assert.equal('apiKey' in pub.llm, false)
			assert.equal(pub.stt.provider, 'gemini')
			assert.equal(pub.stt.hasApiKey, true)
			assert.equal(pub.stt.apiKeySource, 'magpie')
			assert.equal('apiKey' in pub.stt, false)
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
					baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
					apiKey: 'custom-gemini-key',
					streamingModel: 'gemini-transcribe-live-1',
					batchModel: 'gemini-transcribe-1',
				},
				translation: { enabled: true, targetLang: 'en' },
				enabledPlugins: ['pptx-deck'],
			})
			const pubAfter = store.getPublic({ meetingCount: 0, turnCount: 0 })
			assert.equal(pubAfter.llm.hasApiKey, false)
			assert.equal(pubAfter.translationLlm.hasApiKey, false)
			assert.equal(pubAfter.stt.hasApiKey, true)
			assert.equal(pubAfter.stt.apiKeySource, 'custom')
			assert.equal(pubAfter.audioIntel.enabled, false)
			assert.equal(pubAfter.audioIntel.profile, 'full')
			assert.equal(pubAfter.audioIntel.diarizationModel, 'diarization/default')
			assert.equal(pubAfter.audioIntel.audioJevModel, 'audio-decision/default')
			assert.equal(pubAfter.audioIntel.paralinguisticProvider, 'decision2')
			const updatedIntel = store.update({
				stt: { privacyRoute: 'local_only' },
				audioIntel: {
					enabled: true,
					profile: 'diarization',
					diarizationModel: 'nemotron-3-diarization-8bit',
					audioJevModel: 'qwen-audio-3.1-jev-4bit',
					paralinguisticProvider: 'audio_jev',
				},
			})
			assert.equal(updatedIntel.stt.privacyRoute, 'local_only')
			assert.equal(updatedIntel.audioIntel.enabled, true)
			assert.equal(updatedIntel.audioIntel.profile, 'diarization')
			assert.equal(updatedIntel.audioIntel.diarizationModel, 'nemotron-3-diarization-8bit')
			assert.equal(updatedIntel.audioIntel.audioJevModel, 'qwen-audio-3.1-jev-4bit')
			assert.equal(updatedIntel.audioIntel.paralinguisticProvider, 'audio_jev')
			// Empty patch preserves existing values across all fallback branches
			const unchanged = store.update({})
			assert.equal(unchanged.theme, 'dark')
			assert.equal(unchanged.translationLlm.model, 'group/coding-mini')
			assert.equal(unchanged.translationLlm.reasoningEffort, 'medium')
			assert.equal(unchanged.audioIntel.paralinguisticProvider, 'audio_jev')
			store.close()

			const reopened = new AppSettingsStore(dbPath, {}, magpiePath, null)
			assert.equal(
				reopened.getPublic({ meetingCount: 0, turnCount: 0 }).stt.privacyRoute,
				'local_only',
			)
			assert.equal(
				reopened.getPublic({ meetingCount: 0, turnCount: 0 }).audioIntel.paralinguisticProvider,
				'audio_jev',
			)
			const loaded = reopened.get()
			assert.equal(loaded.theme, 'dark')
			assert.equal(loaded.workspaceRootDir, join(homedir(), 'NextVault'))
			assert.equal(loaded.llm.apiKey, '')
			assert.equal(loaded.translationLlm.baseUrl, 'http://127.0.0.1:3425/v1')
			assert.equal(loaded.translationLlm.model, 'group/coding-mini')
			assert.equal(loaded.translationLlm.reasoningEffort, 'medium')
			assert.equal(loaded.translationLlm.apiKey, '')
			assert.equal(loaded.stt.apiKey, 'custom-gemini-key')
			assert.equal(loaded.stt.streamingModel, 'gemini-transcribe-live-1')
			assert.equal(loaded.translation.enabled, true)
			assert.deepEqual(loaded.enabledPlugins, ['pptx-deck'])
			// Persisting Larky MAI provider with gateway URL/API key masks secret and survives reopen cleanly
			const savedMai = reopened.update({
				locale: 'en',
				stt: {
					provider: 'mai',
					maiBaseUrl: '  https://larky.example.com/mai/  ',
					maiApiKey: '  lky_test_secret  ',
					maiStreamingDeployment: 'mai-transcribe-2-streaming',
					maiFastModel: 'MAI-Transcribe-2.5',
				},
			})
			assert.equal(savedMai.locale, 'en')
			assert.equal(savedMai.stt.provider, 'mai')
			assert.equal(savedMai.stt.maiBaseUrl, 'https://larky.example.com/mai')
			assert.equal(savedMai.stt.maiApiKey, 'lky_test_secret')
			const pubMai = reopened.getPublic({ meetingCount: 0, turnCount: 0 })
			assert.equal(pubMai.locale, 'en')
			assert.equal(pubMai.stt.provider, 'mai')
			assert.equal(pubMai.stt.maiBaseUrl, 'https://larky.example.com/mai')
			assert.equal(pubMai.stt.hasMaiApiKey, true)
			assert.equal(pubMai.stt.maiApiKeySource, 'custom')
			assert.equal('maiApiKey' in pubMai.stt, false)
			assert.equal(pubMai.stt.maiStreamingDeployment, 'mai-transcribe-2-streaming')
			assert.equal(pubMai.stt.maiFastModel, 'MAI-Transcribe-2.5')
			reopened.close()

			const reopenedMai = new AppSettingsStore(dbPath, {}, magpiePath, null)
			assert.equal(reopenedMai.get().locale, 'en')
			assert.equal(reopenedMai.get().stt.provider, 'mai')
			assert.equal(reopenedMai.get().stt.maiBaseUrl, 'https://larky.example.com/mai')
			assert.equal(reopenedMai.get().stt.maiApiKey, 'lky_test_secret')
			// Clearing MAI overrides back to blank persists gateway-managed protocol mapping across reopen
			const clearedMai = reopenedMai.update({
				stt: {
					maiStreamingDeployment: '',
					maiFastModel: '   ',
				},
			})
			assert.equal(clearedMai.stt.maiStreamingDeployment, '')
			assert.equal(clearedMai.stt.maiFastModel, '')
			reopenedMai.close()

			const reopenedClearedMai = new AppSettingsStore(dbPath, {}, magpiePath, null)
			assert.equal(reopenedClearedMai.get().stt.maiStreamingDeployment, '')
			assert.equal(reopenedClearedMai.get().stt.maiFastModel, '')
			reopenedClearedMai.close()

			// Unknown legacy provider, invalid locale, legacy Gemini 3.5 model defaults, and missing translationLlm normalize cleanly
			const rawDb = new DatabaseSync(dbPath)
			const { translationLlm: _omitted, ...legacyPayload } = loaded
			rawDb.prepare("UPDATE app_settings SET value_json = ? WHERE key = 'primary'").run(
				JSON.stringify({
					...legacyPayload,
					locale: 'fr',
					stt: {
						provider: 'legacy-unknown',
						streamingModel: 'gemini-3.5-transcribe-live',
						batchModel: 'gemini-3.5-transcribe',
						maiBaseUrl: 'https://saved-larky.example.com/mai/',
						maiApiKey: 'lky_saved_secret',
					},
				}),
			)
			rawDb.close()

			const migrated = new AppSettingsStore(dbPath, {}, magpiePath, null)
			const backfilled = migrated.get()
			assert.equal(backfilled.locale, 'zh')
			assert.equal(backfilled.stt.provider, 'gemini')
			assert.equal(backfilled.stt.maiBaseUrl, 'https://saved-larky.example.com/mai')
			assert.equal(backfilled.stt.maiApiKey, 'lky_saved_secret')
			assert.equal(backfilled.stt.streamingModel, 'gemini-transcribe-live-1')
			assert.equal(backfilled.stt.batchModel, 'gemini-transcribe-1')
			assert.equal(backfilled.translationLlm.baseUrl, 'http://127.0.0.1:3425/v1')
			assert.equal(backfilled.translationLlm.model, 'group/coding')
			assert.equal(backfilled.translationLlm.reasoningEffort, 'low')
			assert.equal(backfilled.translationLlm.apiKey, 'magpie')
			assert.equal(backfilled.liveTranslate.profile, 'gemini-4-live-translate')
			assert.equal(backfilled.liveTranslate.targetLanguage, 'zh-CN')
			assert.equal(backfilled.liveTranslate.sourceTrack, 'remote')
			assert.equal(backfilled.liveTranslate.outputRoute, 'auto')
			assert.equal(backfilled.liveTranslate.volume, 1)
			assert.equal(backfilled.liveTranslate.useGlossary, true)
			migrated.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('resolves liveTranslate auth fallback chain and persists liveTranslate settings', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-lt-settings-'))
		try {
			const dbPath = join(dir, 'app.sqlite')
			const magpiePath = join(dir, 'providers.json')
			writeFileSync(
				magpiePath,
				JSON.stringify({ providers: [{ id: 'google', key: 'magpie-g-key' }] }),
			)

			const def = defaultAppSettings({
				GEMINI_LIVE_TRANSLATE_PROFILE: 'gemini-4-live-translate-native',
				GEMINI_LIVE_TRANSLATE_VOICE: 'Puck',
				GEMINI_LIVE_TRANSLATE_LANG: 'en',
				GEMINI_LIVE_TRANSLATE_TRACK: 'both',
				GEMINI_LIVE_TRANSLATE_OUTPUT: 'browser',
				GEMINI_LIVE_TRANSLATE_VOLUME: '1.25',
				GEMINI_LIVE_TRANSLATE_GLOSSARY: '0',
			})
			assert.equal(def.liveTranslate.profile, 'gemini-4-live-translate-native')
			assert.equal(def.liveTranslate.voiceName, 'Puck')
			assert.equal(def.liveTranslate.targetLanguage, 'en')
			assert.equal(def.liveTranslate.sourceTrack, 'both')
			assert.equal(def.liveTranslate.outputRoute, 'browser')
			assert.equal(def.liveTranslate.volume, 1.25)
			assert.equal(def.liveTranslate.useGlossary, false)

			const base = defaultAppSettings({})
			assert.deepEqual(
				resolveLiveTranslateAuth(
					{ ...base.liveTranslate, apiKey: 'lt-custom' },
					{ ...base.stt, apiKey: 'stt-custom' },
					{ GEMINI_API_KEY: 'env-key' },
					magpiePath,
				),
				{ apiKey: 'lt-custom', source: 'custom' },
			)
			assert.deepEqual(
				resolveLiveTranslateAuth(
					base.liveTranslate,
					{ ...base.stt, apiKey: 'stt-custom' },
					{ GEMINI_API_KEY: 'env-key' },
					magpiePath,
				),
				{ apiKey: 'stt-custom', source: 'stt' },
			)
			assert.deepEqual(
				resolveLiveTranslateAuth(
					base.liveTranslate,
					base.stt,
					{ GOOGLE_API_KEY: 'google-env' },
					magpiePath,
				),
				{ apiKey: 'google-env', source: 'env' },
			)
			assert.deepEqual(resolveLiveTranslateAuth(base.liveTranslate, base.stt, {}, magpiePath), {
				apiKey: 'magpie-g-key',
				source: 'magpie',
			})
			assert.deepEqual(resolveLiveTranslateAuth(base.liveTranslate, base.stt, {}, null), {
				apiKey: '',
				source: 'none',
			})

			const store = new AppSettingsStore(dbPath, {}, magpiePath, null)
			const pub0 = store.getPublic({ meetingCount: 0, turnCount: 0 })
			assert.equal(pub0.liveTranslate.hasApiKey, true)
			assert.equal(pub0.liveTranslate.apiKeySource, 'magpie')

			store.update({
				liveTranslate: {
					enabledByDefault: true,
					baseUrl: 'https://custom-gemini.example.com/v1beta///',
					apiKey: 'secret-lt-key',
					profile: 'gemini-4-live',
					voiceName: 'Aoede',
					targetLanguage: 'ja',
					sourceTrack: 'mic',
					outputRoute: 'helper',
					volume: 1.4,
					useGlossary: false,
				},
			})
			const pub1 = store.getPublic({ meetingCount: 0, turnCount: 0 })
			assert.equal(pub1.liveTranslate.enabledByDefault, true)
			assert.equal(pub1.liveTranslate.baseUrl, 'https://custom-gemini.example.com/v1beta')
			assert.equal(pub1.liveTranslate.hasApiKey, true)
			assert.equal(pub1.liveTranslate.apiKeySource, 'custom')
			assert.equal(pub1.liveTranslate.profile, 'gemini-4-live')
			assert.equal(pub1.liveTranslate.voiceName, 'Aoede')
			assert.equal(pub1.liveTranslate.targetLanguage, 'ja')
			assert.equal(pub1.liveTranslate.sourceTrack, 'mic')
			assert.equal(pub1.liveTranslate.outputRoute, 'helper')
			assert.equal(pub1.liveTranslate.volume, 1.4)
			assert.equal(pub1.liveTranslate.useGlossary, false)
			store.close()

			const reopened = new AppSettingsStore(dbPath, {}, magpiePath, null)
			assert.equal(reopened.get().liveTranslate.targetLanguage, 'ja')
			assert.equal(reopened.get().liveTranslate.apiKey, 'secret-lt-key')
			assert.equal(reopened.get().liveTranslate.volume, 1.4)
			reopened.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('seeds, validates, and persists Kiwy batch STT settings without altering streaming provider', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-kiwy-settings-'))
		try {
			const dbPath = join(dir, 'app.sqlite')
			const def = defaultAppSettings({})
			assert.equal(def.stt.batchProvider, 'auto')
			assert.equal(def.stt.kiwyBaseUrl, 'http://127.0.0.1:37070/v1')
			assert.equal(def.stt.kiwyModel, 'stt/default')

			const envSeeded = defaultAppSettings({
				ROSO_BATCH_STT_PROVIDER: 'kiwy',
				KIWY_BASE_URL: 'http://127.0.0.1:37070/v1/',
				KIWY_STT_MODEL: 'cohere-transcribe-2.0',
			})
			assert.equal(envSeeded.stt.batchProvider, 'kiwy')
			assert.equal(envSeeded.stt.kiwyBaseUrl, 'http://127.0.0.1:37070/v1')
			assert.equal(envSeeded.stt.kiwyModel, 'cohere-transcribe-2.0')

			const store = new AppSettingsStore(dbPath, {}, null, null)
			store.update({
				stt: {
					batchProvider: 'kiwy',
					kiwyBaseUrl: 'http://127.0.0.1:37070/v1/',
					kiwyModel: 'cohere-transcribe-2.0',
				},
			})
			const pub = store.getPublic({ meetingCount: 0, turnCount: 0 })
			assert.equal(pub.stt.provider, 'gemini')
			assert.equal(pub.stt.batchProvider, 'kiwy')
			assert.equal(pub.stt.kiwyBaseUrl, 'http://127.0.0.1:37070/v1')
			assert.equal(pub.stt.kiwyModel, 'cohere-transcribe-2.0')
			store.close()

			const reopened = new AppSettingsStore(dbPath, {}, null, null)
			assert.equal(reopened.get().stt.batchProvider, 'kiwy')
			assert.equal(reopened.get().stt.kiwyModel, 'cohere-transcribe-2.0')
			reopened.update({
				stt: {
					batchProvider: 'unknown' as unknown as 'auto',
				},
			})
			assert.equal(reopened.get().stt.batchProvider, 'kiwy')
			reopened.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('auto-enables pdf-report and transcript-export for legacy default plugins while preserving custom plugin selections', () => {
		const dir = mkdtempSync(join(tmpdir(), 'roso-plugin-upgrade-'))
		try {
			const legacyDb = join(dir, 'legacy.sqlite')
			const store1 = new AppSettingsStore(legacyDb, {}, null, null)
			store1.update({ enabledPlugins: ['pptx-deck', 'weekly-report'] })
			store1.close()

			const upgraded = new AppSettingsStore(legacyDb, {}, null, null)
			assert.deepEqual(upgraded.get().enabledPlugins, [
				'pptx-deck',
				'pdf-report',
				'transcript-export',
				'weekly-report',
			])
			upgraded.close()

			const prevDefaultDb = join(dir, 'prev3.sqlite')
			const storePrev = new AppSettingsStore(prevDefaultDb, {}, null, null)
			storePrev.update({ enabledPlugins: ['pptx-deck', 'pdf-report', 'weekly-report'] })
			storePrev.close()

			const upgradedFromPrev3 = new AppSettingsStore(prevDefaultDb, {}, null, null)
			assert.deepEqual(upgradedFromPrev3.get().enabledPlugins, [
				'pptx-deck',
				'pdf-report',
				'transcript-export',
				'weekly-report',
			])
			upgradedFromPrev3.close()

			const customDb = join(dir, 'custom.sqlite')
			const store2 = new AppSettingsStore(customDb, {}, null, null)
			store2.update({ enabledPlugins: ['pptx-deck'] })
			store2.close()

			const custom = new AppSettingsStore(customDb, {}, null, null)
			assert.deepEqual(custom.get().enabledPlugins, ['pptx-deck'])
			custom.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
