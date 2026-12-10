import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from 'react'
import type { UiLocale } from '../shared/types.ts'

const LOCALE_STORAGE_KEY = 'roso-locale'

function readInitialLocale(): UiLocale {
	try {
		const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY)
		if (raw === 'en' || raw === 'zh') return raw
	} catch {
		// Ignore storage restrictions
	}
	return 'zh'
}

export interface I18nContextValue {
	locale: UiLocale
	isEn: boolean
	setLocale: (next: UiLocale) => void
	t: (zh: string, en: string) => string
}

const I18nContext = createContext<I18nContextValue>({
	locale: 'zh',
	isEn: false,
	setLocale: () => {},
	t: (zh) => zh,
})

export function I18nProvider({ children }: { children: ReactNode }) {
	const [locale, setLocaleState] = useState<UiLocale>(readInitialLocale)

	const setLocale = useCallback((next: UiLocale) => {
		setLocaleState(next)
		try {
			window.localStorage.setItem(LOCALE_STORAGE_KEY, next)
		} catch {
			// Ignore storage restrictions
		}
	}, [])

	useEffect(() => {
		document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'
	}, [locale])

	const t = useCallback((zh: string, en: string) => (locale === 'en' ? en : zh), [locale])

	return (
		<I18nContext.Provider value={{ locale, isEn: locale === 'en', setLocale, t }}>
			{children}
		</I18nContext.Provider>
	)
}

export function useI18n(): I18nContextValue {
	return useContext(I18nContext)
}
