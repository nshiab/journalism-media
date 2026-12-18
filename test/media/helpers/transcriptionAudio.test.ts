import { existsSync } from "node:fs";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { EncodedPacketSink, FilePathSource, Input, MP3, MP4, WAVE } from "mediabunny";
import { expect, test, vi } from "vite-plus/test";
import prepareAudio from "../../../src/media/helpers/transcriptionAudio.ts";

async function* transcriptionAudio(input: Input, source: string) {
  await using directory = await mkdtempDisposable("audio-");
  yield* prepareAudio(input, source, directory.path);
}

const video = "test/data/media/blue.mp4";
const music = "test/data/media/tone.mp3";

function open(path: string) {
  return new Input({ source: new FilePathSource(path), formats: [MP4, MP3, WAVE] });
}

test("extracts only AAC, keeps bytes stable across runs and removes the temporary file", async () => {
  using input = open(video);
  const copies = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const time of [10000, 20000]) {
      vi.setSystemTime(time);
      for await (const { path, start, end } of transcriptionAudio(input, video)) {
        expect(extname(path)).toBe(".m4a");
        expect([start, end]).toEqual([0, 121]);
        using audio = open(path);
        expect(await audio.getPrimaryVideoTrack()).toBeNull();
        expect(await (await audio.getPrimaryAudioTrack())?.getCodec()).toBe("aac");
        expect(await audio.computeDuration()).toBe(121);
        copies.push({ path, data: await readFile(path) });
      }
    }
  } finally {
    vi.useRealTimers();
  }
  expect(copies).toHaveLength(2);
  expect(copies[0].data.equals(copies[1].data)).toBe(true);
  for (const copy of copies) expect(existsSync(dirname(copy.path))).toBe(false);
});

test("cleans up temporary files if transcription fails", async () => {
  using input = open(video);
  let directory = "";
  async function fail() {
    for await (const { path } of transcriptionAudio(input, video)) {
      directory = dirname(path);
      expect(existsSync(path)).toBe(true);
      throw new Error("Transcription failed.");
    }
  }
  await expect(fail()).rejects.toThrow("Transcription failed.");
  expect(existsSync(directory)).toBe(false);
});

test("reuses a short MP3 and includes decoder pre-roll in long recording offsets", async () => {
  using input = open(music);
  const windows = [];
  for await (const window of transcriptionAudio(input, music)) windows.push(window);
  expect(windows).toEqual([
    { path: music, start: 0, end: await input.computeDuration(), count: 1 },
  ]);

  const audio = await input.getPrimaryAudioTrack();
  if (!audio) throw new Error("Missing MP3 fixture track.");
  const frames = [];
  for await (const packet of new EncodedPacketSink(audio).packets()) frames.push(packet.data);
  await writeFile("long.mp3", Buffer.concat(Array(11).fill(Buffer.concat(frames))));
  using long = open("long.mp3");
  const duration = await long.computeDuration();
  const parts = [];
  for await (const { path, start, end } of transcriptionAudio(long, "long.mp3")) {
    using part = open(path);
    const padding = (await part.computeDuration()) - (end - start);
    expect(Math.abs(padding)).toBeLessThan(0.073);
    parts.push({ start, end });
  }
  expect(parts).toHaveLength(2);
  expect(parts[0].start).toBe(0);
  expect(parts[0].end).toBeCloseTo(duration / 2 + 15);
  expect(parts[1].start).toBeLessThan(duration / 2 - 15);
  expect(parts[1].end).toBe(duration);
});

test("keeps a 15-minute WAV intact and adds 15 seconds on each side of every longer recording boundary", async () => {
  for (const { seconds, expected } of [
    { seconds: 900, expected: [[0, 900]] },
    {
      seconds: 901,
      expected: [
        [0, 465.5],
        [435.5, 901],
      ],
    },
    {
      seconds: 1800,
      expected: [
        [0, 615],
        [585, 1215],
        [1185, 1800],
      ],
    },
  ]) {
    const data = Buffer.alloc(44 + seconds * 8000);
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
    const source = "recording.wav";
    await writeFile(source, data);
    using input = open(source);
    const windows = [];
    for await (const { path, start, end } of transcriptionAudio(input, source)) {
      expect(path === source).toBe(seconds === 900);
      using part = open(path);
      expect(await part.computeDuration()).toBe(end - start);
      windows.push([start, end]);
    }
    expect(windows).toEqual(expected);
    expect(existsSync(source)).toBe(true);
  }
});
