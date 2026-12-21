import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { extractWavClipBuffer } from './audioIntel.ts'
import { computePcmRmsLevel, IncrementalWavWriter, readWavDurationMs } from './wavWriter.ts'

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
			// Live mid-stream extraction works before close() via streaming 0xffffffff header placeholder
			const liveClip = extractWavClipBuffer(filePath, 0, 100)
			assert.equal(liveClip.readUInt32LE(40), 3200)
			assert.equal(liveClip.readInt16LE(44), 8000)
			writer.close()
			writer.close()

			const raw = readFileSync(filePath)
			assert.equal(raw.toString('ascii', 0, 4), 'RIFF')
			assert.equal(raw.toString('ascii', 8, 12), 'WAVE')
			assert.equal(raw.readUInt32LE(40), 3200)
			assert.equal(raw.length, 3244)

			// Re-open with append: true preserves prior PCM and increments duration & RIFF size
			const resumedWriter = new IncrementalWavWriter(filePath, 16000, 1, { append: true })
			assert.equal(resumedWriter.durationMs, 100)
			resumedWriter.appendPcm16(tone)
			assert.equal(resumedWriter.durationMs, 200)
			resumedWriter.close()

			const appendedRaw = readFileSync(filePath)
			assert.equal(appendedRaw.readUInt32LE(4), 6436)
			assert.equal(appendedRaw.readUInt32LE(40), 6400)
			assert.equal(appendedRaw.length, 6444)
			assert.equal(readWavDurationMs(filePath, 16000, 1), 200)
			assert.equal(readWavDurationMs(join(dir, 'missing.wav'), 16000, 1), 0)

			// Corrupted/short file under 44 bytes resets cleanly even when append: true
			const tinyPath = join(dir, 'tiny.wav')
			writeFileSync(tinyPath, Buffer.alloc(12))
			assert.equal(readWavDurationMs(tinyPath, 16000, 1), 0)
			const tinyWriter = new IncrementalWavWriter(tinyPath, 16000, 1, { append: true })
			assert.equal(tinyWriter.durationMs, 0)
			tinyWriter.appendPcm16(tone)
			tinyWriter.close()
			assert.equal(readFileSync(tinyPath).length, 3244)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
