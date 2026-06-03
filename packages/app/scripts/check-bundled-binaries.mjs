import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "..", "..");

const requiredBinaries = [
  // NOTE: ollama is no longer bundled. It's installed at runtime by the
  // setup wizard via main/installers/ollama.ts. The wizard fetches a
  // pinned ollama-darwin.tgz, verifies its SHA-256, and lands the
  // binary in `<userData>/bin/ollama`. See docs/data-directory.md.
  {
    name: "audiotee",
    file: path.join(repoRoot, "node_modules", "audiotee", "bin", "audiotee"),
    setup:
      "Install the audiotee npm package (`npm install`) so the binary at node_modules/audiotee/bin/audiotee exists. electron-builder copies it to Contents/MacOS/audiotee; the afterSign hook re-signs it with com.apple.security.inherit so it shares the parent app's TCC responsibility (without this, system audio capture silently records zeros).",
  },
  {
    name: "audiotee-inherit entitlements",
    file: path.join(appRoot, "resources", "audiotee-inherit.entitlements"),
    setup:
      "The entitlements plist lives at packages/app/resources/audiotee-inherit.entitlements. It should be checked into git.",
  },
  {
    name: "mic-capture",
    file: path.join(appRoot, "resources", "bin", "mic-capture"),
    setup:
      "The native microphone capture helper is built from packages/app/native/mic-capture.swift. Run `npm run build:mic-capture` (or a full `npm run build`) before packaging. Without it the engine falls back to ffmpeg's AVFoundation demuxer, which drops ~10–12% of samples on USB mics.",
  },
  {
    name: "parakeet-fluid",
    file: path.join(appRoot, "resources", "bin", "parakeet-fluid"),
    // The Swift helper must be arm64 — FluidAudio is Apple-Silicon-only.
    // Validate the actual Mach-O arch so a stale/wrong binary doesn't
    // sneak through. The build script skips on non-arm64 hosts, so
    // packaging *must* happen on an arm64 host until distribution adds
    // a hosted-ASR fallback for Intel users.
    expectMachOArch: "arm64",
    setup:
      "The Swift CLI that wraps FluidAudio's Parakeet ASR + diarization is built from packages/parakeet-fluid/ (SwiftPM package). Run `npm run build:parakeet-fluid` (or a full `npm run build`) before packaging. Apple Silicon only — packaging must run on an arm64 host. The build script will skip on non-arm64 hosts (no binary produced); this check then fails with this message rather than producing a broken bundle.",
  },
  {
    name: "ffmpeg",
    file: path.join(appRoot, "resources", "bin", "ffmpeg"),
    // Bundled arm64 GPL build (osxexperts.net). Validate the arch so a
    // wrong-arch copy can't ship. Fetched + hash-verified by
    // fetch-ffmpeg.mjs; missing here means that step didn't run (it
    // precedes check:bundle in package:mac / package:mac:sign).
    expectMachOArch: "arm64",
    setup:
      "ffmpeg is now bundled (not downloaded at first run). Run `npm run fetch:ffmpeg` before packaging — it downloads the pinned arm64 build from osxexperts.net, verifies its SHA-256, and stages it in resources/bin/. GPL-3.0; see assets/THIRD_PARTY_LICENSES.md for the notice + source offer.",
  },
  {
    name: "ffprobe",
    file: path.join(appRoot, "resources", "bin", "ffprobe"),
    expectMachOArch: "arm64",
    setup:
      "ffprobe is bundled alongside ffmpeg (the engine uses it for duration / stream probing). Run `npm run fetch:ffmpeg` before packaging — it stages both. GPL-3.0; see assets/THIRD_PARTY_LICENSES.md.",
  },
  {
    name: "mcp-server bundle",
    file: path.join(repoRoot, "packages", "mcp-server", "dist", "packaged", "server.js"),
    setup:
      "Run `npm run build:mcp --workspace @gistlist/app` (which runs `npm run build:packaged --workspace @gistlist/mcp-server`) to produce the bundled MCP server. Without it, the in-app 'Install Gistlist for Claude Desktop' button has nothing to point at.",
  },
  {
    name: "mcp-server better-sqlite3 addon",
    file: path.join(
      repoRoot,
      "packages",
      "mcp-server",
      "dist",
      "packaged",
      "node_modules",
      "better-sqlite3",
      "build",
      "Release",
      "better_sqlite3.node"
    ),
    setup:
      "Ensure `npm run rebuild:native --workspace @gistlist/app` has run against Electron's ABI, then re-run `npm run build:mcp` so the native addon is staged alongside the bundle.",
  },
];

const missing = [];

