import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { api } from "../../ipc-client";
import type { RecordingTranscriptChunk } from "../../../../shared/ipc";

/**
 * In-recording transcript inspector. The "lookup tool the user opens
 * when they need it" surface — NOT a streaming ribbon. Per the
 * approved design (see docs/plans/parakeet-fluid-migration.md, Phase 3):
 *
 *   - Collapsed by default with a quiet segment count + a small
 *     "● live" indicator (static, not pulsing).
 *   - Expanded: scrollable list of partials accumulated since
 *     recording started. No auto-scroll (the user is the driver).
 *   - Always-visible "Live preview — final transcript ready when
 *     recording stops" disclaimer so the user knows this isn't
 *     authoritative content.
 *
 * Subscribes to the `recording:transcript-chunk` IPC channel. The
 * stream's `ready` event signals helper readiness; `partial` events
 * append to the displayed list; `final` closes out the session;
 * `ended` switches the header to a muted "live preview ended"
 * state without halting the recording.
 *
 * NOTE on data flow: as of this commit the live PCM tee
 * infrastructure (Task #18 in the migration plan) isn't wired yet,
 * so this component subscribes to a channel that won't emit until
 * that ships. Component renders the "enable live transcript" empty
 * state in that case — accurately reflects "feature available but
 * waiting on the spike outcome" rather than silently doing nothing.
 */
export function LiveTranscriptInspector({
  runFolder,
  isRecording,
}: {
  runFolder: string | null;
  isRecording: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  // Accumulated partials, keyed by an incrementing index so React
  // can key them stably. Each entry is one snapshot from the
  // streaming helper — order matches arrival time, which matches
  // recording timeline.
  const [partials, setPartials] = useState<string[]>([]);
  const [streamState, setStreamState] = useState<
    "uninit" | "ready" | "active" | "ended" | "final"
  >("uninit");
  const [finalText, setFinalText] = useState<string | null>(null);

  // Reset state when the recording session changes.
  useEffect(() => {
    setPartials([]);
    setStreamState("uninit");
    setFinalText(null);
    setExpanded(false);
  }, [runFolder]);

  // Subscribe to live chunks. The subscription is global (not
  // scoped by run-folder) because there's only one active recording
  // at a time; we filter incoming events by runFolder to be safe.
  useEffect(() => {
    if (!isRecording || !runFolder) return;
    const unsub = api.on.recordingTranscriptChunk((event: RecordingTranscriptChunk) => {
      if (event.runFolder !== runFolder) return;
      switch (event.kind) {
        case "ready":
          setStreamState("ready");
          break;
        case "partial":
          setStreamState("active");
          setPartials((prev) => {
            // Dedupe consecutive identical partials — the streaming
            // helper can emit the same in-progress text twice when a
            // chunk finalizes with no new content. Not a bug to fix
            // upstream; cheap to suppress here.
            if (prev.length > 0 && prev[prev.length - 1] === event.text) {
              return prev;
            }
            return [...prev, event.text];
          });
          break;
        case "final":
          setStreamState("final");
          setFinalText(event.text);
          break;
        case "ended":
          setStreamState("ended");
          break;
      }
    });
    return () => unsub();
  }, [isRecording, runFolder]);

  // Don't render anything when not recording — this surface is
  // recording-only. Post-recording, the canonical TranscriptView in
  // MeetingDetailsView takes over.
  if (!isRecording) return null;

  const headerSuffix = useMemo(() => {
    if (streamState === "uninit") return "enable live transcript";
    if (streamState === "ready") return "live · listening…";
    if (streamState === "active") return `live · ${partials.length} update${partials.length === 1 ? "" : "s"}`;
    if (streamState === "ended") return "live preview ended";
    if (streamState === "final") return "final preview ready";
    return "";
  }, [streamState, partials.length]);

  return (
    <section
      className="border-t border-[var(--border-subtle)] bg-[var(--bg-secondary)]/30"
      aria-label="Live transcript preview"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        {expanded ? (
          <ChevronDown className="h-4 w-4" />
        ) : (
          <ChevronRight className="h-4 w-4" />
        )}
        <span className="font-medium">Transcription</span>
        <span className="text-xs text-[var(--text-tertiary)]">·</span>
        {(streamState === "active" || streamState === "ready") && (
          <span
            className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--success)]"
            aria-label="live"
            title="live"
          />
        )}
        <span className="text-xs text-[var(--text-tertiary)]">{headerSuffix}</span>
      </button>

      {expanded && (
        <div className="px-4 pb-3">
          <p className="mb-2 text-xs text-[var(--text-tertiary)]">
            Live preview — final transcript ready when recording stops.
          </p>
          {streamState === "uninit" && (
            <p className="text-sm text-[var(--text-secondary)]">
              The live transcript streams from a separate Parakeet model
              that downloads on first use. Enable it from Settings →
              Models to see partials appear here while you record.
            </p>
          )}
          {(streamState === "ready" ||
            streamState === "active" ||
            streamState === "ended" ||
            streamState === "final") && (
            <div className="max-h-64 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3 text-sm text-[var(--text-primary)]">
              {partials.length === 0 && streamState === "ready" && (
                <p className="text-[var(--text-tertiary)]">Listening…</p>
              )}
              {partials.map((text, i) => {
                // Render newest at the bottom (recording-timeline
                // order). Most recent partial is the live one;
                // earlier partials are stale snapshots of the same
                // running text, kept so the user can see how the
                // partial settled over time. UX could be improved
                // by collapsing the stale ones — defer.
                const isLatest = i === partials.length - 1;
                return (
                  <div
                    key={i}
                    className={
                      isLatest
                        ? "text-[var(--text-primary)]"
                        : "text-[var(--text-tertiary)] line-clamp-2 mt-1"
                    }
                  >
                    {text}
                  </div>
                );
              })}
              {streamState === "final" && finalText && (
                <div className="mt-3 border-t border-[var(--border-subtle)] pt-2">
                  <p className="mb-1 text-xs text-[var(--text-tertiary)]">
                    Final (streaming pass):
                  </p>
                  <p>{finalText}</p>
                </div>
              )}
              {streamState === "ended" && (
                <p className="mt-2 text-xs text-[var(--text-tertiary)]">
                  Live preview ended — recording is still active. The
                  final transcript will be ready once recording stops.
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
