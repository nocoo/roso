import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

const PLAYER_WORKLET_CODE = `
const MIN_TARGET_MS = 380;
const START_TARGET_MS = 480;
const MAX_TARGET_MS = 1600;
const UNDERRUN_STEP_MS = 280;
const RELAX_AFTER_S = 15;
const RELAX_STEP_MS = 40;
const LOW_WATER = 0.3;
const STRETCH_SPEED = 0.96;
const EXCESS_MS = 300;
const SILENCE_SPEED = 2;
const SILENCE_LEVEL = 0.006;
const CATCHUP_MS = 1200;
const CATCHUP_MAX = 0.1;

class RosoPcmStreamPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.streamRate = 24000;
    this.capacity = 24000 * 60;
    this.ring = new Float32Array(this.capacity);
    this.writePos = 0;
    this.readPos = 0;
    this.available = 0;

    this.targetMs = START_TARGET_MS;
    this.playing = false;
    this.s0 = 0;
    this.s1 = 0;
    this.s2 = 0;
    this.s3 = 0;
    this.frac = 0;
    this.speed = 1;
    this.gain = 0;
    this.tail = 0;
    this.env = 0;
    this.stableQuanta = 0;
    this.underruns = 0;

    this.reportTick = 0;
    this.wasPlaying = false;
    this.sumSq = 0;
    this.sumN = 0;

    this.fadeInStep = 1 / Math.round(sampleRate * 0.008);
    this.tailDecay = Math.exp(-1 / (sampleRate * 0.006));
    this.envDecay = Math.exp(-1 / (sampleRate * 0.08));

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (msg.type === 'push') {
        if (msg.rate && msg.rate !== this.streamRate) this.streamRate = msg.rate;
        this.enqueue(new Float32Array(msg.buffer));
      } else if (msg.type === 'flush') {
        this.flush();
      }
    };
  }

  flush() {
    this.writePos = 0;
    this.readPos = 0;
    this.available = 0;
    this.playing = false;
    this.s0 = this.s1 = this.s2 = this.s3 = 0;
    this.frac = 0;
    this.speed = 1;
    this.gain = 0;
    this.tail = 0;
    this.env = 0;
  }

  enqueue(samples) {
    const n = samples.length;
    if (n >= this.capacity) return;
    if (this.available + n > this.capacity) {
      const drop = this.available + n - this.capacity;
      this.readPos = (this.readPos + drop) % this.capacity;
      this.available -= drop;
    }
    const first = Math.min(n, this.capacity - this.writePos);
    this.ring.set(samples.subarray(0, first), this.writePos);
    if (first < n) this.ring.set(samples.subarray(first), 0);
    this.writePos = (this.writePos + n) % this.capacity;
    this.available += n;
  }

  pop() {
    const s = this.ring[this.readPos];
    this.readPos = this.readPos + 1 === this.capacity ? 0 : this.readPos + 1;
    this.available--;
    return s;
  }

  targetSamples() {
    return (this.targetMs / 1000) * this.streamRate;
  }

  start() {
    this.s0 = this.tail;
    this.s1 = this.pop();
    this.s2 = this.pop();
    this.s3 = this.pop();
    this.frac = 0;
    this.gain = 0;
    this.speed = 1;
    this.playing = true;
  }

  underrun() {
    this.playing = false;
    this.underruns++;
    this.stableQuanta = 0;
    this.targetMs = Math.min(MAX_TARGET_MS, this.targetMs + UNDERRUN_STEP_MS);
  }

  process(_inputs, outputs) {
    const channels = outputs[0];
    const out = channels?.[0];
    if (!out) return true;

    if (!this.playing && this.available >= Math.max(4, this.targetSamples())) this.start();

    if (this.playing) {
      const bufferedMs = (this.available / this.streamRate) * 1000;
      const excessMs = bufferedMs - this.targetMs;
      let desired = 1;
      if (bufferedMs < this.targetMs * LOW_WATER) {
        desired = STRETCH_SPEED;
      } else if (excessMs > Math.max(EXCESS_MS, this.targetMs * 0.75)) {
        if (this.env < SILENCE_LEVEL) desired = SILENCE_SPEED;
        else if (excessMs > CATCHUP_MS) desired = 1 + Math.min(CATCHUP_MAX, 0.04 + (excessMs - CATCHUP_MS) / 25000);
      }
      this.speed += (desired - this.speed) * 0.15;

      this.stableQuanta++;
      if (this.stableQuanta * out.length > RELAX_AFTER_S * sampleRate) {
        this.stableQuanta = 0;
        this.targetMs = Math.max(MIN_TARGET_MS, this.targetMs - RELAX_STEP_MS);
      }
    }

    const step = (this.streamRate / sampleRate) * this.speed;

    for (let i = 0; i < out.length; i++) {
      let y;
      if (this.playing) {
        while (this.frac >= 1) {
          if (this.available <= 0) {
            this.underrun();
            break;
          }
          this.frac -= 1;
          this.s0 = this.s1;
          this.s1 = this.s2;
          this.s2 = this.s3;
          this.s3 = this.pop();
        }
      }

      if (this.playing) {
        const t = this.frac;
        const c1 = 0.5 * (this.s2 - this.s0);
        const c2 = this.s0 - 2.5 * this.s1 + 2 * this.s2 - 0.5 * this.s3;
        const c3 = 0.5 * (this.s3 - this.s0) + 1.5 * (this.s1 - this.s2);
        const raw = ((c3 * t + c2) * t + c1) * t + this.s1;
        this.frac += step;
        if (this.gain < 1) this.gain = Math.min(1, this.gain + this.fadeInStep);
        y = raw * this.gain;
        this.tail = y;
        const a = raw < 0 ? -raw : raw;
        this.env = a > this.env ? a : this.env * this.envDecay;
      } else {
        this.tail *= this.tailDecay;
        if (this.tail < 1e-6 && this.tail > -1e-6) this.tail = 0;
        y = this.tail;
      }

      out[i] = y;
      this.sumSq += y * y;
    }
    this.sumN += out.length;

    for (let ch = 1; ch < channels.length; ch++) channels[ch].set(out);

    if (++this.reportTick >= 96) {
      this.reportTick = 0;
      const rms = Math.sqrt(this.sumSq / Math.max(1, this.sumN));
      this.sumSq = 0;
      this.sumN = 0;
      if (this.playing || this.available > 0 || this.wasPlaying) {
        this.wasPlaying = this.playing;
        this.port.postMessage({
          type: 'status',
          bufferedMs: Math.round((this.available / this.streamRate) * 1000),
          targetMs: Math.round(this.targetMs),
          speed: this.speed,
          playing: this.playing,
          rmsDb: rms > 1e-5 ? Math.max(-90, 20 * Math.log10(rms)) : -90,
          underruns: this.underruns,
        });
      }
    }
    return true;
  }
}
registerProcessor('roso-pcm-stream-player', RosoPcmStreamPlayerProcessor);
`

