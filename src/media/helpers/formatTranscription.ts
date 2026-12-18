import type { Transcript } from "./transcribe.ts";

export function timestamp(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

export default function formatTranscription({
  units,
  sections,
  diarization,
  failures,
}: Transcript) {
  const blocks: string[] = [];
  let i = 0;
  for (let section = 1; section <= sections; section++) {
    if (sections > 1) {
      const heading = `# Section ${section} of ${sections}`;
      blocks.push(
        diarization
          ? heading +
              "\n\nSpeaker labels apply only to this section. The same label may refer to a different person in another section."
          : heading,
      );
    }
    const failure = failures.find((item) => item.section === section);
    if (failure) {
      blocks.push(`> Transcription failed for ${failure.error}`);
      continue;
    }
    const speakers = new Map<string, number>();
    while (i < units.length && units[i].section === section) {
      const first = units[i];
      const speaker = diarization && first.speaker?.trim();
      let label = "";
      if (speaker) {
        if (!speakers.has(speaker)) speakers.set(speaker, speakers.size + 1);
        label = ` Speaker ${speakers.get(speaker)}`;
      }
      const words = [first.text.trim()];
      i++;
      while (i < units.length) {
        const next = units[i];
        if (
          next.section !== section ||
          next.speaker !== first.speaker ||
          next.start - units[i - 1].end >= 2 ||
          next.start - first.start >= 30
        )
          break;
        words.push(next.text.trim());
        i++;
      }
      blocks.push(`**[${timestamp(first.start)}]${label}**\n\n${words.join(" ")}`);
    }
  }
  return blocks.join("\n\n") + "\n";
}
