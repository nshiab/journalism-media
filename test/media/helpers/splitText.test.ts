import { expect, test } from "vite-plus/test";
import splitText from "../../../src/media/helpers/splitText.ts";

test("uses a 500-word target and keeps the final 600 words together", () => {
  const text = "word ".repeat(1100);
  const segments = splitText(text);
  expect(segments.map((segment) => segment.words)).toEqual([500, 600]);
  expect(segments.map((segment) => segment.text).join("")).toBe(text);
});

test("prefers the nearest paragraph over an exact sentence ending", () => {
  const text = "one two three\n\nfour five. six\r\n \t\r\nseven eight nine ten";
  expect(splitText(text, { words: 5, tolerance: 2 })).toEqual([
    { text: "one two three\n\nfour five. six\r\n \t\r\n", words: 6 },
    { text: "seven eight nine ten", words: 4 },
  ]);
});

test("uses the nearest sentence, preferring the earlier one on a tie", () => {
  const text = "One two three “four!” five six? seven eight nine ten.";
  expect(splitText(text, { words: 5 })).toEqual([
    { text: "One two three “four!” ", words: 4 },
    { text: "five six? seven eight nine ten.", words: 6 },
  ]);
});

test("ignores out-of-range boundaries and preserves every non-space run", () => {
  const text = "\tA.\n\nB-C  D\nE F. G H\u00a0I  ";
  expect(splitText(text, { words: 3, tolerance: 0 })).toEqual([
    { text: "\tA.\n\nB-C  D\n", words: 3 },
    { text: "E F. G ", words: 3 },
    { text: "H\u00a0I  ", words: 2 },
  ]);
});

test("counts nonempty paragraphs and keeps original blank lines, indentation and CRLF", () => {
  const text = "\r\n\r\n  A\r\nB\r\n\t\r\nC\n\n\n D E\n\n";
  expect(splitText(text, { paragraphs: 2 })).toEqual([
    { text: "\r\n\r\n  A\r\nB\r\n\t\r\nC\n\n\n ", words: 3 },
    { text: "D E\n\n", words: 2 },
  ]);
  expect(splitText(text, { paragraphs: 1 }).map((segment) => segment.words)).toEqual([2, 1, 2]);
});

test("keeps whitespace-only input intact and emits no empty segments", () => {
  expect(splitText("")).toEqual([]);
  expect(splitText(" \r\n\t")).toEqual([{ text: " \r\n\t", words: 0 }]);
  expect(splitText("A\n\n", { paragraphs: 1 })).toEqual([{ text: "A\n\n", words: 1 }]);
});