export interface LiveTranslateAudioMetrics {
	bufferedMs: number
	targetMs: number
	playing: boolean
	rmsDb: number
	underruns: number
}

export interface BrowserAudioOutputDevice {
	deviceId: string
	label: string
}

type AudioContextWithSinkId = AudioContext & {
	setSinkId?: (sinkId: string) => Promise<void>
}

const INITIAL_METRICS: LiveTranslateAudioMetrics = {
	bufferedMs: 0,
	targetMs: 480,
	playing: false,
	rmsDb: -90,
	underruns: 0,
}

export function useLiveTranslateAudio(options: {
	meetingId: string | null
	enabled: boolean
	activeOutputRoute: 'helper' | 'browser'
	volume: number
	muted: boolean
	flushSeq: number
	offline?: boolean
}) {
	const { meetingId, enabled, activeOutputRoute, volume, muted, flushSeq, offline } = options
	const shouldPlayInBrowser = Boolean(
		!offline && meetingId && enabled && activeOutputRoute === 'browser',
	)

	const ctxRef = useRef<AudioContextWithSinkId | null>(null)
	const gainRef = useRef<GainNode | null>(null)
	const workletRef = useRef<AudioWorkletNode | null>(null)
	const initPromiseRef = useRef<Promise<void> | null>(null)
	const wsRef = useRef<WebSocket | null>(null)
	const sinkIdRef = useRef<string>('')
	const volumeRef = useRef(volume)
	const mutedRef = useRef(muted)
	const metricsRef = useRef<LiveTranslateAudioMetrics>(INITIAL_METRICS)
	const metricsListenersRef = useRef<Set<() => void>>(new Set())

	const [audioSuspended, setAudioSuspended] = useState(false)
	const [supportsSinkId, setSupportsSinkId] = useState(false)
	const [outputDevices, setOutputDevices] = useState<BrowserAudioOutputDevice[]>([])
	const [selectedDeviceId, setSelectedDeviceId] = useState('')

	const publishMetrics = useCallback((next: LiveTranslateAudioMetrics) => {
		const prev = metricsRef.current
		if (
			prev.playing === next.playing &&
			prev.bufferedMs === next.bufferedMs &&
			prev.targetMs === next.targetMs &&
			prev.underruns === next.underruns &&
			Math.abs(prev.rmsDb - next.rmsDb) < 0.5
		) {
			return
		}
		metricsRef.current = next
		for (const listener of metricsListenersRef.current) {
			listener()
		}
	}, [])

	const subscribeMetrics = useCallback((listener: () => void) => {
		metricsListenersRef.current.add(listener)
		return () => {
			metricsListenersRef.current.delete(listener)
		}
	}, [])

	const getMetrics = useCallback(() => metricsRef.current, [])
	const graphGenRef = useRef(0)

	const teardownAudioGraph = useCallback(() => {
		graphGenRef.current += 1
		initPromiseRef.current = null
		const worklet = workletRef.current
		workletRef.current = null
		if (worklet) {
			worklet.port.onmessage = null
			try {
				worklet.disconnect()
			} catch {
				// Ignore already disconnected node
			}
		}
		const gain = gainRef.current
		gainRef.current = null
		if (gain) {
			try {
				gain.disconnect()
			} catch {
				// Ignore already disconnected node
			}
		}
		const ctx = ctxRef.current
		ctxRef.current = null
		if (ctx) {
			ctx.onstatechange = null
			void ctx.close().catch(() => {})
		}
		publishMetrics(INITIAL_METRICS)
	}, [publishMetrics])

	volumeRef.current = volume
	mutedRef.current = muted

	const applyGain = useCallback(() => {
		const ctx = ctxRef.current
		const gain = gainRef.current
		if (!ctx || !gain) return
		const target = mutedRef.current ? 0 : Math.max(0, Math.min(1.5, volumeRef.current))
		const now = ctx.currentTime
		gain.gain.cancelScheduledValues(now)
		gain.gain.setValueAtTime(gain.gain.value, now)
		gain.gain.setTargetAtTime(target, now, 0.04)
	}, [])

	const ensureAudioGraph = useCallback(async () => {
		if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return
		if (!initPromiseRef.current) {
			const myGen = ++graphGenRef.current
			let createdCtx: AudioContextWithSinkId | null = null
			const pending = (async () => {
				const ctx = new AudioContext() as AudioContextWithSinkId
				createdCtx = ctx
				ctxRef.current = ctx
				setSupportsSinkId(typeof ctx.setSinkId === 'function')
				const gain = ctx.createGain()
				gain.gain.value = mutedRef.current ? 0 : Math.max(0, Math.min(1.5, volumeRef.current))
				gainRef.current = gain

				const blob = new Blob([PLAYER_WORKLET_CODE], { type: 'application/javascript' })
				const url = URL.createObjectURL(blob)
				try {
					await ctx.audioWorklet.addModule(url)
				} finally {
					URL.revokeObjectURL(url)
				}

				if (graphGenRef.current !== myGen || ctxRef.current !== ctx) {
					try {
						gain.disconnect()
					} catch {
						// Ignore already disconnected node
					}
					void ctx.close().catch(() => {})
					return
				}

				const player = new AudioWorkletNode(ctx, 'roso-pcm-stream-player', {
					numberOfInputs: 0,
					numberOfOutputs: 1,
					outputChannelCount: [2],
				})
				player.port.onmessage = (ev) => {
					const msg = ev.data as {
						type?: string
						bufferedMs?: number
						targetMs?: number
						playing?: boolean
						rmsDb?: number
						underruns?: number
					}
					if (msg?.type === 'status') {
						publishMetrics({
							bufferedMs: msg.bufferedMs ?? 0,
							targetMs: msg.targetMs ?? 480,
							playing: Boolean(msg.playing),
							rmsDb: msg.rmsDb ?? -90,
							underruns: msg.underruns ?? 0,
						})
					}
				}
				workletRef.current = player
				player.connect(gain)
				gain.connect(ctx.destination)

				if (sinkIdRef.current && typeof ctx.setSinkId === 'function') {
					await ctx.setSinkId(sinkIdRef.current).catch(() => {})
					if (graphGenRef.current !== myGen || ctxRef.current !== ctx) {
						return
					}
				}
				ctx.onstatechange = () => {
					if (ctxRef.current === ctx) {
						setAudioSuspended(ctx.state === 'suspended')
					}
				}
				setAudioSuspended(ctx.state === 'suspended')
			})().catch(() => {
				if (graphGenRef.current === myGen && ctxRef.current === createdCtx) {
					teardownAudioGraph()
				} else if (createdCtx) {
					void createdCtx.close().catch(() => {})
				}
			})
			initPromiseRef.current = pending
		}
		await initPromiseRef.current
		const ctx = ctxRef.current
		if (ctx && ctx.state === 'suspended') {
			await ctx.resume().catch(() => {})
			setAudioSuspended(ctx.state === 'suspended')
		}
	}, [publishMetrics, teardownAudioGraph])

	const unlockAudio = useCallback(async () => {
		await ensureAudioGraph()
		const ctx = ctxRef.current
		if (ctx && ctx.state === 'suspended') {
			await ctx.resume().catch(() => {})
			setAudioSuspended(ctx.state === 'suspended')
		}
	}, [ensureAudioGraph])

	const flush = useCallback(() => {
		workletRef.current?.port.postMessage({ type: 'flush' })
		publishMetrics({
			...metricsRef.current,
			bufferedMs: 0,
			playing: false,
			rmsDb: -90,
		})
	}, [publishMetrics])

	const refreshOutputDevices = useCallback(async () => {
		if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return
		try {
			const devices = await navigator.mediaDevices.enumerateDevices()
			const outputs = devices
				.filter((d) => d.kind === 'audiooutput' && d.deviceId)
				.map((d, idx) => ({
					deviceId: d.deviceId,
					label: d.label || (d.deviceId === 'default' ? 'System Default' : `Speaker ${idx + 1}`),
				}))
			setOutputDevices(outputs)
		} catch {
			// Ignore permission-restricted device enumeration
		}
	}, [])

	const setOutputDevice = useCallback(async (deviceId: string) => {
		sinkIdRef.current = deviceId
		setSelectedDeviceId(deviceId)
		const ctx = ctxRef.current
		if (ctx && typeof ctx.setSinkId === 'function') {
			await ctx.setSinkId(deviceId === 'default' ? '' : deviceId).catch(() => {})
		}
	}, [])

	useEffect(() => {
		applyGain()
	}, [volume, muted, applyGain])

	useEffect(() => {
		if (flushSeq > 0) {
			flush()
		}
	}, [flushSeq, flush])

	useEffect(() => {
		if (!shouldPlayInBrowser || !meetingId) {
			wsRef.current?.close()
			wsRef.current = null
			teardownAudioGraph()
			setAudioSuspended(false)
			return
		}

		let disposed = false
		let retryTimer: number | undefined
		void ensureAudioGraph()
		void refreshOutputDevices()

		const connect = () => {
			if (disposed) return
			const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
			const ws = new WebSocket(
				`${proto}//${window.location.host}/api/ws/live-translate-audio?meetingId=${encodeURIComponent(meetingId)}`,
			)
			ws.binaryType = 'arraybuffer'
			wsRef.current = ws

			ws.onmessage = (ev) => {
				if (disposed || !(ev.data instanceof ArrayBuffer) || ev.data.byteLength <= 4) return
				const view = new DataView(ev.data)
				const sampleRate = view.getUint32(0, true) || 24000
				const sampleCount = Math.floor((ev.data.byteLength - 4) / 2)
				if (sampleCount <= 0) return
				const floats = new Float32Array(sampleCount)
				for (let i = 0; i < sampleCount; i++) {
					floats[i] = view.getInt16(4 + i * 2, true) / 32768
				}
				const worklet = workletRef.current
				if (worklet) {
					worklet.port.postMessage({ type: 'push', buffer: floats.buffer, rate: sampleRate }, [
						floats.buffer,
					])
				}
				const ctx = ctxRef.current
				if (ctx && ctx.state === 'suspended') {
					setAudioSuspended(true)
				}
			}

			ws.onclose = () => {
				if (wsRef.current === ws) wsRef.current = null
				if (!disposed) {
					retryTimer = window.setTimeout(connect, 1500)
				}
			}
		}

		const onVisible = () => {
			if (disposed || document.visibilityState !== 'visible') return
			const ctx = ctxRef.current
			if (ctx && ctx.state === 'suspended') {
				void ctx.resume().then(
					() => setAudioSuspended(ctx.state === 'suspended'),
					() => {},
				)
			}
			const current = wsRef.current
			if (
				!current ||
				(current.readyState !== WebSocket.OPEN && current.readyState !== WebSocket.CONNECTING)
			) {
				if (retryTimer) {
					window.clearTimeout(retryTimer)
					retryTimer = undefined
				}
				connect()
			}
		}

		connect()
		document.addEventListener('visibilitychange', onVisible)
		return () => {
			disposed = true
			document.removeEventListener('visibilitychange', onVisible)
			if (retryTimer) window.clearTimeout(retryTimer)
			wsRef.current?.close()
			wsRef.current = null
			teardownAudioGraph()
		}
	}, [shouldPlayInBrowser, meetingId, ensureAudioGraph, refreshOutputDevices, teardownAudioGraph])

	useEffect(() => {
		return () => {
			wsRef.current?.close()
			wsRef.current = null
			teardownAudioGraph()
		}
	}, [teardownAudioGraph])

	return useMemo(
		() => ({
			audioSuspended,
			supportsSinkId,
			outputDevices,
			selectedDeviceId,
			get metrics() {
				return metricsRef.current
			},
			getMetrics,
			subscribeMetrics,
			unlockAudio,
			flush,
			refreshOutputDevices,
			setOutputDevice,
		}),
		[
			audioSuspended,
			supportsSinkId,
			outputDevices,
			selectedDeviceId,
			getMetrics,
			subscribeMetrics,
			unlockAudio,
			flush,
			refreshOutputDevices,
			setOutputDevice,
		],
	)
}
