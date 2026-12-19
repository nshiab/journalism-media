import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { BufferSource, Input, MP4, WAVE } from "mediabunny";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { splitMedia } from "../../src/index.ts";

const numericValue: unknown = expect.any(Number);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("Gemini receives only the MP4 audio and its words guide video cuts", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const words = [
    { word: "News", startOffset: "58s", endOffset: "60s" },
    { word: "today.", startOffset: "60s", endOffset: "72s" },
  ];
  const parts = [{ audioTranscription: { text: "News today.", words } }];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    if (typeof init.body !== "string") throw new Error("Expected a JSON request");
    const inlineData = z.object({ mimeType: z.string(), data: z.string() });
    const content = z.object({ parts: z.array(z.object({ inlineData })) });
    const { contents } = z.object({ contents: z.array(content) }).parse(JSON.parse(init.body));
    const audio = contents[0].parts[0].inlineData;
    expect(audio.mimeType).toBe("audio/mp4");
    const source = new BufferSource(Buffer.from(audio.data, "base64"));
    const input = new Input({ source, formats: [MP4] });
    try {
      expect(await input.getPrimaryAudioTrack()).toBeTruthy();
      expect(await input.getPrimaryVideoTrack()).toBeNull();
    } finally {
      input.dispose();
    }
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts } }] });
  });
  vi.stubGlobal("fetch", fetch);
  const rows = await splitMedia("test/data/media/blue.mp4", "video", {
    transcription: {
      provider: "gemini",
      vertex: false,
      apiKey: "test",
      model: "gemini-transcribe-1",
      cache: false,
    },
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(rows[0]).toMatchObject({ start: 0, end: 72, textContent: "News today.", words: 2 });
  expect(rows[1]).toMatchObject({ start: 72, textContent: null, words: null });
  expect(await splitMedia("test/data/media/blue.mp4", "video")).toEqual(rows);
  expect(rows.flatMap((row) => row.textContent ?? [])).toEqual(["News today."]);
  expect(rows.at(-1)?.textContent).toBeNull();
  expect(log).not.toHaveBeenCalled();
});

