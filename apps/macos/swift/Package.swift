// swift-tools-version: 6.0
import Foundation
import PackageDescription

let aecLibDir = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .appendingPathComponent("../aec/target/release")
    .standardized
    .path

let package = Package(
    name: "RosoAudioCapture",
    platforms: [.macOS(.v15)],
    targets: [
        .target(
            name: "CRosoAec",
            path: "Sources/CRosoAec",
            publicHeadersPath: "include"
        ),
        .executableTarget(
            name: "roso-audio-capture",
            dependencies: ["CRosoAec"],
            path: "Sources/RosoAudioCapture",
            linkerSettings: [
                .unsafeFlags(["-L", aecLibDir, "-lroso_aec"])
            ]
        )
    ]
)
