import AVFoundation
import AudioToolbox
import CoreAudio
import CoreMedia
import Foundation
import ScreenCaptureKit

enum TrackTag: UInt8 {
    case mic = 0x01
    case remote = 0x02
}

enum PlaybackCommand: UInt8 {
    case playPcm = 0x10
    case setVolume = 0x11
    case flush = 0x12
}

// Plays translated audio inside this process so ScreenCaptureKit (excludesCurrentProcessAudio = true)
// never re-captures translated speech into the remote system audio track.
// Engine is instantiated lazily so normal recording never registers an extra CoreAudio output client.
final class EchoFreeAudioPlayer: @unchecked Sendable {
    private let lock = NSLock()
    private var engine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var connectedSampleRate: Double = 0
    private var engineStarted = false
    private var currentVolume: Float = 1.0
    private var outputListenerInstalled = false

    func startReadingStdin() {
        registerDefaultOutputDeviceListener()
        let thread = Thread { [weak self] in
            self?.readLoop()
        }
        thread.name = "roso.echo-free.playback"
        thread.start()
    }

    private func readExact(_ count: Int) -> Data? {
        var result = Data(capacity: count)
        let fd = STDIN_FILENO
        var buf = [UInt8](repeating: 0, count: min(count, 16384))
        while result.count < count {
            let need = min(buf.count, count - result.count)
            let n = read(fd, &buf, need)
            if n <= 0 {
                return nil
            }
            result.append(contentsOf: buf[0..<n])
        }
        return result
    }

    private func readLoop() {
        while let cmdData = readExact(1) {
            let cmd = cmdData[0]
            if cmd == PlaybackCommand.playPcm.rawValue {
                guard let hdr = readExact(8) else { break }
                let sampleRate = hdr.withUnsafeBytes { $0.load(fromByteOffset: 0, as: UInt32.self).littleEndian }
                let byteLen = hdr.withUnsafeBytes { $0.load(fromByteOffset: 4, as: UInt32.self).littleEndian }
                if byteLen == 0 || byteLen > 4 * 1024 * 1024 || byteLen % 2 != 0 {
                    continue
                }
                guard let payload = readExact(Int(byteLen)) else { break }
                schedulePcm16(payload: payload, sampleRate: Double(max(8000, min(96000, sampleRate))))
            } else if cmd == PlaybackCommand.setVolume.rawValue {
                guard let volData = readExact(4) else { break }
                let bits = volData.withUnsafeBytes { $0.load(fromByteOffset: 0, as: UInt32.self).littleEndian }
                let vol = Float(bitPattern: bits)
                setVolume(max(0.0, min(1.5, vol.isFinite ? vol : 1.0)))
            } else if cmd == PlaybackCommand.flush.rawValue {
                flush()
            }
        }
    }

    private func ensureEngineLocked(sampleRate: Double) -> (AVAudioFormat, AVAudioPlayerNode)? {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: false
        ) else {
            return nil
        }

        if !engineStarted || connectedSampleRate != sampleRate || engine == nil || playerNode == nil {
            playerNode?.stop()
            engine?.stop()
            let nextEngine = AVAudioEngine()
            let nextNode = AVAudioPlayerNode()
            nextEngine.attach(nextNode)
            nextEngine.connect(nextNode, to: nextEngine.mainMixerNode, format: format)
            nextNode.volume = currentVolume
            nextEngine.prepare()
            do {
                try nextEngine.start()
                engine = nextEngine
                playerNode = nextNode
                connectedSampleRate = sampleRate
                engineStarted = true
            } catch {
                engine = nil
                playerNode = nil
                engineStarted = false
                return nil
            }
        }
        guard let activeNode = playerNode else { return nil }
        if !activeNode.isPlaying {
            activeNode.play()
        }
        return (format, activeNode)
    }

    private func schedulePcm16(payload: Data, sampleRate: Double) {
        lock.lock()
        defer { lock.unlock() }
        guard let (format, node) = ensureEngineLocked(sampleRate: sampleRate) else { return }
        let frameCount = AVAudioFrameCount(payload.count / MemoryLayout<Int16>.size)
        guard frameCount > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else {
            return
        }
        buffer.frameLength = frameCount
        guard let dst = buffer.floatChannelData?[0] else { return }
        payload.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            for i in 0..<Int(frameCount) {
                dst[i] = Float(Int16(littleEndian: samples[i])) / 32768.0
            }
        }
        node.scheduleBuffer(buffer, completionHandler: nil)
    }

    private func setVolume(_ volume: Float) {
        lock.lock()
        defer { lock.unlock() }
        currentVolume = volume
        playerNode?.volume = volume
    }

    private func flush() {
        lock.lock()
        defer { lock.unlock() }
        guard engineStarted else { return }
        playerNode?.stop()
        playerNode?.reset()
    }

    private func restartOnOutputDeviceChange() {
        lock.lock()
        defer { lock.unlock() }
        guard engineStarted else { return }
        playerNode?.stop()
        engine?.stop()
        engine = nil
        playerNode = nil
        engineStarted = false
        connectedSampleRate = 0
    }

    private func registerDefaultOutputDeviceListener() {
        guard !outputListenerInstalled else { return }
        outputListenerInstalled = true
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            DispatchQueue.main
        ) { [weak self] _, _ in
            self?.restartOnOutputDeviceChange()
        }
    }
}

