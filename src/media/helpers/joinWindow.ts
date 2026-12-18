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

// At a clipped edge one request may end with the same words that start
// the next. Keep the surrounding speech even if the match ends in a period.
function continuation(first: Token[], second: Token[]) {
  const final = lastToken(first);
  if (final.end >= lastToken(second).end || first[0].start > second[0].start) return;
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
      if (start === 0 || (terminal(first[start - 1]) && first[start - 1].end <= second[0].start))
        return first.slice(0, start).concat(second);
      return first.concat(second.slice(size));
    }
  }
}

const maxDrift = 0.75;

// A timestamp shift can put an extra word at either edge. In continuous
// speech, require the entire shared phrase to agree at the proposed offset.
// Two matching words inside conflicting statements are not enough.
function aligned(left: Token[], right: Token[], offset: number, from: number, until: number) {
  // An unmatched prefix of the second request or suffix of the first
  // should only be discarded near the corresponding edge of the overlap.
  if (offset < 0 && right[-offset - 1].start > from + maxDrift) return false;
  const extra = left[right.length + offset];
  if (extra && extra.end < until - maxDrift) return false;
  for (let i = Math.max(0, offset); i < left.length && i - offset < right.length; i++) {
    if (!sameWord(left[i], right[i - offset])) return false;
  }
  return true;
}

// Each candidate keeps a prefix of the first request and a suffix of the
// second. Never go back to the first request once the speaker labels change.
function transition(
  left: Token[],
  right: Token[],
  from: number,
  until: number,
  identical: boolean,
) {
  const midpoint = (from + until) / 2;
  let best: { i: number; j: number; rank: number; distance: number } | undefined;
  const offsets = new Map<number, boolean>();
  for (let i = 0; i + 1 < left.length; i++) {
    const a = left[i];
    const nextLeft = left[i + 1];
    for (let j = 0; j + 1 < right.length; j++) {
      const b = right[j];
      const nextRight = right[j + 1];
      if (identical && i !== j) continue;
      const onsetDifference = Math.abs(nextLeft.start - nextRight.start);
      if (onsetDifference > maxDrift) continue;
      const phrase = i > 0 && j > 0 && sameWord(a, b) && sameWord(left[i - 1], right[j - 1]);
      const sentence = terminal(a) && terminal(b);
      if (!phrase && !sentence) continue;
      // Some responses include trailing silence in the word's duration.
      // A matching next word at the same time can confirm the boundary.
      if (
        Math.abs(a.end - b.end) > maxDrift &&
        !(onsetDifference <= 0.2 && sameWord(nextLeft, nextRight))
      )
        continue;
      const start = Math.max(a.end, b.end);
      const end = Math.min(nextLeft.start, nextRight.start);
      const pause = end - start >= 0.4;
      // When the readings disagree, only trust a gap between two sentences
      // with the next speech starting at the same time in both requests.
      if (!phrase && !(pause && onsetDifference <= 0.4)) continue;
      if (!sentence || a.end > nextRight.start) {
        const offset = i - j;
        if (!offsets.has(offset)) offsets.set(offset, aligned(left, right, offset, from, until));
        if (!phrase || !offsets.get(offset)) continue;
      }
      const rank = pause ? 0 : sentence ? 1 : 2;
      const time = pause ? (start + end) / 2 : (a.end + b.end) / 2;
      const distance = Math.abs(time - midpoint);
      if (!best || rank < best.rank || (rank === best.rank && distance < best.distance))
        best = { i, j, rank, distance };
    }
  }
  return best;
}

function reconcile(left: Token[], right: Token[], start: number, end: number) {
  if (!left.length || !right.length) return left.concat(right);
  const final = lastToken(left);
  // Adjacent speech, including repeats, can overlap by a few milliseconds.
  if (
    final.start < right[0].start &&
    final.end - right[0].start <= 0.02 &&
    !spellingVariant(final, right[0])
  )
    return left.concat(right);

  const identical = left.length === right.length && left.every((a, i) => sameWord(a, right[i]));
  const cut = transition(left, right, start, end, identical);
  if (cut) return left.slice(0, cut.i + 1).concat(right.slice(cut.j + 1));
  if (!identical) {
    const joined = continuation(left, right);
    if (joined) return joined;
  }

  // With no safe transition, keep one reading of the entire shared span.
  // Prefer the side with context at a clipped edge, then the fuller reading.
  const first = Math.min(left[0].start, right[0].start);
  const last = Math.max(final.end, lastToken(right).end);
  if (first < start && last <= end) return left;
  if (last > end && first >= start) return right;
  if (left.length !== right.length) return left.length > right.length ? left : right;
  if (terminal(final) !== terminal(lastToken(right))) return terminal(final) ? left : right;
  return left[0].start <= right[0].start ? left : right;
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
