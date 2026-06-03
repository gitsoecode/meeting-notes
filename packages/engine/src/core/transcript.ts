import type {
  MeetingSpeakerRegistry,
  TranscriptResult,
  TranscriptSegment,
} from "../adapters/asr/provider.js";

export interface DuplicateSpeakerCandidate {
  me: TranscriptSegment;
  others: TranscriptSegment[];
  reason: "similarity" | "containment" | "token-overlap";
  score: number;
}

/**
 * Drop `me` segments whose text near-matches a concurrent `others` segment.
 *
 * Rationale: the mic commonly re-captures system audio (speakers playing
 * remote participants' voices). Even after audio-level AEC, residual bleed
 * can produce ASR segments attributed to `me` that are actually quotes
 * from others. Because the same phrase tends to appear on both channels
 * at almost the same timestamp, a high text-similarity overlap is a
 * reliable signal of bleed.
 *
 * Short phrases like "yeah" or "okay" legitimately appear on both channels
 * when people say the same thing in quick succession, so we guard with a
 * minimum text length.
 */
export function dedupOverlappingSpeakers(
  result: TranscriptResult,
  opts?: {
    overlapToleranceMs?: number;
    similarityThreshold?: number;
    minTextLength?: number;
    /** Min normalized-length ratio to accept a substring/containment match. */
    containmentMinRatio?: number;
    tokenOverlapThreshold?: number;
  }
): TranscriptResult {
  const candidates = findDuplicateSpeakerSegments(result, opts);
  if (candidates.length === 0) return result;
  const drop = new Set(candidates.map((c) => c.me));
  const kept = result.segments.filter((seg) => !drop.has(seg));
  return {
    ...result,
    segments: kept,
    fullText: kept.map((s) => s.text).join(" "),
  };
}

export function findDuplicateSpeakerSegments(
  result: TranscriptResult,
  opts?: {
    overlapToleranceMs?: number;
    similarityThreshold?: number;
    minTextLength?: number;
    containmentMinRatio?: number;
    tokenOverlapThreshold?: number;
  }
): DuplicateSpeakerCandidate[] {
  // Pipeline latency between avfoundation (mic) and AudioTee (system) plus
  // ASR segmentation differences can easily put "the same content" 3–5s
  // apart. Bias toward catching real bleed; the minTextLength + similarity
  // threshold still protect against false positives.
  const overlapToleranceMs = opts?.overlapToleranceMs ?? 5000;
  const similarityThreshold = opts?.similarityThreshold ?? 0.6;
  const minTextLength = opts?.minTextLength ?? 12;
  const containmentMinRatio = opts?.containmentMinRatio ?? 0.55;
  const tokenOverlapThreshold = opts?.tokenOverlapThreshold ?? 0.74;

  // Filter by *source* (capture track), not by the deprecated `speaker`
  // enum. This is the substance of Task #10: with FluidAudio diarization
  // a single mic track can contain multiple diarized speakers (Speaker
  // A, Speaker B, ...) and a single system track can contain N separated
  // remote participants. None of those changes the AEC-bleed pattern:
  // mic re-captures audio that played out of the speakers, so the bleed
  // pairs are always (mic-source segment, system-source segment) — the
  // diarization identity is irrelevant.
  //
  // For pre-migration segments loaded from old transcript.md, the
  // backward-compat reader in parse-transcript-md.ts synthesizes
  // source = "mic" / "system" / "import" from the legacy heading, so
  // this branch works uniformly across old and new data.
  const othersSegments = result.segments.filter((s) => s.source === "system");
  if (othersSegments.length === 0) return [];

  // Precompute a normalized version of each others segment so we can also
  // check substring containment across the entire `others` transcript —
  // useful when ASR splits the same utterance differently on each channel.
  const normOthers = othersSegments.map((o) => ({ seg: o, norm: normalizeText(o.text) }));
  const candidates: DuplicateSpeakerCandidate[] = [];

  for (const seg of result.segments) {
    if (seg.source !== "mic") {
      continue;
    }
    const normMe = normalizeText(seg.text);
    if (normMe.length < minTextLength) {
      continue;
    }

    const nearby = normOthers.filter(({ seg: other, norm }) =>
      norm.length >= minTextLength && segmentsOverlap(seg, other, overlapToleranceMs)
    );
    if (nearby.length === 0) continue;

    const nearbyText = nearby.map(({ norm }) => norm).join(" ");
    let best: DuplicateSpeakerCandidate | null = null;

    for (const other of nearby) {
      const score = textSimilarity(normMe, other.norm);
      if (score >= similarityThreshold) {
        best = chooseBetterCandidate(best, {
          me: seg,
          others: [other.seg],
          reason: "similarity",
          score,
        });
      }
    }

    const containmentScore = containmentRatio(normMe, nearbyText);
    if (containmentScore >= containmentMinRatio) {
      best = chooseBetterCandidate(best, {
        me: seg,
        others: nearby.map((o) => o.seg),
        reason: "containment",
        score: containmentScore,
      });
    }

    const tokenScore = tokenOverlap(normMe, nearbyText);
    if (tokenScore >= tokenOverlapThreshold) {
      best = chooseBetterCandidate(best, {
        me: seg,
        others: nearby.map((o) => o.seg),
        reason: "token-overlap",
        score: tokenScore,
      });
    }

    if (best) candidates.push(best);
  }

  return candidates;
}

