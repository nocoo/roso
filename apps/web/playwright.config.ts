import { defineConfig, devices } from '@playwright/test'

const e2ePort = Number(process.env.ROSO_E2E_PORT ?? 27068)
const baseURL = `http://127.0.0.1:${e2ePort}`

export default defineConfig({
	testDir: './tests/browser',
	fullyParallel: false,
	workers: process.env.CI ? 2 : 1,
	reporter: 'list',
	use: {
		baseURL,
		trace: 'on-first-retry',
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] },
		},
	],
	webServer: {
		command: 'node scripts/browser-server.ts',
		url: `${baseURL}/api/live`,
		reuseExistingServer: false,
		timeout: 30_000,
		env: {
			ROSO_AI_MOCK: '1',
			ROSO_E2E_PORT: String(e2ePort),
		},
	},
})
