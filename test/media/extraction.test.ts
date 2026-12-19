import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { PDFDocument } from "@pdfme/pdf-lib";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { splitMedia } from "../../src/index.ts";

const fetch = vi.fn<typeof globalThis.fetch>();
const gemini = { apiKey: "test-key", vertex: false, model: "gemini-3.1-flash-lite" };
const table = "| Year | Cost |\n| --- | --- |\n| 2025 | $1,250.00 |";
const requestSchema = z.object({
  contents: z.array(
    z.object({
      parts: z.tuple([
        z.object({ text: z.string() }),
        z.object({ inlineData: z.object({ mimeType: z.string(), data: z.string() }) }),
      ]),
    }),
  ),
  generationConfig: z.object({ responseMimeType: z.literal("application/json") }),
});

beforeEach(() => vi.stubGlobal("fetch", fetch));
afterEach(() => {
  fetch.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function reply(value: unknown) {
  const parts = [{ text: JSON.stringify(value) }];
  return Response.json({
    candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  });
}

async function report(path: string, height = 400) {
  const pdf = await PDFDocument.create();
  for (const width of [100, 200, 300]) pdf.addPage([width, height]);
  await writeFile(path, await pdf.save());
}

test("images keep their filenames and bytes with extraction off", async () => {
  await mkdir("photos");
  for (const name of ["a.png", "b.JPG", "c.jpeg", "d.webp"])
    await writeFile(join("photos", name), name);
  const rows = await splitMedia("photos", "copies");
  expect(rows).toHaveLength(4);
  for (const row of rows) {
    const name = basename(row.source);
    expect(row).toMatchObject({
      type: "image",
      path: resolve("copies", name, name),
      index: 1,
      words: null,
      pageStart: null,
      textContent: null,
      error: null,
    });
    expect(await readFile(row.path, "utf8")).toBe(name);
  }
  expect(await splitMedia("photos", "copies")).toEqual(rows);
  expect(fetch).not.toHaveBeenCalled();
});

test("extracts the actual PDF parts, preserves order, restores metrics and repairs from cache", async () => {
  await report("report.pdf");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const release = Promise.withResolvers<void>();
  const sizes: number[] = [];
  fetch.mockImplementation(async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Expected Gemini JSON");
    const [prompt, file] = requestSchema.parse(JSON.parse(init.body)).contents[0].parts;
    expect(prompt.text).toContain("Preserve numbers");
    expect(file.inlineData.mimeType).toBe("application/pdf");
    const part = await PDFDocument.load(Buffer.from(file.inlineData.data, "base64"));
    sizes.push(part.getPageCount());
    if (part.getPageCount() === 2) await release.promise;
    else release.resolve();
    return reply({ text: part.getPageCount() === 2 ? table : null });
  });
  const metrics = { totalCost: 0 };
  const options = { pdf: { pages: 2 }, extraction: { ...gemini, concurrency: 2 }, verbose: true };
  const rows = await splitMedia("report.pdf", "extract", { ...options, metrics });
  expect(sizes.sort((a, b) => a - b)).toEqual([1, 2]);
  expect(rows.map((row) => [row.pageStart, row.pageEnd, row.textContent])).toEqual([
    [1, 2, table],
    [3, 3, null],
  ]);
  expect(metrics).toMatchObject({
    totalRequests: 2,
    totalCacheHits: 0,
    totalInputTokens: 20,
    totalOutputTokens: 10,
    totalUncachedCost: metrics.totalCost,
  });
  expect(metrics.totalCost).toBeGreaterThan(0);
  const folder = "extract/report.pdf";
  expect(await readFile(folder + "/textContent.md", "utf8")).toBe(
    "# Pages 1–2\n\n" + table + "\n\n# Page 3\n",
  );
  expect(JSON.parse(await readFile(folder + "/metadata.json", "utf8"))).toEqual(rows);
  expect(JSON.parse(await readFile(folder + "/metrics.json", "utf8"))).toEqual(metrics);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/1,250|test-key/);
  const restored = {};
  expect(
    await splitMedia("report.pdf", "extract", { extraction: true, metrics: restored }),
  ).toEqual(rows);
  expect(restored).toMatchObject({
    totalCost: metrics.totalCost,
    totalInputTokens: 20,
    totalUncachedCost: 0,
    totalRequests: 0,
  });
  for (const missing of ["textContent.md", "report-001.pdf", "metadata.json"]) {
    await rm(join(folder, missing));
    const repair = {};
    expect(await splitMedia("report.pdf", "extract", { ...options, metrics: repair })).toEqual(
      rows,
    );
    expect(repair).toMatchObject({
      totalCacheHits: 2,
      totalRequests: 0,
      totalCost: metrics.totalCost,
      totalUncachedCost: 0,
    });
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("Ollama receives local image bytes, handles blank images and shares the limit across files", async () => {
  vi.stubEnv("AI_EXTRACTION_PROVIDER", "ollama");
  vi.stubEnv("AI_EXTRACTION_MODEL", "vision-test");
  await mkdir("scans/sub", { recursive: true });
  for (const name of ["a", "b", "c"]) await writeFile("scans/sub/" + name + ".png", name);
  let active = 0;
  let peak = 0;
  const release = Promise.withResolvers<void>();
  fetch.mockImplementation(async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Expected Ollama JSON");
    const payload = z
      .object({
        model: z.literal("vision-test"),
        messages: z.array(z.object({ images: z.array(z.string()) })),
        format: z.object({ type: z.literal("object") }),
      })
      .parse(JSON.parse(init.body));
    const value = Buffer.from(payload.messages[0].images[0], "base64").toString();
    peak = Math.max(peak, ++active);
    if (active === 2) release.resolve();
    await release.promise;
    active--;
    return Response.json({
      message: {
        role: "assistant",
        content: JSON.stringify({ text: value === "b" ? null : value }),
      },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 4,
      eval_count: 2,
    });
  });
  const metrics = {};
  const rows = await splitMedia("scans", "scanned", { extraction: { concurrency: 2 }, metrics });
  expect(peak).toBe(2);
  expect(rows.map((row) => row.textContent)).toEqual(["a", null, "c"]);
  expect(await readFile("scanned/sub/b.png/textContent.md", "utf8")).toBe("");
  expect(await readFile("scanned/sub/a.png/textContent.md", "utf8")).toBe("a\n");
  expect(metrics).toMatchObject({
    totalRequests: 3,
    totalInputTokens: 12,
    totalOutputTokens: 6,
    totalCost: 0,
  });
  await rm("scanned/sub/b.png/textContent.md");
  expect(await splitMedia("scans", "scanned", { extraction: true })).toEqual(rows);
  expect(await readFile("scanned/sub/b.png/textContent.md", "utf8")).toBe("");
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("Ollama rejects individual PDF parts without retrying or stopping the queue", async () => {
  await report("report.pdf");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const extraction = { provider: "ollama", model: "vision" } satisfies NonNullable<
    Parameters<typeof splitMedia>[2]
  >["extraction"];
  const metrics = {};
  fetch.mockImplementation(async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Expected Ollama JSON");
    const { messages } = z
      .object({
        messages: z.array(z.object({ images: z.array(z.string()) })),
      })
      .parse(JSON.parse(init.body));
    const part = await PDFDocument.load(Buffer.from(messages[0].images[0], "base64"));
    expect(part.getPageCount()).toBe(1);
    return Response.json({ error: "Model rejected this PDF" }, { status: 400 });
  });
  const rows = await splitMedia("report.pdf", "reports", { extraction, metrics });
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    expect(row.error).toMatch(/HTTP 400 after 1 attempt/);
    expect(row.textContent).toBeNull();
    expect((await PDFDocument.load(await readFile(row.path))).getPageCount()).toBe(1);
  }
  expect(metrics).toMatchObject({
    totalRequests: 3,
    totalRetries: 0,
    totalErrors: 3,
    totalFailures: 3,
  });
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0].join(" ")).toContain("3 unresolved failures");
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("preserves successful and blank pages and retries only failed pages without a provider cache", async () => {
  const source = join("documents", "failure.pdf");
  await mkdir("documents");
  await report(source, 500);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const metrics = {};
  fetch
    .mockResolvedValueOnce(reply({ text: table }))
    .mockResolvedValueOnce(reply({ text: 123 }))
    .mockResolvedValueOnce(reply({ text: null }))
    .mockResolvedValueOnce(reply({ text: "Recovered" }));
  const extraction = { ...gemini, cache: false };
  const rows = await splitMedia(source, "failed", { extraction, metrics });
  expect(rows.map((row) => row.textContent)).toEqual([table, null, null]);
  expect(rows.map((row) => row.error)).toEqual([null, expect.any(String), null]);
  expect(metrics).toMatchObject({
    totalRequests: 3,
    totalRetries: 0,
    totalErrors: 1,
    totalFailures: 1,
  });
  const folder = "failed/failure.pdf";
  expect(await readFile(folder + "/textContent.md", "utf8")).toContain(
    "# Page 2\n\n> Extraction failed.",
  );
  expect(JSON.parse(await readFile(folder + "/metadata.json", "utf8"))).toEqual(rows);
  expect(JSON.parse(await readFile(folder + "/metrics.json", "utf8"))).toEqual(metrics);
  expect(warn).toHaveBeenCalledOnce();
  const message = warn.mock.calls[0].join(" ");
  expect(message).toContain(source);
  expect(message).toContain("Page 2");
  expect(message).toContain(join(folder, "failure-002.pdf"));
  expect(message).not.toContain(process.cwd());
  warn.mockClear();
  const unrelated = join(folder, "failure-999.pdf");
  await writeFile(unrelated, "other document");
  await expect(splitMedia(source, "failed", { extraction })).rejects.toThrow(/metadata/);
  expect(await readFile(unrelated, "utf8")).toBe("other document");
  expect(fetch).toHaveBeenCalledTimes(3);
  await rm(unrelated);
  await writeFile(rows[0].path, "locally annotated copy");
  const repair = {};
  const repaired = await splitMedia(source, "failed", { extraction, metrics: repair });
  expect(await readFile(rows[0].path, "utf8")).toBe("locally annotated copy");
  expect(repaired).toEqual([
    rows[0],
    { ...rows[1], textContent: "Recovered", words: 1, error: null },
    rows[2],
  ]);
  expect(repair).toMatchObject({
    totalInputTokens: 30,
    totalOutputTokens: 15,
    totalRequests: 1,
    totalRetries: 0,
    totalErrors: 0,
    totalFailures: 0,
  });
  expect(await readFile(folder + "/textContent.md", "utf8")).toContain("# Page 2\n\nRecovered");
  expect(await splitMedia(source, "failed", { extraction })).toEqual(repaired);
  expect(warn).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(4);
});

test("retries temporary Gemini failures within the image pool and reports only unresolved failures", async () => {
  await mkdir("batch");
  for (const name of ["a", "b", "c"]) await writeFile(`batch/${name}.png`, name);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let active = 0;
  let peak = 0;
  let attempts = 0;
  const release = Promise.withResolvers<void>();
  fetch.mockImplementation(async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Missing Gemini input");
    const { inlineData } = requestSchema.parse(JSON.parse(init.body)).contents[0].parts[1];
    const value = Buffer.from(inlineData.data, "base64").toString();
    peak = Math.max(peak, ++active);
    if (active === 2) release.resolve();
    await release.promise;
    active--;
    if (value === "a" && ++attempts < 3) {
      return Response.json({ error: { code: 503, message: "Try again" } }, { status: 503 });
    }
    if (value === "b") return Response.json({ candidates: [{ finishReason: "MAX_TOKENS" }] });
    return reply({ text: value });
  });
  const metrics = { totalRequests: 10, totalRetries: 1 };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = splitMedia("batch", "processed", {
    extraction: { ...gemini, concurrency: 2, cache: false },
    metrics,
    verbose: true,
  });
  await release.promise;
  await vi.runAllTimersAsync();
  const rows = await pending;
  expect(peak).toBe(2);
  expect(rows.map((row) => row.textContent)).toEqual(["a", null, "c"]);
  expect(rows[1].error).toMatch(/token limit.*1 attempt/i);
  expect(metrics).toMatchObject({
    totalRequests: 15,
    totalRetries: 3,
    totalErrors: 3,
    totalFailures: 1,
    totalInputTokens: 20,
    totalOutputTokens: 10,
  });
  expect(JSON.parse(await readFile("processed/a.png/metrics.json", "utf8"))).toMatchObject({
    totalRequests: 3,
    totalRetries: 2,
    totalErrors: 2,
    totalFailures: 0,
  });
  const logs = JSON.stringify(log.mock.calls);
  expect(logs).toMatch(/a\.png.*retrying.*2\/3/i);
  expect(logs).toMatch(/a\.png.*retrying.*3\/3/i);
  expect(warn).toHaveBeenCalledOnce();
  const message = warn.mock.calls[0].join(" ");
  expect(message).toContain(join("batch", "b.png"));
  expect(message).not.toMatch(/a\.png|c\.png|test-key/);
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("a rejected Gemini key aborts before queued pages are dispatched", async () => {
  await report("private.pdf");
  fetch.mockResolvedValueOnce(
    Response.json({ error: { code: 400, message: "API key not valid" } }, { status: 400 }),
  );
  const metrics = {};
  await expect(
    splitMedia("private.pdf", "auth", { extraction: { ...gemini, cache: false }, metrics }),
  ).rejects.toThrow(/private\.pdf.*Page 1.*authentication/);
  expect(metrics).toMatchObject({
    totalRequests: 1,
    totalRetries: 0,
    totalErrors: 1,
    totalFailures: 1,
  });
  expect(await readdir("auth")).toEqual([]);
  expect(fetch).toHaveBeenCalledOnce();
});

test("a repair protects handwritten extraction notes", async () => {
  await writeFile("manual.png", "image");
  const [row] = await splitMedia("manual.png", "manual");
  const path = "manual/manual.png/textContent.md";
  await writeFile(path, "Private notes");
  await rm(row.path);
  await expect(splitMedia("manual.png", "manual", { extraction: gemini })).rejects.toThrow(
    /Cannot overwrite.*textContent\.md/,
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(await readFile(path, "utf8")).toBe("Private notes");
  expect(await splitMedia("manual.png", "manual")).toEqual([row]);
  expect(await readFile(path, "utf8")).toBe("Private notes");
});

test("a mixed batch shares one textContent column and combines AI usage", async () => {
  await writeFile("picture.jpg", "photo");
  await writeFile("story.txt", "Text file");
  const sources = ["picture.jpg", "story.txt", "test/data/media/tone.mp3"];
  vi.stubEnv("AI_EXTRACTION_PROVIDER", "gemini");
  vi.stubEnv("AI_EXTRACTION_MODEL", gemini.model);
  vi.stubEnv("AI_KEY", "test");
  vi.stubEnv("AI_PROJECT", undefined);
  vi.stubEnv("AI_LOCATION", undefined);
  fetch.mockImplementation(async (url, init) => {
    const endpoint = url instanceof Request ? url.url : url.toString();
    if (endpoint.includes("gemini-transcribe-1")) {
      const audioTranscription = {
        text: "Hello.",
        words: [{ word: "Hello.", startOffset: "0s", endOffset: "1s" }],
      };
      return Response.json({
        candidates: [{ finishReason: "STOP", content: { parts: [{ audioTranscription }] } }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
      });
    }
    if (typeof init?.body !== "string") throw new Error("Missing Gemini input");
    expect(endpoint).toContain(gemini.model);
    const { inlineData } = requestSchema.parse(JSON.parse(init.body)).contents[0].parts[1];
    expect(inlineData).toEqual({
      mimeType: "image/jpeg",
      data: Buffer.from("photo").toString("base64"),
    });
    return reply({ text: "Printed sign" });
  });
  const metrics = {};
  const rows = await splitMedia(sources, "both", {
    transcription: { ...gemini, model: "gemini-transcribe-1" },
    extraction: true,
    metrics,
  });
  expect(rows.find((row) => row.type === "image")).toMatchObject({
    textContent: "Printed sign",
    words: 2,
  });
  expect(rows.find((row) => row.type === "audio")).toMatchObject({
    textContent: "Hello.",
    words: 1,
  });
  expect(rows.find((row) => row.type === "text")).toMatchObject({
    textContent: "Text file",
    words: 2,
  });
  for (const row of rows) {
    expect(row).not.toHaveProperty("text");
    expect(row).not.toHaveProperty("transcription");
    expect(row).not.toHaveProperty("extraction");
  }
  expect(await readFile("both/tone.mp3/textContent.md", "utf8")).toContain("Hello.");
  expect(await readFile("both/picture.jpg/textContent.md", "utf8")).toBe("Printed sign\n");
  for (const source of sources) {
    const files = await readdir(join("both", basename(source)));
    expect(files.filter((name) => name.endsWith(".md"))).toEqual(
      source === "story.txt" ? [] : ["textContent.md"],
    );
  }
  expect(metrics).toMatchObject({ totalRequests: 2, totalInputTokens: 13, totalOutputTokens: 7 });
  const restored = {};
  expect(await splitMedia(sources, "both", { metrics: restored })).toEqual(rows);
  expect(restored).toMatchObject({
    totalRequests: 0,
    totalInputTokens: 13,
    totalOutputTokens: 7,
    totalUncachedCost: 0,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("missing or conflicting extraction options fail before any provider request", async () => {
  await writeFile("credentials.jpg", "image");
  vi.stubEnv("AI_EXTRACTION_MODEL", undefined);
  await expect(splitMedia("credentials.jpg", "no-model", { extraction: true })).rejects.toThrow(
    /AI_EXTRACTION_MODEL/,
  );
  await expect(
    splitMedia("credentials.jpg", "bad-provider", {
      extraction: { provider: "ollama", vertex: true, model: "vision" },
    }),
  ).rejects.toThrow(/only one provider/);
  await expect(
    splitMedia("credentials.jpg", "bad-auth", {
      extraction: { credentials: "credentials.json", vertex: false, model: "vision" },
    }),
  ).rejects.toThrow(/credentials/);
  await expect(
    splitMedia("credentials.jpg", "bad-limit", { extraction: { concurrency: 0 } }),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test("restored and newly extracted rows have the same columns for SDA", async () => {
  await mkdir("sources");
  await writeFile("sources/a.txt", "notes");
  await splitMedia("sources", "parts");
  await writeFile("sources/b.png", "image");
  fetch.mockResolvedValueOnce(reply({ text: "A\tquotation\n\nfrom  2025." }));
  const rows = await splitMedia("sources", "parts", { extraction: gemini });
  expect(Object.keys(rows[0])).toEqual(Object.keys(rows[1]));
  expect(rows.map((row) => row.textContent)).toEqual(["notes", "A\tquotation\n\nfrom  2025."]);
  expect(rows.map((row) => row.words)).toEqual([1, 4]);
  expect(await splitMedia("sources", "parts")).toEqual(rows);
});

test("a repair preserves saved extraction when extraction is disabled", async () => {
  await report("archive.pdf", 700);
  fetch.mockImplementation(async () => reply({ text: table }));
  const rows = await splitMedia("archive.pdf", "archive", { extraction: gemini });
  await rm(rows[1].path);
  await expect(splitMedia("archive.pdf", "archive")).rejects.toThrow(/extraction/);
  expect(JSON.parse(await readFile("archive/archive.pdf/metadata.json", "utf8"))).toEqual(rows);
  expect(await splitMedia("archive.pdf", "archive", { extraction: gemini })).toEqual(rows);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("a repair cannot overwrite an unrelated copy of an image", async () => {
  await writeFile("photo.png", "new");
  await mkdir("output/photo.png", { recursive: true });
  await writeFile("output/photo.png/photo.png", "original");
  await expect(splitMedia("photo.png", "output")).rejects.toThrow(/overwrite/);
  expect(await readFile("output/photo.png/photo.png", "utf8")).toBe("original");
});

test("skip detects truncated PDF rows and gaps in page ranges", async () => {
  await report("pages.pdf");
  const rows = await splitMedia("pages.pdf", "pages");
  for (const invalid of [rows.slice(0, 1), [rows[0], { ...rows[1], pageStart: 1 }, rows[2]]]) {
    await writeFile("pages/pages.pdf/metadata.json", JSON.stringify(invalid));
    await expect(splitMedia("pages.pdf", "pages")).rejects.toThrow(/metadata/i);
  }
});

test("explicit Vertex key ignores an ambient deployment", async () => {
  vi.stubEnv("AI_PROJECT", "ambient");
  vi.stubEnv("AI_LOCATION", "us-central1");
  await writeFile("express.png", "photo");
  fetch.mockResolvedValueOnce(reply({ text: "text" }));
  await splitMedia("express.png", "express", {
    extraction: { ...gemini, vertex: true, cache: false },
  });
  const [url] = fetch.mock.calls[0];
  const endpoint = new URL(url instanceof Request ? url.url : url.toString());
  expect(endpoint.hostname).toBe("aiplatform.googleapis.com");
  expect(endpoint.pathname).not.toContain("/projects/");
});

test("partial Vertex settings never fall through to a Developer API key", async () => {
  vi.stubEnv("AI_KEY", "developer");
  vi.stubEnv("AI_LOCATION", undefined);
  await writeFile("private.png", "photo");
  await expect(
    splitMedia("private.png", "private", {
      extraction: { model: gemini.model, project: "chosen" },
    }),
  ).rejects.toThrow(/location/i);
  expect(fetch).not.toHaveBeenCalled();
});
