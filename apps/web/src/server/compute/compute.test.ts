import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { OpenPlatformConflictError } from '../../shared/contextSections.ts'
import type { UsageEventInput } from '../../shared/types.ts'
import type { FastTranscribedPhrase, SttProvider } from '../providers.ts'
import { SubstrateValidationError } from '../substrate/validators.ts'
import { WorkspaceVault } from '../vault.ts'
import { ComputeSemaphore, ComputeTranscribeRunner } from './transcribeCompute.ts'
import {
	COMPUTE_BYTE_RATE,
	inspectMeetingAudio,
	materializeWavChunkToTemp,
	parseWavFileAsync,
	planWavChunks,
} from './wavSlice.ts'

function buildCustomWavBuffer(options: {
	pcmSamples: Int16Array
	extraChunksBeforeFmt?: Array<{ id: string; payload: Buffer }>
	extraChunksBeforeData?: Array<{ id: string; payload: Buffer }>
	sampleRate?: number
	channels?: number
	bitsPerSample?: number
	audioFormat?: number
}): Buffer {
	const sampleRate = options.sampleRate ?? 16_000
	const channels = options.channels ?? 1
	const bitsPerSample = options.bitsPerSample ?? 16
	const audioFormat = options.audioFormat ?? 1
	const blockAlign = (channels * bitsPerSample) / 8
	const byteRate = sampleRate * blockAlign

	const encodeSubchunk = (id: string, payload: Buffer): Buffer => {
		const pad = payload.length & 1
		const out = Buffer.alloc(8 + payload.length + pad)
		out.write(id, 0, 'ascii')
		out.writeUInt32LE(payload.length, 4)
		payload.copy(out, 8)
		return out
	}

	const fmtPayload = Buffer.alloc(16)
	fmtPayload.writeUInt16LE(audioFormat, 0)
	fmtPayload.writeUInt16LE(channels, 2)
	fmtPayload.writeUInt32LE(sampleRate, 4)
	fmtPayload.writeUInt32LE(byteRate, 8)
	fmtPayload.writeUInt16LE(blockAlign, 12)
	fmtPayload.writeUInt16LE(bitsPerSample, 14)

	const pcmBuf = Buffer.from(
		options.pcmSamples.buffer,
		options.pcmSamples.byteOffset,
		options.pcmSamples.byteLength,
	)

	const bodyChunks: Buffer[] = [
		...(options.extraChunksBeforeFmt ?? []).map((c) => encodeSubchunk(c.id, c.payload)),
		encodeSubchunk('fmt ', fmtPayload),
		...(options.extraChunksBeforeData ?? []).map((c) => encodeSubchunk(c.id, c.payload)),
		encodeSubchunk('data', pcmBuf),
	]
	const body = Buffer.concat(bodyChunks)
	const riff = Buffer.alloc(12)
	riff.write('RIFF', 0, 'ascii')
	riff.writeUInt32LE(4 + body.length, 4)
	riff.write('WAVE', 8, 'ascii')
	return Buffer.concat([riff, body])
}

function makeSineWithSilenceValley(durationSec: number, silenceAtSec?: number): Int16Array {
	const totalSamples = durationSec * 16_000
	const pcm = new Int16Array(totalSamples)
	for (let i = 0; i < totalSamples; i++) {
		const sec = i / 16_000
		if (silenceAtSec !== undefined && sec >= silenceAtSec - 0.6 && sec <= silenceAtSec + 0.6) {
			pcm[i] = 0
		} else {
			pcm[i] = Math.round(Math.sin(i * 0.08) * 12_000)
		}
	}
	return pcm
}

