import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { ComputeBatchSttProvider } from '../server/compute/transcribeCompute.ts'
import { createDaemon } from '../server/index.ts'
import { MockLlmProvider, MockSttProvider } from '../server/providers.ts'
import { MAX_MCP_RESOURCE_BYTES } from '../shared/contextSections.ts'
import { assertLoopbackDaemonUrl, createMcpDaemonClient, isAllowedMcpPath } from './daemonClient.ts'
import {
	isLoopbackHostHeader,
	isLoopbackOriginHeader,
	MAX_MCP_HTTP_BODY_BYTES,
} from './httpTransport.ts'
import { type JsonRpcResponse, MCP_TOOLS } from './server.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()
		if (fn) await fn()
	}
})

function sendRawHttp(options: {
	port: number
	method: string
	path: string
	headers?: Record<string, string>
	body?: string
}): Promise<{
	status: number
	headers: Record<string, string | string[] | undefined>
	text: string
}> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: '127.0.0.1',
				port: options.port,
				method: options.method,
				path: options.path,
				headers: options.headers,
			},
			(res) => {
				const chunks: Buffer[] = []
				res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
				res.on('end', () => {
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						text: Buffer.concat(chunks).toString('utf8'),
					})
				})
			},
		)
		req.on('error', reject)
		if (options.body !== undefined) {
			req.write(options.body)
		}
		req.end()
	})
}

