import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { computePcmRmsLevel, IncrementalWavWriter } from './wavWriter.ts'

describe('IncrementalWavWriter and RMS level', () => {
	it('writes valid RIFF WAVE headers incrementally and computes RMS audio level', () => {
		assert.equal(computePcmRmsLevel(new Int16Array(0)), 0)
		const tone = new Int16Array(1600).fill(8000)
		assert.ok(computePcmRmsLevel(tone) > 0.5)

		const dir = mkdtempSync(join(tmpdir(), 'roso-wav-'))
		try {
			const filePath = join(dir, 'mic.wav')
			const writer = new IncrementalWavWriter(filePath, 16000, 1)
			writer.appendPcm16(new Int16Array(0))
			writer.appendPcm16(tone)
			assert.equal(writer.durationMs, 100)
			writer.close()
			writer.close()

			const raw = readFileSync(filePath)
			assert.equal(raw.toString('ascii', 0, 4), 'RIFF')
			assert.equal(raw.toString('ascii', 8, 12), 'WAVE')
			assert.equal(raw.readUInt32LE(40), 3200)
			assert.equal(raw.length, 3244)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
