import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

/**
 * Stable schema version emitted by the Swift helper's `preflight`
 * subcommand. We synthesize equivalent payloads in JS for hosts we
 * can't run the binary on (non-arm64, macOS < 14) — keeping the
 * schema number aligned means downstream code parses one shape.
 *
 * If you bump the Swift binary's schema in Preflight.swift, bump
 * this constant in the same change.
 */
const PREFLIGHT_SCHEMA = 1;

/** Matches Swift helper's `details.requiredMacOSMajor`. */
const REQUIRED_MACOS_MAJOR = 14;

/** Matches Swift helper's `details.requiredArch`. */
const REQUIRED_ARCH = "arm64";

export interface PreflightResult {
  schema: number;
  supported: boolean;
  reasons: string[];
  details: {
    arch: string;
    os: string;
    macOSVersion: string;
    isAppleSilicon: boolean;
    requiredMacOSMajor: number;
    requiredArch: string;
    /**
     * Where preflight came from. "helper" = spawned the Swift binary
     * and parsed its stdout. "host-gate" = synthesized in JS because
     * the host doesn't meet minimum requirements and the binary
     * physically can't run here.
     */
    source: "helper" | "host-gate";
  };
}

/**
 * Resolve the bundled `parakeet-fluid` helper.
 *
 * The helper is a Swift CLI that wraps FluidAudio's Parakeet ASR and
 * diarization pipelines. It replaces the Python + mlx-audio path the
 * setup wizard used to install at runtime — instead, the binary is
 * shipped inside the app bundle and FluidAudio's model weights live in
 * its shared cache (shareable across other FluidAudio-based apps when
 * the host app is non-sandboxed, as Gistlist is).
 *
 * Source: `packages/parakeet-fluid/Sources/parakeet-fluid/`
 * Build:  `packages/app/scripts/build-parakeet-fluid.mjs` (runs at
 *         `npm run build` via the `build:parakeet-fluid` step).
 *
 * Resolution order:
 *   1. `MEETING_NOTES_PARAKEET_FLUID_BINARY` env var (tests / CI overrides).
 *   2. Packaged: `process.resourcesPath/bin/parakeet-fluid`
 *      (electron-builder copies `resources/bin/**` into Resources).
 *   3. Dev tree: `<repo>/packages/app/resources/bin/parakeet-fluid`.
 *
 * Returns `undefined` when nothing is found — callers MUST handle this
 * as a preflight failure (helper missing → "local transcription
 * unavailable" repair state) rather than crashing. Apple Silicon-only
 * arch and unsupported macOS are reported by the helper's own
 * `preflight` subcommand once it is resolved.
 */
export function resolveParakeetFluidBinary(): string | undefined {
  const candidates: string[] = [];

  const envOverride = process.env.MEETING_NOTES_PARAKEET_FLUID_BINARY?.trim();
  if (envOverride) candidates.push(envOverride);

  // Packaged: process.resourcesPath = <App>.app/Contents/Resources
  try {
    if (typeof process.resourcesPath === "string" && process.resourcesPath) {
      candidates.push(
        path.join(process.resourcesPath, "bin", "parakeet-fluid")
      );
    }
  } catch {
    // ignore
  }

  // Dev tree relative to compiled `dist/main` layout
  // (packages/app/dist/main → packages/app/resources/bin).
  try {
    candidates.push(
      path.resolve(currentDir, "..", "..", "resources", "bin", "parakeet-fluid")
    );
  } catch {
    // ignore
  }

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return undefined;
}

/**
 * Read the host's macOS major version from `os.release()`. Darwin's
 * uname release is offset from the marketing version (Darwin 23 =
 * macOS 14 Sonoma; Darwin 24 = macOS 15 Sequoia; Darwin 25 = macOS 26,
 * etc.). Returns null when we can't parse it.
 *
 * Why not `sw_vers -productVersion`: that spawns a subprocess on every
 * preflight call, and we want preflight to be fast and side-effect-free.
 * `os.release()` is in-process and stable across the macOS versions
 * Gistlist runs on.
 */
