import { expect, test } from "vite-plus/test";
import clipWindows from "../../../src/media/helpers/clipWindows.ts";
import joinWindow from "../../../src/media/helpers/joinWindow.ts";
import type { Transcript } from "../../../src/media/helpers/transcribe.ts";

function word(section: number, text: string, start: number, end = start + 0.5) {
  return { section, text, start, end, segment: false };
}

function segment(section: number, text: string, start: number, end: number) {
  return { section, text, start, end, segment: true };
}

function merge(left: Transcript["units"], right: Transcript["units"]) {
  joinWindow(left, right, 585, 615);
  return left.map((unit) => unit.text).join(" ");
}

test.each([1, 2])(
  "keeps a negation heard only in section %i on either side of a match",
  (section) => {
    // The word nearest the midpoint is "We" or "approved", never the missing word.
    const time = section === 1 ? 602 : 598;
    const left = [word(1, "We", time - 2), word(1, "approved", time + 2)];
    const right = [word(2, "We", time - 1.9), word(2, "approved", time + 2.1)];
    const negation = word(section, "never", time);
    if (section === 1) left.splice(1, 0, negation);
    else right.splice(1, 0, negation);

    right.push(word(2, "this", time + 3), word(2, "deal.", time + 4));
    expect(merge(left, right)).toBe("We never approved this deal.");
    expect(left[1]).toEqual(word(section, "never", time));
  },
);

test.each([
  [599.6, 599.9],
  [599.9, 599.6],
])(
  "keeps exactly one spelling when conflicting timestamps straddle the midpoint (%s, %s)",
  (a, b) => {
    const left = [word(1, "We", 589), word(1, "authorised", a)];
    const right = [word(2, "authorized", b), word(2, "it.", 611)];
    expect(merge(left, right)).toMatch(/^We authori[sz]ed it\.$/);
  },
);

test("keeps one spelling when two estimates of the same word just touch", () => {
  const left = [word(1, "authorised", 600, 600.4)];
  const right = [word(2, "authorized", 599.6, 600)];
  expect(merge(left, right)).toMatch(/^authori[sz]ed$/);
});

test("keeps distinct words whose timestamps overlap by only ten milliseconds", () => {
  const left = [word(1, "We", 599, 599.25), word(1, "never", 599.4, 599.92)];
  const right = [word(2, "approved", 599.91, 600.5), word(2, "it.", 600.6)];
  expect(merge(left, right)).toBe("We never approved it.");
});

test("uses the reading farther from the request edge for conflicting words", () => {
  const left = [word(1, "three", 590), word(1, "years", 610)];
  const right = [word(2, "four", 590), word(2, "months", 610)];
  expect(merge(left, right)).toBe("three months");
});

test("keeps similar words spoken separately", () => {
  const left = [word(1, "would", 599.6, 599.9)];
  const right = [word(2, "could", 600, 600.3)];
  expect(merge(left, right)).toBe("would could");
});

test("merges duplicate estimates without collapsing a repeated word", () => {
  const left = [word(1, "very", 599.3), word(1, "very", 599.9)];
  const right = [word(2, "very", 599.4), word(2, "very", 600), word(2, "clear.", 601)];
  expect(merge(left, right)).toBe("very very clear.");
});

test("preserves both ends of long Ollama segments with a shared phrase", () => {
  const left = [segment(1, "Our report says we approved this deal", 580, 610)];
  const right = [segment(2, "we approved this deal last week.", 590, 625)];
  expect(merge(left, right)).toBe("Our report says we approved this deal last week.");
});

test.each([1, 2])("keeps a negation heard only in Ollama section %i", (section) => {
  const full = "We never approved this deal.";
  const shorter = "We approved this deal.";
  const left = [segment(1, section === 1 ? full : shorter, 594, 606)];
  const right = [segment(2, section === 2 ? full : shorter, 594, 606)];
  expect(merge(left, right)).toBe(full);
});

test("keeps identical phrases spoken at different times within the shared audio", () => {
  const left = [segment(1, "Read the report.", 592, 595)];
  const right = [segment(2, "Read the report.", 604, 607)];
  expect(merge(left, right)).toBe("Read the report. Read the report.");
});

test("keeps a recovered negation in order when clipping offset Ollama segments", () => {
  const left = [segment(1, "Deal passed.", 594, 596)];
  const right = [segment(2, "Deal never passed.", 595, 597)];
  expect(merge(left, right)).toBe("Deal never passed.");
  const clips = [...clipWindows(0, 1200, 60, left)];
  expect(
    clips
      .map((clip) => clip.transcript)
      .filter(Boolean)
      .join(" "),
  ).toBe("Deal never passed.");
});
