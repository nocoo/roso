import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
	plugins: [react()],
	server: {
		host: '127.0.0.1',
		port: Number(process.env.ROSO_WEB_PORT ?? 7083),
		proxy: {
			'/api': {
				target: `http://127.0.0.1:${process.env.ROSO_DAEMON_PORT ?? 37083}`,
				changeOrigin: true,
				ws: true,
			},
		},
	},
})
