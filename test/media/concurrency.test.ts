import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { splitMedia } from "../../src/index.ts";

const provider = vi.hoisted(() =>
  vi.fn<
    (path: string, options: { beforeRequest: () => void }) => Promise<ReturnType<typeof response>>
  >(),
);
vi.mock("@nshiab/journalism-ai", () => ({ transcribeGemini: provider }));

afterEach(() => {
  provider.mockReset();
  vi.restoreAllMocks();
});

function response(text: string, id = 1) {
  return {
    words: [{ text, start: 10, end: 11 }],
    durationMs: id * 10,
    fromCache: false,
    promptTokenCount: id * 100,
    outputTokenCount: id,
    estimatedCost: id / 4,
  };
}

async function longRecording() {
  const data = Buffer.alloc(44 + 1200 * 8000);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(8000, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  await writeFile("a.wav", data);
  // Keep all three inputs under one root so absolute paths sort the same on every runner.
  await copyFile("test/data/media/blue.mp4", "blue.mp4");
  await copyFile("test/data/media/tone.mp3", "tone.mp3");
  return ["a.wav", "blue.mp4", "tone.mp3"];
}

test("one rolling limit spans sections and files, preserving source order", async () => {
  const first = Promise.withResolvers<void>();
  let peak = 0;
  let active = 0;
  const completion: number[] = [];
  provider.mockImplementation(async (path, { beforeRequest }) => {
    beforeRequest();
    const id = provider.mock.calls.length;
    peak = Math.max(peak, ++active);
    if (id === 1) await first.promise;
    if (id === 3) first.resolve();
    expect(existsSync(path)).toBe(true);
    completion.push(id);
    active--;
    return response(String(id), id);
  });
  const sources = await longRecording();
  const rows = await splitMedia(sources, "out", {
    transcription: { concurrency: 2, provider: "gemini" },
    audio: { seconds: 1200 },
  });
  expect(peak).toBe(2);
  expect(completion).toEqual([2, 3, 1, 4]);
  expect(
    rows.filter((row) => row.textContent).map((row) => [basename(row.source), row.textContent]),
  ).toEqual([
    ["a.wav", "1 2"],
    ["blue.mp4", "3"],
    ["tone.mp3", "4"],
  ]);
  const metrics = { totalDurationMs: 7, totalCost: 1 };
  expect(await splitMedia(sources, "out", { metrics })).toEqual(rows);
  expect(metrics).toEqual({
    totalInputTokens: 1000,
    totalOutputTokens: 10,
    totalCost: 3.5,
    totalDurationMs: 107,
    totalRequests: 0,
    totalCacheHits: 0,
    totalErrors: 0,
    totalRetries: 0,
    totalFailures: 0,
    totalUncachedCost: 0,
  });
  expect(provider).toHaveBeenCalledTimes(4);
  expect(JSON.parse(await readFile("out/a.wav/metrics.json", "utf8"))).toEqual({
    totalRequests: 2,
    totalCacheHits: 0,
    totalErrors: 0,
    totalRetries: 0,
    totalFailures: 0,
    totalInputTokens: 300,
    totalOutputTokens: 3,
    totalCost: 0.75,
    totalUncachedCost: 0.75,
    totalDurationMs: 30,
  });
  const txt = await readFile("out/a.wav/textContent.md", "utf8");
  expect(txt.match(/Speaker labels apply only to this section/g)).toHaveLength(2);
  for (const [path] of provider.mock.calls.slice(0, 3)) {
    expect(existsSync(dirname(path))).toBe(false);
  }
  expect(existsSync(provider.mock.calls[3][0])).toBe(true);
}, 10000);

test("retries within the pool and reuses completed sections when repairing a failed recording", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const first = Promise.withResolvers<void>();
  let second = "";
  const attempts: string[] = [];
  provider.mockImplementation(async (path, { beforeRequest }) => {
    beforeRequest();
    expect(existsSync(path)).toBe(true);
    attempts.push(path);
    if (attempts.length === 1) {
      await first.promise;
      return response("Opening.");
    }
    if (attempts.length === 2) second = path;
    if (path === second) throw new Error("HTTP 503");
    first.resolve();
    return response("Later.");
  });
  const sources = await longRecording();
  const metrics = {};
  const run = () =>
    splitMedia(sources, "recovery", {
      transcription: { concurrency: 2, apiKey: "test", cache: false, retry: 1 },
      audio: { seconds: 300 },
      metrics,
    });
  const failed = await run();
  expect(attempts).toHaveLength(5);
  expect(attempts[2]).toBe(second);
  expect(existsSync(dirname(second))).toBe(false);
  expect(failed[0]).toMatchObject({ textContent: "Opening.", error: null });
  expect(failed[3].error).toMatch(/Section 2.*597.5–1200s.*2 attempts/);
  expect(failed.at(-1)?.error).toBeNull();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/a.wav.*Section 2.*597.5–1200s/));
  const directory = "recovery/a.wav";
  const markdown = directory + "/textContent.md";
  expect(await readFile(markdown, "utf8")).toContain("Transcription failed for Section 2");
  expect(await readdir(directory)).toContain("partial-transcript.json");
  expect(metrics).toMatchObject({
    totalRequests: 5,
    totalRetries: 1,
    totalErrors: 2,
    totalFailures: 1,
  });
  expect(JSON.parse(await readFile(directory + "/metrics.json", "utf8"))).toMatchObject({
    totalRequests: 3,
    totalErrors: 2,
    totalRetries: 1,
    totalFailures: 1,
    totalUncachedCost: 0.25,
  });
  const recovered = await run();
  expect(attempts).toHaveLength(6);
  expect(JSON.parse(await readFile(directory + "/metrics.json", "utf8"))).toMatchObject({
    totalRequests: 1,
    totalErrors: 0,
    totalRetries: 0,
    totalFailures: 0,
    totalCost: 0.5,
    totalUncachedCost: 0.25,
  });
  expect(recovered.every((row) => row.error === null)).toBe(true);
  expect(recovered[0].textContent).toBe("Opening.");
  expect(recovered[1]).toMatchObject({ end: 608.5, textContent: "Later." });
  expect(recovered[2]).toMatchObject({ start: 608.5, textContent: null });
  expect(await readFile(markdown, "utf8")).not.toContain("Transcription failed");
  expect(await readdir(directory)).not.toContain("partial-transcript.json");
  expect(warn).toHaveBeenCalledOnce();
  expect(metrics).toMatchObject({
    totalRequests: 6,
    totalRetries: 1,
    totalErrors: 2,
    totalFailures: 1,
  });
}, 10000);

