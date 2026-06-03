import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AsrProvider,
  TranscriptResult,
  TranscriptSegment,
  AsrCallOptions,
  TranscriptSource,
} from "./provider.js";
import {
  defaultSpeakerIdForSource,
  deriveLegacySpeaker,
  legacySpeakerToSource,
  synthesizeRegistryFromSegments,
} from "./provider.js";
import { runCommand } from "../../core/exec.js";

/**
 * Optional host-side callback fired exactly once per process after the
 * first successful transcribe() returns. The Electron app uses this to
 * trigger one-time cleanup of the old Python venv + runtime — see
 * `packages/app/main/parakeet-fluid-migration.ts`. The CLI / tests
 * don't need to set it.
 *
 * Stored module-locally rather than as a constructor arg so the
 * createAsrProvider factory doesn't need to know about it.
 */
let onFirstSuccessHook: (() => void) | null = null;
let firstSuccessFired = false;

export function setParakeetFluidOnFirstSuccess(hook: () => void): void {
  onFirstSuccessHook = hook;
  firstSuccessFired = false;
}

/**
 * ASR provider backed by the `parakeet-fluid` Swift helper
 * (packages/parakeet-fluid). Replaces the old Python+mlx-audio
 * `ParakeetMlxProvider`.
 *
 * The helper bundles FluidAudio and ships with the app — no per-machine
 * install step, no Python runtime, no pip. Model weights download into
 * FluidAudio's shared cache (~/Library/Application Support/FluidAudio/Models/)
 * on first transcribe call, and are shared with any other FluidAudio-based
 * app the user has installed.
 *
 * ### Single-input shape during migration
 *
 * The helper's `transcribe` subcommand accepts multiple input tracks in
 * a single invocation (--mic --system --import), which is the
 * recommended shape for a meeting — one ASR + diarization pass over
 * the full set of tracks, with namespaced speaker IDs in the output.
 *
 * The current `AsrProvider` interface, however, takes one audio file
 * at a time; `process-run.ts` calls it once per track. To minimize
 * churn during the migration we follow the existing one-call-per-track
 * shape here: each invocation spawns the helper with exactly one of
 * --mic / --system / --import, then returns the merged segments.
 *
 * A follow-up can introduce a multi-input adapter call to amortize
 * model-load + diarization cost across tracks. That's an optimization,
 * not a correctness gate.
 */
export class ParakeetFluidProvider implements AsrProvider {
  private binaryPath: string;
  /**
   * No single-call wall-clock timeout. The plan deliberately removes
   * the 30-min cap the old Python+mlx-audio adapter carried, which
   * killed long-recording transcribes mid-flight. FluidAudio's batch
   * pass is fast on Apple Silicon (RTFx 100×+ on M4 Pro) — a 5-hour
   * recording finishes in a few minutes at most — but the first call
   * on a cold cache also downloads + compiles ~600 MB of CoreML.
   *
   * Setting to 0 disables the timeout in runCommand. Callers that
   * need to bound a specific transcription should cancel via the
   * AbortSignal in AsrCallOptions instead — that's the right
   * abstraction (composable with user cancel, app quit, etc).
   */
  private timeoutMs = 0;

  constructor(opts: { binaryPath: string }) {
    this.binaryPath = opts.binaryPath;
  }

