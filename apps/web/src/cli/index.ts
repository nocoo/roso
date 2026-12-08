import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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
				'  roso settings show [--url <daemonUrl>]',
				'  roso workspace rebuild [--url <daemonUrl>]',
				'  roso meetings list [--q <query>] [--url <daemonUrl>]',
				'  roso meetings create <title> [--scene <scene>] [--mode dual|mic]',
				'  roso meetings show <meetingId>',
				'  roso meetings start|pause|resume|end <meetingId>',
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
	const daemonUrl =
		urlIdx >= 0 && args[urlIdx + 1]
			? (args[urlIdx + 1] ?? '')
			: `http://127.0.0.1:${process.env.ROSO_DAEMON_PORT ?? 37068}`
	const cleanedArgs = args.filter((_, i) => i !== urlIdx && i !== urlIdx + 1)
	runCli(cleanedArgs, daemonUrl).then((result) => {
		console.log(result.stdout)
		process.exit(result.code)
	})
}
