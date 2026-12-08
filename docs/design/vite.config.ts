import { copyFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const escapeScript = (code: string) => code.replaceAll('</script', '<\\/script')

function singleFile(): Plugin {
	return {
		name: 'roso-design-single-file',
		enforce: 'post',
		generateBundle(_options, bundle) {
			const html = Object.values(bundle).find(
				(item) => item.type === 'asset' && item.fileName.endsWith('.html'),
			)
			if (html?.type !== 'asset') return
			let source = String(html.source)
			for (const [name, item] of Object.entries(bundle)) {
				if (item.type === 'chunk') {
					const tag = new RegExp(`<script[^>]*src="[^"]*${item.fileName}"[^>]*></script>`)
					source = source.replace(tag, () => '')
					source = source.replace(
						'</body>',
						() => `<script type="module">${escapeScript(item.code)}</script>\n</body>`,
					)
					delete bundle[name]
				} else if (item.fileName.endsWith('.css')) {
					const tag = new RegExp(`<link[^>]*href="[^"]*${item.fileName}"[^>]*>`)
					source = source.replace(tag, () => `<style>${String(item.source)}</style>`)
					delete bundle[name]
				}
			}
			html.source = source
		},
		closeBundle() {
			copyFileSync(
				new URL('./dist/index.html', import.meta.url),
				new URL('./index.html', import.meta.url),
			)
		},
	}
}

export default defineConfig({
	root: 'src',
	base: './',
	plugins: [react(), singleFile()],
	build: {
		outDir: '../dist',
		emptyOutDir: true,
		assetsInlineLimit: Number.POSITIVE_INFINITY,
		modulePreload: false,
		rolldownOptions: { output: { codeSplitting: false } },
	},
	server: { host: '127.0.0.1', port: 7084 },
})
