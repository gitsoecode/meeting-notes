import type { RecordingTranscriptChunk } from "../shared/ipc.js";
import { broadcastToAll } from "./events.js";

/**
 * Forward a live transcript chunk to all renderer windows over the
 * `recording:transcript-chunk` channel. Wired here (not directly
 * inline in the PCM-tee call site) so the IPC channel name + payload
 * shape live in one place and the renderer's subscription matches
 * what we send.
 *
 * Used by the live PCM tee infrastructure (Task #18 — pending) which
 * spawns `parakeet-fluid stream`, parses its NDJSON stdout, and
 * calls this helper per event. The recorder pipeline also calls
 * `broadcastTranscriptChunk({kind: "ended", ...})` when the helper
 * exits (clean or crashed) so the renderer can downgrade the live
 * ribbon UI without halting the recording.
 *
 * The broker is intentionally minimal: no buffering, no
 * fan-out-throttling, no order guarantees beyond what the underlying
 * `webContents.send` provides (which is per-renderer ordered). The
 * streaming helper already debounces partials internally; layering
 * more debouncing here would just add latency to the live ribbon.
 */
export function broadcastTranscriptChunk(
  event: RecordingTranscriptChunk
): void {
  broadcastToAll("recording:transcript-chunk", event);
}
