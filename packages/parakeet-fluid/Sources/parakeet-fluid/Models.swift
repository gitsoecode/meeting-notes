// Models subcommand.
//
// Manages FluidAudio's model cache. Three responsibilities:
//
//   1. Report the cache path (so JS callers never hardcode it).
//   2. Report which required models are present vs missing.
//   3. Download missing models with structured NDJSON progress.
//
// Usage:
//   parakeet-fluid models --check [--for batch|streaming|all]
//   parakeet-fluid models --download --model <id> [--registry-url <url>]
//
// All output is JSON on stdout. `--check` emits a single JSON object;
// `--download` emits NDJSON progress (one event per line) terminated by
// a final `{"event":"complete", ...}` line. Stderr carries human-readable
// diagnostics that the parent process may forward to logs.
//
// IMPORTANT: this command loads FluidAudio (which loads CoreML and
// dependent frameworks). It's slower than `preflight` (~200–400 ms on
// first call). Callers should only invoke it when they actually need
// model state, not on every wizard render.

import Foundation
import FluidAudio

/// Identifiers for the FluidAudio models Gistlist depends on. These
/// mirror the table in the migration plan; pinning them in code (not
/// as scattered string literals) lets a future FluidAudio model
/// rename or version bump be a one-file change.
enum ModelId: String, CaseIterable {
  /// Batch ASR — Parakeet TDT v3 (English + European multilingual).
  /// Default for the `transcribe` subcommand.
  case batchAsr = "parakeet-tdt-v3"
  /// Offline diarization pipeline used by the `transcribe` subcommand.
  case offlineDiarization = "offline-diarization"
  /// Streaming ASR — Parakeet EOU (low-latency, used by `stream`).
  /// Downloaded on first-use of the live transcript inspector, not
  /// at setup.
  case streamingAsr = "parakeet-eou"

  /// Stable human-readable description for JSON output / logs.
  var description: String {
    switch self {
    case .batchAsr: return "Parakeet TDT v3 (batch ASR)"
    case .offlineDiarization: return "FluidAudio offline diarization"
    case .streamingAsr: return "Parakeet EOU (streaming ASR)"
    }
  }
}

/// Which models to inspect/operate on. `batch` = the models required
/// for post-recording transcription (TDT v3 + offline diarization);
/// `streaming` = the live-transcript model (EOU); `all` = everything.
enum ModelGroup: String {
  case batch
  case streaming
  case all

  var models: [ModelId] {
    switch self {
    case .batch: return [.batchAsr, .offlineDiarization]
    case .streaming: return [.streamingAsr]
    case .all: return ModelId.allCases
    }
  }
}

enum ModelsCommand {
  static let schema = 1

  static func run(args: [String]) {
    if args.isEmpty || args.contains("--help") || args.contains("-h") {
      printUsage()
      exit(args.isEmpty ? 2 : 0)
    }

    if args.contains("--check") {
      let group = parseGroup(args: args) ?? .batch
      runCheck(group: group)
      return
    }
    if args.contains("--download") {
      let modelArg = nextArg(args: args, flag: "--model")
      let registryURL = nextArg(args: args, flag: "--registry-url")
      runDownload(modelArg: modelArg, registryURL: registryURL)
      return
    }

    FileHandle.standardError.write(Data(
      "parakeet-fluid models: expected --check or --download\n".utf8))
    printUsage()
    exit(2)
  }

  // MARK: - check

  private static func runCheck(group: ModelGroup) {
    let cachePath = AsrModels.defaultCacheDirectory().deletingLastPathComponent()
    let models = group.models.map { id -> [String: Any] in
      let present = isPresent(id)
      var entry: [String: Any] = [
        "id": id.rawValue,
        "description": id.description,
        "present": present,
      ]
      if !present, let repoPath = huggingFaceRepoPath(for: id) {
        entry["huggingFaceRepo"] = repoPath
      }
      return entry
    }

    let allPresent = models.allSatisfy { ($0["present"] as? Bool) == true }
    let payload: [String: Any] = [
      "schema": schema,
      "cachePath": cachePath.path,
      "group": group.rawValue,
      "allPresent": allPresent,
      "models": models,
    ]

    emitJSON(payload)
    exit(allPresent ? 0 : 1)
  }

