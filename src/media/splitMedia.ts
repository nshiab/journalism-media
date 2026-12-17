import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, join, parse, sep } from "node:path";
import { z } from "zod";
import mediaFiles, { fileInfo, type MediaFile } from "./helpers/mediaFiles.ts";
import formatTranscription from "./helpers/formatTranscription.ts";
import clipWindows from "./helpers/clipWindows.ts";
import transcribe, {
  transcriptionMetrics,
  transcriptionOptions,
  transcriptionProvider,
  type Transcript,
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
  skip: z.boolean().default(true),
});

const metadata = z.array(
  z.strictObject({
    source: z.string(),
    path: z.string(),
    type: z.enum(["audio", "video", "text", "pdf"]),
    index: z.int().positive(),
    start: z.number().nullable(),
    end: z.number().nullable(),
    duration: z.number().nullable(),
    pageStart: z.int().nullable(),
    pageEnd: z.int().nullable(),
    words: z.int().nullable(),
    transcription: z.string().nullable().optional(),
  }),
);

type Rows = z.output<typeof metadata>;

async function* segments(
  { source, type }: MediaFile,
  options: z.output<typeof settings>,
  transcript?: Transcript,
) {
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
    const speech = transcript?.units;
    // A few milliseconds of MP3 encoder padding can otherwise create an extra clip.
    const padding = type === "audio" && !wav ? 0.05 : 0;
    for (const clip of clipWindows(first, last, options[type], speech, padding)) {
      yield {
        start: clip.start,
        end: clip.end,
        duration: clip.duration,
        transcription: clip.transcript,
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

function partName(file: MediaFile, index: number) {
  const { name, ext } = parse(file.name);
  return `${name}-${String(index).padStart(3, "0")}${ext}`;
}

// Never follow a symlink inside the output tree.
async function outputFolder(root: string, file: MediaFile, createParents: boolean) {
  let directory = root;
  for (const component of file.name.split(sep)) {
    directory = join(directory, component);
    const entry = await fileInfo(directory);
    if (entry && !entry.isDirectory()) throw new Error(`Unsafe output directory: ${directory}`);
    if (!entry && createParents && directory !== join(root, file.name)) await mkdir(directory);
  }
  return directory;
}

async function restore(file: MediaFile, directory: string) {
  const outputs = new Set<string>();
  const recording = file.type === "audio" || file.type === "video";
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = entry.name;
    const index = Number(parse(name).name.match(/-(\d+)$/)?.[1]);
    const numbered = Number.isSafeInteger(index) && index > 0 && name === partName(file, index);
    if (
      !numbered &&
      name !== "metadata.json" &&
      name !== "metrics.json" &&
      !(recording && name === "transcription.txt")
    )
      continue;
    if (!entry.isFile()) throw new Error(`Unsafe output file: ${join(directory, name)}`);
    outputs.add(name);
  }
  const path = join(directory, "metadata.json");
  if (!outputs.has("metadata.json")) return { outputs, missing: "metadata.json" };
  const rows = metadata.parse(JSON.parse(await readFile(path, "utf8")));
  for (const [i, row] of rows.entries()) {
    const expected = join(directory, partName(file, i + 1));
    if (
      row.source !== file.source ||
      row.path !== expected ||
      row.index !== i + 1 ||
      row.type !== file.type
    )
      throw new Error(`Metadata does not match ${file.name}. Use a fresh output directory.`);
  }
  for (const row of rows) {
    const name = partName(file, row.index);
    if (!outputs.has(name)) return { outputs, missing: name };
  }
  if (rows.some((row) => row.transcription != null) && !outputs.has("transcription.txt"))
    return { outputs, missing: "transcription.txt" };
  return { rows, hasMetrics: outputs.has("metrics.json") };
}

// Publish each source folder only after all parts and metadata are complete.
async function writeSource(
  file: MediaFile,
  root: string,
  config: z.output<typeof settings>,
  transcript?: Transcript,
  previous?: Set<string>,
) {
  const directory = await outputFolder(root, file, true);
  await using temporary = await mkdtempDisposable(join(dirname(directory), ".parts-"));
  const rows: Rows = [];
  for await (const part of segments(file, config, transcript)) {
    const index = rows.length + 1;
    const filename = partName(file, index);
    await part.write(join(temporary.path, filename));
    rows.push({
      source: file.source,
      path: join(directory, filename),
      type: file.type,
      index,
      start: part.start ?? null,
      end: part.end ?? null,
      duration: part.duration ?? null,
      pageStart: part.pageStart ?? null,
      pageEnd: part.pageEnd ?? null,
      words: part.words ?? null,
      ...(config.transcription && { transcription: part.transcription ?? null }),
    });
  }
  if (transcript?.sections) {
    await writeFile(join(temporary.path, "transcription.txt"), formatTranscription(transcript));
  }
  const usage = transcript?.metrics ?? transcriptionMetrics.parse({});
  await writeFile(join(temporary.path, "metrics.json"), JSON.stringify(usage, null, 2) + "\n");
  await writeFile(join(temporary.path, "metadata.json"), JSON.stringify(rows, null, 2) + "\n");
  if (!previous) {
    await rename(temporary.path, directory);
  } else {
    // Metadata marks a complete run. Publish it last so an interrupted repair is retried.
    if (previous.delete("metadata.json")) await unlink(join(directory, "metadata.json"));
    for (const name of await readdir(temporary.path)) {
      if (name === "metadata.json") continue;
      await rename(join(temporary.path, name), join(directory, name));
      previous.delete(name);
    }
    for (const name of previous) await unlink(join(directory, name));
    await rename(join(temporary.path, "metadata.json"), join(directory, "metadata.json"));
  }
  return rows;
}

/**
 * Split local video, audio, PDFs and UTF-8 text into files for later processing.
 * Each source gets a folder named after the file including its extension.
 * Subdirectories are preserved. The folder contains numbered parts and a
 * `metadata.json` array with the rows returned for that source. A separate
 * `metrics.json` records usage for that source, even when `metrics` is omitted. By default,
 * complete folders are restored before transcription or splitting. Missing
 * metadata, a numbered part or a transcript for saved speech triggers a full
 * rebuild of that source using the current settings. Unrelated files are kept.
 * Use a fresh output directory if inputs or settings change.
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
 * Clips without timed speech are still written. Each transcribed recording
 * gets one `transcription.txt` with timestamps relative to the original recording.
 * Gemini requests speaker labels by default. For multiple sections, each
 * heading warns that speaker numbers identify voices only within that section.
 * Labels and timestamps stay out of the plain text returned for each clip.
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
 * console.log(clips.map(({ start, end, transcription }) => ({ start, end, transcription })));
 * ```
 * @example
 * ```ts
 * const clips = await splitMedia("interview.wav", "clips", {
 *   transcription: { provider: "ollama" },
 * });
 * console.log(clips[0].transcription);
 * ```
 * @param source File, folder (recursive), glob (`*` or `**`), or array of paths.
 * Folders and globs select MP4, MP3, WAV, PDF, TXT and MD files.
 * @param output Directory for numbered parts. Cannot contain the source.
 * @param options Split settings. Audio and video default to 30 seconds with
 * 5 seconds of overlap. PDFs default to one page. Text targets 500 whitespace-separated
 * words with a tolerance of 20% in words, preferring blank lines, then sentence
 * endings. Use `text: { paragraphs: 3 }` instead to group whole paragraphs.
 * `skip` defaults to `true`. Set it to `false` to throw when a source folder
 * already exists, before any transcription requests or new parts are written.
 * @param options.metrics Pass an empty object to collect transcription totals.
 * Reuse it across calls to accumulate requests, cache hits, errors, input and
 * output tokens, estimated costs in USD and request time in milliseconds.
 * Tokens, `totalCost` and `totalDurationMs` include original usage from cached
 * responses and restored folders. Folder restores leave requests, cache hits,
 * errors and `totalUncachedCost` unchanged. Only successful fresh requests add
 * to `totalUncachedCost`. Missing usage counts as zero. Failed requests can
 * still incur charges.
 * @param options.verbose Log source files, transcription sections, model, timing,
 * usage, cache hits and output counts. Skipped files are listed by name with
 * the reason. Logs omit transcript text and credentials. Defaults to `false`.
 * @param options.transcription Set to `true` to use environment settings or pass
 * a provider and model. Gemini accepts `apiKey` or Vertex settings (`vertex`,
 * `project`, `location`, `credentials`). Set `diarization: false` to disable
 * Gemini speaker labels. Ollama does not support speaker labels.
 * Use `ollama` to set a custom host and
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
 * plain-text `transcription` field for the clip. Inapplicable values are null.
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
          diarization?: boolean;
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
  const restored = new Map<string, Rows>();
  const repairs = new Map<string, Set<string>>();
  const transcripts = new Map<string, Transcript>();
  const created = await mkdir(destination, { recursive: true });
  // Resolve the whole batch before sending audio or creating new parts.
  if (!created) {
    for (const file of files) {
      const directory = await outputFolder(destination, file, false);
      if (!(await fileInfo(directory))) continue;
      if (!config.skip)
        throw new Error(
          `Output directory ${directory} already exists. Set skip: true to load saved parts or choose another output directory.`,
        );
      const { rows, outputs, missing, hasMetrics } = await restore(file, directory);
      if (!rows) {
        repairs.set(file.source, outputs);
        if (config.verbose) console.log(`Reprocessing ${file.name} — missing ${missing}.`);
        continue;
      }
      if (config.metrics && hasMetrics) {
        const usage = transcriptionMetrics.parse(
          JSON.parse(await readFile(join(directory, "metrics.json"), "utf8")),
        );
        config.metrics.totalInputTokens += usage.totalInputTokens;
        config.metrics.totalOutputTokens += usage.totalOutputTokens;
        config.metrics.totalCost += usage.totalCost;
        config.metrics.totalDurationMs += usage.totalDurationMs;
      } else if (config.metrics && config.verbose) {
        console.log(`${file.name} — Missing metrics.json. Original usage is unavailable.`);
      }
      restored.set(file.source, rows);
      if (config.verbose)
        console.log(
          `Skipped ${file.name} — output folder already exists. Loaded ${rows.length} ${rows.length === 1 ? "part" : "parts"} from metadata.json.`,
        );
    }
  }

  const recordings = files.filter(({ type }) => type === "audio" || type === "video");
  if (config.transcription && recordings.length) {
    const pending = recordings.filter(({ source }) => !restored.has(source));
    if (
      config.transcription.provider === "ollama" &&
      pending.some(({ source }) => extname(source).toLowerCase() !== ".wav")
    )
      throw new Error("Ollama transcription requires a WAV file.");
    if (pending.length) {
      await transcribe(pending, config.transcription, transcripts, config.verbose, config.metrics);
    } else if (config.verbose) {
      console.log("Transcription skipped for all recordings. 0 requests, 0 cache hits.");
    }
  } else if (config.verbose) {
    console.log(
      config.transcription ? "No audio or video files to transcribe." : "Transcription disabled.",
    );
  }

  const results: Rows = [];
  let skipped = 0;
  for (const [position, file] of files.entries()) {
    const label = `[File ${position + 1} of ${files.length}] ${file.name}`;
    const saved = restored.get(file.source);
    if (config.verbose && !saved) console.log(`${label} — Splitting`);
    const rows =
      saved ??
      (await writeSource(
        file,
        destination,
        config,
        transcripts.get(file.source),
        repairs.get(file.source),
      ));
    transcripts.delete(file.source);
    for (const row of rows) results.push(row);
    if (saved) skipped += rows.length;
    if (config.verbose) {
      const unit = file.type === "video" || file.type === "audio" ? "clip" : "output file";
      const count = saved ? 0 : rows.length;
      console.log(
        `${label} — ${count} ${unit}${count === 1 ? "" : "s"} created, ${saved?.length ?? 0} skipped`,
      );
    }
  }
  if (config.verbose) {
    const seconds = ((performance.now() - started) / 1000).toFixed(2);
    const count = results.length - skipped;
    console.log(
      `Finished in ${seconds}s. ${count} output file${count === 1 ? "" : "s"} created, ${skipped} skipped.`,
    );
  }
  return results;
}
