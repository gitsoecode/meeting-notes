import fs from "node:fs";
import OpenAI from "openai";
import type {
  AsrProvider,
  TranscriptResult,
  TranscriptSegment,
  AsrCallOptions,
  TranscriptSource,
} from "./provider.js";
import {
  defaultSpeakerIdForSource,
  legacySpeakerToSource,
} from "./provider.js";
import { throwIfAborted } from "../../core/abort.js";

export class OpenAIWhisperProvider implements AsrProvider {
  private client: OpenAI;
  private model: string;

  constructor(apiKey: string, model = "whisper-1") {
    this.client = new OpenAI({ apiKey });
    this.model = model;
  }

  async transcribe(
    audioPath: string,
    speakerOrSource:
      | "me"
      | "others"
      | "unknown"
      | TranscriptSource = "unknown",
    options?: AsrCallOptions
  ): Promise<TranscriptResult> {
    throwIfAborted(options?.signal);
    const start = Date.now();
    const file = fs.createReadStream(audioPath);

    const response = await (this.client.audio.transcriptions.create as any)(
      {
        file,
        model: this.model,
        response_format: "verbose_json",
        timestamp_granularities: ["segment"],
      },
      options?.signal ? { signal: options.signal } : undefined
    );

    throwIfAborted(options?.signal);

    const durationMs = Date.now() - start;

    // Whisper has no diarization. Emit one default speakerId per
    // source — the engine's process-run code (and any downstream
    // dedup/registry logic) treats it as a single-speaker track.
    const source = legacySpeakerToSource(speakerOrSource);
    const speakerId = defaultSpeakerIdForSource(source);
    const legacySpeaker = legacySpeakerFromArg(speakerOrSource);

    // Parse segments from verbose JSON response
    const rawSegments = (response.segments ?? []) as Array<{
      start?: number;
      end?: number;
      text: string;
    }>;
    const segments: TranscriptSegment[] = rawSegments.map((seg) => ({
      start_ms: Math.round((seg.start ?? 0) * 1000),
      end_ms: Math.round((seg.end ?? 0) * 1000),
      text: seg.text.trim(),
      source,
      speakerId,
      speaker: legacySpeaker,
    }));

    const fullText = segments.map((s) => s.text).join(" ");

    return {
      segments,
      fullText,
      provider: `openai/${this.model}`,
      durationMs,
    };
  }
}

/**
 * When the caller passed a legacy `speaker` value, keep it as-is on
 * the segment. When the caller passed a `source`, derive the
 * deprecated `speaker` field from it (mic→me, system→others,
 * import→unknown) so legacy consumers still work.
 */
function legacySpeakerFromArg(
  arg: "me" | "others" | "unknown" | TranscriptSource
): "me" | "others" | "unknown" {
  if (arg === "me" || arg === "others" || arg === "unknown") return arg;
  if (arg === "mic") return "me";
  if (arg === "system") return "others";
  return "unknown";
}
