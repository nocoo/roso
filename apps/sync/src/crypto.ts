import type { AccessTokenPayload, VerifiedAccessIdentity } from './types.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function base64UrlEncode(input: Uint8Array | string): string {
	const bytes = typeof input === 'string' ? encoder.encode(input) : input
	let binary = ''
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i] ?? 0)
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function base64UrlDecode(input: string): Uint8Array {
	const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
	const padLen = (4 - (normalized.length % 4)) % 4
	const padded = normalized + '='.repeat(padLen)
	const binary = atob(padded)
	const out = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i)
	}
	return out
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
	const bytes = typeof input === 'string' ? encoder.encode(input) : input
	const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
	const arr = new Uint8Array(digest)
	let hex = ''
	for (let i = 0; i < arr.length; i++) {
		hex += (arr[i] ?? 0).toString(16).padStart(2, '0')
	}
	return hex
}

export function randomToken(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength)
	crypto.getRandomValues(bytes)
	return base64UrlEncode(bytes)
}

export function timingSafeEqual(a: string, b: string): boolean {
	const ab = encoder.encode(a)
	const bb = encoder.encode(b)
	if (ab.length !== bb.length) return false
	let diff = 0
	for (let i = 0; i < ab.length; i++) {
		diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0)
	}
	return diff === 0
}

export async function computePkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', encoder.encode(verifier))
	return base64UrlEncode(new Uint8Array(digest))
}

export async function verifyPkceS256(verifier: string, challenge: string): Promise<boolean> {
	if (!verifier || verifier.length < 43 || verifier.length > 128) return false
	if (!challenge) return false
	const expected = await computePkceChallenge(verifier)
	return timingSafeEqual(expected, challenge)
}

