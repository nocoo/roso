import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import type WebSocket from 'ws'
import {
	analyzePcm16,
	decodeBase64ToInt16,
	encodeBrowserAudioPacket,
	encodeHelperPlaybackFlush,
	encodeHelperPlaybackPcm,
	encodeHelperPlaybackVolume,
	encodeInt16ToBase64,
	GeminiLiveTranslateSession,
	HELPER_CMD_FLUSH,
	HELPER_CMD_PLAY_PCM,
	HELPER_CMD_SET_VOLUME,
	LIVE_TRANSLATE_UPLINK_CHUNK_SAMPLES,
	MockLiveTranslateSession,
	mixPcm16Frames,
	probeGeminiLiveTranslate,
} from './liveTranslate.ts'

class FakeLiveWs extends EventEmitter {
	readyState = 1
	sent: Array<Record<string, unknown>> = []
	autoSetup = true

	send(data: string) {
		const parsed = JSON.parse(data) as Record<string, unknown>
		this.sent.push(parsed)
		if (parsed.setup && this.autoSetup) {
			setImmediate(() => {
				this.emit('message', Buffer.from('{bad-json'))
				this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} })))
			})
		}
	}

	close(code = 1000, reason = '') {
		this.readyState = 3
		this.emit('close', code, Buffer.from(reason))
	}
}

