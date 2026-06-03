import test from "node:test";
import assert from "node:assert/strict";
import {
  formatTranscriptMarkdown,
  buildSpeakerExcerpts,
  buildSpeakerExcerptsByRegistry,
  buildSpeakerInventory,
  buildTranscriptForLlm,
  dedupOverlappingSpeakers,
  findDuplicateSpeakerSegments,
  applyOthersOffset,
} from "../dist/core/transcript.js";

// ---- applyOthersOffset ----

test("applyOthersOffset: subtracts offset from segment times", () => {
  const segments = [
    { start_ms: 500, end_ms: 1500, text: "hi", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
    { start_ms: 2000, end_ms: 3500, text: "there", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
  ];
  const shifted = applyOthersOffset(segments, 400);
  assert.equal(shifted.length, 2);
  assert.equal(shifted[0].start_ms, 100);
  assert.equal(shifted[0].end_ms, 1100);
  assert.equal(shifted[1].start_ms, 1600);
  assert.equal(shifted[1].end_ms, 3100);
});

test("applyOthersOffset: clamps start at 0 for partially-precombined segments", () => {
  const segments = [
    { start_ms: 100, end_ms: 1500, text: "spanning start", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
  ];
  const shifted = applyOthersOffset(segments, 400);
  assert.equal(shifted.length, 1);
  assert.equal(shifted[0].start_ms, 0);
  assert.equal(shifted[0].end_ms, 1100);
});

test("applyOthersOffset: drops segments that end before combined.wav starts", () => {
  const segments = [
    { start_ms: 0, end_ms: 200, text: "before", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
    { start_ms: 500, end_ms: 1500, text: "after", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
  ];
  const shifted = applyOthersOffset(segments, 400);
  assert.equal(shifted.length, 1);
  assert.equal(shifted[0].text, "after");
  assert.equal(shifted[0].start_ms, 100);
});

test("applyOthersOffset: returns input unchanged when offset is 0", () => {
  const segments = [
    { start_ms: 500, end_ms: 1500, text: "hi", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
  ];
  const shifted = applyOthersOffset(segments, 0);
  assert.equal(shifted, segments);
});

test("applyOthersOffset: negative offset shifts segments later", () => {
  // If system actually started 200ms AFTER mic (rare), offsetMs is -200.
  // system-t=0 should map to combined-t=+200.
  const segments = [
    { start_ms: 0, end_ms: 1000, text: "late start", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
  ];
  const shifted = applyOthersOffset(segments, -200);
  assert.equal(shifted.length, 1);
  assert.equal(shifted[0].start_ms, 200);
  assert.equal(shifted[0].end_ms, 1200);
});

// ---- formatTranscriptMarkdown ----

test("formatTranscriptMarkdown: formats segments with timestamps and speaker headers", () => {
  const result = {
    segments: [
      { start_ms: 0, end_ms: 5000, text: "Hello everyone.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
      { start_ms: 5000, end_ms: 12000, text: "Good morning.", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 15000, end_ms: 20000, text: "Let's begin.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 20000,
  };
  const md = formatTranscriptMarkdown(result);
  assert.ok(md.includes("### Me"), "should include Me header");
  assert.ok(md.includes("### Others"), "should include Others header");
  assert.ok(md.includes("`00:00`"), "should format 0ms as 00:00");
  assert.ok(md.includes("`00:05`"), "should format 5000ms as 00:05");
  assert.ok(md.includes("`00:15`"), "should format 15000ms as 00:15");
  assert.ok(md.includes("Hello everyone."));
  assert.ok(md.includes("Good morning."));
  assert.ok(md.includes("Let's begin."));
});

test("formatTranscriptMarkdown: returns fullText when no segments", () => {
  const result = {
    segments: [],
    fullText: "Raw text fallback",
    provider: "test",
    durationMs: 5000,
  };
  assert.equal(formatTranscriptMarkdown(result), "Raw text fallback");
});

test("formatTranscriptMarkdown: returns placeholder when no segments and no fullText", () => {
  const result = {
    segments: [],
    fullText: "",
    provider: "test",
    durationMs: 0,
  };
  assert.equal(formatTranscriptMarkdown(result), "(empty transcript)");
});

test("formatTranscriptMarkdown: unknown speaker does not produce a header", () => {
  const result = {
    segments: [
      { start_ms: 0, end_ms: 3000, text: "First line.", source: "import", speakerId: "import_default", source: "import", speakerId: "import_default", speaker: "unknown" },
      { start_ms: 3000, end_ms: 6000, text: "Second line.", source: "import", speakerId: "import_default", source: "import", speakerId: "import_default", speaker: "unknown" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 6000,
  };
  const md = formatTranscriptMarkdown(result);
  assert.ok(!md.includes("### Unknown"), "unknown speaker should not produce a header");
  assert.ok(md.includes("First line."));
  assert.ok(md.includes("Second line."));
});

test("formatTranscriptMarkdown: handles large timestamps correctly", () => {
  const result = {
    segments: [
      { start_ms: 3723000, end_ms: 3730000, text: "Over an hour in.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 3730000,
  };
  const md = formatTranscriptMarkdown(result);
  // 3723s = 62 minutes, 3 seconds
  assert.ok(md.includes("`62:03`"), "should handle timestamps over 60 minutes");
});

// ---- buildSpeakerExcerpts ----

test("buildSpeakerExcerpts: filters by speaker", () => {
  const result = {
    segments: [
      { start_ms: 0, end_ms: 3000, text: "I said this.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
      { start_ms: 3000, end_ms: 6000, text: "They said this.", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 6000, end_ms: 9000, text: "I also said this.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 9000,
  };
  const me = buildSpeakerExcerpts(result, "me");
  assert.ok(me.includes("I said this."));
  assert.ok(me.includes("I also said this."));
  assert.ok(!me.includes("They said this."));

  const others = buildSpeakerExcerpts(result, "others");
  assert.ok(others.includes("They said this."));
  assert.ok(!others.includes("I said this."));
});

test("buildSpeakerExcerpts: returns empty string when no segments match", () => {
  const result = {
    segments: [
      { start_ms: 0, end_ms: 3000, text: "Only me.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 3000,
  };
  assert.equal(buildSpeakerExcerpts(result, "others"), "");
});

// ---- buildTranscriptForLlm ----

test("buildTranscriptForLlm: includes speaker labels inline", () => {
  const result = {
    segments: [
      { start_ms: 0, end_ms: 3000, text: "Hello.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
      { start_ms: 3000, end_ms: 6000, text: "Hi.", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 6000, end_ms: 9000, text: "Unlabeled.", source: "import", speakerId: "import_default", source: "import", speakerId: "import_default", speaker: "unknown" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 9000,
  };
  const llm = buildTranscriptForLlm(result);
  assert.ok(llm.includes("[me] Hello."), "should prefix with [me]");
  assert.ok(llm.includes("[others] Hi."), "should prefix with [others]");
  assert.ok(llm.includes("Unlabeled."), "unknown should be present");
  assert.ok(!llm.includes("[unknown]"), "unknown should not get a label prefix");
});

test("buildTranscriptForLlm: falls back to fullText when no segments", () => {
  const result = {
    segments: [],
    fullText: "Raw fallback for LLM",
    provider: "test",
    durationMs: 5000,
  };
  assert.equal(buildTranscriptForLlm(result), "Raw fallback for LLM");
});

// ---- dedupOverlappingSpeakers ----

test("dedupOverlappingSpeakers: drops me-segment that near-matches a concurrent others segment", () => {
  const result = {
    segments: [
      { start_ms: 1000, end_ms: 4000, text: "We should ship the feature next week.", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      // Mic re-captured the speaker almost verbatim, slightly offset.
      { start_ms: 1100, end_ms: 4100, text: "we should ship the feature next week", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
      { start_ms: 5000, end_ms: 7000, text: "Sounds good to me.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 7000,
  };
  const deduped = dedupOverlappingSpeakers(result);
  const meTexts = deduped.segments.filter((s) => s.speaker === "me").map((s) => s.text);
  assert.deepEqual(meTexts, ["Sounds good to me."], "bled me-segment should be dropped");
  assert.equal(deduped.segments.length, 2);
});

test("dedupOverlappingSpeakers: keeps me-segment when texts differ despite overlap", () => {
  const result = {
    segments: [
      { start_ms: 1000, end_ms: 4000, text: "We should ship the feature next week.", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 1500, end_ms: 3500, text: "I disagree, that seems too fast.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 4000,
  };
  const deduped = dedupOverlappingSpeakers(result);
  assert.equal(deduped.segments.length, 2, "different text at same time should not be dropped");
});

test("dedupOverlappingSpeakers: keeps non-overlapping identical text", () => {
  const result = {
    segments: [
      { start_ms: 0, end_ms: 2000, text: "Let's get started on the plan.", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      // Identical phrase but >> tolerance later; speakers happened to echo.
      { start_ms: 30000, end_ms: 32000, text: "Let's get started on the plan.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 32000,
  };
  const deduped = dedupOverlappingSpeakers(result);
  assert.equal(deduped.segments.length, 2, "non-overlapping duplicates should be preserved");
});

test("dedupOverlappingSpeakers: keeps short fillers even when overlapping", () => {
  const result = {
    segments: [
      { start_ms: 1000, end_ms: 1500, text: "yeah", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 1100, end_ms: 1600, text: "yeah", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 2000,
  };
  const candidates = findDuplicateSpeakerSegments(result);
  assert.equal(candidates.length, 0, "short fillers should not become duplicate candidates");
  const deduped = dedupOverlappingSpeakers(result);
  assert.equal(deduped.segments.length, 2, "short fillers below min-length should not be dedup'd");
});

test("dedupOverlappingSpeakers: no-op when no others segments", () => {
  const result = {
    segments: [
      { start_ms: 0, end_ms: 3000, text: "Solo thinking aloud here.", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "Solo thinking aloud here.",
    provider: "test",
    durationMs: 3000,
  };
  const deduped = dedupOverlappingSpeakers(result);
  assert.equal(deduped, result, "should return the same object when nothing to compare against");
});

test("dedupOverlappingSpeakers: drops me segment contained in nearby multi-segment others window", () => {
  const result = {
    segments: [
      { start_ms: 1000, end_ms: 2200, text: "I think we should", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 2300, end_ms: 4200, text: "ship the feature next week", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 1600, end_ms: 3900, text: "we should ship the feature next week", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 5000,
  };
  const candidates = findDuplicateSpeakerSegments(result);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].reason, "token-overlap");
  const deduped = dedupOverlappingSpeakers(result);
  assert.equal(deduped.segments.filter((s) => s.speaker === "me").length, 0);
});

test("dedupOverlappingSpeakers: handles symmetric containment when me has extra words", () => {
  const result = {
    segments: [
      { start_ms: 1000, end_ms: 3500, text: "ship the feature next week", source: "system", speakerId: "sys_default", source: "system", speakerId: "sys_default", speaker: "others" },
      { start_ms: 900, end_ms: 3800, text: "I think we should ship the feature next week", source: "mic", speakerId: "mic_default", source: "mic", speakerId: "mic_default", speaker: "me" },
    ],
    fullText: "",
    provider: "test",
    durationMs: 5000,
  };
  const candidates = findDuplicateSpeakerSegments(result);
  assert.equal(candidates.length, 1);
  const deduped = dedupOverlappingSpeakers(result);
  assert.equal(deduped.segments.length, 1);
  assert.equal(deduped.segments[0].speaker, "others");
});

// ---- registry-aware excerpt helpers ----

const diarizedResult = {
  segments: [
    { start_ms: 0, end_ms: 2000, text: "Welcome everyone.", source: "mic", speakerId: "mic_spk_1", speaker: "me" },
    { start_ms: 2000, end_ms: 4000, text: "Glad to be here.", source: "system", speakerId: "sys_spk_1", speaker: "others" },
    { start_ms: 4000, end_ms: 6000, text: "Same. What's the agenda?", source: "system", speakerId: "sys_spk_2", speaker: "others" },
    { start_ms: 6000, end_ms: 8000, text: "Let's start with status.", source: "mic", speakerId: "mic_spk_1", speaker: "me" },
  ],
  fullText: "",
  provider: "test",
  durationMs: 8000,
};

const registryWithUser = {
  schema: 1,
  speakers: {
    "mic_spk_1": { label: "Me", isUser: true },
    "sys_spk_1": { label: "Jane" },
    "sys_spk_2": { label: "Speaker B" },
  },
};

const registryWithoutUser = {
  schema: 1,
  speakers: {
    "mic_spk_1": { label: "Speaker A" },
    "sys_spk_1": { label: "Speaker B" },
    "sys_spk_2": { label: "Speaker C" },
  },
};

test("buildSpeakerExcerptsByRegistry: pickUser:true returns only isUser segments", () => {
  const out = buildSpeakerExcerptsByRegistry(diarizedResult, registryWithUser, true);
  assert.equal(out, "Welcome everyone.\nLet's start with status.");
});

test("buildSpeakerExcerptsByRegistry: pickUser:false returns everyone else", () => {
  const out = buildSpeakerExcerptsByRegistry(diarizedResult, registryWithUser, false);
  assert.equal(out, "Glad to be here.\nSame. What's the agenda?");
});

test("buildSpeakerExcerptsByRegistry: pickUser:true returns empty when no user identified", () => {
  const out = buildSpeakerExcerptsByRegistry(diarizedResult, registryWithoutUser, true);
  assert.equal(out, "");
});

test("buildSpeakerInventory: lists speakers with user identified", () => {
  const out = buildSpeakerInventory(diarizedResult, registryWithUser, "Alex");
  assert.ok(out.startsWith("This meeting has 3 speakers:"));
  assert.ok(out.includes('"Me" (Alex — the user)'));
  assert.ok(out.includes('"Jane"'));
  assert.ok(out.includes('"Speaker B"'));
});

test("buildSpeakerInventory: emits explicit no-user-identified message", () => {
  const out = buildSpeakerInventory(diarizedResult, registryWithoutUser, "Alex");
  assert.ok(out.includes("This meeting has 3 speakers"));
  assert.ok(out.includes("None has been identified as Alex"));
  assert.ok(out.includes("Speaker A"));
  assert.ok(out.includes("Speaker B"));
  assert.ok(out.includes("Speaker C"));
  // Must explicitly tell the LLM not to assume the user wasn't there.
  assert.ok(out.includes("Treat all speakers as participants"));
});

test("buildSpeakerInventory: returns empty string when no segments", () => {
  const empty = {
    segments: [],
    fullText: "",
    provider: "test",
    durationMs: 0,
  };
  assert.equal(buildSpeakerInventory(empty, registryWithUser, "Alex"), "");
});
