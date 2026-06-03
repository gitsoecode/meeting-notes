// parakeet-fluid — CLI entry point.
//
// Subcommands (each implemented in its own file as the surface grows):
//   preflight     — report whether FluidAudio can run on this machine
//   models        — check/download FluidAudio model weights
//   transcribe    — batch ASR + offline diarization on one or more tracks
//   stream        — low-latency streaming ASR (Parakeet EOU) on raw PCM
//
// All output is structured (JSON on stdout for one-shot results,
// NDJSON for streaming/progress events). Stderr carries only human-
// readable diagnostics that the parent process may forward to logs.

import Foundation

// MARK: - Argument parsing
//
// The CLI deliberately avoids ArgumentParser (or any other third-party
// arg-parsing dep) — adding a dep just to parse 4 subcommands and a
// handful of flags would pull in a transitive surface we'd then have
// to audit, sign, and notarize. The hand-rolled dispatch below is
// 20 lines and easy to extend.

let argv = CommandLine.arguments
let progName = (argv.first as NSString?)?.lastPathComponent ?? "parakeet-fluid"

guard argv.count >= 2 else {
  printUsage()
  exit(2)
}

let subcommand = argv[1]
let subargs = Array(argv.dropFirst(2))

switch subcommand {
case "preflight":
  PreflightCommand.run(args: subargs)
case "models":
  ModelsCommand.run(args: subargs)
case "transcribe":
  TranscribeCommand.run(args: subargs)
case "stream":
  StreamCommand.run(args: subargs)
case "-h", "--help", "help":
  printUsage()
  exit(0)
case "--version":
  print("parakeet-fluid 0.1.0")
  exit(0)
default:
  FileHandle.standardError.write(
    Data("\(progName): unknown subcommand '\(subcommand)'\n".utf8))
  printUsage()
  exit(2)
}

func printUsage() {
  let usage = """
    usage: \(progName) <subcommand> [args]

    Subcommands:
      preflight              Report whether FluidAudio can run on this machine.
      models                 Check / download FluidAudio model weights.
      transcribe             Batch transcription with offline diarization.
      stream                 Live streaming transcription (Parakeet EOU) from
                             stdin PCM, NDJSON partials on stdout.
      help                   Show this message.
      --version              Print the helper version.

    """
  FileHandle.standardError.write(Data(usage.utf8))
}
