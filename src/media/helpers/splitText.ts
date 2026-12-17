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

/**
 * Split on non-whitespace runs, keeping separators with the preceding segment.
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
 * @returns Consecutive segments whose text concatenates to the original input.
 */
export default function splitText(
  text: string,
  options: { words?: number; tolerance?: number; paragraphs?: number } = {},
): { text: string; words: number }[] {
  const { words = 500, tolerance = Math.floor(words / 5), paragraphs } = options;
  const offsets = [0];
  const paragraphEnds: number[] = [];
  const sentenceEnds: number[] = [];
  for (const match of text.matchAll(/\S+\s*/g)) {
    const word = match[0];
    offsets.push(match.index + word.length);
    const count = offsets.length - 1;
    // Normalize only for detecting blank lines. All offsets refer to the original.
    if (/[\r\n][^\S\r\n]*[\r\n]/.test(word.replaceAll("\r\n", "\n"))) {
      paragraphEnds.push(count);
    }
    if (/[\p{Sentence_Terminal}…][\p{Pe}\p{Pf}"']*$/u.test(word.trimEnd())) {
      sentenceEnds.push(count);
    }
  }

  const total = offsets.length - 1;
  if (!total) return text ? [{ text, words: 0 }] : [];
  const segments: { text: string; words: number }[] = [];
  let start = 0;
  function emit(end: number) {
    segments.push({ text: text.slice(offsets[start], offsets[end]), words: end - start });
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
      emit(paragraph(target) ?? sentence(target) ?? target);
    }
  }
  if (start < total) emit(total);
  return segments;
}
