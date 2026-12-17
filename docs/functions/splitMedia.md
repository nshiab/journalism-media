[**Journalism Media v0.1.0**](../index.md)

***

[Journalism Media](../globals.md) / splitMedia

# Function: splitMedia()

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
Set `skip` to keep existing output files instead of throwing (default false).

#### audio?

\{ `overlap?`: `number`; `seconds?`: `number`; \}

#### audio.overlap?

`number`

#### audio.seconds?

`number`

#### pdf?

\{ `pages?`: `number`; \}

#### pdf.pages?

`number`

#### skip?

`boolean`

#### text?

\{ `paragraphs?`: `undefined`; `tolerance?`: `number`; `words?`: `number`; \} \| \{ `paragraphs`: `number`; `tolerance?`: `undefined`; `words?`: `undefined`; \}

#### video?

\{ `overlap?`: `number`; `seconds?`: `number`; \}

#### video.overlap?

`number`

#### video.seconds?

`number`

## Returns

`Promise`\<`object`[]\>

One row per part with absolute source and output paths, type,
one-based index, requested start, end and duration in seconds, inclusive
one-based pageStart and pageEnd, and words. Inapplicable values are null.

## Examples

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
