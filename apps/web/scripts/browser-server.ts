import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDaemon } from '../src/server/index.ts'
import { MockLlmProvider, MockSttProvider } from '../src/server/providers.ts'

export const E2E_BASE_PORT = Number(process.env.ROSO_E2E_PORT ?? 27068)

export interface BrowserServer {
	origin: string
	workspaceDir: string
	close: () => Promise<void>
}

export async function startBrowserServer(port = E2E_BASE_PORT): Promise<BrowserServer> {
	const staticDir = resolve(process.cwd(), 'dist')
	if (!existsSync(join(staticDir, 'index.html'))) {
		throw new Error(
			'dist/index.html is missing; run pnpm run build before running browser E2E tests',
		)
	}

	const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-e2e-vault-'))
	const daemon = createDaemon({
		workspaceDir,
		magpieProvidersPath: null,
		larkyEnvPath: null,
		staticDir,
		sttProvider: new MockSttProvider(),
		llmProvider: new MockLlmProvider(),
		translationLlmProvider: new MockLlmProvider(),
		helperHttpUrl: 'http://127.0.0.1:1',
		helperWsUrl: 'ws://127.0.0.1:1',
		firstTickDelayMs: 500,
		periodicIntervalMs: 3_000,
		mockAutoPulseMs: 450,
	})

	daemon.server.listen(port, '127.0.0.1')
	await once(daemon.server, 'listening')
	const addr = daemon.server.address()
	const boundPort = typeof addr === 'object' && addr ? addr.port : port
	const origin = `http://127.0.0.1:${boundPort}`

	let closed = false
	return {
		origin,
		workspaceDir,
		close: async () => {
			if (closed) return
			closed = true
			await daemon.close()
			rmSync(workspaceDir, { recursive: true, force: true })
		},
	}
}

const entry = process.argv[1] ? resolve(process.argv[1]) : undefined
if (entry === fileURLToPath(import.meta.url)) {
	const server = await startBrowserServer()
	console.log(`roso E2E fixture listening on ${server.origin}`)
	const shutdown = async () => {
		await server.close()
		process.exit(0)
	}
	process.on('SIGINT', () => void shutdown())
	process.on('SIGTERM', () => void shutdown())
}