function chooseBetterCandidate(
  current: DuplicateSpeakerCandidate | null,
  next: DuplicateSpeakerCandidate
): DuplicateSpeakerCandidate {
  if (!current || next.score > current.score) return next;
  return current;
}

function segmentsOverlap(
  a: TranscriptSegment,
  b: TranscriptSegment,
  toleranceMs: number
): boolean {
  // Expand each segment by the tolerance on both sides, then check overlap.
  const aStart = a.start_ms - toleranceMs;
  const aEnd = a.end_ms + toleranceMs;
  return aEnd >= b.start_ms && aStart <= b.end_ms;
}

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

function containmentRatio(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a.includes(b)) return b.length / a.length;
  if (b.includes(a)) return a.length / b.length;
  return 0;
}

function tokenOverlap(a: string, b: string): number {
  const aTokens = new Set(a.split(" ").filter((t) => t.length > 2));
  const bTokens = new Set(b.split(" ").filter((t) => t.length > 2));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let shared = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) shared += 1;
  }
  return shared / Math.min(aTokens.size, bTokens.size);
}

/**
 * Normalized similarity in [0, 1] based on Levenshtein edit distance.
 * 1.0 = identical; 0.0 = maximally different.
 */
function textSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  const distance = levenshtein(a, b);
  return 1 - distance / maxLen;
}

