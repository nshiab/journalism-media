[**Journalism Media v0.1.0**](../index.md)

***

[Journalism Media](../globals.md) / splitMedia

# Function: splitMedia()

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

## Parameters

### source

`string` \| `string`[]

File, folder (recursive), glob (`*` or `**`), or array of paths.
Folders and globs select MP4, MP3, WAV, PDF, TXT and MD files.

### output

`string`

Directory for numbered parts. Cannot contain the source.

### options?

Split settings. Audio and video default to 30 seconds with
5 seconds of overlap. PDFs default to one page. Text targets 500 whitespace-separated
words with a tolerance of 20% in words, preferring blank lines, then sentence
endings. Use `text: { paragraphs: 3 }` instead to group whole paragraphs.
`skip` defaults to `true`. Set it to `false` to throw when a source folder
already exists, before any transcription requests or new parts are written.

#### audio?

\{ `overlap?`: `number`; `seconds?`: `number`; `tolerance?`: `number`; \}

Audio clip length, overlap and optional tolerance in seconds.
Tolerance defaults to 5 with transcription, capped at half the difference
between length and overlap. Use 0 for fixed timing.

#### audio.overlap?

`number`

#### audio.seconds?

`number`

#### audio.tolerance?

`number`

#### metrics?

\{ `totalCacheHits?`: `number`; `totalCost?`: `number`; `totalDurationMs?`: `number`; `totalErrors?`: `number`; `totalInputTokens?`: `number`; `totalOutputTokens?`: `number`; `totalRequests?`: `number`; `totalUncachedCost?`: `number`; \}

Pass an empty object to collect transcription totals.
Reuse it across calls to accumulate requests, cache hits, errors, input and
output tokens, estimated costs in USD and request time in milliseconds.
Tokens, `totalCost` and `totalDurationMs` include original usage from cached
responses and restored folders. Folder restores leave requests, cache hits,
errors and `totalUncachedCost` unchanged. Only successful fresh requests add
to `totalUncachedCost`. Missing usage counts as zero. Failed requests can
still incur charges.

#### metrics.totalCacheHits?

`number`

#### metrics.totalCost?

`number`

#### metrics.totalDurationMs?

`number`

#### metrics.totalErrors?

`number`

#### metrics.totalInputTokens?

`number`

#### metrics.totalOutputTokens?

`number`

#### metrics.totalRequests?

`number`

#### metrics.totalUncachedCost?

`number`

#### pdf?

\{ `pages?`: `number`; \}

#### pdf.pages?

`number`

#### skip?

`boolean`

#### text?

\{ `paragraphs?`: `undefined`; `tolerance?`: `number`; `words?`: `number`; \} \| \{ `paragraphs`: `number`; `tolerance?`: `undefined`; `words?`: `undefined`; \}

#### transcription?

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

#### verbose?

`boolean`

Log source files, transcription sections, model, timing,
usage, cache hits and output counts. Skipped files are listed by name with
the reason. Logs omit transcript text and credentials. Defaults to `false`.

#### video?

\{ `overlap?`: `number`; `seconds?`: `number`; `tolerance?`: `number`; \}

Video clip timing in seconds, with the same settings as audio.

#### video.overlap?

`number`

#### video.seconds?

`number`

#### video.tolerance?

`number`

## Returns

`Promise`\<`object`[]\>

One row per part with absolute source and output paths, type,
one-based index, requested start, end and duration in seconds, inclusive
one-based pageStart and pageEnd, and words. Enabling transcription adds a
plain-text `transcription` field for the clip. Inapplicable values are null.

## Examples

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