// Offloads stdout pipe writes to a bounded background serial queue so real-time audio callbacks
// never stall on pipe I/O or lock contention.
final class FramedStdoutWriter: @unchecked Sendable {
    private let lock = NSLock()
    private let handle = FileHandle.standardOutput
    private let writeQueue = DispatchQueue(label: "roso.stdout.writer", qos: .utility)
    private var pending: [Data] = []
    private var draining = false
    private let maxPending = 64

    func write(track: TrackTag, pcm16: UnsafeBufferPointer<Int16>) {
        guard !pcm16.isEmpty else { return }
        let byteCount = UInt32(pcm16.count * MemoryLayout<Int16>.size)
        var packet = Data(capacity: 5 + Int(byteCount))
        packet.append(track.rawValue)
        var leLen = byteCount.littleEndian
        withUnsafeBytes(of: &leLen) { packet.append(contentsOf: $0) }
        pcm16.withMemoryRebound(to: UInt8.self) { packet.append($0) }

        lock.lock()
        if pending.count >= maxPending {
            pending.removeFirst()
        }
        pending.append(packet)
        let shouldStartDrain = !draining
        if shouldStartDrain {
            draining = true
        }
        lock.unlock()

        if shouldStartDrain {
            writeQueue.async { [weak self] in
                self?.drain()
            }
        }
    }

    private func drain() {
        while true {
            lock.lock()
            if pending.isEmpty {
                draining = false
                lock.unlock()
                return
            }
            let batch = pending
            pending.removeAll(keepingCapacity: true)
            lock.unlock()

            for packet in batch {
                try? handle.write(contentsOf: packet)
            }
        }
    }
}

