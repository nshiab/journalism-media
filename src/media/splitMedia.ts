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
import { basename, dirname, extname, join, parse, relative, sep } from "node:path";
import { z } from "zod";
import mediaFiles, { fileInfo, type MediaFile } from "./helpers/mediaFiles.ts";
import formatTranscription, { timestamp } from "./helpers/formatTranscription.ts";
import clipWindows from "./helpers/clipWindows.ts";
import transcribe, { partialTranscript, type Transcript } from "./helpers/transcribe.ts";
import {
  extractionOptions,
  mediaMetrics,
  mediaProvider,
  type Metrics,
  transcriptionOptions,
} from "./helpers/mediaAI.ts";
import createExtractor, { type Extractor, mapLimited } from "./helpers/extract.ts";
import splitText from "./helpers/splitText.ts";

const timing = z.strictObject({
  seconds: z.number().positive().default(60),
});

const textSettings = z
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
  .prefault({});

const settings = z.strictObject({
  audio: timing.prefault({}),
  video: timing.prefault({}),
  pdf: z.strictObject({ pages: z.int().positive().default(1), text: textSettings }).prefault({}),
  text: textSettings,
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

const textContentFile = "textContent.md";
const partialFile = "partial-transcript.json";

const metadata = z.array(
  z.strictObject({
    source: z.string(),
    path: z.string(),
    type: z.enum(["audio", "video", "text", "pdf", "image"]),
    index: z.int().positive(),
    passageIndex: z.int().positive().nullable(),
    start: z.number().nonnegative().nullable(),
    end: z.number().positive().nullable(),
    duration: z.number().positive().nullable(),
    pageStart: z.int().positive().nullable(),
    pageEnd: z.int().positive().nullable(),
    words: z.int().positive().nullable(),
    textContent: z.string().min(1).nullable(),
    needsReview: z.boolean(),
    error: z.string().min(1).nullable(),
  }),
);

type Rows = z.output<typeof metadata>;
type Repair = { outputs: Set<string>; rows?: Rows; usage?: Metrics };

// Reused results contribute their original usage without replaying requests or errors.
function addSavedUsage(totals: Metrics, saved: Metrics) {
  totals.totalInputTokens += saved.totalInputTokens;
  totals.totalOutputTokens += saved.totalOutputTokens;
  totals.totalCost += saved.totalCost;
  totals.totalDurationMs += saved.totalDurationMs;
}

function pageLabel(row: Rows[number]) {
  if (row.pageStart === null) return "";
  return row.pageStart === row.pageEnd
    ? `Page ${row.pageStart}`
    : `Pages ${row.pageStart}–${row.pageEnd}`;
}

function warnResults(rows: Rows) {
  // One failed section can affect many clips. Report it once at its source time.
  const failures = new Set<string>();
  const reviews: string[] = [];
  for (const row of rows) {
    if (!row.error && !row.needsReview) continue;
    const source = relative(process.cwd(), row.source);
    if (row.needsReview && row.start !== null && row.end !== null) {
      const clip = relative(process.cwd(), row.path);
      const metadataPath = join(dirname(clip), "metadata.json");
      const range = `${timestamp(row.start)}–${timestamp(Math.ceil(row.end))}`;
      reviews.push(
        `Play ${clip}\n  Source ${source} (${range})\n  Edit ${metadataPath} (index ${row.index})`,
      );
    }
    if (!row.error) continue;
    const part =
      row.type === "pdf" || row.type === "image" ? relative(process.cwd(), row.path) : "";
    for (const error of row.error.split("\n")) {
      failures.add([source, pageLabel(row), error, part].filter(Boolean).join(" — "));
    }
  }
  if (failures.size) {
    const count = failures.size;
    console.warn(
      `splitMedia completed with ${count} unresolved failure${count === 1 ? "" : "s"}.\n- ${[...failures].join("\n- ")}`,
    );
  }
  if (reviews.length) {
    console.warn(
      `splitMedia found conflicting transcriptions. ${reviews.length} ${reviews.length === 1 ? "clip needs" : "clips need"} review.\n- ${reviews.join("\n- ")}\nCompare each clip with the listed row's textContent. If satisfied, change "needsReview" from true to false in that row to clear the warning.`,
    );
  }
}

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
      yield {
        words: part.words,
        textContent: part.text,
        write: (path: string) => writeFile(path, part.text),
      };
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
    for (const clip of clipWindows(first, last, options[type].seconds, speech, padding)) {
      yield {
        start: clip.start,
        end: clip.end,
        duration: clip.duration,
        textContent: clip.transcript,
        needsReview: transcript?.reviews.some(
          ({ start, end }) => start < clip.end && end > clip.start,
        ),
        error:
          transcript?.failures
            .filter(({ start, end }) => start < clip.end && end > clip.start)
            .map(({ error }) => error)
            .join("\n") || null,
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
  if ((words === null) !== (row.textContent === null)) return false;
  if (row.type !== "pdf" && row.passageIndex !== null) return false;
  if (row.type === "audio" || row.type === "video") {
    return (
      start !== null &&
      end !== null &&
      duration === end - start &&
      pageStart === null &&
      pageEnd === null
    );
  }
  if (row.needsReview || start !== null || end !== null || duration !== null) return false;
  if (row.error && (row.type === "text" || row.textContent !== null)) return false;
  if (row.type === "pdf") return pageStart !== null && pageEnd !== null && pageEnd >= pageStart;
  return (
    pageStart === null && pageEnd === null && (row.type === "image" || row.textContent !== null)
  );
}

async function restore(file: MediaFile, directory: string, config: z.output<typeof settings>) {
  const outputs = new Set<string>();
  const recording = file.type === "audio" || file.type === "video";
  const option = recording ? "transcription" : file.type === "text" ? undefined : "extraction";
  let partCount = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = entry.name;
    const index = Number(parse(name).name.match(/-(\d+)$/)?.[1]);
    const part =
      file.type === "image"
        ? name === basename(file.name)
        : Number.isSafeInteger(index) && index > 0 && name === partName(file, index);
    if (
      !part &&
      name !== "metadata.json" &&
      name !== "metrics.json" &&
      !(recording && name === partialFile) &&
      !(option && name === textContentFile)
    )
      continue;
    if (!entry.isFile()) throw new Error(`Unsafe output file: ${join(directory, name)}`);
    if (part) partCount++;
    outputs.add(name);
  }
  // Markdown may be handwritten. Never remove it as a stale part.
  const hasMarkdown = outputs.delete(textContentFile);
  const usage =
    outputs.has("metrics.json") && (config.metrics || option)
      ? mediaMetrics.parse(JSON.parse(await readFile(join(directory, "metrics.json"), "utf8")))
      : undefined;
  // An image with no visible text still has an extraction file.
  const usedAI = Boolean(option && usage && (usage.totalRequests || usage.totalCacheHits));
  function repair(missing: string, generated: boolean, failedRows?: Rows) {
    // An interrupted publication can leave saved sections and metrics but no metadata.
    const reuseSections =
      outputs.has(partialFile) &&
      (failedRows !== undefined || (missing === "metadata.json" && usedAI));
    if (outputs.has(partialFile) && !reuseSections) {
      throw new Error(
        `Cannot overwrite ${join(directory, partialFile)}. Use a fresh output directory.`,
      );
    }
    if (option && generated && !config[option]) {
      throw new Error(`To repair ${file.name}, enable ${option} or use a fresh output directory.`);
    }
    if (option && hasMarkdown && config[option] && !generated) {
      throw new Error(
        `Cannot overwrite ${join(directory, textContentFile)}. Use a fresh output directory.`,
      );
    }
    const reuseUsage = recording ? reuseSections : failedRows?.some((row) => row.error === null);
    return { outputs, missing, rows: failedRows, usage: reuseUsage ? usage : undefined };
  }
  if (!outputs.has("metadata.json")) {
    if (partCount && !outputs.has("metrics.json"))
      throw new Error(`Cannot overwrite files in ${directory} without metadata or metrics.`);
    return repair("metadata.json", usedAI);
  }
  const savedRows = metadata.parse(
    JSON.parse(await readFile(join(directory, "metadata.json"), "utf8")),
  );
  if (recording && !savedRows.length) throw new Error(`Empty recording metadata for ${file.name}.`);
  if (
    (file.type === "image" && savedRows.length !== 1) ||
    (file.type === "pdf" && !savedRows.length)
  )
    throw new Error(`Invalid document metadata for ${file.name}.`);

  // Validate every passage, but count physical parts and rejoin text only for repairs.
  const failed = savedRows.some((row) => row.error !== null);
  const rows: Rows = [];
  for (const [i, row] of savedRows.entries()) {
    const previous = savedRows[i - 1];
    const continuation = file.type === "pdf" && previous?.index === row.index;
    const index = continuation ? rows.length : rows.length + 1;
    if (
      row.source !== file.source ||
      row.path !== join(directory, partName(file, index)) ||
      row.index !== index ||
      row.type !== file.type ||
      !validPart(row)
    )
      throw new Error(`Metadata does not match ${file.name}. Use a fresh output directory.`);
    if (continuation) {
      if (
        row.passageIndex !== (previous.passageIndex ?? 0) + 1 ||
        row.pageStart !== previous.pageStart ||
        row.pageEnd !== previous.pageEnd ||
        !previous.textContent ||
        !row.textContent
      )
        throw new Error(`Invalid passage metadata for ${file.name}.`);
      if (failed) rows[index - 1].textContent += row.textContent;
      continue;
    }
    if (
      file.type === "pdf" &&
      (row.passageIndex !== 1 || row.pageStart !== (previous?.pageEnd ?? 0) + 1)
    )
      throw new Error(`Invalid page metadata for ${file.name}.`);
    rows.push(failed && file.type === "pdf" ? { ...row } : row);
  }
  const generated =
    usedAI || failed || (Boolean(option) && rows.some((row) => row.textContent !== null));
  if (failed && option && config[option]) {
    // A failed request alone does not authorize deleting untracked numbered files.
    if (partCount > rows.filter((row) => outputs.has(partName(file, row.index))).length) {
      throw new Error(`Incomplete metadata for ${file.name}.`);
    }
    if (file.type === "pdf" && rows.some((row, i) => row.pageStart !== i * config.pdf.pages + 1)) {
      throw new Error(`Page settings changed for ${file.name}. Use a fresh output directory.`);
    }
    return repair("AI results", true, rows);
  }
  for (const row of rows) {
    const name = partName(file, row.index);
    if (!outputs.has(name)) return repair(name, generated);
  }
  if (generated && !hasMarkdown) return repair(textContentFile, true);
  if (partCount !== rows.length) throw new Error(`Incomplete metadata for ${file.name}.`);
  return { rows: savedRows, usage };
}

// Publish each source folder only after all parts and metadata are complete.
async function writeSource(
  file: MediaFile,
  root: string,
  config: z.output<typeof settings>,
  transcript?: Transcript,
  repair?: Repair,
  extract?: Extractor,
) {
  const directory = await outputFolder(root, file, true);
  await using temporary = await mkdtempDisposable(join(dirname(directory), ".parts-"));
  let rows: Rows = [];
  for await (const part of segments(file, config, transcript)) {
    const index = rows.length + 1;
    const filename = partName(file, index);
    // A PDF retry needs the failed parts only. Leave successful files in place.
    if (
      file.type === "pdf" &&
      repair?.rows?.[index - 1]?.error === null &&
      repair.outputs.has(filename)
    ) {
      repair.outputs.delete(filename);
    } else {
      await part.write(join(temporary.path, filename));
    }
    rows.push({
      source: file.source,
      path: join(directory, filename),
      type: file.type,
      index,
      passageIndex: file.type === "pdf" ? 1 : null,
      start: part.start ?? null,
      end: part.end ?? null,
      duration: part.duration ?? null,
      pageStart: part.pageStart ?? null,
      pageEnd: part.pageEnd ?? null,
      words: part.words ?? null,
      textContent: part.textContent ?? null,
      needsReview: part.needsReview ?? false,
      error: part.error ?? null,
    });
  }
  if (transcript?.sections) {
    await writeFile(join(temporary.path, textContentFile), formatTranscription(transcript));
  }
  if (transcript?.partial) {
    await writeFile(join(temporary.path, partialFile), JSON.stringify(transcript.partial) + "\n");
  }
  const usage = transcript?.metrics ?? mediaMetrics.parse({});
  if (repair?.usage) addSavedUsage(usage, repair.usage);
  const { type } = file;
  if (extract && (type === "pdf" || type === "image")) {
    const saved = repair?.rows;
    if (
      saved &&
      (saved.length !== rows.length ||
        rows.some(
          (row, i) => row.pageStart !== saved[i].pageStart || row.pageEnd !== saved[i].pageEnd,
        ))
    ) {
      throw new Error(`Parts changed for ${file.name}. Use a fresh output directory.`);
    }
    const blocks = await mapLimited(rows, config.extraction?.concurrency ?? 1, async (row, i) => {
      const heading = pageLabel(row);
      const label = heading ? `${file.name} — ${heading}` : file.name;
      // A blank page with no error was successfully processed, too.
      if (saved && saved[i].error === null) {
        row.textContent = saved[i].textContent;
        if (config.verbose) console.log(`${label} — Reused saved extraction`);
      } else {
        const result = await extract(join(temporary.path, basename(row.path)), type, label, usage);
        row.textContent = result.textContent;
        row.error = result.error;
      }
      return [heading && `# ${heading}`, row.error ? "> Extraction failed." : row.textContent]
        .filter(Boolean)
        .join("\n\n");
    });
    const content = blocks.join("\n\n");
    await writeFile(join(temporary.path, textContentFile), content ? content + "\n" : "");
    if (type === "pdf") {
      rows = rows.flatMap((row) => {
        if (!row.textContent) return [row];
        const passages = splitText(row.textContent, { ...config.pdf.text, preserveMarkdown: true });
        return passages.map(({ text, words }, i) => ({
          ...row,
          passageIndex: i + 1,
          textContent: text,
          words,
        }));
      });
    }
  }
  // Text and PDF passages already have counts from splitText.
  for (const row of rows) {
    row.words ??= row.textContent?.match(/\S+/g)?.length ?? null;
  }
  await writeFile(join(temporary.path, "metrics.json"), JSON.stringify(usage, null, 2) + "\n");
  await writeFile(join(temporary.path, "metadata.json"), JSON.stringify(rows, null, 2) + "\n");
  const previous = repair?.outputs;
  if (!previous) {
    await rename(temporary.path, directory);
  } else {
    // Keep partial rows available for another attempt until replacement is ready.
    // Complete rows must be invalidated before changing the files they describe.
    if (previous.delete("metadata.json") && !repair.rows)
      await unlink(join(directory, "metadata.json"));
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
 * Splits local video, audio, PDFs and text, copies images and returns one row
 * per part or extracted PDF passage.
 * For example, `splitMedia("raw", "parts")` splits `raw/may/interview.mp3` into
 * `parts/may/interview.mp3/interview-001.mp3`, `interview-002.mp3` and so on.
 *
 * Each folder includes `metadata.json` with the returned rows and `metrics.json`
 * with the source's AI usage. Completed folders are reused by default.
 * Use a fresh folder if inputs, settings or the metadata format change.
 *
 * MP4 and MP3 playback can extend beyond the requested times to include complete
 * frames or audio packets. Only the primary video and audio tracks are kept.
 *
 * For transcription or extraction, install `@nshiab/journalism-ai`.
 * To transcribe recordings, set `AI_TRANSCRIPTION_MODEL` or pass
 * `transcription.model`. Only the audio track is sent for MP4 files.
 *
 * Audio and video clips target 60 seconds. Each clip starts at the previous
 * clip's end. Without transcription, cuts follow the target. With transcription,
 * the library automatically looks up to 15 seconds before and after the target,
 * capped at half the clip length. A sentence ending at 72 seconds can move
 * the first cut there.
 *
 * Within that window, prefer a sentence ending, then a pause of at least
 * 0.4 seconds, then a word or segment ending. If none is available, cut at
 * the target. A short remainder within that window joins the last clip.
 * Each word normally goes to the clip containing its midpoint. A midpoint
 * exactly on a cut goes to the next clip. If overlapping timestamps would
 * reverse the words, the library keeps them together in transcript order.
 * For Ollama segments, it estimates word spacing within the recording.
 * The last clip includes any remaining words, even if the provider rounded
 * their timestamps past the end. Each transcribed recording gets one
 * `textContent.md` with timestamps from the original recording.
 *
 * For audio longer than 15 minutes, the library sends roughly ten-minute
 * sections to the transcription provider. Each internal boundary gets 15
 * seconds of padding on each side. Within these 30 shared seconds the
 * transcript switches from the earlier request to the later one only once.
 * It prefers a pause shared by both requests, then a shared sentence
 * ending, then matching words near the middle. A period alone cannot
 * justify switching between conflicting readings. Without a shared pause
 * between sentences, the library keeps one version of a disputed passage.
 * This can omit words that appear in only one reading. With diarization
 * enabled, speaker labels restart in each section. Check quotes and
 * figures against the recording.
 *
 * If the requests disagree and the library cannot find a reliable cut,
 * each clip overlapping the shared interval gets `needsReview: true`.
 * Even with `verbose: false`, a warning lists the playable clip path,
 * the source recording and time range, and the `metadata.json` path
 * and row index. Play the clip and check the row's `textContent`.
 * If satisfied, set `needsReview` to `false` in that row. Subsequent
 * runs that reuse the folder warn only for clips still marked for review.
 * A review flag alone never triggers a retry.
 *
 * Extraction sends each image or PDF part to a model to read visible text
 * and tables as Markdown. Each source gets one `textContent.md` with page
 * headings for PDFs. Check quotations and figures against the original.
 *
 * Each PDF part's Markdown is split locally into passages without overlap or
 * extra model requests. Passages keep the part's path, index and page range.
 * A passage can span pages in a multi-page part. Keep one page per part for
 * exact page references. Markdown pipe tables stay together even when long.
 * Joining a part's passages with an empty string restores its Markdown.
 * A blank, failed or unextracted part yields one row with null text and word count.
 *
 * Both operations retry timeouts, rate limits and temporary service errors
 * twice by default. Each retry holds its concurrency slot and waits for
 * Retry-After when available, otherwise using exponential backoff with jitter.
 * Set `retry: 0` to disable retries or supply a synchronous or asynchronous
 * `retryCheck(error)` to decide which request errors to retry. A retry can
 * incur another charge if the provider processed a request before a timeout.
 *
 * If a request still fails, processing continues. Check `row.error` before
 * using the text. Every clip overlapping a failed section carries its error
 * and may still contain speech from successful sections. One final warning
 * lists unresolved failures with paths relative to the working directory,
 * even when `verbose` is false. Invalid configuration, authentication failures,
 * local file errors and exceptions from `retryCheck` still reject the call.
 *
 * Rerun with the same inputs, settings and output folder to retry only failed
 * requests. Successful PDF parts are restored from metadata. For recordings
 * with both successful and failed sections, `partial-transcript.json` stores
 * timed speech until recovery. Repairing a recording can shift clip boundaries.
 * This reuse works even with the AI response cache disabled.
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * const parts = await splitMedia("data/raw", "data/parts", {
 *   video: { seconds: 90 },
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
 * console.log(clips[0]?.textContent);
 * ```
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * // Set AI_EXTRACTION_MODEL, AI_PROJECT and AI_LOCATION for Vertex AI.
 * const pages = await splitMedia("report.pdf", "parts", {
 *   pdf: { pages: 1, text: { words: 500 } },
 *   extraction: { provider: "gemini", vertex: true, concurrency: 3, retry: 2 },
 * });
 * console.table(pages.filter((page) => page.error));
 * ```
 *
 * @param source - File, folder, glob or array of paths. Folders are searched
 * recursively. Supports MP4, MP3, WAV, PDF, JPEG, PNG, WebP, UTF-8 TXT and MD.
 * Images are copied unchanged with their original filename.
 * @param output - Destination folder. It cannot contain the source.
 * @param options.audio - Audio clip settings in seconds.
 * @param options.video - Video clip settings in seconds.
 * @param options.pdf - Set `pages` to the number of pages per part (default 1).
 * When extraction is enabled, `pdf.text` uses the same options and defaults as
 * `options.text` independently for each part. For example, set
 * `pdf.text` to `{ paragraphs: 2 }` for two paragraphs per passage.
 * @param options.text - `words` defaults to 500 per part. `tolerance` is a
 * word count and defaults to 20% of the target, rounded down. Cuts favor
 * blank lines, then sentence endings. Use `{ paragraphs: 3 }` instead to group
 * whole paragraphs. Parts are trimmed. Blank files produce no parts.
 * @param options.skip - Defaults to `true`. Restore saved rows with their
 * original settings. With the corresponding AI option enabled, retry failed
 * parts and sections. Missing metadata, parts or generated Markdown can cause
 * that source to be reprocessed, which can incur charges.
 * To repair AI-generated output, enable the original transcription or extraction
 * option. Invalid metadata throws. Set to `false` to reject existing source folders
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
 * - `retry` sets additional attempts per section (default 2). `retryCheck` overrides
 *   the default check for temporary errors.
 * - `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI
 *   cache in `.journalism-cache`. This does not disable folder reuse.
 * @param options.extraction - Off by default. Set to `true` to use environment
 * settings, or pass an object with these options.
 * - `provider` defaults to `AI_EXTRACTION_PROVIDER`, then `AI_PROVIDER`, then
 *   `"gemini"`.
 * - `model` defaults to `AI_EXTRACTION_MODEL`.
 * - Gemini accepts the same `apiKey`, `vertex`, `project`, `location` and
 *   `credentials` settings as transcription.
 * - `concurrency` limits simultaneous requests for images or PDF parts (default 1).
 * - `retry` sets additional attempts per image or PDF part (default 2).
 *   `retryCheck` overrides the default check for temporary errors.
 * - `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI cache.
 * @param options.metrics - Pass `{}` to collect totals or reuse an object across calls.
 * Restored folders add the saved tokens, estimated cost and request duration
 * once per source. Missing `metrics.json` adds no usage. `totalRequests` counts
 * dispatched provider calls including `totalRetries`, excluding cache hits.
 * Any SDK-internal retries stay within the same provider call. `totalErrors`
 * counts failed attempts, even when a retry succeeds. `totalFailures` counts
 * unresolved requests once per part or section in this run. Failed requests
 * can still incur charges that the provider does not report in the totals.
 * @param options.verbose - Log progress, retry attempts, delays and part counts without
 * generated text or credentials. Defaults to `false`.
 * @returns Rows sorted by source path, part number and passage. Each has absolute
 * `source` and `path`, `type`, a one-based `index`, requested `start`, `end`
 * and `duration` in seconds, and inclusive `pageStart` and `pageEnd`.
 * For every media type, `words` counts non-whitespace runs in `textContent`
 * and is null when `textContent` is null. `passageIndex` starts at
 * 1 for each PDF part and is null for other media. `textContent` contains the
 * trimmed segment for TXT and MD files, plain speech for transcribed clips
 * or extracted Markdown for images and PDF passages.
 * It is `null` when no text is available. `error` contains a message for
 * incomplete AI results and is `null` otherwise. `needsReview` is a boolean
 * indicating an unresolved transcription join. A value of `false` does
 * not guarantee transcription accuracy.
 * @category Media
 */
export default async function splitMedia(
  source: string | string[],
  output: string,
  options: {
    video?: {
      /** Target clip length. Defaults to 60 seconds. */
      seconds?: number;
    };
    audio?: {
      /** Target clip length. Defaults to 60 seconds. */
      seconds?: number;
    };
    pdf?: {
      /** Pages per part. Defaults to 1. */
      pages?: number;
      /** Split extracted Markdown within each part. Defaults to a 500-word target. */
      text?:
        | { words?: number; tolerance?: number; paragraphs?: never }
        | { paragraphs: number; words?: never; tolerance?: never };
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
          /** Additional attempts per failed request. Defaults to 2. Set to 0 to disable. */
          retry?: number;
          /** Override which request errors to retry. */
          retryCheck?: (error: unknown) => boolean | Promise<boolean>;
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
          /** Additional attempts per failed request. Defaults to 2. Set to 0 to disable. */
          retry?: number;
          /** Override which request errors to retry. */
          retryCheck?: (error: unknown) => boolean | Promise<boolean>;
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
      /** Additional provider requests dispatched after a failure, included in totalRequests. */
      totalRetries?: number;
      /** Failed attempts, including those that later recovered. */
      totalErrors?: number;
      /** PDF parts, images or recording sections that failed after the final attempt. */
      totalFailures?: number;
      /** Reported input tokens, including cached responses. */
      totalInputTokens?: number;
      /** Reported output tokens, including cached responses. */
      totalOutputTokens?: number;
      /** Estimated cost in USD, including cached responses. */
      totalCost?: number;
      /** Estimated cost in USD of successful fresh requests only. */
      totalUncachedCost?: number;
      /** Sum of request durations in milliseconds, including failed attempts and cached responses. Excludes retry delays. Concurrent requests can overlap. */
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
  const repairs = new Map<string, Repair>();
  const partials = new Map<string, z.output<typeof partialTranscript>>();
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
        if (saved.outputs.has(partialFile)) {
          const data = await readFile(join(directory, partialFile), "utf8");
          partials.set(file.source, partialTranscript.parse(JSON.parse(data)));
        }
        if (saved.usage) addSavedUsage(restoredUsage, saved.usage);
        repairs.set(file.source, saved);
        if (config.verbose) console.log(`Reprocessing ${file.name} — missing ${saved.missing}.`);
        continue;
      }
      const { rows, usage } = saved;
      if (config.metrics && usage) {
        addSavedUsage(restoredUsage, usage);
      } else if (config.metrics && config.verbose) {
        console.log(`${file.name} — Missing metrics.json. Original usage is unavailable.`);
      }
      restored.set(file.source, rows);
      const parts = rows.at(-1)?.index ?? 0;
      if (config.verbose)
        console.log(
          `Skipped ${file.name} — output folder already exists. Loaded ${parts} ${parts === 1 ? "part" : "parts"} from metadata.json.`,
        );
    }
  }

  let extract: Extractor | undefined;
  if (config.extraction) {
    const documents = files.filter(({ type }) => type === "pdf" || type === "image");
    const pending = documents.filter(({ source }) => !restored.has(source));
    if (pending.length)
      extract = await createExtractor(config.extraction, config.verbose, config.metrics);
    else if (config.verbose && documents.length)
      console.log("Extraction skipped for all documents. 0 requests, 0 cache hits.");
  }
  const recordings = files.filter(({ type }) => type === "audio" || type === "video");
  if (config.transcription && recordings.length) {
    const pending = recordings.filter(({ source }) => !restored.has(source));
    if (pending.length) {
      await transcribe(
        pending,
        config.transcription,
        transcripts,
        config.verbose,
        config.metrics,
        partials,
      );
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
  let createdFiles = 0;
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

    const parts = rows.at(-1)?.index ?? 0;
    if (saved) skipped += parts;
    else createdFiles += parts;
    if (config.verbose) {
      const unit = file.type === "video" || file.type === "audio" ? "clip" : "output file";
      const count = saved ? 0 : parts;
      console.log(
        `${label} — ${count} ${unit}${count === 1 ? "" : "s"} created, ${saved ? parts : 0} skipped`,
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
    console.log(
      `Finished in ${seconds}s. ${createdFiles} output file${createdFiles === 1 ? "" : "s"} created, ${skipped} skipped.`,
    );
  }
  // A failed batch can be retried without counting saved usage a second time.
  if (config.metrics) {
    addSavedUsage(config.metrics, restoredUsage);
  }
  warnResults(results);
  return results;
}
