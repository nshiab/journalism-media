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
  // Once section 2 starts, section 1 must never resume.
  const sections = left.map((unit) => unit.section);
  expect(sections).toEqual(sections.toSorted((a, b) => a - b));
  return left.map((unit) => unit.text).join(" ");
}

function timed(section: number, text: string, start: number, seconds = 0.3) {
  return text
    .split(" ")
    .map((value, index) =>
      word(section, value, start + index * seconds, start + (index + 1) * seconds),
    );
}

test.each([
  ["Three hundred dollars.", "Four hundred euros.", 599.55],
  ["They spent three million dollars.", "They spent four million euros.", 599.25],
  ["The bridge cost $1.5 million.", "The bridge cost $15 billion.", 602],
  ["I support the bill.", "I oppose the measure.", 599.4],
  ["We supported Mr. Adams.", "They opposed Mr. Baker.", 599.1],
  ["They bought U.S. dollars.", "We sold U.S. bonds.", 599.1],
  ["We never spoke to Mr. Jones.", "We often spoke to Mr. Smith.", 599],
  ["We never paid Dr. Smith.", "We always paid Dr. Jones.", 599],
  ["They invested in U.S. bonds.", "We traded in U.S. dollars.", 599],
])("takes one complete reading of %s or %s", (a, b, start) => {
  const left = timed(1, a, start);
  expect([a, b]).toContain(merge(left, timed(2, b, start)));
  expect(new Set(left.map((unit) => unit.section)).size).toBe(1);
  expect([a, b]).toContain(
    merge([segment(1, a, start, start + 2)], [segment(2, b, start, start + 2)]),
  );
});

test("a pause after a title cannot attach a disputed surname to a different statement", () => {
  const left = [...timed(1, "We never spoke to Mr.", 598, 0.25), word(1, "Jones.", 600)];
  const right = [...timed(2, "We often spoke to Mr.", 598, 0.25), word(2, "Smith.", 600)];
  expect(["We never spoke to Mr. Jones.", "We often spoke to Mr. Smith."]).toContain(
    merge(left, right),
  );
});

test.each([1, 2])(
  "keeps the complete reading from section %i when the other has a gap",
  (section) => {
    const full = timed(section, "We never approved.", 598);
    const other = 3 - section;
    const short = [word(other, "They", 598, 598.3), word(other, "agreed.", 598.6, 598.9)];
    const left = section === 1 ? full : short;
    expect(merge(left, section === 1 ? short : full)).toBe("We never approved.");
    expect(left.every((unit) => unit.section === section)).toBe(true);
  },
);

test("a shifted sentence appears once even when no individual word times overlap", () => {
  const text = "The vote failed.";
  expect(merge(timed(1, text, 599), timed(2, text, 599.65))).toBe(text);
});

test("keeps a repeated timed word when the two occurrences touch", () => {
  expect(merge(timed(1, "very", 599), timed(2, "very clear.", 599.3))).toBe("very very clear.");
});

test("can switch readings at a sentence boundary", () => {
  const left = [...timed(1, "Three hundred dollars.", 597), ...timed(1, "One year.", 603)];
  const right = [...timed(2, "Four hundred euros.", 597), ...timed(2, "Two weeks.", 603)];
  expect(merge(left, right)).toBe("Three hundred dollars. Two weeks.");
});

test("a shared pause takes precedence over a sentence ending at the midpoint", () => {
  const reading = (section: number) => [
    ...timed(section, "We waited", 596, 0.5),
    ...timed(section, "for the final count. It passed.", 598, 0.5),
  ];
  const left = reading(1);
  expect(merge(left, reading(2))).toBe("We waited for the final count. It passed.");
  expect(left.map((unit) => unit.section)).toEqual([1, 1, 2, 2, 2, 2, 2, 2]);
});

test("a shared pause can follow the first word", () => {
  const reading = (section: number) => [
    word(section, "Well", 598, 598.25),
    ...timed(section, "we won. Next.", 599.5, 0.25),
  ];
  const left = reading(1);
  expect(merge(left, reading(2))).toBe("Well we won. Next.");
  expect(left.map((unit) => unit.section)).toEqual([1, 2, 2, 2]);
});

