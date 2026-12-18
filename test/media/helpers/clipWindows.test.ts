import { expect, test } from "vite-plus/test";
import clipWindows from "../../../src/media/helpers/clipWindows.ts";

test("clip boundaries prefer sentence endings and keep clips consecutive across silence", () => {
  const clips = [
    ...clipWindows(0, 95, 30, [
      { text: "New", start: 29, end: 30 },
      { text: "York.", start: 30, end: 32 },
      { text: "Next", start: 34, end: 35 },
    ]),
  ];
  expect(clips.map(({ start, end, transcript }) => [start, end, transcript])).toEqual([
    [0, 32, "New York."],
    [32, 62, "Next"],
    [62, 95, null],
  ]);
});

test("prefers a pause to a closer word, and a word to a mid-speech cut", () => {
  const speech = [
    { text: "a", start: 27, end: 28 },
    { text: "b", start: 29, end: 29.9 },
    { text: "c", start: 30, end: 31 },
    { text: "d", start: 31, end: 46 },
  ];
  expect(clipWindows(0, 70, 30, speech).next().value).toMatchObject({ end: 28 });
  expect(clipWindows(0, 70, 30, speech.slice(1)).next().value).toMatchObject({ end: 29.9 });
  expect(clipWindows(0, 70, 30, speech.slice(3)).next().value).toMatchObject({ end: 30 });
});

test("untranscribed clips keep fixed timing, joining a tiny MP3 tail without dropping it", () => {
  const clips = [...clipWindows(0, 90.014, 30, undefined, 0.05)];
  expect(clips.map(({ start, end }) => [start, end])).toEqual([
    [0, 30],
    [30, 60],
    [60, 90.014],
  ]);
  expect([...clipWindows(0, 90.2, 30, undefined, 0.05)]).toHaveLength(4);
});

test("short clip targets limit the search window and keep cuts consecutive", () => {
  const clips = [...clipWindows(1, 10, 3, [{ text: "Earlier.", start: 1.5, end: 3 }])];
  expect(clips[0].start).toBe(1);
  expect(clips.at(-1)?.end).toBe(10);
  for (let i = 1; i < clips.length; i++) {
    expect(clips[i].start).toBeGreaterThan(clips[i - 1].start);
    expect(clips[i].start).toBe(clips[i - 1].end);
  }
});

test("fractional timing reaches the exact end without an empty extra clip", () => {
  const clips = [...clipWindows(0, 123, 12.3)];
  expect(clips).toHaveLength(10);
  expect(clips.at(-1)?.end).toBe(123);
  expect([...clipWindows(0, 123.001, 12.3)]).toHaveLength(11);
});

test("point timestamps belong to the clip starting at a cut, including the final endpoint", () => {
  const clips = [
    ...clipWindows(0, 60, 30, [
      { text: "Opening", start: 0, end: 0 },
      { text: "Before.", start: 29, end: 30 },
      { text: "Cut", start: 30, end: 30 },
      { text: "After", start: 30, end: 31 },
      { text: "Closing", start: 60, end: 60 },
    ]),
  ];
  expect(clips.map(({ transcript }) => transcript)).toEqual([
    "Opening Before.",
    "Cut After Closing",
  ]);
});

test("estimates the words in each partial Ollama segment and preserves punctuation", () => {
  const text = "One two three four five six. Seven eight nine ten eleven twelve!";
  const speech = [{ start: 0, end: 60, text, segment: true }];
  const clips = [...clipWindows(0, 60, 30, speech)];
  expect(clips.map((clip) => clip.transcript)).toEqual([
    "One two three four five six.",
    "Seven eight nine ten eleven twelve!",
  ]);
  expect(clips.map((clip) => clip.transcript).join(" ")).toBe(text);
});

test("each timed word crossing a cut appears only in the clip containing its midpoint", () => {
  const clips = [
    ...clipWindows(0, 90, 30, [
      { text: "Agreed.", start: 28, end: 30 },
      { text: "They", start: 29, end: 30.1 },
      { text: "approved", start: 29.8, end: 30.2 },
      { text: "it.", start: 59, end: 60 },
      { text: "Next.", start: 59.9, end: 61 },
    ]),
  ];
  expect(clips.map((clip) => clip.transcript)).toEqual(["Agreed. They", "approved it.", "Next."]);
});

test("a long segment across several cuts preserves all words once, including punctuation", () => {
  const text = "One two three four five six seven eight nine ten.";
  const clips = [...clipWindows(0, 100, 30, [{ text, start: 0, end: 100, segment: true }])];
  expect(clips.map((clip) => clip.transcript).join(" ")).toBe(text);
  const marks = [...clipWindows(0, 60, 30, [{ text: "…", start: 14, end: 46, segment: true }])];
  expect(marks.map((clip) => clip.transcript)).toEqual([null, "…"]);
});

test.each([false, true])(
  "keeps words whose estimated times extend past the recording edges (segment: %s)",
  (segment) => {
    const clips = [
      ...clipWindows(1, 61, 30, [
        { text: "First", start: 0.8, end: 1.1, segment },
        { text: "last.", start: 60.9, end: 61.2, segment },
      ]),
    ];
    expect(clips.map((clip) => clip.transcript)).toEqual(["First", "last."]);
  },
);

test.each(["Mr. Jones.", "Dr. Smith.", "U.S. bonds."])(
  "keeps %s together at a nearby sentence ending",
  (phrase) => {
    const [first, second] = phrase.split(" ");
    const clips = [
      ...clipWindows(0, 120, 60, [
        { text: first, start: 59.5, end: 60 },
        { text: second, start: 60, end: 60.5 },
      ]),
    ];
    expect(clips[0]).toMatchObject({ end: 60.5, transcript: phrase });
  },
);

test("preserves transcript order when overlapping words have reversed midpoints", () => {
  const clips = [
    ...clipWindows(0, 120, 60, [
      { text: "We", start: 59.6, end: 60.6 },
      { text: "won.", start: 59.8, end: 60 },
      { text: "Today", start: 61, end: 62 },
    ]),
  ];
  expect(clips[0].end).toBe(60);
  expect(clips.map((clip) => clip.transcript)).toEqual(["We won.", "Today"]);
});

test("the last clip includes speech rounded past the recording end", () => {
  const clips = [
    ...clipWindows(0, 60, 30, [
      { text: "We", start: 58, end: 59 },
      { text: "won.", start: 60.001, end: 60.03 },
    ]),
  ];
  expect(clips.map((clip) => clip.transcript)).toEqual([null, "We won."]);
  expect(clips.at(-1)?.end).toBe(60);
});

test("keeps the remainder of an overlapping segment before the next sentence", () => {
  const clips = [
    ...clipWindows(0, 120, 60, [
      { text: "And we", start: 59, end: 61, segment: true },
      { text: "won.", start: 59.8, end: 60, segment: true },
      { text: "Today", start: 61, end: 62, segment: true },
    ]),
  ];
  expect(clips.map((clip) => clip.transcript)).toEqual(["And we won.", "Today"]);
});

test("automatically looks up to 15 seconds either side of a one-minute target", () => {
  const speech = [
    { text: "Earlier.", start: 43, end: 44 },
    { text: "closer", start: 59, end: 60 },
    { text: "Finish.", start: 71, end: 72 },
    { text: "Later.", start: 75, end: 76 },
  ];
  expect([...clipWindows(0, 180, 60, speech)][0].end).toBe(72);
  expect([...clipWindows(0, 180, 60, [speech[0], speech[3]])][0].end).toBe(60);
});
