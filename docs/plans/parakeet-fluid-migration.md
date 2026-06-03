# Migrate Parakeet → FluidAudio (hard cutover)

## Context

A user opened an issue asking us to move Parakeet inference to [FluidAudio](https://github.com/FluidInference/FluidAudio) — a Swift/CoreML library used by 40+ shipping Mac apps for the same family of models. FluidAudio's actual cache location is `~/Library/Application Support/FluidAudio/Models/` (confirmed by inspecting `MLModelConfigurationUtils.defaultModelsDirectory` in the FluidAudio source — it uses `FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!`). On non-sandboxed apps that resolves to the user's `~/Library/Application Support/`, shared across every FluidAudio-based app the user has installed. On sandboxed apps the same call returns the per-app container path, so the cache is NOT shared.

Gistlist is non-sandboxed ([packages/app/resources/entitlements/mac.plist](packages/app/resources/entitlements/mac.plist) — hardened runtime only, no `com.apple.security.app-sandbox`), so we're eligible for the shared cache. Still worth verifying end-to-end with another FluidAudio-based app (Task #22) before promising the dedup benefit in user-facing copy.

The motivation is broader than cache dedup:
- The current `mlx-audio` install chain is the most fragile part of onboarding (Python download → venv build → pip install → smoke test that secretly downloads 600 MB of weights). It needs to die.
- A user has already reported wizard failure at the **ffmpeg/ffprobe download** step (`Install failed [download]: aborted`). Network-fetched binaries during onboarding are a reliability liability regardless of which ASR backend we use.
- Real diarization (FluidAudio ships offline and streaming diarization pipelines) lets us properly handle imported audio, mic-only multi-person meetings, and >2 remote speakers — all degraded today.
- FluidAudio's streaming ASR lets us show a provisional live transcript during recording (zero in-recording transcript surface exists today).

**This is a hard migration with no fallback.** FluidAudio is the only local ASR path going forward. Internal sequencing during implementation is fine; we ship one release with the full swap, the wizard UX overhaul, and ffmpeg bundling. Diarization and live transcript can land in the same release or follow immediately — both depend on the same Swift helper.

## What changes for the user

| Area | Today | After |
|---|---|---|
| **Onboarding** | Forced through every model download (~6.5 GB cumulative if everything is picked). Failure at `ffmpeg + ffprobe [download]: aborted` reported. Parakeet install is a 4-step chain that fails opaquely. | Minimal required setup: recording/transcription essentials only. Local LLM and embed model are explicitly deferred/skippable. ffmpeg/ffprobe bundled in the app — no download step. Parakeet step is a single explicit weight download with progress + retry. |
| **First-launch upgrade (existing users)** | n/a | App preflights the FluidAudio helper, hardware/OS, and model availability before touching the old venv. Old `~/.gistlist/parakeet-venv` + app-managed Python only deleted **after** FluidAudio is confirmed working. |
| **Transcription speed/quality** | MLX → GPU, batch only, 30-min wall-clock timeout, English-only (Parakeet TDT v2). | CoreML → ANE (typically faster, lower power). No single-call timeout. Parakeet TDT **v3** — same family, adds **European multilingual** (Italian, Spanish, French, German, Portuguese, Dutch, etc.). Japanese and Chinese are *separate* FluidAudio model paths and are out of scope for this migration. |
| **Speaker labels — recorded Zoom/Meet meetings** | Mic = "me", all remote speakers collapsed to "others", fuzzy dedup catches AEC bleed. | Mic stays as the user's track. System-audio remote speakers get diarized into anonymous `Speaker 1`, `Speaker 2`, … which the user can rename. Dedup still runs across sources. |
| **Speaker labels — imported audio** | Single label `"unknown"` — wall of unattributed text. | Real diarization output: `Speaker 1..N`. User can assign one of them as themselves and rename others. |
| **Speaker labels — mic-only in-person** | Single label `"me"` regardless of how many people are in the room. | Diarization on mic: `Speaker 1`, `Speaker 2`, … The app does **not** auto-assign anyone as "Me" (loudest ≠ user). User picks. |
| **In-recording UI** | Timer + meeting title. Zero way to check what's been transcribed during a meeting. | The transcription section is available during recording (collapsed, quiet). User can open it to search/scroll back through what's been said so far. Final transcript still produced by higher-quality batch ASR + offline diarization after stop. |
| **App disk footprint after install** | ~330 MB of Python + venv overhead beyond what's strictly needed. | Python + venv gone. App bundle gains a small Swift binary (~10 MB) + bundled ffmpeg + ffprobe (each ~52 MB unzipped on arm64; ~100 MB installed; DMG compression-delta to be measured, probably ~50–80 MB). Parakeet weights (~600 MB) live in FluidAudio's shared model cache and — pending verification — can be shared with other FluidAudio apps the user has installed. |
| **Failure modes** | `aborted`, `Install failed`, generic ASR errors after install. | Setup-time failures preflighted: unsupported OS/hardware, missing models, helper binary missing or unsigned, checksum/network/server errors with specific UI affordances. Runtime failures (corrupted cache, CoreML compile failure, bad audio file, helper crash, OOM) are still possible but get structured error states with retry / re-download / contact-support actions rather than opaque "ASR failed" toasts. Guarantee is: known setup failures are caught early; runtime failures are repairable, not mysterious. |

---

## Scope of work

### 1. The Swift helper binary

New SwiftPM package `packages/parakeet-fluid/` producing a single CLI binary, bundled with the app the same way `audiotee` is at [packages/app/package.json:169-174](packages/app/package.json:169-174).

The helper needs to handle several distinct FluidAudio model paths — these are different models, not variants of one. Pin the FluidAudio model IDs in code during implementation; current docs list:

| Purpose | FluidAudio model | HF repo | When downloaded |
|---|---|---|---|
| Final/batch ASR | Parakeet TDT v3 | `FluidInference/parakeet-tdt-0.6b-v3-coreml` | Required setup |
| Final/batch diarization | FluidAudio offline diarization pipeline (verify exact API path during implementation; measure model size before claiming it's small) | `FluidInference/speaker-diarization-coreml` | Required setup |
| Live/streaming ASR | Parakeet EOU (low-latency streaming, *not* TDT v3) | `FluidInference/parakeet-realtime-eou-120m-coreml` | First-use of live transcription (deferred) |
| Live/streaming diarization (if a separate model is needed) | confirm during implementation | confirm during implementation | First-use of live transcription (deferred) |

Subcommands:

```
parakeet-fluid preflight
  → exits 0 if FluidAudio runtime is functional on this machine,
    non-zero with a structured JSON reason otherwise (os-version, arch, etc.)
  → also reports the FluidAudio-managed cache path so we don't hardcode it

parakeet-fluid models --check [--for batch|streaming|all]
  → reports which models are present in the FluidAudio-managed cache vs missing,
    emits the cache path and (if known) download URLs for the missing ones

parakeet-fluid models --download --model <id>
  → downloads a specific model, emits NDJSON progress: {bytes, total, eta_s}
  → retryable on failure; resume support depends on whether FluidAudio's
    download API exposes it. If not, retry restarts from zero — note this in the
    wizard UI ("retry will re-download") rather than promising resume.
    Adding our own resumable downloader is a possible follow-up if user reports
    show this matters in practice.

parakeet-fluid transcribe --mic <wav>? --system <wav>? --import <wav>?
                          --out <json> [--diarize <model>]
  → final-quality batch path. Uses Parakeet TDT v3 by default. Accepts
    any combination of --mic / --system / --import inputs; segments in the
    output JSON carry the source they came from. Diarization runs in the
    same process so output is temporally aligned with ASR.

    Timestamps in the output are local to each input track (zero-based from
    the start of that track). The engine applies the existing mic/system
    offset and segment-rebasing logic (process-run.ts:1244-1248, 1195-1284)
    to align tracks against the meeting's combined timeline. Do NOT delete
    the existing offset handling — Zoom/Meet transcripts drift without it.

    Speaker IDs are namespaced per source (mic_spk_1, sys_spk_1, import_spk_1)
    so the engine can apply the right defaults and avoid collisions.

    The output JSON shape extends what parakeet.ts:14-17 parses today with
    {source, speakerId} on each segment.

parakeet-fluid stream --pcm-stdin --out-stdout
  → uses the streaming-specific model (Parakeet EOU). Reads 16 kHz mono
    Float32 PCM frames on stdin, emits NDJSON partial+final segments on
    stdout. Used for the live transcript inspector only — provisional output.
  → fails gracefully (exits with a structured "model not downloaded" reason)
    if the streaming model hasn't been fetched yet.
```

The `preflight`, `models --check`, and `models --download` subcommands are what the wizard calls. The `transcribe` subcommand is what the engine calls post-recording. The `stream` subcommand is what the live UI uses during recording — and triggers a first-use download of the streaming model if not already present.

**Bundling**: builds via `swift build -c release --arch arm64` in CI, signed and notarized in the same pass as the rest of the app at `packages/app/scripts/notarize-release.mjs`. Per memory [feedback_review_existing_code.md], read `package-with-engine-staged.mjs`, `after-sign.mjs`, `notarize-release.mjs`, and `check-bundle.js` end-to-end before extending them. Per [feedback_review_before_build.md], do a reviewer-summary pass before the first signed/notarized build with the new binary attached.

### 2. The transcript data model

Today, [packages/engine/src/adapters/asr/provider.ts:1-6](packages/engine/src/adapters/asr/provider.ts:1-6):

```ts
export interface TranscriptSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  speaker: "me" | "others" | "unknown";  // single enum carries source + identity
}
```

**Do not** collapse this to `speaker: string`. Source identity is still needed for AEC, offset correction, dedup, and channel-aware processing. The mutable display label also should not be part of the canonical segment identity — diarization output is stable; aliases mutate.

**Canonical persisted segment shape:**

```ts
export interface TranscriptSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  source: "mic" | "system" | "import";  // where the audio came from — drives AEC/offset/dedup
  speakerId: string;                    // diarization-assigned, stable within a meeting
                                        // (namespaced per source: "mic_spk_1", "sys_spk_2")
}
```

`speakerLabel` does **not** live on the segment. It is derived at render/LLM time from a per-meeting **speaker registry**:

```ts
export interface MeetingSpeakerRegistry {
  // Keyed by speakerId (e.g. "mic_spk_1"). Auto-populated when diarization runs,
  // editable by the user via rename UI.
  [speakerId: string]: {
    label: string;       // user-facing display label, e.g. "Me", "Jane", "Speaker B"
    color?: string;      // optional per-speaker color, otherwise palette-hashed
    isUser?: boolean;    // exactly one speakerId across the meeting may have this true
  };
}
```

Renames update the registry, never the segments. That makes "undo rename" trivial, keeps diarization output stable, and gives a single source of truth for the LLM and the UI to query.

### The persisted transcript shape

Today `transcript.md` is the only persisted output — and it lives in the user's Obsidian vault. The vault location is product-critical: users open, search, wikilink, and read transcripts inside Obsidian. We cannot replace `transcript.md` with a JSON blob in the vault.

The right split is **two files in two locations**:

- **`transcript.json` — canonical, machine-readable, in app data** (e.g. under `~/.gistlist/runs/<run>/` alongside the WAVs, NOT in the vault). Holds segments (`source` + `speakerId` + text + timestamps), the meeting's `MeetingSpeakerRegistry`, and any other structured metadata (per-segment confidence, diarization model version, etc.). The single source of truth for the app. Never parsed back from markdown.
- **`transcript.md` — derived, human-readable, in the Obsidian vault.** Same vault location as today. Regenerated from `transcript.json` whenever the registry changes (rename a speaker → re-render markdown). Speaker headings render via the registry.

This avoids speaker rename, chat index, LLM excerpt extraction, old-meeting compatibility, and import all silently breaking on markdown parsing edge cases. It keeps the Obsidian experience intact. It also gives a clean place to store diarization metadata that markdown can't represent.

**Vault edits to `transcript.md`** — three behaviors are possible; pick one before implementation:

1. *One-way render*: any registry change overwrites `transcript.md` unconditionally. User edits lost. Simple, but surprising.
2. *Detect and skip*: hash the `transcript.md` we last wrote; if it's been edited externally, leave it alone on the next render and show a "your edits won't be picked up by the app" notice in the meeting view. **Recommended** — preserves user agency, never silently destroys vault content, doesn't reintroduce markdown parsing.
3. *Two-way sync*: parse user edits back into `transcript.json`. Reintroduces the markdown-parsing fragility this whole sidecar exists to avoid. Not recommended.

**Label allocator.** When diarization produces N speakers, the engine populates the registry with non-colliding default labels:

- `mic_spk_1` (or only mic speaker) when **1 mic speaker detected** → `{label: "Me", isUser: true}`. Matches today's behavior for the common Zoom/Meet case.
- `mic_spk_N` when **2+ mic speakers detected** → `{label: "Speaker A"}`, `{label: "Speaker B"}`, …. **No `isUser: true`** auto-assigned — the user picks via rename UI. Covers conference-table recordings.
- `sys_spk_N` → labels continue the alphabet from where mic left off (so a 1-mic + 3-system meeting renders as Me + Speaker A + Speaker B + Speaker C, *not* Me + Speaker 1 + Speaker 1 + Speaker 2).
- `import_spk_N` → same alphabetical allocator, no auto-`isUser`.

The alphabetical allocator is one implementation choice; the requirement is just that defaults across all sources in a single meeting don't collide.

### Backward-compat migration

On read, map old `speaker: "me" | "others" | "unknown"` enum segments to the new shape and synthesize a registry:

- `"me"` → `{source: "mic", speakerId: "legacy_me"}` + registry entry `legacy_me: {label: "Me", isUser: true}`
- `"others"` → `{source: "system", speakerId: "legacy_others"}` + registry entry `legacy_others: {label: "Others"}`
- `"unknown"` → `{source: "import", speakerId: "legacy_unknown"}` + registry entry `legacy_unknown: {label: "Unknown"}`

Old meetings get a `transcript.json` synthesized into app data on first load (cached after). The vault `transcript.md` stays exactly where it is, untouched, until the user does something that triggers a re-render (e.g. a speaker rename). New meetings write `transcript.json` into app data and `transcript.md` into the vault at the same time.

[`dedupOverlappingSpeakers()`](packages/engine/src/core/transcript.ts:24-128) — generalize to "drop `source: mic` segments that text-match nearby `source: system` segments" rather than the hardcoded enum check. Same algorithm, new signature.

### 3. The 9 builtin prompts

[packages/engine/src/defaults/prompts/](packages/engine/src/defaults/prompts/) — all reference `Me` and `Other` literally. `buildSpeakerExcerpts(result, "me" | "others")` at [process-run.ts:1500-1501](packages/engine/src/core/process-run.ts:1500-1501) is called per-prompt.

Update `buildSpeakerExcerpts` to query the speaker registry rather than hardcoded labels. Prompt templates get a small template helper:

- `{{user_excerpts}}` → segments whose `speakerId` resolves to a registry entry with `isUser: true`. Empty if no speaker is currently identified as the user.
- `{{other_excerpts}}` → all segments whose speaker is not the identified user.
- `{{all_speakers}}` → the registry as a list of `{speakerId, label}` pairs, suitable for injecting into the prompt as a speaker inventory.

**Edge case: no user identified.** This happens after diarized mic-only multi-speaker recordings and after imported audio, where the allocator doesn't auto-assign `isUser: true`. The prompt context must not imply zero participation by the user — instead, the template helper injects an explicit inventory like:

```
This meeting has 3 speakers (Speaker A, Speaker B, Speaker C).
None has been identified as {{user_name}}. Treat all speakers as participants
of unknown role unless the transcript makes it clear.
```

Without this, the LLM would happily generate "X discussed Y with Z" summaries that omit the user entirely, which is wrong when the user *is* in the recording but hasn't told us which speaker they are. Make this an explicit branch in the template helper, not an emergent behavior of empty-set substitution.

Already-personalized `{{user_name}}` (commit e9b2381 in recent history) keeps working — it just gets read alongside the speaker inventory.

### 4. Diarization choice

Run **FluidAudio's offline diarization** on the final batch transcribe call (the `OfflineDiarizerManager` API path, or whatever FluidAudio's current name is — verify during implementation; the underlying pipeline may be VBx-style or Pyannote-based, don't claim a specific upstream model without confirming). Best quality, no latency constraint. Measure the diarization model size during implementation rather than assuming it's negligible.

Live/streaming diarization runs inside `parakeet-fluid stream` for per-speaker color coding in the live transcript inspector. Final transcript ignores the streaming diarization output.

### 5. Live transcription path

Two consumers of the audio capture stream:

1. **ffmpeg** writes canonical WAV(s) to disk as today ([recording.ts:470-481](packages/app/main/recording.ts:470-481)). Unchanged. This is the source of truth for the final transcript.
2. **The Swift helper in `stream` mode** consumes raw Float32 PCM frames from the same capture source (mic and system separately or pre-mixed — TBD by hardware/AEC constraints). Emits NDJSON partial segments to its stdout. The main process forwards them on a new IPC channel `recording:transcript-chunk`.

**Capture plumbing — concrete spike required**. Today's pipeline is `audiotee` (system) + `micCaptureBinary` (mic) → ffmpeg → WAV. Both capture helpers are currently file-oriented: they write WAVs that ffmpeg consumes. "Tee PCM from capture binaries" is the right target, but reaching it requires one of:

- Modifying the existing mic/AudioTee helpers to expose a PCM stream on stdout (or a Unix socket) alongside the file output
- Adding a separate live-capture path that runs in parallel with the canonical file-based recording (risk: double TCC prompts, drift between tracks, two consumers of the same hardware)
- Refactoring ffmpeg into a PCM consumer it can fan-out from (e.g. ffmpeg reads stdin → writes WAV AND duplicates PCM to a side socket)

Pick the cleanest of these only after a focused implementation spike. Budget at least a day to prove the chosen approach works end-to-end with no audio drift, no double TCC prompts, and clean shutdown. **WAV-over-FIFO is the anti-pattern to avoid.** If the spike shows that live transcription would require a destabilizing refactor of the canonical recording path, defer live transcription to a follow-up release and ship Phase 1 (the ASR swap + diarization) without it. The structural value of the migration doesn't depend on shipping live transcription in the same release.

Renderer extends the existing transcription section in [packages/app/renderer/src/routes/MeetingWorkspaceView.tsx](packages/app/renderer/src/routes/MeetingWorkspaceView.tsx) to be present during recording (not just post-recording), subscribing to `recording:transcript-chunk` via the existing event subscription pattern at [MeetingShell.tsx:510-528](packages/app/renderer/src/routes/MeetingShell.tsx:510-528).

#### Live transcript inspector design (not a ribbon)

**The interaction model**: the live transcript is a *lookup tool the user opens when they need it*, not a stream that constantly demands attention. Use case: "What did Sarah say two minutes ago?" → user clicks into the transcription section → searches or scrolls → finds the line. Then closes it and goes back to taking notes.

**Unify with the post-recording transcript view.** The workspace already has a transcription section after recording. Surface that same section during recording too. One component, two content states (live/provisional vs. final). The user learns the interaction once.

**Placement.** Same physical slot in the meeting workspace as the existing post-recording transcript section — slot it in below or alongside the meeting prep pane, collapsed by default during recording. No new tabs, sidebars, or structural concepts.

**Two states, user-driven:**

- **Collapsed (default during recording).** A quiet section header — no motion, no animation. Example:

  ```
  ▸ Transcription · live · 47 segments
  ```

  The segment count updates as new content arrives, but it's just a number — no flash, no color change, no animation. The chevron and "live" word are the only signals that this section is active.

- **Expanded (user clicks).** Full transcript inspector:

  ```
  ▾ Transcription · live · 47 segments
  ┌────────────────────────────────────────────────────────────┐
  │ Live preview — final transcript ready when recording stops │   small muted banner
  ├────────────────────────────────────────────────────────────┤
  │ ⌕ Search…                                Speaker: All ▾    │   search + filter row
  ├────────────────────────────────────────────────────────────┤
  │  00:12:04   Me        Let's start with the migration plan…  │
  │  00:12:18   Speaker A I read v3 yesterday. The bundling…   │   scrollable list
  │  00:12:33   Speaker B Right, but how does that interact…   │
  │  00:12:47   Me        Good point — let me check transcript…│
  │  …                                                          │
  └────────────────────────────────────────────────────────────┘
  ```

  - **Search input** at the top: filters the list as the user types, highlights matches in segment text.
  - **Speaker filter**: dropdown populated from the meeting's speaker registry (grows as diarization finds new speakers). "All" by default. Clicking a single speaker filters to their lines only.
  - **Segment list**: scrollable. Each row shows timestamp + speaker label (in registry color) + text. No badges/pills — color and weight on the speaker label, not a chip.
  - **Auto-scroll only on first open.** When the user expands the section, it scrolls to the bottom (latest segment). Once they scroll anywhere, no more auto-scroll until the next time they re-open the section. The user is the driver.

**Style direction (per UI preferences — typography and color, minimize badges).**

- Speaker label: medium-weight, colored from the registry (`Me` defaults to a brand blue; auto-allocated speakers use the same palette the final transcript view uses).
- Timestamp: small, muted, monospaced.
- Segment text: regular body weight.
- No pills around speaker names. The colored text is the identity signal.
- Provisional segments (the most recent, still being refined by the streaming model) render at ~60 % opacity and fade to 100 % as they finalize. Subtle — not a primary visual; just a quiet cue.
- Provisional banner at the top: small, muted, single line. Goes away after recording stops.

**States the section header can be in:**

| Recording / model state | Section header |
|---|---|
| Not recording | `▸ Transcription` (final transcript, post-recording behavior — unchanged from today) |
| Recording, streaming model present, live enabled | `▸ Transcription · live · N segments` |
| Recording, streaming model present, live disabled in settings | `▸ Transcription · live disabled` (clicking expands to a small note + link to Settings) |
| Recording, streaming model not downloaded | `▸ Transcription · enable live transcript` (clicking expands to the download prompt) |
| Recording, streaming helper crashed mid-meeting | `▸ Transcription · live preview ended · N segments` — user can still expand to see what was captured |
| Post-recording, batch transcript still processing | `▸ Transcription · processing…` |
| Post-recording, batch transcript ready | `▸ Transcription · 134 segments` (provisional banner gone, search/filter operate on the final transcript) |

**What this design explicitly avoids:**

- No auto-scrolling new segments at the user while they read.
- No pulsing dots, breathing animations, or color-changing indicators.
- No persistent visual presence beyond the section header line.
- No notifications, flashing badges, or counters that animate.
- The header's segment count updates as a quiet number — no animation.

**Disabled / not-yet-downloaded state.** When the streaming model isn't on disk, the header reads `▸ Transcription · enable live transcript`. Clicking expands the section to show a small download prompt: "Enable live transcript so you can look back at the conversation during a meeting. (~XX MB)" with a download button. Once downloaded, normal behavior on the next recording. **Recording itself is never blocked** by the streaming model — only the in-meeting lookup is gated.

**Recording stop → final transcript transition.** When recording stops, the same section the user was reading from stays in place. The provisional banner disappears. The content swaps to the final batch transcript (with offline diarization) — segment counts and speaker labels may change slightly. No relocation, no popup, no jarring transition. The user can keep searching the same section, now with higher-quality content.

**Accessibility.**

- Color is never the only differentiator between speakers — the label text always says who's speaking.
- Speaker color contrast meets 4.5:1 against the section background.
- The section is a `<section>` with an accessible expand/collapse button. Standard keyboard navigation: Tab to focus, Space/Enter to toggle.
- The search input is a real `<input>`; standard text-input keyboard behavior. Cmd-F can be wired to focus it if the section is open.
- New segments do *not* announce via ARIA live region — that would be the "constant stream" anti-pattern we're explicitly avoiding. The segment count in the header updating is enough signal.

**Component composition (shadcn-leaning, per preferences).**

- Outer section: shadcn `Collapsible` or a custom expand/collapse pattern, matching whatever the existing post-recording transcript section uses for consistency.
- Search input: shadcn `Input` with a leading icon.
- Speaker filter: shadcn `Select` populated from the registry.
- Segment list: shadcn `ScrollArea` containing the rendered segments.
- No `Badge` for speakers — color + weight on the label text instead.

**Out of scope (defer to follow-ups):**

- In-section speaker rename during recording — diarization is still settling, names assigned now may attach to the wrong speakerIds after the final batch pass. Defer renames to the post-recording transcript view.
- Click-to-seek the recording during meeting — not meaningful while live. Post-recording, segments can scroll to the playback position if/when we add playback.

**Mockup-before-build.** Before writing the component, build the visual in [pencil](mcp__pencil) (or comparable design tool) and review — the collapsed state's restraint (no motion, no pulsing) and the expanded state's information density only become real once they're rendered. Worth a focused design pass before any TSX.


**Live transcript default state — recording must not depend on it.** Since the streaming model is deferred to first-use, a fresh-install user will start recording before any streaming model exists on disk. The transcription section's behavior across the relevant states is captured in the design table below; the key invariant is that **recording itself is fully functional in every state** — only the in-meeting transcript lookup is gated.

Failure of the streaming helper mid-recording (e.g. crash, OOM) puts the section header into the "live preview ended" state with the segments captured so far still readable. **Never** halt the recording because the streaming helper failed.

When recording stops, the live transcript is discarded. The final transcript is regenerated by `parakeet-fluid transcribe` running on the canonical WAVs with offline diarization.

### 6. Wizard UX overhaul

Today the wizard treats every model download as a required gate before the user can use the app. This is the user complaint we're addressing.

**New required setup** (the user cannot opt out of these, assuming local transcription is selected):

| Step | Footprint | Notes |
|---|---|---|
| Permissions (mic, system audio) | – | macOS prompt |
| FluidAudio helper preflight | 0 (bundled) | App bundle |
| Parakeet TDT v3 weights (final ASR) | ~600 MB | Into FluidAudio-managed cache. Prompted, not implicit. Progress + retry. |
| Offline diarization model | TBD — measure during implementation | Same flow as ASR weights. Skip only if user opts out of diarization (which we should support as an advanced setting). |

**Deferred steps** (offered but skippable, can be done later from Settings):

| Step | Footprint | When deferred to |
|---|---|---|
| Embedding model | ~274 MB | First time the user enables semantic search/indexing |
| Local LLM | 5+ GB | First time the user enables local summaries (default may be Claude API) |
| Ollama runtime | ~130 MB | Bundled with local LLM step — only installed if local LLM is selected |
| Live transcription models (Parakeet EOU + any streaming diarization) | TBD — measure | First time the user enables live transcript during recording. Surface the download in a clear "enable live transcript" prompt rather than hiding it. |

**Removed / bundled**:

| Item | Today | After |
|---|---|---|
| ffmpeg | Downloaded from osxexperts.net during wizard; reported user failure ("aborted") | **Bundled in the app**, signed, notarized. No wizard step. |
| ffprobe | Same as ffmpeg | Bundled. |
| Python 3.12.13 ~180 MB | Downloaded from python-build-standalone | **Removed entirely.** Not needed without mlx-audio. |
| mlx-audio venv ~150 MB | pip install during wizard | **Removed entirely.** |

ffmpeg and ffprobe stay in the product — they are still used for duration probing, normalization, drift correction, AEC/denoise, archive encoding, and combined playback mixing. The migration just moves them from "downloaded during wizard" to "bundled in the DMG".

**Two prerequisites before bundling ffmpeg/ffprobe** — both are gates on this part of the work, not just nice-to-haves:

1. **Installer-size audit (prerequisite, not "out of scope").** The current DMG is ~480 MB. ffmpeg + ffprobe add ~100 MB installed; the DMG download delta after compression will be smaller but probably in the 50–80 MB range. Before adding that, audit what's in the 480 MB. Probable suspects: Electron 41 runtime, debug symbols, unminified renderer assets, node_modules that weren't pruned in production builds. If something prunable accounts for a meaningful chunk, prune first. If the 480 MB is all legitimate, accept the size increase explicitly — the wizard-reliability win is worth it.
2. **License review.** The osxexperts.net builds are GPL. Bundling GPL binaries inside our DMG changes our release/licensing posture vs downloading them at install time (different distribution model, different obligations around source disclosure / license notices in the about box / etc). Do a license review before committing. If GPL bundling is a problem, alternative paths: switch to a more permissively-licensed ffmpeg build (LGPL or BSD-licensed forks exist for specific configurations), or keep downloading ffmpeg from a more reliable mirror with much better error specificity.

Generic installer/download machinery in [packages/app/main/installers/](packages/app/main/installers/) **stays** — Ollama, embed models, deferred local LLM, and repair flows all use it. We're removing ffmpeg/ffprobe from the required-wizard download path, not deleting the install framework.

**Error specificity** for any remaining download steps (Parakeet weights, embed model, local LLM):

```
type DownloadError =
  | { kind: "user_cancel" }
  | { kind: "network_timeout"; afterMs: number }
  | { kind: "server_error"; status: number; bodyExcerpt: string }
  | { kind: "checksum_mismatch"; expected: string; got: string }
  | { kind: "partial_download"; bytesReceived: number; expectedTotal: number; retryable: true };
```

Each kind gets its own UI affordance: retry, retry-resume, copy-error-to-clipboard, contact-support. `"aborted"` is never user-facing.

**Plus-sign logo spacing complaint** — out of scope here; track as a separate visual polish task.

### 7. Upgrade safety (this is your machine and others')

The user explicitly called out their own `~/.gistlist/parakeet-venv` as a test case. Since we're removing the old provider, the new app cannot transcribe through the old venv even if it's present on disk — so an offline upgraded user is genuinely without a working *new-app* transcription path until the FluidAudio model download succeeds. The realistic guarantees:

- **Don't delete rollback artifacts.** The old venv stays on disk until the new path is confirmed working.
- **Enter a clear repair/download state** on launch if models are missing. No mysterious post-install ASR errors.
- **Downgrade is safe.** A user who upgrades, encounters the missing-model state, and rolls back to the prior app version finds their old venv exactly where they left it and can keep working.

**Order of operations on first launch after the upgrade:**

1. **Detect old state**: presence of `~/.gistlist/parakeet-venv/`, `~/.gistlist/python-runtime/`, and old `asr_provider: parakeet-mlx` in config.
2. **Preflight FluidAudio**: run `parakeet-fluid preflight`. Check OS version (≥14), hardware (Apple Silicon required by FluidAudio). On failure: enter a clear unsupported-platform state with a specific message. **Do not touch the old venv.**
3. **Check models**: run `parakeet-fluid models --check`. If the required models (Parakeet TDT v3 + offline diarization) are already present in FluidAudio's managed cache (e.g. from another FluidAudio app the user has installed), skip to step 5.
4. **If weights are missing**: enter a "repair / download required" state in the UI before opening the app to normal use. Run `parakeet-fluid models --download` with a real progress bar. Retryable. **Do not touch the old venv** while download is pending — if the user quits, they can still transcribe with the old path next launch (still installed). [Practical note: at this point the old `parakeet.ts` provider has been removed from the codebase, so transcription via the old venv isn't actually reachable. But we still don't delete the venv yet — leaving it gives the user the option to roll back the app version if something is catastrophically wrong, and recovery scripts will find it.]
5. **Migrate config**: rewrite `asr_provider: parakeet-mlx` (and any other `parakeet_mlx`-shaped fields in [config.ts:41-44](packages/engine/src/core/config.ts:41-44)) to the new shape. Write atomically.
6. **First successful transcription**: only after the user records or imports something and the FluidAudio path produces a valid transcript, mark the migration as committed.
7. **Cleanup**: delete `~/.gistlist/parakeet-venv/`. Delete `~/.gistlist/python-runtime/` if nothing else in `~/.gistlist/` references it (today nothing does). **Leave shared external caches alone** — MLX's default model cache, `~/.cache/huggingface/`, FluidAudio's managed cache, and anything else outside `~/.gistlist/` are not app-managed and may be in use by other tools.

This phased cleanup means a user who upgrades, never records anything, and then downgrades the app is exactly where they started. A user who upgrades and records once is migrated. Either path is safe.

**Repair flow from the running app** (Settings → "Repair local transcription"): re-runs steps 2-4. Useful if the cache gets corrupted or the user clears `~/.cache/fluidaudio/`.

### 8. Platform support

FluidAudio requires macOS 14+ and Apple Silicon. Today's implicit floor is whatever Electron 41 supports (macOS 11), and the README ([README.md:49-51](README.md:49-51)) already calls out Parakeet as Apple-Silicon-only.

**macOS floor**: set `LSMinimumSystemVersion = 14.0` in the Info.plist via electron-builder's `mac.extendInfo`. macOS 14 is ~2.5 years old by 2026-05; almost all maintained Macs are on it. macOS 11-13 users see the installer refuse with a clear message, not a crash.

**Intel handling**: `LSMinimumSystemVersion` controls the macOS version floor; it does **not** by itself block Intel Macs. The right approach depends on what we're currently shipping:

- If today's app is **arm64-only** (the `mac.artifactName: "${productName}-${arch}.${ext}"` at [packages/app/package.json:160](packages/app/package.json) and the arm64-only audiotee bundling suggests this is the case — confirm during implementation): Intel is already handled by not distributing an x64 build. No additional gating needed.
- If today's app is **universal or also ships x64**: add an explicit arch check in the Swift helper's `preflight` and surface a "your hardware doesn't support local transcription" state in the wizard. Don't let an Intel user get past the preflight thinking they have a working install.

Verify the current arch story before shipping; the difference between these two cases is a few hundred Intel users hitting a confusing install.

For Intel users who do hit the unsupported state: the wizard's preflight is also the natural gate for offering a hosted-ASR fallback if/when we add one.

### 9. Entitlements

[packages/app/resources/entitlements/mac.plist:25-32](packages/app/resources/entitlements/mac.plist:25-32) keeps `disable-library-validation` partly for "Parakeet's Python subprocess". Once Python is gone, one of the two stated reasons is gone (ffmpeg is the other). Worth a follow-up cleanup task to evaluate whether the remaining reasons still require the entitlement.

---

## Critical files

**New**:
- `packages/parakeet-fluid/Package.swift`, `packages/parakeet-fluid/Sources/parakeet-fluid/main.swift` — Swift CLI (preflight, models, transcribe, stream subcommands)
- `packages/engine/src/adapters/asr/parakeet-fluid.ts` — new and only ASR provider implementation
- Extend the existing transcription section component (post-recording) to handle the live/provisional content state during recording — single component, two content states. Likely a small set of changes in [packages/app/renderer/src/components/TranscriptView.tsx](packages/app/renderer/src/components/TranscriptView.tsx) and whatever wraps it in the workspace, rather than a separate ribbon component.
- Migration logic in [packages/app/main/](packages/app/main/) — preflight + repair-state + venv cleanup-after-success orchestration

**Delete / rip out**:
- [packages/engine/src/adapters/asr/parakeet.ts](packages/engine/src/adapters/asr/parakeet.ts) — old provider, entirely
- Most of [packages/engine/src/core/setup-asr.ts](packages/engine/src/core/setup-asr.ts) — Python/venv/pip/smoke-test machinery (~370 lines)
- Python install pipeline in [packages/app/main/ipc.ts](packages/app/main/ipc.ts) around lines 1500-1763
- mlx-audio config block in [packages/engine/src/core/config.ts:41-44](packages/engine/src/core/config.ts:41-44) and its IPC types in [packages/app/shared/ipc.ts](packages/app/shared/ipc.ts)
- ffmpeg / ffprobe entries in the required-wizard install chain (in [installChain.mjs](packages/app/renderer/src/components/wizard/installChain.mjs) and related state machine). **Keep** the generic installer/download framework in [packages/app/main/installers/](packages/app/main/installers/) — Ollama, embed model, deferred LLM, and repair flows all still need it.

**Update**:
- [packages/engine/src/adapters/asr/provider.ts](packages/engine/src/adapters/asr/provider.ts) — new `TranscriptSegment` shape (source + speakerId only; no speakerLabel) and `MeetingSpeakerRegistry` type
- [packages/engine/src/core/transcript.ts](packages/engine/src/core/transcript.ts) — generalize `dedupOverlappingSpeakers()` to use `source` field; structured `transcript.json` sidecar reader/writer; backward-compat migration that synthesizes the sidecar from old `transcript.md` on first read; markdown rendering driven by the registry
- [packages/engine/src/core/process-run.ts](packages/engine/src/core/process-run.ts) — wire FluidAudio provider, channel labeling with new model, prompt-excerpts predicate
- [packages/engine/src/defaults/prompts/](packages/engine/src/defaults/prompts/) — all 9 templates use new excerpt helpers
- [packages/app/package.json:151-175](packages/app/package.json:151-175) — `mac.extraFiles` for ffmpeg, ffprobe, parakeet-fluid; `LSMinimumSystemVersion` in `extendInfo`
- [packages/app/main/recording.ts:470-481](packages/app/main/recording.ts:470-481) — tee PCM from capture binaries to ffmpeg + parakeet-fluid stream
- [packages/app/renderer/src/routes/MeetingWorkspaceView.tsx](packages/app/renderer/src/routes/MeetingWorkspaceView.tsx) — surface the transcription section during recording (currently only post-recording); wire to the `recording:transcript-chunk` IPC for live content
- [packages/app/renderer/src/components/TranscriptView.tsx](packages/app/renderer/src/components/TranscriptView.tsx) — speaker rename UI (writes to the registry), color palette beyond 2 speakers, render speakers by resolving `speakerId` through the registry rather than reading a label off the segment
- [packages/app/renderer/src/components/wizard/](packages/app/renderer/src/components/wizard/) — required vs deferred steps, error specificity, no more "install all"
- `packages/app/scripts/package-with-engine-staged.mjs`, `after-sign.mjs`, `notarize-release.mjs`, `check-bundle.js` — Swift binary + bundled ffmpeg/ffprobe in the signing pipeline
- [README.md](README.md) — current FluidAudio wording in docs/comments: TDT v3 is the default batch ASR model and covers English + European languages; Parakeet EOU is the streaming model used for the live transcript; offline diarization model/API names to be confirmed during implementation. Japanese / Chinese are separate FluidAudio model paths and out of scope here. Updated install footprint.

**Reuse, don't rebuild**:
- `AsrProvider` interface at [provider.ts](packages/engine/src/adapters/asr/provider.ts) — swap-in seam (with the field expansion above)
- ffmpeg normalization to 16 kHz mono ([audio.ts:233](packages/engine/src/core/audio.ts:233)) — still feeds the helper for the batch path
- `pipelineProgress` IPC plumbing — `recording:transcript-chunk` follows the same pattern
- `{{user_name}}` prompt personalization (commit e9b2381) — extended with new helpers
- Job scheduling and interrupted-run recovery at [recording-lifecycle.ts](packages/app/main/recording-lifecycle.ts) — partial transcript persistence reuses this

---

## Testing checklist

Per the feedback, the migration must be tested explicitly on these cases:

1. **Fresh install on a clean Mac** (no `~/.gistlist/`, empty FluidAudio-managed cache): wizard completes minimal required setup, transcription works.
2. **Upgrade from current machine state with existing `~/.gistlist/parakeet-venv`**: preflight passes, old venv is *not* touched before FluidAudio succeeds, first successful transcription triggers cleanup, app is fully functional throughout.
3. **Offline upgrade / missing model path**: app enters repair/download state on launch, does not crash, does not delete the old venv, "retry when online" is clear.
4. **Wizard interrupted mid-Parakeet-weight-download**: relaunch resumes the partial download (or restarts it cleanly with no leftover partial file).
5. **ffmpeg bundled verification**: the bundled ffmpeg/ffprobe pass codesign-verify on first launch; no network call attempted for them.
6. **Long recording (>30 min)**: transcribes to completion without the old timeout.
7. **Zoom/Meet-style two-track recording**: mic diarization detects 1 speaker → registry auto-labels them "Me" with `isUser: true`. System audio gets diarized into multiple anonymous speakers continuing the label sequence (e.g. Me + Speaker A + Speaker B). Dedup pass removes AEC bleed correctly.
8. **Imported audio with multiple speakers**: real diarization output, `Speaker 1..N`, user can rename any of them.
9. **Mic-only in-person multi-speaker audio**: diarization on mic produces multiple speakers, none auto-labeled "Me", user can assign themselves via rename UI.
10. **Live transcript inspector during recording**: open the transcription section mid-recording, scroll back, search for a word said 90 seconds ago, filter by speaker. Section header segment count updates quietly without animation. After recording stops, the section seamlessly switches to the final batch transcript — provisional banner disappears, no popup, no relocation.
11. **Old Python/venv cleanup happens only after FluidAudio is ready**: verified by inspecting `~/.gistlist/` between steps 2 and 7 of the upgrade flow.
12. **Old meetings on disk still render**: pre-migration meetings with `speaker: "me"/"others"/"unknown"` enum show up correctly via the backward-compat read mapping.
13. **macOS 13 user attempts install**: installer refuses with a clear message, not a crash.
14. **Intel Mac user**: preflight surfaces "hardware doesn't support local transcription" state cleanly.
15. **Downgrade after stuck upgrade**: upgrade, hit missing-model state without downloading, install the prior app version. Old venv is intact, transcription works on the prior version. (Validates "downgrade is safe" — our actual guarantee, since the new app cannot transcribe through the old venv.)
16. **Cache-sharing verification with another FluidAudio app**: install one of the 40+ FluidAudio-based apps, transcribe something to populate its cache, then run our `parakeet-fluid models --check`. Confirms the cache-sharing claim before we promise it in user-facing copy. If it doesn't work, revise the copy.
17. **Live transcript model not downloaded**: start recording with the streaming model absent. Recording works normally. Transcription section header shows "enable live transcript" — clicking it expands to the download prompt with a download button. After download succeeds, the next recording's section behaves normally. Recording on the *first* recording is not blocked or degraded by the missing streaming model.
18. **Structured sidecar round-trip**: record a meeting, rename a speaker, restart the app. Rename persists. Inspect `transcript.json` (in app data) — registry reflects the rename, segments unchanged. `transcript.md` in the vault re-renders with the new headings on next registry change.
19. **Old meeting first-load synthesis**: open a pre-migration meeting that only has `transcript.md` in the vault. App synthesizes `transcript.json` + registry into app data on first read, caches it. Renames work the same way as new meetings. Vault `transcript.md` is untouched until the user changes something.
20. **Vault edit preservation**: open a meeting's `transcript.md` in Obsidian, manually edit a line, save. Then rename a speaker in the app. App detects the external edit (hash mismatch), does NOT overwrite the vault file, surfaces the "your edits won't be picked up by the app" notice. User can resolve by either reverting the edit or accepting the loss explicitly.
21. **Prompt edge case — no user identified**: run each builtin prompt against a diarized mic-only multi-speaker meeting where the user hasn't picked a speaker as themselves. Summary correctly enumerates the participants and does not assume the user was absent. Then pick a speaker as "Me" via rename + isUser; re-run the same prompts; summary now references the user appropriately.

End-to-end smoke: run `scripts/smoke-packaged-audio.mjs` on the signed/notarized DMG before tagging a release. Playwright Electron tests at `packages/app/playwright/` updated for the new wizard chain and the in-recording transcript inspector.

---

## Out of scope (track separately)

- **Plus-sign logo spacing** — visual polish, separate task.
- **`disable-library-validation` cleanup** — once Python is gone, evaluate whether the remaining entitlement loosening is still required (ffmpeg is the remaining reason).
- **Apply `.prev`-style recovery to Ollama/embed/LLM installers** — current chain has the same all-or-nothing pattern as Parakeet does today, just for different steps.
- **Hosted ASR option for Intel / unsupported users** — if/when we add a cloud transcription path, the preflight check becomes the natural gate for offering it.
- **Japanese / Chinese support via additional FluidAudio model paths** — separate models, separate user-facing setting.

(Note: the installer-size audit and the GPL license review are *prerequisites* for the ffmpeg-bundling part of this work, not out-of-scope items. See section 6.)

---

## Decisions

These are baked into the plan above. Flagging them here so they can be challenged before execution:

1. **Hard cutover, no fallback.** Old `parakeet.ts` provider gone in the same release that ships FluidAudio. Old venv kept on disk until first successful FluidAudio transcription, then deleted.
2. **Parakeet TDT v3 default.** No v2 parity work. The user keeps the option to call FluidAudio with a different variant in a config override if they care, but it's not surfaced in the UI.
3. **Multilingual claim limited to v3's actual coverage** (European). JP/ZH are separate models, out of scope.
4. **Bundle ffmpeg + ffprobe in the app.** Removes the most-reported wizard failure point. ~100 MB installed, ~50–80 MB DMG download delta after compression (measure during implementation). Two prerequisites: installer-size audit (find prunable items first if possible) and a license review of the GPL ffmpeg build before committing to bundling. If GPL bundling is rejected, fall back to a permissively-licensed build or keep downloading with much better error specificity.
5. **Required wizard setup: recording essentials only.** LLM and embed are deferred to feature first-use.
6. **macOS 14+ minimum, Apple Silicon only.** Set via `LSMinimumSystemVersion`. Installer refuses on older systems.
7. **Canonical segments persist `source + speakerId` only.** Display labels live in a per-meeting speaker registry, derived at render/LLM time. Source identity stays distinct from diarization identity stays distinct from mutable display label.
8. **FluidAudio's offline diarization for final transcripts.** Exact API path (e.g. `OfflineDiarizerManager`) and underlying model to be confirmed during implementation. Streaming diarization is live-UI only.
9. **Raw PCM tee from capture binaries to both ffmpeg and the Swift helper** is the target shape — pending a focused spike that proves it works without destabilizing the canonical recording path. No WAV-over-FIFO. If the spike says no, defer live transcript to a follow-up release.
10. **Live transcript is explicitly provisional.** Final transcript regenerated post-recording by the higher-quality batch path.
11. **FluidAudio model IDs pinned in code, not hardcoded as strings scattered through the codebase.** Centralize in one constants module so a future FluidAudio model rename or version bump is a one-file change. Current IDs (verify at implementation time): `FluidInference/parakeet-tdt-0.6b-v3-coreml`, `FluidInference/parakeet-realtime-eou-120m-coreml`, `FluidInference/speaker-diarization-coreml`.

## Bottom line

One release. FluidAudio is the only local ASR path. The wizard stops forcing every download. ffmpeg/ffprobe become reliable — either bundled (preferred, pending size audit + license review) or downloaded with much better error specificity. The data model gets the room it needs for real speakers (canonical `source + speakerId` on each segment, mutable labels in a per-meeting speaker registry, structured `transcript.json` sidecar so nothing depends on parsing markdown). Upgrade is preflight-then-repair-then-commit-then-cleanup, never the other way around. Live transcription depends on a clean live-PCM spike landing first; if the spike says no, defer it to a follow-up release. Tested on your machine's existing `parakeet-venv` state before anything else ships.
