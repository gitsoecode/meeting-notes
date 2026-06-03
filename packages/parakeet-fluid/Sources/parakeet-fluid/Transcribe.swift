// Transcribe subcommand.
//
// Final-quality batch transcription with offline diarization. Accepts
// any combination of --mic / --system / --import inputs (at least one
// required). Each input is transcribed in its own ASR pass; per-track
// diarization is run separately so speaker IDs are namespaced per
// source (`mic_spk_1`, `sys_spk_1`, `import_spk_1`) — that's how the
// engine wants the data, per the migration plan's data-model section.
//
// Usage:
//   parakeet-fluid transcribe \
//     [--mic <wav>] [--system <wav>] [--import <wav>] \
//     --out <json> \
//     [--no-diarize] [--variant tdt-v3]
//
// Output is a single JSON object on stdout (also written to --out for
// the caller's convenience). Stderr carries human-readable diagnostics.
// Schema is version 1; bump on any incompatible change.

import Foundation
import FluidAudio
import AVFoundation

enum TranscribeCommand {
  static let schema = 1

  static func run(args: [String]) {
    if args.contains("--help") || args.contains("-h") {
      printUsage()
      exit(0)
    }

    var inputs: [TrackInput] = []
    if let mic = nextArg(args: args, flag: "--mic") {
      inputs.append(TrackInput(source: "mic", path: mic))
    }
    if let sys = nextArg(args: args, flag: "--system") {
      inputs.append(TrackInput(source: "system", path: sys))
    }
    if let imp = nextArg(args: args, flag: "--import") {
      inputs.append(TrackInput(source: "import", path: imp))
    }
    guard !inputs.isEmpty else {
      FileHandle.standardError.write(Data(
        "transcribe: at least one of --mic / --system / --import is required\n".utf8))
      printUsage()
      exit(2)
    }

    guard let outPath = nextArg(args: args, flag: "--out") else {
      FileHandle.standardError.write(Data(
        "transcribe: --out <json> is required\n".utf8))
      printUsage()
      exit(2)
    }

    let diarize = !args.contains("--no-diarize")

    // Validate input files before kicking off model loads.
    for input in inputs {
      if !FileManager.default.fileExists(atPath: input.path) {
        FileHandle.standardError.write(Data(
          "transcribe: input file not found: \(input.path)\n".utf8))
        exit(2)
      }
    }

    // Run the async pipeline on a semaphore so the synchronous CLI
    // entry point can wait for it.
    let sem = DispatchSemaphore(value: 0)
    var capturedResult: Result<TranscribeResult, Error>!
    Task {
      do {
        let result = try await transcribeAll(inputs: inputs, diarize: diarize)
        capturedResult = .success(result)
      } catch {
        capturedResult = .failure(error)
      }
      sem.signal()
    }
    sem.wait()

    switch capturedResult! {
    case .failure(let err):
      FileHandle.standardError.write(Data(
        "transcribe: \(err)\n".utf8))
      exit(1)
    case .success(let result):
      do {
        try writeOutput(result, to: outPath)
      } catch {
        FileHandle.standardError.write(Data(
          "transcribe: failed to write output to \(outPath): \(error)\n".utf8))
        exit(1)
      }
      // Also emit on stdout so callers can pipe.
      emitJSON(result.toJSON())
      exit(0)
    }
  }

  // MARK: - pipeline

  private static func transcribeAll(
    inputs: [TrackInput], diarize: Bool
  ) async throws -> TranscribeResult {
    // Load ASR models. AsrManager keeps the compiled CoreML models hot
    // across the per-track loop. Worst-case first-call latency on a
    // cold cache is the model download + CoreML compile (multi-second);
    // warm-call latency is sub-second.
    FileHandle.standardError.write(Data(
      "transcribe: loading ASR models (Parakeet TDT v3)...\n".utf8))
    let asrModels = try await AsrModels.downloadAndLoad(version: .v3)
    let asr = AsrManager(models: asrModels)

    var diarizer: OfflineDiarizerManager?
    if diarize {
      FileHandle.standardError.write(Data(
        "transcribe: loading offline diarization models...\n".utf8))
      let d = OfflineDiarizerManager()
      try await d.prepareModels()
      diarizer = d
    }

    var allSegments: [TranscriptSegment] = []
    let pipelineStart = Date()

    for input in inputs {
      let url = URL(fileURLWithPath: input.path)

      FileHandle.standardError.write(Data(
        "transcribe: ASR on \(input.source) (\(input.path))...\n".utf8))
      var decoderState = try TdtDecoderState()
      let asrResult = try await asr.transcribe(url, decoderState: &decoderState)

      var diarSegments: [TimedSpeakerSegment] = []
      if let diarizer {
        FileHandle.standardError.write(Data(
          "transcribe: diarization on \(input.source)...\n".utf8))
        let diarResult = try await diarizer.process(url)
        diarSegments = diarResult.segments
      }

      let tracked = buildSegmentsForTrack(
        source: input.source,
        asrResult: asrResult,
        diarSegments: diarSegments
      )
      allSegments.append(contentsOf: tracked)
    }

    // Sort all segments by start_ms so consumers don't have to.
    // Per-source contiguity is preserved within equal start_ms by stable sort.
    allSegments.sort { $0.startMs < $1.startMs }

    let fullText = allSegments.map(\.text).joined(separator: " ")
    let durationMs = Int(Date().timeIntervalSince(pipelineStart) * 1000)
    return TranscribeResult(
      segments: allSegments,
      fullText: fullText,
      durationMs: durationMs
    )
  }

