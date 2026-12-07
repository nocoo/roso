import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface CliResult {
	code: number
	stdout: string
}

export async function runCli(argv: readonly string[], daemonUrl: string): Promise<CliResult> {
	const [cmd, sub] = argv
	if (!cmd || cmd === '--help' || cmd === '-h') {
		return {
			code: 0,
			stdout: [
				'roso - local-first personal meeting management CLI',
				'',
				'Usage:',
				'  roso live [--url <daemonUrl>]',
				'  roso meetings list [--url <daemonUrl>]',
			].join('\n'),
		}
	}

	if (cmd === 'live') {
		const res = await fetch(`${daemonUrl}/api/live`)
		if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
		return { code: 0, stdout: await res.text() }
	}

	if (cmd === 'meetings' && sub === 'list') {
		const res = await fetch(`${daemonUrl}/api/meetings`)
		if (!res.ok) return { code: 1, stdout: `Daemon error: HTTP ${res.status}` }
		return { code: 0, stdout: await res.text() }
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
			? args[urlIdx + 1]
			: `http://127.0.0.1:${process.env.ROSO_DAEMON_PORT ?? 37083}`
	const cleanedArgs = args.filter((_, i) => i !== urlIdx && i !== urlIdx + 1)
	runCli(cleanedArgs, daemonUrl).then((result) => {
		console.log(result.stdout)
		process.exit(result.code)
	})
}