function levenshtein(a: string, b: string): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  // Two-row DP to keep memory O(min(|a|, |b|)).
  const short = a.length < b.length ? a : b;
  const long = a.length < b.length ? b : a;
  let prev = new Array<number>(short.length + 1);
  let curr = new Array<number>(short.length + 1);
  for (let i = 0; i <= short.length; i++) prev[i] = i;
  for (let j = 1; j <= long.length; j++) {
    curr[0] = j;
    for (let i = 1; i <= short.length; i++) {
      const cost = short[i - 1] === long[j - 1] ? 0 : 1;
      curr[i] = Math.min(
        curr[i - 1] + 1,
        prev[i] + 1,
        prev[i - 1] + cost
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[short.length];
}

/**
 * Shift "others" ASR segment times onto the combined-playback timeline.
 *
 * The combined.wav mix advances the system track by `-offsetMs` (see
 * `mergeTimedAudioFiles` in audio.ts) so mic is the time reference.
 * ASR sees the raw system file, so its segment times are ahead of the
 * combined timeline by `offsetMs`. Subtract it to align.
 *
 * Segments are clamped so start/end never go negative. Segments whose
 * entire span predates the combined-file start (end_ms < 0 after the
 * shift) are dropped — they are inaudible in combined.wav and would
 * otherwise produce broken click-to-seek targets.
 */
export function applyOthersOffset(
  segments: TranscriptSegment[],
  offsetMs: number
): TranscriptSegment[] {
  if (offsetMs === 0) return segments;
  const out: TranscriptSegment[] = [];
  for (const seg of segments) {
    const end = seg.end_ms - offsetMs;
    if (end < 0) continue;
    const start = Math.max(0, seg.start_ms - offsetMs);
    out.push({ ...seg, start_ms: start, end_ms: end });
  }
  return out;
}

/**
 * Render the transcript as markdown.
 *
 * When `registry` is provided, speaker headings come from the
 * registry's `label` field (so renames written via the registry get
 * picked up on re-render — that's the whole point of the
 * source+speakerId+registry split). When `registry` is omitted,
 * falls back to the legacy `Me`/`Others`/`Unknown` enum derived from
 * the segment's deprecated `speaker` field. Once all callers pass a
 * registry the fallback path can go away with the legacy field.
 *
 * Headings change on speakerId boundary (not on label change), so a
 * mid-transcript rename that produces the same label for two
 * adjacent diarized speakers still groups them under one heading.
 */
export function formatTranscriptMarkdown(
  result: TranscriptResult,
  registry?: MeetingSpeakerRegistry | null
): string {
  if (result.segments.length === 0) {
    return result.fullText || "(empty transcript)";
  }

  const lines: string[] = [];
  let currentHeading: string | null = null;
  let currentSpeakerId: string | null = null;

  for (const seg of result.segments) {
    const timestamp = formatTimestamp(seg.start_ms);
    const heading = resolveSpeakerHeading(seg, registry);

    // Use speakerId for change detection so renames-to-same-label don't
    // double-up headings. Skip headings for the "unknown / no header"
    // case (returned as null from resolveSpeakerHeading).
    if (seg.speakerId !== currentSpeakerId && heading !== null) {
      if (lines.length > 0) lines.push("");
      lines.push(`### ${heading}`);
      lines.push("");
      currentHeading = heading;
      currentSpeakerId = seg.speakerId;
    }

    // Each segment is its own paragraph so the renderer breaks between
    // timecodes instead of collapsing them into a single soft-wrapped block.
    lines.push(`\`${timestamp}\` ${seg.text}`);
    lines.push("");
  }

  // Avoid unused-var warning while preserving the intent that
  // currentHeading is the last-rendered heading for future debug logs.
  void currentHeading;

  return lines.join("\n").trim();
}

/**
 * Resolve the heading to render for a segment. Returns `null` when no
 * heading should be emitted (legacy "unknown" speaker behavior).
 *
 * Resolution order:
 *   1. Registry entry's `label` for the segment's speakerId.
 *   2. Legacy `speaker` enum: "me" → "Me", "others" → "Others",
 *      "unknown" → null (no heading).
 *   3. Fallback: the raw `speakerId` (defensive — shouldn't normally
 *      happen since the registry is always synthesizable).
 */
function resolveSpeakerHeading(
  seg: TranscriptSegment,
  registry: MeetingSpeakerRegistry | null | undefined
): string | null {
  if (registry) {
    const entry = registry.speakers[seg.speakerId];
    if (entry) return entry.label;
  }
  if (seg.speaker === "me") return "Me";
  if (seg.speaker === "others") return "Others";
  if (seg.speaker === "unknown") return null;
  return seg.speakerId;
}

function formatTimestamp(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function buildSpeakerExcerpts(result: TranscriptResult, speaker: "me" | "others"): string {
  return result.segments
    .filter((seg) => seg.speaker === speaker)
    .map((seg) => seg.text)
    .join("\n");
}

/**
 * Registry-aware version of `buildSpeakerExcerpts`. Replaces the
 * hardcoded `"me" | "others"` enum filter with a predicate driven by
 * the meeting's `MeetingSpeakerRegistry`. Used by the prompt
 * personalization path once diarization can produce more than two
 * speaker identities.
 *
 * `pickUser: true` returns segments whose `speakerId` resolves to an
 * `isUser: true` registry entry. `pickUser: false` returns everyone
 * else (including unidentified speakers). Empty string when no
 * matching segments — callers should pair this with
 * `buildSpeakerInventory` to give the LLM enough context to handle
 * the "no user identified" case without implying zero participation
 * (see the prompt-helper edge case in the migration plan).
 */
export function buildSpeakerExcerptsByRegistry(
  result: TranscriptResult,
  registry: MeetingSpeakerRegistry | null,
  pickUser: boolean
): string {
  const userIds = new Set<string>(
    registry
      ? Object.entries(registry.speakers)
          .filter(([, entry]) => entry.isUser === true)
          .map(([id]) => id)
      : []
  );
  return result.segments
    .filter((seg) =>
      pickUser ? userIds.has(seg.speakerId) : !userIds.has(seg.speakerId)
    )
    .map((seg) => seg.text)
    .join("\n");
}

/**
 * Inventory of speakers detected in this meeting, suitable for
 * injecting into a prompt as context. Lists each speaker by display
 * label (resolved from the registry) and marks which one — if any —
 * has been identified as the user.
 *
 * Example output when a user has been identified:
 *
 *   This meeting has 3 speakers:
 *     - "Me" (the user)
 *     - "Jane"
 *     - "Speaker C"
 *
 * Example output when no user has been identified (e.g. mic-only
 * multi-person, imported audio):
 *
 *   This meeting has 4 speakers (Speaker A, Speaker B, Speaker C,
 *   Speaker D). None has been identified as the user. Treat all
 *   speakers as participants of unknown role unless the transcript
 *   makes it clear.
 *
 * Always returns a non-empty string when the meeting has speakers;
 * empty string when the segment list is empty.
 */
export function buildSpeakerInventory(
  result: TranscriptResult,
  registry: MeetingSpeakerRegistry | null,
  userName?: string
): string {
  // Find the unique speakerIds in segment order — the renderer needs
  // a stable order, not whatever Object.keys gives us.
  const seen = new Set<string>();
  const orderedIds: string[] = [];
  for (const seg of result.segments) {
    if (seen.has(seg.speakerId)) continue;
    seen.add(seg.speakerId);
    orderedIds.push(seg.speakerId);
  }
  if (orderedIds.length === 0) return "";

  const labelFor = (id: string): string => {
    const entry = registry?.speakers[id];
    return entry?.label ?? id;
  };
  const isUserId = (id: string): boolean =>
    registry?.speakers[id]?.isUser === true;

  const userId = orderedIds.find(isUserId);
  if (userId) {
    const lines = orderedIds.map((id) => {
      const label = labelFor(id);
      if (id === userId) {
        const suffix = userName ? `${userName} — the user` : "the user";
        return `  - "${label}" (${suffix})`;
      }
      return `  - "${label}"`;
    });
    return `This meeting has ${orderedIds.length} speaker${orderedIds.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
  }

  // No user identified — be explicit so the LLM doesn't summarize
  // the meeting as if the user wasn't present.
  const labels = orderedIds.map(labelFor).join(", ");
  const userPhrase = userName ? `as ${userName}` : "as the user";
  return (
    `This meeting has ${orderedIds.length} speaker${orderedIds.length === 1 ? "" : "s"} ` +
    `(${labels}). None has been identified ${userPhrase}. Treat all speakers ` +
    `as participants of unknown role unless the transcript makes it clear.`
  );
}

export function buildTranscriptForLlm(
  result: TranscriptResult,
  registry?: MeetingSpeakerRegistry | null
): string {
  if (result.segments.length === 0) {
    return result.fullText || "(empty transcript)";
  }

  // For LLM consumption, include speaker labels inline. The label
  // resolution mirrors `formatTranscriptMarkdown`: prefer the
  // registry's display label (so renames are reflected in the LLM's
  // view of the transcript), fall back to the legacy enum for
  // pre-migration meetings that haven't synthesized a registry yet.
  //
  // The skip-on-unknown behavior is preserved — segments labeled
  // "unknown" via the legacy enum (and segments whose registry
  // entry is intentionally absent) get no inline prefix so the LLM
  // sees them as continuous narration rather than misattributing
  // them.
  return result.segments
    .map((seg) => {
      const label = resolveLlmLabel(seg, registry);
      return label ? `[${label}] ${seg.text}` : seg.text;
    })
    .join("\n");
}

function resolveLlmLabel(
  seg: TranscriptSegment,
  registry: MeetingSpeakerRegistry | null | undefined
): string | null {
  if (registry) {
    const entry = registry.speakers[seg.speakerId];
    if (entry) return entry.label;
  }
  // Legacy fallback for un-migrated meetings: derive from the
  // deprecated speaker enum, matching the original behavior of
  // skipping the label for "unknown".
  if (seg.speaker === "me" || seg.speaker === "others") return seg.speaker;
  return null;
}
