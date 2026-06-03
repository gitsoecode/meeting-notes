# parakeet-fluid

Gistlist's local ASR helper. Wraps the
[FluidAudio](https://github.com/FluidInference/FluidAudio) Swift SDK
behind a small CLI so the TypeScript engine in `@gistlist/engine` can
invoke Parakeet (batch + streaming) and FluidAudio's diarization
pipeline by subprocess, the same way it invokes `ffmpeg`,
`mic-capture`, and `audiotee` today.

## Why a separate package

FluidAudio is a SwiftPM dependency. The other native helpers in the
app (`mic-capture.swift`, the patched `audiotee` from npm) are
single-file binaries with no Swift dependencies, so they live under
`packages/app/native/` and compile via direct `swiftc` calls. Adding a
SwiftPM dependency requires a proper `Package.swift`, which is why
this lives at the top of `packages/` as its own package rather than
nested under the app.

## Building

```sh
# From the repo root or this directory:
swift build -c release --arch arm64
```

The compiled binary lands at
`packages/parakeet-fluid/.build/release/parakeet-fluid`. The build
script at `packages/app/scripts/build-parakeet-fluid.mjs` runs this
command and copies the binary into
`packages/app/resources/bin/parakeet-fluid` so electron-builder picks
it up via `extraResources`.

This package is **Apple Silicon only**, **macOS 14+**. FluidAudio
targets the ANE and ships CoreML model bundles, and the `Package.swift`
platform line is `.macOS(.v14)`. On non-arm64 hosts the build script
skips silently; on macOS < 14 or on Intel hosts at runtime, macOS
itself refuses to exec the binary.

Because of that, **callers must gate on arch + OS in JS** before
spawning the binary — `packages/app/main/parakeet-fluid-binary.ts`
exposes `preflightParakeetFluid()` which does this and synthesizes
an equivalent JSON payload for unsupported hosts so the wizard sees
a uniform shape. The binary's own `preflight` subcommand has the same
arch + OS check as a defense-in-depth safety net for the case where
the JS gate is bypassed (env-var override, direct CLI invocation).

## Subcommands

Implemented (this scaffold):

- `preflight` — report whether FluidAudio can run on this machine, as
  a single JSON object on stdout. Used by the wizard and the
  first-launch repair flow. Exits non-zero when unsupported. See
  [`Sources/parakeet-fluid/Preflight.swift`](Sources/parakeet-fluid/Preflight.swift)
  for the output schema.

Planned (landing as the migration proceeds — see
[`docs/plans/parakeet-fluid-migration.md`](../../docs/plans/parakeet-fluid-migration.md)
for the full design):

- `models --check / --download` — manage the shared FluidAudio model
  cache.
- `transcribe --mic --system --import` — final-quality batch ASR with
  FluidAudio's offline diarization. Multi-input so the engine's
  existing track-offset logic still applies.
- `stream --pcm-stdin --out-stdout` — low-latency streaming ASR
  (Parakeet EOU, not TDT v3) for the in-recording transcript
  inspector.

## Model identifiers

Pinned in code rather than scattered as string literals. Verify these
match FluidAudio's current docs when adding new subcommands:

- Batch ASR: `FluidInference/parakeet-tdt-0.6b-v3-coreml`
- Streaming ASR: `FluidInference/parakeet-realtime-eou-120m-coreml`
- Offline diarization: `FluidInference/speaker-diarization-coreml`
