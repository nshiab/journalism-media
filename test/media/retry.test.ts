import { askGemini } from "@nshiab/journalism-ai";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  extractionOptions,
  mediaMetrics,
  transcriptionOptions,
} from "../../src/media/helpers/mediaAI.ts";
import retry from "../../src/media/helpers/retry.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("keeps per-source and global counts for retries, redacting provider bodies", async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const source = mediaMetrics.parse({});
  const totals = mediaMetrics.parse({ totalRequests: 5, totalRetries: 1 });
  const pending = retry({}, "a.pdf — Page 2", true, source, totals, async (dispatch) => {
    dispatch();
    vi.advanceTimersByTime(10);
    throw Object.assign(new Error("private material"), { status_code: 503 });
  });
  await vi.runAllTimersAsync();
  expect(await pending).toEqual({ value: null, error: "HTTP 503 after 3 attempts" });
  expect(source).toMatchObject({
    totalRequests: 3,
    totalRetries: 2,
    totalErrors: 3,
    totalFailures: 1,
    totalDurationMs: 30,
  });
  expect(totals).toMatchObject({
    totalRequests: 8,
    totalRetries: 3,
    totalErrors: 3,
    totalFailures: 1,
    totalDurationMs: 30,
  });
  expect(log).toHaveBeenCalledWith(
    expect.stringMatching(/a.pdf — Page 2.*HTTP 503.*Retrying.*2\/3/),
  );
  expect(JSON.stringify(log.mock.calls)).not.toContain("private material");
});

test("honors Retry-After in seconds and HTTP dates, recovering without a terminal failure", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const source = mediaMetrics.parse({});
  const pending = retry({}, "b.png", false, source, undefined, async (dispatch) => {
    dispatch();
    if (source.totalRequests === 1)
      throw { status: 429, headers: new Headers({ "Retry-After": "3" }) };
    if (source.totalRequests === 2)
      throw { status: 503, headers: { "retry-after": "Thu, 01 Jan 2026 00:00:08 GMT" } };
    return "OK";
  });
  await vi.advanceTimersByTimeAsync(2999);
  expect(source.totalRequests).toBe(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(source.totalRequests).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual({ value: "OK", error: null });
  expect(source).toMatchObject({
    totalRequests: 3,
    totalRetries: 2,
    totalErrors: 2,
    totalFailures: 0,
  });
});

test("retries Gemini network errors with bounded backoff and supports disabling retries", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const start = Date.now();
  const fetch = vi
    .fn()
    .mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ETIMEDOUT" } }));
  vi.stubGlobal("fetch", fetch);
  const request = (beforeRequest: () => void) =>
    askGemini("test", {
      apiKey: "test",
      vertex: false,
      model: "gemini-3.1-flash-lite",
      cache: false,
      beforeRequest,
    });
  const source = mediaMetrics.parse({});
  const pending = retry({ retry: 7 }, "c.wav", false, source, undefined, request);
  await vi.runAllTimersAsync();
  expect((await pending).error).toContain("8 attempts");
  expect(Date.now() - start).toBe(750 * (1 + 2 + 4 + 8 + 16 + 30 + 30));
  const once = await retry({ retry: 0 }, "c.wav", false, source, undefined, request);
  expect(once.error).toContain("1 attempt");
  expect(source.totalRetries).toBe(7);
  expect(fetch).toHaveBeenCalledTimes(9);
});

test("passes the original error to retryCheck and validates retry settings", async () => {
  vi.useFakeTimers();
  const cause = new Error("unusual failure");
  const retryCheck = vi.fn(async (error: unknown) => error === cause);
  const options = transcriptionOptions.parse({ retryCheck });
  const source = mediaMetrics.parse({});
  const pending = retry(options, "d.mp3", false, source, undefined, async (dispatch) => {
    dispatch();
    if (source.totalRequests === 1) throw cause;
    throw new Error("Ollama transcription failed (HTTP 503): private material");
  });
  await vi.runAllTimersAsync();
  expect((await pending).error).toBe("HTTP 503 after 2 attempts");
  expect(retryCheck).toHaveBeenCalledTimes(2);
  expect(retryCheck).toHaveBeenCalledWith(cause);
  for (const bad of [{ retry: -1 }, { retry: 0.5 }, { retryCheck: false }]) {
    expect(extractionOptions.safeParse(bad).success).toBe(false);
    expect(transcriptionOptions.safeParse(bad).success).toBe(false);
  }
});

test("configuration and authentication failures throw without retrying", async () => {
  const source = mediaMetrics.parse({});
  await expect(
    retry({}, "image", false, source, undefined, async () => {
      throw new Error("Missing AI_KEY");
    }),
  ).rejects.toThrow("Missing AI_KEY");
  expect(source.totalRequests).toBe(0);
  await expect(
    retry({}, "image", false, source, undefined, async (dispatch) => {
      dispatch();
      throw { status: 401 };
    }),
  ).rejects.toThrow(/image.*authentication/);
  expect(source).toMatchObject({
    totalRequests: 1,
    totalErrors: 1,
    totalRetries: 0,
    totalFailures: 1,
  });
});

test("never retries a failed cache write after dispatch", async () => {
  const source = mediaMetrics.parse({});
  await expect(
    retry({ retryCheck: () => true }, "file.png", false, source, undefined, async (dispatch) => {
      dispatch();
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    }),
  ).rejects.toThrow(/file.png.*ENOSPC/);
  expect(source.totalRequests).toBe(1);
});
