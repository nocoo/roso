import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
	AudioTrack,
	AudioTrackDescriptor,
	ComputeTranscribeEngine,
	MeetingAudioInfo,
} from '../../shared/types.ts'
import { SubstrateValidationError } from '../substrate/validators.ts'
import type { WorkspaceVault } from '../vault.ts'

export const COMPUTE_TARGET_SAMPLE_RATE = 16_000
export const COMPUTE_TARGET_CHANNELS = 1
export const COMPUTE_TARGET_BITS_PER_SAMPLE = 16
export const COMPUTE_BLOCK_ALIGN = 2
export const COMPUTE_BYTE_RATE = 32_000
export const MAX_COMPUTE_WINDOW_MS = 30 * 60 * 1000
export const MAX_CHUNK_PCM_BYTES = 10_240_000
export const SILENCE_SCAN_RADIUS_MS = 15_000
const RMS_WINDOW_BYTES = 6_400 // 200ms @ 16kHz mono PCM16
const COPY_BUFFER_BYTES = 262_144 // 256 KiB streaming copy buffer

export interface ParsedWavHeader {
	fileSize: number
	mtimeMs: number
	audioFormat: number
	channels: number
	sampleRate: number
	byteRate: number
	blockAlign: number
	bitsPerSample: number
	dataOffset: number
	dataBytes: number
	durationMs: number
	audioEtag: string
}

export interface WavChunkRange {
	index: number
	startByte: number
	endByte: number
	byteLength: number
	startMs: number
	endMs: number
}

export interface WavChunkPlan {
	fromMs: number
	toMs: number
	windowStartByte: number
	windowEndByte: number
	chunks: WavChunkRange[]
}

async function readExact(
	fh: Awaited<ReturnType<typeof open>>,
	buf: Buffer,
	length: number,
	position: number,
): Promise<number> {
	let offset = 0
	while (offset < length) {
		const { bytesRead } = await fh.read(buf, offset, length - offset, position + offset)
		if (bytesRead <= 0) break
		offset += bytesRead
	}
	return offset
}