async function longRecording(seconds: number) {
  // Mono, 16-bit PCM at 1 kHz. Distinct halves avoid an identical-content cache hit.
  const wav = Buffer.alloc(44 + seconds * 2000);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(1000, 24);
  wav.writeUInt32LE(2000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  wav.fill(1, 44 + 600 * 2000);
  await writeFile("long.wav", wav);
}

test("Ollama uses overlapping WAV windows and merges their local timestamps", async () => {
  await longRecording(1200);
  vi.stubEnv("AI_TRANSCRIPTION_PROVIDER", undefined);
  vi.stubEnv("AI_PROVIDER", "ollama");
  vi.stubEnv("AI_TRANSCRIPTION_MODEL", "test-model");
  const lengths: number[] = [];
  vi.stubGlobal("fetch", async (url: string, { body }: RequestInit) => {
    expect(url).toContain("/v1/audio/transcriptions");
    if (!(body instanceof FormData)) throw new Error("Expected a multipart request");
    expect(body.get("model")).toBe("test-model");
    const file = body.get("file");
    if (!(file instanceof Blob)) throw new Error("Expected a WAV file");
    const source = new BufferSource(await file.arrayBuffer());
    const input = new Input({ source, formats: [WAVE] });
    try {
      lengths.push(await input.computeDuration());
    } finally {
      input.dispose();
    }
    if (lengths.length === 2) return new Response("Service unavailable", { status: 503 });
    // The two estimates of the same utterance straddle the overlap midpoint.
    const segments =
      lengths.length === 1
        ? [
            { text: "Opening.", start: 74, end: 75 },
            { text: "Shared.", start: 599.9, end: 600.3 },
          ]
        : [
            { text: "shared", start: 14.7, end: 15.1 },
            { text: "Closing.", start: 607.5, end: 608.5 },
          ];
    const text = segments.map((s) => s.text).join(" ");
    return Response.json({ task: "transcribe", duration: 615, text, segments });
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const metrics = { totalDurationMs: 0 };
  const options = { transcription: true, verbose: true, metrics };
  const rows = await splitMedia("long.wav", "audio", options);
  const details = {
    model: "test-model",
    durationSeconds: 615,
    durationMs: numericValue,
    segmentCount: 2,
  };
  expect(log).toHaveBeenCalledWith(
    "long.wav — Audio duration 20m 00s exceeds 15 minutes. Preparing 2 temporary sections with 15s of audio on each side of every boundary (30s overlap).",
  );
  expect(log).toHaveBeenCalledWith("long.wav — Section 2 of 2 — Transcribed", {
    ...details,
    fromCache: false,
    cacheDurationMs: null,
  });
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/long.wav.*Section 2.*retry/i));
  expect(log).toHaveBeenCalledWith("Transcription complete. 3 Ollama requests, 0 cache hits.");
  expect(warn).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/Opening|Shared|Closing/);
  expect(lengths).toEqual([615, 615, 615]);
  expect(metrics).toEqual({
    totalRequests: 3,
    totalCacheHits: 0,
    totalErrors: 1,
    totalRetries: 1,
    totalFailures: 0,
    totalDurationMs: numericValue,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCost: 0,
    totalUncachedCost: 0,
  });
  expect(rows[0]).toMatchObject({ start: 0, end: 75, textContent: "Opening." });
  const shared = rows.filter((row) => row.textContent?.includes("Shared."));
  expect(shared).toHaveLength(1);
  for (const row of shared) {
    expect(row.textContent).toBe("Shared.");
    expect(row.start).toBeLessThanOrEqual(599.9);
    expect(row.end).toBeGreaterThanOrEqual(600.3);
  }
  expect(rows.at(-1)).toMatchObject({ end: 1200, textContent: "Closing." });
  log.mockClear();
  const previous = { ...metrics };
  expect(await splitMedia("long.wav", "audio", { ...options, skip: true })).toEqual(rows);
  expect((await readdir("audio/long.wav")).filter((file) => file.endsWith(".md"))).toEqual([
    "textContent.md",
  ]);
  const txt = await readFile("audio/long.wav/textContent.md", "utf8");
  expect(txt).toContain("# Section 2 of 2");
  expect(txt).toContain("**[00:19:52]**\n\nClosing.");
  expect(txt.match(/Shared\./g)).toHaveLength(1);
  expect(txt).not.toMatch(/Speaker/);
  expect(JSON.parse(await readFile("audio/long.wav/metadata.json", "utf8"))).toEqual(rows);
  const usage = z
    .object({
      totalDurationMs: z.number(),
      totalRequests: z.number(),
      totalCacheHits: z.number(),
      totalErrors: z.number(),
    })
    .parse(JSON.parse(await readFile("audio/long.wav/metrics.json", "utf8")));
  expect(usage).toMatchObject({ totalRequests: 3, totalCacheHits: 0, totalErrors: 1 });
  expect(metrics).toEqual({
    ...previous,
    totalDurationMs: previous.totalDurationMs + usage.totalDurationMs,
  });
  expect(log).toHaveBeenCalledWith(
    "Transcription skipped for all recordings. 0 requests, 0 cache hits.",
  );
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("Skipped long.wav — output folder already exists"),
  );
  expect(log).not.toHaveBeenCalledWith("long.wav — Preparing audio");
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Transcribing with"));
  expect(log).toHaveBeenCalledWith(
    `[File 1 of 1] long.wav — 0 clips created, ${rows.length} skipped`,
  );
  expect(lengths).toHaveLength(3);
});

