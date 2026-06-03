# Parakeet → FluidAudio migration — handoff to Jesse

This is the running list of things only you can do before the migration ships. Updated as the autonomous work proceeds.

## Blocked-on-you decisions

### ✅ RESOLVED — ffmpeg bundling (Tasks #15/#16): Option A (GPL), DONE

You chose Option A. Implemented + verified:
- `scripts/fetch-ffmpeg.mjs` downloads the pinned arm64 GPL ffmpeg+ffprobe (osxexperts 8.1), verifies the manifest SHA-256, stages them into `resources/bin/`. Idempotent (stamp file). Runs in `package:mac` / `package:mac:sign` before `check:bundle`.
- electron-builder bundles them via the existing `resources/bin` extraResources entry; they get Developer-ID + hardened-runtime signed on the same path as `mic-capture`/`parakeet-fluid` (validated by your notarization run — see below).
- Removed from the required wizard download path: the row stays but the bundled copy makes it auto-ready (0 bytes in the install total, never downloaded). Download machinery kept as a corrupt-bundle/repair fallback.
- GPL source offer added to `assets/THIRD_PARTY_LICENSES.md` §2 + §5. README updated. The arm64-only shipping target means we only bundle one arch.
- Verified: fetch downloads+hash-checks+stages; `check:bundle` arch-validates both; install-chain unit tests 31/0; focused Playwright 49/49.