export async function parseWavFileAsync(filePath: string): Promise<ParsedWavHeader> {
	const fileStat = await stat(filePath)
	if (fileStat.size < 44) {
		throw new SubstrateValidationError(
			'INVALID_WAV_HEADER',
			`WAV file is too small (${fileStat.size} bytes)`,
		)
	}

	const fh = await open(filePath, 'r')
	try {
		const riffBuf = Buffer.allocUnsafe(12)
		const readRiff = await readExact(fh, riffBuf, 12, 0)
		if (
			readRiff < 12 ||
			riffBuf.toString('ascii', 0, 4) !== 'RIFF' ||
			riffBuf.toString('ascii', 8, 12) !== 'WAVE'
		) {
			throw new SubstrateValidationError(
				'INVALID_WAV_HEADER',
				'File does not have a valid RIFF/WAVE header',
			)
		}

		let pos = 12
		const chunkHeader = Buffer.allocUnsafe(8)
		let fmt: {
			audioFormat: number
			channels: number
			sampleRate: number
			byteRate: number
			blockAlign: number
			bitsPerSample: number
		} | null = null
		let dataOffset = -1
		let dataBytes = 0

		while (pos + 8 <= fileStat.size) {
			const hdrRead = await readExact(fh, chunkHeader, 8, pos)
			if (hdrRead < 8) break
			const id = chunkHeader.toString('ascii', 0, 4)
			const size = chunkHeader.readUInt32LE(4)
			const payloadPos = pos + 8
			const clampedSize = Math.max(0, Math.min(size, fileStat.size - payloadPos))

			if (id === 'fmt ') {
				if (clampedSize < 16) {
					throw new SubstrateValidationError(
						'INVALID_WAV_HEADER',
						`WAV fmt chunk is truncated (${clampedSize} bytes)`,
					)
				}
				const fmtBuf = Buffer.allocUnsafe(16)
				const fmtRead = await readExact(fh, fmtBuf, 16, payloadPos)
				if (fmtRead < 16) {
					throw new SubstrateValidationError('INVALID_WAV_HEADER', 'Failed to read WAV fmt chunk')
				}
				fmt = {
					audioFormat: fmtBuf.readUInt16LE(0),
					channels: fmtBuf.readUInt16LE(2),
					sampleRate: fmtBuf.readUInt32LE(4),
					byteRate: fmtBuf.readUInt32LE(8),
					blockAlign: fmtBuf.readUInt16LE(12),
					bitsPerSample: fmtBuf.readUInt16LE(14),
				}
			} else if (id === 'data') {
				dataOffset = payloadPos
				dataBytes = clampedSize
				break
			}

			// RIFF subchunks are padded to even byte boundaries
			const paddedSize = size + (size & 1)
			const nextPos = payloadPos + paddedSize
			if (nextPos <= pos) break
			pos = nextPos
		}

		if (!fmt) {
			throw new SubstrateValidationError('INVALID_WAV_HEADER', 'WAV file is missing fmt chunk')
		}
		if (dataOffset < 0) {
			throw new SubstrateValidationError('INVALID_WAV_HEADER', 'WAV file is missing data chunk')
		}
		if (
			fmt.audioFormat !== 1 ||
			fmt.channels !== COMPUTE_TARGET_CHANNELS ||
			fmt.sampleRate !== COMPUTE_TARGET_SAMPLE_RATE ||
			fmt.bitsPerSample !== COMPUTE_TARGET_BITS_PER_SAMPLE ||
			fmt.blockAlign !== COMPUTE_BLOCK_ALIGN ||
			fmt.byteRate !== COMPUTE_BYTE_RATE
		) {
			throw new SubstrateValidationError(
				'UNSUPPORTED_WAV_FORMAT',
				`Expected 16kHz mono PCM16 WAV (got format=${fmt.audioFormat}, ch=${fmt.channels}, rate=${fmt.sampleRate}, bits=${fmt.bitsPerSample})`,
			)
		}

		const alignedDataBytes = dataBytes - (dataBytes % COMPUTE_BLOCK_ALIGN)
		const durationMs = Math.floor((alignedDataBytes / COMPUTE_BYTE_RATE) * 1000)
		const audioEtag = `${fileStat.size}-${Math.floor(fileStat.mtimeMs)}-${alignedDataBytes}`

		return {
			fileSize: fileStat.size,
			mtimeMs: fileStat.mtimeMs,
			...fmt,
			dataOffset,
			dataBytes: alignedDataBytes,
			durationMs,
			audioEtag,
		}
	} finally {
		await fh.close()
	}
}

export async function inspectMeetingAudio(options: {
	vault: WorkspaceVault
	meetingId: string
	recordingActive: boolean
	configuredEngines: ComputeTranscribeEngine[]
}): Promise<MeetingAudioInfo | null> {
	const summary = options.vault.getMeetingSummary(options.meetingId)
	if (!summary) return null

	const tracks: AudioTrackDescriptor[] = []
	for (const track of ['mic', 'remote'] as const) {
		const wavPath = options.vault.audioPath(summary.dirName, track)
		const m4aPath = options.vault.compressedAudioPath(summary.dirName, track)

		if (existsSync(wavPath)) {
			try {
				const parsed = await parseWavFileAsync(wavPath)
				const hasAudio = parsed.dataBytes > 0
				const transcribable = hasAudio && !options.recordingActive
				const unavailableReason = options.recordingActive
					? 'Recording capture is currently active'
					: !hasAudio
						? 'Audio track contains 0 bytes of PCM data'
						: undefined
				tracks.push({
					track,
					available: true,
					storage: 'local_wav',
					codec: 'pcm_s16le',
					sampleRate: parsed.sampleRate,
					channels: parsed.channels,
					durationMs: parsed.durationMs,
					dataBytes: parsed.dataBytes,
					audioEtag: parsed.audioEtag,
					transcribable,
					...(unavailableReason ? { unavailableReason } : {}),
				})
			} catch (err) {
				const msg = err instanceof Error ? err.message : 'Invalid WAV header'
				tracks.push({
					track,
					available: true,
					storage: 'local_wav',
					codec: 'wav',
					durationMs: 0,
					dataBytes: 0,
					transcribable: false,
					unavailableReason: msg,
				})
			}
		} else if (existsSync(m4aPath)) {
			const m4aStat = await stat(m4aPath)
			tracks.push({
				track,
				available: true,
				storage: 'local_m4a',
				codec: 'aac-m4a',
				durationMs: summary.durationSec * 1000,
				dataBytes: m4aStat.size,
				transcribable: false,
				unavailableReason:
					'Compressed M4A audio is playable only; local 16kHz mono PCM16 WAV is required for compute transcription',
			})
		} else {
			const blob = options.vault.getSyncBlob(options.meetingId, 'audio', track)
			if (blob) {
				tracks.push({
					track,
					available: true,
					storage: 'remote_blob',
					codec: blob.codec || 'unknown',
					durationMs: summary.durationSec * 1000,
					dataBytes: blob.sizeBytes,
					transcribable: false,
					unavailableReason:
						'Audio is stored only as an unhydrated cloud blob; local PCM16 WAV is not present on disk',
				})
			} else {
				tracks.push({
					track,
					available: false,
					storage: 'missing',
					codec: '',
					durationMs: 0,
					dataBytes: 0,
					transcribable: false,
					unavailableReason: 'Track not recorded',
				})
			}
		}
	}

	return {
		meetingId: summary.id,
		recordingActive: options.recordingActive,
		configuredEngines: options.configuredEngines,
		tracks,
	}
}

