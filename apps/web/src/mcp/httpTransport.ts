import type { IncomingMessage, ServerResponse } from 'node:http'
import type { JsonRpcRequest, JsonRpcResponse, RosoMcpServer } from './server.ts'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
export const MAX_MCP_HTTP_BODY_BYTES = 4 * 1024 * 1024

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
	if (!hostHeader) return false
	const trimmed = hostHeader.trim()
	if (!trimmed || /[\s/@\\]/.test(trimmed)) return false
	try {
		const parsed = new URL(`http://${trimmed}`)
		return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
	} catch {
		return false
	}
}

export function isLoopbackOriginHeader(originHeader: string | undefined): boolean {
	if (!originHeader) return true
	try {
		const parsed = new URL(originHeader)
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
		return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
	} catch {
		return false
	}
}

function writeJson(
	res: ServerResponse,
	status: number,
	payload: unknown,
	extraHeaders?: Record<string, string>,
): void {
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
		...extraHeaders,
	})
	res.end(JSON.stringify(payload))
}

async function readBoundedText(
	req: IncomingMessage,
	maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
	const chunks: Buffer[] = []
	let total = 0
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		total += buf.length
		if (total > maxBytes) {
			return { ok: false }
		}
		chunks.push(buf)
	}
	return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
}

async function processRpcItem(
	item: unknown,
	server: RosoMcpServer,
): Promise<JsonRpcResponse | null> {
	if (!item || typeof item !== 'object' || Array.isArray(item)) {
		return {
			jsonrpc: '2.0',
			id: null,
			error: { code: -32600, message: 'Invalid Request' },
		}
	}
	const msg = item as Partial<JsonRpcRequest> & { result?: unknown; error?: unknown }
	if (typeof msg.method !== 'string') {
		if (msg.jsonrpc === '2.0' && ('result' in msg || 'error' in msg)) {
			return null
		}
		return {
			jsonrpc: '2.0',
			id: msg.id ?? null,
			error: { code: -32600, message: 'Invalid Request' },
		}
	}
	return server.handleRequest(msg as JsonRpcRequest)
}

export async function handleMcpHttpRequest(
	req: IncomingMessage,
	res: ServerResponse,
	server: RosoMcpServer,
): Promise<void> {
	if (!isLoopbackHostHeader(req.headers.host)) {
		writeJson(res, 403, { error: 'FORBIDDEN_HOST', message: 'MCP endpoint is loopback-only' })
		return
	}
	if (!isLoopbackOriginHeader(req.headers.origin)) {
		writeJson(res, 403, { error: 'FORBIDDEN_ORIGIN', message: 'MCP origin must be loopback' })
		return
	}

	const method = (req.method ?? 'GET').toUpperCase()
	if (method === 'OPTIONS') {
		res.writeHead(204, {
			Allow: 'POST, DELETE, OPTIONS',
			'Cache-Control': 'no-store',
		})
		res.end()
		return
	}

	if (method === 'DELETE') {
		res.writeHead(204, { 'Cache-Control': 'no-store' })
		res.end()
		return
	}

	if (method !== 'POST') {
		writeJson(
			res,
			405,
			{
				error: 'METHOD_NOT_ALLOWED',
				message: 'Use POST /mcp for stateless Streamable HTTP JSON-RPC 2.0 requests',
			},
			{ Allow: 'POST, DELETE, OPTIONS' },
		)
		return
	}

	const bodyRead = await readBoundedText(req, MAX_MCP_HTTP_BODY_BYTES)
	if (!bodyRead.ok) {
		writeJson(res, 413, {
			jsonrpc: '2.0',
			id: null,
			error: { code: -32600, message: 'Request payload exceeds 1 MiB limit' },
		})
		return
	}

	const trimmed = bodyRead.text.trim()
	if (!trimmed) {
		writeJson(res, 400, {
			jsonrpc: '2.0',
			id: null,
			error: { code: -32700, message: 'Parse error' },
		})
		return
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(trimmed)
	} catch {
		writeJson(res, 400, {
			jsonrpc: '2.0',
			id: null,
			error: { code: -32700, message: 'Parse error' },
		})
		return
	}

	if (Array.isArray(parsed)) {
		if (parsed.length === 0) {
			writeJson(res, 400, {
				jsonrpc: '2.0',
				id: null,
				error: { code: -32600, message: 'Invalid Request' },
			})
			return
		}
		const responses: JsonRpcResponse[] = []
		for (const item of parsed) {
			const response = await processRpcItem(item, server)
			if (response) responses.push(response)
		}
		if (responses.length === 0) {
			res.writeHead(202, { 'Cache-Control': 'no-store' })
			res.end()
			return
		}
		writeJson(res, 200, responses)
		return
	}

	const response = await processRpcItem(parsed, server)
	if (!response) {
		res.writeHead(202, { 'Cache-Control': 'no-store' })
		res.end()
		return
	}
	const status = response.error?.code === -32600 ? 400 : 200
	writeJson(res, status, response)
}
