import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserWindow } from "electron";
import {
  createAppLogger,
  invalidateConfigCache,
  loadConfig,
  saveConfig,
} from "@gistlist/engine";
import {
  preflightParakeetFluid,
  resolveParakeetFluidBinary as _resolveParakeetFluidBinary,
} from "./parakeet-fluid-binary.js";

const logger = createAppLogger(false);

/**
 * Last-known migration status. Cached so:
 *   - The startup broadcast and the on-demand query API return the
 *     same value without re-running the check (it spawns a subprocess).
 *   - A renderer that mounts after the startup broadcast can ask
 *     "what's the current state?" via getCurrentMigrationStatus()
 *     and synchronously get the answer.
 */
let lastStatus: MigrationStatus | null = null;

/**
 * Broadcast the migration status to all open renderer windows via
 * the `parakeet-fluid:migration-status` IPC channel. The wizard /
 * Settings repair surface subscribes and renders the appropriate
 * "all good" / "download models" / "unsupported" / "helper missing"
 * UI without ever falling through to a generic ASR runtime error.
 */
function broadcastStatus(status: MigrationStatus): void {
  lastStatus = status;
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      win.webContents.send("parakeet-fluid:migration-status", status);
    } catch {
      // Window closing — ignore.
    }
  }
}

/** Synchronous query for renderers that mount after the broadcast. */
export function getCurrentMigrationStatus(): MigrationStatus | null {
  return lastStatus;
}

/**
 * Migration state surfaced to the renderer / wizard so it can show
 * a clean repair-state UX instead of a runtime "ASR failed" error
 * after the user upgrades to the FluidAudio path.
 *
 * The states map to the plan's Section 7 (Upgrade safety):
 *
 *   - "ready"                FluidAudio helper + models all present.
 *                            Config has been (or can be) flipped to
 *                            "parakeet-fluid". No user action needed.
 *
 *   - "models-missing"       Helper present, models absent. The
 *                            wizard should offer a "Download local
 *                            transcription models (~XX MB)" affordance
 *                            with progress + retry. Old venv is NOT
 *                            deleted while we're in this state.
 *
 *   - "unsupported-platform" Host doesn't meet FluidAudio's minimum
 *                            (non-arm64 or pre-macOS-14). The wizard
 *                            should surface "local transcription
 *                            unavailable" and offer a hosted-ASR
 *                            fallback if/when we add one.
 *
 *   - "helper-missing"       Bundled binary not found (broken DMG,
 *                            dev tree before build:parakeet-fluid, etc).
 *                            Surface a clean repair prompt; don't
 *                            mass-delete user data.
 *
 *   - "helper-failed"        Helper crashed or returned an unexpected
 *                            payload. Wizard surfaces the underlying
 *                            error so the user (or support) can act.
 *
 *   - "not-needed"           User isn't on a parakeet path at all
 *                            (e.g. asr_provider: "openai"). No
 *                            migration applies; old venv (if any) is
 *                            inert and the user can keep ignoring it.
 */
export type MigrationStatus =
  | { kind: "ready"; cachePath: string; helperPath: string; flippedConfig: boolean }
  | { kind: "models-missing"; missing: string[]; cachePath: string; helperPath: string }
  | { kind: "unsupported-platform"; reasons: string[]; details: Record<string, unknown> }
  | { kind: "helper-missing" }
  | { kind: "helper-failed"; message: string }
  | { kind: "not-needed" };

/**
 * Run the migration check at app startup.
 *
 * Order of operations (matches the plan's Section 7):
 *
 *   1. If the user isn't on a parakeet path at all, return "not-needed".
 *
 *   2. Preflight FluidAudio via the JS-side gate (arch + OS) and the
 *      Swift helper's own preflight. Either failing returns the
 *      corresponding status; the old venv is NOT touched.
 *
 *   3. Check models via `parakeet-fluid models --check --for batch`.
 *      Missing models return "models-missing"; the wizard then offers
 *      a download affordance.
 *
 *   4. If everything passes AND the user is currently on
 *      "parakeet-mlx", flip `asr_provider` to "parakeet-fluid". The
 *      flip is the moment the migration "commits" — but cleanup of
 *      the old venv is still deferred until a transcription
 *      successfully completes on the new path
 *      (see `cleanupAfterFirstSuccess` below).
 *
 * Never throws. Errors are folded into the returned status so the
 * wizard can render them without crashing the main process.
 */
export async function runMigrationCheckOnStartup(): Promise<MigrationStatus> {
  const result = await runMigrationCheckInner();
  broadcastStatus(result);
  return result;
}