function readMacOSMajorFromDarwin(): number | null {
  const release = os.release(); // e.g. "23.4.0"
  const darwinMajor = parseInt(release.split(".")[0] ?? "", 10);
  if (!Number.isFinite(darwinMajor)) return null;
  // Darwin 19 = macOS 10.15 (Catalina); Darwin 20 = macOS 11 (Big Sur);
  // Darwin N (for N >= 20) ≈ macOS (N - 9). macOS 14 = Darwin 23.
  if (darwinMajor >= 20) return darwinMajor - 9;
  // Pre-Big Sur darwin versions tracked 10.x; treat as "well below 14".
  return 10;
}

/**
 * Synthesize a structured preflight payload without spawning the helper.
 * Used for hosts where the arm64-only helper binary physically can't
 * execute (Intel Macs, macOS < 14). Mirrors the schema the Swift
 * binary emits so callers parse one shape regardless of source.
 */
function synthesizeHostGatePreflight(): PreflightResult {
  const arch = process.arch === "arm64" ? "arm64" : process.arch;
  const macOSMajor = readMacOSMajorFromDarwin() ?? 0;
  const reasons: string[] = [];
  if (arch !== REQUIRED_ARCH) reasons.push("arch");
  if (macOSMajor > 0 && macOSMajor < REQUIRED_MACOS_MAJOR) reasons.push("os");
  return {
    schema: PREFLIGHT_SCHEMA,
    supported: reasons.length === 0,
    reasons,
    details: {
      arch,
      os: `Darwin ${os.release()}`,
      macOSVersion: `${macOSMajor || "?"}.x`,
      isAppleSilicon: arch === "arm64",
      requiredMacOSMajor: REQUIRED_MACOS_MAJOR,
      requiredArch: REQUIRED_ARCH,
      source: "host-gate",
    },
  };
}

/**
 * Preflight the FluidAudio local-transcription path.
 *
 * Decision tree (in order):
 *   1. Host arch/OS gate. The Swift helper is arm64-only and built
 *      against macOS 14+. On Intel or pre-14 macOS, macOS will refuse
 *      to exec the binary (giving the user a cryptic OS error instead
 *      of our structured JSON). Catch those cases in JS and synthesize
 *      the equivalent "unsupported" payload here.
 *   2. Helper binary missing. Treat as "supported: false, reasons:
 *      ['helper-missing']" — the bundle ships without parakeet-fluid
 *      only when something has gone wrong in packaging or the user is
 *      running a non-arm64 dev build. Surface a clear repair state
 *      rather than crashing.
 *   3. Spawn the helper's `preflight` subcommand and parse its JSON.
 *      The helper has its own arch/OS gate as a safety net — by this
 *      point we expect it to report supported: true.
 *
 * Never throws — preflight is called from the wizard's first-paint
 * effect and must not crash that path. Errors are folded into the
 * returned payload with a synthetic reason.
 */
export async function preflightParakeetFluid(): Promise<PreflightResult> {
  // Step 1: host gate.
  const hostGate = synthesizeHostGatePreflight();
  if (!hostGate.supported) return hostGate;

  // Step 2: locate the helper.
  const binary = resolveParakeetFluidBinary();
  if (!binary) {
    return {
      schema: PREFLIGHT_SCHEMA,
      supported: false,
      reasons: ["helper-missing"],
      details: {
        ...hostGate.details,
        source: "host-gate",
      },
    };
  }

  // Step 3: spawn the helper.
  try {
    const { stdout } = await execFileAsync(binary, ["preflight"], {
      timeout: 5_000,
      // Helper writes JSON on stdout, diagnostics on stderr.
      maxBuffer: 64 * 1024,
    });
    const parsed = JSON.parse(stdout) as Omit<PreflightResult, "details"> & {
      details: Omit<PreflightResult["details"], "source"> & {
        source?: PreflightResult["details"]["source"];
      };
    };
    return {
      ...parsed,
      details: {
        ...parsed.details,
        source: "helper",
      },
    };
  } catch (err) {
    // Helper crashed, timed out, or emitted unparseable JSON. Surface
    // as a repair-state reason; the wizard's "Repair local transcription"
    // affordance can re-run preflight and show the underlying error.
    const message = err instanceof Error ? err.message : String(err);
    return {
      schema: PREFLIGHT_SCHEMA,
      supported: false,
      reasons: ["helper-failed"],
      details: {
        ...hostGate.details,
        os: `${hostGate.details.os} (helper error: ${message.slice(0, 200)})`,
        source: "host-gate",
      },
    };
  }
}
