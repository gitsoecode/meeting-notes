// swift-tools-version:5.10
//
// parakeet-fluid — Gistlist's local ASR helper.
//
// Wraps the FluidAudio Swift SDK behind a small CLI so the TypeScript
// engine in packages/engine can call into Parakeet (batch + streaming)
// and FluidAudio's diarization pipeline via subprocess, the same way
// it calls ffmpeg / mic-capture / audiotee today.
//
// Apple Silicon only: FluidAudio targets the ANE and ships CoreML
// model bundles. The `preflight` subcommand reports a structured
// reason when invoked on unsupported hardware so the wizard can
// surface a clean message instead of a runtime crash.
//
// Built by packages/app/scripts/build-parakeet-fluid.mjs into
// packages/app/resources/bin/parakeet-fluid, then bundled into
// Electron.app/Contents/MacOS/parakeet-fluid by electron-builder's
// extraResources/extraFiles hooks.

import PackageDescription

let package = Package(
  name: "parakeet-fluid",
  platforms: [
    // FluidAudio requires macOS 14 (Sonoma). The Electron app's
    // minimum is enforced separately via LSMinimumSystemVersion;
    // this platform line is for the SwiftPM resolver.
    .macOS(.v14)
  ],
  products: [
    .executable(name: "parakeet-fluid", targets: ["parakeet-fluid"])
  ],
  dependencies: [
    // Pin to a known-good release. Bump deliberately, not opportunistically.
    // 0.14.5 was current as of 2026-05-09.
    .package(
      url: "https://github.com/FluidInference/FluidAudio.git",
      from: "0.14.5"
    )
  ],
  targets: [
    .executableTarget(
      name: "parakeet-fluid",
      dependencies: [
        .product(name: "FluidAudio", package: "FluidAudio")
      ],
      path: "Sources/parakeet-fluid"
    )
  ]
)
