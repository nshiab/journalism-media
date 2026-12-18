import { z } from "zod";

const providerName = z.enum(["gemini", "ollama"]);

export const extractionOptions = z.strictObject({
  provider: providerName.optional(),
  model: z.string().min(1).optional(),
  concurrency: z.int().positive().optional(),
  retry: z.int().nonnegative().optional(),
  retryCheck: z
    .custom<(error: unknown) => boolean | Promise<boolean>>((value) => typeof value === "function")
    .optional(),
  cache: z.boolean().optional(),
  apiKey: z.string().optional(),
  vertex: z.boolean().optional(),
  credentials: z
    .union([z.string(), z.strictObject({ email: z.string(), privateKey: z.string() })])
    .optional(),
  project: z.string().optional(),
  location: z.string().optional(),
});

export const transcriptionOptions = extractionOptions.extend({
  diarization: z.boolean().optional(),
  ollama: z
    .strictObject({ host: z.string(), headers: z.record(z.string(), z.string()).optional() })
    .optional(),
});

const counter = z.int().nonnegative().default(0);
const amount = z.number().nonnegative().default(0);

export const mediaMetrics = z.object({
  totalRequests: counter,
  totalRetries: counter,
  totalCacheHits: counter,
  totalErrors: counter,
  totalFailures: counter,
  totalInputTokens: counter,
  totalOutputTokens: counter,
  totalCost: amount,
  totalUncachedCost: amount,
  totalDurationMs: amount,
});

export type Metrics = z.output<typeof mediaMetrics>;

export function mediaProvider(
  options: z.output<typeof transcriptionOptions>,
  operation: "transcription" | "extraction",
) {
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
            (operation === "transcription"
              ? process.env.AI_TRANSCRIPTION_PROVIDER
              : process.env.AI_EXTRACTION_PROVIDER) ??
              process.env.AI_PROVIDER ??
              "gemini",
          ));
  if ((gemini && provider === "ollama") || (options.ollama && provider === "gemini")) {
    throw new Error(`Use ${operation} settings for only one provider.`);
  }
  if (provider === "ollama" && options.diarization) {
    throw new Error("Speaker diarization is only available with Gemini.");
  }
  return provider;
}

export function recordUsage(
  result: {
    durationMs: number;
    fromCache: boolean;
    estimatedCost?: number | null;
    promptTokenCount?: number | null;
    outputTokenCount?: number | null;
  },
  usage: Metrics,
  metrics?: Metrics,
) {
  const cost = result.estimatedCost ?? 0;
  for (const totals of [usage, metrics]) {
    if (!totals) continue;
    if (result.fromCache) totals.totalCacheHits++;
    totals.totalDurationMs += result.durationMs;
    totals.totalInputTokens += result.promptTokenCount ?? 0;
    totals.totalOutputTokens += result.outputTokenCount ?? 0;
    totals.totalCost += cost;
    if (!result.fromCache) totals.totalUncachedCost += cost;
  }
}
