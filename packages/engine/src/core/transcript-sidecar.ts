import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  MeetingSpeakerRegistry,
  TranscriptResult,
  TranscriptSegment,
} from "../adapters/asr/provider.js";
import { synthesizeRegistryFromSegments } from "../adapters/asr/provider.js";
import { formatTranscriptMarkdown } from "./transcript.js";
import { parseTranscriptMarkdown } from "./chat-index/parse-transcript-md.js";

/**
 * `transcript.json` — the canonical, machine-readable transcript
 * shape introduced by the FluidAudio migration (Task #6). Lives next
 * to `transcript.md` inside the runFolder, NOT in a separate
 * app-data root: the run folder already IS the user's meeting
 * archive (whether Obsidian integration is on or off), and splitting
 * canonical-vs-derived data across two roots would force every
 * consumer to correlate run IDs across them.
 *
 * Schema:
 *
 *   {
 *     "schema": 1,
 *     "segments": [
 *       {
 *         "start_ms": 12340,
 *         "end_ms": 15670,
 *         "text": "Let's start with the migration plan.",
 *         "source": "mic",
 *         "speakerId": "mic_spk_1"
 *       },
 *       ...
 *     ],
 *     "speakerRegistry": {
 *       "schema": 1,
 *       "speakers": {
 *         "mic_spk_1": { "label": "Me", "isUser": true },
 *         "sys_spk_1": { "label": "Speaker A" }
 *       }
 *     },
 *     "transcriptMdSha256": "abc123…",
 *     "provider": "parakeet-fluid",
 *     "transcriptionDurationMs": 12345,
 *     "generatedAt": "2026-05-19T18:00:00.000Z"
 *   }
 *
 * `transcriptMdSha256` records the SHA-256 of `transcript.md` the
 * last time WE wrote it. On regenerate, if the on-disk file's hash
 * differs, the user (or Obsidian autosync) has edited it externally
 * — we leave the file alone and surface a notice via the return
 * value. This is the cheapest way to detect vault edits without
 * watching the filesystem.
 */
export interface TranscriptSidecar {
  schema: 1;
  segments: TranscriptSegment[];
  speakerRegistry: MeetingSpeakerRegistry;
  /**
   * SHA-256 of `transcript.md` the last time the engine wrote it.
   * This hash never reflects an external edit; if an external edit
   * is detected, this field stays pinned to whatever the engine
   * last wrote so subsequent calls also see the mismatch.
   * `externalEditDetectedAt` carries the "user touched it" state.
   */
  transcriptMdSha256: string | null;
  /**
   * Timestamp (ISO 8601) of the moment we first detected that
   * `transcript.md` had been edited externally and our last write
   * was no longer authoritative. While this is set, every subsequent
   * `writeTranscriptSidecar` call PRESERVES the user's markdown
   * verbatim — we do not overwrite, even if the on-disk file has
   * been further modified or reverted in the meantime.
   *
   * Cleared (set to null) only via the explicit `resolveExternalEdit`
   * API, which the UI exposes as a "discard my edits and re-render
   * from the canonical transcript" action. Until the user resolves,
   * the engine never silently clobbers their markdown.
   */
  externalEditDetectedAt: string | null;
  provider: string;
  transcriptionDurationMs: number;
  generatedAt: string;
}

const SIDECAR_FILENAME = "transcript.json";
const MARKDOWN_FILENAME = "transcript.md";

function sidecarPath(runFolder: string): string {
  return path.join(runFolder, SIDECAR_FILENAME);
}

function markdownPath(runFolder: string): string {
  return path.join(runFolder, MARKDOWN_FILENAME);
}

function sha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/* ------------------------------------------------------------------ */
/* Write                                                              */
/* ------------------------------------------------------------------ */

export interface WriteTranscriptResult {
  /** Whether `transcript.md` was written. False when the on-disk file
   *  was edited externally and we preserved the user's version. */
  markdownWritten: boolean;
  /**
   * When markdownWritten is false: the diff is "external-edit". When
   * true and we overwrote because there was no prior hash or it matched,
   * the diff is "fresh-or-clean".
   */
  reason: "fresh-or-clean" | "external-edit";
}

