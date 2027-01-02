import './styles.css'
import { ThemeProvider, Toaster, TooltipProvider } from '@nocoo/basalt'
import { AccentProvider } from '@nocoo/basalt/providers/accent'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from './i18n.tsx'
import { App } from './views/App.tsx'

const rootEl = document.getElementById('root')
if (rootEl) {
	createRoot(rootEl).render(
		<StrictMode>
			<ThemeProvider>
				<AccentProvider
					defaultAccent="primary"
					paletteOverrides={{ primary: { light: '252 78% 64%', dark: '252 86% 78%' } }}
				>
					<I18nProvider>
						<TooltipProvider>
							<App />
							<Toaster />
						</TooltipProvider>
					</I18nProvider>
				</AccentProvider>
			</ThemeProvider>
		</StrictMode>,
	)
}