  /// Combine ASR token timings + diarization segments into transcript
  /// segments tagged with `source` and `speakerId`.
  ///
  /// Alignment rule: each token is assigned to the diarization segment
  /// whose time range contains the token's midpoint. Tokens that fall
  /// outside every diarization segment (e.g. silence around the edges)
  /// are attached to the nearest adjacent segment. When no diarization
  /// was run (`diarSegments` empty), the whole track produces one
  /// segment per "sentence-like chunk" (here: simple newline / period
  /// split on the ASR text), with the default speakerId for the source.
  private static func buildSegmentsForTrack(
    source: String,
    asrResult: ASRResult,
    diarSegments: [TimedSpeakerSegment]
  ) -> [TranscriptSegment] {
    let tokens = asrResult.tokenTimings ?? []

    // Path 1: no diarization. Emit one transcript segment for the whole
    // track. Time range comes from the ASR result's outer duration,
    // text from `asrResult.text`. Default speakerId for the source.
    if diarSegments.isEmpty {
      if tokens.isEmpty && asrResult.text.isEmpty {
        return []
      }
      let endMs: Int
      if let lastToken = tokens.last {
        endMs = Int(lastToken.endTime * 1000)
      } else {
        endMs = Int(asrResult.duration * 1000)
      }
      let startMs: Int
      if let firstToken = tokens.first {
        startMs = Int(firstToken.startTime * 1000)
      } else {
        startMs = 0
      }
      return [TranscriptSegment(
        startMs: startMs,
        endMs: endMs,
        text: asrResult.text.trimmingCharacters(in: .whitespacesAndNewlines),
        source: source,
        speakerId: "\(source == "system" ? "sys" : source)_default"
      )]
    }

    // Path 2: diarization present. Bin tokens into the diarization
    // segments by midpoint containment, then emit one transcript
    // segment per diarization segment. Empty bins are dropped (the
    // diarizer occasionally produces brief no-speech segments).
    let sortedDiar = diarSegments.sorted { $0.startTimeSeconds < $1.startTimeSeconds }

    // For tokens that fall outside every diarization segment, attach
    // them to the nearest segment by midpoint distance. Without this,
    // edge silences eat speech tokens.
    func bin(_ tokenMid: Double) -> Int {
      // Find first segment whose endTime >= tokenMid (linear scan; ~tens of
      // segments per meeting, so fine). If midpoint falls inside that
      // segment's range, that's the bin. Otherwise: closer of that
      // segment's start or the previous segment's end.
      var idx = -1
      for (i, seg) in sortedDiar.enumerated() {
        if Double(seg.endTimeSeconds) >= tokenMid { idx = i; break }
      }
      if idx == -1 { return sortedDiar.count - 1 } // past the end → last segment
      let seg = sortedDiar[idx]
      if Double(seg.startTimeSeconds) <= tokenMid { return idx }
      // Between idx-1 and idx; attach to nearer one.
      if idx == 0 { return 0 }
      let prev = sortedDiar[idx - 1]
      let distToPrev = tokenMid - Double(prev.endTimeSeconds)
      let distToCurr = Double(seg.startTimeSeconds) - tokenMid
      return distToCurr < distToPrev ? idx : idx - 1
    }

    // bins[i] = tokens assigned to sortedDiar[i].
    var bins: [[TokenTiming]] = Array(repeating: [], count: sortedDiar.count)
    for token in tokens {
      let mid = (token.startTime + token.endTime) / 2.0
      let i = bin(mid)
      if (0..<bins.count).contains(i) {
        bins[i].append(token)
      }
    }

    var out: [TranscriptSegment] = []
    let sourcePrefix = source == "system" ? "sys" : source
    for (i, seg) in sortedDiar.enumerated() {
      let segTokens = bins[i]
      if segTokens.isEmpty { continue }
      // Concatenate token text. Parakeet's tokens already include the
      // leading space convention for word boundaries; trimming once at
      // the end is enough.
      let text = segTokens.map(\.token).joined().trimmingCharacters(in: .whitespacesAndNewlines)
      if text.isEmpty { continue }
      // Use the ASR token range for tighter timestamps (the diarization
      // segment range can be slightly looser at boundaries). Fall back
      // to the diarization range if for any reason the token range is
      // degenerate.
      let firstTok = segTokens.first!
      let lastTok = segTokens.last!
      let startMs = Int(firstTok.startTime * 1000)
      let endMs = max(Int(lastTok.endTime * 1000), startMs + 1)
      out.append(TranscriptSegment(
        startMs: startMs,
        endMs: endMs,
        text: text,
        source: source,
        speakerId: "\(sourcePrefix)_spk_\(speakerSuffix(for: seg.speakerId))"
      ))
    }
    return out
  }