  async transcribe(
    audioPath: string,
    speakerOrSource:
      | "me"
      | "others"
      | "unknown"
      | TranscriptSource = "unknown",
    options?: AsrCallOptions
  ): Promise<TranscriptResult> {
    if (!fs.existsSync(this.binaryPath)) {
      throw new Error(
        `parakeet-fluid binary not found at ${this.binaryPath}. ` +
        `The bundled helper should ship in Contents/Resources/bin/ — ` +
        `try reinstalling the app, or run \`npm run build:parakeet-fluid\` ` +
        `during development.`
      );
    }

    const source = legacySpeakerToSource(speakerOrSource);
    const startedAt = Date.now();

    // Write output to a sibling JSON next to the audio file, similar to
    // the old Parakeet adapter's convention. The helper also emits the
    // JSON on stdout but writing to disk keeps a paper trail and matches
    // the existing run-folder layout consumers expect.
    const outDir = path.dirname(audioPath);
    const baseName = path.basename(audioPath, path.extname(audioPath));
    const outPath = path.join(outDir, `${baseName}-parakeet-fluid.json`);

    const args = [
      "transcribe",
      `--${source}`, audioPath,
      "--out", outPath,
    ];

    try {
      // No timeoutMs passed — runCommand only enforces a deadline
      // when one is set, which we deliberately don't (see the
      // `timeoutMs = 0` rationale on the class field).
      await runCommand(this.binaryPath, args, {
        signal: options?.signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `parakeet-fluid transcribe failed: ${msg}\n` +
        `\nCommand: ${this.binaryPath} ${args.join(" ")}\n` +
        `\nIf this is a "model not downloaded" error, run \`parakeet-fluid models --download\` ` +
        `or use the Settings → "Repair local transcription" affordance in the app.`
      );
    }

    if (!fs.existsSync(outPath)) {
      throw new Error(
        `parakeet-fluid did not produce output JSON at ${outPath}`
      );
    }

    let raw: HelperOutput;
    try {
      raw = JSON.parse(fs.readFileSync(outPath, "utf-8")) as HelperOutput;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `parakeet-fluid produced malformed JSON at ${outPath}: ${msg}`
      );
    } finally {
      // Clean up the sidecar — the engine reformats into transcript.md
      // (and will write transcript.json itself in Task #6). Leaving the
      // helper's intermediate JSON around clutters the run folder.
      try { fs.unlinkSync(outPath); } catch { /* ignore */ }
    }

    if (raw.schema !== 1) {
      throw new Error(
        `parakeet-fluid: unsupported output schema ${raw.schema}. ` +
        `Helper / engine version mismatch — rebuild both.`
      );
    }

    // Build segments WITHOUT the legacy `speaker` field first, so we
    // can synthesize the registry from the canonical shape and then
    // derive `speaker` using `isUser` instead of a source-only guess.
    //
    // Why this matters: for diarized multi-speaker mic recordings
    // (in-person conference table, imported audio), the
    // registry synthesizer assigns NO `isUser: true` entry — the
    // user picks themselves via the rename UI later. Without that
    // registry context, `deriveLegacySpeaker("mic", _, null)`
    // defaults to "me" for every mic segment, which propagates to
    // chat-index/chunk.ts and the MCP server, where the
    // meeting-index then mislabels every diarized mic speaker as
    // the user. Passing the registry through fixes that:
    //   - 1 mic speaker (registry isUser=true) → "me"
    //   - 2+ mic speakers (no isUser) → "others"
    //   - system source → "others"
    //   - import source → "unknown" (no registry entry) or "others"
    const baseSegments = (raw.segments ?? []).map((s) => ({
      start_ms: s.start_ms,
      end_ms: s.end_ms,
      text: s.text,
      source: s.source as TranscriptSource,
      speakerId: s.speakerId,
    }));
    // Construct a stub registry from baseSegments so synthesize can
    // see the source-by-source speaker count. The synthesizer takes
    // a `TranscriptSegment[]` (which requires the `speaker` field),
    // so populate a temporary value that doesn't affect the
    // counting/grouping logic.
    const stubForSynth: TranscriptSegment[] = baseSegments.map((b) => ({
      ...b,
      speaker: "unknown",
    }));
    const registry = synthesizeRegistryFromSegments(stubForSynth);
    const segments: TranscriptSegment[] = baseSegments.map((b) => ({
      ...b,
      // Derive the deprecated `speaker` enum from the synthesized
      // registry, NOT from `null`. This preserves correct labels
      // through chat-index, MCP retrieval, and legacy markdown
      // rendering until the legacy field is removed entirely.
      speaker: deriveLegacySpeaker(b.source, b.speakerId, registry),
    }));

    const durationMs = Date.now() - startedAt;

    // Fire the one-time post-success hook (host uses this to clean up
    // the old Python venv). Idempotent via firstSuccessFired flag —
    // subsequent transcribes are zero-cost no-ops.
    if (onFirstSuccessHook && !firstSuccessFired) {
      firstSuccessFired = true;
      try {
        onFirstSuccessHook();
      } catch {
        // Cleanup failures are not a transcription failure. The host's
        // hook already logs; rethrowing here would lose the user's
        // actual transcript.
      }
    }

    return {
      segments,
      fullText: raw.fullText ?? segments.map((s) => s.text).join(" "),
      provider: "parakeet-fluid",
      durationMs,
    };
  }
}

/** Helper output shape. Mirror of Transcribe.swift's TranscribeResult.toJSON(). */
interface HelperOutput {
  schema: number;
  segments: Array<{
    start_ms: number;
    end_ms: number;
    text: string;
    source: string;
    speakerId: string;
  }>;
  fullText: string;
  durationMs: number;
}

/* ------------------------------------------------------------------ */
/* Resolution                                                         */
/* ------------------------------------------------------------------ */

/**
 * Resolve the parakeet-fluid binary path. The engine doesn't know about
 * Electron's resourcesPath; that resolution lives in the app at
 * `packages/app/main/parakeet-fluid-binary.ts`. The engine just reads
 * a path from config (which the app sets at startup).
 *
 * For the CLI / non-Electron consumers, fall back to a search:
 *   1. PARAKEET_FLUID_BINARY env var
 *   2. ~/.gistlist/bin/parakeet-fluid (if a user dropped a copy there)
 *   3. The first `parakeet-fluid` on PATH
 *
 * Returns `null` when nothing is found — the caller must surface a
 * "helper missing" repair state (matching the wizard's preflight UX).
 */
export function resolveParakeetFluidBinaryFromEnv(): string | null {
  const envOverride = process.env.PARAKEET_FLUID_BINARY?.trim();
  if (envOverride && fs.existsSync(envOverride)) return envOverride;

  const homeDir = os.homedir();
  const localCandidate = path.join(homeDir, ".gistlist", "bin", "parakeet-fluid");
  if (fs.existsSync(localCandidate)) return localCandidate;

  return null;
}
