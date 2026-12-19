import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PDFDocument } from "@pdfme/pdf-lib";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { splitMedia } from "../../src/index.ts";

const fetch = vi.fn<typeof globalThis.fetch>();
beforeEach(() => vi.stubGlobal("fetch", fetch));
afterEach(() => {
  fetch.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const extraction = { provider: "ollama", model: "vision", cache: false } satisfies NonNullable<
  Parameters<typeof splitMedia>[2]
>["extraction"];

async function report(name: string, pages = 1) {
  const pdf = await PDFDocument.create();
  for (let i = 1; i <= pages; i++) pdf.addPage([100 * i, 400]);
  const source = await pdf.save();
  await writeFile(name, source);
  return source;
}

test("extracts once per group, keeping its page range on every passage", async () => {
  await report("groups.pdf", 3);
  fetch.mockResolvedValueOnce(reply("a b c d e f g")).mockResolvedValueOnce(reply("h i"));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const options = {
    extraction,
    pdf: { pages: 2, text: { words: 3, tolerance: 0 } },
    text: { words: 1 },
    verbose: true,
  };
  const rows = await splitMedia("groups.pdf", "grouped", options);
  expect(rows.map((p) => [p.pageStart, p.pageEnd, p.passageIndex, p.textContent])).toEqual([
    [1, 2, 1, "a b c "],
    [1, 2, 2, "d e f "],
    [1, 2, 3, "g"],
    [3, 3, 1, "h i"],
  ]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("2 output files created, 0 skipped"));
  expect(await splitMedia("groups.pdf", "grouped", options)).toEqual(rows);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("0 output files created, 2 skipped"));
  expect(fetch).toHaveBeenCalledTimes(2);

  for (const change of [
    { passageIndex: 3 },
    { pageEnd: 3 },
    { path: rows[3].path },
    { textContent: null, words: null },
  ]) {
    await writeFile(
      "grouped/groups.pdf/metadata.json",
      JSON.stringify([rows[0], { ...rows[1], ...change }, ...rows.slice(2)]),
    );
    await expect(splitMedia("groups.pdf", "grouped")).rejects.toThrow(/metadata/i);
  }
});

test("allows paragraph counts and leaves extraction opt-in", async () => {
  await report("paragraphs.pdf");
  fetch.mockResolvedValueOnce(reply("One.\n\nTwo.\n\nThree."));
  const pdf = { text: { paragraphs: 2 } };
  const parts = await splitMedia("paragraphs.pdf", "local", { pdf });
  expect(parts).toMatchObject([{ words: null, textContent: null, error: null }]);
  expect(fetch).not.toHaveBeenCalled();
  const rows = await splitMedia("paragraphs.pdf", "extracted", { pdf, extraction });
  expect(rows.map((p) => p.textContent)).toEqual(["One.\n\nTwo.\n\n", "Three."]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("keeps the last 600 words together by default", async () => {
  await report("last.pdf");
  fetch.mockResolvedValueOnce(reply("word ".repeat(1100)));
  const rows = await splitMedia("last.pdf", "last", { extraction });
  expect(rows.map((row) => row.words)).toEqual([500, 600]);
});

test("keeps pipe tables intact between paragraphs even with sentence punctuation in cells", async () => {
  const table = [
    "Item | Price",
    ":--- | ---:",
    ...Array.from({ length: 100 }, (_, i) => `Item ${i}. | $2`),
  ].join("\r\n");
  const textContent = "intro ".repeat(300) + "\r\n\r\n" + table + "\r\n\r\n" + "end ".repeat(300);
  await report("table.pdf");
  fetch.mockResolvedValueOnce(reply(textContent));
  const passages = await splitMedia("table.pdf", "tables", { extraction });
  expect(passages.map((p) => p.words)).toEqual([300, 406, 300]);
  expect(passages[1].textContent?.trim()).toBe(table);
  expect(passages.map((p) => p.textContent).join("")).toBe(textContent.trim());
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
  const source = await report("report.pdf", 5);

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
  fetch
    .mockResolvedValueOnce(reply("Short page."))
    .mockResolvedValueOnce(Response.json({ error: "Temporary" }, { status: 503 }))
    .mockResolvedValueOnce(reply(dense))
    .mockResolvedValueOnce(reply(table))
    .mockResolvedValueOnce(reply(null))
    .mockResolvedValueOnce(Response.json({ error: "Failed" }, { status: 400 }))
    .mockResolvedValueOnce(reply("Recovered."));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const metrics = {};
  const passages = await splitMedia("report.pdf", "parts", { extraction, metrics });
  expect(passages.map((p) => [p.index, p.passageIndex, p.words])).toEqual([
    [1, 1, 2],
    [2, 1, 530],
    [2, 2, 510],
    [2, 3, 160],
    [3, 1, 760],
    [4, 1, null],
    [5, 1, null],
  ]);
  for (const row of passages) {
    expect(row).toMatchObject({
      source: resolve("report.pdf"),
      path: resolve("parts/report.pdf/report-00" + row.index + ".pdf"),
      pageStart: row.index,
      pageEnd: row.index,
    });
  }
  expect(
    passages
      .slice(1, 4)
      .map((p) => p.textContent)
      .join(""),
  ).toBe(dense);
  expect(await readFile("parts/report.pdf/textContent.md", "utf8")).toContain(dense);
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
  expect(JSON.parse(await readFile("parts/report.pdf/metadata.json", "utf8"))).toEqual(passages);
  expect(JSON.parse(await readFile("parts/report.pdf/metrics.json", "utf8"))).toEqual(metrics);

  const repair = {};
  const repaired = await splitMedia("report.pdf", "parts", { extraction, metrics: repair });
  expect(repaired).toEqual([
    ...passages.slice(0, -1),
    { ...passages[6], textContent: "Recovered.", error: null, words: 1 },
  ]);
  expect(repair).toMatchObject({ totalRequests: 1, totalRetries: 0, totalInputTokens: 20 });
  expect(await splitMedia("report.pdf", "parts", { extraction })).toEqual(repaired);
  expect(await readFile("parts/report.pdf/textContent.md", "utf8")).toContain(dense);
  expect(fetch).toHaveBeenCalledTimes(7);
});
