import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

type LaunchMode = 'start' | 'dev'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIR = join(ROOT_DIR, 'apps/web')
const MACOS_DIR = join(ROOT_DIR, 'apps/macos')
const HELPER_BIN = join(MACOS_DIR, '.build/roso-macos-helper')

const args = new Set(process.argv.slice(2))
const mode: LaunchMode = args.has('--mode=dev') ? 'dev' : 'start'
const noHelper = args.has('--no-helper')
const forceRebuild = args.has('--rebuild')

const daemonPort = Number(process.env.ROSO_DAEMON_PORT ?? 37068)
const webPort = Number(process.env.ROSO_WEB_PORT ?? 7068)
const helperPort = Number(process.env.ROSO_HELPER_PORT ?? 47068)
const magpieBaseUrl = (process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1').replace(/\/$/, '')
const kiwyBaseUrl = (process.env.KIWY_BASE_URL ?? 'http://127.0.0.1:37070/v1').replace(/\/$/, '')

interface ManagedProc {
	name: string
	critical: boolean
	child: ChildProcess
}

const managed: ManagedProc[] = []
let shuttingDown = false

function pipePrefixed(
	stream: NodeJS.ReadableStream | null,
	prefix: string,
	dest: NodeJS.WriteStream,
): void {
	if (!stream) return
	let buffer = ''
	stream.setEncoding('utf8')
	stream.on('data', (chunk: string) => {
		buffer += chunk
		const lines = buffer.split(/\r?\n/)
		buffer = lines.pop() ?? ''
		for (const line of lines) {
			if (line.length > 0) dest.write(`${prefix} ${line}\n`)
		}
	})
	stream.on('end', () => {
		if (buffer.length > 0) dest.write(`${prefix} ${buffer}\n`)
	})
}

async function probeHttp(url: string, timeoutMs = 800): Promise<boolean> {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
		return res.ok
	} catch {
		return false
	}
}

async function waitForHttp(url: string, timeoutMs = 15_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (shuttingDown) return false
		if (await probeHttp(url, 800)) return true
		await new Promise((r) => setTimeout(r, 250))
	}
	return false
}

function newestMtimeMs(dir: string, ext: string): number {
	let newest = 0
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.') || entry.name === 'target') continue
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			newest = Math.max(newest, newestMtimeMs(full, ext))
		} else if (entry.name.endsWith(ext)) {
			newest = Math.max(newest, statSync(full).mtimeMs)
		}
	}
	return newest
}

function ensureWebDist(): void {
	const indexHtml = join(WEB_DIR, 'dist/index.html')
	if (!forceRebuild && existsSync(indexHtml)) return
	console.log('[launcher] building apps/web/dist ...')
	const res = spawnSync('bun', ['run', 'build'], {
		cwd: ROOT_DIR,
		stdio: 'inherit',
		env: process.env,
	})
	if (res.status !== 0) {
		process.exit(res.status ?? 1)
	}
}

function ensureHelperBinary(): boolean {
	mkdirSync(dirname(HELPER_BIN), { recursive: true })
	const needsBuild =
		forceRebuild ||
		!existsSync(HELPER_BIN) ||
		newestMtimeMs(MACOS_DIR, '.go') > statSync(HELPER_BIN).mtimeMs
	if (!needsBuild) return true
	console.log('[helper] building apps/macos/.build/roso-macos-helper ...')
	const res = spawnSync('go', ['build', '-o', HELPER_BIN, '.'], {
		cwd: MACOS_DIR,
		stdio: 'inherit',
		env: process.env,
	})
	return res.status === 0
}