function alignDownToFrame(bytes: number): number {
	return Math.max(0, bytes - (bytes % COMPUTE_BLOCK_ALIGN))
}

function msToAlignedByte(ms: number): number {
	return alignDownToFrame(Math.round((ms / 1000) * COMPUTE_BYTE_RATE))
}

function byteToMs(bytes: number): number {
	return Math.round((bytes / COMPUTE_BYTE_RATE) * 1000)
}

function computePcm16Rms(buf: Buffer, start: number, length: number): number {
	const samples = Math.floor(length / 2)
	if (samples <= 0) return Number.POSITIVE_INFINITY
	let sumSq = 0
	for (let i = 0; i < samples; i++) {
		const sample = buf.readInt16LE(start + i * 2) / 32768
		sumSq += sample * sample
	}
	return Math.sqrt(sumSq / samples)
}

export async function planWavChunks(
	filePath: string,
	header: ParsedWavHeader,
	options?: {
		fromMs?: number
		toMs?: number
		maxChunkPcmBytes?: number
		maxWindowMs?: number
		silenceScanRadiusMs?: number
	},
): Promise<WavChunkPlan> {
	if (header.dataBytes <= 0) {
		throw new SubstrateValidationError('EMPTY_AUDIO_TRACK', 'Audio track contains zero PCM frames')
	}

	const maxWindowMs = options?.maxWindowMs ?? MAX_COMPUTE_WINDOW_MS
	const maxChunkPcmBytes = alignDownToFrame(
		Math.max(RMS_WINDOW_BYTES * 2, options?.maxChunkPcmBytes ?? MAX_CHUNK_PCM_BYTES),
	)
	const silenceScanRadiusBytes = msToAlignedByte(
		options?.silenceScanRadiusMs ?? SILENCE_SCAN_RADIUS_MS,
	)

	const rawFromMs = options?.fromMs ?? 0
	const rawToMs = options?.toMs ?? header.durationMs
	if (!Number.isFinite(rawFromMs) || !Number.isFinite(rawToMs) || rawFromMs < 0) {
		throw new SubstrateValidationError(
			'INVALID_TIME_WINDOW',
			`Invalid time window (${rawFromMs}..${rawToMs})`,
		)
	}
	const clampedToMs = Math.min(rawToMs, header.durationMs)
	if (clampedToMs <= rawFromMs) {
		throw new SubstrateValidationError(
			'INVALID_TIME_WINDOW',
			`Time window [${rawFromMs}, ${clampedToMs}] must have fromMs < toMs within audio duration (${header.durationMs}ms)`,
		)
	}
	if (clampedToMs - rawFromMs > maxWindowMs) {
		throw new SubstrateValidationError(
			'WINDOW_TOO_LARGE',
			`Requested window (${Math.round((clampedToMs - rawFromMs) / 1000)}s) exceeds max ${Math.round(maxWindowMs / 1000)}s per request; slice via fromMs/toMs`,
		)
	}

	const windowStartByte = Math.min(msToAlignedByte(rawFromMs), header.dataBytes)
	const windowEndByte = Math.min(
		options?.toMs === undefined ? header.dataBytes : msToAlignedByte(clampedToMs),
		header.dataBytes,
	)
	if (windowEndByte <= windowStartByte) {
		throw new SubstrateValidationError(
			'INVALID_TIME_WINDOW',
			'Aligned byte range for requested window is empty',
		)
	}

	const chunks: WavChunkRange[] = []
	if (windowEndByte - windowStartByte <= maxChunkPcmBytes) {
		chunks.push({
			index: 0,
			startByte: windowStartByte,
			endByte: windowEndByte,
			byteLength: windowEndByte - windowStartByte,
			startMs: byteToMs(windowStartByte),
			endMs: byteToMs(windowEndByte),
		})
		return {
			fromMs: byteToMs(windowStartByte),
			toMs: byteToMs(windowEndByte),
			windowStartByte,
			windowEndByte,
			chunks,
		}
	}

	const fh = await open(filePath, 'r')
	try {
		let cursor = windowStartByte
		let idx = 0
		while (cursor < windowEndByte) {
			const remaining = windowEndByte - cursor
			if (remaining <= maxChunkPcmBytes) {
				chunks.push({
					index: idx++,
					startByte: cursor,
					endByte: windowEndByte,
					byteLength: remaining,
					startMs: byteToMs(cursor),
					endMs: byteToMs(windowEndByte),
				})
				break
			}

			const targetSplit = cursor + maxChunkPcmBytes
			const effectiveRadius = Math.min(
				silenceScanRadiusBytes,
				alignDownToFrame(Math.floor(maxChunkPcmBytes * 0.35)),
			)
			const scanStart = Math.max(
				cursor + RMS_WINDOW_BYTES,
				alignDownToFrame(targetSplit - effectiveRadius),
			)
			const scanEnd = Math.min(targetSplit, windowEndByte - RMS_WINDOW_BYTES)

			let splitByte = targetSplit
			if (scanEnd > scanStart + RMS_WINDOW_BYTES) {
				const scanLen = scanEnd - scanStart
				const buf = Buffer.allocUnsafe(scanLen)
				const bytesRead = await readExact(fh, buf, scanLen, header.dataOffset + scanStart)
				let bestRms = Number.POSITIVE_INFINITY
				let bestLocalOffset = -1
				for (let off = 0; off + RMS_WINDOW_BYTES <= bytesRead; off += RMS_WINDOW_BYTES) {
					const rms = computePcm16Rms(buf, off, RMS_WINDOW_BYTES)
					if (rms < bestRms) {
						bestRms = rms
						bestLocalOffset = off + Math.floor(RMS_WINDOW_BYTES / 2)
					}
				}
				if (bestLocalOffset >= 0) {
					const candidate = alignDownToFrame(scanStart + bestLocalOffset)
					if (candidate > cursor && candidate <= targetSplit && candidate < windowEndByte) {
						splitByte = candidate
					}
				}
			}

			chunks.push({
				index: idx++,
				startByte: cursor,
				endByte: splitByte,
				byteLength: splitByte - cursor,
				startMs: byteToMs(cursor),
				endMs: byteToMs(splitByte),
			})
			cursor = splitByte
		}
	} finally {
		await fh.close()
	}

	return {
		fromMs: byteToMs(windowStartByte),
		toMs: byteToMs(windowEndByte),
		windowStartByte,
		windowEndByte,
		chunks,
	}
}

