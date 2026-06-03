/**
 * ASR provider types — the boundary between transcription backends
 * (Parakeet via FluidAudio, OpenAI Whisper, etc.) and the engine.
 *
 * ## Migration to source + speakerId (in progress)
 *
 * Historically `TranscriptSegment` carried a single `speaker` enum:
 * `"me" | "others" | "unknown"`. That collapsed two distinct concerns
 * into one field:
 *
 *   1. **Source identity** — which capture track the audio came from
 *      (mic, system, imported file). The engine needs this for
 *      AEC/dedup, offset handling, and per-channel processing.
 *   2. **Diarization identity** — which person was speaking. With
 *      real diarization (FluidAudio's offline pipeline) the same
 *      mic track can contain multiple speakers; the same system
 *      track can contain N separated remote participants.
 *
 * The new model splits them:
 *   - `source: "mic" | "system" | "import"` — capture track.
 *   - `speakerId: string` — diarization-assigned, stable within a
 *     meeting, namespaced per source (`mic_spk_1`, `sys_spk_1`,
 *     `import_spk_1`). Defaults to `<source>_default` when
 *     diarization isn't run.
 *
 * Mutable display labels live in `MeetingSpeakerRegistry` on the
 * meeting, NOT on the segment. Renames update the registry; segments
 * stay stable.
 *
 * The old `speaker` enum is preserved as a derived field for the
 * duration of the migration so existing consumers (chat-index DB,
 * markdown renderer, prompt helpers, UI) keep working while they are
 * migrated to read from `source`/`speakerId`/registry. It will be
 * removed in a follow-up cleanup once every consumer is migrated.
 */

/** Capture source for a transcript segment. Drives AEC/dedup, offset
 *  handling, and per-channel processing in the engine. */
export type TranscriptSource = "mic" | "system" | "import";

export interface TranscriptSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  /**
   * Capture source for this segment. NEW canonical field.
   * Required on every newly-emitted segment. Synthesized for segments
   * loaded from on-disk transcripts written before the migration.
   */
  source: TranscriptSource;
  /**
   * Diarization-assigned speaker identifier, stable within a single
   * meeting. NEW canonical field. Namespaced per source to avoid
   * collisions (`mic_spk_1`, `sys_spk_1`, `import_spk_1`). When
   * diarization isn't run, defaults to `<source>_default`.
   */
  speakerId: string;
  /**
   * @deprecated Use `source` + `speakerId` + `MeetingSpeakerRegistry`
   * instead. Preserved during the FluidAudio migration so chat-index,
   * markdown rendering, prompt helpers, and UI keep working until
   * they're migrated. Writers MUST still populate this field —
   * derive it from `source` + the registry's `isUser` flag:
   *   - `isUser: true` speaker on any source → `"me"`
   *   - any other identified speaker → `"others"`
   *   - unlabeled / unknown → `"unknown"`
   */
  speaker: "me" | "others" | "unknown";
}

export interface TranscriptResult {
  segments: TranscriptSegment[];
  fullText: string;
  provider: string;
  durationMs: number;
}

export interface AsrCallOptions {
  signal?: AbortSignal;
}

export interface AsrProvider {
  transcribe(
    audioPath: string,
    /**
     * Legacy `speaker` arg (still accepted) OR the new `source` arg.
     * When a `TranscriptSource` is passed, the adapter derives the
     * deprecated `speaker` field from it: mic→me, system→others,
     * import→unknown (override at the caller site if diarization
     * later identifies the user on an imported file).
     */
    speakerOrSource?: "me" | "others" | "unknown" | TranscriptSource,
    options?: AsrCallOptions
  ): Promise<TranscriptResult>;
}

/**
 * Per-meeting speaker registry. Maps stable `speakerId` (the segment
 * field) to a mutable display label. Renames update this map; segments
 * never get rewritten.
 *
 * The registry lives in `transcript.json` alongside the meeting's
 * canonical segments (see Task #6 — transcript.json sidecar). For
 * meetings loaded from pre-migration data (only `transcript.md`
 * exists), a registry is synthesized on first read via
 * `synthesizeRegistryFromSegments` below.
 */
export interface MeetingSpeakerRegistry {
  /** Schema version for the registry blob. Bump when shape changes. */
  schema: 1;
  /** speakerId → registry entry. */
  speakers: Record<string, MeetingSpeakerRegistryEntry>;
}

