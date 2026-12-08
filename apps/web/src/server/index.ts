import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { WorkspaceVault } from './vault.ts'

const CreateMeetingSchema = z.object({
	title: z.string().min(1).max(200),
	scenario: z.enum(['general', 'tech-review', 'one-on-one', 'standup', 'life']).optional(),
	agenda: z.string().max(20_000).optional(),
})

const MIME_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.woff2': 'font/woff2',
}

export interface DaemonOptions {
	port?: number
	host?: string
	workspaceDir: string
	staticDir?: string
}

export interface DaemonInstance {
	server: Server
	vault: WorkspaceVault
	close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const json = JSON.stringify(body)
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(json),
	})
	res.end(json)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = []
	for await (const chunk of req) {
		chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
	}
	const raw = Buffer.concat(chunks).toString('utf8').trim()
	return raw ? JSON.parse(raw) : {}
}

function isAllowedOrigin(origin: string | undefined): boolean {
	if (!origin) return true
	try {
		const url = new URL(origin)
		return (
			url.hostname === '127.0.0.1' ||
			url.hostname === 'localhost' ||
			url.hostname === '::1' ||
			url.hostname.endsWith('.dev.hexly.ai')
		)
	} catch {
		return false
	}
}

function tryServeStatic(
	staticDir: string | undefined,
	urlPath: string,
	res: ServerResponse,
): boolean {
	if (!staticDir || !existsSync(staticDir)) return false
	const cleanPath = urlPath.split('?')[0] ?? '/'
	const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '')
	const resolved = resolve(staticDir, normalize(rel))
	if (!resolved.startsWith(resolve(staticDir))) return false

	let target = resolved
	if (!existsSync(target) || statSync(target).isDirectory()) {
		target = join(staticDir, 'index.html')
	}
	if (!existsSync(target)) return false

	const ext = extname(target)
	res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' })
	res.end(readFileSync(target))
	return true
}

export function createDaemon(options: DaemonOptions): DaemonInstance {
	const vault = new WorkspaceVault(options.workspaceDir)
	const staticDir = options.staticDir

	const server = createServer(async (req, res) => {
		const origin = req.headers.origin
		if (!isAllowedOrigin(origin)) {
			sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN' })
			return
		}

		const method = req.method ?? 'GET'
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')

		if (method === 'GET' && url.pathname === '/api/live') {
			sendJson(res, 200, {
				status: 'ok',
				service: 'roso-daemon',
				workspaceDir: vault.rootDir,
			})
			return
		}

		if (method === 'GET' && url.pathname === '/api/meetings') {
			sendJson(res, 200, { meetings: vault.listMeetings() })
			return
		}

		if (method === 'POST' && url.pathname === '/api/meetings') {
			try {
				const raw = await readJsonBody(req)
				const parsed = CreateMeetingSchema.safeParse(raw)
				if (!parsed.success) {
					sendJson(res, 400, { error: 'INVALID_MEETING_INPUT', issues: parsed.error.issues })
					return
				}
				const meeting = vault.createMeeting(parsed.data)
				sendJson(res, 201, { meeting })
			} catch {
				sendJson(res, 400, { error: 'INVALID_JSON' })
			}
			return
		}

		if (!url.pathname.startsWith('/api/') && method === 'GET') {
			if (tryServeStatic(staticDir, url.pathname, res)) return
		}

		sendJson(res, 404, { error: 'NOT_FOUND' })
	})

	return {
		server,
		vault,
		async close() {
			await new Promise<void>((resolveClose) => {
				server.close(() => resolveClose())
			})
			vault.close()
		},
	}
}

const isEntrypoint =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
	const port = Number(process.env.ROSO_DAEMON_PORT ?? 37083)
	const host = '127.0.0.1'
	const workspaceDir =
		process.env.ROSO_WORKSPACE_DIR?.trim() || resolve(process.cwd(), '.roso-vault')
	const staticDir = resolve(process.cwd(), 'dist')
	const daemon = createDaemon({ port, host, workspaceDir, staticDir })
	daemon.server.listen(port, host, () => {
		console.log(`roso daemon listening on http://${host}:${port} (vault: ${workspaceDir})`)
	})
}
