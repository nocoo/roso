import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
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

		const created = await runCli(['meetings', 'create', 'CLI Review', '--mode', 'dual'], url)
		assert.equal(created.code, 0)
		const createdJson = JSON.parse(created.stdout) as { meeting: { id: string } }
		const id = createdJson.meeting.id

		const started = await runCli(['meetings', 'start', id], url)
		assert.equal(started.code, 0)

		const ended = await runCli(['meetings', 'end', id], url)
		assert.equal(ended.code, 0)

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

		const rebuild = await runCli(['workspace', 'rebuild'], url)
		assert.equal(rebuild.code, 0)
		assert.match(rebuild.stdout, /"rebuiltMeetings":1/)

		const unknown = await runCli(['bogus'], url)
		assert.equal(unknown.code, 1)
	})
})
