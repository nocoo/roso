import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
	worker: {
		name: 'roso-sync',
		compatibilityDate: '2026-12-01',
		entrypoint: './src/index.ts',
		domains: ['roso-sync.worker.hexly.ai'],
		workersDev: false,
		previewUrls: false,
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				invocationLogs: true,
				persist: true,
			},
			traces: {
				enabled: true,
				persist: true,
			},
		},
		env: {
			DB: bindings.d1({
				name: 'roso-db',
				id: '6623851d-2e88-46a3-befc-04e7ac77ae41',
			}),
			BUCKET: bindings.r2({
				name: 'roso',
			}),
			CF_ACCESS_TEAM_DOMAIN: bindings.text('https://nocoo.cloudflareaccess.com'),
			CF_ACCESS_AUD: bindings.text(
				'3b7dfd0fbff69b06457d4c7e654945383ba218b2168eb1900d750a66dc62129f',
			),
			JWT_SIGNING_SECRET: bindings.secret(),
		},
	},
})
