import { endsSentence, words } from "./segmentText.ts";
import type { Transcript } from "./transcribe.ts";

type Unit = Transcript["units"][number];
type Token = { unit: Unit; key: string; offset: number; limit: number; start: number; end: number };

// Gemini times words. For Ollama, estimate positions within the segment and
// retain source offsets so we can copy the original punctuation and spacing.
function tokens(units: Unit[]) {
  const result: Token[] = [];
  for (const unit of units) {
    const parts = unit.segment ? words(unit.text) : [];
    const count = Math.max(1, parts.length);
    const length = (unit.end - unit.start) / count;
    for (let i = 0; i < count; i++) {
      const offset = i ? parts[i].index : 0;
      const limit = parts[i + 1]?.index ?? unit.text.length;
      // Keep internal punctuation, especially decimal points and vote counts.
      const key = unit.text
        .slice(offset, limit)
        .trim()
        .toLowerCase()
        .replace(/[\p{Sentence_Terminal},;:—]+$/u, "");
      result.push({
        unit,
        key,
        offset,
        limit,
        start: unit.start + i * length,
        end: i + 1 === count ? unit.end : unit.start + (i + 1) * length,
      });
    }
  }
  return result;
}

function terminal(token: Token) {
  return endsSentence(token.unit.text.slice(token.offset, token.limit));
}

function sentences(tokens: Token[]) {
  const result: Token[][] = [];
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (terminal(tokens[i])) {
      result.push(tokens.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < tokens.length) result.push(tokens.slice(start));
  return result;
}

function lastToken(sentence: Token[]) {
  return sentence[sentence.length - 1];
}

function spellingVariant(a: Token, b: Token) {
  return (
    a.key !== b.key && a.key.replace(/ise(d|s)?$/, "ize$1") === b.key.replace(/ise(d|s)?$/, "ize$1")
  );
}

function sameWord(a: Token, b: Token) {
  return a.key === b.key || spellingVariant(a, b);
}

// Join a trailing fragment to its continuation only when the end of one
// reading repeats the beginning of the other. Never switch at an interior word.
function continuation(first: Token[], second: Token[]) {
  const final = lastToken(first);
  if (terminal(final) || final.end >= lastToken(second).end || first[0].start > second[0].start)
    return;
  // A request can omit a word during a gap in the timestamps. Require
  // everything it did report there to agree with the intact fragment.
  let i = 0;
  for (let j = 0; j < second.length - 1; j++) {
    const word = second[j];
    while (i < first.length && first[i].end <= word.start) i++;
    if (i === first.length || first[i].start >= word.end || !sameWord(first[i], word)) break;
    i++;
    if (i === first.length) {
      if (i === j + 1) return second;
      if (second[j + 1].start >= final.end) return first.concat(second.slice(j + 1));
    }
  }
  // Estimates inside long segments can drift. Require a full repeated
  // phrase before extending a fragment without matching word times.
  if (!final.unit.segment) return;
  for (let size = Math.min(first.length, second.length - 1); size >= 2; size--) {
    const start = first.length - size;
    if (second[size].start < final.end || first[start].start >= second[size - 1].end) continue;
    if (second.slice(0, size).every((word, index) => sameWord(word, first[start + index]))) {
      if (start === 0) return second;
      return first.concat(second.slice(size));
    }
  }
}

// At the edges use the request that heard the rest of the sentence. Inside
// the shared interval prefer more words, then a sentence ending, then the
// request with more context on its side of the boundary.
function choose(left: Token[], right: Token[], start: number, end: number) {
  if (!left.length || !right.length) return left.concat(right);
  const joined = continuation(left, right) ?? continuation(right, left);
  if (joined) return joined;
  const first = Math.min(left[0].start, right[0].start);
  const last = Math.max(lastToken(left).end, lastToken(right).end);
  if (first <= start && last < end) return left;
  if (last >= end && first > start) return right;
  if (left.length !== right.length) return left.length > right.length ? left : right;
  const completeLeft = terminal(lastToken(left));
  const completeRight = terminal(lastToken(right));
  if (completeLeft !== completeRight) return completeLeft ? left : right;
  return (first + last) / 2 <= (start + end) / 2 ? left : right;
}

// Estimates from adjacent speech can overlap by a few milliseconds. Keep
// these separate, including repeats, unless both describe the same instant.
function separate(previous: Token, next: Token) {
  const overlap = previous.end - next.start;
  if (overlap < 0) return true;
  if (previous.start === next.start || spellingVariant(previous, next)) return false;
  return overlap <= 0.02;
}

// If only one provider response inserts a sentence break, keep the competing
// sentences together until both sides have finished covering the same audio.
function reconcile(left: Token[], right: Token[], start: number, end: number) {
  if (!left.length || !right.length) return left.concat(right);
  const readings = sentences(left)
    .concat(sentences(right))
    .sort((a, b) => a[0].start - b[0].start);
  const result: Token[] = [];
  let i = 0;
  while (i < readings.length) {
    const earlier: Token[] = [];
    const later: Token[] = [];
    let through: Token | undefined;
    while (i < readings.length) {
      const reading = readings[i];
      const first = reading[0];
      if (through && separate(through, first)) break;
      const target = first.unit.section === left[0].unit.section ? earlier : later;
      for (const word of reading) target.push(word);
      const last = lastToken(reading);
      if (!through || last.end > through.end) through = last;
      i++;
    }
    for (const word of choose(earlier, later, start, end)) result.push(word);
  }
  return result;
}

export default function joinWindow(
  timeline: Unit[],
  next: Unit[],
  start: number,
  previousEnd: number,
) {
  let from = timeline.length;
  while (from && timeline[from - 1].end >= start) from--;
  let until = 0;
  while (until < next.length && next[until].start <= previousEnd) until++;
  const left = tokens(timeline.splice(from));
  const right = tokens(next.slice(0, until));
  // A provider segment can span an entire request. Preserve everything
  // outside the shared audio regardless of the reading selected inside it.
  let head = 0;
  while (head < left.length && left[head].end < start) head++;
  let tail = right.length;
  while (tail && right[tail - 1].start > previousEnd) tail--;
  const shared = reconcile(left.slice(head), right.slice(0, tail), start, previousEnd);
  const merged = left.slice(0, head).concat(shared, right.slice(tail));

  // Rebuild contiguous runs from the original segments. Never mutate a
  // provider result, since a later repair needs the complete original section.
  for (let i = 0; i < merged.length; i++) {
    const first = merged[i];
    const unit = first.unit;
    while (merged[i + 1]?.unit === unit && merged[i].limit === merged[i + 1].offset) i++;
    const last = merged[i];
    const text = unit.text.slice(first.offset, last.limit).trim();
    const begin = Math.max(first.start, timeline.at(-1)?.end ?? 0);
    timeline.push({ ...unit, text, start: begin, end: Math.max(begin, last.end) });
  }
  for (let i = until; i < next.length; i++) timeline.push(next[i]);
}
