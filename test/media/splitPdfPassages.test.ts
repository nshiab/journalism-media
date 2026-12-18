import { readFile, writeFile } from "node:fs/promises";
import { PDFDocument } from "@pdfme/pdf-lib";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { splitMedia, splitPdfPassages } from "../../src/index.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const part = {
  type: "pdf",
  source: "report.pdf",
  path: "report-002.pdf",
  index: 2,
  pageStart: 4,
  pageEnd: 6,
  error: null,
  textContent: "word ".repeat(1100),
};

test("keeps the full range of a multi-page part and ignores other media", () => {
  const rows = [part, { ...part, type: "image" }];
  const passages = splitPdfPassages(rows);
  expect(passages).toEqual([
    { ...part, passageIndex: 1, words: 500, textContent: "word ".repeat(500) },
    { ...part, passageIndex: 2, words: 600, textContent: "word ".repeat(600) },
  ]);
});

test("keeps pipe tables intact between paragraphs even with sentence punctuation in cells", () => {
  const table = [
    "Item | Price",
    ":--- | ---:",
    ...Array.from({ length: 100 }, (_, i) => `Item ${i}. | $2`),
  ].join("\r\n");
  const textContent = "intro ".repeat(300) + "\r\n\r\n" + table + "\r\n\r\n" + "end ".repeat(300);
  const passages = splitPdfPassages([{ ...part, textContent }]);
  expect(passages.map((p) => p.words)).toEqual([300, 406, 300]);
  expect(passages[1].textContent?.trim()).toBe(table);
  expect(passages.map((p) => p.textContent).join("")).toBe(textContent);
});

function reply(text: string | null) {
  return Response.json({
    message: { role: "assistant", content: JSON.stringify({ text }) },
    done: true,
    done_reason: "stop",
    prompt_eval_count: 4,
    eval_count: 2,
  });
}

test("splits extracted pages locally without multiplying files, retries or usage", async () => {
  const pdf = await PDFDocument.create();
  for (let i = 1; i <= 5; i++) pdf.addPage([100 * i, 400]);
  const source = await pdf.save();
  await writeFile("report.pdf", source);

  // Prefer the paragraph at 530 over the sentence at 500, then the sentence at 1040.
  const dense = Array.from({ length: 1200 }, (_, i) => {
    const n = i + 1;
    if (n === 530) return n + "\n\n";
    return n + (n === 500 || n === 1040 ? ". " : " ");
  })
    .join("")
    .trim();
  const table = [
    "| Year | Cost |",
    "| --- | ---: |",
    ...Array.from({ length: 150 }, (_, i) => `| ${1900 + i} | $1 |`),
  ].join("\n");
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(reply("Short page."))
    .mockResolvedValueOnce(Response.json({ error: "Temporary" }, { status: 503 }))
    .mockResolvedValueOnce(reply(dense))
    .mockResolvedValueOnce(reply(table))
    .mockResolvedValueOnce(reply(null))
    .mockResolvedValueOnce(Response.json({ error: "Failed" }, { status: 400 }))
    .mockResolvedValueOnce(reply("Recovered."));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const extraction = { provider: "ollama", model: "vision", cache: false } satisfies NonNullable<
    Parameters<typeof splitMedia>[2]
  >["extraction"];
  const metrics = {};
  const rows = await splitMedia("report.pdf", "parts", { extraction, metrics });
  const passages = splitPdfPassages(rows);
  expect(passages.map((p) => [p.index, p.passageIndex, p.words])).toEqual([
    [1, 1, 2],
    [2, 1, 530],
    [2, 2, 510],
    [2, 3, 160],
    [3, 1, 760],
    [4, 1, null],
    [5, 1, null],
  ]);
  for (const row of rows) {
    const related = passages.filter((p) => p.index === row.index);
    for (const passage of related) {
      expect(passage).toMatchObject({
        source: row.source,
        path: row.path,
        pageStart: row.pageStart,
        pageEnd: row.pageEnd,
        error: row.error,
      });
    }
    expect(related.map((p) => p.textContent).join("")).toBe(row.textContent ?? "");
  }
  expect(passages[4].textContent).toBe(table);
  expect(passages[5]).toMatchObject({ textContent: null, error: null });
  expect(passages[6].textContent).toBeNull();
  expect(passages[6].error).toContain("400");
  expect(metrics).toMatchObject({
    totalRequests: 6,
    totalRetries: 1,
    totalErrors: 2,
    totalFailures: 1,
    totalInputTokens: 16,
  });
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(await readFile("report.pdf")).toEqual(Buffer.from(source));
  expect(JSON.parse(await readFile("parts/report.pdf/metadata.json", "utf8"))).toEqual(rows);
  expect(JSON.parse(await readFile("parts/report.pdf/metrics.json", "utf8"))).toEqual(metrics);

  const repair = {};
  const repaired = await splitMedia("report.pdf", "parts", { extraction, metrics: repair });
  expect(splitPdfPassages(repaired)).toEqual([
    ...passages.slice(0, -1),
    { ...passages[6], textContent: "Recovered.", error: null, words: 1 },
  ]);
  expect(repair).toMatchObject({ totalRequests: 1, totalRetries: 0, totalInputTokens: 20 });
  expect(fetch).toHaveBeenCalledTimes(7);
});
