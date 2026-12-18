import type { TimedText } from "./transcribe.ts";

const tokenizer = new Intl.Segmenter(undefined, { granularity: "word" });

export function words(text: string) {
  return Array.from(tokenizer.segment(text)).filter((word) => word.isWordLike);
}

// Ollama times whole segments. Estimate the words in a partial segment without
// presenting estimated word times as actual speech boundaries in the TXT file.
export function segmentText(unit: TimedText, start: number, end: number) {
  const text = unit.text.trim();
  if (unit.start === unit.end || (start <= unit.start && end >= unit.end)) return text;
  const tokens = words(text);
  if (!tokens.length) {
    const midpoint = (unit.start + unit.end) / 2;
    return midpoint >= start && midpoint < end ? text : "";
  }

  function offset(time: number) {
    const fraction = (time - unit.start) / (unit.end - unit.start);
    const index = Math.ceil(fraction * tokens.length - 0.5);
    return index <= 0 ? 0 : (tokens[index]?.index ?? text.length);
  }
  return text.slice(offset(start), offset(end)).trim();
}
