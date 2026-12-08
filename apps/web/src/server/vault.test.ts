import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { WorkspaceVault } from './vault.ts'

const tempDirs: string[] = []

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
})

describe('WorkspaceVault', () => {
	it('initializes workspace structure and creates meeting artifacts on disk', () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-vault-'))
		tempDirs.push(root)

		const vault = new WorkspaceVault(root)
		try {
			assert.equal(existsSync(join(root, '.roso', 'index.sqlite')), true)
			assert.equal(existsSync(join(root, 'glossary.md')), true)

			const created = vault.createMeeting({
				title: '架构评审 Architecture Review',
				scenario: 'tech-review',
				agenda: 'Align on Workspace Vault and STT abstraction',
			})

			assert.equal(created.title, '架构评审 Architecture Review')
			assert.equal(created.scenario, 'tech-review')
			assert.equal(created.translation.enabled, false)

			const meetingDir = join(root, 'meetings', created.dirName)
			assert.equal(existsSync(join(meetingDir, 'audio')), true)
			assert.equal(existsSync(join(meetingDir, 'meta.json')), true)
			assert.equal(existsSync(join(meetingDir, 'context.md')), true)
			assert.equal(existsSync(join(meetingDir, 'transcript.md')), true)
			assert.equal(existsSync(join(meetingDir, 'workspace.md')), true)
			assert.equal(existsSync(join(meetingDir, 'notes.md')), true)

			const contextMd = readFileSync(join(meetingDir, 'context.md'), 'utf8')
			assert.match(contextMd, /Align on Workspace Vault/)

			const fallback = vault.createMeeting({ title: '   ' })
			assert.equal(fallback.title, '未命名会议')

			const list = vault.listMeetings()
			assert.equal(list.length, 2)
		} finally {
			vault.close()
		}
	})
})