/**
 * Write the canonical sidecar and (when safe) re-render the markdown.
 *
 * Behavior:
 *   - Always writes `transcript.json` (canonical source of truth).
 *   - Writes/overwrites `transcript.md` only when its current on-disk
 *     hash matches what we last wrote (or no prior hash is recorded —
 *     first write).
 *   - When the on-disk markdown hash differs, the user edited the
 *     file. We leave it alone, set the sticky
 *     `externalEditDetectedAt` timestamp, and KEEP the pinned
 *     baseline hash (so we don't silently "accept" the edit and then
 *     overwrite on the next call). Every subsequent write while the
 *     timestamp is non-null preserves the user's markdown verbatim,
 *     until they explicitly call `resolveExternalEdit("discard" or
 *     "accept")` from the UI.
 *
 * The returned `reason` lets the caller surface a "your edits won't
 * be picked up by the app" notice in the meeting view.
 */
export function writeTranscriptSidecar(
  runFolder: string,
  result: TranscriptResult,
  registry?: MeetingSpeakerRegistry,
  options: { generatedAt?: string } = {}
): WriteTranscriptResult {
  fs.mkdirSync(runFolder, { recursive: true });

  const resolvedRegistry = registry ?? synthesizeRegistryFromSegments(result.segments);
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  // Step 1: figure out the markdown state. Read prior sidecar (if any)
  // so we know what hash we wrote last time and whether there's a
  // pending external edit awaiting user resolution.
  const prior = readSidecarFileSafely(runFolder);
  const priorHash = prior?.transcriptMdSha256 ?? null;
  const priorExternalEditAt = prior?.externalEditDetectedAt ?? null;

  // Step 2: render fresh markdown from the segments + registry. The
  // registry-aware path means speaker renames (mutate the registry,
  // then re-write) actually produce updated headings on disk.
  const freshMd = formatTranscriptMarkdown(result, resolvedRegistry);

  // Step 3: decide what to do with transcript.md.
  //
  // Contract: once we've detected an external edit, we NEVER
  // overwrite until the user explicitly resolves via
  // `resolveExternalEdit`. The pinned baseline hash + the
  // externalEditDetectedAt flag together ensure subsequent writes
  // keep preserving the user's content indefinitely.
  let markdownWritten = false;
  let onDiskHashForSidecar: string | null;
  let externalEditDetectedAtForSidecar: string | null = priorExternalEditAt;
  let reason: WriteTranscriptResult["reason"] = "fresh-or-clean";
  const mdPath = markdownPath(runFolder);

  if (priorExternalEditAt) {
    // Sticky preservation: pending unresolved edit. Don't touch the
    // markdown — even if the file was reverted to match our last
    // write, wait for explicit acceptance to avoid surprising the
    // user. Pass the pinned baseline through unchanged.
    onDiskHashForSidecar = priorHash;
    reason = "external-edit";
  } else if (!fs.existsSync(mdPath)) {
    // First write — nothing to preserve.
    fs.writeFileSync(mdPath, freshMd, "utf-8");
    onDiskHashForSidecar = sha256(freshMd);
    markdownWritten = true;
  } else {
    const onDisk = fs.readFileSync(mdPath, "utf-8");
    const onDiskHash = sha256(onDisk);
    if (priorHash === null || priorHash === onDiskHash) {
      // No prior hash recorded, or file matches what we last wrote —
      // safe to overwrite with the fresh render.
      fs.writeFileSync(mdPath, freshMd, "utf-8");
      onDiskHashForSidecar = sha256(freshMd);
      markdownWritten = true;
    } else {
      // FIRST-time detection of an external edit. Pin the baseline
      // to whatever we last wrote (priorHash) — NOT to the user's
      // edited content — so subsequent writes also see the
      // divergence. Set the sticky timestamp so every future call
      // takes the priorExternalEditAt branch above until the user
      // explicitly resolves.
      onDiskHashForSidecar = priorHash;
      externalEditDetectedAtForSidecar = new Date().toISOString();
      reason = "external-edit";
    }
  }

  // Step 4: write the sidecar (always — it's the canonical record).
  const sidecar: TranscriptSidecar = {
    schema: 1,
    segments: result.segments,
    speakerRegistry: resolvedRegistry,
    transcriptMdSha256: onDiskHashForSidecar,
    externalEditDetectedAt: externalEditDetectedAtForSidecar,
    provider: result.provider,
    transcriptionDurationMs: result.durationMs,
    generatedAt,
  };
  fs.writeFileSync(
    sidecarPath(runFolder),
    JSON.stringify(sidecar, null, 2),
    "utf-8"
  );

  return { markdownWritten, reason };
}

