import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, parse, sep } from "node:path";
import { z } from "zod";
import mediaFiles, { fileInfo, type MediaFile } from "./helpers/mediaFiles.ts";
import splitText from "./helpers/splitText.ts";

const timing = z
  .strictObject({
    seconds: z.number().positive().default(30),
    overlap: z.number().nonnegative().default(5),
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
  skip: z.boolean().default(false),
});

async function* segments({ source, type }: MediaFile, options: z.output<typeof settings>) {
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
    const { seconds, overlap } = options[type];
    for (let i = 0; ; i++) {
      const start = first + i * (seconds - overlap);
      const end = Math.min(last, start + seconds);
      yield {
        start,
        end,
        duration: end - start,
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
            trim: { start, end },
            copy: wav ? false : { mode: "forced", shiftTolerance: type === "audio" ? Infinity : 0 },
            showWarnings: false,
          });
          if (!conversion.isValid || conversion.discardedTracks.length) {
            throw new Error(`Cannot split ${source} without dropping a primary track.`);
          }
          await conversion.execute();
        },
      };
      if (end >= last) break;
    }
  } finally {
    input.dispose();
  }
}

// Check each directory component so a symlink cannot redirect output.
async function processFiles(
  files: MediaFile[],
  root: string,
  config: z.output<typeof settings>,
  checkOnly: boolean,
) {
  const results = [];
  for (const file of files) {
    const { dir, name, ext } = parse(file.name);
    let directory = root;
    for (const component of dir.split(sep)) {
      directory = join(directory, component);
      const entry = await fileInfo(directory);
      if (entry && !entry.isDirectory()) throw new Error(`Unsafe output directory: ${directory}`);
      if (!entry && !checkOnly) await mkdir(directory);
    }
    if (checkOnly && !(await fileInfo(directory))) continue;

    let index = 0;
    for await (const part of segments(file, config)) {
      index++;
      const path = join(directory, `${name}-${String(index).padStart(3, "0")}${ext}`);
      const entry = await fileInfo(path);
      if (entry && !entry.isFile()) throw new Error(`Unsafe output path: ${path}`);
      if (entry && !config.skip) {
        throw new Error(
          `Output file ${path} already exists. Set skip: true to keep existing files or choose another output directory.`,
        );
      }
      if (checkOnly) continue;
      if (!entry) await writePart(path, part.write);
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
      });
    }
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
 * files and create only missing parts. Skipped paths are included in the results.
 * Metadata is calculated from the current inputs and settings. Use a fresh
 * directory if either changes because existing files are not verified.
 *
 * Text segments have leading and trailing whitespace removed. Internal spacing
 * and line breaks are preserved. Blank text files produce no parts.
 *
 * MP4 and MP3 clips copy encoded data, so playback can extend beyond the
 * requested window to accommodate keyframes or audio packets. Only primary
 * video and audio tracks are included. WAV clips use PCM audio.
 *
 * @example
 * ```ts
 * import { splitMedia } from "@nshiab/journalism-media";
 *
 * const parts = await splitMedia("interviews", "clips", {
 *   video: { seconds: 30, overlap: 5 },
 *   audio: { seconds: 30, overlap: 5 },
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
 * @param source File, folder (recursive), glob (`*` or `**`), or array of paths.
 * Folders and globs select MP4, MP3, WAV, PDF, TXT and MD files.
 * @param output Directory for numbered parts. Cannot contain the source.
 * @param options Split settings. Audio and video default to 30 seconds with
 * 5 seconds of overlap. PDFs default to one page. Text targets 500 whitespace-separated
 * words with a tolerance of 20% in words, preferring blank lines, then sentence
 * endings. Use `text: { paragraphs: 3 }` instead to group whole paragraphs.
 * Set `skip` to keep existing output files instead of throwing (default false).
 * @returns One row per part with absolute source and output paths, type,
 * one-based index, requested start, end and duration in seconds, inclusive
 * one-based pageStart and pageEnd, and words. Inapplicable values are null.
 * @category Media
 */
export default async function splitMedia(
  source: string | string[],
  output: string,
  options: {
    video?: { seconds?: number; overlap?: number };
    audio?: { seconds?: number; overlap?: number };
    pdf?: { pages?: number };
    text?:
      | { words?: number; tolerance?: number; paragraphs?: never }
      | { paragraphs: number; words?: never; tolerance?: never };
    skip?: boolean;
  } = {},
) {
  const config = settings.parse(options);
  const { destination, files } = await mediaFiles(source, output);
  const created = await mkdir(destination, { recursive: true });
  // A conflict late in a batch must not leave earlier files half processed.
  if (!created && !config.skip) await processFiles(files, destination, config, true);
  return processFiles(files, destination, config, false);
}
