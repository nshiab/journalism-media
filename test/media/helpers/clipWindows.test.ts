import { expect, test } from "vite-plus/test";
import clipWindows from "../../../src/media/helpers/clipWindows.ts";

const timing = { seconds: 30, tolerance: 5 };

test("clip boundaries prefer sentence endings and keep clips consecutive across silence", () => {
  const clips = [
    ...clipWindows(0, 95, timing, [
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
    { text: "d", start: 31, end: 36 },
  ];
  expect(clipWindows(0, 70, timing, speech).next().value).toMatchObject({ end: 28 });
  expect(clipWindows(0, 70, timing, speech.slice(1)).next().value).toMatchObject({ end: 29.9 });
  expect(clipWindows(0, 70, { ...timing, tolerance: 0 }, speech).next().value).toMatchObject({
    end: 30,
  });
});

test("untranscribed clips keep fixed timing, joining a tiny MP3 tail without dropping it", () => {
  const clips = [...clipWindows(0, 90.014, timing, undefined, 0.05)];
  expect(clips.map(({ start, end }) => [start, end])).toEqual([
    [0, 30],
    [30, 60],
    [60, 90.014],
  ]);
  expect([...clipWindows(0, 90.2, timing, undefined, 0.05)]).toHaveLength(4);
});

test("large tolerances still produce consecutive clips through the end", () => {
  const clips = [
    ...clipWindows(1, 10, { seconds: 3, tolerance: 20 }, [
      { text: "Earlier.", start: 1.5, end: 3 },
    ]),
  ];
  expect(clips[0].start).toBe(1);
  expect(clips.at(-1)?.end).toBe(10);
  for (let i = 1; i < clips.length; i++) {
    expect(clips[i].start).toBeGreaterThan(clips[i - 1].start);
    expect(clips[i].start).toBe(clips[i - 1].end);
  }
});

test("fractional timing reaches the exact end without an empty extra clip", () => {
  const clips = [...clipWindows(0, 123, { seconds: 12.3 })];
  expect(clips).toHaveLength(10);
  expect(clips.at(-1)?.end).toBe(123);
  expect([...clipWindows(0, 123.001, { seconds: 12.3 })]).toHaveLength(11);
});

test("point timestamps belong to the clip starting at a cut, including the final endpoint", () => {
  const clips = [
    ...clipWindows(0, 60, { seconds: 30, tolerance: 0 }, [
      { text: "Opening", start: 0, end: 0 },
      { text: "Before", start: 29, end: 30 },
      { text: "Cut", start: 30, end: 30 },
      { text: "After", start: 30, end: 31 },
      { text: "Closing", start: 60, end: 60 },
    ]),
  ];
  expect(clips.map(({ transcript }) => transcript)).toEqual([
    "Opening Before",
    "Cut After Closing",
  ]);
});

test("estimates the words in each partial Ollama segment and preserves punctuation", () => {
  const text = "One two three four five six. Seven eight nine ten eleven twelve!";
  const speech = [{ start: 0, end: 60, text, segment: true }];
  const clips = [...clipWindows(0, 60, { ...timing, tolerance: 0 }, speech)];
  expect(clips.map((clip) => clip.transcript)).toEqual([
    "One two three four five six.",
    "Seven eight nine ten eleven twelve!",
  ]);
  const separate = [...clipWindows(0, 60, { seconds: 30 }, speech)];
  expect(separate.map((clip) => clip.transcript).join(" ")).toBe(text);
});

test("each timed word crossing a fixed cut appears only in the clip containing its midpoint", () => {
  const clips = [
    ...clipWindows(0, 90, { ...timing, tolerance: 0 }, [
      { text: "They", start: 29, end: 30.1 },
      { text: "approved", start: 29.8, end: 30.2 },
      { text: "it.", start: 59.9, end: 61 },
    ]),
  ];
  expect(clips.map((clip) => clip.transcript)).toEqual(["They", "approved", "it."]);
});

test("a long segment across several cuts preserves all words once, including punctuation", () => {
  const text = "One two three four five six seven eight nine ten.";
  const clips = [...clipWindows(0, 100, timing, [{ text, start: 0, end: 100, segment: true }])];
  expect(clips.map((clip) => clip.transcript).join(" ")).toBe(text);
  const marks = [
    ...clipWindows(0, 60, { ...timing, tolerance: 0 }, [
      { text: "…", start: 29, end: 31, segment: true },
    ]),
  ];
  expect(marks.map((clip) => clip.transcript)).toEqual([null, "…"]);
});

test("keeps words whose estimated times extend past the recording edges", () => {
  const clips = [
    ...clipWindows(1, 61, { ...timing, tolerance: 0 }, [
      { text: "First", start: 0.8, end: 1.1 },
      { text: "last.", start: 60.9, end: 61.2 },
    ]),
  ];
  expect(clips.map((clip) => clip.transcript)).toEqual(["First", "last."]);
});

test("uses sentence endings within 15 seconds of the minute target unless overridden", () => {
  const speech = [
    { text: "Earlier.", start: 43, end: 44 },
    { text: "closer", start: 59, end: 60 },
    { text: "Finish.", start: 71, end: 72 },
    { text: "Later.", start: 75, end: 76 },
  ];
  const firstEnd = (tolerance?: number) =>
    [...clipWindows(0, 180, { seconds: 60, tolerance }, speech)][0].end;
  expect(firstEnd()).toBe(72);
  expect(firstEnd(5)).toBe(60);
  expect(firstEnd(0)).toBe(60);
  expect([...clipWindows(0, 180, { seconds: 60 }, [speech[0], speech[3]])][0].end).toBe(60);
});