describe('Gemini 4 Live Translate server engine', () => {
	it('encodes binary playback packets, mixes PCM16, and filters idle filler', () => {
		const silent = new Int16Array([0, 2, -3, 1])
		const silentInfo = analyzePcm16(silent)
		assert.equal(silentInfo.isIdlePadding, true)
		assert.equal(silentInfo.isSpeech, false)

		const voiced = new Int16Array([0, 4200, -3200, 1200])
		const voicedInfo = analyzePcm16(voiced)
		assert.equal(voicedInfo.isIdlePadding, false)
		assert.equal(voicedInfo.isSpeech, true)
		assert.equal(voicedInfo.maxInt16, 4200)

		const b64 = encodeInt16ToBase64(voiced)
		assert.deepEqual(Array.from(decodeBase64ToInt16(b64)), Array.from(voiced))

		const mixed = mixPcm16Frames(
			new Int16Array([30000, -30000, 100]),
			new Int16Array([10000, -10000]),
		)
		assert.deepEqual(Array.from(mixed), [32767, -32768, 100])

		const playPkt = encodeHelperPlaybackPcm(voiced, 24000)
		assert.equal(playPkt[0], HELPER_CMD_PLAY_PCM)
		assert.equal(playPkt.readUInt32LE(1), 24000)
		assert.equal(playPkt.readUInt32LE(5), voiced.byteLength)
		assert.equal(playPkt.readInt16LE(11), 4200)

		const volPkt = encodeHelperPlaybackVolume(1.25)
		assert.equal(volPkt[0], HELPER_CMD_SET_VOLUME)
		assert.equal(volPkt.readFloatLE(1), 1.25)

		const flushPkt = encodeHelperPlaybackFlush()
		assert.equal(flushPkt[0], HELPER_CMD_FLUSH)

		const browserPkt = encodeBrowserAudioPacket(voiced, 24000)
		assert.equal(browserPkt.readUInt32LE(0), 24000)
		assert.equal(browserPkt.readInt16LE(6), 4200)
	})

	it('streams setup, batches uplink PCM16, buffers pre-ready chunks, and emits downlink audio & captions', async () => {
		const ws = new FakeLiveWs()
		let readyCount = 0
		const inputs: string[] = []
		const outputs: string[] = []
		const audios: Array<{ len: number; rate: number }> = []
		let turnCompleteCount = 0
		const errors: string[] = []
		let closeInfo: { code: number; reason: string; intentional: boolean } | null = null

		const session = new GeminiLiveTranslateSession({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'test-gemini-key',
			profile: 'gemini-4-live-translate-native',
			targetLanguage: 'zh-CN',
			voiceName: 'Charon',
			glossary: ['Rosō'],
			createWebSocket: () => ws as unknown as WebSocket,
			callbacks: {
				onReady: () => {
					readyCount += 1
				},
				onInputTranscript: (text) => inputs.push(text),
				onOutputTranscript: (text) => outputs.push(text),
				onAudio: (pcm, rate) => audios.push({ len: pcm.length, rate }),
				onTurnComplete: () => {
					turnCompleteCount += 1
				},
				onError: (err) => errors.push(err.message),
				onClose: (info) => {
					closeInfo = info
				},
			},
		})

		// Queue PCM before setupComplete (exercise pending buffer cap + endAudioStream before ready)
		session.endAudioStream()
		const fullChunk = new Int16Array(LIVE_TRANSLATE_UPLINK_CHUNK_SAMPLES)
		fullChunk.fill(1000)
		for (let i = 0; i < 17; i++) {
			session.sendPcm16(fullChunk)
		}

		ws.emit('open')
		await new Promise((r) => setTimeout(r, 20))

		assert.equal(readyCount, 1)
		assert.equal(session.ready, true)
		// 1 setup + 15 capped pending frames
		assert.equal(ws.sent.length, 16)

		// Send full chunk while ready, then half chunk + endAudioStream
		session.sendPcm16(fullChunk)
		assert.equal(ws.sent.length, 17)
		const half = new Int16Array(800)
		half.fill(500)
		session.sendPcm16(half)
		assert.equal(ws.sent.length, 17)
		session.endAudioStream()
		assert.equal(ws.sent.length, 19)

		// Ignore messages without serverContent
		ws.emit('message', JSON.stringify({ toolCall: {} }))

		// Simulate server downlink audio + transcriptions + error + turnComplete
		const downPcm = new Int16Array([300, -400, 1200, -1500])
		ws.emit(
			'message',
			Buffer.from(
				JSON.stringify({
					serverContent: {
						inputTranscription: { text: 'Hello team', finished: true },
						outputTranscription: { text: '大家好', finished: true },
						modelTurn: {
							parts: [
								{
									inlineData: {
										mimeType: 'audio/pcm;rate=24000',
										data: encodeInt16ToBase64(downPcm),
									},
								},
							],
						},
						turnComplete: true,
					},
				}),
			),
		)
		ws.emit('message', Buffer.from(JSON.stringify({ error: { message: 'rate limited' } })))
		ws.emit('error', new Error('socket glitch'))

		assert.deepEqual(inputs, ['Hello team'])
		assert.deepEqual(outputs, ['大家好'])
		assert.deepEqual(audios, [{ len: 4, rate: 24000 }])
		assert.equal(turnCompleteCount, 1)
		assert.deepEqual(errors, ['rate limited', 'socket glitch'])

		session.close()
		session.close()
		session.sendPcm16(fullChunk)
		assert.equal(session.ready, false)
		assert.equal(closeInfo, null)
	})

	it('emits unintentional close when upstream drops', async () => {
		const ws = new FakeLiveWs()
		let closed: { code: number; reason: string; intentional: boolean } | null = null
		new GeminiLiveTranslateSession({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'k',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'en',
			createWebSocket: () => ws as unknown as WebSocket,
			callbacks: {
				onClose: (info) => {
					closed = info
				},
			},
		})
		ws.emit('close', 1011, Buffer.from('upstream dropped'))
		assert.deepEqual(closed, { code: 1011, reason: 'upstream dropped', intentional: false })
	})

	it('runs MockLiveTranslateSession and emits translated captions & audio', async () => {
		let ready = false
		let outText = ''
		let audioLen = 0
		let turned = 0
		const mock = new MockLiveTranslateSession({
			targetLanguage: 'ja',
			callbacks: {
				onReady: () => {
					ready = true
				},
				onOutputTranscript: (text) => {
					outText = text
				},
				onAudio: (pcm) => {
					audioLen = pcm.length
				},
				onTurnComplete: () => {
					turned += 1
				},
			},
		})
		await new Promise((r) => setTimeout(r, 30))
		assert.equal(ready, true)
		assert.equal(mock.ready, true)
		mock.sendPcm16(new Int16Array(320))
		mock.sendPcm16(new Int16Array(320))
		assert.match(outText, /アーキテクチャ/)
		assert.equal(audioLen, 2400)
		assert.equal(turned, 1)
		mock.endAudioStream()
		assert.equal(turned, 2)
		mock.close()
		mock.close()
		mock.sendPcm16(new Int16Array(320))
		mock.endAudioStream()
		assert.equal(mock.ready, false)
	})

	it('probes Gemini 4 Live Translate handshake success, error, missing key, and invalid URL', async () => {
		const missing = await probeGeminiLiveTranslate({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: '',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'zh-CN',
		})
		assert.equal(missing.ok, false)

		const badUrl = await probeGeminiLiveTranslate({
			baseUrl: 'ftp://invalid.example.com',
			apiKey: 'k',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'zh-CN',
		})
		assert.equal(badUrl.ok, false)

		const okWs = new FakeLiveWs()
		const okPromise = probeGeminiLiveTranslate({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'k',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'zh-CN',
			createWebSocket: () => {
				setImmediate(() => okWs.emit('open'))
				return okWs as unknown as WebSocket
			},
		})
		const okRes = await okPromise
		assert.equal(okRes.ok, true)
		assert.match(okRes.message, /Gemini 4 Live Translate/)

		const errWs = new FakeLiveWs()
		errWs.autoSetup = false
		const errRes = await probeGeminiLiveTranslate({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'k',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'en',
			createWebSocket: () => {
				setImmediate(() => {
					errWs.emit('open')
					errWs.emit(
						'message',
						Buffer.from(JSON.stringify({ error: { message: 'API key invalid' } })),
					)
				})
				return errWs as unknown as WebSocket
			},
		})
		assert.equal(errRes.ok, false)
		assert.match(errRes.message, /API key invalid/)

		const closeWs = new FakeLiveWs()
		closeWs.autoSetup = false
		const closeRes = await probeGeminiLiveTranslate({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'k',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'en',
			createWebSocket: () => {
				setImmediate(() => closeWs.emit('close', 1008, Buffer.from('unauthorized')))
				return closeWs as unknown as WebSocket
			},
		})
		assert.equal(closeRes.ok, false)
		assert.match(closeRes.message, /1008/)

		const errEvtWs = new FakeLiveWs()
		errEvtWs.autoSetup = false
		const errEvtRes = await probeGeminiLiveTranslate({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'k',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'en',
			createWebSocket: () => {
				setImmediate(() => {
					errEvtWs.emit('message', Buffer.from('{bad'))
					errEvtWs.emit('error', new Error('ECONNREFUSED'))
				})
				return errEvtWs as unknown as WebSocket
			},
		})
		assert.equal(errEvtRes.ok, false)
		assert.match(errEvtRes.message, /ECONNREFUSED/)

		const timeoutWs = new FakeLiveWs()
		timeoutWs.autoSetup = false
		const timeoutRes = await probeGeminiLiveTranslate({
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'k',
			profile: 'gemini-4-live-translate',
			targetLanguage: 'en',
			timeoutMs: 25,
			createWebSocket: () => timeoutWs as unknown as WebSocket,
		})
		assert.equal(timeoutRes.ok, false)
		assert.match(timeoutRes.message, /超时/)
	})
})
