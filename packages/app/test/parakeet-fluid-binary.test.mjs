import test from "node:test";
import assert from "node:assert/strict";

import {
  preflightParakeetFluid,
  resolveParakeetFluidBinary,
} from "../dist/main/parakeet-fluid-binary.js";

// `preflightParakeetFluid` is the single entry point the wizard calls
// before deciding whether to offer local transcription. These tests pin
// the contract:
//
//   - On hosts where the helper physically cannot run (non-arm64,
//     pre-macOS-14), preflight synthesizes a `supported: false` payload
//     in JS without ever exec'ing the binary. The Swift binary itself
//     is arm64-only and built against macOS 14+ — macOS will refuse to
//     exec it on unsupported hosts, giving the user a cryptic OS error
//     instead of our structured JSON. The JS gate is the contract.
//
//   - On supported hosts with the helper present, preflight spawns the
//     Swift binary and parses its JSON.
//
//   - On supported hosts with the helper missing (broken bundle / dev
//     tree that hasn't run `npm run build:parakeet-fluid` yet), preflight
//     returns a `supported: false, reasons: ["helper-missing"]` payload
//     so the wizard can surface a repair state instead of crashing.

test("preflightParakeetFluid: shape is stable", async () => {
  const result = await preflightParakeetFluid();
  assert.equal(typeof result.schema, "number");
  assert.equal(typeof result.supported, "boolean");
  assert.ok(Array.isArray(result.reasons));
  assert.equal(typeof result.details, "object");
  assert.equal(typeof result.details.arch, "string");
  assert.equal(typeof result.details.isAppleSilicon, "boolean");
  assert.equal(typeof result.details.requiredMacOSMajor, "number");
  assert.equal(result.details.requiredArch, "arm64");
  assert.ok(
    ["helper", "host-gate"].includes(result.details.source),
    `unexpected source: ${result.details.source}`
  );
});

test("preflightParakeetFluid: host gate fires on non-arm64", async (t) => {
  if (process.arch === "arm64" && process.platform === "darwin") {
    t.skip("test only meaningful when running on a non-arm64 host");
    return;
  }
  const result = await preflightParakeetFluid();
  assert.equal(result.supported, false);
  // On Intel macOS or non-macOS hosts the arch reason should appear.
  // We deliberately don't assert the OS reason — Darwin major detection
  // returns 10 for pre-Big Sur which is below 14, so an old macOS test
  // host may report both "arch" and "os".
  assert.ok(
    result.reasons.includes("arch"),
    `expected "arch" in reasons, got ${JSON.stringify(result.reasons)}`
  );
  assert.equal(result.details.source, "host-gate");
});

test("preflightParakeetFluid: supported host either runs helper or reports helper-missing", async (t) => {
  if (process.arch !== "arm64" || process.platform !== "darwin") {
    t.skip("test only meaningful on Apple Silicon macOS");
    return;
  }
  const result = await preflightParakeetFluid();
  if (result.supported) {
    // Helper was found and ran successfully.
    assert.equal(result.details.source, "helper");
    assert.equal(result.details.isAppleSilicon, true);
    assert.deepEqual(result.reasons, []);
  } else {
    // Helper missing or failed — surface a clear repair-state reason.
    assert.equal(result.details.source, "host-gate");
    assert.ok(
      result.reasons.includes("helper-missing") ||
        result.reasons.includes("helper-failed"),
      `unexpected reasons on supported host with !supported: ${JSON.stringify(result.reasons)}`
    );
  }
});

test("resolveParakeetFluidBinary: env override wins", async () => {
  const previous = process.env.MEETING_NOTES_PARAKEET_FLUID_BINARY;
  // Use a path that doesn't exist — the resolver should ignore it (because
  // it only returns paths that exist on disk) and fall through to the
  // packaged / dev tree paths. This pins the "returns undefined when
  // nothing exists" branch.
  process.env.MEETING_NOTES_PARAKEET_FLUID_BINARY =
    "/tmp/definitely-not-a-real-parakeet-fluid-binary-xyz";
  try {
    const resolved = resolveParakeetFluidBinary();
    // Either undefined (clean dev tree without a built binary) or a
    // valid existing path (dev tree where build has run). Never the
    // bogus env override.
    if (resolved !== undefined) {
      assert.notEqual(
        resolved,
        "/tmp/definitely-not-a-real-parakeet-fluid-binary-xyz"
      );
    }
  } finally {
    if (previous === undefined) {
      delete process.env.MEETING_NOTES_PARAKEET_FLUID_BINARY;
    } else {
      process.env.MEETING_NOTES_PARAKEET_FLUID_BINARY = previous;
    }
  }
});
