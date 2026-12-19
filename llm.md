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
or extracted Markdown. For every media type, `words` counts groups of
characters separated by whitespace in `textContent`. Both fields are `null`
when no text is available.

Audio and video clips target one minute. With transcription, the first cut
can move between 45 and 75 seconds to keep a sentence together. If it falls
at 72 seconds, the next clip starts there. On recordings longer than 15
minutes, temporary transcription requests extend 15 seconds on each side
of a section boundary. At 10:00, both requests include 9:45 through 10:15.
The transcript switches from the first request to the second only once.
It prefers a shared pause, then a shared sentence ending, then matching
words near the middle. When the requests disagree, the library keeps
one reading unless both report a pause between sentences. Speaker numbers
restart in each section. The same number can refer to different people across sections.
Check important quotes and figures against the recording. The final clips
remain consecutive.

If the library cannot reliably join conflicting transcriptions, it marks
each affected clip with `needsReview: true`. Even with `verbose: false`,
the warning lists the audio or video clip to play, the source recording
and time range, and the `metadata.json` file and row `index` to edit.
Compare the clip with that row's `textContent`. If satisfied, change
`"needsReview": true` to `"needsReview": false` in that row. The next run
reuses the saved rows and warns only about clips still marked for review.
The flag alone never triggers another transcription request.

PDF parts use consecutive page ranges, and TXT and Markdown parts target
500 words without repeating passages.

Each source gets its own folder. Completed folders are reused by default.
Use a fresh folder if inputs, settings or the metadata format change.

