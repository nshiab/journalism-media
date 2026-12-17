import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, parse, relative, sep } from "node:path";
import { z } from "zod";
import mediaFiles, { fileInfo, type MediaFile } from "./helpers/mediaFiles.ts";
import clipWindows from "./helpers/clipWindows.ts";
import transcribe, {
  transcriptionMetrics,
  transcriptionOptions,
  transcriptionProvider,
  type TimedText,
} from "./helpers/transcribe.ts";
import splitText from "./helpers/splitText.ts";

const timing = z
  .strictObject({
    seconds: z.number().positive().default(30),
    overlap: z.number().nonnegative().default(5),
    tolerance: z.number().nonnegative().optional(),
  })
  .refine(({ seconds, overlap }) => overlap < seconds, "Overlap must be shorter than each clip.");

const settings = z.strictObject({
  audio: timing.prefault({}),
  video: timing.prefault({}),
  pdf: z.strictObject({ pages: z.int().positive().default(1) }).prefault({}),
  text: z
    .union([
      z.strictObject({ paragraphs: z.int().positive() }),
      z
        .strictObject({
          words: z.int().positive().default(500),
          tolerance: z.int().nonnegative().optional(),
        })
        .refine(
          ({ words, tolerance }) => tolerance === undefined || tolerance < words,
          "Tolerance must be smaller than the word target.",
        ),
    ])
    .prefault({}),
  transcription: z
    .union([z.boolean(), transcriptionOptions])
    .default(false)
    .transform((value) => {
      if (!value) return undefined;
      const options = value === true ? {} : value;
      return { ...options, provider: transcriptionProvider(options) };
    }),
  metrics: transcriptionMetrics.optional(),
  verbose: z.boolean().default(false),
  skip: z.boolean().default(false),
});

type Plan = {
  options: z.output<typeof settings>;
  transcripts: Map<string, TimedText[]>;
  skippedRecordings: Map<string, number[]>;
  started: number;
};

async function* segments(
  { source, type }: MediaFile,
  { options, transcripts, skippedRecordings }: Plan,
) {
  const existing = skippedRecordings.get(source);
  if (existing) {
    for (const index of existing) yield { index, write: undefined };
    return;
  }
  if (type === "text") {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await readFile(source),
    );
    for (const part of splitText(text, options.text)) {
      yield { words: part.words, write: (path: string) => writeFile(path, part.text) };
    }
    return;
  }

  if (type === "pdf") {
    const { PDFDocument } = await import("@pdfme/pdf-lib");
    const pdf = await PDFDocument.load(await readFile(source));
    const total = pdf.getPageCount();
    for (let pageStart = 1; pageStart <= total; pageStart += options.pdf.pages) {
      const pageEnd = Math.min(total, pageStart + options.pdf.pages - 1);
      yield {
        pageStart,
        pageEnd,
        async write(path: string) {
          const part = await PDFDocument.create();
          const indices = Array.from(
            { length: pageEnd - pageStart + 1 },
            (_, i) => pageStart - 1 + i,
          );
          for (const page of await part.copyPages(pdf, indices)) part.addPage(page);
          await writeFile(path, await part.save());
        },
      };
    }
    return;
  }

  const media = await import("mediabunny");
  const wav = extname(source).toLowerCase() === ".wav";
  const input = new media.Input({
    source: new media.FilePathSource(source),
    formats: [type === "video" ? media.MP4 : wav ? media.WAVE : media.MP3],
  });
  try {
    const audio = await input.getPrimaryAudioTrack();
    const video = await input.getPrimaryVideoTrack();
    if (type === "video" ? !video : !audio) throw new Error(`Missing ${type} track in ${source}.`);
    const tracks = [...(video ? [video] : []), ...(audio ? [audio] : [])];
    const first = Math.max(0, await input.getFirstTimestamp(tracks));
    const last = await input.computeDuration(tracks);
    if (!Number.isFinite(last) || last <= first) throw new Error(`Invalid duration for ${source}.`);
    const speech = transcripts.get(source);
    // A few milliseconds of MP3 encoder padding can otherwise create an extra clip.
    const padding = type === "audio" && !wav ? 0.05 : 0;
    for (const clip of clipWindows(first, last, options[type], speech, padding)) {
      yield {
        start: clip.start,
        end: clip.end,
        duration: clip.duration,
        transcript: clip.transcript,
        async write(path: string) {
          const format =
            type === "video"
              ? new media.Mp4OutputFormat()
              : wav
                ? new media.WavOutputFormat()
                : new media.Mp3OutputFormat();
          const conversion = await media.Conversion.init({
            input,
            output: new media.Output({ format, target: new media.FilePathTarget(path) }),
            tracks: "primary",
            trim: { start: clip.start, end: clip.end },
            copy: wav ? false : { mode: "forced", shiftTolerance: type === "audio" ? Infinity : 0 },
            showWarnings: false,
          });
          if (!conversion.isValid || conversion.discardedTracks.length) {
            throw new Error(`Cannot split ${source} without dropping a primary track.`);
          }
          await conversion.execute();
        },
      };
    }
  } finally {
    input.dispose();
  }
}

