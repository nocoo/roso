import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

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

const UNIT_COVERAGE_ARGS = [
	'--experimental-test-coverage',
	'--test-coverage-include-all',
	'--test-coverage-include=src/**',
	'--test-coverage-exclude=**/*.test.ts',
	'--test-coverage-exclude=**/*.d.ts',
	'--test-coverage-exclude=**/*.tsx',
	'--test-coverage-exclude=**/use*.ts',
	'--test-coverage-exclude=src/cli/**',
	'--test-coverage-exclude=src/server/index.ts',
	'--test-coverage-exclude=src/shared/types.ts',
	'--test-coverage-lines=90',
	'--test-coverage-branches=85',
	'--test-coverage-functions=90',
]

const args =
	selection === 'unit' ? [...UNIT_COVERAGE_ARGS, '--test', ...files] : ['--test', ...files]
const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
process.exit(result.status ?? 1)