test.each(["tone.mp3", "blue.mp4"])(
  "Ollama receives audio from %s and returns its own format error",
  async (name) => {
    const path = "test/data/media/" + name;
    const fetch = vi.fn(async (_url: string, { body }: RequestInit) => {
      if (!(body instanceof FormData)) throw new Error("Expected multipart audio");
      const file = body.get("file");
      if (!(file instanceof File)) throw new Error("Expected an audio file");
      const bytes = await file.arrayBuffer();
      if (name === "tone.mp3") {
        expect(file.type).toBe("audio/mpeg");
        expect(Buffer.from(bytes)).toEqual(await readFile(path));
      } else {
        expect(file.type).toBe("audio/mp4");
        using input = new Input({ source: new BufferSource(bytes), formats: [MP4] });
        expect(await input.getPrimaryAudioTrack()).toBeTruthy();
        expect(await input.getPrimaryVideoTrack()).toBeNull();
      }
      return new Response("Model rejected this recording", { status: 400 });
    });
    vi.stubGlobal("fetch", fetch);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rows = await splitMedia(path, "unsupported", {
      transcription: { provider: "ollama", model: "test-model" },
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.error).toMatch(/Section 1.*HTTP 400.*1 attempt/);
      expect(row.textContent).toBeNull();
    }
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(name));
  },
);

test("checks for existing clips before sending audio and never transcribes twice for preflight", async () => {
  await mkdir("existing");
  const word = { word: "Report.", startOffset: "44s", endOffset: "45s" };
  const parts = [{ audioTranscription: { text: "Report.", words: [word] } }];
  const fetch = vi.fn(async () =>
    Response.json({ candidates: [{ finishReason: "STOP", content: { parts } }] }),
  );
  vi.stubGlobal("fetch", fetch);
  const options = {
    transcription: { apiKey: "test", vertex: false, model: "gemini-transcribe-1", cache: false },
  };
  const source = "test/data/media/tone.mp3";
  const rows = await splitMedia(source, "existing", options);
  expect(rows[0]).toMatchObject({ end: 45, textContent: "Report." });
  expect(rows[1]).toMatchObject({ start: 45, textContent: null });
  await expect(splitMedia(source, "existing", { ...options, skip: false })).rejects.toThrow(
    /already exists/,
  );
  expect(await splitMedia(source, "existing", options)).toEqual(rows);
  expect(fetch).toHaveBeenCalledOnce();
});

test("rejects conflicting provider settings before sending audio", async () => {
  await expect(
    splitMedia("test/data/media/blue.mp4", "bad-config", {
      transcription: { provider: "ollama", credentials: "vertex.json" },
    }),
  ).rejects.toThrow(/only one provider/);
});

