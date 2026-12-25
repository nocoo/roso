import { SubstrateHttpError } from '../shared/substrateContract.ts'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function assertLoopbackDaemonUrl(rawUrl: string): string {
	let parsed: URL
	try {
		parsed = new URL(rawUrl)
	} catch {
		throw new Error(`Invalid MCP daemon URL: ${rawUrl}`)
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`Unsupported MCP daemon protocol: ${parsed.protocol}`)
	}
	if (parsed.username || parsed.password) {
		throw new Error('MCP daemon URL cannot contain credentials')
	}
	if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
		throw new Error(`MCP daemon URL must target loopback host, got '${parsed.hostname}'`)
	}
	return parsed.toString().replace(/\/+$/, '')
}

export function isAllowedMcpPath(method: string, rawPathAndQuery: string): boolean {
	// Parse path vs query first so legitimate external keys with slashes/colons in `?key=...` work,
	// while still rejecting path traversal or encoded separators in the raw pathname!
	const qIdx = rawPathAndQuery.indexOf('?')
	const rawPathOnly = qIdx >= 0 ? rawPathAndQuery.slice(0, qIdx) : rawPathAndQuery
	if (/\\|%2e|%2f|\.\./i.test(rawPathOnly)) return false
	let pathname: string
	try {
		pathname = new URL(rawPathAndQuery, 'http://127.0.0.1').pathname
	} catch {
		return false
	}

	const upper = method.toUpperCase()
	if (upper === 'GET' && pathname === '/api/meetings') return true
	if (upper === 'GET' && pathname === '/api/meetings/by-external-key') return true
	if (upper === 'PUT' && pathname === '/api/meetings/upsert') return true
	if (upper === 'GET' && pathname === '/api/actions') return true
	if (upper === 'GET' && pathname === '/api/search') return true
	if (upper === 'GET' && pathname === '/api/glossary') return true
	if (upper === 'POST' && pathname === '/api/glossary/terms') return true
	if ((upper === 'GET' || upper === 'POST') && pathname === '/api/tags') return true
	if ((upper === 'PATCH' || upper === 'DELETE') && /^\/api\/tags\/[^/]+$/.test(pathname)) {
		return true
	}
	if ((upper === 'GET' || upper === 'POST') && pathname === '/api/series') return true
	if ((upper === 'PATCH' || upper === 'DELETE') && /^\/api\/series\/[^/]+$/.test(pathname)) {
		return true
	}
	if (upper === 'POST' && /^\/api\/series\/[^/]+\/merge$/.test(pathname)) return true
	if ((upper === 'GET' || upper === 'POST') && pathname === '/api/people') return true
	if (
		(upper === 'GET' || upper === 'PATCH' || upper === 'DELETE') &&
		/^\/api\/people\/[^/]+$/.test(pathname)
	) {
		return true
	}
	if (upper === 'POST' && /^\/api\/people\/[^/]+\/merge$/.test(pathname)) return true

	const singleMeetingMatch = pathname.match(/^\/api\/meetings\/([^/]+)$/)
	if (
		singleMeetingMatch?.[1] &&
		singleMeetingMatch[1] !== 'upsert' &&
		singleMeetingMatch[1] !== 'by-external-key'
	) {
		return upper === 'GET' || upper === 'PATCH'
	}

	// Audio descriptor ONLY (never raw /audio/:track bytes!)
	if (upper === 'GET' && /^\/api\/meetings\/[^/]+\/audio$/.test(pathname)) {
		return true
	}

	// Stateless bounded compute transcription
	if (upper === 'POST' && /^\/api\/meetings\/[^/]+\/compute\/transcribe$/.test(pathname)) {
		return true
	}

	// Versioned sub-resources: transcript, notes, documents
	if (
		(upper === 'GET' || upper === 'PUT' || upper === 'PATCH') &&
		/^\/api\/meetings\/[^/]+\/transcript$/.test(pathname)
	) {
		return true
	}
	if ((upper === 'GET' || upper === 'PUT') && /^\/api\/meetings\/[^/]+\/notes$/.test(pathname)) {
		return true
	}
	if (upper === 'GET' && /^\/api\/meetings\/[^/]+\/documents$/.test(pathname)) {
		return true
	}
	if (
		(upper === 'GET' || upper === 'PUT' || upper === 'DELETE') &&
		/^\/api\/meetings\/[^/]+\/documents\/[^/]+$/.test(pathname)
	) {
		return true
	}

	if (
		upper === 'GET' &&
		/^\/api\/meetings\/[^/]+\/markdown\/(context\.md|notes\.md|workspace\.md|transcript\.md)$/.test(
			pathname,
		)
	) {
		return true
	}

	if (
		upper === 'PATCH' &&
		(/^\/api\/meetings\/[^/]+\/actions$/.test(pathname) ||
			/^\/api\/meetings\/[^/]+\/actions\/[^/]+$/.test(pathname))
	) {
		return true
	}

	return false
}

export interface McpDaemonClient {
	readonly baseUrl: string
	request<T = unknown>(
		method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
		pathAndQuery: string,
		body?: unknown,
	): Promise<T>
}

export function createMcpDaemonClient(
	daemonUrl: string,
	fetchImpl: typeof fetch = fetch,
): McpDaemonClient {
	const baseUrl = assertLoopbackDaemonUrl(daemonUrl)
	return {
		baseUrl,
		async request<T = unknown>(
			method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
			pathAndQuery: string,
			body?: unknown,
		): Promise<T> {
			if (!isAllowedMcpPath(method, pathAndQuery)) {
				throw new Error(`MCP blocked disallowed Daemon route: ${method} ${pathAndQuery}`)
			}
			const headers: Record<string, string> = {}
			if (body !== undefined) {
				headers['Content-Type'] = 'application/json'
			}
			const res = await fetchImpl(`${baseUrl}${pathAndQuery}`, {
				method,
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				redirect: 'manual',
			})
			if (res.status >= 300 && res.status < 400) {
				throw new Error(`MCP rejected HTTP redirect (${res.status}) from ${pathAndQuery}`)
			}
			const text = await res.text()
			let parsed: unknown
			try {
				parsed = text ? JSON.parse(text) : {}
			} catch {
				parsed = { raw: text }
			}
			if (!res.ok) {
				const errObj =
					parsed && typeof parsed === 'object'
						? (parsed as {
								error?: string
								message?: string
								currentRevision?: number
								details?: unknown
								issues?: unknown
							})
						: {}
				const code =
					typeof errObj.error === 'string' && errObj.error ? errObj.error : `HTTP_${res.status}`
				const message =
					errObj.message || errObj.error || `Daemon HTTP ${res.status} on ${method} ${pathAndQuery}`
				throw new SubstrateHttpError(res.status, code, message, {
					...(typeof errObj.currentRevision === 'number'
						? { currentRevision: errObj.currentRevision }
						: {}),
					...(errObj.details !== undefined
						? { details: errObj.details }
						: errObj.issues !== undefined
							? { details: errObj.issues }
							: {}),
				})
			}
			return parsed as T
		},
	}
}
