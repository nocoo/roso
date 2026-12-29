import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import WebSocket from 'ws'
import type { LiveWsEvent, PluginRunRecord } from '../shared/types.ts'
import { createDaemon } from './index.ts'
import { MockLlmProvider, MockSttProvider } from './providers.ts'
import { tokenizeLosslessPieces } from './timeline.ts'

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
			translationLlmProvider: new MockLlmProvider(),
			helperHttpUrl: 'http://127.0.0.1:1',
			helperWsUrl: 'ws://127.0.0.1:1',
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
		const liveJson = (await liveRes.json()) as {
			status: string
			service: string
			version: string
		}
		assert.equal(liveJson.status, 'ok')
		assert.equal(liveJson.version, '0.5.1')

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
		const liveRegenRes = await fetch(`${baseUrl}/api/meetings/${tempMeeting.id}/regenerate-notes`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({}),
		})
		assert.equal(liveRegenRes.status, 409)
		const livePatchRes = await fetch(`${baseUrl}/api/meetings/${tempMeeting.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				title: '记录中更新标题',
				mode: 'dual',
				scheduledStartAt: '2026-12-18T12:00:00Z',
				attendees: [{ name: 'Late Attendee' }],
			}),
		})
		assert.equal(livePatchRes.status, 200)
		const livePatchBody = (await livePatchRes.json()) as {
			skippedFields: string[]
			meeting: { title: string }
		}
		assert.equal(livePatchBody.meeting.title, '记录中更新标题')
		assert.deepEqual([...livePatchBody.skippedFields].sort(), ['mode'])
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

		// 6a. Run Node ESM pdf-report plugin and verify attachment vs ?inline=1 download
		const pdfRunRes = await fetch(`${baseUrl}/api/plugins/pdf-report/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'generate-meeting-pdf',
				scope: 'meeting',
				meetingIds: [created.id],
				inputs: { style: 'executive', includeTranscript: true },
			}),
		})
		assert.equal(pdfRunRes.status, 200)
		const { run: pdfRun } = (await pdfRunRes.json()) as { run: PluginRunRecord }
		assert.equal(pdfRun.status, 'succeeded')
		const pdfFile = pdfRun.results.find((r) => r.kind === 'file')
		assert.ok(pdfFile && pdfFile.kind === 'file')
		assert.equal(pdfFile.mimeType, 'application/pdf')

		const pdfAttachRes = await fetch(
			`${baseUrl}/api/artifacts/download?path=${encodeURIComponent(pdfFile.artifactRelPath)}`,
		)
		assert.equal(pdfAttachRes.status, 200)
		assert.equal(pdfAttachRes.headers.get('content-type'), 'application/pdf')
		assert.match(pdfAttachRes.headers.get('content-disposition') ?? '', /^attachment;/)

		const pdfInlineRes = await fetch(
			`${baseUrl}/api/artifacts/download?path=${encodeURIComponent(pdfFile.artifactRelPath)}&inline=1`,
		)
		assert.equal(pdfInlineRes.status, 200)
		assert.equal(pdfInlineRes.headers.get('content-type'), 'application/pdf')
		assert.match(pdfInlineRes.headers.get('content-disposition') ?? '', /^inline;/)
		const pdfBytes = Buffer.from(await pdfInlineRes.arrayBuffer())
		assert.equal(pdfBytes.subarray(0, 8).toString('ascii'), '%PDF-1.4')

		// 6a-2. Run transcript-export plugin (format: all) and verify HTML sandbox CSP + PDF + MD downloads
		const txRunRes = await fetch(`${baseUrl}/api/plugins/transcript-export/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'export-transcript',
				scope: 'meeting',
				meetingIds: [created.id],
				inputs: { format: 'all', polishMode: 'verbatim', includeTimestamps: true },
			}),
		})
		assert.equal(txRunRes.status, 200)
		const { run: txRun } = (await txRunRes.json()) as { run: PluginRunRecord }
		assert.equal(txRun.status, 'succeeded')
		const txHtmlFile = txRun.results.find((r) => r.kind === 'file' && r.fileName.endsWith('.html'))
		const txMdFile = txRun.results.find((r) => r.kind === 'file' && r.fileName.endsWith('.md'))
		assert.ok(txHtmlFile && txHtmlFile.kind === 'file')
		assert.ok(txMdFile && txMdFile.kind === 'file')

		const txHtmlInlineRes = await fetch(
			`${baseUrl}/api/artifacts/download?path=${encodeURIComponent(txHtmlFile.artifactRelPath)}&inline=1`,
		)
		assert.equal(txHtmlInlineRes.status, 200)
		assert.equal(txHtmlInlineRes.headers.get('content-type'), 'text/html; charset=utf-8')
		assert.match(txHtmlInlineRes.headers.get('content-security-policy') ?? '', /^sandbox /)
		const txHtmlBody = await txHtmlInlineRes.text()
		assert.ok(txHtmlBody.startsWith('<!DOCTYPE html>'))

		const txMdAttachRes = await fetch(
			`${baseUrl}/api/artifacts/download?path=${encodeURIComponent(txMdFile.artifactRelPath)}`,
		)
		assert.equal(txMdAttachRes.status, 200)
		assert.equal(txMdAttachRes.headers.get('content-type'), 'text/markdown; charset=utf-8')

		// 6b. DELETE /api/meetings/:id (404 for unknown, 200 for completed meeting)
		const deleteMissing = await fetch(`${baseUrl}/api/meetings/missing-id`, {
			method: 'DELETE',
		})
		assert.equal(deleteMissing.status, 404)

		const extraToDelete = (await (
			await fetch(`${baseUrl}/api/meetings`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ title: '待删除的已完成会议', scene: '周会', mode: 'mic' }),
			})
		).json()) as { meeting: { id: string } }
		await fetch(`${baseUrl}/api/meetings/${extraToDelete.meeting.id}/start`, { method: 'POST' })
		await fetch(`${baseUrl}/api/meetings/${extraToDelete.meeting.id}/end`, { method: 'POST' })

		const deleteRes = await fetch(`${baseUrl}/api/meetings/${extraToDelete.meeting.id}`, {
			method: 'DELETE',
		})
		assert.equal(deleteRes.status, 200)
		const afterDelete = await fetch(`${baseUrl}/api/meetings/${extraToDelete.meeting.id}`)
		assert.equal(afterDelete.status, 404)

		// Path traversal blocked
		const travRes = await fetch(`${baseUrl}/api/artifacts/download?path=../../etc/passwd`)
		assert.equal(travRes.status, 403)

		assert.ok(wsEvents.some((e) => e.type === 'transcript_committed'))
		assert.ok(wsEvents.some((e) => e.type === 'plugin_run'))
	})

	it('covers pause/resume, live translation, action toggling, plugin enablement, workspace switching, reveal, and error contracts', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-daemon-edge-'))
		const altWorkspaceDir = mkdtempSync(join(tmpdir(), 'roso-daemon-alt-'))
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

		cleanupTasks.push(async () => {
			await daemon.close()
			rmSync(workspaceDir, { recursive: true, force: true })
			rmSync(altWorkspaceDir, { recursive: true, force: true })
		})

		const addr = daemon.server.address()
		assert.ok(addr && typeof addr !== 'string')
		const baseUrl = `http://127.0.0.1:${addr.port}`

		// Invalid WS upgrade path returns 404
		await assert.rejects(
			() =>
				new Promise<void>((resolveWs, rejectWs) => {
					const badWs = new WebSocket(`ws://127.0.0.1:${addr.port}/api/unknown-ws`)
					badWs.on('open', () => resolveWs())
					badWs.on('error', (err) => rejectWs(err))
				}),
		)

		// STT probe endpoint
		const probeStt = await fetch(`${baseUrl}/api/settings/test`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ target: 'stt' }),
		})
		assert.equal(probeStt.status, 200)
		assert.equal(((await probeStt.json()) as { ok: boolean }).ok, true)

		// GET tags / series / glossary
		assert.equal((await fetch(`${baseUrl}/api/tags`)).status, 200)
		assert.equal((await fetch(`${baseUrl}/api/series`)).status, 200)
		assert.equal((await fetch(`${baseUrl}/api/glossary`)).status, 200)

		// Create 2 meetings, exercise pause/resume, translation toggle, action toggle, and cross-meeting plugins
		const m1Res = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Pause & Translate Sync', scene: '周会', mode: 'dual' }),
		})
		assert.equal(m1Res.status, 201)
		const { meeting: m1 } = (await m1Res.json()) as { meeting: { id: string } }

		assert.equal(
			(await fetch(`${baseUrl}/api/meetings/${m1.id}/start`, { method: 'POST' })).status,
			200,
		)
		const pcmB64 = buildToneBase64(1600)
		for (let i = 0; i < 4; i++) {
			await fetch(`${baseUrl}/api/meetings/${m1.id}/ingest-pcm`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ track: 'remote', pcmBase64: pcmB64 }),
			})
		}

		// Translation update + invalid translation patch
		const trRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/translation`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ enabled: true, targetLang: 'en', scope: 'all' }),
		})
		assert.equal(trRes.status, 200)
		const badTrRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/translation`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ targetLang: 'fr' }),
		})
		assert.equal(badTrRes.status, 400)

		// Keep-alive & speaker-override endpoints
		const keepAliveRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/keep-alive`, {
			method: 'POST',
		})
		assert.equal(keepAliveRes.status, 200)
		assert.equal(((await keepAliveRes.json()) as { ok: boolean }).ok, true)

		const badOverrideRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/speaker-override`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ track: 'invalid', targetSpeaker: '' }),
		})
		assert.equal(badOverrideRes.status, 400)

		const overrideRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/speaker-override`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				track: 'remote',
				targetSpeaker: 'Xiaolin',
				applyToRecentRun: true,
			}),
		})
		assert.equal(overrideRes.status, 200)
		const overrideBody = (await overrideRes.json()) as { targetSpeaker: string }
		assert.equal(overrideBody.targetSpeaker, 'Xiaolin')

		// Pause -> Resume -> End
		const pauseRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/pause`, { method: 'POST' })
		assert.equal(pauseRes.status, 200)
		assert.equal(
			((await pauseRes.json()) as { meeting: { status: string } }).meeting.status,
			'paused',
		)
		const resumeRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/resume`, { method: 'POST' })
		assert.equal(resumeRes.status, 200)
		assert.equal(
			((await resumeRes.json()) as { meeting: { status: string } }).meeting.status,
			'live',
		)
		const end1 = await fetch(`${baseUrl}/api/meetings/${m1.id}/end`, { method: 'POST' })
		assert.equal(end1.status, 200)
		const ended1 = (await end1.json()) as {
			meeting: { id: string; notes: { actions: Array<{ id: string; done: boolean }> } }
		}
		const firstAction = ended1.meeting.notes.actions[0]
		assert.ok(firstAction)
		const toggleRes = await fetch(
			`${baseUrl}/api/meetings/${m1.id}/actions/${encodeURIComponent(firstAction.id)}/toggle`,
			{ method: 'POST' },
		)
		assert.equal(toggleRes.status, 200)
		const toggledDetail = (await toggleRes.json()) as {
			meeting: { notes: { actions: Array<{ id: string; done: boolean }> } }
		}
		assert.equal(toggledDetail.meeting.notes.actions[0]?.done, !firstAction.done)

		// Resuming a completed meeting transitions it back to live and preserves turns
		const resumeCompletedRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/resume`, {
			method: 'POST',
		})
		assert.equal(resumeCompletedRes.status, 200)
		assert.equal(
			((await resumeCompletedRes.json()) as { meeting: { status: string } }).meeting.status,
			'live',
		)
		const reEndRes = await fetch(`${baseUrl}/api/meetings/${m1.id}/end`, { method: 'POST' })
		assert.equal(reEndRes.status, 200)
		assert.equal(
			((await reEndRes.json()) as { meeting: { status: string } }).meeting.status,
			'completed',
		)

		// /api/live exposes recentTelemetry events collected from orchestrator actions
		const liveAfter = (await (await fetch(`${baseUrl}/api/live`)).json()) as {
			recentTelemetry?: Array<{ id: string; kind: string; status: string }>
		}
		assert.ok(Array.isArray(liveAfter.recentTelemetry))
		assert.ok(liveAfter.recentTelemetry.length > 0)
		assert.ok(liveAfter.recentTelemetry.some((entry) => entry.kind === 'stt'))

		// Second completed meeting for workspace-scope cross-meeting plugins
		const m2Res = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Follow-up Sync', scene: '1v1', mode: 'mic' }),
		})
		const { meeting: m2 } = (await m2Res.json()) as { meeting: { id: string } }
		await fetch(`${baseUrl}/api/meetings/${m2.id}/start`, { method: 'POST' })
		await fetch(`${baseUrl}/api/meetings/${m2.id}/ingest-pcm`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ track: 'mic', pcmBase64: pcmB64 }),
		})
		await fetch(`${baseUrl}/api/meetings/${m2.id}/end`, { method: 'POST' })

		// Cross-meeting workspace plugins: weekly-report & pptx-deck
		const digestRes = await fetch(`${baseUrl}/api/plugins/weekly-report/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'weekly-digest',
				scope: 'workspace',
				meetingIds: [m1.id, m2.id],
			}),
		})
		assert.equal(digestRes.status, 200)
		const digestRun = ((await digestRes.json()) as { run: PluginRunRecord }).run
		assert.equal(digestRun.status, 'succeeded')
		const digestFile = digestRun.results.find((r) => r.kind === 'file')
		assert.ok(digestFile && digestFile.kind === 'file')

		const multiPptxRes = await fetch(`${baseUrl}/api/plugins/pptx-deck/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'generate-multi-pptx',
				scope: 'workspace',
				meetingIds: [m1.id, m2.id],
				inputs: { deckTitle: '双会复盘', maxSlides: 6 },
			}),
		})
		assert.equal(multiPptxRes.status, 200)
		assert.equal(((await multiPptxRes.json()) as { run: PluginRunRecord }).run.status, 'succeeded')

		// Reveal valid artifact, missing artifact (404), and traversal (403)
		const revealOk = await fetch(`${baseUrl}/api/artifacts/reveal`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: digestFile.artifactRelPath }),
		})
		assert.equal(revealOk.status, 200)
		const revealMissing = await fetch(`${baseUrl}/api/artifacts/reveal`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: 'missing-artifact.md' }),
		})
		assert.equal(revealMissing.status, 404)
		const revealTrav = await fetch(`${baseUrl}/api/artifacts/reveal`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: '../../etc/passwd' }),
		})
		assert.equal(revealTrav.status, 403)

		// Disabling plugin blocks execution with 403
		await fetch(`${baseUrl}/api/settings`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ enabledPlugins: ['pptx-deck'] }),
		})
		const disabledRun = await fetch(`${baseUrl}/api/plugins/weekly-report/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'weekly-digest',
				scope: 'workspace',
				meetingIds: [m1.id],
			}),
		})
		assert.equal(disabledRun.status, 403)

		// Validation & 404 contracts
		assert.equal(
			(
				await fetch(`${baseUrl}/api/meetings/${m1.id}/copilot`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ question: '   ' }),
				})
			).status,
			400,
		)
		assert.equal(
			(
				await fetch(`${baseUrl}/api/meetings/${m1.id}/annotations`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ scope: 'invalid', targetId: '', note: '' }),
				})
			).status,
			400,
		)
		assert.equal(
			(
				await fetch(`${baseUrl}/api/meetings/${m1.id}/ingest-pcm`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ track: 'bad', pcmBase64: '' }),
				})
			).status,
			400,
		)
		assert.equal((await fetch(`${baseUrl}/api/meetings/nonexistent`)).status, 404)
		assert.equal((await fetch(`${baseUrl}/api/meetings/nonexistent/audio/mic`)).status, 404)
		assert.equal((await fetch(`${baseUrl}/api/artifacts/download`)).status, 400)
		assert.equal((await fetch(`${baseUrl}/api/artifacts/download?path=nope.pptx`)).status, 404)
		assert.equal((await fetch(`${baseUrl}/api/unknown-route`)).status, 404)

		// Rebuild workspace index
		const rebuildRes = await fetch(`${baseUrl}/api/workspace/rebuild`, { method: 'POST' })
		assert.equal(rebuildRes.status, 200)
		assert.equal(((await rebuildRes.json()) as { rebuiltMeetings: number }).rebuiltMeetings, 2)

		// Switch workspaceRootDir live reloads empty vault
		const switchRes = await fetch(`${baseUrl}/api/settings`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ workspaceRootDir: altWorkspaceDir }),
		})
		assert.equal(switchRes.status, 200)
		const listAfterSwitch = (await (await fetch(`${baseUrl}/api/meetings`)).json()) as {
			meetings: unknown[]
		}
		assert.equal(listAfterSwitch.meetings.length, 0)
	})

	it('exposes mock STT provider in public settings when MockSttProvider is injected and isolates host Magpie keys', async () => {
		const mockDir = mkdtempSync(join(tmpdir(), 'roso-daemon-mock-stt-'))
		const unconfiguredDir = mkdtempSync(join(tmpdir(), 'roso-daemon-no-stt-'))
		const envMagpieDir = mkdtempSync(join(tmpdir(), 'roso-daemon-env-magpie-'))
		const prevGeminiKey = process.env.GEMINI_API_KEY
		const prevMagpiePath = process.env.MAGPIE_PROVIDERS_PATH
		const prevLarkyBase = process.env.LARKY_MAI_BASE_URL
		const prevLarkyKey = process.env.LARKY_API_KEY
		const prevLarkyEnvPath = process.env.LARKY_ENV_PATH
		delete process.env.GEMINI_API_KEY
		delete process.env.MAGPIE_PROVIDERS_PATH
		delete process.env.LARKY_MAI_BASE_URL
		delete process.env.LARKY_API_KEY
		delete process.env.LARKY_ENV_PATH

		try {
			const mockDaemon = createDaemon({
				workspaceDir: mockDir,
				sttProvider: new MockSttProvider(),
				llmProvider: new MockLlmProvider(),
				translationLlmProvider: new MockLlmProvider(),
				helperHttpUrl: 'http://127.0.0.1:1',
				helperWsUrl: 'ws://127.0.0.1:1',
			})
			mockDaemon.server.listen(0, '127.0.0.1')
			await once(mockDaemon.server, 'listening')
			cleanupTasks.push(async () => {
				await mockDaemon.close()
				rmSync(mockDir, { recursive: true, force: true })
			})

			const mockAddr = mockDaemon.server.address()
			assert.ok(mockAddr && typeof mockAddr !== 'string')
			const mockBase = `http://127.0.0.1:${mockAddr.port}`

			const getSettings = (await (await fetch(`${mockBase}/api/settings`)).json()) as {
				settings: { stt: { provider: string; hasApiKey: boolean; apiKeySource: string } }
			}
			assert.equal(getSettings.settings.stt.provider, 'mock')
			assert.equal(getSettings.settings.stt.hasApiKey, false)
			assert.equal(getSettings.settings.stt.apiKeySource, 'none')

			const putSettings = (await (
				await fetch(`${mockBase}/api/settings`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ theme: 'dark' }),
				})
			).json()) as {
				settings: { stt: { provider: string } }
			}
			assert.equal(putSettings.settings.stt.provider, 'mock')

			// Isolated daemon without injected sttProvider does not read host ~/.config/magpie/providers.json
			const bareDaemon = createDaemon({
				workspaceDir: unconfiguredDir,
				llmProvider: new MockLlmProvider(),
				helperHttpUrl: 'http://127.0.0.1:1',
				helperWsUrl: 'ws://127.0.0.1:1',
			})
			bareDaemon.server.listen(0, '127.0.0.1')
			await once(bareDaemon.server, 'listening')
			cleanupTasks.push(async () => {
				await bareDaemon.close()
				rmSync(unconfiguredDir, { recursive: true, force: true })
			})

			const bareAddr = bareDaemon.server.address()
			assert.ok(bareAddr && typeof bareAddr !== 'string')
			const bareBase = `http://127.0.0.1:${bareAddr.port}`

			const bareSettings = (await (await fetch(`${bareBase}/api/settings`)).json()) as {
				settings: {
					stt: {
						provider: string
						hasApiKey: boolean
						apiKeySource: string
						maiBaseUrl: string
						hasMaiApiKey: boolean
						maiApiKeySource: string
					}
				}
			}
			assert.equal(bareSettings.settings.stt.provider, 'gemini')
			assert.equal(bareSettings.settings.stt.hasApiKey, false)
			assert.equal(bareSettings.settings.stt.apiKeySource, 'none')
			assert.equal(bareSettings.settings.stt.maiBaseUrl, '')
			assert.equal(bareSettings.settings.stt.hasMaiApiKey, false)
			assert.equal(bareSettings.settings.stt.maiApiKeySource, 'none')

			const created = (await (
				await fetch(`${bareBase}/api/meetings`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ title: 'Unconfigured STT Check' }),
				})
			).json()) as { meeting: { id: string } }
			const startRes = await fetch(`${bareBase}/api/meetings/${created.meeting.id}/start`, {
				method: 'POST',
			})
			assert.equal(startRes.status, 400)
			const errBody = (await startRes.json()) as { error: string }
			assert.equal(errBody.error, 'STT_NOT_CONFIGURED')

			const bareResumeRes = await fetch(`${bareBase}/api/meetings/${created.meeting.id}/resume`, {
				method: 'POST',
			})
			assert.equal(bareResumeRes.status, 400)
			assert.equal(((await bareResumeRes.json()) as { error: string }).error, 'STT_NOT_CONFIGURED')

			// Switching bare daemon to MAI without valid Larky gateway config also returns STT_NOT_CONFIGURED
			await fetch(`${bareBase}/api/settings`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ stt: { provider: 'mai' } }),
			})
			const bareMaiStart = await fetch(`${bareBase}/api/meetings/${created.meeting.id}/start`, {
				method: 'POST',
			})
			assert.equal(bareMaiStart.status, 400)
			assert.equal(((await bareMaiStart.json()) as { error: string }).error, 'STT_NOT_CONFIGURED')

			// Explicit MAGPIE_PROVIDERS_PATH and LARKY_ENV_PATH still work when !useGlobalAppDb
			const explicitMagpieFile = join(envMagpieDir, 'providers.json')
			writeFileSync(
				explicitMagpieFile,
				JSON.stringify({ providers: [{ id: 'google', preset: 'google', key: 'env-magpie-key' }] }),
			)
			const explicitLarkyFile = join(envMagpieDir, 'roso.env')
			writeFileSync(
				explicitLarkyFile,
				'LARKY_MAI_BASE_URL=https://larky.example.com/mai\nLARKY_API_KEY=lky_test_secret\n',
			)
			process.env.MAGPIE_PROVIDERS_PATH = explicitMagpieFile
			process.env.LARKY_ENV_PATH = explicitLarkyFile

			const envMagpieDaemon = createDaemon({
				workspaceDir: envMagpieDir,
				llmProvider: new MockLlmProvider(),
				helperHttpUrl: 'http://127.0.0.1:1',
				helperWsUrl: 'ws://127.0.0.1:1',
			})
			envMagpieDaemon.server.listen(0, '127.0.0.1')
			await once(envMagpieDaemon.server, 'listening')
			cleanupTasks.push(async () => {
				await envMagpieDaemon.close()
				rmSync(envMagpieDir, { recursive: true, force: true })
			})

			const envAddr = envMagpieDaemon.server.address()
			assert.ok(envAddr && typeof envAddr !== 'string')
			const envSettings = (await (
				await fetch(`http://127.0.0.1:${envAddr.port}/api/settings`)
			).json()) as {
				settings: {
					stt: {
						provider: string
						hasApiKey: boolean
						apiKeySource: string
						maiBaseUrl: string
						hasMaiApiKey: boolean
						maiApiKeySource: string
					}
				}
			}
			assert.equal(envSettings.settings.stt.provider, 'gemini')
			assert.equal(envSettings.settings.stt.hasApiKey, true)
			assert.equal(envSettings.settings.stt.apiKeySource, 'magpie')
			assert.equal(envSettings.settings.stt.maiBaseUrl, 'https://larky.example.com/mai')
			assert.equal(envSettings.settings.stt.hasMaiApiKey, true)
			assert.equal(envSettings.settings.stt.maiApiKeySource, 'larky')
			assert.equal('maiApiKey' in envSettings.settings.stt, false)
		} finally {
			if (prevGeminiKey !== undefined) {
				process.env.GEMINI_API_KEY = prevGeminiKey
			}
			if (prevMagpiePath !== undefined) {
				process.env.MAGPIE_PROVIDERS_PATH = prevMagpiePath
			} else {
				delete process.env.MAGPIE_PROVIDERS_PATH
			}
			if (prevLarkyBase !== undefined) {
				process.env.LARKY_MAI_BASE_URL = prevLarkyBase
			}
			if (prevLarkyKey !== undefined) {
				process.env.LARKY_API_KEY = prevLarkyKey
			}
			if (prevLarkyEnvPath !== undefined) {
				process.env.LARKY_ENV_PATH = prevLarkyEnvPath
			} else {
				delete process.env.LARKY_ENV_PATH
			}
		}
	})

	it('serves Gemini 4 Live Translate REST endpoints, connection probe, and binary audio WebSocket', async () => {
		const ltDir = mkdtempSync(join(tmpdir(), 'roso-daemon-lt-'))
		const daemon = createDaemon({
			workspaceDir: ltDir,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
			translationLlmProvider: new MockLlmProvider(),
			helperHttpUrl: 'http://127.0.0.1:1',
			helperWsUrl: 'ws://127.0.0.1:1',
		})
		daemon.server.listen(0, '127.0.0.1')
		await once(daemon.server, 'listening')
		cleanupTasks.push(async () => {
			await daemon.close()
			rmSync(ltDir, { recursive: true, force: true })
		})

		const addr = daemon.server.address()
		assert.ok(addr && typeof addr !== 'string')
		const baseUrl = `http://127.0.0.1:${addr.port}`
		const wsBase = `ws://127.0.0.1:${addr.port}`

		const probeRes = await fetch(`${baseUrl}/api/settings/test`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ target: 'liveTranslate' }),
		})
		assert.equal(probeRes.status, 200)
		const probeJson = (await probeRes.json()) as { ok: boolean; message: string }
		assert.equal(probeJson.ok, true)

		const createRes = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Live Interpret Test', scene: '技术评审', mode: 'dual' }),
		})
		const { meeting } = (await createRes.json()) as { meeting: { id: string } }
		await fetch(`${baseUrl}/api/meetings/${meeting.id}/start`, { method: 'POST' })

		// Connect binary audio WS for this meeting
		const audioPackets: Buffer[] = []
		const audioWs = new WebSocket(
			`${wsBase}/api/ws/live-translate-audio?meetingId=${encodeURIComponent(meeting.id)}`,
		)
		await once(audioWs, 'open')
		audioWs.on('message', (data, isBinary) => {
			if (isBinary) {
				audioPackets.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
			}
		})

		// Enable live translate
		const putRes = await fetch(`${baseUrl}/api/meetings/${meeting.id}/live-translate`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ enabled: true, targetLanguage: 'en', outputRoute: 'browser' }),
		})
		assert.equal(putRes.status, 200)
		const putJson = (await putRes.json()) as {
			state: { enabled: boolean; targetLanguage: string; activeOutputRoute: string }
		}
		assert.equal(putJson.state.enabled, true)
		assert.equal(putJson.state.targetLanguage, 'en')
		assert.equal(putJson.state.activeOutputRoute, 'browser')

		// Wait for mock session setupComplete, then ingest remote PCM and verify binary 24kHz audio arrives
		await new Promise((r) => setTimeout(r, 35))
		const pcm = new Int16Array(1600)
		for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i * 0.15) * 4000)
		const pcmB64 = Buffer.from(pcm.buffer).toString('base64')
		await fetch(`${baseUrl}/api/meetings/${meeting.id}/ingest-pcm`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ track: 'remote', pcmBase64: pcmB64 }),
		})
		await new Promise((r) => setTimeout(r, 40))

		assert.ok(audioPackets.length > 0)
		assert.equal(audioPackets[0]?.readUInt32LE(0), 24000)

		const getState = (await (
			await fetch(`${baseUrl}/api/meetings/${meeting.id}/live-translate`)
		).json()) as { state: { enabled: boolean; translatedAudioSec: number } }
		assert.equal(getState.state.enabled, true)
		assert.ok(getState.state.translatedAudioSec > 0)

		const flushRes = await fetch(`${baseUrl}/api/meetings/${meeting.id}/live-translate/flush`, {
			method: 'POST',
		})
		assert.equal(flushRes.status, 200)

		const badRes = await fetch(`${baseUrl}/api/meetings/${meeting.id}/live-translate`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ targetLanguage: 'invalid-lang' }),
		})
		assert.equal(badRes.status, 400)

		const kiwyProbeRes = await fetch(`${baseUrl}/api/settings/test`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ target: 'kiwy' }),
		})
		assert.equal(kiwyProbeRes.status, 200)
		const kiwyProbeJson = (await kiwyProbeRes.json()) as { ok: boolean; message: string }
		assert.equal(kiwyProbeJson.ok, true)
		assert.match(kiwyProbeJson.message, /Kiwy/)

		audioWs.close()
	})

	it('serves optional Cloud Sync HTTP login redirect, status, probe, and logout endpoints cleanly', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-daemon-sync-'))
		cleanupTasks.push(() => rmSync(workspaceDir, { recursive: true, force: true }))
		const appDbPath = join(workspaceDir, 'app.sqlite')
		const daemon = createDaemon({
			workspaceDir,
			appDbPath,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
			syncAutoStart: false,
			syncFetchImpl: (async (input: string | URL | Request) => {
				const url =
					typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
				if (url.endsWith('/api/live')) {
					return new Response(JSON.stringify({ status: 'ok', service: 'roso-sync' }), {
						status: 200,
						headers: { 'Content-Type': 'application/json' },
					})
				}
				return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 })
			}) as typeof fetch,
		})
		await new Promise<void>((resolveListen) => daemon.server.listen(0, '127.0.0.1', resolveListen))
		const port = (daemon.server.address() as { port: number }).port
		const baseUrl = `http://127.0.0.1:${port}`
		cleanupTasks.push(async () => {
			await daemon.close()
		})

		const statusRes = await fetch(`${baseUrl}/api/sync/status`)
		assert.equal(statusRes.status, 200)
		const statusJson = (await statusRes.json()) as {
			status: { enabled: boolean; connected: boolean }
		}
		assert.equal(statusJson.status.enabled, false)
		assert.equal(statusJson.status.connected, false)

		const overviewRes = await fetch(`${baseUrl}/api/sync/overview`)
		assert.equal(overviewRes.status, 200)
		const overviewJson = (await overviewRes.json()) as {
			status: { connected: boolean }
			local: { counts: { totalMeetings: number } }
			remote: unknown
		}
		assert.equal(overviewJson.status.connected, false)
		assert.equal(overviewJson.remote, null)
		assert.equal(typeof overviewJson.local.counts.totalMeetings, 'number')

		const probeRes = await fetch(`${baseUrl}/api/settings/test`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ target: 'cloudSync' }),
		})
		assert.equal(probeRes.status, 200)
		const probeJson = (await probeRes.json()) as { ok: boolean }
		assert.equal(probeJson.ok, true)

		const startRes = await fetch(
			`${baseUrl}/api/sync/auth/start?origin=${encodeURIComponent('https://roso.dev.hexly.ai')}`,
			{ redirect: 'manual' },
		)
		assert.equal(startRes.status, 302)
		const location = startRes.headers.get('location') ?? ''
		assert.match(location, /^https:\/\/roso-sync\.worker\.hexly\.ai\/auth\/login\?/)
		assert.match(
			location,
			/redirect_uri=https%3A%2F%2Froso\.dev\.hexly\.ai%2Fapi%2Fsync%2Fauth%2Fcallback/,
		)

		const badCallback = await fetch(`${baseUrl}/api/sync/auth/callback?code=x&state=bad`, {
			redirect: 'manual',
		})
		assert.equal(badCallback.status, 302)
		assert.match(badCallback.headers.get('location') ?? '', /sync=error/)

		const logoutRes = await fetch(`${baseUrl}/api/sync/logout`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ revokeRemote: false }),
		})
		assert.equal(logoutRes.status, 200)
	})

	it('serves workspace usage stats and per-meeting usage summary endpoints', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-daemon-stats-'))
		cleanupTasks.push(() => rmSync(workspaceDir, { recursive: true, force: true }))
		const appDbPath = join(workspaceDir, 'app.sqlite')
		const daemon = createDaemon({
			workspaceDir,
			appDbPath,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
			syncAutoStart: false,
		})
		await new Promise<void>((resolveListen) => daemon.server.listen(0, '127.0.0.1', resolveListen))
		const port = (daemon.server.address() as { port: number }).port
		const baseUrl = `http://127.0.0.1:${port}`
		cleanupTasks.push(async () => {
			await daemon.close()
		})

		const createRes1 = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: '统计评审会', scene: '技术评审', mode: 'dual' }),
		})
		assert.equal(createRes1.status, 201)
		const { meeting: mtg1 } = (await createRes1.json()) as { meeting: { id: string } }

		const createRes2 = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: '日常周会', scene: '周会', mode: 'mic' }),
		})
		assert.equal(createRes2.status, 201)

		// Ask copilot on meeting 1 to generate real LLM usage telemetry
		const copilotRes = await fetch(`${baseUrl}/api/meetings/${mtg1.id}/copilot`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ question: '本次会议的关键结论是什么？' }),
		})
		assert.equal(copilotRes.status, 200)

		const mtgUsageRes = await fetch(`${baseUrl}/api/meetings/${mtg1.id}/usage`)
		assert.equal(mtgUsageRes.status, 200)
		const mtgUsageJson = (await mtgUsageRes.json()) as {
			usage: {
				meetingId: string
				totals: { requests: number; totalTokens: number }
				byCategory: Array<{ category: string; requests: number }>
				resources: { workspaceChars: number }
			}
		}
		assert.equal(mtgUsageJson.usage.meetingId, mtg1.id)
		assert.ok(mtgUsageJson.usage.totals.requests >= 1)
		assert.ok(mtgUsageJson.usage.totals.totalTokens > 0)
		assert.ok(mtgUsageJson.usage.byCategory.some((c) => c.category === 'llm_copilot'))
		assert.ok(mtgUsageJson.usage.resources.workspaceChars > 0)

		const missingRes = await fetch(`${baseUrl}/api/meetings/missing/usage`)
		assert.equal(missingRes.status, 404)

		const statsAllRes = await fetch(`${baseUrl}/api/stats?range=30d`)
		assert.equal(statsAllRes.status, 200)
		const statsAllJson = (await statsAllRes.json()) as {
			stats: {
				range: string
				overview: { meetingsCount: number; requests: number; totalTokens: number }
				byScene: Array<{ scene: string }>
				meetings: Array<{ id: string }>
			}
		}
		assert.equal(statsAllJson.stats.range, '30d')
		assert.equal(statsAllJson.stats.overview.meetingsCount, 2)
		assert.ok(statsAllJson.stats.overview.requests >= 1)
		assert.ok(statsAllJson.stats.overview.totalTokens > 0)
		assert.equal(statsAllJson.stats.byScene.length, 2)

		const statsSceneRes = await fetch(
			`${baseUrl}/api/stats?range=all&scene=${encodeURIComponent('技术评审')}`,
		)
		assert.equal(statsSceneRes.status, 200)
		const statsSceneJson = (await statsSceneRes.json()) as {
			stats: {
				range: string
				scene: string | null
				overview: { meetingsCount: number; requests: number }
				meetings: Array<{ id: string }>
			}
		}
		assert.equal(statsSceneJson.stats.range, 'all')
		assert.equal(statsSceneJson.stats.scene, '技术评审')
		assert.equal(statsSceneJson.stats.overview.meetingsCount, 1)
		assert.equal(statsSceneJson.stats.meetings[0]?.id, mtg1.id)
	})

	it('serves full /api/vault-ai/threads CRUD, multi-turn messaging, and regenerate endpoints', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-daemon-vai-'))
		cleanupTasks.push(() => rmSync(workspaceDir, { recursive: true, force: true }))
		const appDbPath = join(workspaceDir, 'app.sqlite')
		const daemon = createDaemon({
			workspaceDir,
			appDbPath,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
			syncAutoStart: false,
		})
		await new Promise<void>((resolveListen) => daemon.server.listen(0, '127.0.0.1', resolveListen))
		const port = (daemon.server.address() as { port: number }).port
		const baseUrl = `http://127.0.0.1:${port}`
		cleanupTasks.push(async () => {
			await daemon.close()
		})

		const resM = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'API Gateway Kickoff', scene: '技术评审', mode: 'mic' }),
		})
		assert.equal(resM.status, 201)
		const { meeting: mtg } = (await resM.json()) as { meeting: { id: string } }

		// Create thread
		const createRes = await fetch(`${baseUrl}/api/vault-ai/threads`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				mode: 'qa',
				reasoningEffort: 'medium',
				scope: { range: 'all', scene: null, seriesId: null, tagIds: [], meetingIds: [mtg.id] },
			}),
		})
		assert.equal(createRes.status, 201)
		const { thread } = (await createRes.json()) as {
			thread: { id: string; scope: { meetingIds: string[] } }
		}
		assert.deepEqual(thread.scope.meetingIds, [mtg.id])

		// Send message
		const msgRes = await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}/messages`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ question: '总结 API Gateway Kickoff 关键内容', mode: 'qa' }),
		})
		assert.equal(msgRes.status, 200)
		const msgJson = (await msgRes.json()) as {
			thread: {
				id: string
				messages: Array<{ id: string; role: string; citations: Array<{ meetingId: string }> }>
			}
			assistantMessage: { id: string; citations: Array<{ meetingId: string }> }
		}
		assert.equal(msgJson.thread.messages.length, 2)
		assert.equal(msgJson.assistantMessage.citations[0]?.meetingId, mtg.id)

		// Empty question returns 400
		const badMsgRes = await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}/messages`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ question: '   ' }),
		})
		assert.equal(badMsgRes.status, 400)

		// List & Get & Patch
		const listRes = await fetch(`${baseUrl}/api/vault-ai/threads?q=Gateway`)
		assert.equal(listRes.status, 200)
		const listJson = (await listRes.json()) as { threads: Array<{ id: string }> }
		assert.equal(listJson.threads.length, 1)

		const patchRes = await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'API 网关复盘', pinned: true }),
		})
		assert.equal(patchRes.status, 200)
		const patchJson = (await patchRes.json()) as { thread: { title: string; pinned: boolean } }
		assert.equal(patchJson.thread.title, 'API 网关复盘')
		assert.equal(patchJson.thread.pinned, true)

		const getRes = await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}`)
		assert.equal(getRes.status, 200)

		// Regenerate
		const regenRes = await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}/regenerate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ mode: 'actions' }),
		})
		assert.equal(regenRes.status, 200)

		// 404 on unknown thread
		assert.equal((await fetch(`${baseUrl}/api/vault-ai/threads/missing`)).status, 404)
		assert.equal(
			(
				await fetch(`${baseUrl}/api/vault-ai/threads/missing`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ pinned: true }),
				})
			).status,
			404,
		)
		assert.equal(
			(
				await fetch(`${baseUrl}/api/vault-ai/threads/missing/regenerate`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({}),
				})
			).status,
			404,
		)

		// Delete
		const delRes = await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}`, {
			method: 'DELETE',
		})
		assert.equal(delRes.status, 200)
		assert.equal((await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}`)).status, 404)
		assert.equal(
			(await fetch(`${baseUrl}/api/vault-ai/threads/${thread.id}`, { method: 'DELETE' })).status,
			404,
		)

		// Open Platform Phase 1 HTTP contract (upsert, context section patch, query cursor, markdown, actions, glossary)
		const upsertRes1 = await fetch(`${baseUrl}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:http-1',
				title: 'HTTP Upsert Meeting',
				scheduledStartAt: '2026-12-18T10:00:00Z',
				scheduledEndAt: '2026-12-18T11:00:00Z',
				attendees: [{ name: 'Alice', title: 'Lead', background: 'Core team' }],
				metadata: { joinUrl: 'https://meet.example.com/1' },
			}),
		})
		assert.equal(upsertRes1.status, 201)
		const u1Body = (await upsertRes1.json()) as {
			created: boolean
			changed: boolean
			meeting: { id: string; lifecycle?: { editableForPreSync: boolean; notesReady: boolean } }
		}
		assert.equal(u1Body.created, true)
		assert.equal(u1Body.changed, true)
		assert.equal(u1Body.meeting.lifecycle?.editableForPreSync, true)
		assert.equal(u1Body.meeting.lifecycle?.notesReady, false)

		const upsertNoop = await fetch(`${baseUrl}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:http-1',
				title: 'HTTP Upsert Meeting',
				metadata: { joinUrl: 'https://meet.example.com/1' },
			}),
		})
		assert.equal(upsertNoop.status, 200)
		assert.equal(((await upsertNoop.json()) as { changed: boolean }).changed, false)

		const badUpsert = await fetch(`${baseUrl}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:bad-range',
				scheduledStartAt: '2026-12-18T11:00:00Z',
				scheduledEndAt: '2026-12-18T10:00:00Z',
			}),
		})
		assert.equal(badUpsert.status, 400)

		const patchCtx = await fetch(`${baseUrl}/api/meetings/${encodeURIComponent('cal:http-1')}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				context: {
					mode: 'upsert_section',
					sectionId: 'prep',
					title: 'Brief',
					content: 'Pre-read background notes',
				},
			}),
		})
		assert.equal(patchCtx.status, 200)

		// Filter meetings & projected read & markdown read
		const listExt = await fetch(
			`${baseUrl}/api/meetings?externalKey=${encodeURIComponent('cal:http-1')}`,
		)
		assert.equal(listExt.status, 200)
		assert.equal(((await listExt.json()) as { meetings: unknown[] }).meetings.length, 1)

		const projRes = await fetch(
			`${baseUrl}/api/meetings/${u1Body.meeting.id}?include=meta,context&transcriptLimit=5`,
		)
		assert.equal(projRes.status, 200)
		const projJson = (await projRes.json()) as {
			contextMarkdown?: string
			meeting: { turns?: unknown }
		}
		assert.match(projJson.contextMarkdown ?? '', /Pre-read background notes/)
		assert.equal(projJson.meeting.turns, undefined)

		const mdRes = await fetch(`${baseUrl}/api/meetings/${u1Body.meeting.id}/markdown/context.md`)
		assert.equal(mdRes.status, 200)
		assert.match(((await mdRes.json()) as { content: string }).content, /Brief/)
		assert.equal((await fetch(`${baseUrl}/api/meetings/missing/markdown/context.md`)).status, 404)

		// Seed populated completed notes and check projected GET still reports notesReady: true (#13)
		daemon.vault.updateMeetingStatus(u1Body.meeting.id, { status: 'completed' })
		daemon.vault.saveNotes(
			u1Body.meeting.id,
			{
				overview: 'Summary',
				decisions: [],
				actions: [{ id: 'act-http-1', text: 'Ship SDK', owner: 'Alice', done: false }],
				risks: [],
				chapters: [],
			},
			{ clearNotesStale: true },
		)
		const projMetaOnly = await fetch(`${baseUrl}/api/meetings/${u1Body.meeting.id}?include=meta`)
		assert.equal(projMetaOnly.status, 200)
		const projMetaJson = (await projMetaOnly.json()) as {
			meeting: { lifecycle?: { notesReady: boolean } }
		}
		assert.equal(projMetaJson.meeting.lifecycle?.notesReady, true)

		// GET /api/actions prefers fresh workspace over stale notes (#11)
		const staleWs = daemon.vault.getMeeting(u1Body.meeting.id)?.workspace
		assert.ok(staleWs)
		daemon.vault.updateMeetingStatus(
			u1Body.meeting.id,
			{ status: 'completed' },
			{ setNotesStale: true },
		)
		daemon.vault.saveWorkspace(u1Body.meeting.id, {
			...staleWs,
			revision: staleWs.revision + 1,
			executiveSummary: {
				...staleWs.executiveSummary,
				actions: [{ id: 'act-http-1', text: 'Ship SDK (fresh)', owner: 'Alice', done: true }],
			},
		})
		const actionsStaleOpen = await fetch(`${baseUrl}/api/actions?status=open&owner=alice`)
		assert.equal(
			(
				(await actionsStaleOpen.json()) as { actions: Array<{ action: { id: string } }> }
			).actions.some((a) => a.action.id === 'act-http-1'),
			false,
		)
		const actionsStaleDone = await fetch(`${baseUrl}/api/actions?status=done&owner=alice`)
		assert.equal(
			(
				(await actionsStaleDone.json()) as { actions: Array<{ action: { text: string } }> }
			).actions.some((a) => a.action.text === 'Ship SDK (fresh)'),
			true,
		)
		// Restore clear notesStale to verify clean completed actions & PATCH action idempotency
		daemon.vault.saveNotes(
			u1Body.meeting.id,
			{
				overview: 'Summary',
				decisions: [],
				actions: [{ id: 'act-http-1', text: 'Ship SDK', owner: 'Alice', done: false }],
				risks: [],
				chapters: [],
			},
			{ clearNotesStale: true },
		)
		daemon.vault.saveWorkspace(u1Body.meeting.id, {
			...staleWs,
			revision: staleWs.revision + 2,
			executiveSummary: {
				...staleWs.executiveSummary,
				actions: [{ id: 'act-http-1', text: 'Ship SDK', owner: 'Alice', done: false }],
			},
		})
		const actionsRes = await fetch(`${baseUrl}/api/actions?status=open&owner=alice`)
		assert.equal(actionsRes.status, 200)
		assert.equal(((await actionsRes.json()) as { actions: unknown[] }).actions.length >= 1, true)

		// GET /api/meetings?status=pre&sort=scheduled sorts by scheduled_start_at ASC with unscheduled last (#16)
		await fetch(`${baseUrl}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:sort-later',
				title: 'Later Scheduled',
				scheduledStartAt: '2026-12-20T10:00:00Z',
			}),
		})
		await fetch(`${baseUrl}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:sort-sooner',
				title: 'Sooner Scheduled',
				scheduledStartAt: '2026-12-19T10:00:00Z',
			}),
		})
		await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Unscheduled Pre' }),
		})
		const sortedPreRes = await fetch(`${baseUrl}/api/meetings?status=pre&sort=scheduled&limit=20`)
		assert.equal(sortedPreRes.status, 200)
		const sortedPreList = (
			(await sortedPreRes.json()) as {
				meetings: Array<{ title: string; scheduledStartAt?: string }>
			}
		).meetings
		const soonerIdx = sortedPreList.findIndex((m) => m.title === 'Sooner Scheduled')
		const laterIdx = sortedPreList.findIndex((m) => m.title === 'Later Scheduled')
		const unschedIdx = sortedPreList.findIndex((m) => m.title === 'Unscheduled Pre')
		assert.ok(soonerIdx >= 0 && laterIdx > soonerIdx && unschedIdx > laterIdx)

		const patchAction1 = await fetch(
			`${baseUrl}/api/meetings/${u1Body.meeting.id}/actions/act-http-1`,
			{
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ done: true }),
			},
		)
		assert.equal(patchAction1.status, 200)
		assert.equal(((await patchAction1.json()) as { changed: boolean }).changed, true)

		const patchActionNoop = await fetch(
			`${baseUrl}/api/meetings/${u1Body.meeting.id}/actions/act-http-1`,
			{
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ done: true }),
			},
		)
		assert.equal(patchActionNoop.status, 200)
		assert.equal(((await patchActionNoop.json()) as { changed: boolean }).changed, false)

		assert.equal(
			(
				await fetch(`${baseUrl}/api/meetings/${u1Body.meeting.id}/actions/missing`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ done: true }),
				})
			).status,
			404,
		)

		// Dismiss via single PATCH + query ?status=dismissed + batch PATCH restore & complete
		const dismissSingle = await fetch(
			`${baseUrl}/api/meetings/${u1Body.meeting.id}/actions/act-http-1`,
			{
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ dismissed: true }),
			},
		)
		assert.equal(dismissSingle.status, 200)
		assert.equal(((await dismissSingle.json()) as { changed: boolean }).changed, true)
		const dismissedList = (await (
			await fetch(`${baseUrl}/api/actions?status=dismissed`)
		).json()) as { actions: Array<{ action: { id: string; dismissed?: boolean } }> }
		assert.equal(dismissedList.actions[0]?.action.id, 'act-http-1')
		assert.equal(dismissedList.actions[0]?.action.dismissed, true)

		const batchRestoreRes = await fetch(`${baseUrl}/api/meetings/${u1Body.meeting.id}/actions`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ dismissed: false, done: false }),
		})
		assert.equal(batchRestoreRes.status, 200)
		assert.equal(((await batchRestoreRes.json()) as { updatedCount: number }).updatedCount, 1)

		const batchDoneRes = await fetch(`${baseUrl}/api/meetings/${u1Body.meeting.id}/actions`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ done: true }),
		})
		assert.equal(batchDoneRes.status, 200)
		assert.equal(((await batchDoneRes.json()) as { updatedCount: number }).updatedCount, 1)

		const invalidBatch = await fetch(`${baseUrl}/api/meetings/${u1Body.meeting.id}/actions`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({}),
		})
		assert.equal(invalidBatch.status, 400)

		// Atomic glossary append
		const glossAdd = await fetch(`${baseUrl}/api/glossary/terms`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ terms: ['MCP', 'GraphQL'] }),
		})
		assert.equal(glossAdd.status, 200)
		const glossJson = (await glossAdd.json()) as { added: string[]; terms: string[] }
		assert.deepEqual(glossJson.added, ['MCP', 'GraphQL'])
		assert.ok(glossJson.terms.includes('MCP'))

		// Taxonomy HTTP contract: tagNames/seriesName on upsert & patch + POST /api/series/:id/merge
		const taxUpsert = await fetch(`${baseUrl}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:http-tax-1',
				title: 'SOX Teams EM weekly meeting',
				seriesName: 'SOX Teams EM weekly meeting',
				tagNames: ['SOX', 'Teams'],
			}),
		})
		assert.equal(taxUpsert.status, 201)
		const taxUpsertJson = (await taxUpsert.json()) as {
			meeting: { id: string; seriesId?: string; seriesName?: string; tagIds: string[] }
		}
		assert.equal(taxUpsertJson.meeting.seriesName, 'SOX Teams EM weekly meeting')
		assert.equal(taxUpsertJson.meeting.tagIds.length, 2)

		const targetSerRes = await fetch(`${baseUrl}/api/series`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'EM Weekly', color: 'blue' }),
		})
		assert.equal(targetSerRes.status, 201)
		const { seriesItem: targetSer } = (await targetSerRes.json()) as {
			seriesItem: { id: string; name: string }
		}

		// Merge validation errors (missing targetSeriesId & self-merge)
		assert.equal(
			(
				await fetch(`${baseUrl}/api/series/${taxUpsertJson.meeting.seriesId}/merge`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({}),
				})
			).status,
			400,
		)
		assert.equal(
			(
				await fetch(`${baseUrl}/api/series/${targetSer.id}/merge`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ targetSeriesId: targetSer.id }),
				})
			).status,
			400,
		)

		// Valid series merge moves meeting and removes source series
		const mergeRes = await fetch(`${baseUrl}/api/series/${taxUpsertJson.meeting.seriesId}/merge`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ targetSeriesId: targetSer.id }),
		})
		assert.equal(mergeRes.status, 200)
		const mergeJson = (await mergeRes.json()) as {
			ok: boolean
			target: { id: string }
			movedMeetingIds: string[]
		}
		assert.equal(mergeJson.ok, true)
		assert.equal(mergeJson.target.id, targetSer.id)
		assert.deepEqual(mergeJson.movedMeetingIds, [taxUpsertJson.meeting.id])

		// PATCH /api/meetings/:id with seriesName + tagNames
		const taxPatchRes = await fetch(`${baseUrl}/api/meetings/${taxUpsertJson.meeting.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ seriesName: "Ronnie's One One", tagNames: ['One-One'] }),
		})
		assert.equal(taxPatchRes.status, 200)
		const taxPatchJson = (await taxPatchRes.json()) as {
			meeting: { seriesName?: string; tagIds: string[] }
		}
		assert.equal(taxPatchJson.meeting.seriesName, "Ronnie's One One")
		assert.equal(taxPatchJson.meeting.tagIds.length, 1)

		// Meeting whiteboard HTTP contract: default OFF (403), 409 MEETING_NOT_READY, 202 async + poll, scoped JSON/SVG read, checksum/corrupt/mismatch
		const listPluginsRes = await fetch(`${baseUrl}/api/plugins`)
		assert.equal(listPluginsRes.status, 200)
		const listPluginsJson = (await listPluginsRes.json()) as {
			plugins: Array<{ id: string; source?: string; enabled: boolean }>
		}
		const wbListed = listPluginsJson.plugins.find((p) => p.id === 'meeting-whiteboard')
		assert.ok(wbListed)
		assert.equal(wbListed.source, 'builtin')
		assert.equal(wbListed.enabled, false)

		// Disabled by default -> 403
		const wbDisabledRunRes = await fetch(`${baseUrl}/api/plugins/meeting-whiteboard/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'generate-whiteboard',
				scope: 'meeting',
				meetingIds: [taxUpsertJson.meeting.id],
				async: true,
			}),
		})
		assert.equal(wbDisabledRunRes.status, 403)

		// Enable meeting-whiteboard via settings
		const enableWbRes = await fetch(`${baseUrl}/api/settings`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				enabledPlugins: [
					'pptx-deck',
					'pdf-report',
					'transcript-export',
					'weekly-report',
					'meeting-whiteboard',
				],
			}),
		})
		assert.equal(enableWbRes.status, 200)

		// Meeting not ready (pre/live) -> 409 MEETING_NOT_READY
		const activePreRes = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Not Ready Meeting', scene: '周会', mode: 'mic' }),
		})
		assert.equal(activePreRes.status, 201)
		const { meeting: preMtg } = (await activePreRes.json()) as { meeting: { id: string } }
		const notReadyRes = await fetch(`${baseUrl}/api/plugins/meeting-whiteboard/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'generate-whiteboard',
				scope: 'meeting',
				meetingIds: [preMtg.id],
				async: true,
			}),
		})
		assert.equal(notReadyRes.status, 409)

		// Seed completed meeting -> async 202 run -> poll to succeeded
		const wbCompleteCreate = await fetch(`${baseUrl}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'HTTP Whiteboard Ready', scene: '技术评审', mode: 'mic' }),
		})
		assert.equal(wbCompleteCreate.status, 201)
		const { meeting: wbMtg } = (await wbCompleteCreate.json()) as {
			meeting: { id: string; dirName: string }
		}
		assert.equal(
			(await fetch(`${baseUrl}/api/meetings/${wbMtg.id}/start`, { method: 'POST' })).status,
			200,
		)
		await fetch(`${baseUrl}/api/meetings/${wbMtg.id}/ingest-pcm`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ track: 'mic', pcmBase64: buildToneBase64(1600) }),
		})
		assert.equal(
			(await fetch(`${baseUrl}/api/meetings/${wbMtg.id}/end`, { method: 'POST' })).status,
			200,
		)

		const wbAsyncRes = await fetch(`${baseUrl}/api/plugins/meeting-whiteboard/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'generate-whiteboard',
				scope: 'meeting',
				meetingIds: [wbMtg.id],
				async: true,
			}),
		})
		assert.equal(wbAsyncRes.status, 202)
		const { run: wbInitialRun } = (await wbAsyncRes.json()) as { run: PluginRunRecord }
		assert.equal(wbInitialRun.pluginId, 'meeting-whiteboard')

		let polledWb: PluginRunRecord = wbInitialRun
		for (let i = 0; i < 40; i++) {
			const r = await fetch(`${baseUrl}/api/plugins/runs/${wbInitialRun.runId}`)
			assert.equal(r.status, 200)
			polledWb = ((await r.json()) as { run: PluginRunRecord }).run
			if (polledWb.status !== 'running') break
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
		}
		assert.equal(polledWb.status, 'succeeded')
		assert.equal(polledWb.results[0]?.kind, 'viewer')

		// Read preview.svg and whiteboard.json
		const svgRes = await fetch(
			`${baseUrl}/api/meetings/${wbMtg.id}/whiteboard/${polledWb.runId}/preview.svg`,
		)
		assert.equal(svgRes.status, 200)
		assert.match(svgRes.headers.get('content-type') ?? '', /image\/svg\+xml/)
		assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff')
		assert.ok((await svgRes.text()).includes('<svg '))

		const wbJsonRes = await fetch(
			`${baseUrl}/api/meetings/${wbMtg.id}/whiteboard/${polledWb.runId}`,
		)
		assert.equal(wbJsonRes.status, 200)
		assert.equal(wbJsonRes.headers.get('cache-control'), 'no-store')
		const wbPayload = (await wbJsonRes.json()) as {
			meetingId: string
			runId: string
			schemaVersion: number
		}
		assert.equal(wbPayload.meetingId, wbMtg.id)
		assert.equal(wbPayload.runId, polledWb.runId)
		assert.equal(wbPayload.schemaVersion, 1)

		// Wrong meetingId ownership -> 404
		const wrongMtgRes = await fetch(
			`${baseUrl}/api/meetings/${preMtg.id}/whiteboard/${polledWb.runId}`,
		)
		assert.equal(wrongMtgRes.status, 404)

		// Cancel route works on finished/unknown runId cleanly
		const cancelRes = await fetch(`${baseUrl}/api/plugins/runs/${polledWb.runId}/cancel`, {
			method: 'POST',
		})
		assert.equal(cancelRes.status, 200)

		// Tampered whiteboard.json triggers SHA256 mismatch 500
		writeFileSync(
			join(
				workspaceDir,
				'meetings',
				wbMtg.dirName,
				'artifacts',
				'meeting-whiteboard',
				polledWb.runId,
				'whiteboard.json',
			),
			'{"tampered":true}',
		)
		const tamperedRes = await fetch(
			`${baseUrl}/api/meetings/${wbMtg.id}/whiteboard/${polledWb.runId}`,
		)
		assert.equal(tamperedRes.status, 500)

		// Disable plugin -> read endpoints return 403
		await fetch(`${baseUrl}/api/settings`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ enabledPlugins: ['pptx-deck'] }),
		})
		const disabledReadRes = await fetch(
			`${baseUrl}/api/meetings/${wbMtg.id}/whiteboard/${polledWb.runId}`,
		)
		assert.equal(disabledReadRes.status, 403)
	})

	it('exposes on-demand localized take.asr preview and apply routes with revision and fence guards', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-take-http-ws-'))
		const appDbDir = mkdtempSync(join(tmpdir(), 'roso-take-http-app-'))
		cleanupTasks.push(() => rmSync(workspaceDir, { recursive: true, force: true }))
		cleanupTasks.push(() => rmSync(appDbDir, { recursive: true, force: true }))

		const daemon = createDaemon({
			workspaceDir,
			appDbPath: join(appDbDir, 'app.sqlite'),
			sttProvider: new MockSttProvider(),
			batchSttProvider: {
				id: 'kiwy-batch-stt',
				modelName: 'stt/default',
				endpointUrl: 'http://127.0.0.1:37070/v1',
				async transcribeFile() {
					return [
						{
							speaker: 1,
							locale: 'zh',
							offsetMs: 0,
							durationMs: 2000,
							text: '清晰的局部重识别句子。',
						},
					]
				},
			},
			llmProvider: new MockLlmProvider(),
			helperHttpUrl: 'http://127.0.0.1:1',
			helperWsUrl: 'ws://127.0.0.1:1',
			syncAutoStart: false,
		})
		daemon.server.listen(0, '127.0.0.1')
		await once(daemon.server, 'listening')
		cleanupTasks.push(() => daemon.close())
		const addr = daemon.server.address()
		if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
		const baseUrl = `http://127.0.0.1:${addr.port}`

		const mtg = daemon.vault.createMeeting({ title: 'HTTP 局部重识别测试', mode: 'remote' })
		const wavPath = daemon.vault.audioPath(mtg.dirName, 'remote')
		const samples = 32_000
		const wav = Buffer.allocUnsafe(44 + samples * 2)
		wav.write('RIFF', 0, 'ascii')
		wav.writeUInt32LE(36 + samples * 2, 4)
		wav.write('WAVE', 8, 'ascii')
		wav.write('fmt ', 12, 'ascii')
		wav.writeUInt32LE(16, 16)
		wav.writeUInt16LE(1, 20)
		wav.writeUInt16LE(1, 22)
		wav.writeUInt32LE(16_000, 24)
		wav.writeUInt32LE(32_000, 28)
		wav.writeUInt16LE(2, 32)
		wav.writeUInt16LE(16, 34)
		wav.write('data', 36, 'ascii')
		wav.writeUInt32LE(samples * 2, 40)
		for (let i = 0; i < samples; i++) wav.writeInt16LE(i % 2 === 0 ? 2400 : -2400, 44 + i * 2)
		writeFileSync(wavPath, wav)

		const pieces = tokenizeLosslessPieces('原始模糊识别句子。')
		daemon.vault.admitLiveBlock(mtg.id, {
			block: {
				track: 'remote',
				seq: 1,
				region: 0,
				first: 0,
				pcm: [0, samples],
				pieces,
				est: pieces.map((_, i) => [
					Math.round((i * samples) / pieces.length),
					Math.round(((i + 1) * samples) / pieces.length),
				]),
			},
			autoPlan: {
				base: [0, pieces.length],
				starts: [{ id: 't-1', at: 0, voice: '远端-1', confidence: 0.5, flags: ['low_margin'] }],
			},
			projectedTurns: [
				{
					id: 't-1',
					at: '00:00',
					track: 'remote',
					speaker: '远端-1',
					text: '原始模糊识别句子。',
					startMs: 0,
					endMs: 2000,
					final: true,
				},
			],
		})
		daemon.vault.sealTrackAsset(mtg.id, 'remote', wavPath)
		daemon.vault.updateMeetingStatus(mtg.id, { status: 'completed', durationSec: 2 })

		const previewRes = await fetch(
			`${baseUrl}/api/meetings/${mtg.id}/turns/t-1/retranscribe/preview`,
			{ method: 'POST' },
		)
		assert.equal(previewRes.status, 200)
		const preview = (await previewRes.json()) as {
			ok: boolean
			previewId: string
			expectedRevision: number
			originalText: string
			previewText: string
		}
		assert.equal(preview.ok, true)
		assert.equal(preview.originalText, '原始模糊识别句子。')
		assert.equal(preview.previewText, '清晰的局部重识别句子。')

		// Stale revision -> 409 Conflict
		const staleRes = await fetch(`${baseUrl}/api/meetings/${mtg.id}/turns/t-1/retranscribe/apply`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				previewId: preview.previewId,
				expectedRevision: preview.expectedRevision + 1,
			}),
		})
		assert.equal(staleRes.status, 409)

		// Valid apply -> 200 OK
		const applyRes = await fetch(`${baseUrl}/api/meetings/${mtg.id}/turns/t-1/retranscribe/apply`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				previewId: preview.previewId,
				expectedRevision: preview.expectedRevision,
			}),
		})
		assert.equal(applyRes.status, 200)
		const applied = (await applyRes.json()) as {
			ok: boolean
			revision: number
			turns: Array<{ text: string }>
		}
		assert.equal(applied.ok, true)
		assert.equal(applied.turns[0]?.text, '清晰的局部重识别句子。')

		// Consumed preview token -> 404
		const replayRes = await fetch(
			`${baseUrl}/api/meetings/${mtg.id}/turns/t-1/retranscribe/apply`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					previewId: preview.previewId,
					expectedRevision: preview.expectedRevision,
				}),
			},
		)
		assert.equal(replayRes.status, 404)
	})
})
