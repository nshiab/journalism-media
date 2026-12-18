import { mkdtempDisposable, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MediaFile } from "./mediaFiles.ts";
import { z } from "zod";
import retry from "./retry.ts";
import { mediaMetrics, recordUsage, type Metrics, type transcriptionOptions } from "./mediaAI.ts";
import { trimSharedPhrase } from "./segmentText.ts";
import transcriptionAudio from "./transcriptionAudio.ts";

type Options = z.output<typeof transcriptionOptions>;
export type TimedText = { start: number; end: number; text: string; segment?: boolean };
const unit = z
  .strictObject({
    text: z.string(),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
    section: z.int().positive(),
    segment: z.boolean(),
    speaker: z.string().nullish(),
  })
  .refine(({ start, end }) => end >= start);

// Save the original, unmerged timestamps so a repaired section can be joined on both sides.
export const partialTranscript = z
  .array(
    z.strictObject({
      start: z.number(),
      end: z.number(),
      units: z.array(unit).min(1).nullable(),
    }),
  )
  .refine((parts) => parts.some((part) => !part.units) && parts.some((part) => part.units));

export type Transcript = {
  units: z.output<typeof unit>[];
  failures: { section: number; start: number; end: number; error: string }[];
  partial?: z.output<typeof partialTranscript>;
  sections: number;
  diarization: boolean;
  metrics: Metrics;
};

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

type Section = {
  index: number;
  start: number;
  end: number;
  units: Transcript["units"];
  error?: string;
};

export default async function transcribe(
  files: MediaFile[],
  options: Options & { provider: "gemini" | "ollama" },
  transcripts: Map<string, Transcript>,
  verbose: boolean,
  metrics?: Metrics,
  partials = new Map<string, z.output<typeof partialTranscript>>(),
) {
  const {
    provider,
    concurrency = 1,
    diarization = provider === "gemini",
    retry: retries,
    retryCheck,
    ...settings
  } = options;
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
    try {
      const outcome = await retry(
        { retry: retries, retryCheck },
        label,
        verbose,
        usage,
        metrics,
        async (beforeRequest) => {
          const requestOptions = {
            ...settings,
            beforeRequest() {
              beforeRequest();
              if (verbose) console.log(`${label} — Transcribing with ${name}`);
            },
          };
          if (provider === "gemini")
            return ai.transcribeGemini(path, { ...requestOptions, diarization });
          const expected = section.end - section.start;
          let result = await ai.transcribeOllama(path, requestOptions);
          // A shortened recording can pass the provider's cache validation. Bypass that entry on repair.
          if (result.fromCache && expected - result.durationSeconds > 1) {
            result = await ai.transcribeOllama(path, { ...requestOptions, cache: false });
          }
          if (expected - result.durationSeconds > 1) {
            throw new Error(
              `Incomplete Ollama transcription. Reported ${result.durationSeconds}s of ${expected}s.`,
            );
          }
          return result;
        },
      );
      if (outcome.error !== null) {
        section.error = `Section ${section.index} (${section.start}–${section.end}s) — ${outcome.error}`;
        return;
      }
      const result = outcome.value;
      recordUsage(result, usage, metrics);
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
      const saved = partials.get(source);
      const parts: Section[] = [];
      const usage = mediaMetrics.parse({});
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
        if (saved) {
          const previous = saved[parts.length - 1];
          if (
            saved.length !== count ||
            previous.start !== start ||
            previous.end !== end ||
            previous.units?.some((word) => word.section !== section.index)
          ) {
            throw new Error(
              `Transcript sections do not match ${file.name}. Use a fresh output directory.`,
            );
          }
          if (previous.units) {
            section.units = previous.units;
            if (verbose) console.log(`${label} — Reused saved transcript`);
            if (path !== source) await rm(path);
            continue;
          }
        }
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
    const failures = parts.flatMap(({ index, start, end, error }) =>
      error ? [{ section: index, start, end, error }] : [],
    );
    // joinWindow edits overlapping units in place. Keep originals for a later repair.
    const partial =
      failures.length && failures.length < parts.length
        ? parts.map(({ start, end, units, error }) => ({
            start,
            end,
            units: error ? null : structuredClone(units),
          }))
        : undefined;
    const timeline: Transcript["units"] = [];
    for (const [i, part] of parts.entries()) {
      if (part.error) continue;
      if (i && !parts[i - 1].error) joinWindow(timeline, part.units, part.start, parts[i - 1].end);
      else for (const word of part.units) timeline.push(word);
    }
    transcripts.set(source, {
      units: timeline,
      failures,
      partial,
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