// Captures system playback via ScreenCaptureKit at native 48kHz (avoiding CoreAudio HAL SRC glitches
// on Bluetooth devices) and downsamples to 16kHz mono Int16 in user space.
final class SystemAudioOutput: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let writer: FramedStdoutWriter
    private let targetRate: Double = 16000.0
    private var fractionalPhase: Double = 0.0
    private var prevSample: Float = 0.0
    private var lastSourceRate: Double = 0.0

    init(writer: FramedStdoutWriter) {
        self.writer = writer
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        FileHandle.standardError.write(
            Data("ScreenCaptureKit stream stopped: \(error.localizedDescription)\n".utf8)
        )
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of outputType: SCStreamOutputType
    ) {
        guard outputType == .audio, sampleBuffer.isValid else { return }
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) else {
            return
        }
        let asbd = asbdPtr.pointee
        let srcRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : 48000.0
        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let bitsPerChannel = Int(asbd.mBitsPerChannel)

        var blockBuffer: CMBlockBuffer?
        let listSize = MemoryLayout<AudioBufferList>.size + max(0, channels - 1) * MemoryLayout<AudioBuffer>.size
        let rawList = UnsafeMutableRawPointer.allocate(
            byteCount: listSize,
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { rawList.deallocate() }
        let audioBufferListPtr = rawList.bindMemory(to: AudioBufferList.self, capacity: 1)

        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: audioBufferListPtr,
            bufferListSize: listSize,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )
        guard status == noErr else { return }

        let buffers = UnsafeMutableAudioBufferListPointer(audioBufferListPtr)
        guard !buffers.isEmpty else { return }

        var mono = [Float]()
        if isFloat && bitsPerChannel == 32 {
            if isNonInterleaved {
                guard let firstData = buffers[0].mData else { return }
                let frameCount = Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size
                guard frameCount > 0 else { return }
                mono = [Float](repeating: 0, count: frameCount)
                let bufCount = buffers.count
                let invCount = 1.0 / Float(max(1, bufCount))
                if bufCount == 1 {
                    let src = firstData.assumingMemoryBound(to: Float.self)
                    for i in 0..<frameCount {
                        mono[i] = src[i]
                    }
                } else {
                    for ch in 0..<bufCount {
                        guard let chData = buffers[ch].mData else { continue }
                        let src = chData.assumingMemoryBound(to: Float.self)
                        let chFrames = min(frameCount, Int(buffers[ch].mDataByteSize) / MemoryLayout<Float>.size)
                        for i in 0..<chFrames {
                            mono[i] += src[i] * invCount
                        }
                    }
                }
            } else {
                guard let data = buffers[0].mData else { return }
                let totalFloats = Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size
                let frameCount = totalFloats / channels
                guard frameCount > 0 else { return }
                let src = data.assumingMemoryBound(to: Float.self)
                mono = [Float](repeating: 0, count: frameCount)
                if channels == 1 {
                    for i in 0..<frameCount {
                        mono[i] = src[i]
                    }
                } else {
                    let invCh = 1.0 / Float(channels)
                    for i in 0..<frameCount {
                        var sum: Float = 0
                        let base = i * channels
                        for c in 0..<channels {
                            sum += src[base + c]
                        }
                        mono[i] = sum * invCh
                    }
                }
            }
        } else if !isFloat && bitsPerChannel == 16 {
            guard let data = buffers[0].mData else { return }
            let totalSamples = Int(buffers[0].mDataByteSize) / MemoryLayout<Int16>.size
            let frameCount = totalSamples / channels
            guard frameCount > 0 else { return }
            let src = data.assumingMemoryBound(to: Int16.self)
            mono = [Float](repeating: 0, count: frameCount)
            let invScale = 1.0 / (32768.0 * Float(channels))
            for i in 0..<frameCount {
                var sum: Float = 0
                let base = i * channels
                for c in 0..<channels {
                    sum += Float(src[base + c])
                }
                mono[i] = sum * invScale
            }
        } else {
            return
        }

        let pcm16 = downsampleTo16k(mono: mono, srcRate: srcRate)
        if !pcm16.isEmpty {
            pcm16.withUnsafeBufferPointer { writer.write(track: .remote, pcm16: $0) }
        }
    }

    private func downsampleTo16k(mono: [Float], srcRate: Double) -> [Int16] {
        guard !mono.isEmpty else { return [] }
        if abs(srcRate - lastSourceRate) > 1.0 {
            fractionalPhase = 0.0
            prevSample = mono[0]
            lastSourceRate = srcRate
        }

        if abs(srcRate - targetRate) < 1.0 {
            return mono.map { floatToPCM16($0) }
        }

        let step = srcRate / targetRate
        let intStep = Int(step.rounded())
        if step > 1.0 && abs(step - Double(intStep)) < 1e-6 && fractionalPhase == 0.0 && mono.count % intStep == 0 {
            let outCount = mono.count / intStep
            var out = [Int16]()
            out.reserveCapacity(outCount)
            let inv = 1.0 / Float(intStep)
            for i in 0..<outCount {
                var acc: Float = 0
                let base = i * intStep
                for k in 0..<intStep {
                    acc += mono[base + k]
                }
                out.append(floatToPCM16(acc * inv))
            }
            prevSample = mono[mono.count - 1]
            return out
        }

        var out = [Int16]()
        out.reserveCapacity(Int(Double(mono.count) / step) + 2)
        var pos = fractionalPhase
        let count = mono.count
        while pos < Double(count) {
            let idx = Int(floor(pos))
            let frac = Float(pos - Double(idx))
            let s0: Float = idx < 0 ? prevSample : mono[idx]
            let s1: Float = (idx + 1) < count ? mono[idx + 1] : mono[count - 1]
            out.append(floatToPCM16(s0 + (s1 - s0) * frac))
            pos += step
        }
        fractionalPhase = pos - Double(count)
        prevSample = mono[count - 1]
        return out
    }

    private func floatToPCM16(_ v: Float) -> Int16 {
        let clamped = max(-1.0, min(1.0, v))
        return Int16((clamped * 32767.0).rounded())
    }
}

// Input-only microphone capture backed by AudioQueueNewInputWithDispatchQueue.
// Unlike AVAudioEngine, AudioQueue never constructs a full-duplex CADefaultDeviceAggregate
// that opens a competing output stream on Bluetooth headphones.
final class InputOnlyMicCapture: @unchecked Sendable {
    private let writer: FramedStdoutWriter
    private let controlQueue = DispatchQueue(label: "roso.mic.control")
    private let callbackQueue = DispatchQueue(label: "roso.mic.callback", qos: .userInitiated)
    private var queueRef: AudioQueueRef?
    private var restartWorkItem: DispatchWorkItem?
    private var listenerInstalled = false
    private let bufferCount = 4
    private let bufferByteSize: UInt32 = 1280 // 640 samples = 40ms @ 16kHz Int16 mono

    init(writer: FramedStdoutWriter) {
        self.writer = writer
    }

    func start() {
        controlQueue.async { [weak self] in
            self?.startQueueLocked()
            self?.registerDefaultInputDeviceListener()
        }
    }

