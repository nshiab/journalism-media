import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { splitMedia } from "../../src/index.ts";

const provider = vi.hoisted(() =>
  vi.fn<
    (path: string) => Promise<{
      words: { text: string; start: number; end: number }[];
    }>
  >(),
);
vi.mock("@nshiab/journalism-ai", () => ({ transcribeGemini: provider }));

afterEach(() => provider.mockReset());

function response(text: string) {
  return { words: [{ text, start: 10, end: 11 }] };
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
  return ["a.wav", "test/data/media/blue.mp4", "test/data/media/tone.mp3"];
}

test("one rolling limit spans sections and files, preserving source order", async () => {
  const first = Promise.withResolvers<void>();
  let peak = 0;
  let active = 0;
  const completion: number[] = [];
  provider.mockImplementation(async (path) => {
    const id = provider.mock.calls.length;
    peak = Math.max(peak, ++active);
    if (id === 1) await first.promise;
    if (id === 3) first.resolve();
    expect(existsSync(path)).toBe(true);
    completion.push(id);
    active--;
    return response(String(id));
  });
  const rows = await splitMedia(await longRecording(), "out", {
    transcription: { concurrency: 2, provider: "gemini" },
    audio: { seconds: 1200 },
  });
  expect(peak).toBe(2);
  expect(completion).toEqual([2, 3, 1, 4]);
  expect(
    rows.filter((row) => row.transcription).map((row) => [basename(row.source), row.transcription]),
  ).toEqual([
    ["a.wav", "1 2"],
    ["blue.mp4", "3"],
    ["tone.mp3", "4"],
  ]);
  const txt = await readFile("out/a.wav/transcription.txt", "utf8");
  expect(txt.match(/Speaker labels apply only to this section/g)).toHaveLength(2);
  for (const [path] of provider.mock.calls.slice(0, 3)) {
    expect(existsSync(dirname(path))).toBe(false);
  }
  expect(existsSync(provider.mock.calls[3][0])).toBe(true);
}, 10000);

test("stops queued requests, drains active work and removes temporary audio on failure", async () => {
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