describe('Roso Daemon-Embedded Streamable HTTP MCP', () => {
	it('enforces loopback-only URLs, Host/Origin headers, route allowlist, and blocks HTTP redirects', async () => {
		assert.equal(assertLoopbackDaemonUrl('http://127.0.0.1:37068/'), 'http://127.0.0.1:37068')
		assert.equal(assertLoopbackDaemonUrl('http://localhost:37068'), 'http://localhost:37068')
		assert.equal(assertLoopbackDaemonUrl('http://[::1]:37068'), 'http://[::1]:37068')

		assert.throws(() => assertLoopbackDaemonUrl('not-a-url'))
		assert.throws(() => assertLoopbackDaemonUrl('ftp://127.0.0.1:37068'))
		assert.throws(() => assertLoopbackDaemonUrl('http://user:pass@127.0.0.1:37068'))
		assert.throws(() => assertLoopbackDaemonUrl('https://evil.example.com'))

		assert.equal(isLoopbackHostHeader('127.0.0.1:37068'), true)
		assert.equal(isLoopbackHostHeader('localhost:37068'), true)
		assert.equal(isLoopbackHostHeader('[::1]:37068'), true)
		assert.equal(isLoopbackHostHeader(undefined), false)
		assert.equal(isLoopbackHostHeader(''), false)
		assert.equal(isLoopbackHostHeader('evil.example.com'), false)
		assert.equal(isLoopbackHostHeader('roso.dev.hexly.ai'), false)
		assert.equal(isLoopbackHostHeader('127.0.0.1/bad'), false)
		assert.equal(isLoopbackHostHeader('127.0.0.1:badport'), false)

		assert.equal(isLoopbackOriginHeader(undefined), true)
		assert.equal(isLoopbackOriginHeader('http://127.0.0.1:7068'), true)
		assert.equal(isLoopbackOriginHeader('http://localhost:7068'), true)
		assert.equal(isLoopbackOriginHeader('http://[::1]:7068'), true)
		assert.equal(isLoopbackOriginHeader('ftp://127.0.0.1:7068'), false)
		assert.equal(isLoopbackOriginHeader('https://roso.dev.hexly.ai'), false)
		assert.equal(isLoopbackOriginHeader('https://evil.example.com'), false)
		assert.equal(isLoopbackOriginHeader('not-a-url'), false)

		assert.equal(isAllowedMcpPath('GET', '/api/meetings?limit=10'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/by-external-key?key=org/team:1'), true)
		assert.equal(isAllowedMcpPath('PUT', '/api/meetings/upsert'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1'), true)
		assert.equal(isAllowedMcpPath('PATCH', '/api/meetings/mtg-1'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/audio'), true)
		assert.equal(isAllowedMcpPath('POST', '/api/meetings/mtg-1/compute/transcribe'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/transcript'), true)
		assert.equal(isAllowedMcpPath('PUT', '/api/meetings/mtg-1/transcript'), true)
		assert.equal(isAllowedMcpPath('PATCH', '/api/meetings/mtg-1/transcript'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/notes'), true)
		assert.equal(isAllowedMcpPath('PUT', '/api/meetings/mtg-1/notes'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/documents'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/documents/prep-brief'), true)
		assert.equal(isAllowedMcpPath('PUT', '/api/meetings/mtg-1/documents/prep-brief'), true)
		assert.equal(
			isAllowedMcpPath('DELETE', '/api/meetings/mtg-1/documents/prep-brief?ifMatchRevision=1'),
			true,
		)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/markdown/context.md'), true)
		assert.equal(isAllowedMcpPath('PATCH', '/api/meetings/mtg-1/actions'), true)
		assert.equal(isAllowedMcpPath('PATCH', '/api/meetings/mtg-1/actions/act-1'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/actions'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/search?q=hi'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/glossary'), true)
		assert.equal(isAllowedMcpPath('POST', '/api/glossary/terms'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/series'), true)
		assert.equal(isAllowedMcpPath('POST', '/api/series'), true)
		assert.equal(isAllowedMcpPath('PATCH', '/api/series/ser-1'), true)
		assert.equal(isAllowedMcpPath('DELETE', '/api/series/ser-1'), true)
		assert.equal(isAllowedMcpPath('POST', '/api/series/ser-1/merge'), true)
		assert.equal(isAllowedMcpPath('GET', '/api/tags'), true)
		assert.equal(isAllowedMcpPath('POST', '/api/tags'), true)
		assert.equal(isAllowedMcpPath('PATCH', '/api/tags/tag-1'), true)
		assert.equal(isAllowedMcpPath('DELETE', '/api/tags/tag-1'), true)

		// Blocked routes & traversal (including raw binary audio download!)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/audio/mic'), false)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/mtg-1/audio/remote'), false)
		assert.equal(isAllowedMcpPath('GET', '/api/settings'), false)
		assert.equal(isAllowedMcpPath('POST', '/api/sync/login'), false)
		assert.equal(isAllowedMcpPath('GET', '/api/providers'), false)
		assert.equal(isAllowedMcpPath('POST', '/api/meetings/mtg-1/start'), false)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/upsert'), false)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/../settings'), false)
		assert.equal(isAllowedMcpPath('GET', '/api/meetings/%2e%2e/settings'), false)

		// Redirect server rejected
		const redirServer = createServer((_req, res) => {
			res.writeHead(302, { Location: 'https://evil.example.com' })
			res.end()
		})
		redirServer.listen(0, '127.0.0.1')
		await once(redirServer, 'listening')
		cleanups.push(() => new Promise<void>((resolve) => redirServer.close(() => resolve())))
		const addr = redirServer.address()
		assert.ok(addr && typeof addr !== 'string')
		const client = createMcpDaemonClient(`http://127.0.0.1:${addr.port}`)
		await assert.rejects(() => client.request('GET', '/api/settings'), /blocked disallowed/)
		await assert.rejects(() => client.request('GET', '/api/glossary'), /redirect/i)
	})

	it('auto-mounts /mcp on Daemon and serves all 35 tools and 7 resources via Streamable HTTP', async () => {
		const workspaceDir = mkdtempSync(join(tmpdir(), 'roso-mcp-e2e-'))
		const kiwyComputeStub: ComputeBatchSttProvider = {
			id: 'kiwy-mcp-test',
			async transcribeFile() {
				return [
					{
						speaker: 1,
						locale: 'en-US',
						text: 'MCP Kiwy secondary phrase',
						offsetMs: 50,
						durationMs: 600,
					},
				]
			},
		}
		const daemon = createDaemon({
			workspaceDir,
			sttProvider: new MockSttProvider(),
			llmProvider: new MockLlmProvider(),
			translationLlmProvider: new MockLlmProvider(),
			computeSttProviders: { kiwy: kiwyComputeStub },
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
		const port = addr.port
		const mcpUrl = `http://127.0.0.1:${port}/mcp`

		const rpc = async (
			payload: unknown,
		): Promise<{ status: number; json: JsonRpcResponse | null }> => {
			const res = await fetch(mcpUrl, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
				},
				body: JSON.stringify(payload),
			})
			const text = await res.text()
			return {
				status: res.status,
				json: text ? (JSON.parse(text) as JsonRpcResponse) : null,
			}
		}

		// Security & HTTP method contracts on /mcp
		const badHost = await sendRawHttp({
			port,
			method: 'POST',
			path: '/mcp',
			headers: { Host: 'evil.example.com', 'Content-Type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
		})
		assert.equal(badHost.status, 403)

		const badOrigin = await sendRawHttp({
			port,
			method: 'POST',
			path: '/mcp',
			headers: {
				Host: `127.0.0.1:${port}`,
				Origin: 'https://roso.dev.hexly.ai',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
		})
		assert.equal(badOrigin.status, 403)

		const optionsRes = await fetch(mcpUrl, { method: 'OPTIONS' })
		assert.equal(optionsRes.status, 204)
		assert.match(optionsRes.headers.get('allow') ?? '', /POST/)

		const deleteRes = await fetch(mcpUrl, { method: 'DELETE' })
		assert.equal(deleteRes.status, 204)

		const getRes = await fetch(mcpUrl, { method: 'GET' })
		assert.equal(getRes.status, 405)

		// Malformed bodies, empty batch, oversized payload, notifications
		const emptyRes = await fetch(mcpUrl, { method: 'POST', body: '   ' })
		assert.equal(emptyRes.status, 400)
		assert.equal(((await emptyRes.json()) as JsonRpcResponse).error?.code, -32700)

		const badJsonRes = await fetch(mcpUrl, { method: 'POST', body: '{bad json' })
		assert.equal(badJsonRes.status, 400)
		assert.equal(((await badJsonRes.json()) as JsonRpcResponse).error?.code, -32700)

		const emptyBatchRes = await rpc([])
		assert.equal(emptyBatchRes.status, 400)
		assert.equal(emptyBatchRes.json?.error?.code, -32600)

		const badReqRes = await rpc({ jsonrpc: '2.0', id: 'bad-req', method: 123 })
		assert.equal(badReqRes.status, 400)
		assert.equal(badReqRes.json?.id, 'bad-req')
		assert.equal(badReqRes.json?.error?.code, -32600)

		const primitiveRes = await rpc('not-an-object')
		assert.equal(primitiveRes.status, 400)
		assert.equal(primitiveRes.json?.error?.code, -32600)

		const oversizeRes = await fetch(mcpUrl, {
			method: 'POST',
			body: 'a'.repeat(MAX_MCP_HTTP_BODY_BYTES + 16),
		})
		assert.equal(oversizeRes.status, 413)

		const notifRes = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
		assert.equal(notifRes.status, 202)
		assert.equal(notifRes.json, null)

		const clientRespRes = await rpc({ jsonrpc: '2.0', id: 99, result: {} })
		assert.equal(clientRespRes.status, 202)
		assert.equal(clientRespRes.json, null)

		const batchNotifRes = await fetch(mcpUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }]),
		})
		assert.equal(batchNotifRes.status, 202)

		// Protocol version negotiation
		const initLatest = await rpc({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: { protocolVersion: '2025-06-18' },
		})
		assert.equal(initLatest.status, 200)
		const initLatestResult = initLatest.json?.result as
			{ protocolVersion: string; serverInfo: { name: string }; instructions?: string } | undefined
		assert.equal(initLatestResult?.protocolVersion, '2025-06-18')
		assert.equal(initLatestResult?.serverInfo.name, 'roso-mcp')
		assert.match(initLatestResult?.instructions ?? '', /roso:\/\/guide\.md/)
		assert.match(initLatestResult?.instructions ?? '', /notesReady/)

		const initFallback = await rpc({
			jsonrpc: '2.0',
			id: 'init-fallback',
			method: 'initialize',
			params: { protocolVersion: '2099-01-01' },
		})
		const initFallbackResult = initFallback.json?.result as { protocolVersion: string } | undefined
		assert.equal(initFallbackResult?.protocolVersion, '2025-03-26')

		// Batch request exercising core discovery + all tools & resources sequentially
		const batchPayloads = [
			{ jsonrpc: '2.0', method: 'notifications/initialized' },
			{ jsonrpc: '2.0', id: 2, method: 'ping' },
			{ jsonrpc: '2.0', id: 3, method: 'tools/list' },
			{ jsonrpc: '2.0', id: 4, method: 'resources/list' },
			{ jsonrpc: '2.0', id: 5, method: 'resources/templates/list' },
			{ jsonrpc: '2.0', id: 6, method: 'unknown/method' },
			{
				jsonrpc: '2.0',
				id: 10,
				method: 'tools/call',
				params: {
					name: 'upsert_meeting',
					arguments: {
						externalKey: 'cal:mcp-1',
						title: 'MCP Planning',
						scheduledStartAt: '2026-12-18T10:00:00Z',
						scheduledEndAt: '2026-12-18T11:00:00Z',
						seriesName: 'Core Sync',
						attendance: 'tentative',
						agenda: 'Review MCP schema',
						attendees: [
							{
								name: 'Alice',
								avatar: 'https://example.com/alice.png',
								title: 'Lead',
								background: 'Owns open platform',
							},
						],
						metadata: { source: 'cron' },
					},
				},
			},
			{
				jsonrpc: '2.0',
				id: 11,
				method: 'tools/call',
				params: {
					name: 'put_meeting_doc',
					arguments: {
						externalKey: 'cal:mcp-1',
						slug: 'prep',
						kind: 'context',
						title: 'Preparation',
						content: 'Key context for QuartzSearchKey',
					},
				},
			},
			{
				jsonrpc: '2.0',
				id: 12,
				method: 'tools/call',
				params: {
					name: 'list_upcoming_meetings',
					arguments: { from: '2026-12-18T00:00:00Z', to: '2026-12-18T23:59:59Z', limit: 10 },
				},
			},
			{
				jsonrpc: '2.0',
				id: 13,
				method: 'tools/call',
				params: { name: 'update_glossary', arguments: { action: 'add', terms: ['QuartzTerm'] } },
			},
			{
				jsonrpc: '2.0',
				id: 14,
				method: 'tools/call',
				params: { name: 'update_glossary', arguments: { action: 'get' } },
			},
			{
				jsonrpc: '2.0',
				id: 15,
				method: 'tools/call',
				params: { name: 'list_meetings', arguments: { updatedSince: '2026-01-01T00:00:00Z' } },
			},
			{
				jsonrpc: '2.0',
				id: 16,
				method: 'tools/call',
				params: { name: 'search_meetings', arguments: { query: 'QuartzSearchKey', scope: 'all' } },
			},
			{
				jsonrpc: '2.0',
				id: 17,
				method: 'tools/call',
				params: { name: 'get_meeting', arguments: { externalKey: 'cal:mcp-1' } },
			},
			{
				jsonrpc: '2.0',
				id: 18,
				method: 'tools/call',
				params: {
					name: 'patch_meeting_metadata',
					arguments: { externalKey: 'cal:mcp-1', patch: { digestSent: true } },
				},
			},
			{
				jsonrpc: '2.0',
				id: 19,
				method: 'resources/read',
				params: { uri: 'roso://glossary.md' },
			},
			{
				jsonrpc: '2.0',
				id: 25,
				method: 'resources/read',
				params: { uri: 'roso://guide.md' },
			},
			{
				jsonrpc: '2.0',
				id: 20,
				method: 'resources/read',
				params: { uri: 'roso://meetings/cal%3Amcp-1/context.md' },
			},
			{
				jsonrpc: '2.0',
				id: 21,
				method: 'resources/read',
				params: { uri: 'roso://unknown' },
			},
			{ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'no_such_tool' } },
			{
				jsonrpc: '2.0',
				id: 23,
				method: 'tools/call',
				params: { name: 'upsert_meeting', arguments: {} },
			},
			{
				jsonrpc: '2.0',
				id: 24,
				method: 'tools/call',
				params: {
					name: 'set_action_status',
					arguments: { meetingId: 'missing', actionId: 'a1', done: true },
				},
			},
		]

		const batchRes = await fetch(mcpUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(batchPayloads),
		})
		assert.equal(batchRes.status, 200)
		const responses = (await batchRes.json()) as JsonRpcResponse[]
		const byId = new Map(responses.map((r) => [r.id, r]))

		assert.equal((byId.get(3)?.result as { tools: unknown[] })?.tools.length, MCP_TOOLS.length)
		assert.equal(MCP_TOOLS.length, 35)
		assert.equal((byId.get(4)?.result as { resources: unknown[] })?.resources.length, 2)
		assert.equal(
			(byId.get(5)?.result as { resourceTemplates: unknown[] })?.resourceTemplates.length,
			5,
		)
		assert.equal(byId.get(6)?.error?.code, -32601)

		const parseToolText = (id: number) => {
			const res = byId.get(id)?.result as { content: Array<{ text: string }>; isError?: boolean }
			return { ...res, json: JSON.parse(res.content[0]?.text ?? '{}') }
		}

		const upserted = parseToolText(10)
		const meetingId = (upserted.json as { meeting: { id: string } }).meeting.id
		assert.equal((upserted.json as { created: boolean }).created, true)
		assert.equal((parseToolText(11).json as { doc: { slug: string } }).doc.slug, 'prep')
		assert.equal((parseToolText(12).json as { meetings: unknown[] }).meetings.length, 1)
		assert.ok((parseToolText(14).json as { terms: string[] }).terms.includes('QuartzTerm'))
		assert.equal((parseToolText(16).json as { hits: unknown[] }).hits.length, 1)
		assert.equal((parseToolText(17).json as { meeting: { id: string } }).meeting.id, meetingId)
		assert.equal(
			(parseToolText(18).json as { meeting: { metadata?: { digestSent?: boolean } } }).meeting
				.metadata?.digestSent,
			true,
		)

		// Resource reads
		const glossRes = byId.get(19)?.result as { contents: Array<{ text: string }> }
		assert.match(glossRes.contents[0]?.text ?? '', /QuartzTerm/)
		const guideRes = byId.get(25)?.result as { contents: Array<{ text: string }> }
		const guideText = guideRes.contents[0]?.text ?? ''
		assert.match(guideText, /# Rosō MCP Server/)
		assert.equal(guideText.startsWith('---'), false)
		const ctxRes = byId.get(20)?.result as { contents: Array<{ text: string }> }
		assert.match(ctxRes.contents[0]?.text ?? '', /QuartzSearchKey/)

		assert.equal(byId.get(21)?.error?.code, -32602)
		assert.equal(byId.get(22)?.error?.code, -32601)
		assert.equal(byId.get(23)?.error?.code, -32602)
		assert.equal((byId.get(24)?.result as { isError?: boolean })?.isError, true)

		// Seed an action & test list_actions + set_action_status over HTTP /mcp
		daemon.vault.saveNotes(meetingId, {
			overview: 'Notes',
			decisions: [],
			actions: [{ id: 'act-mcp-1', text: 'Verify MCP action', done: false }],
			risks: [],
			chapters: [],
		})
		const listActResp = await rpc({
			jsonrpc: '2.0',
			id: 30,
			method: 'tools/call',
			params: { name: 'list_actions', arguments: { status: 'open' } },
		})
		const listedActions = JSON.parse(
			(listActResp.json?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
				?.text ?? '{}',
		) as { actions: Array<{ meetingId: string; action: { id: string } }> }
		assert.equal(listedActions.actions[0]?.action.id, 'act-mcp-1')

		const setActResp = await rpc({
			jsonrpc: '2.0',
			id: 31,
			method: 'tools/call',
			params: {
				name: 'set_action_status',
				arguments: { meetingId, actionId: 'act-mcp-1', done: true },
			},
		})
		const setActJson = JSON.parse(
			(setActResp.json?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
				?.text ?? '{}',
		) as { changed: boolean }
		assert.equal(setActJson.changed, true)

		const batchDismissResp = await rpc({
			jsonrpc: '2.0',
			id: 311,
			method: 'tools/call',
			params: {
				name: 'batch_set_actions_status',
				arguments: { meetingId, dismissed: true, actionIds: ['act-mcp-1'] },
			},
		})
		const batchDismissJson = JSON.parse(
			(batchDismissResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { changed: boolean; updatedCount: number }
		assert.equal(batchDismissJson.changed, true)
		assert.equal(batchDismissJson.updatedCount, 1)

		const listDismissedResp = await rpc({
			jsonrpc: '2.0',
			id: 312,
			method: 'tools/call',
			params: { name: 'list_actions', arguments: { status: 'dismissed' } },
		})
		const listedDismissed = JSON.parse(
			(listDismissedResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { actions: Array<{ action: { id: string; dismissed?: boolean } }> }
		assert.equal(listedDismissed.actions[0]?.action.id, 'act-mcp-1')
		assert.equal(listedDismissed.actions[0]?.action.dismissed, true)

		// list_upcoming_meetings defaults to schedule order (soonest first, unscheduled last)
		daemon.vault.upsertMeetingByExternalKey({
			externalKey: 'cal:mcp-later',
			title: 'MCP Later',
			scheduledStartAt: '2026-12-22T10:00:00Z',
		})
		daemon.vault.upsertMeetingByExternalKey({
			externalKey: 'cal:mcp-sooner',
			title: 'MCP Sooner',
			scheduledStartAt: '2026-12-17T10:00:00Z',
		})
		daemon.vault.createMeeting({ title: 'MCP Unscheduled' })
		const upcomingResp = await rpc({
			jsonrpc: '2.0',
			id: 32,
			method: 'tools/call',
			params: { name: 'list_upcoming_meetings', arguments: { limit: 20 } },
		})
		const upcomingMeetings = (
			JSON.parse(
				(upcomingResp.json?.result as { content?: Array<{ text: string }> } | undefined)
					?.content?.[0]?.text ?? '{}',
			) as { meetings: Array<{ title: string }> }
		).meetings
		const mcpSoonerIdx = upcomingMeetings.findIndex((m) => m.title === 'MCP Sooner')
		const mcpLaterIdx = upcomingMeetings.findIndex((m) => m.title === 'MCP Later')
		const mcpUnschedIdx = upcomingMeetings.findIndex((m) => m.title === 'MCP Unscheduled')
		assert.ok(mcpSoonerIdx >= 0 && mcpLaterIdx > mcpSoonerIdx && mcpUnschedIdx > mcpLaterIdx)

		// Test Series CRUD & update_meeting over HTTP /mcp
		const createdSeriesResp = await rpc({
			jsonrpc: '2.0',
			id: 40,
			method: 'tools/call',
			params: {
				name: 'create_series',
				arguments: { name: 'AI Native Weekly', color: 'teal', description: 'Weekly AI sync' },
			},
		})
		const createdSeriesJson = JSON.parse(
			(createdSeriesResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { seriesItem: { id: string; name: string; color: string; description: string } }
		assert.equal(createdSeriesJson.seriesItem.color, 'teal')
		assert.equal(createdSeriesJson.seriesItem.description, 'Weekly AI sync')

		const updatedSeriesResp = await rpc({
			jsonrpc: '2.0',
			id: 41,
			method: 'tools/call',
			params: {
				name: 'update_series',
				arguments: {
					seriesId: createdSeriesJson.seriesItem.id,
					name: 'AI Native Biweekly',
					color: 'rose',
				},
			},
		})
		const updatedSeriesJson = JSON.parse(
			(updatedSeriesResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { seriesItem: { name: string; color: string } }
		assert.equal(updatedSeriesJson.seriesItem.name, 'AI Native Biweekly')
		assert.equal(updatedSeriesJson.seriesItem.color, 'rose')

		const listSeriesResp = await rpc({
			jsonrpc: '2.0',
			id: 42,
			method: 'tools/call',
			params: { name: 'list_series', arguments: {} },
		})
		const listSeriesJson = JSON.parse(
			(listSeriesResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { series: Array<{ id: string; name: string; color: string }> }
		assert.ok(
			listSeriesJson.series.some(
				(s) => s.id === createdSeriesJson.seriesItem.id && s.color === 'rose',
			),
		)

		const updateMeetingResp = await rpc({
			jsonrpc: '2.0',
			id: 43,
			method: 'tools/call',
			params: {
				name: 'update_meeting',
				arguments: {
					meetingId,
					seriesId: createdSeriesJson.seriesItem.id,
					attendance: 'declined',
					attendees: [
						{
							name: 'Alice',
							title: 'Staff PM',
							background: 'Updated bio',
						},
					],
				},
			},
		})
		const updateMeetingJson = JSON.parse(
			(updateMeetingResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { changed: boolean; meeting: { attendance: string; seriesColor?: string } }
		assert.equal(updateMeetingJson.changed, true)
		assert.equal(updateMeetingJson.meeting.attendance, 'declined')
		assert.equal(updateMeetingJson.meeting.seriesColor, 'rose')

		const deletedSeriesResp = await rpc({
			jsonrpc: '2.0',
			id: 44,
			method: 'tools/call',
			params: { name: 'delete_series', arguments: { seriesId: createdSeriesJson.seriesItem.id } },
		})
		const deletedSeriesJson = JSON.parse(
			(deletedSeriesResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { ok: boolean }
		assert.equal(deletedSeriesJson.ok, true)

		// Test Tag CRUD, merge_series, and tagNames/seriesName on upsert_meeting + update_meeting
		const createdTagResp = await rpc({
			jsonrpc: '2.0',
			id: 45,
			method: 'tools/call',
			params: { name: 'create_tag', arguments: { name: 'One-One', color: 'rose' } },
		})
		const createdTagJson = JSON.parse(
			(createdTagResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { tag: { id: string; name: string; color: string } }
		assert.equal(createdTagJson.tag.name, 'One-One')
		assert.equal(createdTagJson.tag.color, 'rose')

		const updatedTagResp = await rpc({
			jsonrpc: '2.0',
			id: 46,
			method: 'tools/call',
			params: {
				name: 'update_tag',
				arguments: { tagId: createdTagJson.tag.id, color: 'violet' },
			},
		})
		const updatedTagJson = JSON.parse(
			(updatedTagResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { tag: { id: string; color: string } }
		assert.equal(updatedTagJson.tag.color, 'violet')

		const taggedMeetingResp = await rpc({
			jsonrpc: '2.0',
			id: 47,
			method: 'tools/call',
			params: {
				name: 'upsert_meeting',
				arguments: {
					externalKey: 'cal:mcp-taxonomy-1',
					title: "Ronnie's 1:1 with Zheng",
					seriesName: "Ronnie's 1:1 with Zheng",
					tagNames: ['One-One', 'SOX'],
				},
			},
		})
		const taggedMeetingJson = JSON.parse(
			(taggedMeetingResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { meeting: { id: string; seriesId?: string; seriesName?: string; tagIds: string[] } }
		assert.equal(taggedMeetingJson.meeting.seriesName, "Ronnie's 1:1 with Zheng")
		assert.equal(taggedMeetingJson.meeting.tagIds.length, 2)
		assert.ok(taggedMeetingJson.meeting.tagIds.includes(createdTagJson.tag.id))

		const listTagsResp = await rpc({
			jsonrpc: '2.0',
			id: 48,
			method: 'tools/call',
			params: { name: 'list_tags', arguments: {} },
		})
		const listTagsJson = JSON.parse(
			(listTagsResp.json?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
				?.text ?? '{}',
		) as { tags: Array<{ id: string; name: string }> }
		assert.ok(listTagsJson.tags.some((t) => t.name === 'One-One'))
		assert.ok(listTagsJson.tags.some((t) => t.name === 'SOX'))

		// Merge duplicate series into concise target series via merge_series
		const targetSerResp = await rpc({
			jsonrpc: '2.0',
			id: 49,
			method: 'tools/call',
			params: {
				name: 'create_series',
				arguments: { name: "Ronnie's One One", color: 'rose' },
			},
		})
		const targetSerJson = JSON.parse(
			(targetSerResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { seriesItem: { id: string; name: string } }

		const mergeSerResp = await rpc({
			jsonrpc: '2.0',
			id: 490,
			method: 'tools/call',
			params: {
				name: 'merge_series',
				arguments: {
					sourceSeriesId: taggedMeetingJson.meeting.seriesId,
					targetSeriesId: targetSerJson.seriesItem.id,
				},
			},
		})
		const mergeSerJson = JSON.parse(
			(mergeSerResp.json?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
				?.text ?? '{}',
		) as { ok: boolean; target: { id: string; name: string }; movedMeetingIds: string[] }
		assert.equal(mergeSerJson.ok, true)
		assert.equal(mergeSerJson.target.id, targetSerJson.seriesItem.id)
		assert.deepEqual(mergeSerJson.movedMeetingIds, [taggedMeetingJson.meeting.id])

		// update_meeting accepts seriesName + tagNames
		const patchTaxResp = await rpc({
			jsonrpc: '2.0',
			id: 491,
			method: 'tools/call',
			params: {
				name: 'update_meeting',
				arguments: {
					meetingId: taggedMeetingJson.meeting.id,
					seriesName: 'EM Weekly',
					tagNames: ['SOX', 'Teams'],
				},
			},
		})
		const patchTaxJson = JSON.parse(
			(patchTaxResp.json?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
				?.text ?? '{}',
		) as { changed: boolean; meeting: { seriesName?: string; tagIds: string[] } }
		assert.equal(patchTaxJson.changed, true)
		assert.equal(patchTaxJson.meeting.seriesName, 'EM Weekly')
		assert.equal(patchTaxJson.meeting.tagIds.length, 2)

		const deleteTagResp = await rpc({
			jsonrpc: '2.0',
			id: 492,
			method: 'tools/call',
			params: { name: 'delete_tag', arguments: { tagId: createdTagJson.tag.id } },
		})
		const deleteTagJson = JSON.parse(
			(deleteTagResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { ok: boolean }
		assert.equal(deleteTagJson.ok, true)

		// People directory MCP CRUD + base64 avatar injection + cross-meeting reuse
		const tinyPngB64 =
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII='
		const upsertPersonResp = await rpc({
			jsonrpc: '2.0',
			id: 50,
			method: 'tools/call',
			params: {
				name: 'upsert_person',
				arguments: {
					name: 'Shuo Wang',
					aliases: ['Shuo'],
					title: 'Principal Applied Scientist',
					background: 'Office AI China',
					email: 'shuo@example.com',
					avatarBase64: tinyPngB64,
					avatarMimeType: 'image/png',
					color: 'sky',
				},
			},
		})
		const upsertPersonJson = JSON.parse(
			(upsertPersonResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as {
			created: boolean
			person: { id: string; name: string; avatar?: string; color?: string }
		}
		assert.equal(upsertPersonJson.created, true)
		assert.equal(upsertPersonJson.person.color, 'sky')
		assert.ok(upsertPersonJson.person.avatar?.startsWith('/api/people/'))

		// Fetch binary avatar directly from Daemon HTTP
		const avatarHttpRes = await fetch(`http://127.0.0.1:${port}${upsertPersonJson.person.avatar}`)
		assert.equal(avatarHttpRes.status, 200)
		assert.equal(avatarHttpRes.headers.get('content-type'), 'image/png')
		assert.ok((await avatarHttpRes.arrayBuffer()).byteLength > 10)

		const listPeopleResp = await rpc({
			jsonrpc: '2.0',
			id: 51,
			method: 'tools/call',
			params: { name: 'list_people', arguments: { query: 'shuo' } },
		})
		const listPeopleJson = JSON.parse(
			(listPeopleResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { people: Array<{ id: string; name: string }> }
		assert.ok(listPeopleJson.people.some((p) => p.id === upsertPersonJson.person.id))

		// Meeting referencing Shuo by alias auto-inherits directory avatar & title
		const reuseMeetingResp = await rpc({
			jsonrpc: '2.0',
			id: 52,
			method: 'tools/call',
			params: {
				name: 'upsert_meeting',
				arguments: {
					externalKey: 'cal:mcp-people-reuse',
					title: 'Reuse Test Meeting',
					attendees: [{ name: 'Shuo' }],
				},
			},
		})
		const reuseMeetingJson = JSON.parse(
			(reuseMeetingResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as {
			meeting: { attendees?: Array<{ personId?: string; avatar?: string; title?: string }> }
		}
		assert.equal(reuseMeetingJson.meeting.attendees?.[0]?.personId, upsertPersonJson.person.id)
		assert.equal(reuseMeetingJson.meeting.attendees?.[0]?.avatar, upsertPersonJson.person.avatar)
		assert.equal(reuseMeetingJson.meeting.attendees?.[0]?.title, 'Principal Applied Scientist')

		const updatePersonResp = await rpc({
			jsonrpc: '2.0',
			id: 53,
			method: 'tools/call',
			params: {
				name: 'update_person',
				arguments: { personId: upsertPersonJson.person.id, title: 'Partner Applied Scientist' },
			},
		})
		const updatePersonJson = JSON.parse(
			(updatePersonResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { person: { title?: string } }
		assert.equal(updatePersonJson.person.title, 'Partner Applied Scientist')

		const deletePersonResp = await rpc({
			jsonrpc: '2.0',
			id: 54,
			method: 'tools/call',
			params: { name: 'delete_person', arguments: { personId: upsertPersonJson.person.id } },
		})
		const deletePersonJson = JSON.parse(
			(deletePersonResp.json?.result as { content?: Array<{ text: string }> } | undefined)
				?.content?.[0]?.text ?? '{}',
		) as { ok: boolean }
		assert.equal(deletePersonJson.ok, true)

		// Retired append_meeting_context must return -32601
		const retiredResp = await rpc({
			jsonrpc: '2.0',
			id: 59,
			method: 'tools/call',
			params: {
				name: 'append_meeting_context',
				arguments: { meetingId, content: 'retired' },
			},
		})
		assert.equal(retiredResp.json?.error?.code, -32601)

		// Stateless substrate tools: slash externalKey, audio, compute_transcribe, transcript, notes, docs + CAS 409
		const slashKey = 'org/team:2026/12/21'
		const slashUpsert = await rpc({
			jsonrpc: '2.0',
			id: 60,
			method: 'tools/call',
			params: {
				name: 'upsert_meeting',
				arguments: { externalKey: slashKey, title: 'Slash Key Sync', status: 'completed' },
			},
		})
		const slashId = (
			JSON.parse(
				(slashUpsert.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
					'{}',
			) as { meeting: { id: string } }
		).meeting.id
		const slashDetail = daemon.vault.getMeeting(slashId)
		assert.ok(slashDetail)

		// Write small 16kHz PCM16 mono WAV on remote track
		const wavPath = daemon.vault.audioPath(slashDetail.dirName, 'remote')
		const numSamples = 16_000
		const wavBuf = Buffer.alloc(44 + numSamples * 2)
		wavBuf.write('RIFF', 0)
		wavBuf.writeUInt32LE(36 + numSamples * 2, 4)
		wavBuf.write('WAVEfmt ', 8)
		wavBuf.writeUInt32LE(16, 16)
		wavBuf.writeUInt16LE(1, 20)
		wavBuf.writeUInt16LE(1, 22)
		wavBuf.writeUInt32LE(16_000, 24)
		wavBuf.writeUInt32LE(32_000, 28)
		wavBuf.writeUInt16LE(2, 32)
		wavBuf.writeUInt16LE(16, 34)
		wavBuf.write('data', 36)
		wavBuf.writeUInt32LE(numSamples * 2, 40)
		mkdirSync(dirname(wavPath), { recursive: true })
		writeFileSync(wavPath, wavBuf)

		const audioResp = await rpc({
			jsonrpc: '2.0',
			id: 61,
			method: 'tools/call',
			params: { name: 'get_meeting_audio', arguments: { externalKey: slashKey } },
		})
		const audioJson = JSON.parse(
			(audioResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '{}',
		) as { tracks: Array<{ track: string; transcribable: boolean }>; configuredEngines: string[] }
		assert.equal(audioJson.tracks.find((t) => t.track === 'remote')?.transcribable, true)
		assert.ok(audioJson.configuredEngines.includes('kiwy'))

		const computeResp = await rpc({
			jsonrpc: '2.0',
			id: 62,
			method: 'tools/call',
			params: {
				name: 'compute_transcribe',
				arguments: { externalKey: slashKey, track: 'remote', engine: 'kiwy' },
			},
		})
		const computeJson = JSON.parse(
			(computeResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
				'{}',
		) as { phrases: Array<{ text: string }> }
		assert.equal(computeJson.phrases[0]?.text, 'MCP Kiwy secondary phrase')

		// Transcript get -> put -> stale CAS 409 structured isError -> patch
		const getTxResp = await rpc({
			jsonrpc: '2.0',
			id: 63,
			method: 'tools/call',
			params: { name: 'get_transcript', arguments: { externalKey: slashKey } },
		})
		const txBefore = JSON.parse(
			(getTxResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '{}',
		) as { revision: number }
		assert.equal(txBefore.revision, 0)

		const putTxResp = await rpc({
			jsonrpc: '2.0',
			id: 64,
			method: 'tools/call',
			params: {
				name: 'put_transcript',
				arguments: {
					externalKey: slashKey,
					ifMatchRevision: 0,
					completeSnapshot: true,
					turns: [
						{
							id: 'mcp-t1',
							track: 'remote',
							speaker: 'Alice',
							text: 'Hello MCP transcript',
							startMs: 0,
							endMs: 1000,
						},
					],
				},
			},
		})
		const txAfterPut = JSON.parse(
			(putTxResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '{}',
		) as { revision: number }
		assert.equal(txAfterPut.revision, 1)

		const staleTxResp = await rpc({
			jsonrpc: '2.0',
			id: 65,
			method: 'tools/call',
			params: {
				name: 'put_transcript',
				arguments: {
					externalKey: slashKey,
					ifMatchRevision: 0,
					completeSnapshot: true,
					turns: [],
				},
			},
		})
		const staleResult = staleTxResp.json?.result as {
			isError?: boolean
			content: Array<{ text: string }>
		}
		assert.equal(staleResult.isError, true)
		const staleErrJson = JSON.parse(staleResult.content[0]?.text ?? '{}') as {
			status: number
			currentRevision: number
		}
		assert.equal(staleErrJson.status, 409)
		assert.equal(staleErrJson.currentRevision, 1)

		const patchTxResp = await rpc({
			jsonrpc: '2.0',
			id: 66,
			method: 'tools/call',
			params: {
				name: 'patch_transcript',
				arguments: {
					externalKey: slashKey,
					ifMatchRevision: 1,
					ops: [{ op: 'update_turn', turnId: 'mcp-t1', patch: { text: 'Patched via MCP' } }],
				},
			},
		})
		const patchedTxJson = JSON.parse(
			(patchTxResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
				'{}',
		) as { revision: number }
		assert.equal(patchedTxJson.revision, 2)

		// Notes get & put
		const getNotesResp = await rpc({
			jsonrpc: '2.0',
			id: 67,
			method: 'tools/call',
			params: { name: 'get_notes', arguments: { externalKey: slashKey } },
		})
		const notesRev = (
			JSON.parse(
				(getNotesResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
					'{}',
			) as { notesRevision: number }
		).notesRevision
		const putNotesResp = await rpc({
			jsonrpc: '2.0',
			id: 68,
			method: 'tools/call',
			params: {
				name: 'put_notes',
				arguments: {
					externalKey: slashKey,
					ifMatchRevision: notesRev,
					overview: 'MCP notes overview',
					decisions: ['Ship substrate'],
					actions: [{ text: 'Verify report', owner: 'Alice' }],
				},
			},
		})
		const putNotesJson = JSON.parse(
			(putNotesResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
				'{}',
		) as { notesRevision: number }
		assert.equal(putNotesJson.notesRevision, notesRev + 1)

		// Docs put, list, get, resource template read, and delete with CAS
		const putDocResp = await rpc({
			jsonrpc: '2.0',
			id: 69,
			method: 'tools/call',
			params: {
				name: 'put_meeting_doc',
				arguments: {
					externalKey: slashKey,
					slug: 'workiq-report',
					kind: 'report',
					title: 'WorkIQ Verified Report',
					content: '# Verified\n\nAll facts checked.',
					source: 'workiq-agent',
				},
			},
		})
		const putDocJson = JSON.parse(
			(putDocResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
				'{}',
		) as { doc: { revision: number } }
		assert.equal(putDocJson.doc.revision, 1)

		const listDocsResp = await rpc({
			jsonrpc: '2.0',
			id: 70,
			method: 'tools/call',
			params: { name: 'list_meeting_docs', arguments: { externalKey: slashKey, kind: 'report' } },
		})
		const listDocsJson = JSON.parse(
			(listDocsResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
				'{}',
		) as { docs: Array<{ slug: string }> }
		assert.equal(listDocsJson.docs[0]?.slug, 'workiq-report')

		const getDocResp = await rpc({
			jsonrpc: '2.0',
			id: 71,
			method: 'tools/call',
			params: {
				name: 'get_meeting_doc',
				arguments: { externalKey: slashKey, slug: 'workiq-report' },
			},
		})
		const getDocJson = JSON.parse(
			(getDocResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
				'{}',
		) as { doc: { content: string } }
		assert.match(getDocJson.doc.content, /All facts checked/)

		const docResResp = await rpc({
			jsonrpc: '2.0',
			id: 72,
			method: 'resources/read',
			params: { uri: `roso://meetings/${encodeURIComponent(slashKey)}/docs/workiq-report.md` },
		})
		const docResText =
			(docResResp.json?.result as { contents?: Array<{ text: string }> })?.contents?.[0]?.text ?? ''
		assert.match(docResText, /All facts checked/)

		const delDocResp = await rpc({
			jsonrpc: '2.0',
			id: 73,
			method: 'tools/call',
			params: {
				name: 'delete_meeting_doc',
				arguments: { externalKey: slashKey, slug: 'workiq-report', ifMatchRevision: 1 },
			},
		})
		const delDocJson = JSON.parse(
			(delDocResp.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ??
				'{}',
		) as { deleted: boolean }
		assert.equal(delDocJson.deleted, true)

		// Oversized multi-byte glossary resource strictly respects MAX_MCP_RESOURCE_BYTES
		const hugeTerms = Array.from({ length: 8500 }, (_, i) => `术语词条_${i}_🚀_GlossaryEntry`)
		daemon.vault.setGlossary(hugeTerms)
		const bigGlossResp = await rpc({
			jsonrpc: '2.0',
			id: 33,
			method: 'resources/read',
			params: { uri: 'roso://glossary.md' },
		})
		const bigGlossText =
			(bigGlossResp.json?.result as { contents?: Array<{ text: string }> } | undefined)
				?.contents?.[0]?.text ?? ''
		assert.ok(Buffer.byteLength(bigGlossText, 'utf8') <= MAX_MCP_RESOURCE_BYTES)
		assert.equal(bigGlossText.includes('\ufffd'), false)
		assert.match(bigGlossText, /truncated at 256 KiB/)
	})
})