describe('stateless audio compute (wavSlice + transcribeCompute)', () => {
	it('parses RIFF/WAVE with odd-padded JUNK/LIST chunks and rejects malformed or non-16kHz WAVs', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-wav-parse-'))
		try {
			const pcm = makeSineWithSilenceValley(4)
			const paddedWav = buildCustomWavBuffer({
				pcmSamples: pcm,
				extraChunksBeforeFmt: [{ id: 'JUNK', payload: Buffer.from('odd') }], // 3 bytes -> padded to 4!
				extraChunksBeforeData: [{ id: 'LIST', payload: Buffer.from('INFOmetadata!') }], // 13 bytes -> padded to 14!
			})
			const wavPath = join(root, 'padded.wav')
			writeFileSync(wavPath, paddedWav)

			const parsed = await parseWavFileAsync(wavPath)
			assert.equal(parsed.sampleRate, 16_000)
			assert.equal(parsed.channels, 1)
			assert.equal(parsed.bitsPerSample, 16)
			assert.equal(parsed.dataBytes, 4 * COMPUTE_BYTE_RATE)
			assert.equal(parsed.durationMs, 4_000)
			assert.ok(parsed.dataOffset > 44)
			assert.ok(parsed.audioEtag.includes(`-${parsed.dataBytes}`))

			// Reject 48kHz stereo WAV
			const badRatePath = join(root, '48k.wav')
			writeFileSync(
				badRatePath,
				buildCustomWavBuffer({ pcmSamples: new Int16Array(1600), sampleRate: 48_000, channels: 2 }),
			)
			await assert.rejects(
				() => parseWavFileAsync(badRatePath),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'UNSUPPORTED_WAV_FORMAT',
			)

			// Reject garbage non-RIFF file
			const garbagePath = join(root, 'notwav.wav')
			writeFileSync(garbagePath, Buffer.alloc(64, 0x41))
			await assert.rejects(
				() => parseWavFileAsync(garbagePath),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'INVALID_WAV_HEADER',
			)

			// Reject too-small file
			const tinyPath = join(root, 'tiny.wav')
			writeFileSync(tinyPath, Buffer.alloc(10))
			await assert.rejects(
				() => parseWavFileAsync(tinyPath),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'INVALID_WAV_HEADER',
			)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('plans silence-aware gapless chunks, enforces 30-min window limit, and cleans up temp WAV files', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-wav-chunk-'))
		try {
			// 12 seconds of PCM with a silence valley around 5.0s; cap chunk size to 6s (~192 KB)
			const pcm = makeSineWithSilenceValley(12, 5.0)
			const wavPath = join(root, 'long.wav')
			writeFileSync(wavPath, buildCustomWavBuffer({ pcmSamples: pcm }))
			const header = await parseWavFileAsync(wavPath)

			const plan = await planWavChunks(wavPath, header, {
				fromMs: 1_000,
				toMs: 11_000,
				maxChunkPcmBytes: 6 * COMPUTE_BYTE_RATE,
				silenceScanRadiusMs: 2_000,
			})
			assert.equal(plan.fromMs, 1_000)
			assert.equal(plan.toMs, 11_000)
			assert.equal(plan.chunks.length, 2)
			// Gapless half-open coverage
			assert.equal(plan.chunks[0]?.startByte, plan.windowStartByte)
			assert.equal(plan.chunks[0]?.endByte, plan.chunks[1]?.startByte)
			assert.equal(plan.chunks[1]?.endByte, plan.windowEndByte)
			// Split landed near the 5.0s silence valley instead of blindly at 7.0s
			assert.ok((plan.chunks[0]?.endMs ?? 0) >= 4_200 && (plan.chunks[0]?.endMs ?? 0) <= 5_800)

			// Materialize first chunk and verify valid standalone 44-byte RIFF header + cleanup
			const materialized = await materializeWavChunkToTemp(
				wavPath,
				header,
				plan.chunks[0] as (typeof plan.chunks)[number],
			)
			assert.equal(existsSync(materialized.tempWavPath), true)
			const chunkHeader = await parseWavFileAsync(materialized.tempWavPath)
			assert.equal(chunkHeader.dataBytes, plan.chunks[0]?.byteLength)
			await materialized.cleanup()
			assert.equal(existsSync(materialized.tempWavPath), false)

			// Enforce maxWindowMs limit
			await assert.rejects(
				() =>
					planWavChunks(wavPath, header, {
						fromMs: 0,
						toMs: 12_000,
						maxWindowMs: 5_000,
					}),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'WINDOW_TOO_LARGE',
			)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('inspects audio tracks cleanly (local_wav, local_m4a, remote_blob, missing) without hydrating blobs', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-audio-inspect-'))
		const vault = new WorkspaceVault(root)
		try {
			const mtgWav = vault.createMeeting({ title: 'WAV + M4A' })
			writeFileSync(
				vault.audioPath(mtgWav.dirName, 'mic'),
				buildCustomWavBuffer({ pcmSamples: makeSineWithSilenceValley(2) }),
			)
			writeFileSync(vault.compressedAudioPath(mtgWav.dirName, 'remote'), Buffer.from('fake-m4a'))

			const infoIdle = await inspectMeetingAudio({
				vault,
				meetingId: mtgWav.id,
				recordingActive: false,
				configuredEngines: ['kiwy', 'mai'],
			})
			assert.ok(infoIdle)
			assert.deepEqual(infoIdle.configuredEngines, ['kiwy', 'mai'])
			const micTrack = infoIdle.tracks.find((t) => t.track === 'mic')
			const remoteTrack = infoIdle.tracks.find((t) => t.track === 'remote')
			assert.equal(micTrack?.storage, 'local_wav')
			assert.equal(micTrack?.transcribable, true)
			assert.equal(micTrack?.durationMs, 2_000)
			assert.equal(remoteTrack?.storage, 'local_m4a')
			assert.equal(remoteTrack?.transcribable, false)

			// Recording active marks local_wav non-transcribable
			const infoLive = await inspectMeetingAudio({
				vault,
				meetingId: mtgWav.id,
				recordingActive: true,
				configuredEngines: ['kiwy'],
			})
			assert.equal(infoLive?.tracks.find((t) => t.track === 'mic')?.transcribable, false)

			// Remote blob without local file reports remote_blob, transcribable: false
			const mtgBlob = vault.createMeeting({ title: 'Remote Blob Only' })
			vault.upsertSyncBlob({
				meetingId: mtgBlob.id,
				kind: 'audio',
				slot: 'remote',
				sha256: 'a'.repeat(64),
				mimeType: 'audio/mp4',
				sizeBytes: 12345,
				codec: 'aac-m4a',
				uploaded: true,
				localRelPath: '',
			})
			const infoBlob = await inspectMeetingAudio({
				vault,
				meetingId: mtgBlob.id,
				recordingActive: false,
				configuredEngines: [],
			})
			assert.equal(infoBlob?.tracks.find((t) => t.track === 'remote')?.storage, 'remote_blob')
			assert.equal(infoBlob?.tracks.find((t) => t.track === 'remote')?.transcribable, false)
			assert.equal(infoBlob?.tracks.find((t) => t.track === 'mic')?.storage, 'missing')
		} finally {
			vault.close()
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('runs stateless multi-chunk compute with exact single-pass timestamps, zero DB mutations, abort, Kiwy 503, and semaphore 429', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-compute-run-'))
		const vault = new WorkspaceVault(root)
		const usageRecords: UsageEventInput[] = []
		try {
			const mtg = vault.createMeeting({ title: 'Stateless Compute Target', status: 'completed' })
			writeFileSync(
				vault.audioPath(mtg.dirName, 'remote'),
				buildCustomWavBuffer({ pcmSamples: makeSineWithSilenceValley(10, 5.0) }),
			)
			const revBefore = vault.getMeetingRevisions(mtg.id)
			const syncGenBefore = vault.getSyncMutationGen('meeting', mtg.id)
			const observedHotwordLens: number[] = []
			const seenTempPaths: string[] = []

			const stubProvider = (
				id: string,
				handler: (opts: {
					wavPath: string
					hotwords?: string[]
					signal?: AbortSignal
				}) => Promise<FastTranscribedPhrase[]>,
			): SttProvider => ({
				id,
				modelName: id,
				capabilities: {
					supportsStreaming: false,
					supportsDiarization: true,
					supportsHotwords: true,
					supportedLanguages: ['zh', 'en'],
				},
				async createStreamSession() {
					throw new Error('not used')
				},
				async transcribeFile(opts) {
					seenTempPaths.push(opts.wavPath)
					observedHotwordLens.push(opts.hotwords?.length ?? 0)
					return handler(opts)
				},
			})

			const runner = new ComputeTranscribeRunner({
				resolveProvider: (engine) => {
					if (engine === 'kiwy') {
						return stubProvider('kiwy-batch', async (opts) => {
							if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
							return [
								{ speaker: 0, locale: 'zh', offsetMs: 300, durationMs: 900, text: 'Chunk phrase' },
							]
						})
					}
					if (engine === 'mai') {
						return stubProvider('mai-batch', async () => {
							throw new Error('Kiwy memory_budget_exceeded: HTTP 503 busy')
						})
					}
					return null
				},
				recordUsage: (u) => usageRecords.push(u),
				semaphore: new ComputeSemaphore({ maxConcurrent: 1, maxQueued: 1 }),
			})

			// 1. Multi-chunk run starting at non-zero fromMs = 2000ms -> maps startMs accurately once
			const res = await runner.run({
				vault,
				meetingId: mtg.id,
				recordingActive: false,
				track: 'remote',
				engine: 'kiwy',
				fromMs: 2_000,
				toMs: 10_000,
				maxChunkPcmBytes: 5 * COMPUTE_BYTE_RATE,
				hotwords: Array.from({ length: 120 }, (_, i) => `Term${i}`),
			})
			assert.equal(res.engine, 'kiwy')
			assert.equal(res.fromMs, 2_000)
			assert.equal(res.toMs, 10_000)
			assert.equal(res.chunkCount, 2)
			assert.equal(res.phrases.length, 2)
			assert.equal(res.phrases[0]?.startMs, 2_300) // windowOrigin(2000) + offset(300)
			assert.ok((res.phrases[1]?.startMs ?? 0) > (res.phrases[0]?.endMs ?? 0))
			// Hotword cap respected for kiwy (64)
			assert.equal(observedHotwordLens[0], 64)
			// Every temp file cleaned up
			for (const tmp of seenTempPaths) {
				assert.equal(existsSync(tmp), false)
			}
			// ZERO mutations to meeting revisions or sync mutation gen!
			assert.deepEqual(vault.getMeetingRevisions(mtg.id), revBefore)
			assert.equal(vault.getSyncMutationGen('meeting', mtg.id), syncGenBefore)
			assert.equal(usageRecords.length, 1)
			assert.equal(usageRecords[0]?.status, 'ok')

			// 2. Rejects when recordingActive = true (409)
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: mtg.id,
						recordingActive: true,
						track: 'remote',
						engine: 'kiwy',
					}),
				OpenPlatformConflictError,
			)

			// 3. Rejects unconfigured engine (400)
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: mtg.id,
						recordingActive: false,
						track: 'remote',
						engine: 'gemini',
					}),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'ENGINE_NOT_CONFIGURED',
			)

			// 4. Upstream 503 error returns typed failedWindow error (never partial 200)
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: mtg.id,
						recordingActive: false,
						track: 'remote',
						engine: 'mai',
					}),
				(err: unknown) =>
					err instanceof SubstrateValidationError &&
					err.status === 503 &&
					Boolean((err.details as { failedWindow?: { fromMs: number } })?.failedWindow),
			)

			// 5. AbortSignal cancels cleanly with 499
			const ac = new AbortController()
			ac.abort()
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: mtg.id,
						recordingActive: false,
						track: 'remote',
						engine: 'kiwy',
						signal: ac.signal,
					}),
				(err: unknown) => err instanceof SubstrateValidationError && err.status === 499,
			)

			// 6. Semaphore enforces maxConcurrent=1, maxQueued=1 -> 3rd caller gets 429; queued abort releases slot cleanly
			const sem = new ComputeSemaphore({ maxConcurrent: 1, maxQueued: 1 })
			const rel1 = await sem.acquire()
			const queuedAc = new AbortController()
			const pQueuedAbort = sem.acquire(queuedAc.signal)
			assert.equal(sem.stats.active, 1)
			assert.equal(sem.stats.queued, 1)
			await assert.rejects(
				() => sem.acquire(),
				(err: unknown) =>
					err instanceof SubstrateValidationError &&
					err.status === 429 &&
					err.code === 'COMPUTE_BUSY',
			)
			queuedAc.abort()
			await assert.rejects(
				() => pQueuedAbort,
				(err: unknown) => err instanceof SubstrateValidationError && err.status === 499,
			)
			assert.equal(sem.stats.queued, 0)
			const p2 = sem.acquire()
			rel1()
			const rel2 = await p2
			rel2()
			assert.deepEqual(sem.stats, { active: 0, queued: 0 })

			// 7. >25 MiB (14-minute) WAV auto-chunks into <=10 MiB slices without loading entire file
			const bigWavPath = join(root, 'big-26mb.wav')
			const bigDataBytes = 26 * 1024 * 1024 // 26 MiB (~851s < 30 min)
			const bigHeader = Buffer.alloc(44)
			bigHeader.write('RIFF', 0, 'ascii')
			bigHeader.writeUInt32LE(36 + bigDataBytes, 4)
			bigHeader.write('WAVE', 8, 'ascii')
			bigHeader.write('fmt ', 12, 'ascii')
			bigHeader.writeUInt32LE(16, 16)
			bigHeader.writeUInt16LE(1, 20)
			bigHeader.writeUInt16LE(1, 22)
			bigHeader.writeUInt32LE(16_000, 24)
			bigHeader.writeUInt32LE(32_000, 28)
			bigHeader.writeUInt16LE(2, 32)
			bigHeader.writeUInt16LE(16, 34)
			bigHeader.write('data', 36, 'ascii')
			bigHeader.writeUInt32LE(bigDataBytes, 40)
			writeFileSync(bigWavPath, Buffer.concat([bigHeader, Buffer.alloc(bigDataBytes)]))
			const parsedBig = await parseWavFileAsync(bigWavPath)
			const bigPlan = await planWavChunks(bigWavPath, parsedBig)
			assert.equal(bigPlan.chunks.length, 3)
			for (const chunk of bigPlan.chunks) {
				assert.ok(chunk.byteLength <= 10_240_000)
			}
			assert.equal(
				bigPlan.chunks.reduce((s, c) => s + c.byteLength, 0),
				bigDataBytes,
			)

			// 8. M4A-only, remote-blob-only, missing-track, and missing-meeting rejections
			const m4aMtg = vault.createMeeting({ title: 'M4A Only' })
			mkdirSync(join(vault.meetingDir(m4aMtg.dirName), 'audio'), { recursive: true })
			writeFileSync(vault.compressedAudioPath(m4aMtg.dirName, 'mic'), Buffer.from('m4a'))
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: m4aMtg.id,
						recordingActive: false,
						track: 'mic',
						engine: 'kiwy',
					}),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'AUDIO_NOT_TRANSCRIBABLE',
			)
			vault.upsertSyncBlob({
				meetingId: m4aMtg.id,
				kind: 'audio',
				slot: 'remote',
				sha256: 'b'.repeat(64),
				mimeType: 'audio/mp4',
				sizeBytes: 999,
				codec: 'aac-m4a',
				uploaded: true,
				localRelPath: '',
			})
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: m4aMtg.id,
						recordingActive: false,
						track: 'remote',
						engine: 'kiwy',
					}),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'AUDIO_NOT_HYDRATED',
			)
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: mtg.id,
						recordingActive: false,
						track: 'mic',
						engine: 'kiwy',
					}),
				(err: unknown) => err instanceof SubstrateValidationError && err.code === 'AUDIO_NOT_FOUND',
			)
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: 'mtg-nonexistent',
						recordingActive: false,
						track: 'mic',
						engine: 'kiwy',
					}),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'MEETING_NOT_FOUND',
			)
			await assert.rejects(
				() =>
					runner.run({
						vault,
						meetingId: mtg.id,
						recordingActive: false,
						track: 'remote',
						engine: 'kiwy',
						fromMs: 8_000,
						toMs: 4_000,
					}),
				(err: unknown) =>
					err instanceof SubstrateValidationError && err.code === 'INVALID_TIME_WINDOW',
			)
		} finally {
			vault.close()
			rmSync(root, { recursive: true, force: true })
		}
	})
})
