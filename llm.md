**Journalism Media v0.1.0**

***

# The Journalism Library (Media functions)

Split local video, audio, PDFs and text into smaller files with TypeScript or
JavaScript. Part of the [journalism library](https://github.com/nshiab/journalism).

The library is maintained by [Nael Shiab](https://naelshiab.com/), computational
journalist and senior data producer for [CBC News](https://www.cbc.ca/news).

## Installation

Use Node.js 24.21.0 or later. All processing happens locally. No command-line
media tools or API keys are required.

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

## Resume an interrupted run

By default (`skip: false`), the function throws if a planned output file
already exists. It checks for conflicts before writing new parts. Unrelated
files can stay in the output directory.

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("data/raw", "data/parts", { skip: true });
console.table(parts);
```

With `skip: true`, the function keeps existing files, creates missing parts
and returns rows for both. It computes metadata from the source without
checking the contents of existing parts. Use a fresh output folder if you
change the source files or split settings.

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

Defined in: [splitMedia.ts:227](https://github.com/nshiab/journalism-media/blob/v0.1.0/src/media/splitMedia.ts#L227)

Split local video, audio, PDFs and UTF-8 text into files for later processing.
Subdirectories are preserved. By default, an existing output file causes
an error before any new parts are written. Set `skip: true` to keep existing
files and create only missing parts. Skipped paths are included in the results.
Metadata is calculated from the current inputs and settings. Use a fresh
directory if either changes because existing files are not verified.

Text segments have leading and trailing whitespace removed. Internal spacing
and line breaks are preserved. Blank text files produce no parts.

MP4 and MP3 clips copy encoded data, so playback can extend beyond the
requested window to accommodate keyframes or audio packets. Only primary
video and audio tracks are included. WAV clips use PCM audio.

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
Set `skip` to keep existing output files instead of throwing (default false).

###### audio?

\{ `overlap?`: `number`; `seconds?`: `number`; \}

###### audio.overlap?

`number`

###### audio.seconds?

`number`

###### pdf?

\{ `pages?`: `number`; \}

###### pdf.pages?

`number`

###### skip?

`boolean`

###### text?

\{ `paragraphs?`: `undefined`; `tolerance?`: `number`; `words?`: `number`; \} \| \{ `paragraphs`: `number`; `tolerance?`: `undefined`; `words?`: `undefined`; \}

###### video?

\{ `overlap?`: `number`; `seconds?`: `number`; \}

###### video.overlap?

`number`

###### video.seconds?

`number`

#### Returns

`Promise`\<`object`[]\>

One row per part with absolute source and output paths, type,
one-based index, requested start, end and duration in seconds, inclusive
one-based pageStart and pageEnd, and words. Inapplicable values are null.

#### Examples

```ts
import { splitMedia } from "@nshiab/journalism-media";

const parts = await splitMedia("interviews", "clips", {
  video: { seconds: 30, overlap: 5 },
  audio: { seconds: 30, overlap: 5 },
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
