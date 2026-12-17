import { mkdtempDisposable, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MediaFile } from "./mediaFiles.ts";
import { z } from "zod";
import { trimSharedPhrase } from "./segmentText.ts";
import transcriptionAudio from "./transcriptionAudio.ts";

const providerName = z.enum(["gemini", "ollama"]);

export const transcriptionOptions = z.strictObject({
  provider: providerName.optional(),
  model: z.string().min(1).optional(),
  diarization: z.boolean().optional(),
  concurrency: z.int().positive().optional(),
  cache: z.boolean().optional(),
  apiKey: z.string().optional(),
  vertex: z.boolean().optional(),
  credentials: z
    .union([z.string(), z.strictObject({ email: z.string(), privateKey: z.string() })])
    .optional(),
  project: z.string().optional(),
  location: z.string().optional(),
  ollama: z
    .strictObject({ host: z.string(), headers: z.record(z.string(), z.string()).optional() })
    .optional(),
});

const counter = z.int().nonnegative().default(0);
const amount = z.number().nonnegative().default(0);

export const transcriptionMetrics = z.object({
  totalRequests: counter,
  totalCacheHits: counter,
  totalErrors: counter,
  totalInputTokens: counter,
  totalOutputTokens: counter,
  totalCost: amount,
  totalUncachedCost: amount,
  totalDurationMs: amount,
});

type Metrics = z.output<typeof transcriptionMetrics>;
type Options = z.output<typeof transcriptionOptions>;
export type TimedText = { start: number; end: number; text: string; segment?: boolean };
export type Transcript = {
  units: (TimedText & { section: number; speaker?: string | null })[];
  sections: number;
  diarization: boolean;
  metrics: Metrics;
};

export function transcriptionProvider(options: Options) {
  const gemini = [
    options.apiKey,
    options.vertex,
    options.credentials,
    options.project,
    options.location,
  ].some((value) => value !== undefined);
  const provider =
    options.provider ??
    (options.ollama
      ? "ollama"
      : gemini
        ? "gemini"
        : providerName.parse(
            process.env.AI_TRANSCRIPTION_PROVIDER ?? process.env.AI_PROVIDER ?? "gemini",
          ));
  if ((gemini && provider === "ollama") || (options.ollama && provider === "gemini")) {
    throw new Error("Use transcription settings for only one provider.");
  }
  if (provider === "ollama" && options.diarization) {
    throw new Error("Speaker diarization is only available with Gemini.");
  }
  return provider;
}

// Prefer a shared word or segment near the middle of the overlap. Timestamps can
// differ slightly between requests. When text differs, divide by time instead.
function joinWindow(
  timeline: Transcript["units"],
  next: Transcript["units"],
  start: number,
  previousEnd: number,
) {
  const last = timeline.at(-1);
  const first = next[0];
  if (last?.segment && first?.segment && last.end > start && first.start < previousEnd) {
    const remaining = trimSharedPhrase(last, first);
    if (remaining !== undefined) {
      if (remaining) {
        first.text = remaining;
        first.start = Math.min(first.end, last.end);
      } else next.shift();
      for (const unit of next) timeline.push(unit);
      return;
    }
  }

  const middle = (start + previousEnd) / 2;
  const center = (unit: TimedText) => (unit.start + unit.end) / 2;
  let split = timeline.length;
  while (split && center(timeline[split - 1]) >= middle) split--;
  let resume = 0;
  while (resume < next.length && center(next[resume]) < middle) resume++;
  const normalize = (text: string) =>
    text
      .trim()
      .toLowerCase()
      .replace(/\p{P}+/gu, "");
  let distance = Infinity;
  for (let i = timeline.length - 1; i >= 0 && timeline[i].end >= start; i--) {
    const left = timeline[i];
    for (let j = 0; j < next.length && next[j].start <= previousEnd; j++) {
      const right = next[j];
      const delta = Math.abs(center(left) - center(right));
      if (delta > 0.5 || normalize(left.text) !== normalize(right.text)) continue;
      const score = Math.abs(center(left) - middle) + delta;
      if (score < distance) {
        distance = score;
        split = i + 1;
        resume = j + 1;
      }
    }
  }
  timeline.length = split;
  for (let i = resume; i < next.length; i++) timeline.push(next[i]);
}

type Section = { index: number; start: number; end: number; units: Transcript["units"] };

