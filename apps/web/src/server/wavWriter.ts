import { closeSync, existsSync, openSync, statSync, writeSync } from 'node:fs'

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
				const blockAlign = this.channels * 2
				const rawDataBytes = size - WAV_HEADER_BYTES
				this.dataBytes = rawDataBytes - (rawDataBytes % blockAlign)
				this.fd = openSync(filePath, 'r+')
				this.writeStreamingHeader()
				return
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