test("a one-word sentence can end at the transition", () => {
  const text = "Yes. We won today";
  const left = timed(1, text, 598, 0.25);
  expect(merge(left, timed(2, text, 598, 0.25))).toBe(text);
  expect(left.map((unit) => unit.section)).toEqual([1, 2, 2, 2]);
});

test("matching a repeated sentence keeps both occurrences when one request continues", () => {
  const text = "I did. I did. We agreed.";
  const left = timed(1, text, 599.25, 0.25);
  const right = [...timed(2, text, 599.25, 0.25), word(2, "Yesterday.", 610)];
  expect(merge(left, right)).toBe(`${text} Yesterday.`);
});

test("words touching the overlap from outside stay in their original sections", () => {
  const left = [word(1, "Well", 584.75, 585), ...timed(1, "we won.", 598, 0.25)];
  const right = [...timed(2, "we won.", 598.25, 0.25), word(2, "Next.", 615)];
  expect(merge(left, right)).toBe("Well we won. Next.");
  expect(left[0].section).toBe(1);
  expect(left.at(-1)?.section).toBe(2);
});

test("a shared sentence ending takes precedence over matching words at the midpoint", () => {
  const text = "We waited. They counted the votes";
  const left = timed(1, text, 598, 0.5);
  expect(merge(left, timed(2, text, 598, 0.5))).toBe(text);
  expect(left.map((unit) => unit.section)).toEqual([1, 1, 2, 2, 2, 2]);
});

