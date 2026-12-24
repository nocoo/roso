import type { AudioTrack, TranslationSettings } from './types.ts'

export function shouldTranslateText(
	text: string,
	track: AudioTrack,
	settings: TranslationSettings,
): boolean {
	if (!settings.enabled || !text.trim()) return false
	if (settings.scope === 'remote' && track !== 'remote') return false
	if (settings.scope === 'auto') {
		const hasZh = /[\u4e00-\u9fff]/.test(text)
		const hasJa = /[\u3040-\u30ff]/.test(text)
		const latinWords = (text.match(/[a-zA-Z]{3,}/g) ?? []).length
		if (settings.targetLang === 'zh' && hasZh && latinWords < 4) return false
		if (settings.targetLang === 'en' && !hasZh && !hasJa) return false
		if (settings.targetLang === 'ja' && hasJa) return false
	}
	return true
}
