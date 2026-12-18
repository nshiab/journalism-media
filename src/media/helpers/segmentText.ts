import type { TimedText } from "./transcribe.ts";

const tokenizer = new Intl.Segmenter(undefined, { granularity: "word" });

export function endsSentence(text: string) {
  return /[\p{Sentence_Terminal}…][\p{Pe}\p{Pf}"']*$/u.test(text.trimEnd());
}

export function words(text: string) {
  return Array.from(tokenizer.segment(text)).filter((word) => word.isWordLike);
}

// Return the text offset just before the first word whose midpoint is at or
// after the cut. Clamp rounded timestamps before estimating Ollama word times.
export function segmentOffset(unit: TimedText, cut: number, first: number, last: number) {
  if (cut === last) return unit.text.length;
  if (unit.start >= cut) return 0;
  if (unit.end <= cut) return unit.text.length;
  const start = Math.max(first, unit.start);
  const end = Math.min(last, unit.end);
  const tokens = unit.segment ? words(unit.text) : [];
  if (!tokens.length) return (start + end) / 2 < cut ? unit.text.length : 0;
  const fraction = (cut - start) / (end - start);
  const index = Math.ceil(fraction * tokens.length - 0.5);
  return index <= 0 ? 0 : (tokens[index]?.index ?? unit.text.length);
}