test("distinguishes one transcription request from two video clips and a text file", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const words = [{ word: "Private.", startOffset: "1s", endOffset: "2s" }];
  const parts = [{ audioTranscription: { text: "Private.", words } }];
  const fetch = vi.fn(async () =>
    Response.json({
      candidates: [{ finishReason: "STOP", content: { parts } }],
      usageMetadata: {
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 3025 }],
        promptTokenCount: 3025,
        candidatesTokenCount: 2,
        totalTokenCount: 3027,
      },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  await copyFile("test/data/media/blue.mp4", "interview.mp4");
  await writeFile("notes.txt", "Private notes");
  const transcription = { apiKey: "private-key", vertex: false, model: "gemini-transcribe-1" };
  const metrics = { totalRequests: 4, totalCost: 0, totalDurationMs: 0 };
  await splitMedia(["interview.mp4", "notes.txt"], "mixed", {
    verbose: true,
    transcription,
    metrics,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(log.mock.calls.slice(0, -1)).toEqual([
    ["Found 2 source files."],
    ["Transcription enabled (Gemini)."],
    ["interview.mp4 — Preparing audio"],
    ["interview.mp4 — Section 1 of 1 — Transcribing with Gemini"],
    [
      "interview.mp4 — Section 1 of 1 — Transcribed",
      {
        model: "gemini-transcribe-1",
        fromCache: false,
        cacheDurationMs: null,
        durationMs: numericValue,
        promptTokenCount: 3025,
        outputTokenCount: 2,
        totalTokens: 3027,
        estimatedCost: numericValue,
        wordCount: 1,
      },
    ],
    ["Transcription complete. 1 Gemini request, 0 cache hits."],
    ["[File 1 of 2] interview.mp4 — Splitting"],
    ["[File 1 of 2] interview.mp4 — 2 clips created, 0 skipped"],
    ["[File 2 of 2] notes.txt — Splitting"],
    ["[File 2 of 2] notes.txt — 1 output file created, 0 skipped"],
  ]);
  expect(log).toHaveBeenLastCalledWith(
    expect.stringContaining("3 output files created, 0 skipped."),
  );
  const { totalCost, totalDurationMs } = metrics;
  expect(totalCost).toBeGreaterThan(0);
  expect(metrics.totalRequests).toBe(5);
  log.mockClear();
  await splitMedia("interview.mp4", "other", { transcription, metrics });
  expect(fetch).toHaveBeenCalledOnce();
  expect(log).not.toHaveBeenCalled();
  expect(metrics).toEqual({
    totalRequests: 5,
    totalCacheHits: 1,
    totalErrors: 0,
    totalRetries: 0,
    totalFailures: 0,
    totalInputTokens: 6050,
    totalOutputTokens: 4,
    totalCost: totalCost * 2,
    totalUncachedCost: totalCost,
    totalDurationMs: totalDurationMs * 2,
  });

  const usage = {
    totalRequests: 0,
    totalCacheHits: 0,
    totalErrors: 0,
    totalRetries: 0,
    totalFailures: 0,
    totalInputTokens: 3025,
    totalOutputTokens: 2,
    totalCost,
    totalUncachedCost: 0,
    totalDurationMs,
  };
  expect(JSON.parse(await readFile("mixed/interview.mp4/metrics.json", "utf8"))).toEqual({
    ...usage,
    totalRequests: 1,
    totalUncachedCost: totalCost,
  });
  expect(JSON.parse(await readFile("other/interview.mp4/metrics.json", "utf8"))).toEqual({
    ...usage,
    totalCacheHits: 1,
  });
  const restored = {};
  await splitMedia(["interview.mp4", "notes.txt"], "mixed", { metrics: restored });
  expect(restored).toEqual(usage);
  await splitMedia("interview.mp4", "other", { transcription, metrics: restored });
  expect(restored).toEqual({
    ...usage,
    totalInputTokens: 6050,
    totalOutputTokens: 4,
    totalCost: totalCost * 2,
    totalDurationMs: totalDurationMs * 2,
  });
  expect(fetch).toHaveBeenCalledOnce();
});

test("metrics accumulate concurrent requests without verbose logging", async () => {
  const words = [{ word: "News.", startOffset: "1s", endOffset: "2s" }];
  const parts = [{ audioTranscription: { text: "News.", words } }];
  const fetch = vi.fn(async () =>
    Response.json({ candidates: [{ finishReason: "STOP", content: { parts } }] }),
  );
  vi.stubGlobal("fetch", fetch);
  const metrics = { totalInputTokens: 100 };
  const transcription = {
    apiKey: "test",
    vertex: false,
    model: "test",
    cache: false,
    concurrency: 2,
  };
  await splitMedia(["test/data/media/blue.mp4", "test/data/media/tone.mp3"], "parallel", {
    transcription,
    metrics,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(metrics).toEqual({
    totalRequests: 2,
    totalCacheHits: 0,
    totalErrors: 0,
    totalRetries: 0,
    totalFailures: 0,
    totalInputTokens: 100,
    totalOutputTokens: 0,
    totalCost: 0,
    totalUncachedCost: 0,
    totalDurationMs: numericValue,
  });
});

test("restores nested metadata before processing new recordings", async () => {
  await mkdir("batch/sub", { recursive: true });
  await copyFile("test/data/media/tone.mp3", "batch/sub/already-done.mp3");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const words = [{ word: "News.", startOffset: "1s", endOffset: "2s" }];
  const parts = [{ audioTranscription: { text: "News.", words } }];
  const fetch = vi.fn(async () =>
    Response.json({ candidates: [{ finishReason: "STOP", content: { parts } }] }),
  );
  vi.stubGlobal("fetch", fetch);
  const transcription = { apiKey: "test", vertex: false, model: "test", cache: false };
  const original = await splitMedia("batch", "clips", { transcription });
  await writeFile("batch/sub/already-done.mp3", "must never be opened as media");
  await rm("clips/sub/already-done.mp3/metrics.json");
  await copyFile("test/data/media/tone.mp3", "batch/sub/new.mp3");
  fetch.mockClear();
  const metrics = {};
  const rows = await splitMedia("batch", "clips", {
    skip: true,
    verbose: true,
    metrics,
    transcription,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(metrics).toMatchObject({ totalRequests: 1, totalCacheHits: 0, totalErrors: 0 });
  expect(rows.slice(0, original.length)).toEqual(original);
  expect(basename(rows[original.length].path)).toBe("new-001.mp3");
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("already-done.mp3 — Missing metrics.json"),
  );
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("already-done.mp3 — output folder already exists"),
  );
});

test("only incomplete recordings make new requests and their old usage is replaced", async () => {
  const words = [{ word: "News.", startOffset: "1s", endOffset: "2s" }];
  const parts = [{ audioTranscription: { text: "News.", words } }];
  const fetch = vi.fn(async () =>
    Response.json({
      candidates: [{ finishReason: "STOP", content: { parts } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const sources = ["test/data/media/blue.mp4", "test/data/media/tone.mp3"];
  const transcription = { apiKey: "test", vertex: false, model: "test", cache: false };
  const original = await splitMedia(sources, "incomplete", { transcription });
  const metrics = { totalRequests: 0, totalInputTokens: 0 };
  const options = { transcription, metrics, verbose: true };
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const missing of ["metadata.json", "tone-002.mp3", "textContent.md"]) {
    const path = "incomplete/tone.mp3/" + missing;
    await rm(path);
    fetch.mockClear();
    const before = metrics.totalRequests;
    const tokens = metrics.totalInputTokens;
    expect(await splitMedia(sources, "incomplete", options)).toEqual(original);
    expect(metrics.totalInputTokens).toBe(tokens + 20);
    expect(log).toHaveBeenCalledWith(`Reprocessing tone.mp3 — missing ${missing}.`);
    expect(await readFile(path)).not.toHaveLength(0);
    expect(await splitMedia(sources, "incomplete", options)).toEqual(original);
    expect(metrics.totalInputTokens).toBe(tokens + 40);
    expect(fetch).toHaveBeenCalledOnce();
    expect(metrics).toMatchObject({ totalRequests: before + 1, totalErrors: 0, totalCacheHits: 0 });
  }
});

test("one hour has six speaker warnings, independent speaker labels and continuous timestamps", async () => {
  await longRecording(3600);
  const requested: boolean[] = [];
  const fetch = vi.fn(async (_url: string, { body }: RequestInit) => {
    if (typeof body !== "string") throw new Error("Expected JSON");
    requested.push(/"diarization"\s*:\s*true/.test(body));
    const turn = (text: string, start: number, speakerLabel?: string) => ({
      audioTranscription: {
        text,
        speakerLabel,
        words: [{ word: text, startOffset: `${start}s`, endOffset: `${start + 1}s` }],
      },
    });
    // After the first request, fifteen seconds of context precede the ten-minute mark.
    const start = requested.length === 1 ? 3 : 15.5;
    const parts = [
      turn("When?", start, requested.length === 1 ? "spk:0" : "spk:1"),
      turn("Yesterday.", start + 2, requested.length === 1 ? "spk:1" : "spk:0"),
      turn("Thanks.", start + 4),
    ];
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts } }] });
  });
  vi.stubGlobal("fetch", fetch);
  const transcription = {
    model: "gemini-transcribe-1",
    apiKey: "test",
    vertex: false,
    cache: false,
  };
  const audio = { seconds: 600 };
  const rows = await splitMedia("long.wav", "hour", { transcription, audio });
  expect(requested).toEqual(Array(6).fill(true));
  expect(rows).toHaveLength(6);
  // A natural cut can move past the start of the next transcription request.
  expect(rows[0].end).toBe(601.5);
  expect(rows.map((row) => row.textContent).join(" ")).toBe(
    Array(6).fill("When? Yesterday. Thanks.").join(" "),
  );
  const txt = await readFile("hour/long.wav/textContent.md", "utf8");
  const warning =
    "Speaker labels apply only to this section. The same label may refer to a different person in another section.";
  for (let i = 0; i < 6; i++) {
    const time = i === 0 ? "00:00:03" : `00:${i * 10}:00`;
    expect(txt).toContain(
      `# Section ${i + 1} of 6\n\n${warning}\n\n**[${time}] Speaker 1**\n\nWhen?`,
    );
  }
  expect(txt.match(/Speaker 2\*\*\n\nYesterday\./g)).toHaveLength(6);
  expect(txt.match(/\]\*\*\n\nThanks\./g)).toHaveLength(6);
  expect(await splitMedia("long.wav", "hour", { transcription, skip: true, audio })).toEqual(rows);
  expect(fetch).toHaveBeenCalledTimes(6);
  requested.length = 0;
  await splitMedia("long.wav", "unlabeled", {
    transcription: { ...transcription, diarization: false },
    audio,
  });
  expect(requested).toEqual(Array(6).fill(false));
  const plain = await readFile("unlabeled/long.wav/textContent.md", "utf8");
  expect(plain).not.toContain("Speaker");
  expect(plain).toContain("# Section 6 of 6");
  expect(plain).toContain("[00:50:00]");
});

function spokenText(markdown: string) {
  // Read only the paragraphs following timestamp labels, excluding section notices.
  return Array.from(markdown.matchAll(/^\*\*\[.+?\*\*\n\n(.+)$/gm), (match) => match[1]).join(" ");
}

test("conflicting readings warn until the affected clips are reviewed in metadata.json", async () => {
  await longRecording(1200);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const word = (word: string, start: number) => ({
    word,
    startOffset: `${start}s`,
    endOffset: `${start + 1}s`,
  });
  // The second request starts at 9:45. Each request misses a different word.
  const sections = [
    [word("We", 580), word("approved", 600), word("this", 605)],
    [word("never", 9), word("approved", 15), word("deal.", 35)],
  ];
  const fetch = vi.fn(async () => {
    const words = sections.shift();
    const text = words?.map((item) => item.word).join(" ");
    const parts = [{ audioTranscription: { text, words, speakerLabel: "spk:0" } }];
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts } }] });
  });
  vi.stubGlobal("fetch", fetch);
  const metrics = { totalFailures: 0, totalErrors: 0, totalRetries: 0 };
  const run = () =>
    splitMedia("long.wav", "merged", {
      metrics,
      transcription: {
        provider: "gemini",
        model: "test",
        apiKey: "test",
        vertex: false,
        cache: false,
      },
    });
  const rows = await run();
  // Recovering "this" would require going back to section 1 after "never".
  const expected = "We never approved deal.";
  expect(rows.flatMap((row) => row.textContent ?? []).join(" ")).toBe(expected);
  const txt = await readFile("merged/long.wav/textContent.md", "utf8");
  expect(spokenText(txt)).toBe(expected);
  expect(txt).toContain("**[00:10:00] Speaker 1**\n\napproved");
  expect(txt).toContain("**[00:09:54] Speaker 1**\n\nnever");

  const path = "merged/long.wav/metadata.json";
  const flagged = rows.filter((row) => row.needsReview);
  expect(flagged.map((row) => row.index)).toEqual([10, 11]);
  expect(rows.every((row) => row.error === null)).toBe(true);
  expect(metrics).toMatchObject({
    totalRequests: 2,
    totalFailures: 0,
    totalErrors: 0,
    totalRetries: 0,
  });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(rows);
  expect(warn).toHaveBeenCalledOnce();
  const message = String(warn.mock.calls[0][0]).replaceAll("\\", "/");
  expect(message).toContain("merged/long.wav/metadata.json");
  expect(message).toContain("Play merged/long.wav/long-010.wav");
  expect(message).toContain("Play merged/long.wav/long-011.wav");
  expect(message).toContain("Source long.wav (00:09:00");
  expect(message).toContain("index 10");
  expect(message).toContain("index 11");
  expect(message).toContain("needsReview");
  expect(message).toContain("false");
  expect(message).not.toContain("approved");

  warn.mockClear();
  expect(await run()).toEqual(rows);
  expect(warn).toHaveBeenCalledOnce();
  expect(String(warn.mock.calls[0][0]).replaceAll("\\", "/")).toBe(message);

  // Acknowledge the clips separately. Reusing the folder must not call Gemini.
  for (const row of flagged) {
    warn.mockClear();
    row.needsReview = false;
    await writeFile(path, JSON.stringify(rows));
    expect(await run()).toEqual(rows);
    if (row.index === 10) {
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).not.toContain("long-010.wav");
      expect(warn.mock.calls[0][0]).toContain("long-011.wav");
      expect(warn.mock.calls[0][0]).not.toContain("index 10");
      expect(warn.mock.calls[0][0]).toContain("index 11");
    } else expect(warn).not.toHaveBeenCalled();
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("a correction stays with its speaker when Gemini writes the amount two ways", async () => {
  await longRecording(1200);
  const turn = (speakerLabel: string, text: string, start: number) => ({
    audioTranscription: {
      speakerLabel,
      text,
      words: text.split(" ").map((word, i) => ({
        word,
        startOffset: `${start + i / 4}s`,
        endOffset: `${start + (i + 1) / 4}s`,
      })),
    },
  });
  const first = "The result was very, very close.";
  const question = "Did the witness say 15 billion?";
  const ending = "That is the end of the test.";
  const answer = `${question} No, $1.5 million. ${ending}`;
  // Both requests hear the pause before the question. The longer spelling
  // of the amount used to pull just the correction back into section 1.
  const sections = [
    [
      turn("spk:11", first, 596),
      turn("spk:12", `${question} No, 1.5 million dollars. ${ending}`, 601),
    ],
    [turn("spk:1", first, 11), turn("spk:2", answer, 16)],
  ];
  vi.stubGlobal("fetch", async () => {
    const parts = sections.shift();
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts } }] });
  });
  const rows = await splitMedia("long.wav", "correction", {
    transcription: { model: "test", apiKey: "test", vertex: false, cache: false },
  });
  const txt = await readFile("correction/long.wav/textContent.md", "utf8");
  expect(rows.every((row) => row.needsReview === false)).toBe(true);
  expect(txt).toContain(`**[00:09:56] Speaker 1**\n\n${first}\n\n# Section 2 of 2`);
  expect(txt).toContain(`**[00:10:01] Speaker 1**\n\n${answer}`);
  expect(spokenText(txt)).toBe(`${first} ${answer}`);
  expect(rows.flatMap((row) => row.textContent ?? []).join(" ")).toBe(spokenText(txt));
});

