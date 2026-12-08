import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
	plugins: [tailwindcss(), react()],
	server: {
		host: '127.0.0.1',
		port: Number(process.env.ROSO_WEB_PORT ?? 7068),
		allowedHosts: ['roso.dev.hexly.ai', '.dev.hexly.ai'],
		proxy: {
			'/api': {
				target: `http://127.0.0.1:${process.env.ROSO_DAEMON_PORT ?? 37068}`,
				changeOrigin: true,
				ws: true,
			},
		},
	},
})