test("uses the matching phrase nearest the midpoint without losing or doubling repeats", () => {
  const text = "read it read it read it read it";
  const left = timed(1, text, 598, 0.5);
  expect(merge(left, timed(2, text, 598, 0.5))).toBe(text);
  expect(left.map((unit) => unit.section)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
});

test.each([598.85, 599.25])(
  "preserves the count of repeated words with a shifted start at %s",
  (start) => {
    const text = "It was very very very close.";
    expect(merge(timed(1, text, 599, 0.25), timed(2, text, start, 0.25))).toBe(text);
  },
);

test("a repeated phrase with shifted timestamps is not a continuation", () => {
  const text = "go now go now go now go now";
  expect(merge(timed(1, text, 599, 0.25), timed(2, text, 599.5, 0.25))).toBe(text);
});

test("a matching phrase cannot connect a disputed negation to a different amount", () => {
  const a = "We never paid the seller five dollars.";
  const b = "We paid the seller nine thousand dollars.";
  expect([a, b]).toContain(merge(timed(1, a, 598, 0.25), timed(2, b, 598.25, 0.25)));
});

test.each([
  ["We never agreed to pay them five dollars.", "Agreed to pay them six dollars.", 0.5],
  [
    "We never said we paid the seller five dollars.",
    "We paid the seller nine thousand dollars.",
    0.75,
  ],
])("flags the disagreement instead of joining an interior phrase in %s", (a, b, shift) => {
  for (const start of [585, 585.25, 598, 612]) {
    const left = timed(1, a, start, 0.25);
    expect(joinWindow(left, timed(2, b, start + shift, 0.25), 585, 615)).toEqual({
      start: 585,
      end: 615,
    });
    expect([a, b]).toContain(left.map((unit) => unit.text).join(" "));
  }
});

test("preserves speech outside the window when the same word occurs later", () => {
  const left = [word(1, "Yes.", 584.5), word(1, "No.", 610)];
  const right = [word(2, "Yes.", 600), word(2, "No.", 610)];
  expect(joinWindow(left, right, 585, 615)).toEqual({ start: 585, end: 615 });
  expect(left.map((unit) => unit.text)).toEqual(["Yes.", "Yes.", "No."]);
});

test.each([584.75, 614.25])("keeps a sentence once across the shared edge near %s", (start) => {
  const text = "They said no.";
  const left = timed(1, text, start, 0.25);
  expect(joinWindow(left, timed(2, text, start + 0.25, 0.25), 585, 615)).toBeUndefined();
  expect(left.map((unit) => unit.text).join(" ")).toBe(text);
});

test("uses the middle of an unpunctuated phrase when a word drifts past the overlap", () => {
  const text = "one two three four five six seven eight";
  const left = timed(1, text, 10, 0.25);
  const right = timed(2, text, 10.3, 0.25);
  // Only the second request places "eight" after 12 seconds.
  joinWindow(left, right, 10, 12);
  expect(left.map((unit) => unit.text).join(" ")).toBe(text);
  // The mean end time of "three" is 10.90, closer to 11 than "four" at 11.15.
  expect(left.map((unit) => unit.section)).toEqual([1, 1, 1, 2, 2, 2, 2, 2]);
});

test("a shared phrase alone cannot justify dropping the beginning or end of speech", () => {
  const full = "never told me to leave at five";
  expect(merge(timed(1, "told me to leave at five", 598.25), timed(2, full, 598))).toBe(full);
  expect(merge(timed(1, full, 598), timed(2, "never told me to leave", 598))).toBe(full);
});

test("a disagreement at the start does not duplicate the last word across a shifted cut", () => {
  const left = timed(1, "They said we could leave at noon today", 10, 0.25);
  const right = timed(2, "They thought we could leave at noon today", 10.3, 0.25);
  joinWindow(left, right, 10, 12);
  expect(left.map((unit) => unit.text).join(" ")).toBe("They said we could leave at noon today");
});

test("keeps the sentences around a shared final sentence", () => {
  const left = [...timed(1, "I told the committee.", 587), ...timed(1, "Nobody voted.", 593)];
  const right = [...timed(2, "Nobody voted.", 593), ...timed(2, "The motion failed.", 607)];
  expect(merge(left, right)).toBe("I told the committee. Nobody voted. The motion failed.");
});

test("keeps the request with context outside each edge of the shared audio", () => {
  const opening = "They spent three million dollars.";
  const closing = "We spent four million euros.";
  const left = [...timed(1, opening, 584), ...timed(1, "We spent three million.", 613.8)];
  const right = [...timed(2, "four million euros.", 585), ...timed(2, closing, 614.05)];
  expect(merge(left, right)).toBe(`${opening} ${closing}`);
});

test("words exactly at an overlap boundary do not imply extra context", () => {
  const full = "He never told me.";
  const short = "He told me.";
  expect(merge(timed(1, short, 585, 0.25), timed(2, full, 585, 0.25))).toBe(full);
  expect(merge(timed(1, full, 614, 0.25), timed(2, short, 614, 0.25))).toBe(full);
});

test("keeps a longer reading when only the repeated ending has punctuation", () => {
  const left = timed(1, "The house voted against the bill", 599);
  expect(merge(left, timed(2, "the bill.", 600.2))).toBe("The house voted against the bill");
});

test("keeps the same sentence once when both responses give point timestamps", () => {
  const text = "They voted.";
  expect(merge(timed(1, text, 600, 0), timed(2, text, 600, 0))).toBe(text);
});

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

test.each([595, 603])("prefers a finished sentence to a conflicting fragment at %ss", (time) => {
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
  // Neither request said "For three years only." or "For four full months only."
  expect(merge(left, right)).toBe("four full months only.");
  expect(left.every((unit) => unit.section === 2)).toBe(true);
});

test("does not switch readings at a shared conjunction within one sentence", () => {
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
  expect(merge(left, right)).toMatch(/^(three years and six days|four months and five weeks)$/);
});

test.each([1, 2])("keeps a word from section %i between separate disagreements", (section) => {
  const left = [word(1, "Now", 590), word(1, "lose.", 610)];
  const right = [word(2, "Then", 590), word(2, "again.", 610)];
  const source = section === 1 ? left : right;
  source.splice(1, 0, word(section, "never", 600));
  expect(merge(left, right)).toBe(section === 1 ? "Now never lose." : "Then never again.");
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

test.each([-1.1, -1, 1, 1.1])(
  "merges the same Ollama phrase with a %ss timestamp shift",
  (shift) => {
    const text = "The proposal was rejected by a vote of ten to one.";
    const left = [segment(1, text, 594, 598)];
    const right = [segment(2, text, 594 + shift, 598 + shift)];
    expect(merge(left, right)).toBe(text);
  },
);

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
