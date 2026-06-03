import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  writeTranscriptSidecar,
  readTranscriptSidecar,
  regenerateMarkdownFromSidecar,
  resolveExternalEdit,
} from "../dist/core/transcript-sidecar.js";

function mkTempRunFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gistlist-sidecar-test-"));
  return dir;
}

const sampleResult = {
  segments: [
    {
      start_ms: 0,
      end_ms: 5000,
      text: "Hello everyone.",
      source: "mic",
      speakerId: "mic_default",
      speaker: "me",
    },
    {
      start_ms: 5000,
      end_ms: 12000,
      text: "Good morning.",
      source: "system",
      speakerId: "sys_default",
      speaker: "others",
    },
  ],
  fullText: "Hello everyone. Good morning.",
  provider: "parakeet-fluid",
  durationMs: 1234,
};

test("writeTranscriptSidecar: first write produces both files", () => {
  const dir = mkTempRunFolder();
  try {
    const result = writeTranscriptSidecar(dir, sampleResult);
    assert.equal(result.markdownWritten, true);
    assert.equal(result.reason, "fresh-or-clean");
    assert.ok(fs.existsSync(path.join(dir, "transcript.md")));
    assert.ok(fs.existsSync(path.join(dir, "transcript.json")));

    const sidecar = JSON.parse(
      fs.readFileSync(path.join(dir, "transcript.json"), "utf-8")
    );
    assert.equal(sidecar.schema, 1);
    assert.equal(sidecar.segments.length, 2);
    assert.equal(sidecar.speakerRegistry.schema, 1);
    assert.ok(sidecar.transcriptMdSha256);
    assert.equal(sidecar.provider, "parakeet-fluid");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTranscriptSidecar: second write with unchanged markdown overwrites cleanly", () => {
  const dir = mkTempRunFolder();
  try {
    writeTranscriptSidecar(dir, sampleResult);
    const newResult = {
      ...sampleResult,
      segments: [
        ...sampleResult.segments,
        {
          start_ms: 12000,
          end_ms: 15000,
          text: "Let's begin.",
          source: "mic",
          speakerId: "mic_default",
          speaker: "me",
        },
      ],
    };
    const result = writeTranscriptSidecar(dir, newResult);
    assert.equal(result.markdownWritten, true);
    assert.equal(result.reason, "fresh-or-clean");

    const md = fs.readFileSync(path.join(dir, "transcript.md"), "utf-8");
    assert.ok(md.includes("Let's begin."));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTranscriptSidecar: detects external edit and preserves user content", () => {
  const dir = mkTempRunFolder();
  try {
    // First write — engine owns the file.
    writeTranscriptSidecar(dir, sampleResult);
    const mdPath = path.join(dir, "transcript.md");

    // Simulate the user editing the file in Obsidian.
    const userEdit = "### Me\n\n`00:00` HELLO MY FRIENDS (edited by user)\n";
    fs.writeFileSync(mdPath, userEdit, "utf-8");

    // Re-write with new segments — the engine should NOT overwrite
    // the user's version. It should detect the mismatch and preserve
    // the edit.
    const newResult = {
      ...sampleResult,
      segments: sampleResult.segments.map((s) =>
        s.speaker === "me" ? { ...s, text: "Different text from ASR" } : s
      ),
    };
    const result = writeTranscriptSidecar(dir, newResult);
    assert.equal(result.markdownWritten, false);
    assert.equal(result.reason, "external-edit");

    const onDisk = fs.readFileSync(mdPath, "utf-8");
    assert.equal(onDisk, userEdit, "user's edit should be preserved verbatim");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTranscriptSidecar: external edit is STICKY across subsequent writes", () => {
  // The plan-mandated contract is "detect and skip until explicit
  // resolution." Earlier draft silently re-baselined to the user's
  // edit and then overwrote on the next call — that's the bug this
  // test pins against regression.
  const dir = mkTempRunFolder();
  try {
    writeTranscriptSidecar(dir, sampleResult);
    const mdPath = path.join(dir, "transcript.md");

    const userEdit = "### Me\n\n`00:00` user version\n";
    fs.writeFileSync(mdPath, userEdit, "utf-8");

    // First write after edit: preserved + sticky timestamp set.
    const r1 = writeTranscriptSidecar(dir, sampleResult);
    assert.equal(r1.markdownWritten, false);
    assert.equal(r1.reason, "external-edit");
    let onDisk = fs.readFileSync(mdPath, "utf-8");
    assert.equal(onDisk, userEdit);

    // Second write: still preserved. This is the regression guard.
    const r2 = writeTranscriptSidecar(dir, sampleResult);
    assert.equal(r2.markdownWritten, false);
    assert.equal(r2.reason, "external-edit");
    onDisk = fs.readFileSync(mdPath, "utf-8");
    assert.equal(onDisk, userEdit, "user's edit must survive subsequent writes");

    // Third write: still preserved. Sticky means sticky.
    const r3 = writeTranscriptSidecar(dir, sampleResult);
    assert.equal(r3.markdownWritten, false);
    assert.equal(r3.reason, "external-edit");
    onDisk = fs.readFileSync(mdPath, "utf-8");
    assert.equal(onDisk, userEdit);

    // The sidecar records the timestamp + the PINNED baseline (NOT
    // the user's edit hash), so the engine still knows "this is no
    // longer the file we wrote".
    const sidecar = JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf-8"));
    assert.ok(sidecar.externalEditDetectedAt);
    assert.notEqual(
      sidecar.transcriptMdSha256,
      null,
      "baseline must be the engine's last-written hash, not user content"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveExternalEdit(discard): drops user edits, re-renders, clears flag", () => {
  const dir = mkTempRunFolder();
  try {
    writeTranscriptSidecar(dir, sampleResult);
    const mdPath = path.join(dir, "transcript.md");

    fs.writeFileSync(mdPath, "user override", "utf-8");
    writeTranscriptSidecar(dir, sampleResult); // detect + preserve

    const resolved = resolveExternalEdit(dir, "discard");
    assert.ok(resolved);
    assert.equal(resolved.externalEditDetectedAt, null);

    const onDisk = fs.readFileSync(mdPath, "utf-8");
    assert.ok(onDisk.includes("Hello everyone."), "should be re-rendered from canonical segments");
    assert.ok(!onDisk.includes("user override"));

    // Next write proceeds normally (no longer flagged).
    const r = writeTranscriptSidecar(dir, sampleResult);
    assert.equal(r.markdownWritten, true);
    assert.equal(r.reason, "fresh-or-clean");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveExternalEdit(accept): adopts user content as baseline, clears flag", () => {
  const dir = mkTempRunFolder();
  try {
    writeTranscriptSidecar(dir, sampleResult);
    const mdPath = path.join(dir, "transcript.md");

    const userEdit = "user version that I want to keep";
    fs.writeFileSync(mdPath, userEdit, "utf-8");
    writeTranscriptSidecar(dir, sampleResult); // detect + preserve

    const resolved = resolveExternalEdit(dir, "accept");
    assert.ok(resolved);
    assert.equal(resolved.externalEditDetectedAt, null);

    // User content untouched immediately after accept.
    assert.equal(fs.readFileSync(mdPath, "utf-8"), userEdit);

    // Next engine write CAN overwrite now (user accepted that risk).
    const r = writeTranscriptSidecar(dir, sampleResult);
    assert.equal(r.markdownWritten, true);
    assert.equal(r.reason, "fresh-or-clean");
    const after = fs.readFileSync(mdPath, "utf-8");
    assert.ok(after.includes("Hello everyone."));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readTranscriptSidecar: returns null when no transcript files exist", () => {
  const dir = mkTempRunFolder();
  try {
    const result = readTranscriptSidecar(dir);
    assert.equal(result, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readTranscriptSidecar: synthesizes from legacy transcript.md when no JSON exists", () => {
  const dir = mkTempRunFolder();
  try {
    // Simulate a pre-migration meeting: only transcript.md exists.
    const legacyMd =
      "### Me\n\n`00:00` Hello there.\n\n`00:05` Anyone joining?\n\n" +
      "### Others\n\n`00:10` Yes, just got on.\n";
    fs.writeFileSync(path.join(dir, "transcript.md"), legacyMd, "utf-8");

    const result = readTranscriptSidecar(dir);
    assert.ok(result, "should synthesize a sidecar from legacy md");
    assert.equal(result.schema, 1);
    assert.ok(result.segments.length >= 3);
    assert.equal(result.provider, "legacy-markdown");
    assert.ok(result.speakerRegistry);
    // Every segment must have the new shape after synthesis.
    for (const seg of result.segments) {
      assert.ok(["mic", "system", "import"].includes(seg.source));
      assert.ok(typeof seg.speakerId === "string");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("regenerateMarkdownFromSidecar: no-op when no sidecar exists", () => {
  const dir = mkTempRunFolder();
  try {
    const result = regenerateMarkdownFromSidecar(dir);
    assert.equal(result.markdownWritten, false);
    assert.equal(result.reason, "fresh-or-clean");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