export default async function transcribe(
  files: MediaFile[],
  options: Options & { provider: "gemini" | "ollama" },
  transcripts: Map<string, Transcript>,
  verbose: boolean,
  metrics?: Metrics,
) {
  const { provider, concurrency = 1, diarization = provider === "gemini", ...settings } = options;
  const name = provider === "gemini" ? "Gemini" : "Ollama";
  if (verbose) console.log(`Transcription enabled (${name}).`);
  const ai = await import("@nshiab/journalism-ai").catch((error: unknown) => {
    throw new Error("Install @nshiab/journalism-ai to enable transcription.", { cause: error });
  });
  const media = await import("mediabunny");
  const active = new Set<Promise<void>>();
  let failure: { error: unknown } | undefined;
  const sections = new Map<string, { parts: Section[]; usage: Metrics }>();
  await using directory = await mkdtempDisposable(join(tmpdir(), "journalism-media-"));

  async function request(
    source: string,
    path: string,
    section: Section,
    label: string,
    usage: Metrics,
  ) {
    const requestOptions = {
      ...settings,
      beforeRequest() {
        usage.totalRequests++;
        if (metrics) metrics.totalRequests++;
        if (verbose) console.log(`${label} — Transcribing with ${name}`);
      },
    };
    try {
      const result =
        provider === "ollama"
          ? await ai.transcribeOllama(path, requestOptions)
          : await ai.transcribeGemini(path, { ...requestOptions, diarization });
      if ("segments" in result) {
        const expected = section.end - section.start;
        // Allow for rounding to whole seconds, but reject a shortened recording.
        if (expected - result.durationSeconds > 1) {
          throw new Error(
            `Incomplete Ollama transcription. Reported ${result.durationSeconds}s of ${expected}s. Retry with transcription.cache set to false.`,
          );
        }
      }
      // Each source keeps independent totals even when requests finish out of order.
      for (const totals of [usage, metrics]) {
        if (!totals) continue;
        if (result.fromCache) totals.totalCacheHits++;
        totals.totalDurationMs += result.durationMs;
        if ("words" in result) {
          const cost = result.estimatedCost ?? 0;
          totals.totalInputTokens += result.promptTokenCount ?? 0;
          totals.totalOutputTokens += result.outputTokenCount ?? 0;
          totals.totalCost += cost;
          if (!result.fromCache) totals.totalUncachedCost += cost;
        }
      }
      const units = "segments" in result ? result.segments : result.words;
      section.units = units
        .map((unit) => ({
          ...unit,
          segment: "segments" in result,
          section: section.index,
          start: unit.start + section.start,
          end: unit.end + section.start,
        }))
        .sort((a, b) => a.start - b.start);
      if (verbose) {
        const status = `${label} — ${result.fromCache ? "Transcript loaded from cache" : "Transcribed"}`;
        if ("segments" in result) {
          const { text: _text, segments, ...details } = result;
          console.log(status, { ...details, segmentCount: segments.length });
        } else {
          const { text: _text, words, ...details } = result;
          console.log(status, { ...details, wordCount: words.length });
        }
      }
    } catch (cause) {
      if (metrics) metrics.totalErrors++;
      if (verbose) console.log(`${label} — Transcription failed`);
      const message = cause instanceof Error ? cause.message : String(cause);
      // Stop scheduling immediately, even while this section's file is being removed.
      failure ??= {
        error: new Error(
          `Transcription failed for ${source} (${section.start}–${section.end}s): ${message}`,
          { cause },
        ),
      };
    } finally {
      if (path !== source) await rm(path);
    }
  }

  // Prepare one section at a time. A free slot can take the next section of
  // this recording or the first section of another file.
  try {
    recordings: for (const file of files) {
      if (failure) break;
      const { source, type } = file;
      using input = new media.Input({
        source: new media.FilePathSource(source),
        formats: type === "video" ? [media.MP4] : [media.MP3, media.WAVE],
      });
      if (type === "video" && !(await input.getPrimaryVideoTrack())) {
        throw new Error(`Missing video track in ${source}.`);
      }
      const parts: Section[] = [];
      const usage = transcriptionMetrics.parse({});
      sections.set(source, { parts, usage });
      if (type === "video" && !(await input.getPrimaryAudioTrack())) {
        if (verbose) console.log(`${file.name} — No audio track, skipping transcription`);
        continue;
      }
      if (verbose) console.log(`${file.name} — Preparing audio`);
      for await (const { path, start, end, count } of transcriptionAudio(
        input,
        source,
        directory.path,
        verbose ? file.name : undefined,
      )) {
        if (failure) break recordings;
        const section: Section = { index: parts.length + 1, start, end, units: [] };
        parts.push(section);
        const label = `${file.name} — Section ${parts.length} of ${count}`;
        const task = request(source, path, section, label, usage)
          .catch((error: unknown) => {
            failure ??= { error };
          })
          .finally(() => active.delete(task));
        active.add(task);
        if (active.size >= concurrency) await Promise.race(active);
        if (failure) break recordings;
      }
    }
  } catch (error) {
    failure ??= { error };
  }
  await Promise.all(active);
  if (failure) throw failure.error;

  // Requests may finish out of order. Join only in source order.
  let requests = 0;
  let cacheHits = 0;
  for (const [source, { parts, usage }] of sections) {
    requests += usage.totalRequests;
    cacheHits += usage.totalCacheHits;
    const timeline = parts[0]?.units ?? [];
    for (let i = 1; i < parts.length; i++) {
      joinWindow(timeline, parts[i].units, parts[i].start, parts[i - 1].end);
    }
    transcripts.set(source, {
      units: timeline,
      sections: parts.length,
      diarization,
      metrics: usage,
    });
  }
  if (verbose) {
    console.log(
      `Transcription complete. ${requests} ${name} ${requests === 1 ? "request" : "requests"}, ${cacheHits} cache ${cacheHits === 1 ? "hit" : "hits"}.`,
    );
  }
}
