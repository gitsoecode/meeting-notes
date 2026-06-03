import { useEffect, useRef, useState } from "react";
import { PanelLeft, PanelLeftClose } from "lucide-react";
import type { ImperativePanelHandle } from "react-resizable-panels";
import type { RecordingStatus } from "../../../shared/ipc";
import { LiveChannelMeters } from "../components/LiveChannelMeters";
import { LiveTranscriptInspector } from "../components/recording/LiveTranscriptInspector";
import { MarkdownEditor } from "../components/MarkdownEditor";
import {
  PipelineStatus,
  type PromptOutputStatus,
} from "../components/PipelineStatus";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "../components/ui/resizable";
import { Button } from "../components/ui/button";

export interface MeetingWorkspaceViewProps {
  /** Shell-owned prep buffer and its debounced setter. */
  prepNotes: string;
  onPrepChange: (value: string) => void;
  /** Shell-owned notes buffer and its debounced setter. */
  notes: string;
  onNotesChange: (value: string) => void;
  /** Sync-on-blur callback so closing Crepe immediately persists. */
  onNotesBlur: () => void;

  /** Lifecycle flags — drive the live-capture strip and Notes header label. */
  isLive: boolean;
  isRecording: boolean;
  recording: RecordingStatus;
  sections: PromptOutputStatus[];

  /**
   * Gate for mounting the Crepe-backed MarkdownEditor instances. MeetingShell
   * flips this to `true` only after both prep.md and notes.md have resolved
   * from disk. Mounting before that forces MarkdownEditor into its
   * destroy-and-recreate-on-value-change path, which can race with Crepe's
   * async `create()` and leave the live editor tied to a torn-down listener
   * (observable as "deletions don't save after a view toggle").
   */
  notesReady: boolean;
}

const PREP_SIZE_KEY = "meeting-workspace.prep-size";
const PREP_MIN_PCT = 25;
const PREP_MAX_PCT = 75;
const DEFAULT_PREP_PCT = 40;

/**
 * Feature flag for the in-recording live transcript inspector.
 *
 * OFF for this release: the full UI + IPC + streaming-helper
 * scaffolding is in place (LiveTranscriptInspector, the
 * `recording:transcript-chunk` channel, `parakeet-fluid stream`), but
 * the PCM tee that feeds real audio into the streaming helper is a
 * hardware-validated spike that hasn't landed (see
 * docs/plans/parakeet-fluid-migration-handoff.md, Task #18). Mounting
 * the inspector now would show an "enable live transcript" affordance
 * that goes nowhere. Flip this to `true` in the follow-up PR once the
 * tee is wired and the streaming-model download path is implemented.
 */
const LIVE_TRANSCRIPT_ENABLED = false;

function readInitialPrepSize(): number {
  if (typeof window === "undefined") return DEFAULT_PREP_PCT;
  try {
    const raw = window.localStorage.getItem(PREP_SIZE_KEY);
    if (raw == null) return DEFAULT_PREP_PCT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_PREP_PCT;
    return Math.min(PREP_MAX_PCT, Math.max(PREP_MIN_PCT, parsed));
  } catch {
    return DEFAULT_PREP_PCT;
  }
}

/**
 * Workspace view — always-visible Prep + Notes split pane. Prep is unlocked
 * by default. When `isLive` is true, renders the capture-health strip and
 * pipeline-progress below the panes.
 *
 * Prep panel collapse/expand uses the imperative `ImperativePanelHandle`
 * API from `react-resizable-panels`. Conditional rendering would unmount
 * Notes (sibling child-count change) and drop its cursor/undo state. We keep
 * Prep mounted and toggle size instead. The last dragged size is persisted
 * to localStorage so it survives reload.
 */