export function buildPcm16WavHeader(pcmDataBytes: number): Buffer {
	const header = Buffer.alloc(44)
	header.write('RIFF', 0, 'ascii')
	header.writeUInt32LE(36 + pcmDataBytes, 4)
	header.write('WAVE', 8, 'ascii')
	header.write('fmt ', 12, 'ascii')
	header.writeUInt32LE(16, 16)
	header.writeUInt16LE(1, 20)
	header.writeUInt16LE(COMPUTE_TARGET_CHANNELS, 22)
	header.writeUInt32LE(COMPUTE_TARGET_SAMPLE_RATE, 24)
	header.writeUInt32LE(COMPUTE_BYTE_RATE, 28)
	header.writeUInt16LE(COMPUTE_BLOCK_ALIGN, 32)
	header.writeUInt16LE(COMPUTE_TARGET_BITS_PER_SAMPLE, 34)
	header.write('data', 36, 'ascii')
	header.writeUInt32LE(pcmDataBytes, 40)
	return header
}

export interface OpenWavSampleSliceResult {
	wavBuffer: Buffer
	pcm16: Int16Array
	loSample: number
	hiSample: number
	fileIdentity: string
	rms: number
	peak: number
}

/**
 * Safely slice [loSample, hiSample) from a live or sealed 16kHz mono PCM16 WAV file
 * strictly within the writer's published `publishedSamples` bound.
 * Uses an independent read-only FileHandle, positional readExact loop, placeholder-header
 * support (0xffffffff), and guaranteed finally-close with zero temp files.
 */
