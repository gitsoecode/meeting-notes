// Preflight subcommand.
//
// Reports — as a single JSON object on stdout — whether this machine
// can run the FluidAudio path. The Gistlist wizard parses this JSON
// before deciding whether to offer local transcription. A non-zero
// exit code accompanies a "supported": false result so callers that
// only check status codes still notice.
//
// Output schema (stable; bump a `schema` field if we ever change it):
//
//   {
//     "schema": 1,
//     "supported": true|false,
//     "reasons": ["arch", "os", ...],         // present when !supported
//     "details": {
//       "arch": "arm64" | "x86_64" | "<other>",
//       "os": "<NSProcessInfo OS version>",
//       "macOSVersion": "14.5.0",
//       "isAppleSilicon": true|false
//     }
//   }
//
// We intentionally do NOT try to load a model or touch the cache here.
// preflight must be fast (< 100 ms) and cache-free so the wizard can
// call it on every launch without latency or side effects.
//
// NOTE on the FluidAudio-managed cache path: the migration plan
// originally proposed reporting the cache path from preflight, but
// computing it requires loading FluidAudio (which pulls in CoreML +
// dependent frameworks). To keep preflight fast and side-effect-free,
// the cache path is reported by the `models --check` subcommand
// instead. Wizard code that needs the cache path must call models,
// not preflight.
//
// IMPORTANT: this binary is arm64-only and built against macOS 14+.
// macOS will refuse to exec it on Intel or pre-14 hosts, so callers
// MUST gate on arch + OS in JS (see app/main/parakeet-fluid-binary.ts
// `preflightParakeetFluid`) BEFORE spawning this binary. The arch
// and OS checks below are a defense-in-depth safety net for the
// case where the JS gate is bypassed (env-var override, direct CLI
// invocation, etc.).

import Foundation

enum PreflightCommand {
  static let schema = 1

  static func run(args: [String]) {
    // No flags today; accept --help for symmetry with future subcommands.
    if args.contains("--help") || args.contains("-h") {
      FileHandle.standardError.write(Data("""
        usage: parakeet-fluid preflight

        Report whether FluidAudio can run on this machine. Output is a single
        JSON object on stdout. Exit code is non-zero when "supported": false.

        """.utf8))
      exit(0)
    }

    let processInfo = ProcessInfo.processInfo
    let osVersion = processInfo.operatingSystemVersion
    let osVersionString = "\(osVersion.majorVersion).\(osVersion.minorVersion).\(osVersion.patchVersion)"

    let arch = currentArchitecture()
    let isAppleSilicon = arch == "arm64"
    let meetsMinimumOS = osVersion.majorVersion >= 14

    var reasons: [String] = []
    if !isAppleSilicon { reasons.append("arch") }
    if !meetsMinimumOS { reasons.append("os") }
    let supported = reasons.isEmpty

    let payload: [String: Any] = [
      "schema": schema,
      "supported": supported,
      "reasons": reasons,
      "details": [
        "arch": arch,
        "os": processInfo.operatingSystemVersionString,
        "macOSVersion": osVersionString,
        "isAppleSilicon": isAppleSilicon,
        // FluidAudio's required minimum, surfaced so the wizard's copy
        // and this binary can't drift on what counts as "supported".
        "requiredMacOSMajor": 14,
        "requiredArch": "arm64",
      ],
    ]

    emitJSON(payload)
    exit(supported ? 0 : 1)
  }

  /// Returns "arm64" on Apple Silicon, "x86_64" on Intel, or the literal
  /// from `uname -m` for anything else (FluidAudio won't run there
  /// regardless; we just want to report what we saw).
  private static func currentArchitecture() -> String {
    var systemInfo = utsname()
    uname(&systemInfo)
    let machineMirror = Mirror(reflecting: systemInfo.machine)
    let identifier = machineMirror.children.reduce(into: "") { acc, element in
      guard let value = element.value as? Int8, value != 0 else { return }
      acc.append(Character(UnicodeScalar(UInt8(value))))
    }
    return identifier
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
      // JSONSerialization throws only on invalid types; our payload is
      // hand-built from primitives so this is effectively unreachable.
      // Fail loudly rather than silently if it ever does happen.
      FileHandle.standardError.write(Data(
        "parakeet-fluid: preflight failed to serialize result: \(error)\n".utf8))
      exit(3)
    }
  }
}
