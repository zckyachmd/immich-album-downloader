import type { AppConfig } from "../lib/config";
import { APIError, AppError, CancellationError, ConfigurationError, ContractError, NetworkError } from "../lib/errors";
import { getFetchOptions } from "../lib/fetchConfig";
import { cancellationToken } from "../lib/cancellation";
import { rateLimiter } from "../lib/rateLimiter";
import { BODY_IDLE_TIMEOUT_MS, HEADER_TIMEOUT_MS, requestTimeoutMs } from "../lib/timeouts";

const MAX_JSON_BYTES = 32 * 1024 * 1024;
const RETRYABLE = new Set([429, 502, 503, 504]);
type RequestKind = "version" | "albums" | "album" | "search" | "original";
const labels: Record<RequestKind, string> = {
  version: "/api/server/version", albums: "/api/albums", album: "/api/albums/{id}",
  search: "/api/search/metadata", original: "/api/assets/{id}/original",
};
export interface OriginalStream {
  readonly body: ReadableStream<Uint8Array>;
  readonly contentLength?: number;
  close(): Promise<void>;
}

export function normalizeApiBase(raw: string, env = process.env): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ConfigurationError("Immich base URL is invalid."); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ConfigurationError("Use an HTTP(S) Immich base URL without embedded credentials, query, or fragment.");
  }
  if (url.protocol === "http:" && env.IMMICH_ALLOW_INSECURE_HTTP !== "true") {
    throw new ConfigurationError("Immich HTTP requires explicit IMMICH_ALLOW_INSECURE_HTTP=true for a trusted local network.");
  }
  if (/%(?:2f|5c|2e|00)/i.test(url.pathname) || url.pathname.includes("//")) {
    throw new ConfigurationError("Immich base URL contains an ambiguous path.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/api") ? path : `${path}/api`;
  return url.href.replace(/\/$/, "");
}

function retryAfter(response: Response, now = Date.now()): { milliseconds?: number; invalid: boolean } {
  const raw = response.headers.get("retry-after");
  if (raw === null) return { invalid: false };
  let delay: number;
  if (/^\d+$/.test(raw)) delay = Number(raw) * 1000;
  else {
    const date = Date.parse(raw);
    if (!Number.isFinite(date)) return { invalid: true };
    delay = Math.max(0, date - now);
  }
  return Number.isSafeInteger(delay) && delay >= 0 ? { milliseconds: delay, invalid: false } : { invalid: true };
}
function retryDelay(after: ReturnType<typeof retryAfter>, attempt: number): number | undefined {
  if (after.invalid) return undefined;
  if (after.milliseconds !== undefined) return after.milliseconds <= 30_000 ? after.milliseconds : undefined;
  return Math.min(250 * 2 ** attempt, 4_000) + Math.floor(Math.random() * 100);
}

function cancelled(signal?: AbortSignal): void {
  cancellationToken.throwIfCancelled();
  if (signal?.aborted) throw new CancellationError();
}
async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  cancelled(signal);
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer); unsubscribe(); signal?.removeEventListener("abort", abort);
    };
    const abort = () => { cleanup(); reject(new CancellationError()); };
    const unsubscribe = cancellationToken.onCancel(abort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted || cancellationToken.isCancelled()) abort();
  });
}

export class ImmichTransport {
  readonly base: string;
  private readonly config: Readonly<Pick<AppConfig, "apiKey" | "sslVerify" | "downloadTimeout" | "maxRetries">>;
  constructor(config: AppConfig) {
    this.base = normalizeApiBase(config.baseUrl);
    this.config = { apiKey: config.apiKey, sslVerify: config.sslVerify, downloadTimeout: config.downloadTimeout, maxRetries: config.maxRetries };
    if (!Number.isSafeInteger(config.downloadTimeout) || config.downloadTimeout < 1 || config.downloadTimeout > 600_000 ||
        !Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0 || config.maxRetries > 10) {
      throw new ConfigurationError("Invalid Immich transport limits.");
    }
    if (!Number.isSafeInteger(rateLimiter.maxRequests) || rateLimiter.maxRequests < 1 || rateLimiter.maxRequests > 10_000 ||
        !Number.isSafeInteger(rateLimiter.windowMs) || rateLimiter.windowMs < 1 || rateLimiter.windowMs > 60_000) {
      throw new ConfigurationError("Invalid Immich request rate limits.");
    }
    if (!config.apiKey || /[\r\n\u0000]/.test(config.apiKey)) throw new ConfigurationError("Immich API key is missing or malformed.");
    if (!config.sslVerify) throw new ConfigurationError("Disabling TLS verification is not supported on Node; use a trusted CA instead.");
  }

