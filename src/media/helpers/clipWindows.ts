import { segmentText } from "./segmentText.ts";
import type { TimedText } from "./transcribe.ts";

type Timing = { seconds: number; overlap: number; tolerance?: number };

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
  const { seconds, overlap } = timing;
  const step = seconds - overlap;
  // Leave room for the next clip to advance even with a large overlap.
  const tolerance = speech?.length ? Math.min(timing.tolerance ?? 5, step / 2) : 0;
  let index = 0;
  let start = first;
  for (let clip = 0; start < last; clip++) {
    if (speech) {
      while (index < speech.length && speech[index].end < start) index++;
    }
    // Anchor fixed cuts to the recording so fractional steps don't accumulate drift.
    const target = tolerance ? start + seconds : first + seconds + clip * step;
    let end = Math.min(last, target);
    // A sub-nanosecond rounding remainder cannot form a separate media clip.
    if (last - target <= Math.max(padding, tolerance, 1e-9)) end = last;
    else if (speech && tolerance) end = chooseEnd(speech, index, target, tolerance);

    const words: string[] = [];
    if (speech) {
      for (let i = index; i < speech.length && speech[i].start <= end; i++) {
        const unit = speech[i];
        // Point timestamps use [start, end), except the final clip includes its endpoint.
        const included =
          unit.start === unit.end
            ? unit.start >= start && (unit.start < end || end === last)
            : unit.end > start && unit.start < end;
        if (included) {
          const text = unit.segment ? segmentText(unit, start, end) : unit.text.trim();
          if (text) words.push(text);
        }
      }
    }
    yield { start, end, duration: end - start, transcript: words.join(" ").trim() || null };
    if (end >= last) break;
    const next = end - overlap;
    if (next <= start) throw new Error("Clip timing is too small to advance.");
    start = next;
  }
}
