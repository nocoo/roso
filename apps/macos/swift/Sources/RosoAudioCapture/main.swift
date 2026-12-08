import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import ScreenCaptureKit

enum TrackTag: UInt8 {
    case mic = 0x01
    case remote = 0x02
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

        withExtendedLifetime((mic, streamHolder, outputHolder)) {
            RunLoop.main.run()
        }
    }
}