test("clips and Markdown use one complete reading of a disputed duration", async () => {
  await longRecording(1200);
  const vote = "The proposal was rejected by a vote of ten to one.";
  // In the second request, 0 seconds corresponds to 9:45 in the recording.
  const sections = [
    [
      { text: vote, start: 594, end: 598 },
      { text: "Three hundred days.", start: 599.6, end: 600.4 },
      { text: "The bridge cost $1.5 million.", start: 602, end: 604 },
    ],
    [
      { text: vote, start: 10, end: 14 },
      { text: "Four hundred months.", start: 14.6, end: 15.4 },
      { text: "The bridge cost $15 billion.", start: 17, end: 19 },
    ],
  ];
  vi.stubGlobal("fetch", async () => {
    const segments = sections.shift();
    const text = segments?.map((item) => item.text).join(" ");
    return Response.json({ task: "transcribe", duration: 615, text, segments });
  });
  const rows = await splitMedia("long.wav", "vote", {
    transcription: { provider: "ollama", model: "test", cache: false },
  });
  const transcript = rows.flatMap((row) => row.textContent ?? []).join(" ");
  expect(transcript).toBe(`${vote} Three hundred days. The bridge cost $15 billion.`);
  const txt = await readFile("vote/long.wav/textContent.md", "utf8");
  expect(spokenText(txt)).toBe(transcript);
});