export async function readOpenWavSampleSliceAsync(options: {
	filePath: string
	publishedSamples: number
	loSample: number
	hiSample: number
}): Promise<OpenWavSampleSliceResult> {
	const lo = Math.max(0, Math.floor(options.loSample))
	const hi = Math.floor(options.hiSample)
	if (hi <= lo) {
		throw new SubstrateValidationError(
			'INVALID_AUDIO_SLICE',
			`Invalid open-WAV slice [${lo}, ${hi})`,
		)
	}
	if (hi > options.publishedSamples) {
		throw new SubstrateValidationError(
			'AUDIO_SLICE_BEYOND_PUBLISHED',
			`Requested slice end ${hi} exceeds published samples ${options.publishedSamples}`,
		)
	}

	const fh = await open(options.filePath, 'r')
	try {
		const fstat = await fh.stat()
		const requiredBytes = 44 + hi * COMPUTE_BLOCK_ALIGN
		if (fstat.size < requiredBytes) {
			throw new SubstrateValidationError(
				'AUDIO_FILE_TRUNCATED',
				`WAV file ${options.filePath} has ${fstat.size} bytes (< required ${requiredBytes} bytes)`,
			)
		}

		// Validate RIFF/WAVE PCM16 mono 16kHz layout (accepts 0xffffffff streaming placeholder size)
		const hdr = Buffer.allocUnsafe(44)
		const hdrRead = await readExact(fh, hdr, 44, 0)
		if (
			hdrRead < 44 ||
			hdr.toString('ascii', 0, 4) !== 'RIFF' ||
			hdr.toString('ascii', 8, 12) !== 'WAVE' ||
			hdr.toString('ascii', 12, 16) !== 'fmt ' ||
			hdr.readUInt16LE(20) !== 1 ||
			hdr.readUInt16LE(22) !== COMPUTE_TARGET_CHANNELS ||
			hdr.readUInt32LE(24) !== COMPUTE_TARGET_SAMPLE_RATE ||
			hdr.readUInt16LE(32) !== COMPUTE_BLOCK_ALIGN ||
			hdr.readUInt16LE(34) !== COMPUTE_TARGET_BITS_PER_SAMPLE ||
			hdr.toString('ascii', 36, 40) !== 'data'
		) {
			throw new SubstrateValidationError(
				'INVALID_WAV_HEADER',
				`Open WAV header mismatch in ${options.filePath}`,
			)
		}

		const sampleCount = hi - lo
		const byteLen = sampleCount * COMPUTE_BLOCK_ALIGN
		const pcmBuf = Buffer.allocUnsafe(byteLen)
		const readBytes = await readExact(fh, pcmBuf, byteLen, 44 + lo * COMPUTE_BLOCK_ALIGN)
		if (readBytes < byteLen) {
			throw new SubstrateValidationError(
				'AUDIO_READ_TRUNCATED',
				`Short read on open WAV (${readBytes}/${byteLen} bytes at sample ${lo})`,
			)
		}

		const pcm16 = new Int16Array(sampleCount)
		let sumSq = 0
		let peak = 0
		for (let i = 0; i < sampleCount; i++) {
			const sample = pcmBuf.readInt16LE(i * 2)
			pcm16[i] = sample
			const norm = Math.abs(sample) / 32768
			sumSq += norm * norm
			if (norm > peak) peak = norm
		}
		const rms = Math.sqrt(sumSq / Math.max(1, sampleCount))
		const wavBuffer = Buffer.concat([buildPcm16WavHeader(byteLen), pcmBuf])
		const fileIdentity = `${fstat.dev}:${fstat.ino}`
		return { wavBuffer, pcm16, loSample: lo, hiSample: hi, fileIdentity, rms, peak }
	} finally {
		await fh.close().catch(() => {})
	}
}

