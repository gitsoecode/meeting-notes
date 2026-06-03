// Stream subcommand.
//
// True streaming ASR (Parakeet EOU) for the in-recording transcript
// inspector. Reads raw 16 kHz mono Float32 PCM frames on stdin and
// emits NDJSON partial-transcript events on stdout. Used by the
// engine's recording pipeline to feed the live UI ribbon.
//
// Provisional vs final output: the streaming model emits partials
// (best-effort text-so-far) on every chunk; on stdin EOF it flushes
// and emits a single `final` event with the canonical concatenated
// text. The engine never uses the streaming output as the source of
// truth for the saved transcript — the post-recording `transcribe`
// subcommand does that pass on the full WAV with better accuracy
// and diarization. Streaming output is throw-away UI content.
//
// Usage:
//   parakeet-fluid stream [--chunk 160ms|320ms|1280ms]
//
// Defaults to 160 ms chunks (lowest latency, what the in-recording
// inspector wants — meeting users notice >1s lag).
//
// Output schema (NDJSON, one event per line):
//   {"event": "ready",   "schema": 1}
//   {"event": "partial", "text": "Hello, this is a..."}
//   {"event": "partial", "text": "Hello, this is a test..."}
//   {"event": "final",   "text": "Hello, this is a test of the system."}
//
// Stderr carries diagnostic lines the parent can forward to logs.

import Foundation
import FluidAudio
import AVFoundation

enum StreamCommand {
  static let schema = 1

  static func run(args: [String]) {
    if args.contains("--help") || args.contains("-h") {
      printUsage()
      exit(0)
    }

    let variant = parseChunkVariant(args: args) ?? .parakeetEou160ms
    FileHandle.standardError.write(Data(
      "stream: using \(variant.displayName)\n".utf8))

    // Run the async stream loop on a semaphore so the CLI entry can
    // wait for completion. The actual streaming runs inside the Task
    // and signals when stdin closes + final transcript is emitted.
    let sem = DispatchSemaphore(value: 0)
    var capturedError: Error?
    Task {
      do {
        try await runStreamLoop(variant: variant)
      } catch {
        capturedError = error
      }
      sem.signal()
    }
    sem.wait()

    if let err = capturedError {
      FileHandle.standardError.write(Data("stream: \(err)\n".utf8))
      exit(1)
    }
    exit(0)
  }

  // MARK: - Core loop

  private static func runStreamLoop(variant: StreamingModelVariant) async throws {
    FileHandle.standardError.write(Data(
      "stream: loading streaming ASR model (this may take a moment on first run)...\n".utf8))
    let manager = variant.createManager()
    try await manager.loadModels()

    // Partial-transcript callback fires whenever the streaming engine
    // updates its in-progress text. Forward each update as one NDJSON
    // line. The engine debounces internally — we don't add another
    // layer here.
    await manager.setPartialTranscriptCallback { text in
      emitEvent(["event": "partial", "text": text])
    }

    emitEvent(["event": "ready", "schema": schema])
    FileHandle.standardError.write(Data("stream: ready, waiting for PCM input on stdin...\n".utf8))

    // Read raw 16 kHz mono Float32 PCM frames from stdin in fixed-size
    // chunks. Each chunk gets wrapped in an AVAudioPCMBuffer and
    // appended to the streaming manager's internal buffer; the engine
    // pulls complete chunks out via processBufferedAudio().
    let pcmFormat = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: 16000,
      channels: 1,
      interleaved: false
    )!
    // 100 ms read chunks at 16 kHz mono = 1600 samples = 6400 bytes.
    // Small enough to feel responsive, large enough to keep the
    // process loop from thrashing.
    let samplesPerRead = 1600
    let bytesPerRead = samplesPerRead * MemoryLayout<Float32>.stride
    let stdin = FileHandle.standardInput

    while true {
      let data = stdin.availableData
      if data.isEmpty {
        // EOF — flush remaining buffered audio + finalize.
        break
      }

      // Wrap the bytes in an AVAudioPCMBuffer. The bytes are
      // little-endian Float32; AVAudioPCMBuffer treats `floatChannelData`
      // as native-endian Float32, which on Apple Silicon is
      // little-endian, so a direct memcpy works.
      let frameCount = UInt32(data.count / MemoryLayout<Float32>.stride)
      if frameCount == 0 { continue }
      guard let buffer = AVAudioPCMBuffer(
        pcmFormat: pcmFormat,
        frameCapacity: frameCount
      ) else {
        FileHandle.standardError.write(Data(
          "stream: failed to allocate AVAudioPCMBuffer for \(frameCount) frames\n".utf8))
        continue
      }
      buffer.frameLength = frameCount
      data.withUnsafeBytes { src in
        guard let baseAddress = src.baseAddress else { return }
        if let channelPtr = buffer.floatChannelData?[0] {
          memcpy(channelPtr, baseAddress, data.count)
        }
      }

      do {
        try await manager.appendAudio(buffer)
        try await manager.processBufferedAudio()
      } catch {
        FileHandle.standardError.write(Data(
          "stream: append/process error: \(error)\n".utf8))
        // Don't abort — keep reading. The streaming model can recover
        // from transient errors (chunk boundary edge cases, etc).
      }

      _ = bytesPerRead // suppress unused; kept for documentation
    }

    // Flush + finalize.
    do {
      let finalText = try await manager.finish()
      emitEvent(["event": "final", "text": finalText])
    } catch {
      FileHandle.standardError.write(Data(
        "stream: finalize error: \(error)\n".utf8))
      throw error
    }

    await manager.cleanup()
  }

  // MARK: - Parsing

  private static func parseChunkVariant(args: [String]) -> StreamingModelVariant? {
    guard let raw = nextArg(args: args, flag: "--chunk") else { return nil }
    switch raw {
    case "160ms": return .parakeetEou160ms
    case "320ms": return .parakeetEou320ms
    case "1280ms": return .parakeetEou1280ms
    default:
      FileHandle.standardError.write(Data(
        "stream: unknown --chunk value '\(raw)' (expected 160ms / 320ms / 1280ms)\n".utf8))
      return nil
    }
  }

  private static func nextArg(args: [String], flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag) else { return nil }
    let valueIdx = args.index(after: idx)
    guard valueIdx < args.endIndex else { return nil }
    return args[valueIdx]
  }

  // MARK: - Emit

  private static func emitEvent(_ payload: [String: Any]) {
    do {
      let data = try JSONSerialization.data(
        withJSONObject: payload,
        options: [.sortedKeys]
      )
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data("\n".utf8))
    } catch {
      FileHandle.standardError.write(Data(
        "stream: failed to serialize event: \(error)\n".utf8))
    }
  }

  private static func printUsage() {
    let usage = """
      usage: parakeet-fluid stream [--chunk 160ms|320ms|1280ms]

      Reads raw 16 kHz mono Float32 PCM frames on stdin, emits NDJSON
      partial-transcript events on stdout. Defaults to 160 ms chunks
      (lowest latency). Loads the Parakeet EOU streaming model on
      first call — downloads from HuggingFace if not already cached
      via `parakeet-fluid models --download --model streaming`.

      Output schema (one event per line):
        {"event": "ready",   "schema": 1}
        {"event": "partial", "text": "..."}     // emitted on every chunk
        {"event": "final",   "text": "..."}     // emitted once on stdin EOF

      Stderr carries diagnostic lines. Exit code 0 on clean finish,
      non-zero on fatal error.

      """
    FileHandle.standardError.write(Data(usage.utf8))
  }
}
