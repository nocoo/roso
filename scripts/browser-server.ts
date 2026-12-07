import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createDaemon } from '../src/server/index.ts'

const port = Number(process.env.ROSO_E2E_PORT ?? 27083)
const staticDir = resolve(process.cwd(), 'dist')
if (!existsSync(join(staticDir, 'index.html'))) {
	console.error('dist/index.html is missing; run pnpm run build before running browser E2E tests')
	process.exit(1)
}

const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-e2e-vault-'))
const daemon = createDaemon({ workspaceDir, staticDir })

daemon.server.listen(port, '127.0.0.1', () => {
	console.log(`roso E2E fixture listening on http://127.0.0.1:${port}`)
})

const shutdown = async () => {
	await daemon.close()
	rmSync(workspaceDir, { recursive: true, force: true })
	process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