  /** Only reviewed read-only routes are built here; no arbitrary path, redirect, or remote mutation. */
  private async request(kind: RequestKind, path: string, payload?: unknown, signal?: AbortSignal): Promise<{ response: Response; cleanup: () => void; abort: () => void; readWithIdle: (reader: ReadableStreamDefaultReader<Uint8Array>) => ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> }> {
    const url = `${this.base}${path}`;
    const accept = kind === "original" ? "application/octet-stream" : "application/json";
    const headers: Record<string, string> = { Accept: accept };
    if (kind !== "version") headers["x-api-key"] = this.config.apiKey;
    if (kind === "search") headers["Content-Type"] = "application/json";
    if (kind === "original") headers["Accept-Encoding"] = "identity";
    const timeoutMs = requestTimeoutMs(kind === "original" ? "original" : "metadata", this.config.downloadTimeout);
    const retryBudget = kind === "original" ? 0 : this.config.maxRetries;
    for (let attempt = 0; attempt <= retryBudget; attempt++) {
      cancelled(signal);
      await rateLimiter.waitIfNeeded();
      cancelled(signal);
      const controller = new AbortController();
      let timedOut = false;
      const abort = () => controller.abort();
      const timeout = () => { timedOut = true; abort(); };
      const totalTimer = setTimeout(timeout, timeoutMs);
      const headerTimer = setTimeout(timeout, Math.min(timeoutMs, HEADER_TIMEOUT_MS));
      const unsubscribe = cancellationToken.onCancel(abort);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted || cancellationToken.isCancelled()) abort();
      const cleanup = () => {
        clearTimeout(totalTimer); clearTimeout(headerTimer);
        unsubscribe(); signal?.removeEventListener("abort", abort);
      };
      const classify = (error: unknown): never => {
        if (signal?.aborted || cancellationToken.isCancelled()) throw new CancellationError();
        if (timedOut) throw new NetworkError("Immich request timed out.");
        if (error instanceof AppError) throw error;
        throw new NetworkError("Immich network or TLS request failed.");
      };
      let response: Response;
      try {
        response = await fetch(url, getFetchOptions({
          method: kind === "search" ? "POST" : "GET",
          headers,
          body: kind === "search" ? JSON.stringify(payload) : undefined,
          redirect: "manual", credentials: "omit", signal: controller.signal,
        }, this.config.sslVerify));
        clearTimeout(headerTimer);
      } catch (error) {
        cleanup(); classify(error);
      }
      if (!response!.ok) {
        const status = response!.status;
        const after = retryAfter(response!);
        const delay = RETRYABLE.has(status) && attempt < retryBudget ? retryDelay(after, attempt) : undefined;
        await response!.body?.cancel().catch(() => {});
        cleanup();
        if (delay !== undefined) { await sleep(delay, signal); continue; }
        if (status >= 300 && status < 400) throw new APIError("Immich redirect refused; configure the final trusted base URL directly.", status, labels[kind]);
        throw new APIError(`Immich ${labels[kind]} returned HTTP ${status}.`, status, labels[kind], after.milliseconds, after.invalid);
      }
      const readWithIdle = async (reader: ReadableStreamDefaultReader<Uint8Array>): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> => {
        const idle = setTimeout(timeout, Math.min(BODY_IDLE_TIMEOUT_MS, timeoutMs));
        try {
          // A fetch implementation may not reject a stalled body immediately on abort.
          return await new Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>>((resolve, reject) => {
            const aborted = () => { controller.signal.removeEventListener("abort", aborted); reject(new Error("aborted")); };
            controller.signal.addEventListener("abort", aborted, { once: true });
            if (controller.signal.aborted) aborted();
            reader.read().then(
              (value) => { controller.signal.removeEventListener("abort", aborted); resolve(value); },
              (error) => { controller.signal.removeEventListener("abort", aborted); reject(error); }
            );
          });
        } catch (error) { return classify(error); }
        finally { clearTimeout(idle); }
      };
      return { response: response!, cleanup, abort, readWithIdle };
    }
    throw new NetworkError("Immich retry budget exhausted.");
  }

  private async json(kind: Exclude<RequestKind, "original">, path: string, payload?: unknown, signal?: AbortSignal): Promise<unknown> {
    const request = await this.request(kind, path, payload, signal);
    const { response, cleanup, abort, readWithIdle } = request;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (response.status !== 200 || mediaType !== "application/json" || !response.body) throw new ContractError("Immich returned an unexpected JSON representation.");
      const declared = response.headers.get("content-length");
      if (declared !== null && (/^\d+$/.test(declared) ? Number(declared) > MAX_JSON_BYTES : true)) throw new ContractError("Immich JSON response exceeds its safety bound.");
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const chunks: string[] = [];
      let bytes = 0;
      while (true) {
        const item = await readWithIdle(reader);
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > MAX_JSON_BYTES) throw new ContractError("Immich JSON response exceeds its safety bound.");
        chunks.push(decoder.decode(item.value, { stream: true }));
      }
      chunks.push(decoder.decode());
      try { return JSON.parse(chunks.join("")); } catch { throw new ContractError("Immich returned malformed JSON."); }
    } catch (error) {
      abort();
      if (error instanceof AppError) throw error;
      throw new ContractError("Immich returned unreadable JSON.");
    } finally {
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      else await response.body?.cancel().catch(() => {});
      cleanup();
    }
  }

  version(signal?: AbortSignal) { return this.json("version", "/server/version", undefined, signal); }
  albums(signal?: AbortSignal) { return this.json("albums", "/albums", undefined, signal); }
  album(albumId: string, embedded: boolean, signal?: AbortSignal) {
    return this.json("album", `/albums/${encodeURIComponent(albumId)}${embedded ? "?withoutAssets=false" : ""}`, undefined, signal);
  }
  search(payload: unknown, signal?: AbortSignal) { return this.json("search", "/search/metadata", payload, signal); }

  async original(assetId: string, signal?: AbortSignal): Promise<OriginalStream> {
    const request = await this.request("original", `/assets/${encodeURIComponent(assetId)}/original`, undefined, signal);
    const { response, cleanup, abort, readWithIdle } = request;
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const encoding = response.headers.get("content-encoding");
    const length = response.headers.get("content-length");
    const parsed = length === null ? undefined : /^\d+$/.test(length) ? Number(length) : NaN;
    if (response.status !== 200 || !response.body || !mediaType || ["application/json", "application/problem+json", "text/html", "application/xhtml+xml"].includes(mediaType) ||
        (encoding && encoding !== "identity") || (parsed !== undefined && (!Number.isSafeInteger(parsed) || parsed < 0))) {
      abort(); await response.body?.cancel().catch(() => {}); cleanup();
      throw new ContractError("Immich did not return a supported original-file representation.");
    }
    const reader = response.body.getReader();
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      abort(); cleanup(); await reader.cancel().catch(() => {}); reader.releaseLock();
    };
    let received = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const item = await readWithIdle(reader);
          if (item.done) {
            if (parsed !== undefined && received !== parsed) throw new ContractError("Original file length differs from response metadata.");
            await close(); controller.close(); return;
          }
          received += item.value.byteLength;
          if (parsed !== undefined && received > parsed) throw new ContractError("Original file exceeded response metadata.");
          controller.enqueue(item.value);
        } catch (error) { await close(); controller.error(error); }
      },
      cancel: close,
    });
    return { body, ...(parsed === undefined ? {} : { contentLength: parsed }), close };
  }
}
