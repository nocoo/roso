import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ComputeBatchSttProvider } from '../server/compute/transcribeCompute.ts'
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

function writeTinyWav(filePath: string): void {
	const numSamples = 16_000
	const buf = Buffer.alloc(44 + numSamples * 2)
	buf.write('RIFF', 0)
	buf.writeUInt32LE(36 + numSamples * 2, 4)
	buf.write('WAVEfmt ', 8)
	buf.writeUInt32LE(16, 16)
	buf.writeUInt16LE(1, 20)
	buf.writeUInt16LE(1, 22)
	buf.writeUInt32LE(16_000, 24)
	buf.writeUInt32LE(32_000, 28)
	buf.writeUInt16LE(2, 32)
	buf.writeUInt16LE(16, 34)
	buf.write('data', 36)
	buf.writeUInt32LE(numSamples * 2, 40)
	mkdirSync(dirname(filePath), { recursive: true })
	writeFileSync(filePath, buf)
}

describe('roso CLI', () => {
	it('provides full stateless substrate parity, CAS exit code 2, stdin/file payloads, and daemon operations', async () => {
		const help = await runCli(['--help'], 'http://127.0.0.1:1')
		assert.equal(help.code, 0)
		assert.match(help.stdout, /roso compute transcribe/)
		assert.match(help.stdout, /roso docs put/)

		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-cli-test-'))
		const kiwyStub: ComputeBatchSttProvider = {
			id: 'kiwy-cli-test',
			async transcribeFile() {
				return [
					{ speaker: 1, locale: 'en-US', text: 'CLI Kiwy phrase', offsetMs: 100, durationMs: 500 },
				]
			},
		}
		const daemon = createDaemon({
			workspaceDir,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
			translationLlmProvider: new MockLlmProvider(),
			computeSttProviders: { kiwy: kiwyStub },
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

		const created = await runCli(
			['meetings', 'create', 'CLI Review', '--scene', '周会', '--mode', 'dual'],
			url,
		)
		assert.equal(created.code, 0)
		const id = (JSON.parse(created.stdout) as { meeting: { id: string } }).meeting.id

		assert.equal((await runCli(['meetings', 'start', id], url)).code, 0)
		const paused = await runCli(['meetings', 'pause', id], url)
		assert.equal(paused.code, 0)
		assert.match(paused.stdout, /"status":"paused"/)
		const resumed = await runCli(['meetings', 'resume', id], url)
		assert.equal(resumed.code, 0)
		assert.match(resumed.stdout, /"status":"live"/)
		assert.equal((await runCli(['meetings', 'end', id], url)).code, 0)

		const created2 = await runCli(['meetings', 'create', 'CLI Second', '--mode', 'mic'], url)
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

		const missingShow = await runCli(['meetings', 'show', 'mtg-nonexistent'], url)
		assert.equal(missingShow.code, 1)
		assert.match(missingShow.stdout, /HTTP 404/)

		// Full stateless substrate parity via slash externalKey
		const extKey = 'org/cli:sync/1'
		const upsertCli = await runCli(
			[
				'meetings',
				'upsert',
				'--external-key',
				extKey,
				'--title',
				'CLI Scheduled Sync',
				'--status',
				'completed',
				'--start',
				'2026-12-18T14:00:00Z',
				'--series',
				'CLI Series',
				'--tags',
				'One-One,SOX',
				'--attendees-json',
				'[{"name":"Alice"}]',
				'--json',
			],
			url,
		)
		assert.equal(upsertCli.code, 0)
		const upsertedId = (JSON.parse(upsertCli.stdout) as { meeting: { id: string } }).meeting.id

		const resolved = await runCli(['meetings', 'resolve', extKey, '--json'], url)
		assert.equal(resolved.code, 0)
		assert.equal(
			(JSON.parse(resolved.stdout) as { meeting: { id: string } }).meeting.id,
			upsertedId,
		)

		const updated = await runCli(
			[
				'meetings',
				'update',
				extKey,
				'--title',
				'CLI Sync Updated',
				'--metadata-json',
				'{"ok":true}',
			],
			url,
		)
		assert.equal(updated.code, 0)
		assert.match(updated.stdout, /CLI Sync Updated/)

		// Audio inspect & stateless compute transcribe
		const detail = daemon.vault.getMeeting(upsertedId)
		assert.ok(detail)
		writeTinyWav(daemon.vault.audioPath(detail.dirName, 'remote'))

		const audioCli = await runCli(['audio', 'inspect', extKey, '--json'], url)
		assert.equal(audioCli.code, 0)
		assert.match(audioCli.stdout, /"transcribable":true/)

		const computeCli = await runCli(
			['compute', 'transcribe', extKey, '--track', 'remote', '--engine', 'kiwy', '--json'],
			url,
		)
		assert.equal(computeCli.code, 0)
		assert.match(computeCli.stdout, /CLI Kiwy phrase/)

		// Transcript get -> put (--stdin) -> 409 exit code 2 -> patch (--stdin)
		const txGet = await runCli(['transcript', 'get', extKey, '--json'], url)
		assert.equal(txGet.code, 0)
		assert.equal((JSON.parse(txGet.stdout) as { revision: number }).revision, 0)

		const turnsJson = JSON.stringify([
			{
				id: 'cli-t1',
				track: 'remote',
				speaker: 'Alice',
				text: 'First CLI turn',
				startMs: 0,
				endMs: 1000,
			},
		])
		const txPut = await runCli(
			['transcript', 'put', extKey, '--if-rev', '0', '--stdin', '--json'],
			url,
			{ stdin: turnsJson },
		)
		assert.equal(txPut.code, 0)
		assert.equal((JSON.parse(txPut.stdout) as { revision: number }).revision, 1)

		// Stale CAS revision MUST exit with code 2!
		const txConflict = await runCli(
			['transcript', 'put', extKey, '--if-rev', '0', '--stdin', '--json'],
			url,
			{ stdin: turnsJson },
		)
		assert.equal(txConflict.code, 2)
		const conflictPayload = JSON.parse(txConflict.stdout) as {
			status: number
			currentRevision: number
		}
		assert.equal(conflictPayload.status, 409)
		assert.equal(conflictPayload.currentRevision, 1)

		const txPatch = await runCli(
			['transcript', 'patch', extKey, '--if-rev', '1', '--stdin', '--json'],
			url,
			{
				stdin: JSON.stringify([
					{ op: 'update_turn', turnId: 'cli-t1', patch: { text: 'Patched CLI turn' } },
				]),
			},
		)
		assert.equal(txPatch.code, 0)
		assert.equal((JSON.parse(txPatch.stdout) as { revision: number }).revision, 2)

		// Notes get & put + actions set
		const notesGet = await runCli(['notes', 'get', extKey, '--json'], url)
		assert.equal(notesGet.code, 0)
		const notesPut = await runCli(
			['notes', 'put', extKey, '--if-rev', '0', '--stdin', '--json'],
			url,
			{
				stdin: JSON.stringify({
					overview: 'CLI summary',
					decisions: ['Ship CLI'],
					actions: [{ id: 'act-cli-1', text: 'Run cron script', owner: 'Alice', done: false }],
				}),
			},
		)
		assert.equal(notesPut.code, 0)

		const actionsCli = await runCli(['actions', 'list', '--status', 'open'], url)
		assert.equal(actionsCli.code, 0)
		assert.match(actionsCli.stdout, /act-cli-1/)

		const actionDone = await runCli(
			['actions', 'set', extKey, 'act-cli-1', '--done', 'true', '--json'],
			url,
		)
		assert.equal(actionDone.code, 0)
		assert.equal((JSON.parse(actionDone.stdout) as { changed: boolean }).changed, true)

		const actionDismissBatch = await runCli(
			['actions', 'batch', extKey, '--dismissed', 'true', '--ids', 'act-cli-1', '--json'],
			url,
		)
		assert.equal(actionDismissBatch.code, 0)
		assert.equal(
			(JSON.parse(actionDismissBatch.stdout) as { updatedCount: number }).updatedCount,
			1,
		)

		const actionsDismissed = await runCli(['actions', 'list', '--status', 'dismissed'], url)
		assert.equal(actionsDismissed.code, 0)
		assert.match(actionsDismissed.stdout, /act-cli-1/)

		// Docs put (--text & --stdin), list, get, rm with CAS
		const docPut = await runCli(
			[
				'docs',
				'put',
				extKey,
				'cli-brief',
				'--kind',
				'context',
				'--title',
				'From CLI',
				'--text',
				'Context attached via CLI QuartzCliToken',
				'--json',
			],
			url,
		)
		assert.equal(docPut.code, 0)
		assert.equal((JSON.parse(docPut.stdout) as { doc: { revision: number } }).doc.revision, 1)

		const docList = await runCli(['docs', 'list', extKey, '--kind', 'context', '--json'], url)
		assert.equal(docList.code, 0)
		assert.match(docList.stdout, /cli-brief/)

		const docGet = await runCli(['docs', 'get', extKey, 'cli-brief', '--json'], url)
		assert.equal(docGet.code, 0)
		assert.match(docGet.stdout, /QuartzCliToken/)

		const docRmConflict = await runCli(
			['docs', 'rm', extKey, 'cli-brief', '--if-rev', '99', '--json'],
			url,
		)
		assert.equal(docRmConflict.code, 2)

		const docRm = await runCli(['docs', 'rm', extKey, 'cli-brief', '--if-rev', '1', '--json'], url)
		assert.equal(docRm.code, 0)

		// People, tags, series, glossary, search parity
		const personUp = await runCli(['people', 'upsert', '--name', 'Bob CLI', '--title', 'EM'], url)
		assert.equal(personUp.code, 0)
		const personId = (JSON.parse(personUp.stdout) as { person: { id: string } }).person.id
		assert.equal((await runCli(['people', 'list', '--q', 'Bob'], url)).code, 0)
		assert.equal((await runCli(['people', 'delete', personId], url)).code, 0)

		const tagCreated = await runCli(['tags', 'create', 'CliTag', '--color', 'teal'], url)
		assert.equal(tagCreated.code, 0)
		const tagId = (JSON.parse(tagCreated.stdout) as { tag: { id: string } }).tag.id
		assert.equal((await runCli(['tags', 'list'], url)).code, 0)
		assert.equal((await runCli(['tags', 'delete', tagId], url)).code, 0)

		const serA = await runCli(['series', 'create', 'CliSerA'], url)
		const serB = await runCli(['series', 'create', 'CliSerB'], url)
		const serAId = (JSON.parse(serA.stdout) as { seriesItem: { id: string } }).seriesItem.id
		const serBId = (JSON.parse(serB.stdout) as { seriesItem: { id: string } }).seriesItem.id
		assert.equal((await runCli(['series', 'list'], url)).code, 0)
		assert.equal((await runCli(['series', 'merge', serAId, serBId], url)).code, 0)
		assert.equal((await runCli(['series', 'delete', serBId], url)).code, 0)

		assert.equal((await runCli(['glossary', 'add', 'SubstrateCliTerm'], url)).code, 0)
		const glossGet = await runCli(['glossary', 'get'], url)
		assert.equal(glossGet.code, 0)
		assert.match(glossGet.stdout, /SubstrateCliTerm/)

		const searchRes = await runCli(['search', 'CLI Sync Updated', '--limit', '5'], url)
		assert.equal(searchRes.code, 0)
		assert.match(searchRes.stdout, /CLI Sync Updated/)

		const badUpsertCli = await runCli(['meetings', 'upsert', '--title', 'Missing key'], url)
		assert.equal(badUpsertCli.code, 1)

		const unknown = await runCli(['bogus'], url)
		assert.equal(unknown.code, 1)

		// Real entrypoint subprocess tests: `live` with ROSO_DAEMON_PORT and missing `--url` value rejection
		const cliEntry = fileURLToPath(new URL('./index.ts', import.meta.url))
		const spawnCli = (argv: string[]) =>
			new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
				const child = spawn(process.execPath, [cliEntry, ...argv], {
					env: { ...process.env, ROSO_DAEMON_PORT: new URL(url).port },
					stdio: ['ignore', 'pipe', 'pipe'],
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
			})

		const liveProc = await spawnCli(['live'])
		assert.equal(liveProc.code, 0)
		assert.match(liveProc.stdout, /roso-daemon/)

		const missingUrlVal = await spawnCli(['meetings', 'list', '--url'])
		assert.equal(missingUrlVal.code, 1)
		assert.match(missingUrlVal.stderr, /Missing value for --url/)
	})
})