export async function signHs256Jwt(
	payload: Omit<AccessTokenPayload, 'iat' | 'exp'>,
	secret: string,
	ttlSec = 3600,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
	const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
	const fullPayload: AccessTokenPayload = {
		...payload,
		iat: nowSec,
		exp: nowSec + ttlSec,
	}
	const body = base64UrlEncode(JSON.stringify(fullPayload))
	const signingInput = `${header}.${body}`
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	)
	const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput))
	return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`
}

export async function verifyHs256Jwt(
	token: string,
	secret: string,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<AccessTokenPayload | null> {
	const parts = token.split('.')
	if (parts.length !== 3) return null
	const [headerB64, payloadB64, sigB64] = parts
	if (!headerB64 || !payloadB64 || !sigB64) return null
	try {
		const header = JSON.parse(decoder.decode(base64UrlDecode(headerB64))) as { alg?: string }
		if (header.alg !== 'HS256') return null
		const key = await crypto.subtle.importKey(
			'raw',
			encoder.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['verify'],
		)
		const valid = await crypto.subtle.verify(
			'HMAC',
			key,
			base64UrlDecode(sigB64) as BufferSource,
			encoder.encode(`${headerB64}.${payloadB64}`),
		)
		if (!valid) return null
		const payload = JSON.parse(
			decoder.decode(base64UrlDecode(payloadB64)),
		) as Partial<AccessTokenPayload>
		if (
			typeof payload.sub !== 'string' ||
			typeof payload.email !== 'string' ||
			typeof payload.did !== 'string' ||
			typeof payload.exp !== 'number' ||
			typeof payload.iat !== 'number'
		) {
			return null
		}
		if (payload.exp <= nowSec) return null
		return payload as AccessTokenPayload
	} catch {
		return null
	}
}

interface JwkWithKid extends JsonWebKey {
	kid?: string
}

const jwksCache = new Map<string, { fetchedAtMs: number; keys: JwkWithKid[] }>()
const JWKS_CACHE_TTL_MS = 5 * 60_000

async function loadJwksKeys(
	teamDomain: string,
	fetchImpl: typeof fetch,
	forceRefresh = false,
): Promise<JwkWithKid[]> {
	const normalized = teamDomain.replace(/\/+$/, '')
	const cached = jwksCache.get(normalized)
	if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < JWKS_CACHE_TTL_MS) {
		return cached.keys
	}
	const res = await fetchImpl(`${normalized}/cdn-cgi/access/certs`, {
		headers: { Accept: 'application/json' },
	})
	if (!res.ok) {
		throw new Error(`Failed to fetch CF Access JWKS: HTTP ${res.status}`)
	}
	const data = (await res.json()) as { keys?: JwkWithKid[] }
	const keys = Array.isArray(data.keys) ? data.keys : []
	jwksCache.set(normalized, { fetchedAtMs: Date.now(), keys })
	return keys
}

export function clearJwksCache(): void {
	jwksCache.clear()
}

export async function verifyCfAccessJwt(
	token: string,
	options: {
		teamDomain: string
		aud: string
		fetchImpl?: typeof fetch
		nowSec?: number
	},
): Promise<VerifiedAccessIdentity | null> {
	const parts = token.split('.')
	if (parts.length !== 3) return null
	const [headerB64, payloadB64, sigB64] = parts
	if (!headerB64 || !payloadB64 || !sigB64) return null

	try {
		const header = JSON.parse(decoder.decode(base64UrlDecode(headerB64))) as {
			alg?: string
			kid?: string
		}
		if (header.alg !== 'RS256' || !header.kid) return null

		const payload = JSON.parse(decoder.decode(base64UrlDecode(payloadB64))) as {
			iss?: string
			aud?: string | string[]
			exp?: number
			nbf?: number
			email?: string
			sub?: string
		}
		const expectedIss = options.teamDomain.replace(/\/+$/, '')
		const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000)

		if (payload.iss?.replace(/\/+$/, '') !== expectedIss) return null
		const audList = Array.isArray(payload.aud)
			? payload.aud
			: typeof payload.aud === 'string'
				? [payload.aud]
				: []
		if (!audList.includes(options.aud)) return null
		if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null
		if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) return null
		if (typeof payload.email !== 'string' || !payload.email.trim()) return null

		const fetchImpl = options.fetchImpl ?? fetch
		let keys = await loadJwksKeys(expectedIss, fetchImpl, false)
		let jwk = keys.find((k) => k.kid === header.kid)
		if (!jwk) {
			keys = await loadJwksKeys(expectedIss, fetchImpl, true)
			jwk = keys.find((k) => k.kid === header.kid)
		}
		if (!jwk) return null

		const cryptoKey = await crypto.subtle.importKey(
			'jwk',
			jwk,
			{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
			false,
			['verify'],
		)
		const ok = await crypto.subtle.verify(
			'RSASSA-PKCS1-v1_5',
			cryptoKey,
			base64UrlDecode(sigB64) as BufferSource,
			encoder.encode(`${headerB64}.${payloadB64}`),
		)
		if (!ok) return null

		const email = payload.email.trim().toLowerCase()
		const sub =
			typeof payload.sub === 'string' && payload.sub.trim()
				? payload.sub.trim()
				: `email:${await sha256Hex(email)}`
		return { sub, email }
	} catch {
		return null
	}
}

export function extractCfAccessToken(request: Request): string | null {
	const header = request.headers.get('cf-access-jwt-assertion')?.trim()
	if (header) return header
	const cookie = request.headers.get('cookie') ?? ''
	for (const part of cookie.split(';')) {
		const [name, ...rest] = part.trim().split('=')
		if (name === 'CF_Authorization' && rest.length > 0) {
			const val = rest.join('=').trim()
			if (val) return val
		}
	}
	return null
}

export function isAllowedRedirectUri(rawUri: string): boolean {
	try {
		const url = new URL(rawUri)
		if (url.username || url.password) return false
		if (url.pathname !== '/api/sync/auth/callback') return false
		if (url.search || url.hash) return false
		if (url.protocol === 'http:') {
			return url.hostname === '127.0.0.1' || url.hostname === 'localhost'
		}
		if (url.protocol === 'https:') {
			const host = url.hostname.toLowerCase()
			return (
				(host.endsWith('.dev.hexly.ai') && host.length > '.dev.hexly.ai'.length) ||
				(host.endsWith('.work.hexly.ai') && host.length > '.work.hexly.ai'.length)
			)
		}
		return false
	} catch {
		return false
	}
}