export async function materializeWavChunkToTemp(
	srcPath: string,
	header: ParsedWavHeader,
	chunk: WavChunkRange,
): Promise<{ tempWavPath: string; cleanup: () => Promise<void> }> {
	const tempWavPath = join(tmpdir(), `roso-compute-${randomUUID().slice(0, 12)}.wav`)
	const srcFh = await open(srcPath, 'r')
	const dstFh = await open(tempWavPath, 'w', 0o600)
	try {
		const wavHeader = buildPcm16WavHeader(chunk.byteLength)
		await dstFh.write(wavHeader, 0, wavHeader.length, 0)

		const copyBuf = Buffer.allocUnsafe(Math.min(COPY_BUFFER_BYTES, chunk.byteLength))
		let remaining = chunk.byteLength
		let srcPos = header.dataOffset + chunk.startByte
		let dstPos = 44
		while (remaining > 0) {
			const toRead = Math.min(copyBuf.length, remaining)
			const bytesRead = await readExact(srcFh, copyBuf, toRead, srcPos)
			if (bytesRead <= 0) {
				throw new SubstrateValidationError(
					'AUDIO_READ_TRUNCATED',
					`Unexpected EOF reading WAV chunk at offset ${srcPos}`,
				)
			}
			await dstFh.write(copyBuf, 0, bytesRead, dstPos)
			srcPos += bytesRead
			dstPos += bytesRead
			remaining -= bytesRead
		}
	} catch (err) {
		await dstFh.close().catch(() => {})
		await srcFh.close().catch(() => {})
		await unlink(tempWavPath).catch(() => {})
		throw err
	}
	await dstFh.close()
	await srcFh.close()

	return {
		tempWavPath,
		cleanup: async () => {
			await unlink(tempWavPath).catch(() => {})
		},
	}
}

export function resolveLocalWavPathForCompute(
	vault: WorkspaceVault,
	meetingId: string,
	track: AudioTrack,
): { wavPath: string; dirName: string } {
	const summary = vault.getMeetingSummary(meetingId)
	if (!summary) {
		throw new SubstrateValidationError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`, {
			status: 404,
		})
	}
	const wavPath = vault.audioPath(summary.dirName, track)
	if (existsSync(wavPath)) {
		return { wavPath, dirName: summary.dirName }
	}
	const m4aPath = vault.compressedAudioPath(summary.dirName, track)
	if (existsSync(m4aPath)) {
		throw new SubstrateValidationError(
			'AUDIO_NOT_TRANSCRIBABLE',
			`Track '${track}' is stored as compressed M4A only; local 16kHz mono PCM16 WAV is required`,
			{ status: 400 },
		)
	}
	const blob = vault.getSyncBlob(meetingId, 'audio', track)
	if (blob) {
		throw new SubstrateValidationError(
			'AUDIO_NOT_HYDRATED',
			`Track '${track}' exists only as a cloud blob; local PCM16 WAV is required`,
			{ status: 400 },
		)
	}
	throw new SubstrateValidationError(
		'AUDIO_NOT_FOUND',
		`Audio track '${track}' not found for meeting '${meetingId}'`,
		{ status: 404 },
	)
}
