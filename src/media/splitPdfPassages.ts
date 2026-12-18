import splitText from "./helpers/splitText.ts";

/**
 * Splits extracted PDF Markdown into passages for search or embeddings.
 * This works locally on rows in memory, including saved extractions. It makes
 * no AI requests and leaves the PDFs, metadata and metrics unchanged.
 *
 * Each part starts a new passage sequence. Cuts target 500 words, preferring
 * a blank line within 100 words, then a sentence ending, then the word target.
 * The last 600 words or fewer stay together. Markdown pipe tables with a
 * header and separator row stay intact, even when longer than 600 words.
 *
 * All passages retain the part's full page range. Use the default one page
 * per part in `splitMedia` when you need exact page references.
 *
 * @example
 * ```ts
 * import { splitMedia, splitPdfPassages } from "@nshiab/journalism-media";
 *
 * // Configure your extraction provider and model before running.
 * const parts = await splitMedia("report.pdf", "parts", { extraction: true });
 * const passages = splitPdfPassages(parts);
 * console.table(passages.filter((passage) => passage.textContent));
 * ```
 *
 * @param rows - Rows from `splitMedia` or saved `metadata.json`, in reading order.
 * Non-PDF rows are ignored.
 * @returns Each PDF passage retains the original `source`, part `path`, `index`,
 * `pageStart` and `pageEnd`. The one-based `passageIndex` restarts for each part.
 * Joining the passages' `textContent` with an empty string restores the part's
 * Markdown. `words` counts non-whitespace runs. A part without text yields one
 * row with null `textContent` and `words`. Check `error` to distinguish failures
 * from blank pages or parts processed without extraction.
 * @category Media
 */
export default function splitPdfPassages(
  rows: readonly {
    source: string;
    path: string;
    type: string;
    index: number;
    pageStart: number | null;
    pageEnd: number | null;
    textContent: string | null;
    error: string | null;
  }[],
) {
  return rows.flatMap(({ source, path, type, index, pageStart, pageEnd, textContent, error }) => {
    if (type !== "pdf") return [];
    const part = { source, path, type, index, pageStart, pageEnd, error };
    const segments = splitText(textContent ?? "", { preserveMarkdown: true });
    const passages = segments.length ? segments : [{ text: null, words: null }];
    return passages.map(({ text, words }, i) => ({
      ...part,
      passageIndex: i + 1,
      textContent: text,
      words,
    }));
  });
}
