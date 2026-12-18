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
}

const maxDrift = 0.75;
const roundingSeconds = 0.02;
const pauseSeconds = 0.4;

type Match = { leftStart: number; rightStart: number; length: number };

// Match the longest common prefix or suffix after allowing for clipped
// words at the edges. An isolated match between two disagreements can
// combine statements that neither request made.
function alignment(left: Token[], right: Token[], start: number, end: number) {
  let best: Match | undefined;
  let longest = 1;
  for (let offset = 2 - right.length; offset <= left.length - 2; offset++) {
    const first = Math.max(0, offset);
    const last = Math.min(left.length, right.length + offset);
    if (last - first <= longest) continue;
    // Unmatched words can fall just beyond the other request's timestamps.
    if (offset < 0 && right[-offset - 1].start > start + maxDrift) continue;
    if (left[last] && left[last].end < end - maxDrift) continue;
    let from = first;
    for (let until = first; until <= last; until++) {
      if (until < last && sameWord(left[until], right[until - offset])) continue;
      // A cut takes the prefix from the left and the suffix from the right.
      // Never keep unmatched speech on both sides of a disputed match.
      const complete = from === first && until === last;
      if (
        (from === 0 || until - offset === right.length || complete) &&
        until - from > longest &&
        left[from].start <= right[until - offset - 1].end &&
        right[from - offset].start <= left[until - 1].end
      ) {
        best = { leftStart: from, rightStart: from - offset, length: until - from };
        longest = until - from;
      }
      from = until + 1;
    }
  }
  return best;
}

function transition(left: Token[], right: Token[], midpoint: number, match?: Match) {
  let best: { leftEnd: number; rightEnd: number; rank: number; distance: number } | undefined;
  for (let i = 1; i < left.length; i++) {
    const a = left[i - 1];
    for (let j = 1; j < right.length; j++) {
      const b = right[j - 1];
      if (Math.abs(left[i].start - right[j].start) > maxDrift) continue;
      const before = Math.max(a.end, b.end);
      const after = Math.min(left[i].start, right[j].start);
      const pause = after - before >= pauseSeconds;
      const sentence = terminal(a) && terminal(b);
      // A pause or sentence ending needs one matching word on each side.
      // In continuous speech require two on each side.
      const margin = pause || sentence ? 1 : 2;
      const agreed =
        match &&
        i - match.leftStart === j - match.rightStart &&
        i >= match.leftStart + margin &&
        i <= match.leftStart + match.length - margin;
      if (!agreed) {
        // Outside the match only trust a shared silence between sentences.
        if (!pause || !sentence || Math.abs(a.end - b.end) > maxDrift) continue;
      }
      const rank = pause ? 0 : sentence ? 1 : 2;
      const time = pause ? (before + after) / 2 : (a.end + b.end) / 2;
      const distance = Math.abs(time - midpoint);
      if (!best || rank < best.rank || (rank === best.rank && distance < best.distance))
        best = { leftEnd: i, rightEnd: j, rank, distance };
    }
  }
  return best;
}

function tryJoin(left: Token[], right: Token[], start: number, end: number) {
  if (!left.length || !right.length) return left.concat(right);
  const final = lastToken(left);
  // Adjacent speech, including repeats, can overlap by a few milliseconds.
  if (
    final.start < right[0].start &&
    final.end - right[0].start <= roundingSeconds &&
    !spellingVariant(final, right[0])
  )
    return left.concat(right);

  const match = alignment(left, right, start, end);
  const cut = transition(left, right, (start + end) / 2, match);
  if (cut) return left.slice(0, cut.leftEnd).concat(right.slice(cut.rightEnd));
  if (match) {
    // A request can end mid-phrase. For imprecise segment times, keep
    // the overlap intact and append only the continuation.
    const { leftStart, rightStart, length } = match;
    if (rightStart === 0 && leftStart + length === left.length && length < right.length) {
      if (
        leftStart === 0 ||
        (terminal(left[leftStart - 1]) && left[leftStart - 1].end <= right[0].start)
      )
        return left.slice(0, leftStart).concat(right);
      if (right[length].start >= final.end) return left.concat(right.slice(length));
    }
  } else return continuation(left, right);
}

function chooseReading(left: Token[], right: Token[], start: number, end: number) {
  // With no safe transition, keep one reading of the entire shared span.
  // Prefer the side with context at a clipped edge, then the fuller reading.
  const final = lastToken(left);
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
  while (from && timeline[from - 1].end >= start - maxDrift) from--;
  let until = 0;
  while (until < next.length && next[until].start <= previousEnd + maxDrift) until++;
  const left = tokens(timeline.splice(from));
  const right = tokens(next.slice(0, until));
  // A provider segment can span an entire request. Preserve everything
  // outside the shared audio, including words that only touch either edge.
  // A point timestamp at the edge can appear in both requests.
  let head = 0;
  while (head < left.length && left[head].start < start && left[head].end <= start) head++;
  let tail = right.length;
  while (tail && right[tail - 1].end > previousEnd && right[tail - 1].start >= previousEnd) tail--;
  const earlier = left.slice(head);
  const later = right.slice(0, tail);
  let joined = tryJoin(earlier, later, start, previousEnd);
  // A short phrase can straddle the edge in just one response. If the
  // surrounding words confirm the entire phrase, the outside words are
  // already preserved below. Keep only the shorter portion inside.
  if (!joined && earlier.length !== later.length) {
    const size = Math.max(earlier.length, later.length);
    if (
      size <= left.length &&
      size <= right.length &&
      left
        .slice(-size)
        .every(
          (word, i) =>
            sameWord(word, right[i]) &&
            Math.abs(word.start - right[i].start) <= maxDrift &&
            Math.abs(word.end - right[i].end) <= maxDrift,
        )
    ) {
      joined = earlier.length < later.length ? earlier : later;
    }
  }
  const shared = joined ?? chooseReading(earlier, later, start, previousEnd);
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

  // No cut is needed when both requests returned the same words.
  if (
    !joined &&
    (earlier.length !== later.length || earlier.some((word, i) => !sameWord(word, later[i])))
  )
    return { start, end: previousEnd };
}
