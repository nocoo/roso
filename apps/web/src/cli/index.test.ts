import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createDaemon } from '../server/index.ts'
import { MockLlmProvider, MockSttProvider } from '../server/providers.ts'
import { runCli } from './index.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()
		if (fn) await fn()
	}
})

describe('roso CLI', () => {
	it('prints help, creates/starts/ends meetings, lists plugins, and runs weekly-report via daemon HTTP', async () => {
		const help = await runCli(['--help'], 'http://127.0.0.1:1')
		assert.equal(help.code, 0)
		assert.match(help.stdout, /roso meetings list/)

		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-cli-test-'))
		const daemon = createDaemon({
			workspaceDir,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
			translationLlmProvider: new MockLlmProvider(),
			helperHttpUrl: 'http://127.0.0.1:1',
			helperWsUrl: 'ws://127.0.0.1:1',
		})
		daemon.server.listen(0, '127.0.0.1')
		await once(daemon.server, 'listening')

		cleanups.push(async () => {
			await daemon.close()
			rmSync(workspaceDir, { recursive: true, force: true })
		})

		const addr = daemon.server.address()
		assert.ok(addr && typeof addr !== 'string')
		const url = `http://127.0.0.1:${addr.port}`

		const live = await runCli(['live'], url)
		assert.equal(live.code, 0)
		assert.match(live.stdout, /"status":"ok"/)

		const settings = await runCli(['settings', 'show'], url)
		assert.equal(settings.code, 0)
		assert.match(settings.stdout, /"group\/workflow"/)
		assert.match(settings.stdout, /"group\/coding"/)

		const created = await runCli(
			['meetings', 'create', 'CLI Review', '--scene', '周会', '--mode', 'dual'],
			url,
		)
		assert.equal(created.code, 0)
		const createdJson = JSON.parse(created.stdout) as { meeting: { id: string } }
		const id = createdJson.meeting.id

		const started = await runCli(['meetings', 'start', id], url)
		assert.equal(started.code, 0)

		const paused = await runCli(['meetings', 'pause', id], url)
		assert.equal(paused.code, 0)
		assert.match(paused.stdout, /"status":"paused"/)

		const resumed = await runCli(['meetings', 'resume', id], url)
		assert.equal(resumed.code, 0)
		assert.match(resumed.stdout, /"status":"live"/)

		const ended = await runCli(['meetings', 'end', id], url)
		assert.equal(ended.code, 0)

		const created2 = await runCli(['meetings', 'create', 'CLI Second', '--mode', 'mic'], url)
		assert.equal(created2.code, 0)
		const id2 = (JSON.parse(created2.stdout) as { meeting: { id: string } }).meeting.id
		await runCli(['meetings', 'start', id2], url)
		await runCli(['meetings', 'end', id2], url)

		const shown = await runCli(['meetings', 'show', id], url)
		assert.equal(shown.code, 0)
		assert.match(shown.stdout, /"status":"completed"/)

		const list = await runCli(['meetings', 'list', '--q', 'CLI'], url)
		assert.equal(list.code, 0)
		assert.match(list.stdout, /CLI Review/)

		const plugins = await runCli(['plugins', 'list'], url)
		assert.equal(plugins.code, 0)
		assert.match(plugins.stdout, /pptx-deck/)

		const ran = await runCli(['plugins', 'run', 'weekly-report', 'follow-up-email', id], url)
		assert.equal(ran.code, 0)
		assert.match(ran.stdout, /"status":"succeeded"/)

		const workspaceRun = await runCli(
			['plugins', 'run', 'weekly-report', 'weekly-digest', `${id},${id2}`],
			url,
		)
		assert.equal(workspaceRun.code, 0)
		assert.match(workspaceRun.stdout, /"status":"succeeded"/)

		const rebuild = await runCli(['workspace', 'rebuild'], url)
		assert.equal(rebuild.code, 0)
		assert.match(rebuild.stdout, /"rebuiltMeetings":2/)

		const missingShow = await runCli(['meetings', 'show', 'nonexistent-id'], url)
		assert.equal(missingShow.code, 1)
		assert.match(missingShow.stdout, /Daemon error: HTTP 404/)

		// Milestone 4 CLI automation subset (meetings upsert, attach, actions list)
		const upsertCli = await runCli(
			[
				'meetings',
				'upsert',
				'--external-key',
				'cal:cli-1',
				'--title',
				'CLI Scheduled Sync',
				'--start',
				'2026-12-18T14:00:00Z',
				'--series',
				'CLI Series',
				'--attendees-json',
				'[{"name":"Alice"}]',
			],
			url,
		)
		assert.equal(upsertCli.code, 0)
		const upsertedId = (JSON.parse(upsertCli.stdout) as { meeting: { id: string } }).meeting.id

		const attachCli = await runCli(
			[
				'meetings',
				'attach',
				upsertedId,
				'--section',
				'cli-notes',
				'--title',
				'From CLI',
				'--text',
				'Context attached via CLI',
			],
			url,
		)
		assert.equal(attachCli.code, 0)
		assert.match(attachCli.stdout, /"contextSectionsCount":1/)

		daemon.vault.saveNotes(upsertedId, {
			overview: 'CLI summary',
			decisions: [],
			actions: [{ id: 'act-cli-1', text: 'Run cron script', done: false }],
			risks: [],
			chapters: [],
		})
		const actionsCli = await runCli(['actions', 'list', '--status', 'open'], url)
		assert.equal(actionsCli.code, 0)
		assert.match(actionsCli.stdout, /act-cli-1/)

		const badUpsertCli = await runCli(['meetings', 'upsert', '--title', 'Missing key'], url)
		assert.equal(badUpsertCli.code, 1)

		const unknown = await runCli(['bogus'], url)
		assert.equal(unknown.code, 1)

		// Real entrypoint subprocess tests (#1): `mcp serve` without `--url`, missing `--url` value, and remote `--url` rejection
		const cliEntry = fileURLToPath(new URL('./index.ts', import.meta.url))
		const spawnCli = (argv: string[], stdinPayload?: string) =>
			new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
				const child = spawn(process.execPath, [cliEntry, ...argv], {
					env: { ...process.env, ROSO_DAEMON_PORT: new URL(url).port },
					stdio: ['pipe', 'pipe', 'pipe'],
				})
				let stdout = ''
				let stderr = ''
				child.stdout.on('data', (d) => {
					stdout += d.toString()
				})
				child.stderr.on('data', (d) => {
					stderr += d.toString()
				})
				child.on('error', reject)
				child.on('close', (code) => resolve({ code, stdout, stderr }))
				if (stdinPayload !== undefined) child.stdin.write(stdinPayload)
				child.stdin.end()
			})

		const mcpProc = await spawnCli(
			['mcp', 'serve'],
			`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
		)
		assert.equal(mcpProc.code, 0)
		const initLine = mcpProc.stdout
			.trim()
			.split('\n')
			.map((l) => JSON.parse(l) as { id?: number; result?: { serverInfo?: { name?: string } } })
			.find((m) => m.id === 1)
		assert.equal(initLine?.result?.serverInfo?.name, 'roso-mcp')

		const missingUrlVal = await spawnCli(['meetings', 'list', '--url'])
		assert.equal(missingUrlVal.code, 1)
		assert.match(missingUrlVal.stderr, /Missing value for --url/)

		const remoteUrlMcp = await spawnCli(['mcp', 'serve', '--url', 'https://evil.example.com'])
		assert.equal(remoteUrlMcp.code, 1)
	})
})