  private static func isPresent(_ id: ModelId) -> Bool {
    switch id {
    case .batchAsr:
      // TDT v3 — uses AsrModels.modelsExist on the default cache dir.
      let dir = AsrModels.defaultCacheDirectory(for: .v3)
      return AsrModels.modelsExist(at: dir, version: .v3, encoderPrecision: .int8)
    case .offlineDiarization:
      // OfflineDiarizerModels.defaultModelsDirectory() returns the
      // *parent* dir (~/Library/Application Support/FluidAudio/Models/);
      // the diarizer files actually live in a `speaker-diarization-coreml/`
      // subfolder there. Probe that subfolder.
      let dir = OfflineDiarizerModels.defaultModelsDirectory()
        .appendingPathComponent("speaker-diarization-coreml", isDirectory: true)
      return dirHasContents(dir)
    case .streamingAsr:
      // Parakeet EOU lives under <parent>/parakeet-realtime-eou-120m-coreml/.
      // The streaming subcommand (Task #19) will refine this check once we
      // know which sub-variant (160/320/1280 ms) we ship by default.
      let dir = AsrModels.defaultCacheDirectory(for: .v3)
        .deletingLastPathComponent()
        .appendingPathComponent("parakeet-realtime-eou-120m-coreml", isDirectory: true)
      return dirHasContents(dir)
    }
  }