/**
 * Best-effort check: does `filePath` contain a Mach-O slice for the
 * requested arch? Returns:
 *   - true  → expected arch is present (pure-arch binary or universal containing it)
 *   - false → file is Mach-O but doesn't contain the expected arch
 *   - null  → couldn't probe (non-darwin host, file missing, file(1) errored)
 *
 * Used to catch a stale wrong-arch binary sneaking into the bundle.
 * A universal binary (arm64 + x86_64) satisfies *either* arm64 *or*
 * x86_64 expectations — we don't want to flag a universal binary as
 * a mismatch when one slice matches.
 */
function machOContainsArch(filePath, expectedArch) {
  if (process.platform !== "darwin") return null;
  try {
    const out = spawnSync("file", ["-b", filePath], { encoding: "utf8" });
    if (out.status !== 0) return null;
    const desc = out.stdout || "";
    // file(1)'s output for pure-arch:
    //   "Mach-O 64-bit executable arm64"
    // for universal:
    //   "Mach-O universal binary with 2 architectures: [arm64:Mach-O 64-bit executable arm64] [x86_64:Mach-O 64-bit executable x86_64]"
    // Either way, the arch token appears in the description. Anchoring on
    // word boundaries avoids spurious matches inside paths or filenames.
    const tokenPattern = new RegExp(`\\b${expectedArch}\\b`);
    if (!/Mach-O/.test(desc)) return null;
    return tokenPattern.test(desc);
  } catch {
    return null;
  }
}

for (const binary of requiredBinaries) {
  try {
    // Executables need X_OK; data files (entitlements plist, server.js bundle,
    // native addons loaded via dlopen) just need to exist and be readable.
    const needsExecute =
      !binary.name.endsWith("entitlements") &&
      !binary.file.endsWith(".js") &&
      !binary.file.endsWith(".node");
    const mode = needsExecute ? fs.constants.X_OK : fs.constants.R_OK;
    fs.accessSync(binary.file, mode);
  } catch {
    missing.push(binary);
    continue;
  }

  // Arch validation for binaries that declare an expected Mach-O arch.
  // Catches stale binaries left over from a previous host (e.g. someone
  // built parakeet-fluid on Apple Silicon, then ran packaging on an
  // x64 host with a cached resources/bin/ on disk).
  if (binary.expectMachOArch) {
    const contains = machOContainsArch(binary.file, binary.expectMachOArch);
    if (contains === false) {
      missing.push({
        name: `${binary.name} (arch mismatch)`,
        file: binary.file,
        setup:
          `Binary at ${binary.file} does not contain expected Mach-O arch '${binary.expectMachOArch}'. ` +
          `Delete the stale binary and re-run \`npm run build\` on a host whose arch matches the expected arch. ` +
          `Original setup notes: ${binary.setup}`,
      });
    }
    // contains === null means we couldn't probe (non-darwin host or
    // file(1) errored). On macOS that's unexpected; on Linux CI we
    // skip the arch check entirely and rely on the existing file
    // presence check, which is fine — the actual packaging only ever
    // runs on darwin.
  }
}

// File-existence checks pass — now load-probe the staged better-sqlite3
// under `ELECTRON_RUN_AS_NODE=1`. The bare .node addon being readable
// doesn't prove it can be loaded by the JS wrapper the MCP server uses
// (e.g. after `npm test` rebuilds the addon for Node's ABI, the file is
// still readable but `require()` throws NODE_MODULE_VERSION).
if (missing.length === 0) {
  const pkgDir = path.join(
    repoRoot,
    "packages",
    "mcp-server",
    "dist",
    "packaged",
    "node_modules",
    "better-sqlite3"
  );
  const electronModule = await import("electron");
  const electronBin = electronModule.default;
  const probe = spawnSync(
    electronBin,
    [
      "-e",
      `try { const D = require(${JSON.stringify(pkgDir)}); new D(':memory:').close(); } ` +
        `catch (e) { console.error(e && e.message ? e.message : String(e)); process.exit(1); }`,
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
    }
  );
  if (probe.status !== 0) {
    const errOutput = (probe.stderr || probe.stdout || "(no output)").trim();
    missing.push({
      name: "mcp-server better-sqlite3 ABI load",
      file: pkgDir,
      setup:
        `Bundled better-sqlite3 fails to load under ELECTRON_RUN_AS_NODE=1 — most likely a NODE_MODULE_VERSION mismatch from a Node-ABI rebuild (e.g. after \`npm test\`). Run \`npm run rebuild:native --workspace @gistlist/app\` and then re-run \`npm run build:mcp\`. Underlying error:\n  ${errOutput}`,
    });
  }
}

if (missing.length > 0) {
  console.error("Bundled binary preflight failed.\n");
  for (const binary of missing) {
    console.error(`- Missing executable: ${binary.name}`);
    console.error(`  Expected at: ${binary.file}`);
    console.error(`  ${binary.setup}\n`);
  }
  process.exit(1);
}

console.log("Bundled binary preflight passed.");