function spawnManaged(
	name: string,
	cmd: string,
	cmdArgs: string[],
	options: { cwd: string; env?: NodeJS.ProcessEnv; critical: boolean },
): ChildProcess {
	const child = spawn(cmd, cmdArgs, {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	pipePrefixed(child.stdout, `[${name}]`, process.stdout)
	pipePrefixed(child.stderr, `[${name}]`, process.stderr)
	managed.push({ name, critical: options.critical, child })
	child.on('exit', (code, signal) => {
		if (shuttingDown) return
		if (options.critical) {
			console.error(
				`[launcher] ${name} exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}), shutting down...`,
			)
			void shutdown(code && code !== 0 ? code : 1)
		} else {
			console.warn(
				`[launcher] optional process ${name} exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
			)
		}
	})
	return child
}

async function shutdown(exitCode = 0): Promise<void> {
	if (shuttingDown) return
	shuttingDown = true
	for (const { child } of managed) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM')
		}
	}
	const deadline = Date.now() + 3_000
	while (Date.now() < deadline) {
		const alive = managed.some(({ child }) => child.exitCode === null && child.signalCode === null)
		if (!alive) break
		await new Promise((r) => setTimeout(r, 100))
	}
	for (const { child } of managed) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGKILL')
		}
	}
	process.exit(exitCode)
}

process.on('SIGINT', () => void shutdown(0))
process.on('SIGTERM', () => void shutdown(0))

async function main(): Promise<void> {
	// 1. macOS Helper (reuse if already online, otherwise start)
	let helperStatus: 'reused' | 'started' | 'skipped' | 'failed' = 'skipped'
	if (!noHelper && process.platform === 'darwin') {
		if (await probeHttp(`http://127.0.0.1:${helperPort}/health`)) {
			helperStatus = 'reused'
			console.log(`[helper] reusing running macOS helper on :${helperPort}`)
		} else if (mode === 'start') {
			if (ensureHelperBinary()) {
				spawnManaged('helper', HELPER_BIN, [], {
					cwd: MACOS_DIR,
					env: { ROSO_HELPER_PORT: String(helperPort) },
					critical: false,
				})
				helperStatus = (await waitForHttp(`http://127.0.0.1:${helperPort}/health`, 8_000))
					? 'started'
					: 'failed'
			} else {
				helperStatus = 'failed'
			}
		} else {
			spawnManaged('helper', 'go', ['run', '.'], {
				cwd: MACOS_DIR,
				env: { ROSO_HELPER_PORT: String(helperPort) },
				critical: false,
			})
			helperStatus = (await waitForHttp(`http://127.0.0.1:${helperPort}/health`, 12_000))
				? 'started'
				: 'failed'
		}
	}

	// 2. Core Rosō server(s)
	if (mode === 'start') {
		ensureWebDist()
		spawnManaged('roso', 'node', ['src/server/index.ts'], {
			cwd: WEB_DIR,
			env: {
				ROSO_SERVE_WEB: '1',
				ROSO_DAEMON_PORT: String(daemonPort),
				ROSO_WEB_PORT: String(webPort),
				ROSO_HELPER_PORT: String(helperPort),
			},
			critical: true,
		})
	} else {
		spawnManaged('daemon', 'node', ['--watch', 'src/server/index.ts'], {
			cwd: WEB_DIR,
			env: {
				ROSO_DAEMON_PORT: String(daemonPort),
				ROSO_HELPER_PORT: String(helperPort),
			},
			critical: true,
		})
		spawnManaged('web', 'bun', ['run', '--cwd', WEB_DIR, 'dev'], {
			cwd: ROOT_DIR,
			env: {
				ROSO_DAEMON_PORT: String(daemonPort),
				ROSO_WEB_PORT: String(webPort),
			},
			critical: true,
		})
	}

	// 3. Wait for readiness and report external gateway probes
	const [daemonReady, webReady, magpieOk, kiwyOk] = await Promise.all([
		waitForHttp(`http://127.0.0.1:${daemonPort}/api/live`, 15_000),
		waitForHttp(`http://127.0.0.1:${webPort}/`, 15_000),
		probeHttp(`${magpieBaseUrl}/models`),
		probeHttp(`${kiwyBaseUrl}/models`),
	])

	if (!daemonReady || !webReady) {
		console.error(
			`[launcher] startup check failed (daemon=${daemonReady}, web=${webReady}); shutting down.`,
		)
		await shutdown(1)
		return
	}

	console.log('')
	console.log(`Rosō ready (${mode === 'start' ? 'low-memory static' : 'dev hot-reload'})`)
	console.log(`  UI:       https://roso.dev.hexly.ai (:${webPort})`)
	console.log(
		`  Daemon:   http://127.0.0.1:${daemonPort}  |  MCP: http://127.0.0.1:${daemonPort}/mcp`,
	)
	console.log(`  Helper:   ${helperStatus} (:${helperPort})`)
	console.log(
		`  Gateways: Magpie ${magpieOk ? 'online' : 'offline'} (${magpieBaseUrl}) | Kiwy ${kiwyOk ? 'online' : 'offline'} (${kiwyBaseUrl})`,
	)
	console.log('')
}

void main()
