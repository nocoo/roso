import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const INTEGRATION = ['src/cli/index.test.ts', 'src/server/index.test.ts']

function discover(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name)
		if (entry.isDirectory()) return discover(path)
		return entry.name.endsWith('.test.ts') ? [path] : []
	})
}

const selection = process.argv[2] ?? 'all'
if (!['unit', 'integration', 'all'].includes(selection)) {
	console.error(`Unknown test selection: ${selection}`)
	process.exit(1)
}

const all = ['src', 'scripts'].flatMap(discover).sort()
const integration = new Set(INTEGRATION)
const absent = INTEGRATION.filter((file) => !all.includes(file))
if (absent.length > 0) {
	console.error(`Integration test files are missing:\n${absent.join('\n')}`)
	process.exit(1)
}

const files =
	selection === 'unit'
		? all.filter((file) => !integration.has(file))
		: selection === 'integration'
			? [...INTEGRATION].sort()
			: all

if (files.length === 0) {
	console.error(`No test files discovered for selection: ${selection}`)
	process.exit(1)
}

const repoRoot = resolve(import.meta.dirname, '../../..')
const rootedFiles = files.map((file) => `apps/web/${file}`)
// Match node:test's generous limit; transcript-export invokes headless Chrome with a 20s render timeout.
const args =
	selection === 'unit'
		? [
				'test',
				'--timeout=60000',
				'--coverage',
				'--coverage-reporter=text',
				'--coverage-reporter=lcov',
				'--coverage-dir=apps/web/coverage',
				...rootedFiles,
			]
		: ['test', '--timeout=60000', ...rootedFiles]

const result = spawnSync('bun', args, { cwd: repoRoot, stdio: 'inherit' })
process.exit(result.status ?? 1)
