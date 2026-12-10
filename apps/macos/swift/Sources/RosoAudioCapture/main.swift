import AVFoundation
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
final class EchoFreeAudioPlayer: @unchecked Sendable {
    private let lock = NSLock()
    private var engine = AVAudioEngine()
    private var playerNode = AVAudioPlayerNode()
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

    private func ensureEngineLocked(sampleRate: Double) -> AVAudioFormat? {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: false
        ) else {
            return nil
        }

        if !engineStarted || connectedSampleRate != sampleRate {
            playerNode.stop()
            engine.stop()
            engine = AVAudioEngine()
            playerNode = AVAudioPlayerNode()
            engine.attach(playerNode)
            engine.connect(playerNode, to: engine.mainMixerNode, format: format)
            playerNode.volume = currentVolume
            engine.prepare()
            do {
                try engine.start()
                connectedSampleRate = sampleRate
                engineStarted = true
            } catch {
                engineStarted = false
                return nil
            }
        }
        if !playerNode.isPlaying {
            playerNode.play()
        }
        return format
    }

    private func schedulePcm16(payload: Data, sampleRate: Double) {
        lock.lock()
        defer { lock.unlock() }
        guard let format = ensureEngineLocked(sampleRate: sampleRate) else { return }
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
        playerNode.scheduleBuffer(buffer, completionHandler: nil)
    }

    private func setVolume(_ volume: Float) {
        lock.lock()
        defer { lock.unlock() }
        currentVolume = volume
        playerNode.volume = volume
    }

    private func flush() {
        lock.lock()
        defer { lock.unlock() }
        guard engineStarted else { return }
        playerNode.stop()
        playerNode.reset()
    }

    private func restartOnOutputDeviceChange() {
        lock.lock()
        defer { lock.unlock() }
        guard engineStarted else { return }
        playerNode.stop()
        engine.stop()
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

final class FramedStdoutWriter: @unchecked Sendable {
    private let lock = NSLock()
    private let handle = FileHandle.standardOutput

    func write(track: TrackTag, pcm16: UnsafeBufferPointer<Int16>) {
        guard !pcm16.isEmpty else { return }
        let byteCount = UInt32(pcm16.count * MemoryLayout<Int16>.size)
        var packet = Data(capacity: 5 + Int(byteCount))
        packet.append(track.rawValue)
        var leLen = byteCount.littleEndian
        withUnsafeBytes(of: &leLen) { packet.append(contentsOf: $0) }
        pcm16.withMemoryRebound(to: UInt8.self) { packet.append($0) }

        lock.lock()
        defer { lock.unlock() }
        try? handle.write(contentsOf: packet)
    }
}

final class SystemAudioOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    private let writer: FramedStdoutWriter

    init(writer: FramedStdoutWriter) {
        self.writer = writer
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of outputType: SCStreamOutputType
    ) {
        guard outputType == .audio, sampleBuffer.isValid else { return }
        guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        let status = CMBlockBufferGetDataPointer(
            blockBuffer,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        )
        guard status == kCMBlockBufferNoErr, let ptr = dataPointer, totalLength >= 4 else { return }

        let floatCount = totalLength / MemoryLayout<Float32>.size
        ptr.withMemoryRebound(to: Float32.self, capacity: floatCount) { floats in
            var pcm = [Int16](repeating: 0, count: floatCount)
            for i in 0..<floatCount {
                let clamped = max(-1.0, min(1.0, floats[i]))
                pcm[i] = Int16(clamped * 32767.0)
            }
            pcm.withUnsafeBufferPointer { writer.write(track: .remote, pcm16: $0) }
        }
    }
}

final class HotSwappableMicCapture: @unchecked Sendable {
    private let writer: FramedStdoutWriter
    private var engine = AVAudioEngine()
    private let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 16000,
        channels: 1,
        interleaved: true
    )!

    init(writer: FramedStdoutWriter) {
        self.writer = writer
    }

    func start() throws {
        try installTapAndStart()
        registerDefaultInputDeviceListener()
    }

    private func installTapAndStart() throws {
        let input = engine.inputNode
        let hwFormat = input.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0 else { return }
        guard let converter = AVAudioConverter(from: hwFormat, to: targetFormat) else { return }

        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
            guard let self else { return }
            let ratio = 16000.0 / hwFormat.sampleRate
            let outCapacity = AVAudioFrameCount(max(64, Double(buffer.frameLength) * ratio + 16))
            guard let converted = AVAudioPCMBuffer(pcmFormat: self.targetFormat, frameCapacity: outCapacity) else {
                return
            }
            var error: NSError?
            var consumed = false
            converter.convert(to: converted, error: &error) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return buffer
            }
            if error == nil, let ch = converted.int16ChannelData?[0], converted.frameLength > 0 {
                let bufPtr = UnsafeBufferPointer(start: ch, count: Int(converted.frameLength))
                self.writer.write(track: .mic, pcm16: bufPtr)
            }
        }
        engine.prepare()
        try engine.start()
    }

    private func restartOnDeviceChange() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        engine = AVAudioEngine()
        try? installTapAndStart()
    }

    private func registerDefaultInputDeviceListener() {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            DispatchQueue.main
        ) { [weak self] _, _ in
            self?.restartOnDeviceChange()
        }
    }
}

@main
struct RosoAudioCaptureMain {
    static func main() async {
        let args = CommandLine.arguments
        var mode = "dual"
        if let idx = args.firstIndex(of: "--mode"), idx + 1 < args.count {
            mode = args[idx + 1]
        }

        let writer = FramedStdoutWriter()
        let mic = HotSwappableMicCapture(writer: writer)
        try? mic.start()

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
                    config.capturesAudio = true
                    config.sampleRate = 16000
                    config.channelCount = 1
                    config.excludesCurrentProcessAudio = true

                    let output = SystemAudioOutput(writer: writer)
                    let stream = SCStream(filter: filter, configuration: config, delegate: output)
                    try stream.addStreamOutput(
                        output,
                        type: .audio,
                        sampleHandlerQueue: DispatchQueue(label: "roso.system.audio")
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

        withExtendedLifetime((mic, player, streamHolder, outputHolder)) {
            RunLoop.main.run()
        }
    }
}
