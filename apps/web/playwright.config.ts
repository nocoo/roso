import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
	testDir: './tests/browser',
	fullyParallel: false,
	workers: 2,
	timeout: 30_000,
	reporter: [['list'], ['html', { open: 'never' }]],
	use: {
		viewport: { width: 1440, height: 900 },
		contextOptions: { reducedMotion: 'reduce' },
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure',
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
		},
	],
})
