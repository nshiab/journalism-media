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
