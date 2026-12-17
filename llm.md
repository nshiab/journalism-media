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
Each source gets a folder named after the original file, including its
extension. Subdirectories are preserved. For example, a transcribed
`data/raw/may/interview.mp3` with two clips produces these files.

```text
data/parts/may/interview.mp3/
├── interview-001.mp3
├── interview-002.mp3
├── transcription.txt
├── metrics.json
└── metadata.json
```

`metadata.json` contains the array of rows returned for that source. Only
recordings with transcribed audio get a `transcription.txt` file.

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
With `skip: true`, the log names each source restored from `metadata.json`.
The final summary counts parts created and skipped.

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
console.table(clips.map(({ start, end, transcription }) => ({ start, end, transcription })));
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

Each clip's `transcription` field contains plain text for embeddings. The
full `transcription.txt` uses timestamps from the original recording.
Gemini requests speaker labels by default. Set `transcription.diarization`
to `false` to turn them off. Ollama and unlabeled speech use timestamps alone.

For recordings with multiple requests, speaker numbering starts over in
each section. With diarization enabled, a reminder appears under every heading.

```text
--- Section 2 of 6 ---
Speaker labels apply only to this section. The same label may refer to a different person in another section.

[00:10:04] Speaker 1
When did you arrive?

[00:10:07] Speaker 2
Yesterday morning.
```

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

Each source folder includes a `metrics.json` file with its own transcription
totals, even if you omit `metrics`. Sources without transcription have zero
usage. Pass a fresh `metrics` object to see totals for one call, or reuse
the same object to accumulate totals across calls.

```ts
import { splitMedia } from "@nshiab/journalism-media";

const metrics = {};
await splitMedia("interviews", "clips", { transcription: true, metrics });
console.log(metrics);
```

- `totalRequests`, `totalCacheHits` and `totalErrors` count provider requests,
  cached responses and failed transcription sections.
- `totalInputTokens`, `totalOutputTokens` and `totalCost` include the original
  usage of cached responses and restored folders. `totalUncachedCost` estimates the cost of
  successful fresh requests in USD. Ollama and missing usage add zero.
  Failed requests may still incur charges.
- `totalDurationMs` adds up original request times, including cached responses
  and restored folders. Concurrent requests may overlap.

## Resume an interrupted run

