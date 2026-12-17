import type { Input } from "mediabunny";
import { z } from "zod";
import transcriptionAudio from "./transcriptionAudio.ts";

const providerName = z.enum(["gemini", "ollama"]);

export const transcriptionOptions = z.strictObject({
  provider: providerName.optional(),
  model: z.string().min(1).optional(),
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

type Options = z.output<typeof transcriptionOptions>;
export type TimedText = { start: number; end: number; text: string };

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
  return provider;
}

// Prefer a shared word or segment near the middle of the overlap. Timestamps can
// differ slightly between requests. When text differs, divide by time instead.
function joinWindow(timeline: TimedText[], next: TimedText[], start: number, previousEnd: number) {
  const middle = (start + previousEnd) / 2;
  const center = (unit: TimedText) => (unit.start + unit.end) / 2;
  let split = timeline.length;
  while (split && center(timeline[split - 1]) >= middle) split--;
  let resume = 0;
  while (resume < next.length && center(next[resume]) < middle) resume++;
  let distance = Infinity;
  for (let i = timeline.length - 1; i >= 0 && timeline[i].end >= start; i--) {
    const left = timeline[i];
    for (let j = 0; j < next.length && next[j].start <= previousEnd; j++) {
      const right = next[j];
      const delta = Math.abs(center(left) - center(right));
      if (delta > 0.5 || left.text.trim() !== right.text.trim()) continue;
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

export default async function transcribe(
  input: Input,
  source: string,
  options: Options & { provider: "gemini" | "ollama" },
) {
  const { provider, ...settings } = options;
  const ai = await import("@nshiab/journalism-ai").catch((error: unknown) => {
    throw new Error("Install @nshiab/journalism-ai to enable transcription.", { cause: error });
  });
  const timeline: TimedText[] = [];
  let previousEnd = 0;
  for await (const window of transcriptionAudio(input, source)) {
    let units: TimedText[];
    try {
      units =
        provider === "ollama"
          ? (await ai.transcribeOllama(window.path, settings)).segments
          : (await ai.transcribeGemini(window.path, settings)).words;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Transcription failed for ${source} (${window.start}–${window.end}s): ${message}`,
        { cause },
      );
    }
    const next = units
      .map(({ text, start, end }) => ({
        text,
        start: start + window.start,
        end: end + window.start,
      }))
      .sort((a, b) => a.start - b.start);
    if (!previousEnd) timeline.push(...next);
    else joinWindow(timeline, next, window.start, previousEnd);
    previousEnd = window.end;
  }
  return timeline;
}