/**
 * Explicit user-resolution of a previously-detected external edit.
 * Two modes:
 *
 *   - "discard": drop the user's markdown edits and re-render from
 *     the canonical sidecar segments + registry. Clears the
 *     external-edit flag. Next engine write proceeds normally.
 *
 *   - "accept": adopt the user's current on-disk markdown as the
 *     new baseline. The sidecar's segments stay unchanged (so the
 *     LLM / chat-index / future renders still use canonical data),
 *     but the next engine write WILL overwrite — the user has
 *     explicitly agreed that further app updates can touch the file.
 *     Use this when the user wants to keep their edit AND keep
 *     receiving app updates; they accept that the next rename or
 *     reprocess will discard the edit at that point.
 *
 * Returns the updated sidecar on success, or null when there was no
 * sidecar to resolve.
 */
export function resolveExternalEdit(
  runFolder: string,
  mode: "discard" | "accept"
): TranscriptSidecar | null {
  const sidecar = readSidecarFileSafely(runFolder);
  if (!sidecar) return null;
  if (sidecar.externalEditDetectedAt === null) return sidecar; // no-op

  const mdPath = markdownPath(runFolder);

  if (mode === "discard") {
    const result: TranscriptResult = {
      segments: sidecar.segments,
      fullText: sidecar.segments.map((s) => s.text).join(" "),
      provider: sidecar.provider,
      durationMs: sidecar.transcriptionDurationMs,
    };
    const freshMd = formatTranscriptMarkdown(result, sidecar.speakerRegistry);
    fs.writeFileSync(mdPath, freshMd, "utf-8");
    const updated: TranscriptSidecar = {
      ...sidecar,
      transcriptMdSha256: sha256(freshMd),
      externalEditDetectedAt: null,
    };
    fs.writeFileSync(
      sidecarPath(runFolder),
      JSON.stringify(updated, null, 2),
      "utf-8"
    );
    return updated;
  }

  // "accept" — adopt the on-disk markdown as baseline.
  const onDisk = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, "utf-8") : "";
  const updated: TranscriptSidecar = {
    ...sidecar,
    transcriptMdSha256: onDisk ? sha256(onDisk) : null,
    externalEditDetectedAt: null,
  };
  fs.writeFileSync(
    sidecarPath(runFolder),
    JSON.stringify(updated, null, 2),
    "utf-8"
  );
  return updated;
}

/* ------------------------------------------------------------------ */
/* Registry mutation                                                  */
/* ------------------------------------------------------------------ */

/**
 * Rename a speaker (mutate registry, re-render markdown). Used by the
 * TranscriptView rename UI. Returns the updated sidecar, or null when
 * the run has no sidecar to mutate.
 *
 * Vault-edit safety: if the user has pending external edits to
 * `transcript.md`, the markdown re-render is preserved (the sidecar's
 * registry still updates so future renames-on-rename are consistent,
 * but the user's markdown content isn't clobbered until they resolve).
 */
export function renameSpeaker(
  runFolder: string,
  speakerId: string,
  newLabel: string
): TranscriptSidecar | null {
  const sidecar = readTranscriptSidecar(runFolder);
  if (!sidecar) return null;
  const entry = sidecar.speakerRegistry.speakers[speakerId];
  if (!entry) return sidecar; // unknown id — no-op
  const updatedRegistry: MeetingSpeakerRegistry = {
    schema: 1,
    speakers: {
      ...sidecar.speakerRegistry.speakers,
      [speakerId]: { ...entry, label: newLabel },
    },
  };
  const result: TranscriptResult = {
    segments: sidecar.segments,
    fullText: sidecar.segments.map((s) => s.text).join(" "),
    provider: sidecar.provider,
    durationMs: sidecar.transcriptionDurationMs,
  };
  writeTranscriptSidecar(runFolder, result, updatedRegistry);
  return readTranscriptSidecar(runFolder);
}