Splitting runs locally. For optional transcription or text extraction with
Gemini or Ollama, also install [@nshiab/journalism-ai](https://github.com/nshiab/journalism-ai).

Both AI operations retry temporary errors twice by default. If a request
still fails, the remaining work continues. Check `error` on each row to
distinguish a failed request from a blank page or silent clip. A final warning
lists relative paths and affected pages or recording sections, even with
`verbose: false`.

```ts
import { splitMedia } from "@nshiab/journalism-media";

// Configure your provider and models before running.
const metrics = {};
const rows = await splitMedia("data/raw", "data/parts", {
  transcription: { concurrency: 3, retry: 2 },
  extraction: { concurrency: 5, retry: 2 },
  metrics,
  verbose: true,
});
console.table(rows.filter((row) => row.error));
console.table(metrics);
```

Rerun with the same options and output folder to recover failed parts.
Successful pages and recording sections are reused even with `cache: false`.
Set `retry: 0` to disable automatic retries within a run.

To start a data project with folders, configuration and documentation for AI
agents, run `npx @nshiab/setup-data-project`.

## Split PDF pages and text

`pdf.pages` sets the number of pages per PDF file. With extraction enabled,
`pdf.text` splits each file's Markdown into passages locally. The defaults
are one page per file and a target of 500 words per passage.

```ts
import { splitMedia } from "@nshiab/journalism-media";

// Configure your extraction provider and model before running.
const passages = await splitMedia("report.pdf", "parts", {
  extraction: true,
  pdf: { pages: 1, text: { words: 500 } },
});
console.table(passages.filter((passage) => passage.textContent));
```

As with plain text, cuts favor paragraph breaks within 20% of the word
target, then sentence endings. Set `pdf.text.tolerance` in words to adjust
this range, or set `pdf.text` to `{ paragraphs: 2 }` to group whole paragraphs.
Passages never overlap. Markdown pipe tables stay together even if long.

Each PDF part gets one extraction, regardless of passage count. With
`pdf.pages` set to 2, passages can cross a page boundary and share the full page
range. Keep one page per part for precise citations.

Each passage has a row in the result and in `metadata.json`. The file's
`path` and `index` stay the same and `passageIndex` starts at 1 in each
file. Joining a part's `textContent` values with `""` restores its Markdown.
Blank and failed parts each produce a row with null `textContent`.
Check `error` for failures.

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

Defined in: [splitMedia.ts:741](https://github.com/nshiab/journalism-media/blob/v0.1.2/src/media/splitMedia.ts#L741)

Splits local video, audio, PDFs and text, copies images and returns one row
per part or extracted PDF passage.
For example, `splitMedia("raw", "parts")` splits `raw/may/interview.mp3` into
`parts/may/interview.mp3/interview-001.mp3`, `interview-002.mp3` and so on.

Each folder includes `metadata.json` with the returned rows and `metrics.json`
with the source's AI usage. Completed folders are reused by default.
Use a fresh folder if inputs, settings or the metadata format change.

MP4 and MP3 playback can extend beyond the requested times to include complete
frames or audio packets. Only the primary video and audio tracks are kept.

For transcription or extraction, install `@nshiab/journalism-ai`.
To transcribe recordings, set `AI_TRANSCRIPTION_MODEL` or pass
`transcription.model`. Only the audio track is sent for MP4 files.

Audio and video clips target 60 seconds. Each clip starts at the previous
clip's end. Without transcription, cuts follow the target. With transcription,
the library automatically looks up to 15 seconds before and after the target,
capped at half the clip length. A sentence ending at 72 seconds can move
the first cut there.

Within that window, prefer a sentence ending, then a pause of at least
0.4 seconds, then a word or segment ending. If none is available, cut at
the target. A short remainder within that window joins the last clip.
Each word normally goes to the clip containing its midpoint. A midpoint
exactly on a cut goes to the next clip. If overlapping timestamps would
reverse the words, the library keeps them together in transcript order.
For Ollama segments, it estimates word spacing within the recording.
The last clip includes any remaining words, even if the provider rounded
their timestamps past the end. Each transcribed recording gets one
`textContent.md` with timestamps from the original recording.

For audio longer than 15 minutes, the library sends roughly ten-minute
sections to the transcription provider. Each internal boundary gets 15
seconds of padding on each side. Within these 30 shared seconds the
transcript switches from the earlier request to the later one only once.
It prefers a pause shared by both requests, then a shared sentence
ending, then matching words near the middle. A period alone cannot
justify switching between conflicting readings. Without a shared pause
between sentences, the library keeps one version of a disputed passage.
This can omit words that appear in only one reading. With diarization
enabled, speaker labels restart in each section. Check quotes and
figures against the recording.

If the requests disagree and the library cannot find a reliable cut,
each clip overlapping the shared interval gets `needsReview: true`.
Even with `verbose: false`, a warning lists the playable clip path,
the source recording and time range, and the `metadata.json` path
and row index. Play the clip and check the row's `textContent`.
If satisfied, set `needsReview` to `false` in that row. Subsequent
runs that reuse the folder warn only for clips still marked for review.
A review flag alone never triggers a retry.

Extraction sends each image or PDF part to a model to read visible text
and tables as Markdown. Each source gets one `textContent.md` with page
headings for PDFs. Check quotations and figures against the original.

Each PDF part's Markdown is split locally into passages without overlap or
extra model requests. Passages keep the part's path, index and page range.
A passage can span pages in a multi-page part. Keep one page per part for
exact page references. Markdown pipe tables stay together even when long.
Joining a part's passages with an empty string restores its Markdown.
A blank, failed or unextracted part yields one row with null text and word count.

Both operations retry timeouts, rate limits and temporary service errors
twice by default. Each retry holds its concurrency slot and waits for
Retry-After when available, otherwise using exponential backoff with jitter.
Set `retry: 0` to disable retries or supply a synchronous or asynchronous
`retryCheck(error)` to decide which request errors to retry. A retry can
incur another charge if the provider processed a request before a timeout.

If a request still fails, processing continues. Check `row.error` before
using the text. Every clip overlapping a failed section carries its error
and may still contain speech from successful sections. One final warning
lists unresolved failures with paths relative to the working directory,
even when `verbose` is false. Invalid configuration, authentication failures,
local file errors and exceptions from `retryCheck` still reject the call.

Rerun with the same inputs, settings and output folder to retry only failed
requests. Successful PDF parts are restored from metadata. For recordings
with both successful and failed sections, `partial-transcript.json` stores
timed speech until recovery. Repairing a recording can shift clip boundaries.
This reuse works even with the AI response cache disabled.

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

\{ `seconds?`: `number`; \}

Audio clip settings in seconds.

###### audio.seconds?

`number`

Target clip length. Defaults to 60 seconds.

###### extraction?

`boolean` \| \{ `apiKey?`: `string`; `cache?`: `boolean`; `concurrency?`: `number`; `credentials?`: `string` \| \{ `email`: `string`; `privateKey`: `string`; \}; `location?`: `string`; `model?`: `string`; `project?`: `string`; `provider?`: `"gemini"` \| `"ollama"`; `retry?`: `number`; `retryCheck?`: (`error`) => `boolean` \| `Promise`\<`boolean`\>; `vertex?`: `boolean`; \}

Off by default. Set to `true` to use environment
settings, or pass an object with these options.
- `provider` defaults to `AI_EXTRACTION_PROVIDER`, then `AI_PROVIDER`, then
  `"gemini"`.
- `model` defaults to `AI_EXTRACTION_MODEL`.
- Gemini accepts the same `apiKey`, `vertex`, `project`, `location` and
  `credentials` settings as transcription.
- `concurrency` limits simultaneous requests for images or PDF parts (default 1).
- `retry` sets additional attempts per image or PDF part (default 2).
  `retryCheck` overrides the default check for temporary errors.
- `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI cache.

###### metrics?

\{ `totalCacheHits?`: `number`; `totalCost?`: `number`; `totalDurationMs?`: `number`; `totalErrors?`: `number`; `totalFailures?`: `number`; `totalInputTokens?`: `number`; `totalOutputTokens?`: `number`; `totalRequests?`: `number`; `totalRetries?`: `number`; `totalUncachedCost?`: `number`; \}

Pass `{}` to collect totals or reuse an object across calls.
Restored folders add the saved tokens, estimated cost and request duration
once per source. Missing `metrics.json` adds no usage. `totalRequests` counts
dispatched provider calls including `totalRetries`, excluding cache hits.
Any SDK-internal retries stay within the same provider call. `totalErrors`
counts failed attempts, even when a retry succeeds. `totalFailures` counts
unresolved requests once per part or section in this run. Failed requests
can still incur charges that the provider does not report in the totals.

###### metrics.totalCacheHits?

`number`

Responses served by the Journalism AI cache.

###### metrics.totalCost?

`number`

Estimated cost in USD, including cached responses.

###### metrics.totalDurationMs?

`number`

Sum of request durations in milliseconds, including failed attempts and cached responses. Excludes retry delays. Concurrent requests can overlap.

###### metrics.totalErrors?

`number`

Failed attempts, including those that later recovered.

###### metrics.totalFailures?

`number`

PDF parts, images or recording sections that failed after the final attempt.

###### metrics.totalInputTokens?

`number`

Reported input tokens, including cached responses.

###### metrics.totalOutputTokens?

`number`

Reported output tokens, including cached responses.

###### metrics.totalRequests?

`number`

Provider requests, including failed attempts.

###### metrics.totalRetries?

`number`

Additional provider requests dispatched after a failure, included in totalRequests.

###### metrics.totalUncachedCost?

`number`

Estimated cost in USD of successful fresh requests only.

###### pdf?

\{ `pages?`: `number`; `text?`: \{ `paragraphs?`: `undefined`; `tolerance?`: `number`; `words?`: `number`; \} \| \{ `paragraphs`: `number`; `tolerance?`: `undefined`; `words?`: `undefined`; \}; \}

Set `pages` to the number of pages per part (default 1).
When extraction is enabled, `pdf.text` uses the same options and defaults as
`options.text` independently for each part. For example, set
`pdf.text` to `{ paragraphs: 2 }` for two paragraphs per passage.

###### pdf.pages?

`number`

Pages per part. Defaults to 1.

###### pdf.text?

\{ `paragraphs?`: `undefined`; `tolerance?`: `number`; `words?`: `number`; \} \| \{ `paragraphs`: `number`; `tolerance?`: `undefined`; `words?`: `undefined`; \}

Split extracted Markdown within each part. Defaults to a 500-word target.

###### skip?

`boolean`

Defaults to `true`. Restore saved rows with their
original settings. With the corresponding AI option enabled, retry failed
parts and sections. Missing metadata, parts or generated Markdown can cause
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

`boolean` \| \{ `apiKey?`: `string`; `cache?`: `boolean`; `concurrency?`: `number`; `credentials?`: `string` \| \{ `email`: `string`; `privateKey`: `string`; \}; `diarization?`: `boolean`; `location?`: `string`; `model?`: `string`; `ollama?`: \{ `headers?`: \{\[`key`: `string`\]: `string`; \}; `host`: `string`; \}; `project?`: `string`; `provider?`: `"gemini"` \| `"ollama"`; `retry?`: `number`; `retryCheck?`: (`error`) => `boolean` \| `Promise`\<`boolean`\>; `vertex?`: `boolean`; \}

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
- `retry` sets additional attempts per section (default 2). `retryCheck` overrides
  the default check for temporary errors.
- `cache` defaults to `true`. Set it to `false` to bypass the Journalism AI
  cache in `.journalism-cache`. This does not disable folder reuse.

###### verbose?

`boolean`

Log progress, retry attempts, delays and part counts without
generated text or credentials. Defaults to `false`.

###### video?

\{ `seconds?`: `number`; \}

Video clip settings in seconds.

###### video.seconds?

`number`

Target clip length. Defaults to 60 seconds.

#### Returns

`Promise`\<`object`[]\>

Rows sorted by source path, part number and passage. Each has absolute
`source` and `path`, `type`, a one-based `index`, requested `start`, `end`
and `duration` in seconds, and inclusive `pageStart` and `pageEnd`.
For every media type, `words` counts non-whitespace runs in `textContent`
and is null when `textContent` is null. `passageIndex` starts at
1 for each PDF part and is null for other media. `textContent` contains the
trimmed segment for TXT and MD files, plain speech for transcribed clips
or extracted Markdown for images and PDF passages.
It is `null` when no text is available. `error` contains a message for
incomplete AI results and is `null` otherwise. `needsReview` is a boolean
indicating an unresolved transcription join. A value of `false` does
not guarantee transcription accuracy.

#### Examples

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/parts", {
  video: { seconds: 90 },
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
  pdf: { pages: 1, text: { words: 500 } },
  extraction: { provider: "gemini", vertex: true, concurrency: 3, retry: 2 },
});
console.table(pages.filter((page) => page.error));
```
