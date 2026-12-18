import { extname, join } from "node:path";
import type { Input } from "mediabunny";

// The request pool owns the temporary directory and deletes each file after use.
export default async function* transcriptionAudio(
  input: Input,
  source: string,
  directory: string,
  verboseName?: string,
) {
  const audio = await input.getPrimaryAudioTrack();
  if (!audio) throw new Error(`Missing audio track in ${source}.`);
  const first = Math.max(0, await audio.getFirstTimestamp());
  const last = await audio.computeDuration();
  const duration = last - first;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid audio duration in ${source}.`);
  }

  const limitMinutes = 15;
  const paddingSeconds = 15;
  const count = duration <= limitMinutes * 60 ? 1 : Math.round(duration / (10 * 60));
  if (verboseName && count > 1) {
    const seconds = Math.ceil(duration);
    const length = `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
    console.log(
      `${verboseName} — Audio duration ${length} exceeds ${limitMinutes} minutes. Preparing ${count} temporary sections with ${paddingSeconds}s of audio on each side of every boundary (${2 * paddingSeconds}s overlap).`,
    );
  }
  if (count === 1 && extname(source).toLowerCase() !== ".mp4") {
    yield { path: source, start: first, end: last, count };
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
    const start = i === 0 ? first : first + i * window - paddingSeconds;
    const end = i === count - 1 ? last : first + (i + 1) * window + paddingSeconds;
    const format = mp3
      ? new media.Mp3OutputFormat()
      : codec === "aac"
        ? new media.Mp4OutputFormat()
        : new media.WavOutputFormat();
    const extension = codec === "aac" ? ".m4a" : format.fileExtension;
    const path = join(directory, crypto.randomUUID() + extension);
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
    yield { path, start: offset, end, count };
  }
}