test("fatal setup errors stop the queue, drain active work and remove temporary audio", async () => {
  const second = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let settled = false;
  provider
    .mockImplementationOnce(async (path) => {
      await release.promise;
      expect(existsSync(path)).toBe(true);
      return response("First.");
    })
    .mockImplementationOnce(async () => {
      second.resolve();
      throw new Error("Failed second section");
    });
  const pending = splitMedia(await longRecording(), "failed", {
    transcription: { concurrency: 2, provider: "gemini" },
  }).finally(() => {
    settled = true;
  });
  const rejected = expect(pending).rejects.toThrow(/Failed second section/);
  await second.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  release.resolve();
  await rejected;
  expect(provider).toHaveBeenCalledTimes(2);
  expect(await readdir("failed")).toEqual([]);
  for (const [path] of provider.mock.calls) expect(existsSync(dirname(path))).toBe(false);
}, 10000);

test("the default stays sequential and invalid limits fail before any request", async () => {
  const inputs = ["test/data/media/blue.mp4", "test/data/media/tone.mp3"];
  for (const concurrency of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(
      splitMedia(inputs, "invalid", { transcription: { concurrency } }),
    ).rejects.toThrow();
  }
  expect(provider).not.toHaveBeenCalled();
  let active = false;
  provider.mockImplementation(async () => {
    expect(active).toBe(false);
    active = true;
    await new Promise<void>((resolve) => setImmediate(resolve));
    active = false;
    return response("News.");
  });
  await mkdir("empty");
  await splitMedia(inputs, "empty", { transcription: { provider: "gemini" } });
  expect(provider).toHaveBeenCalledTimes(2);
});
