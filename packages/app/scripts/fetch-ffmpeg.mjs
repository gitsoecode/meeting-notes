#!/usr/bin/env node
// Fetch the pinned arm64 ffmpeg + ffprobe binaries and stage them into
// resources/bin/ so electron-builder bundles them inside the .app
// (Contents/Resources/bin/) via the existing extraResources entry.
//
// WHY BUNDLE (vs. download at first run):
//   The setup wizard previously downloaded ffmpeg/ffprobe from
//   osxexperts.net on first launch. A user hit "Install failed
//   [download]: aborted" on a flaky network — onboarding shouldn't
//   depend on a runtime download for a binary we can ship. Bundling
//   removes that failure mode entirely.
//
// LICENSE (GPL-3.0):
//   These osxexperts builds are configured `--enable-gpl
//   --enable-libx264 --enable-libx265`, so they're GPL-3.0. Gistlist
//   spawns ffmpeg as a separate CLI subprocess (no linking), so this
//   is "mere aggregation" — GPL copyleft does not extend to the
//   FSL-1.1-ALv2 app source. Distribution obligation: ship the GPL
//   license text + a corresponding-source offer (see
//   assets/THIRD_PARTY_LICENSES.md). The binaries are unmodified
//   upstream ffmpeg 8.1, so the source pointer is ffmpeg.org's 8.1 tag.
//
// ARCH: arm64 only. Gistlist ships an arm64-only artifact
//   (Gistlist-arm64.dmg). The non-arm64 manifest entries + the wizard
//   download path are KEPT as a fallback for any non-shipped arch, but
//   the common path never needs them now.
//
// The pinned (url, sha256) tuples below MUST stay in sync with
// packages/app/main/installers/manifest.ts (the canonical pinned
// source, guarded by verify-manifest.mjs). They change ~yearly on an
// ffmpeg version bump.
//
// Skips on non-darwin / non-arm64 hosts and when the staged binaries
// already match the pinned build (stamp file), so rebuilds are fast.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const outDir = path.join(appRoot, "resources", "bin");
const stampPath = path.join(outDir, ".ffmpeg-fetch-stamp");

// Keep in sync with packages/app/main/installers/manifest.ts (arm64).
const PINNED = [
  {
    name: "ffmpeg",
    url: "https://www.osxexperts.net/ffmpeg81arm.zip",
    zipSha256: "ebb82529562b71170807bbc6b0e7eb4f0b13af8cbb0e085bb9e8f6fe709598ad",
    memberInZip: "ffmpeg",
  },
  {
    name: "ffprobe",
    url: "https://www.osxexperts.net/ffprobe81arm.zip",
    zipSha256: "a6640a77d38a6f0527c5b597e599cb36a3427a6931444ed80bc62542421950a1",
    memberInZip: "ffprobe",
  },
];

if (process.platform !== "darwin") {
  console.log(`[fetch-ffmpeg] skipped (platform=${process.platform}, macOS-only)`);
  process.exit(0);
}
if (process.arch !== "arm64") {
  console.log(
    `[fetch-ffmpeg] skipped (host arch=${process.arch}; we bundle arm64 only — package on an arm64 host)`
  );
  process.exit(0);
}

// Stamp short-circuit: if both binaries exist + run, and the stamp
// records the same pinned hashes, nothing to do.
const stampValue = PINNED.map((p) => `${p.name}:${p.zipSha256}`).join("\n");
if (
  fs.existsSync(stampPath) &&
  fs.readFileSync(stampPath, "utf8").trim() === stampValue &&
  PINNED.every((p) => isRunnable(path.join(outDir, p.name)))
) {
  console.log("[fetch-ffmpeg] up to date (stamp matches, binaries runnable)");
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });

for (const entry of PINNED) {
  console.log(`[fetch-ffmpeg] fetching ${entry.name} from ${entry.url}`);
  const tmpZip = path.join(os.tmpdir(), `gistlist-${entry.name}-${process.pid}.zip`);
  const tmpExtract = path.join(os.tmpdir(), `gistlist-${entry.name}-${process.pid}-x`);
  try {
    await downloadToFile(entry.url, tmpZip);

    // Verify the ZIP hash against the manifest pin BEFORE extracting —
    // matches download.ts's order (hash the archive, then unzip).
    const actual = sha256OfFile(tmpZip);
    if (actual.toLowerCase() !== entry.zipSha256.toLowerCase()) {
      console.error(
        `[fetch-ffmpeg] SHA-256 mismatch for ${entry.name}:\n` +
          `  expected ${entry.zipSha256}\n  got      ${actual}\n` +
          `  Refusing to bundle unverified bytes. If osxexperts re-published, ` +
          `update the pin in manifest.ts AND this script together.`
      );
      process.exit(1);
    }

    fs.rmSync(tmpExtract, { recursive: true, force: true });
    fs.mkdirSync(tmpExtract, { recursive: true });
    // -o overwrite, -q quiet. macOS ships /usr/bin/unzip.
    const unzip = spawnSync("unzip", ["-oq", tmpZip, "-d", tmpExtract], {
      stdio: "inherit",
    });
    if (unzip.status !== 0) {
      console.error(`[fetch-ffmpeg] unzip failed for ${entry.name}`);
      process.exit(unzip.status ?? 1);
    }

    const member = path.join(tmpExtract, entry.memberInZip);
    if (!fs.existsSync(member)) {
      console.error(
        `[fetch-ffmpeg] member '${entry.memberInZip}' not found in ${entry.name} archive`
      );
      process.exit(1);
    }
    const dest = path.join(outDir, entry.name);
    fs.copyFileSync(member, dest);
    fs.chmodSync(dest, 0o755);

    if (!isRunnable(dest)) {
      console.error(
        `[fetch-ffmpeg] staged ${entry.name} does not run (${dest} -version failed)`
      );
      process.exit(1);
    }
    const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(0);
    console.log(`[fetch-ffmpeg] staged ${dest} (${sizeMb} MB, arm64, GPL-3.0)`);
  } finally {
    try { fs.rmSync(tmpZip, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpExtract, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

fs.writeFileSync(stampPath, `${stampValue}\n`, "utf8");
console.log("[fetch-ffmpeg] done — ffmpeg + ffprobe staged in resources/bin/");

/* ------------------------------------------------------------------ */

async function downloadToFile(url, dest) {
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`[fetch-ffmpeg] download failed: ${res.status} ${res.statusText} for ${url}`);
    process.exit(1);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
}

function sha256OfFile(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function isRunnable(binPath) {
  if (!fs.existsSync(binPath)) return false;
  const res = spawnSync(binPath, ["-version"], { encoding: "utf8", timeout: 5000 });
  return res.status === 0;
}