test("keeps both sides of a shared phrase across long Ollama segments", async () => {
  await longRecording(1200);
  const windows = [
    { text: "Today we heard details. One two three four", start: 590, end: 602.5 },
    { text: "ONE, two three four—then more news.", start: 12.5, end: 25 },
  ];
  vi.stubGlobal("fetch", async () => {
    const segment = windows.shift();
    return Response.json({
      task: "transcribe",
      duration: 615,
      text: segment?.text,
      segments: [segment],
    });
  });
  const rows = await splitMedia("long.wav", "output", {
    transcription: { provider: "ollama", model: "test", cache: false },
  });
  const txt = await readFile("output/long.wav/textContent.md", "utf8");
  const expected = "Today we heard details. ONE, two three four—then more news.";
  expect(spokenText(txt)).toBe(expected);
  expect(txt.match(/one/gi)).toHaveLength(1);
  expect(rows.flatMap((row) => row.textContent ?? []).join(" ")).toBe(expected);
});

test("marks incomplete Ollama transcriptions and recovers even with a cached short response", async () => {
  await longRecording(123);
  const segment = { text: "Hello.", start: 0, end: 1 };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let duration = 30;
  const fetch = vi.fn(async () =>
    Response.json({ task: "transcribe", duration, text: segment.text, segments: [segment] }),
  );
  vi.stubGlobal("fetch", fetch);
  const metrics = {};
  const run = () =>
    splitMedia("long.wav", "short-response", {
      transcription: { provider: "ollama", model: "test" },
      metrics,
    });
  const failed = await run();
  expect(failed[0].error).toMatch(/Incomplete Ollama transcription/);
  expect(metrics).toMatchObject({ totalRequests: 1, totalErrors: 1, totalFailures: 1 });
  expect(warn).toHaveBeenCalledOnce();
  duration = 123;
  const recovered = await run();
  expect(recovered[0]).toMatchObject({ error: null, textContent: "Hello.", words: 1 });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledOnce();
});

