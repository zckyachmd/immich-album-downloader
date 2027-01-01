import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDownloader } from "../../src/core/downloader";
import { cancellationToken } from "../../src/lib/cancellation";
import { rateLimiter } from "../../src/lib/rateLimiter";
import { IncompleteEnumerationError, ValidationError } from "../../src/lib/errors";
import type { CliArgs } from "../../src/lib/types";

const originalFetch = globalThis.fetch;
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const item = { id: "33333333-3333-4333-8333-333333333333", originalFileName: "fixture.jpg", type: "IMAGE" };
const album = (id: string) => ({ id, albumName: "Synthetic", assetCount: 1 });
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
let root: string;
function config() { return { apiKey: "fake-fixture-key", baseUrl: "https://example.test", defaultOutput: path.join(root, "not-created"), sslVerify: true, concurrency: 1, maxRetries: 0, downloadTimeout: 1000, saveConfig: false }; }
function options(extra: Partial<CliArgs> = {}) { return { all: true, interactive: false, "dry-run": false, ...extra } as CliArgs; }
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "immich-contract-run-"));
  rateLimiter.reset(); cancellationToken.cancelled = false; cancellationToken.reason = null;
});
afterEach(() => { globalThis.fetch = originalFetch; fs.rmSync(root, { recursive: true, force: true }); });

test("enumerates every selected membership before any output; later malformed album fails run", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async input => {
    const p = new URL(String(input)).pathname;
    requests.push(p);
    if (p.endsWith("/version")) return json({ major: 2, minor: 0, patch: 0 });
    if (p === "/api/albums") return json([album(A), album(B)]);
    if (p.endsWith(A)) return json({ ...album(A), assets: [item] });
    if (p.endsWith(B)) return json(album(B)); // not an empty album
    throw new Error("unexpected request");
  }) as typeof fetch;
  await expect(runDownloader(options(), config())).rejects.toBeInstanceOf(IncompleteEnumerationError);
  expect(requests.some(p => p.includes("/assets/"))).toBe(false);
  expect(fs.existsSync(config().defaultOutput)).toBe(false);
});
test("explicit album selection and successful dry-run create no media/state directory", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async input => {
    const p = new URL(String(input)).pathname; requests.push(p);
    if (p.endsWith("/version")) return json({ major: 2, minor: 0, patch: 0 });
    if (p === "/api/albums") return json([album(A), album(B)]);
    if (p.endsWith(B)) return json({ ...album(B), assets: [item] });
    throw new Error("unexpected request");
  }) as typeof fetch;
  await expect(runDownloader(options({ all: false, album: [B], "dry-run": true }), config())).resolves.toMatchObject({ mode: "dry-run", status: "planned", membershipCount: 1, planned: 1, downloaded: 0, failed: 0 });
  expect(requests.includes(`/api/albums/${A}`)).toBe(false);
  expect(fs.readdirSync(root)).toEqual([]);
});
test("missing or conflicting requested albums fail rather than silently succeeding", async () => {
  globalThis.fetch = (async input => String(input).endsWith("/version") ? json({ major: 2, minor: 0, patch: 0 }) : json([album(A)])) as typeof fetch;
  await expect(runDownloader(options({ all: false, album: [B], "dry-run": true }), config())).rejects.toBeInstanceOf(ValidationError);
  await expect(runDownloader(options({ album: [A], "dry-run": true }), config())).rejects.toBeInstanceOf(ValidationError);
  expect(fs.readdirSync(root)).toEqual([]);
});
