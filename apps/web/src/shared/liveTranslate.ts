import type {
	LiveTranslateLanguageCode,
	LiveTranslateOutputRoute,
	LiveTranslateProfile,
	LiveTranslateSourceTrack,
	LiveTranslateVoiceName,
} from './types.ts'

export interface LiveTranslateLanguageSpec {
	code: LiveTranslateLanguageCode
	short: string
	name: string
	label: string
	labelEn: string
	accent: string
}

export const LIVE_TRANSLATE_LANGUAGES: readonly LiveTranslateLanguageSpec[] = [
	{
		code: 'zh-CN',
		short: '中',
		name: 'Simplified Chinese',
		label: '简体中文',
		labelEn: 'Chinese (Mandarin)',
		accent:
			'Standard Mandarin (Putonghua) as spoken by a mainland China CCTV news anchor, 标准普通话，字正腔圆',
	},
	{
		code: 'en',
		short: 'EN',
		name: 'English',
		label: '英语 (English)',
		labelEn: 'English (US)',
		accent: 'General American English as spoken by a native US news anchor',
	},
	{
		code: 'ja',
		short: '日',
		name: 'Japanese',
		label: '日语 (日本語)',
		labelEn: 'Japanese',
		accent: 'Standard Tokyo Japanese (標準語) as spoken by an NHK announcer',
	},
	{
		code: 'ko',
		short: '한',
		name: 'Korean',
		label: '韩语 (한국어)',
		labelEn: 'Korean',
		accent: 'Standard Seoul Korean (표준어) as spoken by a KBS news anchor',
	},
	{
		code: 'es',
		short: 'ES',
		name: 'Spanish',
		label: '西班牙语 (Español)',
		labelEn: 'Spanish',
		accent: 'neutral native Spanish as spoken by a professional news anchor',
	},
	{
		code: 'fr',
		short: 'FR',
		name: 'French',
		label: '法语 (Français)',
		labelEn: 'French',
		accent: 'standard Parisian French as spoken by a native news anchor',
	},
	{
		code: 'de',
		short: 'DE',
		name: 'German',
		label: '德语 (Deutsch)',
		labelEn: 'German',
		accent: 'standard High German (Hochdeutsch) as spoken by a native news anchor',
	},
	{
		code: 'ru',
		short: 'RU',
		name: 'Russian',
		label: '俄语 (Русский)',
		labelEn: 'Russian',
		accent: 'standard Moscow Russian as spoken by a native news anchor',
	},
] as const

export interface LiveTranslateProfileSpec {
	id: LiveTranslateProfile
	model: 'gemini-4-live-translate' | 'gemini-4-live'
	usePrebuiltVoice: boolean
}

export const LIVE_TRANSLATE_PROFILES: Record<LiveTranslateProfile, LiveTranslateProfileSpec> = {
	'gemini-4-live-translate': {
		id: 'gemini-4-live-translate',
		model: 'gemini-4-live-translate',
		usePrebuiltVoice: false,
	},
	'gemini-4-live-translate-native': {
		id: 'gemini-4-live-translate-native',
		model: 'gemini-4-live-translate',
		usePrebuiltVoice: true,
	},
	'gemini-4-live': {
		id: 'gemini-4-live',
		model: 'gemini-4-live',
		usePrebuiltVoice: false,
	},
}

export const LIVE_TRANSLATE_VOICES: readonly LiveTranslateVoiceName[] = [
	'Charon',
	'Puck',
	'Kore',
	'Fenrir',
	'Aoede',
] as const

const VALID_LANGUAGES = new Set<string>(LIVE_TRANSLATE_LANGUAGES.map((l) => l.code))
const VALID_PROFILES = new Set<string>(Object.keys(LIVE_TRANSLATE_PROFILES))
const VALID_VOICES = new Set<string>(LIVE_TRANSLATE_VOICES)
const VALID_TRACKS = new Set<string>(['remote', 'mic', 'both'])
const VALID_ROUTES = new Set<string>(['auto', 'helper', 'browser'])

export function getLiveTranslateLanguage(code: string): LiveTranslateLanguageSpec {
	return (
		LIVE_TRANSLATE_LANGUAGES.find((l) => l.code === code) ??
		(LIVE_TRANSLATE_LANGUAGES[0] as LiveTranslateLanguageSpec)
	)
}

export function normalizeLiveTranslateLanguage(
	raw: unknown,
	fallback: LiveTranslateLanguageCode = 'zh-CN',
): LiveTranslateLanguageCode {
	return typeof raw === 'string' && VALID_LANGUAGES.has(raw)
		? (raw as LiveTranslateLanguageCode)
		: fallback
}

