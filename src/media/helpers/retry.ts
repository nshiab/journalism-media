import { z } from "zod";
import type { Metrics } from "./mediaAI.ts";

// Gemini exposes status, Ollama uses status_code and its transcription
// endpoint wraps the HTTP status in a plain Error.
function httpStatus(error: unknown) {
  if (!error || typeof error !== "object") return;
  if ("status" in error && typeof error.status === "number") return error.status;
  if ("status_code" in error && typeof error.status_code === "number") return error.status_code;
  if (error instanceof Error) {
    const match = /^(?:Ollama transcription failed \()?HTTP (\d{3})\b/.exec(error.message);
    if (match) return Number(match[1]);
  }
}

function retryDelay(error: unknown, attempt: number) {
  if (error && typeof error === "object" && "headers" in error) {
    const headers = error.headers;
    const value =
      headers instanceof Headers
        ? headers.get("Retry-After")
        : headers && typeof headers === "object" && "retry-after" in headers
          ? headers["retry-after"]
          : undefined;
    if (typeof value === "string") {
      const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
      if (Number.isFinite(delay)) return Math.max(0, Math.min(delay, 2_147_483_647));
    }
  }
  const ceiling = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return Math.round((ceiling * (1 + Math.random())) / 2);
}

// Never copy a provider's response body into metadata, warnings or progress logs.
function describe(error: unknown) {
  const status = httpStatus(error);
  const message = error instanceof Error ? error.message : "";
  // A provider may already have succeeded before its local cache write fails.
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^(?:ENOSPC|EACCES|EROFS|EPERM|EIO|EISDIR|EMFILE|ENOENT|ENOTDIR|EDQUOT)$/.test(error.code)
  ) {
    return { reason: `Local file error (${error.code})`, fatal: true };
  }
  if (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|API key not valid|invalid_grant|could not load the default credentials/i.test(
      message,
    )
  ) {
    return { reason: "Provider authentication failed", fatal: true };
  }
  if (status) {
    return { reason: `HTTP ${status}`, transient: [408, 429, 500, 502, 503, 504].includes(status) };
  }
  if (/MAX_TOKENS|token limit/i.test(message)) return { reason: "Output token limit reached" };
  if (message.startsWith("Incomplete Ollama transcription")) {
    return { reason: "Incomplete Ollama transcription" };
  }
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  if (
    (typeof code === "string" &&
      /^(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EPIPE|UND_ERR_\w+_TIMEOUT|UND_ERR_SOCKET)$/.test(
        code,
      )) ||
    (error instanceof Error && error.name === "TimeoutError") ||
    /^(?:fetch failed|network error|request timed out|timeout)$/i.test(message)
  ) {
    return { reason: "Network error or timeout", transient: true };
  }
  return { reason: "Invalid or incomplete response" };
}

// Hold the same worker slot and temporary file until this part has finished.
export default async function retry<T>(
  options: { retry?: number; retryCheck?: (error: unknown) => boolean | Promise<boolean> },
  label: string,
  verbose: boolean,
  usage: Metrics,
  metrics: Metrics | undefined,
  run: (beforeRequest: () => void) => Promise<T>,
): Promise<{ value: T; error: null } | { value: null; error: string }> {
  const limit = (options.retry ?? 2) + 1;
  const totals = metrics ? [usage, metrics] : [usage];
  for (let attempt = 1; ; attempt++) {
    let started: number | undefined;
    try {
      const value = await run(() => {
        started = performance.now();
        for (const counts of totals) {
          counts.totalRequests++;
          if (attempt > 1) counts.totalRetries++;
        }
      });
      return { value, error: null };
    } catch (error) {
      // Configuration, local I/O and cache errors can occur before a provider call.
      if (started === undefined) throw error;
      const durationMs = Math.round(performance.now() - started);
      for (const counts of totals) {
        counts.totalErrors++;
        counts.totalDurationMs += durationMs;
      }
      const { reason, transient, fatal } = describe(error);
      const again =
        !fatal &&
        attempt < limit &&
        (options.retryCheck ? z.boolean().parse(await options.retryCheck(error)) : transient);
      if (!again) {
        for (const counts of totals) counts.totalFailures++;
        const message = `${reason} after ${attempt} attempt${attempt === 1 ? "" : "s"}`;
        if (fatal) throw new Error(`${label} — ${message}`);
        if (verbose) console.log(`${label} — ${message}. Continuing.`);
        return { value: null, error: message };
      }
      const delay = retryDelay(error, attempt);
      if (verbose) {
        console.log(
          `${label} — Attempt ${attempt}/${limit} failed (${reason}). Retrying in ${delay} ms (attempt ${attempt + 1}/${limit}).`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}
