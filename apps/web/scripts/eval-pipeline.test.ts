import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runPipelineEvaluation } from './eval-pipeline.ts'

describe('Offline AI Pipeline Self-Evaluation (Eval L1-L5)', () => {
	it('passes all 5 deterministic pipeline invariants with zero external API calls', async () => {
		const report = await runPipelineEvaluation()
		assert.equal(report.checks.length, 5)
		for (const check of report.checks) {
			assert.equal(check.passed, true, `${check.id} failed: ${JSON.stringify(check.metrics)}`)
		}
		assert.equal(report.passed, true)
	})
})