  /// FluidAudio emits speakerIds like "Speaker 1", "Speaker 2", or
  /// occasionally GUIDs. Normalize to a short numeric suffix so the
  /// engine's per-source namespacing stays compact and predictable.
  private static func speakerSuffix(for fluidId: String) -> String {
    // Common case: "Speaker 1", "Speaker 2".
    if let match = fluidId.range(of: #"\d+"#, options: .regularExpression) {
      return String(fluidId[match])
    }
    // Fallback: hash the id to a small stable integer.
    var hasher = Hasher()
    hasher.combine(fluidId)
    let h = abs(hasher.finalize()) % 1000
    return "\(h)"
  }

  // MARK: - shapes

  private struct TrackInput {
    let source: String
    let path: String
  }

  private struct TranscriptSegment {
    let startMs: Int
    let endMs: Int
    let text: String
    let source: String
    let speakerId: String

    func toJSON() -> [String: Any] {
      return [
        "start_ms": startMs,
        "end_ms": endMs,
        "text": text,
        "source": source,
        "speakerId": speakerId,
      ]
    }
  }

  private struct TranscribeResult {
    let segments: [TranscriptSegment]
    let fullText: String
    let durationMs: Int

    func toJSON() -> [String: Any] {
      return [
        "schema": TranscribeCommand.schema,
        "segments": segments.map { $0.toJSON() },
        "fullText": fullText,
        "durationMs": durationMs,
      ]
    }
  }

  // MARK: - I/O helpers

  private static func writeOutput(_ result: TranscribeResult, to path: String) throws {
    let data = try JSONSerialization.data(
      withJSONObject: result.toJSON(),
      options: [.sortedKeys, .prettyPrinted]
    )
    try data.write(to: URL(fileURLWithPath: path))
  }

  private static func emitJSON(_ payload: [String: Any]) {
    do {
      let data = try JSONSerialization.data(
        withJSONObject: payload,
        options: [.sortedKeys, .prettyPrinted]
      )
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data("\n".utf8))
    } catch {
      FileHandle.standardError.write(Data(
        "transcribe: failed to serialize JSON: \(error)\n".utf8))
      exit(3)
    }
  }

  private static func nextArg(args: [String], flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag) else { return nil }
    let valueIdx = args.index(after: idx)
    guard valueIdx < args.endIndex else { return nil }
    return args[valueIdx]
  }

  private static func printUsage() {
    let usage = """
      usage:
        parakeet-fluid transcribe \\
          [--mic <wav>] [--system <wav>] [--import <wav>] \\
          --out <json> \\
          [--no-diarize]

      At least one of --mic / --system / --import is required.

      Each input track is transcribed in its own ASR pass; per-track
      diarization is run separately so speaker IDs are namespaced per
      source ("mic_spk_1", "sys_spk_2", etc).

      Output JSON shape (schema 1):
        {
          "schema": 1,
          "segments": [
            {"start_ms": 0, "end_ms": 5000, "text": "...",
             "source": "mic", "speakerId": "mic_spk_1"},
            ...
          ],
          "fullText": "...",
          "durationMs": 12345
        }

      The output is written to --out and also emitted on stdout for
      pipe-friendly callers.

      """
    FileHandle.standardError.write(Data(usage.utf8))
  }
}