  private static func dirHasContents(_ url: URL) -> Bool {
    var isDir: ObjCBool = false
    let exists = FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir)
    if !exists || !isDir.boolValue { return false }
    let contents = (try? FileManager.default.contentsOfDirectory(atPath: url.path)) ?? []
    return !contents.isEmpty
  }

  private static func huggingFaceRepoPath(for id: ModelId) -> String? {
    switch id {
    case .batchAsr: return "FluidInference/parakeet-tdt-0.6b-v3-coreml"
    case .offlineDiarization: return "FluidInference/speaker-diarization-coreml"
    case .streamingAsr: return "FluidInference/parakeet-realtime-eou-120m-coreml"
    }
  }

  // MARK: - download

  private static func runDownload(modelArg: String?, registryURL: String?) {
    // Resolve which models to download. `--model batch` / `--model streaming`
    // / `--model all` map to groups; a single ModelId rawValue downloads
    // exactly that one.
    let toDownload: [ModelId]
    switch modelArg {
    case nil, "all":
      toDownload = ModelId.allCases
    case "batch":
      toDownload = ModelGroup.batch.models
    case "streaming":
      toDownload = ModelGroup.streaming.models
    case let raw?:
      guard let id = ModelId(rawValue: raw) else {
        emitErrorEvent("unknown-model", "Unknown --model value '\(raw)'. Expected one of: " +
          ModelId.allCases.map { $0.rawValue }.joined(separator: ", ") +
          " or one of: batch, streaming, all.")
        exit(2)
      }
      toDownload = [id]
    }

    if let registryURL {
      ModelRegistry.baseURL = registryURL
      FileHandle.standardError.write(Data(
        "parakeet-fluid: using registry URL \(registryURL)\n".utf8))
    }

    // Run the async download dispatch on a semaphore so the synchronous
    // CLI entry point can wait for it. NDJSON is emitted from inside
    // the progress handler.
    let sem = DispatchSemaphore(value: 0)
    var finalError: Error?
    Task {
      do {
        for id in toDownload {
          try await downloadOne(id)
        }
      } catch {
        finalError = error
      }
      sem.signal()
    }
    sem.wait()

    if let err = finalError {
      emitErrorEvent("download-failed", "\(err)")
      exit(1)
    }
    emitEvent([
      "event": "complete",
      "schema": schema,
    ])
    exit(0)
  }

  private static func downloadOne(_ id: ModelId) async throws {
    emitEvent([
      "event": "start",
      "model": id.rawValue,
      "description": id.description,
    ])

    let progressHandler: DownloadUtils.ProgressHandler = { progress in
      var phase: [String: Any] = [:]
      switch progress.phase {
      case .listing:
        phase["kind"] = "listing"
      case .downloading(let completed, let total):
        phase["kind"] = "downloading"
        phase["completedFiles"] = completed
        phase["totalFiles"] = total
      case .compiling(let modelName):
        phase["kind"] = "compiling"
        phase["modelName"] = modelName
      }
      emitEvent([
        "event": "progress",
        "model": id.rawValue,
        "fraction": progress.fractionCompleted,
        "phase": phase,
      ])
    }

    switch id {
    case .batchAsr:
      _ = try await AsrModels.download(
        version: .v3,
        encoderPrecision: .int8,
        progressHandler: progressHandler
      )
    case .offlineDiarization:
      // OfflineDiarizerModels has no standalone `download` — its `.load`
      // also compiles, which we don't need from this command. Use
      // DownloadUtils.downloadRepo directly to get just the cache write.
      // The variant "offline" matches what OfflineDiarizerModels.load
      // passes when it asks DownloadUtils.loadModels to populate the
      // cache, so the files land in the same location the loader will
      // look in on first use.
      let parentDir = OfflineDiarizerModels.defaultModelsDirectory()
      try FileManager.default.createDirectory(
        at: parentDir, withIntermediateDirectories: true
      )
      try await DownloadUtils.downloadRepo(
        .diarizer,
        to: parentDir,
        variant: "offline",
        progressHandler: progressHandler
      )
    case .streamingAsr:
      // The streaming model download API differs slightly from the
      // batch one in FluidAudio. The exact entry point lands when
      // the `stream` subcommand is implemented in Task #19 — for now,
      // surface a clear "not yet wired" error rather than emitting
      // a misleading success.
      emitErrorEvent(
        "not-implemented",
        "Streaming model download is not wired yet. See Task #19 (stream subcommand)."
      )
      exit(1)
    }

    emitEvent([
      "event": "done",
      "model": id.rawValue,
    ])
  }

  // MARK: - parsing helpers

  private static func parseGroup(args: [String]) -> ModelGroup? {
    guard let raw = nextArg(args: args, flag: "--for") else { return nil }
    return ModelGroup(rawValue: raw)
  }

  private static func nextArg(args: [String], flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag) else { return nil }
    let valueIdx = args.index(after: idx)
    guard valueIdx < args.endIndex else { return nil }
    return args[valueIdx]
  }

  // MARK: - emit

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
        "parakeet-fluid models: failed to serialize JSON: \(error)\n".utf8))
      exit(3)
    }
  }

  /// Emit one NDJSON line on stdout.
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
        "parakeet-fluid models: failed to serialize event: \(error)\n".utf8))
    }
  }

  private static func emitErrorEvent(_ kind: String, _ message: String) {
    emitEvent([
      "event": "error",
      "kind": kind,
      "message": message,
    ])
  }

  private static func printUsage() {
    let usage = """
      usage:
        parakeet-fluid models --check [--for batch|streaming|all]
        parakeet-fluid models --download [--model <id>|batch|streaming|all] [--registry-url <url>]

      Subcommands:
        --check     Report which required models are present in FluidAudio's
                    managed cache, plus the cache path. Exits 0 when all
                    required models are present, 1 when any are missing.

        --download  Download missing models, emitting NDJSON progress on
                    stdout. Exits 0 when all requested models are downloaded
                    successfully, 1 on failure.

      Defaults:
        --for batch (when --check is the only flag)
        --model all (when --download is the only flag)

      Models:
        parakeet-tdt-v3      Batch ASR. Required.
        offline-diarization  Offline diarization. Required.
        parakeet-eou         Streaming ASR. Deferred until live transcript
                             is enabled (Task #19 — not yet wired).

      """
    FileHandle.standardError.write(Data(usage.utf8))
  }
}
