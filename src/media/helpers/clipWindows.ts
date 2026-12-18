import { segmentText } from "./segmentText.ts";
import type { TimedText } from "./transcribe.ts";

type Timing = { seconds: number; tolerance?: number };

// Prefer a sentence end, then a pause, then a timed word or segment end.
function chooseEnd(units: TimedText[], index: number, target: number, tolerance: number) {
  let best = target;
  let rank = Infinity;
  for (let i = index; i < units.length && units[i].start <= target + tolerance; i++) {
    const { text, end } = units[i];
    if (Math.abs(end - target) > tolerance) continue;
    const pause = !units[i + 1] || units[i + 1].start - end >= 0.4;
    const score = /[\p{Sentence_Terminal}…][\p{Pe}\p{Pf}"']*$/u.test(text.trimEnd())
      ? 0
      : pause
        ? 1
        : 2;
    if (score < rank || (score === rank && Math.abs(end - target) < Math.abs(best - target))) {
      rank = score;
      best = end;
    }
  }
  return best;
}

export default function* clipWindows(
  first: number,
  last: number,
  timing: Timing,
  speech?: TimedText[],
  padding = 0,
) {
  const { seconds } = timing;
  const tolerance = speech?.length ? Math.min(timing.tolerance ?? 15, seconds / 2) : 0;
  let index = 0;
  let start = first;
  for (let clip = 0; start < last; clip++) {
    if (speech) {
      while (index < speech.length && speech[index].end < start) index++;
    }
    // Anchor fixed cuts to the recording so fractional steps don't accumulate drift.
    const target = tolerance ? start + seconds : first + (clip + 1) * seconds;
    let end = Math.min(last, target);
    // A sub-nanosecond rounding remainder cannot form a separate media clip.
    if (last - target <= Math.max(padding, tolerance, 1e-9)) end = last;
    else if (speech && tolerance) end = chooseEnd(speech, index, target, tolerance);

    const words: string[] = [];
    if (speech) {
      for (let i = index; i < speech.length && speech[i].start <= end; i++) {
        const unit = speech[i];
        if (unit.segment && unit.start < unit.end) {
          if (unit.end <= start || unit.start >= end) continue;
          const text = segmentText(unit, start, end);
          if (text) words.push(text);
        } else {
          // Restrict rounded timestamps to the recording before assigning the midpoint.
          const midpoint = (Math.max(first, unit.start) + Math.min(last, unit.end)) / 2;
          if (midpoint >= start && (midpoint < end || end === last)) {
            const text = unit.text.trim();
            if (text) words.push(text);
          }
        }
      }
    }
    yield { start, end, duration: end - start, transcript: words.join(" ").trim() || null };
    if (end >= last) break;
    if (end <= start) throw new Error("Clip timing is too small to advance.");
    start = end;
  }
}
