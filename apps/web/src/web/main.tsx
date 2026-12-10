import './styles.css'
import { LinkProvider, ThemeProvider, Toaster, TooltipProvider } from '@nocoo/basalt'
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
					paletteOverrides={{ primary: { light: '252 78% 64%', dark: '252 88% 74%' } }}
				>
					<I18nProvider>
						<LinkProvider>
							<TooltipProvider>
								<App />
								<Toaster />
							</TooltipProvider>
						</LinkProvider>
					</I18nProvider>
				</AccentProvider>
			</ThemeProvider>
		</StrictMode>,
	)
}