    private func startQueueLocked() {
        stopQueueLocked()

        var format = AudioStreamBasicDescription(
            mSampleRate: 16000.0,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: 2,
            mFramesPerPacket: 1,
            mBytesPerFrame: 2,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )

        var newQueue: AudioQueueRef?
        let createStatus = AudioQueueNewInputWithDispatchQueue(
            &newQueue,
            &format,
            0,
            callbackQueue
        ) { [weak self] aq, buf, _, _, _ in
            guard let self else { return }
            let byteSize = Int(buf.pointee.mAudioDataByteSize)
            if byteSize >= 2 {
                let sampleCount = byteSize / MemoryLayout<Int16>.size
                let samples = buf.pointee.mAudioData.assumingMemoryBound(to: Int16.self)
                let ptr = UnsafeBufferPointer(start: samples, count: sampleCount)
                self.writer.write(track: .mic, pcm16: ptr)
            }
            _ = AudioQueueEnqueueBuffer(aq, buf, 0, nil)
        }

        guard createStatus == noErr, let aq = newQueue else {
            FileHandle.standardError.write(
                Data("AudioQueue mic init warning: OSStatus \(createStatus)\n".utf8)
            )
            return
        }

        for _ in 0..<bufferCount {
            var bufRef: AudioQueueBufferRef?
            let allocStatus = AudioQueueAllocateBuffer(aq, bufferByteSize, &bufRef)
            if allocStatus == noErr, let buf = bufRef {
                _ = AudioQueueEnqueueBuffer(aq, buf, 0, nil)
            }
        }

        let startStatus = AudioQueueStart(aq, nil)
        if startStatus != noErr {
            AudioQueueDispose(aq, true)
            FileHandle.standardError.write(
                Data("AudioQueue mic start warning: OSStatus \(startStatus)\n".utf8)
            )
            return
        }

        queueRef = aq
    }

    private func stopQueueLocked() {
        if let aq = queueRef {
            queueRef = nil
            AudioQueueStop(aq, true)
            AudioQueueDispose(aq, true)
        }
    }

    private func scheduleDebouncedRestart() {
        controlQueue.async { [weak self] in
            guard let self else { return }
            self.restartWorkItem?.cancel()
            let item = DispatchWorkItem { [weak self] in
                self?.startQueueLocked()
            }
            self.restartWorkItem = item
            self.controlQueue.asyncAfter(deadline: .now() + .milliseconds(350), execute: item)
        }
    }

    private func registerDefaultInputDeviceListener() {
        guard !listenerInstalled else { return }
        listenerInstalled = true
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            controlQueue
        ) { [weak self] _, _ in
            self?.scheduleDebouncedRestart()
        }
    }
}

@main
struct RosoAudioCaptureMain {
    static func main() async {
        let args = CommandLine.arguments
        var mode = "dual"
        if let idx = args.firstIndex(of: "--mode"), idx + 1 < args.count {
            let candidate = args[idx + 1]
            if candidate == "mic" || candidate == "remote" || candidate == "dual" {
                mode = candidate
            }
        }

        let activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: "Rosō real-time meeting audio capture"
        )
        defer { ProcessInfo.processInfo.endActivity(activity) }

        let writer = FramedStdoutWriter()
        var micHolder: InputOnlyMicCapture?
        if mode != "remote" {
            let mic = InputOnlyMicCapture(writer: writer)
            mic.start()
            micHolder = mic
        }

        let player = EchoFreeAudioPlayer()
        player.startReadingStdin()

        var streamHolder: SCStream?
        var outputHolder: SystemAudioOutput?

        if mode != "mic" {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(
                    false,
                    onScreenWindowsOnly: false
                )
                if let display = content.displays.first {
                    let filter = SCContentFilter(
                        display: display,
                        excludingApplications: [],
                        exceptingWindows: []
                    )
                    let config = SCStreamConfiguration()
                    // Minimize video capture overhead: audio-only capture still requires a display filter.
                    config.width = 2
                    config.height = 2
                    config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
                    config.queueDepth = 1
                    config.showsCursor = false

                    config.capturesAudio = true
                    config.sampleRate = 48000
                    config.channelCount = 1
                    config.excludesCurrentProcessAudio = true

                    let output = SystemAudioOutput(writer: writer)
                    let stream = SCStream(filter: filter, configuration: config, delegate: output)
                    try stream.addStreamOutput(
                        output,
                        type: .audio,
                        sampleHandlerQueue: DispatchQueue(label: "roso.system.audio", qos: .userInitiated)
                    )
                    try stream.addStreamOutput(
                        output,
                        type: .screen,
                        sampleHandlerQueue: DispatchQueue(label: "roso.system.screen.discard", qos: .background)
                    )
                    try await stream.startCapture()
                    streamHolder = stream
                    outputHolder = output
                }
            } catch {
                FileHandle.standardError.write(
                    Data("ScreenCaptureKit warning: \(error.localizedDescription)\n".utf8)
                )
            }
        }

        withExtendedLifetime((activity, micHolder, player, streamHolder, outputHolder)) {
            RunLoop.main.run()
        }
    }
}
