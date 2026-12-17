**Journalism Media v0.1.0**

***

# The Journalism Library (Media functions)

Split local video, audio, PDFs and text into smaller files with TypeScript or
JavaScript. Part of the [journalism library](https://github.com/nshiab/journalism).

The library is maintained by [Nael Shiab](https://naelshiab.com/), computational
journalist and senior data producer for [CBC News](https://www.cbc.ca/news).

## Installation

Use Node.js 24.21.0 or later. By default, splitting runs locally without
command-line media tools or API keys.

```sh
npm install @nshiab/journalism-media
```

## Split a folder

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/parts");
console.table(parts);
```

Each row contains the original file path, the output path, the media type,
a part number starting at 1, and the time range, page range or word count.
Subdirectories are preserved. For example, `data/raw/may/interview.mp3`
produces `data/parts/may/interview-001.mp3`, `interview-002.mp3` and so on.

You can also pass a single file, a glob such as `"data/raw/**/*.pdf"` or
an array of paths. Folders and globs ignore unsupported file types.

| Files         | Default split                           |
| ------------- | --------------------------------------- |
| MP4, MP3, WAV | 30 seconds with a 5-second overlap      |
| PDF           | One page                                |
| UTF-8 TXT, MD | 500 words with a tolerance of 100 words |

MP4 and MP3 clips can play slightly longer than requested because the splitter
copies encoded frames and audio packets. The reported times describe the
requested window. Leave a margin when a downstream service limits clip length.

## Follow progress in the terminal

```ts
const parts = await splitMedia("data/raw", "data/parts", { verbose: true });
```

By default, `splitMedia()` runs quietly. Set `verbose: true` to follow
transcription and splitting. For audio over 15 minutes, the log shows the
duration, number of temporary sections and maximum number of transcription
requests. The summary counts actual requests and cache hits separately.

Each completed section shows the filename, model, request time and cache status.
Gemini includes a word count, token usage and estimated cost when available.
Ollama includes a segment count and audio duration. On a cache hit, `durationMs`
is the original request time and `cacheDurationMs` is the time spent reading
the cache. Logs omit transcript text and credentials.

During splitting, `[File 1 of 2]` identifies the first of two source files.
A single transcription request can supply the text for several output clips.
With `skip: true`, the log names each output skipped because it already exists.
The final summary counts output files created and skipped.

## Customize the split

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/short", {
  video: { seconds: 30, overlap: 3 },
  audio: { seconds: 45, overlap: 5 },
  pdf: { pages: 2 },
  text: { words: 250, tolerance: 50 },
});
console.table(parts);
```

Text splits favor blank lines within the tolerance, then sentence endings,
then the target word count. Use `text: { paragraphs: 3 }` to group whole
paragraphs. Text segments do not overlap. Each segment is trimmed at both
ends, preserving spaces and line breaks inside it. Blank files produce no parts.

## Split at speech boundaries

Transcription is optional. Install `@nshiab/journalism-ai` alongside this
package and set `AI_TRANSCRIPTION_MODEL` to a transcription model.

```ts
import { splitMedia } from "@nshiab/journalism-media";

const clips = await splitMedia("interview.mp4", "clips", {
  transcription: { provider: "gemini", vertex: true, concurrency: 3 },
  video: { seconds: 30, overlap: 5, tolerance: 5 },
});
console.table(clips.map(({ start, end, transcript }) => ({ start, end, transcript })));
```

Gemini receives the audio from MP4, MP3 and WAV recordings. For Vertex AI,
set `AI_PROJECT` and `AI_LOCATION`. Use `transcription: { provider: "ollama" }`
for WAV recordings with Ollama. Other audio and video formats throw with
Ollama. Providers never switch automatically. With `transcription: true`,
the provider comes from `AI_TRANSCRIPTION_PROVIDER`, then `AI_PROVIDER`,
then defaults to Gemini.

For audio over 15 minutes, the library transcribes overlapping sections of
roughly ten minutes. For example, a 20-minute interview uses
two sections covering 0–602.5 and 597.5–1200 seconds. The library matches
speech in the shared five seconds and restores timestamps relative to the
original recording. Temporary audio files are removed after each request.
Journalism AI caches transcripts in `.journalism-cache` unless you set
`transcription.cache` to `false`.

`transcription.concurrency` limits simultaneous requests across all files
and sections in one `splitMedia()` call. It defaults to 1. With a limit of 3,
three short interviews or three sections of a longer interview can run
together. Each completed request frees a slot. Results stay in source order.
If a request fails, the library stops starting requests and waits for active
ones to finish before reporting the error. Clip writing stays sequential.

The splitter looks up to five seconds either side of the target for a sentence
ending, then a pause, then a word or segment ending. Use `audio.tolerance` or
`video.tolerance` to change that range, or set it to zero for fixed timing.
The next clip starts five seconds before the chosen end by default. Silence
and other sounds stay in the output. Each clip includes text from intersecting
words (Gemini) or segments (Ollama), or `null` when none intersect.
Overlapping clips can share text. Check joins and quotes against the source.
If a provider rejects a section or returns an empty transcript, the call
throws. You can still split the recording with transcription disabled.

## Track transcription usage

Pass a `metrics` object to collect totals, even when `verbose` is off. Reuse
the same object across calls to keep a running total.

```ts
import { splitMedia } from "@nshiab/journalism-media";

const metrics = {};
await splitMedia("interviews", "clips", { transcription: true, metrics });
console.log(metrics);
```

- `totalRequests`, `totalCacheHits` and `totalErrors` count provider requests,
  cached responses and failed transcription sections.
- `totalInputTokens`, `totalOutputTokens` and `totalCost` include the original
  usage of cached responses. `totalUncachedCost` estimates the cost of
  successful fresh requests in USD. Ollama and missing usage add zero.
  Failed requests may still incur charges.
- `totalDurationMs` adds up original request times, including cache hits.
  Concurrent requests may overlap.

## Resume an interrupted run

By default (`skip: false`), the function throws if a planned output file
already exists. It checks for conflicts before writing new parts. Unrelated
files can stay in the output directory.

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/parts", { skip: true });
console.table(parts);
```

With `skip: true`, the function keeps existing files and includes them in the
results. By default it creates any missing parts.

When transcription is enabled, **one existing numbered clip skips the entire
recording** before audio preparation, cache lookup or provider requests. For
example, if only `interview-002.wav` exists, the function returns that path
and index with `null` for start, end, duration and transcript. It assumes the
previous run completed and leaves gaps untouched. Other recordings are
processed normally. Use a fresh folder for incomplete recordings or whenever
the source or settings change.

## Documentation

- [Documentation](https://nshiab.github.io/journalism-media/)
- [llms.txt — Documentation index for AI agents](https://nshiab.github.io/journalism-media/llms.txt)
- [llm.md — Complete Markdown reference](https://nshiab.github.io/journalism-media/llm.md)
- [npm package](https://www.npmjs.com/package/@nshiab/journalism-media)

See [CONTRIBUTING.md](https://github.com/nshiab/journalism-media/blob/main/CONTRIBUTING.md)
for development commands.
