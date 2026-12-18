import {
  copyFile,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, parse, sep } from "node:path";
import { z } from "zod";
import mediaFiles, { fileInfo, type MediaFile } from "./helpers/mediaFiles.ts";
import formatTranscription from "./helpers/formatTranscription.ts";
import clipWindows from "./helpers/clipWindows.ts";
import transcribe, { type Transcript } from "./helpers/transcribe.ts";
import {
  extractionOptions,
  mediaMetrics,
  mediaProvider,
  transcriptionOptions,
} from "./helpers/mediaAI.ts";
import createExtractor, { type Extractor, mapLimited } from "./helpers/extract.ts";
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
      return { ...options, provider: mediaProvider(options, "transcription") };
    }),
  extraction: z
    .union([z.boolean(), extractionOptions])
    .default(false)
    .transform((value) => {
      if (!value) return undefined;
      const options = value === true ? {} : value;
      return { ...options, provider: mediaProvider(options, "extraction") };
    }),
  metrics: mediaMetrics.optional(),
  verbose: z.boolean().default(false),
  skip: z.boolean().default(true),
});

const metadata = z.array(
  z.strictObject({
    source: z.string(),
    path: z.string(),
    type: z.enum(["audio", "video", "text", "pdf", "image"]),
    index: z.int().positive(),
    start: z.number().nonnegative().nullable(),
    end: z.number().positive().nullable(),
    duration: z.number().positive().nullable(),
    pageStart: z.int().positive().nullable(),
    pageEnd: z.int().positive().nullable(),
    words: z.int().positive().nullable(),
    transcription: z.string().nullable().optional(),
    extraction: z.string().nullable().optional(),
  }),
);

type Rows = z.output<typeof metadata>;

async function* segments(
  { source, type }: MediaFile,
  options: z.output<typeof settings>,
  transcript?: Transcript,
) {
  if (type === "image") {
    yield { write: (path: string) => copyFile(source, path) };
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
          // Keep identical parts byte-stable so repairs can use the model cache.
          const part = await PDFDocument.create({ updateMetadata: false });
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
  if (file.type === "image") return basename(file.name);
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
    if (!entry && createParents && directory !== join(root, file.name))
      await mkdir(directory, { recursive: true });
  }
  return directory;
}

function validPart(row: Rows[number]) {
  const { start, end, duration, pageStart, pageEnd, words } = row;
  if (row.type !== "pdf" && row.type !== "image" && row.extraction != null) return false;
  if (row.type === "audio" || row.type === "video") {
    return (
      start !== null &&
      end !== null &&
      duration === end - start &&
      pageStart === null &&
      pageEnd === null &&
      words === null
    );
  }
  if (start !== null || end !== null || duration !== null || row.transcription != null)
    return false;
  if (row.type === "pdf")
    return pageStart !== null && pageEnd !== null && pageEnd >= pageStart && words === null;
  return (
    pageStart === null &&
    pageEnd === null &&
    (row.type === "image" ? words === null : words !== null)
  );
}

async function restore(file: MediaFile, directory: string, config: z.output<typeof settings>) {
  const outputs = new Set<string>();
  const recording = file.type === "audio" || file.type === "video";
  const document = file.type === "image" || file.type === "pdf";
  const markdown = recording ? "transcription.md" : document ? "extraction.md" : undefined;
  const generating = recording ? config.transcription : document && config.extraction;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = entry.name;
    const index = Number(parse(name).name.match(/-(\d+)$/)?.[1]);
    const part =
      file.type === "image"
        ? name === basename(file.name)
        : Number.isSafeInteger(index) && index > 0 && name === partName(file, index);
    if (!part && name !== "metadata.json" && name !== "metrics.json" && name !== markdown) continue;
    if (!entry.isFile()) throw new Error(`Unsafe output file: ${join(directory, name)}`);
    outputs.add(name);
  }
  // Markdown may be handwritten. Never remove it as a stale part.
  const hasMarkdown = markdown && outputs.delete(markdown);
  function repair(missing: string, generated: boolean) {
    if (markdown && hasMarkdown && generating && !generated) {
      throw new Error(
        `Cannot overwrite ${join(directory, markdown)}. Use a fresh output directory.`,
      );
    }
    return { outputs, missing };
  }
  if (!outputs.has("metadata.json")) {
    // Request or cache usage can identify a previous AI run.
    if (hasMarkdown && generating && outputs.has("metrics.json")) {
      const usage = mediaMetrics.parse(
        JSON.parse(await readFile(join(directory, "metrics.json"), "utf8")),
      );
      return repair("metadata.json", usage.totalRequests > 0 || usage.totalCacheHits > 0);
    }
    return repair("metadata.json", false);
  }
  const rows = metadata.parse(JSON.parse(await readFile(join(directory, "metadata.json"), "utf8")));
  if (recording && !rows.length) throw new Error(`Empty recording metadata for ${file.name}.`);
  if ((file.type === "image" && rows.length !== 1) || (file.type === "pdf" && !rows.length))
    throw new Error(`Invalid document metadata for ${file.name}.`);
  for (const [i, row] of rows.entries()) {
    const expected = join(directory, partName(file, i + 1));
    if (
      row.source !== file.source ||
      row.path !== expected ||
      row.index !== i + 1 ||
      row.type !== file.type ||
      !validPart(row)
    )
      throw new Error(`Metadata does not match ${file.name}. Use a fresh output directory.`);
  }
  const generated = recording
    ? rows.some((row) => row.transcription != null)
    : document && rows.some((row) => row.extraction !== undefined);
  for (const row of rows) {
    const name = partName(file, row.index);
    if (!outputs.has(name)) return repair(name, generated);
  }
  if (markdown && generated && !hasMarkdown) return repair(markdown, true);
  return { rows, hasMetrics: outputs.has("metrics.json") };
}

