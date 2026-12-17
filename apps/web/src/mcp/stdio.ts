import type { Readable, Writable } from 'node:stream'
import type { JsonRpcRequest, RosoMcpServer } from './server.ts'

export async function runMcpStdioTransport(options: {
	server: RosoMcpServer
	input?: Readable
	output?: Writable
}): Promise<void> {
	const input = options.input ?? process.stdin
	const output = options.output ?? process.stdout

	let buffer = ''
	const writeJson = (payload: unknown) => {
		output.write(`${JSON.stringify(payload)}\n`)
	}

	const processLine = async (rawLine: string) => {
		const line = rawLine.trim()
		if (!line) return
		let msg: JsonRpcRequest
		try {
			msg = JSON.parse(line) as JsonRpcRequest
		} catch {
			writeJson({
				jsonrpc: '2.0',
				id: null,
				error: { code: -32700, message: 'Parse error' },
			})
			return
		}
		if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
			writeJson({
				jsonrpc: '2.0',
				id: msg && typeof msg === 'object' ? (msg.id ?? null) : null,
				error: { code: -32600, message: 'Invalid Request' },
			})
			return
		}
		const response = await options.server.handleRequest(msg)
		if (response) {
			writeJson(response)
		}
	}

	input.setEncoding('utf8')
	for await (const chunk of input) {
		buffer += String(chunk)
		let nl = buffer.indexOf('\n')
		while (nl >= 0) {
			const line = buffer.slice(0, nl)
			buffer = buffer.slice(nl + 1)
			await processLine(line)
			nl = buffer.indexOf('\n')
		}
	}
	if (buffer.trim()) {
		await processLine(buffer)
	}
}
