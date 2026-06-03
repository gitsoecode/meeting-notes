# Cross-repo docs diffs for `gistlist/web`

The Astro Starlight docs at `/Users/jessevaughan/Projects/gistlist/web/src/content/docs/docs/` are the user-facing docs. AGENTS.md requires syncing these in the same release as user-visible behavior changes. This file collects the diffs the FluidAudio migration needs.

Apply manually (or in a paired PR landing in the same release window).

---

## `providers.md` — local transcription rewrite

**Current state** (best guess — read the actual file before applying): describes Parakeet as Python+mlx-audio installed by the wizard, with size ~1 GB, talks about a `~/.gistlist/parakeet-venv/` directory.

**Replace with:**

```markdown
## Local transcription — Parakeet (FluidAudio)

Gistlist's local transcription path uses [FluidAudio](https://github.com/FluidInference/FluidAudio)'s
Swift SDK to run NVIDIA's Parakeet ASR model on the Apple Neural Engine.
The helper binary is bundled with the app — no Python, no pip, no venv.

**Requirements:**

- Apple Silicon (arm64) Mac
- macOS 14 (Sonoma) or later

**What gets downloaded:**

The bundled helper ships ready to run; only the model weights need to be
fetched on first use. The Setup Wizard's Parakeet step downloads:

- Parakeet TDT v3 (batch ASR, ~600 MB)
- FluidAudio offline diarization (speaker separation, ~100 MB)

Total: ~700 MB. Cached at `~/Library/Application Support/FluidAudio/Models/`.
If you have another FluidAudio-based app installed (Voice Ink, Spokenly,
Whisper Mate, Slipbox, etc.), the cache is shared — Gistlist won't
redownload anything those apps already pulled.

**Multilingual:** Parakeet TDT v3 transcribes English plus 24 European
languages (Spanish, French, German, Portuguese, Dutch, Italian,
Polish, Swedish, Czech, etc.). Japanese and Chinese require separate
FluidAudio models that are not enabled in Gistlist today.

**Speaker diarization:** when a meeting has multiple speakers, the
offline diarization pipeline separates them into anonymous `Speaker A`,
`Speaker B`, etc. You can rename speakers and assign one as yourself
from the Transcript view in any meeting.

**Intel Macs:** local Parakeet is unavailable. Use OpenAI cloud
transcription (Whisper API) instead.
```

---

## `setup-wizard.md` — Parakeet step copy update

Find the section describing the Parakeet/local transcription step. Replace any mention of:

- "Installs Python" → drop entirely
- "About 1 GB" / "Python venv" → replace with "About 700 MB of model weights"
- "Install Parakeet" button → "Download models"
- "Reinstall" → "Re-download" (for the Settings repair surface)

Add a note that the helper itself is bundled, so this step is just a weights download.

---

## `meetings/files-on-disk.md` — new transcript.json sidecar

Add a new section after the existing transcript.md description:

```markdown
### `transcript.json` — structured sidecar (since v0.2.x)

Every transcript is now stored in two files:

- `transcript.md` — the human-readable rendered form. Open this in
  Obsidian or any editor. **Edits here are preserved**: if you change
  the file outside the app, the app detects the edit and won't
  overwrite it on subsequent processing unless you explicitly accept
  the engine's version via the Transcript view's "discard my edits"
  action.

- `transcript.json` — the canonical machine-readable form. Contains:
  - Every transcript segment with stable speaker IDs (e.g.
    `mic_spk_1`, `sys_spk_2`)
  - A per-meeting speaker registry mapping IDs to display labels
    (the "Me" / "Speaker A" / "Jane" you see in the UI)
  - A SHA-256 hash of the last engine-written `transcript.md` so
    external edits can be detected
  - Provider metadata (which model produced this, processing
    duration, generation timestamp)

The registry is what the rename UI mutates — changing a speaker's
name updates the JSON, and the markdown is regenerated to match.
```

---

## `meetings/audio-storage.md` — note FluidAudio cache location (optional)

Optional addition — mention that local-transcription model weights live
in `~/Library/Application Support/FluidAudio/Models/`, separate from
the meeting recordings. Users curious about disk usage may want to
know where this hidden ~700 MB lives.

---

## Screenshots to refresh

After the wizard / Settings copy changes ship, re-run:

```sh
cd /Users/jessevaughan/Projects/Meeting-notes
npm run capture:docs --workspace @gistlist/app
```

Affected screenshots (per AGENTS.md cross-repo sync table):
- Setup Wizard → Providers step (drop-down now shows "Parakeet (local)" mapped to FluidAudio)
- Settings → Models → Parakeet section (new copy: "Download models" instead of "Install Parakeet")
- Meeting Details → Transcript tab (speaker rename UI visible on hover)

---

## Privacy posture (if touching `privacy.astro` in the marketing surface)

The FluidAudio migration changes where local-transcription model weights live (was `~/.gistlist/parakeet-venv/`, now `~/Library/Application Support/FluidAudio/Models/`) and what they are (was Python venv with mlx-audio, now CoreML bundles). Both are local-only — no change to the "Your meetings stay on your machine" claim.

If `docs/private_plans/privacy-posture-analysis.md` referenced the old paths, update those references too.
