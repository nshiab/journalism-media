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

test.each([600, 600.6, 610])(
  "keeps a disputed duration together when its unit starts at %ss",
  (time) => {
    const left = [word(1, "three", 599.6, 599.95), word(1, "years", time, time + 0.4)];
    const right = [word(2, "four", 599.6, 599.95), word(2, "months", time, time + 0.4)];
    expect(merge(left, right)).toMatch(/^(three years|four months)$/);
  },
);

test.each([
  { time: 595, expected: "three years" },
  { time: 603, expected: "four full months" },
])("keeps unmatched words around unequal readings at $time", ({ time, expected }) => {
  const left = [
    word(1, "For", time - 1),
    word(1, "three", time, time + 0.6),
    word(1, "years", time + 0.6, time + 1.2),
  ];
  const right = [
    word(2, "four", time, time + 0.4),
    word(2, "full", time + 0.4, time + 0.8),
    word(2, "months", time + 0.8, time + 1.2),
    word(2, "only.", time + 1.5),
  ];
  expect(merge(left, right)).toBe(`For ${expected} only.`);
});

test("chooses independently between conflicting phrases separated by a match", () => {
  const left = [
    word(1, "three", 590),
    word(1, "years", 590.5),
    word(1, "and", 600),
    word(1, "six", 610),
    word(1, "days", 610.5),
  ];
  const right = [
    word(2, "four", 590),
    word(2, "months", 590.5),
    word(2, "and", 600),
    word(2, "five", 610),
    word(2, "weeks", 610.5),
  ];
  expect(merge(left, right)).toBe("three years and five weeks");
});

test.each([1, 2])("keeps a word from section %i between separate disagreements", (section) => {
  const left = [word(1, "Now", 590), word(1, "lose.", 610)];
  const right = [word(2, "Then", 590), word(2, "again.", 610)];
  const source = section === 1 ? left : right;
  source.splice(1, 0, word(section, "never", 600));
  expect(merge(left, right)).toMatch(/^(Now never lose|Then never again)\.$/);
});

test.each([599.9, 600])("keeps similar words spoken separately (first ends at %s)", (end) => {
  const left = [word(1, "would", 599.6, end)];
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

test.each([-1, 1])("merges the same Ollama phrase with a %is timestamp shift", (shift) => {
  const text = "The proposal was rejected by a vote of ten to one.";
  const left = [segment(1, text, 594, 598)];
  const right = [segment(2, text, 594 + shift, 598 + shift)];
  expect(merge(left, right)).toBe(text);
});

test.each([593, 604])("keeps a repeated Ollama phrase starting at %is", (start) => {
  const left = [segment(1, "Read the report.", 592, 593)];
  const right = [segment(2, "Read the report.", start, start + 1)];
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
