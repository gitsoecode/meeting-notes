# Third-Party Notices for Gistlist

This document lists the open-source software shipped inside the Gistlist
desktop app (or installed on first launch by the setup wizard) along with
the license under which it's redistributed.

The Gistlist app itself is licensed under the **Functional Source License,
Version 1.1, Apache 2.0 Future License (FSL-1.1-ALv2)** — see the root
`LICENSE` file. Gistlist is a product of Gistlist, LLC.

## 1. First-party

| Component | License | Source |
|---|---|---|
| Gistlist desktop app | FSL-1.1-ALv2 | This repository's `LICENSE` |
| Gistlist engine (`@gistlist/engine`) | FSL-1.1-ALv2 | This repository's `LICENSE` |
| Gistlist MCP server (`@gistlist/mcp-server`) | FSL-1.1-ALv2 | This repository's `LICENSE` |

## 2. Bundled helpers (ship inside the .app)

These are distributed as part of the Gistlist `.dmg`. The wizard does
not download them — they are present from first launch.

| Component | License | Notes |
|---|---|---|
| Electron | MIT | Runtime — https://github.com/electron/electron/blob/main/LICENSE |
| AudioTee | MIT | macOS CoreAudio tap helper — https://github.com/withfig/autocomplete-tools (sibling repos under withfig); see `node_modules/audiotee/LICENSE` |
| `mic-capture` (own native helper) | FSL-1.1-ALv2 | Built from `packages/app/native/mic-capture.swift` |
| `parakeet-fluid` (own native helper) | FSL-1.1-ALv2 | Built from `packages/parakeet-fluid/`. Statically links **FluidAudio** (Apache-2.0, https://github.com/FluidInference/FluidAudio). Parakeet/diarization CoreML weights are NOT bundled — they download into FluidAudio's shared cache on first use, each under its own license (model cards: https://huggingface.co/FluidInference). |
| ffmpeg | **GPL-3.0-or-later** | Bundled arm64 build from osxexperts.net (`--enable-gpl --enable-libx264 --enable-libx265`). See §5 for the GPL source offer. |
| ffprobe | **GPL-3.0-or-later** | Bundled arm64 build from osxexperts.net (paired with ffmpeg). See §5. |
| `better-sqlite3` | MIT | https://github.com/WiseLibs/better-sqlite3/blob/master/LICENSE |
| `sqlite-vec` | Apache-2.0 | https://github.com/asg017/sqlite-vec/blob/main/LICENSE |
| React, Radix UI, Tailwind | MIT / Apache-2.0 | UI libraries — see each package's LICENSE under `node_modules` |
| `electron-updater` | MIT | https://github.com/electron-userland/electron-builder/blob/master/LICENSE |
| `markdown-it`, `dompurify`, `lucide-react`, `date-fns`, etc. | MIT | UI / parsing libraries — see each package's LICENSE under `node_modules` |
| Milkdown / Crepe (`@milkdown/crepe`) | MIT | Markdown editor surface |
| CodeMirror (`@codemirror/*`, `@uiw/react-codemirror`) | MIT | Code editor surface |
| Plyr | MIT | Media player |

## 3. Runtime-installed tools (downloaded by the setup wizard)

These are NOT distributed inside the Gistlist `.dmg`. The user explicitly
opts in during onboarding; the wizard fetches them over HTTPS, verifies a
SHA-256 manifest pin, and installs into `<userData>/bin/`. The user can
remove them by deleting that directory.

| Tool | Version | License | Build variant | Source URL |
|---|---|---|---|---|
| Ollama (CLI) | 0.21.2 | MIT | Universal `ollama-darwin.tgz` from upstream Releases | https://github.com/ollama/ollama/releases/download/v0.21.2/ollama-darwin.tgz |

`whisper-cli` (whisper.cpp) is intentionally not offered for first beta —
upstream does not currently ship a signed macOS binary in Releases. When
that changes, an entry will be added here.

**ffmpeg / ffprobe and Python are no longer downloaded.** ffmpeg +
ffprobe are now bundled inside the `.app` (see §2 and §5). The CPython
runtime + Parakeet venv were removed entirely in the FluidAudio
migration — local transcription is now the bundled `parakeet-fluid`
helper, which needs no Python. The manifest in
`packages/app/main/installers/manifest.ts` retains ffmpeg entries only
as a corrupt-bundle repair fallback; the common path never downloads
them.

## 4. Models pulled by Ollama on demand

When the user picks the "Local (Ollama)" LLM provider, Ollama itself is
responsible for downloading model weights from registry.ollama.ai into
`~/.ollama/models/`. Each model is released under its own license — see
the model card on https://ollama.com for terms specific to that model.

Common defaults Gistlist suggests in the wizard:

- `qwen3.5:9b`, `qwen2.5:14b` — Tongyi Qianwen LICENSE AGREEMENT
- `llama3.1:8b` — Meta Llama 3 Community License
- `nomic-embed-text` — Apache-2.0 (used by the meeting-index embedding)

Gistlist does not redistribute these weights; the user pulls them
through Ollama as a separate, opt-in step.

## 5. ffmpeg / GPL note and source offer

Gistlist bundles the **GPL-3.0-or-later** arm64 ffmpeg + ffprobe build
from osxexperts.net (configured `--enable-gpl --enable-libx264
--enable-libx265`, ffmpeg 8.1). These ship unmodified inside the `.app`
at `Contents/Resources/bin/{ffmpeg,ffprobe}`.

**Why bundling GPL ffmpeg alongside FSL-licensed Gistlist is permitted:**
Gistlist invokes ffmpeg exclusively as a separate command-line
subprocess (via `execFile`/`spawn`) — it does not link against, embed,
or statically combine with any ffmpeg/libav* library. Under the GPL this
is "mere aggregation": the GPL's copyleft covers the ffmpeg binary
itself but does not extend to the separately-licensed Gistlist
application that merely calls it at arm's length.

**Corresponding source (GPL §3 / §6 obligation):** the bundled binaries
are unmodified upstream FFmpeg 8.1. The complete corresponding source
code is the official FFmpeg 8.1 release, available from:

- Release tarball: https://ffmpeg.org/releases/ffmpeg-8.1.tar.xz
- Git tag `n8.1`: https://git.ffmpeg.org/ffmpeg.git (tag `n8.1`)

The exact build configuration is recorded in the binary's own
`ffmpeg -version` output (the `configuration:` line) and in
`packages/app/scripts/fetch-ffmpeg.mjs`. Gistlist, LLC will also provide
the corresponding source on request for at least three years from the
date of distribution. FFmpeg's own legal page:
https://www.ffmpeg.org/legal.html.

**Guardrail:** this aggregation analysis holds only while ffmpeg remains
a spawned subprocess. Do not link Gistlist against libav* or modify the
ffmpeg binary without re-reviewing the license posture.

## Updates to this notice

This file is reviewed each release. The pinned versions in §3 are the
single source of truth: bumping a tool means updating both the manifest
in `packages/app/main/installers/manifest.ts` AND this notice.
