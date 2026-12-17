import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMcpDaemonClient } from '../mcp/daemonClient.ts'
import { RosoMcpServer } from '../mcp/server.ts'
import { runMcpStdioTransport } from '../mcp/stdio.ts'

export interface CliResult {
	code: number
	stdout: string
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
	const idx = argv.indexOf(flag)
	return idx >= 0 ? argv[idx + 1] : undefined
}

export async function runCli(argv: readonly string[], daemonUrl: string): Promise<CliResult> {
	const [cmd, sub, arg1, arg2, arg3] = argv
	if (!cmd || cmd === '--help' || cmd === '-h') {
		return {
			code: 0,
			stdout: [
				'roso - local-first personal meeting intelligence CLI',
				'',
				'Usage:',
				'  roso live [--url <daemonUrl>]',
				'  roso mcp serve [--url <daemonUrl>]',
				'  roso settings show [--url <daemonUrl>]',
				'  roso workspace rebuild [--url <daemonUrl>]',
				'  roso meetings list [--q <query>] [--url <daemonUrl>]',
				'  roso meetings create <title> [--scene <scene>] [--mode dual|mic]',
				'  roso meetings upsert --external-key <key> --title <title> [--start <iso>] [--end <iso>] [--series <name>] [--attendees-json <json>] [--agenda-file <path>]',
				'  roso meetings attach <meetingId> (--text <str> | --file <path>) [--section <id>] [--title <title>]',
				'  roso meetings show <meetingId>',
				'  roso meetings start|pause|resume|end <meetingId>',
				'  roso actions list [--status open|done|all] [--series <id>]',
				'  roso plugins list',
				'  roso plugins run <pluginId> <commandId> <meetingId[,meetingId2]>',
			].join('\n'),
		}
	}

	if (cmd === 'live') {
		const res = await fetch(`${daemonUrl}/api/live`)
		if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
		return { code: 0, stdout: await res.text() }
	}

	if (cmd === 'settings' && sub === 'show') {
		const res = await fetch(`${daemonUrl}/api/settings`)
		if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
		return { code: 0, stdout: await res.text() }
	}

	if (cmd === 'workspace' && sub === 'rebuild') {
		const res = await fetch(`${daemonUrl}/api/workspace/rebuild`, { method: 'POST' })
		if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
		return { code: 0, stdout: await res.text() }
	}

	if (cmd === 'meetings') {
		if (sub === 'list') {
			const q = readFlag(argv, '--q')
			const qs = q ? `?q=${encodeURIComponent(q)}` : ''
			const res = await fetch(`${daemonUrl}/api/meetings${qs}`)
			if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
			return { code: 0, stdout: await res.text() }
		}
		if (sub === 'create' && arg1) {
			const scene = readFlag(argv, '--scene')
			const mode = readFlag(argv, '--mode')
			const res = await fetch(`${daemonUrl}/api/meetings`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					title: arg1,
					...(scene ? { scene } : {}),
					...(mode ? { mode } : {}),
				}),
			})
			if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
			return { code: 0, stdout: await res.text() }
		}
		if (sub === 'upsert') {
			const externalKey = readFlag(argv, '--external-key')
			if (!externalKey) {
				return { code: 1, stdout: 'Missing required --external-key' }
			}
			const title = readFlag(argv, '--title')
			const scheduledStartAt = readFlag(argv, '--start')
			const scheduledEndAt = readFlag(argv, '--end')
			const seriesName = readFlag(argv, '--series')
			const attendeesRaw = readFlag(argv, '--attendees-json')
			const agendaFile = readFlag(argv, '--agenda-file')
			let attendees: unknown
			if (attendeesRaw) {
				try {
					attendees = JSON.parse(attendeesRaw)
				} catch {
					return { code: 1, stdout: 'Invalid JSON in --attendees-json' }
				}
			}
			const agenda = agendaFile ? readFileSync(agendaFile, 'utf8') : undefined
			const res = await fetch(`${daemonUrl}/api/meetings/upsert`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					externalKey,
					...(title ? { title } : {}),
					...(scheduledStartAt ? { scheduledStartAt } : {}),
					...(scheduledEndAt ? { scheduledEndAt } : {}),
					...(seriesName ? { seriesName } : {}),
					...(attendees !== undefined ? { attendees } : {}),
					...(agenda !== undefined ? { agenda } : {}),
				}),
			})
			if (!res.ok)
				return { code: 1, stdout: `Daemon error: HTTP ${res.status} ${await res.text()}` }
			return { code: 0, stdout: await res.text() }
		}
		if (sub === 'attach' && arg1) {
			const inlineText = readFlag(argv, '--text')
			const filePath = readFlag(argv, '--file')
			const sectionId = readFlag(argv, '--section')
			const title = readFlag(argv, '--title')
			const content = inlineText ?? (filePath ? readFileSync(filePath, 'utf8') : '')
			if (!content.trim()) {
				return { code: 1, stdout: 'Provide non-empty --text or --file' }
			}
			const res = await fetch(`${daemonUrl}/api/meetings/${encodeURIComponent(arg1)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					context: {
						content,
						mode: sectionId ? 'upsert_section' : 'append',
						...(sectionId ? { sectionId } : {}),
						...(title ? { title } : {}),
					},
				}),
			})
			if (!res.ok)
				return { code: 1, stdout: `Daemon error: HTTP ${res.status} ${await res.text()}` }
			return { code: 0, stdout: await res.text() }
		}
		if (sub === 'show' && arg1) {
			const res = await fetch(`${daemonUrl}/api/meetings/${encodeURIComponent(arg1)}`)
			if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
			return { code: 0, stdout: await res.text() }
		}
		if ((sub === 'start' || sub === 'pause' || sub === 'resume' || sub === 'end') && arg1) {
			const res = await fetch(`${daemonUrl}/api/meetings/${encodeURIComponent(arg1)}/${sub}`, {
				method: 'POST',
			})
			if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
			return { code: 0, stdout: await res.text() }
		}
	}

	if (cmd === 'actions' && sub === 'list') {
		const status = readFlag(argv, '--status')
		const seriesId = readFlag(argv, '--series')
		const params = new URLSearchParams()
		if (status) params.set('status', status)
		if (seriesId) params.set('seriesId', seriesId)
		const qs = params.toString()
		const res = await fetch(`${daemonUrl}/api/actions${qs ? `?${qs}` : ''}`)
		if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
		return { code: 0, stdout: await res.text() }
	}

	if (cmd === 'plugins') {
		if (sub === 'list') {
			const res = await fetch(`${daemonUrl}/api/plugins`)
			if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
			return { code: 0, stdout: await res.text() }
		}
		if (sub === 'run' && arg1 && arg2 && arg3) {
			const meetingIds = arg3
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean)
			const scope = meetingIds.length > 1 ? 'workspace' : 'meeting'
			const res = await fetch(`${daemonUrl}/api/plugins/${encodeURIComponent(arg1)}/run`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ commandId: arg2, scope, meetingIds }),
			})
			if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
			return { code: 0, stdout: await res.text() }
		}
	}

	return { code: 1, stdout: `Unknown command: ${argv.join(' ')}` }
}

const isEntrypoint =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
	const args = process.argv.slice(2)
	const urlIdx = args.indexOf('--url')
	let daemonUrl = `http://127.0.0.1:${process.env.ROSO_DAEMON_PORT ?? 37068}`
	if (urlIdx >= 0) {
		const val = args[urlIdx + 1]
		if (!val || val.startsWith('-')) {
			console.error('Missing value for --url')
			process.exit(1)
		}
		daemonUrl = val
	}
	const cleanedArgs = urlIdx >= 0 ? args.filter((_, i) => i !== urlIdx && i !== urlIdx + 1) : args
	if (cleanedArgs[0] === 'mcp' && cleanedArgs[1] === 'serve') {
		const client = createMcpDaemonClient(daemonUrl)
		const server = new RosoMcpServer(client)
		runMcpStdioTransport({ server }).catch((err) => {
			console.error(err instanceof Error ? err.message : String(err))
			process.exit(1)
		})
	} else {
		runCli(cleanedArgs, daemonUrl).then((result) => {
			console.log(result.stdout)
			process.exit(result.code)
		})
	}
}