// Index only filenames that splitMedia can produce, including indices above 999.
async function numberedParts(directory: string) {
  const parts = new Map<string, number[]>();
  for (const filename of await readdir(directory)) {
    const { name, ext } = parse(filename);
    const separator = name.lastIndexOf("-");
    if (separator < 0) continue;
    const suffix = name.slice(separator + 1);
    const index = Number(suffix);
    if (!Number.isSafeInteger(index) || index < 1 || String(index).padStart(3, "0") !== suffix)
      continue;
    const key = name.slice(0, separator) + ext;
    const indices = parts.get(key) ?? [];
    indices.push(index);
    parts.set(key, indices);
  }
  return parts;
}

// Check each directory component so a symlink cannot redirect output.
async function processFiles(
  files: MediaFile[],
  root: string,
  plan: Plan,
  phase: "recordings" | "check" | "write",
) {
  const { options: config } = plan;
  const checkOnly = phase !== "write";
  const directories = new Map<string, Map<string, number[]>>();
  const results = [];
  const log = config.verbose && !checkOnly;
  let skipped = 0;
  for (const [position, file] of files.entries()) {
    const { dir, name, ext } = parse(file.name);
    let directory = root;
    for (const component of dir.split(sep)) {
      directory = join(directory, component);
      const entry = await fileInfo(directory);
      if (entry && !entry.isDirectory()) throw new Error(`Unsafe output directory: ${directory}`);
      if (!entry && !checkOnly) await mkdir(directory);
    }
    if (checkOnly && !(await fileInfo(directory))) continue;

    async function destination(index: number) {
      const path = join(directory, `${name}-${String(index).padStart(3, "0")}${ext}`);
      const entry = await fileInfo(path);
      if (entry && !entry.isFile()) throw new Error(`Unsafe output path: ${path}`);
      if (entry && !config.skip) {
        throw new Error(
          `Output file ${path} already exists. Set skip: true to keep existing files or choose another output directory.`,
        );
      }
      return { path, entry };
    }

    if (phase === "recordings") {
      if (!config.skip) {
        await destination(1);
        continue;
      }
      let parts = directories.get(directory);
      if (!parts) {
        parts = await numberedParts(directory);
        directories.set(directory, parts);
      }
      const indices = parts.get(name + ext);
      if (indices) {
        for (const index of indices) await destination(index);
        plan.skippedRecordings.set(
          file.source,
          indices.sort((a, b) => a - b),
        );
        if (config.verbose)
          console.log(
            `${file.name} — Skipping transcription and splitting because ${indices.length} output ${indices.length === 1 ? "clip already exists" : "clips already exist"}`,
          );
      }
      continue;
    }
    const label = `[File ${position + 1} of ${files.length}] ${file.name}`;
    if (log && !plan.skippedRecordings.has(file.source)) console.log(`${label} — Splitting`);
    let count = 0;
    let kept = 0;
    for await (const part of segments(file, plan)) {
      count++;
      const index = part.index ?? count;
      const { path, entry } = await destination(index);
      if (checkOnly) continue;
      if (entry) {
        kept++;
        if (log) console.log(`Skipped ${relative(root, path)} — output file already exists`);
      } else if (part.write) await writePart(path, part.write);
      else throw new Error(`Output file disappeared during processing: ${path}`);
      results.push({
        source: file.source,
        path,
        type: file.type,
        index,
        start: part.start ?? null,
        end: part.end ?? null,
        duration: part.duration ?? null,
        pageStart: part.pageStart ?? null,
        pageEnd: part.pageEnd ?? null,
        words: part.words ?? null,
        ...(config.transcription && { transcript: part.transcript ?? null }),
      });
    }
    if (!checkOnly) plan.transcripts.delete(file.source);
    if (log) {
      skipped += kept;
      const unit = file.type === "video" || file.type === "audio" ? "clip" : "output file";
      const created = count - kept;
      console.log(
        `${label} — ${created} ${unit}${created === 1 ? "" : "s"} created, ${kept} skipped`,
      );
    }
  }
  if (log) {
    const seconds = ((performance.now() - plan.started) / 1000).toFixed(2);
    console.log(
      `Finished in ${seconds}s. ${results.length - skipped} output file${results.length - skipped === 1 ? "" : "s"} created, ${skipped} skipped.`,
    );
  }
  return results;
}