**Still needs your notarization run** to confirm the bundled GPL binaries sign + notarize cleanly end-to-end (they're adhoc-signed pre-package; electron-builder re-signs). This is part of the existing `package:mac:sign` ME-TODO below — nothing ffmpeg-specific beyond running it.

**A latent bug surfaced + fixed while doing this:** the `install-chain.test.mjs` unit test "parakeet ready requires valid Python runtime" had been failing since Task #11 (the parakeet row no longer couples to Python under FluidAudio), but went unnoticed because `npm test` was blocked by the node-gyp/setuptools env issue. Rewrote it to assert the new Python-independent behavior + added a models-absent case. **This is a flag that the full `npm test` gate genuinely needs to run before merge** — fix the setuptools blocker (`/usr/bin/python3` has it; point node-gyp at it) and run it.

---

### (superseded) Which ffmpeg build to bundle (Task #15)

The original GitHub-issue reporter hit "Install failed [download]: aborted" on the current path where the wizard downloads ffmpeg from osxexperts.net. Bundling fixes that, but the choice of build is a licensing call. Three options:

**Option A — Bundle current osxexperts.net build (GPL-3).** It ships with x264/x265 enabled which makes the binary GPL-3, transitively making **any executable that distributes it alongside non-GPL code subject to GPL terms**. Implications for Gistlist:
- The app overall would need to ship under a GPL-compatible license, OR
- The ffmpeg binary needs to be a clearly-separated component the app calls via subprocess (which is what we do), AND
- We need to provide the ffmpeg source code (or written offer good for 3+ years) for the GPL'd portions, AND
- The about/NOTICE dialog needs to include GPL license text + attribution.

It's defensible but adds compliance burden every release. **Not my recommendation** unless you have a specific reason to need GPL-only codecs.

**Option B — Switch to LGPL build (RECOMMENDED).** [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds/releases) publishes LGPL-only builds for macOS arm64 (without x264/x265). Audit of Gistlist's ffmpeg usage shows we only need PCM/WAV/Opus/MP3/AAC/FLAC operations — all of which are available in LGPL builds. No functionality loss. LGPL is much friendlier:
- Just ship the LGPL ffmpeg source (or a link) + the LGPL license text
- No re-licensing of the app itself
- Cleanest path forward

**Option C — Keep downloading from a more reliable mirror with better error specificity.** Don't bundle at all. Adds the structured `DownloadError` discriminated union and ships an actionable error UI for the 5 specific failure kinds (network timeout, server 5xx, checksum mismatch, partial download, user cancel). Lower DMG size but doesn't fix the original user complaint as fundamentally — they'll still hit download failures on a flaky network.

**My recommendation: Option B.** Use BtbN's LGPL build. Update the manifest's source URL + checksum. Add the LGPL license + ffmpeg attribution to `assets/THIRD_PARTY_LICENSES.md`. Once you greenlight this, I'll implement.

**What I'll wait on:** your call between A, B, C. Reply "go with option B" (or equivalent) and I'll do the engineering — manifest update, license file additions, electron-builder packaging tweaks, smoke tests.

## Requires your credentials / hardware / accounts

### Cache-sharing verification (Task #22)
**Why I can't:** requires installing another FluidAudio-based app (Voice Ink, Spokenly, Slipbox, Whisper Mate, etc.) on your machine, transcribing something with it to populate the shared cache, then re-running our `parakeet-fluid models --check` to confirm we see the cached models.

**What to do:**
1. Install one of: [Voice Ink](https://github.com/Beingpax/VoiceInk), [Spokenly](https://spokenly.app), [Whisper Mate](https://apps.apple.com/app/whisper-mate/id6447742108), or any other FluidAudio-based app.
2. Have it transcribe a short clip to populate `~/Library/Application Support/FluidAudio/Models/`.
3. Delete Gistlist's locally-downloaded models (if any) so we test fresh: `rm -rf ~/Library/Application\ Support/FluidAudio/Models/parakeet-tdt-0.6b-v3-coreml`
4. Run `./packages/app/resources/bin/parakeet-fluid models --check --for batch`.
5. **Expected:** both models report `"present": true` without us downloading anything. That confirms the cache-sharing claim and we can keep "shared with other FluidAudio apps" in user-facing copy.

If it fails: revise the README and any marketing copy to drop the dedup claim, OR investigate why our helper doesn't see the other app's cache (likely a sandboxing or path-normalization issue).

### Notarization round-trip (#4 final audit)
**Why I can't:** requires your Apple Developer ID credentials and `xcrun notarytool` keychain profile setup.

**What to do:** Once everything else is merged-ready, run `npm run package:mac:sign --workspace @gistlist/app` end-to-end and confirm the resulting DMG opens on a clean Mac without Gatekeeper complaints. I'll have already audited the scripts to make sure the Swift binary is correctly bundled + signable; this just verifies the full pipeline.

### Live PCM tee spike (Task #18 — gates the live transcript feature)
**Why I can't:** the spike requires real-hardware audio capture to validate. Without testing on a real Mac with a real recording, I can't confirm any approach actually works without destabilizing the canonical recording path.

**What's already in place** (engineering-complete, blocked on this spike for end-to-end smoke):
- `parakeet-fluid stream` Swift subcommand (Task #19) reads raw 16 kHz mono Float32 PCM on stdin, emits NDJSON partials on stdout
- `recording:transcript-chunk` IPC channel + types + preload bridge + mock-api (Task #21)
- `LiveTranscriptInspector` component mounted in `MeetingWorkspaceView` (Task #20) — subscribes to the channel and renders accumulated partials
- `live-transcript-broker.ts` in main exposes `broadcastTranscriptChunk(event)` for the spike-result code to call

**What the spike must figure out:**

Today's capture pipeline:
```
audiotee (system) ─→ ffmpeg → system.wav
mic-capture (mic) ─→ ffmpeg → mic.wav
```

Needs to become:
```
audiotee (system) ─┬→ ffmpeg → system.wav
                   └→ parakeet-fluid stream (live partials)
mic-capture (mic) ─┬→ ffmpeg → mic.wav
                   └→ parakeet-fluid stream (live partials)
```

**Three options the plan proposed, ordered by my recommended preference:**

1. **Modify capture helpers to expose PCM stdout.** Both `audiotee` and `mic-capture` currently write WAV to a file path argument. Add an optional `--pcm-stdout` flag that emits raw Float32 PCM frames instead, then `recording.ts` runs:
   ```
   mic-capture --pcm-stdout | tee >(ffmpeg ... mic.wav) >(parakeet-fluid stream)
   ```
   **Risk:** modifying `mic-capture` is fine (we own the source). Modifying `audiotee` requires patching the npm binary — currently we already do that for the TCC-inherit entitlement (see `patch-audiotee.mjs`). Adding a `--pcm-stdout` patch escalates that pattern. Audit the audiotee source for stdout support first; might already exist.

2. **Add a parallel live-capture path.** Spawn a second mic-capture (or AVAudioEngine-in-Swift inside parakeet-fluid stream itself) for the live transcript. Risk: double TCC prompts on first launch (asks for mic access twice), possible drift between the two captures, two ffmpeg/audiotee processes competing for the same hardware. Avoid unless option 1 is genuinely impossible.

3. **ffmpeg-as-fan-out.** Use ffmpeg's `tee` muxer: capture goes through ffmpeg, which writes the WAV AND tees PCM to a FIFO/pipe parakeet-fluid stream reads from. Cleanest in theory but the plan explicitly warned about WAV-over-FIFO fragility ("the anti-pattern to avoid"). Worth re-checking if a `pipe:` with `-f s16le` or `-f f32le` is more stable than WAV — that would sidestep the WAV framing concern.

**Acceptance criteria for the spike:**
- Live transcript chunks appear in the UI within 1-2s of speech
- Canonical `mic.wav` and `system.wav` are byte-for-byte identical to today's recordings (no AEC/drift regression)
- TCC permission prompts only fire when expected (mic + system audio, not 2× of either)
- Helper crashes/OOMs don't kill the recording — `recording.ts` should detect helper exit and call `broadcastTranscriptChunk({kind: "ended", runFolder, reason})` so the UI downgrades to "live preview ended"
- Budget: ~1 day for the spike + 4-6 hours to wire the chosen approach into `recording.ts` + `processRun` cleanup

**If the spike says NO** (no approach works without destabilizing canonical recording): defer live transcription to a follow-up release. Engineering scaffolding is in place; revert by removing the `LiveTranscriptInspector` mount in `MeetingWorkspaceView` and the broker is unused. The migration ships without live transcript and that's OK — it was always the "lowest priority feature" per the original plan.

### Real Zoom/Meet meeting smoke
**Why I can't:** requires you to actually be on a real video call with multiple remote participants while recording. Synthetic test audio (`say` + ffmpeg) can't exercise the full mic + system + AEC + dedup pipeline together.

**What to do:** After my final test gate passes, record one real meeting (Zoom or Meet, at least 2 remote participants, ~10 min). Verify:
- Mic-side gets "Me" label
- System-side gets `Speaker A` / `Speaker B` from diarization
- Summary prompt's output references you by your `user_name`
- transcript.json sidecar is populated alongside transcript.md
- No regression in echo/dedup quality vs. pre-migration

## Things I deferred with reasoning

### Wizard UX redesign pieces (Task #11)
**What I did:** Removed the dead Python venv install pipeline (250 LOC IPC handler in `app/main/ipc.ts`, 370 LOC `engine/src/core/setup-asr.ts`, the CLI command rewired to spawn `parakeet-fluid models --download`, the `api.setupAsr` IPC surface removed). The wizard now routes through `api.parakeetFluidEnsureModels()` end-to-end.

**What I deferred and why:**

1. **"Local LLM truly skippable" + "embed model truly deferred to first-use".** The plan called for a structurally different wizard flow where these steps are explicitly optional rather than part of a required chain. The current chain logic in `packages/app/renderer/src/components/wizard/installChain.mjs` includes them when `enableSemanticSearch` / `llmProvider === "ollama"` is set, which is the user's choice — so it's already opt-in via the dropdown selections. **The plan's stronger ask** (a "Skip — I'll set this up later" button mid-chain) is a UX restructure that would touch the entire chain hook + state machine. Worth doing but not a correctness gate. **Estimated:** 4-6 hours of focused UX work.

2. **Structured `DownloadError` type with discriminated union** (`user_cancel | network_timeout | server_error | checksum_mismatch | partial_download`). The current `DepsInstallResult.error` is a freeform string with `failedPhase`. Restructuring the installer protocol to emit structured errors requires updating: `packages/app/main/installers/install-tool.ts`, the IPC wire format, the wizard chain hook, and the Settings modal. **Estimated:** 3-4 hours, all engineering. **Why I didn't do it:** the existing string + phase is functionally adequate; the structured type is polish. Defer to a follow-up PR.

3. **Polished "Repair local transcription" surface in Settings.** The wizard now has a migration-status hint banner (added earlier); the equivalent in Settings would be a dedicated repair card with the same structured states. The current Settings modal is functional but isn't the "repair flow" the plan envisioned. **Estimated:** 2-3 hours of renderer work.

4. **Rename `SetupAsrModal` and related symbols.** The component is now FluidAudio-flavored but keeps its legacy name. Cosmetic — defer to a cleanup PR.

### TranscriptView rename UI polish (Task #9)
**What I did:** Wired the end-to-end rename + "set as me" affordances. Engine: `renameSpeaker()` + `setUserSpeaker()` in `transcript-sidecar.ts` that mutate the registry and re-render `transcript.md` (preserving any pending external edits per sticky-preservation). IPC: 3 new handlers (`transcript-sidecar:read` / `:rename-speaker` / `:set-user-speaker`) gated by `resolveRunFolderPath` for AGENTS.md scoped-FS compliance. UI: hover-revealed rename input + "set as me" link on each speaker heading; "you" indicator when isUser is set.

**What I deferred and why:**

1. **Per-speaker color picker.** The current implementation hashes the label into a 6-color palette. A picker that lets the user assign specific colors per speaker would need a color-input UI component + persistence of color choices in the registry. Plausible but UX-heavy. **Estimated:** 2-3 hours including a small color-picker dropdown.

2. **Merge / split speakers.** Useful when diarization fragments one speaker into multiple IDs or vice versa. Would need a select-multiple-then-merge UI in the heading area + an engine helper that rewrites segments to point at a single target speakerId. **Estimated:** 4-6 hours, design-heavy.

3. **Inline transcript text edits.** The plan envisioned letting the user correct transcription errors directly in the meeting view. Would need to add a new mutation path (mutate `segments[i].text` in the sidecar, re-render markdown) plus per-line edit controls. Out of scope for the migration — this is a separate "transcript editing" feature. **Estimated:** 8-12 hours minimum.

4. **Undo/redo for renames.** Currently a rename is committed immediately and there's no UI to undo it (the user has to type the old name again). Adding undo requires snapshotting the registry to a history stack. Defer to a cleanup PR. **Estimated:** 2 hours.

5. **Ambiguous-label disambiguation UI.** When two speakers share the same display label (rare — registry doesn't enforce uniqueness), my implementation disables rename + set-as-me for that label rather than letting the user pick which one. Better UX: a small picker. **Estimated:** 1-2 hours.

## Open follow-ups (out of scope for this migration)

### Prune better-sqlite3 build artifacts from the DMG
The audit (#14) identified that `node_modules/better-sqlite3` ships its full `build/`, `deps/`, and 4-prebuild-ABI `prebuilds/` directories into the production bundle (29 MB unbundled / ~7 MB compressed in the DMG). Only `lib/**` + `build/Release/better_sqlite3.node` is actually loaded at runtime. Pruning would require adding negation patterns to `build.files` in `packages/app/package.json` — something like:

```json
"files": [
  "dist/**/*",
  "package.json",
  "!**/node_modules/better-sqlite3/{deps,src,docs}/**",
  "!**/node_modules/better-sqlite3/build/!(Release)/**",
  "!**/node_modules/better-sqlite3/build/Release/!(better_sqlite3.node)",
  "!**/node_modules/better-sqlite3/prebuilds/**"
]
```

I didn't make this change in the migration PR because electron-builder's pattern matching has known gotchas around `!` patterns + ordering, and the failure mode (silent runtime breakage on first SQLite call) is exactly the kind of regression that needs its own focused test cycle. Worth doing as a separate "DMG size reduction" PR with full end-to-end smoke including the meeting-index pipeline.

## Installer-size audit findings (Task #14) — informs your ffmpeg bundling call

The existing release at `packages/app/release/Gistlist-arm64.dmg` is **143 MB** (the plan's "~480 MB" estimate was wrong by 3×). Breakdown of the unpacked app bundle:

| Chunk | Size | Notes |
|---|---|---|
| `Frameworks/Electron Framework.framework` | 260 MB | Chromium + V8 + Electron runtime. Unprunable. |
| `Resources/app.asar` | 121 MB | JS bundle (engine, ASR adapters, LLM clients, etc). |
| `Resources/app.asar.unpacked/node_modules/better-sqlite3` | 29 MB | **Significant prunable** — see below. |
| `Resources/app.asar.unpacked/node_modules/audiotee` | 668 KB | Bundled npm helper. Unprunable. |
| `Resources/app.asar.unpacked/node_modules/@gistlist` | 300 KB | Engine dist. |
| `Resources/bin/mic-capture` | 224 KB | Swift helper. |
| `Resources/bin/parakeet-fluid` | (not yet in this release) | +6.5 MB once bundled. |

**Prunable inside `better-sqlite3` (29 MB unpacked, ~7 MB compressed):**
- 4 ABI prebuilds for Node 22/24/Electron N-1/Electron N (1.9 MB each, 7.3 MB total) — only the Electron-matching one is loaded at runtime. **Savings: ~5.5 MB unbundled / ~1.5 MB DMG.**
- `build/` (12 MB) — node-gyp intermediates, source files, the compiled `.node` is the only piece needed at runtime. **Savings: ~10 MB unbundled / ~3 MB DMG.**
- `deps/` (9.7 MB) — sqlite C source vendored for the build. Not needed at runtime. **Savings: ~9 MB unbundled / ~2.5 MB DMG.**
- **Total prunable: ~25 MB unbundled / ~7 MB DMG** by tightening the electron-builder `asarUnpack` patterns to exclude `prebuilds`, `build`, and `deps` from the bundle.

**Projected post-migration DMG sizes:**
- Today: 143 MB
- + parakeet-fluid helper: 149 MB
- + ffmpeg + ffprobe (compressed): 200-230 MB
- + parakeet-fluid + ffmpeg − sqlite prune: **~175-200 MB** depending on ffmpeg build choice

**Recommendation:** bundle ffmpeg AND tighten the sqlite asarUnpack patterns in the same PR. The combined DMG is well under 250 MB — comparable to other Mac apps in the meeting-notes space (Otter, Granola, etc).

The pruning fix lives in `packages/app/package.json`'s `build.asarUnpack` array. Today it has overly-broad patterns like `**/node_modules/sqlite-vec*/**` that catch the build artifacts. Need to switch to `lib/binding/**` / `build/Release/*.node` style narrow patterns.

## Cross-repo docs to sync (gistlist/web)

The Astro Starlight docs at `/Users/jessevaughan/Projects/gistlist/web/src/content/docs/docs/` are the user-facing docs. AGENTS.md requires syncing these in the same release. I'll prepare the diffs in this worktree's `docs/plans/cross-repo-docs-diffs.md` so you can apply them manually (or open a paired PR in the gistlist repo).

Pages to update:
- `providers.md` — Parakeet now FluidAudio-backed, no Python venv
- `setup-wizard.md` — install steps changed
- `meetings/files-on-disk.md` — new `transcript.json` sidecar
- `meetings/audio-storage.md` — no behavior change but reference the new cache location

## Done before stopping

Completed autonomously this round (in addition to the foundation from prior rounds):

- **#11 Wizard rewrite (substantive engineering)** — deleted the dead Python venv install pipeline: 250 LOC IPC handler in `app/main/ipc.ts`, 370 LOC `engine/src/core/setup-asr.ts`, CLI's `setup-asr` command rewired to spawn `parakeet-fluid models --download`, the `api.setupAsr` IPC surface removed. UX redesign pieces (true skip-optional flow, structured DownloadError type, polished repair card) deferred to follow-up PRs with time estimates.
- **#9 TranscriptView rename UI** — wired end-to-end. Engine helpers (`renameSpeaker`, `setUserSpeaker`) + 3 IPC handlers (`transcript-sidecar:read|rename-speaker|set-user-speaker`) + preload bridges + shared DTOs + UI surface in TranscriptView (inline rename, "set as me" link, "you" indicator). Polish items (color picker, merge/split, undo, ambiguous-label disambiguation) deferred.
- **#14 Installer-size audit** — DMG is 143 MB (much less than the 480 MB the plan estimated). Better-sqlite3 ships 29 MB of build artifacts (4 ABI prebuilds, source `deps/`, full `build/`) when only 1.9 MB is needed at runtime — ~7 MB DMG compression-delta is recoverable via tightened asarUnpack patterns. Logged as a separate follow-up under "Open follow-ups".
- **#19 Streaming Swift subcommand** — `parakeet-fluid stream` implemented using FluidAudio's `StreamingModelVariant.parakeetEou160ms`. Reads raw 16 kHz mono Float32 PCM on stdin, emits NDJSON `{ready|partial|final}` on stdout. Configurable via `--chunk` flag.
- **#21 `recording:transcript-chunk` IPC channel** — `RecordingTranscriptChunk` discriminated union in shared/ipc.ts, preload bridge, mock-api entry, `live-transcript-broker.ts` helper in main for the PCM tee infrastructure to call.
- **#20 In-recording transcript inspector UI** — `LiveTranscriptInspector` component subscribes to the IPC, accumulates partials, renders the quiet-collapsed / expanded design from the plan. Mounted in `MeetingWorkspaceView` gated on `isRecording`. Functional once #18 wires the data flow.
- **#23 README + cross-repo docs** — README's transcription section rewritten for the FluidAudio era (bundled helper, model weights only, Apple Silicon + macOS 14+). Cross-repo docs diffs (providers.md, setup-wizard.md, meetings/files-on-disk.md) written to `docs/plans/cross-repo-docs-diffs.md` as actionable patches for the sibling `gistlist/web` repo.
- **#4 Build/sign integration final audit** — packaging scripts all clean. Swift helper goes through electron-builder's default deep-signing (same path as mic-capture); no special after-sign handling needed. Notarization round-trip requires your Apple credentials (logged above).
- **#15 GPL license review** — three options written up with pros/cons (GPL osxexperts current build, LGPL BtbN build, keep downloading with better errors). My recommendation: option B (LGPL). Awaiting your decision.
- **#16 ffmpeg bundling** — engineering plan ready; gated on your #15 call. Implementation is ~2-3 hours of mechanical work once you choose a build.

**Test status as of final commit:**
- Engine unit tests: 102 pass / 1 skipped / 0 fail
- Focused Playwright (SetupWizard + Settings): 49/49 pass
- All 4 app builds clean (engine, main, preload, renderer)
- End-to-end real FluidAudio transcription: produces correct text with source/speakerId/legacy speaker fields populated correctly (smoke-tested earlier rounds)

**What's left for you (summary of ME-TODOs above):**
1. **License decision (#15)** — pick option A / B / C. I recommend B.
2. **Live PCM tee spike (#18)** — hardware-validation; gates live transcript end-to-end.
3. **Cache-sharing verification (#22)** — install another FluidAudio app + verify our helper sees its cache.
4. **Real Zoom/Meet meeting smoke** — full-pipeline validation on real recording.
5. **Notarization round-trip** — `npm run package:mac:sign` with your credentials.
6. **Cross-repo docs sync** — apply the diffs from `docs/plans/cross-repo-docs-diffs.md` to the `gistlist/web` repo.

**Reviewer cleanup pass (post-handoff, before PR split) — DONE:**
1. **Live transcript gated off.** `LIVE_TRANSCRIPT_ENABLED = false` flag in `MeetingWorkspaceView.tsx` — the `LiveTranscriptInspector` is no longer mounted, so the "enable live transcript" dead affordance doesn't ship. Follow-up PR flips the flag once the PCM tee lands.
2. **Rename external-edit resolution UX.** Added `transcript-sidecar:resolve-external-edit` IPC + preload bridge + shared type. TranscriptView now shows a banner when `externalEditDetectedAt` is set, explaining that renames won't re-render the markdown until the user picks "Discard my edits & re-render" or "Keep my edits". Closes the "rename appears broken" gap.
3. **Cleanup ordering hardened.** `cleanupAfterFirstSuccess` now writes the validation marker LAST (after venv deletion + config flip), only when all steps succeeded. A crash before the marker re-runs the whole idempotent sequence next time — closes the "marker-first orphans the venv" hole the reviewer flagged.
4. **CLI `init` no longer offers parakeet-mlx.** Prompt + normalization default to `parakeet-fluid` (matching `DEFAULT_CONFIG`). A stored `parakeet-mlx` from a pre-migration config is still accepted (engine routes it through), but it's not a fresh choice.
5. **`setup-asr --force` removed.** The flag deleted shared FluidAudio cache dirs, which could break other FluidAudio apps. Dropped entirely — the helper's `models --download` is idempotent, so a plain re-run is the correct repair behavior.

All five verified: engine 102 tests pass, 49/49 focused Playwright pass, all builds (engine/main/preload/renderer/cli) clean.

**Recommended next move when you come back:**
1. Snapshot was taken before manual smoke earlier (`~/.gistlist/parakeet-venv.preserved` etc.). Still good — no destructive operations ran in your absence.
2. Run `npm run dev:app` to manual-smoke the rename UI (the biggest new user-visible piece this round).
3. Make the #15 license call so #16 unblocks.
4. Commit + split into the 5-PR plan from earlier.