By default (`skip: true`), `splitMedia()` reuses completed folders and
reprocesses incomplete ones. Set `skip: false` to throw if a source folder
already exists, before transcription or writing.

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/parts", { skip: true });
console.table(parts);
```

For each completed folder, the function reads the original rows from
`metadata.json`, including clip timing and plain text. It adds the saved
token counts, estimated cost and duration from `metrics.json` once per
source. Restoring a folder leaves request, cache hit and error counts and
`totalUncachedCost` unchanged. If only `metrics.json` is missing, the rows
are still restored and no usage is added for that source.

If `metadata.json`, a numbered part or the transcript for saved speech is
missing, `skip: true` reprocesses just that source with the current settings.
This can incur new transcription charges. Replacement parts are prepared
before updating the folder. Unrelated files are kept and `metadata.json` is
written last. Invalid or mismatched metadata still causes an error.
Use a fresh output directory when changing source files or settings.

## Documentation

- [Documentation](https://nshiab.github.io/journalism-media/)
- [llms.txt — Documentation index for AI agents](https://nshiab.github.io/journalism-media/llms.txt)
- [llm.md — Complete Markdown reference](https://nshiab.github.io/journalism-media/llm.md)
- [npm package](https://www.npmjs.com/package/@nshiab/journalism-media)

See [CONTRIBUTING.md](https://github.com/nshiab/journalism-media/blob/main/CONTRIBUTING.md)
for development commands.

## Media

### splitMedia()

> **splitMedia**(`source`, `output`, `options?`): `Promise`\<`object`[]\>

Defined in: [splitMedia.ts:388](https://github.com/nshiab/journalism-media/blob/v0.1.0/src/media/splitMedia.ts#L388)

Split local video, audio, PDFs and UTF-8 text into files for later processing.
Each source gets a folder named after the file including its extension.
Subdirectories are preserved. The folder contains numbered parts and a
`metadata.json` array with the rows returned for that source. A separate
`metrics.json` records usage for that source, even when `metrics` is omitted. By default,
complete folders are restored before transcription or splitting. Missing
metadata, a numbered part or a transcript for saved speech triggers a full
rebuild of that source using the current settings. Unrelated files are kept.
Use a fresh output directory if inputs or settings change.

Text segments have leading and trailing whitespace removed. Internal spacing
and line breaks are preserved. Blank text files produce no parts.

MP4 and MP3 clips copy encoded data, so playback can extend beyond the
requested window to accommodate keyframes or audio packets. Only primary
video and audio tracks are included. WAV clips use PCM audio.

Install `@nshiab/journalism-ai` to enable transcription. With `transcription: true`,
set `AI_TRANSCRIPTION_MODEL` and optionally `AI_TRANSCRIPTION_PROVIDER`
(defaults to `AI_PROVIDER`, then Gemini). Gemini receives audio from MP4,
MP3 or WAV. Ollama accepts WAV only. Transcription is off by default.
Audio over 15 minutes is transcribed in roughly ten-minute sections with
five seconds of overlap. Timestamps are mapped back to the original file.
Transcript timing and matches at joins are approximate. Check quotes against
the source. A failed transcription stops processing.

With transcription, clip ends favor sentence endings, pauses, then word
or segment endings within the tolerance. Overlapping clips can repeat text.
Clips without timed speech are still written. Each transcribed recording
gets one `transcription.txt` with timestamps relative to the original recording.
Gemini requests speaker labels by default. For multiple sections, each
heading warns that speaker numbers identify voices only within that section.
Labels and timestamps stay out of the plain text returned for each clip.

#### Parameters

##### source

`string` \| `string`[]

File, folder (recursive), glob (`*` or `**`), or array of paths.
Folders and globs select MP4, MP3, WAV, PDF, TXT and MD files.

##### output

`string`

Directory for numbered parts. Cannot contain the source.

##### options?

Split settings. Audio and video default to 30 seconds with
5 seconds of overlap. PDFs default to one page. Text targets 500 whitespace-separated
words with a tolerance of 20% in words, preferring blank lines, then sentence
endings. Use `text: { paragraphs: 3 }` instead to group whole paragraphs.
`skip` defaults to `true`. Set it to `false` to throw when a source folder
already exists, before any transcription requests or new parts are written.

###### audio?

\{ `overlap?`: `number`; `seconds?`: `number`; `tolerance?`: `number`; \}

Audio clip length, overlap and optional tolerance in seconds.
Tolerance defaults to 5 with transcription, capped at half the difference
between length and overlap. Use 0 for fixed timing.

###### audio.overlap?

`number`

###### audio.seconds?

`number`

###### audio.tolerance?

`number`

###### metrics?

\{ `totalCacheHits?`: `number`; `totalCost?`: `number`; `totalDurationMs?`: `number`; `totalErrors?`: `number`; `totalInputTokens?`: `number`; `totalOutputTokens?`: `number`; `totalRequests?`: `number`; `totalUncachedCost?`: `number`; \}

Pass an empty object to collect transcription totals.
Reuse it across calls to accumulate requests, cache hits, errors, input and
output tokens, estimated costs in USD and request time in milliseconds.
Tokens, `totalCost` and `totalDurationMs` include original usage from cached
responses and restored folders. Folder restores leave requests, cache hits,
errors and `totalUncachedCost` unchanged. Only successful fresh requests add
to `totalUncachedCost`. Missing usage counts as zero. Failed requests can
still incur charges.

###### metrics.totalCacheHits?

`number`

###### metrics.totalCost?

`number`

###### metrics.totalDurationMs?

`number`

###### metrics.totalErrors?

`number`

###### metrics.totalInputTokens?

`number`

###### metrics.totalOutputTokens?

`number`

###### metrics.totalRequests?

`number`

###### metrics.totalUncachedCost?

`number`

###### pdf?

\{ `pages?`: `number`; \}

###### pdf.pages?

`number`

###### skip?

`boolean`

###### text?

\{ `paragraphs?`: `undefined`; `tolerance?`: `number`; `words?`: `number`; \} \| \{ `paragraphs`: `number`; `tolerance?`: `undefined`; `words?`: `undefined`; \}

###### transcription?

`boolean` \| \{ `apiKey?`: `string`; `cache?`: `boolean`; `concurrency?`: `number`; `credentials?`: `string` \| \{ `email`: `string`; `privateKey`: `string`; \}; `diarization?`: `boolean`; `location?`: `string`; `model?`: `string`; `ollama?`: \{ `headers?`: \{\[`key`: `string`\]: `string`; \}; `host`: `string`; \}; `project?`: `string`; `provider?`: `"gemini"` \| `"ollama"`; `vertex?`: `boolean`; \}

Set to `true` to use environment settings or pass
a provider and model. Gemini accepts `apiKey` or Vertex settings (`vertex`,
`project`, `location`, `credentials`). Set `diarization: false` to disable
Gemini speaker labels. Ollama does not support speaker labels.
Use `ollama` to set a custom host and
headers. Journalism AI caches transcripts in `.journalism-cache` by default.
Set `cache: false` to disable this. Set `concurrency` to a positive integer
to limit simultaneous transcription requests across files and sections
within this call (default 1). Results stay in source order. A failure stops
new requests and waits for active requests to settle before cleanup.

###### verbose?

`boolean`

Log source files, transcription sections, model, timing,
usage, cache hits and output counts. Skipped files are listed by name with
the reason. Logs omit transcript text and credentials. Defaults to `false`.

###### video?

\{ `overlap?`: `number`; `seconds?`: `number`; `tolerance?`: `number`; \}

Video clip timing in seconds, with the same settings as audio.

###### video.overlap?

`number`

###### video.seconds?

`number`

###### video.tolerance?

`number`

#### Returns

`Promise`\<`object`[]\>

One row per part with absolute source and output paths, type,
one-based index, requested start, end and duration in seconds, inclusive
one-based pageStart and pageEnd, and words. Enabling transcription adds a
plain-text `transcription` field for the clip. Inapplicable values are null.

#### Examples

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("interviews", "clips", {
  video: { seconds: 30, overlap: 5 },
  audio: { seconds: 30, overlap: 5 },
  verbose: true,
  pdf: { pages: 1 },
  text: { words: 500, tolerance: 100 },
});
console.log(parts);
```

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("interviews", "clips", { skip: true });
console.log(parts.map((part) => part.path));
```

```ts
const metrics = {};
const clips = await splitMedia("interview.mp4", "clips", {
  metrics,
  transcription: { provider: "gemini", vertex: true, concurrency: 3 },
  video: { seconds: 30, overlap: 5, tolerance: 5 },
});
console.log(metrics);
console.log(clips.map(({ start, end, transcription }) => ({ start, end, transcription })));
```

```ts
const clips = await splitMedia("interview.wav", "clips", {
  transcription: { provider: "ollama" },
});
console.log(clips[0].transcription);
```