export function MeetingWorkspaceView({
  prepNotes,
  onPrepChange,
  notes,
  onNotesChange,
  onNotesBlur,
  isLive,
  isRecording,
  recording,
  sections,
  notesReady,
}: MeetingWorkspaceViewProps) {
  const [showPrep, setShowPrep] = useState(true);
  const [prepSizePct] = useState<number>(readInitialPrepSize);
  const prepPanelRef = useRef<ImperativePanelHandle>(null);
  // Suppress onResize writes during imperative collapse/expand — those fire
  // 0 and prepSizePct which would otherwise overwrite the user's dragged
  // size. A ref is cleared in a microtask after the imperative call.
  const suppressResizeWriteRef = useRef(false);

  // Imperative toggle. Expand uses the stored size; collapse goes to 0 without
  // unmounting. Writes are suppressed for both since they're programmatic.
  useEffect(() => {
    const panel = prepPanelRef.current;
    if (!panel) return;
    suppressResizeWriteRef.current = true;
    if (showPrep) {
      panel.expand();
      // Defensively resize to the stored pct so first expand after a reload
      // restores the user's previous split.
      panel.resize(prepSizePct);
    } else {
      panel.collapse();
    }
    // Release on next tick so legitimate drag-resizes (which fire after the
    // synchronous imperative call finishes) are persisted.
    const id = window.setTimeout(() => {
      suppressResizeWriteRef.current = false;
    }, 0);
    return () => window.clearTimeout(id);
  }, [showPrep, prepSizePct]);

  const handlePrepResize = (size: number) => {
    if (suppressResizeWriteRef.current) return;
    if (!showPrep) return;
    const clamped = Math.min(PREP_MAX_PCT, Math.max(PREP_MIN_PCT, size));
    try {
      window.localStorage.setItem(PREP_SIZE_KEY, String(clamped));
    } catch {
      // localStorage can be unavailable (private mode, quota, etc.) — OK to skip.
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <ResizablePanelGroup
        direction="horizontal"
        className="flex-1 min-h-0 rounded-lg border border-[var(--border-subtle)] bg-white"
      >
        <ResizablePanel
          ref={prepPanelRef}
          id="prep-panel"
          order={1}
          defaultSize={prepSizePct}
          minSize={PREP_MIN_PCT}
          collapsible
          collapsedSize={0}
          onResize={handlePrepResize}
        >
          <div className="flex h-full flex-col">
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
              <span className="text-sm font-medium text-[var(--text-primary)]">Prep</span>
            </div>
            <div className="flex-1 min-h-0">
              {notesReady ? (
                <MarkdownEditor value={prepNotes} onChange={onPrepChange} flushOnUnmount />
              ) : null}
            </div>
          </div>
        </ResizablePanel>

        <ResizableHandle withHandle />

        <ResizablePanel id="notes-panel" order={2} defaultSize={100 - prepSizePct} minSize={PREP_MIN_PCT}>
          <div className="flex h-full flex-col">
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
              <span className="text-sm font-medium text-[var(--text-primary)]">
                {isLive ? "Live notes" : "Notes"}
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 p-0"
                aria-label={showPrep ? "Hide prep pane" : "Show prep pane"}
                title={showPrep ? "Hide prep pane" : "Show prep pane"}
                onClick={() => setShowPrep((v) => !v)}
              >
                {showPrep ? <PanelLeftClose className="h-3.5 w-3.5" /> : <PanelLeft className="h-3.5 w-3.5" />}
              </Button>
            </div>
            <div className="flex-1 min-h-0">
              {notesReady ? (
                <MarkdownEditor
                  value={notes}
                  onChange={onNotesChange}
                  onBlur={onNotesBlur}
                  flushOnUnmount
                />
              ) : null}
            </div>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>

      {isLive && (
        <div className="shrink-0 space-y-2">
          <div className="flex items-center gap-4 text-sm text-[var(--text-secondary)]">
            <LiveChannelMeters isRecording={isRecording} systemCapturing={recording.system_captured === true} />
            <span className={recording.system_captured ? "" : "text-[var(--warning-text)]"}>
              {recording.system_captured ? "System audio capturing" : "System audio not available"}
            </span>
          </div>
          {recording.system_audio_warning && (
            <div className="rounded-lg border border-[var(--warning)]/30 bg-[var(--warning-muted)] px-4 py-3 text-sm text-[var(--warning-text)]">
              {recording.system_audio_warning}
            </div>
          )}
          {sections.length > 0 && <PipelineStatus sections={sections} title="Live processing" />}
        </div>
      )}

      {/* In-recording transcript inspector. Subscribes to the live
          transcript chunk channel; renders a quiet "Transcription"
          section the user can expand to see partials. Recording-only —
          when not recording, the canonical TranscriptView in
          MeetingDetailsView is the source of truth.

          Gated behind LIVE_TRANSCRIPT_ENABLED (off this release) until
          the PCM tee spike lands — see the flag's docstring. */}
      {LIVE_TRANSCRIPT_ENABLED && (
        <LiveTranscriptInspector
          runFolder={recording.run_folder ?? null}
          isRecording={isRecording}
        />
      )}
    </div>
  );
}
