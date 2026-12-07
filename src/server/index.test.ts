import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createDaemon } from './index.ts'

const cleanupTasks: Array<() => Promise<void> | void> = []

afterEach(async () => {
	while (cleanupTasks.length > 0) {
		const fn = cleanupTasks.pop()
		if (fn) await fn()
	}
})

describe('Daemon HTTP contract', () => {
	it('serves /api/live, creates and lists meetings in an isolated vault, and rejects bad origins', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-daemon-test-'))
		const daemon = createDaemon({ workspaceDir })
		daemon.server.listen(0, '127.0.0.1')
		await once(daemon.server, 'listening')

		cleanupTasks.push(async () => {
			await daemon.close()
			rmSync(workspaceDir, { recursive: true, force: true })
		})

		const addr = daemon.server.address()
		assert.ok(addr && typeof addr !== 'string')
		const baseUrl = `http://127.0.0.1:${addr.port}`

		const liveRes = await fetch(`${baseUrl}/api/live`)
		assert.equal(liveRes.status, 200)
		const liveJson = (await liveRes.json()) as { status: string; service: string }
		assert.equal(liveJson.status, 'ok')
		assert.equal(liveJson.service, 'roso-daemon')

		const evilRes = await fetch(`${baseUrl}/api/meetings`, {
			headers: { Origin: 'https://evil.example' },
		})
		assert.equal(evilRes.status, 403)

		const createRes = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Integration Smoke Meeting', scenario: 'general' }),
		})
		assert.equal(createRes.status, 201)

		const listRes = await fetch(`${baseUrl}/api/meetings`)
		assert.equal(listRes.status, 200)
		const listJson = (await listRes.json()) as { meetings: Array<{ title: string }> }
		assert.equal(listJson.meetings.length, 1)
		assert.equal(listJson.meetings[0]?.title, 'Integration Smoke Meeting')
	})
})