// Publish each source folder only after all parts and metadata are complete.
async function writeSource(
  file: MediaFile,
  root: string,
  config: z.output<typeof settings>,
  transcript?: Transcript,
  previous?: Set<string>,
  extract?: Extractor,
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
      ...(config.extraction && { extraction: null }),
    });
  }
  if (transcript?.sections) {
    await writeFile(join(temporary.path, "transcription.md"), formatTranscription(transcript));
  }
  const usage = transcript?.metrics ?? mediaMetrics.parse({});
  const { type } = file;
  if (extract && (type === "pdf" || type === "image")) {
    const blocks = await mapLimited(rows, config.extraction?.concurrency ?? 1, async (row) => {
      const heading =
        type === "image"
          ? ""
          : row.pageStart === row.pageEnd
            ? `Page ${row.pageStart}`
            : `Pages ${row.pageStart}–${row.pageEnd}`;
      const label = heading ? `${file.name} — ${heading}` : file.name;
      row.extraction = await extract(join(temporary.path, basename(row.path)), type, label, usage);
      return [heading && `# ${heading}`, row.extraction].filter(Boolean).join("\n\n");
    });
    const content = blocks.join("\n\n");
    await writeFile(join(temporary.path, "extraction.md"), content ? content + "\n" : "");
  }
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
 * Splits local video, audio, PDFs and text, copies images and returns one row per part.
 * For example, `splitMedia("raw", "parts")` splits `raw/may/interview.mp3` into
 * `parts/may/interview.mp3/interview-001.mp3`, `interview-002.mp3` and so on.
 *
 * Each folder includes `metadata.json` with the returned rows and `metrics.json`
 * with the source's AI usage. Completed folders are reused by default.
 * Choose a new output folder when changing files or settings.
 *
 * MP4 and MP3 playback can extend beyond the requested times to include complete
 * frames or audio packets. Only the primary video and audio tracks are kept.
 *
 * For transcription or extraction, install `@nshiab/journalism-ai`.
 * To transcribe recordings, set
 * `AI_TRANSCRIPTION_MODEL` or pass `transcription.model`. Gemini receives audio
 * from MP4, MP3 or WAV files. Ollama accepts WAV files only.
 *
 * Transcription adjusts cuts to favor sentence endings, pauses, then word or
 * segment endings. Overlapping clips can share text. When a cut falls inside
 * an Ollama segment, clip text assumes the words are evenly spaced.
 * Each transcribed recording gets one `transcription.md` with timestamps
 * from the original recording.
 * Audio over 15 minutes is transcribed in roughly ten-minute sections with
 * five seconds of overlap. With diarization enabled, speaker labels restart
 * in each section. Check quotes and speaker identities against the recording.
 *
 * Extraction sends each image or PDF part to a model to read visible text
 * and tables as Markdown. Each source gets one `extraction.md` with page
 * headings for PDFs. Check quotations and figures against the original.
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * const parts = await splitMedia("data/raw", "data/parts", {
 *   video: { seconds: 60, overlap: 5 },
 *   pdf: { pages: 2 },
 *   text: { paragraphs: 3 },
 *   verbose: true,
 * });
 * console.table(parts);
 * ```
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * // Set AI_TRANSCRIPTION_MODEL and AI_PROJECT for Vertex AI.
 * const metrics = {};
 * const clips = await splitMedia("interview.mp4", "clips", {
 *   transcription: { provider: "gemini", vertex: true, location: "us", concurrency: 3 },
 *   metrics,
 * });
 * console.table(clips);
 * console.log(metrics);
 * ```
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * // Set AI_TRANSCRIPTION_MODEL to an installed Ollama transcription model.
 * const clips = await splitMedia("interview.wav", "clips", {
 *   transcription: { provider: "ollama" },
 * });
 * console.log(clips[0]?.transcription);
 * ```
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * // Set AI_EXTRACTION_MODEL, AI_PROJECT and AI_LOCATION for Vertex AI.
 * const pages = await splitMedia("report.pdf", "parts", {
 *   extraction: { provider: "gemini", vertex: true, concurrency: 3 },
 * });
 * console.log(pages[0]?.extraction);
 * ```
 *
 * @param source - File, folder, glob or array of paths. Folders are searched
 * recursively. Supports MP4, MP3, WAV, PDF, JPEG, PNG, WebP, UTF-8 TXT and MD.
 * Images are copied unchanged with their original filename.
 * @param output - Destination folder. It cannot contain the source.
 * @param options.audio - Audio clip settings in seconds.
 * @param options.video - Video clip settings in seconds.
 * @param options.pdf - Set `pages` to the number of pages per part (default 1).
 * @param options.text - `words` defaults to 500 per part. `tolerance` is a
 * word count and defaults to 20% of the target, rounded down. Cuts favor
 * blank lines, then sentence endings. Use `{ paragraphs: 3 }` instead to group
 * whole paragraphs. Parts are trimmed. Blank files produce no parts.
 * @param options.skip - Defaults to `true`. Restore saved rows with their
 * original settings. Missing metadata, parts or generated Markdown cause
 * that source to be reprocessed, which can incur charges.
 * Invalid metadata throws. Set to `false` to reject existing source folders
 * before splitting or making AI requests.
 * @param options.transcription - Off by default. Set to `true` to use environment
 * settings, or pass an object with these options.
 * - `provider` defaults to `AI_TRANSCRIPTION_PROVIDER`, then `AI_PROVIDER`, then
 *   `"gemini"` when no provider settings are supplied.
 * - `model` defaults to `AI_TRANSCRIPTION_MODEL`.
 * - For Gemini, use `apiKey` (`AI_KEY`) or Vertex AI with `project` (`AI_PROJECT`),
 *   `location` (`AI_LOCATION`) and optional `credentials`. Set `vertex: false`
 *   to use the Developer API when a Vertex project is configured.
 * - `diarization` defaults to `true` for Gemini. Set it to `false` to omit
 *   speaker labels. Ollama does not support speaker labels.
 * - `ollama` sets a custom server with `host` and optional `headers`.
 * - `concurrency` limits simultaneous requests across files and sections (default 1).
 * - `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI
 *   cache in `.journalism-cache`. This does not disable folder reuse.
 * @param options.extraction - Off by default. Set to `true` to use environment
 * settings, or pass an object with these options.
 * - `provider` defaults to `AI_EXTRACTION_PROVIDER`, then `AI_PROVIDER`, then
 *   `"gemini"`. Gemini accepts images and PDFs. Ollama requires a vision
 *   model and accepts images only.
 * - `model` defaults to `AI_EXTRACTION_MODEL`.
 * - Gemini accepts the same `apiKey`, `vertex`, `project`, `location` and
 *   `credentials` settings as transcription.
 * - `concurrency` limits simultaneous requests for images or PDF parts (default 1).
 * - `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI cache.
 * @param options.metrics - Pass `{}` to collect totals or reuse an object across calls.
 * Restored folders add the saved tokens, estimated cost and request duration
 * once per source. Missing `metrics.json` adds no usage. Failed requests can
 * still incur charges.
 * @param options.verbose - Log progress, request details and part counts without
 * generated text or credentials. Defaults to `false`.
 * @returns Rows sorted by source path, then part number. Each has absolute
 * `source` and `path`, `type`, a one-based `index`, requested `start`, `end`
 * and `duration` in seconds, inclusive `pageStart` and `pageEnd`, and a `words`
 * count. Rows created with transcription enabled include plain text in
 * `transcription`. With extraction enabled, `extraction` contains the Markdown
 * for that part or `null` if no text was found. Inapplicable values are `null`.
 * @category Media
 */
