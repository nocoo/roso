import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import WebSocket from 'ws'
import type { LiveWsEvent, PluginRunRecord } from '../shared/types.ts'
import { createDaemon } from './index.ts'
import { MockLlmProvider, MockSttProvider } from './providers.ts'

const cleanupTasks: Array<() => Promise<void> | void> = []

afterEach(async () => {
	while (cleanupTasks.length > 0) {
		const fn = cleanupTasks.pop()
		if (fn) await fn()
	}
})

function buildToneBase64(samples = 1600): string {
	const buf = Buffer.alloc(samples * 2)
	for (let i = 0; i < samples; i++) {
		buf.writeInt16LE(Math.round(Math.sin(i * 0.25) * 6000), i * 2)
	}
	return buf.toString('base64')
}

describe('Daemon HTTP & WS contract', () => {
	it('runs end-to-end HTTP + WS meeting lifecycle, settings, audio range streaming, and Python/Node plugins in isolated temp dirs', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-daemon-test-'))
		const daemon = createDaemon({
			workspaceDir,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
		})
		daemon.server.listen(0, '127.0.0.1')
		await once(daemon.server, 'listening')

		cleanupTasks.push(async () => {
			await daemon.close()
			rmSync(workspaceDir, { recursive: true, force: true })
		})

		const addr = daemon.server.address()
		assert.ok(addr && typeof addr !== 'string')
		const baseUrl = `http://127.0.0.1:${addr.port}`
		const wsUrl = `ws://127.0.0.1:${addr.port}/api/ws`

		// 1. Live & Origin protection
		const liveRes = await fetch(`${baseUrl}/api/live`)
		assert.equal(liveRes.status, 200)
		const liveJson = (await liveRes.json()) as { status: string; service: string }
		assert.equal(liveJson.status, 'ok')

		const evilRes = await fetch(`${baseUrl}/api/meetings`, {
			headers: { Origin: 'https://evil.example' },
		})
		assert.equal(evilRes.status, 403)

		// 2. Connect WS client & reject evil WS origin
		await assert.rejects(
			() =>
				new Promise<void>((resolveWs, rejectWs) => {
					const evilWs = new WebSocket(wsUrl, {
						headers: { Origin: 'https://evil.example' },
					})
					evilWs.on('open', () => resolveWs())
					evilWs.on('error', (err) => rejectWs(err))
				}),
		)

		const wsEvents: LiveWsEvent[] = []
		const ws = new WebSocket(wsUrl)
		await once(ws, 'open')
		ws.on('message', (raw) => {
			wsEvents.push(JSON.parse(raw.toString()) as LiveWsEvent)
		})
		cleanupTasks.push(() => ws.terminate())

		// 3. Settings & Glossary endpoints
		const putSettings = await fetch(`${baseUrl}/api/settings`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				theme: 'dark',
				llm: { reasoningEffort: 'high' },
				translationLlm: { model: 'group/coding', reasoningEffort: 'low' },
			}),
		})
		assert.equal(putSettings.status, 200)
		const settingsJson = (await putSettings.json()) as {
			settings: {
				theme: string
				llm: { reasoningEffort: string }
				translationLlm: { model: string; reasoningEffort: string; hasApiKey: boolean }
			}
		}
		assert.equal(settingsJson.settings.theme, 'dark')
		assert.equal(settingsJson.settings.llm.reasoningEffort, 'high')
		assert.equal(settingsJson.settings.translationLlm.model, 'group/coding')
		assert.equal(settingsJson.settings.translationLlm.reasoningEffort, 'low')
		assert.equal(settingsJson.settings.translationLlm.hasApiKey, true)

		const probeLlm = await fetch(`${baseUrl}/api/settings/test`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ target: 'llm' }),
		})
		assert.equal(probeLlm.status, 200)
		assert.equal(((await probeLlm.json()) as { ok: boolean }).ok, true)

		const probeTranslationLlm = await fetch(`${baseUrl}/api/settings/test`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ target: 'translationLlm' }),
		})
		assert.equal(probeTranslationLlm.status, 200)
		assert.equal(((await probeTranslationLlm.json()) as { ok: boolean }).ok, true)

		const putGlossary = await fetch(`${baseUrl}/api/glossary`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ terms: ['Rosō', 'Magpie', 'MAI-Transcribe-2.5'] }),
		})
		assert.equal(putGlossary.status, 200)

		// 4. Create -> Start -> Ingest PCM -> Annotate -> Copilot -> End
		const createRes = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				title: 'Integration Architecture Sync',
				scene: '技术评审',
				mode: 'dual',
				agenda: '对齐 app.sqlite 与插件架构',
			}),
		})
		assert.equal(createRes.status, 201)
		const { meeting: created } = (await createRes.json()) as { meeting: { id: string } }

		const startRes = await fetch(`${baseUrl}/api/meetings/${created.id}/start`, {
			method: 'POST',
		})
		assert.equal(startRes.status, 200)

		const pcmB64 = buildToneBase64(1600)
		for (let i = 0; i < 6; i++) {
			const ing1 = await fetch(`${baseUrl}/api/meetings/${created.id}/ingest-pcm`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ track: 'mic', pcmBase64: pcmB64 }),
			})
			assert.equal(ing1.status, 200)
			const ing2 = await fetch(`${baseUrl}/api/meetings/${created.id}/ingest-pcm`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ track: 'remote', pcmBase64: pcmB64 }),
			})
			assert.equal(ing2.status, 200)
		}

		await new Promise((r) => setTimeout(r, 80))

		const annRes = await fetch(`${baseUrl}/api/meetings/${created.id}/annotations`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				scope: 'workspace',
				targetId: 'summary',
				quote: '双库架构',
				note: '明确 app.sqlite 权限为 0600',
			}),
		})
		assert.equal(annRes.status, 201)
		await new Promise((r) => setTimeout(r, 80))

		const copilotRes = await fetch(`${baseUrl}/api/meetings/${created.id}/copilot`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ question: '配置文件存在哪？' }),
		})
		assert.equal(copilotRes.status, 200)
		assert.match(((await copilotRes.json()) as { answer: string }).answer, /app\.sqlite/)

		const endRes = await fetch(`${baseUrl}/api/meetings/${created.id}/end`, {
			method: 'POST',
		})
		assert.equal(endRes.status, 200)

		// Rename completed meeting + update series/tags via PATCH, and test tags/series REST endpoints
		const tagRes = await fetch(`${baseUrl}/api/tags`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '架构评审', color: 'blue' }),
		})
		assert.equal(tagRes.status, 201)
		const { tag: createdTag } = (await tagRes.json()) as { tag: { id: string; name: string } }

		const seriesRes = await fetch(`${baseUrl}/api/series`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '后端双周例会' }),
		})
		assert.equal(seriesRes.status, 201)
		const { series: createdSeries } = (await seriesRes.json()) as {
			series: { id: string; name: string }
		}

		const renameRes = await fetch(`${baseUrl}/api/meetings/${created.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				title: 'Integration 定稿标题',
				seriesId: createdSeries.id,
				tagIds: [createdTag.id],
			}),
		})
		assert.equal(renameRes.status, 200)
		const patchedMeeting = (
			(await renameRes.json()) as {
				meeting: { title: string; seriesId?: string; tagIds: string[] }
			}
		).meeting
		assert.equal(patchedMeeting.title, 'Integration 定稿标题')
		assert.equal(patchedMeeting.seriesId, createdSeries.id)
		assert.deepEqual(patchedMeeting.tagIds, [createdTag.id])

		const byTagRes = await fetch(`${baseUrl}/api/meetings?tag=${encodeURIComponent(createdTag.id)}`)
		assert.equal(byTagRes.status, 200)
		assert.equal(((await byTagRes.json()) as { meetings: unknown[] }).meetings.length, 1)

		const patchTagRes = await fetch(`${baseUrl}/api/tags/${encodeURIComponent(createdTag.id)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '系统架构', color: 'teal' }),
		})
		assert.equal(patchTagRes.status, 200)
		assert.equal(((await patchTagRes.json()) as { tag: { name: string } }).tag.name, '系统架构')

		const reorderRes = await fetch(`${baseUrl}/api/tags/reorder`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ids: [createdTag.id] }),
		})
		assert.equal(reorderRes.status, 200)

		const delTagRes = await fetch(`${baseUrl}/api/tags/${encodeURIComponent(createdTag.id)}`, {
			method: 'DELETE',
		})
		assert.equal(delTagRes.status, 200)

		const tempRes = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ scene: '1v1', mode: 'mic' }),
		})
		assert.equal(tempRes.status, 201)
		const { meeting: tempMeeting } = (await tempRes.json()) as {
			meeting: { id: string; title: string }
		}
		assert.match(tempMeeting.title, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 会议$/)
		await fetch(`${baseUrl}/api/meetings/${tempMeeting.id}/start`, { method: 'POST' })
		const earlyRename = await fetch(`${baseUrl}/api/meetings/${tempMeeting.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: '不允许中途手改' }),
		})
		assert.equal(earlyRename.status, 400)
		const discardRes = await fetch(`${baseUrl}/api/meetings/${tempMeeting.id}/discard`, {
			method: 'POST',
		})
		assert.equal(discardRes.status, 200)
		const afterDiscard = await fetch(`${baseUrl}/api/meetings/${tempMeeting.id}`)
		assert.equal(afterDiscard.status, 404)

		// 5. Audio HTTP Range streaming
		const audioRangeRes = await fetch(`${baseUrl}/api/meetings/${created.id}/audio/mic`, {
			headers: { Range: 'bytes=0-43' },
		})
		assert.equal(audioRangeRes.status, 206)
		const wavHeader = Buffer.from(await audioRangeRes.arrayBuffer())
		assert.equal(wavHeader.subarray(0, 4).toString('ascii'), 'RIFF')

		// 6. Run Python stdio pptx-deck plugin and download generated .pptx artifact
		const pptxRes = await fetch(`${baseUrl}/api/plugins/pptx-deck/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'generate-meeting-pptx',
				scope: 'meeting',
				meetingIds: [created.id],
				inputs: { audience: '技术评审', maxSlides: 6 },
			}),
		})
		assert.equal(pptxRes.status, 200)
		const { run } = (await pptxRes.json()) as { run: PluginRunRecord }
		assert.equal(run.status, 'succeeded')
		const fileRes = run.results.find((r) => r.kind === 'file')
		assert.ok(fileRes && fileRes.kind === 'file')

		const dlRes = await fetch(
			`${baseUrl}/api/artifacts/download?path=${encodeURIComponent(fileRes.artifactRelPath)}`,
		)
		assert.equal(dlRes.status, 200)
		const pptxBytes = Buffer.from(await dlRes.arrayBuffer())
		assert.equal(pptxBytes.subarray(0, 2).toString('ascii'), 'PK')

		// Path traversal blocked
		const travRes = await fetch(`${baseUrl}/api/artifacts/download?path=../../etc/passwd`)
		assert.equal(travRes.status, 403)

		assert.ok(wsEvents.some((e) => e.type === 'transcript_committed'))
		assert.ok(wsEvents.some((e) => e.type === 'plugin_run'))
	})
})
