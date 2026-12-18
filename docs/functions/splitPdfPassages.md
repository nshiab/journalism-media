[**Journalism Media v0.1.2**](../index.md)

***

[Journalism Media](../globals.md) / splitPdfPassages

# Function: splitPdfPassages()

> **splitPdfPassages**(`rows`): `object`[]

Defined in: [splitPdfPassages.ts:36](https://github.com/nshiab/journalism-media/blob/v0.1.2/src/media/splitPdfPassages.ts#L36)

Splits extracted PDF Markdown into passages for search or embeddings.
This works locally on rows in memory, including saved extractions. It makes
no AI requests and leaves the PDFs, metadata and metrics unchanged.

Each part starts a new passage sequence. Cuts target 500 words, preferring
a blank line within 100 words, then a sentence ending, then the word target.
The last 600 words or fewer stay together. Markdown pipe tables with a
header and separator row stay intact, even when longer than 600 words.

All passages retain the part's full page range. Use the default one page
per part in `splitMedia` when you need exact page references.

## Parameters

### rows

readonly `object`[]

Rows from `splitMedia` or saved `metadata.json`, in reading order.
Non-PDF rows are ignored.

## Returns

`object`[]

Each PDF passage retains the original `source`, part `path`, `index`,
`pageStart` and `pageEnd`. The one-based `passageIndex` restarts for each part.
Joining the passages' `textContent` with an empty string restores the part's
Markdown. `words` counts non-whitespace runs. A part without text yields one
row with null `textContent` and `words`. Check `error` to distinguish failures
from blank pages or parts processed without extraction.

## Example

```ts
import { splitMedia, splitPdfPassages } from "@nshiab/journalism-media";

// Configure your extraction provider and model before running.
const parts = await splitMedia("report.pdf", "parts", { extraction: true });
const passages = splitPdfPassages(parts);
console.table(passages.filter((passage) => passage.textContent));
```
