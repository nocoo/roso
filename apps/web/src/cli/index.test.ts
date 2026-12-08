import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createDaemon } from '../server/index.ts'
import { runCli } from './index.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()
		if (fn) await fn()
	}
})

describe('roso CLI', () => {
	it('prints help and queries live + meetings against a real daemon', async () => {
		const help = await runCli(['--help'], 'http://127.0.0.1:1')
		assert.equal(help.code, 0)
		assert.match(help.stdout, /roso meetings list/)

		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-cli-test-'))
		const daemon = createDaemon({ workspaceDir })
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

		const list = await runCli(['meetings', 'list'], url)
		assert.equal(list.code, 0)
		assert.match(list.stdout, /"meetings":\[\]/)
	})
})
