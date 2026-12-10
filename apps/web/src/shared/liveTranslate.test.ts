import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	appendLiveTranslateTranscript,
	buildAccentInstruction,
	buildGeminiLiveTranslateSetup,
	clampLiveTranslateVolume,
	getLiveTranslateLanguage,
	LIVE_TRANSLATE_LANGUAGES,
	LIVE_TRANSLATE_PROFILES,
	LIVE_TRANSLATE_VOICES,
	normalizeLiveTranslateLanguage,
	normalizeLiveTranslateOutputRoute,
	normalizeLiveTranslateProfile,
	normalizeLiveTranslateSourceTrack,
	normalizeLiveTranslateVoice,
	parsePcmSampleRate,
} from './liveTranslate.ts'

describe('liveTranslate shared helpers', () => {
	it('normalizes languages, profiles, voices, tracks, routes, and volume bounds', () => {
		assert.equal(LIVE_TRANSLATE_LANGUAGES.length, 8)
		assert.equal(Object.keys(LIVE_TRANSLATE_PROFILES).length, 3)
		assert.equal(LIVE_TRANSLATE_VOICES.includes('Charon'), true)

		assert.equal(getLiveTranslateLanguage('ja').short, '日')
		assert.equal(getLiveTranslateLanguage('unknown').code, 'zh-CN')

		assert.equal(normalizeLiveTranslateLanguage('en'), 'en')
		assert.equal(normalizeLiveTranslateLanguage('invalid', 'ja'), 'ja')
		assert.equal(normalizeLiveTranslateProfile('gemini-4-live'), 'gemini-4-live')
		assert.equal(normalizeLiveTranslateProfile('bad'), 'gemini-4-live-translate')
		assert.equal(normalizeLiveTranslateVoice('Puck'), 'Puck')
		assert.equal(normalizeLiveTranslateVoice('unknown'), 'Charon')
		assert.equal(normalizeLiveTranslateSourceTrack('both'), 'both')
		assert.equal(normalizeLiveTranslateSourceTrack('bad'), 'remote')
		assert.equal(normalizeLiveTranslateOutputRoute('helper'), 'helper')
		assert.equal(normalizeLiveTranslateOutputRoute('bad'), 'auto')

		assert.equal(clampLiveTranslateVolume(0.756), 0.76)
		assert.equal(clampLiveTranslateVolume(-1), 0)
		assert.equal(clampLiveTranslateVolume(3), 1.5)
		assert.equal(clampLiveTranslateVolume('bad', 0.8), 0.8)
	})

	it('builds v1beta setup payloads for all three engine profiles with optional glossary', () => {
		const preserve = buildGeminiLiveTranslateSetup({
			profile: 'gemini-4-live-translate',
			targetLanguage: 'zh-CN',
			glossary: ['Rosō', 'Magpie', '  '],
		}) as { setup: Record<string, unknown> }
		assert.equal(preserve.setup.model, 'models/gemini-4-live-translate')
		const pGen = preserve.setup.generationConfig as Record<string, unknown>
		assert.deepEqual(pGen.translationConfig, {
			targetLanguageCode: 'zh-CN',
			echoTargetLanguage: false,
		})
		assert.equal(pGen.speechConfig, undefined)
		const pSys = preserve.setup.systemInstruction as { parts: Array<{ text: string }> }
		assert.match(pSys.parts[0]?.text ?? '', /Standard Mandarin/)
		assert.match(pSys.parts[0]?.text ?? '', /Rosō, Magpie/)

		const native = buildGeminiLiveTranslateSetup({
			profile: 'gemini-4-live-translate-native',
			targetLanguage: 'en',
			voiceName: 'Kore',
		}) as { setup: Record<string, unknown> }
		const nGen = native.setup.generationConfig as Record<string, unknown>
		assert.deepEqual(nGen.speechConfig, {
			voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
		})

		const general = buildGeminiLiveTranslateSetup({
			profile: 'gemini-4-live',
			targetLanguage: 'ja',
		}) as { setup: Record<string, unknown> }
		assert.equal(general.setup.model, 'models/gemini-4-live')
		const gGen = general.setup.generationConfig as Record<string, unknown>
		assert.deepEqual(gGen.thinkingConfig, { thinkingLevel: 'MINIMAL' })
		const gSys = general.setup.systemInstruction as { parts: Array<{ text: string }> }
		assert.match(gSys.parts[0]?.text ?? '', /simultaneous speech interpreter/)
		assert.match(gSys.parts[0]?.text ?? '', /Japanese \(ja\)/)

		const noGlossary = buildAccentInstruction(getLiveTranslateLanguage('fr'))
		assert.equal(noGlossary.includes('Keep these meeting terms'), false)
	})

	it('joins incremental transcript chunks cleanly and parses sample rate headers', () => {
		assert.equal(appendLiveTranslateTranscript('', 'Hello'), 'Hello')
		assert.equal(appendLiveTranslateTranscript('Hello', ''), 'Hello')
		assert.equal(appendLiveTranslateTranscript('Hello', 'world'), 'Hello world')
		assert.equal(appendLiveTranslateTranscript('你好', '世界'), '你好世界')
		assert.equal(appendLiveTranslateTranscript('test,', 'next'), 'test, next')

		assert.equal(parsePcmSampleRate('audio/pcm;rate=24000'), 24000)
		assert.equal(parsePcmSampleRate('audio/pcm;rate=16000'), 16000)
		assert.equal(parsePcmSampleRate('audio/pcm;rate=100'), 24000)
		assert.equal(parsePcmSampleRate(undefined), 24000)
	})
})