export function normalizeLiveTranslateProfile(
	raw: unknown,
	fallback: LiveTranslateProfile = 'gemini-4-live-translate',
): LiveTranslateProfile {
	return typeof raw === 'string' && VALID_PROFILES.has(raw)
		? (raw as LiveTranslateProfile)
		: fallback
}

export function normalizeLiveTranslateVoice(
	raw: unknown,
	fallback: LiveTranslateVoiceName = 'Charon',
): LiveTranslateVoiceName {
	return typeof raw === 'string' && VALID_VOICES.has(raw)
		? (raw as LiveTranslateVoiceName)
		: fallback
}

export function normalizeLiveTranslateSourceTrack(
	raw: unknown,
	fallback: LiveTranslateSourceTrack = 'remote',
): LiveTranslateSourceTrack {
	return typeof raw === 'string' && VALID_TRACKS.has(raw)
		? (raw as LiveTranslateSourceTrack)
		: fallback
}

export function normalizeLiveTranslateOutputRoute(
	raw: unknown,
	fallback: LiveTranslateOutputRoute = 'auto',
): LiveTranslateOutputRoute {
	return typeof raw === 'string' && VALID_ROUTES.has(raw)
		? (raw as LiveTranslateOutputRoute)
		: fallback
}

export function clampLiveTranslateVolume(raw: unknown, fallback = 1): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
	return Math.round(Math.max(0, Math.min(1.5, raw)) * 100) / 100
}

export function buildAccentInstruction(
	lang: LiveTranslateLanguageSpec,
	glossary?: readonly string[],
): string {
	const base =
		`Speak every translated sentence in ${lang.accent}. ` +
		`Use native pronunciation, tones and intonation of ${lang.name}; never carry over the source speaker's foreign accent, rhythm or stress patterns.`
	const terms = (glossary ?? [])
		.map((t) => t.trim())
		.filter(Boolean)
		.slice(0, 30)
	if (terms.length === 0) return base
	return `${base} Keep these meeting terms and proper nouns accurate: ${terms.join(', ')}.`
}

export function buildGeminiLiveTranslateSetup(options: {
	profile: LiveTranslateProfile
	targetLanguage: LiveTranslateLanguageCode
	voiceName?: LiveTranslateVoiceName
	glossary?: readonly string[]
}): Record<string, unknown> {
	const profile =
		LIVE_TRANSLATE_PROFILES[options.profile] ?? LIVE_TRANSLATE_PROFILES['gemini-4-live-translate']
	const lang = getLiveTranslateLanguage(options.targetLanguage)
	const accent = buildAccentInstruction(lang, options.glossary)
	const voiceName = normalizeLiveTranslateVoice(options.voiceName, 'Charon')
	const speechConfig = profile.usePrebuiltVoice
		? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } }
		: {}

	if (profile.model === 'gemini-4-live') {
		const langDesc = `${lang.name} (${lang.code})`
		return {
			setup: {
				model: 'models/gemini-4-live',
				generationConfig: {
					responseModalities: ['AUDIO'],
					// gemini-4-live rejects thinkingBudget on v1beta; thinkingLevel MINIMAL keeps latency low
					thinkingConfig: { thinkingLevel: 'MINIMAL' },
					...speechConfig,
				},
				systemInstruction: {
					parts: [
						{
							text: `You are a simultaneous speech interpreter. Translate everything the speaker says into ${langDesc} immediately and concisely. Output only the translated speech without commentary or answers. ${accent}`,
						},
					],
				},
				inputAudioTranscription: {},
				outputAudioTranscription: {},
			},
		}
	}

	return {
		setup: {
			model: 'models/gemini-4-live-translate',
			generationConfig: {
				responseModalities: ['AUDIO'],
				// v1beta requires translationConfig nested inside generationConfig
				translationConfig: {
					targetLanguageCode: lang.code,
					echoTargetLanguage: false,
				},
				...speechConfig,
			},
			systemInstruction: { parts: [{ text: accent }] },
			inputAudioTranscription: {},
			outputAudioTranscription: {},
		},
	}
}

export function appendLiveTranslateTranscript(prev: string, chunk: string): string {
	if (!chunk) return prev
	if (!prev) return chunk
	const needsSpace = /[A-Za-z0-9,.;:!?)]$/.test(prev) && /^[A-Za-z0-9(]/.test(chunk)
	return needsSpace ? `${prev} ${chunk}` : `${prev}${chunk}`
}

export function parsePcmSampleRate(mimeType?: string): number {
	const match = /rate=(\d+)/i.exec(mimeType ?? '')
	const parsed = match?.[1] ? Number(match[1]) : 24000
	return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000 ? parsed : 24000
}