// Publish only completed files and never overwrite a concurrent writer.
async function writePart(path: string, write: (path: string) => Promise<void>) {
  const directory = dirname(path);
  const temporary = join(directory, crypto.randomUUID() + ".tmp");
  try {
    await write(temporary);
    await link(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Split local video, audio, PDFs and UTF-8 text into files for later processing.
 * Subdirectories are preserved. By default, an existing output file causes
 * an error before any new parts are written. Set `skip: true` to keep existing
 * files. Skipped paths are included in the results. Use a fresh directory if
 * inputs or settings change because existing files are not verified.
 *
 * Text segments have leading and trailing whitespace removed. Internal spacing
 * and line breaks are preserved. Blank text files produce no parts.
 *
 * MP4 and MP3 clips copy encoded data, so playback can extend beyond the
 * requested window to accommodate keyframes or audio packets. Only primary
 * video and audio tracks are included. WAV clips use PCM audio.
 *
 * Install `@nshiab/journalism-ai` to enable transcription. With `transcription: true`,
 * set `AI_TRANSCRIPTION_MODEL` and optionally `AI_TRANSCRIPTION_PROVIDER`
 * (defaults to `AI_PROVIDER`, then Gemini). Gemini receives audio from MP4,
 * MP3 or WAV. Ollama accepts WAV only. Transcription is off by default.
 * Audio over 15 minutes is transcribed in roughly ten-minute sections with
 * five seconds of overlap. Timestamps are mapped back to the original file.
 * Transcript timing and matches at joins are approximate. Check quotes against
 * the source. A failed transcription stops processing.
 *
 * With transcription, clip ends favor sentence endings, pauses, then word
 * or segment endings within the tolerance. Overlapping clips can repeat text.
 * Clips without timed speech are still written. With transcription and `skip: true`,
 * any existing numbered clip skips the entire recording before transcription.
 * Its existing clips have null timing and transcript fields. Missing clips are
 * not recreated. Other files still have only their missing parts written.
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * const parts = await splitMedia("interviews", "clips", {
 *   video: { seconds: 30, overlap: 5 },
 *   audio: { seconds: 30, overlap: 5 },
 *   verbose: true,
 *   pdf: { pages: 1 },
 *   text: { words: 500, tolerance: 100 },
 * });
 * console.log(parts);
 * ```
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * const parts = await splitMedia("interviews", "clips", { skip: true });
 * console.log(parts.map((part) => part.path));
 * ```
 * @example
 * ```ts
 * const metrics = {};
 * const clips = await splitMedia("interview.mp4", "clips", {
 *   metrics,
 *   transcription: { provider: "gemini", vertex: true, concurrency: 3 },
 *   video: { seconds: 30, overlap: 5, tolerance: 5 },
 * });
 * console.log(metrics);
 * console.log(clips.map(({ start, end, transcript }) => ({ start, end, transcript })));
 * ```
 * @example
 * ```ts
 * const clips = await splitMedia("interview.wav", "clips", {
 *   transcription: { provider: "ollama" },
 * });
 * console.log(clips[0].transcript);
 * ```
 * @param source File, folder (recursive), glob (`*` or `**`), or array of paths.
 * Folders and globs select MP4, MP3, WAV, PDF, TXT and MD files.
 * @param output Directory for numbered parts. Cannot contain the source.
 * @param options Split settings. Audio and video default to 30 seconds with
 * 5 seconds of overlap. PDFs default to one page. Text targets 500 whitespace-separated
 * words with a tolerance of 20% in words, preferring blank lines, then sentence
 * endings. Use `text: { paragraphs: 3 }` instead to group whole paragraphs.
 * Set `skip` to keep existing output files instead of throwing (default false).
 * @param options.metrics Pass an empty object to collect transcription totals.
 * Reuse it across calls to accumulate requests, cache hits, errors, input and
 * output tokens, estimated costs in USD and request time in milliseconds.
 * Tokens, `totalCost` and `totalDurationMs` include the original usage of cached
 * results. Only fresh results add to `totalUncachedCost`. Missing usage counts
 * as zero. Failed requests can still incur charges.
 * @param options.verbose Log source files, transcription sections, model, timing,
 * usage, cache hits and output counts. Skipped files are listed by name with
 * the reason. Logs omit transcript text and credentials. Defaults to `false`.
 * @param options.transcription Set to `true` to use environment settings or pass
 * a provider and model. Gemini accepts `apiKey` or Vertex settings (`vertex`,
 * `project`, `location`, `credentials`). Use `ollama` to set a custom host and
 * headers. Journalism AI caches transcripts in `.journalism-cache` by default.
 * Set `cache: false` to disable this. Set `concurrency` to a positive integer
 * to limit simultaneous transcription requests across files and sections
 * within this call (default 1). Results stay in source order. A failure stops
 * new requests and waits for active requests to settle before cleanup.
 * @param options.audio Audio clip length, overlap and optional tolerance in seconds.
 * Tolerance defaults to 5 with transcription, capped at half the difference
 * between length and overlap. Use 0 for fixed timing.
 * @param options.video Video clip timing in seconds, with the same settings as audio.
 * @returns One row per part with absolute source and output paths, type,
 * one-based index, requested start, end and duration in seconds, inclusive
 * one-based pageStart and pageEnd, and words. Enabling transcription adds a
 * `transcript` field for the clip. Inapplicable values are null.
 * @category Media
 */
export default async function splitMedia(
  source: string | string[],
  output: string,
  options: {
    video?: { seconds?: number; overlap?: number; tolerance?: number };
    audio?: { seconds?: number; overlap?: number; tolerance?: number };
    pdf?: { pages?: number };
    text?:
      | { words?: number; tolerance?: number; paragraphs?: never }
      | { paragraphs: number; words?: never; tolerance?: never };
    transcription?:
      | boolean
      | {
          provider?: "gemini" | "ollama";
          model?: string;
          concurrency?: number;
          cache?: boolean;
          apiKey?: string;
          vertex?: boolean;
          project?: string;
          location?: string;
          credentials?: string | { email: string; privateKey: string };
          ollama?: { host: string; headers?: { [key: string]: string } };
        };
    metrics?: {
      totalRequests?: number;
      totalCacheHits?: number;
      totalErrors?: number;
      totalInputTokens?: number;
      totalOutputTokens?: number;
      totalCost?: number;
      totalUncachedCost?: number;
      totalDurationMs?: number;
    };
    verbose?: boolean;
    skip?: boolean;
  } = {},
) {
  const started = performance.now();
  const config = settings.parse(options);
  // Zod returns a copy. Keep the caller's object so concurrent calls share totals.
  if (options.metrics && config.metrics)
    config.metrics = Object.assign(options.metrics, config.metrics);
  const { destination, files } = await mediaFiles(source, output);
  if (config.verbose)
    console.log(`Found ${files.length} source ${files.length === 1 ? "file" : "files"}.`);
  const plan: Plan = {
    options: config,
    transcripts: new Map(),
    skippedRecordings: new Map(),
    started,
  };
  const created = await mkdir(destination, { recursive: true });
  const check = !created && !config.skip;
  const recordings = files.filter(({ type }) => type === "audio" || type === "video");
  if (config.transcription && recordings.length) {
    if (!created) await processFiles(recordings, destination, plan, "recordings");
    const pending = recordings.filter(({ source }) => !plan.skippedRecordings.has(source));
    if (
      config.transcription.provider === "ollama" &&
      pending.some(({ source }) => extname(source).toLowerCase() !== ".wav")
    ) {
      throw new Error("Ollama transcription requires a WAV file.");
    }
    if (pending.length) {
      await transcribe(
        pending,
        config.transcription,
        plan.transcripts,
        config.verbose,
        config.metrics,
      );
    } else if (config.verbose) {
      console.log("Transcription skipped for all recordings. 0 requests, 0 cache hits.");
    }
  } else if (config.verbose) {
    console.log(
      config.transcription ? "No audio or video files to transcribe." : "Transcription disabled.",
    );
  }
  // A conflict late in a batch must not leave earlier files half processed.
  if (check) await processFiles(files, destination, plan, "check");
  return processFiles(files, destination, plan, "write");
}
