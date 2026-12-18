**Journalism Media v0.1.2**

***

# The Journalism Library (Media functions)

Split video, audio, PDFs and text for journalism projects. Extract text and
tables from images and PDF pages.
Part of the [journalism library](https://github.com/nshiab/journalism).

The library is maintained by [Nael Shiab](https://naelshiab.com/), computational
journalist and senior data producer for [CBC News](https://www.cbc.ca/news).

> [!TIP]
> To learn how to use this library and more, check out
> [Code Like a Journalist](https://www.code-like-a-journalist.com/), a free and
> open-source data analysis and data visualization course in TypeScript. You
> might also find
> [simple-data-analysis](https://github.com/nshiab/simple-data-analysis) useful.

## Installation

Use Node.js 24.21.0 or later.

```sh
npm install @nshiab/journalism-media
```

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/parts");
console.table(parts);
```

Each row includes `textContent` with the text of the part, its transcription
or extracted Markdown. It is `null` when no text is available.

Each source gets its own folder. Completed folders are reused by default.
Use a fresh folder if inputs or settings change or saved rows lack `textContent`.

Splitting runs locally. For optional transcription or text extraction with
Gemini or Ollama, also install [@nshiab/journalism-ai](https://github.com/nshiab/journalism-ai).

To start a data project with folders, configuration and documentation for AI
agents, run `npx @nshiab/setup-data-project`.

## Documentation

- [splitMedia options and examples](https://nshiab.github.io/journalism-media/functions/splitMedia.html)
- [llms.txt — Documentation index for AI agents](https://nshiab.github.io/journalism-media/llms.txt)
- [llm.md — Complete Markdown reference](https://nshiab.github.io/journalism-media/llm.md),
  for AI assistants or offline reading
- [npm package](https://www.npmjs.com/package/@nshiab/journalism-media)

See
[CONTRIBUTING.md](https://github.com/nshiab/journalism-media/blob/main/CONTRIBUTING.md)
for development commands.

## Media

### splitMedia()

> **splitMedia**(`source`, `output`, `options?`): `Promise`\<`object`[]\>

Defined in: [splitMedia.ts:504](https://github.com/nshiab/journalism-media/blob/v0.1.2/src/media/splitMedia.ts#L504)

Splits local video, audio, PDFs and text, copies images and returns one row per part.
For example, `splitMedia("raw", "parts")` splits `raw/may/interview.mp3` into
`parts/may/interview.mp3/interview-001.mp3`, `interview-002.mp3` and so on.

Each folder includes `metadata.json` with the returned rows and `metrics.json`
with the source's AI usage. Completed folders are reused by default.
Use a fresh folder if inputs or settings change or saved rows lack `textContent`.

MP4 and MP3 playback can extend beyond the requested times to include complete
frames or audio packets. Only the primary video and audio tracks are kept.

For transcription or extraction, install `@nshiab/journalism-ai`.
To transcribe recordings, set `AI_TRANSCRIPTION_MODEL` or pass
`transcription.model`. Only the audio track is sent for MP4 files.

Transcription adjusts cuts to favor sentence endings, pauses, then word or
segment endings. Overlapping clips can share text. When a cut falls inside
an Ollama segment, clip text assumes the words are evenly spaced.
Each transcribed recording gets one `textContent.md` with timestamps
from the original recording.
Audio over 15 minutes is transcribed in roughly ten-minute sections with
five seconds of overlap. With diarization enabled, speaker labels restart
in each section. Check quotes and speaker identities against the recording.

Extraction sends each image or PDF part to a model to read visible text
and tables as Markdown. Each source gets one `textContent.md` with page
headings for PDFs. Check quotations and figures against the original.

#### Parameters

##### source

`string` \| `string`[]

File, folder, glob or array of paths. Folders are searched
recursively. Supports MP4, MP3, WAV, PDF, JPEG, PNG, WebP, UTF-8 TXT and MD.
Images are copied unchanged with their original filename.

##### output

`string`

Destination folder. It cannot contain the source.

##### options?

###### audio?

\{ `overlap?`: `number`; `seconds?`: `number`; `tolerance?`: `number`; \}

Audio clip settings in seconds.

###### audio.overlap?

`number`

Time shared with the next clip. Defaults to 5 seconds.

###### audio.seconds?

`number`

Target clip length. Defaults to 30 seconds.

###### audio.tolerance?

`number`

Maximum shift for speech boundaries. Defaults to 5 seconds, capped at `(seconds - overlap) / 2`. Use 0 for fixed timing.

###### extraction?

`boolean` \| \{ `apiKey?`: `string`; `cache?`: `boolean`; `concurrency?`: `number`; `credentials?`: `string` \| \{ `email`: `string`; `privateKey`: `string`; \}; `location?`: `string`; `model?`: `string`; `project?`: `string`; `provider?`: `"gemini"` \| `"ollama"`; `vertex?`: `boolean`; \}

Off by default. Set to `true` to use environment
settings, or pass an object with these options.
- `provider` defaults to `AI_EXTRACTION_PROVIDER`, then `AI_PROVIDER`, then
  `"gemini"`.
- `model` defaults to `AI_EXTRACTION_MODEL`.
- Gemini accepts the same `apiKey`, `vertex`, `project`, `location` and
  `credentials` settings as transcription.
- `concurrency` limits simultaneous requests for images or PDF parts (default 1).
- `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI cache.

###### metrics?

\{ `totalCacheHits?`: `number`; `totalCost?`: `number`; `totalDurationMs?`: `number`; `totalErrors?`: `number`; `totalInputTokens?`: `number`; `totalOutputTokens?`: `number`; `totalRequests?`: `number`; `totalUncachedCost?`: `number`; \}

Pass `{}` to collect totals or reuse an object across calls.
Restored folders add the saved tokens, estimated cost and request duration
once per source. Missing `metrics.json` adds no usage. Failed requests can
still incur charges.

###### metrics.totalCacheHits?

`number`

Responses served by the Journalism AI cache.

###### metrics.totalCost?

`number`

Estimated cost in USD, including cached responses.

###### metrics.totalDurationMs?

`number`

Sum of original request durations in milliseconds, including cached responses. Concurrent requests can overlap.

###### metrics.totalErrors?

`number`

Failed transcription or extraction requests.

###### metrics.totalInputTokens?

`number`

Reported input tokens, including cached responses.

###### metrics.totalOutputTokens?

`number`

Reported output tokens, including cached responses.

###### metrics.totalRequests?

`number`

Provider requests, including failed attempts.

###### metrics.totalUncachedCost?

`number`

Estimated cost in USD of successful fresh requests only.

###### pdf?

\{ `pages?`: `number`; \}

Set `pages` to the number of pages per part (default 1).

###### pdf.pages?

`number`

Pages per part. Defaults to 1.

###### skip?

`boolean`

Defaults to `true`. Restore saved rows with their
original settings. Missing metadata, parts or generated Markdown cause
that source to be reprocessed, which can incur charges.
To repair AI-generated output, enable the original transcription or extraction
option. Invalid metadata throws. Set to `false` to reject existing source folders
before splitting or making AI requests.

###### text?

\{ `paragraphs?`: `undefined`; `tolerance?`: `number`; `words?`: `number`; \} \| \{ `paragraphs`: `number`; `tolerance?`: `undefined`; `words?`: `undefined`; \}

`words` defaults to 500 per part. `tolerance` is a
word count and defaults to 20% of the target, rounded down. Cuts favor
blank lines, then sentence endings. Use `{ paragraphs: 3 }` instead to group
whole paragraphs. Parts are trimmed. Blank files produce no parts.

###### transcription?

`boolean` \| \{ `apiKey?`: `string`; `cache?`: `boolean`; `concurrency?`: `number`; `credentials?`: `string` \| \{ `email`: `string`; `privateKey`: `string`; \}; `diarization?`: `boolean`; `location?`: `string`; `model?`: `string`; `ollama?`: \{ `headers?`: \{\[`key`: `string`\]: `string`; \}; `host`: `string`; \}; `project?`: `string`; `provider?`: `"gemini"` \| `"ollama"`; `vertex?`: `boolean`; \}

Off by default. Set to `true` to use environment
settings, or pass an object with these options.
- `provider` defaults to `AI_TRANSCRIPTION_PROVIDER`, then `AI_PROVIDER`, then
  `"gemini"` when no provider settings are supplied.
- `model` defaults to `AI_TRANSCRIPTION_MODEL`.
- For Gemini, use `apiKey` (`AI_KEY`) or Vertex AI with `project` (`AI_PROJECT`),
  `location` (`AI_LOCATION`) and optional `credentials`. Set `vertex: false`
  to use the Developer API when a Vertex project is configured.
- `diarization` defaults to `true` for Gemini. Set it to `false` to omit
  speaker labels. Ollama does not support speaker labels.
- `ollama` sets a custom server with `host` and optional `headers`.
- `concurrency` limits simultaneous requests across files and sections (default 1).
- `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI
  cache in `.journalism-cache`. This does not disable folder reuse.

###### verbose?

`boolean`

Log progress, request details and part counts without
generated text or credentials. Defaults to `false`.

###### video?

\{ `overlap?`: `number`; `seconds?`: `number`; `tolerance?`: `number`; \}

Video clip settings in seconds.

###### video.overlap?

`number`

Time shared with the next clip. Defaults to 5 seconds.

###### video.seconds?

`number`

Target clip length. Defaults to 30 seconds.

###### video.tolerance?

`number`

Maximum shift for speech boundaries. Defaults to 5 seconds, capped at `(seconds - overlap) / 2`. Use 0 for fixed timing.

#### Returns

`Promise`\<`object`[]\>

Rows sorted by source path, then part number. Each has absolute
`source` and `path`, `type`, a one-based `index`, requested `start`, `end`
and `duration` in seconds, inclusive `pageStart` and `pageEnd`, and a `words`
count. `textContent` contains the trimmed segment for TXT and MD files, plain
speech for transcribed clips or extracted Markdown for images and PDF parts.
It is `null` when no text is available.

#### Examples

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/parts", {
  video: { seconds: 60, overlap: 5 },
  pdf: { pages: 2 },
  text: { paragraphs: 3 },
  verbose: true,
});
console.table(parts);
```

```ts
import { splitMedia } from "@nshiab/journalism-media";

// Set AI_TRANSCRIPTION_MODEL and AI_PROJECT for Vertex AI.
const metrics = {};
const clips = await splitMedia("interview.mp4", "clips", {
  transcription: { provider: "gemini", vertex: true, location: "us", concurrency: 3 },
  metrics,
});
console.table(clips);
console.log(metrics);
```

```ts
import { splitMedia } from "@nshiab/journalism-media";

// Set AI_TRANSCRIPTION_MODEL to an installed Ollama transcription model.
const clips = await splitMedia("interview.wav", "clips", {
  transcription: { provider: "ollama" },
});
console.log(clips[0]?.textContent);
```

```ts
import { splitMedia } from "@nshiab/journalism-media";

// Set AI_EXTRACTION_MODEL, AI_PROJECT and AI_LOCATION for Vertex AI.
const pages = await splitMedia("report.pdf", "parts", {
  extraction: { provider: "gemini", vertex: true, concurrency: 3 },
});
console.log(pages[0]?.textContent);
```
