import type { TimedText } from "./transcribe.ts";

const tokenizer = new Intl.Segmenter(undefined, { granularity: "word" });

function words(text: string) {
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

// The same phrase can end one section and start the next inside a much longer
// segment. Only remove a matching phrase across the actual audio overlap.
export function trimSharedPhrase(left: TimedText, right: TimedText) {
  const overlap = left.end - right.start;
  if (overlap <= 0) return;
  const tail = words(left.text);
  const head = words(right.text);
  // Require several words and allow for changes in speaking rate.
  const limit = Math.min(
    tail.length,
    head.length,
    Math.ceil((2 * overlap * tail.length) / (left.end - left.start)),
    Math.ceil((2 * overlap * head.length) / (right.end - right.start)),
  );
  for (let size = limit; size >= 3; size--) {
    const matches = tail
      .slice(-size)
      .every((word, i) => word.segment.toLowerCase() === head[i].segment.toLowerCase());
    if (!matches) continue;
    const firstNew = head[size];
    if (!firstNew) return "";
    return right.text.slice(firstNew.index);
  }
}
