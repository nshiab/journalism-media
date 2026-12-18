import { access, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { PDFDocument } from "@pdfme/pdf-lib";
import { FilePathSource, Input, MP3, MP4, WAVE } from "mediabunny";
import { expect, test, vi } from "vite-plus/test";
import { splitMedia } from "../../src/index.ts";

test("discovers mixed files, preserves nested paths, skips duplicates and excludes its own output", async () => {
  await mkdir("folder/sub", { recursive: true });
  await writeFile("folder/sub/story.MD", "one two\n\nthree\n\nfour five");
  await writeFile("folder/story.txt", "Hello");
  await writeFile("folder/skip.csv", "unsupported");
  const run = () =>
    splitMedia(["folder", "folder/**/*.txt"], "folder/out", {
      text: { paragraphs: 2 },
      skip: true,
    });
  const rows = await run();
  expect(rows.map((row) => [relative("folder/out", row.path), row.words])).toEqual([
    [join("story.txt", "story-001.txt"), 1],
    [join("sub", "story.MD", "story-001.MD"), 3],
    [join("sub", "story.MD", "story-002.MD"), 2],
  ]);
  expect(rows.find((row) => row.words === 1)).toEqual({
    source: resolve("folder/story.txt"),
    path: resolve("folder/out/story.txt/story-001.txt"),
    type: "text",
    index: 1,
    passageIndex: null,
    start: null,
    end: null,
    duration: null,
    pageStart: null,
    pageEnd: null,
    words: 1,
    textContent: "Hello",
    needsReview: false,
    error: null,
  });
  expect(await run()).toEqual(rows);
  expect(await splitMedia("folder/*", "shallow")).toHaveLength(1);
});

test("skip defaults to true and explicit false rejects a later conflict before writing", async () => {
  await writeFile("a-first.txt", "first");
  await writeFile("notes.txt", "\uFEFFOne two\n\nthree four five.");
  const sources = ["a-first.txt", "notes.txt"];
  const text = { words: 3, tolerance: 1 };
  const saved = await splitMedia("notes.txt", "notes-out", { text });
  const [a, b] = saved;
  expect(saved.map((row) => row.textContent)).toEqual(["One two", "three four five."]);
  expect(await readFile(a.path, "utf8")).toBe("One two");
  expect(await readFile(b.path, "utf8")).toBe("three four five.");
  await writeFile(b.path, "edited");
  await writeFile("notes-out/unrelated", "old");
  await expect(splitMedia(sources, "notes-out", { text, skip: false })).rejects.toThrow(
    /notes\.txt.*already exists.*skip: true/,
  );
  expect(await readdir("notes-out")).toEqual(["notes.txt", "unrelated"]);
  const rows = await splitMedia(sources, "notes-out", { text });
  expect(rows.map((row) => row.words)).toEqual([1, 2, 3]);
  expect(rows.slice(1)).toEqual(saved);
  expect(await readFile(rows[0].path, "utf8")).toBe("first");
  expect(await readFile(b.path, "utf8")).toBe("edited");
  await rm(a.path);
  await writeFile("notes-out/notes.txt/keep.txt", "keep");
  await writeFile("notes-out/notes.txt/notes-003.txt", "old part");
  expect(await splitMedia(sources, "notes-out", { text })).toEqual(rows);
  expect(await readFile(a.path, "utf8")).toBe("One two");
  expect(await readFile(b.path, "utf8")).toBe("three four five.");
  expect(await readFile("notes-out/notes.txt/keep.txt", "utf8")).toBe("keep");
  expect(await readdir("notes-out/notes.txt")).not.toContain("notes-003.txt");
  expect(await readFile("notes-out/unrelated", "utf8")).toBe("old");
});

test("trims Markdown segments, keeps internal whitespace and skips blank text files", async () => {
  await writeFile("story.md", "  First  line.\n\n  Second.\n\nThird. \t\n");
  await writeFile("blank.txt", "\n \t\r\n");
  const rows = await splitMedia(["story.md", "blank.txt"], "trimmed", { text: { paragraphs: 2 } });
  expect(await readdir("trimmed/story.md")).toEqual([
    "metadata.json",
    "metrics.json",
    "story-001.md",
    "story-002.md",
  ]);
  expect(await readFile("trimmed/blank.txt/metadata.json", "utf8")).toBe("[]\n");
  expect(rows.map((row) => row.textContent)).toEqual(["First  line.\n\n  Second.", "Third."]);
  for (const row of rows) expect(await readFile(row.path, "utf8")).toBe(row.textContent);
  expect(JSON.parse(await readFile("trimmed/story.md/metadata.json", "utf8"))).toEqual(rows);
});

test("allows unrelated files and rejects unknown options without deleting anything", async () => {
  await mkdir("existing");
  await writeFile("existing/unrelated", "keep");
  await writeFile("letter.txt", "hello");
  await splitMedia("letter.txt", "existing");
  const invalid = { skip: true, empty: true };
  await expect(splitMedia("letter.txt", "existing", invalid)).rejects.toThrow(/empty/);
  expect(await readFile("existing/unrelated", "utf8")).toBe("keep");
  expect(await readFile("existing/letter.txt/letter-001.txt", "utf8")).toBe("hello");
});

test("validates settings, sources and destinations even with skip enabled", async () => {
  await mkdir("protected/inputs", { recursive: true });
  await writeFile("protected/inputs/page.txt", "safe");
  await symlink(resolve("protected"), "alias", "dir");
  await writeFile("source.txt", "safe");
  for (const output of ["protected", "protected/inputs", "alias", "alias/inputs", "."]) {
    await expect(splitMedia("protected/inputs/page.txt", output, { skip: true })).rejects.toThrow();
  }
  await expect(splitMedia("protected/inputs", "protected", { skip: true })).rejects.toThrow();
  await expect(splitMedia("missing/*.txt", "protected", { skip: true })).rejects.toThrow();
  for (const invalid of [
    { video: { seconds: 30, overlap: 5 } },
    { audio: { seconds: 30, overlap: 0 } },
    { audio: { seconds: 60, tolerance: 0 } },
    { video: { seconds: 60, tolerance: 15 } },
    { audio: { seconds: 0 } },
    { pdf: { pages: 0 } },
    { pdf: { text: { words: 5, tolerance: 5 } } },
    { pdf: { text: { paragraphs: 0 } } },
    { text: { words: 5, tolerance: 5 } },
    { text: { paragraphs: 0 } },
  ]) {
    await expect(
      splitMedia("source.txt", "protected", { ...invalid, skip: true }),
    ).rejects.toThrow();
  }
  expect(await readFile("protected/inputs/page.txt", "utf8")).toBe("safe");
});

test("rejects collisions, unsupported files and symlinks inside the output directory", async () => {
  await mkdir("nested/records", { recursive: true });
  await mkdir("unsafe");
  await writeFile("nested/records/a.txt", "safe");
  await writeFile("a.txt", "also safe");
  await writeFile("bad.bin", "not media");
  await symlink(resolve("nested/records"), "unsafe/records", "dir");
  await expect(splitMedia(["nested/records/a.txt", "a.txt"], "conflict")).rejects.toThrow(
    /Conflicting/,
  );
  await expect(splitMedia("bad.bin", "unsupported")).rejects.toThrow(/Unsupported/);
  await expect(splitMedia("nested", "unsafe")).rejects.toThrow(/Unsafe/);
  await symlink(resolve("a.txt"), "unsafe/a.txt");
  await expect(splitMedia("a.txt", "unsafe", { skip: true })).rejects.toThrow(/Unsafe/);
  await expect(access("nested/records/a-001.txt")).rejects.toThrow();
});

test("splits PDFs by page in order, including a final partial group", async () => {
  const pdf = await PDFDocument.create();
  for (const width of [100, 200, 300]) pdf.addPage([width, 400]);
  await writeFile("sample.pdf", await pdf.save());
  const singles = await splitMedia("sample.pdf", "pages");
  expect(singles.map((p) => [p.pageStart, p.pageEnd])).toEqual([
    [1, 1],
    [2, 2],
    [3, 3],
  ]);
  const rows = await splitMedia("sample.pdf", "pairs", { pdf: { pages: 2 } });
  expect(rows.map((p) => [p.pageStart, p.pageEnd])).toEqual([
    [1, 2],
    [3, 3],
  ]);
  const widths = [];
  for (const row of rows) {
    expect(row.textContent).toBeNull();
    const part = await PDFDocument.load(await readFile(row.path));
    widths.push(part.getPages().map((page) => page.getWidth()));
  }
  expect(widths).toEqual([[100, 200], [300]]);
});

test("splits MP4 and MP3 into consecutive clips and preserves primary audio and video", async () => {
  const rows = await splitMedia(["test/data/media/*.mp4", "test/data/media/tone.mp3"], "clips");
  for (const type of ["video", "audio"]) {
    const clips = rows.filter((row) => row.type === type);
    expect(clips.map((row) => row.start)).toEqual(type === "video" ? [0, 60, 120] : [0, 60]);
    for (const [index, clip] of clips.slice(0, -1).entries()) {
      expect(clip.duration).toBe(60);
      expect(clip.end).toBe(clips[index + 1].start);
    }
  }
  for (const row of rows) {
    expect(row.textContent).toBeNull();
    const input = new Input({ source: new FilePathSource(row.path), formats: [MP3, MP4] });
    try {
      expect(await input.getPrimaryAudioTrack()).toBeTruthy();
      expect(Boolean(await input.getPrimaryVideoTrack())).toBe(row.type === "video");
      // The 8 kHz MP3 fixture needs six 72 ms frames of decoder pre-roll.
      // Allow one additional frame at each end for alignment.
      const maxPadding = row.type === "audio" ? (6 + 2) * 0.072 : 0.5;
      const padding = (await input.computeDuration()) - Number(row.duration);
      expect(padding).toBeGreaterThanOrEqual(0);
      expect(padding).toBeLessThan(maxPadding);
    } finally {
      input.dispose();
    }
  }
});

function wav(seconds: number) {
  const data = Buffer.alloc(44 + seconds * 8000 * 2);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}

test("splits WAV into consecutive one-minute clips by default", async () => {
  await writeFile("default.wav", wav(150));
  const rows = await splitMedia("default.wav", "default-wav");
  expect(rows.map((row) => [row.start, row.end])).toEqual([
    [0, 60],
    [60, 120],
    [120, 150],
  ]);
});

test("preserves the last second of PCM audio with a three-second target", async () => {
  await writeFile("recording.wav", wav(4));
  const rows = await splitMedia("recording.wav", "wav", { audio: { seconds: 3 } });
  expect(rows.map((p) => [p.start, p.end])).toEqual([
    [0, 3],
    [3, 4],
  ]);
  for (const row of rows) {
    expect(row.textContent).toBeNull();
    const input = new Input({ source: new FilePathSource(row.path), formats: [WAVE] });
    try {
      expect(await input.computeDuration()).toBe(row.duration);
    } finally {
      input.dispose();
    }
  }
});

test("honors separate audio and video targets", async () => {
  const rows = await splitMedia(["test/data/media/*.mp4", "test/data/media/tone.mp3"], "custom", {
    audio: { seconds: 50 },
    video: { seconds: 100 },
  });
  expect(rows.filter((row) => row.type === "audio").map((row) => row.start)).toEqual([0, 50, 100]);
  expect(rows.filter((row) => row.type === "video").map((row) => row.start)).toEqual([0, 100]);
});

test("rejects broken input without leaving a partial file that would be skipped on rerun", async () => {
  await writeFile("broken.mp4", "invalid media");
  await expect(splitMedia("broken.mp4", "broken-output")).rejects.toThrow();
  expect(await readdir("broken-output")).toEqual([]);
});

test("verbose reports file and part counts once without exposing contents or changing results", async () => {
  await mkdir("archive/may", { recursive: true });
  await mkdir("output");
  await writeFile("archive/may/notes.txt", "private interview");
  await writeFile("archive/report.md", "private story");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const options = { text: { words: 1 }, verbose: true };
    const parts = await splitMedia("archive", "output", options);
    expect(log.mock.calls.slice(0, -1)).toEqual([
      ["Found 2 source files."],
      ["Transcription disabled."],
      [`[File 1 of 2] ${join("may", "notes.txt")} — Splitting`],
      [`[File 1 of 2] ${join("may", "notes.txt")} — 2 output files created, 0 skipped`],
      ["[File 2 of 2] report.md — Splitting"],
      ["[File 2 of 2] report.md — 2 output files created, 0 skipped"],
    ]);
    expect(log).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Finished in [\d.]+s\. 4 output files created, 0 skipped\.$/),
    );
    log.mockClear();
    expect(await splitMedia("archive", "output", { ...options, skip: true })).toEqual(parts);
    expect(log.mock.calls.filter(([message]) => String(message).startsWith("Skipped "))).toEqual([
      [
        `Skipped ${join("may", "notes.txt")} — output folder already exists. Loaded 2 parts from metadata.json.`,
      ],
      ["Skipped report.md — output folder already exists. Loaded 2 parts from metadata.json."],
    ]);
    expect(log).toHaveBeenLastCalledWith(
      expect.stringContaining("0 output files created, 4 skipped."),
    );
    log.mockClear();
    expect(
      await splitMedia("archive", "output", { ...options, skip: true, verbose: false }),
    ).toEqual(parts);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

test("a failed rebuild preserves existing parts and unsafe output paths still fail", async () => {
  await writeFile("draft.txt", "Original");
  const [part] = await splitMedia("draft.txt", "drafts");
  const metadata = "drafts/draft.txt/metadata.json";
  await rm(metadata);
  await writeFile("draft.txt", new Uint8Array([0xff]));
  await expect(splitMedia("draft.txt", "drafts")).rejects.toThrow();
  expect(await readFile(part.path, "utf8")).toBe("Original");
  await symlink(resolve("draft.txt"), metadata);
  await expect(splitMedia("draft.txt", "drafts")).rejects.toThrow(/Unsafe output/);
  expect(await readFile(part.path, "utf8")).toBe("Original");
});

test("rejects nested source output folders before writing either source", async () => {
  await writeFile("article.txt", "First");
  await mkdir("nested-source/article.txt", { recursive: true });
  await writeFile("nested-source/article.txt/article-001.txt", "Second");
  for (const sources of [
    ["article.txt", "nested-source"],
    ["nested-source", "article.txt"],
  ]) {
    await expect(splitMedia(sources, "nested-output")).rejects.toThrow(/Conflicting output/);
    await expect(access("nested-output")).rejects.toThrow();
  }
});

test("a repair never removes a handwritten transcript or silently replaces it", async () => {
  await writeFile("manual.wav", wav(1));
  const [row] = await splitMedia("manual.wav", "manual");
  const path = "manual/manual.wav/textContent.md";
  await writeFile(path, "Handwritten notes");
  await rm(row.path);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  try {
    await expect(
      splitMedia("manual.wav", "manual", { transcription: { provider: "ollama", model: "test" } }),
    ).rejects.toThrow(/textContent\.md/);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
  await splitMedia("manual.wav", "manual");
  expect(await readFile(path, "utf8")).toBe("Handwritten notes");
  await rm("manual/manual.wav/metadata.json");
  await splitMedia("manual.wav", "manual");
  expect(await readFile(path, "utf8")).toBe("Handwritten notes");
});

test("rejects empty recording metadata, invalid times, page ranges and word counts", async () => {
  await writeFile("invalid.wav", wav(1));
  const pdf = await PDFDocument.create();
  pdf.addPage();
  await writeFile("invalid.pdf", await pdf.save());
  await writeFile("invalid.md", "One");
  for (const source of ["invalid.wav", "invalid.pdf", "invalid.md"]) {
    const [row] = await splitMedia(source, "invalid");
    const path = join("invalid", source, "metadata.json");
    const invalid =
      row.type === "audio"
        ? [[], [{ ...row, duration: 0 }], [{ ...row, end: null }], [{ ...row, duration: 2 }]]
        : row.type === "pdf"
          ? [[{ ...row, pageStart: 2 }], [{ ...row, pageEnd: null }]]
          : [[{ ...row, words: 0 }], [{ ...row, start: 1 }], [{ ...row, textContent: null }]];
    for (const rows of invalid) {
      await writeFile(path, JSON.stringify(rows));
      await expect(splitMedia(source, "invalid")).rejects.toThrow();
    }
  }
});

test("failed preflight does not count restored usage twice on retry", async () => {
  const sources = ["cost-a.txt", "cost-b.txt"];
  for (const source of sources) await writeFile(source, "Saved");
  await splitMedia(sources, "cost");
  const saved = { totalInputTokens: 2, totalOutputTokens: 3, totalCost: 5, totalDurationMs: 7 };
  await writeFile("cost/cost-a.txt/metrics.json", JSON.stringify(saved));
  await writeFile("cost/cost-b.txt/metrics.json", "bad json");
  const metrics = { totalCost: 1 };
  await expect(splitMedia(sources, "cost", { metrics })).rejects.toThrow();
  expect(metrics.totalCost).toBe(1);
  await writeFile("cost/cost-b.txt/metrics.json", "{}");
  await splitMedia(sources, "cost", { metrics });
  expect(metrics).toMatchObject({ ...saved, totalCost: 6 });
});

test("fractional cuts do not write an extra empty WAV file", async () => {
  await writeFile("short.wav", wav(1));
  const rows = await splitMedia("short.wav", "tenths", { audio: { seconds: 0.1 } });
  expect(rows).toHaveLength(10);
  expect(rows.at(-1)?.end).toBe(1);
  for (const row of rows) expect((await readFile(row.path)).length).toBeGreaterThan(44);
});

test("quiet mixed batches warn once per unresolved request, even when reading partial results", async () => {
  await mkdir("incoming/recordings", { recursive: true });
  const audio = join("incoming", "recordings", "meeting.wav");
  await writeFile(audio, wav(125));
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.addPage();
  await writeFile("incoming/report.pdf", await pdf.save());
  await writeFile("incoming/story.txt", "Still processed");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      Response.json({ error: { code: 503, message: "private provider message" } }, { status: 503 }),
    );
  try {
    const metrics = {};
    const options = { apiKey: "private-key", vertex: false, model: "test", retry: 0 };
    const rows = await splitMedia("incoming", "parts", {
      extraction: options,
      transcription: options,
      pdf: { pages: 2 },
      metrics,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(rows.filter((row) => row.error)).toHaveLength(4);
    expect(rows.at(-1)).toMatchObject({ textContent: "Still processed", error: null });
    expect(metrics).toMatchObject({
      totalRequests: 2,
      totalErrors: 2,
      totalRetries: 0,
      totalFailures: 2,
    });
    expect(warn).toHaveBeenCalledOnce();
    const message = warn.mock.calls[0].join(" ");
    expect(message).toContain("2 unresolved failures");
    expect(message).toContain(audio);
    expect(message).toContain("Section 1");
    expect(message).toContain("Pages 1–2");
    expect(message).toContain(join("parts", "report.pdf", "report-001.pdf"));
    expect(message).not.toContain(process.cwd());
    expect(message).not.toContain("private");
    const restored = {};
    expect(await splitMedia("incoming", "parts", { metrics: restored })).toEqual(rows);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(restored).toMatchObject({
      totalRequests: 0,
      totalRetries: 0,
      totalFailures: 0,
      totalErrors: 0,
    });
  } finally {
    fetch.mockRestore();
    warn.mockRestore();
  }
});
