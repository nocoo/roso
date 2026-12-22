import { closeSync, existsSync, openSync, readSync, statSync, writeSync } from 'node:fs'

const WAV_HEADER_BYTES = 44
const STREAMING_SIZE_PLACEHOLDER = 0xffffffff

function writeWavHeaderInto(
	header: Buffer,
	dataBytes: number,
	sampleRate: number,
	channels: number,
): Buffer {
	const byteRate = sampleRate * channels * 2
	const blockAlign = channels * 2
	const clampedData =
		dataBytes >= STREAMING_SIZE_PLACEHOLDER ? STREAMING_SIZE_PLACEHOLDER : Math.max(0, dataBytes)
	const riffSize =
		clampedData >= STREAMING_SIZE_PLACEHOLDER - 36 ? STREAMING_SIZE_PLACEHOLDER : 36 + clampedData
	header.write('RIFF', 0, 'ascii')
	header.writeUInt32LE(riffSize, 4)
	header.write('WAVE', 8, 'ascii')
	header.write('fmt ', 12, 'ascii')
	header.writeUInt32LE(16, 16)
	header.writeUInt16LE(1, 20)
	header.writeUInt16LE(channels, 22)
	header.writeUInt32LE(sampleRate, 24)
	header.writeUInt32LE(byteRate, 28)
	header.writeUInt16LE(blockAlign, 32)
	header.writeUInt16LE(16, 34)
	header.write('data', 36, 'ascii')
	header.writeUInt32LE(clampedData, 40)
	return header
}

export function readWavDurationMs(filePath: string, sampleRate = 16000, channels = 1): number {
	if (!existsSync(filePath)) return 0
	const size = statSync(filePath).size
	if (size <= WAV_HEADER_BYTES) return 0
	const blockAlign = channels * 2
	const rawDataBytes = size - WAV_HEADER_BYTES
	const alignedBytes = rawDataBytes - (rawDataBytes % blockAlign)
	const bytesPerSecond = sampleRate * blockAlign
	return Math.round((alignedBytes / bytesPerSecond) * 1000)
}

export function computePcmRmsLevel(pcm: Int16Array): number {
	if (pcm.length === 0) return 0
	let sumSq = 0
	for (let i = 0; i < pcm.length; i++) {
		const norm = (pcm[i] ?? 0) / 32768
		sumSq += norm * norm
	}
	const rms = Math.sqrt(sumSq / pcm.length)
	return Math.min(1, Number((rms * 3.2).toFixed(3)))
}

export class IncrementalWavWriter {
	private fd: number | null
	private dataBytes = 0
	private readonly sampleRate: number
	private readonly channels: number
	private readonly headerBuf = Buffer.alloc(WAV_HEADER_BYTES)

	constructor(filePath: string, sampleRate = 16000, channels = 1, options?: { append?: boolean }) {
		this.sampleRate = sampleRate
		this.channels = channels
		if (options?.append && existsSync(filePath)) {
			const size = statSync(filePath).size
			if (size >= WAV_HEADER_BYTES) {
				const fd = openSync(filePath, 'r+')
				const existingHdr = Buffer.allocUnsafe(WAV_HEADER_BYTES)
				const readBytes = readSync(fd, existingHdr, 0, WAV_HEADER_BYTES, 0)
				const validPrefix =
					readBytes === WAV_HEADER_BYTES &&
					existingHdr.toString('ascii', 0, 4) === 'RIFF' &&
					existingHdr.toString('ascii', 8, 12) === 'WAVE' &&
					existingHdr.toString('ascii', 12, 16) === 'fmt ' &&
					existingHdr.readUInt16LE(20) === 1 &&
					existingHdr.readUInt16LE(22) === this.channels &&
					existingHdr.readUInt32LE(24) === this.sampleRate &&
					existingHdr.toString('ascii', 36, 40) === 'data'
				if (validPrefix) {
					const blockAlign = this.channels * 2
					const rawDataBytes = size - WAV_HEADER_BYTES
					const declaredDataBytes = existingHdr.readUInt32LE(40)
					const usableDataBytes =
						declaredDataBytes < 0x7fffff00 && declaredDataBytes <= rawDataBytes
							? declaredDataBytes
							: rawDataBytes
					this.dataBytes = usableDataBytes - (usableDataBytes % blockAlign)
					this.fd = fd
					this.writeStreamingHeader()
					return
				}
				closeSync(fd)
				throw new Error(
					`Cannot append to WAV with invalid or mismatched header: ${filePath} (expected ${this.sampleRate}Hz ${this.channels}ch PCM16)`,
				)
			}
		}
		this.fd = openSync(filePath, 'w')
		this.writeStreamingHeader()
	}

	private writeStreamingHeader(): void {
		if (this.fd === null) return
		writeWavHeaderInto(this.headerBuf, STREAMING_SIZE_PLACEHOLDER, this.sampleRate, this.channels)
		writeSync(this.fd, this.headerBuf, 0, WAV_HEADER_BYTES, 0)
	}

	flushHeader(): void {
		if (this.fd === null) return
		writeWavHeaderInto(this.headerBuf, this.dataBytes, this.sampleRate, this.channels)
		writeSync(this.fd, this.headerBuf, 0, WAV_HEADER_BYTES, 0)
	}

	appendPcm16(pcm: Int16Array): void {
		if (this.fd === null || pcm.length === 0) return
		const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
		writeSync(this.fd, buf, 0, buf.length, WAV_HEADER_BYTES + this.dataBytes)
		this.dataBytes += buf.length
	}

	get samplesWritten(): number {
		return Math.floor(this.dataBytes / (this.channels * 2))
	}

	get durationMs(): number {
		const bytesPerSecond = this.sampleRate * this.channels * 2
		return Math.round((this.dataBytes / bytesPerSecond) * 1000)
	}

	close(): void {
		if (this.fd === null) return
		this.flushHeader()
		closeSync(this.fd)
		this.fd = null
	}
}