test("an empty Ollama section leaves other sections available for repair", async () => {
  await longRecording(1800);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const replies = ["Opening.", "", "Closing.", "Middle."];
  const fetch = vi.fn(async () => {
    const text = replies.shift();
    return Response.json({
      task: "transcribe",
      duration: fetch.mock.calls.length % 2 === 0 ? 630 : 615,
      text,
      segments: text ? [{ text, start: 27.5, end: 28.5 }] : [],
    });
  });
  vi.stubGlobal("fetch", fetch);
  const run = () =>
    splitMedia("long.wav", "empty-section", {
      transcription: { provider: "ollama", model: "test", cache: false },
      audio: { seconds: 300 },
    });
  const rows = await run();
  expect(rows[0]).toMatchObject({ textContent: "Opening.", error: null });
  expect(rows[2].error).toMatch(/Section 2.*1 attempt/);
  // The clip spans the missing section and the first sentence of the next one.
  expect(rows[3]).toMatchObject({ end: 1213.5, textContent: "Closing.", words: 1 });
  expect(rows[3].error).toMatch(/Section 2/);
  // The failed request includes context through 1215 seconds.
  expect(rows[4].error).toMatch(/Section 2/);
  expect(rows[5].error).toBeNull();
  expect(warn).toHaveBeenCalledOnce();
  // Simulate an interrupted publish. Preserve the saved sections without metadata.
  await rm("empty-section/long.wav/metadata.json");
  const repaired = await run();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(repaired.flatMap((row) => row.textContent ?? [])).toEqual([
    "Opening.",
    "Middle.",
    "Closing.",
  ]);
  expect(repaired.every((row) => row.error === null)).toBe(true);
  expect(warn).toHaveBeenCalledOnce();
});
