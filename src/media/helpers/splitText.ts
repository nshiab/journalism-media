// Targets only move forward. Visit each boundary at most once, preferring the earlier one on ties.
function nearestBoundary(ends: number[], tolerance: number) {
  let i = 0;
  return (target: number) => {
    while (i + 1 < ends.length && Math.abs(ends[i + 1] - target) < Math.abs(ends[i] - target)) {
      i++;
    }
    const end = ends[i];
    return end !== undefined && Math.abs(end - target) <= tolerance ? end : undefined;
  };
}

// Map cuts inside a Markdown table to its edges, in the same word units as splitText.
function tableCuts(text: string) {
  const cuts = new Map<number, { before: number; after: number }>();
  if (!text.includes("|")) return cuts;
  const lines = text.split(/\r\n?|\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const before = count;
    count += lines[i].match(/\S+/g)?.length ?? 0;
    const separator = lines[i + 1];
    if (!lines[i].includes("|") || !separator?.includes("|")) continue;
    const cells = separator
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|");
    if (!cells.every((cell) => /^:?-+:?$/.test(cell.trim()))) continue;
    while (lines[i + 1]?.includes("|")) {
      count += lines[++i].match(/\S+/g)?.length ?? 0;
    }
    const table = { before, after: count };
    for (let cut = before + 1; cut < count; cut++) cuts.set(cut, table);
  }
  return cuts;
}

/**
 * Count non-whitespace runs as words and trim the edges of each segment by default.
 * Paragraphs end at blank lines. In word mode, prefer a nearby paragraph end,
 * then sentence punctuation, then the exact target word count.
 *
 * @example
 * ```ts
 * const segments = splitText("One.\n\nTwo.", { paragraphs: 1 });
 * console.log(segments);
 * ```
 * @param text Original text, including whitespace.
 * @param options Validated word target and tolerance, or a paragraph count.
 * Set preserveMarkdown to keep pipe tables and all whitespace in PDF passages.
 * @returns Segments with internal whitespace preserved. Blank input yields none.
 */
export default function splitText(
  text: string,
  options: {
    words?: number;
    tolerance?: number;
    paragraphs?: number;
    preserveMarkdown?: boolean;
  } = {},
): { text: string; words: number }[] {
  const { words = 500, tolerance = Math.floor(words / 5), paragraphs } = options;
  const tables = options.preserveMarkdown ? tableCuts(text) : undefined;
  const offsets = [0];
  const paragraphEnds: number[] = [];
  const sentenceEnds: number[] = [];
  for (const match of text.matchAll(/\S+\s*/g)) {
    const word = match[0];
    offsets.push(match.index + word.length);
    const count = offsets.length - 1;
    if (tables?.has(count)) continue;
    // Normalize only for detecting blank lines. All offsets refer to the original.
    if (/[\r\n][^\S\r\n]*[\r\n]/.test(word.replaceAll("\r\n", "\n"))) {
      paragraphEnds.push(count);
    }
    if (/[\p{Sentence_Terminal}…][\p{Pe}\p{Pf}"']*$/u.test(word.trimEnd())) {
      sentenceEnds.push(count);
    }
  }

  const total = offsets.length - 1;
  const segments: { text: string; words: number }[] = [];
  let start = 0;
  function emit(end: number) {
    const part = text.slice(offsets[start], offsets[end]);
    segments.push({ text: options.preserveMarkdown ? part : part.trim(), words: end - start });
    start = end;
  }

  if (paragraphs !== undefined) {
    for (let i = paragraphs - 1; i < paragraphEnds.length; i += paragraphs) {
      emit(paragraphEnds[i]);
    }
  } else {
    const paragraph = nearestBoundary(paragraphEnds, tolerance);
    const sentence = nearestBoundary(sentenceEnds, tolerance);
    while (total - start > words + tolerance) {
      const target = start + words;
      const end = paragraph(target) ?? sentence(target) ?? target;
      const table = tables?.get(end);
      if (!table) emit(end);
      else if (table.before === start || table.after - end < end - table.before) emit(table.after);
      else emit(table.before);
    }
  }
  if (start < total) emit(total);
  return segments;
}
