#!/usr/bin/env node
// Build the `parakeet-fluid` helper binary from the SwiftPM package
// at packages/parakeet-fluid.
//
// Output path: `resources/bin/parakeet-fluid` (picked up by
// electron-builder's extraResources, resolved at runtime via
// `app/main/parakeet-fluid-binary.ts`).
//
// Unlike `build-mic-capture.mjs`, this binary is **arm64-only**.
// FluidAudio targets the Apple Neural Engine and ships CoreML model
// bundles; there is no usable x86_64 path. Intel users get a graceful
// "your hardware doesn't support local transcription" state from the
// preflight subcommand at runtime — not a crash.
//
// Skips silently on non-macOS so CI can build the rest of the app on
// Linux without failing here.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "..", "..");
const pkgDir = path.join(repoRoot, "packages", "parakeet-fluid");
const builtBin = path.join(pkgDir, ".build", "release", "parakeet-fluid");
const outDir = path.join(appRoot, "resources", "bin");
const outBin = path.join(outDir, "parakeet-fluid");

if (process.platform !== "darwin") {
  console.log(
    `[build-parakeet-fluid] skipped (platform=${process.platform}, macOS-only)`
  );
  process.exit(0);
}

if (process.arch !== "arm64") {
  // We could cross-compile from an Intel host in principle, but the
  // toolchain story is murky and we don't have CI coverage for it.
  // Be explicit: skip the build here, and let `npm run check:bundle`
  // catch the missing binary downstream so packaging fails loudly
  // with a clear message rather than producing a broken DMG.
  //
  // The packaged app is arm64-only for the FluidAudio era — Intel
  // users would have no local ASR path anyway. Build the .app on an
  // Apple Silicon host.
  console.log(
    `[build-parakeet-fluid] skipped (host arch=${process.arch}, requires arm64 to build)`
  );
  console.log(
    `[build-parakeet-fluid] check:bundle will fail downstream if you try to package without this binary.`
  );
  process.exit(0);
}

if (!fs.existsSync(path.join(pkgDir, "Package.swift"))) {
  console.error(
    `[build-parakeet-fluid] missing SwiftPM package at: ${pkgDir}`
  );
  process.exit(1);
}

// `-c release` for size and speed; arm64 explicitly to match the bundle
// architecture even when the host is universal.
const args = ["build", "-c", "release", "--arch", "arm64"];

console.log(`[build-parakeet-fluid] swift ${args.join(" ")}`);
const res = spawnSync("swift", args, {
  cwd: pkgDir,
  stdio: "inherit",
});
if (res.status !== 0) {
  console.error(`[build-parakeet-fluid] swift build failed (status=${res.status})`);
  process.exit(res.status ?? 1);
}

if (!fs.existsSync(builtBin)) {
  console.error(
    `[build-parakeet-fluid] expected output not found: ${builtBin}`
  );
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(builtBin, outBin);
fs.chmodSync(outBin, 0o755);

// Quick smoke: the binary should at minimum print its version without
// crashing. Catches the case where swift build succeeded but the
// runtime linker can't find FluidAudio at load time (mis-pinned dep,
// missing rpath, etc.).
const smoke = spawnSync(outBin, ["--version"], { encoding: "utf8" });
if (smoke.status !== 0) {
  console.error(
    `[build-parakeet-fluid] smoke test failed: --version exited ${smoke.status}`
  );
  if (smoke.stderr) console.error(smoke.stderr);
  process.exit(1);
}

const size = fs.statSync(outBin).size;
console.log(
  `[build-parakeet-fluid] built ${outBin} (${(size / 1024).toFixed(0)} KB, arm64)`
);
