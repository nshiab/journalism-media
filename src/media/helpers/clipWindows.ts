import { endsSentence, segmentOffset } from "./segmentText.ts";
import type { TimedText } from "./transcribe.ts";

// Prefer a sentence end, then a pause, then a timed word or segment end.
function chooseEnd(units: TimedText[], index: number, target: number, tolerance: number) {
  let best = target;
  let rank = Infinity;
  for (let i = index; i < units.length && units[i].start <= target + tolerance; i++) {
    const { text, end } = units[i];
    if (Math.abs(end - target) > tolerance) continue;
    const pause = !units[i + 1] || units[i + 1].start - end >= 0.4;
    const score = endsSentence(text) ? 0 : pause ? 1 : 2;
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
  seconds: number,
  speech?: TimedText[],
  padding = 0,
) {
  // Keep cuts moving forward even for very short target durations.
  const tolerance = speech?.length ? Math.min(15, seconds / 2) : 0;
  // A word can already belong to a clip while its end time is still a
  // candidate for a later cut. Track those positions independently.
  let timingIndex = 0;
  let textIndex = 0;
  let offset = 0;
  let start = first;
  for (let clip = 0; start < last; clip++) {
    if (speech) {
      while (timingIndex < speech.length && speech[timingIndex].end < start) timingIndex++;
    }
    // Anchor fixed cuts to the recording so fractional steps don't accumulate drift.
    const target = tolerance ? start + seconds : first + (clip + 1) * seconds;
    let end = Math.min(last, target);
    // A sub-nanosecond rounding remainder cannot form a separate media clip.
    if (last - target <= Math.max(padding, tolerance, 1e-9)) end = last;
    else if (speech && tolerance) end = chooseEnd(speech, timingIndex, target, tolerance);

    const words: string[] = [];
    if (speech) {
      // Midpoints can run backwards when timestamps overlap. Consume a
      // continuous prefix through the last word assigned to this clip.
      textIndex = Math.max(textIndex, timingIndex);
      let through = textIndex - 1;
      let limit = 0;
      // The final clip owns all remaining text, including rounded timestamps.
      for (let i = textIndex; i < speech.length && (end === last || speech[i].start <= end); i++) {
        const size = segmentOffset(speech[i], end, first, last);
        if (size > 0) {
          through = i;
          limit = size;
        }
      }
      while (textIndex <= through) {
        const text = speech[textIndex].text;
        const until = textIndex === through ? limit : text.length;
        const part = text.slice(offset, until).trim();
        if (part) words.push(part);
        if (until < text.length) {
          offset = until;
          break;
        }
        textIndex++;
        offset = 0;
      }
    }
    yield { start, end, duration: end - start, transcript: words.join(" ").trim() || null };
    if (end >= last) break;
    if (end <= start) throw new Error("Clip timing is too small to advance.");
    start = end;
  }
}