async function runMigrationCheckInner(): Promise<MigrationStatus> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // No config yet — pre-wizard install. Defer.
    logger.info("Migration check: no config yet; deferring", {
      processType: "parakeet-fluid-migration",
      detail: err instanceof Error ? err.message : String(err),
    });
    return { kind: "not-needed" };
  }

  // Only Parakeet users have a venv to migrate. Whisper / OpenAI
  // users keep their flows untouched.
  const onParakeetPath =
    config.asr_provider === "parakeet-mlx" ||
    config.asr_provider === "parakeet-fluid";
  if (!onParakeetPath) {
    return { kind: "not-needed" };
  }

  // Step 2: preflight.
  const pre = await preflightParakeetFluid();
  if (!pre.supported) {
    if (pre.reasons.includes("helper-missing")) {
      logger.warn("Migration check: parakeet-fluid helper missing", {
        processType: "parakeet-fluid-migration",
      });
      return { kind: "helper-missing" };
    }
    if (pre.reasons.includes("helper-failed")) {
      logger.warn("Migration check: parakeet-fluid helper failed", {
        processType: "parakeet-fluid-migration",
        detail: pre.details.os,
      });
      return {
        kind: "helper-failed",
        message: String(pre.details.os ?? "unknown helper error"),
      };
    }
    logger.warn("Migration check: unsupported platform", {
      processType: "parakeet-fluid-migration",
      detail: pre.reasons.join(","),
    });
    return {
      kind: "unsupported-platform",
      reasons: pre.reasons,
      details: pre.details as unknown as Record<string, unknown>,
    };
  }

  // Step 3: check models. Delegate to the helper itself.
  const helperPath = pickHelperPathForCheck();
  if (!helperPath) {
    // Should not happen — preflight just succeeded — but if the binary
    // was deleted between preflight and now (unlikely race), surface
    // helper-missing rather than crash.
    return { kind: "helper-missing" };
  }

  let checkResult: ModelsCheckResult;
  try {
    checkResult = await runModelsCheck(helperPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("Migration check: models --check failed", {
      processType: "parakeet-fluid-migration",
      detail: message,
    });
    return { kind: "helper-failed", message };
  }

  if (!checkResult.allPresent) {
    const missing = checkResult.models
      .filter((m) => !m.present)
      .map((m) => m.id);
    return {
      kind: "models-missing",
      missing,
      cachePath: checkResult.cachePath,
      helperPath,
    };
  }

  // Step 4: DO NOT flip the config here, even if everything looks
  // good. Leaving `asr_provider: parakeet-mlx` in the stored config
  // is what makes downgrade safe — the prior app version still
  // recognizes that value and will use the old venv (still on disk
  // until cleanupAfterFirstSuccess fires).
  //
  // The engine's createAsrProvider already routes parakeet-mlx →
  // parakeet-fluid at runtime (see process-run.ts), so new
  // transcriptions go through FluidAudio without needing the config
  // change. The config flip happens inside cleanupAfterFirstSuccess
  // AFTER the old venv is deleted — past that point downgrade is
  // already destructive (no venv to fall back to), so the config
  // change is consistent with the cleanup state.

  return {
    kind: "ready",
    cachePath: checkResult.cachePath,
    helperPath,
    flippedConfig: false,
  };
}

/**
 * Called after a transcription successfully completes on the
 * parakeet-fluid path. Marks the migration as committed (idempotent
 * via the `.parakeet-fluid-validated` marker file), flips the stored
 * `asr_provider` config from `parakeet-mlx` to `parakeet-fluid`, and
 * triggers a one-time cleanup of the old Python venv and runtime.
 *
 * The config flip happens HERE rather than at startup specifically
 * for downgrade safety: as long as `asr_provider: parakeet-mlx` is
 * still in the stored config, the prior app version remains a valid
 * rollback target (it recognizes that provider string and uses the
 * old venv, which is still on disk). Past this point — after both
 * the venv has been deleted and the config has been flipped to
 * `parakeet-fluid` — rollback is no longer safe (no venv to fall
 * back to AND prior app doesn't recognize the new provider string).
 * That's an acceptable trade-off because at this point the user has
 * successfully transcribed on the new path; the migration has
 * provably worked end-to-end.
 *
 * Order of operations matters:
 *   1. Write the validation marker FIRST (idempotency gate).
 *   2. Delete the old venv + python-runtime.
 *   3. Flip the config LAST. If steps 1-2 succeeded but step 3 fails
 *      (e.g. disk full), the marker still gates re-entry, the venv
 *      is already gone, and the engine's runtime fallback
 *      (createAsrProvider's parakeet-mlx → parakeet-fluid routing)
 *      keeps new transcriptions working. Next startup retries the
 *      config flip via the marker-aware migration check.
 *
 * Safe to call on every transcription completion; the marker file
 * short-circuits all but the first call.
 */
