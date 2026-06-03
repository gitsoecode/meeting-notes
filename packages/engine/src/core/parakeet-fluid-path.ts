/**
 * Resolved `parakeet-fluid` helper binary path. Mirrors `python-path.ts`
 * and `ffmpeg-path.ts`.
 *
 * The Electron host bundles the helper in
 * `Contents/Resources/bin/parakeet-fluid` and calls
 * `setParakeetFluidBinaryPath(absolutePath)` on startup (and after any
 * future repair flows) so the engine doesn't have to know about
 * Electron's resourcesPath layout.
 *
 * Default is the empty string. The CLI / non-Electron consumers fall
 * back to `PARAKEET_FLUID_BINARY` env var or `~/.gistlist/bin/parakeet-fluid`
 * via `resolveParakeetFluidBinaryFromEnv` in
 * `adapters/asr/parakeet-fluid.ts`. The factory in `process-run.ts`
 * tries the injected path first, then config, then the env/well-known
 * fallback — whichever is found first wins.
 */
let resolvedPath = "";

export function setParakeetFluidBinaryPath(path: string): void {
  if (path && path.length > 0) resolvedPath = path;
}

export function getParakeetFluidBinaryPath(): string {
  return resolvedPath;
}
