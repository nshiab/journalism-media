import { words } from "./segmentText.ts";
import type { Transcript } from "./transcribe.ts";

type Unit = Transcript["units"][number];
type Token = { unit: Unit; key: string; offset: number; limit: number; start: number; end: number };

// Gemini provides word times. Estimate positions inside Ollama segments only
// for alignment, keeping source offsets so punctuation and spacing survive.
function tokens(units: Unit[]) {
  const result: Token[] = [];
  for (const unit of units) {
    const parts = unit.segment ? words(unit.text) : [];
    const count = Math.max(1, parts.length);
    const length = (unit.end - unit.start) / count;
    for (let i = 0; i < count; i++) {
      const text = parts[i]?.segment ?? unit.text;
      result.push({
        unit,
        key:
          text
            .trim()
            .toLowerCase()
            .replace(/\p{P}+/gu, "") || text,
        offset: i ? parts[i].index : 0,
        limit: parts[i + 1]?.index ?? unit.text.length,
        start: unit.start + i * length,
        end: i + 1 === count ? unit.end : unit.start + (i + 1) * length,
      });
    }
  }
  return result;
}

function center(token: Token) {
  return (token.start + token.end) / 2;
}

// Match the words both sections agree on before resolving disagreements.
// Allow more timing drift for estimated positions than for timed words.
function score(a: Token, b: Token) {
  const delta = Math.abs(center(a) - center(b));
  const estimated = a.unit.segment && b.unit.segment;
  if (estimated && delta !== 0 && (a.unit.end <= b.unit.start || b.unit.end <= a.unit.start))
    return 0;
  const drift = estimated ? Math.max(1, 2 * (a.end - a.start), 2 * (b.end - b.start)) : 0.5;
  if (a.key === b.key && delta <= drift) return 3 - delta / drift;
  // Allow -ise/-ize spelling variants even when the estimates just touch.
  // A single letter difference alone could also be distinct words like would/could.
  const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  if (
    overlap >= 0 &&
    delta <= 0.5 &&
    a.key.replace(/ise(d|s)?$/, "ize$1") === b.key.replace(/ise(d|s)?$/, "ize$1")
  )
    return 1;
  return 0;
}

// Between matches, keep unmatched words from both requests. When two
// readings cover the same audio, take the entire disputed phrase from one
// request, even if they disagree about the number of words.
function mergeGap(left: Token[], right: Token[], middle: number) {
  if (!left.length || !right.length) return left.concat(right);
  const conflicts: { start: number; end: number }[] = [];
  for (const a of left) {
    for (const b of right) {
      const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
      if (
        center(a) === center(b) ||
        (overlap > 0 && overlap >= Math.min(a.end - a.start, b.end - b.start) / 2)
      ) {
        const start = Math.min(a.start, b.start);
        const end = Math.max(a.end, b.end);
        const previous = conflicts.at(-1);
        // Leave room for words heard by only one request during a pause.
        if (previous && start - previous.end < 0.4) {
          previous.start = Math.min(previous.start, start);
          previous.end = Math.max(previous.end, end);
        } else conflicts.push({ start, end });
      }
    }
  }
  // Only switch readings at a shared word. A pause alone can separate
  // a number from its unit, so it is unsafe to switch sources there.
  const preferLeft =
    !conflicts.length || (conflicts[0].start + conflicts[conflicts.length - 1].end) / 2 <= middle;
  function unmatched(word: Token) {
    const time = center(word);
    return !conflicts.some(({ start, end }) => start <= time && time <= end);
  }
  const merged = preferLeft
    ? left.concat(right.filter(unmatched))
    : left.filter(unmatched).concat(right);
  return merged.sort((a, b) => a.start - b.start);
}

// Align just the shared audio, in order. Each token can match at most once,
// so genuine repetitions survive and a word heard on only one side is kept.
function align(left: Token[], right: Token[], middle: number) {
  const scores = Array.from({ length: left.length + 1 }, () => new Float64Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      scores[i][j] = Math.max(
        scores[i + 1][j],
        scores[i][j + 1],
        score(left[i], right[j]) + scores[i + 1][j + 1],
      );
    }
  }

  const result: Token[] = [];
  let leftStart = 0;
  let rightStart = 0;
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const match = score(left[i], right[j]);
    if (match && match + scores[i + 1][j + 1] === scores[i][j]) {
      result.push(...mergeGap(left.slice(leftStart, i), right.slice(rightStart, j), middle));
      result.push(left[i]);
      leftStart = ++i;
      rightStart = ++j;
    } else if (scores[i + 1][j] > scores[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return result.concat(mergeGap(left.slice(leftStart), right.slice(rightStart), middle));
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
  // A single provider segment can span the entire request. Only compare
  // words inside the shared interval, keeping the rest in their original order.
  let head = 0;
  while (head < left.length && left[head].end < start) head++;
  let tail = right.length;
  while (tail && right[tail - 1].start > previousEnd) tail--;
  const shared = align(left.slice(head), right.slice(0, tail), (start + previousEnd) / 2);
  const merged = left.slice(0, head).concat(shared, right.slice(tail));

  // Rebuild contiguous runs from the original segments. Never mutate a
  // provider result, since a later repair needs the complete original section.
  for (let i = 0; i < merged.length; i++) {
    const first = merged[i];
    const unit = first.unit;
    while (merged[i + 1]?.unit === unit && merged[i].limit === merged[i + 1].offset) i++;
    const last = merged[i];
    const text = unit.text.slice(first.offset, last.limit).trim();
    // Switching sources can put estimated word times out of order. Keep
    // the aligned reading order when clips are assigned by timestamp.
    const previous = timeline.at(-1);
    const begin = Math.max(first.start, previous?.end ?? 0);
    timeline.push({ ...unit, text, start: begin, end: Math.max(begin, last.end) });
  }
  for (let i = until; i < next.length; i++) timeline.push(next[i]);
}