export default async function splitMedia(
  source: string | string[],
  output: string,
  options: {
    video?: {
      /** Target clip length. Defaults to 30 seconds. */
      seconds?: number;
      /** Time shared with the next clip. Defaults to 5 seconds. */
      overlap?: number;
      /** Maximum shift for speech boundaries. Defaults to 5 seconds, capped at `(seconds - overlap) / 2`. Use 0 for fixed timing. */
      tolerance?: number;
    };
    audio?: {
      /** Target clip length. Defaults to 30 seconds. */
      seconds?: number;
      /** Time shared with the next clip. Defaults to 5 seconds. */
      overlap?: number;
      /** Maximum shift for speech boundaries. Defaults to 5 seconds, capped at `(seconds - overlap) / 2`. Use 0 for fixed timing. */
      tolerance?: number;
    };
    pdf?: {
      /** Pages per part. Defaults to 1. */
      pages?: number;
    };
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
    extraction?:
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
        };
    metrics?: {
      /** Provider requests, including failed attempts. */
      totalRequests?: number;
      /** Responses served by the Journalism AI cache. */
      totalCacheHits?: number;
      /** Failed transcription or extraction requests. */
      totalErrors?: number;
      /** Reported input tokens, including cached responses. */
      totalInputTokens?: number;
      /** Reported output tokens, including cached responses. */
      totalOutputTokens?: number;
      /** Estimated cost in USD, including cached responses. */
      totalCost?: number;
      /** Estimated cost in USD of successful fresh requests only. */
      totalUncachedCost?: number;
      /** Sum of original request durations in milliseconds, including cached responses. Concurrent requests can overlap. */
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
  const restoredUsage = mediaMetrics.parse({});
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
      const saved = await restore(file, directory, config);
      if ("missing" in saved) {
        repairs.set(file.source, saved.outputs);
        if (config.verbose) console.log(`Reprocessing ${file.name} — missing ${saved.missing}.`);
        continue;
      }
      const { rows, hasMetrics } = saved;
      if (config.metrics && hasMetrics) {
        const usage = mediaMetrics.parse(
          JSON.parse(await readFile(join(directory, "metrics.json"), "utf8")),
        );
        restoredUsage.totalInputTokens += usage.totalInputTokens;
        restoredUsage.totalOutputTokens += usage.totalOutputTokens;
        restoredUsage.totalCost += usage.totalCost;
        restoredUsage.totalDurationMs += usage.totalDurationMs;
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

  let extract: Extractor | undefined;
  if (config.extraction) {
    const documents = files.filter(({ type }) => type === "pdf" || type === "image");
    const pending = documents.filter(({ source }) => !restored.has(source));
    if (config.extraction.provider === "ollama" && pending.some(({ type }) => type === "pdf")) {
      throw new Error("Ollama extraction supports images only. Use Gemini for PDF files.");
    }
    if (pending.length)
      extract = await createExtractor(config.extraction, config.verbose, config.metrics);
    else if (config.verbose && documents.length)
      console.log("Extraction skipped for all documents. 0 requests, 0 cache hits.");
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
  async function processSource(file: MediaFile, position: number) {
    const label = `[File ${position + 1} of ${files.length}] ${file.name}`;
    const saved = restored.get(file.source);
    if (config.verbose && !saved)
      console.log(`${label} — ${file.type === "image" ? "Copying" : "Splitting"}`);
    const rows =
      saved ??
      (await writeSource(
        file,
        destination,
        config,
        transcripts.get(file.source),
        repairs.get(file.source),
        extract,
      ));
    transcripts.delete(file.source);

    if (saved) skipped += rows.length;
    if (config.verbose) {
      const unit = file.type === "video" || file.type === "audio" ? "clip" : "output file";
      const count = saved ? 0 : rows.length;
      console.log(
        `${label} — ${count} ${unit}${count === 1 ? "" : "s"} created, ${saved?.length ?? 0} skipped`,
      );
    }
    return rows;
  }
  // A PDF uses the full limit for its parts. Images have one part each and share
  // the same limit across consecutive files. Keep the original source order.
  for (let start = 0; start < files.length;) {
    let end = start + 1;
    if (extract && files[start].type === "image") {
      while (files[end]?.type === "image") end++;
    }
    const batch = await mapLimited(
      files.slice(start, end),
      config.extraction?.concurrency ?? 1,
      (file, i) => processSource(file, start + i),
    );
    for (const rows of batch) for (const row of rows) results.push(row);
    start = end;
  }
  if (config.verbose) {
    const seconds = ((performance.now() - started) / 1000).toFixed(2);
    const count = results.length - skipped;
    console.log(
      `Finished in ${seconds}s. ${count} output file${count === 1 ? "" : "s"} created, ${skipped} skipped.`,
    );
  }
  // A failed batch can be retried without counting saved usage a second time.
  if (config.metrics) {
    config.metrics.totalInputTokens += restoredUsage.totalInputTokens;
    config.metrics.totalOutputTokens += restoredUsage.totalOutputTokens;
    config.metrics.totalCost += restoredUsage.totalCost;
    config.metrics.totalDurationMs += restoredUsage.totalDurationMs;
  }
  return results;
}