export function cleanupAfterFirstSuccess(): void {
  const markerPath = path.join(os.homedir(), ".gistlist", ".parakeet-fluid-validated");
  if (fs.existsSync(markerPath)) return; // already fully done

  // Marker is written LAST, after both the venv deletion and the
  // config flip have completed. Rationale: every step below is
  // idempotent (rm of a missing dir is a no-op; the config flip
  // only fires when still on parakeet-mlx), so a crash anywhere
  // before the marker simply re-runs the whole sequence harmlessly
  // on the next call. Writing the marker first (the previous design)
  // had a hole: a crash after marker-write but before deletion would
  // short-circuit all future cleanup attempts, orphaning the venv
  // forever AND skipping the config flip (only `retryConfigFlipIfNeeded`
  // would recover the latter). Marker-last closes that hole — the
  // marker means "fully done", not "started".

  let allStepsSucceeded = true;

  // Step 1: delete the old venv + python-runtime. Order matters: the
  // venv contains symlinks/scripts referencing the runtime, so delete
  // the venv first.
  for (const dir of ["parakeet-venv", "python-runtime"]) {
    const target = path.join(os.homedir(), ".gistlist", dir);
    if (!fs.existsSync(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      logger.info(`cleanup: removed ${target}`, {
        processType: "parakeet-fluid-migration",
      });
    } catch (err) {
      allStepsSucceeded = false;
      logger.warn(`cleanup: failed to remove ${target}`, {
        processType: "parakeet-fluid-migration",
        detail: err instanceof Error ? err.message : String(err),
      });
      // Don't bail — attempt the config flip too; we just won't write
      // the marker, so next launch retries the deletion.
    }
  }

  // SHARED EXTERNAL CACHES are intentionally left alone — MLX's
  // default model cache, ~/.cache/huggingface/, FluidAudio's own
  // managed cache. These may be in use by other tools / other apps.

  // Step 2: flip the stored config now that the old venv is gone and
  // rollback to the prior app version is no longer viable.
  try {
    const current = loadConfig();
    if (current.asr_provider === "parakeet-mlx") {
      saveConfig({ ...current, asr_provider: "parakeet-fluid" });
      invalidateConfigCache();
      logger.info("cleanup: flipped asr_provider parakeet-mlx → parakeet-fluid", {
        processType: "parakeet-fluid-migration",
      });
    }
  } catch (err) {
    allStepsSucceeded = false;
    logger.warn("cleanup: failed to flip asr_provider (engine fallback still routes correctly)", {
      processType: "parakeet-fluid-migration",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // Step 3: write the marker ONLY if every step succeeded. If
  // anything failed, leave the marker absent so the next successful
  // transcription re-runs the (idempotent) cleanup.
  if (!allStepsSucceeded) {
    logger.info("cleanup: deferring validation marker — some steps failed, will retry next run", {
      processType: "parakeet-fluid-migration",
    });
    return;
  }
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, `${new Date().toISOString()}\n`, "utf-8");
  } catch (err) {
    // Marker write itself failed — harmless. Cleanup already
    // completed; next run just re-runs the idempotent steps + retries
    // the marker.
    logger.warn("cleanup: failed to write validation marker (cleanup already done)", {
      processType: "parakeet-fluid-migration",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * On startup, if the validation marker is present but the config
 * still says `parakeet-mlx` (e.g. cleanup wrote the marker and
 * deleted the venv but the saveConfig step failed previously),
 * retry the flip. Idempotent — no-ops when state is consistent.
 */
export function retryConfigFlipIfNeeded(): void {
  const markerPath = path.join(os.homedir(), ".gistlist", ".parakeet-fluid-validated");
  if (!fs.existsSync(markerPath)) return;
  try {
    const current = loadConfig();
    if (current.asr_provider === "parakeet-mlx") {
      saveConfig({ ...current, asr_provider: "parakeet-fluid" });
      invalidateConfigCache();
      logger.info("retry: flipped asr_provider parakeet-mlx → parakeet-fluid (marker present)", {
        processType: "parakeet-fluid-migration",
      });
    }
  } catch {
    // Non-fatal.
  }
}

/* ------------------------------------------------------------------ */
/* Internal: minimal helper-output parsers + path resolution.         */
/* ------------------------------------------------------------------ */

interface ModelsCheckResult {
  cachePath: string;
  allPresent: boolean;
  models: Array<{
    id: string;
    present: boolean;
    description: string;
    huggingFaceRepo?: string;
  }>;
}

async function runModelsCheck(helperPath: string): Promise<ModelsCheckResult> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  try {
    const { stdout } = await exec(helperPath, ["models", "--check", "--for", "batch"], {
      timeout: 10_000,
      maxBuffer: 128 * 1024,
    });
    return JSON.parse(stdout) as ModelsCheckResult;
  } catch (err: unknown) {
    // models --check exits non-zero when models are missing — that's
    // still a valid response we want to parse. execFile rejects with
    // an error that carries the stdout.
    if (
      err &&
      typeof err === "object" &&
      "stdout" in err &&
      typeof (err as { stdout: unknown }).stdout === "string" &&
      (err as { stdout: string }).stdout.length > 0
    ) {
      try {
        return JSON.parse((err as { stdout: string }).stdout) as ModelsCheckResult;
      } catch {
        // fall through and rethrow
      }
    }
    throw err;
  }
}

function pickHelperPathForCheck(): string | undefined {
  // The startup wiring in index.ts already injected the resolved
  // binary path via setParakeetFluidBinaryPath. We re-import the
  // resolver synchronously via the static import at the top of this
  // file — same resolver, no duplication.
  return _resolveParakeetFluidBinary();
}
