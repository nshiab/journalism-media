import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { splitMedia } from "../src/index.ts";

// A fresh Node process per measurement keeps the previous peak out of maxRSS.
const sample = z.object({
  sources: z.number(),
  parts: z.number(),
  ms: z.number(),
  peakMiB: z.number(),
  digest: z.string(),
});

function measure(source: string, output: string) {
  const result = execFileSync(
    process.execPath,
    [import.meta.filename, "--measure", source, output],
    {
      encoding: "utf8",
    },
  );
  return sample.parse(JSON.parse(result));
}

if (process.argv[2] === "--measure") {
  const start = performance.now();
  const rows = await splitMedia(process.argv[3], process.argv[4]);
  const ms = performance.now() - start;
  const peakMiB = process.resourceUsage().maxRSS / 1024;
  console.log(
    JSON.stringify({
      sources: new Set(rows.map((row) => row.source)).size,
      parts: rows.length,
      ms,
      peakMiB,
      digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
    }),
  );
} else {
  const source = process.argv[2] ?? "test/data/media";
  const results = [];
  for (let run = 1; run <= 3; run++) {
    await using directory = await mkdtempDisposable(join(tmpdir(), "split-media-"));
    const output = join(directory.path, "parts");
    const fresh = measure(source, output);
    const restored = measure(source, output);
    assert.equal(restored.digest, fresh.digest, "Restored rows differ from the original split.");
    for (const [phase, { sources, parts, ms, peakMiB }] of Object.entries({ fresh, restored })) {
      results.push({
        run,
        phase,
        sources,
        parts,
        ms: +ms.toFixed(1),
        peakMiB: +peakMiB.toFixed(1),
      });
    }
  }
  console.table(results);
}