/**
 * Mark one speaker as the user (isUser: true), clearing the flag on
 * any other speaker that previously had it. Pass `null` for speakerId
 * to clear all isUser flags without setting a new one.
 *
 * Triggers a markdown re-render so the legacy `speaker` enum derived
 * via `deriveLegacySpeaker` is updated everywhere it shows up
 * (chat-index excerpts, prompt context, etc).
 */
export function setUserSpeaker(
  runFolder: string,
  speakerId: string | null
): TranscriptSidecar | null {
  const sidecar = readTranscriptSidecar(runFolder);
  if (!sidecar) return null;
  const speakers: MeetingSpeakerRegistry["speakers"] = {};
  for (const [id, entry] of Object.entries(sidecar.speakerRegistry.speakers)) {
    speakers[id] = { ...entry, isUser: id === speakerId };
  }
  const updatedRegistry: MeetingSpeakerRegistry = {
    schema: 1,
    speakers,
  };
  const result: TranscriptResult = {
    segments: sidecar.segments,
    fullText: sidecar.segments.map((s) => s.text).join(" "),
    provider: sidecar.provider,
    durationMs: sidecar.transcriptionDurationMs,
  };
  writeTranscriptSidecar(runFolder, result, updatedRegistry);
  return readTranscriptSidecar(runFolder);
}

/* ------------------------------------------------------------------ */
/* Read                                                               */
/* ------------------------------------------------------------------ */

/**
 * Load the canonical sidecar for a run. If `transcript.json` exists,
 * parse and return it. If only `transcript.md` exists (pre-migration
 * meeting), synthesize a sidecar from the markdown via the existing
 * `parseTranscriptMarkdown` reader, populate a default registry from
 * the synthesized segments, and return it WITHOUT writing it back —
 * callers that want to materialize the sidecar can call
 * `writeTranscriptSidecar` themselves on the returned data.
 *
 * Returns `null` when neither file exists (no transcript yet).
 */
export function readTranscriptSidecar(runFolder: string): TranscriptSidecar | null {
  const fromJson = readSidecarFileSafely(runFolder);
  if (fromJson) return fromJson;

  // Backward-compat synthesis from transcript.md.
  const mdPath = markdownPath(runFolder);
  if (!fs.existsSync(mdPath)) return null;
  const md = fs.readFileSync(mdPath, "utf-8");
  const segments = parseTranscriptMarkdown(md);
  if (segments.length === 0) return null;

  const registry = synthesizeRegistryFromSegments(segments);
  return {
    schema: 1,
    segments,
    speakerRegistry: registry,
    transcriptMdSha256: sha256(md),
    externalEditDetectedAt: null,
    provider: "legacy-markdown",
    transcriptionDurationMs: 0,
    generatedAt: new Date(fs.statSync(mdPath).mtimeMs).toISOString(),
  };
}

function readSidecarFileSafely(runFolder: string): TranscriptSidecar | null {
  const p = sidecarPath(runFolder);
  if (!fs.existsSync(p)) return null;
  try {
    const raw = fs.readFileSync(p, "utf-8");
    const parsed = JSON.parse(raw) as TranscriptSidecar;
    if (parsed.schema !== 1) {
      // Unknown future schema — return null so the caller falls back
      // to markdown synthesis rather than throwing on an unrecognized
      // shape.
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Re-render on registry change                                       */
/* ------------------------------------------------------------------ */

/**
 * Re-render `transcript.md` from the canonical sidecar's segments
 * and registry. Used after the user renames a speaker (Task #9):
 * mutate the sidecar's registry, then call this to push the new
 * labels into the user-facing markdown — *if* the markdown hasn't
 * been edited externally since we last wrote it.
 *
 * `formatTranscriptMarkdown` now reads the registry when one is
 * passed, so renames propagate end-to-end through this function.
 */
export function regenerateMarkdownFromSidecar(
  runFolder: string
): WriteTranscriptResult {
  const sidecar = readTranscriptSidecar(runFolder);
  if (!sidecar) {
    return { markdownWritten: false, reason: "fresh-or-clean" };
  }
  const result: TranscriptResult = {
    segments: sidecar.segments,
    fullText: sidecar.segments.map((s) => s.text).join(" "),
    provider: sidecar.provider,
    durationMs: sidecar.transcriptionDurationMs,
  };
  return writeTranscriptSidecar(
    runFolder,
    result,
    sidecar.speakerRegistry,
    { generatedAt: new Date().toISOString() }
  );
}
