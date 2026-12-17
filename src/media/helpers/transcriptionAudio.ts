import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { Input } from "mediabunny";

// Each temporary recording is available only until the caller advances or closes the iterator.
export default async function* transcriptionAudio(input: Input, source: string) {
  const audio = await input.getPrimaryAudioTrack();
  if (!audio) throw new Error(`Missing audio track in ${source}.`);
  const first = Math.max(0, await audio.getFirstTimestamp());
  const last = await audio.computeDuration();
  const duration = last - first;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid audio duration in ${source}.`);
  }

  const count = duration <= 15 * 60 ? 1 : Math.round(duration / (10 * 60));
  if (count === 1 && extname(source).toLowerCase() !== ".mp4") {
    yield { path: source, start: first, end: last };
    return;
  }

  const media = await import("mediabunny");
  const codec = await audio.getCodec();
  const mp3 = codec === "mp3";
  if (!mp3 && codec !== "aac" && !(await audio.canDecode())) {
    throw new Error(`Cannot extract ${codec ?? "unknown"} audio from ${source} for transcription.`);
  }
  const packets = mp3 ? new media.EncodedPacketSink(audio) : null;
  const window = duration / count;
  for (let i = 0; i < count; i++) {
    // Split evenly, adding half of the five-second overlap on either side.
    const start = i === 0 ? first : first + i * window - 2.5;
    const end = i === count - 1 ? last : first + (i + 1) * window + 2.5;
    await using directory = await mkdtempDisposable(join(tmpdir(), "journalism-media-"));
    const format = mp3
      ? new media.Mp3OutputFormat()
      : codec === "aac"
        ? new media.Mp4OutputFormat()
        : new media.WavOutputFormat();
    const path = join(
      directory.path,
      codec === "aac" ? "audio.m4a" : "audio" + format.fileExtension,
    );
    const output = new media.Output({ format, target: new media.FilePathTarget(path) });
    const conversion = await media.Conversion.init({
      input,
      output,
      tracks: "primary",
      video: { discard: true },
      trim: { start, end },
      copy: mp3 || codec === "aac" ? { mode: "forced", shiftTolerance: mp3 ? Infinity : 0 } : false,
      // Omit the current time so identical audio produces the same transcription cache key.
      tags: { creationTime: null },
      showWarnings: false,
    });
    if (!conversion.isValid) {
      await output.cancel();
      throw new Error(`Cannot prepare audio from ${source} for transcription.`);
    }
    await conversion.execute();

    // MP3 has no edit list. Its copied decoder pre-roll is part of the audible timeline.
    let offset = start;
    if (packets && i > 0) {
      const packet = await packets.getKeyPacket(start);
      if (packet) {
        const preRoll = (await audio.getPreRollDuration()) ?? 0;
        offset = (await packets.getKeyPacket(packet.timestamp - preRoll))?.timestamp ?? first;
      }
    }
    yield { path, start: offset, end };
  }
}