export interface MeetingSpeakerRegistryEntry {
  /** User-facing display label, e.g. "Me", "Jane", "Speaker B". */
  label: string;
  /**
   * Optional explicit color hex (e.g. "#3b82f6"). When absent, the
   * renderer hashes the speakerId into a palette. Stable colors come
   * from setting this explicitly.
   */
  color?: string;
  /**
   * Marks this speaker as the user themselves. At most one entry per
   * registry should have `isUser: true`. The prompt helpers and
   * summary templates use this flag to assemble `{{user_excerpts}}`
   * vs. `{{other_excerpts}}`. When no entry has it, prompts get an
   * explicit "no user identified" inventory instead.
   */
  isUser?: boolean;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Map a legacy `speaker` enum value to the new `source` field.
 * Used by ASR adapter writers that still receive the legacy arg, and
 * by backward-compat readers that load old on-disk transcripts.
 */
export function legacySpeakerToSource(
  speaker: "me" | "others" | "unknown" | TranscriptSource
): TranscriptSource {
  if (speaker === "mic" || speaker === "system" || speaker === "import") {
    return speaker;
  }
  // Map legacy enum.
  if (speaker === "me") return "mic";
  if (speaker === "others") return "system";
  return "import"; // "unknown" — best-guess for one-track legacy data
}

/**
 * Inverse: derive the deprecated `speaker` enum from `source` +
 * registry. Used during the migration so legacy consumers (chat-index,
 * markdown renderer, prompt helpers) keep working without seeing the
 * new fields.
 *
 * Resolution rules:
 *
 *   - source === "import":
 *       isUser=true entry → "me"; any other entry → "others";
 *       no entry → "unknown" (imported audio has no inherent
 *       me/other distinction without explicit registry guidance).
 *
 *   - source === "mic":
 *       isUser=true entry → "me". A registry entry with `isUser`
 *       UNSET (the multi-speaker mic case — synthesizer doesn't
 *       auto-assign Me when more than one mic speaker is detected)
 *       → "others". This is the chat-index fix: without it, every
 *       diarized mic speaker would be mislabeled as the user. No
 *       entry at all (no registry / legacy meeting) → "me" (the
 *       pre-migration assumption that mic = the user).
 *
 *   - source === "system": always "others" (system audio in
 *     Zoom/Meet-style recordings is by definition remote
 *     participants, never the user).
 */
export function deriveLegacySpeaker(
  source: TranscriptSource,
  speakerId: string,
  registry: MeetingSpeakerRegistry | null
): "me" | "others" | "unknown" {
  const entry = registry?.speakers[speakerId];
  if (entry?.isUser === true) return "me";

  if (source === "import") {
    return entry ? "others" : "unknown";
  }
  if (source === "mic") {
    // Multi-speaker mic case: entry exists without isUser → "others".
    // No-registry fallback case: no entry → "me" (legacy behavior
    // for pre-diarization meetings where mic was assumed to be the
    // user). The distinction matters for chat-index labels — see
    // the comment in parakeet-fluid.ts where this is invoked with
    // a synthesized registry.
    if (entry) return "others";
    return "me";
  }
  // source === "system"
  return "others";
}

/** Default speakerId for a source when diarization didn't run. */
export function defaultSpeakerIdForSource(source: TranscriptSource): string {
  return `${source}_default`;
}

/**
 * Build a minimal registry from a segment list. Used when:
 *   - Loading a pre-migration meeting that has no transcript.json
 *     sidecar — synthesize the registry from whatever the segments
 *     happen to carry.
 *   - An ASR adapter emits segments without supplying a registry
 *     (the engine fills in sensible defaults).
 *
 * Defaulting logic by source (independent across sources):
 *
 *   - `mic` track:
 *       1 unique mic speakerId across the segments → that speaker
 *       gets `{label: "Me", isUser: true}`. This covers BOTH the
 *       diarized one-mic-speaker case (`mic_spk_1`) and the
 *       non-diarized fallback (`mic_default`). The common Zoom/Meet
 *       recording lands here.
 *
 *       2+ unique mic speakerIds (multi-speaker mic, e.g. in-person
 *       conference table) → all of them get alphabetical labels
 *       ("Speaker A", "Speaker B", …) with NO `isUser`. The user
 *       picks themselves via the rename UI (Task #9) — we don't
 *       guess in this case because the loudest-on-mic ≠ user
 *       assumption is wrong for a meeting room recording.
 *
 *   - `system` track: never auto-`isUser` (system audio is by
 *     definition remote participants in Zoom/Meet-style recordings).
 *     All system speakers get alphabetical labels continuing the
 *     sequence from any mic-side labels so there's no collision.
 *
 *   - `import` track: never auto-`isUser` (imported audio has no
 *     inherent who-is-the-user signal). Alphabetical sequence.
 *
 * Alphabetical sequence is shared across mic and system (and import)
 * so a 1-mic + 3-system meeting renders as Me + Speaker A +
 * Speaker B + Speaker C with no duplicates. When the mic is
 * multi-speaker (no auto-Me), mic speakers and system speakers each
 * get sequential labels from the same pool: Speaker A + Speaker B
 * (from mic) + Speaker C + Speaker D (from system).
 */
export function synthesizeRegistryFromSegments(
  segments: TranscriptSegment[]
): MeetingSpeakerRegistry {
  // Bucket unique speakerIds per source, preserving first-seen order
  // so the alphabetical allocator is deterministic.
  const bySource: Record<TranscriptSource, string[]> = {
    mic: [],
    system: [],
    import: [],
  };
  const seen = new Set<string>();
  for (const seg of segments) {
    if (seen.has(seg.speakerId)) continue;
    seen.add(seg.speakerId);
    bySource[seg.source]?.push(seg.speakerId);
  }

  const speakers: Record<string, MeetingSpeakerRegistryEntry> = {};
  let nextAlphaIndex = 0;
  const allocAlphaLabel = (): string => {
    // A, B, C, ..., Z, AA, AB, ...
    let n = nextAlphaIndex;
    nextAlphaIndex += 1;
    let label = "";
    do {
      label = String.fromCharCode(65 + (n % 26)) + label;
      n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    return `Speaker ${label}`;
  };

  // Mic side: 1 speaker → "Me" + isUser; 2+ → alphabetical.
  if (bySource.mic.length === 1) {
    speakers[bySource.mic[0]] = { label: "Me", isUser: true };
  } else {
    for (const id of bySource.mic) {
      speakers[id] = { label: allocAlphaLabel() };
    }
  }

  // System side: never isUser; alphabetical continuing the sequence.
  for (const id of bySource.system) {
    speakers[id] = { label: allocAlphaLabel() };
  }

  // Import side: never isUser; alphabetical continuing the sequence.
  for (const id of bySource.import) {
    speakers[id] = { label: allocAlphaLabel() };
  }

  return { schema: 1, speakers };
}
